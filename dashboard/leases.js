// File leases in the dashboard (Goal 8): the Leases view, the worker card line, the ticket detail's
// lease, the assign form's Paths field and its 409 conflict panel, and the lease events' text.
// The API is described in docs/leases.md. app.js mounts this module through a few marked hooks
// ("g8 leases"); everything else lives here. Every broker value is text: the DOM is built with
// textContent only.

// ------------------------------------------------------------------ pure helpers (tested)

export const MAX_PATHS = 50;
export const PATH_MAX = 200;
/** The form fields whose edit makes a shown conflict panel stale (it is then cleared). */
export const CONFLICT_FIELDS = ["ticket-id", "ticket-assignee", "ticket-body", "ticket-paths"];

/**
 * The Paths field: one glob per line, blank lines ignored, duplicates dropped. A quick check of
 * what the broker refuses (it has the final say): at most 50 globs of 1..200 characters, no leading
 * "/", no ".." segment, no backslash, no empty segment. Returns {paths} (null when empty) or {error}.
 */
export function parsePathsField(text) {
  const lines = [...new Set(String(text ?? "").split(/\r?\n/).map(line => line.trim()).filter(Boolean))];
  if (!lines.length) return { paths: null, error: null };
  if (lines.length > MAX_PATHS) return { paths: null, error: `Use at most ${MAX_PATHS} paths (one per line).` };
  for (const [index, line] of lines.entries()) {
    const at = `Line ${index + 1} (${line.length > 40 ? `${line.slice(0, 40)}…` : line})`;
    if ([...line].length > PATH_MAX) return { paths: null, error: `${at}: use at most ${PATH_MAX} characters.` };
    if (line.includes("\\")) return { paths: null, error: `${at}: use / between folders, not \\.` };
    if (line.startsWith("/")) return { paths: null, error: `${at}: use a path relative to the repository (no leading /).` };
    const segments = line.replace(/\/$/, "").split("/");
    if (segments.includes("..")) return { paths: null, error: `${at}: ".." is not allowed.` };
    if (segments.some(segment => segment === "")) return { paths: null, error: `${at}: remove the empty folder (//).` };
  }
  return { paths: lines, error: null };
}

/**
 * Who to offer "Assign to <holder> instead": the actor of the structured conflicts, only when every
 * conflict has that same actor and the broker's suggestion is the follow-up wording. Null otherwise.
 */
export function followUpTarget(conflicts, suggestion) {
  const list = (Array.isArray(conflicts) ? conflicts : []).filter(c => c && typeof c.actor === "string");
  if (!list.length || new Set(list.map(c => c.actor)).size !== 1) return null;
  return /^assign to .+ as a follow-up\b/.test(String(suggestion ?? "")) ? list[0].actor : null;
}

/**
 * The body of a resend, built from the form as it is now (never from an earlier request):
 * {id, worker, body, paths?, force?}, or {error} when the Paths field is invalid. change.worker
 * replaces the form's worker ("Assign to <holder> instead"); change.force adds force: true.
 */
export function resendBody(form, change = {}) {
  const { paths, error } = parsePathsField(form?.pathsText ?? "");
  if (error) return { error };
  return { body: { id: String(form?.id ?? "").trim(), worker: change.worker ?? form?.worker, body: form?.body ?? "",
    ...(paths ? { paths } : {}), ...(change.force === true ? { force: true } : {}) } };
}

/** The confirm text before forcing: it names the worker the request actually goes to. */
export function forceConfirmText(worker, conflicts, name = id => id) {
  const holders = [...new Set((Array.isArray(conflicts) ? conflicts : []).filter(c => c && typeof c.actor === "string").map(c => name(c.actor)))];
  return `${name(worker)} gets files that ${holders.length ? holders.join(", ") : "another worker"} still hold`
    + `${holders.length === 1 ? "s" : ""}. The broker records a lease_forced event. Use this only on the operator's decision.`;
}

/** A status for statusPill: the given one, or "unknown" when it is missing. */
export function pillStatus(status) {
  return typeof status === "string" && status ? status : "unknown";
}

/**
 * A trailing debounce: trigger() runs fn once, wait ms after the last call. timers can be replaced in tests.
 * The defaults wrap setTimeout and clearTimeout: called as timers.set(...) they would get `this` = timers,
 * which browsers refuse ("Illegal invocation").
 */
export function createDebounce(fn, wait, timers = { set: (run, ms) => setTimeout(run, ms), clear: id => clearTimeout(id) }) {
  let timer = null;
  return () => {
    if (timer !== null) timers.clear(timer);
    timer = timers.set(() => { timer = null; fn(); }, wait);
  };
}

/** At most one failure toast per outage: fail(error) shows the first, ok() ends the outage. */
export function createFailureNotice(show) {
  let down = false;
  return {
    fail(error) { if (!down) { down = true; show(error); } },
    ok() { down = false; },
    get down() { return down; },
  };
}

/**
 * A lease conflict from an API error (status 409 with conflicts in its body), or null: {message,
 * conflicts: [{actor, ticket, paths, status}], suggestion, holder}.
 */
export function parseLeaseConflict(error) {
  const data = error?.data;
  if (error?.status !== 409 || !data || !Array.isArray(data.conflicts) || !data.conflicts.length) return null;
  const conflicts = data.conflicts.filter(c => c && typeof c.actor === "string" && typeof c.ticket === "string")
    .map(c => ({ actor: c.actor, ticket: c.ticket, paths: Array.isArray(c.paths) ? c.paths.map(String) : [], status: String(c.status ?? "") }));
  if (!conflicts.length) return null;
  const suggestion = typeof data.suggestion === "string" ? data.suggestion : "";
  return { message: String(data.error ?? error.message ?? "Paths are leased"), conflicts, suggestion, holder: followUpTarget(conflicts, suggestion) };
}

/** A 400 about the paths (the broker's "Invalid paths[i]: ..." or "paths must ..."), as text to show by the field, or null. */
export function pathsErrorText(error) {
  const message = String(error?.message ?? "");
  return error?.status === 400 && /^(Invalid paths\[\d+\]|paths must )/.test(message) ? message : null;
}

/** What a stream event refreshes: the Leases view, and whether worker cards need the overview again. */
export function leaseRefresh(event) {
  const kind = event?.kind;
  // g10 admin: a reassigned ticket's lease changes holder; a cancelled one's is released.
  const leases = ["lease_forced", "lease_released", "assigned", "acked", "ticket_reassigned", "ticket_cancelled"].includes(kind);
  return { leases, overview: leases, ticket: leases ? event.ticket_id ?? null : null };
}

/** History and timeline text for the lease events, or null for other kinds. */
export function leaseEventText(event, name = id => id) {
  const d = event?.data ?? {};
  if (event?.kind === "lease_forced") {
    const conflicts = (Array.isArray(d.conflicts) ? d.conflicts : []).filter(c => c && typeof c.actor === "string");
    const holders = conflicts.length
      ? conflicts.map(c => `${name(c.actor)}'s lease on ${c.ticket}`).join(", ")
      : "a lease";
    return `${name(d.worker ?? "?")}: forced past ${holders}`;
  }
  if (event?.kind === "lease_released") {
    return `Lease of ${d.ticket ?? event.ticket_id ?? "?"} released${d.reason && d.reason !== "released" ? ` (${d.reason})` : ""}`
      + ` by ${name(event.actor)}`;
  }
  return null;
}

/** A ticket's lease state: "active", "released (acked) at <time>", "released (ticket cancelled) at <time>" or "released by <who> at <time>". */
export function leaseStateText(lease, name = id => id, when = value => String(value)) {
  if (!lease) return null;
  if (lease.active) return "active";
  const at = lease.released_at ? ` at ${when(lease.released_at)}` : "";
  if (lease.reason === "acked") return `released (acked)${at}`;
  if (lease.reason === "cancelled") return `released (ticket cancelled)${at}`; // g10 admin
  if (lease.reason === "released") return `released by ${lease.released_by ? name(lease.released_by) : "the coordinator"}${at}`;
  // Not released but inactive: its ticket was acknowledged.
  return `inactive (ticket acknowledged)`;
}

/** The worker card line: "Leases: N · queue M", and the hover text listing each ticket's paths. */
export function workerLeaseSummary(worker) {
  const leases = Array.isArray(worker?.leases) ? worker.leases : [];
  const queue = Number.isFinite(worker?.queue_depth) ? worker.queue_depth : 0;
  return { count: leases.length, queue, text: `Leases: ${leases.length} · queue ${queue}`,
    title: leases.length ? leases.map(l => `${l.ticket}: ${(l.paths ?? []).join(", ")}`).join("\n") : "No active leases" };
}

/** Leases filtered by worker ("" for all), oldest ticket first as the API returns them. */
export function filterLeases(leases, worker = "") {
  return (Array.isArray(leases) ? leases : []).filter(lease => !worker || lease.actor === worker);
}

/** The confirm text before releasing a lease. */
export function releaseConfirmText(ticket, paths = []) {
  const files = paths.length ? paths.join(", ") : "its files";
  return `${files} become free for other workers. Ticket ${ticket} itself is not changed.`;
}

/** A compact age for a lease ("just now", "5 min", "3 h", "2 d"). */
export function leaseAge(createdAt, now = Date.now()) {
  const ms = now - Date.parse(createdAt ?? "");
  if (!Number.isFinite(ms)) return "—";
  if (ms < 60_000) return "just now";
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} min`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)} h`;
  return `${Math.floor(ms / 86_400_000)} d`;
}

// ------------------------------------------------------------------ DOM

/**
 * ctx (from app.js): h, $, api, toast, confirmDialog, go, name, absolute, timeElement, statusPill,
 * fail, state, onAssigned(ticket), refreshOverview(), reloadDetail(id).
 */
export function createLeasesUI(ctx) {
  const { h, $, api, toast, confirmDialog, go, name, absolute, timeElement, statusPill, fail, state } = ctx;
  const view = { leases: [], worker: "", loaded: false, request: 0 };
  /** The last leases and queue depth seen per worker (presence pushes carry neither). */
  const cache = new Map();
  /** Event-driven reloads: debounced, with at most one failure toast per outage. */
  const notice = createFailureNotice(fail);
  const reload = () => load().then(() => notice.ok(), error => notice.fail(error));
  const reloadSoon = createDebounce(reload, 300);

  const pathChips = paths => h("ul", { class: "lease-paths", "aria-label": "Paths" },
    (paths ?? []).map(path => h("li", {}, h("code", { class: "lease-path", text: path, title: path }))));

  async function load() {
    const request = ++view.request;
    const data = await api("/api/leases");
    if (request !== view.request) return;
    view.leases = Array.isArray(data?.leases) ? data.leases : [];
    view.loaded = true;
    render();
  }

  async function release(ticket, paths, button) {
    if (!await confirmDialog(`Release the lease of ${ticket}?`, releaseConfirmText(ticket, paths), "Release")) return;
    if (button) button.disabled = true;
    let result;
    try {
      result = await api(`/api/tickets/${encodeURIComponent(ticket)}/release-lease`, { method: "POST" });
    } catch (error) {
      fail(error);
      if (button) button.disabled = false;
      // The ticket is gone: drop its stale row.
      if (error?.status === 404 && state.view === "leases") reload();
      return;
    }
    toast(result?.released ? `Released the lease of ${ticket}` : `The lease of ${ticket} was already released`);
    try {
      ctx.refreshOverview();
      if (state.view === "leases") await load();
      if (state.tickets?.selected === ticket) await ctx.reloadDetail(ticket);
    } catch (error) {
      toast(`Released the lease of ${ticket}, but refreshing the page failed: ${error?.message ?? "error"}`, "error");
    }
  }

  function workerOptions() {
    const ids = (state.overview?.workers ?? []).map(w => w.id).filter(id => id !== state.me.actor);
    const select = h("select", { id: "leases-worker", onChange: event => { view.worker = event.target.value; render(); } },
      h("option", { value: "", text: "All workers" }), ids.map(id => h("option", { value: id, text: name(id) })));
    select.value = ids.includes(view.worker) ? view.worker : "";
    return select;
  }

  function render() {
    const root = $("leases-root");
    if (!root) return;
    const rows = filterLeases(view.leases, view.worker);
    const table = h("table", { class: "table lease-table" },
      h("caption", { class: "sr-only", text: "Active file leases, oldest ticket first" }),
      h("thead", {}, h("tr", {}, ["Ticket", "Worker", "Paths", "Status", "Age", ""].map(label =>
        h("th", { scope: "col", text: label })))),
      h("tbody", {}, rows.map(lease => h("tr", { dataset: { ticket: lease.ticket } },
        h("td", { dataset: { label: "Ticket" } }, h("button", { class: "tag", type: "button", text: lease.ticket, title: lease.ticket,
          onClick: () => go(`#tickets/${encodeURIComponent(lease.ticket)}`) })),
        h("td", { dataset: { label: "Worker" }, text: name(lease.actor) }),
        h("td", { dataset: { label: "Paths" } }, pathChips(lease.paths)),
        h("td", { dataset: { label: "Status" } }, statusPill(pillStatus(lease.status))),
        h("td", { class: "num", dataset: { label: "Age" }, title: absolute(lease.created_at), text: leaseAge(lease.created_at) }),
        h("td", { class: "lease-action" }, h("button", { class: "button small", type: "button", text: "Release",
          "aria-label": `Release the lease of ${lease.ticket}`, onClick: event => release(lease.ticket, lease.paths, event.currentTarget) }))))));
    const empty = !view.loaded ? "Loading…"
      : view.leases.length ? "No active leases for this worker."
      : "No active leases. Tickets assigned with paths hold their files until they are acknowledged or released.";
    root.replaceChildren(
      h("form", { class: "filters filter-fields", onSubmit: event => event.preventDefault() },
        h("label", { class: "field-inline" }, h("span", { text: "Worker" }), workerOptions()),
        h("span", { class: "muted small lease-count", role: "status",
          text: view.loaded ? `${rows.length} active lease${rows.length === 1 ? "" : "s"}` : "" })),
      h("div", { class: "table-wrap" }, rows.length ? table : null,
        rows.length ? null : h("p", { class: "empty", text: empty })));
  }

  function workerLine(id, worker) {
    if (id === state.me.actor) return null;
    if (Array.isArray(worker?.leases)) cache.set(id, { leases: worker.leases, queue_depth: worker.queue_depth });
    const known = cache.get(id);
    if (!known) return null;
    const summary = workerLeaseSummary(known);
    return h("details", { class: "lease-line", title: summary.title },
      h("summary", { class: "muted small", text: summary.text }),
      summary.count
        ? h("ul", { class: "lease-line-list" }, known.leases.map(lease => h("li", {},
          h("button", { class: "tag", type: "button", text: lease.ticket, onClick: () => go(`#tickets/${encodeURIComponent(lease.ticket)}`) }),
          pathChips(lease.paths))))
        : h("p", { class: "muted small", text: "No active leases." }));
  }

  function ticketSection(ticket) {
    if (!ticket?.paths?.length && !ticket?.lease) return null;
    const lease = ticket.lease ?? null;
    const stateText = leaseStateText(lease, name, value => absolute(value));
    return h("section", { class: "lease-detail" },
      h("h4", { text: "Files" }),
      pathChips(ticket.paths ?? lease?.paths ?? []),
      lease ? h("p", { class: "small lease-state" }, "Lease: ",
        h("span", { class: lease.active ? "pill" : "muted", dataset: lease.active ? { status: "running" } : undefined, text: stateText })) : null,
      lease?.active ? h("button", { class: "button small", type: "button", text: "Release lease",
        onClick: event => release(ticket.id, lease.paths, event.currentTarget) }) : null);
  }

  // ---------------------------------------------------------------- assign form

  /** Hide and clear the conflict panel: its request no longer matches the form. */
  function clearConflict() {
    const panel = $("ticket-lease-conflict");
    if (panel && !panel.hidden) { panel.hidden = true; panel.replaceChildren(); }
  }
  for (const id of CONFLICT_FIELDS) {
    $(id)?.addEventListener("input", clearConflict);
    $(id)?.addEventListener("change", clearConflict);
  }

  function resetAssign() {
    const field = $("ticket-paths");
    if (field) field.value = "";
    if ($("ticket-paths-error")) $("ticket-paths-error").textContent = "";
    clearConflict();
  }

  /** The Paths field's globs (null when empty), or false after showing why they are refused. */
  function assignPaths() {
    const field = $("ticket-paths");
    const errorLine = $("ticket-paths-error");
    if (!field) return null;
    const { paths, error } = parsePathsField(field.value);
    if (errorLine) errorLine.textContent = error ?? "";
    clearConflict();
    if (error) { field.focus(); return false; }
    return paths;
  }

  /** The form as it is now. */
  const currentForm = () => ({ id: $("ticket-id")?.value ?? "", worker: $("ticket-assignee")?.value ?? "",
    body: $("ticket-body")?.value ?? "", pathsText: $("ticket-paths")?.value ?? "" });

  /**
   * Resend from the current form (change: the holder's worker, or force), with the same
   * assigningTicket guard as the normal submit and the panel's buttons disabled meanwhile.
   */
  async function resend(change, buttons, confirmForce = null) {
    if (ctx.isAssigning()) return;
    const built = resendBody(currentForm(), change);
    if (built.body) Object.assign(built.body, ctx.assignExtras?.(built.body.worker) ?? {}); // g11 tiers: tier, model, effort
    if (built.error) {
      $("ticket-paths-error").textContent = built.error;
      $("ticket-paths").focus();
      return;
    }
    if (confirmForce && !await confirmForce(built.body.worker)) return;
    if (ctx.isAssigning()) return;
    ctx.setAssigning(true);
    for (const button of buttons) button.disabled = true;
    try {
      const ticket = await api("/api/tickets", { method: "POST", body: built.body });
      ctx.onAssigned(ticket);
    } catch (error) {
      if (!handleAssignError(error, built.body)) $("ticket-error").textContent = error.message;
    } finally {
      ctx.setAssigning(false);
      for (const button of buttons) button.disabled = false;
    }
  }

  /** The conflict panel's content: the message, each holder's ticket and paths, the suggestion and the buttons (g10 admin reuses it). */
  function conflictContent(conflict, buttons) {
    return [
      h("p", { class: "lease-conflict-title", text: conflict.message }),
      h("ul", { class: "lease-conflict-list" }, conflict.conflicts.map(c => h("li", {},
        h("span", {}, h("strong", { text: name(c.actor) }), " · ", h("code", { text: c.ticket }), " · ", statusPill(pillStatus(c.status))),
        pathChips(c.paths)))),
      conflict.suggestion ? h("p", { class: "small", text: `Suggestion: ${conflict.suggestion}.` }) : null,
      h("div", { class: "lease-conflict-actions" }, buttons),
    ].filter(Boolean);
  }

  /** A paths 400 or a lease 409 from POST /api/tickets: shown here (true), else left to app.js (false). */
  function handleAssignError(error, request) {
    const pathsText = pathsErrorText(error);
    if (pathsText) {
      $("ticket-paths-error").textContent = pathsText;
      $("ticket-paths").focus();
      return true;
    }
    const conflict = parseLeaseConflict(error);
    if (!conflict) return false;
    const panel = $("ticket-lease-conflict");
    const buttons = [];
    const holder = conflict.holder && conflict.holder !== request.worker ? conflict.holder : null;
    const holderButton = holder
      ? h("button", { class: "button small", type: "button", text: `Assign to ${name(holder)} instead`,
        onClick: () => resend({ worker: holder }, buttons) })
      : null;
    const forceButton = h("button", { class: "button danger small", type: "button", text: "Force (audited)",
      onClick: () => resend({ force: true }, buttons,
        worker => confirmDialog("Force this assignment?", forceConfirmText(worker, conflict.conflicts, name), "Force")) });
    if (holderButton) buttons.push(holderButton);
    buttons.push(forceButton);
    panel.replaceChildren(...conflictContent(conflict, buttons));
    panel.hidden = false;
    (holderButton ?? forceButton).focus();
    return true;
  }

  return {
    /** Entering the Leases view. */
    show() { render(); reload(); },
    render,
    /** Every stream event (after app.js's own handling). */
    onEvent(event) {
      const refresh = leaseRefresh(event);
      if (refresh.leases && state.view === "leases") reloadSoon();
    },
    workerLine, ticketSection, resetAssign, assignPaths, handleAssignError, conflictContent,
    eventText: event => leaseEventText(event, name),
  };
}
