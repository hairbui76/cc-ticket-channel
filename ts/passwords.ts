// Passwords on identities (migration 21): admins and coordinators may hold one (an argon2id hash),
// workers never. A password session or OAuth grant stores the identity's password marker in its
// key_digest; Auth keeps each identity's current marker (applyIdentities), so a password change,
// reset or revoke ends exactly those sessions and grants.
import { type Auth, RequestError, actorId, passwordMarker } from "./auth";
import type { Db, Sql } from "./db";
import { IDENTITY_LOCK, type Role } from "./identities";

export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 256;
/** storePassword's 409 when the password verified at the start of a change is no longer the stored one. */
export const PASSWORD_CHANGED_MEANWHILE = "Your password was changed meanwhile; sign in again";

/**
 * A password: a string of 12 to 256 characters (code points, counted after NFC), any characters,
 * not trimmed. Returns it in NFC.
 */
export function validatePassword(pw: unknown): string {
  if (typeof pw !== "string") throw new RequestError(400, "Password must be 12 to 256 characters");
  const normal = pw.normalize("NFC");
  const length = [...normal].length;
  if (length < PASSWORD_MIN || length > PASSWORD_MAX) throw new RequestError(400, "Password must be 12 to 256 characters");
  return normal;
}

/**
 * Passwords are hashed and verified in NFC, so a passphrase typed composed (one code point per
 * accented letter) matches the same one typed decomposed (letter plus combining marks), as Vietnamese
 * keyboards and platforms differ.
 */
export function hashPassword(pw: string): Promise<string> {
  return Bun.password.hash(pw.normalize("NFC"), { algorithm: "argon2id" });
}

/** Verified when there is no hash, so a refusal takes as long for an unknown ID as for a wrong password. */
let dummyHash: Promise<string> | undefined;
let dummyCount = 0;
const dummy = () => dummyHash ??= hashPassword("dummy password for constant-time refusals");
/** How many verifyPassword calls ran against the dummy hash (tests). */
export const dummyVerifies = () => dummyCount;
/** Build the dummy hash now (serve, at start), so the first refusal costs what later ones do. */
export async function warmDummyHash(): Promise<void> { await dummy(); }

/**
 * True when pw (in NFC) matches hash. With no hash (unknown ID, no password) it still runs one verify against
 * a fixed dummy hash and returns false. A malformed stored hash verifies false.
 */
export async function verifyPassword(pw: string, hash: string | null): Promise<boolean> {
  if (hash === null) {
    dummyCount++;
    try { await Bun.password.verify(pw.normalize("NFC"), await dummy()); } catch { /* the outcome is false either way */ }
    return false;
  }
  try { return await Bun.password.verify(pw.normalize("NFC"), hash); } catch { return false; }
}

/**
 * The password sign-in decision both pages share (the dashboard: role admin; OAuth consent: role
 * coordinator): the live identity of that role whose ID (case-folded) and password these are, with
 * its current marker; else a refusal. One argon2 verify runs on every path (against the dummy hash
 * when there is nothing to verify: a malformed or unknown ID, no password, revoked, another role),
 * so a refusal takes as long for an unknown ID as for a wrong password. The role and the marker are
 * Auth's (the live state); readPasswordHash gives only the hash, the stored ID and the stored
 * marker. A revoke committed but not yet reloaded refuses already (stored.live), and the stored
 * password must be the one Auth's marker names: a reload still on its way refuses, as if the
 * password were wrong. wrong: the password itself did not verify (what the failure limit counts).
 */
export async function verifyRolePassword(sql: Sql, auth: Auth, id: string, password: string, role: "admin" | "coordinator"):
    Promise<{ actor: string; marker: string } | { wrong: boolean }> {
  const stored = actorId.test(id) ? await readPasswordHash(sql, id) : { hash: null, id: undefined, marker: undefined, live: false };
  const actor = stored.id;
  const marker = actor !== undefined && stored.live && auth.roleOf(actor) === role ? auth.passwordMarkerOf(actor) : undefined;
  const ok = await verifyPassword(password, marker === undefined ? null : stored.hash);
  if (!ok) return { wrong: true };
  if (stored.marker !== marker) return { wrong: false };
  return { actor: actor!, marker: marker! };
}

/** passwordMarker(id, changedAt) = digest("pw\n" + id + "\n" + changedAt ISO): see ts/auth.ts. */
export { passwordMarker };

/**
 * The password hash, role and liveness of an identity row (ID case-folded), plus its stored ID and
 * the marker of the password stored now (changedAt: compare with Auth's, which may lag a reload).
 * No row: { hash: null, role: null, live: false } (a file actor without a password has no row).
 */
export async function readPasswordHash(sql: Sql, id: string):
    Promise<{ hash: string | null; role: Role | null; live: boolean; id?: string; marker?: string }> {
  const [row] = await sql`SELECT id, role, password_hash, password_changed_at, revoked_at FROM identities WHERE lower(id) = lower(${id})`;
  if (!row) return { hash: null, role: null, live: false };
  return { hash: row.password_hash ?? null, role: row.role, live: row.revoked_at === null, id: row.id,
    ...(row.password_changed_at ? { marker: passwordMarker(row.id, row.password_changed_at) } : {}) };
}

/**
 * Set (or reset, or change) an identity's password and return its new marker. One transaction under
 * the identity lock: 404 for an unknown or revoked ID, 400 for a worker (file workers included) or an
 * invalid password. The --coordinator file actor gets an identity row with key_digest NULL (its file
 * token keeps loading). The dashboard sessions, OAuth tokens and unused codes bound to the previous
 * marker end; the event is password_changed when the identity sets its own (by === id), else
 * password_set; the commit's NOTIFY makes every broker reload the markers.
 */
export async function setPassword(sql: Sql, auth: Auth, id: string, pw: string, by: string): Promise<{ marker: string }> {
  const hash = await hashPassword(validatePassword(pw));
  return await sql.begin(tx => storePassword(tx, auth, id, hash, by));
}

/**
 * setPassword's transaction, for a caller that holds one (the dashboard's write queue): hash is
 * hashPassword(validatePassword(pw)), computed before. keepSession: the digest of a dashboard
 * session of the identity to keep, re-bound to the new marker (the caller of a password change).
 * expectMarker: the marker of the password the caller verified (a change of one's own password);
 * when the stored password is no longer that one (a reset committed meanwhile), 409 and nothing is
 * written.
 */
export async function storePassword(tx: Db, auth: Auth, id: string, hash: string, by: string,
                                    keepSession?: string, expectMarker?: string): Promise<{ marker: string; id: string }> {
  await tx`SELECT pg_advisory_xact_lock(${IDENTITY_LOCK})`;
  let [row] = await tx`SELECT id, role, revoked_at, password_changed_at FROM identities WHERE lower(id) = lower(${id})`;
  if (!row) {
    const fileActor = auth.fileActorId(id);
    if (fileActor === undefined) throw new RequestError(404, `No identity ${id}`);
    if (fileActor !== auth.defaultCoordinator) throw new RequestError(400, "Workers have no password");
    [row] = await tx`INSERT INTO identities(id, role, created_by) VALUES (${fileActor}, 'coordinator', ${by})
      RETURNING id, role, revoked_at, password_changed_at`;
  }
  if (row.revoked_at !== null) throw new RequestError(404, `No identity ${id}`);
  if (row.role === "worker") throw new RequestError(400, "Workers have no password");
  const target = row.id as string;
  if (expectMarker !== undefined
      && (row.password_changed_at === null || passwordMarker(target, row.password_changed_at) !== expectMarker)) {
    throw new RequestError(409, PASSWORD_CHANGED_MEANWHILE);
  }
  // Millisecond precision (what a JS Date holds, so the marker round-trips), and always later
  // than the previous one so the marker changes even within one millisecond.
  const [{ changed }] = await tx`UPDATE identities SET password_hash = ${hash},
      password_changed_at = GREATEST(date_trunc('milliseconds', now()), password_changed_at + interval '1 millisecond')
    WHERE id = ${target} RETURNING password_changed_at AS changed`;
  const marker = passwordMarker(target, changed);
  if (row.password_changed_at !== null) {
    const previous = passwordMarker(target, row.password_changed_at);
    if (keepSession !== undefined) {
      await tx`UPDATE dashboard_sessions SET key_digest = ${marker}
        WHERE session_digest = ${keepSession} AND actor = ${target} AND key_digest = ${previous}`;
    }
    await tx`DELETE FROM dashboard_sessions WHERE key_digest = ${previous}`;
    await tx`UPDATE oauth_tokens SET revoked = true WHERE key_digest = ${previous}`;
    await tx`DELETE FROM oauth_codes WHERE key_digest = ${previous} AND NOT used`;
  }
  await tx`INSERT INTO events(kind, actor, data) VALUES (${by === target ? "password_changed" : "password_set"}, ${by},
    ${{ id: target, by }})`;
  await tx`NOTIFY identities_changed`;
  return { marker, id: target };
}
