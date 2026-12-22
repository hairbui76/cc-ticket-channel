# Deploy runbook: passwords and the Identities tab

Date: 2026-12-22 · Release: branch `feat/passwords-identities` (migration 21, plugin 0.22.0) · Design:
[docs/superpowers/specs/2026-12-22-passwords-identities-ui-design.md](../superpowers/specs/2026-12-22-passwords-identities-ui-design.md)

People now sign in with an ID and a password, on the dashboard (admins) and on the OAuth consent page
that the claude.ai connector opens (coordinators). Tokens stay for machines. The dashboard gets an
Identities tab ([README: Sign-in, passwords and the Identities tab](../../README.md#sign-in-passwords-and-the-identities-tab)).
The production mapping is the one of the [wave 1 runbook](2026-12-20-multi-coordinator-wave1.md):

| Production | Generic |
| --- | --- |
| LXD VM `master`, user `ubuntu` (`sudo lxc exec master -- su - ubuntu` from the host) | the broker host, as the broker's user |
| broker checkout `/home/ubuntu/cc-ticket-channel` (branch `production`) | the broker checkout |
| system unit `ticket-broker` (`serve --keys /home/ubuntu/.ticket-channel --database-url-file /home/ubuntu/.ticket-channel/database.url ... --coordinator master --trusted-proxy 10.19.46.1 ...`) | however `serve` runs |
| `KEYS=/home/ubuntu/.ticket-channel`, `DBURL=/home/ubuntu/.ticket-channel/database.url` | `serve`'s `--keys` and `--database-url-file` |
| admin `owner`, coordinator `owner-web` (the claude.ai connector), both DB identities without passwords | your admins and the coordinators people connect with |
| coordinator `master`: a Claude Code session in tmux `master-claude` on master, with the plugin's `channel.py` watcher (static token) | the `--coordinator` actor's watcher session |
| public URL `https://tickets.hairbui76.id.vn` | `--public-url` |

Use the `serve` flags of **your** unit in every identity command below: at least `--keys`,
`--coordinator` (production: `master`) and `--oauth-config` if `serve` has it (production has none).
Without the right `--coordinator` the command fails with `Configure coordinator A and at least one
worker`.

## What changes for the people using it

- **The dashboard asks for an ID and a password**, admins only. A pasted token is refused. Every
  dashboard session ends when migration 21 runs (step 4); that is why `set-password owner` runs
  before the new broker starts. Without a password the admin cannot sign in to the dashboard at all
  (the CLI on the VM still works: `set-password` is also the recovery).
- **The consent page asks for a coordinator's ID and password.** Admins and workers are refused there;
  workers keep connecting with their token through the adapters (they never used this page in
  production). The `owner-web` connector made with a pasted token **keeps working** after the deploy
  (its grant stays bound to its token); reconnecting it with the password is step 9.
- **Rotate keeps password sign-ins.** `rotate` ends the token's static bearer, token-based OAuth grants
  and pin, but keeps the identity's password dashboard sessions and password-based OAuth grants. A
  password change or reset ends exactly those; `revoke` ends everything and clears the password.
- **Identities tab** (admin): list, create, rotate, set or reset a password, reset a session, revoke.
  It also gives every DB coordinator a **Reset session** button (wave 1 had none).
- **Failed sign-ins** are limited per (ID, client address): 10 in 15 minutes block that pair for 15
  minutes. A stranger guessing `owner` locks only their own address. The old global limit (any 10
  failures locked every sign-in) is gone.
- **Trade-off, accepted:** the argon2 verify runs inside the public writes' gate (8 at once
  broker-wide, plus a per-address rate). A flood of sign-in attempts from many addresses can make
  sign-ins wait or answer 429 ("Too many sign-ins at once" on the consent page, "Too many requests" on
  the dashboard) while it lasts. It cannot lock anyone out, and the broker's own writes are not
  delayed beyond those 8 jobs.
- **Unchanged:** `/v1/*`, the static bearer on `/mcp`, worker, CI and app tokens, `master`'s token,
  pin and watcher, the adapters, `channel.py`, the unit files and launchers (no `daemon-reload`),
  the lockfile (`bun install --frozen-lockfile` installs nothing new).

## Before you start

- Note the commit production runs: `git -C ~/cc-ticket-channel log --oneline -1`. It should be
  `227967f` (plugin 0.21.1), the rollback target, called `PREV` below.
- Choose the two passwords (12 to 256 characters, any characters) in the owner's password manager:
  one for `owner`, one for `owner-web`. Never paste one into a chat, ticket, tmux scrollback or log.
- Pick a moment when nobody needs the dashboard for a few minutes: steps 4 and 5 run back to back,
  and in between the old broker serves the new sign-in page, which it cannot answer.
- If a helper script keeps a dashboard cookie (for example `ctc-deploy.sh`), it signs in with a
  token today. After step 5 it must post `{"id": "owner", "password": "..."}` to `/api/session`
  instead (read from a file only its user can read); until it does, its pin resets fail with 401.

## 1. Back up

In the shell you deploy from, set the paths and define `pgenv` (the same helper as the
[wave 1 runbook, step 1](2026-12-20-multi-coordinator-wave1.md#1-back-up)): it exports libpq's
`PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE` (and `PGSSLMODE`) from `$DBURL`, so no
database URL ever appears on a command line (`ps` shows arguments to every user). Works in bash and
zsh.

```sh
KEYS=/home/ubuntu/.ticket-channel
DBURL=$KEYS/database.url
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
psql -At -c 'SELECT 1'                                       # prints 1
psql -At -c 'SELECT max(version) FROM schema_migrations'     # prints 20
sudo /usr/local/bin/ticket-pg-backup                         # production: pg_dump -Fc into Drive backups/ticket-channel/
# generic:
pg_dump --format=custom --file "tickets-$(date -u +%Y%m%dT%H%M%SZ).dump"
tar -C "$KEYS" -czf "ticket-files-$(date -u +%F).tgz" ticket-files
```

Check that the dump exists and is not empty before going on. This release writes nothing new under
`$KEYS`; the files archive only keeps the ticket files matching the dump.

## 2. Stop nothing yet

The old broker, the master session and every adapter keep running. Migration 21 is additive: two
nullable columns on `identities` (`password_hash`, `password_changed_at`), which the old broker
ignores. It also empties `dashboard_sessions`, which signs everyone out of the old dashboard.

## 3. Fetch and check out the release on the broker host

```sh
cd ~/cc-ticket-channel
git fetch <remote> <release-branch>           # the reviewed head of feat/passwords-identities (or main once merged)
git log --format='%h %s' HEAD..FETCH_HEAD     # the passwords commits; no attribution trailers
git diff --stat HEAD FETCH_HEAD -- channel.py 'ts/*-worker.ts' ts/worker-policy.ts deploy/bin deploy/systemd bun.lock
                                              # expected: empty (see steps 7 and 8)
git merge --ff-only FETCH_HEAD                # production branch fast-forwards
bun install --frozen-lockfile
bun run typecheck
```

From here until step 5 the old broker serves the **new** dashboard files from disk (the ID and
password form, which the old broker refuses); do steps 4 and 5 back to back.

## 4. Set the passwords, before the new broker starts

Every identity command runs `migrate()` first, so **the first `set-password` applies migration 21**
(and ends every dashboard session) while the old broker keeps serving. `set-password` reads the
password twice from the terminal without echo and prints nothing secret.

```sh
cd ~/cc-ticket-channel
bun ts/broker.ts set-password owner --keys "$KEYS" --coordinator master --database-url-file "$DBURL"
bun ts/broker.ts set-password owner-web --keys "$KEYS" --coordinator master --database-url-file "$DBURL"
                                              # [--oauth-config <path>] on each if serve has it
```

Each prints `set-password: password set for <id>`. Without a terminal (a script), read the password
into a shell variable and pipe it with `--stdin`; `printf` is a shell builtin, so the password never
appears in `ps`:

```sh
IFS= read -rs PW && printf '%s\n' "$PW" | bun ts/broker.ts set-password owner --stdin \
  --keys "$KEYS" --coordinator master --database-url-file "$DBURL"; unset PW
```

Checks (after `pgenv`):

```sh
psql -At -c 'SELECT max(version) FROM schema_migrations'                 # prints 21
psql -At -c "SELECT id, role, password_hash IS NOT NULL, password_changed_at IS NOT NULL
             FROM identities WHERE id IN ('owner','owner-web')"          # both t|t
psql -At -c 'SELECT count(*) FROM dashboard_sessions'                    # prints 0
psql -At -c "SELECT kind, data->>'id', data->>'by' FROM events
             WHERE kind = 'password_set' ORDER BY id DESC LIMIT 2"       # password_set|owner-web|cli, password_set|owner|cli
```

`master` gets no password here: it signs in nowhere with one (its watcher uses its token). A spare
admin with a password, kept offline, is cheap insurance: `add-admin <id> --password`.

## 5. Restart the broker

```sh
sudo systemctl restart ticket-broker
journalctl -u ticket-broker -n 50 --no-pager     # listener up; no "identities: left out" line
```

Checks:

- `curl -s <public-url>/api/info` answers, `write_queue.retries` 0;
- a token is refused at sign-in (no secret in this request):
  `curl -s -X POST -H 'content-type: application/json' -H 'X-Ticket-Dashboard: 1' --data '{"token":"x"}' <public-url>/api/session`
  answers 400 `Sign in with your ID and password`;
- a wrong password is refused: the same with `--data '{"id":"owner","password":"not the password"}'`
  answers 401 `ID or password not accepted` (it counts one failure for your address; 10 would block it
  for 15 minutes).

Production sits behind ingress-nginx on TCP with `--trusted-proxy 10.19.46.1`, so the client address
for the failure limit is the right-most `X-Forwarded-For` entry that is not 10.19.46.1. An install
behind `serve --socket` (cloudflared) must make sure the proxy sets or strips `CF-Connecting-IP`; a
request with no resolvable address has no per-client failure limit, only the global in-flight cap,
and the broker logs that once per page.

## 6. Sign in as `owner` and check the Identities tab

Open `<public-url>/dashboard/`, sign in with ID `owner` and its password. The top bar names `owner`.
Overview, Tickets, Workers and Chat show the same data as before. Open **Identities**:

- every actor `list-identities` prints is there: `owner` (admin, db, password set), `owner-web`
  (coordinator, db, password set), `master` (coordinator, file, no password), each worker (file,
  password "—") and any further DB identity;
- `master` shows Set password and Reset session but no Rotate or Revoke; `owner`, while it is the only
  admin, shows no Revoke;
- `master` and the online workers show Online.

If a helper script keeps a dashboard cookie, sign it in again now with the password (see "Before you
start").

## 7. Plugin cache (`channel.py`)

`channel.py` has not changed since `227967f` (step 3's `git diff` is empty for it), and only
`.claude-plugin/plugin.json`'s version moved to 0.22.0. Nothing to copy into the plugin cache and no
watcher reconnect for the plugin's sake. (If step 3 showed a `channel.py` change, copy it into
`~/.claude/plugins/cache/cc-ticket-channel/ticket-channel/*/` as in the
[wave 1 runbook, step 7](2026-12-20-multi-coordinator-wave1.md#7-plugin-0210-for-the-claude-code-watchers).)

## 8. Adapters

The adapter code (`ts/claude-worker.ts`, `ts/codex-worker.ts`, `ts/gemini-worker.ts`, their helpers,
`ts/worker-policy.ts`, `deploy/bin`) is unchanged since `227967f`; the adapters import only
`isObject`, `RequestError`, `storableText`, `DEFAULT_COORDINATOR` and `actorId` from `ts/auth.ts`,
which did not change either. **No adapter restart.** Bringing `~/ctc-runtime` to the release commit
can wait for the next adapter change. (If step 3 showed changes there, update and restart as in the
[wave 1 runbook, step 8](2026-12-20-multi-coordinator-wave1.md#8-restart-the-adapters).)

## 9. The claude.ai connector: `owner-web` with its password, then master's pin

Today the claude.ai connector holds `master`'s pin (it was signed in with the `master` token, hence
"master is pinned to another session" on the master session's side).

1. In claude.ai, Settings, Connectors: remove the Ticket Channel connector, then add it again with
   `<public-url>/mcp`. The consent page opens: enter ID `owner-web` and its password, approve. The
   connector now acts as `owner-web` with its own pin and its own tickets; its `list_workers` works and
   it has `inbox`.
2. If the connector answers `owner-web is pinned to another session`, press **Reset session** on
   `owner-web`'s row of the Identities tab, then retry.
3. Free `master`'s pin from the old connector: while the master session is idle, press **Reset
   session** on `master`'s row of the Identities tab (or its Coordinator card), then in tmux
   `master-claude` reconnect `plugin:ticket-channel:watcher` with `/mcp`. The dashboard shows master
   online again.
4. Optional, to end the old connector's grant now rather than at its expiry (refresh tokens last 30
   days): `master` cannot be rotated, so revoke its OAuth tokens in the database. The master watcher
   uses its static token, not OAuth; check first that nothing else connects as `master` by OAuth:

   ```sh
   pgenv
   psql -At -c "SELECT client_id, kind, count(*) FROM oauth_tokens WHERE actor = 'master' AND NOT revoked GROUP BY 1, 2"
   psql -c "UPDATE oauth_tokens SET revoked = true WHERE actor = 'master' AND NOT revoked"
   ```

   Access tokens are checked against the table on every request, so this takes effect at once.

## 10. Smoke checks

1. **Dashboard password session.** Signed in as `owner` (step 6), Tickets and Workers load; **Sign out**
   then sign in again works.
2. **Consent refusals read the same.** With the connector flow (or a second connector attempt), a
   wrong password, an unknown ID, `owner` (an admin) and a worker ID each answer "ID or password not
   accepted".
3. **Two coordinators.** `master` stays online while the `owner-web` connector calls `list_workers`;
   neither gets a 409.
4. **Rotate keeps the password grant** (optional, it gives `owner-web` a new token): Identities,
   `owner-web`, **Rotate token**, close the dialog (the token is not needed: people use the password).
   The connector keeps working. `owner-web`'s old token is refused on `/mcp`.
5. **Audit.** `psql -At -c "SELECT kind, data->>'id', data->>'by' FROM events WHERE kind LIKE 'identity_%' OR kind LIKE 'password_%' ORDER BY id DESC LIMIT 5"`
   lists what was done, with `by` = `cli` or `owner`, and no secret.

The existing flow is the real check: master's next ordinary tickets assign, run, report and ack as
before, and the workers stay online without a pin reset.

## Rollback

Prefer the code rollback; restore the database only if the data itself must go back.

1. **Code.** In the broker checkout `git checkout PREV` (`227967f`, or reset the production branch to
   it), `bun install --frozen-lockfile`, `sudo systemctl restart ticket-broker`. `PREV` runs on schema
   21: its `migrate()` finds every version it knows applied and leaves 21 alone, and it ignores the
   two new columns (a password-only row, such as one for `master` if a password was set on it, has no
   key and is skipped). With it:
   - **people sign in with tokens again**: `owner` with its admin token on the dashboard, the
     connector with `owner-web`'s token on the consent page. The token is the one in the password
     manager, unless it was rotated after the deploy;
   - **dashboard sessions were wiped** at step 4, and the sessions opened with a password are refused
     by `PREV` (they are bound to the password, not a key): sign in again with the admin token, and
     the helper script's cookie too;
   - password-based OAuth grants (the `owner-web` connector of step 9) stop working: reconnect the
     connector by pasting `owner-web`'s token. Grants made with a pasted token keep working;
   - identities issued, rotated or revoked on the Identities tab stay as they are (the same table and
     rules as the CLI). A token shown by the tab is a normal token for `PREV`;
   - the adapters and `channel.py` did not change: nothing to do there.

   Deploying again after the code rollback needs no extra step: the passwords are still in the table.
   Run step 5 on (restart on the release, sign in with the password).
2. **Database (only if needed).** Stop the broker, then restore the step 1 dump. It was taken at
   schema 20, and `pg_restore --clean` drops and recreates `identities` from the dump, so the two
   columns go with it and `schema_migrations` goes back to 20:

   ```sh
   sudo systemctl stop ticket-broker
   pgenv
   pg_restore --clean --if-exists -d "$PGDATABASE" <step 1 dump>          # -d is required: without it pg_restore prints SQL
   psql -At -c 'SELECT max(version) FROM schema_migrations'               # must print 20
   psql -At -c "SELECT count(*) FROM information_schema.columns WHERE table_name = 'identities' AND column_name = 'password_hash'"   # 0
   ```

   Then start `PREV` (step 1 of the rollback). This loses every ticket, message and identity change
   since the backup, and dashboard sessions are gone. Deploying again after a database restore starts
   from step 1: `set-password` re-runs migration 21.
