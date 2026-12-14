// Sandbox options and the params CodexSession sends for them, recorded by a fake App Server.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { CodexSession } from "./codex-app-server";
import {
  DEFAULT_SANDBOX, SANDBOX_USAGE, describeSandbox, parseSandbox, sandboxOptions, threadSandbox, turnSandbox, type SandboxConfig,
} from "./codex-sandbox";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "ticket-sandbox-"));
  dirs.push(dir);
  return dir;
}

type Logged = { method: string; params: Record<string, any> | null };

/** A fake App Server under a wrapper script, and a way to read what it was sent. */
function recorder() {
  const dir = tempDir();
  const command = join(dir, "fake-codex");
  writeFileSync(command, `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "testing", "fake-codex-recorder.ts")}" "$@"\n`);
  chmodSync(command, 0o700);
  const log = join(dir, "requests.log");
  const cwd = join(dir, "work");
  mkdirSync(cwd);
  const requests = (method: string): Logged[] => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [])
    .map(line => JSON.parse(line)).filter((entry: Logged) => entry.method === method);
  return { dir, command, log, cwd, threadFile: join(dir, "state", "B.thread"), requests };
}

async function runOneTurn(fake: ReturnType<typeof recorder>, sandbox?: SandboxConfig, reuseThread = false) {
  const lines: string[] = [];
  const previous = process.env.FAKE_CODEX_LOG;
  process.env.FAKE_CODEX_LOG = fake.log;
  try {
    const session = await CodexSession.start({ command: fake.command, cwd: fake.cwd, threadFile: fake.threadFile, reuseThread,
      log: line => lines.push(line), ...(sandbox ? { sandbox } : {}) });
    try {
      await session.startTurn("t1", "do it", fake.cwd);
      expect(await session.finishTurn(30)).toEqual({ status: "done", completed: true, result: "recorded", ran: { model: null, effort: null } });
    } finally {
      await session.close();
    }
  } finally {
    if (previous === undefined) delete process.env.FAKE_CODEX_LOG; else process.env.FAKE_CODEX_LOG = previous;
  }
  return lines;
}

describe("parseSandbox", () => {
  test("defaults to workspace with network off, today's behaviour", () => {
    expect(parseSandbox({}, {})).toEqual({ mode: "workspace", writableRoots: [], network: false });
    expect(parseSandbox({}, {})).toEqual(DEFAULT_SANDBOX);
    expect(parseSandbox({}, { TICKET_CODEX_SANDBOX: "" })).toEqual(DEFAULT_SANDBOX);
  });

  test("TICKET_CODEX_SANDBOX sets the mode and --sandbox wins over it", () => {
    expect(parseSandbox({}, { TICKET_CODEX_SANDBOX: "full" })).toEqual({ mode: "full" });
    expect(parseSandbox({}, { TICKET_CODEX_SANDBOX: " workspace " })).toEqual(DEFAULT_SANDBOX);
    expect(parseSandbox({ sandbox: "workspace" }, { TICKET_CODEX_SANDBOX: "full" })).toEqual(DEFAULT_SANDBOX);
    expect(parseSandbox({ sandbox: "full" }, { TICKET_CODEX_SANDBOX: "workspace" })).toEqual({ mode: "full" });
    // A valid flag wins even over an invalid environment value.
    expect(parseSandbox({ sandbox: "full" }, { TICKET_CODEX_SANDBOX: "everything" })).toEqual({ mode: "full" });
  });

  test("rejects invalid values without repeating an environment value", () => {
    expect(() => parseSandbox({ sandbox: "danger" }, {})).toThrow("Expected --sandbox full or workspace");
    expect(() => parseSandbox({ sandbox: "FULL" }, {})).toThrow("Expected --sandbox full or workspace");
    let message = "";
    try { parseSandbox({}, { TICKET_CODEX_SANDBOX: "s3cret-looking-value" }); } catch (error) { message = (error as Error).message; }
    expect(message).toBe("TICKET_CODEX_SANDBOX must be full or workspace");
    expect(() => parseSandbox({ network: "maybe" }, {})).toThrow("Expected --network on or off");
  });

  test("--writable-root and --network are rejected with full, from the flag or the environment", () => {
    const root = tempDir();
    const message = "--writable-root and --network apply only to --sandbox workspace";
    expect(() => parseSandbox({ sandbox: "full", "writable-root": [root] }, {})).toThrow(message);
    expect(() => parseSandbox({ sandbox: "full", network: "on" }, {})).toThrow(message);
    expect(() => parseSandbox({ sandbox: "full", network: "off" }, {})).toThrow(message);
    expect(() => parseSandbox({ network: "on" }, { TICKET_CODEX_SANDBOX: "full" })).toThrow(message);
  });

  test("workspace takes extra writable roots (absolute, existing, de-duplicated) and network on or off", () => {
    const a = tempDir();
    const b = tempDir();
    expect(parseSandbox({ "writable-root": [a, b, a], network: "on" }, {})).toEqual({ mode: "workspace", writableRoots: [a, b], network: true });
    expect(parseSandbox({ sandbox: "workspace", network: "off" }, {})).toEqual(DEFAULT_SANDBOX);
    const cwd = process.cwd();
    try {
      process.chdir(a);
      mkdirSync(join(a, "sub"));
      expect(parseSandbox({ "writable-root": ["sub"] }, {})).toEqual({ mode: "workspace", writableRoots: [join(a, "sub")], network: false });
    } finally {
      process.chdir(cwd);
    }
    expect(() => parseSandbox({ "writable-root": [join(a, "missing")] }, {})).toThrow(`--writable-root ${join(a, "missing")} is not a directory`);
  });

  test("the option specs plug into parseArgs", () => {
    const root = tempDir();
    const { values } = parseArgs({ args: ["--sandbox", "workspace", "--writable-root", root, "--writable-root", "/tmp", "--network", "on"],
      options: { actor: { type: "string" }, ...sandboxOptions } });
    expect(parseSandbox(values, {})).toEqual({ mode: "workspace", writableRoots: [root, "/tmp"], network: true });
    expect(SANDBOX_USAGE).toBe("[--sandbox full|workspace] [--writable-root PATH]... [--network on|off]");
  });
});

describe("App Server params", () => {
  test("full: danger-full-access with approval never; workspace: today's params plus roots and network", () => {
    expect(threadSandbox({ mode: "full" })).toEqual({ sandbox: "danger-full-access", approvalPolicy: "never" });
    expect(turnSandbox({ mode: "full" }, "/w")).toEqual({ approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } });
    expect(threadSandbox(DEFAULT_SANDBOX)).toEqual({ sandbox: "workspace-write", approvalPolicy: "never" });
    expect(turnSandbox({ mode: "workspace", writableRoots: ["/r1", "/w"], network: true }, "/w")).toEqual({ approvalPolicy: "never",
      sandboxPolicy: { type: "workspaceWrite", networkAccess: true, writableRoots: ["/w", "/r1"], excludeSlashTmp: true, excludeTmpdirEnvVar: true } });
  });

  test("the start log line names the mode, never an environment value", () => {
    const env = { TICKET_CODEX_SANDBOX: "full", TICKET_TOKEN_FILE: "/secret/B.token", OPENAI_API_KEY: "sk-test-not-logged" };
    const line = describeSandbox(parseSandbox({}, env));
    expect(line).toBe("Codex sandbox: full (danger-full-access, network on)");
    for (const value of Object.values(env).filter(value => value !== "full")) expect(line).not.toContain(value);
    expect(describeSandbox(DEFAULT_SANDBOX)).toBe("Codex sandbox: workspace (workspace-write, network off, writes the working directory)");
    expect(describeSandbox({ mode: "workspace", writableRoots: ["/srv/repo/.git"], network: true }))
      .toBe("Codex sandbox: workspace (workspace-write, network on, writes the working directory, extra writable roots: /srv/repo/.git)");
  });
});

describe("CodexSession", () => {
  test("without a sandbox option it sends exactly today's params", async () => {
    const fake = recorder();
    const lines = await runOneTurn(fake);
    const [start] = fake.requests("thread/start");
    // Goal 15: a ticket thread is not ephemeral, so a continue_of follow-up can resume it (thread/resume).
    expect(start.params).toEqual({ cwd: fake.cwd, approvalPolicy: "never", sandbox: "workspace-write", developerInstructions: expect.any(String),
      config: { features: { multi_agent_v2: true }, agents: {}, model_auto_compact_token_limit: 150000 }, ephemeral: false });
    const [turn] = fake.requests("turn/start");
    expect(turn.params).toEqual({ threadId: expect.any(String), cwd: fake.cwd, approvalPolicy: "never",
      sandboxPolicy: { type: "workspaceWrite", networkAccess: false, writableRoots: [fake.cwd], excludeSlashTmp: true, excludeTmpdirEnvVar: true },
      input: [{ type: "text", text: "Ticket t1\n\ndo it", text_elements: [] }] });
    expect(lines.filter(line => line.startsWith("Codex sandbox:"))).toEqual(["Codex sandbox: workspace (workspace-write, network off, writes the working directory)"]);
  }, 30000);

  test("full access on thread/start and every turn/start, logged once", async () => {
    const fake = recorder();
    const lines = await runOneTurn(fake, parseSandbox({ sandbox: "full" }, {}));
    expect(fake.requests("thread/start").map(entry => [entry.params!.sandbox, entry.params!.approvalPolicy])).toEqual([["danger-full-access", "never"]]);
    const turns = fake.requests("turn/start");
    expect(turns.map(entry => [entry.params!.sandboxPolicy, entry.params!.approvalPolicy])).toEqual([[{ type: "dangerFullAccess" }, "never"]]);
    expect(lines.filter(line => line.startsWith("Codex sandbox:"))).toEqual(["Codex sandbox: full (danger-full-access, network on)"]);
    expect(lines.indexOf("Codex sandbox: full (danger-full-access, network on)")).toBeLessThan(lines.findIndex(line => line.startsWith("Started Codex thread")));
  }, 30000);

  test("workspace with extra writable roots and network on", async () => {
    const fake = recorder();
    const gitDir = join(fake.dir, "shared.git");
    mkdirSync(gitDir);
    await runOneTurn(fake, parseSandbox({ "writable-root": [gitDir], network: "on" }, {}));
    expect(fake.requests("thread/start")[0].params!.sandbox).toBe("workspace-write");
    expect(fake.requests("turn/start")[0].params!.sandboxPolicy).toEqual({ type: "workspaceWrite", networkAccess: true,
      writableRoots: [fake.cwd, gitDir], excludeSlashTmp: true, excludeTmpdirEnvVar: true });
  }, 30000);

  test("a resumed thread gets the new policy on thread/resume and turn/start", async () => {
    const fake = recorder();
    await runOneTurn(fake, undefined, true);
    expect(existsSync(fake.threadFile)).toBe(true);
    const saved = readFileSync(fake.threadFile, "utf8").trim();
    const lines = await runOneTurn(fake, { mode: "full" }, true);
    const [resume] = fake.requests("thread/resume");
    expect(resume.params).toEqual({ threadId: saved, cwd: fake.cwd, sandbox: "danger-full-access", approvalPolicy: "never",
      developerInstructions: expect.any(String), excludeTurns: false,
      config: { features: { multi_agent_v2: true }, agents: {}, model_auto_compact_token_limit: 150000 } });
    expect(fake.requests("turn/start").map(entry => entry.params!.sandboxPolicy.type)).toEqual(["workspaceWrite", "dangerFullAccess"]);
    expect(lines).toContain(`Resumed Codex thread ${saved}`);
    // And back: a later start in workspace mode resumes with workspace-write again.
    await runOneTurn(fake, DEFAULT_SANDBOX, true);
    expect(fake.requests("thread/resume").map(entry => entry.params!.sandbox)).toEqual(["danger-full-access", "workspace-write"]);
  }, 30000);
});
