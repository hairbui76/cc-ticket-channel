// Dashboard HTTP API (same origin, JSON), its SSE stream and the static UI at /dashboard/.
// Only an admin identity signs in, with its ID and password (set-password, add-admin --password).
// Sessions are cookie based, stored as digests with the admin's ID and bound to its password marker
// (ts/passwords.ts), so a password change, reset or revoke ends them (a token rotation does not).
// The dashboard's writes act as that admin (audited as "operator"): the admin acts on every owner's ticket.
import type { Server } from "bun";
import type { Chats } from "./chats";
import { randomBytes } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { join, sep } from "node:path";
import { RequestError, actorId, appActor, digest, isObject, storableText, type AppCredential } from "./auth";
import { Broker, DEPENDS_ON_COLUMN, MESSAGE_MAX, RefreshLimited, requiredText, ticketId, withDependsOn } from "./core";
import { TICKET_COLUMNS, type Ticket, eventRow, iso, messageRow, ticketRow } from "./db";
import { usageRow } from "./core";
import type { Usage } from "./usage";
import { availability } from "./availability";
import type { TelegramService } from "./telegram";
import { parseStatsQuery, tokenStats, withTokens } from "./tokens";
import { activeLeases, errorBody, leaseOf, leasesHeld, queueDepths } from "./leases";
import { PublicWriteGate, PublicWriteLimited } from "./oauth";
import { questionRow } from "./questions";
import { EtaService, GOAL_SQL, type EstimateInput } from "./eta-service";
import { GOAL_ID } from "./ticket-model";
import { MAX_FILE_BYTES, validateFileName } from "./ticket-files";
import { type Role, type Transact, deleteIdentity, issueIdentity, listIdentities, loadIdentities, revokeIdentity, rotateIdentity } from "./identities";
import { type PasswordLimiter, limitAddress } from "./password-limiter";
import { hashPassword, storePassword, validatePassword, verifyRolePassword } from "./passwords";

const COOKIE = "tc_session";
const SESSION_TTL = 30 * 24 * 60 * 60 * 1000;
const EXTEND_AFTER = 60 * 60 * 1000;
const PING_MS = 25_000;
const MAX_STREAMS = 64;
/** Each app credential has its own SSE pool, so app clients cannot exhaust the operator's. */
const MAX_APP_STREAMS = 16;
/** Chunks an SSE consumer may leave unread before the stream is dropped as too slow. */
const STREAM_BACKLOG = 512;
const STATIC_CSP = "default-src 'self'; frame-ancestors 'none'; base-uri 'none'";
const LONG_RUNNING_MS = 30 * 60 * 1000;
const ticketPath = /^\/api\/tickets\/([^/]+)$/;
const ticketFilesPath = /^\/api\/tickets\/([^/]+)\/files(?:\/([0-9]+))?$/;
const ticketCancelPath = /^\/api\/tickets\/([^/]+)\/cancel$/;
const identityPasswordPath = /^\/api\/identities\/([^/]+)\/password$/;
const identityActionPath = /^\/api\/identities\/([^/]+)\/(rotate|revoke|delete)$/;
/** Every refused sign-in (unknown ID, wrong password, no password, revoked, not an admin) reads the same. */
const SIGN_IN_REFUSED = "ID or password not accepted";
/** 429 for a blocked (ID, address) pair: the refusal plus when to try again. */
const limited = (error: string, retryAfter: number) => Response.json({ error, retry_after: retryAfter },
  { status: 429, headers: { "cache-control": "no-store", "retry-after": String(retryAfter) } });
type StreamViewer = { sessionDigest: string; actor: string } | { creator: string };
/** A live dashboard session: its digest, the signed-in admin, and a Set-Cookie value when extended. */
type Session = { digest: string; actor: string; role: "admin"; setCookie?: string };

type Query = { where: string[]; params: unknown[]; p: (value: unknown) => string };
function query(): Query {
  const q: Query = { where: [], params: [], p: value => { q.params.push(value); return "$" + q.params.length; } };
  return q;
}
/** The socket peer's address (undefined for a Unix socket or an in-process caller). */
export function clientAddress(server: Server<unknown> | null | undefined, request: Request): string | undefined {
  return (server as { requestIP?: (request: Request) => { address: string } | null } | null | undefined)?.requestIP?.(request)?.address
    ?? undefined;
}

/** One IP address in canonical form (IPv6 lower case, an IPv4-mapped IPv6 address as IPv4), or null. */
function canonicalIp(value: string): string | null {
  const ip = value.trim();
  const family = isIP(ip);
  if (family === 4) return ip;
  if (family !== 6) return null;
  const lower = ip.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  return mapped && isIP(mapped[1]) === 4 ? mapped[1] : lower;
}

/**
 * The client's address for a request that came in on the Unix socket (serve --socket). Only local
 * processes (the reverse proxy: cloudflared) can reach that socket, so the proxy's headers are
 * trusted: CF-Connecting-IP when it is a plain IP address, else X-Forwarded-For's right-most valid
 * entry that is not a --trusted-proxy (with every valid entry trusted, the left-most valid one).
 * Malformed entries are skipped: one of them must not read as "no address", which would turn the
 * per-(ID, address) failure limit off. Undefined when neither header names a valid address (a local
 * client, such as a watcher with TICKET_SOCKET).
 */
export function socketClient(headers: Headers, trusted: ReadonlySet<string>): string | undefined {
  const cf = headers.get("cf-connecting-ip");
  const connecting = cf === null ? null : canonicalIp(cf);
  if (connecting) return connecting;
  const forwarded = headers.get("x-forwarded-for");
  if (forwarded === null) return undefined;
  const chain = forwarded.split(",").map(canonicalIp).filter((ip): ip is string => ip !== null);
  if (!chain.length) return undefined;
  for (let i = chain.length - 1; i >= 0; i--) if (!trusted.has(chain[i])) return chain[i];
  return chain[0];
}

/** The --trusted-proxy addresses (plain IPs, no ranges), canonical. */
export function trustedProxies(values: readonly string[]): ReadonlySet<string> {
  return new Set(values.map(value => {
    const ip = canonicalIp(value);
    if (!ip) throw new Error(`--trusted-proxy expects an IP address (no range or host name): ${value}`);
    return ip;
  }));
}

/**
 * The client's address for the per-address limits. Only when the socket peer is a trusted proxy is
 * X-Forwarded-For read: the client is its right-most entry that is not itself a trusted proxy (the
 * entries left of it are the client's to forge); with every entry trusted, the left-most one. A
 * header with any entry that is not a plain IP address falls back to the peer, as does none.
 */
export function forwardedClient(peer: string | undefined, forwarded: string | null, trusted: ReadonlySet<string>): string | undefined {
  const from = peer === undefined ? undefined : canonicalIp(peer) ?? peer;
  if (from === undefined || !trusted.has(from) || forwarded === null) return from;
  const chain = forwarded.split(",").map(canonicalIp);
  if (!chain.length || chain.some(ip => ip === null)) return from;
  for (let i = chain.length - 1; i >= 0; i--) if (!trusted.has(chain[i]!)) return chain[i]!;
  return chain[0]!;
}

const whereSql = (q: Query) => q.where.length ? "WHERE " + q.where.join(" AND ") : "";

function intParam(params: URLSearchParams, name: string, fallback: number | null, max = Number.MAX_SAFE_INTEGER): number | null {
  const value = params.get(name);
  if (value === null || value === "") return fallback;
  if (!/^\d{1,16}$/.test(value) || Number(value) < 1 || Number(value) > max) {
    throw new RequestError(400, `Invalid ${name}`);
  }
  return Number(value);
}

const limitOf = (params: URLSearchParams) => intParam(params, "limit", 50, 200)!;

function segment(value: string): string {
  let decoded: string;
  try { decoded = decodeURIComponent(value); } catch { throw new RequestError(400, "Invalid path"); }
  if (!storableText(decoded)) throw new RequestError(400, "Invalid path");
  return decoded;
}

/**
 * Quota windows an app may see (GET /api/app/workers): Codex primary/secondary, agy's Gemini
 * windows and Claude's five_hour/seven_day. Other ids (agy's other_* Claude/GPT windows, unknown
 * ones) are dropped.
 */
const APP_USAGE_WINDOWS = new Set(["primary", "secondary", "gemini_five_hour", "gemini_weekly", "five_hour", "seven_day"]);

/**
 * A worker's latest usage as an app sees it: the allowlisted windows with only id, label,
 * used_percent and resets_at, and the snapshot's observed_at. Account, plan, spend, tokens,
 * blocked and every other field stay in the broker.
 */
function appUsage(usage: Usage | null) {
  if (!usage) return null;
  const windows = (Array.isArray(usage.windows) ? usage.windows : [])
    .filter(window => APP_USAGE_WINDOWS.has(window?.id) && typeof window.label === "string"
      && typeof window.used_percent === "number" && Number.isFinite(window.used_percent))
    .map(({ id, label, used_percent, resets_at }) =>
      ({ id, label, used_percent, resets_at: typeof resets_at === "string" ? resets_at : null }));
  return { windows, updated_at: usage.observed_at };
}

function validateQuery(params: URLSearchParams) {
  for (const [key, value] of params) {
    if (!storableText(key) || !storableText(value)) throw new RequestError(400, "Invalid query text");
  }
}

function cookieValue(request: Request, name: string): string | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return null;
}

export type DashboardOptions = {
  pingMs?: number; backlog?: number; coordinatorLabel?: string;
  /** Telegram notifications (/api/notifications*); without it those routes answer 404. */
  telegram?: TelegramService;
  /** The admission gate of the public writes (sign-in), shared with OAuth (ts/oauth.ts). */
  gate?: PublicWriteGate;
  /** Goal 28: progress and ETA (ts/eta-service.ts); one is made on the broker's database by default. */
  eta?: EtaService;
  /** The web chat (/api/chats*); without it those routes answer 404. */
  chats?: Chats;
  /**
   * Reload the identities into Auth, resolving once a reload that reads them after the call is
   * applied (serve: its IdentityReloader, which also calls passwordsChanged). By default a direct load.
   */
  reloadIdentities?: () => Promise<void>;
};

export class Dashboard {
  private readonly chats?: Chats;
  /** Open SSE streams per pool: "" for operator sessions, the app name for an app credential. */
  private streams = new Map<string, number>();
  /** Open SSE streams by session digest, so signing out closes them at once. */
  private streamsBySession = new Map<string, Set<() => void>>();
  private readonly root: string | undefined;
  private readonly pingMs: number;
  private readonly backlog: number;
  /** --coordinator-label, if given; the coordinator's ID otherwise (see label). */
  private readonly configuredLabel: string | undefined;
  private readonly telegram: TelegramService | undefined;
  private readonly gate: PublicWriteGate;
  private etaService: EtaService | undefined;
  private readonly reloadIdentities: () => Promise<void>;

  /** passwords: the per-(ID, address) limit on failed password sign-ins, shared with OAuth consent. */
  constructor(private broker: Broker, private passwords: PasswordLimiter, private secure: boolean,
              root = join(import.meta.dir, "..", "dashboard"), options: DashboardOptions = {}) {
    this.root = existsSync(root) ? realpathSync(root) : undefined;
    this.pingMs = options.pingMs ?? PING_MS;
    this.backlog = options.backlog ?? STREAM_BACKLOG;
    this.configuredLabel = options.coordinatorLabel;
    this.chats = options.chats;
    this.telegram = options.telegram;
    this.gate = options.gate ?? new PublicWriteGate();
    this.etaService = options.eta;
    this.reloadIdentities = options.reloadIdentities ?? (async () => {
      const { rows, revoked } = await loadIdentities(this.sql);
      const { dropped, passwords, removed } = this.broker.auth.applyIdentities(rows, revoked, { skipClashes: true });
      this.broker.disconnectActors(dropped);
      this.broker.forgetActors(removed);
      this.passwordsChanged(passwords);
    });
    // A finished ticket changes the history: the next estimate recomputes the statistics (post-commit).
    // (Some tests construct the dashboard around a stub broker without one.)
    if (typeof broker?.onFinished === "function") broker.onFinished(() => this.etaService?.invalidate());
    // Any other ticket change (assign, claim, cancel, release) changes the goal rows: drop GET /api/goals' short cache.
    if (typeof broker?.onTicketEvent === "function") broker.onTicketEvent(() => this.etaService?.dropGoals());
    // A revoked or rotated key: every open stream whose session is no longer live ends now, not at its next ping.
    if (typeof broker?.onActorsDisconnected === "function") broker.onActorsDisconnected(() => this.endDeadStreams());
  }

  /**
   * After an identities reload: these actors' passwords were set, changed or reset (in any process,
   * the CLI's set-password too). Their failure limits are cleared, and the streams of the sessions
   * that ended with the old password close now, not at their next ping.
   */
  passwordsChanged(actors: readonly string[]) {
    if (!actors.length) return;
    for (const actor of actors) this.passwords.clear(actor);
    this.endDeadStreams();
  }

  private endDeadStreams() {
    for (const [sessionDigest, owned] of this.streamsBySession) {
      this.liveSession(sessionDigest).then(live => { if (!live) for (const close of [...owned]) close(); }, () => {});
    }
  }

  private get sql() { return this.broker.sql; }
  /** Goal 28: progress and ETA, made on first use unless given (DashboardOptions.eta). */
  private get eta() { return this.etaService ??= new EtaService(this.broker.sql); }

  /**
   * Handle /api/* and /dashboard*, or return undefined for other paths. ip is the client's address
   * for the public writes' per-address limit (broker.ts resolves it, see forwardedClient); by default
   * the socket peer.
   */
  async handle(request: Request, url: URL, server: Server<unknown>,
               ip: string | undefined = clientAddress(server, request)): Promise<Response | undefined> {
    const path = url.pathname;
    if (path === "/dashboard") return new Response(null, { status: 308, headers: { location: "/dashboard/" } });
    if (path.startsWith("/dashboard/")) return this.static(request, path.slice("/dashboard/".length));
    if (path !== "/api" && !path.startsWith("/api/")) return;
    try {
      return await this.api(request, url, server, ip);
    } catch (error) {
      if (error instanceof PublicWriteLimited) {
        return Response.json(errorBody(error), { status: 429, headers: { "cache-control": "no-store", "retry-after": String(error.retryAfter) } });
      }
      if (error instanceof RefreshLimited) {
        return Response.json({ error: error.message, retry_after: error.retryAfter },
          { status: 429, headers: { "cache-control": "no-store", "retry-after": String(error.retryAfter) } });
      }
      if (error instanceof RequestError) {
        // A lease conflict (409) also carries its conflicts and suggestion.
        return Response.json(errorBody(error), { status: error.status, headers: { "cache-control": "no-store" } });
      }
      throw error;
    }
  }

  // ---------- sessions ----------

  private cookie(value: string, maxAge: number) {
    return `${COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${this.secure ? "; Secure" : ""}`;
  }

  /** Validate the session cookie, extend it on use, and return a Set-Cookie value when extended. */
  private async session(request: Request): Promise<Session | undefined> {
    const value = cookieValue(request, COOKIE);
    if (!value || !/^[A-Za-z0-9_-]{43}$/.test(value)) return;
    const sessionDigest = digest(value);
    const row = await this.liveSession(sessionDigest);
    if (!row) return;
    const live = { digest: sessionDigest, actor: row.actor, role: row.role };
    const expires = row.expires_at.getTime();
    if (expires - Date.now() > SESSION_TTL - EXTEND_AFTER) return live;
    // A write-queue job, best effort: a busy or closing queue (503) must not fail the request; the
    // session is still valid and the next request extends it.
    const extended = await this.broker.queue.run("dashboard_session_extend", "operator",
      tx => tx`UPDATE dashboard_sessions SET expires_at=${new Date(Date.now() + SESSION_TTL)} WHERE session_digest=${sessionDigest}`)
      .then(() => true, () => false);
    if (!extended) return live;
    return { ...live, setCookie: this.cookie(value, SESSION_TTL / 1000) };
  }

  /**
   * The session's admin while the row is unexpired, the actor is a live admin, and the row is bound
   * to its current password marker (a password change, reset or revoke ends it). Admin sessions only.
   */
  private async liveSession(sessionDigest: string): Promise<{ actor: string; role: "admin"; expires_at: Date } | undefined> {
    const [row] = await this.sql`SELECT actor, role, key_digest, expires_at FROM dashboard_sessions
      WHERE session_digest=${sessionDigest} AND expires_at > now()`;
    if (!row || row.role !== "admin" || typeof row.actor !== "string") return;
    const auth = this.broker.auth;
    const current = auth.roleOf(row.actor) === "admin" ? auth.passwordMarkerOf(row.actor) : undefined;
    if (!current || row.key_digest !== current) return;
    return { actor: row.actor, role: "admin", expires_at: row.expires_at as Date };
  }

  /**
   * POST /api/session {id, password}: a live admin with a password gets a session bound to its
   * password marker. Every refusal is the same 401; a (case-folded ID, address) pair with 10
   * failures in 15 minutes gets 429 with retry_after for 15 minutes (PasswordLimiter, shared with
   * OAuth consent); no global limit applies. The decision is verifyRolePassword's (ts/passwords.ts).
   * A token body is a 400: tokens no longer sign in here.
   */
  private async signIn(request: Request, ip: string | undefined): Promise<Response> {
    const body = await this.json(request);
    if ("token" in body || typeof body.id !== "string" || typeof body.password !== "string") {
      throw new RequestError(400, "Sign in with your ID and password");
    }
    const { id, password } = body;
    const address = limitAddress(ip, "dashboard");
    const wait = address === undefined ? null : this.passwords.check(id, address);
    if (wait !== null) return limited(SIGN_IN_REFUSED, wait);
    const value = randomBytes(32).toString("base64url");
    // A public request: bounded by the gate (in flight and per address, ts/oauth.ts PublicWriteGate)
    // before the verify (argon2 is costly) and the write.
    const actor = await this.gate.run("sign_in", ip, async () => {
      const admin = await verifyRolePassword(this.sql, this.broker.auth, id, password, "admin");
      if (!("actor" in admin)) {
        // A malformed ID names no identity: no pair to count (the gate bounds it per address).
        if (admin.wrong && actorId.test(id) && address !== undefined) this.passwords.fail(id, address);
        throw new RequestError(401, SIGN_IN_REFUSED);
      }
      await this.broker.queue.run("dashboard_sign_in", "operator", async tx => {
        await tx`INSERT INTO dashboard_sessions(session_digest,key_digest,expires_at,actor,role)
          VALUES (${digest(value)},${admin.marker},${new Date(Date.now() + SESSION_TTL)},${admin.actor},'admin')`;
        await tx`DELETE FROM dashboard_sessions WHERE expires_at <= now()`;
      });
      return admin.actor;
    });
    return Response.json(this.me(actor), { headers: { "set-cookie": this.cookie(value, SESSION_TTL / 1000), "cache-control": "no-store" } });
  }

  /**
   * POST /api/me/password {old, new}: the signed-in admin changes its own password. old must verify
   * (401 otherwise; counted like a failed sign-in); this session stays, re-bound to the new marker in
   * the same transaction; the admin's other sessions and password grants end (storePassword). 409
   * when a reset replaced the verified password meanwhile (nothing is overwritten). Answers
   * once this broker's Auth has the new marker, so this session's next request is live.
   */
  private async changeOwnPassword(request: Request, session: Session, ip: string | undefined) {
    const body = await this.json(request);
    if (typeof body.old !== "string") throw new RequestError(400, "Give your current password (old) and the new one (new)");
    const next = validatePassword(body.new);
    const address = limitAddress(ip, "dashboard");
    const wait = address === undefined ? null : this.passwords.check(session.actor, address);
    if (wait !== null) return limited("Current password not accepted", wait);
    const admin = await verifyRolePassword(this.sql, this.broker.auth, session.actor, body.old, "admin");
    if (!("actor" in admin)) {
      if (admin.wrong && address !== undefined) this.passwords.fail(session.actor, address);
      throw new RequestError(401, "Current password not accepted");
    }
    const hash = await hashPassword(next);
    await this.broker.queue.run("password_change", "operator",
      tx => storePassword(tx, this.broker.auth, admin.actor, hash, admin.actor, session.digest, admin.marker));
    this.passwords.clear(admin.actor);
    await this.reloadIdentities();
    return { ok: true };
  }

  /**
   * POST /api/identities/<id>/password {new}: an admin sets or resets an admin's or coordinator's
   * password (404 unknown or revoked, 400 a worker or an invalid password). All the target's
   * password sessions and grants end (its own too when an admin targets itself), and its failure
   * limit is cleared.
   */
  private async resetPassword(request: Request, id: string, admin: string) {
    const body = await this.json(request);
    const hash = await hashPassword(validatePassword(body.new));
    const { id: target } = await this.broker.queue.run("password_set", "operator",
      tx => storePassword(tx, this.broker.auth, id, hash, admin));
    this.passwords.clear(target);
    await this.reloadIdentities();
    return { ok: true };
  }

  // ---------- identities (the CLI's issue, rotate and revoke, through the write queue) ----------

  /** The write queue as the identity functions' transaction runner, labelled by the action. */
  private identityTx(label: string): Transact {
    return work => this.broker.queue.run(label, "operator", tx => work(tx));
  }

  /** GET /api/identities: every identity with its source, state, password, presence and open tickets; never a secret. */
  private async identities() {
    const pins = new Map((await this.broker.sessions()).map(pin => [pin.actor, pin]));
    return { identities: await listIdentities(this.sql, this.broker.auth,
      actor => this.broker.presenceOf(actor, pins.get(actor) ?? null)) };
  }

  /**
   * POST /api/identities {id, role, label?, password?}: issue an identity (issueIdentity: 400 invalid,
   * 409 taken). 201 with its token, shown this once (no-store).
   */
  private async issueIdentity(request: Request, admin: string) {
    const body = await this.json(request);
    const label = body.label ?? null;
    if (label !== null && typeof label !== "string") throw new RequestError(400, "A label is 1 to 40 characters on one line");
    const token = await issueIdentity(this.identityTx("identity_issue"), this.broker.auth, body.id as string, body.role as Role,
      label, admin, (body.password ?? null) as string | null);
    await this.reloadIdentities();
    return Response.json({ id: body.id, token }, { status: 201, headers: { "cache-control": "no-store" } });
  }

  /** POST /api/identities/<id>/rotate: a new token, shown this once (rotateIdentity: 409 the --coordinator actor, 404 unknown). */
  private async rotateIdentity(id: string, admin: string) {
    const token = await rotateIdentity(this.identityTx("identity_rotate"), this.broker.auth, id, admin);
    await this.reloadIdentities();
    return { id, token };
  }

  /**
   * POST /api/identities/<id>/revoke {confirm}: confirm must be the ID as typed (400 otherwise);
   * revokeIdentity: 409 the --coordinator actor, the last admin or already revoked, 404 unknown.
   */
  private async revokeIdentity(request: Request, id: string, admin: string) {
    const body = await this.json(request);
    if (body.confirm !== id) throw new RequestError(400, "Type the identity's ID to confirm");
    await revokeIdentity(this.identityTx("identity_revoke"), id, admin, this.broker.auth);
    await this.reloadIdentities();
    return { ok: true };
  }

  /**
   * POST /api/identities/<id>/delete {confirm}: confirm must be the ID as typed (400 otherwise);
   * deleteIdentity: 404 unknown, 409 a file or OAuth-config actor, a live identity or one with history.
   */
  private async deleteIdentity(request: Request, id: string, admin: string) {
    const body = await this.json(request);
    if (body.confirm !== id) throw new RequestError(400, "Type the identity's ID to confirm");
    await deleteIdentity(this.identityTx("identity_delete"), this.broker.auth, id, admin);
    await this.reloadIdentities();
    return { ok: true };
  }

  /** Display name for the coordinator in the UI; the API keeps its actor ID in every other field. */
  private get label() { return this.configuredLabel ?? this.broker.auth.defaultCoordinator; }

  /**
   * The Coordinator card's actor and label (still the default coordinator in wave 1), plus the
   * signed-in admin when there is a session (not on the public /api/info).
   */
  private me(admin?: string) {
    return { actor: this.broker.auth.defaultCoordinator, label: this.label, ...(admin === undefined ? {} : { admin }) };
  }

  private async json(request: Request): Promise<Record<string, unknown>> {
    let body: unknown;
    try { body = await request.json(); } catch { throw new RequestError(400, "Invalid JSON"); }
    if (!isObject(body)) throw new RequestError(400, "Expected a JSON object");
    return body;
  }

  private async stageFile(request: Request, params: URLSearchParams, actor = "operator") {
    const name = validateFileName(params.get("name") ?? "");
    if (Number(request.headers.get("content-length")) > MAX_FILE_BYTES) {
      throw new RequestError(413, "File exceeds 15 MB");
    }
    const reader = request.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader) {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > MAX_FILE_BYTES) {
            void reader.cancel().catch(() => {});
            throw new RequestError(413, "File exceeds 15 MB");
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
    }
    const file = await this.broker.stageFile(actor, name, Buffer.concat(chunks, size));
    return Response.json(file, { status: 201, headers: { "cache-control": "no-store" } });
  }

  private async ticketFiles(match: RegExpExecArray, creator?: string) {
    const ticket = creator === undefined ? segment(match[1]) : this.appTicketId(match[1]);
    const scope = creator === undefined ? undefined : { creator };
    if (match[2] === undefined) return { files: await this.broker.listFiles(ticket, scope) };
    const { blob, headers } = await this.broker.readFile(ticket, Number(match[2]), scope);
    return new Response(blob, { headers: {
      ...headers,
      "cache-control": "private, max-age=31536000, immutable", vary: "Cookie, Authorization",
    } });
  }

  // ---------- API routing ----------

  /** Explicit app routes. Cookie sessions and operator-only handlers are never consulted here. */
  async handleApp(request: Request, url: URL, server: Server<unknown>, app: AppCredential,
                  limitJson: (request: Request) => Promise<Request>): Promise<Response> {
    const { method } = request;
    const { pathname: path, searchParams: params } = url;
    const json = (value: unknown) => Response.json(value, { headers: { "cache-control": "no-store" } });
    const body = async () => this.json(await limitJson(request));
    if (method === "POST" && path === "/api/files") {
      validateQuery(params);
      return this.stageFile(request, params, appActor(app.name));
    }
    if (method === "POST" && path === "/api/tickets") return json(await this.broker.assignApp(app, await body()));
    if (method === "GET") {
      if (path === "/api/stream") return this.stream(request, server, { creator: app.name });
      if (path === "/api/app/workers") return json(await this.appWorkers(app));
      if (path === "/api/goals") return json(await this.goals(app.name));
      if (path === "/api/tickets") {
        const goal = params.get("goal");
        if (!goal || !GOAL_ID.test(goal)
            || !(await this.sql`SELECT 1 FROM tickets WHERE creator=${app.name} AND goal=${goal} LIMIT 1`).length) {
          throw new RequestError(404, "Goal not found");
        }
        validateQuery(params);
        return json(await this.tickets(params, app.name));
      }
      const files = ticketFilesPath.exec(path);
      if (files) {
        const result = await this.ticketFiles(files, app.name);
        return result instanceof Response ? result : json(result);
      }
      const ticket = ticketPath.exec(path);
      if (ticket) return json(await this.ticket(this.appTicketId(ticket[1]), app.name));
    }
    const cancel = method === "POST" && ticketCancelPath.exec(path);
    if (cancel) {
      const id = this.appTicketId(cancel[1]);
      if (!(await this.sql`SELECT 1 FROM tickets WHERE id=${id} AND creator=${app.name}`).length) {
        throw new RequestError(404, "Ticket not found");
      }
      // Recheck ownership when the queue locks the row to choose cancel or Stop.
      return json(await this.broker.cancelApp(app.name, id, request.body ? await body() : {}));
    }
    throw new RequestError(404, "Unknown endpoint");
  }

  private appTicketId(value: string) {
    try { return segment(value); }
    catch { throw new RequestError(404, "Ticket not found"); }
  }

  private async appWorkers(app: AppCredential) {
    const ids = this.broker.workers.filter(worker => app.workers.has(worker));
    if (!ids.length) return [];
    const [workers, rows] = await Promise.all([
      this.broker.workerList(ids),
      this.sql<(Omit<EstimateInput, "claimed_at"> & { claimed_at: Date | null })[]>`
        SELECT id, worker, status, tier, size, claimed_at FROM tickets
        WHERE worker = ANY(${ids}) AND status IN ('queued','running')`,
    ]);
    const queue: EstimateInput[] = rows.map(row => ({ id: row.id, worker: row.worker, status: row.status,
      tier: row.tier, size: row.size, claimed_at: iso(row.claimed_at) }));
    const { etas } = await this.eta.estimates(queue);
    const totals = new Map(ids.map(id => [id, { queue_length: 0, queue_eta_ms: 0 }]));
    for (const [index, ticket] of queue.entries()) {
      const totalsForWorker = totals.get(ticket.worker)!;
      const eta = etas[index];
      totalsForWorker.queue_length++;
      totalsForWorker.queue_eta_ms += eta?.left_ms?.[0] ?? eta?.p50_ms ?? 0;
    }
    return workers.map(({ id, online, available, reason, until, usage }) =>
      ({ id, online, available, reason, available_at: until, ...totals.get(id)!, usage: appUsage(usage) }));
  }

  private async api(request: Request, url: URL, server: Server<unknown>, ip: string | undefined): Promise<Response> {
    const { method } = request;
    const path = url.pathname;
    // The Identities API needs the header on reads too (its list is the admin's view of every credential).
    const identities = path === "/api/identities" || path.startsWith("/api/identities/");
    if ((identities || (method !== "GET" && method !== "HEAD")) && request.headers.get("x-ticket-dashboard") !== "1") {
      throw new RequestError(403, "Missing X-Ticket-Dashboard header");
    }
    validateQuery(url.searchParams);
    // Public: the sign-in page names the coordinator before anyone signs in. write_queue holds the
    // queue's totals only (publicStats: no labels, no callers); the full stats need sign-in.
    if (path === "/api/info" && method === "GET") {
      return Response.json({ coordinator: this.me(), write_queue: this.broker.queue.publicStats() },
        { headers: { "cache-control": "no-store" } });
    }
    if (path === "/api/session") {
      if (method === "POST") return await this.signIn(request, ip);
      if (method === "DELETE") {
        const value = cookieValue(request, COOKIE);
        // Only a live session's sign-out writes (anyone can send a cookie): a plain read first.
        if (value && /^[A-Za-z0-9_-]{43}$/.test(value) && await this.liveSession(digest(value))) {
          await this.broker.queue.run("dashboard_sign_out", "operator",
            tx => tx`DELETE FROM dashboard_sessions WHERE session_digest=${digest(value)}`);
          for (const close of [...this.streamsBySession.get(digest(value)) ?? []]) close();
        }
        return Response.json({ ok: true }, { headers: { "set-cookie": this.cookie("", 0) } });
      }
      throw new RequestError(405, "Method not allowed");
    }
    const session = await this.session(request);
    if (!session) throw new RequestError(401, "Sign in first");
    if (path === "/api/stream" && method === "GET") return this.stream(request, server, { sessionDigest: session.digest, actor: session.actor });
    const result = await this.route(method, path, url.searchParams, request, session, ip);
    if (result instanceof Response) {
      if (session.setCookie) result.headers.set("set-cookie", session.setCookie);
      return result;
    }
    const headers: Record<string, string> = { "cache-control": "no-store" };
    if (session.setCookie) headers["set-cookie"] = session.setCookie;
    return Response.json(result, { headers });
  }

  private async route(method: string, path: string, params: URLSearchParams, request: Request, session: Session,
                      ip: string | undefined): Promise<unknown> {
    const get = method === "GET", post = method === "POST";
    // Every ticket write acts as the signed-in admin (no owner predicate), audited as "operator".
    const admin = session.actor;
    if (path === "/api/me" && get) return this.me(admin);
    if (path === "/api/me/password" && post) return this.changeOwnPassword(request, session, ip);
    const password = post && identityPasswordPath.exec(path);
    if (password) return this.resetPassword(request, segment(password[1]), admin);
    if (path === "/api/identities" && get) return this.identities();
    if (path === "/api/identities" && post) return this.issueIdentity(request, admin);
    const action = post && identityActionPath.exec(path);
    if (action) {
      const id = segment(action[1]);
      if (action[2] === "rotate") return this.rotateIdentity(id, admin);
      return action[2] === "revoke" ? this.revokeIdentity(request, id, admin) : this.deleteIdentity(request, id, admin);
    }
    if (path === "/api/overview" && get) return this.overview();
    // The write queue's full stats (labels, the running job's caller): signed in only.
    if (path === "/api/write-queue" && get) return this.broker.queue.stats();
    if (path === "/api/tickets" && get) return this.tickets(params);
    // Goal 28: active goals and goals finished in the last 6 hours, with progress and ETA.
    // Advisory like the tickets' eta: when it cannot be computed the strip is hidden (no goals), not an error.
    if (path === "/api/goals" && get) return this.goals();
    if (path === "/api/files" && post) return this.stageFile(request, params);
    if (path === "/api/tickets" && post) {
      const body = await this.json(request);
      return this.broker.transaction(ctx => this.broker.operate(ctx, admin, "assign_task",
        { id: body.id, worker: body.worker, body: body.body, ...(body.force === undefined ? {} : { force: body.force }),
          ...(body.paths === undefined ? {} : { paths: body.paths }),
          // The ticket's owner, a coordinator ID (assign_task: default the --coordinator one; a retry keeps the stored one).
          ...(body.owner === undefined ? {} : { owner: body.owner }),
          // Goal 15: the earlier ticket this one continues, checked by assign_task (400 malformed, self or unknown; 409 not finished).
          ...(body.continue_of === undefined ? {} : { continue_of: body.continue_of }),
          // Model tiers: optional tier ('S'|'M'|'L'), model and effort, as assign_task takes them;
          // Pass goal, size and staged file IDs through for validation by assign_task.
          ...Object.fromEntries((["tier", "model", "effort", "goal", "size", "files"] as const).filter(key => body[key] !== undefined).map(key => [key, body[key]])) },
        "operator"),
        "assign_task", "operator");
    }
    let m = ticketFilesPath.exec(path);
    if (m && get) return this.ticketFiles(m);
    m = ticketPath.exec(path);
    if (m && get) return this.ticket(segment(m[1]));
    m = /^\/api\/tickets\/([^/]+)\/ack$/.exec(path);
    if (m && post) {
      const id = segment(m[1]);
      return this.broker.transaction(ctx => this.broker.operate(ctx, admin, "ack_result", { id }, "operator"),
        "ack_result", "operator");
    }
    // The operator frees a ticket's file lease, through the same path as the coordinator's release_lease.
    m = /^\/api\/tickets\/([^/]+)\/release-lease$/.exec(path);
    if (m && post) {
      const id = segment(m[1]);
      return this.broker.transaction(ctx => this.broker.operate(ctx, admin, "release_lease", { id }, "operator"),
        "release_lease", "operator");
    }
    // The operator reassigns or cancels a queued ticket, through reassign_task and cancel_task as the admin.
    m = /^\/api\/tickets\/([^/]+)\/reassign$/.exec(path);
    if (m && post) {
      const id = segment(m[1]);
      const body = await this.json(request);
      return this.broker.transaction(ctx => this.broker.operate(ctx, admin, "reassign_task",
        { id, worker: body.worker, ...(body.force === undefined ? {} : { force: body.force }) }, "operator"),
        "reassign_task", "operator");
    }
    m = ticketCancelPath.exec(path);
    if (m && post) {
      const id = segment(m[1]);
      const body = await this.json(request);
      return this.broker.transaction(ctx => this.broker.operate(ctx, admin, "cancel_task",
        { id, reason: body.reason }, "operator"),
        "cancel_task", "operator");
    }
    // ask_master: the operator answers a worker's open question, through answer_question as the
    // admin with by "operator" (which leaves a note for the ticket's owner). {body} only.
    if (path === "/api/questions" && get) return this.questions(params);
    m = /^\/api\/questions\/(\d{1,15})\/answer$/.exec(path);
    if (m && post) {
      const id = Number(m[1]);
      const body = await this.json(request);
      return this.broker.transaction(ctx => this.broker.operate(ctx, admin, "answer_question",
        { question_id: id, body: body.body }, "operator"),
        "answer_question", "operator");
    }
    if (path === "/api/events" && get) return this.events(params);
    // File leases (ts/leases.ts): the active ones, oldest ticket first.
    if (path === "/api/ci" && get) return this.broker.ciRuns();
    if (path === "/api/leases" && get) return { leases: await activeLeases(this.sql) };
    if (path === "/api/conversations" && get) return this.conversations();
    if (path === "/api/messages" && get) return this.messages(params);
    if (path === "/api/messages" && post) {
      const body = await this.json(request);
      const peer = this.actor(body.peer);
      const text = requiredText(body, "body", MESSAGE_MAX);
      return this.broker.operatorMessage(peer, text, body.ticket_id);
    }
    m = /^\/api\/workers\/([^/]+)\/stop$/.exec(path);
    if (m && post) {
      const worker = this.actor(segment(m[1]));
      if (!this.broker.auth.isWorker(worker)) throw new RequestError(400, "Unknown worker ID");
      const body = await this.json(request);
      if (typeof body.ticket_id !== "string" || !ticketId.test(body.ticket_id)) {
        throw new RequestError(400, "Expected a short ASCII ticket ID");
      }
      return this.broker.stop(worker, body.ticket_id);
    }
    // Model config: read for everyone; set only here, by the operator (the coordinator cannot).
    if (path === "/api/model-config" && get) return this.broker.modelConfigs();
    // Model tiers (ts/ticket-model.ts): the operator's tier mapping, {mapping: {claude: {S: {model, effort}, ...}, codex}}.
    if (path === "/api/model-tiers" && get) return this.broker.modelTiers();
    if (path === "/api/model-tiers" && method === "PUT") return this.broker.setModelTiers(await this.json(request));
    m = /^\/api\/workers\/([^/]+)\/model-config$/.exec(path);
    if (m && method === "PUT") return this.broker.setModelConfig(this.actor(segment(m[1])), await this.json(request), "operator");
    // Token usage (ts/tokens.ts): statistics, and the operator's list prices (no audit row: amendment 1).
    if (path === "/api/tokens" && get) {
      const coordinator = this.broker.auth.defaultCoordinator;
      return tokenStats(this.sql, parseStatsQuery(params), { actor: id => id === coordinator ? this.label : id });
    }
    if (path === "/api/token-prices" && get) return this.broker.tokenPrices();
    if (path === "/api/token-prices" && method === "PUT") return this.broker.setTokenPrices(await this.json(request));
    if (path === "/api/sessions" && get) return this.broker.sessions();
    if (path === "/api/accounts" && get) return this.accounts();
    if (path === "/api/usage/history" && get) return this.usageHistory(params);
    // No body; rate limited overall; waits up to 5 s for the workers' reports, holding no lock.
    if (path === "/api/usage/refresh" && post) return this.broker.refreshUsage();
    m = /^\/api\/actors\/([^/]+)\/reset-session$/.exec(path);
    if (m && post) return this.broker.resetSession(this.actor(segment(m[1])));
    if (path === "/api/chat-settings" || path === "/api/chats" || path.startsWith("/api/chats/")) {
      return this.chatRoute(method, path, params, request, admin);
    }
    if (path === "/api/notifications" || path.startsWith("/api/notifications/")) {
      return this.notifications(method, path, params, request);
    }
    throw new RequestError(404, "Unknown endpoint");
  }

  /** The web chat (ts/chats.ts): every chat belongs to the signed-in admin; switched off, only its settings exist. */
  private async chatRoute(method: string, path: string, params: URLSearchParams, request: Request, admin: string): Promise<unknown> {
    const chats = this.chats;
    if (!chats) throw new RequestError(404, "Unknown endpoint");
    const get = method === "GET", post = method === "POST";
    if (path === "/api/chat-settings") {
      if (get) return chats.settings();
      if (method === "PUT") return chats.setSettings(await this.json(request), admin);
      throw new RequestError(404, "Unknown endpoint");
    }
    if (path === "/api/chats" && get) {
      return chats.list(admin, { q: params.get("q"), limit: intParam(params, "limit", 50, 200)!, before: params.get("before") });
    }
    if (path === "/api/chats" && post) return chats.create(admin, await this.json(request));
    if (path === "/api/chats/workers" && get) return chats.workers();
    const m = /^\/api\/chats\/([^/]+)(?:\/(messages|stop|retry|edit))?$/.exec(path);
    const chat = m && segment(m[1]), action = m?.[2];
    if (chat && !action) {
      if (get) return chats.read(admin, chat, { before: intParam(params, "before", null, 2 ** 31 - 1), limit: intParam(params, "limit", 100, 200)! });
      if (method === "PATCH") return chats.update(admin, chat, await this.json(request));
      if (method === "DELETE") return chats.remove(admin, chat);
    }
    if (chat && post) {
      if (action === "messages") return chats.post(admin, chat, await this.json(request));
      if (action === "stop") return chats.stopAnswer(admin, chat, await this.json(request));
      if (action === "retry") return chats.retry(admin, chat);
      if (action === "edit") return chats.edit(admin, chat, await this.json(request));
    }
    throw new RequestError(404, "Unknown endpoint");
  }

  /** Telegram notifications (spec: docs/superpowers/specs/2026-12-04-telegram-notifications-design.md). */
  private async notifications(method: string, path: string, params: URLSearchParams, request: Request): Promise<unknown> {
    const tg = this.telegram;
    if (!tg) throw new RequestError(404, "Unknown endpoint");
    const sub = path.slice("/api/notifications".length);
    if (sub === "" && method === "GET") return tg.view();
    if (sub === "/token" && method === "PUT") return tg.setToken((await this.json(request)).token);
    if (sub === "/token" && method === "DELETE") return tg.deleteToken();
    if (sub === "/pairing" && method === "POST") return tg.createPairing();
    if (sub === "/settings" && method === "PUT") return tg.putSettings((await this.json(request)).settings);
    if (sub === "/test" && method === "POST") {
      // The body is optional: {severity} (default info).
      const text = await request.text();
      let body: unknown = {};
      if (text.trim()) { try { body = JSON.parse(text); } catch { throw new RequestError(400, "Invalid JSON"); } }
      if (!isObject(body)) throw new RequestError(400, "Expected a JSON object");
      return tg.test(body.severity);
    }
    if (sub === "/log" && method === "GET") return tg.deliveryLog(limitOf(params));
    const m = /^\/recipients\/([^/]+)$/.exec(sub);
    if (m && (method === "DELETE" || method === "PUT")) {
      if (!/^\d{1,15}$/.test(m[1])) throw new RequestError(400, "Invalid recipient ID");
      if (method === "PUT") return tg.setRecipient(Number(m[1]), await this.json(request));
      return tg.removeRecipient(Number(m[1]));
    }
    throw new RequestError(404, "Unknown endpoint");
  }

  private actor(value: unknown): string {
    if (typeof value !== "string" || !actorId.test(value) || !this.broker.auth.actors.has(value)) {
      throw new RequestError(404, "Unknown actor");
    }
    return value;
  }

  // ---------- read endpoints ----------

  private async overview() {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const [counts] = await this.sql`SELECT
        count(*) FILTER (WHERE status='queued') AS queued,
        count(*) FILTER (WHERE status='running') AS running,
        count(*) FILTER (WHERE status='done' AND finished_at >= ${today}) AS done_today,
        count(*) FILTER (WHERE status='failed' AND finished_at >= ${today}) AS failed_today,
        count(*) FILTER (WHERE status='cancelled' AND finished_at >= ${today}) AS cancelled_today,
        count(*) FILTER (WHERE status IN ('done','failed') AND NOT acknowledged) AS awaiting_ack
      FROM tickets`;
    // ask_master: the questions still waiting for an answer (the dashboard's Overview badge).
    const [{ n: openQuestions }] = await this.sql`SELECT count(*)::int AS n FROM ticket_questions WHERE status='open'`;
    const workers = await this.broker.workerList();
    const online = new Set(workers.filter(w => w.online).map(w => w.id));
    const candidates = await this.sql`SELECT id, worker, status, result, claimed_at, finished_at FROM tickets
      WHERE (status IN ('done','failed') AND NOT acknowledged)
         OR (status='running' AND claimed_at <= ${new Date(Date.now() - LONG_RUNNING_MS)})
         OR status='queued'
      ORDER BY seq LIMIT 1000`;
    const attention: { ticket_id: string; worker: string; reason: string; detail: string }[] = [];
    for (const row of candidates) {
      const base = { ticket_id: row.id as string, worker: row.worker as string };
      if (row.status === "failed") {
        attention.push({ ...base, reason: "failed", detail: [...String(row.result ?? "")].slice(0, 200).join("") });
      } else if (row.status === "done") {
        attention.push({ ...base, reason: "awaiting_ack", detail: "Done; result not acknowledged" });
      } else if (row.status === "running") {
        const minutes = Math.floor((Date.now() - (row.claimed_at as Date).getTime()) / 60000);
        attention.push({ ...base, reason: "long_running", detail: `Running for ${minutes} min` });
      } else if (!online.has(row.worker)) {
        attention.push({ ...base, reason: "worker_offline", detail: `Queued for ${row.worker}, which is offline` });
      }
    }
    const throughput = await this.sql`SELECT h AS hour,
        count(t.id) FILTER (WHERE t.status='done') AS done,
        count(t.id) FILTER (WHERE t.status='failed') AS failed
      -- 12 hourly buckets ending with the current, partial hour, so recent work shows at once.
      FROM generate_series(date_trunc('hour', now()) - interval '11 hours', date_trunc('hour', now()),
                           interval '1 hour') AS h
      LEFT JOIN tickets t ON t.finished_at >= h AND t.finished_at < h + interval '1 hour'
      GROUP BY h ORDER BY h`;
    // Each worker's active file leases and queued tickets, as list_workers shows them.
    const leases = await leasesHeld(this.sql);
    const depths = await queueDepths(this.sql);
    return {
      counts: Object.fromEntries(Object.entries(counts).map(([k, v]) => [k, Number(v)])),
      workers: workers.map(worker => ({ ...worker, leases: leases.get(worker.id) ?? [], queue_depth: depths.get(worker.id) ?? 0 })),
      attention: attention.slice(0, 100),
      throughput: throughput.map((r: any) => ({ hour: (r.hour as Date).toISOString(), done: Number(r.done), failed: Number(r.failed) })),
      open_questions: Number(openQuestions),
      // The write queue's full stats (signed in): depth, totals, the running job, per-label times.
      write_queue: this.broker.queue.stats(),
    };
  }

  private async tickets(params: URLSearchParams, creator?: string) {
    const limit = limitOf(params);
    const q = query();
    if (creator !== undefined) q.where.push(`creator=${q.p(creator)}`);
    const status = params.get("status");
    if (status) {
      if (status === "awaiting_ack") q.where.push("status IN ('done','failed') AND NOT acknowledged");
      else if (["queued", "blocked", "running", "done", "failed", "cancelled"].includes(status)) q.where.push(`status=${q.p(status)}`);
      else throw new RequestError(400, "Invalid status");
    }
    const worker = params.get("worker");
    if (worker) q.where.push(`worker=${q.p(worker)}`);
    const text = params.get("q");
    if (text) {
      if (text.length > 200) throw new RequestError(400, "Search text is too long");
      const pattern = "%" + text.replace(/[\\%_]/g, ch => "\\" + ch) + "%";
      q.where.push(`(id ILIKE ${q.p(pattern)} OR body ILIKE ${q.p(pattern)})`);
    }
    // Goal 28: a goal's tickets, by stored goal or the ID's derived 'gNN' prefix (goalOf).
    const goal = params.get("goal");
    if (goal) {
      if (!GOAL_ID.test(goal)) throw new RequestError(400, "Invalid goal");
      q.where.push(`${creator === undefined ? GOAL_SQL : "goal"}=${q.p(goal)}`);
    }
    const before = intParam(params, "before_seq", null);
    if (before !== null) q.where.push(`seq < ${q.p(before)}`);
    const rows = await this.sql.unsafe(
      `SELECT ${TICKET_COLUMNS},${DEPENDS_ON_COLUMN} FROM tickets ${whereSql(q)} ORDER BY seq DESC LIMIT ${q.p(limit + 1)}`, q.params);
    // Goal 20: a ticket with dependencies carries depends_on (each one's ID and status).
    const listed = await withTokens<Ticket>(this.sql, rows.slice(0, limit).map((row: any) => withDependsOn(ticketRow(row), row.depends_on)));
    // Goal 28: eta for queued, blocked and running tickets (null otherwise), as of now (server ms).
    const { now, etas } = await this.estimates(listed);
    const tickets = listed.map((ticket, i) => ({ ...ticket, eta: etas[i] }));
    return { tickets, next_before_seq: rows.length > limit ? tickets[tickets.length - 1].seq : null, now };
  }

  /** Goal 28: the ETA is advisory: when its statistics cannot be read, the tickets go out with eta null. */
  private estimates(tickets: Ticket[]) {
    return this.eta.estimates(tickets).catch(error => {
      console.error(`eta: ${String(error)}`);
      return { now: Date.now(), etas: tickets.map(() => null) };
    });
  }

  private goals(creator?: string) {
    return this.eta.goals(creator).catch(error => {
      console.error(`eta goals: ${String(error)}`);
      return { now: Date.now(), goals: [] };
    });
  }

  private async ticket(id: string, creator?: string) {
    if (!ticketId.test(id)) {
      if (creator !== undefined) throw new RequestError(404, "Ticket not found");
      throw new RequestError(400, "Expected a short ASCII ticket ID");
    }
    const q = query();
    q.where.push(`id=${q.p(id)}`);
    if (creator !== undefined) q.where.push(`creator=${q.p(creator)}`);
    const [row] = await this.sql.unsafe(`SELECT ${TICKET_COLUMNS},${DEPENDS_ON_COLUMN} FROM tickets ${whereSql(q)}`, q.params);
    if (!row) throw new RequestError(404, "Ticket not found");
    const events = await this.sql`SELECT * FROM events WHERE ticket_id=${id} ORDER BY id LIMIT 2000`;
    const messages = await this.sql`SELECT * FROM messages WHERE ticket_id=${id} ORDER BY id LIMIT 2000`;
    const [ticket] = await withTokens(this.sql, [withDependsOn(ticketRow(row), row.depends_on)]);
    const { now, etas: [eta] } = await this.estimates([ticket]);
    return { ticket: { ...ticket, eta, lease: await leaseOf(this.sql, id) }, events: events.map(eventRow), messages: messages.map(messageRow), now };
  }

  /**
   * ask_master questions, oldest first: ?ticket=<id> (all of a ticket's, at most QUESTIONS_PER_TICKET),
   * optionally with &status=open|answered|closed; or ?status=open alone (every open question, at most
   * one per ticket: the ticket list's chips). Bodies and answers are worker and operator text: the UI
   * renders them as text. late: answered after the worker's wait_until.
   */
  private async questions(params: URLSearchParams) {
    const q = query();
    const ticket = params.get("ticket") || null;
    if (ticket !== null) {
      if (!ticketId.test(ticket)) throw new RequestError(400, "Expected a short ASCII ticket ID");
      q.where.push(`ticket_id=${q.p(ticket)}`);
    }
    const status = params.get("status") || null;
    if (status !== null) {
      if (!["open", "answered", "closed"].includes(status)) throw new RequestError(400, "Invalid status");
      q.where.push(`status=${q.p(status)}`);
    }
    if (ticket === null && status !== "open") throw new RequestError(400, "Expected ticket, or status=open");
    const rows = await this.sql.unsafe(`SELECT *, answered_at > wait_until AS late FROM ticket_questions ${whereSql(q)}
      ORDER BY id LIMIT 1000`, q.params);
    return { questions: rows.map((row: any) => {
      const { notified_at: _notified, ...question } = questionRow(row);
      return { ...question, late: row.late === true };
    }) };
  }

  private async events(params: URLSearchParams) {
    const limit = limitOf(params);
    const q = query();
    for (const name of ["kind", "ticket_id", "actor"]) {
      const value = params.get(name);
      if (value) q.where.push(`${name}=${q.p(value)}`);
    }
    const before = intParam(params, "before_id", null);
    if (before !== null) q.where.push(`id < ${q.p(before)}`);
    const rows = await this.sql.unsafe(`SELECT * FROM events ${whereSql(q)} ORDER BY id DESC LIMIT ${q.p(limit + 1)}`, q.params);
    const events = rows.slice(0, limit).map(eventRow);
    return { events, next_before_id: rows.length > limit ? events[events.length - 1].id : null };
  }

  private async conversations() {
    const actors = await this.broker.workerList([this.broker.auth.defaultCoordinator, ...this.broker.workers]);
    const result = [];
    for (const { id: peer, online, client, last_seen, account, usage } of actors) {
      const [last] = await this.sql`SELECT * FROM messages WHERE peer=${peer} ORDER BY id DESC LIMIT 1`;
      result.push({ peer, online, client, last_seen, account, usage, last: last ? messageRow(last) : null });
    }
    return result;
  }

  /**
   * One row per distinct account (from the pins and the usage reports), with the actors using it
   * and its freshest usage. An actor with no known account gets its own row when it reported
   * usage (nothing says it shares an account), and none otherwise.
   */
  private async accounts() {
    const now = Date.now();
    const actors = [this.broker.auth.defaultCoordinator, ...this.broker.workers];
    const pins = new Map<string, string | null>((await this.sql`SELECT actor, account FROM actor_sessions`)
      .map((r: any) => [r.actor, r.account ?? null]));
    const reports = new Map<string, any>((await this.sql`SELECT * FROM actor_usage`).map((r: any) => [r.actor, r]));
    const rows = new Map<string, { account: string | null; actors: string[]; latest: any | null }>();
    for (const actor of actors) {
      const report = reports.get(actor);
      // The current pin's account wins; a report keeps its own account when nothing is pinned.
      const account = pins.has(actor) ? pins.get(actor)! : report?.account ?? null;
      if (account === null && !report) continue;
      const key = account === null ? `\u0000${actor}` : account;
      const row = rows.get(key) ?? { account, actors: [] as string[], latest: null };
      row.actors.push(actor);
      if (report && (!row.latest || (report.observed_at as Date) > (row.latest.observed_at as Date))) row.latest = report;
      rows.set(key, row);
    }
    return [...rows.values()]
      .sort((a, b) => (a.account === null ? 1 : 0) - (b.account === null ? 1 : 0)
        || (a.account ?? a.actors[0]).localeCompare(b.account ?? b.actors[0]))
      .map(row => ({ account: row.account, actors: row.actors,
        usage: row.latest ? usageRow(row.latest) : null, observed_at: row.latest ? iso(row.latest.observed_at) : null,
        // Judged from the freshest report only: an account has no connection of its own.
        ...availability({ online: true, pinned: true, usage: row.latest ? usageRow(row.latest) : null }, now) }));
  }

  /**
   * Usage samples for charts, oldest first: account= (exact; empty means all), since= (ISO,
   * inclusive) and limit= (default 500, at most 5000). When more remain, next_since is the last
   * sample's time; the next page starts there, so de-duplicate by id.
   */
  private async usageHistory(params: URLSearchParams) {
    const limit = intParam(params, "limit", 500, 5000)!;
    const q = query();
    const account = params.get("account");
    if (account) q.where.push(`account=${q.p(account)}`);
    const since = params.get("since");
    if (since) {
      const ms = Date.parse(since);
      if (since.length > 40 || Number.isNaN(ms)) throw new RequestError(400, "Invalid since");
      q.where.push(`observed_at >= ${q.p(new Date(ms))}`);
    }
    const rows = await this.sql.unsafe(`SELECT * FROM usage_samples ${whereSql(q)} ORDER BY observed_at, id LIMIT ${q.p(limit + 1)}`, q.params);
    const samples = rows.slice(0, limit).map((r: any) => ({ id: Number(r.id), actor: r.actor, account: r.account ?? null,
      observed_at: iso(r.observed_at), data: r.data }));
    return { samples, next_since: rows.length > limit ? samples[samples.length - 1].observed_at : null };
  }

  private async messages(params: URLSearchParams) {
    const peer = this.actor(params.get("peer"));
    const limit = limitOf(params);
    const before = intParam(params, "before_id", null);
    const rows = before === null
      ? await this.sql`SELECT * FROM messages WHERE peer=${peer} ORDER BY id DESC LIMIT ${limit + 1}`
      : await this.sql`SELECT * FROM messages WHERE peer=${peer} AND id < ${before} ORDER BY id DESC LIMIT ${limit + 1}`;
    const page = rows.slice(0, limit).map(messageRow);
    const next = rows.length > limit ? page[page.length - 1].id : null;
    return { messages: page.reverse(), next_before_id: next };
  }

  // ---------- Server-Sent Events ----------

  /**
   * The stream ends when the session is signed out, expires or loses its admin's key (checked on every
   * ping), and is dropped when the consumer leaves too many chunks unread.
   */
  private stream(request: Request, server: Server<unknown>, viewer: StreamViewer): Response {
    const pool = "creator" in viewer ? viewer.creator : "";
    const open = this.streams.get(pool) ?? 0;
    if (open >= (pool ? MAX_APP_STREAMS : MAX_STREAMS)) throw new RequestError(429, "Too many open streams");
    server.timeout(request, 0);
    const encoder = new TextEncoder();
    let cleanup = (_slow = false) => {};
    const body = new ReadableStream<Uint8Array>({
      start: controller => {
        this.streams.set(pool, (this.streams.get(pool) ?? 0) + 1);
        const write = (text: string) => {
          try {
            controller.enqueue(encoder.encode(text));
            if (controller.desiredSize !== null && controller.desiredSize <= 0) cleanup(true);
          } catch { cleanup(); }
        };
        const unsubscribe = this.broker.subscribe((kind, data, creator) => {
          if (kind === "chat") {
            // Only for the pages of the chat's admin. A page that reads slowly misses running text (it
            // sees the gap and fetches the chat) long before its stream, tickets included, is dropped.
            if (!("actor" in viewer) || creator !== viewer.actor) return;
            const { type } = data as { type: string };
            if ((type === "delta" || type === "agents") && (controller.desiredSize ?? 0) < this.backlog / 2) return;
          } else if ("creator" in viewer && creator !== viewer.creator) return;
          write(`event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`);
        });
        const sessionDigest = "sessionDigest" in viewer ? viewer.sessionDigest : undefined;
        const ping = setInterval(() => {
          if (sessionDigest === undefined) { write(": ping\n\n"); return; }
          this.liveSession(sessionDigest).then(live => { if (live) write(": ping\n\n"); else cleanup(); },
            () => cleanup());
        }, this.pingMs);
        let done = false;
        let owned: Set<() => void> | undefined;
        if (sessionDigest !== undefined) {
          owned = this.streamsBySession.get(sessionDigest) ?? new Set();
          this.streamsBySession.set(sessionDigest, owned);
        }
        const abort = () => cleanup();
        cleanup = (slow = false) => {
          if (done) return;
          done = true;
          const left = (this.streams.get(pool) ?? 1) - 1;
          if (left > 0) this.streams.set(pool, left); else this.streams.delete(pool);
          clearInterval(ping);
          unsubscribe();
          if (sessionDigest !== undefined && owned) {
            owned.delete(cleanup);
            if (!owned.size) this.streamsBySession.delete(sessionDigest);
          }
          request.signal.removeEventListener("abort", abort);
          // A slow consumer loses its unread backlog; a finished session gets what was queued.
          try { if (slow) controller.error(new Error("SSE consumer too slow")); else controller.close(); }
          catch { /* already closed */ }
        };
        owned?.add(cleanup);
        if (request.signal.aborted) cleanup();
        else {
          request.signal.addEventListener("abort", abort, { once: true });
          write(": connected\n\n");
        }
      },
      cancel: () => cleanup(),
    }, new CountQueuingStrategy({ highWaterMark: this.backlog }));
    return new Response(body, { headers: {
      "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no",
    } });
  }

  // ---------- static UI ----------

  private async static(request: Request, relative: string): Promise<Response> {
    const notFound = () => new Response("Not found", { status: 404, headers: { "content-type": "text/plain", "content-security-policy": STATIC_CSP } });
    if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
    if (!this.root) return notFound();
    let name: string;
    try { name = decodeURIComponent(relative); } catch { return notFound(); }
    if (name === "" || name.endsWith("/")) name += "index.html";
    const parts = name.split("/");
    // No traversal, hidden files or the development mock server.
    if (name.includes("\\") || name.includes("\0") || parts.some(p => p === "" || p === ".." || p.startsWith("."))
        || parts[0] === "dev") return notFound();
    const full = join(this.root, ...parts);
    let real: string;
    try { real = realpathSync(full); } catch { return notFound(); }
    if (!real.startsWith(this.root + sep) || !statSync(real).isFile()) return notFound();
    const file = Bun.file(real);
    return new Response(request.method === "HEAD" ? null : file, { headers: {
      "content-type": file.type, "content-security-policy": STATIC_CSP, "x-content-type-options": "nosniff",
      "x-frame-options": "DENY", "referrer-policy": "no-referrer", "cache-control": "no-cache",
    } });
  }
}
