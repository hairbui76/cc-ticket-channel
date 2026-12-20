// Ticket ownership (Task 3 of the multi-coordinator plan): every ticket-addressed operation and every
// coordinator read is scoped to the caller's own tickets. A second coordinator (c2, issued by the CLI
// against the running broker) gets 404 as if another owner's ticket did not exist, a bare 409 when it
// reuses that ticket's ID, and nothing of it in list_tasks or search_tickets; set_worker_model is
// admin only. Real broker subprocess on a throwaway database (TEST_DATABASE_URL).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provision } from "./auth";
import { connect, type Sql } from "./db";
import { brokerEnv, createTestDatabase, dropTestDatabase, root, startBroker, waitFor } from "./testing";

const dir = mkdtempSync(join(tmpdir(), "ticket-owner-scope-"));
const keys = join(dir, "keys");
const urlFile = join(dir, "database-url");
let url = "";
let sql: Sql;
let broker: Awaited<ReturnType<typeof startBroker>> | undefined;
let base = "";
const tokens: Record<string, string> = {};
const sessions: Record<string, string> = {};

const toolAs = (actor: string, op: string, args: unknown) => fetch(`${base}/v1/tools/${op}`, {
  method: "POST", body: JSON.stringify(args),
  headers: { authorization: "Bearer " + tokens[actor], "x-ticket-session": sessions[actor] ??= crypto.randomUUID(),
    "content-type": "application/json" },
});
// The workers never connect here: force makes them assignable while offline.
const assignAs = async (actor: string, args: Record<string, unknown>) => {
  const response = await toolAs(actor, "assign_task", { force: true, ...args });
  expect([response.status, await response.clone().text()]).toEqual([200, expect.anything()]);
  return response.json();
};

beforeAll(async () => {
  provision(keys, ["B", "C"], false);
  for (const actor of ["A", "B", "C"]) tokens[actor] = readFileSync(join(keys, `${actor}.token`), "utf8").trim();
  url = await createTestDatabase("owner_scope");
  sql = connect(url, 2);
  broker = await startBroker(keys, url, dir);
  base = broker.base;
  const issued = Bun.spawnSync(["bun", "ts/broker.ts", "add-coordinator", "c2", "--keys", keys, "--database-url-file", urlFile],
    { cwd: root, env: brokerEnv(), stdout: "pipe", stderr: "pipe" });
  if (issued.exitCode !== 0) throw new Error(`add-coordinator failed: ${issued.stderr.toString()}`);
  tokens.c2 = issued.stdout.toString().trim();
  await waitFor(async () => (await fetch(base + "/v1/me", { headers: { authorization: "Bearer " + tokens.c2 } })).status === 200,
    "the broker to load c2");
});
afterAll(async () => {
  await broker?.stop();
  await sql?.close();
  if (url) await dropTestDatabase(url);
  rmSync(dir, { recursive: true, force: true });
});

test("a coordinator cannot see or touch another owner's ticket (404 everywhere)", async () => {
  await assignAs("A", { id: "a-1", worker: "B", body: "x", paths: ["src/**"] });
  expect((await sql`SELECT owner FROM tickets WHERE id='a-1'`)[0].owner).toBe("A");
  for (const [op, args] of [["get_task", { id: "a-1" }], ["ack_result", { id: "a-1" }], ["cancel_task", { id: "a-1", reason: "r" }],
      ["reassign_task", { id: "a-1", worker: "C" }], ["release_lease", { id: "a-1" }], ["message_ticket", { ticket_id: "a-1", body: "hi" }]] as const) {
    const r = await toolAs("c2", op, args);
    expect([op, r.status, (await r.json()).error]).toEqual([op, 404, "Ticket not found"]);
  }
  expect((await (await toolAs("c2", "list_tasks", {})).json()).tasks.map((t: any) => t.id)).toEqual([]);
  // (A query is at least 2 characters: the ticket's ID.)
  expect((await (await toolAs("c2", "search_tickets", { query: "a-1" })).json()).tickets).toEqual([]);
  // Nothing changed: still queued on B with its lease; the owner sees and lists it.
  const own = await (await toolAs("A", "get_task", { id: "a-1" })).json();
  expect(own).toMatchObject({ id: "a-1", worker: "B", status: "queued", paths: ["src/**"] });
  expect((await (await toolAs("A", "list_tasks", {})).json()).tasks.map((t: any) => t.id)).toContain("a-1");
  expect((await (await toolAs("A", "search_tickets", { query: "a-1" })).json()).tickets.map((t: any) => t.id)).toEqual(["a-1"]);
});

test("a CLI-issued coordinator assigns without a restart and owns what it assigns", async () => {
  const created = await assignAs("c2", { id: "c-1", worker: "C", body: "mine" });
  expect(created).toMatchObject({ id: "c-1", worker: "C", status: "queued" });
  expect((await sql`SELECT owner, creator FROM tickets WHERE id='c-1'`)[0]).toEqual({ owner: "c2", creator: null });
  expect((await (await toolAs("c2", "list_tasks", {})).json()).tasks.map((t: any) => t.id)).toEqual(["c-1"]);
  expect((await (await toolAs("A", "list_tasks", {})).json()).tasks.map((t: any) => t.id)).not.toContain("c-1");
  expect((await toolAs("A", "get_task", { id: "c-1" })).status).toBe(404);
  // A worker still sees its own tickets, whoever owns them.
  expect((await (await toolAs("C", "list_tasks", {})).json()).tasks.map((t: any) => t.id)).toEqual(["c-1"]);
});

test("reply naming another owner's ticket is not found, like a missing one, and writes nothing", async () => {
  const before = (await sql`SELECT count(*)::int n FROM messages WHERE ticket_id='a-1'`)[0].n;
  const eventsBefore = (await sql`SELECT count(*)::int n FROM events WHERE ticket_id='a-1' AND kind='message'`)[0].n;
  for (const ticket_id of ["a-1", "no-such-ticket"]) {
    const r = await toolAs("c2", "reply", { ticket_id, body: "about it" });
    expect([ticket_id, r.status, (await r.json()).error]).toEqual([ticket_id, 404, "Ticket not found"]);
  }
  expect((await sql`SELECT count(*)::int n FROM messages WHERE ticket_id='a-1'`)[0].n).toBe(before);
  expect((await sql`SELECT count(*)::int n FROM events WHERE ticket_id='a-1' AND kind='message'`)[0].n).toBe(eventsBefore);
  // Its own ticket, and no ticket at all, still work; the owner may name its ticket.
  expect((await toolAs("c2", "reply", { ticket_id: "c-1", body: "about mine" })).status).toBe(200);
  expect((await toolAs("c2", "reply", { body: "no ticket" })).status).toBe(200);
  expect((await toolAs("A", "reply", { ticket_id: "a-1", body: "about mine" })).status).toBe(200);
});

test("depends_on and continue_of across owners are not found", async () => {
  const dep = await toolAs("c2", "assign_task", { id: "c-2", worker: "B", body: "y", depends_on: ["a-1"] });
  expect([dep.status, (await dep.json()).error]).toEqual([404, "depends_on ticket a-1 not found"]);
  await sql`UPDATE tickets SET status='done', result='r', claimed_at=now(), finished_at=now() WHERE id='a-1'`;
  const cont = await toolAs("c2", "assign_task", { id: "c-3", worker: "B", body: "y", continue_of: "a-1" });
  expect([cont.status, (await cont.json()).error]).toEqual([404, "continue_of: ticket a-1 not found"]);
  // The same answer as a ticket that does not exist at all.
  const none = await toolAs("c2", "assign_task", { id: "c-3", worker: "B", body: "y", continue_of: "nope" });
  expect([none.status, (await none.json()).error]).toEqual([404, "continue_of: ticket nope not found"]);
  expect((await sql`SELECT count(*)::int n FROM tickets WHERE id IN ('c-2','c-3')`)[0].n).toBe(0);
});

test("reusing another owner's ID is a bare 409", async () => {
  const r = await toolAs("c2", "assign_task", { id: "a-1", worker: "B", body: "x" });
  expect(r.status).toBe(409);
  expect(await r.json()).toEqual({ error: "ID already belongs to a different assignment" });
});

test("answer_question on another owner's ticket is not found", async () => {
  await sql`UPDATE tickets SET status='running', result=NULL, finished_at=NULL WHERE id='a-1'`;
  const [{ id }] = await sql`INSERT INTO ticket_questions(ticket_id, worker, body, wait_until)
    VALUES ('a-1', 'B', 'which?', now() + interval '1 hour') RETURNING id::int`;
  const r = await toolAs("c2", "answer_question", { question_id: id, body: "this one" });
  expect([r.status, (await r.json()).error]).toEqual([404, "Question not found"]);
  expect((await sql`SELECT status FROM ticket_questions WHERE id=${id}`)[0].status).toBe("open");
  expect((await toolAs("A", "answer_question", { question_id: id, body: "this one" })).status).toBe(200);
});

test("Code Mode batches get the same 404s", async () => {
  const r = await toolAs("c2", "execute", { code: "try { ticket.call('get_task', {id: 'a-1'}) } catch (e) {}" });
  expect(r.status).toBe(200);
  expect((await r.json()).results).toEqual([{ operation: "get_task", error: { status: 404, message: "Ticket not found" } }]);
});

test("set_worker_model is admin only", async () => {
  const r = await toolAs("A", "set_worker_model", { worker: "B", model: null, effort: null });
  expect([r.status, (await r.json()).error]).toEqual([403, "Admin only"]);
  expect((await toolAs("c2", "set_worker_model", { worker: "B", model: null, effort: null })).status).toBe(403);
});

test("a coordinator is never a worker: not listed, not assignable", async () => {
  const workers = (await (await toolAs("c2", "list_workers", {})).json()).workers.map((w: any) => w.id);
  expect(workers).toEqual(["B", "C"]);
  const r = await toolAs("A", "assign_task", { id: "a-9", worker: "c2", body: "x" });
  expect([r.status, (await r.json()).error]).toEqual([400, "Unknown worker ID"]);
});
