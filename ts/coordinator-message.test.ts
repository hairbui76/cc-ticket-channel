// Goal 19 T2, message_ticket: the coordinator steers a running ticket. The message takes operator
// chat's path to the ticket's worker (pushed to its watcher, sender the coordinator), the coordinator's
// conversation gets a note for the operator, and everything else is refused: a queued, finished or
// unknown ticket, a worker caller, bad bodies. In process (Broker and Dashboard) on a throwaway
// PostgreSQL database.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth, SignInLimiter, provision } from "./auth";
import { Broker, MESSAGE_MAX, type SessionKind, type Watcher, aTools, workerTools } from "./core";
import { Dashboard } from "./dashboard";
import { connect, migrate, type Sql } from "./db";
import { addAdmin, createTestDatabase, dropTestDatabase } from "./testing";

const dir = mkdtempSync(join(tmpdir(), "ticket-coordmsg-"));
const keys = join(dir, "keys");
let dbUrl = "";
let sql: Sql;
let auth: Auth;
let broker: Broker;
let dashboard: Dashboard;
let cookie = "";
const fakeServer = { timeout() {} } as any;
const sessions: Record<string, string> = {};
const sockets: Record<string, FakeSocket> = {};

type FakeSocket = ReturnType<typeof fakeSocket>;
function fakeSocket(actor: string, session: string, client: Watcher["client"]) {
  return {
    data: { actor, session, client, account: null, capabilities: new Set<string>(), sent: new Set<number>(),
      replaying: false, backlog: [] } as Watcher,
    readyState: 1,
    sent: [] as any[],
    send(text: string) { this.sent.push(JSON.parse(text)); return text.length; },
    close() { this.readyState = 3; },
  };
}
const messages = (ws: FakeSocket) => ws.sent.filter(event => event.kind === "message");

async function attach(actor: string, kind: SessionKind, client: Watcher["client"]) {
  const session = crypto.randomUUID();
  sessions[actor] = session;
  await broker.pin(actor, session, kind);
  const ws = fakeSocket(actor, session, client);
  broker.connected.set(actor, ws as any);
  sockets[actor] = ws;
  return ws;
}

const A = { actor: "A" };
let seq = 0;
const nextId = (label: string) => `${label}-${++seq}`;
async function queued(worker: string): Promise<string> {
  const id = nextId("msg");
  await broker.dispatch(A, "assign_task", { id, worker, body: "work", force: true });
  return id;
}
async function running(worker: string): Promise<string> {
  const id = await queued(worker);
  const claimed = await broker.dispatch({ actor: worker }, "claim_task", { id }, sessions[worker]) as any;
  expect(claimed.claimed_now).toBe(true);
  return id;
}
const steer = (args: Record<string, unknown>, actor = "A") =>
  broker.dispatch({ actor }, "message_ticket", args, actor === "A" ? undefined : sessions[actor]) as Promise<any>;

async function refused(call: () => Promise<unknown>): Promise<{ status: number; message: string }> {
  try { await call(); } catch (error: any) { return { status: error.status, message: error.message }; }
  throw new Error("expected a refusal");
}
const rows = (ticket: string) => sql`SELECT peer, sender, kind, body, ticket_id, delivered_at FROM messages WHERE ticket_id=${ticket} ORDER BY id`;

async function api(method: string, path: string) {
  const request = new Request(`http://x${path}`, { method, headers: { cookie, "x-ticket-dashboard": "1" } });
  const response = (await dashboard.handle(request, new URL(request.url), fakeServer))!;
  return { status: response.status, body: await response.json() as any };
}

beforeAll(async () => {
  provision(keys, ["B", "C"], false);
  auth = new Auth(keys);
  dbUrl = await createTestDatabase("coordmsg");
  sql = connect(dbUrl, 10);
  await migrate(sql);
  broker = new Broker(sql, auth);
  dashboard = new Dashboard(broker, new SignInLimiter(), false);
  // The dashboard signs in with an admin token (an admin identity, as serve loads it).
  const token = addAdmin(broker.auth);
  const request = new Request("http://x/api/session", { method: "POST", body: JSON.stringify({ token }),
    headers: { "content-type": "application/json", "x-ticket-dashboard": "1" } });
  const response = (await dashboard.handle(request, new URL(request.url), fakeServer))!;
  cookie = response.headers.get("set-cookie")!.split(";")[0];
  await attach("A", "channel", "claude-channel");
  await attach("B", "claude", "claude-worker");
  await attach("C", "codex", "codex-worker");
});
afterAll(async () => {
  await broker?.settle();
  await sql?.close();
  if (dbUrl) await dropTestDatabase(dbUrl);
  rmSync(dir, { recursive: true, force: true });
});

describe("message_ticket", () => {
  test("is a coordinator operation, in Code Mode too, and never a worker's", () => {
    expect(aTools.has("message_ticket")).toBe(true);
    expect(workerTools.has("message_ticket")).toBe(false);
  });

  test("delivers to the running ticket's worker like operator chat, with the coordinator as sender", async () => {
    const id = await running("B");
    const before = messages(sockets.B).length;
    const result = await steer({ ticket_id: id, body: "Trim: skip the docs; 10 minutes left" });
    expect(result).toMatchObject({ ticket_id: id, worker: "B" });
    const pushed = messages(sockets.B).slice(before);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toMatchObject({ message_id: result.id, peer: "B", sender: "A", ticket_id: id, note: false,
      body: "Trim: skip the docs; 10 minutes left" });
    // Sent, so recorded as delivered (as operator chat is); the coordinator is not sent its own note.
    await broker.settle();
    const [stored] = await sql`SELECT delivered_at FROM messages WHERE id=${result.id}`;
    expect(stored.delivered_at).not.toBeNull();
    expect(messages(sockets.A).filter(m => m.ticket_id === id)).toEqual([]);
    await broker.dispatch({ actor: "B" }, "finish_task", { id, status: "done", result: "ok" }, sessions.B);
  });

  test("records the coordinator as sender, the audit event, and a note the operator sees on the dashboard", async () => {
    const id = await running("C");
    const result = await steer({ ticket_id: id, body: "Time warning: report in 5 minutes" });
    expect(await rows(id)).toEqual([
      expect.objectContaining({ peer: "C", sender: "A", kind: "chat", body: "Time warning: report in 5 minutes", ticket_id: id }),
      expect.objectContaining({ peer: "A", sender: "A", kind: "note", body: `A messaged C on ${id}: Time warning: report in 5 minutes`,
        ticket_id: id, delivered_at: expect.any(Date) }),
    ]);
    const events = await sql`SELECT kind, actor, data FROM events WHERE ticket_id=${id} AND kind IN ('message','note') ORDER BY id`;
    expect(events.map((e: any) => ({ kind: e.kind, actor: e.actor, data: e.data }))).toEqual([
      { kind: "message", actor: "A", data: { message_id: result.id, peer: "C", sender: "A" } },
      { kind: "note", actor: "A", data: { message_id: result.note_id } },
    ]);
    // The operator's dashboard: the message in C's conversation, the note in A's.
    const worker = await api("GET", "/api/messages?peer=C");
    expect(worker.status).toBe(200);
    expect(JSON.stringify(worker.body)).toContain("Time warning: report in 5 minutes");
    const coordinator = await api("GET", "/api/messages?peer=A");
    expect(JSON.stringify(coordinator.body)).toContain(`A messaged C on ${id}`);
    await broker.dispatch({ actor: "C" }, "finish_task", { id, status: "done", result: "ok" }, sessions.C);
  });

  test("a worker that is not connected gets the message on its reconnect replay, once", async () => {
    const id = await running("C");
    broker.connected.delete("C");
    const result = await steer({ ticket_id: id, body: "while you were away" });
    const [stored] = await sql`SELECT delivered_at FROM messages WHERE id=${result.id}`;
    expect(stored.delivered_at).toBeNull();
    const ws = fakeSocket("C", sessions.C, "codex-worker");
    ws.data.replaying = true;
    await broker.opened(ws as any);
    sockets.C = ws;
    expect(messages(ws).map(m => [m.message_id, m.sender, m.body])).toEqual([[result.id, "A", "while you were away"]]);
    await broker.settle();
    const [after] = await sql`SELECT delivered_at FROM messages WHERE id=${result.id}`;
    expect(after.delivered_at).not.toBeNull();
    // The coordinator's own note is never replayed to it.
    broker.connected.delete("A");
    const coordinator = fakeSocket("A", sessions.A, "claude-channel");
    coordinator.data.replaying = true;
    await broker.opened(coordinator as any);
    sockets.A = coordinator;
    expect(messages(coordinator).filter(m => m.ticket_id === id)).toEqual([]);
    await broker.dispatch({ actor: "C" }, "finish_task", { id, status: "done", result: "ok" }, sessions.C);
  });

  test("runs from a Code Mode batch", async () => {
    const id = await running("B");
    const before = messages(sockets.B).length;
    await broker.dispatch(A, "execute", { code: `ticket.call("message_ticket", { ticket_id: ${JSON.stringify(id)}, body: "from code mode" })` });
    expect(messages(sockets.B).slice(before).map(m => [m.sender, m.body])).toEqual([["A", "from code mode"]]);
    await broker.dispatch({ actor: "B" }, "finish_task", { id, status: "done", result: "ok" }, sessions.B);
  });

  test("refuses a queued, finished or unknown ticket, and writes nothing", async () => {
    const waiting = await queued("B");
    expect(await refused(() => steer({ ticket_id: waiting, body: "hi" })))
      .toEqual({ status: 409, message: `ticket ${waiting} is queued; message_ticket needs a running ticket assigned to a worker` });
    const finished = await running("C");
    await broker.dispatch({ actor: "C" }, "finish_task", { id: finished, status: "failed", result: "no" }, sessions.C);
    expect(await refused(() => steer({ ticket_id: finished, body: "hi" }))).toMatchObject({ status: 409 });
    await broker.dispatch(A, "ack_result", { id: finished });
    expect(await refused(() => steer({ ticket_id: finished, body: "hi" }))).toMatchObject({ status: 409 });
    expect(await refused(() => steer({ ticket_id: "no-such-ticket", body: "hi" }))).toMatchObject({ status: 404 });
    expect(await rows(waiting)).toEqual([]);
    expect(await rows(finished)).toEqual([]);
    await broker.dispatch(A, "cancel_task", { id: waiting, reason: "test done" });
  });

  test("refuses a worker caller, even on its own running ticket: 403 directly, not a worker operation in Code Mode", async () => {
    const id = await running("B");
    expect(await refused(() => steer({ ticket_id: id, body: "hi" }, "B"))).toEqual({ status: 403, message: "Coordinator only" });
    expect(await refused(() => broker.dispatch({ actor: "B" }, "execute",
      { code: `ticket.call("message_ticket", { ticket_id: ${JSON.stringify(id)}, body: "hi" })` }, sessions.B)))
      .toEqual({ status: 400, message: "Unknown ticket operation" });
    expect(await rows(id)).toEqual([]);
    await broker.dispatch({ actor: "B" }, "finish_task", { id, status: "done", result: "ok" }, sessions.B);
  });

  test("keeps the body limits and the storable-text check", async () => {
    const id = await running("C");
    for (const body of [undefined, "", "   ", "x".repeat(MESSAGE_MAX + 1), "bad\u0000nul", "lone \ud800 surrogate", 42]) {
      expect(await refused(() => steer({ ticket_id: id, body }))).toMatchObject({ status: 400 });
    }
    for (const ticket_id of [undefined, "", "../x", 7]) {
      expect(await refused(() => steer({ ticket_id, body: "hi" }))).toMatchObject({ status: 400 });
    }
    expect(await rows(id)).toEqual([]);
    await steer({ ticket_id: id, body: "y".repeat(MESSAGE_MAX) });
    expect((await rows(id)).map((r: any) => r.kind)).toEqual(["chat", "note"]);
    await broker.dispatch({ actor: "C" }, "finish_task", { id, status: "done", result: "ok" }, sessions.C);
  });
});
