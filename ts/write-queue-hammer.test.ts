// Goal 11: the single write queue wired into the broker. A hammer of concurrent clients (no 40P01,
// no retries, no lost update, FIFO per caller), the pool stall of 37fcc8f, afterCommit delivery,
// shutdown draining (503 afterwards), the stats endpoints and the metrics line. Its own database.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth, RequestError, SignInLimiter, provision } from "./auth";
import { CodeEngine, LIMITS } from "./code-mode";
import { Broker, MCP_TOUCH_MS, PIN_TOUCH_MS, type Watcher, writeQueueMetricsLine } from "./core";
import { Dashboard } from "./dashboard";
import { connect, migrate, type Sql } from "./db";
import { OAuthServer, PublicWriteGate } from "./oauth";
import { TelegramService } from "./telegram";
import { createTestDatabase, dropTestDatabase, startBroker } from "./testing";
import { WriteQueue, WriteQueueFull, type WriteQueueStats } from "./write-queue";

const dir = mkdtempSync(join(tmpdir(), "ticket-wq-wire-"));
const keys = join(dir, "keys");
const WORKERS = ["B", "C", "D", "E", "F"] as const;
let dbUrl = "";
let sql: Sql;
let auth: Auth;
let tokenA = "";

beforeAll(async () => {
  provision(keys, [...WORKERS], false);
  tokenA = readFileSync(join(keys, "A.token"), "utf8").trim();
  auth = new Auth(keys);
  dbUrl = await createTestDatabase("wqwire");
  sql = connect(dbUrl, 10);
  await migrate(sql);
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

async function until(fn: () => unknown, what: string, ms = 5000) {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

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

describe("the write queue under load", () => {
  test("T8: cold and hot /v1 and /mcp sessions read through a 1000-deep queue", async () => {
    const seed = new Broker(sql, auth);
    const clients = ["A", ...WORKERS].map((actor, i) => {
      const mcp = i % 2 === 0;
      return { actor, mcp, cold: i < 3, session: mcp ? "mcp:static" : crypto.randomUUID(),
        ticket: fresh(`read-${actor}`), token: readFileSync(join(keys, `${actor}.token`), "utf8").trim() };
    });
    for (const c of clients) {
      await seed.resetSession(c.actor);
      await seed.pin(c.actor, c.session, c.mcp ? "mcp" : "channel");
      await seed.dispatch(A, "assign_task", { id: c.ticket, worker: c.actor === "A" ? "B" : c.actor, body: c.ticket, force: true });
    }
    await seed.settle();

    // The child starts with empty caches and serves the production routes. The preload only
    // supplies queue controls, reached through an already-warm /v1 session. T8 uses one
    // session per actor, so each queued pin's caller identifies its session.
    const preload = join(dir, "t8-queue.ts");
    writeFileSync(preload, `
      import { Broker } from ${JSON.stringify(join(import.meta.dir, "core.ts"))};
      const dispatch = Broker.prototype.dispatch;
      let unblock, pending;
      Broker.prototype.dispatch = async function (identity, op, ...args) {
        if (op === "test_queue_hold") {
          const { limit } = this.queue.stats();
          const held = new Promise(resolve => { unblock = resolve; });
          let started;
          const running = new Promise(resolve => { started = resolve; });
          const blocker = this.queue.run("t8_blocker", "test", () => {
            started();
            return held;
          });
          await Promise.race([running, blocker]);
          const fillers = Array.from({ length: limit - (args[0].reserve ?? 0) },
            () => this.queue.run("t8_filler", "test", async () => {}));
          pending = Promise.allSettled([blocker, ...fillers]);
          return this.queue.stats();
        }
        if (op === "test_queue_unblock") {
          unblock();
          const results = await pending;
          // The notifier can still be writing after the fixture's jobs settle.
          const deadline = performance.now() + 5_000;
          let stats = this.queue.stats();
          while ((stats.depth > 0 || stats.running !== null) && performance.now() < deadline) {
            await Bun.sleep(10);
            stats = this.queue.stats();
          }
          return { failures: results.filter(r => r.status === "rejected").map(r => String(r.reason)),
            stats };
        }
        if (op === "test_queue_stats") {
          const pinCallers = this.queue.pending.slice(this.queue.head)
            .filter(job => job.label === "pin").map(job => job.caller);
          return { ...this.queue.stats(), pinCallers };
        }
        return dispatch.call(this, identity, op, ...args);
      };
    `);
    const server = await startBroker(keys, dbUrl, dir, [], { BUN_OPTIONS: `--preload=${preload}` });
    const call = async (c: typeof clients[number], op: string, args: Record<string, unknown>, signal = AbortSignal.timeout(10_000)) => {
      const response = await fetch(server.base + (c.mcp ? "/mcp" : "/v1/tools/" + op), {
        method: "POST", signal,
        headers: { authorization: `Bearer ${c.token}`, "content-type": "application/json",
          "x-ticket-session": c.session },
        body: JSON.stringify(c.mcp ? { jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: op, arguments: args } } : args),
      });
      return { status: response.status, body: await response.json() as any };
    };
    const read = async (c: typeof clients[number], op: string, args: Record<string, unknown>, signal?: AbortSignal) => {
      const { status, body } = await call(c, op, args, signal);
      const label = `${c.cold ? "cold" : "hot"} ${c.actor} ${c.mcp ? "/mcp" : "/v1"} ${op}`;
      if (status !== 200 || (c.mcp && (body.error || body.result?.isError || !body.result?.structuredContent))) {
        throw new Error(`${label}: HTTP ${status} ${JSON.stringify(body)}`);
      }
      const result = c.mcp ? body.result.structuredContent : body;
      if (op === "get_task" ? result?.id !== c.ticket
        : !Array.isArray(op === "list_tasks" ? result?.tasks : result?.workers)) {
        throw new Error(`${label}: unexpected result ${JSON.stringify(result)}`);
      }
    };
    const active = clients.filter(c => c.actor !== "F");
    const controller = clients[3]; // D, a hot /v1 session.
    const released = clients[5]; // F, a hot /v1 session.
    const queueStats = async (op: string, args: Record<string, unknown> = {}) => {
      const response = await call(controller, op, args, AbortSignal.timeout(20_000));
      expect(response.status).toBe(200);
      return response.body;
    };
    const assertPinSample = (pinCallers: string[]) => {
      expect([...new Set(pinCallers)].sort()).toEqual([...pinCallers].sort());
    };
    try {
      for (const c of clients.filter(c => !c.cold)) await read(c, "list_tasks", { limit: 1 });
      const full: WriteQueueStats = await queueStats("test_queue_hold");
      let drained: { failures: string[]; stats: WriteQueueStats };
      try {
        expect([full.limit, full.depth, full.running?.label]).toEqual([1000, 1000, "t8_blocker"]);
        const signal = AbortSignal.timeout(15_000);
        const latencies: number[] = [];
        const readers = clients.map(async c => {
          const ops = ["list_tasks", "get_task", ...(c.actor === "A" ? ["list_workers"] : [])];
          for (const i of range(200)) {
            const op = ops[i % ops.length];
            const started = performance.now();
            await read(c, op, op === "list_tasks" ? { limit: 5 } : op === "get_task" ? { id: c.ticket } : {}, signal);
            latencies.push(performance.now() - started);
          }
        });
        const writes = range(50).map(async () => {
          const { status, body } = await call(controller, "claim_task", { id: controller.ticket }, signal);
          expect([status, body.error]).toEqual([503, new WriteQueueFull(1000).message]);
        });
        const outcomes = await Promise.allSettled([...readers, ...writes]);
        expect(outcomes.flatMap(o => o.status === "rejected" ? [message(o.reason)] : [])).toEqual([]);
        expect(latencies).toHaveLength(1200);
        latencies.sort((a, b) => a - b);
        expect(latencies[Math.ceil(latencies.length * 0.95) - 1]).toBeLessThan(1000);

        // A separate broker commits the release while the tested queue stays full.
        expect(await seed.releaseSession(released.actor, released.session, "stop")).toEqual({ released: true });
        const ended = await call(released, "list_tasks", { limit: 1 });
        expect([ended.status, ended.body.error]).toEqual([409, "session ended"]);
        const after: WriteQueueStats & { pinCallers: string[] } = await queueStats("test_queue_stats");
        assertPinSample(after.pinCallers);
        expect([after.depth, after.running?.label, after.retries]).toEqual([1000, "t8_blocker", 0]);
      } finally {
        drained = await queueStats("test_queue_unblock");
      }
      expect(drained.failures).toEqual([]);
      expect([drained.stats.depth, drained.stats.running, drained.stats.retries]).toEqual([0, null, 0]);
      expect(drained.stats.labels.t8_filler.count).toBe(1000);

      const actors = active.map(c => c.actor);
      const sightings = async (): Promise<{ actor: string; session_id: string; last_seen_at: Date }[]> =>
        await sql`SELECT actor, session_id, last_seen_at FROM actor_sessions WHERE actor=ANY(${actors}) ORDER BY actor`;
      const before = await sightings();
      const advanced = (rows: Awaited<ReturnType<typeof sightings>>, c: typeof clients[number]) => {
        const previous = before.find(row => row.actor === c.actor && row.session_id === c.session);
        const current = rows.find(row => row.actor === c.actor && row.session_id === c.session);
        return previous !== undefined && current !== undefined && current.last_seen_at > previous.last_seen_at;
      };

      // The full queue refused the cold reads' background pins. Leave room for duplicate
      // submissions in this hold so coalescing can be observed without saturation masking it.
      const cold = active.filter(c => c.cold);
      await queueStats("test_queue_hold", { reserve: 2 * cold.length });
      try {
        const outcomes = await Promise.allSettled(cold.flatMap(c =>
          range(4).map(() => read(c, "list_tasks", { limit: 1 }))));
        expect(outcomes.flatMap(o => o.status === "rejected" ? [message(o.reason)] : [])).toEqual([]);
        const held: WriteQueueStats & { pinCallers: string[] } = await queueStats("test_queue_stats");
        expect(held.running?.label).toBe("t8_blocker");
        assertPinSample(held.pinCallers);
        expect(held.pinCallers.sort()).toEqual(cold.map(c => c.actor).sort());
      } finally {
        drained = await queueStats("test_queue_unblock");
      }
      expect(drained.failures).toEqual([]);
      expect([drained.stats.depth, drained.stats.running, drained.stats.retries]).toEqual([0, null, 0]);
      const afterPins = await sightings();
      expect(cold.filter(c => !advanced(afterPins, c)).map(c => c.actor)).toEqual([]);

      // The next read after the normal touch window refreshes the other live sessions.
      await Bun.sleep(Math.max(PIN_TOUCH_MS, MCP_TOUCH_MS));
      await Promise.all(active.map(c => read(c, "list_tasks", { limit: 1 })));
      await until(async () => {
        const after = await sightings();
        return after.length === active.length && active.every(c => advanced(after, c));
      }, "every live session's last_seen_at to advance");
      const final: WriteQueueStats = await queueStats("test_queue_stats");
      expect(final.retries).toBe(0);
    } finally {
      await server.stop();
      for (const c of clients) await seed.resetSession(c.actor);
      await seed.settle();
    }
  }, 58_000);

  test("hammer: assign + retry, reassign, cancel, claim + finish, clashing batches, presence and heartbeats", async () => {
    const pool = connect(dbUrl, 10);
    const broker = new Broker(pool, auth, new CodeEngine(4));
    const body = (id: string) => `body ${id}`;
    const assign = (id: string, worker: string) => broker.dispatch(A, "assign_task", { id, worker, body: body(id), force: true });
    const execute = (actor: string, code: string) => broker.dispatch({ actor }, "execute", { code });
    const call = (op: string, args: Record<string, unknown>) => `ticket.call(${JSON.stringify(op)}, ${JSON.stringify(args)});`;
    const run = fresh("h");
    const id = (name: string) => `${run}-${name}`;

    // Set up (one after the other): R (B's, to move to C), X (D's, to cancel), W (E's, to claim and
    // finish) and P (pairs of F's, claimed and finished in batches against coordinator retries).
    const R = range(6).map(i => id(`r${i}`)), X = range(6).map(i => id(`x${i}`)), W = range(6).map(i => id(`w${i}`));
    const P = range(4).map(i => [id(`p${i}a`), id(`p${i}b`)] as const);
    for (const t of R) await assign(t, "B");
    for (const t of X) await assign(t, "D");
    for (const t of W) await assign(t, "E");
    for (const t of P.flat()) await assign(t, "F");
    const sessions: Record<string, string> = Object.fromEntries(WORKERS.map(w => [w, crypto.randomUUID() as string]));
    for (const w of WORKERS) await broker.pin(w, sessions[w], "channel");

    // Which tickets each operation touched, in the order the operations ran.
    const ran: string[] = [];
    const operate = broker.operate.bind(broker);
    broker.operate = async (...args: Parameters<Broker["operate"]>) => {
      const callArgs = args[3] as { id?: string };
      if (typeof callArgs?.id === "string") ran.push(callArgs.id);
      return operate(...args);
    };

    const tasks: Promise<unknown>[] = [];
    // a. A FIFO client: 15 new tickets for C, each sent twice at once (the retry), none awaited.
    const fifo = range(15).map(i => id(`f${String(i).padStart(2, "0")}`));
    for (const t of fifo) tasks.push(assign(t, "C"), assign(t, "C"));
    // b. Reassign R to C; c. cancel X.
    for (const t of R) tasks.push(broker.dispatch(A, "reassign_task", { id: t, worker: "C", force: true }));
    for (const t of X) tasks.push(broker.dispatch(A, "cancel_task", { id: t, reason: "hammer" }));
    // d. E claims and finishes each of W.
    for (const t of W) {
      tasks.push((async () => {
        await broker.dispatch({ actor: "E" }, "claim_task", { id: t });
        await broker.dispatch({ actor: "E" }, "finish_task", { id: t, status: "done", result: "ok" });
      })());
    }
    // e. Batches in clashing orders: F claims a then b (and finishes b then a), while the
    //    coordinator retries b, reads list_workers, then retries a, in one batch.
    for (const [a, b] of P) {
      tasks.push((async () => {
        await execute("F", call("claim_task", { id: a }) + call("claim_task", { id: b }));
        await execute("F", call("finish_task", { id: b, status: "done", result: "ok" })
          + call("finish_task", { id: a, status: "done", result: "ok" }));
      })());
      tasks.push(execute("A", call("assign_task", { id: b, worker: "F", body: body(b), force: true })
        + call("list_workers", {}) + call("assign_task", { id: a, worker: "F", body: body(a), force: true })));
    }
    // f. Coordinator batches that create the same two new tickets in opposite orders.
    const N = range(4).map(i => [id(`n${i}`), id(`m${i}`)] as const);
    for (const [n, m] of N) {
      const one = (t: string) => call("assign_task", { id: t, worker: "D", body: body(t), force: true });
      tasks.push(execute("A", one(n) + one(m)), execute("A", one(m) + one(n)));
    }
    // g. Presence: every worker connects and disconnects five times; heartbeats run meanwhile.
    for (const w of WORKERS) {
      tasks.push((async () => {
        for (let k = 0; k < 5; k++) {
          const ws = fakeSocket(w, sessions[w]);
          broker.connected.set(w, ws as any);
          await broker.opened(ws as any);
          await broker.heartbeat();
          await broker.closed(ws as any);
        }
      })());
    }
    tasks.push((async () => { for (let k = 0; k < 10; k++) { await broker.heartbeat(); await Bun.sleep(5); } })());

    const outcomes = await Promise.allSettled(tasks);
    broker.operate = operate;
    expect(outcomes.filter(o => o.status === "rejected").map(o => message((o as PromiseRejectedResult).reason))).toEqual([]);
    const stats = broker.queue.stats();
    expect(stats.retries).toBe(0);
    expect([stats.failed, stats.timeouts, stats.rejected]).toEqual([0, 0, 0]);
    expect(stats.labels.codemode_batch.count).toBe(P.length * 3 + N.length * 2);
    expect(stats.labels.heartbeat.count).toBeGreaterThan(0);
    expect(stats.labels.presence_connect.count).toBe(WORKERS.length * 5);
    expect(stats.labels.presence_disconnect.count).toBe(WORKERS.length * 5);
    expect(await broker.queue.drain({ timeoutMs: 5000 }).then(() => "idle")).toBe("idle");
    await broker.settle();

    // Final states, and every change exactly once (no lost or doubled update).
    const all = [...fifo, ...R, ...X, ...W, ...P.flat(), ...N.flat()];
    const state = await states(all);
    const counts = await eventCounts(all);
    const expectState = (ids: readonly string[], worker: string, status: string) => {
      for (const t of ids) expect([t, state.get(t)]).toEqual([t, { worker, status }]);
    };
    expectState(fifo, "C", "queued");
    expectState(R, "C", "queued");
    expectState(X, "D", "cancelled");
    expectState(W, "E", "done");
    expectState(P.flat(), "F", "done");
    expectState(N.flat(), "D", "queued");
    for (const t of all) expect([t, counts.get(`${t}:assigned`)]).toEqual([t, 1]);
    for (const t of R) expect([t, counts.get(`${t}:ticket_reassigned`)]).toEqual([t, 1]);
    for (const t of X) expect([t, counts.get(`${t}:ticket_cancelled`)]).toEqual([t, 1]);
    for (const t of [...W, ...P.flat()]) {
      expect([t, counts.get(`${t}:claimed`), counts.get(`${t}:finished`)]).toEqual([t, 1, 1]);
    }
    // FIFO per caller: the FIFO client's operations ran in the order it sent them, and its
    // tickets were created (seq) in that order.
    const fifoSet = new Set(fifo);
    expect(ran.filter(t => fifoSet.has(t))).toEqual(fifo.flatMap(t => [t, t]));
    const created = await sql`SELECT id FROM tickets WHERE id = ANY(${fifo}) ORDER BY seq`;
    expect(created.map((r: any) => r.id)).toEqual(fifo);
    // Presence ended offline for everyone, with one audit row per connect and disconnect at most.
    for (const w of WORKERS) expect((await broker.worker(w)).online).toBe(false);
    await pool.close();
  }, 60_000);

  test("pool stall (37fcc8f): 20 concurrent coordinator and worker batches that read inside the batch finish with a pool of 4", async () => {
    const pool = connect(dbUrl, 4);
    const broker = new Broker(pool, auth, new CodeEngine(8));
    const tickets = range(10).map(i => fresh(`ps${i}`));
    const owner = (i: number) => WORKERS[i % WORKERS.length];
    for (const [i, t] of tickets.entries()) {
      await broker.dispatch(A, "assign_task", { id: t, worker: owner(i), body: t, force: true });
    }
    // This test is about the pool, not the Code Mode CPU budget. That budget counts every moment
    // a script is not waiting for its own call, including the other 19 batches' turns on the event
    // loop, so on a busy machine (a parallel test run) a batch here could exceed 100 ms. The wall
    // clock budget (2 s) still applies; the CPU budget has its own tests in code-mode.test.ts.
    const cpuMs = LIMITS.cpuMs;
    LIMITS.cpuMs = LIMITS.wallMs;
    const call = (op: string, args: Record<string, unknown>) => `ticket.call(${JSON.stringify(op)}, ${JSON.stringify(args)});`;
    const batches: Promise<unknown>[] = [];
    for (const [i, t] of tickets.entries()) {
      // The coordinator reads list_workers (the read that took a second pool connection) inside its batch.
      batches.push(broker.dispatch(A, "execute", { code: call("list_workers", {})
        + call("assign_task", { id: t, worker: owner(i), body: t, force: true }) + call("list_workers", {}) + call("list_tasks", { limit: 5 }) }));
      batches.push(broker.dispatch({ actor: owner(i) }, "execute", { code: call("list_tasks", { limit: 5 })
        + call("claim_task", { id: t }) + call("get_task", { id: t }) }));
    }
    let outcome: PromiseSettledResult<unknown>[] | "stalled";
    try {
      const all = Promise.allSettled(batches);
      outcome = await Promise.race([all, Bun.sleep(15_000).then(() => "stalled" as const)]);
    } finally { LIMITS.cpuMs = cpuMs; }
    expect(outcome).not.toBe("stalled");
    const settled = outcome as PromiseSettledResult<unknown>[];
    expect(settled.filter(o => o.status === "rejected").map(o => message((o as PromiseRejectedResult).reason))).toEqual([]);
    expect(broker.queue.stats().retries).toBe(0);
    const rows = await sql`SELECT status FROM tickets WHERE id = ANY(${tickets})`;
    expect(rows.map((r: any) => r.status)).toEqual(tickets.map(() => "running"));
    await pool.close();
  }, 30_000);
});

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
    await Bun.sleep(50);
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
    const request = new Request("http://x/api/session", { method: "POST", body: JSON.stringify({ token: tokenA }),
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
    const dashboard = new Dashboard(broker, new SignInLimiter(), false);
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
    const dashboard = new Dashboard(broker, new SignInLimiter(), false);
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
    const dashboard = new Dashboard(broker, new SignInLimiter(), false, undefined, { gate });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const busy = range(8).map(() => gate.run("register", undefined, () => held));
    const signIn = () => {
      const request = new Request("http://x/api/session", { method: "POST", body: JSON.stringify({ token: tokenA }),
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
    // A 2 s batch holds the queue.
    const batch = queue.run("codemode_batch", "A", async () => { await Bun.sleep(2000); });
    const started = performance.now();
    await broker.pin("B", session, "channel");
    const read = await broker.dispatch({ actor: "B" }, "list_tasks", { limit: 1 }, session) as any;
    expect(performance.now() - started).toBeLessThan(500);
    expect(Array.isArray(read.tasks)).toBe(true);
    // The queue is full: the pinned session still reads.
    const filler = queue.run("filler", "test", async () => {});
    expect(await full(queue)).toBe(true);
    await broker.pin("B", session, "channel");
    await broker.dispatch({ actor: "B" }, "list_tasks", { limit: 1 }, session);
    await Promise.all([batch, filler]);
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
    await Bun.sleep(250);
    // A full queue: the touch is refused (503), the request is not.
    const blocked = fillQueue(queue);
    await broker.pin("C", session, "channel");
    blocked.release();
    await blocked.done;
    expect(await seen()).toBe(first);
    await Bun.sleep(250);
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
    let blocked = fillQueue(queue);
    const releasing = broker.releaseSession("F", session, "stop");
    await Bun.sleep(300);
    blocked.release();
    expect(await releasing).toEqual({ released: true });
    await blocked.done;
    expect(await sql`SELECT 1 FROM actor_sessions WHERE actor='F'`).toHaveLength(0);
    await broker.pin("F", crypto.randomUUID(), "channel");
    blocked = fillQueue(queue);
    const resetting = broker.resetSession("F");
    await Bun.sleep(300);
    blocked.release();
    expect((await resetting).ok).toBe(true);
    await blocked.done;
    expect(await sql`SELECT 1 FROM actor_sessions WHERE actor='F'`).toHaveLength(0);
  });

  test("item 6: the post-commit pushes of two quick commits reach SSE in commit order", async () => {
    const broker = new Broker(sql, auth);
    const order: string[] = [];
    broker.subscribe((kind, data: any) => {
      if (kind === "presence" && data.id === "B") order.push("first");
      if (kind === "event" && data.kind === "sse_order_second") order.push("second");
    });
    const worker = broker.worker.bind(broker);
    // The first commit's fan-out is slow (its presence push reads the Worker).
    broker.worker = async (id: string) => { await Bun.sleep(100); return worker(id); };
    const one = broker.transaction(async ctx => { ctx.out.push({ type: "presence", actor: "B" }); }, "sse_order_1");
    const two = broker.transaction(async ctx => { await broker.event(ctx, "sse_order_second", "A", null); }, "sse_order_2");
    await Promise.all([one, two]);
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
    const broker = await startBroker(keys, db, dir, [], { TICKET_TELEGRAM_API: fake.base });
    try {
      const signIn = await fetch(`${broker.base}/api/session`, { method: "POST",
        headers: { "content-type": "application/json", "x-ticket-dashboard": "1" }, body: JSON.stringify({ token: tokenA }) });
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
