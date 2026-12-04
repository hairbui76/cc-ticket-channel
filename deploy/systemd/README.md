# Run Ticket Channel workers with systemd

These user units replace the tmux launchers of the autonomous workers: `ticket-codex@` (Codex
App Server), `ticket-gemini@` (ACP: Antigravity or Gemini CLI) and `ticket-claude-worker@`
(headless Claude Code). Interactive Claude Code sessions that use the `channel.py` watcher, such
as the coordinator, stay where they are.

Do the cutover on each worker VM as its existing `ubuntu` account, one VM at a time. Keep the
existing credentials and logins: nothing here logs in or out.

## Goal 7 deploy order

1. **Broker first.** Deploy the broker with migration 9 (pin kind `claude`, table
   `released_sessions`) and restart it. `SELECT max(version) FROM schema_migrations` must return 9.
   Old adapters keep working against it; they just cannot release their pin.
2. **Plugin 0.9.0** on every machine with a Claude Code watcher. The installed plugin directory
   must contain `statusline.py` next to `channel.py` (see [Plugin files](#plugin-files)).
3. **Runtime.** Update `~/ctc-runtime` on each worker VM to the same commit and run
   `bun install --frozen-lockfile` there. The adapters run from it.
4. **Units and launchers** on each VM ([Prepare a VM](#prepare-a-vm)).
5. **Cutover**, one actor at a time ([Cut over one actor](#cut-over-one-actor)).

## Goal 8 deploy order (file leases)

Goal 8 adds no new process and no unit change. See [docs/leases.md](../../docs/leases.md).

1. **Broker.** Deploy the broker at the Goal 8 commit and restart it. Migration 10 runs at start: it adds the table `ticket_leases` and its partial index; existing rows are not touched. Check:
   - `SELECT max(version) FROM schema_migrations` returns 10;
   - `SELECT count(*) FROM ticket_leases` returns 0 (no ticket has a lease yet).
   The dashboard files are served by the broker, so the Leases tab comes with it.
2. **Plugin 0.10.0** on every machine with a Claude Code watcher. `channel.py`'s tools changed (`assign_task` takes `paths`; new coordinator tool `release_lease`), and so did the coordinator instructions. Restart those Claude Code sessions, or reconnect `plugin:ticket-channel:watcher` with `/mcp`, so the coordinator sees the new tools. Until then the coordinator assigns without paths, which never conflict.
3. **Runtime.** Update `~/ctc-runtime` to the same commit and run `bun install --frozen-lockfile`. The adapters did not change in Goal 8, so a running worker needs no restart.
4. **Post-checks.** In the dashboard, test with throwaway ticket IDs:
   - **Leases tab:** it loads (empty);
   - **Conflict:** assign a test ticket with `paths: ["tmp/lease-check/**"]` to one worker, then an overlapping one (`tmp/lease-check/a`) to another. The second gets a 409 with the holder and a suggestion;
   - **Release:** release the first lease from the Leases tab;
   - **Coordinator:** `list_workers` shows `leases` and `queue_depth`, and its `/mcp` `tools/list` includes `release_lease`;
   - **Clean up:** stop or acknowledge the test tickets.
5. **Rollback.**
   - **Broker:** deploy the previous broker commit and restart. Leave `ticket_leases` in place: the older code ignores it and simply assigns without lease checks. Do not drop the table.
   - **Plugin:** going back to 0.9.0 only removes `paths` and `release_lease` from the coordinator's tools.
   - **Upgrading again:** leases of tickets acknowledged in between are inactive; the others are enforced again.

## Goal 9 deploy order (dashboard and notifier)

Goal 9 has no migration, no plugin change (the plugin stays 0.10.0) and no unit change.

1. **Broker.** Deploy the broker at the Goal 9 commit and restart it. `SELECT max(version) FROM schema_migrations` still returns 10. The dashboard files are served by the broker, so the home links, the Overview token usage card, the app icon, the Workers card layout and the Settings header row come with it. The notifier fix is in the broker too: `worker_offline` counts from the later of the worker's last contact and the broker start, and any reconnect resets it, so a restart no longer reports workers that reconnect within the threshold.
2. **Runtime and plugin.** Nothing to do: no adapter, `channel.py` or other plugin file changed. Running workers and watchers need no restart.
3. **Post-checks.** Reload the dashboard (a hard reload, or close and reopen an installed home-screen app, picks up the new icon):
   - **Home:** the header icon and **Ticket broker** open Overview; on a phone, the app bar icon does;
   - **Overview:** the **Token usage** card shows today and 7 days, the two cost figures and the 7-day chart with its tooltip; **View usage →** opens Usage;
   - **Icon:** the tab shows the ticket icon, and `/dashboard/manifest.webmanifest` and the PNGs it lists load;
   - **Workers:** on a wide screen, at most 3 cards per row, with each section at the same height across a row;
   - **Settings → Notifications:** Cooldown, Max/min and **Save settings** sit in the Notification events header row;
   - **Notifier:** after the restart, no `worker_offline` notice arrives for workers that reconnected.
4. **Rollback.** Deploy the previous broker commit and restart. No data changed.

## Goal 10 deploy order (reassign, cancel, worker state)

Goal 10 has **migration 11**, **plugin 0.11.0** and adapter changes, but no unit change. See
[docs/leases.md](../../docs/leases.md#api) for `reassign_task` and `cancel_task`. Do the steps in
this order.

1. **Broker: stop it before migration 11 runs.** Migration 11 replaces the CHECK constraints on
   `tickets.status` and `ticket_leases.release_reason` to add `cancelled`. No old broker may
   serve the database while it runs or after it, because an old broker does not know `cancelled`.
   There is a single broker, so a normal restart is enough: it stops the old process, then the new
   one migrates at start. Do not start the new broker beside a running old one. Check:
   - `SELECT max(version) FROM schema_migrations` returns 11;
   - `SELECT count(*) FROM tickets WHERE status = 'cancelled'` returns 0;
   - the broker log has no migration error, and the dashboard loads.
   The dashboard files are served by the broker, so **Reassign…**, **Cancel ticket…**, the
   **Cancelled** chip and the stopped worker state come with it.
2. **Plugin 0.11.0 on master.** Master is the only Claude Code watcher. `channel.py` gains the
   coordinator tools `reassign_task` and `cancel_task` and their instructions. Update the plugin
   (`/plugin marketplace update cc-ticket-channel`, then update `ticket-channel@cc-ticket-channel`),
   then reconnect `plugin:ticket-channel:watcher` with `/mcp`, or restart that session. `/plugin`
   shows 0.11.0, and the coordinator's tools include `reassign_task` and `cancel_task`. The remote
   `/mcp` endpoint is part of the broker: after step 1 its `initialize` reports `0.11.0`.
3. **Runtime and adapters on each worker VM, while idle.** The adapters changed in two ways:
   - **Process tree:** they track each agent's process tree (`ts/proc-tree.ts`), so a stop also
     ends the agent's escaped descendants;
   - **Release reason:** they send `POST /v1/session/release` with `{"reason": "stop"}` on a clean
     stop (SIGTERM or SIGINT, exit 0) and `{"reason": "crash"}` after a crash or fatal error (Codex:
     its App Server died; Gemini: a fatal error). Claude releases only on a signal, so always as
     `"stop"`. Only `"stop"` makes the worker `stopped`. A crash, or a release with no reason, still
     frees the pin, but the worker stays `offline` and `worker_offline` can fire.

   Update `~/ctc-runtime` to the same commit and run `bun install --frozen-lockfile`. Then restart
   each adapter unit, one actor at a time:
   - **Idle first:** on the dashboard, check that the actor has no running ticket. If it has one,
     let it finish. A restart stops the running ticket as "worker stopped".
   - **Restart:** `systemctl --user restart ticket-codex@<actor>` (likewise `ticket-gemini@` and
     `ticket-claude-worker@`). The release frees the pin, and the new process pins a fresh session
     without an operator reset.
   - **Check:** the worker card is online again within seconds. This first restart is stopped by
     the **old** adapter, which releases with no reason. The broker counts that as a crash, so the
     card shows it briefly as offline, not as Stopped, and History says "released its session
     (crash, offline)". That is expected. Because the
     worker is idle and back within the threshold, no `worker_offline` notice is sent. From now on
     a restart shows "Stopped (session released)" briefly, and History says "(clean stop)".
4. **Post-checks** with throwaway ticket IDs:
   - **Reassign:** assign a test ticket with no paths to a busy worker, so it stays queued, and
     reassign it to another worker from the ticket detail. History shows `ticket_reassigned`, and
     the new worker runs it. A ticket with `paths` that overlap another worker's lease gets a 409
     with the conflicts. Do not force on production unless the operator asks for it;
   - **Cancel:** cancel a queued test ticket with a reason. It shows the `cancelled` pill and no
     Acknowledge button, the **Cancelled** chip counts it as today, and History shows
     `ticket_cancelled` (plus `lease_released (cancelled)` when it had paths). Its ID cannot be
     assigned again, so use a new ID for new work;
   - **Coordinator:** `list_workers` gives each worker `state` and `stopped_at`. A
     `reassign_task` or `cancel_task` on a running ticket is refused with 409;
   - **Worker state:** after `systemctl --user stop` of one idle worker unit (a new adapter now),
     its card and `/api/overview` show `state: "stopped"` with `stopped_at`, live, History shows
     "<actor> released its session (clean stop)", and no `worker_offline` notice is sent. After
     `systemctl --user start`, it is `online` again. Do not provoke a crash on production: a
     crash release reads "(crash, offline)" in History, and the card stays offline;
   - **No leftovers:** after that stop, no agent process is left without its adapter. Each
     adapter marks its agents with `CLAUDE_WORKER_SESSION_TAG` in their environment. This prints
     the marked processes whose parent is neither marked nor an adapter, so it prints nothing
     when all is well. A running adapter's own agents, such as an idle Codex App Server, are
     not listed:

     ```sh
     marked() { tr '\0' '\n' < "/proc/$1/environ" 2>/dev/null | grep -q '^CLAUDE_WORKER_SESSION_TAG='; }
     for p in $(pgrep -u "$USER" .); do
       marked "$p" || continue
       parent=$(ps -o ppid= -p "$p" | tr -d ' ')
       marked "$parent" && continue
       ps -o args= -p "$parent" | grep -q -- '-worker' && continue
       ps -o pid=,ppid=,args= -p "$p"
     done
     ```
   - **Notifier:** after the broker restart, no `worker_offline` notice arrives for workers that
     reconnected, and an outage that was already announced before the restart is not announced
     again (see the grace rule below).
5. **Rollback.**
   - **Broker:** stop the broker, deploy the previous broker commit, then start it. Leave migration
     11 and its constraints in place; never revert them by hand. Tickets cancelled in between stay
     `cancelled` (acknowledged, leases released with reason `cancelled`). The older code does not
     know that status: they may show oddly in its dashboard and lists, but they are finished and
     need nothing. Do not edit them.
   - **Plugin:** going back to 0.10.0 only removes `reassign_task` and `cancel_task` from the
     coordinator's tools. Reconnect with `/mcp`.
   - **Adapters:** the previous runtime commit works against either broker. Restart the units
     while idle, as in step 3. Against the Goal 10 broker, old adapters release with no reason, so
     each clean stop counts as a crash: the worker shows offline instead of Stopped, and a stopped
     worker with queued tickets is reported by `worker_offline` after the threshold.
   - **Upgrading again:** the new broker sees migration 11 as done and starts without migrating.

**Notifier behaviour (Goal 10).** The broker refreshes each connected watcher's `last_seen` every
60 s (one batched `UPDATE`, never two at once, 15 s statement timeout), so `worker_offline` counts
from `last_seen` again and its notice key is the same after a restart. A cleanly stopped worker
(release reason `"stop"`, `state: "stopped"`) is never reported. A worker that crashed (release
reason `"crash"` or none; it exits non-zero) still frees its pin, but stays `offline` and is
reported like any outage.

**The startup grace rule.** For 90 s after the broker starts, `worker_offline` is not judged for
a worker that may still be reconnecting: one never seen, one last seen within 10 s before the start
or later, or one last seen within 10 s of the last other actor (the broker went down under them
all). A worker last seen earlier on its own was already down before this broker started: it is
judged at once, so a restart loop cannot keep postponing its notice. The outage clock survives
restarts (an operator reset keeps the removed pin's `last_seen_at` in its `session_reset` event),
an outage announced before the restart is not announced again, and its back-online notice still
comes when the worker returns within the grace.

## Claude session sandbox (Goal 11 b)

From Goal 11 (b) on, the Claude worker (`ts/claude-worker.ts` with `ts/claude-sandbox.ts`) runs every
headless `claude -p` session inside [bubblewrap](https://github.com/containers/bubblewrap)
(`/usr/bin/bwrap`). The session keeps the host filesystem (`--bind / /`), so it works in the project
as before, but:

- **Hidden** (empty tmpfs; only the ones that exist): `~/.claude`, `~/.codex`, `~/.gemini`,
  `~/.ticket-channel`, the worker's `--state-dir`, `~/.config/ticket-channel` (the env files with the
  tokens), `~/.config/rclone`, `~/.gnupg`, `~/.cache/claude`, `~/.cache/claude-cli-nodejs`,
  `~/.cache/antigravity`, `~/.cache/rclone`, `~/agy-staging`, `~/staging`.
- **Hidden** (bound to `/dev/null`): every `~/.claude.json*` that exists when the session starts (the
  config, `~/.claude.json.backup` and backups such as `~/.claude.json.bak-20261204`), `~/.google_authenticator`, `~/.bash_history`, `~/.viminfo`, `~/.ssh/ticket_tunnel` and `.pub`,
  `~/.ssh/authorized_keys`, and `TICKET_TOKEN_FILE` when it lies outside the hidden directories.
- **Bound back in, read-write:** the sessions' `CLAUDE_CONFIG_DIR`
  (`~/.ticket-channel/claude-worker-home` by default).
- **Read-only:** `~/.local` (the `claude` binary), `~/.bun/bin`, `~/.gitconfig`, `~/.profile`,
  `~/.bashrc`, `~/.zshrc`, `~/.config/systemd`, `~/ctc-runtime`, `~/.ssh` (sessions push with
  `~/.ssh/github_ed25519` through `~/.ssh/config`; they cannot replace or delete the key, and ssh cannot
  add new hosts to `known_hosts`, which is fine: sessions push only to GitHub, whose host key is already
  there), and `~/.config/ticket-test` (the test DB URL). The masks inside `~/.ssh` stay in place.
- **Namespaces:** own PID (a fresh `/proc`: the worker and its environment are out of sight), IPC,
  UTS and cgroup; fresh `/dev`, empty `/tmp`, `/var/tmp`, `/dev/shm` and `/run/user` (no D-Bus or
  systemd user socket). The session dies with the worker (`--die-with-parent`).
- **Spawn:** each session is `bwrap <args> -- claude -p ...` (`sandboxArgs()` then the usual
  `headlessArgs()`), with the allow-listed environment below plus the worker's process-tree marker
  `CLAUDE_WORKER_SESSION_TAG`. On a stop or timeout the worker sends SIGTERM to the session's processes
  but **not** to the two `bwrap` processes (`ts/proc-tree.ts`): a TERM to bwrap would kill the whole
  sandbox at once and skip the session's grace. When the session exits, bwrap and every leftover in its
  pid namespace go with it; after the grace, the SIGKILL sweep also kills bwrap.
- **Environment:** an allow-list: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_*`, `TZ`,
  `TERM`, `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`, the proxy variables,
  `NODE_EXTRA_CA_CERTS`, plus `CLAUDE_CONFIG_DIR`, `TMPDIR=/tmp` and `DISABLE_AUTOUPDATER=1`. No
  `TICKET_*`, `SSH_AUTH_SOCK`, `DBUS_SESSION_BUS_ADDRESS`, `XDG_RUNTIME_DIR` or other token or key.

Everything else in the home directory stays visible and writable (other checkouts, ...). Check what a session sees on each VM with the staging step
([deploy/staging/README.md](../staging/README.md#claude-session-sandbox)).

**Prerequisite: the AppArmor profile for bwrap.** Ubuntu 24.04 sets
`kernel.apparmor_restrict_unprivileged_userns=1`, so an unconfined program may not create the user
namespace bwrap needs. bwrap works only with a local profile `/etc/apparmor.d/bwrap` that allows
`userns` for `/usr/bin/bwrap` (the one the Codex sandbox already uses); a copy of bwrap elsewhere fails
with `setting up uid map: Permission denied`. systemd's own sandboxing of user units
(`PrivateUsers=`, `ProtectHome=`, ...) fails silently for the same reason, so the units do not use it.
Check, as `ubuntu`:

```sh
ls -l /usr/bin/bwrap /etc/apparmor.d/bwrap
bwrap --bind / / --unshare-pid --proc /proc -- true; echo "exit $?"   # must print exit 0
```

If the profile is missing, install it as root (`/etc/apparmor.d/bwrap`, then
`apparmor_parser -r /etc/apparmor.d/bwrap`) before deploying the worker:

```
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,

  include if exists <local/bwrap>
}
```

**Preflight and exit 5.** At start, before it asks the broker anything, the worker runs the real
sandbox around a small probe (exit codes only) that uses canary files only: the worker creates a
random-named `.ticket-sandbox-canary-*` file in every hidden directory, next to every hidden file
(masked the same way), in the system tmp dirs, the project and the config dir, then checks inside the
sandbox that the hidden canaries are invisible or empty, the project's is readable, the config dir is
writable (and the write reaches the host), the read-only directories are not, the environment is
filtered and the worker is not in the sandbox's `/proc`. It removes every canary again, also on a
failure, and never opens, reads or lists a real file (it lists names only: in `HOME` for
`~/.claude.json*`, and in the canary directories for the stale sweep below). It also refuses a `claude`
binary that lies in a hidden path. When any of that fails it logs the reason and exits **5**
(`EXIT_SANDBOX_UNAVAILABLE`) without connecting or claiming. The unit does not retry it
(`RestartPreventExitStatus=3 4 5`): fix bwrap or the profile, then `systemctl --user start` the instance.

**Stale canaries.** A worker killed during its preflight can leave canaries behind. The next preflight
first deletes them: entries whose name starts with `.ticket-sandbox-canary-`, owned by the worker's uid,
and only regular files or empty directories (lstat, never following a link). It runs in every canary
directory, including the shared `/tmp`, `/var/tmp` and `/dev/shm`. Each VM runs one Claude worker per
uid, so no other preflight's live canaries are in the way; should two run at once, the other one's check
fails and it exits 5, so run them one at a time.

**`--no-sandbox`.** `TICKET_CLAUDE_SANDBOX=off` in the actor's env file (the launcher passes it
through; any value other than `on` or `off` exits 2), or `--no-sandbox` on the worker's command line,
runs sessions without the sandbox, as before Goal 11 (no preflight, the old environment minus
`TICKET_*`). These are the only two ways: a broken sandbox never falls back to them. Sessions then see
the whole home directory, including the other agents' logins, so the worker says so:

- the start log reads `Claude sandbox: off (--no-sandbox)` (or `TICKET_CLAUDE_SANDBOX=off`), and every
  session logs `WARNING: Claude session <id> runs WITHOUT the sandbox`;
- its model-config report carries `"sandbox": "off"` and `"sandbox_by": "flag"` or `"env"` (with the
  sandbox on: `"sandbox": "on"`). The broker does not keep these fields yet, so the dashboard card does
  not show them yet;
- once per worker start (its first connection, not on reconnects) it writes a chat reply to the
  operator, `WARNING: the Claude session sandbox is off on <actor> ...`, on the worker's dashboard
  chat. It is no Telegram notice: workers have no notice path yet.

Use it only to get a worker back while bwrap is being fixed, and remove it afterwards.

## Plugin files

`channel.py` imports `statusline.py`, `oauth.py` and `quota_probe.py` from its own directory. A
plugin directory without `statusline.py` fails at start with `ModuleNotFoundError: No module named
'statusline'`, and `/mcp` shows the watcher as failed. A marketplace install or update copies the
whole repository, so these files are there. If you copy files into a plugin directory by hand,
copy all of them together with `requirements.txt`, then check:

```sh
PLUGIN_DIR=/path/to/installed/ticket-channel   # the directory that holds .claude-plugin/plugin.json
ls "$PLUGIN_DIR"/channel.py "$PLUGIN_DIR"/statusline.py "$PLUGIN_DIR"/oauth.py \
   "$PLUGIN_DIR"/quota_probe.py "$PLUGIN_DIR"/requirements.txt
grep '"version"' "$PLUGIN_DIR"/.claude-plugin/plugin.json   # "0.11.0"
```

## Prepare a VM

1. **Linger**, so the user manager and its units run without a login session and survive logout:

   ```sh
   sudo loginctl enable-linger ubuntu
   loginctl show-user ubuntu -p Linger        # Linger=yes
   systemctl --user status >/dev/null && echo "user manager ok"
   ```

2. **setpriv.** Linux Codex workers need `setpriv` from util-linux on the unit's PATH, so the App
   Server dies with its adapter (`--pdeathsig KILL`). Without it the Codex worker refuses to start.

   ```sh
   command -v setpriv || sudo apt-get install util-linux
   ```

3. **Units and launchers.** The templates expect the launchers `ticket-codex`, `ticket-gemini` and
   `ticket-claude-worker` in `~/.local/bin`. Their sources are in `deploy/bin/`; keep the executable bit.

   ```sh
   cd ~/ctc-runtime
   install -d -m 700 ~/.config/systemd/user ~/.config/ticket-channel
   install -m 644 deploy/systemd/ticket-{codex,claude-worker,gemini}@.service ~/.config/systemd/user/
   install -m 755 deploy/bin/ticket-{codex,claude-worker,gemini} ~/.local/bin/
   systemctl --user daemon-reload
   ```

   If a VM already has a hand-made launcher with the same name that hard-codes an actor, broker or
   token path, keep a copy (for rollback) before replacing it.

4. **One env file per actor.** The instance name is the actor ID: for
   `ticket-codex@worker1-codex.service`, systemd reads `~/.config/ticket-channel/worker1-codex.env`.
   Create it with mode 0600 before putting anything in it:

   ```sh
   umask 077
   file=~/.config/ticket-channel/worker1-codex.env
   test -e "$file" || install -m 600 ~/ctc-runtime/deploy/env.example "$file"
   chmod 600 "$file"
   ${EDITOR:-nano} "$file"
   ls -la ~/.config/ticket-channel/
   ```

   `umask 077` comes first, so that anything the editor writes next to the file (a swap file, a
   backup or a temporary copy) is private too. After the editor exits, `ls -la` must show no such
   copies: remove any `.<actor>.env.swp`, `.<actor>.env.swo`, `<actor>.env~`, `#<actor>.env#` or
   `.<actor>.env.save` (`shred -u` where available, else `rm`). Do not leave the editor open in a
   shared tmux pane.

   Fill in the registered actor ID (the same as the instance), the broker URL, the existing token
   file and the absolute project directory. Use literal values: systemd does not expand `~` or `$HOME`
   inside an environment file. `TICKET_CWD` may contain spaces: the units pass it as `${TICKET_CWD}`,
   which systemd replaces with the exact value as one argument (`$TICKET_CWD` without braces would
   split it at whitespace; keep the braces if you edit a unit). Write it unquoted or in double quotes,
   for example `TICKET_CWD="/home/ubuntu/my project"`. For an ACP worker set `TICKET_AGENT_PROFILE=agy` or `gemini` to match
   the existing setup.

5. **Claude worker token.** A Claude worker needs `CLAUDE_CODE_OAUTH_TOKEN` (or `ANTHROPIC_API_KEY`
   for an API-key account): the existing login's token, in that actor's env file only.
   - Mode 0600, owned by `ubuntu`. Never in `~/.bashrc`, `~/.profile`, a unit file, a drop-in, a
     tmux command line or `systemctl --user set-environment`.
   - Type it with the editor, so it never reaches the shell history. Do not `cat` the file into a
     terminal you share.
   - The launcher exits 2 without it. The launcher and the worker never print it and never run
     `claude login` or `claude logout`. The worker passes it to each headless session, which runs
     with its own `CLAUDE_CONFIG_DIR` (`~/.ticket-channel/claude-worker-home` by default), so the
     interactive `~/.claude`, its plugins and its stored login are not used.

The templates set `NoNewPrivileges=yes`. If a VM's CLI needs a privileged sandbox helper, check
that first and add a drop-in with `NoNewPrivileges=no` for that instance only.

## Launchers

Each launcher takes its project directory from argument 1 (the units pass `${TICKET_CWD}`), with
`TICKET_CWD` as the fallback. The project directory must exist, and `TICKET_TOKEN_FILE` must name a
readable file. Missing or invalid values exit with status 2 before Bun starts. Relative paths
resolve from the launcher's starting directory, so use absolute paths in the env file.

| Environment variable | Applies to | Meaning |
| --- | --- | --- |
| `TICKET_ACTOR` | All | Required actor ID |
| `TICKET_BROKER` | All | Required broker URL |
| `TICKET_TOKEN_FILE` | All | Required path to the bearer's token file |
| `TICKET_CWD` | All | Project directory when argument 1 is absent or empty |
| `TICKET_COORDINATOR` | All | Defaults to `master` |
| `TICKET_RUNTIME` | All | Checkout containing the Bun scripts. Defaults to `$HOME/ctc-runtime` |
| `TICKET_TIMEOUT` | All | Optional ticket timeout in seconds, passed as `--timeout` |
| `CLAUDE_CODE_OAUTH_TOKEN` | Claude | Required: the existing login's OAuth token (or `ANTHROPIC_API_KEY` for an API key) |
| `TICKET_CLAUDE_SANDBOX` | Claude | Optional, `on` (default) or `off`: runs sessions without the bubblewrap sandbox ([Claude session sandbox](#claude-session-sandbox-goal-11-b)) |
| `TICKET_CODEX_SANDBOX` | Codex | Optional sandbox choice consumed by `codex-worker` |
| `TICKET_AGENT_PROFILE` | Gemini | Agent profile, `agy` by default or `gemini` |
| `TICKET_AGENT_CMD` | Gemini | Optional adapter command override. Passed through as one environment value |
| `TICKET_AGENT_USAGE_SECONDS` | Gemini | Optional interval in seconds for the profile's usage command |

The launchers change into `TICKET_RUNTIME` and `exec bun run <adapter>`. Bun forwards SIGTERM to
the adapter, which stops cleanly within the unit's 30 s `TimeoutStopSec`.

## How a unit behaves

- **Clean stop** (`systemctl --user stop`, or a restart): the adapter stops claiming, cancels the
  running ticket's agent (5 s grace, then SIGKILL of its process group), reports the ticket failed
  "worker stopped", releases its pin (`POST /v1/session/release`) and exits 0. The dashboard
  History shows "released its session (clean stop)". The next start pins a new session without an
  operator reset. Until then `list_workers` and the overview report the actor with `state:
  "stopped"` and `stopped_at` (Goal 10), and no offline notification is sent.
- **Failure:** `Restart=on-failure` retries after 10 s. An adapter that crashes (Codex: its App
  Server died; Gemini: a fatal error) still releases its pin, with reason `"crash"`: History shows
  "released its session (crash, offline)", the actor stays `offline` (not `stopped`), and
  `worker_offline` fires as for any outage. The retry pins a fresh session without a reset.
- **Exit 3** (the operator reset the pin) and **exit 4** (pinned by another session) are not retried
  (`RestartPreventExitStatus=3 4`). Resolve the pin on the dashboard, then
  `systemctl --user start` the instance.
- **Exit 5** (Claude worker only: the session sandbox is on but bwrap does not work) is not retried
  either (`RestartPreventExitStatus=3 4 5`). See [Claude session sandbox](#claude-session-sandbox-goal-11-b).
- `KillMode=mixed`: SIGTERM goes to the adapter only; whatever is left after 30 s is killed.

## Cut over one actor

Repeat for each autonomous actor on the VM, then check the dashboard before the next VM.

1. **Idle.** Check on the dashboard that the actor has no running ticket. If it has one, let it
   finish, or stop it (Stop gives "Stopped by operator").
2. **Stop the tmux launcher** (`tmux send-keys -t <session> C-c`, or `tmux kill-session -t <session>`).
   For a Claude worker that replaces an interactive Claude Code session, close that session too
   (`/exit`, then close its tmux window): its `channel.py` watcher holds the actor until it ends.
   Then wait until nothing runs as the actor any more. The launchers and the plugin pass the actor
   in `TICKET_ACTOR`, not on the command line, so check both the command lines and the environments;
   this prints nothing once they are gone:

   ```sh
   actor=worker1-codex
   pgrep -af -- "--actor $actor( |$)"
   pgrep -af "channel.py --actor $actor( |$)"
   for p in $(pgrep -f 'codex-worker|gemini-worker|claude-worker|channel\.py'); do
     tr '\0' '\n' < "/proc/$p/environ" 2>/dev/null | grep -qx "TICKET_ACTOR=$actor" &&
       ps -o pid=,lstart=,args= -p "$p"
   done
   ```

   **Remove any tmux autostart** for this actor before you enable its unit, so that tmux and systemd
   never run the same actor (the second one would exit 4 on the pin, or take it over after a reset):
   - an `@reboot` line in `crontab -l` that starts tmux or a launcher (`crontab -e` to delete it);
   - a tmux-resurrect or tmux-continuum setup that restores the worker session (`grep -n
     'resurrect\|continuum' ~/.tmux.conf ~/.config/tmux/tmux.conf`): set `@continuum-restore 'off'`
     or drop the session from the saved layout;
   - any other script that starts the launcher at login (`~/.profile`, `~/.bashrc`, a desktop
     autostart entry).
3. **Pin.**
   - An adapter already on Goal 7 code released its pin when it stopped: nothing to do.
   - An adapter on older code cannot release: press **Reset session** for the actor on the
     dashboard (Workers), or `POST /api/actors/<actor>/reset-session`. Otherwise the new unit exits 4.
4. **Start the unit**:

   ```sh
   systemctl --user enable --now ticket-codex@worker1-codex.service
   journalctl --user -u ticket-codex@worker1-codex.service -f
   ```

5. **Check** on the dashboard: the actor is online with the expected tag and client (Codex worker,
   Gemini worker or Claude worker), its account, and its model line (Codex: "Subagents: sol (…) ·
   terra (…)"; Claude worker: "Subagents: hard (opus, high) · bulk (sonnet, high)"). Send one small
   ticket and one chat message. Then `systemctl --user restart` the instance once: History must
   show "released its session (clean stop)" and the actor must come back online without a reset.

Per adapter:

- **Codex** (`ticket-codex@<actor>`, for example `worker1-codex`, `worker2-codex`, `master-codex`):
  every ticket now gets a fresh thread. The old `~/.ticket-channel/<actor>.thread` file is ignored
  and removed at start, unless the launcher passes `--reuse-thread`.
- **ACP** (`ticket-gemini@<actor>`, for example `worker1-gemini` with `TICKET_AGENT_PROFILE=agy`):
  every ticket gets a new ACP session; the old `.session` file is removed unless `--reuse-session`.
- **Claude worker** (`ticket-claude-worker@<actor>`): this replaces an interactive Claude Code
  session in tmux that ran the `channel.py` watcher for that actor. `channel.py` never releases
  its pin, so after `/exit` in that session (and the tmux session closed) always press **Reset
  session** before starting the unit. The pin kind changes from `channel` to `claude`.

## Roll back to tmux

1. `systemctl --user disable --now ticket-codex@worker1-codex.service` and wait until it is
   inactive. A Goal 7 adapter releases its pin on this stop.
2. If the pin is still held (for example after a crash or a timeout kill), press **Reset session**.
3. Start the previous launcher in tmux with the same login, for example
   `tmux new -d -s worker1-codex '~/.local/bin/ticket-codex ~/work'`, and check that the actor comes
   online. Restore the saved copy of a hand-made launcher first if you replaced it.
4. A Claude worker goes back to its interactive Claude Code session with the watcher (reset the
   pin first). Its env file can stay; nothing else reads it.
5. To drop systemd entirely on a VM: disable all instances, remove the unit files from
   `~/.config/systemd/user/`, `systemctl --user daemon-reload`, and optionally
   `sudo loginctl disable-linger ubuntu`.

The broker and migration 9 stay: old adapters ignore `released_sessions`, and the `claude` pin kind
is only used by the Claude worker. Roll the broker back only together with every adapter.
