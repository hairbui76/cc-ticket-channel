// Goal 28 (dash-eta): the broker side of ts/eta.ts for the dashboard. The history statistics and
// the workers' kinds are cached (at most one history query per STATS_TTL_MS, dropped when a ticket
// finishes); a request reads only its own tickets, or for /api/goals the open tickets and the
// tickets of the goals shown.
import type { Sql } from "./db";
import { iso } from "./db";
import {
  type DoneDependencies, type EtaTicket, type Estimate, type GoalRow, type HistoryRow, type Stats,
  durationStats, goalRows, ticketEstimate,
} from "./eta";
import type { Kind } from "./model-tiers";
import { tierKind } from "./ticket-model";

/** History statistics are recomputed at most this often (and after a finish). */
export const STATS_TTL_MS = 60_000;
/** GET /api/goals answers from one computation for this long (concurrent requests share it). */
export const GOALS_TTL_MS = 2_000;
/** A finished goal stays on /api/goals this long after its last ticket ended. */
export const FINISHED_GOAL_MS = 6 * 60 * 60 * 1000;
/**
 * The SQL twin of ticket-model.ts goalOf: the stored goal, else the ID's prefix before its first '-'
 * when that is 'g' and 1 to 63 ASCII digits (/^(g\d{1,63})-/). No regex: a per-row regex made a
 * 2000-row scan take ~25 ms.
 */
export const GOAL_SQL = "coalesce(goal, CASE WHEN id LIKE 'g%-%' AND length(split_part(id, '-', 1)) BETWEEN 2 AND 64"
  + " AND ltrim(substr(split_part(id, '-', 1), 2), '0123456789') = '' THEN split_part(id, '-', 1) END)";

const OPEN = "('queued','blocked','running')";
const ETA_COLUMNS = "seq,id,worker,status,tier,size,goal,created_at,claimed_at,finished_at,"
  + "(SELECT array_agg(d.depends_on) FROM ticket_dependencies d WHERE d.ticket_id = tickets.id) AS deps";

type Snapshot = { stats: Stats; kinds: Map<string, Kind>; at: number };
/** The ticket fields ticketEstimate needs (a dashboard ticket row has them all). */
export type EstimateInput = Pick<EtaTicket, "id" | "worker" | "status" | "tier" | "size" | "claimed_at">;

type EtaTicketRow = Pick<EtaTicket, "id" | "worker" | "status" | "tier" | "size" | "goal"> & {
  seq: number | bigint;
  created_at: Date | null;
  claimed_at: Date | null;
  finished_at: Date | null;
  deps: string[] | null;
  creator?: string | null;
};

function etaTicket(row: EtaTicketRow): EtaTicket {
  return {
    id: row.id, worker: row.worker, status: row.status, tier: row.tier ?? null,
    size: row.size ?? null, goal: row.goal ?? null, seq: Number(row.seq),
    created_at: iso(row.created_at), claimed_at: iso(row.claimed_at), finished_at: iso(row.finished_at),
    depends_on: row.deps ?? [],
  };
}

export class EtaService {
  private snapshot: Snapshot | null = null;
  private loading: Promise<Snapshot> | null = null;
  /** Bumped by invalidate(), so a load that started before a finish is not kept as fresh. */
  private generation = 0;
  /** Each worker's last known kind: a worker that is offline now keeps the kind of its last pin. */
  private lastKinds = new Map<string, Kind>();
  private goalsCache: { at: number; value: Promise<{ now: number; goals: GoalRow[] }> } | null = null;
  /** Test hook: counts history queries. */
  historyQueries = 0;

  constructor(private sql: Sql, private days = 14, private clock: () => number = Date.now) {}

  /** A ticket finished: the next read recomputes the statistics. */
  invalidate(): void {
    this.generation++;
    this.snapshot = null;
    this.loading = null;
    this.goalsCache = null;
  }

  /** A ticket changed (assigned, claimed, cancelled, ...): the next GET /api/goals recomputes its rows. */
  dropGoals(): void {
    this.goalsCache = null;
  }

  private async current(): Promise<Snapshot> {
    const now = this.clock();
    if (this.snapshot && now - this.snapshot.at < STATS_TTL_MS) return this.snapshot;
    if (!this.loading) {
      const generation = this.generation;
      const loading = this.load(now).then(snapshot => {
        if (generation === this.generation) this.snapshot = snapshot;
        return snapshot;
      }).finally(() => { if (this.loading === loading) this.loading = null; });
      this.loading = loading;
    }
    return this.loading;
  }

  private async load(now: number): Promise<Snapshot> {
    for (const row of await this.sql`SELECT actor, kind FROM actor_sessions`) {
      const kind = tierKind(row.kind);
      if (kind) this.lastKinds.set(row.actor, kind);
    }
    const kinds = new Map(this.lastKinds);
    this.historyQueries++;
    const cutoff = new Date(now - this.days * 24 * 60 * 60 * 1000);
    const rows = await this.sql`SELECT worker, status, tier, size, claimed_at, finished_at FROM tickets
      WHERE status='done' AND claimed_at IS NOT NULL AND finished_at >= ${cutoff}`;
    const history: HistoryRow[] = rows.map((row: any) => ({
      status: row.status, tier: row.tier ?? null, size: row.size ?? null,
      claimed_at: iso(row.claimed_at), finished_at: iso(row.finished_at), kind: kinds.get(row.worker) ?? null,
    }));
    return { stats: durationStats(history, now, this.days), kinds, at: now };
  }

  /** The eta of each ticket (null unless queued, blocked or running) and the server time they are for. */
  async estimates<T extends EstimateInput>(tickets: readonly T[]): Promise<{ now: number; etas: (Estimate | null)[] }> {
    const { stats, kinds } = await this.current();
    const now = this.clock();
    const kindOf = (worker: string) => kinds.get(worker) ?? null;
    const etas = tickets.map(ticket => ticketEstimate(
      { ...ticket, goal: null, seq: 0, created_at: null, finished_at: null, depends_on: [] }, stats, kindOf, now));
    return { now, etas };
  }

  /** GET /api/goals: goals with open tickets, and goals whose last ticket ended in the last 6 hours. */
  goals(creator?: string): Promise<{ now: number; goals: GoalRow[] }> {
    if (creator !== undefined) return this.computeGoals(creator);
    const now = this.clock();
    if (this.goalsCache && now - this.goalsCache.at < GOALS_TTL_MS) return this.goalsCache.value;
    const cache = { at: now, value: this.computeGoals() };
    this.goalsCache = cache;
    cache.value.catch(() => { if (this.goalsCache === cache) this.goalsCache = null; });
    return cache.value;
  }

  private async computeGoals(creator?: string): Promise<{ now: number; goals: GoalRow[] }> {
    const { stats, kinds } = await this.current();
    const now = this.clock();
    const since = new Date(now - FINISHED_GOAL_MS);
    // Every open ticket (each worker's queue holds tickets of every goal) and every ticket of a
    // goal that has an open ticket or one finished since `since`.
    const scope = creator === undefined ? "" : " AND creator = $2";
    const rows = await this.sql.unsafe<EtaTicketRow[]>(`WITH shown AS (
        SELECT DISTINCT ${GOAL_SQL} AS g FROM tickets WHERE (status IN ${OPEN} OR finished_at >= $1)${scope})
      SELECT ${ETA_COLUMNS}${creator === undefined ? "" : ",creator"} FROM tickets
      WHERE status IN ${OPEN} OR (${GOAL_SQL} IN (SELECT g FROM shown WHERE g IS NOT NULL)${scope})`,
      creator === undefined ? [since] : [since, creator]);
    // Other creators' open tickets still take up worker time. An empty label keeps them out of the
    // app's groups and prevents goalOf from deriving a label from their IDs.
    const tickets = rows.map(row => etaTicket(creator !== undefined && row.creator !== creator ? { ...row, goal: "" } : row));
    // Dependencies outside the snapshot: a done one's end bounds its dependent's start.
    const known = new Set(tickets.map(ticket => ticket.id));
    const outside = [...new Set(tickets.filter(t => t.status === "queued" || t.status === "blocked")
      .flatMap(t => t.depends_on).filter(id => !known.has(id)))];
    const deps = new Map<string, string | null>();
    if (outside.length) {
      for (const row of await this.sql`SELECT id, finished_at FROM tickets WHERE id = ANY(${outside}) AND status='done'`) {
        deps.set(row.id, iso(row.finished_at));
      }
    }
    const kindOf = (worker: string) => kinds.get(worker) ?? null;
    const goals = goalRows(tickets, deps as DoneDependencies, stats, kindOf, now).filter(row =>
      (creator === undefined || row.goal !== "")
      && (row.finished_at === null ? row.running + row.queued + row.blocked > 0 : Date.parse(row.finished_at) >= since.getTime()));
    goals.sort((a, b) => (a.first_created_at ?? "").localeCompare(b.first_created_at ?? "") || a.goal.localeCompare(b.goal));
    return { now, goals };
  }
}
