// The ask_master MCP server the agent runs over stdio (bun ts/ask-relay.ts). It offers ask_master and check_answer
// and forwards each call, with the session nonce, to the worker's ask bridge (ts/ask-bridge.ts) over the Unix socket
// named by TICKET_ASK_SOCKET. Minimal JSON-RPC 2.0 over newline-delimited stdio (the repo has no MCP SDK):
// initialize, ping, tools/list and tools/call; notifications get no answer.
import { createConnection } from "node:net";

export const RELAY_VERSION = "0.1.0";
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
/** A response line from the bridge carries the coordinator's answer; it is read up to this many bytes. */
const RESPONSE_LIMIT = 64 * 1024;
/** The broker's question limit (characters), as ts/ask-bridge.ts QUESTION_LIMIT; the bridge refuses a longer one. */
export const QUESTION_MAX = 2000;
const WAIT = { type: ["integer", "null"], minimum: 0, maximum: 900,
  description: "Seconds to wait for the answer (default 300, at most 900; the ticket's wait budget may shorten it)." };

export const ASK_MASTER_DESCRIPTION
  = "Ask the coordinator that owns this ticket one specific blocking question about it; not for status or permission outside scope.";
export const TOOLS = [
  { name: "ask_master", description: ASK_MASTER_DESCRIPTION,
    inputSchema: { type: "object", additionalProperties: false, required: ["question"],
      properties: { question: { type: "string", minLength: 1, maxLength: QUESTION_MAX }, wait_seconds: WAIT } } },
  { name: "check_answer",
    description: "Wait for or read the answer of the coordinator that owns this ticket to an earlier ask_master question, by its question_id.",
    inputSchema: { type: "object", additionalProperties: false, required: ["question_id"],
      properties: { question_id: { type: ["string", "integer"] }, wait_seconds: WAIT } } },
];

/**
 * Goal 21 #20: CI results for the worker's own branch, read-only. Listed only when the relay runs with TICKET_ASK_CI=1
 * (the Claude worker's mcp-config); TOOLS (also the Codex App Server's dynamic tools) stays as it is. The bridge's worker
 * asks the broker with its own token: the session never holds one.
 */
export const CI_STATUS_TOOL = { name: "ci_status",
  description: "Read-only: the newest CI run of a wip/ branch, or the run of one commit on it (status, pass/fail counts, failing tests).",
  inputSchema: { type: "object", additionalProperties: false, required: ["branch"],
    properties: { branch: { type: "string", minLength: 1, maxLength: 200, pattern: "^wip/[A-Za-z0-9._/-]+$" },
      sha: { type: "string", pattern: "^[0-9a-fA-F]{40}$", description: "The full 40-character commit; omit for the branch's newest run." } } } };

/**
 * token-diet td-4: search_tickets, read-only, answered by the worker with its own token (op "search"). Listed only when
 * the relay runs with TICKET_ASK_SEARCH=1: the worker sets it once it passes the bridge a searchTickets callback.
 */
export const SEARCH_TICKETS_TOOL = { name: "search_tickets",
  description: "Read-only: find earlier tickets by a case-insensitive substring of their id, body or result, newest first, "
    + "with a <= 200-character snippet around the match. Search before re-investigating what an earlier ticket found.",
  inputSchema: { type: "object", additionalProperties: false, required: ["query"],
    properties: { query: { type: "string", minLength: 2, maxLength: 200 }, limit: { type: "integer", minimum: 1, maximum: 10 } } } };

type Bridge = { socket: string; nonce: string };
type RelayOptions = { ci?: boolean; search?: boolean };
// No structuredContent (and no outputSchema): Claude Code shows the model a result's structuredContent instead of its
// text when both are present, so the agent would see only {question_id, answered} and not master's answer.
type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

/** Send one request line to the bridge and read its one response line. */
export function callBridge(bridge: Bridge, request: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(bridge.socket);
    let buffer = Buffer.alloc(0);
    let done = false;
    const finish = (error: Error | null, value?: Record<string, unknown>) => {
      if (done) return;
      done = true;
      socket.destroy();
      if (error) reject(error); else resolve(value!);
    };
    socket.on("connect", () => socket.write(JSON.stringify({ ...request, nonce: bridge.nonce }) + "\n"));
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const newline = buffer.indexOf(0x0a);
      if (newline < 0) {
        if (buffer.length > RESPONSE_LIMIT) finish(new Error("the ask bridge's response is too large"));
        return;
      }
      try {
        const parsed = JSON.parse(buffer.subarray(0, newline).toString("utf8"));
        if (typeof parsed !== "object" || parsed === null) throw new Error();
        finish(null, parsed);
      } catch { finish(new Error("the ask bridge sent an invalid response")); }
    });
    socket.on("error", error => finish(new Error(`the ask bridge is unreachable (${(error as NodeJS.ErrnoException).code ?? "error"})`)));
    socket.on("close", () => finish(new Error("the ask bridge closed the connection without an answer")));
  });
}

async function callTool(bridge: Bridge | null, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const error = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });
  if (!bridge) return error("ask_master is not available in this session (no ask bridge is configured).");
  // Only the known arguments are forwarded; any other is ignored, not refused (agy adds toolSummary to every call).
  if (name === "ci_status" || name === "search_tickets") {
    const request: Record<string, unknown> = name === "ci_status"
      ? { op: "ci", branch: args.branch, sha: args.sha } : { op: "search", query: args.query, limit: args.limit };
    for (const key of Object.keys(request)) if (request[key] === undefined) delete request[key];
    try {
      const response = await callBridge(bridge, request);
      if (response.ok !== true) return error(typeof response.error === "string" ? response.error : "the ask bridge refused the call");
      return { content: [{ type: "text", text: String(response.text) }] };
    } catch (e) {
      return error((e as Error).message);
    }
  }
  const request: Record<string, unknown> = name === "ask_master"
    ? { op: "ask", question: args.question }
    : { op: "check", question_id: args.question_id };
  if (args.wait_seconds !== undefined) request.wait_seconds = args.wait_seconds;
  try {
    const response = await callBridge(bridge, request);
    if (response.ok !== true) return error(typeof response.error === "string" ? response.error : "the ask bridge refused the call");
    return { content: [{ type: "text", text: String(response.text) }] };
  } catch (e) {
    return error((e as Error).message);
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Handle one JSON-RPC message; returns the response, or null for a notification or a client response. */
export async function handleMessage(bridge: Bridge | null, message: unknown, options: RelayOptions = {}): Promise<unknown | null> {
  const error = (id: unknown, code: number, text: string) => ({ jsonrpc: "2.0", id, error: { code, message: text } });
  if (!isObject(message) || message.jsonrpc !== "2.0") return error(null, -32600, "Invalid request");
  if (typeof message.method !== "string" || message.id === undefined) return null;
  const { id, method } = message;
  if (id === null || (typeof id !== "string" && typeof id !== "number")) return error(null, -32600, "Invalid request id");
  const params = isObject(message.params) ? message.params : {};
  const result = (value: unknown) => ({ jsonrpc: "2.0", id, result: value });
  switch (method) {
    case "initialize": {
      const requested = params.protocolVersion;
      return result({
        protocolVersion: typeof requested === "string" && PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "ticket-ask", title: "Ask the coordinator", version: RELAY_VERSION },
      });
    }
    case "ping":
      return result({});
    case "tools/list":
      return result({ tools: [...TOOLS, ...(options.ci ? [CI_STATUS_TOOL] : []), ...(options.search ? [SEARCH_TICKETS_TOOL] : [])] });
    case "tools/call": {
      const name = params.name;
      if (name !== "ask_master" && name !== "check_answer" && !(options.ci && name === "ci_status")
          && !(options.search && name === "search_tickets")) return error(id, -32602, "Unknown tool");
      const args = params.arguments === undefined ? {} : params.arguments;
      if (!isObject(args)) return error(id, -32602, "arguments must be an object");
      return result(await callTool(bridge, name, args));
    }
    default:
      return error(id, -32601, "Method not found");
  }
}

/** Serve MCP on stdin/stdout until stdin closes. */
export async function main(env: Record<string, string | undefined> = process.env): Promise<void> {
  const bridge = env.TICKET_ASK_SOCKET && env.TICKET_ASK_NONCE
    ? { socket: env.TICKET_ASK_SOCKET, nonce: env.TICKET_ASK_NONCE } : null;
  const options: RelayOptions = { ci: env.TICKET_ASK_CI === "1", search: env.TICKET_ASK_SEARCH === "1" };
  const write = (value: unknown) => process.stdout.write(JSON.stringify(value) + "\n");
  const pending = new Set<Promise<void>>();
  let buffer = "";
  const decoder = new TextDecoder();
  for await (const chunk of process.stdin) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line === "") continue;
      let message: unknown;
      try { message = JSON.parse(line); }
      catch { write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); continue; }
      // Calls run concurrently, so a ping is answered while ask_master waits.
      const task = handleMessage(bridge, message, options)
        .then(response => { if (response !== null) write(response); },
          () => { if (isObject(message)) write({ jsonrpc: "2.0", id: message.id ?? null, error: { code: -32603, message: "Internal error" } }); })
        .finally(() => pending.delete(task));
      pending.add(task);
    }
  }
  await Promise.all(pending);
}

if (import.meta.main) await main();
