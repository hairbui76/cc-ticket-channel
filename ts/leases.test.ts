// File leases (ts/leases.ts): glob normalization, the conservative overlap matcher, and the lease
// queries against a throwaway PostgreSQL database. The HTTP side (assign_task 409, follow-ups, force,
// release, list_workers, /api/leases) is in broker.test.ts.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { RequestError } from "./auth";
import { connect, migrate, type Sql } from "./db";
import { createTestDatabase, dropTestDatabase } from "./testing";
import {
  LeaseConflict, activeLeases, conflictsWith, errorBody, globsOverlap, leaseOf, leasesHeld, normalizeGlob, overlappingPaths,
  parsePaths, queueDepths, releaseLease, suggestion, writeLease,
} from "./leases";

function status(fn: () => unknown): number | string {
  try { fn(); return "ok"; } catch (error) { return error instanceof RequestError ? error.status : String(error); }
}

describe("normalizeGlob and parsePaths", () => {
  test("normalization: ./ collapses, a trailing / is /**, repeated ** collapse", () => {
    expect(normalizeGlob("ts/core.ts")).toBe("ts/core.ts");
    expect(normalizeGlob("./ts/./core.ts")).toBe("ts/core.ts");
    expect(normalizeGlob("dashboard/")).toBe("dashboard/**");
    expect(normalizeGlob("dashboard/**/")).toBe("dashboard/**");
    expect(normalizeGlob("a/**/**/b")).toBe("a/**/b");
    expect(normalizeGlob("**")).toBe("**");
    expect(normalizeGlob("./")).toBe("**");
    expect(normalizeGlob("ts/*.test.ts")).toBe("ts/*.test.ts");
    expect(normalizeGlob("docs/ré sumé?.md")).toBe("docs/ré sumé?.md");
    expect(normalizeGlob("x".repeat(200))).toBe("x".repeat(200));
  });

  test("refused: a leading /, .., backslashes, empty segments, ** inside a segment, [ ] { }, controls, length", () => {
    for (const glob of ["/etc/passwd", "../x", "a/../b", "a\\b", "a//b", "", ".", "a/**b", "**.ts", "a/[ab].ts",
      "a/{b,c}", "a\tb", "a\nb", "x".repeat(201), 7, null]) {
      expect({ glob, status: status(() => normalizeGlob(glob as string)) }).toEqual({ glob, status: 400 });
    }
  });

  test("the 200-character limit holds after normalizing, so normalizing is idempotent", () => {
    // 198 + "/" normalizes to 198 + "/**" = 201 characters: refused.
    expect(status(() => normalizeGlob("a".repeat(198) + "/"))).toBe(400);
    expect(() => normalizeGlob("a".repeat(198) + "/")).toThrow("longer than 200 characters once normalized");
    // 197 + "/" becomes exactly 200 characters: accepted, and stable.
    const edge = normalizeGlob("a".repeat(197) + "/");
    expect(edge).toBe("a".repeat(197) + "/**");
    expect([...edge].length).toBe(200);
    expect(normalizeGlob(edge)).toBe(edge);
    expect(globsOverlap(edge, "**")).toBe(true);
    for (const glob of ["./ts/./core.ts", "dashboard/", "a/**/**/b", "x".repeat(200), "./" + "y".repeat(197) + "/"]) {
      const once = normalizeGlob(glob);
      expect({ glob, twice: normalizeGlob(once) }).toEqual({ glob, twice: once });
    }
  });

  test("parsePaths: absent is null; 1..50 globs, normalized, duplicates dropped; errors name the index", () => {
    expect(parsePaths(undefined)).toBeNull();
    expect(parsePaths(null)).toBeNull();
    expect(parsePaths(["./ts/core.ts", "ts/core.ts", "dashboard/"])).toEqual(["ts/core.ts", "dashboard/**"]);
    expect(parsePaths(Array.from({ length: 50 }, (_, i) => `f${i}`))).toHaveLength(50);
    for (const value of [[], "ts/core.ts", Array.from({ length: 51 }, (_, i) => `f${i}`), {}]) {
      expect({ value, status: status(() => parsePaths(value)) }).toEqual({ value, status: 400 });
    }
    try { parsePaths(["ok", "/abs"]); } catch (error) { expect((error as Error).message).toStartWith("Invalid paths[1]:"); }
  });
});

describe("globsOverlap (conservative)", () => {
  const yes = (a: string, b: string) => { expect({ a, b, overlap: globsOverlap(a, b) }).toEqual({ a, b, overlap: true });
    expect({ a: b, b: a, overlap: globsOverlap(b, a) }).toEqual({ a: b, b: a, overlap: true }); };
  const no = (a: string, b: string) => { expect({ a, b, overlap: globsOverlap(a, b) }).toEqual({ a, b, overlap: false });
    expect({ a: b, b: a, overlap: globsOverlap(b, a) }).toEqual({ a: b, b: a, overlap: false }); };

  test("literal vs literal", () => {
    yes("ts/core.ts", "ts/core.ts");
    yes("ts/core.ts", "./ts/core.ts");
    no("ts/core.ts", "ts/broker.ts");
    no("ts/core.ts", "ts/core.ts.bak");
    no("ts", "ts/core.ts");
    no("README.md", "readme.md");
  });

  test("* within a segment", () => {
    yes("ts/*.ts", "ts/core.ts");
    yes("ts/*", "ts/core.ts");
    yes("ts/*.ts", "ts/*.test.ts");
    yes("ts/core*", "ts/*.ts");
    yes("*", "README.md");
    no("ts/*.ts", "ts/testing/x.ts");
    no("ts/*.ts", "ts/core.js");
    no("ts/*.ts", "dashboard/app.ts");
    no("*.md", "docs/a.md");
  });

  test("** at the start, the middle and the end", () => {
    yes("**", "anything/at/all.ts");
    yes("**/x.ts", "ts/testing/x.ts");
    yes("**/x.ts", "x.ts");
    no("**/x.ts", "ts/y.ts");
    yes("ts/**/x.ts", "ts/x.ts");
    yes("ts/**/x.ts", "ts/a/b/c/x.ts");
    no("ts/**/x.ts", "dashboard/x.ts");
    yes("dashboard/**", "dashboard/app.js");
    yes("dashboard/**", "dashboard/");
    yes("dashboard/**", "dashboard");
    no("dashboard/**", "dash/app.js");
    yes("dashboard/**", "dashboard/*.css");
    yes("**/*.test.ts", "ts/**");
    yes("a/**/b/**/c", "a/x/b/y/c");
    no("a/**/b", "a/x/c");
  });

  test("? matches exactly one character within a segment", () => {
    yes("ts/cor?.ts", "ts/core.ts");
    no("ts/co?.ts", "ts/core.ts");
    yes("ts/?ore.ts", "ts/*.ts");
    yes("?", "a");
    no("?", "ab");
    no("?", "a/b");
  });

  test("two wildcard globs overlap when some path matches both", () => {
    yes("ts/*-worker.ts", "ts/codex-*");
    no("ts/*.ts", "ts/*.js");
    yes("*/core.ts", "ts/**");
    no("*/core.ts", "ts/a/core.ts");
    expect(overlappingPaths(["ts/core.ts"], ["dashboard/**", "ts/*.ts", "ts/testing/**"])).toEqual(["ts/*.ts"]);
    expect(overlappingPaths(["README*"], ["docs/**"])).toEqual([]);
  });
});

describe("conflict body and suggestion", () => {
  const conflicts = [{ actor: "B", ticket: "t1", paths: ["ts/**"], status: "running" as const, repo: null, owner: "A" }];
  test("409 body: error, conflicts and the suggestion", () => {
    const error = new LeaseConflict(conflicts, suggestion(conflicts, { available: true, queued: 1 }, "A"));
    expect(error.status).toBe(409);
    expect(errorBody(error)).toEqual({ error: "paths leased by B (t1)", conflicts,
      suggestion: "assign to B as a follow-up (it has 1 waiting)" });
    expect(errorBody(new RequestError(400, "nope"))).toEqual({ error: "nope" });
  });
  test("follow-up only to a single available holder with at most 1 waiting", () => {
    const split = "split the ticket by files, or use a wip branch and a merge ticket";
    expect(suggestion(conflicts, { available: true, queued: 0 }, "A")).toBe("assign to B as a follow-up (it has 0 waiting)");
    expect(suggestion(conflicts, { available: true, queued: 2 }, "A")).toBe(split);
    expect(suggestion(conflicts, { available: false, queued: 0 }, "A")).toBe(split);
    expect(suggestion([...conflicts, { ...conflicts[0], actor: "C", ticket: "t2" }], null, "A")).toBe(split);
  });
});

describe("/mcp: the lease policy and a conflict's details", () => {
  test("tool descriptions and coordinator instructions carry the policy; a 409 tool error carries conflicts and suggestion", async () => {
    const { LEASE_POLICY, handleMcp, instructions, toolsFor } = await import("./mcp");
    const tools = Object.fromEntries(toolsFor("coordinator").map(t => [t.name, t]));
    expect(tools.release_lease.inputSchema).toMatchObject({ required: ["id"] });
    expect((tools.assign_task.inputSchema as any).properties.paths).toEqual({ type: "array", minItems: 1, maxItems: 50,
      items: { type: "string", minLength: 1, maxLength: 200 } });
    expect(tools.assign_task.description).toContain(LEASE_POLICY);
    expect(toolsFor("worker").map(t => t.name)).not.toContain("release_lease");
    expect(instructions("coordinator", { actor: "A", label: "A" })).toContain(LEASE_POLICY);
    expect(instructions("worker", { actor: "B", label: "B" })).not.toContain("release_lease");
    // Goal 10: reassign_task and cancel_task, coordinator only.
    const { REASSIGN_POLICY, CANCEL_POLICY } = await import("./mcp");
    expect(tools.reassign_task.inputSchema).toEqual({ type: "object", additionalProperties: false, required: ["id", "worker"],
      properties: { id: expect.any(Object), worker: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$" }, force: { type: "boolean" } } });
    expect(tools.cancel_task.inputSchema).toEqual({ type: "object", additionalProperties: false, required: ["id", "reason"],
      properties: { id: expect.any(Object), reason: { type: "string", minLength: 1, maxLength: 500 } } });
    expect(tools.reassign_task.description).toContain(REASSIGN_POLICY);
    expect(tools.cancel_task.description).toContain(CANCEL_POLICY);
    for (const text of [instructions("coordinator", { actor: "A", label: "A" }), tools.execute.description]) {
      expect(text).toContain("reassign_task");
      expect(text).toContain("cancel_task");
    }
    expect(instructions("coordinator", { actor: "A", label: "A" })).toContain(REASSIGN_POLICY);
    expect(instructions("coordinator", { actor: "A", label: "A" })).toContain(CANCEL_POLICY);
    expect(toolsFor("worker").map(t => t.name)).not.toContain("reassign_task");
    expect(toolsFor("worker").map(t => t.name)).not.toContain("cancel_task");
    expect(instructions("worker", { actor: "B", label: "B" })).not.toContain("cancel_task");
    for (const phrase of ["paths", "follow-up", "at most 1", "split the work by files", "wip branches plus a merge ticket",
      "force only on the operator's explicit instruction", "release_lease"]) expect(LEASE_POLICY).toContain(phrase);
    const conflicts = [{ actor: "B", ticket: "t1", paths: ["ts/**"], status: "running" as const, repo: null, owner: "A" }];
    const request = new Request("http://broker/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "assign_task", arguments: { id: "t2", worker: "C", body: "x", paths: ["ts/a.ts"] } } }) });
    const response = await handleMcp(request, { actor: "A" } as any, async () => { throw new LeaseConflict(conflicts, "split"); }, {});
    const result = (await response.json() as any).result;
    expect(result.isError).toBe(true);
    const [first, second] = result.content[0].text.split("\n");
    expect(first).toBe("paths leased by B (t1)");
    expect(JSON.parse(second)).toEqual({ error: "paths leased by B (t1)", conflicts, suggestion: "split" });
  });
});

describe("lease queries", () => {
  let url = "";
  let sql: Sql;
  beforeAll(async () => {
    url = await createTestDatabase("leases");
    sql = connect(url, 2);
    await migrate(sql);
  });
  afterAll(async () => {
    await sql?.close();
    if (url) await dropTestDatabase(url);
  });
  beforeEach(async () => {
    await sql`DELETE FROM ticket_leases`;
    await sql`DELETE FROM tickets`;
  });
  const ticket = (id: string, worker: string, status = "queued", acknowledged = false) =>
    sql`INSERT INTO tickets(id,worker,body,status,acknowledged) VALUES (${id},${worker},'x',${status},${acknowledged})`;

  test("migration 10: the table, its checks and the active index", async () => {
    expect((await sql`SELECT version FROM schema_migrations WHERE version = 10`).length).toBe(1);
    expect((await sql`SELECT indexname FROM pg_indexes WHERE tablename='ticket_leases'`).map((r: any) => r.indexname).sort())
      .toEqual(["ticket_leases_active", "ticket_leases_pkey"]);
    await expect(sql`INSERT INTO ticket_leases(ticket_id,actor,paths) VALUES ('missing','B',${["x"]})`).rejects.toThrow();
    await ticket("t", "B");
    await expect(sql`INSERT INTO ticket_leases(ticket_id,actor,paths) VALUES ('t','B',${[]})`).rejects.toThrow();
    await expect(sql`INSERT INTO ticket_leases(ticket_id,actor,paths,release_reason) VALUES ('t','B',${["x"]},'acked')`).rejects.toThrow();
  });

  test("migration 11: a lease may be released as cancelled, of a cancelled ticket; other reasons and statuses are refused", async () => {
    expect((await sql`SELECT max(version)::int AS v FROM schema_migrations`)[0].v).toBeGreaterThanOrEqual(11);
    await ticket("c", "B", "cancelled", true);
    await expect(ticket("z", "B", "stopped")).rejects.toThrow();
    await writeLease(sql, "c", "B", ["x/**"], null);
    expect(await releaseLease(sql, "c", "A", "cancelled")).toBe(true);
    expect(await leaseOf(sql, "c")).toMatchObject({ active: false, reason: "cancelled", released_by: "A" });
    await expect(sql`UPDATE ticket_leases SET release_reason='dropped' WHERE ticket_id='c'`).rejects.toThrow();
    // A cancelled ticket counts as acknowledged: an unreleased lease of one is not active either.
    await ticket("c2", "B", "cancelled", true);
    await writeLease(sql, "c2", "B", ["y/**"], null);
    expect((await leaseOf(sql, "c2"))!.active).toBe(false);
    expect(await conflictsWith(sql, "new", "C", ["y/a"], [], null, null)).toEqual([]);
  });

  test("active while queued, running or unacknowledged; released by release or ack; refreshed by a retry", async () => {
    await ticket("q", "B");
    await ticket("r", "B", "running");
    await ticket("d", "C", "done");
    await ticket("a", "C", "done", true);
    for (const [id, actor, paths] of [["q", "B", ["ts/core.ts"]], ["r", "B", ["dashboard/**"]], ["d", "C", ["ts/*.ts"]],
      ["a", "C", ["**"]]] as const) await writeLease(sql, id, actor, paths, null);
    // The acknowledged ticket's lease is not active, even before its release is recorded.
    expect((await activeLeases(sql)).map(l => [l.ticket, l.actor, l.status])).toEqual([["q", "B", "queued"], ["r", "B", "running"],
      ["d", "C", "done"]]);
    expect((await leaseOf(sql, "a"))!.active).toBe(false);
    // Another actor's overlapping lease conflicts; the same actor's never does.
    expect((await conflictsWith(sql, "new", "C", ["ts/core.ts"], [], null, null)).map(c => [c.actor, c.ticket])).toEqual([["B", "q"]]);
    expect((await conflictsWith(sql, "new", "B", ["ts/core.ts"], [], null, null)).map(c => [c.actor, c.ticket])).toEqual([["C", "d"]]);
    expect(await conflictsWith(sql, "new", "D", ["README.md"], [], null, null)).toEqual([]);
    // A ticket never conflicts with its own lease (a retry), whoever asks.
    expect(await conflictsWith(sql, "d", "D", ["ts/x.ts"], [], null, null)).toEqual([]);
    expect((await conflictsWith(sql, "other", "D", ["ts/x.ts"], [], null, null)).map(c => c.ticket)).toEqual(["d"]);
    expect((await leasesHeld(sql)).get("B")).toEqual([{ ticket: "q", repo: null, paths: ["ts/core.ts"], status: "queued" },
      { ticket: "r", repo: null, paths: ["dashboard/**"], status: "running" }]);
    expect(Object.fromEntries(await queueDepths(sql))).toEqual({ B: 1 });
    // Release: once, with who and why; a released lease is not refreshed by a retry.
    expect(await releaseLease(sql, "q", "A", "released")).toBe(true);
    expect(await releaseLease(sql, "q", "A", "released")).toBe(false);
    expect(await leaseOf(sql, "q")).toMatchObject({ active: false, reason: "released", released_by: "A", released_at: expect.any(String) });
    await writeLease(sql, "q", "B", ["other/**"], null);
    expect((await leaseOf(sql, "q"))!.paths).toEqual(["ts/core.ts"]);
    // An active lease is refreshed.
    await writeLease(sql, "r", "B", ["dashboard/app.js"], null);
    expect(await leaseOf(sql, "r")).toMatchObject({ active: true, paths: ["dashboard/app.js"], reason: null, released_at: null });
    expect(await leaseOf(sql, "nothing")).toBeNull();
    // Ticket rows carry the lease's paths (TICKET_COLUMNS), also in RETURNING.
    const { TICKET_COLUMNS, ticketRow } = await import("./db");
    const [row] = await sql.unsafe(`UPDATE tickets SET status='running' WHERE id='r' RETURNING ${TICKET_COLUMNS}`);
    expect(ticketRow(row).paths).toEqual(["dashboard/app.js"]);
  });
});
