import { dlopen, FFIType, ptr } from "bun:ffi";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const SESSION_TAG = "CLAUDE_WORKER_SESSION_TAG";
/**
 * The TERM phase skips processes with this comm: a bubblewrap sandbox (ts/claude-sandbox.ts) runs
 * with --die-with-parent, so a TERM to its outer process kills the whole sandbox at once (its pid
 * namespace init dies, the kernel SIGKILLs the rest) and the session never gets its grace. The
 * session inside gets the TERM instead; when it exits, bwrap follows. The KILL sweep still kills bwrap.
 */
const TERM_EXEMPT_COMM = "bwrap";
/**
 * A root with this comm is a pid-namespace wrapper (ts/session-pidns.ts, or the Claude sandbox): per-ticket
 * cleanup (cleanDescendants) spares its spine, see ProcTree.spine.
 */
const WRAPPER_COMM = "bwrap";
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
 * init, so the ancestry walk from the worker still finds it. A tree takes such a process only with
 * proof (it saw it in the tree before, or it is still in the root's session; ProcTree.update), and
 * the sweep reaps every adopted zombie. On failure it logs once and the walk goes on without it: an
 * escaped process is then found only while an ancestor in the tree lives.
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

// ---------------------------------------------------------------- what the worker spawned

/** A session (a ProcTree root) or a helper the worker runs itself, such as `agy usage`. */
export type SpawnKind = "session" | "helper";
/** Every process the worker spawned (pid, kind and start time; undefined when it could not be read). */
const spawned = new Map<number, { kind: SpawnKind; started: number | undefined }>();

/**
 * Record a process the worker just spawned, synchronously after the spawn call (before any scan can
 * run). It is never adopted by a session's tree, and its zombie is never reaped here: Bun collects it.
 * A spawnSync child needs no entry (no scan runs while it lives).
 */
export function registerSpawn(pid: number | undefined, kind: SpawnKind) {
  if (pid === undefined || pid === process.pid || process.platform !== "linux") return;
  spawned.set(pid, { kind, started: procStat(pid)?.started });
  tick.start();
}

/** The kind a live process was registered with (undefined for one the worker did not spawn). */
export function registeredKind(pid: number): SpawnKind | undefined {
  const entry = spawned.get(pid);
  return entry && (entry.started === undefined || procStat(pid)?.started === entry.started) ? entry.kind : undefined;
}

const isRegistered = (pid: number, info: ProcStat) => {
  const entry = spawned.get(pid);
  return entry !== undefined && (entry.started === undefined || entry.started === info.started);
};

/** The pids this process holds a pidfd for: Bun opens one for every child it spawns and waits on it. */
function pidfdPids(): Set<number> {
  const pids = new Set<number>();
  let fds: string[];
  try { fds = readdirSync("/proc/self/fd"); } catch { return pids; }
  for (const fd of fds) {
    try {
      if (!readlinkSync(`/proc/self/fd/${fd}`).includes("pidfd")) continue;
      const pid = /^Pid:\s*(\d+)/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, "utf8"))?.[1];
      if (pid) pids.add(Number(pid));
    } catch { /* closed meanwhile */ }
  }
  return pids;
}

// ---------------------------------------------------------------- the sweep

/** Live trees of this process. */
const live = new Set<ProcTree>();
/** The processes left alone (pid:start time), logged once each. */
const loggedAlone = new Set<string>();
let log = (message: string) => console.error(`[proc-tree] ${message}`);

/**
 * One scan of the worker's descendants: every live tree records its members (so a process it saw stays
 * its own once the worker adopts it), every zombie child of the worker that Bun did not spawn is
 * reaped, and an adopted process no tree can prove its own is left alone (logged once).
 */
function sweep(): { stats: Map<number, ProcStat>; children: Map<number, number[]> } {
  const snapshot = descendants();
  const owned = new Set<number>();
  for (const tree of live) for (const pid of tree.update(snapshot)) owned.add(pid);
  let buns: Set<number> | undefined;
  const isBuns = (pid: number, info: ProcStat) => isRegistered(pid, info) || (buns ??= pidfdPids()).has(pid);
  let adopted = 0;
  for (const pid of snapshot.children.get(process.pid) ?? []) {
    const info = snapshot.stats.get(pid)!;
    if (isBuns(pid, info)) continue;
    if (info.state === "Z" || info.state === "X") {
      // An adopted zombie: only the worker can collect it, and taking its status disturbs nobody.
      try { loadLibc()?.waitpid(pid, null, WNOHANG); } catch { /* already collected */ }
      continue;
    }
    adopted++;
    const key = `${pid}:${info.started}`;
    if (!owned.has(pid) && !loggedAlone.has(key)) {
      loggedAlone.add(key);
      log(`Leaving pid ${pid} (${info.comm}) alone: the worker adopted it, but it cannot be attributed to a session.`);
    }
  }
  for (const [pid, entry] of spawned) {
    const now = procStat(pid);
    if (!now || (entry.started !== undefined && now.started !== entry.started)) spawned.delete(pid);
  }
  for (const key of loggedAlone) {
    const [pid, started] = key.split(":").map(Number);
    if (procStat(pid)?.started !== started) loggedAlone.delete(key);
  }
  if (!live.size && !adopted) tick.stop();
  return snapshot;
}

/**
 * The periodic sweep: while a session runs (and while the worker still has adopted processes), so a
 * process a session detaches is seen in its tree before its parent exits, and adopted zombies are
 * collected even when no cancel follows.
 */
const tick = {
  timer: undefined as ReturnType<typeof setInterval> | undefined,
  ms: 1000,
  start() {
    if (this.timer || process.platform !== "linux") return;
    this.timer = setInterval(() => { try { sweep(); } catch { /* the next tick tries again */ } }, this.ms);
    this.timer.unref?.();
  },
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  },
};

/** Tests: the sweep interval and the log. */
export function configureProcTree(options: { scanMs?: number; log?: (message: string) => void }) {
  if (options.scanMs !== undefined && options.scanMs !== tick.ms) {
    tick.ms = options.scanMs;
    if (tick.timer) { tick.stop(); tick.start(); }
  }
  if (options.log) log = options.log;
}

/** A Linux process tree identified by ancestry, from a walk that starts at the worker (a child subreaper). */
export class ProcTree {
  /** The members of the last scan (pid and start time): the tree's processes as seen so far. */
  private known = new Map<number, number>();
  private members = new Map<number, ProcStat>();
  private root?: number;
  private rootStat?: ProcStat;
  /**
   * The spine below a bwrap root (pid and start time, each recorded once, the first time a sweep finds it):
   * the namespace init (the root's earliest child, also named bwrap) and the agent (the init's earliest
   * child). Orphans in the namespace are reparented to the init later, so they never come first. A recorded
   * process is never replaced: once the agent is gone the namespace dies, and no orphan inherits its place.
   */
  private spine: { init?: [number, number]; agent?: [number, number] } = {};
  private stopping?: Promise<void>;
  private killing?: Promise<void>;

  constructor(private readonly reportStuck: () => void = () => {}, private readonly tag: string = randomUUID()) {
    becomeSubreaper();
  }

  /** Add the session tag to the child's environment only (it is never read back from /proc). */
  env<T extends Record<string, string | undefined>>(env: T): T & Record<typeof SESSION_TAG, string> {
    return { ...env, [SESSION_TAG]: this.tag };
  }

  /** Record the root's identity immediately after spawning it (it is registered as a session). */
  attach(pid: number | undefined) {
    if (pid === undefined || pid === process.pid || process.platform !== "linux") return;
    registerSpawn(pid, "session");
    this.root = pid;
    const root = procStat(pid);
    if (root) {
      this.rootStat = root;
      this.known.set(pid, root.started);
    }
    live.add(this);
    tick.start();
  }

  /**
   * Whether pid, a process the worker adopted that this tree has not seen, provably belongs to it: it
   * is in the session the root created (the root is a session leader) while the root still holds its
   * pid. The kernel never reuses a pid that is still a session id, so only the root's descendants can
   * be in that session. A process that left the session before any scan saw it is no tree's.
   */
  private provable(pid: number, info: ProcStat): boolean {
    const root = this.rootStat;
    if (!root || this.root === undefined || root.session !== this.root) return false;
    if (info.session !== this.root || info.started < root.started || pid === this.root) return false;
    // Read after the candidate: the root held its pid all along.
    return procStat(this.root)?.started === root.started;
  }

  /** Compute this tree's members from a sweep's snapshot (zombies included); returns their pids. */
  update({ stats, children }: { stats: Map<number, ProcStat>; children: Map<number, number[]> }): number[] {
    const members = new Map<number, ProcStat>();
    // The processes seen in this tree before (the root first): still the same process, wherever they are now.
    for (const [pid, started] of this.known) {
      const info = stats.get(pid);
      if (info?.started === started) members.set(pid, info);
    }
    // Processes the worker adopted (a subreaper) that the tree never saw: only with proof.
    for (const pid of children.get(process.pid) ?? []) {
      const info = stats.get(pid)!;
      if (!members.has(pid) && !isRegistered(pid, info) && this.provable(pid, info)) members.set(pid, info);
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
    this.members = members;
    this.recordSpine(members);
    return [...members.keys()];
  }

  /** Record the spine of a bwrap root from the members' stat (comm, parent and start time only). */
  private recordSpine(members: Map<number, ProcStat>) {
    if (this.root === undefined || this.spine.agent) return;
    if (members.get(this.root)?.comm !== WRAPPER_COMM) return;
    const earliestChild = (parent: number, comm?: string): [number, number] | undefined => {
      let found: [number, number] | undefined;
      for (const [pid, info] of members) {
        if (info.parent !== parent || (comm !== undefined && info.comm !== comm)) continue;
        if (!found || info.started < found[1] || (info.started === found[1] && pid < found[0])) found = [pid, info.started];
      }
      return found;
    };
    this.spine.init ??= earliestChild(this.root, WRAPPER_COMM);
    if (this.spine.init && members.get(this.spine.init[0])?.started === this.spine.init[1]) {
      this.spine.agent = earliestChild(this.spine.init[0]);
    }
  }

  /** Whether pid (with this stat) is the recorded namespace init or agent of a bwrap root. */
  private inSpine(pid: number, info: ProcStat): boolean {
    return [this.spine.init, this.spine.agent].some(entry => entry?.[0] === pid && entry[1] === info.started);
  }

  /**
   * Sweep now: the tree records what runs in it at this moment. A worker calls it when it knows the
   * root is alive (a session reporting a turn), so a process the turn left behind stays provably the
   * session's after the root exits, even when no periodic sweep ran in between.
   */
  observe() {
    if (process.platform === "linux" && live.has(this)) sweep();
  }

  /** The live members after a fresh sweep (zombies are not signalled; the sweep reaps adopted ones). */
  private scan(includeRoot = true): Map<number, ProcStat> {
    const snapshot = sweep();
    if (!live.has(this)) this.update(snapshot); // a tree that has finished is not swept
    const members = new Map([...this.members].filter(([, info]) => info.state !== "Z" && info.state !== "X"));
    if (!includeRoot && this.root !== undefined) {
      // Per-ticket cleanup: the agent stays, and with it a bwrap root's namespace init and agent.
      members.delete(this.root);
      for (const [pid, info] of members) if (this.inSpine(pid, info)) members.delete(pid);
    }
    return members;
  }

  private signalTree(signal: "SIGTERM" | "SIGKILL", includeRoot: boolean): number {
    const members = this.scan(includeRoot);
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

  /**
   * Sweep descendants after a cooperative cancellation, preserving the persistent agent: the root, and for
   * a bwrap root (ts/session-pidns.ts) its spine, the namespace init and the agent. Everything else in the
   * tree, including a process detached inside the namespace (reparented to its init), gets TERM, then KILL.
   */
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
    // The leader can exit promptly while another member is still using its grace period: wait for the members
    // until the deadline, but no longer than they live (a bwrap root's namespace init outlives the outer bwrap by
    // a moment: it is being killed, and must not hold the stop for the whole grace).
    while (performance.now() < deadline && this.scan().size) await sleep(Math.min(50, Math.max(0, deadline - performance.now())));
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
