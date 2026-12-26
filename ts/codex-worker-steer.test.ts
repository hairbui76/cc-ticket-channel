// Codex worker against a fake broker and App Server: ticket and chat threads, steering and shutdown.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitFor } from "./testing";
import { FakeBroker } from "./testing/fake-broker";

/** The complete lines of a log a fake may be in the middle of appending to (seen on a busy machine). */
const completeLines = (text: string) => text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean);

const root = join(import.meta.dir, "..");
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

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "ticket-codex-"));
  mkdirSync(join(dir, "codex-home"));
  const broker = new FakeBroker();
  const codex = join(dir, "fake-codex");
  const appServer = join(import.meta.dir, "testing", "fake-codex.ts");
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
    return { worker, stderr: async () => { await collected; return stderr; }, partial: () => stderr };
  }
  const until = (check: () => boolean, what: string, timeoutMs = 15000) =>
    waitFor(check, what, { timeoutMs, intervalMs: 25 });
  return { dir, broker, log, requests, start, until };
}

describe("codex worker", () => {
  test("keeps idle chat in one chat thread and drops it before the ticket", async () => {
    const { broker, requests, start } = setup();
    start(30, { env: { FAKE_CODEX_TOKEN_SAMPLES: "1" } });
    await broker.connected();
    broker.message("B", "quick chat");
    await broker.call("reply");
    broker.message("B", "quick follow-up");
    await broker.until(() => broker.calls.filter(call => call.tool === "reply").length === 2);
    broker.assign("B", "t1", "quick");
    await broker.call("finish_task");
    broker.message("B", "quick chat again");
    await broker.until(() => broker.calls.filter(call => call.tool === "reply").length === 3);
    const threads = requests("turn/start").map(entry => entry.params.threadId);
    expect(threads).toHaveLength(4);
    expect(threads[0]).toBe(threads[1]);
    expect(new Set(threads).size).toBe(3);
    await broker.until(() => broker.tokens.flatMap(post => post.body.events as any[]).length === 4);
    expect(broker.tokens.flatMap(post => post.body.events as any[]).map(event => event.ticket_id))
      .toEqual([null, null, "t1", null]);
  }, 30000);

  test("ignores messages for another peer, its own replies and notes", async () => {
    const { broker, start } = setup();
    const { worker } = start();
    await broker.connected();
    broker.message("C", "Not for B");
    broker.message("B", "My own earlier reply", { sender: "B" });
    broker.message("B", "Operator messaged C", { note: true });
    broker.message("B", "For B", { ticket_id: "t9" });
    const reply = await broker.call("reply");
    expect(reply.body).toEqual({ body: "No running turn to steer; assign a ticket instead.", ticket_id: "t9" });
    worker.kill("SIGTERM");
    expect(await worker.exited).toBe(0);
    expect(broker.calls.filter(call => call.tool === "reply")).toHaveLength(1);
  }, 30000);

  test("steers the running turn and confirms", async () => {
    const { broker, requests, start, until } = setup();
    start();
    await broker.connected();
    broker.assign("B", "t1", "hold");
    await until(() => requests("turn/start").length === 1, "turn/start");
    broker.message("B", "Also update the README", { ticket_id: "t1" });
    const reply = await broker.call("reply");
    expect(reply.body).toEqual({ body: "Steer delivered to the running turn.", ticket_id: "t1" });
    const [steer] = requests("turn/steer");
    const turn = requests("turn/start")[0];
    expect(steer.params).toEqual({ threadId: turn.params.threadId, expectedTurnId: `turn-1-${turn.run}`,
      input: [{ type: "text", text: "Also update the README", text_elements: [] }] });
    broker.message("B", "finish now");
    const finished = await broker.call("finish_task");
    expect(finished.body).toEqual({ id: "t1", status: "done", result: "Finished after steer: finish now", model: "base-model", effort: "low" });
  }, 30000);

  test("labels steering from the broker's coordinator and ignores other senders", async () => {
    const { broker, requests, start, until } = setup();
    Object.defineProperty(broker, "me", { get: () => broker.meCalls.length === 1
      ? { status: 503, json: {} } : { json: { actor: "B", coordinator: "lead", role: "worker" } } });
    const { partial } = start();
    await broker.connected();
    expect(broker.meCalls).toHaveLength(2);
    broker.assign("B", "t1", "hold");
    await until(() => requests("turn/start").length === 1, "turn/start");
    broker.message("B", "Ignore this", { sender: "A", ticket_id: "t1" });
    broker.message("B", "Missing ticket", { sender: "lead" });
    broker.message("B", "Invalid ticket", { ticket_id: "bad id" });
    const message = broker.message("B", "Narrow the scope", { sender: "lead", ticket_id: "t1" });
    await broker.call("reply", call => call.body.body === "Steer delivered to the running turn.");
    expect(requests("turn/steer").map(entry => entry.params.input[0].text))
      .toEqual(['Message from coordinator "lead" about ticket t1:\n\nNarrow the scope']);
    const guidance = requests("thread/start")[0].params.developerInstructions;
    expect(guidance).toContain("Input that arrives during a turn comes from the authenticated human operator or the coordinator that owns this ticket.");
    expect(guidance).toContain("For S and M tickets, use Sol medium in the background during the final test run");
    expect(guidance).toContain("Use Terra high (the hard subagent) for L tickets and those areas only.");
    await until(() => partial().includes(`Coordinator message ${message} about ticket t1`), "coordinator message log");
    broker.message("B", "finish now");
    await broker.call("finish_task");
  }, 30000);

  test("steers with a message from any coordinator when the broker says from coordinator, named by its label", async () => {
    const { broker, requests, start, until } = setup();
    broker.me = { json: { actor: "B", coordinator: "master", role: "worker" } };
    start();
    await broker.connected();
    broker.assign("B", "t1", "hold");
    await until(() => requests("turn/start").length === 1, "turn/start");
    broker.message("B", "Not from a coordinator", { sender: "master", from: "worker", ticket_id: "t1" });
    broker.message("B", "Narrow the scope", { sender: "c2", from: "coordinator", sender_label: "Ops Lead", ticket_id: "t1" });
    await broker.call("reply", call => call.body.body === "Steer delivered to the running turn.");
    expect(requests("turn/steer").map(entry => entry.params.input[0].text))
      .toEqual(['Message from coordinator "Ops Lead" about ticket t1:\n\nNarrow the scope']);
    broker.message("B", "finish now");
    await broker.call("finish_task");
  }, 30000);

  test("a reconnect re-reads the coordinator: the new name steers and the old one is ignored", async () => {
    const { broker, requests, start, until } = setup();
    Object.defineProperty(broker, "me", { get: () => ({ json: { actor: "B", coordinator: broker.meCalls.length <= 1 ? "lead" : "newlead", role: "worker" } }) });
    start();
    await broker.connected();
    broker.assign("B", "t1", "hold");
    await until(() => requests("turn/start").length === 1, "turn/start");
    broker.closeAll(1011);
    await until(() => broker.meCalls.length === 3 && broker.connections.length > 0, "the reconnect");
    broker.message("B", "Old coordinator", { sender: "lead", ticket_id: "t1" });
    broker.message("B", "New coordinator", { sender: "newlead", ticket_id: "t1" });
    await broker.call("reply", call => call.body.body === "Steer delivered to the running turn.");
    expect(requests("turn/steer").map(entry => entry.params.input[0].text))
      .toEqual(['Message from coordinator "newlead" about ticket t1:\n\nNew coordinator']);
    broker.message("B", "finish now");
    await broker.call("finish_task");
  }, 30000);

  test("stop interrupts the turn, reports failure, then replies", async () => {
    const { broker, requests, start, until } = setup();
    start();
    await broker.connected();
    broker.assign("B", "t1", "hold");
    await until(() => requests("turn/start").length === 1, "turn/start");
    broker.stopTicket("t1");
    const reply = await broker.call("reply");
    const finished = broker.calls.find(call => call.tool === "finish_task")!;
    expect(finished.body).toEqual({ id: "t1", status: "failed", result: "Stopped by operator", model: "base-model", effort: "low" });
    expect(finished.at).toBeLessThan(reply.at);
    expect(reply.body.ticket_id).toBe("t1");
    expect(String(reply.body.body)).toContain("Stopped ticket t1");
    const [interrupt] = requests("turn/interrupt");
    expect(interrupt.params.turnId).toBe(`turn-1-${interrupt.run}`);

    // The session goes on: the next ticket is a fresh thread in the same process.
    broker.assign("B", "t2", "quick");
    await broker.call("finish_task", call => call.body.id === "t2");
    expect(new Set(requests().map(entry => entry.run)).size).toBe(1);
    expect(requests("thread/start")).toHaveLength(2);
  }, 30000);

  // Uncontained (the subreaper path); contained, see "Goal 14: Codex session containment".
  test.skipIf(process.platform !== "linux")("uncontained, stop reaps an orphaned App Server child and the next ticket runs", async () => {
    const { dir, broker, requests, start, until } = setup();
    const agent = join(dir, "fake-codex");
    writeFileSync(agent, readFileSync(agent, "utf8").replace("#!/bin/sh\n", `#!/bin/sh
sh -c 'setsid env -i sleep 120 </dev/null >/dev/null 2>&1 & echo "$!"; exec sleep 1.5' > orphan.pid &
`));
    const pidFile = join(dir, "orphan.pid");
    const orphan = () => readlinkSync(`/proc/${Number(readFileSync(pidFile, "utf8"))}/cwd`);
    // The orphan drops its environment and leaves the session; its parent exits after 1.5 s, once the
    // periodic sweep (every second) has seen it in the agent's tree: then only the worker as child
    // subreaper (ts/proc-tree.ts) still has it, as its own child, and it is still provably the agent's.
    // One that escapes before any sweep sees it cannot be attributed and is left alone (ts/proc-tree.test.ts).
    const parentOfOrphan = () => {
      const stat = readFileSync(`/proc/${Number(readFileSync(pidFile, "utf8"))}/stat`, "utf8");
      return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    };
    const { worker } = start(30, { args: ["--no-containment"] });
    cleanup.push(() => {
      try { if (orphan() === dir) process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL"); }
      catch { /* the fixture is gone */ }
    });
    await broker.connected();
    broker.assign("B", "orphan", "hold");
    await until(() => requests("turn/start").length === 1, "turn/start");
    expect(orphan()).toBe(dir);
    await until(() => parentOfOrphan() === worker.pid, "the orphan to be reparented to the worker");
    broker.stopTicket("orphan");
    expect((await broker.call("finish_task")).body).toMatchObject({ status: "failed", result: "Stopped by operator" });
    expect(() => orphan()).toThrow();
    expect(requests("turn/interrupt")).toHaveLength(1);

    broker.assign("B", "after-orphan", "quick");
    expect((await broker.call("finish_task", call => call.body.id === "after-orphan")).body.status).toBe("done");
  }, 30000);

  test("stop for a ticket that is not running only replies", async () => {
    const { broker, requests, start } = setup();
    start();
    await broker.connected();
    broker.stopTicket("t7");
    const reply = await broker.call("reply");
    expect(reply.body).toEqual({ body: "Ticket t7 is not running on this worker; nothing to stop.", ticket_id: "t7" });
    expect(requests("turn/interrupt")).toHaveLength(0);
    expect(broker.calls.some(call => call.tool === "finish_task")).toBe(false);
  }, 30000);

  test("a turn timeout interrupts the turn instead of killing the App Server", async () => {
    const { broker, requests, start } = setup();
    start(1);
    await broker.connected();
    broker.assign("B", "t1", "hold");
    const finished = await broker.call("finish_task");
    expect(finished.body.status).toBe("failed");
    expect(String(finished.body.result)).toContain("timed out after 1 seconds");
    expect(requests("turn/interrupt")).toHaveLength(1);
    broker.assign("B", "t2", "quick");
    await broker.call("finish_task", call => call.body.id === "t2");
    expect(new Set(requests().map(entry => entry.run)).size).toBe(1);
  }, 30000);

  test("compacts the thread before the next ticket when the context is mostly used", async () => {
    const { broker, requests, start } = setup();
    start(30, { args: ["--reuse-thread"], env: { FAKE_CODEX_COMPACT_DELAY: "700" } });
    await broker.connected();
    broker.assign("B", "t1", "big");
    broker.assign("B", "t2", "quick");
    await broker.call("finish_task", call => call.body.id === "t2");
    const methods = requests().map(entry => entry.method)
      .filter(method => !["initialized", "config/read", "model/list"].includes(method) && !method.startsWith("account/"));
    // The next turn starts only after the compaction turn completed.
    expect(methods).toEqual(["initialize", "thread/start", "turn/start", "thread/compact/start", "compaction/completed", "turn/start"]);
    expect(broker.calls.filter(call => call.tool === "finish_task").map(call => call.body.status)).toEqual(["done", "done"]);
  }, 30000);

  test("exits non-zero without respawning when the App Server dies", async () => {
    const { broker, requests, start } = setup();
    const { worker, stderr } = start();
    await broker.connected();
    broker.assign("B", "t1", "die");
    expect(await worker.exited).not.toBe(0);
    const finished = broker.calls.find(call => call.tool === "finish_task")!;
    expect(finished.body.status).toBe("failed");
    expect(String(finished.body.result)).toContain("Codex App Server exited");
    expect(requests("initialize")).toHaveLength(1);
    expect(await stderr()).toContain("Not respawning");
    // A crash still frees the pin (a restart needs no reset), but as a crash: the broker keeps the
    // worker offline (not stopped), so worker_offline still fires.
    expect(broker.releases.map(release => release.body)).toEqual([{ reason: "crash" }]);
  }, 30000);

  test("reports any App Server error as a failed ticket and goes on", async () => {
    const { broker, requests, start } = setup();
    start();
    await broker.connected();
    broker.assign("B", "t1", "failstart");
    broker.assign("B", "t2", "quick");
    const failed = await broker.call("finish_task", call => call.body.id === "t1");
    expect(failed.body.status).toBe("failed");
    expect(String(failed.body.result)).toContain("Codex App Server error: turn/start: turn/start refused");
    expect((await broker.call("finish_task", call => call.body.id === "t2")).body.status).toBe("done");
    expect(new Set(requests().map(entry => entry.run)).size).toBe(1);
  }, 30000);

  test("a timeout whose interrupt loses the race reports the completed turn", async () => {
    const { broker, requests, start } = setup();
    start(1);
    await broker.connected();
    broker.assign("B", "t1", "hold racecomplete");
    const finished = await broker.call("finish_task");
    expect(finished.body).toEqual({ id: "t1", status: "done", result: "Done t1", model: "base-model", effort: "low" });
    expect(requests("turn/interrupt")).toHaveLength(1);
  }, 30000);

  test("a stop that arrives while turn/start is pending interrupts the turn once it starts", async () => {
    const { broker, requests, start, until } = setup();
    const { worker } = start();
    await broker.connected();
    broker.assign("B", "t1", "hold slowstart");
    await until(() => requests("turn/start").length === 1, "turn/start");
    broker.stopTicket("t1");
    const finished = await broker.call("finish_task");
    expect(finished.body).toEqual({ id: "t1", status: "failed", result: "Stopped by operator", model: "base-model", effort: "low" });
    const reply = await broker.call("reply");
    expect(reply.body).toEqual({ body: "Stopped ticket t1: the turn was interrupted and the ticket reported as failed.", ticket_id: "t1" });
    expect(requests("turn/interrupt")).toHaveLength(1);
    worker.kill("SIGTERM");
    expect(await worker.exited).toBe(0);
    expect(broker.calls.filter(call => call.tool === "reply")).toHaveLength(1);
  }, 30000);

  test("a message that arrives while turn/start is pending is steered once the turn starts", async () => {
    const { broker, requests, start, until } = setup();
    start();
    await broker.connected();
    broker.assign("B", "t1", "hold slowstart");
    await until(() => requests("turn/start").length === 1, "turn/start");
    broker.message("B", "finish please", { ticket_id: "t1" });
    const reply = await broker.call("reply");
    expect(reply.body).toEqual({ body: "Steer delivered to the running turn.", ticket_id: "t1" });
    const finished = await broker.call("finish_task");
    expect(finished.body).toEqual({ id: "t1", status: "done", result: "Finished after steer: finish please", model: "base-model", effort: "low" });
  }, 30000);

  test("a stop during compaction skips the turn", async () => {
    const { broker, requests, start, until } = setup();
    start(30, { args: ["--reuse-thread"], env: { FAKE_CODEX_COMPACT_DELAY: "1500" } });
    await broker.connected();
    broker.assign("B", "t1", "big");
    broker.assign("B", "t2", "hold");
    await until(() => requests("thread/compact/start").length === 1, "compaction");
    broker.stopTicket("t2");
    const finished = await broker.call("finish_task", call => call.body.id === "t2");
    expect(finished.body).toEqual({ id: "t2", status: "failed", result: "Stopped by operator" });
    const reply = await broker.call("reply");
    expect(reply.body).toEqual({ body: "Stopped ticket t2 before its turn started; it was reported as failed.", ticket_id: "t2" });
    expect(requests("turn/start")).toHaveLength(1);
    expect(requests("turn/interrupt")).toHaveLength(0);
  }, 30000);

  test("a message during compaction is steered after the turn starts", async () => {
    const { broker, requests, start, until } = setup();
    start(30, { args: ["--reuse-thread"], env: { FAKE_CODEX_COMPACT_DELAY: "1000" } });
    await broker.connected();
    broker.assign("B", "t1", "big");
    broker.assign("B", "t2", "hold");
    await until(() => requests("thread/compact/start").length === 1, "compaction");
    broker.message("B", "finish after compaction");
    const reply = await broker.call("reply");
    expect(reply.body).toEqual({ body: "Steer delivered to the running turn.", ticket_id: "t2" });
    const methods = requests().map(entry => entry.method);
    expect(methods.indexOf("turn/steer")).toBeGreaterThan(methods.lastIndexOf("turn/start"));
    expect(methods.lastIndexOf("turn/start")).toBeGreaterThan(methods.indexOf("compaction/completed"));
    expect((await broker.call("finish_task", call => call.body.id === "t2")).body.status).toBe("done");
  }, 30000);

  test("a stop that races the turn completing replies once, by outcome", async () => {
    const { broker, requests, start, until } = setup();
    const { worker } = start();
    await broker.connected();
    broker.assign("B", "t1", "hold racecomplete");
    await until(() => requests("turn/start").length === 1, "turn/start");
    broker.message("B", "Continue the current work", { ticket_id: "t1" });
    const steerReply = await broker.call("reply");
    expect(steerReply.body).toMatchObject({ body: "Steer delivered to the running turn.", ticket_id: "t1" });
    broker.stopTicket("t1");
    const finished = await broker.call("finish_task");
    expect(finished.body.status).toBe("failed");
    expect(String(finished.body.result)).toBe("Stopped by operator. The turn had already finished:\n\nDone t1");
    const reply = await broker.call("reply", call => call !== steerReply);
    expect(reply.body).toEqual({ body: "Ticket t1 finished before the stop took effect; it was reported as failed with its result attached.", ticket_id: "t1" });
    worker.kill("SIGTERM");
    expect(await worker.exited).toBe(0);
    expect(broker.calls.filter(call => call.tool === "reply")).toEqual([steerReply, reply]);
  }, 30000);

  test("claims nothing after the App Server died", async () => {
    const { broker, requests, start, until } = setup();
    const reply = Promise.withResolvers<void>();
    // A pending reply keeps the worker busy until the post-crash assignment has had time to arrive.
    broker.handler = async tool => {
      if (tool === "reply") await reply.promise;
      return undefined;
    };
    const { worker, stderr, partial } = start();
    try {
      await broker.connected();
      await until(() => requests("initialize").length === 1, "initialize");
      broker.message("B", "Are you there?");
      await broker.call("reply");
      const appPid = hostPid(worker.pid, requests("initialize")[0].pid);
      expect(appPid).toBeDefined();
      process.kill(appPid!, "SIGKILL");
      await until(() => partial().includes("Not respawning"), "the worker to observe the App Server exit", 3000);
      broker.assign("B", "t2", "quick");
      await broker.roundTrip();
    } finally {
      reply.resolve();
    }
    expect(await worker.exited).not.toBe(0);
    expect(await stderr()).toContain("Not respawning");
    expect(broker.calls.filter(call => call.tool === "claim_task")).toHaveLength(0);
  }, 30000);

  test("a message about another ticket is not steered into the running turn", async () => {
    const { broker, requests, start, until } = setup();
    start();
    await broker.connected();
    broker.assign("B", "t1", "hold");
    await until(() => requests("turn/start").length === 1, "turn/start");
    broker.message("B", "About the other one", { ticket_id: "t5" });
    const reply = await broker.call("reply");
    expect(reply.body).toEqual({ body: "Ticket t5 is not running on this worker; nothing to steer.", ticket_id: "t5" });
    expect(requests("turn/steer")).toHaveLength(0);
  }, 30000);

  test("a hung App Server request times out instead of blocking chat", async () => {
    const { broker, requests, start, until } = setup();
    start(30, { args: ["--rpc-timeout", "1"] });
    await broker.connected();
    broker.assign("B", "t1", "hold hangsteer");
    await until(() => requests("turn/start").length === 1, "turn/start");
    broker.message("B", "Hello");
    const reply = await broker.call("reply");
    expect(reply.body).toEqual({ body: "Could not steer the running turn: turn/steer got no answer within 1 s", ticket_id: "t1" });
    broker.message("B", "Second");
    await broker.until(() => broker.calls.filter(call => call.tool === "reply").length === 2, 15000, "second reply");
  }, 30000);

  test("saves the thread ID only after the first turn has started", async () => {
    const { broker, dir, requests, start } = setup();
    const first = start(30, { args: ["--reuse-thread"] });
    await broker.connected();
    expect(existsSync(join(dir, "state", "B.thread"))).toBe(false);
    first.worker.kill("SIGTERM");
    await first.worker.exited;
    start(30, { args: ["--reuse-thread"] });
    await broker.until(() => broker.connections.length === 1, 15000, "a reconnect");
    expect(requests("thread/start")).toHaveLength(2);
    expect(requests("thread/resume")).toHaveLength(0);
    broker.assign("B", "t1", "quick");
    await broker.call("finish_task");
    expect(readFileSync(join(dir, "state", "B.thread"), "utf8").trim()).toBe(`thread-${requests("thread/start")[1].run}`);
  }, 30000);

  test("a session reset (close 4000) interrupts the turn and exits 3 without any further broker call", async () => {
    const { broker, requests, start, until } = setup();
    const { worker, stderr } = start();
    await broker.connected();
    broker.assign("B", "t1", "hold");
    broker.assign("B", "t2", "quick");
    await until(() => requests("turn/start").length === 1, "turn/start");
    broker.message("B", "queued steer while running", { ticket_id: "t1" });
    await broker.call("reply");
    const before = broker.calls.length;
    broker.closeAll(4000, "session reset");
    expect(await worker.exited).toBe(3);
    expect(requests("turn/interrupt")).toHaveLength(1);
    await broker.until(() => broker.connections.length === 0, 5000, "the reset connection to close");
    // Any call with the old session ID would re-pin it, so nothing at all is sent after the reset.
    expect(broker.calls.slice(before)).toEqual([]);
    expect(broker.calls.some(call => call.tool === "finish_task")).toBe(false);
    expect(broker.upgrades).toHaveLength(1);
    expect(await stderr()).toContain("Session was reset by the operator. Not reconnecting");
  }, 30000);

  test("a 409 pinned-out upgrade is final: exit 4 without a retry loop", async () => {
    const { broker, requests, start } = setup();
    broker.rejectUpgrade = { status: 409, json: { error: "B is pinned to another session; reset it from the dashboard" } };
    const { worker, stderr } = start();
    expect(await worker.exited).toBe(4);
    expect(broker.upgrades).toHaveLength(1);
    expect(broker.calls).toHaveLength(0);
    expect(requests("initialize")).toHaveLength(1);
    expect(await stderr()).toContain("B is pinned to another session; reset it from the dashboard. Not retrying");
  }, 30000);

  test("a 409 for another reason on the upgrade is retried as before", async () => {
    const { broker, start } = setup();
    broker.rejectUpgrade = { status: 409, json: { error: "B already has a connected watcher" } };
    start();
    await broker.until(() => broker.upgrades.length >= 2, 15000, "a retry");
    broker.rejectUpgrade = undefined;
    await broker.connected();
  }, 30000);

  test("a 409 pinned-out tool call is final: exit 4 without retrying", async () => {
    const { broker, start } = setup();
    broker.handler = tool => tool === "claim_task"
      ? { status: 409, json: { error: "B is pinned to another session; reset it from the dashboard" } } : undefined;
    const { worker } = start();
    await broker.connected();
    broker.assign("B", "t1", "quick");
    broker.assign("B", "t2", "quick");
    expect(await worker.exited).toBe(4);
    expect(broker.calls.map(call => call.tool)).toEqual(["claim_task"]);
    expect(broker.upgrades).toHaveLength(1);
  }, 30000);
});

describe("Codex context lifecycle", () => {
  test("SIGTERM stops the ticket, releases the pin and reaps an App Server that ignores EOF", async () => {
    const { broker, requests, start, until } = setup();
    const { worker } = start(30, { env: { FAKE_CODEX_HOLD_AFTER_EOF: "1" } });
    await broker.connected();
    broker.assign("B", "shutdown", "hold");
    await until(() => requests("turn/start").length === 1, "running ticket");
    const appPid = hostPid(worker.pid, requests("initialize")[0].pid)!;
    const appStarted = procStat(appPid)!.started;
    worker.kill("SIGTERM");
    expect(await worker.exited).toBe(0);
    expect(requests("turn/interrupt")).toHaveLength(1);
    const finished = await broker.call("finish_task");
    expect(finished.body).toEqual({ id: "shutdown", status: "failed", result: "worker stopped" });
    expect(broker.releases).toHaveLength(1);
    const [release] = broker.releases;
    expect(release.body).toEqual({ reason: "stop" });
    expect(release.headers["x-ticket-session"]).toBe(broker.upgrades[0]["x-ticket-session"]);
    expect(release.headers["x-ticket-client"]).toBe("codex-worker");
    expect(release.at).toBeGreaterThanOrEqual(finished.at);
    expect(alive(appPid, appStarted)).toBe(false);
  }, 20000);

  test("a reset during the SIGTERM shutdown, before the release, still exits 3 and sends no release", async () => {
    const { broker, requests, start, until } = setup();
    const { worker, partial } = start(30);
    await broker.connected();
    // An operator reset that lands during the shutdown, before the release: the broker closes the socket
    // with 4000 and refuses the session's calls. That is still a reset (exit 3), not this worker's release.
    // (This fake answers every release with 200, so the answer waits until the close has arrived.)
    broker.handler = async (tool, body) => {
      if (tool !== "finish_task" || body.result !== "worker stopped") return undefined;
      broker.closeAll(4000, "Session reset by operator");
      await until(() => partial().includes("Session was reset by the operator"), "the worker to observe the reset", 3000);
      return { status: 409, json: { error: "session ended" } };
    };
    broker.assign("B", "reset-stop", "hold");
    await until(() => requests("turn/start").length === 1, "running ticket");
    worker.kill("SIGTERM");
    expect(await worker.exited).toBe(3);
    expect(broker.calls.find(c => c.tool === "finish_task")?.body).toEqual({ id: "reset-stop", status: "failed", result: "worker stopped" });
    expect(broker.releases).toHaveLength(0);
  }, 20000);

  test("an abrupt adapter death kills the App Server on Linux", async () => {
    if (process.platform !== "linux") return;
    const { broker, requests, start, until } = setup();
    const { worker } = start(30, { env: { FAKE_CODEX_HOLD_AFTER_EOF: "1" } });
    await broker.connected();
    broker.assign("B", "shutdown", "hold");
    await until(() => requests("turn/start").length === 1, "running ticket");
    const appPid = hostPid(worker.pid, requests("initialize")[0].pid)!;
    expect(appPid).toBeGreaterThan(0);
    worker.kill("SIGKILL");
    await worker.exited;
    await until(() => {
      try {
        return readFileSync(`/proc/${appPid}/stat`, "utf8").split(") ").at(-1)?.startsWith("Z ") ?? false;
      } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
    }, "the App Server to die with its parent", 3000);
  }, 10000);
});
