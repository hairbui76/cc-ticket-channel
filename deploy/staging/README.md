# Staging check per adapter

`staging-check.sh` runs one tiny ticket through one worker adapter against a throwaway broker, then
stops the adapter the way systemd does and checks that it left nothing behind. Use it on a worker
VM before the tmux-to-systemd cutover ([deploy/systemd/README.md](../systemd/README.md)), once per
adapter, with the same login the service will use.

```sh
TEST_DATABASE_URL=postgres://... deploy/staging/staging-check.sh ADAPTER [--fake] [--env-file FILE]
    [--model NAME [--effort LIST]] [--keep]
```

| `ADAPTER` | Runs | Actor | Real CLI |
| --- | --- | --- | --- |
| `claude` (`claude-worker`) | `ts/claude-worker.ts` | `staging-claude` | `claude` |
| `codex` (`codex-worker`) | `ts/codex-worker.ts` | `staging-codex` | `codex` (needs `setpriv`) |
| `gemini` (`gemini-worker`, `agy`) | `ts/gemini-worker.ts`, profile `agy` | `staging-gemini` | `agy` |

- `--fake` runs the fake CLI from `ts/testing/` (`fake-claude.ts`, `fake-codex.ts`, `fake-acp.ts`)
  under the real CLI's name, first on PATH. No login, no network, no account.
- Without `--fake` the real CLI runs on the machine's existing login, and the ticket costs one
  tiny request on that account.
- `--env-file FILE` (claude only, required without `--fake`): a file owned by you with mode 600
  holding `CLAUDE_CODE_OAUTH_TOKEN=...`, such as the actor's systemd env file. Only that line is
  read (the file is parsed, never sourced). The token is never printed; log tails replace it with
  `[redacted]`. A `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` in your shell is never passed on.
- `--model NAME` runs the ticket on that model. NAME is resolved in the model list the worker itself
  reports (from the CLI): the exact ID, else an ID or label equal to it, else the one ID or label that
  contains it, case ignored. No match or several matches fail before the ticket, with the list. The
  model is set as the desired model config of the staging actor on the throwaway broker only, never on
  a real actor, so the CLI's own settings and every production worker's model stay as they are.
- `--effort LIST` (with `--model`): efforts to try in order, comma separated, for example `low,medium`:
  the first one the model offers is used, and none fails before the ticket. After the ticket the check
  reads the model and effort the worker reports running and fails when they differ.
- `--keep` keeps the temp dir with `broker.log` and `worker.log`, and prints its path.

Run it from a checkout with `bun install --frozen-lockfile` done (for example `~/ctc-runtime` on
the commit you deploy). `TEST_DATABASE_URL` must name a PostgreSQL role that may `CREATE DATABASE`,
such as the test role in `~/.config/ticket-test/database-url`:

```sh
cd ~/ctc-runtime
export TEST_DATABASE_URL="$(cat ~/.config/ticket-test/database-url)"
deploy/staging/staging-check.sh codex
deploy/staging/staging-check.sh gemini                      # or: --model <name> --effort low,medium
deploy/staging/staging-check.sh claude --env-file ~/.config/ticket-channel/worker2-claude.env
```

## What it checks

Each step prints `PASS:`, `FAIL:`, `WARN:` or `INFO:`, and the last line is `RESULT: PASS` or
`RESULT: FAIL (n failed checks)`. On a failure the last lines of the worker and broker logs follow,
redacted.

1. A throwaway `tc_test_*` database, throwaway tokens for `staging-master` and the worker, and a
   broker on a free high port (never 8765).
2. The adapter comes online with the expected session kind (`claude`, `codex`, `gemini`).
3. With `--model`: the model (and effort) is set on the throwaway broker after the worker reported
   its models.
4. One ticket: "Reply with the single word PONG and nothing else. Do not edit any files and do not
   run any commands." It must end `done` within 5 minutes (`STAGING_TICKET_SECONDS`) with PONG in
   the result (with `--fake`: the fake's `Done` answer). The workspace must stay empty.
5. At least one `token_events` row for the ticket (rows, models and counts are printed).
6. With `--model`: the worker reports running that model and effort.
7. Clean stop: SIGTERM to the adapter alone, as systemd sends it; exit 0; a `session_released` event
   and no pin left; no process left from the adapter's session, its temp dir or (with `--fake`) the
   fake CLI's logged pids.

Exit status: 0 when everything passed, 1 when a check failed, 2 when it refused to start or the
usage was wrong. Timeouts: `STAGING_ONLINE_SECONDS` (120), `STAGING_TICKET_SECONDS` (300),
`STAGING_STOP_SECONDS` (40).

## What it touches

- A temp dir from `mktemp -d` (mode 700) for the keys, the database URL, logs, the workspace and the
  adapter's state (thread, session or state dir), all passed explicitly. Nothing is written in
  `~/.ticket-channel`. It lies in `$TMPDIR` (or `/tmp`), except for `claude`: its worker runs the
  sessions in the bubblewrap sandbox, where `/tmp` is empty and `~/staging` is hidden, so its temp dir
  lies in `~/.cache/ticket-staging/` (the run is sandboxed like production; `worker.log` names it).
  `STAGING_TMP_PARENT` overrides that parent for `claude` only (default `~/.cache/ticket-staging`; it is
  created with mode 700); for the other adapters it is ignored. Tests set it to a short path so the
  `ask_master` socket path stays under 107 bytes.
- The staging database URL and the throwaway tokens lie in `<temp dir>/state/secrets`, inside the
  worker's `--state-dir`, which the Claude sandbox hides from its sessions. For claude, every session
  starts through a small wrapper (`<temp dir>/bin/claude-session`) that tests, inside the sandbox,
  whether a canary file there, the database URL file or the key dir exists (existence only, nothing is
  read), and the check fails when a session could see them: `PASS: the staged session could not see
  the staging secrets`.
- A `tc_test_*` database created from `TEST_DATABASE_URL` and dropped at the end.
- The real CLI's own login and data when `--fake` is not given (`~/.codex`, the agy data, or the
  Claude token from `--env-file`, with the sessions in their own `CLAUDE_CONFIG_DIR` in the temp dir).
- An exit trap stops the adapter and the broker, kills anything left, drops the database and removes
  the temp dir, also on Ctrl-C and on failures.

## What it never does

- It never runs against production: before creating anything it compares `TEST_DATABASE_URL` (host,
  port and database name, or the exact text) with `~/.ticket-channel/database-url` and
  `~/.ticket-channel/database.url` (`STAGING_PROD_URL_FILES` overrides the list) and refuses when they
  match or when such a file exists but cannot be read. Those files are only read for this comparison,
  and no URL is ever printed.
- It never uses port 8765, the production broker, or a real actor's token or pin.
- It never logs in or out, never runs `claude login`, `codex login` or `agy` sign-in, and never
  changes `~/.claude`, `~/.codex` or the agy settings.
- It never passes a `TICKET_*` variable from your shell to the broker or the adapter.
- It never prints a token, a key or a database URL.

## Claude session sandbox

`sandbox-check.ts` is the staging step for the Claude worker's session sandbox (Goal 11 b,
`ts/claude-sandbox.ts`, [deploy/systemd/README.md](../systemd/README.md#claude-session-sandbox-goal-11-b)).
Run it on each worker VM, as the account the unit runs as, before deploying a worker with the sandbox:

```sh
cd ~/ctc-runtime
bun deploy/staging/sandbox-check.ts --cwd /absolute/project/dir \
    [--state-dir DIR] [--claude-home DIR] [--token-file FILE] [--hide PATH]... [--bwrap PATH]
```

Defaults follow the worker: `--cwd` `$TICKET_CWD` (else the current directory), `--state-dir`
`~/.ticket-channel`, `--claude-home` `<state-dir>/claude-worker-home` (it must exist: start the worker
once, or pass it), `--token-file` `$TICKET_TOKEN_FILE`.

1. `INFO:` the bwrap version, whether `/etc/apparmor.d/bwrap` exists and
   `kernel.apparmor_restrict_unprivileged_userns`.
2. `PASS:`/`FAIL:` the worker's own preflight. On `FAIL` the worker would exit 5; the reason names the
   path or bwrap's error (for example `setting up uid map: Permission denied` without the profile).
   The preflight proves the masks with **canary files only**: it creates a file with a random name
   (`.ticket-sandbox-canary-<random>-…`) in every hidden directory, next to every hidden file (masked the same
   way), in the system tmp dirs, the working directory and the config dir, checks inside the sandbox
   that each canary is invisible, readable and empty (a read error fails), readable or writable as it
   should be, that the probe exits 0, and removes every canary
   again, also when the check fails. Before it places new ones it deletes the canaries a killed check
   left behind: in those directories, only entries whose name starts with `.ticket-sandbox-canary-`
   and that are regular files or empty directories owned by the worker's uid (lstat, never through a
   symlink). It never opens or reads any other file but `~/.ssh/config` (for the github.com
   `IdentityFile`); building the layout only resolves and lstats each listed path, and lists the names
   in the home directory, the working directory and git dirs (and in the canary directories, to find
   stale canaries). A lookup error fails the check.
3. The layout: pinned directories, hidden directories and files, the config dir bound back in, the
   files kept in `~/.ssh`, the read-only paths and the placeholders.
4. From inside the real sandbox: whether this script's pid is visible in `/proc` (it must not be),
   whether the probe runs in its own pid namespace, and the names of the environment variables.
   Nothing is listed, `/proc` included.

It prints paths and variable names only: never a file's contents or an environment value. It leaves
no canary behind; the placeholders of missing startup files stay on the host as empty files or
directories (see deploy/systemd/README.md), and on the first run it creates `sandbox-empty` in the
state dir. It refuses (exit 1) while `~/.bash_profile` is missing but `~/.profile` or `~/.bash_login`
exists: create `~/.bash_profile` first (the worker itself creates it at start). Review the layout: a private path that is not hidden there
(a database URL outside `~/.config/ticket-test`, a key outside `~/.ssh`) is visible to every
session; add it with `--hide`. Exit
status: 0 when the sandbox works, 1 when it does not, 2 on a usage error.

## Session containment: real-binary check

Goal 14 wraps the Codex App Server and agy in a pid namespace
([deploy/systemd/README.md](../systemd/README.md#goal-14-deploy-order-session-containment), step 3).
The automated tests use fakes, so the operator runs the real binaries once inside the exact wrapper, as
`ubuntu`, with the real logins. Each command speaks JSON-RPC on stdio; type or pipe the lines, never
paste a token. The requests below are the ones the adapters send (`ts/codex-app-server.ts`,
`ts/gemini-worker.ts`).

**VERIFIED** against the real binaries on 2026-12-05 (worker1, as `ubuntu`, real logins, this exact
wrapper): codex-cli 0.173 `app-server` answered `initialize` (with `experimentalApi`) with a result
carrying `codexHome`, `platformFamily`, `platformOs`, `userAgent`; after `initialized`, `thread/start`
with `{ephemeral:true}` returned a thread id (notifications seen: `thread/started`,
`mcpServer/startupStatus/updated`, `account/updated`, `remoteControl/status/changed`). `agy acp`
`initialize` returned `protocolVersion` 1 and `agentCapabilities.loadSession` true (also `load_session`,
`promptCapabilities`, `sessionCapabilities` with resume/close/load/list). Canaries: a `setsid sleep`
beside codex and one beside agy were both gone after the wrapper ended, the uncontained control survived
(then was removed), and no bwrap was left behind. Re-run this only after upgrading either binary;
compare the replies with the keys above.

```sh
W="setpriv --pdeathsig KILL -- /usr/bin/bwrap --die-with-parent --unshare-pid --dev-bind / / --proc /proc --"
# Codex: initialize (as the worker does, opting in to the experimental API for dynamic tools), then thread/start
# (the reply carries a thread id; expect no error)
printf '%s\n' \
  '{"id":1,"method":"initialize","params":{"clientInfo":{"name":"ticket-channel","version":"0.2.0"},"capabilities":{"experimentalApi":true}}}' \
  '{"method":"initialized","params":{}}' \
  '{"id":2,"method":"thread/start","params":{"ephemeral":true}}' \
  | (cat; sleep 15) | $W codex app-server --listen stdio://
# agy: ACP initialize (expect a result with protocolVersion and agentCapabilities)
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false},"clientInfo":{"name":"ticket-acp-worker","version":"1"}}}' \
  | (cat; sleep 15) | $W agy acp --dangerously-skip-permissions --disable-telemetry
```

The worker sends `initialize` with `jsonrpc` for ACP and without it for the App Server, as above. It
reads only `agentCapabilities.loadSession` from agy's reply; the fakes answer
`{"userAgent": ...}` (Codex) and `{"protocolVersion":1,"authMethods":[],"agentInfo":{...},"agentCapabilities":{"loadSession":true,...}}`
(ACP); the real replies may carry more or other fields.

**The canary next to each binary:** start a detached sleep inside the wrapper beside the binary. It must
die when the wrapper ends (the binary exits when its stdin closes after 15 s; press Ctrl-C if it does not):

```sh
printf '%s\n' '{"id":1,"method":"initialize","params":{"clientInfo":{"name":"ticket-channel","version":"0.2.0"}}}' \
  | (cat; sleep 15) | $W sh -c 'setsid sleep 301 </dev/null >/dev/null 2>&1 & exec codex app-server --listen stdio://'
ps -eo pid,ppid,cmd | grep '[s]leep 301'    # prints nothing
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}' \
  | (cat; sleep 15) | $W sh -c 'setsid sleep 302 </dev/null >/dev/null 2>&1 & exec agy acp --dangerously-skip-permissions --disable-telemetry'
ps -eo pid,ppid,cmd | grep '[s]leep 302'    # prints nothing
```

Pass when each prints a successful reply (no `error`), the canary sleeps are gone, and `ps` shows no
leftover `codex`, `agy` or `bwrap` afterwards. Also try, inside the wrapper, a Codex `workspace-write`
command, and note anything that needed `sudo` (it fails by design). Record the outcome in the deployment
report; this check never touches production actors' state.
