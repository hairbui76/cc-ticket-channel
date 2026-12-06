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

/** States in which a task runs no further instruction before a SIGKILL: stopped, traced, zombie, dead. */
const STILL_STATES = new Set(["T", "t", "Z", "X"]);

/**
 * Whether the process pid (with this start time) can no longer fork: it is gone, or every one of its threads is
 * stopped, traced, a zombie or dead. A thread whose stat cannot be read has exited.
 */
function frozen(pid: number, started: number): boolean {
  const info = procStat(pid);
  if (!info || info.started !== started) return true;
  let tasks: string[];
  try { tasks = readdirSync(`/proc/${pid}/task`); } catch { return true; }
  for (const task of tasks) {
    let state: string;
    try {
      const stat = readFileSync(`/proc/${pid}/task/${task}/stat`, "utf8");
      state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
    } catch { continue; }
    if (!STILL_STATES.has(state)) return false;
  }
  return true;
}

/** The pid of a process in its own (innermost) pid namespace, from the NSpid line of its status. */
function namespacePid(pid: number): number | undefined {
  try {
    const fields = /^NSpid:\s*(.*)$/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1].trim().split(/\s+/);
    return fields?.length ? Number(fields[fields.length - 1]) : undefined;
  } catch { return undefined; }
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

/** A lazy scan of every process's parent (read once, on first use): childrenOf's fallback. */
function parentScan(): () => Map<number, number[]> {
  let parents: Map<number, number[]> | undefined;
  return () => {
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
}

/** Tests: called by the walk right after it read a process's children (to stage a reparenting race). */
let afterChildren: ((pid: number, children: number[]) => void) | undefined;

/**
 * This process's descendants with their stat, from a walk down the parent links starting at the
 * worker itself. Only stat files are read (never another process's environment or command line; the
 * spine reads a status's NSpid line at most, ProcTree.recordSpine).
 * One walk is not a consistent snapshot: a process reparented while it runs (its parent exits after the
 * new parent's children were read and before the old parent's were) is missing from it, so the final kill
 * sweep is confirmed by another walk (ProcTree.killRemaining).
 */
function descendants(): { stats: Map<number, ProcStat>; children: Map<number, number[]> } {
  const scan = parentScan();
  const stats = new Map<number, ProcStat>();
  const children = new Map<number, number[]>();
  const queue = [process.pid];
  while (queue.length) {
    const pid = queue.shift()!;
    const found = childrenOf(pid, scan);
    afterChildren?.(pid, found);
    for (const child of found) {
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

/** Tests: the sweep interval, the log, and a hook the walk calls after reading a process's children (null clears it). */
export function configureProcTree(options: {
  scanMs?: number; log?: (message: string) => void; afterChildren?: ((pid: number, children: number[]) => void) | null;
}) {
  if (options.scanMs !== undefined && options.scanMs !== tick.ms) {
    tick.ms = options.scanMs;
    if (tick.timer) { tick.stop(); tick.start(); }
  }
  if (options.log) log = options.log;
  if (options.afterChildren !== undefined) afterChildren = options.afterChildren ?? undefined;
}

/** How long the final sweep waits (synchronously) for a SIGSTOPped root to stop (ProcTree.freezeRoot). */
const FREEZE_MS = 200;

/** How long, and how often, a just-attached root is watched so a wrapper's spine is recorded at first sight. */
const SPINE_WATCH_MS = 3000;
const SPINE_WATCH_EVERY_MS = 10;

/** A Linux process tree identified by ancestry, from a walk that starts at the worker (a child subreaper). */
export class ProcTree {
  /** The members of the last scan (pid and start time): the tree's processes as seen so far. */
  private known = new Map<number, number>();
  private members = new Map<number, ProcStat>();
  private root?: number;
  private rootStat?: ProcStat;
  /**
   * Goal 24 #41: the root is a pid-namespace wrapper (setpriv, then bwrap), from what the caller launched, never from
   * its comm: right after the spawn it is still `setpriv`, and a TERM that hits it after it exec'd bwrap and cloned
   * the namespace init (which arms its parent-death signal only later, bubblewrap #633) would let the outer die and be
   * reaped before any walk saw the init. A wrapper root never gets TERM: the final sweep freezes it, sees the init as
   * its child, and KILLs them together. The agent inside still gets its TERM.
   */
  private wrapperRoot = false;
  /**
   * The spine below a bwrap root (pid and start time, recorded once, at first sight, and kept for the life
   * of the tree; never re-derived, never by sorting): the namespace init (the root's only child, also named
   * bwrap) and the agent (the init's only child the first time it has one). attach() watches the new root
   * closely (watchSpine), so the first sight normally comes right after the spawn, before anything the agent
   * detaches can be reparented to the init. An agent that detaches within milliseconds can still beat it:
   * then the agent is the child that is pid 2 in the namespace (bwrap's init is 1 and forks the agent first;
   * no orphan can hold pid 2 while the agent lives). If even that cannot be read, all of the init's children
   * at first sight are recorded (and spared): killing the agent is worse than sparing an orphan. A recorded
   * process is never replaced: once the agent is gone the namespace dies, and no orphan inherits its place.
   */
  private spine: { init?: [number, number]; agents?: [number, number][] } = {};
  private spineWatch?: ReturnType<typeof setInterval>;
  private stopping?: Promise<void>;
  private killing?: Promise<void>;

  constructor(private readonly reportStuck: () => void = () => {}, private readonly tag: string = randomUUID()) {
    becomeSubreaper();
  }

  /** Add the session tag to the child's environment only (it is never read back from /proc). */
  env<T extends Record<string, string | undefined>>(env: T): T & Record<typeof SESSION_TAG, string> {
    return { ...env, [SESSION_TAG]: this.tag };
  }

  /**
   * Record the root's identity immediately after spawning it (it is registered as a session). wrapper: the caller
   * launched a pid-namespace wrapper (setpriv --pdeathsig KILL -- bwrap ...), whose root is exempt from TERM.
   */
  attach(pid: number | undefined, options: { wrapper?: boolean } = {}) {
    if (pid === undefined || pid === process.pid || process.platform !== "linux") return;
    registerSpawn(pid, "session");
    this.root = pid;
    this.wrapperRoot = options.wrapper === true;
    const root = procStat(pid);
    if (root) {
      this.rootStat = root;
      this.known.set(pid, root.started);
    }
    live.add(this);
    tick.start();
    this.watchSpine();
  }

  /** Look at the new root every SPINE_WATCH_EVERY_MS for up to SPINE_WATCH_MS, until its spine is recorded. */
  private watchSpine() {
    if (this.spineWatch || !childrenFiles) return;
    const until = performance.now() + SPINE_WATCH_MS;
    const look = () => {
      let more = false;
      try { more = !this.spine.agents && live.has(this) && performance.now() < until && this.lookAtSpine(); } catch { /* stop */ }
      if (!more && this.spineWatch) {
        clearInterval(this.spineWatch);
        this.spineWatch = undefined;
      }
      return more;
    };
    if (!look()) return;
    this.spineWatch = setInterval(look, SPINE_WATCH_EVERY_MS);
    this.spineWatch.unref?.();
  }

  /** One look at the root, its children and its wrapper child's children; false once the root is gone. */
  private lookAtSpine(): boolean {
    const root = this.root;
    const info = root === undefined ? undefined : procStat(root);
    if (root === undefined || !info || info.started !== this.rootStat?.started) return false;
    const stats = new Map([[root, info]]);
    const children = new Map<number, number[]>();
    const scan = parentScan();
    const add = (parent: number) => {
      const list: number[] = [];
      for (const child of childrenOf(parent, scan)) {
        const stat = procStat(child);
        if (stat?.parent !== parent) continue;
        stats.set(child, stat);
        list.push(child);
      }
      children.set(parent, list);
      return list;
    };
    for (const child of add(root)) if (stats.get(child)!.comm === WRAPPER_COMM) add(child);
    this.recordSpine(stats, children);
    return true;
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
    const previous = this.known;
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
    // A process this walk missed (reparented while it ran, see descendants) stays known while it lives with
    // the same start time, so the next walk still takes it, wherever it was reparented to. It stays a member
    // too (signalled and counted by this sweep): a live process that several walks in a row omit must not let
    // two quiet sweeps end the cleanup (killRemaining).
    for (const [pid, started] of previous) {
      if (this.known.has(pid)) continue;
      const info = procStat(pid);
      if (info?.started !== started) continue;
      this.known.set(pid, started);
      members.set(pid, info);
    }
    this.members = members;
    this.recordSpine(stats, children);
    return [...members.keys()];
  }

  /**
   * Record the spine of a bwrap root from a snapshot (comm, parent and start time; the NSpid line of a
   * status only to tell several first children apart), at first sight: the init when it is the root's only
   * wrapper child, the agent when the init first has children.
   */
  private recordSpine(stats: Map<number, ProcStat>, children: Map<number, number[]>) {
    if (this.root === undefined || this.spine.agents) return;
    const root = stats.get(this.root);
    if (root?.comm !== WRAPPER_COMM || root.started !== this.rootStat?.started) return;
    if (!this.spine.init) {
      const inits = (children.get(this.root) ?? []).filter(pid => stats.get(pid)?.comm === WRAPPER_COMM && stats.get(pid)!.started >= root.started);
      if (inits.length !== 1) return;
      this.spine.init = [inits[0], stats.get(inits[0])!.started];
    }
    const [init, initStarted] = this.spine.init;
    if (stats.get(init)?.started !== initStarted) return;
    const seen = (children.get(init) ?? []).filter(pid => (stats.get(pid)?.started ?? -1) >= initStarted);
    if (!seen.length) return;
    const second = seen.length > 1 ? seen.filter(pid => namespacePid(pid) === 2) : [];
    const agents = seen.length === 1 ? seen : second.length === 1 ? second : seen;
    this.spine.agents = agents.map(pid => [pid, stats.get(pid)!.started]);
    if (agents.length > 1) {
      log(`The namespace init (pid ${init}) had ${agents.length} children when first seen and none is provably the agent: per-ticket cleanup spares them all.`);
    }
  }

  /** The recorded spine of a bwrap root, as [pid, start time]: the namespace init, then the agent (tests). */
  spineIdentities(): [number, number][] {
    return [...(this.spine.init ? [this.spine.init] : []), ...(this.spine.agents ?? [])];
  }

  /** Whether pid (with this stat) is the recorded namespace init or agent of a bwrap root. */
  private inSpine(pid: number, info: ProcStat): boolean {
    return this.spineIdentities().some(([spinePid, started]) => spinePid === pid && started === info.started);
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
      if (signal === "SIGTERM" && (info.comm === TERM_EXEMPT_COMM || (this.wrapperRoot && pid === this.root && info.started === this.rootStat?.started))) continue;
      // A PID from the scan may have been recycled before we get to it.
      if (procStat(pid)?.started !== info.started) continue;
      try { process.kill(pid, signal); } catch { /* exited or not signalable */ }
    }
    return members.size;
  }

  /** Send TERM (not to bwrap, see TERM_EXEMPT_COMM, nor to a wrapper root), allow the grace period, then KILL and rescan any remaining members. */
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

  /**
   * Goal 24 #41: before the final KILL sweep of a stop or cleanup, SIGSTOP the root and wait (FREEZE_MS at most) until
   * it is stopped (polled synchronously, so an exit handler's cleanup still kills), so it can no longer fork or clone. A bwrap root clones its namespace init during its setup, and
   * that init arms its own parent-death signal only after bwrap's setup gate (bubblewrap #633): an init cloned after
   * the last snapshot and before the KILL of the outer bwrap would be reparented to the worker once the outer is
   * reaped, where no tree can prove it its own, and would block forever (outer killed before the gate) or run the
   * command on (after it). A stopped root clones nothing more, so the sweep's walk sees every child it has (the init
   * included, still its child) and kills them with it. The root is the worker's own child, checked by start time and
   * signalled synchronously: Bun reaps it only on the event loop, so its pid cannot be reused in between. Never
   * called for per-ticket cleanup (the root stays). A root that does not stop in time (uninterruptible sleep) is
   * logged and swept as before.
   */
  private freezeRoot() {
    const root = this.root;
    const started = this.rootStat?.started;
    if (root === undefined || started === undefined || process.platform !== "linux") return;
    const info = procStat(root);
    if (!info || info.started !== started || info.state === "Z" || info.state === "X") return;
    try { process.kill(root, "SIGSTOP"); } catch { return; } // exited meanwhile
    // Synchronous on purpose: the first KILL sweep must still run when cleanup() is called from an exit handler
    // (ts/acp-client.ts), where no await ever resumes. A root normally stops within a millisecond.
    const tick = new Int32Array(new SharedArrayBuffer(4));
    const deadline = performance.now() + FREEZE_MS;
    while (!frozen(root, started)) {
      if (performance.now() >= deadline) {
        log(`The session root (pid ${root}) did not stop within ${FREEZE_MS} ms of SIGSTOP; the final sweep goes on without it.`);
        return;
      }
      Atomics.wait(tick, 0, 0, 1);
    }
  }

  /**
   * KILL every live member and re-scan for forks that happened during the grace period or while sending
   * signals, until a sweep that finds nothing is confirmed by another full sweep that finds nothing: a
   * process reparented while a sweep ran (to the namespace init or the worker) is missed by that sweep's walk
   * only (see descendants), so it is always seen by the next one; and a process the tree saw before stays a
   * member (signalled) while it lives with the same start time, even when walks omit it (ProcTree.update).
   * Members still found after 500 ms are reported stuck.
   */
  private async killRemaining(includeRoot: boolean) {
    if (includeRoot) try { this.freezeRoot(); } catch { /* swept as before */ }
    const deadline = performance.now() + 500;
    try {
      for (let quiet = 0; quiet < 2;) {
        if (!this.signalTree("SIGKILL", includeRoot)) {
          quiet++;
          continue;
        }
        quiet = 0;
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
