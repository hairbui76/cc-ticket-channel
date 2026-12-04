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
 * The Codex worker's account: TICKET_ACCOUNT, else $CODEX_HOME/auth.json (default ~/.codex):
 * "API key" in API-key mode, otherwise the `email` claim of tokens.id_token. The token is decoded
 * for display only; its signature is not checked and it is never logged or sent.
 */
export function codexAccount(env: Record<string, string | undefined> = process.env): string | undefined {
  if (env.TICKET_ACCOUNT) return accountLabel(env.TICKET_ACCOUNT);
  try {
    const auth: unknown = JSON.parse(readFileSync(join(env.CODEX_HOME || join(homedir(), ".codex"), "auth.json"), "utf8"));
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
