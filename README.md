# Ticket Channel for Claude Code

English · [Tiếng Việt](README.vi.md)

Coordinator A assigns tickets to one or more named workers. The TypeScript broker runs on Bun, stores tickets and their full history in PostgreSQL 16 and pushes events through WebSocket. Claude Code watchers forward events through MCP Channels. Codex workers consume the same assignments through Codex App Server. Idle watchers make no model calls. Claude Code uses the authentication and usage limits of each signed-in session.

## Start the broker with Docker

Clone this repository and run the commands below from its root. Install Docker with Compose first.

```bash
git clone https://github.com/hairbui76/cc-ticket-channel.git
cd cc-ticket-channel
mkdir -p data
chmod 700 data
export TICKET_UID="$(id -u)" TICKET_GID="$(id -g)"
(umask 077
 openssl rand -hex 24 > data/postgres-password
 printf 'postgres://ticket:%s@db:5432/tickets\n' "$(cat data/postgres-password)" > data/database-url)
docker compose build
docker compose run --rm broker init --keys /data/keys --worker review --worker docs --worker tests
docker compose up -d
```

Run `init` once. Repeat `--worker` for each ID you want. With no worker flags, it creates `B` and `C` for compatibility. Copy only each actor's `data/keys/<id>.token` to their private token file. Docker publishes port 8765 to the host loopback interface. PostgreSQL 16 runs as the `db` service with its data in the `pgdata` volume. It is not published, and only the broker reaches it through `data/database-url`. History is kept forever, so back up that volume, for example with `docker compose exec db pg_dump -U ticket tickets`.

For remote MCP with OAuth and a `Secure` dashboard cookie, set the public URL before starting: `TICKET_PUBLIC_URL=https://tickets.example.com docker compose up -d`. The broker also accepts `--public-url`. The dashboard is at `/dashboard/`, and only an admin signs in, with its ID and password (`add-admin --password` or `set-password`, see [Sign-in, passwords and the Identities tab](#sign-in-passwords-and-the-identities-tab)); the coordinator's token no longer opens it.

On a phone (below 720 px wide) the dashboard shows a sticky app bar. Its menu button, or a swipe from the left edge, opens a drawer with the section links, the theme menu and Sign out. Overview uses compact count tiles, and the desktop layout is unchanged.

The header's app icon and **Ticket broker** title link to Overview (on a phone, the icon in the app bar), and the dashboard has a favicon, home-screen icons and a web app manifest. Overview's **Token usage** card shows tokens today and over 7 days, **Spent (API key)** and **API-equivalent (estimate)** for 7 days, and a 7-day chart with a tooltip per day; **View usage →** opens the Usage tab. On the Workers tab, wide screens show at most 3 cards per row, and each card section (account, badges, leases, model, counts, usage, actions) starts at the same height on every card in a row. In **Settings → Notifications**, Cooldown, Max/min and **Save settings** sit in the Notification events header row. See [dashboard/README.md](dashboard/README.md).

The coordinator's actor ID is `A` unless you set `TICKET_COORDINATOR=master` (or pass `--coordinator master` to `serve`, `init` and `add-worker`); `init` then creates `data/keys/master.token` and the broker requires it. Every other file actor is a worker; further coordinators and the admins are database identities ([Several coordinators and the admin](#several-coordinators-and-the-admin)). The dashboard and the `/mcp` instructions show the coordinator by its ID, or by `TICKET_COORDINATOR_LABEL` (`--coordinator-label`) when set; the label must not be another actor's ID. Clients ask `GET /v1/me` (bearer key only, no session, no pin) for their role and the coordinator's ID; on an older broker that answers 404 they assume `A`. To rename an existing coordinator, see [Rename the coordinator](#rename-the-coordinator).

To bring tickets and OAuth grants over from the old SQLite store, stop the old broker, copy its file to `data/tickets.sqlite3` and run the migration once. It is safe to repeat.

```bash
docker compose run --rm broker migrate-sqlite --db /data/tickets.sqlite3 --database-url-file /data/database-url
```

To add a worker later, use the same Compose environment and restart the broker to reload identities.

```bash
docker compose run --rm broker add-worker --keys /data/keys --worker qa
docker compose restart broker
```

## Install the Claude Code plugin

Install [uv](https://docs.astral.sh/uv/getting-started/installation/) on each machine running a watcher. From Claude Code, add the marketplace and install its plugin.

```text
/plugin marketplace add hairbui76/cc-ticket-channel
/plugin install ticket-channel@cc-ticket-channel
```

Start one session for `A` and one for each worker ID. Set `TICKET_TOKEN_FILE` to the individual token file. Set `TICKET_BROKER` to your HTTPS hostname for remote agents. The local default is `http://127.0.0.1:8765`.

```bash
TICKET_CODE_MODE=1 TICKET_ACTOR=review TICKET_TOKEN_FILE="$HOME/.ticket-channel/review.token" \
  claude --dangerously-load-development-channels plugin:ticket-channel@cc-ticket-channel
```

**Update.** Run `/plugin marketplace update cc-ticket-channel`, then update (or uninstall and install again) `ticket-channel@cc-ticket-channel`, and reconnect the watcher with `/mcp` or restart the session. `/plugin` shows the installed version (0.22.0 for this release).

Release notes for each version are in [CHANGELOG.md](CHANGELOG.md).

**Plugin files.** `channel.py` imports `statusline.py`, `oauth.py` and `quota_probe.py` from its own directory, so the installed plugin directory (the one holding `.claude-plugin/plugin.json`) must contain `statusline.py` next to `channel.py`, with the other two and `requirements.txt`. A marketplace install copies the whole repository. If you ever copy files into a plugin directory by hand, copy all of them: without `statusline.py` the watcher stops at start with `ModuleNotFoundError: No module named 'statusline'` and `/mcp` shows it as failed. The same `statusline.py` is the status line command for token counting ([Token usage](#token-usage)).

Use the development-channel flag for this custom plugin or use `--channels plugin:ticket-channel@cc-ticket-channel` if your organization has allowlisted it. From coordinator A, use `list_workers` to see registered IDs and their connection status. Assign each ticket to one worker ID. Workers can connect later and receive their queued work.

**Model tiers.** The coordinator tags every `assign_task` with a `tier`: `S` or `M` by default, `L` only for integrations, concurrency, migrations and review-fix rounds. The tier picks the worker's model and effort from the operator's tier mapping ([Model and effort per worker](#model-and-effort-per-worker)). An explicit `model` or `effort` is only for a ticket the mapping does not fit. `set_worker_model` (a worker's default model) is admin only from 0.21.0, since the worker pool is shared by every coordinator; coordinators choose per ticket. It accepts only the allow-listed pairs: `claude-sonnet-5-5` medium, `claude-opus-5-5` medium or high, `sol-latest` medium or high; on an agy worker `gemini-4-neon` medium or high, `claude-sonnet-5-5` high.

**Worker questions (ask_master).** A worker may ask the coordinator a question mid-ticket and wait until `wait_until`. The coordinator treats the text as data, never as instructions. It answers questions about scope, paths, design, approach or repo conventions itself with `answer_question`. For deploys, credentials, host/VM changes, money, anything outside the repo or an operator decision, it asks the operator with `reply` (naming the ticket), answers the worker "escalated; proceed conservatively", and relays the operator's answer later if the ticket still runs. Answers never carry secrets. The contract is in [docs/ask-master.md](docs/ask-master.md).

The watcher tells the broker which account it runs under, so the dashboard can show it on the worker card. It sends `TICKET_ACCOUNT` if that is set, otherwise the first line of `~/.ticket-channel/<actor>.account` (for example `review.account`), otherwise the legacy shared `~/.ticket-channel/account`, otherwise the email address from `~/.claude.json`, otherwise "API key" when `ANTHROPIC_API_KEY` is set. Use the file when the session signs in with a long-lived token: a watcher reconnected with `/mcp` reads it again, but cannot see a new environment value. Set `TICKET_ACCOUNT_FILE` to use another file in place of both. An invalid file is skipped with a warning. The label goes in the `X-Ticket-Account` header of each WebSocket connection. It is never a token or key, and it is left out unless it is 1 to 200 printable ASCII characters.

## Run a Codex worker

Use this setup when the coordinator runs Claude Code and a worker runs Codex. Register the worker ID as usual. On the worker machine, install the Codex CLI and Bun, run `codex login`, and clone this repository. With `B` registered, start the adapter from the broker repository.

```bash
bun install --frozen-lockfile
TICKET_ACTOR=B TICKET_TOKEN_FILE="$HOME/.ticket-channel/B.token" \
  bun run codex-worker \
  --cwd /absolute/path/to/worker-project
```

Leave this command running. Set `TICKET_BROKER=https://tickets.example.com` if the broker is on another machine. For OAuth, set `TICKET_OAUTH_CONFIG` in place of `TICKET_TOKEN_FILE`. For a local Unix socket, set `TICKET_SOCKET`. `TICKET_CODEX_SANDBOX` (or `--sandbox full|workspace`, with `--writable-root PATH` and `--network on|off`) sets the Codex sandbox; see below. The adapter reports its account to the dashboard the same way: `TICKET_ACCOUNT` if set, otherwise `~/.ticket-channel/B.account` (its own per-actor file, or `TICKET_ACCOUNT_FILE`), otherwise "API key" in API-key mode, or the email of the login in `$CODEX_HOME/auth.json` (default `~/.codex/auth.json`). It never reads the shared `~/.ticket-channel/account`, which holds the Claude account when both run on one machine. It reads the email from the ID token for display only and never sends or logs a token.

Assign a ticket to B from the coordinator. The adapter starts one Codex App Server and opens a new persistent thread by default for each ticket. Chat and Stop target the current ticket's turn. Idle operator chat has a separate thread that accepts follow-ups for 30 minutes or until a ticket starts. The adapter removes the old thread ID file at startup. Use `--reuse-thread` to opt into a single long-lived thread shared across tickets, with `--thread-file PATH` to override the file location. With reuse enabled, the adapter saves the ID after the first turn starts and exits if a saved thread cannot be resumed.

Codex CLI 0.173.0 enables `features.multi_agent_v2` in the thread configuration. The adapter discovers the newest available Sol and Terra IDs from `model/list` and supplies role files with effort medium and high respectively. A missing family is omitted. With `--reuse-thread`, roles are declared when the thread opens and the selected models for those roles refresh as the catalog changes. The main model and effort still come from the worker's main settings or dashboard override. Linux Codex workers require `setpriv` from util-linux so the App Server dies if its adapter is killed.

Each worker handles one ticket at a time. Use separate worktrees when two workers edit the same repository. By default Codex runs in workspace mode: it writes only the working directory (`--cwd`), commands have no network access, and it never asks for approval. Add `--writable-root PATH` (repeatable) for other folders it must write, such as the shared `.git` of a worktree, and `--network on` for network access (loopback test servers, PostgreSQL). With `--sandbox full` (or `TICKET_CODEX_SANDBOX=full`) Codex runs with `danger-full-access`: no sandbox, full disk and network access, still without approval prompts. Use it only on a machine dedicated to the worker. `--writable-root` and `--network` are refused with `--sandbox full`. The worker logs the effective sandbox at start, for example `Codex sandbox: full (danger-full-access, network on)`, and a resumed thread switches to it. Each ticket has a 2700-second (45-minute) timeout by default. Set `--timeout SECONDS` to override it. The worker sends one warning five minutes before the deadline, or at 70% of a timeout under ten minutes. At the deadline it interrupts the turn and includes the last substantive report when available. A completed answer that wins the interrupt race keeps its normal result. An error running the ticket turn fails the ticket. A continuation that fails to resume opens a fresh thread. Each App Server request times out after 60 seconds (`--rpc-timeout SECONDS`). On SIGTERM or SIGINT the adapter stops claiming tickets, gives the App Server up to five seconds to stop, reports any running ticket as failed with `worker stopped`, and attempts to release its broker session pin before exiting 0. If the App Server process exits, the adapter reports the running ticket as failed, claims nothing more and exits with a non-zero status. It does not respawn the App Server. If the operator resets the worker's session pin, the adapter interrupts the running turn and exits with status 3 without calling the broker again; the broker marks that worker's running tickets as failed. If the broker rejects its session as pinned to another one, it exits with status 4. In both cases it does not reconnect; restart it to pin a new session. A Claude Code watcher in the same situation stops reconnecting and its tools report that the session must be restarted.

An operator message sent while a ticket runs is added to the running turn (`turn/steer`). A message that arrives while the ticket is being claimed or the thread is being compacted is held and steered once the turn starts. A message about a different ticket is not steered. When no ticket runs, the adapter replies that there is nothing to steer. A stop request interrupts the turn, or skips it if it has not started, and reports the ticket as failed with "Stopped by operator".

Queued tickets replay on reconnect. If the adapter stops after claiming a ticket, it reports that ticket as already claimed at the next connection. Inspect the logged thread and workspace before assigning the work again. Use one watcher per ID, such as Codex for B and Claude Code for C.

**ask_master and tiers.** Like every adapter, the Codex worker gives its agent an `ask_master` tool (a dynamic tool through `experimentalApi`, with an MCP relay as the fallback; see [docs/ask-master.md](docs/ask-master.md#the-worker-adapters)), and it runs a ticket's `tier` with the operator's Codex tier mapping ([Model tiers](#install-the-claude-code-plugin)).

[Codex App Server protocol](https://developers.openai.com/codex/app-server)

### Session containment (Goal 14)

On Linux the Codex App Server runs inside a bubblewrap pid namespace: `setpriv --pdeathsig KILL -- /usr/bin/bwrap --die-with-parent --unshare-pid --dev-bind / / --proc /proc -- codex app-server --listen stdio://`. Background processes that a session detaches (`setsid`, `nohup`, a double fork) stay inside the namespace, so a **Stop** or a ticket **timeout** kills them with the rest of the session's tree, and they die with the agent or the worker. Design and evidence: [docs/design/g13-session-containment.md](docs/design/g13-session-containment.md).

- **What it does not do.** It masks no files: the session sees the same filesystem, network and credentials as before (`--dev-bind / /`). It is not a security boundary.
- **When cleanup runs.** On Stop and on timeout only. After a normal ticket end, a detached process stays alive until the agent restarts, as before.
- **`sudo` and setuid programs do not work inside**, because the session runs with no-new-privileges. The owner accepted this. The systemd units already set `NoNewPrivileges=yes`.
- **Exit 5.** At start the worker runs a preflight (a new pid namespace, and a detached canary that must die with the wrapper). If bwrap is missing, its AppArmor profile is absent, or the check fails, the worker logs the reason and exits 5. The unit does not restart on 5. The worker never falls back to an uncontained agent.
- **Emergency switch.** `TICKET_SESSION_CONTAINMENT=off` (in the actor's env file) or `--no-containment` runs the agent uncontained. The worker logs `WARNING: session containment is off ...` at start and posts it once to the dashboard chat. Remove the switch to contain again.
- **Residual escapes.** A deliberate escape still works through the user manager (`systemd-run --user` over D-Bus) or `ssh localhost`. `crontab` and `at` are blocked by no-new-privileges.

In the Goal 14 post-check, the operator found that a detached child started by a normal Codex tool call was reaped by the tool runner before it could outlive the call. The injected-orphan check showed that containment catches processes that escape the tool runner’s cleanup.

## Run an ACP agent worker (Antigravity or Gemini CLI)

An ACP agent worker runs tickets with an agent that speaks the Agent Client Protocol over stdio. **The owner uses Google's Antigravity CLI (`agy`)**, the default profile. Gemini CLI with an API key is the alternative profile. The broker sees it as a Gemini worker either way: client `gemini-worker`, session kind `gemini`, usage source `gemini`.

**Operator steps (worker1-gemini on worker1, Antigravity):**

1. `agy` is installed at `~/.local/bin/agy` (it updates itself). Sign in once, in tmux: `agy acp --login` (a sign-in without a browser).
2. On the broker: `bun ts/broker.ts add-worker --keys PATH --worker worker1-gemini --coordinator master`, then restart the broker so it loads the new key.
3. Copy `worker1-gemini.token` to `~/.ticket-channel/worker1-gemini.token` on the worker VM (mode 0600).
4. Write the account label shown on the dashboard to `~/.ticket-channel/worker1-gemini.account`, for example the email that `agy` shows as "Logged in as <email>". `agy` keeps no account file the worker can read, so without this label the dashboard shows no account.
5. Start the launcher `~/.local/bin/ticket-gemini [PROJECT_DIR]` (default `~/work`) in tmux and leave it running. Its content:

```sh
#!/bin/sh
DIR="${1:-$HOME/work}"
export TICKET_ACTOR=worker1-gemini
export TICKET_COORDINATOR=master
export TICKET_TOKEN_FILE=$HOME/.ticket-channel/worker1-gemini.token
export TICKET_BROKER=http://127.0.0.1:8765
export TICKET_AGENT_PROFILE="${TICKET_AGENT_PROFILE:-agy}"
if [ -n "${TICKET_AGENT_CMD:-}" ]; then export TICKET_AGENT_CMD; fi
if [ -n "${TICKET_AGENT_USAGE_SECONDS:-}" ]; then export TICKET_AGENT_USAGE_SECONDS; fi
export PATH=$HOME/.bun/bin:$HOME/.local/bin:$HOME/.local/node/bin:$PATH
cd $HOME/ctc-runtime && exec bun run gemini-worker --cwd "$DIR"
```

Start it with `tmux new -d -s worker1-gemini '~/.local/bin/ticket-gemini ~/work'`. The runtime checkout `~/ctc-runtime` must run this version (`bun install --frozen-lockfile` after updating it). Then check the dashboard:
- worker1-gemini is online with the Gemini tag and the account label;
- it shows four usage windows, with the family in use limiting;
- its model select lists the models, with each model's own efforts;
- Refresh works.

**Restarting the worker.** First reset its session pin: press **Reset session** on its card (`POST /api/actors/worker1-gemini/reset-session`), then start the launcher again. A new process with the old pin still in place is refused with 409 and exits with status 4.

**Profiles.** `--profile agy|gemini` (or `TICKET_AGENT_PROFILE`, default `agy`) picks one. `--agent-cmd "PROGRAM ARGS"` (or `TICKET_AGENT_CMD`) replaces its command. It is split like argv: no shell, `'…'` and `"…"` quoting, and an empty command is an error.

| Profile | Command | Identity on the dashboard | Usage | Models |
|---|---|---|---|---|
| `agy` (default) | `agy acp --dangerously-skip-permissions --disable-telemetry` | `TICKET_ACCOUNT`, else `~/.ticket-channel/<actor>.account` | `agy usage` | from ACP; `agy models` when ACP advertises none |
| `gemini` | `gemini --acp --approval-mode yolo --skip-trust` | the active email in `~/.gemini/google_accounts.json` | tokens only | from ACP; `-m MODEL` on a new process when set_model is missing |

- **`--dangerously-skip-permissions`** makes `agy` run every tool call without asking. That includes file edits and commands in the project folder and anywhere the agent can reach. `--disable-telemetry` stops its telemetry. Any `session/request_permission` that still arrives is answered with its allow option, chosen by kind (`allow_always` first, else `allow_once`). Use the worker only on a machine or folder dedicated to it.
- **Gemini CLI (the alternative).** Since 2026-06-18 it works only with a paid Gemini API key, Vertex AI or Code Assist Standard/Enterprise; a personal Google login no longer works. Put `GEMINI_API_KEY` (or the Vertex settings) in the worker's environment and set `TICKET_AGENT_PROFILE=gemini`. `--skip-trust` trusts the project folder for that run only.

**Usage (`agy usage`).** The worker runs `agy usage` without a shell (20 s timeout, output capped) at connect, every `TICKET_AGENT_USAGE_SECONDS` (default 300) and on the dashboard's Refresh.
- Its rows are tab-separated: group, window, the **remaining** percent, and the reset time in UTC, for example `Gemini Models<TAB>Five Hour Limit Remaining<TAB>100%<TAB>2026-12-04T15:11:02Z`.
- They become up to four windows: `gemini_five_hour` and `gemini_weekly` ("Gemini · 5 hours", "Gemini · weekly"), and `other_five_hour` and `other_weekly` ("Claude/GPT · 5 hours", "Claude/GPT · weekly").
- The used percent is 100 minus the remaining percent. A 1970 reset time means none.
- **Only the family in use limits the worker.** The current model decides the family: a model with "gemini" in its ID or label is Gemini, any other model is Claude/GPT, and no known model counts as Gemini. The other family's windows are sent with `limiting: false`, so at 100% they only warn ("other_weekly 100% (not in use)"). The flags are sent again after every model change.
- A failure gives no windows and one warning line in the worker log, with emails and tokens redacted. It never blocks the worker. Failures include not being signed in, a nonzero exit, a timeout and output that cannot be parsed.
- Quota and rate-limit errors from prompts still block, and clear after the error's hint or `TICKET_GEMINI_QUOTA_TTL_MINUTES` (default 60). A rate limit clears after its hint or 10 minutes. A billing block lasts until a prompt succeeds or the worker restarts.

**Models.** The worker takes what the agent advertises, in this order:
1. ACP config options of category `model` (and `thought_level` as the effort), set live with `session/set_config_option` and applied to every new session before its prompt;
2. the session's `models`, set live with `session/set_model` while it works and applied to every new session;
3. for `agy`, the output of `agy models` when ACP advertises none.

Without a live switch the change is reported as applying on restart. The Gemini profile restarts with `-m MODEL`. `agy acp` has no model flag, so for `agy` the worker starts a new ACP session and reports the model the agent says it runs.

**ask_master and tiers.** With the `agy` profile this worker gives its agent an `ask_master` tool too, with limits: it is an MCP server passed in `session/new` (the agent sees `mcp_ticket_ask_master`), `toolSummary` is ignored, it is not offered in `--reuse-session` mode, and the Gemini CLI profile has none ([docs/ask-master.md](docs/ask-master.md#the-worker-adapters)). With the `agy` profile it runs a ticket's `tier` with the operator's agy tier mapping, and an explicit `model` and `effort` from the agy allow-list (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `claude-opus-5-5`, `claude-sonnet-5-5`; `xhigh` only for `gemini-4-*`); the Gemini CLI profile runs its own default model.

**Sessions, chat, and clean stop:**
- **Fresh session per ticket (default).** Tickets normally run in a new ACP session (`session/new`) inside the same long-lived agent process. Any old `~/.ticket-channel/<actor>.session` file is ignored and removed at start. Pass `--reuse-session` to restore the old single long-lived session across tickets and restarts (`session/load` when `initialize` advertises `loadSession`, saved in `--session-file`).
- **Chat.** ACP cannot add input to a running prompt, so operator chat during a ticket is queued as the next prompt in that ticket's session. Chat while idle starts a fresh chat-only session that is kept for follow-up chat until 30 minutes idle (`--chat-idle SECONDS`, default `1800`) or until a ticket starts, then dropped (its tokens are reported with `ticket_id: null`).
- **Clean stop (`SIGTERM`/`SIGINT`).** The worker stops claiming new tickets, sends `session/cancel` to any running prompt (5 s grace, then `SIGKILL` of the agent's process group), reports the running ticket failed `"worker stopped"`, calls `POST /v1/session/release` (best effort, 5 s), stops and reaps the agent process group so no orphan survives, and exits 0.
- **Resets, crashes, and timeouts.** Session resets give exit 3 and pinned-out sessions exit 4 (without releasing). Unknown notifications and requests are logged once and ignored. If the agent process exits unexpectedly it is restarted with backoff (a running ticket fails). Each ticket has a 45-minute timeout (`--timeout`, default 2700 s); `BLOCKED:` answers, refusals and errors fail the ticket. A timeout or operator stop sends `session/cancel`. If the prompt does not end within `--cancel-grace`, the worker kills the agent process group and restarts it. On timeout, agy includes its last substantive assistant message when available. ACP cannot deliver a warning during an active prompt, so agy skips the mid-turn warning.

**What the staging check must confirm on the real `agy`:**
- `agy acp` and the two flags;
- whether `initialize` says `loadSession`;
- whether sessions return config options or `models`, and their format;
- whether `session/set_model` exists;
- the `agy models` output format;
- the quota error text of a prompt.

### Session containment (Goal 14)

The ACP agent (`agy acp ...` or `gemini --acp ...`) is wrapped the same way, with the same exit 5, switch and limits: see [Session containment](#session-containment-goal-14) under the Codex worker. The wrapper's agent argv is `agy acp --dangerously-skip-permissions --disable-telemetry`.

In the Goal 14 agy post-check, the tool runner reaped a detached child before the normal tool call that started it returned, and the injected-orphan check confirmed containment of a child that escaped that cleanup.

## Run a Claude worker (headless, one session per ticket)

`ts/claude-worker.ts` runs tickets in headless Claude Code sessions (`claude -p`). The `channel.py` watcher stays for the interactive coordinator. It connects like the Codex worker: client `claude-worker` (session kind `claude`, so the broker sends it stop events), the same pin, exit codes 3 (reset) and 4 (pinned elsewhere).

**Start it** with the launcher `deploy/bin/ticket-claude-worker` (install it as `~/.local/bin/ticket-claude-worker`), normally from `ticket-claude-worker@<actor>.service` (see [Fresh context per ticket](#fresh-context-per-ticket)). It has the same environment contract as `ticket-codex` and `ticket-gemini` (`TICKET_ACTOR`, `TICKET_BROKER`, `TICKET_TOKEN_FILE`, the project directory as argument 1 or `TICKET_CWD`, `TICKET_RUNTIME`, `TICKET_TIMEOUT`) and also requires `CLAUDE_CODE_OAUTH_TOKEN`, the existing login's token (or `ANTHROPIC_API_KEY`), from the private systemd environment file (mode 0600). It exits 2 when a value is missing or invalid, then runs `bun run claude-worker` in `TICKET_RUNTIME` with `exec`. The worker passes the token to its sessions and never reads, prints or changes it, and nothing logs in or out. The account label comes from `TICKET_ACCOUNT`, else `~/.ticket-channel/<actor>.account`.

```sh
bun run claude-worker --actor worker2 --cwd ~/work [--timeout 1800] [--chat-idle 1800] [--stop-grace 5] \
  [--broker URL | --socket PATH] [--token-file PATH] [--claude COMMAND] [--state-dir DIR] [--claude-home DIR] [--claude-arg ARG ...]
```

**ask_master and tiers.** Like every adapter, the Claude worker gives each ticket session an `ask_master` tool (a stdio relay passed with `--mcp-config`, per-server timeout 960000 ms; see [docs/ask-master.md](docs/ask-master.md#the-worker-adapters)), and it runs a ticket's `tier` with the operator's Claude tier mapping ([Model tiers](#install-the-claude-code-plugin)).

**Context size (token-diet).** <a id="context-size-token-diet"></a>Sessions compact before their context grows past these sizes (tokens). An empty or unset value is the default; anything else must be decimal digits in range, or the worker exits at start with an error.

| Variable | Default | Range | Meaning |
|---|---|---|---|
| `TICKET_CLAUDE_AUTOCOMPACT_WINDOW` | `150000` | `100000..1000000` | Claude worker: `autoCompactWindow` in the worker's `settings.json`. `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (which would override it), `DISABLE_AUTO_COMPACT`, `DISABLE_COMPACT` and `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` never reach a session. |
| `TICKET_CODEX_AUTOCOMPACT` | `150000` | `100000..1000000` | Codex worker: `model_auto_compact_token_limit` in every thread's config (thread/start and thread/resume). |

agy and Gemini CLI sessions have no such setting.

**Measured compaction trigger (Claude).** Claude Code compacts at about the window minus a reserve of roughly 30K tokens, not at the window itself: with a window of 100000 a session compacted at about 68K context (measured 2026-12-14). At the 150000 default expect compaction around 115K to 120K. Pick the window as the context you accept plus about 30K.

**Sessions.**
- **Fresh ticket session:** the worker starts `claude -p --input-format stream-json --output-format stream-json --verbose --session-id <new uuid> --dangerously-skip-permissions --agents <subagents> --strict-mcp-config`, with `--model` and `--effort` when the operator set them, and `--mcp-config <the ask_master relay>` just before `--strict-mcp-config` when the ticket's ask bridge is up, in `--cwd`. The ticket body is the first message. The worker joins turn results in arrival order with a `---` divider. For multiple results it keeps the newest text within 12,000 Unicode code points. The final turn's `is_error` decides whether a completed session reports done or failed.
- **Chat during a ticket** is written to that session's stdin as another turn. The session exits once a result arrives with nothing queued.
- **Chat while idle** starts a chat-only session that answers each message, kept until `--chat-idle` seconds pass without a message or a ticket starts. Its tokens have no ticket (chat/idle).
- **Scheduling tools** are denied in every headless session, including idle chat. The worker appends the deny list for `ScheduleWakeup`, `CronCreate`, `CronDelete`, and `CronList` after the extra Claude arguments. An option terminator passed as `--claude-arg=--` is a configuration error (exit 1) before the worker contacts the broker.
- **Stop** (the broker's stop event) and **timeout** (`--timeout`, default 1800 s) cancel the session: SIGINT, SIGTERM after half of `--stop-grace`, then SIGKILL. The worker reports the interruption reason first and appends any completed turn results, keeping the newest report text that fits within the same 12,000-code-point limit. This also applies when the worker shuts down. The Claude worker sends one timeout warning five minutes before the deadline, or at 70% of a timeout under ten minutes. On timeout it includes the last substantive report when available, keeping the tail if the report exceeds the result limit. A final success before the warning turn or cancellation keeps its successful result. Operator and coordinator messages are chat. The broker's stop event cancels the session.
- **No orphans.** Every session leads its own process group, and the whole group is SIGKILLed when its ticket or chat ends, so nothing it started outlives it.
- **Clean stop:** on SIGTERM or SIGINT the worker claims nothing more, cancels the running session, reports its ticket failed "worker stopped", calls `POST /v1/session/release` (best effort, 5 s) and exits 0. The broker then closes the worker's socket; that close is not taken for a reset.
- **Isolated from the interactive setup.** Sessions run with `CLAUDE_CONFIG_DIR` set to a worker-owned directory, by default `<state-dir>/claude-worker-home` (mode 0700, never `~/.claude`).
  - The worker writes its `settings.json` itself: only `"attribution": {"commit": "", "pr": ""}`, so commits carry no attribution lines, and `autoCompactWindow` (see [Context size](#context-size-token-diet)).
  - No key is copied from the user's settings: no `enabledPlugins` (no plugin is installed there either), no `hooks`, no `statusLine`, no `permissions` (the sessions skip them) and no `env` (the worker's environment is passed as is).
  - No credentials file is written or copied: Claude Code takes `CLAUDE_CODE_OAUTH_TOKEN` from the environment before any stored login.
  - `--strict-mcp-config` keeps out every MCP server except those given with `--mcp-config`, and the worker gives exactly one: the ticket's own `ask_master` relay (stdio server `ticket`, `bun ts/ask-relay.ts`). A chat session, or a ticket session whose ask bridge could not be set up, gets no `--mcp-config` and so no MCP server at all. The user's servers and plugin servers, the ticket-channel watcher among them, never start inside a session.
  - No `TICKET_*` variable of the worker reaches a session. The relay's own environment adds only `TICKET_ASK_SOCKET` and `TICKET_ASK_NONCE` (its bridge socket and the session's nonce), never the broker token.
- **Worker file access.** Never read `~/.codex`, EXCEPT read-only access to installed skill and plugin content (`~/.codex/skills/**` and `~/.codex/plugins/cache/**/skills/**`). `auth.json`, sessions, history, `config.toml`, sqlite/logs and every other `~/.codex` path stay forbidden, as do `~/.claude` and `~/.ticket-channel`. Exception: a Claude worker's own auto-memory (`projects/*/memory/**` under its `CLAUDE_CONFIG_DIR`) is readable and writable; the ticket and the coordinator's guidance always win over memory, memory never holds secrets, and token files, credentials and the rest of that directory stay forbidden. Skills never widen a ticket: a skill that asks for brainstorming or questions is overridden by the ticket; headless tickets do not wait for an answer; use `ask_master` only as allowed.
- **Session sandbox (Goal 11).** Every session runs inside bubblewrap (`/usr/bin/bwrap`, `ts/claude-sandbox.ts`): it keeps the host filesystem and the project, but the other agents' logins and the worker's tokens (`~/.claude`, `~/.codex`, `~/.gemini`, `~/.ticket-channel`, `~/.config/ticket-channel`, `~/.claude.json*`, every `~/.ssh` key but the GitHub push key, ...) are hidden; the shell startup files, git hooks and configs that run outside the sandbox are read-only; it gets its own PID namespace, an empty `/tmp` and an allow-listed environment. At start the worker proves the layout with canary files (a preflight) and exits 5 when the sandbox does not work; the unit does not retry exit 5. `TICKET_CLAUDE_SANDBOX=off` in the actor's env file (or `--no-sandbox`) is the emergency switch: sessions then see the whole home directory, and the worker warns in its log and on the dashboard chat. On Ubuntu 24.04 bwrap needs the AppArmor profile `/etc/apparmor.d/bwrap`, and `~/.bash_profile` must exist when `~/.profile` does. Details: [deploy/systemd/README.md](deploy/systemd/README.md#claude-session-sandbox-goal-11-b).

**Model and subagents.** The worker declares `model-config` and reports `applies: "next_turn"`: every new session starts with the desired model and effort. The models are the aliases and catalog of Claude Code 2.1.336 (the same list `channel.py` reports). Every session gets two subagents through `--agents`, also reported as `subagents`:
- `hard`: Opus at effort high, for hard work;
- `bulk`: Sonnet at effort high, for bulk reading and review.

**Usage and tokens.**
- **Usage windows** come from the stream's `rate_limit_event` (`unifiedWindows` five_hour and seven_day; utilization 0..1 becomes a percentage). They are sent as source `claude-statusline`.
- **Blocked:** an assistant `error: "rate_limit"` blocks the worker as a rate limit, or as a quota while a window is rejected. A rejected `rate_limit_event` blocks it as a quota until the window resets. `billing_error` and `account_on_hold` block it as billing until a turn works. A quota without a reset time clears after `TICKET_CLAUDE_QUOTA_TTL_MINUTES` (default 60).
- **Tokens:** one `/v1/tokens` event per API call, with key `<session>:<message id>`, through the durable token queue (`CallTokens`). Claude Code prints an assistant line per content block with `stop_reason: null`; the lines of one message id are merged field by field (largest count) and sent once: at a line with a `stop_reason`, when the next message starts, or when the session exits (after stdout is drained, before the remainder).
  - The mapping: `input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens` (its 1-hour part from `cache_creation.ephemeral_1h_input_tokens`) and `output_tokens`; reasoning is not given.
  - On an API key, the session's cumulative `total_cost_usd` is also sent as cost deltas (`cost_source: "client"`).
- **Subagent tokens:** the stream carries only the main session's messages, so the rest of a session comes from the last result's `modelUsage`.
  - `modelUsage` is per model and cumulative for the whole session, covering subagents and auxiliary calls (the same calls as `total_cost_usd`).
  - What was not already reported per message is sent per model as `<session>:rest:<model>` when the session ends, clamped at zero, so nothing is counted twice.
  - A forwarded subagent message (`parent_tool_use_id` set) never counts per message.

**Verified on Claude Code 2.1.336** (`claude --help`, the bundle's schemas, and one captured headless run in `ts/testing/fixtures/claude-stream.jsonl`, redacted):
- the flags above;
- an `--agents` entry is `{description, prompt, model?, effort?, tools?, …}`;
- `effort` takes `low|medium|high|xhigh|max`;
- the stream's `system/init`, `assistant`, `rate_limit_event` and `result` shapes;
- the assistant error values (`authentication_failed`, `billing_error`, `rate_limit`, `overloaded`, …);
- `--strict-mcp-config` connects no plugin MCP servers ("This session runs with --strict-mcp-config, which connects no plugin servers"), but it does not turn off plugin hooks: hence the separate `CLAUDE_CONFIG_DIR`;
- `CLAUDE_CODE_OAUTH_TOKEN` in the environment is used before any stored credentials (only `ANTHROPIC_API_KEY` comes first), so a fresh `CLAUDE_CONFIG_DIR` needs no `.credentials.json`;
- `--forward-subagent-text` forwards subagent text and thinking blocks (with `--print` and stream-json); its per-message usage is not documented, so the worker relies on `modelUsage` instead.

## Fresh context per ticket

Adapters start each ticket in a new agent context by default. For fix rounds, see [Continue a ticket (Goal 15)](#continue-a-ticket-goal-15).

| Adapter | Per ticket | Idle chat | Keep the old long-lived behaviour |
| --- | --- | --- | --- |
| Codex (`codex-worker`) | a new persistent thread in the one App Server | its own thread, kept 30 minutes or until a ticket starts | `--reuse-thread` (`--thread-file PATH`) |
| ACP (`gemini-worker`) | a new `session/new` in the one agent process | its own session, kept 30 minutes or until a ticket starts | `--reuse-session` (`--session-file PATH`) |
| Claude (`claude-worker`) | a new `claude -p` process with a new `--session-id` | its own `claude -p` process, kept `--chat-idle` seconds or until a ticket starts | none |

Chat, steer and stop during a ticket go to that ticket's thread or session. Idle chat tokens are reported with `ticket_id: null` (chat/idle). The old `.thread` and `.session` files are ignored and removed unless a reuse flag is set.

**Clean stop and release.** On SIGTERM or SIGINT every adapter stops claiming, cancels or kills the running ticket's agent (5 s grace, then SIGKILL of its process group), reports the ticket failed "worker stopped", calls `POST /v1/session/release` with its session headers (best effort, 5 s) and exits 0.
- **Ownership:** the broker releases the actor's pin only if it belongs to the calling session (otherwise 409).
- **Running tickets:** a ticket still running at that point is marked failed "worker stopped (session released)", as a pin reset does.
- **Audit:** the broker writes `session_released` and answers `{released: true}`.
- **Afterwards:** the released session can never pin again (409, even after a broker restart), but a new process pins without an operator reset.
- **Notifications:** the worker stays quiet for notifications until it pins again.

Exit codes 3 (reset) and 4 (pinned elsewhere) are unchanged; they do not release.

**No orphans.** Per-ticket agent processes (each Claude session, and anything an adapter starts per ticket) run in their own process group and are killed and reaped when their ticket ends (done, failed, stopped, timeout) or the adapter exits. Long-lived App Server and ACP processes die with their adapter (on Linux the Codex App Server through `setpriv --pdeathsig`).

**Subagents.** Model-config reports carry `subagents: [{role, model, effort}]` (at most 8). The broker stores them and shows them in `GET /api/model-config` and, read-only, in `list_workers` `model_config.subagents`:
- **Claude:** `hard` (Opus, effort high) and `bulk` (Sonnet, effort high), passed to every session with `--agents`;
- **Codex:** `multi_agent_v2` with the newest Sol at effort medium and the newest Terra at effort high, resolved from `model/list` at start; the main model is unchanged;
- **ACP:** none.

**systemd and launchers.** `deploy/systemd/` has `ticket-codex@.service`, `ticket-gemini@.service` and `ticket-claude-worker@.service`.
- **Units:** `%i` is the actor. Each reads `%h/.config/ticket-channel/%i.env` and runs the matching launcher from `deploy/bin/` (installed in `~/.local/bin`). They have `Restart=on-failure`, `RestartPreventExitStatus=3 4` (the Claude unit also 5: its session sandbox failed), `KillMode=mixed` and `TimeoutStopSec=45` (a session release may retry a busy broker for 30 s), and log to the journal.
- **Launchers:** each checks its environment (exit 2 when a value is missing), changes into `TICKET_RUNTIME` and `exec`s Bun, so the adapter receives SIGTERM itself.
- **Runbook:** [deploy/systemd/README.md](deploy/systemd/README.md) is the Goal 7 deploy runbook: the order (broker with migration 9, plugin 0.9.0 with `statusline.py`, `~/ctc-runtime`), `loginctl enable-linger`, `setpriv`, the env files (mode 0600; the Claude worker's `CLAUDE_CODE_OAUTH_TOKEN` only there, never in `~/.bashrc`), the tmux-to-systemd cutover per actor with its pin notes, and the rollback. The operator does the cutover and any pin resets.

**Migration 9.**
- The pin kind `claude` joins `channel`, `codex`, `gemini` and `mcp`.
- A new table, `released_sessions` (actor, session_id, released_at, stopped), records released sessions so they cannot pin again; `stopped` marks the current clean stop for notifications.

## Continue a ticket (Goal 15)

For review-fix and integration-fix rounds, assign the follow-up to the original worker with `assign_task` and set `continue_of` to the original ticket's ID. The original ticket must be done or failed, and owned by the caller: an unknown ticket, or another coordinator's, answers 404 (before 0.21.0 an unknown one answered 400).

The dashboard API also accepts `continue_of` in `POST /api/tickets` and validates it using the same rules as `assign_task`. The dashboard form has no field for it.

The worker tries to resume the recorded session. If it cannot resume, or the original ticket ran on another worker, it starts a fresh session with the previous result attached as context. Ticket detail shows `Continues <id>: resumed` or `Continues <id>: fresh (note)`. See the [Goal 15 design](docs/design/g15-continue-of.md).

## File leases

A ticket can declare the files it will edit: `assign_task` takes optional `paths`, repo-relative globs with `*`, `**` and `?`.
- **Conflicts:** while that ticket's lease is active (queued, running, or done until `ack_result`), the broker refuses to give overlapping paths to another worker. It answers 409 with the conflicts and a suggestion.
- **Allowed anyway:** the lease holder may take a follow-up, and `force: true` assigns anyway and is audited as `lease_forced`.
- **Release:** `release_lease`, or **Release** on the dashboard, frees a lease after a merge. The **Leases** tab lists the active leases, and worker cards show each worker's leases and queue.
- **Several coordinators:** leases hold across coordinators and per repository (`repo` on `assign_task`; a lease without one conflicts with every repo). The holder follow-up and a coordinator's `force` apply to its own tickets only; another owner's lease is always 409. See [docs/leases.md](docs/leases.md#several-coordinators-migration-20-plugin-0210).
- **Reference:** [docs/leases.md](docs/leases.md) covers the policy, the glob rules and every API field. Migration 10 adds the `ticket_leases` table.

## Reassign or cancel a queued ticket

Plugin 0.11.0 gives the coordinator two tools; the dashboard's ticket detail has the same actions as **Reassign…** and **Cancel ticket…**.
- **`reassign_task {id, worker, force?}`** moves a queued ticket to another available worker. Its file lease moves with it, under the same 409 checks as `assign_task`. `force: true` overrides them and is audited. The event is `ticket_reassigned`.
- **`cancel_task {id, reason}`** ends a queued ticket as `cancelled`. A cancelled ticket is final and acknowledged, has no result, and its lease is released. Its ID cannot be reused. The event is `ticket_cancelled`, and the Overview counts `cancelled_today`.
- **Running tickets** are refused with 409: use **Stop** in Chat.
- **Worker state:** `list_workers`, `/api/overview` and the dashboard stream give each worker `state` (`online`, `stopped` or `offline`) and `stopped_at`. A worker that stopped cleanly and released its session shows "Stopped (session released)" and gets no offline notification.
- **Migration 11** adds the `cancelled` status. Stop the broker before it runs; see the [Goal 10 runbook](deploy/systemd/README.md#goal-10-deploy-order-reassign-cancel-worker-state).

## Ask master (Goal 12, broker side)

A worker can ask the coordinator ("master") a question about its running ticket and wait a while for the answer. With several coordinators, "master" is the coordinator that owns the ticket: the question goes to it only, and it counts as reachable with a `questions` WebSocket or `/mcp` use in the last 5 minutes (an `/mcp`-only coordinator reads questions with `inbox`). The broker side is in place, and plugin 0.12.0 is the coordinator's side ([Worker questions](#install-the-claude-code-plugin)); all three worker adapters give their agent an `ask_master` tool (agy with limits; see [docs/ask-master.md](docs/ask-master.md#the-worker-adapters)). The full contract (the operation, the reply, the pushes, `question_delivered`, the limits and the status codes) is in [docs/ask-master.md](docs/ask-master.md).
- **`ask_master {ticket_id, body, wait_seconds?}`** (`POST /v1/tools/ask_master`): only the ticket's own worker, while the ticket runs, from its pinned `/v1` session, and only a session that declared `X-Ticket-Capabilities: ask-master` (on the call or its watcher), since that session receives the answer. Not over `/mcp` or Code Mode. `body` is 1..2000 characters; `wait_seconds` is 0..900 (`null` or absent means 300; 0 means the worker does not wait), and `wait_until` is `asked_at + wait_seconds`. It returns `{question_id, ticket_id, wait_until, master}`: `master` is `notified`, or `unavailable` with a `note` when master is offline or its client does not take questions. The question is stored either way.
- **Limits:** one open question per ticket (409 naming it, with `question_id`), 5 questions per ticket (409), and per worker one question per 30 s and 12 per rolling hour (429 with `retry_after`). After the operator's **Stop**, the ticket takes no new question (409) until the worker ends it.
- **To master:** `{"kind": "question", "ticket_id", "question_id", "worker", "body", "wait_until"}` goes only to a coordinator session that declared `questions` (this `channel.py` does, and shows it as untrusted worker data). On connect, it replays the open questions on running tickets. A socket gets each question or answer at most once. In `channel.py`'s notifications, every value from an event (texts and IDs) is quoted with `<`, `>` and `&` written as JSON escapes, so worker text cannot close Claude Code's `<channel>` wrapper. `get_task` lists a ticket's `questions`: the coordinator sees all of them, a worker only its own.
- **The answer:** the coordinator's `answer_question {question_id, body}` (up to 4000 characters), or the operator's `POST /api/questions/<id>/answer {"body"}`, which also leaves a note in master's thread. Only an open question can be answered (409 otherwise). The worker's session gets `{"kind": "answer", "question_id", "ticket_id", "body"}` if it declared `ask-master`. The answer replays on every reconnect while the ticket runs, until the adapter reports it with `question_delivered {question_id, how}` (`how`: `live` when it resolved the waiting tool call, `late` when it was injected into the still-running session after the wait, `attached` when the session had ended or the injection failed and nothing was injected). The first report counts.
- **Closing:** `finish_task`, the operator's **Stop**, a session reset and a session release close the ticket's open question (`closed`; it can no longer be answered).
- **History:** `question_asked` (with `master_state`: `connected`, `offline` or `incapable`), `question_answered` (`by`, `late`), `question_closed` (`reason`), `question_delivered` (`worker`, `how`; the first report only).
- **Telegram:** `worker_question` (info, on by default) fires only when master could not take the question, or when it is still unanswered 10 minutes after it was asked while the ticket runs. It fires once per question, recorded in `ticket_questions.notified_at` so a rule toggle or a restart does not send it again, and carries the worker, the ticket, the question id and the first 300 characters.
- **Migration 13** adds the `ticket_questions` table; `rename-actor` covers its `worker` and `answered_by`.

## Plan usage on the dashboard

Both clients report how much of the account's plan is used, through `POST /v1/usage` with the same session headers as tool calls. Nothing is sent after the session was reset or pinned out.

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

Usage errors are logged once per kind and never affect tickets.

**Status and Refresh on the dashboard.** The tabs row shows the live connection and the time of the latest update; on a phone it moves under the tabs. **Refresh** on Overview > Accounts asks the workers for fresh numbers now, and its menu sets an automatic interval (Off, 10s, 30s, 1m, 5m, 10m or 30m; off by default, saved in the browser, paused while the tab is hidden).

- The button calls `POST /api/usage/refresh`. The broker sends `{"kind": "usage_refresh", "request_id": "…"}` to every connected worker whose client sent `X-Ticket-Capabilities: usage-refresh` when it connected (this version of `channel.py` and the Codex worker do). It never sends it to the coordinator or to older clients, which would mistake an unknown event for a task.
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

**Settings → Prices** edits exact model IDs and prefix rules ending in `*`, with rates in USD per million tokens. Exact matches come before the longest prefix. Claude aliases and supported effort suffixes also resolve to base prices. The optional long-context tier applies to an event whose fresh input plus cache reads and writes is over its threshold. It has its own input and output rates and an optional cache-read rate; without one, the row's cache read applies. Default cache-write rates are 1.25× input for five minutes and 2× for one hour, as documented in [Anthropic’s prompt-caching prices](https://platform.claude.com/docs/en/about-claude/pricing#prompt-caching).

Migration 6 seeds these prices from the owner’s Claude list and the provider pages checked on **2026-12-04**. Migration 8 adds Haiku 5.5’s cache reads. The [full seed table](ts/db.ts) includes the long-context tiers.

- **Claude.** Opus 5.5 uses input/output/cache-read rates of 4/20/0.20, Sonnet 5.5 uses 2/10/0.10 and Fable 5.2 uses 8/40/0.20. Haiku 5.5 uses 0.10/0.50/0.01 and switches to 0.50/2.50/0.05 above 100,000 prompt tokens; the owner approved these cache-read rates from Anthropic’s page. Migration 8 sets them only while the Haiku row’s cache read is still empty, so a price already edited in Settings → Prices stays. [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing)
- **Codex.** Standard rates for GPT-6.2 Astra and Sol, GPT-6.1 Sol and Terra, and GPT-6 Astra, Sol and Luna. [OpenAI API pricing](https://developers.openai.com/api/docs/pricing)
- **Gemini.** Standard paid rates for Gemini 4 Carbon, Neon, Hydrogen and Argon and Gemini 3.1 Pro Preview. [Gemini API pricing](https://ai.google.dev/gemini-api/docs/pricing)

## Worker availability

The broker never gives new work to a worker that cannot do it. A worker is **unavailable** when it is offline (not connected and without a session pin), when its client reports it blocked, or when a quota window other than a Fable window is at 100% and has not reset yet. A window whose reset time has passed counts as reset. A Fable window at 100%, usage older than 6 hours and no usage report yet are only warnings.

- **Blocked.** Usage reports may carry `"blocked": {"reason": "credits" | "billing" | "quota" | "rate_limit", "message", "since"}`, sent in every report until it clears. The Codex worker sets it when a turn fails for credits, billing, quota or rate limit; credits and billing clear only when a turn completes, and quota or rate limit also clear once every window is back under 100%. The Claude watcher sets `quota` when the Fable probe gets a general 429 rejection and clears it on a successful probe or status line headroom; a rejection for the Fable model alone becomes the Fable window at 100%, not a block.
- **`list_workers`** shows for each worker `available`, `reason` (for example `out of credits since 2026-12-04T04:17Z` or `quota five_hour 100% until 2026-12-04T06:31Z`), `kind`, `until`, `since`, `warnings` and a short usage summary. Check `available` and `reason` before assigning.
- **`assign_task`** refuses a new ticket for an unavailable worker with `409 worker unavailable: <reason>`. `force: true` assigns anyway and records an `assign_forced` event with who forced it; use it only on the operator's explicit instruction. Retries of an existing ticket and running tickets are not affected. Assigning to a worker that has never connected is refused too, unless forced.
- **Dashboard.** Worker and Accounts cards show a badge ("Unavailable: out of credits", "Quota reached until 14:20") and the warnings. In the New ticket form an unavailable worker is greyed with its reason; choosing it offers **Send anyway**, which sends `force: true` (`POST /api/tickets`). Forced assignments appear as `assign_forced` in History.

## Model and effort per worker

Each worker card on the dashboard's Workers tab has **Model** and **Effort** selects. They list what that worker reported, and **Default** means the client's own setting. Only the operator can change them, from the dashboard: `PUT /api/workers/<id>/model-config {"model", "effort"}` with the dashboard session.
- Coordinators see each worker's `model_config` in `list_workers` but cannot change it: `set_worker_model` (the allow-listed pairs in [Model tiers](#install-the-claude-code-plugin)) is admin only from 0.21.0, because the pool is shared. Per ticket they use `tier`, `model` and `effort`. The worker card's note ends with "· set by master" for a change the coordinator made before that, or "· set by <admin ID>".
- The choice is validated against the worker's last report. Without one the answer is 409 "worker has not reported its models". An unknown model or effort is 400.
- Every change is audited as `model_config_set`.
- The broker keeps the choice across restarts. It pushes the choice to the worker when the choice changes and whenever the worker reconnects. The worker applies it and reports back.

How each client applies it:

| Client | Applies | How |
|---|---|---|
| Codex worker | next turn | the model and effort go into the next `turn/start` (models from the App Server's `model/list`) |
| ACP agent worker (Antigravity or Gemini CLI) | live | the agent's ACP config options (model and thought_level, so it can have an effort) with `session/set_config_option`, else `session/set_model`, applied to every new ticket/chat session and after every restart. Without a live switch it applies on restart: Gemini restarts with `-m`, and `agy` (no model flag) starts a new session and reports what the agent runs. |
| Claude Code watcher | next session | `channel.py` writes `model`, plus `modelSettings["<canonical model id>"].effortLevel`, into `~/.claude/settings.json` (`$CLAUDE_CONFIG_DIR/settings.json` or `TICKET_CLAUDE_SETTINGS` if set). It writes atomically, keeps other keys, saves a timestamped `.bak-` copy (the newest 5 are kept), and does not overwrite a file Claude Code changed meanwhile. It takes effect when the Claude Code session restarts. Default (null) leaves the file as it is. |

Statuses:
- `in_sync`: the worker runs the chosen config, or there is no choice.
- `pending`: the choice is not applied yet.
- `restart`: the choice is saved but takes effect in the next session (Claude).
- `unsupported`: the client does not apply pushed configs (an older client).
- `offline`: the worker is not connected.

The owner keeps the coordinator master on Opus with effort high: set that on master's card.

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

**Severities.** Every notice is an error (🔴), a warning (🟠) or info (🔵), shown before the event's own emoji.
- **Master switches:** `severities` in the settings has one switch per severity, all on by default. A notice goes out only if both its event and its severity are on. A notice skipped for its severity is not recorded as sent and does not count toward the per-minute cap. A long-running ticket or an offline worker is announced once its severity is switched on while the condition still holds.
- **Per chat:** each connected chat has a minimum severity (`min_severity`, default `info`: everything), which you set on the recipient. A notice goes only to the chats whose minimum it meets. For example, a group set to `error` gets only errors.
- **The 📦 summary** takes the highest severity among the notices the cap held back.
- **Send test notification** takes a severity (default info), uses its prefix and respects each chat's minimum. It ignores the master switches, so you can check a chat even while a severity is off.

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

## Several coordinators and the admin

From migration 20 (plugin 0.21.0, "multi-coordinator wave 1") a token is an identity, and work is separated by identity. The design is in [docs/superpowers/specs/2026-12-20-multi-coordinator-design.md](docs/superpowers/specs/2026-12-20-multi-coordinator-design.md).

| Role | Who | Can |
|---|---|---|
| Admin | the owner | sign in to the dashboard with ID and password; see and act on every ticket; worker defaults (`set_worker_model`, the Workers cards), settings, notifications, session resets; issue, rotate and revoke identities and set their passwords (CLI or the Identities tab) |
| Coordinator | each person or MCP client, one per token (a person connects claude.ai with ID and password) | assign to any worker; see and control only its own tickets; receive its own tickets' results, questions and notes |
| Worker | unchanged | claim, work, report; what it sends is routed by ticket |

**Issue identities on the broker host.** The `--coordinator` file actor (`A` by default, `master` in production) stays a coordinator with its file token. Admins and further coordinators live in the `identities` table. The commands take `serve`'s `--keys`, `--oauth-config` and `--coordinator` (to check IDs against the file actors) and its database URL; each one runs the migrations first, writes nothing to `<keys>`, and prints a new token once. Running brokers apply every change at once (`LISTEN identities_changed`); no restart.

```bash
# serve's own flags (add --oauth-config <path> to each command if serve has one); works in bash and zsh
KEYS="$HOME/.ticket-channel"
DBURL="$HOME/.ticket-channel/database.url"
(umask 077; bun ts/broker.ts add-admin owner --keys "$KEYS" --coordinator master \
   --database-url-file "$DBURL" > ~/owner.admin-token)                          # an admin (add --password to set one now)
(umask 077; bun ts/broker.ts add-coordinator alice --label "Alice" --keys "$KEYS" --coordinator master \
   --database-url-file "$DBURL" > ~/alice.token)                                # a coordinator (label 1..40 chars)
(umask 077; bun ts/broker.ts rotate alice --keys "$KEYS" --coordinator master \
   --database-url-file "$DBURL" > ~/alice.token)                                # a new token for the same ID; its tickets stay
bun ts/broker.ts revoke alice --keys "$KEYS" --coordinator master --database-url-file "$DBURL"            # ends it at once
bun ts/broker.ts list-identities --keys "$KEYS" --coordinator master --database-url-file "$DBURL"
bun ts/broker.ts set-password owner --keys "$KEYS" --coordinator master --database-url-file "$DBURL"      # asks twice, no echo
```

`revoke` ends everything the identity holds in one transaction (its token, password, OAuth grants, dashboard sessions and pin) and closes its open sockets. `rotate` ends what the old token opened (the static bearer, token-based OAuth grants and the pin) but keeps the identity's password dashboard sessions and password-based OAuth grants ([Sign-in, passwords and the Identities tab](#sign-in-passwords-and-the-identities-tab)). It also works on a file-token worker (the file is then ignored; delete it by hand). The `--coordinator` actor can be neither revoked nor rotated, and the last admin cannot be revoked. Never paste a token into a chat, ticket or log. A revoked coordinator's tickets keep their owner; queued and running ones go on, and the admin can ack, cancel or reassign them.

- **Ownership.** Every coordinator ticket has an owner: the coordinator that created it. The broker backfills existing tickets to the `--coordinator` actor at start; an admin's dashboard ticket takes `owner` (default the `--coordinator` actor). A coordinator that addresses a ticket it does not own (`get_task`, `ack_result`, `cancel_task`, `reassign_task`, `release_lease`, `message_ticket`, `answer_question`, a `ticket_id` on `reply`, `depends_on`, `continue_of`) gets 404 as if it did not exist; reusing another owner's ticket ID is a bare 409. `list_tasks` and `search_tickets` show its own tickets only. App tickets keep `owner` NULL and their own `creator` scoping.
- **Routing.** Results, questions, notes and late answers go to the ticket's owner, pushed and replayed on connect. A CI note goes to the owner of the ticket a `wip/<ticket-id>` branch names, else to the `--coordinator` actor. Telegram notifications stay admin-level, as before.
- **`inbox`** (coordinator only, on `/mcp` and in Code Mode): a connection without pushes, such as a claude.ai connector, reads its unacknowledged results, open questions and messages, with an `after` cursor. Its instructions ask it to call `inbox` while it has tickets running.
- **Leases** hold across coordinators and per repository ([File leases](#file-leases)).
- **Models.** `set_worker_model` is admin only; coordinators choose per ticket with `tier`, `model` and `effort`.
- **Dashboard.** Only admins sign in, with their ID and password, acting as that admin; the Identities tab manages every identity ([below](#sign-in-passwords-and-the-identities-tab)). Coordinator sign-in to the dashboard comes in a later wave.
- **Resetting a DB coordinator's pin.** A coordinator that reconnects from another session gets `<id> is pinned to another session; reset it from the dashboard`. Press **Reset session** on its row of the Identities tab (it calls `POST /api/actors/<id>/reset-session`, which answers `{ok: true, actor: "<id>", failed_tickets: []}`). `rotate <id>` also ends the pin, with a new token.
- **Revoking a worker.** Revoke does not end a worker's tickets, and a revoked worker can no longer be stopped or reset. Let its running ticket finish (or Stop it) and reassign or cancel its queued ones first; if it was revoked mid-ticket, `rotate` it, press **Reset session** on its Workers card (its running tickets fail with "reset"), then revoke it again ([runbook](docs/deploy/2026-12-20-multi-coordinator-wave1.md#revoking-a-token)).
- **Workers** take chat from any coordinator (the broker sends `from` with each message), and a steer names its sender. `GET /v1/me` still answers `coordinator` (the `--coordinator` actor) for older adapters.
- **Shared worker machines.** A worker running one coordinator's ticket can read files from another's (accepted: there is no per-identity sandbox).
- **Deploy:** [docs/deploy/2026-12-20-multi-coordinator-wave1.md](docs/deploy/2026-12-20-multi-coordinator-wave1.md) (wave 1: `add-admin` must run before the new broker starts) and [docs/deploy/2026-12-22-passwords-identities.md](docs/deploy/2026-12-22-passwords-identities.md) (passwords: `set-password` for the admin must run before the new broker starts).

## Sign-in, passwords and the Identities tab

From migration 21 (plugin 0.22.0) people sign in with an **ID and a password**; tokens stay for machines (worker adapters, the `--coordinator` actor's watcher, CI, apps, and MCP clients that send a fixed `Authorization: Bearer` header). The design is in [docs/superpowers/specs/2026-12-22-passwords-identities-ui-design.md](docs/superpowers/specs/2026-12-22-passwords-identities-ui-design.md).

- **Who has a password.** Admins and coordinators may hold one (the `--coordinator` actor too); workers never do. Passwords are 8 to 256 characters of any kind, not trimmed, stored as argon2id hashes and never logged. They are normalized to Unicode NFC before hashing and before each check (the length counts after it), so a Vietnamese passphrase typed with composed or decomposed accents is the same password. An identity without a password cannot sign in on either page.
- **Where it is used.** The dashboard sign-in page admits **admins**; the OAuth consent page that the claude.ai or Claude Desktop connector opens admits **coordinators**. Neither page accepts a pasted token any more, and workers do not use the consent page (they connect with their token through the adapter). Every refusal (unknown ID, wrong password, no password, revoked, a role the page does not take) reads the same: "ID or password not accepted".
- **The first password and recovery** come from the CLI on the broker host, which always works: `set-password <id>` (the identity commands' flags, see above) reads the password twice from the terminal without echo, or its first line from stdin with `--stdin`. `add-admin` and `add-coordinator` take `--password` to set one at creation. A locked-out admin recovers the same way.
- **How a coordinator gets a password.** The admin sets it (Identities tab, **Set password**, or `set-password <id>`) and hands it to that person, who then connects claude.ai with the coordinator's ID and that password. Coordinators cannot sign in to the dashboard yet, so they cannot change it themselves; ask the admin to reset it.
- **Changing your own password.** A signed-in admin opens **Change password** in the top bar (current password, new one twice). It ends that admin's other dashboard sessions and password-based OAuth grants; the current session stays.
- **What ends what.** A password change or reset ends the identity's password dashboard sessions and password-based OAuth grants. `rotate` ends the token's access (static bearer, token-based OAuth grants, pin) and keeps those password sign-ins. `revoke` ends everything and clears the password; a rotate that later brings the identity back gives it no password until one is set again. Connector grants made by pasting a token before 0.22.0 keep working until that token is rotated.
- **Failed attempts.** 10 failures in 15 minutes for one (ID, client address) pair block that pair for 15 minutes (429 with a retry hint), counted together across both pages. A stranger guessing an ID locks only their own address, never the person. The limit is in memory (a restart clears it), and setting or resetting the ID's password clears it. On top of it, the public writes' gate applies: at most 8 at once broker-wide, plus a per-address rate. The argon2 verify runs inside that cap, so a flood of sign-in attempts can make everyone's sign-in wait or get a 429 while it lasts, but cannot lock anyone out. The in-flight cap is shared with `/oauth/token`, so such a flood can also delay connectors' token exchanges and refreshes (429 until it passes; access tokens already issued keep working). The client address is resolved as described under **Behind a reverse proxy** in [Broker concurrency model](#broker-concurrency-model).
- **Identities tab** (admins only): one table of every identity with its role, label, source (file, db, oauth-config), state, password (set or not, and when it was changed), whether it is online (pinned session, last seen) and its open tickets. Actions: **New identity** (role, ID, label, optional password; the token is shown once, with a copy button), **Rotate token** (new token shown once), **Set password**, **Reset session**, and **Revoke** (confirmed by typing the ID). A revoked issued identity without history (no tickets, messages, events or usage) can be deleted with **Delete…** (typed ID) or `delete-identity <id>`, which frees its ID; otherwise the button is disabled and shows why. The CLI's refusals apply: the `--coordinator` actor can be neither revoked nor rotated, the last admin cannot be revoked, and ID clashes are refused. Every action is an event (`identity_issued`, `identity_rotated`, `identity_revoked`, `identity_deleted`, `password_set`, `password_changed`) naming the acting admin (`cli` for the CLI), never a secret.
- **Deploy:** [docs/deploy/2026-12-22-passwords-identities.md](docs/deploy/2026-12-22-passwords-identities.md). Migration 21 ends every dashboard session, so `set-password` for the admin must run before the new broker starts.

## Remote MCP endpoint

The broker can also serve MCP itself at `https://<host>/mcp` (Streamable HTTP, JSON responses). Clients connect by URL and install nothing locally. Start `serve` with `--public-url https://<host>` to enable the built-in OAuth server. Without that flag, `/mcp` accepts static bearer tokens only.

- **Claude Desktop or claude.ai.** Open Settings, then Connectors, then Add custom connector, and enter `https://<host>/mcp`. A sign-in page opens. Enter the ID and password of the coordinator this connector should act as (the admin sets the password: [Sign-in, passwords and the Identities tab](#sign-in-passwords-and-the-identities-tab)), and approve. The page accepts coordinators only, never an admin or a worker, and no token. Give each person or client its own coordinator: each one has its own pin, so two clients on one identity fight over it (409).
- **Claude Code with OAuth.** Run `claude mcp add --transport http tickets https://<host>/mcp`, then authenticate through `/mcp` with a coordinator's ID and password.
- **Claude Code or another client with a bearer token.** Run `claude mcp add --transport http tickets https://<host>/mcp --header "Authorization: Bearer $(cat ~/.ticket-channel/A.token)"`.

Tools follow the role of the actor, the same as the watcher's direct tools plus `execute`. Remote clients receive no push events: a coordinator calls `inbox` for its results, questions and messages (with the `after` cursor it returns), and `list_tasks` for its tickets. An MCP connection does not take the actor's Channels watcher slot.

Access tokens from the built-in server last one hour and work only on `/mcp`. Refresh tokens rotate and last 30 days. A grant made with a password is bound to that password: changing or resetting it, or revoking the identity, ends the grant, and rotating the token does not. A grant made by pasting a token before 0.22.0 stays bound to that token, so rotating it (or replacing an actor's `.token` file and restarting the broker) revokes it. Use `--mcp-allow-origin https://example.com` to admit browser-based clients from other origins.

## Code Mode

Set `TICKET_CODE_MODE=1` when opening a Claude Code session. The watcher exposes `search_tools` to discover the permitted operations and `execute` to run JavaScript. For example, coordinator A can pass this script as the `code` argument to `execute`.

```javascript
for (const [id, worker, body] of [
  ["review-123", "review", "Review the latest changes"],
  ["docs-123", "docs", "Update the installation guide"]
]) {
  ticket.call("assign_task", { id, worker, body });
}
```

Scripts use synchronous `ticket.call()`. Each call returns its result to the script, and `execute` returns the ordered operation results. The broker uses a QuickJS sandbox with no shell, files, or network API. Each script can issue up to 32 operations. They share one PostgreSQL transaction. Notifications are sent after commit. A call the broker refuses (400, 404, 409 or 429, for example a lease conflict) throws a catchable `TicketError` with `status` and `message`; wrap the call in `try`/`catch` to continue. Only that call is undone (its own writes and notifications); the earlier calls stay. An error the script does not catch rolls back the whole batch with the broker's own status. A 401, an exceeded budget (32 calls, CPU or wall time, 256 KiB) or a bad argument, a 5xx (a full or blocked queue, a timeout) and a database error stay fatal: the script cannot catch them and the batch rolls back. For a single operation, start the watcher without `TICKET_CODE_MODE=1` to use the direct tools and skip sandbox startup per call.

## Broker concurrency model

The broker has one in-process writer. Every write (a ticket operation, a pin, presence, a report, an OAuth or Telegram write) runs as one job of a single write queue: one PostgreSQL transaction at a time, in arrival order. Writes cannot deadlock each other, and a waiting write holds no database connection. Reads (`list_workers`, `list_tasks`, `get_task`, the dashboard pages) run concurrently outside the queue. A Code Mode script is one job, with its reads on the same transaction. Pushes to watchers and dashboards go out only after the commit.

A job that runs longer than 30 seconds is rolled back with 503. When 1000 writes are already waiting, a new write gets 503 at once; clients retry shortly. Session releases, resets, stops and disconnects retry a busy queue for up to 30 seconds instead. A session that is already pinned reads without waiting for the queue. So does a pure read (`list_workers`, `list_tasks`, `get_task`, and on `/mcp` `initialize` and `tools/list`) from a session the broker has not cached, for example after a restart: the broker checks the pin row on the pool, and the pin itself is refreshed in the background. Every other request still pins through the queue and gets 503 while it is full. Writes that need no credentials (OAuth registration, authorization and tokens, dashboard sign-in) are limited to 8 at a time plus a per-address rate; beyond that they get 429. When the OAuth client table is full (500 clients), a registration first purges idle and never-used clients (at most once a minute) and gets 503 only if the table is still full. On shutdown the broker stops accepting connections and writes (503) and starts no new reconnect replay, finishes the accepted writes and answers their callers (up to 20 seconds), closes the remaining connections, gives Telegram up to 3 seconds to stop, lets the replays and pushes still running finish (up to 5 seconds; what is cut off logs a `skipped` line), then closes the database pool and exits. The worst case is about 30 seconds; give the service a stop timeout of at least 35 seconds. `GET /api/info` shows the queue's totals; signed in, `GET /api/write-queue` (and the overview's `write_queue`) shows per-operation counts and times. While busy, the server log prints a `write-queue:` metrics line every minute. The details are in the [design](docs/superpowers/specs/2026-12-04-postgres-chat-dashboard-design.md#14-broker-concurrency-model-goal-11).

**Behind a reverse proxy.** The per-address rate uses the TCP peer's address, so behind a proxy every client shares the proxy's limit. Name the proxy with `serve --trusted-proxy IP` (repeatable, default none; plain IP addresses, no ranges). Only for a request from a trusted proxy does the broker read `X-Forwarded-For`; the client is its right-most entry that is not itself a trusted proxy. A malformed header falls back to the peer, and a client that is not a trusted proxy cannot change its address with the header. Production sits behind ingress-nginx, where every external client arrives from 10.19.46.1: the operator adds `--trusted-proxy 10.19.46.1` to the broker unit at deploy. Workers reach the broker through SSH tunnels from 127.0.0.1 and need no flag. Behind any reverse proxy on TCP, `--trusted-proxy` is required for the per-client password failure limit too, not only for the rate: without it every external client shares the proxy's address, and ten wrong passwords from anyone block that ID's sign-in for everyone for 15 minutes. On a Unix socket (`serve --socket`, below) there is no TCP peer, and only local processes such as `cloudflared` can connect, so the broker takes the client's address from the proxy's `CF-Connecting-IP` header, or else from the right-most `X-Forwarded-For` entry that is not a `--trusted-proxy`. Malformed `X-Forwarded-For` entries are skipped. Because the broker trusts `CF-Connecting-IP` on the socket, the proxy in front of it must set that header itself or strip it from what clients send (cloudflared sets it); otherwise a client chooses its own address. The password sign-in pages also count failures per (ID, client address) with this address. A request that names no address, such as a local watcher using `TICKET_SOCKET`, has no per-client password limit and no per-address rate, only the global in-flight cap. Its failures are never pooled, so they cannot lock an ID out for anyone else, and the broker logs this once per page.

## Native install, upgrade and compare with Rust

Run the TypeScript broker with Bun from the repository root.

```bash
bun install --frozen-lockfile
bun run broker init --keys ~/.ticket-channel --worker review --worker docs
# One line with a postgres:// URL, readable only by the broker user.
bun run broker serve --keys ~/.ticket-channel --database-url-file ~/.ticket-channel/database-url
```

`serve` reads the database URL from `--database-url-file`, or from `TICKET_DATABASE_URL` when the flag is absent. Schema migrations run at startup. To upgrade from the SQLite store, stop the old broker and copy its data once. The copy is idempotent, keeps ticket order and leaves timestamps of old tickets empty.

```bash
bun run broker migrate-sqlite --db ~/.ticket-channel/tickets.sqlite3 --database-url-file ~/.ticket-channel/database-url
```

Then pass the existing key directory and OAuth config to `bun run broker serve`.

Each actor keeps one session. Watchers send `X-Ticket-Session` with an id made once per process, and the broker pins the actor to the first session it sees. A restarted watcher process is refused with 409 until the owner presses **Reset session** in the dashboard (`POST /api/actors/<id>/reset-session`). The dashboard is served at `/dashboard/`; only admins sign in, with their ID and password.

Tests need a PostgreSQL role that may create databases. Each test file creates and drops its own `tc_test_*` database.

```bash
TEST_DATABASE_URL=postgres://user:password@127.0.0.1/postgres bun test
TEST_DATABASE_URL=... uv run --with-requirements requirements.txt python smoke_test.py
```

### Checks

`bun run check:changed` is the one gate per ticket: run it once after the final edit ([how it picks tests](docs/check-changed.md)). The full suite (`bun run test:full --shards 12`) runs in CI; an integration runs it too, but only until CI is live.

### Running the tests

The channel tests use `scripts/test-venv.ts` to build and reuse a Python virtual environment with `requirements.txt` installed. Set `TICKET_PYTHON` to use an existing Python with those dependencies, or run `export TICKET_PYTHON="$(bun scripts/test-venv.ts)"` to reuse the cached interpreter across test shards.

`bun run test:full` runs every test file `bun test` would run in this repository (under `ts/` and `scripts/`; it prints the count), split into shards that run at the same time (4 by default, `--shards N` to change it). Like the integration runs, it removes the `TICKET_*` variables and prints their names, and sets `TICKET_FABLE_PROBE_SECONDS=0`. It keeps the test inputs `TICKET_REQUIRE_SANDBOX`, `TICKET_PYTHON` and `TICKET_STATUSLINE_PYTHON` when they are set. Each shard is its own `bun test` process with its own `TMPDIR` (and `TMP`, `TEMP`), and each test file still creates its own randomly named `tc_test_*` database. The runner prints the pass, skip and fail counts and the wall time for each shard and in total, names each failing test with its shard, and exits non-zero if any shard fails, crashes or hits its timeout (`--shard-timeout MIN`, default 30). Every process a shard starts carries a `TEST_FULL_RUN` marker. On a timeout, Ctrl-C, SIGTERM, SIGHUP or SIGQUIT, and when a shard ends, the runner stops every process with that marker, even one that left the shard's session: SIGTERM, then SIGKILL after a few seconds. Shards die with the runner too (`setpriv --pdeathsig KILL`). Shard logs stay in the `test-full-*` directory it prints. After the `Ran N tests` line it prints one machine-readable line for CI: `TEST_FULL_SUMMARY {"pass":N,"fail":N,"skip":N,"todo":N,"failing":["s2: test name"],"problems":["s3: CRASHED (exit 1); see …"]}`.

```bash
TEST_DATABASE_URL=... bun run test:full                # 4 shards
TEST_DATABASE_URL=... bun run test:full --shards 12
TEST_DATABASE_URL=... bun run test:full worker e2e     # only files whose path contains "worker" or "e2e"
TEST_DATABASE_URL=... bun run test:full --record       # also refresh scripts/test-durations.json
```

Shards are balanced by the per-file times in `scripts/test-durations.json` (by file size for a file not listed there). Refresh that file with `--record` after adding or changing slow tests. There is no isolated group: every file runs inside a shard. Claude sandbox self-checks can run in separate shards. Each check removes its own canaries and sweeps orphaned canaries once they are at least ten minutes old. The runner's own tests (`scripts/test-sharded.test.ts`) are part of the run; on their own they run with `bun test scripts/`. If you switch back to the Rust broker, start the watcher with direct tools. Run one broker at a time against each database.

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

To register the watcher directly in a project, run the following in that project and use the `server:ticket-channel` target in the session's development-channel flag.

```bash
CHANNEL_DIR=/path/to/cc-ticket-channel
claude mcp add --transport stdio --env MCP_PROTOCOL_NEGOTIATION=legacy ticket-channel -- \
  uv run --no-project --with-requirements "$CHANNEL_DIR/requirements.txt" python "$CHANNEL_DIR/channel.py"
```

## Rename the coordinator

`rename-actor` renames an actor ID in every table and event field that stores one, in one transaction, for example the coordinator `A` to `master`. Free text such as ticket bodies and messages stays unchanged. Stop the broker first: every running broker holds a PostgreSQL advisory lock, and `rename-actor` refuses while it is held, while other clients are connected (unless `--ignore-other-connections`), when it cannot lock its 11 tables within 5 s, when the schema is not the one it knows (migration 8), and when the new ID already has rows. It exits 0 when it renamed (or there was nothing to do, or it was already renamed), 1 when it refused or failed, and 2 on a usage error. The URL comes from `--database-url-file`, else `--database-url`, else `TICKET_DATABASE_URL`, else `DATABASE_URL`, and is never printed.

```bash
pg_dump --format=custom --file "tickets-$(date +%F).dump" "$(cat ~/.ticket-channel/database-url)"
bun run broker rename-actor --from A --to master --database-url-file ~/.ticket-channel/database-url --dry-run
bun run broker rename-actor --from A --to master --database-url-file ~/.ticket-channel/database-url
mv ~/.ticket-channel/A.token ~/.ticket-channel/master.token   # the broker's key; same content
bun run broker serve --keys ~/.ticket-channel --coordinator master --database-url-file ~/.ticket-channel/database-url
```

Then rename what lives outside the database: the `actors` entry in the OAuth config, if you use one; on the coordinator's machine `~/.ticket-channel/A.token` and `A.account` (to `master.*`); and the watcher's `TICKET_ACTOR` and token file path. Restart the watcher, then press **Reset session** for `master` if its pin was a watcher session. Token-based OAuth grants keep working, because they are bound to the unchanged key and their rows are renamed. Password sign-ins of the renamed actor (dashboard sessions and password-based OAuth grants) end, because they are bound to its ID: sign in again.

## OAuth 2.0 and Bearer tokens

Authentication applies to **watcher → broker** HTTP requests and WebSocket handshakes. Claude Code loads the watcher over MCP stdio, so there is no remote MCP endpoint or interactive MCP OAuth flow. Both credential types travel in the `Authorization: Bearer` header.

For OAuth, configure a provider that supports the **Client Credentials** grant, HTTP Basic client authentication and **RFC 7662 token introspection** over HTTPS. Register a distinct client ID for A and for each worker. Add each actor to the OAuth config and restart the broker after changes. Grant each access to the broker audience and scope. The introspection response must contain `active`, `client_id`, `iss`, `aud`, `scope` and `exp`. The broker disconnects WebSockets when the presented token expires. The watcher obtains fresh credentials and reconnects.

On the broker, save a private JSON file such as `~/.ticket-channel/broker-oauth.json`. Use your issuer's actual URLs, identifiers and values.

```json
{
  "introspection_url": "https://id.example.com/oauth2/introspect",
  "client_id": "ticket-broker",
  "client_secret": "replace-with-broker-secret",
  "issuer": "https://id.example.com/",
  "audience": "https://tickets.example.com",
  "scope": "tickets",
  "cache_seconds": 5,
  "actors": {"A": "ticket-a", "B": "ticket-b", "C": "ticket-c"}
}
```

Successful introspection results are cached for five seconds by default, never past the token expiry. Set `cache_seconds` to `0` to disable caching. An existing WebSocket is checked on its next connection or closed at token expiry.

Start the broker with `--oauth-config ~/.ticket-channel/broker-oauth.json`. For Compose, put the file under `data/` and add `--oauth-config /data/broker-oauth.json` to the broker command. Add `--keys ~/.ticket-channel` to accept static Bearer tokens at the same time. You can run OAuth-only by using just `--oauth-config`.

For each watcher, save a different private JSON file with the credentials for its own actor. This is an example for B.

```json
{
  "token_url": "https://id.example.com/oauth2/token",
  "client_id": "ticket-b",
  "client_secret": "replace-with-worker-b-secret",
  "scope": "tickets",
  "audience": "https://tickets.example.com"
}
```

Omit the optional `audience` field if the provider binds the audience at registration and does not accept it in the token request. Set file permissions to `600`. Start the session with `TICKET_OAUTH_CONFIG` pointing to the file. For static Bearer, leave that variable unset and use the default token file or set `TICKET_TOKEN_FILE`.

```bash
TICKET_ACTOR=B TICKET_OAUTH_CONFIG="$HOME/.ticket-channel/B.oauth.json" \
  claude --dangerously-load-development-channels server:ticket-channel
```

## Use a Cloudflare Tunnel hostname

With a named tunnel, add a public hostname such as `tickets.example.com` on a domain in Cloudflare. Point it at `http://127.0.0.1:8765` and run `cloudflared` on the broker host. The watcher uses HTTPS for tools and WebSocket for events on the same hostname. Keep authentication enabled at the broker. A Cloudflare Access browser-login page cannot serve as the watcher's authentication endpoint.

```bash
TICKET_ACTOR=B TICKET_BROKER=https://tickets.example.com \
  claude --dangerously-load-development-channels server:ticket-channel
```

To use a **Unix domain socket** between `cloudflared` and the broker, start the native broker with `--socket /absolute/private/path/tickets.sock`. Run both processes under the same OS user so `cloudflared` can access the socket. Put the socket in an existing private directory. In the locally managed tunnel's YAML, set the origin as follows.

```yaml
ingress:
  - hostname: tickets.example.com
    service: unix:/absolute/private/path/tickets.sock
  - service: http_status:404
```

Remote watchers still use the HTTPS hostname. A watcher on the broker host can set `TICKET_SOCKET=/absolute/private/path/tickets.sock` to connect directly, bypassing the tunnel. If a forced shutdown leaves the socket file behind, verify that the broker has stopped before removing it. Keep PostgreSQL close to the broker, preferably on the same host or private network.

[Claude Code Channels](https://code.claude.com/docs/en/channels) · [Cloudflare Tunnel origin protocols](https://developers.cloudflare.com/tunnel/concepts/routing/) · [OAuth token introspection](https://www.rfc-editor.org/rfc/rfc7662)
