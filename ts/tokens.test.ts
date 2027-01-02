// Token usage (ts/tokens.ts): validation (pure), and attribution, idempotency, prices, cost and
// every statistics group against a throwaway PostgreSQL database (TEST_DATABASE_URL). The HTTP
// side (/v1/tokens, /api/tokens, /api/token-prices, the SSE event) is in broker.test.ts.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { RequestError } from "./auth";
import { connect, migrate, migrations, type Sql } from "./db";
import { createTestDatabase, dropTestDatabase } from "./testing";
import { CallTokens, type Totals, addTotals, remainderEvents } from "./claude-headless";
import type { TokenEvent } from "./token-queue";
import {
  type PriceRow, COUNT_MAX, MODEL_ALIASES, insertTokens, matchPrice, parsePrices, parseStatsQuery, parseTokens, readPrices,
  ticketTokens, tokenStats, totalOf, writePrices,
} from "./tokens";

const now = Date.parse("2026-12-04T12:00:00Z");
const event = (extra: Record<string, unknown> = {}) => ({ key: "thread-1:turn-1", at: "2026-12-04T11:59:00Z", model: "gpt-5.5",
  input: 100, cached_input: 900, cache_creation: 0, output: 50, reasoning: 20, ...extra });

/** A price row with every optional rate empty. */
const full = (model: string, extra: Partial<PriceRow> = {}): PriceRow => ({ model, input: 1, output: 2, cache_read: null,
  cache_write: null, cache_write_1h: null, long_context: null, ...extra });

function status(fn: () => unknown): number | string {
  try { fn(); return "ok"; } catch (error) { return error instanceof RequestError ? error.status : String(error); }
}
function message(fn: () => unknown): string {
  try { fn(); return ""; } catch (error) { return (error as Error).message; }
}

describe("parseTokens", () => {
  test("a valid batch, normalized; absent nullable fields are null; unknown fields dropped; the limits accepted", () => {
    const batch = parseTokens({ billing: "api_key", extra: 1, events: [event({ source_total: 1050, ticket_id: "t-1", note: "x",
      cache_creation: 30, cache_creation_1h: 30 }), { key: "k", at: "2026-12-04T19:00:00+07:00" }] }, now);
    expect(batch).toEqual({ billing: "api_key", cost_source: null, events: [
      { key: "thread-1:turn-1", at: "2026-12-04T11:59:00.000Z", model: "gpt-5.5", input: 100, cached_input: 900, cache_creation: 30,
        cache_creation_1h: 30, output: 50, reasoning: 20, source_total: 1050, cost_usd: null, ticket_id: "t-1" },
      { key: "k", at: "2026-12-04T12:00:00.000Z", model: null, input: null, cached_input: null, cache_creation: null, cache_creation_1h: null,
        output: null, reasoning: null, source_total: null, cost_usd: null }] });
    expect(parseTokens({ events: [event()] }, now)).toMatchObject({ billing: null, cost_source: null });
    // A client that reports cost: cost-only events (no counts) carry the spend delta.
    const cost = parseTokens({ billing: "api_key", cost_source: "client", events: [event({ cost_usd: 0.25 }),
      { key: "session-1:cost:1250000", at: "2026-12-04T11:59:00Z", cost_usd: 1.25 }, event({ key: "free", cost_usd: 0 })] }, now);
    expect(cost.cost_source).toBe("client");
    expect(cost.events.map(e => [e.cost_usd, totalOf(e)])).toEqual([[0.25, 1050], [1.25, 0], [0, 1050]]);
    expect(parseTokens({ billing: null, events: [event({ model: null, ticket_id: null })] }, now).events[0]).toMatchObject({ model: null, ticket_id: null });
    expect(parseTokens({ billing: "subscription", events: [event()] }, now).billing).toBe("subscription");
    const limits = parseTokens({ events: Array.from({ length: 500 }, (_, i) => event({ key: String(i).padStart(200, "~"),
      model: "m".repeat(100), input: COUNT_MAX, at: "2026-12-04T12:10:00Z", ticket_id: "t".repeat(80) })) }, now);
    expect(limits.events).toHaveLength(500);
    expect(parseTokens({ events: [event({ key: " !~" })] }, now).events[0].key).toBe(" !~");
  });

  test("every invalid field is a 400 that names it", () => {
    const cases: [unknown, string][] = [
      ["events", "Expected a JSON object"],
      [[event()], "Expected a JSON object"],
      [{ billing: "free", events: [event()] }, "billing"],
      [{ billing: 1, events: [event()] }, "billing"],
      [{ billing: "api_key" }, "events"],
      [{ events: [] }, "events"],
      [{ events: {} }, "events"],
      [{ events: Array.from({ length: 501 }, (_, i) => event({ key: `k${i}` })) }, "events"],
      [{ events: [event(), "x"] }, "events[1]"],
      [{ events: [event({ key: undefined })] }, "events[0].key"],
      [{ events: [event({ key: "" })] }, "events[0].key"],
      [{ events: [event({ key: "k".repeat(201) })] }, "events[0].key"],
      [{ events: [event({ key: "naïve" })] }, "events[0].key"],
      [{ events: [event({ key: "a\tb" })] }, "events[0].key"],
      [{ events: [event({ key: 7 })] }, "events[0].key"],
      [{ events: [event({ at: undefined })] }, "events[0].at"],
      [{ events: [event({ at: "yesterday" })] }, "events[0].at"],
      [{ events: [event({ at: "2026-12-04" })] }, "events[0].at"],
      [{ events: [event({ at: "2026-12-04T12:00:00" })] }, "events[0].at"],
      [{ events: [event({ at: "2026-12-04T12:10:01Z" })] }, "events[0].at"],
      [{ events: [event({ model: "" })] }, "events[0].model"],
      [{ events: [event({ model: "m".repeat(101) })] }, "events[0].model"],
      [{ events: [event({ model: "a\nb" })] }, "events[0].model"],
      [{ events: [event({ model: 5 })] }, "events[0].model"],
      [{ events: [event({ input: -1 })] }, "events[0].input"],
      [{ events: [event({ cached_input: 1.5 })] }, "events[0].cached_input"],
      [{ events: [event({ cache_creation: "5" })] }, "events[0].cache_creation"],
      [{ events: [event({ output: COUNT_MAX + 1 })] }, "events[0].output"],
      [{ events: [event({ reasoning: true })] }, "events[0].reasoning"],
      [{ events: [event({ source_total: -3 })] }, "events[0].source_total"],
      [{ events: [event(), event({ ticket_id: "bad id" })] }, "events[1].ticket_id"],
      [{ events: [event({ ticket_id: 5 })] }, "events[0].ticket_id"],
      [{ events: [event({ ticket_id: "-lead" })] }, "events[0].ticket_id"],
      [{ cost_source: "server", events: [event()] }, "cost_source"],
      [{ cost_source: 1, events: [event()] }, "cost_source"],
      [{ events: [event({ cost_usd: 0.5 })] }, "events[0].cost_usd"],
      [{ cost_source: "client", events: [event({ cost_usd: -0.01 })] }, "events[0].cost_usd"],
      [{ cost_source: "client", events: [event({ cost_usd: "0.5" })] }, "events[0].cost_usd"],
      [{ cost_source: "client", events: [event({ cost_usd: 1e6 + 1 })] }, "events[0].cost_usd"],
      [{ events: [event({ cache_creation: 10, cache_creation_1h: 11 })] }, "events[0].cache_creation_1h"],
      [{ events: [event({ cache_creation: null, cache_creation_1h: 1 })] }, "events[0].cache_creation_1h"],
      [{ events: [event({ cache_creation: 10, cache_creation_1h: -1 })] }, "events[0].cache_creation_1h"],
    ];
    for (const [body, field] of cases) {
      expect({ body, status: status(() => parseTokens(body, now)) }).toEqual({ body, status: 400 });
      expect(message(() => parseTokens(body, now))).toEndWith(field);
    }
  });

  test("the broker's total adds the four disjoint counts, nulls as 0; reasoning is never added", () => {
    expect(totalOf({ input: 100, cached_input: 900, cache_creation: 10, output: 50, reasoning: 20 })).toBe(1060);
    expect(totalOf({ input: null, cached_input: null, cache_creation: null, output: 7, reasoning: 7 })).toBe(7);
  });
});

describe("parsePrices and parseStatsQuery", () => {
  const row = (extra: Record<string, unknown> = {}) => ({ model: "gpt-6.1-sol", input: 2, output: 10, cache_read: 0.1, ...extra });

  test("prices: the row shape, optional rates null when absent, models exact or prefix*, at most 200 unique rows; sorted", () => {
    const long = { threshold_tokens: 272000, input: 4, output: 15 };
    expect(parsePrices({ prices: [row({ model: "gpt-*", long_context: long }), row({ cache_write: 2.5, cache_write_1h: 4 }),
      { model: "*", input: 0, output: 10000 }] })).toEqual([
      { model: "*", input: 0, output: 10000, cache_read: null, cache_write: null, cache_write_1h: null, long_context: null },
      { model: "gpt-*", input: 2, output: 10, cache_read: 0.1, cache_write: null, cache_write_1h: null, long_context: long },
      { model: "gpt-6.1-sol", input: 2, output: 10, cache_read: 0.1, cache_write: 2.5, cache_write_1h: 4, long_context: null }]);
    expect(parsePrices({ prices: [row({ cache_read: null, long_context: null })] })[0]).toMatchObject({ cache_read: null, long_context: null });
    // The tier's cache_read is optional: kept when set, left out when absent or null.
    expect(parsePrices({ prices: [row({ long_context: { ...long, cache_read: 0.05 } })] })[0].long_context)
      .toEqual({ ...long, cache_read: 0.05 });
    expect(parsePrices({ prices: [row({ long_context: { ...long, cache_read: null } })] })[0].long_context).toEqual(long);
    expect(parsePrices({ prices: [] })).toEqual([]);
    expect(parsePrices({ prices: Array.from({ length: 200 }, (_, i) => row({ model: `m${i}` })) })).toHaveLength(200);
    const invalid: unknown[] = [
      null, [], {}, { prices: {} }, { prices: [row()], extra: 1 }, { prices: Array.from({ length: 201 }, (_, i) => row({ model: `m${i}` })) },
      { prices: ["gpt"] }, { prices: [row({ model: "" })] }, { prices: [row({ model: "m".repeat(101) })] }, { prices: [row({ model: "gpt*5" })] },
      { prices: [row({ model: "**" })] }, { prices: [row({ model: " gpt" })] }, { prices: [row({ model: "a\nb" })] }, { prices: [row({ model: 4 })] },
      { prices: [row({ input: -0.01 })] }, { prices: [row({ output: 10000.01 })] }, { prices: [row({ input: undefined })] },
      { prices: [row({ output: null })] }, { prices: [row({ cache_read: "1" })] }, { prices: [row({ cache_write: -1 })] },
      { prices: [row({ cache_write_1h: Infinity })] }, { prices: [row({ currency: "USD" })] }, { prices: [row({ cached_input: 1 })] },
      { prices: [row({ long_context: 5 })] }, { prices: [row({ long_context: { ...long, threshold_tokens: 0 } })] },
      { prices: [row({ long_context: { ...long, threshold_tokens: 1.5 } })] }, { prices: [row({ long_context: { ...long, input: null } })] },
      { prices: [row({ long_context: { ...long, extra: 1 } })] }, { prices: [row({ long_context: { threshold_tokens: 10 } })] },
      { prices: [row({ long_context: { ...long, cache_read: "0.05" } })] }, { prices: [row({ long_context: { ...long, cache_read: -1 } })] },
      { prices: [row({ long_context: { ...long, cache_read: 10000.01 } })] },
      { prices: [row(), row({ input: 2 })] },
    ];
    for (const body of invalid) expect({ body, status: status(() => parsePrices(body)) }).toEqual({ body, status: 400 });
    expect(message(() => parsePrices({ prices: [row(), row()] }))).toBe("Duplicate model: gpt-6.1-sol");
  });

  test("matchPrice: aliases, [1m] and effort suffixes, exact before the longest prefix", () => {
    const rows = [full("claude-opus-5-6"), full("claude-sonnet-5-6"), full("claude-opus-5-5"), full("claude-sonnet-5-5"), full("claude-haiku-5-5"), full("claude-fable-5-2"),
      full("gemini-4-neon"), full("gemini-*"), full("gemini-4-*"), full("gpt-6.1-sol"), full("gpt-6.1-sol-high")];
    const id = (model: string | null) => matchPrice(model, rows)?.model ?? null;
    for (const [alias, target] of Object.entries(MODEL_ALIASES)) expect({ alias, id: id(alias) }).toEqual({ alias, id: target });
    expect(Object.keys(MODEL_ALIASES).sort()).toEqual(["fable", "fable[1m]", "haiku", "opus", "opus[1m]", "sonnet", "sonnet[1m]"]);
    expect(id("claude-opus-5-5")).toBe("claude-opus-5-5");
    expect(id("claude-opus-5-5[1m]")).toBe("claude-opus-5-5");
    expect(id("gemini-4-neon-xhigh")).toBe("gemini-4-neon");
    expect(id("gemini-4-neon-low")).toBe("gemini-4-neon");
    // An exact row for the suffixed id wins over its base.
    expect(id("gpt-6.1-sol-high")).toBe("gpt-6.1-sol-high");
    expect(id("gpt-6.1-sol-medium")).toBe("gpt-6.1-sol");
    // Prefixes: the longest one that matches.
    expect(id("gemini-4-carbon-high")).toBe("gemini-4-*");
    expect(id("gemini-3.1-pro-preview")).toBe("gemini-*");
    expect(id("claude-opus-4-1")).toBeNull();
    expect(id("Opus")).toBeNull();
    expect(id(null)).toBeNull();
    expect(matchPrice("anything", [full("*")])?.model).toBe("*");
    // A row named like the alias itself is taken first; an alias's id also meets prefix rows.
    expect(matchPrice("opus", [full("claude-opus-5-5"), full("opus")])?.model).toBe("opus");
    expect(matchPrice("sonnet", [full("claude-sonnet-*")])?.model).toBe("claude-sonnet-*");
  });

  test("stats query: defaults, by only for group=day, and invalid values", () => {
    const q = (text: string) => parseStatsQuery(new URLSearchParams(text));
    expect(q("")).toEqual({ range: "7d", group: "actor", by: null, tz: "UTC" });
    expect(q("range=all&group=day&tz=Asia/Ho_Chi_Minh")).toEqual({ range: "all", group: "day", by: "actor", tz: "Asia/Ho_Chi_Minh" });
    expect(q("range=24h&group=day&by=model")).toMatchObject({ group: "day", by: "model" });
    expect(q("group=model&by=model")).toMatchObject({ group: "model", by: null });
    expect(q("tz=Etc/GMT-14")).toMatchObject({ tz: "Etc/GMT-14" });
    for (const text of ["range=1y", "group=week", "by=ticket", "tz=../etc", "tz=" + "A".repeat(65), "tz=UTC%20", "tz=%2FUTC"]) {
      expect({ text, status: status(() => q(text)) }).toEqual({ text, status: 400 });
    }
  });
});

describe("storage and statistics", () => {
  let url = "";
  let sql: Sql;
  beforeAll(async () => {
    url = await createTestDatabase("tokens");
    sql = connect(url, 4);
    await migrate(sql);
    seeded = await readPrices(sql);
  });
  let seeded: Awaited<ReturnType<typeof readPrices>>;
  afterAll(async () => {
    await sql?.close();
    if (url) await dropTestDatabase(url);
  });
  beforeEach(async () => {
    await sql`DELETE FROM token_events`;
    await sql`DELETE FROM token_prices`;
    await sql`DELETE FROM tickets`;
    await sql`DELETE FROM actor_sessions`;
    await sql`DELETE FROM actor_usage`;
  });

  // Parsed with a clock far ahead, so fixed event times never count as "in the future".
  const insert = (actor: string, batch: unknown, account: string | null = null) =>
    sql.begin(tx => insertTokens(tx, actor, account, parseTokens(batch, Date.parse("2100-01-01T00:00:00Z"))));
  const prices = (rows: PriceRow[]) => sql.begin(tx => writePrices(tx, rows));

  test("migration 8 seeds Haiku's cache reads only while cache_read is empty; an operator's edit stays; a rerun is a no-op", async () => {
    const at7 = async (name: string, edit: (db: Sql) => Promise<unknown>) => {
      const url = await createTestDatabase(name);
      const db = connect(url, 2);
      await db.begin(async tx => {
        await tx`CREATE TABLE schema_migrations (version int PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;
        for (const m of migrations.filter(m => m.version <= 7)) {
          await tx.unsafe(m.sql);
          await tx`INSERT INTO schema_migrations(version) VALUES (${m.version})`;
        }
      });
      await edit(db);
      await migrate(db);
      const before = (await readPrices(db)).prices;
      await migrate(db);
      expect((await readPrices(db)).prices).toEqual(before);
      return { db, url, haiku: before.find(p => p.model === "claude-haiku-5-5"), before };
    };
    const runs = [
      // Untouched: both rates seeded.
      await at7("m8_seed", async () => {}),
      // The operator set a cache read: nothing changes, and no tier rate is added.
      await at7("m8_edit", db => db`UPDATE token_prices SET cache_read = 0.02 WHERE model = 'claude-haiku-5-5'`),
      // The operator removed the tier: the row's cache read only.
      await at7("m8_notier", db => db`UPDATE token_prices SET lc_threshold = NULL, lc_input = NULL, lc_output = NULL WHERE model = 'claude-haiku-5-5'`),
      // The operator deleted the row: it stays deleted.
      await at7("m8_gone", db => db`DELETE FROM token_prices WHERE model = 'claude-haiku-5-5'`),
    ];
    try {
      expect(runs.map(r => r.haiku)).toEqual([
        full("claude-haiku-5-5", { input: 0.1, output: 0.5, cache_read: 0.01, long_context: { threshold_tokens: 100000, input: 0.5, output: 2.5, cache_read: 0.05 } }),
        full("claude-haiku-5-5", { input: 0.1, output: 0.5, cache_read: 0.02, long_context: { threshold_tokens: 100000, input: 0.5, output: 2.5 } }),
        full("claude-haiku-5-5", { input: 0.1, output: 0.5, cache_read: 0.01 }),
        undefined,
      ]);
      // No other row changed.
      for (const r of runs) expect(r.before.filter(p => p.model !== "claude-haiku-5-5")).toEqual(seeded.prices.filter(p => p.model !== "claude-haiku-5-5"));
      // A tier cache read needs a tier.
      await expect(runs[0].db`INSERT INTO token_prices(model,input,output,lc_cache_read) VALUES ('x',1,1,0.1)`).rejects.toThrow();
    } finally {
      for (const r of runs) { await r.db.close(); await dropTestDatabase(r.url); }
    }
  }, 60000);

  test("migration 6: the table, its unique key and indexes", async () => {
    const indexes = (await sql`SELECT indexname FROM pg_indexes WHERE tablename IN ('token_events','tickets','token_prices')`)
      .map((r: any) => r.indexname).sort();
    expect(indexes).toEqual(expect.arrayContaining(["token_events_actor_at", "token_events_actor_key_key", "token_events_at",
      "token_events_ticket", "tickets_worker_claimed", "token_prices_pkey"]));
    expect((await sql`SELECT max(version)::int AS v FROM schema_migrations`)[0].v).toBe(Math.max(...migrations.map(m => m.version)));
    await expect(sql`INSERT INTO token_events(actor,key,at,total,billing) VALUES ('B','k',now(),0,'free')`).rejects.toThrow();
    await expect(sql`INSERT INTO token_events(actor,key,at,total,cost_source) VALUES ('B','k',now(),0,'server')`).rejects.toThrow();
    await expect(sql`INSERT INTO token_prices(model,input,output,lc_threshold) VALUES ('x',1,1,10)`).rejects.toThrow();
  });

  test("migrations 6 and 8 seed the owner's Claude prices and the official OpenAI and Gemini ones; nothing else", async () => {
    const byModel = Object.fromEntries(seeded.prices.map(p => [p.model, p]));
    expect(byModel["claude-opus-5-5"]).toEqual(full("claude-opus-5-5", { input: 4, output: 20, cache_read: 0.2 }));
    expect(byModel["claude-sonnet-5-5"]).toEqual(full("claude-sonnet-5-5", { input: 2, output: 10, cache_read: 0.1 }));
    expect(byModel["claude-haiku-5-5"]).toEqual(full("claude-haiku-5-5", { input: 0.1, output: 0.5, cache_read: 0.01,
      long_context: { threshold_tokens: 100000, input: 0.5, output: 2.5, cache_read: 0.05 } }));
    // Only Haiku has a long-context cache read.
    expect(seeded.prices.filter(p => p.long_context?.cache_read !== undefined).map(p => p.model)).toEqual(["claude-haiku-5-5"]);
    expect(byModel["claude-fable-5-2"]).toEqual(full("claude-fable-5-2", { input: 8, output: 40, cache_read: 0.2 }));
    expect(byModel["gpt-6.1-sol"]).toEqual(full("gpt-6.1-sol", { input: 2, output: 10, cache_read: 0.1,
      long_context: { threshold_tokens: 272000, input: 4, output: 15 } }));
    expect(byModel["gemini-4-neon"]).toEqual(full("gemini-4-neon", { input: 3, output: 15, cache_read: 0.15 }));
    expect(seeded.prices.map(p => p.model)).toEqual(["claude-fable-5-2", "claude-haiku-5-5", "claude-opus-5-5", "claude-opus-5-6", "claude-sonnet-5-5", "claude-sonnet-5-6",
      "gemini-3.1-pro-preview", "gemini-4-argon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-neon",
      "gpt-6-astra", "gpt-6-luna", "gpt-6-sol", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6.2-astra", "gpt-6.2-sol"]);
    // No cache write price is seeded: the 1.25x and 2x defaults apply.
    expect(seeded.prices.every(p => p.cache_write === null && p.cache_write_1h === null)).toBe(true);
    expect(seeded.updated_at).toEqual(expect.any(String));
  });

  test("stored with the broker's total, the source total, the account and the billing", async () => {
    expect(await insert("B", { billing: "api_key", cost_source: "client", events: [event({ source_total: 1050, cost_usd: 0.5,
      cache_creation: 10, cache_creation_1h: 4 })] }, "b@example.com"))
      .toEqual({ accepted: 1, duplicates: 0, unattributed: 0, tickets: [] });
    const [row] = await sql`SELECT * FROM token_events`;
    expect({ ...row, id: 0, received_at: 0, at: (row.at as Date).toISOString() }).toEqual({ id: 0, actor: "B", key: "thread-1:turn-1",
      at: "2026-12-04T11:59:00.000Z", model: "gpt-5.5", input: "100", cached_input: "900", cache_creation: "10", cache_creation_1h: "4",
      output: "50", reasoning: "20", total: "1060", source_total: "1050", cost_usd: 0.5, ticket_id: null, chat_id: null, account: "b@example.com",
      billing: "api_key", cost_source: "client", received_at: 0 });
  });

  test("idempotent: the same batch again is all duplicates; a key repeated in one batch counts once; actors are separate", async () => {
    const batch = { billing: "api_key", events: [event({ key: "a" }), event({ key: "b" }), event({ key: "a", input: 999 })] };
    expect(await insert("B", batch)).toMatchObject({ accepted: 2, duplicates: 1 });
    expect(await insert("B", batch)).toMatchObject({ accepted: 0, duplicates: 3 });
    expect((await sql`SELECT input FROM token_events WHERE key='a'`)[0].input).toBe("100");
    // Concurrent retries of one batch still store each event once.
    const again = { events: Array.from({ length: 50 }, (_, i) => event({ key: `c${i}` })) };
    const results = await Promise.all([insert("B", again), insert("B", again), insert("B", again)]);
    expect(results.reduce((n, r) => n + r.accepted, 0)).toBe(50);
    expect(results.reduce((n, r) => n + r.duplicates, 0)).toBe(100);
    // The same key from another actor is its own event.
    expect(await insert("C", batch)).toMatchObject({ accepted: 2, duplicates: 1 });
    expect((await sql`SELECT count(*)::int AS n FROM token_events`)[0].n).toBe(54);
  });

  test("attribution: own ticket kept, foreign or unknown ticket null (unattributed), else the ticket running at `at`", async () => {
    const base = Date.now();
    const t = (minutes: number) => new Date(base - minutes * 60_000);
    await sql`INSERT INTO tickets(id,worker,body,status,claimed_at,finished_at) VALUES
      ('own-done','B','x','done',${t(120)},${t(90)}),
      ('own-run','B','x','running',${t(60)},null),
      ('own-queued','B','x','queued',null,null),
      ('other','C','x','running',${t(60)},null)`;
    const at = (minutes: number) => t(minutes).toISOString();
    const result = await insert("B", { events: [
      event({ key: "1", ticket_id: "own-done", at: at(5) }),  // sent and assigned to B: kept, whatever the time
      event({ key: "2", ticket_id: "other", at: at(5) }),     // C's ticket: dropped
      event({ key: "3", ticket_id: "missing", at: at(5) }),   // no such ticket: dropped
      event({ key: "4", at: at(100) }),                       // within own-done's run
      event({ key: "5", at: at(90) }),                        // at its finish: still own-done
      event({ key: "6", at: at(80) }),                        // between runs: chat/idle
      event({ key: "7", at: at(30) }),                        // own-run is running
      event({ key: "8", at: at(200) }),                       // before any claim
      event({ key: "9", ticket_id: "own-queued", at: at(1) }), // assigned, not yet claimed: kept
      event({ key: "chat", ticket_id: null, at: at(5) }),    // explicit chat/idle while own-run is active
    ] });
    expect(result).toEqual({ accepted: 10, duplicates: 0, unattributed: 2, tickets: ["own-done", "own-queued", "own-run"] });
    const rows = Object.fromEntries((await sql`SELECT key, ticket_id FROM token_events`).map((r: any) => [r.key, r.ticket_id]));
    expect(rows).toEqual({ 1: "own-done", 2: null, 3: null, 4: "own-done", 5: "own-done", 6: null, 7: "own-run", 8: null, 9: "own-queued",
      chat: null });
    // Overlapping runs (a reset and a new claim): the latest claim wins. Only the actor's own tickets count.
    await sql`INSERT INTO tickets(id,worker,body,status,claimed_at) VALUES ('own-later','B','x','running',${t(10)})`;
    await insert("B", { events: [event({ key: "10", at: at(5) })] });
    await insert("C", { events: [event({ key: "10", at: at(5) })] });
    expect((await sql`SELECT actor, ticket_id FROM token_events WHERE key='10' ORDER BY actor`).map((r: any) => [r.actor, r.ticket_id]))
      .toEqual([["B", "own-later"], ["C", "other"]]);
    // Duplicates are not counted as unattributed.
    expect(await insert("B", { events: [event({ key: "2", ticket_id: "other" })] })).toMatchObject({ accepted: 0, unattributed: 0 });
  });

  test("money: spent for API-key events (client cost first), API-equivalent for the rest, never added; null without a price", async () => {
    await sql`INSERT INTO tickets(id,worker,body,status) VALUES ('t-api','B','x','queued'), ('t-sub','B','x','queued'),
      ('t-none','B','x','queued'), ('t-client','B','x','queued'), ('t-mixed','B','x','queued')`;
    // 1 M fresh input, 2 M cache reads, 0.1 M cache writes, 0.5 M output.
    const counts = { input: 1_000_000, cached_input: 2_000_000, cache_creation: 100_000, output: 500_000, reasoning: 1 };
    await insert("B", { billing: "api_key", events: [
      event({ key: "e1", model: "claude-opus-5-5", ticket_id: "t-api", ...counts }),
      event({ key: "e2", model: "opus", ticket_id: "t-api", ...counts }),               // alias of the same row
      event({ key: "e3", model: "gpt-unknown", ticket_id: "t-none", ...counts }),       // no price row
      event({ key: "e4", model: null, ticket_id: "t-none", ...counts }),                // no model
      event({ key: "e5", model: "claude-opus-5-5", ticket_id: "t-mixed", ...counts }),
    ] });
    await insert("B", { billing: "subscription", events: [event({ key: "s1", model: "sonnet", ticket_id: "t-sub", ...counts }),
      event({ key: "s2", model: "claude-opus-5-5", ticket_id: "t-mixed", ...counts })] });
    await insert("B", { billing: null, events: [event({ key: "n1", model: "claude-sonnet-5-5", ticket_id: "t-sub", ...counts })] });
    // A client on an API key that reports its cost: those events are never priced, cost-only ones included.
    await insert("B", { billing: "api_key", cost_source: "client", events: [
      event({ key: "c1", model: "claude-opus-5-5", ticket_id: "t-client", ...counts }),
      { key: "sess:cost:250000", at: "2026-12-04T11:59:00Z", ticket_id: "t-client", cost_usd: 0.25 },
      { key: "sess:cost:1000000", at: "2026-12-04T11:59:30Z", ticket_id: "t-client", cost_usd: 0.75 }] });
    // Opus: 4 in, 20 out, 0.20 cache read, writes 1.25 x 4 = 5. Sonnet: 2, 10, 0.10, writes 2.5.
    const opus = 4 + 2 * 0.2 + 0.1 * 5 + 0.5 * 20, sonnet = 2 + 2 * 0.1 + 0.1 * 2.5 + 0.5 * 10;
    expect((await readPrices(sql)).prices).toEqual([]);
    expect((await ticketTokens(sql, ["t-api"])).get("t-api")).toMatchObject({ spent_usd: null, api_equivalent_usd: null });
    await sql.begin(tx => writePrices(tx, seeded.prices));
    const tokens = await ticketTokens(sql, ["t-api", "t-sub", "t-none", "t-client", "t-mixed", "t-nothing"]);
    expect(tokens.get("t-api")).toEqual({ input: 2_000_000, cached_input: 4_000_000, cache_creation: 200_000, output: 1_000_000,
      reasoning: 2, total: 7_200_000, spent_usd: expect.closeTo(2 * opus, 9), api_equivalent_usd: null });
    expect(tokens.get("t-sub")).toMatchObject({ spent_usd: null, api_equivalent_usd: expect.closeTo(2 * sonnet, 9) });
    expect(tokens.get("t-none")).toMatchObject({ spent_usd: null, api_equivalent_usd: null, total: 7_200_000 });
    expect(tokens.get("t-client")).toMatchObject({ spent_usd: expect.closeTo(1, 9), api_equivalent_usd: null, total: 3_600_000 });
    // Both kinds side by side, never added together.
    expect(tokens.get("t-mixed")).toMatchObject({ spent_usd: expect.closeTo(opus, 9), api_equivalent_usd: expect.closeTo(opus, 9) });
    expect(tokens.has("t-nothing")).toBe(false);
  });

  test("pricing details: 1-hour cache writes, explicit write prices, long-context tiers, a missing cache read", async () => {
    const priced = async (row: PriceRow, events: Record<string, unknown>[]) => {
      await sql`DELETE FROM token_events`;
      await sql.begin(tx => writePrices(tx, [row]));
      await sql`INSERT INTO tickets(id,worker,body,status) VALUES ('t-p','B','x','queued') ON CONFLICT DO NOTHING`;
      await insert("B", { billing: "subscription", events: events.map((e, i) => event({ key: `p${i}`, model: row.model, ticket_id: "t-p",
        input: 0, cached_input: 0, cache_creation: 0, output: 0, reasoning: 0, ...e })) });
      return (await ticketTokens(sql, ["t-p"])).get("t-p")!.api_equivalent_usd;
    };
    const base = full("m", { input: 4, output: 20, cache_read: 0.2 });
    // 1 M cache writes, 0.25 M of them for 1 hour: 0.75 x 1.25 x 4 + 0.25 x 2 x 4.
    expect(await priced(base, [{ cache_creation: 1_000_000, cache_creation_1h: 250_000 }])).toBeCloseTo(0.75 * 5 + 0.25 * 8, 9);
    expect(await priced({ ...base, cache_write: 6, cache_write_1h: 9 }, [{ cache_creation: 1_000_000, cache_creation_1h: 250_000 }]))
      .toBeCloseTo(0.75 * 6 + 0.25 * 9, 9);
    // Long context: the tier applies per event, when input + cache reads + cache writes is over the threshold.
    const tiered = full("m", { input: 0.1, output: 0.5, long_context: { threshold_tokens: 100_000, input: 0.5, output: 2.5 } });
    expect(await priced(tiered, [{ input: 100_000, output: 1_000_000 }])).toBeCloseTo(0.01 + 0.5, 9);
    expect(await priced(tiered, [{ input: 50_000, cache_creation: 50_001, output: 1_000_000 }]))
      .toBeCloseTo(0.05 * 0.5 + 0.050001 * 0.5 * 1.25 + 2.5, 9);
    expect(await priced(tiered, [{ input: 100_000, output: 1_000_000 }, { input: 100_001, output: 1_000_000 }]))
      .toBeCloseTo(0.01 + 0.5 + 0.100001 * 0.5 + 2.5, 9);
    // The tier's own cache_read prices the cache reads of a long event; a short event keeps the row's.
    const haiku = full("m", { input: 0.1, output: 0.5, cache_read: 0.01,
      long_context: { threshold_tokens: 100_000, input: 0.5, output: 2.5, cache_read: 0.05 } });
    expect(await priced(haiku, [{ input: 10_000, cached_input: 1_000_000 }])).toBeCloseTo(0.005 + 0.05, 9);
    expect(await priced(haiku, [{ input: 1000, cached_input: 50_000 }])).toBeCloseTo(0.0001 + 0.0005, 9);
    // A tier without its own cache_read uses the row's for long events too.
    expect(await priced({ ...haiku, long_context: { threshold_tokens: 100_000, input: 0.5, output: 2.5 } },
      [{ input: 10_000, cached_input: 1_000_000 }])).toBeCloseTo(0.005 + 0.01, 9);
    // A cache read with no cache_read price: that event has no price (never invented); without reads it does.
    expect(await priced(tiered, [{ input: 1000, cached_input: 1000 }])).toBeNull();
    expect(await priced(tiered, [{ input: 90_000 }, { input: 1000, cached_input: 1000 }])).toBeCloseTo(0.009, 9);
    // Exact before the longest prefix; a catch-all "*" prices what nothing else does.
    await sql.begin(tx => writePrices(tx, [full("claude-*", { input: 3, output: 15 }), full("claude-opus-*", { input: 5, output: 25 }),
      full("*", { input: 1, output: 1 })]));
    await sql`DELETE FROM token_events`;
    await insert("B", { billing: "subscription", events: [event({ key: "x1", model: "claude-opus-4-1", ticket_id: "t-p", input: 1_000_000,
      cached_input: 0, cache_creation: 0, output: 0 }), event({ key: "x2", model: "claude-sonnet-4", ticket_id: "t-p", input: 1_000_000,
      cached_input: 0, cache_creation: 0, output: 0 }), event({ key: "x3", model: "gpt-9", ticket_id: "t-p", input: 1_000_000,
      cached_input: 0, cache_creation: 0, output: 0 })] });
    expect((await ticketTokens(sql, ["t-p"])).get("t-p")!.api_equivalent_usd).toBeCloseTo(5 + 3 + 1, 9);
  });

  test("groups and ranges; share; labels; ticket rows limited to the top 50", async () => {
    const fixed = Date.parse("2026-12-04T12:00:00Z");
    const at = (hours: number) => new Date(fixed - hours * 3600e3).toISOString();
    await sql`INSERT INTO tickets(id,worker,body,status) VALUES ('t-1','B','x','queued'), ('t-2','C','x','queued')`;
    // Directly stored (parseTokens would refuse times relative to the real clock only when ahead).
    const rows = [
      ["B", "b1", at(1), "opus", 100, "t-1", "b@x"], ["B", "b2", at(30), "opus", 200, null, "b@x"],
      ["C", "c1", at(2), "gpt", 300, "t-2", "c@x"], ["C", "c2", at(24 * 10), "gpt", 400, null, null],
      ["A", "a1", at(24 * 40), null, 1000, null, "b@x"],
    ] as const;
    for (const [actor, key, when, model, input, ticket, account] of rows) {
      await sql`INSERT INTO token_events(actor,key,at,model,input,output,total,ticket_id,account)
        VALUES (${actor},${key},${when},${model},${input},${1},${input + 1},${ticket},${account})`;
    }
    const stats = (text: string) => tokenStats(sql, parseStatsQuery(new URLSearchParams(text)),
      { actor: id => id === "A" ? "master" : id }, fixed);
    const totals = async (range: string) => (await stats(`range=${range}`)).totals.total;
    expect([await totals("24h"), await totals("7d"), await totals("30d"), await totals("all")]).toEqual([402, 603, 1004, 2005]);
    const byActor = await stats("range=all&group=actor");
    expect(byActor).toMatchObject({ range: "all", group: "actor", by: null, tz: "UTC", from: null, to: "2026-12-04T12:00:00.000Z" });
    expect(byActor.totals).toEqual({ input: 2000, cached_input: 0, cache_creation: 0, output: 5, reasoning: 0, total: 2005, events: 5,
      spent_usd: null, api_equivalent_usd: null });
    expect(byActor.rows.map((r: any) => [r.key, r.label, r.total, r.events, r.share])).toEqual([
      ["A", "master", 1001, 1, 1001 / 2005], ["C", "C", 702, 2, 702 / 2005], ["B", "B", 302, 2, 302 / 2005]]);
    expect(Object.keys(byActor.rows[0]).sort()).toEqual(["api_equivalent_usd", "cache_creation", "cached_input", "events", "input", "key",
      "label", "output", "reasoning", "share", "spent_usd", "total"]);
    const week = await stats("range=7d&group=account");
    expect(week.from).toBe("2026-11-27T12:00:00.000Z");
    expect(week.rows.map((r: any) => [r.key, r.label, r.total])).toEqual([["b@x", "b@x", 302], ["c@x", "c@x", 301]]);
    expect((await stats("range=all&group=account")).rows.map((r: any) => [r.key, r.label, r.total])).toEqual([["b@x", "b@x", 1303],
      [null, "no account", 401], ["c@x", "c@x", 301]]);
    expect((await stats("range=all&group=model")).rows.map((r: any) => [r.key, r.label, r.total])).toEqual([[null, "unknown model", 1001],
      ["gpt", "gpt", 702], ["opus", "opus", 302]]);
    expect((await stats("range=all&group=ticket")).rows.map((r: any) => [r.key, r.label, r.total])).toEqual([[null, "chat/idle", 1603],
      ["t-2", "t-2", 301], ["t-1", "t-1", 101]]);
    // Top 50 tickets, chat/idle among them; the share stays relative to the whole range.
    for (let i = 0; i < 55; i++) {
      await sql`INSERT INTO token_events(actor,key,at,input,total,ticket_id) VALUES ('B',${"many" + i},${at(1)},${i},${i},${"m-" + String(i).padStart(2, "0")})`;
    }
    const top = await stats("range=all&group=ticket");
    expect(top.rows).toHaveLength(50);
    expect(top.rows[0]).toMatchObject({ key: null, label: "chat/idle", share: 1603 / (2005 + 1485) });
    expect(top.rows.at(-1)!.key).toBe("m-08");
  });

  test("days are cut in the requested time zone; kpi today starts at midnight there; by=model", async () => {
    const fixed = Date.parse("2026-12-04T12:00:00Z");
    // 18:30 UTC on Dec 3 is 01:30 on Dec 4 in Ho Chi Minh City (UTC+7).
    const events = [["B", "late", "2026-12-03T18:30:00Z", "opus", 10], ["B", "noon", "2026-12-04T05:00:00Z", "opus", 20],
      ["C", "early", "2026-12-03T10:00:00Z", "gpt", 40], ["C", "old", "2026-11-20T10:00:00Z", "gpt", 80]] as const;
    for (const [actor, key, when, model, total] of events) {
      await sql`INSERT INTO token_events(actor,key,at,model,input,total) VALUES (${actor},${key},${when},${model},${total},${total})`;
    }
    const stats = (text: string) => tokenStats(sql, parseStatsQuery(new URLSearchParams(text)), {}, fixed);
    const day = (r: any) => [r.day, r.key, r.total];
    expect((await stats("range=7d&group=day")).rows.map(day)).toEqual([["2026-12-03", "B", 10], ["2026-12-03", "C", 40], ["2026-12-04", "B", 20]]);
    expect((await stats("range=7d&group=day&tz=Asia/Ho_Chi_Minh")).rows.map(day))
      .toEqual([["2026-12-03", "C", 40], ["2026-12-04", "B", 30]]);
    const byModel = await stats("range=30d&group=day&by=model&tz=Asia/Ho_Chi_Minh");
    expect(byModel).toMatchObject({ group: "day", by: "model", tz: "Asia/Ho_Chi_Minh" });
    const none = { spent_usd: null, api_equivalent_usd: null };
    expect(byModel.rows).toEqual([{ day: "2026-11-20", key: "gpt", total: 80, ...none }, { day: "2026-12-03", key: "gpt", total: 40, ...none },
      { day: "2026-12-04", key: "opus", total: 30, ...none }]);
    expect((await stats("")).kpi).toEqual({ today: 20, d7: 70, d30: 150, spent_today: null, spent_d7: null, spent_d30: null,
      api_equivalent_today: null, api_equivalent_d7: null, api_equivalent_d30: null });
    expect((await stats("tz=Asia/Ho_Chi_Minh")).kpi).toMatchObject({ today: 30, d7: 70, d30: 150 });
    // A zone PostgreSQL does not know is a 400.
    expect(await tokenStats(sql, parseStatsQuery(new URLSearchParams("tz=Mars/Olympus")), {}, fixed).catch(e => e.status)).toBe(400);
    // Money in the KPI and day rows: B's opus on an API key (spent), C's gpt on a subscription (API-equivalent).
    await sql`UPDATE token_events SET billing='api_key' WHERE actor='B'`;
    await sql`UPDATE token_events SET billing='subscription' WHERE actor='C'`;
    await prices([full("opus", { input: 1e3, output: 0 }), full("gpt", { input: 1e2, output: 0 })]);
    const priced = await stats("range=7d&group=day&by=model&tz=Asia/Ho_Chi_Minh");
    const near = (n: number) => expect.closeTo(n, 12);
    expect(priced.kpi).toEqual({ today: 30, d7: 70, d30: 150, spent_today: near(0.03), spent_d7: near(0.03), spent_d30: near(0.03),
      api_equivalent_today: null, api_equivalent_d7: near(0.004), api_equivalent_d30: near(0.012) });
    expect(priced.totals).toMatchObject({ spent_usd: near(0.03), api_equivalent_usd: near(0.004) });
    expect(priced.rows.map((r: any) => [r.key, r.spent_usd, r.api_equivalent_usd])).toEqual([["gpt", null, near(0.004)], ["opus", near(0.03), null]]);
  });

  test("group=context: wire shape, rest/cost row exclusion, per-ticket sums, and Codex/agy granularity", async () => {
    const fixed = Date.parse("2026-12-04T12:00:00Z");
    const ago = (hours: number) => new Date(fixed - hours * 3600e3).toISOString();
    await sql`INSERT INTO actor_sessions(actor, session_id, kind) VALUES
      ('worker1-claude', 's-claude', 'channel'),
      ('worker1-codex', 's-codex', 'codex'),
      ('worker1-gemini', 's-gemini', 'gemini'),
      ('A', 's-coord', 'channel')`;
    const rows = [
      // Claude per-call rows + :rest: + :cost: + chat/idle + out-of-window (10d ago)
      ["worker1-claude", "s1:msg_1", ago(2), "claude-sonnet-5-5", 1000, 9000, 2000, 500, "t-1"],
      ["worker1-claude", "s1:msg_2", ago(2), "claude-sonnet-5-5", 500, 11500, 2000, 600, "t-1"],
      ["worker1-claude", "s1:rest:claude-sonnet-5-5", ago(2), "claude-sonnet-5-5", 100, 3900, 0, 200, "t-1"],
      ["worker1-claude", "s1:cost:50000", ago(2), null, null, null, null, null, "t-1"],
      ["worker1-claude", "s2:msg_1", ago(24), "claude-sonnet-5-5", 2000, 18000, 0, 400, "t-2"],
      ["worker1-claude", "s3:msg_1", ago(48), "claude-sonnet-5-5", 1000, 5000, 0, 100, null],
      ["worker1-claude", "s0:msg_old", ago(10 * 24), "claude-sonnet-5-5", 90000, 10000, 0, 500, "t-old"],
      // Codex per-turn rows (already normalized: input + cached_input = 100k, 200k)
      ["worker1-codex", "th1:turn1", ago(4), "gpt-6.2-sol", 5000, 95000, 0, 2000, "t-3"],
      ["worker1-codex", "th2:turn1", ago(12), "gpt-6.2-astra", 10000, 190000, 0, 3000, "t-4"],
      // agy/Gemini per-prompt row (running a Claude model via ACP — session kind still wins)
      ["worker1-gemini", "g1:p1", ago(6), "claude-opus-5-5", 20000, 160000, 0, 4000, "t-5"],
      // Coordinator chat/idle only (no tickets)
      ["A", "c1:msg_1", ago(1), "claude-opus-5-5", 500, 29500, 1000, 300, null],
      ["A", "c1:msg_2", ago(1), "claude-opus-5-5", 400, 30600, 0, 200, null],
      // Historical actor with no session/usage row, classified from model
      ["retired-codex", "th9:turn1", ago(5), "gpt-6.1-sol", 1000, 9000, 0, 500, "t-6"],
    ] as const;
    for (const [actor, key, at, model, input, cached, create, output, ticket] of rows) {
      const total = (input ?? 0) + (cached ?? 0) + (create ?? 0) + (output ?? 0);
      await sql`INSERT INTO token_events(actor,key,at,model,input,cached_input,cache_creation,output,total,ticket_id)
        VALUES (${actor},${key},${at},${model},${input},${cached},${create},${output},${total},${ticket})`;
    }
    const result = await tokenStats(sql, parseStatsQuery(new URLSearchParams("range=7d&group=context")),
      { actor: id => id === "A" ? "master" : id }, fixed);
    expect(result).toMatchObject({ range: "7d", group: "context", by: null, tz: "UTC" });
    expect(Object.keys(result.rows[0]).sort()).toEqual([
      "api_calls", "avg_context_per_call", "granularity", "input_per_ticket", "key", "label", "per_call_note", "tickets",
    ]);
    expect(result.rows).toEqual([
      {
        key: "worker1-codex", label: "worker1-codex", granularity: "turn",
        per_call_note: "Codex reports one token event per turn, not per API call.",
        api_calls: null, avg_context_per_call: null, input_per_ticket: 150000, tickets: 2,
      },
      {
        key: "worker1-gemini", label: "worker1-gemini", granularity: "prompt",
        per_call_note: "agy reports one token event per ACP prompt, not per API call.",
        api_calls: null, avg_context_per_call: null, input_per_ticket: 180000, tickets: 1,
      },
      {
        key: "A", label: "master", granularity: "call", per_call_note: null,
        api_calls: 2, avg_context_per_call: 31000, input_per_ticket: null, tickets: 0,
      },
      {
        key: "worker1-claude", label: "worker1-claude", granularity: "call", per_call_note: null,
        api_calls: 4, avg_context_per_call: 13000, input_per_ticket: 25000, tickets: 2,
      },
      {
        key: "retired-codex", label: "retired-codex", granularity: "turn",
        per_call_note: "Codex reports one token event per turn, not per API call.",
        api_calls: null, avg_context_per_call: null, input_per_ticket: 10000, tickets: 1,
      },
    ]);
    // 30d window includes the 10-day-old Claude row (t-old, 100k input): 5 calls avg (52k+100k)/5=30400, 3 tickets avg (50k+100k)/3=50000.
    const month = await tokenStats(sql, parseStatsQuery(new URLSearchParams("range=30d&group=context")), {}, fixed);
    expect((month.rows as any[]).find(r => r.key === "worker1-claude")).toEqual({
      key: "worker1-claude", label: "worker1-claude", granularity: "call", per_call_note: null,
      api_calls: 5, avg_context_per_call: 30400, input_per_ticket: 50000, tickets: 3,
    });
  });

  test("Claude worker stream-json: per-call rows counted by group=context; totals and money as before (rest-only)", async () => {
    await prices(seeded.prices);
    const at = "2026-12-04T10:00:00.000Z";
    // Two API calls as Claude Code prints them (a line per content block, stop_reason null, partial output), and a subagent's.
    const line = (id: string, cached: number, output: number) => ({ type: "assistant", parent_tool_use_id: null, timestamp: at,
      message: { id, model: "claude-opus-5-5", stop_reason: null, usage: { input_tokens: 2, cache_read_input_tokens: cached,
        cache_creation_input_tokens: 1000, cache_creation: { ephemeral_1h_input_tokens: 1000 }, output_tokens: output } } });
    const stream = [line("m1", 30000, 1), line("m1", 30000, 25), line("m2", 31000, 3),
      { type: "assistant", parent_tool_use_id: "toolu_1", message: { id: "sub", model: "claude-sonnet-5-5", stop_reason: null,
        usage: { input_tokens: 9000, output_tokens: 4 } } }];
    const modelUsage = {
      "claude-opus-5-5": { inputTokens: 4, outputTokens: 400, cacheReadInputTokens: 61000, cacheCreationInputTokens: 2000,
        cacheCreationEphemeral1hInputTokens: 2000 },
      "claude-sonnet-5-5": { inputTokens: 9000, outputTokens: 300, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
    };
    const session = (fixed: boolean) => {
      const events: TokenEvent[] = [];
      const reported = new Map<string, Totals>();
      if (fixed) {
        const calls = new CallTokens(event => { events.push(event); addTotals(reported, event); });
        for (const entry of stream) calls.line(entry, "s1", null);
        calls.flush();
      } // Before the fix no line had a stop_reason, so no per-call event: the remainder held everything.
      return [...events, ...remainderEvents(modelUsage, reported, "s1", null, at)];
    };
    await insert("worker-before", { events: session(false) });
    await insert("worker-after", { events: session(true) });
    const query = (group: string) => tokenStats(sql, parseStatsQuery(new URLSearchParams(`range=all&group=${group}`)), {},
      Date.parse("2026-12-05T00:00:00Z"));
    const totals = (await query("actor")).rows as any[];
    const strip = ({ key, label, share, ...rest }: any) => rest;
    const before = totals.find(r => r.key === "worker-before"), after = totals.find(r => r.key === "worker-after");
    expect(after.total).toBe(9000 + 300 + 4 + 400 + 61000 + 2000);
    // Every token sum and the money are identical; only the event count grows (two per-call rows).
    expect({ ...strip(after), events: null }).toEqual({ ...strip(before), events: null });
    expect([before.events, after.events]).toEqual([2, 4]);
    expect(after.api_equivalent_usd).toBeGreaterThan(0);
    const context = (await query("context")).rows as any[];
    expect(context.find(r => r.key === "worker-before")).toMatchObject({ api_calls: 0, avg_context_per_call: null,
      per_call_note: "No per-call rows in this range." });
    expect(context.find(r => r.key === "worker-after")).toMatchObject({ granularity: "call", per_call_note: null, api_calls: 2,
      avg_context_per_call: (2 + 30000 + 1000 + 2 + 31000 + 1000) / 2 });
  });

  test("an empty table: zero totals, no rows", async () => {
    const stats = await tokenStats(sql, parseStatsQuery(new URLSearchParams("range=all&group=ticket")), {}, now);
    expect(stats.totals).toEqual({ input: 0, cached_input: 0, cache_creation: 0, output: 0, reasoning: 0, total: 0, events: 0,
      spent_usd: null, api_equivalent_usd: null });
    expect(stats.kpi).toEqual({ today: 0, d7: 0, d30: 0, spent_today: null, spent_d7: null, spent_d30: null,
      api_equivalent_today: null, api_equivalent_d7: null, api_equivalent_d30: null });
    expect(stats.rows).toEqual([]);
    expect(await ticketTokens(sql, [])).toEqual(new Map());
  });
});
