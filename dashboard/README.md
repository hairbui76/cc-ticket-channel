# Dashboard

The operator dashboard for the ticket broker. The broker serves this folder at `/dashboard/` with
`Content-Security-Policy: default-src 'self'; frame-ancestors 'none'; base-uri 'none'`. The API it
uses is specified in `docs/superpowers/specs/2026-12-04-postgres-chat-dashboard-design.md`
(sections 4 and 7).

- `index.html`, `app.css` and `app.js` are plain HTML, CSS and an ES module. `logic.js` holds the
  pure helpers `app.js` imports (default conversation, phone card text, display names, presence
  text, theme choice), which the tests run directly. `theme.js` is a small classic script in
  `<head>` that applies the stored theme before the first paint. There is no build step, no CDN,
  no inline script or style, and only system fonts.
- The theme button at the right end of the header opens a menu with Light, Dark and System.
  Light is the default. The choice is kept in `localStorage` as `tc-theme`.
- The dashboard reads the coordinator's actor ID and label from `/api/info` before sign-in and
  `/api/me` after sign-in. It displays the label and uses the actor ID in requests.
- Only an admin signs in, with its ID and password (`bun run broker set-password ID`, or **Set
  password** on the Identities tab). The page sends them once to `POST /api/session` for the
  `tc_session` cookie; the fields use `autocomplete="username"` and `"current-password"` so password
  managers can keep them. Changing or resetting the password, or revoking the admin, ends its
  sessions. The dashboard's writes act as the admin, on every coordinator's tickets. `/api/me` adds
  `admin`, the signed-in admin's ID. Every call sends `X-Ticket-Dashboard: 1` (the Identities API
  needs it on reads too).
- The tabs show the live connection and the latest update time. Under **Overview → Accounts**,
  **Refresh** requests fresh usage reports. Use its menu to choose a refresh interval. The interval
  is off by default and pauses while the browser tab is hidden.
- Live updates come from `EventSource('/api/stream')`. After a disconnect the page reconnects and
  reloads what it shows.

- Workers and Accounts show assignment blocks from `/api/overview` and `/api/accounts`. Quota
  reset times use the browser's time zone. Worker presence shows when a worker is offline.
  Fable quota and stale usage warnings appear as muted notes.
- The New ticket picker keeps unavailable workers selectable and shows the broker's reason.
  Checking **Send anyway** enables assignment and adds `force: true` to the request. If a worker
  becomes unavailable after the dialog opens, the broker's 409 response shows the reason and
  offers the same override.

## Mobile navigation

Below 720 px the sticky app bar opens a side drawer with the section links, theme menu and sign-out.
Open it with the menu button or a swipe from the left edge. Use a section link, the backdrop, Escape
or a left swipe to close it. Overview uses a three-plus-two tile grid so all five ticket counts fit
on screen. In Chat, the conversation scrolls above the composer when the keyboard reduces the
visible viewport.

## Token usage and prices

The **Usage** tab uses the browser’s time zone. Select a range, switch the daily chart between
workers and models, or use the legend to hide series. The daily table follows the chart’s filters.
Worker colours follow the configured actor order. Model colours use an all-time ranking loaded
once per page. The first eight slots have named series and subsequent ones are grouped as Other.
The three token KPIs cover today, seven days and thirty days. **Spent (API key)** and
**API-equivalent (estimate)** cover the selected range and are separate figures. Ticket totals
exclude reasoning from the sum because it is already part of output.

**Settings → Prices** edits rates in USD per million tokens. The mock uses the Claude seed rates
from the Goal 6 contract and leaves its Codex and Gemini models unpriced. Blank cache-write rates
use the assumed 1.25× input rate for 5-minute writes and 2× for 1-hour writes in the mock.

## Worker models

The Workers tab filters by Claude, Codex or Gemini. A card’s **Model** and **Effort** controls use
the choices reported by that worker. Choose **Default** to use the client setting. A new model
keeps a saved effort only when the model supports it. The card shows when a change is applying,
waiting for a reconnect or saved for the next session.

The mock includes Codex, Claude and Gemini model reports, an older worker without model controls,
and an offline worker with saved choices. Online changes take about two seconds to apply.

## Worker card layout

Worker cards fill columns of 340 px or a third of the row, whichever is wider: at most 3 per row on
wide screens, 2 around tablet widths and 1 on phones. Every card renders the same sections in the
same order (`WORKER_CARD_SECTIONS` in `app.js`: header, account, status, badges, leases, model,
model note, counts, usage head, usage body, pin, actions), each with a `data-section`, and an
absent one as an empty element. From 720 px, with CSS subgrid, the cards grid owns the row tracks,
so each section starts at the same height on every card in a row and the usage rings stay at the
top of the usage body. Without subgrid the variable sections keep fixed minimum heights. Below
720 px a card is a flex column and empty sections take no room. `ts/dashboard-cards.test.ts`
checks the section order.

## Telegram notifications

Open **Settings → Notifications**. Create a bot with **@BotFather**, save its bot token, then choose
**Connect Telegram**. Open the private link and send `/start`, or use **Add to a group**. The link
expires after 10 minutes and is replaced when you create a new one. The page checks for a new chat
while the link is active.

After connecting a chat you can set its minimum severity. The severity switches mute whole levels
and preserve the event settings underneath them. Test notifications use the chat minimum and the
selected test severity. You can also expand
**Recent deliveries** to see the latest results.

**Cooldown**, **Max/min** and **Save settings** sit in the Notification events header row, on the
title's line; below 720 px they wrap under the title. Each limit keeps its full name as its
accessible name, and a save with an invalid value focuses the first invalid input. A bot and recipients supplied by
`--telegram-config` are managed in that file.

## Leases

The **Leases** tab (also in the phone drawer) lists the active file leases from `GET /api/leases`, oldest ticket first.
- **The view:** filter it by worker. Each row links to its ticket and shows the worker, the path chips, the status and the age. **Release** frees the lease after a confirm (`POST /api/tickets/:id/release-lease`).
- **Elsewhere:** a worker card shows "Leases: N · queue M"; open it for the tickets and paths. A ticket's detail shows its files, the lease state and **Release** while the lease is active.
- **New ticket:** **Paths** takes one glob per line. If another worker holds the files, the dialog shows the conflicts and the broker's suggestion. It offers **Assign to <holder> instead** when the suggestion names one, and **Force (audited)** after a confirm.
- **History:** it shows `lease_forced` and `lease_released`.

The code is in `leases.js` and `leases.css`; `app.js` mounts it with hooks marked `g8 leases`. The mock serves leases on several open tickets: assign C with the path `dashboard/app.js` to see a conflict. The rules are in [docs/leases.md](../docs/leases.md).

## Home, usage card and app icon

- **Home links:** the header's icon and **Ticket broker** title link to Overview. On phones the app bar shows the icon (a link to Overview) and the section name, and the drawer header shows the icon and the full name.
- **Token usage card:** Overview shows tokens today and over 7 days, then **Spent (API key)** and **API-equivalent (estimate)** for 7 days as separate figures, and a 7-day column chart with a tooltip per day and a table view. It reads `GET /api/tokens?range=7d&group=day` and reloads on the `tokens` stream event, on **Refresh** and on **Accounts → Refresh**. **View usage →** opens the Usage tab.
- **Icon:** `favicon.svg` is the source: a ticket with notches and an arrow on the accent tile, drawn on a 2-unit grid so it stays sharp at 16 px. `manifest.webmanifest` lists the PNGs. After changing the SVG, run `bun dashboard/dev/build-icons.mjs` (it drives a headless Chromium; set `CHROME` if none is found) and commit the PNGs.

The code is in `home.js` and `home.css`; `app.js` mounts it with hooks marked `g9 home`. `ts/dashboard-home.test.ts` checks the links, the manifest, the icon sizes and the card's helpers.

## Reassign, cancel and stopped workers

- **Queued tickets:** the ticket detail of a queued ticket has **Reassign…** and **Cancel ticket…**. No other status shows them; a running ticket keeps **Stop** in Chat.
- **Reassign…** lists the other workers, available ones first. Unavailable ones are disabled and show their reason. **Force (audited)** makes them selectable, and the dialog asks for a confirm before it sends `force: true`. A 409 shows the broker's error. A lease conflict also shows the conflicts and the suggestion, with **Reassign to <holder> instead** and **Force (audited)**.
- **Cancel ticket…** needs a reason of 1 to 500 characters and a confirm. A cancelled ticket is finished: it gets a muted **cancelled** pill and a **Cancelled** filter chip with today's count (`counts.cancelled_today`), and it needs no acknowledgement. Its detail shows "Cancelled <time>", and its lease "released (ticket cancelled)".
- **History and timeline:** "<by> reassigned <ticket> from <from> to <to>" (plus " (forced)"), and "<by> cancelled <ticket> (<worker>): <reason>".
- **Stopped workers:** a worker that stopped cleanly and released its session (`state: "stopped"` and `stopped_at` in `/api/overview` and in the stream's `presence` worker) shows "Stopped (session released) · since <time>" in muted text, with a hollow dot. It changes live, and returns to online when the worker reconnects. Offline workers look as before.

The code is in `tickets-admin.js` and `tickets-admin.css`; `app.js` mounts it with hooks marked `g10 admin`. In the mock, `worker2-codex` is stopped and has the queued ticket `ingress-notes`. Reassign it to anyone but C to see a lease conflict. `ts/dashboard-tickets-admin.test.ts` checks the helpers and hooks.

## Model tiers

- **New ticket / Assign:** **Tier** is Worker default (nothing sent), S (docs, CSS, review), M (features and fixes) or L (integration, concurrency, migrations, review fixes). **Advanced** has Model and Effort selects filled from the chosen worker's model report; Effort lists only the chosen model's efforts (for a Codex worker also those above high, such as xhigh and max). The preview below them ("→ claude-sonnet-5-5 · medium (tier S)") uses the saved tier mapping and the worker's kind. The request adds `tier`, `model` and `effort` only when chosen; a 400 shows the broker's error. A gemini worker counts as agy (the broker's tier kind for a gemini pin; a Gemini CLI profile session ignores the run); the coordinator has no tiers.
- **Tickets:** the list shows a tier chip (S, M, L) and "model · effort" once a worker claimed the ticket. The detail's **Model** section shows the tier, model, effort and source ("from tier S", "explicit", "worker default").
- **Settings → Model tiers** (`#settings/tiers`): Claude, Codex and agy × S, M, L, each a model and an effort select (Codex without xhigh and max; agy only gemini-4-neon, gemini-4-carbon, gemini-4-hydrogen, claude-opus-5-5 and claude-sonnet-5-5, xhigh only for gemini-4-*). **Save tiers** sends `PUT /api/model-tiers`; an error marks the named field. **Reset to defaults** fills the form with the defaults; save to apply them.
- **Usage:** Group by **Tier** (S, M, L, Untiered and Chat/idle). **History:** `model_tiers_set`. **Worker cards:** the model note ends with "· set by master" when the coordinator made the last model change (`set_worker_model`, before it became admin only), or "· set by <admin ID>" when an admin did; the dashboard's own changes add nothing.
- **Goal 12:** a worker card shows a **Sandbox off** warning badge in its badge row when `model_config.sandbox` is `"off"`; its title names the switch from `sandbox_by` (`--no-sandbox` or `TICKET_CLAUDE_SANDBOX=off`). **Settings → Notifications** lists the broker's rules **Worker model set by coordinator** (`worker_model_set`, info) and **Sandbox off** (`sandbox_off`, warning); `ts/dashboard.test.ts` checks the rule list against `ts/notify.ts`. As the broker, the mock resolves `sol-latest` against the worker's report and answers 400 when the report has no `gpt-N-sol` model (its `worker1-codex`); C runs with the sandbox off.

The code is in `tiers.js` and `tiers.css`; `app.js`, `index.html`, `logic.js` and `leases.js` mount it with hooks marked `g11 tiers`. `tiers.js` keeps a copy of the constants and `effective()` from `ts/model-tiers.ts`, because the browser loads no TypeScript; `ts/dashboard-tiers.test.ts` compares the copy with that module when it is present. In the mock, C's model was last set by the coordinator, and the fixtures carry tiers (the first round of tickets has none).

## Worker questions (ask_master)

A worker can ask master a question about its running ticket (Goal 12). The worker writes the question text, so the dashboard always renders it as text and never as HTML.

- **Ticket detail → Questions** lists each question with its worker, status (Open, Answered, Closed), **Late** when it was answered after the worker stopped waiting, and its times: asked, wait end (or "Did not wait"), answered and by whom, and delivered. An answered question shows the answer and how it reached the worker (live, late, or attached to the ticket without being sent when the worker's session had ended or could not take it). An open question has an answer box (1 to 4000 characters, counted as code points like the broker, with a counter; no `maxlength`, which a browser counts in UTF-16 units). **Send answer** posts `POST /api/questions/:id/answer` `{body}`. Errors appear under the box: a blank answer, an answer that is too long, or a refusal from the broker such as a 409 when master answered first. The draft survives live refreshes.
- **Tickets:** a **Question** chip next to the ID marks each ticket with an open question (`GET /api/questions?status=open`). **Overview → Needs attention** starts with the open-question count from `/api/overview` `open_questions`. That row opens the running tickets. The list and the detail never wait for `/api/questions`: they render at once, and the chips and the Questions section follow when it answers (a failed call leaves them as they were).
- **History** has readable lines for `question_asked`, `question_answered`, `question_closed` and `question_delivered` (the open ticket redraws its delivery line on that event), and adds a claimed event's dropped model ("Requested model X dropped: reason"). The ticket timeline shows the same events. **Settings → Notifications** lists **Worker question** (`worker_question`, info).
- `GET /api/questions?ticket=<id>[&status=open|answered|closed]`, or `?status=open` alone, returns `{questions}` oldest first, each with `id, ticket_id, worker, body, asked_at, wait_until, status, answer, answered_by, answered_at, delivered_at, delivered_how, late`. Any other combination is a 400.

The code is in `questions.js` and `questions.css`; the hooks in `app.js` and `index.html` are marked `g12 questions`. The mock has questions on `dashboard-ui` (one answered, one open whose body contains markup), `ssl-renew` (open, past its wait), `pg-migrate` (answered by the operator) and `ws-presence` (closed). The claim on `ssl-renew` dropped its requested model. Like the broker, the mock closes a ticket's open question on finish, Stop and Reset. Tests are in `ts/dashboard-questions.test.ts`.

## Tickets board

`board.js` draws the board and its side panel, `board-model.js` decides what goes where (pure functions), and `markdown.js` formats results and bodies. The hooks in `app.js` and `index.html` are marked `board`. The list view is unchanged, and both views share the detail (`renderDetail`).

- **Data.** The board loads all open tickets (queued, blocked, running, not acknowledged) in pages of 200, and closed ones 20 at a time. After an event it reads only the tickets the event names, or everything when there are more than 12. It reads all open tickets and the newest closed page of each status again every 5 minutes, when the tab opens after events it did not read, and after a reconnect. The API has no owner on ticket rows, so the owner comes from `assigned` events.
- **Columns.** Every ticket has exactly one column (`columnOf`); an unknown status goes to **Needs you**, so no ticket disappears.
- **Drawing.** Nodes are keyed and only changed ones are touched. A live change waits while the pointer moves over the board, at most 5 s.
- **Saved.** `localStorage` keeps the view (`tc-tickets-view`) and the lanes (`tc-board-group`). Filters are in the hash: `#tickets/<id>?show=needs&type=codex&goal=…&worker=…&owner=…&q=…&group=worker`. A plain `#tickets` keeps the current ones.

Tests are in `ts/dashboard-board.test.ts`.

## Identities

The **Identities** tab (shown to the signed-in admin) lists every identity from `GET /api/identities`:
admins, then coordinators, then workers, with source, state, presence, password and open tickets. It is
a table on wide screens and one card per identity up to 1000 px; the list scrolls inside its card.

- **New identity** issues an ID with a role, an optional label and, except for workers, an optional
  password. **Rotate token** gives a new token. Both show the token once in a dialog with **Copy**;
  closing the dialog removes the token from the page.
- **Set password** sets or resets an admin's or coordinator's password (workers have none). On your own
  row it is **Change password**, which also sits in the header (in the phone drawer: beside Sign out).
  It asks for the current password and keeps you signed in; a wrong current password is a form error.
- **Reset session** is the Workers tab's reset for a live coordinator or worker. **Revoke…** asks you
  to type the ID. The `--coordinator` actor cannot be rotated or revoked, and the last live admin
  cannot be revoked. A revoked identity offers **Delete…** only: enabled when it is an issued identity
  without history (the list's `deletable`), else disabled with the reason (`delete_blocker`) under it.
  It asks you to type the ID; the row then disappears and the ID can be issued again. The mock has
  `old-runner` (deletable) and `ex-coord` (has events).

The code is in `identities.js` and `identities.css`; the hooks in `app.js` and `index.html` are marked
`identities`. `ts/dashboard-identities-ui.test.ts` tests its helpers.

## Run it against the mock server

`dev/mock-server.mjs` implements the dashboard API with in-memory fixtures and serves this folder.
It has no dependencies and runs on Bun or Node 18+:

```sh
bun dashboard/dev/mock-server.mjs            # or: node dashboard/dev/mock-server.mjs
# Listening on http://127.0.0.1:8780/dashboard/
```

Open the printed URL and sign in as `owner` with the password `mock-owner-password`. The admin `ops`
has no password until you set one on the Identities tab. The mock accepts the Telegram test token
`123456:TEST`. Pairing adds a mock chat after about five seconds, and test notifications are
recorded in memory. Accounts refresh updates the mock usage after 1.5 seconds, with a shared
10-second limit between requests. The default coordinator ID and label are
`A`. To use `master` for both, run:

```sh
MOCK_COORDINATOR=master bun dashboard/dev/mock-server.mjs
```

| Option or variable | Default | Meaning |
|---|---|---|
| `MOCK_COORDINATOR` | `A` | Coordinator actor ID |
| `--port N` | `8780` | Port; `0` picks a free one |
| `--host H` | `127.0.0.1` | Listen address |
| `--admin ID` | `owner` (or `$MOCK_ADMIN`) | The admin that can sign in |
| `--password P` | `mock-owner-password` (or `$MOCK_PASSWORD`) | That admin's password |
| `--no-simulate` | off | Turn off simulated worker activity |
| `--heavy` | off | Add a large data set: about 2,400 tickets, 159 of them queued and mostly parts of one goal |
| `MOCK_TELEGRAM_FILE=1` | off | Show a file-configured bot and group recipient |
| `--coordinator-label NAME` | Coordinator ID (or `$TICKET_COORDINATOR_LABEL`) | Coordinator display name |

With simulation on, the mock behaves like a small live system:

- workers answer chat messages (a Codex worker answers like `ts/codex-worker.ts`);
- new tickets are claimed after 2 s and finished after 8 s;
- a stop to a Codex worker fails the ticket with "Stopped by operator";
- a reset session reconnects with a new pin after 3 s;
- the coordinator works through `/mcp`: it shows as "Active via MCP" and is "used" every two minutes.
The Accounts fixtures include an agy card with four windows, two of them inactive, plus
two Claude accounts with three windows, three Codex accounts with two windows, and the
coordinator’s API-key spend. Wide cards use two columns where the grid has room.

For availability checks, `credits-5` is out of credits, `quota-6` has reached its quota and resets
about two hours after startup, and `fable-7` can still receive tickets with its Fable window at 100%.
The mock returns 409 for an unavailable worker unless the request includes `force: true`.

The fixtures include `master-codex`, an offline worker with a queued ticket and a pending message, a
long-running ticket, failed and unacknowledged results, and a legacy ticket without timestamps.

## Tests

`ts/dashboard.test.ts` starts the mock server with `MOCK_COORDINATOR=master` and runs these checks:

- the static files load under the CSP and nothing the CSP would block is used;
- every element `app.js` looks up exists, and availability badges and assignment overrides are wired up;
- every API endpoint the UI calls answers with the shapes from the spec, including sign-in, CSRF,
  stop, reset session and the SSE stream.

```sh
bun test ts/dashboard.test.ts
```

These tests do not run a browser. After UI changes, check the pages by hand against the mock
server, at desktop and at phone width.
