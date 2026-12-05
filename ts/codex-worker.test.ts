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

describe("broker text validation", () => {
  const missingFinalResponse = /^Codex completed turn \S+ in thread \S+ without a final response\.$/;

  function validateText(tool: string, body: Record<string, unknown>) {
    try {
      if (tool === "finish_task") requiredText(body, "result", 12000);
      if (tool === "reply") requiredText(body, "body", MESSAGE_MAX);
    } catch (error) {
      if (!(error instanceof RequestError)) throw error;
      return { status: error.status, json: { error: error.message } };
    }
  }

  async function finishResult(answer: string, expected: string | RegExp, status: "done" | "failed" = "done") {
    const { broker, start } = setup(answer);
    broker.handler = validateText;
    start();
    await broker.connected();
    broker.assign("B", "result", "quick");
    const { body } = await broker.call("finish_task");
    expect(broker.tickets.get("result")?.status).toBe(status);
    expect(body.result).toEqual(typeof expected === "string" ? expected : expect.stringMatching(expected));
  }

  test("finishes a result containing NUL and lone surrogates", async () => {
    await finishResult(" \0 a\uD800\0\uDC00z \0 ", "a\uFFFD\uFFFDz");
  }, 30000);

  test("preserves emoji at the code-point cap after removing NUL", async () => {
    const atCap = "x".repeat(11999) + "😀";
    await finishResult(atCap + "!", atCap);
    await finishResult("\0" + atCap + "!", atCap);
  }, 30000);

  test("preserves the production bytes for clean text and its NUL-padded equivalent", async () => {
    const clean = " \n Café e\u0301 😀\t\n line \r\n ";
    const production = Array.from(clean.trim()).slice(0, 12000).join("");
    await finishResult(clean, production);
    await finishResult("\0" + clean + "\0", production);
  }, 30000);

  test("preserves trailing whitespace when NUL is beyond the production cap", async () => {
    const accepted = "x".repeat(11998) + "\n ";
    await finishResult(accepted + "\0", accepted);
  }, 30000);

  test("sanitizes and recaps a result when NUL is within the production cap", async () => {
    const prefix = "x".repeat(11998);
    await finishResult(prefix + "\0😀yz", prefix + "😀y");
  }, 30000);

  test("fails a ticket without a final response when removing NUL leaves an empty answer", async () => {
    await finishResult(" \0 ", missingFinalResponse, "failed");
  }, 30000);

  const replyAtCap = " " + "x".repeat(MESSAGE_MAX - 3) + "😀 ";
  for (const [name, answer, expected] of [
    ["sanitizes an idle reply", " \0 Hello\uD800 😀 ", "  Hello\uFFFD 😀 "],
    ["reports a missing final response when removing NUL leaves an empty idle answer", " \0 ", expect.stringMatching(missingFinalResponse)],
    ["preserves a clean reply at the code-point cap", replyAtCap, replyAtCap],
    ["caps an oversized reply by code points after sanitizing it", "\0" + replyAtCap + "!", replyAtCap],
    ["reports a fallback for a blank capped reply", " ".repeat(MESSAGE_MAX) + "x", "(no answer)"],
  ]) {
    test(name, async () => {
      const { broker, start } = setup(answer);
      broker.handler = validateText;
      start();
      await broker.connected();
      broker.message("B", "quick");
      const { body } = await broker.call("reply");
      expect(body.body).toEqual(expected);
    }, 30000);
  }
});

describe("codex worker", () => {
  test("sends client and session headers on the WebSocket and every tool call", async () => {
    const { broker, start } = setup();
    start();
    await broker.connected();
    broker.assign("B", "t1", "quick");
    await broker.call("finish_task");
    const ws = broker.connections[0].headers;
    expect(ws["x-ticket-client"]).toBe("codex-worker");
    expect(ws["x-ticket-session"]).toMatch(uuid);
    expect(ws.authorization).toBe("Bearer test-token-B");
    expect(broker.calls.length).toBeGreaterThanOrEqual(2);
    for (const call of broker.calls) {
      expect(call.headers["x-ticket-client"]).toBe("codex-worker");
      expect(call.headers["x-ticket-session"]).toBe(ws["x-ticket-session"]);
    }
  }, 30000);

  test("starts a fresh thread for each ticket within one App Server process", async () => {
    const { broker, dir, requests, start } = setup();
    mkdirSync(join(dir, "state"));
    writeFileSync(join(dir, "state", "B.thread"), "legacy-thread\n");
    start();
    await broker.connected();
    for (const id of ["t1", "t2", "t3"]) broker.assign("B", id, "quick");
    await broker.call("finish_task", call => call.body.id === "t3");
    const finished = broker.calls.filter(call => call.tool === "finish_task");
    expect(finished.map(call => [call.body.id, call.body.status, call.body.result])).toEqual([
      ["t1", "done", "Done t1"], ["t2", "done", "Done t2"], ["t3", "done", "Done t3"]]);
    expect(new Set(requests().map(entry => entry.run)).size).toBe(1);
    expect(requests("initialize")).toHaveLength(1);
    expect(requests("thread/start")).toHaveLength(3);
    expect(requests("thread/resume")).toHaveLength(0);
    const threads = requests("turn/start").map(entry => entry.params.threadId);
    expect(new Set(threads).size).toBe(3);
    expect(requests("thread/unsubscribe").map(entry => entry.params.threadId)).toEqual(threads);
    expect(existsSync(join(dir, "state", "B.thread"))).toBe(false);
  }, 30000);

  test("resumes the saved thread on the next start instead of creating one", async () => {
    const { broker, requests, start } = setup();
    const first = start(30, { args: ["--reuse-thread"] });
    await broker.connected();
    broker.assign("B", "t1", "quick");
    await broker.call("finish_task");
    first.worker.kill("SIGTERM");
    expect(await first.worker.exited).toBe(0);
    const thread = `thread-${requests("thread/start")[0].run}`;

    start(30, { args: ["--reuse-thread"] });
    await broker.until(() => broker.connections.length === 1, 15000, "a reconnect");
    broker.assign("B", "t2", "quick");
    await broker.call("finish_task", call => call.body.id === "t2");
    expect(requests("thread/start")).toHaveLength(1);
    const resumed = requests("thread/resume");
    expect(resumed).toHaveLength(1);
    expect(resumed[0].params.threadId).toBe(thread);
    expect(requests("turn/start").at(-1)!.params.threadId).toBe(thread);
  }, 30000);

  test("exits non-zero when the saved thread cannot be resumed", async () => {
    const { dir, requests, start } = setup();
    mkdirSync(join(dir, "state"));
    writeFileSync(join(dir, "state", "B.thread"), "thread-gone\n");
    const { worker, stderr } = start(30, { args: ["--reuse-thread"] });
    expect(await worker.exited).not.toBe(0);
    expect(await stderr()).toContain("Cannot resume Codex thread thread-gone");
    expect(requests("thread/start")).toHaveLength(0);
  }, 30000);
});

describe("codex worker role check (GET /v1/me)", () => {
  test("refuses to start when the broker says this key is the coordinator", async () => {
    const { broker, start } = setup();
    broker.me = { json: { actor: "B", coordinator: "B", label: "master", role: "coordinator" } };
    const { worker, stderr } = start();
    expect(await worker.exited).not.toBe(0);
    expect(await stderr()).toContain("B is the broker's coordinator; a Codex worker must run as a worker");
    expect(broker.connections).toHaveLength(0);
    expect(broker.upgrades).toHaveLength(0);
    // Only the bearer key and actor are sent: no session id, so nothing is pinned.
    expect(broker.meCalls[0]).toEqual({ authorization: "Bearer test-token-B", "x-ticket-actor": "B" });
  }, 30000);

  test("an older broker without /v1/me means coordinator A: actor A is refused, others start", async () => {
    const { broker, dir, start } = setup();
    writeFileSync(join(dir, "A.token"), "test-token-A\n");
    const refused = start(30, { args: ["--actor", "A", "--token-file", join(dir, "A.token")] });
    expect(await refused.worker.exited).not.toBe(0);
    expect(await refused.stderr()).toContain("A is the broker's coordinator");
    expect(broker.meCalls).toHaveLength(1);
    start();
    await broker.connected();
    expect(broker.connections[0].headers["x-ticket-actor"]).toBe("B");
  }, 30000);

  test("a worker named master-codex runs when master is the coordinator", async () => {
    const { broker, dir, start } = setup();
    writeFileSync(join(dir, "master-codex.token"), "test-token-mc\n");
    broker.me = { json: { actor: "master-codex", coordinator: "master", label: "master", role: "worker" } };
    start(30, { args: ["--actor", "master-codex", "--token-file", join(dir, "master-codex.token")] });
    await broker.connected();
    expect(broker.connections[0].headers["x-ticket-actor"]).toBe("master-codex");
  }, 30000);
});

describe("codex worker sandbox", () => {
  const OLD_TURN_POLICY = (cwd: string) => ({ type: "workspaceWrite", networkAccess: false, writableRoots: [cwd],
    excludeSlashTmp: true, excludeTmpdirEnvVar: true });
  const sandboxLines = (log: string) => log.split("\n").filter(line => line.includes("Codex sandbox:"));

  test("--sandbox full: danger-full-access on thread/start and on resume, dangerFullAccess on every turn/start", async () => {
    const { broker, requests, start } = setup();
    const first = start(30, { args: ["--reuse-thread", "--sandbox", "full"] });
    await broker.connected();
    broker.assign("B", "t1", "quick");
    broker.assign("B", "t2", "quick");
    await broker.call("finish_task", call => call.body.id === "t2");
    first.worker.kill("SIGTERM");
    expect(await first.worker.exited).toBe(0);
    expect(sandboxLines(await first.stderr())).toEqual(["[ticket-codex] Codex sandbox: full (danger-full-access, network on)"]);
    expect(requests("thread/start").map(entry => [entry.params.sandbox, entry.params.approvalPolicy])).toEqual([["danger-full-access", "never"]]);

    // The persistent thread is resumed with full access too.
    const second = start(30, { args: ["--reuse-thread", "--sandbox", "full"] });
    await broker.until(() => broker.connections.length === 1, 15000, "a reconnect");
    broker.assign("B", "t3", "quick");
    await broker.call("finish_task", call => call.body.id === "t3");
    const resumed = requests("thread/resume");
    expect(resumed.map(entry => [entry.params.sandbox, entry.params.approvalPolicy])).toEqual([["danger-full-access", "never"]]);
    const turns = requests("turn/start");
    expect(turns).toHaveLength(3);
    for (const turn of turns) {
      expect(turn.params.sandboxPolicy).toEqual({ type: "dangerFullAccess" });
      expect(turn.params.approvalPolicy).toBe("never");
    }
    second.worker.kill("SIGTERM");
    await second.worker.exited;
  }, 30000);

  test("TICKET_CODEX_SANDBOX=full works without the flag, and the flag wins over it", async () => {
    const fromEnv = setup();
    fromEnv.start(30, { env: { TICKET_CODEX_SANDBOX: "full" } });
    await fromEnv.broker.connected();
    fromEnv.broker.assign("B", "t1", "quick");
    await fromEnv.broker.call("finish_task");
    expect(fromEnv.requests("thread/start")[0].params.sandbox).toBe("danger-full-access");
    expect(fromEnv.requests("turn/start")[0].params.sandboxPolicy).toEqual({ type: "dangerFullAccess" });

    const flag = setup();
    flag.start(30, { args: ["--sandbox", "workspace"], env: { TICKET_CODEX_SANDBOX: "full" } });
    await flag.broker.connected();
    flag.broker.assign("B", "t1", "quick");
    await flag.broker.call("finish_task");
    expect(flag.requests("thread/start")[0].params.sandbox).toBe("workspace-write");
    expect(flag.requests("turn/start")[0].params.sandboxPolicy).toEqual(OLD_TURN_POLICY(realpathSync(flag.dir)));
  }, 30000);

  test("the default is unchanged: workspace-write on the working directory, network off", async () => {
    const { broker, dir, requests, start } = setup();
    const { worker, stderr } = start();
    await broker.connected();
    broker.assign("B", "t1", "quick");
    await broker.call("finish_task");
    const [thread] = requests("thread/start");
    expect([thread.params.sandbox, thread.params.approvalPolicy, thread.params.cwd]).toEqual(["workspace-write", "never", realpathSync(dir)]);
    expect(requests("turn/start")[0].params.sandboxPolicy).toEqual(OLD_TURN_POLICY(realpathSync(dir)));
    expect(requests("turn/start")[0].params.approvalPolicy).toBe("never");
    worker.kill("SIGTERM");
    await worker.exited;
    expect(sandboxLines(await stderr())).toEqual(["[ticket-codex] Codex sandbox: workspace (workspace-write, network off, writes the working directory)"]);
  }, 30000);

  test("workspace takes extra writable roots and network on", async () => {
    const { broker, dir, requests, start } = setup();
    const shared = join(dir, "shared.git");
    mkdirSync(shared);
    start(30, { args: ["--writable-root", shared, "--network", "on"] });
    await broker.connected();
    broker.assign("B", "t1", "quick");
    await broker.call("finish_task");
    expect(requests("turn/start")[0].params.sandboxPolicy).toEqual({ type: "workspaceWrite", networkAccess: true,
      writableRoots: [realpathSync(dir), shared], excludeSlashTmp: true, excludeTmpdirEnvVar: true });
  }, 30000);

  test("--sandbox full --network on exits 1 with a clear error, before the App Server starts", async () => {
    const { broker, requests, start } = setup();
    const { worker, stderr } = start(30, { args: ["--sandbox", "full", "--network", "on"] });
    expect(await worker.exited).toBe(1);
    expect(await stderr()).toContain("--writable-root and --network apply only to --sandbox workspace; full access already writes anywhere and has the network");
    expect(requests()).toEqual([]);
    expect(broker.upgrades).toHaveLength(0);
    const bad = setup();
    const env = bad.start(30, { env: { TICKET_CODEX_SANDBOX: "everything" } });
    expect(await env.worker.exited).toBe(1);
    const log = await env.stderr();
    expect(log).toContain("TICKET_CODEX_SANDBOX must be full or workspace");
    expect(log).not.toContain("everything");
  }, 30000);

  test("the start log has the sandbox line and no environment values", async () => {
    const { broker, start } = setup();
    const secrets = { OPENAI_API_KEY: "sk-test-sandbox-secret", TICKET_ACCOUNT: "ops-sandbox@example.com" };
    const { worker, stderr } = start(30, { env: { TICKET_CODEX_SANDBOX: "full", ...secrets } });
    await broker.connected();
    worker.kill("SIGTERM");
    await worker.exited;
    const log = await stderr();
    const [line] = sandboxLines(log);
    expect(line).toBe("[ticket-codex] Codex sandbox: full (danger-full-access, network on)");
    for (const value of Object.values(secrets)) expect(line).not.toContain(value);
    expect(log).not.toContain("sk-test-sandbox-secret");
  }, 30000);
});
