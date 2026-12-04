// Usage of the Gemini worker, reported to the broker as a POST /v1/usage body with source "gemini".
// ACP gives no plan windows, only each prompt's token counts (PromptResponse.usage: inputTokens,
// outputTokens, totalTokens, cachedReadTokens, thoughtTokens), so the report carries the session's
// summed tokens and, while the account cannot work, `blocked`.
import { cleanMessage } from "./codex-usage";

export type GeminiBlockReason = "quota" | "rate_limit" | "billing";
export type GeminiBlocked = { reason: GeminiBlockReason; message: string; since: string };
/** A quota window as reported: `limiting: false` marks a model family the worker does not use now. */
export type ReportedWindow = { id: string; label: string; used_percent: number; resets_at: string | null; window_minutes: number | null; limiting?: boolean };
export type GeminiUsageBody = {
  source: "gemini";
  plan: null;
  observed_at: string;
  windows: ReportedWindow[];
  spend: null;
  tokens: { input: number | null; output: number | null; total: number | null; period: "session" } | null;
  blocked: GeminiBlocked | null;
};

/** A rate-limit block clears by itself after this long: such limits are short and no prompt runs while blocked. */
export const RATE_LIMIT_CLEARS_MS = 10 * 60_000;
/** A quota block without a retry hint clears after this many minutes (TICKET_GEMINI_QUOTA_TTL_MINUTES). */
export const DEFAULT_QUOTA_TTL_MINUTES = 60;

/**
 * The retry delay a Gemini error names, in milliseconds: google.rpc.RetryInfo's retryDelay
 * ("retryDelay": "23s" or "23.5s"), or text such as "Please retry in 23.4s" / "retry after 2 minutes".
 * Undefined when there is none (or it is absurd: over a week).
 */
export function retryHintMs(message: string, data?: unknown): number | undefined {
  const text = message + (data === undefined ? "" : " " + JSON.stringify(data));
  const units: Record<string, number> = { ms: 1, s: 1000, sec: 1000, second: 1000, seconds: 1000, m: 60_000, min: 60_000,
    mins: 60_000, minute: 60_000, minutes: 60_000, h: 3_600_000, hour: 3_600_000, hours: 3_600_000 };
  const info = /retryDelay\\?["']?\s*[:=]\s*\\?["']?(\d+(?:\.\d+)?)s/i.exec(text);
  const words = /retry (?:in|after) (\d+(?:\.\d+)?)\s*(ms|s|sec|seconds?|m|mins?|minutes?|h|hours?)\b/i.exec(text);
  const ms = info ? Number(info[1]) * 1000 : words ? Number(words[1]) * units[words[2].toLowerCase()] : undefined;
  return ms !== undefined && Number.isFinite(ms) && ms > 0 && ms <= 7 * 86_400_000 ? Math.ceil(ms) : undefined;
}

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
  /** When the current block clears by itself (epoch ms); undefined for billing, which waits for a success. */
  clearsAt: number | undefined;
  private input = 0;
  private output = 0;
  private total = 0;
  private prompts = 0;
  blocked: GeminiBlocked | null = null;
  private observedAt = new Date();
  /** The agent's quota windows (from a usage command such as `agy usage`), set by the worker. */
  private windows: ReportedWindow[] = [];

  /** New windows from the agent's usage command; observed now. */
  setWindows(windows: ReportedWindow[]) {
    if (JSON.stringify(windows) === JSON.stringify(this.windows)) return;
    this.windows = windows.slice(0, 4);
    this.observedAt = new Date(this.now());
  }

  private quotaTtlMs: number;
  private classify: (code: number | null, message: string) => GeminiBlockReason | undefined;
  private retryHint: (message: string, data?: unknown) => number | undefined;

  /** `agent` brings the profile's error classifier and retry-hint parser (default: Gemini's). */
  constructor(private now: () => number = Date.now, private env: Record<string, string | undefined> = process.env,
              quotaTtlMinutes = DEFAULT_QUOTA_TTL_MINUTES,
              agent: { classify?: GeminiUsage["classify"]; retryHint?: GeminiUsage["retryHint"] } = {}) {
    this.quotaTtlMs = quotaTtlMinutes * 60_000;
    this.classify = agent.classify ?? classifyGeminiError;
    this.retryHint = agent.retryHint ?? retryHintMs;
  }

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
    this.clearsAt = undefined;
    this.observedAt = new Date(this.now());
  }

  /**
   * Records a failed prompt; returns the block reason when it blocks the worker. A quota or rate
   * limit clears by itself after the error's retry hint, else after the quota TTL (quota) or
   * RATE_LIMIT_CLEARS_MS (rate limit). Billing clears only after a successful prompt or a restart.
   */
  promptFailed(code: number | null, message: string, data?: unknown): GeminiBlockReason | undefined {
    const reason = this.classify(code, message);
    if (reason) {
      const now = this.now();
      const since = this.blocked?.reason === reason ? this.blocked.since : new Date(now).toISOString();
      this.blocked = { reason, message: cleanMessage(message, this.env).replace(/^Codex reported a blocking error$/, "The agent reported a blocking error"), since };
      const hint = this.retryHint(message, data);
      this.clearsAt = reason === "billing" ? undefined
        : now + (hint ?? (reason === "quota" ? this.quotaTtlMs : RATE_LIMIT_CLEARS_MS));
      this.observedAt = new Date(now);
    }
    return reason;
  }

  /** Clears a quota or rate-limit block whose time has come; true when it cleared. */
  expire(): boolean {
    if (this.blocked && this.clearsAt !== undefined && this.now() >= this.clearsAt) {
      this.blocked = null;
      this.clearsAt = undefined;
      this.observedAt = new Date(this.now());
      return true;
    }
    return false;
  }

  body(): GeminiUsageBody {
    this.expire();
    return {
      source: "gemini", plan: null, observed_at: this.observedAt.toISOString(), windows: this.windows, spend: null,
      tokens: this.prompts ? { input: this.input, output: this.output, total: this.total, period: "session" } : null,
      blocked: this.blocked,
    };
  }
}
