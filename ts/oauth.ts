// Built-in OAuth 2.1 authorization server for the remote MCP endpoint.
// A person connects with a live coordinator's ID and password; codes and tokens are bound to the
// coordinator's password marker (ts/passwords.ts), so a password change, reset or revoke ends them
// and a token rotate does not. Grants made by pasting a static token before passwords keep working
// until that token is rotated or revoked (they are bound to its key digest): Auth.credentialLive.
// Only SHA-256 digests of codes, tokens and client secrets are stored.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Auth, Identity, RequestError, actorId, digest, isObject, storableText } from "./auth";
import type { Db, Sql } from "./db";
import { describeError } from "./describe-error";
import { PasswordLimiter } from "./password-limiter";
import { readPasswordHash, verifyPassword } from "./passwords";
import { WriteQueue } from "./write-queue";

export const SCOPE = "tickets";
const ACCESS_TTL = 60 * 60 * 1000;
const REFRESH_TTL = 30 * 24 * 60 * 60 * 1000;
const CODE_TTL = 5 * 60 * 1000;
const FORM_TTL = 10 * 60 * 1000;
const CLIENT_IDLE = 90 * 24 * 60 * 60 * 1000;
const UNUSED_CLIENT_TTL = 24 * 60 * 60 * 1000;
const MAX_CLIENTS = 500;
/** A full client table runs the purge job before refusing, at most this often. */
const FULL_PURGE_EVERY_MS = 60 * 1000;
const AUTH_METHODS = ["none", "client_secret_post", "client_secret_basic"];
const GRANT_TYPES = ["authorization_code", "refresh_token"];
const NO_STORE = { "cache-control": "no-store", pragma: "no-cache" };
const CORS = { "access-control-allow-origin": "*" };
/** Every refused consent (unknown ID, wrong password, no password, revoked, not a coordinator, a token) reads the same. */
const CONSENT_REFUSED = "ID or password not accepted";


type Client = {
  client_id: string; secret_digest: string | null; auth_method: string;
  redirect_uris: string; client_name: string | null; created_at: number; last_used_at: number;
};
type CodeRow = {
  code_digest: string; client_id: string; redirect_uri: string; code_challenge: string;
  actor: string; key_digest: string; resource: string; scope: string; family: string;
  expires_at: number; used: boolean;
};
type TokenRow = {
  token_digest: string; kind: "access" | "refresh"; family: string; client_id: string;
  actor: string; key_digest: string; resource: string; scope: string; expires_at: number;
  used: boolean; revoked: boolean;
};
type Authz = {
  client_id: string; redirect_uri: string; state: string | null;
  code_challenge: string; scope: string; resource: string;
};

/** The unauthenticated (public) writes that go through PublicWriteGate. */
export type PublicWrite = "register" | "authorize" | "token" | "revoke" | "sign_in";
/** Per address: a burst, then perMinute tokens a minute. */
const PUBLIC_RATES: Record<PublicWrite, { burst: number; perMinute: number }> = {
  register: { burst: 20, perMinute: 10 },
  authorize: { burst: 20, perMinute: 20 },
  token: { burst: 60, perMinute: 60 },
  revoke: { burst: 30, perMinute: 30 },
  sign_in: { burst: 20, perMinute: 10 },
};
/** Addresses tracked at once; full buckets are dropped first when there are more. */
const PUBLIC_BUCKETS_MAX = 10_000;

/** 429 from PublicWriteGate: the caller should retry after retryAfter seconds. */
export class PublicWriteLimited extends RequestError {
  constructor(readonly retryAfter: number) { super(429, "Too many requests. Try again shortly."); }
}

/**
 * Admission for the writes anyone can cause without credentials (OAuth registration, authorization,
 * the token and revocation endpoints, dashboard sign-in). They share the broker's one write queue,
 * so they are bounded before it: at most `max` of them in flight or waiting in the queue at once,
 * and per client address a token bucket. Beyond either, run() rejects at once with
 * PublicWriteLimited (429) and nothing is queued, so anonymous traffic can neither fill the queue
 * nor delay the broker's own writes by more than `max` jobs. The address is the client's: the
 * socket's peer, or behind a --trusted-proxy the address it forwards (ts/dashboard.ts,
 * forwardedClient); behind an untrusted reverse proxy all clients share the proxy's bucket (the
 * in-flight bound is what protects the queue). Without an address (a Unix socket, in-process
 * callers) only the in-flight bound applies.
 */
export class PublicWriteGate {
  private inFlight = 0;
  private buckets = new Map<string, { tokens: number; at: number }>();
  private readonly max: number;
  private readonly now: () => number;

  constructor(options: { max?: number; now?: () => number } = {}) {
    this.max = options.max ?? 8;
    this.now = options.now ?? Date.now;
  }

  /** Public writes admitted and not yet settled. */
  get active(): number { return this.inFlight; }

  async run<T>(kind: PublicWrite, ip: string | undefined | null, fn: () => Promise<T>): Promise<T> {
    if (this.inFlight >= this.max) throw new PublicWriteLimited(1);
    if (ip) this.take(kind, ip);
    this.inFlight++;
    try { return await fn(); }
    finally { this.inFlight--; }
  }

  private take(kind: PublicWrite, ip: string) {
    const { burst, perMinute } = PUBLIC_RATES[kind];
    const now = this.now();
    const key = kind + " " + ip;
    let bucket = this.buckets.get(key);
    if (bucket) {
      bucket.tokens = Math.min(burst, bucket.tokens + (now - bucket.at) * perMinute / 60_000);
      bucket.at = now;
    } else {
      if (this.buckets.size >= PUBLIC_BUCKETS_MAX) this.prune(now);
      this.buckets.set(key, bucket = { tokens: burst, at: now });
    }
    if (bucket.tokens < 1) throw new PublicWriteLimited(Math.max(1, Math.ceil((1 - bucket.tokens) * 60 / perMinute)));
    bucket.tokens -= 1;
  }

  /** Drop the buckets that have refilled; if none has, the oldest half. */
  private prune(now: number) {
    for (const [key, bucket] of this.buckets) {
      const { burst, perMinute } = PUBLIC_RATES[key.slice(0, key.indexOf(" ")) as PublicWrite];
      if (bucket.tokens + (now - bucket.at) * perMinute / 60_000 >= burst) this.buckets.delete(key);
    }
    if (this.buckets.size < PUBLIC_BUCKETS_MAX) return;
    const oldest = [...this.buckets].sort(([, a], [, b]) => a.at - b.at).slice(0, PUBLIC_BUCKETS_MAX / 2);
    for (const [key] of oldest) this.buckets.delete(key);
  }
}

class OAuthError extends Error {
  constructor(readonly status: number, readonly code: string, readonly description?: string, readonly retryAfter?: number) {
    super(code);
  }
}

/** The client table is full, also after a purge (which a full table runs at most once a minute). */
const registrationFull = () => new OAuthError(503, "temporarily_unavailable", "Client registration limit reached; try again later",
  FULL_PURGE_EVERY_MS / 1000);

/** Returned (not thrown) from a grant transaction, so the work done before the failure commits. */
const grantError = (description: string) => new OAuthError(400, "invalid_grant", description);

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
  if (typeof value !== "string" || value.length > 512 || value.includes("#") || !storableText(value)) return false;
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

  /** The broker's write queue: every OAuth write is one job of it (lookups stay outside). */
  private readonly queue: WriteQueue;

  /** Bounds the public writes before they reach the queue (shared with the dashboard's sign-in). */
  private readonly gate: PublicWriteGate;

  /** The "no per-client limit" line is logged once. */
  private warnedNoAddress = false;

  /**
   * passwords: the per-(ID, address) limit on failed password sign-ins, one per broker and shared
   * with the dashboard's sign-in (guesses on either page count together; a password set clears it).
   */
  constructor(private db: Sql, private auth: Auth, publicUrl: string, private passwords = new PasswordLimiter(), queue?: WriteQueue,
              gate?: PublicWriteGate) {
    this.queue = queue ?? new WriteQueue(db);
    this.gate = gate ?? new PublicWriteGate();
    this.issuer = validPublicUrl(publicUrl);
    this.resource = this.issuer + "/mcp";
    this.resourceMetadataUrl = this.issuer + "/.well-known/oauth-protected-resource/mcp";
  }

  /**
   * Drop expired codes/tokens, clients idle for 90 days with no live tokens, and clients that never
   * completed a sign-in within a day (so open registration cannot fill the table for long).
   */
  async purge(now = Date.now()) {
    await this.queue.run("oauth_purge", "oauth", tx => this.purgeIn(tx, now));
  }

  /** When a full table last started the purge job, and that job while it runs (shared by all callers). */
  private fullPurgeAt = -Infinity;
  private fullPurge: Promise<void> | null = null;

  /**
   * A registration found the table full: run the purge job, at most once a minute (a caller within
   * the minute waits for the running one, or for nothing). A failed purge (a full queue, shutdown)
   * only leaves the table full.
   */
  private purgeWhenFull(): Promise<void> {
    if (this.fullPurge) return this.fullPurge;
    const now = Date.now();
    if (now - this.fullPurgeAt < FULL_PURGE_EVERY_MS) return Promise.resolve();
    this.fullPurgeAt = now;
    this.fullPurge = this.purge(now)
      .catch(error => console.error(`OAuth purge for a full client table failed: ${describeError(error)}`))
      .finally(() => { this.fullPurge = null; });
    return this.fullPurge;
  }

  private async purgeIn(db: Db, now: number) {
    await db`DELETE FROM oauth_codes WHERE expires_at<${now}`;
    await db`DELETE FROM oauth_tokens WHERE expires_at<${now}`;
    await db`DELETE FROM oauth_clients WHERE last_used_at<${now - CLIENT_IDLE} AND client_id NOT IN
      (SELECT client_id FROM oauth_tokens WHERE NOT revoked)`;
    await db`DELETE FROM oauth_clients WHERE last_used_at=created_at AND created_at<${now - UNUSED_CLIENT_TTL}`;
  }

  private async tokenRow(token: string): Promise<TokenRow | undefined> {
    const [row] = await this.db`SELECT * FROM oauth_tokens WHERE token_digest=${digest(token)}`;
    return row && { ...row, expires_at: Number(row.expires_at) };
  }

  /** Inside a write-queue job: db is that job's transaction. */
  private async revokeFamily(family: string, db: Db) {
    await db`UPDATE oauth_tokens SET revoked=true WHERE family=${family}`;
  }

  /** Resolve a broker-issued access token for the /mcp resource. */
  async verifyAccess(token: string): Promise<Identity | undefined> {
    const row = await this.tokenRow(token);
    if (!row || row.kind !== "access" || row.revoked || row.expires_at <= Date.now()
        || row.resource !== this.resource || !this.auth.credentialLive(row.actor, row.key_digest)) return;
    return { actor: row.actor, expires: row.expires_at, family: row.family, keyDigest: row.key_digest };
  }

  /**
   * Handle an OAuth or metadata request, or return undefined when the path is not ours. ip is the
   * client's address (the socket peer, or the one a trusted proxy forwards), for the per-address
   * limits of the public writes.
   */
  async handle(request: Request, url: URL, ip?: string | null): Promise<Response | undefined> {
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
      if (path === "/oauth/register") { this.method(request, "POST"); return await this.register(request, ip); }
      if (path === "/oauth/token") { this.method(request, "POST"); return await this.tokenEndpoint(request, ip); }
      if (path === "/oauth/revoke") { this.method(request, "POST"); return await this.revoke(request, ip); }
      if (path === "/oauth/authorize") {
        if (request.method === "GET") return await this.authorizeGet(url.searchParams);
        this.method(request, "POST");
        return await this.authorizePost(request, ip);
      }
      throw new OAuthError(404, "not_found", "Unknown endpoint");
    } catch (error) {
      if (error instanceof OAuthError) {
        const body: Record<string, string> = { error: error.code };
        if (error.description) body.error_description = error.description;
        const headers: Record<string, string> = { ...NO_STORE, ...CORS };
        if (error.code === "invalid_client" && error.status === 401) headers["www-authenticate"] = 'Basic realm="ticket-channel"';
        if (error.retryAfter !== undefined) headers["retry-after"] = String(error.retryAfter);
        return Response.json(body, { status: error.status, headers });
      }
      if (error instanceof PublicWriteLimited) {
        return Response.json({ error: "temporarily_unavailable", error_description: error.message },
          { status: 429, headers: { ...NO_STORE, ...CORS, "retry-after": String(error.retryAfter) } });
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
  private async register(request: Request, ip?: string | null): Promise<Response> {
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
    if (name !== undefined && (typeof name !== "string" || [...name].length > 100 || !storableText(name))) {
      throw new OAuthError(400, "invalid_client_metadata", "client_name must be plain text up to 100 characters");
    }
    const now = Date.now();
    const clientId = "tc_" + newSecret();
    const secret = method === "none" ? undefined : newSecret();
    const clientName = typeof name === "string" ? name.trim() || null : null;
    // A full table is answered from plain reads, so anonymous registrations cannot queue jobs that
    // only fail: it first runs the purge job (at most once a minute; it frees idle and unused
    // clients, as the hourly purge does), then refuses if the table is still full.
    const count = async (db: Db) => Number((await db`SELECT count(*) AS n FROM oauth_clients`)[0].n);
    if (await count(this.db) >= MAX_CLIENTS) {
      await this.purgeWhenFull();
      if (await count(this.db) >= MAX_CLIENTS) throw registrationFull();
    }
    // One job: the limit check, the purge it may need and the insert cannot interleave with another registration.
    await this.gate.run("register", ip, () => this.queue.run("oauth_register", "oauth", async tx => {
      if (await count(tx) >= MAX_CLIENTS) {
        await this.purgeIn(tx, Date.now());
        if (await count(tx) >= MAX_CLIENTS) throw registrationFull();
      }
      await tx`INSERT INTO oauth_clients(client_id,secret_digest,auth_method,redirect_uris,client_name,created_at,last_used_at)
        VALUES (${clientId},${secret ? digest(secret) : null},${method},${JSON.stringify(uris)},${clientName},${now},${now})`;
    }));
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
  private async client(id: string | null | undefined): Promise<Client | undefined> {
    if (typeof id !== "string" || id.length > 100 || !storableText(id)) return;
    const [row] = await this.db`SELECT * FROM oauth_clients WHERE client_id=${id}`;
    return row;
  }

  /** Validate an authorization request. Client/redirect problems render a page; others redirect. */
  private async parseAuthz(get: (key: string) => string | null): Promise<Authz | Response> {
    const client = await this.client(get("client_id"));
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

  private async authorizeGet(params: URLSearchParams): Promise<Response> {
    const authz = await this.parseAuthz(key => params.get(key));
    if (authz instanceof Response) return authz;
    return await this.consent(authz);
  }

  private async authorizePost(request: Request, ip?: string | null): Promise<Response> {
    let form: FormData;
    try { form = await request.formData(); }
    catch { return this.page("Invalid request", "Expected a form submission.", 400); }
    const get = (key: string) => { const v = form.get(key); return typeof v === "string" ? v : null; };
    const authz = await this.parseAuthz(get);
    if (authz instanceof Response) return authz;
    if (!this.checkFormToken(get("csrf"), authz)) {
      return this.page("Form expired", "This sign-in form has expired. Go back to your MCP client and start the connection again.", 400);
    }
    if (get("action") === "deny") {
      return this.redirect(authz.redirect_uri, { error: "access_denied", error_description: "The user denied access", state: authz.state });
    }
    // ID and password only: a posted actor_token is ignored (an empty form is refused like any other).
    const id = get("id") ?? "", password = get("password") ?? "";
    const address = this.limitAddress(ip);
    const wait = address === undefined ? null : this.passwords.check(id, address);
    if (wait !== null) {
      const minutes = Math.ceil(wait / 60);
      return await this.consent(authz, `${CONSENT_REFUSED}. Too many attempts: try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`,
        429, { "retry-after": String(wait) });
    }
    const code = newSecret();
    try {
      // A public request: bounded by the gate (in flight and per address) before the verify (argon2
      // is costly) and the write.
      const refused = await this.gate.run("authorize", ip, async () => {
        const coordinator = await this.verifyCoordinator(id, password);
        if (!("actor" in coordinator)) {
          // A malformed ID names no identity: no pair to count (the gate bounds it per address).
          if (coordinator.wrong && actorId.test(id) && address !== undefined) this.passwords.fail(id, address);
          return true;
        }
        const now = Date.now();
        await this.queue.run("oauth_authorize", coordinator.actor, async tx => {
          await tx`INSERT INTO oauth_codes(code_digest,client_id,redirect_uri,code_challenge,actor,key_digest,resource,scope,family,expires_at)
            VALUES (${digest(code)},${authz.client_id},${authz.redirect_uri},${authz.code_challenge},${coordinator.actor},
                    ${coordinator.marker},${authz.resource},${authz.scope},${newSecret()},${now + CODE_TTL})`;
          await tx`UPDATE oauth_clients SET last_used_at=${now} WHERE client_id=${authz.client_id}`;
        });
        return false;
      });
      if (refused) return await this.consent(authz, CONSENT_REFUSED, 401);
    } catch (error) {
      if (error instanceof PublicWriteLimited) return await this.consent(authz, "Too many sign-ins at once. Wait a moment and try again.", 429);
      throw error;
    }
    return this.redirect(authz.redirect_uri, { code, state: authz.state });
  }

  /**
   * The live coordinator whose ID (case-folded) and password these are, with its current password
   * marker; else a refusal. As the dashboard's verifyAdmin: one argon2 verify runs either way
   * (against a dummy hash when there is nothing to verify), the role and the marker are Auth's (the
   * live state), and the stored password must be the one Auth's marker names (a reload still on its
   * way refuses, as if the password were wrong). wrong: the password itself did not verify (what
   * the failure limit counts).
   */
  private async verifyCoordinator(id: string, password: string): Promise<{ actor: string; marker: string } | { wrong: boolean }> {
    const stored = actorId.test(id) ? await readPasswordHash(this.db, id) : { hash: null, id: undefined, marker: undefined, live: false };
    const actor = stored.id;
    // stored.live too: a revoke committed but not yet reloaded refuses already.
    const marker = actor !== undefined && stored.live && this.auth.roleOf(actor) === "coordinator"
      ? this.auth.passwordMarkerOf(actor) : undefined;
    const ok = await verifyPassword(password, marker === undefined ? null : stored.hash);
    if (!ok) return { wrong: true };
    if (stored.marker !== marker) return { wrong: false };
    return { actor: actor!, marker: marker! };
  }

  /**
   * The client address the per-(ID, address) failure limit counts under. Without one (an
   * in-process caller, a local client on the Unix socket) failures are not counted at all, never
   * into one pair every such client shares (that would let anyone lock the ID out): only the
   * per-address gate applies then. Logged once.
   */
  private limitAddress(ip: string | null | undefined): string | undefined {
    if (ip) return ip;
    if (!this.warnedNoAddress) {
      this.warnedNoAddress = true;
      console.error("oauth: consent has no per-client password failure limit without a resolvable client address "
        + "(only the per-address gate applies); behind --socket the proxy must send CF-Connecting-IP or X-Forwarded-For");
    }
    return undefined;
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
label{display:block;font-weight:600;margin:0 0 6px}label+input{margin-bottom:14px}input[type=text],input[type=password]{width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:transparent;color:var(--fg);font:inherit}
.row{display:flex;gap:12px;margin-top:20px}button{flex:1;min-height:44px;border-radius:8px;border:1px solid var(--line);font:inherit;font-weight:600;cursor:pointer;background:transparent;color:var(--fg)}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}@media (prefers-color-scheme:dark){button.primary{color:#0d1b30}}
.error{color:var(--err);font-weight:600}.small{font-size:.85rem}
</style></head><body><main><div class="card">${inner}</div></main></body></html>`;
  }

  private page(title: string, message: string, status: number) {
    return new Response(this.shell(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`),
      { status, headers: this.headers() });
  }

  private async consent(authz: Authz, error?: string, status = 200, extraHeaders: Record<string, string> = {}) {
    const client = (await this.client(authz.client_id))!;
    const name = client.client_name || "An MCP client";
    const host = new URL(authz.redirect_uri).host;
    const hidden = (name: string, value: string | null) =>
      value === null ? "" : `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`;
    const inner = `<h1>Connect to Ticket Channel</h1>
<p><strong>${escapeHtml(name)}</strong> wants to use this ticket broker. It will return to <strong>${escapeHtml(host)}</strong>.</p>
<p class="small">Sign in with a coordinator's ID and password. They are checked here and are not shared with the application.</p>
${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/oauth/authorize">
${hidden("client_id", authz.client_id)}${hidden("redirect_uri", authz.redirect_uri)}${hidden("state", authz.state)}
${hidden("response_type", "code")}${hidden("code_challenge", authz.code_challenge)}${hidden("code_challenge_method", "S256")}
${hidden("scope", authz.scope)}${hidden("resource", authz.resource)}${hidden("csrf", this.formToken(authz))}
<label for="id">ID</label>
<input id="id" name="id" type="text" autocomplete="username" autocapitalize="none" spellcheck="false" autofocus>
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password">
<div class="row"><button type="submit" name="action" value="deny">Deny</button>
<button type="submit" name="action" value="approve" class="primary">Approve</button></div>
</form>`;
    return new Response(this.shell("Connect", inner), { status, headers: { ...this.headers(authz.redirect_uri), ...extraHeaders } });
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

  private async authenticateClient(request: Request, get: (key: string) => string | null): Promise<Client> {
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
    const client = await this.client(id);
    if (!client) throw new OAuthError(401, "invalid_client", "Unknown client");
    if (client.auth_method !== "none") {
      if (!secret || !client.secret_digest || !sameDigest(digest(secret), client.secret_digest)) {
        throw new OAuthError(401, "invalid_client", "Client authentication failed");
      }
    }
    return client;
  }

  /** Inside the token endpoint's write-queue job: db is that job's transaction. */
  private async issue(source: { family: string; client_id: string; actor: string; key_digest: string; resource: string; scope: string },
                      db: Db) {
    const now = Date.now();
    const access = newSecret(), refresh = newSecret();
    const { family, client_id, actor, key_digest, resource, scope } = source;
    await db`INSERT INTO oauth_tokens(token_digest,kind,family,client_id,actor,key_digest,resource,scope,expires_at) VALUES
      (${digest(access)},'access',${family},${client_id},${actor},${key_digest},${resource},${scope},${now + ACCESS_TTL}),
      (${digest(refresh)},'refresh',${family},${client_id},${actor},${key_digest},${resource},${scope},${now + REFRESH_TTL})`;
    await db`UPDATE oauth_clients SET last_used_at=${now} WHERE client_id=${client_id}`;
    return Response.json({
      access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL / 1000,
      refresh_token: refresh, scope: source.scope,
    }, { headers: { ...NO_STORE, ...CORS } });
  }

  private settle(outcome: Response | OAuthError): Response {
    if (outcome instanceof OAuthError) throw outcome;
    return outcome;
  }

  private async tokenEndpoint(request: Request, ip?: string | null): Promise<Response> {
    const get = await this.form(request);
    const client = await this.authenticateClient(request, get);
    const grant = get("grant_type");
    const resource = get("resource");
    if (resource !== null && resource !== "" && resource !== this.resource) {
      throw new OAuthError(400, "invalid_target", "Unknown resource");
    }
    if (grant === "authorization_code") {
      const code = get("code"), verifier = get("code_verifier");
      if (!code || !verifier) throw new OAuthError(400, "invalid_request", "code and code_verifier are required");
      // One write-queue job with the code row locked: consuming it, issuing tokens and revoking a
      // replayed code's family cannot interleave. A failed check still commits the consumption.
      return this.settle(await this.gate.run("token", ip, () => this.queue.run("oauth_token_code", "oauth", async tx => {
        const [found] = await tx`SELECT * FROM oauth_codes WHERE code_digest=${digest(code)} FOR UPDATE`;
        const row = found && { ...found, expires_at: Number(found.expires_at) } as CodeRow;
        if (!row || row.client_id !== client.client_id) return grantError("Unknown authorization code");
        if (row.used) {
          await this.revokeFamily(row.family, tx);
          return grantError("Authorization code already used");
        }
        await tx`UPDATE oauth_codes SET used=true WHERE code_digest=${row.code_digest}`;
        if (row.expires_at <= Date.now()) return grantError("Authorization code expired");
        const redirect = get("redirect_uri");
        if (redirect !== null ? redirect !== row.redirect_uri
            : JSON.parse(client.redirect_uris).length !== 1) {
          return grantError("redirect_uri does not match");
        }
        const expected = createHash("sha256").update(verifier).digest("base64url");
        if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !sameDigest(expected, row.code_challenge)) {
          return grantError("PKCE verification failed");
        }
        if (!this.auth.credentialLive(row.actor, row.key_digest)) return grantError("The sign-in that issued this code has ended");
        return await this.issue(row, tx);
      })));
    }
    if (grant === "refresh_token") {
      const token = get("refresh_token");
      if (!token) throw new OAuthError(400, "invalid_request", "refresh_token is required");
      const scope = get("scope");
      if (scope !== null && scope.split(/\s+/).filter(Boolean).some(s => s !== SCOPE)) {
        throw new OAuthError(400, "invalid_scope", "Only the tickets scope is available");
      }
      // The refresh token row stays locked while it is marked used and the new pair is issued, so
      // a concurrent reuse waits, then sees it used and revokes the family including the new pair.
      return this.settle(await this.gate.run("token", ip, () => this.queue.run("oauth_token_refresh", "oauth", async tx => {
        const [found] = await tx`SELECT * FROM oauth_tokens WHERE token_digest=${digest(token)} FOR UPDATE`;
        const row = found && { ...found, expires_at: Number(found.expires_at) } as TokenRow;
        if (!row || row.kind !== "refresh" || row.client_id !== client.client_id) return grantError("Unknown refresh token");
        if (row.revoked || row.expires_at <= Date.now()) return grantError("Refresh token expired or revoked");
        if (row.used) {
          // Reuse of a rotated refresh token: assume theft, revoke the whole family.
          await this.revokeFamily(row.family, tx);
          return grantError("Refresh token already used");
        }
        await tx`UPDATE oauth_tokens SET used=true WHERE token_digest=${row.token_digest}`;
        if (!this.auth.credentialLive(row.actor, row.key_digest)) {
          await this.revokeFamily(row.family, tx);
          return grantError("The password or token this grant was made with has changed");
        }
        return await this.issue(row, tx);
      })));
    }
    throw new OAuthError(400, "unsupported_grant_type", "Use authorization_code or refresh_token");
  }

  // ---- RFC 7009 revocation ----
  private async revoke(request: Request, ip?: string | null): Promise<Response> {
    const get = await this.form(request);
    const client = await this.authenticateClient(request, get);
    const token = get("token");
    if (!token) throw new OAuthError(400, "invalid_request", "token is required");
    const row = await this.tokenRow(token);
    if (row && row.client_id === client.client_id) {
      await this.gate.run("revoke", ip, () => this.queue.run("oauth_revoke", "oauth", async tx => {
        if (row.kind === "refresh") await this.revokeFamily(row.family, tx);
        else await tx`UPDATE oauth_tokens SET revoked=true WHERE token_digest=${row.token_digest}`;
      }));
    }
    return new Response(null, { status: 200, headers: { ...NO_STORE, ...CORS } });
  }
}
