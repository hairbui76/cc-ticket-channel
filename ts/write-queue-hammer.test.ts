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
import { createTestDatabase, dropTestDatabase, startBroker, waitFor } from "./testing";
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
        if (op === "test_queue_age_touches") {
          // Advance the cache entries to the end of each window without changing either clock.
          for (const [actor, touched] of this.pinTouched) this.pinTouched.set(actor, touched - ${PIN_TOUCH_MS});
          for (const seen of this.mcpSeen.values()) seen.at -= ${MCP_TOUCH_MS};
          return {};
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
      await queueStats("test_queue_age_touches");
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
});
