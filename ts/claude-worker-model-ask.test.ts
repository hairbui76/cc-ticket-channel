// Split from claude-worker.test.ts so test:full shards balance; the setup below is a copy of its.
// Claude worker against a fake broker and a fake `claude -p` (ts/testing/fake-claude.ts): a fresh
// session per ticket, chat to the right session, stop, timeout, no orphans, the clean stop with
// its release call, token events, blocked on a rate limit, and the model flags. Sessions run in the
// real bubblewrap sandbox (ts/claude-sandbox.ts) unless a test turns it off: the worker's preflight,
// the bwrap argv, the allow-listed environment, canaries, and the off switch with its warnings.
import { afterEach, describe, expect, test } from "bun:test";
import { FILES_POLICY, SELF_REVIEW_POLICY } from "./worker-policy";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitFor } from "./testing";
import { FakeBroker } from "./testing/fake-broker";
import { statSync } from "node:fs";
import { ClaudeUsage, GENERATED_SETTINGS, type Totals, addTotals, agentsJson, claudeModels, classifyClaudeError, headlessArgs, validateClaudeExtraArgs,
  prepareClaudeHome, rateLimitWindows, remainderEvents, subagentReport, tokenEventOf } from "./claude-headless";
import { CANARY_PREFIX, DEFAULT_BWRAP, EXIT_SANDBOX_UNAVAILABLE, PROC_TREE_MARKER, sandboxArgs, sessionEnvAllow } from "./claude-sandbox";
import { CAPABILITIES, LATE_ANSWER_PREFIX, RELAY_TIMEOUT_MS, askMcpConfig, askSessionName, sandboxReport, sessionCommand, sessionEnv,
  ticketSessionModel, SESSION_RECORD_WAIT_MS } from "./claude-worker";
import { timeoutText } from "./ask-bridge";
import { RequestError } from "./auth";
import { requiredText } from "./core";
import { lstatSync } from "node:fs";

const root = join(import.meta.dir, "..");
// Fixtures live in the worktree, not /tmp: /tmp is an empty tmpfs inside the sandbox (.gitignore'd).
const fixtures = join(root, ".test-sandbox");
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

type Probe = { path: string; exists: boolean; empty: boolean };
type Logged = { pid: number; event: string; args?: string[]; text?: string; env?: string[]; configDir?: string | null; oauth?: boolean;
  /** From the session's wrapper line (start entries only): its pid namespace, environment names and canary probe. */
  pidns?: string; envNames?: string[]; probe?: Probe[] };

const schedulingBlock = ["--disallowedTools", "ScheduleWakeup", "CronCreate", "CronDelete", "CronList"];
const ownPidns = readlinkSync("/proc/self/ns/pid");
const procStatus = (pid: number | string, field: string) => {
  try { return readFileSync(`/proc/${pid}/status`, "utf8").split("\n").find(line => line.startsWith(field + ":"))?.split(/\s+/).slice(1) ?? []; }
  catch { return []; }
};
/** The host PIDs of the processes in a pid namespace (bwrap's), or [] once the sandbox is gone. */
function pidnsMembers(pidns: string): number[] {
  return readdirSync("/proc").filter(name => /^\d+$/.test(name)).filter(name => {
    try { return readlinkSync(`/proc/${name}/ns/pid`) === pidns; } catch { return false; }
  }).map(Number);
}
/** The host PID of the process with pid `inner` in pid namespace pidns (the host's own: itself), if it still runs. */
function hostPid(pidns: string | undefined, inner: number): number | undefined {
  if (!pidns || pidns === ownPidns) {
    try { process.kill(inner, 0); return inner; } catch { return undefined; }
  }
  return pidnsMembers(pidns).find(pid => Number(procStatus(pid, "NSpid").at(-1)) === inner);
}

function setup(sessionPrelude = "") {
  mkdirSync(fixtures, { recursive: true });
  const dir = mkdtempSync(join(fixtures, "claude-worker-"));
  const broker = new FakeBroker();
  const releases = broker.releases;
  const claude = join(dir, "fake-claude");
  writeFileSync(join(dir, "B.token"), "test-token-B\n");
  const log = join(dir, "claude.log");
  const grandchild = join(dir, "grandchild.pid");
  const probeList = join(dir, "probe.list");
  cleanup.push(() => broker.stop(), () => rmSync(dir, { recursive: true, force: true }));
  /**
   * The log's entries. The wrapper's own line (pid namespace, environment names, canary probe) is
   * folded into the start entry of the same process: the nearest one after it with the same pid.
   */
  const logged = (event?: string): Logged[] => {
    // Complete lines only: the fake may be in the middle of appending one (seen on a busy machine).
    const text = existsSync(log) ? readFileSync(log, "utf8") : "";
    const entries: Logged[] = text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map(line => JSON.parse(line));
    const wrappers: Logged[] = [];
    for (const entry of entries) {
      if (entry.event === "wrapper") wrappers.push(entry);
      else if (entry.event === "start") {
        let index = wrappers.length - 1;
        while (index >= 0 && wrappers[index].pid !== entry.pid) index--;
        if (index >= 0) Object.assign(entry, { pidns: wrappers[index].pidns, envNames: wrappers[index].envNames, probe: wrappers[index].probe });
        if (index >= 0) wrappers.splice(index, 1);
      }
    }
    return entries.filter(entry => entry.event !== "wrapper" && (!event || entry.event === event));
  };
  /** The workers' environment (TICKET_* and an API key from the test's own environment dropped). */
  const workerEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
    ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] =>
      entry[1] !== undefined && !entry[0].startsWith("TICKET_") && entry[0] !== "ANTHROPIC_API_KEY")),
    HOME: dir, FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_GRANDCHILD: grandchild, FAKE_CLAUDE_SLOW_MS: "60000",
    CLAUDE_CODE_OAUTH_TOKEN: "fake-oauth-token-value", TICKET_ACCOUNT: "claude@example.test", ...extra });
  /**
   * The fake `claude`: a wrapper that logs what the session sees (its pid namespace, its environment's
   * names, and for each canary in probe.list whether it exists and is empty), then execs the fake.
   * The sandbox drops FAKE_CLAUDE_* from the session's environment, so the wrapper sets them again.
   */
  function writeClaude(env: Record<string, string>) {
    const fake = Object.entries(env).filter(([name]) => name.startsWith("FAKE_CLAUDE_")).map(([name, value]) => `${name}='${value}'`).join(" ");
    writeFileSync(claude, `#!/bin/sh
ns=$(readlink /proc/self/ns/pid)
names=$(awk 'BEGIN { for (k in ENVIRON) if (k != "AWKPATH" && k != "AWKLIBPATH") printf "%s\\"%s\\"", (n++ ? "," : ""), k }')
probe=
if [ -f '${probeList}' ]; then
  while IFS= read -r p; do
    if [ -e "$p" ]; then e=true; else e=false; fi
    if [ -s "$p" ]; then m=false; else m=true; fi
    probe="$probe\${probe:+,}{\\"path\\":\\"$p\\",\\"exists\\":$e,\\"empty\\":$m}"
  done < '${probeList}'
fi
printf '{"event":"wrapper","pid":%s,"pidns":"%s","envNames":[%s],"probe":[%s]}\\n' "$$" "$ns" "$names" "$probe" >> '${log}'
${sessionPrelude}
export ${fake || "FAKE_CLAUDE_NONE=1"}
exec "${process.execPath}" "${join(import.meta.dir, "testing", "fake-claude.ts")}" "$@"
`);
    chmodSync(claude, 0o700);
  }
  function start(extra: { args?: string[]; env?: Record<string, string>; sandbox?: boolean; cwd?: string; claude?: string; preload?: string } = {}) {
    const env = workerEnv(extra.env);
    writeClaude(env);
    const worker = Bun.spawn(["bun", ...(extra.preload ? ["--preload", extra.preload] : []), "ts/claude-worker.ts", "--actor", "B", "--broker", broker.url, "--token-file", join(dir, "B.token"),
      "--cwd", extra.cwd ?? dir, "--claude", extra.claude ?? claude, "--state-dir", join(dir, "state"), "--stop-grace", "1",
      ...extra.sandbox === false ? ["--no-sandbox"] : [], ...extra.args ?? []],
      { cwd: root, stdout: "inherit", stderr: "pipe", env });
    let stderr = "";
    const collected = (async () => {
      for await (const chunk of worker.stderr as ReadableStream<Uint8Array>) stderr += new TextDecoder().decode(chunk);
    })();
    cleanup.push(async () => { worker.kill("SIGKILL"); await worker.exited; });
    return { worker, stderr: async () => { await collected; return stderr; }, partial: () => stderr };
  }
  const finished = (id: string) => broker.call("finish_task", call => call.body.id === id, 20000).then(call => call.body);
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  /** A logged session (or a pid it wrote, in its namespace) still runs; inside bwrap, any process of its sandbox counts. */
  const sessionAlive = (entry: Logged) => entry.pidns && entry.pidns !== ownPidns ? pidnsMembers(entry.pidns).length > 0 : alive(entry.pid);
  const innerAlive = (entry: Logged, inner: number) => hostPid(entry.pidns, inner) !== undefined;
  const until = (check: () => boolean, what: string, timeoutMs = 15000) =>
    waitFor(check, what, { timeoutMs, intervalMs: 25 });
  const sessionOf = (entry: Logged) => entry.args![entry.args!.indexOf("--session-id") + 1];
  return { dir, broker, releases, log, grandchild, probeList, claude, logged, workerEnv, writeClaude, start, finished, alive, sessionAlive, innerAlive, until, sessionOf };
}

const escapingChildren = (scrubEnvironment: boolean) => `
setsid ${scrubEnvironment ? 'env -i PATH="$PATH" ' : ""}sh -c '
  trap "" TERM
  echo "$$" > detached.pid
  exec sleep 300
' </dev/null >/dev/null 2>&1 &
(
  timeout 300 sh -c '
    echo "$$" > loop.pid
    while :; do sleep 1; done
  ' </dev/null >/dev/null 2>&1 &
  echo "$!" > timeout.pid
)
while [ ! -s detached.pid ] || [ ! -s loop.pid ]; do sleep .01; done
`;

function procFields(pid: number): string[] {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  } catch { return []; }
}

// Every process in this fixture starts in its unique workspace. Use that to detect (and, if an
// assertion fails, kill) even an unrecorded child of the loop, without relying on the session tag.
function fixtureProcesses(dir: string): number[] {
  return readdirSync("/proc").filter(name => /^\d+$/.test(name)).map(Number).filter(pid => {
    try { return readlinkSync(`/proc/${pid}/cwd`) === dir; }
    catch { return false; } // Exited, a zombie, or inaccessible.
  });
}


/** The fake broker answers claim_task with these runs (Goal 12), per ticket; a ticket not listed gets no run key (an older broker). */
function claimRuns(broker: FakeBroker, runs: Record<string, unknown>) {
  const answer = (broker as any).answer.bind(broker) as (tool: string, body: Record<string, unknown>) => Record<string, unknown>;
  (broker as any).answer = (tool: string, body: Record<string, unknown>) => {
    const result = answer(tool, body);
    if (tool === "claim_task" && result.claimed_now === true && Object.hasOwn(runs, String(body.id))) result.run = runs[String(body.id)];
    return result;
  };
}
const flagOf = (args: string[], flag: string) => args.includes(flag) ? args[args.indexOf(flag) + 1] : null;

describe("claude worker: per-ticket model (Goal 12)", () => {
  test("ticketSessionModel: run fields override the default one by one; null, missing or unusable fields keep it", () => {
    const models = claudeModels();
    const defaults = { model: "sonnet", effort: "low" };
    expect(ticketSessionModel(undefined, defaults, models)).toEqual({ ...defaults, override: false, ignored: [] });
    expect(ticketSessionModel(null, defaults, models)).toEqual({ ...defaults, override: false, ignored: [] });
    expect(ticketSessionModel({ model: null, effort: null, tier: null, source: "default" }, defaults, models))
      .toEqual({ ...defaults, override: false, ignored: [] });
    expect(ticketSessionModel({ model: "claude-opus-5-5", effort: "xhigh", tier: "L", source: "tier" }, defaults, models))
      .toEqual({ model: "claude-opus-5-5", effort: "xhigh", override: true, ignored: [] });
    expect(ticketSessionModel({ model: null, effort: "high", tier: "M", source: "tier" }, defaults, models))
      .toEqual({ model: "sonnet", effort: "high", override: true, ignored: [] });
    expect(ticketSessionModel({ model: "claude-opus-5-5", effort: null }, { model: null, effort: null }, models))
      .toEqual({ model: "claude-opus-5-5", effort: null, override: true, ignored: [] });
    // Unusable: an unknown model, argv-like or non-text values, an effort the model does not offer.
    expect(ticketSessionModel({ model: "gpt-9", effort: "high" }, defaults, models))
      .toEqual({ model: "sonnet", effort: "high", override: true, ignored: ["model"] });
    expect(ticketSessionModel({ model: "--dangerously-skip-permissions", effort: "-x" }, defaults, models))
      .toEqual({ ...defaults, override: false, ignored: ["model", "effort"] });
    expect(ticketSessionModel({ model: 7, effort: ["high"] }, defaults, models)).toEqual({ ...defaults, override: false, ignored: ["model", "effort"] });
    expect(ticketSessionModel({ model: "claude-haiku-4-5", effort: "high" }, defaults, models))
      .toEqual({ model: "claude-haiku-4-5", effort: "low", override: true, ignored: ["effort"] });
    expect(ticketSessionModel({ effort: "max" }, defaults, models)).toEqual({ ...defaults, override: false, ignored: ["effort"] });
    expect(ticketSessionModel({ effort: "max" }, { model: null, effort: null }, models)).toEqual({ model: null, effort: null, override: false, ignored: ["effort"] });
  });

  test("a run override reaches the sandboxed session's argv; the init line does not become the default; finish reports what ran", async () => {
    const { broker, logged, start, finished } = setup();
    claimRuns(broker, { r1: { model: "claude-sonnet-5-5", effort: "xhigh", tier: "L", source: "explicit" } });
    start();
    await broker.connected();
    await broker.until(() => broker.modelConfigs.length > 0);
    broker.assign("B", "r1", "with a run");
    expect(await finished("r1")).toMatchObject({ status: "done", result: "Done: with a run", model: "claude-sonnet-5-5", effort: "xhigh" });
    const [first] = logged("start");
    // The session ran inside bwrap (its own pid namespace) and got the flags unchanged, after its own.
    expect(first.pidns).not.toBe(ownPidns);
    expect([flagOf(first.args!, "--model"), flagOf(first.args!, "--effort")]).toEqual(["claude-sonnet-5-5", "xhigh"]);
    expect(first.args!.indexOf("--model")).toBeGreaterThan(first.args!.indexOf("--session-id"));
    expect(first.args!.indexOf("--model")).toBeLessThan(first.args!.indexOf("--dangerously-skip-permissions"));
    // The default is unchanged: no report names the ticket's model, the last still says null/null.
    for (const report of broker.modelConfigs) expect(report.body.current).toEqual({ model: null, effort: null });
    // The next ticket, without a run (as from an older broker), uses the default: no flags; its init
    // line is the default's model, which the report learns as before.
    broker.assign("B", "r2", "no run");
    expect(await finished("r2")).toMatchObject({ status: "done", model: "claude-opus-5-5" });
    expect((await finished("r2")).effort).toBeUndefined();
    const second = logged("start")[1];
    expect([flagOf(second.args!, "--model"), flagOf(second.args!, "--effort")]).toEqual([null, null]);
    await broker.until(() => (broker.modelConfigs.at(-1)!.body.current as any).model === "claude-opus-5-5");
    expect(broker.modelConfigs.at(-1)!.body.current).toEqual({ model: "claude-opus-5-5", effort: null });
    for (const report of broker.modelConfigs) {
      expect(report.body.current).not.toMatchObject({ model: "claude-sonnet-5-5" });
    }
  }, 40000);

  test("with a pushed default: run fields override per ticket, null fields keep the default, the default never changes", async () => {
    const { broker, logged, start, finished } = setup();
    claimRuns(broker, {
      p1: { model: "claude-opus-5-5", effort: "high", tier: "L", source: "tier" },
      p3: { model: null, effort: "medium", tier: "S", source: "tier" },
      p4: null,
      p5: { model: "gpt-9", effort: null, tier: null, source: "explicit" },
    });
    start();
    await broker.connected();
    const request_id = crypto.randomUUID();
    broker.push({ kind: "model_config", model: "sonnet", effort: "low", request_id });
    await broker.until(() => broker.modelConfigs.some(r => r.body.applied_request_id === request_id));
    const reportsBefore = broker.modelConfigs.length;
    const run = async (id: string) => {
      broker.assign("B", id, id);
      const body = await finished(id);
      const entry = logged("start").at(-1)!;
      return { finish: { model: body.model, effort: body.effort }, flags: [flagOf(entry.args!, "--model"), flagOf(entry.args!, "--effort")] };
    };
    // p1: the tier's model and effort; p2: no run key (an older broker): the default; p3: a null model
    // keeps the default model; p4: run null; p5: a model this worker does not report is ignored.
    expect(await run("p1")).toEqual({ flags: ["claude-opus-5-5", "high"], finish: { model: "claude-opus-5-5", effort: "high" } });
    expect(await run("p2")).toEqual({ flags: ["sonnet", "low"], finish: { model: "claude-sonnet-5-5", effort: "low" } });
    expect(await run("p3")).toEqual({ flags: ["sonnet", "medium"], finish: { model: "claude-sonnet-5-5", effort: "medium" } });
    expect(await run("p4")).toEqual({ flags: ["sonnet", "low"], finish: { model: "claude-sonnet-5-5", effort: "low" } });
    expect(await run("p5")).toEqual({ flags: ["sonnet", "low"], finish: { model: "claude-sonnet-5-5", effort: "low" } });
    // The default never moved: every later report says sonnet/low (the init lines changed nothing).
    for (const report of broker.modelConfigs.slice(reportsBefore - 1)) {
      expect(report.body).toMatchObject({ applied_request_id: request_id, current: { model: "sonnet", effort: "low" } });
    }
  }, 60000);
});

describe("claude worker: ask_master (Goal 12)", () => {
  const inside = `/run/user/${process.getuid!()}/ticket-ask/s`;
  const relayScript = join(root, "ts", "ask-relay.ts");
  type RelayEntry = { server: { type: string; command: string; args: string[]; env: Record<string, string>; timeout: number };
    environ: string[]; results: { content: { text: string }[]; isError?: boolean }[] };
  /**
   * The fake broker's ask_master, in the broker's reply shape: question IDs from `first` up, master "notified" (or
   * "unavailable" with a note), or a refusal (status and body).
   */
  function askOps(broker: FakeBroker, first: number, mode: { note?: string; refuse?: { status: number; json: unknown } } = {}) {
    let next = first;
    broker.handler = (tool, body) => tool !== "ask_master" ? undefined : mode.refuse ? mode.refuse
      : { json: { question_id: next++, ticket_id: body.ticket_id, wait_until: new Date(Date.now() + Number(body.wait_seconds) * 1000).toISOString(),
        ...(mode.note ? { master: "unavailable", note: mode.note } : { master: "notified" }) } };
  }
  /** The question_delivered reports, as [question_id, how]. */
  const deliveries = (broker: FakeBroker) => broker.calls.filter(call => call.tool === "question_delivered")
    .map(call => [call.body.question_id, call.body.how]);
  const answer = (broker: FakeBroker, question_id: number, ticket_id: string, body: string) =>
    broker.push({ kind: "answer", question_id, ticket_id, body });
  const askDirOf = (dir: string, session: string) => join(dir, "state", "ask", askSessionName(session));

  test("the capability; the relay's --mcp-config (sandbox on and off); the ask dir's read-only bind in the bwrap args", () => {
    expect(CAPABILITIES.split(", ")).toEqual(["usage-refresh", "model-config", "ticket-model", "ask-master"]);
    expect(RELAY_TIMEOUT_MS).toBe((900 + 60) * 1000);
    expect(askSessionName("01234567-89ab-4cde-8f01-23456789abcd")).toBe("0123456789ab4cde");
    const bridge = { socketPath: "/state/ask/0123456789ab4cde/s", nonce: "ab".repeat(16) };
    const relay = { bun: "/home/u/.bun/bin/bun", relay: "/home/u/ctc-runtime/ts/ask-relay.ts" };
    const server = (config: string) => JSON.parse(config).mcpServers.ticket;
    expect(Object.keys(JSON.parse(askMcpConfig({ ...relay, sandbox: { enabled: true } }, bridge)).mcpServers)).toEqual(["ticket"]);
    expect(server(askMcpConfig({ ...relay, sandbox: { enabled: true } }, bridge))).toEqual({ type: "stdio", command: relay.bun,
      args: [relay.relay], env: { TICKET_ASK_SOCKET: inside, TICKET_ASK_NONCE: bridge.nonce, TICKET_ASK_CI: "1", TICKET_ASK_SEARCH: "1" }, timeout: 960_000 });
    expect(server(askMcpConfig({ ...relay, sandbox: { enabled: false, by: "flag" } }, bridge)).env)
      .toEqual({ TICKET_ASK_SOCKET: bridge.socketPath, TICKET_ASK_NONCE: bridge.nonce, TICKET_ASK_CI: "1", TICKET_ASK_SEARCH: "1" });
    // --mcp-config takes several values: the next argument is a flag, and --strict-mcp-config stays.
    const config = askMcpConfig({ ...relay, sandbox: { enabled: true } }, bridge);
    const args = headlessArgs({ sessionId: "s-1", model: null, effort: null, mcpConfig: config, extra: validateClaudeExtraArgs(["--x"]) });
    expect(args.slice(args.indexOf("--mcp-config"), args.indexOf("--mcp-config") + 3)).toEqual(["--mcp-config", config, "--strict-mcp-config"]);
    expect(headlessArgs({ sessionId: "s-1", model: null, effort: null })).not.toContain("--mcp-config");
    // The bind: the session's own ask dir, read-only at /run/user/<uid>/ticket-ask, right before --chdir.
    const { dir } = setup();
    prepareClaudeHome(join(dir, "state", "claude-worker-home"), dir);
    const askDir = join(dir, "state", "ask", "0123456789ab4cde");
    mkdirSync(askDir, { recursive: true, mode: 0o700 });
    const paths = { home: dir, claudeHome: join(dir, "state", "claude-worker-home"), stateDir: join(dir, "state"),
      tokenFile: join(dir, "B.token"), cwd: realpathSync(dir) };
    const options = { claude: "/opt/claude", claudeHome: paths.claudeHome, sandbox: { enabled: true } as const, sandboxPaths: paths };
    const on = sessionCommand(options, ["-p"], {}, askDir);
    const chdir = on.args.indexOf("--chdir");
    expect(on.args.slice(chdir - 3, chdir)).toEqual(["--ro-bind", realpathSync(askDir), inside.slice(0, -2)]);
    expect(on.args.indexOf("/run/user")).toBeLessThan(chdir - 3);
    expect(sessionCommand(options, ["-p"], {}).args).not.toContain(inside.slice(0, -2));
  });

  for (const sandbox of [true, false]) test(`end to end (sandbox ${sandbox ? "on, the real bwrap" : "off"}): the fake claude calls ask_master through the relay; the answer push resolves it`, async () => {
    const { dir, broker, log, logged, start, finished, sessionOf } = setup();
    askOps(broker, 7);
    start({ sandbox });
    await broker.connected();
    broker.assign("B", "a1", "askmaster wait=60 which branch?");
    const call = await broker.call("ask_master");
    expect(call.body).toEqual({ ticket_id: "a1", body: "askmaster wait=60 which branch?", wait_seconds: 60 });
    expect(call.headers["x-ticket-capabilities"]).toBe(CAPABILITIES);
    const [entry] = logged("start");
    const askDir = askDirOf(dir, sessionOf(entry));
    expect(lstatSync(join(askDir, "s")).isSocket()).toBe(true);
    expect(statSync(askDir).mode & 0o777).toBe(0o700);
    answer(broker, 7, "a1", "use main");
    expect(await finished("a1")).toMatchObject({ status: "done",
      result: "Done: askmaster wait=60 which branch?\nAnswer from the coordinator that owns this ticket (question 7):\nuse main" });
    // The session's argv: the relay server "ticket" run by the worker's bun, with the socket and nonce only.
    const config = JSON.parse(entry.args![entry.args!.indexOf("--mcp-config") + 1]);
    expect(entry.args!.indexOf("--strict-mcp-config")).toBe(entry.args!.indexOf("--mcp-config") + 2);
    const server = config.mcpServers.ticket;
    expect(server).toMatchObject({ type: "stdio", command: process.execPath, args: [relayScript], timeout: RELAY_TIMEOUT_MS });
    expect(Object.keys(server.env)).toEqual(["TICKET_ASK_SOCKET", "TICKET_ASK_NONCE", "TICKET_ASK_CI", "TICKET_ASK_SEARCH"]);
    expect(server.env.TICKET_ASK_SOCKET).toBe(sandbox ? inside : join(askDir, "s"));
    expect(server.env.TICKET_ASK_NONCE).toMatch(/^[0-9a-f]{32}$/);
    // No broker token or TICKET_* setting in the session's environment, nor in the relay's (its /proc environ).
    const relay = logged("relay")[0] as unknown as RelayEntry;
    expect(relay.server).toEqual(server);
    expect(relay.environ.filter(entry => entry.startsWith("TICKET_")).map(entry => entry.split("=")[0]).sort())
      .toEqual(["TICKET_ASK_CI", "TICKET_ASK_NONCE", "TICKET_ASK_SEARCH", "TICKET_ASK_SOCKET"]);
    expect(relay.environ.some(entry => entry.includes("test-token-B"))).toBe(false);
    expect(entry.env).toEqual([]);
    if (sandbox) expect(entry.envNames!.filter(name => name.startsWith("TICKET_"))).toEqual([]);
    expect(readFileSync(log, "utf8")).not.toContain("test-token-B");
    for (const call of broker.calls) expect(JSON.stringify(call.body)).not.toContain(server.env.TICKET_ASK_NONCE);
    // The answer resolved the waiting call: reported live, once.
    expect(deliveries(broker)).toEqual([[7, "live"]]);
    // The ticket is over: the bridge closed and removed its directory.
    expect(existsSync(askDir)).toBe(false);
  }, 40000);

  test("a wait without an answer gives the fixed text; the late answer goes to the still-running session (late); after it ends nothing is injected (attached); a replay is ignored", async () => {
    const { broker, logged, start, finished, until } = setup();
    askOps(broker, 9);
    const { worker, stderr } = start({ env: { FAKE_CLAUDE_SLOW_MS: "4000" } });
    await broker.connected();
    broker.assign("B", "a2", "askmaster wait=1 slow");
    await until(() => logged("asked").length === 1, "the ask_master result");
    expect(logged("asked")[0].text).toBe(timeoutText("9"));
    answer(broker, 9, "a2", "late body");
    expect(await finished("a2")).toMatchObject({ status: "done",
      result: `Done: askmaster wait=1 slow\n${timeoutText("9")}\n\n---\n\nDone: ${LATE_ANSWER_PREFIX} (question 9):\nlate body` });
    expect(logged("message").map(entry => entry.text)).toEqual(["askmaster wait=1 slow", "Late answer from the coordinator that owns this ticket (question 9):\nlate body"]);
    // After the session ended: a replay, a new answer for that ticket, one for another ticket: none is injected;
    // the replay is not reported again, the other two are reported attached.
    answer(broker, 9, "a2", "late body");
    answer(broker, 10, "a2", "after the end");
    answer(broker, 11, "other", "not ours");
    await broker.until(() => deliveries(broker).length === 3, 5000, "three delivery reports");
    worker.kill("SIGTERM");
    expect(await worker.exited).toBe(0);
    expect(logged("message")).toHaveLength(2);
    expect(logged("start")).toHaveLength(1);
    expect(deliveries(broker)).toEqual([[9, "late"], [10, "attached"], [11, "attached"]]);
    const text = await stderr();
    expect(text).toContain("Ticket a2: late answer to question 9 sent to its session");
    expect(text).toContain("Answer to question 10: ticket a2's session is not running here; attached, not injected.");
    expect(text).toContain("Answer to question 11: ticket other's session is not running here; attached, not injected.");
  }, 40000);

  test("check_answer waits for the answer push (live); master unavailable returns at once with the note; a refusal is the tool's error, not retried", async () => {
    const { dir, broker, logged, start, finished, until } = setup();
    const marker = join(dir, "check-waiting");
    askOps(broker, 12);
    start({ preload: join(import.meta.dir, "testing", "observe-check-answer.ts"), env: { TEST_CHECK_ANSWER_MARKER: marker } });
    await broker.connected();
    broker.assign("B", "a3", "askmaster check wait=1 checkwait=20");
    await until(() => logged("asked").length === 1, "the ask_master result");
    await until(() => existsSync(marker), "check_answer waiting for the push");
    answer(broker, 12, "a3", "checked");
    expect((await finished("a3")).status).toBe("done");
    const relay = logged("relay")[0] as unknown as RelayEntry;
    expect(relay.results.map(result => result.content[0].text)).toEqual([timeoutText("12"), "Answer from the coordinator that owns this ticket (question 12):\nchecked"]);
    expect(deliveries(broker)).toEqual([[12, "live"]]);
    // Master cannot take questions: the question is stored, but the call does not wait (asked with 60 s).
    askOps(broker, 13, { note: "Master cannot receive questions right now; do not wait." });
    broker.assign("B", "a4", "askmaster wait=60");
    const started = performance.now();
    expect((await finished("a4")).status).toBe("done");
    expect(performance.now() - started).toBeLessThan(20000);
    expect(logged("asked")[1].text).toBe(`${timeoutText("13")}\nMaster cannot receive questions right now; do not wait.`);
    // Refusals: the broker's message (429: and retry_after), called once each.
    const refusals: [number, unknown, string][] = [
      [409, { error: "ticket a5 already has an open question", question_id: 13 }, "could not ask the coordinator that owns this ticket: ticket a5 already has an open question"],
      [403, { error: "Worker only" }, "could not ask the coordinator that owns this ticket: Worker only"],
      [404, { error: "Ticket not found" }, "could not ask the coordinator that owns this ticket: Ticket not found"],
      [429, { error: "ask_master: too many questions", retry_after: 17 }, "could not ask the coordinator that owns this ticket: ask_master: too many questions (retry after 17 s)"],
      [429, { error: "ask_master: at most one question per 30 s; try again in 12 s", retry_after: 12 },
        "could not ask the coordinator that owns this ticket: ask_master: at most one question per 30 s; try again in 12 s"],
    ];
    for (const [index, [status, json, expected]] of refusals.entries()) {
      askOps(broker, 0, { refuse: { status, json } });
      const before = broker.calls.filter(call => call.tool === "ask_master").length;
      broker.assign("B", `r${index}`, "askmaster wait=5");
      expect((await finished(`r${index}`)).status).toBe("done");
      expect(logged("asked")[2 + index].text).toBe(expected);
      expect(broker.calls.filter(call => call.tool === "ask_master").length).toBe(before + 1);
    }
    const results = logged("relay").slice(2).map(entry => (entry as unknown as RelayEntry).results[0]);
    expect(results.every(result => result.isError === true)).toBe(true);
  }, 60000);

  test("an answer during the fallback switch is attached without writing to the old session", async () => {
    const { broker, logged, start, finished, sessionOf, until } = setup();
    start({ env: { TICKET_CLAUDE_RESUME_INIT_SECONDS: "2", FAKE_CLAUDE_RESUME: "noinit", FAKE_CLAUDE_SLOW_MS: "60000" },
      sandbox: false, args: ["--stop-grace", "4"] });
    askOps(broker, 22, { note: "Master unavailable" });
    await broker.connected();
    broker.assign("B", "p1", "first");
    await finished("p1");
    broker.assign("B", "switch-answer", "askmaster short", { continue: { of: "p1", session: sessionOf(logged("start")[0]), previous_status: "done", previous_result: "First result" } });
    await until(() => logged("asked").length === 1, "the original ask result");
    await until(() => logged("sigterm").length > 0, "the resume being stopped");
    answer(broker, 22, "switch-answer", "attached answer");
    await broker.call("question_delivered", call => call.body.question_id === "22" || call.body.question_id === 22);
    expect(deliveries(broker)).toEqual([[22, "attached"]]);
    expect(await finished("switch-answer")).toMatchObject({ status: "done", continued: "fresh" });
    expect(logged("message").some(message => message.text?.includes("attached answer"))).toBe(false);
  }, 15000);

  for (const end of ["stop", "timeout"] as const) test(`the bridge closes when the ticket ${end === "stop" ? "is stopped" : "times out"}`, async () => {
    const { dir, broker, logged, start, finished, until, sessionOf } = setup();
    askOps(broker, 20);
    const { partial } = start({ args: end === "timeout" ? ["--timeout", "3"] : [] });
    await broker.connected();
    broker.assign("B", "c1", "askmaster wait=60 slow");
    const call = await broker.call("ask_master");
    // With a 3 s timeout the deadline margin (5 min) leaves no wait.
    expect(call.body.wait_seconds).toBe(end === "timeout" ? 0 : 60);
    const askDir = askDirOf(dir, sessionOf(logged("start")[0]));
    expect(existsSync(join(askDir, "s"))).toBe(true);
    if (end === "stop") {
      await until(() => partial().includes("Ticket c1: asked the coordinator that owns it (question 20)"), "the question to reach the ask desk", 5000);
      broker.stopTicket("c1");
      expect(await finished("c1")).toMatchObject({ status: "failed", result: "Stopped by operator" });
    } else {
      await until(() => logged("asked").length === 1, "the ask_master result");
      expect(logged("asked")[0].text).toBe(timeoutText("20"));
      expect((await finished("c1")).result).toStartWith("Timed out after 3 s");
    }
    expect(existsSync(askDir)).toBe(false);
  }, 40000);
});
