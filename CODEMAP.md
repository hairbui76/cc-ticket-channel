# Code map

The Bun broker persists tickets, worker sessions and events in PostgreSQL and exposes HTTP tools, WebSocket events, remote MCP and the operator dashboard. Claude Code's plugin runs the Python MCP/stdio bridge in `channel.py`. Headless adapters for Claude, Codex and agy handle ticket execution and report results and usage. The browser dashboard uses the broker's API and event stream. Containers package the broker, and systemd units run the worker launchers and CI runner.

## Entry points

- Broker: `bun run broker serve --keys KEYS --database-url-file FILE`. `package.json` invokes `ts/broker.ts`. `Dockerfile` and `compose.yaml` provide container startup.
- Workers: `deploy/systemd/ticket-*.service` invokes `deploy/bin/ticket-*`, which run the `claude-worker`, `codex-worker` and `gemini-worker` Bun scripts. The `gemini-worker` adapter has Gemini and agy profiles.
- Plugin: `.claude-plugin/marketplace.json` registers the plugin. `.claude-plugin/plugin.json` pins its `version` and declares the stdio server that starts `channel.py`.
- DB migrations: append to the ordered `migrations` array in `ts/db.ts`. Broker startup runs `migrate` before listening.

## Broker and adapters

- `ts/broker.ts` — CLI (`init`, `add-worker`, `add-ci`, `add-app NAME --workers a,b`, `serve [--files-dir PATH]`, `migrate-sqlite`, `rename-actor`, and the identity commands `add-admin [--password]`, `add-coordinator [--label] [--password]`, `rotate`, `revoke`, `delete-identity`, `list-identities`, `set-password [--stdin]`: `IDENTITY_COMMANDS`, each runs `migrate` first; `readNewPassword`), HTTP/WebSocket routing and shutdown; `LISTEN identities_changed` reloads DB identities into `Auth` (`IdentityReloader`: retried with backoff after a failed read, plus a full reload every minute) and closes revoked actors' sockets; after the pin, a request or socket whose key a reload dropped meanwhile is refused (`Broker.stillAuthorized`, checked again in `Broker.opened`); `/v1/me` gives `role` and `label`; app Bearer requests go only to `Dashboard.handleApp`; worker file routes `/v1/tickets/<id>/files[/<file>]` (`workerFiles`); the client address for the public writes: `forwardedClient` on TCP, `socketClient` behind `--socket` (both in `ts/dashboard.ts`).
- `ts/core.ts` — `Broker` owns ticket lifecycle and dependencies, events, chat, worker presence, session pins and CI runs; `operate` scopes a coordinator to the tickets it owns (`owns`, `requireOwned`: another owner's ticket is 404; `set_worker_model` admin only); results, questions, notes and chat go to the ticket's owner (`ownerState`: watcher or recent /mcp; `ciNoteOwner`: `wip/<ticket-id>` CI notes); `searchTickets` (coordinators: own tickets; workers: finished tickets only, `SEARCH_FINISHED`; statement timeout `SEARCH_TIMEOUT_MS`; `SEARCH_BATCH_MAX` per Code Mode batch).
- `ts/db.ts` — PostgreSQL connection, row shapes and locks (`connect`, `holdBrokerLock`, `migrations`, `migrate`).
- `ts/migrate-sqlite.ts`, `ts/rename-actor.ts` — Data import and actor maintenance (`migrateSqlite`, `renameActor`).
- `ts/write-queue.ts` — Serial transactional writes and after-commit work (`WriteQueue`).
- `ts/leases.ts` — Path validation, overlap and lease writes (`parsePaths`, `globsOverlap`, `writeLease`); per-repository leases (`normalizeRepo`) and another owner's conflicts and leases as a coordinator sees them (`redactConflicts`, `leasesHeld`).
- `ts/auth.ts`, `ts/oauth.ts` — Actor/CI/app credentials and roles (`Auth`: file tokens merged with DB identities by `applyIdentities`; `holdsKey`: the authenticating key still loaded; `roleOf`, `coordinators`, `workers`, `labelOf`; `defaultCoordinator` is the `--coordinator` file actor; `appCredential`, `provisionApp`) and remote MCP grants (`OAuthServer`; consent takes a coordinator's ID and password only, codes and tokens bound to its password marker; grants made with a pasted token before migration 21 stay bound to that key; `PublicWriteGate`: the in-flight cap and per-address rate of the public writes).
- `ts/identities.ts` — DB identities (migration 20): issue, rotate and revoke in one transaction with `NOTIFY identities_changed` (`issueIdentity`, `rotateIdentity`: keeps password sessions and grants, but reviving a revoked row clears its password, `revokeIdentity`: clears the password; `deleteIdentity` of a revoked identity without history, checked by `deleteBlockers` from `ACTOR_COLUMNS`, which also gives the list's `deletable`/`delete_blocker`), loading, reloading and listing (`loadIdentities`, `IdentityReloader`, `describeIdentities`) and the owner backfill at start (`backfillOwner`).
- `ts/passwords.ts` — Passwords on identities (migration 21: `password_hash`, `password_changed_at`): validation (8..256 after NFC), argon2id hashing and verifying in NFC, constant-time refusal against a dummy hash (`verifyPassword`), the one sign-in decision of the dashboard (admins) and OAuth consent (coordinators) (`verifyRolePassword`), and set/reset/change in one transaction that ends the old marker's sessions and grants (`setPassword`, `storePassword`; a change of one's own password passes the verified marker and gets 409 `PASSWORD_CHANGED_MEANWHILE` after a concurrent reset); markers: `passwordMarker` in `ts/auth.ts`, `Auth.passwordMarkerOf`.
- `ts/password-limiter.ts` — Failed password sign-ins per (case-folded ID, client address), shared by both pages: 10 in 15 minutes block the pair for 15 minutes, in memory, cleared by a password set (`PasswordLimiter`); no address, no count (`limitAddress`, logged once per page).
- `ts/ticket-files.ts` — Content-addressed inputs of any type, PNG/JPEG/WebP/JSON outputs, file limits and attachment headers (`FileStore`, `sniffMime`, `fileDownloadHeaders`, `validateFileName`); `ts/core.ts` owns staging, binding, scoped reads, `ticket_file` events and staged-file expiry.
- `ts/ticket-files-sync.ts` — All three adapters fetch opaque input bytes into `.ticket-files/<ticket>/in`. The shared sync handles stable-output upload polls, transfer retries, final settle (failed ticket and retained scratch when an upload fails), cleanup and tools' private copies (`TicketFilesSync`, `cleanupToolCopies`).
- `ts/chats.ts`, `ts/chat-pick.ts` — The web chat (design: `docs/superpowers/specs/2027-01-02-web-chat-design.md`; off until an admin switches it on): `Chats` owns the chats of each admin (migration 23), the running answers in memory, takeover, limits, restart and clean-up; its header comment is the worker protocol (`web-chat` capability, `chat_turn`/`chat_stop`/`chat_close`, `/v1/chat/turns/...`) and the page events; `pick` decides who answers. Routes: `chatRoute` in `ts/dashboard.ts` (`/api/chats`, `/api/chat-settings`), `workerChat` in `ts/broker.ts`; `Broker.onWatcher` and `streamChat` are its hooks in the core.
- `ts/mcp.ts`, `ts/code-mode.ts` — Remote MCP tools and instructions by role (`handleMcp`, `toolsFor`, `instructions`; coordinator-only `inbox`, implemented by `Broker.inbox` in core.ts) and QuickJS execution (`CodeEngine`).
- `ts/dashboard.ts` — Dashboard JSON, SSE, authentication and static files (`Dashboard`; admin sign-in by ID and password only, sessions bound to the admin's password marker: `liveSession`; writes `operate` as the signed-in admin; `POST /api/me/password`; the Identities API `GET`/`POST /api/identities`, `/api/identities/<id>/rotate|revoke|delete|password`, calling the same functions as the CLI); `POST /api/files`, `/api/tickets/<id>/files[/<file>]`, and the app routes with creator scoping (`handleApp`; `GET /api/app/workers` quota windows: `appUsage` allowlist).
- `ts/eta*.ts` — History and goal estimates (`EtaService`, `durationStats`, `ticketEstimate`, `simulate`, `goalRows`).
- `ts/questions.ts`, `ts/ask-bridge.ts`, `ts/ask-relay.ts` — Broker question row shapes and limits (`questionRow`), adapter handoff (`AskCore`, `AskBridge`, `AskDesk`) and stdio relay (`main`, `SEARCH_TICKETS_TOOL`: workers' `search_tickets`).
- `ts/claude-worker.ts`, `ts/claude-headless.ts`, `ts/claude-sandbox.ts` — Claude ticket loop (`Worker`; `sessionEnv` drops the compaction overrides), stream-json (`ClaudeProcess`, `ClaudeUsage`, per-call tokens `CallTokens`) and bubblewrap (`sandboxArgs`, `preflight`); `generatedSettings` writes `autoCompactWindow` (`TICKET_CLAUDE_AUTOCOMPACT_WINDOW`).
- `ts/codex-worker.ts`, `ts/codex-app-server.ts`, `ts/codex-sandbox.ts`, `ts/codex-usage.ts` — Codex ticket loop, App Server transport (`CodexSession`; `parseCodexAutoCompact`: thread config `model_auto_compact_token_limit`, `TICKET_CODEX_AUTOCOMPACT`), sandbox policy (`parseSandbox`, `threadSandbox`, `turnSandbox`) and usage (`codexTokenDelta`).
- `ts/gemini-worker.ts`, `ts/acp-client.ts` — Gemini/agy ticket loop (`PROFILES`) and ACP JSON lines over stdio (`AcpConnection`).
- `ts/agy-usage.ts`, `ts/gemini-usage.ts` — agy usage/model parsing (`parseAgyUsage`, `parseModelList`) and ACP prompt usage and quota (`GeminiUsage`).
- `ts/session-pidns.ts`, `ts/proc-tree.ts` — Codex/ACP PID namespace (`containedArgv`) and descendant cleanup (`ProcTree`, `becomeSubreaper`).
- `ts/account.ts`, `ts/availability.ts`, `ts/usage.ts` — Account labels, assignment availability and plan/spend reports (`accountLabel`, `availability`, `parseUsage`, `readUsage`).
- `ts/model-config.ts`, `ts/model-tiers.ts`, `ts/ticket-model.ts` — Worker defaults and overrides (`modelConfigStatus`), tier mapping (`effective`) and ticket model/effort fields (`parseTicketRequest`).
- `ts/token-queue.ts`, `ts/tokens.ts` — Durable adapter batches (`TokenQueue`), broker storage, prices and aggregation (`insertTokens`, `tokenStats`).
- `ts/notify.ts`, `ts/telegram.ts` — Notification policy and formatting (`Notifier`), Telegram pairing, delivery and logs (`TelegramService`).
- `ts/describe-error.ts`, `ts/result-text.ts`, `ts/worker-policy.ts` — Error log formatting (`describeError`), result text cleanup (`sanitizeResultText`) and worker instructions (incl. `EXPLORE_POLICY`; `acceptsMessage`, `coordinatorSteer`, `workerRoleRefusal`: chat from any coordinator).

## Dashboard

- `dashboard/index.html`, `dashboard/app.js`, `dashboard/app.css` — Browser entry, API and SSE lifecycle, routes, views and base styles.
- `dashboard/logic.js`, `dashboard/theme.js` — Pure UI helpers (e.g. `mergeMessage`, `resolveTheme`) and pre-paint theme.
- `dashboard/home.js`, `dashboard/home.css` — Overview usage chart and home links (`createHomeUI`).
- `dashboard/eta.js`, `dashboard/eta.css` — Goal and ticket estimates (`goalRow`, `ticketEta`).
- `dashboard/leases.js`, `dashboard/leases.css` — Lease list, assignment paths and conflicts (`createLeasesUI`).
- `dashboard/identities.js`, `dashboard/identities.css` — Identities tab, token dialog, set/change password, revoke and delete (`createIdentitiesUI`, `actionsFor`, `deleteAction`, `passwordError`).
- `dashboard/questions.js`, `dashboard/questions.css` — Question status, answer form and event text (`createQuestionsUI`).
- `dashboard/board.js`, `dashboard/board.css` — Tickets board: loading, keyed drawing, filters, side panel, drag to reassign (`createBoardUI`).
- `dashboard/board-model.js` — Pure board rules: column, title, piles, lanes, filters in the URL (`columnOf`, `pileUp`, `readFilters`).
- `dashboard/markdown.js` — Markdown subset to DOM nodes for untrusted ticket text (`markdown`).
- `dashboard/tickets-admin.js`, `dashboard/tickets-admin.css` — Reassign/cancel, stopped workers and related events (`createTicketsAdminUI`).
- `dashboard/tiers.js`, `dashboard/tiers.css` — Tier settings and model/effort display (`createTiersUI`, `effective`).
- `dashboard/manifest.webmanifest`, `dashboard/*.png`, `dashboard/favicon.svg` — Install metadata and icons.
- `dashboard/dev/*.mjs` — Standalone mock API server, its large data set (`heavy-fixtures.mjs`) and Chromium icon generator.
- `dashboard/README.md` — Dashboard behavior and local development.

## Plugin, auxiliary tools and Rust

- `channel.py` — MCP tools and role guidance, broker relay, model settings and transcript accounting (`run`, `channel_instructions`, `ClaudeTokenTail`).
- `statusline.py` — Claude status-line formatting and usage/transcript snapshots (`main`, `usage`, `token_status`).
- `oauth.py` — OAuth config and access-token refresh (`load_config`, `TokenSource`).
- `quota_probe.py` — Claude quota acquisition and usage window parsing (`QuotaProbe`, `windows_from_headers`).
- `benchmark.py` — Broker round-trip timing and fanout scenarios (`scenario`).
- `src/main.rs` — Rust SQLite broker CLI and HTTP/WebSocket server.
- `src/auth.rs` — Rust identity and key operations (`Auth`, `Identity`, `init_keys`, `add_worker`).

## Scripts, deploy and docs

- `scripts/check-changed.ts` — Changed-file gate and test selection (`changedPaths`, `selectTests`).
- `scripts/chat-smoke.ts` — The web chat end to end on a throwaway database, with two fake workers (`ts/testing/fake-chat-worker.ts`) or a real chat lane given after `--`.
- `scripts/test-sharded.ts`, `scripts/test-durations.json` — Test discovery, duration-balanced shards and summaries (`discover`, `split`).
- `scripts/test-venv.ts`, `requirements.txt` — Shared test Python interpreter and dependencies (`testPython`).
- `scripts/ci-runner.ts` — Watches WIP refs, tests pushed heads in worktrees, reports status (`parseSummary`).
- `deploy/bin/`, `deploy/systemd/`, `deploy/env.example` — Worker wrappers, service templates, rollout runbook and example environment.
- `deploy/ci/` — CI runner installer, service and environment example.
- `deploy/staging/staging-check.sh`, `deploy/staging/staging-probe.ts`, `deploy/staging/README.md` — Adapter smoke checks with a scratch broker and database.
- `deploy/staging/sandbox-check.ts` — Claude session sandbox preflight.
- `deploy/staging/g*-rollback-check.sh` — Schema rollback checks on scratch databases.
- `tools/tok.py`, `tools/README.md` — Claude session token audit (input by kind, peak context, date windows) and how to run it on a worker VM.
- `tools/cs-staging.ts` — M0 staging check against a throwaway broker: app token, scripted fake worker uploads two images, `ticket_file` before finish, mime, 404 scoping, auto-ack, no coordinator push.
- `CHANGELOG.md`, `CHANGELOG.vi.md` — Release notes per plugin/broker version (English and Vietnamese); the READMEs link to them.
- `README.md`, `README.vi.md` — Short introduction and quick start. The detail is in `docs/guide/<topic>.md` and `<topic>.vi.md` (install, workers, coordinators, identities, dashboard, development): change both languages together.
- `docs/` — User guides (`docs/guide/`), gate (`docs/check-changed.md`), token-diet staging proof (`docs/token-diet-proof.md`), CI (`docs/ci.md`), lease and ask-master references, deployment report and design specs; `docs/deploy/` holds per-release deploy runbooks (multi-coordinator wave 1).

## Tests and gate

Bun tests live in `ts/*.test.ts` and `scripts/*.test.ts`. Run a file with `bun test ts/core.test.ts`, adding `-t NAME` to select a test. Export `TEST_DATABASE_URL` for PostgreSQL tests. `ts/testing.ts` holds test DB/process helpers (`createTestDatabase`, `startBroker`, `waitFor`) and `ts/testing/` holds fakes and fixtures.

Python tests live at the root (`channel_tokens_test.py`, `quota_probe_test.py`, `smoke_test.py`). Set `TICKET_PYTHON="$(bun scripts/test-venv.ts)"` for Bun tests that launch Python. With pytest available to that interpreter, run `"$TICKET_PYTHON" -m pytest channel_tokens_test.py`.

Run `bun run check:changed` once after the final edit, using `--base REF` when the ticket specifies a base. It runs `tsc --noEmit` and selects affected Bun and pytest files. CI runs `bun run test:full` on pushed WIP heads.
