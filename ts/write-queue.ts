// The broker's single in-process write queue (Goal 11). Every mutating broker operation runs here as
// ONE PostgreSQL transaction, and the next job starts only after the previous one has committed or
// rolled back. With one writer, no two broker transactions ever hold row locks at the same time,
// so no lock-order deadlock between them is possible. Reads do not go through the queue.
//
// Re-entrancy: a job that calls run() on the same queue again (directly, or through a core function
// that itself goes through the queue) does NOT wait in line: that would deadlock, because the outer
// job holds the queue until it returns. The nested job runs inline, in the outer job's transaction,
// inside a SAVEPOINT. A nested throw rolls back only the nested work and propagates to the outer job,
// exactly like a top-level throw rolls back only its own job. This keeps core functions composable:
// each one may wrap itself in run(), and the Code Mode batch (one outer job) still runs all of them
// in its single transaction. Detection uses AsyncLocalStorage, so it follows the job's own await
// chain only; a nested run() must be awaited before the outer job returns (one left running after
// the outer job settles is detected and queued as a fresh top-level job instead).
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

export type WriteJob<T> = (tx: Db) => Promise<T>;

export type WriteQueueOptions = {
  /** Most waiting jobs (the running one not counted); beyond it run() rejects at once. Default 1000. */
  limit?: number;
  /** Run time above which a job is logged as slow. Default 500 ms. */
  slowMs?: number;
  /** Samples kept per label for p50/p95/max. Default 512. */
  window?: number;
  /** Delay before the one retry of a job that failed with 40P01, drawn from [min, max] ms. */
  retryJitterMs?: [number, number];
  /** Warning sink. Default console.warn. */
  log?: (message: string) => void;
  /** Clock in milliseconds. Default performance.now. */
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
  /** Over the last `window` jobs of this label, in ms; `count` is the number of samples. */
  wait: Summary;
  run: Summary;
};
export type WriteQueueStats = {
  /** Jobs waiting (not the running one). */
  depth: number;
  maxDepth: number;
  limit: number;
  running: { label: string; caller: string; ms: number } | null;
  closed: boolean;
  /** Lifetime totals over all labels. */
  completed: number;
  failed: number;
  retries: number;
  rejected: number;
  slow: number;
  /** Nested run() calls executed inline (savepoints), lifetime. */
  nested: number;
  labels: Record<string, LabelStats>;
};

type Pending = {
  label: string; caller: string; job: WriteJob<unknown>; queuedAt: number;
  resolve: (value: unknown) => void; reject: (error: unknown) => void;
};
type Context = { tx: Db; active: boolean; savepoints: number };

/** Postgres SQLSTATE of a Bun SQL error (Bun puts it in errno; other drivers use code). */
export function sqlState(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const { errno, code } = error as { errno?: unknown; code?: unknown };
  if (typeof errno === "string" && /^[0-9A-Z]{5}$/.test(errno)) return errno;
  if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
  return undefined;
}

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

type LabelState = { count: number; failed: number; retries: number; slow: number; wait: Ring; run: Ring };

export class WriteQueue {
  private readonly pending: Pending[] = [];
  private head = 0;
  private current: { label: string; caller: string; startedAt: number } | null = null;
  private closing = false;
  private readonly context = new AsyncLocalStorage<Context>();
  private readonly labels = new Map<string, LabelState>();
  private readonly limit: number;
  private readonly slowMs: number;
  private readonly window: number;
  private readonly jitter: [number, number];
  private readonly log: (message: string) => void;
  private readonly now: () => number;
  private totals = { completed: 0, failed: 0, retries: 0, rejected: 0, slow: 0, nested: 0, maxDepth: 0 };
  private idle: (() => void)[] = [];

  constructor(private readonly sql: Sql, options: WriteQueueOptions = {}) {
    this.limit = options.limit ?? 1000;
    this.slowMs = options.slowMs ?? 500;
    this.window = options.window ?? 512;
    this.jitter = options.retryJitterMs ?? [20, 80];
    const log = options.log ?? (message => console.warn(message));
    // A failing log sink must never strand a job's caller.
    this.log = message => { try { log(message); } catch {} };
    this.now = options.now ?? (() => performance.now());
  }

  /**
   * Run `job` as one transaction after every job queued before it has committed or rolled back.
   * `label` names the operation (for stats), `caller` who asked (for the slow-job log). Resolves with
   * the job's value after COMMIT; rejects with the job's error after ROLLBACK. Rejects at once with
   * WriteQueueFull (503) when `limit` jobs are already waiting, or WriteQueueClosed (503) after
   * drain(). Called from inside a running job, it runs inline in that job's transaction (see top).
   */
  run<T>(label: string, caller: string, job: WriteJob<T>): Promise<T> {
    const outer = this.context.getStore();
    if (outer?.active) return this.nested(outer, job);
    if (this.closing) { this.totals.rejected++; return Promise.reject(new WriteQueueClosed()); }
    if (this.depth >= this.limit) { this.totals.rejected++; return Promise.reject(new WriteQueueFull(this.limit)); }
    return new Promise<T>((resolve, reject) => {
      this.pending.push({ label, caller, job: job as WriteJob<unknown>, queuedAt: this.now(),
        resolve: resolve as (value: unknown) => void, reject });
      this.totals.maxDepth = Math.max(this.totals.maxDepth, this.depth);
      this.pump();
    });
  }

  /** Jobs waiting, not counting the running one. */
  get depth(): number { return this.pending.length - this.head; }

  /** True while called from inside a job of this queue (its own await chain). */
  get inJob(): boolean { return this.context.getStore()?.active === true; }

  /**
   * Refuse new jobs from now on and resolve once the queue is empty. By default the jobs already
   * accepted still run (each caller was promised its write); with `abandonPending` they are rejected
   * with WriteQueueClosed and only the running job is waited for. Idempotent.
   */
  async drain(options: { abandonPending?: boolean } = {}): Promise<void> {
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
    await new Promise<void>(resolve => this.idle.push(resolve));
  }

  stats(): WriteQueueStats {
    const labels: Record<string, LabelStats> = {};
    for (const [label, s] of [...this.labels].sort(([a], [b]) => a.localeCompare(b))) {
      labels[label] = { count: s.count, failed: s.failed, retries: s.retries, slow: s.slow,
        wait: s.wait.summary(), run: s.run.summary() };
    }
    const { maxDepth, ...totals } = this.totals;
    return {
      depth: this.depth, maxDepth, limit: this.limit,
      running: this.current ? { label: this.current.label, caller: this.current.caller,
        ms: Math.round(this.now() - this.current.startedAt) } : null,
      closed: this.closing, ...totals, labels,
    };
  }

  private pump() {
    if (this.current || this.depth === 0) return;
    const item = this.pending[this.head++]!;
    this.compact();
    const startedAt = this.now();
    this.current = { label: item.label, caller: item.caller, startedAt };
    void this.execute(item, startedAt).finally(() => {
      this.current = null;
      if (this.depth > 0) this.pump();
      else for (const resolve of this.idle.splice(0)) resolve();
    });
  }

  private compact() {
    if (this.head === this.pending.length) { this.pending.length = 0; this.head = 0; }
    else if (this.head > 1024 && this.head * 2 > this.pending.length) { this.pending.splice(0, this.head); this.head = 0; }
  }

  private async execute(item: Pending, startedAt: number) {
    const state = this.label(item.label);
    state.wait.add(startedAt - item.queuedAt);
    let outcome: { ok: true; value: unknown } | { ok: false; error: unknown };
    let retried = false;
    for (;;) {
      try {
        outcome = { ok: true, value: await this.transaction(item.job) };
      } catch (error) {
        if (!retried && sqlState(error) === "40P01") {
          retried = true;
          state.retries++; this.totals.retries++;
          this.log(`write-queue: deadlock (40P01) in ${item.label} for ${item.caller}; retrying once`);
          const [min, max] = this.jitter;
          await Bun.sleep(min + Math.random() * Math.max(0, max - min));
          continue;
        }
        outcome = { ok: false, error };
      }
      break;
    }
    const ran = this.now() - startedAt;
    state.run.add(ran);
    state.count++; this.totals.completed++;
    if (!outcome.ok) { state.failed++; this.totals.failed++; }
    if (ran > this.slowMs) {
      state.slow++; this.totals.slow++;
      this.log(`write-queue: slow job ${item.label} for ${item.caller}: ran ${Math.round(ran)} ms `
        + `(waited ${Math.round(startedAt - item.queuedAt)} ms, ${this.depth} waiting)`);
    }
    if (outcome.ok) item.resolve(outcome.value);
    else item.reject(outcome.error);
  }

  private async transaction(job: WriteJob<unknown>): Promise<unknown> {
    let context: Context | undefined;
    try {
      return await this.sql.begin(tx => {
        context = { tx, active: true, savepoints: 0 };
        return this.context.run(context, () => job(tx));
      });
    } finally {
      if (context) context.active = false;
    }
  }

  private async nested<T>(outer: Context, job: WriteJob<T>): Promise<T> {
    this.totals.nested++;
    const name = `write_queue_${++outer.savepoints}`;
    await outer.tx.unsafe(`SAVEPOINT ${name}`);
    try {
      const value = await job(outer.tx);
      await outer.tx.unsafe(`RELEASE SAVEPOINT ${name}`);
      return value;
    } catch (error) {
      if (outer.active) await outer.tx.unsafe(`ROLLBACK TO SAVEPOINT ${name}`).catch(() => {});
      throw error;
    }
  }

  private label(label: string): LabelState {
    let state = this.labels.get(label);
    if (!state) {
      state = { count: 0, failed: 0, retries: 0, slow: 0, wait: new Ring(this.window), run: new Ring(this.window) };
      this.labels.set(label, state);
    }
    return state;
  }
}
