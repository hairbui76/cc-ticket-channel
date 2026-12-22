import { createHash, randomBytes } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { IdentityRow, Role } from "./identities";

/** The coordinator's actor ID unless `serve --coordinator` (TICKET_COORDINATOR) names another. */
export const DEFAULT_COORDINATOR = "A";
export const actorId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const digest = (token: string) => createHash("sha256").update(token).digest("hex");
/**
 * What a password session or OAuth grant is bound to (its key_digest): changes with every password
 * set, change or reset. Re-exported by ts/passwords.ts; defined here so Auth needs no import of it.
 */
export const passwordMarker = (id: string, changedAt: Date) => digest("pw\n" + id + "\n" + changedAt.toISOString());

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
 * session: the pinned session id for this access. Set for /v1 (X-Ticket-Session) and /mcp
 * (mcp:<family> or mcp:static); the dashboard operator has none and is never pinned.
 */
/**
 * keyDigest: the digest of the static key that authenticated the request (identify), or what an
 * OAuth grant is bound to (verifyAccess: a static key's digest, or the coordinator's password marker);
 * none for an introspected token. Auth.holdsKey checks it again after an await, so a revoke, rotate
 * or password change reloaded meanwhile is not missed.
 */
export type Identity = { actor: string; expires?: number; session?: string; family?: string; keyDigest?: string };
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
  /**
   * Coordinator and worker actors: the file and OAuth-config actors (minus those whose file key was
   * revoked) plus the live DB coordinator and worker identities. Rebuilt in place by applyIdentities.
   */
  readonly actors = new Set<string>();
  /** Goal 20: CI actors (add-ci). Never in actors: no worker, no assign target, no chat, no tools. */
  readonly ciActors = new Set<string>();
  /**
   * The --coordinator file-token actor (default A): registered as a coordinator, the owner the
   * backfill gives old coordinator tickets, and /v1/me's coordinator field.
   */
  readonly defaultCoordinator: string;
  /** --coordinator-label: the default coordinator's display name (labelOf), set by serve. */
  defaultCoordinatorLabel?: string;
  private keys = new Map<string, Identity>();
  /** The static keys read from files at construction; applyIdentities filters and extends them into keys. */
  private fileKeys = new Map<string, Identity>();
  /** File and OAuth-config actors (the constructor's actors). */
  private fileActors = new Set<string>();
  /** Admin keys (DB identities only): kept out of keys, so identify and staticKey never return an admin. */
  private adminKeys = new Map<string, string>();
  /** Role of each live actor (file, OAuth-config and live DB identities). */
  private roles = new Map<string, Role>();
  /**
   * File keys this process has seen revoked: they stay dropped when a later reload no longer lists
   * their digest (delete-identity removes an identity's revoked_keys rows), so a token file removed
   * by hand after this broker loaded it cannot come back to life before the restart.
   */
  private revokedFileKeys = new Set<string>();
  /** Every DB identity row from the last applyIdentities, revoked ones included. */
  private identityRows = new Map<string, IdentityRow>();
  /** Each live identity's current password marker (ts/passwords.ts), for those with a password. */
  private markers = new Map<string, string>();
  private coordinatorSet: ReadonlySet<string> = new Set();
  private workerSet: ReadonlySet<string> = new Set();
  private ciKeys = new Map<string, string>();
  private appKeys = new Map<string, AppCredential>();
  private clientActors = new Map<string, string>();
  private oauth?: OAuthConfig;
  private cache = new Map<string, { validUntil: number; identity: Identity }>();

  constructor(keys?: string, config?: string, coordinator = DEFAULT_COORDINATOR) {
    this.defaultCoordinator = coordinatorId(coordinator);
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
          this.appKeys.set(key, { name: actor, workers: appWorkers(isObject(value) ? value.workers : undefined, this.defaultCoordinator) });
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
    if (!this.actors.has(this.defaultCoordinator) || this.actors.size < 2 || folded.size !== ids.length) {
      throw new Error(`Configure coordinator ${this.defaultCoordinator} and at least one worker with distinct IDs`);
    }
    this.fileKeys = new Map(this.keys);
    this.fileActors = new Set(this.actors);
    this.rebuild(this.keys, new Map(), new Map());
  }

  /** Install keys and DB rows, and derive roles, actors, coordinators and workers from them. */
  private rebuild(keys: Map<string, Identity>, admins: Map<string, string>, rows: Map<string, IdentityRow>) {
    const keyed = new Set([...keys.values()].map(identity => identity.actor));
    const roles = new Map<string, Role>();
    for (const actor of this.fileActors) {
      // A file actor whose every file key was revoked is gone (OAuth-config actors have no file key).
      const fileKeyed = [...this.fileKeys.values()].some(identity => identity.actor === actor);
      if (fileKeyed && !keyed.has(actor)) continue;
      roles.set(actor, actor === this.defaultCoordinator ? "coordinator" : "worker");
    }
    // A DB identity is live while its key is loaded (not revoked).
    for (const row of rows.values()) {
      if (row.key_digest !== null && (keys.get(row.key_digest)?.actor === row.id || admins.get(row.key_digest) === row.id)) {
        roles.set(row.id, row.role);
      }
    }
    // A live identity with a password (a DB identity, or a file actor's password-only row) has a
    // marker, only while its live role is the row's and no worker: a password-only row written for
    // another --coordinator than this one's names a file worker here, and workers have no password.
    const markers = new Map<string, string>();
    for (const row of rows.values()) {
      if (row.revoked_at === null && row.has_password && row.password_changed_at
          && row.role !== "worker" && roles.get(row.id) === row.role) {
        markers.set(row.id, passwordMarker(row.id, new Date(row.password_changed_at)));
      }
    }
    this.keys = keys;
    this.adminKeys = admins;
    this.identityRows = rows;
    this.roles = roles;
    this.markers = markers;
    this.actors.clear();
    for (const [actor, role] of roles) if (role !== "admin") this.actors.add(actor);
    this.coordinatorSet = new Set([...roles].filter(([, role]) => role === "coordinator").map(([actor]) => actor));
    this.workerSet = new Set([...roles].filter(([, role]) => role === "worker").map(([actor]) => actor));
  }

  /**
   * Merge the DB identities (loadIdentities) with the file tokens: live coordinator and worker
   * identities get keys, admins get admin keys, and a file key whose digest is in `revoked` (or was, in this process) is
   * dropped. Returns the actors whose key disappeared or changed (to disconnect), sorted. Throws,
   * changing nothing, when a live identity's ID (case-folded) is a file, ci or app actor's, or its
   * digest is a file key's; a file actor whose file key is revoked may live on as a DB identity
   * of the same ID (rotate), and a file actor's row without a key (its password, ts/passwords.ts)
   * is no clash: its file token keeps loading and the row adds its password marker. With
   * skipClashes (the runtime reload, the CLI's revoke) such a row is left out instead (no key, no
   * role; listed in skipped), so one bad row can never keep a revoked key loaded or block revoking it.
   * passwords: the actors whose password marker changed (set, changed, reset, or gone), sorted.
   */
  applyIdentities(rows: IdentityRow[], revoked: Set<string>, { skipClashes = false } = {}):
      { dropped: string[]; skipped: string[]; passwords: string[] } {
    const keys = new Map<string, Identity>();
    const fileKeyRevoked = (key: string) => revoked.has(key) || this.revokedFileKeys.has(key);
    for (const [key, identity] of this.fileKeys) if (!fileKeyRevoked(key)) keys.set(key, identity);
    const fileIds = new Set([...this.fileActors].filter(actor =>
      ![...this.fileKeys].some(([key, identity]) => identity.actor === actor && fileKeyRevoked(key))).map(actor => actor.toLowerCase()));
    for (const id of [...this.ciActors, ...[...this.appKeys.values()].map(app => app.name)]) fileIds.add(id.toLowerCase());
    const admins = new Map<string, string>();
    const byId = new Map<string, IdentityRow>();
    const skipped: string[] = [];
    const clash = (row: IdentityRow, message: string) => {
      if (!skipClashes) throw new Error(message);
      skipped.push(row.id);
    };
    for (const row of rows) {
      byId.set(row.id, row);
      if (row.revoked_at !== null || row.key_digest === null || revoked.has(row.key_digest)) continue;
      if (fileIds.has(row.id.toLowerCase())) { clash(row, `Identity ${row.id} clashes with a file, ci or app actor`); continue; }
      if (this.fileKeys.has(row.key_digest) || this.ciKeys.has(row.key_digest) || this.appKeys.has(row.key_digest)
          || keys.has(row.key_digest) || admins.has(row.key_digest)) {
        clash(row, `Identity ${row.id} has a duplicate key`);
        continue;
      }
      if (row.role === "admin") admins.set(row.key_digest, row.id);
      else keys.set(row.key_digest, { actor: row.id });
    }
    const digests = (keyMap: Map<string, Identity>, adminMap: Map<string, string>) => {
      const out = new Map<string, Set<string>>();
      const add = (actor: string, key: string) => out.set(actor, (out.get(actor) ?? new Set()).add(key));
      for (const [key, identity] of keyMap) add(identity.actor, key);
      for (const [key, actor] of adminMap) add(actor, key);
      return out;
    };
    const before = digests(this.keys, this.adminKeys);
    const after = digests(keys, admins);
    const dropped = [...before].filter(([actor, old]) => [...old].some(key => !after.get(actor)?.has(key)))
      .map(([actor]) => actor).sort();
    const markersBefore = this.markers;
    for (const key of this.fileKeys.keys()) if (revoked.has(key)) this.revokedFileKeys.add(key);
    this.rebuild(keys, admins, byId);
    const passwords = [...new Set([...markersBefore.keys(), ...this.markers.keys()])]
      .filter(actor => markersBefore.get(actor) !== this.markers.get(actor)).sort();
    return { dropped, skipped, passwords };
  }

  /**
   * The role of an actor: admin, coordinator or worker for a live DB identity or file actor (the
   * --coordinator file actor is a coordinator, every other file actor a worker), ci for a CI actor,
   * app for an app's actor (app:NAME); undefined for anything else.
   */
  roleOf(actor: string): Role | "ci" | "app" | undefined {
    const role = this.roles.get(actor);
    if (role) return role;
    if (this.ciActors.has(actor)) return "ci";
    if (actor.startsWith("app:") && [...this.appKeys.values()].some(app => appActor(app.name) === actor)) return "app";
    return undefined;
  }

  isCoordinator(actor: string): boolean { return this.roles.get(actor) === "coordinator"; }
  isWorker(actor: string): boolean { return this.roles.get(actor) === "worker"; }
  /** The live coordinators: the --coordinator file actor and every live DB coordinator. */
  get coordinators(): ReadonlySet<string> { return this.coordinatorSet; }
  /** The live workers: every other file actor and every live DB worker. */
  get workers(): ReadonlySet<string> { return this.workerSet; }

  /** The admin behind a token (DB admin identities only), with its key digest. */
  adminKey(token: string): { actor: string; keyDigest: string } | undefined {
    const keyDigest = digest(token);
    const actor = this.adminKeys.get(keyDigest);
    return actor === undefined ? undefined : { actor, keyDigest };
  }

  /** The actor's current password marker: undefined without a password, or once it is revoked. */
  passwordMarkerOf(actor: string): string | undefined {
    return this.markers.get(actor);
  }

  /**
   * True while keyDigest (a session's or OAuth grant's key_digest) is still a live credential of the
   * actor: one of its loaded static keys, or its current password marker.
   */
  credentialLive(actor: string, keyDigest: string): boolean {
    return this.keys.get(keyDigest)?.actor === actor || this.markers.get(actor) === keyDigest;
  }

  /** The file and OAuth-config actors, as configured (those whose file key was revoked too). */
  get configuredActors(): ReadonlySet<string> { return this.fileActors; }

  /** Where a configured actor comes from: a token file, or --oauth-config; undefined for any other ID (a DB identity). */
  sourceOf(actor: string): "file" | "oauth-config" | undefined {
    if (this.fileKeyDigests(actor).length) return "file";
    if (this.fileActors.has(actor)) return "oauth-config";
  }

  /** The file or OAuth-config actor whose ID is id case-folded (as configured), if any. */
  fileActorId(id: string): string | undefined {
    for (const actor of this.fileActors) if (actor.toLowerCase() === id.toLowerCase()) return actor;
  }

  /** An actor's display name: its identity label, --coordinator-label for the default coordinator, else the ID. */
  labelOf(actor: string): string {
    const label = this.identityRows.get(actor)?.label;
    if (label) return label;
    if (actor === this.defaultCoordinator && this.defaultCoordinatorLabel) return this.defaultCoordinatorLabel;
    return actor;
  }

  /** The digests of an actor's file keys, revoked ones too ([] for any other actor): revoke and rotate record them in revoked_keys. */
  fileKeyDigests(actor: string): string[] {
    return [...this.fileKeys].filter(([, identity]) => identity.actor === actor).map(([key]) => key);
  }

  /** Every ID in use, case-folded: file, OAuth-config, ci and app actors and every DB identity (revoked too). */
  allIds(): Set<string> {
    return new Set([...this.fileActors, ...this.ciActors, ...[...this.appKeys.values()].map(app => app.name),
      ...this.identityRows.keys()].map(id => id.toLowerCase()));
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

  /**
   * True while the actor is a live coordinator or worker and, given a key digest (Identity.keyDigest),
   * that is still a live credential of it (credentialLive: a loaded key, or for a password OAuth
   * grant its current password marker): false once an identities reload revoked or rotated the key,
   * or changed the password.
   */
  holdsKey(actor: string, keyDigest?: string): boolean {
    const role = this.roles.get(actor);
    if (role !== "coordinator" && role !== "worker") return false;
    return keyDigest === undefined || this.credentialLive(actor, keyDigest);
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
    if (found || !this.oauth) return check(found && { ...found, keyDigest: key });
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
