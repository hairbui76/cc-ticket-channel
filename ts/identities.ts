// DB identities (migration 20): actors issued at runtime beside the file tokens, revoked token
// digests, and the tickets.owner backfill. Auth (ts/auth.ts) merges what loadIdentities reads.
import { randomBytes } from "node:crypto";
import { type Auth, RequestError, actorId, digest, storableText } from "./auth";
import { iso, type Sql } from "./db";

export type Role = "admin" | "coordinator" | "worker";
export const ROLES: readonly Role[] = ["admin", "coordinator", "worker"];
export type IdentityRow = { id: string; role: Role; label: string | null; key_digest: string | null; revoked_at: string | null };

/** Every identity row (revoked ones too) and every revoked token digest. */
export async function loadIdentities(sql: Sql): Promise<{ rows: IdentityRow[]; revoked: Set<string> }> {
  const rows = await sql`SELECT id, role, label, key_digest, revoked_at FROM identities ORDER BY id`;
  const revoked = await sql`SELECT key_digest FROM revoked_keys`;
  return {
    rows: rows.map((row: IdentityRow) => ({ id: row.id, role: row.role, label: row.label, key_digest: row.key_digest,
      revoked_at: iso(row.revoked_at) })),
    revoked: new Set(revoked.map((row: { key_digest: string }) => row.key_digest)),
  };
}

/** A display label: 1 to 40 characters on one line (as --coordinator-label). */
function validLabel(label: string): boolean {
  return [...label].length >= 1 && [...label].length <= 40 && storableText(label) && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(label);
}

/**
 * Issue a new identity and return its token once; only the token's digest is stored. 400 for an
 * invalid ID, role or label; 409 when the ID (case-folded) is already a file, ci, app or DB actor,
 * revoked ones included (a revoked ID gets a new token only through rotate).
 */
export async function issueIdentity(sql: Sql, auth: Auth, id: string, role: Role, label: string | null, by: string): Promise<string> {
  if (typeof id !== "string" || !actorId.test(id)) throw new RequestError(400, "Invalid actor ID");
  if (!ROLES.includes(role)) throw new RequestError(400, "Invalid role");
  if (label !== null && !validLabel(label)) throw new RequestError(400, "A label is 1 to 40 characters on one line");
  if (auth.allIds().has(id.toLowerCase())) throw new RequestError(409, "Actor ID already in use");
  const token = randomBytes(32).toString("hex");
  try {
    await sql.begin(async tx => {
      const [taken] = await tx`SELECT 1 FROM identities WHERE lower(id) = lower(${id})`;
      if (taken) throw new RequestError(409, "Actor ID already in use");
      await tx`INSERT INTO identities(id, role, label, key_digest, created_by) VALUES (${id}, ${role}, ${label}, ${digest(token)}, ${by})`;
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
 * Give every coordinator ticket (creator IS NULL) without an owner to `owner`, the --coordinator
 * ID. Idempotent; serve runs it after migrate() on every start. Returns the rows changed.
 */
export async function backfillOwner(sql: Sql, owner: string): Promise<number> {
  const result = await sql`UPDATE tickets SET owner = ${owner} WHERE owner IS NULL AND creator IS NULL`;
  return result.count;
}
