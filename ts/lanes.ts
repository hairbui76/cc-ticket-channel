// Ticket lanes: how one worker runs several of its tickets at once (TICKET_PARALLEL), shared by the
// Claude and Codex adapters. This module decides which queued ticket starts and when; an adapter
// claims and runs it.
//
//  - LaneScheduler: the queue. One claim at a time; a ticket that may not start yet stays queued and is
//    looked at again when a ticket ends, when one is assigned (a released dependency arrives that way
//    too) and every 30 seconds.
//  - resourceGuard: memory, load and quota for the second and further tickets.
//  - StartBreaker: stops claiming when agent processes die at start, and tries one ticket now and then.
//
// With one lane the scheduler takes the tickets strictly in the order they came, without a guard and
// without asking the broker anything but claim_task.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import { dirname } from "node:path";
import { overlappingPaths } from "./leases";

export const MAX_PARALLEL = 4;
export const DEFAULT_MIN_FREE_MB = 3000;
/** A quota window at this percentage or more holds back the second and further tickets. */
export const GUARD_QUOTA_PERCENT = 85;
/** How often a held-back ticket is looked at again, whatever else happens. */
export const RECHECK_MS = 30_000;
/** The least time between two starts while a ticket runs, so that memory and load readings catch up. */
export const START_SPACING_MS = 10_000;
/** A ticket whose agent process ended this soon without output died at start. */
export const START_FAILURE_MS = 15_000;
export const START_FAILURES = 3;
/** How often a blocked worker tries one ticket. */
export const RETRY_MS = 5 * 60_000;
/** list_tasks pages (of 100) read at most to find the queued tickets. */
const MAX_PAGES = 10;

export type LaneSettings = {
  /** How many tickets may run at once (1..MAX_PARALLEL). */
  parallel: number;
  /** The free memory (MB) the second and further tickets need. */
  minFreeMb: number;
  /** The least time between two starts (ms); the tests shorten it. */
  startSpacing: number;
};

/** The lane settings of --parallel / TICKET_PARALLEL and TICKET_PARALLEL_MIN_FREE_MB. */
export function laneSettings(parallel: string | undefined, env: Record<string, string | undefined>): LaneSettings {
  const lanes = parallel || "1";
  if (!/^[1-4]$/.test(lanes)) throw new Error(`Expected --parallel (TICKET_PARALLEL) between 1 and ${MAX_PARALLEL}`);
  const minFree = env.TICKET_PARALLEL_MIN_FREE_MB || String(DEFAULT_MIN_FREE_MB);
  if (!/^\d{1,8}$/.test(minFree)) throw new Error("TICKET_PARALLEL_MIN_FREE_MB must be a whole number of megabytes");
  const spacing = env.TICKET_PARALLEL_START_SPACING_MS || String(START_SPACING_MS);
  if (!/^\d{1,6}$/.test(spacing)) throw new Error("TICKET_PARALLEL_START_SPACING_MS must be a whole number of milliseconds");
  return { parallel: Number(lanes), minFreeMb: Number(minFree), startSpacing: Number(spacing) };
}

// ---------- the guard ----------

export type Readings = { freeMb: () => number | undefined; load: () => number; cpus: () => number };

/** MemAvailable in MB; undefined where /proc/meminfo does not tell. */
function memAvailableMb(): number | undefined {
  try {
    const match = /^MemAvailable:\s+(\d+) kB$/m.exec(readFileSync("/proc/meminfo", "utf8"));
    return match ? Number(match[1]) / 1024 : undefined;
  } catch { return undefined; }
}

/** This machine's readings. The process tests replace them. */
export const machine: Readings = { freeMb: memAvailableMb, load: () => loadavg()[0]!, cpus: availableParallelism };

type QuotaWindow = { id: string; label: string; used_percent: number; resets_at?: string | null };

/**
 * Why no further ticket may start beside a running one, or undefined. An unreadable memory figure holds
 * back: the guard never guesses. A window whose reset time has passed no longer counts.
 */
export function resourceGuard(minFreeMb: number, windows: readonly QuotaWindow[], readings: Readings = machine, now = Date.now()): string | undefined {
  const free = readings.freeMb();
  if (free === undefined) return "the free memory is unknown";
  if (free < minFreeMb) return `less than ${minFreeMb} MB of memory is free`;
  const limit = readings.cpus() * 1.5;
  if (!(readings.load() < limit)) return `the 1-minute load is not below ${limit}`;
  const full = windows.find(window => window.used_percent >= GUARD_QUOTA_PERCENT && !/fable/i.test(`${window.id} ${window.label}`)
    && !(window.resets_at && Date.parse(window.resets_at) <= now));
  if (full) return `the ${full.label} quota window is at ${GUARD_QUOTA_PERCENT}% or more`;
  return undefined;
}

// ---------- the circuit breaker ----------

/** How a ticket's agent process ended. A ticket that was stopped says nothing and is not told to the breaker. */
export type StartOutcome = { ms: number; output: boolean; detail?: string };

/** What the breaker knows, for a worker process that does not outlive its agent's. */
export type BreakerState = { failures: number; nextTry: number; message: string | null };
export type BreakerStore = { load: () => unknown; save: (state: BreakerState) => void };

/** The breaker's state in a file, which exists only while there is something to remember. Best effort. */
export const breakerFile = (path: string): BreakerStore => ({
  load: () => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; } },
  save: state => {
    try {
      if (!state.failures && state.message === null) return rmSync(path, { force: true });
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, JSON.stringify(state), { mode: 0o600 });
    } catch { /* then the next process starts counting anew */ }
  },
});

/**
 * Three tickets in a row whose agent process ended within 15 s without any output open the breaker: the
 * worker reports itself blocked and tries one ticket every 5 minutes. The first output of any ticket closes it.
 * The broker assigns nothing to a blocked worker. So when a try is due and no ticket is queued for it, the report
 * is taken back (rest) and the next assignment is the try.
 */
export class StartBreaker {
  private failures = 0;
  private nextTry = 0;
  private blocked: string | null = null;
  /** The worker is reported as blocked: open, and not resting. */
  private reported = false;

  /**
   * changed: the blocked message, or null to take it back (open tells whether the worker works again or only
   * rests). store: where the state outlives the process; changed is not called for what it held before announce().
   */
  constructor(private readonly changed: (message: string | null) => void, private readonly now: () => number = Date.now,
              private readonly store?: BreakerStore) {
    const state = store?.load() as Partial<BreakerState> | null | undefined;
    if (typeof state !== "object" || state === null || !Number.isSafeInteger(state.failures) || !Number.isFinite(state.nextTry)) return;
    this.failures = Math.min(Math.max(state.failures!, 0), START_FAILURES - 1);
    if (typeof state.message !== "string") return;
    this.blocked = state.message;
    this.nextTry = Math.min(state.nextTry!, now() + RETRY_MS);
    this.reported = this.nextTry > now();
  }

  /** Reports what the store held. */
  announce(): void { if (this.reported) this.changed(this.blocked); }

  get open(): boolean { return this.blocked !== null; }

  private save(): void { this.store?.save({ failures: this.failures, nextTry: this.nextTry, message: this.blocked }); }

  /** Milliseconds until a ticket may start: 0 while closed or when a try is due. */
  wait(): number { return this.open ? Math.max(0, this.nextTry - this.now()) : 0; }

  /** A ticket starts: while open it is the one try of this period. */
  trying(): void {
    if (!this.open) return;
    this.nextTry = this.now() + RETRY_MS;
    this.save();
  }

  /** A try is due and no ticket is there for it. */
  rest(): void {
    if (!this.reported) return;
    this.reported = false;
    this.changed(null);
  }

  /** A ticket's agent process produced its first output (told once per ticket: an older ticket that goes on proves nothing). */
  worked(): void {
    if (!this.failures && !this.open) return;
    const opened = this.open;
    this.failures = 0;
    this.blocked = null;
    this.reported = false;
    this.save();
    if (opened) this.changed(null);
  }

  /** A ticket's agent process is gone. */
  ended({ ms, output, detail }: StartOutcome): void {
    if (this.open) {
      if (output) return;
      // Counted from the end, so that a slow failing try is not followed by the next one at once.
      this.nextTry = this.now() + RETRY_MS;
      this.save();
      if (!this.reported) {
        this.reported = true;
        this.changed(this.blocked);
      }
      return;
    }
    if (output || ms >= START_FAILURE_MS) {
      if (this.failures) { this.failures = 0; this.save(); }
      return;
    }
    if (++this.failures < START_FAILURES) return this.save();
    this.nextTry = this.now() + RETRY_MS;
    this.blocked = `${START_FAILURES} tickets in a row failed because the agent process died at start. Not claiming tickets; `
      + `trying one every ${RETRY_MS / 60_000} minutes.${detail ? ` Last error: ${detail}` : ""}`;
    this.reported = true;
    this.save();
    this.changed(this.blocked);
  }
}

// ---------- the scheduler ----------

/** What list_tasks tells about a ticket of this worker. */
export type TicketInfo = { id: string; status: string; paths: string[]; continueOf: string | null };

const ticketInfo = (row: unknown): TicketInfo | undefined => {
  if (typeof row !== "object" || row === null) return;
  const { id, status, paths, continue_of } = row as Record<string, unknown>;
  if (typeof id !== "string") return;
  return { id, status: String(status), paths: Array.isArray(paths) ? paths.filter((path): path is string => typeof path === "string") : [],
    continueOf: typeof continue_of === "string" ? continue_of : null };
};

/**
 * The tickets of this worker by ID, newest first, until every ID in wanted and every ticket those continue is
 * known (or the list ends).
 */
export async function readTickets(list: (args: { limit: number; offset: number }) => Promise<Record<string, unknown>>,
                                  wanted: readonly string[]): Promise<Map<string, TicketInfo>> {
  const known = new Map<string, TicketInfo>();
  const missing = () => wanted.some(id => {
    const seen = new Set<string>();
    for (let next: string | null = id; next !== null && !seen.has(next); next = known.get(next)!.continueOf) {
      if (!known.has(next)) return true;
      seen.add(next);
    }
    return false;
  });
  for (let page = 0; page < MAX_PAGES && missing(); page++) {
    const { tasks } = await list({ limit: 100, offset: page * 100 });
    if (!Array.isArray(tasks)) throw new Error("the broker's list_tasks answer has no tasks");
    for (const row of tasks) {
      const info = ticketInfo(row);
      if (info) known.set(info.id, info);
    }
    if (tasks.length < 100) break;
  }
  return known;
}

/**
 * Why a queued ticket may not start beside the running ones, or undefined. ahead: the queued tickets before it.
 * The worker does not know a ticket's repository, so equal paths always conflict. A ticket also never
 * overtakes an older queued one on the same paths: one worker kept that order before it had lanes.
 */
export function ticketConflict(id: string, running: readonly string[], ahead: readonly string[], known: ReadonlyMap<string, TicketInfo>): string | undefined {
  const info = known.get(id);
  if (!info) return "the broker does not list it";
  // Cancelled meanwhile: its claim says so, and it leaves the queue.
  if (info.status !== "queued") return undefined;
  const seen = new Set([id]);
  for (let next = info.continueOf; next !== null && !seen.has(next); next = known.get(next)?.continueOf ?? null) {
    if (running.includes(next)) return `it continues ticket ${next}, which is running`;
    if (ahead.includes(next)) return `it continues ticket ${next}, which is queued`;
    seen.add(next);
  }
  for (const [others, state] of [[running, "running"], [ahead, "queued before it"]] as const) {
    for (const other of others) {
      const held = known.get(other);
      // A running ticket the broker no longer lists: its paths are unknown, so nothing with paths may join it.
      if (!held ? info.paths.length > 0 : overlappingPaths(info.paths, held.paths).length > 0) {
        return `its paths overlap those of ticket ${other}, which is ${state}`;
      }
    }
  }
  return undefined;
}

export type SchedulerOptions<Claim> = {
  lanes: number;
  /** claim_task; undefined when the ticket is not ours to run. It may reject: the ticket is dropped and logged. */
  claim: (id: string, lane: number) => Promise<Claim | undefined>;
  /** Runs and reports a claimed ticket in its lane. */
  run: (id: string, claim: Claim, lane: number) => Promise<void>;
  /** The adapter takes no more tickets (stopping, session ended). */
  closed: () => boolean;
  /** The worker is exiting: errors of its aborted requests are not worth a log line. */
  quiet: () => boolean;
  breaker: StartBreaker;
  /** The rest is used with more than one lane only. Ticket details for ticketConflict. */
  tickets: (wanted: readonly string[]) => Promise<ReadonlyMap<string, TicketInfo>>;
  /** Why no further ticket may start beside the running ones. */
  guard: () => string | undefined;
  /**
   * The account is blocked (quota, credits): no new claims. "try": nothing but a turn that works can end the block,
   * so one ticket is tried every 5 minutes while nothing runs.
   */
  blocked: () => "wait" | "try" | undefined;
  log: (message: string) => void;
  /** Default START_SPACING_MS. */
  startSpacing?: number;
  now?: () => number;
};

/** The worker's ticket queue and lanes. */
export class LaneScheduler<Claim> {
  private queue: string[] = [];
  /** Every ticket queued, being claimed or running: a replayed assignment of one is dropped. */
  private readonly pending = new Set<string>();
  /** The running tickets and their lanes. */
  private readonly lanes = new Map<string, number>();
  private readonly runs = new Set<Promise<void>>();
  private pumping?: Promise<void>;
  private again = false;
  private timer?: ReturnType<typeof setTimeout>;
  private lastStart = -Infinity;
  /** When the next ticket may be tried against a block; undefined while there is none. */
  private nextBlockedTry?: number;
  private readonly reasons = new Map<string, string>();
  private readonly now: () => number;

  constructor(private readonly options: SchedulerOptions<Claim>) { this.now = options.now ?? Date.now; }

  has(id: string): boolean { return this.pending.has(id); }
  get queued(): number { return this.queue.length; }
  get running(): number { return this.lanes.size; }

  add(id: string): void {
    if (this.pending.has(id) || this.options.closed()) return;
    this.pending.add(id);
    this.queue.push(id);
    this.wake();
  }

  /** Look at the queue again. Calls while it is being looked at are joined into one more look. */
  wake(): void {
    this.again = true;
    this.pumping ??= this.pump().finally(() => {
      this.pumping = undefined;
      // A wake between the last look and this line must not be lost.
      if (this.again) this.wake();
    });
  }

  /** Forget the queued tickets (they stay queued at the broker) and the timer; running tickets go on. */
  clear(): void {
    for (const id of this.queue) this.pending.delete(id);
    this.queue.length = 0;
    this.reasons.clear();
    clearTimeout(this.timer);
  }

  /** Resolves once no ticket is being claimed or running. */
  async settled(): Promise<void> {
    while (this.pumping || this.runs.size) await Promise.all([this.pumping, ...this.runs]);
  }

  private async pump(): Promise<void> {
    // Not before wake() has set pumping: nothing called from here may start a second pump.
    await Promise.resolve();
    while (this.again) {
      this.again = false;
      clearTimeout(this.timer);
      let wait: number | undefined;
      try { wait = await this.startNext(); }
      catch (error) {
        this.options.log(`Could not choose the next ticket: ${error instanceof Error ? error.message : "error"}`);
        wait = RECHECK_MS;
      }
      if (this.again || wait === undefined || this.options.closed()) continue;
      // Cleared meanwhile: nothing to look at again, unless the breaker's report is to be taken back.
      if (!this.queue.length && !this.options.breaker.open) continue;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.wake(), Math.max(wait, 1));
    }
  }

  /** Starts at most one ticket. Returns the milliseconds until the next look, or undefined when an event brings it. */
  private async startNext(): Promise<number | undefined> {
    const { options } = this;
    const { breaker } = options;
    if (options.closed()) return;
    const blocked = options.lanes > 1 ? options.blocked() : undefined;
    if (!blocked) this.nextBlockedTry = undefined;
    if (!this.queue.length) {
      if (!breaker.open) return;
      if (breaker.wait() > 0) return breaker.wait();
      breaker.rest();
      return;
    }
    if (this.lanes.size >= options.lanes) return;
    if (breaker.wait() > 0) return Math.min(breaker.wait(), RECHECK_MS);
    let index = 0;
    if (options.lanes > 1) {
      if (blocked) {
        // Counted from the block's first sight: what blocked the account has only just failed.
        this.nextBlockedTry ??= this.now() + RETRY_MS;
        const wait = this.nextBlockedTry - this.now();
        if (blocked === "wait" || this.lanes.size > 0 || wait > 0) {
          this.held("*", "the account is blocked");
          return blocked === "try" && this.lanes.size === 0 ? Math.min(wait, RECHECK_MS) : RECHECK_MS;
        }
        this.nextBlockedTry = this.now() + RETRY_MS;
      }
      if (this.lanes.size > 0) {
        const spacing = this.lastStart + (options.startSpacing ?? START_SPACING_MS) - this.now();
        if (spacing > 0) return spacing;
        const reason = options.guard();
        if (reason) {
          this.held("*", reason);
          return RECHECK_MS;
        }
        this.reasons.delete("*");
        const found = await this.choose();
        // The queue, the lanes and the block may all have changed while the broker answered: look again then.
        if (this.again || options.closed()) return;
        if (found < 0) return RECHECK_MS;
        index = found;
      }
    }
    await this.start(index);
    this.again = true;
    return;
  }

  /** The oldest queued ticket without a conflict, or -1. */
  private async choose(): Promise<number> {
    const running = [...this.lanes.keys()], queue = [...this.queue];
    const known = await this.options.tickets([...queue, ...running]);
    return queue.findIndex((id, index) => {
      const reason = ticketConflict(id, running, queue.slice(0, index), known);
      if (reason) this.held(id, reason);
      return !reason;
    });
  }

  /** Logs why a ticket ("*": any) is held back, once per reason. */
  private held(id: string, reason: string): void {
    if (this.reasons.get(id) === reason) return;
    this.reasons.set(id, reason);
    this.options.log(id === "*" ? `${this.queue.length} queued ticket(s) wait: ${reason}` : `Ticket ${id} waits: ${reason}`);
  }

  private async start(index: number): Promise<void> {
    const { options } = this;
    const id = this.queue.splice(index, 1)[0]!;
    this.reasons.delete(id);
    const used = new Set(this.lanes.values());
    let lane = 0;
    while (used.has(lane)) lane++;
    this.lanes.set(id, lane);
    const release = () => {
      this.lanes.delete(id);
      this.pending.delete(id);
    };
    const problem = (error: unknown) => {
      if (!options.quiet()) options.log(`Ticket ${id}: ${error instanceof Error ? error.message : "worker error"}`);
    };
    let claim: Claim | undefined;
    try { claim = await options.claim(id, lane); }
    catch (error) { problem(error); }
    if (claim === undefined) return release();
    options.breaker.trying();
    this.lastStart = this.now();
    const run = (async () => options.run(id, claim, lane))().catch(problem).finally(() => {
      release();
      this.runs.delete(run);
      this.wake();
    });
    this.runs.add(run);
  }
}

/** The reply to a chat message that names no ticket while several run. */
export const severalRunning = (ids: readonly string[]) =>
  `${ids.length} tickets are running (${ids.join(", ")}); the message went to none of them. Write in a ticket's own chat, or stop what you do not need.`;
