// Split from write-queue-hammer.test.ts so test:full shards balance: afterCommit, shutdown, stats, wiring reviews.
// Goal 11: the single write queue wired into the broker. A hammer of concurrent clients (no 40P01,
// no retries, no lost update, FIFO per caller), the pool stall of 37fcc8f, afterCommit delivery,
// shutdown draining (503 afterwards), the stats endpoints and the metrics line. Its own database.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth, RequestError, SignInLimiter, provision } from "./auth";
import { PasswordLimiter } from "./password-limiter";
import { CodeEngine, LIMITS } from "./code-mode";
import { Broker, MCP_TOUCH_MS, PIN_TOUCH_MS, type Watcher, writeQueueMetricsLine } from "./core";
import { Dashboard } from "./dashboard";
import { connect, migrate, type Sql } from "./db";
import { OAuthServer, PublicWriteGate } from "./oauth";
import { TelegramService } from "./telegram";
import { addAdmin, createTestDatabase, dropTestDatabase, provisionAdmin, startBroker, waitFor } from "./testing";
import { WriteQueue, WriteQueueFull, type WriteQueueStats } from "./write-queue";

const dir = mkdtempSync(join(tmpdir(), "ticket-wq-wire-"));
const keys = join(dir, "keys");
const WORKERS = ["B", "C", "D", "E", "F"] as const;
let dbUrl = "";
let sql: Sql;
let auth: Auth;
let tokenA = "";
/** The dashboard signs in as an admin with its ID and password (an admin identity, as serve loads it). */
let adminSignIn: { id: string; password: string };

beforeAll(async () => {
  provision(keys, [...WORKERS], false);
  tokenA = readFileSync(join(keys, "A.token"), "utf8").trim();
  auth = new Auth(keys);
  dbUrl = await createTestDatabase("wqwire");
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
const A = { actor: "A" };
const fresh = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
const range = (n: number) => Array.from({ length: n }, (_, i) => i);

/** A stand-in for Bun's ServerWebSocket that records what it is sent. */
function fakeSocket(actor: string, session: string = crypto.randomUUID()) {
  return {
    data: { actor, session, client: "claude-channel", account: null, capabilities: new Set<string>(), sent: new Set<number>(),
      replaying: true, backlog: [] } as Watcher,
    readyState: 1,
    sent: [] as any[],
    send(text: string) { if (this.readyState !== 1) return 0; this.sent.push(JSON.parse(text)); return text.length; },
    close() { this.readyState = 3; },
  };
}

const until = (check: () => unknown, what: string, timeoutMs = 5000) =>
  waitFor(check, what, { timeoutMs });

const message = (reason: unknown) => reason instanceof Error ? reason.message : String(reason);

async function eventCounts(ids: string[]): Promise<Map<string, number>> {
  const rows = await sql`SELECT ticket_id || ':' || kind AS key, count(*)::int AS n FROM events
    WHERE ticket_id = ANY(${ids}) GROUP BY 1`;
  return new Map(rows.map((r: any) => [r.key as string, r.n as number]));
}

async function states(ids: string[]): Promise<Map<string, { worker: string; status: string }>> {
  const rows = await sql`SELECT id, worker, status FROM tickets WHERE id = ANY(${ids})`;
  return new Map(rows.map((r: any) => [r.id as string, { worker: r.worker, status: r.status }]));
}



describe("afterCommit delivery", () => {
  test("a rolled-back batch delivers nothing", async () => {
    const broker = new Broker(sql, auth);
    const ws = fakeSocket("B");
    ws.data.replaying = false;
    broker.connected.set("B", ws as any);
    const streamed: unknown[] = [];
    broker.subscribe((kind, data) => streamed.push([kind, data]));
    const t = fresh("rb");
    const outcome: RequestError = await broker.dispatch(A, "execute", { code:
      `ticket.call("assign_task", {id: "${t}", worker: "B", body: "x", force: true}); ticket.call("ack_result", {id: "missing-${t}"})` })
      .then(() => new RequestError(200, "committed"), (error: RequestError) => error);
    expect(outcome).toBeInstanceOf(RequestError);
    expect(outcome.status).toBe(404);
    await broker.settle();
    expect(ws.sent).toEqual([]);
    expect(streamed).toEqual([]);
    expect(await sql`SELECT id FROM tickets WHERE id=${t}`).toHaveLength(0);
    broker.connected.delete("B");
  });

  test("a job retried after 40P01 delivers once", async () => {
    const broker = new Broker(sql, auth, undefined, { queue: new WriteQueue(sql, { retryJitterMs: [1, 2] }) });
    const ws = fakeSocket("B");
    ws.data.replaying = false;
    broker.connected.set("B", ws as any);
    const streamed: any[] = [];
    broker.subscribe((kind, data) => { if (kind === "event") streamed.push(data); });
    const operate = broker.operate.bind(broker);
    let attempts = 0;
    broker.operate = async (...args: Parameters<Broker["operate"]>) => {
      const result = await operate(...args);
      // The first attempt has done its work (and collected its pushes), then hits a real 40P01.
      if (++attempts === 1) {
        await args[0].db.unsafe(`DO $$ BEGIN RAISE EXCEPTION 'simulated deadlock' USING ERRCODE = '40P01'; END $$`);
      }
      return result;
    };
    const t = fresh("dl");
    await broker.dispatch(A, "assign_task", { id: t, worker: "B", body: "x", force: true });
    broker.operate = operate;
    expect(attempts).toBe(2);
    expect(broker.queue.stats().retries).toBe(1);
    expect(broker.queue.stats().labels.assign_task.retries).toBe(1);
    expect(ws.sent.filter(e => e.id === t)).toHaveLength(1);
    expect(streamed.filter(e => e.ticket_id === t && e.kind === "assigned")).toHaveLength(1);
    expect((await eventCounts([t])).get(`${t}:assigned`)).toBe(1);
    broker.connected.delete("B");
    await broker.dispatch(A, "cancel_task", { id: t, reason: "test done" });
  });
});

describe("shutdown and stats", () => {
  async function signIn(dashboard: Dashboard) {
    const request = new Request("http://x/api/session", { method: "POST", body: JSON.stringify(adminSignIn),
      headers: { "content-type": "application/json", "x-ticket-dashboard": "1" } });
    const response = (await dashboard.handle(request, new URL(request.url), fakeServer))!;
    expect(response.status).toBe(200);
    return response.headers.get("set-cookie")!.split(";")[0];
  }
  const get = (dashboard: Dashboard, path: string, cookie?: string) => {
    const request = new Request("http://x" + path, { headers: cookie ? { cookie } : {} });
    return dashboard.handle(request, new URL(request.url), fakeServer).then(r => r!);
  };

  test("drain() lets the accepted writes finish; a write after it gets 503, reads still work", async () => {
    const broker = new Broker(sql, auth);
    const dashboard = new Dashboard(broker, new PasswordLimiter(), false);
    const cookie = await signIn(dashboard);
    const ids = range(20).map(i => fresh(`dr${i}`));
    const pending = ids.map(t => broker.dispatch(A, "assign_task", { id: t, worker: "C", body: t, force: true }));
    await broker.queue.drain({ timeoutMs: 10_000 });
    await broker.settle();
    const settled = await Promise.allSettled(pending);
    expect(settled.every(o => o.status === "fulfilled")).toBe(true);
    expect(await sql`SELECT id FROM tickets WHERE id = ANY(${ids})`).toHaveLength(ids.length);
    const late: RequestError = await broker.dispatch(A, "assign_task", { id: fresh("late"), worker: "C", body: "x", force: true })
      .then(() => new RequestError(200, "accepted"), (error: RequestError) => error);
    expect(late).toBeInstanceOf(RequestError);
    expect(late.status).toBe(503);
    const request = new Request("http://x/api/tickets", { method: "POST",
      body: JSON.stringify({ id: fresh("late"), worker: "C", body: "x", force: true }),
      headers: { "content-type": "application/json", "x-ticket-dashboard": "1", cookie } });
    const response = (await dashboard.handle(request, new URL(request.url), fakeServer))!;
    expect(response.status).toBe(503);
    expect(((await broker.dispatch(A, "list_tasks", { limit: 1 })) as any).tasks).toHaveLength(1);
    expect(broker.queue.stats().closed).toBe(true);
    for (const t of ids) await sql`UPDATE tickets SET status='cancelled', acknowledged=true WHERE id=${t}`;
  });

  test("/api/info shows publicStats only; /api/write-queue and the overview's write_queue need sign-in", async () => {
    const broker = new Broker(sql, auth);
    const dashboard = new Dashboard(broker, new PasswordLimiter(), false);
    await broker.dispatch(A, "reply", { body: "hello" });
    const info = await (await get(dashboard, "/api/info")).json() as any;
    expect(Object.keys(info.write_queue).sort()).toEqual(
      ["completed", "depth", "failed", "limit", "rejected", "retries", "slow", "timeouts"]);
    expect(info.write_queue.limit).toBe(1000);
    expect(info.write_queue.completed).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(info)).not.toContain("reply");
    expect((await get(dashboard, "/api/write-queue")).status).toBe(401);
    const cookie = await signIn(dashboard);
    const full = await (await get(dashboard, "/api/write-queue", cookie)).json() as any;
    expect(full.labels.reply.count).toBe(1);
    expect(full.labels.dashboard_sign_in.count).toBe(1);
    expect(full).toHaveProperty("running");
    expect(full).toHaveProperty("maxDepth");
    const overview = await (await get(dashboard, "/api/overview", cookie)).json() as any;
    expect(overview.write_queue.labels.reply.count).toBe(1);
  });

  test("the metrics line: totals and the five slowest labels' p95, nothing while idle", () => {
    const label = (p95: number, count = 3) => ({ count, failed: 0, retries: 0, slow: 0, timeouts: 0,
      wait: { count, p50: 0, p95: 0, max: 0 }, run: { count, p50: p95, p95, max: p95 } });
    const stats = { depth: 2, maxDepth: 7, limit: 1000, completed: 40, failed: 1, retries: 0, rejected: 3, slow: 1, timeouts: 0,
      running: null, closed: false, nested: 0,
      labels: { a: label(1), b: label(9), c: label(5), d: label(7), e: label(2), f: label(3), g: label(0, 0) } };
    expect(writeQueueMetricsLine(stats, null)).toBe(
      "write-queue: depth=2 maxDepth=7 completed=40 retries=0 rejected=3 slow=1 timeouts=0 p95: b=9ms d=7ms c=5ms f=3ms e=2ms");
    const idle = { ...stats, depth: 0 };
    expect(writeQueueMetricsLine(idle, idle)).toBeNull();
    expect(writeQueueMetricsLine({ ...idle, completed: 41 }, idle)).not.toBeNull();
  });

  test("Telegram and OAuth writes are jobs of the queue they are given", async () => {
    const queue = new WriteQueue(sql);
    const telegram = new TelegramService(sql, { queue });
    await telegram.putSettings({});
    await telegram.prune();
    const oauth = new OAuthServer(sql, auth, "https://broker.example", new SignInLimiter(), queue);
    await oauth.purge();
    const labels = queue.stats().labels;
    expect([labels.telegram_settings?.count, labels.telegram_prune?.count, labels.oauth_purge?.count]).toEqual([1, 1, 1]);
  });

  test("SIGTERM under write load: every 200 is stored once, nothing is stored for a caller that saw an error, a clean exit", async () => {
    const db = await createTestDatabase("wqstop");
    const broker = await startBroker(keys, db, dir);
    try {
      const session = crypto.randomUUID();
      const headers = { authorization: `Bearer ${tokenA}`, "content-type": "application/json", "x-ticket-session": session };
      const ids = range(200).map(i => fresh(`st${i}`));
      let first!: () => void;
      const started = new Promise<void>(resolve => { first = resolve; });
      const requests = ids.map(t => fetch(`${broker.base}/v1/tools/assign_task`, { method: "POST", headers,
        body: JSON.stringify({ id: t, worker: "B", body: t, force: true }) })
        .then(async r => { first(); return { t, status: r.status }; }, () => ({ t, status: 0 })));
      await started;
      broker.child.kill("SIGTERM");
      const results = await Promise.all(requests);
      expect(await broker.child.exited).toBe(0);
      const check = connect(db, 2);
      try {
        const stored = new Set((await check`SELECT id FROM tickets`).map((r: any) => r.id));
        for (const r of results.filter(r => r.status === 200)) expect(stored.has(r.t)).toBe(true);
        expect(results.some(r => r.status === 200)).toBe(true);
        // Review round 1, item 4: a caller that saw an error (503, or a dropped connection) has no
        // write committed behind its back.
        expect(results.filter(r => r.status !== 200 && stored.has(r.t)).map(r => `${r.t}: ${r.status}`)).toEqual([]);
        const [{ n }] = await check`SELECT count(*)::int AS n FROM tickets t WHERE
          (SELECT count(*) FROM events e WHERE e.ticket_id = t.id AND e.kind = 'assigned') <> 1`;
        expect(n).toBe(0);
      } finally { await check.close(); }
    } finally {
      if (broker.child.exitCode === null) await broker.stop();
      await dropTestDatabase(db);
    }
  }, 30_000);
});

// Review round 1 of the wiring (e952ca9). Each test failed before its fix.
describe("wiring review round 1", () => {
  /** Make a limit-1 queue full: one job running until release(), one waiting. */
  function fillQueue(queue: WriteQueue) {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const running = queue.run("blocker", "test", async () => { await held; });
    const waiting = queue.run("filler", "test", async () => {});
    return { release, done: Promise.all([running, waiting]) };
  }
  const full = (queue: WriteQueue) => queue.run("probe", "test", async () => {}).then(() => false, error => error instanceof WriteQueueFull);

  test("item 1: 500 concurrent OAuth registrations while a worker finishes tickets: its writes keep their latency, none gets a 503", async () => {
    await sql`DELETE FROM oauth_clients`;
    const queue = new WriteQueue(sql, { limit: 100 });
    const broker = new Broker(sql, auth, undefined, { queue });
    const oauth = new OAuthServer(sql, auth, "https://broker.example", new SignInLimiter(), queue);
    const session = crypto.randomUUID();
    await sql`DELETE FROM actor_sessions WHERE actor='E'`;
    await broker.pin("E", session, "channel");
    const tickets = range(15).map(i => fresh(`oq${i}`));
    for (const t of tickets) await broker.dispatch(A, "assign_task", { id: t, worker: "E", body: t, force: true });
    const register = (i: number) => {
      const request = new Request("https://broker.example/oauth/register", { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://client.example/cb"] }) });
      // 500 different addresses: only the in-flight bound applies, not the per-address bucket.
      return oauth.handle(request, new URL(request.url), `198.51.${i >> 8}.${i & 255}`).then(r => r!.status);
    };
    const registrations = Promise.all(range(500).map(register));
    const latencies: number[] = [];
    const failures: string[] = [];
    for (const t of tickets) {
      for (const [op, args] of [["claim_task", { id: t }], ["finish_task", { id: t, status: "done", result: "ok" }]] as const) {
        const started = performance.now();
        await broker.dispatch({ actor: "E" }, op, args, session).catch(error => failures.push(`${op} ${t}: ${message(error)}`));
        latencies.push(performance.now() - started);
      }
    }
    const statuses = await registrations;
    expect(failures).toEqual([]);
    expect(Math.max(...latencies)).toBeLessThan(250);
    expect([...new Set(statuses)].sort()).toEqual([201, 429]);
    // At most 8 public writes in flight or waiting, plus the worker's one.
    expect(queue.stats().maxDepth).toBeLessThanOrEqual(9);
    await sql`DELETE FROM oauth_clients`;
  }, 30_000);

  test("item 1: one address gets 429 past its registration bucket, a full client table 503 without a queue job, a busy gate 429 for sign-in", async () => {
    await sql`DELETE FROM oauth_clients`;
    const queue = new WriteQueue(sql);
    const gate = new PublicWriteGate();
    const oauth = new OAuthServer(sql, auth, "https://broker.example", new SignInLimiter(), queue, gate);
    const register = (ip: string) => {
      const request = new Request("https://broker.example/oauth/register", { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://client.example/cb"] }) });
      return oauth.handle(request, new URL(request.url), ip).then(r => r!);
    };
    const statuses: number[] = [];
    for (let i = 0; i < 25; i++) statuses.push((await register("203.0.113.7")).status);
    expect(statuses.filter(s => s === 201)).toHaveLength(20);
    const limited = await register("203.0.113.7");
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await register("203.0.113.8")).status).toBe(201);
    // A full client table is answered from plain reads: no registration job (round 2: one purge job first).
    const now = Date.now();
    await sql`INSERT INTO oauth_clients(client_id,secret_digest,auth_method,redirect_uris,client_name,created_at,last_used_at)
      SELECT 'tc_fill_' || g, NULL, 'none', '["https://client.example/cb"]', NULL, ${now}, ${now} FROM generate_series(1, 500) g`;
    const jobs = queue.stats().labels.oauth_register.count;
    const capped = await register("203.0.113.9");
    expect(capped.status).toBe(503);
    expect(queue.stats().labels.oauth_register.count).toBe(jobs);
    await sql`DELETE FROM oauth_clients`;
    // Dashboard sign-in shares the gate: with 8 public writes in flight it is refused at once.
    const broker = new Broker(sql, auth, undefined, { queue });
    const dashboard = new Dashboard(broker, new PasswordLimiter(), false, undefined, { gate });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const busy = range(8).map(() => gate.run("register", undefined, () => held));
    const signIn = () => {
      const request = new Request("http://x/api/session", { method: "POST", body: JSON.stringify(adminSignIn),
        headers: { "content-type": "application/json", "x-ticket-dashboard": "1" } });
      return dashboard.handle(request, new URL(request.url), fakeServer).then(r => r!.status);
    };
    expect(await signIn()).toBe(429);
    release();
    await Promise.all(busy);
    expect(await signIn()).toBe(200);
  });

  test("item 2: a pinned session's /v1 read neither waits for nor needs the queue; a new session still pins through it", async () => {
    const queue = new WriteQueue(sql, { limit: 1 });
    const broker = new Broker(sql, auth, undefined, { queue });
    const session = crypto.randomUUID();
    await sql`DELETE FROM actor_sessions WHERE actor='B'`;
    await broker.pin("B", session, "channel");
    const pins = () => queue.stats().labels.pin?.count ?? 0;
    const before = pins();
    const batchGate = Promise.withResolvers<void>();
    const batch = queue.run("codemode_batch", "A", () => batchGate.promise);
    const readPinned = async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Pinned read waited for the held write queue")), 500);
      });
      const read = async () => {
        await broker.pin("B", session, "channel");
        return broker.dispatch({ actor: "B" }, "list_tasks", { limit: 1 }, session);
      };
      try { return await Promise.race([read(), timeout]); }
      finally { clearTimeout(timer); }
    };
    try {
      await until(() => queue.stats().running?.label === "codemode_batch", "the batch to hold the queue");
      const read = await readPinned() as { tasks?: unknown };
      expect(Array.isArray(read.tasks)).toBe(true);
      // The queue is full: the pinned session still reads.
      const filler = queue.run("filler", "test", async () => {});
      try {
        expect(await full(queue)).toBe(true);
        await readPinned();
      } finally {
        batchGate.resolve();
        await filler;
      }
    } finally {
      batchGate.resolve();
      await batch;
    }
    expect(pins()).toBe(before);
    // Another session still meets the queued pin (and its 409).
    const other: RequestError = await broker.pin("B", crypto.randomUUID(), "channel")
      .then(() => new RequestError(200, "pinned"), (error: RequestError) => error);
    expect(other.status).toBe(409);
    expect(pins()).toBe(before + 1);
  }, 10_000);

  test("item 2: last_seen still advances (one coalesced touch per interval, its 503 ignored) and presenceSeq moves", async () => {
    const queue = new WriteQueue(sql, { limit: 1 });
    const broker = new Broker(sql, auth, undefined, { queue, pinTouchMs: 200 });
    const session = crypto.randomUUID();
    await sql`DELETE FROM actor_sessions WHERE actor='C'`;
    await broker.pin("C", session, "channel");
    const seen = async () => ((await sql`SELECT last_seen_at FROM actor_sessions WHERE actor='C'`)[0].last_seen_at as Date).getTime();
    const first = await seen();
    const seq = broker.presenceSeq("C");
    const touchClock = (broker as unknown as { pinTouched: Map<string, number> }).pinTouched;
    const elapseTouchWindow = () => touchClock.set("C", performance.now() - 200);
    elapseTouchWindow();
    // A full queue: the touch is refused (503), the request is not.
    const blocked = fillQueue(queue);
    const rejected = queue.stats().rejected;
    try {
      await broker.pin("C", session, "channel");
      expect(queue.stats().rejected).toBe(rejected + 1);
    } finally {
      blocked.release();
      await blocked.done;
    }
    expect(await seen()).toBe(first);
    elapseTouchWindow();
    for (let i = 0; i < 5; i++) await broker.pin("C", session, "channel");
    expect(broker.presenceSeq("C")).toBe(seq + 6);
    await until(async () => (await seen()) > first, "the touch lands");
    expect(queue.stats().labels.pin_touch.count).toBe(1);
    expect((await broker.worker("C")).last_seen).toBe(new Date(await seen()).toISOString());
  });

  test("item 3: a delivered_at update that meets a full queue is retried: no duplicate replay, and the SSE arrives when it lands", async () => {
    const queue = new WriteQueue(sql, { limit: 1 });
    const broker = new Broker(sql, auth, undefined, { queue });
    const session = crypto.randomUUID();
    await sql`DELETE FROM actor_sessions WHERE actor='D'`;
    await sql`UPDATE messages SET delivered_at=now() WHERE peer='D' AND delivered_at IS NULL`;
    await broker.pin("D", session, "channel");
    const { message: sent } = await broker.operatorMessage("D", `hello ${fresh("m")}`, undefined);
    const streamed: any[] = [];
    broker.subscribe((kind, data: any) => { if (kind === "message" && data.id === sent.id) streamed.push(data); });
    const blocked = fillQueue(queue);
    const ws = fakeSocket("D", session);
    broker.connected.set("D", ws as any);
    await broker.opened(ws as any);
    expect(ws.sent.filter(e => e.message_id === sent.id)).toHaveLength(1);
    expect(ws.readyState).toBe(1);
    expect(streamed).toEqual([]);
    blocked.release();
    await blocked.done;
    await until(async () => (await sql`SELECT delivered_at FROM messages WHERE id=${sent.id}`)[0].delivered_at, "delivered_at lands");
    await until(() => streamed.length === 1, "the SSE message event");
    expect(streamed[0].delivered_at).not.toBeNull();
    await broker.closed(ws as any);
    const again = fakeSocket("D", session);
    broker.connected.set("D", again as any);
    await broker.opened(again as any);
    expect(again.sent.filter(e => e.message_id === sent.id)).toEqual([]);
    await broker.closed(again as any);

    // A live push (not a replay) whose delivered_at meets a full queue: the SSE follows the retry.
    const live = fakeSocket("D", session);
    live.data.replaying = false;
    broker.connected.set("D", live as any);
    const run = queue.run.bind(queue);
    let refused = 0;
    queue.run = ((label: string, caller: string, job: any) => label === "deliver" && refused++ === 0
      ? Promise.reject(new WriteQueueFull(1)) : run(label, caller, job)) as typeof queue.run;
    const { message: second } = await broker.operatorMessage("D", `again ${fresh("m")}`, undefined);
    const secondStream: any[] = [];
    broker.subscribe((kind, data: any) => { if (kind === "message" && data.id === second.id) secondStream.push(data); });
    expect(live.sent.filter(e => e.message_id === second.id)).toHaveLength(1);
    await until(() => secondStream.length === 1, "the SSE of the retried delivery");
    expect(secondStream[0].delivered_at).not.toBeNull();
    expect(refused).toBeGreaterThanOrEqual(2);
    queue.run = run as typeof queue.run;
    broker.connected.delete("D");
  });

  test("item 5: release_session and reset_session with a full queue still land (retried, not 503)", async () => {
    const queue = new WriteQueue(sql, { limit: 1 });
    const broker = new Broker(sql, auth, undefined, { queue });
    const session = crypto.randomUUID();
    await sql`DELETE FROM actor_sessions WHERE actor='F'`;
    await broker.pin("F", session, "channel");
    const retryWhileFull = async <T>(operation: () => Promise<T>) => {
      const rejected = queue.stats().rejected;
      const blocked = fillQueue(queue);
      const pending = Promise.all([operation(), blocked.done]);
      // Keep the rejection handled while waiting for the queue to observe the first attempt.
      void pending.catch(() => {});
      try {
        await until(() => queue.stats().rejected > rejected, "the full queue to refuse the first attempt", 1000);
      } finally {
        blocked.release();
        await pending;
      }
      return (await pending)[0];
    };
    expect(await retryWhileFull(() => broker.releaseSession("F", session, "stop"))).toEqual({ released: true });
    expect(await sql`SELECT 1 FROM actor_sessions WHERE actor='F'`).toHaveLength(0);
    await broker.pin("F", crypto.randomUUID(), "channel");
    expect((await retryWhileFull(() => broker.resetSession("F"))).ok).toBe(true);
    expect(await sql`SELECT 1 FROM actor_sessions WHERE actor='F'`).toHaveLength(0);
  });

  test("item 6: the post-commit pushes of two quick commits reach SSE in commit order", async () => {
    const queue = new WriteQueue(sql);
    const broker = new Broker(sql, auth, undefined, { queue });
    const order: string[] = [];
    broker.subscribe((kind, data: any) => {
      if (kind === "presence" && data.id === "B") order.push("first");
      if (kind === "event" && data.kind === "sse_order_second") order.push("second");
    });
    const worker = broker.worker.bind(broker);
    // The first commit's fan-out is slow (its presence push reads the Worker).
    const holdPresence = Promise.withResolvers<void>();
    broker.worker = async (id: string) => { await holdPresence.promise; return worker(id); };
    const one = broker.transaction(async ctx => { ctx.out.push({ type: "presence", actor: "B" }); }, "sse_order_1");
    const two = broker.transaction(async ctx => { await broker.event(ctx, "sse_order_second", "A", null); }, "sse_order_2");
    const commits = Promise.all([one, two]);
    void commits.catch(() => {});
    try {
      await until(() => queue.stats().labels.sse_order_2?.count === 1, "the second transaction to commit");
    } finally {
      holdPresence.resolve();
      await commits;
    }
    expect(order).toEqual(["first", "second"]);
  });
});

// Review round 2 of the wiring (706e9b0). Each test failed before its fix.
describe("wiring review round 2", () => {
  test("item 2: a full table of stale unused clients still admits a new registration (purged first, at most once a minute)", async () => {
    await sql`DELETE FROM oauth_clients`;
    const queue = new WriteQueue(sql);
    const oauth = new OAuthServer(sql, auth, "https://broker.example", new SignInLimiter(), queue, new PublicWriteGate());
    const register = (ip: string) => {
      const request = new Request("https://broker.example/oauth/register", { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://client.example/cb"] }) });
      return oauth.handle(request, new URL(request.url), ip).then(r => r!);
    };
    const fill = (prefix: string, at: number) => sql`INSERT INTO oauth_clients(client_id,secret_digest,auth_method,redirect_uris,client_name,created_at,last_used_at)
      SELECT ${prefix} || g, NULL, 'none', '["https://client.example/cb"]', NULL, ${at}, ${at} FROM generate_series(1, 500) g`;
    // 500 clients registered two days ago that never signed in: production purged them and admitted.
    await fill("tc_stale_", Date.now() - 2 * 24 * 3600e3);
    const admitted = await register("203.0.113.20");
    expect(admitted.status).toBe(201);
    const ids = (await sql`SELECT client_id FROM oauth_clients`).map((r: any) => r.client_id);
    expect(ids).toEqual([((await admitted.json()) as any).client_id]);
    expect(queue.stats().labels.oauth_purge.count).toBe(1);
    // Full of live clients: refused, and within the minute no second purge job is queued.
    await fill("tc_live_", Date.now());
    for (const ip of ["203.0.113.21", "203.0.113.22"]) {
      const refused = await register(ip);
      expect(refused.status).toBe(503);
      expect(Number(refused.headers.get("retry-after"))).toBeLessThanOrEqual(60);
    }
    expect(queue.stats().labels.oauth_purge.count).toBe(1);
    expect(queue.stats().labels.oauth_register.count).toBe(1);
    await sql`DELETE FROM oauth_clients`;
  });

  test("item 4: a stuck delivered_at write does not delay a later commit's response or a stop event", async () => {
    const queue = new WriteQueue(sql);
    const broker = new Broker(sql, auth, undefined, { queue });
    const run = queue.run.bind(queue);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let stuck = 0;
    // The first delivered_at write hangs (as if its job waited behind a slow one), outside any job.
    queue.run = ((label: string, caller: string, job: any) => label === "deliver" && stuck++ === 0
      ? held.then(() => run(label, caller, job)) : run(label, caller, job)) as typeof queue.run;
    const within = <T>(promise: Promise<T>, ms: number) =>
      Promise.race([promise.then(value => ({ value })), Bun.sleep(ms).then(() => "timed out" as const)]);
    const sessions = { D: crypto.randomUUID(), E: crypto.randomUUID() };
    await sql`DELETE FROM actor_sessions WHERE actor IN ('D','E')`;
    await broker.pin("D", sessions.D, "channel");
    await broker.pin("E", sessions.E, "codex");
    const t = fresh("stuck");
    await broker.dispatch(A, "assign_task", { id: t, worker: "E", body: t, force: true });
    await broker.dispatch({ actor: "E" }, "claim_task", { id: t }, sessions.E);
    const d = fakeSocket("D", sessions.D);
    d.data.replaying = false;
    const e = fakeSocket("E", sessions.E);
    e.data.client = "codex-worker";
    e.data.replaying = false;
    broker.connected.set("D", d as any);
    broker.connected.set("E", e as any);
    const streamed: any[] = [];
    broker.subscribe((kind, data: any) => { if (kind === "message") streamed.push(data); });
    try {
      const first = broker.operatorMessage("D", `stuck ${fresh("m")}`, undefined);
      await until(() => d.sent.some(m => m.kind === "message"), "the message reaches D");
      // A later commit answers at once.
      const later = await within(broker.dispatch(A, "assign_task", { id: fresh("later"), worker: "C", body: "x", force: true }), 1500);
      expect(later).not.toBe("timed out");
      // And a stop reaches the worker at once.
      const stopped = await within(broker.stop("E", t), 1500);
      expect(stopped).toEqual({ value: { ok: true, delivered: "stop" } });
      await until(() => e.sent.some(m => m.kind === "stop" && m.ticket_id === t), "the stop event", 1500);
      // The later operator message to D streams before the stuck one has landed.
      const { message: second } = await broker.operatorMessage("D", `second ${fresh("m")}`, undefined);
      expect(streamed.map(m => m.id)).toContain(second.id);
      expect(second.delivered_at).not.toBeNull();
      release();
      const { message } = await first;
      expect(message.delivered_at).not.toBeNull();
      await until(() => streamed.some(m => m.id === message.id && m.delivered_at), "the stuck message's SSE once it lands");
    } finally {
      release();
      queue.run = run as typeof queue.run;
      broker.connected.delete("D");
      broker.connected.delete("E");
      await sql`UPDATE tickets SET status='cancelled', acknowledged=true WHERE id=${t}`;
    }
  });

  test("item 6: shutdown force-closes the connections before Telegram stops, and bounds Telegram to 3 s", async () => {
    const { FakeTelegram } = await import("./testing/fake-telegram");
    const fake = new FakeTelegram();
    const botToken = `${100000 + Math.floor(Math.random() * 1e6)}:AA${crypto.randomUUID().replaceAll("-", "")}`;
    fake.addBot(botToken, 777101, "ShutdownTestBot");
    const db = await createTestDatabase("wqtg");
    await provisionAdmin(db);
    const broker = await startBroker(keys, db, dir, [], { TICKET_TELEGRAM_API: fake.base });
    try {
      const signIn = await fetch(`${broker.base}/api/session`, { method: "POST",
        headers: { "content-type": "application/json", "x-ticket-dashboard": "1" }, body: JSON.stringify(adminSignIn) });
      const cookie = signIn.headers.get("set-cookie")!.split(";")[0];
      const api = async (method: string, path: string, body?: unknown) => {
        const r = await fetch(broker.base + path, { method, headers: { cookie, "x-ticket-dashboard": "1", "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body) });
        expect(r.status).toBe(200);
        return r.json() as any;
      };
      await api("PUT", "/api/notifications/token", { token: botToken });
      const pairing = await api("POST", "/api/notifications/pairing");
      // The "connected" reply of the pairing hangs: Telegram's poll loop is busy in a send.
      fake.always.set("sendMessage", { status: 200, body: { ok: true, result: {} }, delayMs: 60_000 });
      fake.pushMessage(`/start ${new URL(pairing.url).searchParams.get("start")}`, { id: 4243, type: "private", first_name: "Owner" });
      await until(() => fake.sent().length > 0, "the connected reply is in flight", 10_000);
      const workerB = readFileSync(join(keys, "B.token"), "utf8").trim();
      const ws = new WebSocket(broker.base.replace("http:", "ws:") + "/v1/events",
        { headers: { authorization: `Bearer ${workerB}`, "x-ticket-session": crypto.randomUUID() } } as any);
      await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
      const closed = new Promise<number>(resolve => { ws.onclose = () => resolve(performance.now()); });
      const exited = broker.child.exited.then(code => ({ code, at: performance.now() }));
      const signalled = performance.now();
      broker.child.kill("SIGTERM");
      const closedAt = await Promise.race([closed, Bun.sleep(8000).then(() => Infinity)]);
      expect(closedAt - signalled).toBeLessThan(2500);
      const exit = await Promise.race([exited, Bun.sleep(10_000).then(() => ({ code: -1, at: Infinity }))]);
      expect(exit.code).toBe(0);
      expect(exit.at - signalled).toBeLessThan(6000);
    } finally {
      if (broker.child.exitCode === null) await broker.stop();
      fake.stop();
      await dropTestDatabase(db);
    }
  }, 40_000);
});
