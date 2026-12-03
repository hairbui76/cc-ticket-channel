# Deployment report: PostgreSQL store, operator chat, dashboard (2026-12-04)

## What is live

- **Broker:** `https://tickets.hairbui76.id.vn`. It runs from branch `production` (faee0f1) on the
  LXD VM `master`, as systemd unit `ticket-broker`.
  - The store is PostgreSQL 16 (`--database-url-file ~/.ticket-channel/database.url`).
  - The old SQLite file is no longer used.
- **Dashboard:** `https://tickets.hairbui76.id.vn/dashboard/`. Sign in with the A token. Its
  sections are Overview, Tickets, Workers (with session pins and Reset), Chat and History, plus a
  New ticket form.
- **Remote MCP:** `https://tickets.hairbui76.id.vn/mcp`, with OAuth (sign in by pasting an actor
  token) or a static bearer token.
- **Workers:**
  - `worker1` and `worker2` are Claude Code sessions in tmux (`w1claude`, `w2claude`), each
    started once. Their watchers were upgraded in place through `/mcp` → Reconnect, without
    restarting Claude.
  - `worker1-codex` runs in tmux `worker1-codex` from `~/ctc-runtime`, with one persistent App
    Server process and one thread (`~/.ticket-channel/worker1-codex.thread`).
  - `worker2-codex` is prepared (`~/ctc-runtime`, launcher `ticket-codex`) but not started, as
    before.
- **One session per actor:** worker1 and worker2 are pinned as `channel`, worker1-codex as
  `codex`. A is unpinned: the first A session (the Desktop connector or a Claude Code session on
  master) pins it. Reset any pin from the dashboard.

## Database

- PostgreSQL runs in k8s, namespace `hai`, StatefulSet `ticket-postgres`. Its manifest is
  `ticket-channel/postgres.yaml` in the k8s repo, and its data lives in
  `/mnt/ssdvolumes/ticket-postgres`.
- The broker connects as the non-superuser role `broker_app`. The password is in Secret
  `ticket-postgres-auth`, which is not in git.
- Migration from SQLite copied 14 tickets, 2 OAuth clients and 6 OAuth tokens, so existing
  connector grants keep working. Old tickets have NULL timestamps by design.
- SQLite backups taken before the cutover: `~/.ticket-channel/backup-sqlite-pre-pg-20261203T184356Z.sqlite3`,
  plus the original `tickets.sqlite3`. The systemd unit's previous version is
  `/root/ticket-broker.service.pre-pg-20261203T184356Z`.
- Nightly `pg_dump` runs at 02:30 Vietnam time (`ticket-pg-backup.timer` on master) into Google
  Drive `backups/ticket-channel/`. Dumps are kept forever.

## Verification

- `bun run typecheck` passes.
- `bun test`: 120 pass, 0 fail across 7 files.
  - The tests cover the core, OAuth, MCP, the dashboard API, end-to-end chat with real watcher and
    Codex worker processes, session pins and the reset semantics.
  - They also cover the review fixes: NUL input, the OAuth refresh race, the SSE lifetime, the
    Code Mode pool, replay order and audit volume.
- `smoke_test.py` passes in normal mode and in Code Mode.
- Independent reviews of the client and core branches were run, and every finding was fixed with
  tests.
- Browser checks used Chrome through Playwright at desktop 1440×900, iPhone 13 (390) and 360 px.
  - They ran first on staging, then on production.
  - Result: no horizontal overflow, no click interception, no JS or CSP errors, and all five
    tabs fit at 360 px.
- Live checks on production:
  - An operator message to worker1 got the reply "pong from worker1" through the `reply` tool,
    and A received its note.
  - Ticket `deploy-check-codex-1` on worker1-codex finished in about 5 s on the persistent thread.

## Rollback

1. Stop `ticket-broker`.
2. Restore `/root/ticket-broker.service.pre-pg-20261203T184356Z` to
   `/etc/systemd/system/ticket-broker.service`.
3. Run `git -C ~/cc-ticket-channel checkout feat/remote-mcp`.
4. Run `systemctl daemon-reload` and start the service.
5. The plugin caches keep `channel.py.pre-0.4`.

## Open items for the owner

- Nothing has been pushed to GitHub. The branches `production` and `integration` (master) and
  `feat/*` (workers) are local. Decide whether to merge into `main` and push.
- The k8s repo has uncommitted `ticket-channel/postgres.yaml` and `ticket-channel/ingress.yaml`.
- The Desktop connector, or a master A session with an API key, pins A when first used.
- `compose.yaml` was updated for Postgres but has not been run (Docker is not used here).
