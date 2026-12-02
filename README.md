# Ticket Channel for Claude Code

English · [Tiếng Việt](README.vi.md)

Coordinator A assigns tickets to one or more named workers. A Rust broker stores the tickets in SQLite and pushes events through WebSocket. Each watcher forwards those events into its running Claude Code session over MCP stdio. Idle watchers make no model calls. Claude Code uses the authentication and usage limits of each signed-in session.

## Start the broker with Docker

Clone this repository and run the commands below from its root. Install Docker with Compose first.

```bash
git clone https://github.com/hairbui76/cc-ticket-channel.git
cd cc-ticket-channel
mkdir -p data
chmod 700 data
export TICKET_UID="$(id -u)" TICKET_GID="$(id -g)"
docker compose build
docker compose run --rm broker init --keys /data/keys --worker review --worker docs --worker tests
docker compose up -d
```

Run `init` once. Repeat `--worker` for each ID you want. With no worker flags, it creates `B` and `C` for compatibility. Copy only each actor's `data/keys/<id>.token` to their private token file. Docker publishes port 8765 to the host loopback interface and stores SQLite under `data/`.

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
TICKET_ACTOR=review TICKET_TOKEN_FILE="$HOME/.ticket-channel/review.token" \
  claude --dangerously-load-development-channels plugin:ticket-channel@cc-ticket-channel
```

Use the development-channel flag for this custom plugin or use `--channels plugin:ticket-channel@cc-ticket-channel` if your organization has allowlisted it. From coordinator A, use `list_workers` to see registered IDs and their connection status. Assign each ticket to one worker ID. Workers can connect later and receive their queued work.

## Native install and upgrade

Build and install the broker with Rust 1.100 or newer from the repository root.

```bash
cargo install --locked --path .
ticket-broker init --keys ~/.ticket-channel --worker review --worker docs
ticket-broker serve --keys ~/.ticket-channel --db ~/.ticket-channel/tickets.sqlite3
```

For an upgrade from the Python broker, stop the old process and pass its existing key directory and SQLite database to `ticket-broker serve`. Use the existing OAuth configuration with `--oauth-config` if applicable. Run the Rust smoke test from the repository root with `cargo build --release --locked` followed by `uv run --no-project --with-requirements requirements.txt python smoke_test.py`.

To register the watcher directly in a project, run the following in that project and use the `server:ticket-channel` target in the session's development-channel flag.

```bash
CHANNEL_DIR=/path/to/cc-ticket-channel
claude mcp add --transport stdio --env MCP_PROTOCOL_NEGOTIATION=legacy ticket-channel -- \
  uv run --no-project --with-requirements "$CHANNEL_DIR/requirements.txt" python "$CHANNEL_DIR/channel.py"
```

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

Remote watchers still use the HTTPS hostname. A watcher on the broker host can set `TICKET_SOCKET=/absolute/private/path/tickets.sock` to connect directly, bypassing the tunnel. If a forced shutdown leaves the socket file behind, verify that the broker has stopped before removing it. Keep the SQLite file on the broker's local disk.

[Claude Code Channels](https://code.claude.com/docs/en/channels) · [Cloudflare Tunnel origin protocols](https://developers.cloudflare.com/tunnel/concepts/routing/) · [OAuth token introspection](https://www.rfc-editor.org/rfc/rfc7662)
