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
  test("quota and rate-limit errors post blocked; a successful prompt clears it; tokens add up per session", async () => {
    const { broker, start, finished, until } = setup();
    start();
    await broker.connected();
    await until(() => broker.usage.length >= 1, "the first usage report");
    expect(broker.usage[0].body).toMatchObject({ source: "gemini", plan: null, windows: [], tokens: null, blocked: null });
    broker.assign(ACTOR, "u1", "quota");
    await finished("u1");
    await until(() => broker.usage.some(u => (u.body.blocked as any)?.reason === "quota"), "blocked quota");
    const blocked = broker.usage.find(u => (u.body.blocked as any)?.reason === "quota")!.body.blocked as any;
    expect(blocked.message).toContain("RESOURCE_EXHAUSTED");
    expect(blocked.since).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect((broker.calls.find(c => c.tool === "finish_task" && c.body.id === "u1")!.body.result as string)).toContain("(worker blocked: quota)");
    broker.assign(ACTOR, "u2", "ratelimit");
    await finished("u2");
    await until(() => broker.usage.some(u => (u.body.blocked as any)?.reason === "rate_limit"), "blocked rate_limit");
    broker.assign(ACTOR, "u3", "quick");
    await finished("u3");
    await until(() => broker.usage.at(-1)!.body.blocked === null && broker.usage.at(-1)!.body.tokens !== null, "cleared");
    expect(broker.usage.at(-1)!.body.tokens).toEqual({ input: 10, output: 5, total: 15, period: "session" });
    broker.assign(ACTOR, "u4", "quick");
    await finished("u4");
    await until(() => (broker.usage.at(-1)!.body.tokens as any)?.total === 30, "summed tokens");
  }, 30000);

  test("a quota block clears itself after the error's retry hint and is reported at once; billing stays", async () => {
    const { broker, start, finished, until } = setup();
    start();
    await broker.connected();
    broker.assign(ACTOR, "v1", "quotaretry");
    await finished("v1");
    await until(() => broker.usage.some(u => (u.body.blocked as any)?.reason === "quota"), "blocked quota");
    const blockedAt = performance.now();
    // No prompt runs: the timer clears it about 1 s later (the RetryInfo retryDelay).
    await until(() => broker.usage.at(-1)!.body.blocked === null, "the block cleared by its hint", 5000);
    expect(performance.now() - blockedAt).toBeGreaterThan(700);
    broker.assign(ACTOR, "v2", "billing");
    await finished("v2");
    await until(() => (broker.usage.at(-1)!.body.blocked as any)?.reason === "billing", "blocked billing");
    await Bun.sleep(1500);
    expect((broker.usage.at(-1)!.body.blocked as any)?.reason).toBe("billing");
  }, 30000);

  test("without a hint a quota block lasts TICKET_GEMINI_QUOTA_TTL_MINUTES", async () => {
    const { broker, start, finished, until } = setup();
    start(30, { env: { TICKET_GEMINI_QUOTA_TTL_MINUTES: "0.02" } });
    await broker.connected();
    broker.assign(ACTOR, "ttl1", "quota");
    await finished("ttl1");
    await until(() => broker.usage.some(u => (u.body.blocked as any)?.reason === "quota"), "blocked quota");
    await until(() => broker.usage.at(-1)!.body.blocked === null, "the block cleared by the TTL", 5000);
  }, 30000);

  test("usage_refresh is answered with the current snapshot", async () => {
    const { broker, start, until } = setup();
    start();
    await broker.connected();
    await until(() => broker.usage.length === 1, "the first report");
    broker.refreshUsage();
    await until(() => broker.usage.length === 2, "the refresh report");
    expect(broker.usage[1].body).toMatchObject({ source: "gemini", blocked: null });
    expect(broker.usage[1].headers["x-ticket-client"]).toBe("gemini-worker");
  }, 30000);
});
