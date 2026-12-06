// A fake `gemini --acp` for worker tests: an ACP agent over stdio (NDJSON JSON-RPC, protocol 1),
// shaped like Gemini CLI 0.72.0. It logs every message it receives, and its own exit, to
// $FAKE_ACP_LOG as JSON lines {pid, pidns, instance, method, params, args} (pidns: its pid namespace, so a test can
// map the pid of an agent in the containment wrapper to the host's; instance: random per process, since a restarted
// agent can get the same inner pid in a namespace with a reused number), and keeps its sessions in
// $FAKE_ACP_LOG.sessions so session/load works in a later process. A prompt acts on its text:
//   quick       - "Working", a tool call, then "Done <ticket>"; end_turn with usage 10/5/15
//   slow        - like quick after $FAKE_ACP_SLOW_MS (default 800 ms)
//   permission  - asks session/request_permission first, then answers "Permission <optionId>"
//   hold        - runs until session/cancel, then stopReason "cancelled"
//                 with canceltrail, exercise late output and relay calls on the next load and prompt
//   quiethold   - like hold without its "Holding" chunk: no session/update at all before "cancelled"
//   timeout-report - streams a report, then waits for cancel; timeout-stub streams a waiting stub,
//                    timeout-reset discards a retried segment, timeout-long emits a large chunk,
//                    timeout-end-turn replies end_turn to cancellation, and timeout-stall ignores it
//   never       - never answers and ignores session/cancel
//   quota       - JSON-RPC error 429 "... RESOURCE_EXHAUSTED ... quota ..."
//   quotaretry  - like quota, with "Please retry in 1.2s" and a RetryInfo retryDelay "1s" in error.data
//   billing     - JSON-RPC error 403 "BILLING_DISABLED ..."
//   ratelimit   - JSON-RPC error 429 "Rate limit exceeded. Try again later."
//   fail        - JSON-RPC error 500 "Internal error"
//   blocked     - answers "BLOCKED: missing credentials"
//   die         - exits (code 3) while the prompt runs
//   askmaster   - (Goal 12) like agy: starts the session/new mcpServers entry "ticket" (stdio, env as name/value
//                 pairs over its own), announces a tool_call titled mcp_ticket_ask_master and calls the relay's
//                 ask_master with the ticket body's first line as the question ("len=N": N x characters instead),
//                 wait_seconds from "wait=N" (default 1) and agy's extra toolSummary argument. It logs "asked"
//                 {text} and "relay" {server, environ, results}; then ("slow") waits $FAKE_ACP_SLOW_MS, and answers
//                 "Done <ticket>: <tool text>". session/cancel ends it (stopReason "cancelled"; a waiting call's
//                 answer is still logged when it comes within a second). With "checkafter=MS" it then waits MS and
//                 calls check_answer {question_id, wait_seconds: 0} (logged "checked" {text}). With "holdsocket" it
//                 also opens a connection of its own to the relay's socket, sends half a line and never closes it
//                 (an MCP child the agent keeps alive with a connection open).
//   detach      - (Goal 14) first leaves a detached process behind: `setsid sleep 3171` started by an intermediate
//                 shell that exits at once (logged "detached" {childPid}, a pid of the agent's namespace), then goes
//                 on with the rest of the text (with "hold" it holds, with "quick" it ends normally)
//   anything else is echoed: "Echo: <text>"
// $FAKE_ACP_NO_LOAD=1 turns loadSession off; $FAKE_ACP_LOAD_HANG=1 makes session/load never answer; an unknown
// session id in session/load is a JSON-RPC error; $FAKE_ACP_NO_SET_MODEL=1 makes session/set_model
// "method not found"; $FAKE_ACP_NO_MODELS=1 leaves `models` out of session/new and load;
// $FAKE_ACP_UNKNOWN=1 sends an unknown notification and an unknown session/update kind with every
// prompt. The model comes from -m/--model, else "auto". It runs as `--acp` (Gemini) or with the
// `acp` subcommand (agy). Without "yolo" or --dangerously-skip-permissions in its arguments it asks
// session/request_permission before every tool call, as an agent without a YOLO mode would, and
// answers "Denied" when refused. $FAKE_ACP_CONFIG_OPTIONS=1 also returns ACP config options: a
// "model" select (category model) and an "effort" select (category thought_level), changed with
// session/set_config_option.
// As `agy usage` it prints $FAKE_AGY_USAGE_FILE (default: the four real agy 1.5.24 rows); with
// $FAKE_AGY_USAGE_MODE "signedout", "fail", "sleep", "huge" or "junk" it misbehaves accordingly.
// As `agy models` it prints $FAKE_AGY_MODELS (default: a list with a "*" on the current model).
// Both log {method: "cli usage" | "cli models"}.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { appendFileSync, existsSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { waitFor } from "../testing";
import { AGY_PROMPT_RESPONSE } from "./fake-token-frames";
import { handleMessage } from "../ask-relay";

const log = process.env.FAKE_ACP_LOG!;
const store = log + ".sessions";
const args = Bun.argv.slice(2);
const REAL_USAGE = [
  "Gemini Models\tWeekly Limit Remaining\t100%\t2026-12-11T10:11:02Z",
  "Gemini Models\tFive Hour Limit Remaining\t100%\t2026-12-04T15:11:02Z",
  "Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z",
  "Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z",
].join("\n") + "\n";
const pidns = readlinkSync("/proc/self/ns/pid");
const instance = randomUUID();
if (args[0] === "usage" || args[0] === "models") {
  appendFileSync(process.env.FAKE_ACP_LOG!, JSON.stringify({ pid: process.pid, pidns, instance, method: `cli ${args[0]}`, params: {}, args }) + "\n");
  if (Object.keys(process.env).some(name => name.startsWith("TICKET_"))) process.exit(65);
  if (args[0] === "models") {
    process.stdout.write(process.env.FAKE_AGY_MODELS ?? "Available models:\n* gemini-3-pro\tGemini 3 Pro\n  claude-sonnet-4-5\tClaude Sonnet 4.5\n  gpt-5\tGPT-5\n");
    process.exit(0);
  }
  const mode = process.env.FAKE_AGY_USAGE_MODE ?? "ok";
  if (mode === "signedout") { process.stderr.write("Error: not logged in (last account owner@example.com)\n"); process.exit(1); }
  if (mode === "fail") { process.stderr.write("internal failure for owner@example.com with Bearer abc.def.ghi\n"); process.exit(2); }
  if (mode === "sleep") { await Bun.sleep(60_000); process.exit(0); }
  if (mode === "huge") { process.stdout.write("x".repeat(2 * 1024 * 1024)); process.exit(0); }
  if (mode === "junk") { process.stdout.write("Usage:\n  nothing to see\n<html>oops</html>\n"); process.exit(0); }
  const file = process.env.FAKE_AGY_USAGE_FILE;
  process.stdout.write(file && existsSync(file) ? readFileSync(file, "utf8") : REAL_USAGE);
  process.exit(0);
}
if (!args.includes("--acp") && args[0] !== "acp") process.exit(64);
const yolo = args.includes("yolo") || args.includes("--dangerously-skip-permissions");
// The worker must not pass its broker settings (token file, broker URL) to the agent.
if (Object.keys(process.env).some(name => name.startsWith("TICKET_"))) process.exit(65);

const pid = process.pid;
const modelArg = args.indexOf("-m") >= 0 ? args[args.indexOf("-m") + 1] : args.indexOf("--model") >= 0 ? args[args.indexOf("--model") + 1] : undefined;
// $FAKE_ACP_AGY_MODELS=1: agy's "<model>-<effort>" `models` IDs (the ticket-model contract's base IDs), starting on
// gemini-4-neon-medium, and like agy a session keeps its model across session/load in a later process.
const agyModels = process.env.FAKE_ACP_AGY_MODELS === "1";
const MODELS = agyModels ? [
  ...["low", "medium", "high", "xhigh"].map(level => ({ modelId: `gemini-4-neon-${level}`, name: `Gemini 4 Neon (${level})` })),
  ...["low", "medium", "high"].map(level => ({ modelId: `claude-opus-5-5-${level}`, name: `Claude Opus 5.5 (${level})` })),
  ...["low", "medium", "high"].map(level => ({ modelId: `claude-sonnet-5-5-${level}`, name: `Claude Sonnet 5.5 (${level})` })),
] : [
  { modelId: "auto", name: "Auto", description: "Let Gemini CLI choose" },
  { modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
  { modelId: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
  { modelId: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
];
// Like agy 1.5.24: per-model thinking levels, a thought_level option that lists the current model's
// levels (none for the orchestrator), and a `models` list of "<model>-<level>" IDs (the bare ID
// for a model without levels).
const primaryModel = process.env.FAKE_ACP_CONFIG_MODEL ?? "gemini-3-pro";
const CONFIG_MODELS = [
  { value: primaryModel, name: "Gemini 3 Pro", levels: ["low", "medium", "high", "xhigh"] },
  { value: "claude-opus", name: "Claude Opus", levels: ["low", "medium", "high"] },
  { value: "orchestrator", name: "Orchestrator", levels: [] as string[] },
];
type SessionState = { model: string; configModel: string; configEffort: string };
const defaultState = (): SessionState => ({ model: modelArg ?? (agyModels ? "gemini-4-neon-medium" : "auto"), configModel: primaryModel, configEffort: "medium" });
const sessionStates = new Map<string, SessionState>();
const stateOf = (sessionId: string): SessionState => {
  let state = sessionStates.get(sessionId);
  if (!state) { state = defaultState(); sessionStates.set(sessionId, state); }
  return state;
};
const levelsOf = (model: string) => CONFIG_MODELS.find(m => m.value === model)?.levels ?? [];
const configOptions = (state: SessionState) => process.env.FAKE_ACP_CONFIG_OPTIONS !== "1" ? undefined : [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: state.configModel,
    options: [{ group: "g", name: "Models", options: CONFIG_MODELS.map(({ value, name }) => ({ value, name })) }] },
  ...levelsOf(state.configModel).length ? [{ id: "thought_level", name: "Thinking", category: "thought_level", type: "select", currentValue: state.configEffort,
    options: levelsOf(state.configModel).map(value => ({ value, name: value })) }] : [],
  { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] },
];
const comboModels = (state: SessionState) => ({ currentModelId: `${state.configModel}-${state.configEffort}`, availableModels: CONFIG_MODELS.flatMap(m =>
  m.levels.length ? m.levels.map(level => ({ modelId: `${m.value}-${level}`, name: `${m.name} (${level})` })) : [{ modelId: m.value, name: m.name }]) });
let sessionCount = 0;
let nextRequest = 1;
const waiting = new Map<number, (result: any) => void>();
const running = new Map<string, { cancel: () => void }>();
/** session/new's mcpServers, per session. */
const mcpServers = new Map<string, any[]>();
const cancelledRelays = new Map<string, { socket: string; nonce: string }>();

function relayOf(sessionId: string) {
  const server = mcpServers.get(sessionId)?.find(entry => entry?.name === "ticket");
  const socket = server?.env?.find((entry: { name: string }) => entry.name === "TICKET_ASK_SOCKET")?.value;
  const nonce = server?.env?.find((entry: { name: string }) => entry.name === "TICKET_ASK_NONCE")?.value;
  return typeof socket === "string" && typeof nonce === "string" ? { socket, nonce } : undefined;
}

async function lateRelay(bridge: { socket: string; nonce: string }, phase: "load" | "follow-up") {
  const response = await handleMessage(bridge, { jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "ask_master", arguments: { question: "Late question from the cancelled prompt", wait_seconds: 0 } } });
  note("late-relay", { phase, refused: (response as { result?: { isError?: boolean } })?.result?.isError === true });
}

function note(method: string, params: unknown) {
  appendFileSync(log, JSON.stringify({ pid, pidns, instance, method, params, args }) + "\n");
}
if (process.env.FAKE_ACP_IGNORE_SIGTERM === "1") {
  process.on("SIGTERM", () => note("sigterm_ignored", {}));
}
if (process.env.FAKE_ACP_SPAWN_GRANDCHILD === "1") {
  const grandchild = spawn(process.execPath, ["-e", "await Bun.sleep(60_000)"], { stdio: "ignore" });
  note("grandchild", { childPid: grandchild.pid });
}
function send(message: Record<string, unknown>) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n"); }
const reply = (id: unknown, result: unknown) => send({ id, result });
const fail = (id: unknown, code: number, message: string) => send({ id, error: { code, message } });
const update = (sessionId: string, value: Record<string, unknown>) => send({ method: "session/update", params: { sessionId, update: value } });
const chunk = (sessionId: string, text: string) => update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
function sessions(): Record<string, { messages: string[]; model?: string }> {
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
const models = (state: SessionState) => (process.env.FAKE_ACP_NO_MODELS === "1" ? undefined
  : process.env.FAKE_ACP_CONFIG_OPTIONS === "1" ? comboModels(state) : { availableModels: MODELS, currentModelId: state.model });
const modes = { availableModes: [{ id: "default", name: "Default" }, { id: "yolo", name: "YOLO" }],
  currentModeId: args.includes("yolo") ? "yolo" : "default" };

/** Connections "holdsocket" keeps open for the life of the process. */
const heldSockets: unknown[] = [];

async function prompt(id: unknown, params: any) {
  const sessionId = String(params.sessionId);
  if (!sessions()[sessionId]) return fail(id, -32602, `Session not found: ${sessionId}`);
  const text = (params.prompt ?? []).filter((block: any) => block.type === "text").map((block: any) => block.text).join("");
  save(sessionId, text);
  // Goal 15: a continued ticket's prompt starts with the follow-up line or the previous result's preamble.
  const ticket = /^(?:Follow-up ticket [^\n]*\n\n|This ticket continues ticket [^\n]*\n\n(`{3,})\n[\s\S]*?\n\1\n\n)?Ticket (\S+)/.exec(text)?.[2] ?? "chat";
  const oldRelay = cancelledRelays.get(sessionId);
  if (oldRelay) {
    cancelledRelays.delete(sessionId);
    await lateRelay(oldRelay, "follow-up");
  }
  // The adapter's own instructions (which hold words like "fail" and "never") are not part of the ticket's script.
  const scripted = scriptOf(text);
  const has = (word: string) => new RegExp(`\\b${word}\\b`).test(scripted);
  const promptUsage = process.env.FAKE_ACP_NO_TOKEN_USAGE === "1" ? undefined
    : process.env.FAKE_ACP_AGY_TOKENS === "1" ? AGY_PROMPT_RESPONSE.result.usage : usage;
  const done = async (answer: string) => {
    chunk(sessionId, "Working");
    if (!yolo) {
      const permission = await ask("session/request_permission", { sessionId,
        toolCall: { toolCallId: "t1", title: "Read file", kind: "read", status: "pending" },
        options: [{ optionId: "deny", name: "Deny", kind: "reject_once" }, { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "allow-always", name: "Always allow", kind: "allow_always" }] });
      if (permission?.outcome?.outcome !== "selected" || !String(permission.outcome.optionId).startsWith("allow")) {
        chunk(sessionId, "Denied");
        return reply(id, { stopReason: "end_turn", usage: promptUsage });
      }
    }
    update(sessionId, { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read file", kind: "read", status: "completed" });
    chunk(sessionId, answer);
    reply(id, { stopReason: "end_turn", usage: promptUsage, _meta: { quota: { token_count: { input_tokens: 10, output_tokens: 5 } } } });
  };
  if (process.env.FAKE_ACP_UNKNOWN === "1") {
    send({ method: "_fake/telemetry", params: { sessionId, value: 1 } });
    update(sessionId, { sessionUpdate: "brand_new_kind", detail: "ignored" });
  }
  if (has("detach")) {
    // The shell exits once it started the sleep: the sleep (its own session) is an orphan within milliseconds. The
    // pid is printed from inside the new session, and the pipe closes only when that process has become the sleep.
    const shell = spawn("/bin/sh", ["-c", "setsid /bin/sh -c 'echo $$; exec sleep 3171 </dev/null >/dev/null 2>&1' </dev/null 2>/dev/null &"],
      { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    shell.stdout!.on("data", data => { out += data; });
    await new Promise(resolve => shell.once("close", resolve));
    note("detached", { childPid: Number(out.trim()) });
  }
  if (has("askmaster")) return askMaster(id, sessionId, ticket, text, promptUsage);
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
  if (has("hold") || has("quiethold") || has("timeout-report")) {
    if (has("timeout-report")) {
      chunk(sessionId, "Started work on the ticket.");
      update(sessionId, { sessionUpdate: "tool_call", toolCallId: "report", status: "completed" });
      chunk(sessionId, "Waiting on integration. ");
      chunk(sessionId, "Pushed the working branch.");
      chunk(sessionId, "   ");
    }
    if (has("timeout-stub")) {
      update(sessionId, { sessionUpdate: "tool_call", toolCallId: "wait", status: "completed" });
      chunk(sessionId, "Waiting");
      chunk(sessionId, " for integration");
      chunk(sessionId, "...");
    }
    if (has("hold")) chunk(sessionId, "Holding");
    if (has("timeout-reset")) {
      update(sessionId, { sessionUpdate: "tool_call", toolCallId: "t1", status: "completed" });
      chunk(sessionId, "Discarded progress from a retried stream.");
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working" },
        _meta: { reset: true } });
    }
    if (has("timeout-long")) chunk(sessionId, "\0\uD800" + "🚀".repeat(12000));
    if (has("timeout-stall")) {
      // Stay alive through stdin closure so termination can emit an update during worker cleanup.
      const keepAlive = setTimeout(() => process.exit(0), 3000);
      process.once("SIGTERM", () => {
        clearTimeout(keepAlive);
        chunk(sessionId, "Output after cancellation grace expired.");
        note("timeout-cleanup-chunk", { sessionId });
        process.exitCode = 0;
      });
      return;
    }
    await new Promise<void>(resolve => {
      running.set(sessionId, { cancel: resolve });
      note("promptHeld", { sessionId });
    });
    running.delete(sessionId);
    if (has("timeout-end-turn")) {
      note("timeout-end-turn", { sessionId });
      return reply(id, { stopReason: "end_turn", usage: promptUsage });
    }
    if (has("canceltrail")) {
      const relay = relayOf(sessionId);
      if (relay) cancelledRelays.set(sessionId, relay);
      chunk(sessionId, "Late output before cancellation completed");
    }
    return reply(id, { stopReason: "cancelled" });
  }
  if (has("permission")) {
    const answer = await ask("session/request_permission", { sessionId,
      toolCall: { toolCallId: "w1", title: "Write file", kind: "edit", status: "pending" },
      options: [{ optionId: "no", name: "Reject", kind: "reject_once" }, { optionId: "once", name: "Allow", kind: "allow_once" },
        { optionId: "always", name: "Always allow", kind: "allow_always" }] });
    return done(`Permission ${answer?.outcome?.outcome === "selected" ? answer.outcome.optionId : "cancelled"}`);
  }
  const state = stateOf(sessionId);
  if (has("slow")) {
    const gate = process.env.FAKE_ACP_SLOW_GATE;
    if (gate) {
      note("slowPromptWaiting", { sessionId });
      await waitFor(() => existsSync(gate), "the test to release the slow prompt");
    } else {
      await Bun.sleep(Number(process.env.FAKE_ACP_SLOW_MS ?? 800));
    }
  }
  // FAKE_ACP_RAW_ANSWER: JSON string answered verbatim for "quick"/"blocked" (NULs, lone surrogates).
  if (process.env.FAKE_ACP_RAW_ANSWER && (has("quick") || has("blocked"))) return done(JSON.parse(process.env.FAKE_ACP_RAW_ANSWER));
  if (has("quick") || has("slow")) return done(`Done ${ticket} with ${process.env.FAKE_ACP_CONFIG_OPTIONS === "1" ? `${state.configModel}/${state.configEffort}` : state.model}`);
  if (has("blocked")) return done("BLOCKED: missing credentials");
  done(`Echo: ${text}`);
}

/** Like agy with an MCP server from session/new: one ask_master call through the relay "ticket". */
/** A prompt without the adapter's own trailing instructions. */
const scriptOf = (text: string) => text.split("\n\n---\nThis is a ticket from the broker")[0];
async function askMaster(id: unknown, sessionId: string, ticket: string, text: string, promptUsage: unknown) {
  let cancelled!: () => void;
  const cancel = new Promise<"cancelled">(resolve => { cancelled = () => resolve("cancelled"); });
  running.set(sessionId, { cancel: cancelled });
  const server = (mcpServers.get(sessionId) ?? []).find(entry => entry?.name === "ticket");
  const texts: string[] = [];
  const results: unknown[] = [];
  let environ: string[] = [];
  let relay: ReturnType<typeof spawn> | undefined;
  try {
    if (!server) texts.push("no ticket MCP server");
    else {
      const env = { ...process.env, ...Object.fromEntries((server.env ?? []).map((pair: any) => [pair.name, pair.value])) };
      relay = spawn(server.command, server.args ?? [], { env, stdio: ["pipe", "pipe", "ignore"] });
      if (/\bholdsocket\b/.test(scriptOf(text))) {
        const held = createConnection({ path: env.TICKET_ASK_SOCKET!, allowHalfOpen: true }, () => {
          held.write('{"nonce":', error => { if (!error) note("heldSocket", { ticket }); });
        });
        held.on("error", () => {});
        heldSockets.push(held);
      }
      const pending = new Map<number, (value: any) => void>();
      createInterface({ input: relay.stdout! }).on("line", line => {
        try { const message = JSON.parse(line); pending.get(message.id)?.(message); } catch { /* not ours */ }
      });
      let next = 1;
      let last: Promise<any> = Promise.resolve();
      const rpc = (method: string, params: unknown) => Promise.race([cancel, last = new Promise<any>(resolve => {
        const rid = next++;
        pending.set(rid, resolve);
        relay!.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: rid, method, params }) + "\n");
      })]);
      if (await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-agy", version: "0" } }) === "cancelled") {
        return reply(id, { stopReason: "cancelled" });
      }
      relay.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      try { environ = readFileSync(`/proc/${relay.pid}/environ`, "utf8").split("\0").filter(Boolean); } catch { /* gone */ }
      const length = /\blen=(\d+)/.exec(scriptOf(text))?.[1];
      const question = length ? "x".repeat(Number(length)) : /(?:^|\n)Ticket \S+\n\n([^\n]*)/.exec(scriptOf(text))?.[1] ?? text;
      const wait = Number(/\bwait=(\d+)/.exec(scriptOf(text))?.[1] ?? 1);
      update(sessionId, { sessionUpdate: "tool_call", toolCallId: "ask1", title: "mcp_ticket_ask_master", kind: "other", status: "pending" });
      const asked = await rpc("tools/call", { name: "ask_master", arguments: { question, wait_seconds: wait, toolSummary: "Asking master" } });
      if (asked === "cancelled") {
        // What the relay answers after the cancel (within a second), or "cancelled".
        const after = await Promise.race([last, Bun.sleep(1000).then(() => null)]);
        note("relay", { server, environ, results: [after?.result ?? "cancelled"] });
        return reply(id, { stopReason: "cancelled" });
      }
      texts.push(String(asked.result?.content?.[0]?.text ?? JSON.stringify(asked.error ?? null)));
      results.push(asked.result ?? null);
      update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "ask1", status: "completed" });
      const checkAfter = /\bcheckafter=(\d+)/.exec(scriptOf(text))?.[1];
      if (checkAfter) {
        note("asked", { text: texts[0] });
        if (await Promise.race([cancel, Bun.sleep(Number(checkAfter))]) === "cancelled") return reply(id, { stopReason: "cancelled" });
        const checked = await rpc("tools/call", { name: "check_answer",
          arguments: { question_id: /\(question (\d+)\)/.exec(texts[0])?.[1], wait_seconds: 0 } });
        if (checked === "cancelled") return reply(id, { stopReason: "cancelled" });
        texts.push(String(checked.result?.content?.[0]?.text ?? JSON.stringify(checked.error ?? null)));
        note("checked", { text: texts.at(-1) });
      }
    }
    if (!/\bcheckafter=\d+/.test(text)) note("asked", { text: texts[0] });
    note("relay", { server, environ, results });
    if (/\bslow\b/.test(scriptOf(text)) && await Promise.race([cancel, Bun.sleep(Number(process.env.FAKE_ACP_SLOW_MS ?? 800))]) === "cancelled") {
      return reply(id, { stopReason: "cancelled" });
    }
    chunk(sessionId, "Working");
    update(sessionId, { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read file", kind: "read", status: "completed" });
    chunk(sessionId, `Done ${ticket}: ${texts.join("\n")}`);
    reply(id, { stopReason: "end_turn", usage: promptUsage });
  } finally {
    running.delete(sessionId);
    relay?.stdin?.end();
    relay?.kill();
  }
}

createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", async line => {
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
      const state = defaultState();
      sessionStates.set(sessionId, state);
      mcpServers.set(sessionId, Array.isArray(params?.mcpServers) ? params.mcpServers : []);
      save(sessionId);
      return reply(id, { sessionId, modes, models: models(state), configOptions: configOptions(state) });
    }
    case "session/load": {
      if (process.env.FAKE_ACP_EXIT_ON_LOAD === "1") process.exit(1);
      if (process.env.FAKE_ACP_NO_LOAD === "1") return fail(id, -32601, "Method not found: session/load");
      // $FAKE_ACP_LOAD_HANG=1: never answers (a timeout test).
      if (process.env.FAKE_ACP_LOAD_HANG === "1") return;
      const saved = sessions()[params.sessionId];
      if (!saved) return fail(id, -32603, `No previous session found with ID ${params.sessionId}`);
      // Like session/new: the loaded session runs the MCP servers of this request (the log has them as params too).
      mcpServers.set(String(params.sessionId), Array.isArray(params?.mcpServers) ? params.mcpServers : []);
      const state = stateOf(String(params.sessionId));
      if (agyModels && saved.model) state.model = saved.model;
      if (cancelledRelays.has(params.sessionId)) {
        chunk(params.sessionId, "Late output during session load");
        const relay = relayOf(params.sessionId);
        if (relay) await lateRelay(relay, "load");
      }
      // Gemini replays the history as session/update notifications before it answers.
      for (const text of saved.messages) update(params.sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text } });
      chunk(params.sessionId, "(history)");
      return reply(id, { modes, models: models(state), configOptions: configOptions(state) });
    }
    case "session/prompt":
      return void prompt(id, params);
    case "session/cancel":
      running.get(params.sessionId)?.cancel();
      return;
    case "session/set_config_option": {
      if (process.env.FAKE_ACP_CONFIG_OPTIONS !== "1") return fail(id, -32601, "Method not found: session/set_config_option");
      const sid = String(params.sessionId ?? "");
      if (!sessions()[sid]) return fail(id, -32602, `Session not found: ${sid}`);
      const state = stateOf(sid);
      if (params.configId === "model" && CONFIG_MODELS.some(m => m.value === params.value)) {
        state.configModel = params.value;
        const levels = levelsOf(state.configModel);
        if (levels.length && !levels.includes(state.configEffort)) state.configEffort = levels[0];
      } else if (params.configId === "thought_level" && levelsOf(state.configModel).includes(params.value)) {
        state.configEffort = params.value;
      } else {
        return fail(id, -32602, `Invalid value for ${params.configId}`);
      }
      return reply(id, { configOptions: configOptions(state) });
    }
    case "session/set_model": {
      if (process.env.FAKE_ACP_NO_SET_MODEL === "1") return fail(id, -32601, "Method not found: session/set_model");
      const sid = String(params.sessionId ?? "");
      if (!sessions()[sid]) return fail(id, -32602, `Session not found: ${sid}`);
      if (!MODELS.some(m => m.modelId === params.modelId)) return fail(id, -32602, `Unknown model ${params.modelId}`);
      stateOf(sid).model = params.modelId;
      if (agyModels) {
        const all = sessions();
        all[sid].model = params.modelId;
        writeFileSync(store, JSON.stringify(all));
      }
      return reply(id, {});
    }
    default:
      if (id !== undefined) fail(id, -32601, `Method not found: ${message.method}`);
  }
});
process.on("exit", code => note("exit", { code }));
