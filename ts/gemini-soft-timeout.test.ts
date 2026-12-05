import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { substantiveReport, ticketPrompt } from "./gemini-worker";
import { FakeBroker } from "./testing/fake-broker";

const actor = "worker1-codex";
const timeout = 0.5;
const timeoutNote = `Antigravity (agy) timed out after ${timeout} seconds; the prompt was cancelled. Inspect the workspace before retrying.`;
const reportPrefix = `${timeoutNote} Last report from the session:\n\n`;
const lastReport = "Waiting on integration. Pushed the working branch.";

async function waitForAcp(log: string, method: string) {
  const deadline = performance.now() + 2000;
  while (!existsSync(log) || !readFileSync(log, "utf8").includes(`"method":"${method}"`)) {
    if (performance.now() >= deadline) throw new Error(`ACP did not receive ${method}`);
    await Bun.sleep(10);
  }
}

async function runTicket(body: string, action?: "stop" | "shutdown" | "follow-up") {
  const dir = mkdtempSync(join(tmpdir(), "gemini-soft-timeout-"));
  const broker = new FakeBroker();
  const fake = join(dir, "agy");
  const log = join(dir, "acp.jsonl");
  const token = join(dir, "token");
  writeFileSync(fake, `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "testing", "fake-acp.ts")}" "$@"\n`,
    { mode: 0o700 });
  writeFileSync(token, "test-token\n");
  const worker = Bun.spawn([process.execPath, join(import.meta.dir, "gemini-worker.ts"), "--actor", actor,
    "--profile", "agy", "--gemini", fake, "--broker", broker.url, "--token-file", token, "--cwd", dir,
    "--session-file", join(dir, "session"), "--state-dir", join(dir, "state"), "--timeout", String(timeout),
    "--rpc-timeout", "1", "--cancel-grace", "0.8", "--no-containment"], {
    env: { PATH: process.env.PATH, HOME: dir, TEST_FULL_RUN: process.env.TEST_FULL_RUN,
      TICKET_ACCOUNT_FILE: join(dir, "account"), FAKE_ACP_LOG: log, FAKE_ACP_SLOW_MS: "200" },
    stdout: "ignore", stderr: "inherit",
  });
  try {
    await broker.connected(2000);
    broker.assign(actor, "ticket", body);
    if (action === "follow-up") {
      await waitForAcp(log, "session/prompt");
      broker.message(actor, "quiethold", { ticket_id: "ticket" });
    } else if (action) {
      await waitForAcp(log, "session/cancel");
      if (action === "stop") broker.stopTicket("ticket");
      else worker.kill();
    }
    const finished = await broker.call("finish_task", call => call.body.id === "ticket", 3000);
    if (action === "shutdown") expect(await worker.exited).toBe(0);
    if (action !== "follow-up") {
      const methods = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line).method);
      expect(methods.filter(method => method === "session/prompt" || method === "session/cancel"))
        .toEqual(["session/prompt", "session/cancel"]);
      if (action) expect(methods).toContain("timeout-cleanup-chunk");
      if (body.includes("timeout-end-turn")) expect(methods).toContain("timeout-end-turn");
    }
    if (action === "stop") {
      const reply = await broker.call("reply", call => call.body.ticket_id === "ticket", 1000);
      expect(reply.body.body).toBe("Ticket ticket had already timed out when the stop arrived.");
    }
    return finished.body;
  } finally {
    if (worker.exitCode === null) worker.kill();
    await worker.exited;
    broker.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("hard timeout keeps a multi-chunk ACP report whole", async () => {
  expect(await runTicket("timeout-report")).toMatchObject({
    status: "failed", result: `${reportPrefix}${lastReport}`,
  });
});

test("hard timeout with no ACP message keeps the existing result", async () => {
  expect(await runTicket("quiethold")).toMatchObject({ status: "failed", result: timeoutNote });
});

test("hard timeout skips a split ACP stub after a substantive report", async () => {
  expect(await runTicket("timeout-report timeout-stub")).toMatchObject({
    status: "failed", result: `${reportPrefix}${lastReport}`,
  });
});

test("hard timeout with only an ACP stub falls back to the production partial answer", async () => {
  expect(await runTicket("quiethold timeout-stub")).toMatchObject({
    status: "failed", result: `${timeoutNote}\n\nPartial answer:\nWaiting for integration...`,
  });
});

test.each([
  ["Waiting caused duplicate charges. Fixed and verified.", false],
  ["I'm waiting on tests.", true],
  ["Working...", true],
  ["Working on the fix.", false],
  ["I'm waiting on tests. I fixed the bug.", false],
  ["Waiting on tests: the fix is in.", false],
  ["Waiting on tests; the fix is in.", false],
  ["Waiting " + "x".repeat(72), true],
  ["Waiting " + "x".repeat(73), false],
] as const)("classifies the ACP timeout message %s", (message, stub) => {
  expect(substantiveReport(message)).toBe(stub ? undefined : message);
});

test("end_turn during the cancel grace still fails the ticket as timed out", async () => {
  expect(await runTicket("quiethold timeout-end-turn")).toMatchObject({ status: "failed", result: timeoutNote });
});

test("hard timeout skips text discarded by an ACP stream reset", async () => {
  // The reset replaces the discarded text with a bare "Working", a holding stub: the earlier report stays.
  expect(await runTicket("timeout-report timeout-reset")).toMatchObject({
    status: "failed", result: `${reportPrefix}Waiting on integration. Pushed the working branch.`,
  });
});

test("hard timeout sanitizes and caps a long ACP report by code point", async () => {
  expect(await runTicket("quiethold timeout-long")).toMatchObject({
    status: "failed", result: `${reportPrefix}�${"🚀".repeat(12000 - reportPrefix.length - 1)}`,
  });
});

test("hard timeout keeps the report from an earlier prompt in the same ticket", async () => {
  expect(await runTicket("slow", "follow-up")).toMatchObject({
    status: "failed", result: `${reportPrefix}Done ticket with auto`,
  });
});

for (const action of ["stop", "shutdown"] as const) {
  test(`hard timeout keeps its report when ${action} arrives during cancellation`, async () => {
    expect(await runTicket("timeout-report timeout-stall", action)).toMatchObject({
      status: "failed", result: `${reportPrefix}${lastReport}`,
    });
  }, 6000);
}

test("ACP ticket prompt includes the coordinator and R7–R11 guidance", () => {
  const prompt = ticketPrompt("ticket", "body");
  expect(prompt).toContain("Messages from the authenticated human operator or the coordinator may follow as later prompts about this ticket.");
  expect(prompt).toContain("For S and M tickets, use a cheap subagent in the background during the final test run, "
    + "except for sandbox, containment, write queue, auth or migrations.");
  expect(prompt).toContain("Use a hard subagent for L tickets and those areas only.");
  expect(prompt).toContain(
    "\n\nTest budget: while iterating run only the affected tests by name; run the affected files once after the final edit; "
    + "no repeat-run proofs; a flake gets one re-run of that test and is reported. Run the full suite only when the ticket says so, "
    + "as `bun run test:full --shards 8` in the background. Follow the self-review rule above. "
    + "Respect the ticket's time box: push your wip branch at the first working state and before the final report; "
    + "at 70% of the box stop adding scope and report with a 'left for follow-up' list. Skip what the ticket says to skip.");
});
