// Claude worker against a fake broker and a fake `claude -p` (ts/testing/fake-claude.ts): a fresh
// session per ticket, chat to the right session, stop, timeout, no orphans, the clean stop with
// its release call, token events, blocked on a rate limit, and the model flags. Sessions run in the
// real bubblewrap sandbox (ts/claude-sandbox.ts) unless a test turns it off: the worker's preflight,
// the bwrap argv, the allow-listed environment, canaries, and the off switch with its warnings.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeBroker } from "./testing/fake-broker";
import { statSync } from "node:fs";
import type { TokenEvent } from "./token-queue";
import { ClaudeUsage, GENERATED_SETTINGS, type Totals, addTotals, agentsJson,
  claudeModels, classifyClaudeError, headlessArgs, validateClaudeExtraArgs,
  prepareClaudeHome, rateLimitWindows, remainderEvents, subagentReport, tokenEventOf, CallTokens } from "./claude-headless";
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
    return { worker, stderr: async () => { await collected; return stderr; } };
  }
  const finished = (id: string) => broker.call("finish_task", call => call.body.id === id, 20000).then(call => call.body);
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  /** A logged session (or a pid it wrote, in its namespace) still runs; inside bwrap, any process of its sandbox counts. */
  const sessionAlive = (entry: Logged) => entry.pidns && entry.pidns !== ownPidns ? pidnsMembers(entry.pidns).length > 0 : alive(entry.pid);
  const innerAlive = (entry: Logged, inner: number) => hostPid(entry.pidns, inner) !== undefined;
  async function until(test: () => boolean, what: string, ms = 15000) {
    const end = performance.now() + ms;
    while (!test()) {
      if (performance.now() > end) throw new Error(`Timed out waiting for ${what}`);
      await Bun.sleep(25);
    }
  }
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


describe("claude-headless (pure)", () => {
  const fixture = readFileSync(join(import.meta.dir, "testing", "fixtures", "claude-stream.jsonl"), "utf8").trim().split("\n")
    .map(line => JSON.parse(line));

  test("the captured stream (Claude Code 2.1.336): init, an API error message and an error result with subtype success", () => {
    expect(fixture.map(line => [line.type, line.subtype ?? null])).toEqual([["system", "ui_invalidate"], ["system", "init"],
      ["assistant", null], ["result", "success"]]);
    const [, init, assistant, result] = fixture;
    expect(init).toMatchObject({ model: "claude-haiku-5-5", permissionMode: "bypassPermissions", claude_code_version: "2.1.336" });
    expect(assistant).toMatchObject({ error: "authentication_failed", is_api_error_message: true });
    expect(result).toMatchObject({ is_error: true, subtype: "success", api_error: "no_credential" });
    // An API error message is no token event; nothing in the fixture names a path, an account or an id.
    expect(tokenEventOf(assistant, "s", null)).toBeNull();
    expect(JSON.stringify(fixture)).not.toMatch(/\/home\/|\/tmp\/|@|[0-9a-f]{8}-(?!0000)[0-9a-f]{4}-/);
  });

  test("token event mapping: cache reads, writes and the 1-hour part", () => {
    const message = (extra: Record<string, unknown> = {}) => ({ type: "assistant", timestamp: "2026-12-04T10:00:00.000Z",
      message: { id: "msg_1", model: "claude-opus-5-5", stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 70,
        cache_read_input_tokens: 900, cache_creation_input_tokens: 40, cache_creation: { ephemeral_1h_input_tokens: 10 } }, ...extra } });
    expect(tokenEventOf(message(), "sess", "t1")).toEqual({ key: "sess:msg_1", at: "2026-12-04T10:00:00.000Z", model: "claude-opus-5-5",
      input: 5, cached_input: 900, cache_creation: 40, cache_creation_1h: 10, output: 70, reasoning: null, ticket_id: "t1" });
    // stream-json prints a message's content blocks before its stop_reason: the line still maps.
    expect(tokenEventOf(message({ stop_reason: null }), "sess", null)?.key).toBe("sess:msg_1");
    expect(tokenEventOf(message({ usage: { input_tokens: 1, cache_creation_input_tokens: 5, cache_creation: { ephemeral_1h_input_tokens: 9 } } }),
      "sess", null)).not.toHaveProperty("cache_creation_1h");
    expect(tokenEventOf(message({ model: "<synthetic>" }), "sess", null)?.model).toBeNull();
    expect(tokenEventOf({ ...message(), error: "rate_limit" }, "sess", null)).toBeNull();
  });

  test("usage windows, block classes and the blocked state's lifetime", () => {
    expect(rateLimitWindows({ unifiedWindows: { five_hour: { utilization: 0.4567, resetsAt: 1_800_000_000 }, seven_day: { utilization: 1.2 } } }))
      .toEqual([{ id: "five_hour", label: "5 hours", used_percent: 45.67, resets_at: new Date(1_800_000_000_000).toISOString(), window_minutes: 300 },
        { id: "seven_day", label: "7 days", used_percent: 100, resets_at: null, window_minutes: 10080 }]);
    expect([classifyClaudeError("rate_limit", false), classifyClaudeError("rate_limit", true), classifyClaudeError("billing_error", false),
      classifyClaudeError("authentication_failed", false), classifyClaudeError("overloaded", false)]).toEqual(["rate_limit", "quota", "billing", undefined, undefined]);
    let now = 1_000_000;
    const usage = new ClaudeUsage(() => now, 60 * 60_000, {});
    expect(usage.failed("rate_limit", "slow down")).toBe("rate_limit");
    expect(usage.body().blocked).toMatchObject({ reason: "rate_limit", message: "slow down" });
    now += 10 * 60_000;
    expect(usage.body().blocked).toBeNull();
    // A rejected window blocks as quota until its reset; a billing error waits for a turn that works.
    expect(usage.rateLimit({ status: "rejected", resetsAt: now / 1000 + 60, rateLimitType: "five_hour" })).toBe(true);
    expect(usage.body().blocked?.reason).toBe("quota");
    now += 61_000;
    expect(usage.body().blocked).toBeNull();
    usage.failed("billing_error", "credit balance too low");
    now += 24 * 3600_000;
    expect(usage.body().blocked?.reason).toBe("billing");
    expect(usage.succeeded()).toBe(true);
    expect(usage.body().blocked).toBeNull();
  });

  test("subagent tokens: the modelUsage remainder per model, never counting a reported message twice", () => {
    const reported = new Map<string, Totals>();
    const main = tokenEventOf({ type: "assistant", message: { id: "m1", model: "claude-opus-5-5", stop_reason: "end_turn",
      usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 300, cache_creation_input_tokens: 40,
        cache_creation: { ephemeral_1h_input_tokens: 10 } } } }, "s", "t1")!;
    addTotals(reported, main);
    // A forwarded subagent message is no per-message event: the remainder counts it.
    expect(tokenEventOf({ type: "assistant", parent_tool_use_id: "toolu_1", message: { id: "sub", model: "claude-sonnet-5-5",
      stop_reason: "end_turn", usage: { input_tokens: 500, output_tokens: 50 } } }, "s", "t1")).toBeNull();
    const usage = {
      "claude-opus-5-5": { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 300, cacheCreationInputTokens: 40,
        cacheCreationEphemeral1hInputTokens: 10, costUSD: 0.1 },
      "claude-sonnet-5-5": { inputTokens: 500, outputTokens: 50, cacheReadInputTokens: 1000, cacheCreationInputTokens: 0, costUSD: 0.01 },
    };
    expect(remainderEvents(usage, reported, "s", "t1", "2026-12-04T10:00:00.000Z")).toEqual([{ key: "s:rest:claude-sonnet-5-5",
      at: "2026-12-04T10:00:00.000Z", model: "claude-sonnet-5-5", input: 500, cached_input: 1000, cache_creation: 0, output: 50,
      reasoning: null, ticket_id: "t1" }]);
    // More than reported for the main model: only the difference; less: nothing (clamped at 0).
    expect(remainderEvents({ "claude-opus-5-5": { ...usage["claude-opus-5-5"], outputTokens: 25 } }, reported, "s", null)
      .map(e => [e.key, e.input, e.output, e.cached_input, e.cache_creation, e.cache_creation_1h])).toEqual([["s:rest:claude-opus-5-5", 0, 5, 0, 0, 0]]);
    expect(remainderEvents({ "claude-opus-5-5": { ...usage["claude-opus-5-5"], outputTokens: 5 } }, reported, "s", null)).toEqual([]);
    // A modelUsage key that is an alias matches the reported model through canonicalModel.
    expect(remainderEvents({ opus: { ...usage["claude-opus-5-5"], canonicalModel: "claude-opus-5-5" } }, reported, "s", null)).toEqual([]);
    expect(remainderEvents(null, reported, "s", null)).toEqual([]);
  });

  test("stream-json per-call events: one per message id, partial output merged, session totals equal modelUsage", () => {
    // As Claude Code prints them: one line per content block, stop_reason null, output_tokens partial.
    const line = (id: string, output: number, extra: Record<string, unknown> = {}) => ({ type: "assistant", parent_tool_use_id: null,
      timestamp: "2026-12-14T10:00:00.000Z", message: { id, model: "claude-opus-5-5", stop_reason: null,
        usage: { input_tokens: 3, cache_read_input_tokens: 20000, cache_creation_input_tokens: 500,
          cache_creation: { ephemeral_1h_input_tokens: 500 }, output_tokens: output } }, ...extra });
    const sent: TokenEvent[] = [];
    const reported = new Map<string, Totals>();
    const calls = new CallTokens(event => { sent.push(event); addTotals(reported, event); });
    calls.line(line("m1", 1), "s", "t1");
    calls.line(line("m1", 1), "s", "t1");
    calls.line(line("m1", 40), "s", "t1");
    expect(sent).toEqual([]);
    calls.line(line("m2", 2), "s", "t1");
    calls.line({ type: "assistant", parent_tool_use_id: "toolu_1", message: { id: "sub", model: "claude-sonnet-5-5", stop_reason: null,
      usage: { input_tokens: 700, output_tokens: 9 } } }, "s", "t1");
    calls.line(line("m1", 99), "s", "t1"); // Already sent: never counted twice.
    calls.flush();
    calls.flush();
    expect(sent.map(e => [e.key, e.input, e.cached_input, e.cache_creation, e.cache_creation_1h, e.output]))
      .toEqual([["s:m1", 3, 20000, 500, 500, 40], ["s:m2", 3, 20000, 500, 500, 2]]);
    // A line with a stop_reason sends its message at once.
    const finished: TokenEvent[] = [];
    new CallTokens(event => finished.push(event)).line(line("m3", 7, {}), "s", null);
    expect(finished).toEqual([]);
    const done = new CallTokens(event => finished.push(event));
    done.line({ ...line("m4", 8), message: { ...line("m4", 8).message, stop_reason: "tool_use" } }, "s", null);
    expect(finished.map(e => e.key)).toEqual(["s:m4"]);
    // The result's modelUsage (true output 50 + 30, the subagent's 700/9): per-call rows plus the remainder equal it exactly.
    const modelUsage = {
      "claude-opus-5-5": { inputTokens: 6, outputTokens: 80, cacheReadInputTokens: 40000, cacheCreationInputTokens: 1000,
        cacheCreationEphemeral1hInputTokens: 1000 },
      "claude-sonnet-5-5": { inputTokens: 700, outputTokens: 9, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
    };
    const all = [...sent, ...remainderEvents(modelUsage, reported, "s", "t1")];
    const sum = (field: "input" | "cached_input" | "cache_creation" | "output") => all.reduce((n, e) => n + (e[field] ?? 0), 0);
    expect([sum("input"), sum("cached_input"), sum("cache_creation"), sum("output")]).toEqual([706, 40000, 1000, 89]);
    expect(all.filter(e => e.key.includes(":rest:")).map(e => [e.key, e.output])).toEqual([["s:rest:claude-opus-5-5", 38], ["s:rest:claude-sonnet-5-5", 9]]);
  });

  test("the sessions' config directory: 0700, generated settings without plugins, hooks or status line, no credentials", () => {
    const home = mkdtempSync(join(tmpdir(), "ticket-claude-home-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    const dir = prepareClaudeHome(join(home, "state", "claude-worker-home"), home);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
    expect(settings).toEqual(GENERATED_SETTINGS);
    expect(settings).toEqual({ attribution: { commit: "", pr: "" }, autoCompactWindow: 150000 });
    // td-1: the window override is written as given; out of Claude Code's range (>= 100000) it is refused, not ignored.
    expect(prepareClaudeHome(dir, home, 400000)).toBe(dir);
    expect(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"))).toEqual({ attribution: { commit: "", pr: "" }, autoCompactWindow: 400000 });
    for (const bad of [99999, 1000001, 150000.5, Number.NaN]) expect(() => prepareClaudeHome(dir, home, bad)).toThrow("100000..1000000 tokens");
    expect(statSync(join(dir, "settings.json")).mode & 0o777).toBe(0o600);
    expect(existsSync(join(dir, ".credentials.json"))).toBe(false);
    // Again is fine (the settings are rewritten); the user's own ~/.claude or home is refused.
    expect(prepareClaudeHome(dir, home)).toBe(dir);
    expect(() => prepareClaudeHome(join(home, ".claude"), home)).toThrow("must not be ~/.claude");
    expect(() => prepareClaudeHome(home, home)).toThrow("must not be ~/.claude");
  });

  test("argv, subagents and models", () => {
    const args = headlessArgs({ sessionId: "s-1", model: "opus", effort: "high", extra: validateClaudeExtraArgs(["--add-dir", "/x"]) });
    expect(args.slice(0, 8)).toEqual(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--session-id", "s-1"]);
    expect(args).toContain("--dangerously-skip-permissions");
    expect(args).toContain("--strict-mcp-config");
    expect(args.slice(-2 - schedulingBlock.length)).toEqual(["--add-dir", "/x", ...schedulingBlock]);
    expect(headlessArgs({ sessionId: "s", model: null, effort: null })).not.toContain("--model");
    expect(JSON.parse(agentsJson())).toEqual({
      hard: { description: expect.any(String), prompt: expect.any(String), model: "opus", effort: "high" },
      bulk: { description: expect.any(String), prompt: expect.any(String), model: "sonnet", effort: "high" } });
    expect(subagentReport()).toEqual([{ role: "hard", model: "opus", effort: "high" }, { role: "bulk", model: "sonnet", effort: "high" }]);
    const models = claudeModels();
    expect(models.find(m => m.id === "opus")).toEqual({ id: "opus", label: "Opus", efforts: ["low", "medium", "high", "xhigh"], default_effort: "medium" });
    expect(models.find(m => m.id === "claude-haiku-4-5")).toEqual({ id: "claude-haiku-4-5", label: "Haiku 4.5", efforts: [], default_effort: null });
    expect(models.length).toBe(25);
  });
});

describe("claude worker", () => {
  test("rejects a Claude option terminator before contacting the broker", async () => {
    const { broker, logged, start, until } = setup();
    const { worker, stderr } = start({ args: ["--claude-arg=--"], sandbox: false });
    await until(() => worker.exitCode !== null || broker.meCalls.length > 0, "configuration rejection");
    expect(broker.meCalls).toHaveLength(0);
    expect(await worker.exited).toBe(1);
    expect(await stderr()).toContain("Invalid --claude-arg: the -- option terminator");
    expect(broker.upgrades).toHaveLength(0);
    expect(broker.calls).toHaveLength(0);
    expect(logged("start")).toHaveLength(0);
  });

  test.each([
    ["stop", "Stopped by operator", "Completed report"],
    ["timeout", "Timed out after 3 s; the Claude session was killed. Inspect the workspace before retrying.", "📝".repeat(12500)],
    ["shutdown", "worker stopped", "Completed report"],
  ])("keeps accumulated results on %s", async (end, reason, report) => {
    const results = [report, "A later turn"].map(result =>
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result, queued_turn_count: 1 }));
    // Emit two completed turns before the fake CLI takes over and hangs on the pending turn.
    const { broker, logged, start, finished, until } = setup(`printf '%s\\n' '${results.join("' '")}'`);
    const { worker } = start({ sandbox: false, args: ["--timeout", "3"] });
    await broker.connected();
    broker.assign("B", "partial", "slow");
    await until(() => logged("message").length > 0, "the pending turn");
    if (end === "stop") broker.stopTicket("partial");
    if (end === "shutdown") worker.kill("SIGTERM");
    const prefix = `${reason}\n\n---\n\n`;
    const combined = `${report}\n\n---\n\nA later turn`;
    expect(await finished("partial")).toMatchObject({
      status: "failed", result: prefix + Array.from(combined).slice(-(12000 - prefix.length)).join(""),
    });
    if (end === "shutdown") expect(await worker.exited).toBe(0);
  }, 15000);

  test("keeps a result written as the cancelled session exits", async () => {
    const result = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Report at exit" });
    const { broker, logged, start, finished, until } = setup(`
emit_result() {
  printf '%s\\n' '${result}'
  exit 0
}
trap emit_result INT TERM
printf '{"event":"ready","pid":%s}\\n' "$$" >> "$FAKE_CLAUDE_LOG"
while :; do sleep 1; done
`);
    start({ sandbox: false });
    await broker.connected();
    broker.assign("B", "exit-report", "work");
    await until(() => logged("ready").length > 0, "the cancellation handler");
    broker.stopTicket("exit-report");
    expect(await finished("exit-report")).toMatchObject({
      status: "failed", result: "Stopped by operator\n\n---\n\nReport at exit",
    });
  });

  test.each([["empty", ""], ["whitespace-only", " \n\t "]])(
    "trims the interrupted report when the completed turn is %s", async (_kind, result) => {
      const line = JSON.stringify({ type: "result", subtype: "success", is_error: false, result, queued_turn_count: 1 });
      const { broker, logged, start, finished, until } = setup(`printf '%s\\n' '${line}'`);
      start({ sandbox: false });
      await broker.connected();
      broker.assign("B", "blank-turn", "slow");
      await until(() => logged("message").length > 0, "the pending turn");
      broker.stopTicket("blank-turn");
      expect(await finished("blank-turn")).toMatchObject({
        status: "failed", result: "Stopped by operator\n\n---",
      });
    });

  test.each(["completion", "stop"])("the broker accepts joined results with malformed earlier text on %s", async end => {
    const stopping = end === "stop";
    const earlier = JSON.stringify({ type: "result", result: "Earlier 📝 \uD800\0\uDC00", queued_turn_count: 1 });
    const report = JSON.stringify({ type: "result", result: "Clean report", queued_turn_count: 1 });
    const prelude = stopping
      ? `printf '%s\\n' '${earlier}' '${report}'`
      : `printf '%s\\n' '${earlier}'`;
    const { broker, logged, start, finished, until } = setup(prelude);
    let finishStatus: number | undefined;
    broker.handler = (tool, body) => {
      if (tool !== "finish_task") return;
      try {
        requiredText(body, "result", 12000);
        finishStatus = 200;
      } catch (error) {
        if (!(error instanceof RequestError)) throw error;
        finishStatus = error.status;
        return { status: error.status, json: { error: error.message } };
      }
    };
    start({ sandbox: false });
    await broker.connected();
    broker.assign("B", "joined-result", stopping ? "slow" : "Clean report");
    if (stopping) {
      await until(() => logged("message").length > 0, "the pending turn");
      broker.stopTicket("joined-result");
    }
    const done = await finished("joined-result");
    expect(finishStatus).toBe(200);
    expect(done).toMatchObject({
      status: stopping ? "failed" : "done",
      result: stopping ? "Stopped by operator\n\n---\n\nEarlier 📝 ��\n\n---\n\nClean report"
        : "Earlier 📝 ��\n\n---\n\nDone: Clean report",
    });
  });

  const exactLimit = "📝".repeat(11999) + "🚀";
  test.each([
    ["malformed", "Report 📝 \0\uD800", "Report 📝 \uFFFD"],
    ["clean", "  Report 📝\n\n  indented\ttext\n", "Report 📝\n\n  indented\ttext"],
    ["NUL-only", "\0", "Done."],
    ["exact-limit", exactLimit, exactLimit],
    ["over-limit", `  ${exactLimit} overflow\n`, exactLimit],
  ])("the broker finishes a ticket with a single result (%s)", async (_kind, result, expected) => {
    const line = JSON.stringify({ type: "result", subtype: "success", is_error: false, result });
    const { broker, start, finished, until } = setup(`printf '%s\\n' '${line}'\nexit 0`);
    broker.handler = (tool, body) => {
      if (tool !== "finish_task") return;
      try {
        requiredText(body, "result", 12000);
      } catch (error) {
        if (!(error instanceof RequestError)) throw error;
        return { status: error.status, json: { error: error.message } };
      }
    };
    start({ sandbox: false });
    await broker.connected();
    broker.assign("B", "single-result", "work");
    const done = await finished("single-result");
    await until(() => broker.tickets.get("single-result")?.status === "done", "the broker to finish the ticket", 2000);
    expect(done).toMatchObject({ status: "done", result: expected });
  });

  test.each([1000, 12500])("reports the original report followed by the reminder response (report length %i)", async length => {
    const { broker, start, finished } = setup();
    start({ sandbox: false, env: { FAKE_CLAUDE_REMINDER_RESULT: "1" } });
    await broker.connected();
    const report = "Report starts here. " + "📝".repeat(length) + " Report ends here.";
    broker.assign("B", "report", report);
    const done = await finished("report");
    const combined = `Done: ${report}\n\n---\n\nSee my previous result for the full report.`;
    expect(done).toMatchObject({ status: "done", result: Array.from(combined).slice(-12000).join("") });
  });

  test("keeps the report when the last result is an error", async () => {
    const { broker, start, finished } = setup();
    start({ sandbox: false, env: { FAKE_CLAUDE_REMINDER_RESULT: "error" } });
    await broker.connected();
    const report = "📝".repeat(12500);
    broker.assign("B", "report", report);
    const error = "Claude Code error: Reminder turn failed. Inspect the workspace before retrying.";
    const combined = `Done: ${report}\n\n---\n\n${error}`;
    expect(await finished("report")).toMatchObject({ status: "failed", result: Array.from(combined).slice(-12000).join("") });
  });

  // Goal 22 #10 (G19 T1a): the main turn's error result, then the soft-timeout warning's successful turn, was reported done.
  test("a main-turn error followed by a successful warning turn fails the ticket and keeps the error", async () => {
    const { broker, start, finished } = setup();
    start({ sandbox: false, args: ["--timeout", "6"], env: { FAKE_CLAUDE_SLOW_MS: "5000" } });
    await broker.connected();
    broker.assign("B", "error-warn", "slow fail");
    const done = await finished("error-warn");
    expect(done.status).toBe("failed");
    expect(done.result).toStartWith("Something went wrong\n\n---\n\nDone: MASTER: time is almost up");
    expect(done.result).toEndWith("The turn before the soft-timeout warning ended in an error: Something went wrong. Inspect the workspace before retrying.");
  }, 20000);

  test("a fresh session per ticket, with the verified flags, headers and environment", async () => {
    const { dir, broker, logged, start, finished, sessionOf } = setup();
    start();
    await broker.connected();
    broker.assign("B", "t1", "first");
    expect(await finished("t1")).toMatchObject({ status: "done", result: "Done: first" });
    broker.assign("B", "t2", "second");
    expect(await finished("t2")).toMatchObject({ status: "done", result: "Done: second" });
    const starts = logged("start");
    expect(starts).toHaveLength(2);
    // Each session runs in its own bwrap pid namespace (the kernel may reuse a freed one's number).
    for (const entry of starts) expect(entry.pidns).not.toBe(ownPidns);
    expect(new Set(starts.map(sessionOf)).size).toBe(2);
    for (const entry of starts) {
      expect(entry.args!.slice(0, 6)).toEqual(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"]);
      expect(entry.args).toContain("--dangerously-skip-permissions");
      expect(JSON.parse(entry.args![entry.args!.indexOf("--agents") + 1])).toMatchObject({ hard: { model: "opus" }, bulk: { model: "sonnet" } });
      expect(entry.env).toEqual([]);
      expect(entry.configDir).toBe(join(dir, "state", "claude-worker-home"));
      expect(entry.oauth).toBe(true);
    }
    const settings = JSON.parse(readFileSync(join(dir, "state", "claude-worker-home", "settings.json"), "utf8"));
    expect(settings).toEqual({ attribution: { commit: "", pr: "" }, autoCompactWindow: 150000 });
    expect(JSON.stringify(settings)).not.toMatch(/enabledPlugins|hooks|statusLine|ticket-channel/);
    expect(existsSync(join(dir, "state", "claude-worker-home", ".credentials.json"))).toBe(false);
    const ws = broker.connections[0].headers;
    expect(ws).toMatchObject({ "x-ticket-client": "claude-worker", "x-ticket-account": "claude@example.test",
      "x-ticket-capabilities": "usage-refresh, model-config, ticket-model, ask-master" });
    for (const call of broker.calls) expect(call.headers["x-ticket-session"]).toBe(ws["x-ticket-session"]);
    // Goal 12: the tool calls declare ticket-model too (the broker reads it on the request or the upgrade).
    for (const call of broker.calls) expect(call.headers["x-ticket-capabilities"]).toBe(CAPABILITIES);
  }, 40000);

  test("model config: reported with the subagents; a pushed model and effort start the next session", async () => {
    const { broker, logged, start, finished } = setup();
    start();
    await broker.connected();
    await broker.until(() => broker.modelConfigs.length > 0);
    const first = broker.modelConfigs[0].body;
    expect(first).toMatchObject({ applies: "next_turn", applied_request_id: null, current: { model: null, effort: null },
      subagents: [{ role: "hard", model: "opus", effort: "high" }, { role: "bulk", model: "sonnet", effort: "high" }] });
    expect((first.models as unknown[]).length).toBe(25);
    const request_id = crypto.randomUUID();
    broker.push({ kind: "model_config", model: "sonnet", effort: "high", request_id });
    await broker.until(() => broker.modelConfigs.some(r => r.body.applied_request_id === request_id));
    broker.push({ kind: "model_config", model: "gpt-9", effort: null, request_id: crypto.randomUUID() });
    broker.assign("B", "m1", "model");
    await finished("m1");
    const args = logged("start")[0].args!;
    expect(args.slice(args.indexOf("--model"), args.indexOf("--model") + 2)).toEqual(["--model", "sonnet"]);
    expect(args.slice(args.indexOf("--effort"), args.indexOf("--effort") + 2)).toEqual(["--effort", "high"]);
    expect(broker.modelConfigs.at(-1)!.body).toMatchObject({ applied_request_id: request_id, current: { model: "sonnet", effort: "high" } });
  }, 40000);
});
