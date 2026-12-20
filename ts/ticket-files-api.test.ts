import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth, provision } from "./auth";
import { Broker } from "./core";
import { connect, type Sql } from "./db";
import { createTestDatabase, dropTestDatabase, provisionAdmin, startBroker, TEST_ADMIN_TOKEN } from "./testing";

const dir = mkdtempSync(join(tmpdir(), "ticket-files-api-"));
const keys = join(dir, "keys");
const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9);
const sha256 = createHash("sha256").update(jpeg).digest("hex");
let url: string;
let sql: Sql;
let server: Awaited<ReturnType<typeof startBroker>>;
let cookie: string;

function api(path: string, body?: BodyInit, session = cookie) {
  return fetch(server.base + path, {
    method: body === undefined ? "GET" : "POST", body,
    headers: { cookie: session, "x-ticket-dashboard": "1" },
  });
}

function assign(id: string, extra = {}) {
  return api("/api/tickets", JSON.stringify({ id, worker: "B", body: "work", force: true, ...extra }));
}

async function upload(name: string, bytes = jpeg): Promise<number> {
  const response = await api("/api/files?name=" + encodeURIComponent(name), bytes);
  expect(response.status).toBe(201);
  const staged = await response.json();
  expect(staged).toEqual({ id: expect.any(Number), name, mime: "image/jpeg", bytes: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex") });
  return staged.id;
}

const workerPin = crypto.randomUUID();
function claim(ticket: string, pin = workerPin) {
  const token = readFileSync(join(keys, "B.token"), "utf8").trim();
  return fetch(server.base + "/v1/tools/claim_task", {
    method: "POST", headers: { authorization: "Bearer " + token, "x-ticket-session": pin },
    body: JSON.stringify({ id: ticket }),
  });
}

beforeAll(async () => {
  provision(keys, ["B"], false);
  url = await createTestDatabase("files-api");
  sql = connect(url);
  // The dashboard signs in with an admin token: serve loads the admin identity at start.
  await provisionAdmin(url);
  server = await startBroker(keys, url, dir);
  const token = TEST_ADMIN_TOKEN;
  const response = await api("/api/session", JSON.stringify({ token }), "");
  expect(response.status).toBe(200);
  cookie = response.headers.get("set-cookie")!.split(";")[0];
});

afterAll(async () => {
  await server?.stop();
  await sql?.close();
  if (url) await dropTestDatabase(url);
  rmSync(dir, { recursive: true, force: true });
});

test("operator stages and binds once, then downloads the exact bytes as the stored MIME type", async () => {
  const id = await upload("reference.png");
  const [staged] = await sql`SELECT ticket_id, staged_by FROM ticket_files WHERE id=${id}`;
  expect(staged).toEqual({ ticket_id: null, staged_by: "operator" });
  expect((await assign("with-file", { files: [id] })).status).toBe(200);
  const listing = await api("/api/tickets/with-file/files");
  expect(listing.status).toBe(200);
  expect(await listing.json()).toEqual({ files: [{ id, direction: "in", name: "reference.png", mime: "image/jpeg",
    bytes: jpeg.byteLength, sha256, created_at: expect.any(String) }] });

  const download = await api(`/api/tickets/with-file/files/${id}`);
  expect(download.status).toBe(200);
  expect(download.headers.get("content-type")).toBe("image/jpeg");
  expect(download.headers.get("content-disposition")).toBe('attachment; filename="reference.png"');
  expect(download.headers.get("x-content-type-options")).toBe("nosniff");
  expect(download.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
  expect(new Uint8Array(await download.arrayBuffer())).toEqual(jpeg);
  expect((await api(`/api/tickets/with-file/files/${id}`, undefined, "")).status).toBe(401);
  // Wire format: the claim tells the adapter how many inputs it must be able to list.
  const claimed = await claim("with-file");
  expect(claimed.status).toBe(200);
  expect(await claimed.json()).toMatchObject({ claimed_now: true, files_in: 1 });
  expect((await assign("reuse-file", { files: [id] })).status).toBe(404);
  expect((await assign("different-ticket")).status).toBe(200);
  expect((await api(`/api/tickets/different-ticket/files/${id}`)).status).toBe(404);
  expect(await sql<{ id: string }[]>`SELECT id FROM tickets WHERE id='reuse-file'`).toEqual([]);
});

test("a different staging actor and duplicate names cannot leave a ticket or a partial bind", async () => {
  const own = await upload("same.jpg");
  const other = await upload("same.jpg");
  expect((await assign("duplicate-name", { files: [own, other] })).status).toBe(400);
  await sql`UPDATE ticket_files SET staged_by='A' WHERE id=${other}`;
  expect((await assign("foreign-file", { files: [own, other] })).status).toBe(404);
  expect(await sql<{ id: string }[]>`SELECT id FROM tickets WHERE id IN ('duplicate-name', 'foreign-file')`).toEqual([]);
  expect(await sql<{ ticket_id: string | null }[]>`SELECT ticket_id FROM ticket_files WHERE id IN (${own}, ${other})`)
    .toEqual([{ ticket_id: null }, { ticket_id: null }]);
});

test("creating without files preserves assignment retries and the worker's pinned claim", async () => {
  const made = await assign("no-files");
  expect(made.status).toBe(200);
  const ticket = await made.json();
  expect(ticket).toMatchObject({ id: "no-files", worker: "B", body: "work", status: "queued" });
  expect(ticket).not.toHaveProperty("files");
  expect(await (await assign("no-files")).json()).toEqual(ticket);
  expect(await (await api("/api/tickets/no-files/files")).json()).toEqual({ files: [] });

  const claimed = await claim("no-files");
  expect(claimed.status).toBe(200);
  expect(await claimed.json()).toMatchObject({ claimed_now: true, files_in: 0 });
  expect((await claim("no-files", crypto.randomUUID())).status).toBe(409);
});

test("raw uploads enforce the 15 MB limit while ordinary routes keep their body cap", async () => {
  const allowed = new Uint8Array(15_000_000);
  allowed.set(jpeg);
  await upload("large.jpg", allowed);
  expect((await api("/api/files?name=too-big.jpg", new Uint8Array(15_000_001))).status).toBe(413);
  expect((await api("/api/tickets", new Uint8Array(128 * 1024 + 1))).status).toBe(413);
});

test("the sweep expires only old unbound rows and preserves blobs with live references", async () => {
  const filesDir = join(dir, "ticket-files");
  const broker = new Broker(sql, new Auth(keys), undefined, { filesDir });
  const now = Date.now();
  const old = new Date(now - 25 * 60 * 60 * 1000);
  const shared = await broker.stageFile("operator", "shared.jpg", jpeg);
  const orphan = await broker.stageFile("operator", "orphan.jpg", Uint8Array.of(...jpeg, 1));
  const interrupted = await broker.stageFile("operator", "interrupted.jpg", Uint8Array.of(...jpeg, 3));
  // Simulate a process exit after the deletion committed but before disk reclamation.
  await sql`DELETE FROM ticket_files WHERE id=${interrupted.id}`;
  const fresh = await broker.stageFile("operator", "fresh.jpg", Uint8Array.of(...jpeg, 2));
  const bound = await broker.stageFile("operator", "bound.jpg", jpeg);
  expect((await assign("sweep-bound", { files: [bound.id] })).status).toBe(200);
  await sql`UPDATE ticket_files SET created_at=${old} WHERE id IN (${shared.id}, ${orphan.id}, ${bound.id})`;

  // A put that lost its process an hour ago left its temporary file; a current put's stays.
  const shard = join(filesDir, shared.sha256.slice(0, 2));
  const staleTemp = join(shard, `.${crypto.randomUUID()}.tmp`);
  const liveTemp = join(shard, `.${crypto.randomUUID()}.tmp`);
  writeFileSync(staleTemp, jpeg);
  writeFileSync(liveTemp, jpeg);
  utimesSync(staleTemp, old, old);

  await broker.sweepStagedFiles(now);
  expect([existsSync(staleTemp), existsSync(liveTemp)]).toEqual([false, true]);

  const rows = await sql<{ id: string }[]>`SELECT id FROM ticket_files
    WHERE id IN (${shared.id}, ${orphan.id}, ${fresh.id}, ${bound.id}) ORDER BY id`;
  expect(rows.map(row => Number(row.id))).toEqual([fresh.id, bound.id]);
  const blob = (hash: string) => Bun.file(join(filesDir, hash.slice(0, 2), hash));
  expect(await blob(orphan.sha256).exists()).toBe(false);
  expect(await blob(interrupted.sha256).exists()).toBe(false);
  expect(await blob(bound.sha256).exists()).toBe(true);
  expect(await blob(fresh.sha256).exists()).toBe(true);
});
