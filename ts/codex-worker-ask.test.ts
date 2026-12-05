// Codex worker against a fake broker and App Server: ticket and chat threads, steering and shutdown.
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { RequestError } from "./auth";
import { MESSAGE_MAX, requiredText } from "./core";
import { FakeBroker } from "./testing/fake-broker";
import { STOP_TEXT, timeoutText } from "./ask-bridge";
import { DEFAULT_BWRAP, EXIT_SANDBOX_UNAVAILABLE, PIDNS_OPTIONS } from "./session-pidns";

/** The complete lines of a log a fake may be in the middle of appending to (seen on a busy machine). */
const completeLines = (text: string) => text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean);

const root = join(import.meta.dir, "..");
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
type Logged = { pid: number; run: string; method: string; params: Record<string, any> };

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

// Goal 14: the App Server runs in a bwrap pid namespace by default, so the pid the fake logs is its namespace
// pid. These read stat and status only (never another process's command line or environment).
type Stat = { parent: number; started: number; comm: string; state: string };
function procStat(pid: number): Stat | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return { state: fields[0], parent: Number(fields[1]), started: Number(fields[19]), comm: stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")")) };
  } catch { return undefined; }
}
/** The pid of a process in each pid namespace it belongs to, outermost (this /proc's) first. */
function nsPids(pid: number): number[] {
  try { return /^NSpid:\s+(.*)$/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1].trim().split(/\s+/).map(Number) ?? []; }
  catch { return []; }
}
function descendantsOf(root: number): number[] {
  const children = new Map<number, number[]>();
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const parent = procStat(Number(name))?.parent;
    if (parent !== undefined) children.set(parent, [...children.get(parent) ?? [], Number(name)]);
  }
  const found: number[] = [];
  const queue = [root];
  while (queue.length) for (const child of children.get(queue.shift()!) ?? []) { found.push(child); queue.push(child); }
  return found;
}
/** The host pid of root's descendant whose innermost pid is pid (the pid it sees itself, as the fake logs). */
function hostPid(root: number, pid: number): number | undefined {
  return descendantsOf(root).find(candidate => nsPids(candidate).at(-1) === pid && procStat(candidate)?.state !== "Z");
}
/** Whether pid still runs as the process that started at started (not gone, not a zombie, not reused). */
function alive(pid: number, started: number): boolean {
  const stat = procStat(pid);
  return stat !== undefined && stat.started === started && stat.state !== "Z";
}

function setup(finalAnswer?: string) {
  const dir = mkdtempSync(join(tmpdir(), "ticket-codex-"));
  const broker = new FakeBroker();
  const codex = join(dir, "fake-codex");
  const fixture = join(import.meta.dir, "testing", "fake-codex.ts");
  let appServer = fixture;
  if (finalAnswer !== undefined) {
    appServer = join(dir, "fake-codex.ts");
    const source = readFileSync(fixture, "utf8");
    const finalMessage = 'phase: "final_answer", text: answer';
    if (!source.includes(finalMessage)) throw new Error("Fake Codex final message fixture changed");
    writeFileSync(appServer, source
      .replace('"./fake-token-frames"', JSON.stringify(join(import.meta.dir, "testing", "fake-token-frames.ts")))
      .replace(finalMessage, () => `phase: "final_answer", text: ${JSON.stringify(finalAnswer)}`));
  }
  writeFileSync(codex, `#!/bin/sh\nexec "${process.execPath}" "${appServer}" "$@"\n`);
  chmodSync(codex, 0o700);
  writeFileSync(join(dir, "B.token"), "test-token-B\n");
  const log = join(dir, "codex.log");
  cleanup.push(() => broker.stop(), () => rmSync(dir, { recursive: true, force: true }));
  const requests = (method?: string): Logged[] => existsSync(log)
    ? completeLines(readFileSync(log, "utf8")).map(line => JSON.parse(line)).filter(entry => !method || entry.method === method)
    : [];
  function start(timeout = 30, extra: { args?: string[]; env?: Record<string, string> } = {}) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("TICKET_")));
    const worker = Bun.spawn(["bun", "ts/codex-worker.ts", "--actor", "B", "--broker", broker.url,
      "--token-file", join(dir, "B.token"), "--cwd", dir, "--codex", codex, "--timeout", String(timeout),
      "--thread-file", join(dir, "state", "B.thread"), ...extra.args ?? []],
      { cwd: root, env: { ...env, HOME: dir, CODEX_HOME: join(dir, "codex-home"),
        TICKET_FABLE_PROBE_SECONDS: "0", FAKE_CODEX_LOG: log, ...extra.env }, stdout: "inherit", stderr: "pipe" });
    let stderr = "";
    const collected = (async () => {
      for await (const chunk of worker.stderr as ReadableStream<Uint8Array>) stderr += new TextDecoder().decode(chunk);
    })();
    cleanup.push(async () => { worker.kill(); await worker.exited; });
    return { worker, stderr: async () => { await collected; return stderr; } };
  }
  async function until(test: () => boolean, what: string, milliseconds = 15000) {
    const deadline = performance.now() + milliseconds;
    while (!test()) {
      if (performance.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
      await Bun.sleep(25);
    }
  }
  return { dir, broker, log, requests, start, until };
}

describe("Goal 12: ask_master as App Server dynamic tools", () => {
  /**
   * The broker answers ask_master with question 7 in its reply shape (master "notified", or "unavailable" with a note),
   * or refuses it; delay holds the answer back (ms).
   */
  function askBroker(broker: FakeBroker, delay = 0, mode: { note?: string; refuse?: { status: number; json: unknown } } = {}) {
    broker.handler = async (tool, body) => {
      if (tool !== "ask_master") return undefined;
      if (delay) await Bun.sleep(delay);
      if (mode.refuse) return mode.refuse;
      return { json: { question_id: 7, ticket_id: body.ticket_id, wait_until: new Date(Date.now() + Number(body.wait_seconds) * 1000).toISOString(),
        ...(mode.note ? { master: "unavailable", note: mode.note } : { master: "notified" }) } };
    };
  }
  /** The question_delivered reports, as [question_id, how]. */
  const deliveries = (broker: FakeBroker) => broker.calls.filter(call => call.tool === "question_delivered")
    .map(call => [call.body.question_id, call.body.how]);
  const toolResponses = (requests: (method?: string) => Logged[]) =>
    requests("client/response").map(entry => entry.params.result).filter(Boolean);

  test("registers the tools and answers a call from the broker's answer push, with no broker token in the tool path", async () => {
    const { broker, log, requests, start } = setup();
    askBroker(broker);
    start(1800);
    await broker.connected();
    broker.assign("B", "a1", "ask:900");
    const asked = await broker.call("ask_master");
    // Unknown tool arguments are ignored; the wait is capped by the ticket's budget (30 min ticket: 10 min).
    expect(asked.body).toEqual({ ticket_id: "a1", body: "Which database?", wait_seconds: 600 });
    expect(asked.headers["x-ticket-capabilities"]).toContain("ask-master");
    broker.push({ kind: "answer", question_id: 7, ticket_id: "a1", body: "Use Postgres" });
    const finished = await broker.call("finish_task");
    expect(finished.body.result).toBe("Tool said: Answer from master (question 7):\nUse Postgres");
    expect(requests("initialize")[0].params.capabilities).toEqual({ experimentalApi: true });
    expect(requests("thread/start")[0].params.dynamicTools.map((tool: any) => tool.name)).toEqual(["ask_master", "check_answer"]);
    expect(toolResponses(requests)).toEqual([{ success: true,
      contentItems: [{ type: "inputText", text: "Answer from master (question 7):\nUse Postgres" }] }]);
    expect(readFileSync(log, "utf8")).not.toContain("test-token-B");
    expect(deliveries(broker)).toEqual([[7, "live"]]);
  }, 30000);

  test("refuses questions replayed from the previous turn before and after the follow-up starts", async () => {
    const { broker, requests, start } = setup();
    askBroker(broker, 0, { note: "Master unavailable" });
    start(30, { args: ["--rpc-timeout", "1"], env: { FAKE_CODEX_REPLAY_TOOL: "1" } });
    await broker.connected();
    broker.assign("B", "original", "quick");
    const { body: { session } } = await broker.call("set_session");
    await broker.call("finish_task", call => call.body.id === "original");
    broker.assign("B", "follow", "ask:30", {
      continue: { of: "original", session, previous_status: "done", previous_result: "Done original" },
    });
    const finished = await broker.call("finish_task", call => call.body.id === "follow");
    expect(finished.body).toMatchObject({ continued: "resumed", status: "done" });
    expect(broker.calls.filter(call => call.tool === "ask_master").map(call => [call.body.ticket_id, call.body.body])).toEqual([
      ["follow", "Which database?"],
    ]);
    expect(toolResponses(requests).filter(result => !result.success)).toEqual(Array(2).fill({
      success: false, contentItems: [{ type: "inputText", text: "stale turn" }],
    }));
  }, 30000);

  test("refuses a replay during a start that returns an old turn ID and answers the fresh turn's early ask", async () => {
    const { broker, requests, start } = setup();
    askBroker(broker, 0, { note: "Master unavailable" });
    start(30, { args: ["--rpc-timeout", "1"], env: { FAKE_CODEX_RESUME_TURN: "steer", FAKE_CODEX_REPLAY_TOOL: "1" } });
    await broker.connected();
    broker.assign("B", "original", "loststart hold");
    const { body: { session } } = await broker.call("set_session");
    await broker.call("finish_task", call => call.body.id === "original");
    broker.assign("B", "follow", "ask:30 earlytool", {
      continue: { of: "original", session, previous_status: "failed", previous_result: "Start timed out" },
    });
    const finished = await broker.call("finish_task", call => call.body.id === "follow");
    expect(finished.body).toMatchObject({ continued: "fresh", continue_note: "active turn", status: "done" });
    expect(broker.calls.filter(call => call.tool === "ask_master").map(call => [call.body.ticket_id, call.body.body])).toEqual([
      ["follow", "Which database?"],
    ]);
    expect(toolResponses(requests).filter(result => !result.success)).toEqual(Array(2).fill({
      success: false, contentItems: [{ type: "inputText", text: "stale turn" }],
    }));
  }, 30000);

  test("no answer within the wait gives the fixed timeout text; check_answer then reads a pushed answer", async () => {
    const { broker, requests, start } = setup();
    askBroker(broker);
    start(1800);
    await broker.connected();
    broker.assign("B", "a1", "ask:1");
    const finished = await broker.call("finish_task");
    expect(finished.body.result).toBe(`Tool said: ${timeoutText("7")}`);

    broker.assign("B", "a2", "ask:1 check");
    await broker.call("ask_master", call => call.body.ticket_id === "a2");
    const checked = await broker.call("finish_task", call => call.body.id === "a2");
    // The check (wait 0) finds no answer yet: the same fixed text.
    expect(checked.body.result).toBe(`Tool said: ${timeoutText("7")}`);
  }, 30000);

  test("a late answer is steered into the running turn", async () => {
    const { broker, requests, start, until } = setup();
    askBroker(broker);
    start(1800);
    await broker.connected();
    broker.assign("B", "a1", "ask:1 hold");
    await until(() => toolResponses(requests).length === 1, "the timeout answer");
    expect(toolResponses(requests)[0].contentItems[0].text).toBe(timeoutText("7"));
    broker.push({ kind: "answer", question_id: 7, ticket_id: "a1", body: "Use Postgres" });
    await until(() => requests("turn/steer").length === 1, "the late answer's steer");
    expect(requests("turn/steer")[0].params.input).toEqual([{ type: "text",
      text: "Late answer from master (question 7):\nUse Postgres", text_elements: [] }]);
    // A replay of the same answer is not steered again, and one for another ticket is not delivered (attached).
    broker.push({ kind: "answer", question_id: 7, ticket_id: "a1", body: "Use Postgres" });
    broker.push({ kind: "answer", question_id: 8, ticket_id: "other", body: "No" });
    broker.message("B", "finish now");
    const finished = await broker.call("finish_task");
    expect(finished.body).toMatchObject({ id: "a1", status: "done", result: "Finished after steer: finish now" });
    expect(requests("turn/steer")).toHaveLength(2);
    expect(deliveries(broker)).toEqual([[7, "late"], [8, "attached"]]);
  }, 30000);

  test("master unavailable: the call returns at once with the note; a refusal is the tool's error, not retried", async () => {
    const note = "Master cannot receive questions right now; do not wait.";
    const { broker, requests, start, until } = setup();
    askBroker(broker, 0, { note });
    start(1800);
    await broker.connected();
    broker.assign("B", "u1", "ask:600");
    const finished = await broker.call("finish_task");
    expect(finished.body.result).toBe(`Tool said: ${timeoutText("7")}\n${note}`);
    expect(finished.at - broker.calls.find(call => call.tool === "ask_master")!.at).toBeLessThan(5000);
    askBroker(broker, 0, { refuse: { status: 429, json: { error: "ask_master: at most one question per 30 s; try again in 12 s", retry_after: 12 } } });
    broker.assign("B", "u2", "ask:60");
    await until(() => toolResponses(requests).length === 2, "the refusal");
    expect(toolResponses(requests)[1]).toEqual({ success: false, contentItems: [{ type: "inputText",
      text: "could not ask master: ask_master: at most one question per 30 s; try again in 12 s" }] });
    await broker.call("finish_task", call => call.body.id === "u2");
    expect(broker.calls.filter(call => call.tool === "ask_master")).toHaveLength(2);
    expect(deliveries(broker)).toEqual([]);
  }, 30000);

  test("a stop answers a waiting call with the stop text", async () => {
    const { broker, requests, start, until } = setup();
    askBroker(broker);
    start(1800);
    await broker.connected();
    broker.assign("B", "a1", "ask:60 hold");
    await broker.call("ask_master");
    broker.stopTicket("a1");
    await until(() => toolResponses(requests).length === 1, "the stop answer");
    expect(toolResponses(requests)[0]).toEqual({ success: false, contentItems: [{ type: "inputText", text: STOP_TEXT }] });
    const finished = await broker.call("finish_task");
    expect(finished.body).toMatchObject({ id: "a1", status: "failed", result: "Stopped by operator" });
  }, 30000);

  test("a ticket timeout answers a waiting call with the stop text", async () => {
    const { broker, requests, start, until } = setup();
    askBroker(broker, 4000);
    start(1);
    await broker.connected();
    broker.assign("B", "a1", "ask:60 hold");
    await broker.call("ask_master");
    await until(() => toolResponses(requests).length === 1, "the stop answer");
    expect(toolResponses(requests)[0]).toEqual({ success: false, contentItems: [{ type: "inputText", text: STOP_TEXT }] });
    const finished = await broker.call("finish_task");
    expect(finished.body.status).toBe("failed");
    expect(String(finished.body.result)).toContain("timed out");
  }, 30000);

  test("a chat turn's call is refused: no ticket is running", async () => {
    const { broker, requests, start, until } = setup();
    askBroker(broker);
    start();
    await broker.connected();
    broker.message("B", "please ask");
    await broker.call("reply");
    await until(() => toolResponses(requests).length === 1, "the tool answer");
    expect(toolResponses(requests)[0]).toEqual({ success: false,
      contentItems: [{ type: "inputText", text: "no ticket is running in this session" }] });
    expect(broker.calls.some(call => call.tool === "ask_master")).toBe(false);
  }, 30000);

  for (const [mode, continued] of [["active", "resumed"], ["unconfirmed", "fresh"]] as const) {
    test(`refuses retained MCP asks during continuation recovery (${continued}) and posts the new turn's ask`, async () => {
      const { broker, requests, start } = setup();
      askBroker(broker, 0, { note: "Master unavailable" });
      start(1800, { args: ["--rpc-timeout", "1"], env: {
        FAKE_CODEX_REFUSE: "dynamicTools", FAKE_CODEX_RESUME_TURN: mode, FAKE_CODEX_REPLAY_MCP: "1",
      } });
      await broker.connected();
      broker.assign("B", "original", "loststart hold");
      const { body: { session } } = await broker.call("set_session");
      expect((await broker.call("finish_task")).body.result).toContain("turn/start got no answer");
      broker.assign("B", "follow", "mcpask", {
        continue: { of: "original", session, previous_status: "failed", previous_result: "Start timed out" },
      });
      const finished = await broker.call("finish_task", call => call.body.id === "follow");
      expect(finished.body).toMatchObject({ status: "done", continued, result: expect.stringContaining("Master unavailable") });
      expect(broker.calls.filter(call => call.tool === "ask_master").map(call => call.body)).toEqual([
        { ticket_id: "follow", body: "Which database?", wait_seconds: 30 },
      ]);
      const responses = requests("relay/response").map(entry => entry.params.result);
      expect(responses).toHaveLength(continued === "fresh" ? 5 : 4);
      for (const response of responses.slice(0, -1)) {
        expect(response).toMatchObject({ isError: true, content: [{ text: "no ticket is running in this session" }] });
      }
      expect(responses.at(-1).isError).toBeUndefined();
      if (continued === "fresh") {
        const { body: { session: freshSession } } = await broker.call("set_session", call => call.body.id === "follow");
        broker.assign("B", "next", "mcpask", {
          continue: { of: "follow", session: freshSession, previous_status: "done", previous_result: "Follow-up done" },
        });
        expect((await broker.call("finish_task", call => call.body.id === "next")).body).toMatchObject({
          status: "done", continued: "resumed", result: expect.stringContaining("Master unavailable"),
        });
        expect(broker.calls.filter(call => call.tool === "ask_master").at(-1)?.body).toEqual({
          ticket_id: "next", body: "Which database?", wait_seconds: 30,
        });
      }
    }, 15000);
  }

  test("retains the relay sockets of only the last 20 fresh fallback threads", async () => {
    const { broker, requests, start, until } = setup();
    start(1800, { env: { FAKE_CODEX_REFUSE: "dynamicTools" } });
    await broker.connected();
    broker.assign("B", "original", "quick");
    await broker.call("finish_task");
    for (let n = 0; n < 21; n++) {
      const id = `fresh-${n}`;
      broker.assign("B", id, "quick", {
        continue: { of: "original", session: null, previous_status: "done", previous_result: "Earlier result" },
      });
      expect((await broker.call("finish_task", call => call.body.id === id)).body).toMatchObject({ status: "done", continued: "fresh" });
    }
    const starts = requests("thread/start").filter(entry => entry.params.ephemeral === false && entry.params.config?.mcp_servers?.ticket).slice(1);
    const sockets = starts.map(entry => entry.params.config.mcp_servers.ticket.env.TICKET_ASK_SOCKET);
    expect(new Set(sockets).size).toBe(21);
    await until(() => !existsSync(dirname(sockets[0])), "the oldest relay to close");
    expect(sockets.map(socket => existsSync(socket))).toEqual([false, ...Array(20).fill(true)]);
  }, 20000);

  test("SIGTERM during a stalled relay eviction preserves the completed fallback result", async () => {
    const { broker, requests, start } = setup();
    const { worker } = start(1800, { env: { FAKE_CODEX_REFUSE: "dynamicTools" } });
    await broker.connected();
    broker.assign("B", "original", "quick");
    await broker.call("finish_task");
    const assignFallback = (id: string) => broker.assign("B", id, "quick", {
      continue: { of: "original", session: null, previous_status: "done", previous_result: "Earlier result" },
    });
    for (let n = 0; n < 20; n++) {
      const id = `fresh-${n}`;
      assignFallback(id);
      await broker.call("finish_task", call => call.body.id === id);
    }
    const oldest = requests("thread/start").filter(entry => entry.params.config?.mcp_servers?.ticket)[1];
    const socketPath = oldest.params.config.mcp_servers.ticket.env.TICKET_ASK_SOCKET;
    // Leave the client half open after the server sends EOF, so eviction has to wait for its close deadline.
    const socket = createConnection({ path: socketPath, allowHalfOpen: true });
    try {
      await once(socket, "connect");
      const evictionStarted = once(socket, "end", { signal: AbortSignal.timeout(5000) });
      socket.resume();
      assignFallback("fresh-last");
      await evictionStarted;
      expect(socket.writable).toBe(true);
      const stoppedAt = performance.now();
      worker.kill("SIGTERM");
      const finished = await broker.call("finish_task", call => call.body.id === "fresh-last", 5000);
      expect(finished.body).toMatchObject({ status: "done", result: "Done fresh-last", continued: "fresh" });
      expect(await worker.exited).toBe(0);
      expect(performance.now() - stoppedAt).toBeLessThan(5000);
      expect(existsSync(dirname(socketPath))).toBe(false);
      expect(broker.calls.filter(call => call.tool === "finish_task" && call.body.id === "fresh-last")).toHaveLength(1);
    } finally { socket.destroy(); }
  }, 15000);

  test("posts a plain ticket's MCP ask before the turn/start reply", async () => {
    const { broker, requests, start } = setup();
    askBroker(broker, 0, { note: "Master unavailable" });
    start(1800, { env: { FAKE_CODEX_REFUSE: "dynamicTools" } });
    await broker.connected();
    broker.assign("B", "plain", "earlymcp");
    expect((await broker.call("ask_master")).body).toEqual({ ticket_id: "plain", body: "Early question", wait_seconds: 30 });
    expect((await broker.call("finish_task")).body.result).toContain("Master unavailable");
    expect(requests("relay/response")[0].params.result.isError).toBeUndefined();
  }, 15000);

  test("falls back to the ask-relay MCP server when dynamicTools is refused", async () => {
    const { broker, log, requests, start, until } = setup();
    askBroker(broker);
    const { worker, stderr } = start(1800, { env: { FAKE_CODEX_REFUSE: "dynamicTools" } });
    await broker.connected();
    broker.assign("B", "m1", "hold");
    await until(() => requests("turn/start").length === 1, "turn/start");
    const started = requests("thread/start");
    expect(started).toHaveLength(2);
    const server = started[1].params.config.mcp_servers.ticket;
    expect(server).toEqual({ command: process.execPath, args: [join(root, "ts", "ask-relay.ts")],
      env: { TICKET_ASK_SOCKET: expect.stringMatching(/\/state\/ask\/[0-9a-f]{16}\/s$/), TICKET_ASK_NONCE: expect.stringMatching(/^[0-9a-f]{32}$/) },
      tool_timeout_sec: 960 });
    expect(started[1].params.dynamicTools).toBeUndefined();
    expect(readFileSync(log, "utf8")).not.toContain("test-token-B");

    // The relay, as Codex would run it, reaches the worker's bridge and the broker.
    const relay = Bun.spawn([server.command, ...server.args], { env: { PATH: process.env.PATH ?? "", ...server.env },
      stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    cleanup.push(() => relay.kill());
    relay.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "ask_master", arguments: { question: "Which database?", wait_seconds: 30 } } }) + "\n");
    relay.stdin.flush();
    const asked = await broker.call("ask_master");
    expect(asked.body).toEqual({ ticket_id: "m1", body: "Which database?", wait_seconds: 30 });
    broker.push({ kind: "answer", question_id: 7, ticket_id: "m1", body: "Use Postgres" });
    const reader = relay.stdout.getReader();
    let text = "";
    while (!text.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    reader.releaseLock();
    relay.kill();
    await relay.exited;
    expect(JSON.parse(text).result.content).toEqual([{ type: "text", text: "Answer from master (question 7):\nUse Postgres" }]);
    broker.message("B", "finish now");
    await broker.call("finish_task");
    worker.kill("SIGTERM");
    expect(await worker.exited).toBe(0);
    expect(await stderr()).toContain("offering it through the ask-relay MCP server");
  }, 30000);
});
