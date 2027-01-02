// Ticket broker dashboard. Vanilla ES module, no build step, served under CSP default-src 'self'.
// Every value from the broker is untrusted text: DOM is built with textContent, never parsed as HTML.

import {
  ACCOUNTS_REFRESH_INTERVALS, NOTIFICATION_EVENTS, NOTIFICATION_LIMITS, NOTIFICATION_MINUTES, SEVERITY_WORDS, TAGS, actorTag, arrangeWorkers, availabilityBadge, canAssign, sandboxBadge, cardMeta, clientLabel, defaultPeer, displayName, duration as span,
  firstLine, hasResult, waitingOn, isStale, limitName, mergeMessage, meterLabel, newerMessage, presenceText, quotaOf, resetText, resolveTheme, severity,
  accountTags, accountsRefreshChoice, accountsRefreshLabel, accountsViewChoice, createAccountsRefreshScheduler, radioMenuTarget,
  sortAccounts, tagCounts, themeChoice, usageMeters, usageStat, WORKER_FILTERS, workerFilter, workerSort,
  modelConfigChange, modelConfigOptions, modelConfigSelection, modelConfigStatus, subagentsText,
  isAutonomous, notificationSettingsFromForm, telegramChatType, telegramCountdown, telegramErrorText, telegramFailureText, telegramPairingHref, telegramRecipientLabel,
  dashboardSection, drawerFocusTarget, drawerSwipe, mobileDrawerState,
  formatTokens, formatTokenMoney, ticketTokenMoney, tokenChartSeries, tokenModelOrder, tokenSeriesColor, tokenSeriesSlots, tokenShare,
  EVENT_SEVERITIES, NOTIFICATION_LEVELS, NOTIFICATION_MINIMUMS, OTHER_TOKEN_SERIES, notificationEventMuted,
} from "./logic.js";
import { createLeasesUI } from "./leases.js"; // g8 leases
import { createHomeUI } from "./home.js"; // g9 home
import { createTicketsAdminUI, isFinished, needsAck } from "./tickets-admin.js"; // g10 admin
import { createTiersUI } from "./tiers.js"; // g11 tiers
import { createQuestionsUI } from "./questions.js"; // g12 questions
import { createIdentitiesUI, retryText } from "./identities.js"; // identities
import { createBoardUI } from "./board.js"; // board
import { splitHash } from "./board-model.js"; // board

import { appGoalRow, goalRow, groupGoals, ticketEta } from "./eta.js";

const $ = id => document.getElementById(id);
/** Duration for the table: "—" when the ticket never started. */
const duration = (from, to) => span(from, to) ?? "—";
const SVG = "http://www.w3.org/2000/svg";
const TICKET_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const STATUSES = [
  { value: "", label: "All" },
  { value: "queued", label: "Queued", count: c => c.queued },
  { value: "running", label: "Running", count: c => c.running },
  { value: "awaiting_ack", label: "Awaiting ack", count: c => c.awaiting_ack },
  { value: "done", label: "Done", count: c => c.done_today, suffix: " today" },
  { value: "failed", label: "Failed", count: c => c.failed_today, suffix: " today" },
  { value: "cancelled", label: "Cancelled", count: c => c.cancelled_today, suffix: " today" }, // g10 admin
];
const REASONS = { failed: "Failed", awaiting_ack: "Awaiting ack", long_running: "Long running", worker_offline: "Worker offline" };

const state = {
  /** The coordinator identity reported by the broker. */
  me: { actor: null, label: null },
  /** identities: the signed-in admin's ID (/api/me's admin). */
  admin: null,
  view: "overview",
  overview: null,
  /** g20 ci: GET /api/ci, the newest run per branch. */
  ci: [],
  sessions: [],
  conversations: [],
  /** GET /api/accounts: one row per account with its freshest usage. */
  accounts: [],
  recent: [],
  tickets: { status: "", goal: "", clockOffset: null, worker: "", q: "", items: [], next: null, selected: null, detail: null, drafts: {},
    reveal: false, returnTo: null },
  chat: { peer: null, threads: new Map(), unread: {}, peerTickets: [] },
  history: { kind: "", actor: "", ticket: "", items: [], next: null },
};

// ------------------------------------------------------------------ helpers

/** Creates an element. props: class, text, on{Event}, dataset, and plain attributes. */
function h(tag, props = {}, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") element.className = value;
    else if (key === "text") element.textContent = String(value);
    else if (key === "dataset") Object.assign(element.dataset, value);
    else if (key.startsWith("on")) element.addEventListener(key.slice(2).toLowerCase(), value);
    else if (value === true) element.setAttribute(key, "");
    else element.setAttribute(key, String(value));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    element.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return element;
}

function svg(tag, attributes = {}) {
  const element = document.createElementNS(SVG, tag);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value));
  return element;
}

/** The ticket detail stacks under the list at this width (see app.css). */
const STACKED = window.matchMedia("(max-width: 1000px)");
/** Chat shows either the conversation list or one thread at this width. */
const MOBILE = window.matchMedia("(width < 720px)");
const NARROW_CHAT = window.matchMedia("(max-width: 720px)");
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
const time = value => (value ? new Date(value) : null);
const absolute = value => (value ? time(value).toLocaleString() : "—");
const clock = value => (value ? time(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "");
const relativeFormat = new Intl.RelativeTimeFormat(undefined, { numeric: "auto", style: "short" });

function relative(value) {
  if (!value) return "—";
  const seconds = (time(value).getTime() - Date.now()) / 1000;
  const units = [["day", 86400], ["hour", 3600], ["minute", 60]];
  for (const [unit, size] of units) {
    if (Math.abs(seconds) >= size) return relativeFormat.format(Math.round(seconds / size), unit);
  }
  return "just now";
}


function timeElement(value, text) {
  return h("time", { datetime: value ?? undefined, title: absolute(value) }, text ?? relative(value));
}

function statusPill(status, label) {
  return h("span", { class: "pill", dataset: { status } }, label ?? status.replace("_", " "));
}

function availabilityStatus(entry, showOffline = false, sandbox = null) {
  const badge = availabilityBadge(entry);
  const label = badge?.label ?? (showOffline && entry?.kind === "offline" ? "Offline" : "");
  const warnings = entry?.warnings?.join(" · ");
  return h("div", { class: "availability" },
    h("div", { class: "availability-line" }, badge
      ? h("span", { class: "pill availability-badge", dataset: { status: badge.status }, title: label },
        h("span", { "aria-hidden": "true", text: badge.icon }), h("span", { class: "availability-label", text: badge.label }))
      : sandbox ? null : h("span", { class: "muted small", text: label }),
      // g12 tiers: the worker card's "Sandbox off" warning, beside the availability badge.
      sandbox ? h("span", { class: "pill sandbox-badge", dataset: { status: sandbox.status }, title: sandbox.title },
        h("span", { "aria-hidden": "true", text: sandbox.icon }), h("span", { class: "availability-label", text: sandbox.label })) : null),
    h("p", { class: "availability-note muted small", title: warnings, text: warnings }));
}

function dot(online, label) {
  return h("span", { class: online ? "dot on" : "dot", role: "img", "aria-label": label ?? (online ? "Online" : "Offline") });
}

const name = id => displayName(id, state.me.actor, state.me.label);

function setCoordinator(info) {
  if (typeof info?.actor !== "string" || !info.actor) return;
  state.me = { actor: info.actor, label: info.label || info.actor };
}

/** Both header controls use native button activation and the same radio menu navigation. */
function wireRadioMenu(toggle, menu, items, choose) {
  const checked = () => items.find(item => item.getAttribute("aria-checked") === "true");

  function focusItem(item) {
    item.focus({ preventScroll: true });
    const top = item.offsetTop;
    const bottom = top + item.offsetHeight;
    if (top < menu.scrollTop) menu.scrollTop = top;
    else if (bottom > menu.scrollTop + menu.clientHeight) menu.scrollTop = bottom - menu.clientHeight;
  }

  function open(item = checked()) {
    menu.hidden = false;
    const anchor = toggle.getBoundingClientRect();
    const below = innerHeight - anchor.bottom - 8;
    const above = anchor.top - (MOBILE.matches && !menu.closest("#mobile-drawer") ? 64 : 8);
    const openUp = menu.scrollHeight > below && above > below;
    menu.dataset.placement = openUp ? "above" : "below";
    menu.style.maxHeight = `${Math.max(0, openUp ? above : below)}px`;
    toggle.setAttribute("aria-expanded", "true");
    focusItem(item);
  }

  function close(returnFocus = false) {
    if (menu.hidden) return;
    menu.hidden = true;
    toggle.setAttribute("aria-expanded", "false");
    if (returnFocus) toggle.focus({ preventScroll: true });
  }

  toggle.addEventListener("click", () => {
    if (menu.hidden) open();
    else close(true);
  });
  toggle.addEventListener("keydown", event => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    open(event.key === "ArrowUp" ? items.at(-1) : checked());
  });
  menu.addEventListener("keydown", event => {
    if (event.key === "Tab") {
      // Resume native tab navigation from the trigger when this menu closes.
      close(true);
    } else if (event.key === "Escape") {
      event.preventDefault();
      close(true);
    } else {
      const next = radioMenuTarget(items, document.activeElement, event.key);
      if (next) {
        event.preventDefault();
        focusItem(next);
      }
    }
  });
  for (const item of items) {
    item.addEventListener("click", () => {
      choose(item);
      close(true);
    });
  }

  document.addEventListener("click", event => {
    if (toggle.contains(event.target) || menu.contains(event.target)) return;
    const active = document.activeElement;
    close(active === null || active === document.body || menu.contains(active));
  });
  const closeOnViewportChange = () => close(menu.contains(document.activeElement));
  window.addEventListener("resize", closeOnViewportChange);
  window.addEventListener("scroll", closeOnViewportChange, { passive: true });
  return close;
}

// ------------------------------------------------------------------ theme

const THEME_KEY = "tc-theme";
const prefersDark = window.matchMedia("(prefers-color-scheme: dark)");
const themeToggle = $("theme-toggle");
const themeMenu = $("theme-menu");
const themeItems = [...themeMenu.querySelectorAll("[data-theme-choice]")];
const themeItem = choice => themeItems.find(item => item.dataset.themeChoice === choice);

function storedTheme() {
  try { return themeChoice(localStorage.getItem(THEME_KEY)); } catch { return "light"; }
}

let theme = storedTheme();

function applyTheme() {
  document.documentElement.dataset.theme = resolveTheme(theme, prefersDark.matches);
  const selected = themeItem(theme);
  const label = `Theme: ${selected.querySelector(".theme-label").textContent}`;
  themeToggle.setAttribute("aria-label", label);
  themeToggle.title = label;
  themeToggle.replaceChildren(selected.querySelector("svg").cloneNode(true));
  for (const item of themeItems) item.setAttribute("aria-checked", String(item.dataset.themeChoice === theme));
  if (state.view === "usage") renderTokenChart();
}

const closeThemeMenu = wireRadioMenu(themeToggle, themeMenu, themeItems, item => {
  theme = themeChoice(item.dataset.themeChoice);
  try { localStorage.setItem(THEME_KEY, theme); } catch { /* not persisted */ }
  applyTheme();
});

// "System" follows the OS setting live; another tab's choice applies here too.
prefersDark.addEventListener("change", () => { if (theme === "system") applyTheme(); });
window.addEventListener("storage", event => {
  if (event.key === THEME_KEY || event.key === null) {
    theme = storedTheme();
    applyTheme();
  }
});
applyTheme();

let toastTimer;
function toast(message, tone = "info") {
  const element = $("toast");
  element.textContent = message;
  element.dataset.tone = tone;
  element.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { element.hidden = true; }, tone === "error" ? 6000 : 3500);
}

function confirmDialog(title, text, action = "Confirm") {
  const dialog = $("confirm-dialog");
  $("confirm-title").textContent = title;
  $("confirm-text").textContent = text;
  $("confirm-ok").textContent = action;
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise(resolve => dialog.addEventListener("close", () => resolve(dialog.returnValue === "ok"), { once: true }));
}

function debounce(fn, ms) {
  let timer;
  return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), ms); };
}

// ------------------------------------------------------------------ API

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function api(path, { method = "GET", body } = {}) {
  // Every call sends it: writes need it, and so do the Identities API's reads.
  const headers = { accept: "application/json", "X-Ticket-Dashboard": "1" };
  if (body !== undefined) headers["content-type"] = "application/json";
  let response;
  try {
    response = await fetch(path, { method, headers, credentials: "same-origin",
      body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    setLive("down");
    throw new ApiError(0, "The broker is unreachable");
  }
  let data = null;
  try { data = await response.json(); } catch { /* not JSON */ }
  // A wrong current password on /api/me/password is a form error, not a sign-out (identities).
  if (response.status === 401 && path !== "/api/session" && path !== "/api/me/password") {
    showSignin();
    throw new ApiError(401, "Signed out");
  }
  if (!response.ok) throw Object.assign(new ApiError(response.status, data?.error ?? `Request failed (HTTP ${response.status})`), { data }); // g8 leases: keep the body (409 conflicts)
  return data;
}

function query(params) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== "" && value != null) search.set(key, String(value));
  const text = search.toString();
  return text ? `?${text}` : "";
}

function fail(error) {
  if (error instanceof ApiError && error.status === 401) return;
  toast(error.message, "error");
}

// g8 leases: the Leases view, worker line, ticket lease and assign conflicts live in leases.js.
const leasesUI = createLeasesUI({ h, $, api, toast, confirmDialog, go, name, absolute, timeElement, statusPill, fail, state,
  refreshOverview: () => refreshOverviewSoon(), reloadDetail: id => loadDetail(id),
  isAssigning: () => assigningTicket, setAssigning: busy => { assigningTicket = busy; updateTicketAssignment(); },
  onAssigned: ticket => { $("ticket-dialog").close(); toast(`Assigned ${ticket.id} to ${name(ticket.worker)}`); loadOverview().catch(fail); go(`#tickets/${encodeURIComponent(ticket.id)}`); },
  assignExtras: worker => tiersUI.assignBody(worker) }); // g11 tiers: a lease follow-up keeps the tier
// g10 admin: reassign and cancel a queued ticket, their event text and the stopped worker state live in tickets-admin.js.
const adminUI = createTicketsAdminUI({ h, $, api, toast, confirmDialog, name, statusPill, fail, state, leasesUI,
  reloadDetail: id => loadDetail(id),
  refresh: () => Promise.all([loadOverview(), state.view === "tickets" ? loadTickets(true) : null]) });
// g11 tiers: the tier, model and effort of a ticket (forms, list, detail), Settings → Model tiers and Usage by tier live in tiers.js.
const tiersUI = createTiersUI({ h, $, api, toast, fail, name, state,
  kindOf: id => actorTag(id, actorStatus(id), state.sessions.find(s => s.actor === id) ?? null).tag,
  sessionOf: id => state.sessions.find(s => s.actor === id) ?? null,
  modelReport: id => modelConfigs.rows.get(id)?.reported ?? null, modelRows: () => [...modelConfigs.rows.values()] });
// g12 questions: ask_master questions (detail section and answer form, list chip, Overview row, event text) live in questions.js.
const questionsUI = createQuestionsUI({ h, api, toast, name, timeElement,
  reloadDetail: id => loadDetail(id), rerender: ticket => questionsUI.refreshSection(ticket) });
// board: the Tickets tab's board, its filters and the order of the side panel live in board.js; the list stays here.
const boardUI = createBoardUI({ h, svg, $, api, query, fail, name, relative, timeElement, statusPill, go, state, questionsUI, adminUI, readSetting, writeSetting,
  typeOf: id => actorTag(id, actorStatus(id), state.sessions.find(s => s.actor === id) ?? null).tag,
  goals: () => goalData, phone: MOBILE, reducedMotion, redrawDetail: () => renderDetail(),
  showList: () => { renderTicketFilters(); refreshTicketView().catch(fail); } });
// identities: the Identities tab, its dialogs and the account's "Change password" live in identities.js.
const identitiesUI = createIdentitiesUI(api, h, { $, toast, confirmDialog, fail, relative, absolute,
  me: () => ({ admin: state.admin, coordinator: state.me.actor }), resetSession: actor => resetSession(actor),
  visible: () => state.view === "identities" && !$("app").hidden });
// g9 home: the Overview token usage card, home links and theme-color live in home.js.
const homeUI = createHomeUI({ h, svg, $, api, hideTooltip, visible: () => state.view === "overview" && !$("app").hidden });

// ------------------------------------------------------------------ sign-in

function showSignin() {
  setMobileDrawer("close");
  resetModelConfigs();
  accountsRefreshScheduler.setHidden(true);
  leaveNotificationSettings();
  closeStream();
  identitiesUI.reset(); // identities: close its dialogs, drop the list
  state.admin = null;
  $("app").hidden = true;
  $("signin").hidden = false;
  ($("signin-id").value ? $("signin-password") : $("signin-id")).focus();
}

$("signin-form").addEventListener("submit", async event => {
  event.preventDefault();
  const idInput = $("signin-id");
  const input = $("signin-password");
  const id = idInput.value.trim();
  const password = input.value;
  const error = $("signin-error");
  if (!id || !password) {
    error.textContent = "Enter your ID and password.";
    (id ? input : idInput).focus();
    return;
  }
  error.textContent = "";
  const button = event.submitter ?? event.target.querySelector("button");
  button.disabled = true;
  try {
    await api("/api/session", { method: "POST", body: { id, password } });
    input.value = "";
    await startApp(await api("/api/me"));
  } catch (caught) {
    error.textContent = caught.status === 401 ? "ID or password not accepted"
      : caught.status === 429 ? retryText(caught.data?.retry_after) : caught.message;
    input.select();
  } finally {
    button.disabled = false;
  }
});

$("change-password").addEventListener("click", () => { setMobileDrawer("close"); identitiesUI.changePassword(); }); // identities

$("signout").addEventListener("click", async () => {
  try { await api("/api/session", { method: "DELETE" }); } catch { /* signed out anyway */ }
  showSignin();
});

async function startApp(me) {
  setCoordinator(me);
  state.admin = typeof me?.admin === "string" ? me.admin : null; // identities
  $("identities-tab").hidden = !state.admin;
  // The chip names who is signed in: the admin (a broker without /api/me's admin: the coordinator).
  const who = state.admin ?? name(me.actor);
  $("actor").textContent = who;
  $("actor-chip").title = `Signed in as ${who}`;
  $("signin").hidden = true;
  $("app").hidden = false;
  await refreshAll();
  openStream();
  route();
  applyAccountsRefreshInterval();
  accountsRefreshScheduler.setHidden(document.hidden);
}

// ------------------------------------------------------------------ live stream

let stream;
let streamRetry = 1000;
let streamTimer;
let streamBroken = false;

function setLive(mode) {
  const live = $("live");
  if (live.dataset.state === mode) return;
  live.dataset.state = mode;
  $("live-text").textContent = { live: "Live", connecting: "Connecting", reconnecting: "Reconnecting", down: "Broker unreachable" }[mode];
  syncMobileStatus();
}

function closeStream() {
  clearTimeout(streamTimer);
  stream?.close();
  stream = undefined;
}

function openStream() {
  closeStream();
  setLive(streamBroken ? "reconnecting" : "connecting");
  stream = new EventSource("/api/stream");
  stream.addEventListener("open", () => {
    setLive("live");
    streamRetry = 1000;
    if (streamBroken) {
      streamBroken = false;
      refreshAll().catch(fail); // catch up on anything missed while disconnected
    }
  });
  stream.addEventListener("error", () => {
    streamBroken = true;
    setLive("reconnecting");
    if (stream?.readyState !== EventSource.CLOSED) return; // the browser retries by itself
    closeStream();
    streamTimer = setTimeout(async () => {
      try { await api("/api/me"); openStream(); }
      catch (error) { if (error.status !== 401) { setLive("down"); streamTimer = setTimeout(openStream, streamRetry); } }
    }, streamRetry);
    streamRetry = Math.min(streamRetry * 2, 30000);
  });
  stream.addEventListener("event", message => onEvent(JSON.parse(message.data)));
  stream.addEventListener("message", message => onMessage(JSON.parse(message.data)));
  stream.addEventListener("ticket_file", message => onTicketFile(JSON.parse(message.data))); // cs0-7
  stream.addEventListener("presence", message => onPresence(JSON.parse(message.data)));
  stream.addEventListener("usage", message => onUsage(JSON.parse(message.data)));
  stream.addEventListener("tokens", refreshTokensSoon);
  stream.addEventListener("tokens", homeUI.refreshSoon); // g9 home
}

const refreshOverviewSoon = debounce(() => loadOverview().catch(fail), 400);
const refreshTicketsSoon = debounce(() => {
  if (state.view === "tickets" && !$("app").hidden) refreshTicketView().catch(fail);
}, 400);
const refreshGoalsSoon = debounce(() => { if (boardUI.active()) loadGoals().catch(fail); }, 2000); // board
const refreshSessionsSoon = debounce(() => loadSessions().then(renderCurrent).catch(fail), 400);
const refreshModelConfigsSoon = debounce(loadModelConfigs, 300);

function onEvent(event) {
  markUpdated();
  refreshOverviewSoon();
  boardUI.onEvent(event); // board
  if (boardUI.active()) refreshGoalsSoon();
  else if (state.view === "tickets") refreshTicketsSoon();
  if (event.ticket_id && event.ticket_id === state.tickets.selected) loadDetail(event.ticket_id).catch(fail);
  if (["presence", "session_reset", "session_rejected"].includes(event.kind)) refreshSessionsSoon();
  if (event.kind === "model_config_set") refreshModelConfigsSoon();
  const filters = state.history;
  if ((!filters.kind || filters.kind === event.kind) && (!filters.actor || filters.actor === event.actor)
      && (!filters.ticket || filters.ticket === event.ticket_id) && !filters.items.some(e => e.id === event.id)) {
    filters.items.unshift(event);
    if (state.view === "history") renderHistory();
  }
  leasesUI.onEvent(event); // g8 leases
  tiersUI.onEvent(event); // g11 tiers
  identitiesUI.onEvent(event); // identities
}

function onMessage(message) {
  markUpdated();
  // A message whose delivered_at write was retried streams late: it updates its copy, takes its
  // place by id in the thread, and never replaces a newer message as the conversation's last.
  const thread = state.chat.threads.get(message.peer);
  const added = thread ? mergeMessage(thread.items, message) === "added" : true;
  const conversation = state.conversations.find(c => c.peer === message.peer);
  if (conversation && newerMessage(conversation.last, message)) conversation.last = message;
  const viewing = state.view === "chat" && state.chat.peer === message.peer && document.visibilityState === "visible";
  if (message.sender !== "operator" && added) {
    if (viewing) markRead(message.peer, message.id);
    else state.chat.unread[message.peer] = (state.chat.unread[message.peer] ?? 0) + 1;
  }
  if (message.ticket_id && message.ticket_id === state.tickets.selected) loadDetail(message.ticket_id).catch(fail);
  renderUnread();
  if (state.view === "chat") renderChat({ scroll: viewing });
}

function onPresence(worker) {
  markUpdated();
  refreshModelConfigsSoon();
  if (state.overview && worker.id !== state.me.actor) {
    const index = state.overview.workers.findIndex(w => w.id === worker.id);
    if (index >= 0) state.overview.workers[index] = { ...state.overview.workers[index], ...worker };
    else state.overview.workers.push(worker);
  }
  const conversation = state.conversations.find(c => c.peer === worker.id);
  if (conversation) Object.assign(conversation, { online: worker.online, client: worker.client, last_seen: worker.last_seen,
    account: worker.account, usage: worker.usage });
  if (worker.session !== undefined) {
    state.sessions = state.sessions.filter(s => s.actor !== worker.id);
    if (worker.session) state.sessions.push(worker.session);
  }
  refreshOverviewSoon();
  refreshAccountsSoon();
  renderCurrent();
}

const refreshAccountsSoon = debounce(() => loadAccounts().then(() => { if (state.view === "overview") renderOverview(); }).catch(fail), 400);

/** A usage report arrived: update the actor everywhere it shows, then the accounts. */
function onUsage({ actor, usage }) {
  markUpdated();
  refreshModelConfigsSoon();
  const worker = state.overview?.workers.find(w => w.id === actor);
  if (worker) worker.usage = usage;
  const conversation = state.conversations.find(c => c.peer === actor);
  if (conversation) conversation.usage = usage;
  const session = state.sessions.find(s => s.actor === actor);
  if (session) session.usage = usage;
  refreshOverviewSoon();
  refreshAccountsSoon();
  if (state.view === "workers" || state.view === "overview") renderCurrent();
}

const updatedClock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });

function markUpdated() {
  const at = new Date();
  const time = $("updated-time");
  time.dateTime = at.toISOString();
  time.textContent = updatedClock.format(at);
  $("updated").hidden = false;
  syncMobileStatus();
}

// ------------------------------------------------------------------ data loading

async function loadOverview() {
  state.overview = await api("/api/overview");
  await loadCi(); // g20 ci
  markUpdated();
  if (state.view === "overview") renderOverview();
  if (state.view === "tickets") { renderChips(); boardUI.draw(); } // board: the workers' state
  if (state.view === "workers") renderWorkers();
  if (state.view === "chat") renderChat();
  fillWorkerSelects();
}

/** g20 ci: the CI card. An older broker (404) shows none; another failure keeps the last rows. */
async function loadCi() {
  try {
    const ci = await api("/api/ci");
    state.ci = Array.isArray(ci?.runs) ? ci.runs : [];
  } catch (error) {
    if (!(error instanceof ApiError) || error.status === 401) throw error;
    if (error.status === 404) state.ci = [];
  }
}

async function loadSessions() {
  state.sessions = await api("/api/sessions");
}

async function loadConversations() {
  state.conversations = await api("/api/conversations");
  for (const conversation of state.conversations) {
    const last = conversation.last;
    if (last && last.sender !== "operator" && last.id > readMark(conversation.peer) && !(state.chat.unread[conversation.peer] > 0)) {
      state.chat.unread[conversation.peer] = 1;
    }
  }
  renderUnread();
}

async function loadRecent() {
  state.recent = (await api("/api/tickets?limit=200")).tickets;
}

async function loadAccounts() {
  state.accounts = await api("/api/accounts");
}

async function refreshAll() {
  homeUI.invalidate(); // g9 home
  await Promise.all([loadOverview(), loadSessions(), loadConversations(), loadRecent(), loadAccounts(), loadModelConfigs()]);
  const tasks = [];
  if (state.view === "tickets") tasks.push(refreshTicketView());
  if (state.tickets.selected) tasks.push(loadDetail(state.tickets.selected));
  if (state.view === "history") tasks.push(loadHistory(true));
  if (state.view === "usage") tasks.push(loadTokens());
  if (state.view === "identities") tasks.push(identitiesUI.load()); // identities
  if (state.view === "settings" && !$("settings-prices").hidden) tasks.push(loadTokenPrices());
  else if (state.view === "settings" && !$("settings-tiers").hidden) tiersUI.showSettings(); // g11 tiers
  else if (state.view === "settings") {
    tasks.push(loadNotifications());
    if ($("notification-log").open) tasks.push(loadNotificationLog());
  }
  if (state.chat.peer) tasks.push(loadThread(state.chat.peer, true));
  await Promise.all(tasks);
  renderCurrent();
}

$("refresh").addEventListener("click", () => refreshAll().then(() => toast("Refreshed")).catch(fail));

// ------------------------------------------------------------------ routing

function route() {
  const { path, search } = location.hash.startsWith("#tickets") ? splitHash(location.hash) : { path: location.hash, search: "" }; // board: its filters
  const { id: view, label } = dashboardSection(path);
  const [, ...rest] = path.replace(/^#/, "").split("/");
  const argument = rest.length ? decodeURIComponent(rest.join("/")) : null;
  const prices = view === "settings" && argument === "prices";
  const tiers = view === "settings" && argument === "tiers"; // g11 tiers
  if (state.view === "settings" && (view !== "settings" || prices || tiers)) leaveNotificationSettings(); // g11 tiers
  if (state.view === "usage" && view !== "usage") { tokenView.request++; hideTooltip(); }
  $("settings-prices").hidden = !prices;
  $("settings-tiers").hidden = !tiers; // g11 tiers
  $("settings-notifications").hidden = prices || tiers; // g11 tiers
  for (const [id, selected] of [["settings-prices-link", prices], ["settings-tiers-link", tiers], ["settings-notifications-link", !prices && !tiers]]) { // g11 tiers
    if (selected) $(id).setAttribute("aria-current", "page");
    else $(id).removeAttribute("aria-current");
  }
  const onBoard = boardUI.active() && view === "tickets"; // board: it keeps its place behind a ticket
  state.view = view;
  $("mobile-title").textContent = label; // g9 home: the app icon beside it links to Overview
  if (MOBILE.matches) {
    setMobileDrawer("nav");
    if (!onBoard) window.scrollTo(0, 0);
  }
  for (const link of document.querySelectorAll(".tabs a")) {
    if (link.dataset.tab === state.view) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  for (const section of document.querySelectorAll(".view")) section.hidden = section.id !== `view-${state.view}`;
  if (view !== "tickets") boardUI.leave(); // board
  if (state.view === "tickets") {
    const selected = argument && TICKET_ID.test(argument) ? argument : null;
    // A newly chosen ticket is brought into view once its detail renders (narrow screens).
    const another = selected !== state.tickets.selected;
    if (selected && another) state.tickets.reveal = true;
    state.tickets.selected = selected;
    renderTicketFilters();
    boardUI.enter(search); // board
    if (boardUI.active()) loadGoals().catch(fail);
    else refreshTicketView().catch(fail);
    if (selected && another && boardUI.active()) renderDetail(); // board: never the last ticket's actions under the new address
    if (selected) loadDetail(selected).catch(fail);
    else renderDetail();
  } else if (state.view === "chat") {
    selectPeer(argument).catch(fail);
  } else if (state.view === "history") {
    loadHistory(true).catch(fail);
  } else if (state.view === "usage") {
    loadTokens();
  } else if (state.view === "settings") {
    if (prices) { loadTokenPrices(); return; }
    if (tiers) { tiersUI.showSettings(); return; } // g11 tiers
    if (notifications.data) renderTelegramPairing();
    loadNotifications();
    if ($("notification-log").open) loadNotificationLog();
  } else if (state.view === "leases") { leasesUI.show(); // g8 leases
  } else if (state.view === "identities") { identitiesUI.show(); // identities
  } else if (state.view === "workers") {
    loadModelConfigs();
    loadRecent().then(renderWorkers).catch(fail);
    renderWorkers();
  } else {
    renderOverview();
  }
}

window.addEventListener("hashchange", route);

function go(hash) {
  if (location.hash === hash) route();
  else location.hash = hash;
}

function renderCurrent() {
  if (state.view === "overview") renderOverview();
  else if (state.view === "tickets") { renderChips(); renderTickets(); boardUI.tick(); renderDetail(); }
  else if (state.view === "workers") renderWorkers();
  else if (state.view === "chat") renderChat();
  else if (state.view === "history") renderHistory();
  else if (state.view === "leases") leasesUI.render(); // g8 leases
  else if (state.view === "identities") identitiesUI.render(); // identities: relative times
}

// ------------------------------------------------------------------ overview

function renderOverview() {
  const data = state.overview;
  if (!data) return;
  const c = data.counts;
  const tiles = [
    { key: "queued", label: "Queued", value: c.queued, status: "queued" },
    { key: "running", label: "Running", value: c.running, status: "running" },
    { key: "done", label: "Done today", value: c.done_today, status: "done" },
    { key: "failed", label: "Failed today", value: c.failed_today, status: "failed" },
    { key: "ack", label: "Awaiting ack", value: c.awaiting_ack, status: "awaiting_ack" },
  ];
  $("kpis").replaceChildren(...tiles.map(tile => h("button", {
    class: "kpi", type: "button", dataset: { tone: tile.status },
    "aria-label": `${tile.label}: ${tile.value}. View tickets.`,
    onClick: () => { state.tickets.status = tile.status; state.tickets.worker = ""; state.tickets.q = ""; state.tickets.goal = ""; boardUI.showStatus(tile.status); go("#tickets"); },
  }, h("span", { class: "kpi-label", text: tile.label }), h("span", { class: "kpi-value", text: tile.value }),
  h("span", { class: "kpi-hint", text: "View tickets" }))));

  const questionsRow = questionsUI.attentionRow(data.open_questions, () => { // g12 questions: open questions sit on running tickets
    state.tickets.status = "running"; state.tickets.worker = ""; state.tickets.q = ""; state.tickets.goal = ""; boardUI.showStatus("question"); go("#tickets");
  });
  $("attention").replaceChildren(...(questionsRow ? [questionsRow] : []), ...(data.attention.length ? data.attention.map(item => h("li", {},
    h("button", { class: "row-button", type: "button", onClick: () => go(`#tickets/${encodeURIComponent(item.ticket_id)}`) },
      statusPill(item.reason, REASONS[item.reason] ?? item.reason),
      h("span", { class: "row-main" },
        h("span", { class: "row-title" }, item.ticket_id, h("span", { class: "muted small", text: name(item.worker) })),
        h("span", { class: "row-sub", text: item.detail || "" }))))) : questionsRow ? [] : [h("li", { class: "empty", text: "Nothing needs attention." })])); // g12 questions

  renderChart($("chart"), data.throughput);
  renderCi(); // g20 ci
  renderAccounts();
  homeUI.show(); // g9 home
  $("overview-workers").replaceChildren(...data.workers.map(worker => h("li", { dataset: adminUI.stoppedText(worker) ? { state: "stopped" } : undefined }, // g10 admin
    h("button", { class: "row-button", type: "button", onClick: () => go(`#chat/${encodeURIComponent(worker.id)}`),
      "aria-label": `${name(worker.id)}, ${adminUI.stoppedText(worker) ?? presenceText(worker, relative)}. Open chat.` }, // g10 admin
      dot(worker.online, adminUI.stoppedText(worker) ?? presenceText(worker, relative)), // g10 admin
      h("span", { class: "row-main" },
        h("span", { class: "row-title" }, name(worker.id), h("span", { class: "muted small", text: clientLabel(worker.client) })),
        h("span", { class: "row-sub" }, worker.current_ticket ? `Running ${worker.current_ticket}`
          : worker.online && worker.client !== "mcp" ? "Idle" : adminUI.stoppedText(worker) ?? presenceText(worker, relative))), // g10 admin
      worker.current_ticket ? statusPill("running", "Running") : null))));
}

/** g20 ci: one text-only row per branch (branch, sha8, status pill, counts, wall time, age). */
function renderCi() {
  const runs = state.ci;
  $("overview-ci").replaceChildren(...(runs.length ? runs.map(run => {
    const status = String(run.status);
    const counts = `${Number(run.passed)} pass · ${Number(run.failed)} fail · ${Number(run.skipped)} skip · ${Math.round(Number(run.wall_seconds))} s`;
    const failing = Array.isArray(run.failing) && run.failing.length ? ` · ${run.failing.slice(0, 3).map(String).join(", ")}${run.failing.length > 3 ? ", …" : ""}` : "";
    return h("li", {},
      h("div", { class: "row-button" },
        statusPill(`ci_${status}`, status),
        h("span", { class: "row-main" },
          h("span", { class: "row-title" }, String(run.branch), h("span", { class: "muted small mono", text: String(run.sha).slice(0, 8) })),
          h("span", { class: "row-sub", title: run.note ? String(run.note) : undefined, text: counts + failing })),
        timeElement(run.updated_at)));
  }) : [h("li", { class: "empty", text: "No CI runs in the last 7 days." })]));
}

/** Stacked columns: done (bottom) and failed per hour, with tooltip, legend and a table view. */
function renderChart(container, rows) {
  const width = 600, height = 190, left = 30, right = 6, top = 10, bottom = 24;
  const max = Math.max(1, ...rows.map(r => r.done + r.failed));
  const step = max <= 4 ? 1 : max <= 10 ? 2 : max <= 25 ? 5 : Math.ceil(max / 5 / 5) * 5;
  const ceiling = Math.ceil(max / step) * step;
  const y = value => top + (height - top - bottom) * (1 - value / ceiling);
  const band = (width - left - right) / rows.length;
  const barWidth = Math.min(24, band * 0.62);
  const chart = svg("svg", { viewBox: `0 0 ${width} ${height}`, role: "group", "aria-label": "Tickets finished per hour, done and failed" });
  for (let value = 0; value <= ceiling; value += step) {
    chart.append(svg("line", { class: value === 0 ? "baseline" : "gridline", x1: left, x2: width - right, y1: y(value), y2: y(value) }));
    const label = svg("text", { class: "tick", x: left - 6, y: y(value) + 4, "text-anchor": "end" });
    label.textContent = String(value);
    chart.append(label);
  }
  const roundedTop = (x, yTop, w, hgt) => {
    const r = Math.min(4, hgt, w / 2);
    return `M${x},${yTop + hgt}V${yTop + r}Q${x},${yTop} ${x + r},${yTop}H${x + w - r}Q${x + w},${yTop} ${x + w},${yTop + r}V${yTop + hgt}Z`;
  };
  rows.forEach((row, index) => {
    const x = left + band * index + (band - barWidth) / 2;
    const base = y(0);
    const doneTop = y(row.done);
    const total = row.done + row.failed;
    if (row.done > 0) {
      const heightDone = base - doneTop;
      chart.append(row.failed > 0
        ? svg("rect", { class: "done", x, y: doneTop, width: barWidth, height: heightDone })
        : svg("path", { class: "done", d: roundedTop(x, doneTop, barWidth, heightDone) }));
    }
    if (row.failed > 0) {
      const gap = row.done > 0 ? 2 : 0;
      const failedTop = y(total);
      const heightFailed = Math.max(1, doneTop - failedTop - gap);
      chart.append(svg("path", { class: "failed", d: roundedTop(x, failedTop, barWidth, heightFailed) }));
    }
    const hour = new Date(row.hour);
    if (index % 3 === 0 || index === rows.length - 1) {
      const label = svg("text", { class: "tick", x: x + barWidth / 2, y: height - 6, "text-anchor": "middle" });
      label.textContent = hour.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      chart.append(label);
    }
    const label = `${hour.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}: ${row.done} done, ${row.failed} failed`;
    const hit = svg("rect", { class: "hit", x: left + band * index, y: top, width: band, height: base - top, tabindex: 0, role: "img", "aria-label": label });
    const show = event => showTooltip(event, hour, row, hit);
    hit.addEventListener("pointermove", show);
    hit.addEventListener("focus", show);
    hit.addEventListener("pointerleave", hideTooltip);
    hit.addEventListener("blur", hideTooltip);
    chart.append(hit);
  });
  const legend = h("ul", { class: "legend" },
    h("li", {}, h("span", { class: "swatch done", "aria-hidden": "true" }), "Done"),
    h("li", {}, h("span", { class: "swatch failed", "aria-hidden": "true" }), "Failed"));
  const table = h("table", { class: "mini-table" },
    h("thead", {}, h("tr", {}, h("th", { scope: "col", text: "Hour" }), h("th", { scope: "col", text: "Done" }), h("th", { scope: "col", text: "Failed" }))),
    h("tbody", {}, rows.map(row => h("tr", {},
      h("td", { text: new Date(row.hour).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) }),
      h("td", { text: row.done }), h("td", { text: row.failed })))));
  const open = container.querySelector("details")?.open ?? false;
  container.replaceChildren(chart, legend, h("details", { open }, h("summary", { text: "Show as table" }), table));
}

function showTooltip(event, hour, row, target) {
  const tooltip = $("tooltip");
  tooltip.replaceChildren(
    h("div", { class: "tt-title", text: `${hour.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} – ${new Date(hour.getTime() + 3600000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` }),
    h("div", { class: "tt-row" }, h("span", { class: "key done" }), h("strong", { text: row.done }), "done"),
    h("div", { class: "tt-row" }, h("span", { class: "key failed" }), h("strong", { text: row.failed }), "failed"));
  tooltip.hidden = false;
  const box = target.getBoundingClientRect();
  const x = event.clientX ?? box.left + box.width / 2;
  const tipWidth = tooltip.offsetWidth;
  tooltip.style.left = `${Math.min(window.innerWidth - tipWidth - 8, Math.max(8, x - tipWidth / 2))}px`;
  tooltip.style.top = `${Math.max(8, box.top - tooltip.offsetHeight - 8)}px`;
}

function hideTooltip() { $("tooltip").hidden = true; }

// ------------------------------------------------------------------ tickets

function fillWorkerSelects() {
  const workers = state.overview?.workers.map(w => w.id) ?? [];
  $("ticket-worker").replaceChildren(h("option", { value: "", text: "All workers" }),
    ...workers.map(id => h("option", { value: id, text: name(id) })));
  $("ticket-worker").value = state.tickets.worker;
  fillTicketAssignees();
  const actor = $("history-actor");
  const chosen = actor.value;
  actor.replaceChildren(h("option", { value: "", text: "All actors" }), ...[state.me.actor, "operator", ...workers].map(a => h("option", { value: a, text: name(a) })));
  actor.value = chosen;
}

function renderTicketFilters() {
  renderChips();
  renderGoalFilter();
  $("ticket-worker").value = state.tickets.worker;
  $("ticket-search").value = state.tickets.q;
}

function renderChips() {
  const counts = state.overview?.counts;
  $("status-chips").replaceChildren(...STATUSES.map(status => h("button", {
    class: "chip", type: "button", "aria-pressed": String(state.tickets.status === status.value),
    onClick: () => setTicketStatus(status.value),
  }, status.label, counts && status.count ? h("span", { class: "count", text: `${status.count(counts)}${status.suffix ?? ""}` }) : null)));
  $("ticket-status-mobile").replaceChildren(...STATUSES.map(status => h("option", {
    value: status.value, text: status.value
      ? status.label + (counts && status.count ? ` · ${status.count(counts)}` : "") : "All statuses",
  })));
  $("ticket-status-mobile").value = state.tickets.status;
}

function setTicketStatus(status) {
  state.tickets.status = status;
  renderChips();
  loadTickets(true).catch(fail);
}
$("ticket-status-mobile").addEventListener("change", event => setTicketStatus(event.target.value));

$("ticket-worker").addEventListener("change", event => { state.tickets.worker = event.target.value; loadTickets(true).catch(fail); });
$("ticket-search").addEventListener("input", debounce(event => { state.tickets.q = event.target.value.trim(); loadTickets(true).catch(fail); }, 250));
$("tickets-more").addEventListener("click", () => loadTickets(false).catch(fail));

const goalStrip = $("goal-strip");
const goalStorageKey = "tc-goals-collapsed";
goalStrip.open = readSetting(goalStorageKey) !== "1";
goalStrip.addEventListener("toggle", () => writeSetting(goalStorageKey, goalStrip.open ? "0" : "1"));

function renderGoalFilter() {
  const goal = state.tickets.goal;
  const chip = $("goal-filter");
  chip.hidden = !goal;
  chip.textContent = goal ? `Goal: ${goal} ×` : "";
  chip.setAttribute("aria-label", `Clear goal filter: ${goal}`);
  for (const button of $("goal-list").querySelectorAll(".goal-button")) {
    button.setAttribute("aria-pressed", String(button.dataset.goal === goal));
  }
}

function setGoalFilter(goal) {
  const t = state.tickets;
  if (goal === t.goal) return;
  t.goal = goal;
  t.items = [];
  t.next = null;
  renderGoalFilter();
  renderTickets();
  loadTickets(true).catch(fail);
}

$("goal-filter").addEventListener("click", () => {
  setGoalFilter("");
  if (!goalStrip.hidden) $("goal-summary").focus();
  else $("ticket-search").focus();
});

let goalRequest = 0;
async function loadGoals() {
  const request = ++goalRequest;
  let data;
  try {
    data = await api("/api/goals");
  } catch (error) {
    if (error.status === 404) return; // The Tickets list also works with pre-ETA brokers.
    throw error;
  }
  if (request !== goalRequest) return;
  goalData = data;
  renderGoals();
  boardUI.draw(); // board: goal lanes show their progress
}

// cs0-7: an app's goals (its rounds) share one collapsed row, expanded on click; the open apps are kept per tab.
let goalData = null;
const expandedApps = new Set();
function toggleAppGoals(app) {
  if (!expandedApps.delete(app)) expandedApps.add(app);
  renderGoals();
}

function renderGoals() {
  const { goals, now } = goalData;
  const list = $("goal-list");
  const active = list.contains(document.activeElement) ? document.activeElement.dataset : null;
  const { apps, single } = groupGoals(goals);
  list.replaceChildren(
    ...apps.map(group => appGoalRow(h, group, now, state.tickets.goal, setGoalFilter, expandedApps.has(group.app), toggleAppGoals)),
    ...single.map(goal => goalRow(h, goal, now, state.tickets.goal, setGoalFilter)));
  goalStrip.hidden = !goals.length;
  if (active && (active.goal || active.app)) {
    const replacement = [...list.querySelectorAll(".goal-button")].find(button =>
      active.goal ? button.dataset.goal === active.goal && button.offsetParent !== null : button.dataset.app === active.app);
    (replacement ?? (goals.length ? $("goal-summary") : $("ticket-search"))).focus({ preventScroll: true });
  }
}

function refreshTicketView() {
  return Promise.all([loadGoals().catch(fail), boardUI.active() ? boardUI.sync() : loadTickets(true)]); // board
}

let ticketRequest = 0;
async function loadTickets(reset) {
  if (boardUI.active()) return; // board: it reads its own tickets
  const t = state.tickets;
  const request = ++ticketRequest;
  // g12 questions: the open-question chips. The list never waits for them: drawn again when they arrive changed.
  questionsUI.loadOpen().then(changed => { if (changed) renderTickets(); }, () => {});
  const data = await api(`/api/tickets${query({ status: t.status, worker: t.worker, q: t.q, goal: t.goal, limit: 50, before_seq: reset ? "" : t.next })}`);
  if (request !== ticketRequest) return;
  if (Number.isFinite(data.now)) t.clockOffset = data.now - performance.now();
  t.items = reset ? data.tickets : [...t.items, ...data.tickets];
  t.next = data.next_before_seq;
  renderTickets();
}

function resultCell(ticket) {
  if (!hasResult(ticket)) return h("span", { class: "muted", text: "—" });
  return h("span", {},
    h("span", { class: "summary", title: firstLine(ticket.result), text: firstLine(ticket.result) || "(no result)" }),
    ticket.acknowledged ? h("span", { class: "muted small", text: "Acknowledged" }) : statusPill("awaiting_ack", "Needs ack"));
}

function renderTickets() {
  if (boardUI.active()) return; // board
  const t = state.tickets;
  const now = t.clockOffset == null ? Date.now() : performance.now() + t.clockOffset;
  const rows = $("ticket-rows");
  const active = document.activeElement;
  const focusedClock = active?.closest(".ticket-clock");
  const focusedTicket = rows.contains(active) && active.closest("tr")?.querySelector(".ticket-link").dataset.ticket;
  const expandedClocks = new Set([...rows.querySelectorAll(".ticket-clock[open]")].map(clock => clock.id));
  rows.replaceChildren(...t.items.map(ticket => {
    const open = () => go(`#tickets/${encodeURIComponent(ticket.id)}`);
    return h("tr", { class: "selectable", "aria-selected": String(ticket.id === t.selected), onClick: open },
      h("td", { class: "cell-ticket" }, h("button", { class: "ticket-link", type: "button", text: ticket.id,
        dataset: { ticket: ticket.id }, onClick: event => { event.stopPropagation(); open(); } }),
        questionsUI.listChip(ticket), // g12 questions: an open question
        tiersUI.listBits(ticket), // g11 tiers: the tier chip and "model · effort"
        h("span", { class: "summary", title: firstLine(ticket.body), text: firstLine(ticket.body) }),
        waitingOn(ticket) ? h("span", { class: "waiting-on", text: waitingOn(ticket) }) : null, // g20 depends_on
        ticketEta(h, ticket, now, expandedClocks.has(`ticket-clock-${ticket.id}`)),
        // Shown only as a card on phones, where the worker, assigned and duration columns are hidden.
        h("span", { class: "ticket-meta narrow-only", text: cardMeta({ ...ticket, worker: name(ticket.worker) }, relative) })),
      h("td", { class: "cell-worker", text: name(ticket.worker) }),
      h("td", { class: "cell-status" }, statusPill(ticket.status)),
      h("td", { class: "cell-assigned num hide-narrow" }, ticket.created_at ? timeElement(ticket.created_at) : "—"),
      h("td", { class: "cell-duration num hide-narrow", text: duration(ticket.claimed_at, ticket.finished_at) }),
      h("td", { class: `cell-tokens num${ticket.tokens ? "" : " no-tokens"}`,
        "aria-label": ticket.tokens ? `${formatTokens(ticket.tokens.total)} tokens` : undefined,
        title: ticket.tokens ? `${formatTokens(ticket.tokens.total)} tokens` : undefined, text: formatTokens(ticket.tokens?.total, true) }),
      // A queued or running ticket has no result line on the phone card (the table keeps "—").
      h("td", { class: hasResult(ticket) ? "result-cell" : "result-cell no-result" }, resultCell(ticket)));
  }));
  if (focusedTicket) {
    const replacement = focusedClock && $(focusedClock.id);
    if (replacement) {
      replacement.querySelector("summary").focus({ preventScroll: true });
      replacement.open = expandedClocks.has(replacement.id);
    } else {
      const link = [...rows.querySelectorAll(".ticket-link")].find(button => button.dataset.ticket === focusedTicket);
      (link ?? $("ticket-search")).focus({ preventScroll: true });
    }
  }
  $("tickets-empty").hidden = t.items.length > 0;
  $("tickets-more").hidden = !t.next;
  if (t.returnTo) {
    // Back from a stacked detail: return to the row that was open.
    const link = [...document.querySelectorAll("#ticket-rows .ticket-link")].find(b => b.dataset.ticket === t.returnTo);
    t.returnTo = null;
    if (link) {
      link.scrollIntoView({ block: "center", behavior: reducedMotion.matches ? "auto" : "smooth" });
      link.focus({ preventScroll: true });
    }
  }
}

let detailRequest = 0;
async function loadDetail(id) {
  // g12 questions: the Questions section. The detail never waits for it: only that section is drawn again, in place,
  // when the questions arrive changed while this ticket's detail is shown (the message composer, its text, focus and a
  // pending send are left alone); a failed call leaves the detail (and the last questions) as they are.
  questionsUI.load(id).then(changed => {
    if (changed && state.tickets.selected === id && state.tickets.detail?.ticket?.id === id) questionsUI.refreshSection(id);
  }, () => {});
  // board: an action on another ticket reads that one again, and must not cancel the reading of the open one.
  if (state.tickets.selected !== id) { if (boardUI.active()) await boardUI.refetch([id]); return; }
  const request = ++detailRequest;
  try {
    // cs0-7: the ticket's files come from their own route; a broker without it (or a failed call) shows none.
    const files = api(`/api/tickets/${encodeURIComponent(id)}/files`).then(data => data?.files ?? [], () => []);
    const detail = await api(`/api/tickets/${encodeURIComponent(id)}`);
    detail.files = await files;
    if (request !== detailRequest || state.tickets.selected !== id) return;
    state.tickets.detail = detail;
    adminUI.onDetail(detail.ticket); // g10 admin
    if (boardUI.active()) boardUI.take(detail.ticket); // board
  } catch (error) {
    if (state.tickets.selected !== id) return;
    if (error.status === 404) { state.tickets.detail = null; toast(`Ticket ${id} was not found`, "error"); go("#tickets"); return; }
    throw error;
  }
  renderDetail(true);
  renderTickets();
}

function timelineItems(detail) {
  const items = [];
  for (const event of detail.events) {
    if (event.kind === "message" || event.kind === "note") continue;
    const d = event.data ?? {};
    const text = {
      assigned: `Assigned to ${name(d.worker ?? detail.ticket.worker)} by ${name(event.actor)}`,
      claimed: `Claimed by ${name(event.actor)}${event.data?.model_dropped ? `; ${questionsUI.droppedText(event)}` : ""}`, // g12 questions: model_dropped
      finished: `Finished as ${d.status ?? "?"}`,
      ticket_released: `Released to ${name(d.worker ?? detail.ticket.worker)}: ${d.after ?? "?"} is done`, // g20 depends_on
      acked: `Acknowledged by ${name(event.actor)}`,
      stop: `Operator asked ${name(d.worker ?? detail.ticket.worker)} to stop`,
      assign_forced: `Forced onto ${name(d.worker ?? detail.ticket.worker)} by ${name(d.by ?? event.actor)}: ${d.reason ?? "?"}`, // g10 admin: a forced reassign
    }[event.kind] ?? questionsUI.eventText(event) ?? leasesUI.eventText(event) ?? adminUI.eventText(event) ?? `${event.kind} (${name(event.actor)})`; // g8 leases: eventText; g12 questions
    items.push({ at: event.at, kind: event.kind, status: d.status, text });
  }
  for (const message of detail.messages) {
    if (message.kind === "note") continue;
    const who = message.sender === "operator" ? `Operator to ${name(message.peer)}` : `${name(message.sender)} replied`;
    items.push({ at: message.at, kind: "message", text: `${who}: ${message.body}` });
  }
  return items.sort((a, b) => (a.at ?? "").localeCompare(b.at ?? ""));
}

/** loaded: the detail was just read. The board's panel is otherwise drawn again only when it has something new. */
function renderDetail(loaded = false) {
  const panel = $("ticket-detail");
  const t = state.tickets;
  const onBoard = boardUI.active(); // board
  const detail = t.detail && t.detail.ticket.id === t.selected ? t.detail : onBoard && t.selected ? boardUI.partial(t.selected) : null;
  panel.hidden = !t.selected;
  panel.parentElement.classList.toggle("open", Boolean(t.selected));
  if (!t.selected) { boardUI.panelChanged(null); return; }
  if (onBoard && !boardUI.panelChanged(detail, loaded)) return;
  if (!detail) { panel.replaceChildren(h("p", { class: "muted", text: "Loading…" })); return; }
  const ticket = detail.ticket;
  const finished = isFinished(ticket.status); // g10 admin: cancelled is finished too
  const worker = state.overview?.workers.find(w => w.id === ticket.worker);
  const draft = t.drafts[ticket.id] ?? "";
  const body = h("textarea", { id: "detail-message", rows: 3, maxlength: 12000, placeholder: `Message ${name(ticket.worker)} about ${ticket.id}`,
    onInput: event => { t.drafts[ticket.id] = event.target.value; } });
  body.value = draft;
  const send = h("button", { class: "button primary small", type: "submit", text: sendLabel(worker) });
  const timeline = timelineItems(detail);
  const refocus = questionsUI.keepFocus(); // g12 questions: a re-render keeps a focused answer box
  // The sections the list's detail and the board's panel share; each puts them in its own order.
  const parts = {
    waiting: waitingOn(ticket) ? h("span", { class: "waiting-on", text: waitingOn(ticket) }) : null, // g20 depends_on
    tokens: ticketTokenBreakdown(ticket.tokens),
    tiers: tiersUI.detailSection(ticket), // g11 tiers and g15 follow-up
    lease: leasesUI.ticketSection(ticket), // g8 leases
    files: filesSection(ticket.id, detail.files), // cs0-7 ticket files
    questions: questionsUI.detailSection(ticket), // g12 questions: each question, its times, status and answer; an answer box while open
    result: finished && (ticket.status !== "cancelled" || Boolean(ticket.result)), // g10 admin
    timeline: h("section", {}, h("h4", { text: "Timeline" }), timeline.length
      ? h("ol", { class: "timeline" }, timeline.map(item => h("li", { dataset: { kind: item.kind, status: item.status ?? "" } },
        h("span", { text: item.text }), item.at ? timeElement(item.at, absolute(item.at)) : null)))
      : h("p", { class: "muted small", text: "No events recorded." })),
    actions: h("div", { class: "actions" },
      needsAck(ticket) ? h("button", { class: "button primary small", type: "button", text: "Acknowledge", // g10 admin: needsAck
        onClick: event => acknowledge(ticket.id, event.currentTarget) }) : null,
      ticket.status === "cancelled" ? h("span", { class: "muted small" }, "Cancelled ", timeElement(ticket.finished_at)) // g10 admin: no ack
        : finished && ticket.acknowledged ? h("span", { class: "muted small" }, "Acknowledged ", timeElement(ticket.acked_at)) : null,
      ...adminUI.detailButtons(ticket), // g10 admin: Reassign… and Cancel ticket… on a queued ticket
      h("button", { class: "button small", type: "button", text: "Retry as new ticket",
        onClick: () => openTicketDialog({ id: retryId(ticket.id), worker: ticket.worker, body: ticket.body, tier: ticket.tier }) }), // g11 tiers: keep the tier
      h("button", { class: "button ghost small", type: "button", text: `Chat with ${name(ticket.worker)}`,
        onClick: () => go(`#chat/${encodeURIComponent(ticket.worker)}`) })),
    message: h("form", { class: "ticket-message", onSubmit: event => sendTicketMessage(event, ticket, body, send) },
      h("label", { for: "detail-message", text: `Message ${name(ticket.worker)} about this ticket` }),
      body,
      h("div", { class: "composer-row" }, h("span", { class: "muted small", text: `${name(state.me.actor)} also gets a note.` }), send)),
  };
  if (onBoard) { boardUI.showPanel(detail, parts); refocus(); t.reveal = false; return; } // board
  // replaceChildren turns null into the text "null": leave out the sections a ticket does not have.
  panel.replaceChildren(...[
    h("div", { class: "detail-head" },
      h("div", {},
        h("button", { class: "button ghost small stacked-only", type: "button", text: "\u2190 Back to list",
          onClick: () => { t.returnTo = ticket.id; go("#tickets"); } }),
        h("h3", { id: "detail-title", tabindex: "-1", text: ticket.id }),
        h("div", { class: "detail-meta" }, statusPill(ticket.status), parts.waiting,
          h("span", {}, "Worker ", h("strong", { text: name(ticket.worker) })),
          ticket.created_at ? h("span", {}, "Assigned ", timeElement(ticket.created_at)) : h("span", { text: "Legacy ticket, no times" }))),
      h("button", { class: "button ghost small", type: "button", "aria-label": "Close details", text: "Close", onClick: () => go("#tickets") })),
    parts.tokens, ...parts.tiers, parts.lease,
    h("section", {}, h("h4", { text: "Body" }), h("pre", { class: "box", text: ticket.body })),
    parts.files, parts.questions,
    parts.result ? h("section", {}, h("h4", { text: "Result" }), h("pre", { class: "box", text: ticket.result ?? "(none)" })) : null,
    parts.timeline, parts.actions, parts.message,
  ].filter(Boolean));
  refocus(); // g12 questions
  if (t.reveal) {
    t.reveal = false;
    // On narrow screens the detail sits below a long list: bring it into view and focus its heading.
    if (STACKED.matches) {
      panel.scrollIntoView({ block: "start", behavior: reducedMotion.matches ? "auto" : "smooth" });
      $("detail-title").focus({ preventScroll: true });
    }
  }
}

// cs0-7: a ticket's input and output files. Images show as thumbnails that open the full file; both go through
// the authenticated file route (same-origin cookie), so nothing is public. Names are worker text: set as text only.
const FILE_IMAGE = new Set(["image/png", "image/jpeg", "image/webp"]);
function fileSize(bytes) {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 999_500) return `${(bytes / 1000).toFixed(bytes < 10_000 ? 1 : 0)} kB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

function filesSection(id, files) {
  if (!files?.length) return null;
  const item = file => {
    const href = `/api/tickets/${encodeURIComponent(id)}/files/${encodeURIComponent(file.id)}`;
    const meta = `${file.direction === "out" ? "Output" : "Input"} · ${fileSize(file.bytes)}`;
    const image = FILE_IMAGE.has(file.mime);
    return h("li", { class: image ? "ticket-file image" : "ticket-file", dataset: { direction: file.direction } },
      h("a", { href, target: "_blank", rel: "noopener", title: `${file.name} (${meta})` },
        image ? h("img", { src: href, alt: "", loading: "lazy", decoding: "async" }) : null,
        h("span", { class: "ticket-file-name", text: file.name })),
      h("span", { class: "ticket-file-meta muted small", text: meta }));
  };
  return h("section", { class: "ticket-files" }, h("h4", { text: `Files (${files.length})` }),
    h("ul", { class: "ticket-file-list" }, files.map(item)));
}

// A file a worker just uploaded: reload the shown ticket's detail so it appears (once per burst of uploads).
const reloadDetailSoon = debounce(id => {
  if (state.view === "tickets" && state.tickets.selected === id) loadDetail(id).catch(fail);
}, 500);
function onTicketFile(data) {
  if (state.view === "tickets" && state.tickets.selected === data?.ticket_id) reloadDetailSoon(data.ticket_id);
}

function retryId(id) {
  const match = id.match(/^(.*)-retry(?:-(\d+))?$/);
  const candidate = match ? `${match[1]}-retry-${Number(match[2] ?? 1) + 1}` : `${id}-retry`;
  return candidate.slice(0, 80);
}

async function acknowledge(id, button) {
  button.disabled = true;
  try {
    await api(`/api/tickets/${encodeURIComponent(id)}/ack`, { method: "POST" });
    toast(`Acknowledged ${id}`);
    await Promise.all([loadDetail(id), loadOverview()]);
    if (state.view === "tickets") await loadTickets(true);
  } catch (error) { fail(error); button.disabled = false; }
}

async function sendTicketMessage(event, ticket, textarea, button) {
  event.preventDefault();
  const text = textarea.value.trim();
  if (!text) { textarea.focus(); return; }
  button.disabled = true;
  try {
    await postMessage(ticket.worker, text, ticket.id);
    state.tickets.drafts[ticket.id] = "";
    textarea.value = "";
    toast(`Sent to ${name(ticket.worker)}; ${name(state.me.actor)} got a note`);
  } catch (error) { fail(error); }
  finally { button.disabled = false; }
}

// ------------------------------------------------------------------ new ticket

const UNAVAILABLE_ERROR = "worker unavailable:";
let assignmentConflict = null;
let assigningTicket = false;

function assignmentEntry(id) {
  return assignmentConflict?.id === id ? assignmentConflict : actorStatus(id);
}

function assignmentReason(entry) {
  return entry.reason || availabilityBadge(entry)?.label || (entry.kind === "offline" ? "Offline" : "Unavailable");
}

function fillTicketAssignees() {
  const picker = $("ticket-assignee");
  const current = picker.value;
  picker.replaceChildren(...(state.overview?.workers ?? []).map(worker => {
    const entry = assignmentEntry(worker.id);
    if (canAssign(entry)) return h("option", { value: worker.id, text: name(worker.id) });
    return h("option", { value: worker.id, class: "unavailable", text: `${name(worker.id)} — ${assignmentReason(entry)}` });
  }));
  picker.value = current;
  updateTicketAssignment();
  tiersUI.refreshAssign(); // g11 tiers
}

function updateTicketAssignment() {
  const picker = $("ticket-assignee");
  const entry = assignmentEntry(picker.value);
  const unavailable = entry?.available === false;
  const force = $("ticket-force");
  const reason = unavailable ? assignmentReason(entry) : "";
  const reasonLine = $("ticket-availability-reason");
  if (reasonLine.textContent !== reason) reasonLine.textContent = reason;
  $("ticket-availability").hidden = !unavailable;
  picker.classList.toggle("unavailable", unavailable);
  if (!unavailable) force.checked = false;
  force.disabled = picker.disabled = $("ticket-cancel").disabled = assigningTicket;
  $("ticket-submit").disabled = assigningTicket || !canAssign(entry, force.checked);
}

function openTicketDialog({ id = "", worker = "", body = "", tier = null } = {}) { // g11 tiers: tier
  assignmentConflict = null;
  $("ticket-force").checked = false;
  fillTicketAssignees();
  const picker = $("ticket-assignee");
  $("ticket-id").value = id;
  picker.value = worker || picker.options[0]?.value || "";
  $("ticket-body").value = body;
  $("ticket-error").textContent = "";
  leasesUI.resetAssign(); // g8 leases
  tiersUI.resetAssign({ tier }); // g11 tiers
  for (const field of ["ticket-id", "ticket-body"]) delete $(field).dataset.touched;
  updateBodyCount();
  updateTicketAssignment();
  $("ticket-dialog").showModal();
  $(id ? "ticket-body" : "ticket-id").focus();
}

function updateBodyCount() {
  $("ticket-body-count").textContent = `${$("ticket-body").value.length} / 8000`;
}

$("new-ticket").addEventListener("click", () => openTicketDialog());
$("ticket-cancel").addEventListener("click", () => $("ticket-dialog").close());
$("ticket-dialog").addEventListener("cancel", event => { if (assigningTicket) event.preventDefault(); });
$("ticket-body").addEventListener("input", updateBodyCount);
$("ticket-force").addEventListener("change", updateTicketAssignment);
$("ticket-assignee").addEventListener("change", () => {
  assignmentConflict = null;
  $("ticket-force").checked = false;
  $("ticket-error").textContent = "";
  fillTicketAssignees();
});
for (const field of ["ticket-id", "ticket-body"]) $(field).addEventListener("blur", event => { event.target.dataset.touched = "1"; });

$("ticket-form").addEventListener("submit", async event => {
  event.preventDefault();
  const id = $("ticket-id").value.trim();
  const worker = $("ticket-assignee").value;
  const body = $("ticket-body").value;
  const error = $("ticket-error");
  for (const field of ["ticket-id", "ticket-body"]) $(field).dataset.touched = "1";
  if (!TICKET_ID.test(id)) { error.textContent = "Use 1 to 80 letters, digits, dots, dashes or underscores, starting with a letter or digit."; $("ticket-id").focus(); return; }
  if (!worker) { error.textContent = "Choose a worker."; $("ticket-assignee").focus(); return; }
  if (!body.trim() || body.length > 8000) { error.textContent = "Write instructions of 1 to 8000 characters."; $("ticket-body").focus(); return; }
  const force = $("ticket-force").checked;
  if (assigningTicket || !canAssign(assignmentEntry(worker), force)) return;
  const paths = leasesUI.assignPaths(); // g8 leases
  if (paths === false) return; // g8 leases
  error.textContent = "";
  assigningTicket = true;
  updateTicketAssignment();
  let unavailableResponse = false;
  try {
    const ticket = await api("/api/tickets", { method: "POST", body: { id, worker, body, ...(force ? { force: true } : {}), ...(paths ? { paths } : {}),
      ...tiersUI.assignBody(worker) } }); // g8 leases: paths; g11 tiers: tier, model, effort
    $("ticket-dialog").close();
    toast(`Assigned ${ticket.id} to ${name(ticket.worker)}`);
    loadOverview().catch(fail);
    go(`#tickets/${encodeURIComponent(ticket.id)}`);
  } catch (caught) {
    if (caught.status === 409 && caught.message.startsWith(UNAVAILABLE_ERROR)) {
      unavailableResponse = true;
      assignmentConflict = { id: worker, available: false, reason: caught.message.slice(UNAVAILABLE_ERROR.length).trim() };
      $("ticket-force").checked = false;
      fillTicketAssignees();
    } else if (leasesUI.handleAssignError(caught, { id, worker, body, paths })) { // g8 leases
    } else {
      error.textContent = caught.message;
    }
  } finally {
    assigningTicket = false;
    updateTicketAssignment();
    if (unavailableResponse) $("ticket-force").focus();
  }
});

// ------------------------------------------------------------------ workers

function actorStatus(id) {
  if (id === state.me.actor) {
    const conversation = state.conversations.find(c => c.peer === id);
    return { id, online: conversation?.online ?? false, client: conversation?.client ?? null, current_ticket: null,
      last_seen: conversation?.last_seen ?? null, account: conversation?.account ?? null, usage: conversation?.usage ?? null };
  }
  return state.overview?.workers.find(w => w.id === id);
}

// Workers toolbar: filter by tag and sort, both kept in localStorage.
const WORKER_FILTER_KEY = "tc-worker-filter";
const WORKER_SORT_KEY = "tc-worker-sort";
function readSetting(key) { try { return localStorage.getItem(key); } catch { return null; } }
function writeSetting(key, value) { try { localStorage.setItem(key, value); } catch { /* not persisted */ } }
const workersView = { filter: workerFilter(readSetting(WORKER_FILTER_KEY)), sort: workerSort(readSetting(WORKER_SORT_KEY)) };

$("worker-sort").value = workersView.sort;
$("worker-sort").addEventListener("change", event => {
  workersView.sort = workerSort(event.target.value);
  writeSetting(WORKER_SORT_KEY, workersView.sort);
  renderWorkers();
});

/** Every card's sort and filter keys: tag, quota and display name. */
function configuredActorIds() {
  return [state.me.actor, ...(state.overview?.workers ?? []).map(worker => worker.id)];
}

function workerEntries() {
  return configuredActorIds().map(id => {
    const worker = actorStatus(id);
    const session = state.sessions.find(s => s.actor === id) ?? null;
    const { tag, inferred } = actorTag(id, worker, session);
    return { id, name: name(id), tag, inferred, quota: quotaOf(worker?.usage), worker };
  });
}

function renderWorkerToolbar(entries) {
  const counts = tagCounts(entries);
  $("worker-filter").replaceChildren(...WORKER_FILTERS.map(value =>
    h("button", { class: "chip", type: "button", "aria-pressed": String(workersView.filter === value),
      onClick: () => { workersView.filter = value; writeSetting(WORKER_FILTER_KEY, value); renderWorkers(); } },
    TAGS[value] ?? "All", h("span", { class: "count", text: counts[value] }))));
  $("worker-sort").value = workersView.sort;
}

/**
 * Re-render without moving the page: the scroll position stays, and keyboard focus returns to
 * the same control of the same card (data-actor and data-focus-key), wherever the card moved.
 */
function keepPlace(container, render) {
  const active = document.activeElement;
  const inside = active instanceof HTMLElement && container.contains(active);
  const actor = inside ? active.closest("[data-actor]")?.dataset.actor : null;
  const key = inside ? active.dataset.focusKey : null;
  const top = window.scrollY;
  render();
  if (actor && key) {
    const again = [...container.querySelectorAll("[data-actor]")].find(card => card.dataset.actor === actor)
      ?.querySelector(`[data-focus-key="${CSS.escape(key)}"]`);
    again?.focus({ preventScroll: true });
  }
  if (window.scrollY !== top) window.scrollTo(window.scrollX, top);
}

function renderWorkers() {
  if (!state.overview) return;
  const entries = workerEntries();
  renderWorkerToolbar(entries);
  const shown = arrangeWorkers(entries, state.me.actor, workersView.filter, workersView.sort);
  keepPlace($("worker-cards"), () => $("worker-cards").replaceChildren(...shown.map(entry => workerCard(entry.id, entry.worker, entry))));
  $("workers-empty").hidden = shown.length > 0;
}

/** The tag chip: the word carries the meaning; an inferred tag is dashed and says so. */
function tagChip({ tag, inferred }) {
  return h("span", { class: inferred ? "tag-chip inferred" : "tag-chip", dataset: { tag },
    title: inferred ? `${TAGS[tag]} (inferred from the actor ID: no client seen yet)` : `${TAGS[tag]} client`, text: TAGS[tag] });
}

/** The account line: the reported account (usually an email), or "—" when unknown. */
function accountLine(account) {
  return h("p", { class: "account", title: account ?? "No account reported", dataset: { section: "account" } },
    h("span", { class: "sr-only", text: "Account: " }), account ?? "—");
}

/**
 * The worker card's sections, in order. Every card renders all of them, an absent one as an empty
 * element, and from 720 px each takes one row of the cards grid (CSS subgrid), so a section starts
 * at the same height on every card in a row. data-section names them for tests and layout checks.
 */
const WORKER_CARD_SECTIONS = ["header", "account", "status", "badges", "leases", "model", "model-note",
  "counts", "usage-head", "usage-body", "pin", "actions"];

/** A section that may be absent (null): its content, or an empty row element of the same name. */
const cardSlot = (section, content) => h("div", { class: "card-slot", dataset: { section } }, content);

/**
 * Every card has the same sections in the same order (WORKER_CARD_SECTIONS): header, account,
 * status and current ticket, availability badge, leases, model and effort, model note and
 * subagents, counts, usage heading, usage body, session pin box, actions (bottom).
 */
function workerCard(id, worker, entry = actorTag(id, worker, null)) {
  const session = state.sessions.find(s => s.actor === id) ?? null;
  const coordinator = id === state.me.actor;
  const status = adminUI.stoppedText(worker) ?? presenceText(worker, relative); // g10 admin: stopped (session released)
  let counts;
  if (coordinator) {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    counts = [[state.overview?.counts.awaiting_ack ?? 0, "awaiting ack"],
      [state.recent.filter(t => t.created_at && time(t.created_at) >= today).length, "assigned today"]];
  } else {
    const mine = state.recent.filter(t => t.worker === id);
    counts = ["queued", "running", "done", "failed"].map(s => [mine.filter(t => t.status === s).length, s]);
  }
  const current = worker?.current_ticket;
  const availability = availabilityStatus(worker, false, sandboxBadge(worker)); // g12 tiers: Sandbox off
  availability.dataset.section = "badges";
  return h("article", { class: "card worker-card", "aria-labelledby": `worker-${id}`,
    dataset: { actor: id, ...(adminUI.stoppedText(worker) ? { state: "stopped" } : {}) } }, // g10 admin
    h("div", { class: "worker-head", dataset: { section: "header" } },
      h("h3", { id: `worker-${id}`, title: name(id) }, dot(worker?.online, status), h("span", { class: "worker-name", text: name(id) })),
      h("span", { class: "worker-tags" }, tagChip(entry),
        coordinator ? h("span", { class: "tag-chip role", title: `Coordinator (actor ${id})`, text: "Coordinator" }) : null)),
    accountLine(worker?.account ?? null),
    h("dl", { class: "facts", dataset: { section: "status" } },
      h("dt", { text: "Status" }), h("dd", { text: status, title: status }),
      h("dt", { text: "Current" }), h("dd", {}, coordinator ? "—" : current
        ? h("button", { class: "tag", type: "button", text: current, title: current, dataset: { focusKey: "current" },
          onClick: () => go(`#tickets/${encodeURIComponent(current)}`) })
        : "Idle")),
    availability,
    cardSlot("leases", leasesUI.workerLine(id, worker)), // g8 leases
    ...modelConfigControls(id),
    h("ul", { class: `counts ${coordinator ? "two" : "four"}`, "aria-label": coordinator ? "Coordinator tickets" : "Recent tickets",
      dataset: { section: "counts" } },
      counts.map(([value, label]) => h("li", {}, h("strong", { text: value }), h("span", { text: label })))),
    usageSection(worker?.usage ?? null, 3),
    h("div", { class: session ? "pin" : "pin empty", dataset: { section: "pin" } },
      h("div", { class: "pin-id" }, session
        ? [h("span", { class: "sr-only", text: "Session " }), h("code", { text: session.session_id_short }), ` · ${session.kind}`]
        : "No session pinned"),
      session ? h("button", { class: "button danger small pin-reset", type: "button", text: "Reset session", dataset: { focusKey: "reset" },
        onClick: () => resetSession(id) }) : null,
      h("div", { class: "pin-seen muted small", title: session ? `Pinned ${absolute(session.pinned_at)}, seen ${absolute(session.last_seen_at)}` : "" },
        session ? ["Pinned ", timeElement(session.pinned_at), " · seen ", timeElement(session.last_seen_at)] : "The next session to connect pins.")),
    h("div", { class: "actions", dataset: { section: "actions" } },
      coordinator ? null : h("button", { class: "button small", type: "button", text: "Assign", dataset: { focusKey: "assign" },
        onClick: () => openTicketDialog({ worker: id }) }),
      h("button", { class: "button ghost small", type: "button", text: "Chat", dataset: { focusKey: "chat" },
        onClick: () => go(`#chat/${encodeURIComponent(id)}`) })));
}

// ------------------------------------------------------------------ usage

const formatTime = date => date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const formatDay = date => date.toLocaleDateString([], { weekday: "short" });
const RING = { size: 64, stroke: 6 };
const SEVERITY_ICONS = {
  // A triangle with "!" for high, an octagon with "!" for near the limit.
  high: "M8 1.8 15 14.2H1Z M8 6v3.6 M8 11.6v.4",
  critical: "M5.2 1.5h5.6l3.7 3.7v5.6l-3.7 3.7H5.2l-3.7-3.7V5.2Z M8 4.6v4.2 M8 11v.4",
};

function updatedText(observedAt) {
  return isStale(observedAt) ? `stale · updated ${relative(observedAt)}` : `updated ${relative(observedAt)}`;
}

/** The severity word with its icon, or an empty line of the same height. */
function severityLine(percent) {
  const level = severity(percent);
  if (level === "normal") return h("span", { class: "meter-status", "aria-hidden": "true" });
  const icon = svg("svg", { viewBox: "0 0 16 16", width: 12, height: 12, "aria-hidden": "true" });
  icon.append(svg("path", { d: SEVERITY_ICONS[level], fill: "none", stroke: "currentColor", "stroke-width": 1.6,
    "stroke-linecap": "round", "stroke-linejoin": "round" }));
  return h("span", { class: "meter-status", dataset: { severity: level } }, icon, SEVERITY_WORDS[level]);
}

/**
 * One radial meter: a 64 px ring (6 px stroke, round cap) filling clockwise from 12 o'clock, the
 * percentage in the middle in text ink, then the label, the reset time and the severity line.
 */
function meterElement(meter, usage, compact = false) {
  const inactive = compact && meter.limiting === false;
  const { size, stroke } = RING;
  const radius = (size - stroke) / 2;
  const length = 2 * Math.PI * radius;
  const percent = Math.max(0, Math.min(100, meter.percent));
  const level = severity(percent);
  const ring = svg("svg", { class: "ring-svg", viewBox: `0 0 ${size} ${size}`, width: size, height: size, "aria-hidden": "true" });
  ring.append(svg("circle", { class: "ring-track", cx: size / 2, cy: size / 2, r: radius, "stroke-width": stroke }));
  if (percent > 0) {
    ring.append(svg("circle", { class: "ring-fill", cx: size / 2, cy: size / 2, r: radius, "stroke-width": stroke,
      "stroke-dasharray": `${(length * percent) / 100} ${length}`, transform: `rotate(-90 ${size / 2} ${size / 2})` }));
  }
  const stale = isStale(usage.observed_at);
  const label = meterLabel(meter, formatTime, formatDay) + (inactive ? ", not in use" : "") + (stale ? `, stale, updated ${relative(usage.observed_at)}` : "");
  const element = h("div", { class: "meter", role: "img", tabindex: 0, "aria-label": label, dataset: { severity: level, focusKey: `meter-${meter.key}`, limiting: String(!inactive) } },
    h("div", { class: "ring" }, ring, h("span", { class: "ring-value", "aria-hidden": "true", text: `${Math.round(percent)}%` })),
    h("span", { class: "meter-label", "aria-hidden": "true", text: meter.kind === "spend" ? meter.caption : meter.label }),
    h("span", { class: "meter-reset", "aria-hidden": "true",
      text: meter.kind === "spend" ? meter.period ?? "API key" : resetText(meter.resets_at, Date.now(), formatTime, formatDay) || "\u00a0" }),
    inactive ? h("span", { class: "meter-status", text: "Not in use" }) : severityLine(percent));
  const show = event => showUsageTooltip(event, element, meter, usage, inactive);
  element.addEventListener("pointermove", show);
  element.addEventListener("focus", show);
  element.addEventListener("pointerleave", hideTooltip);
  element.addEventListener("blur", hideTooltip);
  return element;
}

function showUsageTooltip(event, target, meter, usage, inactive) {
  const rows = [inactive ? "Not in use" : `${meter.percent.toFixed(1).replace(/\.0$/, "")}% used`];
  if (meter.caption) rows.push(`${meter.caption}${meter.period ? ` ${meter.period}` : ""}`);
  if (meter.resets_at) rows.push(`Resets ${absolute(meter.resets_at)}`);
  if (meter.window_minutes) rows.push(`Window ${meter.window_minutes} min`);
  if (usage.plan) rows.push(`Plan ${usage.plan}`);
  rows.push(updatedText(usage.observed_at));
  const tooltip = $("tooltip");
  tooltip.replaceChildren(h("div", { class: "tt-title", text: limitName(meter) }), ...rows.map(row => h("div", { class: "tt-row", text: row })));
  tooltip.hidden = false;
  const box = target.getBoundingClientRect();
  const x = event.clientX ?? box.left + box.width / 2;
  const width = tooltip.offsetWidth;
  tooltip.style.left = `${Math.min(window.innerWidth - width - 8, Math.max(8, x - width / 2))}px`;
  const above = box.top - tooltip.offsetHeight - 8;
  tooltip.style.top = `${above >= 8 ? above : box.bottom + 8}px`;
}

/** Up to max meters, else one stat figure, else "No usage reported yet". Compact meters share the width. */
function usageBody(usage, max, compact = false) {
  const meters = usageMeters(usage, max);
  if (meters.length) return h("div", { class: compact ? "meters compact" : "meters" }, meters.map(meter => meterElement(meter, usage, compact)));
  const stat = usageStat(usage);
  if (stat) {
    return h("div", { class: "usage-stat", role: "img", "aria-label": `${stat.value} ${stat.unit}` },
      h("strong", { "aria-hidden": "true", text: stat.value }), h("span", { "aria-hidden": "true", text: stat.unit }));
  }
  return h("p", { class: "usage-empty", text: "No usage reported yet" });
}

/** A worker card's Usage section: always the same height, with or without data. Its two rows are card rows. */
function usageSection(usage, max) {
  const stale = usage && isStale(usage.observed_at);
  return h("section", { class: `usage${stale ? " stale" : ""}`, "aria-label": "Usage" },
    h("div", { class: "usage-head", dataset: { section: "usage-head" } }, h("span", { text: "Usage" }),
      usage ? h("span", { class: "usage-updated", title: absolute(usage.observed_at), text: updatedText(usage.observed_at) }) : null),
    h("div", { class: "usage-body", dataset: { section: "usage-body" } }, usageBody(usage, max)));
}

/** Overview: one row per account with its rings, actors and updated time, plus a table view. */
// Accounts view: Cards (default) or Table, kept in localStorage like the theme.
const ACCOUNTS_REFRESH_KEY = "tc-accounts-refresh";
const accountsRefreshButton = $("accounts-refresh-now");
const accountsRefreshMenu = $("accounts-refresh-menu");

function storedAccountsRefresh() {
  try { return accountsRefreshChoice(localStorage.getItem(ACCOUNTS_REFRESH_KEY)); } catch { return "off"; }
}

let accountsRefreshInterval = storedAccountsRefresh();
const accountsRefreshItems = Object.keys(ACCOUNTS_REFRESH_INTERVALS).map(choice =>
  h("button", { class: "radio-menu-item", type: "button", role: "menuitemradio", tabindex: "-1", dataset: { choice } },
    accountsRefreshLabel(choice), h("span", { class: "menu-check", "aria-hidden": "true", text: "✓" })));
accountsRefreshMenu.replaceChildren(...accountsRefreshItems);

function renderAccountsRefreshLabel(busy = false) {
  const interval = accountsRefreshInterval === "off" ? "" : ` · ${accountsRefreshLabel(accountsRefreshInterval)}`;
  $("accounts-refresh-label").textContent = `${busy ? "Refreshing…" : "Refresh"}${interval}`;
  accountsRefreshButton.setAttribute("aria-busy", String(busy));
  accountsRefreshButton.setAttribute("aria-disabled", String(busy));
}

function applyAccountsRefreshInterval() {
  for (const item of accountsRefreshItems) item.setAttribute("aria-checked", String(item.dataset.choice === accountsRefreshInterval));
  renderAccountsRefreshLabel(accountsRefreshButton.getAttribute("aria-busy") === "true");
  accountsRefreshScheduler.setDelay(ACCOUNTS_REFRESH_INTERVALS[accountsRefreshInterval]);
}

async function refreshAccountsUsage() {
  renderAccountsRefreshLabel(true);
  try {
    let error;
    try {
      await api("/api/usage/refresh", { method: "POST" });
    } catch (caught) {
      if (caught.status !== 429) error = caught;
    }
    if ($("app").hidden) return;
    const reads = await Promise.allSettled([loadAccounts(), loadOverview(), homeUI.invalidate()]); // g9 home: never rejects
    if (state.view === "overview") renderAccounts();
    error ??= reads.find(result => result.status === "rejected" && result.reason.status !== 429)?.reason;
    const note = $("accounts-refresh-error");
    const message = error && error.status !== 401 ? `Usage refresh failed. ${error.message}` : "";
    if (note.textContent !== message) note.textContent = message;
    note.hidden = !message;
  } finally {
    renderAccountsRefreshLabel();
  }
}

const accountsRefreshScheduler = createAccountsRefreshScheduler(refreshAccountsUsage, { onError: fail });
accountsRefreshScheduler.setHidden(true);
applyAccountsRefreshInterval();
accountsRefreshButton.addEventListener("click", () => accountsRefreshScheduler.refreshNow().catch(fail));
wireRadioMenu($("accounts-refresh-toggle"), accountsRefreshMenu, accountsRefreshItems, item => {
  const choice = item.dataset.choice;
  accountsRefreshInterval = choice;
  try { localStorage.setItem(ACCOUNTS_REFRESH_KEY, choice); } catch { /* not persisted */ }
  applyAccountsRefreshInterval();
});

const ACCOUNTS_VIEW_KEY = "tc-accounts-view";
let accountsView = accountsViewChoice(readSetting(ACCOUNTS_VIEW_KEY));
for (const button of document.querySelectorAll("[data-accounts-view]")) {
  button.addEventListener("click", () => {
    accountsView = accountsViewChoice(button.dataset.accountsView);
    writeSetting(ACCOUNTS_VIEW_KEY, accountsView);
    renderAccounts();
  });
}

/** The tags of the actors using an account, in tag order. */
const accountRowTags = row => accountTags(row.actors.map(actor => actorTag(actor, actorStatus(actor), state.sessions.find(s => s.actor === actor) ?? null).tag));

/** One account as a card: the email with its tags and actors, the rings side by side, then the time. */
function accountCard(row) {
  const stale = row.usage && isStale(row.observed_at);
  const tags = accountRowTags(row);
  const label = row.account ?? "Unknown account";
  const wide = (row.usage?.windows?.length ?? 0) >= 4;
  return h("li", { class: `account-card${stale ? " stale" : ""}${wide ? " account-card-wide" : ""}` },
    h("div", { class: "account-card-head" },
      h("h4", { class: "account-name", title: row.account ?? "No account reported", text: label }),
      h("div", { class: "account-chips", title: row.actors.map(name).join(", ") },
        tags.map(tag => tagChip({ tag, inferred: false })),
        row.actors.map(actor => h("button", { class: "tag", type: "button", text: name(actor), "aria-label": `${name(actor)}: open chat`,
          onClick: () => go(`#chat/${encodeURIComponent(actor)}`) })))),
    availabilityStatus(row, true),
    h("div", { class: "account-card-usage" }, usageBody(row.usage, Infinity, true)),
    h("p", { class: "usage-updated", title: row.observed_at ? absolute(row.observed_at) : "",
      text: row.usage ? updatedText(row.observed_at) : "" }));
}

function renderAccounts() {
  const container = $("accounts");
  for (const button of document.querySelectorAll("[data-accounts-view]")) {
    button.setAttribute("aria-pressed", String(button.dataset.accountsView === accountsView));
  }
  const rows = sortAccounts(state.accounts, accountRowTags);
  if (!rows.length) {
    container.replaceChildren(h("p", { class: "usage-empty", text: "No usage reported yet" }));
    return;
  }
  const cards = h("ul", { class: "account-cards" }, rows.map(accountCard));
  const list = h("ul", { class: "list accounts" }, rows.map(row => {
    const stale = row.usage && isStale(row.observed_at);
    return h("li", { class: `account-row${stale ? " stale" : ""}` },
      h("div", { class: "account-info" },
        h("span", { class: "account-name", title: row.account ?? "No account reported", text: row.account ?? "Unknown account" }),
        h("span", { class: "account-actors" }, row.actors.map(actor => h("button", { class: "tag", type: "button", text: name(actor),
          onClick: () => go(`#chat/${encodeURIComponent(actor)}`) }))),
        availabilityStatus(row, true),
        h("span", { class: "usage-updated", title: row.observed_at ? absolute(row.observed_at) : "",
          text: row.usage ? updatedText(row.observed_at) : "" })),
      h("div", { class: "account-usage" }, usageBody(row.usage, 4)));
  }));
  const table = h("table", { class: "mini-table accounts-table" },
    h("thead", {}, h("tr", {}, ["Account", "Actors", "Availability", "Meter", "Used", "Resets", "Updated"].map(text => h("th", { scope: "col", text })))),
    h("tbody", {}, rows.flatMap(row => {
      const meters = usageMeters(row.usage, 4);
      const stat = usageStat(row.usage);
      const lines = meters.length ? meters.map(m => [limitName(m), `${Math.round(m.percent)}%${m.caption ? ` (${m.caption}${m.period ? ` ${m.period}` : ""})` : ""}`,
        m.resets_at ? absolute(m.resets_at) : "—"])
        : [[stat ? "Usage" : "—", stat ? `${stat.value} ${stat.unit}` : "No usage reported yet", "—"]];
      return lines.map(([meter, used, resets], index) => h("tr", {},
        h("td", { text: row.account ?? "Unknown account" }), h("td", { text: row.actors.map(name).join(", ") }),
        index === 0 ? h("td", { rowspan: lines.length }, availabilityStatus(row, true)) : null,
        h("td", { text: meter }), h("td", { text: used }), h("td", { text: resets }),
        h("td", { text: row.usage ? updatedText(row.observed_at) : "—" })));
    })));
  const open = container.querySelector("details")?.open ?? false;
  container.replaceChildren(accountsView === "cards" ? cards : list,
    h("details", { open }, h("summary", { text: "Show as table" }), h("div", { class: "table-scroll" }, table)));
}

// ------------------------------------------------------------------ worker model settings

const modelConfigs = {
  rows: new Map(), saving: new Map(), errors: new Map(), load: null, queued: false, generation: 0, timer: null,
  savedRevision: 0, loadedRevision: 0, loadError: "",
};
const modelStatusIcons = { in_sync: "✓", pending: "◔", restart: "↻", unsupported: "!", offline: "○", error: "!" };

function resetModelConfigs() {
  clearTimeout(modelConfigs.timer);
  modelConfigs.generation++;
  modelConfigs.load = null;
  modelConfigs.queued = false;
  modelConfigs.savedRevision = modelConfigs.loadedRevision = 0;
  modelConfigs.loadError = "";
  modelConfigs.rows.clear();
  modelConfigs.saving.clear();
  modelConfigs.errors.clear();
}

function loadModelConfigs() {
  if ($("app").hidden) return;
  clearTimeout(modelConfigs.timer);
  if (modelConfigs.load) {
    modelConfigs.queued = true;
    return modelConfigs.load;
  }

  const generation = modelConfigs.generation;
  const load = (async () => {
    do {
      modelConfigs.queued = false;
      const revision = modelConfigs.savedRevision;
      try {
        const rows = await api("/api/model-config");
        if (generation !== modelConfigs.generation) return;
        modelConfigs.rows = new Map(rows.map(row => [row.actor, row]));
        modelConfigs.loadError = "";
        modelConfigs.loadedRevision = revision;
      } catch (error) {
        if (generation !== modelConfigs.generation) return;
        modelConfigs.loadError = `Could not load model settings. ${error.message}`;
      }
      syncModelConfigCards();
    } while (modelConfigs.queued);
  })().finally(() => {
    if (modelConfigs.load !== load) return;
    modelConfigs.load = null;
    const pending = [...modelConfigs.rows.values()].some(row => row.status === "pending");
    if (!$("app").hidden && (pending || modelConfigs.savedRevision !== modelConfigs.loadedRevision)) {
      modelConfigs.timer = setTimeout(loadModelConfigs, 1000);
    }
  });
  modelConfigs.load = load;
  return load;
}

function modelConfigField(id, field, label) {
  return h("label", {}, label,
    h("select", { name: field, dataset: { focusKey: field }, onChange: event => saveModelConfig(id, field, event.currentTarget) }));
}

/** The model and effort fields, then the model note and subagents: two rows of a worker card. */
function modelConfigControls(id) {
  const controls = h("fieldset", { class: "model-config", "aria-label": "Model settings", dataset: { section: "model" } },
    h("div", { class: "model-config-fields" }, modelConfigField(id, "model", "Model"), modelConfigField(id, "effort", "Effort")));
  const note = h("div", { class: "model-config-note", dataset: { section: "model-note" } },
    h("p", { class: "model-config-status", role: "status" },
      h("span", { class: "model-config-icon", "aria-hidden": "true" }), h("span", { "data-model-text": "" })),
    h("p", { class: "model-config-subagents", hidden: true }));
  updateModelConfig(controls, note, id);
  return [controls, note];
}

/** The model note in a few words ("Model: Opus 5.5 · high · next ticket"); the title keeps the sentence. */
const shortModelNote = label => label.replace(" · effort ", " · ").replace(/ · from the next ticket or chat( · set by .+)?$/, " · next ticket$1"); // g11 tiers

function updateModelOptions(select, options, selected, disabled) {
  const value = selected ?? "";
  if (!options.some(option => option.value === value)) {
    options = [...options, { value, label: `${value} (unavailable)`, disabled: true }];
  }
  if (select.options.length !== options.length || options.some((option, index) => {
    const current = select.options[index];
    return current.value !== option.value || current.label !== option.label || current.disabled !== !!option.disabled;
  })) {
    select.replaceChildren(...options.map(option => h("option", { value: option.value, text: option.label, disabled: option.disabled })));
  }
  if (select.value !== value) select.value = value;
  select.disabled = disabled;
  select.title = select.selectedOptions[0]?.label ?? "";
}

function updateModelConfig(controls, note, id) {
  const entry = modelConfigs.rows.get(id);
  const saving = modelConfigs.saving.get(id);
  const selection = saving ?? modelConfigSelection(entry);
  const options = modelConfigOptions(entry, selection);
  const disabled = !!saving || entry?.status === "unsupported" || options.models.length <= 1;
  controls.setAttribute("aria-busy", String(!!saving));
  updateModelOptions(controls.querySelector('select[name="model"]'), options.models, selection.model, disabled);
  updateModelOptions(controls.querySelector('select[name="effort"]'), options.efforts, selection.effort, disabled || options.efforts.length <= 1);

  const status = note.querySelector(".model-config-status");
  const text = status.querySelector("[data-model-text]");
  const error = modelConfigs.errors.get(id) || (!entry && modelConfigs.loadError);
  const kind = error ? "error" : saving ? "pending" : entry?.status ?? "";
  const label = error || (saving ? "Saving model settings…" : modelConfigStatus(entry, state.overview?.workers?.find(worker => worker.id === id))); // g11 tiers: · set by <who>
  status.dataset.state = kind;
  status.title = label;
  status.querySelector(".model-config-icon").textContent = modelStatusIcons[kind] ?? "○";
  const short = error ? label : shortModelNote(label);
  if (text.textContent !== short) text.textContent = short;
  // Read-only: the subagent models the worker reports (set in the worker's own configuration).
  const subagents = note.querySelector(".model-config-subagents");
  const subagentLine = subagentsText(entry?.reported?.subagents);
  subagents.hidden = !subagentLine;
  if (subagents.textContent !== subagentLine) subagents.textContent = subagentLine;
  subagents.title = subagentLine;
}

function syncModelConfigCards() {
  if (state.view !== "workers") return;
  for (const card of $("worker-cards").querySelectorAll(".worker-card")) {
    updateModelConfig(card.querySelector(".model-config"), card.querySelector(".model-config-note"), card.dataset.actor);
  }
}

async function saveModelConfig(id, field, select) {
  const entry = modelConfigs.rows.get(id);
  const value = select.value || null;
  if (select.disabled || modelConfigs.saving.has(id) || modelConfigSelection(entry)[field] === value) return;

  const restoreFocus = document.activeElement === select;
  // Move focus before disabling the select so a delayed native blur cannot displace restored focus.
  if (restoreFocus) select.blur();
  const change = modelConfigChange(entry, field, value);
  modelConfigs.errors.delete(id);
  modelConfigs.saving.set(id, change);
  syncModelConfigCards();
  try {
    await api(`/api/workers/${encodeURIComponent(id)}/model-config`, { method: "PUT", body: change });
    if (modelConfigs.saving.get(id) === change) {
      modelConfigs.savedRevision++;
      await loadModelConfigs();
    }
  } catch (error) {
    if (modelConfigs.saving.get(id) === change) modelConfigs.errors.set(id, error.message);
  } finally {
    if (modelConfigs.saving.get(id) === change) {
      modelConfigs.saving.delete(id);
      syncModelConfigCards();
      if (restoreFocus && document.activeElement === document.body && state.view === "workers") {
        const card = [...$("worker-cards").querySelectorAll(".worker-card")].find(card => card.dataset.actor === id);
        card?.querySelector(`select[name="${field}"]`)?.focus({ preventScroll: true });
      }
    }
  }
}

async function resetSession(actor) {
  const running = actor === state.me.actor ? null : actorStatus(actor)?.current_ticket;
  const who = name(actor);
  const ok = await confirmDialog(`Reset ${who}'s session?`,
    `This removes the session pin for ${who} and closes its live connection. The next session to connect becomes the pinned one. `
      + `Any ticket ${who} is running is marked failed, because the replaced session can no longer report it`
      + `${running ? ` (now running: ${running})` : ""}; queued tickets wait for the next session. `
      + `Do this only when you mean to replace ${who}'s session.`,
    "Reset session");
  if (!ok) return;
  try {
    const result = await api(`/api/actors/${encodeURIComponent(actor)}/reset-session`, { method: "POST" });
    const failed = result?.failed_tickets ?? [];
    toast(failed.length ? `Reset ${who}'s session; marked failed: ${failed.join(", ")}` : `Reset the session pin for ${who}`);
    await Promise.all([loadSessions(), loadOverview(), loadConversations()]);
    if (failed.length && state.view === "tickets") await loadTickets(true);
    renderCurrent();
  } catch (error) { fail(error); }
}

// ------------------------------------------------------------------ chat

function readMark(peer) {
  return Number(localStorage.getItem(`tc-read-${peer}`) ?? 0);
}

function markRead(peer, id) {
  if (id > readMark(peer)) localStorage.setItem(`tc-read-${peer}`, String(id));
  state.chat.unread[peer] = 0;
}

function renderUnread() {
  const total = Object.values(state.chat.unread).reduce((sum, n) => sum + n, 0);
  const badge = $("chat-unread");
  badge.hidden = total === 0;
  badge.textContent = String(total);
  badge.setAttribute("aria-label", `${total} unread`);
}

async function loadThread(peer, reset) {
  const existing = state.chat.threads.get(peer);
  const before = reset || !existing ? "" : existing.next;
  const data = await api(`/api/messages${query({ peer, limit: 50, before_id: before })}`);
  const items = reset || !existing ? data.messages : [...data.messages, ...existing.items];
  state.chat.threads.set(peer, { items, next: data.next_before_id });
}

async function selectPeer(peer) {
  if (!state.conversations.length) await loadConversations();
  if (!peer && !NARROW_CHAT.matches) {
    // Side by side, an empty thread panel is wasted: open a conversation right away.
    peer = defaultPeer(state.conversations, state.chat.unread);
    if (peer) history.replaceState(null, "", `#chat/${encodeURIComponent(peer)}`);
  }
  const known = state.conversations.some(c => c.peer === peer);
  state.chat.peer = known ? peer : null;
  renderChat();
  if (!state.chat.peer) return;
  const tasks = [];
  if (!state.chat.threads.has(peer)) tasks.push(loadThread(peer, true));
  tasks.push(api(`/api/tickets${query({ worker: peer === state.me.actor ? "" : peer, limit: 20 })}`).then(data => { state.chat.peerTickets = data.tickets; }));
  await Promise.all(tasks);
  const thread = state.chat.threads.get(peer);
  const last = thread?.items.at(-1);
  markRead(peer, last?.id ?? 0);
  renderUnread();
  renderChat({ scroll: true });
}

function chatMode(status) {
  if (!status) return "send";
  // /mcp clients are never pushed messages: they wait for a watcher like an offline actor's.
  if (!status.online || status.client === "mcp") return "queue";
  if (isAutonomous(status.client) && status.current_ticket) return "steer";
  return "send";
}

/** The small text beside a conversation's name: role or client, and presence when not plainly online. */
function conversationLabel(conversation) {
  const parts = conversation.peer === state.me.actor ? ["Coordinator"] : [];
  if (conversation.online && conversation.client !== "mcp") { if (conversation.peer !== state.me.actor) parts.push(clientLabel(conversation.client)); }
  else parts.push(presenceText(conversation, relative));
  return parts.join(" · ");
}

function sendLabel(status) {
  const mode = chatMode(status);
  // Gemini cannot take input during a prompt: the message becomes the ticket's next prompt.
  if (mode === "steer" && status.client === "gemini-worker") return "Queue next";
  return { send: "Send", queue: "Queue", steer: "Steer" }[mode];
}

function renderChat({ scroll = false } = {}) {
  const peer = state.chat.peer;
  $("view-chat").querySelector(".chat").classList.toggle("has-peer", Boolean(peer));
  $("conversations").replaceChildren(...state.conversations.map(conversation => {
    const unread = state.chat.unread[conversation.peer] ?? 0;
    const last = conversation.last;
    return h("li", {}, h("button", {
      class: "row-button", type: "button", "aria-current": String(conversation.peer === peer),
      onClick: () => go(`#chat/${encodeURIComponent(conversation.peer)}`),
    }, dot(conversation.online, presenceText(conversation, relative)),
    h("span", { class: "row-main" },
      h("span", { class: "row-title" }, name(conversation.peer),
        h("span", { class: "muted small", text: conversationLabel(conversation) })),
      h("span", { class: "row-sub", text: last ? `${last.kind === "note" ? "Note: " : last.sender === "operator" ? "You: " : ""}${firstLine(last.body)}` : "No messages yet" })),
    unread ? h("span", { class: "badge", "aria-label": `${unread} unread`, text: unread }) : null));
  }));

  const stop = $("thread-stop");
  const hint = $("thread-hint");
  if (!peer) {
    $("thread-title").textContent = "Choose a conversation";
    $("thread-sub").textContent = `Talk to coordinator ${name(state.me.actor)} or any worker.`;
    $("thread-title").removeAttribute("title");
    $("thread-sub").removeAttribute("title");
    $("thread-account").hidden = true;
    $("thread").replaceChildren();
    $("thread-more").hidden = true;
    stop.hidden = true;
    hint.hidden = true;
    $("composer").hidden = true;
    return;
  }
  const status = actorStatus(peer);
  const conversation = state.conversations.find(c => c.peer === peer);
  const online = status?.online ?? conversation?.online ?? false;
  const client = status?.client ?? conversation?.client ?? null;
  const last_seen = status?.last_seen ?? conversation?.last_seen ?? null;
  const titleText = peer === state.me.actor ? `${name(peer)} (coordinator)` : peer;
  const subText = (peer === state.me.actor ? "Coordinator · " : "") + presenceText({ online, client, last_seen }, relative)
    + (status?.current_ticket ? ` · running ${status.current_ticket}` : "");
  // On a phone both lines end with an ellipsis; the title attribute keeps the full text.
  $("thread-title").textContent = titleText;
  $("thread-title").title = titleText;
  $("thread-sub").textContent = subText;
  $("thread-sub").title = subText;
  const account = status?.account ?? conversation?.account ?? null;
  const accountElement = $("thread-account");
  accountElement.hidden = false;
  accountElement.title = account ?? "No account reported";
  accountElement.replaceChildren(h("span", { class: "sr-only", text: "Account: " }), account ?? "—");
  const autonomous = isAutonomous(client);
  const gemini = client === "gemini-worker";
  stop.hidden = !(autonomous && online && status?.current_ticket);
  // The full label on wide screens; on a phone "Stop" and the ticket, truncated. aria-label keeps the full text.
  const stopWord = gemini ? "Stop prompt" : "Stop turn";
  const ticketPart = status?.current_ticket ? ` (${status.current_ticket})` : "";
  stop.setAttribute("aria-label", stopWord + ticketPart);
  stop.replaceChildren(h("span", { class: "stop-full", text: stopWord + ticketPart }),
    h("span", { class: "stop-short", "aria-hidden": "true", text: "Stop" + ticketPart }));
  const mode = chatMode({ ...status, online, client });
  if (!online) {
    hint.hidden = false;
    hint.replaceChildren(h("span", { text: `${name(peer)} is offline. Messages are queued and delivered when it connects.` }));
  } else if (client === "mcp") {
    hint.hidden = false;
    hint.replaceChildren(h("span", { text: `${name(peer)} is active via MCP, which is not sent messages. They stay queued until a watcher connects for it.` }));
  } else if (autonomous && !status?.current_ticket) {
    hint.hidden = false;
    // Codex keeps an idle chat thread 30 minutes (fixed); the Gemini and Claude workers keep their chat
    // session for --chat-idle (default 1800 s). With --reuse-thread/--reuse-session, chat uses the old long-lived context.
    hint.replaceChildren(h("span", { text: `${name(peer)} is idle. A message starts a fresh chat-only session`
      + (client === "codex-worker" ? " (a Codex thread), kept for follow-ups until 30 minutes pass without a message"
        : ", kept for follow-ups until the worker's chat idle time passes without a message (30 minutes by default)")
      + " or a ticket starts. Assign a ticket to give it work." }),
      h("button", { class: "button small", type: "button", text: "Assign a ticket", onClick: () => openTicketDialog({ worker: peer }) }));
  } else if (peer !== state.me.actor) {
    hint.hidden = false;
    hint.replaceChildren(h("span", { text: mode === "steer"
      ? (gemini ? `Messages are queued and sent as the next prompt of the running ticket. ${name(state.me.actor)} also gets a note.`
        : client === "claude-worker" ? `Messages are sent into the running ticket's session. ${name(state.me.actor)} also gets a note.`
        : `Messages steer the running turn. ${name(state.me.actor)} also gets a note.`)
      : `${name(state.me.actor)} also gets a note of each message.` }));
  } else {
    hint.hidden = true;
  }
  $("composer").hidden = false;
  $("composer-send").textContent = sendLabel({ ...status, online, client });

  const select = $("composer-ticket");
  const chosen = select.value;
  const options = state.chat.peerTickets.filter(t => peer === state.me.actor || t.worker === peer).slice(0, 20);
  select.replaceChildren(h("option", { value: "", text: "No ticket" }),
    ...options.map(t => h("option", { value: t.id, text: `${t.id} (${t.status})` })));
  if (options.some(t => t.id === chosen)) select.value = chosen;
  else if (status?.current_ticket && options.some(t => t.id === status.current_ticket)) select.value = status.current_ticket;

  const thread = state.chat.threads.get(peer);
  $("thread-more").hidden = !thread?.next;
  $("thread").replaceChildren(...(thread?.items ?? []).map(message => bubble(message)));
  if (thread && !thread.items.length) $("thread").append(h("li", { class: "empty", text: "No messages yet. Say hello." }));
  if (scroll) {
    const box = $("thread-scroll");
    box.scrollTop = box.scrollHeight;
  }
}

function bubble(message) {
  const kind = message.kind === "note" ? "note" : message.sender === "operator" ? "operator" : "actor";
  const who = kind === "note" ? "Note" : kind === "operator" ? "You" : name(message.sender);
  return h("li", { class: `bubble ${kind}` },
    h("div", { class: "bubble-text", text: message.body }),
    h("div", { class: "bubble-meta" },
      h("span", { text: who }),
      timeElement(message.at, clock(message.at)),
      message.ticket_id ? h("button", { class: "tag", type: "button", text: message.ticket_id, title: message.ticket_id,
        "aria-label": `Open ticket ${message.ticket_id}`, onClick: () => go(`#tickets/${encodeURIComponent(message.ticket_id)}`) }) : null,
      kind === "operator" && !message.delivered_at ? h("span", { text: "Queued" }) : null));
}

async function postMessage(peer, body, ticketId) {
  const result = await api("/api/messages", { method: "POST", body: ticketId ? { peer, body, ticket_id: ticketId } : { peer, body } });
  for (const message of [result.message, result.note]) if (message) onMessage(message);
  return result;
}

$("composer").addEventListener("submit", async event => {
  event.preventDefault();
  const peer = state.chat.peer;
  const textarea = $("composer-body");
  const text = textarea.value.trim();
  const error = $("composer-error");
  if (!peer) return;
  if (!text) { error.textContent = "Write a message first."; textarea.focus(); return; }
  error.textContent = "";
  const button = $("composer-send");
  button.disabled = true;
  try {
    await postMessage(peer, text, $("composer-ticket").value || null);
    textarea.value = "";
    renderChat({ scroll: true });
  } catch (caught) {
    error.textContent = caught.message;
  } finally {
    button.disabled = false;
    textarea.focus();
  }
});

$("composer-body").addEventListener("keydown", event => {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) $("composer").requestSubmit();
});

$("thread-more").addEventListener("click", async () => {
  const peer = state.chat.peer;
  if (!peer) return;
  const box = $("thread-scroll");
  const height = box.scrollHeight;
  try {
    await loadThread(peer, false);
    renderChat();
    box.scrollTop = box.scrollHeight - height;
  } catch (error) { fail(error); }
});

$("thread-stop").addEventListener("click", async () => {
  const peer = state.chat.peer;
  const ticket = actorStatus(peer)?.current_ticket;
  if (!ticket) return;
  const gemini = actorStatus(peer)?.client === "gemini-worker";
  const ok = await confirmDialog(`Stop ${peer}?`,
    `This ${gemini ? "cancels the running prompt" : "interrupts the running turn"} of ${ticket}. The worker reports the ticket as failed ("Stopped by operator"), and ${name(state.me.actor)} gets a note.`,
    gemini ? "Stop prompt" : "Stop turn");
  if (!ok) return;
  try {
    const result = await api(`/api/workers/${encodeURIComponent(peer)}/stop`, { method: "POST", body: { ticket_id: ticket } });
    toast(result.delivered === "stop" ? `Stop sent to ${peer}` : `${peer} cannot be interrupted; it was asked to stop by message`);
    await Promise.all([loadOverview(), loadThread(peer, true)]);
    renderChat({ scroll: true });
  } catch (error) { fail(error); }
});

// ------------------------------------------------------------------ history

function eventDetails(event) {
  const d = event.data ?? {};
  switch (event.kind) {
    case "assigned": return `To ${name(d.worker)}: ${firstLine(d.body)}`;
    case "finished": return `${d.status}: ${firstLine(d.result)}`;
    // An actor's reply is stored in its own conversation (sender = peer); it goes to the operator.
    case "message": return d.sender === d.peer ? `${name(d.sender)} → operator (reply)` : `${name(d.sender)} → ${name(d.peer)}`;
    case "note": return `Note to ${name(state.me.actor)} (message ${d.message_id})`;
    case "stop": return `Stop requested for ${name(d.worker)}`;
    case "presence": return `${name(d.worker ?? event.actor)} ${d.online ? "connected" : "disconnected"}${d.client ? ` (${clientLabel(d.client)})` : ""}`;
    case "session_reset": return `Session pin removed${d.actor ? ` for ${name(d.actor)}` : ""}`;
    case "session_released": return adminUI.releasedText(event); // g10 admin
    case "offline_grace": return adminUI.offlineGraceText(event, absolute); // g11 notifier
    case "assign_forced": return `Forced onto ${name(d.worker)} by ${name(d.by)}: ${d.reason}`;
    case "lease_forced": case "lease_released": return leasesUI.eventText(event); // g8 leases
    case "ticket_reassigned": case "ticket_cancelled": return adminUI.eventText(event); // g10 admin
    case "model_tiers_set": return tiersUI.eventText(event); // g11 tiers
    case "question_asked": case "question_answered": case "question_closed": case "question_delivered": return questionsUI.eventText(event); // g12 questions
    case "claimed": return questionsUI.eventText(event) ?? ""; // g12 questions: model_dropped
    case "ticket_released": return `Released to ${name(d.worker)}: ${d.after} is done`; // g20 depends_on
    case "acked": return "";
    default: return Object.keys(d).length ? JSON.stringify(d) : "";
  }
}

let historyRequest = 0;
async function loadHistory(reset) {
  const f = state.history;
  const request = ++historyRequest;
  const data = await api(`/api/events${query({ kind: f.kind, actor: f.actor, ticket_id: f.ticket, limit: 50, before_id: reset ? "" : f.next })}`);
  if (request !== historyRequest) return;
  f.items = reset ? data.events : [...f.items, ...data.events];
  f.next = data.next_before_id;
  renderHistory();
}

function renderHistory() {
  const f = state.history;
  $("history-rows").replaceChildren(...f.items.map(event => h("tr", {},
    h("td", { class: "num" }, timeElement(event.at, absolute(event.at))),
    h("td", {}, h("span", { class: "pill", dataset: { status: event.kind === "finished" ? event.data?.status : event.kind }, text: event.kind })),
    h("td", { text: name(event.actor), title: name(event.actor) }),
    h("td", {}, event.ticket_id ? h("button", { class: "tag", type: "button", text: event.ticket_id, title: event.ticket_id,
      onClick: () => go(`#tickets/${encodeURIComponent(event.ticket_id)}`) }) : "—"),
    h("td", {}, h("span", { class: "summary", title: eventDetails(event), text: eventDetails(event) })))));
  $("history-empty").hidden = f.items.length > 0;
  $("history-more").hidden = !f.next;
}

const reloadHistory = () => loadHistory(true).catch(fail);
$("history-kind").addEventListener("change", event => { state.history.kind = event.target.value; reloadHistory(); });
$("history-actor").addEventListener("change", event => { state.history.actor = event.target.value; reloadHistory(); });
$("history-ticket").addEventListener("input", debounce(event => {
  const value = event.target.value.trim();
  if (value && !TICKET_ID.test(value)) return;
  state.history.ticket = value;
  reloadHistory();
}, 300));
$("history-filters").addEventListener("submit", event => event.preventDefault());
$("history-more").addEventListener("click", () => loadHistory(false).catch(fail));

// ------------------------------------------------------------------ notification settings

const notifications = {
  data: null, request: 0, logRequest: 0, poll: null, clock: null, expired: false, busy: false, draft: false,
};

const settingsVisible = () => state.view === "settings" && !$("app").hidden && !$("settings-notifications").hidden;
const notificationForm = $("notification-settings-form");
const notificationField = name => notificationForm.elements.namedItem(name);

function notificationStatus(status, icon, text) {
  return h("span", { class: "pill notification-status", dataset: { status } },
    h("span", { class: "notification-status-icon", "aria-hidden": "true", text: icon }), h("span", { text }));
}

function notificationNumber(name, label, range, accessibleLabel = label) {
  return h("label", { class: "notification-number" }, h("span", { text: label }),
    h("input", { type: "number", name, min: range.min, max: range.max, step: 1, required: true, "aria-label": accessibleLabel }));
}

function severityMarker(level) {
  return h("span", { class: "notification-severity-marker", dataset: { severity: level }, "aria-hidden": "true" });
}

$("notification-severities").replaceChildren(...Object.entries(NOTIFICATION_LEVELS).map(([key, level]) =>
  h("label", {},
    h("input", { type: "checkbox", role: "switch", class: "notification-switch", name: `severity_${key}` }),
    severityMarker(key), level.label)));

$("notification-events").replaceChildren(...NOTIFICATION_EVENTS.map(({ id, label, description, minutes }) =>
  h("div", { class: "notification-event", dataset: { event: id } },
    h("div", {},
      h("label", {},
        h("input", { type: "checkbox", role: "switch", class: "notification-switch", name: id,
          "aria-describedby": `notify-${id}-description notify-${id}-muted` }),
        label),
      h("p", { id: `notify-${id}-description`, class: "muted small", text: description }),
      h("div", { class: "notification-severity-chips" }),
      h("p", { id: `notify-${id}-muted`, class: "small muted notification-muted-reason", hidden: true })),
    minutes === undefined ? null : notificationNumber(`${id}_minutes`, "Threshold (minutes)", NOTIFICATION_MINUTES, `${label} threshold (minutes)`))));
// The limits sit in the events header row: a short visible caption, an accessible name that contains it
// (WCAG 2.5.3, label in name), and the full label as the tooltip.
const NOTIFICATION_LIMIT_CAPTIONS = {
  cooldown_minutes: { caption: "Cooldown", name: "Cooldown (minutes)" },
  max_per_minute: { caption: "Max/min", name: "Max/min (maximum notifications per minute)" },
};
function notificationLimitField(limit) {
  const { caption = limit.label, name = limit.label } = NOTIFICATION_LIMIT_CAPTIONS[limit.id] ?? {};
  const field = notificationNumber(limit.id, caption, limit, name);
  field.title = limit.label;
  return field;
}
$("notification-limits").replaceChildren(...NOTIFICATION_LIMITS.map(notificationLimitField));

function renderNotificationSeverities() {
  const switches = Object.fromEntries(Object.keys(NOTIFICATION_LEVELS).map(key => [key, notificationField(`severity_${key}`).checked]));
  const mapping = notifications.data?.event_severities ?? EVENT_SEVERITIES;
  for (const row of $("notification-events").children) {
    const id = row.dataset.event;
    const levels = (mapping[id] ?? []).filter(level => Object.hasOwn(NOTIFICATION_LEVELS, level));
    const muted = notificationEventMuted(levels, switches);
    const labels = levels.map(level => NOTIFICATION_LEVELS[level].label);
    row.dataset.muted = String(muted);
    for (const field of row.querySelectorAll("input")) {
      field.disabled = muted;
      if (muted) field.setAttribute("aria-disabled", "true");
      else field.removeAttribute("aria-disabled");
    }
    row.querySelector(".notification-severity-chips").replaceChildren(...levels.map(level =>
      h("span", { class: "notification-severity-chip", dataset: { severity: level } }, severityMarker(level), NOTIFICATION_LEVELS[level].label)));
    const note = row.querySelector(".notification-muted-reason");
    note.hidden = !muted;
    note.textContent = muted ? `Muted by severity. Turn on ${labels.join(" or ")} to edit this event.` : "";
  }
}

function setNotificationFields(settings) {
  for (const key of Object.keys(NOTIFICATION_LEVELS)) {
    notificationField(`severity_${key}`).checked = settings.severities?.[key] ?? true;
  }
  for (const { id, minutes } of NOTIFICATION_EVENTS) {
    notificationField(id).checked = settings.events[id].enabled;
    if (minutes !== undefined) notificationField(`${id}_minutes`).value = settings.events[id].minutes;
  }
  for (const { id } of NOTIFICATION_LIMITS) notificationField(id).value = settings[id];
  renderNotificationSeverities();
}

function notificationError(id, message = "") {
  const element = $(id);
  element.textContent = message;
  element.hidden = !message;
}

function renderNotificationButtons() {
  const data = notifications.data;
  $("telegram-connect").disabled = !data?.telegram.configured;
  $("telegram-remove").disabled = data?.telegram.source === "file";
  $("telegram-test").disabled = $("telegram-test-severity").disabled = !data?.recipients.length;
}

function renderTelegramRecipients(recipients) {
  $("telegram-recipients-empty").hidden = recipients.length > 0;
  $("telegram-recipients").replaceChildren(...recipients.map(recipient => {
    const label = telegramRecipientLabel(recipient);
    const minimum = h("select", { "aria-label": `Minimum severity for ${label}`, dataset: { recipientMinimum: String(recipient.id) },
      onChange: event => changeRecipientMinimum(recipient, event.currentTarget) },
      Object.entries(NOTIFICATION_MINIMUMS).map(([value, text]) => h("option", { value, text })));
    minimum.value = recipient.min_severity ?? "info";
    return h("li", { class: "notification-recipient" },
      h("div", {},
        h("strong", { text: label }),
        h("span", { class: "small muted" }, telegramChatType(recipient.chat_type), " · ",
          recipient.source === "file" ? "File (from --telegram-config)" : "Dashboard", " · Added ",
          timeElement(recipient.added_at, absolute(recipient.added_at)))),
      h("div", { class: "recipient-notification-actions" },
        h("label", { class: "field-inline" }, h("span", { text: "Minimum" }), minimum),
        h("button", { class: "button danger small", type: "button", disabled: recipient.source === "file",
          "aria-label": `Disconnect ${label}`, title: recipient.source === "file" ? "This recipient is managed by --telegram-config" : null,
          text: "Disconnect", onClick: event => disconnectTelegramRecipient(recipient, event.currentTarget) })));
  }));
}

async function changeRecipientMinimum(recipient, select) {
  const id = String(recipient.id);
  const min_severity = select.value;
  const focused = document.activeElement === select;
  const saved = await changeNotifications(select, "notifications-error", async () => {
    const updated = await api(`/api/notifications/recipients/${encodeURIComponent(id)}`, { method: "PUT", body: { min_severity } });
    applyNotificationData({ ...notifications.data, recipients: notifications.data.recipients.map(row => String(row.id) === id ? updated : row) });
  });
  if (!saved) select.value = recipient.min_severity ?? "info";
  if (focused && settingsVisible() && document.activeElement === document.body) {
    [...$("telegram-recipients").querySelectorAll("[data-recipient-minimum]")]
      .find(control => control.dataset.recipientMinimum === id)?.focus();
  }
}

function updatePairingCountdown() {
  const remaining = telegramCountdown(notifications.data?.pairing?.expires_at);
  $("telegram-countdown").textContent = remaining ? `${remaining} remaining` : "";
  return remaining;
}

function renderTelegramPairing() {
  const pairing = notifications.data?.pairing;
  const remaining = updatePairingCountdown();
  if (pairing && !remaining) notifications.expired = true;

  const panel = $("telegram-pairing");
  const wasFocused = panel.contains(document.activeElement);
  const url = remaining && telegramPairingHref(pairing.url, "start");
  const group = remaining && telegramPairingHref(pairing.group_url, "startgroup");
  for (const [id, href] of [["telegram-open", url], ["telegram-group", group]]) {
    const link = $(id);
    link.hidden = !href;
    if (href) link.href = href;
    else link.removeAttribute("href");
  }
  const copyValue = $("telegram-copy-value");
  if (!url || copyValue.value !== url) {
    copyValue.value = "";
    copyValue.hidden = true;
  }
  panel.hidden = !url;
  $("telegram-link-expired").hidden = !notifications.expired;
  // Polling with no link known here: a link made before the broker restarted is still active.
  $("telegram-resumed").hidden = !!url || !notifications.data?.telegram.polling;
  $("telegram-connect").textContent = notifications.expired || url ? "Create new link" : "Connect Telegram";
  if (panel.hidden && wasFocused && settingsVisible()) $("telegram-connect").focus();
}

function stopPairingTimers() {
  clearTimeout(notifications.poll);
  clearInterval(notifications.clock);
}

function schedulePairingTimers() {
  stopPairingTimers();
  if (!settingsVisible() || document.hidden || notifications.busy) return;
  const counting = updatePairingCountdown();
  // The broker may still poll for a link this page has not seen (it was made before a restart):
  // keep reloading so a chat that uses it shows up.
  if (!counting && !notifications.data?.telegram.polling) return;
  notifications.poll = setTimeout(loadNotifications, 3000);
  if (!counting) return;
  notifications.clock = setInterval(() => {
    if (updatePairingCountdown()) return;
    stopPairingTimers();
    renderTelegramPairing();
  }, 1000);
}

function leaveNotificationSettings() {
  stopPairingTimers();
  notifications.request++;
  notifications.logRequest++;
  $("telegram-token").value = "";
}

function applyNotificationData(data) {
  const previous = notifications.data;
  const connected = (previous?.pairing || previous?.telegram.polling) && data.recipients.find(row =>
    !previous.recipients.some(old => String(old.id) === String(row.id)));
  if (connected) data = { ...data, pairing: null };
  if (connected || data.pairing || !data.telegram.configured) notifications.expired = false;
  else if (previous?.pairing && !telegramCountdown(previous.pairing.expires_at)) notifications.expired = true;

  notifications.data = data;
  const { telegram } = data;
  const fromFile = telegram.source === "file";
  // The settings are read-only when the file sets them, whatever the token's source.
  const settingsFromFile = data.settings_source === "file";
  $("notifications-content").hidden = false;
  $("telegram-setup").hidden = telegram.configured;
  $("telegram-configured").hidden = !telegram.configured;
  $("telegram-remove").hidden = !telegram.configured;
  $("telegram-username").textContent = telegram.bot_username ? `@${telegram.bot_username.replace(/^@/, "")}` : "—";
  $("telegram-token-hint").textContent = telegram.token_hint ?? "—";
  $("telegram-source").textContent = fromFile ? "File (from --telegram-config)" : "Dashboard";
  $("telegram-status").replaceChildren(telegram.last_error
    ? notificationStatus("failed", "!", `Last error: ${telegramErrorText(telegram.last_error)}`)
    : telegram.polling ? notificationStatus("done", "✓", "Polling") : notificationStatus("queued", "○", "Polling stopped"));
  $("telegram-file-note").hidden = !fromFile;
  $("notification-settings-file").hidden = !settingsFromFile;
  $("notification-fields").disabled = settingsFromFile;
  if (settingsFromFile || !notifications.draft) setNotificationFields(data.settings);
  if (JSON.stringify(previous?.recipients) !== JSON.stringify(data.recipients)) renderTelegramRecipients(data.recipients);
  renderNotificationButtons();
  renderTelegramPairing();
  if (connected && settingsVisible()) toast(`Connected: ${telegramRecipientLabel(connected)}`);
}

async function loadNotifications() {
  if (!settingsVisible() || notifications.busy) return;
  const request = ++notifications.request;
  $("notifications-loading").hidden = !!notifications.data;
  try {
    const data = await api("/api/notifications");
    if (request === notifications.request && settingsVisible()) {
      notificationError("notifications-error");
      applyNotificationData(data);
    }
  } catch (error) {
    if (request === notifications.request && settingsVisible()) notificationError("notifications-error", telegramErrorText(error.message));
  } finally {
    if (request === notifications.request) {
      $("notifications-loading").hidden = true;
      schedulePairingTimers();
    }
  }
}

async function changeNotifications(button, errorId, action, submittedToken) {
  if (notifications.busy) return false;
  notifications.busy = true;
  notifications.request++;
  stopPairingTimers();
  button.disabled = true;
  notificationError(errorId);
  try {
    await action();
    return true;
  } catch (error) {
    if (settingsVisible()) notificationError(errorId, telegramFailureText(error.status, error.message, submittedToken));
    return false;
  } finally {
    notifications.busy = false;
    button.disabled = false;
    renderNotificationButtons();
    renderTelegramPairing();
    schedulePairingTimers();
  }
}

$("telegram-token-form").addEventListener("submit", async event => {
  event.preventDefault();
  const input = $("telegram-token");
  const token = input.value.trim();
  input.value = "";
  if (!token) {
    notificationError("telegram-token-error", "Enter your bot token.");
    input.focus();
    return;
  }
  const saved = await changeNotifications($("telegram-token-save"), "telegram-token-error", async () => {
    const data = await api("/api/notifications/token", { method: "PUT", body: { token } });
    applyNotificationData(data);
  }, token);
  if (settingsVisible()) (saved ? $("telegram-connect") : input).focus();
});

$("telegram-connect").addEventListener("click", async event => {
  const created = await changeNotifications(event.currentTarget, "notifications-error", async () => {
    const pairing = await api("/api/notifications/pairing", { method: "POST" });
    if (!telegramPairingHref(pairing.url, "start")) throw new Error("The broker returned an invalid Telegram link.");
    applyNotificationData({ ...notifications.data, pairing });
  });
  if (settingsVisible()) (created ? $("telegram-open") : $("telegram-connect")).focus();
});

$("telegram-copy").addEventListener("click", async () => {
  const href = $("telegram-open").getAttribute("href");
  if (!href) return;
  try {
    await navigator.clipboard.writeText(href);
    if (settingsVisible()) toast("Telegram link copied");
  } catch {
    if (!settingsVisible() || $("telegram-open").getAttribute("href") !== href) return;
    const input = $("telegram-copy-value");
    input.value = href;
    input.hidden = false;
    input.focus();
    input.select();
  }
});

$("telegram-remove").addEventListener("click", async event => {
  const button = event.currentTarget;
  if (!await confirmDialog("Remove Telegram bot?", "This removes the bot token and disconnects the dashboard’s Telegram recipients.", "Remove bot")) return;
  const removed = await changeNotifications(button, "notifications-error", async () => {
    await api("/api/notifications/token", { method: "DELETE" });
    applyNotificationData(await api("/api/notifications"));
  });
  if (settingsVisible()) (removed ? $("telegram-token") : button).focus();
});

async function disconnectTelegramRecipient(recipient, button) {
  const title = telegramRecipientLabel(recipient);
  if (!await confirmDialog(`Disconnect ${title}?`, "This chat will stop receiving notifications from the dashboard.", "Disconnect")) return;
  const removed = await changeNotifications(button, "notifications-error", async () => {
    await api(`/api/notifications/recipients/${encodeURIComponent(recipient.id)}`, { method: "DELETE" });
    applyNotificationData(await api("/api/notifications"));
  });
  if (settingsVisible()) (removed ? $("telegram-connect") : button).focus();
}

notificationForm.addEventListener("input", event => {
  notifications.draft = true;
  if (event.target.name?.startsWith("severity_")) renderNotificationSeverities();
});
notificationForm.addEventListener("submit", async event => {
  event.preventDefault();
  const fields = $("notification-fields");
  if (fields.disabled || notifications.busy) return;
  let settings;
  try {
    // Native FormData drops disabled controls. Severity muting preserves their checked values and thresholds.
    settings = notificationSettingsFromForm({
      has: name => notificationField(name).checked,
      get: name => notificationField(name).value,
    });
  } catch (error) {
    notificationError("notification-settings-error", error.message);
    // Only an input: the fieldsets around the fields match :invalid too, come first, and cannot take focus.
    notificationForm.querySelector("input:invalid")?.focus();
    return;
  }
  fields.disabled = true;
  const button = $("notification-settings-save");
  try {
    const saved = await changeNotifications(button, "notification-settings-error", async () => {
      const normalized = await api("/api/notifications/settings", { method: "PUT", body: { settings } });
      notifications.draft = false;
      notifications.data.settings = normalized;
      setNotificationFields(normalized);
    });
    if (saved && settingsVisible()) toast("Notification settings saved");
  } finally {
    fields.disabled = notifications.data?.settings_source === "file";
    if (settingsVisible()) button.focus();
  }
});

$("telegram-test").addEventListener("click", async event => {
  const button = event.currentTarget;
  await changeNotifications(button, "notifications-error", async () => {
    const severity = $("telegram-test-severity").value;
    const { sent, failed } = await api("/api/notifications/test", { method: "POST", body: { severity } });
    if (settingsVisible()) {
      const result = sent || failed ? `Sent to ${sent} ${sent === 1 ? "chat" : "chats"}, ${failed} failed` : "No recipient accepts this severity.";
      toast(result, failed ? "error" : "info");
      if ($("notification-log").open) loadNotificationLog();
    }
  });
  if (settingsVisible()) button.focus();
});

async function loadNotificationLog() {
  const request = ++notifications.logRequest;
  const message = $("notification-log-message");
  message.textContent = "Loading deliveries…";
  try {
    const log = await api("/api/notifications/log?limit=50");
    if (!settingsVisible() || request !== notifications.logRequest) return;
    const rows = [...log].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 20);
    $("notification-log-rows").replaceChildren(...rows.map(row => h("tr", {},
      h("td", {}, timeElement(row.at, absolute(row.at))),
      h("td", { text: NOTIFICATION_EVENTS.find(event => event.id === row.event)?.label ?? (row.event === "test" ? "Test notification" : row.event) }),
      h("td", {}, row.ok ? notificationStatus("done", "✓", "OK") : notificationStatus("failed", "!", "Failed")),
      h("td", { class: "num", text: row.attempts }),
      h("td", { text: row.error ? telegramErrorText(row.error) : "—" }))));
    $("notification-log-table").hidden = !rows.length;
    message.textContent = rows.length ? "" : "No deliveries yet.";
  } catch (error) {
    if (settingsVisible() && request === notifications.logRequest) message.textContent = telegramErrorText(error.message);
  }
}

$("notification-log").addEventListener("toggle", event => {
  if (settingsVisible() && event.currentTarget.open) loadNotificationLog();
});

// ------------------------------------------------------------------ token statistics

const TOKEN_COLUMNS = [
  ["input", "Input"], ["cached_input", "Cached read"], ["cache_creation", "Cache write"],
  ["output", "Output"], ["reasoning", "Reasoning"], ["total", "Total"],
];
const TOKEN_RANGES = { "24h": "Last 24 hours", "7d": "Last 7 days", "30d": "Last 30 days", all: "All time" };
const PRICE_MISSING = "No list price is set for those models.";
const tokenZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const tokenView = {
  request: 0, chart: null, breakdown: null, ascending: false, chartSlots: null, actorSlots: null, modelSlots: null,
  hiddenSeries: { actor: new Set(), model: new Set() },
};

function tokenLabel(key, by) {
  if (key === OTHER_TOKEN_SERIES) return "Other";
  if (key == null) return by === "actor" ? "Unknown worker" : "Unknown model";
  return by === "actor" ? name(key) : key;
}
const tokenSeriesKey = key => key === OTHER_TOKEN_SERIES ? "Other" : key ?? "";

function tokenSlots(by) {
  if (by === "actor") {
    tokenView.actorSlots ??= tokenSeriesSlots(configuredActorIds());
    return tokenView.actorSlots;
  }
  // The model slots use the all-time ranking for this page, independent of the selected range.
  tokenView.modelSlots ??= api(`/api/tokens${query({ range: "all", group: "model", tz: tokenZone })}`)
    .then(data => tokenSeriesSlots(tokenModelOrder(data.rows)))
    .catch(error => { tokenView.modelSlots = null; throw error; });
  return tokenView.modelSlots;
}

function tokenMoneyNode(value) {
  return value == null
    ? h("span", { text: "—", title: PRICE_MISSING, role: "img", "aria-label": PRICE_MISSING })
    : h("span", { text: formatTokenMoney(value) });
}

function ticketTokenBreakdown(tokens) {
  if (!tokens) return null;
  const cost = ticketTokenMoney(tokens);
  return h("section", { class: "ticket-tokens", "aria-label": "Ticket token usage" },
    h("h4", { text: "Token usage" }),
    h("dl", { class: "token-detail-values" },
      ...TOKEN_COLUMNS.map(([key, label]) => [h("dt", { text: label }), h("dd", { text: formatTokens(tokens[key]) })]),
      h("dt", { text: cost.label }), h("dd", {}, tokenMoneyNode(cost.value))));
}

function renderTokenKpis({ totals, kpi, range }) {
  const tiles = [["Tokens today", kpi.today], ["Tokens · 7 days", kpi.d7], ["Tokens · 30 days", kpi.d30]];
  const cards = tiles.map(([label, value]) => h("div", { class: "card token-kpi" },
    h("span", { class: "muted small", text: label }), h("strong", { text: formatTokens(value, true), title: formatTokens(value) })));
  for (const [label, value] of [["Spent (API key)", totals.spent_usd], ["API-equivalent (estimate)", totals.api_equivalent_usd]]) {
    cards.push(h("div", { class: "card token-kpi token-kpi-money" }, h("span", { class: "muted small", text: label }),
      h("strong", {}, tokenMoneyNode(value)), h("span", { class: "muted small", text: TOKEN_RANGES[range] ?? "" })));
  }
  $("token-kpis").replaceChildren(...cards);
}

function tokenChartTable(days, visible, by) {
  const head = h("thead", {}, h("tr", {}, ["Day", ...visible.map(key => tokenLabel(key, by)), "Total shown"].map(text => h("th", { scope: "col", text }))));
  const rows = days.map(day => h("tr", {}, h("th", { scope: "row", text: day.day }),
    ...visible.map(key => h("td", { class: "num", text: formatTokens(day.values.get(key) ?? 0) })),
    h("td", { class: "num", text: formatTokens(visible.reduce((sum, key) => sum + (day.values.get(key) ?? 0), 0)) })));
  return h("table", { class: "table token-table" },
    h("caption", { class: "sr-only", text: "Daily tokens for visible series" }),
    head, h("tbody", {}, rows));
}

function showTokenTooltip(anchor, day, segment, by) {
  const tooltip = $("tooltip");
  const label = segment ? tokenLabel(segment.key, by) : "No visible tokens";
  tooltip.replaceChildren(h("div", { class: "tt-title", text: day.day }),
    h("div", { class: "tt-row", text: `${label} · ${formatTokens(segment?.value ?? 0)} tokens` }),
    h("div", { class: "tt-row", text: `Day total · ${formatTokens(day.total)} tokens` }));
  tooltip.hidden = false;
  const anchorBox = anchor.getBoundingClientRect();
  const box = tooltip.getBoundingClientRect();
  tooltip.style.left = `${Math.min(innerWidth - box.width - 8, Math.max(8, anchorBox.left + (anchorBox.width - box.width) / 2))}px`;
  tooltip.style.top = `${Math.max(8, Math.min(innerHeight - box.height - 8, anchorBox.top + 8))}px`;
}

function tokenDayHit(chart, day, segments, by, x, y, width, height) {
  const label = segment => `${day.day}. ${segment ? `${tokenLabel(segment.key, by)}, ${formatTokens(segment.value)} tokens.` : "No visible tokens."} Day total ${formatTokens(day.total)} tokens.`;
  const hit = svg("rect", { class: "token-day-hit", x, y, width, height, fill: "transparent",
    tabindex: 0, role: "img", "aria-label": label(segments[0]), "data-token-day": day.day });
  let index = 0;
  const reveal = () => {
    hit.setAttribute("aria-label", label(segments[index]));
    showTokenTooltip(hit, day, segments[index], by);
  };
  hit.addEventListener("focus", reveal);
  hit.addEventListener("blur", hideTooltip);
  hit.addEventListener("click", reveal);
  hit.addEventListener("pointerleave", () => { if (document.activeElement !== hit) hideTooltip(); });
  hit.addEventListener("pointermove", event => {
    const bounds = hit.getBoundingClientRect();
    const chartY = y + (event.clientY - bounds.top) * height / bounds.height;
    const hovered = segments.findIndex(segment => chartY >= segment.top && chartY <= segment.bottom);
    if (hovered >= 0) index = hovered;
    reveal();
  });
  hit.addEventListener("keydown", event => {
    if (event.key === "Escape") hideTooltip();
    if (!["ArrowUp", "ArrowDown"].includes(event.key) || !segments.length) return;
    event.preventDefault();
    index = (index + (event.key === "ArrowUp" ? 1 : -1) + segments.length) % segments.length;
    reveal();
  });
  chart.append(hit);
}

function renderTokenChart() {
  const data = tokenView.chart;
  if (!data) return;
  const by = data.by ?? $("token-by").value;
  const hidden = tokenView.hiddenSeries[by];
  const slots = tokenView.chartSlots;
  const { series, days } = tokenChartSeries(data.rows, slots);
  const fill = key => tokenSeriesColor(slots, key, document.documentElement.dataset.theme);
  const visible = series.filter(key => !hidden.has(key));
  const legend = $("token-legend");
  const legendFocus = legend.contains(document.activeElement) ? document.activeElement.dataset.tokenSeries : null;
  legend.replaceChildren(...series.map(key => h("button", {
    class: "button ghost small token-series", type: "button", "aria-pressed": String(!hidden.has(key)),
    dataset: { tokenSeries: tokenSeriesKey(key) },
    onClick: () => { if (hidden.has(key)) hidden.delete(key); else hidden.add(key); renderTokenChart(); },
  }, svg("svg", { width: 12, height: 12, "aria-hidden": "true", viewBox: "0 0 12 12" }), tokenLabel(key, by))));
  [...legend.children].forEach((button, i) => {
    button.querySelector("svg").append(svg("rect", { width: 12, height: 12, rx: 2, fill: fill(series[i]) }));
    if (button.dataset.tokenSeries === legendFocus) button.focus({ preventScroll: true });
  });

  const container = $("token-chart");
  const scroll = container.scrollLeft;
  const activeDay = container.contains(document.activeElement) ? document.activeElement.dataset.tokenDay : null;
  hideTooltip();
  $("token-chart-table").replaceChildren(tokenChartTable(days, visible, by));
  if (!days.length || !visible.length) {
    container.replaceChildren(h("p", { class: "empty", text: days.length ? "Choose a series to show in the chart." : "No tokens in this range." }));
    return;
  }

  const height = 230, top = 12, bottom = height - 28, left = 58, right = 8;
  const width = Math.max(container.clientWidth, 360, left + days.length * 46 + right);
  const step = (width - left - right) / days.length;
  const barWidth = Math.min(64, step - 16);
  const peak = Math.max(1, ...days.map(day => visible.reduce((sum, key) => sum + (day.values.get(key) ?? 0), 0)));
  const scale = 10 ** Math.floor(Math.log10(peak / 4));
  const tick = [1, 2, 2.5, 5, 10].find(value => value * scale * 4 >= peak) * scale;
  const max = tick * 4;
  const chart = svg("svg", { viewBox: `0 0 ${width} ${height}`, width, height, role: "group", "aria-label": "Stacked daily token bars" });
  chart.style.minWidth = `${width}px`;
  for (let index = 0; index <= 4; index++) {
    const y = bottom - (bottom - top) * index / 4;
    chart.append(svg("line", { x1: left, x2: width - right, y1: y, y2: y, class: "token-chart-grid" }));
    const text = svg("text", { x: left - 6, y: y + 4, "text-anchor": "end", class: "token-axis" });
    text.textContent = formatTokens(tick * index, true);
    chart.append(text);
  }
  chart.append(svg("line", { x1: left, x2: left, y1: top, y2: bottom, class: "token-chart-grid" }));
  days.forEach((day, index) => {
    const x = left + index * step;
    let y = bottom;
    const segments = [];
    for (const key of visible) {
      const value = day.values.get(key) ?? 0;
      if (!value) continue;
      const size = value / max * (bottom - top);
      segments.push({ key, value, top: y - size, bottom: y });
      y -= size;
    }
    const barLeft = x + (step - barWidth) / 2;
    const barRight = barLeft + barWidth;
    segments.forEach((segment, index) => {
      const { top, bottom, key } = segment;
      const attrs = { fill: fill(key), "data-token-series": tokenSeriesKey(key), "aria-hidden": "true" };
      if (index === segments.length - 1) {
        const radius = Math.min(4, bottom - top);
        chart.append(svg("path", { ...attrs, d: `M${barLeft},${bottom} V${top + radius} Q${barLeft},${top} ${barLeft + radius},${top}
          H${barRight - radius} Q${barRight},${top} ${barRight},${top + radius} V${bottom} Z` }));
      } else {
        chart.append(svg("rect", { ...attrs, x: barLeft, y: top, width: barWidth, height: bottom - top }));
      }
    });
    for (const segment of segments.slice(1)) {
      chart.append(svg("line", { class: "token-stack-gap", x1: barLeft, x2: barRight, y1: segment.bottom, y2: segment.bottom }));
    }
    const text = svg("text", { x: x + step / 2, y: height - 10, "text-anchor": "middle", class: "token-axis" });
    text.textContent = day.day.slice(5);
    chart.append(text);
    tokenDayHit(chart, day, segments, by, x, top, step, bottom - top);
  });
  container.replaceChildren(chart);
  container.scrollLeft = scroll;
  if (activeDay) [...chart.querySelectorAll(".token-day-hit")].find(hit => hit.dataset.tokenDay === activeDay)?.focus({ preventScroll: true });
}

function renderTokenBreakdown() {
  const data = tokenView.breakdown;
  if (!data) return;
  $("token-group-heading").textContent = { actor: "Worker", account: "Account", model: "Model", tier: "Tier" }[data.group]; // g11 tiers
  $("token-total-heading").setAttribute("aria-sort", tokenView.ascending ? "ascending" : "descending");
  $("token-sort").textContent = tokenView.ascending ? "Total ↑" : "Total ↓";
  const rows = [...data.rows].sort((a, b) => tokenView.ascending ? a.total - b.total : b.total - a.total);
  $("token-breakdown-rows").replaceChildren(...(rows.length ? rows.map(row => h("tr", {},
    h("th", { scope: "row", text: data.group === "tier" ? tiersUI.groupLabel(row) : row.label ?? row.key ?? "Unknown" }), // g11 tiers
    ...TOKEN_COLUMNS.map(([key]) => h("td", { class: "num", text: formatTokens(row[key]) })),
    h("td", { class: "num", text: tokenShare(row.total, data.totals.total) }),
    h("td", { class: "num" }, tokenMoneyNode(row.spent_usd)),
    h("td", { class: "num" }, tokenMoneyNode(row.api_equivalent_usd))))
    : [h("tr", {}, h("td", { colspan: 10, class: "empty", text: "No tokens in this range." }))]));
}

function tokenContextCell(value, label, unavailableNote) {
  if (value != null) return h("td", { class: "num", dataset: { label }, text: formatTokens(value) });
  return h("td", { class: "num", dataset: { label } },
    h("span", { class: "token-na", text: "—", title: unavailableNote, role: "img", "aria-label": unavailableNote }));
}

function renderTokenContext(data) {
  $("token-context-range").textContent = TOKEN_RANGES[data.range] ?? data.range;
  const rows = data.rows ?? [];
  $("token-context-rows").replaceChildren(...(rows.length ? rows.map(row => {
    const perCallNote = row.per_call_note || "Per-API-call counts are unavailable for this actor.";
    const avgNote = row.per_call_note || "No per-call rows in this range.";
    return h("tr", {},
      h("th", { scope: "row", text: row.label ?? row.key ?? "Unknown" }),
      tokenContextCell(row.api_calls, "API calls", perCallNote),
      tokenContextCell(row.avg_context_per_call, "Avg context per call (tokens)", avgNote),
      tokenContextCell(row.input_per_ticket, "Input tokens per ticket", "No ticket-attributed tokens in this range."),
      h("td", { class: "num", dataset: { label: "Tickets" }, text: formatTokens(row.tickets) }));
  }) : [h("tr", {}, h("td", { colspan: 5, class: "empty", text: "No tokens in this range." }))]));
}

function renderTokenTickets(data) {
  const tickets = data.rows.filter(row => row.key != null).sort((a, b) => b.total - a.total).slice(0, 20);
  $("token-tickets").replaceChildren(...(tickets.length ? tickets.map(row => h("li", {},
    h("a", { href: `#tickets/${encodeURIComponent(row.key)}`, text: row.key }),
    h("span", { class: "num", text: formatTokens(row.total), title: "Tokens" })))
    : [h("li", { class: "muted", text: "No ticket-attributed tokens in this range." })]));
  const idle = data.rows.find(row => row.key == null);
  $("token-idle").hidden = false;
  $("token-idle").textContent = idle ? `Chat/idle · ${formatTokens(idle.total)} tokens` : "Chat/idle · —";
}

async function loadTokens() {
  const request = ++tokenView.request;
  const range = $("token-range").value;
  const by = $("token-by").value;
  const group = $("token-group").value;
  $("view-usage").setAttribute("aria-busy", "true");
  const read = (group, by) => api(`/api/tokens${query({ range, group, by, tz: tokenZone })}`);
  try {
    const [chart, breakdown, tickets, context, slots] = await Promise.all([
      read("day", by), read(group), read("ticket"), read("context"), tokenSlots(by),
    ]);
    if (request !== tokenView.request || state.view !== "usage" || $("app").hidden) return;
    $("token-load-error").hidden = true;
    tokenView.breakdown = breakdown;
    tokenView.chart = chart;
    tokenView.chartSlots = slots;
    renderTokenKpis(breakdown);
    renderTokenChart();
    renderTokenContext(context);
    renderTokenBreakdown();
    renderTokenTickets(tickets);
  } catch (error) {
    if (request !== tokenView.request || state.view !== "usage" || $("app").hidden) return;
    $("token-load-error").textContent = error.message;
    $("token-load-error").hidden = false;
  } finally {
    if (request === tokenView.request) $("view-usage").setAttribute("aria-busy", "false");
  }
}

for (const id of ["token-range", "token-by", "token-group"]) $(id).addEventListener("change", loadTokens);
$("token-sort").addEventListener("click", () => { tokenView.ascending = !tokenView.ascending; renderTokenBreakdown(); });
$("token-chart").addEventListener("scroll", hideTooltip, { passive: true });
window.addEventListener("resize", debounce(() => { if (state.view === "usage") renderTokenChart(); }, 120));

const refreshTokensSoon = debounce(() => {
  if (state.view === "usage") loadTokens();
  if (state.view === "tickets") {
    if (!boardUI.active()) refreshTicketsSoon(); // board: its cards show no tokens
    if (state.tickets.selected) loadDetail(state.tickets.selected).catch(fail);
  }
}, 350);

// ------------------------------------------------------------------ token prices

const PRICE_FIELDS = [
  ["input", "Input"], ["output", "Output"], ["cache_read", "Cache read"],
  ["cache_write", "Cache write 5m"], ["cache_write_1h", "Cache write 1h"],
];
const priceEditor = { loaded: false, loading: false, saving: false };

function priceControl(name, label, value, type = "number") {
  const input = h("input", { name, type, min: type === "number" ? "0" : undefined, step: "any",
    maxlength: type === "text" ? 101 : undefined, autocomplete: "off" });
  input.value = value ?? "";
  return h("label", {}, h("span", { text: label }), input);
}

function priceRow(price = {}) {
  const remove = h("button", { class: "button danger small", type: "button", text: "Remove price", onClick: () => {
    remove.closest(".token-price-row").remove();
    $("token-price-add").focus();
  } });
  return h("fieldset", { class: "token-price-row" }, h("legend", { text: price.model ?? "New price" }),
    h("div", { class: "token-price-grid" },
      priceControl("model", "Model or prefix*", price.model, "text"),
      ...PRICE_FIELDS.map(([field, label]) => priceControl(field, label, price[field])),
      priceControl("threshold_tokens", "Long context threshold", price.long_context?.threshold_tokens),
      priceControl("long_input", "Long context input", price.long_context?.input),
      priceControl("long_output", "Long context output", price.long_context?.output),
      priceControl("long_cache_read", "Long context cache read", price.long_context?.cache_read)),
    remove);
}

function readPriceRows() {
  return [...$("token-price-rows").children].map((fieldset, index) => {
    const field = name => fieldset.elements.namedItem(name);
    const model = field("model").value.trim();
    const row = { model };
    const read = (key, label, required = false) => {
      const input = field(key);
      if (!input.value && !required && !input.validity.badInput) return null;
      const value = input.valueAsNumber;
      if (!Number.isFinite(value) || value < 0) throw new Error(`Row ${index + 1}: ${label} must be a non-negative number.`);
      return value;
    };
    if (!model) throw new Error(`Row ${index + 1}: Enter a model or prefix.`);
    for (const [key, label] of PRICE_FIELDS) {
      const value = read(key, label, key === "input" || key === "output");
      if (value !== null || key === "cache_read") row[key] = value;
    }
    if (["threshold_tokens", "long_input", "long_output", "long_cache_read"].some(key => field(key).value || field(key).validity.badInput)) {
      const threshold = read("threshold_tokens", "Long context threshold", true);
      if (!Number.isInteger(threshold) || threshold < 1) throw new Error(`Row ${index + 1}: Long context threshold must be a positive integer.`);
      row.long_context = { threshold_tokens: threshold, input: read("long_input", "Long context input", true),
        output: read("long_output", "Long context output", true) };
      const longCacheRead = read("long_cache_read", "Long context cache read");
      if (longCacheRead !== null) row.long_context.cache_read = longCacheRead;
    }
    return row;
  });
}

async function loadTokenPrices(force = false) {
  if (priceEditor.loading || (priceEditor.loaded && !force)) return;
  priceEditor.loading = true;
  try {
    const data = await api("/api/token-prices");
    $("token-price-rows").replaceChildren(...data.prices.map(priceRow));
    priceEditor.loaded = true;
    $("token-price-error").textContent = "";
  } catch (error) {
    $("token-price-error").textContent = error.message;
  } finally {
    priceEditor.loading = false;
    $("token-price-fields").disabled = !priceEditor.loaded || priceEditor.saving;
  }
}

$("token-price-add").addEventListener("click", () => {
  const row = priceRow();
  $("token-price-rows").append(row);
  row.elements.namedItem("model").focus();
});

$("token-price-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (!priceEditor.loaded || priceEditor.saving) return;
  const error = $("token-price-error");
  error.textContent = "";
  try {
    const prices = readPriceRows();
    priceEditor.saving = true;
    $("token-price-fields").disabled = true;
    await api("/api/token-prices", { method: "PUT", body: { prices } });
    await loadTokenPrices(true);
    if (!error.textContent) toast("Prices saved");
  } catch (caught) {
    error.textContent = caught.message;
  } finally {
    priceEditor.saving = false;
    $("token-price-fields").disabled = !priceEditor.loaded;
  }
});

// ------------------------------------------------------------------ mobile navigation

const mobileBar = $("mobile-bar");
const drawer = $("mobile-drawer");
const drawerToggle = $("drawer-toggle");
const tabs = document.querySelector(".tabs");
const desktopBar = document.querySelector(".topbar");
const desktopActions = desktopBar.querySelector(".topbar-actions");

function syncMobileStatus() {
  const live = $("mobile-live");
  const stamp = $("updated-time").textContent;
  const label = $("live-text").textContent + (stamp ? `, updated ${stamp}` : "");
  live.dataset.state = $("live").dataset.state ?? "connecting";
  live.title = label;
  live.setAttribute("aria-label", label);
}

function setMobileDrawer(action) {
  if ($("app").hidden && action === "open") return;
  const open = mobileDrawerState(drawer.open, action, MOBILE.matches);
  if (open === drawer.open) return;
  drawerToggle.setAttribute("aria-expanded", String(open));
  document.documentElement.classList.toggle("mobile-drawer-open", open);
  if (open) {
    drawer.showModal();
    tabs.querySelector("a")?.focus({ preventScroll: true });
  } else {
    closeThemeMenu();
    drawer.close();
    if (MOBILE.matches && !$("app").hidden) drawerToggle.focus({ preventScroll: true });
  }
}

function syncMobileNavigation() {
  const status = $("updated").parentElement;
  const theme = themeToggle.parentElement;
  if (MOBILE.matches) {
    if (!mobileBar.hidden) return;
    $("mobile-actions").append($("new-ticket"), $("refresh"));
    $("drawer-navigation").append(tabs);
    $("drawer-settings").append(theme, $("actor-chip"), status, $("change-password"), $("signout")); // identities: change-password
    mobileBar.hidden = drawer.hidden = false;
    desktopBar.hidden = true;
    syncMobileStatus();
  } else if (!mobileBar.hidden) {
    const restoreTab = drawer.contains(document.activeElement);
    setMobileDrawer("desktop");
    desktopActions.append($("refresh"), $("actor-chip"), $("change-password"), $("signout"), $("new-ticket"), theme); // identities: change-password
    desktopBar.after(tabs);
    tabs.append(status);
    mobileBar.hidden = drawer.hidden = true;
    desktopBar.hidden = false;
    if (restoreTab) tabs.querySelector('[aria-current="page"]')?.focus({ preventScroll: true });
  }
  syncMobileViewport();
}

drawerToggle.addEventListener("click", () => setMobileDrawer("toggle"));
$("drawer-close").addEventListener("click", () => setMobileDrawer("close"));
drawer.addEventListener("cancel", event => {
  event.preventDefault();
  setMobileDrawer("escape");
});
drawer.addEventListener("click", event => {
  if (event.target !== drawer) return;
  const bounds = drawer.getBoundingClientRect();
  if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) {
    setMobileDrawer("close");
  }
});
tabs.addEventListener("click", event => {
  if (event.target.closest("a[data-tab]")) setMobileDrawer("nav");
});
drawer.addEventListener("keydown", event => {
  if (event.key !== "Tab" || event.defaultPrevented) return;
  const items = [...drawer.querySelectorAll("a[href], button, select, input, [tabindex]")]
    .filter(item => !item.disabled && item.tabIndex >= 0 && item.getClientRects().length);
  const next = drawerFocusTarget(items.indexOf(document.activeElement), items.length, event.shiftKey);
  if (next === null) return;
  event.preventDefault();
  items[next].focus();
});

let drawerGesture = null;
let handledSwipe = null;
function startDrawerGesture(event) {
  if (event.pointerType === "touch" && event.isPrimary) {
    drawerGesture = { id: event.pointerId, x: event.clientX, y: event.clientY, open: drawer.open };
  }
}
$("app").addEventListener("pointerdown", event => {
  if (MOBILE.matches && !drawer.open && event.clientX <= 18 && event.clientY >= mobileBar.getBoundingClientRect().bottom) {
    startDrawerGesture(event);
  }
});
drawer.addEventListener("pointerdown", startDrawerGesture);
window.addEventListener("pointercancel", event => {
  if (drawerGesture?.id === event.pointerId) drawerGesture = null;
});
window.addEventListener("pointerup", event => {
  if (drawerGesture?.id !== event.pointerId) return;
  const { x, y, open } = drawerGesture;
  drawerGesture = null;
  if (open !== drawer.open) return;
  const action = drawerSwipe(open, event.clientX - x, event.clientY - y);
  if (!action) return;
  handledSwipe = { id: event.pointerId, until: performance.now() + 350 };
  setMobileDrawer(action);
});
document.addEventListener("click", event => {
  if (!handledSwipe || event.pointerId !== handledSwipe.id || performance.now() > handledSwipe.until) return;
  handledSwipe = null;
  event.preventDefault();
  event.stopImmediatePropagation();
}, true);

function syncMobileViewport() {
  const viewport = window.visualViewport;
  const height = MOBILE.matches && viewport?.scale === 1 && viewport.height < window.innerHeight ? viewport.height : null;
  if (height) document.documentElement.style.setProperty("--mobile-viewport-height", `${height}px`);
  else document.documentElement.style.removeProperty("--mobile-viewport-height");
}

MOBILE.addEventListener("change", syncMobileNavigation);
window.visualViewport?.addEventListener("resize", syncMobileViewport);
syncMobileNavigation();

// ------------------------------------------------------------------ start

$("thread-back")?.addEventListener("click", () => go("#chat"));
document.addEventListener("visibilitychange", () => {
  accountsRefreshScheduler.setHidden(document.hidden || $("app").hidden);
  if (settingsVisible()) {
    if (document.hidden) {
      stopPairingTimers();
      notifications.request++;
    } else loadNotifications();
  }
  if (document.visibilityState === "visible" && state.view === "chat" && state.chat.peer) {
    markRead(state.chat.peer, state.chat.threads.get(state.chat.peer)?.items.at(-1)?.id ?? 0);
    renderUnread();
    renderChat();
  }
});
// Relative times ("seen 2 min ago") and the /mcp activity window age on every view.
setInterval(() => {
  if ($("app").hidden) return;
  renderCurrent();
  if (state.view === "tickets") loadGoals().catch(fail);
}, 60000);

(async () => {
  await api("/api/info").then(info => setCoordinator(info?.coordinator)).catch(() => { /* Generic sign-in text is available without public info. */ });
  try {
    const me = await api("/api/me");
    await startApp(me);
  } catch (error) {
    if (error.status !== 401) {
      showSignin();
      $("signin-error").textContent = error.message;
    }
  }
})();
