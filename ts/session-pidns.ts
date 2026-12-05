// Goal 14 session containment (docs/design/g13-session-containment.md, option A): the Codex App Server and
// the agy/Gemini ACP agent run in a bubblewrap pid namespace,
//   /usr/bin/bwrap --die-with-parent --unshare-pid --dev-bind / / --proc /proc -- <agent argv>
// with no filesystem masking and the caller's environment unchanged. A process the agent detaches (setsid,
// nohup, a double fork) is reparented to the namespace init (an inner bwrap) instead of the worker, so
// ProcTree's walk finds it, and it dies with the namespace: when the agent exits, the init exits and the
// kernel kills the rest; when the worker dies, --die-with-parent does the same. ProcTree's per-ticket
// cleanup (cleanDescendants) spares the spine (outer bwrap, namespace init, agent; ts/proc-tree.ts).
// Side effects the owner accepted (op 301): a user namespace with no-new-privileges, so no sudo or setuid
// inside, root-owned files appear as nobody, and /proc shows only the namespace.
// Fail closed: preflightContainment() runs the real wrapper with a detached canary before the worker
// connects; on failure the worker exits EXIT_SANDBOX_UNAVAILABLE (5, not retried by the units). Only
// --no-containment or TICKET_SESSION_CONTAINMENT=off run the agent uncontained, with containmentWarning()
// in the log and the dashboard chat (as TICKET_CLAUDE_SANDBOX=off does for Claude).
import { accessSync, constants } from "node:fs";
import { DEFAULT_BWRAP, EXIT_SANDBOX_UNAVAILABLE } from "./claude-sandbox";

export { DEFAULT_BWRAP, EXIT_SANDBOX_UNAVAILABLE };

/** The bwrap options of the wrapper: a pid namespace (bwrap adds the user namespace), the whole host filesystem. */
export const PIDNS_OPTIONS = ["--die-with-parent", "--unshare-pid", "--dev-bind", "/", "/", "--proc", "/proc"] as const;

/**
 * The argv that runs agent (its command first, resolved by bwrap through PATH) in a new pid namespace.
 * Spawn it with the environment the agent would get without the wrapper: bwrap passes it, and the inherited
 * file descriptors 0-2, through unchanged.
 */
export function pidnsArgv(agent: readonly string[], bwrap: string = DEFAULT_BWRAP): string[] {
  if (!agent.length) throw new Error("pidnsArgv needs an agent command");
  return [bwrap, ...PIDNS_OPTIONS, "--", ...agent];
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
export function containedArgv(agent: readonly string[], state: ContainmentSwitch, bwrap: string = DEFAULT_BWRAP): string[] {
  return state.enabled ? pidnsArgv(agent, bwrap) : [...agent];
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

/** The line the canary prints once its detached process holds the wrapper's stdout. */
export const CANARY_READY = "SESSION-PIDNS-CANARY-READY";

// Inside the wrapper. The detached process (setsid, then `sleep 30`) holds the wrapper's stdout, a pipe to
// the worker: the pipe reaches EOF soon after the main shell exits only if the namespace took it down. No
// /proc reads. Both shells print their own pid: when the canary survived and the main shell's pid is the
// one the worker spawned (the "wrapper" ran the command itself, with no pid namespace), the canary's pid is
// a host pid too and the worker kills it, so a failed check leaves nothing behind. In any other failure the
// canary's pid may be a namespace pid that means nothing outside; it is left to end by itself within 30 s.
const CANARY = `echo "main:$$"
setsid sh -c 'echo "canary:$$"; exec sleep 30' </dev/null &
echo ${CANARY_READY}
`;

export type PreflightOptions = {
  bwrap?: string;
  /** How long the pipe may stay open after the wrapper exits (the design's "about 2 s"). */
  eofMs?: number;
  /** How long the wrapper itself may run before the check fails. */
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
};

function firstLine(text: string): string {
  const line = text.trim().split("\n").find(l => l.trim()) ?? "";
  return line.length > 300 ? `${line.slice(0, 300)}...` : line;
}

/** Resolves to "timeout" after ms; the timer does not keep the process alive once the check returned. */
const timeout = (ms: number) => new Promise<"timeout">(resolve => { setTimeout(resolve, ms, "timeout").unref?.(); });

/**
 * Run the real wrapper with the canary: ok when bwrap starts, its command runs, and a process the command
 * detached with setsid is gone within eofMs of the wrapper's exit. Otherwise the reason names the cause
 * (missing bwrap, bwrap error with its first stderr line, timeout, surviving canary); the worker then exits
 * EXIT_SANDBOX_UNAVAILABLE.
 */
export async function preflightContainment(options: PreflightOptions = {}): Promise<ContainmentCheck> {
  const bwrap = options.bwrap ?? DEFAULT_BWRAP;
  const fix = "fix bwrap or its AppArmor profile (deploy/systemd/README.md), or run with TICKET_SESSION_CONTAINMENT=off";
  try { accessSync(bwrap, constants.X_OK); } catch {
    return { ok: false, reason: `bwrap not found or not executable at ${bwrap} (install bubblewrap, or run with TICKET_SESSION_CONTAINMENT=off)` };
  }
  let proc: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">>;
  try {
    proc = Bun.spawn(pidnsArgv(["/bin/sh", "-c", CANARY], bwrap), {
      cwd: "/", env: options.env ?? process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
  } catch (error) {
    return { ok: false, reason: `cannot run ${bwrap}: ${error instanceof Error ? error.message : String(error)}` };
  }
  let out = "";
  const stdout = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of proc.stdout) out += decoder.decode(chunk, { stream: true });
  })().catch(() => {});
  const stderr = new Response(proc.stderr).text().catch(() => "");
  /** Kill a surviving canary whose pid is provably a host pid (see CANARY). */
  const killCanary = async () => {
    const main = /^main:(\d+)$/m.exec(out)?.[1];
    const canary = /^canary:(\d+)$/m.exec(out)?.[1];
    if (main === undefined || canary === undefined || Number(main) !== proc.pid || Number(canary) <= 1) return;
    try { process.kill(-Number(canary), "SIGKILL"); } catch { /* gone, or not ours */ }
    await Promise.race([stdout, timeout(1000)]);
  };
  const exited = await Promise.race([proc.exited, timeout(options.timeoutMs ?? 10_000)]);
  if (exited === "timeout") {
    proc.kill("SIGKILL"); // --die-with-parent: the namespace follows its outer bwrap
    await proc.exited;
    await killCanary();
    return { ok: false, reason: `the containment check timed out: ${bwrap} did not finish (${fix})` };
  }
  if (exited !== 0) {
    await killCanary();
    const detail = firstLine(await Promise.race([stderr, timeout(1000).then(() => "")]));
    return { ok: false, reason: `${bwrap} failed (exit ${exited})${detail ? `: ${detail}` : ""} (${fix})` };
  }
  if (await Promise.race([stdout, timeout(options.eofMs ?? 2000)]) === "timeout") {
    await killCanary();
    return { ok: false, reason: `a process detached inside ${bwrap} outlived it: no working pid namespace (${fix})` };
  }
  if (!out.split("\n").includes(CANARY_READY)) {
    return { ok: false, reason: `the containment canary did not run inside ${bwrap} (${fix})` };
  }
  return { ok: true };
}
