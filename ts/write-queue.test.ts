// The single write queue (ts/write-queue.ts) against a throwaway PostgreSQL database
// (TEST_DATABASE_URL, see ts/testing.ts): serial execution, FIFO, the bound, per-job rollback,
// the one 40P01 retry (injected and real), the slow-job warning, stats, re-entrancy and drain.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { connect, type Sql } from "./db";
import { createTestDatabase, dropTestDatabase } from "./testing";
import { WriteQueue, WriteQueueClosed, WriteQueueFull, sqlState } from "./write-queue";

let url = "";
let sql: Sql;

beforeAll(async () => {
  url = await createTestDatabase("write_queue");
  sql = connect(url, 6);
  await sql`CREATE TABLE wq_log (seq bigserial PRIMARY KEY, n int NOT NULL, caller text,
    txid bigint NOT NULL DEFAULT txid_current(), started timestamptz, ended timestamptz)`;
  await sql`CREATE TABLE wq_rows (id int PRIMARY KEY, v bigint NOT NULL DEFAULT 0)`;
});
afterAll(async () => {
  await sql?.close();
  if (url) await dropTestDatabase(url);
});
beforeEach(async () => {
  await sql`TRUNCATE wq_log RESTART IDENTITY`;
  await sql`DELETE FROM wq_rows`;
  await sql`INSERT INTO wq_rows(id) SELECT generate_series(1, 5)`;
});

function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { open, opened };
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
    let attempts = 0;
    const job = queue.run("cross", "q", async tx => {
      attempts++;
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
        // Let the queue job start waiting first, so its deadlock check fires first and aborts it.
        await Bun.sleep(300);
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
      completed: 0, failed: 0, retries: 0, rejected: 0, slow: 0, nested: 0, labels: {} });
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
    expect(stats.labels.pin).toEqual({ count: 1, failed: 0, retries: 0, slow: 0,
      wait: { count: 1, p50: 0, p95: 0, max: 0 }, run: { count: 1, p50: 100, p95: 100, max: 100 } });
    // The window keeps the last 4 runs (30..60 ms) and waits (100+10+20 = 130 ... 100+150 = 250 ms).
    expect(stats.labels.ack).toEqual({ count: 6, failed: 0, retries: 0, slow: 0,
      wait: { count: 4, p50: 160, p95: 250, max: 250 }, run: { count: 4, p50: 40, p95: 60, max: 60 } });
    expect(Object.keys(stats.labels)).toEqual(["ack", "pin"]);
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

  test("a run() started after its job has settled (a leaked timer) queues normally", async () => {
    const queue = new WriteQueue(sql);
    let later: Promise<string> | undefined;
    const fired = gate();
    await queue.run("outer", "m", async () => {
      setTimeout(() => { later = queue.run("later", "m", async tx => { await tx`INSERT INTO wq_log(n) VALUES (9)`; return "queued"; }); fired.open(); }, 20);
    });
    await fired.opened;
    expect(await later!).toBe("queued");
    expect(queue.stats()).toMatchObject({ completed: 2, nested: 0 });
    expect(await logged()).toEqual([9]);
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
    await Bun.sleep(20);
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
});
