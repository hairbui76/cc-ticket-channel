// Goal 28 (dash-eta), the dashboard's wire format: GET /api/goals, eta and now on
// /api/tickets[/:id], the ?goal= filter, and the history cache of ts/eta-service.ts (one history
// query per 60 s, dropped when a ticket finishes). In process (Broker and Dashboard) on a
// throwaway PostgreSQL database, with a fake clock.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth, SignInLimiter, provision } from "./auth";
import { Broker } from "./core";
import { Dashboard } from "./dashboard";
import { connect, migrate, type Sql } from "./db";
import { EtaService } from "./eta-service";
import { addAdmin, createTestDatabase, dropTestDatabase } from "./testing";

const dir = mkdtempSync(join(tmpdir(), "ticket-g28api-"));
const keys = join(dir, "keys");
let dbUrl = "";
let sql: Sql;
let broker: Broker;
let dashboard: Dashboard;
let eta: EtaService;
let cookie = "";
let clock = 0;
const fakeServer = { timeout() {} } as any;
const MIN = 60_000;

async function api(path: string) {
  const request = new Request(`http://x${path}`, { headers: { cookie } });
  const response = (await dashboard.handle(request, new URL(request.url), fakeServer))!;
  return { status: response.status, body: await response.json() as any };
}
const at = (ms: number) => new Date(ms).toISOString();

beforeAll(async () => {
  provision(keys, ["B", "C"], false);
  dbUrl = await createTestDatabase("g28api");
  sql = connect(dbUrl, 10);
  await migrate(sql);
  broker = new Broker(sql, new Auth(keys));
  clock = Date.now();
  eta = new EtaService(sql, 14, () => clock);
  dashboard = new Dashboard(broker, new SignInLimiter(), false, undefined, { eta });
  // The dashboard signs in with an admin token (an admin identity, as serve loads it).
  const token = addAdmin(broker.auth);
  const request = new Request("http://x/api/session", { method: "POST", body: JSON.stringify({ token }),
    headers: { "content-type": "application/json", "x-ticket-dashboard": "1" } });
  cookie = (await dashboard.handle(request, new URL(request.url), fakeServer))!.headers.get("set-cookie")!.split(";")[0];
  // Goal 'alpha' (stored): one done, one running for 2 minutes, one queued; goal g91 (derived): one queued.
  const t0 = clock - 60 * MIN;
  await sql`INSERT INTO tickets(id,worker,body,status,goal,size,created_at,claimed_at,finished_at) VALUES
    ('a-1','B','w','done','alpha','S',${at(t0)},${at(t0 + MIN)},${at(t0 + 3 * MIN)}),
    ('a-2','B','w','running','alpha','M',${at(t0)},${at(clock - 2 * MIN)},NULL),
    ('a-3','B','w','queued','alpha',NULL,${at(clock - 30 * MIN)},NULL,NULL),
    ('g91-1','C','w','queued',NULL,'L',${at(t0)},NULL,NULL),
    ('g92-1','C','w','done',NULL,'S',${at(clock - 120 * MIN)},${at(clock - 70 * MIN)},${at(clock - 65 * MIN)}),
    ('g5-old','C','w','done',NULL,NULL,${at(clock - 30 * 60 * MIN)},${at(clock - 29 * 60 * MIN)},${at(clock - 28 * 60 * MIN)})`;
});
afterAll(async () => {
  await broker?.settle();
  await sql?.close();
  if (dbUrl) await dropTestDatabase(dbUrl);
  rmSync(dir, { recursive: true, force: true });
});

describe("dashboard progress and ETA (Goal 28)", () => {
  test("GET /api/goals: active goals only, with counts, late additions, ETA and progress", async () => {
    const { status, body } = await api("/api/goals");
    expect(status).toBe(200);
    expect(body.now).toBe(clock);
    // g92 finished 65 minutes ago: shown; g5 finished 28 hours ago: not shown.
    expect(body.goals.map((g: any) => g.goal)).toEqual(["g92", "alpha", "g91"]);
    expect(body.goals[0]).toMatchObject({ total: 1, done: 1, progress: 1, eta_ms: { p50: 0, p80: 0 }, finished_at: at(clock - 65 * MIN) });
    const alpha = body.goals[1];
    expect(Object.keys(alpha).sort()).toEqual(["added_late", "blocked", "cancelled", "creator", "done", "eta_ms", "failed",
      "finished_at", "first_created_at", "goal", "progress", "queued", "running", "total"]);
    expect(alpha).toMatchObject({ goal: "alpha", total: 3, done: 1, failed: 0, cancelled: 0, running: 1, queued: 1, blocked: 0,
      added_late: ["a-3"], first_created_at: at(clock - 60 * MIN), finished_at: null, creator: null });
    // Defaults (no history groups of 5): B runs a-2 (M: 7.3/15.1 min, 2 min elapsed), then a-3 (M).
    expect(alpha.eta_ms).toEqual({ p50: 438_000 - 2 * MIN + 438_000, p80: 906_000 - 2 * MIN + 906_000 });
    expect(alpha.progress).toBeCloseTo(84_000 / (84_000 + 2 * 438_000), 6);
    expect(body.goals[2]).toMatchObject({ goal: "g91", total: 1, queued: 1, eta_ms: { p50: 846_000, p80: 1_398_000 } });
  });

  test("GET /api/tickets: eta for open tickets only, now, and the ?goal= filter (stored or derived)", async () => {
    const { body } = await api("/api/tickets?goal=alpha");
    expect(body.now).toBe(clock);
    const byId = Object.fromEntries(body.tickets.map((t: any) => [t.id, t.eta]));
    expect(Object.keys(byId).sort()).toEqual(["a-1", "a-2", "a-3"]);
    expect(byId["a-1"]).toBeNull();
    expect(byId["a-2"]).toEqual({ p50_ms: 438_000, p80_ms: 906_000, basis: "default", n: 0,
      elapsed_ms: 2 * MIN, left_ms: [438_000 - 2 * MIN, 906_000 - 2 * MIN] });
    expect(byId["a-3"]).toEqual({ p50_ms: 438_000, p80_ms: 906_000, basis: "default", n: 0 });
    expect((await api("/api/tickets?goal=g91")).body.tickets.map((t: any) => t.id)).toEqual(["g91-1"]);
    expect((await api("/api/tickets?goal=g9")).body.tickets).toEqual([]);
    expect((await api("/api/tickets?goal=a%27b")).status).toBe(400);
    const one = (await api("/api/tickets/a-1")).body;
    expect(one.now).toBe(clock);
    expect(one.ticket.eta).toBeNull();
    expect((await api("/api/tickets/g91-1")).body.ticket.eta).toMatchObject({ p50_ms: 846_000, basis: "default" });
  });

  test("history statistics are cached: re-queried after 60 s or a finish, not per request", async () => {
    clock += 61 * MIN;
    await api("/api/tickets");
    const after = eta.historyQueries;
    await api("/api/tickets");
    await api("/api/goals");
    expect(eta.historyQueries).toBe(after);
    clock += 59_000;
    await api("/api/tickets");
    expect(eta.historyQueries).toBe(after);
    clock += 2_000;
    await api("/api/tickets");
    expect(eta.historyQueries).toBe(after + 1);
    // A finish (post-commit stream event) drops the cache.
    const session = crypto.randomUUID();
    await broker.pin("C", session, "codex");
    await broker.dispatch({ actor: "A" }, "assign_task", { id: "fin-1", worker: "C", body: "w", force: true });
    await broker.dispatch({ actor: "C" }, "claim_task", { id: "fin-1" }, session);
    await api("/api/tickets");
    expect(eta.historyQueries).toBe(after + 1);
    await broker.dispatch({ actor: "C" }, "finish_task", { id: "fin-1", status: "done", result: "ok" }, session);
    await api("/api/tickets");
    expect(eta.historyQueries).toBe(after + 2);
  });
});
