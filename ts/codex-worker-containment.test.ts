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

const bwrapWorks = process.platform === "linux"
  && spawnSync(DEFAULT_BWRAP, [...PIDNS_OPTIONS, "--", "true"], { stdio: "ignore" }).status === 0;

describe.skipIf(!bwrapWorks)("Goal 14: Codex session containment", () => {
  const appServerArgs = ["app-server", "--listen", "stdio://"];
  /** Processes whose working directory is dir or below (the fixtures' App Servers and their children). */
  function leftovers(dir: string): number[] {
    return readdirSync("/proc").filter(name => /^\d+$/.test(name)).map(Number).filter(pid => {
      try { const cwd = readlinkSync(`/proc/${pid}/cwd`); return (cwd === dir || cwd.startsWith(dir + "/")) && procStat(pid)?.state !== "Z"; }
      catch { return false; }
    });
  }
  /** The orphans the fake's "detach" keyword started, by host pid and start time, once they are in the tree. */
  function detached(log: string, root: number): { pid: number; started: number }[] {
    if (!existsSync(log + ".detached")) return [];
    return readFileSync(log + ".detached", "utf8").trim().split("\n").filter(Boolean).flatMap(line => {
      const pid = hostPid(root, Number(line));
      const stat = pid === undefined ? undefined : procStat(pid);
      return pid !== undefined && stat ? [{ pid, started: stat.started }] : [];
    });
  }
  function killLater(orphans: { pid: number; started: number }[]) {
    cleanup.push(() => { for (const { pid, started } of orphans) if (alive(pid, started)) process.kill(pid, "SIGKILL"); });
  }
  const warnings = (broker: FakeBroker) => broker.calls.filter(call => call.tool === "reply" && String(call.body.body).startsWith("WARNING: session containment is off"));

  test("spawns the App Server through the wrapper (setpriv execs bwrap) and the ask-relay MCP server answers from inside it", async () => {
    const { broker, dir, log, requests, start, until } = setup();
    broker.handler = async (tool, body) => tool === "ask_master"
      ? { json: { question_id: 7, ticket_id: body.ticket_id, master: "notified",
        wait_until: new Date(Date.now() + Number(body.wait_seconds) * 1000).toISOString() } }
      : undefined;
    const { worker, stderr } = start(1800, { env: { FAKE_CODEX_REFUSE: "dynamicTools" } });
    await broker.connected();
    await until(() => requests("initialize").length === 1, "initialize");
    const codex = join(dir, "fake-codex");

    // worker -> outer bwrap (setpriv exec'd it with the argv after its options) -> namespace init (bwrap) -> the
    // App Server, one pid namespace deeper.
    const outer = descendantsOf(worker.pid).filter(pid => procStat(pid)?.parent === worker.pid && procStat(pid)?.comm === "bwrap");
    expect(outer).toHaveLength(1);
    expect(readFileSync(`/proc/${outer[0]}/cmdline`, "utf8").split("\0").slice(0, -1))
      .toEqual([DEFAULT_BWRAP, ...PIDNS_OPTIONS, "--", codex, ...appServerArgs]);
    const app = hostPid(worker.pid, requests("initialize")[0].pid)!;
    const init = procStat(app)!.parent;
    expect(procStat(init)).toMatchObject({ comm: "bwrap", parent: outer[0] });
    expect(nsPids(app)).toHaveLength(nsPids(process.pid).length + 1);
    expect(descendantsOf(worker.pid).map(pid => procStat(pid)?.comm)).not.toContain("setpriv");

    // The relay runs inside the namespace (as Codex runs it) and reaches the worker's bridge socket at its host path.
    broker.assign("B", "m1", "mcpask");
    const asked = await broker.call("ask_master");
    expect(asked.body).toEqual({ ticket_id: "m1", body: "Which database?", wait_seconds: 30 });
    broker.push({ kind: "answer", question_id: 7, ticket_id: "m1", body: "Use Postgres" });
    const finished = await broker.call("finish_task");
    expect(finished.body).toMatchObject({ id: "m1", status: "done", result: "Relay said: Answer from master (question 7):\nUse Postgres" });
    expect(requests("thread/start")[1].params.config.mcp_servers.ticket.env.TICKET_ASK_SOCKET).toStartWith(join(dir, "state", "ask") + "/");
    worker.kill("SIGTERM");
    expect(await worker.exited).toBe(0);
    const text = await stderr();
    expect(text).toContain(`Session containment: on (${DEFAULT_BWRAP} pid namespace)`);
    expect(text).not.toContain("WARNING");
    expect(warnings(broker)).toHaveLength(0);
    expect(leftovers(dir)).toEqual([]);
  }, 30000);

  test("a failing containment preflight exits 5 with the reason, before any broker call or App Server", async () => {
    const { broker, dir, requests, start } = setup();
    const script = (name: string, body: string) => {
      const path = join(dir, name);
      writeFileSync(path, `#!/bin/sh\n${body}\n`);
      chmodSync(path, 0o700);
      return path;
    };
    const failing = script("bwrap-fails", 'echo "bwrap: setting up uid map: Permission denied" >&2\nexit 1');
    // Runs the command without any namespace: the canary's shell reports the worker's own pid namespace.
    const noNamespace = script("bwrap-none", 'while [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"');
    for (const [bwrap, reason] of [
      ["/nonexistent/bwrap", "bwrap not found or not executable at /nonexistent/bwrap"],
      [failing, `${failing} failed (exit 1): bwrap: setting up uid map: Permission denied`],
      [noNamespace, `the command inside ${noNamespace} is not in a new pid namespace`],
    ]) {
      const { worker, stderr } = start(30, { args: ["--bwrap", bwrap] });
      expect(await worker.exited).toBe(EXIT_SANDBOX_UNAVAILABLE);
      const text = await stderr();
      expect(text).toContain(`Session containment unavailable: ${reason}`);
      expect(text).toContain("Not starting the Codex App Server uncontained; exiting 5.");
    }
    // Nothing at all reached the broker: no WebSocket upgrade, no GET /v1/me, no tool call or POST.
    expect([broker.upgrades, broker.meCalls, broker.calls, broker.usage, broker.modelConfigs, broker.tokens, broker.releases]
      .map(list => list.length)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect(requests()).toEqual([]);
    expect(leftovers(dir)).toEqual([]);
  }, 30000);

  test("the switch off runs the App Server uncontained and warns in the log and the chat once per start", async () => {
    const switches: [{ args?: string[]; env?: Record<string, string> }, string][] = [
      [{ env: { TICKET_SESSION_CONTAINMENT: "off" } }, "TICKET_SESSION_CONTAINMENT=off"],
      [{ args: ["--no-containment"] }, "--no-containment"],
    ];
    for (const [extra, name] of switches) {
      const { broker, dir, requests, start, until } = setup();
      const { worker, stderr } = start(30, extra);
      await broker.connected();
      await until(() => requests("initialize").length === 1, "initialize");
      const app = hostPid(worker.pid, requests("initialize")[0].pid)!;
      // setpriv execs the App Server: the worker's own child, in the worker's pid namespace, with no bwrap.
      expect(procStat(app)?.parent).toBe(worker.pid);
      expect(nsPids(app)).toHaveLength(nsPids(process.pid).length);
      expect(descendantsOf(worker.pid).map(pid => procStat(pid)?.comm)).not.toContain("bwrap");
      await broker.until(() => warnings(broker).length === 1, 15000, "the warning");
      expect(warnings(broker)[0].body).toEqual({ body: `WARNING: session containment is off on B (${name}): Codex sessions run without `
        + "a pid namespace, so processes they detach (setsid, nohup, a double fork) can outlive a stop or timeout and the "
        + "agent. Remove the switch (TICKET_SESSION_CONTAINMENT=on, see deploy/systemd/README.md) to contain them again." });
      // A ticket and a reconnect do not repeat it.
      broker.assign("B", "t1", "quick");
      expect((await broker.call("finish_task")).body.status).toBe("done");
      broker.closeAll(1001, "going away");
      await broker.until(() => broker.upgrades.length === 2 && broker.connections.length === 1, 15000, "a reconnect");
      await Bun.sleep(300);
      expect(warnings(broker)).toHaveLength(1);
      worker.kill("SIGTERM");
      expect(await worker.exited).toBe(0);
      const text = await stderr();
      expect(text).toContain(`Session containment: off (${name})`);
      expect(text).toContain(`[ticket-codex] WARNING: session containment is off on B (${name})`);
      expect(leftovers(dir)).toEqual([]);
    }
  }, 60000);

  test("the switch off: a warning the broker rejects is posted on the next connection, and accepted exactly once", async () => {
    const { broker, dir, start } = setup();
    let accepted = 0;
    let rejected = 0;
    broker.handler = tool => {
      if (tool !== "reply") return undefined;
      // The first delivery fails with a non-retryable broker error; later ones succeed.
      if (rejected++ === 0) return { status: 400, json: { error: "rejected for the test" } };
      accepted++;
      return undefined;
    };
    const { worker, stderr } = start(30, { args: ["--no-containment"] });
    await broker.connected();
    await broker.until(() => warnings(broker).length === 1, 15000, "the first delivery");
    await Bun.sleep(300);
    expect(warnings(broker)).toHaveLength(1);
    expect(accepted).toBe(0);
    broker.closeAll(1001, "going away");
    await broker.until(() => broker.upgrades.length === 2 && broker.connections.length === 1, 15000, "a reconnect");
    await broker.until(() => warnings(broker).length === 2, 15000, "the second delivery");
    expect(warnings(broker)[1].body).toEqual(warnings(broker)[0].body);
    await broker.until(() => accepted === 1, 5000, "the broker accepted it");
    // Accepted once: a further reconnect does not post it again.
    broker.closeAll(1001, "going away");
    await broker.until(() => broker.upgrades.length === 3 && broker.connections.length === 1, 15000, "a second reconnect");
    await Bun.sleep(300);
    expect(warnings(broker)).toHaveLength(2);
    expect(accepted).toBe(1);
    worker.kill("SIGTERM");
    expect(await worker.exited).toBe(0);
    expect(await stderr()).toContain("Could not send the session containment notice; trying again on the next connection.");
    expect(leftovers(dir)).toEqual([]);
  }, 60000);

  test("a detached grandchild dies on stop while the App Server survives and runs the next ticket", async () => {
    const { broker, dir, log, requests, start, until } = setup();
    const { worker } = start();
    await broker.connected();
    await until(() => requests("initialize").length === 1, "initialize");
    const app = hostPid(worker.pid, requests("initialize")[0].pid)!;
    const appStarted = procStat(app)!.started;
    broker.assign("B", "s1", "detach hold");
    await until(() => detached(log, worker.pid).length === 1, "the detached sleep");
    const orphans = detached(log, worker.pid);
    killLater(orphans);
    // Its shell exited at once: it was reparented to the namespace init, not to the worker.
    expect(procStat(orphans[0].pid)).toMatchObject({ comm: "sleep", parent: procStat(app)!.parent });
    broker.stopTicket("s1");
    expect((await broker.call("finish_task")).body).toMatchObject({ id: "s1", status: "failed", result: "Stopped by operator" });
    await until(() => !alive(orphans[0].pid, orphans[0].started), "the detached sleep to die", 3000);
    expect(alive(app, appStarted)).toBe(true);
    broker.assign("B", "s2", "quick");
    expect((await broker.call("finish_task", call => call.body.id === "s2")).body.status).toBe("done");
    expect(new Set(requests().map(entry => entry.run)).size).toBe(1);
    expect(alive(app, appStarted)).toBe(true);
    worker.kill("SIGTERM");
    expect(await worker.exited).toBe(0);
    expect(leftovers(dir)).toEqual([]);
  }, 30000);

  test("a detached grandchild dies on timeout while the App Server survives and runs the next ticket", async () => {
    const { broker, dir, log, requests, start, until } = setup();
    const { worker } = start(2);
    await broker.connected();
    await until(() => requests("initialize").length === 1, "initialize");
    const app = hostPid(worker.pid, requests("initialize")[0].pid)!;
    const appStarted = procStat(app)!.started;
    broker.assign("B", "to1", "detach hold");
    await until(() => detached(log, worker.pid).length === 1, "the detached sleep");
    const orphans = detached(log, worker.pid);
    killLater(orphans);
    const finished = await broker.call("finish_task");
    expect(finished.body).toMatchObject({ id: "to1", status: "failed" });
    expect(finished.body.result).toContain("Codex timed out after 2 seconds");
    await until(() => !alive(orphans[0].pid, orphans[0].started), "the detached sleep to die", 3000);
    expect(alive(app, appStarted)).toBe(true);
    broker.assign("B", "to2", "quick");
    expect((await broker.call("finish_task", call => call.body.id === "to2")).body.status).toBe("done");
    expect(new Set(requests().map(entry => entry.run)).size).toBe(1);
    worker.kill("SIGTERM");
    expect(await worker.exited).toBe(0);
    expect(leftovers(dir)).toEqual([]);
  }, 30000);

  test("a normal ticket end leaves the App Server and the detached process running; they end with the worker", async () => {
    const { broker, dir, log, requests, start, until } = setup();
    const { worker } = start();
    await broker.connected();
    await until(() => requests("initialize").length === 1, "initialize");
    const app = hostPid(worker.pid, requests("initialize")[0].pid)!;
    const appStarted = procStat(app)!.started;
    broker.assign("B", "n1", "detach quick");
    expect((await broker.call("finish_task")).body).toMatchObject({ id: "n1", status: "done" });
    await until(() => detached(log, worker.pid).length === 1, "the detached sleep");
    const orphans = detached(log, worker.pid);
    killLater(orphans);
    await Bun.sleep(1500); // at least one periodic sweep
    expect(alive(orphans[0].pid, orphans[0].started)).toBe(true);
    expect(alive(app, appStarted)).toBe(true);
    worker.kill("SIGTERM");
    expect(await worker.exited).toBe(0);
    // The App Server exited, so its namespace init did, and the kernel killed the rest of the namespace.
    await until(() => !alive(orphans[0].pid, orphans[0].started), "the namespace to end", 3000);
    expect(alive(app, appStarted)).toBe(false);
    expect(leftovers(dir)).toEqual([]);
  }, 30000);
});
