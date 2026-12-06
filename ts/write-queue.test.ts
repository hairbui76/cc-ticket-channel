// The single write queue (ts/write-queue.ts) against a throwaway PostgreSQL database
// (TEST_DATABASE_URL, see ts/testing.ts): serial execution, FIFO, the bound, per-job rollback,
// the one 40P01 retry (injected and real), the slow-job warning, stats, re-entrancy (including
// concurrent nested calls, finalization races, unawaited grandchildren and lazy queries), afterCommit
// hooks, the job timeout (rollback, backend terminate, the blocked state, no COMMIT timeout) and drain.
// Ordering-sensitive tests wait on barriers (gates, or polling pg_locks / pg_stat_activity for a
// lock wait), never on a fixed sleep.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { connect, type Db, type Sql } from "./db";
import { createTestDatabase, dropTestDatabase, waitFor } from "./testing";
import { WriteQueue, WriteQueueBlocked, WriteQueueClosed, WriteQueueDrainTimeout, WriteQueueFull, WriteQueueTimeout, sqlState } from "./write-queue";

let url = "";
let sql: Sql;

beforeAll(async () => {
  url = await createTestDatabase("write_queue");
  sql = connect(url, 6);
  await sql`CREATE TABLE wq_log (seq bigserial PRIMARY KEY, n int NOT NULL, caller text,
    txid bigint NOT NULL DEFAULT txid_current(), started timestamptz, ended timestamptz)`;
  await sql`CREATE TABLE wq_rows (id int PRIMARY KEY, v bigint NOT NULL DEFAULT 0)`;
  // A commit gate: a transaction that inserted into wq_gate takes advisory lock 4242 at COMMIT
  // (a deferred constraint trigger), so a test holding that lock can hold a job inside its COMMIT.
  await sql.unsafe(`CREATE TABLE wq_gate (id int);
    CREATE FUNCTION wq_commit_gate() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN PERFORM pg_advisory_xact_lock(4242); RETURN NULL; END $$;
    CREATE CONSTRAINT TRIGGER wq_gate_commit AFTER INSERT ON wq_gate DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION wq_commit_gate();`);
});
afterAll(async () => {
  await sql?.close();
  if (url) await dropTestDatabase(url);
});
beforeEach(async () => {
  await sql`TRUNCATE wq_log RESTART IDENTITY`;
  await sql`DELETE FROM wq_gate`;
  await sql`DELETE FROM wq_rows`;
  await sql`INSERT INTO wq_rows(id) SELECT generate_series(1, 5)`;
});

function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { open, opened };
}
const until = (check: () => boolean | Promise<boolean>, what: string, timeoutMs = 10_000) =>
  waitFor(check, what, { timeoutMs, intervalMs: 2 });
/** Hold every COMMIT of a transaction that wrote to wq_gate until release(). */
async function holdCommits() {
  const held = gate(), release = gate();
  const holder = sql.begin(async tx => { await tx`SELECT pg_advisory_xact_lock(4242)`; held.open(); await release.opened; });
  await held.opened;
  return {
    blocked: () => until(async () => (await sql`SELECT count(*)::int AS n FROM pg_locks
      WHERE locktype = 'advisory' AND objid = 4242 AND NOT granted
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`)[0].n > 0, "a COMMIT to block on the gate"),
    release: async () => { release.open(); await holder; },
  };
}
/** `sql`, except that a transaction whose callback throws holds off its ROLLBACK (keeping its locks) until release(). */
function stallRollbacks() {
  const stall = gate();
  const wrapped = new Proxy(sql, {
    get: (target, key) => key === "begin"
      ? (callback: (tx: Db) => Promise<unknown>) => target.begin(async tx => {
        try { return await callback(tx); } catch (error) { await stall.opened; throw error; }
      })
      : Reflect.get(target, key, target),
  });
  return { sql: wrapped as Sql, release: stall.open };
}
/**
 * Sample until stop(): the most client backends of this database holding a transaction id at once,
 * and lock waits seen. pg_stat_activity is not an atomic snapshot (it reads backend after backend,
 * so under load one scan can show a transaction that has already ended next to one that began after
 * it). So after each scan a snapshot is taken (pg_current_snapshot(), one atomic read of the proc
 * array), and a scanned transaction id counts only if it is still in progress in that later snapshot
 * (in xip, or at or above xmax: nothing that high has ended yet): the ones counted were all open at
 * that one instant. Autovacuum workers (ANALYZE takes a transaction id) and other databases (other
 * test shards) are not the queue's writers and do not count.
 */
function watchWriters() {
  let stop = false, peak = 0, lockWaits = 0;
  const done = (async () => {
    while (!stop) {
      const backends: { xid: string | null; waiting: boolean }[] = await sql`SELECT backend_xid::text AS xid,
          wait_event_type IS NOT DISTINCT FROM 'Lock' AS waiting
        FROM pg_stat_activity WHERE datname = current_database() AND backend_type = 'client backend'
          AND pid <> pg_backend_pid()`;
      const [{ snap }] = await sql`SELECT pg_current_snapshot()::text AS snap`;
      const [, xmaxText, xipText] = (snap as string).split(":");
      const xmax = BigInt(xmaxText!), xip = new Set((xipText ?? "").split(",").filter(Boolean).map(BigInt));
      // backend_xid is 32 bits; place it in xmax's epoch (or the one before). An xid just past an epoch
      // wrap lands too low and is not counted: a miss at worst, never a false count.
      const full = (xid: string) => {
        const x = (xmax & ~0xffffffffn) | BigInt(xid);
        return x > xmax + 0x80000000n ? x - 0x100000000n : x;
      };
      const row = {
        writers: backends.filter(b => b.xid !== null && (xip.has(full(b.xid)) || full(b.xid) >= xmax)).length,
        waits: backends.filter(b => b.waiting).length,
      };
      peak = Math.max(peak, row.writers);
      lockWaits += row.waits;
      await Bun.sleep(1);
    }
  })();
  return { stop: async () => { stop = true; await done; return { peak, lockWaits }; } };
}
/**
 * The queue's job clock, driven by the test: a job of JOB_MS arms a timer of (just under) JOB_MS,
 * and a timeoutGraceMs of GRACE_MS a timer of GRACE_MS. Both are captured and fire only on fire(),
 * never on their own, so a job is timed out (and its grace ends) exactly when the test says, never
 * while it is still taking its locks. Every other timer is untouched.
 */
const JOB_MS = 3_600_000, GRACE_MS = 2 * JOB_MS;
type Clock = "job" | "grace";
function jobClock() {
  const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  const armed = new Map<unknown, { kind: Clock; fn: () => void }>();
  const kindOf = (ms: unknown): Clock | null => typeof ms !== "number" ? null
    : ms > JOB_MS - 60_000 && ms <= JOB_MS ? "job" : ms === GRACE_MS ? "grace" : null;
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const kind = kindOf(ms);
    if (!kind) return realSet(fn, ms, ...args);
    const handle = realSet(() => {}, ms);
    (handle as { unref?: () => void }).unref?.();
    armed.set(handle, { kind, fn: () => fn(...args) });
    return handle;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((handle?: Parameters<typeof clearTimeout>[0]) => {
    armed.delete(handle);
    realClear(handle);
  }) as typeof clearTimeout;
  return {
    /** How many timers of this kind are armed. */
    armed: (kind: Clock) => [...armed.values()].filter(t => t.kind === kind).length,
    /** Time out the one running job ("job"), or end its grace ("grace"), now. */
    fire(kind: Clock = "job") {
      const mine = [...armed].filter(([, t]) => t.kind === kind);
      expect(mine.length).toBe(1);
      const [[handle, { fn }]] = mine;
      armed.delete(handle);
      realClear(handle as Parameters<typeof clearTimeout>[0]);
      fn();
    },
    restore() { globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; },
  };
}
const logged = async () => (await sql`SELECT n FROM wq_log ORDER BY seq`).map((r: { n: number }) => r.n);
const inject40P01 = `DO $$ BEGIN RAISE EXCEPTION 'injected deadlock' USING ERRCODE = '40P01'; END $$`;

describe("serial execution and order", () => {
  test("jobs never overlap: an in-process probe and the jobs' own transaction timestamps agree", async () => {
    const queue = new WriteQueue(sql);
    let active = 0, peak = 0;
    const jobs = Array.from({ length: 40 }, (_, n) => queue.run("probe", `c${n % 4}`, async tx => {
      peak = Math.max(peak, ++active);
      const [{ started }] = await tx`SELECT clock_timestamp() AS started`;
      await tx`SELECT pg_sleep(0.003)`;
      await tx`INSERT INTO wq_log(n, started, ended) VALUES (${n}, ${started}, clock_timestamp())`;
      active--;
      return n;
    }));
    expect(await Promise.all(jobs)).toEqual(Array.from({ length: 40 }, (_, n) => n));
    expect(peak).toBe(1);
    // Every job is its own transaction, and each one started after the previous one had ended.
    const rows = await sql`SELECT txid, started, ended FROM wq_log ORDER BY started`;
    expect(new Set(rows.map((r: { txid: string }) => String(r.txid))).size).toBe(40);
    for (let i = 1; i < rows.length; i++) {
      expect(new Date(rows[i].started).getTime()).toBeGreaterThanOrEqual(new Date(rows[i - 1].ended).getTime());
    }
  });

  test("FIFO overall, so FIFO per caller, even when early jobs are slow", async () => {
    const queue = new WriteQueue(sql);
    const callers = ["alice", "bob", "carol"];
    await Promise.all(Array.from({ length: 60 }, (_, n) => queue.run("fifo", callers[n % 3]!, async tx => {
      if (n % 7 === 0) await tx`SELECT pg_sleep(0.01)`;
      await tx`INSERT INTO wq_log(n, caller) VALUES (${n}, ${callers[n % 3]!})`;
    })));
    expect(await logged()).toEqual(Array.from({ length: 60 }, (_, n) => n));
    for (const caller of callers) {
      const mine = (await sql`SELECT n FROM wq_log WHERE caller = ${caller} ORDER BY seq`).map((r: { n: number }) => r.n);
      expect(mine).toEqual([...mine].sort((a, b) => a - b));
      expect(mine).toHaveLength(20);
    }
  });

  test("FIFO across a 40P01 retry: the retried job commits before the next job starts", async () => {
    const queue = new WriteQueue(sql, { log: () => {}, retryJitterMs: [30, 30] });
    let attempts = 0;
    const first = queue.run("a", "x", async tx => {
      const attempt = ++attempts;
      await tx`INSERT INTO wq_log(n) VALUES (${attempt})`;
      if (attempt === 1) await tx.unsafe(inject40P01);
    });
    const second = queue.run("b", "x", async tx => {
      // By now the retry has committed: the first job's row (from attempt 2) is visible here.
      const seen = (await tx`SELECT n FROM wq_log ORDER BY seq`).map((r: { n: number }) => r.n);
      await tx`INSERT INTO wq_log(n) VALUES (10)`;
      return { attempts, seen };
    });
    await first;
    expect(await second).toEqual({ attempts: 2, seen: [2] });
    expect(await logged()).toEqual([2, 10]);
  });
});

describe("the bound", () => {
  test("beyond `limit` waiting jobs run() rejects at once with a 503; the running job is not counted", async () => {
    const queue = new WriteQueue(sql, { limit: 5 });
    const hold = gate(), started = gate();
    const running = queue.run("block", "t", async tx => { started.open(); await hold.opened; await tx`SELECT 1`; return "first"; });
    await started.opened;
    const waiting = Array.from({ length: 5 }, (_, n) => queue.run("fill", "t", async tx => {
      await tx`INSERT INTO wq_log(n) VALUES (${n})`; return n;
    }));
    expect(queue.depth).toBe(5);
    const before = performance.now();
    const refused = await queue.run("over", "t", async () => "never").then(() => null, error => error);
    expect(performance.now() - before).toBeLessThan(50);
    expect(refused).toBeInstanceOf(WriteQueueFull);
    expect(refused.status).toBe(503);
    expect(refused.message).toContain("5 writes are already waiting");
    expect(queue.stats()).toMatchObject({ depth: 5, maxDepth: 5, limit: 5, rejected: 1, running: { label: "block", caller: "t" } });
    hold.open();
    expect(await running).toBe("first");
    expect(await Promise.all(waiting)).toEqual([0, 1, 2, 3, 4]);
    // Once there is room again, run() accepts.
    expect(await queue.run("after", "t", async () => "ok")).toBe("ok");
    expect(await logged()).toEqual([0, 1, 2, 3, 4]);
  });

  test("the default bound is 1000", () => {
    expect(new WriteQueue(sql).stats().limit).toBe(1000);
  });
});

describe("rollback and the 40P01 retry", () => {
  test("a job's throw rolls back only that job, and the queue carries on", async () => {
    const queue = new WriteQueue(sql);
    const results = await Promise.allSettled([
      queue.run("w", "a", async tx => { await tx`INSERT INTO wq_log(n) VALUES (1)`; }),
      queue.run("w", "b", async tx => { await tx`INSERT INTO wq_log(n) VALUES (2)`; throw new Error("job b failed"); }),
      queue.run("w", "c", async tx => { await tx`INSERT INTO wq_log(n) VALUES (3)`; await tx`SELECT 1/0`; }),
      queue.run("w", "d", async tx => { await tx`INSERT INTO wq_log(n) VALUES (4)`; }),
    ]);
    expect(results.map(r => r.status)).toEqual(["fulfilled", "rejected", "rejected", "fulfilled"]);
    expect(((results[1] as PromiseRejectedResult).reason as Error).message).toBe("job b failed");
    expect(sqlState((results[2] as PromiseRejectedResult).reason)).toBe("22012");
    expect(await logged()).toEqual([1, 4]);
    expect(queue.stats()).toMatchObject({ completed: 4, failed: 2, retries: 0, labels: { w: { count: 4, failed: 2 } } });
  });

  test("an injected 40P01 is retried exactly once, in a fresh transaction, and counted", async () => {
    const logs: string[] = [];
    const queue = new WriteQueue(sql, { log: line => logs.push(line), retryJitterMs: [1, 5] });
    let attempts = 0;
    const value = await queue.run("assign", "coordinator", async tx => {
      attempts++;
      await tx`INSERT INTO wq_log(n) VALUES (${attempts})`;
      if (attempts === 1) await tx.unsafe(inject40P01);
      return attempts;
    });
    expect(value).toBe(2);
    expect(await logged()).toEqual([2]); // the first attempt's insert was rolled back
    expect(queue.stats()).toMatchObject({ retries: 1, failed: 0, completed: 1, labels: { assign: { retries: 1, count: 1 } } });
    expect(logs).toEqual(["write-queue: deadlock (40P01) in assign for coordinator; retrying once"]);

    // A job that deadlocks twice fails with the 40P01 after one retry, not more.
    let tries = 0;
    const error = await queue.run("claim", "w1", async tx => { tries++; await tx.unsafe(inject40P01); }).catch(e => e);
    expect(tries).toBe(2);
    expect(sqlState(error)).toBe("40P01");
    expect(queue.stats()).toMatchObject({ retries: 2, failed: 1, labels: { claim: { retries: 1, failed: 1 } } });

    // Other errors are never retried.
    let once = 0;
    await queue.run("finish", "w1", async tx => { once++; await tx`SELECT 1/0`; }).catch(() => {});
    expect(once).toBe(1);
    expect(queue.stats().retries).toBe(2);
  });

  test("a real deadlock against an outside writer: the queue job is the victim, retries once and commits", async () => {
    const queue = new WriteQueue(sql, { log: () => {}, retryJitterMs: [1, 5] });
    const lockedA = gate(), lockedB = gate();
    let attempts = 0, pid = 0;
    const job = queue.run("cross", "q", async tx => {
      attempts++;
      [{ pid }] = await tx`SELECT pg_backend_pid() AS pid`;
      await tx`SELECT v FROM wq_rows WHERE id = 1 FOR UPDATE`;
      lockedA.open();
      await lockedB.opened;
      await tx`UPDATE wq_rows SET v = v + 10 WHERE id = 2`; // waits for the outside writer
      await tx`UPDATE wq_rows SET v = v + 10 WHERE id = 1`;
    });
    const outside = (async () => {
      await lockedA.opened;
      await sql.begin(async tx => {
        await tx`UPDATE wq_rows SET v = v + 1 WHERE id = 2`;
        lockedB.open();
        // Barrier: the queue job is already blocked on row 2, so its deadlock check (deadlock_timeout
        // after it started waiting) fires before ours and makes it the victim.
        await until(async () => (await sql`SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE pid = ${pid} AND wait_event_type = 'Lock'`)[0].n === 1, "the queue job to wait on row 2");
        // Start our wait about 400 ms after the queue job's, not a few ms: each backend runs its one
        // deadlock check deadlock_timeout (1 s) after it starts waiting, and with a gap of a few ms
        // a busy machine (a parallel test run) could run ours first and make us the victim. The
        // gap stays well under 1 s, so the queue job's check still finds the cycle.
        const [{ ms }] = await sql`SELECT GREATEST(0, EXTRACT(EPOCH FROM (min(waitstart) + interval '400 milliseconds' - clock_timestamp())) * 1000)::float8 AS ms
          FROM pg_locks WHERE pid = ${pid} AND NOT granted`;
        await Bun.sleep(Number(ms ?? 0));
        await tx`UPDATE wq_rows SET v = v + 1 WHERE id = 1`;
      });
    })();
    await Promise.all([job, outside]);
    expect(attempts).toBe(2);
    expect(queue.stats().retries).toBe(1);
    expect((await sql`SELECT id, v FROM wq_rows WHERE id <= 2 ORDER BY id`).map((r: any) => [r.id, Number(r.v)]))
      .toEqual([[1, 11], [2, 11]]);
  }, 15_000);

  test("under load, jobs taking row locks in clashing orders never deadlock: retries stay 0", async () => {
    const queue = new WriteQueue(sql, { log: () => {} });
    const order = (n: number) => { const ids = [1, 2, 3, 4, 5]; return n % 2 ? ids : ids.reverse(); };
    const jobs = Array.from({ length: 400 }, (_, n) => queue.run(n % 3 ? "claim" : "finish", `w${n % 8}`, async tx => {
      for (const id of order(n)) await tx`UPDATE wq_rows SET v = v + 1 WHERE id = ${id}`;
      await tx`INSERT INTO wq_log(n) VALUES (${n})`;
    }));
    await Promise.all(jobs);
    const stats = queue.stats();
    expect(stats).toMatchObject({ completed: 400, failed: 0, retries: 0, rejected: 0, depth: 0, running: null });
    expect(stats.maxDepth).toBeGreaterThan(300);
    expect((await sql`SELECT sum(v)::int AS total FROM wq_rows`)[0].total).toBe(2000);
    expect(await logged()).toEqual(Array.from({ length: 400 }, (_, n) => n));
  }, 30_000);
});

describe("observability", () => {
  test("a job over slowMs logs one warning naming the label and the caller; fast jobs log nothing", async () => {
    const logs: string[] = [];
    const queue = new WriteQueue(sql, { slowMs: 60, log: line => logs.push(line) });
    await queue.run("fast", "w1", async tx => { await tx`SELECT 1`; });
    await queue.run("codemode_batch", "master", async tx => { await tx`SELECT pg_sleep(0.12)`; });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^write-queue: slow job codemode_batch for master: ran \d+ ms \(waited \d+ ms, 0 waiting\)$/);
    expect(queue.stats()).toMatchObject({ slow: 1, labels: { fast: { slow: 0 }, codemode_batch: { slow: 1 } } });
  });

  test("the default slow threshold is 500 ms", async () => {
    const logs: string[] = [];
    const queue = new WriteQueue(sql, { log: line => logs.push(line) });
    await queue.run("medium", "w", async tx => { await tx`SELECT pg_sleep(0.2)`; });
    expect(logs).toEqual([]);
  });

  test("stats: depth, the running job, and per-label wait/run count, p50, p95 and max over a rolling window", async () => {
    let clock = 0;
    const queue = new WriteQueue(sql, { window: 4, now: () => clock });
    expect(queue.stats()).toEqual({ depth: 0, maxDepth: 0, limit: 1000, running: null, closed: false,
      completed: 0, failed: 0, retries: 0, rejected: 0, slow: 0, timeouts: 0, nested: 0, labels: {} });
    // Six "ack" jobs that run 10, 20, ... 60 ms on the fake clock, all queued at clock 0.
    const hold = gate(), started = gate();
    const first = queue.run("pin", "s", async () => { started.open(); await hold.opened; clock += 100; });
    await started.opened;
    const acks = [10, 20, 30, 40, 50, 60].map(ms => queue.run("ack", "c", async () => { clock += ms; }));
    expect(queue.stats()).toMatchObject({ depth: 6, maxDepth: 6, running: { label: "pin", caller: "s", ms: 0 } });
    clock = 7;
    expect(queue.stats().running!.ms).toBe(7);
    clock = 0;
    hold.open();
    await Promise.all([first, ...acks]);
    const stats = queue.stats();
    expect(stats).toMatchObject({ depth: 0, running: null, completed: 7 });
    expect(stats.labels.pin).toEqual({ count: 1, failed: 0, retries: 0, slow: 0, timeouts: 0,
      wait: { count: 1, p50: 0, p95: 0, max: 0 }, run: { count: 1, p50: 100, p95: 100, max: 100 } });
    // The window keeps the last 4 runs (30..60 ms) and waits (100+10+20 = 130 ... 100+150 = 250 ms).
    expect(stats.labels.ack).toEqual({ count: 6, failed: 0, retries: 0, slow: 0, timeouts: 0,
      wait: { count: 4, p50: 160, p95: 250, max: 250 }, run: { count: 4, p50: 40, p95: 60, max: 60 } });
    expect(Object.keys(stats.labels)).toEqual(["ack", "pin"]);
  });

  test("maxDepth counts only waiting jobs: one job on an idle queue never waited", async () => {
    const queue = new WriteQueue(sql);
    await queue.run("solo", "m", async tx => { await tx`SELECT 1`; });
    expect(queue.stats()).toMatchObject({ maxDepth: 0, completed: 1 });
  });

  test("labels are safe map keys (__proto__, constructor) and at most 64 are kept by name; the rest fold into other", async () => {
    const queue = new WriteQueue(sql);
    await queue.run("__proto__", "m", async () => {});
    await queue.run("constructor", "m", async () => {});
    for (let i = 0; i < 70; i++) await queue.run(`label_${String(i).padStart(2, "0")}`, "m", async () => {});
    const labels = queue.stats().labels;
    expect(Object.getPrototypeOf(labels)).toBe(Object.prototype);
    expect(Object.keys(labels)).toContain("__proto__");
    expect(Object.hasOwn(labels, "__proto__")).toBe(true);
    expect(labels["__proto__"]!.count).toBe(1);
    const constructorKey: string = "constructor";
    expect(labels[constructorKey]!.count).toBe(1);
    // 64 named labels (__proto__, constructor, label_00 .. label_61), then "other" for label_62 .. label_69.
    expect(Object.keys(labels)).toHaveLength(65);
    expect(labels.label_61!.count).toBe(1);
    expect(labels.label_62).toBeUndefined();
    expect(labels.other!.count).toBe(8);
    expect(JSON.parse(JSON.stringify(labels))["__proto__"].count).toBe(1);
  });

  test("publicStats: totals for the public /api/info, with no labels and no callers", async () => {
    const queue = new WriteQueue(sql);
    const hold = gate(), started = gate();
    const running = queue.run("secret_label", "alice", async () => { started.open(); await hold.opened; });
    await started.opened;
    const waiting = queue.run("other_label", "bob", async () => {});
    const stats = queue.publicStats();
    expect(stats).toEqual({ depth: 1, limit: 1000, completed: 0, failed: 0, retries: 0, rejected: 0, slow: 0, timeouts: 0 });
    for (const secret of ["alice", "bob", "secret_label", "other_label"]) expect(JSON.stringify(stats)).not.toContain(secret);
    hold.open();
    await Promise.all([running, waiting]);
    expect(queue.publicStats()).toMatchObject({ depth: 0, completed: 2 });
  });
});

describe("re-entrancy", () => {
  test("a nested run() runs inline in the outer transaction instead of deadlocking the queue", async () => {
    const queue = new WriteQueue(sql);
    const txids = await queue.run("codemode_batch", "master", async tx => {
      const [{ outer }] = await tx`SELECT txid_current()::text AS outer`;
      expect(queue.inJob).toBe(true);
      const inner = await queue.run("assign", "master", async inner => {
        const [{ id }] = await inner`SELECT txid_current()::text AS id`;
        await queue.run("ack", "master", async deeper => { await deeper`INSERT INTO wq_log(n) VALUES (2)`; });
        return id;
      });
      await tx`INSERT INTO wq_log(n) VALUES (1)`;
      return [outer, inner];
    });
    expect(txids[0]).toBe(txids[1]);
    expect(queue.inJob).toBe(false);
    expect(await logged()).toEqual([2, 1]);
    expect(queue.stats()).toMatchObject({ completed: 1, nested: 2, labels: { codemode_batch: { count: 1 } } });
    expect(queue.stats().labels.assign).toBeUndefined();
  });

  test("a nested throw rolls back only the nested work when the outer job catches it; uncaught, it rolls back all", async () => {
    const queue = new WriteQueue(sql);
    await queue.run("batch", "m", async tx => {
      await tx`INSERT INTO wq_log(n) VALUES (1)`;
      const error = await queue.run("inner", "m", async inner => {
        await inner`INSERT INTO wq_log(n) VALUES (2)`;
        await inner`SELECT 1/0`; // aborts the nested part only: the savepoint is rolled back
      }).catch(e => e);
      expect(sqlState(error)).toBe("22012");
      await tx`INSERT INTO wq_log(n) VALUES (3)`;
    });
    expect(await logged()).toEqual([1, 3]);

    const failed = await queue.run("batch", "m", async tx => {
      await tx`INSERT INTO wq_log(n) VALUES (4)`;
      await queue.run("inner", "m", async () => { throw new Error("inner failed"); });
    }).catch(e => e);
    expect(failed.message).toBe("inner failed");
    expect(await logged()).toEqual([1, 3]);
  });

  test("concurrent nested calls (Promise.all) run one at a time, each in its own savepoint; a caught throw undoes only its own work", async () => {
    const queue = new WriteQueue(sql);
    let active = 0, peak = 0;
    const results = await queue.run("batch", "m", async tx => {
      await tx`INSERT INTO wq_log(n) VALUES (0)`;
      return Promise.all([1, 2, 3, 4, 5, 6].map(n => queue.run("part", "m", async part => {
        peak = Math.max(peak, ++active);
        try {
          await part`INSERT INTO wq_log(n) VALUES (${n})`;
          await part`SELECT pg_sleep(0.002)`;
          if (n === 2) {
            // Two levels: the nested call's own nested calls, concurrently too.
            await Promise.all([20, 21].map(m => queue.run("sub", "m", async sub => { await sub`INSERT INTO wq_log(n) VALUES (${m})`; })));
          }
          if (n === 3) throw new Error("part 3 failed");
          if (n === 5) await part`SELECT 1/0`; // a SQL error: its savepoint must recover the transaction
          return n;
        } finally { active--; }
      }).catch(e => e.message as string)));
    });
    expect(results).toEqual([1, 2, "part 3 failed", 4, "division by zero", 6]);
    expect(peak).toBe(1);
    expect(await logged()).toEqual([0, 1, 2, 20, 21, 4, 6]);
    expect(queue.stats()).toMatchObject({ completed: 1, failed: 0, nested: 8 });
  });

  test("while a nested run() it started is in flight, a job's direct use of its tx throws", async () => {
    const queue = new WriteQueue(sql);
    const error = await queue.run("batch", "m", async tx => {
      const inner = queue.run("inner", "m", async t => { await t`INSERT INTO wq_log(n) VALUES (1)`; });
      let caught: unknown;
      try { await tx`INSERT INTO wq_log(n) VALUES (2)`; } catch (e) { caught = e; }
      await inner;
      await tx`INSERT INTO wq_log(n) VALUES (3)`; // fine again once the nested call has settled
      return caught as Error;
    });
    expect(error.message).toMatch(/nested run\(\) it started is still in progress/);
    expect(await logged()).toEqual([1, 3]);
  });

  test("a run() started after its job has settled (a leaked timer) queues normally", async () => {
    const queue = new WriteQueue(sql);
    let later: Promise<string> | undefined;
    const fire = gate();
    await queue.run("outer", "m", async () => {
      void fire.opened.then(() => {
        later = queue.run("later", "m", async tx => { await tx`INSERT INTO wq_log(n) VALUES (9)`; return "queued"; });
      });
    });
    fire.open();
    await fire.opened;
    expect(await later!).toBe("queued");
    expect(queue.stats()).toMatchObject({ completed: 2, nested: 0 });
    expect(await logged()).toEqual([9]);
  });
});

describe("finalization races", () => {
  test("a detached callback that fires while the outer job is committing queues as a top-level job", async () => {
    const queue = new WriteQueue(sql);
    const commits = await holdCommits();
    const fire = gate();
    let later: Promise<string> | undefined;
    const outer = queue.run("outer", "m", async tx => {
      await tx`INSERT INTO wq_gate VALUES (1)`;
      await tx`INSERT INTO wq_log(n) VALUES (1)`;
      void fire.opened.then(() => {
        later = queue.run("later", "m", async t => {
          await t`INSERT INTO wq_log(n) VALUES (2)`;
          return (await t`SELECT txid_current()::text AS id`)[0].id;
        });
      });
      return (await tx`SELECT txid_current()::text AS id`)[0].id;
    });
    await commits.blocked(); // the outer job's function has returned and its COMMIT is in progress
    fire.open();
    await fire.opened;
    expect(queue.stats()).toMatchObject({ depth: 1, nested: 0 }); // waiting behind the committing job
    await commits.release();
    const outerTx = await outer;
    const laterTx = await later!;
    expect(laterTx).not.toBe(outerTx);
    expect(await logged()).toEqual([1, 2]);
    expect(queue.stats()).toMatchObject({ completed: 2, failed: 0, nested: 0 });
  });

  test("the tx handle throws once its job's function has settled, already during COMMIT; a nested handle once its call settled", async () => {
    const queue = new WriteQueue(sql);
    const commits = await holdCommits();
    const use = gate();
    let attempt: Promise<unknown> | undefined;
    const outer = queue.run("outer", "m", async tx => {
      await tx`INSERT INTO wq_gate VALUES (1)`;
      attempt = use.opened.then(() => tx`INSERT INTO wq_log(n) VALUES (7)`).then(() => "ran", e => e);
    });
    await commits.blocked();
    use.open();
    const during = await attempt;
    await commits.release();
    await outer;
    expect(during).toBeInstanceOf(Error);
    expect((during as Error).message).toMatch(/used after its job had finished/);

    const nested = await queue.run("outer", "m", async () => {
      let inner!: Db;
      await queue.run("inner", "m", async t => { inner = t; });
      return (async () => inner`INSERT INTO wq_log(n) VALUES (8)`)().then(() => "ran", e => e);
    });
    expect(nested).toBeInstanceOf(Error);
    expect((nested as Error).message).toMatch(/used after its nested run\(\) had finished/);
    expect(await logged()).toEqual([]);
  });

  test("a nested run() still pending when its job returns rolls the whole job back: 'nested run() not awaited'", async () => {
    const queue = new WriteQueue(sql);
    const hold = gate(), entered = gate();
    let inner!: Promise<unknown>, queued!: Promise<unknown>;
    const error = await queue.run("outer", "m", async tx => {
      await tx`INSERT INTO wq_log(n) VALUES (1)`;
      inner = queue.run("inner", "m", async t => { entered.open(); await hold.opened; await t`INSERT INTO wq_log(n) VALUES (2)`; });
      queued = queue.run("queued", "m", async t => { await t`INSERT INTO wq_log(n) VALUES (3)`; }); // behind inner
      await entered.opened;
      return "returned early";
    }).catch(e => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/nested run\(\) not awaited/);
    hold.open();
    expect(((await inner.catch(e => e)) as Error).message).toMatch(/used after its job had finished/);
    expect(((await queued.catch(e => e)) as Error).message).toMatch(/nested run\(\) not awaited/);
    expect(await logged()).toEqual([]);
    expect(queue.stats()).toMatchObject({ completed: 1, failed: 1 });
    // The queue is healthy afterwards.
    expect(await queue.run("after", "m", async tx => { await tx`INSERT INTO wq_log(n) VALUES (4)`; return "ok"; })).toBe("ok");
    expect(await logged()).toEqual([4]);
  });

  test("three levels: a grandchild still pending when the job returns fails the job, even though the job caught its child's failure", async () => {
    const queue = new WriteQueue(sql, { log: () => {} });
    const entered = gate(), hold = gate();
    let grandchild!: Promise<unknown>, childError: Error | undefined;
    const error = await queue.run("job", "m", async tx => {
      await tx`INSERT INTO wq_log(n) VALUES (1)`;
      childError = await queue.run("child", "m", async t => {
        await t`INSERT INTO wq_log(n) VALUES (2)`;
        grandchild = queue.run("grandchild", "m", async g => { entered.open(); await hold.opened; await g`INSERT INTO wq_log(n) VALUES (3)`; });
        await entered.opened; // returns while the grandchild is still running
      }).then(() => undefined, e => e);
      return "caught the child";
    }).catch(e => e);
    expect(childError?.message).toMatch(/nested run\(\) not awaited: child returned while 1/);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/nested run\(\) not awaited: job returned while 1 nested run\(\) call\(s\)/);
    hold.open();
    expect(((await grandchild.catch(e => e)) as Error).message).toMatch(/used after its job had finished/);
    expect(await logged()).toEqual([]);
    expect(queue.stats()).toMatchObject({ completed: 1, failed: 1 });
  });

  test("lazy queries: one built in a nested call and awaited after it returned throws and runs nothing; so does execute() after the job", async () => {
    const queue = new WriteQueue(sql);
    const outcome = await queue.run("job", "m", async tx => {
      const built: { query?: PromiseLike<unknown> } = {};
      await queue.run("inner", "m", async t => { built.query = t`INSERT INTO wq_log(n) VALUES (1)`; });
      const result = await Promise.resolve(built.query!).then(() => "ran", e => e as Error);
      await tx`INSERT INTO wq_log(n) VALUES (2)`;
      return result;
    });
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toMatch(/used after its nested run\(\) had finished/);
    const kept: { query?: { execute(): unknown } } = {};
    await queue.run("job", "m", async tx => { kept.query = tx`INSERT INTO wq_log(n) VALUES (3)`; });
    expect(() => kept.query!.execute()).toThrow(/used after its job had finished/);
    expect(await logged()).toEqual([2]);
  });
});

describe("afterCommit", () => {
  test("hooks fire after the outer commit, in order, outside the queue; a hook's error is logged, never thrown", async () => {
    const logs: string[] = [];
    const queue = new WriteQueue(sql, { log: line => logs.push(line) });
    const fired: string[] = [];
    let visible: Promise<number[]> | undefined, queuedFromHook: Promise<string> | undefined;
    const value = await queue.run("w", "alice", async (tx, ctx) => {
      await tx`INSERT INTO wq_log(n) VALUES (1)`;
      ctx.afterCommit(() => {
        fired.push(`first inJob=${queue.inJob} running=${queue.stats().running?.label ?? null}`);
        visible = logged(); // a separate connection: sees the committed row
      });
      ctx.afterCommit(() => { throw new Error("hook boom"); });
      ctx.afterCommit(async () => { throw new Error("async hook boom"); });
      ctx.afterCommit(() => {
        fired.push("last");
        queuedFromHook = queue.run("from_hook", "alice", async t => { await t`INSERT INTO wq_log(n) VALUES (2)`; return "queued"; });
      });
      expect(fired).toEqual([]);
      return "committed";
    });
    expect(value).toBe("committed");
    expect(fired).toEqual(["first inJob=false running=null", "last"]);
    expect(await visible!).toEqual([1]);
    expect(await queuedFromHook!).toBe("queued");
    await until(() => logs.length === 2, "the async hook's error to be logged");
    expect(logs).toEqual([
      "write-queue: afterCommit hook of w for alice failed: hook boom",
      "write-queue: afterCommit hook of w for alice failed: async hook boom",
    ]);
    expect(queue.stats()).toMatchObject({ completed: 2, failed: 0, nested: 0 });
  });

  test("hooks are discarded on rollback, on a nested rollback to its savepoint, and on a 40P01 retry", async () => {
    const queue = new WriteQueue(sql, { log: () => {}, retryJitterMs: [1, 5] });
    const fired: string[] = [];
    await queue.run("x", "m", async (tx, ctx) => {
      ctx.afterCommit(() => fired.push("outer-1"));
      await queue.run("ok", "m", async (t, c) => {
        c.afterCommit(() => fired.push("nested-ok"));
        await queue.run("deep-bad", "m", async (d, dc) => { dc.afterCommit(() => fired.push("deep-bad")); throw new Error("deep"); })
          .catch(() => {});
      });
      await queue.run("bad", "m", async (t, c) => { c.afterCommit(() => fired.push("nested-bad")); throw new Error("bad"); })
        .catch(() => {});
      ctx.afterCommit(() => fired.push("outer-2"));
    });
    expect(fired).toEqual(["outer-1", "nested-ok", "outer-2"]);

    await queue.run("y", "m", async (tx, ctx) => { ctx.afterCommit(() => fired.push("rolled-back")); throw new Error("no"); })
      .catch(() => {});
    let attempts = 0;
    await queue.run("z", "m", async (tx, ctx) => {
      const attempt = ++attempts;
      ctx.afterCommit(() => fired.push(`attempt-${attempt}`));
      if (attempt === 1) await tx.unsafe(inject40P01);
    });
    expect(fired).toEqual(["outer-1", "nested-ok", "outer-2", "attempt-2"]);

    // Registering after the job has finished is a bug and throws.
    let late!: { afterCommit(fn: () => void): void };
    await queue.run("w", "m", async (tx, ctx) => { late = ctx; });
    expect(() => late.afterCommit(() => {})).toThrow(/afterCommit\(\) called after its job had finished/);
  });

  test("the old (tx) => ... job signature keeps working", async () => {
    const queue = new WriteQueue(sql);
    const job = async (tx: Db) => { await tx`INSERT INTO wq_log(n) VALUES (5)`; return 5; };
    expect(await queue.run("old", "m", job)).toBe(5);
    expect(await logged()).toEqual([5]);
  });
});

describe("the job timeout", () => {
  // Every job here gets JOB_MS, and the test times it out with clock.fire() once the job holds what
  // it should: a timer of 100 ms could fire under load before the job took its row lock.
  let clock: ReturnType<typeof jobClock>;
  beforeEach(() => { clock = jobClock(); });
  afterEach(() => clock.restore());

  test("a job that never settles fails with a 503 WriteQueueTimeout after the grace, is rolled back, and the next job runs", async () => {
    const logs: string[] = [];
    const queue = new WriteQueue(sql, { jobTimeoutMs: JOB_MS, timeoutGraceMs: 100, log: line => logs.push(line) });
    const resume = gate(), ready = gate();
    let late: Promise<unknown> | undefined, lateRun: Promise<unknown> | undefined;
    const stuck = queue.run("stuck", "bob", async (tx, ctx) => {
      await tx`INSERT INTO wq_log(n) VALUES (1)`;
      ctx.afterCommit(() => logs.push("stuck hook fired"));
      ready.open();
      await resume.opened; // never opened until after the timeout
      late = (async () => tx`INSERT INTO wq_log(n) VALUES (3)`)().then(() => "ran", e => e);
      lateRun = queue.run("late_run", "bob", async t => { await t`INSERT INTO wq_log(n) VALUES (4)`; return "queued"; });
    });
    const next = queue.run("next", "carol", async tx => { await tx`INSERT INTO wq_log(n) VALUES (2)`; return "ran"; });
    await ready.opened;
    clock.fire();
    const error = await stuck.catch(e => e);
    expect(error).toBeInstanceOf(WriteQueueTimeout);
    expect(error.status).toBe(503);
    expect(await next).toBe("ran");
    expect(await logged()).toEqual([2]);
    // The timed-out job's function goes on running, but its tx is dead and its context is inactive.
    resume.open();
    await until(() => late !== undefined, "the stuck job to resume");
    expect(((await late) as Error).message).toMatch(/used after its job had finished/);
    expect(await lateRun).toBe("queued");
    expect(await logged()).toEqual([2, 4]);
    const stats = queue.stats();
    expect(stats).toMatchObject({ timeouts: 1, failed: 1, completed: 3, labels: { stuck: { timeouts: 1, failed: 1 } } });
    expect(queue.publicStats().timeouts).toBe(1);
    expect(logs).toEqual([
      `write-queue: job stuck for bob timed out after ${JOB_MS} ms; rolling back`,
      "write-queue: timed-out job stuck for bob is still running 100 ms after its timeout; its transaction is over, the queue moves on",
    ]);
  });

  test("run() of a timed-out job settles only after its function has settled, and only then does the next job start", async () => {
    let timedOut = false, pid = 0;
    const finish = gate(), ready = gate();
    // A grace far longer than the test: the job function, not the grace, ends the wait.
    const queue = new WriteQueue(sql, { jobTimeoutMs: JOB_MS, timeoutGraceMs: 2 * JOB_MS, log: line => {
      if (line.includes("timed out")) timedOut = true;
    } });
    let finishedAt = 0, nextAt = 0;
    const stuck = queue.run("ignores_timeout", "m", async tx => {
      [{ pid }] = await tx`SELECT pg_backend_pid() AS pid`;
      await tx`INSERT INTO wq_log(n) VALUES (1)`;
      ready.open();
      await finish.opened;
      finishedAt = performance.now();
    }).catch(error => error);
    const next = queue.run("next", "m", async () => { nextAt = performance.now(); });
    await ready.opened;
    clock.fire();
    try {
      await until(async () => timedOut && pid > 0 && (await sql`SELECT count(*)::int AS n FROM pg_locks
        WHERE pid = ${pid} AND granted AND locktype = 'transactionid'`)[0].n === 0,
      "the timed-out transaction to roll back");
      expect(queue.stats()).toMatchObject({ running: { label: "ignores_timeout" }, depth: 1 });
    } finally {
      finish.open();
    }
    const error = await stuck;
    const rejectedAt = performance.now();
    expect(error).toBeInstanceOf(WriteQueueTimeout);
    expect(finishedAt).toBeGreaterThan(0);
    expect(rejectedAt).toBeGreaterThanOrEqual(finishedAt);
    await next;
    expect(nextAt).toBeGreaterThanOrEqual(finishedAt);
    expect(await logged()).toEqual([]);
    expect(queue.stats()).toMatchObject({ timeouts: 1 });
  });

  test("a COMMIT slowed past jobTimeoutMs (a deferred trigger) commits, resolves and fires its hooks: no queue-side COMMIT timeout", async () => {
    const logs: string[] = [];
    const queue = new WriteQueue(sql, { jobTimeoutMs: JOB_MS, timeoutGraceMs: GRACE_MS, log: line => logs.push(line) });
    const commits = await holdCommits();
    const fired: string[] = [];
    const job = queue.run("slow_commit", "m", async (tx, ctx) => {
      await tx`INSERT INTO wq_gate VALUES (1)`;
      await tx`INSERT INTO wq_log(n) VALUES (1)`;
      ctx.afterCommit(() => fired.push("hook"));
      return "committed";
    });
    await commits.blocked();
    // Inside COMMIT neither the job clock nor a grace is armed: nothing can time the COMMIT out.
    expect(clock.armed("job")).toBe(0);
    expect(clock.armed("grace")).toBe(0);
    expect(fired).toEqual([]);
    await commits.release();
    expect(await job).toBe("committed");
    expect(fired).toEqual(["hook"]);
    expect(await logged()).toEqual([1]);
    expect(queue.stats()).toMatchObject({ timeouts: 0, failed: 0, completed: 1 });
    expect(logs).toEqual([]);
    // There is no "outcome unknown" path any more: the field is kept, always false.
    expect(new WriteQueueTimeout(5).outcomeUnknown).toBe(false);
  });

  test("a rollback that stalls past the grace: the backend is terminated before the next job touches the locked row; never two writers", async () => {
    const logs: string[] = [];
    const stalled = stallRollbacks();
    const queue = new WriteQueue(stalled.sql, { jobTimeoutMs: JOB_MS, timeoutGraceMs: GRACE_MS, log: line => logs.push(line) });
    const watch = watchWriters();
    let stuckPid = 0;
    const ready = gate();
    const stuck = queue.run("stuck", "bob", async tx => {
      [{ pid: stuckPid }] = await tx`SELECT pg_backend_pid() AS pid`;
      await tx`UPDATE wq_rows SET v = v + 100 WHERE id = 1`; // a row lock and a transaction id
      ready.open();
      await until(() => logs.length > 0, "the idle job to time out");
    });
    const next = queue.run("next", "carol", async tx => {
      const [{ n }] = await tx`SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = ${stuckPid}`;
      await tx`UPDATE wq_rows SET v = v + 1 WHERE id = 1`;
      return n;
    });
    await ready.opened;
    clock.fire();
    await until(() => logs.length === 1, "the timeout");
    // After the timeout, with its ROLLBACK stalled, the job's backend still holds the row lock.
    expect((await sql`SELECT count(*)::int AS n FROM pg_locks WHERE pid = ${stuckPid} AND granted
      AND locktype = 'transactionid'`)[0].n).toBe(1);
    clock.fire("grace");
    expect(await stuck.catch(e => e)).toBeInstanceOf(WriteQueueTimeout);
    expect(await next).toBe(0); // the stuck backend had left pg_stat_activity before the next job began
    const { peak, lockWaits } = await watch.stop();
    expect(peak).toBe(1);
    expect(lockWaits).toBe(0);
    expect(Number((await sql`SELECT v FROM wq_rows WHERE id = 1`)[0].v)).toBe(1);
    expect(logs).toEqual([
      `write-queue: job stuck for bob timed out after ${JOB_MS} ms; rolling back`,
      `write-queue: the rollback of timed-out job stuck for bob did not finish within ${GRACE_MS} ms; terminating backend pid ${stuckPid}`,
      `write-queue: backend pid ${stuckPid} of job stuck for bob terminated; its transaction is gone`,
    ]);
    expect(queue.stats()).toMatchObject({ timeouts: 1, completed: 2, running: null });
    stalled.release();
  }, 15_000);

  test("a backend that cannot be terminated blocks the queue (ERROR, 503 for new work, the next job does not run) until its transaction is gone", async () => {
    const logs: string[] = [];
    const stalled = stallRollbacks();
    const queue = new WriteQueue(stalled.sql, { jobTimeoutMs: JOB_MS, timeoutGraceMs: 100,
      log: (line, level) => logs.push(level ? `${level}: ${line}` : line),
      connectAdmin: () => { throw new Error("no admin connection"); } });
    const watch = watchWriters();
    let stuckPid = 0;
    const ready = gate();
    const stuck = queue.run("stuck", "bob", async tx => {
      [{ pid: stuckPid }] = await tx`SELECT pg_backend_pid() AS pid`;
      await tx`UPDATE wq_rows SET v = v + 100 WHERE id = 1`;
      ready.open();
      await until(() => logs.length > 0, "the idle job to time out");
    });
    let ran = false;
    const waiting = queue.run("waiting", "carol", async tx => {
      ran = true;
      // When the next job starts, the stuck transaction is already over (an ended one never comes back).
      // Keep this before the UPDATE: the pool may hand this job the stuck job's connection (same pid).
      const [{ n }] = await tx`SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = ${stuckPid} AND backend_xid IS NOT NULL`;
      await tx`UPDATE wq_rows SET v = v + 1 WHERE id = 1`;
      return n === 0 ? "ran" : `ran while the stuck transaction was open (${n})`;
    });
    await ready.opened;
    clock.fire();
    await until(() => logs.some(line => line.startsWith("error: write-queue: ERROR")), "the queue to block");
    const refused = await queue.run("new", "dave", async () => "never").catch(e => e);
    expect(refused).toBeInstanceOf(WriteQueueBlocked);
    expect(refused.status).toBe(503);
    expect(ran).toBe(false);
    expect((await sql`SELECT count(*)::int AS n FROM pg_locks WHERE pid = ${stuckPid} AND granted
      AND locktype = 'transactionid'`)[0].n).toBe(1); // the stuck transaction is still open
    expect(queue.stats()).toMatchObject({ running: { label: "stuck" }, depth: 1, rejected: 1 });
    expect(logs.some(line => /^error: write-queue: terminating backend pid \d+ failed: no admin connection$/.test(line))).toBe(true);
    stalled.release(); // the ROLLBACK goes through after all
    expect(await stuck.catch(e => e)).toBeInstanceOf(WriteQueueTimeout);
    expect(await waiting).toBe("ran");
    expect((await watch.stop()).peak).toBe(1);
    expect(Number((await sql`SELECT v FROM wq_rows WHERE id = 1`)[0].v)).toBe(1);
    expect(logs.at(-1)).toBe("error: write-queue: the transaction of job stuck for bob is gone; the queue runs again");
    expect(await queue.run("after", "dave", async () => "open again")).toBe("open again");
  }, 15_000);

  test("a timeout during a running query cancels the query and moves on promptly", async () => {
    const queue = new WriteQueue(sql, { jobTimeoutMs: 200, log: () => {} });
    const before = performance.now();
    const stuck = queue.run("sleepy", "m", async tx => { await tx`INSERT INTO wq_log(n) VALUES (1)`; await tx`SELECT pg_sleep(30)`; });
    const next = queue.run("next", "m", async tx => { await tx`INSERT INTO wq_log(n) VALUES (2)`; return "ran"; });
    expect(await stuck.catch(e => e)).toBeInstanceOf(WriteQueueTimeout);
    expect(await next).toBe("ran");
    expect(performance.now() - before).toBeLessThan(5_000);
    expect(await logged()).toEqual([2]);
    expect((await sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE query LIKE '%pg_sleep(30)%' AND state = 'active' AND pid <> pg_backend_pid()
      AND datname = current_database()`)[0].n).toBe(0);
  });

  test("the default job timeout is 30 s", () => {
    expect(WriteQueue.defaults.jobTimeoutMs).toBe(30_000);
  });
});

describe("drain", () => {
  test("drain() refuses new jobs at once, lets accepted ones finish, and resolves when idle", async () => {
    const queue = new WriteQueue(sql);
    const hold = gate(), started = gate();
    const running = queue.run("a", "x", async tx => { started.open(); await hold.opened; await tx`INSERT INTO wq_log(n) VALUES (1)`; });
    await started.opened;
    const accepted = queue.run("b", "x", async tx => { await tx`INSERT INTO wq_log(n) VALUES (2)`; });
    let drained = false;
    const draining = queue.drain().then(() => { drained = true; });
    const refused = await queue.run("c", "x", async () => {}).catch(e => e);
    expect(refused).toBeInstanceOf(WriteQueueClosed);
    expect(refused.status).toBe(503);
    expect(drained).toBe(false);
    hold.open();
    await Promise.all([running, accepted, draining]);
    expect(await logged()).toEqual([1, 2]);
    expect(queue.stats()).toMatchObject({ closed: true, rejected: 1, completed: 2, running: null });
    await queue.drain(); // idempotent, and immediate when idle
  });

  test("drain({ abandonPending }) rejects the waiting jobs and waits only for the running one", async () => {
    const queue = new WriteQueue(sql);
    const hold = gate(), started = gate();
    const running = queue.run("a", "x", async tx => { started.open(); await hold.opened; await tx`INSERT INTO wq_log(n) VALUES (1)`; });
    await started.opened;
    const abandoned = queue.run("b", "x", async tx => { await tx`INSERT INTO wq_log(n) VALUES (2)`; }).catch(e => e);
    const draining = queue.drain({ abandonPending: true });
    expect(await abandoned).toBeInstanceOf(WriteQueueClosed);
    hold.open();
    await Promise.all([running, draining]);
    expect(await logged()).toEqual([1]);
    expect(queue.stats()).toMatchObject({ depth: 0, rejected: 1, completed: 1 });
  });

  test("drain({ timeoutMs }) rejects with WriteQueueDrainTimeout if the queue is not idle in time", async () => {
    const queue = new WriteQueue(sql);
    const hold = gate(), started = gate();
    const running = queue.run("a", "x", async () => { started.open(); await hold.opened; });
    await started.opened;
    const error = await queue.drain({ timeoutMs: 50 }).catch(e => e);
    expect(error).toBeInstanceOf(WriteQueueDrainTimeout);
    expect(error.message).toBe("write-queue: drain() timed out after 50 ms (0 waiting, a running)");
    hold.open();
    await running;
    await queue.drain({ timeoutMs: 1000 });
  });

  test("drain() waits for the promise a hook returns and for the job that hook queues; after that, new work is refused", async () => {
    const queue = new WriteQueue(sql);
    const hold = gate(), started = gate(), hookGo = gate();
    let hookStarted = false;
    let followUp: Promise<string> | undefined;
    const job = queue.run("w", "m", async (tx, ctx) => {
      started.open();
      await hold.opened;
      await tx`INSERT INTO wq_log(n) VALUES (1)`;
      ctx.afterCommit(async () => {
        hookStarted = true;
        await hookGo.opened;
        followUp = queue.run("from_hook", "m", async t => { await t`INSERT INTO wq_log(n) VALUES (2)`; return "follow-up"; });
      });
    });
    await started.opened;
    let drained = false;
    const draining = queue.drain().then(async () => { drained = true; return logged(); });
    hold.open();
    try {
      await job;
      await until(() => hookStarted, "the post-commit hook to start");
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(drained).toBe(false); // the hook's promise is still outstanding
    } finally {
      hookGo.open();
    }
    expect(await draining).toEqual([1, 2]); // the hook's follow-up job had committed when drain() resolved
    expect(await followUp!).toBe("follow-up");
    expect(await queue.run("late", "m", async () => {}).catch(e => e)).toBeInstanceOf(WriteQueueClosed);
  });

  test("drain() from inside a job throws at once instead of waiting for itself", async () => {
    const queue = new WriteQueue(sql);
    const error = await queue.run("x", "m", async () => queue.drain().then(() => null, e => e));
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/drain\(\) called from inside a job/);
    expect(queue.stats().closed).toBe(false);
    expect(await queue.run("y", "m", async () => "still open")).toBe("still open");
  });
});
