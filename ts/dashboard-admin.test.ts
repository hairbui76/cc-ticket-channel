// The dashboard signed in by an admin, acting as admin (Task 7 of the multi-coordinator plan): only
// an admin identity signs in, with its ID and password; the session is bound to that admin's
// password marker (a password change or a revoke ends it and its open streams, a token rotation
// does not); the dashboard's writes act as the admin, so they reach every owner's ticket (a revoked
// coordinator's, an app's) and the admin's force passes any lease.
// Real broker subprocess on a throwaway database (TEST_DATABASE_URL).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digest, passwordMarker, provision } from "./auth";
import { connect, type Sql } from "./db";
import { brokerEnv, createTestDatabase, dropTestDatabase, root, startBroker, waitFor } from "./testing";

const dir = mkdtempSync(join(tmpdir(), "ticket-dashboard-admin-"));
const keys = join(dir, "keys");
const urlFile = join(dir, "database-url");
let url = "";
let sql: Sql;
let broker: Awaited<ReturnType<typeof startBroker>> | undefined;
let base = "";
let adminToken = "";
const ADMIN_PW = "admin one password";
let cookie = "";
const tokens: Record<string, string> = {};
const sessions: Record<string, string> = {};

const fileToken = (actor: string) => readFileSync(join(keys, `${actor}.token`), "utf8").trim();
function cli(...args: string[]): string {
  // A password is read from stdin (--stdin): the argument after "--stdin=" (not passed on).
  const stdin = args.find(arg => arg.startsWith("--stdin="))?.slice("--stdin=".length);
  args = args.map(arg => arg.startsWith("--stdin=") ? "--stdin" : arg);
  const result = Bun.spawnSync(["bun", "ts/broker.ts", ...args, "--keys", keys, "--database-url-file", urlFile],
    { cwd: root, env: brokerEnv(), stdin: stdin === undefined ? "ignore" : Buffer.from(stdin + "\n"), stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`${args.join(" ")} failed: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

const signIn = (body: unknown) => fetch(base + "/api/session", { method: "POST", body: JSON.stringify(body),
  headers: { "content-type": "application/json", "x-ticket-dashboard": "1" } });
const cookieOf = (response: Response) => response.headers.get("set-cookie")!.split(";")[0];
const dashboardGet = (path: string, as = cookie) => fetch(base + path, { headers: { cookie: as } });
const dashboardPost = (path: string, body: unknown = {}, as = cookie) => fetch(base + path, { method: "POST",
  body: JSON.stringify(body), headers: { cookie: as, "content-type": "application/json", "x-ticket-dashboard": "1" } });

const toolAs = (actor: string, op: string, args: unknown) => fetch(`${base}/v1/tools/${op}`, {
  method: "POST", body: JSON.stringify(args),
  headers: { authorization: "Bearer " + tokens[actor], "x-ticket-session": sessions[actor] ??= crypto.randomUUID(),
    "content-type": "application/json" },
});
// The workers never connect here: force makes them assignable while offline.
async function assignAs(actor: string, args: Record<string, unknown>) {
  const response = await toolAs(actor, "assign_task", { force: true, ...args });
  expect([response.status, await response.clone().text()]).toEqual([200, expect.anything()]);
  return response.json();
}
async function claimAndFinish(worker: string, id: string) {
  expect((await (await toolAs(worker, "claim_task", { id })).json()).claimed_now).toBe(true);
  expect((await toolAs(worker, "finish_task", { id, status: "done", result: "r" })).status).toBe(200);
}

/** Open the dashboard's SSE stream; resolves once connected. ended() is true once the server ended it. */
async function openStream(as: string) {
  const response = await fetch(base + "/api/stream", { headers: { cookie: as } });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  let ended = false;
  const first = await reader.read();
  expect(new TextDecoder().decode(first.value)).toContain(": connected");
  (async () => { try { while (!(await reader.read()).done); } catch { /* errored counts as ended */ } ended = true; })();
  return { ended: () => ended, cancel: () => reader.cancel().catch(() => {}) };
}

beforeAll(async () => {
  provision(keys, ["B", "C"], false);
  for (const actor of ["A", "B", "C"]) tokens[actor] = fileToken(actor);
  url = await createTestDatabase("dashboard_admin");
  sql = connect(url, 2);
  writeFileSync(urlFile, url + "\n", { mode: 0o600 });
  // add-admin migrates the database; the broker loads the admin when it starts.
  adminToken = cli("add-admin", "admin1", "--password", "--stdin=" + ADMIN_PW);
  broker = await startBroker(keys, url, dir);
  base = broker.base;
  for (const id of ["c2", "c3", "c4"]) tokens[id] = cli("add-coordinator", id);
  // The reloads run in order, so once c4 is loaded every identity issued before it is too.
  await waitFor(async () => (await fetch(base + "/v1/me", { headers: { authorization: "Bearer " + tokens.c4 } })).status === 200,
    "the broker to load c2, c3 and c4");
});
afterAll(async () => {
  await broker?.stop();
  await sql?.close();
  if (url) await dropTestDatabase(url);
  rmSync(dir, { recursive: true, force: true });
});

test("only an admin's ID and password sign in; the master, a coordinator, a worker and every token are refused", async () => {
  for (const id of ["A", "c2", "B", "nobody"]) {
    const refused = await signIn({ id, password: ADMIN_PW });
    expect([refused.status, (await refused.json()).error]).toEqual([401, "ID or password not accepted"]);
  }
  for (const token of [fileToken("A"), tokens.c2, fileToken("B"), adminToken]) {
    expect((await signIn({ token })).status).toBe(400);
  }
  const response = await signIn({ id: "admin1", password: ADMIN_PW });
  expect(response.status).toBe(200);
  // The Coordinator card still means the default coordinator; admin names who signed in.
  expect(await response.json()).toEqual({ actor: "A", label: "A", admin: "admin1" });
  cookie = cookieOf(response);
  expect(await (await dashboardGet("/api/me")).json()).toEqual({ actor: "A", label: "A", admin: "admin1" });
  // The public info names the coordinator only.
  expect(await (await fetch(base + "/api/info")).json()).toMatchObject({ coordinator: { actor: "A", label: "A" } });
  const [row] = await sql`SELECT actor, role, key_digest FROM dashboard_sessions WHERE session_digest=${digest(cookie.split("=")[1])}`;
  const [admin] = await sql`SELECT password_changed_at FROM identities WHERE id='admin1'`;
  expect(row).toEqual({ actor: "admin1", role: "admin", key_digest: passwordMarker("admin1", admin.password_changed_at) });
});

test("admin acts on any owner's ticket, including a revoked coordinator's", async () => {
  await assignAs("c4", { id: "c-9", worker: "B", body: "x" });
  await claimAndFinish("B", "c-9");
  cli("revoke", "c4");
  expect((await dashboardPost("/api/tickets/c-9/ack")).status).toBe(200);
  const [row] = await sql`SELECT acknowledged, owner FROM tickets WHERE id='c-9'`;
  expect(row).toEqual({ acknowledged: true, owner: "c4" });
  // Its other tickets too: cancel one that is still queued.
  await sql`INSERT INTO tickets(id, worker, body, owner) VALUES ('c-10', 'B', 'x', 'c4')`;
  expect((await dashboardPost("/api/tickets/c-10/cancel", { reason: "owner gone" })).status).toBe(200);
  expect((await sql`SELECT status FROM tickets WHERE id='c-10'`)[0].status).toBe("cancelled");
});

test("an app's tickets (no owner) can be reassigned, cancelled and messaged from the dashboard again", async () => {
  await sql`INSERT INTO tickets(id, worker, body, creator) VALUES ('app-1', 'B', 'x', 'studio'), ('app-2', 'B', 'y', 'studio')`;
  const moved = await dashboardPost("/api/tickets/app-1/reassign", { worker: "C", force: true });
  expect([moved.status, (await moved.json()).worker]).toEqual([200, "C"]);
  expect((await dashboardPost("/api/tickets/app-1/cancel", { reason: "not needed" })).status).toBe(200);
  expect((await sql`SELECT status, owner FROM tickets WHERE id='app-1'`)[0]).toEqual({ status: "cancelled", owner: null });
  expect((await dashboardPost("/api/messages", { peer: "B", body: "about app-2", ticket_id: "app-2" })).status).toBe(200);
});

test("POST /api/tickets assigns for a chosen owner (default: the --coordinator one)", async () => {
  expect((await dashboardPost("/api/tickets", { id: "d-1", worker: "B", body: "x", owner: "c3", force: true })).status).toBe(200);
  expect((await sql`SELECT owner FROM tickets WHERE id='d-1'`)[0].owner).toBe("c3");
  expect((await dashboardPost("/api/tickets", { id: "d-2", worker: "B", body: "x", force: true })).status).toBe(200);
  expect((await sql`SELECT owner FROM tickets WHERE id='d-2'`)[0].owner).toBe("A");
  for (const owner of ["B", "admin1", "c4", "nobody"]) {
    const refused = await dashboardPost("/api/tickets", { id: "d-3", worker: "B", body: "x", owner, force: true });
    expect([owner, refused.status, (await refused.json()).error]).toEqual([owner, 400, "owner must be a coordinator ID"]);
  }
  // The audit stays "operator".
  expect((await sql`SELECT actor FROM events WHERE kind='assigned' AND ticket_id='d-1'`)[0].actor).toBe("operator");
});

test("an admin retry of an existing ticket keeps its stored owner; naming another owner is a 409", async () => {
  await assignAs("c2", { id: "c-r1", worker: "B", body: "x" });
  const retry = await dashboardPost("/api/tickets", { id: "c-r1", worker: "B", body: "x", force: true });
  expect([retry.status, (await retry.json()).id]).toEqual([200, "c-r1"]);
  expect((await sql`SELECT owner FROM tickets WHERE id='c-r1'`)[0].owner).toBe("c2");
  expect((await dashboardPost("/api/tickets", { id: "c-r1", worker: "B", body: "x", owner: "c2", force: true })).status).toBe(200);
  const other = await dashboardPost("/api/tickets", { id: "c-r1", worker: "B", body: "x", owner: "c3", force: true });
  expect([other.status, (await other.json()).error]).toEqual([409, "ID already belongs to a different assignment"]);
  expect((await sql`SELECT owner FROM tickets WHERE id='c-r1'`)[0].owner).toBe("c2");
});

test("the admin's force passes another owner's lease; without force it is a 409 that names the holder's ticket", async () => {
  await assignAs("c2", { id: "c-l1", worker: "B", body: "x", paths: ["lib/**"], repo: "o/one" });
  // C online, so only the lease refuses the unforced assignment.
  const ws = new WebSocket(base.replace("http", "ws") + "/v1/events", { headers: { authorization: "Bearer " + tokens.C,
    "x-ticket-session": sessions.C ??= crypto.randomUUID(), "x-ticket-client": "claude-worker" } } as any);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  await waitFor(async () => (await (await dashboardGet("/api/overview")).json()).workers.find((w: any) => w.id === "C")?.online,
    "C to be online");
  const refused = await dashboardPost("/api/tickets", { id: "d-l1", worker: "C", body: "x", paths: ["lib/a.ts"] });
  expect(refused.status).toBe(409);
  // The admin sees every owner's leases, unredacted.
  expect((await refused.json()).conflicts).toEqual([expect.objectContaining({ ticket: "c-l1", actor: "B" })]);
  const forced = await dashboardPost("/api/tickets", { id: "d-l1", worker: "C", body: "x", paths: ["lib/a.ts"], force: true });
  expect(forced.status).toBe(200);
  const [audit] = await sql`SELECT actor, data FROM events WHERE kind='lease_forced' AND ticket_id='d-l1'`;
  expect([audit.actor, audit.data.conflicts.map((c: any) => c.ticket)]).toEqual(["operator", ["c-l1"]]);
  // Reassigning over it is forced the same way (a ticket of c3, on its overlapping paths).
  expect((await dashboardPost("/api/tickets", { id: "c-l2", worker: "C", body: "x", paths: ["lib/b.ts"], owner: "c3", force: true }))
    .status).toBe(200);
  expect((await dashboardPost("/api/tickets/c-l2/reassign", { worker: "B", force: true })).status).toBe(200);
  const [moved] = await sql`SELECT data FROM events WHERE kind='lease_forced' AND ticket_id='c-l2' ORDER BY id DESC LIMIT 1`;
  expect(moved.data.conflicts.map((c: any) => c.ticket)).toEqual(["c-l1"]);
  ws.close();
});

test("an admin session resets a DB coordinator's pin (the runbook's workaround: no dashboard card in wave 1)", async () => {
  // c3 is pinned to its first session; a second one is refused with the 409 that points at the dashboard.
  const first = crypto.randomUUID();
  sessions.c3 = first;
  expect((await toolAs("c3", "list_tasks", {})).status).toBe(200);
  sessions.c3 = crypto.randomUUID();
  const pinned = await toolAs("c3", "list_tasks", {});
  expect([pinned.status, (await pinned.json()).error]).toEqual([409, "c3 is pinned to another session; reset it from the dashboard"]);
  // Without the dashboard header the POST is refused; without a session it needs sign-in.
  const bare = await fetch(base + "/api/actors/c3/reset-session", { method: "POST", headers: { cookie } });
  expect(bare.status).toBe(403);
  expect((await fetch(base + "/api/actors/c3/reset-session", { method: "POST", headers: { "x-ticket-dashboard": "1" } })).status)
    .toBe(401);
  const reset = await dashboardPost("/api/actors/c3/reset-session");
  expect([reset.status, await reset.json()]).toEqual([200, { ok: true, actor: "c3", failed_tickets: [] }]);
  expect((await sql`SELECT count(*)::int n FROM actor_sessions WHERE actor='c3'`)[0].n).toBe(0);
  // The new session pins now.
  expect((await toolAs("c3", "list_tasks", {})).status).toBe(200);
  expect((await sql`SELECT session_id FROM actor_sessions WHERE actor='c3'`)[0].session_id).toBe(sessions.c3);
});

test("a worker revoked mid-ticket: Reset refuses it; after rotate, Reset fails its running ticket (the runbook's recovery)", async () => {
  await assignAs("A", { id: "w-stuck", worker: "C", body: "x" });
  expect((await (await toolAs("C", "claim_task", { id: "w-stuck" })).json()).claimed_now).toBe(true);
  cli("revoke", "C");
  await waitFor(async () => (await fetch(base + "/v1/me", { headers: { authorization: "Bearer " + tokens.C } })).status === 401,
    "the broker to drop C");
  // Revoked: the ticket stays running; reset (and Stop) refuse a non-live actor; cancel takes queued tickets only.
  expect((await dashboardPost("/api/actors/C/reset-session")).status).toBe(404);
  expect((await dashboardPost("/api/workers/C/stop", { ticket_id: "w-stuck" })).status).toBe(404);
  expect((await dashboardPost("/api/tickets/w-stuck/cancel", { reason: "stuck" })).status).toBe(409);
  expect((await sql`SELECT status FROM tickets WHERE id='w-stuck'`)[0].status).toBe("running");
  // rotate makes C live again; its reset reports the running ticket failed.
  tokens.C = cli("rotate", "C");
  await waitFor(async () => (await fetch(base + "/v1/me", { headers: { authorization: "Bearer " + tokens.C } })).status === 200,
    "the broker to load C's rotated key");
  const reset = await dashboardPost("/api/actors/C/reset-session");
  expect([reset.status, (await reset.json()).failed_tickets]).toEqual([200, ["w-stuck"]]);
  expect((await sql`SELECT status FROM tickets WHERE id='w-stuck'`)[0].status).toBe("failed");
  cli("revoke", "C");
});

test("a session row is live only while bound to its admin's current password marker", async () => {
  const stale = "s".repeat(43);
  await sql`INSERT INTO dashboard_sessions(session_digest, key_digest, expires_at, actor, role)
    VALUES (${digest(stale)}, ${digest("an old admin token")}, now() + interval '1 hour', 'admin1', 'admin')`;
  expect((await dashboardGet("/api/overview", `tc_session=${stale}`)).status).toBe(401);
  // Its admin key is no password marker either.
  const keyBound = "t".repeat(43);
  await sql`INSERT INTO dashboard_sessions(session_digest, key_digest, expires_at, actor, role)
    VALUES (${digest(keyBound)}, ${digest(adminToken)}, now() + interval '1 hour', 'admin1', 'admin')`;
  expect((await dashboardGet("/api/overview", `tc_session=${keyBound}`)).status).toBe(401);
  // A coordinator's session (sign-in for coordinators arrives in wave 2) is not live either.
  const coordinator = "k".repeat(43);
  await sql`INSERT INTO dashboard_sessions(session_digest, key_digest, expires_at, actor, role)
    VALUES (${digest(coordinator)}, ${digest(tokens.c2)}, now() + interval '1 hour', 'c2', 'coordinator')`;
  expect((await dashboardGet("/api/overview", `tc_session=${coordinator}`)).status).toBe(401);
  expect((await dashboardGet("/api/overview")).status).toBe(200);
});

test("a rotated admin keeps its password session; a password change or a revoke ends it and its open streams", async () => {
  cli("add-admin", "admin2");
  const stream = await openStream(cookie);
  adminToken = cli("rotate", "admin1");
  // The rotation is loaded once a later change is (the reloads run in order).
  const later = cli("add-coordinator", "c5");
  await waitFor(async () => (await fetch(base + "/v1/me", { headers: { authorization: "Bearer " + later } })).status === 200,
    "the broker to load c5");
  expect((await dashboardGet("/api/overview")).status).toBe(200);
  expect(stream.ended()).toBe(false);
  // A password set from the CLI (another process): the session ends, and its open stream at once
  // (the reload's password hook; its next ping is 25 s away).
  cli("set-password", "admin1", "--stdin=admin one password 2");
  await waitFor(async () => (await dashboardGet("/api/overview")).status === 401, "the old password's session to end");
  await waitFor(() => stream.ended(), "the old password's stream to end");
  expect((await signIn({ id: "admin1", password: ADMIN_PW })).status).toBe(401);
  const again = await signIn({ id: "admin1", password: "admin one password 2" });
  expect(again.status).toBe(200);
  cookie = cookieOf(again);
  expect((await dashboardGet("/api/overview")).status).toBe(200);
  // Revoke (admin2 is still there): the session and its stream end the same way.
  const second = await openStream(cookie);
  cli("revoke", "admin1");
  expect((await dashboardGet("/api/overview")).status).toBe(401);
  await waitFor(() => second.ended(), "the revoked admin's stream to end");
  expect((await signIn({ id: "admin1", password: "admin one password 2" })).status).toBe(401);
});
