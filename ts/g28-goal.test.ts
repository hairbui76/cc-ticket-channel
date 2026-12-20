// Goal 28 (dash-eta), the data and protocol part: migration 18's tickets.goal and tickets.size,
// assign_task's optional goal and size (stored, returned by get_task, list_tasks and the dashboard's
// /api/tickets[/:id] with goal_derived; refused with 400 when malformed, also by the database;
// part of the idempotent retry match), and rows from before the migration reading NULL. In process
// (Broker and Dashboard) on a throwaway PostgreSQL database.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth, SignInLimiter, provision } from "./auth";
import { Broker } from "./core";
import { Dashboard } from "./dashboard";
import { connect, migrate, migrations, type Sql } from "./db";
import { backfillOwner } from "./identities";
import { addAdmin, createTestDatabase, dropTestDatabase } from "./testing";

const dir = mkdtempSync(join(tmpdir(), "ticket-g28-"));
const keys = join(dir, "keys");
let dbUrl = "";
let sql: Sql;
let broker: Broker;
let dashboard: Dashboard;
let cookie = "";
const fakeServer = { timeout() {} } as any;

async function api(method: string, path: string, body?: unknown) {
  const request = new Request(`http://x${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: { cookie, "content-type": "application/json", "x-ticket-dashboard": "1" } });
  const response = (await dashboard.handle(request, new URL(request.url), fakeServer))!;
  return { status: response.status, body: await response.json() as any };
}
const assign = (args: Record<string, unknown>) =>
  broker.dispatch({ actor: "A" }, "assign_task", { worker: "B", body: "work", force: true, ...args }) as Promise<any>;
const getTask = (id: string) => broker.dispatch({ actor: "A" }, "get_task", { id }) as Promise<any>;
async function refused(call: Promise<unknown>): Promise<{ status: number; message: string }> {
  try { await call; } catch (error: any) { return { status: error.status, message: error.message }; }
  throw new Error("expected a refusal");
}
const pick = (t: any) => ({ goal: t.goal, goal_derived: t.goal_derived, size: t.size });

beforeAll(async () => {
  provision(keys, ["B"], false);
  dbUrl = await createTestDatabase("g28goal");
  sql = connect(dbUrl, 10);
  // Up to migration 17 first, with a ticket written as the previous broker writes it.
  await sql.begin(async tx => {
    await tx`CREATE TABLE schema_migrations (version int PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;
    for (const { version, sql: text } of migrations.filter(m => m.version <= 17)) {
      await tx.unsafe(text);
      await tx`INSERT INTO schema_migrations(version) VALUES (${version})`;
    }
  });
  await sql`INSERT INTO tickets(id,worker,body,tier,status) VALUES ('g7-old','B','old','L','queued'), ('old-plain','B','old',NULL,'queued')`;
  await migrate(sql);
  // As serve does at start: the old coordinator tickets belong to the --coordinator actor.
  await backfillOwner(sql, "A");
  broker = new Broker(sql, new Auth(keys));
  dashboard = new Dashboard(broker, new SignInLimiter(), false);
  // The dashboard signs in with an admin token (an admin identity, as serve loads it).
  const token = addAdmin(broker.auth);
  const request = new Request("http://x/api/session", { method: "POST", body: JSON.stringify({ token }),
    headers: { "content-type": "application/json", "x-ticket-dashboard": "1" } });
  cookie = (await dashboard.handle(request, new URL(request.url), fakeServer))!.headers.get("set-cookie")!.split(";")[0];
});
afterAll(async () => {
  await broker?.settle();
  await sql?.close();
  if (dbUrl) await dropTestDatabase(dbUrl);
  rmSync(dir, { recursive: true, force: true });
});

describe("goal and size (migration 18)", () => {
  test("rows from before the migration read NULL; a gNN- ID derives its goal for display only", async () => {
    expect([...await sql`SELECT id, goal, size FROM tickets WHERE id IN ('g7-old','old-plain') ORDER BY id`])
      .toEqual([{ id: "g7-old", goal: null, size: null }, { id: "old-plain", goal: null, size: null }]);
    expect(pick(await getTask("g7-old"))).toEqual({ goal: "g7", goal_derived: true, size: null });
    expect(pick(await getTask("old-plain"))).toEqual({ goal: null, goal_derived: false, size: null });
    // A derived goal is not stored: a retry without goal matches the old row.
    expect((await assign({ id: "g7-old", body: "old", tier: "L" })).id).toBe("g7-old");
  });

  test("assign_task stores goal and size; get_task, list_tasks and /api/tickets return them", async () => {
    const created = await assign({ id: "g28-1", goal: "bds-gop", size: "M", tier: "L" });
    expect(pick(created)).toEqual({ goal: "bds-gop", goal_derived: false, size: "M" });
    expect([...await sql`SELECT goal, size, tier FROM tickets WHERE id='g28-1'`]).toEqual([{ goal: "bds-gop", size: "M", tier: "L" }]);
    expect(pick(await getTask("g28-1"))).toEqual({ goal: "bds-gop", goal_derived: false, size: "M" });
    const listed = (await broker.dispatch({ actor: "A" }, "list_tasks", {}) as any).tasks.find((t: any) => t.id === "g28-1");
    expect(pick(listed)).toEqual({ goal: "bds-gop", goal_derived: false, size: "M" });
    const { status, body } = await api("GET", "/api/tickets?limit=100");
    expect(status).toBe(200);
    expect(pick(body.tickets.find((t: any) => t.id === "g28-1"))).toEqual({ goal: "bds-gop", goal_derived: false, size: "M" });
    expect(pick(body.tickets.find((t: any) => t.id === "g7-old"))).toEqual({ goal: "g7", goal_derived: true, size: null });
    expect(pick((await api("GET", "/api/tickets/g28-1")).body.ticket)).toEqual({ goal: "bds-gop", goal_derived: false, size: "M" });
    // The assigned event records them.
    const [event] = await sql`SELECT data FROM events WHERE kind='assigned' AND ticket_id='g28-1'`;
    expect(event.data).toMatchObject({ goal: "bds-gop", size: "M" });
  });

  test("the dashboard's POST /api/tickets passes goal and size through", async () => {
    const ok = await api("POST", "/api/tickets", { id: "dash-1", worker: "B", body: "work", force: true, goal: "g28", size: "S" });
    expect(ok.status).toBe(200);
    expect(pick(ok.body)).toEqual({ goal: "g28", goal_derived: false, size: "S" });
    const bad = await api("POST", "/api/tickets", { id: "dash-2", worker: "B", body: "work", force: true, size: "XL" });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe("size must be S, M or L");
    expect((await api("POST", "/api/tickets", { id: "dash-3", worker: "B", body: "work", force: true, goal: "a b" })).status).toBe(400);
    expect([...await sql`SELECT id FROM tickets WHERE id IN ('dash-2','dash-3')`]).toEqual([]);
  });

  test("a malformed goal or size is refused with 400, and by the database's CHECKs", async () => {
    for (const goal of ["", "x".repeat(65), "a/b", "g28 ", 28, true, ["g28"]]) {
      expect(await refused(assign({ id: "bad-goal", goal }))).toMatchObject({ status: 400, message: expect.stringContaining("goal must be") });
    }
    for (const size of ["s", "XL", "", 1, ["M"]]) {
      expect(await refused(assign({ id: "bad-size", size }))).toEqual({ status: 400, message: "size must be S, M or L" });
    }
    expect([...await sql`SELECT id FROM tickets WHERE id IN ('bad-goal','bad-size')`]).toEqual([]);
    expect((await assign({ id: "edge-goal", goal: "A-z_0.9".padEnd(64, "x"), size: null })).goal).toHaveLength(64);
    // The checks are NOT VALID (no scan under the migration's lock) yet enforced on every write.
    const violated = (query: Promise<unknown>) => query.then(() => null, (error: any) => [error.errno, /"(tickets_\w+_check)"/.exec(error.message)?.[1]]);
    expect(await violated(sql`UPDATE tickets SET size='XL' WHERE id='edge-goal'`)).toEqual(["23514", "tickets_size_check"]);
    expect(await violated(sql`UPDATE tickets SET goal='a b' WHERE id='edge-goal'`)).toEqual(["23514", "tickets_goal_check"]);
    expect(await violated(sql`INSERT INTO tickets(id,worker,body,goal) VALUES ('bad-raw','B','w','x'||repeat('y',64))`))
      .toEqual(["23514", "tickets_goal_check"]);
  });

  test("a retry must repeat goal and size: a different one is a conflict like any other field", async () => {
    await assign({ id: "retry-1", goal: "g28", size: "S" });
    expect((await assign({ id: "retry-1", goal: "g28", size: "S" })).id).toBe("retry-1");
    for (const changed of [{ goal: "g29", size: "S" }, { goal: "g28", size: "M" }, { size: "S" }, { goal: "g28" }, {}]) {
      expect(await refused(assign({ id: "retry-1", ...changed })))
        .toEqual({ status: 409, message: "ID already belongs to a different assignment" });
    }
    // A derived goal is none: naming it explicitly on a retry is a different assignment.
    await assign({ id: "g30-1" });
    expect(pick(await getTask("g30-1"))).toEqual({ goal: "g30", goal_derived: true, size: null });
    expect(await refused(assign({ id: "g30-1", goal: "g30" })))
      .toEqual({ status: 409, message: "ID already belongs to a different assignment" });
    expect([...await sql`SELECT goal, size FROM tickets WHERE id='retry-1'`]).toEqual([{ goal: "g28", size: "S" }]);
  });
});
