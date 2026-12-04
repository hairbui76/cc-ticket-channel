// The broker's single in-process write queue (Goal 11). Every mutating broker operation runs here as
// ONE PostgreSQL transaction, and the next job starts only after the previous one has committed or
// rolled back. With one writer, no two broker transactions ever hold row locks at the same time,
// so no lock-order deadlock between them is possible. Reads do not go through the queue.
//
// Re-entrancy: a job that calls run() on the same queue again (directly, or through a core function
// that itself goes through the queue) does NOT wait in line: that would deadlock, because the outer
// job holds the queue until it returns. The nested call runs inline, in the outer job's transaction,
// inside its own SAVEPOINT. A nested throw rolls back only the nested work and propagates to the
// caller, exactly like a top-level throw rolls back only its own job. This keeps core functions
// composable: each one may wrap itself in run(), and the Code Mode batch (one outer job) still runs
// all of them in its single transaction. Nested calls started by the same job (or the same nested
// call) are serialized FIFO on that caller's own chain, so Promise.all over nested run()s is safe:
// they run one after the other, each in its own savepoint, never interleaved.
//
// Detection uses AsyncLocalStorage, so it follows the job's own async context. The rules:
//  - A job's context becomes inactive the moment its function settles (before COMMIT/ROLLBACK).
//    A run() from an inactive context (a timer or callback that fires later) queues as a normal
//    top-level job.
//  - Every nested run() must have settled when the function that started it settles. If one is
//    still pending, that function fails with "nested run() not awaited" (for the job itself: the
//    whole job rolls back), and the pending call fails too.
//  - The tx handle a job receives is the queue's own: any use after its job (or nested call) has
//    finished throws, and so does a direct use while a nested run() it started is still in flight
//    (that query would land inside the nested call's savepoint).
//  - A job must never await work that runs OUTSIDE its async context and itself calls run() (for
//    example a callback from an emitter that lost the context): that run() queues behind the job
//    that awaits it. This cannot be detected in general; the job timeout bounds it.
//
// Side effects belong in afterCommit(): run(label, caller, (tx, ctx) => { ...; ctx.afterCommit(fn) }).
// Hooks fire only once the outer transaction has committed, in registration order, outside the queue
// and outside any job context; their errors are logged, never thrown. Hooks registered in a nested
// call that rolls back to its savepoint are dropped, and so are all hooks of an attempt that rolls
// back, is retried after a 40P01, or times out.
import { AsyncLocalStorage } from "node:async_hooks";
import { RequestError } from "./auth";
import type { Db, Sql } from "./db";

/** 503: the queue already holds `limit` waiting jobs. The caller should retry shortly. */
export class WriteQueueFull extends RequestError {
  constructor(readonly limit: number) {
    super(503, `The broker is busy: ${limit} writes are already waiting. Try again shortly.`);
  }
}

/** 503: drain() has started, so the queue refuses new jobs. */
export class WriteQueueClosed extends RequestError {
  constructor() { super(503, "The broker is shutting down and accepts no new writes."); }
}

/**
 * 503: the job ran longer than jobTimeoutMs and was rolled back. `outcomeUnknown` is true only in the
 * rare case where the time ran out while COMMIT itself was in progress and the database did not
 * answer within the grace period: the write may or may not have been saved.
 */
export class WriteQueueTimeout extends RequestError {
  constructor(readonly ms: number, readonly outcomeUnknown = false) {
    super(503, outcomeUnknown
      ? `The broker could not confirm this write within ${ms} ms; it may or may not have been saved.`
      : `The broker could not finish this write within ${ms} ms, so it was not saved. Try again shortly.`);
  }
}

/** drain({ timeoutMs }) ran out of time before the queue was idle. The queue stays closed. */
export class WriteQueueDrainTimeout extends Error {
  constructor(readonly ms: number, readonly depth: number, readonly running: string | null) {
    super(`write-queue: drain() timed out after ${ms} ms (${depth} waiting, ${running ?? "nothing"} running)`);
  }
}

/** A post-commit side effect. Its return value is ignored; a returned promise is not awaited, but its rejection is logged. */
export type AfterCommit = () => unknown;
export type JobContext = {
  /** Run `fn` after the outer transaction commits (see the top of this file). */
  afterCommit(fn: AfterCommit): void;
};
export type WriteJob<T> = (tx: Db, ctx: JobContext) => Promise<T>;

export type WriteQueueOptions = {
  /**
   * Most WAITING jobs; beyond it run() rejects at once with WriteQueueFull. The running job is not
   * counted, so at most limit + 1 jobs are accepted at any moment. Default 1000.
   */
  limit?: number;
  /** Run time above which a job is logged as slow. Default 500 ms. */
  slowMs?: number;
  /**
   * Longest a job may run (from its start, including a 40P01 retry) before it fails with
   * WriteQueueTimeout, is rolled back and the next job starts. 0 disables. Default 30 000 ms.
   */
  jobTimeoutMs?: number;
  /**
   * After a timeout, how long to wait for the database to finish the rollback (running queries are
   * cancelled) before abandoning that transaction and starting the next job anyway. Default 5000 ms.
   */
  timeoutGraceMs?: number;
  /** Samples kept per label for p50/p95/max. Default 512. */
  window?: number;
  /** Delay before the one retry of a job that failed with 40P01, drawn from [min, max] ms. */
  retryJitterMs?: [number, number];
  /** Warning sink (server log; it may name labels and callers). Default console.warn. */
  log?: (message: string) => void;
  /** Clock in milliseconds, for stats. Default performance.now. Timeouts use real timers. */
  now?: () => number;
};

export type Summary = { count: number; p50: number; p95: number; max: number };
export type LabelStats = {
  /** Jobs that finished (committed or rolled back), lifetime. */
  count: number;
  /** Jobs that ended in a throw (after the retry, if any), lifetime. */
  failed: number;
  /** 40P01 retries, lifetime. */
  retries: number;
  /** Jobs over slowMs, lifetime. */
  slow: number;
  /** Jobs that failed with WriteQueueTimeout, lifetime (also counted in failed). */
  timeouts: number;
  /** Over the last `window` jobs of this label, in ms; `count` is the number of samples. */
  wait: Summary;
  run: Summary;
};
/** Totals safe to show anyone (the public /api/info): no labels, no callers. */
export type WriteQueuePublicStats = {
  /** Jobs waiting (not the running one). */
  depth: number;
  limit: number;
  completed: number;
  failed: number;
  retries: number;
  rejected: number;
  slow: number;
  timeouts: number;
};
/** Everything, for signed-in views. */
export type WriteQueueStats = WriteQueuePublicStats & {
  /** Most jobs ever waiting at once (the running one not counted). */
  maxDepth: number;
  running: { label: string; caller: string; ms: number } | null;
  closed: boolean;
  /** Nested run() calls executed inline (savepoints), lifetime. */
  nested: number;
  /** At most MAX_LABELS named labels, sorted; later new labels are folded into "other". */
  labels: Record<string, LabelStats>;
};

/** Distinct labels tracked by name; any further label is counted under OTHER. */
const MAX_LABELS = 64;
const OTHER = "other";
const DEFAULTS = { limit: 1000, slowMs: 500, jobTimeoutMs: 30_000, timeoutGraceMs: 5000, window: 512 } as const;

type Pending = {
  label: string; caller: string; job: WriteJob<unknown>; queuedAt: number;
  resolve: (value: unknown) => void; reject: (error: unknown) => void;
};
type Outcome = { ok: true; value: unknown; hooks: AfterCommit[] } | { ok: false; error: unknown };

/** One attempt of one top-level job: one transaction. */
type Attempt = {
  label: string; caller: string;
  raw: Db | null;
  phase: "connecting" | "running" | "committing" | "done";
  savepoints: number;
  /** Queries issued through this attempt's handles, cancelled if the job times out. */
  queries: Set<{ cancel(): unknown }>;
  /** A failed ROLLBACK TO SAVEPOINT leaves the transaction in an unknown state: never commit it. */
  broken: { error: unknown } | null;
  top: Frame;
};
/** The job function or one nested call: what AsyncLocalStorage carries. */
type Frame = {
  attempt: Attempt;
  parent: Frame | null;
  /** False once this frame's function has settled (or its job timed out). */
  active: boolean;
  /** Nested run() calls started from this frame and not yet settled. */
  pending: Set<Promise<unknown>>;
  /** Tail of this frame's FIFO of nested calls. */
  chain: Promise<void>;
  hooks: AfterCommit[];
  handle: Db | null;
  ctx: JobContext;
};
/** A running top-level job across its attempts. */
type JobRun = {
  item: Pending;
  attempt: Attempt | null;
  timedOut: WriteQueueTimeout | null;
  /** Rejects with timedOut when the job's time runs out. */
  expired: Promise<never>;
  /** Rejects with timedOut once the grace period after the timeout has passed. */
  abandoned: Promise<never>;
  expire: (error: WriteQueueTimeout) => void;
  abandon: (error: WriteQueueTimeout) => void;
};

/** Postgres SQLSTATE of a Bun SQL error (Bun puts it in errno; other drivers use code). */
export function sqlState(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const { errno, code } = error as { errno?: unknown; code?: unknown };
  if (typeof errno === "string" && /^[0-9A-Z]{5}$/.test(errno)) return errno;
  if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
  return undefined;
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const noop = () => {};

class Ring {
  private readonly values: number[] = [];
  private next = 0;
  constructor(private readonly size: number) {}
  add(value: number) {
    if (this.values.length < this.size) this.values.push(value);
    else { this.values[this.next] = value; this.next = (this.next + 1) % this.size; }
  }
  summary(): Summary {
    const sorted = [...this.values].sort((a, b) => a - b);
    const rank = (p: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]! : 0;
    const round = (ms: number) => Math.round(ms * 10) / 10;
    return { count: sorted.length, p50: round(rank(0.5)), p95: round(rank(0.95)), max: round(sorted.at(-1) ?? 0) };
  }
}

type LabelState = { count: number; failed: number; retries: number; slow: number; timeouts: number; wait: Ring; run: Ring };

export class WriteQueue {
  /** The option defaults. */
  static readonly defaults = DEFAULTS;

  private readonly pending: Pending[] = [];
  private head = 0;
  private current: { label: string; caller: string; startedAt: number } | null = null;
  private closing = false;
  private readonly context = new AsyncLocalStorage<Frame>();
  private readonly labels = new Map<string, LabelState>();
  private readonly limit: number;
  private readonly slowMs: number;
  private readonly jobTimeoutMs: number;
  private readonly graceMs: number;
  private readonly window: number;
  private readonly jitter: [number, number];
  private readonly log: (message: string) => void;
  private readonly now: () => number;
  private totals = { completed: 0, failed: 0, retries: 0, rejected: 0, slow: 0, timeouts: 0, nested: 0, maxDepth: 0 };
  private idle: (() => void)[] = [];

  constructor(private readonly sql: Sql, options: WriteQueueOptions = {}) {
    this.limit = options.limit ?? DEFAULTS.limit;
    this.slowMs = options.slowMs ?? DEFAULTS.slowMs;
    this.jobTimeoutMs = options.jobTimeoutMs ?? DEFAULTS.jobTimeoutMs;
    this.graceMs = options.timeoutGraceMs ?? DEFAULTS.timeoutGraceMs;
    this.window = options.window ?? DEFAULTS.window;
    this.jitter = options.retryJitterMs ?? [20, 80];
    const log = options.log ?? (message => console.warn(message));
    // A failing log sink must never strand a job's caller.
    this.log = message => { try { log(message); } catch {} };
    this.now = options.now ?? (() => performance.now());
  }

  /**
   * Run `job` as one transaction after every job queued before it has committed or rolled back.
   * `label` names the operation (for stats), `caller` who asked (for the server log). Resolves with
   * the job's value after COMMIT (and after its afterCommit hooks were invoked); rejects with the
   * job's error after ROLLBACK. Rejects at once with WriteQueueFull (503) when `limit` jobs are
   * already waiting, or WriteQueueClosed (503) after drain(); with WriteQueueTimeout (503) when it
   * ran past jobTimeoutMs. Called from inside a running job, it runs inline in that job's
   * transaction, in a savepoint, after the caller's earlier nested calls (see the top of this file).
   */
  run<T>(label: string, caller: string, job: WriteJob<T>): Promise<T> {
    const frame = this.context.getStore();
    if (frame && this.alive(frame)) return this.nested(frame, label, job);
    if (this.closing) { this.totals.rejected++; return Promise.reject(new WriteQueueClosed()); }
    if (this.depth >= this.limit) { this.totals.rejected++; return Promise.reject(new WriteQueueFull(this.limit)); }
    return new Promise<T>((resolve, reject) => {
      this.pending.push({ label, caller, job: job as WriteJob<unknown>, queuedAt: this.now(),
        resolve: resolve as (value: unknown) => void, reject });
      this.pump();
      this.totals.maxDepth = Math.max(this.totals.maxDepth, this.depth);
    });
  }

  /** Jobs waiting, not counting the running one. */
  get depth(): number { return this.pending.length - this.head; }

  /** True while called from inside a job of this queue that is still running (its own async context). */
  get inJob(): boolean {
    const frame = this.context.getStore();
    return frame !== undefined && this.alive(frame);
  }

  /**
   * Refuse new jobs from now on and resolve once the queue is empty. By default the jobs already
   * accepted still run (each caller was promised its write); with `abandonPending` they are rejected
   * with WriteQueueClosed and only the running job is waited for. With `timeoutMs`, rejects with
   * WriteQueueDrainTimeout if the queue is not idle by then (the queue stays closed). Idempotent.
   * Called from inside a job it rejects at once (it would wait for itself).
   */
  async drain(options: { abandonPending?: boolean; timeoutMs?: number } = {}): Promise<void> {
    if (this.inJob) throw new Error("write-queue: drain() called from inside a job would wait for that job forever");
    this.closing = true;
    if (options.abandonPending) {
      while (this.depth > 0) {
        const item = this.pending[this.head++]!;
        this.totals.rejected++;
        item.reject(new WriteQueueClosed());
      }
      this.compact();
    }
    if (!this.current && this.depth === 0) return;
    const idle = new Promise<void>(resolve => this.idle.push(resolve));
    if (options.timeoutMs === undefined) return idle;
    const ms = options.timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new WriteQueueDrainTimeout(ms, this.depth, this.current?.label ?? null)), ms);
    });
    try { await Promise.race([idle, late]); } finally { clearTimeout(timer); }
  }

  /** Totals for anyone (the public /api/info): no labels, no callers. */
  publicStats(): WriteQueuePublicStats {
    const { completed, failed, retries, rejected, slow, timeouts } = this.totals;
    return { depth: this.depth, limit: this.limit, completed, failed, retries, rejected, slow, timeouts };
  }

  /** Everything, including labels and the running job's caller: for signed-in views only. */
  stats(): WriteQueueStats {
    // Object.fromEntries defines own properties, so a label such as "__proto__" is a plain key.
    const labels: Record<string, LabelStats> = Object.fromEntries([...this.labels]
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([label, s]) => [label, { count: s.count, failed: s.failed, retries: s.retries, slow: s.slow,
        timeouts: s.timeouts, wait: s.wait.summary(), run: s.run.summary() }]));
    const { maxDepth, ...totals } = this.totals;
    return {
      depth: this.depth, maxDepth, limit: this.limit,
      running: this.current ? { label: this.current.label, caller: this.current.caller,
        ms: Math.round(this.now() - this.current.startedAt) } : null,
      closed: this.closing, ...totals, labels,
    };
  }

  // --- top-level jobs ---

  private pump() {
    if (this.current || this.depth === 0) return;
    const item = this.pending[this.head++]!;
    this.compact();
    const startedAt = this.now();
    this.current = { label: item.label, caller: item.caller, startedAt };
    // exit(): the job must not inherit a stale context from whoever happened to call run().
    const finish = (outcome: Outcome) => this.context.exit(() => {
      this.current = null;
      if (outcome.ok) {
        this.fire(item, outcome.hooks);
        item.resolve(outcome.value);
      } else item.reject(outcome.error);
      if (this.depth > 0) this.pump();
      else for (const resolve of this.idle.splice(0)) resolve();
    });
    void this.context.exit(() => this.execute(item, startedAt)).then(finish, error => finish({ ok: false, error }));
  }

  private compact() {
    if (this.head === this.pending.length) { this.pending.length = 0; this.head = 0; }
    else if (this.head > 1024 && this.head * 2 > this.pending.length) { this.pending.splice(0, this.head); this.head = 0; }
  }

  /** Never rejects. */
  private async execute(item: Pending, startedAt: number): Promise<Outcome> {
    const state = this.label(item.label);
    state.wait.add(startedAt - item.queuedAt);
    const run = this.jobRun(item);
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const timeoutMs = this.jobTimeoutMs;
    const timer = timeoutMs > 0 && Number.isFinite(timeoutMs) ? setTimeout(() => {
      this.expire(run, timeoutMs);
      graceTimer = setTimeout(() => run.abandon(run.timedOut!), this.graceMs);
    }, Math.min(timeoutMs, 2 ** 31 - 1)) : undefined;

    let outcome: Outcome;
    let retried = false;
    try {
      for (;;) {
        try {
          const { value, hooks } = await this.attempt(run);
          outcome = { ok: true, value, hooks };
        } catch (error) {
          if (!retried && !run.timedOut && sqlState(error) === "40P01") {
            retried = true;
            state.retries++; this.totals.retries++;
            this.log(`write-queue: deadlock (40P01) in ${item.label} for ${item.caller}; retrying once`);
            const [min, max] = this.jitter;
            await Promise.race([Bun.sleep(min + Math.random() * Math.max(0, max - min)), run.expired]).catch(noop);
            if (!run.timedOut) continue;
            error = run.timedOut;
          }
          outcome = { ok: false, error };
        }
        break;
      }
    } finally {
      clearTimeout(timer);
      clearTimeout(graceTimer);
    }
    const ran = this.now() - startedAt;
    state.run.add(ran);
    state.count++; this.totals.completed++;
    if (!outcome.ok) {
      state.failed++; this.totals.failed++;
      if (outcome.error instanceof WriteQueueTimeout && outcome.error === run.timedOut) { state.timeouts++; this.totals.timeouts++; }
    }
    if (ran > this.slowMs) {
      state.slow++; this.totals.slow++;
      this.log(`write-queue: slow job ${item.label} for ${item.caller}: ran ${Math.round(ran)} ms `
        + `(waited ${Math.round(startedAt - item.queuedAt)} ms, ${this.depth} waiting)`);
    }
    return outcome;
  }

  private jobRun(item: Pending): JobRun {
    let expire!: (error: WriteQueueTimeout) => void, abandon!: (error: WriteQueueTimeout) => void;
    const expired = new Promise<never>((_, reject) => { expire = reject; });
    const abandoned = new Promise<never>((_, reject) => { abandon = reject; });
    expired.catch(noop); abandoned.catch(noop);
    return { item, attempt: null, timedOut: null, expired, abandoned, expire, abandon };
  }

  /** The job's time is up: kill its context, cancel its queries, make the begin callback throw. */
  private expire(run: JobRun, ms: number) {
    const attempt = run.attempt;
    const committing = attempt?.phase === "committing";
    run.timedOut = new WriteQueueTimeout(ms, committing);
    this.log(committing
      ? `write-queue: job ${run.item.label} for ${run.item.caller} timed out after ${ms} ms during COMMIT`
      : `write-queue: job ${run.item.label} for ${run.item.caller} timed out after ${ms} ms; rolled back`);
    if (attempt) {
      attempt.top.active = false;
      if (!committing) for (const query of attempt.queries) { try { query.cancel(); } catch {} }
    }
    run.expire(run.timedOut);
  }

  /** One transaction. Resolves after COMMIT with the value and the hooks to fire. */
  private async attempt(run: JobRun): Promise<{ value: unknown; hooks: AfterCommit[] }> {
    const attempt: Attempt = { label: run.item.label, caller: run.item.caller, raw: null, phase: "connecting",
      savepoints: 0, queries: new Set(), broken: null, top: null as unknown as Frame };
    const top = attempt.top = this.frame(attempt, null);
    run.attempt = attempt;
    const begun = this.sql.begin(async raw => {
      if (run.timedOut) throw run.timedOut; // the time ran out while waiting for a connection
      attempt.raw = raw;
      top.handle = this.handle(top);
      attempt.phase = "running";
      let value: unknown;
      try {
        value = await Promise.race([this.context.run(top, () => run.item.job(top.handle!, top.ctx)), run.expired]);
      } finally {
        top.active = false;
        this.settled(top, run.item.label);
      }
      if (run.timedOut) throw run.timedOut;
      if (top.pending.size) throw this.notAwaited(run.item.label, top.pending.size);
      if (attempt.broken) throw attempt.broken.error;
      attempt.phase = "committing";
      return value;
    }).finally(() => { attempt.phase = "done"; attempt.queries.clear(); });

    let value: unknown;
    try {
      value = await Promise.race([begun, run.abandoned]);
    } catch (error) {
      if (error === run.timedOut && attempt.phase !== "done") {
        // The database did not finish within the grace period: move on without it.
        this.log(`write-queue: job ${run.item.label} for ${run.item.caller} did not finish its `
          + `${run.timedOut!.outcomeUnknown ? "COMMIT" : "rollback"} within ${this.graceMs} ms; abandoned`);
        begun.then(
          () => this.log(`write-queue: abandoned job ${run.item.label} for ${run.item.caller} committed after all`),
          noop);
        throw error;
      }
      // A timeout while the job was running wins over whatever the rollback reported.
      if (run.timedOut && !run.timedOut.outcomeUnknown) throw run.timedOut;
      throw error;
    }
    // Committed. (Also when the time ran out during COMMIT but the database confirmed within the grace.)
    return { value, hooks: top.hooks };
  }

  /** Fire a committed job's hooks, in order, outside any job context. Never throws. */
  private fire(item: Pending, hooks: AfterCommit[]) {
    const failed = (error: unknown) => this.log(`write-queue: afterCommit hook of ${item.label} for ${item.caller} failed: ${message(error)}`);
    for (const hook of hooks) {
      try {
        const result = hook();
        if (result && typeof (result as Promise<unknown>).then === "function") (result as Promise<unknown>).then(undefined, failed);
      } catch (error) { failed(error); }
    }
  }

  // --- nested calls ---

  private nested<T>(parent: Frame, label: string, job: WriteJob<T>): Promise<T> {
    this.totals.nested++;
    const turn = parent.chain;
    let release!: () => void;
    parent.chain = new Promise<void>(resolve => { release = resolve; });
    const self: { promise?: Promise<T> } = {};
    const promise = (async () => {
      try {
        await turn;
        return await this.savepoint(parent, label, job);
      } finally {
        parent.pending.delete(self.promise!);
        release();
      }
    })();
    self.promise = promise;
    parent.pending.add(promise);
    return promise;
  }

  private async savepoint<T>(parent: Frame, label: string, job: WriteJob<T>): Promise<T> {
    const attempt = parent.attempt;
    const raw = attempt.raw!;
    if (!this.alive(parent)) throw this.notAwaited(label, 0, true);
    const name = `write_queue_${++attempt.savepoints}`;
    await raw.unsafe(`SAVEPOINT ${name}`);
    const frame = this.frame(attempt, parent);
    try {
      if (!this.alive(parent)) throw this.notAwaited(label, 0, true);
      frame.handle = this.handle(frame);
      let value: T;
      try {
        value = await this.context.run(frame, () => job(frame.handle!, frame.ctx));
      } finally {
        frame.active = false;
        this.settled(frame, label);
      }
      if (frame.pending.size) throw this.notAwaited(label, frame.pending.size);
      if (!this.alive(parent)) throw this.notAwaited(label, 0, true);
      await raw.unsafe(`RELEASE SAVEPOINT ${name}`);
      parent.hooks.push(...frame.hooks);
      return value;
    } catch (error) {
      if (this.alive(parent)) {
        try {
          await raw.unsafe(`ROLLBACK TO SAVEPOINT ${name}`);
          await raw.unsafe(`RELEASE SAVEPOINT ${name}`);
        } catch (rollbackError) { attempt.broken ??= { error: rollbackError }; }
      }
      throw error;
    }
  }

  /** A frame's function settled: nested calls it left pending will fail; nobody may be left with an unhandled rejection. */
  private settled(frame: Frame, label: string) {
    for (const promise of frame.pending) promise.catch(noop);
    if (frame.pending.size) this.log(`write-queue: ${label} for ${frame.attempt.caller} returned with ${frame.pending.size} nested run() call(s) still pending`);
  }

  private notAwaited(label: string, pending: number, finished = false): Error {
    return new Error(finished
      ? `write-queue: nested run() not awaited: ${label} started after the job or nested run() that called it had finished`
      : `write-queue: nested run() not awaited: ${label} returned while ${pending} nested run() call(s) it started were still pending`);
  }

  // --- frames and handles ---

  private frame(attempt: Attempt, parent: Frame | null): Frame {
    const frame: Frame = { attempt, parent, active: true, pending: new Set(), chain: Promise.resolve(), hooks: [],
      handle: null, ctx: null as unknown as JobContext };
    frame.ctx = {
      afterCommit: (fn: AfterCommit) => {
        if (!this.alive(frame)) throw new Error("write-queue: afterCommit() called after its job had finished");
        if (typeof fn !== "function") throw new TypeError("write-queue: afterCommit() needs a function");
        frame.hooks.push(fn);
      },
    };
    return frame;
  }

  /** Active, and so are all its ancestors (a timed-out or settled job kills every frame under it). */
  private alive(frame: Frame): boolean {
    for (let f: Frame | null = frame; f; f = f.parent) if (!f.active) return false;
    return true;
  }

  /** The tx a job (or nested call) sees: the attempt's transaction, guarded. */
  private handle(frame: Frame): Db {
    const raw = frame.attempt.raw!;
    const queries = frame.attempt.queries;
    const guard = () => this.guard(frame);
    const track = (result: unknown) => {
      if (result && typeof (result as { cancel?: unknown }).cancel === "function") queries.add(result as { cancel(): unknown });
      return result;
    };
    return new Proxy(raw, {
      apply: (target, _this, args) => { guard(); return track(Reflect.apply(target as unknown as Function, undefined, args)); },
      get: (target, key) => {
        const value = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => { guard(); return track(Reflect.apply(value, target, args)); };
      },
    });
  }

  private guard(frame: Frame) {
    if (!this.alive(frame)) {
      // Name what finished: this nested call itself, or the job (an enclosing frame).
      let dead: Frame = frame;
      for (let f: Frame | null = frame; f; f = f.parent) if (!f.active) { dead = f; break; }
      throw new Error(`write-queue: the transaction of ${frame.attempt.label} was used after its `
        + `${dead === frame && frame.parent ? "nested run()" : "job"} had finished`);
    }
    // Used from inside one of its own nested calls (a descendant frame), the query belongs there.
    let effective = frame;
    const current = this.context.getStore();
    if (current && current.attempt === frame.attempt && this.alive(current)) {
      for (let f: Frame | null = current; f; f = f.parent) if (f === frame) { effective = current; break; }
    }
    if (effective.pending.size) {
      throw new Error(`write-queue: ${frame.attempt.label} used its transaction while a nested run() it started is `
        + "still in progress; await the nested run() first");
    }
  }

  private label(label: string): LabelState {
    let state = this.labels.get(label);
    if (!state && this.labels.size >= MAX_LABELS + (this.labels.has(OTHER) ? 1 : 0)) {
      label = OTHER;
      state = this.labels.get(OTHER);
    }
    if (!state) {
      state = { count: 0, failed: 0, retries: 0, slow: 0, timeouts: 0, wait: new Ring(this.window), run: new Ring(this.window) };
      this.labels.set(label, state);
    }
    return state;
  }
}
