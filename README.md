# Ticket Channel for Claude Code

English · [Tiếng Việt](README.vi.md)

A assigns tickets to B or C. A Python broker stores the tickets in SQLite and pushes events through WebSocket. Each watcher forwards those events into its running Claude Code session over MCP stdio. Idle watchers make no model calls. Claude Code uses the authentication and usage limits of each signed-in session.

## Run locally

Use Python 3.10+ and a Claude Code organization with support for custom Channels. Run the broker from this repository.

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python smoke_test.py
.venv/bin/python broker.py init --keys ~/.ticket-channel
.venv/bin/python broker.py serve --keys ~/.ticket-channel --db ~/.ticket-channel/tickets.sqlite3
```

Run `init` only once. It generates one application Bearer token per actor. Give each worker only its own token. Register the watcher from the project where Claude Code will work. Replace the example path with this repository's absolute path.

```bash
CHANNEL_DIR=/path/to/cc-ticket-channel
claude mcp add --transport stdio ticket-channel -- "$CHANNEL_DIR/.venv/bin/python" "$CHANNEL_DIR/channel.py"
```

Open separate terminals and run one line in each.

```bash
TICKET_ACTOR=A claude --dangerously-load-development-channels server:ticket-channel
TICKET_ACTOR=B claude --dangerously-load-development-channels server:ticket-channel
TICKET_ACTOR=C claude --dangerously-load-development-channels server:ticket-channel
```

Ask A to assign a read-only task to B and another to C. Each worker should receive an `assigned` event, claim its ticket and get the body in the same call, then report the outcome. A gets a `result` event and acknowledges it. Workers that reconnect can recover queued tickets and inspect previously claimed ones before resuming. Acknowledgement stops result replay. The broker does not automatically retry external side effects.

## OAuth 2.0 and Bearer tokens

Authentication applies to **watcher → broker** HTTP requests and WebSocket handshakes. Claude Code loads the watcher over MCP stdio, so there is no remote MCP endpoint or interactive MCP OAuth flow. Both credential types travel in the `Authorization: Bearer` header.

For OAuth, configure a provider that supports the **Client Credentials** grant, HTTP Basic client authentication and **RFC 7662 token introspection** over HTTPS. Register distinct client IDs for A, B and C. Grant each access to the broker audience and scope. The introspection response must contain `active`, `client_id`, `iss`, `aud`, `scope` and `exp`. The broker disconnects WebSockets when the presented token expires. The watcher obtains fresh credentials and reconnects.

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

Start the broker with `--oauth-config ~/.ticket-channel/broker-oauth.json`. Add `--keys ~/.ticket-channel` to accept static Bearer tokens at the same time. You can run OAuth-only by using just `--oauth-config`.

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

To use a **Unix domain socket** between `cloudflared` and the broker, start the broker with `--socket /absolute/private/path/tickets.sock`. Run both processes under the same OS user so `cloudflared` can access the socket. Put the socket in an existing private directory. In the locally managed tunnel's YAML, set the origin as follows.

```yaml
ingress:
  - hostname: tickets.example.com
    service: unix:/absolute/private/path/tickets.sock
  - service: http_status:404
```

Remote watchers still use the HTTPS hostname. A watcher on the broker host can set `TICKET_SOCKET=/absolute/private/path/tickets.sock` to connect directly, bypassing the tunnel. If a forced shutdown leaves the socket file behind, verify that the broker has stopped before removing it. Keep the SQLite file on the broker's local disk.

[Claude Code Channels](https://code.claude.com/docs/en/channels) · [Cloudflare Tunnel origin protocols](https://developers.cloudflare.com/tunnel/concepts/routing/) · [OAuth token introspection](https://www.rfc-editor.org/rfc/rfc7662)
