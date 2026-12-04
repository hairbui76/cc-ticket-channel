// Claude worker against a fake broker and a fake `claude -p` (ts/testing/fake-claude.ts): a fresh
// session per ticket, chat to the right session, stop, timeout, no orphans, the clean stop with
// its release call, token events, blocked on a rate limit, and the model flags.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeBroker } from "./testing/fake-broker";
import { statSync } from "node:fs";
import { ClaudeUsage, GENERATED_SETTINGS, type Totals, addTotals, agentsJson, claudeModels, classifyClaudeError, headlessArgs,
  prepareClaudeHome, rateLimitWindows, remainderEvents, subagentReport, tokenEventOf } from "./claude-headless";

const root = join(import.meta.dir, "..");
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

type Logged = { pid: number; event: string; args?: string[]; text?: string; env?: string[]; configDir?: string | null; oauth?: boolean };

function setup(sessionPrelude = "") {
  const dir = mkdtempSync(join(tmpdir(), "ticket-claude-"));
  const broker = new FakeBroker();
  const releases = broker.releases;
  const claude = join(dir, "fake-claude");
  writeFileSync(claude, `#!/bin/sh\n${sessionPrelude}\nexec "${process.execPath}" "${join(import.meta.dir, "testing", "fake-claude.ts")}" "$@"\n`);
  chmodSync(claude, 0o700);
  writeFileSync(join(dir, "B.token"), "test-token-B\n");
  const log = join(dir, "claude.log");
  const grandchild = join(dir, "grandchild.pid");
  cleanup.push(() => broker.stop(), () => rmSync(dir, { recursive: true, force: true }));
  const logged = (event?: string): Logged[] => existsSync(log)
    ? readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter((entry: Logged) => !event || entry.event === event)
    : [];
  function start(extra: { args?: string[]; env?: Record<string, string> } = {}) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("TICKET_") && name !== "ANTHROPIC_API_KEY"));
    const worker = Bun.spawn(["bun", "ts/claude-worker.ts", "--actor", "B", "--broker", broker.url, "--token-file", join(dir, "B.token"),
      "--cwd", dir, "--claude", claude, "--state-dir", join(dir, "state"), "--stop-grace", "1", ...extra.args ?? []],
      { cwd: root, stdout: "inherit", stderr: "pipe", env: { ...env, HOME: dir, FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_GRANDCHILD: grandchild,
        FAKE_CLAUDE_SLOW_MS: "60000", CLAUDE_CODE_OAUTH_TOKEN: "fake-oauth-token-value", TICKET_ACCOUNT: "claude@example.test", ...extra.env } });
    let stderr = "";
    const collected = (async () => {
      for await (const chunk of worker.stderr as ReadableStream<Uint8Array>) stderr += new TextDecoder().decode(chunk);
    })();
    cleanup.push(async () => { worker.kill("SIGKILL"); await worker.exited; });
    return { worker, stderr: async () => { await collected; return stderr; } };
  }
  const finished = (id: string) => broker.call("finish_task", call => call.body.id === id, 20000).then(call => call.body);
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  async function until(test: () => boolean, what: string, ms = 15000) {
    const end = performance.now() + ms;
    while (!test()) {
      if (performance.now() > end) throw new Error(`Timed out waiting for ${what}`);
      await Bun.sleep(25);
    }
  }
  const sessionOf = (entry: Logged) => entry.args![entry.args!.indexOf("--session-id") + 1];
  return { dir, broker, releases, log, grandchild, logged, start, finished, alive, until, sessionOf };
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

  test("token event mapping: finished messages only; cache reads, writes and the 1-hour part", () => {
    const message = (extra: Record<string, unknown> = {}) => ({ type: "assistant", timestamp: "2026-12-04T10:00:00.000Z",
      message: { id: "msg_1", model: "claude-opus-5-5", stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 70,
        cache_read_input_tokens: 900, cache_creation_input_tokens: 40, cache_creation: { ephemeral_1h_input_tokens: 10 } }, ...extra } });
    expect(tokenEventOf(message(), "sess", "t1")).toEqual({ key: "sess:msg_1", at: "2026-12-04T10:00:00.000Z", model: "claude-opus-5-5",
      input: 5, cached_input: 900, cache_creation: 40, cache_creation_1h: 10, output: 70, reasoning: null, ticket_id: "t1" });
    expect(tokenEventOf(message({ stop_reason: null }), "sess", null)).toBeNull();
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

  test("the sessions' config directory: 0700, generated settings without plugins, hooks or status line, no credentials", () => {
    const home = mkdtempSync(join(tmpdir(), "ticket-claude-home-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    const dir = prepareClaudeHome(join(home, "state", "claude-worker-home"), home);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
    expect(settings).toEqual(GENERATED_SETTINGS);
    expect(settings).toEqual({ attribution: { commit: "", pr: "" } });
    expect(statSync(join(dir, "settings.json")).mode & 0o777).toBe(0o600);
    expect(existsSync(join(dir, ".credentials.json"))).toBe(false);
    // Again is fine (the settings are rewritten); the user's own ~/.claude or home is refused.
    expect(prepareClaudeHome(dir, home)).toBe(dir);
    expect(() => prepareClaudeHome(join(home, ".claude"), home)).toThrow("must not be ~/.claude");
    expect(() => prepareClaudeHome(home, home)).toThrow("must not be ~/.claude");
  });

  test("argv, subagents and models", () => {
    const args = headlessArgs({ sessionId: "s-1", model: "opus", effort: "high", extra: ["--add-dir", "/x"] });
    expect(args.slice(0, 8)).toEqual(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--session-id", "s-1"]);
    expect(args).toContain("--dangerously-skip-permissions");
    expect(args).toContain("--strict-mcp-config");
    expect(args.slice(-2)).toEqual(["--add-dir", "/x"]);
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
    expect(new Set(starts.map(entry => entry.pid)).size).toBe(2);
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
    expect(Object.keys(settings)).toEqual(["attribution"]);
    expect(JSON.stringify(settings)).not.toMatch(/enabledPlugins|hooks|statusLine|ticket-channel/);
    expect(existsSync(join(dir, "state", "claude-worker-home", ".credentials.json"))).toBe(false);
    const ws = broker.connections[0].headers;
    expect(ws).toMatchObject({ "x-ticket-client": "claude-worker", "x-ticket-account": "claude@example.test",
      "x-ticket-capabilities": "usage-refresh, model-config" });
    for (const call of broker.calls) expect(call.headers["x-ticket-session"]).toBe(ws["x-ticket-session"]);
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

  test("chat during a ticket goes to that ticket's session; idle chat gets its own session, dropped when a ticket starts", async () => {
    const { broker, logged, start, finished, alive, until } = setup();
    start({ env: { FAKE_CLAUDE_SLOW_MS: "1500" } });
    await broker.connected();
    broker.assign("B", "c1", "slow work");
    await until(() => logged("start").length === 1, "the ticket session");
    broker.message("B", "also check the tests", { ticket_id: "c1" });
    await broker.call("reply", call => String(call.body.body).includes("delivered"));
    expect(await finished("c1")).toMatchObject({ status: "done", result: "Done: also check the tests" });
    const ticketPid = logged("start")[0].pid;
    expect(logged("message").map(entry => [entry.pid, entry.text])).toEqual([[ticketPid, "slow work"], [ticketPid, "also check the tests"]]);
    // Idle: a new chat-only session answers, and keeps the follow-up.
    broker.message("B", "hello");
    await broker.call("reply", call => call.body.body === "Done: hello");
    broker.message("B", "and again");
    await broker.call("reply", call => call.body.body === "Done: and again");
    const chat = logged("start")[1].pid;
    expect(chat).not.toBe(ticketPid);
    expect(logged("message").slice(2).map(entry => entry.pid)).toEqual([chat, chat]);
    // A ticket starts: the chat session goes, the ticket gets a third one.
    broker.assign("B", "c2", "quick");
    await finished("c2");
    expect(logged("start")).toHaveLength(3);
    await until(() => !alive(chat), "the chat session to end");
    // Chat tokens are chat/idle; ticket tokens carry the ticket.
    await broker.until(() => broker.tokens.flatMap(r => r.body.events as any[]).length >= 4, 15000, "token events");
    const events = broker.tokens.flatMap(r => r.body.events as any[]);
    expect(new Set(events.map(e => e.ticket_id))).toEqual(new Set(["c1", null, "c2"]));
  }, 40000);

  test("an idle chat session is dropped after --chat-idle; the next message starts a fresh one", async () => {
    const { broker, logged, start, alive, until } = setup();
    start({ args: ["--chat-idle", "1"] });
    await broker.connected();
    broker.message("B", "first");
    await broker.call("reply", call => call.body.body === "Done: first");
    const first = logged("start")[0].pid;
    await until(() => !alive(first), "the idle chat session to be dropped", 5000);
    broker.message("B", "second");
    await broker.call("reply", call => call.body.body === "Done: second");
    expect(logged("start").map(entry => entry.pid)).toEqual([first, expect.any(Number)]);
    expect(logged("start")[1].pid).not.toBe(first);
  }, 40000);

  test("stop cancels the session's whole process group; timeout fails the ticket; no grandchild outlives its ticket", async () => {
    const { broker, grandchild, logged, start, finished, alive, until } = setup();
    start({ args: ["--timeout", "2"] });
    await broker.connected();
    broker.assign("B", "s1", "grandchild slow");
    await until(() => existsSync(grandchild), "the grandchild");
    const orphan = Number(readFileSync(grandchild, "utf8"));
    expect(alive(orphan)).toBe(true);
    broker.stopTicket("s1");
    expect(await finished("s1")).toMatchObject({ status: "failed", result: "Stopped by operator" });
    expect(alive(logged("start")[0].pid)).toBe(false);
    expect(alive(orphan)).toBe(false);
    // The broker's stop event only: an operator message with the same words is chat for the session.
    broker.assign("B", "s2", "slow");
    await until(() => logged("start").length === 2, "the second session");
    broker.message("B", "Operator asks you to stop work on s2", { ticket_id: "s2" });
    await broker.call("reply", call => call.body.body === "Message delivered to ticket s2's session.");
    broker.stopTicket("s2");
    expect(await finished("s2")).toMatchObject({ status: "failed", result: "Stopped by operator" });
    // Timeout (2 s), and a grandchild left by a ticket that ended normally is killed too.
    rmSync(grandchild);
    broker.assign("B", "s3", "grandchild slow");
    expect(await finished("s3")).toMatchObject({ status: "failed", result: expect.stringContaining("Timed out after 2 s") });
    expect(alive(Number(readFileSync(grandchild, "utf8")))).toBe(false);
    rmSync(grandchild);
    broker.assign("B", "s4", "grandchild quick");
    expect(await finished("s4")).toMatchObject({ status: "done" });
    await until(() => existsSync(grandchild), "the grandchild pid");
    await until(() => !alive(Number(readFileSync(grandchild, "utf8"))), "the quick ticket's grandchild to be killed", 5000);
  }, 60000);

  for (const end of ["stop", "timeout", "clean exit"]) {
    test.skipIf(process.platform !== "linux")(`escaped descendants are cleaned up on ${end}`, async () => {
      // The detached child clears its environment on stop, so only the ancestry walk can find it.
      const { dir, broker, start, finished, logged, until } = setup(escapingChildren(end === "stop"));
      cleanup.push(async () => {
        let remaining = fixtureProcesses(dir);
        for (let attempt = 0; remaining.length && attempt < 20; attempt++) {
          for (const pid of remaining) {
            try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
          }
          await Bun.sleep(25);
          remaining = fixtureProcesses(dir);
        }
        expect(remaining).toEqual([]);
      });
      const { worker } = start({ args: ["--timeout", "2"] });
      await broker.connected();
      const assigned = performance.now();
      broker.assign("B", "escape", end === "clean exit" ? "quick" : "slow");
      const result = finished("escape");
      let deadline = assigned + 2000 + 1000 + 2000; // timeout + stop grace + 2 s
      if (end !== "clean exit") {
        await until(() => logged("start").length > 0, "the fixture to start", 2000);
        const sessionPid = logged("start")[0].pid;
        const detached = Number(readFileSync(join(dir, "detached.pid"), "utf8"));
        const timeout = Number(readFileSync(join(dir, "timeout.pid"), "utf8"));
        const loop = Number(readFileSync(join(dir, "loop.pid"), "utf8"));
        expect(procFields(detached)[3]).toBe(String(detached)); // A separate session (setsid).
        expect(Number(procFields(timeout)[1])).toBeGreaterThan(0);
        expect(Number(procFields(timeout)[1])).not.toBe(sessionPid); // Reparented before cancellation.
        expect(procFields(loop)[2]).toBe(String(timeout)); // timeout leads a separate process group.
        if (end === "stop") {
          deadline = performance.now() + 1000 + 2000;
          broker.stopTicket("escape");
        }
      }
      expect(await result).toMatchObject(end === "clean exit" ? { status: "done", result: "Done: quick" }
        : { status: "failed", result: end === "stop" ? "Stopped by operator" : expect.stringContaining("Timed out after 2 s") });
      await until(() => fixtureProcesses(dir).length === 0, "all fixture descendants to exit", deadline - performance.now());
      expect(performance.now()).toBeLessThan(deadline);
      expect(worker.exitCode).toBeNull();
    }, 25000);
  }

  test("SIGTERM: the running ticket fails as \"worker stopped\", the session is released, nothing is left, exit 0", async () => {
    const { broker, releases, grandchild, logged, start, finished, alive, until } = setup();
    const { worker, stderr } = start();
    await broker.connected();
    broker.assign("B", "q1", "grandchild slow");
    await until(() => existsSync(grandchild), "the grandchild");
    worker.kill("SIGTERM");
    expect(await finished("q1")).toMatchObject({ status: "failed", result: "worker stopped" });
    expect(await worker.exited).toBe(0);
    expect(releases).toHaveLength(1);
    // A deliberate stop: the broker records the worker as stopped (no worker_offline).
    expect(releases[0].body).toEqual({ reason: "stop" });
    expect(releases[0].headers).toMatchObject({ "x-ticket-client": "claude-worker",
      "x-ticket-session": broker.calls[0].headers["x-ticket-session"], authorization: "Bearer test-token-B" });
    expect(alive(logged("start")[0].pid)).toBe(false);
    expect(alive(Number(readFileSync(grandchild, "utf8")))).toBe(false);
    // The OAuth token is passed to the session and never printed.
    expect(await stderr()).not.toContain("fake-oauth-token-value");
  }, 40000);

  test("a reset during the SIGTERM shutdown, before the release, still exits 3 and sends no release", async () => {
    const { broker, releases, logged, start, finished, alive, until } = setup();
    const { worker } = start();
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
    broker.assign("B", "rs1", "slow");
    await until(() => logged("start").length === 1, "the session");
    worker.kill("SIGTERM");
    expect(await finished("rs1")).toMatchObject({ status: "failed", result: "worker stopped" });
    expect(await worker.exited).toBe(3);
    expect(releases).toHaveLength(0);
    expect(alive(logged("start")[0].pid)).toBe(false);
  }, 40000);

  test("a reset exits 3 and a pinned-out 409 exits 4, killing the running session without reporting it", async () => {
    const { broker, logged, start, alive, until } = setup();
    const first = start();
    await broker.connected();
    broker.assign("B", "r1", "slow");
    await until(() => logged("start").length === 1, "the session");
    broker.closeAll(4000, "Session reset by operator");
    expect(await first.worker.exited).toBe(3);
    expect(alive(logged("start")[0].pid)).toBe(false);
    expect(broker.calls.filter(call => call.tool === "finish_task")).toEqual([]);
    broker.rejectUpgrade = { status: 409, json: { error: "B is pinned to another session; reset it from the dashboard" } };
    expect(await start().worker.exited).toBe(4);
  }, 40000);

  test("tokens: one event per finished assistant message, keyed <session>:<message id>, through the token queue", async () => {
    const { broker, logged, start, finished, sessionOf } = setup();
    start();
    await broker.connected();
    broker.assign("B", "k1", "count me");
    await finished("k1");
    await broker.until(() => broker.tokens.length > 0, 15000, "a tokens post");
    const [post] = broker.tokens;
    expect(post.body).toMatchObject({ billing: "subscription", cost_source: null });
    const session = sessionOf(logged("start")[0]);
    expect(post.body.events).toEqual([{ key: `${session}:msg_fake_1_${logged("start")[0].pid}`, at: expect.any(String), model: "claude-opus-5-5",
      input: 100, cached_input: 300, cache_creation: 40, cache_creation_1h: 10, output: 20, reasoning: null, ticket_id: "k1" }]);
    expect(post.headers["x-ticket-client"]).toBe("claude-worker");
  }, 40000);

  test("subagent tokens: per-message events for the main session, the rest per model at its end, nothing twice", async () => {
    const { broker, logged, start, finished, sessionOf } = setup();
    start();
    await broker.connected();
    broker.assign("B", "a1", "subagent work");
    await finished("a1");
    const session = sessionOf(logged("start")[0]);
    await broker.until(() => broker.tokens.flatMap(r => r.body.events as any[]).some(e => e.key.includes(":rest:")), 15000, "the remainder");
    const events = broker.tokens.flatMap(r => r.body.events as any[]);
    expect(events.map(e => e.key).sort()).toEqual([`${session}:msg_fake_1_${logged("start")[0].pid}`, `${session}:rest:claude-sonnet-5-5`].sort());
    expect(events.find(e => e.key.endsWith(":rest:claude-sonnet-5-5"))).toMatchObject({ model: "claude-sonnet-5-5", input: 500,
      cached_input: 1000, cache_creation: 0, output: 50, ticket_id: "a1" });
    // The session's total is exactly modelUsage: the main message once, the subagent once.
    const sum = (field: string) => events.reduce((n, e) => n + (e[field] ?? 0), 0);
    expect([sum("input"), sum("output"), sum("cached_input")]).toEqual([600, 70, 1300]);
  }, 40000);

  test("API-key billing: cost deltas from total_cost_usd with cost_source client", async () => {
    const { broker, logged, start, finished, sessionOf } = setup();
    start({ env: { ANTHROPIC_API_KEY: "sk-fake" } });
    await broker.connected();
    broker.assign("B", "p1", "cost");
    await finished("p1");
    await broker.until(() => broker.tokens.flatMap(r => r.body.events as any[]).some(e => e.cost_usd !== undefined), 15000, "a cost event");
    const body = broker.tokens.at(-1)!.body;
    expect(body).toMatchObject({ billing: "api_key", cost_source: "client" });
    const session = sessionOf(logged("start")[0]);
    expect(broker.tokens.flatMap(r => r.body.events as any[]).find(e => e.cost_usd !== undefined))
      .toMatchObject({ key: `${session}:cost:250000`, cost_usd: 0.25, ticket_id: "p1", input: null });
  }, 40000);

  test("a 429 from Claude Code reports blocked (quota with a rejected window) and the windows; a working turn clears it", async () => {
    const { broker, start, finished } = setup();
    start();
    await broker.connected();
    broker.assign("B", "l1", "ratelimit");
    expect(await finished("l1")).toMatchObject({ status: "failed", result: expect.stringContaining("(rate_limit)") });
    await broker.until(() => broker.usage.some(r => r.body.blocked !== null), 15000, "a blocked report");
    const blocked = broker.usage.find(r => r.body.blocked !== null)!.body;
    expect(blocked).toMatchObject({ source: "claude-statusline", blocked: { reason: "quota" },
      windows: [{ id: "five_hour", used_percent: 100 }, { id: "seven_day", used_percent: 40 }] });
    broker.assign("B", "l2", "fine");
    await finished("l2");
    await broker.until(() => broker.usage.at(-1)!.body.blocked === null, 15000, "the block to clear");
    expect(broker.usage.at(-1)!.body.windows).toMatchObject([{ id: "five_hour", used_percent: 12 }, { id: "seven_day", used_percent: 34 }]);
    // The assistant's rate_limit error alone (no rejected window): a rate limit.
    broker.assign("B", "l3", "throttle");
    await finished("l3");
    await broker.until(() => broker.usage.at(-1)!.body.blocked !== null, 15000, "a rate-limit block");
    expect(broker.usage.at(-1)!.body.blocked).toMatchObject({ reason: "rate_limit", message: "You've hit your limit · resets 3pm" });
  }, 40000);
});
