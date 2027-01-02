// Development server for the dashboard. It implements the dashboard HTTP API from
// docs/superpowers/specs/2026-12-04-postgres-chat-dashboard-design.md (sections 4 and 7) with
// in-memory fixtures and serves dashboard/ at /dashboard/. Runs on Bun or Node 18+:
//
//   [MOCK_COORDINATOR=master] bun dashboard/dev/mock-server.mjs [--port 8780] [--host 127.0.0.1] [--admin owner]
//                                     [--password mock-owner-password] [--no-simulate] [--coordinator-label master]
//                                     [--heavy]
//
// --heavy adds about 2,400 tickets in the shapes of a busy broker (heavy-fixtures.mjs).
// Sign in with the admin's ID and password (default "owner" / "mock-owner-password"); the admin
// "ops" has no password and cannot sign in until one is set. The Identities tab lists in-memory
// identities (admins, coordinators, the workers below, two revoked ones: one without history that can be deleted, one with). With simulation on, workers answer chat
// messages and newly assigned tickets are claimed and finished after a few seconds. The coordinator
// defaults to actor "A" and works through /mcp,
// so it is "Active via MCP" while its pin was seen in the last 5 minutes; the simulation uses it
// every two minutes.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { acceptsNotificationSeverity, EVENT_SEVERITIES, normalizeNotificationSettings, NOTIFICATION_MINIMUMS } from "../logic.js";
import { addHeavyFixtures } from "./heavy-fixtures.mjs";
import { AGY_MODELS, DEFAULT_TIERS, EFFORTS, KINDS, TIERS, effective, effortFits, isAgyModel, isKind, isModelId, isTier, resolveAlias } from "../tiers.js"; // g11 tiers

const { values: options } = parseArgs({ options: {
  port: { type: "string", default: "8780" },
  host: { type: "string", default: "127.0.0.1" },
  admin: { type: "string", default: process.env.MOCK_ADMIN ?? "owner" },
  password: { type: "string", default: process.env.MOCK_PASSWORD ?? "mock-owner-password" },
  "no-simulate": { type: "boolean", default: false },
  heavy: { type: "boolean", default: false },
  "coordinator-label": { type: "string", default: process.env.TICKET_COORDINATOR_LABEL ?? "" },
} });
const coordinatorId = process.env.MOCK_COORDINATOR?.trim() || "A";
const coordinatorLabel = options["coordinator-label"].trim() || coordinatorId;
const simulate = !options["no-simulate"];
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CSP = "default-src 'self'; frame-ancestors 'none'; base-uri 'none'";
const TYPES = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml", ".json": "application/json", ".md": "text/markdown; charset=utf-8",
  ".png": "image/png", ".webmanifest": "application/manifest+json" }; // g9 home: icons and manifest
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const MCP_ACTIVE = 5 * MINUTE;

class HttpError extends Error {
  /** extra: more fields for the JSON body (a lease conflict's conflicts and suggestion). */
  constructor(status, message, extra = {}) { super(message); this.status = status; this.extra = extra; }
}

const iso = ms => (ms == null ? null : new Date(ms).toISOString());
const digest = value => createHash("sha256").update(value).digest("hex");

// ---------------------------------------------------------------- fixtures

const start = Date.now();
const actors = {
  // account: what the watcher sent as X-Ticket-Account (the coordinator works through /mcp, which sends none).
  [coordinatorId]: { online: false, client: null, last_seen: start - 2 * MINUTE, account: null },
  worker1: { online: true, client: "claude-channel", last_seen: start, account: "owner@example.com" },
  worker2: { online: true, client: "claude-channel", last_seen: start, account: null },
  "worker1-codex": { online: true, client: "codex-worker", last_seen: start, account: null },
  // g10 admin: stopped cleanly 40 minutes ago and released its session (state "stopped").
  "worker2-codex": { online: false, client: "codex-worker", last_seen: start - 40 * MINUTE, account: null, stopped_at: start - 40 * MINUTE },
  "master-codex": { online: true, client: "codex-worker", last_seen: start, account: "master@example.com" },
  "worker1-gemini": { online: true, client: "gemini-worker", last_seen: start, account: "gemini@example.com" },
  B: { online: true, client: "codex-worker", last_seen: start, account: "builds@example.com" },
  C: { online: true, client: "claude-channel", last_seen: start, account: "owner@example.com" },
  "docs-3": { online: false, client: "claude-channel", last_seen: start - 5 * HOUR,
    account: "quota@example.com" },
  "review-4": { online: true, client: "codex-worker", last_seen: start, account: "builds@example.com" },
  "credits-5": { online: true, client: "codex-worker", last_seen: start, account: "credits@example.com", outOfCredits: true },
  "quota-6": { online: true, client: "claude-channel", last_seen: start, account: "quota@example.com" },
  "fable-7": { online: true, client: "claude-channel", last_seen: start, account: "owner@example.com" },
};
const CLIENT_SESSION_KINDS = { "codex-worker": "codex", "claude-channel": "channel", "gemini-worker": "gemini", mcp: "mcp" };
const workerIds = Object.keys(actors).filter(id => id !== coordinatorId);
const pins = new Map([
  [coordinatorId, { session: "mcp:static", kind: "mcp", pinned_at: start - 3 * 24 * HOUR, last_seen_at: start - 2 * MINUTE }],
  ...["worker1", "worker2", "worker1-codex"].map(id =>
    [id, { session: randomUUID(), kind: CLIENT_SESSION_KINDS[actors[id].client], pinned_at: start, last_seen_at: start }]),
  ["B", { session: randomUUID(), kind: "codex", pinned_at: start - 2 * 24 * HOUR, last_seen_at: start }],
  ["C", { session: randomUUID(), kind: "channel", pinned_at: start - 26 * HOUR, last_seen_at: start }],
  ["docs-3", { session: randomUUID(), kind: "channel", pinned_at: start - 4 * 24 * HOUR, last_seen_at: start - 5 * HOUR }],
  ["review-4", { session: randomUUID(), kind: "codex", pinned_at: start - 9 * HOUR, last_seen_at: start }],
  ["master-codex", { session: randomUUID(), kind: "codex", pinned_at: start - 6 * HOUR, last_seen_at: start }],
  ["credits-5", { session: randomUUID(), kind: "codex", pinned_at: start, last_seen_at: start }],
  ["quota-6", { session: randomUUID(), kind: "channel", pinned_at: start, last_seen_at: start }],
  ["fable-7", { session: randomUUID(), kind: "channel", pinned_at: start, last_seen_at: start }],
  ["worker1-gemini", { session: randomUUID(), kind: "gemini", pinned_at: start, last_seen_at: start }],
]);
// Usage reports (POST /v1/usage, spec section 8): the latest per actor, and samples for charts.
const ago = ms => iso(start - ms);
const ahead = ms => iso(start + ms);
const window = (id, label, used_percent, resets_in, window_minutes) =>
  ({ id, label, used_percent, resets_at: resets_in == null ? null : ahead(resets_in), window_minutes });
const usage = {
  // A Codex worker on a ChatGPT plan: normal 5-hour window, "High" 7-day window.
  B: { source: "codex-app-server", plan: "pro", windows: [window("primary", "5 hours", 42, 2 * HOUR + 20 * MINUTE, 300),
    window("secondary", "7 days", 71, 3 * 24 * HOUR, 10080)], spend: null, tokens: null, observed_at: ago(3 * MINUTE) },
  // Claude Code near its 5-hour limit.
  C: { source: "claude-statusline", plan: "max", windows: [window("five_hour", "5 hours", 93, 40 * MINUTE, 300),
    window("seven_day", "7 days", 35, 5 * 24 * HOUR, 10080), window("seven_day_fable", "7 days · Fable", 58, 5 * 24 * HOUR, 10080)],
    spend: null, tokens: null, observed_at: ago(1 * MINUTE) },
  // Last heard from two hours ago: stale.
  "docs-3": { source: "claude-statusline", plan: "pro", windows: [window("five_hour", "5 hours", 12, 3 * HOUR, 300),
    window("seven_day", "7 days", 8, 6 * 24 * HOUR, 10080)], spend: null, tokens: null, observed_at: ago(2 * HOUR) },
  "master-codex": { source: "codex-app-server", plan: "plus", windows: [window("primary", "5 hours", 25, HOUR, 300),
    window("secondary", "7 days", 22, 3 * 24 * HOUR, 10080)], spend: null, tokens: null, observed_at: ago(5 * MINUTE) },
  "credits-5": { source: "codex-app-server", plan: "pro", windows: [window("primary", "5 hours", 35, 2 * HOUR, 300),
    window("secondary", "7 days", 46, 4 * 24 * HOUR, 10080)], spend: null, tokens: null, observed_at: ago(5 * MINUTE) },
  "quota-6": { source: "claude-statusline", plan: "max", windows: [window("five_hour", "5 hours", 100, 2 * HOUR, 300),
    window("seven_day", "7 days", 87, 3 * 24 * HOUR, 10080), window("seven_day_fable", "7 days · Fable", 48, 4 * 24 * HOUR, 10080)],
    spend: null, tokens: null, observed_at: ago(MINUTE) },
  "worker1-gemini": { source: "gemini", plan: null, windows: [
    window("other_five_hour", "Claude/GPT · 5 hours", 64, 2 * HOUR, 300),
    window("other_weekly", "Claude/GPT · weekly", 52, 5 * 24 * HOUR, 10080),
    { ...window("gemini_five_hour", "Gemini · 5 hours", 27, 2 * HOUR, 300), limiting: false },
    { ...window("gemini_weekly", "Gemini · weekly", 33, 4 * 24 * HOUR, 10080), limiting: false },
  ], spend: null, tokens: null, observed_at: ago(2 * MINUTE) },
  "fable-7": { source: "claude-statusline", plan: "max", windows: [window("five_hour", "5 hours", 25, 2 * HOUR, 300),
    window("seven_day_fable", "7 days · Fable", 100, 2 * 24 * HOUR, 10080)], spend: null, tokens: null, observed_at: ago(MINUTE) },
  // An API key without a limit: a stat figure instead of a ring.
  [coordinatorId]: { source: "claude-statusline", plan: null, windows: [], spend: { used_usd: 3.42, limit_usd: null, period: "session" },
    tokens: null, observed_at: ago(4 * MINUTE) },
};
for (const value of Object.values(usage)) value.received_at = value.observed_at;
const usageAccounts = {};
let sampleId = 0;
const samples = [];
for (const [actor, value] of Object.entries(usage)) {
  usageAccounts[actor] = actors[actor].account;
  // Twelve hours of history, one sample every 30 minutes, ending with the latest report.
  for (let step = 24; step >= 0; step--) {
    const at = Date.parse(value.observed_at) - step * 30 * MINUTE;
    const { observed_at, received_at, ...data } = value;
    const scale = (24 - step) / 24;
    samples.push({ id: ++sampleId, actor, account: actors[actor].account, observed_at: iso(at),
      data: { ...data, windows: data.windows.map(w => ({ ...w, used_percent: Math.round(w.used_percent * scale * 10) / 10 })) } });
  }
}
const usageView = actor => (usage[actor] ? { ...usage[actor] } : null);
function publishUsage(actor) {
  const value = usage[actor];
  const first = value.windows[0];
  if (first) first.used_percent = Math.min(100, first.used_percent + 1);
  else if (value.spend?.limit_usd) value.spend.used_usd += 0.25;
  value.observed_at = value.received_at = iso(Date.now());
  const { observed_at, received_at, ...data } = value;
  samples.push({ id: ++sampleId, actor, account: actors[actor].account, observed_at, data: structuredClone(data) });
  broadcast("usage", { actor, account: actors[actor].account, usage: usageView(actor) });
}
if (simulate) {
  // B keeps working: its 5-hour window fills up a little every 20 seconds.
  setInterval(() => publishUsage("B"), 20_000).unref();
}

let lastUsageRefresh = -Infinity;
async function refreshUsage(response) {
  const now = Date.now();
  const retryAfter = Math.ceil((lastUsageRefresh + 10_000 - now) / 1000);
  if (retryAfter > 0) return send(response, 429, { error: "usage refresh limited", retry_after: retryAfter });

  lastUsageRefresh = now;
  const requested = workerIds.filter(id => usage[id] && presence(id).online);
  await new Promise(resolve => setTimeout(resolve, 1500));
  const pending = requested.filter(id => id === "C" || !presence(id).online);
  for (const id of requested) if (!pending.includes(id)) publishUsage(id);
  return send(response, 200, { requested: requested.length, reported: requested.length - pending.length, pending });
}

// Each pin stores the account its session reported on its last connect.
for (const [id, pin] of pins) pin.account = actors[id].account ?? null;
if (simulate) {
  // The coordinator's Claude Desktop calls /mcp now and then; each call refreshes the pin's last_seen_at.
  setInterval(() => {
    const pin = pins.get(coordinatorId);
    if (pin?.kind !== "mcp") return;
    const wasActive = presence(coordinatorId).online;
    pin.last_seen_at = Date.now();
    if (!wasActive) emitPresence(coordinatorId);
  }, 2 * MINUTE).unref();
}

let seq = 0;
let eventId = 0;
let messageId = 0;
const tickets = new Map();
const events = [];
const messages = [];

function addEvent(kind, actor, ticket_id, data = {}, at = Date.now()) {
  const event = { id: ++eventId, at, kind, actor, ticket_id: ticket_id ?? null, data };
  events.push(event);
  return event;
}

function addMessage(peer, sender, kind, body, ticket_id, at = Date.now(), delivered = true) {
  const message = { id: ++messageId, at, peer, sender, kind, body, ticket_id: ticket_id ?? null,
    delivered_at: delivered && actors[peer]?.online ? at : null };
  messages.push(message);
  addEvent(kind === "note" ? "note" : "message", sender, ticket_id,
    kind === "note" ? { message_id: message.id } : { message_id: message.id, peer, sender }, at);
  return message;
}

/** Creates a ticket and replays its lifecycle events at the given offsets (minutes before now). */
function fixture(id, worker, body, status, { created, claimed, finished, acked, result } = {}) {
  const at = minutes => (minutes == null ? null : start - minutes * MINUTE);
  const ticket = { seq: ++seq, id, worker, body, status, result: result ?? null, acknowledged: acked != null ? 1 : 0,
    created_at: at(created), claimed_at: at(claimed), finished_at: at(finished), acked_at: at(acked) };
  tickets.set(id, ticket);
  if (ticket.created_at != null) addEvent("assigned", coordinatorId, id, { worker, body }, ticket.created_at);
  if (ticket.claimed_at != null) addEvent("claimed", worker, id, {}, ticket.claimed_at);
  if (ticket.finished_at != null) addEvent("finished", worker, id, { status, result: ticket.result }, ticket.finished_at);
  if (ticket.acked_at != null) addEvent("acked", coordinatorId, id, {}, ticket.acked_at);
  return ticket;
}

fixture("legacy-import", "C", "Migrated ticket from the SQLite store", "done",
  { result: "Imported before timestamps existed.", acked: null });
tickets.get("legacy-import").acknowledged = 1;
const topics = [
  ["docs-api", "docs-3", "Document the dashboard API endpoints"],
  ["fix-login", "B", "Fix the sign-in rate limiter off-by-one"],
  ["review-pr-41", "review-4", "Review pull request 41 for SQL injection"],
  ["bench-ws", "C", "Benchmark WebSocket fan-out with 50 watchers"],
  ["lint-ts", "B", "Run the linter over ts/ and fix warnings"],
  ["triage-12", "C", "Triage issue 12: events replay twice"],
  ["pg-index", "review-4", "Check the events indexes on a 1M row table"],
  ["copy-edit", "docs-3", "Copy edit README.vi.md"],
];
let offset = 17 * 60;
for (let round = 0; round < 3; round++) {
  for (const [name, worker, body] of topics) {
    offset -= 23 + (round * 7 + name.length) % 31;
    const failed = (name.length + round) % 5 === 0;
    const created = offset + 6;
    fixture(`${name}-${round + 1}`, worker, `${body} (round ${round + 1}).\n\nKeep the change small and report how you verified it.`,
      failed ? "failed" : "done", {
        created, claimed: created - 1, finished: offset - 4,
        acked: round < 2 || !failed ? offset - 8 : null,
        result: failed ? "BLOCKED: the test database was not reachable from the sandbox."
          : `Done. Changed ${2 + round} files and ran bun test: all tests pass.`,
      });
  }
}
fixture("pg-migrate", "C", "Write migrate-sqlite and test it against a copy of production data", "done",
  { created: 95, claimed: 93, finished: 31, result: "Migration copied 412 tickets and 9 OAuth clients. Idempotent on rerun." });
fixture("ws-presence", "review-4", "Add presence events for watchers", "failed",
  { created: 70, claimed: 69, finished: 12, result: "BLOCKED: spec section 3 does not say what client a stale socket reports." });
fixture("dashboard-ui", "B", "Build the dashboard UI from the approved mockup.\n\nVanilla HTML, CSS and JS, no build step.", "running",
  { created: 52, claimed: 47 });
fixture("ssl-renew", "C", "Renew the staging certificate and check the ingress", "running", { created: 9, claimed: 8 });
fixture("docs-ops", "docs-3", "Write the operator guide for Reset session", "queued", { created: 21 });
fixture("review-pr-44", "review-4", "Review pull request 44", "queued", { created: 2 });
// File leases on the open tickets (the Leases view; docs/leases.md).
for (const [id, paths] of [["dashboard-ui", ["dashboard/**"]], ["ssl-renew", ["deploy/ingress/**", "deploy/certs/staging.pem"]],
  ["docs-ops", ["docs/ops.md"]], ["pg-migrate", ["ts/migrate-sqlite.ts", "ts/db.ts"]], ["review-pr-44", ["ts/dashboard.ts"]]]) {
  const ticket = tickets.get(id);
  ticket.lease = { paths, created_at: ticket.created_at ?? start, released_at: null, released_by: null, reason: null };
}
// g10 admin: a queued ticket left on the stopped worker, force-assigned past C's deploy/ingress/** lease
// (reassigning it to anyone but C is a lease conflict, with C as the follow-up suggestion).
fixture("ingress-notes", "worker2-codex", "Document the staging ingress annotations in deploy/ingress/README.md", "queued", { created: 45 });
tickets.get("ingress-notes").lease = { paths: ["deploy/ingress/README.md"], created_at: start - 45 * MINUTE, released_at: null, released_by: null, reason: null };
addEvent("lease_forced", "operator", "ingress-notes", { ticket: "ingress-notes", worker: "worker2-codex",
  conflicts: [{ actor: "C", ticket: "ssl-renew", paths: ["deploy/ingress/**", "deploy/certs/staging.pem"], status: "running" }] }, start - 45 * MINUTE);
addEvent("session_released", "worker2-codex", null, { actor: "worker2-codex", session_id_short: "c0dex123", failed_tickets: [], reason: "stop" }, start - 40 * MINUTE);
actors.B.current = "dashboard-ui";
actors.C.current = "ssl-renew";

// B runs the dashboard goal first, then takes the staging smoke check.
Object.assign(tickets.get("dashboard-ui"), { goal: "dashboard", size: "L" });
Object.assign(tickets.get("docs-ops"), { goal: "dashboard", size: "S" });
Object.assign(tickets.get("docs-api-2"), { goal: "dashboard", size: "M" });
Object.assign(tickets.get("ssl-renew"), { goal: "staging", size: "L" });
Object.assign(tickets.get("ingress-notes"), { goal: "staging", size: "M" });
Object.assign(tickets.get("pg-migrate"), { goal: "postgres" });
Object.assign(fixture("g28-review", "review-4", "Review the ETA display and filtering", "blocked", { created: 15 }),
  { size: "M", dependencies: ["dashboard-ui"] });
Object.assign(fixture("staging-smoke", "B", "Run the staging smoke check", "queued", { created: 2 }),
  { goal: "staging", size: "M" });

// g12 questions: ask_master questions (ts/questions.ts), as the broker stores them (ticket_questions).
// B's open question on dashboard-ui carries markup, which the dashboard must show as text.
const questions = [];
let questionSeq = 0;
function addQuestion(ticket, worker, body, { asked, wait = 5, answer, by = coordinatorId, answered, delivered, how, closed, reason } = {}) {
  const at = minutes => (minutes == null ? null : start - minutes * MINUTE);
  const q = { id: ++questionSeq, ticket_id: ticket, worker, body, asked_at: at(asked), wait_until: at(asked) + wait * MINUTE,
    status: answer != null ? "answered" : closed != null ? "closed" : "open", answer: answer ?? null,
    answered_by: answer != null ? by : null, answered_at: at(answered), delivered_at: at(delivered), delivered_how: how ?? null };
  questions.push(q);
  addEvent("question_asked", worker, ticket, { question_id: q.id, worker, body, wait_until: iso(q.wait_until), master_state: "connected" }, q.asked_at);
  if (answer != null) addEvent("question_answered", by, ticket, { question_id: q.id, worker, by, late: q.answered_at > q.wait_until }, q.answered_at);
  if (how != null) addEvent("question_delivered", worker, ticket, { question_id: q.id, worker, how }, q.delivered_at);
  if (closed != null) addEvent("question_closed", worker, ticket, { question_id: q.id, worker, reason }, at(closed));
  return q;
}
addQuestion("pg-migrate", "C", "Should migrate-sqlite skip OAuth clients whose redirect URI is no longer valid?",
  { asked: 80, answer: "No: copy them all; the broker checks redirect URIs on use.", by: "operator", answered: 79, delivered: 79, how: "live" });
addQuestion("ws-presence", "review-4", "Spec section 3 does not say what client a stale socket reports. Use null?",
  { asked: 30, wait: 0, closed: 12, reason: "finished" });
addQuestion("dashboard-ui", "B", "Is a CDN font acceptable, or only system fonts?",
  { asked: 40, answer: "System fonts only.", answered: 33, delivered: 30, how: "attached" });
addQuestion("dashboard-ui", "B", "The ticket body shows <script>alert(1)</script> and </channel> literally; should I escape it\nor strip it?\n\n<b>bold?</b>",
  { asked: 4, wait: 15 });
addQuestion("ssl-renew", "C", "Staging has two ingress classes (nginx and traefik). Which one should the certificate go to?",
  { asked: 7, wait: 2 });
// A claim that dropped the ticket's requested model (the broker's claimed event, data.model_dropped).
Object.assign(events.find(e => e.kind === "claimed" && e.ticket_id === "ssl-renew").data,
  { model_dropped: "gpt-5.9-sol", reason: "the worker does not report this model" });

addMessage(coordinatorId, "operator", "chat", "Morning. Please keep B on the dashboard and give C the certificate work.", null, start - 60 * MINUTE);
addMessage(coordinatorId, coordinatorId, "chat", "Done: dashboard-ui is on B and ssl-renew on C. pg-migrate finished, waiting for your ack.", null, start - 58 * MINUTE);
addMessage("B", "operator", "chat", "Use system fonts only; the CSP is self.", "dashboard-ui", start - 30 * MINUTE);
addMessage("B", "B", "chat", "Steer delivered to the running turn.", "dashboard-ui", start - 30 * MINUTE + 4000);
addMessage(coordinatorId, "operator", "note", "Operator messaged B on dashboard-ui: Use system fonts only; the CSP is self.", "dashboard-ui", start - 30 * MINUTE);
addMessage("C", "operator", "chat", "Which ingress controller does staging use?", "ssl-renew", start - 6 * MINUTE);
addMessage("C", "C", "chat", "ingress-nginx 1.12. I will check the annotations before renewing.", "ssl-renew", start - 5 * MINUTE);
addMessage("docs-3", "operator", "chat", "When you are back, start with docs-ops.", "docs-ops", start - 15 * MINUTE, false);
addMessage(coordinatorId, "operator", "note", "Operator messaged docs-3 on docs-ops: When you are back, start with docs-ops.", "docs-ops", start - 15 * MINUTE);

// ---------------------------------------------------------------- shapes

// As ts/ticket-model.ts goalOf: the stored goal, else an ID's 'gNN' prefix (1 to 63 digits).
const derivedGoal = t => /^(g\d{1,63})-/.exec(t.id)?.[1] ?? null;
const goalOf = t => t.goal ?? derivedGoal(t);
const OPEN_TICKET = new Set(["running", "queued", "blocked"]);
const MOCK_ESTIMATES = { S: [1.4, 3], M: [7.3, 15.1], L: [14.1, 23.3] };
const estimateOf = t => MOCK_ESTIMATES[t.size ?? t.tier ?? "M"].map(minutes => Math.round(minutes * MINUTE));

function ticketEstimate(t, now) {
  if (!OPEN_TICKET.has(t.status)) return null;
  const [p50_ms, p80_ms] = estimateOf(t);
  const estimate = { p50_ms, p80_ms, basis: "default", n: 0 };
  if (t.status !== "running" || t.claimed_at == null) return estimate;
  const elapsed_ms = Math.max(0, now - t.claimed_at);
  const overtime_ms = Math.max(0, elapsed_ms - p80_ms);
  const left_ms = overtime_ms > 0 ? [0, Math.max(MINUTE, 0.25 * p50_ms)]
    : [Math.max(0, p50_ms - elapsed_ms), Math.max(0, p80_ms - elapsed_ms)];
  return { ...estimate, elapsed_ms, left_ms, ...(overtime_ms ? { overtime_ms } : {}) };
}

// Share worker availability across all goals in each percentile scenario.
function mockFinishTimes(all, now, percentile) {
  const workerFree = new Map();
  const end = new Map();
  const open = all.filter(t => OPEN_TICKET.has(t.status)).sort((a, b) => a.seq - b.seq);
  const openIds = new Set(open.map(t => t.id));
  const waiting = new Set();
  function schedule(ticket, startAt) {
    const estimate = ticketEstimate(ticket, now);
    const duration = (estimate.left_ms ?? [estimate.p50_ms, estimate.p80_ms])[percentile];
    const finish = startAt + duration;
    workerFree.set(ticket.worker, Math.max(workerFree.get(ticket.worker) ?? now, finish));
    end.set(ticket.id, finish);
  }
  for (const ticket of open) {
    if (ticket.status === "running") schedule(ticket, now);
    else waiting.add(ticket);
  }
  while (waiting.size) {
    let next;
    let startAt = Infinity;
    for (const ticket of waiting) {
      const deps = (ticket.dependencies ?? []).filter(id => openIds.has(id));
      const ready = Math.max(workerFree.get(ticket.worker) ?? now, ...deps.map(id => end.get(id) ?? Infinity));
      if (ready < startAt) {
        next = ticket;
        startAt = ready;
      }
    }
    if (!next) break;
    schedule(next, startAt);
    waiting.delete(next);
  }
  return end;
}

function listGoals(now) {
  const all = [...tickets.values()];
  const ends = [mockFinishTimes(all, now, 0), mockFinishTimes(all, now, 1)];
  const groups = new Map();
  for (const t of all) {
    const goal = goalOf(t);
    if (!goal) continue;
    if (!groups.has(goal)) groups.set(goal, []);
    groups.get(goal).push(t);
  }
  const goals = [];
  for (const [goal, group] of groups) {
    const counts = Object.fromEntries(["done", "failed", "cancelled", ...OPEN_TICKET].map(status =>
      [status, group.filter(t => t.status === status).length]));
    const open = group.filter(t => OPEN_TICKET.has(t.status));
    const finished_at = open.length ? null : Math.max(...group.map(t => t.finished_at ?? 0));
    if (finished_at !== null && finished_at < now - 6 * HOUR) continue;
    const firstClaim = Math.min(...group.map(t => t.claimed_at ?? Infinity));
    const estimated = group.filter(t => t.status !== "cancelled");
    const weight = rows => rows.reduce((sum, t) => sum + estimateOf(t)[0], 0);
    const totalWeight = weight(estimated);
    const [p50, p80] = ends.map(end => Math.max(now, ...open.map(t => end.get(t.id))) - now);
    const eta_ms = Number.isFinite(p50) && Number.isFinite(p80) ? { p50, p80: Math.max(p50, p80) } : { p50: null, p80: null };
    goals.push({ goal, total: group.length, ...counts,
      added_late: group.filter(t => t.created_at > firstClaim).map(t => t.id),
      eta_ms, progress: totalWeight ? weight(group.filter(t => t.status === "done")) / totalWeight : 0,
      first_created_at: iso(Math.min(...group.map(t => t.created_at ?? now))), finished_at: iso(finished_at),
    });
  }
  // As ts/eta-service.ts: oldest goal first, then by name.
  goals.sort((a, b) => (a.first_created_at ?? "").localeCompare(b.first_created_at ?? "") || a.goal.localeCompare(b.goal));
  return { now, goals };
}

const ticketView = (t, now = Date.now()) => ({ seq: t.seq, id: t.id, worker: t.worker, body: t.body, status: t.status, result: t.result,
  acknowledged: t.acknowledged, created_at: iso(t.created_at), claimed_at: iso(t.claimed_at),
  finished_at: iso(t.finished_at), acked_at: iso(t.acked_at), tokens: ticketTokens(t.id), paths: t.lease?.paths ?? null,
  // g11 tiers: the tier, and the effective model, effort and their source (set at claim; null before).
  tier: t.tier ?? null, model: t.model ?? null, effort: t.effort ?? null, model_source: t.model_source ?? null,
  // g15 continue_of: the ticket it continues, the agent session, and how the follow-up continued (null otherwise).
  continue_of: t.continue_of ?? null, agent_session: t.agent_session ?? null, continued: t.continued ?? null,
  continue_note: t.continue_note ?? null,
  goal: goalOf(t), goal_derived: t.goal == null && derivedGoal(t) !== null, size: t.size ?? null,
  eta: ticketEstimate(t, now),
  // As the broker (ts/core.ts withDependsOn): depends_on only on a ticket with dependencies.
  ...(t.dependencies?.length ? { depends_on: t.dependencies.map(id => ({ id, status: tickets.get(id)?.status ?? "missing" })) } : {}),
});

// ---------------------------------------------------------------- file leases (as the broker, docs/leases.md)

/** Normalized globs ("./" collapses, a trailing "/" is "/**"), or a 400 naming the bad one. */
function leasePaths(value) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length < 1 || value.length > 50) throw new HttpError(400, "paths must be a list of 1..50 globs");
  return [...new Set(value.map((raw, index) => {
    const bad = why => new HttpError(400, `Invalid paths[${index}]: ${why}`);
    if (typeof raw !== "string" || !raw || raw.length > 200) throw bad("expected 1..200 characters");
    if (raw.includes("\\")) throw bad("backslashes are not allowed");
    if (raw.startsWith("/")) throw bad("expected a repo-relative path (no leading /)");
    const directory = raw.endsWith("/");
    const segments = [];
    for (const part of (directory ? raw.slice(0, -1) : raw).split("/")) {
      if (part === ".") continue;
      if (part === "") throw bad("empty path segment");
      if (part === "..") throw bad('".." is not allowed');
      if (part.includes("**") && part !== "**") throw bad('"**" must be a whole path segment');
      if (!(part === "**" && segments.at(-1) === "**")) segments.push(part);
    }
    if (directory && segments.at(-1) !== "**") segments.push("**");
    if (!segments.length) throw bad("empty path");
    return segments.join("/");
  }))];
}

function segmentsOverlap(p, q, i = 0, j = 0) {
  if (i === p.length && j === q.length) return true;
  if (p[i] === "*") return segmentsOverlap(p, q, i + 1, j) || (j < q.length && segmentsOverlap(p, q, i, j + 1));
  if (q[j] === "*") return segmentsOverlap(p, q, i, j + 1) || (i < p.length && segmentsOverlap(p, q, i + 1, j));
  if (i === p.length || j === q.length) return false;
  return (p[i] === "?" || q[j] === "?" || p[i] === q[j]) && segmentsOverlap(p, q, i + 1, j + 1);
}
function globsOverlap(a, b) {
  const x = a.split("/"), y = b.split("/");
  const go = (i, j) => {
    if (i === x.length && j === y.length) return true;
    if (x[i] === "**") return go(i + 1, j) || (j < y.length && go(i, j + 1));
    if (y[j] === "**") return go(i, j + 1) || (i < x.length && go(i + 1, j));
    if (i === x.length || j === y.length) return false;
    return segmentsOverlap(x[i], y[j]) && go(i + 1, j + 1);
  };
  return go(0, 0);
}

const leaseActive = t => Boolean(t.lease && t.lease.released_at == null && !t.acknowledged);
const leaseView = t => t.lease ? { active: leaseActive(t), paths: t.lease.paths, created_at: iso(t.lease.created_at),
  released_at: iso(t.lease.released_at), released_by: t.lease.released_by, reason: t.lease.reason } : null;
const activeLeases = () => [...tickets.values()].filter(leaseActive).sort((a, b) => a.seq - b.seq)
  .map(t => ({ ticket: t.id, actor: t.worker, paths: t.lease.paths, status: t.status, created_at: iso(t.lease.created_at) }));

function releaseLease(ticket, by, reason) {
  if (!ticket.lease || ticket.lease.released_at != null) return false;
  Object.assign(ticket.lease, { released_at: Date.now(), released_by: by, reason });
  return true;
}
const eventView = e => ({ ...e, at: iso(e.at) });
// g12 questions: GET /api/questions rows (late: answered after wait_until); the POST answer returns the broker's row.
const questionView = q => ({ id: q.id, ticket_id: q.ticket_id, worker: q.worker, body: q.body, asked_at: iso(q.asked_at),
  wait_until: iso(q.wait_until), status: q.status, answer: q.answer, answered_by: q.answered_by, answered_at: iso(q.answered_at),
  delivered_at: iso(q.delivered_at), delivered_how: q.delivered_how, late: q.answered_at != null && q.answered_at > q.wait_until });
const messageView = m => ({ ...m, at: iso(m.at), delivered_at: iso(m.delivered_at) });
/** As the broker: a watcher's presence, or for an /mcp pin, active while seen in the last 5 minutes. */
function presence(id) {
  const pin = pins.get(id);
  if (pin?.kind === "mcp" && !actors[id].online) {
    const online = Date.now() - pin.last_seen_at < MCP_ACTIVE;
    return { online, client: online ? "mcp" : actors[id].client ?? null, last_seen: iso(Math.max(pin.last_seen_at, actors[id].last_seen ?? 0)),
      account: pin.account ?? null };
  }
  // As the broker: the pin's account (stored on each connect), else the last one reported.
  return { online: actors[id].online, client: actors[id].client ?? null, last_seen: iso(actors[id].last_seen),
    account: pin ? pin.account ?? null : actors[id].account ?? null };
}
function sessionView(actor) {
  const pin = pins.get(actor);
  if (!pin) return null;
  const short = pin.session.startsWith("mcp:") ? `mcp:${pin.session.slice(4, 12)}` : pin.session.slice(0, 8);
  return { actor, session_id_short: short, kind: pin.kind,
    pinned_at: iso(pin.pinned_at), last_seen_at: iso(pin.last_seen_at), online: presence(actor).online, account: pin.account ?? null,
    usage: usageView(actor) };
}
const workerView = id => ({ id, ...presence(id), current_ticket: actors[id].current ?? null, session: sessionView(id), usage: usageView(id) });
/** g10 admin: "online", "stopped" (the worker stopped cleanly and released its session) or "offline", and since when it stopped. */
function workerState(id) {
  const { online } = presence(id);
  const stopped = !online && actors[id].stopped_at != null;
  return { state: online ? "online" : stopped ? "stopped" : "offline", stopped_at: stopped ? iso(actors[id].stopped_at) : null };
}

/** Assignment rules for the in-memory availability fixtures. */
function availability(id) {
  const actor = actors[id];
  const report = usage[id];
  const now = Date.now();
  const stale = report && now - Date.parse(report.observed_at) > 30 * MINUTE;
  const full = (report?.windows ?? []).filter(w => w.used_percent >= 100 && (!w.resets_at || Date.parse(w.resets_at) > now));
  const warnings = [];
  if (stale) warnings.push("Usage report is stale");
  if (full.some(w => w.id === "seven_day_fable")) warnings.push("Fable quota is at 100%");
  const quota = full.find(w => w.id !== "seven_day_fable" && w.limiting !== false);
  if (!presence(id).online) {
    return { available: false, reason: "Offline", kind: "offline", until: null, since: iso(actor.last_seen), warnings };
  }
  if (actor.outOfCredits) {
    return { available: false, reason: "Out of credits", kind: "credits", until: null, since: iso(start), warnings };
  }
  if (quota) {
    return { available: false, reason: `Quota reached (${quota.label})`, kind: "quota", until: quota.resets_at,
      since: report.observed_at, warnings };
  }
  return { available: true, reason: null, kind: "ok", until: null, since: null, warnings };
}

/** As the broker: one row per account (an actor without one gets its own row if it reported). */
function accountsView() {
  const rows = new Map();
  for (const actor of Object.keys(actors)) {
    const account = pins.has(actor) ? pins.get(actor).account ?? null : usageAccounts[actor] ?? null;
    if (account === null && !usage[actor]) continue;
    const key = account ?? `\u0000${actor}`;
    const row = rows.get(key) ?? { account, actors: [], latest: null };
    row.actors.push(actor);
    if (usage[actor] && (!row.latest || usage[actor].observed_at > usage[row.latest].observed_at)) row.latest = actor;
    rows.set(key, row);
  }
  return [...rows.values()]
    .sort((a, b) => (a.account === null) - (b.account === null) || (a.account ?? a.actors[0]).localeCompare(b.account ?? b.actors[0]))
    .map(row => {
      const statuses = row.actors.map(availability);
      const status = statuses.find(entry => entry.available) ?? statuses.find(entry => entry.kind !== "offline") ?? statuses[0];
      const warnings = [...new Set(statuses.flatMap(entry => entry.warnings))];
      return { account: row.account, actors: row.actors, usage: row.latest ? usageView(row.latest) : null,
        observed_at: row.latest ? usage[row.latest].observed_at : null, ...status, warnings };
    });
}

function usageHistory(query) {
  const raw = query.get("limit");
  const limit = raw ? Number(raw) : 500;
  if (!Number.isInteger(limit) || limit < 1 || limit > 5000) throw new HttpError(400, "Invalid limit");
  const since = query.get("since");
  if (since && Number.isNaN(Date.parse(since))) throw new HttpError(400, "Invalid since");
  const account = query.get("account");
  const items = samples.filter(s => (!account || s.account === account) && (!since || s.observed_at >= iso(Date.parse(since))))
    .sort((a, b) => a.observed_at.localeCompare(b.observed_at) || a.id - b.id);
  const slice = items.slice(0, limit);
  return { samples: slice, next_since: items.length > limit ? slice.at(-1).observed_at : null };
}

// ---------------------------------------------------------------- live stream

const streams = new Set();
function broadcast(type, data) {
  const chunk = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const response of streams) response.write(chunk);
}
const emit = event => broadcast("event", eventView(event));
const emitMessage = message => broadcast("message", messageView(message));
// As the broker: the SSE presence worker carries availability, state and stopped_at (not leases or queue_depth).
const emitPresence = id => broadcast("presence", { ...workerView(id), ...availability(id), ...workerState(id) });
setInterval(() => { for (const response of streams) response.write(": ping\n\n"); }, 25_000).unref();

function record(kind, actor, ticket, data) {
  const event = addEvent(kind, actor, ticket, data);
  emit(event);
  return event;
}
function say(peer, sender, kind, body, ticket) {
  const before = eventId;
  const message = addMessage(peer, sender, kind, body, ticket);
  emitMessage(message);
  for (const event of events.slice(before)) emit(event);
  return message;
}

// ---------------------------------------------------------------- operations

function finish(ticket, status, result) {
  ticket.status = status;
  ticket.result = result;
  ticket.finished_at = Date.now();
  if (actors[ticket.worker].current === ticket.id) actors[ticket.worker].current = null;
  closeQuestions(ticket.id, ticket.worker, "finished"); // g12 questions
  record("finished", ticket.worker, ticket.id, { status, result });
  emitPresence(ticket.worker);
  for (const next of [...tickets.values()].filter(t => t.worker === ticket.worker && t.status === "queued")) {
    if (simulate) setTimeout(() => claim(next), 1500).unref();
    break;
  }
}

function claim(ticket) {
  if (ticket.status !== "queued" || !actors[ticket.worker].online || actors[ticket.worker].current) return;
  ticket.status = "running";
  ticket.claimed_at = Date.now();
  applyEffective(ticket); // g11 tiers
  actors[ticket.worker].current = ticket.id;
  record("claimed", ticket.worker, ticket.id, {});
  emitPresence(ticket.worker);
  setTimeout(() => {
    if (ticket.status === "running") finish(ticket, "done", `Done. Simulated result for ${ticket.id}.`);
  }, 8000).unref();
}

function assign({ id, worker, body, force, paths, tier, model, effort, goal = null, size = null }) {
  if (typeof id !== "string" || !ID.test(id)) throw new HttpError(400, "Expected a ticket ID of letters, digits, dot, underscore or dash");
  if (typeof worker !== "string" || !workerIds.includes(worker)) throw new HttpError(400, "Unknown worker");
  if (typeof body !== "string" || !body.trim() || body.length > 8000) throw new HttpError(400, "Expected a body of 1 to 8000 characters");
  if (goal !== null && (typeof goal !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(goal))) throw new HttpError(400, "Invalid goal");
  if (size !== null && !["S", "M", "L"].includes(size)) throw new HttpError(400, "Invalid size");
  const requested = tierRequest(worker, { tier, model, effort }); // g11 tiers
  const existing = tickets.get(id);
  if (existing) {
    if (existing.worker === worker && existing.body === body && (existing.goal ?? null) === goal && (existing.size ?? null) === size) return existing;
    throw new HttpError(409, "Ticket ID already used for another assignment");
  }
  const status = availability(worker);
  if (!status.available && force !== true) throw new HttpError(409, `worker unavailable: ${status.reason}`);
  // File leases: another worker's active lease on these paths refuses the assignment unless forced.
  const wanted = leasePaths(paths);
  const conflicts = !wanted ? [] : [...tickets.values()].filter(t => leaseActive(t) && t.worker !== worker
    && t.lease.paths.some(held => wanted.some(path => globsOverlap(path, held))))
    .sort((a, b) => a.seq - b.seq).map(t => ({ actor: t.worker, ticket: t.id, paths: t.lease.paths, status: t.status }));
  if (conflicts.length && force !== true) {
    const holders = new Set(conflicts.map(c => c.actor));
    const holder = conflicts[0].actor;
    const queued = [...tickets.values()].filter(t => t.worker === holder && t.status === "queued").length;
    const suggestion = holders.size === 1 && availability(holder).available && queued <= 1
      ? `assign to ${holder} as a follow-up (it has ${queued} waiting)`
      : "split the ticket by files, or use a wip branch and a merge ticket";
    throw new HttpError(409, `paths leased by ${holder} (${conflicts[0].ticket})`, { conflicts, suggestion });
  }
  const ticket = { seq: ++seq, id, worker, body, goal, size, status: "queued", result: null, acknowledged: 0,
    created_at: Date.now(), claimed_at: null, finished_at: null, acked_at: null,
    lease: wanted ? { paths: wanted, created_at: Date.now(), released_at: null, released_by: null, reason: null } : null,
    ...requested }; // g11 tiers
  tickets.set(id, ticket);
  record("assigned", coordinatorId, id, { worker, body, ...(wanted ? { paths: wanted } : {}),
    ...(requested.tier ? { tier: requested.tier } : {}), ...(requested.req_model ? { model: requested.req_model } : {}),
    ...(requested.req_effort ? { effort: requested.req_effort } : {}) }); // g11 tiers
  if (conflicts.length) record("lease_forced", "operator", id, { ticket: id, worker, conflicts });
  if (simulate) setTimeout(() => claim(ticket), 2000).unref();
  return ticket;
}

// ---------------------------------------------------------------- g10 admin: reassign and cancel a queued ticket

/** A queued ticket, else 404 or the 409 the contract names. */
function queuedTicket(id) {
  const ticket = tickets.get(id);
  if (!ticket) throw new HttpError(404, "Ticket not found");
  if (ticket.status !== "queued") throw new HttpError(409, `ticket ${id} is ${ticket.status}; use Stop for a running ticket`);
  return ticket;
}

/** Other tickets' active leases that the ticket's paths would overlap on the new worker. */
function reassignConflicts(ticket, worker) {
  if (!leaseActive(ticket)) return [];
  return [...tickets.values()].filter(t => t !== ticket && leaseActive(t) && t.worker !== worker
    && t.lease.paths.some(held => ticket.lease.paths.some(path => globsOverlap(path, held))))
    .sort((a, b) => a.seq - b.seq).map(t => ({ actor: t.worker, ticket: t.id, paths: t.lease.paths, status: t.status }));
}

/** As the broker's reassign_task: 400 for the worker and force first, then 404, 409 not queued, same worker, availability, leases. */
function reassign(id, { worker, force }) {
  if (typeof worker !== "string" || !workerIds.includes(worker)) throw new HttpError(400, "Unknown worker ID");
  if (force !== undefined && typeof force !== "boolean") throw new HttpError(400, "force must be a boolean");
  const ticket = queuedTicket(id);
  if (worker === ticket.worker) throw new HttpError(409, `ticket ${id} is already assigned to ${worker}`);
  const status = availability(worker);
  if (!status.available && force !== true) throw new HttpError(409, `worker unavailable: ${status.reason}`);
  const conflicts = reassignConflicts(ticket, worker);
  if (conflicts.length && force !== true) {
    const holders = new Set(conflicts.map(c => c.actor));
    const holder = conflicts[0].actor;
    const queued = [...tickets.values()].filter(t => t.worker === holder && t.status === "queued").length;
    const suggestion = holders.size === 1 && availability(holder).available && queued <= 1
      ? `assign to ${holder} as a follow-up (it has ${queued} waiting)`
      : "split the ticket by files, or use a wip branch and a merge ticket";
    throw new HttpError(409, `paths leased by ${holder} (${conflicts[0].ticket})`, { conflicts, suggestion });
  }
  const from = ticket.worker;
  ticket.worker = worker;
  // forced is true only when force overrode something (availability or a lease), as the broker records it.
  record("ticket_reassigned", "operator", id, { ticket: id, from, to: worker, forced: !status.available || conflicts.length > 0 });
  if (!status.available) record("assign_forced", "operator", id, { worker, reason: status.reason, by: "operator" });
  if (conflicts.length) record("lease_forced", "operator", id, { ticket: id, worker, conflicts });
  emitPresence(from);
  emitPresence(worker);
  if (simulate) setTimeout(() => claim(ticket), 2000).unref();
  return ticket;
}

/** As the broker's cancel_task: cancelled counts as acknowledged, has no result, and its lease is released ("cancelled"). */
function cancelTicket(id, { reason }) {
  if (typeof reason !== "string" || !reason.trim() || [...reason].length > 500) throw new HttpError(400, "Invalid or missing text field");
  const ticket = queuedTicket(id);
  ticket.status = "cancelled";
  ticket.finished_at = ticket.acked_at = Date.now();
  ticket.acknowledged = 1;
  record("ticket_cancelled", "operator", id, { ticket: id, worker: ticket.worker, reason, by: "operator" });
  if (releaseLease(ticket, "operator", "cancelled")) {
    record("lease_released", "operator", id, { ticket: id, worker: ticket.worker, reason: "cancelled" });
  }
  emitPresence(ticket.worker);
  return ticket;
}

function acknowledge(id) {
  const ticket = tickets.get(id);
  if (!ticket) throw new HttpError(404, "Ticket not found");
  if (!["done", "failed"].includes(ticket.status)) throw new HttpError(409, "Ticket has no result yet");
  if (!ticket.acknowledged) {
    ticket.acknowledged = 1;
    ticket.acked_at = Date.now();
    releaseLease(ticket, "operator", "acked");
    record("acked", coordinatorId, id, {});
  }
  return ticket;
}

function chatBody(body) {
  if (typeof body !== "string" || !body.trim() || body.length > 12000) {
    throw new HttpError(400, "Expected a message of 1 to 12000 characters");
  }
  return body;
}

function optionalTicket(value) {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || !tickets.has(value)) throw new HttpError(400, "Unknown ticket");
  return value;
}

function simulateReply(peer, ticket) {
  if (!simulate || !actors[peer].online) return;
  const actor = actors[peer];
  setTimeout(() => {
    let body;
    if (actor.client === "codex-worker") {
      body = actor.current ? "Steer delivered to the running turn." : "No running turn to steer; assign a ticket instead.";
    } else if (peer === coordinatorId) {
      body = "Understood. I will update the plan and tell the workers.";
    } else {
      body = "Got it. I will take that into account.";
    }
    say(peer, peer, "chat", body, actor.current ?? ticket);
  }, 1200).unref();
}

function postMessage({ peer, body, ticket_id }) {
  if (typeof peer !== "string" || !actors[peer]) throw new HttpError(400, "Unknown peer");
  const text = chatBody(body);
  const ticket = optionalTicket(ticket_id);
  const message = say(peer, "operator", "chat", text, ticket);
  let note = null;
  if (peer !== coordinatorId) {
    note = say(coordinatorId, "operator", "note", `Operator messaged ${peer}${ticket ? ` on ${ticket}` : ""}: ${text}`, ticket);
  }
  simulateReply(peer, ticket);
  return { message: messageView(message), note: note && messageView(note) };
}

// ---------------------------------------------------------------- g12 questions

/** As the broker: a ticket's open question closes unanswered when it finishes, is stopped or its session reset. */
function closeQuestions(ticket, by, reason) {
  for (const q of questions.filter(q => q.ticket_id === ticket && q.status === "open")) {
    q.status = "closed";
    record("question_closed", by, ticket, { question_id: q.id, worker: q.worker, reason });
  }
}

function listQuestions(query) {
  const ticket = query.get("ticket") || null;
  const status = query.get("status") || null;
  if (ticket !== null && !ID.test(ticket)) throw new HttpError(400, "Expected a short ASCII ticket ID");
  if (status !== null && !["open", "answered", "closed"].includes(status)) throw new HttpError(400, "Invalid status");
  if (ticket === null && status !== "open") throw new HttpError(400, "Expected ticket, or status=open");
  return { questions: questions.filter(q => (ticket === null || q.ticket_id === ticket) && (status === null || q.status === status))
    .sort((a, b) => a.id - b.id).map(questionView) };
}

/** POST /api/questions/:id/answer {body}: the operator answers an open question (answer_question by "operator"). */
function answerQuestion(id, { body }) {
  if (typeof body !== "string" || !body.trim() || [...body].length > 4000) throw new HttpError(400, "Invalid or missing text field");
  const q = questions.find(q => q.id === id);
  if (!q) throw new HttpError(404, "Question not found");
  if (q.status === "answered") throw new HttpError(409, `question ${id} is already answered (by ${q.answered_by})`);
  if (q.status !== "open") throw new HttpError(409, `question ${id} is ${q.status}: its ticket ${q.ticket_id} no longer waits for it`);
  Object.assign(q, { status: "answered", answer: body, answered_by: "operator", answered_at: Date.now() });
  const late = q.answered_at > q.wait_until;
  record("question_answered", "operator", q.ticket_id, { question_id: id, worker: q.worker, by: "operator", late });
  say(coordinatorId, "operator", "note", `Operator answered ${q.worker}'s question ${id} on ${q.ticket_id}: ${body}`, q.ticket_id);
  // The worker's adapter reports the delivery (question_delivered): the first report is an event, as on the broker.
  if (simulate && actors[q.worker]?.online) {
    setTimeout(() => {
      if (q.delivered_at) return;
      Object.assign(q, { delivered_at: Date.now(), delivered_how: late ? "late" : "live" });
      record("question_delivered", q.worker, q.ticket_id, { question_id: id, worker: q.worker, how: q.delivered_how });
    }, 1500).unref();
  }
  const { late: _late, ...row } = questionView(q);
  return { ...row, notified_at: null };
}

function stop(worker, { ticket_id }) {
  if (!workerIds.includes(worker)) throw new HttpError(404, "Unknown worker");
  const ticket = typeof ticket_id === "string" ? tickets.get(ticket_id) : undefined;
  if (!ticket || ticket.worker !== worker || ticket.status !== "running") {
    throw new HttpError(409, "That ticket is not running on this worker");
  }
  const canStop = actors[worker].online && ["codex-worker", "gemini-worker"].includes(actors[worker].client);
  if (!canStop) say(worker, "operator", "chat", `Operator asks you to stop work on ${ticket.id}`, ticket.id);
  record("stop", "operator", ticket.id, { worker });
  closeQuestions(ticket.id, "operator", "stopped"); // g12 questions
  say(coordinatorId, "operator", "note", `Operator stopped ${worker} on ${ticket.id}`, ticket.id);
  if (canStop && simulate) {
    setTimeout(() => {
      if (ticket.status !== "running") return;
      finish(ticket, "failed", "Stopped by operator");
      say(worker, worker, "chat", `Stopped ticket ${ticket.id}: the turn was interrupted and the ticket reported as failed.`, ticket.id);
    }, 1000).unref();
  }
  return { ok: true, delivered: canStop ? "stop" : "message" };
}

const RESET_RESULT = "Session reset by operator: the session that claimed this ticket was replaced. "
  + "Inspect the workspace before retrying.";

function resetSession(actor) {
  if (!actors[actor]) {
    // identities: a live coordinator or worker issued here has no fixture actor; it has no pin either.
    const identity = identities.get(actor);
    if (!identity || identity.role === "admin" || identity.revoked_at) throw new HttpError(404, "Unknown actor");
    record("session_reset", "operator", null, { actor, session_id_short: null, failed_tickets: [] });
    return { ok: true, actor, failed_tickets: [] };
  }
  const pin = pins.get(actor);
  pins.delete(actor);
  // As the broker does: the replaced session's running tickets fail; queued ones wait.
  const failed = [...tickets.values()].filter(t => t.worker === actor && t.status === "running").sort((a, b) => a.seq - b.seq);
  for (const ticket of failed) {
    ticket.status = "failed";
    ticket.result = RESET_RESULT;
    ticket.finished_at = Date.now();
    closeQuestions(ticket.id, "operator", "reset"); // g12 questions
    record("finished", "operator", ticket.id, { status: "failed", result: RESET_RESULT });
  }
  if (actors[actor].current && failed.some(t => t.id === actors[actor].current)) actors[actor].current = null;
  const failedTickets = failed.map(t => t.id);
  record("session_reset", "operator", null, { actor, session_id_short: pin ? sessionView(actor)?.session_id_short ?? null : null,
    failed_tickets: failedTickets });
  if (actors[actor].online) {
    actors[actor].online = false;
    emitPresence(actor);
  }
  if (simulate) {
    // The client starts again with a new session after a moment and pins it. /mcp activity
    // writes no presence row, a watcher's connect does.
    setTimeout(() => {
      const mcp = pin?.kind === "mcp";
      pins.set(actor, { session: mcp ? "mcp:static" : randomUUID(), kind: mcp ? "mcp" : CLIENT_SESSION_KINDS[actors[actor].client],
        pinned_at: Date.now(), last_seen_at: Date.now(), account: mcp ? null : actors[actor].account });
      if (!mcp) {
        actors[actor].online = true;
        actors[actor].last_seen = Date.now();
        record("presence", actor, null, { worker: actor, online: true, client: actors[actor].client });
      }
      emitPresence(actor);
      scheduleModelApply(actor);
    }, 3000).unref();
  }
  return { ok: true, actor, failed_tickets: failedTickets };
}

// ---------------------------------------------------------------- queries

function limitOf(query) {
  const raw = query.get("limit");
  if (raw == null || raw === "") return 50;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new HttpError(400, "limit must be a positive integer");
  return Math.min(value, 200);
}
function cursorOf(query, name) {
  const raw = query.get(name);
  if (raw == null || raw === "") return Infinity;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new HttpError(400, `${name} must be a positive integer`);
  return value;
}
function page(items, limit, key) {
  const slice = items.slice(0, limit);
  return { slice, next: items.length > limit ? slice.at(-1)[key] : null };
}

function startOfToday() {
  const day = new Date();
  day.setHours(0, 0, 0, 0);
  return day.getTime();
}

function overview() {
  const all = [...tickets.values()];
  const today = startOfToday();
  const now = Date.now();
  const counts = {
    queued: all.filter(t => t.status === "queued").length,
    running: all.filter(t => t.status === "running").length,
    done_today: all.filter(t => t.status === "done" && t.finished_at >= today).length,
    failed_today: all.filter(t => t.status === "failed" && t.finished_at >= today).length,
    cancelled_today: all.filter(t => t.status === "cancelled" && t.finished_at >= today).length, // g10 admin
    awaiting_ack: all.filter(t => ["done", "failed"].includes(t.status) && !t.acknowledged).length,
  };
  const attention = [];
  for (const t of all.sort((a, b) => b.seq - a.seq)) {
    if (t.status === "failed" && !t.acknowledged) {
      attention.push({ ticket_id: t.id, worker: t.worker, reason: "failed", detail: (t.result ?? "").split("\n")[0].slice(0, 200) });
    } else if (t.status === "done" && !t.acknowledged) {
      attention.push({ ticket_id: t.id, worker: t.worker, reason: "awaiting_ack", detail: "Finished; waiting for acknowledgement" });
    } else if (t.status === "running" && t.claimed_at != null && now - t.claimed_at >= 30 * MINUTE) {
      attention.push({ ticket_id: t.id, worker: t.worker, reason: "long_running",
        detail: `Running for ${Math.floor((now - t.claimed_at) / MINUTE)} minutes` });
    } else if (t.status === "queued" && !presence(t.worker).online) {
      attention.push({ ticket_id: t.id, worker: t.worker, reason: "worker_offline", detail: `${t.worker} is offline` });
    }
  }
  const hour = new Date(now);
  hour.setMinutes(0, 0, 0);
  const throughput = [];
  // 12 hourly buckets ending with the current, partial hour (as the broker does).
  for (let i = 11; i >= 0; i--) {
    const from = hour.getTime() - i * HOUR;
    const inHour = all.filter(t => t.finished_at != null && t.finished_at >= from && t.finished_at < from + HOUR);
    throughput.push({ hour: iso(from), done: inHour.filter(t => t.status === "done").length,
      failed: inHour.filter(t => t.status === "failed").length });
  }
  const leases = activeLeases();
  return { counts, workers: workerIds.map(id => ({ ...workerView(id), ...availability(id), ...workerState(id), // g10 admin: state
    leases: leases.filter(l => l.actor === id).map(({ ticket, paths, status }) => ({ ticket, paths, status })),
    queue_depth: all.filter(t => t.worker === id && t.status === "queued").length,
    model_config: { set_by: modelConfigSetBy(id), ...sandboxView(id) } })), attention, throughput, // g11 tiers, g12: sandbox
    open_questions: questions.filter(q => q.status === "open").length }; // g12 questions
}

function listTickets(query) {
  const now = Date.now();
  const goal = query.get("goal");
  const status = query.get("status") || "";
  if (status && !["queued", "blocked", "running", "done", "failed", "cancelled", "awaiting_ack"].includes(status)) throw new HttpError(400, "Unknown status"); // g10 admin: cancelled
  const worker = query.get("worker") || "";
  const q = (query.get("q") || "").toLowerCase();
  const before = cursorOf(query, "before_seq");
  const items = [...tickets.values()].filter(t => t.seq < before
    && (!goal || goalOf(t) === goal)
    && (!status || (status === "awaiting_ack" ? ["done", "failed"].includes(t.status) && !t.acknowledged : t.status === status))
    && (!worker || t.worker === worker)
    && (!q || t.id.toLowerCase().includes(q) || t.body.toLowerCase().includes(q)))
    .sort((a, b) => b.seq - a.seq);
  const { slice, next } = page(items, limitOf(query), "seq");
  return { now, tickets: slice.map(t => ticketView(t, now)), next_before_seq: next };
}

function listEvents(query) {
  const kind = query.get("kind") || "";
  const ticket = query.get("ticket_id") || "";
  const actor = query.get("actor") || "";
  const before = cursorOf(query, "before_id");
  const items = events.filter(e => e.id < before && (!kind || e.kind === kind)
    && (!ticket || e.ticket_id === ticket) && (!actor || e.actor === actor)).sort((a, b) => b.id - a.id);
  const { slice, next } = page(items, limitOf(query), "id");
  return { events: slice.map(eventView), next_before_id: next };
}

function listMessages(query) {
  const peer = query.get("peer");
  if (!peer || !actors[peer]) throw new HttpError(400, "Unknown peer");
  const before = cursorOf(query, "before_id");
  const items = messages.filter(m => m.peer === peer && m.id < before).sort((a, b) => b.id - a.id);
  const { slice, next } = page(items, limitOf(query), "id");
  return { messages: slice.reverse().map(messageView), next_before_id: next };
}

function conversations() {
  return Object.keys(actors).map(peer => {
    const last = messages.filter(m => m.peer === peer).at(-1);
    const { online, client, last_seen, account } = presence(peer);
    return { peer, online, client, last_seen, account, usage: usageView(peer), last: last ? messageView(last) : null };
  });
}

// ---------------------------------------------------------------- identities (as the broker's Identities API)

const ROLES = ["admin", "coordinator", "worker"];
const SIGN_IN_REFUSED = "ID or password not accepted";
const LIMIT_FAILURES = 10;
const LIMIT_WINDOW = 15 * MINUTE;
/**
 * id -> {id, role, label, source, revoked_at, password (sha256 here; argon2id in the broker),
 * password_changed_at, marker (changes with the password: sessions bound to an old one end)}.
 */
const identities = new Map();
function addIdentity(id, role, { label = null, source = "db", password = null, changed = null, revoked = null } = {}) {
  identities.set(id, { id, role, label, source, revoked_at: revoked, password: password === null ? null : digest(password),
    password_changed_at: password === null ? null : changed ?? start, marker: 1 });
}
addIdentity(options.admin, "admin", { label: "Owner", password: options.password, changed: start - 12 * 24 * HOUR });
addIdentity("ops", "admin", { label: "Operations on call" });
addIdentity(coordinatorId, "coordinator", { label: coordinatorLabel === coordinatorId ? null : coordinatorLabel, source: "file" });
addIdentity("owner-web", "coordinator", { label: "Owner on claude.ai", password: "mock-web-password", changed: start - 2 * 24 * HOUR });
for (const id of workerIds) addIdentity(id, "worker", { source: "file" });
addIdentity("old-runner", "worker", { label: "Retired build runner", revoked: start - 9 * 24 * HOUR });
addIdentity("ex-coord", "coordinator", { label: "Former laptop coordinator", revoked: start - 6 * 24 * HOUR });
// ex-coord's history (it was pinned once): it can be revoked but never deleted.
addEvent("session_released", "ex-coord", null, { actor: "ex-coord", session_id: "mcp-ex-coord" }, start - 20 * 24 * HOUR);

const findIdentity = id => [...identities.values()].find(row => row.id.toLowerCase() === String(id).toLowerCase());
const liveAdmins = () => [...identities.values()].filter(row => row.role === "admin" && !row.revoked_at).length;
/** As deleteBlockers in ts/identities.ts: the first reason an identity cannot be deleted, or null. */
function mockDeleteBlocker(row) {
  if (row.source !== "db") return { status: 409, reason: "Remove its token file (or OAuth config) and restart the broker" };
  if (!row.revoked_at) return { status: 409, reason: "Revoke it first" };
  const plural = (n, noun) => `${n} ${noun}${n === 1 ? "" : "s"}`;
  const owned = [...tickets.values()].filter(t => t.worker === row.id || t.owner === row.id).length;
  if (owned) return { status: 409, reason: `has ${plural(owned, "ticket")}` };
  const chats = messages.filter(m => m.peer === row.id || m.sender === row.id).length;
  if (chats) return { status: 409, reason: `has ${plural(chats, "message")}` };
  const named = event => event.actor === row.id || ["worker", "peer", "sender", "actor"].some(key => event.data?.[key] === row.id);
  if (events.some(named)) return { status: 409, reason: "has events" };
  if (usage[row.id]) return { status: 409, reason: "has usage records" };
  return null;
}
function deleteMockIdentity(id, body, by) {
  if (body.confirm !== id) throw new HttpError(400, "Type the identity's ID to confirm");
  const row = identityTarget(id);
  const blocker = mockDeleteBlocker(row);
  if (blocker) throw new HttpError(blocker.status, `Cannot delete ${id}: ${blocker.reason}`);
  identities.delete(id);
  endSessions(id);
  record("identity_deleted", by, null, { id, by });
  return { ok: true };
}
function identityListing(row) {
  const seen = actors[row.id] ? presence(row.id) : { online: false, last_seen: null };
  const open = [...tickets.values()].filter(t => ["queued", "running", "blocked"].includes(t.status)
    && (t.worker === row.id || (row.id === coordinatorId && t.worker !== coordinatorId))).length;
  return { id: row.id, role: row.role, label: row.label, source: row.source, state: row.revoked_at ? "revoked" : "live",
    revoked_at: iso(row.revoked_at), has_password: row.password !== null, password_changed_at: iso(row.password_changed_at),
    online: seen.online, last_seen_at: seen.last_seen, open_tickets: open,
    deletable: mockDeleteBlocker(row) === null, delete_blocker: mockDeleteBlocker(row)?.reason ?? null };
}
function validPassword(value) {
  if (typeof value !== "string" || [...value].length < 8 || [...value].length > 256) throw new HttpError(400, "A password is 8 to 256 characters");
  return value;
}
/** As the broker: 10 failures in 15 minutes for an ID (case-folded) block it for 15 minutes (429 with retry_after). */
const passwordFailures = new Map();
function passwordWait(id) {
  const now = Date.now();
  const list = (passwordFailures.get(id.toLowerCase()) ?? []).filter(at => at > now - LIMIT_WINDOW);
  passwordFailures.set(id.toLowerCase(), list);
  return list.length >= LIMIT_FAILURES ? Math.ceil((list[0] + LIMIT_WINDOW - now) / 1000) : null;
}
const passwordFailed = id => passwordFailures.set(id.toLowerCase(), [...passwordFailures.get(id.toLowerCase()) ?? [], Date.now()]);
const tooMany = (error, wait) => new HttpError(429, error, { retry_after: wait });
/** Ends an identity's dashboard sessions, except keep (a session digest). */
function endSessions(id, keep = null) {
  for (const [key, session] of sessions) if (session.actor === id && key !== keep) sessions.delete(key);
}
function setPassword(row, password, by, kind) {
  row.password = digest(password);
  row.password_changed_at = Date.now();
  row.marker++;
  passwordFailures.delete(row.id.toLowerCase());
  record(kind, by, null, { id: row.id, by });
}

function issueMockIdentity(body, by) {
  const { id, role } = body;
  const label = body.label ?? null;
  if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) throw new HttpError(400, "An ID is 1 to 64 letters, digits, dots, dashes or underscores");
  if (!ROLES.includes(role)) throw new HttpError(400, "role must be admin, coordinator or worker");
  if (label !== null && (typeof label !== "string" || !label.trim() || [...label].length > 40 || /[\r\n]/.test(label))) {
    throw new HttpError(400, "A label is 1 to 40 characters on one line");
  }
  if (findIdentity(id)) throw new HttpError(409, `${id} is already taken`);
  const password = body.password ?? null;
  if (password !== null && role === "worker") throw new HttpError(400, "Workers have no password: they use tokens only");
  if (password !== null) validPassword(password);
  const token = randomBytes(32).toString("hex");
  addIdentity(id, role, { label, password });
  record("identity_issued", by, null, { id, role, by });
  return { id, token };
}
function identityTarget(id) {
  const row = identities.get(id);
  if (!row) throw new HttpError(404, "Unknown identity");
  return row;
}
function refuseCoordinator(id) {
  if (id === coordinatorId) throw new HttpError(409, `${id} is the --coordinator actor: its token is in the token file`);
}
function rotateMockIdentity(id, by) {
  refuseCoordinator(id);
  const row = identityTarget(id);
  row.revoked_at = null; // as the broker: a rotate brings a revoked identity back (without a password)
  record("identity_rotated", by, null, { id, by });
  return { id, token: randomBytes(32).toString("hex") };
}
function revokeMockIdentity(id, body, by) {
  if (body.confirm !== id) throw new HttpError(400, "Type the identity's ID to confirm");
  refuseCoordinator(id);
  const row = identityTarget(id);
  if (row.revoked_at) throw new HttpError(409, `${id} is already revoked`);
  if (row.role === "admin" && liveAdmins() <= 1) throw new HttpError(409, "The last admin cannot be revoked: add another admin first");
  row.revoked_at = Date.now();
  row.password = row.password_changed_at = null;
  row.marker++;
  endSessions(id);
  record("identity_revoked", by, null, { id, by });
  return { ok: true };
}
function setMockPassword(id, body, by) {
  const row = identities.get(id);
  if (!row || row.revoked_at) throw new HttpError(404, "Unknown identity");
  if (row.role === "worker") throw new HttpError(400, "Workers have no password: they use tokens only");
  setPassword(row, validPassword(body.new), by, "password_set");
  endSessions(id); // its own sessions too when an admin targets itself (the dashboard uses /api/me/password then)
  return { ok: true };
}

// ---------------------------------------------------------------- HTTP

const sessions = new Map(); // digest -> {actor, marker, until}

function cookies(request) {
  return Object.fromEntries((request.headers.cookie ?? "").split(";").map(part => part.trim().split("=")).filter(p => p.length === 2));
}
/** The live session of a signed-in admin, {key, actor}, else null (a changed password or a revoke ends it). */
function signedIn(request) {
  const value = cookies(request).tc_session;
  if (!value) return null;
  const key = digest(value);
  const session = sessions.get(key);
  const row = session && identities.get(session.actor);
  if (!session || session.until < Date.now() || !row || row.role !== "admin" || row.revoked_at || row.marker !== session.marker) return null;
  session.until = Date.now() + 30 * 24 * HOUR;
  return { key, actor: session.actor };
}
const meView = admin => ({ actor: coordinatorId, label: coordinatorLabel, ...(admin ? { admin } : {}) });

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 128 * 1024) throw new HttpError(413, "Request body too large");
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new HttpError(400, "Expected a JSON object");
  }
}

function send(response, status, body, headers = {}) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  response.end(JSON.stringify(body));
}

async function serveStatic(response, path) {
  const relative = normalize(decodeURIComponent(path.slice("/dashboard/".length)) || "index.html");
  if (relative.startsWith("..") || relative.includes(`${sep}..`) || relative.startsWith("dev")) throw new HttpError(404, "Not found");
  let content;
  try { content = await readFile(join(root, relative)); }
  catch { throw new HttpError(404, "Not found"); }
  response.writeHead(200, { "content-type": TYPES[extname(relative)] ?? "application/octet-stream",
    "content-security-policy": CSP, "x-content-type-options": "nosniff", "cache-control": "no-cache" });
  response.end(content);
}

// ---------------------------------------------------------------- Telegram notifications

const telegramFromFile = process.env.MOCK_TELEGRAM_FILE === "1";
const mockBotUsername = "ticket_channel_test_bot";
let telegramSource = telegramFromFile ? "file" : null;
let telegramSettings = normalizeNotificationSettings({});
let currentPairing = null;
let nextTelegramRecipient = 100;
const telegramRecipients = telegramFromFile
  ? [{ id: "file-1", title: "Operations", chat_type: "group", source: "file", added_at: ago(HOUR), min_severity: "info" }]
  : [];
const telegramLog = [
  { at: ago(5 * MINUTE), event: "ticket_failed", key: "example-failure", recipient_id: "file-1", ok: true, attempts: 1, error: null },
  { at: ago(12 * MINUTE), event: "worker_offline", key: "example-offline", recipient_id: "file-1", ok: false, attempts: 3, error: "Telegram chat not reachable" },
];

function notificationView() {
  return {
    telegram: {
      configured: telegramSource !== null, bot_username: telegramSource ? mockBotUsername : null,
      token_hint: telegramSource === "file" ? "••••FILE" : telegramSource ? "••••TEST" : null,
      source: telegramSource, polling: telegramSource !== null, last_error: null,
    },
    recipients: telegramRecipients,
    settings: telegramSettings,
    settings_source: telegramFromFile ? "file" : "dashboard",
    event_severities: EVENT_SEVERITIES,
    pairing: currentPairing && Date.parse(currentPairing.expires_at) > Date.now() ? currentPairing : null,
  };
}

function createPairing() {
  if (!telegramSource) throw new HttpError(409, "Save a bot token first.");
  const code = randomBytes(18).toString("base64url");
  const pairing = {
    url: `https://t.me/${mockBotUsername}?start=${code}`,
    group_url: `https://t.me/${mockBotUsername}?startgroup=${code}`,
    expires_at: iso(Date.now() + 10 * MINUTE),
  };
  currentPairing = pairing;
  setTimeout(() => {
    if (currentPairing !== pairing || Date.parse(pairing.expires_at) <= Date.now()) return;
    const id = String(++nextTelegramRecipient);
    const group = nextTelegramRecipient % 2 === 0;
    telegramRecipients.push({ id, title: group ? "Mock group" : "Mock private chat",
      chat_type: group ? "group" : "private", source: "dashboard", added_at: iso(Date.now()), min_severity: "info" });
    currentPairing = null;
  }, 5000).unref();
  return pairing;
}

function testNotification(severity) {
  const at = iso(Date.now());
  const key = randomUUID();
  const recipients = telegramRecipients.filter(recipient => acceptsNotificationSeverity(recipient.min_severity, severity));
  for (const recipient of recipients) {
    telegramLog.unshift({ at, event: "test", key, recipient_id: recipient.id, ok: true, attempts: 1, error: null });
  }
  return { sent: recipients.length, failed: 0 };
}

async function notificationApi(request, response, { pathname: path, searchParams }) {
  const { method } = request;
  if (path === "/api/notifications" && method === "GET") return send(response, 200, notificationView());
  if (path === "/api/notifications/token" && method === "PUT") {
    if (telegramFromFile) throw new HttpError(409, "The bot is configured from --telegram-config.");
    if ((await readJson(request)).token !== "123456:TEST") throw new HttpError(400, "Telegram rejected the bot token.");
    telegramSource = "dashboard";
    currentPairing = null;
    return send(response, 200, notificationView());
  }
  if (path === "/api/notifications/token" && method === "DELETE") {
    if (telegramFromFile) throw new HttpError(409, "The bot is configured from --telegram-config.");
    telegramSource = null;
    currentPairing = null;
    telegramRecipients.splice(0);
    return send(response, 200, { ok: true });
  }
  if (path === "/api/notifications/pairing" && method === "POST") return send(response, 200, createPairing());

  const match = path.match(/^\/api\/notifications\/recipients\/([^/]+)$/);
  if (match && method === "PUT") {
    const { min_severity } = await readJson(request);
    if (!Object.hasOwn(NOTIFICATION_MINIMUMS, min_severity)) throw new HttpError(400, "Invalid minimum severity");
    const recipient = telegramRecipients.find(row => row.id === decodeURIComponent(match[1]));
    if (!recipient) throw new HttpError(404, "Telegram recipient not found.");
    recipient.min_severity = min_severity;
    return send(response, 200, recipient);
  }
  if (match && method === "DELETE") {
    const index = telegramRecipients.findIndex(recipient => recipient.id === decodeURIComponent(match[1]));
    if (index < 0) throw new HttpError(404, "Telegram recipient not found.");
    if (telegramRecipients[index].source === "file") throw new HttpError(409, "This recipient is configured from --telegram-config.");
    telegramRecipients.splice(index, 1);
    return send(response, 200, { ok: true });
  }
  if (path === "/api/notifications/settings" && method === "PUT") {
    if (telegramFromFile) throw new HttpError(409, "Notification settings are configured from --telegram-config.");
    const { settings } = await readJson(request);
    try { telegramSettings = normalizeNotificationSettings(settings); }
    catch (error) { throw new HttpError(400, error.message); }
    return send(response, 200, telegramSettings);
  }
  if (path === "/api/notifications/test" && method === "POST") {
    const { severity = "info" } = await readJson(request);
    if (!Object.hasOwn(NOTIFICATION_MINIMUMS, severity)) throw new HttpError(400, "Invalid severity");
    return send(response, 200, testNotification(severity));
  }
  if (path === "/api/notifications/log" && method === "GET") {
    return send(response, 200, telegramLog.slice(0, limitOf(searchParams)));
  }
  throw new HttpError(404, "Not found");
}

// ---------------------------------------------------------------- worker model settings

const codexModels = [
  { id: "gpt-5.5-sol", label: "GPT-5.5 Sol", efforts: ["minimal", "low", "medium", "high"], default_effort: "medium" }, // g11 tiers: sol-latest
  { id: "gpt-5.4", label: "GPT-5.4", efforts: ["minimal", "low", "medium", "high"], default_effort: "medium" },
  { id: "gpt-5.3-codex", label: "GPT-5.3-Codex", efforts: ["minimal", "low", "medium", "high"], default_effort: "medium" },
];
const claudeModels = [...["Sonnet", "Opus", "Haiku"].map(label =>
  ({ id: label.toLowerCase(), label, efforts: ["low", "medium", "high"], default_effort: "medium" })),
  // g11 tiers: the full ids the tier mapping names (as the Claude worker reports them).
  ...[["claude-sonnet-5-5", "Sonnet 5.5"], ["claude-opus-5-5", "Opus 5.5"]].map(([id, label]) =>
    ({ id, label, efforts: ["low", "medium", "high", "xhigh", "max"], default_effort: "medium" }))];
const geminiModels = [
  { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", efforts: [], default_effort: null },
  { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", efforts: [], default_effort: null },
];
const modelReports = new Map();
for (const [actor, models, model, effort, applies] of [
  [coordinatorId, claudeModels, "opus", "high", "restart"],
  ["B", codexModels, "gpt-5.4", "medium", "next_turn"],
  ["C", claudeModels, "sonnet", "medium", "restart"],
  ["docs-3", claudeModels, "sonnet", "low", "restart"],
  ["worker1-gemini", geminiModels, "gemini-2.5-pro", null, "live"],
  // g12 tiers: a Codex worker whose report lists no gpt-N-sol, so sol-latest is a 400 for it (as the broker).
  ["worker1-codex", codexModels.filter(entry => !entry.id.endsWith("-sol")), "gpt-5.4", "medium", "next_turn"],
]) {
  const current = { model, effort };
  const observed = iso(actors[actor].last_seen);
  modelReports.set(actor, { defaults: current, reported: {
    current, models, applies, applied_request_id: null, observed_at: observed, received_at: observed,
  } });
}
// g12 tiers: C's Claude sessions run without the sandbox (the worker's report: sandbox "off", sandbox_by).
Object.assign(modelReports.get("C").reported, { sandbox: "off", sandbox_by: "flag" });
const desiredModels = new Map();

// ---------------------------------------------------------------- g11 tiers: model tiers

let tierMapping = structuredClone(DEFAULT_TIERS);
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
/** The mapping's kind of a worker: claude, codex or agy (a gemini pin), else null (MCP: no tiers). */
function tierKind(actor) {
  const kind = pins.get(actor)?.kind ?? CLIENT_SESSION_KINDS[actors[actor]?.client] ?? null;
  return { channel: "claude", claude: "claude", codex: "codex", gemini: "agy" }[kind] ?? null;
}

/** As the broker: validates a ticket's tier, model and effort (400 {error}); the stored request fields. */
function tierRequest(worker, { tier, model, effort }) {
  if (tier != null && !isTier(tier)) throw new HttpError(400, "tier must be S, M or L");
  if (model != null && !isModelId(model)) throw new HttpError(400, "model must be 1 to 100 printable characters");
  if (effort != null && typeof effort !== "string") throw new HttpError(400, "effort must be a string");
  const kind = tierKind(worker);
  const report = modelReports.get(worker)?.reported ?? null;
  if (kind === "agy" && model != null && !isAgyModel(model)) throw new HttpError(400, `${worker} is an agy worker: model ${model} is not allowed`);
  if (kind === "agy" && effort != null && !effortFits("agy", effort, model ?? (tier ? tierMapping.agy[tier].model : null))) {
    throw new HttpError(400, `${worker} is an agy worker: no ${effort} effort for that model`);
  }
  // As the broker (checkTicketRequest): an alias (sol-latest) resolves against the report; a 400
  // when it lists no model the alias stands for.
  const resolved = kind && model != null && report ? resolveAlias(model, report.models) : model;
  if (kind && model != null && report && (resolved === null || !report.models.some(entry => entry.id === resolved))) {
    throw new HttpError(400, `unknown model ${model} for ${worker}`);
  }
  if (kind && effort != null) {
    if (kind !== "codex" && !EFFORTS[kind].includes(effort)) throw new HttpError(400, `unknown effort ${effort} for ${kind}`);
    const target = model != null ? resolved : tier ? resolveAlias(tierMapping[kind][tier].model, report?.models ?? []) : report?.current?.model;
    const offered = report?.models.find(entry => entry.id === target);
    if (offered && !offered.efforts.includes(effort)) throw new HttpError(400, `unknown effort for ${target}: ${effort}`);
  }
  return { tier: tier ?? null, req_model: model ?? null, req_effort: effort ?? null, model: null, effort: null, model_source: null };
}

/** At claim: the effective model and effort (explicit > tier > the worker's current setting) and the source. */
function applyEffective(ticket) {
  const report = modelReports.get(ticket.worker)?.reported ?? null;
  const result = effective({ tier: ticket.tier ?? null, reqModel: ticket.req_model ?? null, reqEffort: ticket.req_effort ?? null },
    tierKind(ticket.worker), tierMapping, report);
  ticket.model = result.model ?? report?.current?.model ?? null;
  ticket.effort = result.effort ?? (result.model === null ? report?.current?.effort ?? null : null);
  ticket.model_source = result.source;
}

/** As the broker's parseTierMapping: {mapping} with defaults for what it leaves out, or 400 {error, field}. */
function saveTierMapping(body) {
  const bad = (field, message) => new HttpError(400, `Invalid tier mapping: ${message}`, { field });
  if (!isObject(body) || Object.keys(body).some(key => key !== "mapping") || !isObject(body.mapping)) throw bad("mapping", "expected {mapping: {...}}");
  const result = structuredClone(DEFAULT_TIERS);
  // As the broker: a body without agy (a dashboard from before Goal 18) keeps the stored agy rows.
  if (!Object.hasOwn(body.mapping, "agy")) result.agy = structuredClone(tierMapping.agy);
  for (const [kind, tiers] of Object.entries(body.mapping)) {
    if (!isKind(kind)) throw bad(kind, `unknown kind ${JSON.stringify(kind)}`);
    if (!isObject(tiers)) throw bad(kind, `${kind} must be an object`);
    for (const [tier, entry] of Object.entries(tiers)) {
      const at = `${kind}.${tier}`;
      if (!isTier(tier)) throw bad(at, `unknown tier ${JSON.stringify(at)}`);
      if (!isObject(entry)) throw bad(at, `${at} must be an object`);
      const extra = Object.keys(entry).find(key => key !== "model" && key !== "effort");
      if (extra !== undefined) throw bad(`${at}.${extra}`, `unknown field ${at}.${extra}`);
      if (!isModelId(entry.model)) throw bad(`${at}.model`, `${at}.model must be 1 to 100 printable characters`);
      if (kind === "agy" && !isAgyModel(entry.model)) throw bad(`${at}.model`, `${at}.model must be one of ${Object.keys(AGY_MODELS).join(", ")}`);
      if (typeof entry.effort !== "string" || !effortFits(kind, entry.effort, entry.model)) {
        throw bad(`${at}.effort`, `${at}.effort must be one of ${(kind === "agy" ? AGY_MODELS[entry.model] : EFFORTS[kind]).join(", ")}`);
      }
      result[kind][tier] = { model: entry.model, effort: entry.effort };
    }
  }
  tierMapping = result;
  record("model_tiers_set", "operator", null, { mapping: result, by: "operator" });
  return tierMapping;
}

/** g12 tiers: model_config.sandbox and sandbox_by, from the worker's last report (null when it sent none). */
function sandboxView(actor) {
  const report = modelReports.get(actor)?.reported;
  return { sandbox: report?.sandbox ?? null, sandbox_by: report?.sandbox_by ?? null };
}

/** model_config.set_by: who made the worker's last model_config_set ('master', 'operator' or an admin's ID), else null. */
function modelConfigSetBy(actor) {
  const last = events.findLast(event => event.kind === "model_config_set" && event.data?.actor === actor);
  return typeof last?.data?.by === "string" ? last.data.by : null;
}

// Fixtures: the first round predates tiers; later rounds and the open tickets carry one. pg-migrate
// asked for an explicit model, so its source is "explicit". The coordinator last set C's model.
const FIXTURE_TIERS = { "docs-api": "S", "fix-login": "M", "review-pr-41": "S", "bench-ws": "L", "lint-ts": "S", "triage-12": "M",
  "pg-index": "L", "copy-edit": "S" };
for (const ticket of tickets.values()) {
  const round = /^(.+)-([123])$/.exec(ticket.id);
  ticket.tier = round && round[2] !== "1" ? FIXTURE_TIERS[round[1]] ?? null : null;
}
for (const [id, tier] of [["dashboard-ui", "L"], ["ssl-renew", "M"], ["docs-ops", "S"], ["ws-presence", "L"], ["ingress-notes", "M"]]) {
  if (tickets.has(id)) tickets.get(id).tier = tier;
}
Object.assign(tickets.get("pg-migrate"), { req_model: "opus", req_effort: "high" });
for (const ticket of tickets.values()) if (ticket.claimed_at != null && ticket.created_at != null) applyEffective(ticket);
addEvent("model_config_set", coordinatorId, null, { actor: "C", model: "sonnet", effort: "medium", by: "master" }, start - 3 * HOUR);

function modelConfigView(actor) {
  const reported = modelReports.get(actor)?.reported ?? null;
  const saved = desiredModels.get(actor);
  let status = "in_sync";
  if (!presence(actor).online) status = "offline";
  else if (!reported) status = "unsupported";
  else if (saved) {
    // A report acknowledges the effective default as well as any concrete override.
    if (reported.applied_request_id !== saved.request) status = "pending";
    else if (reported.applies === "restart") status = "restart";
  }
  return {
    actor, kind: pins.get(actor)?.kind ?? CLIENT_SESSION_KINDS[actors[actor].client] ?? null,
    desired: saved?.desired ?? null, reported, status,
  };
}

function scheduleModelApply(actor) {
  const saved = desiredModels.get(actor);
  const report = modelReports.get(actor);
  if (!saved || !report || !presence(actor).online || report.reported.applied_request_id === saved.request) return;
  setTimeout(() => {
    if (desiredModels.get(actor) !== saved || !presence(actor).online) return;
    const { model, effort } = saved.desired;
    const selected = report.reported.models.find(option => option.id === model);
    const at = iso(Date.now());
    report.reported = {
      ...report.reported,
      current: { model: model ?? report.defaults.model, effort: effort ?? (selected ? selected.default_effort : report.defaults.effort) },
      applied_request_id: saved.request, observed_at: at, received_at: at,
    };
  }, 2000).unref();
}

function setMockModelConfig(actor, { model, effort }) {
  if (!Object.hasOwn(actors, actor)) throw new HttpError(404, "Unknown actor");
  const report = modelReports.get(actor)?.reported;
  if (!report) throw new HttpError(409, "worker has not reported its models");
  const selected = report.models.find(option => option.id === model);
  if (model !== null && !selected) throw new HttpError(400, "Unknown model for this worker");
  if (effort !== null && !selected?.efforts.includes(effort)) throw new HttpError(400, "Unsupported effort for this model");

  desiredModels.set(actor, { desired: { model, effort, updated_at: iso(Date.now()) }, request: randomUUID() });
  record("model_config_set", "operator", null, { actor, model, effort, by: "operator" });
  scheduleModelApply(actor);
  return modelConfigView(actor);
}

// ---------------------------------------------------------------- token usage and prices

const TOKEN_SEEDS = [
  { model: "claude-opus-5-5", input: 4, output: 20, cache_read: 0.20 },
  { model: "claude-sonnet-5-5", input: 2, output: 10, cache_read: 0.10 },
  { model: "claude-haiku-5-5", input: 0.10, output: 0.50, cache_read: 0.01,
    long_context: { threshold_tokens: 100000, input: 0.50, output: 2.50, cache_read: 0.05 } },
  { model: "claude-fable-5-2", input: 8, output: 40, cache_read: 0.20 },
  ...[
    ["gpt-6.2-astra", 8, 40, 0.40, 16, 60], ["gpt-6.2-sol", 2, 10, 0.10, 4, 15],
    ["gpt-6.1-sol", 2, 10, 0.10, 4, 15], ["gpt-6.1-terra", 1, 5, 0.05, 2, 7.50],
    ["gpt-6-astra", 10, 50, 1, 20, 75], ["gpt-6-sol", 2, 10, 0.20, 4, 15],
    ["gpt-6-luna", 0.10, 0.50, 0.01, 0.20, 0.75],
  ].map(([model, input, output, cache_read, li, lo]) => ({ model, input, output, cache_read,
    long_context: { threshold_tokens: 272000, input: li, output: lo } })),
  ...[
    ["gemini-4-carbon", 4, 20, 0.20], ["gemini-4-neon", 3, 15, 0.15],
    ["gemini-4-hydrogen", 1.50, 7.50, 0.075], ["gemini-4-argon", 4, 20, 0.20],
  ].map(([model, input, output, cache_read]) => ({ model, input, output, cache_read })),
  { model: "gemini-3.1-pro-preview", input: 2, output: 12, cache_read: 0.20,
    long_context: { threshold_tokens: 200000, input: 4, output: 18 } },
];
const priceOrder = (a, b) => a.model < b.model ? -1 : a.model > b.model ? 1 : 0;
let tokenPrices = TOKEN_SEEDS.map(row => ({ cache_write: null, cache_write_1h: null, long_context: null, ...row })).sort(priceOrder);
let tokenPricesUpdatedAt = iso(Date.now());
const tokenPriceView = () => ({ prices: tokenPrices, updated_at: tokenPricesUpdatedAt });
const TOKEN_ALIASES = {
  opus: "claude-opus-5-5", "opus[1m]": "claude-opus-5-5", sonnet: "claude-sonnet-5-5",
  "sonnet[1m]": "claude-sonnet-5-5", haiku: "claude-haiku-5-5", fable: "claude-fable-5-2", "fable[1m]": "claude-fable-5-2",
};
const TOKEN_COUNT_FIELDS = ["input", "cached_input", "cache_creation", "output", "reasoning"];
const TOKEN_TOTAL_FIELDS = ["input", "cached_input", "cache_creation", "output"];
const TOKEN_PROFILES = [
  [coordinatorId, "coordinator-api@example.com", "api_key", ["claude-opus-5-5"]],
  ["worker1", "claude-team@example.com", "subscription", ["claude-sonnet-5-5", "claude-fable-5-2"]],
  ["worker2", "claude-team@example.com", "subscription", ["claude-haiku-5-5", "claude-sonnet-5-5"]],
  ["worker1-codex", "codex-builds@example.com", "subscription", ["gpt-6.1"]],
  ["worker2-codex", "codex-team@example.com", "subscription", ["gpt-6.2-sol"]],
  ["master-codex", "master@example.com", "subscription", ["gpt-6.2-astra-high"]],
  ["worker1-gemini", "gemini@example.com", null, ["gemini-4-neon-xhigh", "claude-opus-5-5-high"]],
];
const tokenEvents = [];

function mockToken(profile, date, seed, ticket = null) {
  const [actor, account, billing, models] = profile;
  const model = models[seed % models.length];
  const input = 26000 + (seed * 9117) % 147000;
  const cached_input = model === "claude-haiku-5-5" ? 0 : 11000 + (seed * 11479) % 103000;
  const cache_creation = (seed * 1211) % 19000;
  const output = 2800 + (seed * 2039) % 14000;
  const reasoning = model.startsWith("gpt") ? Math.floor(output * 0.22) : null;
  const cost_source = billing === "api_key" ? "client" : null;
  const sample = { actor, account, billing, model, at: date, ticket_id: ticket, input, cached_input, cache_creation, output,
    reasoning, cache_creation_1h: Math.floor(cache_creation / 4), cost_source, cost_usd: null,
    total: input + cached_input + cache_creation + output };
  tokenEvents.push(sample);
  if (cost_source === "client") {
    tokenEvents.push({ ...sample, input: 0, cached_input: 0, cache_creation: 0, cache_creation_1h: 0, output: 0, reasoning: null,
      total: 0, cost_usd: (85 + (seed * 17) % 320) / 100 });
  }
}

for (let day = 0; day < 36; day++) {
  TOKEN_PROFILES.forEach((profile, index) => {
    if (day < 9 || (day + index) % 3 === 0) {
      mockToken(profile, start - day * 24 * HOUR - (index + 1) * 3 * MINUTE, day * 7 + index);
    }
  });
}
mockToken(TOKEN_PROFILES[0], start, 173);
mockToken(TOKEN_PROFILES[1], start, 174);
const workerProfiles = [
  ["B", "builds@example.com", "subscription", ["gpt-6.2-codex"]],
  ["C", "owner@example.com", "subscription", ["claude-sonnet-5-5"]],
];
let tokenSeed = 97;
for (const ticket of tickets.values()) {
  const profile = workerProfiles.find(([actor]) => actor === ticket.worker);
  if (profile && ticket.claimed_at) mockToken(profile, ticket.claimed_at + 1000, tokenSeed++, ticket.id);
}
const apiTicket = fixture("usage-pricing-review", coordinatorId, "Review the token-price settings", "done",
  { created: 22, claimed: 20, finished: 15, acked: 14, result: "Reviewed the mock price list." });
mockToken(TOKEN_PROFILES[0], apiTicket.claimed_at + MINUTE, 153, apiTicket.id);
if (options.heavy) addHeavyFixtures({ fixture, addQuestion, tickets, events, actors, coordinator: coordinatorId });

if (simulate) setInterval(() => {
  mockToken(TOKEN_PROFILES[3], Date.now(), tokenSeed++);
  broadcast("tokens", { actors: [TOKEN_PROFILES[3][0]], tickets: [] });
}, 12_000).unref();

function matchedTokenPrice(model) {
  if (!model) return null;
  const id = TOKEN_ALIASES[model] ?? model;
  const bare = id.replace(/\[1m\]$/i, "");
  const base = bare.replace(/-(?:minimal|low|medium|high|xhigh|max)$/, "");
  return [model, id, bare, base].map(candidate => tokenPrices.find(row => row.model === candidate && !row.model.endsWith("*")))
    .find(Boolean)
    ?? tokenPrices.filter(row => row.model.endsWith("*") && [model, id].some(value => value.startsWith(row.model.slice(0, -1))))
      .sort((a, b) => b.model.length - a.model.length)[0];
}

function pricedTokenEvent(event) {
  if (event.cost_source === "client" && event.billing === "api_key") return event.cost_usd;
  const price = matchedTokenPrice(event.model);
  if (!price) return null;
  const { input, cached_input, cache_creation, cache_creation_1h, output } = event;
  const tier = price.long_context && input + cached_input + cache_creation > price.long_context.threshold_tokens ? price.long_context : price;
  const cacheRead = tier.cache_read ?? price.cache_read;
  if (cached_input && cacheRead == null) return null;
  const shortWrite = price.cache_write ?? tier.input * 1.25;
  const longWrite = price.cache_write_1h ?? tier.input * 2;
  return (input * tier.input + cached_input * (cacheRead ?? 0) + (cache_creation - cache_creation_1h) * shortWrite
    + cache_creation_1h * longWrite + output * tier.output) / 1_000_000;
}

function tokenTotals(events) {
  const counts = Object.fromEntries(TOKEN_COUNT_FIELDS.map(field => [field, 0]));
  let spent_usd = null;
  let api_equivalent_usd = null;
  let total = 0;
  for (const event of events) {
    for (const field of TOKEN_COUNT_FIELDS) counts[field] += event[field] ?? 0;
    total += event.total;
    const cost = pricedTokenEvent(event);
    if (cost === null) continue;
    if (event.billing === "api_key") spent_usd = (spent_usd ?? 0) + cost;
    else api_equivalent_usd = (api_equivalent_usd ?? 0) + cost;
  }
  return { ...counts, total, events: events.length, spent_usd, api_equivalent_usd };
}

function ticketTokens(ticket) {
  const events = tokenEvents.filter(event => event.ticket_id === ticket);
  if (!events.length) return null;
  const { events: _count, ...tokens } = tokenTotals(events);
  return tokens;
}

function tokensView(query) {
  const range = query.get("range") || "7d";
  const group = query.get("group") || "actor";
  const by = query.get("by") || "actor";
  const tz = query.get("tz") || "UTC";
  const rangeDays = { "24h": 1, "7d": 7, "30d": 30, all: Infinity };
  const keys = { actor: "actor", account: "account", model: "model", ticket: "ticket_id", tier: "tier" }; // g11 tiers
  if (!Object.hasOwn(rangeDays, range) || (!Object.hasOwn(keys, group) && group !== "day" && group !== "context") || !["actor", "model"].includes(by)) {
    throw new HttpError(400, "Invalid token range or grouping");
  }
  let date;
  try { date = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }); }
  catch { throw new HttpError(400, "Invalid time zone"); }
  const now = Date.now();
  const dayKey = ms => date.format(ms);
  const recent = days => tokenEvents.filter(event => event.at >= now - days * 24 * HOUR);
  const events = recent(rangeDays[range]);
  const totals = tokenTotals(events);
  const buckets = new Map();
  const append = (bucket, key, payload) => {
    if (!bucket.has(key)) bucket.set(key, []);
    bucket.get(key).push(payload);
  };
  let rows;
  if (group === "day") {
    for (const event of events) {
      const day = dayKey(event.at);
      if (!buckets.has(day)) buckets.set(day, new Map());
      append(buckets.get(day), event[by], event);
    }
    rows = [...buckets].sort(([a], [b]) => a.localeCompare(b)).flatMap(([day, series]) => [...series].sort(([a], [b]) =>
      a === b ? 0 : a === null ? 1 : b === null ? -1 : a < b ? -1 : 1).map(([key, events]) => {
      const { total, spent_usd, api_equivalent_usd } = tokenTotals(events);
      return { day, key, total, spent_usd, api_equivalent_usd };
    }));
  } else if (group === "context") {
    for (const event of events) append(buckets, event.actor, event);
    rows = [...buckets].map(([actor, bucket]) => {
      const tokenRows = bucket.filter(e => !(e.cost_usd != null && e.total === 0) && !String(e.key ?? "").includes(":cost:"));
      const perCallRows = tokenRows.filter(e => !String(e.key ?? "").includes(":rest:") && !String(e.key ?? "").includes(":sl:"));
      const slRows = tokenRows.filter(e => String(e.key ?? "").includes(":sl:"));
      const rowInput = e => (e.input ?? 0) + (e.cached_input ?? 0) + (e.cache_creation ?? 0);
      const kind = pins.get(actor)?.kind ?? null;
      const source = usage[actor]?.source ?? null;
      const hasCodex = tokenRows.some(e => /^(gpt-|o[134](-|$))|codex/i.test(e.model ?? ""));
      const hasGemini = tokenRows.some(e => /^gemini-/i.test(e.model ?? ""));
      let granularity = "call";
      let per_call_note = null;
      if (kind === "codex" || (!kind && source === "codex-app-server") || (!kind && !source && hasCodex)) {
        granularity = "turn";
        per_call_note = "Codex reports one token event per turn, not per API call.";
      } else if (kind === "gemini" || (!kind && source === "gemini") || (!kind && !source && hasGemini)) {
        granularity = "prompt";
        per_call_note = "agy reports one token event per ACP prompt, not per API call.";
      } else if (perCallRows.length === 0 && slRows.length > 0) {
        granularity = "cumulative";
        per_call_note = "Status-line fallback reports cumulative deltas, not per API call.";
      } else if (perCallRows.length === 0) {
        per_call_note = "No per-call rows in this range.";
      }
      const perCallInput = perCallRows.reduce((sum, e) => sum + rowInput(e), 0);
      const ticketRows = tokenRows.filter(e => e.ticket_id != null);
      const ticketCount = new Set(ticketRows.map(e => e.ticket_id)).size;
      const ticketInput = ticketRows.reduce((sum, e) => sum + rowInput(e), 0);
      const totalInput = tokenRows.reduce((sum, e) => sum + rowInput(e), 0);
      return {
        key: actor,
        label: actor === coordinatorId ? coordinatorLabel : actor,
        granularity,
        per_call_note,
        api_calls: granularity === "call" ? perCallRows.length : null,
        avg_context_per_call: granularity === "call" && perCallRows.length > 0 ? Math.round(perCallInput / perCallRows.length) : null,
        input_per_ticket: ticketCount > 0 ? Math.round(ticketInput / ticketCount) : null,
        tickets: ticketCount,
        _totalInput: totalInput,
      };
    }).sort((a, b) => b._totalInput - a._totalInput || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .map(({ _totalInput, ...row }) => row);
  } else {
    // g11 tiers: a ticket's tier, "untiered" for a ticket without one, null (chat/idle) without a ticket.
    const keyOf = event => group === "tier" ? (event.ticket_id ? tickets.get(event.ticket_id)?.tier ?? "untiered" : null) : event[keys[group]];
    for (const event of events) append(buckets, keyOf(event), event);
    rows = [...buckets].map(([key, bucket]) => {
      const metrics = tokenTotals(bucket);
      const label = group === "actor" && key === coordinatorId ? coordinatorLabel
        : key ?? (group === "ticket" || group === "tier" ? "chat/idle" : group === "account" ? "no account" : "unknown model"); // g11 tiers
      return { key, label, ...metrics,
        share: totals.total ? metrics.total / totals.total : 0 };
    }).sort((a, b) => b.total - a.total ||
      (a.key === b.key ? 0 : a.key === null ? 1 : b.key === null ? -1 : a.key < b.key ? -1 : 1));
    if (group === "ticket") rows = rows.slice(0, 50);
  }
  const kpi = {};
  for (const [label, bucket] of [["today", tokenEvents.filter(event => dayKey(event.at) >= dayKey(now))],
    ["d7", recent(7)], ["d30", recent(30)]]) {
    const { total, spent_usd, api_equivalent_usd } = tokenTotals(bucket);
    kpi[label] = total;
    kpi[`spent_${label}`] = spent_usd;
    kpi[`api_equivalent_${label}`] = api_equivalent_usd;
  }
  return { range, group, by: group === "day" ? by : null, tz, from: range === "all" ? null : iso(now - rangeDays[range] * 24 * HOUR), to: iso(now),
    totals, kpi, rows };
}

function saveMockTokenPrices(body) {
  const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
  if (!object(body) || Object.keys(body).some(key => key !== "prices") || !Array.isArray(body.prices) || body.prices.length > 200) {
    throw new HttpError(400, "Expected a prices array of at most 200 rows");
  }
  const seen = new Set();
  const amount = (value, label) => {
    if (!Number.isFinite(value) || value < 0 || value > 10000) throw new HttpError(400, `${label} must be between 0 and 10000`);
    return value;
  };
  const optional = ["cache_read", "cache_write", "cache_write_1h"];
  const normalized = body.prices.map(row => {
    if (!object(row) || Object.keys(row).some(key => !["model", "input", "output", "long_context", ...optional].includes(key))) {
      throw new HttpError(400, "Invalid price row");
    }
    const model = row.model;
    if (typeof model !== "string" || !model || [...model].length > 100 || model.trim() !== model
        || model.slice(0, -1).includes("*") || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(model)) throw new HttpError(400, "Invalid model or prefix");
    if (seen.has(model)) throw new HttpError(400, `Duplicate price for ${model}`);
    seen.add(model);
    const price = { model, input: amount(row.input, "Input price"), output: amount(row.output, "Output price"), long_context: null };
    for (const field of optional) price[field] = row[field] == null ? null : amount(row[field], field);
    if (row.long_context != null) {
      if (!object(row.long_context) || Object.keys(row.long_context).some(key => !["threshold_tokens", "input", "output", "cache_read"].includes(key))) {
        throw new HttpError(400, "Invalid long-context tier");
      }
      const { threshold_tokens, input, output } = row.long_context;
      if (!Number.isSafeInteger(threshold_tokens) || threshold_tokens < 1 || threshold_tokens > 1e9) throw new HttpError(400, "Invalid long-context threshold");
      price.long_context = { threshold_tokens, input: amount(input, "Long context input"), output: amount(output, "Long context output") };
      if (row.long_context.cache_read != null) price.long_context.cache_read = amount(row.long_context.cache_read, "Long context cache read");
    }
    return price;
  });
  tokenPrices = normalized.sort(priceOrder);
  tokenPricesUpdatedAt = tokenPrices.length ? iso(Date.now()) : null;
  return tokenPriceView();
}

async function api(request, response, url) {
  const { pathname: path, searchParams: query } = url;
  const method = request.method;
  // As the broker: the Identities API needs the header on reads too.
  const identityPath = path === "/api/identities" || path.startsWith("/api/identities/");
  if ((identityPath || method !== "GET") && request.headers["x-ticket-dashboard"] !== "1") {
    throw new HttpError(403, "Missing X-Ticket-Dashboard header");
  }
  if (path === "/api/session" && method === "POST") {
    // As the broker: an admin's ID and password; every refusal is the same 401; a token body is a 400.
    const body = await readJson(request);
    if ("token" in body || typeof body.id !== "string" || typeof body.password !== "string") throw new HttpError(400, "Sign in with your ID and password");
    const wait = passwordWait(body.id);
    if (wait !== null) throw tooMany(SIGN_IN_REFUSED, wait);
    const row = findIdentity(body.id); // as the broker: the ID is looked up case-folded
    if (!row || row.role !== "admin" || row.revoked_at || row.password === null || row.password !== digest(body.password)) {
      passwordFailed(body.id);
      throw new HttpError(401, SIGN_IN_REFUSED);
    }
    const value = randomBytes(32).toString("base64url");
    sessions.set(digest(value), { actor: row.id, marker: row.marker, until: Date.now() + 30 * 24 * HOUR });
    return send(response, 200, meView(row.id),
      { "set-cookie": `tc_session=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${30 * 24 * 3600}` });
  }
  if (path === "/api/info" && method === "GET") return send(response, 200, { coordinator: meView() });
  const session = signedIn(request);
  if (path === "/api/session" && method === "DELETE") {
    if (session) sessions.delete(session.key);
    return send(response, 200, { ok: true }, { "set-cookie": "tc_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0" });
  }
  if (!session) throw new HttpError(401, "Sign in first");
  if (path === "/api/notifications" || path.startsWith("/api/notifications/")) return notificationApi(request, response, url);
  if (path === "/api/me" && method === "GET") return send(response, 200, meView(session.actor));
  // identities: the signed-in admin's own password; this session stays, its other sessions end.
  if (path === "/api/me/password" && method === "POST") {
    const body = await readJson(request);
    if (typeof body.old !== "string") throw new HttpError(400, "Give your current password (old) and the new one (new)");
    const next = validPassword(body.new);
    const wait = passwordWait(session.actor);
    if (wait !== null) throw tooMany("Current password not accepted", wait);
    const row = identities.get(session.actor);
    if (row.password !== digest(body.old)) {
      passwordFailed(session.actor);
      throw new HttpError(401, "Current password not accepted");
    }
    setPassword(row, next, row.id, "password_changed");
    endSessions(row.id, session.key);
    sessions.get(session.key).marker = row.marker;
    return send(response, 200, { ok: true });
  }
  if (path === "/api/identities" && method === "GET") {
    return send(response, 200, { identities: [...identities.values()].sort((a, b) => (a.id < b.id ? -1 : 1)).map(identityListing) });
  }
  if (path === "/api/identities" && method === "POST") return send(response, 201, issueMockIdentity(await readJson(request), session.actor));
  const identityMatch = path.match(/^\/api\/identities\/([^/]+)\/(rotate|revoke|delete|password)$/);
  if (identityMatch && method === "POST") {
    const id = decodeURIComponent(identityMatch[1]);
    if (identityMatch[2] === "rotate") return send(response, 200, rotateMockIdentity(id, session.actor));
    if (identityMatch[2] === "revoke") return send(response, 200, revokeMockIdentity(id, await readJson(request), session.actor));
    if (identityMatch[2] === "delete") return send(response, 200, deleteMockIdentity(id, await readJson(request), session.actor));
    return send(response, 200, setMockPassword(id, await readJson(request), session.actor));
  }
  if (path === "/api/model-config" && method === "GET") return send(response, 200, Object.keys(actors).map(modelConfigView));
  if (path === "/api/model-tiers" && method === "GET") return send(response, 200, { mapping: tierMapping }); // g11 tiers
  if (path === "/api/model-tiers" && method === "PUT") return send(response, 200, { mapping: saveTierMapping(await readJson(request)) }); // g11 tiers
  if (path === "/api/tokens" && method === "GET") return send(response, 200, tokensView(query));
  if (path === "/api/token-prices" && method === "GET") return send(response, 200, tokenPriceView());
  if (path === "/api/token-prices" && method === "PUT") return send(response, 200, saveMockTokenPrices(await readJson(request)));
  if (path === "/api/overview" && method === "GET") return send(response, 200, overview());
  if (path === "/api/goals" && method === "GET") return send(response, 200, listGoals(Date.now()));
  if (path === "/api/tickets" && method === "GET") return send(response, 200, listTickets(query));
  if (path === "/api/tickets" && method === "POST") return send(response, 200, ticketView(assign(await readJson(request))));
  let match = path.match(/^\/api\/tickets\/([^/]+)$/);
  if (match && method === "GET") {
    const ticket = tickets.get(decodeURIComponent(match[1]));
    if (!ticket) throw new HttpError(404, "Ticket not found");
    return send(response, 200, { ticket: { ...ticketView(ticket), lease: leaseView(ticket) },
      events: events.filter(e => e.ticket_id === ticket.id).map(eventView),
      messages: messages.filter(m => m.ticket_id === ticket.id).map(messageView) });
  }
  match = path.match(/^\/api\/tickets\/([^/]+)\/ack$/);
  if (match && method === "POST") return send(response, 200, ticketView(acknowledge(decodeURIComponent(match[1]))));
  match = path.match(/^\/api\/tickets\/([^/]+)\/reassign$/); // g10 admin
  if (match && method === "POST") return send(response, 200, ticketView(reassign(decodeURIComponent(match[1]), await readJson(request))));
  match = path.match(/^\/api\/tickets\/([^/]+)\/cancel$/); // g10 admin
  if (match && method === "POST") return send(response, 200, ticketView(cancelTicket(decodeURIComponent(match[1]), await readJson(request))));
  match = path.match(/^\/api\/tickets\/([^/]+)\/release-lease$/);
  if (match && method === "POST") {
    const ticket = tickets.get(decodeURIComponent(match[1]));
    if (!ticket) throw new HttpError(404, "Ticket not found");
    const released = releaseLease(ticket, "operator", "released");
    if (released) record("lease_released", "operator", ticket.id, { ticket: ticket.id, worker: ticket.worker, reason: "released" });
    return send(response, 200, { id: ticket.id, released, lease: leaseView(ticket) });
  }
  if (path === "/api/leases" && method === "GET") return send(response, 200, { leases: activeLeases() });
  if (path === "/api/events" && method === "GET") return send(response, 200, listEvents(query));
  if (path === "/api/questions" && method === "GET") return send(response, 200, listQuestions(query)); // g12 questions
  match = path.match(/^\/api\/questions\/(\d{1,15})\/answer$/); // g12 questions
  if (match && method === "POST") return send(response, 200, answerQuestion(Number(match[1]), await readJson(request)));
  if (path === "/api/conversations" && method === "GET") return send(response, 200, conversations());
  if (path === "/api/messages" && method === "GET") return send(response, 200, listMessages(query));
  if (path === "/api/messages" && method === "POST") return send(response, 200, postMessage(await readJson(request)));
  match = path.match(/^\/api\/workers\/([^/]+)\/model-config$/);
  if (match && method === "PUT") return send(response, 200, setMockModelConfig(decodeURIComponent(match[1]), await readJson(request)));
  match = path.match(/^\/api\/workers\/([^/]+)\/stop$/);
  if (match && method === "POST") return send(response, 200, stop(decodeURIComponent(match[1]), await readJson(request)));
  match = path.match(/^\/api\/actors\/([^/]+)\/reset-session$/);
  if (match && method === "POST") return send(response, 200, resetSession(decodeURIComponent(match[1])));
  if (path === "/api/accounts" && method === "GET") return send(response, 200, accountsView());
  if (path === "/api/usage/refresh" && method === "POST") return refreshUsage(response);
  if (path === "/api/usage/history" && method === "GET") return send(response, 200, usageHistory(query));
  if (path === "/api/sessions" && method === "GET") {
    return send(response, 200, Object.keys(actors).map(sessionView).filter(Boolean));
  }
  if (path === "/api/stream" && method === "GET") {
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    response.write(": connected\n\n");
    streams.add(response);
    request.on("close", () => streams.delete(response));
    return;
  }
  throw new HttpError(404, "Not found");
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://localhost");
  try {
    if (url.pathname === "/" || url.pathname === "/dashboard") {
      response.writeHead(302, { location: "/dashboard/" });
      return response.end();
    }
    if (url.pathname.startsWith("/dashboard/") && request.method === "GET") return await serveStatic(response, url.pathname);
    if (url.pathname.startsWith("/api/")) return await api(request, response, url);
    throw new HttpError(404, "Not found");
  } catch (error) {
    if (response.headersSent) return response.end();
    if (error instanceof HttpError) return send(response, error.status, { error: error.message, ...error.extra });
    console.error(error);
    send(response, 500, { error: "Internal error" });
  }
});

server.listen(Number(options.port), options.host, () => {
  const { address, port } = server.address();
  console.log(`Listening on http://${address}:${port}/dashboard/`);
});
