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
- The header has a Light / Dark / System theme control; light is the default. The choice is kept
  in `localStorage` as `tc-theme`.
- Coordinator A is shown by the broker's `--coordinator-label` (from `/api/me`, and `/api/info`
  before sign-in). Requests keep the ID `A`.
- Only the coordinator (A) token signs in. The page calls `POST /api/session` once and then relies
  on the `tc_session` cookie. Every non-GET call sends `X-Ticket-Dashboard: 1`.
- Live updates come from `EventSource('/api/stream')`. After a disconnect the page reconnects and
  reloads what it shows.

## Run it against the mock server

`dev/mock-server.mjs` implements the dashboard API with in-memory fixtures and serves this folder.
It has no dependencies and runs on Bun or Node 18+:

```sh
bun dashboard/dev/mock-server.mjs            # or: node dashboard/dev/mock-server.mjs
# Listening on http://127.0.0.1:8780/dashboard/
```

Open the printed URL and sign in with `mock-a-token`. Options:

| Option | Default | Meaning |
|---|---|---|
| `--port N` | `8780` | Port; `0` picks a free one |
| `--host H` | `127.0.0.1` | Listen address |
| `--token T` | `mock-a-token` (or `$MOCK_A_TOKEN`) | The A token the sign-in accepts |
| `--no-simulate` | off | Turn off simulated activity |
| `--coordinator-label NAME` | `master` (or `$TICKET_COORDINATOR_LABEL`) | The name shown for A |

With simulation on, the mock behaves like a small live system:

- workers answer chat messages (a Codex worker answers like `ts/codex-worker.ts`);
- new tickets are claimed after 2 s and finished after 8 s;
- a stop to a Codex worker fails the ticket with "Stopped by operator";
- a reset session reconnects with a new pin after 3 s;
- A works through `/mcp`: it shows as "Active via MCP" and is "used" every two minutes.
Workers report accounts (`X-Ticket-Account`); one is long, to show the ellipsis, and A has
none ("—"). B and review-4 share an account. Usage fixtures (spec section 8) cover a normal and a
"High" window (B), "Near limit" (C), a stale report (docs-3), an API key with a budget ring
(master-codex), a stat figure without a limit (A) and no report at all (review-4); with
simulation on, B's 5-hour window fills up every 20 s.

The fixtures include `master-codex`, an offline worker with a queued ticket and a pending message, a
long-running ticket, failed and unacknowledged results, and a legacy ticket without timestamps.

## Tests

`ts/dashboard.test.ts` starts the mock server and runs these checks:

- the static files load under the CSP and nothing the CSP would block is used;
- every element `app.js` looks up exists;
- every API endpoint the UI calls answers with the shapes from the spec, including sign-in, CSRF,
  stop, reset session and the SSE stream.

```sh
bun test ts/dashboard.test.ts
```

These tests do not run a browser. After UI changes, check the pages by hand against the mock
server, at desktop and at phone width.
