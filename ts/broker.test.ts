// End-to-end tests for the PostgreSQL broker core, operator chat, session pins and the dashboard
// API. The real broker runs as a subprocess on a throwaway database.
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PasswordLimiter } from "./password-limiter";
import { Dashboard } from "./dashboard";
import { connect, migrations, type Sql } from "./db";
import { MODEL_CONFIG_MAX_BYTES } from "./model-config";
import { createTestDatabase, dropTestDatabase, provisionAdmin, root, startBroker, TEST_ADMIN, TEST_ADMIN_TOKEN, waitFor, TEST_ADMIN_SIGN_IN } from "./testing";

const dir = mkdtempSync(join(tmpdir(), "ticket-core-"));
const keys = join(dir, "keys");
let dbUrl = "";
let base = "";
let broker: Awaited<ReturnType<typeof startBroker>>;
let tokens: Record<string, string> = {};
let cookie = "";
let sql: Sql;
const sessions: Record<string, string> = {};
/** A short usage-refresh wait keeps the silent-client case fast (tests only). */
const BROKER_ENV = { TICKET_USAGE_REFRESH_WAIT_MS: "800", TICKET_TOKENS_EVENT_MS: String(500) };
/** The SSE "tokens" debounce the broker runs with here (TICKET_TOKENS_EVENT_MS). */
const TOKENS_EVENT_MS = 500;

beforeAll(async () => {
  const init = Bun.spawnSync(["bun", "ts/broker.ts", "init", "--keys", keys, "--worker", "B", "--worker", "C", "--worker", "D"], { cwd: root });
  expect(init.exitCode).toBe(0);
  tokens = Object.fromEntries(["A", "B", "C", "D"].map(a => [a, readFileSync(join(keys, a + ".token"), "utf-8").trim()]));
  dbUrl = await createTestDatabase("core");
  // The dashboard signs in with an admin token: serve loads the admin identity at start.
  await provisionAdmin(dbUrl);
  broker = await startBroker(keys, dbUrl, dir, [], BROKER_ENV);
  base = broker.base;
  sql = connect(dbUrl, 2);
  cookie = await signIn();
});
afterAll(async () => {
  await broker?.stop();
  await sql?.close();
  await dropTestDatabase(dbUrl);
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  // Fresh pins for every test; each actor then uses one session id per test.
  for (const actor of ["A", "B", "C", "D"]) {
    await api("POST", `/api/actors/${actor}/reset-session`);
    sessions[actor] = crypto.randomUUID();
  }
});

// ---------- helpers ----------

async function signIn() {
  const r = await fetch(base + "/api/session", { method: "POST",
    headers: { "content-type": "application/json", "x-ticket-dashboard": "1" }, body: JSON.stringify(TEST_ADMIN_SIGN_IN) });
  expect(r.status).toBe(200);
  return r.headers.get("set-cookie")!.split(";")[0];
}

async function api(method: string, path: string, body?: unknown, expected = 200): Promise<any> {
  const headers: Record<string, string> = { cookie };
  if (method !== "GET") headers["x-ticket-dashboard"] = "1";
  if (body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await r.json();
  if (r.status !== expected) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(data)}`);
  return data;
}

async function tool(actor: string, op: string, args: unknown = {}, expected = 200): Promise<any> {
  const r = await fetch(`${base}/v1/tools/${op}`, { method: "POST", body: JSON.stringify(args), headers: {
    authorization: "Bearer " + tokens[actor], "x-ticket-session": sessions[actor], "content-type": "application/json" } });
  const data = await r.json();
  if (r.status !== expected) throw new Error(`${actor} ${op}: ${r.status} ${JSON.stringify(data)}`);
  return data;
}

/**
 * The workers start their sessions: one /v1 call pins each, as a real watcher does when it starts.
 * New assignments go only to workers that are connected or pinned (not "offline").
 */
async function present(...actors: string[]) { for (const actor of actors) await tool(actor, "list_tasks"); }

type Watch = { next: (ms?: number) => Promise<any>; none: (ms?: number) => Promise<void>; close: () => Promise<void>; closed: Promise<number> };
async function watch(actor: string, client = "claude-channel", extra: Record<string, string> = {}): Promise<Watch> {
  const session = sessions[actor];
  const queue: any[] = [];
  const waiters: ((value: any) => void)[] = [];
  const ws = new WebSocket(base.replace("http", "ws") + "/v1/events", { headers: {
    authorization: "Bearer " + tokens[actor], "x-ticket-session": sessions[actor], "x-ticket-client": client, ...extra } } as any);
  ws.onmessage = e => {
    const event = JSON.parse(String(e.data));
    const waiter = waiters.shift();
    if (waiter) waiter(event); else queue.push(event);
  };
  const closed = new Promise<number>(resolve => { ws.onclose = e => resolve(e.code); });
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  return {
    next: (ms = 3000) => queue.length ? Promise.resolve(queue.shift()) : new Promise((resolve, reject) => {
      const waiter = (value: any) => { clearTimeout(timer); resolve(value); };
      // A timed-out waiter leaves the list, so it cannot swallow a later event.
      const timer = setTimeout(() => { waiters.splice(waiters.indexOf(waiter), 1); reject(new Error(`No event for ${actor}`)); }, ms);
      waiters.push(waiter);
    }),
    none: async (ms = 300) => { await Bun.sleep(ms); expect(queue).toEqual([]); },
    close: async () => {
      ws.close();
      await closed;
      await waitFor(async () => !(await api("GET", "/api/sessions")).some(
        (pin: any) => pin.actor === actor && pin.session_id_short === session.slice(0, 8) && pin.online,
      ), `the broker to disconnect ${actor}`);
    },
    closed,
  };
}

const until = <T>(fn: () => Promise<T | undefined | null | false>, ms = 3000) =>
  waitFor(fn, "the broker condition", { timeoutMs: ms, intervalMs: 25 });

const eventsFor = async (ticket: string) => (await api("GET", `/api/tickets/${ticket}`)).events as any[];
const escapedJson = (body: unknown) => JSON.stringify(body).replace(/[\uD800-\uDFFF]/g,
  value => "\\u" + value.charCodeAt(0).toString(16).padStart(4, "0"));

// ---------- tests ----------

describe("ticket transitions", () => {
  test("timestamps, events per transition and unchanged JSON shapes", async () => {
    await present("B", "C", "D");
    const assigned = await tool("A", "assign_task", { id: "tr-1", worker: "B", body: "do it" });
    expect(assigned).toMatchObject({ id: "tr-1", worker: "B", body: "do it", status: "queued", result: null, acknowledged: 0, claimed_at: null });
    expect(typeof assigned.seq).toBe("number");
    expect(Date.parse(assigned.created_at)).toBeGreaterThan(Date.now() - 60_000);
    // Retrying the same assignment is idempotent and writes no second event.
    expect((await tool("A", "assign_task", { id: "tr-1", worker: "B", body: "do it" })).seq).toBe(assigned.seq);
    await tool("A", "assign_task", { id: "tr-1", worker: "C", body: "do it" }, 409);
    await tool("A", "ack_result", { id: "tr-1" }, 409);
    expect(await tool("B", "claim_task", { id: "tr-1" })).toEqual({ claimed_now: true, status: "running", body: "do it", run: null, files_in: 0 });
    expect(await tool("B", "claim_task", { id: "tr-1" })).toEqual({ claimed_now: false, status: "running", run: null });
    const finished = await tool("B", "finish_task", { id: "tr-1", status: "done", result: "ok" });
    expect(finished).toMatchObject({ status: "done", result: "ok", acknowledged: 0 });
    expect(finished.finished_at).toBeString();
    await tool("B", "finish_task", { id: "tr-1", status: "done", result: "ok" });
    await tool("B", "finish_task", { id: "tr-1", status: "failed", result: "x" }, 409);
    const acked = await tool("A", "ack_result", { id: "tr-1" });
    expect(acked.acknowledged).toBe(1);
    expect(acked.acked_at).toBeString();
    expect((await tool("A", "ack_result", { id: "tr-1" })).acknowledged).toBe(1);
    const ticket = await tool("A", "get_task", { id: "tr-1" });
    for (const key of ["created_at", "claimed_at", "finished_at", "acked_at"]) expect(ticket[key]).toBeString();
    const events = await eventsFor("tr-1");
    expect(events.map(e => [e.kind, e.actor])).toEqual([["assigned", "A"], ["claimed", "B"], ["finished", "B"], ["acked", "A"]]);
    expect(events[0].data).toEqual({ worker: "B", body: "do it" });
    expect(events[2].data).toEqual({ status: "done", result: "ok" });
    expect(events[1].data).toEqual({});
  });

  test("list_tasks is newest first by seq; workers see only their own", async () => {
    await present("B", "C", "D");
    for (const id of ["ls-1", "ls-2", "ls-3"]) await tool("A", "assign_task", { id, worker: "C", body: "x" });
    const tasks = (await tool("A", "list_tasks", { limit: 3 })).tasks;
    expect(tasks.map((t: any) => t.id)).toEqual(["ls-3", "ls-2", "ls-1"]);
    expect(tasks[0]).toMatchObject({ worker: "C", status: "queued", acknowledged: 0 });
    expect(tasks[0].body).toBeUndefined();
    const own = (await tool("B", "list_tasks", { limit: 100 })).tasks;
    expect(own.every((t: any) => t.worker === "B")).toBe(true);
    await tool("C", "get_task", { id: "tr-1" }, 404);
    await tool("B", "assign_task", { id: "x", worker: "C", body: "x" }, 403);
  });

  test("concurrent claims: exactly one wins", async () => {
    await present("B", "C", "D");
    await tool("A", "assign_task", { id: "race-1", worker: "B", body: "race" });
    const claims = await Promise.all([1, 2, 3, 4].map(() => tool("B", "claim_task", { id: "race-1" })));
    expect(claims.filter(c => c.claimed_now).length).toBe(1);
    expect((await eventsFor("race-1")).filter(e => e.kind === "claimed").length).toBe(1);
  });

  test("Code Mode runs in one transaction and rolls back on failure", async () => {
    await present("B", "C", "D");
    await tool("A", "execute", { code: 'ticket.call("assign_task", {id:"cm-rb",worker:"B",body:"x"}); throw 1;' }, 400);
    await tool("A", "get_task", { id: "cm-rb" }, 404);
    expect(await eventsFor("cm-rb").catch(() => [])).toEqual([]);
    expect((await sql`SELECT count(*)::int AS n FROM events WHERE ticket_id='cm-rb'`)[0].n).toBe(0);
    await tool("A", "execute", { code: "while (true) {}" }, 400);
    const ok = await tool("A", "execute", { code:
      'const t = ticket.call("assign_task", {id:"cm-ok",worker:"B",body:"x"}); ticket.call("reply", {body:"assigned " + t.id})' });
    expect(ok.results.map((r: any) => r.operation)).toEqual(["assign_task", "reply"]);
    expect(ok.results[1].result.id).toBeNumber();
    const worker = await tool("B", "execute", { code:
      'const c = ticket.call("claim_task",{id:"cm-ok"}); if (c.claimed_now) ticket.call("finish_task",{id:"cm-ok",status:"done",result:c.body})' });
    expect(worker.results[1].result.status).toBe("done");
    await tool("B", "execute", { code: 'ticket.call("assign_task", {})' }, 400);
  });
});

describe("session pins", () => {
  test("/v1 needs X-Ticket-Session; another session gets 409 and a session_rejected event", async () => {
    const noHeader = await fetch(base + "/v1/tools/list_tasks", { method: "POST", body: "{}",
      headers: { authorization: "Bearer " + tokens.B } });
    expect(noHeader.status).toBe(400);
    const noAuth = await fetch(base + "/v1/tools/list_tasks", { method: "POST", body: "{}" });
    expect(noAuth.status).toBe(401);
    await tool("B", "list_tasks");
    const first = sessions.B;
    sessions.B = crypto.randomUUID();
    const rejected = await tool("B", "list_tasks", {}, 409);
    expect(rejected.error).toBe("B is pinned to another session; reset it from the dashboard");
    const socket = await fetch(base + "/v1/events", { headers: { authorization: "Bearer " + tokens.B, "x-ticket-session": sessions.B } });
    expect(socket.status).toBe(409);
    const events = (await api("GET", "/api/events?kind=session_rejected&actor=B&limit=2")).events;
    expect(events[0].data).toEqual({ session_id_short: sessions.B.slice(0, 8), kind: "channel" });
    const pins = await api("GET", "/api/sessions");
    expect(pins.find((p: any) => p.actor === "B")).toMatchObject({ session_id_short: first.slice(0, 8), kind: "channel", online: false });
    sessions.B = first;
    await tool("B", "list_tasks");
  });

  test("release requires the owning session, fails running work and lets a fresh session pin", async () => {
    const old = sessions.D;
    // A deliberate clean stop (SIGTERM or an operator stop): the worker sends reason "stop".
    const release = (actor: string, session: string, token = tokens[actor], body: string = JSON.stringify({ reason: "stop" })) =>
      fetch(base + "/v1/session/release", {
        method: "POST", headers: { authorization: "Bearer " + token, "x-ticket-session": session, "content-type": "application/json" }, body,
      });
    expect((await release("D", old, "invalid")).status).toBe(401);
    expect((await fetch(base + "/v1/session/release", { method: "POST", headers: { authorization: "Bearer " + tokens.D } })).status).toBe(400);
    expect((await release("D", old)).status).toBe(409);
    expect((await api("GET", "/api/sessions")).find((pin: any) => pin.actor === "D")).toBeUndefined();
    for (const body of ['{"reason":"later"}', "[]", "not json"]) expect((await release("D", old, tokens.D, body)).status).toBe(400);

    await present("C");
    const claude = await watch("D", "claude-worker", { "x-ticket-account": "claude-test-account" });
    await tool("A", "assign_task", { id: "release-running", worker: "D", body: "running" });
    await tool("A", "assign_task", { id: "release-queued", worker: "D", body: "queued" });
    await tool("A", "assign_task", { id: "release-other", worker: "C", body: "other actor" });
    await tool("D", "claim_task", { id: "release-running" });
    await tool("C", "claim_task", { id: "release-other" });
    expect((await release("D", crypto.randomUUID())).status).toBe(409);
    expect((await release("C", old)).status).toBe(409);
    expect((await api("GET", "/api/sessions")).find((pin: any) => pin.actor === "D"))
      .toMatchObject({ session_id_short: old.slice(0, 8), kind: "claude" });
    expect((await tool("A", "get_task", { id: "release-running" })).status).toBe("running");

    const listed = async () => (await tool("A", "list_workers")).workers.find((w: any) => w.id === "D");
    expect(await listed()).toMatchObject({ online: true, state: "online", stopped_at: null });
    const stream = await sse();
    const released = await release("D", old);
    expect(released.status).toBe(200);
    expect(await released.json()).toEqual({ released: true });
    expect(await claude.closed).toBe(4000);
    // Stopped (session released): list_workers, the overview and the SSE presence push say so.
    const [{ released_at }] = await sql`SELECT released_at FROM released_sessions WHERE actor='D' AND session_id=${old}`;
    expect(await listed()).toMatchObject({ online: false, state: "stopped", stopped_at: released_at.toISOString() });
    expect((await api("GET", "/api/overview")).workers.find((w: any) => w.id === "D"))
      .toMatchObject({ online: false, state: "stopped", stopped_at: released_at.toISOString() });
    expect((await stream.read(e => e.event === "presence" && e.data.id === "D" && !e.data.online)).data)
      .toMatchObject({ state: "stopped", stopped_at: released_at.toISOString() });
    stream.close();
    expect((await api("GET", "/api/sessions")).find((pin: any) => pin.actor === "D")).toBeUndefined();
    expect(await tool("A", "get_task", { id: "release-running" })).toMatchObject({
      status: "failed", result: "worker stopped (session released)", finished_at: expect.any(String), acknowledged: 0,
    });
    expect((await eventsFor("release-running")).at(-1)).toMatchObject({ kind: "finished", actor: "D",
      data: { status: "failed", result: "worker stopped (session released)" } });
    expect((await tool("A", "get_task", { id: "release-queued" })).status).toBe("queued");
    expect((await tool("A", "get_task", { id: "release-other" })).status).toBe("running");
    const second = await release("D", old);
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: "session ended" });
    const audits = (await api("GET", "/api/events?kind=session_released&actor=D")).events;
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actor: "D", ticket_id: null,
      data: { actor: "D", session_id_short: old.slice(0, 8), failed_tickets: ["release-running"], reason: "stop" } });
    for (const path of ["/v1/events", "/v1/tools/list_tasks", "/v1/usage", "/v1/tokens", "/v1/model-config"]) {
      const stale = await fetch(base + path, {
        ...(path === "/v1/events" ? {} : { method: "POST", body: "{}" }),
        headers: { authorization: "Bearer " + tokens.D, "x-ticket-session": old },
      });
      expect(stale.status).toBe(409);
      expect(await stale.json()).toEqual({ error: "session ended" });
    }

    sessions.D = crypto.randomUUID();
    const fresh = await watch("D", "claude-worker");
    expect(await nextWhere(fresh, event => event.id === "release-queued"))
      .toMatchObject({ kind: "assigned", worker: "D" });
    expect(await listed()).toMatchObject({ online: true, state: "online", stopped_at: null });
    expect((await release("D", old)).status).toBe(409);
    expect((await api("GET", "/api/sessions")).find((pin: any) => pin.actor === "D"))
      .toMatchObject({ session_id_short: sessions.D.slice(0, 8), kind: "claude" });
    await tool("D", "claim_task", { id: "release-queued" });
    await tool("D", "finish_task", { id: "release-queued", status: "done", result: "ok" });
    await tool("C", "finish_task", { id: "release-other", status: "done", result: "ok" });
    for (const id of ["release-running", "release-queued", "release-other"]) await tool("A", "ack_result", { id });
    await fresh.close();
  });

  test("the pin survives disconnects; reset closes the socket and the next session pins", async () => {
    const w = await watch("D", "codex-worker");
    expect((await api("GET", "/api/sessions")).find((p: any) => p.actor === "D")).toMatchObject({ kind: "codex", online: true });
    await w.close();
    const again = await watch("D", "codex-worker");
    const reset = await api("POST", "/api/actors/D/reset-session");
    expect(reset).toEqual({ ok: true, actor: "D", failed_tickets: [] });
    expect(await again.closed).toBe(4000);
    expect((await api("GET", "/api/sessions")).find((p: any) => p.actor === "D")).toBeUndefined();
    const event = (await api("GET", "/api/events?kind=session_reset&limit=1")).events[0];
    expect(event).toMatchObject({ actor: "operator", data: { actor: "D", session_id_short: sessions.D.slice(0, 8) } });
    sessions.D = crypto.randomUUID();
    await tool("D", "list_tasks");
    await api("POST", "/api/actors/nobody/reset-session", undefined, 404);
  });
});

describe("operator chat", () => {
  test("reply stores a message, writes an event and validates input", async () => {
    await present("B", "C", "D");
    await tool("A", "assign_task", { id: "rp-1", worker: "C", body: "x" });
    const r = await tool("C", "reply", { body: "On it", ticket_id: "rp-1" });
    expect(Object.keys(r).sort()).toEqual(["at", "id"]);
    const thread = (await api("GET", "/api/messages?peer=C")).messages;
    expect(thread.at(-1)).toMatchObject({ id: r.id, peer: "C", sender: "C", kind: "chat", body: "On it", ticket_id: "rp-1" });
    expect(thread.at(-1).delivered_at).toBeString();
    const event = (await eventsFor("rp-1")).find(e => e.kind === "message");
    expect(event).toMatchObject({ actor: "C", data: { message_id: r.id, peer: "C", sender: "C" } });
    await tool("C", "reply", { body: "  " }, 400);
    await tool("C", "reply", { body: "x".repeat(12001) }, 400);
    await tool("C", "reply", { body: "x", ticket_id: "missing-ticket" }, 404);
    expect((await tool("A", "reply", { body: "Coordinator here" })).id).toBeNumber();
  });

  test("operator messages: live push, note to A, pending replay after ticket replays", async () => {
    await present("B", "C", "D");
    await tool("A", "assign_task", { id: "msg-1", worker: "C", body: "work" });
    // C offline: the message stays pending; A online receives the note at once.
    const a = await watch("A");
    const sent = await api("POST", "/api/messages", { peer: "C", body: "Please hurry", ticket_id: "msg-1" });
    expect(sent.message).toMatchObject({ peer: "C", sender: "operator", kind: "chat", body: "Please hurry", delivered_at: null });
    expect(sent.note).toMatchObject({ peer: "A", sender: "operator", kind: "note", body: "Operator messaged C on msg-1: Please hurry" });
    let note = await a.next();
    while (note.kind !== "message") note = await a.next();
    expect(note).toEqual({ kind: "message", message_id: sent.note.id, peer: "A", sender: "operator", from: "operator",
      sender_label: "operator", body: "Operator messaged C on msg-1: Please hurry", ticket_id: "msg-1", note: true, at: sent.note.at });
    await until(async () => (await api("GET", "/api/messages?peer=A&limit=1")).messages[0].delivered_at);
    // C connects: ticket replays first, then the pending message.
    const c = await watch("C");
    const first = await c.next();
    expect(first.kind).toBe("assigned");
    const replayed: any[] = [];
    while (true) {
      const next = await c.next();
      if (next.kind === "message") { replayed.push(next); if (next.message_id === sent.message.id) break; }
    }
    expect(replayed.at(-1)).toMatchObject({ sender: "operator", peer: "C", body: "Please hurry", note: false, ticket_id: "msg-1" });
    await until(async () => (await api("GET", "/api/tickets/msg-1")).messages.find((m: any) => m.id === sent.message.id).delivered_at);
    // Live delivery while connected, without a ticket; to A itself no note is added.
    const live = await api("POST", "/api/messages", { peer: "C", body: "Live one" });
    expect(live.message.delivered_at).toBeString();
    expect(await c.next()).toMatchObject({ kind: "message", message_id: live.message.id, ticket_id: null, note: false });
    expect((await api("POST", "/api/messages", { peer: "A", body: "Hi A" })).note).toBeNull();
    // Nothing is replayed twice.
    await c.close();
    const c2 = await watch("C");
    const kinds: string[] = [];
    try { while (true) kinds.push((await c2.next(400)).kind); } catch { /* drained */ }
    expect(kinds.includes("message")).toBe(false);
    await c2.close();
    await a.close();
    await api("POST", "/api/messages", { peer: "C", body: "" }, 400);
    await api("POST", "/api/messages", { peer: "nobody", body: "x" }, 404);
    await api("POST", "/api/messages", { peer: "C", body: "x", ticket_id: "nope-1" }, 404);
  });

  test("stop: a stop event for codex-worker, a message for any other client, 409 unless running", async () => {
    await present("B", "C", "D");
    await tool("A", "assign_task", { id: "stop-1", worker: "D", body: "x" });
    await api("POST", "/api/workers/D/stop", { ticket_id: "stop-1" }, 409);
    await tool("D", "claim_task", { id: "stop-1" });
    await api("POST", "/api/workers/C/stop", { ticket_id: "stop-1" }, 409);
    const codex = await watch("D", "codex-worker");
    expect((await codex.next()).kind).toBe("recover");
    expect(await api("POST", "/api/workers/D/stop", { ticket_id: "stop-1" })).toEqual({ ok: true, delivered: "stop" });
    expect(await codex.next()).toEqual({ kind: "stop", ticket_id: "stop-1", message_id: null });
    await codex.close();
    // A new session for D (a Claude watcher): the reset fails stop-1, so the next stop uses stop-2.
    sessions.D = crypto.randomUUID();
    expect((await api("POST", "/api/actors/D/reset-session")).failed_tickets).toEqual(["stop-1"]);
    await present("D");
    await tool("A", "assign_task", { id: "stop-2", worker: "D", body: "x" });
    await tool("D", "claim_task", { id: "stop-2" });
    const channel = await watch("D", "claude-channel");
    expect(await channel.next()).toMatchObject({ kind: "recover", id: "stop-2" });
    expect(await api("POST", "/api/workers/D/stop", { ticket_id: "stop-2" })).toEqual({ ok: true, delivered: "message" });
    expect(await channel.next()).toMatchObject({ kind: "message", sender: "operator", body: "Operator asks you to stop work on stop-2", ticket_id: "stop-2" });
    await channel.close();
    for (const id of ["stop-1", "stop-2"]) {
      const kinds = (await eventsFor(id)).map(e => e.kind);
      expect(kinds.filter(k => k === "stop").length).toBe(1);
      expect(kinds.filter(k => k === "note").length).toBe(1);
    }
    const notes = (await api("GET", "/api/tickets/stop-1")).messages.filter((m: any) => m.kind === "note");
    expect(notes[0].body).toBe("Operator asked D to stop work on stop-1");
  });

  test("reset-session fails the actor's running tickets, pushes results to A and keeps queued ones", async () => {
    await present("B", "C", "D");
    await tool("A", "assign_task", { id: "rs-run", worker: "C", body: "running" });
    await tool("A", "assign_task", { id: "rs-queued", worker: "C", body: "queued" });
    await tool("A", "assign_task", { id: "rs-other", worker: "B", body: "other worker" });
    await tool("C", "claim_task", { id: "rs-run" });
    await tool("B", "claim_task", { id: "rs-other" });
    const a = await watch("A");
    // Drain A's replay of earlier unacknowledged results.
    try { while (true) await a.next(300); } catch { /* drained */ }
    const reset = await api("POST", "/api/actors/C/reset-session");
    expect(reset).toEqual({ ok: true, actor: "C", failed_tickets: ["rs-run"] });
    expect(await a.next()).toEqual({ id: "rs-run", worker: "C", status: "failed", kind: "result" });
    await a.none();
    const run = await tool("A", "get_task", { id: "rs-run" });
    expect(run).toMatchObject({ status: "failed", acknowledged: 0,
      result: "Session reset by operator: the session that claimed this ticket was replaced. Inspect the workspace before retrying." });
    expect(run.finished_at).toBeString();
    expect((await eventsFor("rs-run")).map(e => `${e.kind}:${e.actor}`)).toEqual(["assigned:A", "claimed:C", "finished:operator"]);
    expect((await eventsFor("rs-run")).at(-1).data).toEqual({ status: "failed", result: run.result });
    expect((await tool("A", "get_task", { id: "rs-queued" })).status).toBe("queued");
    expect((await tool("A", "get_task", { id: "rs-other" })).status).toBe("running");
    const event = (await api("GET", "/api/events?kind=session_reset&limit=1")).events[0];
    expect(event.data).toMatchObject({ actor: "C", failed_tickets: ["rs-run"] });
    // The next session for C gets the queued ticket and can no longer finish the failed one.
    sessions.C = crypto.randomUUID();
    const c = await watch("C");
    const replayed: any[] = [];
    try { while (true) replayed.push(await c.next(400)); } catch { /* drained */ }
    expect(replayed.find(e => e.id === "rs-queued")).toMatchObject({ kind: "assigned", worker: "C" });
    expect(replayed.some(e => e.id === "rs-run")).toBe(false);
    await tool("C", "finish_task", { id: "rs-run", status: "done", result: "late" }, 409);
    await c.close();
    await a.close();
  });

  test("presence: events on connect and disconnect, client recorded", async () => {
    const w = await watch("C", "something-else");
    const online = await until(async () => (await api("GET", "/api/events?kind=presence&actor=C&limit=1")).events[0]?.data.online === true
      && (await api("GET", "/api/events?kind=presence&actor=C&limit=1")).events[0]);
    expect(online.data).toEqual({ worker: "C", online: true, client: "unknown" });
    const overview = await api("GET", "/api/overview");
    expect(overview.workers.find((w: any) => w.id === "C")).toMatchObject({ online: true, client: "unknown" });
    await w.close();
    const offline = await until(async () => {
      const [e] = (await api("GET", "/api/events?kind=presence&actor=C&limit=1")).events;
      return e?.data.online === false && e;
    });
    expect(offline.data).toEqual({ worker: "C", online: false, client: "unknown" });
  });
});

describe("accounts", () => {
  /** The account as /api/sessions, the overview Worker (and its session) and conversations show it. */
  const accounts = async (actor: string) => {
    const pin = (await api("GET", "/api/sessions")).find((s: any) => s.actor === actor);
    const worker = (await api("GET", "/api/overview")).workers.find((w: any) => w.id === actor);
    const conversation = (await api("GET", "/api/conversations")).find((c: any) => c.peer === actor);
    return [pin ? pin.account : null, worker.account, worker.session ? worker.session.account : null, conversation.account];
  };
  const settles = async (actor: string, value: string | null) => {
    await until(async () => (await accounts(actor)).every(v => v === value)).catch(async () => {
      throw new Error(`account of ${actor} did not become ${value}: ${JSON.stringify(await accounts(actor))}`);
    });
  };

  test("X-Ticket-Account is kept in presence and on the pin, refreshed on each connect; invalid values are ignored", async () => {
    await settles("C", null);
    let w = await watch("C", "claude-channel", { "x-ticket-account": "  ops@example.com " });
    await settles("C", "ops@example.com");
    // Tool calls carry no account and leave it alone; so does a disconnect.
    await tool("C", "list_tasks");
    await w.close();
    expect(await accounts("C")).toEqual(Array(4).fill("ops@example.com"));
    const row = await sql`SELECT account FROM actor_sessions WHERE actor='C'`;
    expect(row[0].account).toBe("ops@example.com");
    // The next connect of the pinned session replaces it, also with nothing. Non-ASCII arrives
    // as UTF-8 bytes on the wire (this client only takes Latin-1 strings, so pass them as such).
    const utf8 = Buffer.from("Đặng Thu <thu@example.com>", "utf8").toString("latin1");
    w = await watch("C", "claude-channel", { "x-ticket-account": utf8 });
    await settles("C", "Đặng Thu <thu@example.com>");
    await w.close();
    for (const invalid of ["x".repeat(201), "tab\there", "soft\u00adhyphen", " "]) {
      w = await watch("C", "claude-channel", { "x-ticket-account": invalid });
      await settles("C", null);
      await w.close();
      w = await watch("C", "claude-channel", { "x-ticket-account": "reset@example.com" });
      await settles("C", "reset@example.com");
      await w.close();
    }
    w = await watch("C", "claude-channel", { "x-ticket-account": "y".repeat(200) });
    await settles("C", "y".repeat(200));
    await w.close();
    w = await watch("C");
    await settles("C", null);
    await w.close();
    // A reset removes the pin and with it the stored account.
    await api("POST", "/api/actors/C/reset-session");
    expect(await accounts("C")).toEqual([null, null, null, null]);
  });
});

describe("usage reports", () => {
  const report = (extra: Record<string, unknown> = {}) => ({
    source: "codex-app-server", plan: "pro", observed_at: new Date().toISOString(),
    windows: [{ id: "primary", label: "5 hours", used_percent: 42, resets_at: "2026-12-04T14:20:00+07:00", window_minutes: 300 },
      { id: "secondary", label: "7 days", used_percent: 71.5, resets_at: null, window_minutes: 10080 }],
    spend: null, tokens: { input: 1200, output: 300, total: 1500, period: "session" }, ...extra });
  const post = async (actor: string, body: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(base + "/v1/usage", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers: {
      authorization: "Bearer " + tokens[actor], "x-ticket-session": sessions[actor], "content-type": "application/json", ...headers } });
    return { status: r.status, data: await r.json() as any };
  };
  const samples = async (actor: string) => (await sql`SELECT * FROM usage_samples WHERE actor=${actor} ORDER BY id`) as any[];

  test("POST /v1/usage: /v1 auth, session header and pin rules; not a tool", async () => {
    expect((await post("B", report())).data).toEqual({ ok: true });
    const missing = await fetch(base + "/v1/usage", { method: "POST", body: JSON.stringify(report()),
      headers: { authorization: "Bearer " + tokens.B, "content-type": "application/json" } });
    expect(missing.status).toBe(400);
    expect((await post("B", report(), { "x-ticket-session": crypto.randomUUID() })).status).toBe(409);
    expect((await post("B", report(), { authorization: "Bearer nope" })).status).toBe(401);
    expect((await fetch(base + "/v1/usage", { headers: { authorization: "Bearer " + tokens.B, "x-ticket-session": sessions.B } })).status).toBe(404);
    expect((await fetch(base + "/v1/tools/usage", { method: "POST", body: "{}", headers: {
      authorization: "Bearer " + tokens.B, "x-ticket-session": sessions.B, "content-type": "application/json" } })).status).toBe(404);
    // Not reachable from Code Mode either.
    await expect(tool("B", "execute", { code: 'ticket.call("usage", {})' }, 200)).rejects.toThrow();
  });

  test("validation: invalid values are 400, unknown fields are dropped, over 8 KiB is 413", async () => {
    const window = { id: "w", label: "5 hours", used_percent: 1, resets_at: null, window_minutes: null };
    const invalid: Record<string, unknown>[] = [
      { source: "other" }, { observed_at: "yesterday" }, { observed_at: new Date(Date.now() + 3600_000).toISOString() },
      { plan: 7 }, { plan: "x".repeat(65) }, { windows: "none" }, { windows: Array(5).fill(0).map((_, i) => ({ ...window, id: `w${i}` })) },
      { windows: [window, window] }, { windows: [{ ...window, id: "x".repeat(33) }] }, { windows: [{ ...window, label: "y".repeat(41) }] },
      { windows: [{ ...window, used_percent: 100.5 }] }, { windows: [{ ...window, used_percent: -1 }] }, { windows: [{ ...window, used_percent: "5" }] },
      { windows: [{ ...window, resets_at: "soon" }] }, { windows: [{ ...window, window_minutes: 2.5 }] }, { windows: [{ ...window, window_minutes: 0 }] },
      { windows: [{ ...window, label: "a\nb" }] }, { spend: { used_usd: -1 } }, { spend: { limit_usd: 0 } }, { spend: { period: "week" } },
      { spend: [] }, { tokens: { input: -5 } }, { tokens: { total: 1.5 } }, { tokens: { period: "year" } },
    ];
    for (const change of invalid) {
      const r = await post("B", report(change));
      expect({ change, status: r.status }).toEqual({ change, status: 400 });
      expect(r.data.error).toStartWith("Invalid");
    }
    expect((await post("B", "{not json")).status).toBe(400);
    expect((await post("B", [1])).status).toBe(400);
    expect((await post("B", report({ plan: "p".repeat(64), padding: "z".repeat(9000) }))).status).toBe(413);
    // Missing nullable parts are null; unknown fields are not stored.
    const at = new Date().toISOString();
    expect((await post("B", { source: "claude-statusline", observed_at: at, windows: [{ ...window, extra: 1 }], rogue: true })).status).toBe(200);
    const [stored] = await sql`SELECT data FROM actor_usage WHERE actor='B'`;
    expect(stored.data).toEqual({ source: "claude-statusline", plan: null, windows: [window], spend: null, tokens: null, blocked: null });
  });

  test("Claude probe windows: seven_day_fable and unified_<claim> are accepted and stored as sent", async () => {
    const claim = "1d_" + "m".repeat(21);
    const windows = [
      { id: "five_hour", label: "5 hours", used_percent: 42, resets_at: null, window_minutes: 300 },
      { id: "seven_day", label: "7 days", used_percent: 16, resets_at: null, window_minutes: 10080 },
      { id: "seven_day_fable", label: "7 days · Fable", used_percent: 1.01, resets_at: "2026-12-07T23:00:00.000Z", window_minutes: 10080 },
      { id: `unified_${claim}`, label: "l".repeat(40), used_percent: 100, resets_at: null, window_minutes: 1440 },
    ];
    expect(windows[3].id).toHaveLength(32);
    const body = { source: "claude-statusline", plan: null, observed_at: new Date().toISOString(), windows, spend: null, tokens: null };
    expect((await post("C", body)).data).toEqual({ ok: true });
    const [stored] = await sql`SELECT data FROM actor_usage WHERE actor='C'`;
    expect(stored.data.windows).toEqual(windows);
    expect((await api("GET", "/api/sessions")).find((x: any) => x.actor === "C").usage.windows).toEqual(windows);
    // The limits still hold for these ids: a fifth window, a 33-character id or a 41-character label is refused.
    const extra = { id: "unified_more", label: "more", used_percent: 1, resets_at: null, window_minutes: null };
    expect((await post("C", { ...body, windows: [...windows, extra] })).status).toBe(400);
    expect((await post("C", { ...body, windows: [{ ...windows[3], id: windows[3].id + "x" }] })).status).toBe(400);
    expect((await post("C", { ...body, windows: [{ ...windows[2], label: "7 days · Fable" + "!".repeat(27) }] })).status).toBe(400);
    // Later tests expect C without usage.
    await sql`DELETE FROM actor_usage WHERE actor='C'`;
    await sql`DELETE FROM usage_samples WHERE actor='C'`;
  });

  test("latest per actor on Worker, sessions and SSE; samples on change or every 5 minutes", async () => {
    await sql`DELETE FROM usage_samples WHERE actor='D'`;
    const w = await watch("D", "codex-worker", { "x-ticket-account": "team@example.com" });
    const controller = new AbortController();
    const stream = await fetch(base + "/api/stream", { headers: { cookie }, signal: controller.signal });
    const reader = stream.body!.getReader();
    let text = "";
    const t0 = Date.now() - 60 * 60_000;
    const at = (minutes: number) => new Date(t0 + minutes * 60_000).toISOString();
    expect((await post("D", report({ observed_at: at(0) }))).status).toBe(200);
    while (!/event: usage\ndata: .*"actor":"D"/.test(text)) text += new TextDecoder().decode((await reader.read()).value);
    const pushed = JSON.parse(text.match(/event: usage\ndata: (.*)\n/)![1]);
    expect(pushed).toMatchObject({ actor: "D", account: "team@example.com", usage: { source: "codex-app-server", observed_at: at(0) } });
    controller.abort();
    const worker = (await api("GET", "/api/overview")).workers.find((x: any) => x.id === "D");
    expect(worker.usage).toMatchObject({ plan: "pro", observed_at: at(0), received_at: expect.any(String) });
    expect(worker.usage.windows[0]).toEqual({ id: "primary", label: "5 hours", used_percent: 42, resets_at: "2026-12-04T07:20:00.000Z", window_minutes: 300 });
    expect((await api("GET", "/api/sessions")).find((x: any) => x.actor === "D").usage).toEqual(worker.usage);
    // Same data within 5 minutes: latest moves, no sample. Changed data: a sample. 5 minutes later: a sample.
    await post("D", report({ observed_at: at(2) }));
    expect((await samples("D")).length).toBe(1);
    expect((await api("GET", "/api/sessions")).find((x: any) => x.actor === "D").usage.observed_at).toBe(at(2));
    await post("D", report({ observed_at: at(3), plan: "plus" }));
    expect((await samples("D")).length).toBe(2);
    await post("D", report({ observed_at: at(7), plan: "plus" }));
    expect((await samples("D")).length).toBe(2);
    await post("D", report({ observed_at: at(8), plan: "plus" }));
    expect((await samples("D")).map(s => [s.account, s.data.plan])).toEqual([["team@example.com", "pro"], ["team@example.com", "plus"], ["team@example.com", "plus"]]);
    // An older report than the stored one is ignored.
    await post("D", report({ observed_at: at(1), plan: "old" }));
    expect((await api("GET", "/api/sessions")).find((x: any) => x.actor === "D").usage).toMatchObject({ plan: "plus", observed_at: at(8) });
    expect((await samples("D")).length).toBe(3);
    await w.close();
  });

  test("GET /api/accounts: one row per account with its actors and freshest usage; GET /api/usage/history", async () => {
    const c = await watch("C", "claude-channel", { "x-ticket-account": "shared@example.com" });
    const d = await watch("D", "codex-worker", { "x-ticket-account": "shared@example.com" });
    await until(async () => (await api("GET", "/api/sessions")).filter((s: any) => s.account === "shared@example.com").length === 2);
    await sql`DELETE FROM usage_samples WHERE account='shared@example.com'`;
    const now = Date.now();
    await post("C", report({ source: "claude-statusline", observed_at: new Date(now - 120_000).toISOString() }));
    await post("D", report({ observed_at: new Date(now - 60_000).toISOString(), plan: "team" }));
    const accounts = await api("GET", "/api/accounts");
    const shared = accounts.filter((a: any) => a.account === "shared@example.com");
    expect(shared).toHaveLength(1);
    expect(shared[0]).toMatchObject({ actors: ["C", "D"], observed_at: new Date(now - 60_000).toISOString(), usage: { plan: "team" } });
    for (const row of accounts) {
      expect(Object.keys(row).sort()).toEqual(["account", "actors", "available", "kind", "observed_at", "reason", "since",
        "until", "usage", "warnings"]);
    }
    // B reported without an account: its own row, after the named accounts.
    const b = accounts.find((a: any) => a.actors.includes("B"));
    expect(b.account).toBeNull();
    expect(accounts.at(-1).account).toBeNull();
    const history = await api("GET", "/api/usage/history?account=shared%40example.com");
    expect(history.samples.map((s: any) => s.actor)).toEqual(["C", "D"]);
    expect(Object.keys(history.samples[0]).sort()).toEqual(["account", "actor", "data", "id", "observed_at"]);
    expect(history.next_since).toBeNull();
    const page = await api("GET", "/api/usage/history?account=shared%40example.com&limit=1");
    expect(page.samples.map((s: any) => s.actor)).toEqual(["C"]);
    expect(page.next_since).toBe(page.samples[0].observed_at);
    const later = await api("GET", `/api/usage/history?account=shared%40example.com&since=${encodeURIComponent(new Date(now - 90_000).toISOString())}`);
    expect(later.samples.map((s: any) => s.actor)).toEqual(["D"]);
    await api("GET", "/api/usage/history?since=nope", undefined, 400);
    await api("GET", "/api/usage/history?limit=5001", undefined, 400);
    await c.close();
    await d.close();
  });
});

describe("dashboard API", () => {
  test("sign-in accepts only an admin's ID and password; cookie, CSRF, me and sign-out", async () => {
    for (const body of [{ id: "B", password: "worker password" }, { id: "A", password: "coordinator password" }]) {
      const refused = await fetch(base + "/api/session", { method: "POST",
        headers: { "content-type": "application/json", "x-ticket-dashboard": "1" }, body: JSON.stringify(body) });
      expect(refused.status).toBe(401);
      expect(await refused.json()).toEqual({ error: "ID or password not accepted" });
    }
    // Tokens no longer sign in, the admin's included.
    for (const token of [tokens.A, TEST_ADMIN_TOKEN]) {
      const refused = await fetch(base + "/api/session", { method: "POST",
        headers: { "content-type": "application/json", "x-ticket-dashboard": "1" }, body: JSON.stringify({ token }) });
      expect([refused.status, await refused.json()]).toEqual([400, { error: "Sign in with your ID and password" }]);
    }
    const noCsrf = await fetch(base + "/api/session", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(TEST_ADMIN_SIGN_IN) });
    expect(noCsrf.status).toBe(403);
    const ok = await fetch(base + "/api/session", { method: "POST",
      headers: { "content-type": "application/json", "x-ticket-dashboard": "1" }, body: JSON.stringify(TEST_ADMIN_SIGN_IN) });
    expect(await ok.json()).toEqual({ actor: "A", label: "A", admin: TEST_ADMIN });
    const setCookie = ok.headers.get("set-cookie")!;
    expect(setCookie).toMatch(/^tc_session=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=\//);
    expect(setCookie).not.toContain("Secure");
    const own = setCookie.split(";")[0];
    expect(await (await fetch(base + "/api/me", { headers: { cookie: own } })).json()).toEqual({ actor: "A", label: "A", admin: TEST_ADMIN });
    expect((await fetch(base + "/api/me")).status).toBe(401);
    expect((await fetch(base + "/api/me", { headers: { cookie: "tc_session=" + "x".repeat(43) } })).status).toBe(401);
    // Non-GET calls need the CSRF header even with a valid cookie.
    const csrf = await fetch(base + "/api/messages", { method: "POST", headers: { cookie: own, "content-type": "application/json" },
      body: JSON.stringify({ peer: "A", body: "x" }) });
    expect(csrf.status).toBe(403);
    expect((await csrf.json()).error).toBeString();
    // The digest, not the cookie value, is stored (checked while the session still exists).
    const value = own.split("=")[1];
    const sessionDigest = createHash("sha256").update(value).digest("hex");
    expect((await sql`SELECT count(*)::int AS n FROM dashboard_sessions WHERE session_digest=${sessionDigest}`)[0].n).toBe(1);
    expect((await sql`SELECT count(*)::int AS n FROM dashboard_sessions WHERE session_digest=${value}`)[0].n).toBe(0);
    const out = await fetch(base + "/api/session", { method: "DELETE", headers: { cookie: own, "x-ticket-dashboard": "1" } });
    expect(out.status).toBe(200);
    expect((await fetch(base + "/api/me", { headers: { cookie: own } })).status).toBe(401);
    expect((await sql`SELECT count(*)::int AS n FROM dashboard_sessions WHERE session_digest=${sessionDigest}`)[0].n).toBe(0);
  });

  test("signing out closes that session's SSE stream", async () => {
    const own = await signIn();
    const response = await fetch(base + "/api/stream", { headers: { cookie: own } });
    const reader = response.body!.getReader();
    await reader.read();
    const out = await fetch(base + "/api/session", { method: "DELETE", headers: { cookie: own, "x-ticket-dashboard": "1" } });
    expect(out.status).toBe(200);
    const ended = await Promise.race([
      (async () => { while (!(await reader.read()).done); return true; })().catch(() => true),
      Bun.sleep(3000).then(() => false)]);
    expect(ended).toBe(true);
  });

  test("a session is bound to its admin's current password marker, not to any loaded key", async () => {
    const own = await signIn();
    const sessionDigest = createHash("sha256").update(own.split("=")[1]).digest("hex");
    const workerKey = createHash("sha256").update(tokens.B).digest("hex");
    const [row] = await sql`SELECT key_digest FROM dashboard_sessions WHERE session_digest=${sessionDigest}`;
    await sql`UPDATE dashboard_sessions SET key_digest=${workerKey} WHERE session_digest=${sessionDigest}`;
    expect((await fetch(base + "/api/me", { headers: { cookie: own } })).status).toBe(401);
    await sql`UPDATE dashboard_sessions SET key_digest=${row.key_digest} WHERE session_digest=${sessionDigest}`;
    expect((await fetch(base + "/api/me", { headers: { cookie: own } })).status).toBe(200);
  });

  test("stored text rejects NUL and unpaired surrogates with 400", async () => {
    await present("B", "C", "D");
    await tool("A", "assign_task", { id: "txt-1", worker: "B", body: "bad\u0000body" }, 400);
    await tool("A", "assign_task", { id: "txt-1", worker: "B", body: "lone \ud800 high" }, 400);
    await tool("A", "assign_task", { id: "txt-1", worker: "B", body: "lone \udc00 low" }, 400);
    // A valid surrogate pair is kept exactly, so an idempotent retry still matches.
    const first = await tool("A", "assign_task", { id: "txt-1", worker: "B", body: "emoji \ud83d\ude80 ok" });
    expect(first.body).toBe("emoji \u{1F680} ok");
    expect((await tool("A", "assign_task", { id: "txt-1", worker: "B", body: "emoji \ud83d\ude80 ok" })).seq).toBe(first.seq);
    await tool("B", "claim_task", { id: "txt-1" });
    await tool("B", "finish_task", { id: "txt-1", status: "done", result: "nul\u0000" }, 400);
    await tool("B", "reply", { body: "x\ud800" }, 400);
    await tool("B", "execute", { code: 'ticket.call("reply", {body: "a\\u0000b"})' }, 400);
    await api("POST", "/api/messages", { peer: "B", body: "\u0000" }, 400);
    await api("POST", "/api/tickets", { id: "txt-2", worker: "B", body: "x\udfff" }, 400);
    await api("GET", "/api/tickets?q=%00", undefined, 400);
    await api("GET", "/api/tickets?worker=a%00b", undefined, 400);
    await api("GET", "/api/events?kind=%00", undefined, 400);
    await api("GET", "/api/tickets/a%00b", undefined, 400);
    expect((await tool("A", "get_task", { id: "txt-1" })).status).toBe("running");
  });

  test("the session cookie is Secure under an https public URL", async () => {
    const secure = await startBroker(keys, dbUrl, dir, ["--public-url", "https://tickets.example.test"]);
    try {
      const r = await fetch(secure.base + "/api/session", { method: "POST",
        headers: { "content-type": "application/json", "x-ticket-dashboard": "1" }, body: JSON.stringify(TEST_ADMIN_SIGN_IN) });
      expect(r.status).toBe(200);
      expect(r.headers.get("set-cookie")).toMatch(/^tc_session=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=\d+; Secure$/);
    } finally { await secure.stop(); }
  });

  test("tickets: create, filters, search, pagination, detail and ack", async () => {
    await present("B", "C", "D");
    const created = await api("POST", "/api/tickets", { id: "dash-1", worker: "B", body: "Dashboard made 100% of this" });
    expect(created).toMatchObject({ id: "dash-1", status: "queued", acknowledged: 0 });
    expect((await eventsFor("dash-1"))[0]).toMatchObject({ kind: "assigned", actor: "operator" });
    expect((await api("POST", "/api/tickets", { id: "dash-1", worker: "C", body: "other" }, 409)).error)
      .toBe("ID already belongs to a different assignment");
    expect((await api("POST", "/api/tickets", { id: "dash-2", worker: "A", body: "x" }, 400)).error).toBe("Unknown worker ID");
    for (const id of ["dash-2", "dash-3", "dash-4"]) await api("POST", "/api/tickets", { id, worker: "C", body: "page " + id });
    const page1 = await api("GET", "/api/tickets?worker=C&q=page&limit=2");
    expect(page1.tickets.map((t: any) => t.id)).toEqual(["dash-4", "dash-3"]);
    const page2 = await api("GET", `/api/tickets?worker=C&q=page&limit=2&before_seq=${page1.next_before_seq}`);
    expect(page2.tickets.map((t: any) => t.id)).toEqual(["dash-2"]);
    expect(page2.next_before_seq).toBeNull();
    expect((await api("GET", "/api/tickets?q=100%25")).tickets.map((t: any) => t.id)).toEqual(["dash-1"]);
    expect((await api("GET", "/api/tickets?q=DASH-1")).tickets.map((t: any) => t.id)).toEqual(["dash-1"]);
    await tool("B", "claim_task", { id: "dash-1" });
    await tool("B", "finish_task", { id: "dash-1", status: "failed", result: "Broke" });
    expect((await api("GET", "/api/tickets?status=awaiting_ack")).tickets.some((t: any) => t.id === "dash-1")).toBe(true);
    expect((await api("GET", "/api/tickets?status=failed")).tickets.every((t: any) => t.status === "failed")).toBe(true);
    await api("GET", "/api/tickets?status=bogus", undefined, 400);
    await api("GET", "/api/tickets?limit=201", undefined, 400);
    const acked = await api("POST", "/api/tickets/dash-1/ack");
    expect(acked).toMatchObject({ id: "dash-1", acknowledged: 1 });
    await api("POST", "/api/tickets/dash-2/ack", undefined, 409);
    await api("GET", "/api/tickets/nope-404", undefined, 404);
    const detail = await api("GET", "/api/tickets/dash-1");
    expect(Object.keys(detail.ticket).sort()).toEqual(["acked_at", "acknowledged", "agent_session", "body", "claimed_at", "continue_note",
      "continue_of", "continued", "created_at", "effort", "eta", "finished_at", "goal", "goal_derived", "id", "lease", "model", "model_source", "paths",
      "result", "seq", "size", "status", "tier", "tokens", "worker"]);
    expect(detail.ticket.tokens).toBeNull();
    expect(detail.events.map((e: any) => e.kind)).toEqual(["assigned", "claimed", "finished", "acked"]);
    expect(Object.keys(detail.events[0]).sort()).toEqual(["actor", "at", "data", "id", "kind", "ticket_id"]);
    expect(detail.events[3].actor).toBe("operator");
  });

  test("overview: counts, workers, attention and throughput", async () => {
    await present("B", "C", "D");
    await tool("A", "assign_task", { id: "ov-off", worker: "D", body: "x" });
    await tool("A", "assign_task", { id: "ov-long", worker: "B", body: "x" });
    await tool("B", "claim_task", { id: "ov-long" });
    await sql`UPDATE tickets SET claimed_at = now() - interval '45 minutes' WHERE id='ov-long'`;
    await tool("A", "assign_task", { id: "ov-done", worker: "B", body: "x" });
    await tool("B", "claim_task", { id: "ov-done" });
    await tool("B", "finish_task", { id: "ov-done", status: "done", result: "fine" });
    const o = await api("GET", "/api/overview");
    expect(Object.keys(o.counts).sort()).toEqual(["awaiting_ack", "cancelled_today", "done_today", "failed_today", "queued", "running"]);
    const [counts] = await sql`SELECT count(*) FILTER (WHERE status='queued')::int AS queued,
      count(*) FILTER (WHERE status='running')::int AS running,
      count(*) FILTER (WHERE status IN ('done','failed') AND NOT acknowledged)::int AS awaiting FROM tickets`;
    expect(o.counts.queued).toBe(counts.queued);
    expect(o.counts.running).toBe(counts.running);
    expect(o.counts.awaiting_ack).toBe(counts.awaiting);
    expect(o.counts.done_today).toBeGreaterThanOrEqual(1);
    expect(o.workers.map((w: any) => w.id)).toEqual(["B", "C", "D"]);
    const b = o.workers.find((w: any) => w.id === "B");
    expect(Object.keys(b).sort()).toEqual(["account", "available", "client", "current_ticket", "id", "kind", "last_seen", "leases",
      "model_config", "online", "queue_depth", "reason", "session", "since", "state", "stopped_at", "until", "usage", "warnings"]);
    for (const w of o.workers) expect([w.state, w.stopped_at]).toEqual([w.online ? "online" : "offline", null]);
    expect(b.current_ticket).toBeString();
    expect(b.session).toMatchObject({ actor: "B", kind: "channel" });
    const reasons = (id: string) => o.attention.filter((x: any) => x.ticket_id === id).map((x: any) => x.reason);
    expect(reasons("ov-off")).toEqual(["worker_offline"]);
    expect(reasons("ov-long")).toEqual(["long_running"]);
    expect(reasons("ov-done")).toEqual(["awaiting_ack"]);
    expect(o.throughput).toHaveLength(12);
    const hours = o.throughput.map((h: any) => Date.parse(h.hour));
    expect(hours[11] - hours[0]).toBe(11 * 3600_000);
    // The last bucket is the current, partial hour, and it holds what was just finished.
    const [{ current }] = await sql`SELECT date_trunc('hour', now()) AS current`;
    expect(hours[11]).toBe((current as Date).getTime());
    const [finishedNow] = await sql`SELECT count(*) FILTER (WHERE status='done')::int AS done,
      count(*) FILTER (WHERE status='failed')::int AS failed FROM tickets WHERE finished_at >= date_trunc('hour', now())`;
    expect(o.throughput[11]).toMatchObject({ done: finishedNow.done, failed: finishedNow.failed });
    expect(o.throughput[11].done).toBeGreaterThanOrEqual(1);
  });

  test("events, conversations and message pagination", async () => {
    const all = await api("GET", "/api/events?limit=3");
    expect(all.events).toHaveLength(3);
    expect(all.events[0].id).toBeGreaterThan(all.events[1].id);
    const older = await api("GET", `/api/events?limit=3&before_id=${all.next_before_id}`);
    expect(older.events[0].id).toBeLessThan(all.events[2].id);
    expect((await api("GET", "/api/events?kind=assigned&limit=200")).events.every((e: any) => e.kind === "assigned")).toBe(true);
    expect((await api("GET", "/api/events?ticket_id=tr-1")).events.every((e: any) => e.ticket_id === "tr-1")).toBe(true);
    for (let i = 0; i < 5; i++) await tool("D", "reply", { body: "r" + i });
    const page = await api("GET", "/api/messages?peer=D&limit=2");
    expect(page.messages.map((m: any) => m.body)).toEqual(["r3", "r4"]);
    const back = await api("GET", `/api/messages?peer=D&limit=2&before_id=${page.next_before_id}`);
    expect(back.messages.map((m: any) => m.body)).toEqual(["r1", "r2"]);
    expect(Object.keys(page.messages[0]).sort()).toEqual(["at", "body", "delivered_at", "id", "kind", "peer", "sender", "ticket_id"]);
    await api("GET", "/api/messages", undefined, 404);
    const conversations = await api("GET", "/api/conversations");
    expect(conversations.map((c: any) => c.peer)).toEqual(["A", "B", "C", "D"]);
    expect(conversations[3]).toMatchObject({ peer: "D", online: false, last: { body: "r4" } });
    await api("GET", "/api/unknown", undefined, 404);
  });

  test("SSE stream carries events, messages and presence", async () => {
    await present("B", "C", "D");
    const controller = new AbortController();
    const response = await fetch(base + "/api/stream", { headers: { cookie }, signal: controller.signal });
    expect(response.headers.get("content-type")).toStartWith("text/event-stream");
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const seen: { event: string; data: any }[] = [];
    const read = async (match: (e: { event: string; data: any }) => boolean) => {
      while (true) {
        const found = seen.find(match);
        if (found) return found;
        const { value, done } = await reader.read();
        if (done) throw new Error("stream ended");
        buffer += decoder.decode(value);
        let split;
        while ((split = buffer.indexOf("\n\n")) >= 0) {
          const chunk = buffer.slice(0, split); buffer = buffer.slice(split + 2);
          const event = /^event: (.*)$/m.exec(chunk)?.[1];
          const data = /^data: (.*)$/m.exec(chunk)?.[1];
          if (event && data) seen.push({ event, data: JSON.parse(data) });
        }
      }
    };
    await tool("A", "assign_task", { id: "sse-1", worker: "C", body: "stream" });
    expect((await read(e => e.event === "event" && e.data.ticket_id === "sse-1")).data).toMatchObject({ kind: "assigned", actor: "A" });
    const r = await tool("C", "reply", { body: "streamed" });
    expect((await read(e => e.event === "message" && e.data.id === r.id)).data).toMatchObject({ body: "streamed", sender: "C" });
    const w = await watch("C");
    expect((await read(e => e.event === "presence" && e.data.id === "C" && e.data.online)).data)
      .toMatchObject({ id: "C", online: true, client: "claude-channel", current_ticket: null });
    await w.close();
    controller.abort();
    expect((await fetch(base + "/api/stream")).status).toBe(401);
  });

});

describe("static dashboard", () => {
  test("serves files with the CSP, redirects /dashboard, refuses traversal and dev/", async () => {
    const site = join(dir, "site");
    mkdirSync(join(site, "dev"), { recursive: true });
    writeFileSync(join(site, "index.html"), "<!doctype html><title>t</title>");
    writeFileSync(join(site, "app.js"), "console.log(1)");
    writeFileSync(join(site, "dev", "mock-server.mjs"), "x");
    writeFileSync(join(dir, "secret.txt"), "secret");
    symlinkSync(join(dir, "secret.txt"), join(site, "link.txt"));
    const dashboard = new Dashboard(null as any, new PasswordLimiter(), false, site);
    const get = (path: string) => dashboard.handle(new Request("http://x" + path), new URL("http://x" + path), null as any);
    const index = (await get("/dashboard/"))!;
    expect(index.status).toBe(200);
    expect(index.headers.get("content-security-policy")).toBe("default-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    expect(index.headers.get("content-type")).toStartWith("text/html");
    expect((await get("/dashboard/app.js"))!.headers.get("content-type")).toContain("javascript");
    const redirect = (await get("/dashboard"))!;
    expect([301, 302, 307, 308]).toContain(redirect.status);
    expect(redirect.headers.get("location")).toBe("/dashboard/");
    for (const bad of ["/dashboard/../secret.txt", "/dashboard/%2e%2e/secret.txt", "/dashboard/a%2f..%2f..%2fsecret.txt", "/dashboard/dev/mock-server.mjs",
                       "/dashboard/link.txt", "/dashboard/missing.css", "/dashboard/.hidden"]) {
      // URL parsing may normalize ".." out of /dashboard/ entirely; then it is not served here at all.
      const response = await get(bad);
      expect(response?.status ?? 404).toBe(404);
    }
    const none = new Dashboard(null as any, new PasswordLimiter(), false, join(dir, "no-such-folder"));
    expect((await none.handle(new Request("http://x/dashboard/"), new URL("http://x/dashboard/"), null as any))!.status).toBe(404);
  });
});

describe("migrate-sqlite", () => {
  test("copies tickets in rowid order and OAuth rows, idempotently", async () => {
    const legacy = join(dir, "legacy.sqlite3");
    const db = new Database(legacy);
    db.exec(`CREATE TABLE tickets (id TEXT PRIMARY KEY, worker TEXT NOT NULL, body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued', result TEXT, acknowledged INTEGER NOT NULL DEFAULT 0);
      INSERT INTO tickets VALUES ('old-2','B','second','done','ok',1);
      INSERT INTO tickets VALUES ('old-1','C','first','queued',NULL,0);
      CREATE TABLE oauth_clients (client_id TEXT PRIMARY KEY, secret_digest TEXT, auth_method TEXT NOT NULL,
        redirect_uris TEXT NOT NULL, client_name TEXT, created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL);
      INSERT INTO oauth_clients VALUES ('tc_old',NULL,'none','["https://x.example/cb"]','Old',1,2);
      CREATE TABLE oauth_tokens (token_digest TEXT PRIMARY KEY, kind TEXT NOT NULL, family TEXT NOT NULL,
        client_id TEXT NOT NULL, actor TEXT NOT NULL, key_digest TEXT NOT NULL, resource TEXT NOT NULL,
        scope TEXT NOT NULL, expires_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0, revoked INTEGER NOT NULL DEFAULT 0);
      INSERT INTO oauth_tokens VALUES ('d1','refresh','f1','tc_old','A','k','r','tickets',9999999999999,1,0);`);
    db.close();
    const target = await createTestDatabase("migrate");
    try {
      writeFileSync(join(dir, "migrate-url"), target + "\n", { mode: 0o600 });
      const run = () => {
        const r = Bun.spawnSync(["bun", "ts/broker.ts", "migrate-sqlite", "--db", legacy, "--database-url-file", join(dir, "migrate-url")], { cwd: root });
        expect(r.exitCode).toBe(0);
        return JSON.parse(r.stdout.toString());
      };
      const first = run();
      expect(first.tickets).toEqual({ copied: 2, skipped: 0 });
      expect(first.oauth_clients).toEqual({ copied: 1, skipped: 0 });
      expect(first.oauth_tokens).toEqual({ copied: 1, skipped: 0 });
      expect(first.oauth_codes).toEqual({ copied: 0, skipped: 0 });
      expect(run().tickets).toEqual({ copied: 0, skipped: 2 });
      const target_sql = connect(target, 1);
      try {
        const rows = await target_sql`SELECT seq::int, id, acknowledged, created_at, claimed_at FROM tickets ORDER BY seq`;
        expect(rows.map((r: any) => [r.seq, r.id, r.acknowledged, r.created_at])).toEqual([[1, "old-2", true, null], [2, "old-1", false, null]]);
        const [token] = await target_sql`SELECT used, revoked, expires_at FROM oauth_tokens`;
        expect([token.used, token.revoked, Number(token.expires_at)]).toEqual([true, false, 9999999999999]);
        const [fresh] = await target_sql`INSERT INTO tickets(id,worker,body) VALUES ('new-1','B','x') RETURNING seq::int`;
        expect(fresh.seq).toBe(3);
        expect((await target_sql`SELECT version FROM schema_migrations ORDER BY version`).map((r: any) => r.version)).toEqual(migrations.map(m => m.version));
      } finally { await target_sql.close(); }
    } finally {
      await dropTestDatabase(target);
    }
  });
});

// Last: this restarts the shared broker with a new A key.
describe("A key rotation", () => {
  test("rotating A.token and restarting keeps the admin's dashboard session (admin sign-in never depends on A)", async () => {
    const old = cookie;
    expect((await fetch(base + "/api/me", { headers: { cookie: old } })).status).toBe(200);
    await broker.stop();
    writeFileSync(join(keys, "A.token"), randomBytes(32).toString("hex") + "\n", { mode: 0o600 });
    tokens.A = readFileSync(join(keys, "A.token"), "utf-8").trim();
    broker = await startBroker(keys, dbUrl, dir, [], BROKER_ENV);
    base = broker.base;
    expect((await fetch(base + "/api/me", { headers: { cookie: old } })).status).toBe(200);
    cookie = await signIn();
    expect((await fetch(base + "/api/me", { headers: { cookie } })).status).toBe(200);
  });
});

describe("usage refresh", () => {
  /** A watcher that keeps every event it gets and may answer usage_refresh with a usage report. */
  async function client(actor: string, headers: Record<string, string>, answer = false) {
    const events: any[] = [];
    const ws = new WebSocket(base.replace("http", "ws") + "/v1/events", { headers: { authorization: "Bearer " + tokens[actor],
      "x-ticket-session": sessions[actor], "x-ticket-client": "claude-channel", ...headers } } as any);
    ws.onmessage = e => {
      const event = JSON.parse(String(e.data));
      events.push(event);
      if (answer && event.kind === "usage_refresh") {
        void fetch(base + "/v1/usage", { method: "POST", headers: { authorization: "Bearer " + tokens[actor],
          "x-ticket-session": sessions[actor], "content-type": "application/json" },
          body: JSON.stringify({ source: "codex-app-server", observed_at: new Date().toISOString(), windows: [] }) });
      }
    };
    const closed = new Promise(resolve => { ws.onclose = resolve; });
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    return { events, refreshes: () => events.filter(e => e.kind === "usage_refresh"), close: async () => { ws.close(); await closed; } };
  }
  const refresh = (headers: Record<string, string> = { cookie, "x-ticket-dashboard": "1" }) =>
    fetch(base + "/api/usage/refresh", { method: "POST", headers });

  test("POST /api/usage/refresh: only capable workers are asked; one answers, one stays silent; then 429", async () => {
    // Auth and CSRF first (they do not use up the rate limit).
    expect((await refresh({ "x-ticket-dashboard": "1" })).status).toBe(401);
    expect((await refresh({ cookie })).status).toBe(403);
    expect((await fetch(base + "/api/usage/refresh", { headers: { cookie } })).status).toBe(404);
    const capable = { "x-ticket-capabilities": "something-new, usage-refresh" };
    const watchers = {
      A: await client("A", capable),                         // the coordinator is never asked
      B: await client("B", { ...capable, "x-ticket-client": "codex-worker" }, true),
      C: await client("C", { "x-ticket-capabilities": "usage-refresh" }),  // silent
      D: await client("D", {}),                              // today's clients send no capabilities
    };
    try {
      await until(async () => (await api("GET", "/api/sessions")).filter((p: any) => p.online).length === 4);
      const pins = await api("GET", "/api/sessions");
      expect(Object.fromEntries(pins.map((p: any) => [p.actor, p.capabilities])))
        .toEqual({ A: ["something-new", "usage-refresh"], B: ["something-new", "usage-refresh"], C: ["usage-refresh"], D: [] });
      const before = (await sql`SELECT count(*)::int AS n FROM events`)[0].n;
      const started = Date.now();
      const r = await refresh();
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ requested: 2, reported: 1, pending: ["C"] });
      expect(Date.now() - started).toBeGreaterThanOrEqual(750);
      expect(watchers.B.refreshes()).toEqual([{ kind: "usage_refresh", request_id: expect.any(String) }]);
      expect(watchers.C.refreshes()).toEqual(watchers.B.refreshes());
      expect(watchers.A.refreshes()).toEqual([]);
      expect(watchers.D.refreshes()).toEqual([]);
      expect((await api("GET", "/api/sessions")).find((p: any) => p.actor === "B").usage.source).toBe("codex-app-server");
      // Rate limited overall: any session, within 10 s.
      const limited = await refresh({ cookie: await signIn(), "x-ticket-dashboard": "1" });
      expect(limited.status).toBe(429);
      const body = await limited.json() as any;
      expect(body).toEqual({ error: "usage refresh limited", retry_after: expect.any(Number) });
      expect(body.retry_after).toBeGreaterThanOrEqual(1);
      expect(body.retry_after).toBeLessThanOrEqual(10);
      expect(limited.headers.get("retry-after")).toBe(String(body.retry_after));
      // No audit event for the refresh (B's report adds none either).
      const added = await sql`SELECT kind FROM events ORDER BY id DESC LIMIT ${(await sql`SELECT count(*)::int AS n FROM events`)[0].n - before}`;
      expect(added.map((e: any) => e.kind).filter((k: string) => k !== "presence")).toEqual([]);
      await Bun.sleep(200);
      expect(watchers.D.events.filter(e => e.kind === "usage_refresh")).toEqual([]);
    } finally {
      for (const w of Object.values(watchers)) await w.close();
    }
  });
});

describe("availability", () => {
  // Reports here carry strictly increasing observed_at times: the broker ignores one older than the stored report.
  let tick = Date.now();
  const report = (actor: string, extra: Record<string, unknown> = {}) => fetch(base + "/v1/usage", { method: "POST",
    headers: { authorization: "Bearer " + tokens[actor], "x-ticket-session": sessions[actor], "content-type": "application/json" },
    body: JSON.stringify({ source: "codex-app-server", plan: "pro", observed_at: new Date(tick = Math.max(tick + 1000, Date.now())).toISOString(),
      windows: [], ...extra }) });
  const ahead = (ms: number) => new Date(Date.now() + ms).toISOString();
  const since = new Date(Date.now() - 20 * 60_000).toISOString();
  const credits = { reason: "credits", message: "Your workspace is out of credits. Add credits to continue.", since };
  const workers = async () => Object.fromEntries((await tool("A", "list_workers")).workers.map((w: any) => [w.id, w]));
  // Every test leaves D with a clean, newer report, so later tests can assign to it.
  const clear = async () => expect((await report("D")).status).toBe(200);

  test("usage blocked: accepted, stored, kept in the history; invalid shapes rejected", async () => {
    const before = (await sql`SELECT count(*)::int AS n FROM usage_samples WHERE actor='D'`)[0].n;
    expect((await report("D", { blocked: credits })).status).toBe(200);
    const [stored] = await sql`SELECT data FROM actor_usage WHERE actor='D'`;
    expect(stored.data.blocked).toEqual({ ...credits, since: new Date(since).toISOString() });
    const [sample] = await sql`SELECT data FROM usage_samples WHERE actor='D' ORDER BY id DESC LIMIT 1`;
    expect(sample.data.blocked.reason).toBe("credits");
    expect((await sql`SELECT count(*)::int AS n FROM usage_samples WHERE actor='D'`)[0].n).toBeGreaterThan(before);
    for (const blocked of [{ ...credits, reason: "broke" }, { ...credits, message: "two\nlines" }, { ...credits, message: "x".repeat(301) },
      { ...credits, message: "" }, { ...credits, since: "yesterday" }, { ...credits, since: ahead(3_600_000) }, { reason: "credits", since },
      "credits", [credits]]) {
      const r = await report("D", { blocked });
      expect({ blocked, status: r.status }).toEqual({ blocked, status: 400 });
    }
    expect((await report("D", { blocked: { ...credits, message: "y".repeat(300) } })).status).toBe(200);
    // The clients' own formats: channel.py's since ("%Y-%m-%dT%H:%M:%SZ") and the Codex worker's toISOString().
    const pySince = new Date(Date.now() - 60_000).toISOString().slice(0, 19) + "Z";
    expect((await report("D", { blocked: { reason: "quota", message: "Claude five_hour limit reached", since: pySince } })).status).toBe(200);
    expect((await sql`SELECT data FROM actor_usage WHERE actor='D'`)[0].data.blocked.since).toBe(new Date(pySince).toISOString());
    expect((await report("D", { blocked: { reason: "credits", message: "é".repeat(300), since: new Date().toISOString() } })).status).toBe(200);
    // Each report is a full snapshot: null (or absent) clears it.
    expect((await report("D", { blocked: null })).status).toBe(200);
    expect((await sql`SELECT data FROM actor_usage WHERE actor='D'`)[0].data.blocked).toBeNull();
    await clear();
  });

  test("list_workers carries account, usage summary and availability; overview and accounts carry availability", async () => {
    await present("B");
    expect((await report("D", { windows: [{ id: "five_hour", label: "5 hours", used_percent: 100, resets_at: ahead(3_600_000), window_minutes: 300 },
      { id: "seven_day_fable", label: "7 days · Fable", used_percent: 100, resets_at: ahead(86_400_000), window_minutes: 10080 }] })).status).toBe(200);
    const listed = await workers();
    expect(Object.keys(listed.D).sort()).toEqual(["account", "available", "blocked_depth", "id", "kind", "leases", "model_config", "online", "queue_depth",
      "reason", "since", "state", "stopped_at", "until", "usage", "warnings"]);
    expect(Object.keys(listed.D.usage).sort()).toEqual(["age_seconds", "blocked", "observed_at", "spend", "windows"]);
    expect(listed.D.usage.windows[0]).toEqual({ id: "five_hour", label: "5 hours", used_percent: 100, resets_at: expect.any(String) });
    expect(listed.D).toMatchObject({ available: false, kind: "quota", until: listed.D.usage.windows[0].resets_at });
    expect(listed.D.reason).toMatch(/^quota five_hour 100% until \d{4}-\d\d-\d\dT\d\d:\d\dZ$/);
    expect(listed.D.warnings).toEqual([expect.stringMatching(/^fable quota 100% until /)]);
    expect(listed.B).toMatchObject({ available: true, kind: "ok", reason: "ok", until: null, since: null });
    expect(listed.C).toMatchObject({ available: false, kind: "offline", reason: "offline" });
    const overview = (await api("GET", "/api/overview")).workers.find((w: any) => w.id === "D");
    expect(overview).toMatchObject({ available: false, kind: "quota", reason: listed.D.reason });
    const account = (await api("GET", "/api/accounts")).find((a: any) => a.actors.includes("D"));
    expect(account).toMatchObject({ available: false, kind: "quota", reason: listed.D.reason, warnings: listed.D.warnings });
    await clear();
  });

  test("assign_task: 409 when offline, out of credits or at 100%; force assigns and is audited; past resets and Fable only warn", async () => {
    // Offline: C never connected and has no pin.
    expect(await tool("A", "assign_task", { id: "av-off", worker: "C", body: "x" }, 409)).toEqual({ error: "worker unavailable: offline" });
    // Out of credits.
    expect((await report("D", { blocked: credits })).status).toBe(200);
    const refused = await tool("A", "assign_task", { id: "av-cr", worker: "D", body: "x" }, 409);
    expect(refused.error).toBe(`worker unavailable: out of credits since ${since.slice(0, 16)}Z`);
    await tool("A", "get_task", { id: "av-cr" }, 404);
    await tool("A", "assign_task", { id: "av-cr", worker: "D", body: "x", force: "yes" }, 400);
    const forced = await tool("A", "assign_task", { id: "av-cr", worker: "D", body: "x", force: true });
    expect(forced).toMatchObject({ id: "av-cr", status: "queued" });
    const audit = (await eventsFor("av-cr")).map(e => [e.kind, e.actor, e.data.reason ?? null, e.data.by ?? null]);
    expect(audit).toEqual([["assigned", "A", null, null], ["assign_forced", "A", refused.error.slice("worker unavailable: ".length), "A"]]);
    // The dashboard forces as the operator.
    await api("POST", "/api/tickets", { id: "av-dash", worker: "D", body: "x" }, 409);
    await api("POST", "/api/tickets", { id: "av-dash", worker: "D", body: "x", force: true });
    expect((await eventsFor("av-dash")).find(e => e.kind === "assign_forced")).toMatchObject({ actor: "operator", data: { worker: "D", by: "operator" } });
    // Code Mode and the plain tool give the same refusal.
    const viaCode = await tool("A", "execute", { code: 'ticket.call("assign_task", {id:"av-cm",worker:"D",body:"x"})' }, 409);
    expect(viaCode.error).toBe(refused.error);
    // A quota window at 100% that has not reset.
    expect((await report("D", { windows: [{ id: "five_hour", label: "5 hours", used_percent: 100,
      resets_at: ahead(3_600_000), window_minutes: 300 }] })).status).toBe(200);
    expect((await tool("A", "assign_task", { id: "av-q", worker: "D", body: "x" }, 409)).error).toMatch(/^worker unavailable: quota five_hour 100% until /);
    // Its reset time has passed: available again.
    expect((await report("D", { windows: [{ id: "five_hour", label: "5 hours", used_percent: 100,
      resets_at: new Date(Date.now() - 60_000).toISOString(), window_minutes: 300 }] })).status).toBe(200);
    await tool("A", "assign_task", { id: "av-q", worker: "D", body: "x" });
    // A Fable window at 100% only warns.
    expect((await report("D", { windows: [{ id: "seven_day_fable", label: "7 days · Fable", used_percent: 100,
      resets_at: ahead(86_400_000), window_minutes: 10080 }] })).status).toBe(200);
    await tool("A", "assign_task", { id: "av-fable", worker: "D", body: "x" });
    expect((await workers()).D.warnings[0]).toMatch(/^fable quota 100%/);
    expect((await eventsFor("av-fable")).map(e => e.kind)).toEqual(["assigned"]);
    await clear();
  });

  test("retries and running tickets are unaffected by a worker becoming unavailable", async () => {
    await present("D");
    await tool("A", "assign_task", { id: "av-retry", worker: "D", body: "x" });
    await tool("A", "assign_task", { id: "av-run", worker: "D", body: "x" });
    expect((await tool("D", "claim_task", { id: "av-run" })).claimed_now).toBe(true);
    expect((await report("D", { blocked: credits })).status).toBe(200);
    // Retrying the same assignment answers as before; a different body is still the old conflict.
    const retried = await tool("A", "assign_task", { id: "av-retry", worker: "D", body: "x" });
    expect(retried).toMatchObject({ id: "av-retry", status: "queued" });
    expect((await tool("A", "assign_task", { id: "av-retry", worker: "D", body: "y" }, 409)).error).toBe("ID already belongs to a different assignment");
    // The running ticket stays running and finishes normally.
    expect((await tool("A", "get_task", { id: "av-run" })).status).toBe("running");
    expect((await tool("D", "finish_task", { id: "av-run", status: "done", result: "ok" })).status).toBe("done");
    expect((await eventsFor("av-retry")).map(e => e.kind)).toEqual(["assigned"]);
    await clear();
  });
});

/** The next event matching `match`, skipping replays of other tests' tickets. */
async function nextWhere(w: Watch, match: (event: any) => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (true) {
    const event = await w.next(Math.max(50, end - Date.now()));
    if (match(event)) return event;
  }
}
/** After `ms`, nothing of this kind arrived (other events, such as replays, are drained). */
async function noneOfKind(w: Watch, kind: string, ms = 300) {
  await Bun.sleep(ms);
  const seen: any[] = [];
  while (true) { try { seen.push(await w.next(20)); } catch { break; } }
  expect(seen.filter(event => event.kind === kind)).toEqual([]);
}

test("Claude workers pin as claude and receive ticket steer chat and autonomous stops", async () => {
  const claude = await watch("D", "claude-worker", { "x-ticket-account": "claude-test-account" });
  try {
    await until(async () => (await api("GET", "/api/sessions")).find((p: any) =>
      p.actor === "D" && p.account === "claude-test-account"));
    const worker = (await api("GET", "/api/overview")).workers.find((row: any) => row.id === "D");
    expect(worker).toMatchObject({ client: "claude-worker", online: true, account: "claude-test-account",
      session: { kind: "claude", account: "claude-test-account" } });
    expect((await api("GET", "/api/conversations")).find((c: any) => c.peer === "D").client).toBe("claude-worker");
    await tool("A", "assign_task", { id: "claude-steer", worker: "D", body: "x" });
    await nextWhere(claude, event => event.kind === "assigned" && event.id === "claude-steer");
    await tool("D", "claim_task", { id: "claude-steer" });
    await api("POST", "/api/messages", { peer: "D", body: "Check the filters too", ticket_id: "claude-steer" });
    expect(await nextWhere(claude, event => event.kind === "message" && event.ticket_id === "claude-steer"))
      .toMatchObject({ sender: "operator", body: "Check the filters too", ticket_id: "claude-steer", note: false });
    expect(await api("POST", "/api/workers/D/stop", { ticket_id: "claude-steer" })).toEqual({ ok: true, delivered: "stop" });
    expect(await nextWhere(claude, event => event.kind === "stop"))
      .toEqual({ kind: "stop", ticket_id: "claude-steer", message_id: null });
    const messages = (await api("GET", "/api/tickets/claude-steer")).messages;
    expect(messages.filter((row: any) => row.kind === "chat").map((row: any) => row.body)).toEqual(["Check the filters too"]);
    await tool("D", "finish_task", { id: "claude-steer", status: "failed", result: "stopped" });
    await tool("A", "ack_result", { id: "claude-steer" });
  } finally {
    await claude.close();
  }
});

describe("gemini workers", () => {
  test("gemini-worker pins kind gemini, shows client gemini-worker, gets stop events and is reset like Codex", async () => {
    await present("B", "C");
    const gemini = await watch("D", "gemini-worker");
    // The socket opens before the broker records the new client (D was a claude-worker in the
    // previous test); on a busy machine a single read came too early.
    await until(async () => (await api("GET", "/api/overview")).workers.find((w: any) => w.id === "D")?.client === "gemini-worker");
    const pin = (await api("GET", "/api/sessions")).find((p: any) => p.actor === "D");
    expect(pin).toMatchObject({ kind: "gemini", online: true });
    const overview = (await api("GET", "/api/overview")).workers.find((w: any) => w.id === "D");
    expect(overview).toMatchObject({ client: "gemini-worker", session: { kind: "gemini" } });
    expect((await api("GET", "/api/conversations")).find((c: any) => c.peer === "D").client).toBe("gemini-worker");
    await tool("A", "assign_task", { id: "gm-1", worker: "D", body: "x" });
    await nextWhere(gemini, event => event.kind === "assigned" && event.id === "gm-1");
    await tool("D", "claim_task", { id: "gm-1" });
    expect(await api("POST", "/api/workers/D/stop", { ticket_id: "gm-1" })).toEqual({ ok: true, delivered: "stop" });
    expect(await nextWhere(gemini, event => event.kind === "stop")).toEqual({ kind: "stop", ticket_id: "gm-1", message_id: null });
    // No operator message was written for the stop, only the note for A.
    expect((await api("GET", "/api/tickets/gm-1")).messages.map((m: any) => m.kind)).toEqual(["note"]);
    // A presence row records the client.
    const presence = (await api("GET", "/api/events?kind=presence&actor=D&limit=1")).events[0];
    expect(presence.data).toMatchObject({ worker: "D", online: true, client: "gemini-worker" });
    const reset = await api("POST", "/api/actors/D/reset-session");
    expect(reset).toEqual({ ok: true, actor: "D", failed_tickets: ["gm-1"] });
    expect(await gemini.closed).toBe(4000);
    expect((await api("GET", "/api/sessions")).find((p: any) => p.actor === "D")).toBeUndefined();
    // The next session pins again, still as gemini.
    sessions.D = crypto.randomUUID();
    const again = await watch("D", "gemini-worker");
    expect((await api("GET", "/api/sessions")).find((p: any) => p.actor === "D")).toMatchObject({ kind: "gemini", online: true });
    await again.close();
  });

  test("a Gemini usage report: source gemini, no windows, tokens and blocked; availability follows", async () => {
    await present("D");
    // Earlier tests leave D a report with a later observed_at, which would win over these.
    await sql`DELETE FROM actor_usage WHERE actor='D'`;
    const post = (body: Record<string, unknown>) => fetch(base + "/v1/usage", { method: "POST", body: JSON.stringify(body), headers: {
      authorization: "Bearer " + tokens.D, "x-ticket-session": sessions.D, "x-ticket-client": "gemini-worker", "content-type": "application/json" } });
    const at = (ms: number) => new Date(Date.now() + ms).toISOString();
    const body = { source: "gemini", plan: null, observed_at: at(1000), windows: [], spend: null,
      tokens: { input: 5000, output: 700, total: 5700, period: "session" }, blocked: null };
    expect((await post(body)).status).toBe(200);
    const [stored] = await sql`SELECT data FROM actor_usage WHERE actor='D'`;
    expect(stored.data).toEqual({ source: "gemini", plan: null, windows: [], spend: null,
      tokens: { input: 5000, output: 700, total: 5700, period: "session" }, blocked: null });
    let d = (await tool("A", "list_workers")).workers.find((w: any) => w.id === "D");
    expect(d).toMatchObject({ available: true, kind: "ok", usage: { windows: [], blocked: null } });
    expect(d.warnings).toEqual([]);
    expect((await post({ ...body, observed_at: at(2000), blocked: { reason: "quota", message: "Gemini daily quota reached", since: at(0) } })).status).toBe(200);
    d = (await tool("A", "list_workers")).workers.find((w: any) => w.id === "D");
    expect(d).toMatchObject({ available: false, kind: "quota" });
    expect((await post({ ...body, observed_at: at(3000) })).status).toBe(200);
    expect((await tool("A", "list_workers")).workers.find((w: any) => w.id === "D").available).toBe(true);
    expect((await post({ ...body, observed_at: at(4000), source: "gemini-cli" })).status).toBe(400);
    await sql`DELETE FROM actor_usage WHERE actor='D'`;
  });
});

describe("model config", () => {
  const CAPABLE = { "x-ticket-capabilities": "usage-refresh, model-config" };
  let tick = Date.now();
  const models = [
    { id: "opus", label: "Opus", efforts: ["low", "medium", "high"], default_effort: "medium" },
    { id: "sonnet", label: "Sonnet", efforts: ["low", "high"], default_effort: null },
    { id: "flash", label: "Gemini Flash", efforts: [], default_effort: null },
  ];
  const reportBody = (extra: Record<string, unknown> = {}) => ({ current: { model: "sonnet", effort: "low" }, models,
    applies: "next_turn", applied_request_id: null, observed_at: new Date(tick = Math.max(tick + 1000, Date.now())).toISOString(), ...extra });
  const post = async (actor: string, body: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(base + "/v1/model-config", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers: {
      authorization: "Bearer " + tokens[actor], "x-ticket-session": sessions[actor], "content-type": "application/json", ...headers } });
    return { status: r.status, data: await r.json() as any };
  };
  const put = (actor: string, body: unknown, expected = 200) => api("PUT", `/api/workers/${actor}/model-config`, body, expected);
  const views = async () => Object.fromEntries((await api("GET", "/api/model-config")).map((v: any) => [v.actor, v]));
  const listed = async () => Object.fromEntries((await tool("A", "list_workers")).workers.map((w: any) => [w.id, w.model_config]));
  const cleanup = async () => { await sql`DELETE FROM model_config_desired`; await sql`DELETE FROM model_config_reports`; };
  beforeEach(cleanup);
  afterAll(cleanup);

  test("POST /v1/model-config: /v1 auth, session and pin rules, validation and the report cap", async () => {
    expect((await post("B", reportBody())).data).toEqual({ ok: true });
    const [row] = await sql`SELECT data, received_at FROM model_config_reports WHERE actor='B'`;
    expect(row.data).toEqual({ ...reportBody({ observed_at: row.data.observed_at }) });
    expect((await post("B", reportBody(), { "x-ticket-session": crypto.randomUUID() })).status).toBe(409);
    expect((await post("B", reportBody(), { authorization: "Bearer nope" })).status).toBe(401);
    const noSession = await fetch(base + "/v1/model-config", { method: "POST", body: JSON.stringify(reportBody()),
      headers: { authorization: "Bearer " + tokens.B } });
    expect(noSession.status).toBe(400);
    expect((await fetch(base + "/v1/model-config", { headers: { authorization: "Bearer " + tokens.B, "x-ticket-session": sessions.B } })).status).toBe(404);
    expect((await post("B", "{not json")).status).toBe(400);
    for (const bad of [{ ...reportBody(), applies: "soon" }, { ...reportBody(), models: [{ id: "x" }] }, { ...reportBody(), current: null }]) {
      expect((await post("B", bad)).status).toBe(400);
    }
    const text = (n: number) => "🚀".repeat(97) + String(n).padStart(3, "0");
    const efforts = Array.from({ length: 10 }, (_, i) => text(i));
    const large = escapedJson(reportBody({ models: Array.from({ length: 100 }, (_, i) => ({
      id: text(i), label: text(i), efforts, default_effort: efforts[0],
    })) }));
    expect(Buffer.byteLength(large)).toBeGreaterThan(1_500_000);
    expect((await post("C", large)).status).toBe(200);
    expect((await post("B", " ".repeat(MODEL_CONFIG_MAX_BYTES + 1))).status).toBe(413);
    // An older report than the stored one is ignored.
    const older = reportBody({ observed_at: new Date(Date.now() - 3_600_000).toISOString(), current: { model: "opus", effort: null } });
    expect((await post("B", older)).status).toBe(200);
    expect((await sql`SELECT data FROM model_config_reports WHERE actor='B'`)[0].data.current).toEqual({ model: "sonnet", effort: "low" });
  });

  test("subagents are stored with their report and visible in dashboard and coordinator reads", async () => {
    const subagents = [{ role: "hard", model: "opus", effort: "high" }, { role: "bulk", model: "sonnet", effort: null }];
    expect((await post("B", reportBody({ subagents }))).status).toBe(200);
    expect((await sql`SELECT data FROM model_config_reports WHERE actor='B'`)[0].data.subagents).toEqual(subagents);
    expect((await views()).B.reported.subagents).toEqual(subagents);
    expect((await listed()).B.subagents).toEqual(subagents);
    expect((await listed()).C.subagents).toEqual([]);
    expect((await post("B", reportBody({ subagents: [{ role: "x", model: "sonnet" }] }))).status).toBe(400);
    expect((await views()).B.reported.subagents).toEqual(subagents);
    expect((await put("B", { subagents }, 400)).error).toBe("Unknown field: subagents");
    expect((await post("B", reportBody({ subagents: [] }))).status).toBe(200);
    expect((await views()).B.reported.subagents).toEqual([]);
    expect((await listed()).B.subagents).toEqual([]);
  });

  test("PUT: dashboard only (session and CSRF header), 409 without a report, 400 for unknown model or effort", async () => {
    await present("B");
    expect((await put("B", { model: "opus", effort: "high" }, 409)).error).toBe("worker has not reported its models");
    await post("B", reportBody());
    const noHeader = await fetch(base + "/api/workers/B/model-config", { method: "PUT", body: JSON.stringify({ model: "opus" }),
      headers: { cookie, "content-type": "application/json" } });
    expect(noHeader.status).toBe(403);
    const noCookie = await fetch(base + "/api/workers/B/model-config", { method: "PUT", body: JSON.stringify({ model: "opus" }),
      headers: { "x-ticket-dashboard": "1", "content-type": "application/json" } });
    expect(noCookie.status).toBe(401);
    expect((await put("B", { model: "gpt" }, 400)).error).toBe("unknown model: gpt");
    expect((await put("B", { model: "sonnet", effort: "medium" }, 400)).error).toBe("unknown effort for sonnet: medium");
    expect((await put("B", { model: "flash", effort: "high" }, 400)).error).toBe("model flash has no effort setting");
    await put("B", { model: "opus", effort: "high", extra: true }, 400);
    await put("B", { model: "", effort: null }, 400);
    await put("B", "opus", 400);
    await put("nobody", { model: "opus" }, 404);
    expect((await sql`SELECT * FROM model_config_desired`).length).toBe(0);
    expect((await api("GET", "/api/events?kind=model_config_set&limit=5")).events).toEqual([]);
  });

  test("a change is stored, audited and pushed only to capable sessions, and again on reconnect", async () => {
    const b = await watch("B", "claude-channel", CAPABLE);
    const c = await watch("C", "codex-worker", { "x-ticket-capabilities": "usage-refresh" });
    await post("B", reportBody());
    await post("C", reportBody());
    const set = await put("B", { model: "opus", effort: "high" });
    expect(set).toMatchObject({ actor: "B", kind: "channel", desired: { model: "opus", effort: "high" }, status: "pending",
      reported: { current: { model: "sonnet", effort: "low" }, applies: "next_turn" } });
    const pushed = await nextWhere(b, event => event.kind === "model_config");
    expect(pushed).toEqual({ kind: "model_config", model: "opus", effort: "high", request_id: expect.any(String) });
    const [row] = await sql`SELECT * FROM model_config_desired WHERE actor='B'`;
    expect(row).toMatchObject({ model: "opus", effort: "high", request_id: pushed.request_id, updated_by: "operator" });
    const [audit] = (await api("GET", "/api/events?kind=model_config_set&limit=1")).events;
    expect(audit).toMatchObject({ actor: "operator", ticket_id: null, data: { actor: "B", model: "opus", effort: "high", by: "operator" } });
    await put("C", { model: "opus", effort: null });
    await noneOfKind(c, "model_config");
    expect((await views()).C.status).toBe("unsupported");
    // The client applies it and reports back.
    await post("B", reportBody({ current: { model: "opus", effort: "high" }, applied_request_id: pushed.request_id }));
    expect((await views()).B).toMatchObject({ status: "in_sync", reported: { applied_request_id: pushed.request_id } });
    // Reconnect: the capable session gets the desired config again after its replay; the other gets nothing.
    await b.close();
    await c.close();
    const b2 = await watch("B", "claude-channel", CAPABLE);
    expect(await nextWhere(b2, event => event.kind === "model_config")).toEqual({ kind: "model_config", model: "opus", effort: "high", request_id: pushed.request_id });
    const c2 = await watch("C", "codex-worker");
    await noneOfKind(c2, "model_config");
    // Clearing the override (both null) pushes nulls and removes the desired config.
    const cleared = await put("B", { model: null, effort: null });
    expect(cleared).toMatchObject({ desired: null, status: "in_sync" });
    expect(await nextWhere(b2, event => event.kind === "model_config")).toEqual({ kind: "model_config", model: null, effort: null, request_id: expect.any(String) });
    await b2.close();
    const b3 = await watch("B", "claude-channel", CAPABLE);
    await noneOfKind(b3, "model_config");
    await b3.close();
    await c2.close();
  });

  test("statuses: offline, unsupported, pending, in_sync and restart; list_workers carries them read-only", async () => {
    await post("B", reportBody());
    await post("D", reportBody({ applies: "restart" }));
    await put("B", { model: "opus", effort: null });
    let v = await views();
    expect(v.B.status).toBe("offline");
    expect(v.C).toEqual({ actor: "C", kind: null, desired: null, reported: null, status: "offline" });
    const b = await watch("B", "claude-channel", CAPABLE);
    await nextWhere(b, event => event.kind === "model_config");
    const d = await watch("D", "claude-channel", CAPABLE);
    const c = await watch("C", "claude-channel");
    v = await views();
    expect([v.B.status, v.C.status, v.D.status]).toEqual(["pending", "unsupported", "in_sync"]);
    await put("D", { model: "opus", effort: "high" });
    await nextWhere(d, event => event.kind === "model_config");
    expect((await views()).D.status).toBe("pending");
    // Claude saves it but runs it only in a new session: restart.
    await post("D", reportBody({ applies: "restart", current: { model: "opus", effort: "high" } }));
    expect((await views()).D.status).toBe("restart");
    await post("B", reportBody({ current: { model: "opus", effort: "medium" } }));
    expect((await views()).B.status).toBe("in_sync");
    // set_by: the operator made each one's last change; no report carries sandbox fields.
    const unsandboxed = { set_by: "operator", sandbox: null, sandbox_by: null };
    expect(await listed()).toEqual({
      B: { desired: { model: "opus", effort: null }, current: { model: "opus", effort: "medium" }, status: "in_sync", subagents: [], ...unsandboxed },
      C: { desired: null, current: null, status: "unsupported", subagents: [], ...unsandboxed },
      D: { desired: { model: "opus", effort: "high" }, current: { model: "opus", effort: "high" }, status: "restart", subagents: [], ...unsandboxed },
    });
    // The coordinator has no operation that changes it, directly or in Code Mode.
    await tool("A", "set_model_config", { worker: "B", model: "sonnet" }, 404);
    await tool("A", "model_config", { worker: "B", model: "sonnet" }, 404);
    const script = await fetch(`${base}/v1/tools/execute`, { method: "POST", headers: { authorization: "Bearer " + tokens.A,
      "x-ticket-session": sessions.A, "content-type": "application/json" },
      body: JSON.stringify({ code: 'ticket.call("set_model_config", {worker: "B", model: "sonnet"})' }) });
    expect(script.status).not.toBe(200);
    expect((await sql`SELECT model FROM model_config_desired WHERE actor='B'`)[0].model).toBe("opus");
    for (const w of [b, c, d]) await w.close();
  });

  test("the coordinator's own config works the same way", async () => {
    const a = await watch("A", "claude-channel", CAPABLE);
    await post("A", reportBody({ applies: "restart", current: { model: "sonnet", effort: null } }));
    await put("A", { model: "opus", effort: "high" });
    // A's socket first replays earlier unacknowledged results; the push follows them.
    expect(await nextWhere(a, event => event.kind === "model_config")).toMatchObject({ model: "opus", effort: "high" });
    expect((await views()).A).toMatchObject({ kind: "channel", status: "pending" });
    await a.close();
  });
});

/** An SSE reader: read(match) resolves with the first event (since it opened) that matches. */
async function sse() {
  const controller = new AbortController();
  const response = await fetch(base + "/api/stream", { headers: { cookie }, signal: controller.signal });
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const seen: { event: string; data: any; at: number }[] = [];
  const pull = async () => {
    const { value, done } = await reader.read();
    if (done) throw new Error("stream ended");
    buffer += decoder.decode(value);
    let split;
    while ((split = buffer.indexOf("\n\n")) >= 0) {
      const chunk = buffer.slice(0, split); buffer = buffer.slice(split + 2);
      const event = /^event: (.*)$/m.exec(chunk)?.[1];
      const data = /^data: (.*)$/m.exec(chunk)?.[1];
      if (event && data) seen.push({ event, data: JSON.parse(data), at: Date.now() });
    }
  };
  await pull();
  return {
    seen,
    read: async (match: (e: { event: string; data: any }) => boolean, ms = 3000) => {
      const end = Date.now() + ms;
      while (true) {
        const found = seen.find(match);
        if (found) { seen.splice(seen.indexOf(found), 1); return found; }
        if (Date.now() > end) throw new Error("No matching SSE event");
        await Promise.race([pull(), Bun.sleep(Math.max(10, end - Date.now()))]);
      }
    },
    /** Drain for `ms`, then the events of this kind that arrived. */
    drain: async (kind: string, ms: number) => {
      const end = Date.now() + ms;
      while (Date.now() < end) await Promise.race([pull(), Bun.sleep(Math.max(10, end - Date.now()))]);
      return seen.filter(e => e.event === kind);
    },
    close: () => controller.abort(),
  };
}

describe("token usage", () => {
  const ev = (key: string, extra: Record<string, unknown> = {}) => ({ key, at: new Date().toISOString(), model: "gpt-5.5",
    input: 10, cached_input: 20, cache_creation: 0, output: 5, reasoning: 1, ...extra });
  const post = async (actor: string, body: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(base + "/v1/tokens", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers: {
      authorization: "Bearer " + tokens[actor], "x-ticket-session": sessions[actor], "content-type": "application/json", ...headers } });
    return { status: r.status, data: await r.json() as any };
  };
  const stored = async (actor: string) => (await sql`SELECT count(*)::int AS n FROM token_events WHERE actor=${actor}`)[0].n as number;
  /** The migration's seeded prices, put back after each test. */
  let seeded: any;
  beforeAll(async () => { seeded = await api("GET", "/api/token-prices"); });
  const cleanup = async () => {
    await sql`DELETE FROM token_events`;
    if (seeded) await api("PUT", "/api/token-prices", { prices: seeded.prices });
  };
  beforeEach(cleanup);
  afterAll(cleanup);

  test("POST /v1/tokens: /v1 auth, session and pin rules; not a tool; refused after a reset once a new session pinned", async () => {
    expect(await post("B", { billing: "subscription", events: [ev("b-1")] })).toEqual({ status: 200,
      data: { accepted: 1, duplicates: 0, unattributed: 0 } });
    expect((await post("B", { billing: "subscription", events: [ev("b-1"), ev("b-2")] })).data).toEqual({ accepted: 1, duplicates: 1, unattributed: 0 });
    const noSession = await fetch(base + "/v1/tokens", { method: "POST", body: JSON.stringify({ events: [ev("x")] }),
      headers: { authorization: "Bearer " + tokens.B, "content-type": "application/json" } });
    expect(noSession.status).toBe(400);
    expect((await post("B", { events: [ev("x")] }, { authorization: "Bearer nope" })).status).toBe(401);
    expect((await post("B", { events: [ev("x")] }, { "x-ticket-session": crypto.randomUUID() })).status).toBe(409);
    expect((await fetch(base + "/v1/tokens", { headers: { authorization: "Bearer " + tokens.B, "x-ticket-session": sessions.B } })).status).toBe(404);
    expect((await fetch(base + "/v1/tools/tokens", { method: "POST", body: "{}", headers: {
      authorization: "Bearer " + tokens.B, "x-ticket-session": sessions.B, "content-type": "application/json" } })).status).toBe(404);
    await expect(tool("B", "execute", { code: 'ticket.call("tokens", {events: []})' }, 200)).rejects.toThrow();
    // A reset unpins B; once the next session has pinned, the old one is refused and stores nothing.
    const old = sessions.B;
    await api("POST", "/api/actors/B/reset-session");
    sessions.B = crypto.randomUUID();
    await tool("B", "list_tasks");
    expect((await post("B", { events: [ev("after-reset")] }, { "x-ticket-session": old })).status).toBe(409);
    expect(await stored("B")).toBe(2);
    expect((await post("B", { events: [ev("after-reset")] })).data.accepted).toBe(1);
  });

  test("validation: 400 naming the field; 413 over 256 KiB; a batch beyond the old 128 KiB body limit is accepted", async () => {
    expect((await post("B", "{not json")).status).toBe(400);
    expect(await post("B", { events: [] })).toEqual({ status: 400, data: { error: "Invalid tokens field: events" } });
    expect((await post("B", { events: [ev("k", { input: -1 })] })).data.error).toBe("Invalid tokens field: events[0].input");
    expect((await post("B", { billing: "free", events: [ev("k")] })).data.error).toBe("Invalid tokens field: billing");
    expect((await post("B", { events: [ev("k", { cost_usd: 0.1 })] })).data.error).toBe("Invalid tokens field: events[0].cost_usd");
    expect((await post("B", { cost_source: "client", events: [ev("k", { cost_usd: -1 })] })).data.error).toBe("Invalid tokens field: events[0].cost_usd");
    expect((await post("B", { events: [ev("k", { at: new Date(Date.now() + 11 * 60_000).toISOString() })] })).data.error)
      .toBe("Invalid tokens field: events[0].at");
    expect(await stored("B")).toBe(0);
    const big = { billing: "api_key", events: Array.from({ length: 500 }, (_, i) => ev(String(i).padStart(200, "k"), { model: "m".repeat(100) })) };
    const size = JSON.stringify(big).length;
    expect(size).toBeGreaterThan(200 * 1024);
    expect(size).toBeLessThan(256 * 1024);
    expect((await post("B", big)).data).toEqual({ accepted: 500, duplicates: 0, unattributed: 0 });
    expect((await post("B", { ...big, padding: "z".repeat(256 * 1024 - size + 10) })).status).toBe(413);
    // The long-text routes allow more escaped JSON than the default 128 KiB route.
    const tooBig = await fetch(base + "/v1/tools/reply", { method: "POST", body: JSON.stringify({ body: "x".repeat(193 * 1024) }),
      headers: { authorization: "Bearer " + tokens.B, "x-ticket-session": sessions.B, "content-type": "application/json" } });
    expect(tooBig.status).toBe(413);
  });

  test("attribution and the tickets' tokens field (dashboard list and detail, get_task for the coordinator); A posts its own", async () => {
    await present("B", "C");
    const w = await watch("B", "codex-worker", { "x-ticket-account": "b@example.com" });
    await until(async () => (await api("GET", "/api/sessions")).find((s: any) => s.actor === "B")?.account === "b@example.com");
    await tool("A", "assign_task", { id: "tok-1", worker: "B", body: "count" });
    await tool("A", "assign_task", { id: "tok-c", worker: "C", body: "other" });
    await tool("A", "assign_task", { id: "tok-none", worker: "B", body: "nothing" });
    await tool("B", "claim_task", { id: "tok-1" });
    expect((await post("B", { billing: "api_key", events: [ev("t1", { ticket_id: "tok-1" }), ev("t2"), ev("t3", { ticket_id: "tok-c" })] })).data)
      .toEqual({ accepted: 3, duplicates: 0, unattributed: 1 });
    const rows = await sql`SELECT key, ticket_id, account, billing, total FROM token_events WHERE actor='B' ORDER BY key`;
    expect(rows.map((r: any) => [r.key, r.ticket_id, r.account, r.billing, Number(r.total)])).toEqual([
      ["t1", "tok-1", "b@example.com", "api_key", 35], ["t2", "tok-1", "b@example.com", "api_key", 35], ["t3", null, "b@example.com", "api_key", 35]]);
    // The coordinator reports its own tokens over /v1 too; it is assigned no ticket, so a ticket_id is dropped.
    expect((await post("A", { billing: "api_key", cost_source: "client", events: [ev("a1"), ev("a2", { ticket_id: "tok-1" }),
      { key: "sess:cost:1500000", at: new Date().toISOString(), cost_usd: 1.5 }] })).data).toEqual({ accepted: 3, duplicates: 0, unattributed: 1 });
    expect((await sql`SELECT ticket_id FROM token_events WHERE actor='A'`).map((r: any) => r.ticket_id)).toEqual([null, null, null]);
    const own = (await api("GET", "/api/tokens?range=24h&group=actor")).rows.find((r: any) => r.key === "A");
    expect(own).toMatchObject({ total: 70, events: 3, spent_usd: 1.5, api_equivalent_usd: null });
    // gpt-5.5 has no seeded price: no money, and no guess.
    const expected = { input: 20, cached_input: 40, cache_creation: 0, output: 10, reasoning: 2, total: 70, spent_usd: null, api_equivalent_usd: null };
    const listed = (await api("GET", "/api/tickets?limit=200")).tickets;
    expect(listed.find((t: any) => t.id === "tok-1").tokens).toEqual(expected);
    expect(listed.find((t: any) => t.id === "tok-none").tokens).toBeNull();
    expect(listed.find((t: any) => t.id === "tok-c").tokens).toBeNull();
    expect((await api("GET", "/api/tickets/tok-1")).ticket.tokens).toEqual(expected);
    expect((await tool("A", "get_task", { id: "tok-1" })).tokens).toEqual(expected);
    expect((await tool("A", "get_task", { id: "tok-none" })).tokens).toBeNull();
    const script = await tool("A", "execute", { code: 'ticket.call("get_task", {id: "tok-1"}).tokens' });
    expect(script.results[0].result.tokens).toEqual(expected);
    // Workers' get_task is unchanged.
    expect("tokens" in await tool("B", "get_task", { id: "tok-1" })).toBe(false);
    await tool("B", "finish_task", { id: "tok-1", status: "done", result: "ok" });
    await tool("A", "ack_result", { id: "tok-1" });
    await w.close();
  });

  test("SSE: a debounced tokens event after inserts; none for a batch of duplicates", async () => {
    await present("B", "C");
    await tool("A", "assign_task", { id: "tok-sse", worker: "C", body: "sse" });
    await tool("C", "claim_task", { id: "tok-sse" });
    const stream = await sse();
    try {
      // A report tied to this test's ticket marks the end of any earlier batch.
      expect((await post("C", { events: [ev("s0")] })).data.accepted).toBe(1);
      await stream.read(e => e.event === "tokens" && e.data.tickets.includes("tok-sse"));
      stream.seen.length = 0;
      await post("B", { events: [ev("s1")] });
      const first = await stream.read(e => e.event === "tokens");
      expect(first.data).toEqual({ actors: ["B"], tickets: [] });
      // Two batches inside the window: one event for both, once the window has passed.
      await post("C", { events: [ev("s2")] });
      await post("B", { events: [ev("s3")] });
      const second = await stream.read(e => e.event === "tokens");
      expect(second.data).toEqual({ actors: ["B", "C"], tickets: ["tok-sse"] });
      expect(second.at - first.at).toBeGreaterThanOrEqual(TOKENS_EVENT_MS - 50);
      // Only duplicates: nothing to tell.
      expect((await post("B", { events: [ev("s1"), ev("s3")] })).data.accepted).toBe(0);
      expect(await stream.drain("tokens", TOKENS_EVENT_MS + 300)).toEqual([]);
    } finally {
      stream.close();
    }
    await tool("C", "finish_task", { id: "tok-sse", status: "done", result: "ok" });
    await tool("A", "ack_result", { id: "tok-sse" });
  });

  test("prices: seeded; operator session plus CSRF only; validated; no audit row; spent and API-equivalent never added", async () => {
    expect(seeded.prices.find((p: any) => p.model === "claude-opus-5-5")).toEqual({ model: "claude-opus-5-5", input: 4, output: 20,
      cache_read: 0.2, cache_write: null, cache_write_1h: null, long_context: null });
    expect(seeded.prices.length).toBe(16);
    const body = { prices: [{ model: "gpt-5*", input: 1.25, output: 10, cache_read: 0.125 }] };
    const stored = [{ ...body.prices[0], cache_write: null, cache_write_1h: null, long_context: null }];
    const raw = (headers: Record<string, string>) => fetch(base + "/api/token-prices", { method: "PUT", body: JSON.stringify(body),
      headers: { "content-type": "application/json", ...headers } });
    expect((await raw({ cookie })).status).toBe(403);
    expect((await raw({ "x-ticket-dashboard": "1" })).status).toBe(401);
    expect((await raw({ "x-ticket-dashboard": "1", authorization: "Bearer " + tokens.A })).status).toBe(401);
    expect((await fetch(base + "/api/token-prices")).status).toBe(401);
    await api("PUT", "/api/token-prices", { prices: [{ ...body.prices[0], output: -1 }] }, 400);
    await api("PUT", "/api/token-prices", { prices: [body.prices[0], body.prices[0]] }, 400);
    await api("PUT", "/api/token-prices", { prices: [{ ...body.prices[0], cached_input: 1 }] }, 400);
    expect((await api("GET", "/api/token-prices")).prices).toEqual(seeded.prices);
    const set = await api("PUT", "/api/token-prices", body);
    expect(set).toEqual({ prices: stored, updated_at: expect.any(String) });
    expect(await api("GET", "/api/token-prices")).toEqual(set);
    expect((await api("GET", "/api/events?kind=token_prices_set&limit=5")).events).toEqual([]);
    // 1 M fresh input, 2 M cached, 1 M output: 1.25 + 0.25 + 10 USD, spent on an API key, an estimate on a subscription.
    const counts = { input: 1_000_000, cached_input: 2_000_000, cache_creation: 0, output: 1_000_000, reasoning: 0 };
    await post("B", { billing: "api_key", events: [ev("p1", { ...counts, model: "gpt-5.5" })] });
    await post("C", { billing: "subscription", events: [ev("p2", { ...counts, model: "gpt-5.5" })] });
    await post("D", { events: [ev("p3", { ...counts, model: "unpriced" })] });
    const stats = await api("GET", "/api/tokens?range=24h&group=actor");
    const rows = Object.fromEntries(stats.rows.map((r: any) => [r.key, [r.spent_usd, r.api_equivalent_usd]]));
    expect(rows).toEqual({ B: [expect.closeTo(11.5, 9), null], C: [null, expect.closeTo(11.5, 9)], D: [null, null] });
    expect(stats.totals).toMatchObject({ spent_usd: expect.closeTo(11.5, 9), api_equivalent_usd: expect.closeTo(11.5, 9) });
    expect(stats.kpi).toMatchObject({ spent_today: expect.closeTo(11.5, 9), api_equivalent_today: expect.closeTo(11.5, 9) });
    expect("cost_usd" in stats.totals || "cost_usd" in stats.rows[0]).toBe(false);
    // Clearing the prices: no money anywhere.
    expect(await api("PUT", "/api/token-prices", { prices: [] })).toEqual({ prices: [], updated_at: null });
    expect((await api("GET", "/api/tokens?range=24h")).totals).toMatchObject({ spent_usd: null, api_equivalent_usd: null });
  });

  test("GET /api/tokens: dashboard session only; parameters checked; the coordinator's label", async () => {
    expect((await fetch(base + "/api/tokens")).status).toBe(401);
    expect((await fetch(base + "/api/tokens", { headers: { authorization: "Bearer " + tokens.A } })).status).toBe(401);
    for (const query of ["range=1y", "group=week", "by=ticket", "tz=Mars/Olympus", "tz=%3Bdrop"]) {
      await api("GET", `/api/tokens?${query}`, undefined, 400);
    }
    await post("A", { events: [ev("lbl")] });
    const stats = await api("GET", "/api/tokens?range=all&group=actor&tz=Asia/Ho_Chi_Minh");
    expect(Object.keys(stats).sort()).toEqual(["by", "from", "group", "kpi", "range", "rows", "to", "totals", "tz"]);
    expect(stats).toMatchObject({ range: "all", group: "actor", by: null, tz: "Asia/Ho_Chi_Minh", from: null,
      rows: [{ key: "A", label: "A", total: 35, events: 1, share: 1, spent_usd: null, api_equivalent_usd: null }] });
    expect(Object.keys(stats.kpi).sort()).toEqual(["api_equivalent_d30", "api_equivalent_d7", "api_equivalent_today", "d30", "d7",
      "spent_d30", "spent_d7", "spent_today", "today"]);
    const days = await api("GET", "/api/tokens?range=24h&group=day");
    expect(days).toMatchObject({ by: "actor", rows: [{ day: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), key: "A", total: 35,
      spent_usd: null, api_equivalent_usd: null }] });
    expect(Object.keys(days.rows[0]).sort()).toEqual(["api_equivalent_usd", "day", "key", "spent_usd", "total"]);
  });

  test("50k events: every /api/tokens?range=30d group answers in under 500 ms", async () => {
    await sql`INSERT INTO tickets(id,worker,body,status,claimed_at,finished_at)
      SELECT 'perf-' || i, 'B', 'perf', 'done', now() - interval '20 days', now() - interval '1 day' FROM generate_series(1, 200) AS i`;
    await sql`INSERT INTO token_events(actor,key,at,model,input,cached_input,cache_creation,output,reasoning,total,ticket_id,account,billing,
        cache_creation_1h,cost_source,cost_usd)
      SELECT (ARRAY['A','B','C','D'])[1 + i % 4], 'perf-' || i, now() - (i % 40) * interval '1 day' - (i % 1440) * interval '1 minute',
        (ARRAY['gpt-5.5','opus','claude-sonnet-4-5','gemini-4-neon-high',NULL])[1 + i % 5],
        i % 1000, i % 5000, i % 100, i % 700, i % 50, i % 1000 + i % 5000 + i % 100 + i % 700,
        CASE WHEN i % 3 = 0 THEN NULL ELSE 'perf-' || (1 + i % 200) END,
        (ARRAY['a@example.com','b@example.com',NULL])[1 + i % 3], (ARRAY['api_key','subscription',NULL])[1 + i % 3],
        i % 50, CASE WHEN i % 7 = 0 THEN 'client' END, CASE WHEN i % 7 = 0 THEN 0.001 END
      FROM generate_series(1, 50000) AS i`;
    await sql`ANALYZE token_events`;
    await api("PUT", "/api/token-prices", { prices: [...seeded.prices, { model: "claude-*", input: 3, output: 15, cache_read: 0.3 },
      { model: "gpt-5*", input: 1.25, output: 10, cache_read: 0.125, long_context: { threshold_tokens: 4000, input: 2.5, output: 15 } }] });
    await api("GET", "/api/tokens?range=30d");
    const timings: Record<string, number> = {};
    for (const query of ["group=actor", "group=account", "group=model", "group=ticket", "group=day", "group=day&by=model&tz=Asia/Ho_Chi_Minh",
      "group=context"]) {
      const started = performance.now();
      const stats = await api("GET", `/api/tokens?range=30d&${query}`);
      timings[query] = Math.round(performance.now() - started);
      expect(stats.totals.events).toBeGreaterThan(30000);
      if (query === "group=context") expect(stats.rows.length).toBe(4);
    }
    const started = performance.now();
    const month = await api("GET", "/api/tokens?range=30d");
    expect(month.totals.spent_usd).toBeGreaterThan(0);
    expect(month.totals.api_equivalent_usd).toBeGreaterThan(0);
    const page = await api("GET", "/api/tickets?limit=200");
    timings["tickets list"] = Math.round(performance.now() - started);
    expect(page.tickets.filter((t: any) => t.tokens).length).toBeGreaterThan(100);
    console.log("GET /api/tokens?range=30d with 50k events (ms):", JSON.stringify(timings));
    for (const [query, ms] of Object.entries(timings)) expect({ query, fast: ms < 500 }).toEqual({ query, fast: true });
    await sql`DELETE FROM tickets WHERE id LIKE 'perf-%'`;
  }, 60000);
});

// These stress fixtures write large messages and tickets. Run them after the shared-history tests.
test("body limits accept fully escaped long results and chat on MCP, /v1 and the dashboard", async () => {
  const headers = (actor: string) => ({ authorization: "Bearer " + tokens[actor], "x-ticket-session": sessions[actor],
    "content-type": "application/json" });
  const postMcp = async (name: string, args: unknown) => {
    const body = escapedJson({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    const response = await fetch(base + "/mcp", { method: "POST", headers: headers("D"), body });
    expect(response.status).toBe(200);
    const { result, error } = await response.json() as any;
    expect(error).toBeUndefined();
    expect(result.isError).toBeUndefined();
    return result.structuredContent;
  };
  const long = "🚀".repeat(12000);
  expect(Buffer.byteLength(escapedJson({ body: long }))).toBeGreaterThan(128 * 1024);
  await present("B");
  await postMcp("list_tasks", {});
  for (const [worker, send] of [
    ["B", async (name: string, args: unknown) => {
      const response = await fetch(base + "/v1/tools/" + name, { method: "POST", headers: headers("B"), body: escapedJson(args) });
      expect(response.status).toBe(200);
      return response.json();
    }],
    ["D", postMcp],
  ] as const) {
    const id = `body-limit-${worker}`;
    await tool("A", "assign_task", { id, worker, body: "Check the report" });
    expect(await send("claim_task", { id })).toMatchObject({ claimed_now: true });
    // Goal 19: the coordinator's message_ticket on /v1 takes the long-text limit, as reply does.
    const steer = await fetch(base + "/v1/tools/message_ticket", { method: "POST", headers: headers("A"),
      body: escapedJson({ ticket_id: id, body: long }) });
    expect(steer.status).toBe(200);
    expect(await steer.json()).toMatchObject({ ticket_id: id, worker });
    expect(await send("finish_task", { id, status: "done", result: long })).toMatchObject({ result: long });
    expect(await send("reply", { ticket_id: id, body: long })).toMatchObject({ id: expect.any(Number) });
  }
  const chat = await fetch(base + "/api/messages", { method: "POST",
    headers: { cookie, "x-ticket-dashboard": "1", "content-type": "application/json" },
    body: escapedJson({ peer: "B", body: long }) });
  expect(chat.status).toBe(200);
  expect(await chat.json()).toMatchObject({ message: { body: long } });
  const oversizedDefault = await fetch(base + "/api/session", { method: "POST",
    headers: { "x-ticket-dashboard": "1", "content-type": "application/json" },
    body: JSON.stringify({ ...TEST_ADMIN_SIGN_IN, padding: " ".repeat(129 * 1024) }) });
  expect(oversizedDefault.status).toBe(413);
  const chunked = (body: string) => new ReadableStream<Uint8Array>({
    start(controller) {
      const bytes = new TextEncoder().encode(body);
      controller.enqueue(bytes.subarray(0, 8192));
      controller.enqueue(bytes.subarray(8192));
      controller.close();
    },
  });
  const opaqueHeaders = { "x-ticket-dashboard": "1", "content-type": "application/json" };
  const chunkedSignIn = (payload: unknown) => fetch(base + "/api/session", {
    method: "POST", headers: opaqueHeaders, body: chunked(JSON.stringify(payload)),
  });
  expect((await chunkedSignIn(TEST_ADMIN_SIGN_IN)).status).toBe(200);
  expect((await chunkedSignIn({ ...TEST_ADMIN_SIGN_IN, padding: " ".repeat(129 * 1024) })).status).toBe(413);
});

test("the price PUT accepts 200 maximum-length model rows with complete long-context tiers (with their cache reads)", async () => {
  const saved = (await api("GET", "/api/token-prices")).prices;
  const prices = Array.from({ length: 200 }, (_, i) => ({ model: "🚀".repeat(97) + String(i).padStart(3, "0"),
    input: 10000, output: 10000, cache_read: 10000, cache_write: 10000, cache_write_1h: 10000,
    long_context: { threshold_tokens: 100000, input: 10000, output: 10000, cache_read: 10000 } }));
  const body = escapedJson({ prices });
  expect(Buffer.byteLength(body)).toBeGreaterThan(256 * 1024);
  expect(Buffer.byteLength(body)).toBeLessThan(384 * 1024);
  try {
    const response = await fetch(base + "/api/token-prices", { method: "PUT",
      headers: { cookie, "x-ticket-dashboard": "1", "content-type": "application/json" }, body });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ prices, updated_at: expect.any(String) });
  } finally { await api("PUT", "/api/token-prices", { prices: saved }); }
});

describe("file leases", () => {
  const assign = (id: string, worker: string, paths?: unknown, extra: Record<string, unknown> = {}, expected = 200) =>
    tool("A", "assign_task", { id, worker, body: `work on ${id}`, ...(paths === undefined ? {} : { paths }), ...extra }, expected);
  const raw = async (args: unknown) => {
    const r = await fetch(`${base}/v1/tools/assign_task`, { method: "POST", body: JSON.stringify(args), headers: {
      authorization: "Bearer " + tokens.A, "x-ticket-session": sessions.A, "content-type": "application/json" } });
    return { status: r.status, data: await r.json() as any };
  };
  const workers = async () => Object.fromEntries((await tool("A", "list_workers")).workers.map((w: any) => [w.id, w]));
  const finish = async (id: string, worker: string) => {
    await tool(worker, "claim_task", { id });
    await tool(worker, "finish_task", { id, status: "done", result: "ok" });
  };
  // Earlier tests leave queued tickets behind, which count in queue_depth and the suggestion: finish them.
  beforeAll(async () => {
    await sql`UPDATE tickets SET status='failed', result='cleared', finished_at=now(), acknowledged=true, acked_at=now()
      WHERE status IN ('queued','running')`;
  });
  afterAll(async () => { await sql`UPDATE ticket_leases SET released_at=now(), release_reason='released' WHERE released_at IS NULL`; });

  test("paths: stored normalized with the ticket, shown by get_task, the dashboard and list_tasks; invalid ones are 400", async () => {
    await present("B", "C", "D");
    const created = await assign("lz-1", "D", ["./src/core.rs", "dashboard/", "src/core.rs"]);
    expect(created.paths).toEqual(["src/core.rs", "dashboard/**"]);
    expect((await tool("A", "get_task", { id: "lz-1" })).paths).toEqual(["src/core.rs", "dashboard/**"]);
    expect((await tool("D", "get_task", { id: "lz-1" })).paths).toEqual(["src/core.rs", "dashboard/**"]);
    expect((await api("GET", "/api/tickets/lz-1")).ticket.paths).toEqual(["src/core.rs", "dashboard/**"]);
    expect((await tool("A", "list_tasks")).tasks.find((t: any) => t.id === "lz-1").paths).toEqual(["src/core.rs", "dashboard/**"]);
    expect((await assign("lz-none", "C")).paths).toBeNull();
    const [assigned] = (await api("GET", "/api/events?kind=assigned&ticket_id=lz-1")).events;
    expect(assigned.data).toMatchObject({ worker: "D", paths: ["src/core.rs", "dashboard/**"] });
    for (const paths of [[], ["/abs"], ["../up"], ["a\\b"], ["a//b"], ["x/**y"], "ts/core.ts", Array.from({ length: 51 }, (_, i) => `f${i}`)]) {
      const r = await raw({ id: "lz-bad", worker: "C", body: "x", paths });
      expect({ paths, status: r.status }).toEqual({ paths, status: 400 });
    }
    expect((await sql`SELECT count(*)::int AS n FROM tickets WHERE id='lz-bad'`)[0].n).toBe(0);
  });

  test("an overlap with another worker's active lease is a 409 with conflicts and a suggestion; nothing is created", async () => {
    await present("B", "C", "D");
    await assign("lz-hold", "B", ["ts/**"]);
    const r = await raw({ id: "lz-c1", worker: "C", body: "x", paths: ["ts/leases.ts", "README.md"] });
    // B holds the paths, is available and has one ticket waiting: a follow-up for B.
    expect(r).toEqual({ status: 409, data: { error: "paths leased by B (lz-hold)",
      conflicts: [{ actor: "B", ticket: "lz-hold", paths: ["ts/**"], status: "queued", repo: null, owner: "A" }],
      suggestion: "assign to B as a follow-up (it has 1 waiting)" } });
    expect((await sql`SELECT count(*)::int AS n FROM tickets WHERE id='lz-c1'`)[0].n).toBe(0);
    // Paths that do not overlap, or no paths at all, are fine.
    await assign("lz-c2", "C", ["other/app.js"]);
    await assign("lz-c3", "C");
    // Through Code Mode the conflict rolls the batch back, with the same body.
    const script = await fetch(`${base}/v1/tools/execute`, { method: "POST", headers: { authorization: "Bearer " + tokens.A,
      "x-ticket-session": sessions.A, "content-type": "application/json" }, body: JSON.stringify({ code:
        'ticket.call("assign_task", {id: "lz-c4", worker: "D", body: "x"}); ticket.call("assign_task", {id: "lz-c5", worker: "D", body: "y", paths: ["ts/core.ts"]})' }) });
    expect(script.status).toBe(409);
    expect((await script.json() as any).conflicts[0]).toMatchObject({ actor: "B", ticket: "lz-hold" });
    expect((await sql`SELECT count(*)::int AS n FROM tickets WHERE id IN ('lz-c4','lz-c5')`)[0].n).toBe(0);
  });

  test("the suggestion splits when the holder is busy or several workers hold the paths", async () => {
    await present("B", "C", "D");
    await assign("lz-b1", "B", ["busy/a.ts"]);
    await assign("lz-b2", "B", ["busy/b.ts"]);
    await assign("lz-b3", "C", ["busy/c.ts"]);
    const split = "split the ticket by files, or use a wip branch and a merge ticket";
    // B has two or more queued tickets.
    expect((await raw({ id: "lz-x", worker: "D", body: "x", paths: ["busy/a.ts"] })).data.suggestion).toBe(split);
    // Two holders.
    const both = await raw({ id: "lz-x", worker: "D", body: "x", paths: ["busy/**"] });
    expect(both.data.conflicts.map((c: any) => c.ticket)).toEqual(["lz-b1", "lz-b2", "lz-b3"]);
    expect(both.data.suggestion).toBe(split);
  });

  test("a follow-up to the holder is allowed; force is allowed and audited as lease_forced", async () => {
    await present("B", "C", "D");
    await assign("lz-f0", "B", ["follow/**"]);
    // The holder may take overlapping work (a follow-up).
    expect((await assign("lz-f1", "B", ["follow/x.ts"])).paths).toEqual(["follow/x.ts"]);
    // Another worker only with force; the audit event names the conflicts.
    const forced = await assign("lz-f2", "C", ["follow/y.ts"], { force: true });
    expect(forced.paths).toEqual(["follow/y.ts"]);
    const [audit] = (await api("GET", "/api/events?kind=lease_forced&ticket_id=lz-f2")).events;
    // follow/y.ts overlaps lz-f0's follow/** only (not lz-f1's follow/x.ts).
    expect(audit).toMatchObject({ actor: "A", data: { ticket: "lz-f2", worker: "C", conflicts: [
      { actor: "B", ticket: "lz-f0", paths: ["follow/**"], status: "queued", repo: null, owner: "A" }] } });
    // A retry of the same assignment keeps the lease, or refreshes its paths.
    expect((await assign("lz-f0", "B")).paths).toEqual(["follow/**"]);
    expect((await assign("lz-f0", "B", ["follow/x.ts", "more/**"])).paths).toEqual(["follow/x.ts", "more/**"]);
    // A retry with paths another worker holds is refused like a new assignment.
    await assign("lz-f3", "D", ["mine/**"]);
    expect((await raw({ id: "lz-f0", worker: "B", body: "work on lz-f0", paths: ["mine/x"] })).status).toBe(409);
  });

  test("leases end on ack_result (acked) and on release_lease (released); done but unacknowledged still holds", async () => {
    await present("B", "C", "D");
    await assign("lz-r1", "B", ["rel/**"]);
    await finish("lz-r1", "B");
    // Done but not acknowledged: still leased.
    expect((await raw({ id: "lz-r2", worker: "C", body: "x", paths: ["rel/a"] })).data.conflicts[0]).toMatchObject({ ticket: "lz-r1", status: "done" });
    await tool("A", "ack_result", { id: "lz-r1" });
    expect((await api("GET", "/api/tickets/lz-r1")).ticket.paths).toEqual(["rel/**"]);
    expect((await sql`SELECT release_reason, released_by FROM ticket_leases WHERE ticket_id='lz-r1'`)[0])
      .toEqual({ release_reason: "acked", released_by: "A" });
    await assign("lz-r2", "C", ["rel/a"]);
    // release_lease: coordinator only; frees the paths before the ticket is acknowledged.
    expect((await tool("C", "release_lease", { id: "lz-r2" }, 403)).error).toBe("Coordinator only");
    await tool("B", "release_lease", { id: "lz-r2" }, 404);
    const released = await tool("A", "release_lease", { id: "lz-r2" });
    expect(released).toMatchObject({ id: "lz-r2", released: true,
      lease: { active: false, paths: ["rel/a"], reason: "released", released_by: "A", released_at: expect.any(String) } });
    expect((await tool("A", "release_lease", { id: "lz-r2" })).released).toBe(false);
    expect((await tool("A", "release_lease", { id: "lz-none" })).lease).toBeNull();
    await tool("A", "release_lease", { id: "lz-missing" }, 404);
    const [event] = (await api("GET", "/api/events?kind=lease_released&ticket_id=lz-r2")).events;
    expect(event).toMatchObject({ actor: "A", data: { ticket: "lz-r2", worker: "C", reason: "released" } });
    await assign("lz-r3", "D", ["rel/a"]);
  });

  test("dashboard: POST /api/tickets passes paths, a 409 carries conflicts and suggestion, GET /api/leases, the detail's lease", async () => {
    await present("B", "C", "D");
    // The operator assigns with paths from the dashboard.
    const created = await api("POST", "/api/tickets", { id: "lz-d1", worker: "B", body: "from the dashboard", paths: ["dash/**"] });
    expect(created.paths).toEqual(["dash/**"]);
    // An overlapping assignment from the dashboard: the same 409 body as /v1.
    const refused = await fetch(base + "/api/tickets", { method: "POST", headers: { cookie, "x-ticket-dashboard": "1",
      "content-type": "application/json" }, body: JSON.stringify({ id: "lz-d2", worker: "C", body: "x", paths: ["dash/app.js"] }) });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "paths leased by B (lz-d1)",
      conflicts: [{ actor: "B", ticket: "lz-d1", paths: ["dash/**"], status: "queued", repo: null, owner: "A" }],
      suggestion: expect.stringMatching(/^(assign to B as a follow-up \(it has \d+ waiting\)|split the ticket by files, or use a wip branch and a merge ticket)$/) });
    await api("POST", "/api/tickets", { id: "lz-d2", worker: "C", body: "x", paths: ["/abs"] }, 400);
    // Forced from the dashboard: audited with the operator as the actor.
    await api("POST", "/api/tickets", { id: "lz-d3", worker: "C", body: "x", paths: ["dash/app.js"], force: true });
    expect((await api("GET", "/api/events?kind=lease_forced&ticket_id=lz-d3")).events[0]).toMatchObject({ actor: "operator",
      data: { ticket: "lz-d3", worker: "C" } });
    // GET /api/leases: the active leases, oldest ticket first; dashboard session only.
    const leases = (await api("GET", "/api/leases")).leases as any[];
    expect(leases.filter(l => l.ticket.startsWith("lz-d"))).toEqual([
      { ticket: "lz-d1", actor: "B", paths: ["dash/**"], status: "queued", created_at: expect.any(String), repo: null, owner: "A" },
      { ticket: "lz-d3", actor: "C", paths: ["dash/app.js"], status: "queued", created_at: expect.any(String), repo: null, owner: "A" }]);
    expect((await fetch(base + "/api/leases")).status).toBe(401);
    // Ticket detail: paths and the lease, active then released; null without paths.
    expect((await api("GET", "/api/tickets/lz-d1")).ticket).toMatchObject({ paths: ["dash/**"],
      lease: { active: true, paths: ["dash/**"], created_at: expect.any(String), released_at: null, released_by: null, reason: null } });
    await tool("A", "release_lease", { id: "lz-d1" });
    expect((await api("GET", "/api/tickets/lz-d1")).ticket.lease).toMatchObject({ active: false, reason: "released", released_by: "A",
      released_at: expect.any(String) });
    expect((await api("GET", "/api/leases")).leases.some((l: any) => l.ticket === "lz-d1")).toBe(false);
    await api("POST", "/api/tickets", { id: "lz-d4", worker: "D", body: "no paths" });
    expect((await api("GET", "/api/tickets/lz-d4")).ticket).toMatchObject({ paths: null, lease: null });
  });

  test("retries: a forced retry with paths is audited; an acknowledged ticket's retry gets no check and no lease", async () => {
    await present("B", "C", "D");
    await assign("lz-g0", "B", ["retry/**"]);
    await assign("lz-g1", "C", ["other1/**"]);
    // A retry whose new paths overlap B's lease: refused, then forced and audited like a new assignment.
    expect((await raw({ id: "lz-g1", worker: "C", body: "work on lz-g1", paths: ["retry/a"] })).status).toBe(409);
    expect((await assign("lz-g1", "C", ["retry/a"], { force: true })).paths).toEqual(["retry/a"]);
    expect((await api("GET", "/api/events?kind=lease_forced&ticket_id=lz-g1")).events).toEqual([expect.objectContaining({ actor: "A",
      data: { ticket: "lz-g1", worker: "C", conflicts: [{ actor: "B", ticket: "lz-g0", paths: ["retry/**"], status: "queued", repo: null, owner: "A" }] } })]);
    // Acknowledged tickets: a retry with paths that overlap an active lease is answered as before.
    await assign("lz-g4", "C", ["hot/**"]);
    await assign("lz-g2", "D", ["acked/**"]);
    await finish("lz-g2", "D");
    await tool("A", "ack_result", { id: "lz-g2" });
    expect(await assign("lz-g2", "D", ["hot/x"])).toMatchObject({ id: "lz-g2", acknowledged: 1, paths: ["acked/**"] });
    expect((await sql`SELECT paths, release_reason FROM ticket_leases WHERE ticket_id='lz-g2'`)[0])
      .toEqual({ paths: ["acked/**"], release_reason: "acked" });
    // An acknowledged ticket that never had a lease gets none.
    await assign("lz-g5", "D");
    await finish("lz-g5", "D");
    await tool("A", "ack_result", { id: "lz-g5" });
    expect(await assign("lz-g5", "D", ["hot/y"], { force: true })).toMatchObject({ id: "lz-g5", paths: null });
    expect((await sql`SELECT count(*)::int AS n FROM ticket_leases WHERE ticket_id='lz-g5'`)[0].n).toBe(0);
    expect((await api("GET", "/api/events?kind=lease_forced&ticket_id=lz-g5")).events).toEqual([]);
  });

  test("dashboard: POST /api/tickets/:id/release-lease, the overview's leases and queue_depth, the lease events in /api/events", async () => {
    await present("B", "C", "D");
    await assign("lz-u1", "B", ["ui/**"]);
    await assign("lz-u2", "C", ["ui-other/**"]);
    // The overview's workers: the same leases and queue_depth as list_workers; the other fields are unchanged.
    const overview = await api("GET", "/api/overview");
    const listed = await workers();
    for (const id of ["B", "C", "D"]) {
      const worker = overview.workers.find((w: any) => w.id === id);
      expect({ id, leases: worker.leases, queue_depth: worker.queue_depth })
        .toEqual({ id, leases: listed[id].leases, queue_depth: listed[id].queue_depth });
    }
    expect(overview.workers.find((w: any) => w.id === "B").leases).toContainEqual({ ticket: "lz-u1", repo: null, paths: ["ui/**"], status: "queued" });
    // Release from the dashboard: session and CSRF header required.
    const post = (headers: Record<string, string>) => fetch(base + "/api/tickets/lz-u1/release-lease", { method: "POST", headers });
    expect((await post({ "x-ticket-dashboard": "1" })).status).toBe(401);
    expect((await post({ cookie })).status).toBe(403);
    const released = await api("POST", "/api/tickets/lz-u1/release-lease");
    expect(released).toEqual({ id: "lz-u1", released: true, lease: { active: false, paths: ["ui/**"], created_at: expect.any(String),
      released_at: expect.any(String), released_by: "operator", reason: "released" } });
    // Idempotent: already released, or no lease at all, is 200 with released false.
    expect(await api("POST", "/api/tickets/lz-u1/release-lease")).toMatchObject({ id: "lz-u1", released: false, lease: { released_by: "operator" } });
    await assign("lz-u3", "D");
    expect(await api("POST", "/api/tickets/lz-u3/release-lease")).toEqual({ id: "lz-u3", released: false, lease: null });
    await api("POST", "/api/tickets/lz-nope/release-lease", undefined, 404);
    expect((await api("GET", "/api/overview")).workers.find((w: any) => w.id === "B").leases.some((l: any) => l.ticket === "lz-u1")).toBe(false);
    // The activity API returns both lease events with their data.
    const [releasedEvent] = (await api("GET", "/api/events?kind=lease_released&ticket_id=lz-u1")).events;
    expect(releasedEvent).toMatchObject({ kind: "lease_released", actor: "operator", ticket_id: "lz-u1",
      data: { ticket: "lz-u1", worker: "B", reason: "released" } });
    await api("POST", "/api/tickets", { id: "lz-u4", worker: "D", body: "x", paths: ["ui-other/a"], force: true });
    const [forcedEvent] = (await api("GET", "/api/events?kind=lease_forced&ticket_id=lz-u4")).events;
    expect(forcedEvent).toMatchObject({ kind: "lease_forced", actor: "operator", ticket_id: "lz-u4",
      data: { ticket: "lz-u4", worker: "D", conflicts: [{ actor: "C", ticket: "lz-u2", paths: ["ui-other/**"], status: "queued", repo: null, owner: "A" }] } });
    expect((await api("GET", "/api/tickets/lz-u4")).events.map((e: any) => e.kind)).toEqual(["assigned", "lease_forced"]);
  });

  test("list_workers: leases and queue_depth per worker; the coordinator's tool list has release_lease", async () => {
    await present("B", "C", "D");
    await assign("lz-w1", "D", ["wl/**"]);
    const listed = await workers();
    expect(listed.D.leases).toContainEqual({ ticket: "lz-w1", repo: null, paths: ["wl/**"], status: "queued" });
    const [{ n }] = await sql`SELECT count(*)::int AS n FROM tickets WHERE worker='D' AND status='queued'`;
    expect(listed.D.queue_depth).toBe(n);
    expect(Array.isArray(listed.B.leases) && typeof listed.B.queue_depth === "number").toBe(true);
  });
});

describe("reassign_task and cancel_task (Goal 10)", () => {
  const assign = (id: string, worker: string, paths?: string[], extra: Record<string, unknown> = {}) =>
    tool("A", "assign_task", { id, worker, body: `work on ${id}`, ...(paths ? { paths } : {}), ...extra });
  const raw = async (actor: string, op: string, args: unknown) => {
    const r = await fetch(`${base}/v1/tools/${op}`, { method: "POST", body: JSON.stringify(args), headers: {
      authorization: "Bearer " + tokens[actor], "x-ticket-session": sessions[actor], "content-type": "application/json" } });
    return { status: r.status, data: await r.json() as any };
  };
  const lease = async (id: string) => (await sql`SELECT actor, paths, released_by, release_reason, released_at IS NULL AS active
    FROM ticket_leases WHERE ticket_id=${id}`)[0];
  /** Everything a watcher receives until it has been quiet for a while. */
  const drain = async (w: Watch) => {
    const got: any[] = [];
    while (true) { try { got.push(await w.next(400)); } catch { return got; } }
  };
  const TICKET_KEYS = ["acked_at", "acknowledged", "agent_session", "body", "claimed_at", "continue_note", "continue_of", "continued",
    "created_at", "effort", "finished_at", "goal", "goal_derived", "id", "model", "model_source", "paths", "result", "seq", "size", "status",
    "tier", "worker"];
  beforeAll(async () => {
    await sql`UPDATE tickets SET status='failed', result='cleared', finished_at=now(), acknowledged=true, acked_at=now()
      WHERE status IN ('queued','running')`;
    await sql`UPDATE ticket_leases SET released_at=now(), release_reason='released' WHERE released_at IS NULL`;
  });
  afterAll(async () => { await sql`UPDATE ticket_leases SET released_at=now(), release_reason='released' WHERE released_at IS NULL`; });

  test("migration 11: the status and release_reason checks accept cancelled", async () => {
    expect((await sql`SELECT max(version)::int AS v FROM schema_migrations`)[0].v).toBeGreaterThanOrEqual(11);
    expect(migrations.some(m => m.version === 11)).toBe(true);
    await expect(sql`INSERT INTO tickets(id,worker,body,status) VALUES ('g10-bad','B','x','stopped')`).rejects.toThrow();
  });

  test("reassign a queued ticket: the lease moves, the new worker is notified, the old one no longer sees it", async () => {
    await present("B", "C");
    // Earlier tests may leave pending messages and tickets that replay on connect.
    const b = await watch("B");
    await drain(b);
    await assign("g10-r1", "B", ["g10/r1/**"]);
    expect(await b.next()).toEqual({ id: "g10-r1", worker: "B", status: "queued", kind: "assigned" });
    const c = await watch("C");
    await drain(c);
    const moved = await tool("A", "reassign_task", { id: "g10-r1", worker: "C" });
    expect(Object.keys(moved).sort()).toEqual(TICKET_KEYS);
    expect(moved).toMatchObject({ id: "g10-r1", worker: "C", status: "queued", acknowledged: 0, paths: ["g10/r1/**"] });
    // Notified exactly like a new assignment.
    expect(await c.next()).toEqual({ id: "g10-r1", worker: "C", status: "queued", kind: "assigned" });
    expect(await drain(b)).toEqual([]);
    expect(await lease("g10-r1")).toEqual({ actor: "C", paths: ["g10/r1/**"], released_by: null, release_reason: null, active: true });
    expect((await tool("A", "list_workers")).workers.find((w: any) => w.id === "C").leases)
      .toContainEqual({ ticket: "g10-r1", repo: null, paths: ["g10/r1/**"], status: "queued" });
    // The old worker: not listed, not readable, not claimable; nothing replays on reconnect.
    expect((await tool("B", "list_tasks")).tasks.some((t: any) => t.id === "g10-r1")).toBe(false);
    await tool("B", "get_task", { id: "g10-r1" }, 404);
    await tool("B", "claim_task", { id: "g10-r1" }, 404);
    await b.close();
    const again = await watch("B");
    expect((await drain(again)).filter(e => e.id === "g10-r1")).toEqual([]);
    await again.close();
    // The event, then the new worker claims it.
    const events = await eventsFor("g10-r1");
    expect(events.map(e => e.kind)).toEqual(["assigned", "ticket_reassigned"]);
    expect(events[1]).toMatchObject({ actor: "A", ticket_id: "g10-r1", data: { ticket: "g10-r1", from: "B", to: "C", forced: false } });
    expect(await tool("C", "claim_task", { id: "g10-r1" })).toMatchObject({ claimed_now: true, status: "running" });
    await c.close();
    // A ticket without paths moves too, without a lease.
    await assign("g10-r2", "B");
    expect(await tool("A", "reassign_task", { id: "g10-r2", worker: "C" })).toMatchObject({ worker: "C", paths: null });
    expect(await lease("g10-r2")).toBeUndefined();
  });

  test("reassign refusals: running, done, cancelled, missing, same worker, bad arguments, workers", async () => {
    await present("B", "C");
    await assign("g10-x1", "B");
    await tool("B", "claim_task", { id: "g10-x1" });
    expect(await raw("A", "reassign_task", { id: "g10-x1", worker: "C" }))
      .toEqual({ status: 409, data: { error: "ticket g10-x1 is running; use Stop for a running ticket" } });
    await tool("B", "finish_task", { id: "g10-x1", status: "done", result: "ok" });
    expect((await raw("A", "reassign_task", { id: "g10-x1", worker: "C" })).data.error).toBe("ticket g10-x1 is done; use Stop for a running ticket");
    await tool("A", "ack_result", { id: "g10-x1" });
    await assign("g10-x2", "B");
    expect(await raw("A", "reassign_task", { id: "g10-x2", worker: "B" }))
      .toEqual({ status: 409, data: { error: "ticket g10-x2 is already assigned to B" } });
    expect((await raw("A", "reassign_task", { id: "g10-nope", worker: "C" })).status).toBe(404);
    for (const args of [{ id: "g10-x2", worker: "A" }, { id: "g10-x2", worker: "nobody" }, { id: "g10-x2" },
      { id: "g10-x2", worker: "C", force: "yes" }, { id: "bad id", worker: "C" }]) {
      expect({ args, status: (await raw("A", "reassign_task", args)).status }).toEqual({ args, status: 400 });
    }
    expect(await raw("B", "reassign_task", { id: "g10-x2", worker: "C" })).toEqual({ status: 403, data: { error: "Coordinator only" } });
    expect(await raw("B", "cancel_task", { id: "g10-x2", reason: "x" })).toEqual({ status: 403, data: { error: "Coordinator only" } });
    expect((await tool("A", "get_task", { id: "g10-x2" })).worker).toBe("B");
    expect((await eventsFor("g10-x2")).map(e => e.kind)).toEqual(["assigned"]);
  });

  test("an unavailable worker is a 409 unless forced; a forced reassign is audited", async () => {
    await present("B");
    await assign("g10-u1", "B");
    // D has no session in this test: offline.
    expect(await raw("A", "reassign_task", { id: "g10-u1", worker: "D" }))
      .toEqual({ status: 409, data: { error: "worker unavailable: offline" } });
    expect(await tool("A", "reassign_task", { id: "g10-u1", worker: "D", force: true })).toMatchObject({ worker: "D" });
    const events = await eventsFor("g10-u1");
    expect(events.map(e => [e.kind, e.data])).toEqual([
      ["assigned", { worker: "B", body: "work on g10-u1" }],
      ["ticket_reassigned", { ticket: "g10-u1", from: "B", to: "D", forced: true }],
      ["assign_forced", { worker: "D", reason: "offline", by: "A" }]]);
    // force:true with nothing to override is not "forced".
    await present("C");
    await tool("A", "reassign_task", { id: "g10-u1", worker: "C", force: true });
    expect((await eventsFor("g10-u1")).at(-1)!.data).toEqual({ ticket: "g10-u1", from: "D", to: "C", forced: false });
  });

  test("a lease conflict is a 409 with conflicts and suggestion; the holder may take it; force moves it and is audited", async () => {
    await present("B", "C", "D");
    await assign("g10-l0", "B", ["g10/lease/**"]);
    await assign("g10-l1", "C", ["g10/lease/a.ts"], { force: true });
    // Moving g10-l1 to D would overlap B's lease (g10-l0).
    const refused = await raw("A", "reassign_task", { id: "g10-l1", worker: "D" });
    expect(refused).toEqual({ status: 409, data: { error: "paths leased by B (g10-l0)",
      conflicts: [{ actor: "B", ticket: "g10-l0", paths: ["g10/lease/**"], status: "queued", repo: null, owner: "A" }],
      suggestion: expect.stringMatching(/^(assign to B as a follow-up \(it has \d+ waiting\)|split the ticket by files, or use a wip branch and a merge ticket)$/) } });
    expect(await lease("g10-l1")).toMatchObject({ actor: "C", active: true });
    expect((await tool("A", "get_task", { id: "g10-l1" })).worker).toBe("C");
    // To the holder: a follow-up, no audit.
    expect(await tool("A", "reassign_task", { id: "g10-l1", worker: "B" })).toMatchObject({ worker: "B", paths: ["g10/lease/a.ts"] });
    expect(await lease("g10-l1")).toMatchObject({ actor: "B", active: true });
    expect((await eventsFor("g10-l1")).at(-1)).toMatchObject({ kind: "ticket_reassigned", data: { from: "C", to: "B", forced: false } });
    // Moving g10-l0 away from B now overlaps g10-l1 (B's too, so B may keep both); to D it needs force.
    expect((await raw("A", "reassign_task", { id: "g10-l0", worker: "D" })).data.conflicts)
      .toEqual([{ actor: "B", ticket: "g10-l1", paths: ["g10/lease/a.ts"], status: "queued", repo: null, owner: "A" }]);
    expect(await tool("A", "reassign_task", { id: "g10-l0", worker: "D", force: true })).toMatchObject({ worker: "D" });
    expect(await lease("g10-l0")).toMatchObject({ actor: "D", active: true });
    const events = (await eventsFor("g10-l0")).slice(-2);
    expect(events.map(e => [e.kind, e.actor, e.data])).toEqual([
      ["ticket_reassigned", "A", { ticket: "g10-l0", from: "B", to: "D", forced: true }],
      ["lease_forced", "A", { ticket: "g10-l0", worker: "D", conflicts: [{ actor: "B", ticket: "g10-l1", paths: ["g10/lease/a.ts"], status: "queued", repo: null, owner: "A" }] }]]);
    // A released lease does not move and is not checked.
    await tool("A", "release_lease", { id: "g10-l1" });
    await tool("A", "reassign_task", { id: "g10-l1", worker: "C" });
    expect(await lease("g10-l1")).toMatchObject({ actor: "B", active: false, release_reason: "released" });
  });

  test("cancel a queued ticket: terminal, acknowledged, no result; the lease is released as cancelled", async () => {
    await present("B", "C");
    const a = await watch("A");
    await drain(a);
    await assign("g10-c1", "B", ["g10/cancel/**"]);
    const cancelled = await tool("A", "cancel_task", { id: "g10-c1", reason: "not needed any more" });
    expect(Object.keys(cancelled).sort()).toEqual(TICKET_KEYS);
    expect(cancelled).toMatchObject({ id: "g10-c1", worker: "B", status: "cancelled", result: null, acknowledged: 1,
      claimed_at: null, finished_at: expect.any(String), acked_at: expect.any(String), paths: ["g10/cancel/**"] });
    // No result event for the coordinator, and nothing to ack (no replay on reconnect either).
    expect(await drain(a)).toEqual([]);
    await a.close();
    const replay = await watch("A");
    expect((await drain(replay)).filter(e => e.id === "g10-c1")).toEqual([]);
    await replay.close();
    expect(await lease("g10-c1")).toEqual({ actor: "B", paths: ["g10/cancel/**"], released_by: "A", release_reason: "cancelled", active: false });
    expect((await api("GET", "/api/tickets/g10-c1")).ticket.lease).toMatchObject({ active: false, reason: "cancelled", released_by: "A" });
    const events = await eventsFor("g10-c1");
    expect(events.map(e => [e.kind, e.actor, e.data])).toEqual([
      ["assigned", "A", { worker: "B", body: "work on g10-c1", paths: ["g10/cancel/**"] }],
      ["ticket_cancelled", "A", { ticket: "g10-c1", worker: "B", reason: "not needed any more", by: "A" }],
      ["lease_released", "A", { ticket: "g10-c1", worker: "B", reason: "cancelled" }]]);
    // The paths are free again.
    await assign("g10-c2", "C", ["g10/cancel/x.ts"]);
    // The status filter and the overview counts.
    expect((await api("GET", "/api/tickets?status=cancelled")).tickets.some((t: any) => t.id === "g10-c1")).toBe(true);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const [{ n }] = await sql`SELECT count(*)::int AS n FROM tickets WHERE status='cancelled' AND finished_at >= ${today}`;
    expect(n).toBeGreaterThanOrEqual(1);
    expect((await api("GET", "/api/overview")).counts.cancelled_today).toBe(n);
    expect((await api("GET", "/api/tickets?status=awaiting_ack")).tickets.some((t: any) => t.id === "g10-c1")).toBe(false);
    // Reasons: 1..500 characters of text.
    for (const args of [{ id: "g10-c2" }, { id: "g10-c2", reason: "" }, { id: "g10-c2", reason: "  " }, { id: "g10-c2", reason: "x".repeat(501) },
      { id: "g10-c2", reason: 5 }]) {
      expect({ args, status: (await raw("A", "cancel_task", args)).status }).toEqual({ args, status: 400 });
    }
    expect((await raw("A", "cancel_task", { id: "g10-nope", reason: "x" })).status).toBe(404);
    expect((await tool("A", "cancel_task", { id: "g10-c2", reason: "é".repeat(500) })).status).toBe("cancelled");
  });

  test("a cancelled ticket stays cancelled", async () => {
    await present("B", "C");
    await assign("g10-s1", "B");
    await tool("A", "cancel_task", { id: "g10-s1", reason: "dropped" });
    const stays = "ticket g10-s1 is cancelled; use Stop for a running ticket";
    expect(await raw("A", "cancel_task", { id: "g10-s1", reason: "again" })).toEqual({ status: 409, data: { error: stays } });
    expect(await raw("A", "reassign_task", { id: "g10-s1", worker: "C" })).toEqual({ status: 409, data: { error: stays } });
    expect(await tool("B", "claim_task", { id: "g10-s1" })).toEqual({ claimed_now: false, status: "cancelled", run: null });
    expect((await raw("B", "finish_task", { id: "g10-s1", status: "done", result: "x" })).status).toBe(409);
    expect((await raw("A", "ack_result", { id: "g10-s1" })).status).toBe(409);
    // A retry of the original assignment answers with the cancelled ticket; it does not come back.
    expect(await assign("g10-s1", "B")).toMatchObject({ status: "cancelled", acknowledged: 1 });
    expect((await api("POST", `/api/workers/B/stop`, { ticket_id: "g10-s1" }, 409)).error).toBe("That ticket is not running on this worker");
    const b = await watch("B");
    expect((await drain(b)).filter(e => e.id === "g10-s1")).toEqual([]);
    await b.close();
    expect(await tool("A", "get_task", { id: "g10-s1" })).toMatchObject({ status: "cancelled", worker: "B", result: null });
    expect((await eventsFor("g10-s1")).map(e => e.kind)).toEqual(["assigned", "ticket_cancelled"]);
  });

  test("races with claim_task: only one wins", async () => {
    await present("B", "C");
    const outcomes = new Set<string>();
    for (let i = 0; i < 12; i++) {
      const id = `g10-race-c${i}`;
      await assign(id, "B", [`g10/race/c${i}`]);
      const [claim, cancel] = await Promise.all([raw("B", "claim_task", { id }), raw("A", "cancel_task", { id, reason: "race" })]);
      const [row] = await sql`SELECT status FROM tickets WHERE id=${id}`;
      if (claim.data.claimed_now) {
        expect(cancel).toEqual({ status: 409, data: { error: `ticket ${id} is running; use Stop for a running ticket` } });
        expect(row.status).toBe("running");
        expect(await lease(id)).toMatchObject({ active: true });
        outcomes.add("claim");
      } else {
        expect({ claim, cancel: cancel.status }).toEqual({ claim: { status: 200, data: { claimed_now: false, status: "cancelled", run: null } }, cancel: 200 });
        expect(row.status).toBe("cancelled");
        outcomes.add("cancel");
      }
    }
    for (let i = 0; i < 12; i++) {
      const id = `g10-race-r${i}`;
      await assign(id, "B");
      const [claim, reassign] = await Promise.all([raw("B", "claim_task", { id }), raw("A", "reassign_task", { id, worker: "C" })]);
      const [row] = await sql`SELECT status, worker FROM tickets WHERE id=${id}`;
      if (claim.status === 200 && claim.data.claimed_now) {
        expect(reassign).toEqual({ status: 409, data: { error: `ticket ${id} is running; use Stop for a running ticket` } });
        expect(row).toEqual({ status: "running", worker: "B" });
      } else {
        expect({ claim: claim.status, reassign: reassign.status }).toEqual({ claim: 404, reassign: 200 });
        expect(row).toEqual({ status: "queued", worker: "C" });
      }
    }
    // Both orders are possible; at least one race finished (the assertions above check each).
    expect(outcomes.size).toBeGreaterThan(0);
  });

  test("Code Mode: both run in the batch transaction", async () => {
    await present("B", "C");
    await assign("g10-m1", "B");
    await assign("g10-m2", "B");
    const r = await raw("A", "execute", { code: 'ticket.call("reassign_task", {id: "g10-m1", worker: "C"}); '
      + 'ticket.call("cancel_task", {id: "g10-m2", reason: "batch"}); ticket.call("get_task", {id: "g10-m1"}).worker' });
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.data)).toContain("C");
    expect((await tool("A", "get_task", { id: "g10-m2" })).status).toBe("cancelled");
    // A failing call rolls the whole batch back.
    await assign("g10-m3", "B");
    const failed = await raw("A", "execute", { code: 'ticket.call("cancel_task", {id: "g10-m3", reason: "x"}); '
      + 'ticket.call("cancel_task", {id: "g10-m2", reason: "y"})' });
    expect(failed.status).toBe(409);
    expect((await tool("A", "get_task", { id: "g10-m3" })).status).toBe("queued");
    expect((await raw("B", "execute", { code: 'ticket.call("cancel_task", {id: "g10-m3", reason: "x"})' })).status).toBe(400);
  });

  test("dashboard: POST /api/tickets/:id/reassign and /cancel, by the operator", async () => {
    await present("B", "C");
    await assign("g10-d1", "B", ["g10/dash/**"]);
    await assign("g10-d2", "B");
    for (const path of ["/api/tickets/g10-d1/reassign", "/api/tickets/g10-d1/cancel"]) {
      const post = (headers: Record<string, string>) => fetch(base + path, { method: "POST",
        headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ worker: "C", reason: "x" }) });
      expect((await post({ "x-ticket-dashboard": "1" })).status).toBe(401);
      expect((await post({ cookie })).status).toBe(403);
      const bad = await fetch(base + path, { method: "POST", headers: { cookie, "x-ticket-dashboard": "1" }, body: "nope" });
      expect(bad.status).toBe(400);
    }
    // Reassign: the ticket, as the tool returns it.
    const moved = await api("POST", "/api/tickets/g10-d1/reassign", { worker: "C" });
    expect(Object.keys(moved).sort()).toEqual(TICKET_KEYS);
    expect(moved).toMatchObject({ id: "g10-d1", worker: "C", status: "queued", paths: ["g10/dash/**"] });
    expect((await eventsFor("g10-d1")).at(-1)).toMatchObject({ kind: "ticket_reassigned", actor: "operator",
      data: { ticket: "g10-d1", from: "B", to: "C", forced: false } });
    // Errors: {error}, plus conflicts and suggestion for a lease conflict.
    expect(await api("POST", "/api/tickets/g10-d1/reassign", { worker: "D" }, 409)).toEqual({ error: "worker unavailable: offline" });
    await api("POST", "/api/tickets/g10-d1/reassign", { worker: "D", force: true });
    expect((await eventsFor("g10-d1")).slice(-2).map(e => [e.kind, e.actor, e.data])).toEqual([
      ["ticket_reassigned", "operator", { ticket: "g10-d1", from: "C", to: "D", forced: true }],
      ["assign_forced", "operator", { worker: "D", reason: "offline", by: "operator" }]]);
    await assign("g10-d3", "B", ["g10/dash/x"], { force: true });
    const conflict = await api("POST", "/api/tickets/g10-d3/reassign", { worker: "C" }, 409);
    expect(Object.keys(conflict).sort()).toEqual(["conflicts", "error", "suggestion"]);
    expect(conflict.conflicts).toEqual([{ actor: "D", ticket: "g10-d1", paths: ["g10/dash/**"], status: "queued", repo: null, owner: "A" }]);
    await api("POST", "/api/tickets/g10-d2/reassign", {}, 400);
    await api("POST", "/api/tickets/g10-d2/reassign", { worker: "C", force: 1 }, 400);
    await api("POST", "/api/tickets/g10-nope/reassign", { worker: "C" }, 404);
    // Cancel: the ticket; the lease released by the operator.
    const cancelled = await api("POST", "/api/tickets/g10-d1/cancel", { reason: "operator changed plans" });
    expect(Object.keys(cancelled).sort()).toEqual(TICKET_KEYS);
    expect(cancelled).toMatchObject({ id: "g10-d1", worker: "D", status: "cancelled", acknowledged: 1, result: null });
    expect((await eventsFor("g10-d1")).slice(-2).map(e => [e.kind, e.actor, e.data])).toEqual([
      ["ticket_cancelled", "operator", { ticket: "g10-d1", worker: "D", reason: "operator changed plans", by: "operator" }],
      ["lease_released", "operator", { ticket: "g10-d1", worker: "D", reason: "cancelled" }]]);
    expect((await api("GET", "/api/tickets/g10-d1")).ticket.lease).toMatchObject({ active: false, released_by: "operator", reason: "cancelled" });
    expect(await api("POST", "/api/tickets/g10-d1/cancel", { reason: "again" }, 409))
      .toEqual({ error: "ticket g10-d1 is cancelled; use Stop for a running ticket" });
    await api("POST", "/api/tickets/g10-d2/cancel", {}, 400);
    await api("POST", "/api/tickets/g10-d2/cancel", { reason: "x".repeat(501) }, 400);
    await tool("B", "claim_task", { id: "g10-d2" });
    expect(await api("POST", "/api/tickets/g10-d2/cancel", { reason: "x" }, 409))
      .toEqual({ error: "ticket g10-d2 is running; use Stop for a running ticket" });
    expect(await api("POST", "/api/tickets/g10-d2/reassign", { worker: "C" }, 409))
      .toEqual({ error: "ticket g10-d2 is running; use Stop for a running ticket" });
  });
});

describe("continue_of over /v1 (Goal 15)", () => {
  test("set_session, the claim's run.continue and finish_task's continued through /v1/tools", async () => {
    await present("B", "C");
    await tool("A", "assign_task", { id: "g15-v1-a", worker: "B", body: "first", force: true });
    expect((await tool("B", "claim_task", { id: "g15-v1-a" })).claimed_now).toBe(true);
    expect(await tool("B", "set_session", { id: "g15-v1-a", session: "thread-1" })).toEqual({ id: "g15-v1-a", session: "thread-1" });
    // Another worker's ticket is hidden (404, as an unknown one); the coordinator has no set_session (403).
    expect(await tool("C", "set_session", { id: "g15-v1-a", session: "x" }, 404))
      .toEqual(await tool("C", "set_session", { id: "g15-v1-none", session: "x" }, 404));
    await tool("A", "set_session", { id: "g15-v1-a", session: "x" }, 403);
    await tool("B", "set_session", { id: "g15-v1-a", session: "-x" }, 400);
    await tool("B", "finish_task", { id: "g15-v1-a", status: "done", result: "r1" });
    await tool("B", "set_session", { id: "g15-v1-a", session: "late" }, 409);
    await tool("A", "assign_task", { id: "g15-v1-b", worker: "B", body: "second", force: true, continue_of: "g15-v1-b" }, 400);
    await tool("A", "assign_task", { id: "g15-v1-b", worker: "B", body: "second", force: true, continue_of: "g15-v1-a" });
    // No "ticket-model" capability: the run carries only continue.
    expect((await tool("B", "claim_task", { id: "g15-v1-b" })).run)
      .toEqual({ continue: { of: "g15-v1-a", session: "thread-1", previous_status: "done", previous_result: "r1" } });
    expect(await tool("B", "finish_task", { id: "g15-v1-b", status: "done", result: "r2", continued: "resumed" }))
      .toMatchObject({ id: "g15-v1-b", continue_of: "g15-v1-a", continued: "resumed", continue_note: null });
  });
});
