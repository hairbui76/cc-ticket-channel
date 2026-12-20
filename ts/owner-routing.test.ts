// Routing to the owner (Task 4 of the multi-coordinator plan): results, questions, notes and chat
// about a ticket reach the coordinator that owns it, by every path (live push, connect replay, note
// thread), and never another coordinator. A and c2 each hold a watcher that declared "questions";
// c3 is a coordinator seen only on /mcp; adm is an admin. In process (Broker) on a throwaway
// PostgreSQL database.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth, provision } from "./auth";
import { Broker, type SessionKind, type Watcher, ciNoteOwner } from "./core";
import { connect, migrate, type Sql } from "./db";
import { issueIdentity, loadIdentities } from "./identities";
import { createTestDatabase, dropTestDatabase } from "./testing";

const dir = mkdtempSync(join(tmpdir(), "ticket-owner-routing-"));
const keys = join(dir, "keys");
let dbUrl = "";
let sql: Sql;
let auth: Auth;
let broker: Broker;
const sessions: Record<string, string> = {};
const sockets: Record<string, FakeSocket> = {};
const QUESTIONS = ["questions"];
const ASK = ["ask-master"];

type FakeSocket = ReturnType<typeof fakeSocket>;
function fakeSocket(actor: string, session: string, client: Watcher["client"], capabilities: string[], replaying = false) {
  return {
    data: { actor, session, client, account: null, capabilities: new Set(capabilities), sent: new Set<number>(),
      replaying, backlog: [] } as Watcher,
    readyState: 1,
    sent: [] as any[],
    send(text: string) { this.sent.push(JSON.parse(text)); return text.length; },
    close() { this.readyState = 3; },
  };
}

/** Pin the actor to a fresh session and put a connected fake watcher in place (no replay). */
async function attach(actor: string, kind: SessionKind, client: Watcher["client"], capabilities: string[]) {
  const session = crypto.randomUUID();
  sessions[actor] = session;
  await broker.pin(actor, session, kind);
  const ws = fakeSocket(actor, session, client, capabilities);
  broker.connected.set(actor, ws as any);
  sockets[actor] = ws;
  return ws;
}
/** A reconnect of the actor's pinned session through the broker's connect replay; returns what the replay sent. */
async function connectAndCollect(actor: string, capabilities = QUESTIONS) {
  broker.connected.delete(actor);
  const ws = fakeSocket(actor, sessions[actor], "claude-channel", capabilities, true);
  await broker.opened(ws as any);
  sockets[actor] = ws;
  return ws.sent;
}
const closeWatcher = (actor: string) => { broker.connected.delete(actor); };
/** Every event the actor's watchers received in this file (replays included). */
const seen: Record<string, any[]> = {};
const events = (actor: string) => [...(seen[actor] ?? []), ...(sockets[actor]?.sent ?? [])];
const keep = (actor: string) => { (seen[actor] ??= []).push(...(sockets[actor]?.sent ?? [])); };

const toolAs = (actor: string, op: string, args: Record<string, unknown>, capabilities: string[] = []) =>
  broker.dispatch({ actor }, op, args, auth.isWorker(actor) ? sessions[actor] : undefined, new Set(capabilities)) as Promise<any>;
const assignAs = (actor: string, args: Record<string, unknown>) => toolAs(actor, "assign_task", { force: true, ...args });
const claim = async (worker: string, id: string) => {
  expect((await toolAs(worker, "claim_task", { id })).claimed_now).toBe(true);
};
const claimAndFinish = async (worker: string, id: string, status = "done") => {
  await claim(worker, id);
  await toolAs(worker, "finish_task", { id, status, result: "r" });
};
const askMaster = (worker: string, ticket: string, body: string) =>
  toolAs(worker, "ask_master", { ticket_id: ticket, body }, ASK);
const notes = (ticket: string) => sql`SELECT peer, sender FROM messages WHERE kind='note' AND ticket_id=${ticket} ORDER BY id`;
const about = (actor: string, ids: string[]) => events(actor).filter(e => ids.includes(e.id ?? e.ticket_id));

beforeAll(async () => {
  provision(keys, ["B", "C", "D", "E"], false);
  auth = new Auth(keys);
  dbUrl = await createTestDatabase("ownerrouting");
  sql = connect(dbUrl, 10);
  await migrate(sql);
  await issueIdentity(sql, auth, "c2", "coordinator", "Coord Two", "test");
  await issueIdentity(sql, auth, "c3", "coordinator", null, "test");
  await issueIdentity(sql, auth, "adm", "admin", "Root", "test");
  const { rows, revoked } = await loadIdentities(sql);
  auth.applyIdentities(rows, revoked);
  broker = new Broker(sql, auth);
  await attach("A", "channel", "claude-channel", QUESTIONS);
  await attach("c2", "channel", "claude-channel", QUESTIONS);
  for (const worker of ["B", "C", "D", "E"]) await attach(worker, "claude", "claude-worker", ASK);
});
afterAll(async () => {
  await broker?.settle();
  await sql?.close();
  if (dbUrl) await dropTestDatabase(dbUrl);
  rmSync(dir, { recursive: true, force: true });
});

test("a result is pushed to its owner only, and replayed to its owner only", async () => {
  await assignAs("c2", { id: "c-1", worker: "B", body: "x" });
  await claimAndFinish("B", "c-1");
  await broker.settle();
  expect(events("c2").filter(e => e.id === "c-1" && e.kind === "result")).toHaveLength(1);
  expect(events("A").some(e => e.id === "c-1")).toBe(false);
  keep("A");
  const replay = await connectAndCollect("A");
  expect(replay.map(e => e.id)).not.toContain("c-1");
  // The owner's own reconnect replays its unacked result.
  keep("c2");
  expect((await connectAndCollect("c2")).filter(e => e.id === "c-1").map(e => e.kind)).toEqual(["result"]);
  // A's own result still reaches A.
  await assignAs("A", { id: "a-1", worker: "B", body: "x" });
  await claimAndFinish("B", "a-1");
  await broker.settle();
  expect(events("A").filter(e => e.id === "a-1" && e.kind === "result")).toHaveLength(1);
  expect(events("c2").some(e => e.id === "a-1")).toBe(false);
});

test("ask_master goes to the owner; owner offline means unavailable; an owner active on /mcp counts as online", async () => {
  await assignAs("c2", { id: "c-2", worker: "B", body: "x" });
  await claim("B", "c-2");
  const asked = await askMaster("B", "c-2", "which file?");
  expect(asked.master).toBe("notified");
  await broker.settle();
  expect(events("c2").filter(e => e.kind === "question").map(e => e.ticket_id)).toEqual(["c-2"]);
  expect(events("A").some(e => e.kind === "question")).toBe(false);
  // The connect replay of open questions is owner-scoped too.
  keep("A");
  expect((await connectAndCollect("A")).some(e => e.kind === "question")).toBe(false);
  keep("c2");
  expect((await connectAndCollect("c2")).filter(e => e.kind === "question").map(e => e.ticket_id)).toEqual(["c-2"]);
  keep("c2");
  closeWatcher("c2");
  await assignAs("c2", { id: "c-3", worker: "C", body: "x" });
  await claim("C", "c-3");
  const offline = await askMaster("C", "c-3", "q");
  expect(offline.master).toBe("unavailable");
  // A is connected and takes questions, but the question is not A's.
  await broker.settle();
  expect(events("A").some(e => e.kind === "question")).toBe(false);
  const [{ data }] = await sql`SELECT data FROM events WHERE kind='question_asked' AND ticket_id='c-3'`;
  expect(data.master_state).toBe("offline");
  // c3 has no watcher but used /mcp just now: its question waits for an answer.
  await broker.pin("c3", crypto.randomUUID(), "mcp");
  await assignAs("c3", { id: "c3-1", worker: "D", body: "x" });
  await claim("D", "c3-1");
  expect((await askMaster("D", "c3-1", "q")).master).toBe("notified");
  await broker.settle();
  expect(events("A").some(e => e.kind === "question")).toBe(false);
  // c2's session reconnects (its replay sends the open questions on its running tickets).
  await connectAndCollect("c2");
});

test("answer_question by someone other than the owner notes the owner's thread; the owner's own answer notes nobody", async () => {
  const [{ id: byAdmin }] = await sql`SELECT id::int FROM ticket_questions WHERE ticket_id='c-2'`;
  await toolAs("adm", "answer_question", { question_id: byAdmin, body: "src/a.ts" });
  expect(await notes("c-2")).toEqual([{ peer: "c2", sender: "operator" }]);
  // The note names the admin by its label ("Operator" is the dashboard's answer, by "operator").
  expect((await sql`SELECT body FROM messages WHERE kind='note' AND ticket_id='c-2'`)[0].body)
    .toBe(`Root answered B's question ${byAdmin} on c-2: src/a.ts`);
  const [{ id: byOwner }] = await sql`SELECT id::int FROM ticket_questions WHERE ticket_id='c-3'`;
  await toolAs("c2", "answer_question", { question_id: byOwner, body: "ok" });
  expect(await notes("c-3")).toEqual([]);
});

test("message_ticket notes the sender's own thread; worker event carries from and sender_label", async () => {
  await assignAs("c2", { id: "c-4", worker: "E", body: "x" });
  await claim("E", "c-4");
  await toolAs("c2", "message_ticket", { ticket_id: "c-4", body: "use v2" });
  await broker.settle();
  expect(events("E").filter(e => e.kind === "message" && e.ticket_id === "c-4"))
    .toEqual([expect.objectContaining({ from: "coordinator", sender: "c2", sender_label: "Coord Two", body: "use v2" })]);
  expect((await notes("c-4")).map((r: any) => r.peer)).toEqual(["c2"]);
  expect(events("A").some(e => e.ticket_id === "c-4")).toBe(false);
  // The admin's message_ticket: sender the admin (from "operator"), the note in the owner's thread.
  await toolAs("adm", "message_ticket", { ticket_id: "c-4", body: "and v3" });
  await broker.settle();
  expect(events("E").filter(e => e.kind === "message" && e.body === "and v3"))
    .toEqual([expect.objectContaining({ from: "operator", sender: "adm" })]);
  expect(await notes("c-4")).toEqual([{ peer: "c2", sender: "c2" }, { peer: "c2", sender: "adm" }]);
  expect(events("c2").filter(e => e.kind === "message" && e.note && e.ticket_id === "c-4").map(e => e.sender)).toEqual(["adm"]);
});

test("operator chat to a worker notes the owner of its ticket; without a ticket it notes nobody", async () => {
  const before = (await sql`SELECT count(*)::int n FROM messages WHERE kind='note'`)[0].n;
  await broker.operatorMessage("E", "hello there", null);
  expect((await sql`SELECT count(*)::int n FROM messages WHERE kind='note'`)[0].n).toBe(before);
  await broker.operatorMessage("E", "on c-4", "c-4");
  await broker.settle();
  expect((await notes("c-4")).at(-1)).toEqual({ peer: "c2", sender: "operator" });
  expect(events("E").filter(e => e.body === "on c-4")).toEqual([expect.objectContaining({ from: "operator", sender: "operator" })]);
  // Operator chat with a coordinator writes no note.
  await broker.operatorMessage("c2", "hi c2", "c-4");
  expect((await notes("c-4")).filter((r: any) => r.sender === "operator")).toHaveLength(1);
  expect(events("A").some(e => e.ticket_id === "c-4")).toBe(false);
});

test("stop and dependency-cancel notes go to the owner", async () => {
  await broker.stop("E", "c-4");
  expect((await notes("c-4")).at(-1)).toEqual({ peer: "c2", sender: "operator" });
  await toolAs("E", "finish_task", { id: "c-4", status: "failed", result: "stopped" });
  await assignAs("c2", { id: "c-5", worker: "B", body: "x" });
  await assignAs("c2", { id: "c-6", worker: "C", body: "y", depends_on: ["c-5"] });
  await claimAndFinish("B", "c-5", "failed");
  expect(await notes("c-5")).toEqual([{ peer: "c2", sender: "operator" }]);
  expect((await sql`SELECT status FROM tickets WHERE id='c-6'`)[0].status).toBe("cancelled");
  // A dependency deleted out of band: the "missing" note goes to its dependents' owner.
  await assignAs("c2", { id: "c-7", worker: "B", body: "x" });
  await assignAs("c2", { id: "c-8", worker: "C", body: "y", depends_on: ["c-7"] });
  await sql`DELETE FROM ticket_leases WHERE ticket_id='c-7'`;
  await sql`DELETE FROM events WHERE ticket_id='c-7'`;
  await sql`DELETE FROM tickets WHERE id='c-7'`;
  await assignAs("A", { id: "a-2", worker: "D", body: "x" });
  const [missing] = await sql`SELECT peer FROM messages WHERE kind='note' AND body LIKE 'Dependency c-7 missing%'`;
  expect(missing.peer).toBe("c2");
  await broker.settle();
  expect(events("A").some(e => e.kind === "message" && /c-[0-9]/.test(e.body))).toBe(false);
});

test("CI notes go to the owner of wip/<ticket-id>, else the default coordinator", async () => {
  const ciNoteOwnerFor = (branch: string) => ciNoteOwner(sql, branch);
  expect(await ciNoteOwnerFor("wip/c-4")).toBe("c2");
  expect(await ciNoteOwnerFor("wip/c-4-fix")).toBe("c2");
  expect(await ciNoteOwnerFor("wip/c-4-fix-again")).toBe("c2");
  expect(await ciNoteOwnerFor("wip/a-1")).toBe("A");
  expect(await ciNoteOwnerFor("wip/g20-final")).toBeNull();
  expect(await ciNoteOwnerFor("main")).toBeNull();
  const run = (branch: string) => ({ branch, sha: "1".repeat(40), status: "passed", passed: 1, failed: 0, skipped: 0,
    failing: [], wall_seconds: 1, started_at: "2026-12-20T07:00:00Z", finished_at: "2026-12-20T07:00:01Z", note: "" });
  await broker.postCiRun("ci", run("wip/c-4-fix"));
  await broker.postCiRun("ci", run("wip/g20-final"));
  const rows = await sql`SELECT peer, body FROM messages WHERE kind='note' AND body LIKE 'CI passed%' ORDER BY id`;
  expect(rows.map((r: any) => [r.peer, r.body.split(" ")[2]])).toEqual([["c2", "wip/c-4-fix"], ["A", "wip/g20-final"]]);
});

test("A never received a result, question, note or message about another owner's tickets", async () => {
  await broker.settle();
  const theirs = (await sql`SELECT id FROM tickets WHERE owner <> 'A'`).map((r: any) => r.id as string);
  expect(about("A", theirs)).toEqual([]);
  keep("A");
  expect((await connectAndCollect("A")).filter(e => theirs.includes(e.id ?? e.ticket_id))).toEqual([]);
});
