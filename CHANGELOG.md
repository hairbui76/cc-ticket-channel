# Changelog

Changes per release of the `ticket-channel` Claude Code plugin and the broker shipped with it, newest first. To install or update, see the guides for the [broker](docs/guide/install.md#upgrade) and the [plugin](docs/guide/coordinators.md#claude-code-plugin).

## 0.24.2 (Codex workers no longer stuck at "out of credits")

- **A used-up plan window is a quota, not credits.** A ChatGPT Team workspace answers "out of credits" when its 5-hour or 7-day window is used up. The worker took that as credits, which only a completed turn cleared, and a blocked worker gets no tickets: it stayed unavailable for days after the window had reset. It now reports `quota` and is available again when that window resets.
- **Real credits and billing blocks end by themselves too.** While blocked, the worker tries one tiny turn every 30 minutes, and on **Refresh**.

No migration. Restart the Codex workers.

## 0.24.1 (correct plan usage for Claude workers)

- **Idle Claude workers report their real usage.** They learned it only from a running session, so the dashboard could show a window at 100% for hours after it had reset. Each worker now asks the API when it connects, every 10 minutes and on **Refresh** (one small request; [details](docs/guide/workers.md#usage-quota-and-tokens)).
- **The weekly Fable window is shown** ("Fable · 7 days"), at 100% when the account has no Fable credits. It warns and never makes the worker unavailable. Before, it was named "7 days (incl. overage)" and disappeared as soon as another model ran.
- **Running out of Fable credits no longer blocks the worker** for other models.
- **Dashboard:** a window whose reset time has passed counts as 0% and reads "has reset".

No migration. Restart the Claude workers. `TICKET_FABLE_PROBE_SECONDS=0` in a worker's env file turns the request off.

## 0.24.0 (coordinators can reset a crashed worker)

- **`reset_worker`.** After a crash or a power cut the broker still holds a worker's old session and refuses its new one, and until now only an admin could press **Reset session**. A coordinator can now free such a worker with `reset_worker`. It works only for a worker that is offline and has been away for at least 2 minutes, and never touches another owner's running ticket; the coordinator's own ticket on it is marked failed. The audit event names the coordinator.
- **Admins are unchanged:** the dashboard button still resets any worker, live ones included.

No migration. Adapters did not change. Claude Code coordinators on the plugin get the tool after `/mcp` reconnect.

## 0.23.2 (Opus 5.6 and Sonnet 5.6)

- **New Claude models.** Claude workers offer `claude-opus-5-6` and `claude-sonnet-5-6` for tickets, tiers and worker defaults, and the short names `opus` and `sonnet` now mean them. The worker machine needs Claude Code 2.1.354 or later (`claude update`).
- **Tier defaults are unchanged:** change them on the dashboard's Settings tab.

Migration 22 adds the list prices of the two models. Restart the Claude workers with the broker.

## 0.23.1 (two Codex accounts on one machine)

- **A Codex worker can have its own login directory.** Set `CODEX_HOME` in the worker's env file and sign in there once: two Codex accounts then run on one machine, each with its own login, sessions and quota ([Two Codex accounts on one machine](docs/guide/workers.md#two-codex-accounts-on-one-machine)). The adapter now also cleans up generated images in that directory, and tells Codex that it may read the skills there.

No migration and no wire change. Only Codex workers that set `CODEX_HOME` need a restart.

## 0.23.0 (a ticket may ask Codex for any effort)

- **Assign with any effort the model has.** `assign_task` and the dashboard's New ticket form now take every effort a Codex model offers (`xhigh`, `max`, `ultra`, ...), for example `model: "gpt-6.3-astra", effort: "xhigh"`. Before, the broker refused anything above `high` ("codex has no xhigh effort") and the only way was to change the worker's default on the dashboard. The model still has to offer the effort, and the choice holds for that ticket only.
- **Tier mappings are unchanged:** a Codex tier stays at `high` or below, and nothing raises an effort that the ticket did not ask for.
- **Coordinator guidance:** use an explicit model or effort when the operator names one, without asking for a change of the worker's default first.

No migration. Restart the Codex workers with the broker: an older Codex adapter runs an effort above `high` at the model's default effort.

## 0.22.2 (Claude worker on a fresh Ubuntu)

- **No more exit 5 for a missing `~/.bash_profile`.** A stock Ubuntu home has `~/.profile` but no `~/.bash_profile`, and the Claude worker refused to start there. It now creates `~/.bash_profile` at start, loading the file bash read before (`~/.bash_login` or `~/.profile`), so login shells behave as they did; its log says so. An existing file, or a link, is never touched. With the sandbox off nothing is created.

No migration and no wire change. Restart Claude workers to pick it up; machines that already have the file see no difference.

## 0.22.1 (delete a revoked identity)

- **Delete a revoked identity without history.** An issued identity that is revoked and has no tickets (as owner or worker), messages, events or usage records can be deleted for good, which frees its ID: it can be issued again. On the Identities tab a revoked row offers **Delete…** (confirmed by typing the ID); when it cannot be deleted the button is disabled and the reason is shown under it. From the CLI: `delete-identity <id>`, with the same rules. File-token and OAuth-config actors are refused (remove the token file or the OAuth config and restart the broker), a live identity must be revoked first, and an identity with history answers 409 naming the first reason ("has 3 tickets", "has events", ...). The delete removes the identity with its OAuth tokens and codes, sessions and model-config rows in one transaction, and writes an `identity_deleted` event naming the admin (`cli` for the CLI); the events about the identity stay. `GET /api/identities` rows gain `deletable` and `delete_blocker`.
- **Old tokens of a deleted identity stay refused.** The delete keeps the digests of its revoked tokens, so a leftover or restored token file is never accepted again; it also does not clash with a new identity issued under the same ID, so the broker starts.

No migration. Wire compatibility: unchanged apart from the new route and fields. `channel.py` and the adapters did not change: no watcher reconnect and no adapter restart are needed.

## 0.22.0 (passwords and the Identities tab)

People sign in with an ID and a password; tokens stay for machines ([Sign-in, passwords and the Identities tab](docs/guide/identities.md#passwords)). Migration 21 adds `identities.password_hash` and `identities.password_changed_at`.

- **Password sign-in.** The dashboard sign-in page and the OAuth consent page (what the claude.ai or Claude Desktop connector opens) ask for an ID and a password and no longer accept a pasted token. The dashboard admits admins, the consent page coordinators. Every refusal reads "ID or password not accepted". Passwords are 8 to 256 characters of any kind (counted and compared in Unicode NFC, so composed and decomposed accents match), stored as argon2id hashes, never logged. The consent page trims spaces around the ID, never the password. 10 failures in 15 minutes for one (ID, client address) pair block that pair for 15 minutes (429 with a retry hint), so a stranger guessing an ID locks only their own address; the global sign-in limit that any 10 failures could trip is gone. A signed-in admin changes its own password from the account menu, which ends its other dashboard sessions and password-based OAuth grants.
- **Identities tab** (admins): every identity with its role, label, source, state, password (set or not, and when), whether it is online and its open tickets. Actions: new identity (the token is shown once), rotate token, set or reset password, reset session, revoke (confirmed by typing the ID). The `--coordinator` actor cannot be revoked or rotated, and the last admin cannot be revoked, as in the CLI. Every action is an event (`identity_issued`, `identity_rotated`, `identity_revoked`, `password_set`, `password_changed`) naming the acting admin, never a secret.
- **CLI.** `set-password <id> [--stdin]` sets or resets an admin's or a coordinator's password (also the `--coordinator` actor's): twice from the terminal without echo, or the first line of stdin. `add-admin` and `add-coordinator` take `--password` for an initial one. Workers never have a password. A coordinator's password is set by the admin (here or on the Identities tab) and handed to that person.
- **Workers no longer use the consent page.** A worker connects with its token through its adapter (or a static `Authorization: Bearer` header on `/mcp`); the consent page refuses workers and admins.
- **Rotate keeps password sign-ins.** `rotate` (CLI or tab) ends what the old token opened (static bearer, token-based OAuth grants, the pin) but keeps the identity's password dashboard sessions and password-based OAuth grants. A password change or reset ends exactly those; `revoke` ends everything and clears the password.
- **Dashboard sessions end at deploy.** Migration 21 deletes every dashboard session. Run `set-password` for the admin before the new broker starts, or nobody can sign in to the dashboard ([runbook](docs/deploy/2026-12-22-passwords-identities.md)). Connector grants made by pasting a token before this release keep working until that token is rotated.
- **Client address behind `serve --socket`.** On the Unix socket the client is the proxy's `CF-Connecting-IP` when it is an IP address, else the right-most valid `X-Forwarded-For` entry that is not a `--trusted-proxy` (malformed entries are skipped). The public writes' per-address rate and the password failure limit use it. The proxy must set or strip `CF-Connecting-IP`. A request with no resolvable address has no password failure limit, only the global in-flight cap (8 public writes at once); the broker logs this once per page.

Wire compatibility: `/v1/*`, the static bearer on `/mcp`, worker, CI and app tokens are unchanged. `channel.py` and the adapters did not change: no watcher reconnect and no adapter restart are needed.

## 0.21.1 (branch hygiene)

- **Branch hygiene (owner rule, 21/12).** Worker guidance (`/mcp`, `channel.py` and the Claude, Codex and Gemini/agy adapters) now says: at the start of each ticket run `git fetch --prune` and delete local branches whose upstream is gone, with their worktrees; a merge or integration ticket ends, after the merge is pushed, by deleting each merged wip branch on the remote and locally and removing its worktree. Never delete `main`, `master`, `production` or `runtime`, a branch or worktree with unmerged or unpushed commits, `~/ctc-runtime`, or any path a service uses; when unsure, list it in the report. Coordinator guidance (`/mcp` and `channel.py`) says every merge or integration ticket must end with that deletion (stated in its body), and a branch merged but not deleted goes into the next integration ticket.

Reconnect the watcher once with `/mcp` after the update. Restart the worker units so the adapters take the new guidance.

## 0.21.0 (multi-coordinator wave 1)

The broker serves several coordinators and an admin ([Several coordinators and the admin](docs/guide/identities.md#roles)); migration 20 adds the `identities` table, `tickets.owner` and `ticket_leases.repo`.
- **`channel.py`:** `assign_task` takes an optional `repo` (`o/n` or its git URL), and the coordinator instructions ask for it whenever `paths` are given: leases hold per repository. `set_worker_model` is gone from the coordinator's tools (admin only); per ticket use `tier`, `model` and `effort`. Texts say "the coordinator that owns this ticket" where they said "master".
- **Broker:** every coordinator sees and controls only its own tickets (another owner's ticket answers 404); results, questions and notes go to the ticket's owner; the remote `/mcp` gives coordinators an `inbox` tool; the dashboard signs in with an admin token only.
- **Adapters:** the Claude, Codex and Gemini/agy workers take chat from any coordinator, and the steer names the sender.
- **Wire change:** an unknown `continue_of` now answers 404 instead of 400, so another owner's ticket cannot be told apart from a missing one.

Reconnect the watcher once with `/mcp` after the update (the `repo` field). Restart the worker units so they take chat from every coordinator.

## 0.20.0 (cs-m0: ticket files and app credentials)

- **Ticket files.** A ticket can carry input files to the agent and return output files to its creator. Files are stored once on the broker's disk by SHA-256 (`serve --files-dir PATH`, default `ticket-files` next to the `--database-url-file`) and indexed in PostgreSQL (migration 19: `tickets.creator`, table `ticket_files`). Types come from the magic bytes, never the name: PNG, JPEG, WebP or JSON (else 415); names `^[A-Za-z0-9._-]{1,120}$` without a leading dot (else 400); 15 MB per file, at most 24 files and 120 MB per ticket and direction (else 413). A creator stages a file with `POST /api/files?name=NAME` (raw body; unbound uploads expire after 24 h) and binds up to 8 staged IDs with `files` on `assign_task` (`/mcp`, Code Mode, `channel.py`) or `POST /api/tickets`. Downloads: `GET /api/tickets/<id>/files[/<file>]` (with the stored type and `nosniff`). Workers use `GET /v1/tickets/<id>/files?direction=in`, `GET /v1/tickets/<id>/files/<file>` and `POST /v1/tickets/<id>/files?name=NAME` (running tickets only; the same name replaces the earlier copy). Each upload streams a `ticket_file` event on `/api/stream` at once, before the ticket finishes. A ticket created without `files` behaves as before.
- **Adapter file sync.** The Claude, Codex and Gemini/agy adapters (outside the agent's sandbox) write a ticket's inputs to `.ticket-files/<ticket>/in` in the worker's checkout, tell the agent to write outputs to `.ticket-files/<ticket>/out` when the ticket has inputs or a line `FILES: out`, upload each output once it is unchanged on two polls, and remove the directory when the ticket ends. Codex's `~/.codex/generated_images` and agy's `~/.gemini/antigravity-cli/brain` copies made during the ticket are removed too. Transfers retry up to 3 times on a network error, timeout, 5xx, 408 or 429. At the end the adapter waits up to 60 s for the outputs to settle and upload; if any output cannot be uploaded (rejected type or size, or retries exhausted) the ticket is reported failed with `Could not upload ticket outputs: NAME (reason), ... Files retained in .ticket-files/<ticket>.`, and the directory and tool copies are kept. Against a broker without the files endpoint (HTTP 404) a ticket runs with its original prompt, unless it carries files or `FILES: out`: then it fails with `Could not list ticket inputs: ...`.
- **App credentials.** `ticket-broker-ts add-app NAME --keys KEYS --workers a,b` prints an `app_...` Bearer token once (`<keys>/NAME.token` and `NAME.app.json`, mode 600; loaded at broker start). An app may only use `POST /api/files`, `POST /api/tickets`, `GET /api/tickets?goal=`, `GET /api/tickets/<id>[/files[/<file>]]`, `POST /api/tickets/<id>/cancel`, `GET /api/goals`, `GET /api/app/workers` and `GET /api/stream`, all on the broker's main listener. It assigns only to its listed workers, ticket IDs and goals start with `NAME-`, and it sees only its own tickets, files, goals and events: anything else is 404. Its tickets queue like any other ticket, are acknowledged when they finish and never notify or wake the coordinator (no result event, no Telegram notice). The dashboard shows ticket files and groups an app's goals.

Reconnect the watcher once with `/mcp` after the update (the `files` field). Ticket files and apps take effect when the broker restarts; adapter file sync when the worker units restart.

## 0.19.1 (td-hard)

- **search_tickets for workers searches finished tickets only** (done, failed, cancelled), any worker's; the coordinator still searches every ticket. Query and limit are checked before the broker call (2..200 code points, no NUL; limit 1..10), and a broker refusal comes back as `search_tickets refused (<status>): ...`.
- **Search timeout and batch cap.** The search query runs with a statement timeout of at most 1.5 s (a shorter existing timeout is kept), scoped to that query alone: on the pool in a transaction of its own, inside a Code Mode batch set locally and set back right after, so Code Mode keeps time within its 2 s batch budget. A timed-out search fails with "search_tickets took over 1.5 s; use a longer, more specific query". One Code Mode batch makes at most 3 `search_tickets` calls: a 4th is refused with a catchable 400 ("At most 3 search_tickets calls per Code Mode batch"); the rest of the batch runs, and the batch fails only when the script does not catch it.
- **Claude worker per-call token rows.** Claude Code's stream-json prints its assistant lines with `stop_reason: null`, so 0.19.0 sent almost nothing per message and the Usage tab's average context per call stayed empty for Claude workers. The worker now sends one token row per API call (the lines of one message id merged), and the rest still comes from the session's `modelUsage` remainder, so totals are unchanged. "Avg context per call" fills in for Claude sessions that start after the deploy; older sessions keep their remainder-only rows.
- **Compaction overrides dropped.** Besides `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, the Claude worker now also drops `DISABLE_AUTO_COMPACT`, `DISABLE_COMPACT` and `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` from the session environment in `--no-sandbox` mode, since each would turn compaction off or move it (the sandbox's allow-listed environment never passed them).

Reconnect the watcher once with `/mcp` after the update. The search changes take effect when the broker restarts; per-call rows and the dropped variables when the Claude worker units restart.

## 0.19.0 (token-diet)

Workers re-read their whole context on every API call, so sessions are kept shorter:
- **Compact window.** Claude ticket sessions compact at 150000 tokens: the worker writes `autoCompactWindow` into its own `settings.json` (`TICKET_CLAUDE_AUTOCOMPACT_WINDOW`, 100000..1000000) and drops `CLAUDE_CODE_AUTO_COMPACT_WINDOW` from the session environment, since it would override the setting. Codex threads get `model_auto_compact_token_limit` (`TICKET_CODEX_AUTOCOMPACT`, same default and range) in their thread config. agy/Gemini sessions are unchanged. See [Context size](docs/guide/workers.md#context-size).
- **EXPLORE preamble.** Claude, Codex and agy workers get the same exploration rule (`EXPLORE_POLICY` in `ts/worker-policy.ts`): read `CODEMAP.md` first when the repo has one, search earlier tickets before exploring, cap command output, and hand broad searches to a cheap subagent that returns conclusions only. `CODEMAP.md` is the repository's code map.
- **search_tickets** `{query, limit?}` (coordinator: `/mcp`, Code Mode and `channel.py`; workers: through their ask relay or bridge, a Codex dynamic tool) finds earlier tickets by a case-insensitive substring of their id, body or result and returns up to `limit` (1..10, default 10) hits, newest first, each with a snippet of at most 200 characters. Workers search every ticket, not only their own (0.19.1: finished tickets only).
- **Usage context metrics.** The dashboard's Usage tab adds a "Context per call & per ticket" card per actor: API calls, average context per call (input + cache read + cache write) and input tokens per ticket.
- **tools/tok.py** audits Claude worker session transcripts: input by kind (base prompt, exploration, tests, ...), peak context and the share of input held by sessions above 150000 tokens, over a date window (see [tools/README.md](tools/README.md)).

Reconnect the watcher once with `/mcp` after the update. Workers pick up the new preamble and compact settings only after their units restart.

## 0.18.0

`assign_task` takes an optional `goal` (1 to 64 of A-Z, a-z, 0-9, '.', '_', '-', for example `g28`) and `size` (S, M or L, the expected size for estimates, independent of tier); `get_task` and `list_tasks` show them. The dashboard's Tickets tab shows a strip per goal (done/total, time left and 'done around HH:MM', tickets added after the goal started), a progress bar and time left on each running ticket (overtime past its p80), an estimate on queued and blocked tickets, and a goal filter. Estimates come from the last 14 days of done tickets per size and worker kind. Tickets without a goal still group by an ID like `g28-1`; old clients that send neither field keep working.

## 0.17.0

Tiers and per-ticket models now cover agy (Antigravity) workers: the tier mapping has an agy row (S gemini-4-neon medium, M high, L xhigh), `assign_task` takes an explicit agy model and effort from the allow-list (gemini-4-neon, gemini-4-carbon, gemini-4-hydrogen, claude-opus-5-5, claude-sonnet-5-5; xhigh only for gemini-4-*), and `set_worker_model` allows gemini-4-neon medium or high and claude-sonnet-5-5 high on an agy worker.

## 0.17.1

The worker files policy now allows read and write of the worker's own Claude auto-memory under its CLAUDE_CONFIG_DIR; the ticket and the coordinator's guidance always win over memory, memory never holds secrets, and token files, other actors' directories, ~/.claude and the rest of ~/.ticket-channel stay forbidden.

## 0.16.0

The coordinator can plan a whole goal in one `execute`: `assign_task` takes `depends_on` (a ticket stays blocked until its dependencies are done; a failed or cancelled one cancels its dependents). The new `ci_status` tool reads the CI result of a wip branch. Workers wait for their background tasks before the final report.

## 0.15.0

Worker and coordinator guidance now follows owner rules R12–R14.

## 0.14.2

The coordinator can use `message_ticket` to send scope changes or time warnings to the worker on a running ticket. The operator sees a note in the dashboard.

## 0.14.1

The worker instructions of `/mcp` and `channel.py` add the file-access rule (`FILES_POLICY`: never read `~/.codex` except installed skill and plugin content, never `~/.claude` or `~/.ticket-channel`; a skill never widens a ticket), and the broker's `/mcp` `set_session` schema lists its optional `if_unset` (write only when no session is recorded yet). Reconnect the watcher once with `/mcp` after the update.

## 0.14.0

Ticket continuation (Goal 15): `assign_task` takes `continue_of` (see [Continue a ticket](docs/guide/coordinators.md#continue-a-ticket)), the coordinator guidance says to send a review-fix or integration-fix round to the same worker with `continue_of`, and the worker instructions of `/mcp` and `channel.py` ask for an adversarial self-review of a code change before reporting done (owner rule R2; the headless adapters get the same rule separately). Reconnect the watcher once with `/mcp` after the update.

## 0.13.0

Code Mode refusals are catchable: in `execute`, a call the broker refuses (4xx) throws an Error with `status` and `message` that the script may catch, and only that call is undone; an uncaught error still rolls back the batch (the `execute` description says so, see [Code Mode](docs/guide/coordinators.md#code-mode)). Released with the broker's read pin (a pure read from a session the broker has not cached answers while the write queue is full) and text-only `ask_master` relay results (a worker's agent now reads master's answer text, not only a question id).

## 0.12.0

Model tiers on `assign_task` (`tier`, plus an optional `model` and `effort`); `set_worker_model` for the coordinator (admin only since 0.21.0); worker questions (`ask_master`) pushed to the coordinator, answered with `answer_question`; and the channel escaping fix: every value a notification takes from an event is quoted with `<`, `>` and `&` written as JSON escapes, so no text can close Claude Code's `<channel>` wrapper.
