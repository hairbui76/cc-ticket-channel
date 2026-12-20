// Goal 15, continue_of on the broker: migration 14, assign_task's continue_of (checks, retry,
// assigned event), the claim's run.continue (session only on the same worker, the 8000-character
// cap, "missing"), set_session (worker only, running only, its value checks, overwrite) and
// finish_task's continued and continue_note, exposed by get_task and list_tasks. In process
// (Broker) on a throwaway PostgreSQL database.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth, provision } from "./auth";
import { Broker, PREVIOUS_RESULT_MAX, aTools, capText, workerTools } from "./core";
import { connect, migrate, migrations, type Sql } from "./db";
import { LIMITS } from "./code-mode";
import { handleMcp, toolsFor } from "./mcp";
import { TICKET_MODEL } from "./ticket-model";
import { createTestDatabase, dropTestDatabase } from "./testing";

const dir = mkdtempSync(join(tmpdir(), "ticket-continue-"));
const keys = join(dir, "keys");
let dbUrl = "";
let sql: Sql;
let broker: Broker;
const databases: string[] = [];
const sessions: Record<string, string> = {};
const A = { actor: "A" };
let seq = 0;
const nextId = (label: string) => `${label}-${++seq}`;

const assign = (args: Record<string, unknown>) => broker.dispatch(A, "assign_task", { body: "work", force: true, ...args }) as Promise<any>;
/** A claim from the worker's pinned session; with "ticket-model" unless told otherwise. */
const claim = (worker: string, id: string, capabilities = [TICKET_MODEL]) =>
  broker.dispatch({ actor: worker }, "claim_task", { id }, sessions[worker], new Set(capabilities)) as Promise<any>;
const finish = (worker: string, args: Record<string, unknown>) =>
  broker.dispatch({ actor: worker }, "finish_task", { status: "done", result: "ok", ...args }, sessions[worker]) as Promise<any>;
const setSession = (actor: string, args: Record<string, unknown>) =>
  broker.dispatch({ actor }, "set_session", args, actor === "A" ? undefined : sessions[actor]) as Promise<any>;
const getTask = (actor: string, id: string) =>
  broker.dispatch({ actor }, "get_task", { id }, actor === "A" ? undefined : sessions[actor]) as Promise<any>;

/** A ticket for the worker that has run and finished with this status and result (and, optionally, a recorded session). */
async function finished(worker: string, { status = "done", result = "ok", session = null as string | null, label = "prev" } = {}) {
  const id = nextId(label);
  await assign({ id, worker });
  expect((await claim(worker, id)).claimed_now).toBe(true);
  if (session !== null) await setSession(worker, { id, session });
  await finish(worker, { id, status, result });
  return id;
}

async function refused(call: Promise<unknown> | (() => Promise<unknown>)): Promise<{ status: number; message: string }> {
  try { await (typeof call === "function" ? call() : call); } catch (error: any) {
    return { status: error.status, message: error.message };
  }
  throw new Error("expected a refusal");
}

beforeAll(async () => {
  provision(keys, ["B", "C"], false);
  dbUrl = await createTestDatabase("continueof");
  sql = connect(dbUrl, 10);
  await migrate(sql);
  broker = new Broker(sql, new Auth(keys));
  for (const [actor, kind] of [["B", "claude"], ["C", "codex"]] as const) {
    sessions[actor] = crypto.randomUUID();
    await broker.pin(actor, sessions[actor], kind);
  }
});
afterAll(async () => {
  await broker?.settle();
  await sql?.close();
  for (const url of databases) await dropTestDatabase(url);
  if (dbUrl) await dropTestDatabase(dbUrl);
  rmSync(dir, { recursive: true, force: true });
});

describe("migration 14", () => {
  test("adds four empty ticket columns with their checks on version-13 data; a second start is a no-op", async () => {
    const url = await createTestDatabase("continuemig");
    databases.push(url);
    const db = connect(url, 2);
    try {
      await db.begin(async tx => {
        await tx`CREATE TABLE schema_migrations (version int PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;
        for (const m of migrations.filter(m => m.version <= 13)) {
          await tx.unsafe(m.sql);
          await tx`INSERT INTO schema_migrations(version) VALUES (${m.version})`;
        }
      });
      await db`INSERT INTO tickets(id,worker,body,status,result,claimed_at,finished_at,tier) VALUES
        ('d','B','done','done','ok',now(),now(),'S'), ('r','C','running','running',null,now(),null,null)`;
      const before = await db`SELECT * FROM tickets ORDER BY id`;
      await migrate(db);
      expect((await db`SELECT max(version) AS v FROM schema_migrations`)[0].v).toBe(Math.max(...migrations.map(m => m.version)));
      const after = await db`SELECT * FROM tickets ORDER BY id`;
      for (const [i, row] of after.entries()) {
        // Migration 18 (Goal 28) adds goal and size, NULL on old rows as well; migration 20's owner
        // stays NULL until serve's backfill (not run here).
        const { continue_of, agent_session, continued, continue_note, goal, size, creator, owner, ...rest } = row;
        expect([continue_of, agent_session, continued, continue_note, goal, size]).toEqual([null, null, null, null, null, null]);
        expect([creator, owner]).toEqual([null, null]);
        expect(rest).toEqual({ ...before[i] });
      }
      // Idempotent: a second start applies nothing and changes nothing.
      const applied = await db`SELECT version, applied_at FROM schema_migrations ORDER BY version`;
      await migrate(db);
      expect(await db`SELECT version, applied_at FROM schema_migrations ORDER BY version`).toEqual(applied);
      expect(await db`SELECT * FROM tickets ORDER BY id`).toEqual(after);
      // The checks.
      await expect(db`UPDATE tickets SET continued='maybe' WHERE id='d'`).rejects.toThrow();
      await expect(db`UPDATE tickets SET agent_session='has space' WHERE id='d'`).rejects.toThrow();
      await expect(db`UPDATE tickets SET agent_session='-x' WHERE id='d'`).rejects.toThrow();
      await expect(db`UPDATE tickets SET continue_note=${"n".repeat(301)} WHERE id='d'`).rejects.toThrow();
      await db`UPDATE tickets SET continued='fresh', agent_session='abc:1.2_x-y', continue_note=${"n".repeat(300)} WHERE id='d'`;
      // No foreign key: a referenced ticket can still be deleted.
      await db`INSERT INTO tickets(id,worker,body,continue_of) VALUES ('f','B','follow-up','d')`;
      await db`DELETE FROM tickets WHERE id='d'`;
      expect((await db`SELECT continue_of FROM tickets WHERE id='f'`)[0].continue_of).toBe("d");
    } finally {
      await db.close();
    }
  });
});

describe("assign_task continue_of", () => {
  test("refuses a bad or self reference with 400, an unknown one with 404 and an unfinished one with 409", async () => {
    const id = nextId("bad");
    for (const value of [5, "", "has space", true, {}]) {
      expect((await refused(assign({ id, worker: "B", continue_of: value }))).status).toBe(400);
    }
    expect(await refused(assign({ id, worker: "B", continue_of: id }))).toMatchObject({ status: 400, message: expect.stringContaining("another ticket") });
    // 404, the answer to another owner's ticket too (ts/owner-scope.test.ts).
    expect(await refused(assign({ id, worker: "B", continue_of: "nope-404" }))).toMatchObject({ status: 404, message: expect.stringContaining("not found") });
    // Queued, running and cancelled tickets cannot be continued.
    const queued = nextId("q");
    await assign({ id: queued, worker: "C" });
    expect(await refused(assign({ id, worker: "B", continue_of: queued }))).toMatchObject({ status: 409, message: expect.stringContaining("queued") });
    const runningId = nextId("r");
    await assign({ id: runningId, worker: "C" });
    await claim("C", runningId);
    expect((await refused(assign({ id, worker: "B", continue_of: runningId }))).status).toBe(409);
    await finish("C", { id: runningId });
    await broker.dispatch(A, "cancel_task", { id: queued, reason: "not needed" });
    expect((await refused(assign({ id, worker: "B", continue_of: queued }))).status).toBe(409);
    // Nothing was created by the refusals.
    expect((await sql`SELECT count(*)::int AS n FROM tickets WHERE id=${id}`)[0].n).toBe(0);
  });

  test("a done or failed ticket can be continued, by its worker or another; stored, returned and in the assigned event", async () => {
    const done = await finished("B");
    const failed = await finished("B", { status: "failed", result: "broke" });
    const same = nextId("same");
    const created = await assign({ id: same, worker: "B", continue_of: done });
    expect(created).toMatchObject({ id: same, continue_of: done, agent_session: null, continued: null, continue_note: null });
    const other = nextId("other");
    expect(await assign({ id: other, worker: "C", continue_of: failed })).toMatchObject({ id: other, continue_of: failed });
    const [event] = await sql`SELECT data FROM events WHERE kind='assigned' AND ticket_id=${other}`;
    expect(event.data).toMatchObject({ worker: "C", continue_of: failed });
    const [plain] = await sql`SELECT data FROM events WHERE kind='assigned' AND ticket_id=${done}`;
    expect("continue_of" in plain.data).toBe(false);
  });

  test("a retry with the same continue_of is answered as before; a different or missing one is 409", async () => {
    const prev = await finished("B");
    const prev2 = await finished("B");
    const id = nextId("retry");
    await assign({ id, worker: "B", continue_of: prev });
    expect(await assign({ id, worker: "B", continue_of: prev })).toMatchObject({ id, continue_of: prev, status: "queued" });
    expect((await refused(assign({ id, worker: "B", continue_of: prev2 }))).status).toBe(409);
    expect((await refused(assign({ id, worker: "B" }))).status).toBe(409);
    // A plain ticket retried with a continue_of is a different assignment too.
    const plain = nextId("plain");
    await assign({ id: plain, worker: "B" });
    expect((await refused(assign({ id: plain, worker: "B", continue_of: prev }))).status).toBe(409);
    // The retry check does not re-read the earlier ticket: deleted since, the same retry still answers.
    await sql`DELETE FROM tickets WHERE id=${prev}`;
    expect(await assign({ id, worker: "B", continue_of: prev })).toMatchObject({ id, continue_of: prev });
    expect((await sql`SELECT count(*)::int AS n FROM events WHERE kind='assigned' AND ticket_id=${id}`)[0].n).toBe(1);
  });
});

describe("claim_task run.continue", () => {
  test("the same worker gets the recorded session, the status and the result", async () => {
    const prev = await finished("B", { session: "sess-1", result: "the answer" });
    const id = nextId("cont");
    await assign({ id, worker: "B", continue_of: prev });
    const claimed = await claim("B", id);
    expect(claimed.claimed_now).toBe(true);
    expect(claimed.run).toMatchObject({ source: expect.any(String) });
    expect(claimed.run.continue).toEqual({ of: prev, session: "sess-1", previous_status: "done", previous_result: "the answer" });
    // A repeated claim answers without a run.
    expect(await claim("B", id)).toEqual({ claimed_now: false, status: "running", run: null });
  });

  test("another worker gets no session, only the previous result; a failed ticket says so", async () => {
    const prev = await finished("B", { status: "failed", result: "it broke", session: "sess-b" });
    const id = nextId("cross");
    await assign({ id, worker: "C", continue_of: prev });
    expect((await claim("C", id)).run.continue).toEqual({ of: prev, session: null, previous_status: "failed", previous_result: "it broke" });
  });

  test("a reassignment before the claim decides by the claiming worker", async () => {
    const prev = await finished("B", { session: "sess-r" });
    const id = nextId("moved");
    await assign({ id, worker: "C", continue_of: prev });
    await broker.dispatch(A, "reassign_task", { id, worker: "B", force: true });
    expect((await claim("B", id)).run.continue.session).toBe("sess-r");
  });

  test("the same worker without a recorded session gets session null", async () => {
    const prev = await finished("B");
    const id = nextId("nosess");
    await assign({ id, worker: "B", continue_of: prev });
    expect((await claim("B", id)).run.continue).toMatchObject({ session: null, previous_status: "done" });
  });

  test("previous_result is capped at 8000 characters with a [truncated] marker", async () => {
    const long = "é".repeat(5000) + "😀".repeat(7000);
    const prev = await finished("B", { result: long });
    const id = nextId("cap");
    await assign({ id, worker: "B", continue_of: prev });
    const text: string = (await claim("B", id)).run.continue.previous_result;
    expect([...text].length).toBe(PREVIOUS_RESULT_MAX);
    expect(text.endsWith("\n[truncated]")).toBe(true);
    expect(long.startsWith(text.slice(0, -"\n[truncated]".length))).toBe(true);
    // Exactly 8000 is kept whole.
    expect(capText("x".repeat(8000))).toBe("x".repeat(8000));
    expect([...capText("x".repeat(8001))].length).toBe(8000);
  });

  test("a referenced ticket deleted before the claim is missing: no session, empty result", async () => {
    const prev = await finished("B", { session: "gone-1", result: "secret-ish" });
    const id = nextId("missing");
    await assign({ id, worker: "B", continue_of: prev });
    await sql`DELETE FROM tickets WHERE id=${prev}`;
    expect((await claim("B", id)).run.continue).toEqual({ of: prev, session: null, previous_status: "missing", previous_result: "" });
  });

  test("a ticket without continue_of has no continue key; a session without ticket-model gets a run with only continue", async () => {
    const plain = nextId("plain");
    await assign({ id: plain, worker: "B" });
    const claimed = await claim("B", plain);
    expect(claimed.run).not.toBeNull();
    expect("continue" in claimed.run).toBe(false);
    const legacy = nextId("legacy");
    await assign({ id: legacy, worker: "B" });
    expect((await claim("B", legacy, [])).run).toBeNull();
    const prev = await finished("C", { session: "c-1" });
    const id = nextId("bare");
    await assign({ id, worker: "C", continue_of: prev });
    expect((await claim("C", id, [])).run).toEqual({ continue: { of: prev, session: "c-1", previous_status: "done", previous_result: "ok" } });
  });
});

describe("set_session", () => {
  test("is a worker tool (MCP and Code Mode), never the coordinator's", async () => {
    expect(toolsFor("worker").map(t => t.name)).toContain("set_session");
    expect(toolsFor("coordinator").map(t => t.name)).not.toContain("set_session");
    expect(workerTools.has("set_session")).toBe(true);
    expect(aTools.has("set_session")).toBe(false);
    const id = nextId("coord");
    await assign({ id, worker: "B" });
    await claim("B", id);
    expect(await refused(setSession("A", { id, session: "s" }))).toMatchObject({ status: 403 });
  });

  test("hides other workers' tickets (404), only while running (409), only a valid value (400); a later call overwrites", async () => {
    const id = nextId("set");
    await assign({ id, worker: "B" });
    expect((await refused(setSession("B", { id, session: "early" }))).status).toBe(409);
    await claim("B", id);
    const unknown = await refused(setSession("C", { id: "nope-x", session: "s" }));
    expect(unknown).toMatchObject({ status: 404, message: "Ticket not found" });
    expect(await refused(setSession("C", { id, session: "s" }))).toEqual(unknown);
    // A leading '-', '.', '_' or ':' is refused too: an adapter never passes "-x" or ".." on as an option or path.
    for (const session of ["", "has space", "a/b", "x".repeat(201), 7, null, undefined, "ä", "-x", "--resume", "..", ".a", "_a", ":a"]) {
      expect((await refused(setSession("B", { id, session }))).status).toBe(400);
    }
    expect(await setSession("B", { id, session: "x".repeat(200) })).toEqual({ id, session: "x".repeat(200) });
    expect(await setSession("B", { id, session: "thread_01:A.b-c" })).toEqual({ id, session: "thread_01:A.b-c" });
    expect((await getTask("B", id)).agent_session).toBe("thread_01:A.b-c");
    await finish("B", { id });
    expect((await refused(setSession("B", { id, session: "late" }))).status).toBe(409);
    expect((await getTask("A", id)).agent_session).toBe("thread_01:A.b-c");
  });
  test("a late conditional resume record leaves the fresh session ID intact", async () => {
    const id = nextId("record-order");
    await assign({ id, worker: "B" });
    await claim("B", id);
    expect(await setSession("B", { id, session: "initial", if_unset: true })).toEqual({ id, session: "initial" });
    expect(await setSession("B", { id, session: "fresh" })).toEqual({ id, session: "fresh" });
    expect(await setSession("B", { id, session: "initial", if_unset: true })).toEqual({ id, session: "fresh" });
    expect((await getTask("B", id)).agent_session).toBe("fresh");
  });

});

describe("set_session through MCP and Code Mode", () => {
  test("MCP tools/call set_session works for the worker; the coordinator has no such tool", async () => {
    const id = nextId("mcp");
    await assign({ id, worker: "C" });
    await claim("C", id);
    const rpc = async (actor: string, name: string, args: unknown) => {
      const request = new Request("http://x/mcp", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
      return (await (await handleMcp(request, { actor }, (identity, op, a) => broker.dispatch(identity, op, a), {})).json()) as any;
    };
    const ok = await rpc("C", "set_session", { id, session: "019a-thread" });
    expect(ok.result.structuredContent).toEqual({ id, session: "019a-thread" });
    expect((await rpc("C", "set_session", { id, session: "-bad" })).result.isError).toBe(true);
    expect((await rpc("A", "set_session", { id, session: "x" })).error.code).toBe(-32602);
    expect((await getTask("A", id)).agent_session).toBe("019a-thread");
  });

  test("Code Mode: a worker's batch may call set_session; the coordinator's may not", async () => {
    // This test is about who may call set_session, not the Code Mode CPU budget (100 ms of wall time
    // minus database waits), which a busy machine (a parallel test run) can exhaust. The wall clock
    // budget still applies; code-mode.test.ts tests the CPU budget. Restored in finally.
    const cpuMs = LIMITS.cpuMs;
    LIMITS.cpuMs = LIMITS.wallMs;
    try { await codeModeSetSession(); } finally { LIMITS.cpuMs = cpuMs; }
  });

  async function codeModeSetSession() {
    const id = nextId("code");
    await assign({ id, worker: "B" });
    await claim("B", id);
    const out: any = await broker.dispatch({ actor: "B" }, "execute", { code: `ticket.call("set_session", {id: "${id}", session: "code-1"});` });
    expect(out.results[0]).toMatchObject({ operation: "set_session" });
    expect((await getTask("A", id)).agent_session).toBe("code-1");
    // Not among the coordinator's operations: the whole batch is refused.
    expect(await refused(broker.dispatch(A, "execute", { code: `ticket.call("set_session", {id: "${id}", session: "lead"});` })))
      .toEqual({ status: 400, message: "Unknown ticket operation" });
    expect((await getTask("A", id)).agent_session).toBe("code-1");
  }
});

describe("finish_task continued", () => {
  test("stores continued and continue_note; get_task, list_tasks and the finished event show them", async () => {
    const prev = await finished("B", { session: "s-9" });
    const id = nextId("fin");
    await assign({ id, worker: "B", continue_of: prev });
    await claim("B", id);
    await setSession("B", { id, session: "s-10" });
    for (const bad of [{ continued: "maybe" }, { continued: 1 }, { continue_note: "n".repeat(301) }, { continue_note: "  " }, { continue_note: 3 },
      { continue_note: "nul\u0000" }, { continue_note: "lone \ud800" }]) {
      expect((await refused(finish("B", { id, ...bad }))).status).toBe(400);
    }
    const note = "resume failed: session expired <b>&";
    const done = await finish("B", { id, continued: "fresh", continue_note: note });
    expect(done).toMatchObject({ id, status: "done", continue_of: prev, agent_session: "s-10", continued: "fresh", continue_note: note });
    expect(await getTask("A", id)).toMatchObject({ continue_of: prev, agent_session: "s-10", continued: "fresh", continue_note: note });
    const listed = (await broker.dispatch(A, "list_tasks", { limit: 100 }) as any).tasks.find((t: any) => t.id === id);
    expect(listed).toMatchObject({ continue_of: prev, agent_session: "s-10", continued: "fresh", continue_note: note });
    const workerList = (await broker.dispatch({ actor: "B" }, "list_tasks", {}, sessions.B) as any).tasks.find((t: any) => t.id === id);
    expect(workerList).toMatchObject({ continue_of: prev, continued: "fresh" });
    const [event] = await sql`SELECT data FROM events WHERE kind='finished' AND ticket_id=${id}`;
    expect(event.data).toMatchObject({ status: "done", continued: "fresh", continue_note: note });
    // A repeated finish answers as before, with the same fields or without them; different ones are 409.
    expect(await finish("B", { id, continued: "fresh", continue_note: note })).toMatchObject({ continued: "fresh", continue_note: note });
    expect(await finish("B", { id })).toMatchObject({ continued: "fresh", continue_note: note });
    expect((await refused(finish("B", { id, continued: "resumed" }))).status).toBe(409);
    expect((await refused(finish("B", { id, continued: "fresh", continue_note: "other" }))).status).toBe(409);
    expect((await sql`SELECT count(*)::int AS n FROM events WHERE kind='finished' AND ticket_id=${id}`)[0].n).toBe(1);
    // A resumed follow-up without a note.
    const id2 = nextId("fin");
    await assign({ id: id2, worker: "B", continue_of: id });
    expect((await claim("B", id2)).run.continue.session).toBe("s-10");
    expect(await finish("B", { id: id2, continued: "resumed" })).toMatchObject({ continued: "resumed", continue_note: null });
  });

  test("a finish without them stores nulls, as before", async () => {
    const id = await finished("C");
    expect(await getTask("A", id)).toMatchObject({ continue_of: null, agent_session: null, continued: null, continue_note: null });
    const [event] = await sql`SELECT data FROM events WHERE kind='finished' AND ticket_id=${id}`;
    expect(Object.keys(event.data).sort()).toEqual(["result", "status"]);
  });
});
