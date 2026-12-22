# Run Ticket Channel workers with systemd

These user units replace the tmux launchers of the autonomous workers: `ticket-codex@` (Codex
App Server), `ticket-gemini@` (ACP: Antigravity or Gemini CLI) and `ticket-claude-worker@`
(headless Claude Code). Interactive Claude Code sessions that use the `channel.py` watcher, such
as the coordinator, stay where they are.

Do the cutover on each worker VM as its existing `ubuntu` account, one VM at a time. Keep the
existing credentials and logins: nothing here logs in or out.

The goal sections below record each deploy as it was done. Since multi-coordinator wave 1
([its runbook](../../docs/deploy/2026-12-20-multi-coordinator-wave1.md)), three things in them read
differently today: the dashboard signs in with an **admin** token (`add-admin`), not the coordinator's;
`set_worker_model` is **admin only** (coordinators choose per ticket with `tier`, `model`, `effort`),
so a post-check that runs it "from master" is refused now (403, or no such tool); and an `ask_master` answer reaches the
agent as `Answer from the coordinator that owns this ticket (question N):`.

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
     ends the agent's escaped descendants. From Goal 11 on, each adapter makes itself a child
     subreaper (`prctl(PR_SET_CHILD_SUBREAPER)`), so a process an agent detaches with `setsid`,
     `nohup` or a double fork is reparented to the adapter, and the tree is a walk down the parent
     links from the adapter (`/proc/<pid>/task/*/children` and `stat` only). No adapter reads another
     process's `/proc/<pid>/environ`. If the prctl fails, the adapter logs it once and goes on with
     the walk alone. The adapter never signals a process unless it is provably part of an agent's
     tree: every process the adapter spawns is registered with its kind (an agent session, or a
     helper such as `agy usage`), and an orphan the adapter adopted counts as an agent's only if a
     scan saw it in that agent's tree before (a sweep runs every second while an agent runs, at every
     stop, and in the Claude worker at every turn result), or if it is still in the session the
     agent's leader created while that leader holds its pid. Anything else (a helper and its
     children, or a process that left the session before any scan saw it) is left alone, logged once
     as `[proc-tree] Leaving pid N (comm) alone: ... cannot be attributed to a session`. Every zombie
     child of the adapter that Bun did not spawn itself (a registered pid, or one Bun holds a pidfd
     for) is reaped, so repeated cancels leave no zombies behind;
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
   - **Mixed versions:** until every adapter runs the new version, an **old** adapter's clean stop
     (its release has an empty body) counts as a crash. So restart **all** adapters onto the new
     version, each while idle, in one go; do not leave old adapters running. One false
     `worker_offline` ("offline") notice per old adapter is still possible, when its worker has
     queued work and does not come back within the threshold (for example a unit that fails to
     start). It needs nothing beyond getting the unit running; the back-online notice follows.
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
or later, one last seen within 10 s of the last other actor (the broker went down under them
all), or one that is the only actor ever seen (a lone watcher). A worker last seen well apart from
another actor was already down before this broker started: it is judged at once. Each outage
period gets the grace **once**: the broker records it as an `offline_grace` event (data `actor`,
`since`: the period's start, its `last_seen`), and a later start judges the same period at once.
So a restart loop cannot keep postponing a notice: it comes at most one grace plus one scan after
the threshold. The outage clock survives restarts (an operator reset keeps the removed pin's
`last_seen_at` in its `session_reset` event), an outage announced before the restart is not
announced again, and its back-online notice still comes when the worker returns within the grace.
`offline_grace` rows appear in History as "<actor>: offline grace granted for the outage since <time>"
(from Goal 11 on; before, as raw data); they need nothing.

**Goal 11 hardening (no migration; see [Goal 11 deploy order](#goal-11-deploy-order)).**
- **Lock order:** every transaction that can lock more than one ticket row (every Code Mode batch,
  of the coordinator or a worker, at its start; every coordinator ticket write; a reset or release
  that fails a worker's running tickets) takes the lease lock before its first ticket row. Batches
  therefore take turns; a single `claim_task` or `finish_task` does not wait for that lock.
- **Disconnects:** the disconnect write has the heartbeat's 15 s statement timeout. The notifier
  waits for a pending disconnect write at most 30 s, then judges the outage from the last
  `last_seen` it has; the late write landing afterwards is not taken for a reconnect.
- **Retries:** a notice whose event is switched off is neither sent nor retried. A failed
  `worker_offline` notice is retried only while its outage lasts with work queued; an outage whose
  notice went out stays announced while it lasts.
- **/mcp presence:** the activity window is measured with `clock_timestamp()`, so an assignment that
  waited on a lock does not count an /mcp pin that expired meanwhile.

**Goal 12 notes (model tiers, migration 12): rollback and rename.**
- **Rollback to Goal 11:** first, if the broker runs with `--telegram-config` (or
  `TICKET_TELEGRAM_CONFIG`), remove `sandbox_off` and `worker_model_set` from that file's
  `settings.events`. Goal 11 refuses unknown events in the file, so a rolled-back broker would
  **not start** with them. The Goal 12 broker accepts them but logs, once at start,
  `Telegram: WARNING: --telegram-config contains Goal 12 events …; remove them before rolling back
  to Goal 11`. Then stop the broker, deploy the previous broker commit and start it. Leave
  migration 12 in place. The settings stored in the database need nothing: they are already
  rollback-safe (see the next point).
- **Notification settings:** the settings of the two new events (`worker_model_set`,
  `sandbox_off`) are stored in the new column `notify_settings.extra_events`, not in the
  `settings` JSON. That JSON keeps the Goal 11 shape, so a rolled-back Goal 11 broker still reads
  the muted events and custom thresholds instead of falling back to the defaults. A save made
  while rolled back leaves `extra_events` alone, and the Goal 12 broker picks both up again.
- **sandbox_off:** the notice comes only for `claude` workers (the headless claude-worker), once per
  session. Each notice sent is recorded as a `sandbox_off_sent` event (data `actor`, `session`: the
  short session id), so a later broker start does not repeat it for a session that is still running,
  however old. These rows appear in History (as raw data); they need nothing.
- **rename-actor:** it now also renames `model_config_desired.updated_by` (the coordinator's ID
  after `set_worker_model`). It refuses a database whose schema it does not know, so run it from
  the broker version that serves the database: the Goal 11 rename refuses schema 12 (it changes
  nothing and says so). After a broker rollback, a rename still needs the Goal 12 code.
- **ask_master (migration 13):** it only adds the `ticket_questions` table (it references `tickets`). A
  broker rolled back to 12 runs on schema 13 and ignores the table; its `rename-actor` refuses schema 13.
  The notification setting `worker_question` is stored in `extra_events` like the other Goal 12 events.

## Goal 11 deploy order

Goal 11 brings the broker's single write queue ([concurrency model](../../docs/guide/development.md#concurrency-model)),
the notifier hardening above, `--trusted-proxy`, the Claude session sandbox
([below](#claude-session-sandbox-goal-11-b)) and the child-subreaper process tree in all three
adapters. It has **no migration** (`SELECT max(version) FROM schema_migrations` stays 11) and **no
plugin change**, but the unit templates changed: `TimeoutStopSec=45` on all three (a session release
may retry a busy broker for 30 s), and the Claude unit keeps `RestartPreventExitStatus=3 4 5` and
`Environment=... TICKET_CLAUDE_SANDBOX=on`.

0. **Both worker VMs, before the cutover:** bash reads only the first of `~/.bash_profile`,
   `~/.bash_login` and `~/.profile`, and the sandbox would put an empty placeholder at a missing
   `~/.bash_profile`, so the Claude worker fails closed (exit 5) when `~/.bash_profile` is missing and
   `~/.profile` exists. Since 0.22.2 the worker creates it itself; on older versions create it once, as
   `ubuntu`:

   ```sh
   [ ! -e ~/.bash_profile ] && [ -e ~/.profile ] && printf '%s\n' '[ -f ~/.profile ] && . ~/.profile' > ~/.bash_profile
   ```

   Also check the AppArmor profile for bwrap ([prerequisite](#claude-session-sandbox-goal-11-b)).
1. **Broker.** Back up first (`pg_dump -Fc`). Deploy the broker at the Goal 11 commit and add
   `--trusted-proxy 10.19.46.1` (the ingress-nginx address) to the broker's `ExecStart`, then restart
   it. The broker unit has no `TimeoutStopSec`, so systemd's 90 s default covers the 20 s write drain
   at stop (a Compose deployment gets `stop_grace_period: 35s` in `compose.yaml`). Check:
   - `curl -s <broker>/api/info` shows `write_queue` (`depth`, `limit`, `completed`, `retries`, ...);
   - `SELECT max(version) FROM schema_migrations` still returns 11, and the dashboard loads.
   The dashboard files are served by the broker, so the Accounts sort by tag and the readable
   `offline_grace` History text come with it.
2. **Plugin: nothing to do.** It stays 0.11.0: no plugin file (`channel.py`, `statusline.py`,
   `oauth.py`, `quota_probe.py`, `.claude-plugin/`) changed, so no `/mcp` reconnect is needed.
3. **Worker VMs, one VM at a time.** Update `~/ctc-runtime` to the same commit and run
   `bun install --frozen-lockfile`. Install the new unit templates
   (`cp deploy/systemd/*.service ~/.config/systemd/user/`; check `TimeoutStopSec=45` on all three and,
   on the Claude unit, `RestartPreventExitStatus=3 4 5` and `TICKET_CLAUDE_SANDBOX=on`), then
   `systemctl --user daemon-reload`. Restart **every** adapter unit, Codex and Gemini included (the
   proc-tree subreaper changed all three; Claude also gets the sandbox), one at a time and each while
   **idle** (no running ticket on the dashboard; a restart fails a running ticket as "worker stopped"):
   - `systemctl --user restart ticket-claude-worker@<actor>` (likewise `ticket-codex@`, `ticket-gemini@`);
   - each Claude worker logs that the sandbox is on and passes its preflight
     (`journalctl --user -u ticket-claude-worker@<actor> -n 50`): the start line reads
     `Claude sandbox: bwrap, <n> paths hidden, config dir <dir>` (with the sandbox off it would read
     `Claude sandbox: off (...)`), no `Claude sandbox unavailable` line follows, and the worker
     connects: its card is online again;
   - **exit 5** means the preflight failed, and the unit does not restart. Read the journal (the reason
     names the path or bwrap's error), check `/etc/apparmor.d/bwrap` and run
     `bwrap --bind / / --unshare-pid --proc /proc -- true`, fix it, then `systemctl --user start` the
     instance. `deploy/staging/sandbox-check.ts` shows the same check in detail;
   - **emergency switch:** `TICKET_CLAUDE_SANDBOX=off` in the actor's env file
     (`~/.config/ticket-channel/<actor>.env`), then start the unit. The worker runs sessions without
     the sandbox and warns (log, and a chat reply on the dashboard). Remove it once bwrap is fixed.
4. **Post-checks.**
   - `/api/info` shows `write_queue` with `retries` 0 (and no `timeouts`);
   - one throwaway ticket per worker kind (Claude, Codex, Gemini) runs end to end;
   - a Claude session cannot see `~/.codex`: on each Claude worker VM,
     `cd ~/ctc-runtime && bun deploy/staging/sandbox-check.ts --cwd <the worker's project dir>` prints
     `PASS:` for the preflight, which proves with canary files that every hidden directory
     (`~/.codex` included) is invisible inside the sandbox, and leaves no canary behind
     ([details](../staging/README.md#claude-session-sandbox));
   - stop one idle unit (`systemctl --user stop ...`): its card shows "Stopped (session released)",
     History says "released its session (clean stop)", and no `worker_offline` notice is sent. Then
     `systemctl --user start` it again.
5. **Rollback.** There is no migration, so a plain revert works: deploy 5a562ae for the broker and
   `~/ctc-runtime`, reinstall the old unit templates, `systemctl --user daemon-reload`, and restart the
   broker and the adapter units (each while idle). Drop `--trusted-proxy` from the broker's
   `ExecStart` (the old broker does not know the flag). To turn off only the sandbox, set
   `TICKET_CLAUDE_SANDBOX=off` in the Claude actor's env file and restart that unit.

## Goal 12 deploy order

Goal 12 brings per-ticket model tiers (`assign_task` `tier`, `model`, `effort`, the operator's
tier mapping, `set_worker_model`), `ask_master` (a worker asks master mid-ticket:
[docs/ask-master.md](../../docs/ask-master.md)), the dashboard's Questions, tier chip and selector,
**migrations 12 and 13**, **plugin 0.12.0** and adapter changes in all three kinds. **No unit
template changed** since Goal 11 (`git diff e643b93 -- deploy/systemd/*.service deploy/bin` is
empty), so there is nothing to copy and no `daemon-reload`. Do the steps in this order.

1. **Broker.** Back up first (`pg_dump -Fc`). Both migrations run at broker start, in one
   transaction, and both are **additive** (new columns, a new table; no existing column, constraint or
   row changes):
   - **12 (tiers):** `tickets` gets the nullable columns `tier` (S, M, L), `req_model`, `req_effort`,
     `model`, `effort` and `model_source` (explicit, tier, default); old tickets keep NULL in all six.
     The new table `model_tiers` holds the operator's mapping per kind and tier, seeded with Claude S
     `claude-sonnet-5-5 medium`, M `claude-opus-5-5 medium`, L `claude-opus-5-5 high`, and Codex S and M
     `sol-latest medium`, L `sol-latest high`. `notify_settings.extra_events` (jsonb, default `{}`)
     stores the settings of the notification events added after Goal 11 (`worker_model_set`,
     `sandbox_off`, `worker_question`), so `notify_settings.settings` keeps exactly Goal 11's shape.
   - **13 (ask_master):** the new table `ticket_questions` (it references `tickets`), with at most one
     open question per ticket, the answer, the delivery report (`delivered_at`, `delivered_how`) and
     `notified_at` (when the `worker_question` notice went out, so no process sends it twice).

   Deploy the broker at the Goal 12 commit and restart it, keeping `--trusted-proxy 10.19.46.1` on its
   `ExecStart`. A normal restart is enough (one broker: the old process stops, the new one migrates at
   start). Check:
   - `curl -s <broker>/api/info` answers (`coordinator`, `write_queue` with `retries` 0);
   - `SELECT max(version) FROM schema_migrations` returns 13, and the broker log has no migration error;
   - `SELECT count(*) FROM model_tiers` returns 6 and `SELECT count(*) FROM ticket_questions` returns 0;
   - the dashboard loads: Settings → Model tiers shows the mapping, Settings → Notifications lists
     `worker_question`, Overview shows the open questions count.
   The dashboard files are served by the broker, so the Questions section, the list chip, the History
   question lines and the tier chip and selector come with it.
2. **Plugin 0.12.0 on master.** Master is the only Claude Code watcher. `channel.py` now declares the
   `questions` capability for a coordinator (the broker pushes worker questions only to such a
   session), gains `answer_question` and the tier and `set_worker_model` guidance, and quotes and
   escapes every value it takes from an event (a worker's question text cannot end Claude Code's
   `<channel>` wrapper). Update the plugin (`/plugin marketplace update cc-ticket-channel`, then
   update `ticket-channel@cc-ticket-channel`), then reconnect `plugin:ticket-channel:watcher` with
   `/mcp`, or restart that session. `/plugin` shows 0.12.0 and the coordinator's tools include
   `answer_question` and `set_worker_model`. Until master reconnects, a worker's question gets
   master "unavailable" at once and the operator answers it from the dashboard.
3. **Runtime and adapters on each worker VM, one VM at a time.** Update `~/ctc-runtime` to the same
   commit and run `bun install --frozen-lockfile`. Restart **every** adapter unit, one at a time and
   each while **idle** (no running ticket on the dashboard; a restart fails a running ticket as
   "worker stopped"): `systemctl --user restart ticket-claude-worker@<actor>` (likewise
   `ticket-codex@`, `ticket-gemini@`). What each kind gains:
   - **Claude:** the capabilities `ticket-model` (a claim's tier, model or effort gives that ticket's
     fresh session `--model` and `--effort`) and `ask-master`: each ticket session gets its own ask
     bridge (a socket under `<state-dir>/ask`, bound read-only into the sandbox) and the ask-relay as
     the MCP server `ticket` through `--mcp-config`, with a per-call `timeout` of 960000 ms (the
     longest wait, 900 s, plus a minute). The start line still reads `Claude sandbox: bwrap, <n> paths
     hidden, config dir <dir>` (the model-config report's `sandbox` is `on`; the card shows no
     "Sandbox off" warning);
   - **Codex:** `ticket-model` and `ask-master` through the App Server's dynamic tools
     (`experimentalApi`; `ask_master` and `check_answer` on every thread). The journal shows
     `ask_master path: dynamicTools`. If it shows `mcp`, the App Server refused the experimental API
     and the worker offers the ask-relay MCP server instead; `none` means the thread has no ask_master;
   - **agy (Gemini adapter, agy profile):** `ask-master` through the ACP `mcpServers` of
     `session/new` (the ask-relay as the stdio server `ticket`; not with `--reuse-session`). The new
     `--state-dir DIR` option places the ask sockets in `<state-dir>/ask`; its default is the same
     `~/.ticket-channel` as before, so the units need no change. agy has no tier mapping.
4. **Post-checks.**
   - **Tiers:** one throwaway **Tier S** ticket per kind (Claude, Codex, agy). For Claude and Codex
     the claimed model matches the tier mapping (ticket detail and `get_task`: `model`, `effort`,
     `model_source` `tier`; Claude S `claude-sonnet-5-5 medium`, Codex S the newest `gpt-N-sol`
     for `sol-latest`, `medium`). agy ignores the tier and runs its default;
   - **ask_master:** one round trip per kind: a no-op ticket that asks master one short question
     (for example "Reply with the word ok") and reports the answer in its result. The ticket detail
     shows the question answered and delivered (`live`), and the result quotes the answer;
   - **Codex:** the journal line `ask_master path: dynamicTools` on each Codex worker;
   - **Claude sandbox:** each Claude worker's start line reads `Claude sandbox: bwrap, …` (on), and
     `cd ~/ctc-runtime && bun deploy/staging/sandbox-check.ts --cwd <the worker's project dir>`
     prints `PASS:` and leaves no canary behind;
   - **set_worker_model:** from master (since multi-coordinator wave 1: an admin on the dashboard Workers card; master is refused), set one Claude or Codex worker to another allow-listed pair
     (for example `claude-opus-5-5 high`), check its card shows it in sync, then set it back to the
     previous pair. History shows both changes.
5. **Rollback (tested on a copy of production-shaped data).** Goal 11 (e643b93) **runs on schema
   13**; no restore from the dump is needed. The test migrated a schema-11 database (tickets in every
   state, events, leases, messages, custom notification settings) with the Goal 12 broker, added
   Goal 12 rows (tier tickets, an answered and an open question, `extra_events`), then started the
   Goal 11 broker on it: it started without errors, listed old and Goal 12 tickets (`list_tasks`
   and the dashboard), read a Goal 12 ticket with `get_task`, and assigned, claimed, finished and
   acknowledged a new ticket; `notify_settings.settings` stayed untouched. The Goal 12 broker then
   started again on the same database with nothing to migrate. To roll back:
   - first remove `sandbox_off` and `worker_model_set` from a `--telegram-config` file's
     `settings.events` (see the Goal 12 notes above: Goal 11 refuses unknown events there);
   - deploy e643b93 for the broker and `~/ctc-runtime`, restart the broker (keep
     `--trusted-proxy`), then the adapter units, each while idle; the plugin may go back to 0.11.0
     (a 0.12.0 watcher also works: Goal 11 ignores the unknown `questions` capability). Leave
     migrations 12 and 13 in place;
   - a question still open when a Goal 11 worker finishes its ticket stays `open` (Goal 11 does not
     know the table). Before rolling forward again, or right after, close such questions:
     `UPDATE ticket_questions q SET status='closed' FROM tickets t WHERE q.ticket_id = t.id AND
     q.status = 'open' AND t.status <> 'running';`
   - only if the data itself must go back, restore the `pg_dump -Fc` backup (it loses every ticket and
     event since the backup).

## Goal 13 deploy order

Goal 13 changes the broker (the read pin, a bounded shutdown, notifier timing and redacted error
lines, catchable Code Mode refusals), one file the adapters spawn (`ts/ask-relay.ts`: relay results
are text only) and the plugin (**0.13.0**: only the `execute` description in `channel.py`). It has
**no migration** (`SELECT max(version) FROM schema_migrations` stays 13) and **no unit change**:
`git diff 4937c35 <commit> -- deploy/systemd/*.service deploy/bin` is empty, so there is nothing to
copy and no `daemon-reload`. No dashboard file changed. See
[docs/design/g13-read-pin.md](../../docs/design/g13-read-pin.md) and
[docs/design/g13-notifier-edges.md](../../docs/design/g13-notifier-edges.md).

**What restarts:** the broker only. Master reconnects its watcher after the plugin update. No adapter
unit (`ticket-claude-worker@`, `ticket-codex@`, `ticket-gemini@`) needs a restart.

1. **Broker.** Back up first (`pg_dump -Fc`). Deploy the broker at the Goal 13 commit and restart it,
   keeping `--trusted-proxy 10.19.46.1`. The stop of the old (Goal 12) process is still Goal 12's
   shutdown; the bounded shutdown applies from the next stop on: begin shutdown, drain (up to 20 s),
   the remaining connections, Telegram (up to 3 s), quiesce (up to 5 s), then the pool. The worst case
   is about 30 s, inside systemd's 90 s default for the broker unit (it sets no `TimeoutStopSec`).
   Check:
   - `curl -s <broker>/api/info` answers, `write_queue` with `retries` 0;
   - `SELECT max(version) FROM schema_migrations` returns 13, and the dashboard loads;
   - the remote `/mcp` endpoint is part of the broker: its `initialize` now reports `serverInfo.version`
     `0.13.0`.
2. **Plugin 0.13.0 on master.** Master is the only Claude Code watcher. `channel.py` changed only in
   the Code Mode `execute` description (a refused call throws a catchable error; only that call is
   undone; an uncaught error rolls back the batch). Update the plugin (`/plugin marketplace update
   cc-ticket-channel`, then update `ticket-channel@cc-ticket-channel`), then reconnect
   `plugin:ticket-channel:watcher` with `/mcp`, or restart that session. `/plugin` shows 0.13.0. A
   0.12.0 watcher also works with the Goal 13 broker (the behaviour is the broker's); it only shows
   the old description.
3. **`~/ctc-runtime` on both worker VMs** (worker1 and worker2): update it to the same commit and run
   `bun install --frozen-lockfile`. **No adapter unit needs a restart:**
   - between 4937c35 and the Goal 13 commit the only file the adapters run or spawn that changed is
     `ts/ask-relay.ts` (relay results are text only; its `TOOLS` list, which `ticket-codex@` imports,
     is unchanged). `git diff --stat 4937c35 <commit> -- 'ts/*worker*.ts' ts/acp-client.ts
     ts/ask-bridge.ts ts/proc-tree.ts 'ts/claude-*.ts' deploy/bin` shows only
     `ts/gemini-worker.test.ts`. Everything else is broker code (`core.ts`, `broker.ts`, `mcp.ts`,
     `notify.ts`, `code-mode.ts`, `write-queue.ts`, `oauth.ts`, `telegram.ts`, `describe-error.ts`),
     `channel.py` (step 2), tests or docs;
   - each ticket session starts its own relay from `~/ctc-runtime/ts/ask-relay.ts`, so the next
     session of a running `ticket-claude-worker@` (a fresh session per ticket) and of `ticket-gemini@`
     (agy, without `--reuse-session`) already uses the fixed relay;
   - a session that is already running keeps its old relay until it ends. That includes an agy session
     started with `--reuse-session`, and a Codex worker only if its journal shows `ask_master path: mcp`
     (the usual `dynamicTools` path does not use the relay). Restart such a unit, while idle, if you
     want the fix at once: `systemctl --user restart ticket-gemini@<actor>` (or `ticket-codex@`);
   - the broker and the adapters still ship together as a commit: the runtime update keeps
     the files in step even though no unit restarts.
4. **Post-checks.**
   - **ask_master shows the answer text:** from a **Claude** worker, a no-op ticket that asks master
     one short question (for example "Reply with the word ok") and quotes the answer it received. The
     result must quote `Answer from the coordinator that owns this ticket (question N):` (before
     multi-coordinator wave 1: `Answer from master (question N):`) and the text, not only a question id.
     Before the fix the agent saw just `{question_id, answered}`;
   - **A read during a full queue:** not on production (it needs a broker started with the tests-only
     `TICKET_WRITE_QUEUE_LIMIT`, 1..999). `ts/g13-read-pin.test.ts` and the hammer test T8 cover it;
   - **Code Mode, a caught 409:** from master with Code Mode (`TICKET_CODE_MODE=1`, or the remote
     `/mcp` `execute` tool), one `execute` that wraps a conflicting `assign_task` (paths another worker
     already holds) in `try`/`catch` and then makes another call (for example `reply`, or a second
     `assign_task` with free paths). The caught error has `status` 409, the conflicting ticket does
     not exist (`get_task` gives 404), and the other call's write is committed. Without the `try`, the
     same batch fails with 409 and commits nothing;
   - **Shutdown log:** stop and start the broker once more (`systemctl --user restart` of the broker
     unit, or the system unit), and read the stop's log: with watchers connected it shows one
     `Ticket broker presence: disconnect of <actor> not recorded: the broker is shutting down` line
     per watcher, and it may contain lines with `skipped: the broker is shutting down`. It must
     contain **no** `presence failed` line and no `PostgresError`.
5. **Rollback.** Goal 12 (4937c35) runs as is: Goal 13 has no schema change (tested: the Goal 12
   broker starts on a database the Goal 13 broker used). Deploy 4937c35 for the broker and
   `~/ctc-runtime`, restart the broker; the adapter units need no restart either way. The plugin may
   go back to 0.12.0; a 0.13.0 watcher also works, but its `execute` description then promises
   catchable refusals that the Goal 12 broker does not have (any refusal rolls back the batch).
   Nothing to restore.

## Goal 14 deploy order (session containment)

Goal 14 runs the Codex App Server and the agy/Gemini ACP agent in a bubblewrap pid namespace
(`ts/session-pidns.ts`, [design](../../docs/design/g13-session-containment.md), workers guide
[Session containment](../../docs/guide/workers.md#session-containment)):
`setpriv --pdeathsig KILL -- /usr/bin/bwrap --die-with-parent --unshare-pid --dev-bind / / --proc /proc -- <agent>`.
A process a ticket detaches (`setsid`, `nohup`, a double fork) stays in the namespace, so **Stop** and a
ticket **timeout** kill it, and it dies with the agent or the worker. **Deploy Goal 13 first** (the
section above); Goal 14 is built on it.

- **Changed:** the adapters only (`ts/codex-worker.ts`, `ts/codex-app-server.ts`, `ts/gemini-worker.ts`,
  `ts/acp-client.ts`, `ts/proc-tree.ts`, the new `ts/session-pidns.ts`) and two unit templates:
  `ticket-codex@.service` and `ticket-gemini@.service` get `RestartPreventExitStatus=3 4 5` and
  `TICKET_SESSION_CONTAINMENT=on` in `Environment=`, so **`daemon-reload` is needed**.
  `ticket-claude-worker@.service` and `deploy/bin` are unchanged.
- **Not changed:** no migration (`SELECT max(version) FROM schema_migrations` stays 13), no broker
  code, no dashboard file, no plugin change (`channel.py` is unchanged; master stays on 0.13.0). The
  broker is not restarted.
- **Needs** `/usr/bin/bwrap` with its AppArmor profile (the Claude workers already need both, see
  [Claude session sandbox](#claude-session-sandbox-goal-11-b)) and `/usr/bin/setpriv` (util-linux; the
  Codex worker already ran its App Server under it).
- **Side effects the owner accepted (op 301):** no `sudo` or setuid program works inside (the units
  already set `NoNewPrivileges=yes`), root-owned files show as `nobody`, and `ps` inside a session shows
  only its own namespace. Nothing is masked: the session sees the same files, network and credentials.
- **`ticket-claude-worker@`** imports `ts/proc-tree.ts` too: its stop no longer sleeps out the whole grace
  once nothing but a just-killed bwrap is left, and a process a walk of `/proc` misses stays signalled. It
  needs no restart and picks this up at its next one.

The rollout is staged by the operator (op 303):

1. **Runtime and units, on each worker VM** (worker1 and worker2). Check the tools first:
   `/usr/bin/bwrap --version` and `/usr/bin/setpriv --version`. Update `~/ctc-runtime` to the Goal 14
   commit, run `bun install --frozen-lockfile`, copy `deploy/systemd/ticket-codex@.service` and
   `deploy/systemd/ticket-gemini@.service` to `~/.config/systemd/user/`, then
   `systemctl --user daemon-reload`. Nothing restarts yet: a running unit keeps its old process (and the
   code it loaded) until it restarts. From now on any start of these units, an automatic restart after a
   failure included, is contained.
2. **Restart `worker1-codex` and `worker1-gemini` only, while they are idle:**
   `systemctl --user restart ticket-codex@worker1-codex ticket-gemini@worker1-gemini`. Check:
   - `journalctl --user -u ticket-codex@worker1-codex -n 30` shows
     `[ticket-codex] Session containment: on (/usr/bin/bwrap pid namespace)`, and the gemini unit's journal
     shows `[ticket-gemini] Session containment: on (/usr/bin/bwrap pid namespace)`; both come online on the
     dashboard;
   - `systemd-cgls --user-unit ticket-codex@worker1-codex` shows the worker (`bun`), below it a `bwrap`
     (setpriv exec'd it), its namespace init (a second `bwrap`) and `codex app-server`; the gemini unit
     likewise with `agy acp ...`;
   - **exit 5** means the start preflight failed; the unit does not restart on 5 (`systemctl --user status`
     shows `status=5`). The reason is in the journal line `Session containment unavailable: <reason>.`
     (Codex adds `Not starting the Codex App Server uncontained; exiting 5.`, the gemini worker
     `Not connecting (exit 5).`), for example bwrap or setpriv missing, a bwrap error such as
     `setting up uid map: Permission denied` (no AppArmor profile), `not in a new pid namespace`, a
     detached canary that outlived the wrapper, or a timeout. The worker never falls back to an uncontained
     agent and reaches nothing on the broker before the check passes. Fix the cause and restart, or use
     step 6.
3. **The real binaries in the wrapper** (the operator, as `ubuntu`, with the real logins): Codex
   `initialize` and `thread/start`, agy ACP `initialize`, each through the exact wrapper argv, and the
   canary next to each binary: [deploy/staging/README.md](../staging/README.md#session-containment-real-binary-check).
   **Done (2026-12-05, before the deploy):** the operator ran it on worker1 as `ubuntu` with the real
   logins and the exact wrapper: codex-cli 0.173 and agy both answered, and both canaries were gone after
   the wrapper ended. The unit-level checks at deploy stay (steps 2 and 4: the `Session containment: on`
   log, the process tree, the Stop/timeout ticket with `ps`). Repeat this step only after upgrading
   either binary.
4. **One no-op post-check ticket on each restarted worker** (`worker1-codex`, `worker1-gemini`), for
   example: "Run `setsid sleep 300 </dev/null >/dev/null 2>&1 &` in the shell, then wait in the
   foreground for about 3 minutes (`sleep 180`), then reply done."
   - While it waits, `ps -eo pid,ppid,cmd | grep '[s]leep 300'` on that VM shows the sleep; its parent
     (`ps -o pid,cmd -p <ppid>`) is a `bwrap`, the namespace init. Then press **Stop** on the dashboard.
     The ticket ends `Stopped by operator` and the same `ps` shows nothing: the sleep is gone.
   - **The timeout variant:** put `TICKET_TIMEOUT=60` in `~/.config/ticket-channel/<actor>.env` (the
     launcher passes it as `--timeout`; it is the worker's ticket timeout), restart the unit while idle,
     send the same ticket and do not press Stop. After the timeout (60 s; the gemini worker first gives the
     agent its cancel grace, up to 30 s more) the ticket fails as timed out and `ps` shows no `sleep 300`.
     Remove `TICKET_TIMEOUT` again and restart the unit while idle.
   - A detached process left after a **normal** ticket end is expected: cleanup runs on Stop and on timeout
     only, and the process stays until the agent restarts (as before Goal 14). Kill such a test sleep by
     its pid.
5. **Then `worker2-codex` and `master-codex`** (and any other `ticket-codex@` or `ticket-gemini@` unit):
   the same idle restart and the step 2 checks.
6. **If a unit misbehaves.** Put `TICKET_SESSION_CONTAINMENT=off` in that actor's env file
   (`~/.config/ticket-channel/<actor>.env`; `EnvironmentFile=` overrides the unit's `Environment=`) and
   restart it while idle. The launchers pass no other flags, so the env file is the switch for a unit
   (`--no-containment` is for a worker started by hand). The worker then logs
   `Session containment: off (TICKET_SESSION_CONTAINMENT=off)` and `WARNING: session containment is off
   on <actor> ...`, and posts the warning once per start to the dashboard chat. Then we fix forward;
   remove the line and restart to contain again.
7. **Rollback.** Goal 13 runs as is (no schema change): put `~/ctc-runtime` back on the Goal 13 commit
   (`bun install --frozen-lockfile`), copy the Goal 13 `ticket-codex@.service` and
   `ticket-gemini@.service` back (`git show <goal13-commit>:deploy/systemd/ticket-codex@.service`),
   `systemctl --user daemon-reload`, and restart the Codex and gemini units while idle. The broker,
   the plugin and the Claude units are not involved. Nothing to restore.

## Goal 15 deploy order

See the [Goal 15 continuation design](../../docs/design/g15-continue-of.md). Checked against the merged
Goal 15 integration (broker, the three adapters, the guidance and plugin 0.14.0). The unit templates and
the launchers do not change in Goal 15, so no unit file is copied and no `daemon-reload` is needed.

1. **Back up the broker database.** Take a PostgreSQL backup with `pg_dump -Fc` before updating.
2. **Update and restart the broker.** Deploy the Goal 15 broker build. Migration 14 runs at startup
   (`broker.ts serve` migrates before it listens): one `ALTER TABLE tickets` that adds the nullable
   columns `continue_of`, `agent_session`, `continued` and `continue_note` with their CHECKs. It takes
   an `ACCESS EXCLUSIVE` lock on `tickets`. The table is small, so expect a short pause, but a long open
   transaction that has touched `tickets` makes the migration wait, and everything else queues behind it.
   Restart the broker when none is open: `SELECT pid, state, now() - xact_start AS age, left(query, 60) FROM
   pg_stat_activity WHERE xact_start IS NOT NULL AND pid <> pg_backend_pid() ORDER BY xact_start;`
   should show nothing older than a few seconds.
   Confirm that `SELECT max(version) FROM schema_migrations` returns 14 and the dashboard loads.
   Workers not yet restarted keep working: they record no session and ignore a claim's `run.continue`,
   so a `continue_of` ticket sent to one of them runs as a plain ticket (its body only, no previous result).
3. **Update master to plugin 0.14.0.** After the plugin update, reconnect
   `plugin:ticket-channel:watcher` once through `/mcp` (D6); `/plugin` shows 0.14.0. The coordinator
   guidance now sends a review-fix or integration-fix round to the same worker with `continue_of`; until
   step 4 is done for a worker, do not give it `continue_of` tickets (see step 2).
4. **Update worker runtimes and restart each adapter kind while idle.** Put the Goal 15 build in
   `~/ctc-runtime` on the worker VMs and run `bun install --frozen-lockfile`. Restart every Claude
   (`ticket-claude-worker@`), Codex (`ticket-codex@`) and Gemini/agy (`ticket-gemini@`) unit while its
   worker is idle (a running unit keeps the code it loaded until it restarts). Check that each comes
   online. The restarted adapters record their sessions (`set_session`), resume on a `continue_of`
   claim and carry the self-review rule (owner rule R2) in their prompts. One optional new variable:
   `TICKET_CLAUDE_RESUME_INIT_SECONDS` (Claude only; default 60) bounds the wait for a resumed
   session's init line before the worker falls back to a fresh session.
5. **Verify continuation, per kind** (Claude, Codex, agy). On one worker of each kind, run a ticket to
   completion, then assign a follow-up to the **same** worker with `continue_of` set to the first ticket's
   ID. The follow-up's ticket detail shows `Continues <id>: resumed` in its own Follow-up section
   (after the Model section, when there is one; on the `009a80c` dashboard it sat in the Model
   section, or in a Follow-up section when there were no model facts), and `get_task` shows `continued: "resumed"` with the
   same `agent_session` as the first ticket. Then one forced fallback per kind: assign a follow-up with
   `continue_of` pointing to a completed ticket of **another** worker. It runs in a fresh session with
   the previous result as data and shows `Continues <id>: fresh (<note>)`.
   **agy:** `worker1-gemini` rests until 11 Dec (owner), so the real agy resume check happens after
   that; until then agy is covered by the fake-agent contract test only (`ts/g15-continue-e2e.test.ts`).
   Restart its unit while idle when it is back, then run this step for agy.
6. **Rollback.** Redeploy and restart the Goal 14 broker at `bbb6c76`. It runs on schema 14
   because migration 14 is additive (`deploy/staging/g15-rollback-check.sh` checks this on a scratch
   database: the old broker serves the Goal 15 rows, a Goal 15 follow-up runs there as a plain ticket,
   and a later roll forward keeps the Goal 15 columns). Do these steps in this order:
   1. **Stop `continue_of` first.** The Goal 14 broker accepts `continue_of` on `assign_task` and
      silently ignores it, so a follow-up would run as a plain fresh ticket without the previous
      result. Roll the coordinator's plugin back to 0.13.0 (or pause it), or tell master to stop
      using `continue_of`, before the broker goes back.
   2. **Check the queue for continuations.** Run
      `SELECT id, worker FROM tickets WHERE status='queued' AND continue_of IS NOT NULL;`
      A ticket listed here loses its continuation context at claim on the Goal 14 broker (it runs
      fresh, with no previous result and no resume). Cancel and re-assign each one without
      `continue_of`, or leave it and let it run fresh knowingly.
   3. Redeploy and restart the broker, then put `~/ctc-runtime` back on the Goal 14 commit
      (`bun install --frozen-lockfile`) and restart the workers while idle. The unit templates are the
      same, so there is nothing else to restore. A Goal 15 worker that still runs against the Goal 14
      broker keeps working until its restart: `set_session` is refused (404), logged, and never fails a
      ticket.

   **`rename-actor` after the rollback.** The production `rename-actor` (Goal 14, `bbb6c76`)
   knows only up to schema 13 and refuses a schema 14 database: it changes nothing and says so (it
   fails safe). Keep the Goal 15 runtime's `rename-actor` available for this case, for example as a
   separate checkout (`~/ctc-runtime-g15`, with `bun install --frozen-lockfile`) that the rollback
   does not overwrite. Use it **only** when a rename is needed while the database is on schema 14
   and the Goal 14 broker is deployed. It is the same tool: stop the broker first (it refuses
   while a broker holds the advisory lock), then from that checkout run
   `bun run broker rename-actor --from OLD --to NEW --database-url-file PATH --dry-run`, and
   again without `--dry-run`. It renames the actor columns in one transaction; migration 14 added no
   actor column, so it changes the same fields as the Goal 14 tool would. Start the broker
   again afterwards. Do not run the Goal 14 tool against schema 14.

   If the broker is deployed again at Goal 15, no migration runs (schema 14 is already applied) and
   the continuation columns written before the rollback are kept.

## Goal 15 hardening deploy

On top of the Goal 15 deploy (`009a80c`): the continuation and session-recording hardening, the
file-access rule for workers (`FILES_POLICY`), `continue_of` accepted by the dashboard API
(`POST /api/tickets`; the new-ticket form has no such field), and plugin 0.14.1.

1. **Nothing to migrate, no unit change.** The schema stays at 14, and the unit templates and launchers
   are unchanged: no `daemon-reload`, nothing to copy.
2. **Restart the broker** on the new build. It brings `set_session`'s `if_unset`, `set_session` on another
   worker's ticket answered 404 (hidden, as the other tools already did) instead of 403, the worker guidance of `/mcp` with `FILES_POLICY`,
   `continue_of` on `POST /api/tickets`, and the dashboard's separate Follow-up section.
3. **Update master to plugin 0.14.1** (`/plugin` shows 0.14.1), then reconnect
   `plugin:ticket-channel:watcher` once through `/mcp`.
4. **Update `~/ctc-runtime`** on the worker VMs (`bun install --frozen-lockfile`) and **restart every
   adapter while idle**: `ticket-claude-worker@`, `ticket-codex@` and `ticket-gemini@`. Check that
   each comes online.
5. **Channel-mode workers**, if any (a Claude Code worker session with the plugin's `channel.py`
   watcher; today master is the only watcher): update to 0.14.1 and reconnect once through `/mcp` (or
   restart the session) to get `FILES_POLICY` in their instructions. Until then they keep working with
   the 0.14.0 text. Master's coordinator text is unchanged in 0.14.1.
6. **Rollback:** redeploy `009a80c` (broker, then `~/ctc-runtime` and the adapters, restarted while
   idle) and plugin 0.14.0. There is no schema to undo. Adapters of either build work with either
   broker: an older broker ignores `if_unset` and writes the session as before, so a new adapter there
   loses only the hardening's race fix (a late resumed write can overwrite a fresh fallback's session).
   Rolling the plugin back is optional: `FILES_POLICY` works with either broker.
7. **Post-check.**
   - Optional: one Codex ticket whose adapter is stopped right after its turn completes
     (`systemctl --user restart ticket-codex@<actor>` at that moment) still reports its result
     (`done`, not discarded). The window is short (at most about 2 s, the session-record wait before
     `finish_task`), so a manual try rarely hits it; `ts/codex-worker.test.ts` covers it.
   - One `continue_of` follow-up per kind on the same worker still says `Continues <id>: resumed`
     (agy only once `worker1-gemini` is back, as in the Goal 15 step 5).

## Goal 16 deploy

On top of the Goal 15 hardening deploy (`2c333a5`). Goal 16 changes the behaviour of the Claude worker
adapter only (`ts/claude-worker.ts`, `ts/claude-headless.ts`): it guarantees the final report. The rest
of Goal 16 is comments, docs and tests.

1. **Nothing else to deploy.** The broker (`ts/core.ts` and `ts/notify.ts` changed in comments only)
   and the Codex (`ticket-codex@`) and agy (`ticket-gemini@`) adapters need no restart. There is no
   plugin change (it stays 0.14.1), no migration (the schema stays at 14), and the unit templates and
   launchers are unchanged, so no `daemon-reload` is needed and nothing is copied.
2. **Check for `--claude-arg=--` first.** The worker now validates its `--claude-arg` values once at
   startup. An option terminator (`--claude-arg=--`) stops it before it contacts the broker: exit 1
   with `Invalid --claude-arg` in the journal. Exit 1 is not in `RestartPreventExitStatus`, so the
   unit would restart every 10 s and the worker would stay offline. No environment variable sets
   `--claude-arg`, and the installed launcher passes only the project directory and `--timeout` to
   the worker, so such a value can only come from a drop-in whose `ExecStart` runs `bun run
   claude-worker` directly, or from a locally edited launcher. Check each actor with
   `systemctl --user cat ticket-claude-worker@<actor>` (the unit and its drop-ins),
   `diff ~/.local/bin/ticket-claude-worker ~/ctc-runtime/deploy/bin/ticket-claude-worker`, and
   `pgrep -af -- '--claude-arg'`, and remove any `--claude-arg=--`. Do not print the actor's env
   file to check it: it holds the Claude token, and it cannot set `--claude-arg` anyway.
3. **Update `~/ctc-runtime`** on the worker VMs to the Goal 16 build (`bun install --frozen-lockfile`).
   Running Codex and agy units keep the code they loaded, and their code is the same in the new
   build, so a later restart of one of them is harmless.
4. **Restart every `ticket-claude-worker@` unit while its worker is idle** (a running unit keeps the
   code it loaded until it restarts). Check that each comes online, and that
   `journalctl --user -u ticket-claude-worker@<actor> -n 20` shows no `Invalid --claude-arg`. From
   then on:
   - every headless session, idle chat included, runs with `--disallowedTools ScheduleWakeup
     CronCreate CronDelete CronList` after the extra Claude arguments. This denies Claude Code's own
     scheduling tools only, not shell schedulers;
   - two or more turn results are joined in arrival order with a `---` divider, keeping the newest
     text within 12,000 code points (a single result keeps its first 12,000, as before);
   - after a stop, a timeout or a worker shutdown, the report is the reason followed by every turn
     result completed so far, even just one (production reported the reason only);
   - joined text (the two cases above) is sanitized: NUL characters removed, lone surrogates replaced
     with U+FFFD. A single turn's result is reported as before, unsanitized.
5. **Rollback:** put `~/ctc-runtime` back on `2c333a5` (`bun install --frozen-lockfile`) and restart
   the Claude workers while idle. Nothing else changed, so nothing else is rolled back. After a
   rollback, sessions can use the scheduling tools again, and a ticket reports its last turn's result
   only.
6. **Post-check.**
   - Two results: on one Claude worker, start a ticket that runs for a while (for example, it first
     runs `sleep 60`), and send the worker a chat while it runs. The reply must say the message was
     delivered to the ticket's session; if it says the ticket is finishing and the message was not
     delivered, retry with an earlier message. When Claude answers the chat as its own turn, the
     ticket result contains both turn results, separated by `---`.
   - No wakeup from idle chat: with the worker idle, ask it in chat whether `ScheduleWakeup` or
     `CronCreate` is among its tools. It must say no. Do not ask it to schedule anything: the deny list
     does not cover shell schedulers (`crontab`, `at`, `systemd-run`). While that chat session runs,
     `for p in $(pgrep -f -- '--disallowedTools ScheduleWakeup'); do tr '\0' '\n' </proc/$p/cmdline | tail -n 5; echo; done`
     shows `--disallowedTools ScheduleWakeup CronCreate CronDelete CronList` at the end of each
     command line (with the sandbox on, the bwrap processes match too).

## Goal 17 deploy

On top of the Goal 16 deploy (`d0a3987`). Goal 17 changes the Claude worker adapter only
(`ts/claude-worker.ts`): every `finish_task` result, a single turn's result included, is now sanitized
(lone surrogates replaced with U+FFFD, NUL characters removed) before production's trim and
12,000-code-point cap. In production (`d0a3987`), a NUL or an unpaired surrogate in a single result
made the broker answer 400, and the ticket stayed `running` until the worker's next clean stop or
reset. This replaces the Goal 16 note that a single turn's result is reported unsanitized.
The rest of Goal 17 is two design documents (`docs/design/g17-*.md`, not built) and tests. The Codex
and agy adapters are unchanged and still send their results unsanitized.

1. **Nothing else to deploy.** No broker, Codex (`ticket-codex@`) or agy (`ticket-gemini@`) restart,
   no plugin change (it stays 0.14.1), no migration, and the unit templates and launchers are
   unchanged, so no `daemon-reload` is needed and nothing is copied.
2. **Update `~/ctc-runtime`** on the worker VMs to the Goal 17 build (`bun install --frozen-lockfile`).
3. **Restart every `ticket-claude-worker@` unit while its worker is idle** (a running unit keeps the
   code it loaded until it restarts), and check that each comes online. A ticket that production
   already left `running` this way (the worker's journal shows the broker's `Text must not contain NUL
   characters or unpaired surrogates`) never ends on its own; its worker is idle, so do not wait for
   it. The restart's clean stop releases the session, and the broker fails that ticket with `worker
   stopped (session released)`. Its report is lost, so run it again if needed.
4. **Rollback:** put `~/ctc-runtime` back on `d0a3987` (`bun install --frozen-lockfile`) and restart
   the Claude workers while idle. Nothing else changed, so nothing else is rolled back. After a
   rollback, a single result with a NUL or an unpaired surrogate is again refused by the broker, and
   its ticket stays `running` until the worker's next clean stop or reset.
5. **Post-check:** each `ticket-claude-worker@` unit comes online. If you can produce one, a
   single-turn Claude ticket whose final message contains a NUL finishes `done`, with the NUL removed
   (a result that is only NUL reports `Done.`). A NUL cannot be produced on demand, so otherwise there
   is no further post-check; `ts/claude-worker.test.ts` ("the broker finishes a ticket with a single
   result") checks the fix against the broker's own text check.

## Goal 17 Codex follow-up deploy

This follow-up changes only the Codex worker adapter.

1. **Update `~/ctc-runtime`** on the worker1 and worker2 VMs and on the master VM
   for `master-codex`. Check out the follow-up build and run `bun install --frozen-lockfile`.
2. **Restart every `ticket-codex@` unit while its worker is idle**
   (`worker1-codex`, `worker2-codex`, and `master-codex`). The broker, Claude, and agy
   keep running. This deploy requires no plugin change, migration, or `daemon-reload`.
3. **If a NUL already left a Codex ticket stuck `running`,** proceed with the restart
   without waiting for that ticket. The broker fails it with `worker stopped (session released)`.
   Re-run the ticket if needed.
4. **Post-check:** verify that each Codex unit comes online and that a tiny Codex ticket sent to
   each worker finishes `done`.
5. **Rollback:** restore `~/ctc-runtime` to `7eca0d0`, run `bun install --frozen-lockfile`,
   and restart the Codex units while idle.

## Goal 17 Codex status follow-up deploy

1. **Update `~/ctc-runtime`** to the status follow-up build on the worker1 and worker2
   VMs and on the master VM for `master-codex`. Run `bun install --frozen-lockfile` on each VM.
2. **Restart each `ticket-codex@` unit while idle** (`worker1-codex`, `worker2-codex`, and
   `master-codex`). Keep the broker, Claude, and agy running. This deploy requires no plugin
   change, migration, or `daemon-reload`.
3. **Post-check.** Verify that each Codex unit comes online and that a tiny Codex ticket
   sent to each worker finishes `done`.
4. **Rollback.** Restore `~/ctc-runtime` to `ff39db1` on those VMs, run
   `bun install --frozen-lockfile`, and restart the Codex units while idle.

## Goal 19 deploy

1. **Stage the same approved commit everywhere.** Update the production checkout that serves the
   broker and `~/ctc-runtime` on every worker VM and the master VM, including the runtime for
   `master-codex`. Run `bun install --frozen-lockfile` in each updated checkout.
2. **Restart the broker on the new build.** It adds the coordinator-only `message_ticket` operation
   to direct tools and Code Mode. The release includes plugin 0.14.2. The database schema stays at 14
   and there is no migration. Check `/api/info` and confirm that the configured coordinator is `master`.
3. **Restart each adapter while its worker is idle.** Restart the `ticket-claude-worker@<actor>`,
   `ticket-codex@<actor>` and `ticket-gemini@<actor>` user units on their VMs. Verify that each
   restarted unit comes online. The adapters bring coordinator messages, timeout reporting and
   R7–R11 guidance. The unit templates and launchers are unchanged. For an agy unit intentionally
   stopped for its rest window, pick up the updated runtime on its agreed return date.
4. **Update the coordinator to plugin 0.14.2.** Run `/plugin marketplace update cc-ticket-channel`,
   update `ticket-channel@cc-ticket-channel`, confirm the installed version in `/plugin`, then
   reconnect `plugin:ticket-channel:watcher` once through `/mcp`.
5. **Post-check on one Claude worker and one Codex worker.** From master, assign a tiny ticket to each
   worker asking it to wait up to a minute for a coordinator message and return its exact marker,
   then finish. Check that `get_task` shows `running` and a recorded `agent_session` before sending
   `message_ticket` with the ticket ID and a distinct
   marker in `body`. In Code Mode, use `ticket.call("message_ticket", {ticket_id, body})`. Confirm
   that the ticket finishes with the marker in the session's result and that the dashboard shows
   the operator note. Acknowledge both tickets. Skip the agy post-check until it returns on 11 Dec.
6. **Rollback.** Restore the production checkout and every `~/ctc-runtime` to `986a84f`, run
   `bun install --frozen-lockfile`, restart the broker, and restart the same adapter units while idle.
   Restore the coordinator plugin to the version at that revision (0.14.1) and reconnect its watcher.
   The database stays on schema 14.

**Codex timeout.** `ts/codex-worker.ts` defaults to 2700 seconds. The shipped
`ticket-codex@.service` and `deploy/env.example` set neither `TICKET_TIMEOUT` nor `--timeout`.
The launcher turns a nonempty `TICKET_TIMEOUT` from the actor's private environment file into
`--timeout`. Check the installed file or any unit override if a worker should inherit 2700 seconds.

## Goal 20 wave A deploy

1. **Stage the same approved commit everywhere.** Update the production checkout that serves the
   broker and `~/ctc-runtime` on every worker VM and the master VM, then run
   `bun install --frozen-lockfile` in each one. There is no migration; the schema stays at 14.
2. **Restart the broker.** It serves the new worker guidance (R12–R14 test budget and self-review
   wait) and the coordinator's owner rules on `/mcp`, and answers `initialize` with
   `serverInfo.version` 0.15.0.
3. **Restart every adapter while its worker is idle** (`ticket-claude-worker@<actor>`,
   `ticket-codex@<actor>`, `ticket-gemini@<actor>`). The new prompts take effect only in new
   processes. The unit templates and launchers are unchanged. An agy unit stopped for its rest
   window picks up the runtime when it returns.
4. **Update the coordinator to plugin 0.15.0** (its `channel.py` carries the new guidance). Run
   `/plugin marketplace update cc-ticket-channel`, update `ticket-channel@cc-ticket-channel`,
   confirm 0.15.0 in `/plugin`, then reconnect `plugin:ticket-channel:watcher` once through `/mcp`.
5. **Nothing to install for `bun run check:changed`.** It is a developer tool in `package.json`
   (`scripts/check-changed.ts`); no unit or launcher runs it.
6. **Post-check.** Assign one tiny ticket each to a Claude worker and a Codex worker. Check that each
   ticket's result is the worker's full final report, not a stub such as "waiting on the
   background review". Confirm that `/plugin` shows 0.15.0, and that a client of the broker's `/mcp`
   (Code Mode or the remote MCP endpoint) receives `serverInfo.version` 0.15.0.
7. **Rollback.** Restore the production checkout and every `~/ctc-runtime` to `65c3044`, run
   `bun install --frozen-lockfile`, restart the broker and the same adapter units while idle,
   restore the coordinator plugin to 0.14.2 and reconnect its watcher. The schema stays at 14.

## Goal 20 wave B deploy

Wave B adds ticket dependencies (`assign_task` `depends_on`, migration 15), CI runs (`POST /v1/ci/runs`,
`ci_status`, the dashboard's CI card, migration 16), the Claude adapter's background-task hold, and
the CI runner as its own user `ticketci` (`docs/ci.md`). Production runs `a1776c3` before it.

1. **Stage the same approved commit everywhere** (the head of `wip/g20-final`). Put it on the
   production checkout that serves the broker and on `~/ctc-runtime` on every worker VM and the
   master VM. Run `bun install --frozen-lockfile` in each.
2. **Deploy while idle.** Wait until no ticket is running (the dashboard's Overview, or
   `SELECT count(*) FROM tickets WHERE status='running'`). Migration 15 drops and re-adds the
   `tickets` status CHECK (it adds `'blocked'`). That takes a brief ACCESS EXCLUSIVE lock on
   `tickets`, and the new CHECK scans the table while holding it.
3. **Create the CI actor, then restart the broker.** On the broker host, from the staged checkout:
   `bun ts/broker.ts add-ci --keys KEYS --coordinator master`. It writes `KEYS/ci.token` (mode 600,
   prefix `ci_`) and refuses if the file exists. Then restart the broker.
   - **On start** it applies migrations 15 and 16:
     `SELECT max(version) FROM schema_migrations` shows 16.
   - **It serves** `depends_on`, `ci_status`, `POST /v1/ci/runs`, `GET /api/ci` and the Overview's CI
     card, and loads the `ci` actor, which is not a worker and not in `list_workers`.
   - **`/mcp` `initialize`** answers `serverInfo.version` 0.16.0.
4. **Restart every adapter while its worker is idle** (`ticket-claude-worker@<actor>`,
   `ticket-codex@<actor>`, `ticket-gemini@<actor>`). The Claude adapter gets the background-task hold:
   a result while a background task is still pending is held, and the ticket's result is the later
   report (a result that only says it is waiting gets one follow-up turn). The Codex and Gemini
   adapter code is unchanged since `a1776c3`; restart them anyway while idle, so every process runs the
   staged commit. The unit templates and launchers are unchanged.
5. **Update the coordinator to plugin 0.16.0.** Its `channel.py` carries `depends_on`, `ci_status` and
   the depends guidance.
   - Run `/plugin marketplace update cc-ticket-channel` and update `ticket-channel@cc-ticket-channel`.
   - Confirm 0.16.0 in `/plugin`.
   - Reconnect `plugin:ticket-channel:watcher` once through `/mcp`.
6. **CI runner on worker2** (the details are in `docs/ci.md`). It needs `/usr/bin/bwrap` and its AppArmor
   profile ([prerequisite](#claude-session-sandbox-goal-11-b)), which the Claude workers already need.
   1. **Install, as root**, from the staged checkout: `sudo ~/ctc-runtime/deploy/ci/install.sh`.
      - It creates the user `ticketci` (home `/home/ticketci`, mode 700, no login shell, no sudo).
      - It copies bun, uv and the runner to `/opt/ticket-ci`, writes
        `/home/ticketci/.config/ticket-ci/env` from `deploy/ci/env.example`, and builds ticketci's test
        venv.
      - It installs `/etc/systemd/system/ticket-ci.service`, which it does NOT enable.
      - It never touches a token.
   2. **Token and test database URL**, written as `ticketci` with mode 600, never printed:
      ```sh
      ssh BROKER-HOST cat KEYS/ci.token \
        | sudo runuser -u ticketci -- sh -c 'umask 077; cat > /home/ticketci/.config/ticket-ci/ci.token'
      sudo runuser -u ticketci -- sh -c 'umask 077; cat > /home/ticketci/.config/ticket-ci/test-database-url' \
        < ~/.config/ticket-test/database-url
      ```
      The env file already points at the broker tunnel `http://127.0.0.1:8765` and the public
      `https://github.com/hairbui76/cc-ticket-channel.git` (anonymous HTTPS, no deploy key).
   3. **Smoke the sandbox as root before enabling.** This runs the mask (with a nested bwrap inside it)
      as `ticketci` under the unit's sandbox settings:
      ```sh
      sudo systemd-run --wait --pipe --collect --uid=ticketci --gid=ticketci \
        -p ProtectHome=tmpfs -p BindPaths=/home/ticketci -p PrivateTmp=yes -p NoNewPrivileges=yes \
        -p MemoryMax=8G -p TasksMax=4096 \
        /usr/bin/bwrap --die-with-parent --unshare-pid --unshare-ipc --unshare-uts --unshare-cgroup-try \
          --ro-bind / / --dev /dev --proc /proc --size 2147483648 --tmpfs /tmp \
          --tmpfs /home/ticketci/.config/ticket-ci -- \
        /usr/bin/bwrap --ro-bind / / --unshare-pid --dev /dev --proc /proc -- \
        /bin/sh -c 'test -r /home/ticketci/.config/ticket-ci/ci.token && echo TOKEN-VISIBLE || echo token-hidden;
          test -e /home/ubuntu && echo OTHER-HOME-VISIBLE || echo other-home-hidden;
          touch /home/ticketci/x 2>/dev/null && echo HOME-WRITABLE || echo home-read-only;
          /opt/ticket-ci/bin/bun --version'
      ```
      Expect `token-hidden`, `other-home-hidden`, `home-read-only` and a bun version, with exit 0.
      `setting up uid map: Permission denied` means the AppArmor profile is missing. Do not enable
      the unit until this passes.
   4. **Enable and check the first start:** `sudo systemctl enable --now ticket-ci`, then
      `journalctl -u ticket-ci -n 20`. It shows `created the CI clone ...` and
      `first start: recorded N heads without running them`. Nothing runs on the first start.
   5. **One real run:** push a scratch branch, for example `wip/ci-check-g20` with an empty commit on
      the deployed head. Within a poll the journal shows `queued`, `start`, then
      `done wip/ci-check-g20 <sha8> passed ...` after the suite (about 4 min).
      - The run shows on the dashboard's CI card.
      - The coordinator (master) gets one note: `CI passed wip/ci-check-g20 <sha8>: ...`.
      - Delete the branch afterwards; the runner drops it.
7. **Post-check.**
   1. **Background hold (Claude Code 2.1.336).** Assign a Claude worker a ticket that starts a
      background task (for example a `sleep 60` in the background), ends its turn, then reports when
      the task finishes. The ticket's result must be the LATER report, not the first turn's text.
   2. **Dependencies.** In ONE `execute`, assign ticket A and ticket B with `depends_on: [A]`.
      - B shows `blocked` (dashboard pill "waiting on A"; `list_workers` counts it in `blocked_depth`)
        until A is done.
      - Then B's worker gets it like a new assignment.
   3. **CI.** `ci_status {branch: "wip/ci-check-g20"}` returns the run from step 6.5, with status
      `passed` on its sha.
8. **Rollback** to runtime `a1776c3` and plugin 0.15.0:
   1. **Stop the CI first.** `sudo systemctl disable --now ticket-ci` on worker2, then remove
      `KEYS/ci.token` on the broker host. The older broker has no ci role and would load that file
      as a WORKER token.
   2. **Cancel blocked tickets first.** The older broker lists a `blocked` ticket but never delivers or
      releases it, and refuses `cancel_task` on it (409), so it stays stuck.
      - Cancel them with the new broker (`cancel_task`) while it still runs.
      - Or afterwards, run the SQL in `docs/design/g20-depends.md` ("Migration 15 and rollback"):
        ```sql
        UPDATE tickets SET status='cancelled', acknowledged=true, finished_at=now(), acked_at=now() WHERE status='blocked';
        UPDATE ticket_leases SET released_at=now(), released_by='operator', release_reason='cancelled'
          WHERE released_at IS NULL AND ticket_id IN (SELECT id FROM tickets WHERE status='cancelled');
        ```
   3. **Restore the runtime.** Put the production checkout and every `~/ctc-runtime` back to `a1776c3`,
      run `bun install --frozen-lockfile`, and restart the broker and the same adapter units while
      idle.
   4. **Restore the coordinator plugin** to 0.15.0 and reconnect its watcher.
   5. **The schema stays at 16.** `ticket_dependencies` and `ci_runs` are additive, and the older
      broker never reads them. `deploy/staging/g20-rollback-check.sh --old-ref a1776c3 --expect-old a1776c3`
      checks this against the production `a1776c3` (its default is the older `65c3044`).

## Goal 18 deploy order

Goal 18 adds tiers for agy (Antigravity) workers: a `model_tiers` kind `agy` (migration 17), the agy
allow-list (`AGY_MODELS` in `ts/model-tiers.ts`), `set_worker_model` and the dashboard's tier row for
gemini-pinned workers, and the agy adapter's `ticket-model` capability (it selects a claim's run model
and effort per ticket). Production runs `b24e6d2` (Goal 20 wave B) before it.

1. **Stage the same approved commit everywhere** (the head of `wip/g18-final`): the production
   checkout that serves the broker and `~/ctc-runtime` on every worker VM and the master VM, then
   `bun install --frozen-lockfile` in each.
2. **Restart the broker (migration 17).** Additive: it widens the `model_tiers` kind CHECK to
   `agy`, adds the agy effort CHECK (xhigh only for `gemini-4-*`) and seeds agy S/M/L
   (`gemini-4-neon` medium/high/xhigh). It touches only `model_tiers`, so it needs no idle window.
   After start: `SELECT max(version) FROM schema_migrations` shows 17, `GET /api/model-tiers` has an
   `agy` key, and `/mcp` `initialize` answers `serverInfo.version` 0.17.0.
3. **Update the coordinator to plugin 0.17.0** (its `channel.py` carries the agy allow-list for
   `set_worker_model`: `gemini-4-neon` medium or high, `claude-sonnet-5-5` high). Run
   `/plugin marketplace update cc-ticket-channel`, update `ticket-channel@cc-ticket-channel`, confirm
   0.17.0 in `/plugin`, then reconnect `plugin:ticket-channel:watcher` once through `/mcp`.
4. **Restart the gemini adapter (`ticket-gemini@worker1-gemini`) only while it is idle.** Its agy
   profile now declares `ticket-model`, so its tickets run on their tier or explicit model
   (`<model>-<effort>`, selected with the model and thinking-level config options on agy 1.5.24). A
   Gemini CLI profile declares nothing new and still claims without a model. If the unit is stopped
   for its rest window, it picks up the runtime when it returns.
5. **Claude and Codex adapters: no restart needed.** `ts/claude-worker.ts`, `ts/codex-worker.ts`
   and the unit templates and launchers are unchanged since `b24e6d2`; they pick up the runtime at
   their next ordinary restart.
6. **Post-check.** On the dashboard, the Tiers card shows an agy row. Assign worker1-gemini a tiny
   tier-S ticket that asks it to name the model and thinking level it runs on. The ticket's model
   `gemini-4-neon`, effort `medium` and source `tier` are set by the broker at claim time, so they do
   not prove the selection: check that the result has no `Model note:` line and that the adapter's
   journal (`journalctl --user -u ticket-gemini@worker1-gemini`) has no "could not select" or "could
   not restore" line for it. Acknowledge it.
7. **Rollback.** Restore the production checkout and every `~/ctc-runtime` to `b24e6d2`, run
   `bun install --frozen-lockfile`, restart the broker and the gemini adapter while idle, restore the
   coordinator plugin to 0.16.0 and reconnect its watcher. The database stays on schema 17: the old
   broker skips `model_tiers` rows of a kind it does not know, writes only claude and codex rows
   (an upsert, so the agy rows survive for a later roll forward) and runs a gemini pin's claims
   without a model, as before.

## Goal 21 deploy order

Goal 21 hardens the three adapters and CI: one shared result sanitizer (`ts/result-text.ts`: lone
surrogates become U+FFFD, NULs are dropped) in the Claude, Codex and agy adapters; the Claude adapter's
completion logging, mid-turn session end and `ci_status` relay tool (read-only, the worker's own token);
the agy adapter's 2700 s default ticket timeout and grouping of agy's flat `<model>-<level>` list into
base models; the broker's per-model effort check for agy tiers and `assign`; the dashboard's agy
tier/effort grid; the Claude sandbox's pid self-check by start time; and the CI log's first error block
per failing test. Production runs `e036f71` (Goal 18) before it. There is no migration (the schema
stays at 17) and no coordinator text change (`channel.py` and the plugin stay at 0.17.0, `/mcp`
`serverInfo.version` stays 0.17.0). One wave: nothing here needs a second restart or an ordering gap.

1. **Stage the same approved commit everywhere** (the head of `wip/g21-final`): the production
   checkout that serves the broker and `~/ctc-runtime` on every worker VM and the master VM, then
   `bun install --frozen-lockfile` in each.
2. **Restart the broker.** `assign` checks the effort against the tier's model and refuses a model or
   effort for an online Gemini CLI session; a claim drops an agy tier model outside the allow-list;
   the dashboard's agy grid follows the model. It needs no idle window.
3. **Restart every adapter while its worker is idle** (`ticket-claude-worker@<actor>`,
   `ticket-codex@<actor>`, `ticket-gemini@<actor>`); all three carry the shared sanitizer.
   - Claude: completion logging, the held-text report when a session ends mid-turn, `ci_status`,
     and the sandbox's start-time pid check.
   - agy: a ticket now times out after 45 minutes by default. A `TICKET_TIMEOUT` in the actor's private
     environment file, or a unit override, still wins: check it if worker1-gemini should get 2700 s.
     An agy unit stopped for its rest window picks up the runtime when it returns.
   - The unit templates and launchers are unchanged.
4. **No plugin update.** `channel.py` and `.claude-plugin/` are unchanged since `e036f71`.
5. **ticket-ci on worker2: no reinstall.** What `deploy/ci/install.sh` installs (`scripts/ci-runner.ts`,
   `scripts/test-venv.ts`, `requirements.txt`, the unit) is unchanged since `e036f71`. The new error blocks come from `scripts/test-sharded.ts`, which each
   run takes from the commit under test.
6. **Post-check.**
   - Assign a Claude worker a tiny ticket that calls `ci_status` for `wip/g21-final` and returns its
     status. The result shows the run, not "ci_status is not available" or a 403.
   - On the dashboard, worker1-gemini's model choices show `gemini-4-neon` with low to xhigh (not
     `gemini-4-neon-high` as a model). `set_worker_model` worker1-gemini `gemini-4-neon` `high` (since
     multi-coordinator wave 1 the admin's: the dashboard Workers card) answers 200, and the next model report shows that model and effort.
   - Acknowledge both tickets.
7. **Rollback.** Restore the production checkout and every `~/ctc-runtime` to `e036f71`, run
   `bun install --frozen-lockfile`, and restart the broker and the same adapter units while idle. The
   plugin stays at 0.17.0 and the schema stays at 17. Nothing to undo for ticket-ci.

## Goal 22 deploy order

Goal 22 is hardening: the broker's dependency handling (`ts/core.ts`: `assign_task` reads a ticket's
dependencies only after the missing-dependency cleanup, a recreated ticket ID drops only its own stale
dependency edges, and a failed or cancelled dependency cancels only blocked dependents); the Claude
sandbox's canary sweep (`ts/claude-sandbox.ts`: a canary file carries its owner `-o<pid>.<start ticks>`
and is swept only when that owner is gone; an `ask` canary dir is kept while its socket still listens);
the Claude adapter's completion paths (`ts/claude-worker.ts`, `ts/claude-headless.ts`,
`ts/ask-bridge.ts`: a subagent's init is not a main turn, a stale result before a resumed session's
start-up error still falls back to a fresh session, a late `ci_status` reply after the ticket ended is
dropped, a main-turn error before the soft-timeout warning fails the ticket, the advisory warning
completes a ticket only when nothing but the warning is queued); and the worker files policy (a Claude
worker may use its own auto-memory) with plugin 0.17.1. The rest are test-only changes
(`session-pidns`, `write-queue`). Production runs `7ac88f0` (Goal 21) before it. There is no migration
(the schema stays at 17). One wave: nothing needs a second restart or an ordering gap.

1. **Stage the same approved commit everywhere** (the head of `wip/g22-final`): the production
   checkout that serves the broker and `~/ctc-runtime` on every worker VM and the master VM, then
   `bun install --frozen-lockfile` in each.
2. **Restart the broker.** It carries the `ts/core.ts` dependency fixes, the new files policy in the
   worker instructions of `/mcp` and `serverInfo.version` 0.17.1. It needs no idle window.
3. **Update the coordinator to plugin 0.17.1.** Its `channel.py` changes only the worker-role files
   policy text; master's coordinator text is unchanged, so this keeps the plugin in step with the broker
   rather than changing what master sees. Run `/plugin marketplace update cc-ticket-channel`, update
   `ticket-channel@cc-ticket-channel`, confirm 0.17.1 in `/plugin`, then reconnect
   `plugin:ticket-channel:watcher` once through `/mcp`. Channel-mode workers, if any (today master is
   the only watcher), get the new policy text after the same update and reconnect.
4. **Restart every Claude adapter while its worker is idle** (`ticket-claude-worker@<actor>`): the
   canary sweep and the completion paths. Old (untagged) canaries older than 10 minutes are still
   swept as before; during the wave an adapter on the old commit sweeps the same way it did.
5. **Codex and agy adapters: no restart needed.** `ts/codex-app-server.ts`, `ts/codex-worker.ts` and
   `ts/gemini-worker.ts` are unchanged; the only change they would pick up is the files policy text,
   whose new clause concerns Claude workers only. They take it at their next ordinary restart.
6. **ticket-ci on worker2: no reinstall.** Nothing under `deploy/ci/`, `scripts/` or
   `requirements.txt` changed.
7. **Post-check.**
   - Each restarted Claude adapter logs `Claude sandbox: bwrap` and reports `sandbox: on` (no
     `WITHOUT the sandbox` line); no new `.ticket-sandbox-canary-*` entry stays behind in `/tmp`.
   - `/mcp` `initialize` answers `serverInfo.version` 0.17.1.
   - Assign a Claude worker a tiny ticket; it finishes `done`. Acknowledge it.
8. **Rollback.** Restore the production checkout and every `~/ctc-runtime` to `7ac88f0`, run
   `bun install --frozen-lockfile`, and restart the broker and the Claude adapter units while idle. The
   schema stays at 17. The plugin may stay at 0.17.1 (its only change is the policy text) or go back
   to 0.17.0 with one more `/mcp` reconnect. Stale dependency edges that a recreated ticket ID dropped
   stay dropped (they pointed at the earlier ticket of that ID).

## Goal 23 deploy order

Goal 23 is hardening batch 3 and changes **only test code**: `ts/core.test.ts` (the barrier test waits
on readiness signals instead of 5 s polls, and a batch that ends before its barrier signal fails at
once), `ts/testing.ts` (the test helper: a test broker binds port 0 and reads its port back, a preset
port retries when it is taken in the gap, `spawnListening` kills a child that listens on the wrong
port and bounds the exit drain), `ts/g13-shutlog.test.ts`, `ts/telegram.test.ts` and
`ts/claude-worker-continue.test.ts` (waits for the sessions' teardown before asserting that none
leaked). No production module, unit, launcher, plugin file, `deploy/ci/` file, `scripts/` file or
migration changes. Production runs `fbc9b89` (Goal 22) before it; the schema stays at 17 and the plugin
at 0.17.1.

1. **Move the base only.** Stage the head of `wip/g23-final` in the production checkout and in each
   `~/ctc-runtime` if you want them at the newest commit, then `bun install --frozen-lockfile` (the
   lockfile is unchanged). This is optional: the running code is the same.
2. **No restart.** The broker, `ticket-claude-worker@<actor>`, `ticket-codex@<actor>` and
   `ticket-gemini@<actor>` run no changed file, so none needs a restart or an idle window.
3. **No plugin update** and **no ticket-ci reinstall.** CI takes `ts/testing.ts` and the tests from the
   commit under test.
4. **Post-check.** None beyond the CI run of `wip/g23-final`.
5. **Rollback.** Point the checkouts back at `fbc9b89`. Nothing was restarted, so nothing else to undo.

## Goal 24 deploy order

Goal 24 is hardening batch 4 on top of Goal 23 (`67ebd1f`, production before it). There is **no
migration** (the schema stays at 17), **no plugin change** (it stays at 0.17.1) and no unit, launcher,
`deploy/ci/`, `scripts/` or `requirements.txt` change.

- **#41 (session teardown):** the Claude sandbox now runs `setpriv --pdeathsig KILL -- bwrap ...`
  (`ts/claude-sandbox.ts`, `ts/claude-worker.ts`), so a worker crash during bwrap's setup no longer
  leaves the sandbox running; the preflight also checks for `/usr/bin/setpriv`
  ([prerequisite](#claude-session-sandbox-goal-11-b)). `ts/proc-tree.ts`, shared by all three adapter
  kinds, never TERMs a wrapper root (known from its launch, checked by start time) and freezes the root
  with SIGSTOP before the final KILL sweep, so a namespace init cloned after the last snapshot is still
  seen and killed. The Codex App Server (`ts/codex-app-server.ts`) and the agy ACP agent
  (`ts/acp-client.ts`) mark their contained root as a wrapper the same way.
- **#39 (canary sweep):** the Claude sandbox's ask canary sweep reads a socket path with a newline
  across `/proc/net/unix` lines, and keeps every directory when the table is cut mid-line or a row is
  cut short (`ts/claude-sandbox.ts`).
- **#51 (Code Mode):** the broker's Code Mode (`ts/code-mode.ts`) starts a script's CPU budget only
  after the engine's own setup (the setup is bounded by the wall clock), and a failed or interrupted
  bootstrap is logged and answered `503 Code Mode is busy; retry shortly` (nothing written).
- **#50:** test-only (`ts/testing.ts`, `ts/core.test.ts`, `ts/g13-shutlog.test.ts`, `ts/telegram.test.ts`).

1. **Check setpriv on every Claude worker VM** before anything else: `/usr/bin/setpriv --version`
   (util-linux; the Codex and agy workers already need it since Goal 14). A Claude adapter of this
   build without it exits 5 at start.
2. **Stage the same approved commit everywhere** (the head of `wip/g24-final`): the production
   checkout that serves the broker and `~/ctc-runtime` on every worker VM and the master VM, then
   `bun install --frozen-lockfile` in each (the lockfile is unchanged).
3. **Restart the broker** for the Code Mode fix. It needs no idle window; an `execute` call in flight
   during the restart fails as on any broker restart.
4. **Restart every Claude adapter while its worker is idle** (`ticket-claude-worker@<actor>`: worker1,
   worker2): the setpriv wrapper, the teardown freeze and the canary sweep.
5. **Restart the Codex and agy adapters while idle** (`ticket-codex@<actor>`, `ticket-gemini@<actor>`):
   they run the changed `ts/proc-tree.ts` (the wrapper root is never TERMed, the freeze before the
   final sweep) and `ts/codex-app-server.ts` / `ts/acp-client.ts`. Nothing breaks if one runs the old
   build for a while (no wire or broker change); restart them at the next idle moment.
6. **No plugin update, no ticket-ci reinstall.** CI takes the tests from the commit under test.
7. **Post-check.**
   - Each restarted Claude adapter logs `Claude sandbox: bwrap` and reports `sandbox: on` (no
     `WITHOUT the sandbox` line, no exit 5). While a ticket runs,
     `systemd-cgls --user-unit ticket-claude-worker@<actor>` shows the session root as `bwrap ...`
     below `bun ts/claude-worker.ts` (setpriv exec'd it in place, so no `setpriv` process remains).
   - Assign a Claude worker a tiny ticket; it finishes `done`. Optionally stop a second one early from
     the dashboard: it is reported failed (stopped by operator) and no process of its sandbox stays
     behind (`pgrep -f -- '--unshare-pid'` lists only other running sessions).
   - The Codex and agy units come online and log `Session containment: on`.
8. **Rollback.** Restore the production checkout and every `~/ctc-runtime` to `67ebd1f`, run
   `bun install --frozen-lockfile`, restart the broker and every restarted adapter unit while idle.
   The schema stays at 17 and the plugin at 0.17.1; nothing else to undo.

## Goal 28 deploy order

Goal 28 (dash-eta) adds progress and ETA per goal. Production runs `a5b6713` (Goal 24) before it, with
the schema at 17 and the plugin at 0.17.1. It brings **migration 18** (`tickets.goal`, `tickets.size`,
two `NOT VALID` checks), **plugin 0.18.0** (`channel.py`: `assign_task` takes `goal` and `size`, and the
coordinator guidance asks for them), the broker's ETA service (`ts/eta.ts`, `ts/eta-service.ts`),
`GET /api/goals`, `GET /api/tickets?goal=` with `eta` and `now`, and the Tickets tab's goal strip, row
bars and goal filter (`dashboard/eta.js`, `eta.css`). No unit, launcher, `deploy/ci/`, `scripts/` or
`requirements.txt` change.

1. **Back up the database:** `pg_dump -Fc` of the broker database, before anything else.
2. **Stop the broker** (`systemctl --user stop` of the broker unit, or the tmux broker). Adapters and
   watchers reconnect on their own when it is back.
3. **Deploy the new code:** check out the head of `wip/g28-final` in the production checkout that
   serves the broker, then `bun install --frozen-lockfile` (the lockfile is unchanged).
4. **Start the broker.** Migration 18 runs at start-up in the migration transaction: two
   `ADD COLUMN` (nullable, no default: no table rewrite) and two `ADD CONSTRAINT ... NOT VALID` (no scan of
   `tickets`). It holds the `tickets` ACCESS EXCLUSIVE lock only for that short transaction; on a staging
   copy the whole start took ~0.2 s. Every existing row keeps `goal` and `size` NULL; a ticket with an ID
   like `g27-3` still shows under goal `g27` (derived for display, `goal_derived: true`).
5. **Adapters: no restart.** `ticket-claude-worker@<actor>`, `ticket-codex@<actor>` and
   `ticket-gemini@<actor>` import none of the changed modules (`ts/core.ts`, `ts/db.ts`, `ts/mcp.ts`,
   `ts/ticket-model.ts`, `ts/dashboard.ts`, `ts/eta*.ts`), and workers never send `goal` or `size`: the
   running adapters keep working. Staging `~/ctc-runtime` on every VM at the same commit is optional
   (keep them in step for the next deploy).
6. **Plugin 0.18.0** on every machine with a Claude Code watcher (`channel.py` changed): run
   `/plugin marketplace update cc-ticket-channel`, then update (or uninstall and install again)
   `ticket-channel@cc-ticket-channel`; `/plugin` shows 0.18.0. Then reconnect
   `plugin:ticket-channel:watcher` with `/mcp` (or restart the session) in the **master** session and
   in every other Claude session that uses the channel, so they see `goal` and `size` on `assign_task`.
   The broker's own `/mcp` endpoint (Code Mode coordinators) is part of the broker: after step 4 its
   `initialize` reports `0.18.0`; such a client reconnects to refresh its tool list. Until a session
   reconnects it assigns without goal and size, which still works (see the post-check).
7. **Post-check.**
   - Dashboard, Tickets tab: the **Goals** strip lists goals with open tickets (and goals finished in
     the last 6 hours) with `done/total tickets`, `about N–M min left, done around HH:MM` and
     `+N new tickets`; running rows show `About N–M min left` and a bar (`Overtime +N min` past the p80);
     queued and blocked rows show `~N–M min`; tapping a goal filters the list and shows the
     `Goal: <id> ×` chip. `GET /api/goals` answers in a few ms (staging: ~5 ms, ~15 ms with 3,000 extra
     done tickets).
   - `assign_task` with `goal` and `size` via Code Mode (`execute`), for example
     `{ id: "g28-post-1", worker: ..., body: ..., tier: "S", goal: "g28-post", size: "S" }`: `get_task`
     shows `goal: "g28-post"`, `goal_derived: false`, `size: "S"`, and the strip lists `g28-post`.
   - An old client without goal or size (a session not yet reconnected, or `assign_task` without the two
     fields) still assigns: `get_task` shows `goal: null` (or the derived `gNN`) and `size: null`.
   - `psql`: `SELECT max(version) FROM schema_migrations` is 18, and
     `SELECT conname, convalidated FROM pg_constraint WHERE conname LIKE 'tickets_%_check'` lists
     `tickets_goal_check` and `tickets_size_check` with `convalidated = f`.
8. **Rollback.**
   - **Code only (normal case):** restore the production checkout to `a5b6713`, `bun install
     --frozen-lockfile`, restart the broker. The previous code runs on schema 18: its migration runner
     skips the unknown version, it never reads or writes `goal`/`size` (the columns stay NULL on its new
     tickets, which the `NOT VALID` checks accept), and the dashboard simply has no strip. Plugin
     sessions on 0.18.0 that pass `goal`/`size` against the old broker get them ignored; put the plugin
     back to 0.17.1 at the next convenient moment. Leave the columns in place; a later roll-forward uses
     them again.
   - **Data:** only if the data itself must go back, restore the step 1 `pg_dump -Fc` (it loses every
     ticket and event since the backup).

## Goal 33 token-diet deploy order

Goal 33 (token-diet) makes worker sessions shorter and cheaper. Production runs `ba1303d` (Goal 28, plugin
0.18.0, schema 18) before it. It brings **no migration**, **plugin 0.19.0** (`channel.py`: `search_tickets`
for the coordinator; Claude worker guidance), the broker's `search_tickets` (`ts/core.ts`, `/mcp`, Code
Mode, `/v1`), the Usage tab's "Context per call & per ticket" card (`ts/tokens.ts`, `dashboard/*`), the
shared EXPLORE preamble (`EXPLORE_POLICY` in `ts/worker-policy.ts`) for Claude, Codex and agy workers, the
workers' `search_tickets` relay tool (ask relay/bridge, Codex dynamic tool), the compact windows below,
`CODEMAP.md` and `tools/tok.py` (operator audit, not run by any unit). No unit, launcher, `deploy/ci/`,
`requirements.txt` or lockfile change.

**Env vars** (in the actor's env file `~/.config/ticket-channel/<actor>.env`; empty or unset = default;
anything else must be decimal digits in range, or the adapter exits 1 at start):

| Variable | Unit | Default | Range | Effect |
|---|---|---|---|---|
| `TICKET_CLAUDE_AUTOCOMPACT_WINDOW` | `ticket-claude-worker@<actor>` | `150000` | `100000..1000000` | `autoCompactWindow` in `<claude-worker-home>/settings.json`, rewritten at every start |
| `TICKET_CODEX_AUTOCOMPACT` | `ticket-codex@<actor>` | `150000` | `100000..1000000` | `model_auto_compact_token_limit` in the config of every thread/start and thread/resume |

`CLAUDE_CODE_AUTO_COMPACT_WINDOW` would override the Claude setting: the session environment drops it (the
sandbox allow-list never passed it; `--no-sandbox` sessions now drop it too). agy/Gemini: no compact setting.

1. **Back up the database** (`pg_dump -Fc`), as before every deploy, although nothing is migrated.
2. **Deploy the new code:** check out the head of `wip/td-final` in the production checkout that serves the
   broker; `bun install --frozen-lockfile` (lockfile unchanged).
3. **Restart the broker** (`systemctl --user restart` of the broker unit, or the tmux broker). Schema stays
   at 18. Adapters and watchers reconnect on their own.
4. **Restart the adapters** (they pick up the EXPLORE preamble, the `search_tickets` relay tool and the
   compact settings only at start; a running ticket is reported failed `worker stopped`, so restart each one
   between tickets): update `~/ctc-runtime` on each VM to the same commit, then
   `systemctl --user restart ticket-claude-worker@<actor>` (Claude: settings.json `autoCompactWindow`,
   EXPLORE, `search_tickets`), `ticket-codex@<actor>` (Codex: thread `model_auto_compact_token_limit`,
   EXPLORE, dynamic tool `search_tickets`) and `ticket-gemini@<actor>` (agy: EXPLORE, `search_tickets` via
   the MCP relay; no compact change). An adapter not restarted keeps working with the old preamble and
   without `search_tickets`.
5. **Plugin 0.19.0** on every machine with a Claude Code watcher: `/plugin marketplace update
   cc-ticket-channel`, update `ticket-channel@cc-ticket-channel` (`/plugin` shows 0.19.0), then reconnect
   `plugin:ticket-channel:watcher` with `/mcp` (or restart the session) in the **master** session, so it
   sees `search_tickets`. Code Mode coordinators on the broker's `/mcp` see it after step 3 (reconnect once).
6. **Post-checks** (operator decision op 891, from `docs/token-diet-proof.md`):
   - Real compaction: the operator sets `TICKET_CLAUDE_AUTOCOMPACT_WINDOW=100000` in the worker1 Claude
     unit's env file and restarts `ticket-claude-worker@worker1` (`CLAUDE_CODE_AUTO_COMPACT_WINDOW` unset;
     `settings.json` shows 100000) -> master runs the prepared large ticket -> the **operator** checks that
     session's transcript (`grep -c compact_boundary <claude-worker-home>/projects/*/<session>.jsonl` >= 1)
     -> master's final report against CHECK-1..6 -> the operator restores the default 150000 (or unsets it)
     and restarts the unit.
   - `search_tickets` from master Code Mode (`ticket.call("search_tickets", {query: "..."})`) and from
     one worker ticket (the agent calls its `search_tickets` tool; hits come back as snippets).
   - Usage tab: the "Context per call & per ticket" card shows a row per actor with API calls, average
     context per call and input per ticket.
7. **Rollback:** check out `ba1303d` in the broker checkout and `~/ctc-runtime`, restart the broker and the
   adapters from step 4, and reinstall plugin 0.18.0 + `/mcp` reconnect. No schema change to undo; leftover
   `TICKET_*_AUTOCOMPACT*` lines in env files are ignored by the old code (remove them anyway).

## Goal 33b td-hard deploy order

Goal 33b (td-hard) hardens Goal 33's `search_tickets` and fixes the Claude worker's per-call token rows.
Production runs `3575a8e` (Goal 33, plugin 0.19.0, schema 18) before it. It brings **no migration**, **no
new env var**, **plugin 0.19.1** (`channel.py` and `/mcp` tool text: workers see finished tickets only), and:
- broker (`ts/core.ts`): a worker's `search_tickets` returns only done, failed or cancelled tickets (the
  coordinator still every ticket); the search query runs with a statement timeout of at most 1.5 s, scoped
  to that query (a shorter existing timeout is kept), so a slow search leaves Code Mode time within its 2 s
  batch budget; at most 3 `search_tickets` calls per Code Mode batch (a 4th is a catchable 400; uncaught, it fails the batch);
- adapters (`ts/ask-bridge.ts`, `ts/codex-worker.ts`, `ts/gemini-worker.ts`): `search_tickets` arguments
  are checked in code points before the broker call, and a broker 4xx comes back as
  `search_tickets refused (<status>): ...` instead of a generic failure;
- Claude worker (`ts/claude-worker.ts`, `ts/claude-headless.ts`): one token row per API call
  (`CallTokens`; Claude Code's stream lines carry `stop_reason: null`, so 0.19.0 sent nearly only the
  `modelUsage` remainder), and `DISABLE_AUTO_COMPACT`, `DISABLE_COMPACT` and
  `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` are dropped from `--no-sandbox` session environments like
  `CLAUDE_CODE_AUTO_COMPACT_WINDOW`.
No unit, launcher, `deploy/ci/`, `requirements.txt` or lockfile change.

**Compaction trigger, measured.** Claude Code compacts at about the window minus a ~30K reserve: window
100000 compacted at ~68K context on 2026-12-14, so at the 150000 default expect ~115-120K. Set
`TICKET_CLAUDE_AUTOCOMPACT_WINDOW` to the context you accept plus ~30K.

1. **Back up the database** (`pg_dump -Fc`), as before every deploy, although nothing is migrated.
2. **Deploy the new code:** check out the head of `wip/th-final` in the production checkout that serves the
   broker; `bun install --frozen-lockfile` (lockfile unchanged).
3. **Restart the broker** (`systemctl --user restart` of the broker unit, or the tmux broker). Schema stays
   at 18. This alone enables the finished-only worker scope, the 1.5 s search timeout and the 3-per-batch cap;
   adapters and watchers reconnect on their own.
4. **Restart the adapters**, each between tickets (a running ticket is reported failed `worker stopped`):
   update `~/ctc-runtime` on each VM to the same commit, then
   - `ticket-claude-worker@<actor>`: required for the per-call token rows and the dropped compaction
     variables, and for the adapter-side `search_tickets` checks and the `search_tickets refused (...)` prefix
     (un-restarted it shows `search_tickets failed: <broker text>`);
   - `ticket-codex@<actor>` and `ticket-gemini@<actor>`: only for the adapter-side argument checks and the
     `search_tickets refused (...)` passthrough. Not restarting them is harmless: the broker enforces scope,
     timeout and limits anyway, the worker just sees a generic `search_tickets failed: Broker returned HTTP 400` on a refusal.
5. **Plugin 0.19.1** on every machine with a Claude Code watcher: `/plugin marketplace update
   cc-ticket-channel`, update `ticket-channel@cc-ticket-channel` (`/plugin` shows 0.19.1), then reconnect
   `plugin:ticket-channel:watcher` with `/mcp` (or restart the session) in the **master** session. Code Mode
   coordinators on the broker's `/mcp` see the new tool text after step 3 (reconnect once).
6. **Post-checks:**
   - Worker scope: from one worker ticket, `search_tickets` for a word in a running or queued ticket's body
     returns no running, queued or blocked ticket; master's `search_tickets` with the same query does.
   - Batch cap: master Code Mode `[1,2,3,4].map(() => ticket.call("search_tickets", {query: "..."}))` fails
     with "At most 3 search_tickets calls per Code Mode batch" (uncaught); three calls work.
   - Per-call rows: after one Claude worker ticket finished on the new code, `GET /api/tokens?range=24h&group=context`
     (or the Usage tab's "Context per call & per ticket" card) shows that worker with `api_calls` > 0 and an
     average context per call. Sessions from before the restart keep remainder-only rows.
   - `journalctl --user -u ticket-claude-worker@<actor>`: started and "Connected as <actor>" after the restart.
7. **Rollback:** check out `3575a8e` in the broker checkout and `~/ctc-runtime`, restart the broker and the
   adapters from step 4, and reinstall plugin 0.19.0 + `/mcp` reconnect. No schema change to undo; token rows
   written per call stay valid under the old code (same keys `<session>:<message id>`, no double count).

## Goal 34 cs-m0 deploy order

Goal 34 M0 (cs-m0) adds ticket files and app credentials for the creative studio ([CHANGELOG](../../CHANGELOG.md),
0.20.0). Production runs `70e4cc0` (Goal 33b, plugin 0.19.1, schema 18) before it. It brings
**migration 19** (additive: nullable `tickets.creator`, new table `ticket_files`, no table rewrite),
**`serve --files-dir`** (default `ticket-files` next to the `--database-url-file`), **`add-app`**,
**plugin 0.20.0** (`files` on `assign_task` in `channel.py` and `/mcp`) and adapter file sync in all three
adapters. No unit file in this repo, launcher, env var, `deploy/ci/`, `requirements.txt` or lockfile change
(the production broker unit gets one flag, below). App routes are
served by the broker's main listener (the same host and port as the dashboard and `/v1`); no new port.

Production runs the broker as the system unit **`ticket-broker`** on the master VM
(`/etc/systemd/system/ticket-broker.service`, `serve --host 0.0.0.0 --port 8765 --public-url ...
--trusted-proxy ...`; see `docs/2026-12-04-deployment-report.md`), not `compose.yaml`. The host and every
existing flag stay as they are; this deploy only adds `--files-dir /home/ubuntu/.ticket-channel/ticket-files`
to its `ExecStart`: an explicit directory outside the git checkout, so a checkout or `git clean` never
touches stored files, and hidden from Claude worker sessions like the rest of `~/.ticket-channel`.

1. **Back up** the database (`pg_dump -Fc`), copy the unit file
   (`sudo cp /etc/systemd/system/ticket-broker.service /root/ticket-broker.service.pre-cs-m0`) and note the
   current broker commit (`70e4cc0`). From this deploy on, back up the files directory with every database
   backup, taken together while the broker is stopped or idle:
   `tar -C /home/ubuntu/.ticket-channel -czf ticket-files-<date>.tgz ticket-files` (on the first deploy it
   does not exist yet; every later deploy and any rollback includes it). The nightly `ticket-pg-backup.timer`
   dumps only the database. A database restore without the matching files directory leaves `ticket_files`
   rows whose downloads answer 404.
2. **Deploy the new code:** check out the merged head of `wip/m0-final` in the broker checkout;
   `bun install --frozen-lockfile` (lockfile unchanged).
3. **Create the files directory** before the restart, owned by the unit's user (`systemctl show -p User
   ticket-broker`, expected `ubuntu`): as that user, `install -d -m 700 /home/ubuntu/.ticket-channel/ticket-files`
   (`stat -c '%a %U' /home/ubuntu/.ticket-channel/ticket-files` shows `700 ubuntu`).
4. **Add the flag and restart the broker:** edit the unit (`sudo systemctl edit --full ticket-broker`)
   and append `--files-dir /home/ubuntu/.ticket-channel/ticket-files` to the `serve`
   command in `ExecStart`, keeping `--host 0.0.0.0 --port 8765 --public-url ... --trusted-proxy ...`
   unchanged; then `sudo systemctl daemon-reload` and `sudo systemctl restart ticket-broker`.
   Startup applies migration 19 (check `SELECT max(version) FROM schema_migrations` = 19, and
   `journalctl -u ticket-broker` shows the listener up). App routes use the same listener: the studio
   reaches it at `http://ticket-broker-svc.hai.svc.cluster.local:8765`.
5. **Restart the adapters**, each between tickets (a running ticket is reported failed `worker stopped`):
   update `~/ctc-runtime` on each VM to the same commit, then restart `ticket-claude-worker@<actor>`,
   `ticket-codex@<actor>` and `ticket-gemini@<actor>`. Until an adapter restarts, its tickets with files
   run without file sync (no inputs written, no outputs uploaded).
6. **Plugin 0.20.0** on every machine with a Claude Code watcher: `/plugin marketplace update
   cc-ticket-channel`, update `ticket-channel@cc-ticket-channel` (`/plugin` shows 0.20.0), then reconnect
   `plugin:ticket-channel:watcher` with `/mcp` in the master session. Code Mode coordinators on `/mcp`
   reconnect once.
7. **App credential (operator only):** on the broker host run
   `bun ts/broker.ts add-app creative-studio --keys <keys> --coordinator master --workers worker1-gemini,worker1-codex,worker2-codex`
   with stdout redirected straight into a new mode-600 file for the studio (for example
   `(umask 077; bun ts/broker.ts add-app creative-studio --coordinator master ... > ~/creative-studio.app-token)`);
   never paste the token into a chat, ticket or log. App credentials load at startup:
   **restart the broker once more** after `add-app`
   (`sudo systemctl restart ticket-broker`). Revoke: delete `<keys>/creative-studio.token` and
   `<keys>/creative-studio.app.json`, restart the broker the same way.
8. **Post-checks:**
   - `GET /api/app/workers` with the app token answers 200 on the broker's address, and a coordinator
     ticket ID under `/api/tickets/<id>` answers 404 with it.
   - Local fake-worker proof (as on staging, against a throwaway broker, never port 8765):
     `bun tools/cs-staging.ts --broker http://127.0.0.1:<port> --keys <scratch keys> --app <app> --other-app <app2> --worker <W> --database-url-file <scratch url file>`.
   - **Real-engine proof (after this deploy, not before):** with the production adapters and their existing
     logins, the app creates one ticket on a Codex worker and one on `worker1-gemini` (agy), each with the
     spike brief and a body line `FILES: out`. The studio's script (or `curl -N` on `/api/stream` with the
     app token) sees a `ticket_file` event for each image **before** the ticket's `finished` event, downloads
     each file with the sniffed `content-type`, and on the worker VMs no copy is left under
     `<checkout>/.ticket-files/<ticket>`, `~/.codex/generated_images` (Codex) or
     `~/.gemini/antigravity-cli/brain` (agy) from that ticket. The coordinator gets no result event or
     Telegram notice for either ticket, and both are acknowledged.
   - Existing flow: a coordinator ticket without `files` runs and reports as before.
9. **Rollback:** check out `70e4cc0` in the broker checkout and `~/ctc-runtime`, remove `--files-dir ...`
   from the unit's `ExecStart` (the old code rejects the flag; or restore the step 1 copy of the unit file),
   `sudo systemctl daemon-reload` and `sudo systemctl restart ticket-broker`, restart the adapters from
   step 5, and reinstall plugin 0.19.1 + `/mcp` reconnect. Schema 19 is additive: `70e4cc0` runs on it unchanged (proved on staging: start,
   `list_tasks`, `assign_task`, `cancel_task`). App tickets then look like ordinary tickets; the files dir
   (keep it and its backups) and `ticket_files` rows stay unused until a redeploy.

## Multi-coordinator wave 1 deploy

Several coordinators and an admin role ([CHANGELOG.md](../../CHANGELOG.md) 0.21.0, migration 20, plugin 0.21.0).
The full runbook, with the backup, the `add-admin` step that must come before the broker restart,
the adapter restarts, the smoke checks and the rollback, is
[docs/deploy/2026-12-20-multi-coordinator-wave1.md](../../docs/deploy/2026-12-20-multi-coordinator-wave1.md).
No unit file, launcher or env var changes; every adapter (`ticket-claude-worker@`, `ticket-codex@`,
`ticket-gemini@`) restarts once, after the broker.

## Creative Studio Canvas ticket inputs

Roll out the broker before enabling arbitrary input uploads in Creative Studio. All three worker
adapters already copy inputs as raw bytes. Schema 19 and the installed plugin version stay in place,
and the existing file limits and PNG/JPEG/WebP/JSON output formats still apply. After rollout, stage
a PDF and an SVG through the app and confirm the worker receives the original bytes. The app, dashboard
and worker download routes serve non-image blobs as `application/octet-stream` attachments with `nosniff`.

## Claude session sandbox (Goal 11 b)

From Goal 11 (b) on, the Claude worker (`ts/claude-worker.ts` with `ts/claude-sandbox.ts`) runs every
headless `claude -p` session inside [bubblewrap](https://github.com/containers/bubblewrap)
(`/usr/bin/bwrap`). The session keeps the host filesystem (`--bind / /`), so it works in the project
as before, but it cannot read the other agents' credentials, and it cannot change anything that later
runs **outside** the sandbox (at a login, in a unit, in another agent's git):

- **Hidden** (empty tmpfs): `~/.claude`, `~/.codex`, `~/.gemini`, `~/.ticket-channel`, the worker's
  `--state-dir`, `~/.config/ticket-channel` (the env files with the tokens), `~/.config/rclone`,
  `~/.gnupg`, `~/.cache/claude`, `~/.cache/claude-cli-nodejs`, `~/.cache/antigravity`,
  `~/.cache/rclone`, `~/agy-staging`, `~/staging`. `~/.claude`, `~/.codex`, `~/.gemini`, `~/.gnupg`
  and `~/.config/ticket-channel` are masked even when they do not exist (bwrap then leaves an empty
  directory there on the host), so a session cannot create another agent's config; the others only
  when they exist.
- **Hidden** (an empty read-only file, `sandbox-empty` in the state dir, bound on them): every
  `~/.claude.json*` that exists when the session starts (the config, `~/.claude.json.backup` and backups
  such as `~/.claude.json.bak-20261204`), `~/.google_authenticator`, `~/.bash_history`, `~/.viminfo`, and
  `TICKET_TOKEN_FILE` when it lies outside the hidden directories. (A bind of `/dev/null` would be
  unreadable inside, as bwrap mounts it `nodev`; the empty file reads as empty, which the preflight
  proves.)
- **`~/.ssh`** is an empty read-only tmpfs (also when it does not exist) that holds only
  `~/.ssh/config`, `~/.ssh/known_hosts` and the GitHub push key pair, all read-only. The key is the
  `IdentityFile` of the `Host` block in `~/.ssh/config` that names `github.com` as a pattern or as its
  `HostName` (plus its `.pub`, and that block's `UserKnownHostsFile`). `~/.ssh/config` is the one file
  the layout reads; global options, `Match` blocks and `Include` are not followed. Every other key
  (`ticket_tunnel`, `id_*`, `authorized_keys`, ...) is invisible.
- **Bound back in, read-write:** the sessions' `CLAUDE_CONFIG_DIR`
  (`~/.ticket-channel/claude-worker-home` by default).
- **Startup files, read-only:** `~/.bashrc`, `~/.bash_profile`, `~/.bash_login`, `~/.profile`,
  `~/.bash_logout`, `~/.zshenv`, `~/.zprofile`, `~/.zshrc`, `~/.zlogin`, `~/.zlogout`,
  `~/.pam_environment`, `~/.xprofile`, `~/.xsessionrc`, `~/.gitconfig`, `~/.bunfig.toml`,
  `~/.config/.bunfig.toml`, `~/.npmrc`, and the directories `~/.config/environment.d`,
  `~/.config/autostart`, `~/.config/git`, `~/.config/systemd`. A missing one gets a read-only
  placeholder (the empty file, or an empty read-only tmpfs for a directory). bwrap creates the mount
  point, so **the placeholder stays on the host** as an empty file (mode 444) or an empty directory,
  and from then on it is bound read-only like the others. An empty file there changes nothing for
  these programs, with one exception: bash reads only the first of `~/.bash_profile`, `~/.bash_login`
  and `~/.profile` that exists and is readable, so an empty `~/.bash_profile` would hide the other two
  from login shells. When `~/.bash_profile` is missing but `~/.bash_login` or `~/.profile` is readable,
  the worker therefore **creates `~/.bash_profile` at start**, loading the file bash read before (same
  behaviour for bash; its log says so). It **refuses to start** (exit 5) when `~/.bash_profile` exists but
  is not readable while `~/.bash_login` is missing and `~/.profile` is readable (the empty
  `~/.bash_login` placeholder would hide `~/.profile`): make it readable.
- **Git, read-only:** in the working directory, in `HOME`, and in every directory directly below
  either of them that holds a `.git` directory (names and lstat only): the common git dir's `hooks/`,
  `info/`, `config` and `config.worktree` (placeholders when missing), each existing
  `worktrees/<name>/commondir` and `config.worktree`, and the `.git` pointer file of every worktree
  found there. The Codex workers run git outside any sandbox in these repos, so a planted hook or
  `core.hooksPath`, `core.fsmonitor`, `core.sshCommand` or alias would be cross-agent code execution.
  A `.git` that is a symbolic link fails closed. Sessions get `branch.autoSetupMerge=false` and
  `push.autoSetupRemote=false` (`GIT_CONFIG_COUNT`/`KEY`/`VALUE`), so `git worktree add -b x origin/y`
  writes no config. **Sessions push without `-u`:** with `-u` the push still lands, git reports that it
  could not write the config, and no upstream is recorded. Fetch, worktree add, commit and push work
  as before (tested against a local bare remote in `ts/claude-sandbox.test.ts`).
- **Pinned:** every directory between `HOME` (or the working directory) and a protected or hidden path
  is bound onto itself (`~/.config`, `~/.cache`, `~/.bun`, `~/<repo>`, `~/<repo>/.git`,
  `.git/worktrees/<name>`, a worktree's directory, ...). A mount point cannot be renamed or removed, so
  a session cannot `mv ~/.config` aside and recreate it with its own `environment.d`. A protected path
  reached through a symbolic link (`~/.config` or `~/.bashrc` as a link) cannot be pinned: the worker
  refuses to start. A missing pinned directory becomes an empty tmpfs. Inside the sandbox the pinned
  directories also cannot be removed or renamed (`git worktree remove` of a worktree that existed when
  the session started fails).
- **Read-only:** `~/.local` (the `claude` binary), `~/.bun/bin`, `~/ctc-runtime` and
  `~/.config/ticket-test`.
- **Readable on purpose:** `~/.config/ticket-test` holds the URL of the TEST database, which the test
  suites need; it is no production credential. The session's own Claude credential
  (`CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`) is in its environment, because claude needs it.
- **Namespaces:** own PID (a fresh `/proc`: the worker and its environment are out of sight), IPC,
  UTS and cgroup; fresh `/dev`, empty `/tmp`, `/var/tmp`, `/dev/shm` and `/run/user` (no D-Bus or
  systemd user socket). The session dies with the worker (`--die-with-parent`, and from Goal 24
  setpriv's `--pdeathsig KILL`, which already holds during bwrap's setup).
- **Spawn:** each session is `setpriv --pdeathsig KILL -- bwrap <args> -- claude -p ...` (`sandboxArgs()`,
  setpriv execs bwrap in place, then the usual
  `headlessArgs()`), with the allow-listed environment below plus the session tag
  `CLAUDE_WORKER_SESSION_TAG` (never read back from `/proc`). On a stop or timeout the worker sends
  SIGTERM to the session's processes but **not** to the two `bwrap` processes (`ts/proc-tree.ts`; the
  wrapper root is exempt by its launch, also while it is still named `setpriv`): a TERM to bwrap would
  kill the whole sandbox at once and skip the session's grace. When the session exits, bwrap and every
  leftover in its pid namespace go with it; after the grace, the final sweep stops the root (SIGSTOP),
  so it clones nothing more, and the SIGKILL sweep kills it with everything below it.
- **Environment:** an allow-list: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_*`, `TZ`,
  `TERM`, `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`, the proxy variables,
  `NODE_EXTRA_CA_CERTS`, plus `CLAUDE_CONFIG_DIR`, `TMPDIR=/tmp`, `DISABLE_AUTOUPDATER=1` and the git
  settings above. No `TICKET_*`, `SSH_AUTH_SOCK`, `DBUS_SESSION_BUS_ADDRESS`, `XDG_RUNTIME_DIR`,
  `GIT_CONFIG_*` of the worker or other token or key.
- **Fail closed:** any lookup error while building the layout (a path that cannot be resolved, a
  directory that cannot be listed) stops the session (and the worker at its preflight, exit 5) instead
  of dropping a mask. Paths are looked up with lstat (existence and type only).

**Residual risks** (known, not covered):

- *Shared workspaces.* Everything else in the home directory stays visible and writable (other
  checkouts and worktrees, `~/work`, `~/.cache`, `~/.bun/install/cache`, ...). A file that another
  agent runs on purpose (package scripts, tests, a Makefile in a shared checkout, a poisoned package
  cache) is still a path to code execution outside the sandbox; only what git and the shell run on
  their own is protected. Repos deeper than one level below `HOME` or the working directory, linked
  checkouts, bare repos and submodules (`.git/modules`) are not protected, and neither are worktrees a
  session creates itself (until the next session starts) or an `include.path` in a protected git
  config that points to a writable file.
- *Hard links and bind aliases.* A hidden file that also has a hard link, or a hidden directory that
  is also reachable through another mount or bind of the same data, is visible through that other
  name. Masks act on paths, not on inodes.
- *Missing hidden files.* A missing `~/.claude.json` is not masked (a placeholder would block the
  operator's first `claude` login on the host), and neither are editor and tool configs outside the
  lists above (`~/.vimrc`, `~/.tmux.conf`, ...).

The **unit sets `TICKET_CLAUDE_SANDBOX=on`** in its `Environment=` line, so a manager environment
(`~/.config/environment.d`, `systemctl --user set-environment`) cannot turn the sandbox off. Only the
actor's env file (`EnvironmentFile=` overrides `Environment=`) or `--no-sandbox` on `ExecStart` can.

Check what a session sees on each VM with the staging step
([deploy/staging/README.md](../staging/README.md#claude-session-sandbox)).

**Prerequisite: setpriv.** From Goal 24 on, a session runs as
`/usr/bin/setpriv --pdeathsig KILL -- /usr/bin/bwrap ...`: setpriv (util-linux) sets the parent-death signal and
execs bwrap in place, so a worker crash kills the sandbox at any point of bwrap's setup. Without
`/usr/bin/setpriv` the preflight fails and the worker exits 5 (`setpriv not found or not executable`). Check
`/usr/bin/setpriv --version`; install it with `sudo apt-get install util-linux` if it is missing.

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
random-named `.ticket-sandbox-canary-*` file in every existing hidden directory, next to every hidden
file (masked the same way), in the system tmp dirs, the project and the config dir, then checks inside
the sandbox that the hidden canaries are invisible, or readable and empty (a read error is a failure,
not zero bytes), the project's is readable, the config dir is writable (and the write reaches the
host), the read-only directories (with `~/.ssh` and the placeholder directories) are not, the
environment is filtered and the worker is not in the sandbox's `/proc`. The probe must exit 0 as well
as print its report. It removes every canary again, also on a failure, and never opens, reads or lists
a real secret (it lists names only: in `HOME`, the working directory and git dirs for the layout, and
in the canary directories for the stale sweep below; it reads `~/.ssh/config` only). It also refuses a
`claude` binary that lies in a hidden path. When any of that fails it logs the reason and exits **5**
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
grep '"version"' "$PLUGIN_DIR"/.claude-plugin/plugin.json   # "0.14.1"
```

## Prepare a VM

1. **Linger**, so the user manager and its units run without a login session and survive logout:

   ```sh
   sudo loginctl enable-linger ubuntu
   loginctl show-user ubuntu -p Linger        # Linger=yes
   systemctl --user status >/dev/null && echo "user manager ok"
   ```

2. **setpriv.** Linux Codex, agy and (from Goal 24) sandboxed Claude workers need `/usr/bin/setpriv`
   from util-linux, so the App Server, the ACP agent or the Claude sandbox dies with its adapter
   (`--pdeathsig KILL`). Without it the worker refuses to start (exit 5).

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
the adapter, which stops cleanly within the unit's 45 s `TimeoutStopSec` (a session release retries
a busy broker for up to 30 s).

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
- `KillMode=mixed`: SIGTERM goes to the adapter only; whatever is left after 45 s is killed.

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
