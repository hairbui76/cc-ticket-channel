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

describe("gemini worker", () => {
  test("a crash during a ticket fails it; the agent restarts and runs the next ticket in a fresh session", async () => {
    const { broker, requests, start, finished, until } = setup();
    start();
    await broker.connected();
    broker.assign(ACTOR, "k1", "die");
    const crashed = await finished("k1");
    expect(crashed.body.status).toBe("failed");
    expect(crashed.body.result).toStartWith("ACP agent exited (exit code 3) while ticket k1 ran.");
    await until(() => requests("initialize").length === 2, "the restarted agent");
    // A new process (contained, its inner pid repeats, and the kernel may reuse the namespace's number).
    const identity = (entry: Logged) => entry.instance;
    expect(identity(requests("initialize")[1])).not.toBe(identity(requests("initialize")[0]));
    expect(requests("initialize")[1].pidns).not.toBe(ownPidns);
    expect(requests("session/load")).toEqual([]);
    broker.assign(ACTOR, "k2", "quick");
    await finished("k2");
    expect(identity(requests("session/prompt").at(-1)!)).toBe(identity(requests("initialize")[1]));
  }, 30000);

  test("--reuse-session resumes the saved session when the worker starts again; an unknown one gets a new session", async () => {
    const { broker, requests, start, finished, sessionFile } = setup();
    const first = start(30, { args: ["--reuse-session"] });
    await broker.connected();
    broker.assign(ACTOR, "a1", "quick");
    await finished("a1");
    first.worker.kill("SIGTERM");
    expect(await first.worker.exited).toBe(0);
    const saved = readFileSync(sessionFile, "utf8").trim();
    const second = start(30, { args: ["--reuse-session"] });
    await broker.until(() => broker.connections.length === 1, 15000, "a reconnect");
    broker.assign(ACTOR, "a2", "quick");
    await finished("a2");
    expect(requests("session/load").map(r => r.params.sessionId)).toEqual([saved]);
    expect(requests("session/new")).toHaveLength(1);
    second.worker.kill("SIGTERM");
    await second.worker.exited;
    writeFileSync(sessionFile, "gone-session\n");
    start(30, { args: ["--reuse-session"] });
    await broker.until(() => broker.connections.length === 1, 15000, "a reconnect");
    broker.assign(ACTOR, "a3", "quick");
    await finished("a3");
    expect(requests("session/new")).toHaveLength(2);
    expect(readFileSync(sessionFile, "utf8").trim()).not.toBe("gone-session");
  }, 40000);

  test("clean stop on SIGTERM during a running ticket: cancels prompt, reports failed 'worker stopped', releases session, exits 0, no orphan", async () => {
    const { broker, requests, start, until } = setup();
    const { worker } = start(30, { program: false });
    await broker.connected();
    broker.assign(ACTOR, "st1", "hold");
    await until(() => requests("session/prompt").length === 1, "the prompt");
    const promptSession = requests("session/prompt")[0].params.sessionId;
    const agentPid = hostPidOf(requests("initialize")[0]);
    const wsSession = broker.connections[0].headers["x-ticket-session"];
    expect(isAlive(agentPid)).toBe(true);
    worker.kill("SIGTERM");
    expect(await worker.exited).toBe(0);
    expect(requests("session/cancel")).toEqual([expect.objectContaining({ params: { sessionId: promptSession } })]);
    const finishCall = broker.calls.find(c => c.tool === "finish_task" && c.body.id === "st1");
    expect(finishCall?.body).toEqual({ id: "st1", status: "failed", result: "worker stopped" });
    expect(broker.releases).toHaveLength(1);
    // A deliberate stop: the broker records the worker as stopped (no worker_offline).
    expect(broker.releases[0].body).toEqual({ reason: "stop" });
    expect(broker.releases[0].headers["x-ticket-session"]).toBe(wsSession);
    expect(broker.releases[0].headers["x-ticket-actor"]).toBe(ACTOR);
    expect(broker.releases[0].headers["x-ticket-client"]).toBe("gemini-worker");
    expect(broker.releases[0].headers.authorization).toBe("Bearer test-token-G");
    // finish_task is reported before session/release.
    expect(finishCall!.at).toBeLessThan(broker.releases[0].at);
    for (let i = 0; i < 40 && isAlive(agentPid); i++) await Bun.sleep(25);
    expect(isAlive(agentPid)).toBe(false);
  }, 30000);

  test("a reset during the SIGTERM shutdown, before the release, still exits 3 and sends no release", async () => {
    const { broker, requests, start, until } = setup();
    const { worker } = start(30, { program: false });
    await broker.connected();
    // An operator reset that lands during the shutdown, before the release: the broker closes the socket
    // with 4000 and refuses the session's calls. That is still a reset (exit 3), not this worker's release.
    // (This fake answers every release with 200, so the answer waits until the close has arrived.)
    broker.handler = async (tool, body) => {
      if (tool !== "finish_task" || body.result !== "worker stopped") return undefined;
      broker.closeAll(4000, "Session reset by operator");
      await Bun.sleep(300);
      return { status: 409, json: { error: "session ended" } };
    };
    broker.assign(ACTOR, "rs1", "hold");
    await until(() => requests("session/prompt").length === 1, "the prompt");
    worker.kill("SIGTERM");
    expect(await worker.exited).toBe(3);
    expect(broker.calls.find(c => c.tool === "finish_task" && c.body.id === "rs1")?.body).toEqual({ id: "rs1", status: "failed", result: "worker stopped" });
    expect(broker.releases).toHaveLength(0);
  }, 30000);

  test("clean stop on SIGTERM while idle releases the session, exits 0, and kills the agent child", async () => {
    const { broker, requests, start, until } = setup();
    const { worker } = start(30, { program: false });
    await broker.connected();
    await until(() => requests("initialize").length === 1, "agent initialized");
    const agentPid = hostPidOf(requests("initialize")[0]);
    expect(agentPid).toBeGreaterThan(0);
    const wsSession = broker.connections[0].headers["x-ticket-session"];
    worker.kill("SIGTERM");
    expect(await worker.exited).toBe(0);
    expect(broker.releases).toHaveLength(1);
    expect(broker.releases[0].headers["x-ticket-session"]).toBe(wsSession);
    for (let i = 0; i < 40 && isAlive(agentPid); i++) await Bun.sleep(25);
    expect(isAlive(agentPid)).toBe(false);
  }, 30000);

  test("clean stop on SIGTERM kills a stuck prompt and agent ignoring SIGTERM (and its grandchildren) with SIGKILL: no orphans", async () => {
    const { broker, requests, start, until } = setup();
    const { worker } = start(30, {
      program: false,
      args: ["--cancel-grace", "1"],
      env: { FAKE_ACP_IGNORE_SIGTERM: "1", FAKE_ACP_SPAWN_GRANDCHILD: "1" },
    });
    await broker.connected();
    await until(() => requests("grandchild").length === 1 && requests("initialize").length === 1, "agent and grandchild started");
    const agentPid = hostPidOf(requests("initialize")[0]);
    const grandchildPid = hostPid(requests("grandchild")[0].pidns, requests("grandchild")[0].params.childPid as number);
    broker.assign(ACTOR, "stuck1", "never");
    await until(() => requests("session/prompt").length === 1, "the stuck prompt");
    expect(isAlive(agentPid)).toBe(true);
    expect(isAlive(grandchildPid)).toBe(true);
    worker.kill("SIGTERM");
    expect(await worker.exited).toBe(0);
    expect(requests("session/cancel")).toHaveLength(1);
    expect(broker.calls.find(c => c.tool === "finish_task" && c.body.id === "stuck1")?.body)
      .toEqual({ id: "stuck1", status: "failed", result: "worker stopped" });
    expect(broker.releases).toHaveLength(1);
    for (let i = 0; i < 40 && (isAlive(agentPid) || isAlive(grandchildPid)); i++) await Bun.sleep(25);
    expect(isAlive(agentPid)).toBe(false);
    expect(isAlive(grandchildPid)).toBe(false);
  }, 30000);

  test("a session reset (close 4000) cancels the prompt, does not release, kills the agent, and exits 3", async () => {
    const { broker, requests, start, until } = setup();
    const { worker, stderr } = start();
    await broker.connected();
    broker.assign(ACTOR, "z1", "hold");
    await until(() => requests("session/prompt").length === 1, "the prompt");
    const agentPid = hostPidOf(requests("initialize")[0]);
    expect(agentPid).toBeGreaterThan(0);
    const before = broker.calls.length;
    broker.closeAll(4000, "session reset");
    expect(await worker.exited).toBe(3);
    expect(requests("session/cancel")).toHaveLength(1);
    expect(broker.releases).toEqual([]);
    for (let i = 0; i < 40 && isAlive(agentPid); i++) await Bun.sleep(25);
    expect(isAlive(agentPid)).toBe(false);
    await Bun.sleep(200);
    expect(broker.calls.slice(before)).toEqual([]);
    expect(await stderr()).toContain("Session was reset by the operator. Not reconnecting");
  }, 30000);

  test("a reset that lands while claim_task is in flight starts no prompt", async () => {
    const { broker, requests, start } = setup();
    broker.handler = async tool => {
      if (tool !== "claim_task") return undefined;
      broker.closeAll(4000, "session reset");
      await Bun.sleep(300);
      return { json: { claimed_now: true, status: "running", body: "hold" } };
    };
    const { worker, stderr } = start();
    await broker.connected();
    broker.assign(ACTOR, "y1", "hold");
    expect(await worker.exited).toBe(3);
    expect(requests("session/prompt")).toEqual([]);
    expect(await stderr()).toContain("Ticket y1 not started: this worker's session was reset");
    expect(broker.calls.filter(call => call.tool === "finish_task")).toEqual([]);
  }, 30000);

  test("a 409 pinned-out upgrade is final: exit 4 (no release)", async () => {
    const { broker, start } = setup();
    broker.rejectUpgrade = { status: 409, json: { error: `${ACTOR} is pinned to another session; reset it from the dashboard` } };
    const { worker } = start();
    expect(await worker.exited).toBe(4);
    expect(broker.upgrades).toHaveLength(1);
    expect(broker.releases).toEqual([]);
  }, 30000);

  test("refuses to start as the coordinator", async () => {
    const { broker, start } = setup();
    broker.me = { json: { actor: ACTOR, coordinator: ACTOR, label: ACTOR, role: "coordinator" } };
    const { worker, stderr } = start();
    expect(await worker.exited).toBe(1);
    expect(await stderr()).toContain("an ACP agent worker must run as a worker");
  }, 30000);
});
