// The notifier rules against an in-process broker on a throwaway PostgreSQL database, with an
// injected clock and a recording deliver. Nothing here talks to Telegram.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth, provision } from "./auth";
import { Broker } from "./core";
import { connect, migrate, type Sql } from "./db";
import {
  DEFAULT_NOTIFY_SETTINGS, EVENT_SEVERITIES, NOTICE_MAX, NOTIFY_EVENTS, Notifier, OWN_EVENT_RETRY_MS, OWN_EVENT_TIMEOUT_MS, type Notice, type NotifySettings, compose, firstLine, joinNotifySettings, normalizeNotifySettings, redact, splitNotifySettings, utcTime,
} from "./notify";
import { createTestDatabase, dropTestDatabase } from "./testing";
import { parseUsage } from "./usage";

const dir = mkdtempSync(join(tmpdir(), "ticket-notify-"));
const keys = join(dir, "keys");
const URL_ = "https://tickets.example.com";
const MIN = 60_000;
let dbUrl = "";
let sql: Sql;
let auth: Auth;
let broker: Broker;

beforeAll(async () => {
  provision(keys, ["B", "C", "D"], false);
  auth = new Auth(keys);
  dbUrl = await createTestDatabase("notify");
  sql = connect(dbUrl, 5);
  await migrate(sql);
});
afterAll(async () => {
  await sql?.close();
  if (dbUrl) await dropTestDatabase(dbUrl);
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  await sql`TRUNCATE ticket_questions, ticket_leases, tickets, events, messages, actor_sessions, actor_usage, usage_samples RESTART IDENTITY`;
  broker = new Broker(sql, auth);
  sessions.clear();
});

type Setup = {
  notifier: Notifier; sent: Notice[]; logs: string[]; clock: { at: number }; settings: { value: unknown };
  lastSent: Map<string, number>;
};

function setup(options: { publicUrl?: string | null; settings?: unknown; lastSent?: Map<string, number>;
  deliver?: (n: Notice) => Promise<unknown>; env?: Record<string, string>; coordinatorLabel?: string;
  /** The broker's start; by default 2 min ago: past the 90 s startup grace, within the 5 min threshold for never-seen workers. */
  startedAt?: number;
  /** false: no injected clock (the database's now(), and the broker start at the first scan). */
  clock?: false; minuteMs?: number;
  /** The notifier's database handle (default the shared one; a test may wrap it to inject failures). */
  sql?: Sql } = {}): Setup {
  const sent: Notice[] = [];
  const logs: string[] = [];
  const clock = { at: Date.now() };
  const settings = { value: options.settings ?? {} as unknown };
  const lastSent = options.lastSent ?? new Map<string, number>();
  const notifier = new Notifier({
    sql: options.sql ?? sql, broker, publicUrl: options.publicUrl === undefined ? URL_ : options.publicUrl,
    settings: async () => settings.value as NotifySettings,
    deliver: options.deliver ?? (async n => { sent.push(n); return { sent: 1, failed: 0 }; }),
    now: options.clock === false ? undefined : () => clock.at, lastSent, env: options.env ?? {}, log: line => logs.push(line),
    coordinatorLabel: options.coordinatorLabel,
    startedAt: options.clock === false ? options.startedAt : options.startedAt ?? clock.at - 2 * MIN,
    minuteMs: options.minuteMs,
  });
  return { notifier, sent, logs, clock, settings, lastSent };
}

const A = { actor: "A" };
/** A stand-in for a connected watcher's socket. */
function fakeSocket(actor: string, session: string) {
  return { data: { actor, session, client: "claude-channel", account: null, capabilities: new Set<string>(), sent: new Set<number>(), replaying: false, backlog: [] },
    readyState: 1, send: (text: string) => text.length, close() {} } as any;
}
const sessions = new Map<string, string>();
/** Pin the actor (once) and connect its watcher: online in list_workers. */
async function pin(actor: string) {
  if (!sessions.has(actor)) sessions.set(actor, crypto.randomUUID());
  const session = sessions.get(actor)!;
  await broker.pin(actor, session, "channel");
  // A reconnect: its presence write sets last_seen now. (A pinned session's own requests queue no
  // pin write any more, only a coalesced touch; this stands in for the connect write.)
  const [row] = await sql`UPDATE actor_sessions SET last_seen_at=GREATEST(last_seen_at, now())
    WHERE actor=${actor} AND session_id=${session} RETURNING last_seen_at`;
  if (row) broker.touch(actor, (row.last_seen_at as Date).toISOString());
  broker.connected.set(actor, fakeSocket(actor, session));
}
/** The watcher (or Codex process) went away; the pin stays. */
function disconnect(actor: string) { broker.connected.delete(actor); }
/** Disconnected and the pin removed (as after a session reset). */
async function unpin(actor: string) {
  disconnect(actor);
  sessions.delete(actor);
  await sql`DELETE FROM actor_sessions WHERE actor=${actor}`;
}
async function assign(id: string, worker: string, force = false) {
  return broker.dispatch(A, "assign_task", { id, worker, body: `do ${id}`, ...(force ? { force: true } : {}) });
}
async function claim(id: string, worker: string) { return broker.dispatch({ actor: worker }, "claim_task", { id }); }
async function finish(id: string, worker: string, status: "done" | "failed", result: string) {
  return broker.dispatch({ actor: worker }, "finish_task", { id, status, result });
}
async function fail(id: string, worker: string, result: string) {
  await assign(id, worker);
  await claim(id, worker);
  return finish(id, worker, "failed", result);
}
let observed = Date.now() - 60 * MIN;
async function usage(actor: string, extra: Record<string, unknown>) {
  observed += 1000;
  await broker.reportUsage(actor, parseUsage({ source: "codex-app-server", observed_at: new Date(observed).toISOString(), ...extra }));
}
async function ticketRow(id: string) { return (await sql`SELECT * FROM tickets WHERE id=${id}`)[0]; }
/** The broker last saw the actor at `at` (the test clock), in its memory and the pin, as a connect or disconnect records. */
async function seenAt(actor: string, at: number) {
  const presence = (broker as any).presence as Map<string, { last_seen: string | null }>;
  const current = presence.get(actor) ?? { online: false, client: null, last_seen: null, account: null };
  presence.set(actor, { ...current, last_seen: new Date(at).toISOString() });
  await sql`UPDATE actor_sessions SET last_seen_at=${new Date(at)} WHERE actor=${actor}`;
}

describe("splitNotifySettings and joinNotifySettings (Goal 12's events stored apart)", () => {
  test("the split keeps Goal 11's events in settings and the later ones in extra_events; the join restores them", () => {
    const settings = normalizeNotifySettings({ events: { sandbox_off: { enabled: false }, long_running: { minutes: 9 } }, cooldown_minutes: 3 });
    const stored = splitNotifySettings(settings);
    expect(Object.keys(stored.settings.events as object)).not.toContain("sandbox_off");
    expect(Object.keys(stored.settings.events as object)).not.toContain("worker_model_set");
    expect(Object.keys(stored.settings.events as object)).not.toContain("worker_question");
    expect(stored.extra_events).toEqual({ worker_model_set: { enabled: true }, sandbox_off: { enabled: false }, worker_question: { enabled: true } });
    expect(normalizeNotifySettings(joinNotifySettings(stored.settings, stored.extra_events))).toEqual(settings);
  });
  test("settings without events are stored as they are; unknown or odd stored values are left to the parser", () => {
    expect(splitNotifySettings({ cooldown_minutes: 5 } as any)).toEqual({ settings: { cooldown_minutes: 5 }, extra_events: {} });
    expect(joinNotifySettings({ cooldown_minutes: 5 }, {})).toEqual({ cooldown_minutes: 5 });
    expect(joinNotifySettings({ cooldown_minutes: 5 }, { sandbox_off: { enabled: false }, later: { enabled: true } }))
      .toEqual({ cooldown_minutes: 5, events: { sandbox_off: { enabled: false } } });
    expect(joinNotifySettings(null, { sandbox_off: { enabled: false } })).toBeNull();
    expect(joinNotifySettings({ events: [] }, { sandbox_off: { enabled: false } })).toEqual({ events: [] });
  });
});

describe("normalizeNotifySettings", () => {
  test("defaults for nothing or an empty object, and a fresh copy each time", () => {
    expect(normalizeNotifySettings(undefined)).toEqual(DEFAULT_NOTIFY_SETTINGS);
    expect(normalizeNotifySettings({})).toEqual(DEFAULT_NOTIFY_SETTINGS);
    const copy = normalizeNotifySettings({});
    copy.events.long_running.minutes = 5;
    expect(DEFAULT_NOTIFY_SETTINGS.events.long_running.minutes).toBe(60);
    expect(DEFAULT_NOTIFY_SETTINGS).toEqual({
      events: { ticket_failed: { enabled: true }, operator_message: { enabled: true }, worker_availability: { enabled: true },
        assign_forced: { enabled: true }, long_running: { enabled: true, minutes: 60 }, unacked_result: { enabled: true, minutes: 30 },
        worker_offline: { enabled: true, minutes: 5 }, worker_model_set: { enabled: true }, sandbox_off: { enabled: true },
        worker_question: { enabled: true } },
      severities: { error: true, warning: true, info: true },
      cooldown_minutes: 30, max_per_minute: 20 });
  });

  test("partial input merges over the defaults", () => {
    const s = normalizeNotifySettings({ events: { ticket_failed: { enabled: false }, long_running: { minutes: 90 } }, max_per_minute: 5 });
    expect(s.events.ticket_failed).toEqual({ enabled: false });
    expect(s.events.long_running).toEqual({ enabled: true, minutes: 90 });
    expect(s.events.unacked_result).toEqual({ enabled: true, minutes: 30 });
    expect(s.max_per_minute).toBe(5);
    expect(s.cooldown_minutes).toBe(30);
    expect(normalizeNotifySettings({ cooldown_minutes: 1440, events: { worker_offline: { minutes: 10080 } } }).events.worker_offline.minutes).toBe(10080);
  });

  test("invalid input throws a message for a 400", () => {
    const bad: [unknown, string][] = [
      ["x", "must be a JSON object"], [[1], "must be a JSON object"],
      [{ extra: 1 }, "Unknown setting: extra"],
      [{ events: [] }, "events must be an object"],
      [{ events: { nope: {} } }, "Unknown event: nope"],
      [{ events: { ticket_failed: true } }, "events.ticket_failed must be an object"],
      [{ events: { ticket_failed: { enabled: "yes" } } }, "events.ticket_failed.enabled must be a boolean"],
      [{ events: { ticket_failed: { minutes: 5 } } }, "Unknown setting: events.ticket_failed.minutes"],
      [{ events: { long_running: { minutes: 0 } } }, "events.long_running.minutes must be an integer 1..10080"],
      [{ events: { long_running: { minutes: 10081 } } }, "1..10080"],
      [{ events: { long_running: { minutes: 1.5 } } }, "1..10080"],
      [{ events: { unacked_result: { minutes: "30" } } }, "1..10080"],
      [{ events: { long_running: { enabled: true, color: "red" } } }, "Unknown setting: events.long_running.color"],
      [{ cooldown_minutes: 0 }, "cooldown_minutes must be an integer 1..1440"],
      [{ cooldown_minutes: 1441 }, "1..1440"],
      [{ max_per_minute: 61 }, "max_per_minute must be an integer 1..60"],
      [{ max_per_minute: null }, "1..60"],
    ];
    for (const [input, message] of bad) expect(() => normalizeNotifySettings(input)).toThrow(message);
  });
});

describe("texts", () => {
  test("redact removes tokens, keys, JWTs, bot tokens and env values but keeps plain words and paths", () => {
    const env = { SECRET: "hunter2-very-secret", NODE_ENV: "production", HOME: "/home/ubuntu", SHORT: "abc" };
    const text = redact("token hunter2-very-secret in production at /home/ubuntu\nAuthorization: Bearer abc.def-ghi) "
      + "sk-proj-abcdefghijk eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig 123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw "
      + "x".repeat(45) + " abc", env);
    expect(text).toBe("token [redacted] in production at /home/ubuntu\nAuthorization: Bearer [redacted]) "
      + "[redacted] [redacted] [redacted] [redacted] abc");
  });

  test("firstLine takes the first non-blank line, redacted, then cut to 120", () => {
    expect(firstLine("\n\n  first  line \nsecond")).toBe("first line");
    const long = firstLine("y".repeat(10) + " " + "z ".repeat(100));
    expect(Array.from(long).length).toBe(120);
    expect(long.endsWith("…")).toBe(true);
    expect(firstLine("key " + "k".repeat(200), 120, {})).toBe("key [redacted]");
    expect(firstLine(null)).toBe("");
  });

  test("utcTime is HH:MM UTC, with the date when it is another day", () => {
    const now = Date.parse("2026-12-04T10:00:00Z");
    expect(utcTime("2026-12-04T14:30:59Z", now)).toBe("14:30 UTC");
    expect(utcTime("2026-12-09T08:05:00Z", now)).toBe("2026-12-09 08:05 UTC");
  });
});

describe("Notifier triggers", () => {
  test("ticket_failed: once, with key, text, emoji and link; done tickets do not fire", async () => {
    await pin("B");
    const t = setup();
    await t.notifier.tick();
    await fail("t-1", "B", "Compile error in foo.ts\nstack trace here");
    await assign("t-2", "B"); await claim("t-2", "B"); await finish("t-2", "B", "done", "fine");
    await t.notifier.tick();
    await t.notifier.tick();
    const row = await ticketRow("t-1");
    expect(t.sent).toEqual([{ key: `failed:t-1:${row.finished_at.toISOString()}`, event: "ticket_failed", severity: "error",
      text: `🔴 ❌ Ticket t-1 failed on B: Compile error in foo.ts\n${URL_}/dashboard/#tickets/t-1` }]);
  });

  test("ticket_failed from a session reset", async () => {
    await pin("B");
    const t = setup();
    await t.notifier.tick();
    await assign("t-r", "B"); await claim("t-r", "B");
    await broker.resetSession("B");
    await t.notifier.tick();
    expect(t.sent.map(n => n.text.split("\n")[0])).toEqual(["🔴 ❌ Ticket t-r failed on B: Session reset by operator: the session that "
      + "claimed this ticket was replaced. Inspect the workspace before retrying."]);
  });

  test("operator_message: the coordinator's replies only, with the label and a chat link", async () => {
    await pin("B");
    const t = setup({ coordinatorLabel: "master" });
    await t.notifier.tick();
    await broker.dispatch(A, "reply", { body: "Need your call on the schema\nDetails follow" });
    await broker.dispatch({ actor: "B" }, "reply", { body: "worker chatter" });
    await broker.operatorMessage("A", "operator to A", null);
    await broker.operatorMessage("B", "operator to B (leaves a note for A)", null);
    await t.notifier.tick();
    const [message] = await sql`SELECT id FROM messages WHERE sender='A'`;
    expect(t.sent).toEqual([{ key: `msg:${message.id}`, event: "operator_message", severity: "info",
      text: `🔵 💬 master: Need your call on the schema\n${URL_}/dashboard/#chat/A` }]);
  });

  test("assign_forced", async () => {
    const t = setup();
    await t.notifier.tick();
    await assign("t-f", "C", true);
    await t.notifier.tick();
    const [event] = await sql`SELECT id FROM events WHERE kind='assign_forced'`;
    expect(t.sent).toEqual([{ key: `forced:${event.id}`, event: "assign_forced", severity: "warning",
      text: `🟠 ⚠️ Forced assignment: t-f to C by A (offline)\n${URL_}/dashboard/#tickets/t-f` }]);
  });

  test("long_running: once per claim, after the threshold", async () => {
    await pin("B");
    const t = setup({ settings: { events: { long_running: { minutes: 60 } } } });
    await assign("t-l", "B"); await claim("t-l", "B");
    const claimed = (await ticketRow("t-l")).claimed_at as Date;
    t.clock.at = claimed.getTime() + 59 * MIN;
    await t.notifier.tick();
    expect(t.sent).toEqual([]);
    t.clock.at = claimed.getTime() + 75 * MIN + 10_000;
    await t.notifier.tick();
    t.clock.at += 120 * MIN;
    await t.notifier.tick();
    expect(t.sent).toEqual([{ key: `long:t-l:${claimed.toISOString()}`, event: "long_running", severity: "warning",
      text: `🟠 🐢 Ticket t-l running for 75 min on B\n${URL_}/dashboard/#tickets/t-l` }]);
  });

  test("unacked_result: once per result, not after an ack", async () => {
    await pin("B");
    const t = setup({ settings: { events: { unacked_result: { minutes: 30 } } } });
    await fail("t-u", "B", "broken");
    await assign("t-a", "B"); await claim("t-a", "B"); await finish("t-a", "B", "done", "ok");
    await broker.dispatch(A, "ack_result", { id: "t-a" });
    const finished = (await ticketRow("t-u")).finished_at as Date;
    t.clock.at = finished.getTime() + 29 * MIN;
    await t.notifier.tick();
    expect(t.sent).toEqual([]);
    t.clock.at = finished.getTime() + 32 * MIN + 5000;
    await t.notifier.tick();
    await t.notifier.tick();
    expect(t.sent).toEqual([{ key: `unacked:t-u:${finished.toISOString()}`, event: "unacked_result", severity: "warning",
      text: `🟠 📭 Result of t-u (failed) not acked for 32 min\n${URL_}/dashboard/#tickets/t-u` }]);
  });

  test("worker_offline: a pinned worker that disconnects with a queued ticket fires once after N minutes", async () => {
    await pin("B"); await pin("C");
    await assign("pq-1", "B");
    const t = setup({ settings: { events: { worker_offline: { minutes: 5 } } } });
    await t.notifier.tick();
    const lastSeen = (await broker.worker("B")).last_seen!;
    disconnect("B");
    disconnect("C"); // C has no queued or running ticket: never notified.
    const worker = await broker.worker("B");
    expect([worker.online, worker.available, worker.kind]).toEqual([false, true, "ok"]);
    t.clock.at = Date.parse(lastSeen) + 4 * MIN;
    await t.notifier.tick();
    expect(t.sent).toEqual([]);
    t.clock.at = Date.parse(lastSeen) + 6 * MIN;
    await t.notifier.tick();
    t.clock.at += 60 * MIN;
    await t.notifier.tick();
    expect(t.sent).toEqual([{ key: `offline:B:${lastSeen}`, event: "worker_offline", severity: "error",
      text: `🔴 📴 B offline for 6 min with 1 queued, 0 running\n${URL_}/dashboard/#workers` }]);
  });

  test("worker_offline: back online ends the period with a notice; a new period fires again", async () => {
    await pin("B");
    await assign("bo-1", "B"); await claim("bo-1", "B");
    const t = setup({ settings: { events: { worker_offline: { minutes: 5 } } } });
    await t.notifier.tick();
    const first = (await broker.worker("B")).last_seen!;
    disconnect("B");
    t.clock.at = Date.parse(first) + 6 * MIN;
    await t.notifier.tick();
    await pin("B");
    await t.notifier.tick();
    await t.notifier.tick();
    expect(t.sent.map(n => [n.key, n.text.split("\n")[0]])).toEqual([
      [`offline:B:${first}`, "🔴 📴 B offline for 6 min with 0 queued, 1 running"],
      [`online:B:${first}`, "🔵 🔌 B back online"],
    ]);
    expect(t.sent[1]).toEqual({ key: `online:B:${first}`, event: "worker_offline", severity: "info", text: `🔵 🔌 B back online\n${URL_}/dashboard/#workers` });
    // A short disconnect that never reached the threshold: no offline and no back-online notice.
    await Bun.sleep(5);
    await pin("B");
    disconnect("B");
    t.clock.at = Date.now() + MIN;
    await t.notifier.tick();
    await pin("B");
    await t.notifier.tick();
    expect(t.sent.length).toBe(2);
    // A new period: a new key and a new notice.
    await Bun.sleep(5);
    await pin("B");
    const second = (await broker.worker("B")).last_seen!;
    expect(second).not.toBe(first);
    disconnect("B");
    t.clock.at = Math.max(t.clock.at, Date.parse(second)) + 6 * MIN;
    await t.notifier.tick();
    expect(t.sent.slice(2).map(n => n.key)).toEqual([`offline:B:${second}`]);
  });

  test("worker_offline: no back-online notice when the toggle is off or the offline notice was not delivered", async () => {
    await pin("B");
    await assign("bt-1", "B");
    const t = setup({ settings: { events: { worker_offline: { minutes: 5 } } } });
    await t.notifier.tick();
    disconnect("B");
    t.clock.at += 6 * MIN;
    await t.notifier.tick();
    t.settings.value = { events: { worker_offline: { enabled: false } } };
    await pin("B");
    await t.notifier.tick();
    expect(t.sent.map(n => n.key.split(":")[0])).toEqual(["offline"]);
    let fail = true;
    const u = setup({ deliver: async n => { if (fail) throw new Error("down"); u.sent.push(n); } });
    await u.notifier.tick();
    disconnect("B");
    u.clock.at += 6 * MIN;
    await u.notifier.tick();
    fail = false;
    await pin("B");
    await u.notifier.tick();
    expect(u.sent).toEqual([]);
  });

  test("worker_offline: unpinned with work, after N minutes, once per offline period", async () => {
    await pin("B");
    await assign("q-1", "B"); await assign("q-2", "B"); await assign("r-1", "B"); await claim("r-1", "B");
    await unpin("B");
    const t = setup({ settings: { events: { worker_offline: { minutes: 5 } } } });
    const start = t.clock.at;
    await t.notifier.tick();
    t.clock.at = start + 4 * MIN + 50_000;
    await t.notifier.tick();
    expect(t.sent).toEqual([]);
    t.clock.at = start + 7 * MIN + 1000;
    await t.notifier.tick();
    await t.notifier.tick();
    expect(t.sent.length).toBe(1);
    expect(t.sent[0].event).toBe("worker_offline");
    expect(t.sent[0].key).toMatch(/^offline:B:\d{4}-\d\d-\d\dT/);
    expect(t.sent[0].text).toBe(`🔴 📴 B offline for 7 min with 2 queued, 1 running\n${URL_}/dashboard/#workers`);
    // C and D are offline too, but have no work.
    // Back online, then offline again: a new period.
    await pin("B");
    await t.notifier.tick();
    await unpin("B");
    t.clock.at += 1000;
    await t.notifier.tick();
    t.clock.at += 6 * MIN;
    await t.notifier.tick();
    expect(t.sent.map(n => n.key.split(":")[0])).toEqual(["offline", "online", "offline"]);
    expect(t.sent[2].key).not.toBe(t.sent[0].key);
  });

  test("worker_offline: a broker restart with a 3 s reconnect sends nothing (the startup grace)", async () => {
    // C (as the coordinator would be) was connected too: both were last seen when the broker went away.
    await pin("C");
    await pin("B");
    await assign("rs-1", "B"); await claim("rs-1", "B");
    const before = (await broker.worker("B")).last_seen!;
    // The broker restarts 10 min after B was last seen: the new process does not know B is connected.
    // long_running is off: the clock runs past its 60 min default with rs-1 claimed.
    broker = new Broker(sql, auth);
    const startedAt = Date.parse(before) + 10 * MIN;
    const t = setup({ settings: { events: { worker_offline: { minutes: 5 }, long_running: { enabled: false } } }, startedAt });
    t.clock.at = startedAt;
    expect((await broker.worker("B")).online).toBe(false);
    await t.notifier.tick();
    t.clock.at += 3000;
    await pin("B");
    await t.notifier.tick();
    t.clock.at += 60 * MIN;
    await t.notifier.tick();
    expect(t.sent).toEqual([]);
  });

  // Goal 9 timed an outage across a restart from the broker start (last_seen could be hours old on
  // a long-connected worker). With the heartbeat last_seen is a liveness signal: the period starts
  // there, and the key is the same in every broker process.
  // The outage began before this process (B was last seen 10 min before the start, C later): it
  // is judged at the first scan, not after the startup grace.
  test("worker_offline: a real outage across a restart is timed from last_seen, and judged at once", async () => {
    await pin("B");
    await assign("ro-1", "B"); await claim("ro-1", "B");
    const before = (await broker.worker("B")).last_seen!;
    broker = new Broker(sql, auth);
    await pin("C");
    await seenAt("C", Date.parse(before) + 9 * MIN);
    broker = new Broker(sql, auth);
    const startedAt = Date.parse(before) + 10 * MIN;
    const t = setup({ settings: { events: { worker_offline: { minutes: 5 }, long_running: { enabled: false } } }, startedAt });
    t.clock.at = startedAt;
    await t.notifier.tick();
    t.clock.at = startedAt + 60 * MIN;
    await t.notifier.tick();
    expect(t.sent).toEqual([{ key: `offline:B:${before}`, event: "worker_offline", severity: "error",
      text: `🔴 📴 B offline for 10 min with 0 queued, 1 running\n${URL_}/dashboard/#workers` }]);
  });

  test("worker_offline: a flapping worker (down 2 min, up, down 2 min; threshold 5) sends nothing", async () => {
    await pin("B");
    await assign("fl-1", "B"); await claim("fl-1", "B");
    const t = setup({ settings: { events: { worker_offline: { minutes: 5 } } } });
    const t0 = t.clock.at;
    await t.notifier.tick();
    // Each scan sees each state.
    disconnect("B"); await seenAt("B", t0);
    t.clock.at = t0 + 2 * MIN;
    await t.notifier.tick();
    await pin("B"); await seenAt("B", t.clock.at);
    await t.notifier.tick();
    disconnect("B"); await seenAt("B", t.clock.at);
    t.clock.at += 2 * MIN;
    await t.notifier.tick();
    // A reconnect that no scan saw (between two scans) also resets the timer: down 3 min more.
    t.clock.at += 1000;
    const last = t.clock.at;
    await pin("B"); await seenAt("B", last);
    disconnect("B"); await seenAt("B", last);
    t.clock.at = last + 3 * MIN;
    await t.notifier.tick();
    // 7 min after the first disconnect, offline nearly all the time but never for 5 min at a stretch.
    expect(t.clock.at - t0).toBeGreaterThan(5 * MIN);
    expect(t.sent).toEqual([]);
    // Staying down past the threshold from the last reconnect fires once.
    t.clock.at = last + 5 * MIN + 1000;
    await t.notifier.tick();
    await t.notifier.tick();
    expect(t.sent.map(n => n.text.split("\n")[0])).toEqual(["🔴 📴 B offline for 5 min with 0 queued, 1 running"]);
  });

  test("worker_availability: a baseline first, then unavailable and available again; offline is not this event", async () => {
    await pin("B"); await pin("C");
    const since = new Date(Date.now() - 5 * MIN).toISOString();
    await usage("C", { blocked: { reason: "credits", message: "no credits", since } });
    const t = setup();
    await t.notifier.tick();
    expect(t.sent).toEqual([]);
    await usage("B", { blocked: { reason: "credits", message: "out of credits", since } });
    await t.notifier.tick();
    await t.notifier.tick();
    expect(t.sent).toEqual([{ key: `avail:B:credits:${since}`, event: "worker_availability", severity: "error",
      text: `🔴 ⛔ B unavailable: out of credits\n${URL_}/dashboard/#workers` }]);
    // The quota until the window resets, then back to ok when it has.
    const resets = new Date(t.clock.at + 90 * MIN).toISOString();
    await usage("B", { blocked: null, windows: [{ id: "five_hour", label: "5 hours", used_percent: 100, resets_at: resets, window_minutes: 300 }] });
    await t.notifier.tick();
    expect(t.sent[1]).toEqual({ key: `avail:B:quota:${resets}`, event: "worker_availability", severity: "warning",
      text: `🟠 ⏳ B quota reached until ${utcTime(resets, t.clock.at)}\n${URL_}/dashboard/#workers` });
    t.clock.at += 91 * MIN;
    await t.notifier.tick();
    expect(t.sent[2]).toEqual({ key: `avail:B:ok:${resets}`, event: "worker_availability", severity: "info",
      text: `🔵 ✅ B available again\n${URL_}/dashboard/#workers` });
    // C recovers (its baseline was credits); D going offline and back is not this event.
    await usage("C", { blocked: null });
    await unpin("B");
    await t.notifier.tick();
    await pin("B");
    await t.notifier.tick();
    expect(t.sent.slice(3).map(n => n.text.split("\n")[0])).toEqual(["🔵 ✅ C available again"]);
  });

  test("other blocked kinds and a quota without a reset time", async () => {
    await pin("B"); await pin("C"); await pin("D");
    const t = setup({ publicUrl: null });
    await t.notifier.tick();
    const since = new Date(Date.now() - MIN).toISOString();
    await usage("B", { blocked: { reason: "billing", message: "card declined", since } });
    await usage("C", { blocked: { reason: "rate_limit", message: "slow down", since } });
    await usage("D", { blocked: { reason: "quota", message: "quota", since } });
    await t.notifier.tick();
    expect(t.sent.map(n => n.text)).toEqual(["🔴 ⛔ B unavailable: billing problem", "🟠 ⛔ C unavailable: rate limited", "🟠 ⏳ D quota reached"]);
  });
});

describe("Notifier rules", () => {
  test("no backlog replay on start; timed conditions that already hold do fire", async () => {
    await pin("B");
    await fail("old-1", "B", "old failure");
    await broker.dispatch(A, "reply", { body: "old message" });
    await assign("old-f", "C", true);
    const t = setup();
    await t.notifier.tick();
    expect(t.sent).toEqual([]);
    t.clock.at += 31 * MIN;
    await t.notifier.tick();
    // C has the forced ticket queued and is offline: that is a current condition too.
    expect(t.sent.map(n => n.event)).toEqual(["worker_offline", "unacked_result"]);
  });

  test("each toggle off sends nothing", async () => {
    const off = Object.fromEntries(["ticket_failed", "operator_message", "worker_availability", "assign_forced", "long_running",
      "unacked_result", "worker_offline"].map(name => [name, { enabled: false }]));
    await pin("B"); await pin("C");
    const t = setup({ settings: { events: off } });
    await t.notifier.tick();
    await fail("x-1", "B", "bad");
    await broker.dispatch(A, "reply", { body: "hello" });
    await assign("x-f", "D", true);
    await assign("x-l", "C"); await claim("x-l", "C");
    await usage("B", { blocked: { reason: "credits", message: "none", since: new Date().toISOString() } });
    await unpin("C");
    await t.notifier.tick();
    t.clock.at += 24 * 60 * MIN;
    await t.notifier.tick();
    t.clock.at += 24 * 60 * MIN;
    await t.notifier.tick();
    expect(t.sent).toEqual([]);
    // Switched on again, the timed conditions that still hold are reported.
    t.settings.value = {};
    await t.notifier.tick();
    expect(t.sent.map(n => n.event).sort()).toEqual(["long_running", "unacked_result", "worker_offline", "worker_offline"]);
    expect(t.sent.filter(n => n.event === "worker_offline").map(n => n.key.split(":")[1]).sort()).toEqual(["C", "D"]);
  });

  test("each event toggles alone", async () => {
    await pin("B");
    const t = setup({ settings: { events: { ticket_failed: { enabled: false } } } });
    await t.notifier.tick();
    await fail("y-1", "B", "bad");
    await broker.dispatch(A, "reply", { body: "hello" });
    await t.notifier.tick();
    expect(t.sent.map(n => n.event)).toEqual(["operator_message"]);
  });

  test("thresholds are re-read each tick", async () => {
    await pin("B");
    await assign("th-1", "B"); await claim("th-1", "B");
    const t = setup({ settings: { events: { long_running: { minutes: 120 } } } });
    const claimed = (await ticketRow("th-1")).claimed_at as Date;
    t.clock.at = claimed.getTime() + 61 * MIN;
    await t.notifier.tick();
    expect(t.sent).toEqual([]);
    t.settings.value = { events: { long_running: { minutes: 60 } } };
    await t.notifier.tick();
    expect(t.sent.map(n => n.text.split("\n")[0])).toEqual(["🟠 🐢 Ticket th-1 running for 61 min on B"]);
  });

  test("invalid settings are logged and the last good ones kept", async () => {
    await pin("B");
    const t = setup({ settings: { events: { ticket_failed: { enabled: false } } } });
    await t.notifier.tick();
    t.settings.value = { bogus: true };
    await fail("s-1", "B", "bad");
    await t.notifier.tick();
    expect(t.sent).toEqual([]);
    expect(t.logs.some(l => /^Notifier settings failed: Error\b/.test(l))).toBe(true);
  });

  test("cooldown: the same key at most once per cooldown_minutes, seeded from lastSent", async () => {
    await pin("B");
    const since = new Date(Date.now() - MIN).toISOString();
    const t = setup({ settings: { cooldown_minutes: 30 } });
    await t.notifier.tick();
    const blocked = { blocked: { reason: "credits", message: "none", since } };
    await usage("B", blocked);
    await t.notifier.tick();
    await usage("B", { blocked: null });
    await t.notifier.tick();
    // Flapping back to the same blocked state within the cooldown: the same key, not sent again.
    await usage("B", blocked);
    t.clock.at += 10 * MIN;
    await t.notifier.tick();
    expect(t.sent.map(n => n.text.split("\n")[0])).toEqual(["🔴 ⛔ B unavailable: out of credits", "🔵 ✅ B available again"]);
    await usage("B", { blocked: null });
    await t.notifier.tick();
    await usage("B", blocked);
    t.clock.at += 31 * MIN;
    await t.notifier.tick();
    expect(t.sent.map(n => n.key)).toEqual([`avail:B:credits:${since}`, `avail:B:ok:${since}`, `avail:B:credits:${since}`]);
    expect(t.lastSent.get(`avail:B:credits:${since}`)).toBe(t.clock.at);
  });

  test("a key in lastSent (the delivery log) is not sent again", async () => {
    await pin("B");
    await assign("ls-1", "B"); await claim("ls-1", "B");
    const claimed = (await ticketRow("ls-1")).claimed_at as Date;
    const key = `long:ls-1:${claimed.toISOString()}`;
    const now = claimed.getTime() + 2 * 60 * MIN;
    const t = setup({ lastSent: new Map([[key, now - 90 * MIN]]) });
    t.clock.at = now;
    await t.notifier.tick();
    t.clock.at += 60 * MIN;
    await t.notifier.tick();
    expect(t.sent).toEqual([]);
  });

  test("the per-minute cap, then one summary when the minute ends", async () => {
    await pin("B");
    const t = setup({ settings: { max_per_minute: 3 } });
    await t.notifier.tick();
    for (let i = 0; i < 5; i++) await fail(`cap-${i}`, "B", `bad ${i}`);
    await t.notifier.tick();
    expect(t.sent.map(n => n.key.split(":")[1])).toEqual(["cap-0", "cap-1", "cap-2"]);
    t.clock.at += 30_000;
    await fail("cap-5", "B", "bad 5");
    await t.notifier.tick();
    expect(t.sent.length).toBe(3);
    t.clock.at += 30_000;
    await fail("cap-6", "B", "bad 6");
    await t.notifier.tick();
    expect(t.sent.slice(3).map(n => [n.event, n.text])).toEqual([
      ["summary", `🔴 📦 3 more notifications suppressed (limit 3/min)\n${URL_}/dashboard/`],
      ["ticket_failed", `🔴 ❌ Ticket cap-6 failed on B: bad 6\n${URL_}/dashboard/#tickets/cap-6`],
    ]);
    expect(t.sent[3].key).toMatch(/^summary:\d+$/);
    // The summary does not count toward the cap: two more fit in this minute.
    await fail("cap-7", "B", "bad 7"); await fail("cap-8", "B", "bad 8"); await fail("cap-9", "B", "bad 9");
    await t.notifier.tick();
    expect(t.sent.slice(5).map(n => n.key.split(":")[1])).toEqual(["cap-7", "cap-8"]);
  });

  test("a deliver that throws is logged and does not stop the loop", async () => {
    await pin("B");
    let calls = 0;
    const sent: Notice[] = [];
    const t = setup({ deliver: async n => {
      calls++;
      if (calls === 1) throw new Error(`fetch https://api.telegram.org/bot123456789:${"A".repeat(35)}/sendMessage failed`);
      sent.push(n);
    } });
    await t.notifier.tick();
    await fail("d-1", "B", "first");
    await fail("d-2", "B", "second");
    await t.notifier.tick();
    await fail("d-3", "B", "third");
    await t.notifier.tick();
    expect(sent.map(n => n.key.split(":")[1])).toEqual(["d-2", "d-3"]);
    expect(t.logs.length).toBe(1);
    expect(t.logs[0]).toMatch(/^Notifier delivery of ticket_failed failed: Error\b/);
    expect(t.lastSent.has(`failed:d-1:${(await ticketRow("d-1")).finished_at.toISOString()}`)).toBe(false);
  });

  test("a failure logs class, Postgres code and redacted message, never a secret", async () => {
    await pin("B");
    const t = setup();
    await t.notifier.tick();
    const original = broker.workerList.bind(broker);
    broker.workerList = async () => {
      throw Object.assign(new Error("connect postgres://app:hunter2@db:5432/x failed; GET https://api.telegram.org/bot123456:AAH7xk2Qw9ZpLmN3vB8cT5yRu1eIoPaSdFg/getMe"), { code: "08006" });
    };
    await fail("e-2", "B", "bad");
    await t.notifier.tick();
    broker.workerList = original;
    expect(t.logs.length).toBe(1);
    expect(t.logs[0]).toMatch(/^Notifier availability failed: Error 08006: connect postgres:\/\/\[redacted\]@db/);
    expect(t.logs[0]).not.toContain("hunter2");
    expect(t.logs[0]).not.toContain("AAH7xk2Qw9ZpLmN3vB8cT5yRu1eIoPaSdFg");
  });

  test("a database error is logged, and the next tick works", async () => {
    await pin("B");
    const t = setup();
    await t.notifier.tick();
    const original = broker.workerList.bind(broker);
    broker.workerList = async () => { throw new TypeError("boom"); };
    await fail("e-1", "B", "bad");
    await t.notifier.tick();
    expect(t.logs).toEqual(["Notifier availability failed: TypeError: boom"]);
    expect(t.sent.map(n => n.event)).toEqual(["ticket_failed"]);
    broker.workerList = original;
    await t.notifier.tick();
  });

  test("a failed scan step forgets no handled condition", async () => {
    await pin("B");
    await assign("pf-1", "B");
    await unpin("B");
    const t = setup();
    await t.notifier.tick();
    t.clock.at += 6 * MIN;
    await t.notifier.tick();
    expect(t.sent.map(n => n.event)).toEqual(["worker_offline"]);
    const original = broker.workerList.bind(broker);
    broker.workerList = async () => { throw new TypeError("boom"); };
    t.clock.at += 31 * MIN;
    await t.notifier.tick();
    broker.workerList = original;
    await t.notifier.tick();
    expect(t.sent.length).toBe(1);
  });

  test("secrets are redacted in every free-text part, and texts stay within 1000 characters", async () => {
    await pin("B");
    const env = { OPENAI_API_KEY: "sk-live-0123456789abcdef", TICKET_DB: "postgres://u:pw-secret@db/x" };
    const t = setup({ env });
    await t.notifier.tick();
    await fail("sec-1", "B", "Failed with Bearer abc123 and postgres://u:pw-secret@db/x");
    await broker.dispatch(A, "reply", { body: "the key is eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln ok" });
    await t.notifier.tick();
    expect(t.sent.map(n => n.text.split("\n")[0])).toEqual([
      "🔴 ❌ Ticket sec-1 failed on B: Failed with Bearer [redacted] and [redacted]",
      "🔵 💬 A: the key is [redacted] ok",
    ]);
    const id = "L" + "x".repeat(79);
    await fail(id, "B", "r".repeat(30));
    await t.notifier.tick();
    const last = t.sent.at(-1)!;
    expect(Array.from(last.text).length).toBeLessThanOrEqual(NOTICE_MAX);
    expect(last.text.endsWith(`#tickets/${id}`)).toBe(true);
  });

  test("no link when publicUrl is null", async () => {
    await pin("B");
    const t = setup({ publicUrl: null });
    await t.notifier.tick();
    await fail("n-1", "B", "bad");
    await t.notifier.tick();
    expect(t.sent.map(n => n.text)).toEqual(["🔴 ❌ Ticket n-1 failed on B: bad"]);
  });

  test("start scans on the interval and wakes early on bus events; stop ends both", async () => {
    await pin("B");
    const sent: Notice[] = [];
    const notifier = new Notifier({ sql, broker, publicUrl: null, settings: async () => DEFAULT_NOTIFY_SETTINGS,
      deliver: async n => { sent.push(n); }, intervalMs: 60_000, wakeMs: 20, log: () => {} });
    await notifier.start();
    await fail("w-1", "B", "woken");
    const end = Date.now() + 5000;
    while (!sent.length && Date.now() < end) await Bun.sleep(10);
    expect(sent.map(n => n.text)).toEqual(["🔴 ❌ Ticket w-1 failed on B: woken"]);
    notifier.stop();
    await fail("w-2", "B", "after stop");
    await Bun.sleep(200);
    expect(sent.length).toBe(1);
  });
});

describe("delivery outcomes", () => {
  type Counts = { sent: number; failed: number };
  /** A deliver whose outcome the test sets: counts, or a throw. */
  function scripted(outcome: { value: Counts | "throw" }, sent: Notice[]) {
    return async (n: Notice) => {
      if (outcome.value === "throw") throw new Error("down");
      if (outcome.value.sent > 0) sent.push(n);
      return outcome.value;
    };
  }

  test("{sent: 0, failed: 0} (no bot or recipients) records nothing; a timed condition fires once recipients exist", async () => {
    await pin("B");
    const sent: Notice[] = [];
    const outcome = { value: { sent: 0, failed: 0 } as Counts | "throw" };
    const t = setup({ deliver: scripted(outcome, sent), settings: { events: { long_running: { minutes: 1 } } } });
    await t.notifier.tick();
    await fail("n-1", "B", "broken");
    await assign("n-2", "B"); await claim("n-2", "B");
    t.clock.at += 2 * MIN;
    await t.notifier.tick();
    expect(t.lastSent.size).toBe(0);
    // The cap does not count them either.
    expect((t.notifier as any).sentTimes).toEqual([]);
    outcome.value = { sent: 1, failed: 0 };
    t.clock.at += 1000;
    await t.notifier.tick();
    // The failure was an event (gone); the long-running ticket is a condition that still holds.
    expect(sent.map(n => n.key.split(":").slice(0, 2).join(":"))).toEqual(["long:n-2"]);
    expect([...t.lastSent.keys()].map(k => k.split(":")[0])).toEqual(["long"]);
  });

  test("Telegram down (sent 0, failed > 0, or a throw): retried after 5 minutes, then recorded; given up after the cooldown", async () => {
    await pin("B");
    const sent: Notice[] = [];
    const outcome = { value: { sent: 0, failed: 2 } as Counts | "throw" };
    const t = setup({ deliver: scripted(outcome, sent), settings: { cooldown_minutes: 30,
      events: { unacked_result: { enabled: false }, long_running: { enabled: false } } } });
    await t.notifier.tick();
    await fail("r-1", "B", "broken");
    await t.notifier.tick();
    expect(t.lastSent.size).toBe(0);
    t.clock.at += 4 * MIN;
    outcome.value = { sent: 1, failed: 1 };
    await t.notifier.tick();
    expect(sent).toEqual([]);
    t.clock.at += 1 * MIN + 1000;
    await t.notifier.tick();
    expect(sent.map(n => n.key.split(":")[1])).toEqual(["r-1"]);
    expect(t.lastSent.size).toBe(1);
    // Sent once: no further retries.
    t.clock.at += 6 * MIN;
    await t.notifier.tick();
    expect(sent).toHaveLength(1);

    // Still down: tried every 5 minutes until the cooldown has passed, then dropped.
    outcome.value = "throw";
    await fail("r-2", "B", "broken");
    await t.notifier.tick();
    let attempts = 0;
    const deliver = (t.notifier as any).options.deliver;
    (t.notifier as any).options.deliver = async (n: Notice) => { if (n.key.startsWith("failed:r-2:")) attempts++; return deliver(n); };
    for (let i = 0; i < 10; i++) { t.clock.at += 5 * MIN + 1000; await t.notifier.tick(); }
    expect(attempts).toBe(5);
    expect((t.notifier as any).retries.size).toBe(0);
  });

  test("a retry counts toward the per-minute cap, and an offline retry is dropped once the worker is back", async () => {
    await pin("B");
    await assign("o-1", "B");
    const sent: Notice[] = [];
    const outcome = { value: { sent: 0, failed: 1 } as Counts | "throw" };
    const t = setup({ deliver: scripted(outcome, sent), settings: { events: { worker_offline: { minutes: 5 } }, max_per_minute: 1 } });
    await t.notifier.tick();
    disconnect("B");
    t.clock.at += 6 * MIN;
    await t.notifier.tick();
    await fail("c-1", "B", "x");
    await fail("c-2", "B", "y");
    outcome.value = { sent: 1, failed: 0 };
    t.clock.at += 6 * MIN;
    await t.notifier.tick();
    // The offline notice is retried first (while B is still offline), the cap holds the rest back.
    expect(sent.map(n => n.key.split(":")[0])).toEqual(["offline"]);
    expect((t.notifier as any).suppressed).toBeGreaterThan(0);

    const u = setup({ deliver: scripted(outcome, sent), settings: { events: { worker_offline: { minutes: 5 } } } });
    sent.length = 0;
    outcome.value = { sent: 0, failed: 1 };
    await u.notifier.tick();
    u.clock.at += 6 * MIN;
    await u.notifier.tick();
    await pin("B");
    outcome.value = { sent: 1, failed: 0 };
    u.clock.at += 6 * MIN;
    await u.notifier.tick();
    expect(sent).toEqual([]);
    expect((u.notifier as any).retries.size).toBe(0);
  });
});

describe("severities", () => {
  test("the default mapping, and settings: severities validated and merged over the defaults", () => {
    expect(EVENT_SEVERITIES).toEqual({
      ticket_failed: ["error"], operator_message: ["info"], worker_availability: ["error", "warning", "info"],
      assign_forced: ["warning"], long_running: ["warning"], unacked_result: ["warning"], worker_offline: ["error", "info"],
      worker_model_set: ["info"], sandbox_off: ["warning"], worker_question: ["info"] });
    expect(Object.keys(EVENT_SEVERITIES).sort()).toEqual([...NOTIFY_EVENTS].sort());
    expect(normalizeNotifySettings({ severities: { info: false } }).severities).toEqual({ error: true, warning: true, info: false });
    expect(() => normalizeNotifySettings({ severities: { fatal: true } })).toThrow("Unknown severity: fatal");
    expect(() => normalizeNotifySettings({ severities: { info: "no" } })).toThrow("severities.info must be a boolean");
    expect(() => normalizeNotifySettings({ severities: [] })).toThrow("severities must be an object");
  });

  test("an event goes out only if its toggle AND its severity are on; skipped notices are not recorded and not capped", async () => {
    await pin("B");
    const t = setup({ settings: { severities: { error: false }, max_per_minute: 1 } });
    await t.notifier.tick();
    await fail("sv-1", "B", "broken");          // error: switched off
    await assign("sv-f", "C", true);             // warning: on
    await t.notifier.tick();
    expect(t.sent.map(n => [n.event, n.severity, n.text.split(" ")[0]])).toEqual([["assign_forced", "warning", "🟠"]]);
    expect([...t.lastSent.keys()].some(k => k.startsWith("failed:"))).toBe(false);
    // The skipped error did not take the one slot of this minute's cap: nothing was suppressed.
    expect((t.notifier as any).suppressed).toBe(0);
    // The event toggle off with its severity on: nothing either.
    t.settings.value = { events: { assign_forced: { enabled: false } } };
    await assign("sv-g", "C", true);
    t.clock.at += 61_000;
    await t.notifier.tick();
    expect(t.sent).toHaveLength(1);
  });

  test("a timed condition skipped for its severity fires once the severity is switched on", async () => {
    await pin("B");
    const t = setup({ settings: { severities: { warning: false }, events: { long_running: { minutes: 1 } } } });
    await t.notifier.tick();
    await assign("sv-l", "B"); await claim("sv-l", "B");
    t.clock.at += 2 * MIN;
    await t.notifier.tick();
    expect(t.sent).toEqual([]);
    t.settings.value = { events: { long_running: { minutes: 1 } } };
    await t.notifier.tick();
    expect(t.sent.map(n => [n.event, n.severity])).toEqual([["long_running", "warning"]]);
    expect(t.sent[0].text).toStartWith("🟠 🐢 Ticket sv-l running for");
  });

  test("worker_availability severities: credits and billing error, quota and rate limit warning, available again info", async () => {
    for (const actor of ["B", "C", "D"]) await pin(actor);
    const t = setup();
    for (const actor of ["B", "C", "D"]) await usage(actor, {});
    await t.notifier.tick();
    const blocked = (reason: string) => ({ blocked: { reason, message: "x", since: new Date(observed).toISOString() } });
    await usage("B", blocked("billing"));
    await usage("C", blocked("rate_limit"));
    await usage("D", { windows: [{ id: "primary", label: "5 hours", used_percent: 100, resets_at: null, window_minutes: 300 }] });
    await t.notifier.tick();
    await usage("B", {});
    await t.notifier.tick();
    expect(t.sent.map(n => [n.text.split("\n")[0], n.severity])).toEqual([
      ["🔴 ⛔ B unavailable: billing problem", "error"], ["🟠 ⛔ C unavailable: rate limited", "warning"],
      ["🟠 ⏳ D quota reached", "warning"], ["🔵 ✅ B available again", "info"]]);
  });

  test("the summary takes the highest severity it holds back", async () => {
    await pin("B");
    const t = setup({ settings: { max_per_minute: 1, events: { long_running: { minutes: 1 } } } });
    await t.notifier.tick();
    await assign("su-1", "C", true);              // warning, sent
    await assign("su-2", "C", true);              // warning, held back
    await t.notifier.tick();
    t.clock.at += 61_000;
    await t.notifier.tick();
    expect(t.sent.at(-1)!).toMatchObject({ event: "summary", severity: "warning" });
    expect(t.sent.at(-1)!.text).toStartWith("🟠 📦 1 more notification suppressed");
    await fail("su-3", "B", "x");                 // error, sent (a new minute)
    await assign("su-4", "C", true);              // warning, held back
    await fail("su-5", "B", "y");                 // error, held back
    await t.notifier.tick();
    t.clock.at += 61_000;
    await t.notifier.tick();
    expect(t.sent.at(-1)!).toMatchObject({ event: "summary", severity: "error" });
    expect(t.sent.at(-1)!.text).toStartWith("🔴 📦 2 more notifications suppressed");
  });

  test("the prefix counts toward the 1000-character limit", () => {
    const text = compose("error", "x".repeat(2000), "https://t.example/dashboard/");
    expect(Array.from(text).length).toBeLessThanOrEqual(NOTICE_MAX);
    expect(text).toStartWith("🔴 x");
    expect(compose("info", "hi", null)).toBe("🔵 hi");
  });
});

describe("worker_offline across broker restarts (heartbeat, startup grace, clean stop)", () => {
  const settings = { events: { worker_offline: { minutes: 5 }, long_running: { enabled: false } } };
  /**
   * Broker processes one after another: each restart is a new Broker and a new Notifier whose
   * lastSent is the delivery log so far (successful sends), as ts/broker.ts builds it.
   */
  function processes(db?: Sql, onBroker?: (broker: Broker) => void) {
    const all: Notice[] = [];
    const log = new Map<string, number>();
    const deliver = async (n: Notice) => { all.push(n); log.set(n.key, Date.now()); return { sent: 1, failed: 0 }; };
    let current: Setup | undefined;
    return {
      all,
      restart(at: number) {
        broker = new Broker(sql, auth);
        onBroker?.(broker);
        current = setup({ settings, deliver, lastSent: new Map(log), startedAt: at, sql: db });
        current.clock.at = at;
        return current;
      },
      async tickAt(at: number) {
        current!.clock.at = at;
        await current!.notifier.tick();
        // The background read of a never-seen worker's latest own event (g16), if one started.
        await (current!.notifier as any).ownEventRead;
      },
    };
  }

  test("a restart with a 3 s reconnect gives no notice, even with a 1 min threshold and 2 min of downtime", async () => {
    // C was connected too: the same heartbeat is the last sighting of both (the broker went away).
    await pin("C");
    await pin("B");
    await assign("g-1", "B"); await claim("g-1", "B");
    await broker.heartbeat();
    const seen = Date.parse((await broker.worker("B")).last_seen!);
    const run = processes();
    // The broker is down for 2 min; B (still running g-1) reconnects 3 s after the start.
    const start = seen + 2 * MIN;
    const t = run.restart(start);
    t.settings.value = { events: { worker_offline: { minutes: 1 }, long_running: { enabled: false } } };
    await run.tickAt(start);
    await run.tickAt(start + 3000);
    await pin("B");
    await run.tickAt(start + 30_000);
    for (let at = start + MIN; at <= start + 30 * MIN; at += MIN) {
      await broker.heartbeat();
      await run.tickAt(at);
    }
    expect(run.all).toEqual([]);
  });

  test("an outage spanning 3 quick restarts gives exactly one notice, then one back-online notice", async () => {
    await pin("B");
    await assign("g-2", "B"); await claim("g-2", "B");
    const ws = broker.connected.get("B")!;
    await broker.closed(ws); // the disconnect stores last_seen in the pin
    const down = (await broker.worker("B")).last_seen!;
    expect((await sql`SELECT last_seen_at FROM actor_sessions WHERE actor='B'`)[0].last_seen_at.toISOString()).toBe(down);
    const T = Date.parse(down);
    const run = processes();
    // Restarts at +1, +3 and +5.5 min, each scanned within its grace only: B was down before each
    // start, so the grace does not hold it back; it is reported once the threshold has passed.
    for (const at of [T + MIN, T + 3 * MIN, T + 5.5 * MIN]) {
      run.restart(at);
      await run.tickAt(at);
      await run.tickAt(at + MIN);
    }
    await run.tickAt(T + 7.5 * MIN);
    await run.tickAt(T + 8 * MIN);
    expect(run.all.map(n => [n.key, n.text.split("\n")[0]])).toEqual([
      [`offline:B:${down}`, "🔴 📴 B offline for 5 min with 0 queued, 1 running"]]);
    // Two more restarts while B is still down: the same key, already delivered, is not sent again.
    for (const at of [T + 9 * MIN, T + 20 * MIN]) {
      run.restart(at);
      await run.tickAt(at);
      await run.tickAt(at + 2 * MIN);
      await run.tickAt(at + 9 * MIN);
    }
    expect(run.all.length).toBe(1);
    // B comes back: the back-online notice for the period announced by an earlier process.
    await pin("B");
    await run.tickAt(T + 30 * MIN);
    expect(run.all.map(n => n.key)).toEqual([`offline:B:${down}`, `online:B:${down}`]);
  });

  test("an already-offline worker is not re-announced after a restart, pinned or not", async () => {
    await pin("B"); await pin("C");
    await assign("g-3", "B"); await assign("g-4", "C");
    await broker.closed(broker.connected.get("B")!);
    await unpin("C"); // C's pin is gone (a reset): after a restart nothing remembers when it was seen
    const run = processes();
    const T = Date.now();
    run.restart(T - 60 * MIN);
    await run.tickAt(T);
    await run.tickAt(T + 6 * MIN);
    expect(run.all.map(n => n.key.split(":").slice(0, 2).join(":")).sort()).toEqual(["offline:B", "offline:C"]);
    const keys = run.all.map(n => n.key);
    run.restart(T + 7 * MIN);
    expect((await broker.worker("C")).last_seen).toBeNull();
    await run.tickAt(T + 7 * MIN);
    await run.tickAt(T + 10 * MIN);
    await run.tickAt(T + 60 * MIN);
    expect(run.all.map(n => n.key)).toEqual(keys);
  });

  test("a stopped worker (session released) has state stopped and gives no notice, also after a restart", async () => {
    const session = crypto.randomUUID();
    await broker.pin("B", session, "claude");
    await assign("g-5", "B");
    expect((await broker.worker("B")).state).toBe("offline");
    broker.connected.set("B", fakeSocket("B", session));
    expect(await broker.worker("B")).toMatchObject({ state: "online", stopped_at: null });
    await broker.releaseSession("B", session, "stop");
    broker.connected.delete("B");
    const [{ released_at }] = await sql`SELECT released_at FROM released_sessions WHERE actor='B' AND stopped`;
    expect(await broker.worker("B")).toMatchObject({ online: false, state: "stopped", stopped_at: released_at.toISOString() });
    expect(await broker.worker("C")).toMatchObject({ state: "offline", stopped_at: null });
    const listed = await broker.dispatch(A, "list_workers", {}) as { workers: { id: string; state: string; stopped_at: string | null }[] };
    expect(listed.workers.find(w => w.id === "B")).toMatchObject({ state: "stopped", stopped_at: released_at.toISOString() });
    const run = processes();
    const T = Date.now();
    run.restart(T - 60 * MIN);
    for (let at = T; at <= T + 60 * MIN; at += 10 * MIN) await run.tickAt(at);
    run.restart(T + 61 * MIN);
    await run.tickAt(T + 70 * MIN);
    expect(run.all).toEqual([]);
    // A fresh session pins: no longer stopped; disconnected with work it is an outage again.
    await broker.pin("B", crypto.randomUUID(), "claude");
    expect(await broker.worker("B")).toMatchObject({ state: "offline", stopped_at: null });
    await run.tickAt(T + 80 * MIN);
    expect(run.all.map(n => n.key.split(":")[0])).toEqual(["offline"]);
  });

  test("the heartbeat keeps last_seen fresh: one UPDATE for all connected actors, none for the others", async () => {
    await pin("B"); await pin("C"); await pin("D");
    disconnect("D");
    await sql`UPDATE actor_sessions SET last_seen_at = now() - interval '2 hours'`;
    const stale = (await broker.worker("B")).last_seen!;
    // Memory still has the connect time; a fresh process only has the pin.
    broker = new Broker(sql, auth);
    for (const actor of ["B", "C"]) broker.connected.set(actor, fakeSocket(actor, sessions.get(actor)!));
    expect(Date.now() - Date.parse((await broker.worker("B")).last_seen!)).toBeGreaterThan(110 * MIN);
    expect(await broker.heartbeat()).toBe(2);
    const rows = await sql`SELECT actor, extract(epoch FROM now() - last_seen_at) AS age FROM actor_sessions ORDER BY actor`;
    expect(rows.map((r: any) => [r.actor, Number(r.age) < 5])).toEqual([["B", true], ["C", true], ["D", false]]);
    const b = await broker.worker("B");
    expect(b.last_seen! > stale && Date.now() - Date.parse(b.last_seen!) < 5000).toBe(true);
    // Nothing connected: no statement at all.
    expect(await new Broker(sql, auth).heartbeat()).toBe(0);
    // A disconnect queued behind a heartbeat records a last_seen no older than the heartbeat's.
    const ws = broker.connected.get("C")!;
    const beat = broker.heartbeat();
    broker.connected.delete("C");
    const closed = (broker as any).presenceChange(ws, false) as Promise<void>;
    await beat; await closed;
    const c = await broker.worker("C");
    expect(c.last_seen).toBe((await sql`SELECT last_seen_at FROM actor_sessions WHERE actor='C'`)[0].last_seen_at.toISOString());
  });

  /** Restarts `gap` ms apart from `first`, each scanned every `scan` ms until the next; when the first offline notice went out. */
  async function restartLoop(run: ReturnType<typeof processes>, first: number, count: number, gap: number, scan: number) {
    let reportedAt: number | undefined;
    for (let i = 0; i < count; i++) {
      const start = first + i * gap;
      run.restart(start);
      for (let at = start; at < start + gap; at += scan) {
        await run.tickAt(at);
        if (reportedAt === undefined && run.all.some(n => n.key.startsWith("offline:"))) reportedAt = at;
      }
    }
    return reportedAt;
  }
  const oneMinute = { events: { worker_offline: { minutes: 1 }, long_running: { enabled: false } } };

  test("finding 4: an outage spanning 5 restarts 30 s apart is reported once, within threshold plus one scan", async () => {
    await pin("B");
    await assign("g-7", "B");
    await broker.closed(broker.connected.get("B")!);
    const down = (await broker.worker("B")).last_seen!;
    const T = Date.parse(down);
    const run = processes();
    const restart = run.restart.bind(run);
    run.restart = (at: number) => { const t = restart(at); t.settings.value = oneMinute; return t; };
    const reportedAt = await restartLoop(run, T + 30_000, 5, 30_000, 10_000);
    expect(run.all.map(n => n.key)).toEqual([`offline:B:${down}`]);
    expect(reportedAt! - T).toBeLessThanOrEqual(MIN + 10_000);
  });

  test("finding 4: a worker whose pin was reset keeps its outage clock across restarts", async () => {
    await pin("B");
    await assign("g-8", "B");
    await broker.closed(broker.connected.get("B")!);
    const down = (await sql`SELECT last_seen_at FROM actor_sessions WHERE actor='B'`)[0].last_seen_at.toISOString();
    await broker.resetSession("B");
    expect((await sql`SELECT count(*)::int AS n FROM actor_sessions WHERE actor='B'`)[0].n).toBe(0);
    const T = Date.parse(down);
    // Restarts 30 s apart (a restart loop): reported once, from the reset pin's last_seen.
    const run = processes();
    const restart = run.restart.bind(run);
    run.restart = (at: number) => { const t = restart(at); t.settings.value = oneMinute; return t; };
    const reportedAt = await restartLoop(run, T + 30_000, 5, 30_000, 10_000);
    expect(run.all.map(n => n.key)).toEqual([`offline:B:${down}`]);
    expect(reportedAt! - T).toBeLessThanOrEqual(MIN + 10_000);
    // Restarts 2 min apart (each past its grace) with a 3 min threshold: the clock does not start again.
    await assign("g-9", "B", true);
    const again = processes();
    const restart2 = again.restart.bind(again);
    again.restart = (at: number) => { const t = restart2(at); t.settings.value = { events: { worker_offline: { minutes: 3 }, long_running: { enabled: false } } }; return t; };
    await restartLoop(again, T + 2 * MIN, 3, 2 * MIN, 30_000);
    expect(again.all.map(n => n.key)).toEqual([`offline:B:${down}`]);
  });

  test("finding 6: a recovery within the startup grace still gets its back-online notice", async () => {
    await pin("B");
    await assign("g-10", "B");
    await broker.closed(broker.connected.get("B")!);
    const down = (await broker.worker("B")).last_seen!;
    const T = Date.parse(down);
    const run = processes();
    run.restart(T - MIN);
    await run.tickAt(T + 6 * MIN);
    expect(run.all.map(n => n.key)).toEqual([`offline:B:${down}`]);
    // The broker restarts; B reconnects 10 s later, within the grace.
    run.restart(T + 7 * MIN);
    await run.tickAt(T + 7 * MIN);
    await pin("B");
    await run.tickAt(T + 7 * MIN + 10_000);
    await run.tickAt(T + 7 * MIN + 60_000);
    await run.tickAt(T + 10 * MIN);
    expect(run.all.map(n => n.key)).toEqual([`offline:B:${down}`, `online:B:${down}`]);
  });

  test("finding 6: an outage whose queue is empty for a while is not announced twice", async () => {
    await pin("B");
    await assign("g-11", "B");
    await broker.closed(broker.connected.get("B")!);
    const T = Date.parse((await broker.worker("B")).last_seen!);
    const run = processes();
    run.restart(T - MIN);
    await run.tickAt(T + 6 * MIN);
    expect(run.all).toHaveLength(1);
    // The queue is empty for longer than the 30 min cooldown, then B gets work again: still the same outage.
    await broker.dispatch(A, "cancel_task", { id: "g-11", reason: "moved" });
    for (let at = T + 7 * MIN; at <= T + 45 * MIN; at += 2 * MIN) await run.tickAt(at);
    await assign("g-12", "B", true);
    for (let at = T + 46 * MIN; at <= T + 60 * MIN; at += 2 * MIN) await run.tickAt(at);
    expect(run.all).toHaveLength(1);
  });

  test("without an injected clock the rules run on the database's now(), with the grace from the first scan", async () => {
    await pin("B");
    await assign("g-6", "B");
    await broker.closed(broker.connected.get("B")!);
    // Seen just now by the database's clock; threshold 5 "minutes" of 100 ms, grace 150 ms.
    await sql`UPDATE actor_sessions SET last_seen_at = now() WHERE actor='B'`;
    broker = new Broker(sql, auth);
    const t = setup({ settings: { events: { worker_offline: { minutes: 5 }, long_running: { enabled: false }, unacked_result: { enabled: false } } },
      clock: false, minuteMs: 100 });
    await t.notifier.tick();
    expect(t.sent).toEqual([]);
    await Bun.sleep(700);
    await t.notifier.tick();
    const seen = (await broker.worker("B")).last_seen!;
    expect(t.sent.map(n => n.key)).toEqual([`offline:B:${seen}`]);
  });

  // ---------- goal 11 ----------

  test("item 2: a restart loop of 10 at 60 s with a worker dead from the start (the other actor's last sighting beside it) gives one notice within threshold plus one interval", async () => {
    // B and C were connected; the same heartbeat is the last sighting of both, and neither comes back.
    await pin("C"); await pin("B");
    await assign("g11-1", "B");
    await broker.heartbeat();
    const down = (await broker.worker("B")).last_seen!;
    expect((await broker.worker("C")).last_seen).toBe(down);
    const T = Date.parse(down);
    const run = processes();
    // Each process lives 60 s (less than the 90 s grace), scanned every 30 s (the default interval).
    const reportedAt = await restartLoop(run, T + 30_000, 10, MIN, 30_000);
    expect(run.all.map(n => n.key)).toEqual([`offline:B:${down}`]);
    expect(reportedAt! - T).toBeLessThanOrEqual(5 * MIN + 30_000);
    // The grace given once is recorded per worker and outage period.
    const graces = await sql`SELECT data FROM events WHERE kind='offline_grace' AND data->>'actor'='B'`;
    expect(graces.map((r: any) => r.data.since)).toEqual([down]);
  });

  test("item 2: a lone watcher that reconnects within the grace gives no notice, even after a long broker outage", async () => {
    await pin("B");
    await assign("g11-2", "B"); await claim("g11-2", "B");
    await broker.heartbeat();
    const seen = Date.parse((await broker.worker("B")).last_seen!);
    const run = processes();
    // The broker crashed (no disconnect write) and is down for 10 min; B is the only actor ever seen.
    const start = seen + 10 * MIN;
    run.restart(start);
    await run.tickAt(start);
    await run.tickAt(start + 20_000);
    await pin("B");
    await run.tickAt(start + 30_000);
    for (let at = start + MIN; at <= start + 30 * MIN; at += MIN) {
      await broker.heartbeat();
      await run.tickAt(at);
    }
    expect(run.all).toEqual([]);
  });

  test("item 2: one grace per outage period: a restart after the graced one judges at once; a new period gets a grace again", async () => {
    await pin("B");
    await assign("g11-3", "B");
    await broker.heartbeat();
    const down = (await broker.worker("B")).last_seen!;
    const T = Date.parse(down);
    const run = processes();
    // The first start 10 min later grants the grace (B may be reconnecting).
    run.restart(T + 10 * MIN);
    await run.tickAt(T + 10 * MIN);
    expect(run.all).toEqual([]);
    // The broker restarts within that grace: the same period is judged at once.
    run.restart(T + 11 * MIN);
    await run.tickAt(T + 11 * MIN);
    expect(run.all.map(n => n.key)).toEqual([`offline:B:${down}`]);
    // B comes back and goes again; a broker outage follows: a new period, a new grace.
    await pin("B"); await broker.heartbeat();
    await run.tickAt(T + 12 * MIN);
    const again = (await broker.worker("B")).last_seen!;
    disconnect("B");
    run.restart(Date.parse(again) + 30 * MIN);
    await run.tickAt(Date.parse(again) + 30 * MIN);
    expect(run.all.map(n => n.key.split(":")[0])).toEqual(["offline", "online"]);
  });

  test("item 3: the notifier stops waiting for a pending disconnect write after the bound; the late write is not a recovery", async () => {
    await pin("B");
    await assign("g11-4", "B");
    const t = setup({ settings: { events: { worker_offline: { minutes: 5 } } } });
    (t.notifier as any).pendingMaxMs = 200;
    const t0 = t.clock.at;
    await t.notifier.tick();
    // B disconnects; its disconnect write never lands (a stalled pool).
    let land!: () => void;
    (broker as any).chainPresence("B", () => new Promise<void>(resolve => { land = resolve; }));
    disconnect("B"); await seenAt("B", t0);
    t.clock.at = t0 + 6 * MIN;
    await t.notifier.tick();
    expect(t.sent).toEqual([]);
    await Bun.sleep(250);
    expect(broker.presencePending("B")).toBe(true);
    await t.notifier.tick();
    expect(t.sent.map(n => n.key)).toEqual([`offline:B:${new Date(t0).toISOString()}`]);
    // The write lands late with the disconnect's (later) time: still the same outage.
    await seenAt("B", t0 + 30_000);
    land();
    await Bun.sleep(10);
    expect(broker.presencePending("B")).toBe(false);
    for (let i = 0; i < 3; i++) { t.clock.at += MIN; await t.notifier.tick(); }
    expect(t.sent.map(n => n.key.split(":")[0])).toEqual(["offline"]);
    // A real reconnect ends the period with its back-online notice.
    await pin("B");
    t.clock.at += MIN;
    await t.notifier.tick();
    expect(t.sent.map(n => n.key.split(":")[0])).toEqual(["offline", "online"]);
  });

  test("item 4: a failed offline notice is not retried once the queue is empty; it fires again when work returns", async () => {
    await pin("B");
    await assign("g11-5", "B");
    const outcome = { value: { sent: 0, failed: 1 } };
    const delivered: Notice[] = [];
    const t = setup({ settings: { events: { worker_offline: { minutes: 5 } } },
      deliver: async n => { if (outcome.value.sent) delivered.push(n); return outcome.value; } });
    await t.notifier.tick();
    disconnect("B");
    t.clock.at += 6 * MIN;
    await t.notifier.tick();
    expect((t.notifier as any).retries.size).toBe(1);
    await broker.dispatch(A, "cancel_task", { id: "g11-5", reason: "moved" });
    outcome.value = { sent: 1, failed: 0 };
    t.clock.at += 6 * MIN;
    await t.notifier.tick();
    expect(delivered).toEqual([]);
    expect((t.notifier as any).retries.size).toBe(0);
    // The outage still lasts and B gets work again: the notice that never went out is due again.
    await assign("g11-6", "B", true);
    t.clock.at += 1000;
    await t.notifier.tick();
    expect(delivered.map(n => n.key.split(":")[0])).toEqual(["offline"]);
  });

  test("item 4: a disabled rule sends no retry (worker_offline and ticket_failed)", async () => {
    await pin("B");
    await assign("g11-7", "B");
    const outcome = { value: { sent: 0, failed: 1 } };
    const delivered: Notice[] = [];
    const t = setup({ settings: { events: { worker_offline: { minutes: 5 }, unacked_result: { enabled: false } } },
      deliver: async n => { if (outcome.value.sent) delivered.push(n); return outcome.value; } });
    await t.notifier.tick();
    await fail("g11-8", "B", "broken");
    disconnect("B");
    t.clock.at += 6 * MIN;
    await t.notifier.tick();
    expect([...(t.notifier as any).retries.keys()].map((k: string) => k.split(":")[0]).sort()).toEqual(["failed", "offline"]);
    t.settings.value = { events: { worker_offline: { enabled: false }, ticket_failed: { enabled: false }, unacked_result: { enabled: false } } };
    outcome.value = { sent: 1, failed: 0 };
    t.clock.at += 6 * MIN;
    await t.notifier.tick();
    expect(delivered).toEqual([]);
    expect((t.notifier as any).retries.size).toBe(0);
  });

  // ---------- goal 11, round 2 ----------

  /** A promise the test opens. */
  function gate() {
    let open!: () => void;
    const promise = new Promise<void>(resolve => { open = resolve; });
    return { promise, open };
  }

  test("round 2 item 1: an offline_grace insert that keeps failing grants no grace: a restart loop still reports the outage within threshold plus one interval", async () => {
    // As in the item 2 restart loop: B and C share their last sighting, so B may be reconnecting.
    await pin("C"); await pin("B");
    await assign("g11-r1", "B");
    await broker.heartbeat();
    const down = (await broker.worker("B")).last_seen!;
    const T = Date.parse(down);
    // Every process's grace record fails (its write-queue job throws, so it rolls back).
    let failures = 0;
    const run = processes(undefined, b => {
      const queue = b.queue;
      const original = queue.run.bind(queue);
      queue.run = ((label: string, caller: string, job: Parameters<typeof original>[2]) => label !== "offline_grace"
        ? original(label, caller, job)
        : original(label, caller, async () => { failures++; throw new Error("injected grace record failure"); })) as typeof queue.run;
    });
    const reportedAt = await restartLoop(run, T + 30_000, 10, MIN, 30_000);
    expect(failures).toBeGreaterThan(0);
    expect((await sql`SELECT count(*)::int AS n FROM events WHERE kind='offline_grace'`)[0].n).toBe(0);
    expect(run.all.map(n => n.key)).toEqual([`offline:B:${down}`]);
    expect(reportedAt! - T).toBeLessThanOrEqual(5 * MIN + 30_000);
  });

  test("round 2 item 2: a late disconnect write visible before its presence chain clears is no recovery (no back-online, no second offline notice)", async () => {
    await pin("B");
    await assign("g11-r2", "B");
    const t = setup({ settings: { events: { worker_offline: { minutes: 5 } } } });
    (t.notifier as any).pendingMaxMs = 200;
    const t0 = t.clock.at;
    await t.notifier.tick();
    // B disconnects; its disconnect write is stalled, then commits (the pin's last_seen_at is
    // visible), then stalls again before the chain clears (the audit row and the push).
    const start = gate(), committed = gate(), finish = gate();
    (broker as any).chainPresence("B", async () => {
      await start.promise;
      await sql`UPDATE actor_sessions SET last_seen_at=${new Date(t0 + 30_000)} WHERE actor='B'`;
      committed.open();
      await finish.promise;
      await seenAt("B", t0 + 30_000);
    });
    disconnect("B"); await seenAt("B", t0);
    t.clock.at = t0 + 6 * MIN;
    await t.notifier.tick();
    await Bun.sleep(250);
    await t.notifier.tick();
    const down = `offline:B:${new Date(t0).toISOString()}`;
    expect(t.sent.map(n => n.key)).toEqual([down]);
    start.open();
    await committed.promise;
    expect((await broker.worker("B")).last_seen).toBe(new Date(t0 + 30_000).toISOString());
    expect(broker.presencePending("B")).toBe(true);
    for (let i = 0; i < 3; i++) { t.clock.at += MIN; await t.notifier.tick(); }
    expect(t.sent.map(n => n.key)).toEqual([down]);
    // The chain clears: the settled value is still the late write's.
    finish.open();
    await Bun.sleep(10);
    expect(broker.presencePending("B")).toBe(false);
    for (let i = 0; i < 3; i++) { t.clock.at += MIN; await t.notifier.tick(); }
    expect(t.sent.map(n => n.key)).toEqual([down]);
    // A real reconnect ends the period.
    await pin("B");
    t.clock.at += MIN;
    await t.notifier.tick();
    expect(t.sent.map(n => n.key)).toEqual([down, `online:B:${new Date(t0).toISOString()}`]);
  });

  test("g16b item 1 (production pinned): a cached /v1 request moves the presence sequence without a new last_seen; the stuck disconnect write then times the new outage, and it is reported before the watcher returns", async () => {
    await pin("B");
    await assign("g16-2", "B");
    const t = setup({ settings: { events: { worker_offline: { minutes: 5 } } } });
    (t.notifier as any).pendingMaxMs = 200;
    const t0 = t.clock.at;
    await t.notifier.tick();
    // B disconnects; its disconnect write (the real disconnect, t0 + 100 ms) is stuck behind
    // another write. Judged past the bound from the older last_seen (t0).
    const stuck = gate(), rest = gate();
    (broker as any).chainPresence("B", async () => { await stuck.promise; await seenAt("B", t0 + 100); });
    (broker as any).chainPresence("B", () => rest.promise);
    disconnect("B"); await seenAt("B", t0);
    t.clock.at = t0 + 6 * MIN;
    await t.notifier.tick();
    await Bun.sleep(250);
    await t.notifier.tick();
    const since = new Date(t0).toISOString();
    expect(t.sent.map(n => n.key)).toEqual([`offline:B:${since}`]);
    t.clock.at = t0 + 7 * MIN;
    await t.notifier.tick();
    // A /v1 request of B's pinned session (the cached path): the sequence moves, last_seen does not
    // (its touch is throttled).
    (broker as any).pinTouched.set("B", performance.now());
    const seq = broker.presenceSeq("B");
    await broker.pin("B", sessions.get("B")!, "channel", "read");
    expect(broker.presenceSeq("B")).toBe(seq + 1);
    // The stuck write lands; the other is still pending.
    stuck.open();
    await Bun.sleep(10);
    expect((await broker.worker("B")).last_seen).toBe(new Date(t0 + 100).toISOString());
    expect(broker.presencePending("B")).toBe(true);
    t.clock.at = t0 + 8 * MIN;
    await t.notifier.tick();
    // As in production: the late write counts as a sighting and the new outage starts at its
    // last_seen (the real disconnect), already past the threshold: reported at once.
    const real = new Date(t0 + 100).toISOString();
    expect(t.sent.map(n => n.key)).toEqual([`offline:B:${since}`, `online:B:${since}`, `offline:B:${real}`]);
    // The watcher returns at t0 + 10 min (before a deadline counted from the scan at t0 + 7 min).
    rest.open();
    await Bun.sleep(10);
    await pin("B");
    t.clock.at = t0 + 10 * MIN;
    await t.notifier.tick();
    expect(t.sent.map(n => n.key).slice(3)).toEqual([`online:B:${real}`]);
  });

  test("round 2 item 2: a real reconnect between scans, after the late write settled, ends the period", async () => {
    await pin("B");
    await assign("g11-r3", "B");
    const t = setup({ settings: { events: { worker_offline: { minutes: 5 } } } });
    (t.notifier as any).pendingMaxMs = 200;
    const t0 = t.clock.at;
    await t.notifier.tick();
    const late = gate();
    (broker as any).chainPresence("B", () => late.promise);
    disconnect("B"); await seenAt("B", t0);
    t.clock.at = t0 + 6 * MIN;
    await t.notifier.tick();
    await Bun.sleep(250);
    await t.notifier.tick();
    const since = new Date(t0).toISOString();
    expect(t.sent.map(n => n.key)).toEqual([`offline:B:${since}`]);
    // The late write lands with the disconnect's time and the chain clears.
    await seenAt("B", t0 + 100);
    late.open();
    await Bun.sleep(10);
    expect(broker.presencePending("B")).toBe(false);
    // Before the next scan B really reconnects and goes away again (the broker's own connect and
    // disconnect); its new last sighting is put on the test clock.
    const ws = fakeSocket("B", sessions.get("B")!);
    await broker.opened(ws);
    await broker.closed(ws);
    const again = t.clock.at + 30_000;
    await seenAt("B", again);
    t.clock.at += MIN;
    await t.notifier.tick();
    expect(t.sent.map(n => n.key)).toEqual([`offline:B:${since}`, `online:B:${since}`]);
    // The new outage is timed from the new sighting.
    t.clock.at = again + 4 * MIN;
    await t.notifier.tick();
    expect(t.sent).toHaveLength(2);
    t.clock.at = again + 6 * MIN;
    await t.notifier.tick();
    expect(t.sent.map(n => n.key).slice(2)).toEqual([`offline:B:${new Date(again).toISOString()}`]);
  });

  test("round 2 item 3: a failed offline notice is not retried under a pending presence write once a raised threshold makes it ineligible", async () => {
    await pin("B");
    await assign("g11-r4", "B");
    const outcome = { value: { sent: 0, failed: 1 } };
    const delivered: Notice[] = [];
    const t = setup({ settings: { events: { worker_offline: { minutes: 5 } } },
      deliver: async n => { if (outcome.value.sent) delivered.push(n); return outcome.value; } });
    await t.notifier.tick();
    const since = Date.parse((await broker.worker("B")).last_seen!);
    disconnect("B");
    t.clock.at = since + 6 * MIN;
    await t.notifier.tick();
    expect((t.notifier as any).retries.size).toBe(1);
    // A presence write of B is pending (within the bound); the threshold is raised to 30 min.
    const write = gate();
    (broker as any).chainPresence("B", () => write.promise);
    t.settings.value = { events: { worker_offline: { minutes: 30 } } };
    outcome.value = { sent: 1, failed: 0 };
    t.clock.at = since + 12 * MIN;
    await t.notifier.tick();
    expect(broker.presencePending("B")).toBe(true);
    expect(delivered).toEqual([]);
    expect((t.notifier as any).retries.size).toBe(0);
    // Once the raised threshold has passed, the outage is reported.
    write.open();
    await Bun.sleep(10);
    t.clock.at = since + 31 * MIN;
    await t.notifier.tick();
    expect(delivered.map(n => n.key)).toEqual([`offline:B:${new Date(since).toISOString()}`]);
  });

  // Goal 13 (a): a worker never seen (no pin, no sighting, nothing recorded) is timed from the
  // oldest current assignment to it, so neither restarts nor failing grace records reset its clock.
  /** The time of the ticket's latest assigned or ticket_reassigned event (ISO, ms). */
  async function assignedAt(id: string): Promise<string> {
    const [row] = await sql`SELECT at FROM events WHERE ticket_id=${id} AND kind IN ('assigned', 'ticket_reassigned') ORDER BY id DESC LIMIT 1`;
    return (row.at as Date).toISOString();
  }
  /** Moves the ticket's creation and its events an hour back. */
  async function backdate(id: string) {
    await sql`UPDATE tickets SET created_at = created_at - interval '1 hour' WHERE id=${id}`;
    await sql`UPDATE events SET at = at - interval '1 hour' WHERE ticket_id=${id}`;
  }
  /** Every process's offline_grace record fails; counts the attempts. */
  function failingGrace() {
    const counter = { failures: 0 };
    const hook = (b: Broker) => {
      const queue = b.queue;
      const original = queue.run.bind(queue);
      queue.run = ((label: string, caller: string, job: Parameters<typeof original>[2]) => label !== "offline_grace"
        ? original(label, caller, job)
        : original(label, caller, async () => { counter.failures++; throw new Error("injected grace record failure"); })) as typeof queue.run;
    };
    return { counter, hook };
  }
  const offlineKeys = (notices: Notice[]) => notices.filter(n => n.key.startsWith("offline:")).map(n => n.key);

  test("g13 (a): a never-seen worker with a queued ticket, failing grace records and a restart every minute gets one notice on the first scan past 5 min from its assignment", async () => {
    await assign("g13-a1", "D", true);
    const assigned = await assignedAt("g13-a1");
    const T = Date.parse(assigned);
    const { counter, hook } = failingGrace();
    const run = processes(undefined, hook);
    const reportedAt = await restartLoop(run, T, 10, MIN, 30_000);
    expect(counter.failures).toBeGreaterThan(0);
    expect((await sql`SELECT count(*)::int AS n FROM events WHERE kind='offline_grace'`)[0].n).toBe(0);
    // Not at the exact boundary (T + 5 min), on the next scan; and no duplicate in the later restarts.
    expect(offlineKeys(run.all)).toEqual([`offline:D:${assigned}`]);
    expect(reportedAt).toBe(T + 5 * MIN + 30_000);
  });

  test("g13 (a): a never-seen worker without work gets no notice through a restart loop", async () => {
    const { hook } = failingGrace();
    const run = processes(undefined, hook);
    await restartLoop(run, Date.now(), 10, MIN, 30_000);
    expect(offlineKeys(run.all)).toEqual([]);
  });

  test("g13 (a): work assigned after the process started is timed from its assignment, not from the process start", async () => {
    const run = processes();
    const S = Date.now() - 10 * MIN;
    run.restart(S);
    await run.tickAt(S);
    await run.tickAt(S + 2 * MIN);
    await assign("g13-a3", "D", true);
    const assigned = await assignedAt("g13-a3");
    const T = Date.parse(assigned);
    await run.tickAt(T + 30_000);
    await run.tickAt(T + 5 * MIN);
    expect(offlineKeys(run.all)).toEqual([]);
    await run.tickAt(T + 5 * MIN + 30_000);
    expect(offlineKeys(run.all)).toEqual([`offline:D:${assigned}`]);
  });

  test("g13 (a): an old ticket newly reassigned to a never-seen worker is timed from the reassignment", async () => {
    await assign("g13-a4", "C", true);
    await backdate("g13-a4");
    await broker.dispatch(A, "reassign_task", { id: "g13-a4", worker: "D", force: true });
    const reassigned = await assignedAt("g13-a4");
    const R = Date.parse(reassigned);
    const run = processes();
    run.restart(R - 4 * MIN);
    await run.tickAt(R + 90_000);
    expect(offlineKeys(run.all)).toEqual([]);
    await run.tickAt(R + 5 * MIN + 30_000);
    expect(offlineKeys(run.all)).toEqual([`offline:D:${reassigned}`]);
  });

  test("g13 (a): once the oldest ticket is gone, the next oldest assignment times the outage", async () => {
    await assign("g13-a5-old", "D", true);
    await backdate("g13-a5-old");
    await assign("g13-a5-new", "D", true);
    await broker.dispatch(A, "cancel_task", { id: "g13-a5-old", reason: "moved" });
    const assigned = await assignedAt("g13-a5-new");
    const T = Date.parse(assigned);
    const run = processes();
    run.restart(T - 4 * MIN);
    await run.tickAt(T + 90_000);
    expect(offlineKeys(run.all)).toEqual([]);
    await run.tickAt(T + 5 * MIN + 30_000);
    expect(offlineKeys(run.all)).toEqual([`offline:D:${assigned}`]);
  });

  test("g13 (a): an undated import (no assignment event, no created_at) falls back to the process start", async () => {
    await sql`INSERT INTO tickets(id, worker, body, created_at) VALUES ('g13-a6', 'D', 'imported', NULL)`;
    const run = processes();
    const S = Date.now();
    run.restart(S);
    await run.tickAt(S);
    await run.tickAt(S + 5 * MIN);
    expect(offlineKeys(run.all)).toEqual([]);
    await run.tickAt(S + 5 * MIN + 30_000);
    expect(offlineKeys(run.all)).toEqual([`offline:D:${new Date(S).toISOString()}`]);
  });

  test("g16 item 1: undated work, failing grace records and a restart every minute: still reported, timed from the first start (the worker's latest own event)", async () => {
    // D's watcher was last seen by an earlier broker without a pin (an unpinned connection): its
    // presence audit row is all that persists. That broker's start is the first start, S.
    const [{ at }] = await sql`INSERT INTO events(kind, actor, ticket_id, data)
      VALUES ('presence', 'D', NULL, ${{ worker: "D", online: false }}) RETURNING at`;
    const S = Date.parse((at as Date).toISOString());
    await sql`INSERT INTO tickets(id, worker, body, created_at) VALUES ('g16-1', 'D', 'imported', NULL)`;
    const { counter, hook } = failingGrace();
    const run = processes(undefined, hook);
    const reportedAt = await restartLoop(run, S, 10, MIN, 30_000);
    expect(counter.failures).toBeGreaterThan(0);
    expect((await sql`SELECT count(*)::int AS n FROM events WHERE kind='offline_grace'`)[0].n).toBe(0);
    expect(offlineKeys(run.all)).toEqual([`offline:D:${new Date(S).toISOString()}`]);
    expect(reportedAt).toBe(S + 5 * MIN + 30_000);
  });

  test("g16b item 2: a hung own-event read delays no notice; the outage is timed from the event once the read completes", async () => {
    // D: undated work, last seen (its own presence row) 10 min ago. C: a failed ticket.
    const S = Date.now();
    await sql`INSERT INTO events(kind, actor, ticket_id, data, at) VALUES ('presence', 'D', NULL, '{}', ${new Date(S - 10 * MIN)})`;
    await sql`INSERT INTO tickets(id, worker, body, created_at) VALUES ('g16-1h', 'D', 'imported', NULL)`;
    const hung = gate();
    let reads = 0;
    const db = new Proxy(sql, {
      get(target, prop, receiver) {
        if (prop === "begin") return (...args: any[]) => { reads++; return hung.promise.then(() => (target.begin as any)(...args)); };
        return Reflect.get(target, prop, receiver);
      },
    }) as Sql;
    const t = setup({ settings: { events: { worker_offline: { minutes: 5 } } }, sql: db, startedAt: S - 2 * MIN });
    t.clock.at = S;
    await t.notifier.tick();
    await assign("g16-1h-c", "C", true); await claim("g16-1h-c", "C"); await finish("g16-1h-c", "C", "failed", "boom");
    t.clock.at = S + 30_000;
    await t.notifier.tick();
    expect(reads).toBe(1);
    // The scans finished while the read hangs; C's forced assignment and failure went out, D (timed from the process start) is not due.
    expect(t.sent.map(n => n.key.split(":")[0])).toEqual(["forced", "failed"]);
    expect((t.notifier as any).ownEventRead).toBeDefined();
    // One read at a time: a later scan starts no second one.
    t.clock.at = S + 60_000;
    await t.notifier.tick();
    expect(reads).toBe(1);
    hung.open();
    await (t.notifier as any).ownEventRead;
    t.clock.at = S + 90_000;
    await t.notifier.tick();
    expect(t.sent.map(n => n.key).slice(2)).toEqual([`offline:D:${new Date(S - 10 * MIN).toISOString()}`]);
  });

  test("g16b item 3: only the worker's own events count, and its latest: not the notifier's records, not other actors' events, not an older own event", async () => {
    const S = Date.now() - 30 * MIN;
    // D's own rows: S - 90 min and S - 60 min (the latest). Newer, but not D's own: the notifier's
    // records about D and another actor's event naming D.
    await sql`INSERT INTO events(kind, actor, ticket_id, data, at) VALUES
      ('presence', 'D', NULL, '{}', ${new Date(S - 90 * MIN)}),
      ('presence', 'D', NULL, '{}', ${new Date(S - 60 * MIN)}),
      ('sandbox_off_sent', 'D', NULL, '{"actor": "D", "session": "x"}', ${new Date(S - 2 * MIN)}),
      ('offline_grace', 'D', NULL, ${{ actor: "D", since: new Date(S - 50 * MIN).toISOString(), seen: true }}, ${new Date(S - 3 * MIN)}),
      ('stop', 'operator', NULL, '{"worker": "D"}', ${new Date(S - 4 * MIN)})`;
    await sql`INSERT INTO tickets(id, worker, body, created_at) VALUES ('g16-3', 'D', 'imported', NULL)`;
    const run = processes();
    run.restart(S);
    await run.tickAt(S + 2 * MIN);
    expect(offlineKeys(run.all)).toEqual([]);
    await run.tickAt(S + 2.5 * MIN);
    expect(offlineKeys(run.all)).toEqual([`offline:D:${new Date(S - 60 * MIN).toISOString()}`]);
  });

  test("g16b item 3: an own event after the process start never moves the start later (the work drained and came back)", async () => {
    const S = Date.now() - 30 * MIN;
    await sql`INSERT INTO events(kind, actor, ticket_id, data, at) VALUES ('presence', 'D', NULL, '{}', ${new Date(S + MIN)})`;
    await sql`INSERT INTO tickets(id, worker, body, created_at) VALUES ('g16-3c', 'D', 'imported', NULL)`;
    const run = processes();
    run.restart(S);
    await run.tickAt(S + 2 * MIN);
    // The work drains (the floor is forgotten) and comes back.
    await sql`UPDATE tickets SET status='cancelled' WHERE id='g16-3c'`;
    await run.tickAt(S + 2.5 * MIN);
    await sql`UPDATE tickets SET status='queued' WHERE id='g16-3c'`;
    await run.tickAt(S + 3 * MIN);
    await run.tickAt(S + 5 * MIN + 30_000);
    expect(offlineKeys(run.all)).toEqual([`offline:D:${new Date(S).toISOString()}`]);
  });

  test("g16b item 2: a landed own-event read wakes a scan by itself", async () => {
    const S = Date.now();
    await sql`INSERT INTO events(kind, actor, ticket_id, data, at) VALUES ('presence', 'D', NULL, '{}', ${new Date(S - 10 * MIN)})`;
    await sql`INSERT INTO tickets(id, worker, body, created_at) VALUES ('g16-1w', 'D', 'imported', NULL)`;
    const t = setup({ settings: { events: { worker_offline: { minutes: 5 } } }, startedAt: S - 2 * MIN });
    t.clock.at = S;
    (t.notifier as any).wakeMs = 5;
    await t.notifier.start();
    try {
      expect(t.sent).toEqual([]);
      await (t.notifier as any).ownEventRead;
      await Bun.sleep(100);
      expect(offlineKeys(t.sent)).toEqual([`offline:D:${new Date(S - 10 * MIN).toISOString()}`]);
    } finally { t.notifier.stop(); }
  });

  test("g16b item 2: a read past the statement_timeout fails open, is logged, and is not retried for OWN_EVENT_RETRY_MS", async () => {
    let reads = 0;
    const db = new Proxy(sql, {
      get(target, prop, receiver) {
        if (prop === "begin") return (fn: (tx: any) => unknown) => { reads++; return (target.begin as any)((tx: any) => fn(new Proxy(tx, {
          apply(t2, self, args) { return (async () => { await t2`SELECT pg_sleep(3)`; return Reflect.apply(t2, self, args); })(); },
        }))); };
        return Reflect.get(target, prop, receiver);
      },
    }) as Sql;
    const S = Date.now();
    await sql`INSERT INTO events(kind, actor, ticket_id, data, at) VALUES ('presence', 'D', NULL, '{}', ${new Date(S - 10 * MIN)})`;
    await sql`INSERT INTO tickets(id, worker, body, created_at) VALUES ('g16-1s', 'D', 'imported', NULL)`;
    const t = setup({ settings: { events: { worker_offline: { minutes: 30 } } }, sql: db, startedAt: S - 2 * MIN });
    t.clock.at = S;
    const started = performance.now();
    await t.notifier.tick();
    expect(performance.now() - started).toBeLessThan(1000);
    await (t.notifier as any).ownEventRead;
    expect(t.logs.some(line => line.includes("own event read failed") && /statement timeout/i.test(line))).toBe(true);
    // Fail open: timed from the process start (as before); and no second read within the retry window.
    t.clock.at = S + 2 * MIN;
    await t.notifier.tick();
    expect(reads).toBe(1);
    expect((t.notifier as any).ownEvent.has("D")).toBe(false);
    expect((t.notifier as any).offlineSince.get("D")).toBe(new Date(S - 2 * MIN).toISOString());
    t.clock.at = S + OWN_EVENT_RETRY_MS + 1000;
    await t.notifier.tick();
    expect(reads).toBe(2);
    await (t.notifier as any).ownEventRead;
  }, 15_000);

  test("g16b item 2: an unusable own-event timestamp (infinity) is skipped; the read never rejects", async () => {
    await sql`INSERT INTO events(kind, actor, ticket_id, data, at) VALUES ('presence', 'D', NULL, '{}', 'infinity')`;
    await sql`INSERT INTO tickets(id, worker, body, created_at) VALUES ('g16-1i', 'D', 'imported', NULL)`;
    const t = setup({ settings: { events: { worker_offline: { minutes: 5 } } } });
    await t.notifier.tick();
    await (t.notifier as any).ownEventRead;
    // Read (no unhandled rejection), and the infinite timestamp is not D's own event.
    expect((t.notifier as any).ownEvent.has("D")).toBe(true);
    expect((t.notifier as any).ownEvent.get("D")).toBeNull();
  });

  test("g16b item 2: a grace denied for a never-seen worker is not given again when the own-event read moves its start", async () => {
    const S = Date.now();
    await sql`INSERT INTO events(kind, actor, ticket_id, data, at) VALUES ('presence', 'D', NULL, '{}', ${new Date(S - 10 * MIN)})`;
    await sql`INSERT INTO tickets(id, worker, body, created_at) VALUES ('g16-1g', 'D', 'imported', NULL)`;
    // Only the first grace record fails.
    let graceWrites = 0;
    const queue = broker.queue;
    const original = queue.run.bind(queue);
    queue.run = ((label: string, caller: string, job: Parameters<typeof original>[2]) => label !== "offline_grace" || graceWrites++ > 0
      ? original(label, caller, job)
      : original(label, caller, async () => { throw new Error("injected grace record failure"); })) as typeof queue.run;
    const t = setup({ settings: { events: { worker_offline: { minutes: 1 } } }, startedAt: S });
    t.clock.at = S + 30_000;
    await t.notifier.tick();
    await (t.notifier as any).ownEventRead;
    t.clock.at = S + 60_000;
    await t.notifier.tick();
    expect(graceWrites).toBe(1);
    expect(offlineKeys(t.sent)).toEqual([`offline:D:${new Date(S - 10 * MIN).toISOString()}`]);
  });

  test("g16b item 2: the bound: the read runs under a statement_timeout of OWN_EVENT_TIMEOUT_MS", async () => {
    const statements: string[] = [];
    const db = new Proxy(sql, {
      get(target, prop, receiver) {
        if (prop === "begin") return (fn: (tx: any) => unknown) => (target.begin as any)((tx: any) => fn(new Proxy(tx, {
          get(t2, p2, r2) {
            if (p2 === "unsafe") return (text: string) => { statements.push(text); return t2.unsafe(text); };
            return Reflect.get(t2, p2, r2);
          },
        })));
        return Reflect.get(target, prop, receiver);
      },
    }) as Sql;
    await sql`INSERT INTO tickets(id, worker, body, created_at) VALUES ('g16-1t', 'D', 'imported', NULL)`;
    const t = setup({ settings: { events: { worker_offline: { minutes: 5 } } }, sql: db });
    await t.notifier.tick();
    await (t.notifier as any).ownEventRead;
    expect(statements).toEqual([`SET LOCAL statement_timeout = ${OWN_EVENT_TIMEOUT_MS}`]);
  });

  test("g16b item 2: a failing own-event read leaves a dated worker's assignment start as it is", async () => {
    await assign("g16-1c", "D", true);
    const assigned = await assignedAt("g16-1c");
    const T = Date.parse(assigned);
    await sql`INSERT INTO tickets(id, worker, body, created_at) VALUES ('g16-1c-undated', 'C', 'imported', NULL)`;
    let failures = 0;
    const db = new Proxy(sql, {
      get(target, prop, receiver) {
        if (prop === "begin") return () => { failures++; return Promise.reject(new Error("injected own-event failure")); };
        return Reflect.get(target, prop, receiver);
      },
    }) as Sql;
    const { hook } = failingGrace();
    const run = processes(db, hook);
    const reportedAt = await restartLoop(run, T, 10, MIN, 30_000);
    expect(failures).toBeGreaterThan(0);
    expect(offlineKeys(run.all)).toEqual([`offline:D:${assigned}`]);
    expect(reportedAt).toBe(T + 5 * MIN + 30_000);
  });

  test("g16 item 1: the worker's own event never moves the start later than the process start", async () => {
    await sql`INSERT INTO tickets(id, worker, body, created_at) VALUES ('g16-1b', 'D', 'imported', NULL)`;
    const run = processes();
    const S = Date.now() - 30 * MIN;
    // An event of D's after the process start (an offline_grace from another process, say).
    await sql`INSERT INTO events(kind, actor, ticket_id, data, at) VALUES ('presence', 'D', NULL, '{}', ${new Date(S + 2 * MIN)})`;
    run.restart(S);
    await run.tickAt(S);
    await run.tickAt(S + 5 * MIN + 30_000);
    expect(offlineKeys(run.all)).toEqual([`offline:D:${new Date(S).toISOString()}`]);
  });

  test("g13 (a): a dated ticket without assignment history (a legacy import) is timed from created_at", async () => {
    await sql`INSERT INTO tickets(id, worker, body, created_at) VALUES ('g13-a7', 'D', 'imported', now() - interval '1 hour')`;
    const [{ created }] = await sql`SELECT created_at AS created FROM tickets WHERE id='g13-a7'`;
    const run = processes();
    const S = Date.now();
    run.restart(S - 2 * MIN);
    await run.tickAt(S);
    expect(offlineKeys(run.all)).toEqual([`offline:D:${(created as Date).toISOString()}`]);
  });
  // Goal 13 (a) round 1.
  /** Sets the time of the ticket's assignment events (assigned, ticket_reassigned). */
  async function assignedAtTime(id: string, at: number) {
    await sql`UPDATE events SET at=${new Date(at)} WHERE ticket_id=${id} AND kind IN ('assigned', 'ticket_reassigned')`;
  }
  /** The notifier's database handle with the assignment-history query counted, and failing while `fail` is set. */
  function historySql() {
    const state = { queries: 0, fail: false };
    const db = ((strings: TemplateStringsArray, ...values: unknown[]) => {
      if (strings.join("?").includes("ticket_reassigned")) {
        state.queries++;
        if (state.fail) return Promise.reject(new Error("injected history failure"));
      }
      return (sql as any)(strings, ...values);
    }) as unknown as Sql;
    return { state, db };
  }
  const graceRecords = async () => (await sql`SELECT count(*)::int AS n FROM events WHERE kind='offline_grace'`)[0].n as number;

  test("g13 (a) A1: a restart a minute after the first gives a never-seen worker with an old assignment a reconnect window: no notice when it reconnects within it", async () => {
    await assign("g13-r1", "D", true);
    await backdate("g13-r1");
    const run = processes();
    const S = Date.now();
    run.restart(S);
    await run.tickAt(S);
    await run.tickAt(S + 30_000);
    expect(await graceRecords()).toBe(1); // the first process's grace, recorded against the assignment
    run.restart(S + MIN);
    await run.tickAt(S + MIN);
    expect(offlineKeys(run.all)).toEqual([]);
    await pin("D"); // its watcher reconnects to the new process
    await run.tickAt(S + MIN + 30_000);
    await run.tickAt(S + 10 * MIN);
    expect(offlineKeys(run.all)).toEqual([]);
  });

  test("g13 (a) A1: a restart loop spaced wider than the reconnect window still reports a never-seen worker, once, on the first scan past the window", async () => {
    await assign("g13-r2", "D", true);
    await backdate("g13-r2");
    const assigned = await assignedAt("g13-r2");
    const run = processes();
    const S = Date.now();
    // The first process gives its grace (90 s) but restarts after 1 min; the second one's first scan is within its window.
    const reportedAt = await restartLoop(run, S, 4, MIN, 30_000);
    expect(offlineKeys(run.all)).toEqual([`offline:D:${assigned}`]);
    expect(reportedAt).toBe(S + MIN + 30_000);
  });

  test("g13 (a) A1: a restart loop at 45 s with the timer started before init (its first scan just inside the window) still reports a never-seen worker, once", async () => {
    await assign("g13-r3", "D", true);
    await backdate("g13-r3");
    const assigned = await assignedAt("g13-r3");
    const run = processes();
    const S = Date.now();
    const gap = 45_000, initMs = 100;
    for (let i = 0; i < 6; i++) {
      const start = S + i * gap;
      const t = run.restart(start);
      // The interval timer started initMs before the start (init) the window is measured from:
      // periodic scans at start + 30 s - initMs, ...; plus the follow-up scan the notifier asks for.
      const ticks = [start];
      for (let at = start + 30_000 - initMs; at < start + gap; at += 30_000) ticks.push(at);
      for (const at of ticks) {
        await run.tickAt(at);
        const followUp = t.notifier["followUpAt"];
        if (followUp !== undefined && followUp < start + gap && !ticks.includes(followUp)) ticks.push(followUp), ticks.sort((a, b) => a - b);
      }
    }
    expect(offlineKeys(run.all)).toEqual([`offline:D:${assigned}`]);
  });

  test("g13 (a) A2: cancelling or reassigning each oldest ticket before 5 min does not move an observed start later while work stays pending", async () => {
    const run = processes();
    const S = Date.now();
    run.restart(S - 2 * MIN); // past the startup grace: nothing records the start
    await assign("g13-c1", "D", true);
    await assignedAtTime("g13-c1", S);
    await run.tickAt(S);
    await run.tickAt(S + MIN);
    // A newer ticket arrives and the oldest one is moved to another worker.
    await assign("g13-c2", "D", true);
    await assignedAtTime("g13-c2", S + 2 * MIN);
    await broker.dispatch(A, "reassign_task", { id: "g13-c1", worker: "C", force: true });
    await run.tickAt(S + 2 * MIN);
    // Again: a newer one, and the (now) oldest one cancelled.
    await assign("g13-c3", "D", true);
    await assignedAtTime("g13-c3", S + 4 * MIN);
    await broker.dispatch(A, "cancel_task", { id: "g13-c2", reason: "moved" });
    await run.tickAt(S + 4 * MIN);
    await run.tickAt(S + 5 * MIN);
    // (C, never seen either, now holds g13-c1: only D is checked.)
    const ofD = () => offlineKeys(run.all).filter(key => key.startsWith("offline:D:"));
    expect(ofD()).toEqual([]);
    await run.tickAt(S + 5 * MIN + 30_000);
    expect(ofD()).toEqual([`offline:D:${new Date(S).toISOString()}`]);
  });

  test("g13 (a) A2/A4: the observed start resets once the pending work drops to zero; new work is timed from its own assignment", async () => {
    const run = processes();
    const S = Date.now();
    run.restart(S - 2 * MIN);
    await assign("g13-c4", "D", true);
    await assignedAtTime("g13-c4", S);
    await run.tickAt(S);
    await run.tickAt(S + 2 * MIN);
    await broker.dispatch(A, "cancel_task", { id: "g13-c4", reason: "dropped" });
    await run.tickAt(S + 3 * MIN); // no pending work: the start is forgotten
    await assign("g13-c5", "D", true);
    await assignedAtTime("g13-c5", S + 4 * MIN);
    await run.tickAt(S + 4 * MIN);
    await run.tickAt(S + 5 * MIN + 30_000);
    await run.tickAt(S + 9 * MIN);
    expect(offlineKeys(run.all)).toEqual([]);
    await run.tickAt(S + 9 * MIN + 30_000);
    expect(offlineKeys(run.all)).toEqual([`offline:D:${new Date(S + 4 * MIN).toISOString()}`]);
  });

  test("g13 (a) A3: the assignment query runs only for never-seen workers without an established period while the rule is on", async () => {
    await assign("g13-q1", "D", true);
    const assigned = Date.parse(await assignedAt("g13-q1"));
    const { state, db } = historySql();
    const run = processes(db);
    const S = Date.now();
    // The rule off, also within the startup grace: no query, and no grace record that would fix the process start.
    const t = run.restart(S);
    t.settings.value = { events: { worker_offline: { enabled: false, minutes: 5 }, long_running: { enabled: false } } };
    await run.tickAt(S);
    await run.tickAt(S + 2 * MIN);
    expect(state.queries).toBe(0);
    expect(await graceRecords()).toBe(0);
    t.settings.value = settings;
    await run.tickAt(S + 3 * MIN);
    expect(state.queries).toBe(1);
    await run.tickAt(assigned + 5 * MIN + 30_000);
    expect(offlineKeys(run.all)).toEqual([`offline:D:${new Date(assigned).toISOString()}`]);
    // Its notice went out: the period is fixed, no further query.
    const queries = state.queries;
    await run.tickAt(assigned + 6 * MIN);
    expect(state.queries).toBe(queries);
    // A later process with that period in the delivery log, or with a grace recorded while never seen: no query.
    run.restart(assigned + 7 * MIN);
    await run.tickAt(assigned + 7 * MIN);
    await run.tickAt(assigned + 9 * MIN);
    expect(state.queries).toBe(queries);
    await sql`DELETE FROM events WHERE kind='offline_grace'`;
    await sql`INSERT INTO events(kind, actor, ticket_id, data) VALUES ('offline_grace', 'D', NULL,
      ${{ actor: "D", since: new Date(assigned - MIN).toISOString(), seen: false }})`;
    const fresh = processes(db);
    fresh.restart(assigned + 10 * MIN);
    await fresh.tickAt(assigned + 10 * MIN);
    await fresh.tickAt(assigned + 11 * MIN);
    expect(state.queries).toBe(queries);
  });

  test("g13 (a) A3: a failing assignment query does not stop the other workers' evaluation; the never-seen worker falls back to the process start", async () => {
    await pin("B");
    await assign("g13-q2", "B");
    await broker.closed(broker.connected.get("B")!);
    const down = (await broker.worker("B")).last_seen!;
    await assign("g13-q3", "D", true);
    await backdate("g13-q3");
    const { state, db } = historySql();
    state.fail = true;
    const run = processes(db);
    const S = Date.parse(down) + 10 * MIN;
    const t = run.restart(S);
    await run.tickAt(S);
    await run.tickAt(S + 2 * MIN);
    expect(state.queries).toBeGreaterThan(0);
    expect(t.logs.some(l => /^Notifier assignment history failed: Error\b/.test(l))).toBe(true);
    expect(offlineKeys(run.all)).toEqual([`offline:B:${down}`]);
    await run.tickAt(S + 5 * MIN);
    expect(offlineKeys(run.all)).toEqual([`offline:B:${down}`]);
    await run.tickAt(S + 5 * MIN + 30_000);
    expect(offlineKeys(run.all)).toEqual([`offline:B:${down}`, `offline:D:${new Date(S).toISOString()}`]);
  });
});
