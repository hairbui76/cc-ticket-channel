import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { isObject } from "./auth";

type Process = ChildProcessByStdio<Writable, Readable, null>;
type Outcome = { status: "done" | "failed"; result: string };
type RpcMessage = Record<string, unknown>;

function object(value: unknown): RpcMessage {
  if (!isObject(value)) throw new Error("Invalid response from Codex App Server");
  return value;
}

function id(value: unknown): string {
  if (typeof value !== "string" || !value) throw new Error("Missing Codex thread or turn ID");
  return value;
}

class AppServer {
  private sequence = 0;
  private earlyEvents: RpcMessage[] = [];

  constructor(private process: Process, private messages: AsyncIterableIterator<string>) {}

  async send(message: RpcMessage) {
    await new Promise<void>((resolve, reject) => {
      this.process.stdin.write(JSON.stringify(message) + "\n", error => error ? reject(error) : resolve());
    });
  }

  async receive(): Promise<RpcMessage> {
    while (true) {
      const { value: line, done } = await this.messages.next();
      if (done) break;
      let message: unknown;
      try { message = JSON.parse(line); } catch { continue; }
      if (!isObject(message)) continue;
      if ("id" in message && "method" in message) {
        await this.send({ id: message.id, error: {
          code: -32601, message: "Interactive client requests are unavailable",
        } });
      } else {
        return message;
      }
    }
    throw new Error("Codex App Server exited before the turn completed");
  }

  async call(method: string, params: RpcMessage): Promise<RpcMessage> {
    const requestId = ++this.sequence;
    await this.send({ id: requestId, method, params });
    while (true) {
      const message = await this.receive();
      if (message.id === requestId) {
        if (isObject(message.error)) throw new Error(`${method}: ${message.error.message ?? "request failed"}`);
        return object(message.result);
      }
      if (message.method === "turn/completed" || message.method === "item/completed") {
        this.earlyEvents.push(message);
      }
    }
  }

  async run(ticket: string, body: string, cwd: string): Promise<Outcome> {
    await this.call("initialize", { clientInfo: { name: "ticket-channel", version: "0.1.0" } });
    await this.send({ method: "initialized", params: {} });
    const thread = id(object((await this.call("thread/start", {
      cwd, approvalPolicy: "never", sandbox: "workspace-write",
      developerInstructions: "Handle the broker ticket in the assigned workspace. Keep your changes scoped "
        + "to the ticket. If blocked or clarification is needed, start your final answer with BLOCKED: "
        + "and explain why. Report changes and verification in your final answer.",
    })).thread).id);
    console.error(`[ticket-codex] Running ticket ${ticket} in Codex thread ${thread}`);
    const turnId = id(object((await this.call("turn/start", {
      threadId: thread, cwd, approvalPolicy: "never",
      sandboxPolicy: { type: "workspaceWrite", networkAccess: false, writableRoots: [cwd],
        excludeSlashTmp: true, excludeTmpdirEnvVar: true },
      input: [{ type: "text", text: `Ticket ${ticket}\n\n${body}` }],
    })).turn).id);

    let answer = "";
    while (true) {
      const { method, params } = this.earlyEvents.shift() ?? await this.receive();
      if (!isObject(params) || params.threadId !== thread) continue;
      if (method === "item/completed" && params.turnId === turnId) {
        const item = object(params.item);
        if (item.type === "agentMessage" && item.phase !== "commentary" && typeof item.text === "string") {
          answer = item.text;
        }
      }
      if (method !== "turn/completed") continue;
      const completed = object(params.turn);
      if (completed.id !== turnId) continue;
      if (completed.status !== "completed") {
        const error = isObject(completed.error) ? completed.error.message : undefined;
        return { status: "failed", result: `Codex turn ${turnId} in thread ${thread}: ${error ?? completed.status}` };
      }
      if (!answer.trim()) return { status: "failed", result: `Codex completed thread ${thread} without a final response.` };
      return { status: answer.trimStart().startsWith("BLOCKED:") ? "failed" : "done", result: answer };
    }
  }
}

export async function executeTicket(
  command: string, cwd: string, seconds: number, ticket: string, body: string, signal: AbortSignal,
): Promise<Outcome> {
  signal.throwIfAborted();
  const child = spawn(command, ["app-server", "--listen", "stdio://"], {
    cwd, stdio: ["pipe", "pipe", "inherit"],
    env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("TICKET_"))),
  });
  let launchError: Error | undefined;
  child.on("error", error => { launchError = error; });
  child.stdin.on("error", () => {});
  const closed = new Promise<void>(resolve => { child.once("close", () => resolve()); });
  const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const stop = () => child.kill("SIGKILL");
  signal.addEventListener("abort", stop, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; stop(); }, seconds * 1000);
  try {
    const outcome = await new AppServer(child, reader[Symbol.asyncIterator]()).run(ticket, body, cwd);
    signal.throwIfAborted();
    return outcome;
  } catch (error) {
    signal.throwIfAborted();
    return { status: "failed", result: timedOut
      ? `Codex timed out after ${seconds} seconds. Inspect the workspace before retrying.`
      : `Codex App Server error: ${launchError?.message ?? (error instanceof Error ? error.message : "request failed")}` };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    reader.close();
    child.stdout.resume();
    child.stdin.end();
    const shutdown = setTimeout(stop, 3000);
    await closed;
    clearTimeout(shutdown);
  }
}
