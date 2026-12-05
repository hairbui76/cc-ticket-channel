import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexSession } from "./codex-app-server";

const warning = "MASTER: time is almost up (about 5 minutes left). Commit, push your wip branch, and send your final report now, with a 'left for follow-up' list.";
const report = "Pushed the working branch.\nFollow-up: integration docs.";
const interrupted = (seconds: number, turn: string) =>
  `Codex timed out after ${seconds} seconds; turn ${turn} was interrupted. Inspect the workspace before retrying.`;

async function withSession(run: (fixture: {
  session: CodexSession; dir: string; logs: string[]; steers: () => unknown[];
  warningAt: () => number;
}) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "codex-soft-timeout-"));
  const log = join(dir, "rpc.jsonl");
  const command = join(dir, "codex");
  const fake = join(import.meta.dir, "testing", "fake-codex.ts");
  writeFileSync(command, `#!/bin/sh\nexport FAKE_CODEX_LOG="${log}"\nexec "${process.execPath}" "${fake}" "$@"\n`,
    { mode: 0o700 });
  const logs: string[] = [];
  let sentAt = 0;
  let session: CodexSession | undefined;
  try {
    session = await CodexSession.start({ command, cwd: dir, threadFile: join(dir, "thread"),
      containment: "off", log: message => {
        logs.push(message);
        if (message.includes("Sent soft timeout warning")) sentAt = performance.now();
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
    expect(logs.some(line => line.includes("soft timeout warning") && line.includes("steer refused"))).toBe(true);
  });
});

test("fails a hard timeout even when completion beats the interrupt", async () => {
  await withSession(async ({ session, dir }) => {
    await session.startTurn("ticket", "hold racecomplete", dir);
    expect(await session.finishTurn(0.2)).toMatchObject({
      status: "failed", result: expect.stringContaining("Last report from the session:\n\nDone ticket"),
    });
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
