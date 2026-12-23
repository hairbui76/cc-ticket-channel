// Goal 12 (a), per-ticket model tiers in the broker: migration 12, assign_task's tier, model and
// effort, the claim's run, finish_task's correction, /api/model-tiers, the tokens tier grouping,
// set_worker_model and the sandbox_off notice. In process (Broker and Dashboard) on a throwaway
// PostgreSQL database.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth, provision } from "./auth";
import { PasswordLimiter } from "./password-limiter";
import { Broker, type SessionKind, type Watcher } from "./core";
import { Dashboard } from "./dashboard";
import { connect, migrate, migrations, type Sql } from "./db";
import { createTestDatabase, dropTestDatabase, signInDashboard } from "./testing";
import { parseModelConfigReport } from "./model-config";
import { DEFAULT_TIERS } from "./model-tiers";
import { type Notice, Notifier, normalizeNotifySettings } from "./notify";
import { toolsFor } from "./mcp";
import { insertTokens, parseTokens } from "./tokens";

const dir = mkdtempSync(join(tmpdir(), "ticket-g12-"));
const keys = join(dir, "keys");
let dbUrl = "";
let sql: Sql;
let auth: Auth;
let broker: Broker;
let dashboard: Dashboard;
let cookie = "";
const databases: string[] = [];
const fakeServer = { timeout() {} } as any;

// B: a Claude worker; C: a Codex worker; G: a gemini-pinned worker that reports Gemini CLI models (tier kind agy);
// H: an agy worker reporting agy models; D: never connected; E: a Claude worker that never reports its models;
// F: a Codex worker whose report offers xhigh (connected by their tests).
const CLAUDE_MODELS = ["claude-sonnet-5-5", "claude-opus-5-5"].map(id =>
  ({ id, label: id, efforts: ["low", "medium", "high", "xhigh", "max"], default_effort: "medium" }))
  .concat([{ id: "claude-haiku-5-5", label: "Haiku", efforts: ["low", "medium"], default_effort: "low" }]);
const CODEX_MODELS = [
  { id: "gpt-5.4-sol", label: "GPT-5.4 Sol", efforts: ["minimal", "low", "medium", "high"], default_effort: "medium" },
  { id: "gpt-5.5-sol", label: "GPT-5.5 Sol", efforts: ["minimal", "low", "medium", "high"], default_effort: "medium" },
  { id: "gpt-5.3-codex", label: "GPT-5.3-Codex", efforts: ["low", "medium"], default_effort: "low" },
];
const GEMINI_MODELS = [{ id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", efforts: [], default_effort: null }];
const AGY_REPORT_MODELS = ["gemini-4-neon", "gemini-4-carbon"].map(id =>
  ({ id, label: id, efforts: ["low", "medium", "high", "xhigh"], default_effort: null }))
  .concat([{ id: "claude-opus-5-5", label: "Claude Opus", efforts: ["low", "medium", "high"], default_effort: null },
    { id: "gemini-pro-orchestrator", label: "Orchestrator", efforts: [], default_effort: null }]);
const sessions: Record<string, string> = {};
const sockets: Record<string, ReturnType<typeof fakeSocket>> = {};

function fakeSocket(actor: string, session: string, client: Watcher["client"], capabilities: string[]) {
  return {
    data: { actor, session, client, account: null, capabilities: new Set(capabilities), sent: new Set<number>(),
      replaying: false, backlog: [] } as Watcher,
    readyState: 1,
    sent: [] as any[],
    send(text: string) { this.sent.push(JSON.parse(text)); return text.length; },
    close() { this.readyState = 3; },
  };
}

const report = (models: unknown[], current: { model: string | null; effort: string | null }, extra: Record<string, unknown> = {}) =>
  parseModelConfigReport({ current, models, applies: "next_turn", applied_request_id: null,
    observed_at: new Date().toISOString(), ...extra });

async function connectWorker(actor: string, kind: SessionKind, client: Watcher["client"], capabilities: string[] = []) {
  const session = crypto.randomUUID();
  sessions[actor] = session;
  await broker.pin(actor, session, kind);
  const ws = fakeSocket(actor, session, client, capabilities);
  broker.connected.set(actor, ws as any);
  sockets[actor] = ws;
  return session;
}

const A = { actor: "A" };
const ADMIN = "adm";
const assign = (args: Record<string, unknown>) => broker.dispatch(A, "assign_task", args) as Promise<any>;
const claim = (actor: string, id: string, capabilities: string[] = ["ticket-model"]) =>
  broker.dispatch({ actor }, "claim_task", { id }, sessions[actor], new Set(capabilities)) as Promise<any>;
const stored = async (id: string) => (await sql`SELECT tier, req_model, req_effort, model, effort, model_source FROM tickets WHERE id=${id}`)[0];
let seq = 0;
const nextId = (label: string) => `${label}-${++seq}`;
/** The notices these tests look at (D, never connected, also gets worker_offline ones). */
const OURS = new Set(["worker_model_set", "sandbox_off"]);

async function api(method: string, path: string, body?: unknown) {
  const request = new Request(`http://x${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: { cookie, "content-type": "application/json", "x-ticket-dashboard": "1" } });
  const response = (await dashboard.handle(request, new URL(request.url), fakeServer))!;
  return { status: response.status, body: await response.json() as any };
}

beforeAll(async () => {
  provision(keys, ["B", "C", "G", "H", "D", "E", "F"], false);
  auth = new Auth(keys);
  dbUrl = await createTestDatabase("g12tiers");
  sql = connect(dbUrl, 10);
  await migrate(sql);
  broker = new Broker(sql, auth);
  dashboard = new Dashboard(broker, new PasswordLimiter(), false);
  // An admin identity (set_worker_model is admin only), as serve loads it from the identities table.
  // The dashboard signs in as it with its ID and password.
  cookie = await signInDashboard(dashboard, auth, sql, fakeServer, "g12-admin-".repeat(4), ADMIN);
  await connectWorker("B", "claude", "claude-worker");
  await connectWorker("C", "codex", "codex-worker");
  await connectWorker("G", "gemini", "gemini-worker");
  await connectWorker("H", "gemini", "gemini-worker", ["ticket-model"]);
  await broker.reportModelConfig("B", report(CLAUDE_MODELS, { model: "claude-opus-5-5", effort: "high" }), sessions.B);
  await broker.reportModelConfig("C", report(CODEX_MODELS, { model: "gpt-5.4-sol", effort: "medium" }), sessions.C);
  await broker.reportModelConfig("G", report(GEMINI_MODELS, { model: "gemini-2.5-pro", effort: null }), sessions.G);
  await broker.reportModelConfig("H", report(AGY_REPORT_MODELS, { model: "gemini-4-neon", effort: "high" }), sessions.H);
});
afterAll(async () => {
  await broker?.settle();
  await sql?.close();
  for (const url of databases) await dropTestDatabase(url);
  if (dbUrl) await dropTestDatabase(dbUrl);
  rmSync(dir, { recursive: true, force: true });
});

describe("migration 12", () => {
  test("on production-shaped data: old tickets stay untiered, model_tiers is seeded, the checks hold; a second start is a no-op", async () => {
    const url = await createTestDatabase("g12mig");
    databases.push(url);
    const db = connect(url, 2);
    try {
      await db.begin(async tx => {
        await tx`CREATE TABLE schema_migrations (version int PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;
        for (const m of migrations.filter(m => m.version <= 11)) {
          await tx.unsafe(m.sql);
          await tx`INSERT INTO schema_migrations(version) VALUES (${m.version})`;
        }
      });
      // Production-shaped rows from version 11: every status, a lease, events, a model report.
      await db`INSERT INTO tickets(id,worker,body,status,result,acknowledged,claimed_at,finished_at) VALUES
        ('q','B','queued work','queued',null,false,null,null), ('r','C','running','running',null,false,now(),null),
        ('d','B','done','done','ok',true,now(),now()), ('f','C','failed','failed','no',false,now(),now()),
        ('x','B','cancelled','cancelled',null,true,null,now())`;
      await db`INSERT INTO ticket_leases(ticket_id,actor,paths) VALUES ('q','B',${["ts/**"]})`;
      await db`INSERT INTO events(kind,actor,ticket_id,data) VALUES ('assigned','A','q',${{ worker: "B", body: "queued work" }})`;
      await db`INSERT INTO model_config_reports(actor,data) VALUES ('B',${{ current: { model: "opus", effort: null } }})`;
      const before = await db`SELECT id, worker, body, status, result FROM tickets ORDER BY id`;
      await migrate(db);
      // Every later migration runs too (13: ask_master's ticket_questions).
      expect((await db`SELECT max(version) AS v FROM schema_migrations`)[0].v).toBe(Math.max(...migrations.map(m => m.version)));
      const rows = await db`SELECT id, worker, body, status, result, tier, req_model, req_effort, model, effort, model_source
        FROM tickets ORDER BY id`;
      expect(rows.map((r: any) => ({ id: r.id, worker: r.worker, body: r.body, status: r.status, result: r.result })))
        .toEqual(before.map((r: any) => ({ ...r })));
      for (const row of rows) {
        expect([row.tier, row.req_model, row.req_effort, row.model, row.effort, row.model_source]).toEqual([null, null, null, null, null, null]);
      }
      const tiers = await db`SELECT kind, tier, model, effort FROM model_tiers ORDER BY kind, tier`;
      // Migration 17 seeds the agy rows (Goal 18).
      const expected = (["agy", "claude", "codex"] as const).flatMap(kind => (["L", "M", "S"] as const)
        .map(tier => ({ kind, tier, ...DEFAULT_TIERS[kind][tier] })));
      expect(tiers.map((r: any) => ({ ...r }))).toEqual(expected);
      // The checks: tier, model_source, kind, and Codex without xhigh or max.
      await expect(db`UPDATE tickets SET tier='XL' WHERE id='q'`).rejects.toThrow();
      await expect(db`UPDATE tickets SET model_source='guess' WHERE id='q'`).rejects.toThrow();
      await expect(db`UPDATE model_tiers SET effort='xhigh' WHERE kind='codex' AND tier='L'`).rejects.toThrow();
      await expect(db`UPDATE model_tiers SET effort='max' WHERE kind='codex' AND tier='S'`).rejects.toThrow();
      await expect(db`INSERT INTO model_tiers(kind,tier,model,effort) VALUES ('gemini','S','pro','low')`).rejects.toThrow();
      // agy (migration 17): low|medium|high|xhigh, xhigh only for gemini-4-* (a claude-* model via agy: low|medium|high).
      await expect(db`UPDATE model_tiers SET effort='max' WHERE kind='agy' AND tier='L'`).rejects.toThrow("model_tiers_agy_effort_check");
      await expect(db`UPDATE model_tiers SET model='claude-opus-5-5' WHERE kind='agy' AND tier='L'`).rejects.toThrow("model_tiers_agy_effort_check");
      await expect(db`UPDATE model_tiers SET effort='none' WHERE kind='agy' AND tier='S'`).rejects.toThrow("model_tiers_agy_effort_check");
      await db`UPDATE model_tiers SET model='claude-opus-5-5', effort='high' WHERE kind='agy' AND tier='M'`;
      await db`UPDATE model_tiers SET model='gemini-4-carbon' WHERE kind='agy' AND tier='L'`;
      await db`UPDATE model_tiers SET model='claude-opus-5-5', effort='high' WHERE kind='agy' AND tier='M'`;
      await db`UPDATE model_tiers SET effort='xhigh' WHERE kind='claude' AND tier='L'`;
      // A second start: nothing runs again, and the operator's edit stays.
      const versions = await db`SELECT version, applied_at FROM schema_migrations ORDER BY version`;
      await migrate(db);
      expect(await db`SELECT version, applied_at FROM schema_migrations ORDER BY version`).toEqual(versions);
      expect((await db`SELECT effort FROM model_tiers WHERE kind='claude' AND tier='L'`)[0].effort).toBe("xhigh");
      expect((await db`SELECT count(*)::int AS n FROM model_tiers`)[0].n).toBe(9);
    } finally {
      await db.close();
    }
  });
});

describe("agy workers (gemini pin, Goal 18)", () => {
  test("assign takes only the agy allow-list; the claim's run carries it for a ticket-model session, nothing without one", async () => {
    // Refused at assign, nothing stored.
    for (const [args, message] of [
      [{ model: "gemini-pro-orchestrator" }, "H is an agy worker: model gemini-pro-orchestrator is not allowed"],
      [{ model: "gpt-5.5-sol", effort: "high" }, "model gpt-5.5-sol is not allowed"],
      [{ model: "claude-opus-5-5", effort: "xhigh" }, "claude-opus-5-5 has no xhigh effort"],
      [{ tier: "L", model: "gemini-4-neon", effort: "max" }, "unknown effort for agy: max"],
      [{ effort: "xhigh", model: "claude-sonnet-5-5" }, "claude-sonnet-5-5 has no xhigh effort"],
      // Listed for agy, but H's report does not list it.
      [{ model: "gemini-4-hydrogen" }, "unknown model: gemini-4-hydrogen"],
    ] as [Record<string, unknown>, string][]) {
      const id = nextId("agybad");
      const error = await assign({ id, worker: "H", body: "x", ...args }).catch(e => e);
      expect({ args, status: error.status, message: error.message }).toMatchObject({ status: 400, message: expect.stringContaining(message) });
      expect((await sql`SELECT count(*)::int AS n FROM tickets WHERE id=${id}`)[0].n).toBe(0);
    }
    // Explicit beats the tier; the tier alone picks the agy row (L: gemini-4-neon xhigh).
    const table: [Record<string, unknown>, string[], unknown, Record<string, unknown>][] = [
      [{ tier: "S", model: "gemini-4-carbon", effort: "xhigh" }, ["ticket-model"],
        { model: "gemini-4-carbon", effort: "xhigh", tier: "S", source: "explicit" },
        { req_model: "gemini-4-carbon", req_effort: "xhigh", model: "gemini-4-carbon", effort: "xhigh", model_source: "explicit" }],
      [{ tier: "L", model: "claude-opus-5-5" }, ["ticket-model"],
        // The tier's xhigh does not suit claude-opus-5-5 via agy: no effort (the client's default).
        { model: "claude-opus-5-5", effort: null, tier: "L", source: "explicit" },
        { model: "claude-opus-5-5", effort: null, model_source: "explicit" }],
      [{ tier: "L" }, ["ticket-model"], { model: "gemini-4-neon", effort: "xhigh", tier: "L", source: "tier" },
        { model: "gemini-4-neon", effort: "xhigh", model_source: "tier" }],
      // A session without ticket-model (the Gemini CLI profile) gets no run: it keeps its own model.
      [{ tier: "S", model: "gemini-4-carbon", effort: "low" }, [], null,
        { model: "gemini-4-neon", effort: "high", model_source: "default" }],
    ];
    for (const [fields, capabilities, run, columns] of table) {
      const id = nextId("agy");
      await assign({ id, worker: "H", body: "x", ...fields });
      // The claim's capabilities only (the watcher's count too).
      sockets.H.data.capabilities = new Set(capabilities);
      const answer = await claim("H", id, capabilities);
      sockets.H.data.capabilities = new Set(["ticket-model"]);
      expect({ fields, answer }).toEqual({ fields, answer: { claimed_now: true, status: "running", body: "x", run, files_in: 0 } });
      expect({ fields, stored: await stored(id) }).toMatchObject({ fields, stored: columns });
    }
  });
});

describe("assign_task: a Gemini CLI session (gemini pin without ticket-model)", () => {
  test("an explicit model or effort is a 400 while it is online; an agy session (ticket-model) is accepted", async () => {
    for (const fields of [{ model: "gemini-4-neon" }, { effort: "high" }]) {
      const id = nextId("gcli");
      const error = await assign({ id, worker: "G", body: "x", ...fields }).catch(e => e);
      expect({ fields, status: error.status, message: error.message })
        .toEqual({ fields, status: 400, message: "G is a Gemini CLI worker (its session does not apply a ticket's model): it takes a tier but no model or effort" });
      expect((await sql`SELECT count(*)::int AS n FROM tickets WHERE id=${id}`)[0].n).toBe(0);
    }
    expect(await assign({ id: nextId("agyok"), worker: "H", body: "x", model: "gemini-4-neon", effort: "high" }))
      .toMatchObject({ worker: "H" });
  });
});

describe("assign_task: tier, model and effort", () => {
  test("stored at create, returned on the ticket, carried by the assigned event", async () => {
    const id = nextId("assign");
    const ticket = await assign({ id, worker: "B", body: "x", tier: "L", model: "claude-sonnet-5-5", effort: "max" });
    expect(ticket).toMatchObject({ id, tier: "L", model: null, effort: null, model_source: null });
    expect(await stored(id)).toMatchObject({ tier: "L", req_model: "claude-sonnet-5-5", req_effort: "max" });
    const [event] = await sql`SELECT data FROM events WHERE kind='assigned' AND ticket_id=${id}`;
    expect(event.data).toEqual({ worker: "B", body: "x", tier: "L", model: "claude-sonnet-5-5", effort: "max" });
    // Without them: no fields in the event, nulls on the ticket.
    const plain = nextId("assign");
    expect(await assign({ id: plain, worker: "B", body: "x" })).toMatchObject({ tier: null });
    expect((await sql`SELECT data FROM events WHERE kind='assigned' AND ticket_id=${plain}`)[0].data).toEqual({ worker: "B", body: "x" });
  });

  test("400s: a bad tier, an unknown model or effort, xhigh for a model that lacks it, a model or effort for a Gemini worker", async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ worker: "B", tier: "XL" }, "tier must be S, M or L"],
      [{ worker: "B", tier: "s" }, "tier must be S, M or L"],
      [{ worker: "B", model: "" }, "model must be"],
      [{ worker: "B", model: 5 }, "model must be"],
      [{ worker: "B", effort: "turbo" }, "unknown effort for claude"],
      [{ worker: "B", model: "claude-nonexistent" }, "unknown model: claude-nonexistent"],
      [{ worker: "B", model: "claude-haiku-5-5", effort: "xhigh" }, "unknown effort for claude-haiku-5-5"],
      [{ worker: "C", effort: "turbo" }, "unknown effort"],
      // C's models offer neither: the model decides, not the kind.
      [{ worker: "C", effort: "xhigh" }, "unknown effort"],
      [{ worker: "C", effort: "max", tier: "L" }, "unknown effort"],
      [{ worker: "C", model: "claude-opus-5-5" }, "unknown model: claude-opus-5-5"],
      [{ worker: "A", tier: "S" }, "Unknown worker ID"],
    ];
    for (const [args, message] of cases) {
      const id = nextId("bad");
      const error = await assign({ id, body: "x", ...args }).catch(e => e);
      expect({ args, status: error.status, message: error.message }).toMatchObject({ status: 400, message: expect.stringContaining(message) });
      expect((await sql`SELECT count(*)::int AS n FROM tickets WHERE id=${id}`)[0].n).toBe(0);
    }
    // The same through the dashboard: 400 {error}.
    const response = await api("POST", "/api/tickets", { id: nextId("bad"), worker: "C", body: "x", effort: "xhigh" });
    expect(response).toMatchObject({ status: 400, body: { error: expect.stringContaining("unknown effort") } });
  });

  test("accepted: a tier on a Gemini worker, an alias for Codex, a model for a worker that never reported", async () => {
    expect(await assign({ id: nextId("ok"), worker: "G", body: "x", tier: "S" })).toMatchObject({ tier: "S" });
    expect(await assign({ id: nextId("ok"), worker: "C", body: "x", model: "sol-latest", effort: "high" })).toMatchObject({ worker: "C" });
    // D has neither a pin (kind unknown) nor a report: only the shapes are checked (force: D is offline).
    expect(await assign({ id: nextId("ok"), worker: "D", body: "x", model: "anything", effort: "high", force: true }))
      .toMatchObject({ worker: "D" });
  });

  test("a retry with the same fields answers the ticket; a different tier, model or effort is a 409", async () => {
    const id = nextId("retry");
    const first = await assign({ id, worker: "B", body: "x", tier: "M", effort: "high" });
    expect(await assign({ id, worker: "B", body: "x", tier: "M", effort: "high" })).toEqual(first);
    for (const change of [{ tier: "L" }, { tier: undefined }, { model: "claude-opus-5-5" }, { effort: "low" }, { effort: undefined }]) {
      const error = await assign({ id, worker: "B", body: "x", tier: "M", effort: "high", ...change }).catch(e => e);
      expect({ change, status: error.status, message: error.message })
        .toEqual({ change, status: 409, message: "ID already belongs to a different assignment" });
    }
    // Through the dashboard too.
    const response = await api("POST", "/api/tickets", { id, worker: "B", body: "x", tier: "S", effort: "high" });
    expect(response.status).toBe(409);
    expect(await stored(id)).toMatchObject({ tier: "M", req_model: null, req_effort: "high" });
  });
});

describe("claim: the run and the effective columns", () => {
  test("the precedence table end to end (assign, then claim with and without the capability)", async () => {
    type Row = [string, Record<string, unknown>, string[], any, { model: string | null; effort: string | null; model_source: string }];
    const capable = ["ticket-model"];
    const table: Row[] = [
      // Tier only: the tier mapping decides.
      ["B", { tier: "S" }, capable, { model: "claude-sonnet-5-5", effort: "medium", tier: "S", source: "tier" },
        { model: "claude-sonnet-5-5", effort: "medium", model_source: "tier" }],
      ["B", { tier: "L" }, capable, { model: "claude-opus-5-5", effort: "high", tier: "L", source: "tier" },
        { model: "claude-opus-5-5", effort: "high", model_source: "tier" }],
      // An explicit effort beats the tier's; the model stays the tier's.
      ["B", { tier: "M", effort: "max" }, capable, { model: "claude-opus-5-5", effort: "max", tier: "M", source: "explicit" },
        { model: "claude-opus-5-5", effort: "max", model_source: "explicit" }],
      // An explicit model beats the tier's; the tier's effort applies when the model offers it.
      ["B", { tier: "L", model: "claude-sonnet-5-5" }, capable, { model: "claude-sonnet-5-5", effort: "high", tier: "L", source: "explicit" },
        { model: "claude-sonnet-5-5", effort: "high", model_source: "explicit" }],
      // ... and falls back to the model's default_effort when it does not.
      ["B", { tier: "L", model: "claude-haiku-5-5" }, capable, { model: "claude-haiku-5-5", effort: "low", tier: "L", source: "explicit" },
        { model: "claude-haiku-5-5", effort: "low", model_source: "explicit" }],
      // An explicit model without a tier: the model's default effort.
      ["B", { model: "claude-sonnet-5-5" }, capable, { model: "claude-sonnet-5-5", effort: "medium", tier: null, source: "explicit" },
        { model: "claude-sonnet-5-5", effort: "medium", model_source: "explicit" }],
      // Nothing asked: the worker's own default (stored as what it reports it runs).
      ["B", {}, capable, { model: null, effort: null, tier: null, source: "default" },
        { model: "claude-opus-5-5", effort: "high", model_source: "default" }],
      // Without the capability: no run, source default, whatever was asked.
      ["B", { tier: "S", model: "claude-sonnet-5-5", effort: "low" }, [], null,
        { model: "claude-opus-5-5", effort: "high", model_source: "default" }],
      ["C", { tier: "L" }, [], null, { model: "gpt-5.4-sol", effort: "medium", model_source: "default" }],
      // Codex: sol-latest is the newest gpt-N-sol the worker reports.
      ["C", { tier: "L" }, capable, { model: "gpt-5.5-sol", effort: "high", tier: "L", source: "tier" },
        { model: "gpt-5.5-sol", effort: "high", model_source: "tier" }],
      ["C", { tier: "S", model: "gpt-5.3-codex" }, capable, { model: "gpt-5.3-codex", effort: "medium", tier: "S", source: "explicit" },
        { model: "gpt-5.3-codex", effort: "medium", model_source: "explicit" }],
      ["C", { tier: "L", model: "gpt-5.3-codex" }, capable, { model: "gpt-5.3-codex", effort: "low", tier: "L", source: "explicit" },
        { model: "gpt-5.3-codex", effort: "low", model_source: "explicit" }],
      // A gemini pin is tier kind agy: the run carries the agy tier's model (the adapter checks it can run it).
      ["G", { tier: "S" }, capable, { model: "gemini-4-neon", effort: "medium", tier: "S", source: "tier" },
        { model: "gemini-4-neon", effort: "medium", model_source: "tier" }],
    ];
    for (const [worker, fields, capabilities, run, columns] of table) {
      const id = nextId("prec");
      await assign({ id, worker, body: "x", ...fields });
      const answer = await claim(worker, id, capabilities);
      expect({ worker, fields, capabilities, answer }).toEqual({ worker, fields, capabilities,
        answer: { claimed_now: true, status: "running", body: "x", run, files_in: 0 } });
      expect({ worker, fields, capabilities, columns: await stored(id) })
        .toMatchObject({ columns: { ...columns, tier: fields.tier ?? null } });
      const ticket = (await api("GET", `/api/tickets/${id}`)).body.ticket;
      expect(ticket).toMatchObject({ tier: fields.tier ?? null, ...columns });
      // A second claim is no fresh start and carries no run.
      expect(await claim(worker, id, capabilities)).toEqual({ claimed_now: false, status: "running", run: null });
    }
  });

  test("the capability may come from the session's watcher (its upgrade header)", async () => {
    sockets.B.data.capabilities = new Set(["model-config", "ticket-model"]);
    try {
      const id = nextId("watcher");
      await assign({ id, worker: "B", body: "x", tier: "S" });
      expect((await claim("B", id, [])).run).toEqual({ model: "claude-sonnet-5-5", effort: "medium", tier: "S", source: "tier" });
    } finally {
      sockets.B.data.capabilities = new Set();
    }
    // A Code Mode batch gets it too.
    const id = nextId("batch");
    await assign({ id, worker: "B", body: "x", tier: "L" });
    const result: any = await broker.dispatch({ actor: "B" }, "execute", { code: `ticket.call("claim_task", {id: ${JSON.stringify(id)}})` },
      sessions.B, new Set(["ticket-model"]));
    expect(JSON.stringify(result)).toContain("claude-opus-5-5");
    expect(await stored(id)).toMatchObject({ model: "claude-opus-5-5", effort: "high", model_source: "tier" });
  });

  test("reassign keeps the requested fields; the claim re-resolves for the new worker's kind", async () => {
    // Claude-only effort and model, moved to Codex: the model is not reported there (the tier decides)
    // and max is no Codex effort (the tier's effort instead).
    const id = nextId("move");
    await assign({ id, worker: "B", body: "x", tier: "L", model: "claude-sonnet-5-5", effort: "max" });
    const moved: any = await broker.dispatch(A, "reassign_task", { id, worker: "C" });
    expect(moved).toMatchObject({ worker: "C", tier: "L" });
    expect(await stored(id)).toMatchObject({ tier: "L", req_model: "claude-sonnet-5-5", req_effort: "max" });
    expect((await claim("C", id)).run).toEqual({ model: "gpt-5.5-sol", effort: "high", tier: "L", source: "tier" });
    // And to a gemini pin (agy): the agy tier's model with the requested effort.
    const other = nextId("move");
    await assign({ id: other, worker: "C", body: "x", tier: "M", effort: "high" });
    await broker.dispatch(A, "reassign_task", { id: other, worker: "G" });
    expect((await claim("G", other)).run).toEqual({ model: "gemini-4-neon", effort: "high", tier: "M", source: "explicit" });
    // From Codex to Claude: the tier's Claude model.
    const back = nextId("move");
    await assign({ id: back, worker: "C", body: "x", tier: "S" });
    await broker.dispatch(A, "reassign_task", { id: back, worker: "B" });
    expect((await claim("B", back)).run).toEqual({ model: "claude-sonnet-5-5", effort: "medium", tier: "S", source: "tier" });
  });

  test("reassign of an effort-only ticket: an effort the new worker lacks falls back to its current model's default_effort", async () => {
    // Codex's minimal, moved to B (Claude, runs claude-opus-5-5: no minimal, default_effort medium).
    const id = nextId("effonly");
    await assign({ id, worker: "C", body: "x", effort: "minimal" });
    await broker.dispatch(A, "reassign_task", { id, worker: "B" });
    expect((await claim("B", id)).run).toEqual({ model: null, effort: "medium", tier: null, source: "default" });
    expect(await stored(id)).toMatchObject({ req_effort: "minimal", model: "claude-opus-5-5", effort: "medium", model_source: "default" });
    // A ticket that asks for nothing still leaves the effort to the worker (null, not default_effort).
    const bare = nextId("effonly");
    await assign({ id: bare, worker: "B", body: "x" });
    expect((await claim("B", bare)).run).toEqual({ model: null, effort: null, tier: null, source: "default" });
    expect(await stored(bare)).toMatchObject({ model: "claude-opus-5-5", effort: "high", model_source: "default" });
  });

  test("a requested model an agy worker cannot run is dropped at claim and recorded on the claimed event", async () => {
    const claimed = async (id: string) =>
      (await sql`SELECT data FROM events WHERE kind='claimed' AND ticket_id=${id} ORDER BY id DESC LIMIT 1`)[0].data;
    const id = nextId("nomap");
    await assign({ id, worker: "B", body: "x", tier: "M", model: "claude-haiku-5-5" });
    await broker.dispatch(A, "reassign_task", { id, worker: "G" });
    expect((await claim("G", id)).run).toEqual({ model: "gemini-4-neon", effort: "high", tier: "M", source: "tier" });
    expect(await claimed(id)).toEqual({ model_dropped: "claude-haiku-5-5", reason: "not an agy model" });
    // Without a requested model, nothing is recorded.
    const plain = nextId("nomap");
    await assign({ id: plain, worker: "G", body: "x", tier: "S" });
    await claim("G", plain);
    expect(await claimed(plain)).toEqual({});
  });

  test("claim drops an explicit model the claiming worker's report does not list, or any without a report; the claimed event says so", async () => {
    const claimed = async (id: string) =>
      (await sql`SELECT data FROM events WHERE kind='claimed' AND ticket_id=${id} ORDER BY id DESC LIMIT 1`)[0].data;
    // Assign stays permissive without a report: D never reported, so any model is accepted.
    const id = nextId("drop");
    await assign({ id, worker: "D", body: "x", tier: "S", model: "claude-bogus-9", force: true });
    // Moved to E, a Claude worker without a report: the model is dropped, the tier decides.
    await connectWorker("E", "claude", "claude-worker");
    await broker.dispatch(A, "reassign_task", { id, worker: "E" });
    expect((await claim("E", id)).run).toEqual({ model: "claude-sonnet-5-5", effort: "medium", tier: "S", source: "tier" });
    expect(await stored(id)).toMatchObject({ req_model: "claude-bogus-9", model: "claude-sonnet-5-5", model_source: "tier" });
    expect(await claimed(id)).toEqual({ model_dropped: "claude-bogus-9", reason: "E has not reported its models" });
    // Without a tier: the worker's default.
    const bare = nextId("drop");
    await assign({ id: bare, worker: "E", body: "x", model: "claude-bogus-9" });
    expect((await claim("E", bare)).run).toEqual({ model: null, effort: null, tier: null, source: "default" });
    expect(await stored(bare)).toMatchObject({ model: null, model_source: "default" });
    expect(await claimed(bare)).toEqual({ model_dropped: "claude-bogus-9", reason: "E has not reported its models" });
    // With a report that does not list it (moved from D to B): dropped too, and said so.
    const listed = nextId("drop");
    await assign({ id: listed, worker: "D", body: "x", tier: "L", model: "gpt-5.3-codex", force: true });
    await broker.dispatch(A, "reassign_task", { id: listed, worker: "B" });
    expect((await claim("B", listed)).run).toEqual({ model: "claude-opus-5-5", effort: "high", tier: "L", source: "tier" });
    expect(await claimed(listed)).toEqual({ model_dropped: "gpt-5.3-codex", reason: "not in B's model report" });
    // A model the report lists is kept, and the claimed event carries nothing.
    const kept = nextId("drop");
    await assign({ id: kept, worker: "B", body: "x", model: "claude-haiku-5-5" });
    expect((await claim("B", kept)).run).toMatchObject({ model: "claude-haiku-5-5", source: "explicit" });
    expect(await claimed(kept)).toEqual({});
    // Without the capability nothing is resolved, so nothing is dropped either.
    const plain = nextId("drop");
    await assign({ id: plain, worker: "E", body: "x", model: "claude-bogus-9" });
    expect((await claim("E", plain, [])).run).toBeNull();
    expect(await claimed(plain)).toEqual({});
  });

  test("the effort is checked against the chosen (or current) model and the kind, falling back to the tier's, then default_effort, then null", async () => {
    // F: Codex whose models offer xhigh, also as the default effort.
    await connectWorker("F", "codex", "codex-worker");
    await broker.reportModelConfig("F", report([
      { id: "gpt-5.5-sol", label: "GPT-5.5 Sol", efforts: ["high", "xhigh"], default_effort: "xhigh" },
      { id: "gpt-5.3-codex", label: "GPT-5.3-Codex", efforts: ["low", "medium", "xhigh"], default_effort: "low" },
    ], { model: "gpt-5.5-sol", effort: "xhigh" }), sessions.F);
    const moved = async (fields: Record<string, unknown>, from = "B") => {
      const id = nextId("effort");
      await assign({ id, worker: from, body: "x", ...fields, ...(from === "D" ? { force: true } : {}) });
      await broker.dispatch(A, "reassign_task", { id, worker: "F" });
      return { run: (await claim("F", id)).run, columns: await stored(id) };
    };
    // Tier S's medium is not offered by gpt-5.5-sol; its default xhigh was not asked for: null.
    expect((await moved({ tier: "S" })).run).toEqual({ model: "gpt-5.5-sol", effort: null, tier: "S", source: "tier" });
    // An explicit max (Claude's) falls back to the tier's high, which the model offers.
    expect((await moved({ tier: "L", effort: "max" })).run).toEqual({ model: "gpt-5.5-sol", effort: "high", tier: "L", source: "tier" });
    // An explicit model whose offered efforts lack the asked one and the tier's: its default_effort.
    expect((await moved({ tier: "L", model: "gpt-5.3-codex", effort: "max" }, "D")).run)
      .toEqual({ model: "gpt-5.3-codex", effort: "low", tier: "L", source: "explicit" });
    // xhigh asked for by the ticket runs when its model offers it, with an explicit model, a tier or neither.
    expect((await moved({ model: "gpt-5.3-codex", effort: "xhigh" }, "D")).run)
      .toEqual({ model: "gpt-5.3-codex", effort: "xhigh", tier: null, source: "explicit" });
    expect((await moved({ tier: "L", effort: "xhigh" })).run).toEqual({ model: "gpt-5.5-sol", effort: "xhigh", tier: "L", source: "explicit" });
    expect((await moved({ effort: "xhigh" })).run).toEqual({ model: null, effort: "xhigh", tier: null, source: "explicit" });
    // Assigned straight to F, the owner's case: no change of F's default first.
    const direct = nextId("effort");
    await assign({ id: direct, worker: "F", body: "x", model: "gpt-5.3-codex", effort: "xhigh" });
    expect((await claim("F", direct)).run).toMatchObject({ model: "gpt-5.3-codex", effort: "xhigh", source: "explicit" });
    // Effort only: checked against the model F runs now (gpt-5.5-sol offers no low): null.
    expect((await moved({ effort: "low" })).run).toEqual({ model: null, effort: null, tier: null, source: "default" });
    // ... and kept when that model offers it.
    expect((await moved({ effort: "high" })).run).toEqual({ model: null, effort: "high", tier: null, source: "explicit" });
    // Not asked for: never a forwarded xhigh.
    for (const fields of [{ tier: "S" }, { tier: "M" }, { tier: "L" }, {}]) {
      const { run } = await moved(fields);
      expect({ fields, effort: run.effort }).not.toEqual({ fields, effort: "xhigh" });
    }
  });

  test("with a tier and no model, the effort is checked against the tier's model even when the report lacks it", async () => {
    // B reports only Haiku (low, medium); tier L is claude-opus-5-5 high.
    await broker.reportModelConfig("B", report(CLAUDE_MODELS.slice(2), { model: "claude-haiku-5-5", effort: "low" }), sessions.B);
    try {
      const id = nextId("tiereffort");
      await assign({ id, worker: "B", body: "x", tier: "L", effort: "high" });
      expect((await claim("B", id)).run).toEqual({ model: "claude-opus-5-5", effort: "high", tier: "L", source: "explicit" });
      await broker.dispatch({ actor: "B" }, "finish_task", { id, status: "done", result: "ok" }, sessions.B);
      // Without a tier the current model still decides.
      const error = await assign({ id: nextId("tiereffort"), worker: "B", body: "x", effort: "high" }).catch(e => e);
      expect({ status: error.status, message: error.message }).toEqual({ status: 400, message: "unknown effort for claude-haiku-5-5: high" });
    } finally {
      await broker.reportModelConfig("B", report(CLAUDE_MODELS, { model: "claude-opus-5-5", effort: "high" }), sessions.B);
    }
  });

  test("finish_task's model and effort overwrite the effective ones; a bad one is a 400", async () => {
    const id = nextId("finish");
    await assign({ id, worker: "B", body: "x", tier: "S" });
    await claim("B", id);
    const bad = await broker.dispatch({ actor: "B" }, "finish_task", { id, status: "done", result: "ok", model: "" }, sessions.B).catch(e => e) as any;
    expect(bad.status).toBe(400);
    const done: any = await broker.dispatch({ actor: "B" }, "finish_task",
      { id, status: "done", result: "ok", model: "claude-opus-5-5", effort: "low" }, sessions.B);
    expect(done).toMatchObject({ status: "done", tier: "S", model: "claude-opus-5-5", effort: "low", model_source: "tier" });
    // Only the effort: the model stays.
    const two = nextId("finish");
    await assign({ id: two, worker: "B", body: "x", tier: "S" });
    await claim("B", two);
    expect(await broker.dispatch({ actor: "B" }, "finish_task", { id: two, status: "failed", result: "no", effort: "high" }, sessions.B))
      .toMatchObject({ model: "claude-sonnet-5-5", effort: "high" });
  });

  test("list_tasks carries the tier and the effective fields", async () => {
    const id = nextId("list");
    await assign({ id, worker: "C", body: "x", tier: "M" });
    await claim("C", id);
    const { tasks } = await broker.dispatch(A, "list_tasks", {}) as any;
    expect(tasks.find((t: any) => t.id === id)).toMatchObject({ tier: "M", model: "gpt-5.5-sol", effort: "medium", model_source: "tier" });
  });
});

describe("/api/model-tiers", () => {
  test("GET answers the seeded mapping; PUT validates, stores, audits and applies at the next claim", async () => {
    expect((await api("GET", "/api/model-tiers")).body).toMatchObject({ mapping: DEFAULT_TIERS });
    const errors: [unknown, string][] = [
      [{ mapping: { codex: { S: { model: "sol-latest", effort: "xhigh" } } } }, "codex.S.effort"],
      [{ mapping: { claude: { M: { model: "", effort: "low" } } } }, "claude.M.model"],
      [{ mapping: { claude: { M: { model: "x", effort: "low", note: 1 } } } }, "claude.M.note"],
      [{ mapping: { claude: { XL: { model: "x", effort: "low" } } } }, "claude.XL"],
      [{ mapping: { gemini: {} } }, "gemini"],
      [{ mapping: { agy: { L: { model: "claude-opus-5-5", effort: "xhigh" } } } }, "agy.L.effort"],
      [{ mapping: { agy: { S: { model: "gemini-2.5-pro", effort: "low" } } } }, "agy.S.model"],
      [{ mapping: { claude: [] } }, "claude"],
      [{ mapping: { claude: { S: "x" } } }, "claude.S"],
      [{ mapping: [] }, "mapping"],
      [{ mapping: {}, extra: 1 }, "mapping"],
      [{}, "mapping"],
    ];
    for (const [body, field] of errors) {
      const response = await api("PUT", "/api/model-tiers", body);
      expect({ body, status: response.status, field: response.body.field, error: typeof response.body.error })
        .toEqual({ body, status: 400, field, error: "string" });
    }
    expect((await api("GET", "/api/model-tiers")).body.mapping).toEqual(DEFAULT_TIERS);
    // A partial mapping: what it leaves out gets the defaults.
    const saved = await api("PUT", "/api/model-tiers", { mapping: { claude: { S: { model: "claude-haiku-5-5", effort: "low" } },
      codex: { L: { model: "gpt-5.3-codex", effort: "medium" } } } });
    const mapping = structuredClone(DEFAULT_TIERS);
    mapping.claude.S = { model: "claude-haiku-5-5", effort: "low" };
    mapping.codex.L = { model: "gpt-5.3-codex", effort: "medium" };
    expect(saved).toMatchObject({ status: 200, body: { mapping, updated_at: expect.any(String) } });
    expect((await api("GET", "/api/model-tiers")).body.mapping).toEqual(mapping);
    const [event] = await sql`SELECT actor, data FROM events WHERE kind='model_tiers_set' ORDER BY id DESC LIMIT 1`;
    expect({ actor: event.actor, data: event.data }).toEqual({ actor: "operator", data: { mapping, by: "operator" } });
    // The next claims use it.
    const s = nextId("mapped");
    await assign({ id: s, worker: "B", body: "x", tier: "S" });
    expect((await claim("B", s)).run).toEqual({ model: "claude-haiku-5-5", effort: "low", tier: "S", source: "tier" });
    const l = nextId("mapped");
    await assign({ id: l, worker: "C", body: "x", tier: "L" });
    expect((await claim("C", l)).run).toEqual({ model: "gpt-5.3-codex", effort: "medium", tier: "L", source: "tier" });
    // A body without agy (a dashboard loaded before Goal 18) keeps the stored agy rows; with agy it replaces them.
    const agy = { ...DEFAULT_TIERS.agy, M: { model: "claude-sonnet-5-5", effort: "high" } };
    expect((await api("PUT", "/api/model-tiers", { mapping: { agy } })).status).toBe(200);
    expect((await api("PUT", "/api/model-tiers", { mapping: {} })).body.mapping).toEqual({ ...DEFAULT_TIERS, agy });
    // Reset to the defaults.
    expect((await api("PUT", "/api/model-tiers", { mapping: { agy: {} } })).body.mapping).toEqual(DEFAULT_TIERS);
  });

  test("needs sign-in and the dashboard header", async () => {
    const anonymous = new Request("http://x/api/model-tiers", { method: "GET" });
    expect((await dashboard.handle(anonymous, new URL(anonymous.url), fakeServer))!.status).toBe(401);
    const noHeader = new Request("http://x/api/model-tiers", { method: "PUT", body: JSON.stringify({ mapping: {} }), headers: { cookie } });
    expect((await dashboard.handle(noHeader, new URL(noHeader.url), fakeServer))!.status).toBe(403);
  });
});

describe("GET /api/tokens?group=tier", () => {
  test("groups S, M, L and untiered; no ticket is key null, labelled chat/idle; the by-day view too", async () => {
    const at = new Date(Date.now() - 60_000).toISOString();
    const s = nextId("tok"), l = nextId("tok"), none = nextId("tok");
    await assign({ id: s, worker: "C", body: "x", tier: "S" });
    await assign({ id: l, worker: "C", body: "x", tier: "L" });
    await assign({ id: none, worker: "C", body: "x" });
    // Earlier tests left no token events.
    expect((await sql`SELECT count(*)::int AS n FROM token_events`)[0].n).toBe(0);
    const event = (key: string, ticket: string | null, total: number) => ({ key, at, model: "gpt-5.5-sol", input: total, output: 0, ticket_id: ticket });
    await sql.begin(tx => insertTokens(tx, "C", null, parseTokens({ billing: "subscription", events: [
      event("k1", s, 100), event("k2", s, 50), event("k3", l, 400), event("k4", none, 30), event("k5", null, 7)] })));
    const { status, body } = await api("GET", "/api/tokens?group=tier&range=all");
    expect(status).toBe(200);
    expect(body.group).toBe("tier");
    expect(body.rows.map((r: any) => ({ key: r.key, label: r.label, total: r.total }))).toEqual([
      { key: "L", label: "L", total: 400 }, { key: "S", label: "S", total: 150 },
      { key: "untiered", label: "untiered", total: 30 }, { key: null, label: "chat/idle", total: 7 }]);
    const days = await api("GET", "/api/tokens?group=day&by=tier&range=all");
    expect(days.status).toBe(200);
    expect(days.body.rows.map((r: any) => [r.key, r.total]).sort()).toEqual([["L", 400], ["S", 150], ["untiered", 30], [null, 7]].sort());
    expect((await api("GET", "/api/tokens?group=tiers")).status).toBe(400);
  });
});

describe("set_worker_model", () => {
  // The admin's call (the admin never reaches /v1 or /mcp: in process here).
  const set = (args: Record<string, unknown>, actor = ADMIN) => broker.dispatch({ actor }, "set_worker_model", args) as Promise<any>;
  const lastSet = async () => (await sql`SELECT id, actor, data FROM events WHERE kind='model_config_set' ORDER BY id DESC LIMIT 1`)[0];

  test("admin only; the allow-list, the refusals, the event, the push and no notice", async () => {
    const notices: Notice[] = [];
    const notifier = new Notifier({ sql, broker, publicUrl: null, startedAt: Date.now() - 600_000,
      settings: async () => normalizeNotifySettings({}),
      deliver: async notice => { if (OURS.has(notice.event)) notices.push(notice); return { sent: 1, failed: 0 }; } });
    await notifier.tick();
    notices.length = 0;

    // Refusals change nothing.
    const refusals: [Record<string, unknown>, string, number, string?][] = [
      [{ worker: "B", model: "claude-opus-5-5", effort: "xhigh" }, "not allowed for a claude worker", 400],
      [{ worker: "B", model: "claude-opus-5-5", effort: "low" }, "not allowed", 400],
      [{ worker: "B", model: "claude-sonnet-5-5", effort: "high" }, "not allowed", 400],
      [{ worker: "B", model: "claude-haiku-5-5", effort: "medium" }, "not allowed", 400],
      [{ worker: "B", model: "sol-latest", effort: "medium" }, "not allowed", 400],
      [{ worker: "C", model: "sol-latest", effort: "xhigh" }, "not allowed for a codex worker", 400],
      [{ worker: "C", model: "gpt-5.5-sol", effort: "high" }, "not allowed", 400],
      [{ worker: "C", model: "claude-opus-5-5", effort: "medium" }, "not allowed", 400],
      [{ worker: "A", model: "claude-opus-5-5", effort: "medium" }, "cannot change a coordinator's model", 400],
      [{ worker: ADMIN, model: "claude-opus-5-5", effort: "medium" }, "Unknown worker ID", 400],
      [{ worker: "G", model: "claude-opus-5-5", effort: "medium" }, "not allowed for an agy worker", 400],
      [{ worker: "D", model: "claude-opus-5-5", effort: "medium" }, "D has no session", 409],
      [{ worker: "Z", model: "claude-opus-5-5", effort: "medium" }, "Unknown worker ID", 400],
      [{ worker: "B", model: "claude-opus-5-5" }, "Expected model and effort", 400],
      [{ worker: "B", model: "claude-opus-5-5", effort: "medium" }, "Admin only", 403, "B"],
      // A coordinator chooses per ticket (tier, model, effort); a worker's default is the shared pool's.
      [{ worker: "B", model: "claude-opus-5-5", effort: "medium" }, "Admin only", 403, "A"],
    ];
    const events = (await sql`SELECT count(*)::int AS n FROM events WHERE kind='model_config_set'`)[0].n;
    for (const [args, message, status, actor] of refusals) {
      const error = await set(args, actor).catch(e => e);
      expect({ args, status: error.status, message: error.message }).toMatchObject({ args, status, message: expect.stringContaining(message) });
    }
    expect((await sql`SELECT count(*)::int AS n FROM events WHERE kind='model_config_set'`)[0].n).toBe(events);
    expect(await sql`SELECT * FROM model_config_desired`).toHaveLength(0);

    // Allowed: exactly like the operator's change, by the admin.
    sockets.B.sent.length = 0;
    sockets.B.data.capabilities = new Set(["model-config"]);
    // The admin is the setter, in the answer and on the Worker's model_config.
    expect(await set({ worker: "B", model: "claude-sonnet-5-5", effort: "medium" }))
      .toEqual({ worker: "B", model: "claude-sonnet-5-5", effort: "medium", set_by: ADMIN });
    const event = await lastSet();
    expect({ actor: event.actor, data: event.data })
      .toEqual({ actor: ADMIN, data: { actor: "B", model: "claude-sonnet-5-5", effort: "medium", by: ADMIN } });
    expect([...await sql`SELECT actor, model, effort, updated_by FROM model_config_desired`] as unknown[])
      .toEqual([{ actor: "B", model: "claude-sonnet-5-5", effort: "medium", updated_by: ADMIN }]);
    expect(sockets.B.sent.find(e => e.kind === "model_config")).toMatchObject({ model: "claude-sonnet-5-5", effort: "medium" });
    const overview = (await api("GET", "/api/overview")).body;
    expect(overview.workers.find((w: any) => w.id === "B").model_config)
      .toMatchObject({ desired: { model: "claude-sonnet-5-5", effort: "medium" }, status: "pending", set_by: ADMIN });
    // Codex: the alias becomes the newest sol model it reports.
    expect(await set({ worker: "C", model: "sol-latest", effort: "high" }))
      .toMatchObject({ worker: "C", model: "gpt-5.5-sol", effort: "high" });
    // The worker_model_set notice covers the coordinator's changes only: none for the admin's.
    await notifier.tick();
    expect(notices).toEqual([]);
    // The operator's own change: set_by operator, no notice.
    notices.length = 0;
    await api("PUT", "/api/workers/B/model-config", { model: null, effort: null });
    expect((await api("GET", "/api/overview")).body.workers.find((w: any) => w.id === "B").model_config.set_by).toBe("operator");
    await notifier.tick();
    expect(notices).toEqual([]);
    notifier.stop();
    await api("PUT", "/api/workers/B/model-config", { model: null, effort: null });
    await api("PUT", "/api/workers/C/model-config", { model: null, effort: null });
    sockets.B.data.capabilities = new Set();
  });

  test("admin only: no coordinator's or worker's tool list has it; Code Mode refuses it", async () => {
    expect(toolsFor("coordinator").some(t => t.name === "set_worker_model")).toBe(false);
    expect(toolsFor("worker").some(t => t.name === "set_worker_model")).toBe(false);
    expect((toolsFor("coordinator").find(t => t.name === "assign_task")!.inputSchema as any).properties).toHaveProperty("tier");
    expect((toolsFor("worker").find(t => t.name === "finish_task")!.inputSchema as any).properties).toHaveProperty("effort");
    const before = await lastSet();
    const refused = await broker.dispatch(A, "execute", { code: `ticket.call("set_worker_model", {worker: "B", model: "claude-opus-5-5", effort: "medium"})` })
      .catch((e: any) => e) as any;
    // Not among the coordinator's Code Mode operations (aTools).
    expect({ status: refused.status, message: refused.message }).toEqual({ status: 400, message: "Unknown ticket operation" });
    expect((await lastSet()).id).toBe(before.id);
  });
});

describe("sandbox", () => {
  test("the report keeps sandbox and sandbox_by; the Worker passes them through", async () => {
    expect(report(GEMINI_MODELS, { model: null, effort: null }, { sandbox: "off", sandbox_by: "env" }))
      .toMatchObject({ sandbox: "off", sandbox_by: "env" });
    expect(report(GEMINI_MODELS, { model: null, effort: null }, { sandbox: "on", sandbox_by: "flag" })).not.toHaveProperty("sandbox_by");
    expect(report(GEMINI_MODELS, { model: null, effort: null })).not.toHaveProperty("sandbox");
    expect(() => report(GEMINI_MODELS, { model: null, effort: null }, { sandbox: "maybe" })).toThrow("sandbox");
    expect(() => report(GEMINI_MODELS, { model: null, effort: null }, { sandbox: "off", sandbox_by: "cli" })).toThrow("sandbox_by");
    await broker.reportModelConfig("B", report(CLAUDE_MODELS, { model: "claude-opus-5-5", effort: "high" }, { sandbox: "off", sandbox_by: "flag" }), sessions.B);
    expect((await broker.worker("B")).model_config).toMatchObject({ sandbox: "off", sandbox_by: "flag" });
    expect((await broker.worker("C")).model_config).toMatchObject({ sandbox: null, sandbox_by: null });
    await broker.reportModelConfig("B", report(CLAUDE_MODELS, { model: "claude-opus-5-5", effort: "high" }, { sandbox: "on" }), sessions.B);
  });

  test("sandbox_off: one warning per session start, from a report sent since that pin", async () => {
    const notices: Notice[] = [];
    const notifier = new Notifier({ sql, broker, publicUrl: null, startedAt: Date.now() - 600_000,
      settings: async () => normalizeNotifySettings({}),
      deliver: async notice => { if (OURS.has(notice.event)) notices.push(notice); return { sent: 1, failed: 0 }; } });
    const off = () => report(CLAUDE_MODELS, { model: "claude-opus-5-5", effort: "high" }, { sandbox: "off", sandbox_by: "flag" });
    await notifier.tick();
    expect(notices.filter(n => n.event === "sandbox_off")).toEqual([]);
    await broker.reportModelConfig("B", off(), sessions.B);
    await notifier.tick();
    const first = sessions.B;
    expect(notices.map(n => ({ key: n.key, event: n.event, severity: n.severity }))).toEqual([
      { key: `sandbox_off:B:${first.slice(0, 8)}`, event: "sandbox_off", severity: "warning" }]);
    expect(notices[0].text).toContain("B runs Claude sessions WITHOUT the sandbox (--no-sandbox)");
    // More reports and scans in the same session: nothing more.
    await broker.reportModelConfig("B", off(), sessions.B);
    await notifier.tick();
    await notifier.tick();
    expect(notices).toHaveLength(1);
    // A new session (a unit restart): the old report does not count; its own does, once.
    await broker.releaseSession("B", first, "stop");
    broker.connected.delete("B");
    const second = await connectWorker("B", "claude", "claude-worker");
    await notifier.tick();
    expect(notices).toHaveLength(1);
    await broker.reportModelConfig("B", off(), second);
    await notifier.tick();
    expect(notices.map(n => n.key)).toEqual([`sandbox_off:B:${first.slice(0, 8)}`, `sandbox_off:B:${second.slice(0, 8)}`]);
    // On again: nothing; a fresh notifier (a broker restart) with the delivery log sends nothing again.
    const restarted: Notice[] = [];
    const again = new Notifier({ sql, broker, publicUrl: null, startedAt: Date.now() - 600_000,
      lastSent: new Map(notices.map(n => [n.key, Date.now()])), settings: async () => normalizeNotifySettings({}),
      deliver: async notice => { if (OURS.has(notice.event)) restarted.push(notice); return { sent: 1, failed: 0 }; } });
    await again.tick();
    await again.tick();
    expect(restarted.filter(n => n.event === "sandbox_off")).toEqual([]);
    await broker.reportModelConfig("B", report(CLAUDE_MODELS, { model: "claude-opus-5-5", effort: "high" }, { sandbox: "on" }), second);
    await notifier.tick();
    expect(notices).toHaveLength(2);
    notifier.stop();
    again.stop();
  });

  test("sandbox_off: not again after a restart whose delivery-log lookback no longer has it; only Claude workers count", async () => {
    const off = (models: unknown[]) => report(models, { model: null, effort: null }, { sandbox: "off", sandbox_by: "env" });
    const notifier = (into: Notice[]) => new Notifier({ sql, broker, publicUrl: null, startedAt: Date.now() - 600_000,
      settings: async () => normalizeNotifySettings({}),
      deliver: async notice => { if (notice.event === "sandbox_off") into.push(notice); return { sent: 1, failed: 0 }; } });
    // A fresh session of B (notices are once per session start).
    await broker.releaseSession("B", sessions.B, "stop");
    broker.connected.delete("B");
    const session = await connectWorker("B", "claude", "claude-worker");
    // A Codex or Gemini report saying "off" is no Claude session sandbox: ignored.
    await broker.reportModelConfig("C", off(CODEX_MODELS), sessions.C);
    await broker.reportModelConfig("G", off(GEMINI_MODELS), sessions.G);
    await broker.reportModelConfig("B", off(CLAUDE_MODELS), session);
    const first: Notice[] = [];
    const one = notifier(first);
    await one.tick();
    expect(first.map(n => n.key)).toEqual([`sandbox_off:B:${session.slice(0, 8)}`]);
    one.stop();
    // A restart whose delivery log no longer reaches back that far (empty lastSent): the same session is not announced again.
    const restarted: Notice[] = [];
    const two = notifier(restarted);
    await two.tick();
    await two.tick();
    expect(restarted).toEqual([]);
    two.stop();
    for (const [actor, models] of [["B", CLAUDE_MODELS], ["C", CODEX_MODELS], ["G", GEMINI_MODELS]] as const) {
      await broker.reportModelConfig(actor, report(models as unknown[], { model: null, effort: null }, { sandbox: "on" }), sessions[actor]);
    }
  });
});
