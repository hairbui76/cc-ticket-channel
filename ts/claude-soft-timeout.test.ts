// Goal 19 T1a: the Claude worker's soft timeout. One warning into the running session shortly before the hard
// timeout (never twice, never after the turn ended); a hard timeout keeps the session's last substantive report; a
// session that finished before the kill keeps its normal result. Fake broker and fake `claude -p`, no sandbox,
// short timeouts (a box under 600 s warns at 70%).
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeBroker } from "./testing/fake-broker";
import { assistantReport, isStubReport } from "./claude-headless";
import { SOFT_TIMEOUT_WARNING, softWarningAfter } from "./claude-worker";

const root = join(import.meta.dir, "..");
const fixtures = join(root, ".test-sandbox");
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

type Logged = { pid: number; event: string; text?: string };

function setup(fakeEnv: Record<string, string> = {}) {
  mkdirSync(fixtures, { recursive: true });
  const dir = mkdtempSync(join(fixtures, "claude-soft-"));
  const broker = new FakeBroker();
  const log = join(dir, "claude.log");
  const claude = join(dir, "fake-claude");
  writeFileSync(join(dir, "B.token"), "test-token-B\n");
  cleanup.push(() => broker.stop(), () => rmSync(dir, { recursive: true, force: true }));
  const fake = { FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_SLOW_MS: "60000", FAKE_CLAUDE_LOG_RECEIVED: "1", ...fakeEnv };
  writeFileSync(claude, `#!/bin/sh
export ${Object.entries(fake).map(([name, value]) => `${name}='${value}'`).join(" ")}
exec "${process.execPath}" "${join(import.meta.dir, "testing", "fake-claude.ts")}" "$@"
`);
  chmodSync(claude, 0o700);
  const logged = (event: string): Logged[] => {
    const text = existsSync(log) ? readFileSync(log, "utf8") : "";
    return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map(line => JSON.parse(line))
      .filter((entry: Logged) => entry.event === event);
  };
  let stderr = "";
  function start(timeout: string, resumeInitSeconds?: string) {
    const env = { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] =>
      entry[1] !== undefined && !entry[0].startsWith("TICKET_") && entry[0] !== "ANTHROPIC_API_KEY")),
      HOME: dir, CLAUDE_CODE_OAUTH_TOKEN: "fake-oauth-token-value", TICKET_ACCOUNT: "claude@example.test",
      TICKET_CLAUDE_RESUME_INIT_SECONDS: resumeInitSeconds };
    const worker = Bun.spawn(["bun", "ts/claude-worker.ts", "--actor", "B", "--broker", broker.url, "--token-file", join(dir, "B.token"),
      "--cwd", dir, "--claude", claude, "--state-dir", join(dir, "state"), "--stop-grace", "1", "--no-sandbox", "--timeout", timeout],
      { cwd: root, stdout: "inherit", stderr: "pipe", env });
    void (async () => { for await (const chunk of worker.stderr as ReadableStream<Uint8Array>) stderr += new TextDecoder().decode(chunk); })();
    cleanup.push(async () => { worker.kill("SIGKILL"); await worker.exited; });
    return worker;
  }
  const finished = (id: string) => broker.call("finish_task", call => call.body.id === id, 20000).then(call => call.body);
  return { broker, logged, start, finished, stderr: () => stderr };
}

const warnings = (entries: Logged[]) => entries.filter(entry => entry.text === SOFT_TIMEOUT_WARNING);
const killed = (timeout: number) => `Timed out after ${timeout} s; the Claude session was killed. Inspect the workspace before retrying.`;

describe("soft timeout: timing and report helpers", () => {
  test("300 s before the end of a box of at least 600 s, else at 70%", () => {
    expect(softWarningAfter(1800)).toBe(1500);
    expect(softWarningAfter(600)).toBe(300);
    expect(softWarningAfter(599)).toBeCloseTo(419.3);
    expect(softWarningAfter(2)).toBeCloseTo(1.4);
  });

  test("a stub is not a report; a subagent's or an API error's text is not the session's report", () => {
    for (const stub of ["Waiting on tests.", "I'm waiting on tests.", "Still waiting for the build...", "Standing by.", "I'll report back when CI ends.", "  "]) {
      expect(isStubReport(stub)).toBe(true);
    }
    expect(isStubReport("Waiting on tests turned out to be the bug: " + "x".repeat(200))).toBe(false);
    expect(isStubReport("Implemented the fix; tests pass.")).toBe(false);
    expect(isStubReport("Waiting on CI; branch wip/x pushed, fix done")).toBe(false);
    expect(isStubReport("I'm waiting on tests.")).toBe(true);
    expect(isStubReport("Waiting caused duplicate charges. Fixed and verified.")).toBe(false);
    expect(isStubReport("Waiting.Finished.")).toBe(false);
    expect(isStubReport("Working on it now: running suite")).toBe(false);
    expect(isStubReport("Waiting on the build, which takes a while because the whole workspace is rebuilt from scratch today")).toBe(false);
    expect(isStubReport("Standing by for review: pushed")).toBe(false);
    const line = (text: string, extra: Record<string, unknown> = {}, reason: string | null = "end_turn") =>
      ({ type: "assistant", parent_tool_use_id: null,
        message: { stop_reason: reason, content: [{ type: "thinking", thinking: "" }, { type: "text", text }] }, ...extra });
    expect(assistantReport(line("Report"))).toBe("Report");
    expect(assistantReport(line("Unfinished report", {}, null))).toBeNull();
    expect(assistantReport(line("Waiting on tests."))).toBeNull();
    expect(assistantReport(line("Sub report", { parent_tool_use_id: "toolu_1" }))).toBeNull();
    expect(assistantReport(line("You've hit your limit", { is_api_error_message: true, error: "rate_limit" }))).toBeNull();
  });
});

describe("soft timeout: the Claude worker", () => {
  test("the warning arrives once, at about 70% of a short box, as a user message; the hard timeout keeps the last report, not a later stub", async () => {
    const { broker, logged, start, finished, stderr } = setup();
    start("2");
    await broker.connected();
    const assigned = performance.now();
    broker.assign("B", "warn", "progress stubafter slow");
    const result = await finished("warn");
    const elapsed = performance.now() - assigned;
    const received = logged("received");
    expect(warnings(received)).toHaveLength(1);
    expect(received.map(entry => entry.text)).toEqual(["progress stubafter slow", SOFT_TIMEOUT_WARNING]);
    expect(elapsed).toBeGreaterThan(2000);
    expect(result).toMatchObject({ status: "failed",
      result: `${killed(2)} Last report from the session:\n\nProgress report: progress stubafter slow` });
    expect(stderr()).toContain("Ticket warn: soft-timeout warning sent");
    expect(stderr().match(/soft-timeout warning/g)).toHaveLength(1);
  }, 20000);

  test("the warning is sent at the right time: not before 70% of the box", async () => {
    const { broker, logged, start, finished } = setup();
    start("3");
    await broker.connected();
    broker.assign("B", "timing", "slow");
    const assigned = performance.now();
    while (warnings(logged("received")).length === 0 && performance.now() - assigned < 10000) await Bun.sleep(20);
    const at = performance.now() - assigned;
    expect(at).toBeGreaterThan(2100 - 300);
    expect(at).toBeLessThan(3000);
    expect((await finished("timing")).status).toBe("failed");
    expect(warnings(logged("received"))).toHaveLength(1);
  }, 20000);

  test("no warning after the turn has ended; a final result before the kill stays done", async () => {
    // The final result arrives at once; the session then lingers past both the warning (0.7 s) and the hard timeout (1 s).
    const { broker, logged, start, finished, stderr } = setup({ FAKE_CLAUDE_EXIT_DELAY_MS: "5000" });
    start("1");
    await broker.connected();
    broker.assign("B", "ended", "quick");
    expect(await finished("ended")).toMatchObject({ status: "done", result: "Done: quick" });
    expect(warnings(logged("received"))).toHaveLength(0);
    expect(stderr()).not.toContain("soft-timeout warning sent");
  }, 20000);

  test("a timed-out session with no assistant text keeps today's text", async () => {
    // "slow" writes no assistant text before its (60 s) wait.
    const { broker, logged, start, finished } = setup();
    start("1");
    await broker.connected();
    broker.assign("B", "silent", "slow");
    expect(await finished("silent")).toMatchObject({ status: "failed", result: killed(1) });
    expect(warnings(logged("received"))).toHaveLength(1);
  }, 20000);

  test("main success, then a failing warning turn: still done with the original report", async () => {
    const { broker, logged, start, finished } = setup({ FAKE_CLAUDE_SLOW_MS: "1700", FAKE_CLAUDE_WARNING_FAIL: "1" });
    start("2");
    await broker.connected();
    broker.assign("B", "warnfail", "slow");
    expect(await finished("warnfail")).toMatchObject({ status: "done", result: "Done: slow" });
    expect(warnings(logged("received"))).toHaveLength(1);
  }, 20000);

  test("keeps real coordinator work queued after the warning", async () => {
    const { broker, logged, start, finished } = setup({ FAKE_CLAUDE_SLOW_MS: "2600" });
    broker.me = { json: { actor: "B", coordinator: "lead", role: "worker" } };
    start("3");
    await broker.connected();
    broker.assign("B", "steered", "slow");
    const deadline = performance.now() + 5000;
    while (warnings(logged("received")).length === 0 && performance.now() < deadline) await Bun.sleep(15);
    expect(warnings(logged("received"))).toHaveLength(1);
    broker.message("B", "Verify the follow-up", { sender: "lead", ticket_id: "steered" });
    await broker.call("reply", call => call.body.body === "Message delivered to ticket steered's session.");
    expect(await finished("steered")).toMatchObject({ status: "done", result: expect.stringContaining(
      'Done: Message from coordinator "lead" about ticket steered:\n\nVerify the follow-up') });
  }, 20000);

  test("sends a due warning only to the fresh session when the resume fails", async () => {
    const { broker, logged, start, finished } = setup({ FAKE_CLAUDE_RESUME: "noinit", FAKE_CLAUDE_SLOW_MS: "4500" });
    start("5", "4");
    await broker.connected();
    broker.assign("B", "original", "quick");
    const session = (await broker.call("set_session", call => call.body.id === "original")).body.session;
    await finished("original");
    broker.assign("B", "fallback", "slow", { continue: { of: "original", session, previous_status: "done", previous_result: "Done: quick" } });
    expect(await finished("fallback")).toMatchObject({ status: "failed", continued: "fresh" });
    const sessions = logged("start");
    expect(sessions).toHaveLength(3);
    expect(warnings(logged("received")).map(entry => entry.pid)).toEqual([sessions[2].pid]);
  }, 20000);

  test("main success, then a late error during cancel: done", async () => {
    const { broker, start, finished } = setup({ FAKE_CLAUDE_EXIT_DELAY_MS: "5000", FAKE_CLAUDE_SIGINT_RESULT: "error" });
    start("1");
    await broker.connected();
    broker.assign("B", "lateerr", "quick");
    expect(await finished("lateerr")).toMatchObject({ status: "done", result: "Done: quick" });
  }, 20000);

  test("main success, then a late success during cancel: its report is not appended", async () => {
    const { broker, start, finished } = setup({ FAKE_CLAUDE_EXIT_DELAY_MS: "5000", FAKE_CLAUDE_SIGINT_RESULT: "success" });
    start("1");
    await broker.connected();
    broker.assign("B", "latesuccess", "quick");
    expect(await finished("latesuccess")).toMatchObject({ status: "done", result: "Done: quick" });
  }, 20000);

  test("a result flushed by the hard timeout's cancel, for the turn before the warning, does not make the ticket done", async () => {
    // The turn (3 s) outlives the box (2 s); the warning (1.4 s) is queued behind it; the cancel flushes a late success.
    const { broker, start, finished } = setup({ FAKE_CLAUDE_SLOW_MS: "3000", FAKE_CLAUDE_SIGINT_RESULT: "success" });
    start("2");
    await broker.connected();
    broker.assign("B", "flushed", "slow");
    expect(await finished("flushed")).toMatchObject({ status: "failed", result: expect.stringContaining("Timed out after 2 s") });
  }, 20000);
});
