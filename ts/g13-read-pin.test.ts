// Goal 13, read pin ticket 1 (docs/design/g13-read-pin.md, option A, as narrowed in round 1): on a
// cache miss (a /v1 session after a restart, /mcp after its touch window) a PURE READ whose pin row
// already names the session is admitted by a read on the pool, so reads neither wait for nor fail
// on a full or blocked write queue. The check admits that one request only; the queued pin it would
// have run is started in the background. Writes, WebSocket upgrades and Code Mode take the queued
// pin (409, 503) as before. T1-T7 of the design's test plan, R1-R5 for the round 1 findings. Its own
// database.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth, type Identity, RequestError, provision } from "./auth";
import { Broker, pinAccessMcp, pinAccessV1 } from "./core";
import { connect, migrate, type Sql } from "./db";
import { handleMcp } from "./mcp";
import { createTestDatabase, dropTestDatabase, startBroker, waitFor } from "./testing";
import { WriteQueue, WriteQueueBlocked, WriteQueueFull } from "./write-queue";

const dir = mkdtempSync(join(tmpdir(), "ticket-g13-pin-"));
const keys = join(dir, "keys");
let dbUrl = "";
let sql: Sql;
let auth: Auth;

beforeAll(async () => {
  provision(keys, ["B", "C", "D", "E", "F"], false);
  auth = new Auth(keys);
  dbUrl = await createTestDatabase("g13pin");
  sql = connect(dbUrl, 10);
  await migrate(sql);
}, 30_000);
afterAll(async () => {
  try {
    await sql?.close();
    if (dbUrl) await dropTestDatabase(dbUrl);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

const A = { actor: "A" };
const fresh = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;

/** Fill a limit-1 queue: one held job plus one waiting job. */
function fillQueue(queue: WriteQueue) {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const running = queue.run("blocker", "test", async () => { await held; });
  const waiting = queue.run("filler", "test", async () => {});
  return { release, done: Promise.all([running, waiting]) };
}
const isFull = (queue: WriteQueue) => queue.run("probe", "test", async () => {}).then(() => false, error => error instanceof WriteQueueFull);
const outcome = (promise: Promise<unknown>) => promise.then(() => ({ status: 200, message: "ok", error: undefined as unknown }),
  (error: unknown) => ({ status: error instanceof RequestError ? error.status : 500, message: error instanceof Error ? error.message : String(error), error }));
const pins = (queue: WriteQueue) => queue.stats().labels.pin?.count ?? 0;
const cached = (broker: Broker, actor: string) => (broker as any).pinnedSessions.get(actor) as string | undefined;
const lastSeen = async (actor: string) => ((await sql`SELECT last_seen_at FROM actor_sessions WHERE actor=${actor}`)[0].last_seen_at as Date).getTime();
const rejections = async (actor: string) => (await sql`SELECT count(*)::int AS n FROM events WHERE kind='session_rejected' AND actor=${actor}`)[0].n as number;

const until = (fn: () => unknown, what: string, ms = 5000) =>
  waitFor(fn, what, { timeoutMs: ms });

async function settlePinFixture(jobs: Promise<unknown>[]) {
  let settled = false;
  void Promise.allSettled(jobs).then(() => { settled = true; });
  await until(() => settled, "the pin fixture to drain");
}

/** A clean pin of `actor` to a new /v1 session, made by a throwaway broker (the "before restart"). */
async function pinFresh(actor: string): Promise<string> {
  await sql`DELETE FROM actor_sessions WHERE actor=${actor}`;
  await sql`DELETE FROM released_sessions WHERE actor=${actor}`;
  const session = crypto.randomUUID();
  await new Broker(sql, auth).pin(actor, session, "channel");
  return session;
}

function mcpRequest(method: string, params: Record<string, unknown> = {}) {
  return new Request("http://x/mcp", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
}

describe("g13 read pin: a cold pin check on the pool", () => {
  test("T1: after a restart, a pinned /v1 session's reads are admitted on a full queue (nothing cached); its writes get 503", async () => {
    const ticket = fresh("t1");
    await new Broker(sql, auth).dispatch(A, "assign_task", { id: ticket, worker: "B", body: ticket, force: true });
    const sessionB = await pinFresh("B");
    const sessionA = await pinFresh("A");
    const queue = new WriteQueue(sql, { limit: 1 });
    const broker = new Broker(sql, auth, undefined, { queue });
    const seq = broker.presenceSeq("B");
    const before = pins(queue);
    const blocked = fillQueue(queue);
    expect(await isFull(queue)).toBe(true);
    try {
      await broker.pin("B", sessionB, "channel", "read");
      expect(cached(broker, "B")).toBeUndefined();
      expect(broker.presenceSeq("B")).toBe(seq);
      const list = await broker.dispatch({ actor: "B" }, "list_tasks", { limit: 5 }, sessionB) as any;
      expect(Array.isArray(list.tasks)).toBe(true);
      await broker.pin("B", sessionB, "channel", "read");
      const got = await broker.dispatch({ actor: "B" }, "get_task", { id: ticket }, sessionB) as any;
      expect(JSON.stringify(got)).toContain(ticket);
      await broker.pin("A", sessionA, "channel", "read");
      const workers = await broker.dispatch(A, "list_workers", {}, sessionA) as any;
      expect(JSON.stringify(workers)).toContain("\"B\"");
      // A write (or a WebSocket upgrade) takes the queued pin: 503.
      const write = await outcome(broker.pin("B", sessionB, "channel"));
      expect(write.status).toBe(503);
      expect(write.error).toBeInstanceOf(WriteQueueFull);
      expect(cached(broker, "B")).toBeUndefined();
    } finally {
      blocked.release();
      await blocked.done;
    }
    expect(pins(queue)).toBe(before);
  });

  test("T1: an admitted cold read starts the queued pin in the background; it fills the cache once it commits, a refusal is ignored", async () => {
    const session = await pinFresh("C");
    await sql`UPDATE actor_sessions SET last_seen_at=now() - interval '1 hour' WHERE actor='C'`;
    const first = await lastSeen("C");
    // Free queue: the queued pin runs at once, after the read was admitted.
    const queue = new WriteQueue(sql, { limit: 1 });
    const broker = new Broker(sql, auth, undefined, { queue });
    await broker.pin("C", session, "channel", "read");
    await until(async () => (await lastSeen("C")) > first, "the background pin");
    await until(() => cached(broker, "C") === session, "the cache filled by the queued pin");
    expect(pins(queue)).toBe(1);
    expect((await broker.worker("C")).last_seen).toBe(new Date(await lastSeen("C")).toISOString());
    // The hot path afterwards: nothing queued but the coalesced touch.
    await broker.pin("C", session, "channel");
    expect(pins(queue)).toBe(1);
    // Full queue on another fresh broker: the background pin is refused, the read is not.
    await sql`UPDATE actor_sessions SET last_seen_at=now() - interval '1 hour' WHERE actor='C'`;
    const stale = await lastSeen("C");
    const queue2 = new WriteQueue(sql, { limit: 1 });
    const broker2 = new Broker(sql, auth, undefined, { queue: queue2 });
    const blocked = fillQueue(queue2);
    await broker2.pin("C", session, "channel", "read");
    blocked.release();
    await blocked.done;
    expect(await lastSeen("C")).toBe(stale);
    expect(cached(broker2, "C")).toBeUndefined();
    // The next read tries again.
    await broker2.pin("C", session, "channel", "read");
    await until(async () => (await lastSeen("C")) > stale, "the next background pin");
    await until(() => cached(broker2, "C") === session, "the cache filled");
    expect(pins(queue2)).toBe(1);
  });

  test("T2: a blocked queue (WriteQueueBlocked) does not fail a cold read", async () => {
    const session = await pinFresh("D");
    const queue = new WriteQueue(sql, { limit: 1 });
    const broker = new Broker(sql, auth, undefined, { queue });
    const run = queue.run.bind(queue);
    const refused: string[] = [];
    queue.run = ((label: string) => { refused.push(label); return Promise.reject(new WriteQueueBlocked()); }) as typeof queue.run;
    try {
      await broker.pin("D", session, "channel", "read");
      const list = await broker.dispatch({ actor: "D" }, "list_tasks", { limit: 1 }, session) as any;
      expect(Array.isArray(list.tasks)).toBe(true);
      const write = await outcome(broker.pin("D", session, "channel"));
      expect(write.error).toBeInstanceOf(WriteQueueBlocked);
      // A new session's read still meets the queue (and its 503).
      const other = await outcome(broker.pin("D", crypto.randomUUID(), "channel", "read"));
      expect(other.error).toBeInstanceOf(WriteQueueBlocked);
    } finally {
      queue.run = run as typeof queue.run;
    }
    // The background pin of the admitted read, the write's pin, the new session's pin.
    expect(refused).toEqual(["pin", "pin", "pin"]);
  });

  test("T3: /mcp after its touch window: reads are answered on a full queue without moving the window; last_seen_at catches up after", async () => {
    await sql`DELETE FROM actor_sessions WHERE actor='A'`;
    const queue = new WriteQueue(sql, { limit: 1 });
    const broker = new Broker(sql, auth, undefined, { queue, mcpTouchMs: 100 });
    await broker.pin("A", "mcp:static", "mcp");
    expect(pins(queue)).toBe(1);
    const first = await lastSeen("A");
    const window = (broker as any).mcpSeen.get("A");
    await until(() => Date.now() - (broker as any).mcpSeen.get("A").at >= 100, "the pin touch window to expire");
    const identity: Identity = { actor: "A", session: "mcp:static" };
    const dispatch = (who: Identity, op: string, args: unknown) => broker.dispatch(who, op, args);
    const blocked = fillQueue(queue);
    try {
      await broker.pin("A", "mcp:static", "mcp", "read");
      const tools = await (await handleMcp(mcpRequest("tools/list"), identity, dispatch, {})).json() as any;
      expect(tools.result.tools.some((t: any) => t.name === "list_workers")).toBe(true);
      await broker.pin("A", "mcp:static", "mcp", "read");
      const call = await (await handleMcp(mcpRequest("tools/call", { name: "list_workers", arguments: {} }), identity, dispatch, {})).json() as any;
      expect(call.result.isError).toBeUndefined();
      expect(call.result.content[0].text).toContain("\"B\"");
      expect((broker as any).mcpSeen.get("A")).toBe(window);
      expect((await outcome(broker.pin("A", "mcp:static", "mcp"))).error).toBeInstanceOf(WriteQueueFull);
    } finally {
      blocked.release();
      await blocked.done;
    }
    expect(pins(queue)).toBe(1);
    expect(await lastSeen("A")).toBe(first);
    // Once the queue is free, the next read's background pin refreshes last_seen_at and the window.
    await broker.pin("A", "mcp:static", "mcp", "read");
    await until(async () => (await lastSeen("A")) > first, "the /mcp background pin lands");
    expect(pins(queue)).toBe(2);
    expect((broker as any).mcpSeen.get("A")).not.toBe(window);
    await sql`DELETE FROM actor_sessions WHERE actor='A'`;
  });

  test("T3: a cold /mcp read after a restart (no in-memory window at all)", async () => {
    await sql`DELETE FROM actor_sessions WHERE actor='A'`;
    await new Broker(sql, auth).pin("A", "mcp:static", "mcp");
    const queue = new WriteQueue(sql, { limit: 1 });
    const broker = new Broker(sql, auth, undefined, { queue });
    const blocked = fillQueue(queue);
    try {
      await broker.pin("A", "mcp:static", "mcp", "read");
      expect((await broker.dispatch(A, "list_workers", {}) as any)).toBeDefined();
      expect((broker as any).mcpSeen.get("A")).toBeUndefined();
    } finally {
      blocked.release();
      await blocked.done;
    }
    expect(pins(queue)).toBe(0);
    await sql`DELETE FROM actor_sessions WHERE actor='A'`;
  });

  test("T4: a reset that commits while a cold check is in flight: that read is admitted, nothing is cached, a write gets 503 or pins through the queue", async () => {
    const session = await pinFresh("E");
    const queue = new WriteQueue(sql, { limit: 1 });
    const broker = new Broker(sql, auth, undefined, { queue });
    let entered!: () => void, resume!: () => void;
    const inHook = new Promise<void>(resolve => { entered = resolve; });
    const resumed = new Promise<void>(resolve => { resume = resolve; });
    broker.coldPinHook = async () => { broker.coldPinHook = undefined; entered(); await resumed; };
    const reading = outcome(broker.pin("E", session, "channel", "read"));
    await inHook; // The check read the row (this session's), and waits.
    await broker.resetSession("E");
    expect(await sql`SELECT 1 FROM actor_sessions WHERE actor='E'`).toHaveLength(0);
    const blocked = fillQueue(queue);
    resume();
    expect((await reading).status).toBe(200);
    expect(cached(broker, "E")).toBeUndefined();
    // The read's own pin check (a /v1 read) sees the reset.
    const read = await outcome(broker.dispatch({ actor: "E" }, "list_tasks", { limit: 1 }, session));
    expect([read.status, read.message]).toEqual([409, "session ended"]);
    const write = await outcome(broker.pin("E", session, "channel"));
    expect(write.error).toBeInstanceOf(WriteQueueFull);
    blocked.release();
    await blocked.done;
    const before = pins(queue);
    await broker.pin("E", session, "channel");
    expect(pins(queue)).toBe(before + 1);
    expect(cached(broker, "E")).toBe(session);
  });

  test("T4: a read while a reset is queued but not committed: admitted, fills nothing; the reset still clears the pin", async () => {
    const session = await pinFresh("E");
    const queue = new WriteQueue(sql, { limit: 10 });
    const broker = new Broker(sql, auth, undefined, { queue });
    let resume!: () => void;
    const resumed = new Promise<void>(resolve => { resume = resolve; });
    const gate = queue.run("blocker", "test", async () => { await resumed; });
    const resetting = broker.resetSession("E");
    await broker.pin("E", session, "channel", "read");
    expect(cached(broker, "E")).toBeUndefined();
    resume();
    await gate;
    await resetting;
    // The background pin ran after the reset (queue order): with no pin left, it pinned the session
    // again, as that request's queued pin would have.
    await until(() => cached(broker, "E") === session, "the background pin after the reset");
    expect((await sql`SELECT session_id FROM actor_sessions WHERE actor='E'`)[0].session_id).toBe(session);
  });

  test("T4: a release that commits while a cold check is in flight: the read's own check and the next request get 409", async () => {
    const session = await pinFresh("F");
    const queue = new WriteQueue(sql, { limit: 1 });
    const broker = new Broker(sql, auth, undefined, { queue });
    let entered!: () => void, resume!: () => void;
    const inHook = new Promise<void>(resolve => { entered = resolve; });
    const resumed = new Promise<void>(resolve => { resume = resolve; });
    broker.coldPinHook = async () => { broker.coldPinHook = undefined; entered(); await resumed; };
    const reading = outcome(broker.pin("F", session, "channel", "read"));
    await inHook;
    await broker.releaseSession("F", session, "crash");
    resume();
    expect((await reading).status).toBe(200);
    const read = await outcome(broker.dispatch({ actor: "F" }, "list_tasks", { limit: 1 }, session));
    expect([read.status, read.message]).toEqual([409, "session ended"]);
    expect(cached(broker, "F")).toBeUndefined();
    const next = await outcome(broker.pin("F", session, "channel", "read"));
    expect([next.status, next.message]).toEqual([409, "session ended"]);
    expect(cached(broker, "F")).toBeUndefined();
  });

  test("T5: no row, another session's row, a released session: the queued pin decides (503 on a full queue, never a silent success)", async () => {
    await sql`DELETE FROM actor_sessions WHERE actor='B'`;
    await sql`DELETE FROM released_sessions WHERE actor='B'`;
    const queue = new WriteQueue(sql, { limit: 1 });
    const broker = new Broker(sql, auth, undefined, { queue });
    const owner = crypto.randomUUID(), intruder = crypto.randomUUID();
    // Full queue first.
    let blocked = fillQueue(queue);
    const none = await outcome(broker.pin("B", owner, "channel", "read"));
    expect(none.error).toBeInstanceOf(WriteQueueFull);
    blocked.release();
    await blocked.done;
    expect(await sql`SELECT 1 FROM actor_sessions WHERE actor='B'`).toHaveLength(0);
    // Free queue: no row, a queued pin creates it.
    let before = pins(queue);
    await broker.pin("B", owner, "channel", "read");
    expect(pins(queue)).toBe(before + 1);
    expect((await sql`SELECT session_id FROM actor_sessions WHERE actor='B'`)[0].session_id).toBe(owner);
    // Another session's row: full queue gives 503, free queue 409 with one audit row.
    const audits = await rejections("B");
    blocked = fillQueue(queue);
    const busy = await outcome(broker.pin("B", intruder, "channel", "read"));
    expect(busy.error).toBeInstanceOf(WriteQueueFull);
    blocked.release();
    await blocked.done;
    before = pins(queue);
    const refused = await outcome(broker.pin("B", intruder, "channel", "read"));
    expect(refused.status).toBe(409);
    expect(refused.message).toContain("pinned to another session");
    expect(pins(queue)).toBe(before + 1);
    await until(async () => (await rejections("B")) === audits + 1, "one session_rejected audit");
    // A released session: 409 "session ended" (503 while the queue is full).
    await broker.releaseSession("B", owner, "stop");
    const cold = new Broker(sql, auth, undefined, { queue });
    blocked = fillQueue(queue);
    const released = await outcome(cold.pin("B", owner, "channel", "read"));
    expect(released.error).toBeInstanceOf(WriteQueueFull);
    blocked.release();
    await blocked.done;
    const ended = await outcome(cold.pin("B", owner, "channel", "read"));
    expect([ended.status, ended.message]).toEqual([409, "session ended"]);
  });

  test("T5: a row of a released session or a left stopped flag (an out-of-process writer) is not trusted by the cold check", async () => {
    const session = await pinFresh("C");
    // Simulate a writer outside this process: the session's row stays while it is marked released.
    await sql`INSERT INTO released_sessions(actor,session_id,stopped) VALUES ('C',${session},false)`;
    const queue = new WriteQueue(sql, { limit: 1 });
    const broker = new Broker(sql, auth, undefined, { queue });
    const ended = await outcome(broker.pin("C", session, "channel", "read"));
    expect([ended.status, ended.message]).toEqual([409, "session ended"]);
    expect(pins(queue)).toBe(1);
    // A stopped flag left for the actor: the queued pin runs (and clears it).
    const second = await pinFresh("C");
    await sql`INSERT INTO released_sessions(actor,session_id,stopped) VALUES ('C',${crypto.randomUUID()},true)`;
    const broker2 = new Broker(sql, auth, undefined, { queue });
    const before = pins(queue);
    await broker2.pin("C", second, "channel", "read");
    expect(pins(queue)).toBe(before + 1);
    expect(await sql`SELECT 1 FROM released_sessions WHERE actor='C' AND stopped`).toHaveLength(0);
    // And a row of another kind goes through the queue too.
    const broker3 = new Broker(sql, auth, undefined, { queue });
    await sql`UPDATE actor_sessions SET kind='codex' WHERE actor='C'`;
    const third = pins(queue);
    await broker3.pin("C", second, "channel", "read");
    expect(pins(queue)).toBe(third + 1);
  });

  test("T6: after release(S1, stop) and pin(S2), no stopped flag remains while the pin names S2; S2's cold read is admitted", async () => {
    const first = await pinFresh("D");
    const broker = new Broker(sql, auth);
    await broker.pin("D", first, "channel");
    await broker.releaseSession("D", first, "stop");
    expect(await sql`SELECT 1 FROM released_sessions WHERE actor='D' AND stopped`).toHaveLength(1);
    const second = crypto.randomUUID();
    await broker.pin("D", second, "channel");
    const bad = await sql`SELECT 1 FROM released_sessions r JOIN actor_sessions s ON s.actor=r.actor
      WHERE r.actor='D' AND r.stopped AND s.session_id=${second}`;
    expect(bad).toHaveLength(0);
    const queue = new WriteQueue(sql, { limit: 1 });
    const cold = new Broker(sql, auth, undefined, { queue });
    const blocked = fillQueue(queue);
    try {
      await cold.pin("D", second, "channel", "read");
      expect(cached(cold, "D")).toBeUndefined();
    } finally {
      blocked.release();
      await blocked.done;
    }
    expect(pins(queue)).toBe(0);
    expect(await sql`SELECT 1 FROM released_sessions WHERE actor='D' AND stopped`).toHaveLength(0);
  });

  test("Access: only the pure reads of each route are \"read\"", () => {
    for (const tool of ["list_workers", "get_task", "list_tasks"]) expect(pinAccessV1(tool)).toBe("read");
    for (const tool of [undefined, "claim_task", "finish_task", "execute", "assign_task", "reply"]) expect(pinAccessV1(tool)).toBe("write");
    const rpc = (method: string, params?: unknown) => ({ jsonrpc: "2.0", id: 1, method, params });
    expect(pinAccessMcp(rpc("initialize"))).toBe("read");
    expect(pinAccessMcp(rpc("tools/list"))).toBe("read");
    expect(pinAccessMcp(rpc("tools/call", { name: "get_task", arguments: {} }))).toBe("read");
    for (const message of [rpc("tools/call", { name: "execute", arguments: { code: "1" } }), rpc("tools/call", { name: "claim_task" }),
      rpc("tools/call", {}), rpc("tools/call"), rpc("ping"), rpc("notifications/initialized"), rpc("resources/list"),
      [rpc("tools/list")], undefined, null, "tools/list", { method: "tools/call", params: { name: ["list_tasks"] } }]) {
      expect(pinAccessMcp(message)).toBe("write");
    }
    // Round 2, item 2: only a request WITH an id (a string or a number) can be a read; a notification
    // (no id), a null or odd id, or a message that is not JSON-RPC 2.0 takes the queued pin.
    for (const method of ["initialize", "tools/list"]) {
      expect(pinAccessMcp({ jsonrpc: "2.0", method })).toBe("write");
      expect(pinAccessMcp({ jsonrpc: "2.0", id: null, method })).toBe("write");
      expect(pinAccessMcp({ jsonrpc: "2.0", id: { a: 1 }, method })).toBe("write");
      expect(pinAccessMcp({ id: 1, method })).toBe("write");
      expect(pinAccessMcp({ jsonrpc: "2.0", id: "x", method })).toBe("read");
    }
    expect(pinAccessMcp({ jsonrpc: "2.0", method: "tools/call", params: { name: "list_tasks" } })).toBe("write");
  });
});

// Round 1 review fixes (master-codex on 54ca249): the cold check applies only to pure reads
// (list_workers, get_task, list_tasks; /mcp initialize, tools/list and those read tools). It admits
// that one request only: no pin cache, no /mcp window, no postponed expiry push. Every write, every
// WebSocket upgrade and Code Mode take the queued pin as production does (409 or 503).
describe("g13 read pin round 1: the cold check admits one read only", () => {
  test("R1 (HIGH): reset and replacement queued ahead: an /mcp write of the old session gets 409 and never runs", async () => {
    await sql`DELETE FROM actor_sessions WHERE actor='A'`;
    await new Broker(sql, auth).pin("A", "mcp:static", "mcp");
    const queue = new WriteQueue(sql, { limit: 10 });
    const broker = new Broker(sql, auth, undefined, { queue });
    let resume!: () => void;
    const gate = queue.run("blocker", "test", () => new Promise<void>(resolve => { resume = resolve; }));
    const resetting = broker.resetSession("A");
    const replacing = broker.pin("A", "mcp:family-new", "mcp");
    const ticket = fresh("r1");
    // The MCP route: pin, then dispatch without the session id (as broker.ts does for /mcp).
    let admitted = false;
    const write = outcome(broker.pin("A", "mcp:static", "mcp").then(() => {
      admitted = true;
      return broker.dispatch(A, "assign_task", { id: ticket, worker: "B", body: "x", force: true });
    }));
    await Bun.sleep(100);
    expect(admitted).toBe(false);
    resume();
    await gate;
    await resetting;
    await replacing;
    const result = await write;
    expect(result.status).toBe(409);
    expect(result.message).toContain("pinned to another session");
    expect(admitted).toBe(false);
    expect(await sql`SELECT 1 FROM tickets WHERE id=${ticket}`).toHaveLength(0);
    expect((await sql`SELECT session_id FROM actor_sessions WHERE actor='A'`)[0].session_id).toBe("mcp:family-new");
    await sql`DELETE FROM actor_sessions WHERE actor='A'`;
  });

  test("R2: another process resets and replaces the pin during a cold read: nothing is cached; the next write gets 409", async () => {
    await sql`DELETE FROM actor_sessions WHERE actor='A'`;
    await new Broker(sql, auth).pin("A", "mcp:static", "mcp");
    const queue = new WriteQueue(sql, { limit: 10 });
    const broker = new Broker(sql, auth, undefined, { queue });
    const other = new Broker(sql, auth); // another broker process
    let entered!: () => void, resume!: () => void;
    const inHook = new Promise<void>(resolve => { entered = resolve; });
    const resumed = new Promise<void>(resolve => { resume = resolve; });
    broker.coldPinHook = async () => { broker.coldPinHook = undefined; entered(); await resumed; };
    // This broker's queue is busy, so the read's queued pin (started with the read) runs after the
    // other process's reset and replacement and finds the pin taken.
    let resumeGate!: () => void;
    const gate = queue.run("blocker", "test", () => new Promise<void>(resolve => { resumeGate = resolve; }));
    const reading = broker.pin("A", "mcp:static", "mcp", "read");
    await inHook; // the check read the old row, and waits
    await other.resetSession("A");
    await other.pin("A", "mcp:family-new", "mcp");
    resume();
    await reading; // that one read is admitted (it read a row naming its session) ...
    resumeGate();
    await gate;
    await queue.run("probe", "test", async () => {}); // the read's queued pin has run
    expect((broker as any).mcpSeen.get("A")).toBeUndefined(); // ... and fills nothing
    expect(cached(broker, "A")).toBeUndefined();
    const write = await outcome(broker.pin("A", "mcp:static", "mcp"));
    expect(write.status).toBe(409);
    // The /v1 cache is not filled by a cold read either.
    const session = await pinFresh("B");
    const blocked = fillQueue(queue);
    try {
      await broker.pin("B", session, "channel", "read");
      expect(cached(broker, "B")).toBeUndefined();
    } finally {
      blocked.release();
      await blocked.done;
    }
    await sql`DELETE FROM actor_sessions WHERE actor='A'`;
  });

  test("R3: on a full queue an /mcp write past its touch window gets 503 from the pin; an /mcp read is answered", async () => {
    await sql`DELETE FROM actor_sessions WHERE actor='A'`;
    const queue = new WriteQueue(sql, { limit: 1 });
    const broker = new Broker(sql, auth, undefined, { queue, mcpTouchMs: 100 });
    await broker.pin("A", "mcp:static", "mcp");
    await until(() => Date.now() - (broker as any).mcpSeen.get("A").at >= 100, "the pin touch window to expire");
    const blocked = fillQueue(queue);
    try {
      const write = await outcome(broker.pin("A", "mcp:static", "mcp"));
      expect(write.error).toBeInstanceOf(WriteQueueFull);
      await broker.pin("A", "mcp:static", "mcp", "read");
    } finally {
      blocked.release();
      await blocked.done;
    }
    await sql`DELETE FROM actor_sessions WHERE actor='A'`;
  });

  test("R4: cold reads while the queue refuses every write do not postpone the /mcp expiry push", async () => {
    await sql`DELETE FROM actor_sessions WHERE actor='F'`;
    const queue = new WriteQueue(sql, { limit: 1 });
    const broker = new Broker(sql, auth, undefined, { queue, mcpActiveMs: 400, mcpTouchMs: 100 });
    const pushes: any[] = [];
    broker.subscribe((kind, data) => { if (kind === "presence" && (data as any).id === "F") pushes.push(data); });
    const start = Date.now();
    await broker.pin("F", "mcp:static", "mcp");
    await until(() => pushes.length === 1, "the push on activity");
    const blocked = fillQueue(queue);
    let expiredAt = 0;
    try {
      // Reads every 100 ms for 2.2 s; the expiry push is due 400 + 1000 ms after the pin.
      while (Date.now() - start < 2200) {
        await broker.pin("F", "mcp:static", "mcp", "read");
        if (!expiredAt && pushes.some(p => p.online === false)) expiredAt = Date.now();
        await Bun.sleep(100);
      }
    } finally {
      blocked.release();
      await blocked.done;
    }
    expect(expiredAt).toBeGreaterThan(0);
    expect(expiredAt - start).toBeLessThan(2000);
    expect(pushes.find(p => p.online === false)).toMatchObject({ id: "F", online: false });
    await sql`DELETE FROM actor_sessions WHERE actor='F'`;
  });

  test("R5: a cold WebSocket-upgrade pin (a write) on a full queue gets 503", async () => {
    const session = await pinFresh("C");
    const queue = new WriteQueue(sql, { limit: 1 });
    const broker = new Broker(sql, auth, undefined, { queue });
    const blocked = fillQueue(queue);
    try {
      const upgrade = await outcome(broker.pin("C", session, "channel"));
      expect(upgrade.error).toBeInstanceOf(WriteQueueFull);
      expect(cached(broker, "C")).toBeUndefined();
    } finally {
      blocked.release();
      await blocked.done;
    }
  });
});

// Round 2 review (final, of 1113687): the regressions versus production.
describe("g13 read pin round 2: queue order and classification as in production", () => {
  test("item 1: a reset queued during the cold lookup is never undone by the read's queued pin; the replacement session keeps the pin", async () => {
    const session = await pinFresh("E");
    const queue = new WriteQueue(sql, { limit: 10 });
    const broker = new Broker(sql, auth, undefined, { queue });
    let resumeGate!: () => void;
    const held = new Promise<void>(resolve => { resumeGate = resolve; });
    const gate = queue.run("blocker", "test", () => held);
    let entered = false;
    let resume!: () => void;
    const resumed = new Promise<void>(resolve => { resume = resolve; });
    broker.coldPinHook = async () => { entered = true; await resumed; };
    let settled = false;
    const reading = outcome(broker.pin("E", session, "channel", "read")).finally(() => { settled = true; });
    let resetResult: ReturnType<typeof outcome> | undefined;
    try {
      await until(() => entered, "the cold lookup");
      resetResult = outcome(broker.resetSession("E"));
      resume();
      await until(() => settled, "the read to be admitted with the queue held");
      expect((await reading).status).toBe(200);
      resumeGate();
      await gate;
      expect((await resetResult).status).toBe(200);
    } finally {
      broker.coldPinHook = undefined;
      resume();
      resumeGate();
      await settlePinFixture([gate, reading, ...(resetResult ? [resetResult] : [])]);
    }
    await queue.run("probe", "test", async () => {}); // everything queued before it has run
    expect(await sql`SELECT 1 FROM actor_sessions WHERE actor='E'`).toHaveLength(0);
    expect(cached(broker, "E")).toBeUndefined();
    const replacement = crypto.randomUUID();
    await broker.pin("E", replacement, "channel");
    expect((await sql`SELECT session_id FROM actor_sessions WHERE actor='E'`)[0].session_id).toBe(replacement);
    const old = await outcome(broker.pin("E", session, "channel", "read"));
    expect(old.status).toBe(409);
    expect((await sql`SELECT session_id FROM actor_sessions WHERE actor='E'`)[0].session_id).toBe(replacement);
  }, 30_000);

  test("item 1: a cold read that is not admitted waits for the pin it queued at its start (one pin job, not two)", async () => {
    await sql`DELETE FROM actor_sessions WHERE actor='D'`;
    await sql`DELETE FROM released_sessions WHERE actor='D'`;
    const queue = new WriteQueue(sql, { limit: 10 });
    const broker = new Broker(sql, auth, undefined, { queue });
    const session = crypto.randomUUID();
    // Hold the queue until the cold lookup has observed the missing row. Otherwise
    // the queued insert can win, causing the read to return before the cache is filled.
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const gate = queue.run("blocker", "test", () => held);
    let lookedUp = false;
    broker.coldPinHook = async () => { lookedUp = true; };
    let settled = false;
    const reading = outcome(broker.pin("D", session, "channel", "read")).finally(() => { settled = true; });
    try {
      await until(() => lookedUp || settled, "the cold lookup to see no row");
      expect(lookedUp).toBe(true);
      // Drain the microtasks from returning out of the lookup hook with the gate still held.
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(settled).toBe(false);
      release();
      await gate;
      expect((await reading).status).toBe(200);
    } finally {
      broker.coldPinHook = undefined;
      release();
      await settlePinFixture([gate, reading]);
    }
    expect(pins(queue)).toBe(1);
    expect(cached(broker, "D")).toBe(session);
  }, 30_000);
});

describe("g13 read pin round 1: the HTTP routes on a full queue (a real broker, queue limit 1)", () => {
  const token = (actor: string) => readFileSync(join(keys, `${actor}.token`), "utf8").trim();

  /** The raw status line of a WebSocket upgrade request (101 or an HTTP error). */
  async function upgradeStatus(port: number, headers: Record<string, string>): Promise<number> {
    let text = "";
    const done = Promise.withResolvers<void>();
    const socket = await Bun.connect({ hostname: "127.0.0.1", port, socket: {
      data(_s, chunk) { text += new TextDecoder().decode(chunk); if (text.includes("\r\n")) done.resolve(); },
      close() { done.resolve(); }, error() { done.resolve(); },
    } });
    socket.write(["GET /v1/events HTTP/1.1", `Host: 127.0.0.1:${port}`, "Upgrade: websocket", "Connection: Upgrade",
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version: 13",
      ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`), "", ""].join("\r\n"));
    await Promise.race([done.promise, Bun.sleep(10_000)]);
    socket.end();
    return Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1] ?? 0);
  }

  test("findings 3 and 5: /mcp and /v1 writes and a WebSocket upgrade get 503; reads are answered", async () => {
    await sql`DELETE FROM actor_sessions WHERE actor IN ('A','B','F')`;
    await sql`DELETE FROM released_sessions WHERE actor IN ('A','B','F')`;
    // Pinned by another process, so the broker under test has nothing cached (a restart).
    await new Broker(sql, auth).pin("A", "mcp:static", "mcp");
    const sessionB = crypto.randomUUID();
    await new Broker(sql, auth).pin("B", sessionB, "channel");
    const server = await startBroker(keys, dbUrl, dir, [], { TICKET_WRITE_QUEUE_LIMIT: "1" });
    const port = Number(new URL(server.base).port);
    const v1 = (actor: string, tool: string, args: unknown, session = crypto.randomUUID()) =>
      fetch(`${server.base}/v1/tools/${tool}`, { method: "POST", body: JSON.stringify(args),
        headers: { authorization: `Bearer ${token(actor)}`, "x-ticket-session": session, "content-type": "application/json" } });
    const mcp = (method: string, params: Record<string, unknown> = {}) => fetch(`${server.base}/mcp`, { method: "POST",
      headers: { authorization: `Bearer ${token("A")}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    // Fill the queue: F's pin job runs and waits for F's session lock, held here; a second one waits.
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let locked!: () => void;
    const lockTaken = new Promise<void>(resolve => { locked = resolve; });
    const holder = sql.begin(async tx => {
      await tx`SELECT pg_advisory_xact_lock(7210364, hashtext('F'))`;
      locked();
      await held;
    });
    await lockTaken;
    // The second filler goes in once the first pin job is blocked, and the queue counts as full once
    // the broker reports it waiting (polled: under load either step can take well over a second).
    const fillers = [v1("F", "claim_task", { id: "none" })];
    const queued = async () => ((await (await fetch(`${server.base}/api/info`)).json()) as { write_queue: { depth: number; limit: number } }).write_queue;
    try {
      await until(async () => (await sql`SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`).length > 0, "the blocked pin job", 15_000);
      fillers.push(v1("F", "claim_task", { id: "none" }));
      await until(async () => { const { depth, limit } = await queued(); return depth >= limit; }, "the queue to be full", 15_000);
      expect((await v1("F", "claim_task", { id: "none" })).status).toBe(503); // the queue is full
      // Finding 3: /mcp writes (a tool, Code Mode) get HTTP 503 at the pin.
      const write = await mcp("tools/call", { name: "assign_task", arguments: { id: fresh("r3"), worker: "B", body: "x", force: true } });
      expect(write.status).toBe(503);
      const execute = await mcp("tools/call", { name: "execute", arguments: { code: "return 1" } });
      expect(execute.status).toBe(503);
      expect((await mcp("ping")).status).toBe(503);
      // Round 2, item 2: an id-less tools/list (a notification) takes the queued pin: 503, not 202.
      const notification = await fetch(`${server.base}/mcp`, { method: "POST",
        headers: { authorization: `Bearer ${token("A")}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", method: "tools/list" }) });
      expect(notification.status).toBe(503);
      // /mcp reads are answered.
      for (const [method, params] of [["initialize", { protocolVersion: "2025-06-18" }], ["tools/list", {}],
        ["tools/call", { name: "list_workers", arguments: {} }], ["tools/call", { name: "list_tasks", arguments: {} }]] as const) {
        const response = await mcp(method, params);
        expect(response.status).toBe(200);
        const body = await response.json() as any;
        expect(body.error).toBeUndefined();
        expect(body.result.isError).toBeUndefined();
      }
      // Finding 5: a cold WebSocket upgrade gets 503 (no socket, no replay).
      expect(await upgradeStatus(port, { authorization: `Bearer ${token("B")}`, "x-ticket-session": sessionB })).toBe(503);
      // /v1: the read is answered, the write gets 503.
      expect((await v1("B", "list_tasks", { limit: 1 }, sessionB)).status).toBe(200);
      expect((await v1("B", "claim_task", { id: "none" }, sessionB)).status).toBe(503);
      // Round 2, item 3: malformed JSON sent to a read tool takes the queued pin: 503, not 400.
      const malformed = await fetch(`${server.base}/v1/tools/list_tasks`, { method: "POST", body: "{not json",
        headers: { authorization: `Bearer ${token("B")}`, "x-ticket-session": sessionB, "content-type": "application/json" } });
      expect(malformed.status).toBe(503);
    } finally {
      release();
      await holder;
      await Promise.allSettled(fillers);
    }
    try {
      // The raw upgrade itself works once the queue is free (the control for the 503 above).
      await until(async () => (await sql`SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`).length === 0, "the queue drains", 15_000);
      expect(await upgradeStatus(port, { authorization: `Bearer ${token("B")}`, "x-ticket-session": sessionB })).toBe(101);
    } finally {
      await server.stop();
    }
  }, 60_000);
});
