# Deploy runbook: multi-coordinator wave 1

Date: 2026-12-20 · Release: branch `feat/multi-coordinator` (migration 20, plugin 0.21.0) · Design:
[docs/superpowers/specs/2026-12-20-multi-coordinator-design.md](../superpowers/specs/2026-12-20-multi-coordinator-design.md)

This release lets several coordinators drive one worker pool, each with its own token, and adds an
admin role above them ([README: Several coordinators and the admin](../../README.md#several-coordinators-and-the-admin)).
The runbook is written for the production setup and works for any install that runs the broker
from a checkout:

| Production | Generic |
| --- | --- |
| LXD VM `master`, user `ubuntu` (`sudo lxc exec master -- su - ubuntu` from the host) | the broker host, as the broker's user |
| broker checkout `/home/ubuntu/cc-ticket-channel` (branch `production`) | the broker checkout |
| system unit `ticket-broker` (`serve --keys /home/ubuntu/.ticket-channel --database-url-file /home/ubuntu/.ticket-channel/database.url ... --coordinator master ...`) | however `serve` runs |
| `KEYS=/home/ubuntu/.ticket-channel`, `DBURL=/home/ubuntu/.ticket-channel/database.url` | `serve`'s `--keys` and `--database-url-file` |
| coordinator `master`: a Claude Code session in tmux `master-claude` on master, with the plugin's `channel.py` watcher | the `--coordinator` actor's watcher session |
| `~/ctc-runtime` on worker1, worker2 (and master, for `master-codex`), user units `ticket-claude-worker@<actor>`, `ticket-codex@<actor>`, `ticket-gemini@<actor>` | each worker's runtime checkout and units |
| public URL `https://tickets.hairbui76.id.vn` | `--public-url` |

Use the `serve` flags of **your** unit in every identity command below: at least `--keys`,
`--coordinator` (it defaults to `A`; production is `master`) and `--oauth-config` if `serve` has it.
Without the right `--coordinator` the command fails with `Configure coordinator A and at least one
worker`.

## What changes for the people using it

- **Dashboard sign-in needs an admin token.** The `master` token no longer opens the dashboard,
  and every existing dashboard session ends when migration 20 runs (step 4). That is why
  `add-admin` runs before the new broker starts.
- **`set_worker_model` is admin only.** Coordinators choose models per ticket (`tier`, `model`,
  `effort`); a worker's default is set on the dashboard's Workers card.
- **Ownership.** Every coordinator ticket has an owner. Existing ones become `master`'s at the
  first start of the new broker. A coordinator sees and acts on its own tickets only; another
  owner's ticket answers 404 as if it did not exist.
- **Wire change:** an unknown `continue_of` now answers **404 instead of 400**, so another owner's
  ticket cannot be told apart from a missing one. Anything that relied on the 400 (none of ours)
  must accept 404.
- **Leases** are per repository and hold across coordinators: `assign_task` takes an optional
  `repo`; without one a lease conflicts with every repo, exactly as today. Another coordinator's
  lease is 409 even with `force`.
- **`inbox`** (new MCP tool, coordinators only): what a connection without pushes (a claude.ai
  connector) reads for its results, questions and messages.
- **Texts:** the worker's `ask_master` answer reads `Answer from the coordinator that owns this
  ticket (question N):`; the "unavailable" note names the ticket's coordinator, not "Master".
- **Unchanged:** worker, CI and app tokens; Creative Studio's app credential; Telegram
  notifications (admin-level, as before); the unit files, launchers and env files (no
  `daemon-reload`); `master`'s own token, pin and OAuth grants; the lockfile (`bun install
  --frozen-lockfile` installs nothing new).

## Before you start

- Note the commit production runs: `git -C ~/cc-ticket-channel log --oneline -1` (the rollback
  target, called `PREV` below).
- If `PREV` is older than `c61c238`, the only other change in this deploy is an optional
  `TICKET_CLAUDE_HOME` in `deploy/bin/ticket-claude-worker`; an installed older launcher keeps
  working, so reinstalling it is optional.
- Pick a quiet window: every adapter restarts once (a ticket running at that moment is reported
  failed "worker stopped"), and the master session reconnects its watcher once.
- Have the owner's password manager open: step 4 prints the admin token once.
- Check that the broker's Bun has `SQL.listen` (the identity reloads depend on it). Run it **as the
  broker unit's user** with the `bun` its unit starts (`systemctl cat ticket-broker` shows the path;
  production: user `ubuntu`, Bun 1.4.5, which has it):

  ```sh
  bun -e 'import {SQL} from "bun"; const s=new SQL("postgres://x@127.0.0.1:1/x"); console.log(typeof s.listen)'
  ```

  It must print `function`. Anything else (`undefined`, an error) means that Bun is too old for this
  release: upgrade it first, or the new broker fails at start.

## 1. Back up

Take the backup as for every goal, before anything changes. First set the two paths every later
step uses, in the shell you deploy from (on another install: `serve`'s `--keys` and
`--database-url-file`):

```sh
KEYS=/home/ubuntu/.ticket-channel
DBURL=$KEYS/database.url
```

The `psql`, `pg_dump` and `pg_restore` commands below never take the database URL as an argument:
an argument shows in `ps` to every user on the host, password included. Define `pgenv` once in that
shell and run it; it exports libpq's `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE` (and
`PGSSLMODE`) from `$DBURL`, which only your own user can read (works in bash and zsh):

```sh
pgenv() {
  eval "$(DBURL="$DBURL" bun - <<'EOF'
const url = new URL((await Bun.file(process.env.DBURL!).text()).trim());
const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
const vars: Record<string, string> = { PGHOST: url.searchParams.get("host") ?? url.hostname.replace(/^\[|\]$/g, ""),
  PGPORT: url.port || "5432", PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password),
  PGDATABASE: decodeURIComponent(url.pathname.slice(1)), PGSSLMODE: url.searchParams.get("sslmode") ?? "" };
for (const [name, value] of Object.entries(vars)) if (value) console.log(`export ${name}=${quote(value)}`);
EOF
)"
}
pgenv
psql -At -c 'SELECT 1'      # prints 1: the variables work
```

Identity commands below take `serve`'s flags. If `serve` has `--oauth-config`, add
`--oauth-config <path>` to each of them (production has none); the commands show it as a comment.

```sh
sudo /usr/local/bin/ticket-pg-backup          # production: pg_dump -Fc into Drive backups/ticket-channel/
# generic:
pg_dump --format=custom --file "tickets-$(date -u +%Y%m%dT%H%M%SZ).dump"     # connects through pgenv's variables
tar -C "$KEYS" -czf "ticket-files-$(date -u +%F).tgz" ticket-files
```

Check that the dump exists and is not empty before going on.

## 2. Stop nothing yet

The old broker, the master session and every adapter keep running through steps 3 and 4.
Migration 20 is additive: two new tables (`identities`, `revoked_keys`), four nullable columns
(`tickets.owner`, `ticket_leases.repo`, `dashboard_sessions.actor` and `.role`) and an index. The old broker
ignores them. It also empties `dashboard_sessions`, which signs everyone out of the old dashboard.

## 3. Fetch and check out the release on the broker host

```sh
cd ~/cc-ticket-channel
git fetch <remote> <release-branch>           # the reviewed head of feat/multi-coordinator (or main once merged)
git log --format='%h %s' HEAD..FETCH_HEAD     # the multi-coordinator commits; no attribution trailers
git merge --ff-only FETCH_HEAD                # production branch fast-forwards
bun install --frozen-lockfile
bun run typecheck
```

From here until step 5 the old broker serves the **new** dashboard files from disk; do steps 4
and 5 back to back.

## 4. Create the admin, before the new broker starts

Every identity command runs `migrate()` first, so **this step applies migration 20**, while the old
broker keeps serving. It writes nothing to `$KEYS`; the token goes to stdout once.

```sh
cd ~/cc-ticket-channel
(umask 077; bun ts/broker.ts add-admin owner --keys "$KEYS" --coordinator master \
   --database-url-file "$DBURL" > ~/owner.admin-token)    # [--oauth-config <path>] if serve has it
```

- Move the token into the owner's password manager, then `shred -u ~/owner.admin-token`. Never
  paste it into a chat, ticket, tmux pane or log.
- Check: `bun ts/broker.ts list-identities --keys "$KEYS" --coordinator master --database-url-file "$DBURL"`
  (plus `--oauth-config <path>` if `serve` has it)
  lists `owner` as admin (and the file actors); `psql -At -c 'SELECT max(version) FROM schema_migrations'`
  (after `pgenv`) prints 20.
- A second admin (a spare, kept offline) is cheap insurance: the last admin cannot be revoked,
  but a lost token would mean another `add-admin` from the VM.

## 5. Restart the broker

```sh
sudo systemctl restart ticket-broker
journalctl -u ticket-broker -n 50 --no-pager     # listener up; no "identities: left out" line
```

The new broker takes its lock, backfills `tickets.owner` for every coordinator ticket that has none
(all of them become `master`'s), loads the DB identities and starts `LISTEN identities_changed`.
Checks:

- `curl -s <public-url>/api/info` answers, `write_queue.retries` 0;
- `SELECT count(*) FROM tickets WHERE creator IS NULL AND owner IS NULL` returns 0;
- `GET /v1/me` with the master token answers `role: "coordinator"`, `coordinator: "master"`;
- the remote `/mcp` `initialize` reports `serverInfo.version` `0.21.0`.

## 6. Sign in to the dashboard as the admin

Open `/dashboard/` and sign in with the admin token. Overview, Tickets, Workers and Chat show the
same data as before; the master token is refused at sign-in. If you drive deploys with a helper
script that keeps a dashboard cookie (for example `ctc-deploy.sh`), sign its cookie in again with the
admin token: the old one ended at step 4, and its pin resets need an admin session.

## 7. Plugin 0.21.0 for the Claude Code watchers

Every machine with an interactive Claude Code watcher (production: the master session only; the
headless `ticket-claude-worker@` units do not load the plugin) gets the new `channel.py` (optional
`repo` on `assign_task`, no `set_worker_model`, new wording). Only `channel.py` and
`.claude-plugin/plugin.json` changed.

- With the marketplace (once the release is on the default branch): `/plugin marketplace update
  cc-ticket-channel`, update `ticket-channel@cc-ticket-channel`; `/plugin` shows 0.21.0.
- Without it (as production deploys are done): copy `channel.py` into the plugin cache
  (`~/.claude/plugins/cache/cc-ticket-channel/ticket-channel/*/`), keeping the old file as
  `channel.py.pre-mc1`, and check it parses (`python3 -c 'import ast,sys; ast.parse(open(sys.argv[1]).read())' <file>`).

Then, while the master session is idle, press **Reset session** for `master` on the dashboard and
reconnect `plugin:ticket-channel:watcher` with `/mcp`. The dashboard shows master online again. A 0.20.0 watcher also works with the new broker (it just never sends
`repo`), so this step can wait for an idle moment.

## 8. Restart the adapters

On every VM with adapters (worker1, worker2, and master for `master-codex`), update the runtime
checkout to the same commit and restart each unit **between tickets**:

```sh
cd ~/ctc-runtime
git fetch <remote> <release-branch>                       # the runtime checkout has not seen the release yet
git merge --ff-only <the release commit>                  # the commit step 3 deployed (git -C ~/cc-ticket-channel rev-parse HEAD on master)
bun install --frozen-lockfile
systemctl --user list-units 'ticket-*@*'                  # the instances to restart
systemctl --user restart ticket-codex@worker1-codex       # one at a time, each while idle
journalctl --user -u ticket-codex@worker1-codex -n 20 --no-pager
```

Restart every `ticket-claude-worker@`, `ticket-codex@` and `ticket-gemini@` instance. Each must come
back online on the dashboard without a pin reset (a clean stop releases its pin). Until an adapter
restarts it accepts chat only from `master` (other coordinators' `message_ticket` steers are
dropped); everything else already works with the new broker.

## 9. A coordinator for the owner's claude.ai connector

```sh
(umask 077; bun ts/broker.ts add-coordinator owner-web --label "Owner (claude.ai)" --keys "$KEYS" \
   --coordinator master --database-url-file "$DBURL" > ~/owner-web.token)    # [--oauth-config <path>] if serve has it
```

The running broker loads it at once (no restart). In claude.ai, remove the Ticket Channel connector
(it was signed in with the `master` token, hence the "master is pinned to another session" 409),
add it again with `<public-url>/mcp`, and paste the new token on the sign-in page; then store the
token in the password manager and `shred -u ~/owner-web.token`. The connector now has its own pin
and its own tickets, and `master` keeps its pin. Its tools include `inbox`; it has no
`set_worker_model`. Issue one coordinator per further person or client the same way; never share a
token between two clients.

## 10. Smoke checks

Use a free worker (say `W`) and a throwaway path. In what follows, **A** is the master session and
**B** the new `owner-web` connector.

1. **Two coordinators at once.** master stays online on the dashboard while B calls `list_workers`;
   neither gets a 409 on its pin. (Wave 1's dashboard still has one Coordinator card, master's;
   per-coordinator cards come in wave 2.)
2. **Leases hold across coordinators.** From A: `assign_task {id: "mc1-smoke-a", worker: W, tier: "S",
   body: "No-op smoke ticket: change nothing and reply ok.", paths: ["docs/mc1-smoke/**"],
   repo: "hairbui76/cc-ticket-channel"}`. While its lease is active (queued, running, or done and not
   yet acked), from B: the same `paths` and `repo`, also to `W`, id `mc1-smoke-b`. B gets **409**:
   the conflict names `W`, the repo, the overlapping globs and A's label, and **no** ticket ID. With
   `force: true` B still gets 409.
3. **Ownership.** From B: `get_task {id: "mc1-smoke-a"}` answers 404; `list_tasks` and
   `search_tickets` show none of A's tickets; `assign_task` with `continue_of: "mc1-smoke-a"` answers
   404.
4. **Routing.** A's result reaches A (channel push), not B. B's `inbox` lists only B's own items.
   Optionally give B a no-op ticket of its own and see its result in B's `inbox`, not in A's session.
5. **Worker chat from B.** With a ticket of B's running on a restarted adapter, B's `message_ticket`
   reaches the agent, prefixed `Message from coordinator "Owner (claude.ai)" about ticket ...`.
6. **Clean up.** A acks `mc1-smoke-a` (its lease ends); B acks or cancels its own.

The existing flow is the real check: master's next ordinary tickets assign, run, report and ack as
before, CI notes for `wip/<ticket-id>` branches reach `master`, and Creative Studio's app tickets
still run (an app ticket's owner stays empty).

## Resetting a coordinator's pin

A DB coordinator (such as `owner-web`) that reconnects from a new client or session gets
`<id> is pinned to another session; reset it from the dashboard`. Wave 1's dashboard has no card for
it (only `master`'s Coordinator card and the Workers cards have **Reset session**; per-coordinator
cards come in wave 2). Use either of these instead:

- **The reset endpoint, from a signed-in admin dashboard session.** In the browser where the
  dashboard is open as the admin, open the developer console on the dashboard page and run

  ```js
  await (await fetch("/api/actors/owner-web/reset-session", { method: "POST", headers: { "X-Ticket-Dashboard": "1" } })).json()
  ```

  It answers `{ok: true, actor: "owner-web", failed_tickets: []}` (a coordinator runs no tickets). With
  a dashboard cookie kept by a helper script (step 6), the same request with curl:

  ```sh
  curl -s -X POST -H 'X-Ticket-Dashboard: 1' -b "$COOKIE_JAR" <public-url>/api/actors/owner-web/reset-session
  ```

  Without the header the broker answers 403, without an admin session 401. The next session that
  calls pins.
- **`rotate <id>`** (see below): it also ends the pin, but it issues a new token, which the client
  must then be given.

## Revoking a token

`bun ts/broker.ts revoke <id> --keys "$KEYS" --coordinator master --database-url-file "$DBURL"`
(plus `--oauth-config <path>` if `serve` has it) ends the identity at once on the running broker: its OAuth grants, dashboard sessions, pin and open
sockets. `rotate <id>` prints a new token for the same ID (its tickets stay). Neither works on
`master` (the `--coordinator` actor), and the last admin cannot be revoked. A revoked coordinator's
tickets keep running; the admin acks, cancels or reassigns them from the dashboard.

**Revoking a worker.** Revoke does not end the worker's tickets, and once it is revoked the
dashboard's **Stop** and **Reset session** refuse it (it is no live actor any more), while cancel and
reassign take queued or blocked tickets only. A ticket it was running would stay `running` for good.
So first:

1. stop assigning to it, and let its running ticket finish, or **Stop** it on its Workers card;
2. reassign or cancel its queued and blocked tickets (dashboard, Tickets);
3. then `revoke` it.

If it was revoked with a ticket still running: `rotate <id>` makes it live again (keep or discard the
printed token), then press **Reset session** on its Workers card (or POST
`/api/actors/<id>/reset-session` as above). That reports its running tickets failed ("reset") to
their owners; reassign or cancel its queued ones, then `revoke <id>` again. To keep the worker
instead, put the rotated token in its token file on the worker VM and restart its unit: it comes
back online under the same ID.

## Rollback

Prefer the code rollback; restore the database only if the data itself must go back.

1. **Code.** In the broker checkout `git checkout PREV` (or reset the production branch to it),
   `bun install --frozen-lockfile`, `sudo systemctl restart ticket-broker`. `PREV` runs on schema 20:
   its `migrate()` finds every version it knows applied and leaves 20 alone, and it ignores the new
   tables and columns. With it:
   - admin tokens and DB coordinators stop working (they exist only in the database); the master
     token signs in to the dashboard again (the admin's sessions are refused: the old code binds a
     session to the master key);
   - **a file-token worker revoked under the new code works again**: `PREV` does not know
     `revoked_keys` and loads every `<keys>/*.token` file. Delete the token file of every worker
     you revoked (`<keys>/<id>.token`, and stop its unit) before you restart on `PREV`;
   - every coordinator ticket is `master`'s again in effect, results of other coordinators' tickets
     go to master, and leases ignore `repo` (any overlap conflicts);
   - the adapters may stay on the new code (without the broker's `from` they accept chat from
     `/v1/me`'s coordinator, as before) or go back to `PREV` with a restart;
   - plugin 0.21.0 also works with `PREV` (the old broker ignores `repo`); restore
     `channel.py.pre-mc1` and reconnect only if you want the old tool list back.
2. **Database (only if needed).** Stop the broker, then restore the step 1 dump and drop the two
   tables migration 20 created. The dump was taken at schema 19, and `pg_restore --clean` drops and
   recreates only what is in it: `tickets`, `ticket_leases` and `dashboard_sessions` come back
   without the new columns and index, `schema_migrations` goes back to 19, but `identities` and
   `revoked_keys` (with its index `identities_id_folded`) stay. Left there, the next deploy's
   `add-admin` re-runs migration 20 and fails with `relation "identities" already exists`.

   ```sh
   sudo systemctl stop ticket-broker
   pgenv                                                                  # step 1's helper: no URL on the command line
   pg_restore --clean --if-exists -d "$PGDATABASE" <step 1 dump>          # -d is required: without it pg_restore prints SQL
   psql -c 'DROP TABLE IF EXISTS identities, revoked_keys'
   psql -At -c 'SELECT max(version) FROM schema_migrations'               # must print 19
   tar -C "$KEYS" -xzf ticket-files-<date>.tgz                            # the matching files
   ```

   Then start `PREV` (step 1 of the rollback). Restoring into a newly created, empty database
   and pointing `database.url` at it avoids the leftovers too. Either way this loses every ticket,
   message and identity since the backup, and dashboard sessions are gone.

Deploying again after the **code** rollback (1 alone) needs no extra step: the new broker backfills
the owner of any ticket the old one created, and the identities are still in the table. After a
**database** restore, deploy as from the start (step 1 on): migration 20 runs again from `add-admin`,
and the admin and coordinators must be issued again.
