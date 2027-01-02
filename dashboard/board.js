// The Tickets tab's board: columns of cards, piles of similar tickets, lanes, quick filters and the
// side panel. app.js mounts it at the hooks marked "board"; what goes where is decided in
// board-model.js. Every value of a ticket is somebody's text: it is only ever set as text.
//
// Data: everything open is loaded (queued, blocked, running, not acknowledged), then single tickets
// again when an event names them. Closed tickets come in pages. Drawing is keyed: only nodes that
// changed are touched, so scroll positions, focus and a hovered card stay where they are.

import {
  COLUMNS, GROUPS, NO_FILTERS, TYPES, columnOf, filterCount, laneOf, leadLine, matches, ordinal, pileText, pileUp, queuePlaces, readFilters,
  shortModel, sortColumn, splitHash, ticketTitle, writeFilters,
} from "./board-model.js";
import { etaState, ticketEta } from "./eta.js";
import { duration } from "./logic.js";
import { markdown } from "./markdown.js";

const VIEW_KEY = "tc-tickets-view";
const GROUP_KEY = "tc-board-group";
const PAGE = 40; // cards of a column
const LANE_PAGE = 5; // cards of a column inside one lane
const LANES_PAGE = 20;
const PILE_FROM = 7; // shorter lists need no piles
const DONE_PAGE = 20;
const SYNC_EVERY = 5 * 60_000;
/** Single tickets read again after events; with more changes than this the whole board is read. */
const REFETCH_MAX = 12;
/** A live change waits while the pointer moves over the board, at most this long. */
const HOLD_MAX = 5000;
const POINTER_REST = 1200;

const MARKS = {
  claude: "M8 1.5v13M1.5 8h13M3.4 3.4l9.2 9.2M12.6 3.4l-9.2 9.2",
  codex: "M8 1.6l5.6 3.2v6.4L8 14.4l-5.6-3.2V4.8z",
  gemini: "M8 1.2c.6 4 2.8 6.2 6.8 6.8-4 .6-6.2 2.8-6.8 6.8C7.4 10.8 5.2 8.6 1.2 8c4-.6 6.2-2.8 6.8-6.8z",
  mcp: "M3 3h10v10H3z",
};

/**
 * ctx (from app.js): h, svg, $, api, query, fail, name, relative, timeElement, statusPill, go, state, typeOf(worker),
 * goals(), questionsUI, adminUI, readSetting, writeSetting, phone and reducedMotion (media queries),
 * redrawDetail(), showList().
 */
export function createBoardUI(ctx) {
  const { h, svg, $, api, query, fail, name, go, state, questionsUI, phone, reducedMotion } = ctx;
  const root = $("board");
  const tools = $("board-tools");
  const section = $("view-tickets");

  const store = new Map(); // id → ticket
  const owners = new Map(); // id → the coordinator that assigned it
  const touched = new Map(); // id → number of the request its row came from
  const saved = ctx.readSetting(VIEW_KEY);
  let view = saved === "board" || saved === "list" ? saved : phone.matches ? "list" : "board";
  let filters = { ...NO_FILTERS, group: GROUPS.some(([id]) => id === ctx.readSetting(GROUP_KEY)) ? ctx.readSetting(GROUP_KEY) : "none" };
  let loaded = false;
  let failed = false;
  let clockOffset = null;
  let phoneColumn = null;

  const now = () => (clockOffset == null ? Date.now() : performance.now() + clockOffset);
  const active = () => view === "board" && state.view === "tickets" && !$("app").hidden; // hidden: signed out
  const hasQuestion = id => Boolean(questionsUI.openOf(id));
  const ownerOf = ticket => ticket.owner ?? owners.get(ticket.id) ?? null;
  const column = ticket => columnOf(ticket, hasQuestion(ticket.id));
  const goals = () => new Map((ctx.goals()?.goals ?? []).map(goal => [goal.goal, goal]));
  const workerOf = id => state.overview?.workers.find(worker => worker.id === id) ?? null;

  const titles = new WeakMap();
  function titleOf(ticket) {
    if (!titles.has(ticket)) titles.set(ticket, ticketTitle(ticket));
    return titles.get(ticket);
  }

  // ---------------------------------------------------------------- data

  let requests = 0;
  function put(ticket, request) {
    if ((touched.get(ticket.id) ?? 0) > request) return;
    touched.set(ticket.id, request);
    store.set(ticket.id, ticket);
  }

  async function read(params) {
    const data = await api(`/api/tickets${query(params)}`);
    if (Number.isFinite(data.now)) clockOffset = data.now - performance.now();
    return data;
  }

  /** Every ticket with this status. */
  async function readAll(status) {
    const rows = [];
    let before = "";
    do {
      const data = await read({ status, limit: 200, before_seq: before });
      rows.push(...data.tickets);
      before = data.next_before_seq;
    } while (before);
    return rows;
  }

  let syncing = null;
  let syncAgain = false;
  let syncedAt = 0;
  let syncStarted = 0;
  let stale = false; // something happened that the board has not read
  /** Read everything open again. Calls during a run share it, and one more run follows. */
  function sync() {
    if (syncing) { syncAgain ||= Date.now() - syncStarted > 300; return syncing; }
    syncStarted = Date.now();
    syncing = (async () => {
      do {
        syncAgain = false;
        await syncOnce();
      } while (syncAgain);
    })().finally(() => { syncing = null; });
    return syncing;
  }

  async function syncOnce() {
    const request = ++requests;
    stale = false;
    try {
      const questions = questionsUI.loadOpen().catch(() => {});
      // In this order a ticket that moves on between two answers is seen twice, not missed.
      const parts = ["queued", "blocked", "running", "awaiting_ack"].map(readAll);
      const seen = new Set();
      for (const part of parts) {
        for (const ticket of await part) { put(ticket, request); seen.add(ticket.id); }
        if (!loaded) draw();
      }
      await questions;
      // Gone from every open list: it was acknowledged or cancelled, or it moved while the lists were read.
      const gone = [...store.values()].filter(t => !seen.has(t.id) && columnOf(t) !== "done" && touched.get(t.id) < request).map(t => t.id);
      if (gone.length > REFETCH_MAX) {
        for (const id of gone.slice(REFETCH_MAX)) { store.delete(id); touched.delete(id); }
        resetDone();
      }
      await readTickets(gone.slice(0, REFETCH_MAX));
      loaded = true;
      failed = false;
      syncedAt = Date.now();
    } catch (error) {
      stale = true;
      failed = !loaded;
      draw();
      throw error;
    }
    draw();
    ctx.redrawDetail();
    newestDone().then(loadDone).catch(fail);
    if (!owners.size) setTimeout(() => loadOwners(1), 300);
  }

  async function readTickets(ids) {
    await Promise.all(ids.map(async id => {
      const request = ++requests;
      try {
        const before = store.get(id);
        const was = before && column(before);
        const { ticket } = await api(`/api/tickets/${encodeURIComponent(id)}`);
        put(ticket, request);
        if (loaded && was !== column(store.get(id))) arrived.add(id);
      } catch (error) {
        if (error.status !== 404) throw error;
        store.delete(id);
      }
    }));
  }

  /** Read these tickets again and draw at once: after an action of the user. */
  async function refetch(ids) {
    await readTickets(ids);
    draw();
  }

  const changed = new Set();
  let flushTimer = null;
  function onEvent(event) {
    if (event.ticket_id && event.kind === "assigned" && event.actor) owners.set(event.ticket_id, event.actor);
    if (!active()) { stale = true; return; }
    if (!event.ticket_id || event.kind === "message" || event.kind === "note") return;
    changed.add(event.ticket_id);
    flushTimer ??= setTimeout(() => { flushTimer = null; flush().catch(fail); }, 400);
  }

  let retrying = false;
  async function flush() {
    const ids = [...changed];
    changed.clear();
    if (!ids.length) return;
    if (!active()) { stale = true; return; }
    try {
      if (ids.length > REFETCH_MAX) await sync();
      else await Promise.all([readTickets(ids), questionsUI.loadOpen().catch(() => {})]);
      retrying = false;
    } catch (error) {
      // No change may get lost: these are read again, and only the first failure is told.
      for (const id of ids) changed.add(id);
      flushTimer ??= setTimeout(() => { flushTimer = null; flush().catch(fail); }, 5000);
      if (retrying) return;
      retrying = true;
      throw error;
    }
    drawSoon();
  }

  // Closed tickets: three statuses merged, newest first, a page at a time.
  const DONE_SOURCES = ["done", "cancelled", "failed"];
  const doneKey = () => JSON.stringify([filters.goal, filters.worker, filters.q]);
  const freshDone = () => ({ key: doneKey(), cursor: { done: "", cancelled: "", failed: "" }, loading: false, limit: DONE_PAGE });
  let done = freshDone();
  function resetDone() { done = freshDone(); }
  const doneLeft = () => DONE_SOURCES.filter(status => done.cursor[status] !== null);

  /** Fill the Done column up to its limit. At most eight requests; the button goes on from there. */
  async function loadDone() {
    const mine = done;
    if (mine.loading || !loaded) return;
    mine.loading = true;
    try {
      for (let round = 0; round < 8 && doneLeft().length && shownDone() < mine.limit; round++) {
        const first = doneLeft().filter(status => mine.cursor[status] === "");
        const next = first.length ? first : [doneLeft().sort((a, b) => mine.cursor[b] - mine.cursor[a])[0]];
        const request = ++requests;
        const pages = await Promise.all(next.map(status => read({ status, goal: filters.goal, worker: filters.worker, q: filters.q,
          limit: first.length ? 100 : 200, before_seq: mine.cursor[status] })));
        if (mine !== done) return;
        pages.forEach((page, n) => {
          mine.cursor[next[n]] = page.next_before_seq ?? null;
          for (const ticket of page.tickets) put(ticket, request);
        });
      }
    } finally {
      mine.loading = false;
      if (mine === done) draw();
    }
  }
  // With a coordinator filter, a ticket whose coordinator is still being looked up counts until that is known.
  const shownDone = () => [...store.values()].filter(t => column(t) === "done"
    && (passes(t) || (lookingUp() && !ownerOf(t) && matches(t, { ...filters, owner: "" }, { typeOf: ctx.typeOf, ownerOf })))).length;

  /** The newest closed tickets again: some were assigned and closed while the board was not looking, so no open list had them. */
  async function newestDone() {
    const mine = done;
    if (!loaded || DONE_SOURCES.some(status => mine.cursor[status] === "")) return; // loadDone reads them first
    const request = ++requests;
    const pages = await Promise.all(DONE_SOURCES.map(status => read({ status, goal: filters.goal, worker: filters.worker, q: filters.q, limit: 100 })));
    if (mine !== done) return;
    // A full page of unknown tickets: there are more between it and those read before.
    if (pages.some(page => page.next_before_seq && !page.tickets.some(t => store.has(t.id)))) done = { ...freshDone(), limit: mine.limit };
    for (const page of pages) for (const ticket of page.tickets) put(ticket, request);
    draw();
  }

  /** Who assigned what: the rows do not say it, the assigned events do. Newest first, until every ticket that needs one has one. */
  const assigned = { before: "", loading: false, retryAt: 0 };
  const ownersWanted = () => filters.group === "owner" || filters.owner !== "";
  const lookingUp = () => filters.owner !== "" && assigned.before !== null;
  /** Closed tickets count only when coordinators are shown or filtered: most are old. */
  const ownerMissing = ticket => !ownerOf(ticket) && (ownersWanted() || column(ticket) !== "done");
  async function loadOwners(most = 12) {
    if (assigned.loading || assigned.before === null || Date.now() < assigned.retryAt) return;
    assigned.loading = true;
    try {
      for (let n = 0; n < most && assigned.before !== null; n++) {
        if (n && loaded && ![...store.values()].some(ownerMissing)) break;
        const data = await api(`/api/events${query({ kind: "assigned", limit: 200, before_id: assigned.before })}`);
        for (const event of data.events) if (!owners.has(event.ticket_id)) owners.set(event.ticket_id, event.actor);
        assigned.before = data.next_before_id ?? null;
      }
    } catch { assigned.retryAt = Date.now() + 30_000; /* until then the lane says "not known" */ } finally { assigned.loading = false; }
    draw();
    if (filters.owner && loaded && active()) loadDone().catch(fail);
  }

  // ---------------------------------------------------------------- filters, address, view

  const passes = ticket => matches(ticket, filters, { typeOf: ctx.typeOf, ownerOf });
  const shownColumns = () => (filters.show.length ? COLUMNS.filter(c => filters.show.includes(c.id)) : COLUMNS);

  function syncAddress() {
    if (!active()) return;
    const { path } = splitHash(location.hash);
    const search = writeFilters(filters);
    const hash = `${path || "#tickets"}${search ? `?${search}` : ""}`;
    if (location.hash !== hash) history.replaceState(history.state, "", hash);
  }

  function setFilters(patch) {
    filters = { ...filters, ...patch };
    if (patch.group) ctx.writeSetting(GROUP_KEY, patch.group);
    if (patch.show?.length) phoneColumn = patch.show[0];
    if (done.key !== doneKey()) resetDone();
    limits.clear();
    nav = null;
    syncAddress();
    draw();
    if (loaded) loadDone().catch(fail);
  }

  function setView(next, { remember = true } = {}) {
    view = next;
    panelSig = ""; // the list draws the detail in its own way
    if (remember) ctx.writeSetting(VIEW_KEY, next);
    applyView();
    if (next === "board") { syncAddress(); draw(); sync().catch(fail); } else {
      const { path } = splitHash(location.hash);
      history.replaceState(history.state, "", path);
      ctx.showList();
    }
    ctx.redrawDetail();
  }

  function applyView() {
    const on = active();
    section.classList.toggle("as-board", view === "board");
    $("app").classList.toggle("board-on", on);
    for (const button of $("ticket-view").children) button.setAttribute("aria-pressed", String(button.dataset.view === view));
    measure();
    if (!on) lock(false);
  }

  /** The Tickets tab was opened, or its address changed. */
  function enter(search) {
    if (search) {
      if (view !== "board") view = "board"; // a link with board filters; the saved choice stays
      const next = readFilters(search);
      if (writeFilters(next) !== writeFilters(filters)) {
        filters = next;
        if (filters.show.length) phoneColumn = filters.show[0];
        if (done.key !== doneKey()) resetDone();
        nav = null;
      }
      if ($("board-search") !== document.activeElement) $("board-search").value = filters.q;
    }
    applyView();
    if (!active()) return;
    syncAddress();
    if (!state.tickets.selected) closed();
    draw();
    if (!loaded || stale || Date.now() - syncedAt > SYNC_EVERY) sync().catch(fail);
    else loadDone().catch(fail);
  }

  // ---------------------------------------------------------------- drawing: keyed lists

  /** Make the list's children these items ({key, sig, build}), touching only what changed. */
  function reconcile(list, items) {
    const old = list.items ?? new Map();
    const next = new Map();
    for (const item of items) {
      const have = old.get(item.key);
      let node = have?.node;
      if (!node) node = item.build();
      else if (have.sig !== item.sig) {
        node = item.build();
        have.node.replaceWith(node);
      }
      node.dataset.key = item.key;
      next.set(item.key, { sig: item.sig, node });
    }
    for (const [key, { node }] of old) if (!next.has(key)) node.remove();
    let cursor = list.firstElementChild;
    for (const { node } of next.values()) {
      if (cursor === node) { cursor = cursor.nextElementSibling; continue; }
      // The node at the cursor left its place: take it out instead of moving everything after it.
      if (cursor?.nextElementSibling === node) { const moved = cursor; cursor = node.nextElementSibling; moved.remove(); continue; }
      list.insertBefore(node, cursor);
    }
    list.items = next;
    return next;
  }

  const mark = type => {
    const path = svg("path", { d: MARKS[type] ?? MARKS.mcp, fill: type === "gemini" ? "currentColor" : "none", stroke: type === "gemini" ? "none" : "currentColor",
      "stroke-width": 1.7, "stroke-linecap": "round", "stroke-linejoin": "round" });
    const icon = svg("svg", { viewBox: "0 0 16 16", width: 13, height: 13, "aria-hidden": "true" });
    icon.append(path);
    return h("span", { class: "bd-mark", dataset: { tag: type } }, icon);
  };
  const typeName = type => Object.fromEntries(TYPES)[type] ?? "MCP";

  /** What a card says, as plain values: the same values draw the same card. */
  function cardOf(ticket, columnId, { places, inPile = false }) {
    const type = ctx.typeOf(ticket.worker);
    const question = questionsUI.openOf(ticket.id);
    const card = {
      id: ticket.id, title: titleOf(ticket), type, status: ticket.status, inPile,
      goal: ticket.goal && filters.group !== "goal" && !inPile && !ticket.id.startsWith(ticket.goal) ? ticket.goal : "",
      size: ticket.size ?? "", worker: filters.group === "worker" ? "" : name(ticket.worker),
      model: shortModel(ticket.model) || (ticket.tier ? `tier ${ticket.tier}` : ""), when: "", note: "", tone: "",
      current: ticket.id === state.tickets.selected, drag: ticket.status === "queued" && filters.group === "worker",
    };
    if (ticket.status === "queued") {
      const place = places.get(ticket.id) ?? 1;
      card.when = place === 1 ? "next" : `${ordinal(place)} in queue`;
      const worker = workerOf(ticket.worker);
      // The reason a worker takes nothing stands once, on the ticket it would take next.
      if (place === 1 && worker && filters.group !== "worker") {
        if (worker.available === false) Object.assign(card, { note: `${name(ticket.worker)} is unavailable${worker.reason ? `: ${worker.reason}` : ""}`, tone: "warn" });
        else if (!worker.online) Object.assign(card, { note: `${name(ticket.worker)} is offline`, tone: "warn" });
      }
    } else if (ticket.status === "blocked") {
      const open = (ticket.depends_on ?? []).filter(dep => dep.status !== "done").map(dep => dep.id);
      Object.assign(card, { when: "blocked", note: open.length ? `Waits for ${open.slice(0, 3).join(", ")}${open.length > 3 ? ` and ${open.length - 3} more` : ""}` : "Blocked", tone: "warn" });
    } else if (ticket.status === "running") {
      const eta = etaState(ticket, now());
      card.when = duration(ticket.claimed_at, null, now()) ?? "";
      if (eta) Object.assign(card, { note: eta.text, progress: Math.round(eta.fraction * 50) / 50, tone: eta.overtime ? "warn" : "" });
    } else {
      card.when = ctx.relative(columnId === "done" ? ticket.acked_at ?? ticket.finished_at : ticket.finished_at);
      if (ticket.status === "failed") Object.assign(card, { note: leadLine(ticket.result) || "Failed without a reason", tone: "danger" });
      if (columnId === "done") Object.assign(card, { note: "", tone: "", ended: ticket.status === "done" ? "" : ticket.status });
    }
    if (question) Object.assign(card, { note: `Asks: ${leadLine(question.body)}`, tone: "question", progress: undefined });
    return card;
  }

  function drawCard(card) {
    const link = h("a", { class: "bd-open", href: `#tickets/${encodeURIComponent(card.id)}`, tabindex: "-1", draggable: "false", title: card.title,
      dataset: { fk: `t:${card.id}`, ticket: card.id }, "aria-current": card.current ? "true" : null, text: card.title });
    return h("li", { class: `bd-card${card.inPile ? " in-pile" : ""}${card.current ? " is-open" : ""}`, draggable: card.drag ? "true" : null,
      dataset: { status: card.status, tone: card.tone } },
    link,
    h("div", { class: "bd-line bd-id" },
      card.goal ? h("span", { class: "bd-goal", title: `Goal ${card.goal}`, text: card.goal }) : null,
      h("span", { class: "bd-name", title: card.id, text: card.id }),
      card.size ? h("span", { class: "bd-size", title: `Size ${card.size}` }, h("span", { class: "sr-only", text: "Size " }), card.size) : null),
    h("div", { class: "bd-line" },
      card.worker ? [mark(card.type), h("span", { class: "sr-only", text: `${typeName(card.type)} worker` }), h("span", { class: "bd-worker", text: card.worker })] : null,
      card.model ? h("span", { class: "bd-model", title: card.model, text: card.model }) : null,
      card.ended ? h("span", { class: "bd-ended", text: card.ended }) : null,
      h("span", { class: "bd-when", text: card.when })),
    card.progress != null ? h("progress", { class: `bd-progress${card.tone === "warn" ? " over" : ""}`, max: 1, value: Math.min(1, card.progress),
      "aria-label": `${card.id} time against its estimate` }) : null,
    card.note ? h("p", { class: "bd-note", title: card.note }, h("span", { text: card.note })) : null,
    card.status === "queued" ? h("button", { class: "bd-move", type: "button", tabindex: "-1", title: "Move to another worker (M)", dataset: { move: card.id },
      "aria-label": `Move ${card.id} to another worker`, text: "Move…" }) : null);
  }

  function drawPile(pile) {
    return h("li", { class: `bd-card bd-pile${pile.open ? " open" : ""}${pile.current ? " has-open" : ""}` },
      h("button", { class: "bd-open", type: "button", tabindex: "-1", dataset: { fk: pile.fk, pile: pile.fk }, "aria-expanded": String(pile.open) },
        h("span", { class: "bd-pile-name", text: pile.label }), h("span", { class: "bd-caret", "aria-hidden": "true" })),
      pile.types.length ? h("p", { class: "bd-pile-text", text: pile.text }) : null,
      h("div", { class: "bd-line" }, pile.types.length ? pile.types.map(([type, count]) => h("span", { class: "bd-pile-type" }, mark(type), h("span", { class: "sr-only", text: `${typeName(type)}: ` }), count)) : h("p", { class: "bd-pile-text", text: pile.text }),
        h("span", { class: "bd-when", text: pile.when })),
      pile.first ? h("p", { class: "bd-note", text: pile.first }) : null);
  }

  /** Open piles and how much of each list is shown, by the place of the pile or list on the board. */
  const open = new Set();
  const limits = new Map();
  /** The tickets of each list in the order they are shown; the panel's previous and next follow it. */
  let orders = new Map();

  function fillList(list, lane, columnId, tickets, info) {
    const at = `${lane}|${columnId}`;
    const laned = filters.group !== "none";
    const entries = pileUp(tickets, { byStem: filters.group === "goal", single: t => tickets.length < PILE_FROM || columnId === "running" || hasQuestion(t.id) });
    orders.set(at, entries.flatMap(entry => (entry.ticket ? [entry.ticket.id] : entry.tickets.map(t => t.id))));
    const inWorkerLane = filters.group === "worker";
    const step = laned ? LANE_PAGE : PAGE;
    const limit = limits.get(at) ?? step;
    const items = [];
    const cardItem = (ticket, inPile) => {
      const card = cardOf(ticket, columnId, { ...info, inPile });
      items.push({ key: `t:${ticket.id}`, sig: JSON.stringify(card), build: () => drawCard(card) });
    };
    const moreItem = (where, left, by) => {
      const text = `Show ${Math.min(by, left)} more`;
      items.push({ key: `m:${where}`, sig: `${text}${left}`, build: () => h("li", { class: "bd-more" },
        h("button", { class: "button ghost small", type: "button", tabindex: "-1", dataset: { fk: `m:${where}`, more: where, by } }, text, left > by ? h("span", { class: "muted", text: ` of ${left}` }) : null)) });
    };
    for (const entry of entries.slice(0, limit)) {
      if (entry.ticket) { cardItem(entry.ticket, false); continue; }
      const fk = `p:${at}|${entry.pile}`;
      const opened = open.has(fk);
      const counts = new Map();
      for (const t of entry.tickets) counts.set(ctx.typeOf(t.worker), (counts.get(ctx.typeOf(t.worker)) ?? 0) + 1);
      const first = entry.tickets[0];
      const head = cardOf(first, columnId, info);
      const pile = { fk, label: entry.label, text: pileText(columnId, entry.tickets, inWorkerLane), open: opened, types: inWorkerLane ? [] : [...counts],
        when: columnId === "waiting" ? "" : head.when, current: !opened && entry.tickets.some(t => t.id === state.tickets.selected),
        first: opened ? "" : columnId === "waiting" ? `Next: ${first.id}` : `Newest: ${first.id}` };
      items.push({ key: fk, sig: JSON.stringify(pile), build: () => drawPile(pile) });
      if (!opened) continue;
      const shown = limits.get(fk) ?? PAGE;
      for (const ticket of entry.tickets.slice(0, shown)) cardItem(ticket, true);
      if (entry.tickets.length > shown) moreItem(fk, entry.tickets.length - shown, PAGE);
    }
    if (entries.length > limit) moreItem(at, entries.length - limit, laned ? 20 : PAGE);
    if (!laned && columnId === "done" && (doneLeft().length || info.doneMore) && loaded) items.push(loadMoreItem());
    if (!items.length && !laned) {
      const text = failed ? "The tickets could not be loaded." : !loaded ? "Loading…" : filterCount({ ...filters, show: [] }) ? "Nothing matches the filters." : COLUMNS.find(c => c.id === columnId).empty;
      items.push({ key: "empty", sig: text, build: () => h("li", { class: "bd-empty", text }) });
    }
    reconcile(list, items);
    // One stop for the Tab key per list; the arrow keys go on from there.
    const stops = [...list.querySelectorAll("[data-fk]")];
    if (stops.length && !stops.some(stop => stop.tabIndex === 0)) stops[0].tabIndex = 0;
  }

  const loadMoreItem = () => {
    const busy = done.loading || (lookingUp() && assigned.loading);
    return { key: "older", sig: String(busy), build: () => h("li", { class: "bd-more" },
      h("button", { class: "button ghost small", type: "button", tabindex: "-1", disabled: busy, dataset: { fk: "older", older: "1" }, text: busy ? "Loading…" : "Load more" })) };
  };

  // ---------------------------------------------------------------- drawing: the board

  let shape = "";
  let first = true;
  const arrived = new Set();

  /** Columns with their tickets, filtered and sorted. */
  function layout() {
    const all = [...store.values()];
    const byColumn = new Map(COLUMNS.map(c => [c.id, []]));
    const totals = new Map(COLUMNS.map(c => [c.id, 0]));
    for (const ticket of all) {
      const id = column(ticket);
      totals.set(id, totals.get(id) + 1);
      if (passes(ticket)) byColumn.get(id).push(ticket);
    }
    for (const [id, tickets] of byColumn) byColumn.set(id, sortColumn(id, tickets, hasQuestion));
    const closedKnown = byColumn.get("done").length;
    byColumn.set("done", byColumn.get("done").slice(0, done.limit));
    return { all, byColumn, totals, places: queuePlaces(all), doneMore: closedKnown > done.limit };
  }

  function countText(id, info) {
    const n = info.byColumn.get(id).length;
    if (!loaded) return "";
    if (id === "done") return `${n}${doneLeft().length || info.doneMore ? "+" : ""}`;
    return n === info.totals.get(id) ? n.toLocaleString("en") : `${n} of ${info.totals.get(id)}`;
  }

  function draw() {
    if (!active()) return;
    clearTimeout(holdTimer);
    holdTimer = null;
    heldSince = 0;
    const info = layout();
    const columns = phone.matches ? shownColumns().filter((c, _, list) => c.id === currentPhoneColumn(list, info)) : shownColumns();
    drawTools(info);
    const keep = remember();
    orders = new Map();
    const laned = filters.group !== "none";
    const nextShape = JSON.stringify([laned, columns.map(c => c.id)]);
    if (nextShape !== shape) { shape = nextShape; build(columns, laned); }
    for (const c of columns) {
      const head = root.querySelector(`[data-head="${c.id}"]`);
      const text = countText(c.id, info);
      if (head.textContent !== text) head.textContent = text;
      head.classList.toggle("zero", !info.byColumn.get(c.id).length);
    }
    if (laned) drawLanes(columns, info);
    else for (const c of columns) fillList(root.querySelector(`.bd-list[data-col="${c.id}"]`), "", c.id, info.byColumn.get(c.id), info);
    const nextView = JSON.stringify(filters);
    if (nextView !== drawnView) {
      // Other filters or lanes: a new list, read from its start.
      drawnView = nextView;
      keep.anchors = [];
      for (const scroller of root.querySelectorAll("[data-scroll]")) scroller.scrollTop = 0;
      pointerAt = 0;
    }
    restore(keep);
    animateArrivals();
    first = false;
    measure();
    if (loaded && ownersWanted() && info.all.some(ownerMissing)) loadOwners();
  }

  function build(columns, laned) {
    const head = c => h("header", { class: "bd-head", dataset: { column: c.id } }, h("h3", { id: `bd-h-${c.id}` }, c.label), h("span", { class: "bd-count", dataset: { head: c.id } }));
    root.classList.toggle("laned", laned);
    root.style.setProperty("--bd-cols", String(columns.length));
    if (laned) {
      root.replaceChildren(h("div", { class: "bd-scroll", dataset: { scroll: "lanes" } },
        h("div", { class: "bd-row bd-heads" }, columns.map(head)), h("div", { class: "bd-lanes" }), h("div", { class: "bd-foot" })));
    } else {
      root.replaceChildren(h("div", { class: "bd-row" }, columns.map(c => h("section", { class: "bd-col", "aria-labelledby": `bd-h-${c.id}` }, head(c),
        h("ul", { class: "bd-list", dataset: { col: c.id, scroll: c.id } })))));
    }
  }

  let drawnView = "";
  const closedLanes = new Set();
  let lanesShown = LANES_PAGE;
  function drawLanes(columns, info) {
    const lanes = new Map();
    const lane = id => {
      if (!lanes.has(id)) lanes.set(id, Object.fromEntries(COLUMNS.map(c => [c.id, []])));
      return lanes.get(id);
    };
    for (const c of columns) for (const ticket of info.byColumn.get(c.id)) lane(laneOf(ticket, filters.group, ownerOf))[c.id].push(ticket);
    // Every worker has a lane, so a waiting card can go to an idle one.
    if (filters.group === "worker") {
      for (const worker of state.overview?.workers ?? []) {
        if (filters.type.length && !filters.type.includes(ctx.typeOf(worker.id))) continue;
        if (!filters.worker || filters.worker === worker.id) lane(worker.id);
      }
    }
    const weight = cells => [cells.needs.length, cells.running.length, cells.waiting.length, cells.review.length];
    const order = [...lanes].sort(([a, x], [b, y]) => {
      if (!a !== !b) return a ? -1 : 1; // without a goal: last
      const [p, q] = [weight(x), weight(y)];
      for (const i of filters.group === "worker" ? [1, 2, 3] : [0, 1, 2, 3]) if (p[i] !== q[i]) return q[i] - p[i];
      return a.localeCompare(b, "en", { numeric: true });
    });
    const list = root.querySelector(".bd-lanes");
    const shown = order.slice(0, lanesShown);
    const nodes = reconcile(list, shown.map(([id]) => ({ key: `l:${id}`, sig: "", build: () => h("section", { class: "bd-lane", dataset: { lane: id } },
      h("div", { class: "bd-lane-slot" }), h("div", { class: "bd-row bd-cells" }, columns.map(c => h("ul", { class: "bd-list", dataset: { col: c.id }, "aria-label": c.label })))) })));
    for (const [id, cells] of shown) {
      const { node } = nodes.get(`l:${id}`);
      const closedLane = closedLanes.has(id);
      const empty = columns.every(c => !cells[c.id].length);
      const head = laneHead(id, cells, closedLane, empty);
      reconcile(node.firstElementChild, [{ key: "head", sig: JSON.stringify(head), build: () => drawLaneHead(head) }]);
      const body = node.lastElementChild;
      body.hidden = closedLane || empty;
      for (const cell of body.children) {
        if (body.hidden) reconcile(cell, []);
        else fillList(cell, id, cell.dataset.col, cells[cell.dataset.col], info);
      }
    }
    const foot = [];
    if (order.length > lanesShown) foot.push({ key: "lanes", sig: String(order.length - lanesShown), build: () => h("div", {}, h("button", { class: "button ghost small", type: "button",
      dataset: { fk: "lanes", lanes: "1" }, text: `Show ${Math.min(LANES_PAGE, order.length - lanesShown)} more lanes` })) });
    if (loaded && columns.some(c => c.id === "done") && (doneLeft().length || info.doneMore)) {
      foot.push({ key: "older", sig: String(done.loading), build: () => h("div", {}, h("button", { class: "button ghost small", type: "button", disabled: done.loading,
        dataset: { fk: "older", older: "1" }, text: done.loading ? "Loading…" : "Load more done tickets" })) });
    }
    if (!order.length) foot.push({ key: "empty", sig: String(loaded), build: () => h("div", { class: "bd-empty", text: failed ? "The tickets could not be loaded." : loaded ? "Nothing matches the filters." : "Loading…" }) });
    reconcile(root.querySelector(".bd-foot"), foot);
  }

  function laneHead(id, cells, isClosed, empty) {
    const words = { waiting: "waiting", running: "running", needs: "need you", review: "to review", done: "done" };
    const head = { id, closed: isClosed, empty, label: id, sub: COLUMNS.filter(c => cells[c.id].length).map(c => `${cells[c.id].length} ${words[c.id]}`).join(" · "), state: "", tone: "" };
    if (filters.group === "worker") {
      const worker = workerOf(id);
      Object.assign(head, { label: name(id), type: ctx.typeOf(id) });
      if (worker?.available === false) Object.assign(head, { state: worker.reason ? `Unavailable: ${worker.reason}` : "Unavailable", tone: "warn" });
      else if (worker && !worker.online) Object.assign(head, { state: "Offline", tone: "warn" });
      else if (empty) head.state = "Free";
    } else if (filters.group === "goal") {
      const goal = goals().get(id);
      if (!id) head.label = "No goal";
      else if (goal) Object.assign(head, { state: `${goal.done} of ${goal.total} done`, progress: goal.progress });
    } else if (!id) head.label = assigned.loading ? "Looking up the coordinators…" : "Coordinator not known";
    else head.label = id === state.me?.actor ? `${name(id)} (you)` : name(id);
    return head;
  }

  const drawLaneHead = head => h("header", { class: "bd-lane-head" },
    h("button", { class: "bd-lane-name", type: "button", dataset: { fk: `l:${head.id}`, toggle: head.id }, "aria-expanded": String(!head.closed && !head.empty), disabled: head.empty },
      h("span", { class: "bd-caret", "aria-hidden": "true" }), head.type ? mark(head.type) : null, h("strong", { text: head.label })),
    head.sub ? h("span", { class: "bd-lane-sub", text: head.sub }) : null,
    head.progress != null ? h("progress", { class: "bd-progress", max: 1, value: head.progress, "aria-label": `${head.label} progress` }) : null,
    head.state ? h("span", { class: "bd-lane-state", dataset: { tone: head.tone }, title: head.state, text: head.state }) : null);

  // ---------------------------------------------------------------- keeping focus and place

  /** Where the eye and the keyboard are: the focused item, and in each scrolled list the card to hold still. */
  function remember() {
    const focus = root.contains(document.activeElement) ? document.activeElement : null;
    const fk = focus?.closest("[data-fk]")?.dataset.fk ?? null;
    const list = focus?.closest(".bd-list");
    const scrollers = phone.matches ? [document.scrollingElement] : [...root.querySelectorAll("[data-scroll]")];
    return {
      fk, column: list?.dataset.col ?? null, index: list ? [...list.querySelectorAll("[data-fk]")].indexOf(focus) : 0,
      anchors: scrollers.map(scroller => {
        const within = scroller.contains(root) ? root : scroller;
        const hovered = pointerAt ? within.querySelector(".bd-card:hover") : null;
        if (!hovered && scroller.scrollTop <= 0) return null;
        const top = edge(scroller);
        const node = hovered ?? [...within.querySelectorAll(".bd-card")].find(card => card.getBoundingClientRect().bottom > top);
        return node ? { scroller, within, key: node.dataset.key, top: node.getBoundingClientRect().top - top } : null;
      }).filter(Boolean),
    };
  }
  const edge = scroller => (scroller === document.scrollingElement ? 0 : scroller.getBoundingClientRect().top);

  function restore({ fk, column: columnId, index, anchors }) {
    for (const { scroller, within, key, top } of anchors) {
      if (!scroller.isConnected) continue;
      const node = [...within.querySelectorAll(".bd-card")].find(card => card.dataset.key === key);
      const by = node ? node.getBoundingClientRect().top - edge(scroller) - top : 0;
      // Seen from the top, a card that went far away (to another lane) is not followed.
      if (scroller.scrollTop > 0 || by < scroller.clientHeight / 2) scroller.scrollTop += by;
    }
    if (!fk || root.contains(document.activeElement)) return;
    const stops = [...root.querySelectorAll("[data-fk]")];
    const same = stops.find(stop => stop.dataset.fk === fk);
    const near = columnId ? stops.filter(stop => stop.closest(".bd-list")?.dataset.col === columnId) : [];
    focusStop(same ?? near[Math.min(index, near.length - 1)], false);
  }

  function focusStop(stop, scroll = true) {
    if (!stop) return;
    for (const other of stop.closest(".bd-list")?.querySelectorAll('[data-fk][tabindex="0"]') ?? []) other.tabIndex = -1;
    if (stop.closest(".bd-list")) stop.tabIndex = 0;
    stop.focus({ preventScroll: true });
    if (scroll) (stop.closest(".bd-card") ?? stop).scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  function animateArrivals() {
    if (!first && !reducedMotion.matches) {
      for (const id of arrived) {
        const card = root.querySelector(`.bd-card[data-key="${CSS.escape(`t:${id}`)}"]`);
        card?.animate([{ opacity: 0, transform: "translateY(-6px)" }, { opacity: 1, transform: "none" }], { duration: 240, easing: "ease-out" });
      }
    }
    arrived.clear();
  }

  // A live change waits while the user points at something: nothing moves away under a click.
  let pointerAt = 0;
  let pressed = false;
  let dragging = null;
  let holdTimer = null;
  let heldSince = 0;
  function drawSoon() {
    const waited = heldSince ? Date.now() - heldSince : 0;
    if (dragging || pressed || (Date.now() - pointerAt < POINTER_REST && waited < HOLD_MAX)) {
      heldSince ||= Date.now();
      holdTimer ??= setTimeout(() => { holdTimer = null; drawSoon(); }, 300);
      return;
    }
    draw();
  }
  root.addEventListener("pointermove", event => { if (event.pointerType !== "touch") pointerAt = Date.now(); }, { passive: true });
  root.addEventListener("pointerleave", () => { pointerAt = 0; });
  root.addEventListener("pointerdown", () => { pressed = true; });
  for (const type of ["pointerup", "pointercancel", "dragend", "blur"]) window.addEventListener(type, () => { pressed = false; });

  /** Width of a page scrollbar; 0 for scrollbars that lie over the page. */
  function scrollbar() {
    const probe = h("div", { class: "bd-probe" });
    section.append(probe);
    const width = probe.offsetWidth - probe.clientWidth;
    probe.remove();
    return width;
  }

  /** The board takes the rest of the window's height, and more than the page's width on a wide screen. */
  function measure() {
    if (!active()) return;
    const style = section.style;
    const set = (key, value) => { if (style.getPropertyValue(key) !== value) style.setProperty(key, value); };
    // The board has no page scrollbar; the header keeps the place it has on pages with one.
    const html = document.documentElement;
    html.style.setProperty("--bd-page-sb", `${Math.max(0, scrollbar() - (window.innerWidth - html.clientWidth))}px`);
    const width = Math.min(html.clientWidth - 32, 1880);
    set("--bd-w", `${width}px`);
    set("--bd-x", `${Math.round((html.clientWidth - width) / 2 - section.getBoundingClientRect().left)}px`);
    const list = root.querySelector(".bd-col .bd-list");
    if (list) set("--bd-sb", `${list.offsetWidth - list.clientWidth}px`);
    if (!phone.matches) set("--bd-h", `${Math.max(300, Math.floor(window.innerHeight - root.getBoundingClientRect().top - window.scrollY - 16))}px`);
  }
  window.addEventListener("resize", measure);
  new ResizeObserver(measure).observe($("ticket-view").parentElement);
  phone.addEventListener("change", () => { if (state.me) { draw(); ctx.redrawDetail(); } });

  // ---------------------------------------------------------------- pointer, keyboard, drag

  root.addEventListener("click", event => {
    const target = event.target.closest("[data-ticket],[data-pile],[data-more],[data-older],[data-move],[data-toggle],[data-lanes]");
    if (!target) return;
    const { ticket, pile, more, move, toggle } = target.dataset;
    if (ticket) {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; // a new tab or window
      event.preventDefault();
      focusStop(target, false);
      openTicket(ticket);
    } else if (pile) {
      if (!open.delete(pile)) open.add(pile);
      focusStop(target, false);
      draw();
    } else if (more) {
      const [list, fk] = [target.closest(".bd-list"), target.dataset.fk];
      limits.set(more, (limits.get(more) ?? (more.startsWith("p:") || filters.group === "none" ? PAGE : LANE_PAGE)) + Number(target.dataset.by));
      const before = [...list.querySelectorAll("[data-fk]")].findIndex(stop => stop.dataset.fk === fk);
      draw();
      focusStop(list.querySelectorAll("[data-fk]")[before], false);
    } else if (target.dataset.older) moreDone();
    else if (move) moveTicket(move);
    else if (target.dataset.lanes) { lanesShown += LANES_PAGE; draw(); } else if (toggle != null) {
      if (!closedLanes.delete(toggle)) closedLanes.add(toggle);
      draw();
    }
  });

  function moreDone() {
    if (done.loading) return;
    done.limit += DONE_PAGE;
    draw();
    loadDone().catch(fail);
  }

  // Near its end a column goes on by itself.
  root.addEventListener("scroll", event => {
    const list = event.target;
    if (!list.classList?.contains("bd-list") || list.scrollHeight - list.scrollTop - list.clientHeight > 240) return;
    const last = list.lastElementChild?.querySelector("button");
    if (last?.dataset.more && !last.dataset.more.startsWith("p:")) {
      limits.set(last.dataset.more, (limits.get(last.dataset.more) ?? PAGE) + PAGE);
      draw();
    } else if (last?.dataset.older) moreDone();
  }, { capture: true, passive: true });

  function moveTicket(id) {
    const ticket = store.get(id);
    if (ticket?.status === "queued") ctx.adminUI.openReassign(ticket);
  }

  root.addEventListener("keydown", event => {
    const stop = event.target.closest("[data-fk]");
    if (!stop || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key.toLowerCase() === "m" && stop.dataset.ticket) { event.preventDefault(); moveTicket(stop.dataset.ticket); return; }
    if (!["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const columnId = stop.closest(".bd-list")?.dataset.col;
    const of = id => [...root.querySelectorAll(id ? `.bd-list[data-col="${id}"] [data-fk]` : "[data-toggle]:not(:disabled)")];
    const own = of(columnId);
    const index = own.indexOf(stop);
    if (event.key === "Home" || event.key === "End") { focusStop(own.at(event.key === "Home" ? 0 : -1)); return; }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") { focusStop(own[index + (event.key === "ArrowDown" ? 1 : -1)]); return; }
    const ids = shownColumns().map(c => c.id);
    const step = event.key === "ArrowRight" ? 1 : -1;
    const y = stop.getBoundingClientRect().top;
    for (let i = ids.indexOf(columnId) + step; i >= 0 && i < ids.length; i += step) {
      const near = of(ids[i]).sort((a, b) => Math.abs(a.getBoundingClientRect().top - y) - Math.abs(b.getBoundingClientRect().top - y))[0];
      if (near) { focusStop(near); return; }
    }
  });

  // Only what the broker can do: a waiting card onto another worker's lane is a reassign.
  root.addEventListener("dragstart", event => {
    const id = event.target.closest?.(".bd-card[draggable]")?.querySelector("[data-ticket]")?.dataset.ticket;
    const ticket = store.get(id);
    if (!ticket || ticket.status !== "queued") { event.preventDefault(); return; }
    dragging = ticket;
    event.target.addEventListener("dragend", endDrag, { once: true }); // the card may leave the board before the drag ends
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", ticket.id);
    root.classList.add("dragging");
  });
  const laneUnder = event => {
    const lane = dragging && event.target.closest?.(".bd-lane");
    return lane && lane.dataset.lane && lane.dataset.lane !== dragging.worker ? lane : null;
  };
  function markLane(lane) {
    for (const other of root.querySelectorAll(".bd-lane.over")) if (other !== lane) other.classList.remove("over");
    lane?.classList.add("over");
  }
  root.addEventListener("dragover", event => {
    const lane = laneUnder(event);
    markLane(lane);
    if (!lane) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
  });
  root.addEventListener("drop", event => {
    const lane = laneUnder(event);
    if (!lane) return;
    event.preventDefault();
    // The card stays where it is until the broker said yes and the ticket was read again.
    const ticket = dragging;
    endDrag();
    ctx.adminUI.reassignTo(ticket, lane.dataset.lane).catch(fail);
  });
  function endDrag() {
    dragging = null;
    root.classList.remove("dragging");
    markLane(null);
  }
  root.addEventListener("dragend", endDrag);
  // A browser may send no dragend for a card that is gone; the pointer moves again only after the drag.
  document.addEventListener("pointermove", () => { if (dragging) endDrag(); }, { passive: true });

  // ---------------------------------------------------------------- tools

  const toolButton = (attributes, ...content) => h("button", { type: "button", ...attributes }, content);
  const toggleIn = (list, id) => (list.includes(id) ? list.filter(other => other !== id) : [...list, id]);
  let searchTimer = null;
  const search = h("input", { id: "board-search", type: "search", placeholder: "Search", maxlength: 200, onInput: event => {
    const q = event.target.value.trim();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { if (q !== filters.q) setFilters({ q }); }, 200);
  } });
  search.value = filters.q;
  const showChip = (id, label) => toolButton({ class: "chip", dataset: { show: id }, onClick: () => setFilters({ show: toggleIn(filters.show, id) }) }, label, h("span", { class: "count" }));
  const picker = (key, label) => h("label", { class: "bd-pick" }, h("span", { class: "sr-only", text: label }), h("select", { dataset: { filter: key }, onChange: event => setFilters({ [key]: event.target.value }) }));
  const more = toolButton({ class: "button small bd-filters-toggle", "aria-expanded": "false", "aria-controls": "board-filters", onClick: () => {
    more.setAttribute("aria-expanded", String(more.getAttribute("aria-expanded") !== "true"));
  } }, "Filters");
  const clear = toolButton({ class: "button ghost small", onClick: () => { clearTimeout(searchTimer); search.value = ""; setFilters({ ...NO_FILTERS, group: filters.group }); search.focus(); } }, "Clear");
  const segments = h("div", { class: "bd-segments", role: "group", "aria-label": "Column" });
  tools.append(
    h("label", { class: "bd-search" }, h("span", { class: "sr-only", text: "Search tickets by ID or text" }), search), more,
    h("div", { id: "board-filters", class: "bd-filters" },
      h("div", { class: "chips bd-show", role: "group", "aria-label": "Columns" }, showChip("needs", "Needs you"), showChip("running", "Running")),
      h("div", { class: "chips", role: "group", "aria-label": "Worker type" }, TYPES.map(([id, label]) => toolButton({ class: "chip bd-type", dataset: { type: id },
        onClick: () => setFilters({ type: toggleIn(filters.type, id) }) }, mark(id), label))),
      picker("goal", "Goal"), picker("worker", "Worker"), picker("owner", "Coordinator"), picker("group", "Lanes"), clear),
    segments);
  tools.querySelector('[data-filter="owner"]').addEventListener("focus", () => loadOwners());

  function fillPicker(key, options) {
    const select = tools.querySelector(`[data-filter="${key}"]`);
    const sig = JSON.stringify(options);
    if (select.dataset.sig !== sig && document.activeElement !== select) {
      select.dataset.sig = sig;
      select.replaceChildren(...options.map(([value, text]) => h("option", { value, text })));
    }
    if (select.value !== filters[key]) {
      if (![...select.options].some(option => option.value === filters[key])) select.append(h("option", { value: filters[key], text: filters[key] }));
      select.value = filters[key];
    }
    select.classList.toggle("set", filters[key] !== "" && filters[key] !== "none");
  }

  function drawTools(info) {
    const counts = id => countText(id, info);
    for (const chip of tools.querySelectorAll("[data-show]")) {
      chip.setAttribute("aria-pressed", String(filters.show.includes(chip.dataset.show)));
      chip.querySelector(".count").textContent = loaded ? info.byColumn.get(chip.dataset.show).length : "";
    }
    for (const chip of tools.querySelectorAll("[data-type]")) chip.setAttribute("aria-pressed", String(filters.type.includes(chip.dataset.type)));
    const openGoals = new Map();
    for (const ticket of info.all) if (ticket.goal && column(ticket) !== "done") openGoals.set(ticket.goal, (openGoals.get(ticket.goal) ?? 0) + 1);
    fillPicker("goal", [["", "Goals"], ...[...openGoals].sort((a, b) => b[1] - a[1]).map(([goal, n]) => [goal, `${goal} (${n})`])]);
    fillPicker("worker", [["", "Workers"], ...(state.overview?.workers ?? []).map(worker => [worker.id, name(worker.id)])]);
    const me = state.me?.actor ?? "";
    const others = [...new Set(owners.values())].filter(id => id !== me).sort();
    fillPicker("owner", [["", "Owners"], ...(me ? [[me, `Mine (${name(me)})`]] : []), ...others.map(id => [id, name(id)])]);
    fillPicker("group", GROUPS);
    const set = filterCount(filters);
    clear.hidden = !set;
    more.replaceChildren("Filters", ...(set ? [h("span", { class: "count", text: ` ${set}` })] : []));
    if (!phone.matches) { segments.replaceChildren(); return; }
    const list = shownColumns();
    const current = currentPhoneColumn(list, info);
    reconcile(segments, list.map(c => ({ key: c.id, sig: `${counts(c.id)}${c.id === current}`, build: () => toolButton({ dataset: { column: c.id }, "aria-pressed": String(c.id === current),
      onClick: event => { phoneColumn = c.id; const refocus = event.currentTarget.contains(document.activeElement); draw(); if (refocus) segments.querySelector(`[data-column="${c.id}"]`)?.focus(); } },
    h("span", { class: "bd-segment-count", text: loaded ? info.byColumn.get(c.id).length + (counts(c.id).endsWith("+") ? "+" : "") : "·" }), h("span", { text: c.label })) })));
  }

  /** The one column of a phone: the chosen one, at first what needs somebody. */
  function currentPhoneColumn(list, info) {
    if (list.some(c => c.id === phoneColumn)) return phoneColumn;
    if (!loaded) return list[0].id;
    phoneColumn = ["needs", "running", "waiting"].find(id => list.some(c => c.id === id) && info.byColumn.get(id).length) ?? list[0].id;
    return phoneColumn;
  }

  for (const button of $("ticket-view").children) button.addEventListener("click", () => { if (view !== button.dataset.view) setView(button.dataset.view); });

  // ---------------------------------------------------------------- the side panel

  /** The list a ticket was opened from: previous and next stay in it, also when the ticket leaves it. */
  let nav = null;
  let opened = null;
  function navOf(id) {
    if (nav?.ids.includes(id)) return nav;
    nav = null;
    for (const [at, ids] of orders) if (ids.includes(id)) nav = { ids, label: COLUMNS.find(c => c.id === at.slice(at.lastIndexOf("|") + 1)).label };
    return nav;
  }

  function openTicket(id) {
    const search = writeFilters(filters);
    go(`#tickets/${encodeURIComponent(id)}${search ? `?${search}` : ""}`);
  }
  function close() {
    const search = writeFilters(filters);
    go(`#tickets${search ? `?${search}` : ""}`);
  }

  /** The panel was closed: back to the card it came from. */
  function closed() {
    nav = null;
    lock(false);
    if (!opened) return;
    const id = opened;
    opened = null;
    draw();
    const stop = root.querySelector(`[data-fk="${CSS.escape(`t:${id}`)}"]`) ?? root.querySelector(".has-open [data-fk]")
      ?? [...root.querySelectorAll("[data-pile]")].find(pile => orders.get(pile.dataset.pile.split("|").slice(0, 2).join("|").slice(2))?.includes(id));
    focusStop(stop ?? root.querySelector("[data-fk]"), Boolean(stop));
  }

  /** On a phone the panel covers the page: nothing behind it takes focus or scrolls. */
  let covered = [];
  function lock(on) {
    document.documentElement.classList.toggle("bd-locked", on);
    if (on === covered.length > 0) return;
    for (const element of covered) element.inert = false;
    covered = [];
    if (!on) return;
    for (let node = $("ticket-detail"); node.id !== "app"; node = node.parentElement) {
      for (const sibling of node.parentElement.children) if (sibling !== node && !sibling.inert) { sibling.inert = true; covered.push(sibling); }
    }
  }

  /** What is known of a ticket before its detail arrives, so the panel opens at once. */
  function partial(id) {
    const ticket = active() ? store.get(id) : null;
    return ticket ? { ticket, events: [], messages: [], files: [], partial: true } : null;
  }

  const shut = new Map(); // ticket → whether its body is open, when the user chose

  /** The panel's sections in the board's order. parts: the detail's sections, as app.js builds them. */
  function panelSections(detail, parts) {
    const { ticket } = detail;
    opened = ticket.id;
    lock(phone.matches);
    const place = navOf(ticket.id);
    const index = place ? place.ids.indexOf(ticket.id) : -1;
    const stepTo = (id, by, label, path) => {
      const target = place?.ids[index + by];
      const icon = svg("svg", { viewBox: "0 0 16 16", width: 16, height: 16, "aria-hidden": "true" });
      icon.append(svg("path", { d: path, fill: "none", stroke: "currentColor", "stroke-width": 1.7, "stroke-linecap": "round", "stroke-linejoin": "round" }));
      return h("button", { id, class: "button small bd-step", type: "button", "aria-label": label, title: label, disabled: !target, onClick: () => openTicket(target) }, icon);
    };
    const type = ctx.typeOf(ticket.worker);
    const unfinished = !["done", "failed", "cancelled"].includes(ticket.status);
    const body = h("details", { class: "bd-body", open: shut.get(ticket.id) ?? unfinished },
      h("summary", { onClick: event => shut.set(ticket.id, !event.currentTarget.parentElement.open) }, h("h4", { text: "Instructions" })), h("pre", { class: "box", text: ticket.body }));
    return [
      h("div", { class: "bd-panel-head" },
        stepTo("detail-prev", -1, "Previous ticket", "M4 10l4-4 4 4"), stepTo("detail-next", 1, "Next ticket", "M4 6l4 4 4-4"),
        h("span", { class: "muted small", text: place ? `${index + 1} of ${place.ids.length} · ${place.label}` : "" }),
        h("button", { id: "detail-close", class: "button ghost small", type: "button", "aria-label": "Close ticket", text: "Close", onClick: close })),
      h("div", { class: "bd-panel-title" },
        h("h3", { id: "detail-title", tabindex: "-1", text: titleOf(ticket) }),
        h("p", { class: "bd-panel-id", text: ticket.id }),
        h("div", { class: "detail-meta" }, ctx.statusPill(ticket.status), h("span", { class: "bd-panel-worker" }, mark(type), h("span", { class: "sr-only", text: typeName(type) }), h("strong", { text: name(ticket.worker) })),
          ticket.goal ? h("button", { class: "bd-goal", type: "button", title: `Show the tickets of ${ticket.goal}`, text: ticket.goal, onClick: () => { setFilters({ goal: ticket.goal }); if (phone.matches) close(); else ctx.redrawDetail(); } }) : null,
          parts.waiting, ticket.size ? h("span", { text: `Size ${ticket.size}` }) : null,
          ticket.created_at ? h("span", {}, "Assigned ", ctx.timeElement(ticket.created_at), ownerOf(ticket) ? ` by ${name(ownerOf(ticket))}` : null) : null),
        ticketEta(h, ticket, now(), false)),
      parts.actions,
      parts.questions,
      parts.result && h("section", {}, h("h4", { text: "Result" }), ticket.result ? markdown(h, ticket.result) : h("p", { class: "muted", text: "(none)" })),
      body,
      parts.files,
      ...parts.tiers, parts.lease, parts.tokens,
      detail.partial ? h("section", {}, h("h4", { text: "Timeline" }), h("p", { class: "muted small", text: "Loading…" })) : parts.timeline,
      parts.message,
    ];
  }

  function showPanel(detail, parts) {
    const panel = $("ticket-detail");
    const another = panel.dataset.shown !== detail.ticket.id;
    const active = panel.contains(document.activeElement) ? document.activeElement : null;
    const field = active?.id === "detail-message" ? [active.selectionStart, active.selectionEnd] : null;
    const { scrollTop } = panel;
    panel.replaceChildren(...panelSections(detail, parts).filter(Boolean));
    panel.dataset.shown = detail.ticket.id;
    panel.scrollTop = another ? 0 : scrollTop;
    if (!another && !active) return;
    // A new ticket is announced by its title; the buttons for the next one keep the focus.
    const same = active?.id && (!another || active.classList.contains("bd-step")) ? $(active.id) : null;
    const next = same && !same.disabled ? same : $("detail-title");
    if (active?.id.startsWith("question-answer-") && !another) return; // questionsUI.keepFocus
    next.focus({ preventScroll: true });
    if (field && next === same) next.setSelectionRange(...field);
  }

  let panelSig = "";
  let panelMinute = 0;
  /** Whether the panel has something new to say. Text being selected in it is not redrawn for a clock. */
  function panelChanged(detail, loadedNow = false) {
    if (!detail) { panelSig = ""; delete $("ticket-detail").dataset.shown; return true; }
    const place = navOf(detail.ticket.id);
    const minute = Math.floor(Date.now() / 60_000);
    const sig = JSON.stringify([detail, place && [place.ids.indexOf(detail.ticket.id), place.ids.length], phone.matches]);
    if (sig !== panelSig) { panelSig = sig; panelMinute = minute; return true; }
    const selection = document.getSelection();
    const reading = selection && !selection.isCollapsed && $("ticket-detail").contains(selection.anchorNode);
    if (reading || (!loadedNow && (minute === panelMinute || ["INPUT", "TEXTAREA"].includes(document.activeElement?.tagName)))) return false;
    panelMinute = minute;
    return true;
  }

  document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || event.defaultPrevented || !active() || !state.tickets.selected || document.querySelector("dialog[open]")) return;
    if (!$("theme-menu").hidden) return;
    event.preventDefault();
    close();
  });

  applyView();

  return {
    active, enter, leave: applyView, sync, refetch, onEvent, showPanel, partial, panelChanged,
    /** The minute's tick: times, progress, and now and then everything again. */
    tick() {
      if (!active()) return;
      if (stale || (loaded && Date.now() - syncedAt > SYNC_EVERY)) sync().catch(fail);
      drawSoon();
    },
    draw: drawSoon,
    /** A ticket read elsewhere (the detail): newer than what the board has. */
    take(ticket) {
      const before = store.get(ticket.id);
      const was = before && column(before);
      put(ticket, ++requests);
      if (loaded && was !== column(ticket)) arrived.add(ticket.id);
      draw();
    },
    /** An Overview tile or row: the columns that hold what it counts, without other filters. */
    showStatus(status) {
      const show = { queued: ["waiting"], running: ["running"], done: ["review", "done"], failed: ["needs"], awaiting_ack: ["needs", "review"], question: ["needs"] }[status] ?? [];
      filters = { ...NO_FILTERS, show, group: filters.group };
      phoneColumn = show[0] ?? null;
      search.value = "";
      if (done.key !== doneKey()) resetDone();
    },
  };
}
