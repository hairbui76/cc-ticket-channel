// Usage reports (POST /v1/usage, spec section 8): plan limits and spend that a client observes
// (Claude Code's status line, the Codex App Server's rate limits) and sends for the dashboard.
// The body is validated into one normalized shape; unknown fields are dropped.
import { RequestError, isObject, storableText } from "./auth";

/** Largest accepted request body, in bytes. */
export const USAGE_MAX_BYTES = 8 * 1024;
/** A new sample is appended when the data changed or this long after the actor's last one. */
export const SAMPLE_EVERY_MS = 5 * 60 * 1000;
/** observed_at may run this far ahead of the broker's clock (client clock skew). */
const FUTURE_SLACK_MS = 10 * 60 * 1000;

export type UsageWindow = {
  id: string; label: string; used_percent: number; resets_at: string | null; window_minutes: number | null;
  /**
   * Whether the window can stop the worker (default true when absent). A client sets false on a
   * window it does not draw from now, for example the quota of a model family it is not using:
   * such a window only warns (see ts/availability.ts).
   */
  limiting?: boolean;
};
export type UsageData = {
  source: "claude-statusline" | "codex-app-server" | "gemini";
  plan: string | null;
  windows: UsageWindow[];
  spend: { used_usd: number | null; limit_usd: number | null; period: "session" | "month" | "day" | null } | null;
  tokens: { input: number | null; output: number | null; total: number | null; period: "session" | "day" | "month" | null } | null;
  /**
   * Set while the client cannot work (out of credits, a billing problem, quota or rate limit). Each
   * report is a full snapshot: the client sends it until it clears; absent or null means not blocked.
   */
  blocked: { reason: "credits" | "billing" | "quota" | "rate_limit"; message: string; since: string } | null;
};
export type UsageReport = { observed_at: string; data: UsageData };
/** What Worker, /api/sessions items and /api/accounts carry: the data plus its two times. */
export type Usage = UsageData & { observed_at: string; received_at: string };

const SOURCES = ["claude-statusline", "codex-app-server", "gemini"] as const;
const SPEND_PERIODS = ["session", "month", "day"] as const;
const TOKEN_PERIODS = ["session", "day", "month"] as const;
const BLOCKED_REASONS = ["credits", "billing", "quota", "rate_limit"] as const;

const bad = (field: string) => new RequestError(400, `Invalid usage field: ${field}`);

/** One line of printable text that the database can store, 1..max characters. */
function text(value: unknown, field: string, max: number): string {
  if (typeof value !== "string") throw bad(field);
  const length = [...value].length;
  if (length < 1 || length > max || !storableText(value) || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) throw bad(field);
  return value;
}

/** An ISO 8601 date-time with a zone, normalized to UTC. */
function isoTime(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length > 40
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})$/.test(value)) throw bad(field);
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw bad(field);
  return new Date(ms).toISOString();
}

function nullable<T>(value: unknown, parse: (v: unknown) => T): T | null {
  return value === undefined || value === null ? null : parse(value);
}

function number(value: unknown, field: string, ok: (n: number) => boolean): number {
  if (typeof value !== "number" || !Number.isFinite(value) || !ok(value)) throw bad(field);
  return value;
}

function count(value: unknown, field: string): number {
  return number(value, field, n => Number.isSafeInteger(n) && n >= 0);
}

function oneOf<T extends string>(value: unknown, field: string, allowed: readonly T[]): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) throw bad(field);
  return value as T;
}

function window(value: unknown, index: number): UsageWindow {
  const at = (name: string) => `windows[${index}].${name}`;
  if (!isObject(value)) throw bad(`windows[${index}]`);
  return {
    id: text(value.id, at("id"), 32),
    label: text(value.label, at("label"), 40),
    used_percent: number(value.used_percent, at("used_percent"), n => n >= 0 && n <= 100),
    resets_at: nullable(value.resets_at, v => isoTime(v, at("resets_at"))),
    window_minutes: nullable(value.window_minutes, v => number(v, at("window_minutes"), n => Number.isSafeInteger(n) && n > 0)),
    // Kept only when sent, so reports without it stay as they were.
    ...(value.limiting === undefined || value.limiting === null ? {} : { limiting: flag(value.limiting, at("limiting")) }),
  };
}

function flag(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw bad(field);
  return value;
}

/** Validate a parsed body. Throws RequestError(400) naming the first invalid field. */
export function parseUsage(body: unknown, now = Date.now()): UsageReport {
  if (!isObject(body)) throw new RequestError(400, "Expected a JSON object");
  const observed_at = isoTime(body.observed_at, "observed_at");
  if (Date.parse(observed_at) > now + FUTURE_SLACK_MS) throw bad("observed_at");
  const rawWindows = body.windows === undefined || body.windows === null ? [] : body.windows;
  if (!Array.isArray(rawWindows) || rawWindows.length > 4) throw bad("windows");
  const windows = rawWindows.map(window);
  if (new Set(windows.map(w => w.id)).size !== windows.length) throw bad("windows");
  const spend = nullable(body.spend, value => {
    if (!isObject(value)) throw bad("spend");
    return {
      used_usd: nullable(value.used_usd, v => number(v, "spend.used_usd", n => n >= 0)),
      limit_usd: nullable(value.limit_usd, v => number(v, "spend.limit_usd", n => n > 0)),
      period: nullable(value.period, v => oneOf(v, "spend.period", SPEND_PERIODS)),
    };
  });
  const tokens = nullable(body.tokens, value => {
    if (!isObject(value)) throw bad("tokens");
    return {
      input: nullable(value.input, v => count(v, "tokens.input")),
      output: nullable(value.output, v => count(v, "tokens.output")),
      total: nullable(value.total, v => count(v, "tokens.total")),
      period: nullable(value.period, v => oneOf(v, "tokens.period", TOKEN_PERIODS)),
    };
  });
  const blocked = nullable(body.blocked, value => {
    if (!isObject(value)) throw bad("blocked");
    const since = isoTime(value.since, "blocked.since");
    if (Date.parse(since) > now + FUTURE_SLACK_MS) throw bad("blocked.since");
    return {
      reason: oneOf(value.reason, "blocked.reason", BLOCKED_REASONS),
      message: text(value.message, "blocked.message", 300),
      since,
    };
  });
  return {
    observed_at,
    data: {
      source: oneOf(body.source, "source", SOURCES),
      plan: nullable(body.plan, v => text(v, "plan", 64)),
      windows, spend, tokens, blocked,
    },
  };
}

/** Read and validate a /v1/usage request body (at most USAGE_MAX_BYTES). */
export async function readUsage(request: Request): Promise<UsageReport> {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > USAGE_MAX_BYTES) throw new RequestError(413, "Usage report too large");
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > USAGE_MAX_BYTES) throw new RequestError(413, "Usage report too large");
  let body: unknown;
  try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new RequestError(400, "Invalid JSON"); }
  return parseUsage(body);
}
