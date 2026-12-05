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

describe("codex worker", () => {
  describe("usage reports", () => {
    const iso = (seconds: number) => new Date(seconds * 1000).toISOString().replace(".000Z", "Z");
    const windows = (primary: number, primaryReset = 1_800_000_000) => [
      { id: "primary", label: "5 hours", used_percent: primary, resets_at: iso(primaryReset), window_minutes: 300 },
      { id: "secondary", label: "7 days", used_percent: 4, resets_at: iso(1_800_086_400), window_minutes: 10080 }];
    const fast = (poll: number, heartbeat = 600) => ["--usage-poll", String(poll), "--usage-heartbeat", String(heartbeat)];

    test("advertises usage refresh and reads and posts unchanged limits without starting a turn", async () => {
      const { broker, requests, start } = setup();
      start(30, { args: fast(600) });
      await broker.until(() => broker.usage.length === 1, 5000, "the initial usage report");
      expect(broker.upgrades[0]["x-ticket-capabilities"].split(",").map(token => token.trim())).toContain("usage-refresh");
      await Bun.sleep(15);
      broker.push({ kind: "new_event", id: "ignore-me", worker: "B", ticket_id: "ignore-me", message_id: 999 });
      broker.refreshUsage("read-now");
      await broker.until(() => broker.usage.length === 2, 4000, "the requested usage report");
      const [first, refresh] = broker.usage;
      expect(refresh.body).toEqual({ ...first.body, observed_at: expect.any(String) });
      expect(Date.parse(String(refresh.body.observed_at))).toBeGreaterThan(Date.parse(String(first.body.observed_at)));
      expect(refresh.headers).not.toHaveProperty("x-ticket-capabilities");
      expect(requests("account/rateLimits/read").map(entry => entry.params)).toEqual([
        { excludeResetCreditDetails: true }, { excludeResetCreditDetails: true },
      ]);
      expect(requests("turn/start")).toHaveLength(0);
      expect(broker.calls).toEqual([]);
    }, 15000);

    test("coalesces a burst of five usage refreshes while a running ticket completes normally", async () => {
      const { broker, requests, start, until } = setup();
      start(30, { args: fast(600), env: { FAKE_CODEX_RATE_STEP: "5" } });
      await broker.until(() => broker.usage.length === 1, 5000, "the initial usage report");
      broker.assign("B", "t1", "hold");
      await until(() => requests("turn/start").length === 1, "the running ticket");

      const post = Promise.withResolvers<void>();
      broker.usageHandler = async () => { await post.promise; return { json: { ok: true } }; };
      broker.refreshUsage("first");
      await broker.until(() => broker.usage.length === 2, 4000, "the in-flight report");
      for (let i = 0; i < 4; i++) broker.refreshUsage(`queued-${i}`);
      try {
        broker.message("B", "finish normally", { ticket_id: "t1" });
        const finished = await broker.call("finish_task", call => call.body.id === "t1", 3000);
        expect(finished.body.status).toBe("done");
        expect(broker.usage).toHaveLength(2);
      } finally {
        post.resolve();
      }

      await broker.until(() => broker.usage.length >= 3, 7000, "the coalesced follow-up");
      expect(broker.usage[2].at - broker.usage[1].at).toBeGreaterThan(4800);
      await Bun.sleep(5100);
      expect(broker.usage.map(entry => entry.body.windows)).toEqual([windows(10), windows(15), windows(20)]);
      expect(requests("account/rateLimits/read")).toHaveLength(3);
      expect(requests("turn/start")).toHaveLength(1);
      expect(requests("turn/interrupt")).toHaveLength(0);
    }, 18000);

    test("reports the mapped rate limits after connecting, and polling repeats nothing unchanged", async () => {
      const { broker, requests, start, until } = setup();
      start(30, { args: fast(0.2) });
      await broker.until(() => broker.usage.length === 1, 15000, "a usage report");
      const [first] = broker.usage;
      expect(first.body).toEqual({ source: "codex-app-server", plan: "pro", observed_at: expect.any(String),
        windows: windows(10), spend: null, tokens: null, blocked: null });
      expect(Date.parse(String(first.body.observed_at))).toBeGreaterThan(Date.now() - 60000);
      expect(first.headers["x-ticket-client"]).toBe("codex-worker");
      expect(first.headers["x-ticket-session"]).toBe(broker.upgrades[0]["x-ticket-session"]);
      expect(requests("account/read")).toHaveLength(1);
      expect(requests("account/rateLimits/read")[0].params).toEqual({ excludeResetCreditDetails: true });
      await until(() => requests("account/rateLimits/read").length >= 5, "several polls");
      expect(broker.usage).toHaveLength(1);
      expect(broker.calls).toHaveLength(0);
    }, 30000);

    test("polling reports every change", async () => {
      const { broker, start } = setup();
      start(30, { args: fast(0.2), env: { FAKE_CODEX_RATE_STEP: "5" } });
      await broker.until(() => broker.usage.length >= 3, 15000, "three usage reports");
      const used = broker.usage.map(entry => (entry.body.windows as { used_percent: number }[])[0].used_percent);
      expect(used.slice(0, 3)).toEqual([10, 15, 20]);
    }, 30000);

    test("merges an account/rateLimits/updated notification and reports it", async () => {
      const { broker, start } = setup();
      start(30, { args: fast(600) });
      await broker.until(() => broker.usage.length === 1, 15000, "a usage report");
      broker.assign("B", "t1", "ratelimit");
      await broker.until(() => broker.usage.length === 2, 15000, "the updated report");
      // The update is sparse: the secondary window and the plan keep their earlier values.
      expect(broker.usage[1].body).toEqual({ source: "codex-app-server", plan: "pro", observed_at: expect.any(String),
        windows: windows(77, 1_800_000_060), spend: null, tokens: null, blocked: null });
      expect((await broker.call("finish_task")).body.status).toBe("done");
    }, 30000);

    test("repeats unchanged usage as a heartbeat", async () => {
      const { broker, start } = setup();
      start(30, { args: fast(0.2, 0.7) });
      await broker.until(() => broker.usage.length >= 3, 15000, "heartbeat reports");
      const gaps = broker.usage.slice(1).map((entry, index) => entry.at - broker.usage[index].at);
      for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(600);
      expect(new Set(broker.usage.map(entry => JSON.stringify(entry.body.windows))).size).toBe(1);
    }, 30000);

    test("an API-key account reports the thread's tokens and cost from account/usage/read", async () => {
      const { broker, requests, start, until } = setup();
      const { worker, stderr } = start(30, { args: ["--reuse-thread", ...fast(0.2)], env: { FAKE_CODEX_ACCOUNT: "apikey" } });
      await broker.until(() => broker.usage.length === 1, 15000, "a usage report");
      expect(broker.usage[0].body).toEqual({ source: "codex-app-server", plan: null, observed_at: expect.any(String), windows: [],
        spend: { used_usd: 1.25, limit_usd: null, period: "session" },
        tokens: { input: 1300, output: 300, total: 1600, period: "session" }, blocked: null });
      const thread = `thread-${requests()[0].run}`;
      expect(requests("account/usage/read")[0].params).toEqual({ threadId: thread });
      await until(() => requests("account/rateLimits/read").length >= 4, "several polls");
      worker.kill();
      await worker.exited;
      expect((await stderr()).match(/Usage: account\/rateLimits\/read failed/g)).toHaveLength(1);
      expect(broker.usage).toHaveLength(1);
    }, 30000);

    test("App Server and broker usage errors are logged once and never affect tickets", async () => {
      const failing = setup();
      const one = failing.start(30, { args: fast(0.2), env: { FAKE_CODEX_ACCOUNT: "fail" } });
      await failing.broker.connected();
      failing.broker.assign("B", "t1", "quick");
      expect((await failing.broker.call("finish_task")).body.status).toBe("done");
      await failing.until(() => failing.requests("account/rateLimits/read").length >= 4, "several polls");
      one.worker.kill();
      await one.worker.exited;
      const log = await one.stderr();
      expect(log.match(/Usage: account\/read failed/g)).toHaveLength(1);
      expect(log.match(/Usage: account\/rateLimits\/read failed/g)).toHaveLength(1);
      expect(failing.broker.usage).toHaveLength(0);

      const rejected = setup();
      rejected.broker.usageHandler = () => ({ status: 500, json: { error: "database down" } });
      const two = rejected.start(30, { args: fast(0.2) });
      await rejected.broker.until(() => rejected.broker.usage.length >= 3, 15000, "retried reports");
      rejected.broker.assign("B", "t2", "quick");
      expect((await rejected.broker.call("finish_task")).body.status).toBe("done");
      rejected.broker.usageHandler = undefined;
      const accepted = rejected.broker.usage.length;
      await rejected.broker.until(() => rejected.broker.usage.length === accepted + 1, 15000, "the accepted report");
      await Bun.sleep(800);
      expect(rejected.broker.usage).toHaveLength(accepted + 1);
      two.worker.kill();
      await two.worker.exited;
      expect((await two.stderr()).match(/Usage: post failed \(broker returned HTTP 500: database down\)/g)).toHaveLength(1);
    }, 60000);

    test("reports nothing after a session reset", async () => {
      const { broker, start } = setup();
      const { worker } = start(30, { args: fast(0.2), env: { FAKE_CODEX_RATE_STEP: "5" } });
      await broker.until(() => broker.usage.length >= 2, 15000, "usage reports");
      broker.assign("B", "t1", "hold");
      await broker.call("claim_task");
      const closed = performance.now();
      broker.closeAll(4000, "session reset");
      expect(await worker.exited).toBe(3);
      await Bun.sleep(600);
      // A report already in flight may land just after the close; nothing may start after it.
      expect(broker.usage.filter(entry => entry.at > closed + 100)).toEqual([]);
    }, 30000);

    test("a reset that lands while claim_task is in flight starts no turn", async () => {
      const { broker, requests, start } = setup();
      // The claim is answered only after the broker closed the session (code 4000).
      broker.handler = async tool => {
        if (tool !== "claim_task") return undefined;
        broker.closeAll(4000, "session reset");
        await Bun.sleep(300);
        return { json: { claimed_now: true, status: "running", body: "hold" } };
      };
      const { worker, stderr } = start(30);
      await broker.connected();
      broker.assign("B", "t1", "hold");
      expect(await worker.exited).toBe(3);
      expect(requests("turn/start")).toEqual([]);
      expect(await stderr()).toContain("Ticket t1 not started: this worker's session was reset");
      expect(broker.calls.filter(call => call.tool === "finish_task")).toEqual([]);
    }, 30000);

    test("a pinned-out 409 on a usage report ends the session with exit 4", async () => {
      const { broker, start } = setup();
      broker.usageHandler = () => ({ status: 409, json: { error: "B is pinned to another session; reset it from the dashboard" } });
      const { worker } = start(30, { args: fast(0.2) });
      expect(await worker.exited).toBe(4);
      expect(broker.usage).toHaveLength(1);
      expect(broker.upgrades).toHaveLength(1);
    }, 30000);
  });
});

describe("codex worker blocked state", () => {
  type Blocked = { reason: string; message: string; since: string } | null;
  const last = (broker: FakeBroker) => broker.usage.at(-1)!.body as { blocked: Blocked; windows: { id: string; used_percent: number }[] };
  async function boot(env: Record<string, string> = {}) {
    const fixture = setup();
    const run = fixture.start(30, { args: ["--usage-poll", "600"], env });
    await fixture.broker.until(() => fixture.broker.usage.length === 1, 15000, "the first usage report");
    expect(last(fixture.broker).blocked).toBeNull();
    return { ...fixture, ...run };
  }
  const finished = (broker: FakeBroker, id: string) => broker.call("finish_task", call => call.body.id === id);

  test("an out-of-credits turn blocks at once; a rate-limit update does not clear it, a completed turn does", async () => {
    const { broker } = await boot();
    broker.assign("B", "t1", "nocredits");
    expect((await finished(broker, "t1")).body.status).toBe("failed");
    await broker.until(() => last(broker).blocked !== null, 15000, "a blocked report");
    const blocked = last(broker).blocked!;
    expect(blocked).toEqual({ reason: "credits", message: "Your workspace is out of credits. Add credits to continue.", since: expect.any(String) });
    expect(Math.abs(Date.parse(blocked.since) - Date.now())).toBeLessThan(60000);
    // Headroom in the windows does not clear a credits block, and an ordinary failure keeps it.
    broker.assign("B", "t2", "headroomfail");
    await finished(broker, "t2");
    await broker.until(() => last(broker).windows[0]?.used_percent === 60, 15000, "the rate-limit update");
    expect(last(broker).blocked).toEqual(blocked);
    broker.assign("B", "t3", "quick");
    await finished(broker, "t3");
    await broker.until(() => last(broker).blocked === null, 15000, "the cleared report");
  }, 30000);

  test("a quota failure blocks; a rate-limit update with every window below 100% clears it", async () => {
    const { broker } = await boot();
    broker.assign("B", "t1", "quotafail");
    await finished(broker, "t1");
    await broker.until(() => last(broker).blocked?.reason === "quota", 15000, "a quota block");
    expect(last(broker).blocked!.message).toBe("You've hit your usage limit. Try again later.");
    expect(last(broker).windows[0].used_percent).toBe(100);
    broker.assign("B", "t2", "headroomfail");
    await finished(broker, "t2");
    await broker.until(() => last(broker).windows[0]?.used_percent === 60, 15000, "the headroom update");
    expect(last(broker).blocked).toBeNull();
    // The ordinary failure that followed did not block again.
    await Bun.sleep(300);
    expect(last(broker).blocked).toBeNull();
  }, 30000);

  test("an ordinary failure does not block", async () => {
    const { broker } = await boot();
    broker.assign("B", "t1", "plainfail");
    expect((await finished(broker, "t1")).body.result).toContain("Internal server error");
    broker.assign("B", "t2", "quick");
    await finished(broker, "t2");
    await Bun.sleep(300);
    expect(broker.usage.every(entry => (entry.body as { blocked: Blocked }).blocked === null)).toBe(true);
  }, 30000);

  test("the blocked message holds no token or environment value and stays one line of at most 300 characters", async () => {
    const secret = "fake-codex-secret-value-12345";
    const { broker, worker, stderr } = await boot({ FAKE_CODEX_SECRET: secret });
    broker.assign("B", "t1", "secretfail");
    await finished(broker, "t1");
    await broker.until(() => last(broker).blocked !== null, 15000, "a blocked report");
    const { reason, message } = last(broker).blocked!;
    expect(reason).toBe("credits");
    expect(message).toStartWith("Out of credits for key [redacted] (Authorization: Bearer [redacted]) with [redacted] second line");
    for (const text of [secret, "sk-live-ABCDEFGH12345678", "abc.def.ghi", "\n"]) expect(message).not.toContain(text);
    expect(Array.from(message).length).toBeLessThanOrEqual(300);
    worker.kill();
    await worker.exited;
    expect(JSON.stringify(broker.usage)).not.toContain(secret);
    expect(await stderr()).not.toContain(secret);
  }, 30000);
});
