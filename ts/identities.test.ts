// Identities (migration 20): the owner backfill, issuing a DB identity and the roles Auth derives
// from file tokens plus DB rows (TEST_DATABASE_URL, see ts/testing.ts).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth, type Identity, RequestError, digest, provision } from "./auth";
import { Broker, type Watcher } from "./core";
import { connect, migrate, type Sql } from "./db";
import { CLI_ACTOR, DELETED_WITH_IDENTITY, DELETE_HISTORY, IdentityReloader, backfillOwner, deleteBlockers, deleteIdentity, issueIdentity,
  listIdentities, loadIdentities, revokeIdentity, rotateIdentity } from "./identities";
import { ACTOR_COLUMNS } from "./rename-actor";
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

/** A fresh Auth with the current DB identities applied (as serve's start), and its reload. */
async function liveAuth() {
  const live = new Auth(keys);
  const reload = async () => {
    const { rows, revoked } = await loadIdentities(sql);
    return live.applyIdentities(rows, revoked, { skipClashes: true }).dropped;
  };
  await reload();
  return { live, reload };
}
const bearer = (token: string) => new Headers({ authorization: "Bearer " + token });
/** The status identify answers for a token: 200 when it authenticates, else the RequestError's. */
function identifyStatus(auth: Auth, token: string): number {
  try { auth.identify(bearer(token)); return 200; }
  catch (error) { if (error instanceof RequestError) return error.status; throw error; }
}

test("IdentityReloader: a reload whose first read throws is retried, and the revoked token then gets 401", async () => {
  const { live } = await liveAuth();
  const token = await issueIdentity(sql, live, "retried", "coordinator", null, "test");
  const fresh = await loadIdentities(sql);
  live.applyIdentities(fresh.rows, fresh.revoked, { skipClashes: true });
  expect(identifyStatus(live, token)).toBe(200);
  // revoke commits; the broker's one reload read then fails once (a pool timeout).
  await revokeIdentity(sql, "retried", "test", live);
  let reads = 0;
  const dropped: string[][] = [];
  const logs: string[] = [];
  const reloader = new IdentityReloader(async () => {
    if (++reads === 1) throw new Error("connection pool timeout");
    return loadIdentities(sql);
  }, ({ rows, revoked }) => { dropped.push(live.applyIdentities(rows, revoked, { skipClashes: true }).dropped); },
  { retryMinMs: 5, log: line => logs.push(line) });
  try {
    reloader.request();
    await waitFor(() => dropped.length === 1, "the retried reload to apply");
    expect(reads).toBe(2);
    expect(dropped).toEqual([["retried"]]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("reload failed; retrying in 5 ms");
    expect(identifyStatus(live, token)).toBe(401);
  } finally {
    await reloader.stop();
  }
});

test("IdentityReloader: retries back off, stop ends them, and the periodic reload runs without any request", async () => {
  let failing = 0;
  const failed = new IdentityReloader(async () => { failing++; throw new Error("down"); }, () => {},
    { retryMinMs: 1, retryMaxMs: 4, log: () => {} });
  failed.request();
  await waitFor(() => failing >= 4, "several retries");
  await failed.stop();
  const after = failing;
  failed.request(); // ignored once stopped
  expect(failing).toBe(after);

  let applied = 0;
  const periodic = new IdentityReloader(() => loadIdentities(sql), () => { applied++; }, { periodicMs: 5 });
  periodic.start();
  try { await waitFor(() => applied >= 2, "two periodic reloads"); }
  finally { await periodic.stop(); }
});

test("a pin that straddles a revoke's reload is refused (401) and the pin row it re-inserted is removed", async () => {
  const { live, reload } = await liveAuth();
  const token = await issueIdentity(sql, live, "straddler", "coordinator", null, "test");
  await reload();
  const broker = new Broker(sql, live);
  try {
    // identify passes, with the key digest that authenticated.
    const identity = live.identify(bearer(token)) as Identity;
    expect(identity).toEqual({ actor: "straddler", keyDigest: digest(token) });
    const session = crypto.randomUUID();
    // The revoke commits first; the queued pin then re-inserts the row the revoke deleted.
    await revokeIdentity(sql, "straddler", "test", live);
    await broker.pin("straddler", session, "channel");
    expect((await sql`SELECT count(*)::int n FROM actor_sessions WHERE actor='straddler'`)[0].n).toBe(1);
    // The reload completes before the request goes on: no socket to close yet.
    broker.disconnectActors(await reload());
    expect(await broker.stillAuthorized("straddler", session, identity.keyDigest)).toBe(false);
    expect((await sql`SELECT count(*)::int n FROM actor_sessions WHERE actor='straddler'`)[0].n).toBe(0);
    // A live actor with its own key passes; a key that is not its own does not.
    expect(await broker.stillAuthorized("C", crypto.randomUUID(), digest(fileToken("C")))).toBe(true);
    expect(await broker.stillAuthorized("C", crypto.randomUUID(), digest(token))).toBe(false);
  } finally {
    await broker.settle();
  }
});

test("a socket opened across a revoke is closed at open: never connected, no pin left", async () => {
  const { live, reload } = await liveAuth();
  const token = await issueIdentity(sql, live, "socketeer", "coordinator", null, "test");
  await reload();
  const broker = new Broker(sql, live);
  try {
    const identity = live.identify(bearer(token)) as Identity;
    const session = crypto.randomUUID();
    // The upgrade path in serve: pin, the check after it passes, the watcher slot is held (null) ...
    await broker.pin("socketeer", session, "channel");
    expect(await broker.stillAuthorized("socketeer", session, identity.keyDigest)).toBe(true);
    broker.connected.set("socketeer", null);
    // ... the upgrade is accepted, and before its open the revoke's reload completes (no socket to close).
    await revokeIdentity(sql, "socketeer", "test", live);
    broker.disconnectActors(await reload());
    const ws = {
      data: { ...identity, session, client: "claude-channel", account: null, capabilities: new Set<string>(),
        sent: new Set<number>(), replaying: true, backlog: [] } as Watcher,
      readyState: 1,
      closedWith: undefined as number | undefined,
      send() { return 0; },
      close(code: number) { this.closedWith = code; this.readyState = 3; },
    };
    await broker.opened(ws as any);
    expect(ws.closedWith).toBe(4000);
    expect(broker.connected.has("socketeer")).toBe(false);
    expect((await sql`SELECT count(*)::int n FROM actor_sessions WHERE actor='socketeer'`)[0].n).toBe(0);
    // Its close is no watcher's: no presence write starts.
    await broker.closed(ws as any);
    expect(broker.presencePending("socketeer")).toBe(false);
  } finally {
    await broker.settle();
  }
});

test("issue, rotate and revoke from the CLI are audited with by cli, an initial password as password_set, never a secret", async () => {
  const password = "audited long password";
  const issued = await issueIdentity(sql, auth, "audited", "coordinator", null, CLI_ACTOR, password);
  const plain = await issueIdentity(sql, auth, "audited2", "worker", null, CLI_ACTOR);
  const rotated = await rotateIdentity(sql, auth, "audited", CLI_ACTOR);
  await revokeIdentity(sql, "audited", CLI_ACTOR, auth);
  const rows = await sql`SELECT kind, actor, data FROM events WHERE data->>'id' IN ('audited', 'audited2') ORDER BY id`;
  expect(rows.map((row: { kind: string; actor: string; data: unknown }) => [row.kind, row.actor, row.data])).toEqual([
    ["identity_issued", "cli", { id: "audited", role: "coordinator", by: "cli" }],
    ["password_set", "cli", { id: "audited", by: "cli" }],
    ["identity_issued", "cli", { id: "audited2", role: "worker", by: "cli" }],
    ["identity_rotated", "cli", { id: "audited", by: "cli" }],
    ["identity_revoked", "cli", { id: "audited", by: "cli" }],
  ]);
  for (const secret of [issued, plain, rotated, digest(issued), digest(rotated), password, "$argon2"]) {
    expect(JSON.stringify(rows)).not.toContain(secret);
  }
  await sql`DELETE FROM identities WHERE id IN ('audited', 'audited2')`;
  await sql`DELETE FROM revoked_keys WHERE actor IN ('audited', 'audited2')`;
});

test("delete history: every actor column of rename-actor that the delete neither cleans nor keeps, tickets, messages and events first", () => {
  const history = DELETE_HISTORY.flatMap(({ table, columns }) => columns.map(column => `${table}.${column}`));
  const cleaned = DELETED_WITH_IDENTITY.map(({ table, column }) => `${table}.${column}`);
  // revoked_keys stays (only digests): it neither blocks nor goes.
  expect([...history, ...cleaned, "revoked_keys.actor"].sort()).toEqual(ACTOR_COLUMNS.map(({ table, column }) => `${table}.${column}`).sort());
  expect(history).toContain("tickets.owner");
  expect(history).toContain("token_events.actor");
  expect(history).toContain("identities.created_by");
  expect(DELETE_HISTORY.slice(0, 3).map(({ table }) => table)).toEqual(["tickets", "messages", "events"]);
});

test("deleteBlockers: rows the delete removes are no history, other identities' created_by and a worker's model setter are", async () => {
  await issueIdentity(sql, auth, "z1", "admin", null, CLI_ACTOR);
  const blocker = async (id = "z1") => (await deleteBlockers(sql, auth, [id])).get(id);
  expect(await blocker()).toEqual({ status: 409, reason: "Revoke it first" });
  await revokeIdentity(sql, "z1", CLI_ACTOR, auth);
  expect(await blocker()).toBeNull();
  // Its own row's revoked_by naming it is no history (the row goes).
  await sql`UPDATE identities SET revoked_by = 'z1' WHERE id = 'z1'`;
  expect(await blocker()).toBeNull();
  expect(await blocker("C")).toEqual({ status: 409, reason: "Remove its token file (or OAuth config) and restart the broker" });
  expect(await blocker("no-such")).toEqual({ status: 404, reason: "No issued identity no-such" });
  await sql`INSERT INTO identities(id, role, created_by) VALUES ('z2', 'worker', 'z1')`;
  expect(await blocker()).toEqual({ status: 409, reason: "issued or revoked other identities" });
  await sql`DELETE FROM identities WHERE id = 'z2'`;
  await sql`INSERT INTO model_config_desired(actor, request_id, updated_by) VALUES ('z1', 'r1', 'z1')`;
  expect(await blocker()).toBeNull();
  await sql`INSERT INTO model_config_desired(actor, request_id, updated_by) VALUES ('C', 'r2', 'z1')`;
  expect(await blocker()).toEqual({ status: 409, reason: "set a worker's model" });
  await expect(deleteIdentity(sql, auth, "z1", CLI_ACTOR)).rejects.toThrow("Cannot delete z1: set a worker's model");
  await sql`DELETE FROM model_config_desired WHERE actor = 'C'`;
  await deleteIdentity(sql, auth, "z1", CLI_ACTOR);
  expect((await sql`SELECT count(*)::int AS n FROM identities WHERE id = 'z1'`)[0].n).toBe(0);
  expect((await sql`SELECT count(*)::int AS n FROM model_config_desired WHERE actor = 'z1'`)[0].n).toBe(0);
  await expect(deleteIdentity(sql, auth, "z1", CLI_ACTOR)).rejects.toMatchObject({ status: 404 });
});

test("a deleted file worker's old token stays dead in a broker that missed every reload, and its re-issued ID is no clash", async () => {
  const own = join(dir, "keys-file-worker");
  provision(own, ["F1", "F2"], false);
  const old = readFileSync(join(own, "F1.token"), "utf8").trim();
  const running = new Auth(own); // the broker: it loaded F1's file and reloads only below
  const identityOf = (list: Awaited<ReturnType<typeof listIdentities>>) => list.find(identity => identity.id === "F1");
  expect(identityOf(await listIdentities(sql, running))).toMatchObject({ source: "file", state: "live" });
  await revokeIdentity(sql, "F1", CLI_ACTOR, new Auth(own));
  rmSync(join(own, "F1.token"));
  await deleteIdentity(sql, new Auth(own), "F1", CLI_ACTOR);
  expect((await sql`SELECT count(*)::int AS n FROM revoked_keys WHERE key_digest = ${digest(old)}`)[0].n).toBe(1);

  // Only now does the broker reload: the digest is still revoked, so the loaded file key goes.
  const reload = async () => { const { rows, revoked } = await loadIdentities(sql); return running.applyIdentities(rows, revoked, { skipClashes: true }); };
  expect((await reload()).dropped).toContain("F1");
  expect(running.staticKey(old)).toBeUndefined();
  // The configured but deleted actor is not live, and nothing brings it back.
  expect(identityOf(await listIdentities(sql, running))).toMatchObject({ source: "file", state: "revoked", revoked_at: null, deletable: false,
    delete_blocker: "Remove its token file (or OAuth config) and restart the broker" });
  await expect(rotateIdentity(sql, running, "F1", CLI_ACTOR)).rejects.toMatchObject({ status: 404 });
  await expect(revokeIdentity(sql, "F1", CLI_ACTOR, running)).rejects.toMatchObject({ status: 404 });
  expect((await sql`SELECT count(*)::int AS n FROM identities WHERE id = 'F1'`)[0].n).toBe(0);

  const fresh = await issueIdentity(sql, new Auth(own), "F1", "worker", null, CLI_ACTOR);
  expect((await reload()).skipped).not.toContain("F1");
  expect(running.staticKey(fresh)?.actor).toBe("F1");
  expect(running.staticKey(old)).toBeUndefined();
});

test("applyIdentities reports the identities whose row is gone, or was deleted and issued again between two reloads", () => {
  const fresh = new Auth(keys);
  const row = (id: string, created_at: string) => ({ id, role: "coordinator" as const, label: null, key_digest: digest(id + created_at),
    revoked_at: null, created_at });
  const first = [row("r1", "2026-12-22T00:00:00.000Z"), row("r2", "2026-12-22T00:00:00.000Z"), row("r3", "2026-12-22T00:00:00.000Z")];
  expect(fresh.applyIdentities(first, new Set()).removed).toEqual([]);
  expect(fresh.applyIdentities([first[0], row("r2", "2026-12-22T01:00:00.000Z")], new Set()).removed).toEqual(["r2", "r3"]);
});
