// DB identities (migration 20): actors issued at runtime beside the file tokens, revoked token
// digests, and the tickets.owner backfill. Auth (ts/auth.ts) merges what loadIdentities reads.
import { randomBytes } from "node:crypto";
import { type Auth, RequestError, actorId, digest, passwordMarker, storableText } from "./auth";
import { type Db, iso, type Sql } from "./db";
import { describeError } from "./describe-error";
import { hashPassword, validatePassword } from "./passwords";
import { ACTOR_COLUMNS, EVENT_DATA_KEYS } from "./rename-actor";

export type Role = "admin" | "coordinator" | "worker";
export const ROLES: readonly Role[] = ["admin", "coordinator", "worker"];
/** created_by / revoked_by of the identity CLI commands (they run with the database URL, as no actor). */
export const CLI_ACTOR = "cli";
/**
 * has_password and password_changed_at (migration 21): Auth derives the identity's password marker
 * from them. A row with key_digest NULL and revoked_at NULL is a file actor's password-only row
 * (the --coordinator actor with a password): its token stays the file's.
 */
export type IdentityRow = {
  id: string; role: Role; label: string | null; key_digest: string | null; revoked_at: string | null;
  /** Always set by loadIdentities; absent (a row built by hand) means no password. */
  has_password?: boolean; password_changed_at?: string | null;
  /** Set by loadIdentities: tells a re-issued ID from the deleted identity it had before. */
  created_at?: string | null;
};

/**
 * Where an identity write runs its one transaction: a Sql (sql.begin: the CLI) or a caller's
 * transaction runner (the dashboard's write queue). issue, rotate and revoke take either, so the CLI
 * and the dashboard run the same code.
 */
export type Transact = <T>(work: (tx: Db) => Promise<T>) => Promise<T>;
function transact(db: Sql | Transact): Transact {
  if (typeof (db as Sql).begin !== "function") return db as Transact;
  const sql = db as Sql;
  return <T>(work: (tx: Db) => Promise<T>) => sql.begin(work) as Promise<T>;
}

/** An audit event of an identity write (identity_issued, identity_rotated, identity_revoked, identity_deleted, password_set): never a secret. */
async function audit(tx: Db, kind: string, by: string, data: Record<string, string>) {
  await tx`INSERT INTO events(kind, actor, data) VALUES (${kind}, ${by}, ${{ ...data, by }})`;
}

/**
 * Serializes the identity writes that read before they write (revoke, rotate), so two concurrent
 * revokes cannot both pass the last-admin check. (BROKER_LOCK is 7210364113, migrate's 7210364112.)
 */
export const IDENTITY_LOCK = 7210364114;

/** Every identity row (revoked ones too) and every revoked token digest, from one snapshot. */
export async function loadIdentities(sql: Sql): Promise<{ rows: IdentityRow[]; revoked: Set<string> }> {
  // One REPEATABLE READ snapshot: a rotate committing between the two reads cannot show its new
  // key without its old key's revocation (or the reverse).
  const { rows, revoked } = await sql.begin("isolation level repeatable read read only", async tx => ({
    rows: await tx`SELECT id, role, label, key_digest, revoked_at, password_hash IS NOT NULL AS has_password,
      password_changed_at, created_at FROM identities ORDER BY id`,
    revoked: await tx`SELECT key_digest FROM revoked_keys`,
  }));
  return {
    rows: rows.map((row: IdentityRow) => ({ id: row.id, role: row.role, label: row.label, key_digest: row.key_digest,
      revoked_at: iso(row.revoked_at), has_password: row.has_password, password_changed_at: iso(row.password_changed_at),
      created_at: iso(row.created_at) })),
    revoked: new Set(revoked.map((row: { key_digest: string }) => row.key_digest)),
  };
}

export type LoadedIdentities = Awaited<ReturnType<typeof loadIdentities>>;

/** The reload's first retry delay after a failed read, doubled per failure up to IDENTITY_RETRY_MAX_MS. */
export const IDENTITY_RETRY_MIN_MS = 250;
export const IDENTITY_RETRY_MAX_MS = 30_000;
/** The full reload every running broker does on its own, whether or not a NOTIFY arrived. */
export const IDENTITY_RELOAD_EVERY_MS = 60_000;

/**
 * The broker's identity reloads (serve, ts/broker.ts): one at a time, in request order. A failed
 * read is retried with backoff until it succeeds (or stop), so one failed read never leaves a
 * revoked key loaded until the next change; a request while one is waiting to start shares it.
 * start() adds a full reload every periodicMs, the net under a lost NOTIFY. apply installs what was
 * read (Auth.applyIdentities and the disconnects); an error it throws is logged, not retried.
 */
export class IdentityReloader {
  private chain: Promise<void> = Promise.resolve();
  private queued = false;
  private stopped = false;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private wake?: () => void;
  private periodic?: ReturnType<typeof setInterval>;
  private readonly retryMinMs: number;
  private readonly retryMaxMs: number;
  private readonly periodicMs: number;
  private readonly log: (line: string) => void;

  constructor(private readonly load: () => Promise<LoadedIdentities>, private readonly apply: (loaded: LoadedIdentities) => void,
              options: { retryMinMs?: number; retryMaxMs?: number; periodicMs?: number; log?: (line: string) => void } = {}) {
    this.retryMinMs = options.retryMinMs ?? IDENTITY_RETRY_MIN_MS;
    this.retryMaxMs = options.retryMaxMs ?? IDENTITY_RETRY_MAX_MS;
    this.periodicMs = options.periodicMs ?? IDENTITY_RELOAD_EVERY_MS;
    this.log = options.log ?? (line => console.error(line));
  }

  /** Reload every periodicMs from now on (until stop). */
  start() {
    if (this.stopped || this.periodic) return;
    this.periodic = setInterval(() => this.request(), this.periodicMs);
    this.periodic.unref?.();
  }

  /**
   * Queue a full reload (a NOTIFY, a LISTEN reconnect, the periodic net). Resolves once a reload
   * that reads the identities after this call has been applied (or the reloader stopped), so a
   * caller that just committed an identity change can wait until Auth has it.
   */
  request(): Promise<void> {
    if (this.stopped) return this.chain;
    if (!this.queued) {
      this.queued = true;
      this.chain = this.chain.then(() => this.run());
    }
    return this.chain;
  }

  private async run() {
    this.queued = false;
    let delay = this.retryMinMs;
    while (!this.stopped) {
      let loaded: LoadedIdentities;
      try { loaded = await this.load(); }
      catch (error) {
        this.log(`identities: reload failed; retrying in ${delay} ms (the identities loaded before stay until then): ${describeError(error)}`);
        await new Promise<void>(resolve => { this.wake = resolve; this.retryTimer = setTimeout(resolve, delay); });
        this.wake = undefined;
        delay = Math.min(delay * 2, this.retryMaxMs);
        continue;
      }
      try { this.apply(loaded); }
      catch (error) { this.log(`identities: applying the reload failed: ${describeError(error)}`); }
      return;
    }
  }

  /** No more reloads: the periodic one and a retry waiting end; resolves once the running one is done. */
  async stop() {
    this.stopped = true;
    clearInterval(this.periodic);
    clearTimeout(this.retryTimer);
    this.wake?.();
    await this.chain;
  }
}

/** A display label: 1 to 40 characters on one line (as --coordinator-label). */
function validLabel(label: string): boolean {
  return [...label].length >= 1 && [...label].length <= 40 && storableText(label) && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(label);
}

/**
 * Issue a new identity and return its token once; only the token's digest is stored. 400 for an
 * invalid ID, role or label; 409 when the ID (case-folded) is already a file, ci, app or DB actor,
 * revoked ones included (a revoked ID gets a new token only through rotate). An admin or coordinator
 * may get an initial password (stored as its argon2id hash); a worker with one is 400. Audited as
 * identity_issued {id, role, by}, plus password_set {id, by} with an initial password.
 */
export async function issueIdentity(sql: Sql | Transact, auth: Auth, id: string, role: Role, label: string | null, by: string,
                                    password?: string | null): Promise<string> {
  if (typeof id !== "string" || !actorId.test(id)) throw new RequestError(400, "Invalid actor ID");
  if (!ROLES.includes(role)) throw new RequestError(400, "Invalid role");
  if (label !== null && !validLabel(label)) throw new RequestError(400, "A label is 1 to 40 characters on one line");
  if (password != null && role === "worker") throw new RequestError(400, "Workers have no password");
  if (password != null) password = validatePassword(password);
  if (auth.allIds().has(id.toLowerCase())) throw new RequestError(409, "Actor ID already in use");
  const hash = password == null ? null : await hashPassword(password);
  const token = randomBytes(32).toString("hex");
  try {
    await transact(sql)(async tx => {
      const [taken] = await tx`SELECT 1 FROM identities WHERE lower(id) = lower(${id})`;
      if (taken) throw new RequestError(409, "Actor ID already in use");
      await tx`INSERT INTO identities(id, role, label, key_digest, created_by, password_hash, password_changed_at)
        VALUES (${id}, ${role}, ${label}, ${digest(token)}, ${by}, ${hash},
          CASE WHEN ${hash}::text IS NULL THEN NULL ELSE date_trunc('milliseconds', now()) END)`;
      await audit(tx, "identity_issued", by, { id, role });
      if (hash !== null) await audit(tx, "password_set", by, { id });
      await tx`NOTIFY identities_changed`;
    });
  } catch (error) {
    // A concurrent issue of the same ID loses on the unique index.
    if ((error as { errno?: string }).errno === "23505") throw new RequestError(409, "Actor ID already in use");
    throw error;
  }
  return token;
}

/**
 * The --coordinator file actor (prod master) stays as it is in wave 1: the Auth invariant and the
 * CI and no-ticket notes depend on it. To retire it, start the broker with another --coordinator.
 */
function refuseDefaultCoordinator(auth: Auth | undefined, id: string) {
  if (auth && id.toLowerCase() === auth.defaultCoordinator.toLowerCase()) {
    throw new RequestError(409, `${id} is the --coordinator actor: it can be neither revoked nor rotated`);
  }
}

/**
 * Inside a revoke or rotate: take IDENTITY_LOCK and return the target's identity row and the key
 * digests it holds now (its DB key and its file keys). A file-token actor (a worker: the
 * --coordinator one is refused) gets its identity row first, without a key, unless its file key is
 * revoked: then the row was deleted (deleteIdentity) and only the file is left, in this process or on
 * disk, so a revoke or rotate must not bring the ID back. 404 for any other ID.
 */
async function lockTarget(tx: Db, auth: Auth | undefined, id: string, by: string) {
  await tx`SELECT pg_advisory_xact_lock(${IDENTITY_LOCK})`;
  const fileDigests = auth?.fileKeyDigests(id) ?? [];
  const [dead] = fileDigests.length ? await tx`SELECT 1 FROM revoked_keys WHERE key_digest IN ${tx(fileDigests)} LIMIT 1` : [];
  if (fileDigests.length && !dead) {
    await tx`INSERT INTO identities(id, role, created_by) VALUES (${id}, 'worker', ${by}) ON CONFLICT DO NOTHING`;
  }
  const [row] = await tx`SELECT id, role, key_digest, revoked_at FROM identities WHERE id = ${id}`;
  if (!row) throw new RequestError(404, `No issued or file-token actor ${id}`);
  const held: string[] = [...(row.key_digest === null ? [] : [row.key_digest as string]), ...fileDigests];
  return { row: row as { role: Role; revoked_at: Date | null }, held };
}

/**
 * The invalidation revoke and rotate share, in their transaction: the old digests go to
 * revoked_keys (a revoked file token stays ignored after a restart), and the actor's OAuth tokens,
 * unused codes, dashboard sessions and pin end. A rotate keeps what was signed in with the actor's
 * current password: its dashboard sessions and the OAuth tokens and codes bound to its password
 * marker (only the token-based grants end). The commit's NOTIFY makes every broker reload and
 * close the actor's sockets and streams.
 */
async function invalidate(tx: Db, id: string, held: string[], { keepPasswordSessions = false } = {}) {
  for (const key of held) await tx`INSERT INTO revoked_keys(key_digest, actor) VALUES (${key}, ${id}) ON CONFLICT DO NOTHING`;
  const [row] = keepPasswordSessions ? await tx`SELECT password_changed_at FROM identities WHERE id = ${id}` : [];
  const marker: string | null = row?.password_changed_at ? passwordMarker(id, row.password_changed_at) : null;
  await tx`UPDATE oauth_tokens SET revoked = true WHERE actor = ${id} AND key_digest IS DISTINCT FROM ${marker}`;
  await tx`DELETE FROM oauth_codes WHERE actor = ${id} AND NOT used AND key_digest IS DISTINCT FROM ${marker}`;
  if (!keepPasswordSessions) await tx`DELETE FROM dashboard_sessions WHERE actor = ${id}`;
  // Sessions signed in with one of its keys (the sign-in before the dashboard tasks sets no actor).
  for (const key of held) await tx`DELETE FROM dashboard_sessions WHERE key_digest = ${key}`;
  await tx`DELETE FROM actor_sessions WHERE actor = ${id}`;
  await tx`NOTIFY identities_changed`;
}

/**
 * Revoke an issued identity, or a file-token worker (pass auth: its file keys are recorded as
 * revoked, and its identity row keeps the ID taken). One transaction: the row gets revoked_at,
 * revoked_by and key_digest NULL, then the full invalidation. 409 for the --coordinator actor, an
 * identity already revoked, or the last un-revoked admin; 404 for an unknown ID. Audited as
 * identity_revoked {id, by}.
 */
export async function revokeIdentity(sql: Sql | Transact, id: string, by: string, auth?: Auth): Promise<void> {
  refuseDefaultCoordinator(auth, id);
  await transact(sql)(async tx => {
    const { row, held } = await lockTarget(tx, auth, id, by);
    if (row.revoked_at !== null) throw new RequestError(409, `${id} is already revoked`);
    if (row.role === "admin") {
      const [{ n }] = await tx`SELECT count(*)::int AS n FROM identities WHERE role = 'admin' AND revoked_at IS NULL AND id <> ${id}`;
      if (n === 0) throw new RequestError(409, "The last admin cannot be revoked: add another admin first");
    }
    // The password goes too: a rotate that brings the identity back gives it no password until one is set again.
    await tx`UPDATE identities SET revoked_at = now(), revoked_by = ${by}, key_digest = NULL,
      password_hash = NULL, password_changed_at = NULL WHERE id = ${id}`;
    await audit(tx, "identity_revoked", by, { id });
    await invalidate(tx, id, held);
  });
}

/**
 * Give an identity (or a file-token worker) a new token and return it once: the ID, role, label
 * and tickets stay, a revoked identity becomes live again (without a password, and with none of
 * its old sessions or grants), and the old keys get the same
 * invalidation as revoke. 409 for the --coordinator actor; 404 for an unknown ID. Audited as
 * identity_rotated {id, by}.
 */
export async function rotateIdentity(sql: Sql | Transact, auth: Auth, id: string, by: string): Promise<string> {
  refuseDefaultCoordinator(auth, id);
  const token = randomBytes(32).toString("hex");
  await transact(sql)(async tx => {
    const { row, held } = await lockTarget(tx, auth, id, by);
    const revived = row.revoked_at !== null;
    await tx`UPDATE identities SET key_digest = ${digest(token)}, revoked_at = NULL, revoked_by = NULL WHERE id = ${id}`;
    // A revived identity comes back without a password. Revoke clears it already, but a row revoked
    // by an older broker (before migration 21's columns were known to revoke) may still hold one.
    if (revived) await tx`UPDATE identities SET password_hash = NULL, password_changed_at = NULL WHERE id = ${id}`;
    await audit(tx, "identity_rotated", by, { id });
    await invalidate(tx, id, held, { keepPasswordSessions: !revived });
  });
  return token;
}

// ---------- deleting a revoked identity without history (spec addendum 22/12) ----------

/**
 * What deleteIdentity removes with an identity, by the column that names it: its auth, session and
 * model-config rows, then the identity row itself. Every other column of ACTOR_COLUMNS
 * (ts/rename-actor.ts) that names the ID, revoked_keys apart (KEPT), is history and blocks the
 * delete, so a column added there later blocks it too.
 */
export const DELETED_WITH_IDENTITY: readonly { table: string; column: string }[] = [
  { table: "oauth_tokens", column: "actor" },
  { table: "oauth_codes", column: "actor" },
  { table: "dashboard_sessions", column: "actor" },
  { table: "actor_sessions", column: "actor" },
  { table: "released_sessions", column: "actor" },
  { table: "model_config_desired", column: "actor" },
  { table: "model_config_reports", column: "actor" },
  { table: "identities", column: "id" },
];
/**
 * Neither history nor deleted: revoked_keys holds only digests, and a re-issued ID gets a new random
 * token, so it inherits nothing. Without them a token file still loaded by a broker, or restored
 * later, would be accepted again.
 */
const KEPT = "revoked_keys";
const deletedBy = new Map(DELETED_WITH_IDENTITY.map(({ table, column }) => [table, column]));

/**
 * The history checks, one per table, tickets, messages and events first: the columns that name an
 * actor, minus the ones whose rows the delete removes. In a table the delete cleans (identities'
 * created_by and revoked_by, model_config_desired's updated_by) only rows that stay count.
 */
export const DELETE_HISTORY: readonly { table: string; columns: string[] }[] = (() => {
  const byTable = new Map<string, string[]>();
  for (const { table, column } of ACTOR_COLUMNS) {
    if (table === KEPT || deletedBy.get(table) === column) continue;
    byTable.set(table, [...byTable.get(table) ?? [], column]);
  }
  const first = ["tickets", "messages", "events"];
  return [...byTable].sort(([a], [b]) => (first.indexOf(a) + 1 || 99) - (first.indexOf(b) + 1 || 99))
    .map(([table, columns]) => ({ table, columns }));
})();

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
/** A history blocker in plain words, as delete_blocker and the 409 show it. */
function historyWords(table: string, n: number): string {
  switch (table) {
    case "tickets": return `has ${plural(n, "ticket")}`;
    case "messages": return `has ${plural(n, "message")}`;
    case "events": return "has events";
    case "actor_usage": case "usage_samples": case "token_events": return "has usage records";
    case "ticket_leases": return "has file leases";
    case "ticket_questions": return "has worker questions";
    case "identities": return "issued or revoked other identities";
    case "model_config_desired": return "set a worker's model";
    default: return `is named in ${table}`;
  }
}

const quoteName = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** The first history blocker of each ID that has one (ids: revoked DB identities). */
async function historyOf(db: Db, ids: string[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const { table, columns } of DELETE_HISTORY) {
    const pending = ids.filter(id => !found.has(id));
    if (!pending.length) break;
    const params: unknown[] = [pending];
    const terms = columns.map(column => `t.${quoteName(column)} = ids.id`);
    if (table === "events") {
      // The actor IDs in event data, as rename-actor renames them.
      for (const { key, kinds } of EVENT_DATA_KEYS) {
        params.push(key);
        let term = `t.data->>$${params.length} = ids.id`;
        if (kinds) { params.push(kinds); term += ` AND t.kind = ANY($${params.length}::text[])`; }
        terms.push(`(${term})`);
      }
      terms.push(`(jsonb_typeof(t.data->'conflicts') = 'array'
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(t.data->'conflicts') c WHERE c->>'actor' = ids.id))`);
    }
    const cleaned = deletedBy.get(table);
    const rows = await db.unsafe(`SELECT ids.id, count(*)::int AS n FROM ${quoteName(table)} t
      JOIN unnest($1::text[]) AS ids(id) ON (${terms.join(" OR ")})${cleaned ? ` AND t.${quoteName(cleaned)} IS DISTINCT FROM ids.id` : ""}
      GROUP BY ids.id`, params);
    for (const row of rows as { id: string; n: number }[]) found.set(row.id, historyWords(table, row.n));
  }
  return found;
}

export const DELETE_CONFIGURED = "Remove its token file (or OAuth config) and restart the broker";
export const DELETE_LIVE = "Revoke it first";
/** Why an identity cannot be deleted: 404 no such identity, 409 with the reason in plain words. */
export type DeleteBlocker = { status: 404 | 409; reason: string };

/**
 * Whether each ID can be deleted (null) or why not, the first reason only: a file or OAuth-config
 * actor (by Auth.sourceOf, as the list's source), no identity row (404), a live identity, then the
 * history (tickets, messages, events, usage, ... by ACTOR_COLUMNS). deleteIdentity and the list's
 * deletable / delete_blocker both use it.
 */
export async function deleteBlockers(db: Db, auth: Auth, ids: readonly string[]): Promise<Map<string, DeleteBlocker | null>> {
  const result = new Map<string, DeleteBlocker | null>();
  const unique = [...new Set(ids)];
  const rows = unique.length ? await db`SELECT id, revoked_at FROM identities WHERE id IN ${db(unique)}` : [];
  const revoked = new Map(rows.map((row: { id: string; revoked_at: Date | null }) => [row.id, row.revoked_at !== null]));
  const candidates: string[] = [];
  for (const id of unique) {
    if (auth.sourceOf(id)) result.set(id, { status: 409, reason: DELETE_CONFIGURED });
    else if (!revoked.has(id)) result.set(id, { status: 404, reason: `No issued identity ${id}` });
    else if (!revoked.get(id)) result.set(id, { status: 409, reason: DELETE_LIVE });
    else candidates.push(id);
  }
  const history = candidates.length ? await historyOf(db, candidates) : new Map<string, string>();
  for (const id of candidates) {
    const reason = history.get(id);
    result.set(id, reason === undefined ? null : { status: 409, reason });
  }
  return result;
}

/**
 * Delete a revoked DB identity that has no history, which frees its ID (it can be issued again).
 * One transaction under IDENTITY_LOCK: the deleteBlockers check (404 unknown, 409 with the first
 * reason), then its OAuth tokens and codes, dashboard and actor sessions, released sessions,
 * model-config rows and the identity row go; its revoked_keys digests stay (KEPT). Audited as identity_deleted {id, by}; the
 * events admins wrote about it (identity_issued, identity_revoked, ...) stay.
 */
export async function deleteIdentity(sql: Sql | Transact, auth: Auth, id: string, by: string): Promise<void> {
  if (typeof id !== "string" || !actorId.test(id)) throw new RequestError(404, "No issued identity with that ID");
  await transact(sql)(async tx => {
    await tx`SELECT pg_advisory_xact_lock(${IDENTITY_LOCK})`;
    const blocker = (await deleteBlockers(tx, auth, [id])).get(id);
    if (blocker) throw new RequestError(blocker.status, blocker.status === 404 ? blocker.reason : `Cannot delete ${id}: ${blocker.reason}`);
    for (const { table, column } of DELETED_WITH_IDENTITY) {
      await tx.unsafe(`DELETE FROM ${quoteName(table)} WHERE ${quoteName(column)} = $1`, [id]);
    }
    await audit(tx, "identity_deleted", by, { id });
    await tx`NOTIFY identities_changed`;
  });
}

/** One row of GET /api/identities: never a token, digest or hash. */
export type IdentityListing = {
  id: string; role: Role; label: string | null;
  /** file: a token file (its password-only or revoke row too); oauth-config: --oauth-config; db: issued. */
  source: "file" | "db" | "oauth-config";
  state: "live" | "revoked"; revoked_at: string | null;
  has_password: boolean; password_changed_at: string | null;
  online: boolean; last_seen_at: string | null;
  /** queued, running and blocked tickets it owns or works on. */
  open_tickets: number;
  /** Whether delete-identity would delete it now, else the first reason in plain words (deleteBlockers). */
  deletable: boolean; delete_blocker: string | null;
};
export type PresenceOf = (actor: string) => { online: boolean; last_seen: string | null };

/**
 * Every identity for the dashboard's Identities tab: each file and OAuth-config actor and each DB
 * row (revoked ones too), sorted by ID. Role, label, state and password come from the row when
 * there is one (a file actor's password-only or revoke row), else from the configuration; presence
 * is the broker's (online, last seen). A configured actor without a row is live only while it has a
 * live role: a file worker deleted while this broker still has its file loaded is not. The --coordinator actor's label is --coordinator-label.
 */
export async function listIdentities(sql: Sql, auth: Auth,
                                     presence: PresenceOf = () => ({ online: false, last_seen: null })): Promise<IdentityListing[]> {
  const { rows } = await loadIdentities(sql);
  const counts = new Map<string, number>((await sql`SELECT actor, count(DISTINCT id)::int AS n FROM (
      SELECT id, owner AS actor FROM tickets WHERE status IN ('queued','running','blocked')
      UNION ALL SELECT id, worker FROM tickets WHERE status IN ('queued','running','blocked')) open
    WHERE actor IS NOT NULL GROUP BY actor`).map((row: { actor: string; n: number }) => [row.actor, row.n]));
  const byId = new Map(rows.map(row => [row.id, row]));
  const ids = [...new Set([...auth.configuredActors, ...byId.keys()])].sort();
  const blockers = await deleteBlockers(sql, auth, ids);
  return ids.map(id => {
    const row = byId.get(id);
    const { online, last_seen } = presence(id);
    return {
      id,
      role: row?.role ?? (id === auth.defaultCoordinator ? "coordinator" : "worker"),
      label: row?.label ?? (id === auth.defaultCoordinator ? auth.defaultCoordinatorLabel ?? null : null),
      source: auth.sourceOf(id) ?? "db",
      state: (row ? row.revoked_at === null : auth.roleOf(id) !== undefined) ? "live" : "revoked",
      revoked_at: row?.revoked_at ?? null,
      has_password: row?.has_password === true,
      password_changed_at: row?.password_changed_at ?? null,
      online, last_seen_at: last_seen,
      open_tickets: counts.get(id) ?? 0,
      deletable: blockers.get(id) === null,
      delete_blocker: blockers.get(id)?.reason ?? null,
    };
  });
}

/**
 * list-identities: one tab-separated line per actor (ID, role, source, state, label), never a
 * token or digest. Source "file" is a file-token actor, "oauth-config" an --oauth-config one, "db" an issued one.
 */
export function describeIdentities(auth: Auth, rows: IdentityRow[]): string {
  const lines = ["ID\tROLE\tSOURCE\tSTATE\tLABEL"];
  const inDb = new Set(rows.map(row => row.id));
  for (const actor of [...auth.coordinators, ...auth.workers].filter(actor => !inDb.has(actor)).sort()) {
    lines.push([actor, auth.roleOf(actor), auth.sourceOf(actor) ?? "file", "live", auth.labelOf(actor)].join("\t"));
  }
  for (const row of rows) {
    lines.push([row.id, row.role, auth.sourceOf(row.id) ?? "db",
      row.revoked_at === null ? "live" : `revoked ${row.revoked_at}`, row.label ?? ""].join("\t"));
  }
  return lines.join("\n");
}

/**
 * Give every coordinator ticket (creator IS NULL) without an owner to `owner`, the --coordinator
 * ID. Idempotent; serve runs it after migrate() on every start. Returns the rows changed.
 */
export async function backfillOwner(sql: Sql, owner: string): Promise<number> {
  const result = await sql`UPDATE tickets SET owner = ${owner} WHERE owner IS NULL AND creator IS NULL`;
  return result.count;
}
