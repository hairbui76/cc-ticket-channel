// Telegram notifications: the Bot API client, the bot token and recipients, pairing by
// long-polling getUpdates, the delivery log and the notifier's settings (spec:
// docs/superpowers/specs/2026-12-04-telegram-notifications-design.md). The notifier (ts/notify.ts)
// decides what to send; this module only delivers it.
//
// The bot token is a secret: it is never returned by the API, logged, written to the delivery
// log or to events. Bot API request URLs contain it, so every error text passes through redact().
import { randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { RequestError, digest, isObject, storableText } from "./auth";
import type { Db, Sql } from "./db";
import { iso } from "./db";
import { WriteQueue } from "./write-queue";

import {
  EVENT_SEVERITIES, LATER_EVENTS, SEVERITIES, SEVERITY_PREFIX, joinNotifySettings, severityRank, splitNotifySettings, type Notice, type NotifySettings,
  type Severity,
} from "./notify";

export type { Notice, NotifySettings };
export type SendResult = { sent: number; failed: number };

export const DEFAULT_API_BASE = "https://api.telegram.org";
/** Per-attempt timeout of ordinary Bot API calls. */
export const CALL_TIMEOUT_MS = 10_000;
/** getUpdates long-poll timeout (seconds, sent to Telegram) and the matching request timeout. */
export const POLL_SECONDS = 25;
const POLL_TIMEOUT_MS = (POLL_SECONDS + 10) * 1000;
export const MAX_ATTEMPTS = 4;
/** Pairing codes expire after this long. */
export const PAIRING_TTL_MS = 10 * 60 * 1000;
/** Delivery log retention. */
export const LOG_KEEP_DAYS = 30;
export const LOG_KEEP_ROWS = 10_000;
export const CONNECTED_TEXT = "Connected to ticket broker";
export const TEST_TEXT = "🔔 Test notification from ticket broker";
const TEXT_MAX = 4096;
const TOKEN_FORMAT = /^\d{3,20}:[A-Za-z0-9_-]{20,100}$/;
const CODE_FORMAT = /^[A-Za-z0-9_-]{1,64}$/;

// ---------------------------------------------------------------- Bot API client

/** A Bot API failure. status is the HTTP status (or Telegram's error_code), 0 for a network error. */
export class TelegramError extends Error {
  constructor(readonly status: number, message: string, readonly attempts: number) { super(message); }
}

export type BotApiOptions = {
  /** Default: $TICKET_TELEGRAM_API (for tests), else https://api.telegram.org. */
  base?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** First retry delay; doubled for each further attempt. */
  backoffMs?: number;
  /** Largest retry_after (429) honoured, in ms. */
  retryAfterCapMs?: number;
  timeoutMs?: number;
};

const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** Replace the token (and any /bot<token>/ URL part) in a text. */
export function redact(text: string, token?: string | null): string {
  let out = text.replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot<redacted>");
  if (token) out = out.split(token).join("<redacted>");
  return out.replace(/\d{3,20}:[A-Za-z0-9_-]{20,100}/g, "<redacted>");
}

/** "••••Ab3x": the last 4 characters only. */
export const tokenHint = (token: string) => "••••" + token.slice(-4);

export class BotApi {
  readonly base: string;
  private readonly fetcher: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly backoffMs: number;
  private readonly retryAfterCapMs: number;
  private readonly timeoutMs: number;
  /** Attempts the last call made (calls on one BotApi are sequential). */
  lastAttempts = 0;

  constructor(private readonly token: string, options: BotApiOptions = {}) {
    this.base = (options.base ?? (process.env.TICKET_TELEGRAM_API?.trim() || DEFAULT_API_BASE)).replace(/\/+$/, "");
    this.fetcher = options.fetch ?? fetch;
    this.sleep = options.sleep ?? defaultSleep;
    this.backoffMs = options.backoffMs ?? 1000;
    this.retryAfterCapMs = options.retryAfterCapMs ?? 30_000;
    this.timeoutMs = options.timeoutMs ?? CALL_TIMEOUT_MS;
  }

  /**
   * Call a Bot API method. Network errors, timeouts, 5xx and 429 (after retry_after, capped) are
   * retried with backoff, up to MAX_ATTEMPTS; other errors are not. Throws TelegramError, whose
   * message never contains the token. `signal` aborts at once (no retry).
   */
  async call<T = any>(method: string, params: Record<string, unknown> = {},
                      options: { timeoutMs?: number; signal?: AbortSignal; attempts?: number } = {}): Promise<T> {
    const attempts = options.attempts ?? MAX_ATTEMPTS;
    let last = new TelegramError(0, "not attempted", 0);
    for (let attempt = 1; attempt <= attempts; attempt++) {
      this.lastAttempts = attempt;
      let wait = this.backoffMs * 2 ** (attempt - 1);
      try {
        const signals = [AbortSignal.timeout(options.timeoutMs ?? this.timeoutMs)];
        if (options.signal) signals.push(options.signal);
        const response = await this.fetcher(`${this.base}/bot${this.token}/${method}`, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(params),
          signal: AbortSignal.any(signals),
        });
        let body: any = null;
        try { body = await response.json(); } catch { /* not JSON: judged by the status */ }
        if (response.ok && body?.ok === true) return body.result as T;
        const status = response.ok ? Number(body?.error_code) || 500 : response.status;
        const description = typeof body?.description === "string" ? body.description : `HTTP ${response.status}`;
        last = new TelegramError(status, redact(`${method}: ${status} ${description}`.slice(0, 300), this.token), attempt);
        if (status === 429) {
          const after = Number(body?.parameters?.retry_after);
          if (Number.isFinite(after) && after > 0) wait = Math.min(after * 1000, this.retryAfterCapMs);
        } else if (status < 500) throw last;
      } catch (error) {
        if (error instanceof TelegramError) throw error;
        if (options.signal?.aborted) throw new TelegramError(0, `${method}: aborted`, attempt);
        const name = error instanceof Error ? error.name : "Error";
        const detail = name === "TimeoutError" ? "timed out" : `network error (${name}${error instanceof Error && error.message ? ": " + error.message : ""})`;
        last = new TelegramError(0, redact(`${method}: ${detail}`.slice(0, 300), this.token), attempt);
      }
      if (attempt < attempts) {
        await this.sleep(wait);
        if (options.signal?.aborted) throw new TelegramError(0, `${method}: aborted`, attempt);
      }
    }
    throw last;
  }

  getMe(): Promise<{ id: number; username: string; first_name?: string; is_bot?: boolean }> {
    return this.call("getMe");
  }

  sendMessage(chatId: number, text: string) {
    return this.call("sendMessage", { chat_id: chatId, text: [...text].slice(0, TEXT_MAX).join(""),
      link_preview_options: { is_disabled: true }, disable_web_page_preview: true });
  }

  getUpdates(offset: number, signal?: AbortSignal): Promise<any[]> {
    return this.call("getUpdates", { offset, timeout: POLL_SECONDS, allowed_updates: ["message"] },
      { timeoutMs: POLL_TIMEOUT_MS, signal, attempts: 1 });
  }
}

// ---------------------------------------------------------------- config file

export type TelegramFileConfig = { token: string; chatIds: number[]; settings: unknown | undefined };

const FILE_KEYS = new Set(["bot_token", "chat_ids", "settings"]);

/**
 * Read --telegram-config: {"bot_token", "chat_ids": [...], "settings"?}. The file holds a secret,
 * so one that its group or others may read (or write) is refused. Throws Error with a message
 * that never contains the token.
 */
export function readTelegramConfig(path: string): TelegramFileConfig {
  const stat = statSync(path);
  if (!stat.isFile()) throw new Error("--telegram-config must name a regular file");
  if (stat.mode & 0o077) throw new Error("--telegram-config is readable or writable by group or others; chmod 600 it");
  let body: unknown;
  try { body = JSON.parse(readFileSync(path, "utf-8")); }
  catch { throw new Error("--telegram-config is not valid JSON"); }
  if (!isObject(body)) throw new Error("--telegram-config must hold a JSON object");
  const unknown = Object.keys(body).filter(key => !FILE_KEYS.has(key));
  if (unknown.length) throw new Error(`--telegram-config has unknown keys: ${unknown.join(", ")}`);
  if (typeof body.bot_token !== "string" || !TOKEN_FORMAT.test(body.bot_token.trim())) {
    throw new Error("--telegram-config: bot_token must be a Telegram bot token (from @BotFather)");
  }
  const raw = body.chat_ids ?? [];
  if (!Array.isArray(raw) || raw.length > 100) throw new Error("--telegram-config: chat_ids must be an array of chat IDs");
  const chatIds = raw.map(value => {
    const id = typeof value === "string" && /^-?\d{1,16}$/.test(value.trim()) ? Number(value.trim()) : value;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id === 0) {
      throw new Error("--telegram-config: chat_ids must be integer chat IDs");
    }
    return id;
  });
  return { token: body.bot_token.trim(), chatIds: [...new Set(chatIds)], settings: body.settings };
}

// ---------------------------------------------------------------- the service

/** min_severity: the lowest severity this chat receives (default info: everything). */
export type Recipient = { id: number; title: string; chat_type: string; source: "dashboard" | "file"; added_at: string; min_severity: Severity };
export type Pairing = { url: string; group_url: string; expires_at: string };
function parseSeverity(value: unknown, field: string): Severity {
  if (typeof value !== "string" || !(SEVERITIES as readonly string[]).includes(value)) {
    throw new RequestError(400, `${field} must be one of ${SEVERITIES.join(", ")}`);
  }
  return value as Severity;
}

export type NotificationsView = {
  telegram: {
    configured: boolean; bot_username: string | null; token_hint: string | null;
    source: "dashboard" | "file" | null; polling: boolean; last_error: string | null;
  };
  recipients: Recipient[];
  /** The severities each event's notices carry (settings.severities switches them on and off). */
  event_severities: typeof EVENT_SEVERITIES;
  settings: NotifySettings;
  /** "file" when --telegram-config sets them (read-only), else "dashboard". */
  settings_source: "dashboard" | "file";
  pairing: Pairing | null;
};
export type LogEntry = { at: string; event: string; key: string; recipient_id: number | null; ok: boolean; attempts: number; error: string | null };

export type TelegramOptions = {
  /** --telegram-config, already read. Its token, recipients and settings are read-only. */
  file?: TelegramFileConfig | null;
  /** The broker's --public-url (an origin), for the dashboard link of the test notice. */
  publicUrl?: string | null;
  /** The broker passes normalizeNotifySettings (ts/notify.ts); it throws Error for a 400. Default: a JSON-object check. */
  normalizeSettings?: (input: unknown) => NotifySettings;
  api?: BotApiOptions;
  now?: () => number;
  /** Delay after a failed getUpdates (409 waits 6x longer). */
  pollRetryMs?: number;
  log?: (line: string) => void;
  /** The broker's write queue: every write here is one job of it. Default: a queue of its own (tests). */
  queue?: WriteQueue;
};

function defaultNormalize(input: unknown): NotifySettings {
  if (!isObject(input)) throw new Error("settings must be a JSON object");
  return input as NotifySettings;
}

type Bot = { token: string; bot_id: number | null; bot_username: string | null; source: "dashboard" | "file" };

/** Recipient title from a Telegram chat: its title, @username or first name. */
export function chatTitle(chat: any): string {
  const raw = typeof chat?.title === "string" && chat.title ? chat.title
    : typeof chat?.username === "string" && chat.username ? "@" + chat.username
    : typeof chat?.first_name === "string" && chat.first_name ? chat.first_name : `chat ${chat?.id}`;
  const clean = [...raw.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim()].slice(0, 128).join("");
  return clean && storableText(clean) ? clean : `chat ${chat?.id}`;
}

/** The pairing code in "/start CODE", "/start@Bot CODE" or "/start CODE@Bot", if any (and if addressed to this bot). */
export function startCode(text: unknown, botUsername: string | null): string | null {
  if (typeof text !== "string") return null;
  const m = /^\/start(?:@([A-Za-z0-9_]{1,64}))?[ \t]+([A-Za-z0-9_-]{1,64})(?:@([A-Za-z0-9_]{1,64}))?\s*$/.exec(text.trim());
  if (!m) return null;
  for (const mention of [m[1], m[3]]) {
    if (mention && (!botUsername || mention.toLowerCase() !== botUsername.toLowerCase())) return null;
  }
  return CODE_FORMAT.test(m[2]) ? m[2] : null;
}

export class TelegramService {
  private readonly normalize: (input: unknown) => NotifySettings;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly pollRetryMs: number;
  private readonly file: TelegramFileConfig | null;
  private readonly fileSettings: NotifySettings | undefined;
  /** The file's bot after getMe (the dashboard's bot lives in telegram_bot). */
  private fileBot: { bot_id: number | null; bot_username: string | null } = { bot_id: null, bot_username: null };
  private lastError: string | null = null;
  private lastErrorFromPolling = false;
  /** The current code in clear, for GET /api/notifications (only its digest is stored). */
  private pairing: { code: string; expires: number; botUsername: string } | null = null;
  private pollLoop: Promise<void> | null = null;
  private pollAbort: AbortController | null = null;
  private pollWake: (() => void) | null = null;
  private stopped = false;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;

  private readonly queue: WriteQueue;

  constructor(private readonly sql: Sql, private readonly options: TelegramOptions = {}) {
    this.queue = options.queue ?? new WriteQueue(sql);
    this.normalize = options.normalizeSettings ?? defaultNormalize;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (line => console.error(line));
    this.pollRetryMs = options.pollRetryMs ?? 5000;
    this.file = options.file ?? null;
    // Invalid file settings stop the broker at start, like any other bad option.
    this.fileSettings = this.file?.settings === undefined ? undefined : this.normalize(this.file.settings);
  }

  private api(token: string) { return new BotApi(token, this.options.api); }

  /** One write as one job of the write queue. Never wraps a Telegram HTTP call (no network I/O in a job). */
  private write<T>(label: string, job: (tx: Db) => Promise<T>): Promise<T> {
    return this.queue.run(label, "telegram", job);
  }

  private setError(message: string, fromPolling = false) {
    this.lastError = redact(message, this.file?.token);
    this.lastErrorFromPolling = fromPolling;
  }

  /** Sync the file's recipients, validate the file's token, prune, and poll if a code is active. */
  async start() {
    if (this.file) {
      // Goal 11's parser refuses unknown events, so a rolled-back broker would not start with this file.
      const later = this.fileLaterEvents();
      if (later.length) {
        this.log(`Telegram: WARNING: --telegram-config contains Goal 12 events ${later.join(", ")}; remove them before rolling back to Goal 11`);
      }
      await this.write("telegram_file_sync", async tx => {
        await tx`DELETE FROM telegram_recipients WHERE source='file' AND NOT (chat_id = ANY(${this.file!.chatIds}))`;
        for (const chatId of this.file!.chatIds) {
          await tx`INSERT INTO telegram_recipients(chat_id,title,chat_type,source)
            VALUES (${chatId},${`chat ${chatId}`},${chatId > 0 ? "private" : "group"},'file')
            ON CONFLICT (chat_id) DO UPDATE SET source='file'`;
        }
      });
      // getMe must not hold up the broker's start; a failure is logged and kept in last_error.
      void this.validateFileToken();
    }
    await this.prune().catch(() => this.log("Telegram: pruning the delivery log failed"));
    this.pruneTimer = setInterval(() => this.prune().catch(() => this.log("Telegram: pruning the delivery log failed")), 60 * 60 * 1000);
    this.pruneTimer.unref?.();
    await this.ensurePolling();
  }

  /** The events added after Goal 11 (LATER_EVENTS) that the file's settings name. */
  private fileLaterEvents(): string[] {
    const settings = this.file?.settings;
    const events = isObject(settings) && isObject(settings.events) ? settings.events : {};
    return LATER_EVENTS.filter(name => Object.hasOwn(events, name));
  }

  async stop() {
    this.stopped = true;
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    this.pollAbort?.abort();
    this.pollWake?.();
    await this.pollLoop?.catch(() => {});
  }

  private async validateFileToken() {
    if (!this.file) return;
    try {
      const me = await this.api(this.file.token).getMe();
      this.fileBot = { bot_id: Number(me.id), bot_username: String(me.username) };
      if (!this.lastErrorFromPolling) this.lastError = null;
    } catch (error) {
      const message = error instanceof TelegramError && (error.status === 401 || error.status === 404)
        ? "token rejected" : `getMe failed: ${error instanceof Error ? error.message : "unknown error"}`;
      this.setError(message);
      this.log(`Telegram: --telegram-config ${redact(message, this.file.token)}`);
    }
  }

  /** The bot in use: the file's, else the dashboard's. */
  private async bot(): Promise<Bot | null> {
    if (this.file) return { token: this.file.token, ...this.fileBot, source: "file" };
    const [row] = await this.sql`SELECT token, bot_id, bot_username FROM telegram_bot`;
    return row ? { token: row.token, bot_id: Number(row.bot_id), bot_username: row.bot_username, source: "dashboard" } : null;
  }

  // ---------- settings ----------

  async settings(): Promise<NotifySettings> {
    if (this.fileSettings) return this.fileSettings;
    const [row] = await this.sql`SELECT settings, extra_events FROM notify_settings`;
    if (row) {
      try { return this.normalize(joinNotifySettings(row.settings, row.extra_events)); }
      catch { this.log("Telegram: stored notification settings are invalid; using the defaults"); }
    }
    return this.normalize({});
  }

  async putSettings(input: unknown): Promise<NotifySettings> {
    if (this.fileSettings) throw new RequestError(409, "Notification settings come from --telegram-config");
    let settings: NotifySettings;
    try { settings = this.normalize(input); }
    catch (error) { throw new RequestError(400, error instanceof Error ? error.message : "Invalid settings"); }
    // The settings column keeps Goal 11's shape (a rollback reads it); the later events go to extra_events.
    const stored = splitNotifySettings(settings);
    await this.write("telegram_settings", tx => tx`INSERT INTO notify_settings(singleton,settings,extra_events,updated_at)
      VALUES (true,${stored.settings},${stored.extra_events},now())
      ON CONFLICT (singleton) DO UPDATE SET settings=EXCLUDED.settings, extra_events=EXCLUDED.extra_events, updated_at=now()`);
    return settings;
  }

  // ---------- the dashboard's view and changes ----------

  async view(): Promise<NotificationsView> {
    const bot = await this.bot();
    const rows = await this.sql`SELECT id, title, chat_type, source, added_at, min_severity FROM telegram_recipients ORDER BY id`;
    const pairing = this.pairing && this.pairing.expires > this.now() ? this.pairing : null;
    return {
      telegram: {
        configured: !!bot, bot_username: bot?.bot_username ?? null, token_hint: bot ? tokenHint(bot.token) : null,
        source: bot?.source ?? null, polling: this.pollLoop !== null, last_error: this.lastError,
      },
      recipients: rows.map((r: any) => ({ id: Number(r.id), title: r.title, chat_type: r.chat_type, source: r.source,
        added_at: iso(r.added_at)!, min_severity: r.min_severity })),
      event_severities: EVENT_SEVERITIES,
      settings: await this.settings(),
      settings_source: this.fileSettings ? "file" : "dashboard",
      pairing: pairing ? this.pairingLinks(pairing) : null,
    };
  }

  private pairingLinks(p: { code: string; expires: number; botUsername: string }): Pairing {
    const bot = encodeURIComponent(p.botUsername);
    return { url: `https://t.me/${bot}?start=${p.code}`, group_url: `https://t.me/${bot}?startgroup=${p.code}`,
      expires_at: new Date(p.expires).toISOString() };
  }

  /** PUT /api/notifications/token: check it with getMe, then store it. */
  async setToken(value: unknown): Promise<NotificationsView> {
    if (this.file) throw new RequestError(409, "The bot token comes from --telegram-config");
    const token = typeof value === "string" ? value.trim() : "";
    if (!TOKEN_FORMAT.test(token)) throw new RequestError(400, "That is not a Telegram bot token (it looks like 123456:ABC-...)");
    let me: { id: number; username: string };
    try { me = await this.api(token).getMe(); }
    catch (error) {
      if (error instanceof TelegramError && error.status !== 0 && error.status < 500 && error.status !== 429) {
        throw new RequestError(400, "Telegram rejected this token");
      }
      throw new RequestError(502, `Could not check the token with Telegram: ${error instanceof Error ? redact(error.message, token) : "unknown error"}`);
    }
    if (!me || !Number.isSafeInteger(Number(me.id)) || typeof me.username !== "string") {
      throw new RequestError(502, "Telegram's getMe answer was not understood");
    }
    // getMe (above) ran before the job: no network I/O inside it.
    await this.write("telegram_set_token", async tx => {
      const [old] = await tx`SELECT bot_id FROM telegram_bot`;
      // Another bot cannot write to the old bot's chats, and its update offsets differ.
      if (old && Number(old.bot_id) !== Number(me.id)) {
        await tx`DELETE FROM telegram_recipients WHERE source='dashboard'`;
        await tx`DELETE FROM telegram_pairing`;
      }
      await tx`INSERT INTO telegram_bot(singleton,token,bot_id,bot_username,update_offset,updated_at)
        VALUES (true,${token},${Number(me.id)},${me.username},0,now())
        ON CONFLICT (singleton) DO UPDATE SET token=EXCLUDED.token, bot_id=EXCLUDED.bot_id,
          bot_username=EXCLUDED.bot_username, updated_at=now(),
          update_offset=CASE WHEN telegram_bot.bot_id=EXCLUDED.bot_id THEN telegram_bot.update_offset ELSE 0 END`;
    });
    if (this.pairing && this.pairing.botUsername !== me.username) this.pairing = null;
    this.lastError = null;
    this.lastErrorFromPolling = false;
    return this.view();
  }

  /** DELETE /api/notifications/token: forget the token, the dashboard's recipients and the pairing codes. */
  async deleteToken(): Promise<NotificationsView> {
    if (this.file) throw new RequestError(409, "The bot token comes from --telegram-config");
    await this.write("telegram_delete_token", async tx => {
      await tx`DELETE FROM telegram_bot`;
      await tx`DELETE FROM telegram_recipients WHERE source='dashboard'`;
      await tx`DELETE FROM telegram_pairing`;
    });
    this.pairing = null;
    this.lastError = null;
    this.pollAbort?.abort();
    this.pollWake?.();
    await this.pollLoop?.catch(() => {});
    return this.view();
  }

  /** POST /api/notifications/pairing: a new single-use code (10 minutes); the previous one stops working. */
  async createPairing(): Promise<Pairing> {
    let bot = await this.bot();
    if (bot?.source === "file" && !bot.bot_username) { await this.validateFileToken(); bot = await this.bot(); }
    if (!bot) throw new RequestError(409, "Set the bot token first");
    if (!bot.bot_username) throw new RequestError(409, "The bot token has not been checked with Telegram yet");
    const code = randomBytes(18).toString("base64url");
    const expires = this.now() + PAIRING_TTL_MS;
    await this.write("telegram_create_pairing", async tx => {
      await tx`DELETE FROM telegram_pairing WHERE used_at IS NULL OR created_at < now() - interval '1 day'`;
      await tx`INSERT INTO telegram_pairing(code_digest,expires_at) VALUES (${digest(code)},${new Date(expires)})`;
    });
    this.pairing = { code, expires, botUsername: bot.bot_username };
    await this.ensurePolling();
    return this.pairingLinks(this.pairing);
  }

  async removeRecipient(id: number): Promise<{ ok: true }> {
    await this.write("telegram_remove_recipient", async tx => {
      const [row] = await tx`SELECT source FROM telegram_recipients WHERE id=${id}`;
      if (!row) throw new RequestError(404, "Recipient not found");
      if (row.source === "file") throw new RequestError(409, "This recipient comes from --telegram-config");
      await tx`DELETE FROM telegram_recipients WHERE id=${id} AND source='dashboard'`;
    });
    return { ok: true };
  }

  /**
   * PUT /api/notifications/recipients/:id {min_severity}: the lowest severity the chat receives.
   * Allowed for file recipients too: it is a dashboard preference, not part of the file.
   */
  async setRecipient(id: number, body: unknown): Promise<Recipient> {
    if (!isObject(body)) throw new RequestError(400, "Expected a JSON object");
    const unknown = Object.keys(body).filter(key => key !== "min_severity");
    if (unknown.length) throw new RequestError(400, `Unknown field: ${unknown[0].slice(0, 40)}`);
    const min = parseSeverity(body.min_severity, "min_severity");
    const [row] = await this.write("telegram_set_recipient", tx => tx`UPDATE telegram_recipients SET min_severity=${min} WHERE id=${id}
      RETURNING id, title, chat_type, source, added_at, min_severity`);
    if (!row) throw new RequestError(404, "Recipient not found");
    return { id: Number(row.id), title: row.title, chat_type: row.chat_type, source: row.source, added_at: iso(row.added_at)!, min_severity: row.min_severity };
  }

  /**
   * POST /api/notifications/test {severity?}: one test notice with that severity's prefix (default
   * info). It goes to the recipients whose minimum it meets and ignores the severity master
   * switches. It waits for the sends (the only send on a request path).
   */
  async test(severity: unknown = undefined): Promise<SendResult> {
    const level = severity === undefined || severity === null ? "info" : parseSeverity(severity, "severity");
    if (!(await this.bot())) throw new RequestError(409, "Set the bot token first");
    const link = this.options.publicUrl ? `\n${this.options.publicUrl}/dashboard/` : "";
    return this.sendNotice({ key: `test:${this.now()}`, event: "test", severity: level, text: SEVERITY_PREFIX[level] + TEST_TEXT + link });
  }

  async deliveryLog(limit: number): Promise<LogEntry[]> {
    const rows = await this.sql`SELECT * FROM notify_log ORDER BY id DESC LIMIT ${limit}`;
    return rows.map((r: any) => ({ at: iso(r.at)!, event: r.event, key: r.key,
      recipient_id: r.recipient_id === null ? null : Number(r.recipient_id), ok: r.ok, attempts: r.attempts, error: r.error ?? null }));
  }

  // ---------- delivery ----------

  /**
   * Send a notice to every recipient (with retries) and log each attempt's outcome. Never throws:
   * nothing is sent (0/0) without a token or recipients.
   */
  async sendNotice(notice: Notice): Promise<SendResult> {
    const result: SendResult = { sent: 0, failed: 0 };
    try {
      const bot = await this.bot();
      if (!bot) return result;
      const api = this.api(bot.token);
      // Only the chats whose minimum this notice meets (a notice without a severity counts as info).
      const level = (SEVERITIES as readonly string[]).includes(notice.severity) ? notice.severity : "info";
      const recipients = (await this.sql`SELECT id, chat_id, title, min_severity FROM telegram_recipients ORDER BY id`)
        .filter((r: any) => severityRank(level) >= severityRank(r.min_severity as Severity));
      const key = [...String(notice.key)].slice(0, 200).join("");
      const event = [...String(notice.event)].slice(0, 40).join("");
      for (const r of recipients) {
        let ok = false, attempts = 0, error: string | null = null;
        try {
          await api.sendMessage(Number(r.chat_id), String(notice.text));
          ok = true;
          attempts = api.lastAttempts;
          result.sent++;
        } catch (e) {
          result.failed++;
          attempts = e instanceof TelegramError ? e.attempts : 1;
          error = redact(e instanceof Error ? e.message : "unknown error", bot.token).slice(0, 300);
          if (e instanceof TelegramError && e.status === 403) this.setError(`Chat "${r.title}" blocked the bot or removed it (403)`);
          else if (e instanceof TelegramError && e.status === 401) this.setError("token rejected");
          else this.setError(`Sending failed: ${error}`);
        }
        // Only the log row is a queue job; the send above ran outside any job.
        await this.write("notify_log", tx => tx`INSERT INTO notify_log(event,key,recipient_id,ok,attempts,error)
          VALUES (${event},${key},${Number(r.id)},${ok},${attempts},${error})`)
          .catch(() => this.log("Telegram: writing the delivery log failed"));
      }
      if (result.sent > 0 && result.failed === 0 && !this.lastErrorFromPolling) this.lastError = null;
    } catch (error) {
      this.log(`Telegram: sending a notice failed (${error instanceof Error ? error.name : "unknown error"})`);
    }
    return result;
  }

  /** Each key's last successful send at or after `sinceMs` (epoch ms), from the delivery log. */
  async recentKeys(sinceMs: number): Promise<Map<string, number>> {
    const rows = await this.sql`SELECT key, max(at) AS at FROM notify_log WHERE ok AND at >= ${new Date(sinceMs)} GROUP BY key`;
    return new Map(rows.map((r: any) => [r.key as string, (r.at as Date).getTime()]));
  }

  async prune() {
    await this.write("telegram_prune", async tx => {
      await tx`DELETE FROM notify_log WHERE at < now() - make_interval(days => ${LOG_KEEP_DAYS})`;
      await tx`DELETE FROM notify_log WHERE id <= (SELECT id FROM notify_log ORDER BY id DESC OFFSET ${LOG_KEEP_ROWS} LIMIT 1)`;
      await tx`DELETE FROM telegram_pairing WHERE expires_at < now() - interval '1 day'`;
    });
  }

  // ---------- pairing by long polling ----------

  /** Whether an unused, unexpired code exists. */
  private async codeActive(): Promise<boolean> {
    const [row] = await this.sql`SELECT 1 FROM telegram_pairing WHERE used_at IS NULL AND expires_at > ${new Date(this.now())} LIMIT 1`;
    return !!row;
  }

  /** Poll getUpdates while a pairing code is active (no polling otherwise, no webhook). */
  async ensurePolling() {
    if (this.stopped || this.pollLoop || !(await this.codeActive())) return;
    if (this.pollLoop) return; // started while codeActive() ran
    const abort = new AbortController();
    this.pollAbort = abort;
    this.pollLoop = this.poll(abort.signal).finally(() => {
      this.pollLoop = null;
      if (this.pollAbort === abort) this.pollAbort = null;
    });
  }

  private pause(ms: number, signal: AbortSignal) {
    return new Promise<void>(resolve => {
      const timer = setTimeout(done, ms);
      function done() { clearTimeout(timer); resolve(); }
      this.pollWake = done;
      signal.addEventListener("abort", done, { once: true });
    });
  }

  private async poll(signal: AbortSignal) {
    while (!this.stopped && !signal.aborted) {
      try {
        if (!(await this.codeActive())) return;
        const bot = await this.bot();
        if (!bot) return;
        const [row] = this.file ? [] : await this.sql`SELECT update_offset FROM telegram_bot`;
        const offset = this.file ? this.fileOffset : Number(row?.update_offset ?? 0);
        const updates = await this.api(bot.token).getUpdates(offset, signal);
        if (this.lastErrorFromPolling) { this.lastError = null; this.lastErrorFromPolling = false; }
        let next = offset;
        for (const update of Array.isArray(updates) ? updates : []) {
          const id = Number(update?.update_id);
          if (Number.isSafeInteger(id)) next = Math.max(next, id + 1);
          await this.handleUpdate(bot, update).catch(() => this.log("Telegram: handling an update failed"));
        }
        if (next !== offset) {
          if (this.file) this.fileOffset = next;
          else await this.write("telegram_update_offset", tx => tx`UPDATE telegram_bot SET update_offset=${next} WHERE update_offset < ${next}`);
        }
      } catch (error) {
        if (signal.aborted || this.stopped) return;
        if (error instanceof TelegramError && (error.status === 401 || error.status === 404)) {
          this.setError("token rejected", true);
          this.log("Telegram: the bot token was rejected; pairing stopped");
          return;
        }
        if (error instanceof TelegramError && error.status === 409) {
          this.setError("Telegram returned 409 Conflict: another program reads this bot's updates or a webhook is set; "
            + "stop it or delete the webhook. Retrying.", true);
          await this.pause(this.pollRetryMs * 6, signal);
        } else {
          this.setError(`Pairing: ${error instanceof Error ? error.message : "getUpdates failed"}`, true);
          await this.pause(this.pollRetryMs, signal);
        }
      }
    }
  }

  /** Update offset for the file's bot (it has no telegram_bot row). */
  private fileOffset = 0;

  private async handleUpdate(bot: Bot, update: any) {
    const message = update?.message;
    const chat = message?.chat;
    const code = startCode(message?.text, bot.bot_username);
    if (!code || !chat || !Number.isSafeInteger(chat.id) || chat.id === 0) return;
    const title = chatTitle(chat);
    const type = typeof chat.type === "string" && /^[a-z_]{1,20}$/.test(chat.type) ? chat.type : "unknown";
    const paired = await this.write("telegram_pairing", async tx => {
      const [row] = await tx`UPDATE telegram_pairing SET used_at=${new Date(this.now())}
        WHERE code_digest=${digest(code)} AND used_at IS NULL AND expires_at > ${new Date(this.now())} RETURNING code_digest`;
      if (!row) return false;
      await tx`INSERT INTO telegram_recipients(chat_id,title,chat_type,source) VALUES (${chat.id},${title},${type},'dashboard')
        ON CONFLICT (chat_id) DO UPDATE SET title=EXCLUDED.title, chat_type=EXCLUDED.chat_type`;
      return true;
    });
    if (!paired) return;
    if (this.pairing && digest(this.pairing.code) === digest(code)) this.pairing = null;
    await this.api(bot.token).sendMessage(chat.id, CONNECTED_TEXT)
      .catch(error => this.log(`Telegram: the connected reply failed: ${redact(error instanceof Error ? error.message : "", bot.token)}`));
  }
}
