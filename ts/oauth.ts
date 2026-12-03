// Built-in OAuth 2.1 authorization server for the remote MCP endpoint.
// A person signs in by pasting an actor's static token; grants are bound to that key's digest,
// so rotating or deleting the .token file (and restarting) revokes every grant made with it.
// Only SHA-256 digests of codes, tokens and client secrets are stored.
import type { Database } from "bun:sqlite";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Auth, Identity, digest, isObject } from "./auth";

export const SCOPE = "tickets";
const ACCESS_TTL = 60 * 60 * 1000;
const REFRESH_TTL = 30 * 24 * 60 * 60 * 1000;
const CODE_TTL = 5 * 60 * 1000;
const FORM_TTL = 10 * 60 * 1000;
const CLIENT_IDLE = 90 * 24 * 60 * 60 * 1000;
const UNUSED_CLIENT_TTL = 24 * 60 * 60 * 1000;
const MAX_CLIENTS = 500;
const FAILURE_WINDOW = 5 * 60 * 1000;
const MAX_FAILURES = 10;
const AUTH_METHODS = ["none", "client_secret_post", "client_secret_basic"];
const GRANT_TYPES = ["authorization_code", "refresh_token"];
const NO_STORE = { "cache-control": "no-store", pragma: "no-cache" };
const CORS = { "access-control-allow-origin": "*" };

export const oauthSchema = `
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY, secret_digest TEXT, auth_method TEXT NOT NULL,
  redirect_uris TEXT NOT NULL, client_name TEXT, created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_digest TEXT PRIMARY KEY, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL, actor TEXT NOT NULL, key_digest TEXT NOT NULL,
  resource TEXT NOT NULL, scope TEXT NOT NULL, family TEXT NOT NULL,
  expires_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_digest TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('access','refresh')),
  family TEXT NOT NULL, client_id TEXT NOT NULL, actor TEXT NOT NULL, key_digest TEXT NOT NULL,
  resource TEXT NOT NULL, scope TEXT NOT NULL, expires_at INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0, revoked INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS oauth_tokens_family ON oauth_tokens(family);
`;

type Client = {
  client_id: string; secret_digest: string | null; auth_method: string;
  redirect_uris: string; client_name: string | null; created_at: number; last_used_at: number;
};
type CodeRow = {
  code_digest: string; client_id: string; redirect_uri: string; code_challenge: string;
  actor: string; key_digest: string; resource: string; scope: string; family: string;
  expires_at: number; used: number;
};
type TokenRow = {
  token_digest: string; kind: "access" | "refresh"; family: string; client_id: string;
  actor: string; key_digest: string; resource: string; scope: string; expires_at: number;
  used: number; revoked: number;
};
type Authz = {
  client_id: string; redirect_uri: string; state: string | null;
  code_challenge: string; scope: string; resource: string;
};

class OAuthError extends Error {
  constructor(readonly status: number, readonly code: string, readonly description?: string) {
    super(code);
  }
}

const newSecret = () => randomBytes(32).toString("base64url");
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, ch =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

function sameDigest(a: string, b: string) {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function validPublicUrl(value: string): string {
  const url = new URL(value);
  const loopback = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !loopback) || url.username || url.password
      || (url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) {
    throw new Error("--public-url must be an https origin without path, query or fragment");
  }
  return url.origin;
}

function validRedirect(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 512 || value.includes("#")) return false;
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
}

function formValue(value: string): string | null {
  // RFC 6749 2.3.1: client credentials in Basic auth are form-urlencoded first.
  try { return new URLSearchParams("v=" + value).get("v"); } catch { return null; }
}

export class OAuthServer {
  readonly issuer: string;
  readonly resource: string;
  readonly resourceMetadataUrl: string;
  private formKey = randomBytes(32);
  private failures: number[] = [];
  private lockedUntil = 0;
  private q;

  constructor(private db: Database, private auth: Auth, publicUrl: string) {
    this.issuer = validPublicUrl(publicUrl);
    this.resource = this.issuer + "/mcp";
    this.resourceMetadataUrl = this.issuer + "/.well-known/oauth-protected-resource/mcp";
    db.exec(oauthSchema);
    this.q = {
      client: db.query<Client, [string]>("SELECT * FROM oauth_clients WHERE client_id=?"),
      countClients: db.query<{ n: number }, []>("SELECT count(*) AS n FROM oauth_clients"),
      insertClient: db.query("INSERT INTO oauth_clients(client_id,secret_digest,auth_method,redirect_uris,client_name,created_at,last_used_at) VALUES (?,?,?,?,?,?,?)"),
      touchClient: db.query("UPDATE oauth_clients SET last_used_at=? WHERE client_id=?"),
      insertCode: db.query("INSERT INTO oauth_codes(code_digest,client_id,redirect_uri,code_challenge,actor,key_digest,resource,scope,family,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?)"),
      code: db.query<CodeRow, [string]>("SELECT * FROM oauth_codes WHERE code_digest=?"),
      useCode: db.query("UPDATE oauth_codes SET used=1 WHERE code_digest=? AND used=0"),
      insertToken: db.query("INSERT INTO oauth_tokens(token_digest,kind,family,client_id,actor,key_digest,resource,scope,expires_at) VALUES (?,?,?,?,?,?,?,?,?)"),
      token: db.query<TokenRow, [string]>("SELECT * FROM oauth_tokens WHERE token_digest=?"),
      useToken: db.query("UPDATE oauth_tokens SET used=1 WHERE token_digest=? AND used=0"),
      revokeToken: db.query("UPDATE oauth_tokens SET revoked=1 WHERE token_digest=?"),
      revokeFamily: db.query("UPDATE oauth_tokens SET revoked=1 WHERE family=?"),
    };
    this.purge();
  }

  /**
   * Drop expired codes/tokens, clients idle for 90 days with no live tokens, and clients that never
   * completed a sign-in within a day (so open registration cannot fill the table for long).
   */
  purge(now = Date.now()) {
    this.db.query("DELETE FROM oauth_codes WHERE expires_at<?").run(now);
    this.db.query("DELETE FROM oauth_tokens WHERE expires_at<?").run(now);
    this.db.query(`DELETE FROM oauth_clients WHERE last_used_at<? AND client_id NOT IN
      (SELECT client_id FROM oauth_tokens WHERE revoked=0)`).run(now - CLIENT_IDLE);
    this.db.query("DELETE FROM oauth_clients WHERE last_used_at=created_at AND created_at<?").run(now - UNUSED_CLIENT_TTL);
  }

  /** Resolve a broker-issued access token for the /mcp resource. */
  verifyAccess(token: string): Identity | undefined {
    const row = this.q.token.get(digest(token));
    if (!row || row.kind !== "access" || row.revoked || row.expires_at <= Date.now()
        || row.resource !== this.resource || !this.auth.hasKey(row.key_digest)) return;
    return { actor: row.actor, expires: row.expires_at };
  }

  /** Handle an OAuth or metadata request, or return undefined when the path is not ours. */
  async handle(request: Request, url: URL): Promise<Response | undefined> {
    const path = url.pathname;
    const known = path === "/.well-known/oauth-protected-resource"
      || path === "/.well-known/oauth-protected-resource/mcp"
      || path === "/.well-known/oauth-authorization-server"
      || path.startsWith("/oauth/");
    if (!known) return;
    try {
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: {
          ...CORS, "access-control-allow-methods": "GET, POST",
          "access-control-allow-headers": "authorization, content-type, mcp-protocol-version",
          "access-control-max-age": "600" } });
      }
      if (path.startsWith("/.well-known/oauth-protected-resource")) {
        this.method(request, "GET");
        return Response.json(this.resourceMetadata(), { headers: { ...CORS, "cache-control": "max-age=300" } });
      }
      if (path === "/.well-known/oauth-authorization-server") {
        this.method(request, "GET");
        return Response.json(this.serverMetadata(), { headers: { ...CORS, "cache-control": "max-age=300" } });
      }
      if (path === "/oauth/register") { this.method(request, "POST"); return await this.register(request); }
      if (path === "/oauth/token") { this.method(request, "POST"); return await this.tokenEndpoint(request); }
      if (path === "/oauth/revoke") { this.method(request, "POST"); return await this.revoke(request); }
      if (path === "/oauth/authorize") {
        if (request.method === "GET") return this.authorizeGet(url.searchParams);
        this.method(request, "POST");
        return await this.authorizePost(request);
      }
      throw new OAuthError(404, "not_found", "Unknown endpoint");
    } catch (error) {
      if (error instanceof OAuthError) {
        const body: Record<string, string> = { error: error.code };
        if (error.description) body.error_description = error.description;
        const headers: Record<string, string> = { ...NO_STORE, ...CORS };
        if (error.code === "invalid_client" && error.status === 401) headers["www-authenticate"] = 'Basic realm="ticket-channel"';
        return Response.json(body, { status: error.status, headers });
      }
      throw error;
    }
  }

  resourceMetadata() {
    return {
      resource: this.resource,
      authorization_servers: [this.issuer],
      bearer_methods_supported: ["header"],
      scopes_supported: [SCOPE],
      resource_name: "Ticket Channel broker",
    };
  }

  serverMetadata() {
    return {
      issuer: this.issuer,
      authorization_endpoint: this.issuer + "/oauth/authorize",
      token_endpoint: this.issuer + "/oauth/token",
      registration_endpoint: this.issuer + "/oauth/register",
      revocation_endpoint: this.issuer + "/oauth/revoke",
      response_types_supported: ["code"],
      grant_types_supported: GRANT_TYPES,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: AUTH_METHODS,
      revocation_endpoint_auth_methods_supported: AUTH_METHODS,
      scopes_supported: [SCOPE],
      authorization_response_iss_parameter_supported: true,
    };
  }

  private method(request: Request, expected: string) {
    if (request.method !== expected) throw new OAuthError(405, "invalid_request", "Method not allowed");
  }

  // ---- RFC 7591 dynamic client registration ----
  private async register(request: Request): Promise<Response> {
    let body: unknown;
    try { body = await request.json(); }
    catch { throw new OAuthError(400, "invalid_client_metadata", "Expected a JSON object"); }
    if (!isObject(body)) throw new OAuthError(400, "invalid_client_metadata", "Expected a JSON object");
    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || uris.length < 1 || uris.length > 5 || !uris.every(validRedirect)
        || new Set(uris).size !== uris.length) {
      throw new OAuthError(400, "invalid_redirect_uri", "Provide 1-5 https or loopback http redirect URIs without fragments");
    }
    const method = body.token_endpoint_auth_method ?? "none";
    if (typeof method !== "string" || !AUTH_METHODS.includes(method)) {
      throw new OAuthError(400, "invalid_client_metadata", "Unsupported token_endpoint_auth_method");
    }
    const subset = (value: unknown, allowed: string[]) =>
      value === undefined || (Array.isArray(value) && value.every(v => typeof v === "string" && allowed.includes(v)));
    if (!subset(body.grant_types, GRANT_TYPES) || !subset(body.response_types, ["code"])) {
      throw new OAuthError(400, "invalid_client_metadata", "Only authorization_code, refresh_token and code are supported");
    }
    const name = body.client_name;
    if (name !== undefined && (typeof name !== "string" || [...name].length > 100)) {
      throw new OAuthError(400, "invalid_client_metadata", "client_name must be a string up to 100 characters");
    }
    if (this.q.countClients.get()!.n >= MAX_CLIENTS) {
      this.purge();
      if (this.q.countClients.get()!.n >= MAX_CLIENTS) {
        throw new OAuthError(400, "invalid_client_metadata", "Client registration limit reached");
      }
    }
    const now = Date.now();
    const clientId = "tc_" + newSecret();
    const secret = method === "none" ? undefined : newSecret();
    this.q.insertClient.run(clientId, secret ? digest(secret) : null, method, JSON.stringify(uris),
      typeof name === "string" ? name.trim() || null : null, now, now);
    const response: Record<string, unknown> = {
      client_id: clientId,
      client_id_issued_at: Math.floor(now / 1000),
      redirect_uris: uris,
      token_endpoint_auth_method: method,
      grant_types: GRANT_TYPES,
      response_types: ["code"],
      scope: SCOPE,
    };
    if (typeof name === "string" && name.trim()) response.client_name = name.trim();
    if (secret) { response.client_secret = secret; response.client_secret_expires_at = 0; }
    return Response.json(response, { status: 201, headers: { ...NO_STORE, ...CORS } });
  }

  // ---- authorization endpoint ----
  private client(id: string | null | undefined): Client | undefined {
    return typeof id === "string" && id.length <= 100 ? this.q.client.get(id) ?? undefined : undefined;
  }

  /** Validate an authorization request. Client/redirect problems render a page; others redirect. */
  private parseAuthz(get: (key: string) => string | null): Authz | Response {
    const client = this.client(get("client_id"));
    if (!client) return this.page("Unknown application", "This sign-in link refers to an application that is not registered here. Start the connection again from your MCP client.", 400);
    const registered: string[] = JSON.parse(client.redirect_uris);
    let redirect = get("redirect_uri");
    if (redirect === null || redirect === "") {
      if (registered.length !== 1) return this.page("Invalid request", "The redirect URI is missing.", 400);
      redirect = registered[0];
    } else if (!registered.includes(redirect)) {
      return this.page("Invalid request", "The redirect URI does not match the registered application.", 400);
    }
    const state = get("state");
    if (state !== null && state.length > 1024) return this.page("Invalid request", "The state parameter is too long.", 400);
    const fail = (code: string, description: string) => this.redirect(redirect!, { error: code, error_description: description, state });
    if (get("response_type") !== "code") return fail("unsupported_response_type", "Only response_type=code is supported");
    const challenge = get("code_challenge");
    if (!challenge || !/^[A-Za-z0-9._~-]{43,128}$/.test(challenge) || get("code_challenge_method") !== "S256") {
      return fail("invalid_request", "PKCE with code_challenge_method=S256 is required");
    }
    const scopes = (get("scope") ?? "").split(/\s+/).filter(Boolean);
    if (scopes.some(scope => scope !== SCOPE)) return fail("invalid_scope", "Only the tickets scope is available");
    const resource = get("resource");
    if (resource !== null && resource !== "" && resource !== this.resource) {
      return fail("invalid_target", "Unknown resource");
    }
    return { client_id: client.client_id, redirect_uri: redirect, state, code_challenge: challenge, scope: SCOPE, resource: this.resource };
  }

  private formToken(authz: Authz, issued = Date.now()) {
    const stamp = issued.toString(36);
    const mac = createHmac("sha256", this.formKey).update(stamp + "\n" + JSON.stringify(authz)).digest("base64url");
    return stamp + "." + mac;
  }

  private checkFormToken(value: string | null, authz: Authz) {
    const [stamp, mac] = (value ?? "").split(".");
    const issued = parseInt(stamp ?? "", 36);
    if (!mac || !Number.isSafeInteger(issued) || Date.now() - issued > FORM_TTL || issued > Date.now() + 60_000) return false;
    return sameDigest(this.formToken(authz, issued).split(".")[1], mac);
  }

  private authorizeGet(params: URLSearchParams): Response {
    const authz = this.parseAuthz(key => params.get(key));
    if (authz instanceof Response) return authz;
    return this.consent(authz);
  }

  private async authorizePost(request: Request): Promise<Response> {
    let form: FormData;
    try { form = await request.formData(); }
    catch { return this.page("Invalid request", "Expected a form submission.", 400); }
    const get = (key: string) => { const v = form.get(key); return typeof v === "string" ? v : null; };
    const authz = this.parseAuthz(get);
    if (authz instanceof Response) return authz;
    if (!this.checkFormToken(get("csrf"), authz)) {
      return this.page("Form expired", "This sign-in form has expired. Go back to your MCP client and start the connection again.", 400);
    }
    if (get("action") === "deny") {
      return this.redirect(authz.redirect_uri, { error: "access_denied", error_description: "The user denied access", state: authz.state });
    }
    const now = Date.now();
    if (now < this.lockedUntil) {
      return this.consent(authz, "Too many failed attempts. Wait a few minutes and try again.", 429);
    }
    const pasted = (get("actor_token") ?? "").trim();
    const key = pasted.length >= 32 && pasted.length <= 512 ? this.auth.staticKey(pasted) : undefined;
    if (!key) {
      this.failures = this.failures.filter(t => now - t < FAILURE_WINDOW);
      this.failures.push(now);
      if (this.failures.length >= MAX_FAILURES) { this.lockedUntil = now + FAILURE_WINDOW; this.failures = []; }
      return this.consent(authz, "That token was not accepted.", 401);
    }
    const code = newSecret();
    this.q.insertCode.run(digest(code), authz.client_id, authz.redirect_uri, authz.code_challenge, key.actor,
      key.keyDigest, authz.resource, authz.scope, newSecret(), now + CODE_TTL);
    this.q.touchClient.run(now, authz.client_id);
    return this.redirect(authz.redirect_uri, { code, state: authz.state });
  }

  private redirect(target: string, params: Record<string, string | null>) {
    const url = new URL(target);
    for (const [key, value] of Object.entries(params)) if (value !== null) url.searchParams.set(key, value);
    url.searchParams.set("iss", this.issuer);
    return new Response(null, { status: 302, headers: { location: url.toString(), ...NO_STORE } });
  }

  private headers(formTarget?: string) {
    const formAction = formTarget ? `'self' ${new URL(formTarget).origin}` : "'self'";
    return {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`,
      "x-frame-options": "DENY",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      ...NO_STORE,
    };
  }

  private shell(title: string, inner: string) {
    return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · Ticket Channel</title>
<style>
:root{color-scheme:light dark;--bg:#f6f6f4;--card:#fff;--fg:#1d1d1b;--muted:#5d5d58;--line:#d9d9d4;--accent:#1f5fbf;--err:#a3261b}
@media (prefers-color-scheme:dark){:root{--bg:#161615;--card:#20201e;--fg:#ececea;--muted:#a8a8a2;--line:#3a3a37;--accent:#7fb0ff;--err:#ff8a7a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:440px;margin:8vh auto;padding:0 16px}.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:28px}
h1{font-size:1.3rem;margin:0 0 8px}p{margin:0 0 16px;color:var(--muted)}strong{color:var(--fg)}
label{display:block;font-weight:600;margin:0 0 6px}input[type=password]{width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:transparent;color:var(--fg);font:inherit}
.row{display:flex;gap:12px;margin-top:20px}button{flex:1;min-height:44px;border-radius:8px;border:1px solid var(--line);font:inherit;font-weight:600;cursor:pointer;background:transparent;color:var(--fg)}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}@media (prefers-color-scheme:dark){button.primary{color:#0d1b30}}
.error{color:var(--err);font-weight:600}.small{font-size:.85rem}
</style></head><body><main><div class="card">${inner}</div></main></body></html>`;
  }

  private page(title: string, message: string, status: number) {
    return new Response(this.shell(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`),
      { status, headers: this.headers() });
  }

  private consent(authz: Authz, error?: string, status = 200) {
    const client = this.client(authz.client_id)!;
    const name = client.client_name || "An MCP client";
    const host = new URL(authz.redirect_uri).host;
    const hidden = (name: string, value: string | null) =>
      value === null ? "" : `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`;
    const inner = `<h1>Connect to Ticket Channel</h1>
<p><strong>${escapeHtml(name)}</strong> wants to use this ticket broker. It will return to <strong>${escapeHtml(host)}</strong>.</p>
<p class="small">Paste the actor token you want it to act as (for example the contents of <code>A.token</code>). The token is checked here and is not shared with the application.</p>
${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/oauth/authorize">
${hidden("client_id", authz.client_id)}${hidden("redirect_uri", authz.redirect_uri)}${hidden("state", authz.state)}
${hidden("response_type", "code")}${hidden("code_challenge", authz.code_challenge)}${hidden("code_challenge_method", "S256")}
${hidden("scope", authz.scope)}${hidden("resource", authz.resource)}${hidden("csrf", this.formToken(authz))}
<label for="actor_token">Actor token</label>
<input id="actor_token" name="actor_token" type="password" autocomplete="off" spellcheck="false" autofocus>
<div class="row"><button type="submit" name="action" value="deny">Deny</button>
<button type="submit" name="action" value="approve" class="primary">Approve</button></div>
</form>`;
    return new Response(this.shell("Connect", inner), { status, headers: this.headers(authz.redirect_uri) });
  }

  // ---- token endpoint ----
  private async form(request: Request): Promise<(key: string) => string | null> {
    const type = request.headers.get("content-type") ?? "";
    if (!type.toLowerCase().startsWith("application/x-www-form-urlencoded")) {
      throw new OAuthError(400, "invalid_request", "Use application/x-www-form-urlencoded");
    }
    const params = new URLSearchParams(await request.text());
    return key => params.get(key);
  }

  private authenticateClient(request: Request, get: (key: string) => string | null): Client {
    let id = get("client_id"), secret = get("client_secret");
    const header = request.headers.get("authorization");
    if (header?.startsWith("Basic ")) {
      const decoded = Buffer.from(header.slice(6), "base64").toString("utf-8");
      const split = decoded.indexOf(":");
      if (split < 0) throw new OAuthError(401, "invalid_client", "Malformed Basic credentials");
      const basicId = formValue(decoded.slice(0, split)), basicSecret = formValue(decoded.slice(split + 1));
      if (id !== null && id !== basicId) throw new OAuthError(401, "invalid_client", "Conflicting client IDs");
      id = basicId; secret = basicSecret;
    }
    const client = this.client(id);
    if (!client) throw new OAuthError(401, "invalid_client", "Unknown client");
    if (client.auth_method !== "none") {
      if (!secret || !client.secret_digest || !sameDigest(digest(secret), client.secret_digest)) {
        throw new OAuthError(401, "invalid_client", "Client authentication failed");
      }
    }
    return client;
  }

  private issue(source: { family: string; client_id: string; actor: string; key_digest: string; resource: string; scope: string }) {
    const now = Date.now();
    const access = newSecret(), refresh = newSecret();
    this.q.insertToken.run(digest(access), "access", source.family, source.client_id, source.actor,
      source.key_digest, source.resource, source.scope, now + ACCESS_TTL);
    this.q.insertToken.run(digest(refresh), "refresh", source.family, source.client_id, source.actor,
      source.key_digest, source.resource, source.scope, now + REFRESH_TTL);
    this.q.touchClient.run(now, source.client_id);
    return Response.json({
      access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL / 1000,
      refresh_token: refresh, scope: source.scope,
    }, { headers: { ...NO_STORE, ...CORS } });
  }

  private async tokenEndpoint(request: Request): Promise<Response> {
    const get = await this.form(request);
    const client = this.authenticateClient(request, get);
    const grant = get("grant_type");
    const resource = get("resource");
    if (resource !== null && resource !== "" && resource !== this.resource) {
      throw new OAuthError(400, "invalid_target", "Unknown resource");
    }
    if (grant === "authorization_code") {
      const code = get("code"), verifier = get("code_verifier");
      if (!code || !verifier) throw new OAuthError(400, "invalid_request", "code and code_verifier are required");
      const row = this.q.code.get(digest(code));
      if (!row || row.client_id !== client.client_id) throw new OAuthError(400, "invalid_grant", "Unknown authorization code");
      if (row.used) {
        // Replay: revoke everything issued from this code.
        this.q.revokeFamily.run(row.family);
        throw new OAuthError(400, "invalid_grant", "Authorization code already used");
      }
      if (this.q.useCode.run(row.code_digest).changes !== 1) throw new OAuthError(400, "invalid_grant", "Authorization code already used");
      if (row.expires_at <= Date.now()) throw new OAuthError(400, "invalid_grant", "Authorization code expired");
      const redirect = get("redirect_uri");
      if (redirect !== null ? redirect !== row.redirect_uri
          : JSON.parse(client.redirect_uris).length !== 1) {
        throw new OAuthError(400, "invalid_grant", "redirect_uri does not match");
      }
      const expected = createHash("sha256").update(verifier).digest("base64url");
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !sameDigest(expected, row.code_challenge)) {
        throw new OAuthError(400, "invalid_grant", "PKCE verification failed");
      }
      if (!this.auth.hasKey(row.key_digest)) throw new OAuthError(400, "invalid_grant", "The actor token was rotated");
      return this.issue(row);
    }
    if (grant === "refresh_token") {
      const token = get("refresh_token");
      if (!token) throw new OAuthError(400, "invalid_request", "refresh_token is required");
      const row = this.q.token.get(digest(token));
      if (!row || row.kind !== "refresh" || row.client_id !== client.client_id) {
        throw new OAuthError(400, "invalid_grant", "Unknown refresh token");
      }
      const scope = get("scope");
      if (scope !== null && scope.split(/\s+/).filter(Boolean).some(s => s !== SCOPE)) {
        throw new OAuthError(400, "invalid_scope", "Only the tickets scope is available");
      }
      if (row.revoked || row.expires_at <= Date.now()) throw new OAuthError(400, "invalid_grant", "Refresh token expired or revoked");
      if (row.used || this.q.useToken.run(row.token_digest).changes !== 1) {
        // Reuse of a rotated refresh token: assume theft, revoke the whole family.
        this.q.revokeFamily.run(row.family);
        throw new OAuthError(400, "invalid_grant", "Refresh token already used");
      }
      if (!this.auth.hasKey(row.key_digest)) {
        this.q.revokeFamily.run(row.family);
        throw new OAuthError(400, "invalid_grant", "The actor token was rotated");
      }
      return this.issue(row);
    }
    throw new OAuthError(400, "unsupported_grant_type", "Use authorization_code or refresh_token");
  }

  // ---- RFC 7009 revocation ----
  private async revoke(request: Request): Promise<Response> {
    const get = await this.form(request);
    const client = this.authenticateClient(request, get);
    const token = get("token");
    if (!token) throw new OAuthError(400, "invalid_request", "token is required");
    const row = this.q.token.get(digest(token));
    if (row && row.client_id === client.client_id) {
      if (row.kind === "refresh") this.q.revokeFamily.run(row.family);
      else this.q.revokeToken.run(row.token_digest);
    }
    return new Response(null, { status: 200, headers: { ...NO_STORE, ...CORS } });
  }
}
