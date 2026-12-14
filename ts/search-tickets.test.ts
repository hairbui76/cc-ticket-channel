// token-diet td-4: search_tickets against a real broker: role exposure (/mcp tools/list for the coordinator and a
// worker), LIKE escaping (% and _ are literal), the limit bound, the snippet length, and that a worker reads every
// ticket's snippet but cannot write through Code Mode.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "./db";
import { pinAccessMcp, pinAccessV1, searchSnippet } from "./core";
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
      ('td4-ab', 'C', 'snake axb case', 'queued', null, null)`;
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

  test("a worker searches every ticket (snippets only) but cannot write through it or Code Mode", async () => {
    expect((await search("B", { query: "needle" })).map(t => t.id)).toEqual(["td4-plain"]);
    expect((await tool("B", "get_task", { id: "td4-plain" })).status).toBe(404);
    const run = async (code: string) => { const r = await tool("B", "execute", { code }); return [r.status, await r.json()]; };
    const [ok, batch] = await run(`ticket.call("search_tickets", {query: "td4-under"})`);
    expect([ok, batch.results[0].result.tickets.map((t: any) => t.id)]).toEqual([200, ["td4-under"]]);
    const [status, refused] = await run(`ticket.call("search_tickets", {query: "td4-under"}); ticket.call("cancel_task", {id: "td4-under", reason: "x"})`);
    expect([status, refused]).toEqual([400, { error: "Unknown ticket operation" }]);
    const sql = connect(dbUrl, 1);
    try { expect((await sql`SELECT status FROM tickets WHERE id='td4-under'`)[0].status).toBe("queued"); }
    finally { await sql.close(); }
  });
});
