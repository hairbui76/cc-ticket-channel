// Goal 13, the shutdown-drain presence log. At the Goal 12 deploy the old broker logged "Ticket
// broker presence failed Error" once per connected session while it stopped. Repro: a real broker
// (a subprocess) with connected sessions gets SIGTERM; what happens to each disconnect write.
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth, provision } from "./auth";
import { Broker, type Watcher, describeError } from "./core";
import { connect, migrate, type Sql } from "./db";
import { createTestDatabase, dropTestDatabase, freePort, root, waitFor } from "./testing";
import { WriteQueue, WriteQueueClosed } from "./write-queue";

const dir = mkdtempSync(join(tmpdir(), "ticket-g13-shutlog-"));
const keys = join(dir, "keys");
const WORKERS = ["B", "C", "D"];
const tokens: Record<string, string> = {};

beforeAll(() => {
  provision(keys, WORKERS, false);
  for (const actor of ["A", ...WORKERS]) tokens[actor] = readFileSync(join(keys, `${actor}.token`), "utf8").trim();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** startBroker (testing.ts), with stderr captured. */
async function spawnBroker(databaseUrl: string) {
  const urlFile = join(dir, "database-url");
  writeFileSync(urlFile, databaseUrl + "\n", { mode: 0o600 });
  const port = freePort();
  const child = Bun.spawn(["bun", "ts/broker.ts", "serve", "--keys", keys, "--database-url-file", urlFile, "--port", String(port)],
    { cwd: root, stdout: "pipe", stderr: "pipe",
      env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("TICKET_"))) });
  const stderr = new Response(child.stderr as ReadableStream<Uint8Array>).text();
  const stdout = new Response(child.stdout as ReadableStream<Uint8Array>).text();
  try {
    await waitFor(() => {
      if (child.exitCode !== null) throw new Error(`broker exited with status ${child.exitCode}`);
      return fetch(`http://127.0.0.1:${port}/api/info`).then(r => r.ok, () => false);
    }, "the broker to serve /api/info", { timeoutMs: 10_000, intervalMs: 50 });
  } catch (error) {
    child.kill("SIGKILL");
    await child.exited;
    throw new Error("Broker did not start: " + await stderr, { cause: error });
  }
  return { base: `http://127.0.0.1:${port}`, child, stderr, stdout };
}

describe("SIGTERM with connected sessions", () => {
  test("each disconnect write is skipped deliberately with one clear line; no 'presence failed'", async () => {
    const db = await createTestDatabase("g13shut");
    const broker = await spawnBroker(db);
    try {
      const sessions = Object.fromEntries(WORKERS.map(w => [w, crypto.randomUUID() as string]));
      const sockets: WebSocket[] = [];
      for (const w of WORKERS) {
        const headers = { authorization: `Bearer ${tokens[w]}`, "x-ticket-session": sessions[w], "x-ticket-client": "claude-channel" };
        const r = await fetch(`${broker.base}/v1/tools/list_tasks`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: "{}" });
        expect(r.status).toBe(200);
        const ws = new WebSocket(broker.base.replace("http", "ws") + "/v1/events", { headers } as any);
        await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
        sockets.push(ws);
      }
      const check = connect(db, 2);
      try {
        // Every connect has committed (its audit row) before the stop.
        const online = async () => (await check`SELECT count(*)::int AS n FROM events WHERE kind='presence' AND (data->>'online')::boolean`)[0].n;
        await waitFor(async () => await online() >= WORKERS.length, "connects to be recorded", { intervalMs: 20 });
        const before = new Map((await check`SELECT actor, last_seen_at FROM actor_sessions`).map((r: any) => [r.actor, (r.last_seen_at as Date).getTime()]));
        broker.child.kill("SIGTERM");
        expect(await broker.child.exited).toBe(0);
        const log = await broker.stderr + await broker.stdout;
        process.stderr.write(`--- broker output ---\n${log}---\n`);
        // No wait for the connect replays: one the stop cuts off is skipped with its own line.
        expect(log).not.toMatch(/Ticket broker (presence|replay|push)[^\n]*failed/);
        for (const w of WORKERS) expect(log).toContain(`Ticket broker presence: disconnect of ${w} not recorded: the broker is shutting down`);
        // Nothing was written for them: no offline row, last_seen_at unchanged.
        const offline = (await check`SELECT count(*)::int AS n FROM events WHERE kind='presence' AND NOT (data->>'online')::boolean`)[0].n;
        expect(offline).toBe(0);
        const after = new Map((await check`SELECT actor, last_seen_at FROM actor_sessions`).map((r: any) => [r.actor, (r.last_seen_at as Date).getTime()]));
        expect(after).toEqual(before);
      } finally { await check.close(); }
    } finally {
      if (broker.child.exitCode === null) { broker.child.kill(); await broker.child.exited; }
      await dropTestDatabase(db);
    }
  }, 30_000);
});

describe("SIGTERM right after a connect", () => {
  // Each session has operator messages waiting, so its connect replay reads them and writes their
  // delivered_at one by one (queue jobs) while the broker stops: the stop cuts the replay off.
  test("a replay or push cut off by the stop logs one 'skipped' line, no failure line", async () => {
    const db = await createTestDatabase("g13shutr");
    const broker = await spawnBroker(db);
    const check = connect(db, 2);
    try {
      for (const w of WORKERS) {
        await check`INSERT INTO messages(peer, sender, kind, body)
          SELECT ${w}, 'operator', 'chat', 'note ' || n FROM generate_series(1, 300) n`;
      }
      const opened: Promise<unknown>[] = [];
      for (const w of WORKERS) {
        const headers = { authorization: `Bearer ${tokens[w]}`, "x-ticket-session": crypto.randomUUID(), "x-ticket-client": "claude-channel" };
        const ws = new WebSocket(broker.base.replace("http", "ws") + "/v1/events", { headers } as any);
        opened.push(new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; }));
      }
      await Promise.all(opened);
      broker.child.kill("SIGTERM");
      expect(await broker.child.exited).toBe(0);
      const log = await broker.stderr + await broker.stdout;
      process.stderr.write(`--- broker output ---\n${log}---\n`);
      expect(log).not.toMatch(/Ticket broker (presence|replay|push|delivered_at|delivery)[^\n]*(failed|dropped)/);
      expect(log).not.toContain("PostgresError");
      // At least one replay was cut off (300 delivered_at writes each take longer than the stop).
      expect(log).toMatch(/Ticket broker replay of [BCD] skipped: the broker is shutting down/);
      // What the replays did not deliver is still pending: it replays on the next connect.
      const pending = (await check`SELECT count(*)::int AS n FROM messages WHERE delivered_at IS NULL`)[0].n;
      expect(pending).toBeGreaterThan(0);
    } finally {
      await check.close();
      if (broker.child.exitCode === null) { broker.child.kill(); await broker.child.exited; }
      await dropTestDatabase(db);
    }
  }, 30_000);
});

describe("describeError", () => {
  test("the class (also of a RequestError subclass), a Postgres code, the message on one line", () => {
    expect(describeError(new WriteQueueClosed())).toBe("WriteQueueClosed: The broker is shutting down and accepts no new writes.");
    const pg = Object.assign(new Error("canceling statement due to\nstatement timeout"), { name: "PostgresError", code: "57014" });
    expect(describeError(pg)).toBe("PostgresError 57014: canceling statement due to statement timeout");
    expect(describeError(new TypeError("x is not a function"))).toBe("TypeError: x is not a function");
    expect(describeError("a string")).toBe("Unknown error");
    expect(describeError(new Error(""))).toBe("Error");
    expect(describeError(new Error("y".repeat(400))).length).toBeLessThan(330);
  });

  test("secrets are redacted: connection strings, key=value, Bearer, long tokens", () => {
    const token = "0123456789abcdef".repeat(4);
    const line = describeError(new Error(`connect postgres://ticket:hunter2@db.internal:5432/ticket failed; `
      + `password=s3cret token: abc123 Authorization: Bearer xyz.789 key ${token} url https://u:p@h/x`));
    for (const secret of ["hunter2", "s3cret", "abc123", "xyz.789", token, "u:p@"]) expect(line).not.toContain(secret);
    expect(line).toBe("Error: connect postgres://[redacted]@db.internal:5432/ticket failed; password=[redacted] "
      + "token: [redacted] Authorization: Bearer [redacted] key [redacted] url https://[redacted]@h/x");
  });
});

describe("the disconnect write and the closing queue (in process)", () => {
  const dir2 = mkdtempSync(join(tmpdir(), "ticket-g13-shutlog-db-"));
  let dbUrl = "";
  let sql: Sql;
  let auth: Auth;
  beforeAll(async () => {
    provision(join(dir2, "keys"), WORKERS, false);
    auth = new Auth(join(dir2, "keys"));
    dbUrl = await createTestDatabase("g13shutin");
    sql = connect(dbUrl, 5);
    await migrate(sql);
  });
  afterAll(async () => {
    await sql?.close();
    if (dbUrl) await dropTestDatabase(dbUrl);
    rmSync(dir2, { recursive: true, force: true });
  });

  function fakeSocket(actor: string, session: string) {
    return {
      data: { actor, session, client: "claude-channel", account: null, capabilities: new Set<string>(), sent: new Set<number>(),
        replaying: true, backlog: [] } as Watcher,
      readyState: 1,
      send(text: string) { return this.readyState === 1 ? text.length : 0; },
      close() { this.readyState = 3; },
    };
  }
  const lastSeen = async (actor: string) => ((await sql`SELECT last_seen_at FROM actor_sessions WHERE actor=${actor}`)[0].last_seen_at as Date).getTime();
  const offlineRows = async (actor: string) =>
    (await sql`SELECT count(*)::int AS n FROM events WHERE kind='presence' AND actor=${actor} AND NOT (data->>'online')::boolean`)[0].n as number;

  test("a disconnect after the drain started is skipped with one line; one queued before it is written", async () => {
    const queue = new WriteQueue(sql);
    const broker = new Broker(sql, auth, undefined, { queue });
    const [b, c] = [fakeSocket("B", crypto.randomUUID()), fakeSocket("C", crypto.randomUUID())];
    await broker.pin("B", b.data.session, "channel");
    await broker.pin("C", c.data.session, "channel");
    await broker.opened(b as any);
    await broker.opened(c as any);
    const log = spyOn(console, "log");
    const error = spyOn(console, "error");
    const unblock = Promise.withResolvers<void>();
    const jobs: Promise<unknown>[] = [];
    try {
      const seenB = await lastSeen("B");
      // Hold the queue so B's disconnect is accepted (queued) before the drain starts.
      jobs.push(queue.run("blocker", "test", () => unblock.promise));
      b.readyState = 3;
      jobs.push(broker.closed(b as any));
      await waitFor(() => queue.depth === 1, "B's disconnect to enter the queue");
      jobs.push(queue.drain());
      expect(queue.closed).toBe(true);
      c.readyState = 3;
      await broker.closed(c as any);
      unblock.resolve();
      await Promise.all(jobs);
      await broker.settle();
      const lines = log.mock.calls.map(args => args.join(" "));
      expect(lines).toContain("Ticket broker presence: disconnect of C not recorded: the broker is shutting down");
      // B's disconnect was accepted before the drain: its write ran and committed; its audit row
      // (a separate job, refused by the closing queue) is skipped with its own line.
      expect(lines.filter(l => l.includes(" B "))).toEqual(["Ticket broker presence: audit row of B (offline) not recorded: the broker is shutting down"]);
      expect(error.mock.calls.map(args => args.join(" ")).filter(l => l.includes("presence"))).toEqual([]);
      expect(await lastSeen("B")).toBeGreaterThan(seenB);
      expect(await offlineRows("B")).toBe(0);
      expect(await offlineRows("C")).toBe(0);
    } finally {
      unblock.resolve();
      await Promise.allSettled(jobs);
      log.mockRestore();
      error.mockRestore();
    }
  });

  test("a failed presence write logs the actor, the class and the redacted message", async () => {
    const queue = new WriteQueue(sql);
    const broker = new Broker(sql, auth, undefined, { queue });
    const d = fakeSocket("D", crypto.randomUUID());
    await broker.pin("D", d.data.session, "channel");
    await broker.opened(d as any);
    const run = queue.run.bind(queue);
    (queue as any).run = (label: string, ...rest: unknown[]) => label === "presence_disconnect"
      ? Promise.reject(Object.assign(new Error("connection to postgres://ticket:hunter2@db:5432/t lost"), { name: "PostgresError", code: "08006" }))
      : (run as any)(label, ...rest);
    const error = spyOn(console, "error");
    try {
      d.readyState = 3;
      await broker.closed(d as any);
      const lines = error.mock.calls.map(args => args.join(" "));
      expect(lines).toEqual(["Ticket broker presence failed for D: PostgresError 08006: connection to postgres://[redacted]@db:5432/t lost"]);
    } finally {
      error.mockRestore();
      (queue as any).run = run;
      await queue.drain();
    }
  });
});
