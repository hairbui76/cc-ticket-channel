// The dashboard's file-lease UI (dashboard/leases.js): its pure helpers, the hooks that mount it in
// app.js, index.html and logic.js, and the mock server's lease routes (dashboard/dev/mock-server.mjs).
// No browser: the integrator checks the pages in Chromium.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
const root = join(import.meta.dir, "..");
// Plain browser modules without type declarations: loaded like ts/dashboard.test.ts loads logic.js.
const leasesModule: any = await import(join(root, "dashboard", "leases.js"));
const { dashboardSection }: any = await import(join(root, "dashboard", "logic.js"));
const {
  CONFLICT_FIELDS, createDebounce, createFailureNotice, filterLeases, followUpTarget, forceConfirmText, leaseAge, leaseEventText,
  leaseRefresh, leaseStateText, parseLeaseConflict, parsePathsField, pillStatus, resendBody,
  pathsErrorText, releaseConfirmText, workerLeaseSummary,
} = leasesModule;
const read = (file: string) => readFileSync(join(root, "dashboard", file), "utf8");

describe("leases.js helpers", () => {
  test("parsePathsField: one glob per line; blanks and duplicates dropped; the broker's refusals caught early", () => {
    expect(parsePathsField("")).toEqual({ paths: null, error: null });
    expect(parsePathsField("  \n\n")).toEqual({ paths: null, error: null });
    expect(parsePathsField(" ts/core.ts \ndashboard/\n\nts/core.ts\r\n**/x.ts")).toEqual({ paths: ["ts/core.ts", "dashboard/", "**/x.ts"], error: null });
    expect(parsePathsField(Array.from({ length: 50 }, (_, i) => `f${i}`).join("\n")).paths).toHaveLength(50);
    const refused: [string, RegExp][] = [
      [Array.from({ length: 51 }, (_, i) => `f${i}`).join("\n"), /at most 50 paths/],
      ["x".repeat(201), /^Line 1 \(x+…\): use at most 200 characters\.$/],
      ["ok\n/etc/passwd", /^Line 2 \(\/etc\/passwd\): use a path relative to the repository/],
      ["a\\b", /use \/ between folders/],
      ["../up", /"\.\." is not allowed/],
      ["a/../b", /"\.\." is not allowed/],
      ["a//b", /empty folder/],
    ];
    for (const [text, message] of refused) {
      const result = parsePathsField(text);
      expect({ text: text.slice(0, 30), paths: result.paths }).toEqual({ text: text.slice(0, 30), paths: null });
      expect(result.error).toMatch(message);
    }
  });

  test("parseLeaseConflict reads the 409 body; other errors are not conflicts", () => {
    const data = { error: "paths leased by B (t-12)", suggestion: "assign to B as a follow-up (it has 1 waiting)",
      conflicts: [{ actor: "B", ticket: "t-12", paths: ["ts/**"], status: "running" }, { bogus: true }] };
    expect(parseLeaseConflict({ status: 409, message: data.error, data })).toEqual({ message: "paths leased by B (t-12)",
      conflicts: [{ actor: "B", ticket: "t-12", paths: ["ts/**"], status: "running" }], suggestion: data.suggestion, holder: "B" });
    const split = { ...data, suggestion: "split the ticket by files, or use a wip branch and a merge ticket" };
    expect(parseLeaseConflict({ status: 409, message: "", data: split })!.holder).toBeNull();
    expect(parseLeaseConflict({ status: 409, message: "worker unavailable: offline", data: { error: "worker unavailable: offline" } })).toBeNull();
    expect(parseLeaseConflict({ status: 400, message: "x", data })).toBeNull();
    expect(parseLeaseConflict({ status: 409, message: "x" })).toBeNull();
    // The holder comes from the structured conflicts, not from the suggestion text.
    const spoofed = { ...data, suggestion: "assign to evil as a follow-up (it has 0 waiting)" };
    expect(parseLeaseConflict({ status: 409, message: "", data: spoofed })!.holder).toBe("B");
  });

  test("pathsErrorText: only the broker's paths 400s go next to the field", () => {
    expect(pathsErrorText({ status: 400, message: "Invalid paths[1]: \"..\" is not allowed" })).toBe("Invalid paths[1]: \"..\" is not allowed");
    expect(pathsErrorText({ status: 400, message: "paths must be a list of 1..50 globs" })).toBe("paths must be a list of 1..50 globs");
    expect(pathsErrorText({ status: 400, message: "Unknown worker ID" })).toBeNull();
    expect(pathsErrorText({ status: 409, message: "Invalid paths[0]: x" })).toBeNull();
  });

  test("leaseRefresh: lease_forced, lease_released, assigned and acked refresh the view and the worker cards", () => {
    for (const kind of ["lease_forced", "lease_released", "assigned", "acked"]) {
      expect(leaseRefresh({ kind, ticket_id: "t1" })).toEqual({ leases: true, overview: true, ticket: "t1" });
    }
    for (const kind of ["claimed", "finished", "message", "presence", "stop"]) {
      expect(leaseRefresh({ kind, ticket_id: "t1" })).toEqual({ leases: false, overview: false, ticket: null });
    }
  });

  test("event and state text", () => {
    const name = (id: string) => id === "A" ? "master" : id;
    expect(leaseEventText({ kind: "lease_forced", actor: "operator", ticket_id: "t2",
      data: { ticket: "t2", worker: "C", conflicts: [{ actor: "B", ticket: "t1", paths: ["ts/**"], status: "queued" },
        { actor: "D", ticket: "t9", paths: ["x"], status: "done" }] } }, name))
      .toBe("C: forced past B's lease on t1, D's lease on t9");
    expect(leaseEventText({ kind: "lease_released", actor: "A", ticket_id: "t1", data: { ticket: "t1", worker: "B", reason: "released" } }, name))
      .toBe("Lease of t1 released by master");
    expect(leaseEventText({ kind: "assigned", data: {} })).toBeNull();
    const when = (v: string) => `@${v}`;
    expect(leaseStateText({ active: true }, name, when)).toBe("active");
    expect(leaseStateText({ active: false, reason: "acked", released_at: "T" }, name, when)).toBe("released (acked) at @T");
    expect(leaseStateText({ active: false, reason: "released", released_by: "operator", released_at: "T" }, name, when))
      .toBe("released by operator at @T");
    expect(leaseStateText({ active: false, reason: "released", released_by: "A", released_at: "T" }, name, when)).toBe("released by master at @T");
    expect(leaseStateText({ active: false, reason: "cancelled", released_by: "operator", released_at: "T" }, name, when)).toBe("released (ticket cancelled) at @T");
    expect(leaseStateText({ active: false, reason: null, released_at: null }, name, when)).toBe("inactive (ticket acknowledged)");
    expect(leaseStateText(null)).toBeNull();
  });

  test("worker summary, filter, confirm text and age", () => {
    expect(workerLeaseSummary({ leases: [{ ticket: "t1", paths: ["ts/**", "a.md"], status: "running" }], queue_depth: 2 }))
      .toEqual({ count: 1, queue: 2, text: "Leases: 1 · queue 2", title: "t1: ts/**, a.md" });
    expect(workerLeaseSummary({})).toEqual({ count: 0, queue: 0, text: "Leases: 0 · queue 0", title: "No active leases" });
    const leases = [{ ticket: "t1", actor: "B" }, { ticket: "t2", actor: "C" }, { ticket: "t3", actor: "B" }];
    expect(filterLeases(leases, "B").map((l: any) => l.ticket)).toEqual(["t1", "t3"]);
    expect(filterLeases(leases).map((l: any) => l.ticket)).toEqual(["t1", "t2", "t3"]);
    expect(filterLeases(undefined)).toEqual([]);
    expect(releaseConfirmText("t1", ["ts/**", "a.md"])).toBe("ts/**, a.md become free for other workers. Ticket t1 itself is not changed.");
    const now = Date.parse("2026-12-04T12:00:00Z");
    expect([leaseAge("2026-12-04T11:59:30Z", now), leaseAge("2026-12-04T11:55:00Z", now), leaseAge("2026-12-04T09:00:00Z", now),
      leaseAge("2026-12-01T12:00:00Z", now), leaseAge(null, now)]).toEqual(["just now", "5 min", "3 h", "3 d", "—"]);
  });
});

describe("hooks in the existing files", () => {
  test("index.html: stylesheet, nav item, view, history kinds and the assign form fields", () => {
    const html = read("index.html");
    for (const part of ['<link rel="stylesheet" href="leases.css">', '<a href="#leases" data-tab="leases">Leases</a>',
      '<section id="view-leases"', '<div id="leases-root"></div>', "<option>lease_forced</option><option>lease_released</option>",
      'id="ticket-paths"', 'id="ticket-paths-error"', 'id="ticket-lease-conflict"']) expect(html).toContain(part);
  });
  test("app.js mounts leases.js at each hook; logic.js knows the section", () => {
    const app = read("app.js");
    expect(app).toContain('import { createLeasesUI } from "./leases.js";');
    for (const hook of ["leasesUI.onEvent(event)", "leasesUI.show()", "leasesUI.render()", "leasesUI.workerLine(id, worker)",
      "leasesUI.ticketSection(ticket)", "leasesUI.eventText(event)", "leasesUI.resetAssign()", "leasesUI.assignPaths()",
      "leasesUI.handleAssignError(caught", "{ data }"]) expect(app).toContain(hook);
    expect(dashboardSection("#leases")).toEqual({ id: "leases", label: "Leases" });
    // Every element leases.js looks up exists in index.html (or is one it creates).
    const html = read("index.html");
    const ids = [...read("leases.js").matchAll(/\$\("([a-z0-9-]+)"\)/g)].map(m => m[1]);
    const created = ["leases-worker"];
    for (const id of new Set(ids)) if (!created.includes(id)) expect({ id, found: html.includes(`id="${id}"`) }).toEqual({ id, found: true });
    // No inline style or script, as the CSP requires.
    expect(read("leases.js")).not.toMatch(/innerHTML|style=|\.style\./);
  });
});

describe("mock server leases", () => {
  const PASSWORD = "lease-test-password";
  let base = "";
  let cookie = "";
  let server: ReturnType<typeof Bun.spawn> | undefined;
  beforeAll(async () => {
    server = Bun.spawn(["bun", "dashboard/dev/mock-server.mjs", "--port", "0", "--admin", "owner", "--password", PASSWORD, "--no-simulate"],
      { cwd: root, env: { ...process.env, MOCK_COORDINATOR: "master", TICKET_COORDINATOR_LABEL: "", MOCK_TELEGRAM_FILE: "" }, stdout: "pipe", stderr: "inherit" });
    const reader = (server.stdout as ReadableStream<Uint8Array>).getReader();
    let text = "";
    while (!text.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) throw new Error("Mock server exited");
      text += new TextDecoder().decode(value);
    }
    reader.releaseLock();
    base = text.match(/Listening on (http:\/\/[^/]+)\//)![1];
    const signIn = await fetch(base + "/api/session", { method: "POST", headers: { "content-type": "application/json", "X-Ticket-Dashboard": "1" },
      body: JSON.stringify({ id: "owner", password: PASSWORD }) });
    cookie = signIn.headers.get("set-cookie")!.split(";")[0];
  });
  afterAll(async () => { server?.kill(); await server?.exited; });
  const call = async (path: string, method = "GET", body?: unknown) => {
    const response = await fetch(base + path, { method, headers: { cookie, ...(method === "GET" ? {} : { "X-Ticket-Dashboard": "1" }),
      ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json() as any };
  };

  test("the docs/leases.md shapes: /api/leases, 409 and 400 on assign, forced, release, detail and overview", async () => {
    const leases = (await call("/api/leases")).data.leases;
    expect(leases.length).toBeGreaterThanOrEqual(4);
    expect(Object.keys(leases[0]).sort()).toEqual(["actor", "created_at", "paths", "status", "ticket"]);
    const held = leases.find((l: any) => l.ticket === "dashboard-ui");
    expect(held).toMatchObject({ actor: "B", paths: ["dashboard/**"], status: "running" });
    const conflict = await call("/api/tickets", "POST", { id: "lt-1", worker: "C", body: "x", paths: ["dashboard/app.js"] });
    expect(conflict.status).toBe(409);
    expect(parseLeaseConflict({ status: 409, message: conflict.data.error, data: conflict.data })).toMatchObject({
      message: "paths leased by B (dashboard-ui)", holder: "B", conflicts: [{ actor: "B", ticket: "dashboard-ui", paths: ["dashboard/**"] }] });
    const bad = await call("/api/tickets", "POST", { id: "lt-2", worker: "C", body: "x", paths: ["../x"] });
    expect(pathsErrorText({ status: bad.status, message: bad.data.error })).toBe('Invalid paths[0]: ".." is not allowed');
    const forced = await call("/api/tickets", "POST", { id: "lt-3", worker: "C", body: "x", paths: ["dashboard/"], force: true });
    expect(forced.data.paths).toEqual(["dashboard/**"]);
    const detail = (await call("/api/tickets/lt-3")).data;
    expect(detail.ticket.lease).toMatchObject({ active: true, paths: ["dashboard/**"], reason: null });
    expect(detail.events.map((e: any) => e.kind)).toEqual(["assigned", "lease_forced"]);
    expect(leaseEventText(detail.events[1])).toBe("C: forced past B's lease on dashboard-ui");
    const released = await call("/api/tickets/lt-3/release-lease", "POST");
    expect(released.data).toMatchObject({ id: "lt-3", released: true, lease: { active: false, released_by: "operator", reason: "released" } });
    expect((await call("/api/tickets/lt-3/release-lease", "POST")).data.released).toBe(false);
    expect((await call("/api/tickets/missing/release-lease", "POST")).status).toBe(404);
    expect((await call("/api/tickets/lt-3/release-lease", "POST").then(() => fetch(base + "/api/tickets/lt-3/release-lease",
      { method: "POST", headers: { cookie } }))).status).toBe(403);
    const workers = (await call("/api/overview")).data.workers;
    const c = workers.find((w: any) => w.id === "C");
    expect(Array.isArray(c.leases) && typeof c.queue_depth === "number").toBe(true);
    expect(workerLeaseSummary(c).text).toMatch(/^Leases: \d+ · queue \d+$/);
  });
});


describe("security review fixes (g8-int-b)", () => {
  const follow = "assign to B as a follow-up (it has 1 waiting)";
  const split = "split the ticket by files, or use a wip branch and a merge ticket";
  const c = (actor: string, ticket = "t1") => ({ actor, ticket, paths: ["ts/**"], status: "queued" });

  test("2. followUpTarget: one actor across every conflict, and the follow-up wording; conflicts[0].actor", () => {
    expect(followUpTarget([c("B"), c("B", "t2")], follow)).toBe("B");
    expect(followUpTarget([c("B"), c("C", "t2")], follow)).toBeNull();
    expect(followUpTarget([c("B")], split)).toBeNull();
    expect(followUpTarget([c("B")], "assign to C as a follow-up (it has 0 waiting)")).toBe("B");
    expect(followUpTarget([], follow)).toBeNull();
    expect(followUpTarget([null, c("B")], follow)).toBe("B");
    expect(followUpTarget(undefined, follow)).toBeNull();
  });

  test("1. resendBody uses the form as it is now; the force confirm names the worker actually sent; edits clear the panel", () => {
    const form = { id: " t9 ", worker: "C", body: "new body", pathsText: "src/a.ts\nsrc/b/" };
    expect(resendBody(form)).toEqual({ body: { id: "t9", worker: "C", body: "new body", paths: ["src/a.ts", "src/b/"] } });
    expect(resendBody(form, { worker: "B" }).body).toMatchObject({ worker: "B", body: "new body", paths: ["src/a.ts", "src/b/"] });
    expect(resendBody(form, { force: true }).body).toEqual({ id: "t9", worker: "C", body: "new body", paths: ["src/a.ts", "src/b/"], force: true });
    expect(resendBody({ ...form, pathsText: "" }).body).not.toHaveProperty("paths");
    expect(resendBody({ ...form, pathsText: "../x" }).error).toMatch(/"\.\." is not allowed/);
    const name = (id: string) => id === "D" ? "Dee" : id;
    expect(forceConfirmText("D", [c("B"), c("B", "t2")], name)).toStartWith("Dee gets files that B still holds.");
    expect(forceConfirmText("C", [c("B"), c("E")], name)).toStartWith("C gets files that B, E still hold.");
    expect(forceConfirmText("C", [null], name)).toStartWith("C gets files that another worker still hold.");
    // Every field whose edit makes the request stale exists in the form and is watched.
    const html = read("index.html");
    expect(CONFLICT_FIELDS).toEqual(["ticket-id", "ticket-assignee", "ticket-body", "ticket-paths"]);
    for (const id of CONFLICT_FIELDS) expect(html).toContain(`id="${id}"`);
    const js = read("leases.js");
    expect(js).toContain('$(id)?.addEventListener("input", clearConflict)');
    expect(js).not.toContain("pending");
    // 3. The resend shares app.js's assigningTicket guard.
    expect(read("app.js")).toContain("isAssigning: () => assigningTicket, setAssigning: busy => { assigningTicket = busy; updateTicketAssignment(); }");
  });

  test("5. the event-driven reload is a trailing debounce; one failure toast per outage", () => {
    const queue: { fn: () => void; wait: number; id: number }[] = [];
    let next = 0;
    const timers = { set: (fn: () => void, wait: number) => { const id = ++next; queue.push({ fn, wait, id }); return id; },
      clear: (id: number) => { const i = queue.findIndex(t => t.id === id); if (i >= 0) queue.splice(i, 1); } };
    let runs = 0;
    const trigger = createDebounce(() => { runs++; }, 300, timers);
    trigger(); trigger(); trigger();
    expect(queue.map(t => t.wait)).toEqual([300]);
    queue.shift()!.fn();
    expect(runs).toBe(1);
    trigger();
    queue.shift()!.fn();
    expect(runs).toBe(2);
    const shown: string[] = [];
    const notice = createFailureNotice((error: Error) => shown.push(error.message));
    notice.fail(new Error("down 1"));
    notice.fail(new Error("down 2"));
    expect(shown).toEqual(["down 1"]);
    expect(notice.down).toBe(true);
    notice.ok();
    notice.fail(new Error("down again"));
    expect(shown).toEqual(["down 1", "down again"]);
  });

  test("5b. the default timers call setTimeout and clearTimeout as plain functions, as browsers require", () => {
    // Chrome throws "Illegal invocation" when setTimeout runs with a `this` other than the window (or
    // undefined); Bun does not, so these stubs check the receiver the way the browser does.
    const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
    const strict = (self: unknown) => {
      if (self !== undefined && self !== globalThis) throw new TypeError("Illegal invocation");
    };
    const pending = new Map<number, () => void>();
    const cleared: number[] = [];
    let next = 0;
    globalThis.setTimeout = function (this: unknown, fn: () => void) {
      strict(this); pending.set(++next, fn); return next;
    } as unknown as typeof setTimeout;
    globalThis.clearTimeout = function (this: unknown, id: number) {
      strict(this); cleared.push(id); pending.delete(id);
    } as unknown as typeof clearTimeout;
    try {
      let runs = 0;
      const trigger = createDebounce(() => { runs++; }, 300);
      trigger(); trigger();
      expect(cleared).toEqual([1]);
      expect([...pending.keys()]).toEqual([2]);
      pending.get(2)!();
      expect(runs).toBe(1);
    } finally {
      globalThis.setTimeout = realSet;
      globalThis.clearTimeout = realClear;
    }
  });

  test("5c. on phones a 44px .tag button centres its ID; the desktop .tag rule is unchanged", () => {
    const css = read("app.css");
    const start = css.indexOf("@media (width < 720px) {\n  #app { padding-block-start");
    const phone = css.slice(start, css.indexOf("\n}\n", start));
    expect(start).toBeGreaterThan(0);
    expect(phone).toContain("min-block-size: 44px");
    expect(phone).toContain("button.tag { align-items: center; }");
    const base = css.slice(css.indexOf("\n.tag {"), css.indexOf("}", css.indexOf("\n.tag {")));
    expect(base).toContain("display: inline-flex");
    expect(base).not.toContain("align-items");
  });

  test("6. lease_forced text skips null or broken conflict entries; a missing status shows as unknown", () => {
    expect(leaseEventText({ kind: "lease_forced", actor: "operator", data: { worker: "C", conflicts: [null, { ticket: "x" }, c("B")] } }))
      .toBe("C: forced past B's lease on t1");
    expect(leaseEventText({ kind: "lease_forced", actor: "operator", data: { worker: "C", conflicts: [null] } })).toBe("C: forced past a lease");
    expect(leaseEventText({ kind: "lease_forced", actor: "operator", data: null })).toBe("?: forced past a lease");
    expect([pillStatus("running"), pillStatus(""), pillStatus(undefined), pillStatus(3)]).toEqual(["running", "unknown", "unknown", "unknown"]);
  });
});
