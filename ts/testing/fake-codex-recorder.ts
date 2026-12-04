// A minimal fake `codex app-server --listen stdio://` that records every JSON-RPC request's method
// and params to $FAKE_CODEX_LOG (one JSON object per line) and answers just enough for
// CodexSession: initialize, thread/start, thread/resume (any saved ID), and turn/start, which
// completes at once with a final answer.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const log = process.env.FAKE_CODEX_LOG!;
if (Bun.argv.slice(2).join(" ") !== "app-server --listen stdio://") process.exit(64);
let thread = "";
let turns = 0;
const send = (message: Record<string, unknown>) => process.stdout.write(JSON.stringify(message) + "\n");

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const { id, method, params } = JSON.parse(line);
  appendFileSync(log, JSON.stringify({ method, params: params ?? null }) + "\n");
  if (id === undefined) continue;
  if (method === "initialize") send({ id, result: { userAgent: "fake-recorder" } });
  else if (method === "thread/start") send({ id, result: { thread: { id: (thread = `thread-${process.pid}`) } } });
  else if (method === "thread/resume") send({ id, result: { thread: { id: (thread = params.threadId) } } });
  else if (method === "turn/start") {
    const turn = `turn-${++turns}`;
    send({ id, result: { turn: { id: turn, status: "inProgress", items: [] } } });
    send({ method: "item/completed", params: { threadId: thread, turnId: turn,
      item: { type: "agentMessage", phase: "final_answer", text: "recorded" } } });
    send({ method: "turn/completed", params: { threadId: thread, turn: { id: turn, status: "completed", items: [], error: null } } });
  } else send({ id, error: { code: -32601, message: `unknown method ${method}` } });
}
