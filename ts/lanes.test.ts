// The lane scheduler, its guard and the start breaker (ts/lanes.ts) with a fake clock.
import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { PassThrough } from "node:stream";
import { ErrorTail } from "./error-tail";
import { LaneScheduler, type Readings, StartBreaker, type TicketInfo, readTickets, resourceGuard, ticketConflict } from "./lanes";

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

const flush = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };
/** Moves the clock and the timers together, a second at a time. */
async function pass(seconds: number) {
  for (let i = 0; i < seconds; i++) { jest.advanceTimersByTime(1000); await flush(); }
}

function lab(lanes: number, tickets: Record<string, Partial<TicketInfo>> = {}) {
  const claims: string[] = [], logs: string[] = [], blocked: (string | null)[] = [];
  const running = new Map<string, { lane: number; end: () => void }>();
  const state: { guard?: string; blocked?: "wait" | "try"; closed: boolean; refuse: Set<string>; listing?: Promise<void> } = { closed: false, refuse: new Set() };
  const breaker = new StartBreaker(message => { blocked.push(message); scheduler.wake(); });
  const scheduler: LaneScheduler<string> = new LaneScheduler<string>({
    lanes, breaker, log: message => logs.push(message), closed: () => state.closed, quiet: () => false,
    claim: async id => { claims.push(id); await Promise.resolve(); return state.refuse.has(id) ? undefined : id; },
    run: (id, _claim, lane) => new Promise(resolve => running.set(id, { lane, end: () => { running.delete(id); resolve(); } })),
    tickets: async () => {
      await state.listing;
      return new Map(Object.entries(tickets).map(([id, info]) => [id, { id, status: "queued", paths: [], continueOf: null, ...info }]));
    },
    guard: () => state.guard, blocked: () => state.blocked,
  });
  const add = async (...ids: string[]) => { for (const id of ids) scheduler.add(id); await flush(); };
  const end = async (id: string) => { running.get(id)!.end(); await flush(); };
  return { scheduler, breaker, claims, logs, blocked, running, state, add, end, tickets, ids: () => [...running.keys()] };
}

describe("lanes", () => {
  test("one lane: strictly in the order of arrival, one after the other, a replayed assignment only once", async () => {
    const { add, end, ids, claims, state } = lab(1);
    state.guard = "never asked"; state.blocked = "wait";
    await add("a", "b", "a", "b");
    expect(ids()).toEqual(["a"]);
    await pass(60);
    expect(ids()).toEqual(["a"]);
    await add("a");
    await end("a");
    expect(ids()).toEqual(["b"]);
    await end("b");
    expect(claims).toEqual(["a", "b"]);
  });

  test("further tickets start 10 s apart, up to the lane count, and take the lowest free lane", async () => {
    const { add, end, ids, running } = lab(3, { a: {}, b: {}, c: {}, d: {} });
    await add("a", "b", "c", "d");
    expect(ids()).toEqual(["a"]);
    await pass(9);
    expect(ids()).toEqual(["a"]);
    await pass(1);
    expect(ids()).toEqual(["a", "b"]);
    await pass(10);
    expect(ids()).toEqual(["a", "b", "c"]);
    await pass(60);
    expect(ids()).toEqual(["a", "b", "c"]);
    await end("b");
    expect(ids()).toEqual(["a", "c", "d"]);
    expect([...running.values()].map(run => run.lane)).toEqual([0, 2, 1]);
  });

  test("overlapping paths and continue_of (through the chain) wait, others pass them, and a ticket's end lets them go", async () => {
    const { add, end, ids } = lab(4, { a: { status: "running", paths: ["ts/core.ts"] }, overlap: { paths: ["ts/**"] }, done: { status: "done", continueOf: "a" },
      chain: { continueOf: "done" }, free: { paths: ["docs"] }, after: { continueOf: "overlap" } });
    await add("a", "overlap", "chain", "after", "free");
    await pass(45);
    expect(ids()).toEqual(["a", "free"]);
    await end("a");
    await pass(25);
    expect(ids()).toEqual(["free", "overlap", "chain"]);
    await end("overlap");
    await pass(10);
    expect(ids()).toEqual(["free", "chain", "after"]);
  });

  test("the guard holds the second ticket, never the first, and the 30-second check lets it go", async () => {
    const { add, ids, state } = lab(2, { a: {}, b: {} });
    state.guard = "no memory";
    await add("a", "b");
    await pass(100);
    expect(ids()).toEqual(["a"]);
    state.guard = undefined;
    await pass(30);
    expect(ids()).toEqual(["a", "b"]);
  });

  test("nothing is claimed twice or lost when ends, replays and the timer race with a slow listing", async () => {
    const all = Array.from({ length: 12 }, (_, i) => `t${i}`);
    const { add, end, ids, claims, state, scheduler } = lab(4, Object.fromEntries(all.map(id => [id, {}])));
    state.refuse.add("t5");
    for (const id of all) await add(id);
    for (let round = 0; round < 40; round++) {
      const gate = Promise.withResolvers<void>();
      state.listing = gate.promise;
      await pass(10);
      const first = ids()[0];
      if (first && round % 2) void end(first);
      await add(...all.slice(6).filter(id => scheduler.has(id)));
      scheduler.wake(); scheduler.wake();
      gate.resolve();
      await flush();
      expect(ids().length).toBeLessThanOrEqual(4);
    }
    expect([...claims].sort()).toEqual([...all].sort());
  });

  test("a failed listing is tried again; clear() forgets the queue and the timer", async () => {
    const { add, ids, state, scheduler, claims } = lab(2, { a: {}, b: {} });
    state.listing = Promise.reject(new Error("offline"));
    state.listing.catch(() => {});
    await add("a", "b");
    await pass(20);
    expect(ids()).toEqual(["a"]);
    state.listing = undefined;
    await pass(30);
    expect(ids()).toEqual(["a", "b"]);
    await add("c");
    state.closed = true;
    scheduler.clear();
    await pass(60);
    expect(claims).toEqual(["a", "b"]);
    expect(scheduler.has("c")).toBe(false);
  });

  test("a blocked account: no claims until it clears; a billing block is tried every 5 minutes with nothing running", async () => {
    const { add, end, ids, state } = lab(2, { a: {}, b: {}, c: {} });
    state.blocked = "wait";
    await add("a", "b");
    await pass(120);
    expect(ids()).toEqual([]);
    state.blocked = "try";
    await pass(150);
    expect(ids()).toEqual([]);
    await pass(30);
    expect(ids()).toEqual(["a"]);
    await pass(400);
    expect(ids()).toEqual(["a"]);
    await end("a");
    expect(ids()).toEqual(["b"]);
    await add("c");
    await end("b");
    await pass(299);
    expect(ids()).toEqual([]);
    await pass(1);
    expect(ids()).toEqual(["c"]);
  });
});

test("the breaker: three silent deaths stop the claims, one ticket every 5 minutes, one that works clears it", async () => {
  const { add, end, ids, claims, breaker, blocked } = lab(1);
  const ids10 = Array.from({ length: 10 }, (_, i) => `t${i}`);
  await add(...ids10);
  const die = async (ms = 1000) => { const id = ids()[0]!; breaker.ended({ ms, output: false, detail: "no login" }); await end(id); };
  await die(); await die();
  // A long silent ticket starts the count again.
  await die(15_000);
  await die(); await die();
  expect(blocked).toEqual([]);
  await die();
  expect(blocked).toEqual(["3 tickets in a row failed because the agent process died at start. Not claiming tickets; "
    + "trying one every 5 minutes. Last error: no login"]);
  await pass(299);
  expect(claims.length).toBe(6);
  await pass(1);
  expect(ids()).toEqual(["t6"]);
  await die();
  await pass(299);
  expect(ids()).toEqual([]);
  await pass(1);
  expect(ids()).toEqual(["t7"]);
  breaker.worked();
  expect(blocked.at(-1)).toBe(null);
  await end("t7");
  expect(ids()).toEqual(["t8"]);
  expect(blocked.length).toBe(2);
});

test("the breaker with nothing queued: the worker is available again after 5 minutes, and the next ticket is the try", async () => {
  const { add, end, ids, breaker, blocked } = lab(2);
  const die = async () => { const id = ids()[0]!; breaker.ended({ ms: 1000, output: false }); await end(id); };
  for (const id of ["a", "b", "c"]) { await add(id); await die(); }
  expect(blocked.length).toBe(1);
  await pass(299);
  expect(blocked.length).toBe(1);
  await pass(1);
  expect(blocked.slice(1)).toEqual([null]);
  expect(breaker.open).toBe(true);
  await pass(600);
  expect(blocked.length).toBe(2);
  // Two come: one is the try, the other waits.
  await add("d", "e");
  expect(ids()).toEqual(["d"]);
  await die();
  expect(blocked.length).toBe(3);
  expect(blocked[2]).toBe(blocked[0]!);
  await pass(299);
  expect(ids()).toEqual([]);
  await pass(1);
  expect(ids()).toEqual(["e"]);
  breaker.worked();
  expect(blocked.slice(3)).toEqual([null]);
  expect(breaker.open).toBe(false);
});

test("the breaker's stored state: a block still running is announced, one whose try is due is not", () => {
  for (const [nextTry, told] of [[Date.now() + 60_000, ["dead"]], [Date.now() - 1, []]] as const) {
    const messages: (string | null)[] = [];
    const breaker = new StartBreaker(message => messages.push(message), Date.now,
      { load: () => ({ failures: 2, nextTry, message: "dead" }), save: () => {} });
    breaker.announce();
    expect(messages).toEqual([...told]);
    expect(breaker.open).toBe(true);
    breaker.ended({ ms: 10, output: false });
    expect(messages).toEqual(["dead"]);
  }
});

test("the last stderr line: a long line is cut at its end, so a secret keeps the start cleanMessage knows it by", () => {
  const stream = new PassThrough();
  const tail = new ErrorTail(stream);
  const secret = "sk-ant-" + "Zq9".repeat(20);
  stream.emit("data", `first\n${"x".repeat(20)} ${secret}${" y".repeat(2033)}\n`);
  stream.emit("data", "  \n");
  // The last 4096 characters would begin inside the secret.
  const line = tail.line({});
  expect(line).toContain("xxxx");
  expect(line).not.toContain("Zq9");
});

test("resourceGuard: memory, load, and quota windows but Fable's and those already reset", () => {
  const readings = (freeMb: number | undefined, load: number): Readings => ({ freeMb: () => freeMb, load: () => load, cpus: () => 4 });
  const window = (id: string, used_percent: number, resets_at: string | null = null) => ({ id, label: id, used_percent, resets_at });
  const now = Date.parse("2027-01-02T12:00:00Z");
  const reason = (free: number | undefined, load: number, ...windows: ReturnType<typeof window>[]) => resourceGuard(3000, windows, readings(free, load), now);
  expect(reason(3000, 5.9, window("five_hour", 84))).toBeUndefined();
  expect(reason(2999, 0)).toContain("3000 MB");
  expect(reason(undefined, 0)).toContain("unknown");
  expect(reason(9000, 6)).toContain("load");
  expect(reason(9000, 0, window("five_hour", 85))).toContain("five_hour");
  expect(reason(9000, 0, window("seven_day_fable", 99), window("five_hour", 99, "2027-01-02T11:59:00Z"))).toBeUndefined();
});

test("a ticket the broker does not list waits, and readTickets reads on for a continue chain", async () => {
  const rows = Array.from({ length: 250 }, (_, i) => ({ id: `t${249 - i}`, status: "done", paths: [], continue_of: i === 0 ? "t30" : null }));
  const offsets: number[] = [];
  const known = await readTickets(async ({ limit, offset }) => { offsets.push(offset); return { tasks: rows.slice(offset, offset + limit) }; }, ["t249"]);
  expect(offsets).toEqual([0, 100, 200]);
  expect(known.get("t30")?.status).toBe("done");
  expect(ticketConflict("gone", [], [], known)).toContain("does not list");
});
