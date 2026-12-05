# PostgreSQL store, operator chat and dashboard — design and contract

Date: 2026-12-04 · Status: approved direction. This is the contract shared by parallel workers.

## Intent

The owner manages the ticket broker from a web dashboard. They want to see status, permanent
history and the workers, and to **chat both with coordinator A and with any worker**, including
redirecting a worker in the middle of a ticket. History must be kept forever, so the store moves
from SQLite to PostgreSQL. Grafana is not wanted; the dashboard is the UI.

Decisions already made:

- **PostgreSQL 16** is the only store, reached through Bun's built-in client (`Bun.sql`). The
  SQLite store is removed. A one-off command migrates existing data.
- Chat goes to Claude Code sessions as a Channels `message` event, and they answer with a new
  `reply` operation. A running Codex worker gets the message through App Server `turn/steer`.
  **Stop** uses `turn/interrupt`.
- Every operator message to a worker also posts a **note to A** (in A's conversation and as an
  event to A's watcher), so A's plan stays in sync.
- Messages only; there is no live stream of command or file activity.
- The dashboard is served by the broker at `/dashboard/`. Only the holder of the **A token**
  signs in (operator = coordinator owner).
- Events and messages are **append-only and never deleted**.

## Non-goals

Grafana, multiple coordinators, deleting or editing history, live activity streams, cancel and
reassign operations, and push to remote `/mcp` clients.

## 1. Configuration

- `serve` gains `--database-url-file PATH`. The file holds one line, a `postgres://` URL. The env
  var `TICKET_DATABASE_URL` is used if the flag is absent. `--db` is removed from `serve`.
- New command: `bun ts/broker.ts migrate-sqlite --db OLD.sqlite3 [--database-url-file PATH]`. It
  copies tickets (in rowid order, preserving it as `seq`) and OAuth clients and tokens. It is
  idempotent: rows that already exist are skipped. Timestamps for old tickets are NULL, with no
  invented times.
- Schema migrations run at startup from an ordered list inside the code, recorded in a
  `schema_migrations(version int primary key, applied_at timestamptz)` table.
- Tests read `TEST_DATABASE_URL`, and each test file uses its own throwaway database or schema.
- `serve` takes `--coordinator ID` (env `TICKET_COORDINATOR`, default `A`): the coordinator's
  actor ID. It must be an actor ID and `<keys>/<ID>.token` must exist; every other actor is a
  worker. `init` and `add-worker` take the same option, so `init` creates `<ID>.token` and
  `add-worker` requires it. Below, "A" means this configured ID.
- `serve` takes `--coordinator-label NAME` (env `TICKET_COORDINATOR_LABEL`, default the
  coordinator's ID): the name the dashboard and the `/mcp` coordinator instructions show for it.
  It is 1 to 40 characters on one line and must not equal another actor's ID
  (case-insensitive). The actor ID itself is what tokens, OAuth grants, the protocol, database
  rows and every API field use.
- Every running broker holds a PostgreSQL advisory lock (`BROKER_LOCK`) in shared mode on a
  reserved connection for its whole life, so tools that must not run beside a broker can tell.
- New command: `bun ts/broker.ts rename-actor --from ID --to ID`, for example to rename the
  coordinator `A` to `master` (see **Renaming an actor** below).

**Renaming an actor.** `rename-actor` rewrites one actor ID everywhere the database stores one,
in one transaction:

- columns `tickets.worker`, `events.actor`, `messages.peer`, `messages.sender`,
  `actor_sessions.actor`, `actor_usage.actor`, `usage_samples.actor`, `oauth_codes.actor`,
  `oauth_tokens.actor`, `model_config_desired.actor`, `model_config_reports.actor` and
  `token_events.actor`, and the top-level `events.data` keys `worker`, `peer`, `sender` and
  `actor`. Free text (ticket bodies, results, message bodies, notes) stays unchanged.
- The database URL comes from `--database-url-file`, else `--database-url`, else
  `TICKET_DATABASE_URL`, else `DATABASE_URL`; it is never printed.
- **Stop the broker first.** It refuses (changing nothing) when a broker holds `BROKER_LOCK`;
  when other clients are connected (unless `--ignore-other-connections`); when it cannot lock
  the 11 tables it writes within a 5 s `lock_timeout`; when the schema is not the one it knows
  (maximum migration 8, and no unknown actor-like column); and when the new ID already has rows
  while the old one has some (it never merges two actors).
- `--dry-run` prints the per-column counts and rolls back. A second run says "already renamed".
- Exit status: 0 renamed, already renamed or nothing to do; 1 refused or failed; 2 usage error.
- Files outside the database are not touched: rename `<keys>/<ID>.token` (same content), the
  OAuth config's `actors` map and the client's per-actor files yourself.

## 2. Schema (PostgreSQL)

```sql
CREATE TABLE tickets (
  seq          bigserial UNIQUE,                 -- ordering, replaces SQLite rowid
  id           text PRIMARY KEY,
  worker       text NOT NULL,
  body         text NOT NULL,
  status       text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed')),
  result       text,
  acknowledged boolean NOT NULL DEFAULT false,
  created_at   timestamptz DEFAULT now(),        -- NULL only for migrated legacy rows
  claimed_at   timestamptz,
  finished_at  timestamptz,
  acked_at     timestamptz
);
CREATE INDEX tickets_worker_pending ON tickets(worker) WHERE status IN ('queued','running');
CREATE INDEX tickets_result_pending ON tickets(acknowledged) WHERE status IN ('done','failed');

CREATE TABLE events (                            -- append-only audit log, never deleted
  id        bigserial PRIMARY KEY,
  at        timestamptz NOT NULL DEFAULT now(),
  kind      text NOT NULL,   -- assigned|claimed|finished|acked|message|note|stop|presence
  actor     text NOT NULL,   -- 'A', a worker id, or 'operator'
  ticket_id text,
  data      jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX events_ticket ON events(ticket_id, id);
CREATE INDEX events_kind ON events(kind, id);

CREATE TABLE messages (                          -- append-only; only delivered_at is ever updated
  id           bigserial PRIMARY KEY,
  at           timestamptz NOT NULL DEFAULT now(),
  peer         text NOT NULL,   -- the conversation: the actor the operator talks with
  sender       text NOT NULL,   -- 'operator' or the actor id (= peer)
  kind         text NOT NULL CHECK (kind IN ('chat','note')),  -- note: system note, used in A's thread
  body         text NOT NULL,
  ticket_id    text,
  delivered_at timestamptz      -- set when pushed to a connected watcher/worker; NULL = pending
);
CREATE INDEX messages_peer ON messages(peer, id);
CREATE INDEX messages_pending ON messages(peer, id) WHERE delivered_at IS NULL;

CREATE TABLE dashboard_sessions (
  session_digest text PRIMARY KEY, key_digest text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL);
```

The OAuth tables from `ts/oauth.ts` are ported one-to-one. Integer millisecond columns may stay
integers (`bigint`).

`events` kinds and their `data`:

- `assigned` {worker, body}
- `claimed` {}
- `finished` {status, result}
- `acked` {}
- `message` {message_id, peer, sender}
- `note` {message_id}
- `stop` {worker}
- `presence` {worker, online, client}

## 3. Broker behaviour (TypeScript, `ts/`)

- `operate()` and `dispatch()` become async. **The JSON shapes returned by every existing
  operation stay identical:** `acknowledged` is still the number 0 or 1, and `list_tasks` is
  still newest-first, now by `seq`.
  - Ticket objects may gain `created_at`, `claimed_at`, `finished_at`, `acked_at` (ISO strings
    or null) and `seq`.
  - Status transitions must be atomic in SQL, for example
    `UPDATE … WHERE id=$1 AND status='queued' RETURNING …` for a claim.
  - Each transition writes its `events` row in the same transaction.
- Code Mode keeps its synchronous script API `ticket.call(op, args)`. The host side uses the
  quickjs-emscripten **asyncify** build, so each call awaits the database. The whole script runs
  in one Postgres transaction, with the same limits: 32 calls, 100 ms of CPU budget excluding
  database waits (or a 2 s wall clock), and 256 KiB.
- **New operation `reply`**, allowed for every actor, in `/v1/tools/reply`, MCP `tools/call` and
  Code Mode:
  - args `{ body: string 1..12000, ticket_id?: ticket id }`;
  - inserts `messages(peer=actor, sender=actor, kind='chat')` and `events(kind='message')`;
  - returns `{ id, at }`;
  - pushes the message to dashboard SSE subscribers.
- **WebSocket `/v1/events`.**
  - A client may send the header `X-Ticket-Client: claude-channel`, `codex-worker` or
    `gemini-worker` (section 9). Anything else counts as `unknown`. The broker keeps `{online, client, last_seen, account}` per actor in
    memory and writes `presence` events on connect and disconnect.
  - A client may also send `X-Ticket-Account: <text>` on the upgrade: the account it is signed in
    with, usually an email. It must be 1..200 printable characters that pass the storable-text
    rules (surrounding spaces are trimmed; UTF-8 bytes are decoded). An invalid value is ignored
    (treated as absent), never an error. Each connect of the pinned session stores the value, or
    null when none was sent, in `actor_sessions.account` (migration 2).
    Clients send it on every (re)connect upgrade only, never on `/v1/tools/*` calls, and never send
    a token or key in it; the two clients in this repository send printable ASCII only (an email
    address or "API key") and omit the header when they have no valid label.
    They take the first valid one of: env `TICKET_ACCOUNT`; the first line of an account file, which
    can change without restarting the client's host session; then the client's own login
    (`~/.claude.json` `oauthAccount.emailAddress` or "API key" for the watcher,
    `$CODEX_HOME/auth.json` for Codex). The account file is `TICKET_ACCOUNT_FILE` if set, otherwise
    the per-actor `~/.ticket-channel/<actor>.account`, so a Claude watcher and a Codex worker on
    the same machine keep separate labels. Only the watcher also falls back to the legacy shared
    `~/.ticket-channel/account`; the Codex worker never reads it.
  - Existing events are unchanged: `{id, worker, status, kind: assigned|recover|result}`.
  - New event `message`:
    `{kind:"message", message_id, peer, sender, body, ticket_id|null, note:boolean, at}`.
    It is sent to the watcher of `peer`. A `note` is sent to A.
  - New event `stop`: `{kind:"stop", ticket_id, message_id|null}`, sent only to `codex-worker`
    clients. For any other client the broker turns a stop request into an operator `message`
    ("Operator asks you to stop work on <ticket>").
  - Pending messages (`delivered_at IS NULL`) for that peer replay on connect, oldest first,
    after the ticket replays. `delivered_at` is set when `ws.send` succeeds.
- `/mcp` gains the `reply` tool for every role. Instructions mention operator messages. Tool sets
  follow the role ("coordinator" or "worker"), never a literal actor ID.
- `assign_task` takes an optional `force`, and new work for an unavailable worker is refused
  (section 8, **Availability**). `list_workers` reports each worker's availability.
- **`GET /v1/me`** with an actor's bearer key returns
  `{actor, coordinator, label, role: "coordinator"|"worker"}`. It needs no `X-Ticket-Session`
  and pins nothing, so a client can learn its role before it connects; a mismatched
  `X-Ticket-Actor` is 403 and a non-GET 405. A broker from before this endpoint answers 404:
  clients then assume the coordinator is `A`.

## 4. Dashboard HTTP API (same origin, JSON)

**Authentication.**

- `POST /api/session` takes `{token}`. Only a static token whose actor is the coordinator
  (section 1, default **A**) is accepted.
  - It creates a session: 32 random bytes, of which only the digest is stored, lasting 30 days
    and extended on use.
  - It sets the cookie
    `tc_session=<value>; HttpOnly; SameSite=Strict; Path=/; Secure (when --public-url is https)`.
  - Failures share the global sign-in failure limiter.
  - It returns `{actor, label}`: the coordinator's configured ID and its label (section 1).
- `DELETE /api/session` signs out. `GET /api/me` returns `{actor, label}` or 401.
- `GET /api/info` needs no session and returns `{coordinator:{actor, label}, write_queue}`, so the
  sign-in page can name the coordinator. The dashboard takes the coordinator's ID from here and
  from `/api/me`; it never assumes `A`. `write_queue` holds the write queue's totals only
  (section 14); the full stats need sign-in.
- Every other `/api/*` call needs the session cookie. Every non-GET call also needs the header
  `X-Ticket-Dashboard: 1` (CSRF). This includes the sign-in `POST /api/session` and the sign-out
  `DELETE /api/session`, so the UI must send the header on them too; without it the broker
  answers 403.
- Sessions are bound to the A key digest, so rotating `A.token` ends them.
- Errors are `{error: string}` with a 4xx status.

**Endpoints.** Lists are paginated with `limit` (default 50, maximum 200) and a `before_*`
cursor.

- `GET /api/overview` returns
  `{ counts:{queued,running,done_today,failed_today,cancelled_today,awaiting_ack}, workers:[Worker], attention:[{ticket_id,worker,reason,detail}], throughput:[{hour,done,failed}] }`.
  - `Worker` is `{id, online, state, stopped_at|null, client, current_ticket|null, last_seen|null, session|null, account|null}`;
    `state` is `online`, `stopped` or `offline` (section 13).
    `account` is the pin's stored account, else the last one the broker saw for the actor.
  - `client` is `claude-channel`, `codex-worker`, `unknown`, `mcp` or null (see **Presence**).
  - `reason` is `failed` (not acknowledged), `awaiting_ack`, `long_running` (running for 30
    minutes or more) or `worker_offline` (queued for an offline worker).
  - `throughput` has 12 hourly buckets ending with the current hour, which is partial (so work
    finished in this hour shows at once). `hour` is the bucket start as an ISO string.
  - "today" means the broker's local day.
- `GET /api/tickets?status=&worker=&q=&limit=&before_seq=` returns
  `{tickets:[Ticket], next_before_seq|null}`.
  - `status` also accepts `awaiting_ack`.
  - `q` matches the id or body, case-insensitive.
  - Results are newest first.
- `GET /api/tickets/:id` returns `{ticket, events:[Event], messages:[Message]}`. The messages are
  those with that `ticket_id`.
- `POST /api/tickets` takes `{id, worker, body, force?}`. It runs the same path as A's
  `assign_task` (so an unavailable worker gives 409 unless `force: true`, audited with `by:
  "operator"`; section 8) and returns the Ticket. Errors keep `operate()`'s messages and statuses.
- `POST /api/tickets/:id/ack` runs the same path as `ack_result` and returns the Ticket.
- `GET /api/events?kind=&ticket_id=&actor=&limit=&before_id=` returns
  `{events:[Event], next_before_id|null}`, newest first.
- `GET /api/conversations` returns
  `[{peer, online, client, last_seen|null, account|null, last:Message|null}]` for A and every
  worker, with the same presence and account as `Worker`.
- `GET /api/messages?peer=&limit=&before_id=` returns `{messages:[Message], next_before_id|null}`.
  Within a page the messages run oldest to newest; the cursor goes back in time.
- `POST /api/messages` takes `{peer, body, ticket_id?}` (body 1..12000).
  - It stores an operator chat message in `peer`'s conversation and pushes it.
  - If `peer` is not A, it also stores a note in A's conversation and pushes it to A: "Operator
    messaged <peer> [on <ticket>]: <body>".
  - It returns `{message, note|null}`.
  - A message to an offline actor stays pending and is delivered when the actor connects.
- `POST /api/workers/:id/stop` takes `{ticket_id}`.
  - It returns 409 unless that ticket is running on that worker.
  - It sends `stop` to a codex-worker, or converts it into a message for any other client. It
    also writes a `stop` event and a note to A.
  - It returns `{ok:true, delivered:"stop"|"message"}`.
- `GET /api/stream` is a Server-Sent Events stream:
  - `event: event` carries an Event;
  - `event: message` carries a Message;
  - `event: presence` carries a Worker.
  - A `: ping` comment is sent every 25 s.

**Shapes.**

- `Ticket` = `{seq,id,worker,body,status,result,acknowledged(0|1),created_at,claimed_at,finished_at,acked_at}`
- `Event` = `{id,at,kind,actor,ticket_id,data}`
- `Message` = `{id,at,peer,sender,kind,body,ticket_id,delivered_at}`
- All times are ISO 8601 strings or null.

**Presence.** An actor is online while it has a connected `/v1/events` watcher (`client` is the
watcher's kind). `/mcp` is stateless, so an actor whose pin has kind `mcp` (for example A used
from Claude Desktop) is online with `client:"mcp"` while the pin's `last_seen_at` is within the
last 5 minutes. Every authenticated `/mcp` request refreshes `last_seen_at`, at most once per 30 s
per actor. `/mcp` activity writes no `presence` events rows; the SSE stream gets a `presence`
Worker when such an actor becomes active and when its 5 minutes run out. `last_seen` is the
later of the broker's memory and the pin's `last_seen_at` (the pin's alone for `mcp`), so it
survives a restart. `GET /api/sessions` and `Worker.session` report `online` the same way.
**Heartbeat (Goal 10).** While a watcher is connected, the broker refreshes its pin's
`last_seen_at` every 60 s, with one batched `UPDATE` for all connected watchers; a connect and a
disconnect set it too. Every `last_seen` is the database's `now()`. So `last_seen` is a liveness
signal: at most a minute old while connected, the disconnect time afterwards, and the same in the
next broker process.
Messages to an `mcp` actor stay queued: `/mcp` clients are never pushed anything.

**Display.** The UI names A by the coordinator label everywhere it shows an actor: the header
("Signed in as <label>"), sign-in text, conversations and the chat thread title, worker cards,
history actor and details, ticket timelines ("Assigned by <label>"), filters, notes, toasts and
confirmations. Requests and filter values keep the ID `A`. An `mcp` actor shows as "Active via
MCP · seen <relative>"; an offline actor as "Offline · last seen <relative>". The account shows
under the name on each worker card and in the chat thread header, on one line with an ellipsis
and the full value in a `title` attribute, or "—" when unknown.

**Cards.** Card grids (Workers, Overview tiles) use equal-height rows (`grid-auto-rows: 1fr`,
stretched items); the Workers grid uses `repeat(auto-fill, minmax(min(280px, 100%), 1fr))` so the
last row keeps the same card width. Every worker card, the coordinator's included, has the same
one-line sections in this order: header (name, kind), account, status, current ticket, counts,
session pin box, actions (pinned to the bottom). The coordinator's counts are "awaiting ack" and
"assigned today", and its current ticket is "—". The pin box has the session id and kind on line
1, pinned and seen on line 2 and **Reset session** at its top right; without a pin it reads "No
session pinned" at the same size.

**Workers tab: tags, filter and sort.** Each card header has a tag chip next to the name:
"Claude" (client `claude-channel`), "Codex" (`codex-worker`) or "MCP" (an `mcp` pin), taken from
the live or last client, else the pin's kind, else inferred from the actor id ("codex" in it means
Codex, otherwise Claude; an inferred chip is dashed and says so in its title). The coordinator card
adds a "Coordinator" chip. Above the grid, filter chips All / Claude / Codex (with counts; MCP
actors show under All) and a Sort select: **Tag** (default: Claude, Codex, then MCP; within a
group by quota descending, then name), **Quota (highest first)**, **Quota (lowest first)** and
**Name**. Quota is the highest `used_percent` of the actor's windows, else spend against its
limit; actors without usage data come last in both quota orders. The coordinator card stays
first unless the filter excludes its tag. Filter and sort are kept in `localStorage`; live
updates re-sort without moving the scroll position or the keyboard focus.

**Overview Accounts: Cards | Table.** The Accounts section defaults to a card grid (auto-fill
columns of at least 280 px: 4 at 1440 px, 2 near 700 px, 1 on phones; rows of equal height). Each
card has the account (ellipsis if long) with its Claude/Codex/MCP tags and actor chips on two
fixed lines, so the rings line up across cards; then the rings side by side (compact meters that
share the width, so three fit, e.g. a "7 days · Fable" window), or the spend figure for an API
key; then "updated X ago". The earlier row layout is the Table view. A Cards | Table toggle in the
section header (a button group with `aria-pressed`) is kept in `localStorage` (`tc-accounts-view`,
inside try/catch). Both views, and the "Show as table" figures, are sorted by quota, highest
first, rows without usage last.

**Theme.** The header has a Light / Dark / System control (a labelled group of buttons with
`aria-pressed`). No stored choice means light. The choice is kept in `localStorage` (`tc-theme`,
read and written inside try/catch) and applied as `data-theme="light|dark"` on `<html>`, first by
`theme.js` (a classic script in `<head>`, before the first paint) and then by `app.js`; System
follows `prefers-color-scheme` live. Text colours keep at least 4.5:1 contrast in both themes.
The header and tab bar never scroll: they wrap, and their overflow stays visible.

**Static UI.** Files in the repo folder `dashboard/` are served at `/dashboard/` with
`Content-Security-Policy: default-src 'self'; frame-ancestors 'none'; base-uri 'none'`. `/dashboard`
redirects to `/dashboard/`.

## 5. Clients

**`channel.py` (Claude Code watcher).**

- It imports `statusline.py`, `oauth.py` and `quota_probe.py` from its own directory, so the
  installed plugin directory (`${CLAUDE_PLUGIN_ROOT}`) must hold `statusline.py` next to
  `channel.py`, with those two and `requirements.txt`. Without it the watcher fails at start
  (`ModuleNotFoundError`). A marketplace install copies the whole repository; a hand-made plugin
  directory must copy all of them.
- It connects with `X-Ticket-Client: claude-channel`.
- Before answering `initialize` it asks `GET /v1/me` for its role and the coordinator's label (a
  404 means coordinator `A`). The wait is capped at 10 s (`TICKET_IDENTITY_WAIT`), because the
  broker may be down while Claude Code starts the watcher; after that the role comes from
  `TICKET_COORDINATOR` (default `A`), with one stderr line.
- A `message` event becomes a channel notification:
  - text: "Operator message[ about ticket X]: <body> — answer with the reply tool";
  - `meta`: `{event:"message", message_id, ticket_id, sender, note}`.
- A note (to A) becomes "Operator note: <body>". No reply is expected.
- New tool `reply` `{body, ticket_id?}` for every role, also listed in Code Mode `search_tools`.
- Instructions: messages from `sender:"operator"` come from the authenticated human operator. Act
  on them within your normal permissions and answer with `reply`.

**`ts/codex-worker.ts` (Codex worker).**

- It connects with `X-Ticket-Client: codex-worker`.
- Its Codex sandbox comes from `--sandbox full|workspace` (env `TICKET_CODEX_SANDBOX`), with
  `--writable-root PATH` and `--network on|off` in workspace mode (section 7).
- At startup it asks `GET /v1/me` and refuses to run as the coordinator (a 404 means coordinator
  `A`; if the broker cannot be asked it starts anyway, and the broker still keeps the coordinator
  and worker tools apart).
- On a `message` event:
  - while a ticket's turn is running, it forwards the body with App Server `turn/steer` on that
    thread and turn, then calls `reply` with "Steer delivered to the running turn.";
  - when idle, it calls `reply` with "No running turn to steer; assign a ticket instead."
- On a `stop` event for the running ticket, it calls `turn/interrupt`, then `finish_task` with
  `failed` and "Stopped by operator", then `reply` to confirm.
- Check the generated App Server schema (`codex app-server generate-json-schema`) for the exact
  `turn/steer` and `turn/interrupt` params.

**`dashboard/` (static, vanilla HTML/CSS/JS, no build step, no CDN).**

- It implements the approved mockup (https://claude.ai/artifact/BeJnRFwPXNq65DiVxxxmAg): a sign-in
  screen, Overview, Tickets (filters, detail with timeline, Acknowledge, Retry as new ticket, a
  per-ticket message box), Workers, Chat (conversation list, thread, Send / Steer / Queue, and
  Stop for a running Codex worker), History, and a New ticket form.
- Live updates come from `/api/stream`. The page works at phone width. It uses system fonts only,
  since the CSP is `self`.
- For development, provide `dashboard/dev/mock-server.mjs`, a plain Node or Bun server that
  implements this API with fixtures and serves `dashboard/`.

## 6. Done means

- `bun run typecheck` passes.
- `bun test` (all files, including the existing remote MCP tests ported to Postgres) and
  `smoke_test.py` pass against Postgres.
- New tests cover: timestamps and events per transition, reply, message delivery and replay,
  notes to A, stop conversion, dashboard auth and CSRF, every API endpoint, SSE, and
  migrate-sqlite.
- No secrets are committed. Production data and services are not touched by workers.

## 7. One session per actor (owner rule, mandatory)

The owner's rule is that every actor **signs in once and keeps one session**. Every call is
attached to that original session. Nothing may spawn a new session per ticket or message, and a
replacement session is allowed only when the owner presses **Reset session** in the dashboard.

**Pinning in the broker.**

- New table:
  ```sql
  CREATE TABLE actor_sessions (
    actor text PRIMARY KEY, session_id text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('channel','codex','mcp')),   -- migration 5 adds 'gemini'
    pinned_at timestamptz NOT NULL DEFAULT now(), last_seen_at timestamptz NOT NULL DEFAULT now());
  ```
- The first authenticated access by an actor pins its session. After that, any access by that
  actor with a different session id is rejected with **409**
  `{"error":"<actor> is pinned to another session; reset it from the dashboard"}`. Writing a
  `session_rejected` event records each rejection. The pin survives disconnects and broker
  restarts, so the same session reconnects freely.
- **Where the session id comes from.**
  - Channels watcher and Codex worker: the header `X-Ticket-Session: <uuid>`, generated once per
    process and sent on the `/v1/events` WebSocket **and** on every `/v1/tools/*` call. Requests
    to `/v1/*` without the header get 400.
  - `/mcp` through OAuth: `mcp:<oauth token family>`. A refreshed token keeps its family, so it
    stays on the same session. Signing in again on the consent page creates a new family and is
    therefore rejected while pinned.
  - `/mcp` through a static bearer: `mcp:static`. The first such use pins it.
- So **the coordinator has exactly one session**: either its Claude Code watcher (`channel`) or a
  remote connector (`mcp`), never both. `GET /v1/me` is the one `/v1` call that needs no session
  header and never pins.
- The dashboard is the operator, not an actor session. It uses its own cookie session and is
  never pinned or rejected.
- `POST /api/actors/:id/reset-session` deletes the pin, closes that actor's live WebSocket (close
  code 4000), and writes a `session_reset` event `{actor, session_id_short|null, failed_tickets}`.
  The next session to arrive pins.
  - The old client must make no further calls after close 4000, since any call with the old
    session id would pin it again. Its running work is therefore orphaned: in the **same
    transaction** as the pin deletion, every ticket of that actor with status `running` becomes
    `failed` with the result "Session reset by operator: the session that claimed this ticket was
    replaced. Inspect the workspace before retrying." Each gets a `finished` event with actor
    `operator`, and after commit A gets the usual `result` push, exactly as for a normal finish.
  - Queued tickets stay queued for the next session.
  - It returns `{ok:true, actor, failed_tickets:[ids]}`. The dashboard confirmation says that
    running tickets will be marked failed, and the toast lists them.
- `GET /api/sessions` returns
  `[{actor, session_id_short, kind, pinned_at, last_seen_at, online, account|null}]`, where
  `account` is the `X-Ticket-Account` the pinned session sent on its last connect (section 3).
  The overview's `Worker` also gains `session` (the same object, or null). The dashboard shows
  the pin for A and every worker, with a **Reset session** button behind a confirmation.

**Codex worker: one long-lived session.**

- `ts/codex-worker.ts` / `ts/codex-app-server.ts` start **one** `codex app-server` process when
  the worker starts and keep it for the worker's whole life. It is never spawned per ticket.
- The worker creates **one thread** on first start and persists its id in
  `~/.ticket-channel/<actor>.thread`. On a later start of the same worker process it resumes that
  thread, if the App Server schema offers `thread/resume`. Otherwise it reports that it cannot
  continue and exits.
- Every ticket is a **new turn (`turn/start`) on that thread**. Steer and stop target that thread
  and its current turn. Use the App Server's `thread/compact/start` when the context grows large.
- If the app-server process dies, the worker logs the error and **exits non-zero instead of
  respawning**. The owner decides whether to start it again, which needs a dashboard reset if
  the session id changes.
- Sandbox: `--sandbox full|workspace` (env `TICKET_CODEX_SANDBOX`, default workspace; the flag
  wins). Names follow the App Server schema of codex-cli 0.173.
  - workspace: `thread/start` and `thread/resume` send `sandbox: "workspace-write"`; each
    `turn/start` sends `sandboxPolicy {type: "workspaceWrite", writableRoots: [cwd,
    ...--writable-root], networkAccess: --network on|off (default off), excludeSlashTmp: true,
    excludeTmpdirEnvVar: true}`.
  - full: `sandbox: "danger-full-access"` and `sandboxPolicy {type: "dangerFullAccess"}`;
    `--writable-root` and `--network` are rejected with it.
  - `approvalPolicy` is `"never"` in both modes. `thread/resume` carries the sandbox, so a
    persistent thread follows the current setting. One start log line shows the effective
    sandbox, with no environment values.

## 8. Usage reports (plan limits and spend)

Clients report the usage they observe, so the dashboard can show each account's plan limits.
`channel.py` (with `statusline.py`) and `ts/codex-worker.ts` send the reports; the broker only
stores and shows them.

**Endpoint.** `POST /v1/usage`, with the same authentication and headers as `/v1/tools/*`: the
bearer token, `X-Ticket-Session` (400 without it) and the pin rules of section 7 (409 for another
session). It is **not** an MCP tool and not reachable from Code Mode. The body is JSON of at most
8 KiB (413 when larger):

```
{ "source": "claude-statusline" | "codex-app-server" | "gemini",
  "plan": string | null,
  "observed_at": ISO 8601 time,
  "windows": [ { "id": string (<= 32 chars), "label": string (<= 40 chars),
                 "used_percent": number 0..100, "resets_at": ISO | null,
                 "window_minutes": int | null } ]            (at most 4),
  "spend":  { "used_usd": number >= 0 | null, "limit_usd": number > 0 | null,
              "period": "session" | "month" | "day" | null } | null,
  "tokens": { "input": int | null, "output": int | null, "total": int | null,
              "period": "session" | "day" | "month" | null } | null,
  "blocked": { "reason": "credits" | "billing" | "quota" | "rate_limit",
               "message": string (one line, <= 300 chars, no secrets),
               "since": ISO time } | null }
```

- Unknown fields are ignored and not stored. Missing nullable fields are null; a missing
  `windows` is `[]`. Invalid values are rejected with 400 `{error:"Invalid usage field: <name>"}`.
  Text must be one line of storable text, window ids must be unique, integers non-negative (and
  `window_minutes` positive), `observed_at` at most 10 minutes ahead of the broker's clock, and
  `plan` at most 64 characters. Times are stored as UTC ISO strings.
- The response is `{ok:true}`.
- **`blocked`** says the client cannot work now. Each report is a full snapshot: the client keeps the
  blocked state and sends it in every report until it clears; absent or `null` means not blocked.
  It is stored with the report and in the samples. How the clients set and clear it:
  - The Codex worker: a turn that fails for credits, billing, quota or rate limit sets it at once
    (the message has token-like strings and environment values redacted, and control and format
    characters removed). Credits and billing clear only when a turn completes; quota and
    rate_limit also clear when every reported window is back under 100%.
  - `channel.py`: the Fable probe's general 429 rejection sets `quota` ("Claude <claim> limit
    reached"); a successful probe, or status-line headroom after `since`, clears it. A rejection
    for the Fable model only is reported as the `seven_day_fable` window at 100%, not as a block.
- Window ids: for Claude, `five_hour` ("5 hours") and `seven_day` ("7 days"). For Codex, the App
  Server rate-limit windows, labelled from `window_minutes`: 300 is "5 hours", 10080 is "7 days",
  otherwise "N minutes", "N hours" or "N days".
- Claude per-model limits come from the watcher's optional probe (a one-token request to the
  Fable model with the setup token in `~/.ticket-channel/claude-oauth.token`, at most every
  15 minutes), which reads the `anthropic-ratelimit-unified-<claim>-utilization` and `-reset`
  headers. The claim `7d_oi` is `seven_day_fable` ("7 days · Fable", `window_minutes` 10080);
  any other claim except `5h` and `7d` is `unified_<claim>` labelled with the claim (cut to 32
  and 40 characters). The watcher appends these after the status line windows, skips ids already
  present, keeps at most 4 windows, and drops a probe result once it is 6 hours old. The broker
  accepts them like any other window; the dashboard labels `seven_day_fable` "Fable · 7 days",
  and worker cards show up to 3 meters.

**Storage** (migration 3).

- `actor_usage(actor PK, account, data jsonb, observed_at, received_at)` holds the latest report
  per actor. `account` is the pinned session's account (section 3) when the report arrives. A
  report older than the stored `observed_at` is ignored.
- `usage_samples(id, actor, account, observed_at, data jsonb)` gets a row only when the data or
  the account changed since the actor's last sample, or when at least 5 minutes (by
  `observed_at`) passed since it. Samples are kept forever, indexed on `(account, observed_at)`.

**API.**

- `Usage` is the stored data plus `observed_at` and `received_at`:
  `{source, plan, windows, spend, tokens, observed_at, received_at}`.
- `Worker` (overview and SSE `presence`), `GET /api/sessions` items (and `Worker.session`) and
  `GET /api/conversations` items carry `usage: Usage | null`.
- `GET /api/accounts` returns one row per distinct account, from the pins and the reports:
  `[{account, actors:[ids], usage: Usage|null (the freshest of its actors), observed_at|null}]`.
  An actor with no known account gets its own row (`account: null`) if it reported usage, and none
  otherwise. Named accounts come first, sorted; null rows last.
- `GET /api/usage/history?account=&since=&limit=` returns
  `{samples:[{id, actor, account, observed_at, data}], next_since|null}` oldest first. `account`
  matches exactly (empty means all), `since` is an inclusive ISO time, and `limit` defaults to 500
  (at most 5000). When more remain, `next_since` is the last sample's time; the next page starts
  there, so de-duplicate by id.
- SSE `event: usage` carries `{actor, account, usage}` after each stored report, followed by a
  `presence` event with the actor's Worker (so availability changes reach dashboards at once).
- **Refresh on demand** (owner request C2). A watcher that can report on request sends
  `X-Ticket-Capabilities: usage-refresh` on its `/v1/events` upgrade. The header is a
  comma-separated token list of at most 200 characters; tokens are case-insensitive, unknown
  tokens are ignored, and an over-long header declares nothing. The capabilities belong to that
  connection and are listed per pin in `GET /api/sessions` items as `capabilities: [..]` (sorted;
  `[]` when the pinned session is not connected).
  - `POST /api/usage/refresh` (dashboard session and `X-Ticket-Dashboard`, no body) sends the live
    event `{"kind":"usage_refresh","request_id":"<uuid>"}` only to connected workers that declared
    `usage-refresh`, never to the coordinator. Older clients get nothing: `channel.py` turns an
    unknown kind into a `get_task` notification.
  - The client answers with an ordinary `POST /v1/usage`. The request waits, in memory and holding
    no transaction or lock, until each asked worker has stored a report received after the request,
    or 5 s at most.
  - It returns `{requested, reported, pending: [worker ids]}`.
  - It runs at most once per 10 s for all sessions together; otherwise it returns 429
    `{"error":"usage refresh limited","retry_after": seconds}` with a `Retry-After` header.
  - It writes no event, only one log line per refresh that asked anyone.
  - A report counts when it is stored, and an `observed_at` equal to the stored one is stored. So
    the Claude watcher re-sending an unchanged status line file counts as an answer.
  - Clients: `channel.py` and the Codex worker send the capability. Each starts at most one refresh
    per 5 s.
    - The Claude watcher re-sends its status line file at once (forced, even when unchanged). Its
      Fable probe runs on a refresh only if the last probe attempt is more than 5 minutes old and no
      probe is in flight, with a 3 s timeout.
    - The Codex worker calls `account/rateLimits/read` (and `account/usage/read` for an API key)
      with a 4 s budget. If no fresh data comes back it sends nothing, and the worker stays pending.
  - `channel.py` ignores event kinds it does not know (logged once per kind), so later kinds never
    reach Claude as a task.
- **Dashboard (C1, C2).** The tabs row shows the live connection and the latest update time,
  aligned to the tab baseline. On narrow screens it moves under the tabs. Overview > Accounts has
  Refresh (`POST /api/usage/refresh`) with a menu for an automatic interval: off (default), 10 s,
  30 s, 1, 5, 10 or 30 min. The interval is saved in `localStorage` and paused while the tab is
  hidden. A 429 is not shown as an error: the page reloads what the broker already has.

**Availability** (`ts/availability.ts`). The owner's rule: never assign new work to a worker that
is out of credits or has a quota window at 100%. The broker computes, for each worker,
`{available, reason, kind, until, since, warnings[]}`, checking in this order:

1. `offline`: not connected (an `/mcp` pin seen in the last 5 minutes counts as connected) and
   not pinned. Reason "offline"; `since` is the last time it was seen.
2. `credits`, `billing`, `quota` or `rate_limit`: `blocked` is set. Reason "out of credits",
   "billing problem", "quota exhausted" or "rate limited" + " since 2026-12-04T04:17Z"; `since`
   is `blocked.since`.
3. `quota`: a window that is not a Fable window (its id does not contain "fable") has
   `used_percent` >= 100 and `resets_at` null or in the future. Reason "quota five_hour 100%
   until 2026-12-04T06:31Z"; `until` is the latest reset of such windows (null if one has none).
   A window whose `resets_at` has passed counts as reset.
4. Otherwise `available: true`, `kind: "ok"`, reason "ok".

Warnings never block: a Fable window at 100% ("fable quota 100% until …"), usage older than 6 hours
("usage stale (7h)") and no usage report yet ("no usage data").

- `list_workers` (coordinator) returns per worker `id, online, account, usage, available, reason,
  kind, until, since, warnings`, where `usage` is `{observed_at, age_seconds, windows:[{id,
  label, used_percent, resets_at}], spend, blocked}` or null.
- `/api/overview` workers (and SSE `presence`) and `/api/accounts` rows carry `available, reason,
  kind, until, since, warnings`; an account row is judged from its freshest report alone.
- `assign_task {id, worker, body, force?: boolean}`: a **new** ticket for an unavailable worker is
  refused with 409 `{"error": "worker unavailable: <reason>"}` (the same text as an `/mcp` tool
  error, and from Code Mode). `force: true` assigns anyway and writes an event `assign_forced`
  `{worker, reason, by}` (actor and `by`: the coordinator's ID, or "operator" from the
  dashboard). A retry of an existing ticket ID is answered as before, and running tickets are never
  touched. The tool descriptions and instructions tell the coordinator to check `available` and
  `reason` first and to force only on the operator's explicit instruction. Assigning to a worker
  that never connected (offline) is therefore refused unless forced.
- `assign_task` also takes optional `paths` (file leases), and the coordinator has the tool
  `release_lease`; `list_workers` adds `leases` and `queue_depth` (section 12).
- `POST /api/tickets` accepts `force: true`.

**Dashboard.**

- Each window is a radial meter: a 64 px ring with a 6 px stroke and a round cap, filling
  clockwise from 12 o'clock. Below 70% the fill is the accent; 70-89% warning; 90% or more
  critical. Warning and critical always add an icon and a word ("High", "Near limit"). The track
  is a lighter step of the same ramp (`--ring-track*`), with 3:1 or more between fill and track
  and between fill and card in both themes. The centre shows the percentage in the text ink;
  below go the label and "resets 14:20" (within a day) or "resets Mon".
- A meter is `role="img"` with a full name ("5-hour limit, 42% used, resets at 14:20") and is
  focusable; hover and focus show a tooltip with the exact values and "updated 3 min ago".
- API keys: with `spend.limit_usd` a ring of used/limit ("$12.40 of $50"); otherwise a stat figure
  ("$3.42 this session", or "1.2M tokens") instead of a ring.
- No report reads "No usage reported yet" (muted). A report older than 30 minutes is muted and
  reads "stale · updated 2 h ago".
- Worker cards get a Usage section after the counts with up to 3 meters on one row, the same
  height on every card (reserved when empty).
- Availability badges on worker cards and Accounts cards: "Unavailable: out of credits" (credits
  or billing), "Quota reached until <time>" (quota or rate_limit, with the date when it is not
  today), or "Unavailable"; the warnings show below in muted text. An offline worker shows
  "Offline" in the New ticket form. In that form an unavailable worker is greyed with its reason;
  choosing it shows the reason and a **Send anyway** checkbox, and only then can the ticket be
  sent, with `force: true`. A 409 from the broker selects that state too. Forced assignments show
  as `assign_forced` in History. The overview has an **Accounts** card: one row per account with its
  meters, the actors using it and the updated time, and a "Show as table" view of the same numbers.

## 9. Gemini workers and model config (migration 5)

**Migration 5.**
- `actor_sessions.kind` also allows `gemini`: the old CHECK constraint is dropped and recreated as
  `kind IN ('channel','codex','gemini','mcp')`.
- New tables:
  ```sql
  CREATE TABLE model_config_desired (actor text PRIMARY KEY, model text, effort text, request_id text NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(), updated_by text NOT NULL);
  CREATE TABLE model_config_reports (actor text PRIMARY KEY, data jsonb NOT NULL, received_at timestamptz NOT NULL DEFAULT now());
  ```
- `rename-actor` covers both new tables (schema version 5).

**ACP agent worker** (`ts/gemini-worker.ts`, `ts/acp-client.ts`, `ts/agy-usage.ts`). The owner uses Antigravity (`agy`); Gemini CLI is the alternative.
- It sends `X-Ticket-Client: gemini-worker`; the broker pins it with session kind `gemini`.
- Like the Codex worker it gets `stop` events, and the dashboard tags it Gemini.
- It drives one ACP agent child (ACP protocol 1) and one session.
- `--profile agy|gemini` (`TICKET_AGENT_PROFILE`, default `agy`) and `--agent-cmd` (`TICKET_AGENT_CMD`, split like argv, no shell) choose the agent. Only the profile holds agent-specific details:

  | Profile | Default command | Identity | Model argument | Usage command | Models command |
  |---|---|---|---|---|---|
  | `agy` | `agy acp --dangerously-skip-permissions --disable-telemetry` | none (TICKET_ACCOUNT or `~/.ticket-channel/<actor>.account`) | none | `agy usage` | `agy models` |
  | `gemini` | `gemini --acp --approval-mode yolo --skip-trust` | `active` in `$GEMINI_CLI_HOME/.gemini/google_accounts.json` | `-m MODEL` | none | none |

  Both classify prompt errors as Google API errors: quota (RESOURCE_EXHAUSTED or a quota), billing, or rate_limit (any other 429). Retry hints come from RetryInfo or "retry in" (assumed for agy).
- **`agy usage`** runs without a shell (20 s, capped output) at connect, every `TICKET_AGENT_USAGE_SECONDS` (300) and on `usage_refresh`.
  - Tab-separated rows of group, window, remaining percent and reset (ISO UTC) become `gemini_five_hour`, `gemini_weekly`, `other_five_hour` and `other_weekly`.
  - `used_percent` = 100 - remaining. An epoch reset is null.
  - The family not in use is sent with `limiting: false`. The current model decides the family: "gemini" in the ID or label is Gemini, anything else Claude/GPT, unknown is Gemini.
  - A failure gives `windows: []` and one redacted warning, never a block.
- **Usage windows** may carry `limiting` (boolean, kept only when sent). In `ts/availability.ts` a window with `limiting: false` only warns ("<id> 100% (not in use)"), like a Fable window.
- **Models.** The worker prefers ACP config options of category `model` (with `thought_level` as efforts), applied live with `session/set_config_option`. Next come the session's `models` with `session/set_model` (live), then the profile's models command when ACP advertises none.
  - Without a live switch it applies `restart`: Gemini gets a new process with `-m`, and agy a new ACP session; the reported current is whatever the agent says.
  - An agent with no models reports `models: []`.
- Everything else is standard ACP with feature detection:
  - `session/load` only with `loadSession`;
  - `session/request_permission` answered by option kind (`allow_always`, else `allow_once`);
  - unknown notifications and requests logged once.
- Operator chat during a prompt is queued as the next prompt of the same session.
- Usage source `gemini` carries the tokens, the agy windows and `blocked`. Quota and rate-limit blocks clear after the error's retry hint, else after `TICKET_GEMINI_QUOTA_TTL_MINUTES` (60) or 10 minutes. A billing block waits for a successful prompt or a restart.

**Capabilities.** On the `/v1/events` upgrade, `X-Ticket-Capabilities` may contain `model-config`
(next to `usage-refresh`). Clients that apply pushed model configs send it.

**`POST /v1/model-config`** (the `/v1` auth, session header and pin rules; at most 2 MiB):
```
{ "current": {"model": string|null, "effort": string|null},
  "models": [{"id": string, "label": string, "efforts": [string], "default_effort": string|null}],
  "applies": "next_turn" | "live" | "restart",
  "applied_request_id": string|null,
  "observed_at": ISO }
```
- At most 100 models with unique IDs and 10 unique efforts each. An empty `efforts` means the model
  has no effort setting, and `default_effort` must be one of `efforts` or null.
- Strings are 1..100 printable characters. Unknown fields are dropped.
- A report older than the stored one is ignored.
- Clients send it on connect, after applying a push (with its `request_id` as
  `applied_request_id`), and when their model list changes.
- `applies`:
  - `next_turn` (Codex): the next `turn/start` carries the model and effort;
  - `live` (ACP agent worker): `session/set_config_option` or `session/set_model`, else `restart` (a new process or session);
  - `restart` (Claude): `channel.py` writes `model` and `modelSettings[<canonical id>].effortLevel`
    into the Claude settings file atomically with a timestamped backup, and the change takes effect
    in the next session.

**`PUT /api/workers/:id/model-config {"model": string|null, "effort": string|null}`** (dashboard
session and `X-Ticket-Dashboard`; the only way to change it).
- A null field means "no override". Both null removes the desired config.
- The body is checked against the actor's last report:
  - 409 `worker has not reported its models` without a report;
  - 400 for an unknown model, an unknown effort, or an effort for a model without one.
- It writes the audit event `model_config_set {actor, model, effort, by: "operator"}`.
- After commit, it pushes `{"kind": "model_config", "model", "effort", "request_id"}` to the actor's
  connected session when that session declared `model-config`. The same push goes out on every
  reconnect while a desired config exists.

**Reads.**
- `GET /api/model-config` returns `[{actor, kind, desired: {model, effort, updated_at}|null,
  reported: {...report, received_at}|null, status}]` for the coordinator and every worker.
- `list_workers` and the dashboard's Worker carry `model_config {desired, current, status}`. It is
  read-only for the coordinator: no tool changes it.
- Status:
  - `offline`: not connected;
  - `unsupported`: connected without the capability;
  - `in_sync`: no desired config, or the reported current satisfies it;
  - `restart`: it satisfies it, but the client applies on restart;
  - `pending`: otherwise.

## 10. Token usage and pricing (migration 6)

Migration 6 creates `token_events` and `token_prices`. Token events store the actor, event key,
observation and receipt times, model, counts, optional source total and one-hour cache-write count,
optional client spend, ticket ID, session account, billing and cost source. The unique index is
`(actor, key)`, with lookup indexes on `at`, `(actor, at)` and `ticket_id`. The actor rename migrates
`token_events.actor`. The price table stores editable per-million-token rates and an optional
long-context tier, with the initial rates supplied by migration 6.

- **`POST /v1/tokens`** uses the same bearer and session headers as `/v1/usage`. The batch is
  `{billing, cost_source, events}` with 1–500 events and a 256 KiB wire cap. Each event has
  `key`, `at`, `model` and the flat normalized counts `input`, `cached_input`, `cache_creation`,
  `output` and `reasoning`. Optional fields include `cache_creation_1h`, `source_total`,
  `ticket_id` and `cost_usd`. A client cost requires `cost_source: "client"`. Cost-only events
  are supported. The broker adds uncached input, cache reads, cache writes and output for total.
  An omitted ticket is inferred from the actor's claimed and finished timestamps. An explicit null
  stays chat/idle. A supplied ID is kept only when assigned to the actor. The acknowledgement is
  `{accepted, duplicates, unattributed}`. Inserts use conflict-free actor/event keys.
- **`GET /api/tokens`** takes `range=24h|7d|30d|all`, `group=actor|account|model|ticket|day`,
  `by=actor|model` for day series, and `tz` (default UTC). The response carries
  `{range, group, by, tz, from, to, totals, kpi, rows}`. Ticket grouping has up to 50 rows and
  uses a null key for chat/idle. Day rows contain `day`, `key`, `total`, `spent_usd` and
  `api_equivalent_usd`. KPIs have token counts and separate `spent_today/d7/d30` and
  `api_equivalent_today/d7/d30`. The two money figures remain separate. API-key events use supplied
  spend when the batch declares client cost, or are priced by tokens otherwise. Subscription and
  unknown billing use the API-equivalent estimate. Missing prices produce null.
- **`GET /api/token-prices`** returns `{prices, updated_at}`. **`PUT /api/token-prices`** replaces
  the rows from `{prices: [...]}` and returns the same envelope. Each row includes the model,
  input and output rates, optional `cache_read`, `cache_write`, `cache_write_1h`, and an optional
  `long_context: {threshold_tokens, input, output, cache_read?}`. The long-context threshold includes
  cache reads and writes. Over it, the tier's input and output rates apply, and its `cache_read` when
  set (else the row's). Migration 8 adds the column (`lc_cache_read`) and sets Haiku 5.5's cache
  reads to 0.01 and 0.05 only while that row's `cache_read` is still null. These routes use the dashboard session and PUT requires `X-Ticket-Dashboard: 1`.
- **Ticket reads** in the dashboard list and detail and coordinator `get_task` include `tokens`
  with counts, `total`, `spent_usd` and `api_equivalent_usd`, or null for a ticket without token events.
  **SSE `tokens`** carries `{actors, tickets}` after new inserts, at most every five seconds.

### HTTP body limits

Limits apply to wire bytes. In JSON one supplementary Unicode character may be encoded as two
surrogate escapes, using 12 bytes. The figures below bound the supported payload fields and leave
room for envelopes and normal formatting. The transport cap also bounds whitespace, repeated
form fields, unused metadata and JSON-RPC IDs. Routes without a payload have no required body.
Declared and streamed bodies are subject to the same limit.

| Route and method | Largest supported payload fields | Wire limit |
| --- | --- | --- |
| `POST /v1/tokens` | Up to 500 events subject to the batch byte cap | 256 KiB |
| `POST /v1/usage` | One snapshot with at most four windows and bounded report fields | 8 KiB |
| `POST /v1/model-config` | 100 models with 100-character IDs and labels, ten 100-character efforts and one 100-character default per model. The worst-case string values use 1,560,000 bytes, plus overhead. | 2 MiB |
| `POST /mcp` | One JSON-RPC request. `finish_task` and `reply` can carry 12,000 code points or 144,000 escaped bytes plus their envelope. Assignment and Code Mode carry at most 8,000 and 8,192 respectively. | 192 KiB |
| `POST /v1/tools/finish_task`, `/v1/tools/reply` | One 12,000-code-point result or message, at most 144,000 escaped bytes plus short metadata | 192 KiB |
| `POST /v1/tools/assign_task`, `/v1/tools/execute` | Up to 96,000 escaped bytes for 8,000 code points of assignment, or up to 8,192 code units for Code Mode, plus short metadata | 128 KiB |
| `POST /v1/tools/list_tasks`, `/v1/tools/get_task`, `/v1/tools/list_workers`, `/v1/tools/claim_task`, `/v1/tools/ack_result` | Paging numbers, short ASCII IDs, or an empty object | 128 KiB |
| `POST /api/messages` | One 12,000-code-point message, at most 144,000 escaped bytes, plus actor and optional ticket ID | 192 KiB |
| `POST /api/tickets`, `POST /api/workers/:id/stop` | Up to 96,000 escaped bytes for assignment text with short IDs and a flag. Stop carries only a ticket ID. | 128 KiB |
| `PUT /api/workers/:id/model-config` | Two 100-character strings or null, up to 2,400 escaped string bytes | 128 KiB |
| `PUT /api/token-prices` | 200 rows with a 100-character model and eight bounded numbers including the optional long-context tier. Less than 300 KiB with escaped strings and ordinary JSON numbers. | 384 KiB |
| `POST /api/session` | One key of at most 512 characters after trimming | 128 KiB |
| `PUT /api/notifications/token`, `PUT /api/notifications/settings` | Up to 121 ASCII token characters, or seven fixed event settings with booleans and bounded minute and cap numbers | 128 KiB |
| `POST /oauth/register` | Five redirect URIs of up to 512 UTF-16 code units each, a 100-character name, and enumerated OAuth metadata | 128 KiB |
| `POST /oauth/authorize` | One consent form with a bounded state (1,024 code units), redirect (512), actor key (512), client ID, PKCE challenge and generated CSRF token | 128 KiB |
| `POST /oauth/token`, `POST /oauth/revoke` | Form fields with broker-issued codes, tokens and credentials, a registered redirect and up to 128 PKCE verifier characters | 128 KiB |

Dashboard sign-out, ticket acknowledgement, session reset, usage refresh, Telegram pairing,
test notification and deletion routes act on the path or session. They take no payload. So does
`POST /v1/session/release`, which acts on the calling session's headers.

## 11. Fresh context per ticket, clean stop and subagents (Goal 7, migration 9)

**Fresh context.** Every ticket runs in a new agent context that is never reused for another ticket:
- **Codex:** a new ephemeral thread in the adapter's one App Server.
- **ACP:** a new `session/new` in the adapter's one agent process.
- **Claude** (`claude-worker`): a new `claude -p` process with a new `--session-id`.

Chat, steer and stop during a ticket go to that ticket's thread or session. Chat while idle starts a
fresh chat-only thread or session, kept for follow-up chat until 30 minutes idle or until a ticket
starts, then dropped; its tokens carry `ticket_id: null`. The old `.thread` and `.session` files are
ignored and removed. `--reuse-thread` (Codex) and `--reuse-session` (ACP) keep the old long-lived
behaviour; both default off. The Claude worker has no reuse mode.

**Client kind `claude-worker`.** `X-Ticket-Client: claude-worker` pins with session kind `claude`. Like `codex-worker` and `gemini-worker` it is autonomous:
- a dashboard stop sends it `{kind: "stop", ticket_id, message_id: null}`, not an operator message;
- it may steer, so operator chat during a ticket goes into that ticket's session.

**`POST /v1/session/release`.** Same bearer, `X-Ticket-Session` and pin rules as the other /v1 routes. The body is `{reason: "stop" | "crash"}` (or empty): `"stop"` only for a deliberate clean shutdown (SIGTERM, SIGINT or an operator stop, after which the worker exits 0); `"crash"` for a crash or fatal error (the worker exits non-zero). No reason counts as `"crash"`; another value is 400.
- It releases the actor's pin only if the pin is this session (otherwise 409).
- In the same transaction, the actor's running tickets are marked failed "worker stopped (session released)" with `finished` events and result pushes, as a reset does.
- It records the session in `released_sessions` (`stopped` only for `"stop"`) and writes the audit event `session_released` `{actor, session_id_short, failed_tickets, reason}`.
- It closes that session's WebSocket (close code 4000) and answers `{released: true}`.
- Afterwards the released session ID is refused (409 "session ended") on every route, even after a broker restart. Another session ID pins normally, without an operator reset.
- After a `"stop"`, until a new session pins the actor, `list_workers` and the overview report it as `state: "stopped"` with `stopped_at` (section 13), and the notifier sends no `worker_offline` for it: a clean stop is not an outage. After a `"crash"` the pin is free all the same (a restart needs no reset), but the state stays `offline` and `worker_offline` fires as for any outage.

**Clean stop (adapters).** On SIGTERM or SIGINT an adapter:
1. stops claiming;
2. cancels or kills the running ticket's agent child (5 s grace, then SIGKILL of its process group);
3. reports the ticket failed "worker stopped" itself;
4. calls the release (best effort, 5 s);
5. exits 0.

Exit codes 3 (reset) and 4 (pinned elsewhere) are unchanged, and those paths do not release. The 4000 close that follows the adapter's own release is not a reset.

**No orphans.** A per-ticket agent process, and any child an adapter spawns per ticket, runs in its
own process group and is killed and reaped when its ticket ends (done, failed, stopped, timeout) or
the adapter exits. Long-lived App Server and ACP processes die with the adapter.

**Subagents.** `POST /v1/model-config` takes an optional `subagents: [{role, model, effort}]`:
- **Limits:** at most 8 entries; `role` is 1..40 printable characters, `model` a model text, and `effort` a model text or null.
- **Where it shows:** the broker stores the report and returns `subagents` in `GET /api/model-config` and, read-only, in `list_workers` `model_config.subagents` (empty when none was reported).
- **Claude:** `hard` (opus, high) and `bulk` (sonnet, high).
- **Codex:** the newest Sol at effort medium and the newest Terra at effort high, resolved from `model/list`.

**Claude worker isolation.** Each session gets `CLAUDE_CONFIG_DIR` set to a worker-owned directory (0700). The worker writes its `settings.json` itself: only `attribution` (empty), and no key copied from the user's settings. Sessions also get:
- `--strict-mcp-config`, which connects no MCP server, plugin servers included;
- no `TICKET_*` variable;
- `CLAUDE_CODE_OAUTH_TOKEN` from the launcher's environment, taken before any stored login.

**Tokens.** Claude sessions report one event per finished main-session message (`<session>:<message id>`). At the session's end they add the rest of `result.modelUsage` per model as `<session>:rest:<model>` (subagents and auxiliary calls), clamped at zero, so nothing is counted twice.

**systemd.** User units `ticket-codex@.service`, `ticket-gemini@.service` and `ticket-claude-worker@.service`:
- `%i` is the actor, with `EnvironmentFile=%h/.config/ticket-channel/%i.env`;
- `ExecStart` is the launcher in `~/.local/bin` with `${TICKET_CWD}`;
- `Restart=on-failure`, `RestartPreventExitStatus=3 4` (Claude: `3 4 5`), `KillMode=mixed`, `TimeoutStopSec=45` (Goal 11: a release may retry a busy broker for 30 s), with logs to the journal.

The launchers (`deploy/bin/`) need `TICKET_ACTOR`, `TICKET_BROKER`, `TICKET_TOKEN_FILE` and the project directory (argument 1 or `TICKET_CWD`); the Claude launcher also needs `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`. Each exits 2 when a value is missing, and otherwise `exec`s Bun in `TICKET_RUNTIME` (default `~/ctc-runtime`). The runbook (`deploy/systemd/README.md`) covers the deploy order (broker with migration 9, plugin 0.9.0 with `statusline.py`, runtime), `loginctl enable-linger`, `setpriv`, the env files (mode 0600, `CLAUDE_CODE_OAUTH_TOKEN` only there), the tmux-to-systemd cutover per actor with its pin notes, and the rollback.

**Dashboard.** The Workers card and its model settings show the reported subagents read-only ("Subagents: hard (opus, high) · bulk (sonnet, high)"; one line with an ellipsis on phones). History shows `session_released` as "<actor> released its session (clean stop)"; since Goal 10 a `"crash"` reason reads "(crash, offline)", and an older event without a reason has no suffix. The `claude-worker` client is tagged Claude and gets steer and stop like the other autonomous workers. Presence stays literal (`online` is false), and since Goal 10 the Worker's `state` tells a clean stop (`stopped`) from an outage (`offline`) until the actor pins again (section 13).

**Migration 9.**
- `actor_sessions.kind` also allows `claude`.
- New table `released_sessions(actor, session_id, released_at, stopped)`, primary key (actor, session_id), with a unique index on actor where `stopped`.

## 12. File leases (Goal 8, migration 10)

The full reference is [docs/leases.md](../../leases.md). In short:
- **Paths and leases:** `assign_task {id, worker, body, force?, paths?}` takes `paths`, 1..50 repo-relative globs (`*`, `**`, `?`; normalized; at most 200 characters before and after normalizing; case-sensitive). The ticket's lease is active while it is queued, running, or done/failed and not acknowledged.
- **Conflicts:** an overlap with another actor's active lease is refused with 409 `{error: "paths leased by <actor> (<ticket>)", conflicts: [{actor, ticket, paths, status}], suggestion}`, from `/v1`, Code Mode (since Goal 13 the call throws a catchable `TicketError` with `status` 409 and the message; only that call is undone, and the batch rolls back only when the script does not catch it), `/mcp` (the tool error text, then the JSON) and the dashboard.
- **Allowed anyway:** the holder may take overlapping paths (a follow-up). `force: true` assigns and writes `lease_forced {ticket, worker, conflicts}`.
- **Retries:** a retry keeps or refreshes the lease. An acknowledged ticket's retry gets no check and no lease.
- **New coordinator tool `release_lease {id}`** (`/v1`, `/mcp`, Code Mode, channel.py): returns `{id, released, lease}` and writes `lease_released {ticket, worker, reason}`. `ack_result` also ends the lease (reason `acked`).
- **Ticket fields:** every ticket row has `paths` (or null); the dashboard detail adds `lease {active, paths, created_at, released_at, released_by, reason}`.
- **Workers:** `list_workers` and `/api/overview` workers add `leases [{ticket, paths, status}]` and `queue_depth`.
- **Dashboard:** `GET /api/leases` and `POST /api/tickets/:id/release-lease` (operator).
- **Migration 10** adds `ticket_leases(ticket_id PK → tickets, actor, paths text[], created_at, released_at, released_by, release_reason)` with a partial index on active leases. rename-actor covers `actor`, `released_by` and the conflicts in `lease_forced` events.

## 13. Reassign, cancel and worker state (Goal 10, migration 11)

- **`reassign_task {id, worker, force?}`** and **`cancel_task {id, reason}`** (coordinator; the dashboard's `POST /api/tickets/:id/reassign` and `/cancel` as `operator`) act on queued tickets only. The reference is [docs/leases.md](../../leases.md#api). In short: a reassignment checks the new worker's availability and the ticket's lease against every other active lease except the new worker's own, the old holder's included; its lease moves to the new worker; it writes `ticket_reassigned {ticket, from, to, forced}`. A cancellation makes the ticket `cancelled` (terminal, acknowledged, no result), releases its lease as `cancelled` and writes `ticket_cancelled {ticket, worker, reason, by}`. A cancelled ticket's ID can never be reused: a retry of the same assignment answers with the cancelled ticket, anything else gets 409.
- **Worker state.** `list_workers`, `GET /api/overview` `workers[]` and the SSE `presence` Worker carry:
  - `state`: `"online"` (a connected watcher or a recent `/mcp` pin); `"stopped"` when not online and the actor's latest clean session release (`released_sessions`, the `session_released` event) is newer than its last online presence; `"offline"` when not online otherwise (a crash, a lost connection, a reset, or never connected);
  - `stopped_at`: the time of that release (ISO) when `state` is `"stopped"`, else null.
  Every online presence begins with a pin, and a pin clears `released_sessions.stopped`, so "a release row with `stopped`" is exactly "released after the last online presence". The session's own disconnect right after its release does not count as presence.
- **Overview counts** add `cancelled_today` (cancelled since local midnight, like `done_today`).
- **Notifier** (`worker_offline`; the rules are in the [notifications design](2026-12-04-telegram-notifications-design.md#2a-notifier-rules-tsnotifyts)): it counts from `last_seen`, kept fresh by the heartbeat; the key is `offline:<worker>:<last_seen>`, so it is the same after a broker restart; within the first 90 s after the broker starts only workers whose outage began before it are judged; a stopped worker is never reported.
- **Migration 11** replaces the CHECKs on `tickets.status` (adds `cancelled`) and `ticket_leases.release_reason` (adds `cancelled`). Stop the broker before it runs (a normal restart of the single broker).
- **rename-actor** (schema 11) renames `from`/`to` in `ticket_reassigned` events and `by` in `ticket_cancelled`, `assign_forced` and `model_config_set` events only.

## 14. Broker concurrency model (Goal 11)

**One in-process writer.** Every write of the broker process runs as one job of a single write
queue (`ts/write-queue.ts`, created once in `ts/broker.ts` and shared by the broker core, OAuth,
Telegram and the notifier). A job is one PostgreSQL transaction; the next job starts only after
the previous one has committed or rolled back. No two broker transactions ever hold row locks at
the same time, so a lock-order deadlock between them (40P01) cannot happen, and a waiting writer
holds no pool connection.

- **What is a job** (label = the operation, caller = the actor): every `/v1` and MCP write
  (`assign_task`, `reassign_task`, `cancel_task`, `claim_task`, `finish_task`, `ack_result`,
  `release_lease`, `reply`), the session release and reset, the pin, operator messages and stops,
  usage, token and model-config reports, setting a model config, token prices, the presence
  heartbeat (its `SET LOCAL statement_timeout` stays inside the job), each connect or disconnect
  write (with its released check), presence and rejection audit rows, `delivered_at`, the
  notifier's `offline_grace` row, Telegram's writes (settings, token, pairing, recipients, prune,
  update offset and each `notify_log` row, never the HTTP call), the OAuth writes (purge,
  registration, authorization codes, the token endpoint, revocation) and the dashboard's sign-in
  sessions.
- **The Code Mode batch is ONE job** (label `codemode_batch`): all its calls, reads included, run
  on that job's transaction, never on the pool. It still takes an interpreter before it queues.
- **Reads are concurrent and stay outside**: `list_workers`, `list_tasks` and `get_task` called on
  their own (they check the pin without a lock), the overview and every dashboard GET, token
  statistics, the notifier's scans, the OAuth lookups, the WebSocket replay reads, the startup
  `migrate()` and the offline CLIs (`rename-actor`, `migrate-sqlite`).
- **Side effects after commit.** WebSocket and SSE pushes run as the job's `afterCommit` hook: a
  job that rolls back, or the attempt before a 40P01 retry, pushes nothing, and a retried job
  pushes once. A job never does network I/O and never awaits a push. The pushes of successive
  commits run one after the other on one chain, in commit order, so SSE events never overtake an
  earlier commit's. The chain carries only those pushes and never awaits a job: the `delivered_at`
  write of a message a push sent (and its retries) runs off the chain, so a slow one delays neither
  a later commit's response nor its pushes (a stop event included). The commit's own caller waits
  for its first attempt. Such a message's SSE `message` event goes out when its write ends, so it
  can follow a newer message's; the dashboard keeps its thread in id order and a conversation's
  newest message as its preview, and a late copy of a known message only updates it.
- **Limits and errors.** A job that runs longer than **30 s** is rolled back with 503. At most
  **1000** jobs wait; beyond that a write is refused at once with 503 ("The broker is busy").
  A job that still fails with 40P01 (only an out-of-process writer can cause one) is retried once.
- **Pinned sessions do not queue for reads.** The first request of a `/v1` session pins it through
  the queue. Later requests of the session this process pinned queue nothing: they count as a
  sighting (`presenceSeq`), and `last_seen_at` gets one best-effort touch (`pin_touch`) per actor
  at most every 30 s, not awaited, its 503 ignored. A new or another session, and every request
  after a reset, release or broker restart, pins through the queue again (Goal 13 narrows that
  for reads, next).
- **The read pin (Goal 13).** A pure read whose session is not in the cache (after a restart, or
  an /mcp client past its 30 s window) must not get 503 from a full or blocked queue. Such a read
  first checks the actor's pin row on the pool, without a lock: if the row names this session, that
  one request goes on. The check admits **reads only**: `list_workers`, `get_task`, `list_tasks` on
  `/v1`; on `/mcp` also `initialize`, `tools/list` and `tools/call` of those three (`pinAccessV1`,
  `pinAccessMcp`). It changes no state: no cache fill, no sighting, no /mcp expiry postponement.
  The queued pin the read would have run starts in the background (not awaited, at most one per
  actor and session): it refreshes `last_seen_at` and fills the caches in queue order, and a
  refusal is ignored. Every other request (writes, the WebSocket upgrade, Code Mode `execute`,
  reports, `ping`) pins through the queue as before, with its 503 or 409. A /v1 read still checks
  the pin itself. No row, or another session's row, takes the queued pin. `last_seen_at` lags
  while the queue is full. See [docs/design/g13-read-pin.md](../../design/g13-read-pin.md).
- **Session-critical writes retry a full queue.** A session release, a reset, an operator stop
  and a disconnect write retry a 503 "busy" every 100 ms for up to 30 s instead of failing, so a
  stopping worker never leaves a pin behind. A `delivered_at` update that meets a full queue (the
  message was already sent) waits in an in-memory retry list (100 ms doubling to 5 s, at most
  10 000 entries, a dropped one logged and replayed on the next connect); the dashboard's SSE
  `message` event goes out when it lands (see above for its order).
- **Public writes are admitted first.** The writes anyone can cause without credentials (OAuth
  registration, authorization, the token and revocation endpoints, dashboard sign-in) pass one
  admission gate before the queue: at most **8** in flight or waiting, and per client address a
  token bucket (registration and sign-in: 20 at once, then 10 a minute; authorization 20/min,
  token 60/min, revocation 30/min). Beyond either, 429 with `Retry-After` at once, nothing queued.
  A full OAuth client table (500) first runs the purge job (idle and never-used clients, as the
  hourly purge), at most once a minute, then answers 503 (`Retry-After: 60`) if it is still full;
  no registration job is queued for it. A sign-out writes only for a live session.
- **The client address** keys those buckets. It is the socket peer, resolved before a chunked
  body is rebuilt for its size limit (a rebuilt request has no socket). Behind a reverse proxy,
  `serve --trusted-proxy IP` (repeatable, default none; plain addresses, no ranges) names the
  proxies: only for a request whose peer is one of them is `X-Forwarded-For` read, and the client
  is its right-most entry that is not itself a trusted proxy (with every entry trusted, the
  left-most). A header with any entry that is not a plain IP address falls back to the peer, and a
  peer that is no trusted proxy is the client whatever the header says. Without the flag all
  clients behind a proxy share its bucket; the in-flight bound is what protects the queue. The
  sign-in failure limiter (10 failures lock the form) is global, not per address. Production sets
  `--trusted-proxy 10.19.46.1` (ingress-nginx); workers reach the broker through SSH tunnels from
  127.0.0.1 and need no flag.
- **Shutdown** (SIGTERM, SIGINT): 1. the heartbeat, the notifier and the metrics timer stop, and
  `beginShutdown` stops new connect replays (a running one stops at its next step);
  2. the server stops accepting HTTP and WebSocket connections, the requests in flight go on;
  3. the queue drains (up to **20 s**: new writes get 503, the accepted ones commit and their
  callers, still connected, get their answers; the requests still answering get up to 2 s more);
  4. what is still open is closed (watcher sockets: their disconnect writes are refused, last_seen
  stays at the last heartbeat); 5. Telegram stops, bounded by **3 s** (a send in flight is
  abandoned, logged, and the process exits 0 once the pool is closed); 6. the connect replays, pushes
  and presence writes still running get up to **5 s** to end (`quiesce`; what is cut off logs a
  "skipped: the broker is shutting down" line, not an error); 7. the pool closes, but only
  with no job running. The worst case is about 30 s (20 + 2 + 3 + 5). If the drain times out with a job still running, the broker logs it and exits (code 1)
  without closing the pool under it: the database aborts that open transaction. No write commits
  after its caller saw an error. The service manager's stop timeout must exceed that (about 30 s)
  (systemd `TimeoutStopSec=35` or more; Compose `stop_grace_period: 35s`).
- **Stats.** `GET /api/info` (public) carries `write_queue` with the totals only: `{depth, limit,
  completed, failed, retries, rejected, slow, timeouts}`. Signed in, `GET /api/write-queue` and
  the overview's `write_queue` field return the full stats: also `maxDepth`, `running {label,
  caller, ms}`, `closed`, `nested` and per label `{count, failed, retries, slow, timeouts, wait,
  run}` (p50/p95/max in ms). The server log gets one `write-queue:` metrics line every 60 s while
  the queue is not idle: depth, maxDepth, completed, retries, rejected, slow, timeouts and the p95
  run time of the five labels with the slowest p95. Slow jobs (over 500 ms), timeouts and retries
  are logged too.
- **Locks kept as a safety net.** The lease advisory lock (`LEASE_LOCK`, taken at the start of a
  batch and before the first ticket row of every multi-row write) and the per-actor session lock
  stay: `rename-actor` and `migrate` still write from other processes.

## 15. Coordinator messages to a running ticket (Goal 19, no migration)

- **`message_ticket {ticket_id, body}`** (coordinator only, direct tool, `/v1/tools/message_ticket`, Code Mode): steer a
  running ticket, for trims and time warnings. It takes operator chat's path: a `chat` message in the
  ticket's worker's conversation (`peer` the worker, `sender` the coordinator, `ticket_id` the ticket),
  pushed to the worker's watcher and recorded as delivered like any operator message (an undelivered one
  replays on the worker's next connect, as operator chat does), with a `message`
  event (actor and `sender` the coordinator). A `note` in the coordinator's own conversation
  (`<coordinator> messaged <worker> on <ticket>: <body>`, sender and peer the coordinator, stored as delivered, a
  `note` event) shows the operator what was sent; the dashboard counts it as unread and the notifier's
  `operator_message` notice reports it. body: 1..12,000 characters, storable text (400 otherwise). A queued,
  finished or cancelled ticket is refused with 409, an unknown one with 404, a worker caller with 403 (in
  Code Mode it is not a worker operation: 400). The lease lock, then the ticket's row lock, hold the
  ticket running until the message is stored.
- **Adapters.** The Claude channel (`channel.py`) labels such a message `Coordinator "<id>" message ... act on it within the ticket scope` (no reply prompt: a
  reply reaches the operator, not the coordinator). The headless
  adapters (`ts/claude-worker.ts`, `ts/codex-worker.ts`, `ts/gemini-worker.ts`) act only on `sender` `"operator"`
  and so drop it until they accept the coordinator's sender too (Goal 19 integration).
