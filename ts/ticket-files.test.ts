import { expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, migrate, migrations } from "./db";
import { FileStore, sniffMime, validateFileName } from "./ticket-files";
import { createTestDatabase, dropTestDatabase } from "./testing";

const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0);

test("JPEG bytes named .png retain the detected MIME", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ticket-files-"));
  try {
    expect(validateFileName("reference.png")).toBe("reference.png");
    expect(sniffMime(jpeg)).toBe("image/jpeg");
    expect(await new FileStore(dir).put(jpeg, "in")).toMatchObject({ mime: "image/jpeg", bytes: 4 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("file names and hashes cannot address other paths", () => {
  for (const name of ["", ".", ".hidden", "../outside.png", "dir/file.png", "dir\\file.png",
    "file.png\n", "a".repeat(121)]) {
    expect(() => validateFileName(name)).toThrow(expect.objectContaining({ status: 400 }));
  }
  expect(() => new FileStore("unused").path("../outside")).toThrow(expect.objectContaining({ status: 400 }));
});

test("put accepts opaque inputs and keeps the output type and size restrictions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ticket-files-"));
  try {
    const store = new FileStore(dir);
    const unknown = Buffer.from("plain text");
    const input = await store.put(unknown, "in");
    expect(input.mime).toBe("application/octet-stream");
    expect(await readFile(store.path(input.sha256))).toEqual(unknown);
    await expect(store.put(unknown, "out")).rejects.toHaveProperty("status", 415);
    await expect(store.put(Buffer.from("%PDF-1.7"), "out")).rejects.toHaveProperty("status", 415);
    const gif = Buffer.from("GIF89a");
    expect(await store.put(gif, "in")).toMatchObject({ mime: "image/gif" });
    await expect(store.put(gif, "out")).rejects.toHaveProperty("status", 415);
    await expect(store.put(new Uint8Array(15_000_001), "in")).rejects.toHaveProperty("status", 413);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("JSON requires an object or array and a complete UTF-8 body", () => {
  const encode = (text: string) => new TextEncoder().encode(text);
  expect(sniffMime(encode(' \n {"name":"image"}'))).toBe("application/json");
  expect(sniffMime(encode("\t[]"))).toBe("application/json");
  expect(sniffMime(encode("{} trailing"))).toBeNull();
  expect(sniffMime(encode('"scalar"'))).toBeNull();
  expect(sniffMime(Uint8Array.of(0x5b, 0x22, 0xff, 0x22, 0x5d))).toBeNull();
});

test("duplicate uploads share one blob until the last ticket reference is deleted", async () => {
  const url = await createTestDatabase("ticket-files");
  const sql = connect(url);
  const dir = await mkdtemp(join(tmpdir(), "ticket-files-"));
  try {
    await migrate(sql);
    const store = new FileStore(dir);
    const [first, second] = await Promise.all([store.put(jpeg, "in"), store.put(jpeg, "in")]);
    expect(second.sha256).toBe(first.sha256);
    const shard = first.sha256.slice(0, 2);
    expect(await readdir(dir)).toEqual([shard]);
    expect(await readdir(join(dir, shard))).toEqual([first.sha256]);
    expect(store.path(first.sha256)).toBe(join(dir, shard, first.sha256));

    await sql`INSERT INTO tickets(id, worker, body) VALUES ('first', 'worker', 'one'), ('second', 'worker', 'two')`;
    await sql`
      INSERT INTO ticket_files(ticket_id, direction, name, mime, bytes, sha256) VALUES
      ('first', 'in', 'reference.png', ${first.mime}, ${first.bytes}, ${first.sha256}),
      ('second', 'in', 'reference.png', ${second.mime}, ${second.bytes}, ${second.sha256})
    `;
    await sql`DELETE FROM tickets WHERE id = 'first'`;
    expect(await store.removeIfUnreferenced(first.sha256, sql)).toBe(false);
    expect(await readFile(store.path(first.sha256))).toEqual(Buffer.from(jpeg));
    await sql`DELETE FROM tickets WHERE id = 'second'`;
    expect(await store.removeIfUnreferenced(first.sha256, sql)).toBe(true);
    expect(await readdir(join(dir, shard))).toEqual([]);
    expect(await store.removeIfUnreferenced(first.sha256, sql)).toBe(false);
  } finally {
    await sql.close();
    await dropTestDatabase(url);
    await rm(dir, { recursive: true, force: true });
  }
});

test("migration 19 upgrades a populated schema 18 within one second and preserves tickets", async () => {
  const url = await createTestDatabase("ticket-files-upgrade");
  const sql = connect(url);
  try {
    await sql.begin(async tx => {
      await tx`CREATE TABLE schema_migrations (version int PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;
      for (const migration of migrations.filter(({ version }) => version <= 18)) {
        await tx.unsafe(migration.sql);
        await tx`INSERT INTO schema_migrations(version) VALUES (${migration.version})`;
      }
      await tx`INSERT INTO tickets(id, worker, body) VALUES ('existing', 'worker', 'keep me')`;
    });
    // Migration 19 alone, applied as migrate() applies each step, is what is timed: migrate() itself
    // would also run every later migration.
    const [nineteen] = migrations.filter(({ version }) => version === 19);
    const start = performance.now();
    await sql.begin(async tx => {
      await tx.unsafe(nineteen!.sql);
      await tx`INSERT INTO schema_migrations(version) VALUES (19)`;
    });
    expect(performance.now() - start).toBeLessThan(1000);
    const [schema] = await sql<{ version: number }[]>`SELECT max(version) AS version FROM schema_migrations`;
    expect(schema?.version).toBe(19);
    const tickets = await sql<{ id: string; body: string; creator: string | null }[]>`SELECT id, body, creator FROM tickets`;
    expect([...tickets]).toEqual([
      { id: "existing", body: "keep me", creator: null },
    ]);
    // migrate() then takes schema 19 to the latest version and keeps the ticket.
    await migrate(sql);
    const [latest] = await sql<{ version: number }[]>`SELECT max(version) AS version FROM schema_migrations`;
    expect(latest?.version).toBe(Math.max(...migrations.map(({ version }) => version)));
    expect([...await sql`SELECT id, body, creator FROM tickets`]).toEqual([
      { id: "existing", body: "keep me", creator: null },
    ]);
  } finally {
    await sql.close();
    await dropTestDatabase(url);
  }
});
