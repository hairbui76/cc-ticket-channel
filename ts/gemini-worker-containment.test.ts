// The Gemini worker against a fake broker and the fake ACP agent (ts/testing/fake-acp.ts), spawned
// like `gemini --acp`. No real Gemini CLI runs and nothing touches ~/.gemini. The worker runs with session
// containment on unless a test turns it off (as the units do): the agent runs in the real bwrap pid namespace,
// so the pids the fake logs are its namespace's (hostPid maps them).
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { FILES_POLICY, SELF_REVIEW_POLICY } from "./worker-policy";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GeminiUsage, RATE_LIMIT_CLEARS_MS, classifyGeminiError, retryHintMs } from "./gemini-usage";
import { LATE_ANSWER_PREFIX, STOP_TEXT, timeoutText } from "./ask-bridge";
import { PROFILES, agentAccount, agentProfile, agentRetryHintMs, allowOption, askEnabled, askMcpServers, continueNote, continuePreamble,
  geminiAccount, limitNotice, parseContinue, splitCommand, ticketPrompt, workerCapabilities } from "./gemini-worker";
import { FakeBroker } from "./testing/fake-broker";
import { DEFAULT_BWRAP, DEFAULT_SETPRIV, EXIT_SANDBOX_UNAVAILABLE, PDEATHSIG_OPTIONS, pidnsArgv } from "./session-pidns";

const root = join(import.meta.dir, "..");
const ACTOR = "worker1-gemini";
const EMAIL = "owner@example.com";
const SECRET = "ya29.SECRET-ACCESS-TOKEN-should-never-appear";
type Logged = { pid: number; pidns: string; instance: string; method: string; params: any; args: string[] };

function isAlive(pid: number): boolean {
  if (!(pid > 0)) return false;
  try { process.kill(pid, 0); return true; }
  catch { return false; }
}

const ownPidns = readlinkSync("/proc/self/ns/pid");
const procPids = () => readdirSync("/proc").filter(name => /^\d+$/.test(name)).map(Number);
function isMissingProcess(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ESRCH";
}

/** The host pids of the processes in a pid namespace ([] once it is gone). */
function pidnsMembers(pidns: string, strict = false): number[] {
  return procPids().filter(pid => {
    try { return readlinkSync(`/proc/${pid}/ns/pid`) === pidns; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // /proc also lists processes owned by other users whose namespace links are protected.
      if (!strict || isMissingProcess(error) || code === "EACCES" || code === "EPERM") return false;
      throw error;
    }
  });
}
/** The host pid of a process the fake logged (its pid is its namespace's), or -1 when it no longer runs. */
function hostPid(pidns: string, inner: number): number {
  if (pidns === ownPidns) return isAlive(inner) ? inner : -1;
  return pidnsMembers(pidns).find(pid => {
    try { return /^NSpid:.*\s(\d+)$/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] === String(inner); } catch { return false; }
  }) ?? -1;
}
const hostPidOf = (entry: Logged) => hostPid(entry.pidns, entry.pid);
/** Parent pid and session id from /proc/<pid>/stat. */
function procIds(pid: number): { parent: number; session: number } {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return { parent: Number(fields[1]), session: Number(fields[3]) };
}
const comm = (pid: number) => { try { return readFileSync(`/proc/${pid}/comm`, "utf8").trim(); } catch { return ""; } };
/** The FAKE_ACP_LOG of every setup in this test process. */
const ownLogs = new Set<string>();
/** The fake's detached `sleep 3171` processes of this test process's setups still running (killed when found). */
function leftoverSleeps(): number[] {
  const found = procPids().filter(pid => {
    try {
      if (readFileSync(`/proc/${pid}/cmdline`, "utf8") !== "sleep\u00003171\u0000") return false;
      return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")
        .some(entry => entry.startsWith("FAKE_ACP_LOG=") && ownLogs.has(entry.slice("FAKE_ACP_LOG=".length)));
    } catch { return false; }
  });
  for (const pid of found) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  return found;
}
afterAll(() => { expect(leftoverSleeps()).toEqual([]); });

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "ticket-gemini-"));
  const broker = new FakeBroker();
  const gemini = join(dir, "fake-gemini");
  writeFileSync(gemini, `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "testing", "fake-acp.ts")}" "$@"\n`);
  chmodSync(gemini, 0o700);
  writeFileSync(join(dir, "token"), "test-token-G\n");
  // Gemini CLI's own files, in a home of the test's own ($GEMINI_CLI_HOME).
  const home = join(dir, "home");
  mkdirSync(join(home, ".gemini"), { recursive: true });
  writeFileSync(join(home, ".gemini", "google_accounts.json"), JSON.stringify({ active: EMAIL, old: [] }));
  writeFileSync(join(home, ".gemini", "oauth_creds.json"), JSON.stringify({ access_token: SECRET, refresh_token: SECRET }));
  const work = join(dir, "work");
  mkdirSync(work);
  const log = join(dir, "acp.log");
  ownLogs.add(log);
  const sessionFile = join(dir, "state", `${ACTOR}.session`);
  cleanup.push(() => broker.stop(), () => rmSync(dir, { recursive: true, force: true }));
  const requests = (method?: string): Logged[] => existsSync(log)
    // A line the fake is still writing is skipped.
    ? readFileSync(log, "utf8").split("\n").flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } })
      .filter(entry => !method || entry.method === method)
    : [];
  // `gemini` and `agy` on PATH run the fake, so each profile's own default command can be used.
  const bin = join(dir, "bin");
  mkdirSync(bin);
  for (const name of ["gemini", "agy"]) {
    writeFileSync(join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "testing", "fake-acp.ts")}" "$@"\n`);
    chmodSync(join(bin, name), 0o700);
  }
  const pathWithShims = `${bin}:${process.env.PATH}`;
  /** extra.program false: no --gemini, the profile's (or --agent-cmd's) command is used, with the shims on PATH. */
  function start(timeout = 30, extra: { args?: string[]; env?: Record<string, string>; program?: false } = {}) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("TICKET_")));
    const worker = Bun.spawn(["bun", "ts/gemini-worker.ts", "--actor", ACTOR, "--broker", broker.url,
      "--token-file", join(dir, "token"), "--cwd", work, ...(extra.program === false ? [] : ["--gemini", gemini]), "--timeout", String(timeout),
      "--session-file", sessionFile, "--state-dir", join(dir, "state"), "--rpc-timeout", "10", "--restart-max", "1", ...extra.args ?? []],
      // With --gemini (the fake as the program) the tests keep the gemini profile; the default (agy) is tested with the shims.
      { cwd: root, env: { ...env, PATH: pathWithShims, FAKE_ACP_LOG: log, GEMINI_CLI_HOME: home, TICKET_ACCOUNT_FILE: join(dir, "none.account"),
          ...(extra.program === false ? {} : { TICKET_AGENT_PROFILE: "gemini" }), ...extra.env },
        stdout: "inherit", stderr: "pipe" });
    let stderr = "";
    const collected = (async () => {
      for await (const chunk of worker.stderr as ReadableStream<Uint8Array>) stderr += new TextDecoder().decode(chunk);
    })();
    cleanup.push(async () => { worker.kill(); await worker.exited; });
    return { worker, stderr: async () => { await collected; return stderr; }, partial: () => stderr };
  }
  async function until(test: () => boolean, what: string, milliseconds = 15000) {
    const deadline = performance.now() + milliseconds;
    while (!test()) {
      if (performance.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
      await Bun.sleep(25);
    }
  }
  const finished = (id: string) => broker.call("finish_task", call => call.body.id === id, 20000);
  return { dir, work, home, broker, log, requests, start, until, sessionFile, finished, gemini };
}

describe("session containment (Goal 14): the agent in the real bwrap pid namespace", () => {
  const argvOf = (pid: number) => readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").slice(0, -1);
  /** The argv the wrapper process shows once setpriv (pidnsArgv's head: setpriv --pdeathsig KILL --) exec'd bwrap. */
  const afterSetpriv = (agent: string[]) => {
    const argv = pidnsArgv(agent);
    expect(argv.slice(0, 4)).toEqual([DEFAULT_SETPRIV, ...PDEATHSIG_OPTIONS, "--"]);
    return argv.slice(4);
  };
  /** The worker's children (host pids). */
  const childrenOf = (parent: number) => procPids().filter(pid => { try { return procIds(pid).parent === parent; } catch { return false; } });
  const warnings = (broker: FakeBroker) => broker.calls.filter(call => call.tool === "reply" && String(call.body.body).startsWith("WARNING: session containment is off"));
  /** Nothing at all reached the broker: no WebSocket upgrade, no GET /v1/me, no tool call or POST. */
  const nothingReached = (broker: FakeBroker) => {
    expect(broker.connections).toEqual([]);
    expect([broker.upgrades, broker.meCalls, broker.calls, broker.usage, broker.modelConfigs, broker.tokens, broker.releases]
      .map(list => list.length)).toEqual([0, 0, 0, 0, 0, 0, 0]);
  };
  /** The detached sleep the fake left (host pid) and the agent that started it, checked to be outside the agent's tree. */
  function detachedOf(requests: (method?: string) => Logged[]) {
    const [entry] = requests("detached");
    const sleeper = hostPid(entry.pidns, entry.params.childPid);
    expect(sleeper).toBeGreaterThan(0);
    cleanup.push(() => { if (isAlive(sleeper) && comm(sleeper) === "sleep") process.kill(sleeper, "SIGKILL"); });
    expect(comm(sleeper)).toBe("sleep");
    expect(procIds(sleeper).session).toBe(sleeper); // setsid: a session of its own
    return { entry, sleeper };
  }
  async function gone(pid: number, ms = 3000) {
    for (const end = performance.now() + ms; isAlive(pid) && comm(pid) !== "" && performance.now() < end;) await Bun.sleep(25);
    return !isAlive(pid) || comm(pid) === "";
  }

  test("the argv: setpriv --pdeathsig KILL -- bwrap --die-with-parent --unshare-pid --dev-bind / / --proc /proc -- <agent>; `agy usage` and `agy models` run outside it", async () => {
    const { dir, broker, requests, start, finished, until } = setup();
    const { worker, partial } = start(30, { program: false, env: { FAKE_ACP_NO_MODELS: "1" } });
    await broker.connected();
    broker.assign(ACTOR, "c1", "quick");
    expect((await finished("c1")).body.status).toBe("done");
    const [wrapper] = childrenOf(worker.pid).filter(pid => comm(pid) === "bwrap");
    const agy = join(dir, "bin", "agy");
    // setpriv exec'd bwrap: the worker's child is the outer bwrap, and no setpriv process is left.
    expect(argvOf(wrapper)).toEqual(afterSetpriv([agy, "acp", "--dangerously-skip-permissions", "--disable-telemetry"]));
    expect(childrenOf(worker.pid).map(comm)).not.toContain("setpriv");
    expect(argvOf(wrapper).slice(0, 9)).toEqual([DEFAULT_BWRAP, "--die-with-parent", "--unshare-pid", "--dev-bind", "/", "/", "--proc", "/proc", "--"]);
    const [init] = requests("initialize");
    expect(init.pidns).not.toBe(ownPidns);
    expect(init.pid).toBe(2); // the namespace init's child
    expect(hostPidOf(init)).toBeGreaterThan(0);
    expect(procIds(procIds(hostPidOf(init)).parent).parent).toBe(wrapper);
    await until(() => requests("cli usage").length > 0 && requests("cli models").length > 0, "agy usage and agy models");
    for (const helper of [...requests("cli usage"), ...requests("cli models")]) expect(helper.pidns).toBe(ownPidns);
    expect(partial()).toContain("Session containment: on (/usr/bin/bwrap pid namespace)");
    expect(warnings(broker)).toEqual([]);
    worker.kill("SIGTERM");
    expect(await worker.exited).toBe(0);
    expect(pidnsMembers(init.pidns)).toEqual([]);
  }, 30000);

  test("the Gemini CLI profile runs contained too", async () => {
    const { broker, requests, start, finished, gemini } = setup();
    const { worker } = start();
    await broker.connected();
    broker.assign(ACTOR, "g1", "quick");
    expect((await finished("g1")).body.status).toBe("done");
    const [wrapper] = childrenOf(worker.pid).filter(pid => comm(pid) === "bwrap");
    expect(argvOf(wrapper)).toEqual(afterSetpriv([gemini, "--acp", "--approval-mode", "yolo", "--skip-trust"]));
    expect(requests("initialize")[0].pidns).not.toBe(ownPidns);
  }, 30000);

  test("fail closed: a missing bwrap, or one without a pid namespace, exits 5 before anything reaches the broker; the agent never ran", async () => {
    const { dir, broker, requests, start } = setup();
    const missing = start(30, { args: ["--bwrap", "/nonexistent/bwrap"] });
    expect(await missing.worker.exited).toBe(EXIT_SANDBOX_UNAVAILABLE);
    const text = await missing.stderr();
    expect(text).toContain("Session containment: on (/nonexistent/bwrap pid namespace)");
    expect(text).toContain("Session containment unavailable: bwrap not found or not executable at /nonexistent/bwrap");
    expect(text).toContain("(exit 5)");
    // A "bwrap" that runs the command without a namespace: the canary's shell reports the worker's own pid namespace.
    const noop = join(dir, "bwrap-noop");
    writeFileSync(noop, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o700 });
    const fake = start(30, { args: ["--bwrap", noop] });
    expect(await fake.worker.exited).toBe(EXIT_SANDBOX_UNAVAILABLE);
    expect(await fake.stderr()).toContain(`the command inside ${noop} is not in a new pid namespace`);
    nothingReached(broker);
    expect(requests()).toEqual([]);
    // An invalid switch value is an error (exit 1) that does not repeat it.
    const invalid = start(30, { env: { TICKET_SESSION_CONTAINMENT: "maybe-later" } });
    expect(await invalid.worker.exited).toBe(1);
    const invalidText = await invalid.stderr();
    expect(invalidText).toContain("TICKET_SESSION_CONTAINMENT must be on or off");
    expect(invalidText).not.toContain("maybe-later");
    nothingReached(broker);
  }, 30000);

  test("the switch off (TICKET_SESSION_CONTAINMENT=off, --no-containment): uncontained, no preflight, the warning logged and posted once per start", async () => {
    const { broker, requests, start, finished, until } = setup();
    // No preflight runs: the missing bwrap does not matter.
    const { worker, partial } = start(30, { args: ["--bwrap", "/nonexistent/bwrap"], env: { TICKET_SESSION_CONTAINMENT: "off" } });
    await broker.connected();
    broker.assign(ACTOR, "u1", "quick");
    expect((await finished("u1")).body.status).toBe("done");
    expect(requests("initialize")[0].pidns).toBe(ownPidns);
    expect(childrenOf(worker.pid).map(comm)).not.toContain("bwrap");
    await until(() => warnings(broker).length === 1, "the warning in the chat");
    const warning = warnings(broker)[0].body;
    expect(warning).toEqual({ body: expect.stringContaining(`WARNING: session containment is off on ${ACTOR} (TICKET_SESSION_CONTAINMENT=off): Gemini CLI sessions`) });
    expect(partial()).toContain("Session containment: off (TICKET_SESSION_CONTAINMENT=off)");
    expect(partial()).toContain(String(warning.body));
    // A reconnect does not post it again.
    broker.closeAll(1011, "restart");
    await broker.until(() => broker.connections.length === 0, 5000, "the close");
    await broker.connected(10000);
    broker.assign(ACTOR, "u2", "quick");
    expect((await finished("u2")).body.status).toBe("done");
    expect(warnings(broker)).toHaveLength(1);
    worker.kill("SIGTERM");
    expect(await worker.exited).toBe(0);

    const flag = setup();
    const byFlag = flag.start(30, { args: ["--no-containment"] });
    await flag.broker.connected();
    await flag.until(() => warnings(flag.broker).length === 1, "the warning in the chat");
    expect(String(warnings(flag.broker)[0].body.body)).toContain("(--no-containment)");
    expect(byFlag.partial()).toContain("Session containment: off (--no-containment)");
    await flag.until(() => flag.requests("initialize").length === 1, "the agent");
    expect(flag.requests("initialize")[0].pidns).toBe(ownPidns);
  }, 40000);

  for (const reuse of [false, true]) for (const end of ["stop", "timeout"] as const) {
    test(`${reuse ? "--reuse-session" : "fresh sessions"}: a ${end} kills the detached grandchild (setsid sleep); the agent (the spine) survives and runs the next ticket`, async () => {
      const { broker, requests, start, finished, until } = setup();
      const { worker } = start(end === "timeout" ? 2 : 30, { args: reuse ? ["--reuse-session"] : [] });
      await broker.connected();
      broker.assign(ACTOR, "d1", "detach hold");
      await until(() => requests("detached").length === 1, "the detached sleep");
      const { entry, sleeper } = detachedOf(requests);
      const agent = hostPidOf(requests("initialize")[0]);
      expect(agent).toBeGreaterThan(0);
      // Reparented to the namespace init (a bwrap), not to the agent and not to the worker.
      const init = procIds(sleeper).parent;
      expect(comm(init)).toBe("bwrap");
      expect(procIds(agent).parent).toBe(init);
      if (end === "stop") broker.stopTicket("d1");
      const result = (await finished("d1")).body;
      expect(result.status).toBe("failed");
      if (end === "stop") expect(result.result).toBe("Stopped by operator");
      else expect(result.result).toStartWith("Gemini CLI timed out after 2 seconds");
      expect(await gone(sleeper)).toBe(true);
      expect(isAlive(agent)).toBe(true);
      expect(isAlive(init)).toBe(true);
      broker.assign(ACTOR, "d2", "quick");
      expect((await finished("d2")).body.status).toBe("done");
      expect(requests("initialize")).toHaveLength(1);
      expect(requests("session/prompt").at(-1)!.instance).toBe(entry.instance);
      if (reuse) expect(new Set(requests("session/prompt").map(p => p.params.sessionId)).size).toBe(1);
      worker.kill("SIGTERM");
      expect(await worker.exited).toBe(0);
      expect(pidnsMembers(entry.pidns)).toEqual([]);
    }, 30000);
  }

  test("a normal end leaves the detached process alone, as before; the agent's end (worker stop) takes it down", async () => {
    const { broker, requests, start, finished, until } = setup();
    const { worker } = start();
    await broker.connected();
    broker.assign(ACTOR, "n1", "detach quick");
    expect((await finished("n1")).body.status).toBe("done");
    const { entry, sleeper } = detachedOf(requests);
    // Past a periodic sweep (every second) and the next ticket: still there.
    broker.assign(ACTOR, "n2", "quick");
    expect((await finished("n2")).body.status).toBe("done");
    await Bun.sleep(1200);
    expect(isAlive(sleeper)).toBe(true);
    worker.kill("SIGTERM");
    expect(await worker.exited).toBe(0);
    expect(await gone(sleeper)).toBe(true);
    expect(pidnsMembers(entry.pidns)).toEqual([]);
  }, 30000);

  test("a worker killed outright (SIGKILL) takes the namespace with it (--die-with-parent)", async () => {
    const { broker, requests, start, finished } = setup();
    const { worker } = start();
    await broker.connected();
    broker.assign(ACTOR, "k1", "detach quick");
    expect((await finished("k1")).body.status).toBe("done");
    const { entry } = detachedOf(requests);
    worker.kill("SIGKILL");
    expect(await worker.exited).toBe(137);
    // Another test can make Bun a subreaper. An adopted namespace init can remain
    // visible in /proc as a zombie even though the namespace has stopped running.
    const deadline = performance.now() + 5000;
    for (;;) {
      const survivors = pidnsMembers(entry.pidns, true).flatMap(pid => {
        try {
          const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
          const end = stat.lastIndexOf(")");
          const [state, parent] = stat.slice(end + 2).split(" ");
          return state === "Z" ? [] : [{ pid, comm: stat.slice(stat.indexOf("(") + 1, end), state, parent: Number(parent) }];
        } catch (error) {
          if (isMissingProcess(error)) return [];
          throw error;
        }
      });
      if (!survivors.length || performance.now() >= deadline) {
        expect(survivors).toEqual([]);
        break;
      }
      await Bun.sleep(25);
    }
  }, 30000);

  test("the switch off: a warning the broker rejects is posted on the next connection, and accepted exactly once", async () => {
    const { broker, start, until } = setup();
    let accepted = 0;
    let rejected = 0;
    broker.handler = tool => {
      if (tool !== "reply") return undefined;
      // The first delivery fails with a non-retryable broker error; later ones succeed.
      if (rejected++ === 0) return { status: 400, json: { error: "rejected for the test" } };
      accepted++;
      return undefined;
    };
    const { worker, partial } = start(30, { args: ["--no-containment"] });
    await broker.connected();
    await until(() => warnings(broker).length === 1, "the first delivery");
    await Bun.sleep(300);
    expect(warnings(broker)).toHaveLength(1);
    expect(accepted).toBe(0);
    broker.closeAll(1011, "restart");
    await broker.until(() => broker.connections.length === 0, 5000, "the close");
    await broker.connected(10000);
    await until(() => warnings(broker).length === 2, "the second delivery");
    expect(warnings(broker)[1].body).toEqual(warnings(broker)[0].body);
    await until(() => accepted === 1, "the broker accepted it");
    // Accepted once: a further reconnect does not post it again.
    broker.closeAll(1011, "restart");
    await broker.until(() => broker.connections.length === 0, 5000, "the second close");
    await broker.connected(10000);
    await Bun.sleep(300);
    expect(warnings(broker)).toHaveLength(2);
    expect(accepted).toBe(1);
    expect(partial()).toContain("Could not send the containment-off notice; trying again on the next connection.");
    worker.kill("SIGTERM");
    expect(await worker.exited).toBe(0);
  }, 40000);

  test("uncontained (the switch off), the same stop leaves the detached sleep running: the gap containment closes", async () => {
    const { broker, requests, start, finished, until } = setup();
    const { worker } = start(30, { env: { TICKET_SESSION_CONTAINMENT: "off" } });
    await broker.connected();
    broker.assign(ACTOR, "o1", "detach hold");
    await until(() => requests("detached").length === 1, "the detached sleep");
    const { sleeper } = detachedOf(requests);
    // Its parent exited at once: the worker (child subreaper) adopted it, with no proof it is the agent's.
    expect(procIds(sleeper).parent).toBe(worker.pid);
    broker.stopTicket("o1");
    expect((await finished("o1")).body).toMatchObject({ status: "failed", result: "Stopped by operator" });
    await Bun.sleep(500);
    expect(isAlive(sleeper)).toBe(true);
    // The suite's leftover check finds it (and kills it).
    expect(leftoverSleeps()).toEqual([sleeper]);
  }, 30000);
});
