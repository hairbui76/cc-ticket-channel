// The web chat's broker half (docs/superpowers/specs/2027-01-02-web-chat-design.md): chats and their
// messages (migration 23), who answers (the rule is ts/chat-pick.ts), the running answers, and the
// protocol between the broker and a worker's chat lane. ts/dashboard.ts routes /api/chats here and
// ts/broker.ts /v1/chat. The stored rows are the truth; only the text of an answer being written is
// ahead of them in memory. Tickets share nothing with it but the write queue and the worker's socket.
//
// WORKER PROTOCOL (the Claude, Codex and Gemini chat lanes follow this)
//
// 1. Offer. A worker that can chat adds these tokens to X-Ticket-Capabilities (separated by commas, the
//    whole header up to 200 characters) on GET /v1/events:
//      web-chat               it answers chats; without this it is never offered
//      web-chat-lane.<n>      answers it may write at once (1 or 2, default 2)
//      web-chat-machine.<h>   16 to 32 hex digits, a hash of the machine; workers with the same hash
//                             share the machine's limit (absent: the worker counts as its own machine)
// 2. Pushes on that socket (JSON). Unknown fields are to be ignored.
//      {kind:"chat_turn", turn, chat, session_id, transcript, model, effort, offset}
//          Answer the turn. session_id: resume this session of yours; null: open a new one, and when
//          `transcript` is true feed it the transcript first. model or effort null: your default; any
//          other value is exact, never replace it. The push comes again, with the same turn, each time
//          you (re)connect while the turn is running on you: if you know the turn, send your text from
//          `offset` on; if you do not (a new process), answer again from offset 0.
//      {kind:"chat_stop", turn}
//          Interrupt the answer and post its end with state "stopped". You have STOP_MS (8 s); kill the
//          process after 5 s. The broker then closes the turn itself. An unknown turn is ignored.
//      {kind:"chat_close", chat}
//          The chat's session is not used any more: close it, and drop what you keep of it. If a turn
//          of the chat is still running, do so after it ended.
// 3. HTTP, with the same bearer key and X-Ticket-Session as the socket. Only the process whose socket is
//    connected may call (else 503: reconnect, then go on), and only for a turn running on it (else
//    409: drop the turn). 503 is temporary: try again with a pause. 404 "Unknown endpoint": the chat is
//    switched off. One request per turn at a time.
//      GET  /v1/chat/turns/<turn>             -> {turn, chat, text, files}   the user's message
//      GET  /v1/chat/turns/<turn>/transcript  -> {title, instructions, messages:[{role,text}], omitted}
//          The conversation before that message, oldest first: the first message, then the newest up to
//          120,000 characters; `omitted` messages were left out between them. Of the oldest of the
//          last ones only the end may be there; it says so itself.
//      POST /v1/chat/turns/<turn>/delta {offset, text, agents?} -> {offset, stop?}
//          At most one every 50 ms, text up to 64,000 characters, the body up to 256 KB. Offsets count
//          UTF-16 units (JavaScript's string length). `text` goes at `offset`. The answer's offset is
//          what the broker holds: always go on from there. It is lower than expected after a gap (send
//          the missing part). A delta at offset 0 replaces everything. stop:true: as chat_stop.
//          agents, when present, replaces the subagent rows: [{id, name, job, action, tokens, tools,
//          state: "running"|"done"|"failed"|"stopped", started_at, finished_at}], at most 20.
//      POST /v1/chat/turns/<turn>/end {state, length, session_id, title?, model?, effort?, error?, tokens?, agents?}
//             -> {ended:true, state} or {ended:false, offset}
//          state "done", "stopped", "failed" (with error), or "unavailable": you cannot answer now (no
//          memory, no quota), somebody else takes the turn and you get none for 30 s. length: the
//          whole text's length; ended:false means the broker holds another length: send the text from
//          `offset` and end again. session_id: what a next turn resumes, null when the session broke.
//          title: a better chat title, used once. tokens: {input, cached_input, cache_creation, output}.
//          Posting the same end again is harmless.
//    Token events of a chat go to POST /v1/tokens as usual, with chat_id set to the chat and no ticket_id.
//
// PAGE EVENTS (SSE "chat", only to the pages of the chat's owner)
//      {type:"delta", chat, message, offset, text, reset?}  text goes at offset. An offset above what the
//          page has is a gap: fetch the chat. Below: already in the fetched text, drop it. reset: start over.
//      {type:"agents", chat, message, agents}   {type:"changed", chat}: fetch it   {type:"deleted", chat}
import type { ServerWebSocket } from "bun";
import { RequestError, isObject, storableText } from "./auth";
import { type Candidate, type ChatType, type Choice, type Wait, AUTO_MAX_SHARE, modelFor, parseChoice, pick, worstWindow } from "./chat-pick";
import type { Broker, Watcher } from "./core";
import { type Db, iso } from "./db";
import { describeError } from "./describe-error";
import { queueDepths } from "./leases";
import type { ModelConfigReport } from "./model-config";
import { tierKind } from "./ticket-model";

/** Body limit of a worker's delta and end, and of the admin's posts. */
export const CHAT_BODY_MAX = 256 * 1024;
export const DELTA_MAX = 64_000;
/** One answer's text; a longer one is stopped with its text kept. */
export const ANSWER_MAX = 400_000;
export const MESSAGE_MAX = 32_000;
export const TRANSCRIPT_MAX = 120_000;
/** Less than this of a message that does not fit says nothing. */
const CUT_MIN = 1000;
export const MACHINE_MAX = 6;
export const CHATS_MAX = 2000;
export const ROWS_MAX = 2000;
const WAITING_MAX = 5;
const ATTEMPTS_MAX = 3;
const TITLE_MAX = 60;
const READ_CHARS = 2_000_000;
const EMIT_MS = 50;
const EMIT_CHARS = 32_000;
const STORE_MS = 5000;
export const STOP_MS = 8000;
export const ANSWER_MS = 10 * 60_000;
/** A worker whose socket is gone has this long to come back before its answer goes to another. */
export const GRACE_MS = 15_000;
/** After a broker start the workers reconnect with a backoff. */
const START_GRACE_MS = 60_000;
const COOL_MS = 30_000;
const WAKE_MS = 15_000;
const SHARE_MS = 60_000;
const OPEN_MS = 15 * 60_000;
export const DELETED_DAYS = 7;
const DAY_MS = 86_400_000;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const LOST_DETAIL = "Hidden reasoning and the results of earlier web searches are not carried over.";

type State = "waiting" | "writing" | "done" | "stopped" | "failed";
export type Agent = {
  id: string; name: string; job: string; action: string; tokens: number | null; tools: number | null;
  state: "running" | "done" | "failed" | "stopped"; started_at: string | null; finished_at: string | null;
};
type Tokens = { input: number | null; cached_input: number | null; cache_creation: number | null; output: number | null };
/** An answer being written. Its text is stored every 5 seconds and at the end. */
type Run = {
  turn: string; chat: string; message: number; owner: string; worker: string;
  session: string | null; transcript: boolean; model: string | null; effort: string | null;
  text: string; agents: Agent[] | null; dirty: boolean;
  /** How much of the text the pages were sent. */
  emitted: number; reset: boolean; emitTimer?: ReturnType<typeof setTimeout>;
  startedAt: number;
  /** Set once it was asked to stop: when the broker ends it itself, and what the answer then says. */
  stop: { deadline: number; error: string | null } | null;
  /** When its worker's answer counts as lost, while the worker is not connected. */
  lostBy: number | null;
  /** The text hit ANSWER_MAX: its length no longer matches the worker's. */
  capped: boolean;
  /** The queue job that ends it, while one is under way. */
  ending: Promise<void> | null;
};
type Lane = { size: number; machine: string; ws: ServerWebSocket<Watcher> | null; type: ChatType | null; coolUntil: number };
type End = {
  state: "done" | "stopped" | "failed"; session: string | null; error: string | null; title?: string | null;
  tokens?: Tokens | null; model?: string | null; effort?: string | null;
};
type WaitView = Omit<Wait, "reason"> & { reason: Wait["reason"] | "next" };
export type ChatOptions = { now?: () => number; graceMs?: number; tickMs?: number };

const bad = (message: string) => new RequestError(400, message);
const unknownChat = () => new RequestError(404, "Unknown chat");
const notYours = () => new RequestError(409, "This turn is not running on you");
/** PostgreSQL holds neither NUL nor half a surrogate pair; the length stays the same. */
const clean = (value: string) =>
  value.replace(/\0|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
const line = (value: string, max: number) => {
  const flat = clean(value).replace(/[\s\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim();
  const chars = [...flat];
  return chars.length > max ? chars.slice(0, max).join("").trimEnd() : flat;
};
const optionalText = (value: unknown, field: string, max: number): string | null => {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw bad(`Invalid ${field}`);
  return line(value, max) || null;
};
const count = (value: unknown, field: string): number | null => {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > 1e15) throw bad(`Invalid ${field}`);
  return value as number;
};
const time = (value: unknown, field: string): string | null => {
  if (value === undefined || value === null) return null;
  const at = typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(at)) throw bad(`Invalid ${field}`);
  return new Date(at).toISOString();
};

function parseAgents(value: unknown): Agent[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > 20) throw bad("Invalid agents");
  return value.map((agent, i) => {
    const at = `agents[${i}]`;
    if (!isObject(agent) || typeof agent.name !== "string") throw bad(`Invalid ${at}`);
    const state = agent.state ?? "running";
    if (state !== "running" && state !== "done" && state !== "failed" && state !== "stopped") throw bad(`Invalid ${at}.state`);
    return { id: optionalText(agent.id, `${at}.id`, 100) ?? String(i), name: line(agent.name, 80), job: optionalText(agent.job, `${at}.job`, 200) ?? "",
      action: optionalText(agent.action, `${at}.action`, 200) ?? "", tokens: count(agent.tokens, `${at}.tokens`),
      tools: count(agent.tools, `${at}.tools`), state, started_at: time(agent.started_at, `${at}.started_at`),
      finished_at: time(agent.finished_at, `${at}.finished_at`) };
  });
}

/** Subagents of an answer that is over: none of them runs any more. */
const closed = (agents: Agent[] | null): Agent[] | null => agents?.map(agent =>
  agent.state === "running" ? { ...agent, state: "stopped", finished_at: agent.finished_at ?? new Date().toISOString() } : agent) ?? null;

function parseTokens(value: unknown): Tokens | null {
  if (value === undefined || value === null) return null;
  if (!isObject(value)) throw bad("Invalid tokens");
  return { input: count(value.input, "tokens.input"), cached_input: count(value.cached_input, "tokens.cached_input"),
    cache_creation: count(value.cache_creation, "tokens.cache_creation"), output: count(value.output, "tokens.output") };
}

function messageText(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw bad("Write a message");
  if (value.length > MESSAGE_MAX) throw new RequestError(413, `A message may have ${MESSAGE_MAX.toLocaleString("en")} characters`);
  if (!storableText(value)) throw bad("The message has characters that cannot be stored");
  return value;
}

/** to_tsquery's text for what the admin typed: every word as a prefix, quoted, so nothing in it is an operator. */
function searchQuery(q: string): string {
  return q.split(/\s+/).filter(word => /[\p{L}\p{N}]/u.test(word)).slice(0, 10)
    .map(word => `'${clean(word.slice(0, 100)).replaceAll("\\", "\\\\").replaceAll("'", "''")}':*`).join(" & ");
}

const choiceOf = (row: any): Choice =>
  ({ level: row.level, type: row.type, worker: row.chosen_worker, model: row.model, effort: row.effort });
const sameChoice = (a: Choice, b: Choice) => a.level === b.level && a.type === b.type && a.worker === b.worker
  && a.model === b.model && a.effort === b.effort;

export class Chats {
  private enabled = false;
  private closed = false;
  private readonly running = new Map<string, Run>();
  /** The chat workers seen since the start; ws is null while one is away. */
  private readonly lanes = new Map<string, Lane>();
  /** Why each waiting answer waits, as of the last round. */
  private waits = new Map<string, WaitView>();
  private readonly shares = new Map<string, { at: number; percent: number }>();
  private readonly reads = new Set<{ chat: string; stale: boolean }>();
  private round: Promise<void> | null = null;
  private again = false;
  private mayWait = true;
  private wokenAt = 0;
  private storedAt = 0;
  private storing = false;
  private purgedAt = Number.NEGATIVE_INFINITY;
  private timer?: ReturnType<typeof setInterval>;
  private wakeTimer?: ReturnType<typeof setTimeout>;
  private readonly now: () => number;
  private readonly graceMs: number;
  private readonly unhook: (() => void)[] = [];

  constructor(private readonly broker: Broker, private readonly options: ChatOptions = {}) {
    this.now = options.now ?? Date.now;
    this.graceMs = options.graceMs ?? GRACE_MS;
  }

  /** Take over what an earlier broker process left: before the first worker connects. */
  async start() {
    const sql = this.broker.sql;
    this.enabled = !!(await sql`SELECT enabled FROM chat_settings`)[0]?.enabled;
    const grace = this.options.graceMs ?? START_GRACE_MS;
    for (const row of await sql`SELECT m.*, c.owner, c.agent_session, c.deleted_at FROM chat_messages m JOIN chats c ON c.id = m.chat
        WHERE m.state = 'writing'`) {
      this.running.set(row.turn, { turn: row.turn, chat: row.chat, message: Number(row.id), owner: row.owner, worker: row.worker,
        session: row.agent_session, transcript: row.agent_session === null, model: row.model, effort: row.effort,
        text: row.text, agents: row.agents, dirty: false, emitted: row.text.length, reset: false,
        startedAt: new Date(row.started_at).getTime(), stop: row.deleted_at ? { deadline: this.now(), error: null } : null,
        lostBy: this.now() + grace, capped: row.text.length >= ANSWER_MAX, ending: null });
    }
    this.unhook.push(this.broker.onWatcher({ ready: ws => this.ready(ws), gone: (ws, released) => this.gone(ws.data.actor, released) }));
    // Quota and presence decide who can answer, so a change may free a waiting chat.
    this.unhook.push(this.broker.subscribe(kind => { if (kind === "usage" || kind === "presence") this.wakeSoon(); }));
    const tickMs = this.options.tickMs ?? 1000;
    if (tickMs > 0) {
      this.timer = setInterval(() => { this.tick(); }, tickMs);
      this.timer.unref?.();
    }
    this.wake();
  }

  /** Before the write queue drains: no new work, and the running texts are stored. */
  stop() {
    this.closed = true;
    clearInterval(this.timer);
    clearTimeout(this.wakeTimer);
    for (const remove of this.unhook.splice(0)) remove();
    for (const run of this.running.values()) clearTimeout(run.emitTimer);
    this.store(true);
  }

  // ---- the switch ----

  settings() { return { enabled: this.enabled }; }

  /** With the switch off the routes answer as if they did not exist. */
  private gate() { if (!this.enabled) throw new RequestError(404, "Unknown endpoint"); }

  async setSettings(body: unknown, by: string) {
    if (!isObject(body) || typeof body.enabled !== "boolean" || Object.keys(body).length !== 1) throw bad("Send {enabled: true or false}");
    const enabled = body.enabled;
    await this.broker.transaction(async ctx => {
      const [old] = await ctx.db`SELECT enabled FROM chat_settings`;
      if ((old?.enabled ?? false) === enabled) return;
      await ctx.db`INSERT INTO chat_settings (enabled) VALUES (${enabled})
        ON CONFLICT (id) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()`;
      if (!enabled) {
        await this.stopWaiting(ctx.db);
      }
      await this.broker.event(ctx, "chat_settings_set", by, null, { enabled, by });
      // In the hook, so the job behind this one already sees the switch.
      await this.broker.queue.run("chat_switch", by, async (_tx, job) => { job.afterCommit(() => { this.enabled = enabled; }); });
    }, "chat_settings", by);
    if (this.enabled) this.wake();
    else await this.stopAll();
    return this.settings();
  }

  private async stopWaiting(tx: Db) {
    await tx`UPDATE chat_messages SET state = 'stopped', error = 'The chat was switched off.', finished_at = now() WHERE state = 'waiting'`;
  }

  /** The switch went off: a last chat_stop to the workers, and every running text is kept. */
  private async stopAll() {
    this.waits.clear();
    await Promise.all([...this.running.values()].map(run => {
      this.push(run.worker, { kind: "chat_stop", turn: run.turn });
      return this.finish(run, { state: "stopped", session: null, error: "The chat was switched off." })
        // The tick tries again.
        .catch(error => this.log("ending an answer", error));
    }));
    // A hand-over that was under way put its answer back to waiting.
    await this.broker.queue.run("chat_switch", "broker", async tx => {
      if (!this.enabled) await this.stopWaiting(tx);
    });
  }

  // ---- the admin's side (owner = the signed-in admin) ----

  async list(owner: string, options: { q?: string | null; limit: number; before?: string | null }) {
    this.gate();
    const { limit } = options;
    const q = options.q?.trim() ? searchQuery(options.q) : null;
    if (q === "") return { chats: [], next: null };
    let at: string | null = null, id: string | null = null;
    if (options.before) {
      const cut = options.before.lastIndexOf("_");
      id = options.before.slice(cut + 1);
      const ms = Date.parse(options.before.slice(0, Math.max(cut, 0)));
      if (!UUID.test(id) || Number.isNaN(ms)) throw bad("Invalid before");
      at = new Date(ms).toISOString();
    }
    const rows = await this.broker.sql`SELECT c.*,
        (SELECT m.state FROM chat_messages m WHERE m.chat = c.id AND m.state IN ('waiting','writing') ORDER BY m.state DESC LIMIT 1) AS active
      FROM chats c WHERE c.owner = ${owner} AND c.kind = 'chat' AND c.deleted_at IS NULL
        AND (${at}::timestamptz IS NULL OR (c.last_activity, c.id) < (${at}::timestamptz, ${id}::uuid))
        AND (${q}::text IS NULL OR c.search @@ to_tsquery('simple', ${q}::text)
          OR c.id IN (SELECT m.chat FROM chat_messages m WHERE m.search @@ to_tsquery('simple', ${q}::text)
            AND NOT m.hidden AND m.role IN ('user','assistant')))
      ORDER BY c.last_activity DESC, c.id DESC LIMIT ${limit + 1}`;
    const chats = rows.slice(0, limit).map((row: any) => ({ ...this.summary(row), active: row.active as State | null }));
    const last = chats.at(-1);
    return { chats, next: rows.length > limit && last ? `${last.last_activity}_${last.id}` : null };
  }

  private summary(row: any) {
    return { id: row.id as string, title: row.title as string, who: choiceOf(row), worker: row.worker as string | null,
      created_at: iso(row.created_at)!, last_activity: iso(row.last_activity)! };
  }

  /** The chat with its newest messages; an answer being written has the text the pages were sent so far. */
  async read(owner: string, chat: string, options: { before?: number | null; limit?: number } = {}) {
    this.gate();
    const limit = options.limit ?? 100, before = options.before ?? null;
    const mark = { chat, stale: false };
    this.reads.add(mark);
    try {
      for (let attempt = 0; ; attempt++) {
        mark.stale = false;
        const row = await this.owned(this.broker.sql, owner, chat);
        const rows = await this.broker.sql`SELECT id, number, role, text, detail, state, turn, worker, model, effort, tokens, agents, error,
            created_at, started_at, finished_at
          FROM (SELECT m.*, sum(length(m.text)) OVER (ORDER BY m.number DESC) - length(m.text) AS newer FROM chat_messages m
            WHERE m.chat = ${chat} AND NOT m.hidden AND (${before}::int IS NULL OR m.number < ${before}::int)
            ORDER BY m.number DESC LIMIT ${limit + 1}) page
          WHERE newer < ${READ_CHARS} ORDER BY number DESC`;
        // Something changed between the two reads: what the page gets must not be older than the event it heard.
        if (mark.stale && attempt < 3) continue;
        const shown = rows.slice(0, limit).reverse();
        const more = shown.length > 0 && !!(await this.broker.sql`SELECT 1 FROM chat_messages
          WHERE chat = ${chat} AND NOT hidden AND number < ${shown[0].number} LIMIT 1`)[0];
        return { chat: this.summary(row), more, messages: shown.map((message: any) => {
          const run = this.running.get(message.turn);
          const text: string = run ? run.text.slice(0, run.emitted) : message.text;
          return { id: Number(message.id), number: message.number as number, role: message.role as string, text, detail: message.detail as string | null,
            state: message.state as State, offset: run ? text.length : null, stopping: !!run?.stop,
            wait: message.state === "waiting" ? this.waits.get(message.turn) ?? null : null,
            worker: message.worker as string | null, model: message.model as string | null, effort: message.effort as string | null,
            tokens: message.tokens as Tokens | null, agents: (run ? run.agents : message.agents) as Agent[] | null, error: message.error as string | null,
            created_at: iso(message.created_at)!, started_at: iso(message.started_at), finished_at: iso(message.finished_at) };
        }) };
      }
    } finally {
      this.reads.delete(mark);
    }
  }

  /** The chat's row; another admin's chat answers as one that does not exist. */
  private async owned(db: Db, owner: string, chat: string): Promise<any> {
    if (!UUID.test(chat)) throw unknownChat();
    const [row] = await db`SELECT * FROM chats WHERE id = ${chat} AND owner = ${owner} AND kind = 'chat' AND deleted_at IS NULL`;
    if (!row) throw unknownChat();
    return row;
  }

  /** One write of an admin to a chat: the switch and the owner are checked inside the job. */
  private write<T>(label: string, owner: string, chat: string, job: (tx: Db, row: any, after: (fn: () => void) => void) => Promise<T>): Promise<T> {
    return this.broker.queue.run(label, owner, async (tx, ctx) => {
      this.gate();
      return job(tx, await this.owned(tx, owner, chat), fn => ctx.afterCommit(fn));
    });
  }

  async create(owner: string, body: unknown) {
    this.gate();
    if (!isObject(body)) throw bad("Invalid body");
    const text = messageText(body.text), choice = parseChoice(body.who);
    await this.checkChoice(choice);
    const chat = crypto.randomUUID();
    await this.broker.queue.run("chat_create", owner, async tx => {
      this.gate();
      const [held] = await tx`SELECT count(*)::int AS n FROM chats WHERE owner = ${owner} AND deleted_at IS NULL`;
      if (held.n >= CHATS_MAX) throw new RequestError(409, `You have ${CHATS_MAX.toLocaleString("en")} chats. Delete some first.`);
      await tx`INSERT INTO chats (id, owner, title, level, type, chosen_worker, model, effort, last_activity)
        VALUES (${chat}, ${owner}, ${line(text, TITLE_MAX) || "New chat"}, ${choice.level}, ${choice.type}, ${choice.worker},
          ${choice.model}, ${choice.effort}, date_trunc('milliseconds', now()))`;
      await this.ask(tx, chat, 1, text);
    });
    return this.posted(owner, chat);
  }

  /** Insert a user message and the answer that waits for it. */
  private async ask(tx: Db, chat: string, number: number, text: string) {
    await tx`INSERT INTO chat_messages (chat, number, role, text, state, turn) VALUES
      (${chat}, ${number}, 'user', ${text}, 'done', NULL), (${chat}, ${number + 1}, 'assistant', '', 'waiting', ${crypto.randomUUID()})`;
    await this.touch(tx, chat);
  }

  private touch(tx: Db, chat: string) {
    return tx`UPDATE chats SET last_activity = date_trunc('milliseconds', now()) WHERE id = ${chat}`;
  }

  private posted(owner: string, chat: string) {
    this.changed(owner, chat);
    this.wake();
    return this.read(owner, chat);
  }

  async post(owner: string, chat: string, body: unknown) {
    this.gate();
    const text = messageText(isObject(body) ? body.text : undefined);
    await this.write("chat_post", owner, chat, async tx => {
      const [rows] = await tx`SELECT COALESCE(max(number), 0)::int AS last, count(*)::int AS n,
        count(*) FILTER (WHERE state = 'waiting')::int AS waiting FROM chat_messages WHERE chat = ${chat}`;
      if (rows.waiting >= WAITING_MAX) throw new RequestError(409, `${WAITING_MAX} messages already wait for an answer`);
      this.room(rows.n);
      await this.ask(tx, chat, rows.last + 1, text);
    });
    return this.posted(owner, chat);
  }

  private room(rows: number) {
    if (rows + 2 > ROWS_MAX) throw new RequestError(409, "This chat is full. Start a new one.");
  }

  /** Stop one answer: the named message, else the one being written, else the first that waits. */
  async stopAnswer(owner: string, chat: string, body: unknown) {
    this.gate();
    const message = isObject(body) && body.message !== undefined ? body.message : null;
    if (message !== null && (!Number.isSafeInteger(message) || (message as number) < 1)) throw bad("Invalid message");
    await this.write("chat_stop", owner, chat, async (tx, _chat, after) => {
      // An answer that went to another worker has a new row: a stop for the old one means that one.
      const [row] = await tx`SELECT m.id, m.turn, m.state FROM chat_messages m WHERE m.chat = ${chat} AND m.state IN ('waiting','writing')
        AND (${message as number | null}::bigint IS NULL OR m.id = ${message as number | null}::bigint
          OR EXISTS (SELECT 1 FROM chat_messages old WHERE old.id = ${message as number | null}::bigint AND old.chat = m.chat
            AND old.state = 'failed' AND old.number < m.number AND NOT EXISTS (SELECT 1 FROM chat_messages u
              WHERE u.chat = m.chat AND u.role = 'user' AND u.number BETWEEN old.number AND m.number)))
        ORDER BY m.state DESC, m.number LIMIT 1`;
      // None: it ended meanwhile, and that is what was asked for.
      if (row?.state === "waiting") await tx`UPDATE chat_messages SET state = 'stopped', finished_at = now() WHERE id = ${row.id}`;
      // In the hook, so a hand-over queued behind this job already sees the stop.
      else if (row) after(() => {
        const run = this.running.get(row.turn);
        if (run) this.requestStop(run, null);
      });
    });
    this.changed(owner, chat);
    this.wake();
    return this.read(owner, chat);
  }

  /** The same message again: the last answer is hidden and a new one waits in its place. */
  async retry(owner: string, chat: string) {
    this.gate();
    const old = await this.write("chat_retry", owner, chat, async (tx, row) => {
      const [answer] = await tx`SELECT number, state FROM chat_messages WHERE chat = ${chat} AND role = 'assistant' AND NOT hidden
        ORDER BY number DESC LIMIT 1`;
      if (!answer) throw new RequestError(409, "There is no answer to repeat");
      if (answer.state === "waiting" || answer.state === "writing") throw new RequestError(409, "Stop the answer first");
      const last = await this.hideTurn(tx, chat);
      await tx`INSERT INTO chat_messages (chat, number, role, state, turn) VALUES (${chat}, ${last + 1}, 'assistant', 'waiting', ${crypto.randomUUID()})`;
      await this.touch(tx, chat);
      // A session that gave a whole answer would see the message twice; a broken one is already gone.
      return answer.state === "done" ? this.dropSession(tx, row) : null;
    });
    if (old) this.push(old, { kind: "chat_close", chat });
    return this.posted(owner, chat);
  }

  /** Replace the last message: it and everything after it are hidden, and the answer starts from the transcript. */
  async edit(owner: string, chat: string, body: unknown) {
    this.gate();
    const text = messageText(isObject(body) ? body.text : undefined);
    const old = await this.write("chat_edit", owner, chat, async (tx, row) => {
      const answers = await tx`SELECT state FROM chat_messages WHERE chat = ${chat} AND role = 'assistant' AND NOT hidden
        AND number > (SELECT max(number) FROM chat_messages WHERE chat = ${chat} AND role = 'user' AND NOT hidden)`;
      if (answers.some((answer: any) => answer.state === "writing")) throw new RequestError(409, "Stop the answer first");
      const last = await this.hideTurn(tx, chat, true);
      await this.ask(tx, chat, last + 1, text);
      // A message that only waited was never in the session.
      return answers.some((answer: any) => answer.state !== "waiting") ? this.dropSession(tx, row) : null;
    });
    if (old) this.push(old, { kind: "chat_close", chat });
    return this.posted(owner, chat);
  }

  /** Hide what follows the last message of the user (and, for an edit, the message); returns the last number. */
  private async hideTurn(tx: Db, chat: string, message = false): Promise<number> {
    const [rows] = await tx`SELECT max(number)::int AS last, count(*)::int AS n,
      (max(number) FILTER (WHERE role = 'user' AND NOT hidden))::int AS asked FROM chat_messages WHERE chat = ${chat}`;
    this.room(rows.n);
    await tx`UPDATE chat_messages SET hidden = true, state = CASE WHEN state = 'waiting' THEN 'stopped' ELSE state END
      WHERE chat = ${chat} AND number >= ${rows.asked + (message ? 0 : 1)} AND NOT hidden`;
    return rows.last;
  }

  /** The next answer starts from the transcript; returns the worker that still has the session. */
  private async dropSession(tx: Db, row: any): Promise<string | null> {
    await tx`UPDATE chats SET agent_session = NULL WHERE id = ${row.id}`;
    return row.worker;
  }

  async update(owner: string, chat: string, body: unknown) {
    this.gate();
    if (!isObject(body) || (body.title === undefined && body.who === undefined)) throw bad("Send title or who");
    const title = body.title === undefined ? null : optionalText(body.title, "title", 80);
    if (body.title !== undefined && title === null) throw bad("Invalid title");
    const choice = body.who === undefined ? null : parseChoice(body.who);
    if (choice) await this.checkChoice(choice);
    const old = await this.write("chat_update", owner, chat, async (tx, row) => {
      if (title !== null) await tx`UPDATE chats SET title = ${title}, title_source = 'user' WHERE id = ${chat}`;
      if (!choice) return null;
      const fits = row.worker === null || choice.level === "auto" || (choice.level === "named" ? choice.worker === row.worker
        : this.lanes.get(row.worker)?.type === choice.type);
      await tx`UPDATE chats SET level = ${choice.level}, type = ${choice.type}, chosen_worker = ${choice.worker}, model = ${choice.model},
        effort = ${choice.effort}, worker = CASE WHEN ${fits} THEN worker END, agent_session = CASE WHEN ${fits} THEN agent_session END
        WHERE id = ${chat}`;
      return fits ? null : row.worker as string;
    });
    if (old) this.push(old, { kind: "chat_close", chat });
    return this.posted(owner, chat);
  }

  async remove(owner: string, chat: string) {
    this.gate();
    const worker = await this.write("chat_delete", owner, chat, async (tx, row) => {
      await tx`UPDATE chats SET deleted_at = now(), agent_session = NULL WHERE id = ${chat}`;
      await tx`UPDATE chat_messages SET state = 'stopped', finished_at = now() WHERE chat = ${chat} AND state = 'waiting'`;
      return row.worker as string | null;
    });
    for (const run of this.running.values()) if (run.chat === chat) this.requestStop(run, null);
    if (worker) this.push(worker, { kind: "chat_close", chat });
    this.broker.streamChat(owner, { type: "deleted", chat });
    return { ok: true };
  }

  /** What the picker shows for every worker that has offered the chat since the broker started. */
  async workers() {
    this.gate();
    return { workers: (await this.candidates()).map(({ cooling, open, current, lane, ...worker }) =>
      ({ ...worker, current, lane: { ...lane, free: lane.free && !cooling } })) };
  }

  /** A named worker must exist and offer exactly what was asked for; the other levels wait for one that does. */
  private async checkChoice(choice: Choice) {
    if (choice.level !== "named") return;
    const named = (await this.candidates()).find(worker => worker.id === choice.worker);
    if (!named) throw bad(`${choice.worker} does not answer chats`);
    if (named.type === "gemini") throw bad("Gemini does not answer chats yet");
    if (!modelFor(named, choice)) throw bad(`${choice.worker} does not offer this model or effort`);
  }

  // ---- who answers ----

  private live(worker: string): ServerWebSocket<Watcher> | null {
    const ws = this.lanes.get(worker)?.ws;
    return ws && this.broker.connected.get(worker) === ws ? ws : null;
  }

  private async candidates(): Promise<Candidate[]> {
    const ids = [...this.lanes.keys()].filter(id => this.broker.workers.includes(id)).sort();
    if (!ids.length) return [];
    const sql = this.broker.sql, now = this.now();
    const [list, queued, reports, open] = await Promise.all([this.broker.workerList(ids), queueDepths(sql),
      sql`SELECT actor, data FROM model_config_reports`,
      sql`SELECT worker, count(*)::int AS n FROM chats WHERE deleted_at IS NULL AND worker IS NOT NULL
        AND last_activity > ${new Date(now - OPEN_MS)} GROUP BY worker`]);
    const configs = new Map<string, ModelConfigReport>(reports.map((row: any) => [row.actor, row.data]));
    const opened = new Map<string, number>(open.map((row: any) => [row.worker, row.n]));
    return Promise.all(list.map(async worker => {
      const lane = this.lanes.get(worker.id)!;
      const kind = tierKind(worker.session?.kind);
      if (kind) lane.type = kind === "codex" ? "gpt" : kind === "agy" ? "gemini" : "claude";
      const report = configs.get(worker.id);
      const current = { model: report?.current.model ?? null, effort: report?.current.effort ?? null };
      const online = worker.online && this.live(worker.id) !== null;
      const taken = this.taken(worker.id);
      return { id: worker.id, type: lane.type,
        state: !online ? "offline" : !worker.available ? "quota" : worker.current_ticket ? "busy" : "free",
        until: online && !worker.available ? worker.until : null, waiting: queued.get(worker.id) ?? 0,
        quota: worstWindow(worker.usage, current.model, now), models: report?.models ?? [], current,
        lane: { size: lane.size, used: taken.worker, free: taken.worker < lane.size && taken.machine < MACHINE_MAX },
        cooling: lane.coolUntil > now, share: await this.share(worker.id, worker.account, worker.usage?.windows ?? [], now),
        open: opened.get(worker.id) ?? 0 } satisfies Candidate;
    }));
  }

  /** Answers being written by the worker and on its machine. */
  private taken(worker: string) {
    const machine = this.lanes.get(worker)?.machine;
    let own = 0, all = 0;
    for (const run of this.running.values()) {
      if (run.worker === worker) own++;
      if (this.lanes.get(run.worker)?.machine === machine) all++;
    }
    return { worker: own, machine: all };
  }

  /**
   * The percent of the account's 5-hour window that chats and coordinators used: the window's used
   * percent times their part of the tokens reported since it began. An estimate, kept for a minute.
   */
  private async share(worker: string, account: string | null, windows: { used_percent: number; resets_at: string | null; window_minutes: number | null }[],
                      now: number): Promise<number> {
    const window = windows.find(w => w.window_minutes === 300);
    const reset = window?.resets_at ? Date.parse(window.resets_at) : null;
    if (!window || window.used_percent < AUTO_MAX_SHARE || (reset !== null && reset <= now)) return 0;
    const key = account ?? `worker:${worker}`, held = this.shares.get(key);
    if (held && now - held.at < SHARE_MS) return held.percent;
    const since = new Date(reset === null ? now - 5 * 3_600_000 : reset - 5 * 3_600_000);
    const coordinators = [...this.broker.auth.coordinators];
    const [row] = await this.broker.sql`SELECT sum(w)::float8 AS total,
        sum(w) FILTER (WHERE chat_id IS NOT NULL OR actor = ANY(SELECT jsonb_array_elements_text(${coordinators}::jsonb)))::float8 AS chats
      FROM (SELECT actor, chat_id, COALESCE(input, 0) + 0.1 * COALESCE(cached_input, 0) + 1.25 * COALESCE(cache_creation, 0)
          + 5 * COALESCE(output, 0) AS w
        FROM token_events WHERE at >= ${since} AND CASE WHEN ${account}::text IS NULL THEN actor = ${worker} ELSE account = ${account} END) events`;
    const percent = row?.total ? window.used_percent * (row.chats ?? 0) / row.total : 0;
    if (this.shares.size > 500) this.shares.clear();
    this.shares.set(key, { at: now, percent });
    return percent;
  }

  private wakeSoon() {
    if (this.closed || !this.mayWait || this.wakeTimer) return;
    this.wakeTimer = setTimeout(() => { this.wakeTimer = undefined; this.wake(); }, 500);
    this.wakeTimer.unref?.();
  }

  /** Look for somebody for every waiting answer; calls during a round make one more round. */
  wake() {
    if (this.closed) return;
    this.mayWait = true;
    if (this.round) { this.again = true; return; }
    this.round = (async () => {
      do {
        this.again = false;
        this.wokenAt = this.now();
        try { await this.assignAll(); }
        catch (error) { this.log("finding a worker", error); }
      } while (this.again && !this.closed);
    })().finally(() => { this.round = null; });
  }

  /** Until no round is running (tests and the smoke script). */
  async settled() { while (this.round) await this.round; }

  private async assignAll() {
    if (!this.enabled) return;
    // The chats in the order they began to wait; in a chat its first message, also after a hand-over gave it a new row.
    const rows = await this.broker.sql`SELECT m.id AS message, m.turn, m.chat, c.owner, c.level, c.type, c.chosen_worker, c.model, c.effort, c.worker,
        EXISTS (SELECT 1 FROM chat_messages w WHERE w.chat = m.chat AND w.state = 'writing') AS writing
      FROM chat_messages m JOIN chats c ON c.id = m.chat WHERE m.state = 'waiting' AND c.deleted_at IS NULL
      ORDER BY min(m.id) OVER (PARTITION BY m.chat), m.number`;
    const waits = new Map<string, WaitView>();
    const next: WaitView = { reason: "next", worker: null, state: null, until: null, choose: false };
    const seen = new Set<string>();
    let workers = rows.length ? await this.candidates() : [];
    for (const row of rows) {
      if (row.writing || seen.has(row.chat)) { waits.set(row.turn, next); continue; }
      seen.add(row.chat);
      const choice = choiceOf(row), found = pick(choice, row.worker, workers);
      if ("wait" in found) { waits.set(row.turn, found.wait); continue; }
      if (this.closed) return;
      const previous = workers.find(worker => worker.id === row.worker) ?? null;
      // Not assigned: something changed since the read. Whatever changed it wakes us again.
      if (await this.assign(row, choice, found.worker.id, found.model, found.effort, previous)) {
        workers = workers.map(worker => {
          const taken = this.taken(worker.id);
          return { ...worker, open: worker.open + (worker.id === found.worker.id ? 1 : 0),
            lane: { ...worker.lane, used: taken.worker, free: taken.worker < worker.lane.size && taken.machine < MACHINE_MAX } };
        });
      }
    }
    const old = this.waits;
    this.waits = waits;
    this.mayWait = rows.length > 0;
    for (const row of rows) {
      const wait = waits.get(row.turn);
      if (wait && JSON.stringify(wait) !== JSON.stringify(old.get(row.turn))) this.changed(row.owner, row.chat);
    }
  }

  private async assign(row: any, choice: Choice, worker: string, model: string | null, effort: string | null, previous: Candidate | null): Promise<boolean> {
    return this.broker.queue.run("chat_assign", "broker", async (tx, job) => {
      const [now] = await tx`SELECT c.*, m.number, m.state FROM chat_messages m JOIN chats c ON c.id = m.chat
        WHERE m.turn = ${row.turn} AND c.deleted_at IS NULL`;
      if (!this.enabled || this.closed || now?.state !== "waiting" || !sameChoice(choiceOf(now), choice) || now.worker !== row.worker) return false;
      const lane = this.lanes.get(worker);
      if (!lane || !this.live(worker)) return false;
      const writing = await tx`SELECT chat, worker FROM chat_messages WHERE state = 'writing'`;
      if (writing.some((other: any) => other.chat === row.chat)
        || writing.filter((other: any) => other.worker === worker).length >= lane.size
        || writing.filter((other: any) => this.lanes.get(other.worker)?.machine === lane.machine).length >= MACHINE_MAX) return false;
      const [before] = await tx`SELECT worker FROM chat_messages WHERE chat = ${row.chat} AND number < ${now.number} AND worker IS NOT NULL
        AND NOT hidden ORDER BY number DESC LIMIT 1`;
      const was = now.worker ?? before?.worker ?? null;
      if (was !== null && was !== worker) {
        const text = this.notice(now.worker, previous, worker), detail = before ? LOST_DETAIL : null;
        // An answer that goes from worker to worker has one notice, not one for each of them.
        const [told] = await tx`UPDATE chat_messages SET text = ${text}, detail = ${detail} WHERE role = 'notice' AND NOT hidden
          AND (chat, number) = (SELECT chat, max(number) FROM chat_messages WHERE chat = ${row.chat} AND number < ${now.number} GROUP BY chat)
          RETURNING id`;
        if (!told) {
          await tx`UPDATE chat_messages SET number = number + 1 WHERE chat = ${row.chat} AND number >= ${now.number}`;
          await tx`INSERT INTO chat_messages (chat, number, role, text, detail) VALUES (${row.chat}, ${now.number}, 'notice', ${text}, ${detail})`;
        }
      }
      const session: string | null = now.worker === worker ? now.agent_session : null;
      const [message] = await tx`UPDATE chat_messages SET state = 'writing', worker = ${worker}, model = ${model}, effort = ${effort}, started_at = now()
        WHERE turn = ${row.turn} RETURNING id`;
      await tx`UPDATE chats SET worker = ${worker}, agent_session = ${session} WHERE id = ${row.chat}`;
      const run: Run = { turn: row.turn, chat: row.chat, message: Number(message.id), owner: now.owner, worker, session, transcript: session === null,
        model, effort, text: "", agents: null, dirty: false, emitted: 0, reset: false, startedAt: this.now(), stop: null, lostBy: null,
        capped: false, ending: null };
      job.afterCommit(() => {
        this.running.set(run.turn, run);
        if (now.worker !== null && now.worker !== worker) this.push(now.worker, { kind: "chat_close", chat: run.chat });
        this.offer(run);
        this.changed(run.owner, run.chat);
      });
      return true;
    });
  }

  private notice(was: string | null, previous: Candidate | null, worker: string): string {
    if (was === null) return `Now answered by ${worker}.`;
    const why = !previous || previous.state === "offline" ? "went offline" : previous.state === "quota" ? "is out of quota"
      : previous.cooling ? "cannot answer now" : null;
    return why ? `${was} ${why}. ${worker} continues from this conversation.` : `Now answered by ${worker}.`;
  }

  // ---- pushes and the workers' connections ----

  private push(worker: string, event: Record<string, unknown>): boolean {
    const ws = this.live(worker);
    return ws !== null && this.broker.send(ws, event);
  }

  private offer(run: Run) {
    const sent = this.push(run.worker, { kind: "chat_turn", turn: run.turn, chat: run.chat, session_id: run.session, transcript: run.transcript,
      model: run.model, effort: run.effort, offset: run.text.length });
    run.lostBy = sent ? null : run.lostBy ?? this.now() + this.graceMs;
  }

  private ready(ws: ServerWebSocket<Watcher>) {
    const { actor, capabilities } = ws.data;
    if (!this.broker.workers.includes(actor)) return;
    const old = this.lanes.get(actor);
    if (!capabilities.has("web-chat")) {
      // Its answers, if any, are lost: this process does not know them.
      if (old) this.gone(actor, true);
      return;
    }
    const value = (name: string) => [...capabilities].find(token => token.startsWith(name))?.slice(name.length) ?? "";
    const size = Number(value("web-chat-lane.")), machine = value("web-chat-machine.");
    this.lanes.set(actor, { size: size === 1 ? 1 : 2, machine: /^[0-9a-f]{16,32}$/.test(machine) ? machine : `worker:${actor}`, ws,
      type: old?.type ?? null, coolUntil: 0 });
    if (!this.enabled) return;
    for (const run of this.running.values()) {
      if (run.worker !== actor || run.ending) continue;
      this.offer(run);
      if (run.stop) this.push(actor, { kind: "chat_stop", turn: run.turn });
    }
    this.wake();
  }

  /** released: it ended its session, so its answers do not wait for it. */
  private gone(actor: string, released: boolean) {
    const lane = this.lanes.get(actor);
    if (lane) lane.ws = null;
    for (const run of this.running.values()) if (run.worker === actor) run.lostBy = this.now() + (released ? 0 : this.graceMs);
    if (released) this.tick();
  }

  // ---- the worker's side ----

  /**
   * The worker's HTTP calls, synchronous up to the checks: the caller has the actor's key checked
   * right before. Only the process behind the actor's live socket, only a turn that runs on it.
   */
  private mine(actor: string, session: string, turn: string): Run | undefined {
    this.gate();
    if (this.broker.connected.get(actor)?.data.session !== session) throw new RequestError(503, "Connect to /v1/events first");
    const run = this.running.get(turn);
    if (run && run.worker !== actor) throw notYours();
    return run;
  }

  async question(actor: string, session: string, turn: string) {
    const run = this.mine(actor, session, turn);
    if (!run) throw notYours();
    const asked = await this.asked(run);
    const files = await this.broker.sql`SELECT id, name, mime, bytes, sha256 FROM chat_files WHERE message = ${asked.id} ORDER BY created_at, id`;
    return { turn, chat: run.chat, text: asked.text as string, files: files.map((file: any) => ({ ...file, bytes: Number(file.bytes) })) };
  }

  /** The user's message the run answers. */
  private async asked(run: Run): Promise<any> {
    const [row] = await this.broker.sql`SELECT u.id, u.number, u.text FROM chat_messages a JOIN chat_messages u ON u.chat = a.chat
      AND u.role = 'user' AND NOT u.hidden AND u.number < a.number WHERE a.turn = ${run.turn} ORDER BY u.number DESC LIMIT 1`;
    if (!row) throw notYours();
    return row;
  }

  async transcript(actor: string, session: string, turn: string) {
    const run = this.mine(actor, session, turn);
    if (!run) throw notYours();
    const asked = await this.asked(run);
    const [chat] = await this.broker.sql`SELECT title FROM chats WHERE id = ${run.chat}`;
    // The newest that fit, plus the first; the sum stops the read before it grows with the chat. Of the
    // one that crosses the limit the end is kept: one long answer must not hide the whole chat.
    const rows = await this.broker.sql`SELECT role, first, total, size > ${TRANSCRIPT_MAX} AND NOT first AS cut,
        CASE WHEN first OR size <= ${TRANSCRIPT_MAX} THEN text ELSE right(text, (${TRANSCRIPT_MAX} - size + length(text))::int) END AS text FROM (
        SELECT number, role, text, number = min(number) OVER () AS first, count(*) OVER ()::int AS total,
          sum(length(text)) OVER (ORDER BY number DESC) AS size
        FROM chat_messages WHERE chat = ${run.chat} AND NOT hidden AND number < ${asked.number} AND role IN ('user','assistant')
          AND state IN ('done','stopped') AND text <> '') said
      WHERE first OR size <= ${TRANSCRIPT_MAX} OR size - length(text) <= ${TRANSCRIPT_MAX - CUT_MIN} ORDER BY number`;
    const messages = rows.map((row: any) => ({ role: row.role as string, text: row.first ? row.text.slice(0, TRANSCRIPT_MAX) as string
      : row.cut ? `[The beginning of this message was left out.]\n${row.text}` : row.text as string }));
    // instructions: a project's, for later.
    return { title: chat?.title ?? "", instructions: null, messages, omitted: rows.length ? rows[0].total - rows.length : 0 };
  }

  delta(actor: string, session: string, turn: string, body: unknown): { offset: number; stop?: true } {
    const run = this.mine(actor, session, turn);
    if (!run) throw notYours();
    if (!isObject(body) || typeof body.text !== "string" || !Number.isSafeInteger(body.offset) || (body.offset as number) < 0) {
      throw bad("Send {offset, text}");
    }
    if (body.text.length > DELTA_MAX) throw new RequestError(413, `A delta may have ${DELTA_MAX} characters`);
    const agents = parseAgents(body.agents), offset = body.offset as number, text = body.text.replaceAll("\0", "\uFFFD");
    const answer = () => ({ offset: run.text.length, ...(run.stop ? { stop: true as const } : {}) });
    // The text is being stored as it ended; if that fails the worker goes on from here.
    if (run.ending) return answer();
    if (agents && JSON.stringify(agents) !== JSON.stringify(run.agents)) {
      run.agents = agents;
      run.dirty = true;
      this.broker.streamChat(run.owner, { type: "agents", chat: run.chat, message: run.message, agents });
    }
    if (run.capped || offset > run.text.length) return answer();
    const held = run.text.slice(offset);
    if (text.startsWith(held)) run.text += text.slice(held.length);
    else if (offset === 0) {
      run.text = text;
      run.emitted = 0;
      run.reset = true;
    } else if (!held.startsWith(text)) {
      // It continues another text than the one held here: start over.
      return { ...answer(), offset: 0 };
    }
    if (run.text.length >= ANSWER_MAX) {
      run.text = run.text.slice(0, ANSWER_MAX);
      run.capped = true;
      this.requestStop(run, "The answer reached its size limit.");
    }
    if (run.emitted < run.text.length || run.reset) {
      run.dirty = true;
      this.emitSoon(run);
    }
    return answer();
  }

  private emitSoon(run: Run) {
    if (run.emitTimer || this.closed) return;
    run.emitTimer = setTimeout(() => { run.emitTimer = undefined; this.emit(run); }, EMIT_MS);
    run.emitTimer.unref?.();
  }

  private emit(run: Run) {
    if (this.running.get(run.turn) !== run) return;
    const text = run.text.slice(run.emitted, run.emitted + EMIT_CHARS);
    if (!text && !run.reset) return;
    const event = { type: "delta", chat: run.chat, message: run.message, offset: run.emitted, text, ...(run.reset ? { reset: true } : {}) };
    run.emitted += text.length;
    run.reset = false;
    this.broker.streamChat(run.owner, event);
    if (run.emitted < run.text.length) this.emitSoon(run);
  }

  async end(actor: string, session: string, turn: string, body: unknown): Promise<{ ended: true; state: State } | { ended: false; offset: number }> {
    let run = this.mine(actor, session, turn);
    if (!isObject(body)) throw bad("Invalid body");
    const { state, length } = body;
    if (state !== "done" && state !== "stopped" && state !== "failed" && state !== "unavailable") throw bad("Invalid state");
    if (!Number.isSafeInteger(length) || (length as number) < 0) throw bad("Invalid length");
    const agents = parseAgents(body.agents), tokens = parseTokens(body.tokens);
    const error = optionalText(body.error, "error", 500), title = optionalText(body.title, "title", 80);
    const model = optionalText(body.model, "model", 200), effort = optionalText(body.effort, "effort", 20);
    const sessionId = body.session_id ?? null;
    if (sessionId !== null && (typeof sessionId !== "string" || !/^[\x21-\x7e]{1,200}$/.test(sessionId))) throw bad("Invalid session_id");
    if (run?.ending) {
      await run.ending.catch(() => {});
      run = this.running.get(turn);
    }
    if (run) {
      if (!run.capped && length !== run.text.length) {
        return { ended: false, offset: (length as number) > run.text.length ? run.text.length : 0 };
      }
      if (agents) run.agents = agents;
      if (state === "unavailable") {
        const lane = this.lanes.get(actor);
        if (lane) lane.coolUntil = this.now() + COOL_MS;
        await this.hand(run, `${actor} could not go on with this answer.`, false);
        return { ended: true, state: run.stop ? "stopped" : "waiting" };
      }
      await this.finish(run, { state, session: sessionId, title, tokens, model, effort,
        error: error ?? (state === "done" && !run.capped ? null : run.stop?.error) ?? (state === "failed" ? "The worker reported an error." : null) });
    }
    // Ended by this call, by an earlier one whose answer was lost, or by the broker.
    const [row] = await this.broker.sql`SELECT state FROM chat_messages WHERE turn = ${turn} AND worker = ${actor}
      AND state IN ('done','stopped','failed')`;
    if (!row) throw notYours();
    return { ended: true, state: row.state };
  }

  // ---- how an answer ends ----

  private requestStop(run: Run, error: string | null) {
    if (run.stop) return;
    run.stop = { deadline: this.now() + STOP_MS, error };
    this.push(run.worker, { kind: "chat_stop", turn: run.turn });
  }

  /** One end per answer: a second caller joins the one under way, and the row decides (state = 'writing'). */
  private settle(run: Run, label: string, job: (tx: Db) => Promise<boolean>): Promise<void> {
    if (run.ending) return run.ending;
    if (this.running.get(run.turn) !== run) return Promise.resolve();
    run.ending = this.broker.queue.run(label, run.worker, async (tx, ctx) => {
      const [row] = await tx`SELECT 1 FROM chat_messages WHERE turn = ${run.turn} AND state = 'writing'`;
      const close = row ? await job(tx) : false;
      ctx.afterCommit(() => {
        this.running.delete(run.turn);
        clearTimeout(run.emitTimer);
        if (close) this.push(run.worker, { kind: "chat_close", chat: run.chat });
        this.changed(run.owner, run.chat);
        this.wake();
      });
    }).finally(() => { run.ending = null; });
    return run.ending;
  }

  /** The answer is over. Without a session ID the next one starts from the transcript. */
  private finish(run: Run, end: End): Promise<void> {
    return this.settle(run, "chat_end", async tx => {
      await tx`UPDATE chat_messages SET state = ${end.state}, text = ${clean(run.text)}, agents = ${closed(run.agents)}::jsonb, error = ${end.error},
        tokens = ${end.tokens ?? null}::jsonb, model = COALESCE(${end.model ?? null}, model), effort = COALESCE(${end.effort ?? null}, effort),
        finished_at = now() WHERE turn = ${run.turn}`;
      // The admin may have chosen somebody else meanwhile: then the session is of no use.
      const [chat] = await tx`UPDATE chats SET last_activity = date_trunc('milliseconds', now()),
          agent_session = CASE WHEN worker = ${run.worker} AND deleted_at IS NULL THEN ${end.session}::text END,
          title = CASE WHEN title_source = 'message' THEN COALESCE(${end.title ?? null}::text, title) ELSE title END,
          title_source = CASE WHEN title_source = 'message' AND ${end.title ?? null}::text IS NOT NULL THEN 'agent' ELSE title_source END
        WHERE id = ${run.chat} RETURNING agent_session`;
      return !chat?.agent_session;
    });
  }

  /**
   * The worker cannot finish the answer: it waits for somebody again. Text already written stays
   * where it is, marked as failed. lost: counts towards ATTEMPTS_MAX also without any text.
   */
  private hand(run: Run, error: string, lost: boolean): Promise<void> {
    return this.settle(run, "chat_hand", async tx => {
      const [row] = await tx`SELECT m.id, m.number, m.attempt, c.deleted_at FROM chat_messages m JOIN chats c ON c.id = m.chat WHERE m.turn = ${run.turn}`;
      const attempt = row.attempt + (lost || run.text ? 1 : 0);
      if (run.stop) {
        // Looked at here, not before: the stop may have come while this job waited in the queue.
        await tx`UPDATE chat_messages SET state = 'stopped', text = ${clean(run.text)}, agents = ${closed(run.agents)}::jsonb, error = ${run.stop.error},
          finished_at = now() WHERE id = ${row.id}`;
      } else if (row.deleted_at || attempt >= ATTEMPTS_MAX) {
        await tx`UPDATE chat_messages SET state = 'failed', text = ${clean(run.text)}, agents = ${closed(run.agents)}::jsonb, error = ${error},
          finished_at = now() WHERE id = ${row.id}`;
      } else if (!run.text) {
        await tx`UPDATE chat_messages SET state = 'waiting', turn = ${crypto.randomUUID()}, attempt = ${attempt}, worker = NULL, model = NULL,
          effort = NULL, agents = NULL, started_at = NULL WHERE id = ${row.id}`;
      } else {
        await tx`UPDATE chat_messages SET state = 'failed', text = ${clean(run.text)}, agents = ${closed(run.agents)}::jsonb, error = ${error},
          finished_at = now() WHERE id = ${row.id}`;
        await tx`UPDATE chat_messages SET number = number + 1 WHERE chat = ${run.chat} AND number > ${row.number}`;
        await tx`INSERT INTO chat_messages (chat, number, role, state, turn, attempt)
          VALUES (${run.chat}, ${row.number + 1}, 'assistant', 'waiting', ${crypto.randomUUID()}, ${attempt})`;
      }
      await tx`UPDATE chats SET agent_session = NULL WHERE id = ${run.chat}`;
      return true;
    });
  }

  // ---- time ----

  /** Once a second: limits, lost workers, the 5-second store, waiting chats and the clean-up. */
  tick() {
    if (this.closed) return;
    const now = this.now();
    const report = (error: unknown) => this.log("ending an answer", error);
    for (const run of this.running.values()) {
      if (run.ending) continue;
      if (!this.enabled) { this.finish(run, { state: "stopped", session: null, error: "The chat was switched off." }).catch(report); continue; }
      if (!run.stop && now - run.startedAt >= ANSWER_MS) this.requestStop(run, "Stopped: an answer may take 10 minutes.");
      if (run.stop && (now >= run.stop.deadline || (run.lostBy !== null && now >= run.lostBy))) {
        this.finish(run, { state: "stopped", session: null, error: run.stop.error }).catch(report);
      } else if (run.lostBy !== null && now >= run.lostBy) {
        this.hand(run, `${run.worker} went offline.`, true).catch(report);
      }
    }
    if (now - this.storedAt >= STORE_MS) this.store();
    if (this.enabled && this.mayWait && now - this.wokenAt >= WAKE_MS) this.wake();
    if (now - this.purgedAt >= 3_600_000) {
      this.purgedAt = now;
      this.purge().catch(error => this.log("removing deleted chats", error));
    }
  }

  /** Store the texts that grew, in one job, so a broker restart loses at most 5 seconds. */
  private store(last = false) {
    this.storedAt = this.now();
    const runs = [...this.running.values()].filter(run => run.dirty && !run.ending);
    if (!runs.length || (this.storing && !last)) return;
    this.storing = true;
    for (const run of runs) run.dirty = false;
    this.broker.queue.run("chat_store", "broker", async tx => {
      for (const run of runs) {
        // Half a character at the end stays out: after a restart the worker goes on from here.
        await tx`UPDATE chat_messages SET text = ${clean(run.text.replace(/[\uD800-\uDBFF]$/, ""))}, agents = ${run.agents}::jsonb WHERE turn = ${run.turn} AND state = 'writing'`;
      }
    }).catch(error => {
      for (const run of runs) run.dirty = true;
      this.log("storing a running answer", error);
    }).finally(() => { this.storing = false; });
  }

  /** Remove chats deleted more than 7 days ago; the broker's file sweep removes the files nobody else uses. */
  async purge() {
    const before = new Date(this.now() - DELETED_DAYS * DAY_MS);
    for (let removed = 20; removed === 20 && !this.closed;) {
      removed = await this.broker.queue.run("chat_purge", "broker", async tx => (await tx`DELETE FROM chats WHERE id IN
        (SELECT id FROM chats WHERE deleted_at < ${before} ORDER BY deleted_at LIMIT 20) RETURNING id`).length);
    }
  }

  private changed(owner: string, chat: string) {
    for (const read of this.reads) if (read.chat === chat) read.stale = true;
    this.broker.streamChat(owner, { type: "changed", chat });
  }

  private log(what: string, error: unknown) {
    console.error(`Ticket broker: the chat failed at ${what}: ${describeError(error)}`);
  }
}
