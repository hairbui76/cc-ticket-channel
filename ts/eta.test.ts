import { expect, test } from "bun:test";
import {
  durationStats, goalRows, runningProgress, simulate, ticketEstimate, type EtaTicket,
  type HistoryRow,
} from "./eta";

const NOW = Date.UTC(2026, 11, 9);
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const at = (offset: number) => new Date(NOW + offset).toISOString();
const kindOf = (worker: string) => worker === "one" ? "codex" as const : "claude" as const;
const emptyStats = () => durationStats([], NOW);

function ticket(id: string, overrides: Partial<EtaTicket> = {}): EtaTicket {
  return {
    id, worker: "one", status: "queued", tier: null, size: "S", goal: null, seq: 1,
    created_at: at(-MINUTE), claimed_at: null, finished_at: null, depends_on: [], ...overrides,
  };
}

function historical(minutes: number, overrides: Partial<HistoryRow> = {}): HistoryRow {
  return {
    ...ticket("past", { status: "done", claimed_at: at(-minutes * MINUTE), finished_at: at(0) }),
    kind: "codex", ...overrides,
  };
}

test("interpolates p50 and p80 within a size and worker kind", () => {
  const history = [4, 1, 5, 3, 2].map(n => historical(n));
  history.push(historical(40, { kind: "claude" }), historical(50, { size: "M" }));
  const stats = durationStats(history, NOW);
  expect(ticketEstimate(ticket("new"), stats, kindOf, NOW)).toEqual({
    p50_ms: 180_000, p80_ms: 252_000, basis: "size+kind", n: 5,
  });
});

test("pools size samples when a worker kind is sparse", () => {
  const history = [1, 2, 3, 4, 5].map(n => historical(n, {
    kind: n > 2 ? "claude" : "codex", size: null, tier: "S",
  }));
  expect(ticketEstimate(ticket("new", { tier: "L" }), durationStats(history, NOW), kindOf, NOW)).toEqual({
    p50_ms: 180_000, p80_ms: 252_000, basis: "size", n: 5,
  });
});

test("defaults when too few completed durations fall in the requested window", () => {
  const history = [
    ...Array.from({ length: 4 }, () => historical(1, { size: null })),
    historical(2, { size: null, claimed_at: at(-3 * DAY - 2 * MINUTE), finished_at: at(-3 * DAY) }),
    historical(2, { size: null, status: "failed" }),
    historical(2, { size: null, claimed_at: null }),
    historical(2, { size: null, finished_at: at(MINUTE) }),
    historical(2, { size: null, finished_at: at(-3 * MINUTE) }),
  ];
  const current = ticket("new", { size: null });
  expect(ticketEstimate(current, durationStats(history, NOW, 2), kindOf, NOW)).toEqual({
    p50_ms: 438_000, p80_ms: 906_000, basis: "default", n: 0,
  });
  expect(ticketEstimate(current, durationStats(history, NOW), kindOf, NOW)?.n).toBe(5);
});

test("keeps the running bar at one during overtime and extends the end range", () => {
  const running = ticket("g1-run", { status: "running", claimed_at: at(-4 * MINUTE) });
  const estimate = ticketEstimate(running, emptyStats(), kindOf, NOW);
  expect(estimate).toEqual({
    p50_ms: 84_000, p80_ms: 180_000, basis: "default", n: 0,
    elapsed_ms: 240_000, left_ms: [0, 60_000], overtime_ms: 60_000,
  });
  expect(runningProgress(estimate!)).toBe(1);
  expect(simulate([running], new Map(), emptyStats(), kindOf, NOW).get(running.id))
    .toEqual({ p50: NOW, p80: NOW + 60_000 });
  const large = ticket("large", { size: "L", status: "running", claimed_at: at(-24 * MINUTE) });
  expect(ticketEstimate(large, emptyStats(), kindOf, NOW)?.left_ms).toEqual([0, 211_500]);
});

test("subtracts elapsed time up to the p80 boundary", () => {
  const running = ticket("run", { status: "running", claimed_at: at(-90_000) });
  const mid = ticketEstimate(running, emptyStats(), kindOf, NOW)!;
  expect(mid.left_ms).toEqual([0, 90_000]);
  expect(runningProgress(mid)).toBe(0.5);
  const boundary = ticketEstimate(running, emptyStats(), kindOf, NOW + 90_000)!;
  expect(boundary.left_ms).toEqual([0, 0]);
  expect(boundary.overtime_ms).toBeUndefined();
  expect(runningProgress(boundary)).toBe(1);
});

test("serializes a running ticket and queued tickets in claim order", () => {
  const tickets = [
    ticket("late", { seq: 3 }),
    ticket("run", { seq: 4, status: "running", claimed_at: at(-30_000) }),
    ticket("next", { seq: 2 }),
  ];
  const ends = simulate(tickets, new Map(), emptyStats(), kindOf, NOW);
  expect(ends.get("next")).toEqual({ p50: NOW + 138_000, p80: NOW + 330_000 });
  expect(ends.get("late")).toEqual({ p50: NOW + 222_000, p80: NOW + 510_000 });
});

test("waits for a cross-worker dependency chain and allows a ready ticket to run first", () => {
  const tickets = [
    ticket("blocked", { status: "blocked", depends_on: ["root", "done", "missing"] }),
    ticket("ready", { seq: 2 }),
    ticket("root", { seq: 3, worker: "two", size: "M" }),
    ticket("last", { seq: 4, worker: "two", status: "blocked", depends_on: ["blocked"] }),
  ];
  const ends = simulate(tickets, new Map([["done", at(-500)]]), emptyStats(), kindOf, NOW);
  expect(ends.get("ready")).toEqual({ p50: NOW + 84_000, p80: NOW + 180_000 });
  expect(ends.get("blocked")).toEqual({ p50: NOW + 522_000, p80: NOW + 1_086_000 });
  expect(ends.get("last")).toEqual({ p50: NOW + 606_000, p80: NOW + 1_266_000 });
});

test("keeps reported ends ordered when the simulations claim tickets in different orders", () => {
  const tickets = [
    ticket("g1-blocked", { seq: 1, status: "blocked", depends_on: ["root"] }),
    ticket("ready", { seq: 2, size: "L" }),
    ticket("run", { seq: 3, size: "L", status: "running", claimed_at: at(-780_000) }),
    ticket("root", { seq: 4, worker: "two" }),
  ];
  const ends = simulate(tickets, new Map(), emptyStats(), kindOf, NOW);
  // The ready ticket runs first in the p50 pass and second in the p80 pass.
  expect(ends.get("ready")).toEqual({ p50: NOW + 912_000, p80: NOW + 2_196_000 });
  expect(ends.get("g1-blocked")).toEqual({ p50: NOW + 996_000, p80: NOW + 996_000 });
  expect(goalRows(tickets, new Map(), emptyStats(), kindOf, NOW)[0].eta_ms)
    .toEqual({ p50: 996_000, p80: 996_000 });
});

test("shares one worker queue across goals and includes work without a goal", () => {
  const tickets = [
    ticket("g1-first"),
    ticket("ungrouped", { seq: 2 }),
    ticket("g1-explicit", { seq: 3, goal: "other" }),
  ];
  const rows = goalRows(tickets, new Map(), emptyStats(), kindOf, NOW);
  expect(rows.map(({ goal, eta_ms }) => [goal, eta_ms])).toEqual([
    ["g1", { p50: 84_000, p80: 180_000 }],
    ["other", { p50: 252_000, p80: 540_000 }],
  ]);
});

test("counts additions after the first claim and excludes cancelled work from progress", () => {
  const tickets = [
    ticket("g1-old", { status: "done", created_at: at(-100), claimed_at: at(-80), finished_at: at(-30) }),
    ticket("g1-late", { seq: 3, status: "failed", created_at: at(-60), finished_at: at(-5) }),
    ticket("g1-cancelled", { seq: 2, status: "cancelled", size: "L", created_at: at(-80), finished_at: at(-10) }),
  ];
  expect(goalRows(tickets, new Map(), emptyStats(), kindOf, NOW)).toEqual([{
    goal: "g1", total: 3, done: 1, failed: 1, cancelled: 1, running: 0, queued: 0, blocked: 0,
    added_late: ["g1-late"], eta_ms: { p50: 0, p80: 0 }, progress: 0.5,
    first_created_at: at(-100), finished_at: at(-5), creator: null,
  }]);
});

test("names a goal's creator only when one app created every ticket of it", () => {
  const tickets = [
    ticket("app-r1-a", { goal: "app-r1", creator: "app" }),
    ticket("app-r1-b", { seq: 2, goal: "app-r1", creator: "app" }),
    ticket("mix-a", { seq: 3, goal: "mix", creator: "app" }),
    ticket("mix-b", { seq: 4, goal: "mix" }),
  ];
  expect(goalRows(tickets, new Map(), emptyStats(), kindOf, NOW).map(({ goal, creator }) => [goal, creator]))
    .toEqual([["app-r1", "app"], ["mix", null]]);
});

test("reports zero progress for a fully cancelled goal and no finish time while open", () => {
  const tickets = [
    ticket("g4-cancelled", { status: "cancelled", finished_at: at(-10) }),
    ticket("g5-done", { status: "done", finished_at: at(-5) }),
    ticket("g5-run", { status: "running", claimed_at: at(-10) }),
  ];
  const rows = goalRows(tickets, new Map(), emptyStats(), kindOf, NOW);
  expect(rows.map(({ progress, finished_at }) => [progress, finished_at])).toEqual([
    [0, at(-10)], [0.5, null],
  ]);
});
