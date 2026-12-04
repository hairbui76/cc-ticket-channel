import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const SESSION_TAG = "CLAUDE_WORKER_SESSION_TAG";
/**
 * The TERM phase skips processes with this comm: a bubblewrap sandbox (ts/claude-sandbox.ts) runs
 * with --die-with-parent, so a TERM to its outer process kills the whole sandbox at once (its pid
 * namespace init dies, the kernel SIGKILLs the rest) and the session never gets its grace. The
 * session inside gets the TERM instead; when it exits, bwrap follows. The KILL sweep still kills bwrap.
 */
const TERM_EXEMPT_COMM = "bwrap";
type ProcStat = { parent: number; started: number; state: string; comm: string };

function procStat(pid: number): ProcStat | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The comm field can contain spaces and closing parentheses.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return { state: fields[0], parent: Number(fields[1]), started: Number(fields[19]),
      comm: stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")")) };
  } catch { return undefined; } // The process exited or its proc entry is inaccessible.
}

/** A Linux process tree identified by ancestry and a unique marker inherited at spawn. */
export class ProcTree {
  private known = new Map<number, number>();
  private readonly marker: Buffer;
  private readonly uid = process.geteuid?.();
  private root?: number;
  private stopping?: Promise<void>;
  private killing?: Promise<void>;

  constructor(private readonly reportStuck: () => void = () => {}, private readonly tag: string = randomUUID()) {
    this.marker = Buffer.from(`\0${SESSION_TAG}=${tag}\0`);
  }

  /** Add the marker to the child's environment only. */
  env<T extends Record<string, string | undefined>>(env: T): T & Record<typeof SESSION_TAG, string> {
    return { ...env, [SESSION_TAG]: this.tag };
  }

  /** Record the root's identity immediately after spawning it. */
  attach(pid: number | undefined) {
    if (pid === undefined || pid === process.pid || process.platform !== "linux") return;
    this.root = pid;
    const root = procStat(pid);
    if (root) this.known.set(pid, root.started);
  }

  private tagged(pid: number): boolean {
    try {
      const dir = `/proc/${pid}`;
      if (statSync(dir).uid !== this.uid) return false;
      const env = readFileSync(`${dir}/environ`);
      const marker = this.marker.subarray(1);
      return env.subarray(0, marker.length).equals(marker) || env.includes(this.marker);
    } catch { return false; }
  }

  private members(includeRoot = true): Map<number, ProcStat> {
    const processes = new Map<number, ProcStat>();
    const children = new Map<number, number[]>();
    const members = new Map<number, ProcStat>();
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number(name);
      if (pid === process.pid) continue;
      const info = procStat(pid);
      if (!info) continue;
      processes.set(pid, info);
      const siblings = children.get(info.parent);
      if (siblings) siblings.push(pid);
      else children.set(info.parent, [pid]);
      // A tagged process may have been reparented before the first scan. Keep identities of
      // processes we find so later scans still reach them if they exec with a scrubbed environment.
      if (this.known.get(pid) === info.started || (this.tagged(pid) && procStat(pid)?.started === info.started)) {
        members.set(pid, info);
      }
    }
    for (const [pid, parent] of members) {
      for (const child of children.get(pid) ?? []) {
        const info = processes.get(child)!;
        if (!members.has(child) && info.started >= parent.started) members.set(child, info);
      }
    }
    this.known = new Map(Array.from(members, ([pid, info]) => [pid, info.started]));
    for (const [pid, info] of members) if (info.state === "Z" || info.state === "X") members.delete(pid);
    if (!includeRoot && this.root !== undefined) members.delete(this.root);
    return members;
  }

  private signalTree(signal: "SIGTERM" | "SIGKILL", includeRoot: boolean): number {
    const members = this.members(includeRoot);
    for (const [pid, info] of members) {
      if (signal === "SIGTERM" && info.comm === TERM_EXEMPT_COMM) continue;
      // A PID from the scan may have been recycled before we get to it.
      if (procStat(pid)?.started !== info.started) continue;
      try { process.kill(pid, signal); } catch { /* exited or not signalable */ }
    }
    return members.size;
  }

  /** Send TERM (not to bwrap, see TERM_EXEMPT_COMM), allow the grace period, then KILL and rescan any remaining members. */
  stop(graceMs: number, exited: Promise<unknown>): Promise<void> {
    return this.stopping ??= this.killing ?? this.terminate(graceMs, exited);
  }

  /** Clean up after the leader exits, or wait for a stop already in progress. */
  cleanup(): Promise<void> {
    return this.stopping ?? (this.killing ??= this.killRemaining(true));
  }

  /** Sweep descendants after a cooperative cancellation, preserving the persistent agent. */
  async cleanDescendants(graceMs: number): Promise<void> {
    if (process.platform !== "linux") return;
    if (this.stopping || this.killing) return this.cleanup();
    if (this.signalTree("SIGTERM", false)) await sleep(graceMs);
    await this.killRemaining(false);
  }

  private async terminate(graceMs: number, exited: Promise<unknown>) {
    this.signalTree("SIGTERM", true);
    const deadline = performance.now() + graceMs;
    const timer = new AbortController();
    await Promise.race([exited, sleep(graceMs, undefined, { signal: timer.signal }).catch(() => {})]);
    timer.abort();
    // The leader can exit promptly while another member is still using its grace period.
    if (performance.now() < deadline && this.members().size) await sleep(Math.max(0, deadline - performance.now()));
    await this.killRemaining(true);
  }

  private async killRemaining(includeRoot: boolean) {
    const deadline = performance.now() + 500;
    // Re-scan for forks that happened during the grace period or while sending signals.
    while (this.signalTree("SIGKILL", includeRoot)) {
      if (performance.now() >= deadline) {
        this.reportStuck();
        return;
      }
      await sleep(25);
    }
  }
}
