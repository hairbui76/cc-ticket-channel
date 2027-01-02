// A stand-in for `claude -p --input-format stream-json --output-format stream-json`, emitting the
// shapes verified on Claude Code 2.1.336 (see ts/claude-headless.ts and
// ts/testing/fixtures/claude-stream.jsonl). It logs its argv and pid to FAKE_CLAUDE_LOG (one JSON
// line per start and per user message) and acts on words in each user message:
//   "crash"       writes a line to stderr and exits 3 in the middle of the turn;
//   "slow"        the turn takes FAKE_CLAUDE_SLOW_MS (default 60 s) before answering;
//   "grandchild"  starts `sleep 300` in the background (same process group) and writes its pid
//                 to FAKE_CLAUDE_GRANDCHILD;
//   "ratelimit"   sends a rejected rate_limit_event and an assistant rate_limit error, then an
//                 error result; "throttle" the same without the rate_limit_event;
//   "fail"        an error result (is_error true, subtype still "success");
//   "cost"        the result carries total_cost_usd 0.25 per turn so far;
//   "subagent"    a subagent (Sonnet) also runs: one forwarded subagent message with
//                 parent_tool_use_id, and its tokens in modelUsage;
//   "askmaster"   (Goal 12) starts the --mcp-config server "ticket" (the ask-relay) like Claude Code does
//                 (its env over the session's), calls ask_master with the message as the question,
//                 wait_seconds from "wait=N" (default 1) and an extra toolSummary argument (agy adds one), and
//                 with "check" then check_answer for the returned question_id ("checkwait=N", default 20).
//                 It logs a "relay" entry (the config, the relay's /proc environ, the tool results) and puts
//                 the tool texts into its answer. The ask comes before "slow".
//   "cistatus"    (Goal 21 #20) like "askmaster", but lists the relay's tools and calls ci_status {branch: "wip/x", sha: "a" x 40};
//                 the answer holds the tool names and the tool's text.
//   "searchtickets" (td-4b) like "cistatus", but calls search_tickets {query: "needle", limit: 3}.
//   "progress"    (Goal 19) a finished assistant text "Progress report: <message>" before the turn goes on;
//   "stubafter"   (Goal 19) after that report, a stub assistant text "Waiting on tests." ("slow" then waits).
//   "background"  (Goal 20 14b) the sequence the operator saw on Claude Code 2.1.334: a Bash run_in_background tool_use,
//                 background_tasks_changed [task], task_started, the tool_result, "Started the background job.",
//                 post_turn_summary review_ready and a result; FAKE_CLAUDE_BACKGROUND_MS (default 300) later task_updated,
//                 task_notification, background_tasks_changed [], then a turn by itself (init, the full report, post_turn_summary
//                 completed, a result). Only if stdin is still open then; else the process has exited.
//   "stubonce"    (Goal 20 14b) the result is "Still waiting for the tests."; the next turn answers "Full report: tests pass.".
//   "diemidturn"  (Goal 21 #22, with "background") the notification turn starts (init, a Bash tool_use) and the process
//                 SIGKILLs itself before that turn's result.
//   "subinit"     (Goal 22 #34, with "background") after the task notification only a subagent's init and message
//                 (parent_tool_use_id set) come; no main turn follows.
//   "subresult"   (Goal 21 #22) a subagent's result line (parent_tool_use_id set, "Subagent report.") before the turn's result.
// FAKE_CLAUDE_STALE_RESULT=1 (Goal 21 #22): a resumed session sends, right after init, an empty success result with no assistant output (a stale tail).
// FAKE_CLAUDE_WARNING_FAIL=1: the turn of a "MASTER: time is almost up" message answers an error result.
// FAKE_CLAUDE_SIGINT_RESULT=error|success: SIGINT or SIGTERM first writes one more result (as a session flushing at cancel), then exits.
// FAKE_CLAUDE_LOG_RECEIVED=1 also logs every user message when it arrives ("received"), before its turn runs.
// FAKE_CLAUDE_EXIT_DELAY_MS keeps the process alive that long after stdin closes and the queued turns ended.
// FAKE_CLAUDE_REMINDER_RESULT emits a second result, like a reminder already queued inside Claude.
// Every result carries modelUsage: the cumulative per-model totals of the session.
// Sessions (Goal 15): every --session-id it starts is remembered in $FAKE_CLAUDE_LOG.sessions, so --resume <id> works
// across runs; --resume of an unknown ID writes "No conversation found with session ID: <id>" to stderr and exits 1
// before any output, as Claude Code does. $FAKE_CLAUDE_RESUME is "error" (a known session answers an error result
// before its first assistant turn, as for a context that is full), "apierror" (an assistant API error message
// first), "otherid" (the init line names another session) or "silent" (no output at all; SIGINT and SIGTERM are
// logged and ignored, so only the stop's SIGKILL ends it).
// Otherwise it answers "Done: <message>". It exits when stdin closes, after the queued turns.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] ?? null : null; };
const resume = flag("--resume");
const resumeMode = resume !== null ? process.env.FAKE_CLAUDE_RESUME ?? "" : "";
const session = resumeMode === "otherid" ? "0therid0-0000-4000-8000-000000000000"
  : resume ?? flag("--session-id") ?? "00000000-0000-4000-8000-000000000000";
const sessions = process.env.FAKE_CLAUDE_LOG ? process.env.FAKE_CLAUDE_LOG + ".sessions" : undefined;
const model = ({ opus: "claude-opus-5-5", sonnet: "claude-sonnet-5-5", haiku: "claude-haiku-5-5" } as Record<string, string>)[flag("--model") ?? ""]
  ?? flag("--model") ?? "claude-opus-5-5";
const log = (entry: Record<string, unknown>) => {
  if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ pid: process.pid, ...entry }) + "\n");
};
const out = (line: Record<string, unknown>) => process.stdout.write(JSON.stringify({ ...line, session_id: session,
  uuid: crypto.randomUUID(), written_at: new Date().toISOString() }) + "\n");

log({ event: "start", args, cwd: process.cwd(), env: Object.keys(process.env).filter(name => name.startsWith("TICKET_")),
  appendSystemPrompt: flag("--append-system-prompt"), configDir: process.env.CLAUDE_CONFIG_DIR ?? null, oauth: Boolean(process.env.CLAUDE_CODE_OAUTH_TOKEN) });
// A session is found by the config directory and the working directory, as Claude Code's project directory.
const sessionKey = (id: string) => JSON.stringify([process.env.CLAUDE_CONFIG_DIR ?? null, process.cwd(), id]);
if (resume !== null) {
  const known = sessions !== undefined && existsSync(sessions) && readFileSync(sessions, "utf8").split("\n").includes(sessionKey(resume));
  if (!known) {
    log({ event: "resume-unknown", session: resume });
    process.stderr.write(`No conversation found with session ID: ${resume}\n`);
    process.exit(1);
  }
  if (resumeMode === "silent") {
    log({ event: "resume-silent", session: resume });
    process.on("SIGINT", () => { log({ event: "sigint" }); });
    process.on("SIGTERM", () => { log({ event: "sigterm" }); });
    setInterval(() => {}, 1000);
    await new Promise(() => {});
  }
} else if (sessions !== undefined) appendFileSync(sessions, sessionKey(session) + "\n");
if (resumeMode !== "noinit") out({ type: "system", subtype: "init", cwd: process.cwd(), tools: [], mcp_servers: [], model, permissionMode: "bypassPermissions",
  apiKeySource: "none", claude_code_version: "2.1.336", agents: ["claude", "Explore", "general-purpose", "Plan"] });
if (process.env.FAKE_CLAUDE_STALE_RESULT === "1" && resume !== null) out({ type: "result", subtype: "success", is_error: false, result: "", api_error: null,
  total_cost_usd: 0, duration_ms: 0, num_turns: 0, queued_turn_count: 0 });

let turns = 0;
let stubbed = false;
let closed = false;
/** modelUsage: cumulative per model, like Claude Code's result.modelUsage. */
const modelUsage: Record<string, { inputTokens: number; outputTokens: number; cacheReadInputTokens: number;
  cacheCreationInputTokens: number; cacheCreationEphemeral1hInputTokens: number; costUSD: number; canonicalModel: string }> = {};
function used(name: string, input: number, output: number, read: number, created: number, hour: number) {
  const entry = modelUsage[name] ??= { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0,
    cacheCreationEphemeral1hInputTokens: 0, costUSD: 0, canonicalModel: name };
  entry.inputTokens += input; entry.outputTokens += output; entry.cacheReadInputTokens += read;
  entry.cacheCreationInputTokens += created; entry.cacheCreationEphemeral1hInputTokens += hour;
}
let queue: Promise<void> = Promise.resolve();
let pending = 0;
const usage = (input: number, output: number) => ({ input_tokens: input, output_tokens: output, cache_creation_input_tokens: 40,
  cache_read_input_tokens: 300, cache_creation: { ephemeral_1h_input_tokens: 10, ephemeral_5m_input_tokens: 30 }, service_tier: "standard" });

/** Run the ask-relay from --mcp-config and call its tools; returns the tool texts. */
async function askThroughRelay(text: string): Promise<string[]> {
  const config = JSON.parse(flag("--mcp-config") ?? "{}");
  const server = config?.mcpServers?.ticket;
  if (!server) return ["no ticket MCP server"];
  const relay = spawn(server.command, server.args ?? [], { env: { ...process.env, ...server.env }, stdio: ["pipe", "pipe", "ignore"] });
  const pending = new Map<number, (value: any) => void>();
  createInterface({ input: relay.stdout! }).on("line", line => {
    try { const message = JSON.parse(line); pending.get(message.id)?.(message); } catch { /* not ours */ }
  });
  let next = 1;
  const rpc = (method: string, params: unknown) => new Promise<any>(resolve => {
    const id = next++;
    pending.set(id, resolve);
    relay.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-claude", version: "0" } });
  relay.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  if (text.includes("cistatus") || text.includes("searchtickets")) {
    const listed = await rpc("tools/list", {});
    const called = text.includes("cistatus")
      ? await rpc("tools/call", { name: "ci_status", arguments: { branch: "wip/x", sha: "a".repeat(40), toolSummary: "CI" } })
      : await rpc("tools/call", { name: "search_tickets", arguments: { query: "needle", limit: 3, toolSummary: "Search" } });
    relay.stdin!.end();
    return [`tools: ${(listed.result?.tools ?? []).map((tool: { name: string }) => tool.name).join(",")}`,
      `${called.result?.isError ? "error: " : ""}${String(called.result?.content?.[0]?.text ?? JSON.stringify(called.error ?? null))}`];
  }
  let environ: string[] = [];
  try { environ = readFileSync(`/proc/${relay.pid}/environ`, "utf8").split("\0").filter(Boolean); } catch { /* gone */ }
  const wait = Number(/\bwait=(\d+)/.exec(text)?.[1] ?? 1);
  const asked = await rpc("tools/call", { name: "ask_master", arguments: { question: text, wait_seconds: wait, toolSummary: "Asking master" } });
  const texts = [String(asked.result?.content?.[0]?.text ?? JSON.stringify(asked.error ?? null))];
  const results = [asked.result ?? null];
  log({ event: "asked", text: texts[0] });
  // The question id as a real agent finds it: in the result's text, "(question N)".
  const questionId = /\(question (\d+)\)/.exec(texts[0])?.[1];
  if (text.includes("check") && questionId !== undefined) {
    const checkWait = Number(/\bcheckwait=(\d+)/.exec(text)?.[1] ?? 20);
    const checked = await rpc("tools/call", { name: "check_answer",
      arguments: { question_id: questionId, wait_seconds: checkWait } });
    texts.push(String(checked.result?.content?.[0]?.text ?? JSON.stringify(checked.error ?? null)));
    results.push(checked.result ?? null);
  }
  relay.stdin!.end();
  log({ event: "relay", server, environ, results });
  return texts;
}

async function turn(text: string) {
  turns++;
  log({ event: "message", text, session, resumed: resume !== null });
  if (turns === 1 && resumeMode === "apierror") {
    pending--;
    out({ type: "assistant", message: { id: crypto.randomUUID(), model: "<synthetic>", role: "assistant", stop_reason: "stop_sequence",
      type: "message", usage: usage(0, 0), content: [{ type: "text", text: "Prompt is too long" }] },
      parent_tool_use_id: null, timestamp: new Date().toISOString(), error: "invalid_request", is_api_error_message: true });
    out({ type: "result", subtype: "success", is_error: true, result: "Prompt is too long", api_error: null, total_cost_usd: 0,
      usage: usage(0, 0), modelUsage, terminal_reason: "api_error", duration_ms: 5, num_turns: 1, queued_turn_count: Math.max(0, pending) });
    return;
  }
  if (turns === 1 && resumeMode === "error") {
    pending--;
    out({ type: "result", subtype: "success", is_error: true, result: "Prompt is too long", api_error: null, total_cost_usd: 0,
      usage: usage(0, 0), modelUsage, terminal_reason: "api_error", duration_ms: 5, num_turns: 1, queued_turn_count: Math.max(0, pending) });
    return;
  }
  const say = (said: string) => out({ type: "assistant", message: { id: crypto.randomUUID(), model, role: "assistant",
    stop_reason: "end_turn", type: "message", usage: usage(10, 1), content: [{ type: "text", text: said }] },
    parent_tool_use_id: null, timestamp: new Date().toISOString() });
  if (text.includes("progress")) say(`Progress report: ${text}`);
  if (text.includes("crash")) {
    process.stderr.write("fatal: the session broke\n");
    process.exit(3);
  }
  if (text.includes("stubafter")) say("Waiting on tests.");
  const told = text.includes("askmaster") || text.includes("cistatus") || text.includes("searchtickets") ? await askThroughRelay(text) : [];
  if (text.includes("grandchild")) {
    const child = spawn("sleep", ["300"], { stdio: "ignore" });
    if (process.env.FAKE_CLAUDE_GRANDCHILD) writeFileSync(process.env.FAKE_CLAUDE_GRANDCHILD, String(child.pid));
    child.unref();
  }
  if (text.includes("slow") || (resumeMode === "noinit" && text.includes("askmaster"))) await new Promise(resolve => setTimeout(resolve, Number(process.env.FAKE_CLAUDE_SLOW_MS ?? 60000)));
  pending--;
  if (process.env.FAKE_CLAUDE_WARNING_FAIL === "1" && text.startsWith("MASTER: time is almost up")) {
    pending--;
    out({ type: "result", subtype: "success", is_error: true, result: "You've hit your limit · resets 3pm", api_error: "rate_limit",
      total_cost_usd: 0, usage: usage(0, 0), modelUsage, terminal_reason: "api_error", duration_ms: 5, num_turns: turns,
      queued_turn_count: Math.max(0, pending) });
    return;
  }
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
      total_cost_usd: 0, usage: usage(0, 0), modelUsage, terminal_reason: "api_error", ...base });
    return;
  }
  out({ type: "rate_limit_event", rate_limit_info: { status: "allowed", resetsAt: Math.floor(Date.now() / 1000) + 3600,
    rateLimitType: "five_hour", utilization: 0.12, unifiedWindows: { five_hour: { utilization: 0.12, resetsAt: Math.floor(Date.now() / 1000) + 3600 },
      seven_day: { utilization: 0.34, resetsAt: Math.floor(Date.now() / 1000) + 86400 } } } });
  const id = `msg_fake_${turns}_${process.pid}`;
  // A streamed message comes in parts; only the finished one (stop_reason set) counts.
  out({ type: "assistant", message: { id, model, role: "assistant", stop_reason: null, type: "message", usage: usage(100, 1),
    content: [{ type: "thinking", thinking: "" }] }, parent_tool_use_id: null, timestamp: new Date().toISOString() });
  if (text.includes("subagent")) {
    out({ type: "assistant", message: { id: `msg_sub_${turns}_${process.pid}`, model: "claude-sonnet-5-5", role: "assistant",
      stop_reason: "end_turn", type: "message", usage: { input_tokens: 500, output_tokens: 50, cache_read_input_tokens: 1000,
        cache_creation_input_tokens: 0 }, content: [{ type: "text", text: "Read 12 files." }] },
      parent_tool_use_id: "toolu_fake_1", timestamp: new Date().toISOString() });
    used("claude-sonnet-5-5", 500, 50, 1000, 0, 0);
  }
  used(model, 100, 20 * turns, 300, 40, 10);
  const background = text.includes("background") && !text.startsWith("Wait for your background");
  const wasStubbed = stubbed;
  stubbed = text.includes("stubonce");
  if (background) {
    const tool = `toolu_bg_${turns}`, task = `bg${turns}`;
    out({ type: "assistant", message: { id: `${id}_tool`, model, role: "assistant", stop_reason: "tool_use", type: "message", usage: usage(10, 1),
      content: [{ type: "tool_use", id: tool, name: "Bash", input: { command: "sleep 8", run_in_background: true } }] },
      parent_tool_use_id: null, timestamp: new Date().toISOString() });
    out({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: task, run_id: "run1", task_type: "local_bash", description: "sleep 8" }] });
    out({ type: "system", subtype: "task_started", task_id: task, tool_use_id: tool, is_backgrounded: true });
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: tool,
      content: `Command running in background with ID: ${task}. Output is being written to: /tmp/${task}.output` }] }, parent_tool_use_id: null });
  }
  const answer = text.includes("fail") ? "Something went wrong" : background ? "Started the background job."
    : stubbed ? "Still waiting for the tests." : wasStubbed ? "Full report: tests pass." : [`Done: ${text}`, ...told].join("\n");
  out({ type: "assistant", message: { id, model, role: "assistant", stop_reason: "end_turn", type: "message", usage: usage(100, 20 * turns),
    content: [{ type: "text", text: answer }] }, parent_tool_use_id: null, timestamp: new Date().toISOString() });
  // post_turn_summary comes BEFORE the turn's result, as observed ("summarycompleted": a turn that calls itself done).
  if (background || text.includes("summarycompleted")) out({ type: "system", subtype: "post_turn_summary",
    status_category: text.includes("summarycompleted") ? "completed" : "review_ready" });
  if (text.includes("subresult")) out({ type: "result", subtype: "success", is_error: false, result: "Subagent report.",
    parent_tool_use_id: "toolu_sub_1", api_error: null, duration_ms: 5, num_turns: 1, queued_turn_count: 0 });
  const reminderMode = process.env.FAKE_CLAUDE_REMINDER_RESULT;
  const reminder = reminderMode === "1" || reminderMode === "error";
  out({ type: "result", subtype: "success", is_error: text.includes("fail"), result: answer, api_error: null,
    total_cost_usd: text.includes("cost") ? 0.25 * turns : 0, usage: usage(100, 20), modelUsage, stop_reason: "end_turn",
    terminal_reason: "completed", ...base, queued_turn_count: base.queued_turn_count + Number(reminder) });
  if (background) {
    queue = queue.then(() => new Promise<void>(resolve => setTimeout(resolve, Number(process.env.FAKE_CLAUDE_BACKGROUND_MS ?? 300)))).then(() => {
      if (closed) return;
      const task = `bg${turns}`;
      out({ type: "system", subtype: "task_updated", task_id: task, patch: { status: "completed" } });
      out({ type: "system", subtype: "task_notification", task_id: task, tool_use_id: `toolu_bg_${turns}`, status: "completed",
        output_file: `/tmp/${task}.output` });
      out({ type: "system", subtype: "background_tasks_changed", tasks: [] });
      if (text.includes("subinit")) {
        out({ type: "system", subtype: "init", parent_tool_use_id: "toolu_sub_1", cwd: process.cwd(), tools: [], mcp_servers: [], model,
          permissionMode: "bypassPermissions", apiKeySource: "none", claude_code_version: "2.1.336", agents: [] });
        out({ type: "assistant", message: { id: `msg_sub_${turns}_${process.pid}`, model, role: "assistant", stop_reason: "end_turn",
          type: "message", usage: usage(10, 1), content: [{ type: "text", text: "Subagent note." }] },
          parent_tool_use_id: "toolu_sub_1", timestamp: new Date().toISOString() });
        log({ event: "subinit", session });
        return;
      }
      out({ type: "system", subtype: "init", cwd: process.cwd(), tools: [], mcp_servers: [], model, permissionMode: "bypassPermissions",
        apiKeySource: "none", claude_code_version: "2.1.336", agents: [] });
      turns++;
      if (text.includes("diemidturn")) {
        log({ event: "notification-turn", session });
        // SIGKILL only once this last line is written.
        process.stdout.write(JSON.stringify({ type: "assistant", message: { id: `msg_fake_${turns}_${process.pid}`, model, role: "assistant",
          stop_reason: "tool_use", type: "message", usage: usage(10, 1), content: [{ type: "tool_use", id: "toolu_die", name: "Bash",
            input: { command: "true" } }] }, parent_tool_use_id: null, session_id: session }) + "\n", () => process.kill(process.pid, "SIGKILL"));
        return new Promise<void>(() => {});
      }
      const full = "Full report: the background job finished; all checks pass.";
      log({ event: "notification-turn", session });
      out({ type: "assistant", message: { id: `msg_fake_${turns}_${process.pid}`, model, role: "assistant", stop_reason: "end_turn", type: "message",
        usage: usage(100, 5), content: [{ type: "text", text: full }] }, parent_tool_use_id: null, timestamp: new Date().toISOString() });
      out({ type: "system", subtype: "post_turn_summary", status_category: "completed" });
      out({ type: "result", subtype: "success", is_error: false, result: full, api_error: null, total_cost_usd: 0, usage: usage(100, 5), modelUsage,
        stop_reason: "end_turn", terminal_reason: "completed", duration_ms: 5, num_turns: 1, session_id: session,
        queued_turn_count: Math.max(0, pending), result_index: turns - 1 });
    });
  }
  if (reminder) {
    const isError = reminderMode === "error";
    out({ type: "result", subtype: "success", is_error: isError,
      result: isError ? "Reminder turn failed" : "See my previous result for the full report.",
      modelUsage, ...base, result_index: base.result_index + 1 });
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", raw => {
  let line: any;
  try { line = JSON.parse(raw); } catch { return; }
  if (line?.type !== "user" || typeof line.message?.content !== "string") return;
  pending++;
  if (process.env.FAKE_CLAUDE_LOG_RECEIVED === "1") log({ event: "received", session, text: line.message.content });
  queue = queue.then(() => turn(line.message.content));
});
lines.on("close", () => { closed = true; void queue.then(async () => {
  await new Promise(resolve => setTimeout(resolve, Number(process.env.FAKE_CLAUDE_EXIT_DELAY_MS ?? 0)));
  process.exit(0);
}); });
process.on("SIGINT", () => {
  log({ event: "sigint" });
  const late = process.env.FAKE_CLAUDE_SIGINT_RESULT;
  if (late) out({ type: "result", subtype: "success", is_error: late === "error", result: late === "error" ? "Late cancel error" : "Late cancel report",
    modelUsage, duration_ms: 5, num_turns: turns, queued_turn_count: 0 });
  if (resumeMode !== "noinit") process.exit(130);
});
process.on("SIGTERM", () => {
  log({ event: "sigterm" });
  const late = process.env.FAKE_CLAUDE_SIGINT_RESULT;
  if (late) out({ type: "result", subtype: "success", is_error: late === "error", result: late === "error" ? "Late cancel error" : "Late cancel report",
    modelUsage, duration_ms: 5, num_turns: turns, queued_turn_count: 0 });
  if (resumeMode !== "noinit") process.exit(143);
});
