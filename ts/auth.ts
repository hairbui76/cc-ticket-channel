import { createHash, randomBytes } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** The coordinator's actor ID unless `serve --coordinator` (TICKET_COORDINATOR) names another. */
export const DEFAULT_COORDINATOR = "A";
export const actorId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const digest = (token: string) => createHash("sha256").update(token).digest("hex");

export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * PostgreSQL text and jsonb reject NUL, and an unpaired UTF-16 surrogate would be stored as U+FFFD
 * (so an idempotent retry would no longer match). Every stored text input must pass this check.
 */
export function storableText(value: string): boolean {
  return !value.includes("\0") && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value);
}

/** A configured coordinator ID: it must be a valid actor ID. */
export function coordinatorId(value: string | undefined): string {
  const id = (value ?? "").trim() || DEFAULT_COORDINATOR;
  if (!actorId.test(id)) throw new Error("--coordinator expects an actor ID (letters, digits, dot, dash, underscore)");
  return id;
}

/**
 * The coordinator's display name (--coordinator-label), by default its ID. Only the dashboard
 * and the /mcp instructions show it; the actor ID is used everywhere else. It must not name
 * another actor.
 */
export function coordinatorLabel(value: string | undefined, actors: Iterable<string>, coordinator = DEFAULT_COORDINATOR): string {
  const label = (value ?? "").trim() || coordinator;
  if ([...label].length > 40 || !storableText(label) || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(label)) {
    throw new Error("--coordinator-label expects a name of 1 to 40 characters on one line");
  }
  for (const actor of actors) {
    if (actor !== coordinator && actor.toLowerCase() === label.toLowerCase()) {
      throw new Error("--coordinator-label must not be another actor's ID");
    }
  }
  return label;
}

/**
 * Goal 20: a CI actor's token starts with this prefix (add-ci). The role travels with the token, so
 * a ci key can never load as a worker: Auth keeps it out of actors and every route but POST
 * /v1/ci/runs and GET /v1/me answers it 403.
 */
export const CI_TOKEN_PREFIX = "ci_";
const APP_TOKEN_PREFIX = "app_";
const appName = /^[a-z][a-z0-9-]{1,30}$/;

export type AppCredential = { name: string; workers: ReadonlySet<string> };
export const appActor = (name: string) => `app:${name}`;

function appWorkers(value: unknown, coordinator: string): Set<string> {
  if (!Array.isArray(value) || !value.length || value.some(worker =>
    typeof worker !== "string" || !actorId.test(worker) || worker.toLowerCase() === coordinator.toLowerCase())
    || new Set(value.map(worker => worker.toLowerCase())).size !== value.length) {
    throw new Error("Specify a nonempty list of distinct worker IDs");
  }
  return new Set(value);
}

export class RequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** add-worker, add-ci and add-app run against an initialized keys directory. */
function requireCoordinatorToken(keys: string, coordinator: string) {
  const path = join(keys, coordinator + ".token");
  try { readFileSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new Error(`No coordinator token at ${path}. Pass --coordinator ID (or set TICKET_COORDINATOR) `
      + `to name the coordinator whose token exists; the default is ${DEFAULT_COORDINATOR}.`);
  }
}

export function provision(keys: string, workers: string[], existing: boolean, coordinator = DEFAULT_COORDINATOR) {
  const seen = new Set<string>([coordinator.toLowerCase()]);
  if (existing) {
    requireCoordinatorToken(keys, coordinator);
    for (const name of readdirSync(keys)) {
      if (name.endsWith(".token")) seen.add(name.slice(0, -6).toLowerCase());
    }
  }
  for (const worker of workers) {
    if (!actorId.test(worker) || seen.has(worker.toLowerCase())) {
      throw new Error("Invalid or duplicate worker ID");
    }
    seen.add(worker.toLowerCase());
  }
  if (!existing) {
    mkdirSync(dirname(keys), { recursive: true });
    mkdirSync(keys, { mode: 0o700 });
  }
  for (const name of existing ? workers : [coordinator, ...workers]) {
    writeFileSync(join(keys, name + ".token"), randomBytes(32).toString("hex") + "\n",
      { mode: 0o600, flag: "wx" });
  }
}

/**
 * add-ci: write <keys>/<id>.token (mode 600) for a new CI actor. Like add-worker, the keys
 * directory must already hold the coordinator's token, and the ID must be new (case-folded).
 */
export function provisionCi(keys: string, id: string, coordinator = DEFAULT_COORDINATOR) {
  requireCoordinatorToken(keys, coordinator);
  const seen = new Set(readdirSync(keys).filter(name => name.endsWith(".token")).map(name => name.slice(0, -6).toLowerCase()));
  if (!actorId.test(id) || seen.has(id.toLowerCase()) || id.toLowerCase() === coordinator.toLowerCase()) {
    throw new Error("Invalid or duplicate CI actor ID");
  }
  writeFileSync(join(keys, id + ".token"), CI_TOKEN_PREFIX + randomBytes(32).toString("hex") + "\n", { mode: 0o600, flag: "wx" });
}

/** App keys are loaded at startup. To revoke one, delete both files and restart the broker. */
export function provisionApp(keys: string, name: string, workers: string[], coordinator = DEFAULT_COORDINATOR) {
  requireCoordinatorToken(keys, coordinator);
  if (!appName.test(name) || readdirSync(keys).some(file => file.toLowerCase() === `${name}.token`)) {
    throw new Error("Invalid or duplicate app name");
  }
  const config = join(keys, name + ".app.json");
  const metadata = JSON.stringify({ workers: [...appWorkers(workers, coordinator)] }) + "\n";
  const token = APP_TOKEN_PREFIX + randomBytes(32).toString("hex");
  const options = { mode: 0o600, flag: "wx" } as const;
  const staging = mkdtempSync(join(keys, ".add-app-"));
  try {
    const stagedConfig = join(staging, "config");
    const stagedToken = join(staging, "token");
    writeFileSync(stagedConfig, metadata, options);
    writeFileSync(stagedToken, token + "\n", options);
    // Publish the allowlist first. Exclusive links keep concurrent provisioning from overwriting either file.
    linkSync(stagedConfig, config);
    try { linkSync(stagedToken, join(keys, name + ".token")); }
    catch (error) { unlinkSync(config); throw error; }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return token;
}

/**
 * Global sliding window shared by every sign-in form (OAuth consent and dashboard): 10 failures
 * in 5 minutes lock all sign-ins for 5 minutes.
 */
export class SignInLimiter {
  private failures: number[] = [];
  private lockedUntil = 0;
  constructor(private window = 5 * 60 * 1000, private max = 10) {}
  locked(now = Date.now()) { return now < this.lockedUntil; }
  fail(now = Date.now()) {
    this.failures = this.failures.filter(t => now - t < this.window);
    this.failures.push(now);
    if (this.failures.length >= this.max) { this.lockedUntil = now + this.window; this.failures = []; }
  }
}

/**
 * session: the pinned session id for this access. Set for /v1 (X-Ticket-Session) and /mcp
 * (mcp:<family> or mcp:static); the dashboard operator has none and is never pinned.
 */
export type Identity = { actor: string; expires?: number; session?: string; family?: string };
type OAuthConfig = {
  introspection_url: string; client_id: string; client_secret: string;
  issuer: string; audience: string; scope: string;
  actors: Record<string, string>; cache_seconds?: number;
};

function oauthConfig(path: string): OAuthConfig {
  const value: unknown = JSON.parse(readFileSync(path, "utf-8"));
  const fields = ["introspection_url", "client_id", "client_secret", "issuer", "audience", "scope"];
  if (!isObject(value) || fields.some(key => typeof value[key] !== "string" || !value[key].trim())) {
    throw new Error("Invalid OAuth config");
  }
  const url = new URL(value.introspection_url as string);
  const ttl = value.cache_seconds === undefined ? 5 : value.cache_seconds;
  if (url.protocol !== "https:" || url.username || url.password || url.hash
      || typeof ttl !== "number" || !Number.isInteger(ttl) || ttl < 0 || ttl > 30
      || !isObject(value.actors)) {
    throw new Error("Invalid OAuth config");
  }
  return value as OAuthConfig;
}

export class Auth {
  readonly actors = new Set<string>();
  /** Goal 20: CI actors (add-ci). Never in actors: no worker, no assign target, no chat, no tools. */
  readonly ciActors = new Set<string>();
  /** The coordinator's actor ID (default A); every other actor is a worker. */
  readonly coordinator: string;
  private keys = new Map<string, Identity>();
  private ciKeys = new Map<string, string>();
  private appKeys = new Map<string, AppCredential>();
  private clientActors = new Map<string, string>();
  private oauth?: OAuthConfig;
  private cache = new Map<string, { validUntil: number; identity: Identity }>();

  constructor(keys?: string, config?: string, coordinator = DEFAULT_COORDINATOR) {
    this.coordinator = coordinatorId(coordinator);
    if (keys) {
      const names = new Set(readdirSync(keys));
      for (const name of names) {
        if (!name.endsWith(".token")) continue;
        const actor = name.slice(0, -6);
        const token = readFileSync(join(keys, name), "utf-8").trim();
        const key = digest(token);
        if (!actorId.test(actor) || !/^[!-~]{32,}$/.test(token)
            || this.keys.has(key) || this.ciKeys.has(key) || this.appKeys.has(key)) {
          throw new Error("Invalid or duplicate static credential");
        }
        const appConfig = actor + ".app.json";
        if (token.startsWith(APP_TOKEN_PREFIX) || names.has(appConfig)) {
          if (!appName.test(actor) || !/^app_[a-f0-9]{64}$/.test(token) || !names.has(appConfig)) {
            throw new Error("Invalid app credential pair");
          }
          const value: unknown = JSON.parse(readFileSync(join(keys, appConfig), "utf-8"));
          this.appKeys.set(key, { name: actor, workers: appWorkers(isObject(value) ? value.workers : undefined, this.coordinator) });
          continue;
        }
        // A ci.token made by hand (no ci_ prefix) would load as a full worker: refuse it loudly.
        if (actor.toLowerCase() === "ci" && !token.startsWith(CI_TOKEN_PREFIX)) {
          throw new Error("ci.token has no ci_ prefix: remove it and create it with add-ci");
        }
        if (token.startsWith(CI_TOKEN_PREFIX)) {
          this.ciKeys.set(key, actor);
          this.ciActors.add(actor);
          continue;
        }
        this.keys.set(key, { actor });
        this.actors.add(actor);
      }
    }
    if (config) {
      this.oauth = oauthConfig(config);
      for (const [actor, client] of Object.entries(this.oauth.actors)) {
        if (!actorId.test(actor) || typeof client !== "string" || !client.trim() || this.clientActors.has(client)) {
          throw new Error("Invalid OAuth worker ID or duplicate client ID");
        }
        this.clientActors.set(client, actor);
        this.actors.add(actor);
      }
    }
    const ids = [...this.actors, ...this.ciActors, ...[...this.appKeys.values()].map(app => app.name)];
    const folded = new Set(ids.map(actor => actor.toLowerCase()));
    if (!this.actors.has(this.coordinator) || this.actors.size < 2 || folded.size !== ids.length) {
      throw new Error(`Configure coordinator ${this.coordinator} and at least one worker with distinct IDs`);
    }
  }

  /** The coordinator or worker role of an actor. */
  roleOf(actor: string): "coordinator" | "worker" {
    return actor === this.coordinator ? "coordinator" : "worker";
  }

  /** Look up a static actor token only (no introspection). Returns the actor and the key digest. */
  staticKey(token: string): { actor: string; keyDigest: string } | undefined {
    const keyDigest = digest(token);
    const found = this.keys.get(keyDigest);
    return found && { actor: found.actor, keyDigest };
  }

  /** The digest of the actor's currently loaded static key, if it has one. */
  keyDigestOf(actor: string): string | undefined {
    for (const [keyDigest, identity] of this.keys) if (identity.actor === actor) return keyDigest;
  }

  /** True while a static key with this digest is loaded. OAuth grants are bound to it. */
  hasKey(keyDigest: string) {
    return this.keys.has(keyDigest);
  }

  appCredential(headers: Headers): AppCredential | undefined {
    const token = /^Bearer +(.+)$/i.exec(headers.get("authorization") ?? "")?.[1];
    if (!token?.startsWith(APP_TOKEN_PREFIX)) return undefined;
    const app = this.appKeys.get(digest(token));
    if (!app) throw new RequestError(401, "Invalid bearer token");
    return app;
  }

  identify(headers: Headers): Identity | Promise<Identity> {
    const value = headers.get("authorization");
    if (!value?.startsWith("Bearer ") || value.length === 7) {
      throw new RequestError(401, "Invalid bearer token");
    }
    const token = value.slice(7);
    if (token.startsWith(APP_TOKEN_PREFIX)) throw new RequestError(401, "Invalid bearer token");
    const key = digest(token);
    const check = (identity?: Identity) => {
      if (!identity) throw new RequestError(401, "Invalid bearer token");
      const requested = headers.get("x-ticket-actor");
      if (requested !== null && requested !== identity.actor) {
        throw new RequestError(403, "Bearer token does not match watcher identity");
      }
      return identity;
    };
    if (this.ciKeys.has(key)) throw new RequestError(403, "The ci role may only post CI runs");
    const found = this.keys.get(key);
    if (found || !this.oauth) return check(found);
    return this.introspect(this.oauth, token, key).then(check);
  }

  /**
   * Goal 20: the CI actor behind a bearer token, for POST /v1/ci/runs and GET /v1/me only. A
   * worker's or the coordinator's valid token is 403 here; an unknown one is 401.
   */
  ciActor(headers: Headers): string | undefined {
    const value = headers.get("authorization");
    if (!value?.startsWith("Bearer ") || value.length === 7) return undefined;
    return this.ciKeys.get(digest(value.slice(7)));
  }

  private async introspect(config: OAuthConfig, token: string, key: string): Promise<Identity | undefined> {
    const cached = this.cache.get(key);
    if (cached && cached.validUntil > Date.now()) return cached.identity;
    this.cache.delete(key);
    const basic = (value: string) => new URLSearchParams([["", value]]).toString().slice(1);
    let claims: unknown;
    try {
      const credentials = Buffer.from(basic(config.client_id) + ":" + basic(config.client_secret));
      const response = await fetch(config.introspection_url, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(8_000),
        headers: { authorization: "Basic " + credentials.toString("base64") },
        body: new URLSearchParams({ token, token_type_hint: "access_token" }),
      });
      if (response.status !== 200) throw new Error("Token introspection failed");
      claims = await response.json();
    } catch {
      throw new RequestError(503, "OAuth introspection unavailable");
    }
    if (!isObject(claims) || claims.active !== true || claims.iss !== config.issuer
        || typeof claims.client_id !== "string" || typeof claims.exp !== "number"
        || !Number.isSafeInteger(claims.exp) || typeof claims.scope !== "string") return;
    const actor = this.clientActors.get(claims.client_id);
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    const expires = claims.exp * 1_000;
    if (!actor || expires <= Date.now() || !audience.includes(config.audience)
        || !claims.scope.split(/\s+/).includes(config.scope)) return;
    const identity = { actor, expires };
    if (this.cache.size >= 128) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(key, { identity, validUntil: Math.min(expires, Date.now() + 1000 * (config.cache_seconds ?? 5)) });
    return identity;
  }
}
