# Dashboard, usage and notifications

English · [Tiếng Việt](dashboard.vi.md) · [README](../../README.md)

The dashboard is at `/dashboard/` on the broker. Only an admin signs in, with ID and password ([Passwords](identities.md#passwords)).

- [Tabs](#tabs)
- [Tickets board](#tickets-board)
- [Plan usage](#plan-usage)
- [Refresh](#refresh)
- [Token usage](#token-usage)
- [Prices](#prices)
- [Telegram notifications](#telegram-notifications)

## Tabs

| Tab | What it shows and does |
|---|---|
| Overview | Ticket counts, what needs attention, a token usage card, and each account's plan usage |
| Tickets | Every coordinator's tickets with their history, as a [board](#tickets-board) or a list. **New ticket** assigns one; a queued ticket can be [reassigned or cancelled](coordinators.md#reassign-or-cancel-a-queued-ticket). |
| Workers | One card per worker: connection, account, [model and effort](workers.md#model-and-effort), [availability](workers.md#availability), leases, usage, **Reset session** |
| Leases | The files tickets have reserved ([File leases](coordinators.md#file-leases)) |
| Chat | Write to a coordinator or worker, and stop a running ticket |
| History | Every event |
| Usage | [Tokens and cost](#token-usage) |
| Settings | [Notifications](#telegram-notifications), [prices](#prices) and the model tiers |
| Identities | Who may connect ([Identities](identities.md#the-identities-tab)) |

On a phone (below 720 px wide) the dashboard shows a sticky app bar. Its menu button, or a swipe from the left edge, opens a drawer with the section links, the theme menu and Sign out. Overview uses compact count tiles there.

The header's app icon and **Ticket broker** title link to Overview (on a phone, the icon in the app bar), and the dashboard has a favicon, home-screen icons and a web app manifest. Overview's **Token usage** card shows tokens today and over 7 days, **Spent (API key)** and **API-equivalent (estimate)** for 7 days, and a 7-day chart with a tooltip per day; **View usage →** opens the Usage tab. On the Workers tab, wide screens show at most 3 cards per row, and each card section (account, badges, leases, model, counts, usage, actions) starts at the same height on every card in a row. In **Settings → Notifications**, Cooldown, Max/min and **Save settings** sit in the Notification events header row.

How the page is built, and how to run it against a mock server: [dashboard/README.md](../../dashboard/README.md).

## Tickets board

**Board** and **List** at the top of the Tickets tab switch the view; the browser remembers the choice. Without a choice, a phone starts with the list and a wider screen with the board. The board puts every ticket in one of five columns:

| Column | Tickets |
|---|---|
| Waiting | Queued or blocked. Each card says its place in the worker's queue, or why it is blocked. |
| Running | Claimed, with the time so far against the estimate |
| Needs you | Running with an open question, or failed and not acknowledged |
| To review | Done and not acknowledged |
| Done | Acknowledged or cancelled, newest first; older ones load when you ask for more |

- **Piles.** In a long column, four or more similar tickets of one goal become one card, such as "label66 · 64 waiting on 5 workers". Select it to open it in place.
- **Lanes.** The last menu groups the board by goal, worker or owner.
- **Filters.** Chips, menus and search narrow the board. They are in the page's address, so a filtered board can be bookmarked or sent.
- **Ticket panel.** A card opens its ticket beside the board (full screen on a phone), with its question, result, instructions, files, history and actions, and buttons for the previous and next card. Esc closes it.
- **Reassign.** With lanes by worker, drag a waiting card to another worker's lane. The broker makes the same checks as for the **Reassign** button, and a refused card stays where it was. On the keyboard, press M on a focused waiting card. Other cards cannot be dragged: a status changes only through the work itself or an action.

The arrow keys, Home and End move between cards.

## Plan usage

Every client reports how much of the account's plan is used, through `POST /v1/usage` with the same session headers as tool calls. Nothing is sent after the session was reset or pinned out.

- **Claude Code.** Set `statusline.py` from this repository as the status line command (it needs only Python 3) in `~/.claude/settings.json`:

  ```json
  { "statusLine": { "type": "command", "command": "python3 /absolute/path/to/cc-ticket-channel/statusline.py" } }
  ```

  It prints a short line such as `5h 42% · 7d 18%` (or `$3.42 session` with an API key). It also writes the 5-hour and 7-day limits, spend and token counts to `~/.ticket-channel/usage.json` (mode 0600; set `TICKET_USAGE_FILE` to move it). The watcher checks that file 5 s after connecting and then every 60 s, and reports it when it changed.
- **Claude Fable weekly limit.** The status line has no window for it, so the watcher can probe it. Put a Claude Code setup token in `~/.ticket-channel/claude-oauth.token` (one line, mode 0600); Claude Code does not pass `CLAUDE_CODE_OAUTH_TOKEN` to the watcher. At most every 15 minutes the watcher sends a one-token request to the Fable model (about 34 input tokens) and reads its `anthropic-ratelimit-unified-7d_oi-*` headers. The result becomes the window `seven_day_fable` ("Fable · 7 days" on the dashboard), added after the status line windows in every usage report until it is 6 hours old. Any other per-model limit the headers name shows up as `unified_<claim>`, up to 4 windows in all. Without the token file there is no probe and no log line. After a 401, 403, 429 or network error it waits twice as long, up to 6 hours. The token is used only in that request's `Authorization` header and is never logged.

  | Variable | Default | Meaning |
  |---|---|---|
  | `TICKET_CLAUDE_OAUTH_TOKEN_FILE` | `~/.ticket-channel/claude-oauth.token` | Setup token file |
  | `TICKET_FABLE_PROBE_SECONDS` | `900` | Seconds between probes; `0` turns the probe off |
  | `TICKET_FABLE_PROBE_MODEL` | `claude-fable-5-2` | Model the probe asks |
- **Codex.** The adapter reads the account's rate limits from its own App Server session (`account/rateLimits/read` and `account/rateLimits/updated`). For an API-key account it reads the worker thread's tokens and cost (`account/usage/read`). It polls every 5 minutes (`--usage-poll SECONDS`) and reports when the data changed, or every 15 minutes regardless (`--usage-heartbeat SECONDS`).
- **Claude worker and `agy`.** The adapters report it themselves: [Claude](workers.md#usage-quota-and-tokens), [`agy`](workers.md#antigravity-or-gemini-worker).

Usage errors are logged once per kind and never affect tickets.

## Refresh

The tabs row shows the live connection and the time of the latest update; on a phone it moves under the tabs. **Refresh** on Overview > Accounts asks the workers for fresh numbers now, and its menu sets an automatic interval (Off, 10s, 30s, 1m, 5m, 10m or 30m; off by default, saved in the browser, paused while the tab is hidden).

- The button calls `POST /api/usage/refresh`. The broker sends `{"kind": "usage_refresh", "request_id": "…"}` to every connected worker whose client sent `X-Ticket-Capabilities: usage-refresh` when it connected (`channel.py` and all three worker adapters do). It never sends it to the coordinator or to older clients, which would mistake an unknown event for a task.
- The broker waits up to 5 s for each asked worker to store a report and returns `{requested, reported, pending}`. `pending` lists the workers that did not answer in time. A report with the same `observed_at` as the stored one counts, so a status line that did not change still answers.
- Refreshes run at most once per 10 s for everyone together (otherwise 429 with `retry_after`) and add nothing to History.
- **How the clients answer.** The Claude watcher re-sends its status line file at once. It also runs the Fable probe, but only when the last probe attempt is more than 5 minutes old, with a 3 s timeout, so refreshes never add more than one probe per 5 minutes. The Codex worker calls `account/rateLimits/read` with a 4 s timeout. When that fails it sends nothing, and the worker shows as pending. Each client starts at most one refresh every 5 s.

## Token usage

The dashboard’s **Usage** tab shows tokens by actor, account, model, ticket or day. The broker stores events from `POST /v1/tokens` once per actor and event key. Each event may have fresh uncached `input`, cache reads in `cached_input`, cache writes in `cache_creation` and all `output` tokens. `reasoning` is an informational part of output. The broker computes total from the first four counts with missing counts treated as zero.

| Client and verified version | Fields used |
| --- | --- |
| Claude Code 2.1.336 | Final assistant messages in transcript JSONL provide `message.id`, `message.model` and `message.usage` with `input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, `output_tokens` and optional `cache_creation.ephemeral_1h_input_tokens`. Each event uses `<session>:<message id>`. |
| Codex App Server 0.173.0 | `thread/tokenUsage/updated` provides `threadId`, `turnId` and the cumulative `tokenUsage.total`. Each completed ticket turn sends deltas of `inputTokens` minus `cachedInputTokens` and `cacheWriteInputTokens`, plus those two cache counts, `outputTokens`, `reasoningOutputTokens` and the source `totalTokens`. Keys use `<thread>:<turn>`. |
| Antigravity ACP 1.5.24 | The `session/prompt` result gives `inputTokens`, `cachedReadTokens`, `cachedWriteTokens`, `outputTokens`, `thoughtTokens` and `totalTokens`. The staged total excluded cache writes and did not add thoughts separately. The client treats thoughts as included in output and uses `<session>:<prompt UUID>` for each prompt. |

Codex and ACP attach the ticket ID from the turn or prompt. An explicit null is chat/idle. When Claude omits the ticket ID, the broker uses the actor’s ticket running at the event time. A supplied ID is kept only for a ticket assigned to that actor. The watcher starts at the end of the initial Claude transcript by default. Set `TICKET_TOKENS_BACKFILL=1` before its first run to include that transcript’s history.

`statusline.py` writes a mode-0600 handoff at `~/.ticket-channel/claude-tokens/<boot-id>-<Claude-pid>-<start-ticks>.json` on Linux. Set `TICKET_TOKENS_SOURCE` for both the status line and watcher to use an explicit path. The handoff includes the session ID, transcript path, model and billing mode. For an API-key session it copies the status-line input’s `cost.total_cost_usd` into `cost_usd` when available. The watcher reports positive differences from the previous sample in that Claude session. A new session or a lower cumulative spend starts a new baseline. The status line’s latest-request `context_window.total_*_tokens` fields are excluded from history totals. An explicitly cumulative `cumulative_usage` input becomes `cumulative` in the handoff and can supply differences when the transcript is unavailable. The watcher keeps its per-actor checkpoint at `~/.ticket-channel/<actor>.tokens-state`, overridable with `TICKET_TOKENS_STATE`.

**Spent (API key)** uses the client’s actual spend deltas when their batch declares `cost_source: "client"`. The broker prices API-key events without client spend using the price table. **API-equivalent (estimate)** applies list prices to subscription and unknown billing. The dashboard shows the two figures separately and uses `—` when no amount is available.

## Prices

**Settings → Prices** edits exact model IDs and prefix rules ending in `*`, with rates in USD per million tokens. Exact matches come before the longest prefix. Claude aliases and supported effort suffixes also resolve to base prices. The optional long-context tier applies to an event whose fresh input plus cache reads and writes is over its threshold. It has its own input and output rates and an optional cache-read rate; without one, the row's cache read applies. Default cache-write rates are 1.25× input for five minutes and 2× for one hour, as documented in [Anthropic’s prompt-caching prices](https://platform.claude.com/docs/en/about-claude/pricing#prompt-caching).

Migration 6 seeds these prices from the owner’s Claude list and the provider pages checked on **2026-12-04**. Migration 8 adds Haiku 5.5’s cache reads. The [full seed table](../../ts/db.ts) includes the long-context tiers.

- **Claude.** Opus 5.5 uses input/output/cache-read rates of 4/20/0.20, Sonnet 5.5 uses 2/10/0.10 and Fable 5.2 uses 8/40/0.20. Haiku 5.5 uses 0.10/0.50/0.01 and switches to 0.50/2.50/0.05 above 100,000 prompt tokens; the owner approved these cache-read rates from Anthropic’s page. Migration 8 sets them only while the Haiku row’s cache read is still empty, so a price already edited in Settings → Prices stays. [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing)
- **Codex.** Standard rates for GPT-6.2 Astra and Sol, GPT-6.1 Sol and Terra, and GPT-6 Astra, Sol and Luna. [OpenAI API pricing](https://developers.openai.com/api/docs/pricing)
- **Gemini.** Standard paid rates for Gemini 4 Carbon, Neon, Hydrogen and Argon and Gemini 3.1 Pro Preview. [Gemini API pricing](https://ai.google.dev/gemini-api/docs/pricing)

## Telegram notifications

The broker can send a Telegram message when something needs your attention. You set it up in three steps:

1. In Telegram, talk to [@BotFather](https://t.me/BotFather), send `/newbot` and copy the bot token it gives you.
2. On the dashboard, open **Settings > Notifications** and paste the token. The broker checks it with Telegram (`getMe`) before saving it.
3. Click **Connect Telegram** and press **Start** in the chat that opens. To notify a group instead, use the group link and pick the group. The bot answers "Connected to ticket broker". A link works once and expires after 10 minutes, and a new link replaces the previous one.

You can connect several chats, remove one, and send a test message from the same page. The delivery log lists the last sends with their attempts and errors.

| Event | Sent when | Severity | Message | Default |
|---|---|---|---|---|
| `ticket_failed` | a ticket finishes as failed | error | 🔴 ❌ Ticket t1 failed on B: first line of the result | on |
| `operator_message` | the coordinator replies to you (its `reply` tool) | info | 🔵 💬 A: first line of the reply | on |
| `worker_availability` | a worker becomes unavailable, and again when it is available | error (out of credits, billing), warning (quota at 100%, rate limited), info (available again) | 🔴 ⛔ B unavailable: out of credits · 🟠 ⏳ B quota reached until 14:20 UTC · 🔵 ✅ B available again | on |
| `assign_forced` | a ticket is forced onto an unavailable worker | warning | 🟠 ⚠️ Forced assignment: t2 to C by A (offline) | on |
| `long_running` | a ticket has been running for N minutes since it was claimed (once per claim) | warning | 🟠 🐢 Ticket t3 running for 61 min on B | on, 60 min |
| `unacked_result` | a result has waited N minutes for acknowledgement (once per result) | warning | 🟠 📭 Result of t4 (done) not acked for 31 min | on, 30 min |
| `worker_offline` | a worker with queued or running tickets has not been connected for N minutes, even while its session is still pinned; when it reconnects after that, a back-online notice | error (offline with work), info (back online) | 🔴 📴 B offline for 6 min with 1 queued, 0 running · 🔵 🔌 B back online | on, 5 min |
| `worker_model_set` | a coordinator changed a worker's default model (only possible before 0.21.0; an admin's change sends nothing) | info | 🔵 🎛️ A set B's default model to claude-opus-5-5 · high | on |
| `sandbox_off` | a Claude worker runs its sessions without the [sandbox](workers.md#sandbox) (once per session start) | warning | 🟠 🔓 B runs Claude sessions WITHOUT the sandbox: they see the whole home directory | on |
| `worker_question` | a worker's question cannot reach its coordinator, or is unanswered for 10 minutes ([Questions](coordinators.md#questions-from-workers)) | info | 🔵 ❓ B asks about t5 (question 7; A is offline): start of the question | on |

**Severities.** Every notice is an error (🔴), a warning (🟠) or info (🔵), shown before the event's own emoji.
- **Master switches:** `severities` in the settings has one switch per severity, all on by default. A notice goes out only if both its event and its severity are on. A notice skipped for its severity is not recorded as sent and does not count toward the per-minute cap. A long-running ticket or an offline worker is announced once its severity is switched on while the condition still holds.
- **Per chat:** each connected chat has a minimum severity (`min_severity`, default `info`: everything), which you set on the recipient. A notice goes only to the chats whose minimum it meets. For example, a group set to `error` gets only errors.
- **The 📦 summary** takes the highest severity among the notices the cap held back.
- **Send test notification** takes a severity (default info), uses its prefix and respects each chat's minimum. It ignores the master switches, so you can check a chat even while a severity is off.

**When a notice is sent**

- The first time the broker sees a worker sets its baseline, so a restart does not re-announce states that already held.
- Each notice names its condition (for example this ticket's failure, or this worker's offline period). The same condition is sent at most once per `cooldown_minutes` (30). Successful sends are read back from the delivery log at start, so a restart does not repeat them.
- At most `max_per_minute` (20) notices go out per minute. Notices over the cap are dropped, and a minute later one 📦 summary says how many.
- If Telegram took a notice for no chat (it is down), the notice is tried again every 5 minutes until its cooldown has passed. With no bot or no chats nothing is recorded, so a long-running ticket or an offline worker is still announced once a chat is connected.
- Messages are plain text. With `--public-url`, each ends with a link: `<public-url>/dashboard/#tickets/<id>`, `#chat/<coordinator>` or `#workers`. Without it there is no link.
- First lines are cut to a short length. Environment values, Bearer credentials, API keys, JWTs, bot tokens and other long token-like strings are replaced with `[redacted]`.

The broker reads Telegram's updates only while a connect link is active (long polling, no webhook), so it does not compete with other programs that use the same bot the rest of the time. Sends are retried (network errors, 5xx, 429 with its `retry_after`) up to 4 times and never hold up a ticket operation. A chat that blocked or removed the bot shows up as the page's last error.

**From a file instead.** `serve --telegram-config FILE` (or `TICKET_TELEGRAM_CONFIG`) reads the token, the chats and optionally the settings from a JSON file. The dashboard shows what the file sets but cannot change it; it can still connect more chats, and it edits the settings when the file has none. The file must be readable by its owner only (`chmod 600`), or the broker refuses to start. If Telegram rejects the token, the broker logs it and keeps serving.

```json
{ "bot_token": "123456789:AAH...", "chat_ids": [123456789, -1001234567890], "settings": { "cooldown_minutes": 15 } }
```

**Privacy.** The bot token stays on the server: the dashboard shows only its last 4 characters, and it never appears in logs, events or the delivery log. The notification texts (ticket IDs, worker names, the first words of a failure or a message) go to Telegram's servers.
