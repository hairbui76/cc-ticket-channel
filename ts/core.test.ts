// In-process tests for broker internals that a subprocess cannot reach deterministically: SSE
// session expiry and slow consumers, Code Mode connection use, replay ordering, presence ordering
// audit throttling and /mcp presence. Runs against its own throwaway PostgreSQL database.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth, provision } from "./auth";
import { PasswordLimiter } from "./password-limiter";
import { CodeEngine, LIMITS } from "./code-mode";
import { Broker, RefreshLimited, type Watcher, capabilitiesHeader } from "./core";
import { Dashboard } from "./dashboard";
import { connect, migrate, type Sql } from "./db";
import { addAdmin, createTestDatabase, dropTestDatabase, waitFor } from "./testing";
import { parseModelConfigReport } from "./model-config";
import { Notifier, normalizeNotifySettings } from "./notify";

// A test that times out while it holds raised Code Mode budgets never reaches its finally: restore them after every test.
const DEFAULT_LIMITS = { ...LIMITS };
afterEach(() => { Object.assign(LIMITS, DEFAULT_LIMITS); });

const dir = mkdtempSync(join(tmpdir(), "ticket-inproc-"));
const keys = join(dir, "keys");
let dbUrl = "";
let sql: Sql;
let auth: Auth;
/** The dashboard signs in as an admin with its ID and password (an admin identity, as serve loads it). */
let adminSignIn: { id: string; password: string };

beforeAll(async () => {
  provision(keys, ["B", "C", "D", "E", "F"], false);
  auth = new Auth(keys);
  dbUrl = await createTestDatabase("inproc");
  sql = connect(dbUrl, 10);
  await migrate(sql);
  adminSignIn = await addAdmin(auth, sql);
});
afterAll(async () => {
  await sql?.close();
  if (dbUrl) await dropTestDatabase(dbUrl);
  rmSync(dir, { recursive: true, force: true });
});

const fakeServer = { timeout() {} } as any;

/** A stand-in for Bun's ServerWebSocket that records what it is sent. */
function fakeSocket(actor: string, session = crypto.randomUUID(), client: Watcher["client"] = "claude-channel",
                    capabilities: string[] = []) {
  const ws = {
    data: { actor, session, client, account: null, capabilities: new Set(capabilities), sent: new Set<number>(),
      replaying: true, backlog: [] } as Watcher,
    readyState: 1,
    sent: [] as any[],
    closeCode: undefined as number | undefined,
    send(text: string) { if (this.readyState !== 1) return 0; this.sent.push(JSON.parse(text)); return text.length; },
    close(code?: number) { this.readyState = 3; this.closeCode = code; },
  };
  return ws;
}

async function until<T>(fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, what: string, ms = 5000) {
  return waitFor(fn, what, { timeoutMs: ms });
}

async function signIn(dashboard: Dashboard) {
  const request = new Request("http://x/api/session", { method: "POST", body: JSON.stringify(adminSignIn),
    headers: { "content-type": "application/json", "x-ticket-dashboard": "1" } });
  const response = (await dashboard.handle(request, new URL(request.url), fakeServer))!;
  expect(response.status).toBe(200);
  return response.headers.get("set-cookie")!.split(";")[0];
}

async function openStream(dashboard: Dashboard, cookie: string) {
  const request = new Request("http://x/api/stream", { headers: { cookie } });
  const response = (await dashboard.handle(request, new URL(request.url), fakeServer))!;
  expect(response.status).toBe(200);
  return response.body!.getReader();
}

/** Read until the stream ends; returns true when it closed cleanly, false when it errored. */
async function drain(reader: ReadableStreamDefaultReader<Uint8Array>, ms = 3000) {
  const deadline = Date.now() + ms;
  try {
    while (Date.now() < deadline) {
      const { done } = await Promise.race([reader.read(),
        Bun.sleep(deadline - Date.now()).then(() => ({ done: "timeout" as const }))]) as { done: boolean | "timeout" };
      if (done === "timeout") throw new Error("stream still open");
      if (done) return true;
    }
    throw new Error("stream still open");
  } catch (error) {
    if (error instanceof Error && error.message === "stream still open") throw error;
    return false;
  }
}

describe("SSE stream lifetime", () => {
  test("closes on the next ping once the session expires", async () => {
    const broker = new Broker(sql, auth);
    const dashboard = new Dashboard(broker, new PasswordLimiter(), false, undefined, { pingMs: 50 });
    const cookie = await signIn(dashboard);
    const reader = await openStream(dashboard, cookie);
    try {
      await waitFor(async () => {
        const { done, value } = await reader.read();
        if (done) throw new Error("stream closed before the first ping");
        return new TextDecoder().decode(value).includes(": ping");
      }, "the live session's first SSE ping", { timeoutMs: 3000 });
      const { createHash } = await import("node:crypto");
      const sessionDigest = createHash("sha256").update(cookie.split("=")[1]).digest("hex");
      await sql`UPDATE dashboard_sessions SET expires_at = now() - interval '1 second' WHERE session_digest=${sessionDigest}`;
      expect(await drain(reader)).toBe(true);
    } finally {
      await reader.cancel().catch(() => {});
    }
  });

  test("drops a consumer that leaves too much unread", async () => {
    const broker = new Broker(sql, auth);
    const dashboard = new Dashboard(broker, new PasswordLimiter(), false, undefined, { backlog: 8 });
    const cookie = await signIn(dashboard);
    const reader = await openStream(dashboard, cookie);
    for (let i = 0; i < 20; i++) (broker as any).stream("event", { id: i, payload: "x".repeat(100) });
    expect((broker as any).listeners.size).toBe(0);
    expect(await drain(reader)).toBe(false);
  });
});

describe("Code Mode and the connection pool", () => {
  test("scripts waiting for an interpreter hold no transaction", async () => {
    // Count open transactions in-process: the broker opens every transaction through pool.begin (one
    // serial write-queue job each), so wrapping begin gives an exact current/peak count. Sampling
    // pg_stat_activity is not an atomic snapshot across backends and miscounted under load.
    const real = new SQL(dbUrl, { max: 10, idleTimeout: 30, connectionTimeout: 10, connection: { jit: "off" } });
    let open = 0;
    let peak = 0;
    let began = 0;
    const pool = new Proxy(real, {
      get(target, prop) {
        if (prop !== "begin") { const value = Reflect.get(target, prop, target); return typeof value === "function" ? value.bind(target) : value; }
        return (...args: any[]) => {
          const fn = args.pop();
          const wrapped = async (tx: any) => {
            began++; open++; peak = Math.max(peak, open);
            try { return await fn(tx); } finally { open--; }
          };
          return (target as any).begin(...args, wrapped);
        };
      },
    }) as unknown as Sql;
    const broker = new Broker(pool, auth, new CodeEngine(1));
    const code = 'for (let i = 0; i < 30; i++) ticket.call("list_tasks", {limit: 1})';
    // This test is about transactions, not the Code Mode CPU budget, which counts the other nine
    // scripts' turns on the event loop too and so can run out on a busy machine (a parallel test
    // run). The wall clock budget still applies; code-mode.test.ts tests the CPU budget.
    const cpuMs = LIMITS.cpuMs;
    LIMITS.cpuMs = LIMITS.wallMs;
    let results: any[];
    try { results = await Promise.all(Array.from({ length: 10 }, () => broker.dispatch({ actor: "A" }, "execute", { code }))); }
    finally { LIMITS.cpuMs = cpuMs; }
    await real.close();
    expect(results.every((r: any) => r.results.length === 30)).toBe(true);
    // One interpreter, so at most one script transaction at a time; before the fix all ten were open.
    expect(peak).toBe(1);
    expect(began).toBeGreaterThanOrEqual(10); // the pool really ran the ten script transactions
    expect(open).toBe(0);
  });

  test("too many waiting scripts are refused with 503", async () => {
    const engine = new CodeEngine(1, 2);
    let release = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const slow = () => engine.run('ticket.call("x", {})', new Set(["x"]), async () => { await gate; return {}; });
    const runs = [slow(), slow(), slow()];
    // run() queues the two waiting scripts synchronously before yielding to the gate.
    try {
      await expect(slow()).rejects.toMatchObject({ status: 503 });
    } finally {
      release();
    }
    expect((await Promise.all(runs)).length).toBe(3);
  });
});

describe("connect replay", () => {
  test("live pushes wait for the replay: tickets, then pending messages, then live, no duplicates", async () => {
    const broker = new Broker(sql, auth);
    // B's session is pinned but not connected yet: new work queues for it (it is not "offline").
    const ws = fakeSocket("B");
    await broker.pin("B", ws.data.session, "channel");
    for (let i = 0; i < 40; i++) {
      await broker.transaction(ctx => broker.operate(ctx, "A", "assign_task", { id: `rp-${i}`, worker: "B", body: "x" }));
    }
    const pending = [];
    for (let i = 0; i < 5; i++) pending.push((await broker.operatorMessage("B", `pending ${i}`, undefined)).message.id);
    broker.connected.set("B", ws as any);
    const opening = broker.opened(ws as any);
    // Live traffic while the replay runs.
    const live = await Promise.all([
      broker.transaction(ctx => broker.operate(ctx, "A", "assign_task", { id: "rp-live", worker: "B", body: "x" })),
      broker.operatorMessage("B", "live message", undefined),
    ]);
    await opening;
    const liveId = (live[1] as any).message.id;
    await until(() => ws.sent.some(e => e.kind === "message" && e.message_id === liveId)
      && ws.sent.some(e => e.id === "rp-live"), "live pushes sent");
    const tickets = ws.sent.filter(e => e.kind === "assigned").map(e => e.id);
    const messages = ws.sent.filter(e => e.kind === "message").map(e => e.message_id);
    expect(new Set(tickets).size).toBe(tickets.length);
    expect(new Set(messages).size).toBe(messages.length);
    expect(tickets.slice(0, 40)).toEqual(Array.from({ length: 40 }, (_, i) => `rp-${i}`));
    expect(tickets).toContain("rp-live");
    expect(messages).toEqual([...pending, (live[1] as any).message.id]);
    // Every replayed ticket precedes the first message.
    const firstMessage = ws.sent.findIndex(e => e.kind === "message");
    expect(ws.sent.slice(0, firstMessage).filter(e => e.kind === "assigned").length).toBeGreaterThanOrEqual(40);
    await broker.closed(ws as any);
  });

  test("a close during the replay is recorded after the online row", async () => {
    const broker = new Broker(sql, auth);
    const ws = fakeSocket("C");
    broker.connected.set("C", ws as any);
    const opening = broker.opened(ws as any);
    ws.close(1000);
    const closing = broker.closed(ws as any);
    await Promise.all([opening, closing]);
    const rows = await sql`SELECT data FROM events WHERE kind='presence' AND actor='C' ORDER BY id`;
    expect(rows.map((r: any) => r.data.online)).toEqual([true, false]);
  });
});

describe("audit throttling", () => {
  test("repeated session rejections: one row now, one trailing row with the count", async () => {
    const broker = new Broker(sql, auth, undefined, { auditWindowMs: 300 });
    await broker.pin("D", "11111111-pinned", "channel");
    for (let i = 0; i < 5; i++) await broker.pin("D", "22222222-other", "channel").catch(() => {});
    const now = await sql`SELECT data FROM events WHERE kind='session_rejected' AND actor='D' ORDER BY id`;
    expect(now.map((r: any) => r.data)).toEqual([{ session_id_short: "22222222", kind: "channel" }]);
    const later = await until(async () => {
      const rows = await sql`SELECT data FROM events WHERE kind='session_rejected' AND actor='D' ORDER BY id`;
      return rows.length === 2 && rows;
    }, "trailing session_rejected row");
    expect(later[1].data).toEqual({ session_id_short: "22222222", kind: "channel", suppressed: 4 });
  });

  test("a flapping watcher is coalesced and the last row shows its final state", async () => {
    const broker = new Broker(sql, auth, undefined, { auditWindowMs: 300 });
    const session = crypto.randomUUID();
    for (let i = 0; i < 6; i++) {
      const ws = fakeSocket("E", session);
      broker.connected.set("E", ws as any);
      await broker.opened(ws as any);
      ws.close(1000);
      await broker.closed(ws as any);
    }
    const immediate = await sql`SELECT data FROM events WHERE kind='presence' AND actor='E' ORDER BY id`;
    expect(immediate.length).toBe(4);
    const all = await until(async () => {
      const rows = await sql`SELECT data FROM events WHERE kind='presence' AND actor='E' ORDER BY id`;
      return rows.length === 5 && rows;
    }, "trailing presence row");
    expect(all[4].data).toEqual({ worker: "E", online: false, client: "claude-channel", suppressed: 8 });
  });
});

describe("/mcp presence", () => {
  const presenceRows = async (actor: string) => (await sql`SELECT id FROM events WHERE kind='presence' AND actor=${actor}`).length;
  const lastSeenAt = async (actor: string) =>
    ((await sql`SELECT last_seen_at FROM actor_sessions WHERE actor=${actor}`)[0].last_seen_at as Date).getTime();

  test("an /mcp pin is online with client mcp within the window, then offline with last_seen; no presence rows", async () => {
    const broker = new Broker(sql, auth, undefined, { mcpActiveMs: 400, mcpTouchMs: 150 });
    const pushes: any[] = [];
    broker.subscribe((kind, data) => { if (kind === "presence") pushes.push(data); });
    await broker.pin("F", "mcp:static", "mcp");
    const [active] = await broker.workerList(["F"]);
    expect(active).toMatchObject({ id: "F", online: true, client: "mcp", session: { kind: "mcp", online: true } });
    expect(active.last_seen).toBe(active.session!.last_seen_at);
    expect((await broker.sessions()).find(s => s.actor === "F")?.online).toBe(true);
    // Becoming active is pushed to the dashboard stream once, and expiring is pushed too.
    await until(() => pushes.length === 1, "presence push on activity");
    expect(pushes[0]).toMatchObject({ id: "F", online: true, client: "mcp" });
    const expired = await until(() => pushes.length === 2 && pushes[1], "presence push on expiry", 3000);
    expect(expired).toMatchObject({ id: "F", online: false, last_seen: active.last_seen, session: { online: false } });
    const [offline] = await broker.workerList(["F"]);
    expect(offline).toMatchObject({ online: false, last_seen: active.last_seen });
    expect(await presenceRows("F")).toBe(0);
    await broker.resetSession("F");
  });

  test("last_seen_at is written at most once per touch interval; a reset clears the throttle", async () => {
    const broker = new Broker(sql, auth, undefined, { mcpActiveMs: 60_000, mcpTouchMs: 300 });
    await broker.pin("F", "mcp:static", "mcp");
    const first = await lastSeenAt("F");
    for (let i = 0; i < 5; i++) await broker.pin("F", "mcp:static", "mcp");
    expect(await lastSeenAt("F")).toBe(first);
    const seen = (broker as any).mcpSeen.get("F");
    await until(() => Date.now() - seen.at >= 300, "the pin's touch interval to elapse");
    await broker.pin("F", "mcp:static", "mcp");
    expect(await lastSeenAt("F")).toBeGreaterThan(first);
    // Another session is still checked against the database while the throttle holds.
    await expect(broker.pin("F", "mcp:other-family", "mcp")).rejects.toThrow("pinned to another session");
    // After a reset the next session pins at once, and the old one is refused.
    await broker.resetSession("F");
    await broker.pin("F", "mcp:other-family", "mcp");
    await expect(broker.pin("F", "mcp:static", "mcp")).rejects.toThrow("pinned to another session");
    expect(await presenceRows("F")).toBe(0);
    await broker.resetSession("F");
  });

  test("a watcher pin is not treated as /mcp activity", async () => {
    const broker = new Broker(sql, auth, undefined, { mcpActiveMs: 60_000 });
    await broker.pin("F", crypto.randomUUID(), "channel");
    expect((await broker.workerList(["F"]))[0]).toMatchObject({ online: false, client: null });
    await broker.resetSession("F");
  });
});

describe("configured coordinator", () => {
  test("Auth carries the coordinator ID; its token must exist; errors name it", async () => {
    const { coordinatorId, coordinatorLabel } = await import("./auth");
    const { instructions, toolsFor } = await import("./mcp");
    const masterKeys = join(dir, "master-keys");
    provision(masterKeys, ["B", "master-codex"], false, "master");
    expect(() => new Auth(masterKeys)).toThrow("Configure coordinator A and at least one worker with distinct IDs");
    const master = new Auth(masterKeys, undefined, "master");
    expect(master.defaultCoordinator).toBe("master");
    expect([master.roleOf("master"), master.roleOf("B"), master.roleOf("master-codex")]).toEqual(["coordinator", "worker", "worker"]);
    expect(new Auth(keys).defaultCoordinator).toBe("A");
    expect(() => new Auth(masterKeys, undefined, "nobody")).toThrow("Configure coordinator nobody");
    expect(() => coordinatorId("bad id")).toThrow("--coordinator expects an actor ID");
    expect(coordinatorId(undefined)).toBe("A");
    expect(coordinatorId(" master ")).toBe("master");
    // The label defaults to the coordinator ID and must not name another actor.
    expect(coordinatorLabel(undefined, master.actors, "master")).toBe("master");
    expect(coordinatorLabel("Boss", master.actors, "master")).toBe("Boss");
    expect(() => coordinatorLabel("master-codex", master.actors, "master")).toThrow("must not be another actor's ID");
    // Adding a worker needs the coordinator's token, whatever its name.
    expect(() => provision(masterKeys, ["C"], true)).toThrow();
    provision(masterKeys, ["C"], true, "master");
    // Tool sets and instructions follow the configured coordinator; roles are never actor IDs.
    expect(toolsFor(master.roleOf("master") as "coordinator").map(t => t.name)).toContain("assign_task");
    expect(toolsFor(master.roleOf("master-codex") as "worker").map(t => t.name)).not.toContain("assign_task");
    expect(toolsFor(master.roleOf("master-codex") as "worker").map(t => t.name)).toContain("claim_task");
    expect(instructions("coordinator", { actor: "master", label: "master" })).toStartWith("You are coordinator master of a ticket broker.");
    expect(instructions("coordinator", { actor: "master", label: "Boss" })).toStartWith("You are coordinator Boss (actor master) of a ticket broker.");
    expect(instructions("worker", { actor: "B", label: "B" })).toStartWith("You are worker B");
  });

  test("the broker routes by the configured coordinator: workers list, results, notes, tools", async () => {
    const masterKeys = join(dir, "master-keys-2");
    provision(masterKeys, ["B", "master-codex"], false, "master");
    const broker = new Broker(sql, new Auth(masterKeys, undefined, "master"));
    expect(broker.workers).toEqual(["B", "master-codex"]);
    const ws = fakeSocket("master");
    broker.connected.set("master", ws as any);
    await broker.opened(ws as any);
    const id = `cfg-${crypto.randomUUID().slice(0, 8)}`;
    await broker.resetSession("master-codex");
    await broker.pin("master-codex", crypto.randomUUID(), "codex");
    await broker.dispatch({ actor: "master", session: ws.data.session }, "assign_task", { id, worker: "master-codex", body: "x" });
    await expect(broker.dispatch({ actor: "B" }, "assign_task", { id: id + "-b", worker: "master-codex", body: "x" })).rejects.toThrow();
    await broker.dispatch({ actor: "master-codex" }, "claim_task", { id });
    await broker.dispatch({ actor: "master-codex" }, "finish_task", { id, status: "done", result: "ok" });
    await until(() => ws.sent.some(e => e.id === id && e.kind === "result"), "result pushed to master");
    // Operator chat to a worker about a ticket notes the ticket's owner; without a ticket, nobody.
    const { note } = await broker.operatorMessage("master-codex", "hi", id);
    expect(note).toMatchObject({ peer: "master", kind: "note" });
    expect((await broker.operatorMessage("master-codex", "hi", null)).note).toBeNull();
    expect((await broker.operatorMessage("master", "hello", null)).note).toBeNull();
    ws.close(1000);
    await broker.closed(ws as any);
  });
});

describe("availability (pure)", () => {
  test("every kind and warning, with an injected now", async () => {
    const { availability, minute, STALE_USAGE_MS } = await import("./availability");
    const now = Date.parse("2026-12-04T05:00:00Z");
    const iso = (ms: number) => new Date(ms).toISOString();
    const window = (id: string, used_percent: number, resets_at: string | null = null) =>
      ({ id, label: id, used_percent, resets_at, window_minutes: null });
    const usage = (extra: any = {}) => ({ source: "codex-app-server" as const, plan: "pro", windows: [], spend: null, tokens: null,
      blocked: null, observed_at: iso(now - 60_000), received_at: iso(now - 60_000), ...extra });
    const up = { online: true, pinned: true };
    expect(minute("2026-12-04T04:17:42.123Z")).toBe("2026-12-04T04:17Z");

    // ok, with the warnings that do not block.
    expect(availability({ ...up, usage: usage() }, now))
      .toEqual({ available: true, reason: "ok", kind: "ok", until: null, since: null, warnings: [] });
    expect(availability({ ...up, usage: null }, now).warnings).toEqual(["no usage data"]);
    expect(availability({ ...up, usage: usage({ observed_at: iso(now - 7 * 3_600_000) }) }, now))
      .toMatchObject({ available: true, warnings: ["usage stale (7h)"] });
    expect(availability({ ...up, usage: usage({ observed_at: iso(now - STALE_USAGE_MS + 1000) }) }, now).warnings).toEqual([]);
    const fable = availability({ ...up, usage: usage({ windows: [window("seven_day_fable", 100, "2026-12-09T00:00:00Z"), window("five_hour", 40)] }) }, now);
    expect(fable).toMatchObject({ available: true, kind: "ok", warnings: ["fable quota 100% until 2026-12-09T00:00Z"] });

    // offline: not connected and not pinned; pinned or connected is not offline.
    expect(availability({ online: false, pinned: false, usage: usage(), lastSeen: "2026-12-04T01:00:00.000Z" }, now))
      .toEqual({ available: false, reason: "offline", kind: "offline", until: null, since: "2026-12-04T01:00:00.000Z", warnings: [] });
    expect(availability({ online: false, pinned: true, usage: usage() }, now).available).toBe(true);
    expect(availability({ online: true, pinned: false, usage: usage() }, now).available).toBe(true);

    // blocked: each reason, since from the report.
    const since = "2026-12-04T04:17:30.000Z";
    for (const [reason, words] of [["credits", "out of credits"], ["billing", "billing problem"], ["quota", "quota exhausted"], ["rate_limit", "rate limited"]]) {
      expect(availability({ ...up, usage: usage({ blocked: { reason, message: "x", since } }) }, now))
        .toMatchObject({ available: false, kind: reason, reason: `${words} since 2026-12-04T04:17Z`, since, until: null });
    }

    // quota: a non-Fable window at 100% that has not reset; until is its resets_at (the latest of several).
    const q = availability({ ...up, usage: usage({ windows: [window("five_hour", 100, "2026-12-04T06:31:00Z"), window("seven_day", 40)] }) }, now);
    expect(q).toMatchObject({ available: false, kind: "quota", reason: "quota five_hour 100% until 2026-12-04T06:31Z", until: "2026-12-04T06:31:00Z" });
    const two = availability({ ...up, usage: usage({ windows: [window("five_hour", 100, "2026-12-04T06:31:00Z"), window("seven_day", 100, "2026-12-08T00:00:00Z")] }) }, now);
    expect(two).toMatchObject({ kind: "quota", until: "2026-12-08T00:00:00Z", reason: "quota seven_day 100% until 2026-12-08T00:00Z" });
    expect(availability({ ...up, usage: usage({ windows: [window("five_hour", 100, null)] }) }, now))
      .toMatchObject({ available: false, kind: "quota", reason: "quota five_hour 100%", until: null });
    // A window whose reset time has passed counts as reset; 99.9% is not full.
    expect(availability({ ...up, usage: usage({ windows: [window("five_hour", 100, "2026-12-04T04:59:00Z")] }) }, now).available).toBe(true);
    expect(availability({ ...up, usage: usage({ windows: [window("five_hour", 99.9, null)] }) }, now).available).toBe(true);

    // Order: offline first, then blocked, then a full window; warnings still listed.
    const all = usage({ blocked: { reason: "credits", message: "x", since }, windows: [window("five_hour", 100, null), window("seven_day_fable", 100, null)],
      observed_at: iso(now - 8 * 3_600_000) });
    expect(availability({ online: false, pinned: false, usage: all }, now)).toMatchObject({ kind: "offline",
      warnings: ["usage stale (8h)", "fable quota 100%"] });
    expect(availability({ ...up, usage: all }, now).kind).toBe("credits");
  });
});

describe("usage refresh", () => {
  const report = () => ({ observed_at: new Date().toISOString(), data: { source: "codex-app-server" as const, plan: "pro",
    windows: [], spend: null, tokens: null, blocked: null } });

  test("X-Ticket-Capabilities: comma-separated tokens, unknown kept, malformed dropped, at most 200 characters", () => {
    expect([...capabilitiesHeader(null)]).toEqual([]);
    expect([...capabilitiesHeader("usage-refresh")]).toEqual(["usage-refresh"]);
    expect([...capabilitiesHeader(" Usage-Refresh , future.thing,, bad token,x\u0000y ")]).toEqual(["usage-refresh", "future.thing"]);
    expect([...capabilitiesHeader("usage-refresh," + "a".repeat(190))]).toEqual([]);
  });

  test("asks only capable connected workers, waits for their reports or the cap, holds nothing meanwhile", async () => {
    const broker = new Broker(sql, auth, undefined, { usageRefreshWaitMs: 400, usageRefreshEveryMs: 1000 });
    const sockets = {
      A: fakeSocket("A", undefined, "claude-channel", ["usage-refresh"]),          // the coordinator: never asked
      B: fakeSocket("B", undefined, "codex-worker", ["usage-refresh"]),             // answers
      C: fakeSocket("C", undefined, "claude-channel", ["usage-refresh", "other"]),  // stays silent
      D: fakeSocket("D", undefined, "claude-channel"),                              // an older client
      E: fakeSocket("E", undefined, "claude-channel", ["other"]),
    };
    await sql`DELETE FROM actor_sessions`;
    await sql`DELETE FROM events WHERE kind ILIKE '%usage%'`;
    for (const [actor, ws] of Object.entries(sockets)) {
      await broker.pin(actor, ws.data.session, ws.data.client === "codex-worker" ? "codex" : "channel");
      ws.data.replaying = false;
      broker.connected.set(actor, ws as any);
    }
    // F is connecting (no socket yet): skipped.
    broker.connected.set("F", null);
    const send = sockets.B.send.bind(sockets.B);
    let reportB: Promise<unknown> | undefined;
    sockets.B.send = (text: string) => {
      const n = send(text);
      if (JSON.parse(text).kind === "usage_refresh") reportB = broker.reportUsage("B", report());
      return n;
    };
    const started = Date.now();
    const refreshing = broker.refreshUsage();
    // Other work goes on while the refresh waits.
    await broker.reportUsage("D", report());
    expect(await broker.transaction(ctx => broker.operate(ctx, "A", "list_workers", {}))).toBeDefined();
    // While the refresh still waits (for C, up to 400 ms) no lock is held. B's own report runs
    // beside it and on a busy machine (a parallel run) may still be committing, so wait for that
    // report and then for a moment with no lock, which must come before the refresh is over.
    let over = false;
    void refreshing.finally(() => { over = true; });
    await reportB;
    await until(async () => {
      expect(over).toBe(false);
      const [{ n }] = await sql`SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE a.datname = current_database() AND l.locktype IN ('relation','tuple','transactionid') AND a.pid <> pg_backend_pid()`;
      expect(over).toBe(false);
      return n === 0;
    }, "the refresh to wait without holding database locks", 400);
    expect(await refreshing).toEqual({ requested: 2, reported: 1, pending: ["C"] });
    expect(Date.now() - started).toBeGreaterThanOrEqual(390);
    const asked = (ws: { sent: any[] }) => ws.sent.filter(e => e.kind === "usage_refresh");
    expect(asked(sockets.B)).toHaveLength(1);
    expect(asked(sockets.B)[0]).toEqual({ kind: "usage_refresh", request_id: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(asked(sockets.C)[0].request_id).toBe(asked(sockets.B)[0].request_id);
    for (const ws of [sockets.A, sockets.D, sockets.E]) expect(ws.sent).toEqual([]);
    // Rate limited overall, with retry_after in seconds.
    const limited = await broker.refreshUsage().catch(e => e);
    expect(limited).toBeInstanceOf(RefreshLimited);
    expect(limited).toMatchObject({ status: 429, message: "usage refresh limited" });
    expect(limited.retryAfter).toBeGreaterThanOrEqual(1);
    expect(limited.retryAfter).toBeLessThanOrEqual(1);
    // No audit event per refresh.
    expect((await sql`SELECT count(*)::int AS n FROM events WHERE kind ILIKE '%usage%'`)[0].n).toBe(0);
    // Capabilities are kept per session and shown with it.
    const pins = await broker.sessions();
    expect(pins.find(p => p.actor === "C")!.capabilities).toEqual(["other", "usage-refresh"]);
    expect(pins.find(p => p.actor === "D")!.capabilities).toEqual([]);
    // Once all asked workers answer, it returns without waiting for the cap.
    await until(() => Date.now() - (broker as any).lastUsageRefresh >= 1000, "the usage refresh cooldown to elapse");
    const sendC = sockets.C.send.bind(sockets.C);
    sockets.C.send = (text: string) => {
      const n = sendC(text);
      if (JSON.parse(text).kind === "usage_refresh") void broker.reportUsage("C", report());
      return n;
    };
    const quick = Date.now();
    expect(await broker.refreshUsage()).toEqual({ requested: 2, reported: 2, pending: [] });
    expect(Date.now() - quick).toBeLessThan(350);
    for (const ws of Object.values(sockets)) broker.connected.delete(ws.data.actor);
    broker.connected.delete("F");
  });

  test("nobody to ask: returns at once", async () => {
    const broker = new Broker(sql, auth);
    const started = Date.now();
    expect(await broker.refreshUsage()).toEqual({ requested: 0, reported: 0, pending: [] });
    expect(Date.now() - started).toBeLessThan(200);
  });
});

describe("migration 5", () => {
  test("actor_sessions accepts kind gemini (and still refuses unknown kinds); the model config tables exist", async () => {
    await sql`DELETE FROM actor_sessions WHERE actor='F'`;
    await sql`INSERT INTO actor_sessions(actor,session_id,kind) VALUES ('F','sess-gemini','gemini')`;
    let error: unknown;
    try { await sql`UPDATE actor_sessions SET kind='robot' WHERE actor='F'`; } catch (e) { error = e; }
    expect((error as { errno?: string })?.errno).toBe("23514");
    await sql`DELETE FROM actor_sessions WHERE actor='F'`;
    const columns = await sql`SELECT table_name, column_name FROM information_schema.columns
      WHERE table_name IN ('model_config_desired', 'model_config_reports') ORDER BY table_name, ordinal_position`;
    expect(columns.map((c: any) => `${c.table_name}.${c.column_name}`)).toEqual([
      "model_config_desired.actor", "model_config_desired.model", "model_config_desired.effort", "model_config_desired.request_id",
      "model_config_desired.updated_at", "model_config_desired.updated_by",
      "model_config_reports.actor", "model_config_reports.data", "model_config_reports.received_at"]);
  });
});

describe("model config (in process)", () => {
  const report = (current: { model: string | null; effort: string | null }, observedAt = new Date().toISOString()) =>
    parseModelConfigReport({ current, models: [{ id: "opus", label: "Opus", efforts: ["high"], default_effort: null },
      { id: "pro", label: "Gemini Pro", efforts: [] }], applies: "live", applied_request_id: null, observed_at: observedAt });

  test("a report and a desired change each stream the actor's Worker with its model_config", async () => {
    await sql`DELETE FROM model_config_desired WHERE actor='E'`;
    await sql`DELETE FROM model_config_reports WHERE actor='E'`;
    const broker = new Broker(sql, auth);
    const streamed: any[] = [];
    broker.subscribe((kind, data: any) => { if (kind === "presence" && data.id === "E") streamed.push(data); });
    const ws = fakeSocket("E", crypto.randomUUID(), "gemini-worker", ["model-config"]);
    ws.data.replaying = false;
    broker.connected.set("E", ws as any);
    await broker.reportModelConfig("E", report({ model: "pro", effort: null }));
    expect(streamed.at(-1).model_config).toEqual({ desired: null, current: { model: "pro", effort: null }, status: "in_sync", subagents: [],
      set_by: null, sandbox: null, sandbox_by: null });
    const view = await broker.setModelConfig("E", { model: "opus", effort: "high" });
    expect(view.status).toBe("pending");
    expect(streamed.at(-1).model_config).toEqual({ desired: { model: "opus", effort: "high" }, current: { model: "pro", effort: null }, status: "pending", subagents: [],
      set_by: "operator", sandbox: null, sandbox_by: null });
    const push = ws.sent.find(event => event.kind === "model_config");
    expect(push).toEqual({ kind: "model_config", model: "opus", effort: "high", request_id: expect.any(String) });
    await broker.reportModelConfig("E", report({ model: "opus", effort: "high" }, new Date(Date.now() + 1000).toISOString()));
    expect(streamed.at(-1).model_config.status).toBe("in_sync");
    // A stale report (older observed_at) changes nothing and streams nothing.
    const count = streamed.length;
    await broker.reportModelConfig("E", report({ model: "pro", effort: null }, new Date(Date.now() - 60_000).toISOString()));
    expect(streamed.length).toBe(count);
    expect((await broker.worker("E")).model_config.current).toEqual({ model: "opus", effort: "high" });
    broker.connected.delete("E");
    await sql`DELETE FROM model_config_desired WHERE actor='E'`;
    await sql`DELETE FROM model_config_reports WHERE actor='E'`;
  });

  test("a socket without the capability never gets the push; a replay sends it to one that has it", async () => {
    const broker = new Broker(sql, auth);
    await sql`DELETE FROM actor_sessions WHERE actor='E'`;
    await broker.reportModelConfig("E", report({ model: "pro", effort: null }));
    const plain = fakeSocket("E", crypto.randomUUID(), "codex-worker");
    plain.data.replaying = false;
    broker.connected.set("E", plain as any);
    await broker.setModelConfig("E", { model: "opus", effort: null });
    expect(plain.sent).toEqual([]);
    broker.connected.delete("E");
    const capable = fakeSocket("E", crypto.randomUUID(), "gemini-worker", ["usage-refresh", "model-config"]);
    await broker.opened(capable as any);
    expect(capable.sent.filter(event => event.kind === "model_config"))
      .toEqual([{ kind: "model_config", model: "opus", effort: null, request_id: expect.any(String) }]);
    await broker.closed(capable as any);
    await sql`DELETE FROM model_config_desired WHERE actor='E'`;
    await sql`DELETE FROM model_config_reports WHERE actor='E'`;
  });
});

describe("usage windows marked limiting: false", () => {
  test("parseUsage keeps limiting only when sent and rejects a non-boolean", async () => {
    const { parseUsage } = await import("./usage");
    const window = { id: "w", label: "W", used_percent: 100, resets_at: null, window_minutes: 300 };
    const body = (extra: any) => ({ source: "gemini", observed_at: new Date().toISOString(), windows: [{ ...window, ...extra }] });
    expect(parseUsage(body({})).data.windows[0]).toEqual(window);
    expect(parseUsage(body({ limiting: false })).data.windows[0]).toEqual({ ...window, limiting: false });
    expect(parseUsage(body({ limiting: true })).data.windows[0].limiting).toBe(true);
    expect(() => parseUsage(body({ limiting: "no" }))).toThrow("Invalid usage field: windows[0].limiting");
  });

  test("a family not in use only warns; the family in use at 100% blocks until its reset", async () => {
    const { availability } = await import("./availability");
    const now = Date.parse("2026-12-04T05:00:00Z");
    const iso = (ms: number) => new Date(ms).toISOString();
    const usage = (windows: any[]) => ({ source: "gemini" as const, plan: null, windows, spend: null, tokens: null, blocked: null,
      observed_at: iso(now - 60_000), received_at: iso(now - 60_000) });
    const w = (id: string, used: number, limiting: boolean, resets: string | null = null) =>
      ({ id, label: id, used_percent: used, resets_at: resets, window_minutes: 300, limiting });
    const up = { online: true, pinned: true };
    // Using Gemini: the Claude/GPT weekly window at 100% is not in use.
    const otherFull = availability({ ...up, usage: usage([w("gemini_five_hour", 20, true), w("other_weekly", 100, false, "2026-12-08T00:00:00Z")]) }, now);
    expect(otherFull).toMatchObject({ available: true, kind: "ok", warnings: ["other_weekly 100% (not in use) until 2026-12-08T00:00Z"] });
    // The family in use at 100%: blocked until its reset, and available again after it.
    const geminiFull = usage([w("gemini_five_hour", 100, true, "2026-12-04T06:00:00Z"), w("other_weekly", 100, false)]);
    expect(availability({ ...up, usage: geminiFull }, now))
      .toMatchObject({ available: false, kind: "quota", until: "2026-12-04T06:00:00Z", reason: "quota gemini_five_hour 100% until 2026-12-04T06:00Z" });
    expect(availability({ ...up, usage: geminiFull }, Date.parse("2026-12-04T06:00:01Z")).available).toBe(true);
    // After a switch to Claude/GPT the flags flip: now the other family limits.
    const switched = usage([w("gemini_five_hour", 100, false, "2026-12-04T06:00:00Z"), w("other_weekly", 100, true)]);
    expect(availability({ ...up, usage: switched }, now)).toMatchObject({ available: false, kind: "quota", reason: "quota other_weekly 100%" });
    // Without the flag a window limits, as before.
    expect(availability({ ...up, usage: usage([{ id: "primary", label: "p", used_percent: 100, resets_at: null, window_minutes: 300 }]) }, now).available).toBe(false);
  });
});


test("a clean stop survives broker reconstruction: state stopped, no offline alarm until a fresh pin", async () => {
  await sql`DELETE FROM actor_sessions WHERE actor='F'`;
  const old = crypto.randomUUID();
  const broker = new Broker(sql, auth);
  await broker.pin("F", old, "claude");
  await broker.dispatch({ actor: "A" }, "assign_task", { id: "release-notification", worker: "F", body: "queued", force: true });
  await broker.releaseSession("F", old, "stop");

  const next = new Broker(sql, auth);
  expect(await next.worker("F")).toMatchObject({ online: false, session: null });
  await expect(next.pin("F", old, "claude")).rejects.toMatchObject({ status: 409, message: "session ended" });
  // Requests admitted earlier still have to check the pin before operating.
  await expect(next.dispatch({ actor: "F" }, "claim_task", { id: "release-notification" }, old))
    .rejects.toMatchObject({ status: 409, message: "session ended" });
  expect((await sql`SELECT status FROM tickets WHERE id='release-notification'`)[0].status).toBe("queued");

  const notices: string[] = [];
  // The broker (next) started now; the notifier's scans run 2 min later, past the 1 min threshold.
  const notifier = new Notifier({ sql, broker: next, publicUrl: null,
    now: () => Date.now() + 120_000, startedAt: Date.now(),
    settings: async () => normalizeNotifySettings({ events: { worker_offline: { enabled: true, minutes: 1 } } }),
    deliver: async notice => { notices.push(notice.key); return { sent: 1, failed: 0 }; },
  });
  await notifier.tick();
  expect(notices.some(key => key.startsWith("offline:F:"))).toBe(false);
  const fresh = crypto.randomUUID();
  await next.pin("F", fresh, "claude");
  await notifier.tick();
  expect(notices.some(key => key.startsWith("offline:F:"))).toBe(true);
  await expect(next.pin("F", old, "claude")).rejects.toMatchObject({ status: 409, message: "session ended" });
});

describe("reassign_task and cancel_task (in process)", () => {
  test("a reassignment pushes 'assigned' to the new worker only, after commit; a rolled-back batch pushes nothing", async () => {
    const broker = new Broker(sql, auth);
    const sockets = Object.fromEntries(["A", "E", "F"].map(actor => [actor, fakeSocket(actor)]));
    for (const [actor, ws] of Object.entries(sockets)) {
      broker.connected.set(actor, ws as any);
      await broker.opened(ws as any);
    }
    const id = `g10-${crypto.randomUUID().slice(0, 8)}`;
    await broker.dispatch({ actor: "A" }, "assign_task", { id, worker: "E", body: "x" });
    await broker.dispatch({ actor: "A" }, "reassign_task", { id, worker: "F" });
    expect(sockets.F.sent.filter(e => e.id === id)).toEqual([{ id, worker: "F", status: "queued", kind: "assigned" }]);
    expect(sockets.E.sent.filter(e => e.id === id)).toEqual([{ id, worker: "E", status: "queued", kind: "assigned" }]);
    // A batch whose second call fails: no push, nothing changed.
    const other = `${id}-b`;
    await broker.dispatch({ actor: "A" }, "assign_task", { id: other, worker: "E", body: "y" });
    await expect(broker.dispatch({ actor: "A" }, "execute", { code:
      `ticket.call("reassign_task", {id: "${other}", worker: "F"}); ticket.call("cancel_task", {id: "${other}-missing", reason: "x"})` }))
      .rejects.toThrow("Ticket not found");
    expect(sockets.F.sent.some(e => e.id === other)).toBe(false);
    expect((await sql`SELECT worker FROM tickets WHERE id=${other}`)[0].worker).toBe("E");
    // A cancel pushes nothing to anyone (no result for A).
    const before = Object.fromEntries(Object.entries(sockets).map(([actor, ws]) => [actor, ws.sent.length]));
    await broker.dispatch({ actor: "A" }, "cancel_task", { id: other, reason: "not needed" });
    expect(Object.fromEntries(Object.entries(sockets).map(([actor, ws]) => [actor, ws.sent.length]))).toEqual(before);
    for (const [actor, ws] of Object.entries(sockets)) {
      ws.close(1000);
      broker.connected.delete(actor);
    }
  });
});

describe("g10/c review fixes", () => {
  /** Wait until `n` lock requests are waiting (an advisory lock or a row lock). */
  async function waiting(n: number, what: string) {
    await until(async () => {
      // This database's waits only: other test processes (a parallel run) share the server.
      const [{ count }] = await sql`SELECT count(*)::int AS count FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE NOT l.granted AND a.datname = current_database()`;
      return count >= n;
    }, what);
  }
  /** An open transaction on its own reserved connection; commit() ends it. */
  async function holder() {
    const conn = await sql.reserve();
    await conn`BEGIN`;
    return { conn, async commit() { await conn`COMMIT`; conn.release(); } };
  }
  const LEASE_LOCK = 7210364115;
  const fresh = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;

  test("finding 1: only a release with reason 'stop' marks stopped; a crash release (or none given) stays offline and alerts", async () => {
    await sql`DELETE FROM actor_sessions WHERE actor='E'`;
    await sql`DELETE FROM released_sessions WHERE actor='E'`;
    const broker = new Broker(sql, auth);
    const crash = crypto.randomUUID();
    await broker.pin("E", crash, "codex");
    const ticket = fresh("r1");
    await broker.dispatch({ actor: "A" }, "assign_task", { id: ticket, worker: "E", body: "queued", force: true });
    await broker.releaseSession("E", crash, "crash");
    // The pin is gone (a restart needs no reset) but the state is offline, not stopped.
    expect(await broker.worker("E")).toMatchObject({ online: false, session: null, state: "offline", stopped_at: null });
    expect((await sql`SELECT stopped FROM released_sessions WHERE actor='E' AND session_id=${crash}`)[0].stopped).toBe(false);
    await expect(broker.pin("E", crash, "codex")).rejects.toMatchObject({ status: 409, message: "session ended" });
    const notices: string[] = [];
    const notifier = new Notifier({ sql, broker, publicUrl: null, now: () => Date.now() + 120_000, startedAt: Date.now() - 600_000,
      settings: async () => normalizeNotifySettings({ events: { worker_offline: { enabled: true, minutes: 1 } } }),
      deliver: async notice => { notices.push(notice.key); return { sent: 1, failed: 0 }; } });
    await notifier.tick();
    expect(notices.some(key => key.startsWith("offline:E:"))).toBe(true);
    // A release that names no reason counts as a crash too.
    const unnamed = crypto.randomUUID();
    await broker.pin("E", unnamed, "codex");
    await broker.releaseSession("E", unnamed);
    expect(await broker.worker("E")).toMatchObject({ state: "offline", stopped_at: null });
    // A deliberate stop: stopped.
    const clean = crypto.randomUUID();
    await broker.pin("E", clean, "codex");
    await broker.releaseSession("E", clean, "stop");
    expect(await broker.worker("E")).toMatchObject({ state: "stopped" });
    await broker.dispatch({ actor: "A" }, "cancel_task", { id: ticket, reason: "test done" });
  });

  test("finding 2: an assign_task retry that races a reassignment does not touch the moved lease", async () => {
    const broker = new Broker(sql, auth);
    const own = fresh("r2-own"), moved = fresh("r2-moved");
    // E holds own (e/**); moved (m/**) is queued for E too.
    await broker.dispatch({ actor: "A" }, "assign_task", { id: own, worker: "E", body: "own", paths: [`${own}/**`], force: true });
    await broker.dispatch({ actor: "A" }, "assign_task", { id: moved, worker: "E", body: "moved", paths: [`${moved}/**`], force: true });
    // A reassignment of `moved` to F holds the lease lock while A retries the assignment to E with more paths.
    const reassign = await holder();
    await reassign.conn`SELECT pg_advisory_xact_lock(${LEASE_LOCK})`;
    const retry = broker.dispatch({ actor: "A" }, "assign_task",
      { id: moved, worker: "E", body: "moved", paths: [`${moved}/**`, `${own}/**`] });
    const settled = retry.then(() => "ok", error => error);
    await waiting(1, "the retry waits for the lease lock");
    await reassign.conn`UPDATE tickets SET worker='F' WHERE id=${moved}`;
    await reassign.conn`UPDATE ticket_leases SET actor='F' WHERE ticket_id=${moved}`;
    await reassign.commit();
    const outcome = await settled;
    expect(outcome).toMatchObject({ status: 409 });
    // F's lease keeps its paths: no overlap with E's own lease was written.
    expect((await sql`SELECT actor, paths FROM ticket_leases WHERE ticket_id=${moved}`)[0]).toEqual({ actor: "F", paths: [`${moved}/**`] });
    for (const id of [own, moved]) await broker.dispatch({ actor: "A" }, "cancel_task", { id, reason: "test done" });
  });

  test("finding 3: finish_task from the old assignee cannot finish the new worker's ticket", async () => {
    const broker = new Broker(sql, auth);
    const id = fresh("r3");
    await broker.dispatch({ actor: "A" }, "assign_task", { id, worker: "E", body: "x", force: true });
    // The reassignment to F and F's claim commit while E's finish is under way: after its lookup, before its update.
    const lookup = (broker as any).lookup.bind(broker);
    let raced = false;
    (broker as any).lookup = async (db: any, ticket: string) => {
      const row = await lookup(db, ticket);
      if (!raced && ticket === id) {
        raced = true;
        await sql`UPDATE tickets SET worker='F', status='running', claimed_at=now() WHERE id=${id}`;
      }
      return row;
    };
    const finish = broker.dispatch({ actor: "E" }, "finish_task", { id, status: "done", result: "E's stale result" })
      .then(() => "ok", error => error);
    const outcome = await finish;
    expect(outcome).toMatchObject({ status: 409 });
    expect((await sql`SELECT worker, status, result FROM tickets WHERE id=${id}`)[0]).toEqual({ worker: "F", status: "running", result: null });
    await broker.dispatch({ actor: "F" }, "finish_task", { id, status: "done", result: "ok" });
    await broker.dispatch({ actor: "A" }, "ack_result", { id });
  });

  /** A broker with E and F pinned and connected (fake sockets). */
  async function connectedPair(options: { heartbeatTimeoutMs?: number } = {}) {
    await sql`DELETE FROM actor_sessions WHERE actor IN ('E','F')`;
    const broker = new Broker(sql, auth, undefined, options);
    const sessions = { E: crypto.randomUUID(), F: crypto.randomUUID() };
    for (const actor of ["E", "F"] as const) {
      await broker.pin(actor, sessions[actor], "channel");
      broker.connected.set(actor, fakeSocket(actor, sessions[actor]) as any);
    }
    return { broker, sessions };
  }

  test("finding 5: heartbeats never overlap and time out under a DB stall", async () => {
    const { broker } = await connectedPair({ heartbeatTimeoutMs: 1500 });
    // A DB stall: the pin rows are locked. Ticks every 50 ms must not pile up statements.
    const stall = await holder();
    await stall.conn`SELECT 1 FROM actor_sessions WHERE actor IN ('E','F') FOR UPDATE`;
    const errors: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
    try {
      let ticks = 0;
      const heartbeat = broker.heartbeat.bind(broker);
      broker.heartbeat = () => { ticks++; return heartbeat(); };
      broker.startHeartbeat(50);
      await waiting(1, "the heartbeat to wait on the row lock");
      await until(() => ticks >= 3, "more heartbeat ticks while the first is stalled");
      // Observed on a separate pool: overlapping beats would take every connection of the broker's.
      const observer = connect(dbUrl, 1);
      const [{ count }] = await observer`SELECT count(*)::int AS count FROM pg_stat_activity
        WHERE query LIKE '%UPDATE actor_sessions s SET last_seen_at%' AND state = 'active' AND pid <> pg_backend_pid()
          AND datname = current_database()`; // other test processes' brokers share the server
      await observer.close();
      expect(count).toBe(1);
      // The statement timeout ends the stalled beat.
      await until(() => errors.some(line => line.includes("heartbeat failed")), "the stalled heartbeat times out", 4000);
    } finally {
      console.error = original;
      broker.stopHeartbeat();
      await stall.commit();
    }
    broker.connected.clear();
  }, 15000);

  test("finding 5: a pin transaction that started before a heartbeat does not move last_seen back", async () => {
    const { broker, sessions } = await connectedPair();
    // An out-of-process writer (rename-actor) holds E's session lock. Since the write queue, the
    // heartbeat cannot run while the pin's job waits: it queues behind it and runs after it.
    const gate = await holder();
    await gate.conn`SELECT pg_advisory_xact_lock(7210364, hashtext('E'))`;
    // A pin that goes through the queue: from a process that has not pinned E yet (the first
    // request after a restart; requests of a session this process pinned queue no pin write).
    const restarted = new Broker(sql, auth, undefined, { queue: broker.queue });
    const pin = restarted.pin("E", sessions.E, "channel");
    await waiting(1, "the pin waits for the session lock");
    const beat = broker.heartbeat();
    await until(() => broker.queue.depth === 1, "the heartbeat waits in the queue");
    await gate.commit();
    await pin;
    expect(await beat).toBe(2);
    const [{ last_seen_at: after }] = await sql`SELECT last_seen_at FROM actor_sessions WHERE actor='E'`;
    const [{ last_seen_at: f }] = await sql`SELECT last_seen_at FROM actor_sessions WHERE actor='F'`;
    // The beat committed last and set both pins; nothing moved E's back.
    expect(after.getTime()).toBe(f.getTime());
    expect(broker.queue.stats().retries).toBe(0);
    broker.connected.clear();
  });

  test("finding 5: a late disconnect write records the disconnect's time and never moves last_seen back", async () => {
    const { broker, sessions } = await connectedPair();
    const late = await holder();
    await late.conn`SELECT 1 FROM actor_sessions WHERE actor='F' FOR UPDATE`;
    // A heartbeat stalls on the locked row; F's disconnect is queued behind it.
    const beat = broker.heartbeat().catch(() => 0);
    await waiting(1, "the heartbeat waits");
    const ws = broker.connected.get("F")!;
    const [{ now: closedAt }] = await sql`SELECT now() AS now`;
    const closed = broker.closed(ws as any);
    await until(() => (broker.presencePendingMs("F") ?? 0) >= 1500, "the disconnect to remain queued past the timestamp tolerance");
    await late.commit();
    await beat;
    await closed;
    const [{ last_seen_at: f }] = await sql`SELECT last_seen_at FROM actor_sessions WHERE actor='F'`;
    expect(f.getTime() - closedAt.getTime()).toBeLessThan(1000);
    // Never backwards: a later stored last_seen stays.
    const ahead = new Date(Date.now() + 3_600_000);
    await sql`UPDATE actor_sessions SET last_seen_at=${ahead} WHERE actor='F'`;
    broker.connected.set("F", fakeSocket("F", sessions.F) as any);
    await broker.closed(broker.connected.get("F") as any);
    expect((await sql`SELECT last_seen_at FROM actor_sessions WHERE actor='F'`)[0].last_seen_at.getTime()).toBe(ahead.getTime());
    broker.connected.clear();
  }, 10000);

  test("finding 5: a delayed disconnect write does not fake a recovery (no back-online notice)", async () => {
    await sql`DELETE FROM actor_sessions WHERE actor='E'`;
    const broker = new Broker(sql, auth);
    const session = crypto.randomUUID();
    await broker.pin("E", session, "channel");
    const ws = fakeSocket("E", session);
    broker.connected.set("E", ws as any);
    await broker.opened(ws as any);
    const id = fresh("r5");
    await broker.dispatch({ actor: "A" }, "assign_task", { id, worker: "E", body: "x", force: true });
    await broker.heartbeat();
    const notices: string[] = [];
    let at = Date.now();
    const notifier = new Notifier({ sql, broker, publicUrl: null, now: () => at, startedAt: at - 600_000,
      settings: async () => normalizeNotifySettings({ events: { worker_offline: { enabled: true, minutes: 1 } } }),
      deliver: async notice => { notices.push(notice.key); return { sent: 1, failed: 0 }; } });
    // E disconnects while the DB stalls its row: the disconnect write is delayed.
    const stall = await holder();
    await stall.conn`SELECT 1 FROM actor_sessions WHERE actor='E' FOR UPDATE`;
    const closed = broker.closed(ws as any);
    await waiting(1, "the disconnect write waits");
    at += 120_000;
    await notifier.tick();
    await stall.commit();
    await closed;
    at += 60_000;
    await notifier.tick();
    at += 60_000;
    await notifier.tick();
    expect(notices.filter(key => key.startsWith("online:E:"))).toEqual([]);
    expect(notices.filter(key => key.startsWith("offline:E:"))).toHaveLength(1);
    await broker.dispatch({ actor: "A" }, "cancel_task", { id, reason: "test done" });
  });

  test("finding 7: /mcp presence is measured on the database clock, not the process clock", async () => {
    await sql`DELETE FROM actor_sessions WHERE actor='E'`;
    const broker = new Broker(sql, auth, undefined, { mcpActiveMs: 60_000 });
    await broker.pin("E", crypto.randomUUID(), "mcp");
    expect((await broker.worker("E")).online).toBe(true);
    // The broker's process clock runs 10 min ahead of the database's.
    const realNow = Date.now;
    Date.now = () => realNow() + 600_000;
    try {
      const fresh = new Broker(sql, auth, undefined, { mcpActiveMs: 60_000 });
      expect((await fresh.worker("E")).online).toBe(true);
      expect((await fresh.sessions()).find(s => s.actor === "E")!.online).toBe(true);
    } finally {
      Date.now = realNow;
    }
    await sql`UPDATE actor_sessions SET last_seen_at = now() - interval '2 minutes' WHERE actor='E'`;
    expect((await new Broker(sql, auth, undefined, { mcpActiveMs: 60_000 }).worker("E")).online).toBe(false);
    await sql`DELETE FROM actor_sessions WHERE actor='E'`;
  });

  test("finding 8: a batch that cancels then reassigns and a concurrent reassignment do not deadlock", async () => {
    const broker = new Broker(sql, auth);
    const x = fresh("r8x"), y = fresh("r8y");
    for (const id of [x, y]) await broker.dispatch({ actor: "A" }, "assign_task", { id, worker: "E", body: id, force: true });
    const gate = await holder();
    await gate.conn`SELECT pg_advisory_xact_lock(${LEASE_LOCK})`;
    // The reassignment of x waits for the lease lock first; then the batch cancels x and reassigns y.
    const single = broker.dispatch({ actor: "A" }, "reassign_task", { id: x, worker: "F", force: true })
      .then(() => "ok", error => error);
    await waiting(1, "the reassignment waits");
    const batch = broker.dispatch({ actor: "A" }, "execute", { code:
      `ticket.call("cancel_task", {id: "${x}", reason: "dup"}); ticket.call("reassign_task", {id: "${y}", worker: "F", force: true})` })
      .then(() => "ok", error => error);
    // Since the write queue the batch waits in the queue behind the reassignment, not on a lock.
    await until(() => broker.queue.depth === 1, "the batch waits in the write queue");
    await gate.commit();
    const outcomes = await Promise.all([single, batch]);
    for (const outcome of outcomes) expect(String(outcome?.message ?? outcome)).not.toContain("deadlock");
    expect(outcomes).toEqual(["ok", "ok"]);
    expect(broker.queue.stats().retries).toBe(0);
    const rows = await sql`SELECT id, worker, status FROM tickets WHERE id IN (${x}, ${y}) ORDER BY id`;
    expect(rows.map((r: any) => [r.id, r.worker, r.status])).toEqual([[x, "F", "cancelled"], [y, "F", "queued"]].sort());
    await broker.dispatch({ actor: "A" }, "cancel_task", { id: y, reason: "test done" });
  }, 15000);
});

describe("g11 hardening", () => {
  const fresh = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;

  // Item 1: a coordinator batch that retries two assignments (Y then X) holds Y's row lock while a
  // worker batch claims X then Y. Each side's first operation runs, both wait at a barrier until
  // the other's first operation has run or queued, then take the second row.
  for (const [label, coordinatorFirst] of [["Y then X against X then Y", "y"], ["X then Y against Y then X", "x"]] as const) {
    test(`item 1: a coordinator retry batch (${label}) and a worker claim batch in the opposite order do not deadlock`, async () => {
      // The Code Mode budgets are wall-clock (cpuMs is wall minus database waits) and the
      // coordinator's script sits at the barrier: lift them so load cannot fail the batch. A real
      // deadlock still fails the test through Postgres' detector (40P01, a queue retry).
      const { cpuMs, wallMs } = LIMITS;
      LIMITS.cpuMs = LIMITS.wallMs = 600_000;
      try {
        const broker = new Broker(sql, auth);
        const x = fresh("g11x"), y = fresh("g11y");
        for (const id of [x, y]) await broker.dispatch({ actor: "A" }, "assign_task", { id, worker: "E", body: id, force: true });
        const [first, second] = coordinatorFirst === "y" ? [y, x] : [x, y];
        const operate = broker.operate.bind(broker);
        const started = new Set<unknown>();
        const proceed = Promise.withResolvers<void>();
        // Readiness signals, not wall-clock polls: a loaded machine may take any time to get here.
        const coordinatorRan = Promise.withResolvers<void>();
        const workerStartedOrQueued = Promise.withResolvers<void>();
        broker.operate = async (...args: Parameters<Broker["operate"]>) => {
          const result = await operate(...args);
          if (!started.has(args[0])) {
            started.add(args[0]);
            if (started.size === 1) coordinatorRan.resolve();
            if (started.size === 2) workerStartedOrQueued.resolve();
            await proceed.promise;
          }
          return result;
        };
        const run = broker.queue.run.bind(broker.queue);
        broker.queue.run = ((...args: Parameters<typeof run>) => {
          const job = run(...args);
          if (started.size > 0 && broker.queue.depth > 0) workerStartedOrQueued.resolve();
          return job;
        }) as typeof run;
        const retry = (id: string) => `ticket.call("assign_task", {id: "${id}", worker: "E", body: "${id}"})`;
        const coordinator = broker.dispatch({ actor: "A" }, "execute", { code: `${retry(first)}; ${retry(second)}` })
          .then(() => "ok", error => error);
        let worker;
        try {
          // A batch that ends before its signal fails here at once (and restores LIMITS), not at the test timeout.
          const early = (what: string) => (outcome: unknown) => { throw new Error(`${what} ended before the barrier: ${String((outcome as any)?.message ?? outcome)}`); };
          await Promise.race([coordinatorRan.promise, coordinator.then(early("the coordinator batch"))]);
          worker = broker.dispatch({ actor: "E" }, "execute", { code:
            `ticket.call("claim_task", {id: "${second}"}); ticket.call("claim_task", {id: "${first}"})` })
            .then(() => "ok", error => error);
          await Promise.race([workerStartedOrQueued.promise, worker.then(early("the worker batch"))]);
        } finally {
          proceed.resolve();
        }
        const outcomes = await Promise.all([coordinator, worker]);
        for (const outcome of outcomes) expect(String(outcome?.message ?? outcome)).not.toContain("deadlock");
        expect(outcomes).toEqual(["ok", "ok"]);
        // One writer: the batches ran one after the other, so no 40P01 and no retry.
        expect(broker.queue.stats().retries).toBe(0);
        expect(broker.queue.stats().labels.codemode_batch.count).toBe(2);
        expect((await sql`SELECT status FROM tickets WHERE id IN (${x}, ${y})`).map((r: any) => r.status)).toEqual(["running", "running"]);
        broker.operate = operate;
        broker.queue.run = run;
        for (const id of [x, y]) await broker.dispatch({ actor: "E" }, "finish_task", { id, status: "done", result: "ok" });
        for (const id of [x, y]) await broker.dispatch({ actor: "A" }, "ack_result", { id });
      } finally {
        Object.assign(LIMITS, { cpuMs, wallMs });
      }
    }, 60_000);
  }

  test("item 1: a session release (it fails the worker's running tickets) waits for a coordinator batch instead of deadlocking", async () => {
    // The batch sits at the barrier below: lift the wall-clock Code Mode budgets (restored by afterEach).
    LIMITS.cpuMs = LIMITS.wallMs = 600_000;
    await sql`DELETE FROM actor_sessions WHERE actor='E'`;
    const broker = new Broker(sql, auth);
    const session = crypto.randomUUID();
    await broker.pin("E", session, "codex");
    const x = fresh("g11rx"), y = fresh("g11ry");
    for (const id of [x, y]) {
      await broker.dispatch({ actor: "A" }, "assign_task", { id, worker: "E", body: id, force: true });
      await broker.dispatch({ actor: "E" }, "claim_task", { id });
    }
    // The batch retries y, then (after the release has started) x; the release locks every running ticket of E.
    const operate = broker.operate.bind(broker);
    const proceed = Promise.withResolvers<void>();
    let calls = 0;
    broker.operate = async (...args: Parameters<Broker["operate"]>) => {
      const result = await operate(...args);
      if (++calls === 1) await proceed.promise;
      return result;
    };
    const retry = (id: string) => `ticket.call("assign_task", {id: "${id}", worker: "E", body: "${id}"})`;
    const batch = broker.dispatch({ actor: "A" }, "execute", { code: `${retry(y)}; ${retry(x)}` }).then(() => "ok", error => error);
    let release;
    try {
      await until(() => calls > 0, "the coordinator batch to start");
      release = broker.releaseSession("E", session, "crash").then(() => "ok", error => error);
      await until(() => broker.queue.depth > 0, "session release to queue behind the batch");
    } finally {
      proceed.resolve();
    }
    const outcomes = await Promise.all([batch, release]);
    for (const outcome of outcomes) expect(String(outcome?.message ?? outcome)).not.toContain("deadlock");
    expect(outcomes).toEqual(["ok", "ok"]);
    expect(broker.queue.stats().retries).toBe(0);
    broker.operate = operate;
    for (const id of [x, y]) await broker.dispatch({ actor: "A" }, "ack_result", { id });
  }, 15000);

  test("item 5: assign_task delayed inside its transaction does not admit expired /mcp presence", async () => {
    await sql`DELETE FROM actor_sessions WHERE actor='E'`;
    const broker = new Broker(sql, auth, undefined, { mcpActiveMs: 1000 });
    await broker.pin("E", crypto.randomUUID(), "mcp");
    // The transaction starts while E is active, then waits (as on a lock) past the activity window.
    // (A pinned actor stays available either way; the recency decides whether it counts as online.)
    const [before, after] = await broker.transaction(async ctx => {
      const [first] = await (broker as any).pinRows(ctx.db, "E");
      await Bun.sleep(1300);
      const [row] = await (broker as any).pinRows(ctx.db, "E");
      return [first.mcp_recent, row.mcp_recent];
    });
    expect([before, after]).toEqual([true, false]);
    await sql`DELETE FROM actor_sessions WHERE actor='E'`;
  });

  test("item 3: a disconnect write blocked on its row times out, so the presence chain is not pending forever", async () => {
    await sql`DELETE FROM actor_sessions WHERE actor='E'`;
    const broker = new Broker(sql, auth, undefined, { heartbeatTimeoutMs: 300 });
    const session = crypto.randomUUID();
    await broker.pin("E", session, "channel");
    const ws = fakeSocket("E", session);
    broker.connected.set("E", ws as any);
    const conn = await sql.reserve();
    await conn`BEGIN`;
    await conn`SELECT 1 FROM actor_sessions WHERE actor='E' FOR UPDATE`;
    const errors: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
    try {
      const closed = broker.closed(ws as any);
      expect(broker.presencePending("E")).toBe(true);
      await until(() => !broker.presencePending("E"), "the blocked disconnect write times out", 3000);
      await closed;
      expect(errors.some(line => line.includes("presence failed"))).toBe(true);
    } finally {
      console.error = original;
      await conn`ROLLBACK`;
      conn.release();
    }
  }, 10000);

  test("round 2 item 2: the presence sequence moves at the start of each last_seen write, and not for a disconnected actor", async () => {
    await sql`DELETE FROM actor_sessions WHERE actor IN ('E','F')`;
    const broker = new Broker(sql, auth);
    const session = crypto.randomUUID();
    expect(broker.presenceSeq("E")).toBe(0);
    await broker.pin("E", session, "channel");
    expect(broker.presenceSeq("E")).toBe(1);
    const ws = fakeSocket("E", session);
    broker.connected.set("E", ws as any);
    const opened = broker.opened(ws as any);
    expect(broker.presenceSeq("E")).toBe(2); // counted when the connect write is queued, before it runs
    await opened;
    await broker.heartbeat();
    expect(broker.presenceSeq("E")).toBe(3);
    const closed = broker.closed(ws as any);
    expect(broker.presenceSeq("E")).toBe(4);
    await closed;
    // Disconnected: heartbeats (for other actors) and time do not move it.
    await broker.pin("F", crypto.randomUUID(), "channel");
    broker.connected.set("F", fakeSocket("F") as any);
    await broker.heartbeat();
    expect(broker.presenceSeq("E")).toBe(4);
    // Seen again (a pin's request): it moves.
    await broker.pin("E", session, "channel");
    expect(broker.presenceSeq("E")).toBe(5);
    broker.connected.delete("F");
  });
});
