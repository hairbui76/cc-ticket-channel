import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provision } from "./auth";
import { connect, type Sql } from "./db";
import { createTestDatabase, dropTestDatabase, startBroker } from "./testing";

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
  const headers = credential === null ? { cookie, "x-ticket-dashboard": "1" }
    : { authorization: `Bearer ${credential}` };
  return fetch(server.base + path, { method: body === undefined ? "GET" : "POST", headers, body });
}

function assign(id: string, credential = app, extra = {}) {
  return api("/api/tickets", credential, JSON.stringify({ id, worker: "B", goal: "studio-round", body: "draw", ...extra }));
}

function tool(actor: string, name: string, args: object) {
  return fetch(`${server.base}/v1/tools/${name}`, { method: "POST",
    headers: { authorization: `Bearer ${token(actor)}`, "x-ticket-session": sessions.get(actor)! },
    body: JSON.stringify(args) });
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
  url = await createTestDatabase("app-creator");
  sql = connect(url);
  server = await startBroker(keys, url, dir);
  const response = await fetch(`${server.base}/api/session`, { method: "POST",
    headers: { "x-ticket-dashboard": "1" }, body: JSON.stringify({ token: token("A") }) });
  expect(response.status).toBe(200);
  cookie = response.headers.get("set-cookie")!.split(";")[0];
  expect((await tool("B", "get_task", { id: "missing" })).status).toBe(404); // Pin B so normal assignment can queue.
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
  expect((await assign("studio-steal-file", app, { files: [await stage(other)] })).status).toBe(400);
  await missing(await assign(operatorId), "Ticket not found");
  await missing(await assign(foreignId, app, { goal: "studio-alt-round" }), "Ticket not found");

  const get = await api(`/api/tickets/${ownerId}`, app);
  expect(get.status).toBe(200);
  expect(await get.json()).toMatchObject({ ticket: { id: ownerId, goal: "studio-round" } });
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
  }
  for (const path of ["/api/info", "/api/overview", "/v1/me", "/mcp", "/dashboard/"]) {
    await missing(await api(path, app), "Unknown endpoint");
  }
  const mixed = await fetch(`${server.base}/api/overview`, { headers: { authorization: `Bearer ${app}`, cookie } });
  await missing(mixed, "Unknown endpoint");
  const workers = await api("/api/app/workers", app);
  expect(workers.status).toBe(200);
  expect(await workers.json()).toEqual([{ id: "B", online: false, available: true, reason: "ok",
    available_at: null, queue_length: 3, queue_eta_ms: expect.any(Number) }]);

  const cancelled = await api(`/api/tickets/${ownerId}/cancel`, app, JSON.stringify({ reason: "stop" }));
  expect(cancelled.status).toBe(200);
  expect(await cancelled.json()).toMatchObject({ id: ownerId, status: "cancelled", acknowledged: 1 });
  expect(await sql`SELECT id, status FROM tickets WHERE id IN (${operatorId}, ${foreignId}) ORDER BY id`)
    .toEqual([{ id: foreignId, status: "queued" }, { id: operatorId, status: "queued" }]);
});
