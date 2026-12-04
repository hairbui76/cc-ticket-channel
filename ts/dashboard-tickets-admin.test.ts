// The dashboard's ticket admin (dashboard/tickets-admin.js, Goal 10): its pure helpers (the event
// text, the request bodies, the button visibility per status, the stopped-state text), and the hooks
// that mount it in app.js, index.html, leases.js, logic.js and the stylesheet. The mock server's
// routes are checked in ts/dashboard.test.ts; the integrator checks the pages in Chromium.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const read = (file: string) => readFileSync(join(root, "dashboard", file), "utf8");
// Plain browser modules without type declarations: loaded like ts/dashboard.test.ts loads logic.js.
const admin: any = await import(join(root, "dashboard", "tickets-admin.js"));
const { availabilityBadge }: any = await import(join(root, "dashboard", "logic.js"));
const { leaseRefresh }: any = await import(join(root, "dashboard", "leases.js"));
const {
  FINISHED_STATUSES, REASON_MAX, STOPPED_LABEL, adminConflict, cancelBody, cancelConfirmText, createTicketsAdminUI, forceReassignText,
  isFinished, isStopped, needsAck, reassignBody, reassignChoices, reassignFollowUp, releasedText, offlineGraceText, sinceText, stoppedText, ticketAdminActions,
  ticketEventText, ticketOf, unavailableReason,
} = admin;

const names: Record<string, string> = { operator: "Operator", master: "Coordinator" };
const name = (id: string) => names[id] ?? id;
const STATUSES = ["queued", "running", "done", "failed", "cancelled", "awaiting_ack", "", undefined, null];

describe("event text", () => {
  test("ticket_reassigned: <by> reassigned <ticket> from <from> to <to>, plus (forced)", () => {
    const event = (data: unknown, actor = "operator") => ({ kind: "ticket_reassigned", actor, ticket_id: "t-1", data });
    expect(ticketEventText(event({ ticket: "t-1", from: "worker1", to: "worker2", forced: false })))
      .toBe("operator reassigned t-1 from worker1 to worker2");
    expect(ticketEventText(event({ ticket: "t-1", from: "worker1", to: "worker2", forced: true })))
      .toBe("operator reassigned t-1 from worker1 to worker2 (forced)");
    // Display names; the actor is the one who reassigned (a "by" in the data wins); forced only when true.
    expect(ticketEventText(event({ ticket: "t-1", from: "master", to: "B", forced: "yes" }), name))
      .toBe("Operator reassigned t-1 from Coordinator to B");
    expect(ticketEventText(event({ ticket: "t-1", from: "a", to: "b", by: "master" }), name)).toBe("Coordinator reassigned t-1 from a to b");
    // Missing data: the event's ticket_id and "?" rather than "undefined".
    expect(ticketEventText(event(null))).toBe("operator reassigned t-1 from ? to ?");
  });

  test("ticket_cancelled: <by> cancelled <ticket> (<worker>): <reason>", () => {
    const event = (data: unknown, actor = "master") => ({ kind: "ticket_cancelled", actor, ticket_id: "t-2", data });
    expect(ticketEventText(event({ ticket: "t-2", worker: "worker1", reason: "Duplicate of t-1", by: "operator" }), name))
      .toBe("Operator cancelled t-2 (worker1): Duplicate of t-1");
    expect(ticketEventText(event({ ticket: "t-2", worker: "master", reason: "Not needed" }), name))
      .toBe("Coordinator cancelled t-2 (Coordinator): Not needed");
    expect(ticketEventText(event({ worker: "w" }))).toBe("master cancelled t-2 (w)");
    expect(ticketEventText(event(undefined))).toBe("master cancelled t-2 (?)");
  });

  test("session_released names the reason: a clean stop, or a crash that leaves the worker offline", () => {
    const event = (data: unknown) => ({ kind: "session_released", actor: "worker2-codex", ticket_id: null, data });
    expect(releasedText(event({ actor: "worker2-codex", failed_tickets: [], reason: "stop" })))
      .toBe("worker2-codex released its session (clean stop)");
    expect(releasedText(event({ actor: "master", failed_tickets: ["t-1", "t-2"], reason: "crash" }), name))
      .toBe("Coordinator released its session (crash, offline); failed: t-1, t-2");
    // Before Goal 10 the event had no reason: no claim either way.
    expect(releasedText(event({ actor: "worker2-codex", failed_tickets: [] }))).toBe("worker2-codex released its session");
    expect(releasedText(event({ reason: "other" }))).toBe("worker2-codex released its session");
    expect(releasedText(event(null))).toBe("worker2-codex released its session");
    expect(releasedText({ kind: "session_reset", data: {} })).toBeNull();
  });

  test("offline_grace (Goal 11) reads as text, not raw JSON: <actor>: offline grace granted for the outage since <time>", () => {
    const event = (data: unknown, actor = "master") => ({ kind: "offline_grace", actor, ticket_id: null, data });
    const since = "2026-12-04T10:15:00.000Z";
    expect(offlineGraceText(event({ actor: "master", since, seen: true }), name))
      .toBe(`Coordinator: offline grace granted for the outage since ${since}`);
    // The page passes its own time formatter (app.js: absolute).
    expect(offlineGraceText(event({ actor: "worker2-codex", since, seen: false }), name, (v: string) => `<${new Date(v).toISOString()}>`))
      .toBe(`worker2-codex: offline grace granted for the outage since <${since}>`);
    // The event's own actor stands in for a missing data.actor; a missing or bad time shows "?".
    expect(offlineGraceText(event({ since }, "worker1-claude"))).toBe(`worker1-claude: offline grace granted for the outage since ${since}`);
    expect(offlineGraceText(event({ actor: "w", since: "not a time" }))).toBe("w: offline grace granted for the outage since ?");
    expect(offlineGraceText(event(null, "w"))).toBe("w: offline grace granted for the outage since ?");
    expect(offlineGraceText(event({ actor: "w", since, seen: true }))).not.toContain("{");
    expect(offlineGraceText({ kind: "session_released", data: {} })).toBeNull();
  });

  test("other kinds are left to the caller", () => {
    for (const kind of ["assigned", "finished", "lease_forced", "stop", undefined]) expect(ticketEventText({ kind, data: {} })).toBeNull();
    expect(ticketEventText(null)).toBeNull();
  });
});

describe("request bodies", () => {
  test("reassign: {worker}, force: true only when forced", () => {
    expect(reassignBody("worker2")).toEqual({ worker: "worker2" });
    expect(reassignBody("worker2", false)).toEqual({ worker: "worker2" });
    expect(reassignBody("worker2", true)).toEqual({ worker: "worker2", force: true });
    expect(reassignBody("worker2", "true")).toEqual({ worker: "worker2" });
  });

  test("cancel: a trimmed reason of 1..500 characters, else an error and no body", () => {
    expect(REASON_MAX).toBe(500);
    expect(cancelBody("  Duplicate of t-1\n")).toEqual({ body: { reason: "Duplicate of t-1" } });
    expect(cancelBody("x".repeat(500))).toEqual({ body: { reason: "x".repeat(500) } });
    expect(cancelBody(` ${"x".repeat(500)} `)).toEqual({ body: { reason: "x".repeat(500) } });
    for (const text of ["", "   \n", undefined, null]) expect(cancelBody(text)).toEqual({ error: "Write why the ticket is cancelled." });
    expect(cancelBody("x".repeat(501))).toEqual({ error: "Use at most 500 characters (now 501)." });
  });

  test("the 200 body: {ticket}, or a bare ticket", () => {
    expect(ticketOf({ ticket: { id: "t" } })).toEqual({ id: "t" });
    expect(ticketOf({ id: "t", worker: "w" })).toEqual({ id: "t", worker: "w" });
    expect(ticketOf(null)).toBeNull();
  });
});

describe("button visibility per status", () => {
  test("only a queued ticket gets Reassign… and Cancel ticket…", () => {
    for (const status of STATUSES) {
      const queued = status === "queued";
      expect({ status, ...ticketAdminActions(status) }).toEqual({ status, reassign: queued, cancel: queued });
    }
  });

  test("detailButtons renders them for queued only; a running ticket keeps Stop (in Chat), no admin button", () => {
    // A minimal DOM: h returns plain records, $ returns elements that take listeners.
    const h = (tag: string, props: any = {}) => ({ tag, ...props });
    const element = () => ({ addEventListener() {}, dataset: {} });
    const ui = createTicketsAdminUI({ h, $: element, api: async () => ({}), toast() {}, confirmDialog: async () => false, name, fail() {},
      state: { overview: { workers: [] } }, leasesUI: { conflictContent: () => [] }, reloadDetail: async () => {}, refresh: async () => {} });
    for (const status of STATUSES) {
      const buttons = ui.detailButtons({ id: "t", worker: "w", status });
      expect({ status, buttons: buttons.map((b: any) => b.text) }).toEqual({ status, buttons: status === "queued" ? ["Reassign…", "Cancel ticket…"] : [] });
    }
    const [reassign, cancel] = ui.detailButtons({ id: "t", worker: "w", status: "queued" });
    expect([reassign.class, cancel.class]).toEqual(["button small", "button danger small"]);
    expect([reassign.dataset, cancel.dataset]).toEqual([{ admin: "reassign" }, { admin: "cancel" }]);
  });

  test("cancelled is finished, needs no ack, and counts as finished like done and failed", () => {
    expect(FINISHED_STATUSES).toEqual(["done", "failed", "cancelled"]);
    for (const status of STATUSES) expect([status, isFinished(status)]).toEqual([status, ["done", "failed", "cancelled"].includes(status as string)]);
    expect(needsAck({ status: "done", acknowledged: 0 })).toBe(true);
    expect(needsAck({ status: "failed", acknowledged: 0 })).toBe(true);
    expect(needsAck({ status: "done", acknowledged: 1 })).toBe(false);
    expect(needsAck({ status: "cancelled", acknowledged: 0 })).toBe(false);
    expect(needsAck({ status: "queued", acknowledged: 0 })).toBe(false);
  });
});

describe("stopped worker", () => {
  const at = "2026-12-04T13:05:00.000Z";
  test("Stopped (session released) · since <time>; offline and online workers get null", () => {
    const since = (value: string) => (value === at ? "14:05" : "");
    expect(STOPPED_LABEL).toBe("Stopped (session released)");
    expect(stoppedText({ state: "stopped", online: false, stopped_at: at }, since)).toBe("Stopped (session released) · since 14:05");
    expect(stoppedText({ state: "stopped", online: false, stopped_at: null }, since)).toBe("Stopped (session released)");
    // Offline stays as today; a stopped worker that came back online (a presence push) is online.
    expect(stoppedText({ state: "offline", online: false, stopped_at: null }, since)).toBeNull();
    expect(stoppedText({ state: "stopped", online: true, stopped_at: at }, since)).toBeNull();
    expect(stoppedText({ online: false }, since)).toBeNull();
    expect(stoppedText(undefined, since)).toBeNull();
    expect(isStopped({ state: "stopped", online: false })).toBe(true);
  });

  test("since: a clock time today, the date before; nothing for a missing time", () => {
    const now = Date.parse("2026-12-04T18:00:00");
    expect(sinceText("2026-12-04T14:05:00", now)).toMatch(/^14[:.]05$/);
    expect(sinceText("2026-12-03T09:30:00", now)).toMatch(/3.*09[:.]30$/);
    expect(sinceText("2026-12-03T09:30:00", now)).toContain(", ");
    for (const value of [null, undefined, "", "not a date"]) expect(sinceText(value, now)).toBe("");
  });

  test("no red badge for a stopped worker; the reassign picker names it", () => {
    const stopped = { id: "w2", state: "stopped", online: false, available: false, kind: "offline", reason: "Session released" };
    expect(availabilityBadge(stopped)).toBeNull();
    // Even if the broker gives it a kind the badge does not know (which would be the red "Unavailable").
    expect(availabilityBadge({ ...stopped, kind: "stopped" })).toBeNull();
    expect(availabilityBadge({ available: false, kind: "stopped" })).toMatchObject({ status: "critical" });
    expect(unavailableReason(stopped)).toBe("Stopped (session released)");
    expect(unavailableReason({ available: false, kind: "offline", reason: "Offline" })).toBe("Offline");
    expect(unavailableReason({ available: false, kind: "credits", reason: null })).toBe("Unavailable: out of credits");
    expect(unavailableReason({ available: false, kind: "offline" })).toBe("Offline");
  });
});

describe("reassign picker and 409s", () => {
  test("every worker but the ticket's own, available ones first in overview order, unavailable ones with their reason", () => {
    const workers = [
      { id: "a", available: false, kind: "quota", reason: "Quota reached (5 hours)" },
      { id: "b", available: true },
      { id: "current", available: true },
      { id: "c", state: "stopped", online: false, available: false, kind: "offline", reason: "Offline" },
      { id: "d" },
      null,
    ];
    expect(reassignChoices(workers, "current")).toEqual([
      { id: "b", available: true, reason: null },
      { id: "d", available: true, reason: null },
      { id: "a", available: false, reason: "Quota reached (5 hours)" },
      { id: "c", available: false, reason: "Stopped (session released)" },
    ]);
    expect(reassignChoices(undefined, "x")).toEqual([]);
  });

  test("adminConflict: a lease conflict, an unavailable worker, or a ticket that is no longer queued", () => {
    const conflicts = [{ actor: "C", ticket: "ssl-renew", paths: ["deploy/**"], status: "running" }];
    const lease = adminConflict({ status: 409, message: "paths leased by C (ssl-renew)",
      data: { error: "paths leased by C (ssl-renew)", conflicts, suggestion: "assign to C as a follow-up (it has 0 waiting)" } });
    expect(lease).toMatchObject({ message: "paths leased by C (ssl-renew)", unavailable: false, status: false,
      conflict: { holder: "C", conflicts, suggestion: "assign to C as a follow-up (it has 0 waiting)" } });
    expect(reassignFollowUp(lease.conflict, "worker1")).toBe("C");
    expect(reassignFollowUp(lease.conflict, "C")).toBeNull();
    expect(reassignFollowUp(null, "C")).toBeNull();
    const split = adminConflict({ status: 409, data: { error: "paths leased", conflicts, suggestion: "split the ticket by files" } });
    expect(reassignFollowUp(split.conflict, "worker1")).toBeNull();
    expect(adminConflict({ status: 409, message: "worker unavailable: Out of credits", data: { error: "worker unavailable: Out of credits" } }))
      .toEqual({ message: "worker unavailable: Out of credits", conflict: null, unavailable: true, status: false });
    expect(adminConflict({ status: 409, data: { error: "ticket t is running; use Stop for a running ticket" } }))
      .toEqual({ message: "ticket t is running; use Stop for a running ticket", conflict: null, unavailable: false, status: true });
    expect(adminConflict({ status: 409, data: { error: "ticket t is already assigned to w" } }))
      .toEqual({ message: "ticket t is already assigned to w", conflict: null, unavailable: false, status: false });
    expect(adminConflict({ status: 400, message: "Unknown worker" })).toBeNull();
    expect(adminConflict(null)).toBeNull();
  });

  test("the confirm texts name the ticket, the worker and the reason", () => {
    expect(forceReassignText("t-1", "master", "Quota reached", name))
      .toBe("t-1 goes to Coordinator (Quota reached) even though the broker would refuse it. The broker records the forced reassignment. Use this only on the operator's decision.");
    expect(forceReassignText("t-1", "w", null)).toMatch(/^t-1 goes to w even though/);
    expect(cancelConfirmText("t-1", "master", "Duplicate", name))
      .toBe("t-1 will not run on Coordinator, and its file lease is released. Reason: Duplicate");
  });
});

describe("hooks", () => {
  const app = read("app.js");
  const index = read("index.html");
  const source = read("tickets-admin.js");
  const css = read("tickets-admin.css");

  test("app.js mounts tickets-admin.js at marked hooks", () => {
    for (const hook of [
      'import { createTicketsAdminUI, isFinished, needsAck } from "./tickets-admin.js"; // g10 admin',
      '{ value: "cancelled", label: "Cancelled", count: c => c.cancelled_today, suffix: " today" }, // g10 admin',
      "const adminUI = createTicketsAdminUI({",
      "adminUI.onDetail(detail.ticket); // g10 admin",
      "?? leasesUI.eventText(event) ?? adminUI.eventText(event) ??",
      "const finished = isFinished(ticket.status); // g10 admin",
      "needsAck(ticket) ? h(\"button\"",
      "...adminUI.detailButtons(ticket), // g10 admin",
      'case "ticket_reassigned": case "ticket_cancelled": return adminUI.eventText(event); // g10 admin',
      'case "session_released": return adminUI.releasedText(event); // g10 admin',
      'case "offline_grace": return adminUI.offlineGraceText(event, absolute); // g11 notifier',
      "const status = adminUI.stoppedText(worker) ?? presenceText(worker, relative); // g10 admin",
    ]) expect(app).toContain(hook);
    // The ticket detail still never renders a literal null: the admin buttons are spread, never null.
    expect(source).toContain("].filter(Boolean);");
  });

  test("index.html: the stylesheet, the history kinds and both dialogs with every element the module looks up", () => {
    expect(index).toContain('<link rel="stylesheet" href="tickets-admin.css"><!-- g10 admin -->');
    expect(index).toContain("<option>ticket_reassigned</option><option>ticket_cancelled</option><!-- g10 admin -->");
    // session_released carries the release reason (clean stop or crash): the operator can filter to it.
    expect(index).toContain("<option>session_reset</option><option>session_released</option><option>session_rejected</option>");
    // Goal 11: the notifier's recorded startup grace, readable in History and filterable.
    expect(index).toContain("<option>offline_grace</option><!-- g11 notifier -->");
    const ids = new Set([...index.matchAll(/\sid="([^"]+)"/g)].map(match => match[1]));
    const used = new Set([...source.matchAll(/\$\("([^"]+)"\)/g)].map(match => match[1]));
    expect(used.size).toBeGreaterThan(10);
    for (const id of used) expect(ids.has(id) ? id : `missing #${id}`).toBe(id);
    expect(index).toMatch(/<textarea id="cancel-reason"[^>]*maxlength="500" required/);
    expect(index).toContain('<label class="ticket-override"><input id="reassign-force" type="checkbox"');
  });

  test("the module calls only the two Goal 10 endpoints, builds text with textContent, and loads from the same origin", () => {
    const paths = new Set([...source.matchAll(/[`"](\/api\/[^`"]*)/g)].map(match => match[1]));
    expect([...paths].sort()).toEqual(["/api/tickets/${encodeURIComponent(ticket.id)}/cancel", "/api/tickets/${encodeURIComponent(ticket.id)}/reassign"]);
    expect(source).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function|https?:\/\//);
    expect([...source.matchAll(/^import [^;]* from "\.\/([^"]+)";/gm)].map(match => match[1])).toEqual(["logic.js", "leases.js"]);
    expect(css).not.toMatch(/@import|url\(|https?:\/\//);
  });

  test("leases.js shares its conflict panel and refreshes leases on the new events", () => {
    const leases = read("leases.js");
    expect(leases).toContain("panel.replaceChildren(...conflictContent(conflict, buttons));");
    expect(leases).toContain("handleAssignError, conflictContent,");
    expect(source).toContain("leasesUI.conflictContent(conflict.conflict, buttons)");
    for (const kind of ["ticket_reassigned", "ticket_cancelled"]) {
      expect(leaseRefresh({ kind, ticket_id: "t" })).toEqual({ leases: true, overview: true, ticket: "t" });
    }
  });

  test("CSS: cancelled is muted (not the failed red); a stopped worker is muted; no change to the card grid", () => {
    expect(css).toContain('.pill[data-status="cancelled"] { background: var(--idle-soft); color: var(--idle); }');
    expect(css).toContain('.worker-card[data-state="stopped"] .facts dd:first-of-type { color: var(--ink-2);');
    expect(css).not.toMatch(/(cancelled|stopped)[^}]*--danger/);
    expect(css).not.toMatch(/grid-row|grid-template-rows|\.cards\b/);
  });
});
