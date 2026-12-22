# Identities and sign-in

English · [Tiếng Việt](identities.vi.md) · [README](../../README.md)

Everyone who connects has an ID and a role. People sign in with an ID and a password; machines use tokens. An ID with its role is an *identity*.

- [Roles](#roles)
- [Where identities live](#where-identities-live)
- [Passwords](#passwords)
- [Failed sign-ins](#failed-sign-ins)
- [The Identities tab](#the-identities-tab)
- [Command line](#command-line)
- [Rotate, revoke and delete](#rotate-revoke-and-delete)
- [Sessions and pins](#sessions-and-pins)
- [Rename the coordinator](#rename-the-coordinator)
- [Tokens and OAuth for machines](#tokens-and-oauth-for-machines)

## Roles

| Role | Who | Can |
|---|---|---|
| Admin | the owner or an operator | sign in to the dashboard with ID and password; see and act on every ticket; worker defaults (the Workers cards), settings, notifications, session resets; issue, rotate and revoke identities and set their passwords (CLI or the Identities tab) |
| Coordinator | one person or client each | assign to any worker; see and control only its own tickets; receive its own tickets' results, questions and notes |
| Worker | a program that runs an AI agent | claim, work, report; what it sends is routed by ticket |

These guides also call an admin the *operator*. An admin is not a coordinator: it works on the dashboard only and cannot connect to `/mcp` or claude.ai. (The token printed for an admin opens nothing; its password is what counts.) A coordinator cannot sign in to the dashboard yet.

A worker running one coordinator's ticket can read files from another's (accepted: there is no per-identity sandbox).

## Where identities live

- **Token files** in the keys directory: the first coordinator (the `--coordinator` ID, `A` by default) and the workers made with `init` or `add-worker`. The broker reads them at start.
- **The database:** the admins, further coordinators, and workers created on the Identities tab. Running brokers apply every change at once (`LISTEN identities_changed`); no restart.
- **The OAuth config**, if you use [your own OAuth provider](#oauth-client-credentials).

An ID is 1 to 64 letters, digits, dots, dashes or underscores and starts with a letter or digit.

## Passwords

- **Who has a password.** Admins and coordinators may hold one (the `--coordinator` actor too); workers never do. Passwords are 8 to 256 characters of any kind, not trimmed, stored as argon2id hashes and never logged. They are normalized to Unicode NFC before hashing and before each check (the length counts after it), so a Vietnamese passphrase typed with composed or decomposed accents is the same password. An identity without a password cannot sign in on either page.
- **Where it is used.** The dashboard sign-in page admits **admins**; the OAuth consent page that the claude.ai or Claude Desktop connector opens admits **coordinators**. Neither page accepts a pasted token, and workers do not use the consent page (they connect with their token through the adapter). Every refusal (unknown ID, wrong password, no password, revoked, a role the page does not take) reads the same: "ID or password not accepted".
- **The first password and recovery** come from the CLI on the broker host, which always works: `set-password <id>` (flags as [below](#command-line)) reads the password twice from the terminal without echo, or its first line from stdin with `--stdin`. `add-admin` and `add-coordinator` take `--password` to set one at creation. A locked-out admin recovers the same way.
- **How a coordinator gets a password.** The admin sets it (Identities tab, **Set password**, or `set-password <id>`) and hands it to that person, who then connects claude.ai with the coordinator's ID and that password. Coordinators cannot sign in to the dashboard yet, so they cannot change it themselves; ask the admin to reset it.
- **Changing your own password.** A signed-in admin opens **Change password** in the top bar (current password, new one twice). It ends that admin's other dashboard sessions and password-based OAuth grants; the current session stays.
- **What ends what.** A password change or reset ends the identity's password dashboard sessions and password-based OAuth grants. `rotate` ends the token's access (static bearer, token-based OAuth grants, pin) and keeps those password sign-ins. `revoke` ends everything and clears the password; a rotate that later brings the identity back gives it no password until one is set again. Connector grants made by pasting a token before 0.22.0 keep working until that token is rotated.

Tokens stay for machines: worker adapters, the `--coordinator` actor's watcher, CI, apps, and MCP clients that send a fixed `Authorization: Bearer` header.

## Failed sign-ins

10 failures in 15 minutes for one (ID, client address) pair block that pair for 15 minutes (429 with a retry hint), counted together across both pages. A stranger guessing an ID locks only their own address, never the person. The limit is in memory (a restart clears it), and setting or resetting the ID's password clears it.

On top of it, the public writes' gate applies: at most 8 at once broker-wide, plus a per-address rate. The argon2 verify runs inside that cap, so a flood of sign-in attempts can make everyone's sign-in wait or get a 429 while it lasts, but cannot lock anyone out. The in-flight cap is shared with `/oauth/token`, so such a flood can also delay connectors' token exchanges and refreshes (429 until it passes; access tokens already issued keep working). The client address is resolved as described under [Behind a reverse proxy](install.md#behind-a-reverse-proxy).

## The Identities tab

The dashboard's **Identities** tab shows one table of every identity with its role, label, source (file, db, oauth-config), state, password (set or not, and when it was changed), whether it is online (pinned session, last seen) and its open tickets. Actions:

- **New identity**: role, ID, label and an optional password. The token is shown once, with a copy button.
- **Rotate token**: a new token, shown once.
- **Set password** and **Reset session**.
- **Revoke**, confirmed by typing the ID.
- **Delete…** for a revoked identity without history ([below](#rotate-revoke-and-delete)).

Every action is an event (`identity_issued`, `identity_rotated`, `identity_revoked`, `identity_deleted`, `password_set`, `password_changed`) naming the acting admin (`cli` for the CLI), never a secret.

To add a person: create a coordinator with a password, then give the person the ID, the password and the URL `https://<host>/mcp` ([claude.ai steps](coordinators.md#remote-mcp-claudeai-and-other-clients)).

## Command line

The same actions, on the broker host. The commands take `serve`'s `--keys`, `--oauth-config` and `--coordinator` (to check IDs against the file actors) and its database URL; each one runs the migrations first, writes nothing to `<keys>`, and prints a new token once.

With Docker (`TICKET_COORDINATOR` comes from `.env`):

```bash
docker compose run --rm broker set-password owner --keys /data/keys --database-url-file /data/database-url
```

Native:

```bash
# serve's own flags (add --oauth-config <path> to each command if serve has one); works in bash and zsh
KEYS="$HOME/.ticket-channel"
DBURL="$HOME/.ticket-channel/database-url"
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

Never paste a token into a chat, ticket or log.

## Rotate, revoke and delete

- **Revoke** ends everything the identity holds in one transaction (its token, password, OAuth grants, dashboard sessions and pin) and closes its open sockets.
- **Rotate** ends what the old token opened (the static bearer, token-based OAuth grants and the pin) but keeps the identity's password dashboard sessions and password-based OAuth grants. It also works on a file-token worker (the file is then ignored; delete it by hand).
- **Delete** (`delete-identity <id>`) frees the ID. It works only for a revoked identity that was issued in the database and has no history (no tickets, messages, events or usage); otherwise the dashboard's button is disabled and shows why.
- The `--coordinator` actor can be neither revoked nor rotated, and the last admin cannot be revoked. ID clashes are refused.
- A revoked coordinator's tickets keep their owner; queued and running ones go on, and the admin can ack, cancel or reassign them.
- **Revoking a worker.** Revoke does not end a worker's tickets, and a revoked worker can no longer be stopped or reset. Let its running ticket finish (or Stop it) and reassign or cancel its queued ones first; if it was revoked mid-ticket, `rotate` it, press **Reset session** on its Workers card (its running tickets fail with "reset"), then revoke it again ([runbook](../deploy/2026-12-20-multi-coordinator-wave1.md#revoking-a-token)).

## Sessions and pins

Each actor keeps one session. Watchers send `X-Ticket-Session` with an id made once per process, and the broker pins the actor to the first session it sees. A restarted watcher process is refused with 409 until the owner presses **Reset session** in the dashboard (`POST /api/actors/<id>/reset-session`). The dashboard is served at `/dashboard/`; only admins sign in, with their ID and password.

- **Resetting a coordinator's pin.** A coordinator that reconnects from another session gets `<id> is pinned to another session; reset it from the dashboard`. Press **Reset session** on its row of the Identities tab (it calls `POST /api/actors/<id>/reset-session`, which answers `{ok: true, actor: "<id>", failed_tickets: []}`). `rotate <id>` also ends the pin, with a new token.

The worker adapters release their pin when they stop cleanly, so they need no reset ([Stop and exit codes](workers.md#stop-restart-and-exit-codes)).

## Rename the coordinator

`rename-actor` renames an actor ID in every table and event field that stores one, in one transaction, for example the coordinator `A` to `master`. Free text such as ticket bodies and messages stays unchanged. Stop the broker first: every running broker holds a PostgreSQL advisory lock, and `rename-actor` refuses while it is held, while other clients are connected (unless `--ignore-other-connections`), when it cannot lock the tables it changes within 5 s, when the database schema is not the one this version of the broker creates (start that broker once to migrate, then stop it), and when the new ID already has rows. It exits 0 when it renamed (or there was nothing to do, or it was already renamed), 1 when it refused or failed, and 2 on a usage error. The URL comes from `--database-url-file`, else `--database-url`, else `TICKET_DATABASE_URL`, else `DATABASE_URL`, and is never printed.

```bash
pg_dump --format=custom --file "tickets-$(date +%F).dump" "$(cat ~/.ticket-channel/database-url)"
bun run broker rename-actor --from A --to master --database-url-file ~/.ticket-channel/database-url --dry-run
bun run broker rename-actor --from A --to master --database-url-file ~/.ticket-channel/database-url
mv ~/.ticket-channel/A.token ~/.ticket-channel/master.token   # the broker's key; same content
bun run broker serve --keys ~/.ticket-channel --coordinator master --database-url-file ~/.ticket-channel/database-url
```

Then rename what lives outside the database: the `actors` entry in the OAuth config, if you use one; on the coordinator's machine `~/.ticket-channel/A.token` and `A.account` (to `master.*`); and the watcher's `TICKET_ACTOR` and token file path. Restart the watcher, then press **Reset session** for `master` if its pin was a watcher session. Token-based OAuth grants keep working, because they are bound to the unchanged key and their rows are renamed. Password sign-ins of the renamed actor (dashboard sessions and password-based OAuth grants) end, because they are bound to its ID: sign in again.

## Tokens and OAuth for machines

This section is about the connection from a watcher or worker to the broker, not about [the claude.ai sign-in](coordinators.md#remote-mcp-claudeai-and-other-clients). It covers HTTP requests and WebSocket handshakes. Both credential types travel in the `Authorization: Bearer` header.

- **Static bearer token** (the default): the token from a token file or from **New identity**. The broker reads its files from `--keys`; a watcher or worker reads `~/.ticket-channel/<actor>.token` or `TICKET_TOKEN_FILE`.
- **OAuth 2.0** from your own provider, below. The plugin's watcher and the Codex worker support it.

### OAuth client credentials

For OAuth, configure a provider that supports the **Client Credentials** grant, HTTP Basic client authentication and **RFC 7662 token introspection** over HTTPS. Register a distinct client ID for the coordinator and for each worker. Add each actor to the OAuth config and restart the broker after changes. Grant each access to the broker audience and scope. The introspection response must contain `active`, `client_id`, `iss`, `aud`, `scope` and `exp`. The broker disconnects WebSockets when the presented token expires. The watcher obtains fresh credentials and reconnects.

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
  "actors": {"master": "ticket-master", "review": "ticket-review"}
}
```

Successful introspection results are cached for five seconds by default, never past the token expiry. Set `cache_seconds` to `0` to disable caching. An existing WebSocket is checked on its next connection or closed at token expiry.

Start the broker with `--oauth-config ~/.ticket-channel/broker-oauth.json`. For Compose, put the file under `data/` and add `--oauth-config /data/broker-oauth.json` to the broker command. Add `--keys ~/.ticket-channel` to accept static Bearer tokens at the same time. You can run OAuth-only by using just `--oauth-config`.

For each watcher, save a different private JSON file with the credentials for its own actor. This is an example for `review`.

```json
{
  "token_url": "https://id.example.com/oauth2/token",
  "client_id": "ticket-review",
  "client_secret": "replace-with-worker-secret",
  "scope": "tickets",
  "audience": "https://tickets.example.com"
}
```

Omit the optional `audience` field if the provider binds the audience at registration and does not accept it in the token request. Set file permissions to `600`. Start the session with `TICKET_OAUTH_CONFIG` pointing to the file. For static Bearer, leave that variable unset and use the default token file or set `TICKET_TOKEN_FILE`.

```bash
TICKET_ACTOR=review TICKET_OAUTH_CONFIG="$HOME/.ticket-channel/review.oauth.json" \
  claude --dangerously-load-development-channels server:ticket-channel
```

[OAuth token introspection (RFC 7662)](https://www.rfc-editor.org/rfc/rfc7662)
