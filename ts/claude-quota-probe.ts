// The plan usage of a Claude worker's own account, asked from the API: a session's stream reports it
// only while a session runs, so an idle worker would show old figures for hours. One small request
// (one output token) returns the 5-hour and 7-day windows in its headers, and to the Fable model also
// the weekly Fable window (claim 7d_oi). An account without Fable credits is refused (429) with no
// windows at all: then a Haiku request reads the general ones, and Fable shows as used up.
// The token goes only into the Authorization header of these requests; nothing here logs it.
import { isObject } from "./auth";
import type { ReportedWindow } from "./gemini-usage";

export const FABLE_WINDOW = { id: "seven_day_fable", label: "7 days · Fable", window_minutes: 10080 } as const;
const CLAIMS = [["5h", "five_hour", "5 hours", 300], ["7d", "seven_day", "7 days", 10080],
  ["7d_oi", FABLE_WINDOW.id, FABLE_WINDOW.label, FABLE_WINDOW.window_minutes]] as const;
const PREFIX = "anthropic-ratelimit-unified-";
const TIMEOUT_MS = 20_000;

export type ProbeOptions = { token: string; intervalMs: number; url: string; model: string; fallback: string };
/** usable: a general request was answered, so no account-wide limit holds now. */
export type ProbeResult = { windows: ReportedWindow[]; usable: boolean };

/** The probe the environment asks for: subscription tokens only (sk-ant-oat...), TICKET_FABLE_PROBE_SECONDS=0 turns it off. */
export function probeOptions(env: Record<string, string | undefined>): ProbeOptions | undefined {
  const token = env.CLAUDE_CODE_OAUTH_TOKEN ?? "";
  const seconds = Number(env.TICKET_FABLE_PROBE_SECONDS || 600);
  if (!Number.isFinite(seconds) || seconds < 0 || seconds > 86400) throw new Error("TICKET_FABLE_PROBE_SECONDS must be 0..86400 seconds");
  if (env.ANTHROPIC_API_KEY || seconds === 0 || !/^sk-ant-oat[\x21-\x7e]+$/.test(token)) return;
  const url = new URL(env.TICKET_FABLE_PROBE_URL || "https://api.anthropic.com/v1/messages");
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new Error("TICKET_FABLE_PROBE_URL must be HTTPS (or HTTP on loopback)");
  return { token, intervalMs: seconds * 1000, url: url.href, model: env.TICKET_FABLE_PROBE_MODEL || "claude-fable-5-2", fallback: "claude-haiku-5-5" };
}

const resetTime = (value: string | null): string | null => {
  const seconds = value === null || value === "" ? NaN : Number(value);
  return Number.isFinite(seconds) && seconds > 0 && seconds < 1e11 ? new Date(seconds * 1000).toISOString() : null;
};

/** The windows a response's headers name; a rejected one reads 100%, whatever its utilization says. */
export function headerWindows(headers: Headers): ReportedWindow[] {
  const windows: ReportedWindow[] = [];
  for (const [claim, id, label, window_minutes] of CLAIMS) {
    const raw = headers.get(`${PREFIX}${claim}-utilization`);
    const used = raw === null || raw === "" ? NaN : Number(raw);
    if (!Number.isFinite(used)) continue;
    const rejected = headers.get(`${PREFIX}${claim}-status`) === "rejected";
    windows.push({ id, label, window_minutes, resets_at: resetTime(headers.get(`${PREFIX}${claim}-reset`)),
      used_percent: rejected ? 100 : Math.min(100, Math.max(0, Math.round(used * 10000) / 100)) });
  }
  return windows;
}

async function ask({ token, url }: ProbeOptions, model: string, signal: AbortSignal | undefined, fetcher: typeof fetch) {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const response = await fetcher(url, { method: "POST", redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { authorization: `Bearer ${token}`, "anthropic-version": "2023-06-01", "anthropic-beta": "oauth-2025-04-20", "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: 1, system: "You are Claude Code, Anthropic's official CLI for Claude.",
      messages: [{ role: "user", content: "hi" }] }) });
  const body: unknown = await response.json().catch(() => null);
  const details = isObject(body) && isObject(body.error) && isObject(body.error.details) ? body.error.details : undefined;
  return { status: response.status, headers: response.headers, windows: headerWindows(response.headers), creditsRequired: details?.error_code === "credits_required" };
}

/** Ask once. Throws an Error with a loggable message (never the token) when the account's usage cannot be read. */
export async function probeClaudeQuota(options: ProbeOptions, signal?: AbortSignal, fetcher: typeof fetch = fetch): Promise<ProbeResult> {
  const general = (windows: ReportedWindow[]) => windows.some(w => w.id !== FABLE_WINDOW.id);
  const usable = (windows: ReportedWindow[]) => windows.every(w => w.id === FABLE_WINDOW.id || w.used_percent < 100);
  const fable = await ask(options, options.model, signal, fetcher);
  if (general(fable.windows)) return { windows: fable.windows, usable: usable(fable.windows) };
  if (fable.status === 401 || fable.status === 403) throw new Error(`the account's login was refused (HTTP ${fable.status})`);
  const other = await ask(options, options.fallback, signal, fetcher);
  if (!general(other.windows)) throw new Error(`no usage in the answer (HTTP ${fable.status}, then ${other.status})`);
  const windows = other.windows.filter(w => w.id !== FABLE_WINDOW.id);
  if (fable.creditsRequired) windows.push({ ...FABLE_WINDOW, used_percent: 100, resets_at: resetTime(fable.headers.get(`${PREFIX}reset`)) });
  return { windows, usable: other.status === 200 && usable(windows) };
}
