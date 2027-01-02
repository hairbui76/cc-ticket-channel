// The web chat's broker half (ts/chats.ts): who may write an answer, whose chat it is, what happens when a
// worker or the broker goes away in the middle, and the switch. Real Broker, Chats and Dashboard on a
// throwaway PostgreSQL database, with fake sockets and a clock the tests move themselves.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth, provision } from "./auth";
import { Chats } from "./chats";
import { Broker, type Watcher } from "./core";
import { Dashboard } from "./dashboard";
import { connect, migrate, type Sql } from "./db";
import { PasswordLimiter } from "./password-limiter";
import { createTestDatabase, dropTestDatabase, signInDashboard, waitFor } from "./testing";
import { FAKE_MODELS } from "./testing/fake-chat-worker";

const dir = mkdtempSync(join(tmpdir(), "ticket-chats-"));
let dbUrl = "", sql: Sql, auth: Auth, broker: Broker, chats: Chats, ahead = 0;
const GRACE = 15_000;
const now = () => Date.now() + ahead;
const OTHER_TOKEN = "another-admin-token-".padEnd(48, "1");
const LANE = ["web-chat", "web-chat-lane.2"];

type Socket = { data: Watcher; readyState: number; sent: any[] };
/** A worker process with its socket open, through the broker's own connect path. */
async function worker(actor: string, capabilities = LANE, session = crypto.randomUUID() as string): Promise<Socket> {
  await sql`DELETE FROM actor_sessions WHERE actor = ${actor} AND session_id <> ${session}`;
  await broker.pin(actor, session, "claude");
  const ws = { data: { actor, session, client: "claude-worker", account: null, capabilities: new Set(capabilities), sent: new Set<number>(),
    replaying: true, backlog: [] } as Watcher, readyState: 1, sent: [] as any[],
    send(text: string) { this.sent.push(JSON.parse(text)); return text.length; }, close() { this.readyState = 3; } };
  await broker.reportModelConfig(actor, { current: { model: "claude-opus-5-6", effort: "high" }, models: FAKE_MODELS, applies: "next_turn",
    applied_request_id: null, observed_at: new Date().toISOString() }, session);
  await broker.opened(ws as any);
  await idle();
  return ws;
}
async function drop(ws: Socket) { ws.readyState = 3; await broker.closed(ws as any); }
const pushes = (ws: Socket, kind: string) => ws.sent.filter(event => event.kind === kind);
const usage = (ws: Socket, used_percent: number, resets_at: string) => broker.reportUsage(ws.data.actor, { observed_at: new Date().toISOString(),
  data: { source: "claude-statusline", plan: null, spend: null, tokens: null,
    windows: [{ id: "five_hour", label: "5h", used_percent, resets_at, window_minutes: 300 }] } } as any, ws.data.session);

/** Everything queued is written and nobody is being looked for. */
async function idle() {
  for (let i = 0; i < 3; i++) { await chats.settled(); await broker.queue.run("test_idle", "test", async () => {}); }
}
async function pass(ms: number) { ahead += ms; chats.tick(); await idle(); chats.wake(); await idle(); }
async function start(text: string, who?: unknown, owner = "admin") {
  const { chat } = await chats.create(owner, { text, who });
  await idle();
  return chat.id;
}
const last = async (chat: string, owner = "admin") => (await chats.read(owner, chat)).messages.at(-1)!;
const turnOf = async (chat: string) => (await sql`SELECT turn FROM chat_messages WHERE chat = ${chat} AND state = 'writing'`)[0]?.turn as string;
const say = (ws: Socket, turn: string, offset: number, text: string) => chats.delta(ws.data.actor, ws.data.session, turn, { offset, text });
const finish = (ws: Socket, turn: string, length: number, more: object = {}) =>
  chats.end(ws.data.actor, ws.data.session, turn, { state: "done", length, session_id: `s-${ws.data.actor}`, ...more });
async function status(run: () => unknown) {
  try { await run(); } catch (error) { return (error as { status?: number }).status ?? String(error); }
  return 200;
}

beforeAll(async () => {
  provision(join(dir, "keys"), ["B", "C"], false);
  auth = new Auth(join(dir, "keys"));
  dbUrl = await createTestDatabase("chats");
  sql = connect(dbUrl, 10);
  await migrate(sql);
  broker = new Broker(sql, auth);
});
beforeEach(async () => {
  ahead = 0;
  chats = new Chats(broker, { now, graceMs: GRACE, tickMs: 0 });
  await chats.start();
  await chats.setSettings({ enabled: true }, "admin");
});
afterEach(async () => {
  for (const ws of [...broker.connected.values()]) if (ws) await drop(ws as any);
  await idle();
  chats.stop();
  await broker.settle();
  await sql`DELETE FROM chats`;
  await sql`DELETE FROM actor_usage`;
});
afterAll(async () => {
  await broker?.settle();
  await sql?.close();
  if (dbUrl) await dropTestDatabase(dbUrl);
  rmSync(dir, { recursive: true, force: true });
});

test("only the process a turn runs on may read, write or end it", async () => {
  const b = await worker("B");
  const chat = await start("hello", { level: "named", worker: "B" }), turn = await turnOf(chat);
  const c = await worker("C");
  expect(pushes(b, "chat_turn").map(push => push.turn)).toEqual([turn]);
  expect(pushes(c, "chat_turn")).toEqual([]);

  expect(await status(() => say(c, turn, 0, "forged"))).toBe(409);
  expect(await status(() => finish(c, turn, 0))).toBe(409);
  expect(await status(() => chats.question("C", c.data.session, turn))).toBe(409);
  expect(await status(() => chats.transcript("C", c.data.session, turn))).toBe(409);
  // The right worker ID, but not the process behind its socket.
  expect(await status(() => chats.delta("B", crypto.randomUUID(), turn, { offset: 0, text: "forged" }))).toBe(503);

  expect(say(b, turn, 0, "mine")).toEqual({ offset: 4 });
  expect(await finish(b, turn, 4)).toEqual({ ended: true, state: "done" });
  // Over: nobody writes to it any more, and only its own worker learns how it ended.
  expect(await status(() => say(b, turn, 4, " more"))).toBe(409);
  expect(await status(() => finish(c, turn, 4))).toBe(409);
  expect(await last(chat)).toMatchObject({ text: "mine", state: "done", worker: "B" });
});

test("offsets: a gap, a repeat and another text never spoil the answer", async () => {
  const b = await worker("B");
  const chat = await start("hello"), turn = await turnOf(chat);
  expect(say(b, turn, 0, "one ")).toEqual({ offset: 4 });
  expect(say(b, turn, 8, "three")).toEqual({ offset: 4 }); // "two " is missing: refused, go on from 4
  expect(say(b, turn, 2, "e two ")).toEqual({ offset: 8 }); // overlaps
  expect(say(b, turn, 4, "tw")).toEqual({ offset: 8 }); // a late repeat shortens nothing
  expect(say(b, turn, 4, "TWO ")).toEqual({ offset: 0 }); // another text than the one held: start over
  expect(await finish(b, turn, 13)).toEqual({ ended: false, offset: 8 });
  expect((await last(chat)).state).toBe("writing");
  expect(say(b, turn, 8, "three")).toEqual({ offset: 13 });
  expect(await finish(b, turn, 13)).toEqual({ ended: true, state: "done" });
  expect(await finish(b, turn, 13)).toEqual({ ended: true, state: "done" }); // its reply was lost
  expect(await last(chat)).toMatchObject({ text: "one two three", state: "done" });

  await chats.post("admin", chat, { text: "again" });
  await idle();
  const second = await turnOf(chat);
  say(b, second, 0, "first try");
  expect(say(b, second, 0, "fresh")).toEqual({ offset: 5 });
  await finish(b, second, 5);
  expect((await last(chat)).text).toBe("fresh");
});

test("a broker restart in the middle: the same turn goes on from the stored text, or to somebody else", async () => {
  let b = await worker("B");
  const chat = await start("hello"), turn = await turnOf(chat);
  say(b, turn, 0, "stored");
  await pass(5_000);
  say(b, turn, 6, " not stored yet");
  // The broker dies: no end of anything, no last store.
  const restart = async () => {
    (chats as any).closed = true;
    for (const off of (chats as any).unhook) off();
    for (const ws of [...broker.connected.values()]) if (ws) await drop(ws as any);
    chats = new Chats(broker, { now, graceMs: GRACE, tickMs: 0 });
    await chats.start();
  };
  await restart();
  const session = b.data.session;
  b = await worker("B", LANE, session);
  expect(pushes(b, "chat_turn")).toMatchObject([{ turn, chat, offset: 6 }]);
  expect(say(b, turn, 6, " and more")).toEqual({ offset: 15 });
  await pass(5_000);

  await restart();
  const c = await worker("C");
  await pass(GRACE - 1_000);
  expect(pushes(c, "chat_turn")).toEqual([]);
  await pass(2_000);
  expect(pushes(c, "chat_turn")).toMatchObject([{ chat, session_id: null, transcript: true, offset: 0 }]);
  const { messages } = await chats.read("admin", chat);
  expect(messages.map((m: any) => [m.role, m.state, m.worker, m.text])).toEqual([["user", "done", null, "hello"],
    ["assistant", "failed", "B", "stored and more"], ["notice", "done", null, "B went offline. C continues from this conversation."],
    ["assistant", "writing", "C", ""]]);
});

test("a lost worker is replaced for Auto, never for a named worker, which goes on when it is back", async () => {
  const b = await worker("B");
  const auto = await start("auto"), named = await start("named", { level: "named", worker: "B" });
  for (const chat of [auto, named]) { const turn = await turnOf(chat); say(b, turn, 0, "ok"); await finish(b, turn, 2); }
  const c = await worker("C");
  const reset = new Date(Date.now() + 3_600_000).toISOString();
  await usage(b, 100, reset);
  for (const chat of [auto, named]) await chats.post("admin", chat, { text: "next" });
  await idle();

  expect(await last(auto)).toMatchObject({ state: "writing", worker: "C" });
  const [push] = pushes(c, "chat_turn");
  expect(push).toMatchObject({ chat: auto, session_id: null, transcript: true });
  expect((await chats.transcript("C", c.data.session, push.turn)).messages).toEqual([{ role: "user", text: "auto" }, { role: "assistant", text: "ok" }]);
  expect(pushes(b, "chat_close")).toEqual([{ kind: "chat_close", chat: auto }]);
  expect(await last(named)).toMatchObject({ state: "waiting", worker: null,
    wait: { reason: "worker", worker: "B", state: "quota", until: reset, choose: true } });

  await usage(b, 5, reset);
  chats.wake();
  await idle();
  expect(await last(named)).toMatchObject({ state: "writing", worker: "B" });
  // Its own session again, and no transcript: nothing was lost.
  expect(pushes(b, "chat_turn").at(-1)).toMatchObject({ chat: named, session_id: "s-B", transcript: false });
  expect(pushes(c, "chat_turn").length).toBe(1);
});

test("one answer per chat, and never more than the lane takes", async () => {
  const b = await worker("B", ["web-chat", "web-chat-lane.1"]);
  const [one, two] = await Promise.all([start("one"), start("two")]);
  await Promise.all([chats.post("admin", one, { text: "one more" }), chats.post("admin", two, { text: "two more" })]);
  await idle();
  for (let answered = 1; answered <= 4; answered++) {
    const writing = await sql`SELECT chat, turn FROM chat_messages WHERE state = 'writing'`;
    expect(writing.length).toBe(1);
    expect(pushes(b, "chat_turn").length).toBe(answered);
    await finish(b, writing[0].turn, 0);
    await idle();
  }
  expect((await sql`SELECT state FROM chat_messages WHERE role = 'assistant'`).map((row: any) => row.state)).toEqual(Array(4).fill("done"));
});

test("a stop that races with the end leaves one ended answer and a chat that goes on", async () => {
  const b = await worker("B");
  for (const order of ["stop first", "end first"]) {
    const chat = await start(order), turn = await turnOf(chat);
    say(b, turn, 0, "text");
    const stop = () => chats.stopAnswer("admin", chat, {}), end = () => finish(b, turn, 4);
    const [, ended] = await Promise.all(order === "stop first" ? [stop(), end()] : [end(), stop()].reverse()) as [unknown, any];
    expect(ended).toEqual({ ended: true, state: "done" });
    await pass(60_000); // past the stop's deadline
    expect(await last(chat)).toMatchObject({ state: "done", text: "text" });
    await chats.post("admin", chat, { text: "next" });
    await idle();
    expect(pushes(b, "chat_turn").at(-1)).toMatchObject({ chat, session_id: "s-B" });
    await finish(b, await turnOf(chat), 0);
  }

  // A worker that does not react: the broker ends the answer, and the worker's late end changes nothing.
  const chat = await start("deaf"), turn = await turnOf(chat);
  say(b, turn, 0, "text");
  await chats.stopAnswer("admin", chat, {});
  expect(pushes(b, "chat_stop").at(-1)).toEqual({ kind: "chat_stop", turn });
  expect(say(b, turn, 4, "!")).toEqual({ offset: 5, stop: true });
  await pass(8_000);
  expect(await last(chat)).toMatchObject({ state: "stopped", text: "text!" });
  expect(await finish(b, turn, 5)).toEqual({ ended: true, state: "stopped" });
});

test("a hand-over keeps the order of the questions, and a stop or the switch that meets it wins", async () => {
  const b = await worker("B");
  const away = (turn: string, length: number) => finish(b, turn, length, { state: "unavailable", session_id: null });
  const states = async (chat: string) => (await sql`SELECT state FROM chat_messages WHERE chat = ${chat} AND role = 'assistant' ORDER BY number`)
    .map((row: any) => row.state);

  // The first question goes to the next worker before the second one that was already waiting.
  const chat = await start("one"), turn = await turnOf(chat);
  await chats.post("admin", chat, { text: "two" });
  say(b, turn, 0, "half");
  const shown = (await chats.read("admin", chat)).messages.find((message: any) => message.state === "writing")!.id;
  await away(turn, 4);
  const c = await worker("C");
  await pass(1000);
  const next = await turnOf(chat);
  expect(await chats.question("C", c.data.session, next)).toMatchObject({ text: "one" });
  expect(await states(chat)).toEqual(["failed", "writing", "waiting"]);
  // The page still shows the row it knew: its stop means the answer that took its place.
  await chats.stopAnswer("admin", chat, { message: shown });
  expect(pushes(c, "chat_stop")).toEqual([{ kind: "chat_stop", turn: next }]);
  await finish(c, next, 0, { state: "stopped" });
  await drop(c);
  await chats.remove("admin", chat);
  await pass(60_000);

  // Each of them committed right before a hand-over that is already in the queue.
  for (const [by, run] of [["stop", (id: string) => chats.stopAnswer("admin", id, {})],
    ["switch", () => chats.setSettings({ enabled: false }, "admin")]] as const) {
    const id = await start(by), writing = await turnOf(id);
    say(b, writing, 0, "half");
    await Promise.all([run(id), away(writing, 4)]);
    await pass(60_000);
    expect({ by, states: await states(id) }).toEqual({ by, states: by === "stop" ? ["stopped"] : ["failed", "stopped"] });
  }
});

test("a chat belongs to its admin: for another one every route and the live text do not exist", async () => {
  const b = await worker("B");
  const dashboard = new Dashboard(broker, new PasswordLimiter(), false, undefined, { chats } as any);
  const server = { timeout() {} } as any;
  const cookies = { mine: await signInDashboard(dashboard, auth, sql, server),
    other: await signInDashboard(dashboard, auth, sql, server, OTHER_TOKEN, "other") };
  // Signing in loaded one admin at a time; both, as serve loads them.
  auth.applyIdentities((await sql`SELECT id, role, label, key_digest, password_changed_at FROM identities`).map((row: any) =>
    ({ ...row, revoked_at: null, has_password: true, password_changed_at: row.password_changed_at.toISOString() })), new Set());
  const api = async (cookie: string, method: string, path: string, body?: unknown, csrf = true) => {
    const request = new Request(`http://x/api${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      headers: { cookie, "content-type": "application/json", ...(csrf ? { "x-ticket-dashboard": "1" } : {}) } });
    return (await dashboard.handle(request, new URL(request.url), server))!;
  };
  const heard = { mine: "", other: "" }, readers: ReadableStreamDefaultReader[] = [];
  for (const who of ["mine", "other"] as const) {
    const reader = (await api(cookies[who], "GET", "/stream")).body!.getReader() as ReadableStreamDefaultReader<Uint8Array>;
    readers.push(reader);
    void (async () => { for (;;) { const { value, done } = await reader.read(); if (done) return; heard[who] += new TextDecoder().decode(value); } })();
  }
  const created = await api(cookies.mine, "POST", "/chats", { text: "my secret" });
  expect(created.status).toBe(200);
  const id = (await created.json() as any).chat.id as string;
  await idle();
  say(b, await turnOf(id), 0, "a secret answer");
  await waitFor(() => heard.mine.includes("a secret answer"), "the owner's page hears the text");
  // The other page is alive and was told of everything else, but not of this chat.
  broker.streamChat("other", { type: "changed", chat: "end-of-test" });
  await waitFor(() => heard.other.includes("end-of-test"), "the other page's stream");
  expect(heard.other).not.toContain(id);

  const before = await chats.read("admin", id);
  for (const [method, path, body] of [["GET", "", undefined], ["PATCH", "", { title: "x" }], ["DELETE", "", undefined], ["POST", "/messages", { text: "x" }],
    ["POST", "/stop", {}], ["POST", "/retry", {}], ["POST", "/edit", { text: "x" }]] as const) {
    expect([method, path, (await api(cookies.other, method, `/chats/${id}${path}`, body)).status]).toEqual([method, path, 404]);
  }
  expect((await (await api(cookies.other, "GET", "/chats?q=secret")).json() as any).chats).toEqual([]);
  expect((await (await api(cookies.mine, "GET", "/chats?q=secret")).json() as any).chats.length).toBe(1);
  expect(await chats.read("admin", id)).toEqual(before);
  expect((await api("", "GET", `/chats/${id}`)).status).toBe(401);
  expect((await api(cookies.mine, "POST", `/chats/${id}/stop`, {}, false)).status).toBe(403);
  await Promise.all(readers.map(reader => reader.cancel()));
});

test("a deleted chat ends its answer, is gone at once, and its rows go after 7 days", async () => {
  const b = await worker("B");
  const chat = await start("delete me"), turn = await turnOf(chat), kept = await start("keep me");
  say(b, turn, 0, "half");
  await chats.remove("admin", chat);
  expect(pushes(b, "chat_stop")).toEqual([{ kind: "chat_stop", turn }]);
  expect(await status(() => chats.read("admin", chat))).toBe(404);
  expect((await chats.list("admin", { limit: 10 })).chats.map((row: any) => row.id)).toEqual([kept]);
  expect(await finish(b, turn, 4, { state: "stopped" })).toEqual({ ended: true, state: "stopped" });

  const rows = async () => (await sql`SELECT count(*)::int AS n FROM chat_messages WHERE chat = ${chat}`)[0].n;
  ahead = 7 * 86_400_000 - 60_000;
  await chats.purge();
  expect(await rows()).toBe(2);
  ahead = 7 * 86_400_000 + 60_000;
  await chats.purge();
  expect(await rows()).toBe(0);
  expect((await sql`SELECT id FROM chats`).map((row: any) => row.id)).toEqual([kept]);
});

test("switched off, nothing exists and no worker hears of it; switching off ends what runs", async () => {
  const b = await worker("B");
  const chat = await start("hello"), turn = await turnOf(chat);
  say(b, turn, 0, "half");
  await chats.post("admin", chat, { text: "waits" });
  await chats.setSettings({ enabled: false }, "admin");
  await idle();
  expect((await sql`SELECT role, state, text FROM chat_messages ORDER BY number`).map((row: any) => [row.role, row.state, row.text])).toEqual([
    ["user", "done", "hello"], ["assistant", "stopped", "half"], ["user", "done", "waits"], ["assistant", "stopped", ""]]);
  const quiet = b.sent.length;
  for (const run of [() => chats.list("admin", { limit: 1 }), () => chats.read("admin", chat), () => chats.create("admin", { text: "x" }),
    () => chats.post("admin", chat, { text: "x" }), () => chats.stopAnswer("admin", chat, {}), () => chats.retry("admin", chat),
    () => chats.edit("admin", chat, { text: "x" }), () => chats.update("admin", chat, { title: "x" }), () => chats.remove("admin", chat),
    () => chats.workers(), () => say(b, turn, 4, "!"), () => finish(b, turn, 4)]) expect(await status(run)).toBe(404);

  // Also for an answer that waits in the database, and for a worker that connects meanwhile.
  await sql`UPDATE chat_messages SET state = 'waiting', turn = gen_random_uuid() WHERE number = 4`;
  const c = await worker("C");
  await pass(60_000);
  expect(c.sent.filter(event => String(event.kind).startsWith("chat_"))).toEqual([]);
  expect(b.sent.length).toBe(quiet);
});
