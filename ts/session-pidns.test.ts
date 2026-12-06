import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CANARY_READY, containedArgv, containmentEnabled, containmentOptions, containmentSwitchName, containmentWarning, DEFAULT_BWRAP,
  DEFAULT_SETPRIV, describeContainment, EXIT_SANDBOX_UNAVAILABLE, PDEATHSIG_OPTIONS, PIDNS_OPTIONS, pidnsArgv, preflightContainment } from "./session-pidns";

import { waitFor } from "./testing";

const hasBwrap = process.platform === "linux" && existsSync(DEFAULT_BWRAP);
// Every wait below polls a condition (or is the preflight's own deadline), so these are upper bounds that
// cost nothing when a run passes. They are generous because bwrap's start-up and /proc scans slow down
// many-fold on a loaded worker (nested pid namespaces, check:changed running many files at once): a bound
// near the normal start-up time fails there, and the test then proves nothing about containment.
const PROCESS_TIMEOUT_MS = 30_000;
const TEST_TIMEOUT_MS = 150_000;
const preflightDeadlines = { timeoutMs: PROCESS_TIMEOUT_MS, eofMs: PROCESS_TIMEOUT_MS };

// ---------------------------------------------------------------- process helpers (the tests may read /proc)

type Stat = { pid: number; parent: number; comm: string; state: string };
function statOf(pid: number): Stat | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const [state, parent] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return { pid, parent: Number(parent), comm: stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")")), state };
  } catch { return undefined; }
}
const allPids = () => readdirSync("/proc").filter(name => /^\d+$/.test(name)).map(Number);
const cmdline = (pid: number) => { try { return readFileSync(`/proc/${pid}/cmdline`, "utf8"); } catch { return ""; } };
// Every process this file starts carries this variable (bwrap, setpriv and the canary pass the
// caller's environment through), so the checks below count this file's processes only: other test
// processes (a parallel run) start bwraps and containment canaries of their own at the same time.
const MARK = `SESSION_PIDNS_TEST_RUN=${process.pid}-${randomBytes(6).toString("hex")}`;
/** The environment for everything this file starts. Bun passes a runtime process.env change to a child only
 * in an explicit env object, so every spawn and preflight here gets this. */
const marked = (extra: Record<string, string> = {}) => ({ ...process.env, SESSION_PIDNS_TEST_RUN: MARK.slice(MARK.indexOf("=") + 1), ...extra });
const ours = (pid: number) => { try { return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(MARK); } catch { return false; } };
/** The live processes whose working directory is dir (zombies have no cwd link). */
function inDir(dir: string): Stat[] {
  return allPids().flatMap(pid => {
    try { return readlinkSync(`/proc/${pid}/cwd`) === dir ? [statOf(pid)].filter((s): s is Stat => !!s) : []; }
    catch { return []; }
  });
}
/** The preflight's processes (the main shell and the canary carry its script) that this file started. */
const canaries = () => allPids().filter(pid => pid !== process.pid && cmdline(pid).includes(CANARY_READY) && ours(pid));
const bwraps = () => allPids().filter(pid => statOf(pid)?.comm === "bwrap" && ours(pid));

const until = <T>(check: () => T, what: string) =>
  waitFor(check, what, { timeoutMs: PROCESS_TIMEOUT_MS, intervalMs: 50 });

let fixtures: string;
let baselineBwraps: number[] = [];
const dirs: string[] = [];
const freshDir = (name: string) => {
  const dir = mkdtempSync(join(fixtures, `${name}-`));
  dirs.push(dir);
  return dir;
};
const killIn = (dir: string) => { for (const { pid } of inDir(dir)) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } };

beforeAll(() => {
  fixtures = mkdtempSync(join(tmpdir(), "ticket-session-pidns-"));
  baselineBwraps = bwraps();
  // Fake bwraps: one that fails as a bwrap without its AppArmor profile does, one that runs the command
  // without any namespace (it drops its options and execs the rest), so the canary survives.
  writeFileSync(join(fixtures, "bwrap-fails"), "#!/bin/sh\necho 'bwrap: setting up uid map: Permission denied' >&2\nexit 1\n");
  writeFileSync(join(fixtures, "bwrap-noop"), "#!/bin/sh\nwhile [ \"$1\" != -- ]; do shift; done\nshift\nexec \"$@\"\n");
  writeFileSync(join(fixtures, "bwrap-not-exec"), "#!/bin/sh\nexit 0\n");
  // A PATH without setsid: only what the canary needs besides it.
  mkdirSync(join(fixtures, "no-setsid"));
  for (const tool of ["readlink", "sleep"]) symlinkSync(Bun.which(tool)!, join(fixtures, "no-setsid", tool));
  chmodSync(join(fixtures, "bwrap-fails"), 0o755);
  chmodSync(join(fixtures, "bwrap-noop"), 0o755);
});

afterAll(async () => {
  for (const dir of dirs) killIn(dir);
  // Every suite ends with no probe left: no fixture process, no canary sleep, no extra bwrap.
  await until(() => dirs.every(dir => inDir(dir).length === 0) && canaries().length === 0
    && bwraps().every(pid => baselineBwraps.includes(pid)), "the suite's processes to be gone").finally(() => {
    rmSync(fixtures, { recursive: true, force: true });
  });
}, TEST_TIMEOUT_MS);

// ---------------------------------------------------------------- the wrapper

test("the wrapper argv: setpriv's parent-death signal outside bwrap, a pid namespace over the whole host filesystem, then the agent", () => {
  expect(EXIT_SANDBOX_UNAVAILABLE).toBe(5);
  expect(DEFAULT_BWRAP).toBe("/usr/bin/bwrap");
  expect(DEFAULT_SETPRIV).toBe("/usr/bin/setpriv");
  // setpriv first: the death signal is set before bwrap runs, not during bwrap's setup.
  expect(pidnsArgv(["codex", "app-server"])).toEqual(["/usr/bin/setpriv", "--pdeathsig", "KILL", "--",
    "/usr/bin/bwrap", "--die-with-parent", "--unshare-pid", "--dev-bind", "/", "/", "--proc", "/proc", "--", "codex", "app-server"]);
  expect(pidnsArgv(["agy", "acp"], "/opt/bwrap", "/opt/setpriv")).toEqual(["/opt/setpriv", ...PDEATHSIG_OPTIONS, "--", "/opt/bwrap", ...PIDNS_OPTIONS, "--", "agy", "acp"]);
  // No filesystem masking, no other namespace, no environment option: the caller's env passes through.
  expect(PIDNS_OPTIONS.join(" ")).not.toMatch(/tmpfs|ro-bind|unshare-(user|net|ipc|all)|setenv|unsetenv|clearenv/);
  expect(() => pidnsArgv([])).toThrow();
  expect(containedArgv(["codex", "app-server"], { enabled: true })).toEqual(pidnsArgv(["codex", "app-server"]));
  expect(containedArgv(["codex"], { enabled: true }, "/b", "/s")).toEqual(["/s", ...PDEATHSIG_OPTIONS, "--", "/b", ...PIDNS_OPTIONS, "--", "codex"]);
  expect(containedArgv(["codex", "app-server"], { enabled: false, by: "env" })).toEqual(["codex", "app-server"]);
});

test.skipIf(!hasBwrap)("through the wrapper the agent keeps the caller's environment and a stdio round trip works", async () => {
  const proc = Bun.spawn(pidnsArgv(["sh", "-c", 'printf "%s\\n" "$G14_PROBE"; while read -r line; do echo "echo:$line"; done']), {
    env: marked({ G14_PROBE: "kept-value" }), stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  proc.stdin.write("ping\n");
  proc.stdin.end();
  expect(await new Response(proc.stdout).text()).toBe("kept-value\necho:ping\n");
  expect(await proc.exited).toBe(0);
}, TEST_TIMEOUT_MS);

test.skipIf(!hasBwrap)("the run marker reaches the wrapper's processes, so the leftover checks see them", async () => {
  const proc = Bun.spawn(pidnsArgv(["sh", "-c", `sleep 30; : ${CANARY_READY}`]), { env: marked(), stdout: "ignore", stderr: "ignore" });
  try {
    // Wait for the shell itself (comm sh), not just a canary match: bwrap's own argv carries the script too,
    // so a match can be the outer bwrap mid-setup, and a SIGKILL then can land before the namespace init has
    // its parent-death signal, leaving the shell's sleep 30 alive past the leftover check below.
    await until(() => bwraps().some(pid => !baselineBwraps.includes(pid)) && canaries().some(pid => statOf(pid)?.comm === "sh"), "the marked bwrap and shell");
  } finally {
    // Kill every marked process, not just the outer wrapper: after proc-tree.test.ts in the same bun
    // process this process is a child subreaper, and an adopted inner bwrap outlived its parent.
    for (const pid of [...canaries(), ...bwraps().filter(pid => !baselineBwraps.includes(pid))]) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    proc.kill("SIGKILL");
    await proc.exited;
  }
  await until(() => canaries().length === 0 && bwraps().every(pid => baselineBwraps.includes(pid)), "the marked processes to go");
}, TEST_TIMEOUT_MS);

// ---------------------------------------------------------------- the preflight

test.skipIf(!hasBwrap)("the preflight passes with the real bwrap and leaves no canary", async () => {
  expect(await preflightContainment({ ...preflightDeadlines, env: marked() })).toEqual({ ok: true });
  expect(canaries()).toEqual([]);
}, TEST_TIMEOUT_MS);

test("the preflight fails (exit 5) without a bwrap or a setpriv: the reason names the path", async () => {
  const missing = await preflightContainment({ env: marked(), bwrap: "/nonexistent/bwrap" });
  expect(missing).toEqual({ ok: false, reason: expect.stringContaining("bwrap not found or not executable at /nonexistent/bwrap") });
  const notExecutable = await preflightContainment({ env: marked(), bwrap: join(fixtures, "bwrap-not-exec") });
  expect(notExecutable).toEqual({ ok: false, reason: expect.stringContaining("not found or not executable") });
  const noSetpriv = await preflightContainment({ env: marked(), setpriv: "/nonexistent/setpriv" });
  expect(noSetpriv).toEqual({ ok: false, reason: expect.stringContaining("setpriv not found or not executable at /nonexistent/setpriv") });
}, TEST_TIMEOUT_MS);

test("the preflight fails (exit 5) when bwrap errors: the reason has the exit status and bwrap's message", async () => {
  const check = await preflightContainment({ ...preflightDeadlines, env: marked(), bwrap: join(fixtures, "bwrap-fails") });
  expect(check.ok).toBe(false);
  if (check.ok) return;
  expect(check.reason).toContain("failed (exit 1): bwrap: setting up uid map: Permission denied");
  expect(check.reason).toContain("TICKET_SESSION_CONTAINMENT=off");
}, TEST_TIMEOUT_MS);

test("the preflight fails (exit 5) with a passthrough wrapper (no pid namespace), and the canary ends by itself", async () => {
  const check = await preflightContainment({ ...preflightDeadlines, env: marked(), bwrap: join(fixtures, "bwrap-noop") });
  expect(check).toEqual({ ok: false, reason: expect.stringContaining("not in a new pid namespace") });
  // The preflight signalled nothing but its own child; the canary saw the pipe close and ended within moments.
  await until(() => canaries().length === 0, "the surviving canary to stop");
}, TEST_TIMEOUT_MS);

test.skipIf(!hasBwrap)("the preflight fails (exit 5) when setsid is missing inside the real wrapper: readiness comes only from the detached canary", async () => {
  const env = marked({ PATH: join(fixtures, "no-setsid") });
  const check = await preflightContainment({ ...preflightDeadlines, env });
  expect(check).toEqual({ ok: false, reason: expect.stringContaining("setsid failed or is missing") });
  await until(() => canaries().length === 0, "the probe to stop");
}, TEST_TIMEOUT_MS);

test("the preflight fails (exit 5) with a passthrough wrapper and no setsid (exit 0, EOF at once, no namespace)", async () => {
  const env = marked({ PATH: join(fixtures, "no-setsid") });
  const check = await preflightContainment({ ...preflightDeadlines, bwrap: join(fixtures, "bwrap-noop"), env });
  expect(check.ok).toBe(false);
  await until(() => canaries().length === 0, "the probe to stop");
}, TEST_TIMEOUT_MS);

test("the preflight never signals a pid or group named on the wrapper's stdout", async () => {
  // A victim in its own process group, and a "wrapper" that names it as its canary and fails.
  const victim = Bun.spawn(["sleep", "120"], { env: marked(), detached: true } as Parameters<typeof Bun.spawn>[1]);
  const liar = join(fixtures, "bwrap-liar");
  writeFileSync(liar, `#!/bin/sh\necho "main:$$"\necho "canary:${victim.pid}"\necho "main:$$ pid:[1]"\necho "canary:${victim.pid} pid:[1]"\nexit 1\n`);
  chmodSync(liar, 0o755);
  try {
    await until(() => statOf(victim.pid)?.comm === "sleep", "the victim to exec sleep");
    const check = await preflightContainment({ ...preflightDeadlines, env: marked(), bwrap: liar });
    expect(check).toEqual({ ok: false, reason: expect.stringContaining("failed (exit 1)") });
    const stat = statOf(victim.pid);
    expect(stat?.comm).toBe("sleep");
    expect(stat?.state).not.toMatch(/^[XZ]$/);
    expect(victim.exitCode).toBeNull();
    expect(() => process.kill(victim.pid, 0)).not.toThrow();
  } finally {
    victim.kill("SIGKILL");
    await victim.exited;
  }
}, TEST_TIMEOUT_MS);

test.skipIf(!hasBwrap)("the preflight fails (exit 5) when reading the wrapper's stdout fails: a read error is not a clean EOF", async () => {
  // The real wrapper, but its stdout errors right after the canary's readiness: without the error check the
  // early "EOF" would pass as the namespace having taken the canary down.
  const real = Bun.spawn;
  const failing = (source: ReadableStream<Uint8Array>) => {
    const reader = source.getReader();
    let seen = "";
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (seen.includes(CANARY_READY)) {
          controller.error(new Error("EIO: simulated read error"));
          await reader.cancel().catch(() => {});
          return;
        }
        const { value, done } = await reader.read();
        if (done) return controller.close();
        seen += new TextDecoder().decode(value);
        controller.enqueue(value);
      },
      cancel: reason => reader.cancel(reason),
    });
  };
  const spawn = spyOn(Bun, "spawn").mockImplementation(((...args: Parameters<typeof Bun.spawn>) => {
    const proc = (real as (...a: Parameters<typeof Bun.spawn>) => ReturnType<typeof Bun.spawn>)(...args);
    const stdout = failing(proc.stdout as ReadableStream<Uint8Array>);
    return new Proxy(proc, { get(target, key) {
      if (key === "stdout") return stdout;
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    } });
  }) as typeof Bun.spawn);
  try {
    const check = await preflightContainment({ ...preflightDeadlines, env: marked() });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(check).toEqual({ ok: false, reason: expect.stringContaining("cannot read the containment check's output: EIO: simulated read error") });
    if (!check.ok) expect(check.reason).toContain("TICKET_SESSION_CONTAINMENT=off");
  } finally {
    spawn.mockRestore();
  }
  // Control: the same wrapper passes without the injected error.
  expect(await preflightContainment({ ...preflightDeadlines, env: marked() })).toEqual({ ok: true });
  await until(() => canaries().length === 0, "the probe to stop");
}, TEST_TIMEOUT_MS);

test("the preflight times out a wrapper that never finishes", async () => {
  const hang = join(fixtures, "bwrap-hangs");
  writeFileSync(hang, "#!/bin/sh\nexec sleep 20\n");
  chmodSync(hang, 0o755);
  const check = await preflightContainment({ env: marked(), bwrap: hang, timeoutMs: 300 });
  expect(check).toEqual({ ok: false, reason: expect.stringContaining("timed out") });
}, TEST_TIMEOUT_MS);

// ---------------------------------------------------------------- what the namespace contains

// Inside the wrapper (cwd = the fixture dir): a setsid sleep, a nohup sleep and a double fork, each
// orphaned at once (their intermediate shell exits), then the agent waits for a line on stdin (or sleeps).
const DETACH = `
sh -c 'setsid sleep 121 </dev/null >/dev/null 2>&1 &'
sh -c 'nohup sleep 121 </dev/null >/dev/null 2>&1 &'
sh -c 'sh -c "setsid sh -c \\"exec sleep 121\\" </dev/null >/dev/null 2>&1 &" &'
echo ready
`;
/** The detached sleeps (121 s; the agent itself, when it sleeps, sleeps 120 s). */
const sleepsIn = (dir: string) => inDir(dir).filter(s => cmdline(s.pid) === "sleep\u0000121\u0000");

/** Wait until the three detached sleeps run and are orphans of the namespace init (an inner bwrap). */
async function detachedReady(dir: string) {
  await until(() => {
    const sleeps = sleepsIn(dir);
    return sleeps.length === 3 && sleeps.every(s => statOf(s.parent)?.comm === "bwrap");
  }, "three detached sleeps reparented to the namespace init");
}

test.skipIf(!hasBwrap)("setsid, nohup and double-fork children die when the agent exits", async () => {
  const dir = freshDir("exits");
  const proc = Bun.spawn(pidnsArgv(["sh", "-c", `${DETACH}read -r _; exit 0`]), { env: marked(), cwd: dir, stdin: "pipe", stdout: "pipe" });
  await detachedReady(dir);
  proc.stdin.end(); // the agent reads EOF and exits
  expect(await proc.exited).toBe(0);
  await until(() => inDir(dir).length === 0, "the namespace to be empty");
}, TEST_TIMEOUT_MS);

test.skipIf(!hasBwrap)("setsid, nohup and double-fork children die when the agent is SIGKILLed", async () => {
  const dir = freshDir("agent-killed");
  const proc = Bun.spawn(pidnsArgv(["sh", "-c", `${DETACH}exec sleep 120`]), { env: marked(), cwd: dir, stdout: "pipe" });
  await detachedReady(dir);
  const agent = await until(() => {
    const processes = inDir(dir);
    const init = processes.find(s => s.comm === "bwrap" && s.parent === proc.pid);
    return init && processes.find(s => s.parent === init.pid && cmdline(s.pid) === "sleep\u0000120\u0000");
  }, "the namespace agent to exec sleep");
  process.kill(agent.pid, "SIGKILL");
  await proc.exited;
  await until(() => inDir(dir).length === 0, "the namespace to be empty");
}, TEST_TIMEOUT_MS);

test.skipIf(!hasBwrap)("setsid, nohup and double-fork children, and bwrap, die when the worker is SIGKILLed", async () => {
  const dir = freshDir("worker-killed");
  // A stand-in worker: a shell that spawns the wrapper and waits; SIGKILL it, as a crash would.
  const worker = Bun.spawn(["sh", "-c", '"$@" & wait', "worker", ...pidnsArgv(["sh", "-c", `${DETACH}exec sleep 120`])], { env: marked(), cwd: dir, stdout: "pipe" });
  await detachedReady(dir);
  expect(inDir(dir).filter(s => s.comm === "bwrap")).toHaveLength(2);
  worker.kill("SIGKILL");
  await worker.exited;
  await until(() => inDir(dir).length === 0, "the wrapper and everything in it to be gone");
}, TEST_TIMEOUT_MS);

// ---------------------------------------------------------------- the switch

test("the switch: on by default and with =on; off by --no-containment (first) or TICKET_SESSION_CONTAINMENT=off", () => {
  expect(containmentOptions).toEqual({ "no-containment": { type: "boolean" } });
  expect(containmentEnabled({}, {})).toEqual({ enabled: true });
  expect(containmentEnabled({}, { TICKET_SESSION_CONTAINMENT: " on " })).toEqual({ enabled: true });
  expect(containmentEnabled({}, { TICKET_SESSION_CONTAINMENT: "" })).toEqual({ enabled: true });
  expect(containmentEnabled({}, { TICKET_SESSION_CONTAINMENT: "off" })).toEqual({ enabled: false, by: "env" });
  expect(containmentEnabled({ "no-containment": true }, { TICKET_SESSION_CONTAINMENT: "on" })).toEqual({ enabled: false, by: "flag" });
  expect(containmentEnabled({ "no-containment": true }, { TICKET_SESSION_CONTAINMENT: "bogus" })).toEqual({ enabled: false, by: "flag" });
  expect(() => containmentEnabled({}, { TICKET_SESSION_CONTAINMENT: "secret-ish" })).toThrow("TICKET_SESSION_CONTAINMENT must be on or off");
  try { containmentEnabled({}, { TICKET_SESSION_CONTAINMENT: "secret-ish" }); } catch (error) {
    expect(String(error)).not.toContain("secret-ish");
  }
  expect(containmentSwitchName({ enabled: true })).toBe("");
  expect(containmentSwitchName({ enabled: false, by: "flag" })).toBe("--no-containment");
  expect(containmentSwitchName({ enabled: false, by: "env" })).toBe("TICKET_SESSION_CONTAINMENT=off");
});

test("the warning: none when on; when off it names the actor, the switch and what is lost", () => {
  expect(containmentWarning({ enabled: true }, "worker2-codex", "Codex")).toBeUndefined();
  const warning = containmentWarning({ enabled: false, by: "env" }, "worker2-codex", "Codex")!;
  expect(warning).toStartWith("WARNING: session containment is off on worker2-codex (TICKET_SESSION_CONTAINMENT=off): Codex sessions");
  expect(warning).toContain("pid namespace");
  expect(warning).toContain("outlive a stop or timeout");
  expect(containmentWarning({ enabled: false, by: "flag" }, "worker2-agy", "agy")).toContain("(--no-containment): agy sessions");
  expect(describeContainment({ enabled: true })).toBe("Session containment: on (/usr/bin/bwrap pid namespace)");
  expect(describeContainment({ enabled: false, by: "flag" })).toBe("Session containment: off (--no-containment)");
});
