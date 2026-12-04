// Code Mode (ts/code-mode.ts): a refused ticket.call is catchable when the caller isolates calls.
// The engine part runs scripts against a throwaway PostgreSQL database (TEST_DATABASE_URL, see
// ts/testing.ts) through the real write queue: the batch is one job, each call a nested run() (a
// savepoint), exactly the wiring Broker.dispatch needs for execute. The broker part drives
// Broker.dispatch("execute") end to end; it is test.todo until ts/core.ts opts in (isolatedCalls).
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth, RequestError, provision } from "./auth";
import { CodeEngine, LIMITS, type RunOptions } from "./code-mode";
import { Broker } from "./core";
import { connect, migrate, type Db, type Sql } from "./db";
import { createTestDatabase, dropTestDatabase } from "./testing";
import { WriteQueue } from "./write-queue";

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
  const operations = new Set(["insert", "refuse", "crash", "unavailable", "dberror", "rows"]);
  beforeEach(async () => { await sql`DELETE FROM cm_rows`; });

  /** Each operation writes first, then answers or fails as its name says. */
  async function operate(db: Db, name: string, args: any) {
    if (name === "rows") return (await db`SELECT k FROM cm_rows ORDER BY seq`).map((r: any) => r.k);
    await db`INSERT INTO cm_rows(k) VALUES (${args.k})`;
    if (name === "refuse") throw new RequestError(args.status ?? 409, `refused ${args.k}`);
    if (name === "crash") throw new Error(`internal ${args.k}`);
    if (name === "unavailable") throw new RequestError(503, "The broker is busy");
    if (name === "dberror") await db`SELECT 1/0`;
    return { k: args.k };
  }

  /** The batch as one write-queue job; with isolatedCalls each call is a nested run (a savepoint). */
  function run(source: string, options: RunOptions = { isolatedCalls: true }, q = queue()) {
    let outer: Db | undefined;
    return engine.run(source, operations,
      (name, args) => options.isolatedCalls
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
    expect((await fatal(`ticket.call("dberror", {k: "b"})`)).message).toBe("division by zero");
    expect((await fatal(`ticket.call("nope", {})`)).message).toBe("Unknown ticket operation");
    expect((await fatal(`ticket.call("insert", {k: "x".repeat(${LIMITS.bytes})})`)).message).toBe("Code Mode response exceeds 256 KiB");
    expect((await fatal(`ticket.call("refuse", {k: "m".repeat(${LIMITS.bytes})})`)).message).toBe("Code Mode response exceeds 256 KiB");
    const syntax = await run(`ticket.call("insert", {k: "a"}); try { ticket.call(" }`).catch(e => e);
    expect(syntax.status).toBe(400);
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
  /** test.todo until Broker.dispatch passes isolatedCalls (ts/core.ts); `bun test --todo` runs them. */
  const pending = test.todo;
  const fresh = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;

  async function assigned(broker: Broker, worker = "E") {
    const id = fresh("cm");
    await broker.dispatch({ actor: "A" }, "assign_task", { id, worker, body: id, force: true });
    return id;
  }
  const status = async (id: string) => (await sql`SELECT status FROM tickets WHERE id=${id}`)[0]?.status;

  pending("a caught 409 lets the next call commit; the result list records it", async () => {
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

  pending("a caught refusal's writes and pushes are undone", async () => {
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

  pending("the budget still applies to caught refusals", async () => {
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
