// token-diet td-4: search_tickets against a real broker: role exposure (/mcp tools/list for the coordinator and a
// worker), LIKE escaping (% and _ are literal), the limit bound, the snippet length, and that a worker reads every
// ticket's snippet but cannot write through Code Mode.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "./db";
import { pinAccessMcp, pinAccessV1, SEARCH_TIMEOUT_MS, searchSnippet, searchTickets } from "./core";
import { RequestError } from "./auth";
import { toolsFor } from "./mcp";
import { createTestDatabase, dropTestDatabase, root, startBroker } from "./testing";

const dir = mkdtempSync(join(tmpdir(), "ticket-td4-search-"));
const keys = join(dir, "keys");
let dbUrl = "";
let broker: Awaited<ReturnType<typeof startBroker>>;
let tokens: Record<string, string> = {};
const session = { A: crypto.randomUUID(), B: crypto.randomUUID(), C: crypto.randomUUID() } as Record<string, string>;

beforeAll(async () => {
  const init = Bun.spawnSync(["bun", "ts/broker.ts", "init", "--keys", keys, "--worker", "B", "--worker", "C"], { cwd: root });
  expect(init.exitCode).toBe(0);
  dbUrl = await createTestDatabase("td4search");
  broker = await startBroker(keys, dbUrl, dir);
  tokens = Object.fromEntries(["A", "B", "C"].map(a => [a, readFileSync(join(keys, a + ".token"), "utf-8").trim()]));
  const sql = connect(dbUrl, 1);
  try {
    const long = "x ".repeat(400);
    await sql`INSERT INTO tickets (id, worker, body, status, result, finished_at) VALUES
      ('td4-pct', 'C', ${"rate is 100% done\n\n  here"}, 'done', null, now()),
      ('td4-plain', 'C', 'rate is 1000 done', 'done', ${long + "found the 100x NEEDLE in   ts/core.ts " + long}, now()),
      ('td4-under', 'C', 'snake a_b case', 'queued', null, null),
      ('td4-ab', 'C', 'snake axb case', 'queued', null, null),
      ('th1-run', 'C', 'th1 scope probe', 'running', null, null),
      ('th1-blk', 'C', 'th1 scope probe', 'blocked', null, null),
      ('th1-fail', 'C', 'th1 scope probe', 'failed', 'th1 scope probe failed', now()),
      ('th1-cxl', 'C', 'th1 scope probe', 'cancelled', null, now())`;
  } finally { await sql.close(); }
});
afterAll(async () => {
  await broker?.stop();
  await dropTestDatabase(dbUrl);
  rmSync(dir, { recursive: true, force: true });
});

const tool = (actor: string, name: string, args: unknown) => fetch(`${broker.base}/v1/tools/${name}`, { method: "POST",
  headers: { "content-type": "application/json", authorization: "Bearer " + tokens[actor], "x-ticket-session": session[actor] },
  body: JSON.stringify(args) });
const search = async (actor: string, args: Record<string, unknown>) => {
  const response = await tool(actor, "search_tickets", args);
  expect(response.status).toBe(200);
  return (await response.json() as any).tickets as any[];
};
describe("search_tickets", () => {
  test("listed for the coordinator and for workers, with the same schema; a read (read pin)", async () => {
    for (const actor of ["A", "B"]) {
      const spec = toolsFor(actor).find(t => t.name === "search_tickets")!;
      expect(spec.inputSchema).toEqual({ type: "object", additionalProperties: false, required: ["query"], properties: {
        query: { type: "string", minLength: 2, maxLength: 200 },
        limit: { type: "integer", minimum: 1, maximum: 10, description: "Default 10." } } });
    }
    expect(pinAccessV1("search_tickets")).toBe("read");
    expect(pinAccessMcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_tickets" } })).toBe("read");
  });

  test("% and _ match only themselves; id, body and result are searched case-insensitively, newest first", async () => {
    expect((await search("A", { query: "100%" })).map(t => t.id)).toEqual(["td4-pct"]);
    expect((await search("A", { query: "a_b" })).map(t => t.id)).toEqual(["td4-under"]);
    expect(await search("A", { query: "\\_" })).toEqual([]); // a backslash is literal too, never a pattern error
    expect((await search("A", { query: "needle in" })).map(t => t.id)).toEqual(["td4-plain"]);
    expect((await search("A", { query: "TD4-" })).map(t => t.id)).toEqual(["td4-ab", "td4-under", "td4-plain", "td4-pct"]);
  });

  test("limit 1..10 (default 10) and query 2..200 are enforced; unknown arguments are refused", async () => {
    expect(await search("A", { query: "td4-", limit: 2 })).toHaveLength(2);
    for (const args of [{ query: "td4-", limit: 0 }, { query: "td4-", limit: 11 }, { query: "td4-", limit: 1.5 }, { query: "x" },
      { query: "y".repeat(201) }, { query: 42 }, { query: "td4-", extra: 1 }, { query: "a\u0000b" }]) {
      expect((await tool("A", "search_tickets", args)).status).toBe(400);
    }
  });

  test("a hit carries status, worker, goal, a time and a <= 200-character whitespace-collapsed snippet (result first)", async () => {
    const [hit] = await search("A", { query: "needle" });
    expect(Object.keys(hit).sort()).toEqual(["finished_at", "goal", "id", "snippet", "status", "worker"]);
    expect(hit).toMatchObject({ id: "td4-plain", status: "done", worker: "C", goal: null });
    expect(Array.from(hit.snippet).length).toBeLessThanOrEqual(200);
    expect(hit.snippet).toContain("found the 100x NEEDLE in ts/core.ts");
    // A body match when the result lacks the query; an unfinished ticket gives updated_at.
    expect((await search("A", { query: "rate is 100" })).find(t => t.id === "td4-plain").snippet).toBe("rate is 1000 done");
    expect((await search("A", { query: "100% done" }))[0].snippet).toBe("rate is 100% done here");
    expect(Object.keys((await search("A", { query: "a_b" }))[0])).toContain("updated_at");
    expect(Array.from(searchSnippet("é".repeat(500) + "Q", "q")).length).toBe(200);
  });

  test("th-1 boundary: a worker sees only finished tickets (done, failed, cancelled), the coordinator every ticket", async () => {
    const all = ["th1-cxl", "th1-fail", "th1-blk", "th1-run"];
    expect((await search("A", { query: "th1 scope" })).map(t => t.id)).toEqual(all);
    expect((await search("B", { query: "th1 scope" })).map(t => t.id)).toEqual(["th1-cxl", "th1-fail"]);
    expect(await search("B", { query: "td4-under" })).toEqual([]); // queued
    expect((await search("B", { query: "needle" })).map(t => t.id)).toEqual(["td4-plain"]); // another worker's done ticket
    const run = async (actor: string, code: string) => { const r = await tool(actor, "execute", { code }); return [r.status, await r.json()] as [number, any]; };
    const ids = (batch: any) => batch.results[0].result.tickets.map((t: any) => t.id);
    expect(ids((await run("B", `ticket.call("search_tickets", {query: "th1 scope"})`))[1])).toEqual(["th1-cxl", "th1-fail"]);
    expect(ids((await run("A", `ticket.call("search_tickets", {query: "th1 scope"})`))[1])).toEqual(all);
  });

  test("a worker cannot write through search or Code Mode", async () => {
    expect((await tool("B", "get_task", { id: "td4-plain" })).status).toBe(404);
    const r = await tool("B", "execute", { code: `ticket.call("search_tickets", {query: "td4-under"}); ticket.call("cancel_task", {id: "td4-under", reason: "x"})` });
    expect([r.status, await r.json()]).toEqual([400, { error: "Unknown ticket operation" }]);
    const sql = connect(dbUrl, 1);
    try { expect((await sql`SELECT status FROM tickets WHERE id='td4-under'`)[0].status).toBe("queued"); }
    finally { await sql.close(); }
  });

  test("th-1: at most 3 search_tickets calls per Code Mode batch; the 4th is a catchable 400, the rest of the batch runs", async () => {
    const r = await tool("A", "execute", { code: `for (let i = 0; i < 3; i++) ticket.call("search_tickets", {query: "needle"});
      let refused; try { ticket.call("search_tickets", {query: "needle"}); } catch (e) { refused = [e.status, e.message]; }
      ticket.call("get_task", {id: "td4-plain"}); refused` });
    const body: any = await r.json();
    expect(r.status).toBe(200);
    expect(body.results.map((x: any) => x.operation)).toEqual(["search_tickets", "search_tickets", "search_tickets", "search_tickets", "get_task"]);
    expect(body.results[3].error).toEqual({ status: 400, message: "At most 3 search_tickets calls per Code Mode batch" });
    expect(body.results[4].result.id).toBe("td4-plain");
    // A new batch has its own allowance.
    expect((await tool("A", "execute", { code: `ticket.call("search_tickets", {query: "needle"})` })).status).toBe(200);
  });

  test("th-1: the 2 s statement timeout holds for the search query only and never leaks into the transaction", async () => {
    const sql = connect(dbUrl, 1);
    try {
      await sql.begin(async tx => {
        await tx`SET LOCAL statement_timeout = '7s'`;
        // Observe the setting the search query itself runs under: wrap the transaction's unsafe().
        const seen: string[] = [];
        let cancel = false;
        const spy = new Proxy(tx, { get(target: any, key) {
          if (key !== "unsafe") return target[key];
          return async (text: string, params: unknown[]) => {
            seen.push((await target`SELECT current_setting('statement_timeout') AS t`)[0].t);
            // A real query cancel (SQLSTATE 57014, what a timeout raises) without waiting: cancel our own statement.
            if (cancel) await target`SELECT pg_cancel_backend(pg_backend_pid())`;
            return target.unsafe(text, params);
          };
        } }) as any;
        await tx`SAVEPOINT s1`;
        expect((await searchTickets(spy, { query: "needle" }, true, false)).tickets.map((t: any) => t.id)).toEqual(["td4-plain"]);
        await tx`RELEASE SAVEPOINT s1`;
        expect(seen).toEqual([`${SEARCH_TIMEOUT_MS / 1000}s`]);
        expect((await tx`SELECT current_setting('statement_timeout') AS t`)[0].t).toBe("7s");
        // A timed-out search is a 400 and the savepoint's rollback (as a Code Mode call's) restores the setting.
        cancel = true;
        await tx`SAVEPOINT s2`;
        const failed = await searchTickets(spy, { query: "needle" }, true, false).then(() => null, error => error);
        expect(failed).toBeInstanceOf(RequestError);
        expect((failed as RequestError).status).toBe(400);
        await tx`ROLLBACK TO SAVEPOINT s2`;
        expect((await tx`SELECT current_setting('statement_timeout') AS t`)[0].t).toBe("7s");
      });
      // On the pool the search runs in a short transaction of its own: the session setting is untouched.
      const [{ t: before }] = await sql`SELECT current_setting('statement_timeout') AS t`;
      expect((await searchTickets(sql, { query: "needle" }, true, true)).tickets).toHaveLength(1);
      expect((await sql`SELECT current_setting('statement_timeout') AS t`)[0].t).toBe(before);
    } finally { await sql.close(); }
  });
});
