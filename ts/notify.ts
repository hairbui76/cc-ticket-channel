// Notifications for things that need the operator's attention: what to notify about, the texts,
// per-key cooldown and a global per-minute cap. Delivery (Telegram) is injected as `deliver`.
// Detection scans the tickets, events and messages tables and the workers' availability on an
// interval; the broker's in-process bus only wakes the scan early. Nothing here throws into the
// broker: every error is caught and logged by name.
import { type Broker, type Worker, shortSession } from "./core";
import { type Sql, iso } from "./db";
import { QUESTION_NOTICE_MINUTES } from "./questions";

export const NOTIFY_EVENTS = [
  "ticket_failed", "operator_message", "worker_availability", "assign_forced",
  "long_running", "unacked_result", "worker_offline", "worker_model_set", "sandbox_off", "worker_question",
] as const;
export type NotifyEvent = typeof NOTIFY_EVENTS[number];
/** The events that fire after a threshold in minutes. */
const TIMED = ["long_running", "unacked_result", "worker_offline"] as const;
type TimedEvent = typeof TIMED[number];

/** Notice severities, lowest first. */
export const SEVERITIES = ["info", "warning", "error"] as const;
export type Severity = typeof SEVERITIES[number];
export const severityRank = (severity: Severity) => SEVERITIES.indexOf(severity);
/** The text prefix of each severity, put before the event's own emoji. */
export const SEVERITY_PREFIX: Record<Severity, string> = { error: "🔴 ", warning: "🟠 ", info: "🔵 " };
/**
 * The severities each event's notices carry:
 * - ticket_failed: error;
 * - operator_message (the coordinator writes to the operator): info;
 * - worker_availability: error for credits or billing, warning for quota or rate_limit, info when available again;
 * - assign_forced, long_running, unacked_result: warning;
 * - worker_offline: error while it holds work, info when back online;
 * - worker_model_set (the coordinator changed a worker's default model with set_worker_model): info;
 * - sandbox_off (a Claude worker session runs without its sandbox, once per session start): warning;
 * - worker_question (a worker's ask_master question that master cannot take, or still open after
 *   QUESTION_NOTICE_MINUTES while its ticket runs): info.
 * A summary takes the highest severity it contains; a test notice the one asked for (default info).
 */
export const EVENT_SEVERITIES: Record<NotifyEvent, Severity[]> = {
  ticket_failed: ["error"], operator_message: ["info"], worker_availability: ["error", "warning", "info"],
  assign_forced: ["warning"], long_running: ["warning"], unacked_result: ["warning"], worker_offline: ["error", "info"],
  worker_model_set: ["info"], sandbox_off: ["warning"], worker_question: ["info"],
};

export type NotifySettings = {
  events: { [E in NotifyEvent]: E extends TimedEvent ? { enabled: boolean; minutes: number } : { enabled: boolean } };
  /** Master switches per severity: a notice goes out only if its event is enabled AND its severity is on. */
  severities: Record<Severity, boolean>;
  cooldown_minutes: number;
  max_per_minute: number;
};

export const DEFAULT_NOTIFY_SETTINGS: NotifySettings = {
  events: {
    ticket_failed: { enabled: true }, operator_message: { enabled: true }, worker_availability: { enabled: true },
    assign_forced: { enabled: true }, long_running: { enabled: true, minutes: 60 },
    unacked_result: { enabled: true, minutes: 30 }, worker_offline: { enabled: true, minutes: 5 },
    worker_model_set: { enabled: true }, sandbox_off: { enabled: true }, worker_question: { enabled: true },
  },
  severities: { error: true, warning: true, info: true },
  cooldown_minutes: 30,
  max_per_minute: 20,
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The events added after Goal 11. Their settings are stored apart (notify_settings.extra_events,
 * migration 12), because Goal 11's parser refuses unknown events and a rolled-back broker would
 * then drop every stored setting for the defaults.
 */
export const LATER_EVENTS = ["worker_model_set", "sandbox_off", "worker_question"] as const satisfies readonly NotifyEvent[];
const isLater = (name: string) => (LATER_EVENTS as readonly string[]).includes(name);

/**
 * Normalized settings as stored: `settings` in Goal 11's shape, `extra_events` with LATER_EVENTS
 * only. Settings without an events object (TelegramService's default normalizer passes any object)
 * are stored as they are.
 */
export function splitNotifySettings(settings: NotifySettings): { settings: Record<string, unknown>; extra_events: Record<string, unknown> } {
  if (!isPlainObject(settings.events)) return { settings, extra_events: {} };
  const events = Object.entries(settings.events);
  return {
    settings: { ...settings, events: Object.fromEntries(events.filter(([name]) => !isLater(name))) },
    extra_events: Object.fromEntries(events.filter(([name]) => isLater(name))),
  };
}

/**
 * The stored columns joined back into settings input for normalizeNotifySettings: extra_events'
 * LATER_EVENTS over the settings JSON's events. Other keys of extra_events (events of a later
 * version, after a rollback to this one) are ignored, so they cannot void the rest; anything wrong
 * in the settings JSON is left for the parser to refuse.
 */
export function joinNotifySettings(settings: unknown, extraEvents: unknown): unknown {
  if (!isPlainObject(settings) || !isPlainObject(extraEvents)) return settings;
  const later = Object.entries(extraEvents).filter(([name]) => isLater(name));
  const events = settings.events === undefined ? {} : settings.events;
  if (!later.length || !isPlainObject(events)) return settings;
  return { ...settings, events: { ...events, ...Object.fromEntries(later) } };
}

function integer(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer ${min}..${max}`);
  }
  return value;
}

/**
 * Validate settings input (an API body or stored JSON) and merge it over the defaults. Throws an
 * Error whose message suits a 400 response: unknown keys, wrong types and out-of-range numbers.
 */
export function normalizeNotifySettings(input: unknown): NotifySettings {
  const result = structuredClone(DEFAULT_NOTIFY_SETTINGS) as NotifySettings;
  if (input === undefined || input === null) return result;
  if (!isPlainObject(input)) throw new Error("Notification settings must be a JSON object");
  for (const key of Object.keys(input)) {
    if (!["events", "severities", "cooldown_minutes", "max_per_minute"].includes(key)) throw new Error(`Unknown setting: ${key}`);
  }
  if (input.events !== undefined) {
    if (!isPlainObject(input.events)) throw new Error("events must be an object");
    for (const [name, value] of Object.entries(input.events)) {
      if (!(NOTIFY_EVENTS as readonly string[]).includes(name)) throw new Error(`Unknown event: ${name}`);
      if (!isPlainObject(value)) throw new Error(`events.${name} must be an object`);
      const timed = (TIMED as readonly string[]).includes(name);
      const target = result.events[name as NotifyEvent] as { enabled: boolean; minutes?: number };
      for (const [field, fieldValue] of Object.entries(value)) {
        if (field === "enabled") {
          if (typeof fieldValue !== "boolean") throw new Error(`events.${name}.enabled must be a boolean`);
          target.enabled = fieldValue;
        } else if (field === "minutes" && timed) {
          target.minutes = integer(fieldValue, `events.${name}.minutes`, 1, 10080);
        } else {
          throw new Error(`Unknown setting: events.${name}.${field}`);
        }
      }
    }
  }
  if (input.severities !== undefined) {
    if (!isPlainObject(input.severities)) throw new Error("severities must be an object");
    for (const [name, value] of Object.entries(input.severities)) {
      if (!(SEVERITIES as readonly string[]).includes(name)) throw new Error(`Unknown severity: ${name}`);
      if (typeof value !== "boolean") throw new Error(`severities.${name} must be a boolean`);
      result.severities[name as Severity] = value;
    }
  }
  if (input.cooldown_minutes !== undefined) result.cooldown_minutes = integer(input.cooldown_minutes, "cooldown_minutes", 1, 1440);
  if (input.max_per_minute !== undefined) result.max_per_minute = integer(input.max_per_minute, "max_per_minute", 1, 60);
  return result;
}

export type Notice = { key: string; event: NotifyEvent | "summary" | "test"; severity: Severity; text: string };

export const NOTICE_MAX = 1000;
/** Free text taken from a result or a message: its first line, at most this long. */
const LINE_MAX = 120;
const MINUTE_MS = 60_000;
/** A notice no recipient could take (Telegram down) is tried again after this long, within its cooldown. */
export const RETRY_AFTER_MS = 5 * MINUTE_MS;
/** At most this many notices wait for a retry; the oldest is dropped first. */
const MAX_RETRIES = 100;
/** Keys of conditions that hold over time; a retry is dropped once the condition ended. */
const TIMED_KEY = /^(offline|long|unacked|sandbox_off|question):/;
/** worker_question carries the question's first this many characters. */
export const QUESTION_EXCERPT = 300;
/** Events and messages are re-read this many ids back, for transactions that commit out of id order. */
const LOOKBACK_IDS = 200;
const BLOCKED_KINDS = new Set(["credits", "billing", "quota", "rate_limit"]);
/**
 * No worker_offline evaluation this long after the broker starts (scaled with minuteMs), so
 * reconnecting workers are not reported, except for workers last seen more than
 * STARTUP_GRACE_MARGIN_MS before the start and apart from another actor's last sighting (see
 * mayReconnect): their outage began before this process and is judged at once. An outage period
 * gets this grace once: it is recorded (an offline_grace event), and a later start judges the
 * same period at once, so a restart loop cannot keep hiding it.
 */
export const STARTUP_GRACE_MS = 90_000;
export const STARTUP_GRACE_MARGIN_MS = 10_000;
/**
 * A worker whose presence write (a disconnect) is pending is not judged until it lands, but at
 * most this long (scaled with minuteMs): a write that never lands must not hide an outage.
 */
export const PRESENCE_PENDING_MAX_MS = 30_000;
/**
 * A worker never seen (no sighting) gets no offline notice this long after each broker process's
 * own start (scaled with minuteMs), whatever earlier processes recorded: its watcher reconnects
 * within the workers' 20 s reconnect backoff. Its outage start stays the recorded period or its
 * oldest assignment, so a restart loop spaced wider than this still reports it.
 */
export const RECONNECT_WINDOW_MS = 30_000;

/** The worker and the period start of an offline:<worker>:<ISO time> key. */
function offlineKey(key: string): { name: string; since: string } | null {
  const match = /^offline:(.+):(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)$/.exec(key);
  return match ? { name: match[1], since: match[2] } : null;
}

/**
 * Removes secrets from free text, ported from cleanMessage (ts/codex-usage.ts) but keeping line
 * breaks and adding Telegram bot tokens: environment values of 8+ characters (except plain words
 * and plain paths, which are no secrets and occur in ordinary text), Bearer credentials, sk-/pk-/rk-
 * keys, JWTs, bot tokens and any run of 40+ token characters.
 */
export function redact(text: string, env: Record<string, string | undefined> = process.env): string {
  let out = text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]+/gu, " ");
  const values = Object.values(env)
    .filter((value): value is string => typeof value === "string" && value.trim().length >= 8
      && !/^[A-Za-z]+$/.test(value) && !/^\/[\w./:-]*$/.test(value))
    .sort((a, b) => b.length - a.length);
  for (const value of values) out = out.split(value).join("[redacted]");
  return out
    .replace(/\bBearer\s+[^\s)"',;]+/gi, "Bearer [redacted]")
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+){0,2}/g, "[redacted]")
    .replace(/\b\d{6,12}:[A-Za-z0-9_-]{30,}/g, "[redacted]")
    .replace(/\b[A-Za-z0-9+/_-]{40,}={0,2}/g, "[redacted]");
}

/** The first non-blank line, redacted, then cut to `max` characters (an ellipsis marks a cut). */
export function firstLine(text: string | null | undefined, max = LINE_MAX, env?: Record<string, string | undefined>): string {
  const line = redact(text ?? "", env).split("\n").map(part => part.replace(/\s+/g, " ").trim()).find(Boolean) ?? "";
  const chars = Array.from(line);
  return chars.length > max ? chars.slice(0, max - 1).join("") + "…" : line;
}

/** The whole text redacted, its whitespace collapsed to single spaces, cut to `max` characters (an ellipsis marks a cut). */
export function excerpt(text: string | null | undefined, max: number, env?: Record<string, string | undefined>): string {
  const flat = redact(text ?? "", env).replace(/\s+/g, " ").trim();
  const chars = Array.from(flat);
  return chars.length > max ? chars.slice(0, max - 1).join("") + "…" : flat;
}

/** "14:30 UTC", or "2026-12-09 14:30 UTC" when not on the same UTC day as `now`. */
export function utcTime(value: string, now: number): string {
  const time = new Date(value).toISOString();
  const day = time.slice(0, 10) === new Date(now).toISOString().slice(0, 10) ? "" : time.slice(0, 10) + " ";
  return `${day}${time.slice(11, 16)} UTC`;
}

/** The severity prefix and body, cut so that they plus the link stay within NOTICE_MAX characters. */
export function compose(severity: Severity, body: string, link: string | null): string {
  const room = NOTICE_MAX - (link ? Array.from(link).length + 1 : 0);
  const full = SEVERITY_PREFIX[severity] + body;
  const chars = Array.from(full);
  const text = chars.length > room ? chars.slice(0, room - 1).join("") + "…" : full;
  return link ? `${text}\n${link}` : text;
}

const AVAILABILITY_WORDS: Record<string, string> = {
  credits: "out of credits", billing: "billing problem", rate_limit: "rate limited",
};

export type NotifierOptions = {
  sql: Sql;
  /** The broker itself: list_workers' state tells a clean stop from an outage. */
  broker: Broker;
  /** The broker's --public-url origin; null means texts carry no link. */
  publicUrl: string | null;
  settings: () => Promise<NotifySettings>;
  deliver: (notice: Notice) => Promise<unknown>;
  /** The clock of every rule (tests inject one); by default the database's now(), read once per scan. */
  now?: () => number;
  /** Milliseconds between scans (default 30 s). */
  intervalMs?: number;
  /** Key to the time of its last successful send, for example from the delivery log. Updated in place. */
  lastSent?: Map<string, number>;
  /** The coordinator's display name in texts (--coordinator-label); its ID by default. */
  coordinatorLabel?: string;
  /** Delay before a scan that the broker's event bus asked for (default 1 s). */
  wakeMs?: number;
  /** The length of a minute in every rule, the cap and the retry delay (default 60 s; tests shorten it). */
  minuteMs?: number;
  /** Environment values to redact from texts (default process.env). */
  env?: Record<string, string | undefined>;
  /** When this broker process started (default: the database's now() at the first scan, at broker start). */
  startedAt?: number;
  /** How long a pending presence write holds back the judgement of an outage (default PRESENCE_PENDING_MAX_MS, scaled). */
  presencePendingMaxMs?: number;
  log?: (line: string) => void;
};

type AvailState = { kind: string; since: string | null; until: string | null };
/** A live watcher's disconnect as the broker recorded it (Broker.lastDisconnect): performance.now(), its write's presence sequence, queued behind a pending write. */
type DisconnectRecord = { at: number; seq: number; overlap: boolean };

export class Notifier {
  private readonly sql: Sql;
  private readonly broker: Broker;
  private readonly base: string | null;
  private readonly now?: () => number;
  private readonly intervalMs: number;
  private readonly wakeMs: number;
  private readonly minuteMs: number;
  private readonly retryAfterMs: number;
  private readonly lastSent: Map<string, number>;
  private readonly log: (line: string) => void;
  /** The broker's start: worker_offline is not evaluated within the startup grace after it. */
  private startedAt?: number;
  private readonly graceMs: number;
  private readonly graceMarginMs: number;
  private readonly pendingMaxMs: number;
  private readonly reconnectMs: number;
  /** The end of the reconnect window when a scan held back a due notice only because of it: one more scan then. */
  private followUpAt?: number;
  /**
   * sandbox_off keys announced by any process (sandbox_off_sent events, read at start without a
   * time limit): a session that runs on past the delivery log's lookback is not announced again.
   */
  private sandboxSent = new Set<string>();
  /**
   * worker_question keys this process sent (question:<id>). The database records each too
   * (ticket_questions.notified_at, see recordQuestion), which the scan reads: no process sends a
   * question's notice twice, whatever the rule toggles, the cooldown or the delivery log say.
   */
  private questionSent = new Set<string>();
  /** Per worker, the outage period that a previous process already gave its startup grace (offline_grace events). */
  private priorGraces = new Map<string, { since: string; seen: boolean }>();
  /**
   * Outage periods (<worker>\n<since>) this process decided the grace for, recorded once each:
   * true when its offline_grace event was written, false when that write failed (no grace).
   */
  private graces = new Map<string, boolean>();
  /**
   * Per worker judged while its presence write was still pending (past pendingMaxMs): the
   * broker's presence sequence then. Until the sequence moves on (a write started after that
   * judgement: the worker was seen again), a later last_seen is that late write's, not a sighting.
   */
  private judgedAtSeq = new Map<string, number>();
  /**
   * Per worker with an offline period of this process, the broker's presence sequence when the
   * period was first judged. A sequence beyond it means the worker was seen since (a pin, or a
   * reconnect: an offline actor's sequence moves only then), even before any later last_seen is
   * visible.
   */
  private periodSeqs = new Map<string, number>();
  /**
   * Per offline notice (offline:<worker>:<since>) made or waiting for a retry, the worker and the
   * presence sequence its condition was judged at. Checked again just before each delivery: a
   * notice whose sequence moved (the worker was seen since) is dropped and judged anew.
   */
  private noticeSeqs = new Map<string, { name: string; seq: number }>();
  /** performance.now() when this scan's clock was read: converts the broker's monotonic disconnect times. */
  private scanPerf = 0;
  /**
   * Per never-seen worker with work, the oldest current assignment to it (this scan's): the
   * latest assigned or ticket_reassigned event of each of its queued or running tickets, else the
   * ticket's created_at (a legacy import), the earliest of these. See periodStart.
   */
  private assignedSince = new Map<string, string>();
  /** The workers this scan's assignment query covered (it ran and succeeded), with or without dated work. */
  private assignedRead = new Set<string>();
  /** Per never-seen worker, the period start this process recorded its grace for (an offline_grace event written). */
  private gracedUnseen = new Map<string, string>();
  /**
   * Workers whose offlineSince is not established: taken from the assignments or the process
   * start, with no sighting, notice or grace record behind it. Re-evaluated every scan until its
   * notice is handled, so queue churn (and work arriving later) moves it, as a restart would.
   */
  private floating = new Set<string>();
  /**
   * Per never-seen worker with pending work, the earliest floating period start this process
   * observed while that work stayed pending: queue churn (the oldest ticket cancelled or moved)
   * never moves the start later. Forgotten once the worker has no pending work (or is seen).
   */
  private unseenFloor = new Map<string, string>();
  private initialized = false;
  private eventFloor = 0;
  private eventCursor = 0;
  private messageFloor = 0;
  private messageCursor = 0;
  private seenEvents = new Set<number>();
  private seenMessages = new Set<number>();
  /** Keys of timed conditions already handled while the condition lasts (once per claim, finish, offline period). */
  private handled = new Set<string>();
  /** Timed condition keys that hold in the current scan (only these are retried). */
  private active = new Set<string>();
  /** Handled keys kept for the current scan although their condition does not hold now (an announced outage). */
  private held = new Set<string>();
  /** The last non-offline availability per worker; absent until the first observation (the baseline). */
  private availState = new Map<string, AvailState>();
  /** The start of each disconnected worker's current offline period. */
  private offlineSince = new Map<string, string>();
  /** Offline notices delivered for a period that has not ended (offline:<worker>:<since>). */
  private offlineSent = new Set<string>();
  /** Per worker, the start of the latest offline period announced before this process (the delivery log). */
  private loggedOffline = new Map<string, string>();
  /** Per actor (the coordinator included), when it was last seen as of this process's first scan. */
  private seenAtStart = new Map<string, number>();
  private sentTimes: number[] = [];
  /** Notices to try again (Telegram took none of them), by key. */
  private retries = new Map<string, { notice: Notice; due: number; giveUpAt: number }>();
  private suppressed = 0;
  /** The highest severity among the notices the cap held back (the summary takes it). */
  private suppressedSeverity: Severity = "info";
  private suppressedSince = 0;
  private lastSettings: NotifySettings = structuredClone(DEFAULT_NOTIFY_SETTINGS) as NotifySettings;
  private chain: Promise<void> = Promise.resolve();
  private timer?: ReturnType<typeof setInterval>;
  private wakeTimer?: ReturnType<typeof setTimeout>;
  private summaryTimer?: ReturnType<typeof setTimeout>;
  private unsubscribe?: () => void;

  constructor(private options: NotifierOptions) {
    this.sql = options.sql;
    this.broker = options.broker;
    this.base = options.publicUrl ? options.publicUrl.replace(/\/+$/, "") + "/dashboard/" : null;
    this.now = options.now;
    this.intervalMs = options.intervalMs ?? 30_000;
    this.wakeMs = options.wakeMs ?? 1000;
    this.minuteMs = options.minuteMs ?? MINUTE_MS;
    this.retryAfterMs = RETRY_AFTER_MS / MINUTE_MS * this.minuteMs;
    this.lastSent = options.lastSent ?? new Map();
    this.log = options.log ?? (line => console.error(line));
    this.startedAt = options.startedAt;
    this.graceMs = STARTUP_GRACE_MS / MINUTE_MS * this.minuteMs;
    this.graceMarginMs = STARTUP_GRACE_MARGIN_MS / MINUTE_MS * this.minuteMs;
    this.pendingMaxMs = options.presencePendingMaxMs ?? PRESENCE_PENDING_MAX_MS / MINUTE_MS * this.minuteMs;
    this.reconnectMs = RECONNECT_WINDOW_MS / MINUTE_MS * this.minuteMs;
  }

  /** The time of a scan: the injected clock, else the database's now() (the clock last_seen is written with). */
  private async clock(): Promise<number> {
    if (this.now) return this.now();
    const [{ now }] = await this.sql`SELECT now() AS now`;
    return Date.parse(iso(now)!);
  }

  private get coordinator() { return this.broker.auth.coordinator; }
  private get coordinatorLabel() { return this.options.coordinatorLabel ?? this.coordinator; }

  private link(hash = ""): string | null {
    return this.base ? this.base + hash : null;
  }

  /** Begin at the current max ids (no backlog), scan every intervalMs and on relevant bus events. */
  async start() {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.timer.unref?.();
    this.unsubscribe = this.broker.subscribe((kind, data) => {
      const relevant = kind === "presence" || kind === "usage"
        || (kind === "event" && ["finished", "assign_forced", "model_config_set", "question_asked"].includes((data as { kind?: string })?.kind ?? ""))
        || (kind === "message" && (data as { sender?: string })?.sender === this.coordinator);
      if (relevant) this.wake(this.wakeMs);
    });
    await this.tick();
  }

  stop() {
    clearInterval(this.timer);
    clearTimeout(this.wakeTimer);
    clearTimeout(this.summaryTimer);
    this.timer = this.wakeTimer = this.summaryTimer = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  private wake(delay: number) {
    if (!this.timer || this.wakeTimer) return;
    this.wakeTimer = setTimeout(() => { this.wakeTimer = undefined; void this.tick(); }, delay);
    this.wakeTimer.unref?.();
  }

  /** One scan. Scans never overlap, and a scan never rejects. */
  tick(): Promise<void> {
    this.chain = this.chain.then(() => this.scan()).catch(error => this.fail("scan", error));
    return this.chain;
  }

  private fail(what: string, error: unknown) {
    // Only the error's name: messages can carry request URLs with the bot token.
    this.log(`Notifier ${what} failed: ${error instanceof Error ? error.name : "Unknown error"}`);
  }

  private async init() {
    const [{ events, messages }] = await this.sql`SELECT
      (SELECT coalesce(max(id), 0) FROM events) AS events, (SELECT coalesce(max(id), 0) FROM messages) AS messages`;
    this.eventFloor = this.eventCursor = Number(events);
    this.messageFloor = this.messageCursor = Number(messages);
    // Keys sent before (the delivery log) count as handled for the timed conditions.
    for (const key of this.lastSent.keys()) this.handled.add(key);
    // The latest offline notice per worker that went out before this process: the same period
    // (the same last_seen) is not announced again, and its back-online notice still follows.
    for (const key of this.lastSent.keys()) {
      const parsed = offlineKey(key);
      if (!parsed) continue;
      const { name, since } = parsed;
      if (this.lastSent.has(`online:${name}:${since}`)) continue;
      if ((this.loggedOffline.get(name) ?? "") < since) this.loggedOffline.set(name, since);
    }
    for (const [name, since] of this.loggedOffline) this.offlineSent.add(`offline:${name}:${since}`);
    // The latest outage period per worker that an earlier process already gave its startup grace.
    for (const row of await this.sql`SELECT DISTINCT ON (data->>'actor') data->>'actor' AS actor, data->>'since' AS since,
        coalesce((data->>'seen')::boolean, true) AS seen
        FROM events WHERE kind = 'offline_grace' ORDER BY data->>'actor', id DESC`) {
      if (row.actor && row.since) this.priorGraces.set(row.actor, { since: row.since, seen: row.seen });
    }
    // sandbox_off notices that went out before this process, however long ago (the session may still run).
    for (const row of await this.sql`SELECT DISTINCT data->>'actor' AS actor, data->>'session' AS session
        FROM events WHERE kind = 'sandbox_off_sent'`) {
      if (row.actor && row.session) this.sandboxSent.add(`sandbox_off:${row.actor}:${row.session}`);
    }
    // Before any watcher reconnects to this process (the first scan runs before the broker listens).
    for (const worker of await this.broker.workerList([this.coordinator, ...this.broker.workers])) {
      if (worker.last_seen) this.seenAtStart.set(worker.id, Date.parse(worker.last_seen));
    }
    this.initialized = true;
  }

  private async scan() {
    if (!this.initialized) await this.init();
    let settings = this.lastSettings;
    try { settings = this.lastSettings = normalizeNotifySettings(await this.options.settings()); }
    catch (error) { this.fail("settings", error); }
    const now = await this.clock();
    this.scanPerf = performance.now();
    this.startedAt ??= now;
    await this.flushSummary(settings, now);
    const notices: Notice[] = [];
    this.active.clear();
    this.held.clear();
    this.followUpAt = undefined;
    let failed = false;
    const steps: [string, () => Promise<Notice[]>][] = [
      ["events", () => this.scanEvents(settings)],
      ["messages", () => this.scanMessages(settings)],
      ["availability", () => this.scanWorkers(settings, now)],
      ["tickets", () => this.scanTickets(settings, now)],
      ["sandbox", () => this.scanSandbox(settings)],
      ["questions", () => this.scanQuestions(settings, now)],
    ];
    for (const [name, step] of steps) {
      try { notices.push(...await step()); } catch (error) { failed = true; this.fail(name, error); }
    }
    // Conditions that ended (finished, acked, back online) or are switched off are forgotten; the
    // cooldown still holds their keys. After a failed step nothing is forgotten.
    if (!failed) for (const key of this.handled) if (!this.active.has(key) && !this.held.has(key)) this.handled.delete(key);
    // Offline notices of periods that no longer exist (from the delivery log) are forgotten once evaluated.
    if (!failed && !this.inGrace(now)) {
      for (const key of this.offlineSent) {
        const name = offlineKey(key)?.name;
        if (!name || key !== `offline:${name}:${this.offlineSince.get(name)}`) this.offlineSent.delete(key);
      }
      this.loggedOffline.clear();
    }
    // A notice held back only by the reconnect window: scan again once it ends (the periodic scan may
    // fall just inside it and the process restart before the next one).
    if (this.followUpAt !== undefined) this.wake(Math.max(this.followUpAt - now, 0) + 1);
    // Older notices first: due retries go before this scan's new ones.
    notices.unshift(...this.dueRetries(notices, now, failed));
    for (const notice of notices) await this.send(notice, settings, now);
    this.prune(settings, now);
  }

  // ---------- detection ----------

  private async scanEvents(settings: NotifySettings): Promise<Notice[]> {
    const from = Math.max(this.eventFloor, this.eventCursor - LOOKBACK_IDS);
    const rows = await this.sql`SELECT e.id, e.kind, e.ticket_id, e.data, t.worker, t.result, t.finished_at, t.status
      FROM events e LEFT JOIN tickets t ON t.id = e.ticket_id
      WHERE e.id > ${from} AND e.kind IN ('finished', 'assign_forced', 'model_config_set') ORDER BY e.id LIMIT 1000`;
    const [{ max }] = await this.sql`SELECT coalesce(max(id), 0) AS max FROM events`;
    const notices: Notice[] = [];
    for (const row of rows) {
      const id = Number(row.id);
      if (this.seenEvents.has(id)) continue;
      this.seenEvents.add(id);
      const data = (row.data ?? {}) as Record<string, unknown>;
      if (row.kind === "finished" && data.status === "failed" && settings.events.ticket_failed.enabled) {
        const finished = iso(row.finished_at) ?? iso(row.at) ?? String(id);
        notices.push({ key: `failed:${row.ticket_id}:${finished}`, event: "ticket_failed", severity: "error",
          text: compose("error", `❌ Ticket ${row.ticket_id} failed on ${row.worker ?? "?"}: ${firstLine(String(data.result ?? row.result ?? ""), LINE_MAX, this.options.env) || "no result"}`,
            this.link(`#tickets/${encodeURIComponent(row.ticket_id)}`)) });
      } else if (row.kind === "assign_forced" && settings.events.assign_forced.enabled) {
        const reason = firstLine(String(data.reason ?? ""), LINE_MAX, this.options.env) || "no reason";
        notices.push({ key: `forced:${id}`, event: "assign_forced", severity: "warning",
          text: compose("warning", `⚠️ Forced assignment: ${row.ticket_id} to ${String(data.worker ?? row.worker ?? "?")} by ${String(data.by ?? "?")} (${reason})`,
            this.link(`#tickets/${encodeURIComponent(row.ticket_id)}`)) });
      } else if (row.kind === "model_config_set" && data.by === this.coordinator && settings.events.worker_model_set.enabled) {
        // Only the coordinator's changes (set_worker_model); the operator made the other ones itself.
        const choice = [data.model, data.effort].filter(value => typeof value === "string").join(" · ") || "its own default";
        notices.push({ key: `model:${id}`, event: "worker_model_set", severity: "info",
          text: compose("info", `🎛️ ${this.coordinatorLabel} set ${String(data.actor ?? "?")}'s default model to ${firstLine(choice, LINE_MAX, this.options.env)}`,
            this.link("#workers")) });
      }
    }
    // A full page leaves the rest for the next scan; otherwise skip to the end (the lookback covers late commits).
    const end = rows.length === 1000 ? Number(rows[rows.length - 1].id) : Number(max);
    this.eventCursor = Math.max(this.eventCursor, end);
    return notices;
  }

  private async scanMessages(settings: NotifySettings): Promise<Notice[]> {
    const from = Math.max(this.messageFloor, this.messageCursor - LOOKBACK_IDS);
    // The coordinator's reply is stored in its own conversation: peer and sender are both its ID.
    const rows = await this.sql`SELECT id, body FROM messages
      WHERE id > ${from} AND sender = ${this.coordinator} AND peer = ${this.coordinator} ORDER BY id LIMIT 1000`;
    const [{ max }] = await this.sql`SELECT coalesce(max(id), 0) AS max FROM messages`;
    const notices: Notice[] = [];
    for (const row of rows) {
      const id = Number(row.id);
      if (this.seenMessages.has(id)) continue;
      this.seenMessages.add(id);
      if (!settings.events.operator_message.enabled) continue;
      notices.push({ key: `msg:${id}`, event: "operator_message", severity: "info",
        text: compose("info", `💬 ${this.coordinatorLabel}: ${firstLine(row.body, LINE_MAX, this.options.env)}`,
          this.link(`#chat/${encodeURIComponent(this.coordinator)}`)) });
    }
    const end = rows.length === 1000 ? Number(rows[rows.length - 1].id) : Number(max);
    this.messageCursor = Math.max(this.messageCursor, end);
    return notices;
  }

  private async scanWorkers(settings: NotifySettings, now: number): Promise<Notice[]> {
    // The presence sequences before the read: a write that starts during it moves them, and the
    // read is taken again (a fresh snapshot) when that happened to a worker it shows offline, at
    // most twice (a busy pinned session moves its sequence with every request). Every judgement
    // and its notice carries the sequence taken before the read it used, so any later move is
    // caught before delivery.
    const ids = this.broker.workers;
    const sequences = () => new Map(ids.map(id => [id, this.broker.presenceSeq(id)]));
    let seqs = sequences();
    let workers = await this.broker.workerList(ids, now);
    for (let i = 0; i < 2; i++) {
      const after = sequences();
      if (workers.every(w => w.online || after.get(w.id) === seqs.get(w.id))) break;
      seqs = after;
      workers = await this.broker.workerList(ids, now);
    }
    const counts = new Map<string, { queued: number; running: number }>();
    for (const row of await this.sql`SELECT worker, status, count(*)::int AS n FROM tickets
        WHERE status IN ('queued', 'running') GROUP BY worker, status`) {
      const entry = counts.get(row.worker) ?? { queued: 0, running: 0 };
      entry[row.status as "queued" | "running"] = row.n;
      counts.set(row.worker, entry);
    }
    const rule = settings.events.worker_offline;
    await this.readAssignedSince(workers, counts, rule.enabled);
    const notices: Notice[] = [];
    const grace = this.inGrace(now);
    // Within the startup grace, offline periods already announced (the delivery log) stay handled.
    if (grace) for (const key of this.handled) if (key.startsWith("offline:") && this.announced(key)) this.held.add(key);
    for (const worker of workers) {
      const name = worker.id;
      if (name === this.coordinator) continue;
      // A clean stop (session released) is not an outage: no worker_offline, and its period ends
      // without a back-online notice. The worker's availability is not tracked until it is back.
      if (worker.state === "stopped") {
        const stored = this.offlineSince.get(name);
        if (stored !== undefined) this.offlineSent.delete(`offline:${name}:${stored}`);
        this.offlineSince.delete(name);
        this.floating.delete(name);
        this.gracedUnseen.delete(name);
        this.unseenFloor.delete(name);
        this.judgedAtSeq.delete(name);
        this.periodSeqs.delete(name);
        continue;
      }
      // A disconnect write still pending (behind a stalled heartbeat or DB) leaves last_seen
      // unsettled: the worker is judged once it landed, or once it has been pending pendingMaxMs.
      const pendingMs = worker.online ? null : this.broker.presencePendingMs(name);
      const waiting = pendingMs !== null && pendingMs < this.pendingMaxMs;
      const work = counts.get(name) ?? { queued: 0, running: 0 };
      const pending = work.queued + work.running > 0;
      this.observeFloor(worker, pending, now);
      const suppressed = grace && !worker.online && !waiting && this.mayReconnect(worker)
        && await this.graceAllowed(worker, now, pending && rule.enabled);
      // A never-seen worker within this process's reconnect window (see RECONNECT_WINDOW_MS).
      const reconnecting = !worker.online && Number.isNaN(this.sighting(worker)) && now - (this.startedAt ?? now) < this.reconnectMs;
      notices.push(...this.offline(worker, rule, work, now, suppressed,
        waiting ? "waiting" : pendingMs !== null ? "overdue" : "settled", seqs.get(name) ?? 0, reconnecting));
      // Offline (not connected and not pinned) never changes the availability state.
      if (worker.kind === "offline") continue;
      const previous = this.availState.get(name);
      const current: AvailState = { kind: worker.kind, since: worker.since, until: worker.until };
      this.availState.set(name, current);
      // A worker's first observation (the first scan, or its first time online) is its baseline.
      if (!previous || previous.kind === current.kind) continue;
      if (!settings.events.worker_availability.enabled) continue;
      if (current.kind === "ok") {
        if (!BLOCKED_KINDS.has(previous.kind)) continue;
        notices.push({ key: `avail:${name}:ok:${previous.since ?? previous.until ?? "-"}`, event: "worker_availability", severity: "info",
          text: compose("info", `✅ ${name} available again`, this.link("#workers")) });
      } else if (BLOCKED_KINDS.has(current.kind)) {
        const text = current.kind === "quota"
          ? `⏳ ${name} quota reached${current.until ? ` until ${utcTime(current.until, now)}` : ""}`
          : `⛔ ${name} unavailable: ${AVAILABILITY_WORDS[current.kind]}`;
        // Credits and billing need the operator; a quota or rate limit clears by itself.
        const severity: Severity = current.kind === "quota" || current.kind === "rate_limit" ? "warning" : "error";
        notices.push({ key: `avail:${name}:${current.kind}:${current.since ?? current.until ?? "-"}`, event: "worker_availability", severity,
          text: compose(severity, text, this.link("#workers")) });
      }
    }
    return notices;
  }

  /**
   * Within the startup grace, a worker may still be reconnecting: never seen, last seen within the
   * margin before the broker's start or later, or last seen together with the other actors (the
   * broker went down under them). One last seen earlier on its own was already down before this
   * process started: it is judged at once, so a restart loop cannot keep skipping it.
   */
  private mayReconnect(worker: Worker): boolean {
    const seen = worker.last_seen ? Date.parse(worker.last_seen) : NaN;
    if (Number.isNaN(seen) || seen >= (this.startedAt ?? 0) - this.graceMarginMs) return true;
    // Last seen at about the time the last other actor was seen before this process (the same
    // batched heartbeat, or the disconnects of a shutdown): the broker went away, not the worker.
    // No other actor was ever seen (a lone watcher): nothing tells, so it may be reconnecting too.
    // Otherwise (seen well before or after another actor) the outage is the worker's.
    let others = -Infinity;
    for (const [id, at] of this.seenAtStart) if (id !== worker.id && at > others) others = at;
    return others === -Infinity || Math.abs(seen - others) <= this.graceMarginMs;
  }

  /** The worker's last sighting (ms), NaN when never seen. */
  private sighting(worker: Worker): number {
    const seenAt = worker.last_seen ?? (worker.kind === "offline" ? worker.since : null);
    return seenAt ? Date.parse(seenAt) : NaN;
  }

  /**
   * assignedSince for this scan: only while the worker_offline rule is on, and only for workers
   * never seen that are offline, hold work and have no established period (nothing recorded and
   * no handled notice fixes their start): one query, none when there is no such worker. Its error
   * is logged and leaves assignedSince empty: those workers fall back to the process start for
   * this scan (as before Goal 13), the other workers are judged as usual.
   */
  private async readAssignedSince(workers: Worker[], counts: Map<string, unknown>, enabled: boolean) {
    this.assignedSince.clear();
    this.assignedRead.clear();
    if (!enabled) return;
    const unseen = workers.filter(w => w.id !== this.coordinator && !w.online && w.state !== "stopped"
      && Number.isNaN(this.sighting(w)) && counts.has(w.id)
      && this.established(w.id) === undefined && this.storedSince(w.id) === undefined).map(w => w.id);
    if (!unseen.length) return;
    try {
      for (const row of await this.sql`SELECT t.worker, min(coalesce(a.at, t.created_at)) AS since
          FROM tickets t LEFT JOIN LATERAL (SELECT e.at FROM events e
            WHERE e.ticket_id = t.id AND e.kind IN ('assigned', 'ticket_reassigned') ORDER BY e.id DESC LIMIT 1) a ON true
          WHERE t.status IN ('queued', 'running') AND t.worker = ANY(${unseen}) GROUP BY t.worker`) {
        const since = iso(row.since);
        if (since && !Number.isNaN(Date.parse(since))) this.assignedSince.set(row.worker, since);
      }
      for (const name of unseen) this.assignedRead.add(name);
    } catch (error) {
      this.assignedSince.clear();
      this.fail("assignment history", error);
    }
  }

  /** A never-seen worker's recorded period: announced before this process, or graced while never seen (by an earlier process or this one). */
  private established(name: string): string | undefined {
    const prior = this.priorGraces.get(name);
    return this.loggedOffline.get(name) ?? (prior && !prior.seen ? prior.since : undefined) ?? this.gracedUnseen.get(name);
  }

  /**
   * unseenFloor for this scan: a worker that is not connected, has pending work and a floating
   * period start keeps the earliest start observed (periodStart takes the minimum); forgotten once
   * it has no pending work, is connected or has an established period. Only a start this scan's
   * assignment query gave (dated, or the process start for undated work) is observed: one that
   * fell back for this scan alone (the rule off, the query failed) or a start a handled notice
   * fixed leaves it as it is.
   */
  private observeFloor(worker: Worker, pending: boolean, now: number) {
    if (worker.online || !pending) { this.unseenFloor.delete(worker.id); return; }
    const start = this.periodStart(worker, now);
    if (!start.floating) this.unseenFloor.delete(worker.id);
    else if (this.assignedRead.has(worker.id)) this.unseenFloor.set(worker.id, start.since);
  }

  /**
   * The start of the worker's offline period as far as its sightings tell: its last_seen, else the
   * period last announced for it, else one that an earlier process (or this one) gave its grace
   * while it was never seen, else the oldest current assignment to it (assignedSince: the same in
   * every process, so restarts and failing grace records cannot keep resetting the clock), else the
   * broker's start (no dated work, the rule off, or the assignment query failed). Within this
   * process a floating start never moves later while the worker's work stays pending (unseenFloor).
   * seen: whether it comes from a sighting; floating: whether it comes from the assignments or the
   * broker's start (nothing recorded fixes it yet).
   */
  private periodStart(worker: Worker, now: number): { since: string; seen: boolean; floating: boolean } {
    const seen = this.sighting(worker);
    if (!Number.isNaN(seen)) return { since: new Date(seen).toISOString(), seen: true, floating: false };
    const established = this.established(worker.id);
    if (established !== undefined) return { since: established, seen: false, floating: false };
    const candidate = this.assignedSince.get(worker.id) ?? new Date(Math.min(this.startedAt ?? now, now)).toISOString();
    const floor = this.unseenFloor.get(worker.id);
    return { seen: false, floating: true,
      since: floor !== undefined && Date.parse(floor) < Date.parse(candidate) ? floor : candidate };
  }

  /** The worker's stored period start, unless it is floating and no notice of it is handled (then undefined). */
  private storedSince(name: string): string | undefined {
    const stored = this.offlineSince.get(name);
    if (stored === undefined || !this.floating.has(name) || this.handled.has(`offline:${name}:${stored}`)) return stored;
    return undefined;
  }

  /**
   * Whether the worker's current outage period may still get the startup grace: not when an
   * earlier process already gave it (the restart loop case: the same period is judged at once).
   * A grace given is recorded once per period as an offline_grace event, before it is relied on.
   * A grace that could not be recorded is not given: the period is judged at once (and not
   * retried in this process), since a later start could not tell the grace was given and would
   * give it again, so failing writes across a restart loop would keep hiding the outage. Judging
   * at once costs at most an early notice; a false offline notice is the lesser harm.
   */
  private async graceAllowed(worker: Worker, now: number, reportable: boolean): Promise<boolean> {
    const start = this.periodStart(worker, now);
    const stored = this.storedSince(worker.id);
    // A never-seen worker without work, or with the rule off: nothing to report and no start worth
    // fixing (a record would freeze the broker's start, which its assignment should replace):
    // granted, unrecorded.
    if (stored === undefined && start.floating && !reportable) return true;
    const since = stored ?? start.since;
    const seen = start.seen;
    if (this.priorGraces.get(worker.id)?.since === since) return false;
    const id = `${worker.id}\n${since}`;
    let granted = this.graces.get(id);
    if (granted === undefined) {
      try {
        // A write: one job of the broker's write queue (the notifier's scans stay outside it).
        await this.broker.queue.run("offline_grace", "notifier", tx => tx`INSERT INTO events(kind,actor,ticket_id,data)
          VALUES ('offline_grace', ${worker.id}, NULL, ${{ actor: worker.id, since, seen }})`);
        granted = true;
        if (!seen) this.gracedUnseen.set(worker.id, since);
      } catch (error) {
        granted = false;
        this.fail("grace record", error);
      }
      this.graces.set(id, granted);
    }
    return granted;
  }

  /**
   * A sent sandbox_off notice, recorded as a sandbox_off_sent event {actor, session} (rename-actor
   * renames data.actor), one write of the broker's queue. A failed write is logged: a later
   * process may then announce the session once more, the lesser harm.
   */
  private async recordSandbox(key: string) {
    this.sandboxSent.add(key);
    const match = /^sandbox_off:([^:]+):(.+)$/.exec(key);
    if (!match) return;
    try {
      await this.broker.queue.run("sandbox_off_sent", "notifier", tx => tx`INSERT INTO events(kind,actor,ticket_id,data)
        VALUES ('sandbox_off_sent', ${match[1]}, NULL, ${{ actor: match[1], session: match[2] }})`);
    } catch (error) {
      this.fail("sandbox record", error);
    }
  }

  /**
   * A sent worker_question notice, recorded as ticket_questions.notified_at (one write of the
   * broker's queue); the scan skips a question that has it. A failed write is logged: this process
   * still never sends it again (questionSent), a later one may once more, the lesser harm.
   */
  private async recordQuestion(key: string) {
    this.questionSent.add(key);
    const match = /^question:(\d+)$/.exec(key);
    if (!match) return;
    try {
      await this.broker.queue.run("question_notified", "notifier", tx =>
        tx`UPDATE ticket_questions SET notified_at=now() WHERE id=${Number(match[1])} AND notified_at IS NULL`);
    } catch (error) {
      this.fail("question record", error);
    }
  }

  /** A key whose notice went out (this process or the delivery log). */
  private announced(key: string): boolean {
    return this.lastSent.has(key) || this.offlineSent.has(key);
  }

  /** Within the startup grace after the broker's start (when no worker_offline is evaluated). */
  private inGrace(now: number): boolean {
    return now - (this.startedAt ?? now) < this.graceMs;
  }

  /**
   * worker_offline: a worker that is not connected (list_workers' state is "offline", pinned or
   * not) while it has queued or running tickets, for the whole threshold without a break. A
   * stopped worker (a clean release) is never reported. Within the startup grace a worker that may
   * be reconnecting is not judged, one whose outage began before this process is (mayReconnect),
   * and a recovery is always noticed. The period starts at the worker's last_seen, which the
   * broker's heartbeat keeps at most a minute old while it is connected and a disconnect sets, all
   * in database time (a pin reset keeps it in its event); the notice key offline:<worker>:<last_seen>
   * is therefore the same after a broker restart, and the delivery log keeps it from being sent
   * twice. A disconnect whose write is still pending is judged once it landed, or once it has been
   * pending pendingMaxMs; a later last_seen that the late write then sets is not a reconnect (before
   * or after its presence chain clears): after such a judgement a later last_seen counts only once
   * the broker's presence sequence (seq) has moved on, that is a last_seen write started after the
   * judgement. A period whose notice went out stays handled while it lasts (also with an empty
   * queue or the rule off); one whose notice failed is retried only while its condition holds
   * (rule on, work, past the current threshold), also while a presence write is pending. A worker never seen
   * (no pin, nothing recorded) continues the period last announced for it (or graced while never
   * seen), else is offline since its oldest current assignment, else since the broker start (the
   * grace still lets it reconnect first); see periodStart. It is not reported within this
   * process's reconnect window (reconnecting, RECONNECT_WINDOW_MS). Being seen again ends the period: a scan
   * that finds it connected, or a last_seen later than the period's start (a reconnect between scans). An ended period sends a
   * back-online notice if an offline notice went out for it; a later disconnect starts a new
   * period and its timer from zero.
   */
  private offline(worker: Worker, rule: NotifySettings["events"]["worker_offline"],
                  { queued, running }: { queued: number; running: number }, now: number, suppressed = false,
                  presence: "settled" | "waiting" | "overdue" = "settled", seq = 0, reconnecting = false): Notice[] {
    const name = worker.id;
    const notices: Notice[] = [];
    // The condition of an offline notice (also of its retry): the rule on, work, past the threshold now.
    const work = rule.enabled && queued + running > 0;
    const due = (since: string) => work && now - Date.parse(since) > rule.minutes * this.minuteMs;
    // A disconnect write still queued or running (behind a stalled heartbeat): last_seen is not
    // settled, and the write landing later must not look like a reconnect. Judged next scan.
    if (presence === "waiting") {
      const pending = this.offlineSince.get(name);
      const key = `offline:${name}:${pending}`;
      if (pending !== undefined && this.handled.has(key)) {
        if (this.announced(key)) this.held.add(key);
        else if (due(pending)) this.active.add(key);
      }
      return notices;
    }
    const seenAt = worker.last_seen ?? (worker.kind === "offline" ? worker.since : null);
    const seen = seenAt ? Date.parse(seenAt) : NaN;
    const from = Number.isNaN(seen) ? undefined : seen;
    // Judged while a presence write was pending: a later last_seen is a sighting only once a
    // last_seen write started after that judgement, else it is the late write's own.
    const judged = this.judgedAtSeq.get(name);
    const sighting = from !== undefined && (judged === undefined || seq > judged);
    // The current period: this process's, else the one announced before this process (so a
    // recovery seen first within the startup grace, or at the first scan, still gets its notice).
    const stored = this.offlineSince.get(name) ?? this.loggedOffline.get(name);
    const current = this.offlineSince.get(name);
    const periodSeq = this.periodSeqs.get(name);
    if (stored !== undefined && (worker.online || (sighting && from! > Date.parse(stored)))) {
      this.endPeriod(name, stored, rule, notices);
    } else if (!worker.online && current !== undefined && periodSeq !== undefined && seq > periodSeq) {
      // Seen since this period was judged, with no later last_seen visible yet (its writes are
      // stuck past the bound, or failed). A real socket transition (the watcher's disconnect
      // recorded after the period was judged) ends it: back online if its notice went out, and the
      // new outage starts at that disconnect. A move without one (a pin, or no record) leaves the
      // period as it is; its stale notices are dropped before delivery (see send).
      const restart = this.disconnectStart(name, seq, now, current, false);
      if (restart !== undefined) {
        this.endPeriod(name, current, rule, notices);
        this.retries.delete(`offline:${name}:${current}`);
        this.offlineSince.set(name, restart);
        this.judgedAtSeq.set(name, seq);
        this.periodSeqs.set(name, seq);
      }
    }
    if (worker.online) this.judgedAtSeq.delete(name);
    // Within the startup grace a worker that may be reconnecting is not judged yet.
    if (worker.online || suppressed) return notices;
    let since = this.storedSince(name);
    if (since === undefined) {
      const start = this.periodStart(worker, now);
      since = start.since;
      if (start.floating) this.floating.add(name); else this.floating.delete(name);
      // The LOW overlap: a disconnect queued behind earlier presence writes that are still pending
      // past the bound. The persisted last_seen can still describe an earlier connection (an older
      // write landed, the reconnect's has not): the outage starts at that disconnect instead. Older
      // writes landing later are no sighting (judgedAtSeq), so they neither move nor end it.
      const overlap = presence === "overdue" ? this.disconnectStart(name, seq, now, since, true) : undefined;
      if (overlap !== undefined) {
        since = overlap;
        this.floating.delete(name);
        this.judgedAtSeq.set(name, seq);
        this.periodSeqs.set(name, seq);
      }
    }
    this.offlineSince.set(name, since);
    if (!this.periodSeqs.has(name)) this.periodSeqs.set(name, seq);
    // Judged past the bound while its write is pending: the first such judgement of the period
    // keeps its sequence (a later one could already include a reconnect not yet visible).
    if (presence === "overdue" && !this.judgedAtSeq.has(name)) this.judgedAtSeq.set(name, seq);
    const key = `offline:${name}:${since}`;
    // An announced period stays handled while it lasts, also while its queue is empty for a while
    // or the rule is off. A notice that never went out is handled (and retried) only while its
    // condition holds: it fires anew when the condition returns.
    if (this.handled.has(key) && this.announced(key)) this.held.add(key);
    // A never-seen worker within this process's reconnect window: its watcher may still be reconnecting.
    if (!due(since)) return notices;
    if (reconnecting) {
      this.followUpAt = (this.startedAt ?? now) + this.reconnectMs;
      return notices;
    }
    this.active.add(key);
    if (this.handled.has(key)) return notices;
    this.handled.add(key);
    this.noticeSeqs.set(key, { name, seq });
    const minutes = Math.floor((now - Date.parse(since)) / this.minuteMs);
    notices.push({ key, event: "worker_offline", severity: "error",
      text: compose("error", `📴 ${name} offline for ${minutes} min with ${queued} queued, ${running} running`, this.link("#workers")) });
    return notices;
  }

  /** The end of the worker's offline period that began at `stored`: a back-online notice if its offline notice went out. */
  private endPeriod(name: string, stored: string, rule: NotifySettings["events"]["worker_offline"], notices: Notice[]) {
    this.offlineSince.delete(name);
    this.floating.delete(name);
    this.gracedUnseen.delete(name);
    this.loggedOffline.delete(name);
    this.judgedAtSeq.delete(name);
    this.periodSeqs.delete(name);
    const sent = this.offlineSent.delete(`offline:${name}:${stored}`);
    if (sent && rule.enabled) {
      notices.push({ key: `online:${name}:${stored}`, event: "worker_offline", severity: "info",
        text: compose("info", `🔌 ${name} back online`, this.link("#workers")) });
    }
  }

  /**
   * The start of an outage at the worker's latest live watcher disconnect (the broker's record,
   * Broker.lastDisconnect), in this scan's clock: only when that disconnect is the latest presence
   * write of the worker as of this judgement (seq: nothing seen since), only when queued behind
   * an earlier pending write if `overlapOnly`, and only when later than `after` (a start is never
   * moved back). Undefined otherwise, and with a broker that keeps no such record.
   */
  private disconnectStart(name: string, seq: number, now: number, after: string, overlapOnly: boolean): string | undefined {
    const broker = this.broker as Broker & { lastDisconnect?: (actor: string) => DisconnectRecord | null };
    const record = typeof broker.lastDisconnect === "function" ? broker.lastDisconnect(name) : null;
    if (!record || record.seq !== seq || (overlapOnly && !record.overlap)) return undefined;
    const at = Math.min(now, now - (this.scanPerf - record.at));
    return at > Date.parse(after) ? new Date(at).toISOString() : undefined;
  }

  private async scanTickets(settings: NotifySettings, now: number): Promise<Notice[]> {
    const notices: Notice[] = [];
    const long = settings.events.long_running;
    if (long.enabled) {
      const before = new Date(now - long.minutes * this.minuteMs);
      for (const row of await this.sql`SELECT id, worker, claimed_at FROM tickets
          WHERE status = 'running' AND claimed_at < ${before} ORDER BY seq`) {
        const claimed = iso(row.claimed_at)!;
        const key = `long:${row.id}:${claimed}`;
        this.active.add(key);
        if (this.handled.has(key)) continue;
        this.handled.add(key);
        notices.push({ key, event: "long_running", severity: "warning",
          text: compose("warning", `🐢 Ticket ${row.id} running for ${Math.floor((now - Date.parse(claimed)) / this.minuteMs)} min on ${row.worker}`,
            this.link(`#tickets/${encodeURIComponent(row.id)}`)) });
      }
    }
    const unacked = settings.events.unacked_result;
    if (unacked.enabled) {
      const before = new Date(now - unacked.minutes * this.minuteMs);
      for (const row of await this.sql`SELECT id, status, finished_at FROM tickets
          WHERE status IN ('done', 'failed') AND NOT acknowledged AND finished_at < ${before} ORDER BY seq`) {
        const finished = iso(row.finished_at)!;
        const key = `unacked:${row.id}:${finished}`;
        this.active.add(key);
        if (this.handled.has(key)) continue;
        this.handled.add(key);
        notices.push({ key, event: "unacked_result", severity: "warning",
          text: compose("warning", `📭 Result of ${row.id} (${row.status}) not acked for ${Math.floor((now - Date.parse(finished)) / this.minuteMs)} min`,
            this.link(`#tickets/${encodeURIComponent(row.id)}`)) });
      }
    }
    return notices;
  }

  /**
   * sandbox_off: a Claude worker (pin kind claude: the headless claude-worker, whose sessions the
   * sandbox wraps) whose model-config report says its sessions run without the sandbox (sandbox
   * "off"), once per session start: the key is sandbox_off:<actor>:<the pin's short session id>,
   * and only a report received since that pin counts (an older one is the previous session's).
   * Reports of other kinds are ignored. The key stays handled while the condition lasts, and a
   * sent one is recorded durably (a sandbox_off_sent event, see recordSandbox), so no later
   * process announces the same session again, however long it runs.
   */
  private async scanSandbox(settings: NotifySettings): Promise<Notice[]> {
    if (!settings.events.sandbox_off.enabled) return [];
    const notices: Notice[] = [];
    for (const row of await this.sql`SELECT r.actor, r.data->>'sandbox_by' AS by, s.session_id
        FROM model_config_reports r JOIN actor_sessions s ON s.actor = r.actor
        WHERE s.kind = 'claude' AND r.data->>'sandbox' = 'off' AND r.received_at >= s.pinned_at ORDER BY r.actor`) {
      const key = `sandbox_off:${row.actor}:${shortSession(row.session_id)}`;
      this.active.add(key);
      if (this.handled.has(key) || this.sandboxSent.has(key)) continue;
      this.handled.add(key);
      const by = row.by === "flag" ? " (--no-sandbox)" : row.by === "env" ? " (environment)" : "";
      notices.push({ key, event: "sandbox_off", severity: "warning",
        text: compose("warning", `🔓 ${row.actor} runs Claude sessions WITHOUT the sandbox${by}: they see the whole home directory`,
          this.link("#workers")) });
    }
    return notices;
  }

  /**
   * worker_question: an open question (ask_master) on a running ticket, either because master could
   * not take it when it was asked (question_asked data.master_state "offline" or "incapable": the
   * coordinator was not connected, or its client does not take questions), or because it is still
   * unanswered QUESTION_NOTICE_MINUTES after it was asked. One notice per question (key
   * question:<id>), ever: a sent one is recorded (notified_at, see recordQuestion) and never sent
   * again, also after the rule was off a while or a restart. None for a question that is answered
   * or closed first. It names the worker, the
   * ticket and the question's first QUESTION_EXCERPT characters, and the question id the operator
   * answers with (POST /api/questions/<id>/answer).
   */
  private async scanQuestions(settings: NotifySettings, now: number): Promise<Notice[]> {
    if (!settings.events.worker_question.enabled) return [];
    const before = new Date(now - QUESTION_NOTICE_MINUTES * this.minuteMs);
    const notices: Notice[] = [];
    for (const row of await this.sql`SELECT q.id, q.ticket_id, q.worker, q.body, q.asked_at, e.data->>'master_state' AS master
        FROM ticket_questions q JOIN tickets t ON t.id = q.ticket_id
        LEFT JOIN events e ON e.kind = 'question_asked' AND e.ticket_id = q.ticket_id AND e.data->>'question_id' = q.id::text
        WHERE q.status = 'open' AND t.status = 'running' AND q.notified_at IS NULL ORDER BY q.id`) {
      const unreachable = row.master === "offline" || row.master === "incapable";
      if (!unreachable && !(new Date(row.asked_at) < before)) continue;
      const key = `question:${row.id}`;
      this.active.add(key);
      if (this.handled.has(key) || this.questionSent.has(key)) continue;
      this.handled.add(key);
      const why = row.master === "offline" ? `${this.coordinatorLabel} is offline`
        : row.master === "incapable" ? `${this.coordinatorLabel} cannot receive questions`
        : `unanswered for ${Math.floor((now - Date.parse(iso(row.asked_at)!)) / this.minuteMs)} min`;
      notices.push({ key, event: "worker_question", severity: "info",
        text: compose("info", `❓ ${row.worker} asks about ${row.ticket_id} (question ${row.id}; ${why}): `
          + excerpt(row.body, QUESTION_EXCERPT, this.options.env), this.link(`#tickets/${encodeURIComponent(row.ticket_id)}`)) });
    }
    return notices;
  }

  // ---------- rate limits and delivery ----------

  private async send(notice: Notice, settings: NotifySettings, now: number) {
    // Its severity switched off: not sent, not recorded, not counted toward the cap; a timed
    // condition may fire once the severity is switched on again.
    if (!settings.severities[notice.severity]) {
      this.retries.delete(notice.key);
      this.handled.delete(notice.key);
      return;
    }
    // Its event switched off since the notice was made (a retry): not sent, and not retried.
    const rule = (settings.events as Record<string, { enabled: boolean } | undefined>)[notice.event];
    if (rule && !rule.enabled) {
      this.retries.delete(notice.key);
      this.handled.delete(notice.key);
      return;
    }
    // An offline notice (or its retry) whose worker was seen since it was judged (its presence
    // sequence moved: a pin, a heartbeat, a reconnect or a disconnect) is stale: dropped, and the
    // next scan judges the worker anew from a fresh snapshot. Nothing awaits between here and the
    // delivery.
    const judged = this.noticeSeqs.get(notice.key);
    if (judged && this.broker.presenceSeq(judged.name) !== judged.seq) {
      this.noticeSeqs.delete(notice.key);
      this.retries.delete(notice.key);
      this.handled.delete(notice.key);
      this.wake(this.wakeMs);
      return;
    }
    const last = this.lastSent.get(notice.key);
    if (last !== undefined && now - last < settings.cooldown_minutes * this.minuteMs) return;
    this.sentTimes = this.sentTimes.filter(at => now - at < this.minuteMs);
    if (this.sentTimes.length >= settings.max_per_minute) {
      if (this.suppressed === 0) {
        this.suppressedSince = now;
        if (this.timer) {
          clearTimeout(this.summaryTimer);
          this.summaryTimer = setTimeout(() => { this.summaryTimer = undefined; void this.tick(); }, this.minuteMs);
          this.summaryTimer.unref?.();
        }
      }
      this.suppressed++;
      if (severityRank(notice.severity) > severityRank(this.suppressedSeverity)) this.suppressedSeverity = notice.severity;
      return;
    }
    this.sentTimes.push(now);
    const outcome = await this.deliver(notice);
    if (outcome === "sent") {
      this.retries.delete(notice.key);
      this.lastSent.set(notice.key, now);
      if (notice.key.startsWith("offline:")) this.offlineSent.add(notice.key);
      if (notice.event === "sandbox_off") await this.recordSandbox(notice.key);
      if (notice.event === "worker_question") await this.recordQuestion(notice.key);
    } else if (outcome === "none") {
      // No bot or no recipients: nothing went out, so neither the cap nor the cooldown counts it,
      // and a timed condition may fire once recipients exist.
      this.sentTimes.pop();
      this.retries.delete(notice.key);
      this.handled.delete(notice.key);
    } else {
      // Telegram took it nowhere: try again after this.retryAfterMs, until the cooldown would have passed.
      const giveUpAt = this.retries.get(notice.key)?.giveUpAt
        ?? now + Math.max(settings.cooldown_minutes * this.minuteMs, 3 * this.retryAfterMs);
      this.retries.delete(notice.key);
      if (now + this.retryAfterMs < giveUpAt) this.retries.set(notice.key, { notice, due: now + this.retryAfterMs, giveUpAt });
      while (this.retries.size > MAX_RETRIES) this.retries.delete(this.retries.keys().next().value!);
    }
  }

  /**
   * Retries that are due and not already among this scan's notices. A timed condition that no
   * longer holds is dropped (a worker back online gets no stale offline notice); after a failed
   * step, when that is unknown, such retries wait.
   */
  private dueRetries(current: Notice[], now: number, failedStep: boolean): Notice[] {
    const keys = new Set(current.map(n => n.key));
    const due: Notice[] = [];
    for (const [key, retry] of this.retries) {
      if (now >= retry.giveUpAt) { this.retries.delete(key); continue; }
      if (TIMED_KEY.test(key) && !this.active.has(key)) {
        if (!failedStep) this.retries.delete(key);
        continue;
      }
      if (retry.due <= now && !keys.has(key)) due.push(retry.notice);
    }
    return due;
  }

  /** After a minute of suppression, one summary of what the cap held back (it does not count toward the cap). */
  private async flushSummary(settings: NotifySettings, now: number) {
    if (this.suppressed === 0 || now - this.suppressedSince < this.minuteMs) return;
    const count = this.suppressed;
    const severity = this.suppressedSeverity;
    this.suppressed = 0;
    this.suppressedSeverity = "info";
    await this.deliver({ key: `summary:${now}`, event: "summary", severity,
      text: compose(severity, `📦 ${count} more notification${count === 1 ? "" : "s"} suppressed (limit ${settings.max_per_minute}/min)`, this.link()) });
  }

  /**
   * "sent" when at least one recipient got it (or deliver reports no counts), "none" for
   * {sent: 0, failed: 0} (no bot or no recipients), "failed" when every recipient failed or deliver threw.
   */
  private async deliver(notice: Notice): Promise<"sent" | "none" | "failed"> {
    try {
      const result = await this.options.deliver(notice) as { sent?: unknown; failed?: unknown } | undefined;
      if (result && typeof result.sent === "number" && typeof result.failed === "number") {
        return result.sent > 0 ? "sent" : result.failed > 0 ? "failed" : "none";
      }
      return "sent";
    } catch (error) {
      this.fail(`delivery of ${notice.event}`, error);
      return "failed";
    }
  }

  /** Forget what can no longer matter: old send times and handled conditions that have ended. */
  private prune(settings: NotifySettings, now: number) {
    const keep = Math.max(settings.cooldown_minutes, 60) * this.minuteMs;
    for (const [key, at] of this.lastSent) if (now - at >= keep) this.lastSent.delete(key);
    for (const id of this.seenEvents) if (id <= this.eventCursor - LOOKBACK_IDS) this.seenEvents.delete(id);
    for (const id of this.seenMessages) if (id <= this.messageCursor - LOOKBACK_IDS) this.seenMessages.delete(id);
    // A notice's judged sequence is kept only while it waits for a retry.
    for (const key of this.noticeSeqs.keys()) if (!this.retries.has(key)) this.noticeSeqs.delete(key);
  }
}
