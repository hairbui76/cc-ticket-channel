import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ticketPrompt } from "./gemini-worker";
import { FakeBroker } from "./testing/fake-broker";

const actor = "worker1-codex";
const timeout = 0.5;
const timeoutNote = `Antigravity (agy) timed out after ${timeout} seconds; the prompt was cancelled. Inspect the workspace before retrying.`;
const lastReport = "Waiting on integration. Pushed the working branch.";

async function runTicket(body: string) {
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
    "--rpc-timeout", "1", "--cancel-grace", "0.3", "--no-containment"], {
    env: { PATH: process.env.PATH, HOME: dir, TICKET_ACCOUNT_FILE: join(dir, "account"), FAKE_ACP_LOG: log },
    stdout: "ignore", stderr: "inherit",
  });
  try {
    await broker.connected(2000);
    broker.assign(actor, "ticket", body);
    return (await broker.call("finish_task", call => call.body.id === "ticket", 3000)).body;
  } finally {
    worker.kill();
    await worker.exited;
    broker.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("hard timeout returns the last substantive ACP message chunk", async () => {
  expect(await runTicket("timeout-report")).toMatchObject({
    status: "failed", result: `${timeoutNote} Last report from the session:\n\n${lastReport}`,
  });
});

test("hard timeout with no ACP message keeps the existing result", async () => {
  expect(await runTicket("quiethold")).toMatchObject({ status: "failed", result: timeoutNote });
});

test("hard timeout skips ACP progress stubs", async () => {
  expect(await runTicket("timeout-report timeout-stub")).toMatchObject({
    status: "failed", result: `${timeoutNote} Last report from the session:\n\n${lastReport}`,
  });
});

test("ACP ticket prompt includes the Codex R7–R11 guidance paragraph", () => {
  expect(ticketPrompt("ticket", "body")).toContain(
    "\n\nTest budget: while iterating run only the affected tests by name; run the affected files once after the final edit; "
    + "no repeat-run proofs; a flake gets one re-run of that test and is reported. Run the full suite only when the ticket says so, "
    + "as `bun run test:full --shards 8` in the background. Self-review with a cheap subagent in the background during your final test run "
    + "unless the ticket says otherwise. Respect the ticket's time box: push your wip branch at the first working state and before the final report; "
    + "at 70% of the box stop adding scope and report with a 'left for follow-up' list. Skip what the ticket says to skip.");
});
