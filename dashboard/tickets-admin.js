// Ticket admin in the dashboard (Goal 10): reassign or cancel a queued ticket, the "cancelled"
// status, the history and timeline text of those events, the "stopped (session released)" worker
// state and the session_released reason in History. The broker API: POST /api/tickets/:id/reassign {worker, force?} and
// POST /api/tickets/:id/cancel {reason}, each 200 with the ticket or 409 {error, conflicts?, suggestion?}
// (docs/leases.md). A cancelled ticket is acknowledged, has no result, and its lease is released with
// reason "cancelled". list_workers, /api/overview workers and the SSE presence worker carry state
// ("online" | "stopped" | "offline") and stopped_at; counts.cancelled_today counts today's cancels.
// app.js mounts this module through a few marked hooks ("g10 admin"); everything else lives here.
// Every broker value is text: the DOM is built with textContent only.

import { availabilityBadge } from "./logic.js";
import { followUpTarget, parseLeaseConflict } from "./leases.js";

// ------------------------------------------------------------------ pure helpers (tested)

/** Statuses after which a ticket no longer runs; "cancelled" is new in Goal 10. */
export const FINISHED_STATUSES = ["done", "failed", "cancelled"];
export const isFinished = status => FINISHED_STATUSES.includes(status);
/** Finished with a result to acknowledge (a cancelled ticket has none). */
export const needsAck = ticket => (ticket?.status === "done" || ticket?.status === "failed") && !ticket.acknowledged;

export const REASON_MAX = 500;

/** Which admin buttons the ticket detail shows: only a queued ticket can be reassigned or cancelled. */
export function ticketAdminActions(status) {
  const queued = status === "queued";
  return { reassign: queued, cancel: queued };
}

/** The reassign request body: {worker}, plus force: true only when forced. */
export function reassignBody(worker, force = false) {
  return { worker: String(worker ?? ""), ...(force === true ? { force: true } : {}) };
}

/** The cancel request body from the reason field: {body: {reason}} (trimmed, 1..500) or {error}. */
export function cancelBody(text) {
  const reason = String(text ?? "").trim();
  if (!reason) return { error: "Write why the ticket is cancelled." };
  if (reason.length > REASON_MAX) return { error: `Use at most ${REASON_MAX} characters (now ${reason.length}).` };
  return { body: { reason } };
}

/** A worker that stopped cleanly and released its session (and has not come back online). */
export const isStopped = worker => worker?.state === "stopped" && !worker.online;

const sinceClock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const sinceDay = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

/** "14:05" today, else "Dec 3, 14:05"; "" when the time is missing or invalid. */
export function sinceText(value, now = Date.now()) {
  const at = new Date(value ?? NaN);
  if (!value || !Number.isFinite(at.getTime())) return "";
  const today = new Date(now).toDateString() === at.toDateString();
  return today ? sinceClock.format(at) : `${sinceDay.format(at)}, ${sinceClock.format(at)}`;
}

export const STOPPED_LABEL = "Stopped (session released)";

/** The worker card's status for a stopped worker ("Stopped (session released) · since 14:05"), or null. */
export function stoppedText(worker, since = sinceText) {
  if (!isStopped(worker)) return null;
  const when = since(worker.stopped_at);
  return when ? `${STOPPED_LABEL} · since ${when}` : STOPPED_LABEL;
}

/** Why a worker cannot take the ticket, for the reassign picker. */
export function unavailableReason(entry) {
  if (isStopped(entry)) return STOPPED_LABEL;
  return entry?.reason || availabilityBadge(entry)?.label || (entry?.kind === "offline" ? "Offline" : "Unavailable");
}

/**
 * The reassign picker: every worker except the ticket's own, available ones first, each group in the
 * overview's order. [{id, available, reason}] (reason is null when available).
 */
export function reassignChoices(workers, current) {
  const list = (Array.isArray(workers) ? workers : []).filter(w => w && typeof w.id === "string" && w.id !== current)
    .map(w => {
      const available = w.available !== false && !isStopped(w);
      return { id: w.id, available, reason: available ? null : unavailableReason(w) };
    });
  return [...list.filter(c => c.available), ...list.filter(c => !c.available)];
}

/** The confirm text before a forced reassign. */
export function forceReassignText(ticket, worker, reason, name = id => id) {
  return `${ticket} goes to ${name(worker)}${reason ? ` (${reason})` : ""} even though the broker would refuse it. `
    + "The broker records the forced reassignment. Use this only on the operator's decision.";
}

/** The confirm text before cancelling. */
export function cancelConfirmText(ticket, worker, reason, name = id => id) {
  return `${ticket} will not run on ${name(worker)}, and its file lease is released. Reason: ${reason}`;
}

/**
 * A 409 from reassign or cancel, as what to show: {message, conflict (parseLeaseConflict or null),
 * unavailable (the worker is unavailable: offer Force), status (the ticket is no longer queued)}.
 * null for other errors.
 */
export function adminConflict(error) {
  if (error?.status !== 409) return null;
  const message = String(error?.data?.error ?? error?.message ?? "Conflict");
  const conflict = parseLeaseConflict(error);
  const status = /^ticket .+ is [a-z_]+;/.test(message);
  return { message, conflict, unavailable: !conflict && !status && /unavailable/i.test(message), status };
}

/** Who to offer "Reassign to <holder> instead": the follow-up target of a lease conflict, if not the chosen worker. */
export function reassignFollowUp(conflict, worker) {
  const holder = conflict ? followUpTarget(conflict.conflicts, conflict.suggestion) : null;
  return holder && holder !== worker ? holder : null;
}

/** The ticket from a 200: the broker answers with the bare ticket; {ticket} is accepted too. */
export const ticketOf = data => (data && typeof data === "object" && data.ticket && typeof data.ticket === "object" ? data.ticket : data);

/** History and timeline text for ticket_reassigned and ticket_cancelled, or null for other kinds. */
export function ticketEventText(event, name = id => id) {
  const d = event?.data ?? {};
  const ticket = d.ticket ?? event?.ticket_id ?? "?";
  const by = name(d.by ?? event?.actor ?? "?");
  if (event?.kind === "ticket_reassigned") {
    return `${by} reassigned ${ticket} from ${name(d.from ?? "?")} to ${name(d.to ?? "?")}${d.forced === true ? " (forced)" : ""}`;
  }
  if (event?.kind === "ticket_cancelled") {
    return `${by} cancelled ${ticket} (${name(d.worker ?? "?")}): ${d.reason ?? ""}`.replace(/: $/, "");
  }
  return null;
}

/**
 * History text for session_released, or null for other kinds. Since Goal 10 the event's reason
 * tells a clean stop ("stop": the worker shows Stopped) from a crash ("crash": the worker stays
 * offline). Older events have no reason and make no claim either way.
 */
export function releasedText(event, name = id => id) {
  if (event?.kind !== "session_released") return null;
  const d = event.data ?? {};
  const why = d.reason === "stop" ? " (clean stop)" : d.reason === "crash" ? " (crash, offline)" : "";
  const failed = Array.isArray(d.failed_tickets) && d.failed_tickets.length ? `; failed: ${d.failed_tickets.join(", ")}` : "";
  return `${name(d.actor ?? event.actor ?? "?")} released its session${why}${failed}`;
}

/**
 * History text for offline_grace (Goal 11), or null for other kinds: the notifier recorded that a
 * worker's startup grace was used for one outage, so a later start does not grant it again.
 * `when` formats the outage start (an ISO time); a missing or invalid time shows "?".
 */
export function offlineGraceText(event, name = id => id, when = value => value) {
  if (event?.kind !== "offline_grace") return null;
  const d = event.data ?? {};
  const since = typeof d.since === "string" && !Number.isNaN(Date.parse(d.since)) ? when(d.since) : "?";
  return `${name(d.actor ?? event.actor ?? "?")}: offline grace granted for the outage since ${since}`;
}

// ------------------------------------------------------------------ DOM

/**
 * ctx (from app.js): h, $, api, toast, confirmDialog, name, statusPill, fail, state, leasesUI,
 * reloadDetail(id), refresh() (overview and ticket list).
 */
export function createTicketsAdminUI(ctx) {
  const { h, $, api, toast, confirmDialog, name, fail, state, leasesUI } = ctx;
  /** The ticket an open dialog acts on, and whether a request is in flight. */
  const reassign = { ticket: null, busy: false, choices: [] };
  const cancel = { ticket: null, busy: false };

  async function afterChange(id) {
    try { await Promise.all([ctx.reloadDetail(id), ctx.refresh()]); } catch (error) { fail(error); }
  }

  // ---------------------------------------------------------------- reassign

  const choice = id => reassign.choices.find(c => c.id === id) ?? null;

  function fillWorkers(keep) {
    const select = $("reassign-worker");
    const force = $("reassign-force").checked;
    select.replaceChildren(
      h("option", { value: "", text: reassign.choices.length ? "Choose a worker" : "No other worker", disabled: true }),
      ...reassign.choices.map(c => h("option", { value: c.id, class: c.available ? undefined : "unavailable",
        disabled: !c.available && !force, text: c.available ? name(c.id) : `${name(c.id)} — ${c.reason}` })));
    const kept = choice(keep);
    const first = reassign.choices.find(c => c.available);
    select.value = kept && (kept.available || force) ? kept.id : first?.id ?? "";
    updateReassign();
  }

  function clearReassignConflict() {
    const panel = $("reassign-conflict");
    if (!panel.hidden) { panel.hidden = true; panel.replaceChildren(); }
  }

  function updateReassign() {
    const picked = choice($("reassign-worker").value);
    const force = $("reassign-force").checked;
    const reasonLine = $("reassign-reason");
    reasonLine.textContent = picked && !picked.available ? `${name(picked.id)}: ${picked.reason}`
      : !reassign.choices.some(c => c.available) && reassign.choices.length && !force ? "No worker is available. Check Force to choose an unavailable one." : "";
    $("reassign-worker").disabled = $("reassign-force").disabled = $("reassign-close").disabled = reassign.busy;
    $("reassign-submit").disabled = reassign.busy || !picked || (!picked.available && !force);
    $("reassign-submit").textContent = force ? "Reassign (forced)" : "Reassign";
  }

  function openReassign(ticket) {
    if (reassign.busy) { toast(`${reassign.ticket.id} is still being reassigned. Try again in a moment.`, "error"); return; }
    reassign.ticket = { id: ticket.id, worker: ticket.worker };
    reassign.choices = reassignChoices(state.overview?.workers ?? [], ticket.worker);
    $("reassign-title").textContent = `Reassign ${ticket.id}`;
    $("reassign-current").textContent = `Queued for ${name(ticket.worker)}. The new worker gets the same instructions and files.`;
    $("reassign-force").checked = false;
    $("reassign-error").textContent = "";
    clearReassignConflict();
    fillWorkers("");
    $("reassign-dialog").showModal();
    $("reassign-worker").focus();
  }

  /** Send the reassign; on a forced send ask first. worker overrides the picker ("Reassign to <holder> instead"). */
  async function sendReassign({ force = $("reassign-force").checked, worker = $("reassign-worker").value } = {}, buttons = []) {
    const ticket = reassign.ticket;
    if (!ticket || reassign.busy || !worker) return;
    if (force) {
      const picked = choice(worker);
      if (!await confirmDialog(`Force ${ticket.id} onto ${name(worker)}?`, forceReassignText(ticket.id, worker, picked?.reason, name), "Force")) return;
      if (reassign.busy || reassign.ticket !== ticket || !$("reassign-dialog").open) return;
    }
    $("reassign-error").textContent = "";
    reassign.busy = true;
    for (const button of buttons) button.disabled = true;
    updateReassign();
    try {
      const updated = ticketOf(await api(`/api/tickets/${encodeURIComponent(ticket.id)}/reassign`, { method: "POST", body: reassignBody(worker, force) }));
      reassign.busy = false;
      $("reassign-dialog").close();
      toast(`Reassigned ${ticket.id} to ${name(updated?.worker ?? worker)}${force ? " (forced)" : ""}`);
      await afterChange(ticket.id);
    } catch (error) {
      showReassignError(error, worker);
    } finally {
      reassign.busy = false;
      for (const button of buttons) button.disabled = false;
      if ($("reassign-dialog").open) updateReassign();
    }
  }

  /**
   * board: a waiting card dropped on a worker. The broker decides as for the dialog; when it refuses, the dialog
   * opens with its reason, and with Force or the lease's holder where those are possible.
   */
  async function reassignTo(ticket, worker) {
    if (reassign.busy || $("reassign-dialog").open) return;
    reassign.ticket = { id: ticket.id, worker: ticket.worker };
    reassign.choices = reassignChoices(state.overview?.workers ?? [], ticket.worker);
    reassign.busy = true;
    try {
      await api(`/api/tickets/${encodeURIComponent(ticket.id)}/reassign`, { method: "POST", body: reassignBody(worker, false) });
    } catch (error) {
      if (error?.status === 401) throw error; // signed out: no dialog over the sign-in page
      reassign.busy = false;
      openReassign(ticket);
      fillWorkers(worker);
      showReassignError(error, worker);
      return;
    } finally {
      reassign.busy = false;
    }
    toast(`Reassigned ${ticket.id} to ${name(worker)}`);
    await afterChange(ticket.id);
  }

  function showReassignError(error, worker) {
    const conflict = adminConflict(error);
    if (!conflict) { $("reassign-error").textContent = error?.message ?? "Request failed"; return; }
    if (conflict.status) {
      // The ticket moved on (claimed, finished or cancelled): show why and refresh the detail.
      $("reassign-error").textContent = conflict.message;
      afterChange(reassign.ticket.id);
      return;
    }
    if (conflict.unavailable) {
      const entry = choice(worker);
      if (entry) Object.assign(entry, { available: false, reason: conflict.message.replace(/^worker unavailable:\s*/i, "") || entry.reason });
      $("reassign-error").textContent = `${conflict.message}. Check Force to send it anyway.`;
      fillWorkers(worker);
      $("reassign-force").focus();
      return;
    }
    if (!conflict.conflict) { $("reassign-error").textContent = conflict.message; return; }
    // A lease conflict: the Goal 8 panel, with "Reassign to <holder> instead" and an audited Force.
    const buttons = [];
    const holder = reassignFollowUp(conflict.conflict, worker);
    const holderButton = holder && choice(holder) ? h("button", { class: "button small", type: "button", text: `Reassign to ${name(holder)} instead`,
      onClick: () => sendReassign({ force: false, worker: holder }, buttons) }) : null;
    const forceButton = h("button", { class: "button danger small", type: "button", text: "Force (audited)",
      onClick: () => sendReassign({ force: true, worker }, buttons) });
    if (holderButton) buttons.push(holderButton);
    buttons.push(forceButton);
    const panel = $("reassign-conflict");
    panel.replaceChildren(...leasesUI.conflictContent(conflict.conflict, buttons));
    panel.hidden = false;
    (holderButton ?? forceButton).focus();
  }

  $("reassign-worker").addEventListener("change", () => { $("reassign-error").textContent = ""; clearReassignConflict(); updateReassign(); });
  $("reassign-force").addEventListener("change", () => { clearReassignConflict(); fillWorkers($("reassign-worker").value); });
  $("reassign-close").addEventListener("click", () => $("reassign-dialog").close());
  $("reassign-dialog").addEventListener("cancel", event => { if (reassign.busy) event.preventDefault(); });
  $("reassign-form").addEventListener("submit", event => { event.preventDefault(); sendReassign(); });

  // ---------------------------------------------------------------- cancel

  function updateCancel() {
    const length = $("cancel-reason").value.trim().length;
    $("cancel-reason-count").textContent = `${length} / ${REASON_MAX}`;
    $("cancel-reason").disabled = $("cancel-close").disabled = cancel.busy;
    $("cancel-submit").disabled = cancel.busy || length === 0 || length > REASON_MAX;
  }

  function openCancel(ticket) {
    cancel.ticket = { id: ticket.id, worker: ticket.worker };
    $("cancel-title").textContent = `Cancel ${ticket.id}`;
    $("cancel-current").textContent = `Queued for ${name(ticket.worker)}. A cancelled ticket never runs; this cannot be undone.`;
    $("cancel-reason").value = "";
    delete $("cancel-reason").dataset.touched;
    $("cancel-error").textContent = "";
    updateCancel();
    $("cancel-dialog").showModal();
    $("cancel-reason").focus();
  }

  async function sendCancel() {
    const ticket = cancel.ticket;
    if (!ticket || cancel.busy) return;
    $("cancel-reason").dataset.touched = "1";
    const built = cancelBody($("cancel-reason").value);
    if (built.error) { $("cancel-error").textContent = built.error; $("cancel-reason").focus(); return; }
    if (!await confirmDialog(`Cancel ${ticket.id}?`, cancelConfirmText(ticket.id, ticket.worker, built.body.reason, name), "Cancel ticket")) return;
    if (cancel.busy || cancel.ticket !== ticket || !$("cancel-dialog").open) return;
    $("cancel-error").textContent = "";
    cancel.busy = true;
    updateCancel();
    try {
      await api(`/api/tickets/${encodeURIComponent(ticket.id)}/cancel`, { method: "POST", body: built.body });
      cancel.busy = false;
      $("cancel-dialog").close();
      toast(`Cancelled ${ticket.id}`);
      await afterChange(ticket.id);
    } catch (error) {
      const conflict = adminConflict(error);
      $("cancel-error").textContent = conflict?.message ?? error?.message ?? "Request failed";
      if (conflict?.status) afterChange(ticket.id);
    } finally {
      cancel.busy = false;
      if ($("cancel-dialog").open) updateCancel();
    }
  }

  $("cancel-reason").addEventListener("input", () => { $("cancel-error").textContent = ""; updateCancel(); });
  $("cancel-close").addEventListener("click", () => $("cancel-dialog").close());
  $("cancel-dialog").addEventListener("cancel", event => { if (cancel.busy) event.preventDefault(); });
  $("cancel-form").addEventListener("submit", event => { event.preventDefault(); sendCancel(); });

  // ---------------------------------------------------------------- hooks

  return {
    openReassign, reassignTo, // board
    /** The ticket detail's admin buttons: Reassign… and Cancel ticket… for a queued ticket, nothing otherwise. */
    detailButtons(ticket) {
      const actions = ticketAdminActions(ticket?.status);
      return [
        actions.reassign ? h("button", { class: "button small", type: "button", text: "Reassign…", dataset: { admin: "reassign" },
          onClick: () => openReassign(ticket) }) : null,
        actions.cancel ? h("button", { class: "button danger small", type: "button", text: "Cancel ticket…", dataset: { admin: "cancel" },
          onClick: () => openCancel(ticket) }) : null,
      ].filter(Boolean);
    },
    eventText: event => ticketEventText(event, name),
    releasedText: event => releasedText(event, name),
    offlineGraceText: (event, when) => offlineGraceText(event, name, when),
    stoppedText: worker => stoppedText(worker),
    /** A queued ticket changed elsewhere while its dialog is open: close the dialog (its buttons are gone). */
    onDetail(ticket) {
      for (const [dialog, open] of [["reassign-dialog", reassign], ["cancel-dialog", cancel]]) {
        if ($(dialog).open && open.ticket?.id === ticket?.id && !open.busy && ticket.status !== "queued") {
          $(dialog).close();
          toast(`${ticket.id} is ${ticket.status} now`, "error");
        }
      }
    },
  };
}
