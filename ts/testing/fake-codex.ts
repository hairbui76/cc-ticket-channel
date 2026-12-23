// A fake `codex app-server --listen stdio://` for worker tests. It logs every request to
// $FAKE_CODEX_LOG and acts on the ticket body:
//   quick  - answers at once
//   timeout-report - emits progress text followed by a waiting stub and blank text
//   rejectsteer - rejects turn/steer; die-on-interrupt exits when interrupted
//   slow-interrupt - delays completion on interrupt so an operator stop can race it
//   hold   - keeps the turn running until turn/steer with "finish" or turn/interrupt
//   big    - answers and reports 90% of the context window used
//   die    - exits while the turn runs
//   slowstart   - answers turn/start after $FAKE_CODEX_START_DELAY ms (default 800)
//   loststart   - starts the turn without answering turn/start
//   earlytool   - sends the tool call before answering turn/start
//   failstart   - turn/start returns a JSON-RPC error
//   racecomplete - turn/interrupt completes the turn normally first, then fails as "no active turn"
//   raceblocked  - same race with a BLOCKED: answer; raceempty completes without an answer
//   racecomplete-exit - completes normally, then exits before answering turn/interrupt
//   race-steer-error - completes the turn before rejecting the warning steer
//   hangsteer   - turn/steer is never answered
//   ratelimit   - sends a sparse account/rateLimits/updated (primary 77%, nothing else) and answers
//   nocredits   - the turn fails: "Your workspace is out of credits. Add credits to continue."
//   quotafail   - sends account/rateLimits/updated with primary at 100%, then fails (usageLimitExceeded)
//   headroomfail - sends account/rateLimits/updated with primary at 60%, then fails with an ordinary error
//   plainfail   - the turn fails with an ordinary error (internalServerError)
//   secretfail  - fails with a credits message that holds a token, a Bearer header and $FAKE_CODEX_SECRET
//   ask[:N]     - sends the server request item/tool/call for ask_master (question "Which database?",
//                 wait_seconds N when given, plus an unknown argument); with "check" it then calls
//                 check_answer for the question ID in the answer text. Each client response is logged as
//                 "client/response". The turn then completes with "Tool said: <text>", or with "hold"
//                 keeps running (turn/steer with "finish" ends it)
//   toolcall:NAME - sends item/tool/call for NAME with optional JSON arguments in $FAKE_CODEX_TOOL_ARGS
//   namespace[:null] - with ask or toolcall: the item/tool/call params also carry namespace "ticket" (or null),
//                 as codex-cli 0.173.0's DynamicToolCallParams may
//   approval    - sends the server request item/commandExecution/requestApproval and answers with its response
//   detach      - (with hold or quick) starts `setsid sh -c 'echo $$ >> $FAKE_CODEX_LOG.detached; exec sleep 120'`
//                 through a shell that exits at once, so the sleep is orphaned before any sweep sees it
//   mcpask      - runs the thread's config.mcp_servers.ticket (the ask-relay MCP server) as Codex would, calls
//                 its ask_master ("Which database?", wait_seconds 30) and completes with "Relay said: <text>"
//                 (the relay's response is logged as "relay/response")
// Dynamic tools (experimental API): $FAKE_CODEX_REFUSE is "experimental" (initialize with
// capabilities.experimentalApi fails) or "dynamicTools" (thread/start with dynamicTools fails).
// Account methods: $FAKE_CODEX_ACCOUNT is "chatgpt" (default, plan "pro"), "apikey" or "fail" (every
// account/* request fails). account/rateLimits/read reports primary 300 min and secondary 10080 min
// windows; primary starts at 10% and grows by $FAKE_CODEX_RATE_STEP (default 0) on every read.
// Compaction turns complete after $FAKE_CODEX_COMPACT_DELAY ms (default 0); "compaction/completed"
// is logged just before their turn/completed.
// Threads it starts are remembered in $FAKE_CODEX_LOG.threads, so thread/resume works across runs.
// $FAKE_CODEX_RESUME_TURN controls how a retained turn appears in the resume snapshot:
// tracked (omitted), steer (an old ID in history), status-only (active, no ID), unconfirmed (interrupt has no completion),
// or late (an unanswered start becomes active after the next turn/start arrives).
// $FAKE_CODEX_REPLAY_MCP makes a retained turn call the relay during resume and interrupt.
// $FAKE_CODEX_REPLAY_TOOL replays the old turn's ask at resume and again when the follow-up starts.
// Every log entry has the process's own pid (inside the worker's bwrap pid namespace, a namespace pid: the same
// for every contained run) and run, "<pid>-<6 hex>", unique per process, which its thread and turn IDs carry.
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { CODEX_TOKEN_NOTIFICATION } from "./fake-token-frames";

const log = process.env.FAKE_CODEX_LOG!;
const threads = log + ".threads";
if (Bun.argv.slice(2).join(" ") !== "app-server --listen stdio://") process.exit(64);
if (Object.keys(process.env).some(name => name.startsWith("TICKET_"))) process.exit(65);

const pid = process.pid;
const run = `${pid}-${randomBytes(3).toString("hex")}`;
let turns = 0;
let threadStarts = 0;
let thread = "";
const subscribed = new Set<string>();
let resumed = "";
const resumeError = process.env.FAKE_CODEX_RESUME_ERROR;
const resumeTurn = process.env.FAKE_CODEX_RESUME_TURN;
const replayMcp = process.env.FAKE_CODEX_REPLAY_MCP === "1";
const replayTool = process.env.FAKE_CODEX_REPLAY_TOOL === "1";
type FakeTurn = { id: string; threadId: string; ticket: string; body: string };
let running: FakeTurn | undefined;
let lastTurn: FakeTurn | undefined;
let lateTurn: FakeTurn | undefined;
let replay: Pick<FakeTurn, "id" | "threadId"> | undefined;
let mcpServer: { command: string; args: string[]; env: Record<string, string> } | undefined;
const threadMcpServers = new Map<string, typeof mcpServer>();
let oldMcpServer: typeof mcpServer;
const refuse = process.env.FAKE_CODEX_REFUSE ?? "";
let serverRequests = 0;
const responseWaiters = new Map<string, (message: Record<string, any>) => void>();
/** Sends a server request and resolves with the client's response (logged as "client/response"). */
function serverRequest(method: string, params: Record<string, unknown>): Promise<Record<string, any>> {
  const id = `srv-${++serverRequests}`;
  send({ id, method, params });
  return new Promise(resolve => responseWaiters.set(id, resolve));
}
function replayAsk(turn: Pick<FakeTurn, "id" | "threadId">) {
  void serverRequest("item/tool/call", { threadId: turn.threadId, turnId: turn.id, tool: "ask_master", callId: "replayed-call",
    arguments: { question: "Old question", wait_seconds: 30 } });
}
const startDelay = Number(process.env.FAKE_CODEX_START_DELAY ?? 800);
const compactDelay = Number(process.env.FAKE_CODEX_COMPACT_DELAY ?? 0);
const accountMode = process.env.FAKE_CODEX_ACCOUNT ?? "chatgpt";
const rateStep = Number(process.env.FAKE_CODEX_RATE_STEP ?? 0);
const modelDelay = Number(process.env.FAKE_CODEX_MODEL_DELAY ?? 0);
let failModelList = process.env.FAKE_CODEX_FAIL_MODEL_LIST === "once";
const baseSlug = process.env.FAKE_CODEX_BASE_MODEL ?? "base-model";
const configuredModel = process.env.FAKE_CODEX_USE_CATALOG_DEFAULT ? null : baseSlug;
const configuredEffort = configuredModel ? "low" : null;
const baseModel = { id: "base", model: baseSlug, displayName: "Base", description: "", hidden: false, isDefault: true,
  supportedReasoningEfforts: ["low", "medium", "high"].map(reasoningEffort => ({ reasoningEffort, description: "" })),
  defaultReasoningEffort: "medium" };
const alternateModel = { id: "alternate", model: "alternate-model", displayName: "Alternate", description: "", hidden: false,
  isDefault: false, supportedReasoningEfforts: ["medium", "high"].map(reasoningEffort => ({ reasoningEffort, description: "" })),
  defaultReasoningEffort: "medium" };
let models = [baseModel, alternateModel, { id: "plain", model: "plain-model", displayName: "Plain", description: "", hidden: false,
  isDefault: false, supportedReasoningEfforts: [], defaultReasoningEffort: "none" }];
const subagentFixtures = process.env.FAKE_CODEX_SUBAGENTS?.split(",") ?? [];
function familyModel(id: string) {
  return { ...alternateModel, id, model: id, displayName: id,
    supportedReasoningEfforts: ["medium", "high", "xhigh"].map(reasoningEffort => ({ reasoningEffort, description: "" })) };
}
models.push(...subagentFixtures.map(familyModel));
let rateReads = 0;
const RESETS = 1_800_000_000;
const tokenSamples = process.env.FAKE_CODEX_TOKEN_SAMPLES === "1";
const special = CODEX_TOKEN_NOTIFICATION.params.tokenUsage;
const tokenFields = Object.keys(special.total) as (keyof typeof special.total)[];
let cumulative = { ...special.total };
for (const field of tokenFields) cumulative[field] = 0;

function tokenUpdate(turnId: string, last: typeof special.total, add = true) {
  if (add) for (const field of tokenFields) cumulative[field] += last[field];
  send({ ...CODEX_TOKEN_NOTIFICATION, params: { threadId: thread, turnId,
    tokenUsage: { ...special, total: cumulative, last } } });
}

function note(method: string, params: Record<string, unknown> = {}) {
  appendFileSync(log, JSON.stringify({ pid, run, method, params }) + "\n");
}

function send(message: Record<string, unknown>) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function complete(status: string, answer?: string) {
  if (!running) return;
  const { id, threadId, body } = running;
  if (tokenSamples) {
    const first = { ...special.total };
    for (const field of tokenFields) first[field] -= special.last[field];
    tokenUpdate(id, first);
    tokenUpdate(id, special.last);
  }
  if (answer) {
    send({ method: "item/completed", params: { threadId: thread, turnId: id,
      item: { type: "agentMessage", phase: "commentary", text: "Working" } } });
    send({ method: "item/completed", params: { threadId: thread, turnId: id,
      item: { type: "agentMessage", phase: "final_answer", text: answer } } });
  }
  running = undefined;
  if (body.includes("loststart")) note("turn/completed", { threadId, turnId: id });
  send({ method: "turn/completed", params: { threadId, turn: { id, status, items: [], error: null } } });
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const message = JSON.parse(line);
  const { id, method, params } = message;
  if (method === undefined && id !== undefined) {
    note("client/response", { id, ...("result" in message ? { result: message.result } : {}), ...("error" in message ? { error: message.error } : {}) });
    const waiter = responseWaiters.get(id);
    responseWaiters.delete(id);
    waiter?.(message);
    continue;
  }
  appendFileSync(log, JSON.stringify({ pid, run, method, params }) + "\n");
  if (id === undefined) continue;
  const reply = (result: unknown) => send({ id, result });
  const fail = (text: string) => send({ id, error: { code: -32600, message: text } });
  if (method === "initialize") {
    if (refuse === "experimental" && params?.capabilities?.experimentalApi) fail("experimentalApi is not supported");
    else reply({ userAgent: "fake" });
  }
  else if (method === "thread/start" && refuse === "dynamicTools" && params.dynamicTools) {
    fail("Invalid params: unknown field `dynamicTools`");
  } else if (method === "thread/start") {
    const count = ++threadStarts;
    mcpServer = params.config?.mcp_servers?.ticket ?? mcpServer;
    thread = count === 1 ? `thread-${run}` : `thread-${run}-${count}`;
    threadMcpServers.set(thread, mcpServer);
    for (const [role, definition] of Object.entries(params.config?.agents ?? {})) {
      const { config_file } = definition as { config_file: string };
      note("agent/config", { role, toml: readFileSync(config_file, "utf8") });
    }
    for (const field of tokenFields) cumulative[field] = 0;
    subscribed.add(thread);
    if (!params.ephemeral) appendFileSync(threads, thread + "\n");
    reply({ thread: { id: thread }, model: baseSlug, reasoningEffort: configuredEffort ?? "medium", modelProvider: "openai" });
  } else if (method === "thread/resume") {
    if (resumeError === "timeout") continue;
    const known = existsSync(threads) && readFileSync(threads, "utf8").split("\n").includes(params.threadId);
    if (!known) fail(`no rollout found for thread id ${params.threadId}`);
    else {
      thread = resumed = params.threadId;
      mcpServer = threadMcpServers.get(thread) ?? params.config?.mcp_servers?.ticket;
      subscribed.add(thread);
      const live = running?.threadId === thread ? running : undefined;
      const active = resumeTurn === "status-only" || (live && resumeTurn !== "steer" && resumeTurn !== "tracked");
      const turns = live && !params.excludeTurns && resumeTurn !== "status-only" && resumeTurn !== "tracked"
        ? [{ id: live.id, status: active ? "inProgress" : "completed", items: [] }] : [];
      if (replayTool && lastTurn?.threadId === thread) {
        replay = lastTurn;
        replayAsk(replay);
      }
      if (replayMcp && live) {
        oldMcpServer = mcpServer;
        await relayAsk("Old question during resume");
      }
      reply({ thread: { id: thread, turns, status: active ? { type: "active", activeFlags: [] } : { type: "idle" } },
        model: baseSlug, reasoningEffort: configuredEffort ?? "medium", modelProvider: "openai" });
      if (process.env.FAKE_CODEX_RESUME_CONTEXT && !params.excludeTurns) {
        const snapshot = { method: "thread/tokenUsage/updated", params: { threadId: thread, turnId: "prior-turn",
          tokenUsage: { last: { totalTokens: Number(process.env.FAKE_CODEX_RESUME_CONTEXT) }, modelContextWindow: 100_000 } } };
        setTimeout(() => send(snapshot), 20);
      }
      if (tokenSamples && !params.excludeTurns) {
        cumulative = { ...special.total };
        tokenUpdate("prior-turn", special.last, false);
      }
    }
  } else if (method === "thread/unsubscribe") {
    subscribed.delete(params.threadId);
    if (thread === params.threadId) thread = "";
    reply({ status: "unsubscribed" });
  } else if (method === "turn/start") {
    if (!subscribed.has(params.threadId)) { fail("unknown thread"); continue; }
    thread = params.threadId;
    if (lateTurn) {
      const old = lateTurn;
      lateTurn = undefined;
      send({ method: "turn/started", params: { threadId: old.threadId, turn: { id: old.id, status: "inProgress", items: [] } } });
      if (old.threadId === thread) running = old;
    }
    if (thread === resumed && resumeError === "start context") { fail("context length exceeded"); continue; }
    if (running?.threadId === thread) {
      if (replay?.id === running.id) replayAsk(replay);
      reply({ turn: { id: running.id, status: "inProgress", items: [] } });
      // A steer is delivered to the old turn. Its answer is never the follow-up's result.
      const old = running;
      setTimeout(() => { if (running === old) complete("completed", `Done ${old.ticket}`); }, 100);
      continue;
    }
    const text: string = params.input[0].text;
    const assignment = /^(?:Ticket ([^\n]+)|Follow-up ticket ([^\n]+) \(continues [^\n]+\):)\n\n([\s\S]*)$/.exec(text);
    const ticket = assignment?.[1] ?? assignment?.[2] ?? "chat";
    const body = assignment?.[3] ?? (text + " quick");
    if (body.includes("failstart")) { fail("turn/start refused: another turn is still active"); continue; }
    const turn = { id: `turn-${++turns}-${run}`, threadId: thread, ticket, body };
    const begin = async () => {
      const started = { id: turn.id, status: "inProgress", items: [] };
      const lostStart = body.includes("loststart");
      if (lostStart && resumeTurn === "late") {
        lateTurn = turn;
        return;
      }
      running = lastTurn = turn;
      const earlyMcp = body.includes("earlymcp");
      const probeStart = replayMcp && body.includes("mcpask");
      if (!lostStart && !body.includes("earlytool") && !earlyMcp && !probeStart) reply({ turn: started });
      send({ method: "turn/started", params: { threadId: turn.threadId, turn: started } });
      if (replay?.threadId === turn.threadId) replayAsk(replay);
      if (probeStart) {
        await relayAsk("Question before start confirmation");
        reply({ turn: started });
        if (resumeTurn === "unconfirmed" && thread !== resumed && oldMcpServer) {
          await relayAsk("Old question after fresh start", oldMcpServer);
        }
      }
      if (earlyMcp) {
        const text = await relayAsk("Early question");
        reply({ turn: started });
        complete("completed", `Relay said: ${text}`);
        return;
      }
      if (thread === resumed && resumeError === "turn context") {
        failTurn("The model cannot process this request", "contextWindowExceeded");
      } else {
        after(body);
      }
      if (body.includes("earlytool")) setTimeout(() => reply({ turn: started }), 50);
    };
    if (body.includes("slowstart")) setTimeout(begin, startDelay);
    else begin();
  } else if (method === "turn/steer") {
    if (running?.body.includes("hangsteer")) continue;
    if (running?.body.includes("rejectsteer")) { fail("steer refused\nfor testing"); continue; }
    if (!running || params.expectedTurnId !== running.id || params.threadId !== thread) { fail("no active turn"); continue; }
    if (running.body.includes("race-steer-error")) {
      complete("completed", `Done ${running.ticket}`);
      fail("steer rejected after completion");
      continue;
    }
    reply({ turnId: running.id });
    if (params.input[0].text.includes("finish")) complete("completed", `Finished after steer: ${params.input[0].text}`);
  } else if (method === "turn/interrupt") {
    if (!running || params.turnId !== running.id || params.threadId !== running.threadId) { fail("no active turn"); continue; }
    if (replayMcp && running.body.includes("loststart")) await relayAsk("Old question during interrupt");
    if (resumeTurn === "unconfirmed" && running.body.includes("loststart")) { reply({}); continue; }
    if (running.body.includes("die-on-interrupt")) process.exit(3);
    const race = /\brace(complete|blocked|empty)\b/.exec(running.body)?.[1];
    if (race) {
      const answer = race === "blocked" ? "BLOCKED: missing input" : race === "complete" ? `Done ${running.ticket}` : undefined;
      const exits = running.body.includes("racecomplete-exit");
      complete("completed", answer);
      if (exits) process.exit(3);
      fail("no active turn to interrupt");
      continue;
    }
    reply({});
    if (running.body.includes("slow-interrupt")) setTimeout(() => complete("interrupted"), 600);
    else complete("interrupted");
  } else if (method === "thread/compact/start") {
    reply({});
    const compact = `compact-${++turns}-${run}`;
    send({ method: "turn/started", params: { threadId: thread, turn: { id: compact, status: "inProgress", items: [] } } });
    setTimeout(() => {
      note("compaction/completed");
      send({ method: "turn/completed", params: { threadId: thread, turn: { id: compact, status: "completed", items: [] } } });
    }, compactDelay);
  } else if (method === "config/read") {
    reply({ config: { model: configuredModel, model_reasoning_effort: configuredEffort }, origins: {} });
  } else if (method === "model/list") {
    if (failModelList) {
      failModelList = false;
      fail("model/list temporarily unavailable");
      continue;
    }
    const answer = () => reply({ data: models, nextCursor: null });
    if (modelDelay) setTimeout(answer, modelDelay);
    else answer();
  } else if (method.startsWith("account/") && accountMode === "fail") {
    fail(`${method} is unavailable`);
  } else if (method === "account/read") {
    reply(accountMode === "apikey" ? { account: { type: "apiKey" }, requiresOpenaiAuth: true }
      : { account: { type: "chatgpt", email: "dev@example.com", planType: "pro" }, requiresOpenaiAuth: true });
  } else if (method === "account/rateLimits/read") {
    if (accountMode === "apikey") { fail("rate limits require ChatGPT sign-in"); continue; }
    const used = 10 + rateStep * rateReads++;
    reply({ rateLimits: { limitId: "codex", planType: "pro", credits: null,
      primary: { usedPercent: used, windowDurationMins: 300, resetsAt: RESETS },
      secondary: { usedPercent: 4, windowDurationMins: 10080, resetsAt: RESETS + 86400 } }, rateLimitsByLimitId: null });
  } else if (method === "account/usage/read") {
    reply({ summary: { lifetimeTokens: 5000 }, dailyUsageBuckets: [], threadUsage: params?.threadId ? {
      threadId: params.threadId, estimatedUsageCreditsMicros: 0, estimatedUsageUsdMicros: 1_250_000, nativeUsageUsdMicros: null,
      groups: [{ estimatedUsageCreditsMicros: 0, inputTokens: 1200, outputTokens: 300, totalTokens: 1500 },
        { estimatedUsageCreditsMicros: 0, inputTokens: 100, outputTokens: null, totalTokens: 100 }] } : null });
  } else {
    send({ id, error: { code: -32601, message: `unknown method ${method}` } });
  }
}

if (process.env.FAKE_CODEX_HOLD_AFTER_EOF === "1") await Bun.sleep(60_000);

/** Ends the running turn as failed with a TurnError. */
function failTurn(message: string, codexErrorInfo: unknown) {
  if (!running) return;
  const { id } = running;
  running = undefined;
  send({ method: "turn/completed", params: { threadId: thread,
    turn: { id, status: "failed", items: [], error: { message, codexErrorInfo, additionalDetails: null } } } });
}

// A function declaration: it is hoisted above the request loop, which runs before later consts exist.
function rateUpdate(used: number) {
  send({ method: "account/rateLimits/updated", params: { rateLimits: {
    primary: { usedPercent: used, windowDurationMins: 300, resetsAt: RESETS + 120 }, secondary: null, planType: null } } });
}

/** Runs the ask/toolcall/approval keywords of a ticket body against the client. */
async function tools(body: string, turn: { id: string; ticket: string }) {
  const namespace = /\bnamespace(:null)?\b/.exec(body);
  const context = { threadId: thread, turnId: turn.id, ...(namespace ? { namespace: namespace[1] ? null : "ticket" } : {}) };
  const ask = /\bask(?::([0-9]+))?/.exec(body);
  const named = /\btoolcall:([A-Za-z_]+)/.exec(body);
  let text = "";
  if (body.includes("approval")) {
    const response = await serverRequest("item/commandExecution/requestApproval", { ...context, itemId: "item-1", command: "ls" });
    text = JSON.stringify(response.error ?? response.result);
  } else if (named) {
    const response = await serverRequest("item/tool/call", { ...context, callId: "call-x", tool: named[1],
      arguments: JSON.parse(process.env.FAKE_CODEX_TOOL_ARGS ?? "{}") });
    text = response.result?.contentItems?.[0]?.text ?? JSON.stringify(response.error);
  } else if (ask) {
    const args: Record<string, unknown> = { question: "Which database?", unknown_argument: "ignored" };
    if (ask[1] !== undefined) args.wait_seconds = Number(ask[1]);
    const response = await serverRequest("item/tool/call", { ...context, callId: "call-1", tool: "ask_master", arguments: args });
    text = response.result?.contentItems?.[0]?.text ?? JSON.stringify(response.error);
    const question = /question ([A-Za-z0-9._-]+)/.exec(text)?.[1];
    if (body.includes("check") && question) {
      const checked = await serverRequest("item/tool/call", { ...context, callId: "call-2", tool: "check_answer",
        arguments: { question_id: question, wait_seconds: 0 } });
      text = checked.result?.contentItems?.[0]?.text ?? JSON.stringify(checked.error);
    }
  } else return;
  if (running?.id === turn.id && !body.includes("hold")) complete("completed", `Tool said: ${text}`);
}

/** The mcpask keyword: one ask_master call through the ask-relay MCP server, run here like Codex runs it. */
async function relayAsk(question: string, server = mcpServer) {
  if (!server) return "no MCP server configured";
  const relay = Bun.spawn([server.command, ...server.args], { env: { PATH: process.env.PATH ?? "", ...server.env },
    stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  relay.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "ask_master", arguments: { question, wait_seconds: 30 } } }) + "\n");
  relay.stdin.flush();
  let text = "";
  const decoder = new TextDecoder();
  for await (const chunk of relay.stdout) {
    text += decoder.decode(chunk, { stream: true });
    if (text.includes("\n")) break;
  }
  relay.kill();
  await relay.exited;
  const response = text ? JSON.parse(text.split("\n")[0]) : {};
  note("relay/response", response);
  return response.result?.content?.[0]?.text ?? JSON.stringify(response.error ?? null);
}

function after(body: string) {
  const callsTool = /\bask\b|\bask:|toolcall:|approval/.test(body);
  if (running && callsTool) void tools(body, running);
  if (running && /\bmcpask\b/.test(body)) {
    const turn = running;
    void relayAsk("Which database?").then(text => {
      if (running === turn) complete("completed", `Relay said: ${text}`);
    });
  }
  if (/\bdetach\b/.test(body)) {
    Bun.spawnSync(["/bin/sh", "-c", `setsid sh -c 'echo $$ >> "$0"; exec sleep 120' "${log}.detached" </dev/null >/dev/null 2>&1 &`],
      { stdio: ["ignore", "ignore", "ignore"] });
  }
  if (body.includes("new-catalog")) {
    models = [...models, { ...alternateModel, id: "new", model: "new-model", displayName: "New" }];
    if (subagentFixtures.length) models.push(familyModel("gpt-6.11-sol"));
    send({ method: "account/updated", params: { authMode: "chatgpt", planType: "pro" } });
  }
  if (!running) return;
  if (body.includes("nocredits")) return failTurn("Your workspace is out of credits. Add credits to continue.", "other");
  if (body.includes("quotafail")) {
    rateUpdate(100);
    return failTurn("You've hit your usage limit. Try again later.", "usageLimitExceeded");
  }
  if (body.includes("headroomfail")) {
    rateUpdate(60);
    return failTurn("Something unrelated went wrong", "badRequest");
  }
  if (body.includes("plainfail")) return failTurn("Internal server error", "internalServerError");
  if (body.includes("secretfail")) {
    return failTurn(`Out of credits for key sk-live-ABCDEFGH12345678 (Authorization: Bearer abc.def.ghi) `
      + `with ${process.env.FAKE_CODEX_SECRET}\nsecond line ${"x".repeat(400)}`, null);
  }
  if (body.includes("die") && !body.includes("die-on-interrupt")) process.exit(3);
  if (body.includes("timeout-report")) {
    const messages = ["Earlier progress", "Pushed the working branch.", "Waiting on tests...", "Working...", "  "];
    if (body.includes("timeout-report-short-stub")) messages.push("Waiting on tests.");
    for (const text of messages) {
      send({ method: "item/completed", params: { threadId: thread, turnId: running.id,
        item: { type: "agentMessage", phase: "commentary", text } } });
    }
  }
  if (body.includes("big")) {
    send({ method: "thread/tokenUsage/updated", params: { threadId: thread, turnId: running.id, tokenUsage: {
      last: { totalTokens: 90_000, inputTokens: 85_000, outputTokens: 5_000, cachedInputTokens: 0, reasoningOutputTokens: 0 },
      total: { totalTokens: 90_000, inputTokens: 85_000, outputTokens: 5_000, cachedInputTokens: 0, reasoningOutputTokens: 0 },
      modelContextWindow: 100_000 } } });
  }
  if (body.includes("ratelimit")) {
    send({ method: "account/rateLimits/updated", params: { rateLimits: {
      primary: { usedPercent: 77, windowDurationMins: 300, resetsAt: RESETS + 60 }, secondary: null, planType: null } } });
  }
  if (!callsTool && (body.includes("quick") || body.includes("big") || body.includes("ratelimit"))) {
    complete("completed", `Done ${running.ticket}`);
  }
}
