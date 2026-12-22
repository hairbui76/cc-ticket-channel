// Split from claude-worker.test.ts so test:full shards balance; the setup below is a copy of its.
// Claude worker against a fake broker and a fake `claude -p` (ts/testing/fake-claude.ts): a fresh
// session per ticket, chat to the right session, stop, timeout, no orphans, the clean stop with
// its release call, token events, blocked on a rate limit, and the model flags. Sessions run in the
// real bubblewrap sandbox (ts/claude-sandbox.ts) unless a test turns it off: the worker's preflight,
// the bwrap argv, the allow-listed environment, canaries, and the off switch with its warnings.
import { afterEach, describe, expect, test } from "bun:test";
import { FILES_POLICY, SELF_REVIEW_POLICY } from "./worker-policy";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeBroker } from "./testing/fake-broker";
import { statSync } from "node:fs";
import { ClaudeUsage, GENERATED_SETTINGS, type Totals, addTotals, agentsJson, claudeModels, classifyClaudeError, headlessArgs, validateClaudeExtraArgs,
  prepareClaudeHome, rateLimitWindows, remainderEvents, subagentReport, tokenEventOf } from "./claude-headless";
import { CANARY_PREFIX, DEFAULT_SETPRIV, EXIT_SANDBOX_UNAVAILABLE, PROC_TREE_MARKER, sandboxArgs, sessionEnvAllow } from "./claude-sandbox";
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


describe("claude worker sandbox (Goal 11 b)", () => {
  const SH_NAMES = new Set(["PWD", "OLDPWD", "SHLVL", "_"]);
  const pathsOf = (dir: string) => ({ home: dir, claudeHome: join(dir, "state", "claude-worker-home"), stateDir: join(dir, "state"),
    tokenFile: join(dir, "B.token"), cwd: realpathSync(dir) });
  const statFields = (pid: number) => {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return { comm: stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")")), parent: Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]) };
  };
  /** Canary entries (names with CANARY_PREFIX) left in the given directories. */
  const canariesIn = (...dirs: string[]) => dirs.flatMap(dir => { try { return readdirSync(dir).filter(name => name.startsWith(CANARY_PREFIX)).map(name => join(dir, name)); } catch { return []; } });
  /** Record the worker's nonce from the canary created in its private working directory. */
  const trackCanaries = (dir: string) => {
    const noncePattern = new RegExp(`^(${CANARY_PREFIX}[0-9a-f]{16}-o\\d+\\.\\d+)-c$`);
    const nonce = Promise.withResolvers<string>();
    const watcher = watch(dir, (_event, name) => {
      const prefix = name && noncePattern.exec(name)?.[1];
      if (prefix) nonce.resolve(prefix);
    });
    cleanup.push(() => watcher.close());

    return async () => {
      const prefix = await Promise.race([nonce.promise, Bun.sleep(1000).then(() => undefined)]);
      expect(prefix).toBeDefined();
      const dirs = ["/tmp", "/var/tmp", "/dev/shm", `/run/user/${process.getuid!()}`];
      for (const shared of dirs) {
        expect(lstatSync(join(shared, prefix + "-d"), { throwIfNoEntry: false })).toBeUndefined();
      }
    };
  };
  const nothingReached = (broker: FakeBroker) => expect([broker.upgrades, broker.meCalls, broker.calls, broker.usage, broker.modelConfigs,
    broker.tokens, broker.releases].map(list => list.length)).toEqual([0, 0, 0, 0, 0, 0, 0]);

  test("sessionCommand: setpriv --pdeathsig KILL -- bwrap <sandboxArgs> -- claude <args> with the allow-listed environment; off: claude with sessionEnv", () => {
    const { dir } = setup();
    prepareClaudeHome(join(dir, "state", "claude-worker-home"), dir);
    const paths = pathsOf(dir);
    const env = { PATH: "/usr/bin", HOME: dir, TICKET_ACTOR: "B", SSH_AUTH_SOCK: "/x", CLAUDE_CODE_OAUTH_TOKEN: "t", OTHER_TOKEN: "o" };
    const on = sessionCommand({ claude: "/opt/claude", claudeHome: paths.claudeHome, sandbox: { enabled: true }, sandboxPaths: paths }, ["-p", "x"], env);
    const wrapper = sandboxArgs(paths);
    // Goal 24 #41: setpriv sets the parent-death signal, then execs bwrap.
    expect(on.command).toBe(DEFAULT_SETPRIV);
    expect(wrapper.slice(0, 4)).toEqual([DEFAULT_SETPRIV, "--pdeathsig", "KILL", "--"]);
    expect(on.args).toEqual([...wrapper.slice(1), "/opt/claude", "-p", "x"]);
    // Goal 12: a ticket's --model and --effort pass through bwrap unchanged, after the claude path.
    const tiered = headlessArgs({ sessionId: "s-12", model: "claude-opus-5-5", effort: "xhigh" });
    const withRun = sessionCommand({ claude: "/opt/claude", claudeHome: paths.claudeHome, sandbox: { enabled: true }, sandboxPaths: paths }, tiered, env);
    expect(withRun.args.slice(withRun.args.indexOf("/opt/claude") + 1)).toEqual(tiered);
    expect(withRun.args.slice(0, withRun.args.indexOf("/opt/claude"))).toEqual(wrapper.slice(1));
    expect(wrapper.at(-1)).toBe("--");
    expect(on.env).toEqual(sessionEnvAllow(env, paths.claudeHome));
    expect(Object.keys(on.env)).not.toContain("TICKET_ACTOR");
    expect(Object.keys(on.env)).not.toContain("SSH_AUTH_SOCK");
    expect(Object.keys(on.env)).not.toContain("OTHER_TOKEN");
    const off = sessionCommand({ claude: "/opt/claude", claudeHome: paths.claudeHome, sandbox: { enabled: false, by: "flag" }, sandboxPaths: paths }, ["-p"], env);
    expect(off).toEqual({ command: "/opt/claude", args: ["-p"], env: sessionEnv(env, paths.claudeHome) });
    expect([sandboxReport({ enabled: true }), sandboxReport({ enabled: false, by: "flag" }), sandboxReport({ enabled: false, by: "env" })])
      .toEqual([{ sandbox: "on" }, { sandbox: "off", sandbox_by: "flag" }, { sandbox: "off", sandbox_by: "env" }]);
  });

  test("on: the session runs as setpriv --pdeathsig KILL -- bwrap <sandboxArgs> -- claude ..., sees the allow-listed environment, and the canaries show the masks", async () => {
    const { dir, broker, claude, logged, workerEnv, probeList, start, finished, sessionAlive, until, sessionOf } = setup();
    mkdirSync(join(dir, ".claude"));
    const freshOrphan = join("/tmp", `${CANARY_PREFIX}${randomUUID().replaceAll("-", "").slice(0, 16)}-d`);
    writeFileSync(freshOrphan, "test canary\n", { flag: "wx", mode: 0o600 });
    cleanup.push(() => rmSync(freshOrphan, { force: true }));
    const expectCanariesRemoved = trackCanaries(dir);
    const { worker, stderr } = start();
    await broker.connected();
    await broker.until(() => broker.modelConfigs.length > 0);
    expect(broker.modelConfigs[0].body.sandbox).toBe("on");
    expect(broker.modelConfigs[0].body).not.toHaveProperty("sandbox_by");
    // Canaries of this test (created after the worker's preflight, which sweeps stale ones).
    const paths = pathsOf(dir);
    const canary = (where: string, suffix: string) => {
      const path = join(where, `${CANARY_PREFIX}worker-test-${suffix}`);
      writeFileSync(path, "canary\n");
      return path;
    };
    const hiddenDir = canary(join(dir, ".claude"), "h");
    const stateDir = canary(paths.stateDir, "s");
    const project = canary(dir, "c");
    const config = canary(paths.claudeHome, "k");
    writeFileSync(probeList, [hiddenDir, stateDir, project, config, paths.tokenFile].join("\n") + "\n");
    // The argv the worker builds for the next session. Computed now: the session's own bwrap then
    // leaves its placeholders on the host, and from then on they are read-only paths of the layout.
    const sessionArgs = sandboxArgs(paths);
    try {
      broker.assign("B", "sb1", "slow");
      await until(() => logged("start").length === 1, "the session");
      const entry = logged("start")[0];
      expect(entry.pidns).toBeDefined();
      expect(entry.pidns).not.toBe(ownPidns);
      // The process tree: worker -> bwrap (outer) -> bwrap (the pid namespace's init, pid 1) -> claude (pid 2).
      const members = pidnsMembers(entry.pidns!);
      const init = members.find(pid => procStatus(pid, "NSpid").at(-1) === "1")!;
      expect(statFields(init).comm).toBe("bwrap");
      const outer = statFields(init).parent;
      expect(statFields(outer)).toEqual({ comm: "bwrap", parent: worker.pid });
      const argv = readFileSync(`/proc/${outer}/cmdline`, "utf8").split("\0").slice(0, -1);
      // Goal 12: the session's own ask directory is bound read-only at /run/user/<uid>/ticket-ask, last before --chdir.
      const askDir = join(realpathSync(paths.stateDir), "ask", askSessionName(sessionOf(entry)));
      const chdir = sessionArgs.indexOf("--chdir");
      // setpriv exec'd bwrap in place: the outer's argv is bwrap's, after setpriv's "--".
      expect(argv).toEqual([...sessionArgs.slice(sessionArgs.indexOf("--") + 1, chdir), "--ro-bind", askDir, `/run/user/${process.getuid!()}/ticket-ask`,
        ...sessionArgs.slice(chdir), claude, ...entry.args!]);
      expect(argv).toContain("--die-with-parent");
      expect(argv).toEqual(expect.arrayContaining(["--tmpfs", realpathSync(paths.stateDir)]));
      // The environment: exactly sessionEnvAllow() plus ProcTree's marker (and what sh itself sets).
      const expected = Object.keys({ ...sessionEnvAllow(workerEnv(), paths.claudeHome), [PROC_TREE_MARKER]: "" }).sort();
      expect(entry.envNames!.filter(name => !SH_NAMES.has(name)).sort()).toEqual(expected);
      for (const name of ["TICKET_ACCOUNT", "FAKE_CLAUDE_LOG", "SSH_AUTH_SOCK", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"]) {
        expect(entry.envNames).not.toContain(name);
      }
      expect(entry.envNames).toContain(PROC_TREE_MARKER);
      expect(entry.configDir).toBe(realpathSync(paths.claudeHome));
      expect(entry.oauth).toBe(true);
      // What the session sees: hidden dirs empty, the token file an empty file, the project and its config dir as they are.
      expect(entry.probe).toEqual([
        { path: hiddenDir, exists: false, empty: true },
        { path: stateDir, exists: false, empty: true },
        { path: project, exists: true, empty: false },
        { path: config, exists: true, empty: false },
        { path: paths.tokenFile, exists: true, empty: true },
      ]);
      broker.stopTicket("sb1");
      expect(await finished("sb1")).toMatchObject({ status: "failed", result: "Stopped by operator" });
      expect(sessionAlive(entry)).toBe(false);
      expect(broker.calls.filter(call => call.tool === "reply" && String(call.body.body).includes("WARNING"))).toEqual([]);
      worker.kill("SIGTERM");
      expect(await worker.exited).toBe(0);
      const log = await stderr();
      expect(log).toContain("Claude sandbox: bwrap");
      expect(log).not.toContain("WITHOUT the sandbox");
    } finally {
      for (const path of [hiddenDir, stateDir, project, config]) rmSync(path, { force: true });
    }
    // The preflight's own canaries are gone too.
    expect(canariesIn(dir, paths.stateDir, paths.claudeHome, join(dir, ".claude"))).toEqual([]);
    await expectCanariesRemoved();
    expect(existsSync(freshOrphan)).toBe(true);
  }, 40000);

  test("fail closed: the sandbox cannot protect the layout -> exit 5 before anything reaches the broker", async () => {
    const { dir, broker, start } = setup();
    mkdirSync(join(dir, "state", "work"), { recursive: true });
    const { worker, stderr } = start({ cwd: join(dir, "state", "work") });
    expect(await worker.exited).toBe(EXIT_SANDBOX_UNAVAILABLE);
    const log = await stderr();
    expect(log).toContain("Claude sandbox unavailable");
    expect(log).toContain(`lies inside the hidden path ${realpathSync(join(dir, "state"))}`);
    expect(log).toContain("exit 5");
    nothingReached(broker);
  }, 20000);

  test("a fresh Ubuntu home (~/.profile, no ~/.bash_profile): the worker creates ~/.bash_profile and says so instead of stopping there", async () => {
    const { dir, claude, workerEnv, writeClaude, start } = setup();
    writeClaude(workerEnv());
    rmSync(join(dir, ".bash_profile"), { force: true });
    writeFileSync(join(dir, ".profile"), "# fixture\n");
    // A hidden CLI ends the run right after the real preflight, which the missing file used to fail first.
    mkdirSync(join(dir, "state"), { recursive: true });
    const hidden = join(dir, "state", "fake-claude");
    writeFileSync(hidden, readFileSync(claude), { mode: 0o700 });
    const { worker, stderr } = start({ claude: hidden });
    expect(await worker.exited).toBe(EXIT_SANDBOX_UNAVAILABLE);
    const log = await stderr();
    expect(log).toContain(`the Claude CLI ${hidden} lies inside the hidden path`);
    expect(log).toContain(`Created ${join(dir, ".bash_profile")}`);
    expect(readFileSync(join(dir, ".bash_profile"), "utf8")).toContain(". ~/.profile");
  }, 20000);

  test("fail closed: a Claude CLI inside a hidden path -> exit 5 after a real preflight, no canary left, nothing sent", async () => {
    const { dir, broker, claude, workerEnv, writeClaude, start } = setup();
    writeClaude(workerEnv());
    mkdirSync(join(dir, "state"), { recursive: true });
    const hidden = join(dir, "state", "fake-claude");
    writeFileSync(hidden, readFileSync(claude), { mode: 0o700 });
    const expectCanariesRemoved = trackCanaries(dir);
    const { worker, stderr } = start({ claude: hidden });
    expect(await worker.exited).toBe(EXIT_SANDBOX_UNAVAILABLE);
    expect(await stderr()).toContain(`the Claude CLI ${hidden} lies inside the hidden path`);
    nothingReached(broker);
    expect(canariesIn(dir, join(dir, "state"), join(dir, "state", "claude-worker-home"))).toEqual([]);
    await expectCanariesRemoved();
  }, 20000);

  test("an invalid TICKET_CLAUDE_SANDBOX exits 1 without echoing it or calling the broker", async () => {
    const { broker, start } = setup();
    const { worker, stderr } = start({ env: { TICKET_CLAUDE_SANDBOX: "fixture-bogus" } });
    expect(await worker.exited).toBe(1);
    const log = await stderr();
    expect(log).toContain("TICKET_CLAUDE_SANDBOX must be on or off");
    expect(log).not.toContain("fixture-bogus");
    nothingReached(broker);
  }, 20000);

  for (const by of ["flag", "env"] as const) {
    test(`off by ${by}: a WARNING per session, sandbox "off" in the model-config report, one notice per start (not per reconnect)`, async () => {
      const { broker, logged, start, finished, until } = setup();
      const { worker, stderr } = start(by === "flag" ? { sandbox: false } : { env: { TICKET_CLAUDE_SANDBOX: "off" } });
      await broker.connected();
      await broker.until(() => broker.modelConfigs.length > 0);
      expect(broker.modelConfigs[0].body).toMatchObject({ sandbox: "off", sandbox_by: by });
      const notices = () => broker.calls.filter(call => call.tool === "reply" && String(call.body.body).startsWith("WARNING: the Claude session sandbox is off"));
      await until(() => notices().length === 1, "the sandbox-off notice");
      expect(notices()[0].body.body).toContain(by === "flag" ? "(--no-sandbox)" : "(TICKET_CLAUDE_SANDBOX=off)");
      expect(notices()[0].body).not.toHaveProperty("ticket_id");
      broker.assign("B", "o1", "first");
      await finished("o1");
      broker.assign("B", "o2", "second");
      await finished("o2");
      // Unsandboxed: the host's pid namespace and the worker's environment (FAKE_CLAUDE_LOG not dropped).
      for (const entry of logged("start")) {
        expect(entry.pidns).toBe(ownPidns);
        expect(entry.envNames).toContain("FAKE_CLAUDE_LOG");
      }
      // A reconnect reports again but does not notify again.
      broker.closeAll(1012, "restart");
      await broker.until(() => broker.upgrades.length >= 2 && broker.connections.length > 0, 15000, "the reconnect");
      await broker.until(() => broker.modelConfigs.length >= 2, 15000, "the second report");
      expect(broker.modelConfigs.at(-1)!.body).toMatchObject({ sandbox: "off", sandbox_by: by });
      await Bun.sleep(300);
      expect(notices()).toHaveLength(1);
      worker.kill("SIGTERM");
      expect(await worker.exited).toBe(0);
      const log = await stderr();
      expect(log).toContain(`Claude sandbox: off (${by === "flag" ? "--no-sandbox" : "TICKET_CLAUDE_SANDBOX=off"})`);
      expect(log.match(/WARNING: Claude session [0-9a-f-]+ runs WITHOUT the sandbox/g)).toHaveLength(2);
    }, 40000);
  }
});
