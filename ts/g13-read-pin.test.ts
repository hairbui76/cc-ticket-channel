// Goal 13, read pin ticket 1 (docs/design/g13-read-pin.md, option A): on a cache miss (a /v1
// session after a restart, /mcp after its touch window) a pin row that already names the session is
// read on the pool, so reads neither wait for nor fail on a full or blocked write queue. New pins
// and conflicts still pin through the queue; a reset or release racing the read fills nothing.
// T1-T6 of the design's test plan (T7 is the existing suites). Its own database.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth, type Identity, RequestError, provision } from "./auth";
import { Broker } from "./core";
import { connect, migrate, type Sql } from "./db";
import { handleMcp } from "./mcp";
import { createTestDatabase, dropTestDatabase } from "./testing";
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
});
afterAll(async () => {
  await sql?.close();
  if (dbUrl) await dropTestDatabase(dbUrl);
  rmSync(dir, { recursive: true, force: true });
});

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

async function until(fn: () => unknown, what: string, ms = 5000) {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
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
  test("T1: after a restart, a pinned /v1 session reads on a full queue without a queued pin; its write still gets 503", async () => {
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
      await broker.pin("B", sessionB, "channel");
      expect(cached(broker, "B")).toBe(sessionB);
      expect(broker.presenceSeq("B")).toBe(seq + 1);
      const list = await broker.dispatch({ actor: "B" }, "list_tasks", { limit: 5 }, sessionB) as any;
      expect(Array.isArray(list.tasks)).toBe(true);
      const got = await broker.dispatch({ actor: "B" }, "get_task", { id: ticket }, sessionB) as any;
      expect(JSON.stringify(got)).toContain(ticket);
      await broker.pin("A", sessionA, "channel");
      const workers = await broker.dispatch(A, "list_workers", {}, sessionA) as any;
      expect(JSON.stringify(workers)).toContain("\"B\"");
      // The hot path afterwards queues nothing either.
      await broker.pin("B", sessionB, "channel");
      expect(broker.presenceSeq("B")).toBe(seq + 2);
      // A write still needs the queue.
      await broker.pin("B", sessionB, "channel");
      const write = await outcome(broker.dispatch({ actor: "B" }, "claim_task", { id: ticket }, sessionB));
      expect(write.status).toBe(503);
      expect(write.error).toBeInstanceOf(WriteQueueFull);
    } finally {
      blocked.release();
      await blocked.done;
    }
    expect(pins(queue)).toBe(before);
  });

  test("T1: last_seen_at is touched in the background once the queue is free (the refused touch is ignored)", async () => {
    const session = await pinFresh("C");
    await sql`UPDATE actor_sessions SET last_seen_at=now() - interval '1 hour' WHERE actor='C'`;
    const first = await lastSeen("C");
    // Free queue: the cold check starts the touch at once.
    const queue = new WriteQueue(sql, { limit: 1 });
    const broker = new Broker(sql, auth, undefined, { queue, pinTouchMs: 150 });
    await broker.pin("C", session, "channel");
    await until(async () => (await lastSeen("C")) > first, "the background touch");
    expect(queue.stats().labels.pin_touch.count).toBe(1);
    expect(pins(queue)).toBe(0);
    expect((await broker.worker("C")).last_seen).toBe(new Date(await lastSeen("C")).toISOString());
    // Full queue on another fresh broker: the touch is refused, the request is not.
    await sql`UPDATE actor_sessions SET last_seen_at=now() - interval '1 hour' WHERE actor='C'`;
    const stale = await lastSeen("C");
    const queue2 = new WriteQueue(sql, { limit: 1 });
    const broker2 = new Broker(sql, auth, undefined, { queue: queue2, pinTouchMs: 150 });
    const blocked = fillQueue(queue2);
    await broker2.pin("C", session, "channel");
    blocked.release();
    await blocked.done;
    expect(await lastSeen("C")).toBe(stale);
    await Bun.sleep(200);
    await broker2.pin("C", session, "channel");
    await until(async () => (await lastSeen("C")) > stale, "the next touch after the interval");
    expect(pins(queue2)).toBe(0);
  });

  test("T2: a blocked queue (WriteQueueBlocked) does not fail a cold read", async () => {
    const session = await pinFresh("D");
    const queue = new WriteQueue(sql, { limit: 1 });
    const broker = new Broker(sql, auth, undefined, { queue });
    const run = queue.run.bind(queue);
    const refused: string[] = [];
    queue.run = ((label: string) => { refused.push(label); return Promise.reject(new WriteQueueBlocked()); }) as typeof queue.run;
    try {
      await broker.pin("D", session, "channel");
      const list = await broker.dispatch({ actor: "D" }, "list_tasks", { limit: 1 }, session) as any;
      expect(Array.isArray(list.tasks)).toBe(true);
      const write = await outcome(broker.dispatch({ actor: "D" }, "claim_task", { id: fresh("none") }, session));
      expect(write.error).toBeInstanceOf(WriteQueueBlocked);
      // A new session still meets the queue (and its 503).
      const other = await outcome(broker.pin("D", crypto.randomUUID(), "channel"));
      expect(other.error).toBeInstanceOf(WriteQueueBlocked);
    } finally {
      queue.run = run as typeof queue.run;
    }
    expect(refused.filter(label => label === "pin_touch")).toHaveLength(1);
    expect(refused.filter(label => label !== "pin_touch")).toEqual(["claim_task", "pin"]);
  });

  test("T3: /mcp after its touch window answers on a full queue; last_seen_at catches up once the queue is free", async () => {
    await sql`DELETE FROM actor_sessions WHERE actor='A'`;
    const queue = new WriteQueue(sql, { limit: 1 });
    const broker = new Broker(sql, auth, undefined, { queue, mcpTouchMs: 100 });
    await broker.pin("A", "mcp:static", "mcp");
    expect(pins(queue)).toBe(1);
    const first = await lastSeen("A");
    await Bun.sleep(150);
    const identity: Identity = { actor: "A", session: "mcp:static" };
    const dispatch = (who: Identity, op: string, args: unknown) => broker.dispatch(who, op, args);
    const blocked = fillQueue(queue);
    try {
      await broker.pin("A", "mcp:static", "mcp");
      const tools = await (await handleMcp(mcpRequest("tools/list"), identity, dispatch, {})).json() as any;
      expect(tools.result.tools.some((t: any) => t.name === "list_workers")).toBe(true);
      const call = await (await handleMcp(mcpRequest("tools/call", { name: "list_workers", arguments: {} }), identity, dispatch, {})).json() as any;
      expect(call.result.isError).toBeUndefined();
      expect(call.result.content[0].text).toContain("\"B\"");
      // Within the new window: nothing at all.
      await broker.pin("A", "mcp:static", "mcp");
      expect(await lastSeen("A")).toBe(first);
    } finally {
      blocked.release();
      await blocked.done;
    }
    expect(pins(queue)).toBe(1);
    expect(await lastSeen("A")).toBe(first);
    // Once the queue is free, the next request after the window touches last_seen_at.
    await Bun.sleep(150);
    await broker.pin("A", "mcp:static", "mcp");
    await until(async () => (await lastSeen("A")) > first, "the /mcp touch lands");
    expect(pins(queue)).toBe(1);
    expect((await broker.sessions()).find(s => s.actor === "A")).toBeDefined();
    await sql`DELETE FROM actor_sessions WHERE actor='A'`;
  });

  test("T3: a cold /mcp check after a restart (no in-memory window at all)", async () => {
    await sql`DELETE FROM actor_sessions WHERE actor='A'`;
    await new Broker(sql, auth).pin("A", "mcp:static", "mcp");
    const queue = new WriteQueue(sql, { limit: 1 });
    const broker = new Broker(sql, auth, undefined, { queue });
    const blocked = fillQueue(queue);
    try {
      await broker.pin("A", "mcp:static", "mcp");
      expect((await broker.dispatch(A, "list_workers", {}) as any)).toBeDefined();
    } finally {
      blocked.release();
      await blocked.done;
    }
    expect(pins(queue)).toBe(0);
    await sql`DELETE FROM actor_sessions WHERE actor='A'`;
  });

  test("T4: a reset that commits while a cold check is in flight: the check fills nothing; the next request pins through the queue", async () => {
    const session = await pinFresh("E");
    const queue = new WriteQueue(sql, { limit: 1 });
    const broker = new Broker(sql, auth, undefined, { queue });
    let entered!: () => void, resume!: () => void;
    const inHook = new Promise<void>(resolve => { entered = resolve; });
    const resumed = new Promise<void>(resolve => { resume = resolve; });
    broker.coldPinHook = async () => { broker.coldPinHook = undefined; entered(); await resumed; };
    const pinning = outcome(broker.pin("E", session, "channel"));
    await inHook; // The check read the row (this session's), and waits.
    await broker.resetSession("E");
    expect(await sql`SELECT 1 FROM actor_sessions WHERE actor='E'`).toHaveLength(0);
    // With a full queue, a fill would show as success; the request instead falls back to the queued pin.
    const blocked = fillQueue(queue);
    resume();
    const result = await pinning;
    blocked.release();
    await blocked.done;
    expect(result.error).toBeInstanceOf(WriteQueueFull);
    expect(cached(broker, "E")).toBeUndefined();
    // The next request of the session goes through the queued pin.
    const before = pins(queue);
    await broker.pin("E", session, "channel");
    expect(pins(queue)).toBe(before + 1);
    expect(cached(broker, "E")).toBe(session);
  });

  test("T4: a check that fills just before the reset's commit is undone by the reset", async () => {
    const session = await pinFresh("E");
    const queue = new WriteQueue(sql, { limit: 1 });
    const broker = new Broker(sql, auth, undefined, { queue });
    let resume!: () => void;
    const resumed = new Promise<void>(resolve => { resume = resolve; });
    // Hold the reset's job until the check has filled the cache.
    const gate = queue.run("blocker", "test", async () => { await resumed; });
    const resetting = broker.resetSession("E");
    await broker.pin("E", session, "channel");
    expect(cached(broker, "E")).toBe(session);
    resume();
    await gate;
    await resetting;
    expect(cached(broker, "E")).toBeUndefined();
    const before = pins(queue);
    await broker.pin("E", session, "channel");
    expect(pins(queue)).toBe(before + 1);
  });

  test("T4: a release that commits while a cold check is in flight: the check fills nothing; the session gets 409", async () => {
    const session = await pinFresh("F");
    const queue = new WriteQueue(sql, { limit: 1 });
    const broker = new Broker(sql, auth, undefined, { queue });
    const releaser = new Broker(sql, auth);
    let entered!: () => void, resume!: () => void;
    const inHook = new Promise<void>(resolve => { entered = resolve; });
    const resumed = new Promise<void>(resolve => { resume = resolve; });
    broker.coldPinHook = async () => { broker.coldPinHook = undefined; entered(); await resumed; };
    const pinning = outcome(broker.pin("F", session, "channel"));
    await inHook;
    // The release is committed by this very broker (the epoch) ...
    await broker.releaseSession("F", session, "crash");
    resume();
    const result = await pinning;
    expect(result.status).toBe(409);
    expect(result.message).toBe("session ended");
    expect(cached(broker, "F")).toBeUndefined();
    const next = await outcome(broker.pin("F", session, "channel"));
    expect([next.status, next.message]).toEqual([409, "session ended"]);
    // ... and a release committed by another process meets the read's own pin check.
    const other = await pinFresh("F");
    await broker.pin("F", other, "channel");
    expect(cached(broker, "F")).toBe(other);
    await releaser.releaseSession("F", other, "crash");
    const read = await outcome(broker.dispatch({ actor: "F" }, "list_tasks", { limit: 1 }, other));
    expect([read.status, read.message]).toEqual([409, "session ended"]);
  });

  test("T5: no row, another session's row, a released session: the queued pin decides (503 on a full queue, never a silent success)", async () => {
    await sql`DELETE FROM actor_sessions WHERE actor='B'`;
    await sql`DELETE FROM released_sessions WHERE actor='B'`;
    const queue = new WriteQueue(sql, { limit: 1 });
    const broker = new Broker(sql, auth, undefined, { queue });
    const owner = crypto.randomUUID(), intruder = crypto.randomUUID();
    // Full queue first.
    let blocked = fillQueue(queue);
    const none = await outcome(broker.pin("B", owner, "channel"));
    expect(none.error).toBeInstanceOf(WriteQueueFull);
    blocked.release();
    await blocked.done;
    expect(await sql`SELECT 1 FROM actor_sessions WHERE actor='B'`).toHaveLength(0);
    // Free queue: no row, a queued pin creates it.
    let before = pins(queue);
    await broker.pin("B", owner, "channel");
    expect(pins(queue)).toBe(before + 1);
    expect((await sql`SELECT session_id FROM actor_sessions WHERE actor='B'`)[0].session_id).toBe(owner);
    // Another session's row: full queue gives 503, free queue 409 with one audit row.
    const audits = await rejections("B");
    blocked = fillQueue(queue);
    const busy = await outcome(broker.pin("B", intruder, "channel"));
    expect(busy.error).toBeInstanceOf(WriteQueueFull);
    blocked.release();
    await blocked.done;
    before = pins(queue);
    const refused = await outcome(broker.pin("B", intruder, "channel"));
    expect(refused.status).toBe(409);
    expect(refused.message).toContain("pinned to another session");
    expect(pins(queue)).toBe(before + 1);
    await until(async () => (await rejections("B")) === audits + 1, "one session_rejected audit");
    // A released session: 409 "session ended" (503 while the queue is full).
    await broker.releaseSession("B", owner, "stop");
    const cold = new Broker(sql, auth, undefined, { queue });
    blocked = fillQueue(queue);
    const released = await outcome(cold.pin("B", owner, "channel"));
    expect(released.error).toBeInstanceOf(WriteQueueFull);
    blocked.release();
    await blocked.done;
    const ended = await outcome(cold.pin("B", owner, "channel"));
    expect([ended.status, ended.message]).toEqual([409, "session ended"]);
  });

  test("T5: a row of a released session or a left stopped flag (an out-of-process writer) is not trusted by the cold check", async () => {
    const session = await pinFresh("C");
    // Simulate a writer outside this process: the session's row stays while it is marked released.
    await sql`INSERT INTO released_sessions(actor,session_id,stopped) VALUES ('C',${session},false)`;
    const queue = new WriteQueue(sql, { limit: 1 });
    const broker = new Broker(sql, auth, undefined, { queue });
    const ended = await outcome(broker.pin("C", session, "channel"));
    expect([ended.status, ended.message]).toEqual([409, "session ended"]);
    expect(pins(queue)).toBe(1);
    // A stopped flag left for the actor: the queued pin runs (and clears it).
    const second = await pinFresh("C");
    await sql`INSERT INTO released_sessions(actor,session_id,stopped) VALUES ('C',${crypto.randomUUID()},true)`;
    const broker2 = new Broker(sql, auth, undefined, { queue });
    const before = pins(queue);
    await broker2.pin("C", second, "channel");
    expect(pins(queue)).toBe(before + 1);
    expect(await sql`SELECT 1 FROM released_sessions WHERE actor='C' AND stopped`).toHaveLength(0);
    // And a row of another kind goes through the queue too.
    const broker3 = new Broker(sql, auth, undefined, { queue });
    await sql`UPDATE actor_sessions SET kind='codex' WHERE actor='C'`;
    const third = pins(queue);
    await broker3.pin("C", second, "channel");
    expect(pins(queue)).toBe(third + 1);
  });

  test("T6: after release(S1, stop) and pin(S2), no stopped flag remains while the pin names S2; S2's cold check holds", async () => {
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
      await cold.pin("D", second, "channel");
      expect(cached(cold, "D")).toBe(second);
    } finally {
      blocked.release();
      await blocked.done;
    }
    expect(pins(queue)).toBe(0);
    expect(await sql`SELECT 1 FROM released_sessions WHERE actor='D' AND stopped`).toHaveLength(0);
  });
});
