// A stand-in for `claude -p --input-format stream-json --output-format stream-json`, emitting the
// shapes verified on Claude Code 2.1.336 (see ts/claude-headless.ts and
// ts/testing/fixtures/claude-stream.jsonl). It logs its argv and pid to FAKE_CLAUDE_LOG (one JSON
// line per start and per user message) and acts on words in each user message:
//   "slow"        the turn takes FAKE_CLAUDE_SLOW_MS (default 60 s) before answering;
//   "grandchild"  starts `sleep 300` in the background (same process group) and writes its pid
//                 to FAKE_CLAUDE_GRANDCHILD;
//   "ratelimit"   sends a rejected rate_limit_event and an assistant rate_limit error, then an
//                 error result; "throttle" the same without the rate_limit_event;
//   "fail"        an error result (is_error true, subtype still "success");
//   "cost"        the result carries total_cost_usd 0.25 per turn so far.
// Otherwise it answers "Done: <message>". It exits when stdin closes, after the queued turns.
import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] ?? null : null; };
const session = flag("--session-id") ?? "00000000-0000-4000-8000-000000000000";
const model = ({ opus: "claude-opus-5-5", sonnet: "claude-sonnet-5-5", haiku: "claude-haiku-5-5" } as Record<string, string>)[flag("--model") ?? ""]
  ?? flag("--model") ?? "claude-opus-5-5";
const log = (entry: Record<string, unknown>) => {
  if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ pid: process.pid, ...entry }) + "\n");
};
const out = (line: Record<string, unknown>) => process.stdout.write(JSON.stringify({ ...line, session_id: session,
  uuid: crypto.randomUUID(), written_at: new Date().toISOString() }) + "\n");

log({ event: "start", args, cwd: process.cwd(), env: Object.keys(process.env).filter(name => name.startsWith("TICKET_")) });
out({ type: "system", subtype: "init", cwd: process.cwd(), tools: [], mcp_servers: [], model, permissionMode: "bypassPermissions",
  apiKeySource: "none", claude_code_version: "2.1.336", agents: ["claude", "Explore", "general-purpose", "Plan"] });

let turns = 0;
let queue: Promise<void> = Promise.resolve();
let pending = 0;
const usage = (input: number, output: number) => ({ input_tokens: input, output_tokens: output, cache_creation_input_tokens: 40,
  cache_read_input_tokens: 300, cache_creation: { ephemeral_1h_input_tokens: 10, ephemeral_5m_input_tokens: 30 }, service_tier: "standard" });

async function turn(text: string) {
  turns++;
  log({ event: "message", text });
  if (text.includes("grandchild")) {
    const child = spawn("sleep", ["300"], { stdio: "ignore" });
    if (process.env.FAKE_CLAUDE_GRANDCHILD) writeFileSync(process.env.FAKE_CLAUDE_GRANDCHILD, String(child.pid));
    child.unref();
  }
  if (text.includes("slow")) await new Promise(resolve => setTimeout(resolve, Number(process.env.FAKE_CLAUDE_SLOW_MS ?? 60000)));
  pending--;
  const base = { duration_ms: 5, num_turns: turns, session_id: session, queued_turn_count: Math.max(0, pending), result_index: turns - 1 };
  if (text.includes("ratelimit") || text.includes("throttle")) {
    const resets = Math.floor(Date.now() / 1000) + 3600;
    if (text.includes("ratelimit")) out({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: resets, rateLimitType: "five_hour", utilization: 1,
      unifiedWindows: { five_hour: { utilization: 1, resetsAt: resets, status: "rejected" },
        seven_day: { utilization: 0.4, resetsAt: resets + 86400, status: "allowed" } } } });
    out({ type: "assistant", message: { id: crypto.randomUUID(), model: "<synthetic>", role: "assistant", stop_reason: "stop_sequence",
      type: "message", usage: usage(0, 0), content: [{ type: "text", text: "You've hit your limit · resets 3pm" }] },
      parent_tool_use_id: null, timestamp: new Date().toISOString(), error: "rate_limit", is_api_error_message: true, api_error: "rate_limit" });
    out({ type: "result", subtype: "success", is_error: true, result: "You've hit your limit · resets 3pm", api_error: "rate_limit",
      total_cost_usd: 0, usage: usage(0, 0), modelUsage: {}, terminal_reason: "api_error", ...base });
    return;
  }
  out({ type: "rate_limit_event", rate_limit_info: { status: "allowed", resetsAt: Math.floor(Date.now() / 1000) + 3600,
    rateLimitType: "five_hour", utilization: 0.12, unifiedWindows: { five_hour: { utilization: 0.12, resetsAt: Math.floor(Date.now() / 1000) + 3600 },
      seven_day: { utilization: 0.34, resetsAt: Math.floor(Date.now() / 1000) + 86400 } } } });
  const id = `msg_fake_${turns}_${process.pid}`;
  // A streamed message comes in parts; only the finished one (stop_reason set) counts.
  out({ type: "assistant", message: { id, model, role: "assistant", stop_reason: null, type: "message", usage: usage(100, 1),
    content: [{ type: "thinking", thinking: "" }] }, parent_tool_use_id: null, timestamp: new Date().toISOString() });
  const answer = text.includes("fail") ? "Something went wrong" : `Done: ${text}`;
  out({ type: "assistant", message: { id, model, role: "assistant", stop_reason: "end_turn", type: "message", usage: usage(100, 20 * turns),
    content: [{ type: "text", text: answer }] }, parent_tool_use_id: null, timestamp: new Date().toISOString() });
  out({ type: "result", subtype: "success", is_error: text.includes("fail"), result: answer, api_error: null,
    total_cost_usd: text.includes("cost") ? 0.25 * turns : 0, usage: usage(100, 20), modelUsage: {}, stop_reason: "end_turn",
    terminal_reason: "completed", ...base });
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", raw => {
  let line: any;
  try { line = JSON.parse(raw); } catch { return; }
  if (line?.type !== "user" || typeof line.message?.content !== "string") return;
  pending++;
  queue = queue.then(() => turn(line.message.content));
});
lines.on("close", () => { void queue.then(() => process.exit(0)); });
process.on("SIGINT", () => { log({ event: "sigint" }); process.exit(130); });
process.on("SIGTERM", () => { log({ event: "sigterm" }); process.exit(143); });
