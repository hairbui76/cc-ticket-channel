// File leases (Goal 8): a ticket may declare the repository paths it will edit, as globs. While the
// ticket's lease is active (the ticket is queued or running, or done/failed and not yet acknowledged),
// the broker refuses another actor's assignment whose paths overlap it, unless the assignment goes to
// the lease holder (a follow-up) or is forced. Multi-coordinator: a lease holds in its repository
// (an optional, normalized `repo`; a lease or an assignment without one conflicts with every repo),
// the follow-up exemption and a coordinator's force apply to its own tickets' leases only (the
// admin's force to all), and another owner's lease is shown without its ticket (redactConflicts).
// A lease ends on ack_result ("acked") or with release_lease ("released", for example after a
// merge), or when a queued ticket is cancelled ("cancelled").
//
// Glob syntax (repo-relative, "/"-separated): literal segments, `*` (any run of characters within one
// segment), `?` (one character within a segment) and `**` (a whole segment: any number of segments,
// zero included). The overlap test is conservative: two globs overlap when some path could match
// both, and anything unsure counts as overlap. Matching is case-sensitive, a conscious choice: the
// repositories live on Linux, where README.md and readme.md are different files.
import { RequestError } from "./auth";
import type { Db } from "./db";

export const MAX_PATHS = 50;
export const PATH_MAX = 200;
/** Serializes the lease check and write of concurrent assignments (pg_advisory_xact_lock). */
export const LEASE_LOCK = 7210364115;

const bad = (index: number, why: string) => new RequestError(400, `Invalid paths[${index}]: ${why}`);

/**
 * Normalize one glob: "./" segments collapse, a trailing "/" means "/**", repeated "**" segments
 * collapse into one. Refused: anything but 1..200 printable characters (before and after
 * normalizing), a leading "/", backslashes,
 * ".." or empty segments, "**" mixed with other characters in a segment, and the unsupported glob
 * characters [ ] { } (they would be taken literally and hide an overlap).
 */
export function normalizeGlob(raw: unknown, index = 0): string {
  if (typeof raw !== "string") throw bad(index, "expected a string");
  if ([...raw].length < 1 || [...raw].length > PATH_MAX) throw bad(index, `expected 1..${PATH_MAX} characters`);
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(raw) || /[\uD800-\uDFFF]/.test(raw)) throw bad(index, "expected printable characters");
  if (raw.includes("\\")) throw bad(index, "backslashes are not allowed");
  if (raw.startsWith("/")) throw bad(index, "expected a repo-relative path (no leading /)");
  if (/[[\]{}]/.test(raw)) throw bad(index, "only *, ** and ? are supported");
  const directory = raw.endsWith("/");
  const parts = (directory ? raw.slice(0, -1) : raw).split("/");
  const segments: string[] = [];
  for (const part of parts) {
    if (part === ".") continue;
    if (part === "") throw bad(index, "empty path segment");
    if (part === "..") throw bad(index, '".." is not allowed');
    if (part.includes("**") && part !== "**") throw bad(index, '"**" must be a whole path segment');
    if (part === "**" && segments.at(-1) === "**") continue;
    segments.push(part);
  }
  if (directory && segments.at(-1) !== "**") segments.push("**");
  if (!segments.length) throw bad(index, "empty path");
  // The limit also holds after normalizing (a trailing "/" adds "**"), so a normalized glob is
  // always valid input again: normalizeGlob(normalizeGlob(x)) === normalizeGlob(x).
  const glob = segments.join("/");
  if ([...glob].length > PATH_MAX) throw bad(index, `longer than ${PATH_MAX} characters once normalized`);
  return glob;
}

/** A repo: 1..200 characters of [a-z0-9._/-], "/"-separated non-empty segments. */
const REPO = /^[a-z0-9._-]+(\/[a-z0-9._-]+)*$/;
const invalidRepo = () => new RequestError(400, "Invalid repo");

/**
 * assign_task's optional repo, trusted but normalized: null when absent; a git URL
 * (git@host:o/n.git, ssh://user@host:port/o/n.git, https://host/o/n, <ssh alias>:o/n.git) or o/n
 * becomes o/n, anything else the bare name; trimmed, a trailing "/" and ".git" dropped, lower-cased.
 */
export function normalizeRepo(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw invalidRepo();
  let repo = raw.trim();
  const url = /^[a-z][a-z0-9+.-]*:\/\/[^/]+\/(.*)$/i.exec(repo);
  const scp = url ? null : /^(?:[^\s/@:]+@)?[^\s/@:]+:(.*)$/.exec(repo);
  if (url) repo = url[1];
  else if (scp) repo = scp[1];
  repo = repo.replace(/\/+$/, "").replace(/\.git$/i, "").toLowerCase();
  if (repo.length < 1 || repo.length > 200 || !REPO.test(repo)) throw invalidRepo();
  return repo;
}

/** assign_task's optional paths: 1..50 globs, normalized, duplicates dropped; null when absent. */
export function parsePaths(value: unknown): string[] | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_PATHS) {
    throw new RequestError(400, `paths must be a list of 1..${MAX_PATHS} globs`);
  }
  return [...new Set(value.map((glob, index) => normalizeGlob(glob, index)))];
}

/** Whether two segment patterns (*, ? and literal characters) can match the same segment. */
function segmentsOverlap(p: string, q: string): boolean {
  const memo = new Map<number, boolean>();
  const go = (i: number, j: number): boolean => {
    const key = i * (q.length + 1) + j;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let result: boolean;
    if (i === p.length && j === q.length) result = true;
    else if (p[i] === "*") result = go(i + 1, j) || (j < q.length && go(i, j + 1));
    else if (q[j] === "*") result = go(i, j + 1) || (i < p.length && go(i + 1, j));
    else if (i === p.length || j === q.length) result = false;
    else result = (p[i] === "?" || q[j] === "?" || p[i] === q[j]) && go(i + 1, j + 1);
    memo.set(key, result);
    return result;
  };
  return go(0, 0);
}

/** Whether some path matches both globs (normalized or not). */
export function globsOverlap(a: string, b: string): boolean {
  const x = normalizeGlob(a).split("/"), y = normalizeGlob(b).split("/");
  const memo = new Map<number, boolean>();
  const go = (i: number, j: number): boolean => {
    const key = i * (y.length + 1) + j;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let result: boolean;
    if (i === x.length && j === y.length) result = true;
    else if (x[i] === "**") result = go(i + 1, j) || (j < y.length && go(i, j + 1));
    else if (y[j] === "**") result = go(i, j + 1) || (i < x.length && go(i + 1, j));
    else if (i === x.length || j === y.length) result = false;
    else result = segmentsOverlap(x[i], y[j]) && go(i + 1, j + 1);
    memo.set(key, result);
    return result;
  };
  return go(0, 0);
}

/** The globs of `held` that overlap any glob of `wanted`. */
export function overlappingPaths(wanted: readonly string[], held: readonly string[]): string[] {
  return held.filter(h => wanted.some(w => globsOverlap(w, h)));
}

export type LeaseStatus = "blocked" | "queued" | "running" | "done" | "failed";
/** A conflicting lease: its holder worker, ticket, paths and status, repository and the ticket's owner. */
export type Conflict = { actor: string; ticket: string; paths: string[]; status: LeaseStatus; repo: string | null; owner: string | null };
/** Another owner's conflicting lease as a coordinator sees it: no ticket, the owner's label, the overlapping globs. */
export type RedactedConflict = { actor: string; repo: string | null; paths: string[]; status: LeaseStatus; owner_label: string | null; ticket: null };
export type LeaseView = { active: boolean; paths: string[]; created_at: string; released_at: string | null;
  released_by: string | null; reason: ReleaseReason | null };
export type ReleaseReason = "acked" | "released" | "cancelled";

/** A 409 with the conflicting leases and a suggestion in the JSON body (extra fields beside error). */
export class LeaseConflict extends RequestError {
  readonly extra: { conflicts: (Conflict | RedactedConflict)[]; suggestion: string };
  constructor(conflicts: (Conflict | RedactedConflict)[], suggestion: string) {
    const first = conflicts[0];
    super(409, `paths leased by ${first.actor} (${first.ticket ?? `held by ${("owner_label" in first ? first.owner_label : null) ?? "another coordinator"}`})`);
    this.extra = { conflicts, suggestion };
  }
}

/** The JSON error body of a RequestError: {error} plus a LeaseConflict's extra fields. */
export function errorBody(error: RequestError): Record<string, unknown> {
  const extra = (error as { extra?: unknown }).extra;
  return { error: error.message, ...(extra !== null && typeof extra === "object" ? extra : {}) };
}

const iso = (value: unknown) => value instanceof Date ? value.toISOString() : value == null ? null : new Date(String(value)).toISOString();
const ACTIVE = "l.released_at IS NULL AND NOT t.acknowledged";

/**
 * Active leases (never `ticket`'s own) in the same repository whose paths overlap `paths`: a lease
 * or a `repo` that is null conflicts with every repository. The lease holder `worker` may take them
 * (a follow-up) only when the leased ticket's owner is `owner`, the new ticket's: another owner's
 * lease conflicts whoever holds it. Goal 20: never the ticket's transitive dependencies or
 * dependents either (`related`, see relatedTickets): a dependent runs only after its dependencies,
 * so their overlap is no conflict.
 */
export async function conflictsWith(db: Db, ticket: string, worker: string, paths: readonly string[],
                                    related: readonly string[], repo: string | null, owner: string | null): Promise<Conflict[]> {
  const rows = await db.unsafe(`SELECT l.ticket_id, l.actor, l.paths, l.repo, t.status, t.owner FROM ticket_leases l JOIN tickets t ON t.id = l.ticket_id
    WHERE ${ACTIVE} AND (l.actor <> $1 OR t.owner IS DISTINCT FROM $5::text) AND l.ticket_id <> $2 AND NOT (l.ticket_id = ANY($3::text[]))
      AND (l.repo IS NULL OR $4::text IS NULL OR l.repo = $4::text) ORDER BY t.seq`,
    [worker, ticket, related as string[], repo, owner]);
  const conflicts: Conflict[] = [];
  for (const row of rows as any[]) {
    const overlap = overlappingPaths(paths, row.paths);
    if (overlap.length) conflicts.push({ actor: row.actor, ticket: row.ticket_id, paths: row.paths, status: row.status,
      repo: row.repo ?? null, owner: row.owner ?? null });
  }
  return conflicts;
}

/**
 * A 409's conflicts as the caller may see them: all of them for the admin; for a coordinator
 * (`owner`, the new ticket's owner) its own leases in full and another owner's without the ticket,
 * with that owner's label and only the globs that overlap `wanted`.
 */
export function redactConflicts(conflicts: readonly Conflict[], wanted: readonly string[], owner: string | null, admin: boolean,
                                labelOf: (actor: string) => string): (Conflict | RedactedConflict)[] {
  return conflicts.map(c => admin || c.owner === owner ? c : { actor: c.actor, repo: c.repo, paths: overlappingPaths(wanted, c.paths),
    status: c.status, owner_label: c.owner == null ? null : labelOf(c.owner), ticket: null });
}

/**
 * Create the ticket's lease, or refresh its paths and repo (a retry of the same assignment); a
 * released lease stays released.
 */
export async function writeLease(db: Db, ticket: string, worker: string, paths: readonly string[], repo: string | null) {
  await db`INSERT INTO ticket_leases(ticket_id, actor, paths, repo) VALUES (${ticket}, ${worker}, ${paths as string[]}, ${repo})
    ON CONFLICT (ticket_id) DO UPDATE SET paths = EXCLUDED.paths, repo = EXCLUDED.repo WHERE ticket_leases.released_at IS NULL`;
}

/** End the ticket's lease; true when it was active. */
export async function releaseLease(db: Db, ticket: string, by: string, reason: ReleaseReason): Promise<boolean> {
  const rows = await db`UPDATE ticket_leases SET released_at = now(), released_by = ${by}, release_reason = ${reason}
    WHERE ticket_id = ${ticket} AND released_at IS NULL RETURNING ticket_id`;
  return rows.length > 0;
}

/** The ticket's lease (active or not), or null when the ticket declared no paths. */
export async function leaseOf(db: Db, ticket: string): Promise<LeaseView | null> {
  const [row] = await db`SELECT l.*, t.acknowledged FROM ticket_leases l JOIN tickets t ON t.id = l.ticket_id WHERE l.ticket_id = ${ticket}`;
  if (!row) return null;
  return { active: row.released_at === null && !row.acknowledged, paths: row.paths, created_at: iso(row.created_at)!,
    released_at: iso(row.released_at), released_by: row.released_by ?? null, reason: row.release_reason ?? null };
}

export type ActiveLease = { ticket: string; actor: string; paths: string[]; status: LeaseStatus; created_at: string;
  repo: string | null; owner: string | null };

/** Every active lease, oldest ticket first (GET /api/leases). */
export async function activeLeases(db: Db): Promise<ActiveLease[]> {
  const rows = await db.unsafe(`SELECT l.ticket_id, l.actor, l.paths, l.repo, l.created_at, t.status, t.owner FROM ticket_leases l
    JOIN tickets t ON t.id = l.ticket_id WHERE ${ACTIVE} ORDER BY t.seq`);
  return (rows as any[]).map(row => ({ ticket: row.ticket_id, actor: row.actor, paths: row.paths, status: row.status,
    created_at: iso(row.created_at)!, repo: row.repo ?? null, owner: row.owner ?? null }));
}

export type HeldLease = { ticket: string; repo: string | null; paths: string[]; status: LeaseStatus };
export type RedactedLease = { ticket: null; owner_label: string | null; repo: string | null; paths: string[]; status: LeaseStatus };

/**
 * Each actor's active leases, oldest ticket first (list_workers' leases). With `scope` (a
 * coordinator's ID), another owner's lease shows no ticket, only that owner's label (`labelOf`).
 */
export async function leasesHeld(db: Db, scope: string | null = null,
                                 labelOf: (actor: string) => string = actor => actor): Promise<Map<string, (HeldLease | RedactedLease)[]>> {
  const held = new Map<string, (HeldLease | RedactedLease)[]>();
  for (const lease of await activeLeases(db)) {
    const list = held.get(lease.actor) ?? [];
    list.push(scope === null || lease.owner === scope
      ? { ticket: lease.ticket, repo: lease.repo, paths: lease.paths, status: lease.status }
      : { ticket: null, owner_label: lease.owner === null ? null : labelOf(lease.owner), repo: lease.repo, paths: lease.paths, status: lease.status });
    held.set(lease.actor, list);
  }
  return held;
}

/** Queued (or, Goal 20, blocked) tickets per worker (list_workers' queue_depth and blocked_depth). */
export async function queueDepths(db: Db, status: "queued" | "blocked" = "queued"): Promise<Map<string, number>> {
  const rows = await db`SELECT worker, count(*)::int AS n FROM tickets WHERE status = ${status} GROUP BY worker`;
  return new Map((rows as any[]).map(row => [row.worker as string, row.n as number]));
}

/**
 * Goal 20: the ticket's transitive dependencies and transitive dependents (never the ticket
 * itself), the tickets whose leases it may overlap. Dependencies always exist before their
 * dependents, so the graph has no cycles; UNION still ends on any input.
 */
export async function relatedTickets(db: Db, ticket: string, dependsOn: readonly string[] = []): Promise<string[]> {
  const rows = await db.unsafe(`WITH RECURSIVE up(id) AS (
      SELECT unnest($2::text[]) UNION SELECT depends_on FROM ticket_dependencies WHERE ticket_id = $1
      UNION SELECT d.depends_on FROM ticket_dependencies d JOIN up ON d.ticket_id = up.id),
    down(id) AS (SELECT ticket_id FROM ticket_dependencies WHERE depends_on = $1
      UNION SELECT d.ticket_id FROM ticket_dependencies d JOIN down ON d.depends_on = down.id)
    SELECT id FROM up UNION SELECT id FROM down`, [ticket, dependsOn as string[]]);
  return (rows as any[]).map(row => row.id as string).filter(id => id !== ticket);
}

/**
 * The suggestion of a 409: a follow-up to the single holder when it can take it soon and every
 * conflicting lease is of `owner` (the new ticket's: only then is the holder exempt), else split.
 */
export function suggestion(conflicts: readonly Conflict[], holder: { available: boolean; queued: number } | null,
                           owner: string | null): string {
  const actors = new Set(conflicts.map(c => c.actor));
  if (actors.size === 1 && conflicts.every(c => c.owner === owner) && holder && holder.available && holder.queued <= 1) {
    return `assign to ${conflicts[0].actor} as a follow-up (it has ${holder.queued} waiting)`;
  }
  return "split the ticket by files, or use a wip branch and a merge ticket";
}

