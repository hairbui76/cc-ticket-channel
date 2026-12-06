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

First create the `ci` actor on the broker host (see "Broker side" below), then on worker2:

1. **Runtime.** `~/ctc-runtime` at a commit that has `scripts/ci-runner.ts`, with
   `bun install --frozen-lockfile` done.
2. **Token.** Put the `ci` actor's token in `~/.ticket-channel/ci.token` (mode 600). Agents never read
   `~/.ticket-channel`, and the Claude worker sandbox masks it. The tested code itself (the branch's tests and
   install scripts) runs as `ubuntu` outside that sandbox and could read the file; the ci role limits what a
   stolen token can do to posting runs. Copy the file without printing it, for example
   `install -m 600 /dev/stdin ~/.ticket-channel/ci.token < <(ssh BROKER-HOST cat KEYS/ci.token)`.
3. **Env file.** `cp ~/ctc-runtime/deploy/ci/env.example ~/.config/ticket-ci/env`,
   `chmod 600 ~/.config/ticket-ci/env`, and fill in:
   - `TICKET_BROKER_URL`;
   - `TICKET_CI_TOKEN_FILE`: the absolute path `/home/ubuntu/.ticket-channel/ci.token`;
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

## Broker side

- **The `ci` actor.** On the broker host, in the broker's keys directory:
  `ticket-broker-ts add-ci --keys KEYS [--id ci]` (from a checkout: `bun ts/broker.ts add-ci --keys KEYS`).
  It writes `KEYS/ci.token` (mode 600; it refuses an ID that already has a token). Restart the broker to load it.
  The token starts with `ci_`; that prefix is the role, so the token never loads as a worker. To rotate it,
  delete `KEYS/ci.token` and run add-ci again: a `ci.token` without the prefix (made by hand) stops the broker
  at start rather than loading as a worker.
- **What the ci role can do.** Only `POST /v1/ci/runs` (and `GET /v1/me`, which answers `role: "ci"`).
  Every other route answers 403: the /v1 tools, the watcher socket, `/mcp`, Code Mode. It is no
  worker: not in `list_workers`, no assign target, not in the dashboard's worker grid, no chat, and the
  dashboard and OAuth sign-ins refuse its token. A worker's or the coordinator's token posting a run is 403.
- **Validation.** Every field of the contract above, and no other field; 400 otherwise. `branch` matches
  `^wip/[A-Za-z0-9._/-]+$` (at most 200 characters), `sha` is 40 hex (stored lowercase), counts are
  integers >= 0, `started_at` and `finished_at` are ISO date-times with seconds and a zone (`Z` or `+hh:mm`, as
  `toISOString()` writes them), real calendar times at most 10 minutes ahead of the broker's clock. The answer is `{"ok": true, "applied": BOOL}`.
- **Storage.** Table `ci_runs` (migration 16), one row per `(branch, sha)`. The newest post wins: a later
  `started_at` (a re-run after a runner restart), or the same `started_at` (the same run's next status),
  except that the same run's status never goes down (`running` < `cancelled` < a verdict). A post that loses
  answers 200 with `"applied": false` (for example after the runner's clock stepped back). Rows not updated for 30 days are pruned.
- **Coordinator note.** A final status (`passed`, `failed`, `error`; not `running` or `cancelled`) sends the
  coordinator ONE note, for example `CI failed wip/g20-x 1a2b3c4d: 1510 pass, 2 fail (s3: name, ...) in 72 s`
  (at most 5 names of at most 80 characters, or the runner's note when there are none, then a fixed marker
  that they are untrusted CI output). It sends at most one note per `(branch, sha)` and status: a retried
  request, or a re-run of the same head with the same verdict, sends none. A head whose `error` is retried
  and then fails or passes gets one note per distinct status.
- **`ci_status {branch, sha?}`.** A read for the coordinator and every worker (/mcp, channel.py, Code Mode):
  `{"run": ...}` with the newest run of the branch (latest `started_at`), or of that sha, or `null`.
- **Dashboard.** The Overview's CI card lists the newest run of each branch updated in the last 7 days
  (`GET /api/ci`).
- **Rollback.** `ci_runs` is additive; an older broker never reads it. But an older broker has no ci role
  and would load `KEYS/ci.token` as a WORKER token: remove `KEYS/ci.token` (and stop the runner) before
  starting a rolled-back broker. `deploy/staging/g20-rollback-check.sh` covers the migrated schema.

## How master and integration tickets use the result

- **Master.** Before merging or integrating a `wip/*` branch, look up the CI run for its head sha
  with `ci_status {branch, sha}`:
  - `passed` on the exact head: the full suite has already passed. The ticket's own gate can stay at
    typecheck plus the affected tests.
  - `failed`: the `failing` names are the starting point for a fix ticket. The per-run log on worker2
    (`~/.local/state/ticket-ci/logs/<sha8>.log`) has the full output.
  - `error`: CI could not judge the head (install failure, crash, timeout). Read the `note`; this
    is not a test verdict.
  - `cancelled`, or no run yet: wait for the newer head's run.
- **Integration tickets.** Push the integration branch as `wip/...` and poll `ci_status` for `passed` on
  its final head, instead of running `bun run test:full` themselves.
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
