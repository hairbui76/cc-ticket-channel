# Install and run the broker

English · [Tiếng Việt](install.vi.md) · [README](../../README.md)

The broker is one process plus one PostgreSQL 16 database. The [quick start](../../README.md#quick-start) covers the usual Docker install; this page has the details and the other ways to run it.

- [Docker](#docker)
- [Public URL](#public-url)
- [The coordinator's ID and name](#the-coordinators-id-and-name)
- [Native install](#native-install)
- [Upgrade](#upgrade)
- [Import an old SQLite store](#import-an-old-sqlite-store)
- [Behind a reverse proxy](#behind-a-reverse-proxy)
- [Cloudflare Tunnel](#cloudflare-tunnel)
- [Unix domain socket](#unix-domain-socket)

## Docker

Install Docker with Compose first. Then follow the [quick start](../../README.md#quick-start). It creates:

| Path | Content |
|---|---|
| `.env` | Settings Compose reads on every command: `TICKET_COORDINATOR`, and `TICKET_UID` and `TICKET_GID`, the host user that owns `data/`. Without it, export the same variables in every shell that runs `docker compose`. |
| `data/postgres-password`, `data/database-url` | The database password and URL, readable by you only. |
| `data/keys/<id>.token` | One token file for the coordinator and one for each worker made with `init` or `add-worker`. Copy only each actor's `data/keys/<id>.token` to their private token file. |
| volume `pgdata` | The database. |

Run `init` once. Repeat `--worker` for each ID you want. With no worker flags, it creates `B` and `C` for compatibility.

Docker publishes port 8765 to the host loopback interface. To use another host port, change the left number of `"127.0.0.1:8765:8765"` in `compose.yaml`, for example `"127.0.0.1:9000:8765"`. PostgreSQL 16 runs as the `db` service with its data in the `pgdata` volume. It is not published, and only the broker reaches it through `data/database-url`.

**Back up.** History is kept forever, so back up that volume, for example with `docker compose exec db pg_dump -U ticket tickets`.

To add a worker later, use the same Compose environment and restart the broker to reload identities.

```bash
docker compose run --rm broker add-worker --keys /data/keys --worker qa
docker compose restart broker
```

The restart is needed only for token files. A worker created on the dashboard's Identities tab works at once ([Identities](identities.md#the-identities-tab)).

Any other broker command runs the same way: `docker compose run --rm broker <command> ...`. `docker compose run --rm broker --help` lists them all.

## Public URL

For remote MCP with OAuth and a `Secure` dashboard cookie, set the public URL before starting: `TICKET_PUBLIC_URL=https://tickets.example.com docker compose up -d`. The broker also accepts `--public-url`. To keep it, put `TICKET_PUBLIC_URL=https://tickets.example.com` in `.env`.

The public URL also turns on the sign-in page that claude.ai uses ([Remote MCP](coordinators.md#remote-mcp-claudeai-and-other-clients)) and adds links to [Telegram messages](dashboard.md#telegram-notifications).

The dashboard is at `/dashboard/`, and only an admin signs in, with its ID and password (`add-admin --password` or `set-password`, see [Passwords](identities.md#passwords)). A coordinator's token does not open it.

## The coordinator's ID and name

An *actor* is anyone the broker knows by an ID: a coordinator, a worker or an admin. The coordinator's actor ID is `A` unless you set `TICKET_COORDINATOR=master` (or pass `--coordinator master` to `serve`, `init` and `add-worker`); `init` then creates `data/keys/master.token` and the broker requires it. The examples in these guides use `master`; `A` is the old default. The launchers in `deploy/bin/` already assume `master`.

Every other token file in the keys directory is a worker, except the ones made with `add-ci` (a CI runner, [docs/ci.md](../ci.md)) and `add-app` (an app that may assign tickets to a fixed list of workers). Further coordinators and the admins are database identities ([Identities and sign-in](identities.md)).

The dashboard and the `/mcp` instructions show the coordinator by its ID, or by `TICKET_COORDINATOR_LABEL` (`--coordinator-label`) when set; the label must not be another actor's ID. Clients ask `GET /v1/me` (bearer key only, no session, no pin) for their role and the coordinator's ID; on an older broker that answers 404 they assume `A`. To rename an existing coordinator, see [Rename the coordinator](identities.md#rename-the-coordinator).

## Native install

You need Bun and a PostgreSQL 16 database. Run the TypeScript broker with Bun from the repository root.

```bash
bun install --frozen-lockfile
bun run broker init --keys ~/.ticket-channel --coordinator master --worker review --worker docs
# Now write ~/.ticket-channel/database-url: one line with a postgres:// URL, readable only by the broker user.
bun run broker serve --keys ~/.ticket-channel --coordinator master --database-url-file ~/.ticket-channel/database-url
```

`init` creates the keys directory itself and refuses one that already exists.

`serve` reads the database URL from `--database-url-file`, or from `TICKET_DATABASE_URL` when the flag is absent. Schema migrations run at startup. Create the first admin with [`add-admin`](identities.md#command-line).

If you run it as a service, give it a stop timeout of at least 35 seconds ([why](development.md#concurrency-model)). Run one broker at a time against each database. Keep PostgreSQL close to the broker, preferably on the same host or private network.

## Upgrade

Back up the database, get the new version and restart. Schema migrations run at startup.

```bash
docker compose exec db pg_dump -U ticket tickets > "tickets-$(date +%F).sql"
git pull
docker compose build
docker compose up -d
```

For a native install: `git pull`, `bun install --frozen-lockfile`, then restart `serve`. Read [CHANGELOG.md](../../CHANGELOG.md) first. Two upgrades need a step before the new broker starts:

- **To 0.21.0 or later from an older version:** `add-admin` must run before the new broker starts ([runbook](../deploy/2026-12-20-multi-coordinator-wave1.md)).
- **To 0.22.0 or later:** every dashboard session ends, so `set-password` for the admin must run before the new broker starts ([runbook](../deploy/2026-12-22-passwords-identities.md)).

Then update the worker checkouts and the [Claude Code plugin](coordinators.md#claude-code-plugin).

## Import an old SQLite store

To bring tickets and OAuth grants over from the old SQLite store, stop the old broker, copy its file to `data/tickets.sqlite3` and run the migration once. It is safe to repeat.

```bash
docker compose run --rm broker migrate-sqlite --db /data/tickets.sqlite3 --database-url-file /data/database-url
```

The copy is idempotent, keeps ticket order and leaves timestamps of old tickets empty. The same for a native install:

```bash
bun run broker migrate-sqlite --db ~/.ticket-channel/tickets.sqlite3 --database-url-file ~/.ticket-channel/database-url
```

Then pass the existing key directory and OAuth config to `bun run broker serve`.

## Behind a reverse proxy

The broker limits sign-ins and other public requests per client address. The per-address rate uses the TCP peer's address, so behind a proxy every client shares the proxy's limit. Name the proxy with `serve --trusted-proxy IP` (repeatable, default none; plain IP addresses, no ranges). With Compose, add the flag to the broker's `command` in `compose.yaml`.

- Only for a request from a trusted proxy does the broker read `X-Forwarded-For`; the client is its right-most entry that is not itself a trusted proxy.
- A malformed header falls back to the peer, and a client that is not a trusted proxy cannot change its address with the header.
- Behind any reverse proxy on TCP, `--trusted-proxy` is required for the per-client password failure limit too, not only for the rate: without it every external client shares the proxy's address, and ten wrong passwords from anyone block that ID's sign-in for everyone for 15 minutes.
- Workers that reach the broker through an SSH tunnel arrive from 127.0.0.1 and need no flag.

The limits themselves are in [Failed sign-ins](identities.md#failed-sign-ins).

**On a Unix socket** (`serve --socket`, [below](#unix-domain-socket)) there is no TCP peer, and only local processes such as `cloudflared` can connect, so the broker takes the client's address from the proxy's `CF-Connecting-IP` header, or else from the right-most `X-Forwarded-For` entry that is not a `--trusted-proxy`. Malformed `X-Forwarded-For` entries are skipped. Because the broker trusts `CF-Connecting-IP` on the socket, the proxy in front of it must set that header itself or strip it from what clients send (cloudflared sets it); otherwise a client chooses its own address. A request that names no address, such as a local watcher using `TICKET_SOCKET`, has no per-client password limit and no per-address rate, only the global in-flight cap. Its failures are never pooled, so they cannot lock an ID out for anyone else, and the broker logs this once per page.

## Cloudflare Tunnel

With a named tunnel, add a public hostname such as `tickets.example.com` on a domain in Cloudflare. Point it at `http://127.0.0.1:8765` and run `cloudflared` on the broker host. The watcher uses HTTPS for tools and WebSocket for events on the same hostname. Keep authentication enabled at the broker. A Cloudflare Access browser-login page cannot serve as the watcher's authentication endpoint.

`cloudflared` on TCP counts as a reverse proxy: name the address the broker sees with [`--trusted-proxy`](#behind-a-reverse-proxy) (127.0.0.1 for a native broker; with Docker, the gateway address of the Compose network), or use the Unix socket below.

A watcher or worker then uses the hostname:

```bash
TICKET_ACTOR=review TICKET_BROKER=https://tickets.example.com \
  claude --dangerously-load-development-channels server:ticket-channel
```

## Unix domain socket

To use a **Unix domain socket** between `cloudflared` and the broker, start the native broker with `--socket /absolute/private/path/tickets.sock`. Run both processes under the same OS user so `cloudflared` can access the socket. Put the socket in an existing private directory. In the locally managed tunnel's YAML, set the origin as follows.

```yaml
ingress:
  - hostname: tickets.example.com
    service: unix:/absolute/private/path/tickets.sock
  - service: http_status:404
```

Remote watchers still use the HTTPS hostname. A watcher on the broker host can set `TICKET_SOCKET=/absolute/private/path/tickets.sock` to connect directly, bypassing the tunnel. If a forced shutdown leaves the socket file behind, verify that the broker has stopped before removing it.

[Cloudflare Tunnel origin protocols](https://developers.cloudflare.com/tunnel/concepts/routing/)
