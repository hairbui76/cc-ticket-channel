# Telegram notifications — design and contract

Status: approved by the owner (Goal 4, Part A). Transport, storage, pairing, HTTP API, CLI and docs:
`ts/telegram.ts`. Rules (what to send and when): `ts/notify.ts`. Settings page: Part B.

## 1. Goal

The owner gets a Telegram message when something needs attention: a failed ticket, a message
for the operator, a worker that becomes unavailable, a forced assignment, a ticket running too
long, a result nobody acknowledged and a worker that stays offline. Setup takes three steps on
the dashboard and needs no shell access; a read-only config file serves deployments that keep
secrets out of the database.

## 2. Parts and contract

- `ts/notify.ts` owns `NotifySettings`, `DEFAULT_NOTIFY_SETTINGS` and
  `normalizeNotifySettings(input): NotifySettings` (throws `Error(msg)` for a 400; a partial input
  merges over the defaults; unknown keys are rejected; `minutes` 1..10080, `cooldown_minutes`
  1..1440, `max_per_minute` 1..60). Defaults:

  ```json
  {"events":{"ticket_failed":{"enabled":true},"operator_message":{"enabled":true},
    "worker_availability":{"enabled":true},"assign_forced":{"enabled":true},
    "long_running":{"enabled":true,"minutes":60},"unacked_result":{"enabled":true,"minutes":30},
    "worker_offline":{"enabled":true,"minutes":5}},"cooldown_minutes":30,"max_per_minute":20}
  ```

- A notice is `{key, event, text}`: `key` dedupes (cooldown), `event` is one of the 7 event names,
  `"summary"` or `"test"`, and `text` is plain text of at most 1000 characters that already holds
  the emoji prefix and the deep link.
- `Notifier` (`ts/notify.ts`) detects events, writes the texts, applies the per-key cooldown and the
  global per-minute cap (with a summary) and calls `deliver`.
- `TelegramService` (`ts/telegram.ts`):
  - `sendNotice(n): Promise<{sent, failed}>` sends to every recipient with retries and writes one
    delivery-log row per recipient. It never throws.
  - `settings(): Promise<NotifySettings>` returns the file's settings, else the stored ones, else the
    defaults (all through the normalizer).
  - `recentKeys(sinceMs)` maps each key to its last successful send at or after `sinceMs` (epoch
    ms), read from the delivery log, so the cooldown survives a restart.
  - Until integration it takes a `normalizeSettings` option (default: a JSON-object check).
- `broker.ts` wires them together:
  - `deliver = n => tg.sendNotice(n)`;
  - `settings = () => tg.settings()`;
  - `lastSent = await tg.recentKeys(Date.now() - 7 days)`;
  - `normalizeSettings = normalizeNotifySettings`;
  - the `--public-url` and `--coordinator-label`.

  The notifier starts after the Telegram service and stops before it.
- `TICKET_NOTIFY_MINUTE_MS` (tests only, 200..59999) shortens the notifier's minute. Scans run every
  half minute and wake-ups after a tenth of one (at most 1 s).
- Deep links: the dashboard is served at `/dashboard/`, so links are
  `<public-url>/dashboard/#tickets/<id>` and `<public-url>/dashboard/#chat/<actor>`. With no
  `--public-url` the text has no link.

## 2a. Notifier rules (`ts/notify.ts`)

The notifier scans every 30 s, and 1 s after a relevant bus event (presence, usage, a finished
or `assign_forced` event, a coordinator message). It starts at the current event and message ids,
so it sends no backlog. A worker's first observation is its baseline.

| Event | Rule | Key | Text |
|---|---|---|---|
| `ticket_failed` | a `finished` event with status failed | `failed:<id>:<finished_at>` | `❌ Ticket <id> failed on <worker>: <first line>` + `#tickets/<id>` |
| `assign_forced` | an `assign_forced` event | `forced:<event id>` | `⚠️ Forced assignment: <id> to <worker> by <by> (<reason>)` + `#tickets/<id>` |
| `operator_message` | a message the coordinator sent in its own conversation (the `reply` tool: the coordinator writing to the operator) | `msg:<id>` | `💬 <coordinator label>: <first line>` + `#chat/<coordinator>` |
| `worker_availability` | a worker's availability kind changes to credits, billing, rate_limit (⛔) or quota (⏳, with the reset time in UTC), and from such a kind back to ok (✅); offline does not count | `avail:<worker>:<kind>:<since or until>` | `⛔ <w> unavailable: out of credits` / `⏳ <w> quota reached until 14:20 UTC` / `✅ <w> available again` + `#workers` |
| `long_running` | running for over N minutes since `claimed_at`, once per claim | `long:<id>:<claimed_at>` | `🐢 Ticket <id> running for <m> min on <worker>` + `#tickets/<id>` |
| `unacked_result` | done or failed and not acknowledged for over N minutes, once per result | `unacked:<id>:<finished_at>` | `📭 Result of <id> (<status>) not acked for <m> min` + `#tickets/<id>` |
| `worker_offline` | `state` `offline` in `list_workers` (not connected, **even while its session is pinned**, and not stopped) for over N minutes, with queued or running tickets; once per offline period. The period starts at the worker's `last_seen` (see below). If that notice went out, reconnecting sends a back-online notice. | `offline:<w>:<last_seen>`, `online:<w>:<last_seen>` | `📴 <w> offline for <m> min with <q> queued, <r> running` / `🔌 <w> back online` + `#workers` |

- **`worker_offline` in detail (Goal 10).**
  - **Liveness:** `last_seen` is a true liveness signal: the broker's heartbeat refreshes it every 60 s while a watcher is connected, and a connect or disconnect sets it, all in the database's `now()`. Every write is monotonic (`GREATEST`); heartbeats never overlap and run under a 15 s statement timeout; a disconnect whose write waited records the time of the disconnect, and the notifier does not judge a worker while its disconnect write is pending (a late write is no reconnect). A session reset keeps the removed pin's `last_seen_at` in its `session_reset` event, so the actor's `last_seen` survives restarts.
  - **Clock:** each scan reads the database's `now()` once and uses it for every rule, so no process clock is compared with database times.
  - **Startup grace:** in the first 90 s after the broker starts (the database time at the notifier's first scan) a worker that may still be reconnecting is not judged: never seen, seen within 10 s before the start or later, or last seen within 10 s of the latest other actor (the broker went down under all of them). A worker last seen earlier on its own was down before this process and is judged at once, so a restart loop cannot keep skipping it. A recovery is noticed also within the grace (the back-online notice of a period announced before the restart). Offline notices already delivered stay handled during the grace, and an announced period stays handled while its queue is briefly empty.
  - **Stable key:** the period starts at `last_seen`, and the key `offline:<w>:<last_seen>` is the same in every broker process. With the delivery log (below) an outage is announced once, however many times the broker restarts during it, and the back-online notice still follows. A worker that nothing remembers seeing (no pin, not seen by this process) continues the period last announced for it, else counts as offline since the broker start.
  - **Ends:** a scan that finds it connected, or a `last_seen` later than the period's start (a reconnect between scans).
  - **Clean stop:** a worker with `state` `stopped` (its session released) never gets `worker_offline`; an open period ends without a back-online notice, and its availability is not tracked until it pins again.
- **Cooldown.** A key is sent at most once per `cooldown_minutes`. Keys of successful sends from
  the last 7 days of the delivery log are loaded at start.
- **Cap.** At most `max_per_minute` notices go out in any 60 s. Notices over the cap are dropped and
  counted. A minute after the first one, a single `📦 <n> more notifications suppressed (limit
  <max>/min)` goes out, outside the cap, with the dashboard link.
- **Delivery outcome**, from `sendNotice`'s counts:
  - Any `sent > 0` records the key now.
  - `{sent: 0, failed: 0}` (no bot or no recipients) records nothing and does not count toward the
    cap. A timed condition (long running, unacked, offline) fires again once a recipient exists.
  - `sent: 0, failed > 0`, or a throw, means Telegram is down. The notice is retried every 5
    minutes, until `max(cooldown, 15 min)` after its first failure. At most 100 notices wait.
    Retries go before new notices and count toward the cap. A retry of a timed condition that
    ended (the worker came back, for example) is dropped.
- **Texts** are plain text of at most 1000 characters. First lines are cut to a short length.
  Environment values, Bearer credentials, sk-/pk-/rk- keys, JWTs, bot tokens and runs of 40 or more
  token characters are redacted.

## 2b. Severities (migration 7)

Every notice has a severity, and its text starts with that severity's prefix, before the event's own emoji:

| Severity | Prefix | Notices |
|---|---|---|
| error | `🔴 ` | `ticket_failed`; `worker_availability` for credits or billing; `worker_offline` while the worker holds work |
| warning | `🟠 ` | `worker_availability` for quota or rate_limit; `long_running`; `unacked_result`; `assign_forced` |
| info | `🔵 ` | `operator_message`; `worker_availability` available again; `worker_offline` back online |

- `EVENT_SEVERITIES` (in `ts/notify.ts`, also returned by `GET /api/notifications` as `event_severities`)
  lists the severities each event can carry.
- The 📦 summary takes the highest severity among the notices the cap held back. A test notice takes
  the severity asked for (default info).
- **Master switches.** `settings.severities` is `{error, warning, info}`, all `true` by default. A notice
  goes out only if its event is enabled and its severity is on.
  - A notice skipped for its severity is not recorded as sent and does not count toward the cap.
  - A timed condition (long running, unacked, offline) skipped this way fires once its severity is on
    again while the condition still holds.
  - Settings stored or read from a file without `severities` read as all on.
- **Per recipient.** `telegram_recipients.min_severity` is `info`, `warning` or `error` (default `info`).
  A notice is sent only to recipients whose minimum it meets (info < warning < error). Recipients
  above the notice's severity get nothing, and a notice no recipient takes counts as `{sent: 0,
  failed: 0}`, which the notifier does not record. File recipients can have a minimum too; it is a
  dashboard preference, not part of the file.
- **Migration 7** adds the `min_severity` column (default `info`, checked) and writes
  `severities: {error: true, warning: true, info: true}` into stored settings that lack it. Goal 6's
  migration 6 is on another branch; the integrator orders them.

## 3. Storage (migration 4)

| Table | Contents |
|---|---|
| `telegram_bot` | singleton: `token`, `bot_id`, `bot_username`, `update_offset` (set from the dashboard only) |
| `telegram_recipients` | `id`, `chat_id` (unique), `title`, `chat_type`, `source` `dashboard`/`file`, `added_at` |
| `telegram_pairing` | `code_digest` (SHA-256 of the code), `created_at`, `expires_at`, `used_at` |
| `notify_settings` | singleton jsonb `settings` |
| `notify_log` | `at`, `event`, `key`, `recipient_id`, `ok`, `attempts`, `error` |

- The delivery log is pruned at start and hourly to 30 days and 10,000 rows. Pairing codes are
  deleted a day after they expire.
- No table stores an actor ID, so `rename-actor` needs no change beyond knowing version 4. Notice
  keys may embed an actor ID; after a rename, old keys only stop counting for the cooldown.
- The token is stored in clear in `telegram_bot` because the broker must send it to Telegram.
  Database access already grants full control of the broker.

## 4. Bot API client

- Base URL `https://api.telegram.org`; `TICKET_TELEGRAM_API` overrides it, for tests only.
- Calls are `POST /bot<token>/<method>` with a JSON body. The client uses `getMe`, `getUpdates` and
  `sendMessage` (plain text, no `parse_mode`, link previews disabled, cut to 4096 characters).
- Each attempt times out after 10 s (`getUpdates`: 35 s for its 25 s long poll).
- Network errors, timeouts, 5xx and 429 are retried, up to 4 attempts. The backoff is 1 s, then 2 s,
  then 4 s; a 429 waits its `retry_after`, capped at 30 s. Other 4xx answers are not retried.
- Every error text passes through `redact()`, which removes `bot<token>` URL parts and anything
  shaped like a token, because request URLs contain the token.
- Sending happens off the request path, except the test endpoint. A ticket operation never waits
  for Telegram.

## 5. Pairing

- `POST /api/notifications/pairing` makes a random 24-character code and stores only its digest.
  The code is single use and lasts 10 minutes. A new code deletes the unused earlier ones. The
  response holds `https://t.me/<bot>?start=<code>` and `?startgroup=<code>`. The code in clear
  stays in memory only, so `GET` shows it until it is used, expires or the broker restarts.
- **Polling only while a code is active.** The broker long-polls `getUpdates` (timeout 25 s,
  `allowed_updates: ["message"]`) only while an unused, unexpired code exists, and stops once it is
  used or expires. A restart resumes polling if a code is still active. There is no webhook. A bot
  shared with another program is read only during those minutes.
- The offset is persisted in `telegram_bot.update_offset`. The file's bot keeps its offset in memory.
- Accepted texts are `/start CODE`, `/start@Bot CODE` and `/start CODE@Bot`, in private and group
  chats. A mention must name this bot, case-insensitively.
- A valid code is marked used in the same transaction that adds or updates the recipient. The title
  is the chat title, else `@username`, else the first name, with control and format characters
  removed and at most 128 characters. The chat type is Telegram's. The bot then replies "Connected
  to ticket broker".
- Expired, reused, unknown or malformed codes are ignored without a reply.
- A 401 or 404 stops polling, and `last_error` becomes "token rejected". A 409 (another
  `getUpdates` reader or a webhook) sets a `last_error` that says so and retries every 30 s. Other
  errors retry every 5 s.

## 6. Config file

`serve --telegram-config FILE` (or `TICKET_TELEGRAM_CONFIG`):

```json
{ "bot_token": "123456789:AAH...", "chat_ids": [123456789, -1001234567890], "settings": { "cooldown_minutes": 15 } }
```

- The file must be a regular file with no group or other permission bits (`chmod 600`). Otherwise
  the broker refuses to start. It also refuses on invalid JSON, unknown keys, a malformed token,
  non-integer chat IDs or invalid settings. No error message contains the token.
- The file's token wins over a stored one. It is never written to the database, and its `source` is
  `file`.
- The listed chats are upserted as `source: "file"` recipients (title `chat <id>`) at every start.
  File recipients no longer listed are removed.
- `getMe` runs at start without holding it up. A failure is logged and kept in `last_error`, and
  the broker keeps serving.
- The token, the file's recipients and the settings (when the file has them) are read-only: changing
  them answers 409. Pairing more chats still works.

## 7. HTTP API

All routes use the dashboard session. Mutations also need `X-Ticket-Dashboard: 1`, the same CSRF
rule as `POST /api/tickets`, and the session cookie is `SameSite=Strict`. A missing session gives 401
and a missing header gives 403.

| Route | Result |
|---|---|
| `GET /api/notifications` | `{telegram: {configured, bot_username, token_hint, source, polling, last_error}, recipients: [{id, title, chat_type, source, added_at, min_severity}], event_severities, settings, settings_source, pairing: {url, group_url, expires_at} \| null}`; `settings.severities` holds the master switches |
| `PUT /api/notifications/token {token}` | checked with `getMe`, then the GET shape; 400 malformed or rejected; 502 Telegram unreachable; 409 file |
| `DELETE /api/notifications/token` | removes the token, the dashboard recipients and the pairing codes; GET shape; 409 file |
| `POST /api/notifications/pairing` | `{url, group_url, expires_at}`; 409 without a token |
| `DELETE /api/notifications/recipients/:id` | `{ok: true}`; 400 bad ID, 404 unknown, 409 file recipient |
| `PUT /api/notifications/recipients/:id {min_severity}` | the recipient `{id, title, chat_type, source, added_at, min_severity}`; 400 for an unknown field or severity, 404 unknown; allowed for file recipients |
| `PUT /api/notifications/settings {settings}` | normalized settings; 400 invalid; 409 file settings |
| `POST /api/notifications/test {severity?}` | sends "<prefix>🔔 Test notification from ticket broker" and the dashboard link to every recipient whose `min_severity` the severity meets (default info); it ignores the master switches; `{sent, failed}`; 400 for an unknown severity, 409 without a token |
| `GET /api/notifications/log?limit=50` | newest first, `[{at, event, key, recipient_id, ok, attempts, error}]`, limit 1..200 |

- `token_hint` is `••••` followed by the last 4 characters.
- `settings_source` (`dashboard` or `file`) is an addition to the contract, so the Settings page can
  show the settings as read-only.
- Replacing the token with a different bot (another `bot_id`) removes the dashboard recipients and
  the codes, because the new bot cannot write to the old bot's chats.

## 8. Errors and `last_error`

- `last_error` is kept in memory and redacted.
- A 403 on a send becomes `Chat "<title>" blocked the bot or removed it (403)`, and a 401 becomes
  "token rejected". Other send failures are `Sending failed: …`.
- A send to every recipient with no failure clears it, and so do a new token and a successful poll
  after a polling error.
- Delivery-log `error` values are redacted and at most 300 characters.

## 9. Security and privacy

- The bot token never appears in API responses, SSE, logs, errors, the delivery log, events or
  messages. A test checks this by searching all of them, plus the broker's output, for the token.
- The texts sent (ticket IDs, worker names, the start of a failure or a message) go to Telegram.
- Group recipients see every notice, so pair only groups whose members may read them.
