// Usage of the Gemini worker, reported to the broker as a POST /v1/usage body with source "gemini".
// ACP gives no plan windows, only each prompt's token counts (PromptResponse.usage: inputTokens,
// outputTokens, totalTokens, cachedReadTokens, thoughtTokens), so the report carries the session's
// summed tokens and, while the account cannot work, `blocked`.
import { cleanMessage } from "./codex-usage";

export type GeminiBlockReason = "quota" | "rate_limit" | "billing";
export type GeminiBlocked = { reason: GeminiBlockReason; message: string; since: string };
export type GeminiUsageBody = {
  source: "gemini";
  plan: null;
  observed_at: string;
  windows: [];
  spend: null;
  tokens: { input: number | null; output: number | null; total: number | null; period: "session" } | null;
  blocked: GeminiBlocked | null;
};

/** A rate-limit block clears by itself after this long: such limits are short and no prompt runs while blocked. */
export const RATE_LIMIT_CLEARS_MS = 10 * 60_000;

/**
 * Whether a failed prompt means the account cannot take work. Gemini CLI answers session/prompt
 * with a JSON-RPC error whose code is the HTTP status ("Rate limit exceeded. Try again later." for
 * any 429) and whose message is the API error's own (RESOURCE_EXHAUSTED, quota, billing).
 * Quota first (a daily or per-project quota is RESOURCE_EXHAUSTED or names a quota; its message also
 * says "check your plan and billing details"), then billing problems, then any other 429 or rate
 * limit. Anything else is an ordinary failure.
 */
export function classifyGeminiError(code: number | null, message: string): GeminiBlockReason | undefined {
  if (/RESOURCE_EXHAUSTED|quota|daily limit|requests per day/i.test(message)) return "quota";
  if (/BILLING_DISABLED|billing (?:is |to be )?(?:not )?(?:enabled|disabled)|billing account|payment required|prepay|credits? (?:are )?(?:exhausted|depleted)/i.test(message)) return "billing";
  if (code === 429 || /rate limit|too many requests/i.test(message)) return "rate_limit";
}

const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;

export class GeminiUsage {
  private input = 0;
  private output = 0;
  private total = 0;
  private prompts = 0;
  blocked: GeminiBlocked | null = null;
  private observedAt = new Date();

  constructor(private now: () => number = Date.now, private env: Record<string, string | undefined> = process.env) {}

  /** Adds a prompt's usage (PromptResponse.usage); a prompt that ran clears any block. */
  promptSucceeded(usage: unknown) {
    if (usage && typeof usage === "object") {
      const u = usage as Record<string, unknown>;
      this.input += count(u.inputTokens);
      this.output += count(u.outputTokens);
      this.total += count(u.totalTokens) || count(u.inputTokens) + count(u.outputTokens);
    }
    this.prompts++;
    this.blocked = null;
    this.observedAt = new Date(this.now());
  }

  /** Records a failed prompt; returns the block reason when it blocks the worker. */
  promptFailed(code: number | null, message: string): GeminiBlockReason | undefined {
    const reason = classifyGeminiError(code, message);
    if (reason) {
      const since = this.blocked?.reason === reason ? this.blocked.since : new Date(this.now()).toISOString();
      this.blocked = { reason, message: cleanMessage(message, this.env).replace(/^Codex reported a blocking error$/, "Gemini reported a blocking error"), since };
      this.observedAt = new Date(this.now());
    }
    return reason;
  }

  /** A rate-limit block that is old enough clears itself; quota and billing wait for a successful prompt. */
  expire(): boolean {
    if (this.blocked?.reason === "rate_limit" && this.now() - Date.parse(this.blocked.since) >= RATE_LIMIT_CLEARS_MS) {
      this.blocked = null;
      this.observedAt = new Date(this.now());
      return true;
    }
    return false;
  }

  body(): GeminiUsageBody {
    this.expire();
    return {
      source: "gemini", plan: null, observed_at: this.observedAt.toISOString(), windows: [], spend: null,
      tokens: this.prompts ? { input: this.input, output: this.output, total: this.total, period: "session" } : null,
      blocked: this.blocked,
    };
  }
}
