// The adapter side of ask_master (Goal 12). AskCore is the socket-less part: it fills in the running ticket,
// enforces the wait budget and calls an injected callback, which becomes the broker op; the Codex worker calls it
// in process for its App Server dynamic tools. AskBridge adds a per-session Unix socket that the agent's ask-relay
// MCP server (ts/ask-relay.ts) talks to; the relay proves itself with a per-session 128-bit nonce. Only a
// question, a question ID and an answer pass through either: never a secret or the broker token.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, rmSync, rmdirSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";

/** A request or response line is at most this many bytes, newline included. */
export const FRAME_LIMIT = 8 * 1024;
/** A question is at most this many characters (the frame limit bounds it in bytes too). */
export const QUESTION_LIMIT = 4000;
export const DEFAULT_WAIT_SECONDS = 300;
export const MAX_WAIT_SECONDS = 900;
/** The per-ticket total is min(TOTAL_WAIT_CAP_SECONDS, ticket timeout / 3). */
export const TOTAL_WAIT_CAP_SECONDS = 30 * 60;
/** No wait reaches into the last 5 minutes before the ticket deadline. */
export const DEADLINE_MARGIN_SECONDS = 5 * 60;
/** How long past the granted wait the bridge gives the callback before it gives up on it. */
export const CALLBACK_GRACE_MS = 5000;
export const STOP_TEXT = "ticket is being stopped";
const QUESTION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const SESSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** sun_path is 108 bytes on Linux, including the terminating NUL. */
const SOCKET_PATH_LIMIT = 107;

/** The fixed answer when master has not answered within the wait. */
export function timeoutText(questionId: string): string {
  return `No answer from master yet (question ${questionId}). Proceed conservatively: take the reversible, in-scope `
    + "option, and report the question and your choice in your final result. A later answer will arrive as a message.";
}

/** What the broker op reports: the question's ID and its answer, or null while there is none. */
export type AskOutcome = { question_id: string | number; answer: string | null };
export type AskCallbacks = {
  /** Record the question for the ticket and wait up to waitSeconds (0 = do not wait) for master's answer. */
  ask(ticketId: string, question: string, waitSeconds: number, signal: AbortSignal): Promise<AskOutcome>;
  /** Read or wait up to waitSeconds for the answer to an earlier question. */
  check(questionId: string, waitSeconds: number, signal: AbortSignal): Promise<AskOutcome>;
};
export type AskCoreOptions = AskCallbacks & {
  /** The clock in ms, for tests. */
  now?: () => number;
};
export type AskBridgeOptions = AskCoreOptions & {
  stateDir: string;
  /** The worker session's name; the socket is <stateDir>/ask/<session>/s. */
  session: string;
};
/** The running ticket: its ID, its timeout and when it started (ms, default now). */
export type AskJob = { ticketId: string; timeoutSeconds: number; startedAt?: number };

/** A request line from the relay. */
export type AskRequest =
  | { nonce: string; op: "ask"; question: string; wait_seconds?: number }
  | { nonce: string; op: "check"; question_id: string | number; wait_seconds?: number };
/** A response line to the relay; text is what the agent sees. */
export type AskResponse =
  | { ok: true; answered: boolean; question_id: string; text: string }
  | { ok: false; error: string };

type Running = { ticketId: string; deadline: number; totalMs: number };

/**
 * The bridge request for a call of the ask_master or check_answer tool, or null for another tool. Only the
 * tool's own arguments (question or question_id, and wait_seconds) are taken; any other argument is ignored.
 */
export function toolRequest(tool: string, args: Record<string, unknown>): Record<string, unknown> | null {
  const wait = args.wait_seconds === undefined ? {} : { wait_seconds: args.wait_seconds };
  if (tool === "ask_master") return { op: "ask", question: args.question, ...wait };
  if (tool === "check_answer") return { op: "check", question_id: args.question_id, ...wait };
  return null;
}

/**
 * The socket-less part of ask_master: the running ticket, the wait budget and one call at a time. handle() takes
 * an already authenticated request ({op: "ask", question, wait_seconds?} or {op: "check", question_id,
 * wait_seconds?}) and gives the answer text the agent sees.
 */
export class AskCore {
  private readonly now: () => number;
  private readonly callbacks: AskCallbacks;
  private job: Running | null = null;
  /** Wait time spent per ticket (ms), kept across a restart of the same ticket in this session. */
  private readonly used = new Map<string, number>();
  private inFlight: { abort: (reason: string) => void } | null = null;
  protected closed = false;

  constructor(options: AskCoreOptions) {
    this.now = options.now ?? Date.now;
    this.callbacks = { ask: options.ask, check: options.check };
  }

  /** The ticket now running in this session; requests are refused while there is none. */
  startJob(job: AskJob): void {
    if (!job.ticketId) throw new Error("ask bridge: ticketId is required");
    if (!(Number.isFinite(job.timeoutSeconds) && job.timeoutSeconds > 0)) {
      throw new Error("ask bridge: timeoutSeconds must be a positive number");
    }
    const startedAt = job.startedAt ?? this.now();
    this.job = {
      ticketId: job.ticketId,
      deadline: startedAt + job.timeoutSeconds * 1000,
      totalMs: Math.min(TOTAL_WAIT_CAP_SECONDS, job.timeoutSeconds / 3) * 1000,
    };
  }

  /** The ticket ended or is being stopped: a waiting call is answered with STOP_TEXT. */
  endJob(): void {
    this.job = null;
    this.inFlight?.abort(STOP_TEXT);
  }

  /** No more requests: a waiting call is answered with STOP_TEXT, later ones are refused. */
  shut(): void {
    this.closed = true;
    this.endJob();
  }

  /** Handle one authenticated request. */
  async handle(message: Record<string, unknown>): Promise<AskResponse> {
    if (this.closed) return { ok: false, error: STOP_TEXT };
    const op = message.op;
    if (op !== "ask" && op !== "check") return { ok: false, error: "unknown op (expected ask or check)" };
    const wait = message.wait_seconds;
    if (wait !== undefined && !(typeof wait === "number" && Number.isFinite(wait) && wait >= 0)) {
      return { ok: false, error: "wait_seconds must be a number >= 0" };
    }
    let question = "";
    let questionId = "";
    if (op === "ask") {
      if (typeof message.question !== "string" || message.question.trim() === "") {
        return { ok: false, error: "question must be a non-empty string" };
      }
      question = message.question.trim();
      if (question.length > QUESTION_LIMIT) return { ok: false, error: `question is longer than ${QUESTION_LIMIT} characters` };
    } else {
      const id = message.question_id;
      questionId = typeof id === "number" && Number.isSafeInteger(id) && id >= 0 ? String(id) : typeof id === "string" ? id : "";
      if (!QUESTION_ID.test(questionId)) return { ok: false, error: "question_id is invalid" };
    }
    const job = this.job;
    if (!job) return { ok: false, error: "no ticket is running in this session" };
    if (this.inFlight) return { ok: false, error: "another ask_master or check_answer call is in flight; wait for it" };

    const granted = this.grant(job, wait);
    const controller = new AbortController();
    let stopped: string | null = null;
    let wake: () => void = () => {};
    const woken = new Promise<"stopped">(resolve => { wake = () => resolve("stopped"); });
    const entry = { abort: (reason: string) => { stopped ??= reason; controller.abort(reason); wake(); } };
    this.inFlight = entry;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<"expired">(resolve => {
      timer = setTimeout(() => resolve("expired"), granted * 1000 + CALLBACK_GRACE_MS);
    });
    const started = this.now();
    try {
      const call = op === "ask"
        ? this.callbacks.ask(job.ticketId, question, granted, controller.signal)
        : this.callbacks.check(questionId, granted, controller.signal);
      call.catch(() => {});
      const outcome = await Promise.race([call, woken, expired]);
      if (outcome === "stopped" || stopped) return { ok: false, error: stopped ?? STOP_TEXT };
      if (outcome === "expired") {
        controller.abort("expired");
        if (op === "check") return { ok: true, answered: false, question_id: questionId, text: timeoutText(questionId) };
        return { ok: false, error: "master did not acknowledge the question in time. Proceed conservatively: take "
          + "the reversible, in-scope option, and report the question and your choice in your final result." };
      }
      const id = String(outcome.question_id);
      if (typeof outcome.answer === "string" && outcome.answer !== "") {
        return { ok: true, answered: true, question_id: id, text: `Answer from master (question ${id}):\n${outcome.answer}` };
      }
      return { ok: true, answered: false, question_id: id, text: timeoutText(id) };
    } catch (error) {
      if (stopped) return { ok: false, error: stopped };
      const detail = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `could not reach master: ${detail.slice(0, 200)}` };
    } finally {
      clearTimeout(timer);
      if (this.inFlight === entry) this.inFlight = null;
      this.used.set(job.ticketId, (this.used.get(job.ticketId) ?? 0) + Math.max(0, this.now() - started));
    }
  }

  /** Seconds this call may wait: the request (default 300, max 900), the ticket's remaining total, the deadline. */
  private grant(job: Running, requested: unknown): number {
    const asked = Math.min(typeof requested === "number" ? requested : DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS);
    const totalLeft = (job.totalMs - (this.used.get(job.ticketId) ?? 0)) / 1000;
    const deadlineLeft = (job.deadline - DEADLINE_MARGIN_SECONDS * 1000 - this.now()) / 1000;
    return Math.max(0, Math.floor(Math.min(asked, totalLeft, deadlineLeft)));
  }
}

/** AskCore behind a per-session Unix socket for the ask-relay MCP server. */
export class AskBridge extends AskCore {
  readonly socketPath: string;
  readonly dir: string;
  /** 128-bit random, hex; the relay must send it with every request. */
  readonly nonce: string;
  private readonly nonceBytes: Buffer;
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();
  /** Requests being handled, so close() can let their answers out before ending the connections. */
  private readonly handling = new Set<Promise<void>>();
  /** close() ran (shut() alone leaves the socket listening). */
  private closedSocket = false;

  constructor(options: AskBridgeOptions) {
    super(options);
    if (!SESSION.test(options.session)) throw new Error("ask bridge: invalid session name");
    this.dir = join(options.stateDir, "ask", options.session);
    this.socketPath = join(this.dir, "s");
    if (Buffer.byteLength(this.socketPath) > SOCKET_PATH_LIMIT) {
      throw new Error(`ask bridge: socket path is longer than ${SOCKET_PATH_LIMIT} bytes: ${this.socketPath}`);
    }
    this.nonceBytes = randomBytes(16);
    this.nonce = this.nonceBytes.toString("hex");
  }

  /** The environment for the relay (TICKET_ASK_SOCKET and TICKET_ASK_NONCE). */
  env(): { TICKET_ASK_SOCKET: string; TICKET_ASK_NONCE: string } {
    return { TICKET_ASK_SOCKET: this.socketPath, TICKET_ASK_NONCE: this.nonce };
  }

  /** Create the 0700 directory and listen on the socket. */
  async listen(): Promise<void> {
    if (this.closed) throw new Error("ask bridge: closed");
    if (this.server) return;
    mkdirSync(join(this.dir, "..", ".."), { recursive: true, mode: 0o700 });
    for (const dir of [join(this.dir, ".."), this.dir]) privateDir(dir);
    try { unlinkSync(this.socketPath); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const server = createServer(socket => this.connection(socket));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.socketPath, () => { server.off("error", reject); resolve(); });
    });
    this.server = server;
  }

  /** Wake any waiting call with STOP_TEXT, stop listening and remove the socket and its directory. */
  async close(): Promise<void> {
    if (this.closedSocket) return;
    this.closedSocket = true;
    this.shut();
    const server = this.server;
    this.server = null;
    // Let the stop answer reach the relay before the connections go.
    await Promise.allSettled([...this.handling]);
    for (const socket of this.sockets) socket.end();
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    try { unlinkSync(this.socketPath); } catch {}
    try { rmdirSync(this.dir); } catch {
      try { rmSync(this.dir, { recursive: true, force: true }); } catch {}
    }
  }

  private connection(socket: Socket): void {
    this.sockets.add(socket);
    socket.on("close", () => this.sockets.delete(socket));
    socket.on("error", () => {});
    let buffer = Buffer.alloc(0);
    let dead = false;
    const send = (response: AskResponse) => {
      if (!socket.destroyed && socket.writable) socket.write(JSON.stringify(response) + "\n");
    };
    const refuse = (error: string) => { dead = true; send({ ok: false, error }); socket.end(); };
    socket.on("data", (chunk: Buffer) => {
      if (dead) return;
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const newline = buffer.indexOf(0x0a);
        if (newline < 0) {
          if (buffer.length >= FRAME_LIMIT) refuse(`frame too large (limit ${FRAME_LIMIT} bytes)`);
          return;
        }
        if (newline + 1 > FRAME_LIMIT) return refuse(`frame too large (limit ${FRAME_LIMIT} bytes)`);
        const line = buffer.subarray(0, newline).toString("utf8");
        buffer = buffer.subarray(newline + 1);
        if (line.trim() === "") continue;
        let message: unknown;
        try { message = JSON.parse(line); }
        catch { return refuse("invalid JSON"); }
        if (!this.nonceOk(message)) return refuse("refused: wrong or missing nonce");
        const task: Promise<void> = this.handle(message as Record<string, unknown>)
          .then(send, () => send({ ok: false, error: "internal error" }))
          .finally(() => this.handling.delete(task));
        this.handling.add(task);
      }
    });
  }

  private nonceOk(message: unknown): boolean {
    if (typeof message !== "object" || message === null || Array.isArray(message)) return false;
    const nonce = (message as Record<string, unknown>).nonce;
    if (typeof nonce !== "string") return false;
    const given = Buffer.from(nonce, "utf8");
    // Compare in constant time; a length mismatch still does one comparison of equal-length buffers.
    if (given.length !== this.nonceBytes.length * 2) {
      timingSafeEqual(this.nonceBytes, this.nonceBytes);
      return false;
    }
    return timingSafeEqual(given, Buffer.from(this.nonce, "utf8"));
  }
}

/** Make dir (mode 0700) or check that an existing one is a real directory of ours, then force 0700. */
function privateDir(dir: string): void {
  try { mkdirSync(dir, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`ask bridge: ${dir} is not a directory`);
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new Error(`ask bridge: ${dir} belongs to another user`);
  }
  chmodSync(dir, 0o700);
}
