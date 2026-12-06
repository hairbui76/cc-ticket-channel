// Goal 20, ticket dependencies (assign_task depends_on) on the real broker core and a throwaway
// PostgreSQL database: the release of a blocked ticket happens exactly once when its last
// dependency is done, even when two dependencies finish at once on two brokers (two write queues,
// as out-of-process writers); a failed dependency cancels the blocked chain transitively with one
// note to the coordinator; a lease may overlap its own dependencies' leases but no other one; a
// blocked ticket cannot be claimed. See docs/design/g20-depends.md.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth, provision } from "./auth";
import { Broker } from "./core";
import { connect, migrate, type Sql } from "./db";
import { LEASE_LOCK } from "./leases";
import { createTestDatabase, dropTestDatabase } from "./testing";

const dir = mkdtempSync(join(tmpdir(), "ticket-g20-"));
const keys = join(dir, "keys");
let dbUrl = "";
let sql: Sql, sql2: Sql;
let broker: Broker, broker2: Broker;
const sessions: Record<string, string> = {};
const A = { actor: "A" };
let seq = 0;
const nextId = (label: string) => `${label}-${++seq}`;

const assign = (args: Record<string, unknown>, on = broker) =>
  on.dispatch(A, "assign_task", { body: "work", force: true, ...args }) as Promise<any>;
const brokerOf = (worker: string) => (worker === "E" ? broker2 : broker);
const claim = (worker: string, id: string) =>
  brokerOf(worker).dispatch({ actor: worker }, "claim_task", { id }, sessions[worker]) as Promise<any>;
const finish = (worker: string, id: string, status = "done") =>
  brokerOf(worker).dispatch({ actor: worker }, "finish_task", { id, status, result: "r" }, sessions[worker]) as Promise<any>;
const status = async (id: string) => (await sql`SELECT status FROM tickets WHERE id=${id}`)[0]?.status;
const events = (kind: string, ticket: string) =>
  sql`SELECT data FROM events WHERE kind=${kind} AND ticket_id=${ticket} ORDER BY id`;

async function refused(call: Promise<unknown>): Promise<{ status: number; message: string }> {
  try { await call; } catch (error: any) { return { status: error.status, message: error.message }; }
  throw new Error("expected a refusal");
}

/** Poll a condition (never a fixed sleep) until it holds, or fail after the deadline. */
async function until(check: () => Promise<boolean>, what: string, deadlineMs = 4_000) {
  const end = Date.now() + deadlineMs;
  while (!await check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

beforeAll(async () => {
  provision(keys, ["B", "C", "D", "E"], false);
  dbUrl = await createTestDatabase("g20depends");
  sql = connect(dbUrl, 10);
  sql2 = connect(dbUrl, 4);
  await migrate(sql);
  const auth = new Auth(keys);
  broker = new Broker(sql, auth);
  broker2 = new Broker(sql2, auth);
  for (const actor of ["B", "C", "D"]) {
    sessions[actor] = crypto.randomUUID();
    await broker.pin(actor, sessions[actor], "claude");
  }
  // E lives on the second broker: its finish runs in that broker's own write queue.
  sessions.E = crypto.randomUUID();
  await broker2.pin("E", sessions.E, "claude");
});
afterAll(async () => {
  await broker?.settle();
  await broker2?.settle();
  await sql?.close();
  await sql2?.close();
  if (dbUrl) await dropTestDatabase(dbUrl);
  rmSync(dir, { recursive: true, force: true });
});

/** Run first, then second, each waiting on the held lease lock in that order (FIFO), then let both go. */
async function inOrder<T, U>(first: () => Promise<T>, second: () => Promise<U>) {
  // The lease lock only (a bigint advisory key: classid the high half, objid the low half).
  const lease = (granted: boolean) => sql`SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND granted=${granted}
      AND objsubid=1 AND classid::bigint * 4294967296 + objid::bigint = ${LEASE_LOCK}
      AND database=(SELECT oid FROM pg_database WHERE datname=current_database())`.then((rows: any) => rows[0].n as number);
  let free!: () => void;
  const gate = new Promise<void>(resolve => { free = resolve; });
  const holder = sql.begin(async tx => { await tx`SELECT pg_advisory_xact_lock(${LEASE_LOCK})`; await gate; });
  let both: Promise<[PromiseSettledResult<T>, PromiseSettledResult<U>]> | undefined;
  try {
    await until(async () => await lease(true) === 1, "the held lease lock");
    const one = first();
    one.catch(() => {}); // settled below; never an unhandled rejection if a wait times out
    await until(async () => await lease(false) === 1, "the first call to wait on the lease lock");
    const two = second();
    both = Promise.allSettled([one, two]) as Promise<[PromiseSettledResult<T>, PromiseSettledResult<U>]>;
    await until(async () => await lease(false) === 2, "the second call to wait on the lease lock");
  } finally {
    free();
    await holder;
  }
  return await both!;
}

describe("g20 depends_on", () => {
  test("release: exactly once when the last dependency is done, with two dependencies finishing at once on two brokers", async () => {
    const [x, y, z] = [nextId("x"), nextId("y"), nextId("z")];
    await assign({ id: x, worker: "B" });
    await assign({ id: y, worker: "E" });
    const blocked = await assign({ id: z, worker: "C", depends_on: [y, x] });
    expect(blocked.status).toBe("blocked");
    expect(blocked.depends_on).toEqual([{ id: x, status: "queued" }, { id: y, status: "queued" }]);
    expect((await claim("B", x)).claimed_now).toBe(true);
    expect((await claim("E", y)).claimed_now).toBe(true);
    // Hold the lease lock so both finishes start and wait on it, then let them race.
    let free!: () => void;
    const gate = new Promise<void>(resolve => { free = resolve; });
    const holder = sql.begin(async tx => { await tx`SELECT pg_advisory_xact_lock(${LEASE_LOCK})`; await gate; });
    let both: Promise<unknown> | undefined;
    try {
      await until(async () => (await sql`SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND granted
          AND database=(SELECT oid FROM pg_database WHERE datname=current_database())`)[0].n >= 1, "the held lease lock");
      both = Promise.all([finish("B", x), finish("E", y)]);
      await until(async () => (await sql`SELECT count(*)::int AS n FROM pg_locks
          WHERE locktype='advisory' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())`)[0].n === 2,
        "both finishes to wait on the lease lock");
    } finally {
      free();
      await holder;
    }
    await both;
    expect(await status(z)).toBe("queued");
    expect((await events("ticket_released", z)).map((e: any) => e.data.ticket)).toEqual([z]);
    // A later finish of the same tickets (a retry) releases nothing again.
    await finish("B", x);
    expect((await events("ticket_released", z)).length).toBe(1);
    const listed = (await broker.dispatch(A, "get_task", { id: z })) as any;
    expect(listed.depends_on).toEqual([{ id: x, status: "done" }, { id: y, status: "done" }]);
  });

  test("failure: a failed dependency cancels the blocked chain transitively, with one note to the coordinator", async () => {
    const [a, b, c, d, other] = [nextId("a"), nextId("b"), nextId("c"), nextId("d"), nextId("other")];
    await assign({ id: a, worker: "B" });
    await assign({ id: other, worker: "D" });
    await assign({ id: b, worker: "C", depends_on: [a], paths: ["chain/b.ts"] });
    await assign({ id: c, worker: "D", depends_on: [b] });
    await assign({ id: d, worker: "C", depends_on: [other, c] });
    expect([await status(b), await status(c), await status(d)]).toEqual(["blocked", "blocked", "blocked"]);
    await claim("B", a);
    await finish("B", a, "failed");
    expect([await status(b), await status(c), await status(d), await status(other)]).toEqual(["cancelled", "cancelled", "cancelled", "queued"]);
    expect((await events("ticket_cancelled", c))[0].data.reason).toBe(`dependency ${a} failed`);
    expect((await sql`SELECT released_at IS NOT NULL AS r, release_reason FROM ticket_leases WHERE ticket_id=${b}`)[0])
      .toEqual({ r: true, release_reason: "cancelled" });
    const notes = await sql`SELECT data FROM events WHERE kind='note' AND ticket_id=${a}`;
    expect(notes.map((n: any) => ({ ...n.data, message_id: undefined })))
      .toEqual([{ dependency: a, status: "failed", cancelled: [b, c, d], message_id: undefined }]);
    const [message] = await sql`SELECT peer, body FROM messages WHERE id=${notes[0].data.message_id}`;
    expect(message).toEqual({ peer: "A", body: `Dependency ${a} failed: cancelled ${b}, ${c}, ${d}` });
    // cancel_task on a queued dependency cancels its blocked dependents the same way.
    const [q, r] = [nextId("q"), nextId("r")];
    await assign({ id: q, worker: "B" });
    await assign({ id: r, worker: "C", depends_on: [q] });
    await broker.dispatch(A, "cancel_task", { id: q, reason: "not needed" });
    expect(await status(r)).toBe("cancelled");
    expect((await events("ticket_cancelled", r))[0].data.reason).toBe(`dependency ${q} cancelled`);
  });

  test("leases: overlapping a transitive dependency's lease is allowed; any other overlap is still 409", async () => {
    const [base, mid, top, stranger] = [nextId("base"), nextId("mid"), nextId("top"), nextId("stranger")];
    await assign({ id: base, worker: "B", paths: ["lease/**"] });
    expect((await assign({ id: mid, worker: "C", depends_on: [base], paths: ["lease/mid.ts"], force: false })).status).toBe("blocked");
    // A dependency of a dependency counts too, and so does the dependent's own overlap with mid.
    expect((await assign({ id: top, worker: "D", depends_on: [mid], paths: ["lease/**"], force: false })).status).toBe("blocked");
    const conflict = await refused(broker.dispatch(A, "assign_task",
      { id: stranger, worker: "D", body: "work", paths: ["lease/other.ts"] }));
    expect(conflict).toEqual({ status: 409, message: `paths leased by B (${base})` });
    expect(await status(stranger)).toBeUndefined();
    // Reassigning the blocked ticket keeps the exemption (dependencies read from the table) and its status.
    const moved = (await broker.dispatch(A, "reassign_task", { id: mid, worker: "D", force: false })) as any;
    expect([moved.worker, moved.status]).toEqual(["D", "blocked"]);
    // The other direction: the dependency itself may move beside its dependents' leases (D holds mid and top).
    const base2 = (await broker.dispatch(A, "reassign_task", { id: base, worker: "C", force: false })) as any;
    expect([base2.worker, base2.status]).toEqual(["C", "queued"]);
  });

  test("a blocked ticket cannot be claimed until its dependency is done; unknown dependencies are 404", async () => {
    const [dep, wait] = [nextId("dep"), nextId("wait")];
    await assign({ id: dep, worker: "B" });
    await assign({ id: wait, worker: "C", depends_on: [dep] });
    expect(await claim("C", wait)).toEqual({ claimed_now: false, status: "blocked", run: null });
    expect(await status(wait)).toBe("blocked");
    expect((await refused(broker.dispatch(A, "message_ticket", { ticket_id: wait, body: "hi" }))).status).toBe(409);
    expect((await refused(assign({ id: nextId("bad"), worker: "C", depends_on: ["nope-404"] }))).status).toBe(404);
    // A dependency that already failed or was cancelled could never release it: 409, nothing created.
    const gone = nextId("gone");
    await assign({ id: gone, worker: "B" });
    await broker.dispatch(A, "cancel_task", { id: gone, reason: "x" });
    const late = nextId("late");
    expect(await refused(assign({ id: late, worker: "C", depends_on: [gone] })))
      .toEqual({ status: 409, message: `depends_on ticket ${gone} is cancelled` });
    expect(await status(late)).toBeUndefined();
    // Two dependencies: the first one done is not enough.
    const [dep2, both] = [nextId("dep2"), nextId("both")];
    await assign({ id: dep2, worker: "D" });
    await assign({ id: both, worker: "C", depends_on: [dep, dep2] });
    await claim("B", dep);
    await finish("B", dep);
    expect([await status(wait), await status(both)]).toEqual(["queued", "blocked"]);
    expect((await claim("C", wait)).claimed_now).toBe(true);
    await claim("D", dep2);
    await finish("D", dep2);
    expect(await status(both)).toBe("queued");
    // All dependencies already done: queued at once.
    expect((await assign({ id: nextId("ready"), worker: "C", depends_on: [dep] })).status).toBe("queued");
    // No foreign keys: a dependency deleted out of band shows as missing and its blocked dependent is
    // cancelled by the next transaction that assigns or ends a ticket, never left blocked.
    const [lost, orphan] = [nextId("lost"), nextId("orphan")];
    await assign({ id: lost, worker: "B" });
    await assign({ id: orphan, worker: "C", depends_on: [lost] });
    await sql`DELETE FROM tickets WHERE id=${lost}`;
    expect(((await broker.dispatch(A, "get_task", { id: orphan })) as any).depends_on).toEqual([{ id: lost, status: "missing" }]);
    await assign({ id: nextId("any"), worker: "B" });
    expect(await status(orphan)).toBe("cancelled");
    expect((await events("ticket_cancelled", orphan))[0].data.reason).toBe(`dependency ${lost} missing`);
    // Its ID deleted out of band too and assigned again: the new ticket inherits none of the old edges.
    await sql`DELETE FROM tickets WHERE id=${orphan}`;
    await assign({ id: orphan, worker: "C", depends_on: [dep] });
    expect(((await broker.dispatch(A, "get_task", { id: orphan })) as any).depends_on).toEqual([{ id: dep, status: "done" }]);
    // A dependency done, its dependent released, then the dependency deleted out of band and assigned
    // again: the released dependent keeps its recorded dependency and an identical retry still matches.
    const [first, next] = [nextId("first"), nextId("next")];
    await assign({ id: first, worker: "B" });
    await assign({ id: next, worker: "C", depends_on: [first] });
    await claim("B", first);
    await finish("B", first);
    expect(await status(next)).toBe("queued");
    await sql`DELETE FROM tickets WHERE id=${first}`;
    await assign({ id: first, worker: "B" });
    expect(((await broker.dispatch(A, "get_task", { id: next })) as any).depends_on).toEqual([{ id: first, status: "queued" }]);
    expect((await assign({ id: next, worker: "C", depends_on: [first] })).status).toBe("queued");
    // The recreated ticket cancelled: its cascade does not step through the released dependent to
    // a ticket blocked on that dependent.
    const after = nextId("after");
    await assign({ id: after, worker: "D", depends_on: [next] });
    await broker.dispatch(A, "cancel_task", { id: first, reason: "x" });
    expect([await status(next), await status(after)]).toEqual(["queued", "blocked"]);
  });

  test("race: assign_task(b depends_on a) against cancel_task(a) on another broker never leaves b blocked on a cancelled a", async () => {
    const outcome = (r: PromiseSettledResult<any>) => r.status === "fulfilled"
      ? r.value.status : { status: r.reason.status, message: r.reason.message };
    const stuck = () => sql`SELECT t.id FROM tickets t JOIN ticket_dependencies d ON d.ticket_id = t.id
      LEFT JOIN tickets p ON p.id = d.depends_on WHERE t.status = 'blocked' AND (p.id IS NULL OR p.status IN ('failed','cancelled'))`;
    const cancelA = (a: string) => () => broker2.dispatch(A, "cancel_task", { id: a, reason: "race" }) as Promise<any>;
    // 1. a is blocked on x, deleted out of band: the assignment's own missing-dependency cleanup
    // cancels a before b's dependencies are read, so b is refused (409, its whole transaction rolled
    // back with that cleanup); the cancel that follows ends the still blocked a.
    const [x1, a1, b1] = [nextId("x"), nextId("a"), nextId("b")];
    await assign({ id: x1, worker: "B" });
    await assign({ id: a1, worker: "D", depends_on: [x1] });
    await sql`DELETE FROM tickets WHERE id=${x1}`;
    const [assigned1, cancelled1] = await inOrder(() => assign({ id: b1, worker: "C", depends_on: [a1] }), cancelA(a1));
    expect(outcome(assigned1)).toEqual({ status: 409, message: `depends_on ticket ${a1} is cancelled` });
    expect(outcome(cancelled1)).toBe("cancelled");
    expect([await status(a1), await status(b1)]).toEqual(["cancelled", undefined]);
    // 2. The assignment first: b is blocked, then the cancel cascades to it with the note.
    const [a2, b2] = [nextId("a"), nextId("b")];
    await assign({ id: a2, worker: "D" });
    const [assigned2, cancelled2] = await inOrder(() => assign({ id: b2, worker: "C", depends_on: [a2] }), cancelA(a2));
    expect([outcome(assigned2), outcome(cancelled2)]).toEqual(["blocked", "cancelled"]);
    expect(await status(b2)).toBe("cancelled");
    expect((await events("ticket_cancelled", b2))[0].data.reason).toBe(`dependency ${a2} cancelled`);
    expect((await sql`SELECT data FROM events WHERE kind='note' AND ticket_id=${a2}`)[0].data.cancelled).toEqual([b2]);
    // 3. The cancel first: b is refused.
    const [a3, b3] = [nextId("a"), nextId("b")];
    await assign({ id: a3, worker: "D" });
    const [cancelled3, assigned3] = await inOrder(cancelA(a3), () => assign({ id: b3, worker: "C", depends_on: [a3] }));
    expect([outcome(cancelled3), outcome(assigned3)])
      .toEqual(["cancelled", { status: 409, message: `depends_on ticket ${a3} is cancelled` }]);
    expect(await status(b3)).toBeUndefined();
    expect(await stuck()).toEqual([]);
  });
});
