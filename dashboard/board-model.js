// What the ticket board shows, without a DOM: the column of a ticket, its readable title, piles of
// similar tickets, swimlanes, and the filters kept in the address. board.js draws it.

export const COLUMNS = [
  { id: "waiting", label: "Waiting", empty: "Nothing is waiting." },
  { id: "running", label: "Running", empty: "No worker is busy." },
  { id: "needs", label: "Needs you", empty: "Nothing needs you." },
  { id: "review", label: "To review", empty: "Every result was looked at." },
  { id: "done", label: "Done", empty: "Nothing finished yet." },
];
export const GROUPS = [["none", "No lanes"], ["goal", "By goal"], ["worker", "By worker"], ["owner", "By owner"]];
export const TYPES = [["claude", "Claude"], ["codex", "GPT"], ["gemini", "Gemini"]];
const COLUMN_IDS = COLUMNS.map(column => column.id);

/**
 * The column of a ticket. Every ticket has exactly one: a status this page does not know goes to
 * "Needs you", where somebody sees it, instead of off the board.
 */
export function columnOf(ticket, hasQuestion = false) {
  if (ticket.status === "cancelled") return "done";
  if ((ticket.status === "done" || ticket.status === "failed") && ticket.acknowledged) return "done";
  if (hasQuestion) return "needs";
  if (ticket.status === "queued" || ticket.status === "blocked") return "waiting";
  if (ticket.status === "running") return "running";
  if (ticket.status === "done") return "review";
  return "needs";
}

// ---------------------------------------------------------------- titles

const TITLE_MAX = 96;
const GOAL_LABEL = /^(?:goal|objective|mục tiêu)\s*[:：–—-]\s*/iu;
const LABEL = /^(?:goal|objective|task|ticket|title|summary|problem|mục tiêu|nhiệm vụ|công việc|tiêu đề)\s*[:：–—-]\s*/iu;
/** A heading that only names the part below it. */
const BARE_LABEL = /^(?:goal|objective|task|ticket|title|summary|problem|context|background|overview|mục tiêu|nhiệm vụ|công việc|tiêu đề|bối cảnh)\s*[:：]?$/iu;
/** Lines about how to work, not what the work is. */
const META = /^(?:repo|repository|base|branch|worktree|paths?|files?|size|tier|model|effort|worker|owner|coordinator|depends[ _-]?on|continue[ _-]?of|deadline|time[ _-]?box|budget|priority|check|finish|report|date)\s*[:：]/iu;
const LEAD_IN = /^(?:follow-?up|continuation)(?:\s+ticket)?\b[^:：]{0,120}[:：]\s*/iu;

const plainLine = line => line
  .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)*/, "")
  .replace(/\[([^\[\]]+)\]\([^()\s]+\)/g, "$1")
  .replace(/\*\*|__|`/g, "").trim();

function shorten(text) {
  const sentence = /^.{12,}?[.!?…](?=\s|$)/u.exec(text)?.[0].replace(/\.$/, "") ?? text;
  const characters = [...sentence];
  if (characters.length <= TITLE_MAX) return sentence;
  const cut = characters.slice(0, TITLE_MAX).join("");
  const space = cut.lastIndexOf(" ");
  return `${(space > TITLE_MAX / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:–—-]+$/u, "")}…`;
}

/** The first meaningful words of a ticket's body, without labels, Markdown marks and lines about the repository. */
export function ticketTitle(ticket) {
  const lines = [];
  for (const raw of String(ticket.body ?? "").slice(0, 4000).split("\n")) {
    const line = plainLine(raw).replace(LEAD_IN, "");
    if (line && line !== ticket.id && !/^[-=*_`|~\s]+$/.test(line)) lines.push(line);
    if (lines.length === 12) break;
  }
  const goal = lines.find(line => GOAL_LABEL.test(line) && line.replace(GOAL_LABEL, ""));
  const line = goal ?? lines.find(text => !BARE_LABEL.test(text) && !META.test(text));
  return line ? shorten(line.replace(LABEL, "")) || ticket.id : ticket.id;
}

/** The first line of a result or a question that says something: a heading alone only when there is nothing else. */
export function leadLine(text) {
  const lines = String(text ?? "").slice(0, 4000).split("\n").filter(line => plainLine(line) && !/^[-=*_`|~\s]+$/.test(line));
  return plainLine(lines.find(line => !/^\s*#{1,6}\s/.test(line)) ?? lines[0] ?? "").slice(0, 200);
}

/** "claude-opus-5-6" → "opus 5.6". */
export function shortModel(model) {
  return String(model ?? "").replace(/^claude-/, "").replace(/-20\d{6}$/, "").replace(/(\d)-(?=\d)/g, "$1.").replaceAll("-", " ");
}

export function ordinal(n) {
  const tail = n % 100 > 10 && n % 100 < 14 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th";
  return `${n}${tail}`;
}

// ---------------------------------------------------------------- order and place in the queue

const at = value => (value ? Date.parse(value) || 0 : 0);

/** A queued ticket's place in its worker's queue, from 1: {id: place}. Blocked tickets have no place yet. */
export function queuePlaces(tickets) {
  const next = new Map();
  const places = new Map();
  for (const ticket of [...tickets].filter(t => t.status === "queued").sort((a, b) => a.seq - b.seq)) {
    const place = (next.get(ticket.worker) ?? 0) + 1;
    next.set(ticket.worker, place);
    places.set(ticket.id, place);
  }
  return places;
}

/** Waiting: next first, blocked last. Running: longest first. Needs you: questions, then new failures. The rest: newest first. */
export function sortColumn(column, tickets, hasQuestion = () => false) {
  const finished = t => at(t.finished_at) || at(t.created_at);
  const order = {
    waiting: (a, b) => (a.status === "blocked") - (b.status === "blocked") || a.seq - b.seq,
    running: (a, b) => at(a.claimed_at) - at(b.claimed_at) || a.seq - b.seq,
    needs: (a, b) => hasQuestion(b.id) - hasQuestion(a.id) || finished(b) - finished(a) || b.seq - a.seq,
    review: (a, b) => finished(b) - finished(a) || b.seq - a.seq,
    done: (a, b) => (at(b.acked_at) || finished(b)) - (at(a.acked_at) || finished(a)) || b.seq - a.seq,
  }[column];
  return [...tickets].sort(order);
}

// ---------------------------------------------------------------- piles

export const PILE_MIN = 4;

/** An ID without its trailing number ("label66-sol-part_012" → "label66-sol-part"), or null. */
export function idStem(id) {
  const stem = id.replace(/-retry(?:-\d+)?$/, "").replace(/[-_.]?[a-z]?\d+$/i, "");
  return stem.length >= 3 && stem !== id ? stem : null;
}

/**
 * The entries of one column (or one lane's part of it), in order: a ticket, or a pile of at least
 * PILE_MIN tickets of one goal. Inside a goal's lane, and for tickets without a goal, the piles are
 * tickets whose IDs differ only in the number. single(ticket) keeps a ticket out of the piles.
 */
export function pileUp(tickets, { byStem = false, single = () => false } = {}) {
  const groups = new Map();
  const keyOf = ticket => {
    if (single(ticket)) return null;
    if (!byStem && ticket.goal) return `goal:${ticket.goal}`;
    const stem = idStem(ticket.id);
    return stem && `stem:${stem}`;
  };
  for (const ticket of tickets) {
    const key = keyOf(ticket);
    if (!key) continue;
    if (groups.has(key)) groups.get(key).push(ticket);
    else groups.set(key, [ticket]);
  }
  const entries = [];
  const placed = new Set();
  for (const ticket of tickets) {
    const key = keyOf(ticket);
    const group = key ? groups.get(key) : null;
    if (!group || group.length < PILE_MIN) entries.push({ ticket });
    else if (!placed.has(key)) {
      placed.add(key);
      entries.push({ pile: key, label: key.slice(5), tickets: group });
    }
  }
  return entries;
}

/** What a pile says under its name: "64 waiting on 5 workers". */
export function pileText(column, tickets, oneWorker = false) {
  const n = tickets.length;
  const workers = new Set(tickets.map(t => t.worker)).size;
  const on = `${workers} worker${workers === 1 ? "" : "s"}`;
  if (oneWorker && column !== "done") return `${n} ${{ waiting: "waiting", review: "results", needs: "need you", running: "running" }[column]}`;
  if (column === "waiting") return `${n} waiting on ${on}`;
  if (column === "review") return `${n} results from ${on}`;
  if (column === "needs") return `${n} need you, from ${on}`;
  if (column === "running") return `${n} running on ${on}`;
  const cancelled = tickets.filter(t => t.status === "cancelled").length;
  return cancelled ? `${n} closed, ${cancelled} of them cancelled` : `${n} closed`;
}

// ---------------------------------------------------------------- filters in the address

export const NO_FILTERS = Object.freeze({ show: [], type: [], goal: "", worker: "", owner: "", q: "", group: "none" });
const NAME = /^[A-Za-z0-9._-]{1,80}$/;

/** "#tickets/<id>?goal=x" → {path: "#tickets/<id>", search: "goal=x"}. */
export function splitHash(hash) {
  const mark = hash.indexOf("?");
  return mark < 0 ? { path: hash, search: "" } : { path: hash.slice(0, mark), search: hash.slice(mark + 1) };
}

/** Filters from the address; a value that cannot be one is dropped. */
export function readFilters(search) {
  const params = new URLSearchParams(search);
  const list = (key, known) => known.filter(id => (params.get(key) ?? "").split(",").includes(id));
  const one = key => (NAME.test(params.get(key) ?? "") ? params.get(key) : "");
  const group = params.get("group");
  return {
    show: list("show", COLUMN_IDS), type: list("type", TYPES.map(([id]) => id)),
    goal: one("goal"), worker: one("worker"), owner: one("owner"),
    q: (params.get("q") ?? "").trim().slice(0, 200),
    group: GROUPS.some(([id]) => id === group) ? group : "none",
  };
}

export function writeFilters(filters) {
  const params = new URLSearchParams();
  for (const key of ["show", "type"]) if (filters[key].length) params.set(key, filters[key].join(","));
  for (const key of ["goal", "worker", "owner", "q"]) if (filters[key]) params.set(key, filters[key]);
  if (filters.group !== "none") params.set("group", filters.group);
  return params.toString().replaceAll("%2C", ",");
}

export const filterCount = f => f.show.length + f.type.length + [f.goal, f.worker, f.owner, f.q].filter(Boolean).length;

/** Whether a ticket passes the filters (not "show", which hides whole columns). */
export function matches(ticket, filters, { typeOf, ownerOf }) {
  if (filters.goal && ticket.goal !== filters.goal) return false;
  if (filters.worker && ticket.worker !== filters.worker) return false;
  if (filters.type.length && !filters.type.includes(typeOf(ticket.worker))) return false;
  if (filters.owner && ownerOf(ticket) !== filters.owner) return false;
  if (!filters.q) return true;
  const text = filters.q.toLowerCase();
  return ticket.id.toLowerCase().includes(text) || String(ticket.body ?? "").toLowerCase().includes(text);
}

/** The lane of a ticket: a goal, worker or coordinator, "" when it has none. */
export function laneOf(ticket, group, ownerOf) {
  if (group === "goal") return ticket.goal ?? "";
  if (group === "worker") return ticket.worker ?? "";
  if (group === "owner") return ownerOf(ticket) ?? "";
  return "";
}
