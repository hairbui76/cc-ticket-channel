// Split from write-queue-hammer.test.ts so test:full shards balance: the hammer and the pool stall.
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
