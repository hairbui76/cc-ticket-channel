# CI runner (Goal 20)

`scripts/ci-runner.ts` runs the full test suite on every new head of a GitHub `wip/*` branch and
posts each run to the broker. It runs on worker2 as the systemd user unit `ticket-ci`
(`deploy/systemd/ticket-ci.service`), as `ubuntu`, with lingering on.

## What it does

- **Watch.** Every 30 s (`CI_POLL_SECONDS`) it runs `git ls-remote origin 'refs/heads/wip/*'` in its own
  bare clone `~/ci/repo.git` (`CI_REPO`), which it creates on first start from `CI_REMOTE_URL`. The last
  tested sha of each branch is kept in `~/.local/state/ticket-ci/state.json`.
  - **First start** (no state file): it records the current heads as seen and runs nothing.
  - **Deleted branch:** dropped from the state; a queued or running run of it is cancelled.
  - **Restarts:** a run interrupted by a restart is not recorded as tested, so it runs again after
    the restart. The broker can then get the same `(branch, sha)` again with a later `started_at`.
  - **Transient failures:** a run whose fetch or worktree creation failed (status `error`) is retried
    at the next poll, up to 3 attempts per head. Every other final status is recorded as tested.
- **Queue.** One run at a time. New heads queue in the order they were first seen. A newer head of a
  queued branch replaces the queued one. A newer head of the running branch cancels that run (status
  `cancelled`, note `superseded by <sha8>`) and runs next.
- **Run.** For each head, the runner:
  1. fetches it;
  2. makes a fresh worktree `~/ci/runs/<sha8>`;
  3. runs `bun install --frozen-lockfile`, then `bun run test:full --shards 8` (`CI_TEST_CMD`). Both run
     under `nice -n 19 ionice -c3`. Their environment keeps `TEST_DATABASE_URL`; every `TICKET_*`
     and `CI_*` variable is removed;
  4. removes the worktree.

  A run is capped at 30 min (`CI_RUN_TIMEOUT_MIN`). Past the cap it gets status `error`.
- **Cancel or timeout** kills the run's whole process tree. That is its process group, every
  descendant (followed through `/proc` parent links), and every process carrying the run's
  `CI_RUN_MARK` environment marker, which also catches processes that left the group or session or
  were reparented. Each gets SIGTERM, then SIGKILL after 10 s (`CI_KILL_GRACE_MS`), until none is
  left. The same sweep runs after every normal run too, so no leftover process survives a run.
- **Priority.** The unit sets `Nice=19`, `IOSchedulingClass=idle` and `CPUWeight=10`, so the agents
  on worker2 keep their CPU.
- **Logs.** The journal gets short lines: `journalctl --user -u ticket-ci`. Each run also writes a
  full log to `~/.local/state/ticket-ci/logs/<sha8>.log`; the last 50 are kept. The broker token,
  `TEST_DATABASE_URL`, its password and the credentials in any URL are redacted from every line.

## Broker contract

`POST ${TICKET_BROKER_URL}/v1/ci/runs` with header `Authorization: Bearer <token from TICKET_CI_TOKEN_FILE>`
and this JSON body:

```json
{"branch": "wip/x", "sha": "<40 hex>", "status": "running|passed|failed|cancelled|error",
 "passed": 0, "failed": 0, "skipped": 0, "failing": ["<test name>"], "wall_seconds": 0,
 "started_at": "<ISO>", "finished_at": "<ISO or null>", "note": "<error reason or empty>"}
```

- **When it posts:** `running` when a run starts, then the final status when it ends.
- **`failing`:** at most 50 names, each at most 200 characters.
- **`note`:** at most 500 characters.
- **`skipped`:** counts both skipped and todo tests.
- **Statuses:**
  - `passed`: the test command exited 0.
  - `failed`: it exited non-zero after printing a summary. The failing tests are in `failing`. When
    there are none (a shard crashed or timed out), the reasons are in `note`.
  - `error`: the fetch, worktree or install failed, the test command printed no summary, or the
    run timed out. The reason is in `note`.
  - `cancelled`: the run was superseded, its branch was deleted, or the runner stopped.
- **Responses:** 200 (any 2xx) means accepted. Network errors and 5xx are retried with backoff for
  up to 5 min (`CI_POST_RETRY_SECONDS`). 404 (the broker has no `/v1/ci/runs` yet) and other 4xx
  are logged once per run and not retried.
- **Never blocking:** runs do not wait for the broker. A run's two posts are always sent in order.

## Install (operator, on worker2)

The `ci` actor and its token come from the broker ticket. Create them at deploy, then:

1. **Runtime.** `~/ctc-runtime` at a commit that has `scripts/ci-runner.ts`, with
   `bun install --frozen-lockfile` done.
2. **Token.** Put the `ci` actor's token in `~/.config/ticket-ci/ci.token`:
   `install -d -m 700 ~/.config/ticket-ci`, write the file, `chmod 600 ~/.config/ticket-ci/ci.token`.
3. **Env file.** `cp ~/ctc-runtime/deploy/ci/env.example ~/.config/ticket-ci/env`,
   `chmod 600 ~/.config/ticket-ci/env`, and fill in:
   - `TICKET_BROKER_URL`;
   - `TICKET_CI_TOKEN_FILE` (absolute path);
   - `CI_REMOTE_URL`: the URL of the `github` remote that already works on the VM,
     `git -C ~/cc-ticket-channel remote get-url github`;
   - `TEST_DATABASE_URL`: the test server, never production. It is the same value as
     `~/.config/ticket-test/database-url`.
4. **Unit.**
   ```sh
   cp ~/ctc-runtime/deploy/systemd/ticket-ci.service ~/.config/systemd/user/
   systemctl --user daemon-reload
   systemctl --user enable --now ticket-ci
   journalctl --user -u ticket-ci -n 20
   ```
   The first start prints `created the CI clone ...` and `first start: recorded N heads without
   running them`. The next push to a `wip/*` branch starts a run.
5. **Check.** Push a throwaway `wip/ci-check` branch. The journal shows `queued`, `start` and
   `done wip/ci-check <sha8> passed ...`, and the broker shows the run. Delete the branch afterwards;
   the runner drops it.

**Rollback:** `systemctl --user disable --now ticket-ci`. Nothing else depends on the runner.
`~/ci` and `~/.local/state/ticket-ci` can be removed.

## How master and integration tickets use the result

- **Master.** Before merging or integrating a `wip/*` branch, look up the CI run for its head sha
  (the broker side lists runs by branch and sha):
  - `passed` on the exact head: the full suite has already passed. The ticket's own gate can stay at
    typecheck plus the affected tests.
  - `failed`: the `failing` names are the starting point for a fix ticket. The per-run log on worker2
    (`~/.local/state/ticket-ci/logs/<sha8>.log`) has the full output.
  - `error`: CI could not judge the head (install failure, crash, timeout). Read the `note`; this
    is not a test verdict.
  - `cancelled`, or no run yet: wait for the newer head's run.
- **Integration tickets.** Push the integration branch as `wip/...` and wait for `passed` on its
  final head, instead of running `bun run test:full` themselves.
- **Re-running a head.** Push a new commit, for example an empty one. The runner never runs the same
  head twice, except after a restart interrupted the run or a fetch or worktree failure.

## Concurrent runs against the same test database

A CI run and a ticket's own `test:full` can share `TEST_DATABASE_URL` without colliding:

- **Databases.** Each test file creates its own database named `tc_test_<label>_<10 random hex>`
  (`ts/testing.ts`) and drops only that exact name. No test uses a schema prefix, and nothing drops
  `tc_test_*` by pattern.
- **Scratch dirs.** Shard scratch dirs are per run (`mktemp`).
- **Ports.** Test brokers bind free ports and retry on a clash.

Load is the only shared limit. Two full runs mean about twice the open databases and connections
on the test server (8 shards each). Watch `max_connections` if both often run at once.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `CI_REMOTE_URL` | (required on first start) | URL of the GitHub remote |
| `TICKET_BROKER_URL`, `TICKET_CI_TOKEN_FILE` | (unset: posting disabled) | broker and token file |
| `TEST_DATABASE_URL` | | passed to the tests |
| `CI_POLL_SECONDS` | 30 | poll interval |
| `CI_RUN_TIMEOUT_MIN` | 30 | cap per run (status `error`) |
| `CI_KILL_GRACE_MS` | 10000 | SIGTERM to SIGKILL grace when killing a run |
| `CI_POST_RETRY_SECONDS` | 300 | how long a post is retried on network errors and 5xx |
| `CI_TEST_CMD` | `bun run test:full --shards 8` | test command (for proofs) |
| `CI_REPO`, `CI_RUNS_DIR`, `CI_STATE_DIR` | `~/ci/repo.git`, `~/ci/runs`, `~/.local/state/ticket-ci` | paths |
