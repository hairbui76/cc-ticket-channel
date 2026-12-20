import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provision } from "./auth";
import { connect, type Sql } from "./db";
import { createTestDatabase, dropTestDatabase, provisionAdmin, startBroker, TEST_ADMIN_TOKEN, waitFor } from "./testing";

const dir = mkdtempSync(join(tmpdir(), "ticket-files-worker-"));
const keys = join(dir, "keys");
const filesDir = join(dir, "custom-files");
const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9);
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

function worker(path: string, actor = "B", body?: BodyInit, session?: string) {
  return fetch(server.base + path, {
    method: body === undefined ? "GET" : "POST", body,
    headers: { authorization: "Bearer " + readFileSync(join(keys, actor + ".token"), "utf8").trim(),
      ...(session ? { "x-ticket-session": session } : {}) },
  });
}

const filesPath = (id: string) => `/v1/tickets/${id}/files`;
function upload(ticket: string, name: string, body: BodyInit = jpeg, actor = "B") {
  return worker(filesPath(ticket) + "?name=" + encodeURIComponent(name), actor, body);
}

async function assign(id: string, files: number[] = []) {
  expect((await api("/api/tickets", JSON.stringify({ id, worker: "B", body: "work", force: true, files }))).status).toBe(200);
}

const session = crypto.randomUUID();
async function claim(id: string) {
  const response = await worker("/v1/tools/claim_task", "B", JSON.stringify({ id }), session);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ claimed_now: true });
}

beforeAll(async () => {
  provision(keys, ["B", "C"], false);
  url = await createTestDatabase("files-worker");
  sql = connect(url);
  // The dashboard signs in with an admin token: serve loads the admin identity at start.
  await provisionAdmin(url);
  server = await startBroker(keys, url, dir, ["--files-dir", filesDir]);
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

test("an oversized model-config report cannot pin a worker before its next session claims", async () => {
  const id = "after-oversize-report";
  await assign(id);
  expect((await worker("/v1/model-config", "B", " ".repeat(2 * 1024 * 1024 + 1), crypto.randomUUID())).status).toBe(413);
  await claim(id);
  expect((await worker("/v1/tools/finish_task", "B", JSON.stringify({ id, status: "done", result: "ok" }), session)).status).toBe(200);
});

test("worker file routes scope listing, download and upload to the assigned worker", async () => {
  const staged = await api("/api/files?name=reference.png", jpeg);
  expect(staged.status).toBe(201);
  const { id } = await staged.json();
  await assign("input", [id]);
  await assign("other");
  const path = filesPath("input");
  expect((await upload("input", "queued.jpg")).status).toBe(409);

  for (const actor of ["C", "A"]) {
    expect((await worker(path + "?direction=in", actor)).status).toBe(404);
    expect((await worker(path + "/" + id, actor)).status).toBe(404);
    expect((await upload("input", "foreign.jpg", jpeg, actor)).status).toBe(404);
  }
  expect((await fetch(server.base + path + "?direction=in")).status).toBe(401);
  expect((await worker(filesPath("missing") + "?direction=in")).status).toBe(404);
  expect((await worker(filesPath("other") + "/" + id)).status).toBe(404);
  const listing = await worker(path + "?direction=in");
  expect(listing.status).toBe(200);
  expect(await listing.json()).toEqual({ files: [{ id, name: "reference.png", direction: "in", mime: "image/jpeg",
    bytes: jpeg.byteLength, sha256: createHash("sha256").update(jpeg).digest("hex"), created_at: expect.any(String) }] });
  const download = await worker(path + "/" + id);
  expect(download.status).toBe(200);
  expect(download.headers.get("content-type")).toBe("image/jpeg");
  expect(download.headers.get("content-disposition")).toBe('attachment; filename="reference.png"');
  expect(download.headers.get("x-content-type-options")).toBe("nosniff");
  expect(new Uint8Array(await download.arrayBuffer())).toEqual(jpeg);
});

test("worker outputs enforce validation, count limits and terminal state", async () => {
  const id = "output-limits";
  await assign(id);
  await claim(id);

  expect((await upload(id, "../escape.jpg")).status).toBe(400);
  expect((await upload(id, "false.jpg", "nonsense")).status).toBe(415);
  const large = new Uint8Array(15_000_001);
  large.set(jpeg);
  expect((await upload(id, "large.jpg", large)).status).toBe(413);

  for (let i = 0; i < 23; i++) {
    expect((await upload(id, `image-${i}.jpg`)).status).toBe(201);
  }
  const competing = await Promise.all([upload(id, "last-a.jpg"), upload(id, "last-b.jpg")]);
  expect(competing.map(response => response.status).sort()).toEqual([201, 413]);
  expect((await upload(id, "image-0.jpg")).status).toBe(201);
  expect(await (await worker(filesPath(id) + "?direction=in")).json()).toEqual({ files: [] });

  expect((await worker("/v1/tools/finish_task", "B", JSON.stringify({ id, status: "done", result: "ok" }), session)).status).toBe(200);
  expect((await upload(id, "image-0.jpg")).status).toBe(409);
  const [{ count }] = await sql`SELECT count(*)::int AS count FROM ticket_files WHERE ticket_id=${id} AND direction='out'`;
  expect(count).toBe(24);
});

test("the 120 MB output limit counts a replacement at its new size", async () => {
  const id = "output-bytes";
  await assign(id);
  await claim(id);
  const maximum = new Uint8Array(15_000_000);
  maximum.set(jpeg);
  for (let i = 0; i < 8; i++) {
    expect((await upload(id, `full-${i}.jpg`, maximum)).status).toBe(201);
  }
  expect((await upload(id, "extra.jpg")).status).toBe(413);
  expect((await upload(id, "full-0.jpg", maximum)).status).toBe(201);
  expect((await upload(id, "full-0.jpg")).status).toBe(201);
  expect((await upload(id, "extra.jpg")).status).toBe(201);
  expect((await worker("/v1/tools/finish_task", "B", JSON.stringify({ id, status: "done", result: "ok" }), session)).status).toBe(200);
}, 15_000);

test("an output replacement publishes its committed new id on SSE and reclaims the old blob", async () => {
  const id = "output-events";
  await assign(id);
  await claim(id);
  // Reject an otherwise valid insert at commit, after the broker has built the event.
  await sql.unsafe(`CREATE FUNCTION reject_output_commit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'test forced output rollback'; END;
    $$`);
  await sql.unsafe(`CREATE CONSTRAINT TRIGGER reject_output_commit AFTER INSERT ON ticket_files
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.name = 'rollback.jpg')
    EXECUTE FUNCTION reject_output_commit()`);
  const sse = await api("/api/stream");
  expect(sse.status).toBe(200);
  const reader = sse.body!.getReader();
  const seen: Array<{ event: string; data: Record<string, unknown> }> = [];
  const reading = (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let split: number;
      while ((split = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, split);
        buffer = buffer.slice(split + 2);
        const event = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (event && data) seen.push({ event, data: JSON.parse(data) });
      }
    }
  })();
  try {
    const name = "preview.png";
    const firstBytes = Uint8Array.of(...jpeg, 42);
    const firstReply = await upload(id, name, firstBytes);
    expect(firstReply.status).toBe(201);
    const first = await firstReply.json();
    const firstHash = createHash("sha256").update(firstBytes).digest("hex");
    const oldBlob = join(filesDir, firstHash.slice(0, 2), firstHash);
    expect(await Bun.file(oldBlob).exists()).toBe(true);

    const newBytes = Uint8Array.of(...jpeg, 43);
    const secondReply = await upload(id, name, newBytes);
    expect(secondReply.status).toBe(201);
    const second = await secondReply.json();
    expect(second.id).not.toBe(first.id);
    await waitFor(() => seen.filter(frame => frame.event === "ticket_file").length === 2, "file events");
    expect(seen.filter(frame => frame.event === "ticket_file")).toEqual([first, second].map(file => ({
      event: "ticket_file",
      data: { type: "ticket_file", ticket_id: id, file: { id: file.id, name, mime: "image/jpeg", bytes: newBytes.byteLength } },
    })));
    expect(await sql<{ id: number; name: string }[]>`SELECT id::int, name FROM ticket_files WHERE ticket_id=${id} AND direction='out'`)
      .toEqual([{ id: second.id, name }]);
    expect((await worker(filesPath(id) + "/" + first.id)).status).toBe(404);
    const downloaded = await api(`/api/tickets/${id}/files/${second.id}`);
    expect(downloaded.headers.get("content-type")).toBe("image/jpeg");
    expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(newBytes);
    await waitFor(async () => !await Bun.file(oldBlob).exists(), "old blob reclamation");

    expect((await upload(id, "rollback.jpg", newBytes)).status).toBe(500);
    expect((await worker("/v1/tools/finish_task", "B", JSON.stringify({ id, status: "done", result: "ok" }), session)).status).toBe(200);
    await waitFor(() => seen.some(frame => frame.event === "event" && frame.data.kind === "finished"), "regular event after file events");
    expect(seen.filter(frame => frame.event === "ticket_file")).toHaveLength(2);
    expect(await sql<{ id: string }[]>`SELECT id FROM ticket_files WHERE ticket_id=${id} AND name='rollback.jpg'`).toEqual([]);
  } finally {
    await reader.cancel();
    await reading;
  }
});
