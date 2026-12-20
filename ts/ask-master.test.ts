// Goal 12, ask_master on the broker: migration 13, the worker's ask_master with its checks and
// limits, the question push to master (capability "questions") and its connect replay,
// answer_question (and the operator's POST /api/questions/:id/answer) with the answer push to the
// worker (capability "ask-master") and its replay until question_delivered, closing on finish,
// stop, reset and release, get_task's questions and the worker_question notice. In process
// (Broker and Dashboard) on a throwaway PostgreSQL database.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth, SignInLimiter, provision } from "./auth";
import { Broker, type SessionKind, type Watcher, aTools, workerTools } from "./core";
import { Dashboard } from "./dashboard";
import { connect, migrate, migrations, type Sql } from "./db";
import { toolsFor } from "./mcp";
import { type Notice, Notifier, normalizeNotifySettings } from "./notify";
import { MASTER_UNAVAILABLE, QuestionError, answerEvent, questionEvent, questionRow } from "./questions";
import { addAdmin, createTestDatabase, dropTestDatabase } from "./testing";

const dir = mkdtempSync(join(tmpdir(), "ticket-ask-"));
const keys = join(dir, "keys");
let dbUrl = "";
let sql: Sql;
let auth: Auth;
let broker: Broker;
let dashboard: Dashboard;
let cookie = "";
const databases: string[] = [];
const fakeServer = { timeout() {} } as any;
const sessions: Record<string, string> = {};
const sockets: Record<string, FakeSocket> = {};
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
const kinds = (ws: FakeSocket, kind: string) => ws.sent.filter(event => event.kind === kind);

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

/** A reconnect of the actor's pinned session: a new fake watcher that goes through the broker's connect replay. */
async function reconnect(actor: string, client: Watcher["client"], capabilities: string[]) {
  broker.connected.delete(actor);
  const ws = fakeSocket(actor, sessions[actor], client, capabilities, true);
  await broker.opened(ws as any);
  sockets[actor] = ws;
  return ws;
}

const A = { actor: "A" };
let seq = 0;
const nextId = (label: string) => `${label}-${++seq}`;
/** A ticket assigned to the worker and claimed by it (running). */
async function running(worker: string, label = "ask"): Promise<string> {
  const id = nextId(label);
  await broker.dispatch(A, "assign_task", { id, worker, body: "work", force: true });
  const claimed = await broker.dispatch({ actor: worker }, "claim_task", { id }, sessions[worker]) as any;
  expect(claimed.claimed_now).toBe(true);
  return id;
}
const ask = (worker: string, args: Record<string, unknown>, capabilities = ASK, session = sessions[worker]) =>
  broker.dispatch({ actor: worker }, "ask_master", args, session, new Set(capabilities)) as Promise<any>;
const answer = (args: Record<string, unknown>, actor = "A") => broker.dispatch({ actor }, "answer_question", args) as Promise<any>;
const delivered = (worker: string, args: Record<string, unknown>) =>
  broker.dispatch({ actor: worker }, "question_delivered", args, sessions[worker], new Set(ASK)) as Promise<any>;
const getTask = (actor: string, id: string) => broker.dispatch({ actor }, "get_task", { id }, actor === "A" ? undefined : sessions[actor]) as Promise<any>;
const question = async (id: number) => (await sql`SELECT * FROM ticket_questions WHERE id=${id}`)[0];
/** Make the worker's questions look older, so the 30 s spacing (or the hour) has passed. */
const age = (worker: string, seconds: number) =>
  sql`UPDATE ticket_questions SET asked_at = asked_at - make_interval(secs => ${seconds}) WHERE worker=${worker}`;

/** The refusal of a call (a promise, or a function started now, so a list of cases runs one at a time). */
async function refused(call: Promise<unknown> | (() => Promise<unknown>)): Promise<{ status: number; message: string; extra: Record<string, unknown> }> {
  try { await (typeof call === "function" ? call() : call); } catch (error: any) {
    return { status: error.status, message: error.message, extra: error instanceof QuestionError ? error.extra : {} };
  }
  throw new Error("expected a refusal");
}

async function api(method: string, path: string, body?: unknown) {
  const request = new Request(`http://x${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: { cookie, "content-type": "application/json", "x-ticket-dashboard": "1" } });
  const response = (await dashboard.handle(request, new URL(request.url), fakeServer))!;
  return { status: response.status, body: await response.json() as any };
}

beforeAll(async () => {
  // B and C: workers whose sessions take answers; D: a worker without the capability; E: the hour
  // limit; F: reset; G: release; H: the notices.
  provision(keys, ["B", "C", "D", "E", "F", "G", "H"], false);
  auth = new Auth(keys);
  dbUrl = await createTestDatabase("askmaster");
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
  await attach("A", "channel", "claude-channel", ["usage-refresh", "model-config", "questions"]);
  await attach("B", "claude", "claude-worker", ASK);
  await attach("C", "codex", "codex-worker", ASK);
  await attach("D", "codex", "codex-worker", []);
  for (const worker of ["E", "F", "G", "H"]) await attach(worker, "claude", "claude-worker", ASK);
});
afterAll(async () => {
  await broker?.settle();
  await sql?.close();
  for (const url of databases) await dropTestDatabase(url);
  if (dbUrl) await dropTestDatabase(dbUrl);
  rmSync(dir, { recursive: true, force: true });
});

describe("migration 13", () => {
  test("on production-shaped data: adds an empty ticket_questions with its checks; a second start is a no-op", async () => {
    const url = await createTestDatabase("askmig");
    databases.push(url);
    const db = connect(url, 2);
    try {
      await db.begin(async tx => {
        await tx`CREATE TABLE schema_migrations (version int PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;
        for (const m of migrations.filter(m => m.version <= 12)) {
          await tx.unsafe(m.sql);
          await tx`INSERT INTO schema_migrations(version) VALUES (${m.version})`;
        }
      });
      // Production-shaped rows from version 12: every status, tiers, a lease, events, messages, notify settings.
      await db`INSERT INTO tickets(id,worker,body,status,result,acknowledged,claimed_at,finished_at,tier,model,effort,model_source) VALUES
        ('q','B','queued work','queued',null,false,null,null,'S',null,null,null),
        ('r','C','running','running',null,false,now(),null,'M','sol-latest','medium','tier'),
        ('d','B','done','done','ok',true,now(),now(),null,'claude-opus-5-5','high','default'),
        ('f','C','failed','failed','no',false,now(),now(),'L',null,null,null),
        ('x','B','cancelled','cancelled',null,true,null,now(),null,null,null,null)`;
      await db`INSERT INTO ticket_leases(ticket_id,actor,paths) VALUES ('r','C',${["ts/**"]})`;
      await db`INSERT INTO events(kind,actor,ticket_id,data) VALUES ('assigned','A','r',${{ worker: "C", body: "running", tier: "M" }}),
        ('claimed','C','r','{}')`;
      await db`INSERT INTO messages(peer,sender,kind,body,ticket_id) VALUES ('A','operator','chat','hello','r')`;
      await db`INSERT INTO notify_settings(settings,extra_events) VALUES (${{ cooldown_minutes: 5 }},${{ sandbox_off: { enabled: false } }})`;
      const tables = ["tickets", "events", "messages", "ticket_leases", "notify_settings", "model_tiers"];
      const snapshot = async () => Object.fromEntries(await Promise.all(tables.map(async table =>
        [table, (await db.unsafe(`SELECT * FROM ${table} ORDER BY ${table === "model_tiers" ? "1, 2" : "1"}`)).map((r: any) => ({ ...r }))] as const)));
      const before = await snapshot();
      await migrate(db);
      expect((await db`SELECT max(version) AS v FROM schema_migrations`)[0].v).toBe(Math.max(...migrations.map(m => m.version)));
      // Migration 14 (Goal 15) adds four empty ticket columns; everything else is unchanged.
      const after = await snapshot();
      for (const row of after.tickets) {
        expect([row.continue_of, row.agent_session, row.continued, row.continue_note]).toEqual([null, null, null, null]);
        delete row.continue_of; delete row.agent_session; delete row.continued; delete row.continue_note;
        // Migration 18 (Goal 28) adds goal and size, NULL on old rows.
        expect([row.goal, row.size]).toEqual([null, null]);
        delete row.goal; delete row.size;
        expect(row.creator).toBeNull();
        delete row.creator;
        // Migration 20 adds owner, NULL here (serve's backfill gives old coordinator tickets their owner).
        expect(row.owner).toBeNull();
        delete row.owner;
      }
      // Migration 20 adds the lease's repo, NULL on old leases (a lease without a repo conflicts with every repo).
      for (const row of after.ticket_leases) {
        expect(row.repo).toBeNull();
        delete row.repo;
      }
      // Migration 17 (Goal 18) seeds the agy tier rows; the claude and codex rows are unchanged.
      expect(after.model_tiers.filter((r: any) => r.kind === "agy").map((r: any) => `${r.tier} ${r.model} ${r.effort}`).sort())
        .toEqual(["L gemini-4-neon xhigh", "M gemini-4-neon high", "S gemini-4-neon medium"]);
      after.model_tiers = after.model_tiers.filter((r: any) => r.kind !== "agy");
      expect(after).toEqual(before);
      expect((await db`SELECT count(*)::int AS n FROM ticket_questions`)[0].n).toBe(0);
      // The checks: one open question per ticket, a known ticket, the statuses, answer and delivery consistency.
      await db`INSERT INTO ticket_questions(ticket_id,worker,body,wait_until) VALUES ('r','C','Which branch?',now() + interval '10 minutes')`;
      await expect(db`INSERT INTO ticket_questions(ticket_id,worker,body,wait_until) VALUES ('r','C','again',now())`).rejects.toThrow();
      await expect(db`INSERT INTO ticket_questions(ticket_id,worker,body,wait_until) VALUES ('nope','C','x',now())`).rejects.toThrow();
      await expect(db`INSERT INTO ticket_questions(ticket_id,worker,body,wait_until,status) VALUES ('d','B','x',now(),'pending')`).rejects.toThrow();
      await expect(db`INSERT INTO ticket_questions(ticket_id,worker,body,wait_until,status) VALUES ('d','B','x',now(),'answered')`).rejects.toThrow();
      await expect(db`INSERT INTO ticket_questions(ticket_id,worker,body,wait_until,status,answer,answered_by,answered_at,delivered_at)
        VALUES ('d','B','x',now(),'answered','y','A',now(),now())`).rejects.toThrow();
      await expect(db`INSERT INTO ticket_questions(ticket_id,worker,body,wait_until,status,answer,answered_by,answered_at,delivered_at,delivered_how)
        VALUES ('d','B','x',now(),'answered','y','A',now(),now(),'email')`).rejects.toThrow();
      await expect(db`INSERT INTO ticket_questions(ticket_id,worker,body,wait_until,status,delivered_at,delivered_how)
        VALUES ('d','B','x',now(),'closed',now(),'live')`).rejects.toThrow();
      await db`INSERT INTO ticket_questions(ticket_id,worker,body,wait_until,status,answer,answered_by,answered_at,delivered_at,delivered_how)
        VALUES ('d','B','x',now(),'answered','y','operator',now(),now(),'attached')`;
      // A second start: nothing runs again, and the rows stay.
      const versions = await db`SELECT version, applied_at FROM schema_migrations ORDER BY version`;
      await migrate(db);
      expect(await db`SELECT version, applied_at FROM schema_migrations ORDER BY version`).toEqual(versions);
      expect((await db`SELECT count(*)::int AS n FROM ticket_questions`)[0].n).toBe(2);
    } finally {
      await db.close();
    }
  });
});

describe("ask_master: who may ask, and the checks", () => {
  test("only the ticket's own worker, while it runs, from its pinned session that declared ask-master", async () => {
    const id = await running("B");
    const queued = nextId("queued");
    await broker.dispatch(A, "assign_task", { id: queued, worker: "B", body: "later", force: true });
    const cases: [() => Promise<unknown>, number, string][] = [
      [() => broker.dispatch(A, "ask_master", { ticket_id: id, body: "?" }), 403, "Worker only"],
      // /mcp: no /v1 session.
      [() => broker.dispatch({ actor: "B" }, "ask_master", { ticket_id: id, body: "?" }), 403, "needs the worker's pinned /v1 session"],
      // Another session than the pinned one.
      [() => ask("B", { ticket_id: id, body: "?" }, ASK, crypto.randomUUID()), 409, "session ended"],
      // D's session declared no ask-master (neither on the call nor on its watcher).
      [() => ask("D", { ticket_id: id, body: "?" }, []), 400, "ask-master capability"],
      [() => ask("C", { ticket_id: id, body: "?" }), 404, "Ticket not found"],
      [() => ask("B", { ticket_id: "missing-1", body: "?" }), 404, "Ticket not found"],
      [() => ask("B", { ticket_id: queued, body: "?" }), 409, `ticket ${queued} is queued; ask_master needs a running ticket`],
      [() => ask("B", { ticket_id: "bad id", body: "?" }), 400, "ticket_id"],
      [() => ask("B", { body: "?" }), 400, "ticket_id"],
      [() => ask("B", { ticket_id: id }), 400, "Invalid or missing text field"],
      [() => ask("B", { ticket_id: id, body: "   " }), 400, "Invalid or missing text field"],
      [() => ask("B", { ticket_id: id, body: "x".repeat(2001) }), 400, "Invalid or missing text field"],
      [() => ask("B", { ticket_id: id, body: "nul \u0000" }), 400, "NUL"],
      [() => ask("B", { ticket_id: id, body: "?", wait_seconds: -1 }), 400, "wait_seconds must be an integer 0..900"],
      [() => ask("B", { ticket_id: id, body: "?", wait_seconds: 901 }), 400, "wait_seconds must be an integer 0..900"],
      [() => ask("B", { ticket_id: id, body: "?", wait_seconds: 60.5 }), 400, "wait_seconds"],
      [() => ask("B", { ticket_id: id, body: "?", wait_seconds: "60" }), 400, "wait_seconds"],
    ];
    for (const [call, status, message] of cases) {
      const refusal = await refused(call);
      expect([refusal.status, refusal.message]).toEqual([status, expect.stringContaining(message)]);
    }
    // None of them stored anything; Code Mode and /mcp workers do not offer it.
    expect((await sql`SELECT count(*)::int AS n FROM ticket_questions WHERE ticket_id IN (${id}, ${queued})`)[0].n).toBe(0);
    expect(workerTools.has("ask_master")).toBe(false);
    expect(toolsFor("worker").map(t => t.name)).not.toContain("ask_master");
    // A 2000-character question is fine; the answer carries the id and wait_until (asked_at + wait_seconds).
    const asked = await ask("B", { ticket_id: id, body: "y".repeat(2000), wait_seconds: 120 });
    expect(asked).toEqual({ question_id: expect.any(Number), ticket_id: id, wait_until: expect.any(String), master: "notified" });
    const row = await question(asked.question_id);
    expect(row).toMatchObject({ ticket_id: id, worker: "B", status: "open", answer: null, delivered_at: null });
    expect(Date.parse(asked.wait_until) - row.asked_at.getTime()).toBe(120_000);
    // The default wait is 300 s.
    await answer({ question_id: asked.question_id, body: "ok" });
    await age("B", 31);
    const plain = await ask("B", { ticket_id: id, body: "and?" });
    expect(Date.parse(plain.wait_until) - (await question(plain.question_id)).asked_at.getTime()).toBe(300_000);
    // 0 means "do not wait" (wait_until = asked_at), 900 is the longest wait.
    for (const seconds of [0, 900]) {
      const [open] = await sql`SELECT id FROM ticket_questions WHERE ticket_id=${id} AND status='open'`;
      await answer({ question_id: Number(open.id), body: "ok" });
      await age("B", 31);
      const bounded = await ask("B", { ticket_id: id, body: `wait ${seconds}?`, wait_seconds: seconds });
      expect(Date.parse(bounded.wait_until) - (await question(bounded.question_id)).asked_at.getTime()).toBe(seconds * 1000);
    }
    const [event] = await sql`SELECT actor, data FROM events WHERE kind='question_asked' AND ticket_id=${id} ORDER BY id LIMIT 1`;
    expect(event.actor).toBe("B");
    expect(event.data).toEqual({ question_id: asked.question_id, worker: "B", body: "y".repeat(2000), wait_until: asked.wait_until,
      master_state: "connected" });
    await broker.dispatch({ actor: "B" }, "finish_task", { id, status: "done", result: "ok" }, sessions.B);
  });

  test("wait_seconds null or absent means the default 300 s", async () => {
    const id = await running("B");
    await age("B", 3600);
    const nulled = await ask("B", { ticket_id: id, body: "null wait?", wait_seconds: null });
    expect(nulled).toMatchObject({ ticket_id: id, master: "notified" });
    expect(Date.parse(nulled.wait_until) - (await question(nulled.question_id)).asked_at.getTime()).toBe(300_000);
    await answer({ question_id: nulled.question_id, body: "ok" });
    await age("B", 31);
    const absent = await ask("B", { ticket_id: id, body: "no wait given?" });
    expect(Date.parse(absent.wait_until) - (await question(absent.question_id)).asked_at.getTime()).toBe(300_000);
    await broker.dispatch({ actor: "B" }, "finish_task", { id, status: "done", result: "ok" }, sessions.B);
  });

  test("limits: one open question per ticket (409 naming it), 5 per ticket, 30 s spacing (429 retry_after)", async () => {
    const id = await running("C");
    const first = await ask("C", { ticket_id: id, body: "first" });
    const open = await refused(ask("C", { ticket_id: id, body: "second" }));
    expect(open).toEqual({ status: 409, message: `question ${first.question_id} is still open on ticket ${id}; wait for its answer`,
      extra: { question_id: first.question_id } });
    await answer({ question_id: first.question_id, body: "a1" });
    // The spacing counts from the worker's last question, on any ticket.
    const spaced = await refused(ask("C", { ticket_id: id, body: "too soon" }));
    expect(spaced.status).toBe(429);
    expect(spaced.message).toContain("at most one question per 30 s");
    expect(spaced.extra.retry_after).toBeGreaterThanOrEqual(1);
    expect(spaced.extra.retry_after).toBeLessThanOrEqual(30);
    for (let n = 2; n <= 5; n++) {
      await age("C", 31);
      const next = await ask("C", { ticket_id: id, body: `question ${n}` });
      await answer({ question_id: next.question_id, body: `a${n}` });
    }
    await age("C", 31);
    expect(await refused(ask("C", { ticket_id: id, body: "sixth" })))
      .toMatchObject({ status: 409, message: `ticket ${id} already has 5 questions (at most 5 per ticket)` });
    // Another ticket of the same worker may ask again.
    await broker.dispatch({ actor: "C" }, "finish_task", { id, status: "done", result: "ok" }, sessions.C);
    const other = await running("C");
    expect((await ask("C", { ticket_id: other, body: "new ticket" })).master).toBe("notified");
    await broker.dispatch({ actor: "C" }, "finish_task", { id: other, status: "done", result: "ok" }, sessions.C);
  });

  test("limits: 12 questions per worker per rolling hour (429 retry_after)", async () => {
    const tickets = [await running("E"), await running("E"), await running("E")];
    for (let n = 0; n < 12; n++) {
      const asked = await ask("E", { ticket_id: tickets[Math.floor(n / 4)], body: `q${n}` });
      await answer({ question_id: asked.question_id, body: "ok" });
      await age("E", 31);
    }
    const limited = await refused(ask("E", { ticket_id: tickets[2], body: "thirteenth" }));
    expect(limited.status).toBe(429);
    expect(limited.message).toContain("at most 12 questions per hour");
    // The oldest is 12 * 31 s old: it leaves the window in about 3600 - 372 s.
    expect(Math.abs((limited.extra.retry_after as number) - (3600 - 372))).toBeLessThanOrEqual(2);
    // Once the oldest is over an hour old, one more fits.
    await age("E", 3600 - 360);
    expect((await ask("E", { ticket_id: tickets[2], body: "after the hour" })).question_id).toBeGreaterThan(0);
    for (const id of tickets) await broker.dispatch({ actor: "E" }, "finish_task", { id, status: "done", result: "ok" }, sessions.E);
  });
});

describe("the question push to master", () => {
  test("live only to a coordinator session that declared questions; otherwise the worker hears at once that master cannot take it", async () => {
    const master = sockets.A;
    const id = await running("B");
    const before = kinds(master, "question").length;
    await age("B", 31);
    const asked = await ask("B", { ticket_id: id, body: "Use the staging DB?", wait_seconds: 300 });
    const pushed = kinds(master, "question").slice(before);
    expect(pushed).toEqual([{ kind: "question", ticket_id: id, question_id: asked.question_id, worker: "B",
      body: "Use the staging DB?", wait_until: asked.wait_until }]);
    await answer({ question_id: asked.question_id, body: "No" });

    // A coordinator session without the capability: nothing is pushed, the question is stored.
    const plain = fakeSocket("A", sessions.A, "claude-channel", ["usage-refresh", "model-config"]);
    broker.connected.set("A", plain as any);
    await age("B", 31);
    const incapable = await ask("B", { ticket_id: id, body: "Delete the cache?" });
    expect(incapable).toEqual({ question_id: expect.any(Number), ticket_id: id, wait_until: expect.any(String),
      master: "unavailable", note: MASTER_UNAVAILABLE });
    expect(plain.sent.filter(e => e.kind === "question")).toEqual([]);
    expect((await question(incapable.question_id)).status).toBe("open");
    expect((await sql`SELECT data->>'master_state' AS m FROM events WHERE kind='question_asked' AND data->>'question_id'=${String(incapable.question_id)}`)[0].m)
      .toBe("incapable");
    await answer({ question_id: incapable.question_id, body: "Yes" });

    // Master offline.
    broker.connected.delete("A");
    await age("B", 31);
    const offline = await ask("B", { ticket_id: id, body: "Anyone?" });
    expect(offline.master).toBe("unavailable");
    expect((await sql`SELECT data->>'master_state' AS m FROM events WHERE kind='question_asked' AND data->>'question_id'=${String(offline.question_id)}`)[0].m)
      .toBe("offline");
    broker.connected.set("A", master as any);
    await answer({ question_id: offline.question_id, body: "Here" });
    await broker.dispatch({ actor: "B" }, "finish_task", { id, status: "done", result: "ok" }, sessions.B);
  });

  test("replays on connect: the open questions on running tickets, oldest first, once (not from the backlog again)", async () => {
    const one = await running("B"), two = await running("C");
    broker.connected.delete("A");
    await age("B", 31);
    await age("C", 31);
    const q1 = await ask("B", { ticket_id: one, body: "first?" });
    const q2 = await ask("C", { ticket_id: two, body: "second?" });
    // Not replayed: an answered question and a closed one.
    const done = await running("H");
    const q3 = await ask("H", { ticket_id: done, body: "closed soon" });
    await broker.dispatch({ actor: "H" }, "finish_task", { id: done, status: "done", result: "ok" }, sessions.H);
    expect((await question(q3.question_id)).status).toBe("closed");
    // A session without the capability gets no replay.
    const old = await reconnect("A", "claude-channel", ["usage-refresh", "model-config"]);
    expect(kinds(old, "question")).toEqual([]);
    const ws = await reconnect("A", "claude-channel", ["usage-refresh", "model-config", "questions"]);
    const replayed = kinds(ws, "question");
    expect(replayed.map(e => e.question_id)).toEqual([q1.question_id, q2.question_id]);
    expect(replayed[0]).toEqual({ kind: "question", ticket_id: one, question_id: q1.question_id, worker: "B", body: "first?",
      wait_until: q1.wait_until });
    // A question pushed while the replay runs is sent once (the backlog skips what the replay sent).
    const racing = fakeSocket("A", sessions.A, "claude-channel", ["questions"], true);
    broker.connected.set("A", racing as any);
    (broker as any).live(racing, { type: "event", event: { kind: "question", question_id: q1.question_id }, ticketKey: `question:${q1.question_id}` });
    broker.connected.delete("A");
    await broker.opened(racing as any);
    expect(kinds(racing, "question").map(e => e.question_id)).toEqual([q1.question_id, q2.question_id]);
    sockets.A = racing;
    for (const [worker, id] of [["B", one], ["C", two]] as const) {
      await broker.dispatch({ actor: worker }, "finish_task", { id, status: "done", result: "ok" }, sessions[worker]);
    }
  });
});

describe("answer_question and the answer push", () => {
  test("the coordinator answers an open question; checks, event, get_task's questions, live push only with ask-master", async () => {
    const id = await running("C");
    await age("C", 31);
    const asked = await ask("C", { ticket_id: id, body: "Which port?", wait_seconds: 60 });
    const refusals: [() => Promise<unknown>, number, string][] = [
      [() => answer({ question_id: asked.question_id, body: "x" }, "C"), 403, "Coordinator only"],
      [() => answer({ question_id: 0, body: "x" }), 400, "question_id"],
      [() => answer({ question_id: "1", body: "x" }), 400, "question_id"],
      [() => answer({ question_id: asked.question_id }), 400, "Invalid or missing text field"],
      [() => answer({ question_id: asked.question_id, body: "z".repeat(4001) }), 400, "Invalid or missing text field"],
      [() => answer({ question_id: 999999, body: "x" }), 404, "Question not found"],
    ];
    for (const [call, status, message] of refusals) {
      const refusal = await refused(call);
      expect([refusal.status, refusal.message]).toEqual([status, expect.stringContaining(message)]);
    }
    const before = kinds(sockets.C, "answer").length;
    const body = "8080. ".repeat(600).slice(0, 4000);
    const answered = await answer({ question_id: asked.question_id, body });
    expect(answered).toMatchObject({ id: asked.question_id, status: "answered", answer: body, answered_by: "A", delivered_at: null });
    expect(kinds(sockets.C, "answer").slice(before)).toEqual([{ kind: "answer", question_id: asked.question_id, ticket_id: id, body }]);
    expect(await refused(answer({ question_id: asked.question_id, body: "again" })))
      .toMatchObject({ status: 409, message: `question ${asked.question_id} is already answered (by A)` });
    const [event] = await sql`SELECT actor, data FROM events WHERE kind='question_answered' AND ticket_id=${id}`;
    expect(event).toEqual({ actor: "A", data: { question_id: asked.question_id, worker: "C", by: "A", late: false } });
    // get_task lists the ticket's questions, for the worker and the coordinator.
    for (const actor of ["C", "A"]) {
      const task = await getTask(actor, id);
      expect(task.questions).toEqual([expect.objectContaining({ id: asked.question_id, worker: "C", body: "Which port?",
        status: "answered", answer: body, answered_by: "A" })]);
    }
    expect(aTools.has("answer_question")).toBe(true);
    expect(toolsFor("coordinator").map(t => t.name)).toContain("answer_question");
    // A worker session without ask-master gets no push (D cannot ask; its question is inserted directly).
    const other = await running("D");
    const [row] = await sql`INSERT INTO ticket_questions(ticket_id,worker,body,wait_until) VALUES (${other},'D','direct',now()) RETURNING id`;
    await answer({ question_id: Number(row.id), body: "fine" });
    expect(kinds(sockets.D, "answer")).toEqual([]);
    for (const [worker, ticket] of [["C", id], ["D", other]] as const) {
      await broker.dispatch({ actor: worker }, "finish_task", { id: ticket, status: "done", result: "ok" }, sessions[worker]);
    }
  });

  test("the operator answers from the dashboard API (by operator, a note to master); a late answer is marked late", async () => {
    const id = await running("B");
    await age("B", 31);
    const asked = await ask("B", { ticket_id: id, body: "Ship it?", wait_seconds: 30 });
    await sql`UPDATE ticket_questions SET wait_until = now() - interval '1 second' WHERE id=${asked.question_id}`;
    expect((await api("POST", `/api/questions/${asked.question_id}/answer`, {})).status).toBe(400);
    expect((await api("POST", "/api/questions/999999/answer", { body: "x" })).status).toBe(404);
    expect((await api("POST", "/api/questions/abc/answer", { body: "x" })).status).toBe(404);
    const masterNotes = kinds(sockets.A, "message").length;
    const response = await api("POST", `/api/questions/${asked.question_id}/answer`, { body: "Yes, ship it" });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ id: asked.question_id, status: "answered", answered_by: "operator", answer: "Yes, ship it" });
    const [event] = await sql`SELECT actor, data FROM events WHERE kind='question_answered' AND ticket_id=${id}`;
    expect(event).toEqual({ actor: "operator", data: { question_id: asked.question_id, worker: "B", by: "operator", late: true } });
    const [note] = await sql`SELECT peer, sender, kind, body FROM messages WHERE ticket_id=${id} AND kind='note' ORDER BY id DESC LIMIT 1`;
    expect(note).toEqual({ peer: "A", sender: "operator", kind: "note",
      body: `Operator answered B's question ${asked.question_id} on ${id}: Yes, ship it` });
    expect(kinds(sockets.A, "message").slice(masterNotes).map(m => m.body)).toEqual([note.body]);
    expect(kinds(sockets.B, "answer").at(-1)).toEqual({ kind: "answer", question_id: asked.question_id, ticket_id: id, body: "Yes, ship it" });
    // Master's own answer now meets 409.
    expect((await refused(answer({ question_id: asked.question_id, body: "No" }))).status).toBe(409);
    expect((await api("POST", `/api/questions/${asked.question_id}/answer`, { body: "again" })).status).toBe(409);
    await broker.dispatch({ actor: "B" }, "finish_task", { id, status: "done", result: "ok" }, sessions.B);
  });

  test("an answer not reported delivered replays on reconnect while the ticket runs; question_delivered ends that", async () => {
    const id = await running("C");
    await age("C", 31);
    const asked = await ask("C", { ticket_id: id, body: "Retry the job?" });
    broker.connected.delete("C");
    await answer({ question_id: asked.question_id, body: "Yes, once" });
    const expected = { kind: "answer", question_id: asked.question_id, ticket_id: id, body: "Yes, once" };
    // A session without ask-master gets no replay.
    expect(kinds(await reconnect("C", "codex-worker", []), "answer")).toEqual([]);
    expect(kinds(await reconnect("C", "codex-worker", ASK), "answer")).toEqual([expected]);
    // Live delivery is not "delivered" until the adapter says so: the next reconnect replays it again.
    expect(kinds(await reconnect("C", "codex-worker", ASK), "answer")).toEqual([expected]);
    // question_delivered: checks, then the first report counts and later ones change nothing.
    const checks: [() => Promise<unknown>, number, string][] = [
      [() => delivered("C", { question_id: asked.question_id, how: "email" }), 400, "how must be live, late or attached"],
      [() => delivered("C", { question_id: asked.question_id }), 400, "how must be"],
      [() => delivered("B", { question_id: asked.question_id, how: "live" }), 404, "Question not found"],
      [() => broker.dispatch(A, "question_delivered", { question_id: asked.question_id, how: "live" }), 403, "Worker only"],
      [() => broker.dispatch({ actor: "C" }, "question_delivered", { question_id: asked.question_id, how: "live" }), 403, "pinned /v1 session"],
    ];
    for (const [call, status, message] of checks) {
      const refusal = await refused(call);
      expect([refusal.status, refusal.message]).toEqual([status, expect.stringContaining(message)]);
    }
    const streamed: any[] = [];
    const unsubscribe = broker.subscribe((kind, data) => { if (kind === "event") streamed.push(data); });
    let first: any;
    try {
      first = await delivered("C", { question_id: asked.question_id, how: "late" });
      expect(first).toMatchObject({ id: asked.question_id, delivered_how: "late", delivered_at: expect.any(String) });
      expect(await delivered("C", { question_id: asked.question_id, how: "live" })).toEqual(first);
      await broker.settle();
    } finally { unsubscribe(); }
    // The first report is audited and streamed (the dashboard's open ticket refreshes its delivery line); a repeat is not.
    const events = await sql`SELECT kind, actor, ticket_id, data FROM events WHERE kind='question_delivered' AND ticket_id=${id}`;
    expect(events.map((e: any) => ({ ...e }))).toEqual([{ kind: "question_delivered", actor: "C", ticket_id: id,
      data: { question_id: asked.question_id, worker: "C", how: "late" } }]);
    expect(streamed.filter(e => e.kind === "question_delivered")).toEqual([expect.objectContaining({ kind: "question_delivered", actor: "C",
      ticket_id: id, data: { question_id: asked.question_id, worker: "C", how: "late" } })]);
    expect(kinds(await reconnect("C", "codex-worker", ASK), "answer")).toEqual([]);
    // An unanswered question cannot be delivered.
    await age("C", 31);
    const open = await ask("C", { ticket_id: id, body: "And now?" });
    expect(await refused(delivered("C", { question_id: open.question_id, how: "live" })))
      .toMatchObject({ status: 409, message: `question ${open.question_id} has no answer` });
    // An undelivered answer on a finished ticket is not replayed.
    await answer({ question_id: open.question_id, body: "Later" });
    await broker.dispatch({ actor: "C" }, "finish_task", { id, status: "done", result: "ok" }, sessions.C);
    expect(kinds(await reconnect("C", "codex-worker", ASK), "answer")).toEqual([]);
  });
});

describe("closing open questions", () => {
  const closed = async (ticket: string) => (await sql`SELECT actor, data FROM events WHERE kind='question_closed' AND ticket_id=${ticket}`)
    .map((r: any) => ({ actor: r.actor, data: r.data }));

  test("finish_task, the operator's stop, a reset and a release close the ticket's open question", async () => {
    // finish
    const finished = await running("B");
    await age("B", 31);
    const q1 = await ask("B", { ticket_id: finished, body: "?" });
    await broker.dispatch({ actor: "B" }, "finish_task", { id: finished, status: "failed", result: "gave up" }, sessions.B);
    expect((await question(q1.question_id)).status).toBe("closed");
    expect(await closed(finished)).toEqual([{ actor: "B", data: { question_id: q1.question_id, worker: "B", reason: "finished" } }]);
    expect(await refused(answer({ question_id: q1.question_id, body: "late" })))
      .toMatchObject({ status: 409, message: `question ${q1.question_id} is closed: its ticket ${finished} no longer waits for it` });
    // stop (the ticket keeps running until the worker finishes it)
    const stopped = await running("C");
    await age("C", 31);
    const q2 = await ask("C", { ticket_id: stopped, body: "?" });
    await broker.stop("C", stopped);
    expect((await question(q2.question_id)).status).toBe("closed");
    expect(await closed(stopped)).toEqual([{ actor: "operator", data: { question_id: q2.question_id, worker: "C", reason: "stopped" } }]);
    await broker.dispatch({ actor: "C" }, "finish_task", { id: stopped, status: "failed", result: "stopped" }, sessions.C);
    expect(await closed(stopped)).toHaveLength(1);
    // reset
    const reset = await running("F");
    const q3 = await ask("F", { ticket_id: reset, body: "?" });
    await broker.resetSession("F");
    expect((await question(q3.question_id)).status).toBe("closed");
    expect(await closed(reset)).toEqual([{ actor: "operator", data: { question_id: q3.question_id, worker: "F", reason: "reset" } }]);
    // release (the worker's own clean stop)
    const released = await running("G");
    const q4 = await ask("G", { ticket_id: released, body: "?" });
    await broker.releaseSession("G", sessions.G, "stop");
    expect((await question(q4.question_id)).status).toBe("closed");
    expect(await closed(released)).toEqual([{ actor: "G", data: { question_id: q4.question_id, worker: "G", reason: "released" } }]);
    // An answered question stays answered when its ticket ends.
    const kept = await running("B");
    await age("B", 31);
    const q5 = await ask("B", { ticket_id: kept, body: "?" });
    await answer({ question_id: q5.question_id, body: "!" });
    await broker.dispatch({ actor: "B" }, "finish_task", { id: kept, status: "done", result: "ok" }, sessions.B);
    expect((await question(q5.question_id)).status).toBe("answered");
    expect(await closed(kept)).toEqual([]);
  });
});

describe("get_task's questions", () => {
  test("a worker sees only its own questions on its ticket; the coordinator sees all", async () => {
    const id = await running("B");
    await age("B", 3600);
    const own = await ask("B", { ticket_id: id, body: "mine?" });
    // Another worker's question on the same ticket (as an earlier owner's would be).
    const [foreign] = await sql`INSERT INTO ticket_questions(ticket_id,worker,body,wait_until,status)
      VALUES (${id},'C','not yours',now(),'closed') RETURNING id`;
    expect((await getTask("B", id)).questions.map((q: any) => q.id)).toEqual([own.question_id]);
    expect((await getTask("A", id)).questions.map((q: any) => q.id)).toEqual([own.question_id, Number(foreign.id)]);
    await broker.dispatch({ actor: "B" }, "finish_task", { id, status: "done", result: "ok" }, sessions.B);
  });

  test("the ownership check and the questions come from one snapshot: a reassignment in between shows the old owner nothing", async () => {
    const id = nextId("snap");
    await broker.dispatch(A, "assign_task", { id, worker: "B", body: "work", force: true });
    // Right after get_task's first read of the ticket, the ticket moves to C, which claims it and asks.
    const original = (broker as any).sql;
    let fired = false;
    const after = async (text: string) => {
      if (fired || !/FROM tickets\b/.test(text)) return;
      fired = true;
      await original`UPDATE tickets SET worker='C', status='running', claimed_at=now() WHERE id=${id}`;
      await original`INSERT INTO ticket_questions(ticket_id,worker,body,wait_until) VALUES (${id},'C','the new owner asks',now())`;
    };
    (broker as any).sql = new Proxy(original, {
      apply: async (target, self, args) => {
        const rows = await Reflect.apply(target, self, args);
        if (Array.isArray(args[0])) await after(args[0].join("?"));
        return rows;
      },
      get: (target, prop) => prop === "unsafe"
        ? async (text: string, ...rest: unknown[]) => { const rows = await target.unsafe(text, ...rest); await after(text); return rows; }
        : Reflect.get(target, prop),
    });
    let seen: any;
    try { seen = await getTask("B", id); } finally { (broker as any).sql = original; }
    expect(fired).toBe(true);
    expect(seen).toMatchObject({ id, worker: "B", status: "queued", questions: [] });
    expect((await getTask("A", id)).questions.map((q: any) => q.body)).toEqual(["the new owner asks"]);
    await broker.dispatch({ actor: "C" }, "finish_task", { id, status: "done", result: "ok" }, sessions.C);
  });
});

describe("question and answer pushes: once per socket, and only while still current", () => {
  const flush = (pushes: unknown[]) => (broker as any).flush(pushes);

  test("a fan-out delayed past the replay sends nothing the socket already got (questions and answers)", async () => {
    const id = await running("B");
    await age("B", 3600);
    broker.connected.delete("A");
    const asked = await ask("B", { ticket_id: id, body: "once?" });
    const master = await reconnect("A", "claude-channel", ["usage-refresh", "model-config", "questions"]);
    expect(kinds(master, "question").map(e => e.question_id)).toEqual([asked.question_id]);
    expect(master.data.replaying).toBe(false);
    // The ask's post-commit fan-out, delayed past the replay, twice.
    const pushed = questionEvent(questionRow(await question(asked.question_id)));
    await flush([{ type: "question", event: pushed }, { type: "question", event: pushed }]);
    expect(kinds(master, "question")).toHaveLength(1);
    // The answer: replayed on the worker's reconnect, then its delayed fan-out (twice) sends nothing more.
    broker.connected.delete("B");
    await answer({ question_id: asked.question_id, body: "yes" });
    const worker = await reconnect("B", "claude-worker", ASK);
    expect(kinds(worker, "answer").map(e => e.question_id)).toEqual([asked.question_id]);
    const reply = answerEvent(questionRow(await question(asked.question_id)));
    await flush([{ type: "answer", worker: "B", event: reply }, { type: "answer", worker: "B", event: reply }]);
    expect(kinds(worker, "answer")).toHaveLength(1);
    // A live socket (no replay) gets a repeated fan-out once too.
    await age("B", 3600);
    const second = await ask("B", { ticket_id: id, body: "and once more?" });
    const again = questionEvent(questionRow(await question(second.question_id)));
    await flush([{ type: "question", event: again }]);
    expect(kinds(master, "question").map(e => e.question_id)).toEqual([asked.question_id, second.question_id]);
    await broker.dispatch({ actor: "B" }, "finish_task", { id, status: "done", result: "ok" }, sessions.B);
  });

  test("the backlog skips a question closed and an answer reported delivered after it was queued", async () => {
    const id = await running("C");
    await age("C", 3600);
    const asked = await ask("C", { ticket_id: id, body: "closed before the backlog drains?" });
    const pushed = questionEvent(questionRow(await question(asked.question_id)));
    const racing = fakeSocket("A", sessions.A, "claude-channel", ["usage-refresh", "model-config", "questions"], true);
    (broker as any).live(racing, { type: "event", event: pushed, ticketKey: `question:${asked.question_id}` });
    await broker.dispatch({ actor: "C" }, "finish_task", { id, status: "done", result: "ok" }, sessions.C);
    broker.connected.delete("A");
    await broker.opened(racing as any);
    expect(kinds(racing, "question")).toEqual([]);
    sockets.A = racing;

    const other = await running("C");
    await age("C", 3600);
    const second = await ask("C", { ticket_id: other, body: "delivered before the backlog drains?" });
    await answer({ question_id: second.question_id, body: "yes" });
    const reply = answerEvent(questionRow(await question(second.question_id)));
    const worker = fakeSocket("C", sessions.C, "codex-worker", ASK, true);
    (broker as any).live(worker, { type: "event", event: reply, ticketKey: `answer:${second.question_id}` });
    await delivered("C", { question_id: second.question_id, how: "live" });
    broker.connected.delete("C");
    await broker.opened(worker as any);
    expect(kinds(worker, "answer")).toEqual([]);
    sockets.C = worker;
    await broker.dispatch({ actor: "C" }, "finish_task", { id: other, status: "done", result: "ok" }, sessions.C);
  });

  test("an operator message whose delivery another path records between the replay's read and its write does not stall the socket", async () => {
    const id = await running("C");
    await age("C", 3600);
    const asked = await ask("C", { ticket_id: id, body: "stall?" });
    broker.connected.delete("C");
    await answer({ question_id: asked.question_id, body: "no" });
    const { message } = await broker.operatorMessage("C", "hello", id);
    // The previous socket's post-commit write lands after the replay read the message as pending.
    const markDelivered = (broker as any).markDelivered;
    (broker as any).markDelivered = async function (this: unknown, pending: { id: number }) {
      (broker as any).markDelivered = markDelivered;
      await sql`UPDATE messages SET delivered_at=now() WHERE id=${pending.id}`;
      return markDelivered.call(this, pending);
    };
    const ws = await reconnect("C", "codex-worker", ASK);
    expect(kinds(ws, "message").map(m => m.message_id)).toEqual([message.id]);
    // The replay went on (the answer) and ended: live pushes are sent at once, not held.
    expect(kinds(ws, "answer").map(e => e.question_id)).toEqual([asked.question_id]);
    expect(ws.data.replaying).toBe(false);
    const later = await broker.operatorMessage("C", "still there?", id);
    expect(kinds(ws, "message").map(m => m.message_id)).toEqual([message.id, later.message.id]);
    await broker.dispatch({ actor: "C" }, "finish_task", { id, status: "done", result: "ok" }, sessions.C);
  });
});

describe("a pending stop", () => {
  test("ask_master is refused (409) on a ticket the operator asked to stop", async () => {
    const id = await running("C");
    await age("C", 3600);
    await broker.stop("C", id);
    expect(await refused(ask("C", { ticket_id: id, body: "may I go on?" })))
      .toMatchObject({ status: 409, message: `ticket ${id} has a pending stop; ask_master is refused` });
    expect((await sql`SELECT count(*)::int AS n FROM ticket_questions WHERE ticket_id=${id}`)[0].n).toBe(0);
    await broker.dispatch({ actor: "C" }, "finish_task", { id, status: "failed", result: "stopped" }, sessions.C);
  });
});

describe("the worker_question notice", () => {
  test("only when master cannot take the question, or it is open 10 min while the ticket runs; otherwise silent", async () => {
    let clock = Date.now();
    const notices: Notice[] = [];
    let enabled = true;
    const notifier = new Notifier({ sql, broker, publicUrl: "https://broker.example", startedAt: Date.now() - 600_000, now: () => clock,
      settings: async () => normalizeNotifySettings({ events: { worker_question: { enabled } } }),
      deliver: async notice => { if (notice.event === "worker_question") notices.push(notice); return { sent: 1, failed: 0 }; } });
    await notifier.tick();
    notices.length = 0;
    const words = "word ".repeat(100);
    const master = sockets.A;

    // Master connected with the capability: silent at first.
    const live = await running("H");
    await age("H", 31);
    const q1 = await ask("H", { ticket_id: live, body: "Live one? " + words });
    const quick = await running("B");
    await age("B", 31);
    const q2 = await ask("B", { ticket_id: quick, body: "Answered quickly?" });
    await notifier.tick();
    expect(notices).toEqual([]);
    await answer({ question_id: q2.question_id, body: "yes" });

    // Master offline: at once, with the worker, the ticket, the question id and the first 300 characters.
    broker.connected.delete("A");
    const away = await running("C");
    await age("C", 31);
    const q3 = await ask("C", { ticket_id: away, body: `Line one\n\nline two ${words}` });
    broker.connected.set("A", master as any);
    await notifier.tick();
    expect(notices.map(n => [n.key, n.event, n.severity])).toEqual([[`question:${q3.question_id}`, "worker_question", "info"]]);
    const excerpt = `Line one line two ${words}`.slice(0, 299) + "…";
    expect(notices[0].text).toBe(`🔵 ❓ C asks about ${away} (question ${q3.question_id}; A is offline): ${excerpt}\n`
      + `https://broker.example/dashboard/#tickets/${away}`);
    // Once per question.
    await notifier.tick();
    expect(notices).toHaveLength(1);

    // Ten minutes on: the open question on a running ticket; not the answered one, not the offline one again.
    clock += 10 * 60_000 + 5_000;
    await notifier.tick();
    expect(notices.map(n => n.key)).toEqual([`question:${q3.question_id}`, `question:${q1.question_id}`]);
    expect(notices[1].text).toStartWith(`🔵 ❓ H asks about ${live} (question ${q1.question_id}; unanswered for 10 min): Live one? word word`);

    // A question closed or answered before its ten minutes is never announced; nor with the rule off.
    const closing = await running("B");
    await age("B", 31);
    const q4 = await ask("B", { ticket_id: closing, body: "Closed first?" });
    await broker.dispatch({ actor: "B" }, "finish_task", { id: closing, status: "done", result: "ok" }, sessions.B);
    enabled = false;
    broker.connected.delete("A");
    const muted = await running("E");
    await age("E", 3600);
    const q5 = await ask("E", { ticket_id: muted, body: "Muted?" });
    broker.connected.set("A", master as any);
    clock += 20 * 60_000;
    await notifier.tick();
    expect(notices.map(n => n.key)).toEqual([`question:${q3.question_id}`, `question:${q1.question_id}`]);
    expect([q4, q5].every(q => q.question_id > 0)).toBe(true);
    notifier.stop();
  });

  test("once per question, recorded durably: not again after a rule toggle past the cooldown, nor after a restart", async () => {
    let clock = Date.now();
    const notices: Notice[] = [];
    let enabled = true;
    const make = () => new Notifier({ sql, broker, publicUrl: null, startedAt: Date.now() - 600_000, now: () => clock,
      lastSent: new Map(), settings: async () => normalizeNotifySettings({ events: { worker_question: { enabled } } }),
      deliver: async notice => { if (notice.event === "worker_question") notices.push(notice); return { sent: 1, failed: 0 }; } });
    const notifier = make();
    await notifier.tick();
    const master = sockets.A;
    broker.connected.delete("A");
    const id = await running("H");
    await age("H", 3600);
    const asked = await ask("H", { ticket_id: id, body: "Once only?" });
    broker.connected.set("A", master as any);
    const key = `question:${asked.question_id}`;
    const mine = () => notices.filter(n => n.key === key);
    await notifier.tick();
    expect(mine()).toHaveLength(1);
    expect((await question(asked.question_id)).notified_at).toBeInstanceOf(Date);
    // The rule off for a scan, then on again once the 30 min cooldown has passed.
    enabled = false;
    clock += 60_000;
    await notifier.tick();
    enabled = true;
    clock += 31 * 60_000;
    await notifier.tick();
    expect(mine()).toHaveLength(1);
    // A restart whose delivery log no longer has the key; also once the 10 minutes have passed.
    notifier.stop();
    const restarted = make();
    await restarted.tick();
    clock += 20 * 60_000;
    await restarted.tick();
    expect(mine()).toHaveLength(1);
    restarted.stop();
    await broker.dispatch({ actor: "H" }, "finish_task", { id, status: "done", result: "ok" }, sessions.H);
  });
});
