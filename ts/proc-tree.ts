import { dlopen, FFIType, ptr } from "bun:ffi";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const SESSION_TAG = "CLAUDE_WORKER_SESSION_TAG";
/**
 * The TERM phase skips processes with this comm: a bubblewrap sandbox (ts/claude-sandbox.ts) runs
 * with --die-with-parent, so a TERM to its outer process kills the whole sandbox at once (its pid
 * namespace init dies, the kernel SIGKILLs the rest) and the session never gets its grace. The
 * session inside gets the TERM instead; when it exits, bwrap follows. The KILL sweep still kills bwrap.
 */
const TERM_EXEMPT_COMM = "bwrap";
type ProcStat = { parent: number; group: number; session: number; started: number; state: string; comm: string };

function procStat(pid: number): ProcStat | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The comm field can contain spaces and closing parentheses.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return { state: fields[0], parent: Number(fields[1]), group: Number(fields[2]), session: Number(fields[3]),
      started: Number(fields[19]), comm: stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")")) };
  } catch { return undefined; } // The process exited or its proc entry is inaccessible.
}

// ---------------------------------------------------------------- the child subreaper

const PR_SET_CHILD_SUBREAPER = 36;
const PR_GET_CHILD_SUBREAPER = 37;
const WNOHANG = 1;
type Libc = {
  prctl: (option: number, arg2: bigint | number, arg3: bigint, arg4: bigint, arg5: bigint) => number;
  waitpid: (pid: number, status: null, options: number) => number;
};
let libc: Libc | null | undefined;
function loadLibc(): Libc | null {
  if (libc !== undefined) return libc;
  try {
    const lib = dlopen("libc.so.6", {
      prctl: { args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64], returns: FFIType.i32 },
      waitpid: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    });
    libc = lib.symbols as unknown as Libc;
  } catch { libc = null; }
  return libc;
}

let subreaper: boolean | undefined;

/**
 * Make this process a child subreaper (prctl PR_SET_CHILD_SUBREAPER through libc, once): a process a
 * session detaches with setsid, nohup or a double fork is then reparented to the worker instead of
 * init, so the ancestry walk from the worker still finds it. On failure it logs once and the walk
 * goes on without it: an escaped process is then found only while an ancestor in the tree lives.
 */
export function becomeSubreaper(log: (message: string) => void = message => console.error(`[proc-tree] ${message}`)): boolean {
  if (subreaper !== undefined) return subreaper;
  if (process.platform !== "linux") return subreaper = false;
  const lib = loadLibc();
  try { subreaper = lib !== null && lib.prctl(PR_SET_CHILD_SUBREAPER, 1n, 0n, 0n, 0n) === 0; } catch { subreaper = false; }
  if (!subreaper) log("Cannot make this process a child subreaper (prctl PR_SET_CHILD_SUBREAPER); processes a session detaches are found only while their parents live.");
  return subreaper;
}

/** Whether the kernel has this process as a child subreaper (PR_GET_CHILD_SUBREAPER). */
export function isSubreaper(): boolean {
  const lib = process.platform === "linux" ? loadLibc() : null;
  if (!lib) return false;
  const value = new Int32Array(1);
  try { return lib.prctl(PR_GET_CHILD_SUBREAPER, BigInt(ptr(value)), 0n, 0n, 0n) === 0 && value[0] === 1; }
  catch { return false; }
}

// ---------------------------------------------------------------- the ancestry walk

const childrenFiles = process.platform === "linux" && existsSync(`/proc/${process.pid}/task/${process.pid}/children`);

/** The children of pid: from /proc/<pid>/task/<tid>/children, or a scan of the parents in /proc/<n>/stat. */
function childrenOf(pid: number, scan: () => Map<number, number[]>): number[] {
  if (!childrenFiles) return scan().get(pid) ?? [];
  let tasks: string[];
  try { tasks = readdirSync(`/proc/${pid}/task`); } catch { return []; }
  const children: number[] = [];
  for (const task of tasks) {
    try {
      for (const child of readFileSync(`/proc/${pid}/task/${task}/children`, "utf8").split(" ")) if (child.trim()) children.push(Number(child));
    } catch { /* the task exited */ }
  }
  return children;
}

/**
 * This process's descendants with their stat, from a walk down the parent links starting at the
 * worker itself. Only stat files are read (never another process's environment or command line).
 */
function descendants(): { stats: Map<number, ProcStat>; children: Map<number, number[]> } {
  let parents: Map<number, number[]> | undefined;
  const scan = () => {
    if (parents) return parents;
    parents = new Map();
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      const info = procStat(Number(name));
      if (!info) continue;
      const list = parents.get(info.parent);
      if (list) list.push(Number(name)); else parents.set(info.parent, [Number(name)]);
    }
    return parents;
  };
  const stats = new Map<number, ProcStat>();
  const children = new Map<number, number[]>();
  const queue = [process.pid];
  while (queue.length) {
    const pid = queue.shift()!;
    for (const child of childrenOf(pid, scan)) {
      if (stats.has(child) || child === process.pid) continue;
      const info = procStat(child);
      if (!info || info.parent !== pid) continue;
      stats.set(child, info);
      const list = children.get(pid);
      if (list) list.push(child); else children.set(pid, [child]);
      queue.push(child);
    }
  }
  return { stats, children };
}

const ownSession = () => procStat(process.pid)?.session;
/** Live trees of this process: an orphan another tree owns is never taken. */
const live = new Set<ProcTree>();
/** Processes seen below another parent (pid and start time): if they end up as our zombies, they are not Bun's. */
const seenNested = new Map<number, number>();

/** A Linux process tree identified by ancestry, from a walk that starts at the worker (a child subreaper). */
export class ProcTree {
  private known = new Map<number, number>();
  private root?: number;
  private rootStat?: ProcStat;
  private stopping?: Promise<void>;
  private killing?: Promise<void>;

  constructor(private readonly reportStuck: () => void = () => {}, private readonly tag: string = randomUUID()) {
    becomeSubreaper();
  }

  /** Add the session tag to the child's environment only (it is never read back from /proc). */
  env<T extends Record<string, string | undefined>>(env: T): T & Record<typeof SESSION_TAG, string> {
    return { ...env, [SESSION_TAG]: this.tag };
  }

  /** Record the root's identity immediately after spawning it. */
  attach(pid: number | undefined) {
    if (pid === undefined || pid === process.pid || process.platform !== "linux") return;
    this.root = pid;
    const root = procStat(pid);
    if (root) {
      this.rootStat = root;
      this.known.set(pid, root.started);
    }
    live.add(this);
  }

  /** Whether this tree owns pid (a process the worker adopted as a child subreaper). */
  private claims(pid: number, info: ProcStat, worker: number | undefined): boolean {
    const root = this.rootStat;
    if (!root || info.started < root.started) return false;
    // A child the worker spawned in its own session is no session's (every root is detached).
    if (info.session === worker) return false;
    const others = [...live].filter(tree => tree !== this && tree.rootStat);
    if (others.some(tree => tree.known.get(pid) === info.started)) return false;
    if (info.session === root.session || info.group === root.group) return true;
    if (others.some(tree => info.session === tree.rootStat!.session || info.group === tree.rootStat!.group)) return false;
    // A process that left its session and process group at once: nothing ties it to one tree. Every
    // live tree started before it may take it.
    return true;
  }

  private members(includeRoot = true): Map<number, ProcStat> {
    const { stats, children } = descendants();
    const worker = ownSession();
    for (const [pid, info] of stats) if (info.parent !== process.pid) seenNested.set(pid, info.started);
    const members = new Map<number, ProcStat>();
    for (const [pid, started] of this.known) {
      const info = stats.get(pid);
      if (info?.started === started) members.set(pid, info);
    }
    // Orphans reparented to the worker.
    for (const pid of children.get(process.pid) ?? []) {
      const info = stats.get(pid)!;
      if (!members.has(pid) && ![...live].some(tree => tree.root === pid) && this.claims(pid, info, worker)) members.set(pid, info);
    }
    const queue = [...members.keys()];
    while (queue.length) {
      const pid = queue.shift()!;
      const parent = members.get(pid)!;
      for (const child of children.get(pid) ?? []) {
        const info = stats.get(child)!;
        if (!members.has(child) && info.started >= parent.started) {
          members.set(child, info);
          queue.push(child);
        }
      }
    }
    this.known = new Map(Array.from(members, ([pid, info]) => [pid, info.started]));
    for (const [pid, info] of members) {
      if (info.state !== "Z" && info.state !== "X") continue;
      members.delete(pid);
      if (info.parent === process.pid) this.reap(pid, info, worker);
    }
    for (const pid of seenNested.keys()) if (!stats.has(pid)) seenNested.delete(pid);
    if (!includeRoot && this.root !== undefined) members.delete(this.root);
    return members;
  }

  /**
   * Collect an adopted zombie, but never one Bun may have spawned: Bun's children are session leaders
   * (detached) or in the worker's session, and taking their exit status would make Bun throw ECHILD.
   * A session leader that was never seen below another parent stays a zombie until the worker exits.
   */
  private reap(pid: number, info: ProcStat, worker: number | undefined) {
    if ([...live].some(tree => tree.root === pid)) return;
    const notBuns = (info.session !== pid && info.session !== worker) || seenNested.get(pid) === info.started;
    if (!notBuns) return;
    try { loadLibc()?.waitpid(pid, null, WNOHANG); } catch { /* not ours to collect */ }
    seenNested.delete(pid);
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
    try {
      // Re-scan for forks that happened during the grace period or while sending signals.
      while (this.signalTree("SIGKILL", includeRoot)) {
        if (performance.now() >= deadline) {
          this.reportStuck();
          return;
        }
        await sleep(25);
      }
    } finally {
      if (includeRoot) live.delete(this);
    }
  }
}
