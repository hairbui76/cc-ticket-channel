// A JSON-RPC 2.0 client for the Agent Client Protocol (ACP) over a child process's stdio: one JSON
// message per line (NDJSON), as `gemini --acp` speaks it (@agentclientprotocol/sdk, protocol
// version 1). The client sends requests and notifications to the agent and answers the agent's own
// requests (session/request_permission) through `onRequest`. It knows no ACP method itself.
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { isObject } from "./auth";

type Json = Record<string, unknown>;
type Process = ChildProcessByStdio<Writable, Readable, null>;
type Pending = { method: string; resolve: (value: unknown) => void; reject: (error: Error) => void; timer?: ReturnType<typeof setTimeout> };

/** The ACP protocol version this client speaks. */
export const ACP_PROTOCOL_VERSION = 1;
/** JSON-RPC "method not found". */
export const METHOD_NOT_FOUND = -32601;

/** A JSON-RPC error answer. For Gemini prompts, `code` is often the HTTP status (429). */
export class AcpError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) { super(message); }
}

/** The agent process ended; every pending and later call fails with this. */
export class AcpExited extends Error {}

/** A request timed out waiting for the agent's answer. */
export class AcpTimeout extends Error {}

export type AcpOptions = {
  cwd: string;
  env?: Record<string, string | undefined>;
  log?: (message: string) => void;
  /** Answers a request from the agent; a throw becomes a JSON-RPC error. Unset: method not found. */
  onRequest?: (method: string, params: Json) => Promise<unknown> | unknown;
  onNotification?: (method: string, params: Json) => void;
  /** Where the agent's stderr goes (default: inherited). */
  stderr?: "inherit" | "ignore";
};

export class AcpConnection {
  readonly exited: Promise<AcpExited>;
  readonly pid: number | undefined;
  private sequence = 0;
  private calls = new Map<number, Pending>();
  private dead?: AcpExited;
  private log: (message: string) => void;

  private constructor(private child: Process, private options: AcpOptions, private detached: boolean) {
    this.pid = child.pid;
    this.log = options.log ?? (() => {});
    let launchError: Error | undefined;
    child.on("error", error => { launchError = error; });
    child.stdin.on("error", () => {});
    const onParentExit = () => this.kill();
    process.once("exit", onParentExit);
    child.once("exit", () => {
      // Reap any descendants left in the agent's process group so nothing holds stdio open or survives it.
      if (this.detached && this.pid) {
        try { process.kill(-this.pid, "SIGKILL"); } catch { /* group already empty */ }
      }
    });
    const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
    reader.on("line", line => this.handle(line));
    this.exited = new Promise(resolve => {
      child.once("close", (code, signal) => {
        process.removeListener("exit", onParentExit);
        reader.close();
        const reason = launchError?.message ?? (signal ? `signal ${signal}` : `exit code ${code}`);
        this.dead = new AcpExited(`ACP agent exited (${reason})`);
        for (const call of this.calls.values()) { clearTimeout(call.timer); call.reject(this.dead); }
        this.calls.clear();
        resolve(this.dead);
      });
    });
  }

  /** Start the agent in its own process group. Its stderr is inherited (the CLI logs there), stdout carries only ACP. */
  static spawn(command: string, args: string[], options: AcpOptions): AcpConnection {
    const detached = process.platform !== "win32";
    const child = spawn(command, args, {
      cwd: options.cwd, stdio: ["pipe", "pipe", options.stderr ?? "inherit"],
      env: options.env ?? process.env, detached,
    }) as unknown as Process;
    return new AcpConnection(child, options, detached);
  }

  get alive() { return !this.dead; }

  /** Send a request; resolves with its result, rejects with AcpError, AcpTimeout or AcpExited. */
  request<T = unknown>(method: string, params: Json, timeoutMs?: number): Promise<T> {
    if (this.dead) return Promise.reject(this.dead);
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      const call: Pending = { method, resolve: value => resolve(value as T), reject };
      if (timeoutMs !== undefined) {
        call.timer = setTimeout(() => {
          this.calls.delete(id);
          reject(new AcpTimeout(`${method} timed out after ${Math.round(timeoutMs / 1000)} s`));
        }, timeoutMs);
      }
      this.calls.set(id, call);
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: Json) {
    if (!this.dead) this.write({ jsonrpc: "2.0", method, params });
  }

  private signal(sig: NodeJS.Signals) {
    if (this.detached && this.pid) {
      try { process.kill(-this.pid, sig); return; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      }
    }
    try { this.child.kill(sig); } catch { /* already exited */ }
  }

  /** End the agent (and its process group): SIGTERM, then SIGKILL after `graceMs`. Resolves once it exited. */
  async close(graceMs = 5000): Promise<void> {
    if (this.dead) return;
    this.child.stdin.end();
    this.signal("SIGTERM");
    const timer = setTimeout(() => this.signal("SIGKILL"), graceMs);
    await this.exited;
    clearTimeout(timer);
  }

  kill() { if (!this.dead) this.signal("SIGKILL"); }

  private write(message: Json) {
    try { this.child.stdin.write(JSON.stringify(message) + "\n"); }
    catch { /* the close handler fails pending calls */ }
  }

  private handle(line: string) {
    if (!line.trim()) return;
    let message: unknown;
    try { message = JSON.parse(line); } catch {
      this.log("ACP agent wrote a line that is not JSON; ignoring it");
      return;
    }
    if (!isObject(message)) return;
    const { id, method } = message;
    if (typeof method === "string") {
      const params = isObject(message.params) ? message.params : {};
      if (id === undefined || id === null) {
        try { this.options.onNotification?.(method, params); }
        catch (error) { this.log(`Handling ${method} failed: ${error instanceof Error ? error.message : "error"}`); }
      } else {
        void this.answer(id, method, params);
      }
      return;
    }
    if (typeof id !== "number") return;
    const call = this.calls.get(id);
    if (!call) return;
    this.calls.delete(id);
    clearTimeout(call.timer);
    if (isObject(message.error)) {
      const code = typeof message.error.code === "number" ? message.error.code : -32603;
      const text = typeof message.error.message === "string" ? message.error.message : `${call.method} failed`;
      call.reject(new AcpError(code, text, message.error.data));
    } else {
      call.resolve(message.result);
    }
  }

  private async answer(id: unknown, method: string, params: Json) {
    try {
      if (!this.options.onRequest) throw new AcpError(METHOD_NOT_FOUND, `Method not found: ${method}`);
      const result = await this.options.onRequest(method, params);
      this.write({ jsonrpc: "2.0", id, result: result ?? null });
    } catch (error) {
      const code = error instanceof AcpError ? error.code : -32603;
      this.write({ jsonrpc: "2.0", id, error: { code, message: error instanceof Error ? error.message : "Internal error" } });
    }
  }
}
