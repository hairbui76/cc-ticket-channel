# Workers

English · [Tiếng Việt](workers.vi.md) · [README](../../README.md)

A worker is a program that takes tickets from the broker, runs an AI coding agent in a project folder and reports the result. There is one program (an *adapter*) per kind of agent:

| Adapter | Agent | Start with |
|---|---|---|
| `claude-worker` | Claude Code, headless (`claude -p`) | [Claude worker](#claude-worker) |
| `codex-worker` | Codex CLI, through the Codex App Server | [Codex worker](#codex-worker) |
| `gemini-worker` | Antigravity (`agy`) or Gemini CLI, through the Agent Client Protocol (ACP) | [Antigravity or Gemini worker](#antigravity-or-gemini-worker) |

An open Claude Code session can also be a worker, with the [plugin](coordinators.md#claude-code-plugin).

- [Add a worker](#add-a-worker)
- [How a worker handles tickets](#how-a-worker-handles-tickets)
- [Claude worker](#claude-worker)
- [Codex worker](#codex-worker)
- [Antigravity or Gemini worker](#antigravity-or-gemini-worker)
- [Session containment](#session-containment)
- [Fresh context for every ticket](#fresh-context-for-every-ticket)
- [Context size](#context-size)
- [Model and effort](#model-and-effort)
- [Subagents](#subagents)
- [Availability](#availability)
- [Account label](#account-label)
- [Stop, restart and exit codes](#stop-restart-and-exit-codes)
- [Run as a service](#run-as-a-service)

## Add a worker

1. **Create its ID and token.** On the dashboard: **Identities → New identity**, role worker; the token is shown once. Or on the broker host: `add-worker` ([command](install.md#docker)), which writes `<keys>/<id>.token` and needs a broker restart.
2. **Copy the token** to a private file on the worker machine, by default `~/.ticket-channel/<id>.token` (mode 0600).
3. **Clone this repository** there, install Bun and run `bun install --frozen-lockfile`.
4. **Install and sign in the agent** (Claude Code, Codex or `agy`), then start its adapter as below.

Settings every adapter takes:

| Variable | Flag | Meaning |
|---|---|---|
| `TICKET_ACTOR` | `--actor` | The worker's ID |
| `TICKET_BROKER` | `--broker` | The broker's URL, `http://127.0.0.1:8765` by default. Plain HTTP is accepted for localhost only; another machine needs HTTPS (or an SSH tunnel). |
| `TICKET_TOKEN_FILE` | `--token-file` | The token file |
| `TICKET_SOCKET` | `--socket` | A local Unix socket instead of a URL |
| | `--cwd` | The project folder the agent works in |
| | `--timeout` | Seconds per ticket |

Use one adapter per ID. Each worker handles one ticket at a time, unless a Claude or Codex worker is told to run [several](#several-tickets-at-once). Use separate worktrees when two workers edit the same repository.

## How a worker handles tickets

A new ticket is `queued`. The broker pushes only its ID and status; the worker calls `claim_task`, which moves it to `running` and returns the body (`claimed_now=true` the first time only). At the end the worker calls `finish_task` with `done` or `failed` and the result; sending the same result again is accepted.

- **Reconnects.** Queued tickets are pushed again when the worker reconnects; a ticket that was running comes back as a `recover` event. If the adapter stops after claiming a ticket, it reports that ticket as already claimed at the next connection. Inspect the logged thread and workspace before assigning the work again. There is no exactly-once guarantee for effects outside the broker, so check what was already done before running a ticket again.
- **Chat.** Chat, steer and stop during a ticket go to that ticket's thread or session. Workers take chat from any coordinator, and a message added to a running turn names its sender.
- **Questions.** Each agent gets an `ask_master` tool to ask the coordinator that owns the ticket ([docs/ask-master.md](../ask-master.md#the-worker-adapters)).
- **What a worker may read.** Its instructions say: Never read `~/.codex`, EXCEPT read-only access to installed skill and plugin content (`~/.codex/skills/**` and `~/.codex/plugins/cache/**/skills/**`). `auth.json`, sessions, history, `config.toml`, sqlite/logs and every other `~/.codex` path stay forbidden, as do `~/.claude` and `~/.ticket-channel`. Exception: a Claude worker's own auto-memory (`projects/*/memory/**` under its `CLAUDE_CONFIG_DIR`) is readable and writable; the ticket and the coordinator's guidance always win over memory, memory never holds secrets, and token files, credentials and the rest of that directory stay forbidden. Skills never widen a ticket: a skill that asks for brainstorming or questions is overridden by the ticket; headless tickets do not wait for an answer; use `ask_master` only as allowed.
- **Logins and quotas.** The broker stores no AI login and does not switch accounts when a quota runs out: each worker uses the login on its own machine.
- **Shared machines.** A worker running one coordinator's ticket can read files from another's (accepted: there is no per-identity sandbox).

## Several tickets at once

Claude and Codex workers only. With the default of 1, a worker handles its tickets one after the other.

| Variable | Flag | Default | Meaning |
|---|---|---|---|
| `TICKET_PARALLEL` | `--parallel` | `1` | How many of its tickets the worker runs at once, `1..4` |
| `TICKET_PARALLEL_MIN_FREE_MB` | | `3000` | Free memory (`MemAvailable`, MB) needed to start a second or further ticket |

- **Lanes.** Each running ticket has its own process, session and `ask_master` connection: a Claude ticket its own `claude -p` in its own sandbox, a second or further Codex ticket its own App Server, started for it and closed after it. Stop, timeout or a crash ends only that ticket. The sessions share the working directory; their instructions tell them to use a git worktree of their own.
- **Which ticket is next.** The oldest queued one that may run. A ticket stays queued while its `paths` overlap those of a running or an older queued ticket of this worker, or while the ticket it continues is not finished. Tickets without `paths` never wait for each other, so give `paths` to tickets that edit the same files.
- **Guard.** The first ticket always starts. A further one waits while free memory is too low, the 1-minute load is 1.5 x the CPUs or more, or a quota window of the account (Fable aside) is at 85% or more. Starts are about 10 seconds apart. Waiting tickets are looked at again when a ticket ends or arrives and every 30 seconds.
- **Chat.** A message with a ticket ID goes to that ticket. Without one it goes to the only running ticket; while several run, no session gets it and the worker answers with their IDs.
- **Codex's first App Server** lives as long as the worker. When it dies, its ticket fails, the other running tickets finish, and then the worker exits with code 1.

## When sessions die at start

When 3 tickets in a row fail because the agent's process ended within 15 seconds without any output, a Claude or Codex worker stops claiming and reports itself blocked (as a rate limit, with the reason and the last error line). It then tries one ticket every 5 minutes, and the other tickets stay queued. If none is queued after 5 minutes, the worker shows as available again and the next ticket you assign is the try. The first output of a session clears the block. A Codex turn that fails while its App Server lives (for example an expired login) does not count. A failed ticket's text includes the last line the process wrote to stderr.

A Codex worker keeps this count in `<thread-file>.starts`, because a dead first App Server ends the worker too. Delete that file and restart the worker to try at once; for Claude a restart is enough.

## Claude worker

`ts/claude-worker.ts` runs tickets in headless Claude Code sessions (`claude -p`). It needs Linux with [bubblewrap](https://github.com/containers/bubblewrap) (`/usr/bin/bwrap`) for its [sandbox](#sandbox), and a Claude Code login in the environment: `CLAUDE_CODE_OAUTH_TOKEN` (`claude setup-token` prints one) or `ANTHROPIC_API_KEY`.

```sh
bun run claude-worker --actor review --cwd ~/work [--timeout 1800] [--chat-idle 1800] [--stop-grace 5] \
  [--broker URL | --socket PATH] [--token-file PATH] [--claude COMMAND] [--state-dir DIR] [--claude-home DIR] [--no-sandbox] [--claude-arg ARG ...]
```

The worker passes the token to its sessions and never reads, prints or changes it, and nothing logs in or out. For a permanent worker use the launcher `ticket-claude-worker` from a [service](#run-as-a-service). Give each Claude worker on one machine its own `--claude-home` (`TICKET_CLAUDE_HOME` for the launcher); otherwise they share one Claude configuration directory.

**Sessions**

- **Fresh ticket session:** the worker starts `claude -p --input-format stream-json --output-format stream-json --verbose --session-id <new uuid> --dangerously-skip-permissions --agents <subagents> --strict-mcp-config`, with `--model` and `--effort` when the operator set them, and `--mcp-config <the ask_master relay>` just before `--strict-mcp-config` when the ticket's ask bridge is up, in `--cwd`. The ticket body is the first message. The worker joins turn results in arrival order with a `---` divider. For multiple results it keeps the newest text within 12,000 Unicode code points. The final turn's `is_error` decides whether a completed session reports done or failed.
- **Chat during a ticket** is written to that session's stdin as another turn. The session exits once a result arrives with nothing queued.
- **Chat while idle** starts a chat-only session that answers each message, kept until `--chat-idle` seconds pass without a message or a ticket starts. Its tokens have no ticket (chat/idle).
- **Scheduling tools** are denied in every headless session, including idle chat. The worker appends the deny list for `ScheduleWakeup`, `CronCreate`, `CronDelete`, and `CronList` after the extra Claude arguments. An option terminator passed as `--claude-arg=--` is a configuration error (exit 1) before the worker contacts the broker.
- **Stop** (the broker's stop event) and **timeout** (`--timeout`, default 1800 s) cancel the session: SIGINT, SIGTERM after half of `--stop-grace`, then SIGKILL. The worker reports the interruption reason first and appends any completed turn results, keeping the newest report text that fits within the same 12,000-code-point limit. This also applies when the worker shuts down. The Claude worker sends one timeout warning five minutes before the deadline, or at 70% of a timeout under ten minutes. On timeout it includes the last substantive report when available, keeping the tail if the report exceeds the result limit. A final success before the warning turn or cancellation keeps its successful result. Operator and coordinator messages are chat and do not cancel it.
- **No orphans.** Every session leads its own process group, and the whole group is SIGKILLed when its ticket or chat ends, so nothing it started outlives it.
- **Clean stop:** on SIGTERM or SIGINT the worker claims nothing more, cancels the running session, reports its ticket failed "worker stopped", calls `POST /v1/session/release` (best effort, 5 s) and exits 0. The broker then closes the worker's socket; that close is not taken for a reset.

**Isolated from your own Claude Code**

- Sessions run with `CLAUDE_CONFIG_DIR` set to a worker-owned directory, by default `<state-dir>/claude-worker-home` (mode 0700, never `~/.claude`).
  - The worker writes its `settings.json` itself: only `"attribution": {"commit": "", "pr": ""}`, so commits carry no attribution lines, and `autoCompactWindow` (see [Context size](#context-size)).
  - No key is copied from the user's settings: no `enabledPlugins` (no plugin is installed there either), no `hooks`, no `statusLine`, no `permissions` (the sessions skip them) and no `env` (the worker's environment is passed as is).
  - No credentials file is written or copied: Claude Code takes `CLAUDE_CODE_OAUTH_TOKEN` from the environment before any stored login.
  - `--strict-mcp-config` keeps out every MCP server except those given with `--mcp-config`, and the worker gives exactly one: the ticket's own `ask_master` relay (stdio server `ticket`, `bun ts/ask-relay.ts`). A chat session, or a ticket session whose ask bridge could not be set up, gets no `--mcp-config` and so no MCP server at all. The user's servers and plugin servers, the ticket-channel watcher among them, never start inside a session.
  - No `TICKET_*` variable of the worker reaches a session. The relay's own environment adds only `TICKET_ASK_SOCKET` and `TICKET_ASK_NONCE` (its bridge socket and the session's nonce), never the broker token.

### Sandbox

Every session runs inside bubblewrap (`/usr/bin/bwrap`, `ts/claude-sandbox.ts`): it keeps the host filesystem and the project, but the other agents' logins and the worker's tokens (`~/.claude`, `~/.codex`, `~/.gemini`, `~/.ticket-channel`, `~/.config/ticket-channel`, `~/.claude.json*`, every `~/.ssh` key but the GitHub push key, ...) are hidden; the shell startup files, git hooks and configs that run outside the sandbox are read-only; it gets its own PID namespace, an empty `/tmp` and an allow-listed environment. At start the worker proves the layout with canary files (a preflight) and exits 5 when the sandbox does not work; the unit does not retry exit 5. `TICKET_CLAUDE_SANDBOX=off` in the actor's env file (or `--no-sandbox`) is the emergency switch: sessions then see the whole home directory, and the worker warns in its log and on the dashboard chat. On Ubuntu 24.04 bwrap needs the AppArmor profile `/etc/apparmor.d/bwrap`. When the home has `~/.profile` or `~/.bash_login` but no `~/.bash_profile`, the worker creates a `~/.bash_profile` that loads that file, so login shells keep working as before.

If the worker exits with code 5 at start, its log says what is missing. The usual fixes on Ubuntu:

- `sudo apt-get install bubblewrap`
- the AppArmor profile for bwrap ([how](../../deploy/systemd/README.md#claude-session-sandbox-goal-11-b), "Prerequisite")
- a project folder that is not under `/tmp`, which is empty inside the sandbox

Details, everything that is hidden or read-only, and the remaining risks: [deploy/systemd/README.md](../../deploy/systemd/README.md#claude-session-sandbox-goal-11-b).

### Usage, quota and tokens

- **Usage windows** come from two places. The worker asks the API itself when it connects, every 10 minutes, on **Refresh** and after a quota error, so an idle worker is up to date too: one request with one output token to the Fable model, whose headers name the 5-hour, 7-day and weekly Fable windows. An account without Fable credits is asked through Haiku instead and shows Fable at 100%. `TICKET_FABLE_PROBE_SECONDS` sets the interval (`0` turns it off); it needs `CLAUDE_CODE_OAUTH_TOKEN` and is off with an API key. While a session runs, its stream's `rate_limit_event` updates the windows it names. They are sent as source `claude-statusline`.
- **Blocked:** an assistant `error: "rate_limit"` blocks the worker as a rate limit, or as a quota while a window is rejected. A rejected `rate_limit_event` blocks it as a quota until the window resets. `billing_error` and `account_on_hold` block it as billing until a turn works. A quota block also ends when the API answers that the account itself still has room (only one model was out). A quota without a reset time clears after `TICKET_CLAUDE_QUOTA_TTL_MINUTES` (default 60).
- **Tokens:** one `/v1/tokens` event per API call, with key `<session>:<message id>`, through the durable token queue (`CallTokens`). Claude Code prints an assistant line per content block with `stop_reason: null`; the lines of one message id are merged field by field (largest count) and sent once: at a line with a `stop_reason`, when the next message starts, or when the session exits (after stdout is drained, before the remainder).
  - The mapping: `input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens` (its 1-hour part from `cache_creation.ephemeral_1h_input_tokens`) and `output_tokens`; reasoning is not given.
  - On an API key, the session's cumulative `total_cost_usd` is also sent as cost deltas (`cost_source: "client"`).
- **Subagent tokens:** the stream carries only the main session's messages, so the rest of a session comes from the last result's `modelUsage`.
  - `modelUsage` is per model and cumulative for the whole session, covering subagents and auxiliary calls (the same calls as `total_cost_usd`).
  - What was not already reported per message is sent per model as `<session>:rest:<model>` when the session ends, clamped at zero, so nothing is counted twice.
  - A forwarded subagent message (`parent_tool_use_id` set) never counts per message.

## Codex worker

On the worker machine, install the Codex CLI and Bun, run `codex login`, and clone this repository. Then start the adapter from the repository:

```bash
bun install --frozen-lockfile
TICKET_ACTOR=review TICKET_TOKEN_FILE="$HOME/.ticket-channel/review.token" \
  bun run codex-worker \
  --cwd /absolute/path/to/worker-project
```

Leave this command running. For OAuth, set `TICKET_OAUTH_CONFIG` in place of `TICKET_TOKEN_FILE`. Linux Codex workers require `setpriv` from util-linux so the App Server dies if its adapter is killed.

**Threads.** The adapter starts one Codex App Server and opens a new persistent thread by default for each ticket. Chat and Stop target the current ticket's turn. Idle operator chat has a separate thread that accepts follow-ups for 30 minutes or until a ticket starts. Use `--reuse-thread` to opt into a single long-lived thread shared across tickets, with `--thread-file PATH` to override the file location. With reuse enabled, the adapter saves the ID after the first turn starts and exits if a saved thread cannot be resumed.

**Sandbox.** By default Codex runs in workspace mode: it writes only the working directory (`--cwd`), commands have no network access, and it never asks for approval. Add `--writable-root PATH` (repeatable) for other folders it must write, such as the shared `.git` of a worktree, and `--network on` for network access (loopback test servers, PostgreSQL). With `--sandbox full` (or `TICKET_CODEX_SANDBOX=full`) Codex runs with `danger-full-access`: no sandbox, full disk and network access, still without approval prompts. Use it only on a machine dedicated to the worker. `--writable-root` and `--network` are refused with `--sandbox full`. The worker logs the effective sandbox at start, for example `Codex sandbox: full (danger-full-access, network on)`, and a resumed thread switches to it.

**Time limits.** Each ticket has a 2700-second (45-minute) timeout by default. Set `--timeout SECONDS` to override it. The worker sends one warning five minutes before the deadline, or at 70% of a timeout under ten minutes. At the deadline it interrupts the turn and includes the last substantive report when available. A completed answer that wins the interrupt race keeps its normal result. Each App Server request times out after 60 seconds (`--rpc-timeout SECONDS`).

**Errors and stop.** On a clean stop the adapter gives the App Server up to five seconds to stop. An error running the ticket turn fails the ticket. A continuation that fails to resume opens a fresh thread. If the App Server process exits, the adapter reports the running ticket as failed, claims nothing more and exits with a non-zero status. It does not respawn the App Server.

**Chat and Stop.** An operator message sent while a ticket runs is added to the running turn (`turn/steer`). A message that arrives while the ticket is being claimed or the thread is being compacted is held and steered once the turn starts. A message about a different ticket is not steered. When no ticket runs, the adapter replies that there is nothing to steer. A stop request interrupts the turn, or skips it if it has not started, and reports the ticket as failed with "Stopped by operator".

### Two Codex accounts on one machine

Codex keeps its login, sessions and settings in one directory, `~/.codex` by default. Give every further account its own directory, inside `~/.ticket-channel` so that Claude sessions cannot see it:

```bash
install -d -m 700 ~/.ticket-channel/codex-home-review2
CODEX_HOME=~/.ticket-channel/codex-home-review2 codex login --device-auth
```

Then add `CODEX_HOME=/home/you/.ticket-channel/codex-home-review2` (an absolute path) to the env file of that worker, `~/.config/ticket-channel/review2.env`, and start its [service](#run-as-a-service).

The directory must already exist and be readable and searchable by the service user. Leave `CODEX_HOME` unset for workers that use `~/.codex`. If you copy settings from another account, keep storage overrides such as `sqlite_home` and `CODEX_SQLITE_HOME` unset or point them at account-specific paths. The Codex PID namespace shares the host filesystem. Use different Unix users if you need filesystem isolation between accounts.

[Codex App Server protocol](https://developers.openai.com/codex/app-server)

## Antigravity or Gemini worker

An ACP agent worker runs tickets with an agent that speaks the Agent Client Protocol over stdio. The default profile is Google's Antigravity CLI (`agy`). Gemini CLI with an API key is the alternative profile. The broker sees it as a Gemini worker either way: client `gemini-worker`, session kind `gemini`, usage source `gemini`.

**Set up an `agy` worker** (here with the ID `agy1`):

1. `agy` is installed at `~/.local/bin/agy` (it updates itself). Sign in once, in tmux: `agy acp --login` (a sign-in without a browser).
2. Create the worker ID and copy its token to `~/.ticket-channel/agy1.token` ([Add a worker](#add-a-worker)).
3. Write the account label shown on the dashboard to `~/.ticket-channel/agy1.account`, for example the email that `agy` shows as "Logged in as <email>". `agy` keeps no account file the worker can read, so without this label the dashboard shows no account.
4. Start the adapter and leave it running, by hand (in `tmux`, for example) or as a [service](#run-as-a-service):

```sh
TICKET_ACTOR=agy1 TICKET_BROKER=http://127.0.0.1:8765 \
  bun run gemini-worker --cwd /absolute/path/to/worker-project
```

Then check the dashboard:

- agy1 is online with the Gemini tag and the account label;
- it shows four usage windows, with the family in use limiting;
- its model select lists the models, with each model's own efforts;
- Refresh works.

**Profiles.** `--profile agy|gemini` (or `TICKET_AGENT_PROFILE`, default `agy`) picks one. `--agent-cmd "PROGRAM ARGS"` (or `TICKET_AGENT_CMD`) replaces its command. It is split like argv: no shell, `'…'` and `"…"` quoting, and an empty command is an error.

| Profile | Command | Identity on the dashboard | Usage | Models |
|---|---|---|---|---|
| `agy` (default) | `agy acp --dangerously-skip-permissions --disable-telemetry` | `TICKET_ACCOUNT`, else `~/.ticket-channel/<actor>.account` | `agy usage` | from ACP; `agy models` when ACP advertises none |
| `gemini` | `gemini --acp --approval-mode yolo --skip-trust` | the active email in `~/.gemini/google_accounts.json` | tokens only | from ACP; `-m MODEL` on a new process when set_model is missing |

- **`--dangerously-skip-permissions`** makes `agy` run every tool call without asking. That includes file edits and commands in the project folder and anywhere the agent can reach. `--disable-telemetry` stops its telemetry. Any `session/request_permission` that still arrives is answered with its allow option, chosen by kind (`allow_always` first, else `allow_once`). Use the worker only on a machine or folder dedicated to it.
- **Gemini CLI (the alternative).** Since 2026-06-18 it works only with a paid Gemini API key, Vertex AI or Code Assist Standard/Enterprise; a personal Google login no longer works. Put `GEMINI_API_KEY` (or the Vertex settings) in the worker's environment and set `TICKET_AGENT_PROFILE=gemini`. `--skip-trust` trusts the project folder for that run only.

**Usage**

The worker runs `agy usage` without a shell (20 s timeout, output capped) at connect, every `TICKET_AGENT_USAGE_SECONDS` (default 300) and on the dashboard's Refresh.

- Its rows are tab-separated: group, window, the **remaining** percent, and the reset time in UTC, for example `Gemini Models<TAB>Five Hour Limit Remaining<TAB>100%<TAB>2026-12-04T15:11:02Z`.
- They become up to four windows: `gemini_five_hour` and `gemini_weekly` ("Gemini · 5 hours", "Gemini · weekly"), and `other_five_hour` and `other_weekly` ("Claude/GPT · 5 hours", "Claude/GPT · weekly").
- The used percent is 100 minus the remaining percent. A 1970 reset time means none.
- **Only the family in use limits the worker.** The current model decides the family: a model with "gemini" in its ID or label is Gemini, any other model is Claude/GPT, and no known model counts as Gemini. The other family's windows are sent with `limiting: false`, so at 100% they only warn ("other_weekly 100% (not in use)"). The flags are sent again after every model change.
- A failure gives no windows and one warning line in the worker log, with emails and tokens redacted. It never blocks the worker. Failures include not being signed in, a nonzero exit, a timeout and output that cannot be parsed.
- Quota and rate-limit errors from prompts still block, and clear after the error's hint or `TICKET_GEMINI_QUOTA_TTL_MINUTES` (default 60). A rate limit clears after its hint or 10 minutes. A billing block lasts until a prompt succeeds or the worker restarts.

**Models**

The worker takes what the agent advertises, in this order:

1. ACP config options of category `model` (and `thought_level` as the effort), set live with `session/set_config_option` and applied to every new session before its prompt;
2. the session's `models`, set live with `session/set_model` while it works and applied to every new session;
3. for `agy`, the output of `agy models` when ACP advertises none.

Without a live switch the change is reported as applying on restart. The Gemini profile restarts with `-m MODEL`. `agy acp` has no model flag, so for `agy` the worker starts a new ACP session and reports the model the agent says it runs.

With the `agy` profile it runs a ticket's `tier` with the operator's agy tier mapping, and an explicit `model` and `effort` from the agy allow-list (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `claude-opus-5-5`, `claude-sonnet-5-5`; `xhigh` only for `gemini-4-*`); the Gemini CLI profile runs its own default model. With the `agy` profile this worker gives its agent an `ask_master` tool too, with limits: it is an MCP server passed in `session/new` (the agent sees `mcp_ticket_ask_master`), `toolSummary` is ignored, it is not offered in `--reuse-session` mode, and the Gemini CLI profile has none ([docs/ask-master.md](../ask-master.md#the-worker-adapters)).

**Sessions, chat and stop**

Each ticket is one prompt, and its result is the agent's last message.

- **Fresh session per ticket (default).** Tickets run in a new ACP session (`session/new`) inside the same long-lived agent process. Any old `~/.ticket-channel/<actor>.session` file is ignored and removed at start. Pass `--reuse-session` to keep a single long-lived session across tickets and restarts (`session/load` when `initialize` advertises `loadSession`, saved in `--session-file`).
- **Chat.** ACP cannot add input to a running prompt, so operator chat during a ticket is queued as the next prompt in that ticket's session. Chat while idle starts a fresh chat-only session that is kept for follow-up chat until 30 minutes idle (`--chat-idle SECONDS`, default `1800`) or until a ticket starts, then dropped (its tokens are reported with `ticket_id: null`).
- **Clean stop (`SIGTERM`/`SIGINT`).** The worker stops claiming new tickets, sends `session/cancel` to any running prompt (5 s grace, then `SIGKILL` of the agent's process group), reports the running ticket failed `"worker stopped"`, calls `POST /v1/session/release` (best effort, 5 s), stops and reaps the agent process group so no orphan survives, and exits 0.
- **Resets, crashes, and timeouts.** Session resets give exit 3 and pinned-out sessions exit 4 (without releasing). Unknown notifications and requests are logged once and ignored. If the agent process exits unexpectedly it is restarted with backoff (a running ticket fails). Each ticket has a 45-minute timeout (`--timeout`, default 2700 s); `BLOCKED:` answers, refusals and errors fail the ticket. A timeout or operator stop sends `session/cancel`. If the prompt does not end within `--cancel-grace`, the worker kills the agent process group and restarts it. On timeout, agy includes its last substantive assistant message when available. ACP cannot deliver a warning during an active prompt, so agy skips the mid-turn warning.

## Session containment

This applies to the Codex and the ACP workers. The Claude worker has its own, stricter [sandbox](#sandbox).

On Linux the Codex App Server runs inside a bubblewrap pid namespace: `setpriv --pdeathsig KILL -- /usr/bin/bwrap --die-with-parent --unshare-pid --dev-bind / / --proc /proc -- codex app-server --listen stdio://`. Background processes that a session detaches (`setsid`, `nohup`, a double fork) stay inside the namespace, so a **Stop** or a ticket **timeout** kills them with the rest of the session's tree, and they die with the agent or the worker. The ACP agent is wrapped the same way; its command there is `agy acp --dangerously-skip-permissions --disable-telemetry`. Design and evidence: [docs/design/g13-session-containment.md](../design/g13-session-containment.md).

- **What it does not do.** It masks no files: the session sees the same filesystem, network and credentials (`--dev-bind / /`). It is not a security boundary.
- **When cleanup runs.** On Stop and on timeout only. After a normal ticket end, a detached process stays alive until the agent restarts. (The tool runners of Codex and `agy` normally clean up a detached child themselves when the tool call ends; containment catches processes that escape that cleanup.)
- **`sudo` and setuid programs do not work inside**, because the session runs with no-new-privileges. The systemd units already set `NoNewPrivileges=yes`.
- **Exit 5.** At start the worker runs a preflight (a new pid namespace, and a detached canary that must die with the wrapper). If bwrap is missing, its AppArmor profile is absent, or the check fails, the worker logs the reason and exits 5. The unit does not restart on 5. The worker never falls back to an uncontained agent.
- **Emergency switch.** `TICKET_SESSION_CONTAINMENT=off` (in the actor's env file) or `--no-containment` runs the agent uncontained. The worker logs `WARNING: session containment is off ...` at start and posts it once to the dashboard chat. Remove the switch to contain again.
- **Residual escapes.** A deliberate escape still works through the user manager (`systemd-run --user` over D-Bus) or `ssh localhost`. `crontab` and `at` are blocked by no-new-privileges.

## Fresh context for every ticket

Adapters start each ticket in a new agent context by default. For fix rounds that should keep the context, see [Continue a ticket](coordinators.md#continue-a-ticket).

| Adapter | Per ticket | Idle chat | Keep one long-lived context instead |
| --- | --- | --- | --- |
| Codex (`codex-worker`) | a new persistent thread in the one App Server | its own thread, kept 30 minutes or until a ticket starts | `--reuse-thread` (`--thread-file PATH`) |
| ACP (`gemini-worker`) | a new `session/new` in the one agent process | its own session, kept 30 minutes or until a ticket starts | `--reuse-session` (`--session-file PATH`) |
| Claude (`claude-worker`) | a new `claude -p` process with a new `--session-id` | its own `claude -p` process, kept `--chat-idle` seconds or until a ticket starts | none |

Idle chat tokens are reported with `ticket_id: null` (chat/idle). The old `.thread` and `.session` files are ignored and removed unless a reuse flag is set.

## Context size

Sessions compact before their context grows past these sizes (tokens). An empty or unset value is the default; anything else must be decimal digits in range, or the worker exits at start with an error.

| Variable | Default | Range | Meaning |
|---|---|---|---|
| `TICKET_CLAUDE_AUTOCOMPACT_WINDOW` | `150000` | `100000..1000000` | Claude worker: `autoCompactWindow` in the worker's `settings.json`. `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (which would override it), `DISABLE_AUTO_COMPACT`, `DISABLE_COMPACT` and `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` never reach a session. |
| `TICKET_CODEX_AUTOCOMPACT` | `150000` | `100000..1000000` | Codex worker: `model_auto_compact_token_limit` in every thread's config (thread/start and thread/resume). |

agy and Gemini CLI sessions have no such setting.

**Measured compaction trigger (Claude).** Claude Code compacts at about the window minus a reserve of roughly 30K tokens, not at the window itself: with a window of 100000 a session compacted at about 68K context (measured 2026-12-14). At the 150000 default expect compaction around 115K to 120K. Pick the window as the context you accept plus about 30K.

## Model and effort

Each worker card on the dashboard's Workers tab has **Model** and **Effort** selects. They list what that worker reported, and **Default** means the client's own setting. Admins change them there (`PUT /api/workers/<id>/model-config {"model", "effort"}` with the dashboard session).

- Coordinators see each worker's `model_config` in `list_workers` but cannot change it, because the pool is shared. Per ticket they use `tier`, `model` and `effort` ([Assign a ticket](coordinators.md#assign-a-ticket)).
- The broker operation `set_worker_model` does the same for admins only; no client tool offers it. It accepts only the allow-listed pairs: `claude-sonnet-5-5` medium, `claude-opus-5-5` medium or high, `sol-latest` medium or high; on an agy worker `gemini-4-neon` medium or high, `claude-sonnet-5-5` high.
- The choice is validated against the worker's last report. Without one the answer is 409 "worker has not reported its models". An unknown model or effort is 400.
- Every change is audited as `model_config_set`.
- The broker keeps the choice across restarts. It pushes the choice to the worker when the choice changes and whenever the worker reconnects. The worker applies it and reports back.
- The card's note ends with "· set by \<admin ID\>" when an admin used `set_worker_model` ("· set by master" on a change a coordinator made in an old version).

How each client applies it:

| Client | Applies | How |
|---|---|---|
| Claude worker | next ticket or chat | every new session starts with `--model` and `--effort`; the worker reports the aliases and catalog of Claude Code 2.1.336, the same list as `channel.py` |
| Codex worker | next turn | the model and effort go into the next `turn/start` (models from the App Server's `model/list`) |
| ACP agent worker (Antigravity or Gemini CLI) | live | the agent's ACP config options (model and thought_level, so it can have an effort) with `session/set_config_option`, else `session/set_model`, applied to every new ticket/chat session and after every restart. Without a live switch it applies on restart: Gemini restarts with `-m`, and `agy` (no model flag) starts a new session and reports what the agent runs. |
| Claude Code watcher | next session | `channel.py` writes `model`, plus `modelSettings["<canonical model id>"].effortLevel`, into `~/.claude/settings.json` (`$CLAUDE_CONFIG_DIR/settings.json` or `TICKET_CLAUDE_SETTINGS` if set). It writes atomically, keeps other keys, saves a timestamped `.bak-` copy (the newest 5 are kept), and does not overwrite a file Claude Code changed meanwhile. It takes effect when the Claude Code session restarts. Default (null) leaves the file as it is. |

Statuses:

- `in_sync`: the worker runs the chosen config, or there is no choice.
- `pending`: the choice is not applied yet.
- `restart`: the choice is saved but takes effect in the next session (Claude).
- `unsupported`: the client does not apply pushed configs (an older client).
- `offline`: the worker is not connected.

A coordinator that runs Claude Code through the plugin has a card too, so you can fix its model there, for example Opus with effort high.

## Subagents

Model-config reports carry `subagents: [{role, model, effort}]` (at most 8). The broker stores them and shows them in `GET /api/model-config` and, read-only, in `list_workers` `model_config.subagents`:

- **Claude:** `hard` (Opus, effort high) and `bulk` (Sonnet, effort high), passed to every session with `--agents`;
- **Codex:** `multi_agent_v2` with the newest Sol at effort medium and the newest Terra at effort high, resolved from `model/list` at start; the main model is unchanged;
- **ACP:** none.

Codex CLI 0.173.0 enables `features.multi_agent_v2` in the thread configuration. The adapter discovers the newest available Sol and Terra IDs from `model/list` and supplies role files with effort medium and high respectively. A missing family is omitted. With `--reuse-thread`, roles are declared when the thread opens and the selected models for those roles refresh as the catalog changes. The main model and effort still come from the worker's main settings or dashboard override.

## Availability

The broker never gives new work to a worker that cannot do it. A worker is **unavailable** when it is offline (not connected and without a session pin), when its client reports it blocked, or when a quota window other than a Fable window is at 100% and has not reset yet. A window whose reset time has passed counts as reset. A Fable window at 100%, usage older than 6 hours and no usage report yet are only warnings.

- **Blocked.** Usage reports may carry `"blocked": {"reason": "credits" | "billing" | "quota" | "rate_limit", "message", "since"}`, sent in every report until it clears. The Codex worker sets it when a turn fails for credits, billing, quota or rate limit; credits and billing clear when a turn completes: a ticket's, or the tiny turn the worker tries itself every 30 minutes and on **Refresh** while it is blocked. A ChatGPT Team workspace also says "out of credits" when a plan window is used up; with a window at 95% or more the worker reports `quota` instead, and is back when that window resets. Any other quota or rate-limit block clears once every window is back under 100%. The Claude watcher sets `quota` when the Fable probe gets a general 429 rejection and clears it on a successful probe or status line headroom; a rejection for the Fable model alone becomes the Fable window at 100%, not a block.
- **`list_workers`** shows for each worker `available`, `reason` (for example `out of credits since 2026-12-04T04:17Z` or `quota five_hour 100% until 2026-12-04T06:31Z`), `kind`, `until`, `since`, `warnings` and a short usage summary. Check `available` and `reason` before assigning.
- **`assign_task`** refuses a new ticket for an unavailable worker with `409 worker unavailable: <reason>`. `force: true` assigns anyway and records an `assign_forced` event with who forced it; use it only on the operator's explicit instruction. Retries of an existing ticket and running tickets are not affected. Assigning to a worker that has never connected is refused too, unless forced.
- **Dashboard.** Worker and Accounts cards show a badge ("Unavailable: out of credits", "Quota reached until 14:20") and the warnings. In the New ticket form an unavailable worker is greyed with its reason; choosing it offers **Send anyway**, which sends `force: true` (`POST /api/tickets`). Forced assignments appear as `assign_forced` in History.

A worker that is offline can therefore not get new work, but it keeps the tickets it already has and receives them when it comes back.

## Account label

The dashboard shows which account each worker runs under. The label is never a token or key, and it is left out unless it is 1 to 200 printable ASCII characters. The first of these that exists is used:

| Client | Order |
|---|---|
| Claude Code plugin | `TICKET_ACCOUNT`; the first line of `~/.ticket-channel/<actor>.account`; the legacy shared `~/.ticket-channel/account`; the email address from `~/.claude.json`; "API key" when `ANTHROPIC_API_KEY` is set |
| `claude-worker` | `TICKET_ACCOUNT`; `~/.ticket-channel/<actor>.account` |
| `codex-worker` | `TICKET_ACCOUNT`; `~/.ticket-channel/<actor>.account`; "API key" in API-key mode; the email of the login in `$CODEX_HOME/auth.json` (default `~/.codex/auth.json`) |
| `gemini-worker` | see the [profiles table](#antigravity-or-gemini-worker) |

- Set `TICKET_ACCOUNT_FILE` to use another file (for the plugin: in place of both files).
- Use the file when the session signs in with a long-lived token: a watcher reconnected with `/mcp` reads it again, but cannot see a new environment value. An invalid file is skipped with a warning. The label goes in the `X-Ticket-Account` header of each WebSocket connection.
- The Codex worker never reads the shared `~/.ticket-channel/account`, which holds the Claude account when both run on one machine. It reads the email from the ID token for display only and never sends or logs a token.

## Stop, restart and exit codes

The broker *pins* an ID to the first session that connects with it, so two processes cannot act as the same worker.

**Clean stop and release.** On SIGTERM or SIGINT every adapter stops claiming, cancels or kills the running ticket's agent (5 s grace, then SIGKILL of its process group), reports the ticket failed "worker stopped", calls `POST /v1/session/release` with its session headers (best effort, 5 s) and exits 0.

- **Ownership:** the broker releases the actor's pin only if it belongs to the calling session (otherwise 409).
- **Running tickets:** a ticket still running at that point is marked failed "worker stopped (session released)", as a pin reset does.
- **Audit:** the broker writes `session_released` and answers `{released: true}`.
- **Afterwards:** the released session can never pin again (409, even after a broker restart), but a new process pins without an operator reset.
- **Notifications:** the worker stays quiet for notifications until it pins again.

An adapter that stopped this way can simply be started again. After a kill or a crash that left the pin behind, press **Reset session** on the worker's card (`POST /api/actors/<id>/reset-session`) and start it again.

A coordinator can do the same with the `reset_worker` tool, within limits: the worker is offline and has been away for at least 2 minutes (with the broker up that long too), and any ticket still running on it is the coordinator's own. That ticket is marked failed. A live worker, or one with someone else's running ticket, stays the admin's to reset.

| Exit code | Meaning |
|---|---|
| 0 | Clean stop |
| 2 | A launcher found a missing or invalid setting |
| 3 | An admin reset the session. The running ticket is interrupted and the broker marks it failed. |
| 4 | The ID is pinned to another session (409) |
| 5 | The [sandbox](#sandbox) or the [containment](#session-containment) does not work |

After 3 and 4 the adapter does not reconnect and does not release the pin; restart it to pin a new session. A Claude Code watcher in the same situation stops reconnecting and its tools report that the session must be restarted.

**No orphans.** Per-ticket agent processes (each Claude session, and anything an adapter starts per ticket) run in their own process group and are killed and reaped when their ticket ends (done, failed, stopped, timeout) or the adapter exits. Long-lived App Server and ACP processes die with their adapter (on Linux through `setpriv --pdeathsig`).

## Run as a service

`deploy/systemd/` has `ticket-codex@.service`, `ticket-gemini@.service` and `ticket-claude-worker@.service`.

- **Units:** `%i` is the worker's ID. Each reads `%h/.config/ticket-channel/%i.env` and runs the matching launcher from `deploy/bin/` (installed in `~/.local/bin`). They have `Restart=on-failure`, `RestartPreventExitStatus=3 4 5`, `KillMode=mixed` and `TimeoutStopSec=45` (a session release may retry a busy broker for 30 s), and log to the journal.
- **Launchers:** each checks its environment (exit 2 when a value is missing), changes into `TICKET_RUNTIME` and `exec`s Bun, so the adapter receives SIGTERM itself.
- **Environment:** `TICKET_ACTOR`, `TICKET_BROKER`, `TICKET_TOKEN_FILE`, the project directory (`TICKET_CWD` or argument 1), and optionally `TICKET_RUNTIME` (the checkout of this repository, `~/ctc-runtime` by default) and `TICKET_TIMEOUT`. The Claude launcher also requires `CLAUDE_CODE_OAUTH_TOKEN`, the existing login's token (or `ANTHROPIC_API_KEY`), from the private systemd environment file (mode 0600); never put it in `~/.bashrc`.
- **Set it up:** [Prepare a VM](../../deploy/systemd/README.md#prepare-a-vm) (`loginctl enable-linger`, `setpriv`, the env files), [the launchers](../../deploy/systemd/README.md#launchers) and [how a unit behaves](../../deploy/systemd/README.md#how-a-unit-behaves). The same runbook covers moving a worker from tmux to systemd and back.
