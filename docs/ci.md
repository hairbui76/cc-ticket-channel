# CI runner (Goal 20)

`scripts/ci-runner.ts` runs the full test suite on every new head of a GitHub `wip/*` branch and
posts each run to the broker. On worker2 it runs as its own system user `ticketci` (home
`/home/ticketci`, mode 700, no login shell, no sudo) under the system unit `ticket-ci`
(`deploy/ci/ticket-ci.service`), installed by `deploy/ci/install.sh`. The repository is public: the
runner clones and polls it over anonymous HTTPS (`https://github.com/hairbui76/cc-ticket-channel.git`);
there is no deploy key and no GitHub credential. It posts to the broker through the worker2 tunnel,
`http://127.0.0.1:8765`.

## What it does

- **Watch.** Every 30 s (`CI_POLL_SECONDS`) it runs `git ls-remote origin 'refs/heads/wip/*'` in its own
  bare clone `~/ci/repo.git` (`CI_CLONE_DIR`), which it creates on first start from `CI_REMOTE_URL`. The last
  tested sha of each branch is kept in `~/.local/state/ticket-ci/state.json` (`CI_STATE_DIR`). Here `~` is
  `/home/ticketci`; every path derives from `$HOME` or the environment.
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
  2. makes a fresh worktree `~/ci/runs/<sha8>` (`CI_RUNS_DIR`);
  3. runs `bun install --frozen-lockfile`, then `bun run test:full --shards 8` (`CI_TEST_CMD`), both
     under `nice -n 19 ionice -c3` and both in the mask (below), because both run branch code
     (package scripts, then the tests);
  4. removes the worktree (making every directory in it writable first, so a test cannot leave an
     undeletable tree).

  A run is capped at 30 min (`CI_RUN_TIMEOUT_MIN`). Past the cap it gets status `error`.
- **Summary.** The counts and failing names come from the `TEST_FULL_SUMMARY {json}` line that
  `test:full` prints after `Ran N tests` (`pass`, `fail`, `skip`, `todo`, `failing`, `problems`; the
  shard prefix of a failing name is dropped). Only when that line is missing or malformed does the
  runner fall back to the `total` row and the problem list of the table.
- **Cancel or timeout** kills the run's whole process tree. That is its process group, every
  descendant (followed through `/proc` parent links), and every process carrying the run's
  `CI_RUN_MARK` environment marker, which also catches processes that left the group or session or
  were reparented. Each gets SIGTERM, then SIGKILL after 10 s (`CI_KILL_GRACE_MS`), until none is
  left. The same sweep runs after every masked step and every run, so no leftover process survives.
  The mask's own pid namespace adds a second layer: when a step's bwrap ends, the kernel kills every
  process inside it.
- **Priority.** The unit sets `Nice=19`, `IOSchedulingClass=idle`, `CPUWeight=10` and `IOWeight=10`, so
  the agents on worker2 keep their CPU and disk.
- **Bounds.** Branch output is bounded:
  - **Run log:** at most 20 MB per run, then one `[output truncated at 20 MB]` line; the rest is dropped.
  - **Memory:** the runner keeps only the last 2 MB of output, plus the `TEST_FULL_SUMMARY` line wherever
    it appeared.
  - **Unit limits:** `MemoryMax=8G` (the mask's tmpfs pages count here too), `MemorySwapMax=0` and
    `TasksMax=4096`.
  - **OOM victims:** the runner has `OOMScoreAdjust=-900` and the masked steps run under
    `choom -n 1000`, so the OOM killer picks a test first. `OOMPolicy=continue` keeps the unit up when it
    does. This is not a guarantee: memory that no process maps (a memfd, a nested tmpfs without a size)
    is charged to the unit but counts toward no process's score.
  - **Mask tmpfs:** its `/tmp` is capped at 2 GiB, the other tmpfs mounts at 64 MiB.
  - **Not bounded: the worktree.** It lives on the real disk, so a test can write files there until the
    run's 30-minute cap.
- **Logs.** The journal gets short lines: `journalctl -u ticket-ci`. Each run also writes a full log to
  `~/.local/state/ticket-ci/logs/<sha8>.log`; the last 50 are kept. The broker token,
  `TEST_DATABASE_URL`, its password and the credentials in any URL are redacted from every line.
  For a failed run the log has, after the shard table, the first error block of each failing test
  (`--- <shard>: (fail) <name>`, then bun's code frame and `error:` line on): at most 40 lines and
  4 KB per test, heading and markers included, for the first 20 failing tests. A line too long for
  what is left is dropped whole (`[line of N bytes dropped]`), never cut, so redaction always sees a
  secret entire. `test:full` prints them; the `ci_runs` note stays short.

## The mask (branch code never sees the token)

The tested code is untrusted: a branch's tests or package scripts must not be able to read the CI
token and post a forged `passed`. Two layers keep it out.

- **Its own user.** `ticketci` owns nothing but the CI. The unit runs with `ProtectHome=tmpfs` and
  `BindPaths=/home/ticketci`, so the other users' homes (the agents, their tokens) do not exist for it.
- **The mask** (`maskArgv`, `maskEnv` in `scripts/ci-runner.ts`). `bun install` and the test command run in
  a bwrap sandbox:
  - **Namespaces:** its own pid, IPC and UTS namespaces. The runner's processes, environment and memory
    are invisible.
  - **Read-only filesystem:** the whole filesystem is read-only except the run's worktree. No write
    reaches the runner, its bun, its state, the clone or a cache a later run would trust.
  - **Hidden:** `~/.config/ticket-ci` (the token, the env file, the test database URL file), `~/.ssh`,
    and `~/.ticket-channel`, `~/.claude` and `~/.codex` when present, are empty tmpfs. So are the
    directories of `TICKET_CI_TOKEN_FILE` and `TEST_DATABASE_URL_FILE`. A secret file whose real path
    lies elsewhere (a symlink) is covered by an unreadable file.
  - **Private temp:** `/tmp`, `/var/tmp` and `/dev/shm` are empty tmpfs. `/tmp` is the step's private
    `TMPDIR` and holds the bun, uv and test-venv caches, so nothing a run writes reaches the next run.
    The test venv that `install.sh` built (`~/.cache/ticket-test-venv`) is reused read-only while
    `requirements.txt` matches. Otherwise each run builds its own in `/tmp` (about 10 s).
  - **No escape through systemd:** `/run/user` is an empty tmpfs, so `systemd-run --user` cannot start
    anything outside the mask.
  - **Allow-listed environment:** `PATH`, `HOME`, the user and locale, proxies, `TEST_DATABASE_URL`
    (passed via env only), the run marker, `TMPDIR` and the cache variables. No `TICKET_*`, no other
    `CI_*`, no token, key or bus variable.
- **No broker connection while branch code runs.** The mask shares the network. Branch code could
  otherwise listen on the broker's port while the tunnel restarts and catch the bearer token. So a post
  attempt starts only while no masked step runs, and a masked step starts only once no post is in
  flight.
  - The `running` post is best-effort: if it has not been delivered when the masked steps start, it is
    dropped (one journal line).
  - The final post goes out after the steps. If it is retrying when the next run's masked step starts,
    it waits for that step to end. A `running` post still retrying when its own steps have already
    ended goes out first; order is kept.
- **What the runner refuses.** A `CI_REMOTE_URL` with credentials makes it exit (status 2): the clone's
  config is readable inside the mask. The runner reads its env file itself, as `ticketci`, rather than
  through systemd's `EnvironmentFile=`, which would read it as root and follow a symlink.

The mask needs `/usr/bin/bwrap` and its AppArmor profile `/etc/apparmor.d/bwrap`, the same as the
Claude worker sandbox (`deploy/systemd/README.md`). bwrap is not setuid here, so it works with
`NoNewPrivileges=yes`. The suite's own nested sandbox tests (`session-pidns`, `claude-sandbox`,
`codex-sandbox`) pass inside the mask.

## Broker contract

`POST ${TICKET_BROKER_URL}/v1/ci/runs` with header `Authorization: Bearer <token from TICKET_CI_TOKEN_FILE>`
and this JSON body:

```json
{"branch": "wip/x", "sha": "<40 hex>", "status": "running|passed|failed|cancelled|error",
 "passed": 0, "failed": 0, "skipped": 0, "failing": ["<test name>"], "wall_seconds": 0,
 "started_at": "<ISO>", "finished_at": "<ISO or null>", "note": "<error reason or empty>"}
```

- **When it posts:** `running` when a run starts (best-effort, see the mask), then the final status
  when it ends.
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

The order is fixed by the deploy runbook (`deploy/systemd/README.md`, "Goal 20 wave B deploy"). In
short:

1. **Broker first.** Deploy the broker with migrations 15 and 16, then create the `ci` actor on the
   broker host (see "Broker side" below) and restart the broker so it loads the token.
2. **install.sh, as root**, from a checkout of the deployed commit: `sudo deploy/ci/install.sh`. It is
   idempotent. It does the following:
   - creates `ticketci` and its directories. Root creates only `/home/ticketci` itself; everything
     inside the home is created as `ticketci`, so a planted symlink can never redirect root;
   - copies the operator's bun and uv (`BUN_BIN`, `UV_BIN`; default: the sudo user's
     `~/.bun/bin/bun` and `~/.local/bin/uv`) and the runner into `/opt/ticket-ci`, owned by root;
   - writes `~/.config/ticket-ci/env` from `deploy/ci/env.example` if it is missing;
   - builds ticketci's test venv;
   - installs `/etc/systemd/system/ticket-ci.service` and runs `daemon-reload`. It does not enable the
     unit.

   It never creates, reads or prints a token, key or database URL. Rerun it to deploy a new runner
   version, then `systemctl try-restart ticket-ci`.
3. **The token and the test database URL**, mode 600, owner `ticketci`, written as `ticketci` and
   never printed:
   ```sh
   ssh BROKER-HOST cat KEYS/ci.token \
     | sudo runuser -u ticketci -- sh -c 'umask 077; cat > /home/ticketci/.config/ticket-ci/ci.token'
   sudo runuser -u ticketci -- sh -c 'umask 077; cat > /home/ticketci/.config/ticket-ci/test-database-url' \
     < ~/.config/ticket-test/database-url
   ```
   The test database URL is the TEST server only, never production.
4. **The env file** (`/home/ticketci/.config/ticket-ci/env`, from `deploy/ci/env.example`) already holds
   `TICKET_BROKER_URL=http://127.0.0.1:8765` and the public `CI_REMOTE_URL`. It holds no secret. The
   runner reads it itself at start: `KEY=VALUE` lines, values already in the environment win, no `~`
   expansion.
5. **Smoke the sandbox as `ticketci`, then enable** (the exact commands are in the runbook):
   `systemctl enable --now ticket-ci`, then `journalctl -u ticket-ci -n 20`. The first start prints
   `created the CI clone ...` and `first start: recorded N heads without running them`.
6. **Check.** Push a throwaway `wip/ci-check` branch. The journal shows `queued`, `start` and
   `done wip/ci-check <sha8> passed ...`. The broker sends the coordinator one CI note,
   `ci_status {branch: "wip/ci-check"}` returns the run, and the dashboard's CI card lists it. Delete the
   branch afterwards; the runner drops it.

**Stop or remove the runner:** `systemctl disable --now ticket-ci`. Nothing else depends on the runner.
`/home/ticketci/ci` and `/home/ticketci/.local/state/ticket-ci` can be removed. To remove everything,
run `userdel -r ticketci`, `rm -r /opt/ticket-ci` and `rm /etc/systemd/system/ticket-ci.service`. Remove
or rotate `KEYS/ci.token` on the broker host too.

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
  and would load `KEYS/ci.token` as a WORKER token. Before starting a rolled-back broker, stop the
  runner (`systemctl disable --now ticket-ci` on worker2) and remove `KEYS/ci.token` on the broker host.
  `deploy/staging/g20-rollback-check.sh` covers the migrated schema.

## How master and integration tickets use the result

- **Master.** Before merging or integrating a `wip/*` branch, look up the CI run for its head sha
  with `ci_status {branch, sha}`:
  - `passed` on the exact head: the full suite has already passed. The ticket's own gate can stay at
    typecheck plus the affected tests.
  - `failed`: the `failing` names are the starting point for a fix ticket. The per-run log on worker2
    (`/home/ticketci/.local/state/ticket-ci/logs/<sha8>.log`, readable by root) has the output, up to
    20 MB.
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

Set in `/home/ticketci/.config/ticket-ci/env` (`deploy/ci/env.example`) or the environment, with absolute paths.

| Variable | Default | Meaning |
| --- | --- | --- |
| `CI_REMOTE_URL` | (required on first start) | the public HTTPS URL; one with credentials is refused |
| `TICKET_BROKER_URL` | (unset: posting disabled) | the broker, `http://127.0.0.1:8765` on worker2 |
| `TICKET_CI_TOKEN_FILE` | `~/.config/ticket-ci/ci.token` | the `ci` actor's token (mode 600) |
| `TEST_DATABASE_URL` | (from `TEST_DATABASE_URL_FILE`) | passed to the masked steps via env only |
| `TEST_DATABASE_URL_FILE` | `~/.config/ticket-ci/test-database-url` | read when `TEST_DATABASE_URL` is unset |
| `CI_ENV_FILE` | `~/.config/ticket-ci/env` | the env file the runner reads at start |
| `CI_POLL_SECONDS` | 30 | poll interval |
| `CI_RUN_TIMEOUT_MIN` | 30 | cap per run (status `error`) |
| `CI_KILL_GRACE_MS` | 10000 | SIGTERM to SIGKILL grace when killing a run |
| `CI_POST_RETRY_SECONDS` | 300 | how long a post is retried on network errors and 5xx |
| `CI_TEST_CMD` | `bun run test:full --shards 8` | test command (for proofs) |
| `CI_CLONE_DIR` (or `CI_REPO`), `CI_RUNS_DIR`, `CI_STATE_DIR` | `~/ci/repo.git`, `~/ci/runs`, `~/.local/state/ticket-ci` | paths |
