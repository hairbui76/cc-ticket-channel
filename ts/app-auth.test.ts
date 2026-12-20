import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { Auth, provision } from "./auth";
import { Broker } from "./core";
import { connect, type Sql, type Status } from "./db";
import { EtaService } from "./eta-service";
import { Notifier, normalizeNotifySettings, type Notice } from "./notify";
import { createTestDatabase, dropTestDatabase, provisionAdmin, startBroker, TEST_ADMIN_TOKEN, waitFor } from "./testing";

const dir = mkdtempSync(join(tmpdir(), "ticket-app-auth-"));
const keys = join(dir, "keys");
const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9);
const sessions = new Map(["A", "B", "C"].map(actor => [actor, crypto.randomUUID()]));
let url: string;
let sql: Sql;
let server: Awaited<ReturnType<typeof startBroker>>;
let cookie: string;
let app: string;
let other: string;
let operatorApp: string;
type AckColumns = { acknowledged: boolean; has_acked_at: boolean };

function token(actor: string) { return readFileSync(join(keys, `${actor}.token`), "utf8").trim(); }

function provisionApp(name: string) {
  const cli = Bun.spawnSync(["bun", "ts/broker.ts", "add-app", name, "--keys", keys, "--workers", "B"]);
  if (cli.exitCode !== 0) throw new Error(`add-app failed: ${cli.stderr.toString()}`);
  const printed = cli.stdout.toString().trim();
  expect(printed.startsWith("app_") && printed === token(name)).toBe(true);
  expect(statSync(join(keys, `${name}.token`)).mode & 0o777).toBe(0o600);
  expect(statSync(join(keys, `${name}.app.json`)).mode & 0o777).toBe(0o600);
  return printed;
}

function api(path: string, credential: string | null, body?: BodyInit) {
  const headers: Record<string, string> = credential === null ? { cookie, "x-ticket-dashboard": "1" }
    : { authorization: `Bearer ${credential}` };
  return fetch(server.base + path, { method: body === undefined ? "GET" : "POST", headers, body });
}

function assign(id: string, credential: string | null = app, extra = {}) {
  return api("/api/tickets", credential, JSON.stringify({ id, worker: "B", goal: "studio-round", body: "draw", ...extra }));
}

function actorHeaders(actor: string) {
  return { authorization: `Bearer ${token(actor)}`, "x-ticket-session": sessions.get(actor)!,
    "x-ticket-client": actor === "A" ? "claude-channel" : "codex-worker",
    "x-ticket-capabilities": actor === "A" ? "questions" : "ask-master" };
}

function tool(actor: string, name: string, args: object) {
  return fetch(`${server.base}/v1/tools/${name}`, { method: "POST", headers: actorHeaders(actor), body: JSON.stringify(args) });
}

async function claim(id: string) {
  const response = await tool("B", "claim_task", { id });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ claimed_now: true });
}

function finish(id: string, status: "done" | "failed") {
  return tool("B", "finish_task", { id, status, result: `test ${status}` });
}

async function watch(actor: string) {
  const socket = new WebSocket(server.base.replace("http:", "ws:") + "/v1/events", { headers: actorHeaders(actor) });
  const events: Record<string, unknown>[] = [];
  socket.on("message", message => events.push(JSON.parse(message.toString())));
  await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  return { socket, events };
}

async function stage(credential: string | null) {
  const response = await api("/api/files?name=reference.jpg", credential, jpeg);
  expect(response.status).toBe(201);
  return (await response.json()).id as number;
}

async function missing(response: Response, message: string) {
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: message });
}

beforeAll(async () => {
  provision(keys, ["B", "C"], false);
  app = provisionApp("studio");
  other = provisionApp("studio-alt");
  operatorApp = provisionApp("operator");
  url = await createTestDatabase("app-creator");
  sql = connect(url);
  // The dashboard signs in with an admin token: serve loads the admin identity at start.
  await provisionAdmin(url);
  server = await startBroker(keys, url, dir);
  const response = await fetch(`${server.base}/api/session`, { method: "POST",
    headers: { "x-ticket-dashboard": "1" }, body: JSON.stringify({ token: TEST_ADMIN_TOKEN }) });
  expect(response.status).toBe(200);
  cookie = response.headers.get("set-cookie")!.split(";")[0];
});

beforeEach(async () => {
  await sql`TRUNCATE tickets, ticket_dependencies, ticket_files, ticket_leases, ticket_questions, events, messages RESTART IDENTITY`;
  expect((await tool("B", "list_tasks", {})).status).toBe(200); // Pin B so normal assignment can queue.
});

afterAll(async () => {
  await server?.stop();
  await sql?.close();
  if (url) await dropTestDatabase(url);
  rmSync(dir, { recursive: true, force: true });
});

test("app credentials isolate tickets, goals, staged files and broker routes", async () => {
  const ownedFile = await stage(app);
  const operatorFile = await stage(null);
  const foreignFile = await stage(other);
  const ownerId = "studio-own";
  const operatorId = "studio-coordinator";
  const foreignId = "studio-alt-own";
  expect((await api("/api/tickets", null, JSON.stringify({ id: operatorId, worker: "B", body: "operator",
    goal: "studio-round", files: [operatorFile] }))).status).toBe(200);
  expect((await assign(foreignId, other, { goal: "studio-alt-round", files: [foreignFile] })).status).toBe(200);
  expect((await assign(ownerId, app, { files: [ownedFile], size: "S" })).status).toBe(200);
  expect((await assign("studio-other-worker", app, { worker: "C" })).status).toBe(400);
  expect((await assign("wrong-prefix", app)).status).toBe(400);
  expect((await assign("studio-wrong-goal", app, { goal: "other-round" })).status).toBe(400);
  expect((await assign("studio-steal-file", app, { files: [await stage(other)] })).status).toBe(404);
  expect((await assign("operator-steal-file", operatorApp, { goal: "operator-round", files: [await stage(null)] })).status).toBe(404);
  expect((await assign("studio-foreign-reference", app, { continue_of: operatorId })).status).toBe(400);
  await missing(await assign(operatorId), "Ticket not found");
  await missing(await assign(foreignId, app, { goal: "studio-alt-round" }), "Ticket not found");

  const get = await api(`/api/tickets/${ownerId}`, app);
  expect(get.status).toBe(200);
  expect(await get.json()).toMatchObject({ ticket: { id: ownerId, goal: "studio-round" } });
  expect(await sql<{ creator: string }[]>`SELECT creator FROM tickets WHERE id=${ownerId}`).toEqual([{ creator: "studio" }]);
  const listed = await api("/api/tickets?goal=studio-round", app);
  expect(listed.status).toBe(200);
  expect((await listed.json()).tickets.map((ticket: { id: string }) => ticket.id)).toEqual([ownerId]);
  await missing(await api("/api/tickets?goal=studio-alt-round", app), "Goal not found");
  const goals = await api("/api/goals", app);
  expect(goals.status).toBe(200);
  expect((await goals.json()).goals).toEqual([expect.objectContaining({ goal: "studio-round", total: 1, queued: 1 })]);
  const files = await api(`/api/tickets/${ownerId}/files`, app);
  expect(files.status).toBe(200);
  expect((await files.json()).files).toEqual([expect.objectContaining({ id: ownedFile, direction: "in" })]);
  const download = await api(`/api/tickets/${ownerId}/files/${ownedFile}`, app);
  expect(download.status).toBe(200);
  expect(download.headers.get("content-type")).toBe("image/jpeg");
  expect(new Uint8Array(await download.arrayBuffer())).toEqual(jpeg);

  for (const [id, file] of [[operatorId, operatorFile], [foreignId, foreignFile]]) {
    await missing(await api(`/api/tickets/${id}`, app), "Ticket not found");
    await missing(await api(`/api/tickets/${id}/files`, app), "Ticket not found");
    await missing(await api(`/api/tickets/${id}/files/${file}`, app), "File not found");
    await missing(await api(`/api/tickets/${ownerId}/files/${file}`, app), "File not found");
    await missing(await api(`/api/tickets/${id}/cancel`, app, JSON.stringify({ reason: "stop" })), "Ticket not found");
    await missing(await api(`/api/tickets/${id}/cancel`, app, "{"), "Ticket not found");
  }
  for (const path of ["/api/info", "/api/overview", "/v1/me", "/mcp", "/dashboard/"]) {
    await missing(await api(path, app), "Unknown endpoint");
  }
  const mixed = await fetch(`${server.base}/api/overview`, { headers: { authorization: `bearer  ${app}`, cookie } });
  await missing(mixed, "Unknown endpoint");
  const workers = await api("/api/app/workers", app);
  expect(workers.status).toBe(200);
  expect(await workers.json()).toEqual([{ id: "B", online: false, available: true, reason: "ok",
    available_at: null, queue_length: 3, queue_eta_ms: expect.any(Number), usage: null }]);

  const cancelled = await api(`/api/tickets/${ownerId}/cancel`, app, JSON.stringify({ reason: "stop" }));
  expect(cancelled.status).toBe(200);
  expect(await cancelled.json()).toMatchObject({ id: ownerId, status: "cancelled", acknowledged: 1 });
  expect(await sql<{ id: string; status: Status }[]>`SELECT id, status FROM tickets WHERE id IN (${operatorId}, ${foreignId}) ORDER BY id`)
    .toEqual([{ id: foreignId, status: "queued" }, { id: operatorId, status: "queued" }]);
});

test("app workers carry only allowlisted quota windows of the app's own workers", async () => {
  const observed = "2026-12-15T04:00:00.000Z";
  const window = (id: string, label: string, used_percent: number, resets_at: string | null) =>
    ({ id, label, used_percent, resets_at, window_minutes: 300, limiting: true });
  const leaks = { plan: "leak-plan-max", spend: { used_usd: 4321.5, limit_usd: 9876.5, period: "month" },
    tokens: { input: 111111111, output: 222222222, total: 333333333, period: "day" },
    blocked: { reason: "quota", message: "leak-blocked-message", since: observed },
    email: "leak-email@example.test", account: "leak-data-account" };
  const store = (actor: string, data: object) => sql`INSERT INTO actor_usage(actor, account, data, observed_at)
    VALUES (${actor}, 'leak-column-account', ${data}::jsonb, ${observed})
    ON CONFLICT (actor) DO UPDATE SET account=EXCLUDED.account, data=EXCLUDED.data, observed_at=EXCLUDED.observed_at`;
  const usage = async () => {
    const response = await api("/api/app/workers", app);
    expect(response.status).toBe(200);
    const text = await response.text();
    const rows = JSON.parse(text) as { id: string; usage: unknown }[];
    expect(rows.map(row => row.id)).toEqual(["B"]);
    return { text, usage: rows[0].usage };
  };
  try {
    await sql`DELETE FROM actor_usage WHERE actor IN ('B', 'C')`;
    // The non-app worker C has a snapshot from the start; it must never show up.
    await store("C", { source: "codex-app-server", plan: "leak-c-plan", spend: null, tokens: null, blocked: null,
      windows: [window("primary", "leak-c-label", 77.25, "2026-12-15T09:00:00.000Z")] });
    const none = await usage();
    expect(none.usage).toBeNull();
    expect(none.text).not.toContain("leak-c");

    await store("B", { source: "codex-app-server", ...leaks, windows: [
      window("primary", "5 hours", 12.5, "2026-12-15T08:00:00.000Z"), window("secondary", "7 days", 40, null)] });
    const codex = await usage();
    expect(codex.usage).toEqual({ updated_at: observed, windows: [
      { id: "primary", label: "5 hours", used_percent: 12.5, resets_at: "2026-12-15T08:00:00.000Z" },
      { id: "secondary", label: "7 days", used_percent: 40, resets_at: null }] });

    await store("B", { source: "gemini", ...leaks, windows: [
      window("gemini_five_hour", "Gemini 5h", 5, "2026-12-15T07:00:00.000Z"),
      window("gemini_weekly", "Gemini weekly", 30, "2026-12-20T00:00:00.000Z"),
      window("other_five_hour", "leak-other-5h", 90, null), window("other_weekly", "leak-other-weekly", 95, null),
      window("mystery", "leak-mystery", 1, null)] });
    const agy = await usage();
    expect(agy.usage).toEqual({ updated_at: observed, windows: [
      { id: "gemini_five_hour", label: "Gemini 5h", used_percent: 5, resets_at: "2026-12-15T07:00:00.000Z" },
      { id: "gemini_weekly", label: "Gemini weekly", used_percent: 30, resets_at: "2026-12-20T00:00:00.000Z" }] });

    for (const { text } of [codex, agy]) {
      for (const key of ["account", "email", "plan", "spend", "tokens", "blocked", "source", "received_at",
        "observed_at", "window_minutes", "limiting", "used_usd", "total"]) {
        expect(text).not.toContain(`"${key}"`);
      }
      for (const value of ["leak-", "4321.5", "9876.5", "111111111", "222222222", "333333333", "example.test"]) {
        expect(text).not.toContain(value);
      }
    }
  } finally {
    await sql`DELETE FROM actor_usage WHERE actor IN ('B', 'C')`;
  }
});

test("app stream, running Stop, and completion stay scoped to the owning app", async () => {
  const [coordinator, worker] = await Promise.all([watch("A"), watch("B")]);
  const abort = new AbortController();
  const stream = await fetch(`${server.base}/api/stream`, { headers: { authorization: `Bearer ${app}` }, signal: abort.signal });
  expect(stream.status).toBe(200);
  const reader = stream.body!.getReader();
  const seen: { kind: string; data: { ticket_id: string; kind?: string } }[] = [];
  const reading = (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const frames = (buffer + decoder.decode(value, { stream: true })).split("\n\n");
      buffer = frames.pop()!;
      for (const frame of frames) {
        const kind = /^event: (.+)$/m.exec(frame)?.[1];
        const data = /^data: (.+)$/m.exec(frame)?.[1];
        if (kind && data) seen.push({ kind, data: JSON.parse(data) });
      }
    }
  })();
  try {
    const own = "studio-run";
    const operator = "studio-run-coordinator";
    const foreign = "studio-alt-run";
    const marker = "studio-stream-marker";
    expect((await assign(operator, null)).status).toBe(200);
    expect((await assign(foreign, other, { goal: "studio-alt-round" })).status).toBe(200);
    expect((await assign(own)).status).toBe(200);
    for (const id of [operator, foreign, own]) {
      await claim(id);
      const output = await fetch(`${server.base}/v1/tickets/${id}/files?name=out.jpg`, {
        method: "POST", headers: actorHeaders("B"), body: jpeg });
      expect(output.status).toBe(201);
    }
    expect((await tool("B", "ask_master", { ticket_id: own, body: "Should nobody be notified?", wait_seconds: 30 })).status).toBe(409);
    for (const id of [operator, foreign]) {
      await missing(await api(`/api/tickets/${id}/cancel`, app, JSON.stringify({ reason: "stop" })), "Ticket not found");
    }
    const stop = await api(`/api/tickets/${own}/cancel`, app, JSON.stringify({ reason: "stop" }));
    expect(stop.status).toBe(200);
    expect(await stop.json()).toEqual({ ok: true, delivered: "stop" });
    await waitFor(() => worker.events.some(event => event.kind === "stop"), "ticket-specific worker Stop");
    expect(worker.events.filter(event => event.kind === "stop")).toEqual([{ kind: "stop", ticket_id: own, message_id: null }]);
    expect(await sql<{ ticket_id: string | null }[]>`SELECT ticket_id FROM events WHERE kind='stop'`).toEqual([{ ticket_id: own }]);
    expect((await finish(own, "failed")).status).toBe(200);
    expect((await finish(foreign, "done")).status).toBe(200);
    expect((await finish(operator, "done")).status).toBe(200);
    await waitFor(() => coordinator.events.some(event => event.kind === "result" && event.id === operator), "coordinator control result");
    expect(coordinator.events).toEqual([{ kind: "result", id: operator, worker: "B", status: "done" }]);
    expect(await sql<({ id: string } & AckColumns)[]>`SELECT id, acknowledged, acked_at IS NOT NULL AS has_acked_at FROM tickets ORDER BY seq`)
      .toEqual([{ id: operator, acknowledged: false, has_acked_at: false },
        { id: foreign, acknowledged: true, has_acked_at: true }, { id: own, acknowledged: true, has_acked_at: true }]);
    expect(await sql<{ id: number }[]>`SELECT id FROM messages WHERE peer='A'`).toEqual([]);

    expect((await assign(marker)).status).toBe(200);
    await waitFor(() => seen.some(event => event.data.ticket_id === marker), "app SSE marker after the foreign commits");
    expect(new Set(seen.map(event => event.data.ticket_id))).toEqual(new Set([own, marker]));
    expect(seen).toContainEqual(expect.objectContaining({ kind: "ticket_file", data: expect.objectContaining({ ticket_id: own }) }));
    expect(seen).toContainEqual({ kind: "event", data: expect.objectContaining({ ticket_id: own, kind: "finished" }) });
  } finally {
    await reader.cancel().catch(() => {});
    abort.abort();
    await reading.catch(() => {});
    coordinator.socket.terminate();
    worker.socket.terminate();
  }
});

test("notifier excludes app failures and long runs while keeping coordinator notices", async () => {
  const sent: Notice[] = [];
  const logs: string[] = [];
  let now = Date.now();
  const notifier = new Notifier({ sql, broker: new Broker(sql, new Auth(keys), undefined, { filesDir: join(dir, "ticket-files") }),
    publicUrl: null, now: () => now, settings: async () => normalizeNotifySettings({ events: {
      long_running: { minutes: 1 },
    } }), deliver: async notice => { sent.push(notice); return { sent: 1, failed: 0 }; }, log: message => logs.push(message) });
  await notifier.tick();
  const appId = "studio-notify";
  const operatorId = "studio-notify-coordinator";
  expect((await assign(appId)).status).toBe(200);
  expect((await assign(operatorId, null)).status).toBe(200);
  // Stays queued: app work held by a worker that goes offline below.
  expect((await assign("studio-notify-offline")).status).toBe(200);
  await claim(appId);
  await claim(operatorId);
  now += 120_000;
  await notifier.tick();
  expect(sent.map(notice => notice.event)).toEqual(["long_running"]);
  expect(sent[0].key.startsWith(`long:${operatorId}:`)).toBe(true);
  expect((await finish(appId, "failed")).status).toBe(200);
  expect((await finish(operatorId, "failed")).status).toBe(200);
  await notifier.tick();
  expect(sent.map(notice => notice.event)).toEqual(["long_running", "ticket_failed"]);
  expect(sent[1].key.startsWith(`failed:${operatorId}:`)).toBe(true);

  const resetId = "studio-notify-reset";
  expect((await assign(resetId)).status).toBe(200);
  await claim(resetId);
  expect((await api("/api/actors/B/reset-session", null, "{}")).status).toBe(200);
  expect(await sql<({ status: Status } & AckColumns)[]>`SELECT status, acknowledged, acked_at IS NOT NULL AS has_acked_at FROM tickets WHERE id=${resetId}`)
    .toEqual([{ status: "failed", acknowledged: true, has_acked_at: true }]);
  await notifier.tick();
  expect(sent.map(notice => notice.event)).toEqual(["long_running", "ticket_failed"]);

  // worker_offline stays on: an offline worker holding only app work is silent...
  await sql`UPDATE tickets SET acknowledged=true, acked_at=now() WHERE id=${operatorId}`;
  now += 60 * 60_000;
  await notifier.tick();
  await notifier.tick();
  expect(sent.map(notice => notice.event)).toEqual(["long_running", "ticket_failed"]);
  // ...while the same outage with coordinator work is reported.
  expect((await assign("studio-notify-offline-coordinator", null, { force: true })).status).toBe(200);
  now += 60 * 60_000;
  await notifier.tick();
  await notifier.tick();
  expect(sent.map(notice => notice.event)).toEqual(["long_running", "ticket_failed", "assign_forced", "worker_offline"]);
  expect(sent[3].key.startsWith("offline:B:")).toBe(true);
  expect(logs).toEqual([]);
});

test("an app's SSE streams have their own pool and cannot exhaust the operator's", async () => {
  const abort = new AbortController();
  const open = (credential: string | null) => fetch(`${server.base}/api/stream`, { signal: abort.signal,
    headers: credential === null ? { cookie, "x-ticket-dashboard": "1" } : { authorization: `Bearer ${credential}` } });
  try {
    // The other app: no earlier test left a stream of its own closing.
    const streams = await Promise.all(Array.from({ length: 16 }, () => open(other)));
    expect(streams.map(response => response.status)).toEqual(Array(16).fill(200));
    expect((await open(other)).status).toBe(429);
    expect((await open(null)).status).toBe(200);
  } finally { abort.abort(); }
});

test("creator goal counts and IDs are scoped while ETA includes the entire worker queue", async () => {
  const running = "studio-eta-running";
  const coordinator = "studio-eta-coordinator";
  const queued = "studio-eta-queued";
  const goal = "studio-eta";
  expect((await assign(running, app, { goal, size: "S" })).status).toBe(200);
  await claim(running);
  expect((await assign(coordinator, null, { goal, size: "S" })).status).toBe(200);
  expect((await assign(queued, app, { goal, size: "S" })).status).toBe(200);
  const start = new Date("2026-01-01T00:00:00Z");
  const afterClaim = new Date(start.getTime() + 1000);
  await sql`UPDATE tickets SET created_at=${start}, claimed_at=${start} WHERE id=${running}`;
  await sql`UPDATE tickets SET created_at=${afterClaim} WHERE id IN (${coordinator},${queued})`;
  const eta = new EtaService(sql, 14, () => afterClaim.getTime());
  const coordinatorGoals = await eta.goals();
  expect(coordinatorGoals.goals).toEqual([expect.objectContaining({ goal, total: 3, running: 1, queued: 2,
    added_late: [coordinator, queued], eta_ms: { p50: 251_000, p80: 539_000 } })]);
  const appGoals = await eta.goals("studio");
  expect(appGoals.goals).toEqual([expect.objectContaining({ goal, total: 2, running: 1, queued: 1,
    added_late: [queued], eta_ms: { p50: 251_000, p80: 539_000 } })]);
});
