// Plan usage of the Codex account, read from the worker's own App Server session and reported to
// the broker as a POST /v1/usage body. Shapes follow `codex app-server generate-json-schema`
// (GetAccountRateLimitsResponse, AccountRateLimitsUpdatedNotification, GetAccountResponse,
// GetAccountTokenUsageResponse).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { codexHome } from "./account";
import { isObject } from "./auth";
import { tokenCount, type Billing, type TokenCounts } from "./token-queue";

export function codexTokenBilling(env: Record<string, string | undefined> = process.env): Billing {
  try {
    const auth: unknown = JSON.parse(readFileSync(join(codexHome(env), "auth.json"), "utf8"));
    if (isObject(auth) && (auth.auth_mode === "apikey"
      || (auth.auth_mode === undefined && !isObject(auth.tokens) && (auth.OPENAI_API_KEY || env.OPENAI_API_KEY)))) return "api_key";
  } catch { /* no readable auth mode */ }
  return "subscription";
}

export type CodexTokenTotals = {
  input: number; cached: number; written: number | null; output: number; reasoning: number; total: number;
};
export const ZERO_CODEX_TOKENS: CodexTokenTotals = { input: 0, cached: 0, written: 0, output: 0, reasoning: 0, total: 0 };

/** Codex 0.173.0 thread/tokenUsage/updated tokenUsage.total. The last breakdown is one response. */
export function codexTokenTotals(value: unknown): CodexTokenTotals | undefined {
  if (!isObject(value)) return;
  const input = tokenCount(value.inputTokens);
  const cached = tokenCount(value.cachedInputTokens);
  const written = tokenCount(value.cacheWriteInputTokens);
  const output = tokenCount(value.outputTokens);
  const reasoning = tokenCount(value.reasoningOutputTokens);
  const total = tokenCount(value.totalTokens);
  if (input !== null && cached !== null && output !== null && reasoning !== null && total !== null) {
    return { input, cached, written, output, reasoning, total };
  }
}

export function codexTokenDelta(start: CodexTokenTotals, end: CodexTokenTotals): TokenCounts | undefined {
  const input = end.input - start.input;
  const cached = end.cached - start.cached;
  const written = end.written === null ? null : end.written - (start.written ?? 0);
  const output = end.output - start.output;
  const reasoning = end.reasoning - start.reasoning;
  const total = end.total - start.total;
  // Responses usage counts cache reads and writes inside input_tokens, and reasoning inside
  // output_tokens. A repeated total (such as a rate limit notification) adds no spend.
  if ([input, cached, written ?? 0, output, reasoning, total].some(value => value < 0)) return;
  return { input: Math.max(0, input - cached - (written ?? 0)), cached_input: cached, cache_creation: written,
    output, reasoning, source_total: total };
}

type Json = Record<string, unknown>;
export type UsageWindow = { id: string; label: string; used_percent: number; resets_at: string | null; window_minutes: number | null };
export type BlockReason = "credits" | "billing" | "quota" | "rate_limit";
/** Why the worker cannot take work now; sent in every report until it clears (null when not blocked). */
export type Blocked = { reason: BlockReason; message: string; since: string };
export type UsageBody = {
  source: "codex-app-server";
  plan: string | null;
  observed_at: string;
  windows: UsageWindow[];
  spend: { used_usd: number | null; limit_usd: number | null; period: "session" | "month" | "day" | null } | null;
  tokens: { input: number | null; output: number | null; total: number | null; period: "session" | "day" | "month" | null } | null;
  blocked: Blocked | null;
};

/** The part of CodexSession the reporter uses. */
export type UsageSource = {
  call(method: string, params: Json, timeout?: number): Promise<Json>;
  readonly threadId: string;
};

/** A window this full when a turn is refused for credits is what ran out: readings lag a few percent behind. */
const NEARLY_FULL = 95;
/** A credits or billing block is tested with a real turn this often, and at most every CHECK_GAP_MS on Refresh. */
const CHECK_EVERY_MS = 30 * 60_000;
const CHECK_GAP_MS = 60_000;
const REFRESH_INTERVAL_MS = 5000;
const REFRESH_READ_TIMEOUT_MS = 4000;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const count = (value: unknown) => finite(value) && value >= 0 ? Math.floor(value) : null;

/** "5 hours" for 300, "7 days" for 10080, otherwise N minutes, hours or days. */
export function windowLabel(minutes: number | null): string {
  if (minutes === null || !Number.isInteger(minutes) || minutes <= 0) return "Window";
  const unit = (n: number, name: string) => `${n} ${name}${n === 1 ? "" : "s"}`;
  if (minutes % 1440 === 0) return unit(minutes / 1440, "day");
  if (minutes % 60 === 0) return unit(minutes / 60, "hour");
  return unit(minutes, "minute");
}

/** A RateLimitWindow (`usedPercent`, `windowDurationMins`, `resetsAt` in Unix seconds) as a contract window. */
export function usageWindow(id: string, window: unknown): UsageWindow | undefined {
  if (!isObject(window) || !finite(window.usedPercent)) return;
  const minutes = finite(window.windowDurationMins) && Number.isInteger(window.windowDurationMins) && window.windowDurationMins > 0
    ? window.windowDurationMins : null;
  const resets = finite(window.resetsAt) && window.resetsAt > 0 ? new Date(window.resetsAt * 1000) : undefined;
  return {
    id, label: windowLabel(minutes), used_percent: Math.min(Math.max(window.usedPercent, 0), 100),
    resets_at: resets && !Number.isNaN(resets.getTime()) ? resets.toISOString().replace(/\.\d{3}Z$/, "Z") : null,
    window_minutes: minutes,
  };
}

/**
 * Merges a sparse RateLimitSnapshot into the last one: a window or plan that is null or missing in
 * the update keeps its previous value, as the schema asks of account/rateLimits/updated.
 */
export function mergeSnapshot(previous: Json | undefined, update: Json): Json {
  const merged: Json = { ...previous };
  for (const [key, value] of Object.entries(update)) if (value !== null && value !== undefined) merged[key] = value;
  return merged;
}

const plan = (value: unknown) => typeof value === "string" && value && value !== "unknown" ? value.slice(0, 40) : null;

/** Spend and tokens from account/usage/read: the worker thread's usage, else today's account tokens. */
export function apiKeyUsage(response: Json, today = new Date().toISOString().slice(0, 10)): Pick<UsageBody, "spend" | "tokens"> {
  const thread = isObject(response.threadUsage) ? response.threadUsage : undefined;
  if (thread) {
    const groups = Array.isArray(thread.groups) ? thread.groups.filter(isObject) : [];
    const sum = (field: string) => {
      const values = groups.map(group => count(group[field])).filter((value): value is number => value !== null);
      return values.length ? values.reduce((a, b) => a + b, 0) : null;
    };
    const micros = finite(thread.nativeUsageUsdMicros) ? thread.nativeUsageUsdMicros
      : finite(thread.estimatedUsageUsdMicros) ? thread.estimatedUsageUsdMicros : null;
    const tokens = { input: sum("inputTokens"), output: sum("outputTokens"), total: sum("totalTokens"), period: "session" as const };
    return {
      spend: micros !== null && micros >= 0 ? { used_usd: micros / 1e6, limit_usd: null, period: "session" } : null,
      tokens: tokens.input === null && tokens.output === null && tokens.total === null ? null : tokens,
    };
  }
  const buckets = Array.isArray(response.dailyUsageBuckets) ? response.dailyUsageBuckets.filter(isObject) : [];
  const bucket = buckets.find(entry => entry.startDate === today);
  const total = bucket ? count(bucket.tokens) : null;
  return { spend: null, tokens: total === null ? null : { input: null, output: null, total, period: "day" } };
}

/** TurnError.codexErrorInfo values (App Server schema 0.173) that mean the account cannot take work. */
const BLOCKING_CODES: Record<string, BlockReason> = {
  usageLimitExceeded: "quota",
  rateLimitExceeded: "rate_limit",
  apiKeySpendLimitExceeded: "billing",
  projectSpendLimitExceeded: "billing",
  organizationSpendLimitExceeded: "billing",
};

/**
 * Whether a failed turn means the account is out of credits, billing or quota. Credits come first:
 * "out of credits" has no code of its own, and a credits block clears only on a successful turn.
 * Then the structured codexErrorInfo, then message patterns. Anything else is an ordinary failure.
 */
export function classifyFailure(message: string, codexErrorInfo: unknown = null): BlockReason | undefined {
  if (/out of credits|add credits|insufficient credits|no credits|credit balance/i.test(message)) return "credits";
  if (typeof codexErrorInfo === "string" && codexErrorInfo in BLOCKING_CODES) return BLOCKING_CODES[codexErrorInfo];
  if (/billing|payment required|spend limit/i.test(message)) return "billing";
  if (/usage limit|quota/i.test(message)) return "quota";
  if (/rate limit/i.test(message)) return "rate_limit";
}

/**
 * The blocked message: one line of at most 300 characters, with token-like strings and the value of
 * any environment variable (8 characters or more) replaced by [redacted].
 */
export function cleanMessage(message: string, env: Record<string, string | undefined> = process.env): string {
  // The broker accepts one line of printable text: control, format (zero-width, BOM) and separator characters go.
  let text = message.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ");
  const values = Object.values(env).filter((value): value is string => typeof value === "string" && value.trim().length >= 8)
    .sort((a, b) => b.length - a.length);
  for (const value of values) text = text.split(value).join("[redacted]");
  text = text
    .replace(/\bBearer\s+[^\s)"',;]+/gi, "Bearer [redacted]")
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+){0,2}/g, "[redacted]")
    .replace(/\b[A-Za-z0-9+/_-]{40,}={0,2}/g, "[redacted]")
    .replace(/\s+/g, " ").trim();
  return Array.from(text).slice(0, 300).join("") || "Codex reported a blocking error";
}

export type ReporterOptions = {
  post: (body: UsageBody) => Promise<void>;
  log: (message: string) => void;
  /** Milliseconds between account/rateLimits/read polls (default 5 min). */
  pollMs?: number;
  /** Milliseconds after which unchanged usage is reported again (default 15 min). */
  heartbeatMs?: number;
  /** Runs one tiny turn on the account: whether it was answered. A blocked worker gets no ticket, so nothing else would tell. */
  check?: () => Promise<boolean>;
  now?: () => number;
};

/**
 * Reads the account's usage from the App Server on start, on every account/rateLimits/updated
 * notification and every poll, and posts it when it changed or the heartbeat is due. Every error
 * is logged once per kind and otherwise ignored; ticket handling never waits on this.
 */
export class UsageReporter {
  private snapshot?: Json;
  private plan: string | null = null;
  private apiKey = false;
  private extra: Pick<UsageBody, "spend" | "tokens"> = { spend: null, tokens: null };
  private observedAt = new Date();
  private sentKey?: string;
  private sentAt = 0;
  private timer?: ReturnType<typeof setInterval>;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private refreshPending = false;
  private refreshStartedAt = -Infinity;
  private logged = new Set<string>();
  private stopped = false;
  /** Updates before start() are merged but not reported: reporting begins once the broker connected. */
  private started = false;
  private queue: Promise<void> = Promise.resolve();
  private blocked: Blocked | null = null;
  /** When the last failure blocked the account. */
  private blockedAt = 0;
  /** Failures that will block the worker once their queued step has run. */
  private blocking = 0;
  /** The worker stopped claiming because its tickets die at start (StartBreaker); only the breaker ends it. */
  private startBlock: Blocked | null = null;
  /** The window a quota block waits for, when a turn was refused for credits with that window (nearly) full. */
  private waitsFor: { id: string; resetsAt: number } | null = null;
  private checkedAt = 0;
  private now: () => number;
  private pollMs: number;
  private heartbeatMs: number;

  constructor(private source: UsageSource, private options: ReporterOptions) {
    this.now = options.now ?? Date.now;
    this.pollMs = options.pollMs ?? 5 * 60_000;
    this.heartbeatMs = options.heartbeatMs ?? 15 * 60_000;
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.enqueue(async () => {
      try {
        const account = await this.source.call("account/read", { refreshToken: false });
        const info = isObject(account.account) ? account.account : undefined;
        this.apiKey = info?.type === "apiKey";
        this.plan = plan(info?.planType) ?? this.plan;
        this.logged.delete("account/read");
      } catch (error) {
        this.problem("account/read", error);
      }
      await this.read();
    });
    this.timer = setInterval(() => this.enqueue(() => this.read()), this.pollMs);
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    clearTimeout(this.refreshTimer);
  }

  /** Queue one explicit refresh, with at least five seconds between starts. */
  refresh() {
    if (!this.started || this.stopped || this.refreshPending) return;
    this.refreshPending = true;
    this.scheduleRefresh();
  }

  private scheduleRefresh() {
    const wait = this.refreshStartedAt + REFRESH_INTERVAL_MS - performance.now();
    if (wait > 0) {
      this.refreshTimer = setTimeout(() => this.scheduleRefresh(), wait);
      return;
    }
    this.enqueue(async () => {
      this.refreshPending = false;
      this.refreshStartedAt = performance.now();
      await this.read(true);
    });
  }

  /** Handles an account/rateLimits/updated notification. */
  updated(params: Json) {
    if (!isObject(params.rateLimits)) return;
    const update = params.rateLimits;
    this.enqueue(async () => {
      this.snapshot = mergeSnapshot(this.snapshot, update);
      this.plan = plan(update.planType) ?? this.plan;
      this.observedAt = new Date();
      this.clearIfHeadroom();
      await this.report();
    });
  }

  /**
   * A turn failed. A credits, billing, quota or rate-limit failure blocks the worker and is reported
   * at once; any other failure changes nothing. A Team workspace without extra credits answers "out of
   * credits" when a plan window is used up: with a window (nearly) full that is a quota block, which
   * ends when that window resets.
   */
  turnFailed(message: string, codexErrorInfo: unknown = null) {
    const failure = classifyFailure(message, codexErrorInfo);
    if (!failure) return;
    this.blocking++;
    const failedAt = this.now();
    this.enqueue(async () => {
      this.blocking--;
      this.blockedAt = failedAt;
      const full = failure !== "credits" ? undefined
        : this.windows().filter(w => w.used_percent >= NEARLY_FULL && w.resets_at !== null && Date.parse(w.resets_at) > this.now())
          .sort((a, b) => Date.parse(b.resets_at!) - Date.parse(a.resets_at!))[0];
      const reason = full ? "quota" : failure;
      this.waitsFor = full ? { id: full.id, resetsAt: Date.parse(full.resets_at!) } : null;
      this.checkedAt = this.now();
      const since = this.blocked?.reason === reason ? this.blocked.since : new Date().toISOString();
      this.blocked = { reason, message: cleanMessage(message), since };
      await this.report();
    });
  }

  /**
   * A turn ran to the end: the account works again, whatever blocked it. startedAt: when the turn started; one
   * that was running before the block (a neighbour lane's) and now ends proves nothing.
   */
  turnCompleted(startedAt = Infinity) {
    this.enqueue(async () => {
      if (!this.blocked || startedAt < this.blockedAt) return;
      this.blocked = null;
      await this.report();
    });
  }

  /** The current blocked state (null when not blocked). */
  get blockedState(): Blocked | null { return this.blocked && { ...this.blocked }; }

  /** Whether the account is blocked, a failure told a moment ago included. */
  get accountBlocked(): boolean { return this.blocked !== null || this.blocking > 0; }

  /** Whether polling can end a block: with known windows, or the check of a credits or billing block. */
  get clearsItself(): boolean {
    if (this.blocked && (this.blocked.reason === "credits" || this.blocked.reason === "billing")) return this.options.check !== undefined;
    return this.windows().length > 0;
  }

  /** The quota windows known now. */
  get quotaWindows(): readonly UsageWindow[] { return this.windows(); }

  /** The breaker opened (message) or closed (null). Reported as a rate limit: the broker knows no reason of its own for it. */
  startsFailing(message: string | null) {
    this.enqueue(async () => {
      this.startBlock = message === null ? null
        : { reason: "rate_limit", message: cleanMessage(message), since: new Date(this.now()).toISOString() };
      await this.report();
    });
  }

  /**
   * A quota or rate-limit block clears once every known window is below 100%; one that waits for a
   * window clears when that window has reset. Credits and billing clear only with a turn that works.
   */
  private clearIfHeadroom() {
    if (!this.blocked || (this.blocked.reason !== "quota" && this.blocked.reason !== "rate_limit")) return;
    const windows = this.windows();
    if (this.waitsFor) {
      const { id, resetsAt } = this.waitsFor;
      const window = windows.find(w => w.id === id);
      if (this.now() < resetsAt && !(window && window.used_percent < NEARLY_FULL)) return;
      this.waitsFor = null;
    }
    if (windows.length && windows.every(window => window.used_percent < 100)) this.blocked = null;
  }

  /** A credits or billing block: try one tiny turn now and then (credits may have been added, or come back with the month). */
  private async checkBlock(refresh: boolean) {
    const { check } = this.options;
    if (!check || !this.blocked || (this.blocked.reason !== "credits" && this.blocked.reason !== "billing")) return;
    if (this.now() - this.checkedAt < (refresh ? CHECK_GAP_MS : CHECK_EVERY_MS)) return;
    this.checkedAt = this.now();
    if (await check().catch(() => false)) this.blocked = null;
  }

  private windows(): UsageWindow[] {
    return [usageWindow("primary", this.snapshot?.primary), usageWindow("secondary", this.snapshot?.secondary)]
      .filter((window): window is UsageWindow => window !== undefined);
  }

  /** The body for what is known now, or undefined when nothing is. */
  body(): UsageBody | undefined {
    const windows = this.windows();
    if (!windows.length && !this.extra.spend && !this.extra.tokens && this.plan === null && !this.blocked && !this.startBlock) return;
    const blocked = this.blocked ?? this.startBlock;
    return { source: "codex-app-server", plan: this.plan, observed_at: this.observedAt.toISOString(), windows, ...this.extra,
      blocked: blocked && { ...blocked } };
  }

  private enqueue(step: () => Promise<void>) {
    this.queue = this.queue.then(() => this.stopped ? undefined : step()).catch(error => this.problem("internal", error));
  }

  private async read(refresh = false) {
    const deadline = refresh ? performance.now() + REFRESH_READ_TIMEOUT_MS : undefined;
    const remaining = () => deadline === undefined ? undefined : Math.max(1, deadline - performance.now());
    let fresh = false;
    try {
      const response = await this.source.call("account/rateLimits/read", { excludeResetCreditDetails: true }, remaining());
      if (isObject(response.rateLimits)) {
        this.snapshot = response.rateLimits;
        this.plan = plan(response.rateLimits.planType) ?? this.plan;
        fresh = true;
      }
      this.logged.delete("account/rateLimits/read");
    } catch (error) {
      this.problem("account/rateLimits/read", error);
    }
    if (this.apiKey) {
      try {
        const thread = this.source.threadId;
        this.extra = apiKeyUsage(await this.source.call("account/usage/read", thread ? { threadId: thread } : {}, remaining()));
        fresh = true;
        this.logged.delete("account/usage/read");
      } catch (error) {
        this.problem("account/usage/read", error);
      }
    }
    if (fresh) {
      this.observedAt = new Date();
      this.clearIfHeadroom();
      this.logged.delete("refresh");
    } else if (refresh) {
      this.problem("refresh", new Error("App Server did not return fresh usage data"));
      return;
    }
    await this.report(refresh);
    const before = this.blocked;
    await this.checkBlock(refresh);
    if (before && !this.blocked) await this.report();
  }

  private async report(force = false) {
    const body = this.body();
    if (!body || this.stopped || !this.started) return;
    const { observed_at: _, ...data } = body;
    const key = JSON.stringify(data);
    if (!force && key === this.sentKey && Date.now() - this.sentAt < this.heartbeatMs) return;
    try {
      await this.options.post(body);
      this.sentKey = key;
      this.sentAt = Date.now();
      this.logged.delete("post");
    } catch (error) {
      this.problem("post", error);
    }
  }

  /** Logs the first failure of each kind; a later success of that kind lets the next failure log again. */
  private problem(kind: string, error: unknown) {
    if (this.stopped || this.logged.has(kind)) return;
    this.logged.add(kind);
    this.options.log(`Usage: ${kind} failed (${error instanceof Error ? error.message : String(error)})`);
  }
}
