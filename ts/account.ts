// The X-Ticket-Account header: a display label for the account a client is signed in with, sent on
// WebSocket upgrades only. It is never a token or key.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isObject } from "./auth";

/** Header values stay ASCII, so a label is 1..200 printable ASCII characters or nothing. */
export function accountLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const text = value.trim();
  return /^[\x20-\x7e]{1,200}$/.test(text) ? text : undefined;
}

/**
 * The first line of $TICKET_ACCOUNT_FILE (default ~/.ticket-channel/<actor>.account), if it is a
 * valid label. The shared ~/.ticket-channel/account belongs to the Claude watcher and is never read
 * here. A missing file is skipped quietly; an unreadable or invalid one is skipped with a warning
 * that does not repeat its contents.
 */
export function fileAccount(env: Record<string, string | undefined>, actor: string, warn: (message: string) => void): string | undefined {
  const path = env.TICKET_ACCOUNT_FILE || join(homedir(), ".ticket-channel", `${actor}.account`);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") warn(`Cannot read ${path} (${code ?? "error"}); ignoring it`);
    return;
  }
  const label = accountLabel(text.split(/\r?\n/)[0]);
  if (!label) warn(`${path} does not start with 1..200 printable ASCII characters; ignoring it`);
  return label;
}

/** The Codex login and state directory this worker uses: $CODEX_HOME, which two accounts on one machine must set. */
export const codexHome = (env: Record<string, string | undefined> = process.env): string => env.CODEX_HOME ?? join(homedir(), ".codex");

/**
 * The Codex worker's account: TICKET_ACCOUNT, else the account file (see fileAccount), else
 * $CODEX_HOME/auth.json (default ~/.codex):
 * "API key" in API-key mode, otherwise the `email` claim of tokens.id_token. The token is decoded
 * for display only; its signature is not checked and it is never logged or sent.
 */
export function codexAccount(actor: string, env: Record<string, string | undefined> = process.env,
  warn: (message: string) => void = () => {}): string | undefined {
  if (env.TICKET_ACCOUNT) return accountLabel(env.TICKET_ACCOUNT);
  const fromFile = fileAccount(env, actor, warn);
  if (fromFile) return fromFile;
  try {
    const auth: unknown = JSON.parse(readFileSync(join(codexHome(env), "auth.json"), "utf8"));
    if (!isObject(auth)) return;
    const tokens = isObject(auth.tokens) ? auth.tokens : undefined;
    if (auth.auth_mode === "apikey" || (!tokens && (auth.OPENAI_API_KEY || env.OPENAI_API_KEY))) return "API key";
    const idToken = tokens?.id_token;
    if (typeof idToken !== "string") return;
    const claims: unknown = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8"));
    return isObject(claims) ? accountLabel(claims.email) : undefined;
  } catch {
    return;
  }
}
