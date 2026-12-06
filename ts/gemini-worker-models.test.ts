// The Gemini worker against a fake broker and the fake ACP agent (ts/testing/fake-acp.ts), spawned
// like `gemini --acp`. No real Gemini CLI runs and nothing touches ~/.gemini. The worker runs with session
// containment on unless a test turns it off.
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GeminiUsage } from "./gemini-usage";
import { PROFILES, agentRetryHintMs, limitNotice } from "./gemini-worker";
import { FakeBroker } from "./testing/fake-broker";

const root = join(import.meta.dir, "..");
const ACTOR = "worker1-gemini";
const EMAIL = "owner@example.com";
const SECRET = "ya29.SECRET-ACCESS-TOKEN-should-never-appear";
type Logged = { pid: number; pidns: string; instance: string; method: string; params: any; args: string[] };

const procPids = () => readdirSync("/proc").filter(name => /^\d+$/.test(name)).map(Number);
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
  test("reports its models; model_config switches the model live and is acknowledged; null goes back to the CLI default", async () => {
    const { broker, requests, start, finished, until } = setup();
    start();
    await broker.connected();
    await until(() => broker.modelConfigs.length >= 1, "the model report");
    expect(broker.modelConfigs[0].body).toEqual({
      current: { model: "auto", effort: null },
      models: [{ id: "auto", label: "Auto", efforts: [], default_effort: null },
        { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", efforts: [], default_effort: null },
        { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", efforts: [], default_effort: null },
        { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", efforts: [], default_effort: null }],
      applies: "live", applied_request_id: null, observed_at: expect.any(String) });
    broker.push({ kind: "model_config", model: "gemini-2.5-pro", effort: null, request_id: "req-1" });
    await until(() => broker.modelConfigs.some(m => m.body.applied_request_id === "req-1"), "the applied report");
    const applied = broker.modelConfigs.find(m => m.body.applied_request_id === "req-1")!.body;
    expect(applied).toMatchObject({ current: { model: "gemini-2.5-pro", effort: null }, applies: "live" });
    expect(requests("session/set_model").map(r => r.params.modelId)).toEqual(["gemini-2.5-pro"]);
    broker.assign(ACTOR, "m1", "quick");
    expect((await finished("m1")).body.result).toBe("Done m1 with gemini-2.5-pro");
    broker.push({ kind: "model_config", model: null, effort: null, request_id: "req-2" });
    await until(() => broker.modelConfigs.some(m => m.body.applied_request_id === "req-2"), "the reset report");
    expect(broker.modelConfigs.find(m => m.body.applied_request_id === "req-2")!.body.current).toEqual({ model: "auto", effort: null });
    // A model the agent does not know: still acknowledged, the current model unchanged.
    broker.push({ kind: "model_config", model: "gemini-9", effort: null, request_id: "req-3" });
    await until(() => broker.modelConfigs.some(m => m.body.applied_request_id === "req-3"), "the refused report");
    expect(broker.modelConfigs.find(m => m.body.applied_request_id === "req-3")!.body.current).toEqual({ model: "auto", effort: null });
  }, 30000);

  test("the chosen model survives an agent restart (applied to the new session)", async () => {
    const { broker, requests, start, finished, until } = setup();
    start();
    await broker.connected();
    await until(() => broker.modelConfigs.length >= 1, "the model report");
    broker.push({ kind: "model_config", model: "gemini-2.5-flash", effort: null, request_id: "req-f" });
    await until(() => broker.modelConfigs.some(m => m.body.applied_request_id === "req-f"), "applied");
    broker.assign(ACTOR, "x1", "die");
    expect((await finished("x1")).body.result).toContain("exited");
    await until(() => requests("initialize").length === 2, "the restarted agent");
    broker.assign(ACTOR, "x2", "quick");
    expect((await finished("x2")).body.result).toBe("Done x2 with gemini-2.5-flash");
    const x2Session = requests("session/prompt").at(-1)!.params.sessionId;
    expect(requests("session/set_model").some(r => r.params.sessionId === x2Session && r.params.modelId === "gemini-2.5-flash")).toBe(true);
  }, 30000);

  test("agy: a ticket's run model does not outlive an agent crash; the next ticket runs on the operator default", async () => {
    // agy keeps a session's model across session/load: the reloaded shared session comes back on the ticket's model.
    const { broker, requests, start, finished, until } = setup();
    start(30, { program: false, args: ["--reuse-session"], env: { FAKE_ACP_AGY_MODELS: "1" } });
    await broker.connected();
    broker.assign(ACTOR, "t1", "die", { model: "claude-opus-5-5", effort: "high", tier: "M", source: "tier" });
    expect((await finished("t1")).body.result).toContain("exited");
    expect(requests("session/set_model").map(r => r.params.modelId)).toEqual(["claude-opus-5-5-high"]);
    await until(() => requests("initialize").length === 2, "the restarted agent");
    broker.assign(ACTOR, "t2", "quick");
    expect((await finished("t2")).body.result).toBe("Done t2 with gemini-4-neon-medium");
  }, 30000);

  test("agy's flat model list: one base model per family with its efforts (xhigh too); a choice selects the combined ID", async () => {
    const { broker, requests, start, finished, until } = setup();
    start(30, { program: false, env: { FAKE_ACP_AGY_MODELS: "1" } });
    await broker.connected();
    await until(() => broker.modelConfigs.length >= 1, "the model report");
    expect(broker.modelConfigs[0].body).toMatchObject({
      current: { model: "gemini-4-neon", effort: "medium" },
      models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh"] },
        { id: "claude-opus-5-5", label: "Claude Opus 5.5", efforts: ["low", "medium", "high"] },
        { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", efforts: ["low", "medium", "high"] }],
    });
    broker.push({ kind: "model_config", model: "gemini-4-neon", effort: "xhigh", request_id: "neon-xh" });
    await until(() => broker.modelConfigs.some(m => m.body.applied_request_id === "neon-xh"), "applied");
    expect(broker.modelConfigs.find(m => m.body.applied_request_id === "neon-xh")!.body.current).toEqual({ model: "gemini-4-neon", effort: "xhigh" });
    expect(requests("session/set_model").map(r => r.params.modelId)).toContain("gemini-4-neon-xhigh");
    broker.assign(ACTOR, "nx1", "quick");
    expect((await finished("nx1")).body.result).toBe("Done nx1 with gemini-4-neon-xhigh");
  }, 30000);

  test("agy with config options (1.5.24): a ticket's run model and effort are selected as the model and thought_level options", async () => {
    // Its "<model>-<level>" `models` IDs are not session/set_model IDs there: that call would fail and the ticket would
    // silently run on the operator's model.
    const { broker, requests, start, finished } = setup();
    start(30, { program: false, env: { FAKE_ACP_CONFIG_OPTIONS: "1", FAKE_ACP_CONFIG_MODEL: "gemini-4-neon" } });
    await broker.connected();
    broker.assign(ACTOR, "cfg-run", "quick", { model: "claude-opus", effort: "high", tier: null, source: "explicit" });
    expect((await finished("cfg-run")).body.result).toBe("Done cfg-run with claude-opus/high");
    const session = requests("session/prompt").at(-1)!.params.sessionId;
    expect(requests("session/set_config_option").filter(r => r.params.sessionId === session)
      .map(r => [r.params.configId, r.params.value])).toEqual([["model", "claude-opus"], ["thought_level", "high"]]);
    expect(requests("session/set_model")).toEqual([]);
  }, 30000);

  test("agy with config options, --reuse-session: after a ticket's run the shared session gets the operator's model and level back as options, without a restart", async () => {
    const { broker, requests, start, finished, until } = setup();
    start(30, { program: false, args: ["--reuse-session"], env: { FAKE_ACP_CONFIG_OPTIONS: "1", FAKE_ACP_CONFIG_MODEL: "gemini-4-neon" } });
    await broker.connected();
    await until(() => broker.modelConfigs.length >= 1, "the model report");
    // No effort: the restore still sends the level (the first session's), since the ticket changed it.
    broker.push({ kind: "model_config", model: "claude-opus", effort: null, request_id: "op" });
    await until(() => broker.modelConfigs.some(m => m.body.applied_request_id === "op"), "the operator's model");
    broker.assign(ACTOR, "rs1", "quick", { model: "gemini-4-neon", effort: "high", tier: "M", source: "tier" });
    expect((await finished("rs1")).body.result).toBe("Done rs1 with gemini-4-neon/high");
    broker.assign(ACTOR, "rs2", "quick");
    expect((await finished("rs2")).body.result).toBe("Done rs2 with claude-opus/medium");
    expect(requests("initialize").length).toBe(1);
    expect(requests("session/set_model")).toEqual([]);
  }, 30000);

  test("without session/set_model the model applies by restarting the agent with -m", async () => {
    const { broker, requests, start, finished, until } = setup();
    start(30, { env: { FAKE_ACP_NO_SET_MODEL: "1" } });
    await broker.connected();
    await until(() => broker.modelConfigs.length >= 1, "the model report");
    broker.push({ kind: "model_config", model: "gemini-2.5-flash", effort: null, request_id: "req-r" });
    await until(() => broker.modelConfigs.some(m => m.body.applied_request_id === "req-r"), "applied");
    expect(broker.modelConfigs.find(m => m.body.applied_request_id === "req-r")!.body)
      .toMatchObject({ applies: "restart", current: { model: "gemini-2.5-flash", effort: null } });
    await until(() => requests("initialize").length === 2, "the restarted agent");
    expect(requests("initialize")[1].args).toEqual(["--acp", "--approval-mode", "yolo", "--skip-trust", "-m", "gemini-2.5-flash"]);
    broker.assign(ACTOR, "r1", "quick");
    expect((await finished("r1")).body.result).toBe("Done r1 with gemini-2.5-flash");
  }, 30000);

  test("without session/set_model a change during a prompt restarts the agent once the prompt ends", async () => {
    const { broker, requests, start, finished, until } = setup();
    start(30, { env: { FAKE_ACP_NO_SET_MODEL: "1", FAKE_ACP_SLOW_MS: "1500" } });
    await broker.connected();
    await until(() => broker.modelConfigs.length >= 1, "the model report");
    broker.assign(ACTOR, "w1", "slow");
    await until(() => requests("session/prompt").length === 1, "the prompt");
    broker.push({ kind: "model_config", model: "gemini-2.5-pro", effort: null, request_id: "req-w" });
    await until(() => broker.modelConfigs.some(m => m.body.applied_request_id === "req-w"), "acknowledged");
    // The running prompt is not cut short by the restart.
    expect((await finished("w1")).body).toMatchObject({ status: "done", result: "Done w1 with auto" });
    await until(() => requests("initialize").length === 2, "the restart after the prompt");
    expect(requests("initialize")[1].args.slice(-2)).toEqual(["-m", "gemini-2.5-pro"]);
    broker.assign(ACTOR, "w2", "quick");
    expect((await finished("w2")).body.result).toBe("Done w2 with gemini-2.5-pro");
    // Back to the CLI default: a restart without -m.
    broker.push({ kind: "model_config", model: null, effort: null, request_id: "req-d" });
    await until(() => broker.modelConfigs.some(m => m.body.applied_request_id === "req-d"), "acknowledged");
    expect(broker.modelConfigs.find(m => m.body.applied_request_id === "req-d")!.body.current).toEqual({ model: "auto", effort: null });
    await until(() => requests("initialize").length === 3, "the restart without -m");
    expect(requests("initialize")[2].args).toEqual(["--acp", "--approval-mode", "yolo", "--skip-trust"]);
  }, 40000);
});

/** setup(), for tests that read the worker's log while it runs (start(...).partial). */
function setupWithLog() {
  const context = setup();
  let last: ReturnType<typeof context.start> | undefined;
  return { ...context, start: (...args: Parameters<typeof context.start>) => (last = context.start(...args)), partial: () => last?.partial() ?? "" };
}

describe("agent profiles", () => {
  test("the gemini profile spawns `gemini --acp --approval-mode yolo --skip-trust` and reads the Google account", async () => {
    const { broker, requests, start, finished } = setup();
    start(30, { program: false, args: ["--profile", "gemini"] });
    await broker.connected();
    broker.assign(ACTOR, "pg1", "quick");
    expect((await finished("pg1")).body).toMatchObject({ status: "done", result: "Done pg1 with auto" });
    expect(requests("initialize")[0].args).toEqual(["--acp", "--approval-mode", "yolo", "--skip-trust"]);
    // YOLO: no permission round trip for the tool call.
    expect(requests("response")).toEqual([]);
    expect(broker.connections[0].headers["x-ticket-account"]).toBe(EMAIL);
  }, 30000);

  test("the default profile is agy: `agy acp --dangerously-skip-permissions --disable-telemetry`, no account guessed", async () => {
    const { broker, requests, start, finished, partial, until } = setupWithLog();
    start(30, { program: false });
    await broker.connected();
    broker.assign(ACTOR, "pa1", "quick");
    expect((await finished("pa1")).body).toMatchObject({ status: "done", result: "Done pa1 with auto" });
    expect(requests("initialize")[0].args).toEqual(["acp", "--dangerously-skip-permissions", "--disable-telemetry"]);
    // The flag approves tools: no permission round trip.
    expect(requests("response")).toEqual([]);
    // google_accounts.json exists in this home, but agy does not read it.
    expect(broker.connections[0].headers["x-ticket-account"]).toBeUndefined();
    expect(partial()).toContain("Agent: Antigravity (agy) (profile agy)");
    // `agy usage` ran at connect: the four real rows, the Claude/GPT family not in use.
    await until(() => broker.usage.some(u => (u.body.windows as any[]).length === 4), "the agy usage windows");
    expect(requests("cli usage").length).toBeGreaterThanOrEqual(1);
  }, 30000);

  test("without --dangerously-skip-permissions every tool call is approved through request_permission (allow_always)", async () => {
    const { broker, requests, start, finished, partial } = setupWithLog();
    start(30, { program: false, args: ["--agent-cmd", "agy acp"] });
    await broker.connected();
    broker.assign(ACTOR, "pf1", "quick");
    expect((await finished("pf1")).body).toMatchObject({ status: "done", result: "Done pf1 with auto" });
    expect(requests("initialize")[0].args).toEqual(["acp"]);
    expect(requests("response").map(r => r.params)).toEqual([{ outcome: { outcome: "selected", optionId: "allow-always" } }]);
    expect(partial()).toContain("Approved Read file");
  }, 30000);

  test("--agent-cmd: argv with quotes, no shell; TICKET_AGENT_CMD works the same; an empty command is refused", async () => {
    const { broker, requests, start, finished, gemini } = setup();
    start(30, { program: false, args: ["--agent-cmd", `'${gemini}' acp --flag 'two words' "say \\"hi\\"" $HOME;echo`] });
    await broker.connected();
    broker.assign(ACTOR, "ac1", "quick");
    await finished("ac1");
    expect(requests("initialize")[0].args).toEqual(["acp", "--flag", "two words", 'say "hi"', "$HOME;echo"]);
    const empty = setup();
    const refused = empty.start(30, { program: false, env: { TICKET_AGENT_CMD: "   " } });
    expect(await refused.worker.exited).toBe(1);
    expect(await refused.stderr()).toContain("--agent-cmd is empty");
    const unknown = setup();
    const bad = unknown.start(30, { program: false, args: ["--profile", "claude"] });
    expect(await bad.worker.exited).toBe(1);
    expect(await bad.stderr()).toContain("Unknown agent profile claude; use gemini or agy");
  }, 40000);

  test("an agent without loadSession starts a new session each time (--reuse-session); without set_model or a model argument (agy) the model stays pending", async () => {
    const { broker, requests, start, finished, until } = setup();
    const env = { TICKET_AGENT_PROFILE: "agy", FAKE_ACP_NO_LOAD: "1", FAKE_ACP_NO_SET_MODEL: "1" };
    const first = start(30, { program: false, args: ["--reuse-session"], env });
    await broker.connected();
    await until(() => broker.modelConfigs.length >= 1, "the model report");
    broker.push({ kind: "model_config", model: "gemini-2.5-pro", effort: null, request_id: "req-agy" });
    await until(() => broker.modelConfigs.some(m => m.body.applied_request_id === "req-agy"), "acknowledged");
    // Reported as restart, but the agent still runs its own model: the broker keeps it pending.
    expect(broker.modelConfigs.find(m => m.body.applied_request_id === "req-agy")!.body)
      .toMatchObject({ applies: "restart", current: { model: "auto", effort: null } });
    // A new ACP session in a new process (no model flag exists): the model is what the agent reports.
    await until(() => requests("initialize").length === 2 && requests("session/new").length === 2, "the restart for a new session");
    expect(first.partial()).toContain("has neither session/set_model nor a model argument");
    first.worker.kill("SIGTERM");
    await first.worker.exited;
    const second = start(30, { program: false, args: ["--reuse-session"], env });
    await broker.until(() => broker.connections.length === 1, 15000, "a reconnect");
    broker.assign(ACTOR, "nl1", "quick");
    await finished("nl1");
    expect(requests("session/load")).toEqual([]);
    expect(requests("session/new")).toHaveLength(3);
    expect(second.partial()).toContain("has no session/load: starting a new session");
  }, 40000);

  test("an agent that advertises no models reports models []", async () => {
    const { broker, start, until } = setup();
    start(30, { env: { FAKE_ACP_NO_MODELS: "1" } });
    await broker.connected();
    await until(() => broker.modelConfigs.length >= 1, "the model report");
    expect(broker.modelConfigs[0].body).toMatchObject({ models: [], current: { model: null, effort: null } });
  }, 30000);

  test("unknown notifications and update kinds are ignored, logged once", async () => {
    const { broker, start, finished, partial } = setupWithLog();
    start(30, { env: { FAKE_ACP_UNKNOWN: "1" } });
    await broker.connected();
    broker.assign(ACTOR, "un1", "quick");
    broker.assign(ACTOR, "un2", "quick");
    expect((await finished("un2")).body).toMatchObject({ status: "done", result: "Done un2 with auto" });
    expect((await finished("un1")).body.status).toBe("done");
    const log = partial();
    expect(log.split("Ignoring the unknown Gemini CLI notification _fake/telemetry").length - 1).toBe(1);
    expect(log.split("Ignoring the unknown session/update kind brand_new_kind").length - 1).toBe(1);
  }, 30000);

  for (const profile of ["gemini", "agy"]) {
    test(`the quota block TTL works under the ${profile} profile`, async () => {
      const { broker, start, finished, until } = setup();
      start(30, { program: false, env: { TICKET_AGENT_PROFILE: profile, TICKET_GEMINI_QUOTA_TTL_MINUTES: "0.02" } });
      await broker.connected();
      broker.assign(ACTOR, "tt1", "quota");
      await finished("tt1");
      await until(() => broker.usage.some(u => (u.body.blocked as any)?.reason === "quota"), "blocked quota");
      await until(() => broker.usage.at(-1)!.body.blocked === null, "cleared by the TTL", 5000);
      expect(broker.usage.at(-1)!.body.source).toBe("gemini");
    }, 30000);
  }
});

describe("agy limit notices", () => {
  /** agy 1.5.x ends the prompt normally (end_turn) with this as its whole answer, as seen live on worker1-gemini. */
  const NOTICE = "Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 4h52m58s.";
  const RESET_MS = (4 * 3600 + 52 * 60 + 58) * 1000;

  test("limitNotice and agentRetryHintMs: agy's notice and Gemini's hints, but no ordinary answer", () => {
    expect(limitNotice(NOTICE)).toBe(NOTICE);
    expect(limitNotice(`  ${NOTICE}\n`)).toBe(NOTICE);
    for (const text of ["Rate limit exceeded. Try again later.", "You have reached your quota for today. Resets in 2h.",
      "RESOURCE_EXHAUSTED: please retry in 30s"]) expect(limitNotice(text)).toBe(text);
    for (const text of [undefined, "", "PONG", "Done: quota reached handling is now tested.", "Fixed the quota exceeded bug.",
      "The rate limit was hit by the tests, so I added a retry.", `Third-party quota reached. Resets in 1h. ${"x".repeat(600)}`])
      expect(limitNotice(text)).toBeUndefined();
    expect(agentRetryHintMs(NOTICE)).toBe(RESET_MS);
    expect(agentRetryHintMs("Resets in 1d 2h")).toBe(26 * 3_600_000);
    expect(agentRetryHintMs("resets in 30m")).toBe(1_800_000);
    expect(agentRetryHintMs("Please retry in 1.5s. Resets in 2h")).toBe(1500);
    expect(agentRetryHintMs("Resets in 9d")).toBeUndefined();
    expect(agentRetryHintMs("Quota exceeded")).toBeUndefined();
    expect(PROFILES.agy.retryHint).toBe(agentRetryHintMs);
    // As an ACP error message the same text blocks as a quota until the reset.
    const usage = new GeminiUsage(() => 1_000_000, {}, 60, PROFILES.agy);
    expect(usage.promptFailed(429, NOTICE)).toBe("quota");
    expect(usage.clearsAt).toBe(1_000_000 + RESET_MS);
  });

  test("a ticket answered with agy's quota notice fails, blocks the worker until the reset, refreshes agy usage; so does idle chat", async () => {
    const { broker, requests, start, finished, until, dir } = setup();
    // The fake ACP agent behind a filter that turns its canned "BLOCKED: missing credentials" answer into
    // agy's notice; the agy shim on PATH runs it (also for `agy usage`).
    const filter = join(dir, "agy-notice.ts");
    writeFileSync(filter, `import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
const child = spawn(process.execPath, [${JSON.stringify(join(import.meta.dir, "testing", "fake-acp.ts"))}, ...process.argv.slice(2)],
  { stdio: ["inherit", "pipe", "inherit"] });
createInterface({ input: child.stdout! }).on("line", line =>
  process.stdout.write(line.replaceAll("BLOCKED: missing credentials", ${JSON.stringify(NOTICE)}) + "\\n"));
child.on("exit", code => process.exit(code ?? 1));
`);
    writeFileSync(join(dir, "bin", "agy"), `#!/bin/sh\nexec "${process.execPath}" "${filter}" "$@"\n`);
    chmodSync(join(dir, "bin", "agy"), 0o700);
    start(30, { program: false, env: { TICKET_AGENT_PROFILE: "agy" } });
    await broker.connected();
    await until(() => requests("cli usage").length >= 1, "the first agy usage");
    const usageRuns = requests("cli usage").length;

    broker.assign(ACTOR, "lim1", "blocked");
    const startedAt = Date.now();
    const result = (await finished("lim1")).body;
    expect(result.status).toBe("failed");
    expect(result.result).toContain(`Antigravity (agy) hit a usage limit and did not do ticket lim1: ${NOTICE} (worker blocked: quota until `);
    const until_ = Date.parse(/until (\S+)\)/.exec(result.result as string)![1]);
    expect(Math.abs(until_ - (startedAt + RESET_MS))).toBeLessThan(15_000);
    await until(() => broker.usage.some(u => (u.body.blocked as any)?.reason === "quota"), "blocked quota");
    expect((broker.usage.find(u => (u.body.blocked as any)?.reason === "quota")!.body.blocked as any).message).toContain("Third-party quota reached");
    await until(() => requests("cli usage").length > usageRuns, "a usage refresh after the notice");

    // Idle chat that gets the notice: the operator is told, and the worker stays blocked.
    broker.message(ACTOR, "blocked");
    const reply = await broker.call("reply", call => String(call.body.body).includes("hit a usage limit"), 20000);
    expect(reply.body.body).toContain(`Antigravity (agy) hit a usage limit: ${NOTICE} (worker blocked: quota until `);
    expect((broker.usage.at(-1)!.body.blocked as any)?.reason).toBe("quota");

    // A normal answer clears the block, as after any quota error.
    broker.assign(ACTOR, "lim2", "quick");
    expect((await finished("lim2")).body.status).toBe("done");
    await until(() => broker.usage.at(-1)!.body.blocked === null, "cleared by a working prompt");
  }, 40000);
});

function sonnetAgent(dir: string) {
  const script = join(dir, "sonnet-acp.ts");
  writeFileSync(script, `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const base = "claude-sonnet-5-5";
const availableModels = [
  ...["low", "medium", "high"].map(level => ({ modelId: base + "-" + level, name: "Claude Sonnet 5.5 (" + level + ")" })),
  { modelId: "standalone-high", name: "Standalone High" },
];
const config = process.env.SONNET_CONFIG;
const configModels = config === "base"
  ? [{ modelId: base, name: "Claude Sonnet 5.5" }, availableModels.at(-1)] : availableModels;
const configOptions = model => config !== "models" ? [{
  id: "model", category: "model", type: "select",
  currentValue: config === "base" && model.startsWith(base + "-") ? base : model,
  options: configModels.map(({ modelId, name }) => ({ value: modelId, name })),
}] : undefined;
const sessions = new Map();
const send = frame => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (!method) return;
  appendFileSync(process.env.FAKE_ACP_LOG, JSON.stringify({ method, params }) + "\\n");
  const reply = result => send({ id, result });
  const { sessionId, modelId, value } = params ?? {};
  switch (method) {
    case "initialize": return reply({ protocolVersion: 1, agentCapabilities: {} });
    case "session/new": {
      const sessionId = "sonnet-" + sessions.size;
      const currentModelId = base + "-medium";
      sessions.set(sessionId, currentModelId);
      return reply({ sessionId, models: { currentModelId, availableModels }, configOptions: configOptions(currentModelId) });
    }
    case "session/set_model":
      if (availableModels.some(m => m.modelId === modelId)) {
        sessions.set(sessionId, modelId);
        return reply({});
      }
      break;
    case "session/set_config_option":
      if (params.configId === "model" && configModels.some(m => m.modelId === value)) {
        sessions.set(sessionId, value === base ? base + "-medium" : value);
        return reply({ configOptions: configOptions(value) });
      }
      break;
    case "session/prompt":
      send({ method: "session/update", params: { sessionId, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: sessions.get(sessionId) },
      } } });
      return reply({ stopReason: "end_turn" });
  }
  send({ id, error: { code: -32602, message: "Unexpected request: " + method } });
});
`);
  return `'${process.execPath}' '${script}'`;
}

describe("agy usage, model families and model sources", () => {
  const windowsOf = (u: any) => Object.fromEntries((u.body.windows as any[]).map(w => [w.id, w]));

  test("usage_refresh runs `agy usage` again; the family of the model in use limits, and it switches with the model", async () => {
    const { broker, requests, start, until, dir } = setup();
    const usageFile = join(dir, "usage.tsv");
    writeFileSync(usageFile, "Gemini Models\tFive Hour Limit Remaining\t40%\t2026-12-04T15:11:02Z\n"
      + "Claude and GPT models\tWeekly Limit Remaining\t0%\t2026-12-11T10:11:02Z\n");
    start(30, { program: false, env: { FAKE_AGY_USAGE_FILE: usageFile } });
    await broker.connected();
    // The usage run can finish before the session reports its models (unknown counts as gemini); once
    // the current model "auto" is known (no "gemini" in it), the Claude/GPT family limits.
    await until(() => broker.usage.length > 0 && windowsOf(broker.usage.at(-1)).other_weekly?.limiting === true, "the agy usage report for the model in use");
    let w = windowsOf(broker.usage.at(-1));
    expect(w.other_weekly).toMatchObject({ used_percent: 100, limiting: true, label: "Claude/GPT · weekly", window_minutes: 10080 });
    expect(w.gemini_five_hour).toMatchObject({ used_percent: 60, limiting: false, resets_at: "2026-12-04T15:11:02Z" });
    // A switch to a Gemini model: the flags flip in the next report.
    const sent = broker.usage.length;
    broker.push({ kind: "model_config", model: "gemini-2.5-pro", effort: null, request_id: "fam-1" });
    await until(() => broker.usage.length > sent && windowsOf(broker.usage.at(-1)).gemini_five_hour?.limiting === true, "the gemini family limiting");
    w = windowsOf(broker.usage.at(-1));
    expect([w.gemini_five_hour.limiting, w.other_weekly.limiting]).toEqual([true, false]);
    // usage_refresh: the command runs again and the new numbers are reported.
    const runs = requests("cli usage").length;
    writeFileSync(usageFile, "Gemini Models\tFive Hour Limit Remaining\t7%\t2026-12-04T15:11:02Z\n");
    broker.refreshUsage();
    await until(() => requests("cli usage").length > runs && windowsOf(broker.usage.at(-1)).gemini_five_hour?.used_percent === 93, "the refresh run");
    // A model switch back to Claude.
    broker.push({ kind: "model_config", model: "claude-sonnet-4-5", effort: null, request_id: "fam-2" });
    await until(() => windowsOf(broker.usage.at(-1)).gemini_five_hour?.limiting === false, "the other family limiting");
  }, 30000);

  test("`agy usage` failing (signed out) reports no windows and a redacted warning; it never blocks", async () => {
    const { broker, start, until, finished } = setup();
    const { partial } = start(30, { program: false, env: { FAKE_AGY_USAGE_MODE: "signedout" } });
    await broker.connected();
    // The warning is logged once the agy usage run has finished.
    await until(() => partial().includes("Usage: agy usage: not signed in"), "the warning");
    // The warning is logged before the usage report reaches the broker.
    await until(() => broker.usage.length > 0, "the usage report");
    expect(broker.usage.at(-1)!.body).toMatchObject({ windows: [], blocked: null });
    broker.assign(ACTOR, "so1", "quick");
    expect((await finished("so1")).body.status).toBe("done");
    expect(partial()).toContain("Usage: agy usage: not signed in");
    expect(partial()).not.toContain("owner@example.com");
    expect(partial()).toContain("[email]");
  }, 30000);

  test("when ACP advertises no models, `agy models` lists them (the * marks the current one)", async () => {
    const { broker, requests, start, until } = setup();
    start(30, { program: false, env: { FAKE_ACP_NO_MODELS: "1" } });
    await broker.connected();
    await until(() => broker.modelConfigs.some(m => (m.body.models as any[]).length === 3), "the models from agy models");
    const report = broker.modelConfigs.find(m => (m.body.models as any[]).length === 3)!.body;
    expect(report.models).toEqual([
      { id: "gemini-3-pro", label: "Gemini 3 Pro", efforts: [], default_effort: null },
      { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", efforts: [], default_effort: null },
      { id: "gpt-5", label: "GPT-5", efforts: [], default_effort: null }]);
    expect(report.current).toEqual({ model: "gemini-3-pro", effort: null });
    expect(report.applies).toBe("restart");
    expect(requests("cli models")).toHaveLength(1);
  }, 30000);

  test.each(["models", "base", "variants"])("agy selects advertised Sonnet effort IDs (%s)", async config => {
    const { dir, broker, requests, start, finished, until } = setup();
    const { partial } = start(30, { program: false, args: ["--agent-cmd", sonnetAgent(dir)], env: { SONNET_CONFIG: config } });
    const base = "claude-sonnet-5-5";
    await broker.connected();
    await until(() => broker.modelConfigs.length > 0, "the model report");
    expect(broker.modelConfigs[0].body).toMatchObject({
      current: { model: base, effort: "medium" }, applies: "live",
      models: [{ id: base, label: "Claude Sonnet 5.5", efforts: ["low", "medium", "high"] },
        { id: "standalone-high", label: "Standalone High", efforts: [] }],
    });
    const configure = async (model: string | null, effort: string | null, requestId: string) => {
      broker.push({ kind: "model_config", model, effort, request_id: requestId });
      await until(() => broker.modelConfigs.some(m => m.body.applied_request_id === requestId), requestId);
      return broker.modelConfigs.find(m => m.body.applied_request_id === requestId)!.body.current;
    };
    expect(await configure(base, "high", "sonnet-high")).toEqual({ model: base, effort: "high" });
    expect(partial()).not.toContain("Ignoring effort");
    broker.assign(ACTOR, "sonnet-ticket", "quick");
    expect((await finished("sonnet-ticket")).body.result).toBe(`${base}-high`);
    const method = config === "variants" ? "session/set_config_option" : "session/set_model";
    const param = config === "variants" ? "value" : "modelId";
    expect(requests(method).map(r => r.params[param])).toEqual([`${base}-high`, `${base}-high`]);
    expect(await configure(base, "low", "sonnet-low")).toEqual({ model: base, effort: "low" });
    expect(await configure(null, null, "sonnet-default")).toEqual({ model: base, effort: "medium" });
    expect(await configure("standalone-high", "high", "standalone")).toEqual({ model: "standalone-high", effort: null });
    expect(partial()).toContain("Ignoring effort high: the agent has no effort setting");
    expect(await configure(base, "high", "sonnet-again")).toEqual({ model: base, effort: "high" });
  }, 30000);

  test("ACP config options win over models (as agy sends them): per-model efforts, set live with session/set_config_option", async () => {
    const { broker, requests, start, finished, until } = setup();
    start(30, { program: false, env: { FAKE_ACP_CONFIG_OPTIONS: "1" } });
    await broker.connected();
    await until(() => broker.modelConfigs.length >= 1, "the model report");
    // Each model's own efforts come from the "<model>-<level>" IDs; the orchestrator has none.
    expect(broker.modelConfigs[0].body).toMatchObject({
      current: { model: "gemini-3-pro", effort: "medium" }, applies: "live",
      models: [{ id: "gemini-3-pro", label: "Gemini 3 Pro", efforts: ["low", "medium", "high", "xhigh"], default_effort: null },
        { id: "claude-opus", label: "Claude Opus", efforts: ["low", "medium", "high"], default_effort: null },
        { id: "orchestrator", label: "Orchestrator", efforts: [], default_effort: null }] });
    broker.push({ kind: "model_config", model: "claude-opus", effort: "high", request_id: "cfg-1" });
    await until(() => broker.modelConfigs.some(m => m.body.applied_request_id === "cfg-1"), "applied");
    const applied = broker.modelConfigs.find(m => m.body.applied_request_id === "cfg-1")!.body as any;
    expect(applied.current).toEqual({ model: "claude-opus", effort: "high" });
    // The per-model efforts stay right after the agent's thought_level list shrank to Claude's.
    expect(applied.models.map((m: any) => m.efforts.length)).toEqual([4, 3, 0]);
    expect(requests("session/set_config_option").map(r => [r.params.configId, r.params.value])).toEqual([["model", "claude-opus"], ["thought_level", "high"]]);
    expect(requests("session/set_model")).toEqual([]);
    broker.assign(ACTOR, "co1", "quick");
    expect((await finished("co1")).body.result).toBe("Done co1 with claude-opus/high");
    // A second ticket gets a brand-new session and also has the desired model/effort applied before its prompt.
    broker.assign(ACTOR, "co2", "quick");
    expect((await finished("co2")).body.result).toBe("Done co2 with claude-opus/high");
    const prompts = requests("session/prompt");
    expect(prompts).toHaveLength(2);
    expect(prompts[0].params.sessionId).not.toBe(prompts[1].params.sessionId);
    for (const p of prompts) {
      const sid = p.params.sessionId;
      expect(requests("session/set_config_option").filter(r => r.params.sessionId === sid).map(r => [r.params.configId, r.params.value]))
        .toEqual([["model", "claude-opus"], ["thought_level", "high"]]);
    }
    // Idle chat also gets the desired model/effort on its fresh session, and updates if model_config changes while idle.
    broker.message(ACTOR, "quick");
    await broker.call("reply", c => c.body.body === "Done chat with claude-opus/high");
    const chatSid = requests("session/prompt")[2].params.sessionId;
    expect(chatSid).not.toBe(prompts[1].params.sessionId);
    broker.push({ kind: "model_config", model: "gemini-3-pro", effort: "xhigh", request_id: "cfg-xh" });
    await until(() => broker.modelConfigs.some(m => m.body.applied_request_id === "cfg-xh"), "xhigh");
    broker.message(ACTOR, "quick");
    await broker.call("reply", c => c.body.body === "Done chat with gemini-3-pro/xhigh");
    expect(requests("session/prompt")[3].params.sessionId).toBe(chatSid);
    // A model without efforts: only the model is set, no thought_level call.
    const beforeOrch = requests("session/set_config_option").length;
    broker.push({ kind: "model_config", model: "orchestrator", effort: null, request_id: "cfg-o" });
    await until(() => broker.modelConfigs.some(m => m.body.applied_request_id === "cfg-o"), "orchestrator");
    expect(requests("session/set_config_option").slice(beforeOrch).map(r => [r.params.configId, r.params.value])).toEqual([["model", "orchestrator"]]);
    // Both null: back to the first session's model and effort.
    broker.push({ kind: "model_config", model: null, effort: null, request_id: "cfg-2" });
    await until(() => broker.modelConfigs.some(m => m.body.applied_request_id === "cfg-2"), "reset");
    expect(broker.modelConfigs.find(m => m.body.applied_request_id === "cfg-2")!.body.current).toEqual({ model: "gemini-3-pro", effort: "medium" });
  }, 30000);
});
