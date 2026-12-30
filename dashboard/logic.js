// Pure helpers for the dashboard (no DOM), so they can be unit-tested outside a browser.

import { setByNote } from "./tiers.js"; // g11 tiers

export const firstLine = text => (text ?? "").split("\n").find(line => line.trim()) ?? "";

/** Minutes between two ISO times (or until now), or null when it never started. */
export function duration(from, to, now = Date.now()) {
  if (!from) return null;
  const end = to ? new Date(to).getTime() : now;
  const minutes = Math.max(0, Math.round((end - new Date(from).getTime()) / 60000));
  if (minutes < 1) return "<1 min";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
}

/**
 * The conversation to open when none is chosen: the most recent one with unread messages, else
 * the most recent one, else the first. Recency is the id of its last message.
 */
export function defaultPeer(conversations, unread) {
  const recent = [...conversations].sort((a, b) => (b.last?.id ?? 0) - (a.last?.id ?? 0));
  const withUnread = recent.find(c => (unread[c.peer] ?? 0) > 0);
  if (withUnread) return withUnread.peer;
  return (recent[0]?.last ? recent[0] : conversations[0])?.peer ?? null;
}

/**
 * Whether a message event may replace a conversation's last message: the same message again (a
 * later copy, e.g. with delivered_at) or a newer one. Message ids grow in commit order, while a
 * message whose delivered_at write was retried streams late, after newer ones.
 */
export const newerMessage = (current, message) => !current || message.id >= current.id;

/**
 * Put a message event into a thread's items (kept in id order): a known id is updated in place,
 * an unknown one inserted where its id belongs. Returns "updated" or "added".
 */
export function mergeMessage(items, message) {
  const known = items.findIndex(m => m.id === message.id);
  if (known >= 0) {
    items[known] = { ...items[known], ...message };
    return "updated";
  }
  let at = items.length;
  while (at > 0 && items[at - 1].id > message.id) at--;
  items.splice(at, 0, message);
  return "added";
}

/** The phone card's meta line: worker, when assigned, and the duration only once it started. */
export function cardMeta(ticket, relative, now = Date.now()) {
  const parts = [ticket.worker, ticket.created_at ? `assigned ${relative(ticket.created_at)}` : "legacy ticket"];
  const took = duration(ticket.claimed_at, ticket.finished_at, now);
  if (took) parts.push(took);
  return parts.join(" · ");
}

/** Only finished tickets have a result or an ack state to show. */
export const hasResult = ticket => ticket.status === "done" || ticket.status === "failed";

/** Goal 20: a blocked ticket's "waiting on X, Y" (its dependencies not yet done), else "". */
export function waitingOn(ticket) {
  if (ticket?.status !== "blocked" || !Array.isArray(ticket.depends_on)) return "";
  const open = ticket.depends_on.filter(dep => dep.status !== "done").map(dep => dep.id);
  return open.length ? `waiting on ${open.join(", ")}` : "";
}

export const CLIENTS = { "codex-worker": "Codex worker", "gemini-worker": "Gemini worker", "claude-worker": "Claude worker",
  "claude-channel": "Claude Code", mcp: "MCP", unknown: "Unknown client" };
/**
 * Clients that run tickets on their own: they take stop, and chat during a ticket (Codex and the
 * Claude worker steer the ticket's turn or session, Gemini queues the next prompt).
 */
export const AUTONOMOUS_CLIENTS = new Set(["codex-worker", "gemini-worker", "claude-worker"]);
export const isAutonomous = client => AUTONOMOUS_CLIENTS.has(client);
export const clientLabel = client => CLIENTS[client] ?? "Not connected yet";

/** The UI name of an actor: the coordinator label when available, otherwise the actor ID. */
export const displayName = (id, coordinatorId, label) => (id === coordinatorId && label ? label : id);

/**
 * One line of presence. An actor pinned through /mcp has no live connection, so it shows as
 * active while its pin was seen recently (the broker decides the window and sets client "mcp").
 */
export function presenceText(status, relative) {
  if (status?.online && status.client === "mcp") return `Active via MCP · seen ${relative(status.last_seen)}`;
  if (status?.online) return `Online via ${clientLabel(status.client)}`;
  return status?.last_seen ? `Offline · last seen ${relative(status.last_seen)}` : "Offline";
}

/** A worker is assignable unless the broker marks it unavailable. */
export const canAssign = (entry, force = false) => !!entry && (entry.available !== false || force === true);

const quotaClock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** Offline already has a presence label. Other assignment blocks get a pill. */
export function availabilityBadge(entry, now = Date.now()) {
  if (entry?.available !== false || entry.kind === "offline" || entry.state === "stopped") return null; // g10 admin: stopped is muted, not an alarm
  if (entry.kind === "credits" || entry.kind === "billing") {
    return { status: "critical", icon: "⚠︎", label: "Unavailable: out of credits" };
  }
  if (entry.kind === "quota" || entry.kind === "rate_limit") {
    const reset = new Date(entry.until ?? NaN);
    let label = "Quota reached";
    if (Number.isFinite(reset.getTime())) {
      const today = new Date(now);
      const date = reset.toDateString() === today.toDateString() ? "" : reset.toLocaleDateString(undefined, {
        month: "short", day: "numeric", year: reset.getFullYear() === today.getFullYear() ? undefined : "numeric",
      }) + ", ";
      label += ` until ${date}${quotaClock.format(reset)}`;
    }
    return { status: "quota", icon: "◷", label };
  }
  return { status: "critical", icon: "⚠︎", label: "Unavailable" };
}

/**
 * g12 tiers: the worker card's "Sandbox off" warning when the Claude worker's model-config report
 * says its sessions run without the bubblewrap sandbox (model_config.sandbox "off"); sandbox_by
 * names the switch ("flag" --no-sandbox, "env" TICKET_CLAUDE_SANDBOX=off). Null otherwise.
 */
export function sandboxBadge(worker) {
  const config = worker?.model_config;
  if (config?.sandbox !== "off") return null;
  const by = config.sandbox_by === "flag" ? "--no-sandbox" : config.sandbox_by === "env" ? "TICKET_CLAUDE_SANDBOX=off" : null;
  return { status: "sandbox_off", icon: "⚠︎", label: "Sandbox off",
    title: `Sandbox off${by ? ` (${by})` : ""}: this worker's sessions see the whole home directory` };
}

/** Theme choices: no stored (or an unknown) value means light. */
export const THEMES = ["light", "dark", "system"];
export const themeChoice = stored => (THEMES.includes(stored) ? stored : "light");
/** The data-theme value for a choice; "system" follows prefers-color-scheme. */
export const resolveTheme = (choice, prefersDark) => (choice === "dark" || (choice === "system" && prefersDark) ? "dark" : "light");

/** The next option for a radio menu navigation key. */
export function radioMenuTarget(items, current, key) {
  const index = items.indexOf(current);
  if (key === "ArrowDown") return items[(index + 1) % items.length];
  if (key === "ArrowUp") return items[index <= 0 ? items.length - 1 : index - 1];
  if (key === "Home") return items[0];
  if (key === "End") return items.at(-1);
  return null;
}

export const ACCOUNTS_REFRESH_INTERVALS = {
  off: 0, "10s": 10_000, "30s": 30_000, "1m": 60_000, "5m": 300_000, "10m": 600_000, "30m": 1_800_000,
};

export const accountsRefreshChoice = stored =>
  typeof stored === "string" && Object.hasOwn(ACCOUNTS_REFRESH_INTERVALS, stored) ? stored : "off";
export const accountsRefreshLabel = choice => accountsRefreshChoice(choice) === "off" ? "Off" : choice;

/** Null pauses the timer. Zero starts one refresh immediately on resuming. */
export function accountsRefreshDelay(dueAt, now, hidden, running) {
  return dueAt === null || hidden || running ? null : Math.max(0, dueAt - now);
}

export function createAccountsRefreshScheduler(refresh, {
  now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, onError = () => {},
} = {}) {
  let hidden = false;
  let running = false;
  let interval = 0;
  let dueAt = null;
  let timer = null;

  function schedule() {
    if (timer !== null) clearTimer(timer);
    timer = null;
    const delay = accountsRefreshDelay(dueAt, now(), hidden, running);
    if (delay === 0) refreshNow().catch(onError);
    else if (delay !== null) timer = setTimer(schedule, delay);
  }

  async function refreshNow() {
    if (running || hidden) return;
    running = true;
    schedule();
    try {
      await refresh();
    } finally {
      running = false;
      dueAt = interval ? now() + interval : null;
      schedule();
    }
  }

  return {
    refreshNow,
    setDelay(delay) {
      interval = delay;
      dueAt = interval ? now() + interval : null;
      schedule();
    },
    setHidden(value) {
      hidden = value;
      schedule();
    },
  };
}

// ---------------------------------------------------------------- usage (spec section 8)

/** Reports older than this look muted and read "stale". */
export const STALE_MS = 30 * 60 * 1000;

/** Severity of a used percentage: below 70 normal, 70 to under 90 high, 90 or more critical. */
export const severity = percent => (percent >= 90 ? "critical" : percent >= 70 ? "high" : "normal");
/** The word that always accompanies a non-normal severity (color never carries it alone). */
export const SEVERITY_WORDS = { normal: "", high: "High", critical: "Near limit" };

/** "$12.40"; whole limits drop the cents ("$50"). */
export function money(value, { whole = false } = {}) {
  const cents = Math.round(value * 100) / 100;
  return whole && Number.isInteger(cents) ? `$${cents}` : `$${cents.toFixed(2)}`;
}

/** 1.2M, 950K, 3.4B, 812. */
export function compact(value) {
  for (const [size, unit] of [[1e9, "B"], [1e6, "M"], [1e3, "K"]]) {
    if (value >= size) return `${(Math.round((value / size) * 10) / 10).toString()}${unit}`;
  }
  return String(value);
}

const PERIODS = { session: "this session", day: "today", month: "this month" };
/** Display labels by window id, where the reported label reads better another way under a ring. */
const WINDOW_LABELS = { seven_day_fable: "Fable · 7 days" };

/** A window whose reset time has passed since the report starts again at 0 (as the broker's availability counts it). */
const windowUsed = (w, now) => (w.resets_at && Date.parse(w.resets_at) <= now ? 0 : w.used_percent);

/**
 * The ring meters a usage report shows: one per window, then API spend against its limit. Each is
 * {key, kind, label, percent, resets_at, window_minutes, caption, period}.
 */
export function usageMeters(usage, max = 4, now = Date.now()) {
  if (!usage) return [];
  const meters = (usage.windows ?? []).map(w => ({ key: w.id, kind: "window", label: WINDOW_LABELS[w.id] ?? w.label, percent: windowUsed(w, now),
    resets_at: w.resets_at, window_minutes: w.window_minutes, caption: null, period: null,
    ...(w.limiting === false ? { limiting: false } : {}) }));
  const spend = usage.spend;
  if (spend?.limit_usd) {
    const used = spend.used_usd ?? 0;
    meters.push({ key: "spend", kind: "spend", label: "API spend", percent: Math.min(100, (used / spend.limit_usd) * 100),
      resets_at: null, window_minutes: null, caption: `${money(used)} of ${money(spend.limit_usd, { whole: true })}`,
      period: spend.period ? PERIODS[spend.period] : null });
  }
  return meters.slice(0, max);
}

/** Without any meter, one stat figure: "$3.42 this session" or "1.2M tokens today"; else null. */
export function usageStat(usage) {
  if (!usage || usageMeters(usage).length) return null;
  const { spend, tokens } = usage;
  if (spend && spend.used_usd !== null && spend.used_usd !== undefined) {
    return { value: money(spend.used_usd), unit: spend.period ? PERIODS[spend.period] : "spent" };
  }
  if (tokens && tokens.total !== null && tokens.total !== undefined) {
    return { value: compact(tokens.total), unit: `tokens${tokens.period ? ` ${PERIODS[tokens.period]}` : ""}` };
  }
  return null;
}

export const isStale = (observedAt, now = Date.now()) => !observedAt || now - Date.parse(observedAt) > STALE_MS;

/** "resets 14:20" within a day, else "resets Mon"; "" without a reset time. */
export function resetText(resetsAt, now, formatTime, formatDay) {
  if (!resetsAt) return "";
  const at = new Date(resetsAt);
  if (at.getTime() <= now) return "has reset";
  return at.getTime() - now < 24 * 3600 * 1000 ? `resets ${formatTime(at)}` : `resets ${formatDay(at)}`;
}

/** "5 hours" -> "5-hour limit", "7 days" -> "7-day limit"; other labels get " limit". */
export function limitName(meter) {
  if (meter.kind === "spend") return "API spend";
  // "5 hours" is the 5-hour limit; "Fable · 7 days" is the 7-day Fable limit.
  const match = /^(?:(.+) · )?(\d+) (minute|hour|day|week)s?$/.exec(meter.label);
  return match ? `${match[2]}-${match[3]}${match[1] ? ` ${match[1]}` : ""} limit` : `${meter.label} limit`;
}

/** The ring's accessible name: "5-hour limit, 42% used, resets at 14:20". */
export function meterLabel(meter, formatTime, formatDay, now = Date.now()) {
  const parts = [limitName(meter), `${Math.round(meter.percent)}% used`];
  if (meter.caption) parts.push(meter.caption + (meter.period ? ` ${meter.period}` : ""));
  if (meter.resets_at) {
    const at = new Date(meter.resets_at);
    parts.push(at.getTime() <= now ? "has reset" : at.getTime() - now < 24 * 3600 * 1000 ? `resets at ${formatTime(at)}` : `resets ${formatDay(at)} at ${formatTime(at)}`);
  }
  const word = SEVERITY_WORDS[severity(meter.percent)];
  if (word) parts.push(word.toLowerCase());
  return parts.join(", ");
}

// ---------------------------------------------------------------- workers: tags, filter, sort

export const TAGS = { claude: "Claude", codex: "Codex", gemini: "Gemini", mcp: "MCP" };
const TAG_ORDER = { claude: 0, codex: 1, gemini: 2, mcp: 3 };

/**
 * An actor's tag: from its live or last client, else its pin's kind, else inferred from the id
 * (Codex or Gemini in the id, otherwise Claude). {tag, inferred}.
 */
export function actorTag(id, worker, session) {
  const client = worker?.client;
  if (client === "claude-channel" || client === "claude-worker") return { tag: "claude", inferred: false };
  if (client === "codex-worker") return { tag: "codex", inferred: false };
  if (client === "gemini-worker") return { tag: "gemini", inferred: false };
  if (client === "mcp") return { tag: "mcp", inferred: false };
  const kind = session?.kind ?? worker?.session?.kind;
  if (kind === "channel" || kind === "claude") return { tag: "claude", inferred: false };
  if (kind === "codex") return { tag: "codex", inferred: false };
  if (kind === "gemini") return { tag: "gemini", inferred: false };
  if (kind === "mcp") return { tag: "mcp", inferred: false };
  const tag = /codex/i.test(id) ? "codex" : /gemini/i.test(id) ? "gemini" : "claude";
  return { tag, inferred: true };
}

/**
 * The quota an actor uses, 0..100: the highest used_percent of its windows, else spend against
 * its limit, else null (no data).
 */
export function quotaOf(usage) {
  const windows = usage?.windows ?? [];
  if (windows.length) return Math.max(...windows.map(w => windowUsed(w, Date.now())));
  const spend = usage?.spend;
  if (spend?.limit_usd) return Math.min(100, ((spend.used_usd ?? 0) / spend.limit_usd) * 100);
  return null;
}

export const WORKER_FILTERS = ["all", "claude", "codex", "gemini"];
export const workerMatchesFilter = (entry, filter) => filter === "all" || entry.tag === filter;
export const WORKER_SORTS = ["tag", "quota-desc", "quota-asc", "name"];
export const workerFilter = stored => (WORKER_FILTERS.includes(stored) ? stored : "all");
export const workerSort = stored => (WORKER_SORTS.includes(stored) ? stored : "tag");

const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }) || a.id.localeCompare(b.id);
/** Quota with no-data entries last in either direction. */
function byQuota(direction) {
  return (a, b) => {
    if (a.quota === null || b.quota === null) return (a.quota === null) - (b.quota === null);
    return direction * (a.quota - b.quota);
  };
}

/**
 * Filter and order worker cards. entries: [{id, name, tag, quota}]. The coordinator
 * stays first whatever the sort, unless the filter excludes its tag. "all" shows every tag; the
 * Claude, Codex and Gemini filters show only that tag.
 */
export function arrangeWorkers(entries, coordinatorId, filter = "all", sort = "tag") {
  const shown = entries.filter(entry => workerMatchesFilter(entry, filter));
  const compare = {
    tag: (a, b) => (TAG_ORDER[a.tag] ?? 3) - (TAG_ORDER[b.tag] ?? 3) || byQuota(-1)(a, b) || byName(a, b),
    "quota-desc": (a, b) => byQuota(-1)(a, b) || byName(a, b),
    "quota-asc": (a, b) => byQuota(1)(a, b) || byName(a, b),
    name: byName,
  }[workerSort(sort)];
  return [...shown.filter(e => e.id === coordinatorId), ...shown.filter(e => e.id !== coordinatorId).sort(compare)];
}

/** Counts for the filter chips. */
export function tagCounts(entries) {
  return Object.fromEntries(WORKER_FILTERS.map(filter => [filter, entries.filter(entry => workerMatchesFilter(entry, filter)).length]));
}

// ---------------------------------------------------------------- worker model settings

/** An explicit null in a saved choice still means "use the client setting". */
export function modelConfigSelection(entry) {
  const { model = null, effort = null } = entry?.desired ?? entry?.reported?.current ?? {};
  return { model, effort };
}

function reportedModel(entry, id) {
  return entry?.reported?.models?.find(model => model.id === id);
}

export function modelConfigOptions(entry, selection = modelConfigSelection(entry)) {
  const models = [{ value: "", label: "Default (client setting)" },
    ...(entry?.reported?.models ?? []).map(model => ({ value: model.id, label: model.label }))];
  const efforts = [{ value: "", label: "Default" },
    ...(reportedModel(entry, selection.model)?.efforts ?? []).map(effort => ({ value: effort, label: effort }))];
  return { models, efforts };
}

export function modelConfigChange(entry, field, value) {
  if (field === "effort") return { model: modelConfigSelection(entry).model, effort: value };
  // Preserve a compatible saved effort. The previous model's reported default is not an override.
  const effort = entry.desired?.effort ?? null;
  return { model: value, effort: reportedModel(entry, value)?.efforts.includes(effort) ? effort : null };
}

/** "Subagents: hard (opus, high) · bulk (sonnet, high)", or "" when the worker reports none. */
export function subagentsText(subagents) {
  if (!Array.isArray(subagents) || !subagents.length) return "";
  return `Subagents: ${subagents.map(({ role, model, effort }) => `${role} (${model}${effort ? `, ${effort}` : ""})`).join(" · ")}`;
}

/** worker: its /api/overview entry; " · set by <who>" ends the note when the coordinator or an admin made the last change (g11 tiers). */
export function modelConfigStatus(entry, worker = null) {
  const note = modelConfigNote(entry);
  return note && entry?.status !== "unsupported" && entry?.reported ? note + setByNote(worker) : note; // g11 tiers
}

function modelConfigNote(entry) {
  const current = entry?.reported?.current;
  const model = reportedModel(entry, current?.model)?.label ?? current?.model ?? "Default (client setting)";
  const summary = current?.effort ? `${model} · effort ${current.effort}` : model;
  switch (entry?.status) {
    case "pending": return current ? `Applying… (was ${summary})` : "Applying…";
    case "restart": return "Saved · applies when the session restarts";
    case "unsupported": return "Update this worker's plugin to change its model";
    case "offline": return "Applies when the worker reconnects";
    // Fresh-context workers (Codex, the Claude worker) start each ticket with the chosen model.
    default: return current ? `Model: ${summary}${entry?.reported?.applies === "next_turn" ? " · from the next ticket or chat" : ""}`
      : "Waiting for this worker to report its models";
  }
}

/** The Accounts section's view: "cards" (default) or "table". */
export const accountsViewChoice = stored => (stored === "table" ? "table" : "cards");

/** The distinct tags of the actors using an account, in tag order. */
export function accountTags(tags) {
  return Object.keys(TAG_ORDER).filter(tag => tags.includes(tag));
}

const ACCOUNT_GROUPS = { claude: 0, codex: 1, gemini: 2 };
/** An account's tag group: its first Claude, Codex or Gemini tag; 3 (after the groups) without one. */
const accountGroup = tags => Math.min(3, ...tags.map(tag => ACCOUNT_GROUPS[tag] ?? 3));
/** No account reported, or an API key rather than a signed-in account. */
export const isKeyOrUnknownAccount = account => account == null || /^api[\s_-]?key$/i.test(account.trim());

/**
 * Compare two accounts, entries {account, tags, quota, name, id}: Claude, then Codex, then Gemini
 * (an account with none of them after the groups); inside a group, signed-in accounts before API-key
 * and unknown ones; then quota highest first, no data last; then by name. Entries that tie on all of
 * these compare equal, so a stable sort keeps their order.
 */
export function compareAccounts(a, b) {
  return accountGroup(a.tags) - accountGroup(b.tags)
    || isKeyOrUnknownAccount(a.account) - isKeyOrUnknownAccount(b.account)
    || byQuota(-1)(a, b) || byName(a, b);
}

/** Order the /api/accounts rows; tagsOf(row) gives the tags of the actors using the account. */
export function sortAccounts(rows, tagsOf = () => []) {
  const keyed = rows.map(row => ({ row, account: row.account, tags: tagsOf(row), quota: quotaOf(row.usage),
    id: row.actors[0] ?? "", name: row.account ?? row.actors[0] ?? "" }));
  return keyed.sort(compareAccounts).map(entry => entry.row);
}

// ---------------------------------------------------------------- Telegram notifications

export const NOTIFICATION_LEVELS = {
  error: { label: "Error" },
  warning: { label: "Warning" },
  info: { label: "Info" },
};
export const EVENT_SEVERITIES = {
  ticket_failed: ["error"], operator_message: ["info"], worker_availability: ["error", "warning", "info"],
  assign_forced: ["warning"], long_running: ["warning"], unacked_result: ["warning"], worker_offline: ["error", "info"],
  worker_model_set: ["info"], sandbox_off: ["warning"], // g12 tiers (ts/notify.ts)
  worker_question: ["info"], // g12 ask_master (ts/notify.ts)
};
export const NOTIFICATION_MINIMUMS = { info: "All", warning: "Warning and above", error: "Errors only" };

export const notificationEventMuted = (levels, switches) =>
  levels.length > 0 && levels.every(level => switches[level] === false);

export function acceptsNotificationSeverity(minimum, severity) {
  const levels = Object.keys(NOTIFICATION_MINIMUMS);
  const index = levels.indexOf(minimum);
  return index >= 0 && levels.indexOf(severity) >= index;
}

export const NOTIFICATION_EVENTS = [
  { id: "ticket_failed", label: "Ticket failed", description: "A worker reports a failed ticket." },
  { id: "operator_message", label: "Operator message", description: "The coordinator replies to you (its messages to the operator)." },
  { id: "worker_availability", label: "Worker availability", description: "A worker becomes unavailable (credits, billing, rate limit, quota) or available again." },
  { id: "assign_forced", label: "Forced assignment", description: "A ticket is forced onto an unavailable worker." },
  { id: "long_running", label: "Long-running ticket", description: "A ticket stays running past the threshold.", minutes: 60 },
  { id: "unacked_result", label: "Unacknowledged result", description: "A finished result remains unacknowledged past the threshold.", minutes: 30 },
  { id: "worker_offline", label: "Worker offline", description: "A worker with queued or running tickets stays disconnected past the threshold, even while pinned; then a back-online notice.", minutes: 5 },
  // g12 tiers: the broker's two new rules (ts/notify.ts), both on by default.
  { id: "worker_model_set", label: "Worker model set by coordinator", description: "The coordinator changed a worker's default model and effort (set_worker_model, before it became admin only). An admin's own changes send no notice." },
  { id: "sandbox_off", label: "Sandbox off", description: "A Claude worker session starts without its sandbox (--no-sandbox or the environment switch)." },
  // g12 ask_master (ts/notify.ts), on by default.
  { id: "worker_question", label: "Worker question", description: "A worker asks the ticket's coordinator a question that it cannot take (offline), or that stays unanswered for 10 minutes while its ticket runs." },
];
export const NOTIFICATION_MINUTES = { min: 1, max: 10080 };
export const NOTIFICATION_LIMITS = [
  { id: "cooldown_minutes", label: "Cooldown (minutes)", min: 1, max: 1440, defaultValue: 30 },
  { id: "max_per_minute", label: "Maximum per minute", min: 1, max: 60, defaultValue: 20 },
];

function settingsObject(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object.`);
  return value;
}

function settingsInteger(value, label, { min, max }) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

/** Fill in omitted settings with the contract defaults and validate supplied values. */
export function normalizeNotificationSettings(settings) {
  const input = settingsObject(settings, "Settings");
  const events = input.events === undefined ? {} : settingsObject(input.events, "Events");
  const severities = input.severities === undefined ? {} : settingsObject(input.severities, "Severities");
  const normalized = { events: {}, severities: {} };
  for (const [key, { label }] of Object.entries(NOTIFICATION_LEVELS)) {
    const value = severities[key] === undefined ? true : severities[key];
    if (typeof value !== "boolean") throw new Error(`${label} severity must be on or off.`);
    normalized.severities[key] = value;
  }
  for (const { id, label, minutes } of NOTIFICATION_EVENTS) {
    const event = events[id] === undefined ? {} : settingsObject(events[id], label);
    const { enabled = true, minutes: threshold = minutes } = event;
    if (typeof enabled !== "boolean") throw new Error(`${label} must be on or off.`);
    normalized.events[id] = { enabled };
    if (minutes !== undefined) normalized.events[id].minutes = settingsInteger(threshold, `${label} threshold (minutes)`, NOTIFICATION_MINUTES);
  }
  for (const limit of NOTIFICATION_LIMITS) {
    const value = input[limit.id] === undefined ? limit.defaultValue : input[limit.id];
    normalized[limit.id] = settingsInteger(value, limit.label, limit);
  }
  return normalized;
}

/** FormData-compatible reader. An absent checkbox is off; blank numbers fail the range check. */
export function notificationSettingsFromForm(fields) {
  const events = {};
  for (const { id, minutes } of NOTIFICATION_EVENTS) {
    events[id] = { enabled: fields.has(id) };
    if (minutes !== undefined) events[id].minutes = Number(fields.get(`${id}_minutes`));
  }
  const severities = Object.fromEntries(Object.keys(NOTIFICATION_LEVELS).map(key => [key, fields.has(`severity_${key}`)]));
  return normalizeNotificationSettings({ events, severities,
    ...Object.fromEntries(NOTIFICATION_LIMITS.map(({ id }) => [id, Number(fields.get(id))])) });
}

export function telegramCountdown(expiresAt, now = Date.now()) {
  const seconds = Math.ceil((Date.parse(expiresAt) - now) / 1000);
  return seconds > 0 ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}` : null;
}

export function telegramChatType(type) {
  if (type === "private") return "Private";
  if (type === "group" || type === "supergroup") return "Group";
  return "Telegram";
}

export const telegramRecipientLabel = recipient => recipient.title?.trim() || `${telegramChatType(recipient.chat_type)} chat`;

/** Accept only the expected Telegram deep link and retain just its pairing code. */
export function telegramPairingHref(value, parameter) {
  let url;
  try { url = new URL(value); } catch { return null; }
  const code = url.searchParams.get(parameter);
  if (url.protocol !== "https:" || url.host !== "t.me" || url.username || url.password
      || !/^\/[A-Za-z0-9_]+$/.test(url.pathname) || !code) return null;
  url.search = new URLSearchParams([[parameter, code]]).toString();
  url.hash = "";
  return url.href;
}

/** The inline message for a failed notifications request: a 502 means the broker could not reach Telegram. */
export function telegramFailureText(status, message, submittedToken = "") {
  if (status === 502) return "Telegram could not be reached from the broker. Check the broker’s internet access and try again.";
  return telegramErrorText(message, submittedToken);
}

export function telegramErrorText(message, submittedToken = "") {
  const text = submittedToken ? String(message).replaceAll(submittedToken, "[redacted]") : String(message);
  return text.replace(/\b\d{5,}:[A-Za-z0-9_-]+/g, "[redacted]");
}


// ---------------------------------------------------------------- dashboard navigation

const DASHBOARD_SECTIONS = {
  overview: "Overview", tickets: "Tickets", workers: "Workers", chat: "Chat", history: "History", usage: "Usage", settings: "Settings",
  leases: "Leases", // g8 leases
  identities: "Identities", // identities
};

export function dashboardSection(hash) {
  const requested = hash.replace(/^#/, "").split("/")[0];
  const id = Object.hasOwn(DASHBOARD_SECTIONS, requested) ? requested : "overview";
  return { id, label: DASHBOARD_SECTIONS[id] };
}

export function mobileDrawerState(open, action, mobile) {
  if (!mobile) return false;
  if (action === "toggle") return !open;
  if (action === "open") return true;
  if (["close", "escape", "nav"].includes(action)) return false;
  return open;
}

/** Intercept Tab only when focus would cross a drawer boundary. */
export function drawerFocusTarget(index, count, backwards) {
  if (!count) return null;
  if (index < 0) return backwards ? count - 1 : 0;
  if (backwards && index === 0) return count - 1;
  if (!backwards && index === count - 1) return 0;
  return null;
}

export function drawerSwipe(open, dx, dy) {
  if (Math.abs(dx) < 56 || Math.abs(dx) < 1.25 * Math.abs(dy)) return null;
  if (open && dx < 0) return "close";
  if (!open && dx > 0) return "open";
  return null;
}

// ---------------------------------------------------------------- token statistics

export const TOKEN_PALETTE = {
  light: ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647", "#8a8a8a"],
  dark: ["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b", "#0aac23", "#9887ef", "#eb6263", "#6f6f6f"],
};
export const OTHER_TOKEN_SERIES = Symbol("Other");

export function tokenSeriesSlots(order) {
  return new Map([...new Set(order)].slice(0, 8).map((id, slot) => [id, slot]));
}

export const tokenSeriesSlot = (slots, id) => slots.get(id) ?? 8;
export const tokenSeriesColor = (slots, id, theme) =>
  (TOKEN_PALETTE[theme] ?? TOKEN_PALETTE.light)[tokenSeriesSlot(slots, id)];

export function tokenChartSeries(rows, slots) {
  const grouped = rows.map(row => slots.has(row.key) ? row : { ...row, key: OTHER_TOKEN_SERIES });
  const { series, days } = pivotTokenDays(grouped);
  series.sort((a, b) => tokenSeriesSlot(slots, a) - tokenSeriesSlot(slots, b));
  return { series, days };
}

export function tokenModelOrder(rows) {
  return [...rows].sort((a, b) => b.total - a.total || String(a.key ?? "").localeCompare(String(b.key ?? ""))).map(row => row.key);
}

const tokenNumber = new Intl.NumberFormat();
export const formatTokens = (count, abbreviated = false) => count == null ? "—" : abbreviated ? compact(count) : tokenNumber.format(count);
export const formatTokenMoney = value => value == null ? "—" : money(value);
export const tokenShare = (part, total) => `${total > 0 ? (100 * part / total).toFixed(1) : "0.0"}%`;

export function pivotTokenDays(rows) {
  const series = new Set();
  const days = new Map();
  for (const { day, key, total } of rows) {
    series.add(key);
    if (!days.has(day)) days.set(day, { day, total: 0, values: new Map() });
    const bucket = days.get(day);
    bucket.values.set(key, (bucket.values.get(key) ?? 0) + total);
    bucket.total += total;
  }
  return {
    series: [...series].sort((a, b) => String(a ?? "").localeCompare(String(b ?? ""))),
    days: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)),
  };
}

export function ticketTokenMoney(tokens) {
  if (tokens?.spent_usd != null) return { label: "Spent (API key)", value: tokens.spent_usd };
  if (tokens?.api_equivalent_usd != null) return { label: "API-equivalent (estimate)", value: tokens.api_equivalent_usd };
  return { label: "Pricing", value: null };
}
