// Mapping of Codex App Server usage shapes to the /v1/usage contract.
import { describe, expect, test } from "bun:test";
import { apiKeyUsage, classifyFailure, cleanMessage, mergeSnapshot, UsageReporter, usageWindow, windowLabel,
  type UsageBody } from "./codex-usage";

describe("codex usage mapping", () => {
  test("labels windows from their length in minutes", () => {
    expect([300, 10080, 60, 45, 90, 120, 1440, 2880, 0, null].map(windowLabel)).toEqual(
      ["5 hours", "7 days", "1 hour", "45 minutes", "90 minutes", "2 hours", "1 day", "2 days", "Window", "Window"]);
  });

  test("maps a RateLimitWindow, clamping the percentage and converting resetsAt", () => {
    expect(usageWindow("primary", { usedPercent: 42, windowDurationMins: 300, resetsAt: 1_800_000_000 })).toEqual(
      { id: "primary", label: "5 hours", used_percent: 42, resets_at: "2027-01-15T08:00:00Z", window_minutes: 300 });
    expect(usageWindow("secondary", { usedPercent: 140, windowDurationMins: null, resetsAt: null })).toEqual(
      { id: "secondary", label: "Window", used_percent: 100, resets_at: null, window_minutes: null });
    expect(usageWindow("primary", { usedPercent: -3, windowDurationMins: 7.5 })?.used_percent).toBe(0);
    expect(usageWindow("primary", null)).toBeUndefined();
    expect(usageWindow("primary", { windowDurationMins: 300 })).toBeUndefined();
  });

  test("a sparse update keeps earlier values for null or missing fields", () => {
    const previous = { primary: { usedPercent: 10 }, secondary: { usedPercent: 4 }, planType: "pro" };
    expect(mergeSnapshot(previous, { primary: { usedPercent: 50 }, secondary: null, planType: null })).toEqual(
      { primary: { usedPercent: 50 }, secondary: { usedPercent: 4 }, planType: "pro" });
    expect(mergeSnapshot(undefined, { primary: { usedPercent: 1 } })).toEqual({ primary: { usedPercent: 1 } });
  });

  test("maps account/usage/read for API-key accounts", () => {
    expect(apiKeyUsage({ summary: {}, threadUsage: { threadId: "t", estimatedUsageCreditsMicros: 0, nativeUsageUsdMicros: 2_000_000,
      estimatedUsageUsdMicros: 9, groups: [{ inputTokens: 5, outputTokens: 6, totalTokens: 11 }] } })).toEqual({
      spend: { used_usd: 2, limit_usd: null, period: "session" }, tokens: { input: 5, output: 6, total: 11, period: "session" } });
    expect(apiKeyUsage({ summary: {}, dailyUsageBuckets: [{ startDate: "2026-12-03", tokens: 7 }, { startDate: "2026-12-04", tokens: 900 }] },
      "2026-12-04")).toEqual({ spend: null, tokens: { input: null, output: null, total: 900, period: "day" } });
    expect(apiKeyUsage({ summary: {} })).toEqual({ spend: null, tokens: null });
    expect(apiKeyUsage({ summary: {}, threadUsage: { groups: [], estimatedUsageUsdMicros: null } })).toEqual({ spend: null, tokens: null });
  });

  test("classifies blocking turn failures by message and codexErrorInfo", () => {
    expect(classifyFailure("Your workspace is out of credits. Add credits to continue.", "other")).toBe("credits");
    expect(classifyFailure("Out of credits", "usageLimitExceeded")).toBe("credits");
    expect(classifyFailure("Limit reached", "usageLimitExceeded")).toBe("quota");
    expect(classifyFailure("Slow down", "rateLimitExceeded")).toBe("rate_limit");
    for (const code of ["apiKeySpendLimitExceeded", "projectSpendLimitExceeded", "organizationSpendLimitExceeded"]) {
      expect(classifyFailure("Spend capped", code)).toBe("billing");
    }
    expect(classifyFailure("Billing problem: payment required")).toBe("billing");
    expect(classifyFailure("You've hit your usage limit")).toBe("quota");
    expect(classifyFailure("Monthly quota exhausted")).toBe("quota");
    expect(classifyFailure("Rate limit exceeded, retry later")).toBe("rate_limit");
    for (const [message, code] of [["Internal server error", "internalServerError"], ["Context too long", "contextWindowExceeded"],
      ["Bad request", "badRequest"], ["Session budget", "sessionBudgetExceeded"], ["boom", { httpConnectionFailed: { httpStatusCode: 502 } }]] as const) {
      expect(classifyFailure(message, code)).toBeUndefined();
    }
  });

  test("cleans a blocked message", () => {
    const env = { API_KEY: "super-secret-env-value", SHORT: "abc" };
    const message = cleanMessage(`out of credits\nkey sk-proj-0123456789abcdef Bearer xyz.123 super-secret-env-value abc ${"A".repeat(50)} eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig`, env);
    expect(message).toBe("out of credits key [redacted] Bearer [redacted] [redacted] abc [redacted] [redacted]");
    expect(Array.from(cleanMessage("é".repeat(500), {})).length).toBe(300);
    expect(cleanMessage(" \n ", {})).toBe("Codex reported a blocking error");
    // Format characters (zero-width space, BOM, soft hyphen) would make the broker reject the report.
    expect(cleanMessage("out\u200bof\ufeffcredits\u00ad now", {})).toBe("out of credits now");
  });
});

test("an unavailable usage read leaves cached observations alone and skips the refresh", async () => {
  let reads = 0;
  const posts: UsageBody[] = [];
  const initial = Promise.withResolvers<void>();
  const skipped = Promise.withResolvers<string>();
  const reporter = new UsageReporter({
    threadId: "thread",
    async call(method) {
      if (method === "account/read") return { account: { type: "chatgpt", planType: "pro" } };
      if (++reads > 1) throw new Error("App Server unavailable");
      return { rateLimits: { primary: { usedPercent: 10 } } };
    },
  }, {
    async post(body) { posts.push(body); initial.resolve(); },
    log(message) { if (message.includes("refresh")) skipped.resolve(message); },
  });

  reporter.start();
  try {
    await initial.promise;
    reporter.refresh();
    expect(await skipped.promise).toContain("App Server");
    expect(reads).toBe(2);
    expect(posts).toHaveLength(1);
    expect(reporter.body()).toEqual(posts[0]);
  } finally {
    reporter.stop();
  }
});


/** A reporter over a settable rate-limit reading and clock; step() runs one read and returns the blocked state. */
function blockable(check?: () => Promise<boolean>) {
  const state = { now: Date.parse("2026-12-30T17:08:52Z"), used: 99, resets: "2026-12-30T21:05:21Z" };
  const reporter = new UsageReporter({ threadId: "thread", async call(method) {
    return method === "account/read" ? { account: { type: "chatgpt", planType: "team" } }
      : { rateLimits: { primary: { usedPercent: state.used, windowDurationMins: 300, resetsAt: Date.parse(state.resets) / 1000 }, secondary: { usedPercent: 21 } } };
  } }, { post: async () => {}, log() {}, now: () => state.now, check });
  const internals = reporter as unknown as { queue: Promise<void>; enqueue(step: () => Promise<void>): void; read(refresh?: boolean): Promise<void> };
  const settle = async () => { await internals.queue; return reporter.blockedState?.reason ?? null; };
  reporter.start();
  return { state, reporter, settle, step: (refresh = false) => { internals.enqueue(() => internals.read(refresh)); return settle(); } };
}
const TEAM = "Your workspace is out of credits. Add credits to continue.";

test("out of credits with the 5-hour window used up is a quota that ends when the window resets", async () => {
  const { state, reporter, settle, step } = blockable();
  await settle();
  reporter.turnFailed(TEAM, "other");
  expect(await settle()).toBe("quota");
  state.used = 98; // Readings lag and waver just below 100%: still used up.
  expect(await step()).toBe("quota");
  state.used = 100;
  expect(await step()).toBe("quota");
  Object.assign(state, { now: Date.parse("2026-12-30T21:06:00Z"), used: 0, resets: "2026-12-31T02:06:00Z" });
  expect(await step()).toBeNull();
  reporter.stop();
});

test("real credits stay blocked until the worker's own turn is answered, tried every 30 minutes or on Refresh", async () => {
  let answers = false, tried = 0;
  const { state, reporter, settle, step } = blockable(async () => { tried++; return answers; });
  state.used = 40;
  await step();
  reporter.turnFailed(TEAM, "other");
  expect(await settle()).toBe("credits");
  state.now += 10 * 60_000;
  expect([await step(), tried]).toEqual(["credits", 0]);
  state.now += 20 * 60_000;
  expect([await step(), tried]).toEqual(["credits", 1]);
  answers = true;
  state.now += 2 * 60_000;
  expect([await step(), tried]).toEqual(["credits", 1]);
  expect([await step(true), tried]).toEqual([null, 2]);
  reporter.stop();
});
