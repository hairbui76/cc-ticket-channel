// Goal 14 session containment (docs/design/g13-session-containment.md, option A): the Codex App Server and
// the agy/Gemini ACP agent run in a bubblewrap pid namespace,
//   /usr/bin/setpriv --pdeathsig KILL -- /usr/bin/bwrap --die-with-parent --unshare-pid --dev-bind / / --proc /proc -- <agent argv>
// with no filesystem masking and the caller's environment unchanged. A process the agent detaches (setsid,
// nohup, a double fork) is reparented to the namespace init (an inner bwrap) instead of the worker, so
// ProcTree's walk finds it, and it dies with the namespace: when the agent exits, the init exits and the
// kernel kills the rest; when the worker dies, the outer bwrap gets SIGKILL from the parent-death signal
// setpriv set before it exec'd bwrap (bwrap's own --die-with-parent is installed only during its setup, so a
// worker crash before that would leave it running), and --die-with-parent takes the namespace down after it.
// Under systemd, KillMode=mixed (deploy/systemd/ticket-*@.service) also covers a crash: when the main process
// dies the unit is stopped, the SIGTERM stage targets only that (dead) main process, and every process left
// in the unit's cgroup, the wrapper included, gets SIGKILL before a restart. ProcTree's per-ticket
// cleanup (cleanDescendants) spares the spine (outer bwrap, namespace init, agent; ts/proc-tree.ts).
// Side effects the owner accepted (op 301): a user namespace with no-new-privileges, so no sudo or setuid
// inside, root-owned files appear as nobody, and /proc shows only the namespace.
// Fail closed: preflightContainment() runs the real wrapper with a detached canary before the worker
// connects; on failure the worker exits EXIT_SANDBOX_UNAVAILABLE (5, not retried by the units). Only
// --no-containment or TICKET_SESSION_CONTAINMENT=off run the agent uncontained, with containmentWarning()
// in the log and the dashboard chat (as TICKET_CLAUDE_SANDBOX=off does for Claude).
import { accessSync, constants, readlinkSync } from "node:fs";
import { DEFAULT_BWRAP, EXIT_SANDBOX_UNAVAILABLE } from "./claude-sandbox";

export { DEFAULT_BWRAP, EXIT_SANDBOX_UNAVAILABLE };

/** The setpriv that sets the wrapper's parent-death signal before bwrap runs (util-linux). */
export const DEFAULT_SETPRIV = "/usr/bin/setpriv";
/** The setpriv options in front of bwrap: SIGKILL when the worker (the parent) dies, set before the exec. */
export const PDEATHSIG_OPTIONS = ["--pdeathsig", "KILL"] as const;

/** The bwrap options of the wrapper: a pid namespace (bwrap adds the user namespace), the whole host filesystem. */
export const PIDNS_OPTIONS = ["--die-with-parent", "--unshare-pid", "--dev-bind", "/", "/", "--proc", "/proc"] as const;

/**
 * The argv that runs agent (its command first, resolved by bwrap through PATH) in a new pid namespace:
 * setpriv --pdeathsig KILL -- bwrap <PIDNS_OPTIONS> -- agent. setpriv stays outside bwrap, so the
 * parent-death signal is in place before bwrap starts (it survives the exec; bwrap is not setuid here).
 * Spawn it with the environment the agent would get without the wrapper: setpriv and bwrap pass it, and the
 * inherited file descriptors 0-2, through unchanged.
 */
export function pidnsArgv(agent: readonly string[], bwrap: string = DEFAULT_BWRAP, setpriv: string = DEFAULT_SETPRIV): string[] {
  if (!agent.length) throw new Error("pidnsArgv needs an agent command");
  return [setpriv, ...PDEATHSIG_OPTIONS, "--", bwrap, ...PIDNS_OPTIONS, "--", ...agent];
}

/** Whether agent sessions run contained and, when not, which switch turned containment off. */
export type ContainmentSwitch = { enabled: true } | { enabled: false; by: "flag" | "env" };

/** parseArgs option spec for the Codex and Gemini workers to spread into their options. */
export const containmentOptions = { "no-containment": { type: "boolean" } } as const;
export const CONTAINMENT_USAGE = "[--no-containment]";

/**
 * Whether sessions run contained: on unless --no-containment (by "flag", checked first) or
 * TICKET_SESSION_CONTAINMENT=off (by "env"). Empty or "on" is on. Throws on another value; the message never
 * repeats it.
 */
export function containmentEnabled(values: { "no-containment"?: boolean }, env: Record<string, string | undefined> = process.env): ContainmentSwitch {
  if (values["no-containment"]) return { enabled: false, by: "flag" };
  const value = (env.TICKET_SESSION_CONTAINMENT ?? "").trim();
  if (value === "" || value === "on") return { enabled: true };
  if (value === "off") return { enabled: false, by: "env" };
  throw new Error("TICKET_SESSION_CONTAINMENT must be on or off");
}

/** The switch that turned containment off ("" when it is on). */
export const containmentSwitchName = (state: ContainmentSwitch) =>
  state.enabled ? "" : state.by === "flag" ? "--no-containment" : "TICKET_SESSION_CONTAINMENT=off";

/** The agent argv to spawn: through the wrapper when containment is on, the agent itself when it is off. */
export function containedArgv(agent: readonly string[], state: ContainmentSwitch, bwrap: string = DEFAULT_BWRAP,
  setpriv: string = DEFAULT_SETPRIV): string[] {
  return state.enabled ? pidnsArgv(agent, bwrap, setpriv) : [...agent];
}

/** One line for the start log. */
export function describeContainment(state: ContainmentSwitch, bwrap: string = DEFAULT_BWRAP): string {
  return state.enabled ? `Session containment: on (${bwrap} pid namespace)`
    : `Session containment: off (${containmentSwitchName(state)})`;
}

/**
 * The warning the worker logs and posts to the dashboard chat (once per start) when containment is off;
 * undefined when it is on. agent names the sessions ("Codex", "agy").
 */
export function containmentWarning(state: ContainmentSwitch, actor: string, agent: string): string | undefined {
  if (state.enabled) return undefined;
  return `WARNING: session containment is off on ${actor} (${containmentSwitchName(state)}): ${agent} sessions run without `
    + "a pid namespace, so processes they detach (setsid, nohup, a double fork) can outlive a stop or timeout and the "
    + "agent. Remove the switch (TICKET_SESSION_CONTAINMENT=on, see deploy/systemd/README.md) to contain them again.";
}

export type ContainmentCheck = { ok: true } | { ok: false; reason: string };

/** The line the detached canary prints once setsid succeeded and it holds the wrapper's stdout. */
export const CANARY_READY = "SESSION-PIDNS-CANARY-READY";

// Inside the wrapper (/bin/sh, the agent's place: pid 2 of the new namespace). The main shell reports its pid
// and its pid namespace (a readlink of /proc/self/ns/pid, no secret read), then starts the canary with
// setsid. The canary itself (so only after setsid succeeded) reports its pid and namespace and CANARY_READY;
// it holds the wrapper's stdout, a pipe to the worker, and writes a dot every 0.1 s, so it ends by itself
// (SIGPIPE) as soon as the worker closes the pipe, and after 30 s at the latest. A setsid that fails or is
// missing is reported at once. The main shell then waits for the worker's word (EOF on its stdin) and exits;
// the pipe reaches EOF soon after only if the namespace took the canary down. The worker never signals
// anything but the process it spawned.
const CANARY = `echo "main:$$ $(readlink /proc/self/ns/pid)"
{ setsid sh -c 'echo "canary:$$ $(readlink /proc/self/ns/pid)"
echo ${CANARY_READY}
i=0; while [ "$i" -lt 300 ]; do sleep 0.1; echo . || exit 0; i=$((i+1)); done' </dev/null 2>/dev/null || echo "setsid-failed:$?"; } &
read -r _ || :
exit 0
`;

export type PreflightOptions = {
  bwrap?: string;
  setpriv?: string;
  /** How long the pipe may stay open after the wrapper exits (the design's "about 2 s"). */
  eofMs?: number;
  /** How long the wrapper may take to start the canary, and then to exit, before the check fails. */
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
};

function firstLine(text: string): string {
  const line = text.trim().split("\n").find(l => l.trim()) ?? "";
  return line.length > 300 ? `${line.slice(0, 300)}...` : line;
}

/** Resolves to "timeout" after ms; the timer does not keep the process alive once the check returned. */
const timeout = (ms: number) => new Promise<"timeout">(resolve => { setTimeout(resolve, Math.max(0, ms), "timeout").unref?.(); });

/** The pid namespace of this process ("pid:[inode]"), undefined when it cannot be read. */
function ownPidNamespace(): string | undefined {
  try { return readlinkSync("/proc/self/ns/pid"); } catch { return undefined; }
}

/**
 * Run the real wrapper with the canary: ok when setpriv and bwrap start, the command runs in a new pid
 * namespace (its pid is a small namespace pid, not the spawned process's, and its /proc/self/ns/pid differs
 * from the worker's), a canary detached with setsid inside it reports readiness, and the canary is gone
 * within eofMs of the wrapper's exit. Otherwise the reason names the cause (missing setpriv or bwrap, bwrap
 * error with its first stderr line, timeout, setsid failure, no new pid namespace, surviving canary, an
 * error reading the wrapper's stdout, which is never taken for the clean EOF that proves the canary gone); the
 * worker then exits EXIT_SANDBOX_UNAVAILABLE. On failure only the spawned process is killed; a canary left
 * outside a namespace ends by itself when the pipe closes.
 */
export async function preflightContainment(options: PreflightOptions = {}): Promise<ContainmentCheck> {
  const bwrap = options.bwrap ?? DEFAULT_BWRAP;
  const setpriv = options.setpriv ?? DEFAULT_SETPRIV;
  const fix = "fix bwrap or its AppArmor profile (deploy/systemd/README.md), or run with TICKET_SESSION_CONTAINMENT=off";
  try { accessSync(setpriv, constants.X_OK); } catch {
    return { ok: false, reason: `setpriv not found or not executable at ${setpriv} (install util-linux, or run with TICKET_SESSION_CONTAINMENT=off)` };
  }
  try { accessSync(bwrap, constants.X_OK); } catch {
    return { ok: false, reason: `bwrap not found or not executable at ${bwrap} (install bubblewrap, or run with TICKET_SESSION_CONTAINMENT=off)` };
  }
  const ownNs = ownPidNamespace();
  if (!ownNs) return { ok: false, reason: `cannot read this process's pid namespace (/proc/self/ns/pid), so the check cannot prove a new one (${fix})` };
  let proc: ReturnType<typeof Bun.spawn<"pipe", "pipe", "pipe">>;
  try {
    proc = Bun.spawn(pidnsArgv(["/bin/sh", "-c", CANARY], bwrap, setpriv), {
      cwd: "/", env: options.env ?? process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
  } catch (error) {
    return { ok: false, reason: `cannot run ${setpriv} ${bwrap}: ${error instanceof Error ? error.message : String(error)}` };
  }
  const reader = proc.stdout.getReader();
  let out = "";
  let eof = false;
  /** Why reading the wrapper's stdout failed (an error, not a clean EOF); the check then fails. */
  let readError: string | undefined;
  let closing = false;
  let wake: (() => void) | undefined;
  const changed = () => new Promise<void>(resolve => { wake = resolve; });
  const stdout = (async () => {
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        out += decoder.decode(value, { stream: true });
        wake?.();
      }
    } catch (error) {
      // Our own cancel (the check is over) is not a failure; any other error proves nothing about the canary.
      if (!closing) readError = error instanceof Error ? error.message : String(error);
    }
    eof = true;
    wake?.();
  })();
  const unreadable = () => ({ ok: false as const, reason: `cannot read the containment check's output: ${firstLine(readError ?? "")} (${fix})` });
  const stderr = new Response(proc.stderr).text().catch(() => "");
  const lines = () => out.split("\n");
  const kill = async () => {
    try { proc.kill("SIGKILL"); } catch { /* gone */ } // ours; the namespace follows its outer bwrap
    await proc.exited;
  };
  try {
    const deadline = performance.now() + (options.timeoutMs ?? 10_000);
    // 1. Wait for the canary's readiness, a setsid failure, or the wrapper's end.
    for (;;) {
      if (lines().includes(CANARY_READY) || lines().some(l => l.startsWith("setsid-failed:"))) break;
      if (eof || proc.exitCode !== null) break;
      const left = deadline - performance.now();
      if (left <= 0) {
        await kill();
        return { ok: false, reason: `the containment check timed out: the canary did not start inside ${bwrap} (${fix})` };
      }
      await Promise.race([changed(), proc.exited, timeout(left)]);
    }
    if (readError !== undefined) {
      await kill();
      return unreadable();
    }
    if (!lines().includes(CANARY_READY)) {
      if (lines().some(l => l.startsWith("setsid-failed:"))) {
        await kill();
        return { ok: false, reason: `setsid failed or is missing inside ${bwrap}: the detached canary did not start (${fix})` };
      }
      const exited = await Promise.race([proc.exited, timeout(1000)]);
      if (exited !== 0) {
        if (exited === "timeout") await kill();
        const detail = firstLine(await Promise.race([stderr, timeout(1000).then(() => "")]));
        return { ok: false, reason: `${bwrap} failed (exit ${exited === "timeout" ? "unknown" : exited})${detail ? `: ${detail}` : ""} (${fix})` };
      }
      return { ok: false, reason: `the containment canary did not run inside ${bwrap} (${fix})` };
    }
    // 2. A new pid namespace: the main shell and the canary share one that is not the worker's, and the main
    // shell's pid is a namespace pid (bwrap runs its command as pid 2), not the pid the worker spawned.
    const main = /^main:(\d+) (pid:\[\d+\])$/m.exec(out);
    const canary = /^canary:(\d+) (pid:\[\d+\])$/m.exec(out);
    const mainPid = Number(main?.[1]);
    if (!main || !canary || main[2] !== canary[2] || main[2] === ownNs || mainPid === proc.pid || mainPid > 10) {
      await kill();
      return { ok: false, reason: `the command inside ${bwrap} is not in a new pid namespace (${fix})` };
    }
    // 3. Let the main shell exit: the namespace must take the canary down with it.
    try { proc.stdin.end(); } catch { /* exited */ }
    const exited = await Promise.race([proc.exited, timeout(deadline - performance.now())]);
    if (exited === "timeout") {
      await kill();
      return { ok: false, reason: `the containment check timed out: ${bwrap} did not finish (${fix})` };
    }
    if (exited !== 0) {
      const detail = firstLine(await Promise.race([stderr, timeout(1000).then(() => "")]));
      return { ok: false, reason: `${bwrap} failed (exit ${exited})${detail ? `: ${detail}` : ""} (${fix})` };
    }
    if (await Promise.race([stdout, timeout(options.eofMs ?? 2000)]) === "timeout") {
      return { ok: false, reason: `a process detached inside ${bwrap} outlived it: no working pid namespace (${fix})` };
    }
    // The pipe ended: only a clean EOF shows that the canary is gone.
    if (readError !== undefined) return unreadable();
    return { ok: true };
  } finally {
    // Close the pipe: a canary that outlived the check gets SIGPIPE at its next dot and ends by itself.
    closing = true;
    await reader.cancel().catch(() => {});
  }
}
