# Development

English · [Tiếng Việt](development.vi.md) · [README](../../README.md)

[CODEMAP.md](../../CODEMAP.md) says which file does what. This page covers how the broker handles concurrency, the checks and tests, and notes for changing the adapters.

- [Setup](#setup)
- [Checks](#checks)
- [Run the tests](#run-the-tests)
- [Concurrency model](#concurrency-model)
- [Database migrations](#database-migrations)
- [What the adapters rely on](#what-the-adapters-rely-on)
- [The Rust broker and the benchmark](#the-rust-broker-and-the-benchmark)
- [Design documents](#design-documents)

## Setup

```bash
bun install --frozen-lockfile
bun run typecheck
```

Tests need a PostgreSQL role that may create databases. Each test file creates and drops its own `tc_test_*` database. For example, in Docker: `docker run -d --rm -e POSTGRES_USER=test -e POSTGRES_PASSWORD=test -p 127.0.0.1:55432:5432 postgres:16`.

```bash
TEST_DATABASE_URL=postgres://user:password@127.0.0.1/postgres bun test
TEST_DATABASE_URL=... uv run --with-requirements requirements.txt python smoke_test.py
```

## Checks

`bun run check:changed` is the one gate per ticket: run it once after the final edit ([how it picks tests](../check-changed.md)). The full suite (`bun run test:full --shards 12`) runs in CI ([docs/ci.md](../ci.md)); an integration runs it too, but only until CI is live.

## Run the tests

The channel tests use `scripts/test-venv.ts` to build and reuse a Python virtual environment with `requirements.txt` installed. Set `TICKET_PYTHON` to use an existing Python with those dependencies, or run `export TICKET_PYTHON="$(bun scripts/test-venv.ts)"` to reuse the cached interpreter across test shards.

`bun run test:full` runs every test file `bun test` would run in this repository (under `ts/` and `scripts/`; it prints the count), split into shards that run at the same time (4 by default, `--shards N` to change it). Like the integration runs, it removes the `TICKET_*` variables and prints their names, and sets `TICKET_FABLE_PROBE_SECONDS=0`. It keeps the test inputs `TICKET_REQUIRE_SANDBOX`, `TICKET_PYTHON` and `TICKET_STATUSLINE_PYTHON` when they are set. Each shard is its own `bun test` process with its own `TMPDIR` (and `TMP`, `TEMP`), and each test file still creates its own randomly named `tc_test_*` database. The runner prints the pass, skip and fail counts and the wall time for each shard and in total, names each failing test with its shard, and exits non-zero if any shard fails, crashes or hits its timeout (`--shard-timeout MIN`, default 30). Every process a shard starts carries a `TEST_FULL_RUN` marker. On a timeout, Ctrl-C, SIGTERM, SIGHUP or SIGQUIT, and when a shard ends, the runner stops every process with that marker, even one that left the shard's session: SIGTERM, then SIGKILL after a few seconds. Shards die with the runner too (`setpriv --pdeathsig KILL`). Shard logs stay in the `test-full-*` directory it prints. After the `Ran N tests` line it prints one machine-readable line for CI: `TEST_FULL_SUMMARY {"pass":N,"fail":N,"skip":N,"todo":N,"failing":["s2: test name"],"problems":["s3: CRASHED (exit 1); see …"]}`.

```bash
TEST_DATABASE_URL=... bun run test:full                # 4 shards
TEST_DATABASE_URL=... bun run test:full --shards 12
TEST_DATABASE_URL=... bun run test:full worker e2e     # only files whose path contains "worker" or "e2e"
TEST_DATABASE_URL=... bun run test:full --record       # also refresh scripts/test-durations.json
```

Shards are balanced by the per-file times in `scripts/test-durations.json` (by file size for a file not listed there). Refresh that file with `--record` after adding or changing slow tests. There is no isolated group: every file runs inside a shard. Claude sandbox self-checks can run in separate shards. Each check removes its own canaries and sweeps orphaned canaries once they are at least ten minutes old. The runner's own tests (`scripts/test-sharded.test.ts`) are part of the run; on their own they run with `bun test scripts/`.

## Concurrency model

The broker has one in-process writer. Every write (a ticket operation, a pin, presence, a report, an OAuth or Telegram write) runs as one job of a single write queue: one PostgreSQL transaction at a time, in arrival order. Writes cannot deadlock each other, and a waiting write holds no database connection. Reads (`list_workers`, `list_tasks`, `get_task`, the dashboard pages) run concurrently outside the queue. A Code Mode script is one job, with its reads on the same transaction. Pushes to watchers and dashboards go out only after the commit.

**Limits.** A job that runs longer than 30 seconds is rolled back with 503. When 1000 writes are already waiting, a new write gets 503 at once; clients retry shortly. Session releases, resets, stops and disconnects retry a busy queue for up to 30 seconds instead. A session that is already pinned reads without waiting for the queue. So does a pure read (`list_workers`, `list_tasks`, `get_task`, and on `/mcp` `initialize` and `tools/list`) from a session the broker has not cached, for example after a restart: the broker checks the pin row on the pool, and the pin itself is refreshed in the background. Every other request still pins through the queue and gets 503 while it is full.

**Public writes.** Writes that need no credentials (OAuth registration, authorization and tokens, dashboard sign-in) are limited to 8 at a time plus a per-address rate; beyond that they get 429. When the OAuth client table is full (500 clients), a registration first purges idle and never-used clients (at most once a minute) and gets 503 only if the table is still full. The client address behind a proxy: [Behind a reverse proxy](install.md#behind-a-reverse-proxy).

**Shutdown.** On shutdown the broker stops accepting connections and writes (503) and starts no new reconnect replay, finishes the accepted writes and answers their callers (up to 20 seconds), closes the remaining connections, gives Telegram up to 3 seconds to stop, lets the replays and pushes still running finish (up to 5 seconds; what is cut off logs a `skipped` line), then closes the database pool and exits. The worst case is about 30 seconds; give the service a stop timeout of at least 35 seconds.

**Metrics.** `GET /api/info` shows the queue's totals; signed in, `GET /api/write-queue` (and the overview's `write_queue`) shows per-operation counts and times. While busy, the server log prints a `write-queue:` metrics line every minute. The details are in the [design](../superpowers/specs/2026-12-04-postgres-chat-dashboard-design.md#14-broker-concurrency-model-goal-11).

## Database migrations

Migrations are an ordered list in [`ts/db.ts`](../../ts/db.ts); the broker runs the missing ones at start. The ones other documents refer to:

| Migration | Adds |
|---|---|
| 6, 8 | Token prices; Haiku 5.5's cache-read price |
| 9 | The session kind `claude`, next to `channel`, `codex`, `gemini` and `mcp`; the table `released_sessions` (actor, session_id, released_at, stopped), which records released sessions so they cannot pin again. `stopped` marks the current clean stop for notifications. |
| 10 | `ticket_leases` |
| 11 | The ticket status `cancelled`. Stop the broker before it runs ([runbook](../../deploy/systemd/README.md#goal-10-deploy-order-reassign-cancel-worker-state)). |
| 13 | `ticket_questions`; `rename-actor` covers its `worker` and `answered_by` |
| 20 | `identities`, `tickets.owner`, `ticket_leases.repo` |
| 21 | Passwords on identities |

## What the adapters rely on

**Verified on Claude Code 2.1.336** (`claude --help`, the bundle's schemas, and one captured headless run in `ts/testing/fixtures/claude-stream.jsonl`, redacted):

- the flags in [Claude worker](workers.md#claude-worker);
- an `--agents` entry is `{description, prompt, model?, effort?, tools?, …}`;
- `effort` takes `low|medium|high|xhigh|max`;
- the stream's `system/init`, `assistant`, `rate_limit_event` and `result` shapes;
- the assistant error values (`authentication_failed`, `billing_error`, `rate_limit`, `overloaded`, …);
- `--strict-mcp-config` connects no plugin MCP servers ("This session runs with --strict-mcp-config, which connects no plugin servers"), but it does not turn off plugin hooks: hence the separate `CLAUDE_CONFIG_DIR`;
- `CLAUDE_CODE_OAUTH_TOKEN` in the environment is used before any stored credentials (only `ANTHROPIC_API_KEY` comes first), so a fresh `CLAUDE_CONFIG_DIR` needs no `.credentials.json`;
- `--forward-subagent-text` forwards subagent text and thinking blocks (with `--print` and stream-json); its per-message usage is not documented, so the worker relies on `modelUsage` instead.

**What the staging check must confirm on the real `agy`:**

- `agy acp` and the two flags;
- whether `initialize` says `loadSession`;
- whether sessions return config options or `models`, and their format;
- whether `session/set_model` exists;
- the `agy models` output format;
- the quota error text of a prompt.

The staging checks are in [deploy/staging/README.md](../../deploy/staging/README.md).

## The Rust broker and the benchmark

`src/` holds an earlier broker in Rust with a SQLite store. If you switch back to the Rust broker, start the watcher with direct tools. Run one broker at a time against each database.

To reproduce the latency comparison, install Rust 1.100 or newer, Bun and uv. From the repository root run the following.

```bash
cargo build --release --locked
bun install --frozen-lockfile
uv run --no-project --with-requirements requirements.txt python benchmark.py
```

Example local run with 100,000 completed tickets, four connected workers, the same MCP watcher and 120 timed samples per case. The timer stops when the watcher has received the last assignment event. Model time and internet latency are outside this measurement.

| Dispatch | Rust p95 | TypeScript p95 | TypeScript Code Mode p95 |
| --- | ---: | ---: | ---: |
| 1 ticket | 2.73 ms | 2.27 ms | 3.70 ms |
| 8 tickets, direct calls in sequence | 21.98 ms | 17.74 ms | 4.39 ms in one batch |
| 8 tickets, direct calls in parallel | 16.65 ms | 19.03 ms | 4.39 ms in one batch |

Single-ticket results varied between runs. Batching is the main gain here. It reduces the number of MCP calls and commits the assignments in one transaction.

## Design documents

- [Broker, chat and dashboard](../superpowers/specs/2026-12-04-postgres-chat-dashboard-design.md)
- [Several coordinators](../superpowers/specs/2026-12-20-multi-coordinator-design.md)
- [Passwords and the Identities tab](../superpowers/specs/2026-12-22-passwords-identities-ui-design.md)
- [docs/ask-master.md](../ask-master.md), [docs/leases.md](../leases.md), [docs/check-changed.md](../check-changed.md) and `docs/design/`
