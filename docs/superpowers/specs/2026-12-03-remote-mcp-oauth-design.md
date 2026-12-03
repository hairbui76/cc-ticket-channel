# Remote MCP endpoint with OAuth and bearer auth — design

Date: 2026-12-03 · Status: draft for approval

## Intent

Today an MCP client reaches the broker only through the local stdio watcher (`channel.py`),
which needs `uv`, Python and a clone of this repo on every machine. The owner wants to add the
ticket broker to **Claude Desktop and claude.ai (web/mobile) as a remote connector by URL**,
with nothing installed locally. Clients that can send a fixed header (Claude Code
`--transport http --header`, Codex) should be able to use an actor's existing bearer token
directly.

So the broker itself becomes a remote MCP server at `https://<public-host>/mcp`, and it also
acts as its own OAuth 2.1 authorization server, because Claude's custom connectors require
OAuth. A person signs in on the authorization page by pasting an actor token once. The token
they paste decides which actor the connector acts as.

## Goals

1. `POST /mcp` speaks MCP Streamable HTTP. It is stateless and answers every request with JSON.
2. `/mcp` accepts two kinds of credential in `Authorization: Bearer …`:
   - an existing static actor token (`<keys>/<actor>.token`);
   - an access token issued by the broker's own OAuth server (below).
3. Built-in OAuth 2.1 authorization server, compatible with the MCP authorization spec:
   protected-resource metadata, authorization-server metadata, dynamic client registration,
   authorization code with mandatory PKCE S256, rotating refresh tokens, revocation.
4. The sign-in page asks for an actor token, and that token decides the actor.
5. MCP tools map 1:1 onto the existing `operate()` operations and the existing role rules,
   plus `execute` (Code Mode batch).
6. Assignments and results created through `/mcp` still push WebSocket events to connected
   watchers, exactly as `/v1/tools/*` does today.
7. The current `/v1/tools/*`, `/v1/events` and watcher behaviour stay unchanged.

## Non-goals (v1)

- Server-initiated messages over MCP (SSE streams, `notifications/*` push to remote clients).
  Remote clients poll with `list_tasks` / `get_task`. Push stays with Channels watchers.
- Client ID Metadata Documents (URL-shaped `client_id`). DCR is enough for Claude clients.
  Leaving it out also avoids outbound fetches (SSRF surface).
- Sign-in with GitHub or a password, more than one coordinator, OIDC/ID tokens, and a token
  introspection endpoint for third parties.
- The monitoring dashboard. That is a separate project that comes next (see "Relation to the
  dashboard").

## Anti-goals (failure even if it "works")

- Weakening the existing watcher, WebSocket or static-token auth.
- Storing any token, code or client secret in plaintext. Store SHA-256 digests only.
- Any OAuth path without PKCE S256, any open redirect, or a redirect URI that does not exactly
  match a registered one.
- Deriving issuer or resource URLs from request `Host` / `X-Forwarded-*` headers (spoofable).
- Logging tokens, codes, secrets or request bodies.

## Constraints

- Runtime: Bun + TypeScript, `bun:sqlite`, no new dependencies (same style as `broker.ts`:
  hand-written, strict input validation, `RequestError` for 4xx).
- The broker is deployed behind a TLS-terminating ingress
  (`https://tickets.hairbui76.id.vn` → `http://10.19.46.83:8765`). The broker sees plain HTTP.
- A single process and a single SQLite file (`--db`). OAuth state lives in the same database.
- Ingress has `limit-rps: 10` per client IP.

## Approaches considered

1. **Hand-written MCP + OAuth inside the broker (chosen).** Add `ts/mcp.ts` and `ts/oauth.ts`,
   routed from `Bun.serve`, with tools calling `operate()` directly. This matches the repo's
   style, adds no dependencies and keeps one process. We own spec compliance, so tests plus
   real-client checks are part of done.
2. Official `@modelcontextprotocol/sdk`. It handles protocol framing, but its auth router is
   Express-based and does not fit `Bun.serve`, so we would still hand-write OAuth or add Express.
   Many dependencies for little gain.
3. A separate proxy service in front of the broker. It would have to hold every actor's static
   token to call `/v1/tools` on users' behalf, which adds another secret store and another
   process. Rejected.

## Decided design

### Configuration

- New `serve` flag `--public-url URL`, for example `https://tickets.hairbui76.id.vn`. It must
  be `https:` (except `http://127.0.0.1` / `http://localhost` for tests) and have no path,
  query or fragment.
  - issuer = `<public-url>`
  - resource = `<public-url>/mcp`
- Without `--public-url`, `/mcp` still works with static bearer tokens, but every OAuth endpoint
  returns 404 and 401 responses carry no `resource_metadata`.

### Routing (added to `Bun.serve` fetch; existing routes untouched)

| Method + path | Auth | Purpose |
|---|---|---|
| `POST /mcp` | Bearer (static or OAuth) | MCP JSON-RPC |
| `GET /mcp`, `DELETE /mcp` | — | 405 (no SSE stream, no sessions) |
| `GET /.well-known/oauth-protected-resource` and `…/oauth-protected-resource/mcp` | none | RFC 9728 metadata |
| `GET /.well-known/oauth-authorization-server` | none | RFC 8414 metadata |
| `POST /oauth/register` | none | RFC 7591 DCR |
| `GET /oauth/authorize` | none | sign-in page (paste token) |
| `POST /oauth/authorize` | pasted actor token + CSRF | issue code, redirect |
| `POST /oauth/token` | client auth / PKCE | code → tokens, refresh |
| `POST /oauth/revoke` | client auth | RFC 7009 |

The current `maxRequestBodySize` (128 KiB) applies to all of these.

### MCP endpoint

- Transport: Streamable HTTP, stateless.
  - No `Mcp-Session-Id` is issued, and any that is sent is ignored.
  - A JSON-RPC request gets `200 application/json`.
  - A notification or response gets `202` with an empty body.
  - A JSON array (batch) gets a JSON-RPC error.
  - `GET` and `DELETE` get 405.
- Protocol versions supported: `2025-11-25`, `2025-06-18`, `2025-03-26`.
  - `initialize` echoes the client's version if it is supported, otherwise the newest.
  - A request with an unsupported `MCP-Protocol-Version` header gets 400.
- Methods: `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`.
  Anything else returns JSON-RPC `-32601`.
- `initialize` returns `capabilities: { tools: { listChanged: false } }`,
  `serverInfo { name: "ticket-channel", version }` and role-specific `instructions`. The
  instructions reuse the wording of `channel.py`, adapted to polling: "check `list_tasks` for
  new work/results".
- Tools by role. The input schemas mirror `operate()` validation.
  - Coordinator `A`: `list_workers`, `list_tasks`, `get_task`, `assign_task`, `ack_result`,
    `execute`.
  - Workers: `list_tasks`, `get_task`, `claim_task`, `finish_task`, `execute`.
- `tools/call` wraps the call through one shared code path with `/v1/tools/*` (refactor below):
  - success returns `content: [{type:"text", text: JSON}]` plus `structuredContent`;
  - a `RequestError` returns `isError: true` with the message, which is a tool error, not a
    protocol error;
  - an unknown tool returns `-32602`.
- Origin check (spec requirement against DNS rebinding): a missing `Origin` is allowed;
  otherwise it must equal the public origin or appear in an optional `--mcp-allow-origin`
  list. Anything else gets 403.
- On 401 the response carries
  `WWW-Authenticate: Bearer resource_metadata="<public-url>/.well-known/oauth-protected-resource/mcp"`.

### Shared dispatch refactor (`broker.ts`)

Extract today's inline logic (identify → expiry check → `operate` or `batch.immediate` → push
`events` to `connected` watchers) into `dispatch(identity, op, args)`. Both `/v1/tools/*` and
MCP `tools/call` use it, so WebSocket fan-out behaves the same either way.

### Credentials for `/mcp`

`Auth` resolves a bearer token in this order:

1. Static actor token, using the existing digest map.
2. Broker-issued OAuth access token. Its digest is looked up in `oauth_tokens`. It must be
   `kind=access`, not revoked, unexpired, have `resource` = `<public-url>/mcp`, and have a
   `key_digest` that is still a currently loaded static key.
3. The existing external introspection, if `--oauth-config` is set.

Broker-issued access tokens are valid **only on `/mcp`**. `/v1/*` keeps accepting only static
tokens and externally introspected tokens, as today.

Binding each grant to the static key digest means that rotating or deleting an actor's
`.token` file (and restarting the broker) revokes every OAuth grant made with it.

### OAuth server details

- **Metadata.**
  - Protected resource: `resource`, `authorization_servers: [issuer]`,
    `bearer_methods_supported: ["header"]`, `scopes_supported: ["tickets"]`.
  - Authorization server: `issuer`, the endpoints above,
    `response_types_supported: ["code"]`,
    `grant_types_supported: ["authorization_code","refresh_token"]`,
    `code_challenge_methods_supported: ["S256"]`,
    `token_endpoint_auth_methods_supported: ["none","client_secret_post","client_secret_basic"]`,
    `revocation_endpoint_auth_methods_supported` (same list), `scopes_supported: ["tickets"]`,
    `authorization_response_iss_parameter_supported: true`.
  - Both responses carry `Cache-Control: max-age=300` and `Access-Control-Allow-Origin: *`.
- **DCR** `POST /oauth/register` takes JSON.
  - `redirect_uris` is required: 1 to 5 entries. Each must be `https:`, or loopback `http:`
    (`127.0.0.1`, `[::1]`, `localhost`, any port), with no fragment and at most 512 characters.
  - `token_endpoint_auth_method` is `none` (the default) or `client_secret_post` /
    `client_secret_basic`. The secret is shown once and stored as a digest.
  - `grant_types` and `response_types`, if present, must be subsets of the supported ones.
  - `client_name` is optional, at most 100 characters, and stored as text.
  - Returns 201 with the RFC 7591 response.
  - Caps: 500 clients in total. Clients unused for 90 days are pruned at startup and once a day.
  - Errors use the RFC 7591 JSON form (`invalid_redirect_uri`, `invalid_client_metadata`).
- **Authorize, GET.**
  - Validates `client_id`, and `redirect_uri` by exact match against the registered list (it
    may be omitted only when exactly one is registered).
  - If the client or the redirect URI is invalid, it renders an error page and never
    redirects.
  - Otherwise it validates `response_type=code`, `code_challenge` (43–128 base64url
    characters) with `code_challenge_method=S256` (required), `scope` (empty or `tickets`) and
    `resource` (absent or equal to `<public-url>/mcp`). Failures redirect with the RFC 6749
    error and `state`.
  - It renders a small self-contained HTML page:
    - client name and redirect host (HTML-escaped);
    - a password-type field "Actor token";
    - Approve / Deny;
    - hidden fields carrying the request parameters plus a CSRF token.
  - The CSRF token is an HMAC over the parameters and a 10-minute timestamp. The key is random
    per process start, so a restart invalidates open forms, which is acceptable.
  - Response headers:
    - `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; form-action 'self' <redirect origin>; frame-ancestors 'none'`
      (the redirect origin is needed because browsers apply `form-action` to the post-submit
      redirect);
    - `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`.
- **Authorize, POST.**
  - Re-validates everything and checks the CSRF token.
  - Deny redirects with `error=access_denied`.
  - The pasted value is checked against the **static** actor tokens only.
  - Failures are counted in a global sliding window of 10 failures per 5 minutes; past that
    the endpoint answers 429 for 5 minutes.
  - Success stores the authorization code with: code digest, `client_id`, `redirect_uri`,
    `code_challenge`, actor, `key_digest`, resource, scope, and a 5-minute expiry. The code is
    single-use.
  - It then redirects 302 to `redirect_uri?code=…&state=…&iss=<issuer>`.
- **Token** `POST /oauth/token` takes `application/x-www-form-urlencoded`.
  - Client authentication: confidential clients use Basic or a post secret; public clients
    send `client_id` only.
  - `authorization_code` needs a matching client, `redirect_uri` and code, and the PKCE S256
    verifier must match. The code is consumed atomically. Reusing a code revokes every token
    issued from it.
  - `refresh_token` rotates: the old one is invalidated and a new pair is returned in the same
    *family*. Presenting a refresh token that was already used revokes the whole family.
  - Token lifetimes: access 1 hour, refresh 30 days (sliding with each rotation).
  - Tokens are 32 random bytes, base64url.
  - Responses carry `Cache-Control: no-store`, and errors use the RFC 6749 JSON form.
- **Revoke** `POST /oauth/revoke` follows RFC 7009. It accepts either token type and always
  returns 200. Revoking a refresh token revokes its family.
- **CORS.** Metadata, register, token and revoke send `Access-Control-Allow-Origin: *`, with
  no credentials since there are no cookies. `/mcp` sends CORS only for allowed origins.

### Storage (new tables in the existing SQLite DB)

```sql
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY, secret_digest TEXT, auth_method TEXT NOT NULL,
  redirect_uris TEXT NOT NULL, client_name TEXT, created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_digest TEXT PRIMARY KEY, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL, actor TEXT NOT NULL, key_digest TEXT NOT NULL,
  resource TEXT NOT NULL, scope TEXT NOT NULL, family TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_digest TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('access','refresh')),
  family TEXT NOT NULL, client_id TEXT NOT NULL, actor TEXT NOT NULL, key_digest TEXT NOT NULL,
  resource TEXT NOT NULL, scope TEXT NOT NULL, expires_at INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0, revoked INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS oauth_tokens_family ON oauth_tokens(family);
```

Expired codes and tokens are purged at startup and every hour. Times are Unix milliseconds.

### Docs and deployment

- README (EN + VI): a "Remote MCP" section.
  - Claude Desktop / claude.ai: Settings → Connectors → Add custom connector →
    `https://<host>/mcp`, then paste the actor token on the sign-in page.
  - Claude Code: `claude mcp add --transport http ticket https://<host>/mcp --header "Authorization: Bearer <token>"`,
    or leave the header off to use OAuth.
  - Codex: the equivalent with `bearer_token_env_var`.
- This deployment adds `--public-url https://tickets.hairbui76.id.vn` to the `ticket-broker`
  systemd unit on the `master` VM. The existing ingress already routes `/` to the broker, so it
  needs no changes.

## Verification (definition of done)

- `bun test` covers:
  - metadata JSON;
  - DCR validation;
  - authorize GET/POST: bad client, bad redirect, missing PKCE, CSRF, wrong token, rate limit,
    deny;
  - token exchange: PKCE mismatch, code reuse revokes the family, refresh rotation and reuse
    detection, expiry;
  - revoke;
  - `/mcp` with a static token and with an OAuth token: initialize, version negotiation,
    tools/list per role, tools/call success and error, notifications 202, GET 405, batch
    rejected, Origin check;
  - OAuth access token rejected on `/v1/*`;
  - grant invalidated when the static key changes;
  - assigning through `/mcp` pushes a WebSocket event to a connected watcher.
- `bun run typecheck` and the existing `smoke_test.py` still pass.
- Manual checks:
  - Claude Code adds the server with a bearer header and lists and calls tools;
  - Claude Code adds it without a header and completes OAuth in a browser;
  - the owner adds it as a Claude Desktop custom connector and assigns a ticket that a worker
    completes.

## Relation to the dashboard (next project)

The owner also wants a monitoring page for managing tickets and seeing status and history. It
will be designed separately. Two things here are deliberately reusable:

- the sign-in page and its "paste actor token" verification (so the dashboard can be gated by
  the same mechanism);
- `dispatch()` as the single write path.

The current `tickets` table has no timestamps or event history. The dashboard design will
decide how to add them, so v1 here does not change that table.

## Left to the builder

- File and function layout inside `ts/mcp.ts` and `ts/oauth.ts`, and the HTML/CSS of the
  sign-in page (keep it small, no external assets).
- Exact JSON Schemas for tool inputs, as long as they match `operate()` validation.
- How the purge and prune timers are scheduled.
- The exact text of the role instructions.

## Implementation notes (2026-12-03)

These changes were made while building, compared with the draft above:

- `oauth_codes` has an extra `used` column. A code is marked used (rather than deleted) so that a
  replay can be detected and its token family revoked.
- Clients that never complete a sign-in are pruned after 24 hours. Open registration therefore
  cannot fill the 500-client cap for long.
- The sign-in lockout is **global**: 10 failures in 5 minutes block the form for 5 minutes for
  everyone. This was accepted for a single-owner broker. An attacker can briefly delay new
  connector sign-ins, but cannot guess a 256-bit token.
- `serverInfo.version` is `0.4.0`.
- Tests are in `ts/remote.test.ts` (20 end-to-end cases against a real broker process). The
  existing `smoke_test.py` passes against the TypeScript broker.
