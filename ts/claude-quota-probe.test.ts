// The Claude worker's own usage probe: what the API's headers become, and when it ends a quota block.
import { expect, test } from "bun:test";
import { ClaudeUsage } from "./claude-headless";
import { probeClaudeQuota, probeOptions } from "./claude-quota-probe";

const TOKEN = "sk-ant-oat01-fixture";
const options = probeOptions({ CLAUDE_CODE_OAUTH_TOKEN: TOKEN })!;
const h = (values: Record<string, string>) => Object.fromEntries(Object.entries(values).map(([k, v]) => [`anthropic-ratelimit-unified-${k}`, v]));
const general = h({ "5h-utilization": "0.09", "5h-reset": "1798629600", "5h-status": "allowed", "7d-utilization": "0.34", "7d-reset": "1799017200", "7d-status": "allowed" });
function api(answers: Record<string, () => Response>) {
  const asked: string[] = [];
  const fetcher = (async (_url: string, init: RequestInit) => {
    const { model } = JSON.parse(String(init.body));
    asked.push(model);
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
    return answers[model]();
  }) as unknown as typeof fetch;
  return { asked, fetcher };
}
const noCredits = () => Response.json({ type: "error", error: { type: "rate_limit_error", message: "Usage credits are required for this model.",
  details: { error_code: "credits_required" } } }, { status: 429, headers: h({ reset: "1798761600" }) });

test("one Fable request gives the 5-hour, 7-day and Fable windows", async () => {
  const { asked, fetcher } = api({ "claude-fable-5-2": () => Response.json({}, { headers: { ...general, ...h({ "7d_oi-utilization": "0.84", "7d_oi-reset": "1799017200", "7d_oi-status": "allowed_warning" }) } }) });
  const result = await probeClaudeQuota(options, undefined, fetcher);
  expect(asked).toEqual(["claude-fable-5-2"]);
  expect(result.usable).toBe(true);
  expect(result.windows.map(w => [w.id, w.used_percent])).toEqual([["five_hour", 9], ["seven_day", 34], ["seven_day_fable", 84]]);
  expect(result.windows[0].resets_at).toBe("2026-12-30T11:20:00.000Z");
});

test("without Fable credits: general windows through Haiku, Fable at 100%, and the quota block of the Fable error ends", async () => {
  const { asked, fetcher } = api({ "claude-fable-5-2": noCredits, "claude-haiku-5-5": () => Response.json({}, { headers: general }) });
  const usage = new ClaudeUsage(() => 1_798_620_000_000, 3_600_000, {});
  usage.rateLimit({ status: "rejected", rateLimitType: "seven_day_overage_included" });
  expect(usage.body().blocked?.reason).toBe("quota");
  usage.probed(await probeClaudeQuota(options, undefined, fetcher));
  expect(asked).toEqual(["claude-fable-5-2", "claude-haiku-5-5"]);
  expect(usage.body().blocked).toBeNull();
  expect(usage.body().windows.at(-1)).toMatchObject({ id: "seven_day_fable", used_percent: 100, resets_at: "2027-01-01T00:00:00.000Z" });
});

test("a used-up account stays blocked; a later Opus event keeps the Fable window", async () => {
  const full = { ...general, ...h({ "5h-status": "rejected" }) };
  const { fetcher } = api({ "claude-fable-5-2": () => Response.json({}, { status: 429, headers: { ...full, ...h({ "7d_oi-utilization": "0.5" }) } }) });
  const usage = new ClaudeUsage(() => 1_798_620_000_000, 3_600_000, {});
  usage.rateLimit({ status: "rejected", resetsAt: 1_798_629_600, rateLimitType: "five_hour" });
  usage.probed(await probeClaudeQuota(options, undefined, fetcher));
  expect(usage.body().blocked?.reason).toBe("quota");
  expect(usage.body().windows[0]).toMatchObject({ id: "five_hour", used_percent: 100 });
  usage.rateLimit({ status: "allowed", unifiedWindows: { five_hour: { utilization: 0.01 }, seven_day: { utilization: 0.35 } } });
  expect(usage.body().windows.map(w => [w.id, w.used_percent])).toEqual([["five_hour", 1], ["seven_day", 35], ["seven_day_fable", 50]]);
});

test("a refused login is an error without the token; no probe for an API key, other tokens or 0 seconds", async () => {
  const { fetcher } = api({ "claude-fable-5-2": () => Response.json({ error: { message: TOKEN } }, { status: 401 }) });
  const error = await probeClaudeQuota(options, undefined, fetcher).then(() => null, e => e as Error);
  expect(error?.message).toBe("the account's login was refused (HTTP 401)");
  expect(probeOptions({ CLAUDE_CODE_OAUTH_TOKEN: TOKEN, ANTHROPIC_API_KEY: "k" })).toBeUndefined();
  expect(probeOptions({ CLAUDE_CODE_OAUTH_TOKEN: "fake-oauth-token-value" })).toBeUndefined();
  expect(probeOptions({ CLAUDE_CODE_OAUTH_TOKEN: TOKEN, TICKET_FABLE_PROBE_SECONDS: "0" })).toBeUndefined();
  expect(() => probeOptions({ CLAUDE_CODE_OAUTH_TOKEN: TOKEN, TICKET_FABLE_PROBE_URL: "http://example.com/" })).toThrow("HTTPS");
});
