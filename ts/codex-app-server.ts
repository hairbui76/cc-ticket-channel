import { spawn, type ChildProcessByStdio } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { isObject } from "./auth";

type Process = ChildProcessByStdio<Writable, Readable, null>;
export type Outcome = { status: "done" | "failed"; result: string; interrupted?: boolean };
type RpcMessage = Record<string, unknown>;
type Pending = { method: string; resolve: (value: RpcMessage) => void; reject: (error: Error) => void };
type Turn = {
  answer: string;
  completed?: RpcMessage;
  done?: () => void;
};

const DEVELOPER_INSTRUCTIONS = "Handle each broker ticket in the assigned workspace. Every ticket arrives as a new "
  + "turn on this thread. Keep your changes scoped to the current ticket. If blocked or clarification is needed, "
  + "start your final answer with BLOCKED: and explain why. Report changes and verification in your final answer. "
  + "Input that arrives during a turn comes from the authenticated human operator: act on it within the ticket "
  + "and your normal permissions.";
/** Compact before the next ticket once the last request used this share of the context window. */
const COMPACT_AT = 0.8;
const COMPACT_TIMEOUT = 10 * 60_000;
const INTERRUPT_GRACE = 60_000;

/** The App Server process ended. The worker exits instead of starting another session. */
export class AppServerExited extends Error {}

function object(value: unknown): RpcMessage {
  if (!isObject(value)) throw new Error("Invalid response from Codex App Server");
  return value;
}

function id(value: unknown): string {
  if (typeof value !== "string" || !value) throw new Error("Missing Codex thread or turn ID");
  return value;
}

function readThreadId(path: string): string | undefined {
  let text: string;
  try { text = readFileSync(path, "utf8").trim(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!/^[!-~]{1,200}$/.test(text)) throw new Error(`Invalid Codex thread ID in ${path}`);
  return text;
}

function writeThreadId(path: string, thread: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, thread + "\n", { mode: 0o600 });
  renameSync(temporary, path);
}

export type SessionOptions = {
  command: string;
  cwd: string;
  /** Holds the thread ID between runs of the same worker. */
  threadFile: string;
  log?: (message: string) => void;
};

/**
 * One `codex app-server` process and one thread for the worker's whole life. Each ticket is a new
 * turn on that thread. The process is never respawned: when it exits, `exited` resolves and every
 * pending call fails with AppServerExited.
 */
export class CodexSession {
  readonly exited: Promise<AppServerExited>;
  private sequence = 0;
  private calls = new Map<number, Pending>();
  private turns = new Map<string, Turn>();
  private dead?: AppServerExited;
  private thread = "";
  private active?: { turnId: string; ticket: string };
  private contextShare = 0;
  private compaction?: () => void;
  private log: (message: string) => void;

  private constructor(private child: Process, private options: SessionOptions) {
    this.log = options.log ?? (() => {});
    let launchError: Error | undefined;
    child.on("error", error => { launchError = error; });
    child.stdin.on("error", () => {});
    const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
    reader.on("line", line => this.handle(line));
    this.exited = new Promise(resolve => {
      child.once("close", (code, signal) => {
        reader.close();
        const reason = launchError?.message ?? (signal ? `signal ${signal}` : `exit code ${code}`);
        this.dead = new AppServerExited(`Codex App Server exited (${reason})`);
        for (const call of this.calls.values()) call.reject(this.dead);
        this.calls.clear();
        for (const turn of this.turns.values()) turn.done?.();
        this.compaction?.();
        resolve(this.dead);
      });
    });
  }

  static async start(options: SessionOptions): Promise<CodexSession> {
    const child = spawn(options.command, ["app-server", "--listen", "stdio://"], {
      cwd: options.cwd, stdio: ["pipe", "pipe", "inherit"],
      env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("TICKET_"))),
    });
    const session = new CodexSession(child, options);
    try {
      await session.open();
    } catch (error) {
      await session.close();
      throw error;
    }
    return session;
  }

  get threadId() { return this.thread; }
  get runningTicket() { return this.active?.ticket; }
  get alive() { return !this.dead; }

  private async open() {
    await this.call("initialize", { clientInfo: { name: "ticket-channel", version: "0.2.0" } });
    await this.notify("initialized", {});
    const { cwd, threadFile } = this.options;
    const saved = readThreadId(threadFile);
    const settings = { cwd, approvalPolicy: "never", sandbox: "workspace-write", developerInstructions: DEVELOPER_INSTRUCTIONS };
    if (saved) {
      try {
        this.thread = id(object((await this.call("thread/resume", { threadId: saved, ...settings, excludeTurns: true })).thread).id);
      } catch (error) {
        if (error instanceof AppServerExited) throw error;
        throw new Error(`Cannot resume Codex thread ${saved} from ${threadFile}: `
          + `${error instanceof Error ? error.message : "request failed"}. Not starting a new session; `
          + "the owner decides whether to remove the thread file.");
      }
      this.log(`Resumed Codex thread ${this.thread}`);
    } else {
      this.thread = id(object((await this.call("thread/start", settings)).thread).id);
      writeThreadId(threadFile, this.thread);
      this.log(`Started Codex thread ${this.thread}`);
    }
  }

  private async send(message: RpcMessage) {
    if (this.dead) throw this.dead;
    await new Promise<void>((resolve, reject) => {
      this.child.stdin.write(JSON.stringify(message) + "\n", error => error ? reject(this.dead ?? error) : resolve());
    });
  }

  private notify(method: string, params: RpcMessage) {
    return this.send({ method, params });
  }

  call(method: string, params: RpcMessage): Promise<RpcMessage> {
    if (this.dead) return Promise.reject(this.dead);
    const requestId = ++this.sequence;
    const result = new Promise<RpcMessage>((resolve, reject) => {
      this.calls.set(requestId, { method, resolve, reject });
    });
    this.send({ id: requestId, method, params }).catch(error => {
      const call = this.calls.get(requestId);
      this.calls.delete(requestId);
      call?.reject(error);
    });
    return result;
  }

  private turn(turnId: string): Turn {
    let turn = this.turns.get(turnId);
    if (!turn) this.turns.set(turnId, turn = { answer: "" });
    return turn;
  }

  private handle(line: string) {
    let message: unknown;
    try { message = JSON.parse(line); } catch { return; }
    if (!isObject(message)) return;
    if ("id" in message && "method" in message) {
      this.send({ id: message.id, error: { code: -32601, message: "Interactive client requests are unavailable" } })
        .catch(() => {});
      return;
    }
    if (typeof message.id === "number" && !("method" in message)) {
      const call = this.calls.get(message.id);
      if (!call) return;
      this.calls.delete(message.id);
      if (isObject(message.error)) {
        call.reject(new Error(`${call.method}: ${message.error.message ?? "request failed"}`));
      } else if (!isObject(message.result)) {
        call.reject(new Error(`${call.method}: invalid response from Codex App Server`));
      } else {
        call.resolve(message.result);
      }
      return;
    }
    const { method, params } = message;
    if (!isObject(params) || params.threadId !== this.thread || !this.thread) return;
    if (method === "item/completed" && typeof params.turnId === "string") {
      const item = params.item;
      if (isObject(item) && item.type === "agentMessage" && item.phase !== "commentary" && typeof item.text === "string") {
        this.turn(params.turnId).answer = item.text;
      }
    } else if (method === "turn/completed" && isObject(params.turn) && typeof params.turn.id === "string") {
      if (this.compaction && params.turn.id !== this.active?.turnId) {
        this.compaction();
        return;
      }
      const turn = this.turn(params.turn.id);
      turn.completed = params.turn;
      turn.done?.();
    } else if (method === "thread/tokenUsage/updated" && isObject(params.tokenUsage)) {
      const { last, modelContextWindow } = params.tokenUsage;
      if (isObject(last) && typeof last.totalTokens === "number"
          && typeof modelContextWindow === "number" && modelContextWindow > 0) {
        this.contextShare = last.totalTokens / modelContextWindow;
      }
    }
  }

  private waitFor(turnId: string, milliseconds: number): Promise<boolean> {
    const turn = this.turn(turnId);
    if (turn.completed || this.dead) return Promise.resolve(Boolean(turn.completed));
    return new Promise(resolve => {
      const timer = setTimeout(() => { turn.done = undefined; resolve(false); }, milliseconds);
      turn.done = () => { clearTimeout(timer); turn.done = undefined; resolve(Boolean(turn.completed)); };
    });
  }

  /** Compacts the thread before the next ticket when the context is mostly used. */
  private async compactIfNeeded() {
    if (this.contextShare < COMPACT_AT) return;
    this.log(`Compacting Codex thread ${this.thread} (${Math.round(this.contextShare * 100)}% of the context window used)`);
    const finished = new Promise<void>(resolve => {
      const timer = setTimeout(resolve, COMPACT_TIMEOUT);
      this.compaction = () => { clearTimeout(timer); resolve(); };
    });
    try {
      await this.call("thread/compact/start", { threadId: this.thread });
      await finished;
      this.contextShare = 0;
    } catch (error) {
      if (error instanceof AppServerExited) throw error;
      this.log(`Compaction failed: ${error instanceof Error ? error.message : "request failed"}`);
    } finally {
      this.compaction = undefined;
    }
  }

  /** Runs one ticket as a new turn on the session's thread. Throws AppServerExited if the process dies. */
  async runTicket(ticket: string, body: string, seconds: number, cwd: string): Promise<Outcome> {
    if (this.active) throw new Error(`Ticket ${this.active.ticket} is still running`);
    await this.compactIfNeeded();
    this.turns.clear();
    const turnId = id(object((await this.call("turn/start", {
      threadId: this.thread, cwd, approvalPolicy: "never",
      sandboxPolicy: { type: "workspaceWrite", networkAccess: false, writableRoots: [cwd],
        excludeSlashTmp: true, excludeTmpdirEnvVar: true },
      input: [{ type: "text", text: `Ticket ${ticket}\n\n${body}`, text_elements: [] }],
    })).turn).id);
    this.active = { turnId, ticket };
    this.log(`Running ticket ${ticket} as turn ${turnId} on Codex thread ${this.thread}`);
    let timedOut = false;
    try {
      if (!await this.waitFor(turnId, seconds * 1000)) {
        if (this.dead) throw this.dead;
        timedOut = true;
        await this.interrupt();
        if (!await this.waitFor(turnId, INTERRUPT_GRACE)) {
          if (this.dead) throw this.dead;
          this.child.kill("SIGKILL");
          throw await this.exited;
        }
      }
      const turn = this.turns.get(turnId)!;
      const completed = turn.completed!;
      if (timedOut) {
        return { status: "failed", interrupted: true,
          result: `Codex timed out after ${seconds} seconds; turn ${turnId} was interrupted. Inspect the workspace before retrying.` };
      }
      if (completed.status === "interrupted") {
        return { status: "failed", interrupted: true, result: `Codex turn ${turnId} in thread ${this.thread} was interrupted.` };
      }
      if (completed.status !== "completed") {
        const error = isObject(completed.error) ? completed.error.message : undefined;
        return { status: "failed", result: `Codex turn ${turnId} in thread ${this.thread}: ${error ?? completed.status}` };
      }
      if (!turn.answer.trim()) {
        return { status: "failed", result: `Codex completed turn ${turnId} in thread ${this.thread} without a final response.` };
      }
      return { status: turn.answer.trimStart().startsWith("BLOCKED:") ? "failed" : "done", result: turn.answer };
    } finally {
      this.active = undefined;
      this.turns.delete(turnId);
    }
  }

  /** Adds operator input to the running turn. Returns false when no turn is running. */
  async steer(text: string): Promise<boolean> {
    const active = this.active;
    if (!active) return false;
    await this.call("turn/steer", {
      threadId: this.thread, expectedTurnId: active.turnId, input: [{ type: "text", text, text_elements: [] }],
    });
    return true;
  }

  /** Interrupts the running turn. Returns false when no turn is running. */
  async interrupt(): Promise<boolean> {
    const active = this.active;
    if (!active) return false;
    await this.call("turn/interrupt", { threadId: this.thread, turnId: active.turnId });
    return true;
  }

  /** Ends the App Server at worker shutdown. */
  async close() {
    if (!this.dead) {
      this.child.stdin.end();
      const kill = setTimeout(() => this.child.kill("SIGKILL"), 3000);
      await this.exited;
      clearTimeout(kill);
    }
  }
}
