// Antigravity CLI side commands for the ACP agent worker: `agy usage` (the account's quota windows)
// and `agy models` (a fallback model list when ACP advertises none). The parsers are pure and never
// throw; the runner starts a program without a shell, with a timeout and an output cap.
import { spawn } from "node:child_process";
import { isObject } from "./auth";
import { registerSpawn } from "./proc-tree";
import { tokenCount, type TokenCounts } from "./token-queue";

/**
 * The agy 1.5.24 session/prompt result. Input excludes cache reads and writes.
 * The staged total equals input + output + cache reads. We treat thoughtTokens as
 * already included in outputTokens and report it only as informational reasoning.
 */
export function acpPromptTokenCounts(usage: unknown): TokenCounts | undefined {
  if (!isObject(usage)) return;
  const counts = {
    input: tokenCount(usage.inputTokens), cached_input: tokenCount(usage.cachedReadTokens),
    cache_creation: tokenCount(usage.cachedWriteTokens), output: tokenCount(usage.outputTokens),
    reasoning: tokenCount(usage.thoughtTokens),
  };
  const total = tokenCount(usage.totalTokens);
  if (total === null && Object.values(counts).every(value => value === null)) return;
  return { ...counts, ...(total === null ? {} : { source_total: total }) };
}

export type ModelFamily = "gemini" | "other";
export type AgentWindow = {
  id: string; label: string; used_percent: number; resets_at: string | null; window_minutes: number;
  /** Set by withLimiting: false on the family the worker does not use now. */
  limiting?: boolean;
  family: ModelFamily;
};

const FAMILIES: Record<ModelFamily, { prefix: string; label: string }> = {
  gemini: { prefix: "gemini", label: "Gemini" },
  other: { prefix: "other", label: "Claude/GPT" },
};
const WINDOWS = {
  five_hour: { minutes: 300, label: "5 hours" },
  weekly: { minutes: 10080, label: "weekly" },
} as const;

/**
 * Parse `agy usage` (agy 1.5.24): tab-separated rows of group, window, REMAINING percent and reset
 * time in ISO UTC, for example
 *   Gemini Models<TAB>Five Hour Limit Remaining<TAB>100%<TAB>2026-12-04T15:11:02Z
 * A group containing "gemini" is the gemini family, any other group "other"; the window is
 * "five hour" or "weekly" (case-insensitive). used_percent = 100 - remaining (clamped); an epoch or
 * unparseable reset time is null. Unknown rows are skipped; at most one window per id is kept.
 */
export function parseAgyUsage(text: string): AgentWindow[] {
  const windows = new Map<string, AgentWindow>();
  for (const raw of text.split(/\r?\n/)) {
    const cells = raw.split("\t").map(cell => cell.trim());
    if (cells.length < 3) continue;
    const [group, window, remainingText, resetText] = cells;
    const kind = /five[\s_-]*hours?/i.test(window) ? "five_hour" : /weekly|seven[\s_-]*days?/i.test(window) ? "weekly" : undefined;
    const match = /^(-?\d+(?:\.\d+)?)\s*%?$/.exec(remainingText);
    if (!kind || !match || !group) continue;
    const family: ModelFamily = /gemini/i.test(group) ? "gemini" : "other";
    const id = `${FAMILIES[family].prefix}_${kind}`;
    if (windows.has(id)) continue;
    const remaining = Number(match[1]);
    if (!Number.isFinite(remaining)) continue;
    windows.set(id, {
      id, family,
      label: `${FAMILIES[family].label} · ${WINDOWS[kind].label}`.slice(0, 40),
      used_percent: Math.min(100, Math.max(0, Math.round((100 - remaining) * 100) / 100)),
      resets_at: resetTime(resetText),
      window_minutes: WINDOWS[kind].minutes,
    });
  }
  return [...windows.values()];
}

/** An ISO time after 2000, normalized to UTC seconds; the epoch, a missing or an odd value is null. */
function resetTime(text: string | undefined): string | null {
  if (!text || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(text)) return null;
  const ms = Date.parse(text);
  if (!Number.isFinite(ms) || ms < Date.parse("2000-01-01T00:00:00Z")) return null;
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** The family of a model: an ID or label with "gemini" is gemini, any other model is other; unknown (null) is gemini. */
export function familyOf(model: string | null | undefined, label?: string | null): ModelFamily {
  if (!model && !label) return "gemini";
  return /gemini/i.test(`${model ?? ""} ${label ?? ""}`) ? "gemini" : "other";
}

/** The windows as a usage report sends them: limiting false on the family not in use (and no family field). */
export function withLimiting(windows: AgentWindow[], family: ModelFamily) {
  return windows.slice(0, 4).map(({ family: own, ...window }) => ({ ...window, limiting: own === family }));
}

/**
 * Parse a model list (`agy models`, format unverified): one model per line, either tab-separated
 * "id<TAB>label..." or "id  label" / "id - label", with an optional leading "*", "-", ">" or "•"
 * marker. A line marked with "*" or "(current)"/"(default)" is the current model. Headers (a line
 * ending with ":"), blank lines and lines whose first word is not ID-like are skipped.
 */
export function parseModelList(text: string): { models: { id: string; label: string }[]; current: string | null } {
  const models: { id: string; label: string }[] = [];
  let current: string | null = null;
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.endsWith(":")) continue;
    const marked = /^\*\s*/.test(line) || /\((current|default|active|selected)\)/i.test(line);
    line = line.replace(/^[*>•-]\s*/, "").replace(/\s*\((current|default|active|selected)\)\s*/i, " ").trim();
    let id: string;
    let label: string;
    if (line.includes("\t")) {
      const cells = line.split("\t").map(cell => cell.trim()).filter(Boolean);
      [id, label] = [cells[0] ?? "", cells[1] ?? cells[0] ?? ""];
    } else {
      const m = /^(\S+)\s*(?:[-–—:|]\s*)?(.*)$/.exec(line);
      [id, label] = [m?.[1] ?? "", (m?.[2] ?? "").trim()];
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,99}$/.test(id) || models.some(m => m.id === id)) continue;
    label = Array.from((label || id).replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim()).slice(0, 100).join("") || id;
    models.push({ id, label });
    if (marked && !current) current = id;
    if (models.length >= 100) break;
  }
  return { models, current };
}

export type CommandResult = { code: number | null; stdout: string; stderr: string; timedOut: boolean; truncated: boolean; error?: string };

/**
 * Run a program without a shell: argv[0] with argv.slice(1). It is killed after `timeoutMs`; output
 * beyond `maxBytes` (stdout and stderr each) is dropped and the program killed. Never throws.
 */
export function runCommand(argv: string[], options: { timeoutMs?: number; maxBytes?: number; env?: Record<string, string | undefined>; cwd?: string } = {}): Promise<CommandResult> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const maxBytes = options.maxBytes ?? 64 * 1024;
  return new Promise(resolve => {
    let stdout = "", stderr = "", timedOut = false, truncated = false, done = false;
    let child: ReturnType<typeof spawn>;
    const detached = process.platform !== "win32";
    try {
      child = spawn(argv[0], argv.slice(1), { cwd: options.cwd, env: options.env ?? process.env, stdio: ["ignore", "pipe", "pipe"], detached });
    } catch (error) {
      resolve({ code: null, stdout: "", stderr: "", timedOut: false, truncated: false, error: error instanceof Error ? error.message : "spawn failed" });
      return;
    }
    // A helper, not a session: a ticket cancel never touches it (ts/proc-tree.ts).
    registerSpawn(child.pid, "helper");
    const killGroup = () => {
      if (detached && child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); return; }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return; }
      }
      try { child.kill("SIGKILL"); } catch { /* already exited */ }
    };
    process.once("exit", killGroup);
    const finish = (result: Partial<CommandResult>) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      process.removeListener("exit", killGroup);
      resolve({ code: null, stdout, stderr, timedOut, truncated, ...result });
    };
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, timeoutMs);
    const collect = (which: "stdout" | "stderr") => (chunk: Buffer) => {
      const current = which === "stdout" ? stdout : stderr;
      if (current.length >= maxBytes) return;
      const next = current + chunk.toString("utf8");
      if (next.length > maxBytes) { truncated = true; killGroup(); }
      if (which === "stdout") stdout = next.slice(0, maxBytes); else stderr = next.slice(0, maxBytes);
    };
    child.stdout!.on("data", collect("stdout"));
    child.stderr!.on("data", collect("stderr"));
    child.on("error", error => finish({ error: error.message }));
    child.on("exit", () => { if (timedOut || truncated) killGroup(); });
    child.on("close", code => finish({ code }));
  });
}

/** Emails and token-like strings out of a warning line (one line, at most 200 characters). */
export function redactLine(text: string): string {
  return Array.from(text
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\bya29\.[A-Za-z0-9._-]+/g, "[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+){0,2}/g, "[redacted]")
    .replace(/\b[A-Za-z0-9+/_-]{32,}={0,2}/g, "[redacted]")
    .replace(/\s+/g, " ").trim()).slice(0, 200).join("");
}

/**
 * Run the usage command and parse it: the windows, or [] with a one-line warning when the command
 * failed, timed out, printed too much, said it is not signed in, or printed nothing parseable.
 */
export async function readAgentUsage(argv: string[], options: Parameters<typeof runCommand>[1] = {}): Promise<{ windows: AgentWindow[]; warning?: string }> {
  const result = await runCommand(argv, options);
  const what = argv.map(a => a.split("/").pop()).slice(0, 2).join(" ");
  if (result.error) return { windows: [], warning: redactLine(`${what} could not start: ${result.error}`) };
  if (result.timedOut) return { windows: [], warning: `${what} timed out` };
  if (result.truncated) return { windows: [], warning: `${what} printed more than expected; ignored` };
  const output = `${result.stdout}\n${result.stderr}`;
  if (/not (signed|logged) in|please (log|sign) in|login required|unauthenticated/i.test(output)) {
    return { windows: [], warning: redactLine(`${what}: not signed in (${output.trim().split(/\r?\n/)[0] ?? ""})`) };
  }
  if (result.code !== 0) return { windows: [], warning: redactLine(`${what} exited ${result.code}: ${(result.stderr || result.stdout).trim().split(/\r?\n/)[0] ?? ""}`) };
  const windows = parseAgyUsage(result.stdout);
  if (!windows.length) return { windows: [], warning: `${what} printed no usage rows we understand` };
  return { windows };
}
