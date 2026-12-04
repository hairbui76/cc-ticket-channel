// Copy of describeError from core.ts (g13-shutlog); core.ts keeps its own for now. No imports, so any module can use it.

/**
 * One log line for a caught error: its class (the constructor's name: a RequestError subclass such
 * as WriteQueueClosed has name "Error"), a Postgres code when it has one, and its message on one
 * line, capped, with what could hold a secret redacted: the user info of a URL (a connection
 * string's password), key=value secrets, Bearer values and long token-like strings.
 */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return "Unknown error";
  const ctor = (error as { constructor?: { name?: unknown } }).constructor?.name;
  const name = typeof ctor === "string" && ctor && ctor !== "Error" ? ctor : error.name || "Error";
  const code = (error as { code?: unknown }).code;
  const message = String(error.message ?? "")
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]*@/gi, "$1[redacted]@")
    .replace(/\bBearer\s+[^\s,;)"']+/gi, "Bearer [redacted]")
    .replace(/\b(password|passwd|pwd|token|secret|api[_-]?key|access[_-]?token|authorization)(\s*[=:]\s*)(?!Bearer \[redacted\])("[^"]*"|'[^']*'|[^\s,;&)]+)/gi, "$1$2[redacted]")
    .replace(/\b[A-Za-z0-9+/_-]{32,}={0,2}/g, "[redacted]")
    .replace(/\s+/g, " ").trim();
  const text = message.length > 300 ? message.slice(0, 300) + "..." : message;
  return `${name}${typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? ` ${code}` : ""}${text ? `: ${text}` : ""}`;
}
