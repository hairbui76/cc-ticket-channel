// A fake `codex app-server --listen stdio://` for worker tests. It logs every request to
// $FAKE_CODEX_LOG and acts on the ticket body:
//   quick  - answers at once
//   hold   - keeps the turn running until turn/steer with "finish" or turn/interrupt
//   big    - answers and reports 90% of the context window used
//   die    - exits while the turn runs
// Threads it starts are remembered in $FAKE_CODEX_LOG.threads, so thread/resume works across runs.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const log = process.env.FAKE_CODEX_LOG!;
const threads = log + ".threads";
if (Bun.argv.slice(2).join(" ") !== "app-server --listen stdio://") process.exit(64);
if (Object.keys(process.env).some(name => name.startsWith("TICKET_"))) process.exit(65);

const pid = process.pid;
let turns = 0;
let thread = "";
let running: { id: string; ticket: string } | undefined;

function send(message: Record<string, unknown>) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function complete(status: string, answer?: string) {
  if (!running) return;
  const { id } = running;
  if (answer) {
    send({ method: "item/completed", params: { threadId: thread, turnId: id,
      item: { type: "agentMessage", phase: "commentary", text: "Working" } } });
    send({ method: "item/completed", params: { threadId: thread, turnId: id,
      item: { type: "agentMessage", phase: "final_answer", text: answer } } });
  }
  running = undefined;
  send({ method: "turn/completed", params: { threadId: thread, turn: { id, status, items: [], error: null } } });
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const message = JSON.parse(line);
  const { id, method, params } = message;
  appendFileSync(log, JSON.stringify({ pid, method, params }) + "\n");
  if (id === undefined) continue;
  const reply = (result: unknown) => send({ id, result });
  const fail = (text: string) => send({ id, error: { code: -32600, message: text } });
  if (method === "initialize") reply({ userAgent: "fake" });
  else if (method === "thread/start") {
    thread = `thread-${pid}`;
    appendFileSync(threads, thread + "\n");
    reply({ thread: { id: thread } });
  } else if (method === "thread/resume") {
    const known = existsSync(threads) && readFileSync(threads, "utf8").split("\n").includes(params.threadId);
    if (!known) fail(`no rollout found for thread id ${params.threadId}`);
    else {
      thread = params.threadId;
      reply({ thread: { id: thread } });
    }
  } else if (method === "turn/start") {
    if (params.threadId !== thread) { fail("unknown thread"); continue; }
    const text: string = params.input[0].text;
    const ticket = text.split("\n")[0].replace("Ticket ", "");
    const body = text.split("\n\n").slice(1).join("\n\n");
    running = { id: `turn-${++turns}-${pid}`, ticket };
    reply({ turn: { id: running.id, status: "inProgress", items: [] } });
    send({ method: "turn/started", params: { threadId: thread, turn: { id: running.id, status: "inProgress", items: [] } } });
    if (body.includes("die")) process.exit(3);
    if (body.includes("big")) {
      send({ method: "thread/tokenUsage/updated", params: { threadId: thread, turnId: running.id, tokenUsage: {
        last: { totalTokens: 90_000, inputTokens: 85_000, outputTokens: 5_000, cachedInputTokens: 0, reasoningOutputTokens: 0 },
        total: { totalTokens: 90_000, inputTokens: 85_000, outputTokens: 5_000, cachedInputTokens: 0, reasoningOutputTokens: 0 },
        modelContextWindow: 100_000 } } });
    }
    if (body.includes("quick") || body.includes("big")) complete("completed", `Done ${ticket}`);
  } else if (method === "turn/steer") {
    if (!running || params.expectedTurnId !== running.id || params.threadId !== thread) { fail("no active turn"); continue; }
    reply({ turnId: running.id });
    if (params.input[0].text.includes("finish")) complete("completed", `Finished after steer: ${params.input[0].text}`);
  } else if (method === "turn/interrupt") {
    if (!running || params.turnId !== running.id || params.threadId !== thread) { fail("no active turn"); continue; }
    reply({});
    complete("interrupted");
  } else if (method === "thread/compact/start") {
    reply({});
    const compact = `compact-${++turns}-${pid}`;
    send({ method: "turn/started", params: { threadId: thread, turn: { id: compact, status: "inProgress", items: [] } } });
    send({ method: "turn/completed", params: { threadId: thread, turn: { id: compact, status: "completed", items: [] } } });
  } else {
    send({ id, error: { code: -32601, message: `unknown method ${method}` } });
  }
}
