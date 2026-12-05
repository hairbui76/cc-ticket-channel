import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexSession, isReportStub, softTimeoutDelayMs } from "./codex-app-server";
import { FakeBroker } from "./testing/fake-broker";

const warning = "MASTER: time is almost up (about 5 minutes left). If your ticket edits files, commit and push your wip branch; then send your final report now, with a 'left for follow-up' list.";
const report = "Pushed the working branch.";
const interrupted = (seconds: number, turn: string) =>
  `Codex timed out after ${seconds} seconds; turn ${turn} was interrupted. Inspect the workspace before retrying.`;

function fakeCommand(dir: string) {
  const log = join(dir, "rpc.jsonl");
  const command = join(dir, "codex");
  const fake = join(import.meta.dir, "testing", "fake-codex.ts");
  writeFileSync(command, `#!/bin/sh\nexport FAKE_CODEX_LOG="${log}"\nexec "${process.execPath}" "${fake}" "$@"\n`,
    { mode: 0o700 });
  return { log, command };
}

async function withSession(run: (fixture: {
  session: CodexSession; dir: string; logs: string[]; steers: () => unknown[];
  warningAt: () => number;
}) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "codex-soft-timeout-"));
  const { log, command } = fakeCommand(dir);
  const logs: string[] = [];
  let sentAt = 0;
  let session: CodexSession | undefined;
  try {
    session = await CodexSession.start({ command, cwd: dir, threadFile: join(dir, "thread"),
      containment: { enabled: false, by: "flag" }, log: message => {
        logs.push(message);
        if (message.includes("Sending soft timeout warning")) sentAt = performance.now();
      } });
    const steers = () => (existsSync(log) ? readFileSync(log, "utf8") : "").trim().split("\n")
      .filter(Boolean).map(line => JSON.parse(line)).filter(entry => entry.method === "turn/steer")
      .map(entry => entry.params.input[0].text);
    await run({ session, dir, logs, steers, warningAt: () => sentAt });
  } finally {
    await session?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("steers one warning at 70% of a short timeout", async () => {
  await withSession(async ({ session, dir, steers, warningAt }) => {
    await session.startTurn("ticket", "hold", dir);
    const started = performance.now();
    await session.finishTurn(0.6);
    expect(steers()).toEqual([warning]);
    expect(warningAt() - started).toBeGreaterThanOrEqual(405);
    expect(warningAt() - started).toBeLessThan(600);
  });
});

test("clears the warning when a turn ends even if a new turn is active later", async () => {
  await withSession(async ({ session, dir, steers }) => {
    await session.startTurn("quick-ticket", "quick", dir);
    expect((await session.finishTurn(0.2)).status).toBe("done");
    await session.startTurn("next-ticket", "hold", dir);
    await Bun.sleep(200);
    expect(steers()).toEqual([]);
  });
});

test("attaches the last substantive assistant message to a hard timeout", async () => {
  await withSession(async ({ session, dir }) => {
    const turn = (await session.startTurn("ticket", "hold timeout-report", dir))!;
    expect(await session.finishTurn(0.2)).toMatchObject({
      status: "failed", result: `${interrupted(0.2, turn)} Last report from the session:\n\n${report}`,
    });
  });
});

test("preserves the timeout result when there is no assistant text", async () => {
  await withSession(async ({ session, dir }) => {
    const turn = (await session.startTurn("ticket", "hold", dir))!;
    expect(await session.finishTurn(0.2)).toMatchObject({ status: "failed", result: interrupted(0.2, turn) });
  });
});

test("logs a rejected warning and still interrupts at the hard timeout", async () => {
  await withSession(async ({ session, dir, logs, steers }) => {
    const turn = (await session.startTurn("ticket", "hold rejectsteer", dir))!;
    expect(await session.finishTurn(0.2)).toMatchObject({ status: "failed", result: interrupted(0.2, turn) });
    expect(steers()).toEqual([warning]);
    const failure = logs.find(line => line.includes("soft timeout warning") && line.includes("steer refused"));
    expect(failure).toContain("steer refused");
    expect(failure).not.toContain("\n");
  });
});

test.each([
  { mode: "racecomplete", status: "done", result: "Done ticket" },
  { mode: "racecomplete-exit", status: "done", result: "Done ticket" },
  { mode: "raceblocked", status: "failed", result: "BLOCKED: missing input" },
])("keeps the normal $mode result when the final answer beats the interrupt", async ({ mode, status, result }) => {
  await withSession(async ({ session, dir }) => {
    await session.startTurn("ticket", `hold ${mode}`, dir);
    expect(await session.finishTurn(0.2)).toMatchObject({ status, completed: true, result });
  });
});

test("reports a timeout when completion raced the interrupt without a final answer", async () => {
  await withSession(async ({ session, dir }) => {
    await session.startTurn("ticket", "hold raceempty", dir);
    expect(await session.finishTurn(0.2)).toMatchObject({
      status: "failed", timedOut: true, result: expect.stringContaining("Codex timed out after 0.2 seconds"),
    });
  });
});

test("a short waiting stub with a period does not overwrite the timeout report", async () => {
  await withSession(async ({ session, dir }) => {
    await session.startTurn("ticket", "hold timeout-report-short-stub", dir);
    expect(await session.finishTurn(0.2)).toMatchObject({
      status: "failed", result: expect.stringContaining(`Last report from the session:\n\n${report}`),
    });
  });
});

test.each([
  ["Waiting caused duplicate charges. Fixed and verified.", false],
  ["I'm waiting on tests.", true],
  ["I'm waiting on tests. I fixed the bug.", false],
  ["Waiting on tests: the fix is in.", false],
  ["Waiting on tests; the fix is in.", false],
  ["Waiting " + "x".repeat(72), true],
  ["Waiting " + "x".repeat(73), false],
] as const)("classifies the Codex timeout message %s", (message, stub) => {
  expect(isReportStub(message)).toBe(stub);
});

test("a warning steer rejected after completion only logs the error", async () => {
  await withSession(async ({ session, dir, logs }) => {
    await session.startTurn("ticket", "hold race-steer-error", dir);
    expect(await session.finishTurn(0.2)).toMatchObject({ status: "done", result: "Done ticket" });
    expect(logs.some(line => line.includes("steer rejected after completion"))).toBe(true);
  });
});

test("keeps the timeout report if the App Server exits during interrupt", async () => {
  await withSession(async ({ session, dir }) => {
    await session.startTurn("ticket", "hold timeout-report die-on-interrupt", dir);
    await expect(session.finishTurn(0.2)).rejects.toMatchObject({
      ticketResult: expect.stringContaining(`Last report from the session:\n\n${report}`),
    });
    expect(session.alive).toBe(false);
  });
});

test("does not warn twice across attempts for the same ticket", async () => {
  await withSession(async ({ session, dir, steers }) => {
    const ticketTimeout = { warned: false };
    const stop = { signal: new AbortController().signal, onInterruptError: () => {}, ticketTimeout };
    await session.startTurn("ticket", "hold timeout-report", dir);
    await session.finishTurn(0.2, stop);
    await session.startTurn("ticket", "hold", dir);
    const fallback = await session.finishTurn(0.2, stop);
    expect(steers()).toEqual([warning]);
    expect(fallback.result).toContain(`Last report from the session:\n\n${report}`);
  });
});

test("reports the timeout if an operator stop arrives during interrupt cleanup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codex-timeout-worker-"));
  const broker = new FakeBroker();
  const { log, command } = fakeCommand(dir);
  const token = join(dir, "token");
  writeFileSync(token, "test-token-B\n");
  const worker = Bun.spawn([process.execPath, join(import.meta.dir, "codex-worker.ts"), "--actor", "B",
    "--broker", broker.url, "--token-file", token, "--cwd", dir, "--codex", command, "--timeout", "0.3",
    "--no-containment"], { env: { ...process.env, HOME: dir, CODEX_HOME: join(dir, "codex-home") },
    stdout: "ignore", stderr: "inherit" });
  try {
    await broker.connected();
    broker.assign("B", "ticket", "hold timeout-report slow-interrupt");
    const deadline = performance.now() + 2000;
    while (!existsSync(log) || !readFileSync(log, "utf8").includes('"method":"turn/interrupt"')) {
      if (performance.now() >= deadline) throw new Error("Codex did not interrupt the turn");
      await Bun.sleep(10);
    }
    broker.stopTicket("ticket");
    const finished = await broker.call("finish_task");
    expect(finished.body).toMatchObject({
      status: "failed", result: expect.stringContaining(`Last report from the session:\n\n${report}`),
    });
    const ack = await broker.call("reply", call => call.body.ticket_id === "ticket", 1000);
    expect(ack.body.body).toBe("Ticket ticket had already timed out when the stop arrived.");
  } finally {
    worker.kill();
    await worker.exited;
    broker.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schedules warnings five minutes before timeouts of at least ten minutes", () => {
  expect(softTimeoutDelayMs(599)).toBeCloseTo(419_300);
  expect(softTimeoutDelayMs(600)).toBe(300_000);
  expect(softTimeoutDelayMs(2700)).toBe(2_400_000);
});

test("a pending steer does not delay the hard timeout", async () => {
  await withSession(async ({ session, dir, steers }) => {
    const turn = (await session.startTurn("ticket", "hold hangsteer", dir))!;
    expect(await session.finishTurn(0.2)).toMatchObject({ status: "failed", result: interrupted(0.2, turn) });
    expect(steers()).toEqual([warning]);
  });
}, 2000);
