import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AskBridge, AskCore, AskDesk, AskRefused, CALLBACK_GRACE_MS, CLOSE_GRACE_MS, FRAME_LIMIT, MAX_WAIT_SECONDS, RELAY_MARGIN_SECONDS, RELAY_TIMEOUT_MS,
  QUESTION_LIMIT, STOP_TEXT, askRefusal, lateAnswerText, timeoutText, toolRequest, type AskCallbacks, type AskOutcome, type DeliveredHow,
} from "./ask-bridge";
import { ASK_MASTER_DESCRIPTION, handleMessage, QUESTION_MAX, TOOLS } from "./ask-relay";
import { waitFor } from "./testing";
import { QUESTION_BODY_MAX } from "./questions";

const dirs: string[] = [];
const bridges: AskBridge[] = [];
afterEach(async () => {
  for (const bridge of bridges.splice(0)) await bridge.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Call = { op: "ask" | "check"; ticketId?: string; question?: string; questionId?: string; wait: number; signal: AbortSignal };
function fakeCallbacks(answer: (call: Call) => Promise<AskOutcome> | AskOutcome) {
  const calls: Call[] = [];
  const callbacks: AskCallbacks = {
    ask: async (ticketId, question, wait, signal) => {
      const call: Call = { op: "ask", ticketId, question, wait, signal };
      calls.push(call);
      return answer(call);
    },
    check: async (questionId, wait, signal) => {
      const call: Call = { op: "check", questionId, wait, signal };
      calls.push(call);
      return answer(call);
    },
  };
  return { calls, callbacks };
}

async function makeBridge(answer: (call: Call) => Promise<AskOutcome> | AskOutcome, now?: () => number) {
  const stateDir = mkdtempSync(join(tmpdir(), "ask-"));
  dirs.push(stateDir);
  const { calls, callbacks } = fakeCallbacks(answer);
  const bridge = new AskBridge({ stateDir, session: "w1", ...callbacks, now });
  bridges.push(bridge);
  await bridge.listen();
  return { bridge, calls, stateDir };
}

/** Send raw bytes on a fresh connection and read the first response line. */
function rawExchange(path: string, payload: string | Buffer): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    let buffer = "";
    socket.on("connect", () => socket.write(payload));
    socket.on("data", chunk => {
      buffer += chunk.toString();
      const newline = buffer.indexOf("\n");
      if (newline >= 0) { socket.destroy(); resolve(JSON.parse(buffer.slice(0, newline))); }
    });
    socket.on("error", reject);
    socket.on("close", () => reject(new Error("closed without a response")));
  });
}
const request = (bridge: AskBridge, body: Record<string, unknown>) =>
  rawExchange(bridge.socketPath, JSON.stringify({ nonce: bridge.nonce, ...body }) + "\n");

describe("ask bridge", () => {
  test("the socket directory is 0700 and close() removes the socket and the directory", async () => {
    const { bridge, stateDir } = await makeBridge(() => ({ question_id: 1, answer: null }));
    expect(bridge.socketPath).toBe(join(stateDir, "ask", "w1", "s"));
    expect(statSync(join(stateDir, "ask", "w1")).mode & 0o777).toBe(0o700);
    expect(statSync(join(stateDir, "ask")).mode & 0o777).toBe(0o700);
    expect(statSync(bridge.socketPath).isSocket()).toBe(true);
    expect(bridge.nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(bridge.env()).toEqual({ TICKET_ASK_SOCKET: bridge.socketPath, TICKET_ASK_NONCE: bridge.nonce });
    await bridge.close();
    expect(existsSync(bridge.socketPath)).toBe(false);
    expect(existsSync(join(stateDir, "ask", "w1"))).toBe(false);
  });

  test("a wrong or missing nonce is refused and the callback is not called", async () => {
    const { bridge, calls } = await makeBridge(() => ({ question_id: 1, answer: "yes" }));
    bridge.startJob({ ticketId: "t-1", timeoutSeconds: 3600 });
    const wrong = bridge.nonce.slice(0, -1) + (bridge.nonce.endsWith("0") ? "1" : "0");
    for (const nonce of [wrong, undefined, "", "short", bridge.nonce + "00", 12]) {
      const response = await rawExchange(bridge.socketPath, JSON.stringify({ nonce, op: "ask", question: "q?" }) + "\n");
      expect(response).toEqual({ ok: false, error: "refused: wrong or missing nonce" });
    }
    expect(calls).toHaveLength(0);
    expect((await request(bridge, { op: "ask", question: "q?" })).ok).toBe(true);
  });

  test("an oversize frame is refused, with or without a newline", async () => {
    const { bridge, calls } = await makeBridge(() => ({ question_id: 1, answer: "yes" }));
    bridge.startJob({ ticketId: "t-1", timeoutSeconds: 3600 });
    const big = JSON.stringify({ nonce: bridge.nonce, op: "ask", question: "x".repeat(FRAME_LIMIT) });
    expect(await rawExchange(bridge.socketPath, big + "\n")).toEqual({ ok: false, error: `frame too large (limit ${FRAME_LIMIT} bytes)` });
    expect(await rawExchange(bridge.socketPath, big)).toEqual({ ok: false, error: `frame too large (limit ${FRAME_LIMIT} bytes)` });
    expect(calls).toHaveLength(0);
    // The longest question (2000 four-byte characters) still fits in a frame.
    const fits = JSON.stringify({ nonce: bridge.nonce, op: "ask", question: "\u{1F600}".repeat(2000) });
    expect(Buffer.byteLength(fits) + 1).toBeLessThanOrEqual(FRAME_LIMIT);
    expect((await rawExchange(bridge.socketPath, fits + "\n")).ok).toBe(true);
  });

  test("the worst-case question (2000 code points that JSON escapes to 6 bytes each) fits in a frame", async () => {
    const { bridge, calls } = await makeBridge(() => ({ question_id: 1, answer: "yes" }));
    bridge.startJob({ ticketId: "t-1", timeoutSeconds: 3600 });
    // A control character and a lone surrogate are written as \uXXXX: 6 bytes for one code point.
    for (const question of ["\u0001".repeat(QUESTION_LIMIT), "\uD800".repeat(QUESTION_LIMIT), "\"\\\u{1F600}\u0002".repeat(QUESTION_LIMIT / 4)]) {
      expect([...question]).toHaveLength(QUESTION_LIMIT);
      const frame = JSON.stringify({ nonce: bridge.nonce, op: "ask", question, wait_seconds: 900.5 }) + "\n";
      expect(Buffer.byteLength(frame)).toBeLessThanOrEqual(FRAME_LIMIT);
      expect(await rawExchange(bridge.socketPath, frame)).toEqual({ ok: true, answered: true, question_id: "1", text: "Answer from the coordinator that owns this ticket (question 1):\nyes" });
    }
    // An encoder that writes every astral character as two escapes (12 bytes), as Python's json.dumps does.
    const ascii = `{"nonce":"${bridge.nonce}","op":"ask","question":"${"\\ud83d\\ude00".repeat(QUESTION_LIMIT)}","wait_seconds":900}\n`;
    expect(Buffer.byteLength(ascii)).toBeLessThanOrEqual(FRAME_LIMIT);
    expect((await rawExchange(bridge.socketPath, ascii)).ok).toBe(true);
    expect(calls.at(-1)!.question).toBe("\u{1F600}".repeat(QUESTION_LIMIT));
    expect(calls.map(call => [...call.question!].length)).toEqual(Array(4).fill(QUESTION_LIMIT));
    expect(Buffer.byteLength(JSON.stringify({ nonce: bridge.nonce, op: "ask", question: "\u0001".repeat(QUESTION_LIMIT) }))).toBeGreaterThan(8 * 1024);
  });

  test("a second concurrent call is refused while one is in flight", async () => {
    let release: (outcome: AskOutcome) => void = () => {};
    const { bridge, calls } = await makeBridge(call =>
      call.op === "ask" ? new Promise<AskOutcome>(resolve => { release = resolve; }) : { question_id: "7", answer: null });
    bridge.startJob({ ticketId: "t-1", timeoutSeconds: 3600 });
    const first = request(bridge, { op: "ask", question: "which branch?" });
    await waitFor(() => calls.length > 0, "the broker callback to start", { intervalMs: 5 });
    expect(await request(bridge, { op: "check", question_id: 7 })).toEqual({
      ok: false, error: "another ask_master or check_answer call is in flight; wait for it" });
    release({ question_id: 7, answer: "main" });
    expect(await first).toEqual({ ok: true, answered: true, question_id: "7", text: "Answer from the coordinator that owns this ticket (question 7):\nmain" });
    expect(calls).toHaveLength(1);
    // Free again afterwards.
    expect((await request(bridge, { op: "check", question_id: 7 })).ok).toBe(true);
  });

  test("the bridge fills the ticket ID and refuses calls without a running ticket", async () => {
    const { bridge, calls } = await makeBridge(() => ({ question_id: 3, answer: null }));
    expect(await request(bridge, { op: "ask", question: "q?" })).toEqual({ ok: false, error: "no ticket is running in this session" });
    bridge.startJob({ ticketId: "t-42", timeoutSeconds: 3600 });
    await request(bridge, { op: "ask", question: "  q?  ", ticket_id: "other" });
    expect(calls[0]).toMatchObject({ op: "ask", ticketId: "t-42", question: "q?" });
    await request(bridge, { op: "check", question_id: "3" });
    expect(calls[1]).toMatchObject({ op: "check", questionId: "3" });
    for (const bad of [{ op: "ask" }, { op: "ask", question: " " }, { op: "check", question_id: "../x" },
      { op: "check", question_id: -1 }, { op: "nope" }, { op: "ask", question: "q", wait_seconds: -1 },
      { op: "ask", question: "q", wait_seconds: "5" }]) {
      expect((await request(bridge, bad)).ok).toBe(false);
    }
    expect(calls).toHaveLength(2);
  });

  test("the wait budget: default 300 s, at most 900 s, the per-ticket total and the deadline", async () => {
    let clock = 1_000_000;
    // The fake master spends the whole granted wait without answering.
    const { bridge, calls } = await makeBridge(call => { clock += call.wait * 1000; return { question_id: calls.length, answer: null }; },
      () => clock);
    const waits = () => calls.map(call => call.wait);
    // 3 h ticket: total min(30 min, 1 h) = 1800 s.
    bridge.startJob({ ticketId: "t-1", timeoutSeconds: 3 * 3600 });
    await request(bridge, { op: "ask", question: "a" });
    await request(bridge, { op: "check", question_id: 1, wait_seconds: 5000 });
    await request(bridge, { op: "check", question_id: 1, wait_seconds: 900 });
    await request(bridge, { op: "check", question_id: 1, wait_seconds: 900 });
    expect(waits()).toEqual([300, 900, 600, 0]);

    // 30 min ticket: total 600 s, then the deadline (start + 30 min - 5 min) caps it.
    calls.length = 0;
    clock = 2_000_000;
    bridge.startJob({ ticketId: "t-2", timeoutSeconds: 1800 });
    await request(bridge, { op: "ask", question: "a", wait_seconds: 120 });
    await request(bridge, { op: "check", question_id: 1, wait_seconds: 900 });
    await request(bridge, { op: "check", question_id: 1 });
    expect(waits()).toEqual([120, 480, 0]);

    // Started 21 min ago on a 30 min timeout: 4 min until deadline - 5 min.
    calls.length = 0;
    clock = 3_000_000;
    bridge.startJob({ ticketId: "t-3", timeoutSeconds: 1800, startedAt: clock - 21 * 60_000 });
    await request(bridge, { op: "ask", question: "a", wait_seconds: 900 });
    expect(waits()).toEqual([240]);
    // Past deadline - 5 min: the question is still recorded, with no wait.
    clock += 10 * 60_000;
    await request(bridge, { op: "ask", question: "b" });
    expect(waits()).toEqual([240, 0]);

    // Only the time actually spent counts: an early answer leaves the budget.
    calls.length = 0;
    const quick = await makeBridge(() => ({ question_id: 9, answer: "ok" }), () => clock);
    quick.bridge.startJob({ ticketId: "t-4", timeoutSeconds: 900 });
    for (let i = 0; i < 3; i++) await request(quick.bridge, { op: "check", question_id: 9 });
    expect(quick.calls.map(call => call.wait)).toEqual([300, 300, 300]);
  });

  test("no answer within the wait gives the fixed timeout text", async () => {
    const { bridge } = await makeBridge(() => ({ question_id: 12, answer: null }));
    bridge.startJob({ ticketId: "t-1", timeoutSeconds: 3600 });
    const response = await request(bridge, { op: "ask", question: "q?", wait_seconds: 0 });
    expect(response).toEqual({ ok: true, answered: false, question_id: "12", text: timeoutText("12") });
    expect(timeoutText("12")).toBe("No answer yet from the coordinator that owns this ticket (question 12). Proceed conservatively: take the "
      + "reversible, in-scope option, and report the question and your choice in your final result. A later "
      + "answer will arrive as a message.");
  });

  test("a callback that outlives its wait is abandoned: check gets the timeout text", async () => {
    const { bridge, calls } = await makeBridge(call => new Promise<AskOutcome>(() => {}));
    bridge.startJob({ ticketId: "t-1", timeoutSeconds: 3600 });
    const started = Date.now();
    const response = await request(bridge, { op: "check", question_id: "5", wait_seconds: 0 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(CALLBACK_GRACE_MS - 50);
    expect(response).toEqual({ ok: true, answered: false, question_id: "5", text: timeoutText("5") });
    expect(calls[0].signal.aborted).toBe(true);
  }, 15000);

  test("close() wakes a waiting call with the stop text and aborts the callback", async () => {
    const { bridge, calls } = await makeBridge(() => new Promise<AskOutcome>(() => {}));
    bridge.startJob({ ticketId: "t-1", timeoutSeconds: 3600 });
    const waiting = request(bridge, { op: "ask", question: "q?", wait_seconds: 900 });
    await waitFor(() => calls.length > 0, "the broker callback to start", { intervalMs: 5 });
    await bridge.close();
    expect(await waiting).toEqual({ ok: false, error: STOP_TEXT });
    expect(calls[0].signal.aborted).toBe(true);
    expect(existsSync(bridge.dir)).toBe(false);
  });

  test("close() ends within its bound when a peer never closes its connection; a waiting call still gets the stop text", async () => {
    const { bridge, calls } = await makeBridge(() => new Promise<AskOutcome>(() => {}));
    bridge.startJob({ ticketId: "t-1", timeoutSeconds: 3600 });
    // Two peers that never end their side (half-open allowed): one idle with half a frame, one waiting for an answer.
    const open = (path: string) => new Promise<Socket>(resolve => {
      const socket = createConnection({ path, allowHalfOpen: true }, () => resolve(socket));
      socket.on("error", () => {});
    });
    const idle = await open(bridge.socketPath);
    const waiting = await open(bridge.socketPath);
    const peers = [idle, waiting];
    try {
      // The bridge ends each connection (the peer reads its end) and drops it.
      const closed = peers.map(peer => new Promise<void>(resolve => peer.once("end", () => resolve())));
      idle.write('{"nonce":');
      let received = "";
      waiting.on("data", chunk => { received += chunk.toString(); });
      waiting.write(JSON.stringify({ nonce: bridge.nonce, op: "ask", question: "q?", wait_seconds: 900 }) + "\n");
      await waitFor(() => calls.length > 0, "the broker callback to start", { intervalMs: 5 });
      const started = performance.now();
      const outcome = await Promise.race([bridge.close().then(() => "closed"), Bun.sleep(CLOSE_GRACE_MS + 4000).then(() => "stalled")]);
      expect(outcome).toBe("closed");
      expect(performance.now() - started).toBeLessThan(CLOSE_GRACE_MS + 1000);
      expect(JSON.parse(received.split("\n")[0])).toEqual({ ok: false, error: STOP_TEXT });
      // The bridge dropped both connections and removed its directory.
      await Promise.all(closed);
      expect(existsSync(bridge.dir)).toBe(false);
    } finally {
      for (const peer of peers) peer.destroy();
    }
  }, 15000);

  test("endJob() wakes a waiting call too", async () => {
    const { bridge, calls } = await makeBridge(() => new Promise<AskOutcome>(() => {}));
    bridge.startJob({ ticketId: "t-1", timeoutSeconds: 3600 });
    const waiting = request(bridge, { op: "ask", question: "q?" });
    await waitFor(() => calls.length > 0, "the broker callback to start", { intervalMs: 5 });
    bridge.endJob();
    expect(await waiting).toEqual({ ok: false, error: STOP_TEXT });
  });

  test("a callback error is reported without detail beyond 200 characters", async () => {
    const { bridge } = await makeBridge(() => { throw new Error("broker said no " + "z".repeat(500)); });
    bridge.startJob({ ticketId: "t-1", timeoutSeconds: 3600 });
    const response = await request(bridge, { op: "ask", question: "q?" });
    expect(response.ok).toBe(false);
    expect(String(response.error)).toStartWith("could not reach the coordinator that owns this ticket: broker said no");
    expect(String(response.error).length).toBeLessThanOrEqual("could not reach the coordinator that owns this ticket: ".length + 200);
  });

  test("invalid session names are refused", () => {
    for (const session of ["", "..", "a/b", ".hidden"]) {
      expect(() => new AskBridge({ stateDir: tmpdir(), session, ask: async () => ({ question_id: 1, answer: null }),
        check: async () => ({ question_id: 1, answer: null }) })).toThrow();
    }
  });
});

describe("ask relay", () => {
  test("null waits use the same default as an omitted wait through the relay", async () => {
    const { bridge, calls } = await makeBridge(() => ({ question_id: 12, answer: "use main" }));
    bridge.startJob({ ticketId: "t-1", timeoutSeconds: 3600 });
    const call = (name: string, args: Record<string, unknown>) =>
      handleMessage({ socket: bridge.socketPath, nonce: bridge.nonce }, {
        jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
      });
    const ask = { question: "which branch?" };
    const check = { question_id: 12 };
    expect(await call("ask_master", { ...ask, wait_seconds: null })).toEqual(await call("ask_master", ask));
    expect(await call("check_answer", { ...check, wait_seconds: null })).toEqual(await call("check_answer", check));
    expect(calls.map(entry => entry.wait)).toEqual([300, 300, 300, 300]);
  });

  /** Spawn the relay and speak newline-delimited JSON-RPC to it. */
  function spawnRelay(env: Record<string, string>) {
    const child = Bun.spawn(["bun", join(import.meta.dir, "ask-relay.ts")], {
      stdin: "pipe", stdout: "pipe", stderr: "inherit",
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env },
    });
    const reader = child.stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const send = (message: unknown) => { child.stdin.write(JSON.stringify(message) + "\n"); child.stdin.flush(); };
    const next = async (): Promise<Record<string, any>> => {
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline >= 0) { const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1); return JSON.parse(line); }
        const { value, done } = await reader.read();
        if (done) throw new Error("relay exited");
        buffer += decoder.decode(value, { stream: true });
      }
    };
    const rpc = async (id: number, method: string, params?: unknown) => { send({ jsonrpc: "2.0", id, method, params }); return next(); };
    return { child, send, next, rpc };
  }

  test("end to end: handshake, tools/list, ask_master answered by the fake callback", async () => {
    const { bridge, calls } = await makeBridge(call => ({ question_id: 31, answer: `use main for ${call.question}` }));
    bridge.startJob({ ticketId: "t-9", timeoutSeconds: 3600 });
    const relay = spawnRelay(bridge.env());
    try {
      const init = await relay.rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {},
        clientInfo: { name: "test", version: "0" } });
      expect(init.result.protocolVersion).toBe("2025-06-18");
      expect(init.result.capabilities.tools).toBeDefined();
      relay.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      const list = await relay.rpc(2, "tools/list");
      expect(list.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["ask_master", "check_answer"]);
      for (const tool of list.result.tools) expect(tool.inputSchema.properties.wait_seconds.type).toEqual(["integer", "null"]);
      expect(list.result.tools[0].description).toBe(ASK_MASTER_DESCRIPTION);
      expect(ASK_MASTER_DESCRIPTION).toBe("Ask the coordinator that owns this ticket one specific blocking question about it; not for status or permission outside scope.");

      const call = await relay.rpc(3, "tools/call", { name: "ask_master", arguments: { question: "which branch?", wait_seconds: 60 } });
      expect(call.result.isError).toBeUndefined();
      expect(call.result.content[0].text).toBe("Answer from the coordinator that owns this ticket (question 31):\nuse main for which branch?");
      expect(call.result.structuredContent).toBeUndefined();
      expect(calls[0]).toMatchObject({ op: "ask", ticketId: "t-9", question: "which branch?", wait: 60 });

      const unknown = await relay.rpc(4, "tools/call", { name: "assign_task", arguments: {} });
      expect(unknown.error.code).toBe(-32602);
      expect((await relay.rpc(5, "nope")).error.code).toBe(-32601);
    } finally {
      relay.child.stdin.end();
      await relay.child.exited;
    }
  });

  test("unknown tool arguments (agy's toolSummary) are ignored: the call works and only known fields reach the bridge", async () => {
    // A stand-in bridge that records each raw request line and answers it.
    const stateDir = mkdtempSync(join(tmpdir(), "ask-"));
    dirs.push(stateDir);
    const socket = join(stateDir, "s");
    const lines: Record<string, unknown>[] = [];
    const server = createServer(connection => {
      let buffer = "";
      connection.on("data", chunk => {
        buffer += chunk.toString();
        const newline = buffer.indexOf("\n");
        if (newline < 0) return;
        const line = JSON.parse(buffer.slice(0, newline));
        lines.push(line);
        connection.end(JSON.stringify({ ok: true, answered: true, question_id: "5", text: `answer to ${line.op}` }) + "\n");
      });
    });
    await new Promise<void>(resolve => server.listen(socket, resolve));
    const relay = spawnRelay({ TICKET_ASK_SOCKET: socket, TICKET_ASK_NONCE: "n".repeat(32) });
    try {
      await relay.rpc(1, "initialize", { protocolVersion: "2025-06-18" });
      const asked = await relay.rpc(2, "tools/call", { name: "ask_master",
        arguments: { question: "which branch?", wait_seconds: 30, toolSummary: "Asking master", other: { nested: true } } });
      expect(asked.result).toEqual({ content: [{ type: "text", text: "answer to ask" }] });
      const checked = await relay.rpc(3, "tools/call", { name: "check_answer", arguments: { question_id: 5, toolSummary: "Checking" } });
      expect(checked.result.isError).toBeUndefined();
      expect(checked.result.content[0].text).toBe("answer to check");
      expect(lines).toEqual([
        { op: "ask", question: "which branch?", wait_seconds: 30, nonce: "n".repeat(32) },
        { op: "check", question_id: 5, nonce: "n".repeat(32) },
      ]);
    } finally {
      relay.child.stdin.end();
      await relay.child.exited;
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  test("a bridge refusal is a tool error, and a relay with a wrong nonce is refused", async () => {
    const { bridge, calls } = await makeBridge(() => ({ question_id: 2, answer: null }));
    bridge.startJob({ ticketId: "t-9", timeoutSeconds: 3600 });
    const relay = spawnRelay({ TICKET_ASK_SOCKET: bridge.socketPath, TICKET_ASK_NONCE: "0".repeat(32) });
    try {
      await relay.rpc(1, "initialize", { protocolVersion: "2025-11-25" });
      const call = await relay.rpc(2, "tools/call", { name: "check_answer", arguments: { question_id: 2 } });
      expect(call.result).toEqual({ content: [{ type: "text", text: "refused: wrong or missing nonce" }], isError: true });
      expect(calls).toHaveLength(0);
    } finally {
      relay.child.stdin.end();
      await relay.child.exited;
    }
    const unconfigured = spawnRelay({});
    try {
      const call = await unconfigured.rpc(1, "tools/call", { name: "ask_master", arguments: { question: "q" } });
      expect(call.result.isError).toBe(true);
    } finally {
      unconfigured.child.stdin.end();
      await unconfigured.child.exited;
    }
  });
});

describe("AskCore (socket-less, for App Server dynamic tools)", () => {
  test("applies the same budget and texts without a socket", async () => {
    const { calls, callbacks } = fakeCallbacks(call => ({ question_id: 5, answer: call.op === "ask" ? null : "Yes" }));
    const core = new AskCore(callbacks);
    expect(await core.handle({ op: "ask", question: "q" })).toEqual({ ok: false, error: "no ticket is running in this session" });
    // A Codex ticket of 30 minutes: at most 10 minutes of waiting in total.
    core.startJob({ ticketId: "t-1", timeoutSeconds: 1800 });
    expect(await core.handle({ op: "ask", question: " q ", wait_seconds: 900 }))
      .toEqual({ ok: true, answered: false, question_id: "5", text: timeoutText("5") });
    expect(calls[0]).toMatchObject({ op: "ask", ticketId: "t-1", question: "q", wait: 600 });
    expect(await core.handle({ op: "check", question_id: 5 })).toEqual({ ok: true, answered: true, question_id: "5",
      text: "Answer from the coordinator that owns this ticket (question 5):\nYes" });
    core.shut();
    expect(await core.handle({ op: "check", question_id: 5 })).toEqual({ ok: false, error: STOP_TEXT });
  });

  test("endJob() answers a waiting call with the stop text", async () => {
    const { calls, callbacks } = fakeCallbacks(call => new Promise(resolve => call.signal.addEventListener("abort",
      () => resolve({ question_id: 1, answer: null }))));
    const core = new AskCore(callbacks);
    core.startJob({ ticketId: "t-1", timeoutSeconds: 3600 });
    const pending = core.handle({ op: "ask", question: "q", wait_seconds: 60 });
    await waitFor(() => calls.length > 0, "the ask callback to start");
    core.endJob();
    expect(await pending).toEqual({ ok: false, error: STOP_TEXT });
  });

  test("toolRequest takes only the tool's own arguments", () => {
    expect(toolRequest("ask_master", { question: "q", wait_seconds: 5, extra: "x", nonce: "n" }))
      .toEqual({ op: "ask", question: "q", wait_seconds: 5 });
    expect(toolRequest("check_answer", { question_id: 3, op: "ask" })).toEqual({ op: "check", question_id: 3 });
    expect(toolRequest("shell", { command: "ls" })).toBeNull();
  });

  test("an AskBridge closes its socket even after shut()", async () => {
    const { bridge } = await makeBridge(() => ({ question_id: 1, answer: null }));
    bridge.shut();
    await bridge.close();
    expect(existsSync(bridge.socketPath)).toBe(false);
  });
});

describe("the relay's per-call timeout", () => {
  test("960000 ms: the longest wait (900 s) plus the 60 s margin; no computed wait (plus the callback grace) reaches it", async () => {
    expect(MAX_WAIT_SECONDS).toBe(900);
    expect(RELAY_TIMEOUT_MS).toBe(960_000);
    expect(RELAY_TIMEOUT_MS).toBeGreaterThanOrEqual(1000);
    const limit = RELAY_TIMEOUT_MS / 1000 - RELAY_MARGIN_SECONDS;
    const { calls, callbacks } = fakeCallbacks(() => ({ question_id: 1, answer: "a" }));
    let now = 1_000_000;
    const core = new AskCore({ ...callbacks, now: () => now });
    for (const timeoutSeconds of [1, 60, 600, 1800, 2700, 7200, 86_400, 10_000_000]) {
      for (const wait of [undefined, 0, 1, 299, 300, 600, 899, 900, 901, 960, 5000, 1e9]) {
        now += 10_000_000_000; // a fresh deadline each time
        core.startJob({ ticketId: `t-${timeoutSeconds}-${wait}`, timeoutSeconds, startedAt: now });
        const response = await core.handle({ op: "ask", question: "q", ...(wait === undefined ? {} : { wait_seconds: wait }) });
        expect(response.ok).toBe(true);
        const given = calls.at(-1)!.wait;
        expect(Number.isInteger(given) && given >= 0).toBe(true);
        expect(given).toBeLessThanOrEqual(limit);
        expect(given + CALLBACK_GRACE_MS / 1000).toBeLessThan(RELAY_TIMEOUT_MS / 1000);
      }
    }
  });
});

describe("AskDesk: the broker contract (reply, answer pushes, question_delivered)", () => {
  type Reported = { question_id: number | string; how: DeliveredHow };
  function makeDesk(options: { reply?: (payload: Record<string, unknown>) => Record<string, unknown> | Promise<Record<string, unknown>>;
    inject?: (ticket: string, text: string, signal?: AbortSignal) => boolean | Promise<boolean>;
    delivered?: (payload: Reported) => Promise<unknown> } = {}) {
    const asked: Record<string, unknown>[] = [];
    const reported: Reported[] = [];
    const injected: [string, string][] = [];
    const logs: string[] = [];
    let next = 41;
    const desk = new AskDesk({
      askMaster: async payload => {
        asked.push(payload);
        return options.reply ? options.reply(payload) : { question_id: ++next, ticket_id: payload.ticket_id,
          wait_until: new Date(Date.now() + payload.wait_seconds * 1000).toISOString(), master: "notified" };
      },
      delivered: payload => { reported.push(payload); return options.delivered ? options.delivered(payload) : Promise.resolve({}); },
      inject: (ticket, text, signal) => { injected.push([ticket, text]); return options.inject ? options.inject(ticket, text, signal) : true; },
      log: message => logs.push(message),
    });
    const core = new AskCore(desk.callbacks);
    const start = (ticket = "t-1") => { desk.begin(ticket); core.startJob({ ticketId: ticket, timeoutSeconds: 3600 }); };
    return { desk, core, start, asked, reported, injected, logs };
  }
  const push = (desk: AskDesk, question_id: number, body: string, ticket_id = "t-1") => desk.answer({ kind: "answer", question_id, ticket_id, body });
  // The fake report settles in microtasks. A turn of the event loop lets its finally handler complete.
  const reportSettled = () => new Promise<void>(resolve => setImmediate(resolve));

  test("live: the push resolves the waiting call; reported once, with the numeric question_id; a replay is ignored", async () => {
    const { desk, core, start, asked, reported, injected } = makeDesk();
    start();
    const pending = core.handle({ op: "ask", question: "which branch?", wait_seconds: 30 });
    await waitFor(() => asked.length > 0, "the ask to reach the desk");
    expect(asked).toEqual([{ ticket_id: "t-1", body: "which branch?", wait_seconds: 30 }]);
    await push(desk, 42, "main");
    expect(await pending).toEqual({ ok: true, answered: true, question_id: "42", text: "Answer from the coordinator that owns this ticket (question 42):\nmain" });
    await push(desk, 42, "main");
    expect(reported).toEqual([{ question_id: 42, how: "live" }]);
    expect(desk.deliveredHow("42")).toBe("live");
    expect(injected).toEqual([]);
    // check_answer on it later reads the known answer and reports nothing more.
    expect((await core.handle({ op: "check", question_id: 42 })).ok).toBe(true);
    expect(reported).toHaveLength(1);
  });

  test("master unavailable: no wait, the fixed text with the note at once; a later answer is injected (late)", async () => {
    const note = "Master cannot receive questions right now; do not wait.";
    const { desk, core, start, reported, injected } = makeDesk({ reply: payload => ({ question_id: 7, ticket_id: payload.ticket_id,
      wait_until: new Date(Date.now() + 900_000).toISOString(), master: "unavailable", note }) });
    start();
    const started = performance.now();
    expect(await core.handle({ op: "ask", question: "q", wait_seconds: 900 }))
      .toEqual({ ok: true, answered: false, question_id: "7", text: `${timeoutText("7")}\n${note}` });
    expect(performance.now() - started).toBeLessThan(1000);
    await push(desk, 7, "later");
    expect(injected).toEqual([["t-1", lateAnswerText("7", "later")]]);
    expect(reported).toEqual([{ question_id: 7, how: "late" }]);
    // A replay of the late answer is not injected again.
    await push(desk, 7, "later");
    expect(injected).toHaveLength(1);
  });

  test("late but the session cannot take it: attached; after the ticket ended: attached; held for its reply: live", async () => {
    let take = false;
    const { desk, core, start, reported, injected } = makeDesk({ inject: () => take });
    start();
    expect((await core.handle({ op: "ask", question: "q", wait_seconds: 0 })).ok).toBe(true);
    await push(desk, 42, "too late");
    expect(injected).toHaveLength(1);
    // An answer pushed before ask_master's reply comes back is held, then returned by the call (live).
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const held = makeDesk({ reply: async payload => { await gate; return { question_id: 9, ticket_id: payload.ticket_id,
      wait_until: new Date(Date.now() + 60_000).toISOString(), master: "notified" }; } });
    held.start();
    const pending = held.core.handle({ op: "ask", question: "q", wait_seconds: 60 });
    await waitFor(() => held.asked.length > 0, "the held ask to reach the desk");
    await push(held.desk, 9, "early");
    release();
    expect(await pending).toMatchObject({ ok: true, answered: true, text: "Answer from the coordinator that owns this ticket (question 9):\nearly" });
    expect(held.reported).toEqual([{ question_id: 9, how: "live" }]);
    // Ended: nothing injected, attached; another ticket's answer: attached too.
    desk.end();
    core.endJob();
    take = true;
    await push(desk, 50, "after the end");
    await push(desk, 51, "other ticket", "t-2");
    expect(injected).toHaveLength(1);
    expect(reported).toEqual([{ question_id: 42, how: "attached" }, { question_id: 50, how: "attached" }, { question_id: 51, how: "attached" }]);
  });

  test("one delivery per question: check_answer takes a late answer still queued (live) and the queued prompt is dropped", async () => {
    // As the agy worker queues a late answer as the next prompt: pending until it is sent, dropped on abort.
    const queue: { text: string; sent: (ok: boolean) => void }[] = [];
    const { desk, core, start, reported, injected, logs } = makeDesk({ inject: (_ticket, text, signal) => new Promise<boolean>(resolve => {
      const item = { text, sent: resolve };
      queue.push(item);
      signal?.addEventListener("abort", () => {
        const at = queue.indexOf(item);
        if (at >= 0) { queue.splice(at, 1); resolve(false); }
      }, { once: true });
    }) });
    start();
    expect((await core.handle({ op: "ask", question: "q", wait_seconds: 0 })).ok).toBe(true);
    const pushed = push(desk, 42, "use main");
    await waitFor(() => queue.length > 0, "the first late answer to enter the prompt queue");
    expect(injected).toHaveLength(1);
    expect(queue).toHaveLength(1);
    expect(reported).toEqual([]);
    expect(await core.handle({ op: "check", question_id: 42, wait_seconds: 0 }))
      .toEqual({ ok: true, answered: true, question_id: "42", text: "Answer from the coordinator that owns this ticket (question 42):\nuse main" });
    await pushed;
    expect(queue).toEqual([]);
    expect(reported).toEqual([{ question_id: 42, how: "live" }]);
    expect(logs).toContain("Ticket t-1: the queued late answer to question 42 was dropped: check_answer returned it live");
    // The other order: the late prompt was sent first; check_answer still reads it, and the report stays late.
    await push(desk, 42, "use main");
    expect((await core.handle({ op: "ask", question: "q2", wait_seconds: 0 })).ok).toBe(true);
    const second = push(desk, 43, "use dev");
    await waitFor(() => queue.length > 0, "the second late answer to enter the prompt queue");
    queue.shift()!.sent(true);
    await second;
    expect((await core.handle({ op: "check", question_id: 43, wait_seconds: 0 })).ok).toBe(true);
    expect(reported).toEqual([{ question_id: 42, how: "live" }, { question_id: 43, how: "late" }]);
    expect(injected).toHaveLength(2);
  });

  test("an answer held for a reply that never registers it is attached when the ticket ends", async () => {
    const { desk, start, reported } = makeDesk();
    start();
    await push(desk, 77, "unclaimed");
    expect(reported).toEqual([]);
    desk.end();
    expect(reported).toEqual([{ question_id: 77, how: "attached" }]);
  });

  test("a report the broker did not take goes again on the replay (never the injection); a 4xx is final", async () => {
    let fail: unknown = new Error("Broker returned HTTP 503");
    const { desk, core, start, reported, injected } = makeDesk({ delivered: () => fail ? Promise.reject(fail) : Promise.resolve({}) });
    start();
    expect((await core.handle({ op: "ask", question: "q", wait_seconds: 0 })).ok).toBe(true);
    await push(desk, 42, "late");
    await reportSettled();
    expect(reported).toEqual([{ question_id: 42, how: "late" }]);
    fail = undefined;
    await push(desk, 42, "late");
    await reportSettled();
    expect(reported).toEqual([{ question_id: 42, how: "late" }, { question_id: 42, how: "late" }]);
    await push(desk, 42, "late");
    await reportSettled();
    expect(reported).toHaveLength(2);
    expect(injected).toHaveLength(1);
    // 404 (not the caller's question): final, not sent again.
    fail = Object.assign(new Error("Question not found"), { status: 404 });
    await push(desk, 60, "x", "t-9");
    await reportSettled();
    await push(desk, 60, "x", "t-9");
    await reportSettled();
    expect(reported.filter(entry => entry.question_id === 60)).toHaveLength(1);
  });

  test("a refusal is 'could not ask the coordinator that owns this ticket: <message>' and is not retried; 429 carries retry_after", async () => {
    const refusals: [number, string, string][] = [
      [409, JSON.stringify({ error: "ticket t-1 already has an open question", question_id: 3 }), "could not ask the coordinator that owns this ticket: ticket t-1 already has an open question"],
      [403, JSON.stringify({ error: "Worker only" }), "could not ask the coordinator that owns this ticket: Worker only"],
      [404, JSON.stringify({ error: "Ticket not found" }), "could not ask the coordinator that owns this ticket: Ticket not found"],
      [429, JSON.stringify({ error: "ask_master: at most 12 questions per hour; try again in 99 s", retry_after: 99 }),
        "could not ask the coordinator that owns this ticket: ask_master: at most 12 questions per hour; try again in 99 s"],
      [429, JSON.stringify({ error: "slow down", retry_after: 5 }), "could not ask the coordinator that owns this ticket: slow down (retry after 5 s)"],
      [409, "not json", "could not ask the coordinator that owns this ticket: the broker answered HTTP 409"],
    ];
    for (const [status, text, expected] of refusals) {
      const refusal = askRefusal(status, text)!;
      expect(refusal).toBeInstanceOf(AskRefused);
      const { core, start, asked } = makeDesk({ reply: () => { throw refusal; } });
      start();
      expect(await core.handle({ op: "ask", question: "q", wait_seconds: 30 })).toEqual({ ok: false, error: expected });
      expect(asked).toHaveLength(1);
    }
    expect(askRefusal(429, JSON.stringify({ error: "x", retry_after: 7 }))!.retryAfter).toBe(7);
    expect(askRefusal(500, "{}")).toBeUndefined();
    expect(askRefusal(401, "{}")).toBeUndefined();
    // Any other failure stays "could not reach master".
    const { core, start } = makeDesk({ reply: () => { throw new Error("Broker returned HTTP 502"); } });
    start();
    expect(await core.handle({ op: "ask", question: "q" })).toEqual({ ok: false, error: "could not reach the coordinator that owns this ticket: Broker returned HTTP 502" });
  });

  test("the question limit is the broker's 2000 characters (code points); a longer one is refused without a broker call", async () => {
    expect(QUESTION_LIMIT).toBe(2000);
    expect(QUESTION_LIMIT).toBe(QUESTION_BODY_MAX);
    expect(QUESTION_MAX).toBe(QUESTION_LIMIT);
    expect(TOOLS.find(tool => tool.name === "ask_master")!.inputSchema.properties.question).toMatchObject({ maxLength: 2000 });
    const { core, desk, start, asked } = makeDesk();
    start();
    const error = { ok: false as const, error: "question is longer than 2000 characters" };
    expect(await core.handle({ op: "ask", question: "x".repeat(2001), wait_seconds: 0 })).toEqual(error);
    // Counted in code points, as the broker counts: 2001 emoji are refused, 2000 (4000 UTF-16 units) are not.
    expect(await core.handle({ op: "ask", question: "\u{1F600}".repeat(2001), wait_seconds: 0 })).toEqual(error);
    expect(asked).toHaveLength(0);
    // AskDesk refuses it too (a caller that skips AskCore): a refusal, still no broker call.
    const signal = new AbortController().signal;
    await expect(desk.callbacks.ask("t-1", "x".repeat(2001), 0, signal)).rejects.toThrow("question is longer than 2000 characters");
    expect(asked).toHaveLength(0);
    expect((await core.handle({ op: "ask", question: "x".repeat(2000), wait_seconds: 0 })).ok).toBe(true);
    expect((await core.handle({ op: "ask", question: "\u{1F600}".repeat(2000), wait_seconds: 0 })).ok).toBe(true);
    expect(asked.map(payload => [...String(payload.body)].length)).toEqual([2000, 2000]);
  });
});
