// Code Mode (ts/code-mode.ts): a refused ticket.call is catchable when the caller isolates calls.
// The engine part runs scripts against a throwaway PostgreSQL database (TEST_DATABASE_URL, see
// ts/testing.ts) through the real write queue: the batch is one job, each call a nested run() (a
// savepoint), exactly the wiring Broker.dispatch needs for execute. The broker part drives
// Broker.dispatch("execute") end to end (ts/core.ts passes isolatedCalls).
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth, RequestError, provision } from "./auth";
import { CodeEngine, LIMITS, type CallResult, type RunOptions } from "./code-mode";
import { newQuickJSAsyncWASMModule } from "quickjs-emscripten";
import { Broker } from "./core";
import { connect, migrate, type Db, type Sql } from "./db";
import { errorBody, LeaseConflict } from "./leases";
import { createTestDatabase, dropTestDatabase, waitFor } from "./testing";
import { WriteQueue, WriteQueueTimeout } from "./write-queue";

const dir = mkdtempSync(join(tmpdir(), "ticket-codemode-"));
let url = "";
let sql: Sql;
let auth: Auth;

beforeAll(async () => {
  provision(join(dir, "keys"), ["E", "F"], false);
  auth = new Auth(join(dir, "keys"));
  url = await createTestDatabase("code_mode");
  sql = connect(url, 6);
  await migrate(sql);
  await sql`CREATE TABLE cm_rows (seq bigserial PRIMARY KEY, k text NOT NULL)`;
});
afterAll(async () => {
  await sql?.close();
  if (url) await dropTestDatabase(url);
  rmSync(dir, { recursive: true, force: true });
});

describe("engine: isolated calls over write-queue savepoints", () => {
  const engine = new CodeEngine(2);
  const queue = () => new WriteQueue(sql);
  const operations = new Set(["insert", "refuse", "crash", "unavailable", "dberror", "rows", "conflict", "unsave", "note"]);
  /** What the script passed to "note": kept outside the database and the queue, so it survives a rollback or a broken transaction. */
  const notes: unknown[] = [];
  beforeEach(async () => { await sql`DELETE FROM cm_rows`; notes.length = 0; });

  /** Each operation writes first, then answers or fails as its name says. */
  async function operate(db: Db, name: string, args: any) {
    if (name === "rows") return (await db`SELECT k FROM cm_rows ORDER BY seq`).map((r: any) => r.k);
    await db`INSERT INTO cm_rows(k) VALUES (${args.k ?? name})`;
    if (name === "refuse") throw new RequestError(args.status ?? 409, `refused ${args.k}`);
    if (name === "crash") throw new Error(`internal ${args.k}`);
    if (name === "unavailable") throw new RequestError(503, "The broker is busy");
    if (name === "dberror") await db`SELECT 1/0`;
    // A lease conflict naming args.actor: its message is as long as that name.
    if (name === "conflict") throw new LeaseConflict([{ actor: args.actor, ticket: "t-1", paths: ["ts/**"], status: "running", repo: null, owner: "A" }], "split it");
    // Drop the call's own savepoint (the batch's first call: write_queue_1), so undoing the call fails.
    if (name === "unsave") { await db.unsafe("RELEASE SAVEPOINT write_queue_1"); throw new RequestError(409, `refused ${args.k}`); }
    return { k: args.k };
  }

  /** The batch as one write-queue job; with isolatedCalls each call is a nested run (a savepoint). */
  function run(source: string, options: RunOptions = { isolatedCalls: true }, q = queue()) {
    let outer: Db | undefined;
    return engine.run(source, operations,
      async (name, args: any) => name === "note" ? (notes.push(args.value), {})
        : options.isolatedCalls
        ? q.run(name, "test", tx => operate(tx, name, args))
        : operate(outer!, name, args),
      body => q.run("codemode_batch", "test", async tx => { outer = tx; return body(); }), options);
  }
  const rows = async () => (await sql`SELECT k FROM cm_rows ORDER BY seq`).map((r: any) => r.k);

  test("a caught 409 lets the next call commit; the refused call's write is undone", async () => {
    const q = queue();
    const out = await run(`
      ticket.call("insert", {k: "a"});
      let seen;
      try { ticket.call("refuse", {k: "b"}); } catch (e) {
        seen = [e instanceof Error, e.name, e.status, e.message, Object.keys(e).includes("status")];
      }
      ticket.call("insert", {k: "c"});
      ticket.call("insert", {k: JSON.stringify(seen)});`, undefined, q);
    expect(await rows()).toEqual(["a", "c", JSON.stringify([true, "TicketError", 409, "refused b", true])]);
    // One job for the batch, one savepoint per call.
    expect(q.stats().labels.codemode_batch.count).toBe(1);
    expect(q.stats().completed).toBe(1);
    // The result list records the caught failure in place.
    expect(out.results).toEqual([
      { operation: "insert", result: { k: "a" } },
      { operation: "refuse", error: { status: 409, message: "refused b" } },
      { operation: "insert", result: { k: "c" } },
      { operation: "insert", result: { k: expect.any(String) } },
    ]);
  });

  test("other 4xx refusals are catchable too, and a later read sees no trace of them", async () => {
    const out = await run(`
      for (const status of [400, 404, 429]) { try { ticket.call("refuse", {k: "r" + status, status}); } catch {} }
      ticket.call("rows", {});`);
    expect(out.results.map(r => "error" in r ? r.error.status : r.result)).toEqual([400, 404, 429, []]);
    expect(await rows()).toEqual([]);
  });

  test("an uncaught 409 rolls everything back and fails with the broker's own error", async () => {
    const error = await run(`ticket.call("insert", {k: "a"}); ticket.call("refuse", {k: "b"}); ticket.call("insert", {k: "c"});`)
      .catch(e => e);
    expect(error).toBeInstanceOf(RequestError);
    expect([error.status, error.message]).toEqual([409, "refused b"]);
    expect(await rows()).toEqual([]);
    // Caught and rethrown is still the broker's error.
    const rethrown = await run(`ticket.call("insert", {k: "a"}); try { ticket.call("refuse", {k: "b"}); } catch (e) { throw e; }`)
      .catch(e => e);
    expect([rethrown.status, rethrown.message]).toEqual([409, "refused b"]);
    // Caught, then a different uncaught error: the generic script failure.
    const other = await run(`ticket.call("insert", {k: "a"}); try { ticket.call("refuse", {k: "b"}); } catch { throw new Error("mine"); }`)
      .catch(e => e);
    expect([other.status, other.message]).toEqual([400, "Code failed or exceeded its budget"]);
    expect(await rows()).toEqual([]);
  });

  test("without isolatedCalls a refusal is fatal even inside try/catch (unchanged)", async () => {
    const error = await run(`ticket.call("insert", {k: "a"}); try { ticket.call("refuse", {k: "b"}); } catch {} ticket.call("insert", {k: "c"});`,
      {}).catch(e => e);
    expect([error.status, error.message]).toEqual([409, "refused b"]);
    expect(await rows()).toEqual([]);
  });

  test("internal errors, 5xx, unknown operations and the response size stay fatal inside try/catch", async () => {
    const fatal = async (call: string) => {
      const error = await run(`ticket.call("insert", {k: "a"}); try { ${call}; } catch {} ticket.call("insert", {k: "z"});`).catch(e => e);
      expect(await rows()).toEqual([]);
      return error;
    };
    expect((await fatal(`ticket.call("crash", {k: "b"})`)).message).toBe("internal b");
    expect((await fatal(`ticket.call("unavailable", {k: "b"})`)).status).toBe(503);
    const unauthorized = await fatal(`ticket.call("refuse", {k: "b", status: 401})`);
    expect([unauthorized.status, unauthorized.message]).toEqual([401, "refused b"]);
    expect((await fatal(`ticket.call("dberror", {k: "b"})`)).message).toBe("division by zero");
    expect((await fatal(`ticket.call("nope", {})`)).message).toBe("Unknown ticket operation");
    expect((await fatal(`ticket.call("insert", {k: "x".repeat(${LIMITS.bytes})})`)).message).toBe("Code Mode response exceeds 256 KiB");
    expect((await fatal(`ticket.call("refuse", {k: "m".repeat(${LIMITS.bytes})})`)).message).toBe("Code Mode response exceeds 256 KiB");
    const syntax = await run(`ticket.call("insert", {k: "a"}); try { ticket.call(" }`).catch(e => e);
    expect(syntax.status).toBe(400);
  });

  test("an uncaught refusal that takes the results over 256 KiB still fails with the original error and its details", async () => {
    const big = Math.floor(LIMITS.bytes / 2);
    const check = (error: any) => {
      expect(error).toBeInstanceOf(LeaseConflict);
      expect(error.status).toBe(409);
      expect(errorBody(error)).toEqual({ error: expect.stringMatching(/^paths leased by m+ \(t-1\)$/),
        conflicts: [{ actor: expect.any(String), ticket: "t-1", paths: ["ts/**"], status: "running", repo: null, owner: "A" }], suggestion: "split it" });
    };
    // The accumulated results cross the limit only with the refusal; no catch.
    check(await run(`ticket.call("insert", {k: "x".repeat(${big})}); ticket.call("conflict", {actor: "m".repeat(${big})});`).catch(e => e));
    expect(await rows()).toEqual([]);
    // The refusal alone is over the limit; caught and rethrown is still uncaught.
    check(await run(`ticket.call("conflict", {actor: "m".repeat(${LIMITS.bytes})});`).catch(e => e));
    check(await run(`try { ticket.call("conflict", {actor: "m".repeat(${LIMITS.bytes})}); } catch (e) { throw e; }`).catch(e => e));
    // Caught: the script goes on past it, so the size limit applies (next call, or the end of the script).
    for (const after of [`ticket.call("insert", {k: "z"});`, ``]) {
      const error = await run(`ticket.call("insert", {k: "a"});
        try { ticket.call("conflict", {actor: "m".repeat(${LIMITS.bytes})}); } catch {} ${after}`).catch(e => e);
      expect([error.status, error.message]).toEqual([400, "Code Mode response exceeds 256 KiB"]);
      expect(await rows()).toEqual([]);
    }
    // Under the limit a caught refusal still commits the rest.
    const out = await run(`try { ticket.call("conflict", {actor: "m".repeat(${big})}); } catch {} ticket.call("insert", {k: "a"});`);
    expect(out.results.length).toBe(2);
    expect(await rows()).toEqual(["a"]);
  });

  test("the thrown refusal's name, message and status are own data properties, whatever setters the script installed", async () => {
    await run(`
      for (const key of ["status", "message", "name"]) {
        Object.defineProperty(Error.prototype, key, { get() { return "hijacked"; }, set(v) { globalThis.leaked = v; }, configurable: true });
      }
      let seen;
      try { ticket.call("refuse", {k: "b"}); } catch (e) {
        const own = k => Object.getOwnPropertyDescriptor(e, k);
        seen = [e instanceof Error, e.name, e.status, e.message, typeof globalThis.leaked,
                own("status")?.writable, own("status")?.enumerable, own("message")?.enumerable, own("name")?.enumerable];
      }
      ticket.call("note", {value: seen});`);
    expect(notes).toEqual([[true, "TicketError", 409, "refused b", "undefined", true, true, false, false]]);
  });

  test("the refusal's properties ignore descriptor accessors the script installed on Object.prototype", async () => {
    await run(`
      globalThis.touched = [];
      for (const key of ["get", "set", "value", "writable", "enumerable", "configurable"]) {
        Object.defineProperty(Object.prototype, key, { get() { globalThis.touched.push(key); return key === "get" || key === "set" ? () => "hijacked" : false; }, configurable: true, __proto__: null });
      }
      let seen;
      try { ticket.call("refuse", {k: "b"}); } catch (e) {
        const own = Object.getOwnPropertyDescriptors(e);
        seen = [e.name, e.status, e.message, "value" in Object.getOwnPropertyDescriptor(e, "status"), own.status.writable === true, own.status.enumerable === true];
      }
      const touched = globalThis.touched.length;
      for (const key of ["get", "set", "value", "writable", "enumerable", "configurable"]) delete Object.prototype[key];
      ticket.call("note", {value: [seen, touched]});`);
    // The reads in the catch block itself see the own data properties; the factory read nothing inherited.
    expect(notes).toEqual([[["TicketError", 409, "refused b", true, true, true], 0]]);
  });

  test("an uncaught refusal wins over a budget failure a finally block caught after it", async () => {
    const error = await run(`
      for (let i = 0; i < ${LIMITS.calls - 1}; i++) ticket.call("insert", {k: "a" + i});
      try { ticket.call("conflict", {actor: "m"}); }
      finally { try { ticket.call("insert", {k: "late"}); } catch {} }`).catch(e => e);
    expect(error).toBeInstanceOf(LeaseConflict);
    expect(error.status).toBe(409);
    expect(errorBody(error)).toEqual({ error: "paths leased by m (t-1)",
      conflicts: [{ actor: "m", ticket: "t-1", paths: ["ts/**"], status: "running", repo: null, owner: "A" }], suggestion: "split it" });
    expect(await rows()).toEqual([]);
  });

  test("a refusal whose savepoint cannot be undone is fatal, with the cleanup error", async () => {
    const error = await run(`
      let seen = "nothing";
      try { ticket.call("unsave", {k: "b"}); } catch (e) { seen = String(e.status); }
      ticket.call("note", {value: seen});
      ticket.call("insert", {k: "c"});`).catch(e => e);
    // The script never saw the refusal as catchable, and nothing after it ran.
    expect(notes).toEqual([]);
    expect(error).not.toBeInstanceOf(RequestError);
    expect(String(error.message)).toContain("write_queue_1");
    expect(await rows()).toEqual([]);
  });

  test("the call budget counts caught refusals and stays fatal", async () => {
    const error = await run(`ticket.call("insert", {k: "a"});
      for (let i = 0; i < ${LIMITS.calls + 1}; i++) { try { ticket.call("refuse", {k: "r" + i}); } catch {} }`).catch(e => e);
    expect([error.status, error.message]).toEqual([400, "Code Mode budget exceeded"]);
    expect(await rows()).toEqual([]);
    // Exactly the budget: it commits.
    const out = await run(`ticket.call("insert", {k: "a"});
      for (let i = 0; i < ${LIMITS.calls - 1}; i++) { try { ticket.call("refuse", {k: "r" + i}); } catch {} }`);
    expect(out.results.length).toBe(LIMITS.calls);
    expect(await rows()).toEqual(["a"]);
  });

  test("the CPU budget still ends a script that loops after a caught refusal", async () => {
    const error = await run(`try { ticket.call("refuse", {k: "b"}); } catch {} while (true) {}`).catch(e => e);
    expect([error.status, error.message]).toEqual([400, "Code failed or exceeded its budget"]);
  });
});

describe("broker: execute", () => {
  const fresh = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;

  async function assigned(broker: Broker, worker = "E") {
    const id = fresh("cm");
    await broker.dispatch({ actor: "A" }, "assign_task", { id, worker, body: id, force: true });
    return id;
  }
  const status = async (id: string) => (await sql`SELECT status FROM tickets WHERE id=${id}`)[0]?.status;

  test("a caught 409 lets the next call commit; the result list records it", async () => {
    const broker = new Broker(sql, auth);
    const done = await assigned(broker), next = await assigned(broker);
    await broker.dispatch({ actor: "A" }, "cancel_task", { id: done, reason: "x" });
    const out: any = await broker.dispatch({ actor: "A" }, "execute", { code: `
      let caught;
      try { ticket.call("cancel_task", {id: "${done}", reason: "again"}); } catch (e) { caught = e.status + " " + e.message; }
      ticket.call("cancel_task", {id: "${next}", reason: caught});` });
    expect(out.results[0]).toEqual({ operation: "cancel_task", error: { status: 409, message: expect.stringContaining(done) } });
    expect(out.results[1].operation).toBe("cancel_task");
    expect(await status(next)).toBe("cancelled");
    const [event] = await sql`SELECT data FROM events WHERE kind='ticket_cancelled' AND ticket_id=${next}`;
    expect(event.data.reason).toMatch(/^409 /);
    expect(broker.queue.stats().labels.codemode_batch.count).toBe(1);
  });

  test("an uncaught 409 rolls back every earlier call and fails with 409 (unchanged)", async () => {
    const broker = new Broker(sql, auth);
    const first = await assigned(broker), done = await assigned(broker);
    await broker.dispatch({ actor: "A" }, "cancel_task", { id: done, reason: "x" });
    const error: any = await broker.dispatch({ actor: "A" }, "execute", { code:
      `ticket.call("cancel_task", {id: "${first}", reason: "x"}); ticket.call("cancel_task", {id: "${done}", reason: "y"});` })
      .catch(e => e);
    expect(error).toBeInstanceOf(RequestError);
    expect(error.status).toBe(409);
    expect(await status(first)).toBe("queued");
  });

  test("a caught refusal's writes and pushes are undone", async () => {
    const broker = new Broker(sql, auth);
    const operate = broker.operate.bind(broker);
    // A reply that writes its message and event, then is refused.
    broker.operate = async (...args: Parameters<Broker["operate"]>) => {
      const value = await operate(...args);
      if (args[2] === "reply" && (args[3] as any).body === "refuse me") throw new RequestError(409, "refused after writing");
      return value;
    };
    const pushed: unknown[] = [];
    const stop = broker.subscribe((kind, data) => pushed.push([kind, data]));
    try {
      const out: any = await broker.dispatch({ actor: "A" }, "execute", { code:
        `try { ticket.call("reply", {body: "refuse me"}); } catch {} ticket.call("reply", {body: "kept"});` });
      expect(out.results[0]).toEqual({ operation: "reply", error: { status: 409, message: "refused after writing" } });
      const bodies = (await sql`SELECT body FROM messages WHERE body IN ('refuse me', 'kept')`).map((r: any) => r.body);
      expect(bodies).toEqual(["kept"]);
      expect(JSON.stringify(pushed)).not.toContain("refuse me");
      expect(JSON.stringify(pushed)).toContain("kept");
    } finally {
      stop();
      broker.operate = operate;
    }
  });

  test("a caught refusal leaves no audit rows from that call", async () => {
    const broker = new Broker(sql, auth);
    const refused = fresh("cm-refused"), kept = fresh("cm-kept");
    const operate = broker.operate.bind(broker);
    // A forced assignment to an offline worker writes the ticket, its events and the assign_forced audit row, then is refused.
    broker.operate = async (...args: Parameters<Broker["operate"]>) => {
      const value = await operate(...args);
      if (args[2] === "assign_task" && (args[3] as any).id === refused) throw new RequestError(409, "refused after auditing");
      return value;
    };
    const out: any = await broker.dispatch({ actor: "A" }, "execute", { code: `
      try { ticket.call("assign_task", {id: "${refused}", worker: "E", body: "x", force: true}); } catch {}
      ticket.call("assign_task", {id: "${kept}", worker: "E", body: "x", force: true});` });
    expect(out.results[0]).toEqual({ operation: "assign_task", error: { status: 409, message: "refused after auditing" } });
    const kinds = async (id: string) => (await sql`SELECT kind FROM events WHERE ticket_id=${id} OR data::text LIKE ${"%" + id + "%"} ORDER BY id`)
      .map((r: any) => r.kind);
    expect(await kinds(kept)).toContain("assign_forced");
    expect(await kinds(refused)).toEqual([]);
    expect(await status(refused)).toBeUndefined();
  });

  test("a deadlock in a call retries the whole batch once, with the right result", async () => {
    const broker = new Broker(sql, auth);
    const tag = fresh("dl");
    const operate = broker.operate.bind(broker);
    let deadlocks = 0;
    broker.operate = async (...args: Parameters<Broker["operate"]>) => {
      if (args[2] === "reply" && (args[3] as any).body === `${tag} middle` && deadlocks++ === 0) {
        await args[0].db.unsafe(`DO $$ BEGIN RAISE EXCEPTION 'injected deadlock' USING ERRCODE = 'deadlock_detected'; END $$`);
      }
      return operate(...args);
    };
    // Not catchable: the try/catch does not keep the batch going on the first attempt.
    const out: any = await broker.dispatch({ actor: "A" }, "execute", { code: `
      ticket.call("reply", {body: "${tag} first"});
      try { ticket.call("reply", {body: "${tag} middle"}); } catch {}
      ticket.call("reply", {body: "${tag} last"});` });
    expect(deadlocks).toBe(2);
    expect(out.results.map((r: CallResult) => [r.operation, "result" in r])).toEqual([["reply", true], ["reply", true], ["reply", true]]);
    const bodies = (await sql`SELECT body FROM messages WHERE body LIKE ${tag + "%"} ORDER BY id`).map((r: any) => r.body);
    expect(bodies).toEqual([`${tag} first`, `${tag} middle`, `${tag} last`]);
    expect(broker.queue.stats().labels.codemode_batch).toMatchObject({ count: 1, retries: 1, failed: 0 });
  });

  test("a call made after the batch timed out gets 503 and nothing is committed", async () => {
    const failures: [string, unknown][] = [];
    class Spy extends CodeEngine {
      override run<R>(...[source, operations, call, around, options]: Parameters<CodeEngine["run"]>): Promise<R> {
        return super.run<R>(source, operations, (name, args) => call(name, args).catch(error => {
          failures.push([name, error]);
          throw error;
        }), around as any, options);
      }
    }
    const broker = new Broker(sql, auth, new Spy(1), { queue: new WriteQueue(sql, { jobTimeoutMs: 400, log: () => {} }) });
    const tag = fresh("late");
    const operate = broker.operate.bind(broker);
    // Writes, outlives the job's time limit, then is refused: the script catches that and calls again.
    broker.operate = async (...args: Parameters<Broker["operate"]>) => {
      const value = await operate(...args);
      if (args[2] === "reply" && (args[3] as any).body === `${tag} slow`) {
        await waitFor(() => !broker.queue.inJob, "the batch job to time out");
        throw new RequestError(409, "refused late");
      }
      return value;
    };
    const error: any = await broker.dispatch({ actor: "A" }, "execute", { code: `
      ticket.call("reply", {body: "${tag} early"});
      try { ticket.call("reply", {body: "${tag} slow"}); } catch {}
      ticket.call("reply", {body: "${tag} late"});` }).catch(e => e);
    expect(error).toBeInstanceOf(WriteQueueTimeout);
    expect(error.status).toBe(503);
    const late = failures.find(([name, e]) => name === "reply" && (e as any)?.message === "The Code Mode batch has ended");
    expect(late?.[1]).toBeInstanceOf(RequestError);
    expect((late?.[1] as RequestError).status).toBe(503);
    expect((await sql`SELECT body FROM messages WHERE body LIKE ${tag + "%"}`).length).toBe(0);
  });

  test("a kept call's live delivery (delivered_at and its SSE) is done when execute returns, as for a plain call", async () => {
    const broker = new Broker(sql, auth);
    const ws = { data: { actor: "E", session: crypto.randomUUID(), client: "claude-channel", account: null, capabilities: new Set<string>(),
      sent: new Set<number>(), replaying: true, backlog: [] }, readyState: 1, sent: [] as any[],
      send(text: string) { this.sent.push(JSON.parse(text)); return text.length; }, close() { this.readyState = 3; } };
    broker.connected.set("E", ws as any);
    await broker.opened(ws as any);
    const b = broker as any;
    // No tool sends a live message by itself: this reply also messages E's live session (as the
    // dashboard's operator chat does), and its delivered_at write is slow.
    const operate = broker.operate.bind(broker);
    broker.operate = async (...args: Parameters<Broker["operate"]>) => {
      const value = await operate(...args);
      if (args[2] === "reply") await b.insertMessage(args[0], "E", "operator", "chat", (args[3] as any).body, null);
      if (args[2] === "reply" && (args[3] as any).refuse) throw new RequestError(409, "refused after writing");
      return value;
    };
    const markDelivered = b.markDelivered.bind(broker);
    const pendingDelivery: (() => void)[] = [];
    b.markDelivered = async (message: unknown) => {
      const delivery = Promise.withResolvers<void>();
      pendingDelivery.push(delivery.resolve);
      await delivery.promise;
      return markDelivered(message);
    };
    async function finishDeliveries(dispatch: Promise<unknown>, count: number) {
      let returned = false;
      void dispatch.then(() => { returned = true; }, () => { returned = true; });
      for (let i = 0; i < count; i++) {
        const release = await waitFor(() => pendingDelivery.shift(), "a delivery write to start");
        await new Promise<void>(resolve => setImmediate(resolve));
        release();
        expect(returned).toBe(false);
      }
      await dispatch;
    }
    const streamed: string[] = [];
    const stop = broker.subscribe((kind, data: any) => { if (kind === "message" && data.peer === "E") streamed.push(data.body); });
    const tag = fresh("live");
    const delivered = async (body: string) =>
      (await sql`SELECT delivered_at FROM messages WHERE body=${body} AND peer='E'`)[0]?.delivered_at ?? null;
    try {
      await finishDeliveries(broker.dispatch({ actor: "A" }, "reply", { body: `${tag} plain` }), 1);
      expect(await delivered(`${tag} plain`)).not.toBeNull();
      expect(streamed).toEqual([`${tag} plain`]);
      // The kept calls' deliveries are all awaited; the refused call's hooks never run.
      await finishDeliveries(broker.dispatch({ actor: "A" }, "execute", { code: `
        ticket.call("reply", {body: "${tag} one"});
        try { ticket.call("reply", {body: "${tag} refused", refuse: true}); } catch {}
        ticket.call("reply", {body: "${tag} two"});` }), 2);
      expect(await delivered(`${tag} one`)).not.toBeNull();
      expect(await delivered(`${tag} two`)).not.toBeNull();
      expect(streamed).toEqual([`${tag} plain`, `${tag} one`, `${tag} two`]);
      expect(ws.sent.map(m => m.body).filter(Boolean)).toEqual([`${tag} plain`, `${tag} one`, `${tag} two`]);
    } finally {
      stop();
      b.markDelivered = markDelivered;
      for (const release of pendingDelivery.splice(0)) release();
      broker.operate = operate;
      broker.connected.delete("E");
    }
  });

  test("the budget still applies to caught refusals", async () => {
    const broker = new Broker(sql, auth);
    const keep = await assigned(broker);
    const error: any = await broker.dispatch({ actor: "A" }, "execute", { code:
      `ticket.call("cancel_task", {id: "${keep}", reason: "x"});
       for (let i = 0; i < ${LIMITS.calls}; i++) { try { ticket.call("get_task", {id: "missing-" + i}); } catch {} }` })
      .catch(e => e);
    expect([error.status, error.message]).toEqual([400, "Code Mode budget exceeded"]);
    expect(await status(keep)).toBe("queued");
  });
});

describe("engine: the script's CPU budget starts after the engine's own setup", () => {
  /**
   * The engine's setup (new context, bootstrap) is slow on a cold or CPU-starved broker. A fake
   * clock jumps by `setupMs` inside newContext, so setup "takes" that long without waiting on real time.
   */
  async function runWithSlowSetup(setupMs: number, source: string) {
    const engine = new CodeEngine(1);
    const module = await newQuickJSAsyncWASMModule();
    const slow = Object.create(module, { newContext: { value: (...args: any[]) => {
      offset += setupMs;
      return module.newContext.call(module, ...args);
    } } });
    (engine as any).acquire = async () => slow;
    const now = performance.now;
    let offset = 0;
    performance.now = () => now.call(performance) + offset;
    try { return await engine.run<{ results: CallResult[] }>(source, new Set(["list_tasks"]), async () => ({ tasks: [] })); }
    finally { performance.now = now; }
  }

  test("setup longer than the CPU budget leaves the script its whole budget; the budget still bites; setup stays bounded", async () => {
    expect(LIMITS.cpuMs * 5).toBeLessThan(LIMITS.wallMs);
    const out = await runWithSlowSetup(LIMITS.cpuMs * 5, `ticket.call("list_tasks", {})`);
    expect(out.results).toEqual([{ operation: "list_tasks", result: { tasks: [] } }]);
    const busy = await runWithSlowSetup(LIMITS.cpuMs * 5, `ticket.call("list_tasks", {}); while (true) {}`).catch(e => e);
    expect([busy.status, busy.message]).toEqual([400, "Code failed or exceeded its budget"]);
    // A setup past the wall clock stops the bootstrap: a retryable refusal, not an internal error.
    const hung = await runWithSlowSetup(LIMITS.wallMs * 2, `ticket.call("list_tasks", {})`).catch(e => e);
    expect(hung).toBeInstanceOf(RequestError);
    expect([hung.status, hung.message]).toEqual([503, "Code Mode is busy; retry shortly"]);
  });
});
