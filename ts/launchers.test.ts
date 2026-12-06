import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "ticket-launchers-"));
const bin = join(fixture, "bin");
const fixtureHome = join(fixture, "fake home");
const runtime = join(fixtureHome, "ctc-runtime");
const overrideRuntime = join(fixture, "other runtime");
const project = join(fixture, "project directory");
const argumentProject = join(fixture, "argument project");
const tokenFile = join(fixture, "test token file");
const unreadableToken = join(fixture, "unreadable token file");
const tokenMarker = "fixture-content-that-must-stay-in-the-file";
const envKeys = [
  "TICKET_ACTOR", "TICKET_BROKER", "TICKET_TOKEN_FILE", "TICKET_CWD", "TICKET_COORDINATOR", "TICKET_RUNTIME",
  "TICKET_TIMEOUT", "TICKET_CODEX_SANDBOX", "TICKET_CLAUDE_SANDBOX", "TICKET_AGENT_PROFILE", "TICKET_AGENT_CMD", "TICKET_AGENT_USAGE_SECONDS",
] as const;

beforeAll(() => {
  for (const dir of [bin, runtime, overrideRuntime, project, argumentProject]) mkdirSync(dir, { recursive: true });
  writeFileSync(tokenFile, tokenMarker + "\n", { mode: 0o600 });
  writeFileSync(unreadableToken, tokenMarker + "\n", { mode: 0o000 });
  const lines = envKeys.map(name => "printf 'env:" + name + "=%s\\n' \"${" + name + "-}\"");
  writeFileSync(join(bin, "bun"), [
    "#!/bin/sh",
    "printf 'pid=%s\\npwd=%s\\n' \"$$\" \"$PWD\"",
    "for arg do printf 'arg=%s\\n' \"$arg\"; done",
    ...lines,
    "",
  ].join("\n"), { mode: 0o700 });
});
afterAll(() => rmSync(fixture, { recursive: true, force: true }));

const command = {
  "ticket-codex": "codex-worker",
  "ticket-gemini": "gemini-worker",
  "ticket-claude-worker": "claude-worker",
} as const;
/** The Claude worker also needs the existing login's token from the environment file. */
const claudeToken = "fixture-claude-oauth-value";
type Launcher = keyof typeof command;

function baseEnv(launcher?: Launcher): Record<string, string> {
  return {
    PATH: bin, HOME: fixtureHome,
    TICKET_ACTOR: "fixture-actor",
    TICKET_BROKER: "http://broker.invalid:19421",
    TICKET_TOKEN_FILE: tokenFile,
    TICKET_CWD: project,
    ...(launcher === "ticket-claude-worker" ? { CLAUDE_CODE_OAUTH_TOKEN: claudeToken } : {}),
  };
}

async function run(launcher: Launcher, env = baseEnv(launcher), args: string[] = []) {
  const child = Bun.spawn([join(import.meta.dir, "..", "deploy", "bin", launcher), ...args],
    { env, cwd: fixture, stdout: "pipe", stderr: "pipe" });
  const [out, error, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  expect(out + error).not.toContain(tokenMarker);
  expect(out + error).not.toContain(claudeToken);
  const values = Object.fromEntries(out.split("\n").filter(line => !line.startsWith("arg=") && line.includes("=")).map(line => {
    const delimiter = line.indexOf("=");
    return [line.slice(0, delimiter), line.slice(delimiter + 1)];
  }));
  return { code, out, error, pid: child.pid, values, args: out.split("\n").filter(line => line.startsWith("arg=")).map(line => line.slice(4)) };
}

for (const launcher of Object.keys(command) as Launcher[]) {
  describe(launcher, () => {
    test("execs Bun with defaults and the project from the environment", async () => {
      const result = await run(launcher);
      expect(result.code).toBe(0);
      expect(result.error).toBe("");
      expect(result.args).toEqual(["run", command[launcher], "--cwd", project]);
      expect(result.values).toMatchObject({
        pid: String(result.pid), pwd: runtime, "env:TICKET_ACTOR": "fixture-actor",
        "env:TICKET_BROKER": "http://broker.invalid:19421", "env:TICKET_TOKEN_FILE": tokenFile,
        "env:TICKET_COORDINATOR": "master", "env:TICKET_RUNTIME": runtime,
        "env:TICKET_AGENT_PROFILE": launcher === "ticket-gemini" ? "agy" : "",
      });
    });

    test("uses argument 1, preserves overrides and passes the timeout flag", async () => {
      const options: Record<string, string> = launcher === "ticket-claude-worker" ? { TICKET_CLAUDE_SANDBOX: "off" }
        : launcher === "ticket-codex" ? { TICKET_CODEX_SANDBOX: "workspace" }
        : { TICKET_AGENT_PROFILE: "gemini", TICKET_AGENT_CMD: 'fixture-agent --label "a b"', TICKET_AGENT_USAGE_SECONDS: "73" };
      const result = await run(launcher, {
        ...baseEnv(launcher), TICKET_COORDINATOR: "custom-lead", TICKET_RUNTIME: overrideRuntime, TICKET_TIMEOUT: "47",
        ...options,
      }, [argumentProject]);
      expect(result.code).toBe(0);
      expect(result.error).toBe("");
      expect(result.args).toEqual(["run", command[launcher], "--cwd", argumentProject, "--timeout", "47"]);
      expect(result.values).toMatchObject({
        pid: String(result.pid), pwd: overrideRuntime,
        "env:TICKET_COORDINATOR": "custom-lead", "env:TICKET_RUNTIME": overrideRuntime,
        ...Object.fromEntries(Object.entries(options).map(([key, value]) => ["env:" + key, value])),
      });
    });

    test("resolves relative paths before entering the runtime", async () => {
      const result = await run(launcher, { ...baseEnv(launcher), TICKET_TOKEN_FILE: "test token file", TICKET_RUNTIME: "other runtime",
        TICKET_CWD: "project directory" });
      expect(result.code).toBe(0);
      expect(result.args).toEqual(["run", command[launcher], "--cwd", project]);
      expect(result.values).toMatchObject({ pwd: overrideRuntime, "env:TICKET_TOKEN_FILE": tokenFile });
    });

    for (const key of ["TICKET_ACTOR", "TICKET_BROKER", "TICKET_TOKEN_FILE", "TICKET_CWD"]) {
      test(`exits 2 without ${key}`, async () => {
        const env = baseEnv(launcher);
        delete env[key];
        const result = await run(launcher, env);
        expect(result.code).toBe(2);
        expect(result.out).toBe("");
        expect(result.error).toContain(key);
      });
    }

    test("exits 2 when the token path cannot be read as a file", async () => {
      const paths = [join(fixture, "missing token"), project];
      if (process.getuid?.() !== 0) paths.push(unreadableToken);
      for (const path of paths) {
        const result = await run(launcher, { ...baseEnv(launcher), TICKET_TOKEN_FILE: path });
        expect(result.code).toBe(2);
        expect(result.out).toBe("");
        expect(result.error).toContain("TICKET_TOKEN_FILE must name a readable file");
      }
    });

    if (launcher === "ticket-claude-worker") {
      test("exits 2 without CLAUDE_CODE_OAUTH_TOKEN; ANTHROPIC_API_KEY instead is accepted", async () => {
        const env = baseEnv(launcher);
        delete env.CLAUDE_CODE_OAUTH_TOKEN;
        const missing = await run(launcher, env);
        expect(missing.code).toBe(2);
        expect(missing.out).toBe("");
        expect(missing.error).toContain("CLAUDE_CODE_OAUTH_TOKEN is required");
        const apiKey = await run(launcher, { ...env, ANTHROPIC_API_KEY: claudeToken });
        expect(apiKey.code).toBe(0);
      });

      test("exits 2 when TICKET_CLAUDE_SANDBOX is neither on nor off", async () => {
        const result = await run(launcher, { ...baseEnv(launcher), TICKET_CLAUDE_SANDBOX: "fixture-bad" });
        expect(result.code).toBe(2);
        expect(result.out).toBe("");
        expect(result.error).toContain("TICKET_CLAUDE_SANDBOX must be on or off");
        expect(result.error).not.toContain("fixture-bad");
        expect((await run(launcher, { ...baseEnv(launcher), TICKET_CLAUDE_SANDBOX: "on" })).values["env:TICKET_CLAUDE_SANDBOX"]).toBe("on");
      });
    }

    test("exits 2 when the project directory does not exist", async () => {
      const result = await run(launcher, baseEnv(launcher), [join(fixture, "missing project")]);
      expect(result.code).toBe(2);
      expect(result.out).toBe("");
      expect(result.error).toContain("project directory does not exist");
    });
  });
}

// ---------- the Claude staging check (deploy/staging/staging-check.sh claude --fake) ----------

const stagingRoot = join(import.meta.dir, "..");
const bwrapWorks = Bun.spawnSync(["/usr/bin/bwrap", "--bind", "/", "/", "--unshare-pid", "--proc", "/proc", "--", "true"]).exitCode === 0;
const stagingReady = Boolean(process.env.TEST_DATABASE_URL) && bwrapWorks && process.platform === "linux";

describe.skipIf(!stagingReady)("the Claude staging check", () => {
  /**
   * One fake run under a throwaway HOME (its temp dir must not lie in /tmp, which is empty inside the
   * sandbox), with no production URL file to compare and a PATH without /tmp entries. The HOME is a short
   * directory right under the checkout (never the caller's HOME, which may be read-only, as in the CI
   * mask), and the staging temp dir goes straight into it (STAGING_TMP_PARENT): the worker's ask_master
   * canary socket (<HOME>/staging-check.XXXXXX/state/ask/canary-XXXXXXXX/s) must stay within 107 bytes,
   * also in a CI worktree such as /home/ticketci/ci/runs/<sha8>.
   */
  function stagingRun(script: string) {
    const home = mkdtempSync(join(stagingRoot, ".tsb-"));
    // The longest ask_master socket of the run (a session's: 16 hex digits) must fit sun_path's 107 bytes; a deeper
    // checkout fails this test here, with the path, instead of somewhere in the staging run.
    const socket = join(home, "staging-check.XXXXXX", "state", "ask", "x".repeat(16), "s");
    if (Buffer.byteLength(socket) > 107) { rmSync(home, { recursive: true, force: true }); throw new Error(`the checkout is too deep for the staging fixture: the socket path ${socket} exceeds 107 bytes`); }
    try {
      const path = (process.env.PATH ?? "").split(":").filter(dir => dir && !dir.startsWith("/tmp/")).join(":");
      const run = Bun.spawnSync(["bash", script, "claude", "--fake"], {
        cwd: stagingRoot,
        env: { PATH: path, HOME: home, STAGING_TMP_PARENT: home, TEST_DATABASE_URL: process.env.TEST_DATABASE_URL, STAGING_PROD_URL_FILES: "",
          STAGING_ONLINE_SECONDS: "60", STAGING_TICKET_SECONDS: "60" },
      });
      return { code: run.exitCode, out: run.stdout.toString() + run.stderr.toString() };
    } finally { rmSync(home, { recursive: true, force: true }); }
  }

  test("the staged session cannot see the staging database URL and tokens: a canary there stays hidden", () => {
    const { code, out } = stagingRun(join(stagingRoot, "deploy", "staging", "staging-check.sh"));
    expect(out).toContain("PASS: the staged session could not see the staging secrets (canary, database URL, tokens; 1 session start(s))");
    expect(out).toContain("RESULT: PASS (claude, fake)");
    expect(code).toBe(0);
    expect(out).not.toContain(process.env.TEST_DATABASE_URL!);
  }, 120_000);

  test("control: with the secrets outside the hidden state dir, as before, the check sees them and fails", () => {
    const original = join(stagingRoot, "deploy", "staging", "staging-check.sh");
    const control = join(stagingRoot, "deploy", "staging", ".staging-check-control.sh");
    const text = readFileSync(original, "utf8");
    expect(text).toContain('SECRETS="$T/state/secrets"');
    writeFileSync(control, text.replace('SECRETS="$T/state/secrets"', 'SECRETS="$T/secrets"'), { mode: 0o700 });
    try {
      const { code, out } = stagingRun(control);
      expect(out).toContain("FAIL: a staged session could see the staging secrets");
      expect(code).toBe(1);
    } finally { rmSync(control, { force: true }); }
  }, 120_000);
});
