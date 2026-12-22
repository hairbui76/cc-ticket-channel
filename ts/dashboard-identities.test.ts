// The dashboard's Identities API (admin session + X-Ticket-Dashboard: 1): list, create (token once),
// rotate, revoke with the typed ID, and the audit events, through the CLI's functions. Real broker
// subprocess with --coordinator master on a throwaway database (TEST_DATABASE_URL).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth, provision } from "./auth";
import { connect, type Sql } from "./db";
import { listIdentities } from "./identities";
import { createTestDatabase, dropTestDatabase, provisionAdmin, startBroker, TEST_ADMIN_SIGN_IN } from "./testing";

const PW = "master password one";
const PW3 = "phuong password three";

const dir = mkdtempSync(join(tmpdir(), "ticket-dashboard-identities-"));
const keys = join(dir, "keys");
let url = "";
let sql: Sql;
let broker: Awaited<ReturnType<typeof startBroker>> | undefined;
let base = "";
let adminCookie = "";

type Options = { cookie?: string | null; header?: boolean; body?: unknown };
function call(method: string, path: string, { cookie = adminCookie, header = true, body }: Options = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (header) headers["x-ticket-dashboard"] = "1";
  if (cookie) headers.cookie = cookie;
  return fetch(base + path, { method, headers, ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }) });
}
const post = (path: string, body: unknown) => call("POST", path, { body });
const get = (path: string) => call("GET", path);
type Listed = { id: string; role: string; label: string | null; source: string; state: string; revoked_at: string | null;
  has_password: boolean; password_changed_at: string | null; online: boolean; last_seen_at: string | null; open_tickets: number };
const listed = async () => (await (await get("/api/identities")).json()).identities as Listed[];
const one = async (id: string) => (await listed()).find(identity => identity.id === id);
const me = (token: string) => fetch(base + "/v1/me", { headers: { authorization: `Bearer ${token}` } });

const routes: [string, string][] = [
  ["GET", "/api/identities"],
  ["POST", "/api/identities"],
  ["POST", "/api/identities/phuong/rotate"],
  ["POST", "/api/identities/phuong/revoke"],
  ["POST", "/api/identities/phuong/password"],
  ["POST", "/api/actors/phuong/reset-session"],
];

beforeAll(async () => {
  provision(keys, ["B"], false, "master");
  url = await createTestDatabase("dashboard_identities");
  sql = connect(url, 2);
  await provisionAdmin(url);
  broker = await startBroker(keys, url, dir, ["--coordinator", "master"]);
  base = broker.base;
  const response = await fetch(base + "/api/session", { method: "POST", body: JSON.stringify(TEST_ADMIN_SIGN_IN),
    headers: { "content-type": "application/json", "x-ticket-dashboard": "1" } });
  expect(response.status).toBe(200);
  adminCookie = response.headers.get("set-cookie")!.split(";")[0];
});
afterAll(async () => {
  await broker?.stop();
  await sql?.close();
  if (url) await dropTestDatabase(url);
  rmSync(dir, { recursive: true, force: true });
});

test("every identities route needs an admin session and the dashboard header", async () => {
  for (const [m, p] of routes) {
    expect((await call(m, p, { cookie: null })).status).toBe(401);
    expect((await call(m, p, { header: false })).status).toBe(403);
  }
  // A cookie that names no live session is no session.
  expect((await call("GET", "/api/identities", { cookie: "tc_session=" + "x".repeat(43) })).status).toBe(401);
});

test("create shows the token once; list never shows tokens or hashes", async () => {
  const r = await post("/api/identities", { id: "phuong", role: "coordinator", label: "Phương", password: PW3 });
  expect(r.status).toBe(201); expect(r.headers.get("cache-control")).toBe("no-store");
  const body = await r.json();
  const { token } = body; expect(token).toMatch(/^[a-f0-9]{64}$/);
  expect(body).toEqual({ id: "phuong", token });
  expect((await me(token)).status).toBe(200);
  const list = await (await get("/api/identities")).text();
  expect(list).not.toContain(token); expect(list).not.toContain("$argon2");
  expect(JSON.parse(list).identities.find((i: Listed) => i.id === "phuong")).toMatchObject({ role: "coordinator", has_password: true, state: "live" });
  expect(await one("phuong")).toMatchObject({ label: "Phương", source: "db", revoked_at: null, online: false, open_tickets: 0 });
  expect((await one("phuong"))!.password_changed_at).toMatch(/^\d{4}-\d\d-\d\dT/);
});

test("create refuses a taken ID, a bad role or label, and a worker password", async () => {
  expect((await post("/api/identities", { id: "PHUONG", role: "coordinator" })).status).toBe(409);
  expect((await post("/api/identities", { id: "b", role: "worker" })).status).toBe(409); // file worker B
  expect((await post("/api/identities", { id: "x1", role: "root" })).status).toBe(400);
  expect((await post("/api/identities", { id: "x1", role: "coordinator", label: 7 })).status).toBe(400);
  expect((await post("/api/identities", { id: "x1", role: "coordinator", password: "short" })).status).toBe(400);
  expect((await post("/api/identities", { id: "x1", role: "worker", password: PW3 })).status).toBe(400);
  expect((await post("/api/identities", { id: "bad id!", role: "worker" })).status).toBe(400);
  expect((await sql`SELECT count(*)::int AS n FROM identities WHERE lower(id) = 'x1'`)[0].n).toBe(0);
  // A worker without a password, and no label: label null, has_password false.
  const r = await post("/api/identities", { id: "w2", role: "worker" });
  expect(r.status).toBe(201);
  expect(await one("w2")).toMatchObject({ role: "worker", label: null, source: "db", has_password: false, password_changed_at: null });
});

test("open tickets count what an identity owns or works on; online and last seen come from its pin", async () => {
  await sql`INSERT INTO tickets(id, worker, body, owner, status) VALUES
    ('it-1', 'B', 'x', 'phuong', 'queued'), ('it-2', 'B', 'x', 'phuong', 'running'),
    ('it-3', 'B', 'x', 'master', 'blocked'), ('it-4', 'B', 'x', 'phuong', 'done'), ('it-5', 'B', 'x', 'master', 'cancelled')`;
  await sql`INSERT INTO actor_sessions(actor, session_id, kind, last_seen_at) VALUES ('phuong', 'mcp-session-1', 'mcp', now())`;
  const list = await listed();
  const count = (id: string) => list.find(identity => identity.id === id)!.open_tickets;
  expect([count("phuong"), count("B"), count("master"), count("admin")]).toEqual([2, 3, 1, 0]);
  const phuong = list.find(identity => identity.id === "phuong")!;
  expect(phuong.online).toBe(true);
  expect(phuong.last_seen_at).toMatch(/^\d{4}-\d\d-\d\dT/);
  expect(list.find(identity => identity.id === "B")).toMatchObject({ online: false, last_seen_at: null });
  await sql`DELETE FROM tickets WHERE id LIKE 'it-%'`;
});

test("rotate shows a new token once and keeps the password; master and unknown IDs are refused", async () => {
  const before = (await one("phuong"))!;
  const r = await post("/api/identities/phuong/rotate", {});
  expect(r.status).toBe(200); expect(r.headers.get("cache-control")).toBe("no-store");
  const { id, token } = await r.json();
  expect(id).toBe("phuong"); expect(token).toMatch(/^[a-f0-9]{64}$/);
  expect((await me(token)).status).toBe(200);
  const after = (await one("phuong"))!;
  expect(after).toMatchObject({ has_password: true, state: "live", password_changed_at: before.password_changed_at });
  expect(JSON.stringify(await listed())).not.toContain(token);
  expect((await post("/api/identities/master/rotate", {})).status).toBe(409);
  expect((await post("/api/identities/nobody/rotate", {})).status).toBe(404);
});

test("source tells file, db and oauth-config apart; a file actor's password-only row stays source file", async () => {
  expect((await post("/api/identities/master/password", { new: PW })).status).toBe(200);
  const list = await listed();
  expect(list.find(identity => identity.id === "master")).toMatchObject({ role: "coordinator", source: "file", state: "live", has_password: true });
  expect(list.find(identity => identity.id === "B")).toMatchObject({ role: "worker", source: "file", state: "live", has_password: false });
  expect(list.find(identity => identity.id === "admin")).toMatchObject({ role: "admin", source: "db", state: "live", has_password: true });
  expect(list.map(identity => identity.id).filter(id => id === "master")).toHaveLength(1);
  // An OAuth-config actor (no token file), listed in process from the same database.
  const config = join(dir, "oauth.json");
  writeFileSync(config, JSON.stringify({ introspection_url: "https://idp.example/introspect", client_id: "c", client_secret: "s",
    issuer: "https://idp.example", audience: "a", scope: "s", actors: { oa: "client-oa" } }));
  const oauthAuth = new Auth(keys, config, "master");
  const local = await listIdentities(sql, oauthAuth);
  expect(local.find(identity => identity.id === "oa")).toMatchObject({ role: "worker", source: "oauth-config", state: "live",
    has_password: false, online: false, last_seen_at: null, open_tickets: 0 });
  expect(local.find(identity => identity.id === "master")).toMatchObject({ source: "file", has_password: true });
});

test("revoke needs the typed ID; master and the last admin are refused; events are written without secrets", async () => {
  expect((await post("/api/identities/phuong/revoke", { confirm: "x" })).status).toBe(400);
  expect((await post("/api/identities/phuong/revoke", {})).status).toBe(400);
  expect((await post("/api/identities/phuong/revoke", { confirm: "PHUONG" })).status).toBe(400);
  expect((await one("phuong"))!.state).toBe("live");
  expect((await post("/api/identities/phuong/revoke", { confirm: "phuong" })).status).toBe(200);
  expect(await one("phuong")).toMatchObject({ state: "revoked", has_password: false, password_changed_at: null, online: false });
  expect((await one("phuong"))!.revoked_at).toMatch(/^\d{4}-\d\d-\d\dT/);
  expect((await post("/api/identities/phuong/revoke", { confirm: "phuong" })).status).toBe(409);
  expect((await post("/api/identities/master/revoke", { confirm: "master" })).status).toBe(409);
  expect((await post("/api/identities/nobody/revoke", { confirm: "nobody" })).status).toBe(404);
  // The last live admin: "admin" is the only one; a second admin can go, then "admin" cannot.
  const boss = await post("/api/identities", { id: "boss", role: "admin", password: PW3 });
  expect(boss.status).toBe(201);
  expect((await post("/api/identities/boss/revoke", { confirm: "boss" })).status).toBe(200);
  const last = await post("/api/identities/admin/revoke", { confirm: "admin" });
  expect(last.status).toBe(409);
  expect((await last.json()).error).toContain("last admin");
  expect((await get("/api/identities")).status).toBe(200); // still signed in

  const ev = await sql`SELECT kind, data FROM events WHERE kind LIKE 'identity_%' OR kind LIKE 'password_%'`;
  expect(JSON.stringify(ev)).not.toMatch(/[a-f0-9]{64}|\$argon2/);
  for (const secret of [PW, PW3]) expect(JSON.stringify(ev)).not.toContain(secret);
  const rows = await sql`SELECT kind, actor, data FROM events WHERE kind LIKE 'identity_%' OR kind LIKE 'password_%' ORDER BY id`;
  const seen = rows.map((row: { kind: string; actor: string; data: Record<string, unknown> }) => [row.kind, row.actor, row.data]);
  expect(seen).toEqual([
    ["identity_issued", "admin", { id: "phuong", role: "coordinator", by: "admin" }],
    ["password_set", "admin", { id: "phuong", by: "admin" }],
    ["identity_issued", "admin", { id: "w2", role: "worker", by: "admin" }],
    ["identity_rotated", "admin", { id: "phuong", by: "admin" }],
    ["password_set", "admin", { id: "master", by: "admin" }],
    ["identity_revoked", "admin", { id: "phuong", by: "admin" }],
    ["identity_issued", "admin", { id: "boss", role: "admin", by: "admin" }],
    ["password_set", "admin", { id: "boss", by: "admin" }],
    ["identity_revoked", "admin", { id: "boss", by: "admin" }],
  ]);
});
