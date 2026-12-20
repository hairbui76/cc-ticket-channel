// Identities (migration 20): the owner backfill, issuing a DB identity and the roles Auth derives
// from file tokens plus DB rows (TEST_DATABASE_URL, see ts/testing.ts).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth, digest, provision } from "./auth";
import { connect, migrate, type Sql } from "./db";
import { backfillOwner, issueIdentity, loadIdentities } from "./identities";
import { createTestDatabase, dropTestDatabase, waitFor } from "./testing";

const dir = mkdtempSync(join(tmpdir(), "ticket-identities-"));
const keys = join(dir, "keys");
let url: string;
let sql: Sql;
let auth: Auth;
const fileToken = (actor: string) => readFileSync(join(keys, `${actor}.token`), "utf8").trim();

beforeAll(async () => {
  provision(keys, ["B", "C"], false);
  url = await createTestDatabase("identities");
  sql = connect(url, 2);
  await migrate(sql);
  auth = new Auth(keys);
});
afterAll(async () => {
  await sql?.close();
  if (url) await dropTestDatabase(url);
  rmSync(dir, { recursive: true, force: true });
});

test("migration 20 backfills owner for coordinator tickets only", async () => {
  await sql`INSERT INTO tickets(id,worker,body) VALUES ('t-coord','B','x')`;
  await sql`INSERT INTO tickets(id,worker,body,creator) VALUES ('t-app','B','y','studio')`;
  expect(await backfillOwner(sql, "A")).toBe(1);
  const rows = await sql`SELECT id, owner FROM tickets ORDER BY seq`;
  expect(rows.map((r: { id: string; owner: string | null }) => [r.id, r.owner])).toEqual([["t-coord", "A"], ["t-app", null]]);
  expect(await backfillOwner(sql, "A")).toBe(0); // idempotent
});

test("migration 20 adds the identity tables, lease repo and dashboard session actor, and empties dashboard sessions", async () => {
  const columns = new Set((await sql`SELECT table_name || '.' || column_name AS c FROM information_schema.columns
    WHERE table_schema = current_schema()`).map((r: { c: string }) => r.c));
  for (const column of ["identities.id", "identities.role", "identities.label", "identities.key_digest", "identities.created_at",
    "identities.created_by", "identities.revoked_at", "identities.revoked_by", "revoked_keys.key_digest", "revoked_keys.actor",
    "revoked_keys.revoked_at", "tickets.owner", "ticket_leases.repo", "dashboard_sessions.actor", "dashboard_sessions.role"]) {
    expect(columns.has(column)).toBe(true);
  }
  await expect(sql`INSERT INTO identities(id,role,created_by) VALUES ('x1','root','t')`).rejects.toThrow();
  await sql`INSERT INTO identities(id,role,created_by) VALUES ('Case1','worker','t')`;
  await expect(sql`INSERT INTO identities(id,role,created_by) VALUES ('case1','worker','t')`).rejects.toThrow();
  await sql`DELETE FROM identities WHERE id='Case1'`;
  const [index] = await sql`SELECT indexdef FROM pg_indexes WHERE indexname = 'tickets_owner_pending'`;
  expect(index.indexdef).toContain("(owner)");
});

test("issueIdentity stores only the digest and refuses a case-folded clash", async () => {
  const token = await issueIdentity(sql, auth, "Phuong", "coordinator", "Phương", "admin1");
  expect(token).toMatch(/^[a-f0-9]{64}$/);
  const [row] = await sql`SELECT key_digest, role, label, created_by FROM identities WHERE id='Phuong'`;
  expect(row.key_digest).toBe(digest(token));
  expect(row).toMatchObject({ role: "coordinator", label: "Phương", created_by: "admin1" });
  await expect(issueIdentity(sql, auth, "phuong", "coordinator", null, "admin1")).rejects.toMatchObject({ status: 409 });
  await expect(issueIdentity(sql, auth, "b", "coordinator", null, "admin1")).rejects.toMatchObject({ status: 409 }); // file worker B
  await expect(issueIdentity(sql, auth, "-bad id", "coordinator", null, "admin1")).rejects.toMatchObject({ status: 400 });
  await sql`DELETE FROM identities WHERE id='Phuong'`;
});

test("issueIdentity notifies identities_changed", async () => {
  const listener = connect(url, 1);
  const seen: string[] = [];
  try {
    // Bun's SQL has listen() at runtime, but its type declarations lack it.
    const listen = (listener as unknown as { listen(channel: string, onNotify: (payload: string) => void): Promise<unknown> }).listen;
    await listen.call(listener, "identities_changed", payload => { seen.push(payload); });
    await issueIdentity(sql, auth, "notified", "worker", null, "admin1");
    await waitFor(() => seen.length > 0, "the identities_changed notification");
  } finally {
    await listener.close();
    await sql`DELETE FROM identities WHERE id='notified'`;
  }
});

test("Auth.applyIdentities: roles, admin keys outside keys, revoked file key ignored", async () => {
  const adminToken = await issueIdentity(sql, auth, "admin1", "admin", null, "bootstrap");
  const phuongToken = await issueIdentity(sql, auth, "phuong", "coordinator", "Phương", "admin1");
  const fileTokenOfB = fileToken("B");
  await sql`INSERT INTO revoked_keys(key_digest, actor) VALUES (${digest(fileTokenOfB)}, 'B')`;
  const { rows, revoked } = await loadIdentities(sql);
  expect(rows.map(r => [r.id, r.role, r.revoked_at])).toEqual([["admin1", "admin", null], ["phuong", "coordinator", null]]);
  const { dropped } = auth.applyIdentities(rows, revoked);
  expect(auth.roleOf("A")).toBe("coordinator");
  expect(auth.roleOf("C")).toBe("worker");
  expect(auth.roleOf("phuong")).toBe("coordinator");
  expect(auth.roleOf("admin1")).toBe("admin");
  expect(auth.roleOf("nobody")).toBeUndefined();
  expect(auth.staticKey(adminToken)).toBeUndefined();
  expect(auth.adminKey(adminToken)?.actor).toBe("admin1");
  expect(auth.adminKey(phuongToken)).toBeUndefined();
  expect(auth.staticKey(phuongToken)?.actor).toBe("phuong");
  expect(auth.staticKey(fileTokenOfB)).toBeUndefined();
  expect(dropped).toEqual(["B"]);
  expect([...auth.coordinators].sort()).toEqual(["A", "phuong"]);
  expect([...auth.workers].sort()).toEqual(["C"]);
  expect(auth.isWorker("phuong")).toBe(false);
  expect(auth.isCoordinator("phuong")).toBe(true);
  expect(auth.isCoordinator("admin1")).toBe(false);
  expect(auth.labelOf("phuong")).toBe("Phương");
  expect(auth.labelOf("C")).toBe("C");
  expect([...auth.allIds()].sort()).toEqual(["a", "admin1", "b", "c", "phuong"]);
  // Reapplying the same rows drops nothing; a rotated key drops its actor.
  expect(auth.applyIdentities(rows, revoked).dropped).toEqual([]);
  const rotated = rows.map(r => r.id === "phuong" ? { ...r, key_digest: digest("rotated-" + phuongToken) } : r);
  expect(auth.applyIdentities(rotated, revoked).dropped).toEqual(["phuong"]);
  expect(auth.staticKey(phuongToken)).toBeUndefined();
});

test("Auth.applyIdentities refuses a live DB identity that clashes with a file actor", () => {
  const fresh = new Auth(keys);
  const clash = [{ id: "c", role: "coordinator" as const, label: null, key_digest: digest("other-token"), revoked_at: null }];
  expect(() => fresh.applyIdentities(clash, new Set())).toThrow();
  // Nothing was applied.
  expect(fresh.roleOf("C")).toBe("worker");
  expect(fresh.staticKey(fileToken("C"))?.actor).toBe("C");
});
