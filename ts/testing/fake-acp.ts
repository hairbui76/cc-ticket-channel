// A fake `gemini --acp` for worker tests: an ACP agent over stdio (NDJSON JSON-RPC, protocol 1),
// shaped like Gemini CLI 0.72.0. It logs every message it receives, and its own exit, to
// $FAKE_ACP_LOG as JSON lines {pid, method, params, args}, and keeps its sessions in
// $FAKE_ACP_LOG.sessions so session/load works in a later process. A prompt acts on its text:
//   quick       - "Working", a tool call, then "Done <ticket>"; end_turn with usage 10/5/15
//   slow        - like quick after $FAKE_ACP_SLOW_MS (default 800 ms)
//   permission  - asks session/request_permission first, then answers "Permission <optionId>"
//   hold        - runs until session/cancel, then stopReason "cancelled"
//   never       - never answers and ignores session/cancel
//   quota       - JSON-RPC error 429 "... RESOURCE_EXHAUSTED ... quota ..."
//   quotaretry  - like quota, with "Please retry in 1.2s" and a RetryInfo retryDelay "1s" in error.data
//   billing     - JSON-RPC error 403 "BILLING_DISABLED ..."
//   ratelimit   - JSON-RPC error 429 "Rate limit exceeded. Try again later."
//   fail        - JSON-RPC error 500 "Internal error"
//   blocked     - answers "BLOCKED: missing credentials"
//   die         - exits (code 3) while the prompt runs
//   anything else is echoed: "Echo: <text>"
// $FAKE_ACP_NO_LOAD=1 turns loadSession off; $FAKE_ACP_NO_SET_MODEL=1 makes session/set_model
// "method not found"; $FAKE_ACP_NO_MODELS=1 leaves `models` out of session/new and load;
// $FAKE_ACP_UNKNOWN=1 sends an unknown notification and an unknown session/update kind with every
// prompt. The model comes from -m/--model, else "auto". It runs as `--acp` (Gemini) or with the
// `acp` subcommand (agy). Without "yolo" in its arguments it asks session/request_permission before
// every tool call, as an agent without a YOLO mode would, and answers "Denied" when refused.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const log = process.env.FAKE_ACP_LOG!;
const store = log + ".sessions";
const args = Bun.argv.slice(2);
if (!args.includes("--acp") && args[0] !== "acp") process.exit(64);
const yolo = args.includes("yolo");
// The worker must not pass its broker settings (token file, broker URL) to the agent.
if (Object.keys(process.env).some(name => name.startsWith("TICKET_"))) process.exit(65);

const pid = process.pid;
const modelArg = args.indexOf("-m") >= 0 ? args[args.indexOf("-m") + 1] : args.indexOf("--model") >= 0 ? args[args.indexOf("--model") + 1] : undefined;
const MODELS = [
  { modelId: "auto", name: "Auto", description: "Let Gemini CLI choose" },
  { modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
  { modelId: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
];
let model = modelArg ?? "auto";
let sessionCount = 0;
let nextRequest = 1;
const waiting = new Map<number, (result: any) => void>();
const running = new Map<string, { cancel: () => void }>();

function note(method: string, params: unknown) {
  appendFileSync(log, JSON.stringify({ pid, method, params, args }) + "\n");
}
function send(message: Record<string, unknown>) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n"); }
const reply = (id: unknown, result: unknown) => send({ id, result });
const fail = (id: unknown, code: number, message: string) => send({ id, error: { code, message } });
const update = (sessionId: string, value: Record<string, unknown>) => send({ method: "session/update", params: { sessionId, update: value } });
const chunk = (sessionId: string, text: string) => update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
function sessions(): Record<string, { messages: string[] }> {
  return existsSync(store) ? JSON.parse(readFileSync(store, "utf8")) : {};
}
function save(id: string, text?: string) {
  const all = sessions();
  all[id] ??= { messages: [] };
  if (text) all[id].messages.push(text);
  writeFileSync(store, JSON.stringify(all));
}
function ask(method: string, params: Record<string, unknown>): Promise<any> {
  const id = nextRequest++;
  return new Promise(resolve => { waiting.set(id, resolve); send({ id, method, params }); });
}
const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
const models = () => (process.env.FAKE_ACP_NO_MODELS === "1" ? undefined : { availableModels: MODELS, currentModelId: model });
const modes = { availableModes: [{ id: "default", name: "Default" }, { id: "yolo", name: "YOLO" }],
  currentModeId: args.includes("yolo") ? "yolo" : "default" };

async function prompt(id: unknown, params: any) {
  const sessionId = String(params.sessionId);
  if (!sessions()[sessionId]) return fail(id, -32602, `Session not found: ${sessionId}`);
  const text = (params.prompt ?? []).filter((block: any) => block.type === "text").map((block: any) => block.text).join("");
  save(sessionId, text);
  const ticket = /^Ticket (\S+)/.exec(text)?.[1] ?? "chat";
  const has = (word: string) => new RegExp(`\\b${word}\\b`).test(text);
  const done = async (answer: string) => {
    chunk(sessionId, "Working");
    if (!yolo) {
      const permission = await ask("session/request_permission", { sessionId,
        toolCall: { toolCallId: "t1", title: "Read file", kind: "read", status: "pending" },
        options: [{ optionId: "deny", name: "Deny", kind: "reject_once" }, { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "allow-always", name: "Always allow", kind: "allow_always" }] });
      if (permission?.outcome?.outcome !== "selected" || !String(permission.outcome.optionId).startsWith("allow")) {
        chunk(sessionId, "Denied");
        return reply(id, { stopReason: "end_turn", usage });
      }
    }
    update(sessionId, { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read file", kind: "read", status: "completed" });
    chunk(sessionId, answer);
    reply(id, { stopReason: "end_turn", usage, _meta: { quota: { token_count: { input_tokens: 10, output_tokens: 5 } } } });
  };
  if (process.env.FAKE_ACP_UNKNOWN === "1") {
    send({ method: "_fake/telemetry", params: { sessionId, value: 1 } });
    update(sessionId, { sessionUpdate: "brand_new_kind", detail: "ignored" });
  }
  if (has("die")) { chunk(sessionId, "About to crash"); setTimeout(() => process.exit(3), 50); return; }
  if (has("quotaretry")) {
    return send({ id, error: { code: 429, message: "You exceeded your current quota. RESOURCE_EXHAUSTED. Please retry in 1.2s.",
      data: { details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "1s" }] } } });
  }
  if (has("billing")) return fail(id, 403, "BILLING_DISABLED: This API method requires billing to be enabled.");
  if (has("quota")) return fail(id, 429, "You exceeded your current quota, please check your plan and billing details. RESOURCE_EXHAUSTED: Quota exceeded for metric: generate_content_free_tier_requests, limit: 50");
  if (has("ratelimit")) return fail(id, 429, "Rate limit exceeded. Try again later.");
  if (has("fail")) return fail(id, 500, "Internal error");
  if (has("never")) return;
  if (has("hold")) {
    chunk(sessionId, "Holding");
    await new Promise<void>(resolve => running.set(sessionId, { cancel: resolve }));
    running.delete(sessionId);
    return reply(id, { stopReason: "cancelled" });
  }
  if (has("permission")) {
    const answer = await ask("session/request_permission", { sessionId,
      toolCall: { toolCallId: "w1", title: "Write file", kind: "edit", status: "pending" },
      options: [{ optionId: "no", name: "Reject", kind: "reject_once" }, { optionId: "once", name: "Allow", kind: "allow_once" },
        { optionId: "always", name: "Always allow", kind: "allow_always" }] });
    return done(`Permission ${answer?.outcome?.outcome === "selected" ? answer.outcome.optionId : "cancelled"}`);
  }
  if (has("slow")) await Bun.sleep(Number(process.env.FAKE_ACP_SLOW_MS ?? 800));
  if (has("quick") || has("slow")) return done(`Done ${ticket} with ${model}`);
  if (has("blocked")) return done("BLOCKED: missing credentials");
  done(`Echo: ${text}`);
}

createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", line => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.method === undefined) {
    // An answer to one of our requests (session/request_permission).
    note("response", message.result ?? message.error);
    waiting.get(message.id)?.(message.result);
    waiting.delete(message.id);
    return;
  }
  note(message.method, message.params ?? {});
  const { id, params } = message;
  switch (message.method) {
    case "initialize":
      return reply(id, { protocolVersion: 1, authMethods: [], agentInfo: { name: "gemini-cli", title: "Gemini CLI", version: "0.72.0-fake" },
        agentCapabilities: { loadSession: process.env.FAKE_ACP_NO_LOAD !== "1", promptCapabilities: { image: true, audio: true, embeddedContext: true } } });
    case "session/new": {
      const sessionId = `sess-${pid}-${++sessionCount}`;
      save(sessionId);
      return reply(id, { sessionId, modes, models: models() });
    }
    case "session/load": {
      if (process.env.FAKE_ACP_NO_LOAD === "1") return fail(id, -32601, "Method not found: session/load");
      const saved = sessions()[params.sessionId];
      if (!saved) return fail(id, -32603, `No previous session found with ID ${params.sessionId}`);
      // Gemini replays the history as session/update notifications before it answers.
      for (const text of saved.messages) update(params.sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text } });
      chunk(params.sessionId, "(history)");
      return reply(id, { modes, models: models() });
    }
    case "session/prompt":
      return void prompt(id, params);
    case "session/cancel":
      running.get(params.sessionId)?.cancel();
      return;
    case "session/set_model":
      if (process.env.FAKE_ACP_NO_SET_MODEL === "1") return fail(id, -32601, "Method not found: session/set_model");
      if (!MODELS.some(m => m.modelId === params.modelId)) return fail(id, -32602, `Unknown model ${params.modelId}`);
      model = params.modelId;
      return reply(id, {});
    default:
      if (id !== undefined) fail(id, -32601, `Method not found: ${message.method}`);
  }
});
process.on("exit", code => note("exit", { code }));
