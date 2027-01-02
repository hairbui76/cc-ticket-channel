// Token usage statistics (Goal 6, with contract amendment 1): exact per-event token counts that
// clients send to POST /v1/tokens, stored in token_events (migration 6) and aggregated in SQL for
// GET /api/tokens, the tickets' tokens field and the operator's prices (GET/PUT /api/token-prices).
//
// Counts are normalized by the clients: input (fresh, uncached), cached_input (cache reads),
// cache_creation (cache writes; cache_creation_1h is the part written with a 1-hour TTL), output
// (all output, reasoning included) and reasoning (the part of output that is reasoning,
// informational only). The broker computes and stores
// total = input + cached_input + cache_creation + output, nulls counting as 0.
//
// Two kinds of money, never added together, both computed at query time:
//   - spent_usd, real money, for events billed by API key: the client's own cost_usd when its
//     batch says cost_source "client" (those events are never priced again), else tokens x price;
//   - api_equivalent_usd, an estimate for every other event (subscription or unknown billing):
//     what the same tokens would cost at the list prices in token_prices.
// A sum is null when nothing in it has a price (or a reported cost). A price is never invented:
// a needed rate that the row leaves empty (a cache read without cache_read) makes the event null.
import { RequestError, isObject } from "./auth";
import type { Db, Sql } from "./db";
import { modelText } from "./model-config";

/** Largest accepted POST /v1/tokens body, in bytes. */
export const TOKENS_MAX_BYTES = 256 * 1024;
export const MAX_EVENTS = 500;
/** A single count above this is refused, so every total and sum stays an exact integer. */
export const COUNT_MAX = 1e15;
/** A single event's reported cost above this (USD) is refused as implausible. */
export const COST_MAX = 1e6;
export const MAX_PRICES = 200;
/** USD per million tokens. */
export const PRICE_MAX = 10_000;
/** A long-context threshold above this many tokens is refused. */
export const THRESHOLD_MAX = 1e9;
/** Ticket rows of GET /api/tokens?group=ticket. */
export const TICKET_ROWS = 50;
/**
 * Cache write prices when a price row leaves them empty, as multiples of the input price that
 * applies to the event: 1.25x for a 5-minute write, 2x for a 1-hour write. Confirmed on
 * https://platform.claude.com/docs/en/about-claude/pricing (prompt caching, read 2026-12-04).
 */
export const CACHE_WRITE_FACTOR = 1.25;
export const CACHE_WRITE_1H_FACTOR = 2;
const FUTURE_SLACK_MS = 10 * 60 * 1000;
const KEY = /^[\x20-\x7e]{1,200}$/;
const CHAT = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const TICKET = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

export const BILLINGS = ["api_key", "subscription"] as const;
export type Billing = typeof BILLINGS[number];
export const COUNTS = ["input", "cached_input", "cache_creation", "output", "reasoning"] as const;
export type Counts = Record<typeof COUNTS[number], number | null>;
export type TokenEvent = Counts & {
  key: string; at: string; model: string | null; cache_creation_1h: number | null; source_total: number | null;
  cost_usd: number | null; ticket_id?: string | null;
  /** The web chat the tokens were used for; such an event never counts for a ticket. */
  chat_id?: string;
};
export type TokenBatch = { billing: Billing | null; cost_source: "client" | null; events: TokenEvent[] };
export type TokensResult = { accepted: number; duplicates: number; unattributed: number };

const bad = (field: string) => new RequestError(400, `Invalid tokens field: ${field}`);
const absent = (value: unknown) => value === undefined || value === null;

function count(value: unknown, field: string): number | null {
  if (absent(value)) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > COUNT_MAX) throw bad(field);
  return value;
}

function isoTime(value: unknown, field: string, now: number): string {
  if (typeof value !== "string" || value.length > 40
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})$/.test(value)) throw bad(field);
  const ms = Date.parse(value);
  if (Number.isNaN(ms) || ms > now + FUTURE_SLACK_MS) throw bad(field);
  return new Date(ms).toISOString();
}

function event(value: unknown, index: number, now: number, clientCost: boolean): TokenEvent {
  const at = (name: string) => `events[${index}].${name}`;
  if (!isObject(value)) throw bad(`events[${index}]`);
  if (typeof value.key !== "string" || !KEY.test(value.key)) throw bad(at("key"));
  const model = absent(value.model) ? null : value.model;
  if (model !== null && !modelText(model)) throw bad(at("model"));
  const ticket = absent(value.ticket_id) ? null : value.ticket_id;
  if (ticket !== null && (typeof ticket !== "string" || !TICKET.test(ticket))) throw bad(at("ticket_id"));
  const chat = absent(value.chat_id) ? null : value.chat_id;
  if (chat !== null && (typeof chat !== "string" || !CHAT.test(chat) || ticket !== null)) throw bad(at("chat_id"));
  const counts = Object.fromEntries(COUNTS.map(name => [name, count(value[name], at(name))])) as Counts;
  // The 1-hour part of the cache writes cannot exceed them.
  const hour = count(value.cache_creation_1h, at("cache_creation_1h"));
  if (hour !== null && (counts.cache_creation === null || hour > counts.cache_creation)) throw bad(at("cache_creation_1h"));
  // A cost is the client's real spend delta, and only a client that reports cost sends one.
  let cost: number | null = null;
  if (!absent(value.cost_usd)) {
    if (!clientCost || typeof value.cost_usd !== "number" || !Number.isFinite(value.cost_usd)
        || value.cost_usd < 0 || value.cost_usd > COST_MAX) throw bad(at("cost_usd"));
    cost = value.cost_usd;
  }
  return { key: value.key, at: isoTime(value.at, at("at"), now), model: model as string | null, ...counts,
    cache_creation_1h: hour, source_total: count(value.source_total, at("source_total")), cost_usd: cost,
    ...(Object.hasOwn(value, "ticket_id") ? { ticket_id: ticket as string | null } : {}),
    ...(chat === null ? {} : { chat_id: chat }) };
}

/**
 * Validate a POST /v1/tokens body: {billing: "api_key"|"subscription"|null, cost_source:
 * "client"|null, events: [1..500]}. Each event: key (1..200 printable ASCII), at (ISO with a
 * zone, at most 10 minutes ahead), model (1..100 printable characters or null), the five counts
 * and cache_creation_1h (integers 0..1e15 or null; cache_creation_1h at most cache_creation),
 * source_total (optional, the same), cost_usd (optional, 0..1e6, only with cost_source "client";
 * a cost-only event has no counts) and ticket_id (a ticket ID, null for chat/idle, or omitted
 * for inference). Other absent nullable fields are null. Unknown fields are dropped.
 */
export function parseTokens(body: unknown, now = Date.now()): TokenBatch {
  if (!isObject(body)) throw new RequestError(400, "Expected a JSON object");
  const billing = absent(body.billing) ? null : body.billing;
  if (billing !== null && (typeof billing !== "string" || !(BILLINGS as readonly string[]).includes(billing))) throw bad("billing");
  const source = absent(body.cost_source) ? null : body.cost_source;
  if (source !== null && source !== "client") throw bad("cost_source");
  if (!Array.isArray(body.events) || body.events.length < 1 || body.events.length > MAX_EVENTS) throw bad("events");
  return { billing: billing as Billing | null, cost_source: source,
    events: body.events.map((e, i) => event(e, i, now, source === "client")) };
}

/** Read and validate a POST /v1/tokens body (at most TOKENS_MAX_BYTES). */
export async function readTokens(request: Request): Promise<TokenBatch> {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > TOKENS_MAX_BYTES) throw new RequestError(413, "Token report too large");
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > TOKENS_MAX_BYTES) throw new RequestError(413, "Token report too large");
  let body: unknown;
  try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new RequestError(400, "Invalid JSON"); }
  return parseTokens(body);
}

/** The broker's total: the four disjoint counts, nulls as 0. */
export const totalOf = (e: Counts) => (e.input ?? 0) + (e.cached_input ?? 0) + (e.cache_creation ?? 0) + (e.output ?? 0);

/**
 * Store a batch for `actor` inside the caller's transaction, stamped with the pin's account and
 * the batch's billing and cost source. Attribution (CONTRACT 4): a sent ticket_id is kept only
 * when that ticket is assigned to the actor (otherwise null, counted as unattributed); a missing
 * one becomes the ticket the actor had running at `at` (claimed_at <= at <= finished_at, the
 * latest claim), else null ("chat/idle"). Retries are idempotent: ON CONFLICT (actor, key) DO
 * NOTHING, so a key seen before (or twice in one batch) counts as a duplicate.
 * An event with a chat_id (the web chat) belongs to no ticket; the chat is kept only when the actor answered in it.
 * Returns the counts plus the attributed tickets of the stored events (for the SSE event).
 */
export async function insertTokens(db: Db, actor: string, account: string | null, batch: TokenBatch)
    : Promise<TokensResult & { tickets: string[] }> {
  const rows = batch.events.map((e, i) => ({ ...e, i, total: totalOf(e), infer_ticket: e.ticket_id === undefined && e.chat_id === undefined }));
  const stored = await db.unsafe(`
    WITH input AS (
      SELECT * FROM jsonb_to_recordset($1::text::jsonb) AS x(i int, key text, at timestamptz, model text, input bigint,
        cached_input bigint, cache_creation bigint, cache_creation_1h bigint, output bigint, reasoning bigint, total bigint,
        source_total bigint, cost_usd float8, ticket_id text, infer_ticket boolean, chat_id uuid)
    )
    INSERT INTO token_events(actor,key,at,model,input,cached_input,cache_creation,cache_creation_1h,output,reasoning,total,
      source_total,cost_usd,ticket_id,account,billing,cost_source,chat_id)
    SELECT $2, x.key, x.at, x.model, x.input, x.cached_input, x.cache_creation, x.cache_creation_1h, x.output, x.reasoning,
      x.total, x.source_total, x.cost_usd,
      CASE WHEN x.ticket_id IS NOT NULL
        THEN (SELECT t.id FROM tickets t WHERE t.id = x.ticket_id AND t.worker = $2)
        WHEN x.infer_ticket THEN (SELECT t.id FROM tickets t WHERE t.worker = $2 AND t.claimed_at <= x.at
                AND (t.finished_at IS NULL OR x.at <= t.finished_at)
              ORDER BY t.claimed_at DESC, t.seq DESC LIMIT 1)
      END,
      $3, $4, $5,
      (SELECT c.id FROM chats c WHERE c.id = x.chat_id
        AND EXISTS (SELECT 1 FROM chat_messages m WHERE m.chat = c.id AND m.worker = $2))
    FROM input x ORDER BY x.i
    ON CONFLICT (actor, key) DO NOTHING
    RETURNING key, ticket_id`, [JSON.stringify(rows), actor, account, batch.billing, batch.cost_source]);
  // The first event with a key is the one a conflict-free insert stores.
  const sent = new Map<string, string | null>();
  for (const e of batch.events) if (!sent.has(e.key)) sent.set(e.key, e.ticket_id ?? null);
  let unattributed = 0;
  const tickets = new Set<string>();
  for (const row of stored as any[]) {
    if (row.ticket_id === null && sent.get(row.key) !== null) unattributed++;
    if (row.ticket_id !== null) tickets.add(row.ticket_id);
  }
  return { accepted: stored.length, duplicates: batch.events.length - stored.length, unattributed, tickets: [...tickets].sort() };
}

// ---------- prices ----------

/**
 * USD per million tokens. A long_context tier applies when one event's prompt is over its
 * threshold; its optional cache_read prices the cache reads of such an event (else the row's).
 */
export type LongContext = { threshold_tokens: number; input: number; output: number; cache_read?: number };
export type PriceRow = {
  model: string; input: number; output: number; cache_read: number | null; cache_write: number | null;
  cache_write_1h: number | null; long_context: LongContext | null;
};
const OPTIONAL_RATES = ["cache_read", "cache_write", "cache_write_1h"] as const;
const ROW_FIELDS = new Set(["model", "input", "output", ...OPTIONAL_RATES, "long_context"]);

/**
 * Model names that stand for a price row's id (Claude Code's short names). An id ending in
 * "[1m]" or in an effort suffix (agy: "gemini-4-neon-xhigh") also matches its base id.
 */
export const MODEL_ALIASES: Readonly<Record<string, string>> = {
  "opus": "claude-opus-5-6", "opus[1m]": "claude-opus-5-6",
  "sonnet": "claude-sonnet-5-6", "sonnet[1m]": "claude-sonnet-5-6",
  "haiku": "claude-haiku-5-5",
  "fable": "claude-fable-5-2", "fable[1m]": "claude-fable-5-2",
};
const EFFORT_SUFFIX = /-(minimal|low|medium|high|xhigh|max)$/;

/**
 * The price row for a model: an exact row for the model, its alias's id, that id without "[1m]"
 * or without an effort suffix, in that order; then the longest prefix row ("…*") that matches
 * the model or its alias's id. null when nothing matches.
 */
export function matchPrice(model: string | null, rows: readonly PriceRow[]): PriceRow | null {
  if (model === null) return null;
  const id = MODEL_ALIASES[model] ?? model;
  const bare = id.replace(/\[1m\]$/i, "");
  const candidates = [model, id, bare, bare.replace(EFFORT_SUFFIX, "")];
  const exact = new Map(rows.filter(r => !r.model.endsWith("*")).map(r => [r.model, r]));
  for (const candidate of candidates) {
    const row = exact.get(candidate);
    if (row) return row;
  }
  let best: PriceRow | null = null;
  for (const row of rows) {
    if (!row.model.endsWith("*")) continue;
    const prefix = row.model.slice(0, -1);
    if ((model.startsWith(prefix) || id.startsWith(prefix)) && (!best || row.model.length > best.model.length)) best = row;
  }
  return best;
}

/** An exact model id, or a prefix ending in "*" (only there; "*" alone matches every model). */
export function priceModel(value: unknown): value is string {
  return modelText(value) && !value.slice(0, -1).includes("*") && value.trim() === value;
}

function rate(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > PRICE_MAX) {
    throw new RequestError(400, `${field} must be a number of USD per million tokens, 0..${PRICE_MAX}`);
  }
  return value;
}

/**
 * The PUT /api/token-prices body: {prices: [...]}, at most 200 rows with unique models. A row is
 * {model, input, output, cache_read?, cache_write?, cache_write_1h?, long_context?:
 * {threshold_tokens, input, output, cache_read?}}: USD per million tokens, 0..10000, the optional ones null
 * when absent. Unknown fields are refused, since a typo would silently price nothing.
 */
export function parsePrices(body: unknown): PriceRow[] {
  if (!isObject(body)) throw new RequestError(400, "Expected a JSON object");
  for (const key of Object.keys(body)) if (key !== "prices") throw new RequestError(400, `Unknown field: ${key}`);
  if (!Array.isArray(body.prices) || body.prices.length > MAX_PRICES) {
    throw new RequestError(400, `prices must be a list of at most ${MAX_PRICES} rows`);
  }
  const rows = body.prices.map((row, i): PriceRow => {
    const at = (name: string) => `prices[${i}].${name}`;
    if (!isObject(row)) throw new RequestError(400, `Invalid price row ${i}`);
    for (const key of Object.keys(row)) if (!ROW_FIELDS.has(key)) throw new RequestError(400, `Unknown field: ${at(key)}`);
    if (!priceModel(row.model)) {
      throw new RequestError(400, `${at("model")} must be a model id or a prefix ending in *, 1..100 printable characters`);
    }
    let long: LongContext | null = null;
    if (!absent(row.long_context)) {
      const lc = row.long_context;
      if (!isObject(lc)) throw new RequestError(400, `${at("long_context")} must be {threshold_tokens, input, output, cache_read?} or null`);
      for (const key of Object.keys(lc)) {
        if (!["threshold_tokens", "input", "output", "cache_read"].includes(key)) throw new RequestError(400, `Unknown field: ${at("long_context")}.${key}`);
      }
      if (typeof lc.threshold_tokens !== "number" || !Number.isSafeInteger(lc.threshold_tokens) || lc.threshold_tokens < 1
          || lc.threshold_tokens > THRESHOLD_MAX) {
        throw new RequestError(400, `${at("long_context")}.threshold_tokens must be a whole number of tokens, 1..${THRESHOLD_MAX}`);
      }
      long = { threshold_tokens: lc.threshold_tokens, input: rate(lc.input, `${at("long_context")}.input`),
        output: rate(lc.output, `${at("long_context")}.output`),
        ...(absent(lc.cache_read) ? {} : { cache_read: rate(lc.cache_read, `${at("long_context")}.cache_read`) }) };
    }
    const optional = Object.fromEntries(OPTIONAL_RATES.map(name => [name, absent(row[name]) ? null : rate(row[name], at(name))]));
    return { model: row.model, input: rate(row.input, at("input")), output: rate(row.output, at("output")),
      ...optional, long_context: long } as PriceRow;
  });
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.model)) throw new RequestError(400, `Duplicate model: ${row.model}`);
    seen.add(row.model);
  }
  return rows.sort((a, b) => a.model < b.model ? -1 : a.model > b.model ? 1 : 0);
}

function priceRow(r: any): PriceRow {
  return { model: r.model, input: r.input, output: r.output, cache_read: r.cache_read ?? null, cache_write: r.cache_write ?? null,
    cache_write_1h: r.cache_write_1h ?? null,
    long_context: r.lc_threshold === null ? null : { threshold_tokens: Number(r.lc_threshold), input: r.lc_input, output: r.lc_output,
      ...(r.lc_cache_read === null || r.lc_cache_read === undefined ? {} : { cache_read: r.lc_cache_read }) } };
}

export async function readPrices(db: Db): Promise<{ prices: PriceRow[]; updated_at: string | null }> {
  const rows = await db`SELECT * FROM token_prices ORDER BY model COLLATE "C"`;
  const updated = rows.reduce((max: Date | null, r: any) => !max || r.updated_at > max ? r.updated_at : max, null);
  return { prices: rows.map(priceRow), updated_at: updated ? (updated as Date).toISOString() : null };
}

/** Replace every price row (inside the caller's transaction). */
export async function writePrices(db: Db, rows: PriceRow[]) {
  // Concurrent replacements take turns (a delete cannot see rows another one is inserting).
  await db`LOCK TABLE token_prices IN SHARE ROW EXCLUSIVE MODE`;
  await db`DELETE FROM token_prices`;
  if (!rows.length) return;
  const flat = rows.map(r => ({ model: r.model, input: r.input, output: r.output, cache_read: r.cache_read, cache_write: r.cache_write,
    cache_write_1h: r.cache_write_1h, lc_threshold: r.long_context?.threshold_tokens ?? null, lc_input: r.long_context?.input ?? null,
    lc_output: r.long_context?.output ?? null, lc_cache_read: r.long_context?.cache_read ?? null }));
  await db.unsafe(`INSERT INTO token_prices(model,input,output,cache_read,cache_write,cache_write_1h,lc_threshold,lc_input,lc_output,lc_cache_read)
    SELECT * FROM jsonb_to_recordset($1::text::jsonb) AS x(model text, input float8, output float8, cache_read float8,
      cache_write float8, cache_write_1h float8, lc_threshold bigint, lc_input float8, lc_output float8, lc_cache_read float8)`, [JSON.stringify(flat)]);
}

// ---------- aggregation ----------

/** Money in a sum: each null when nothing in it has a price (or, for spent, a reported cost). */
export type Money = { spent_usd: number | null; api_equivalent_usd: number | null };
export type TokenTotals = {
  input: number; cached_input: number; cache_creation: number; output: number; reasoning: number; total: number; events: number;
} & Money;
/** The tickets' tokens field. */
export type TicketTokens = Omit<TokenTotals, "events">;

/**
 * The price of each model found by `where`, as the JSON the aggregate joins: matchPrice in
 * TypeScript (aliases and suffixes), then one row per model in SQL.
 */
async function priceMap(db: Db, where: string, params: unknown[]): Promise<string> {
  const prices = (await readPrices(db)).prices;
  if (!prices.length) return "[]";
  const models = await db.unsafe(`SELECT DISTINCT model FROM token_events ${where}`, params);
  const map = [];
  for (const { model } of models as any[]) {
    const row = matchPrice(model, prices);
    if (row) map.push({ model, input: row.input, output: row.output, cache_read: row.cache_read, cache_write: row.cache_write,
      cache_write_1h: row.cache_write_1h, lc_threshold: row.long_context?.threshold_tokens ?? null,
      lc_input: row.long_context?.input ?? null, lc_output: row.long_context?.output ?? null,
      lc_cache_read: row.long_context?.cache_read ?? null });
  }
  return JSON.stringify(map);
}

const SUMS = [...COUNTS.map(name => `sum(coalesce(${name},0))::float8 AS ${name}`), "sum(total)::float8 AS total",
  "count(*)::float8 AS events"].join(", ");

/**
 * Sums per key (SQL expressions, k0, k1, ... in the result), with the money. Each event is
 * priced on its own, since a long-context tier depends on the event's prompt size: input +
 * cached_input + cache_creation over the row's threshold switches input and output to the tier's
 * rates, and cache reads to the tier's cache_read when it has one (else the row's); default cache
 * write prices follow the tier's input.
 * `prices` is priceMap's JSON; params come first, it is the last parameter.
 */
async function aggregate(db: Db, keys: string[], where: string, params: unknown[], prices: string, tail = ""): Promise<any[]> {
  const aliases = keys.map((_, i) => `k${i}`).join(", ");
  const select = keys.map((expr, i) => `${expr} AS k${i}`).join(", ");
  const p = `$${params.length + 1}`;
  const rows = await db.unsafe(`
    WITH pm AS (
      SELECT * FROM jsonb_to_recordset(${p}::text::jsonb) AS x(model text, input float8, output float8, cache_read float8,
        cache_write float8, cache_write_1h float8, lc_threshold float8, lc_input float8, lc_output float8, lc_cache_read float8)
    ), base AS (
      SELECT ${select}, model, billing = 'api_key' AS paid, cost_source = 'client' AS client, cost_usd,
        input, cached_input, cache_creation, cache_creation_1h, output, reasoning, total
      FROM token_events ${where}
    ), ev AS (
      SELECT b.*, CASE WHEN pm.model IS NULL THEN NULL ELSE (
          coalesce(b.input, 0) * r.input_rate + coalesce(b.output, 0) * r.output_rate
          + CASE WHEN coalesce(b.cached_input, 0) = 0 THEN 0 ELSE b.cached_input * r.cache_read_rate END
          + (coalesce(b.cache_creation, 0) - r.hour) * coalesce(pm.cache_write, ${CACHE_WRITE_FACTOR} * r.input_rate)
          + r.hour * coalesce(pm.cache_write_1h, ${CACHE_WRITE_1H_FACTOR} * r.input_rate)
        ) / 1e6 END AS priced
      FROM base b LEFT JOIN pm ON pm.model = b.model
      CROSS JOIN LATERAL (
        SELECT pm.lc_threshold IS NOT NULL
               AND coalesce(b.input, 0) + coalesce(b.cached_input, 0) + coalesce(b.cache_creation, 0) > pm.lc_threshold AS long
      ) t
      CROSS JOIN LATERAL (
        SELECT CASE WHEN t.long THEN pm.lc_input ELSE pm.input END AS input_rate,
               CASE WHEN t.long THEN pm.lc_output ELSE pm.output END AS output_rate,
               CASE WHEN t.long AND pm.lc_cache_read IS NOT NULL THEN pm.lc_cache_read ELSE pm.cache_read END AS cache_read_rate,
               least(coalesce(b.cache_creation_1h, 0), coalesce(b.cache_creation, 0)) AS hour
      ) r
    )
    SELECT ${aliases}, ${SUMS},
      sum(CASE WHEN paid THEN CASE WHEN client THEN cost_usd ELSE priced END END)::float8 AS spent_usd,
      sum(CASE WHEN paid IS NOT TRUE THEN priced END)::float8 AS api_equivalent_usd
    FROM ev GROUP BY ${aliases} ${tail}`, [...params, prices]);
  return [...rows];
}

const money = (v: unknown) => v === null || v === undefined ? null : Number(v);

function totalsOf(row: any | undefined): TokenTotals {
  const n = (v: unknown) => v === null || v === undefined ? 0 : Number(v);
  return { input: n(row?.input), cached_input: n(row?.cached_input), cache_creation: n(row?.cache_creation),
    output: n(row?.output), reasoning: n(row?.reasoning), total: n(row?.total), events: n(row?.events),
    spent_usd: money(row?.spent_usd), api_equivalent_usd: money(row?.api_equivalent_usd) };
}

const add = (a: number | null, b: number | null) => a === null ? b : b === null ? a : a + b;

/** The tokens field of each ticket that has token events (absent ones are null for the caller). */
export async function ticketTokens(db: Db, ids: string[]): Promise<Map<string, TicketTokens>> {
  if (!ids.length) return new Map();
  const where = "WHERE ticket_id IN (SELECT jsonb_array_elements_text($1::text::jsonb))";
  const params = [JSON.stringify(ids)];
  const rows = await aggregate(db, ["ticket_id"], where, params, await priceMap(db, where, params));
  return new Map(rows.map(row => {
    const { events: _events, ...tokens } = totalsOf(row);
    return [row.k0 as string, tokens];
  }));
}

/** Add the tokens field ({...} or null) to tickets. */
export async function withTokens<T extends { id: string }>(db: Db, tickets: T[]): Promise<(T & { tokens: TicketTokens | null })[]> {
  const tokens = await ticketTokens(db, tickets.map(t => t.id));
  return tickets.map(t => ({ ...t, tokens: tokens.get(t.id) ?? null }));
}

export const RANGES = { "24h": 24 * 3600e3, "7d": 7 * 24 * 3600e3, "30d": 30 * 24 * 3600e3, all: null } as const;
export type Range = keyof typeof RANGES;
export const GROUPS = ["actor", "account", "model", "ticket", "tier", "day", "context"] as const;
export type Group = typeof GROUPS[number];
export const BYS = ["actor", "model", "tier"] as const;
export type By = typeof BYS[number];
export type StatsQuery = { range: Range; group: Group; by: By | null; tz: string };

/**
 * GET /api/tokens parameters: range (24h, 7d, 30d or all; default 7d), group (actor, account,
 * model, ticket, tier, day or context; default actor), by (actor, model or tier; only group=day uses it, default
 * actor) and tz (an IANA name; default UTC, checked against the database's zones separately).
 */
export function parseStatsQuery(params: URLSearchParams): StatsQuery {
  const pick = <T extends string>(name: string, allowed: readonly T[], fallback: T | null): T | null => {
    const value = params.get(name);
    if (value === null || value === "") return fallback;
    if (!(allowed as readonly string[]).includes(value)) throw new RequestError(400, `Invalid ${name}`);
    return value as T;
  };
  const range = pick("range", Object.keys(RANGES) as Range[], "7d")!;
  const group = pick("group", GROUPS, "actor")!;
  const by = pick("by", BYS, null);
  const tz = params.get("tz") || "UTC";
  if (tz.length > 64 || !/^[A-Za-z0-9][A-Za-z0-9_+\-\/]*$/.test(tz)) throw new RequestError(400, "Invalid tz");
  return { range, group, by: group === "day" ? by ?? "actor" : null, tz };
}

let zones: Promise<Set<string>> | undefined;
/** Whether PostgreSQL knows the zone name (pg_timezone_names, read once per process). */
export async function knownZone(db: Db, tz: string): Promise<boolean> {
  zones ??= (async () => new Set((await db`SELECT name FROM pg_timezone_names`).map((r: any) => r.name as string)))();
  try { return (await zones).has(tz); }
  catch (error) { zones = undefined; throw error; }
}

export type StatsRow = TokenTotals & { key: string | null; label: string; share: number };
export type DayRow = { day: string; key: string | null; total: number } & Money;
export type ContextGranularity = "call" | "turn" | "prompt" | "cumulative";
export type ContextRow = {
  key: string;
  label: string;
  granularity: ContextGranularity;
  per_call_note: string | null;
  api_calls: number | null;
  avg_context_per_call: number | null;
  input_per_ticket: number | null;
  tickets: number;
};
export type Kpi = {
  today: number; d7: number; d30: number;
  spent_today: number | null; spent_d7: number | null; spent_d30: number | null;
  api_equivalent_today: number | null; api_equivalent_d7: number | null; api_equivalent_d30: number | null;
};
export type Stats = {
  range: Range; group: Group; by: By | null; tz: string; from: string | null; to: string;
  totals: TokenTotals; kpi: Kpi; rows: StatsRow[] | DayRow[] | ContextRow[];
};

/**
 * The tier key of a token event: its ticket's tier (S, M or L), 'untiered' for a ticket without one,
 * null (chat/idle) without a ticket.
 */
const TIER_KEY = "CASE WHEN ticket_id IS NULL THEN NULL "
  + "ELSE coalesce((SELECT t.tier FROM tickets t WHERE t.id = token_events.ticket_id), 'untiered') END";
const GROUP_KEY: Record<Exclude<Group, "day" | "context">, string> = {
  actor: "actor", account: "account", model: "model", ticket: "ticket_id", tier: TIER_KEY,
};
const BY_KEY: Record<By, string> = { actor: "actor", model: "model", tier: TIER_KEY };
const ORDER = "ORDER BY sum(total) DESC, k0 COLLATE \"C\" NULLS LAST";

const CONTEXT_NOTES: Record<Exclude<ContextGranularity, "call">, string> = {
  turn: "Codex reports one token event per turn, not per API call.",
  prompt: "agy reports one token event per ACP prompt, not per API call.",
  cumulative: "Status-line fallback reports cumulative deltas, not per API call.",
};

function contextGranularity(row: {
  session_kind: string | null;
  usage_source: string | null;
  has_codex_model: boolean;
  has_gemini_model: boolean;
  per_call_count: number;
  sl_count: number;
}): { granularity: ContextGranularity; note: string | null } {
  if (row.session_kind === "codex" || (!row.session_kind && row.usage_source === "codex-app-server")
      || (!row.session_kind && !row.usage_source && row.has_codex_model)) {
    return { granularity: "turn", note: CONTEXT_NOTES.turn };
  }
  if (row.session_kind === "gemini" || (!row.session_kind && row.usage_source === "gemini")
      || (!row.session_kind && !row.usage_source && row.has_gemini_model)) {
    return { granularity: "prompt", note: CONTEXT_NOTES.prompt };
  }
  if (row.per_call_count === 0 && row.sl_count > 0) {
    return { granularity: "cumulative", note: CONTEXT_NOTES.cumulative };
  }
  return { granularity: "call", note: row.per_call_count === 0 ? "No per-call rows in this range." : null };
}

/**
 * Per-actor context and ticket-input metrics for GET /api/tokens?group=context.
 * Context of a row is input + cached_input + cache_creation (already disjoint across clients).
 * Claude per-call rows exclude aggregate '<session>:rest:<model>', status-line ':sl:', and
 * cost-only ':cost:' rows; ':rest:' and ':sl:' rows stay in per-ticket sums.
 * Codex (per-turn) and agy/gemini (per-ACP-prompt) rows are not per API call and report null
 * for api_calls and avg_context_per_call with an explanatory per_call_note.
 */
async function aggregateContext(db: Db, where: string, params: unknown[], labels: Labels): Promise<ContextRow[]> {
  const inputExpr = "coalesce(te.input, 0) + coalesce(te.cached_input, 0) + coalesce(te.cache_creation, 0)";
  const hasCounts = "(te.input IS NOT NULL OR te.cached_input IS NOT NULL OR te.cache_creation IS NOT NULL OR te.output IS NOT NULL)";
  const isTokenRow = `${hasCounts} AND te.key NOT LIKE '%:cost:%'`;
  const isPerCall = `${isTokenRow} AND te.key NOT LIKE '%:rest:%' AND te.key NOT LIKE '%:sl:%'`;
  const found = await db.unsafe(`
    SELECT
      te.actor AS actor,
      s.kind AS session_kind,
      u.data->>'source' AS usage_source,
      coalesce(bool_or(te.model ~* '^(gpt-|o[134](-|$))|codex'), false) AS has_codex_model,
      coalesce(bool_or(te.model ~* '^gemini-'), false) AS has_gemini_model,
      count(*) FILTER (WHERE ${isPerCall})::float8 AS per_call_count,
      coalesce(sum(${inputExpr}) FILTER (WHERE ${isPerCall}), 0)::float8 AS per_call_input,
      count(*) FILTER (WHERE te.key LIKE '%:sl:%')::float8 AS sl_count,
      count(DISTINCT te.ticket_id) FILTER (WHERE te.ticket_id IS NOT NULL AND ${isTokenRow})::float8 AS tickets,
      coalesce(sum(${inputExpr}) FILTER (WHERE te.ticket_id IS NOT NULL AND ${isTokenRow}), 0)::float8 AS ticket_input,
      coalesce(sum(${inputExpr}) FILTER (WHERE ${isTokenRow}), 0)::float8 AS total_input
    FROM token_events te
    LEFT JOIN actor_sessions s ON s.actor = te.actor
    LEFT JOIN actor_usage u ON u.actor = te.actor
    ${where}
    GROUP BY te.actor, s.kind, u.data->>'source'
    ORDER BY total_input DESC, te.actor COLLATE "C"`, params);
  return [...found].map((row: any): ContextRow => {
    const perCallCount = Number(row.per_call_count ?? 0);
    const perCallInput = Number(row.per_call_input ?? 0);
    const tickets = Number(row.tickets ?? 0);
    const ticketInput = Number(row.ticket_input ?? 0);
    const { granularity, note } = contextGranularity({
      session_kind: row.session_kind ?? null,
      usage_source: row.usage_source ?? null,
      has_codex_model: Boolean(row.has_codex_model),
      has_gemini_model: Boolean(row.has_gemini_model),
      per_call_count: perCallCount,
      sl_count: Number(row.sl_count ?? 0),
    });
    const key = row.actor as string;
    return {
      key,
      label: labels.actor?.(key) ?? key,
      granularity,
      per_call_note: note,
      api_calls: granularity === "call" ? perCallCount : null,
      avg_context_per_call: granularity === "call" && perCallCount > 0 ? Math.round(perCallInput / perCallCount) : null,
      input_per_ticket: tickets > 0 ? Math.round(ticketInput / tickets) : null,
      tickets,
    };
  });
}

/** Labels for keys; the caller supplies the coordinator's display name. */
export type Labels = { actor?: (id: string) => string };

/**
 * GET /api/tokens (CONTRACT 6 with amendment 1). Every sum runs in SQL; days are cut in tz with
 * AT TIME ZONE. kpi.today starts at midnight in tz; d7 and d30 are the last 7 and 30 days,
 * whatever the range. The queries share one read-only snapshot, so totals, KPI and rows agree,
 * and run without JIT: compiling them costs more than the aggregates gain, and makes the timing
 * unpredictable.
 */
export async function tokenStats(sql: Sql, query: StatsQuery, labels: Labels = {}, now = Date.now()): Promise<Stats> {
  if (!await knownZone(sql, query.tz)) throw new RequestError(400, "Invalid tz");
  return await sql.begin(async db => {
    await db`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
    await db`SET LOCAL jit = off`;
    return stats(db, query, labels, now);
  }) as Stats;
}

async function stats(db: Db, query: StatsQuery, labels: Labels, now: number): Promise<Stats> {
  const span = RANGES[query.range];
  const from = span === null ? null : new Date(now - span);
  const to = new Date(now);
  const d7 = new Date(now - 7 * 24 * 3600e3), d30 = new Date(now - 30 * 24 * 3600e3);
  // No upper bound: an event may be stamped up to 10 minutes ahead (client clock skew).
  const where = from === null ? "" : "WHERE at >= $1";
  const params: unknown[] = from === null ? [] : [from];
  // One price map covers the range and the 30 days of the KPI.
  const earliest = from === null ? null : from < d30 ? from : d30;
  const prices = earliest === null ? await priceMap(db, "", []) : await priceMap(db, "WHERE at >= $1", [earliest]);
  const [total] = await aggregate(db, ["0"], where, params, prices);
  const totals = totalsOf(total);
  // KPI: one pass over the last 30 days, split by whether an event is from today (in tz) or the last 7 days.
  const kpiRows = await aggregate(db, ["at >= (date_trunc('day', $3::timestamptz AT TIME ZONE $4) AT TIME ZONE $4)", "at >= $2"],
    "WHERE at >= $1", [d30, d7, to, query.tz], prices);
  const kpi: Kpi = { today: 0, d7: 0, d30: 0, spent_today: null, spent_d7: null, spent_d30: null,
    api_equivalent_today: null, api_equivalent_d7: null, api_equivalent_d30: null };
  for (const row of kpiRows) {
    const t = totalsOf(row);
    const windows = [["d30", true], ["d7", row.k1], ["today", row.k0]] as const;
    for (const [name, inside] of windows) {
      if (!inside) continue;
      kpi[name] += t.total;
      kpi[`spent_${name}`] = add(kpi[`spent_${name}`], t.spent_usd);
      kpi[`api_equivalent_${name}`] = add(kpi[`api_equivalent_${name}`], t.api_equivalent_usd);
    }
  }
  let rows: StatsRow[] | DayRow[] | ContextRow[];
  if (query.group === "day") {
    const tz = `$${params.length + 1}`;
    const found = await aggregate(db, [`to_char(at AT TIME ZONE ${tz}, 'YYYY-MM-DD')`, BY_KEY[query.by!]], where, [...params, query.tz],
      prices, "ORDER BY k0, k1 COLLATE \"C\" NULLS LAST");
    rows = found.map(row => ({ day: row.k0, key: row.k1 ?? null, total: Number(row.total),
      spent_usd: money(row.spent_usd), api_equivalent_usd: money(row.api_equivalent_usd) }));
  } else if (query.group === "context") {
    const teWhere = from === null ? "" : "WHERE te.at >= $1";
    rows = await aggregateContext(db, teWhere, params, labels);
  } else {
    const group = query.group;
    const found = await aggregate(db, [GROUP_KEY[group]], where, params, prices,
      ORDER + (group === "ticket" ? ` LIMIT ${TICKET_ROWS}` : ""));
    const label = (key: string | null): string => {
      if (group === "actor") return labels.actor?.(key!) ?? key!;
      if (key !== null) return key;
      return group === "ticket" || group === "tier" ? "chat/idle" : group === "account" ? "no account" : "unknown model";
    };
    rows = found.map(row => {
      const t = totalsOf(row);
      const key = row.k0 ?? null;
      return { key, label: label(key), ...t, share: totals.total ? t.total / totals.total : 0 };
    });
  }
  return { range: query.range, group: query.group, by: query.by, tz: query.tz,
    from: from?.toISOString() ?? null, to: to.toISOString(), totals, kpi, rows };
}
