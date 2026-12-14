import type { Status } from "./db";
import type { Kind, Tier } from "./model-tiers";
import { goalOf } from "./ticket-model";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const MIN_SAMPLES = 5;

export type EtaTicket = {
  id: string;
  worker: string;
  status: Status;
  tier: Tier | null;
  size: Tier | null;
  goal: string | null;
  seq: number;
  created_at: string | null;
  claimed_at: string | null;
  finished_at: string | null;
  depends_on: readonly string[];
  /** The app that created the ticket (null: the coordinator or an operator). */
  creator?: string | null;
};

type OpenStatus = "running" | "queued" | "blocked";
export type OpenTicket = EtaTicket & { status: OpenStatus };
export type HistoryRow = Pick<EtaTicket, "status" | "tier" | "size" | "claimed_at" | "finished_at"> & {
  kind: Kind | null;
};
export type KindOf = (worker: string) => Kind | null | undefined;
export type DoneDependencies = ReadonlyMap<string, string | null>;

type Duration = { p50_ms: number; p80_ms: number };
type SampleStats = Duration & { n: number };
export type Stats = {
  bySize: ReadonlyMap<Tier, SampleStats>;
  bySizeKind: ReadonlyMap<`${Tier}:${Kind}`, SampleStats>;
};

export type Estimate = Duration & {
  basis: "size+kind" | "size" | "default";
  n: number;
  elapsed_ms?: number;
  left_ms?: [number, number];
  overtime_ms?: number;
};

export type EndRange = { p50: number; p80: number };
export type GoalRow = {
  goal: string;
  total: number;
  done: number;
  failed: number;
  cancelled: number;
  running: number;
  queued: number;
  blocked: number;
  added_late: string[];
  eta_ms: { p50: number | null; p80: number | null };
  progress: number;
  first_created_at: string | null;
  finished_at: string | null;
  /** The app that created every ticket of the goal; null for coordinator goals and mixed goals. */
  creator: string | null;
};

const DEFAULTS: Record<Tier, Duration> = {
  S: { p50_ms: 84_000, p80_ms: 180_000 },
  M: { p50_ms: 438_000, p80_ms: 906_000 },
  L: { p50_ms: 846_000, p80_ms: 1_398_000 },
};

function isOpen(ticket: EtaTicket): ticket is OpenTicket {
  return ticket.status === "running" || ticket.status === "queued" || ticket.status === "blocked";
}

function time(at: string | null | undefined): number | null {
  const ms = at == null ? NaN : Date.parse(at);
  return Number.isFinite(ms) ? ms : null;
}

function sizeOf(ticket: Pick<EtaTicket, "size" | "tier">): Tier {
  return ticket.size ?? ticket.tier ?? "M";
}

function addSample<Key>(groups: Map<Key, number[]>, key: Key, ms: number): void {
  const samples = groups.get(key);
  if (samples) samples.push(ms);
  else groups.set(key, [ms]);
}

function percentile(sorted: readonly number[], fraction: number): number {
  const rank = (sorted.length - 1) * fraction;
  const lower = Math.floor(rank);
  return Math.round(sorted[lower] + (sorted[Math.ceil(rank)] - sorted[lower]) * (rank - lower));
}

function summarize<Key>(groups: Map<Key, number[]>): Map<Key, SampleStats> {
  const stats = new Map<Key, SampleStats>();
  for (const [key, samples] of groups) {
    if (samples.length < MIN_SAMPLES) continue;
    samples.sort((a, b) => a - b);
    stats.set(key, { p50_ms: percentile(samples, 0.5), p80_ms: percentile(samples, 0.8), n: samples.length });
  }
  return stats;
}

/** The window is measured by completion time so work spanning the cutoff is represented. */
export function durationStats(history: readonly HistoryRow[], now: number, days = 14): Stats {
  const bySize = new Map<Tier, number[]>();
  const bySizeKind = new Map<`${Tier}:${Kind}`, number[]>();
  const cutoff = now - days * DAY;
  for (const row of history) {
    if (row.status !== "done") continue;
    const claimed = time(row.claimed_at);
    const finished = time(row.finished_at);
    if (claimed === null || finished === null || finished < claimed || finished < cutoff || finished > now) continue;
    const size = sizeOf(row);
    addSample(bySize, size, finished - claimed);
    if (row.kind) addSample(bySizeKind, `${size}:${row.kind}`, finished - claimed);
  }
  return { bySize: summarize(bySize), bySizeKind: summarize(bySizeKind) };
}

function baseEstimate(ticket: EtaTicket, stats: Stats, kindOf: KindOf): Estimate {
  const size = sizeOf(ticket);
  const kind = kindOf(ticket.worker);
  const group = kind ? stats.bySizeKind.get(`${size}:${kind}`) : undefined;
  if (group) return { ...group, basis: "size+kind" };
  const pooled = stats.bySize.get(size);
  if (pooled) return { ...pooled, basis: "size" };
  return { ...DEFAULTS[size], basis: "default", n: 0 };
}

export function ticketEstimate(ticket: EtaTicket, stats: Stats, kindOf: KindOf, now: number): Estimate | null {
  if (!isOpen(ticket)) return null;
  const estimate = baseEstimate(ticket, stats, kindOf);
  if (ticket.status !== "running") return estimate;
  const { p50_ms, p80_ms } = estimate;
  const elapsed_ms = Math.max(0, now - (time(ticket.claimed_at) ?? now));
  if (elapsed_ms > p80_ms) {
    return {
      ...estimate, elapsed_ms, left_ms: [0, Math.max(MINUTE, 0.25 * p50_ms)],
      overtime_ms: elapsed_ms - p80_ms,
    };
  }
  return { ...estimate, elapsed_ms, left_ms: [Math.max(0, p50_ms - elapsed_ms), p80_ms - elapsed_ms] };
}

export function runningProgress(estimate: Estimate): number {
  if (estimate.elapsed_ms === undefined) return 0;
  return estimate.p80_ms === 0 ? 1 : Math.min(1, estimate.elapsed_ms / estimate.p80_ms);
}

type Job = { ticket: OpenTicket; duration: [number, number]; dependencies: readonly string[]; earliest: number };

function simulateEnd(jobs: readonly Job[], scenario: 0 | 1, now: number): Map<string, number> {
  const end = new Map<string, number>();
  const workerFree = new Map<string, number>();
  const waiting = new Set<Job>();
  for (const job of jobs) {
    const { id, status, worker } = job.ticket;
    if (status === "running") {
      const finish = now + job.duration[scenario];
      end.set(id, finish);
      workerFree.set(worker, Math.max(workerFree.get(worker) ?? now, finish));
    } else waiting.add(job);
  }

  // Pick the earliest feasible start. Iteration in seq order breaks ties, including
  // when several tickets have become ready while their worker was busy.
  while (waiting.size) {
    let next: Job | undefined;
    let start = Infinity;
    for (const job of waiting) {
      let ready = Math.max(job.earliest, workerFree.get(job.ticket.worker) ?? now);
      for (const dependency of job.dependencies) ready = Math.max(ready, end.get(dependency) ?? Infinity);
      if (ready < start) {
        next = job;
        start = ready;
      }
    }
    // A stale or cyclic snapshot has no finite start for these tickets.
    if (!next) break;
    const finish = start + next.duration[scenario];
    end.set(next.ticket.id, finish);
    workerFree.set(next.ticket.worker, finish);
    waiting.delete(next);
  }
  return end;
}

/** Absolute end times for both scenarios. A missing range means the dependency graph could not be scheduled. */
export function simulate(
  openTickets: readonly EtaTicket[], deps: DoneDependencies, stats: Stats, kindOf: KindOf, now: number,
): Map<string, EndRange> {
  const tickets = openTickets.filter(isOpen).sort((a, b) => a.seq - b.seq);
  const ids = new Set(tickets.map(ticket => ticket.id));
  const jobs = tickets.map((ticket): Job => {
    const estimate = ticketEstimate(ticket, stats, kindOf, now)!;
    const dependencies: string[] = [];
    let earliest = now;
    for (const id of ticket.depends_on) {
      if (ids.has(id)) dependencies.push(id);
      else earliest = Math.max(earliest, time(deps.get(id)) ?? now);
    }
    return { ticket, duration: estimate.left_ms ?? [estimate.p50_ms, estimate.p80_ms], dependencies, earliest };
  });
  const median = simulateEnd(jobs, 0, now);
  const upper = simulateEnd(jobs, 1, now);
  const ranges = new Map<string, EndRange>();
  for (const [id, p50] of median) {
    const p80 = upper.get(id);
    // The queue can reorder between scenarios when dependencies unblock at different times.
    if (p80 !== undefined) ranges.set(id, { p50, p80: Math.max(p50, p80) });
  }
  return ranges;
}

export function goalRows(
  tickets: readonly EtaTicket[], deps: DoneDependencies, stats: Stats, kindOf: KindOf, now: number,
): GoalRow[] {
  const byGoal = new Map<string, EtaTicket[]>();
  const finishedDeps = new Map(deps);
  for (const ticket of [...tickets].sort((a, b) => a.seq - b.seq)) {
    if (ticket.status === "done") finishedDeps.set(ticket.id, ticket.finished_at);
    const goal = goalOf(ticket);
    if (goal === null) continue;
    const group = byGoal.get(goal);
    if (group) group.push(ticket);
    else byGoal.set(goal, [ticket]);
  }
  const ends = simulate(tickets, finishedDeps, stats, kindOf, now);
  const rows: GoalRow[] = [];
  for (const [goal, group] of byGoal) {
    const counts = { done: 0, failed: 0, cancelled: 0, running: 0, queued: 0, blocked: 0 };
    let firstCreated = Infinity;
    let firstClaimed = Infinity;
    let lastFinished = -Infinity;
    let doneWeight = 0;
    let totalWeight = 0;
    let p50 = 0;
    let p80 = 0;
    let completeRange = true;
    for (const ticket of group) {
      counts[ticket.status]++;
      firstCreated = Math.min(firstCreated, time(ticket.created_at) ?? Infinity);
      firstClaimed = Math.min(firstClaimed, time(ticket.claimed_at) ?? Infinity);
      lastFinished = Math.max(lastFinished, time(ticket.finished_at) ?? -Infinity);
      if (ticket.status !== "cancelled") {
        const weight = baseEstimate(ticket, stats, kindOf).p50_ms;
        totalWeight += weight;
        if (ticket.status === "done") doneWeight += weight;
      }
      if (isOpen(ticket)) {
        const end = ends.get(ticket.id);
        if (end) {
          p50 = Math.max(p50, end.p50 - now);
          p80 = Math.max(p80, end.p80 - now);
        } else completeRange = false;
      }
    }
    const hasOpen = counts.running + counts.queued + counts.blocked > 0;
    rows.push({
      goal, total: group.length, ...counts,
      added_late: group.filter(ticket => (time(ticket.created_at) ?? -Infinity) > firstClaimed).map(ticket => ticket.id),
      eta_ms: completeRange ? { p50, p80 } : { p50: null, p80: null },
      progress: totalWeight === 0 ? 0 : doneWeight / totalWeight,
      first_created_at: Number.isFinite(firstCreated) ? new Date(firstCreated).toISOString() : null,
      finished_at: !hasOpen && Number.isFinite(lastFinished) ? new Date(lastFinished).toISOString() : null,
      creator: group.every(ticket => ticket.creator && ticket.creator === group[0].creator) ? group[0].creator! : null,
    });
  }
  return rows;
}
