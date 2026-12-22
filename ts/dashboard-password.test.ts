// Dashboard sign-in by ID and password (admins only), the per-(ID, address) failure limit, changing
// one's own password (keeps this session, ends the others) and an admin's reset (ends the target's
// sessions, clears its limit). Real broker subprocess on a throwaway database (TEST_DATABASE_URL),
// behind --trusted-proxy 127.0.0.1 so a test names its client address in X-Forwarded-For.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digest, passwordMarker, provision } from "./auth";
import { connect, type Sql } from "./db";
import { socketClient, trustedProxies } from "./dashboard";
import { PasswordLimiter } from "./password-limiter";
import { dummyVerifies, warmDummyHash } from "./passwords";
import { brokerEnv, createTestDatabase, dropTestDatabase, provisionAdmin, root, startBroker, TEST_ADMIN_SIGN_IN, TEST_ADMIN_TOKEN,
  waitFor } from "./testing";

const PW = "owner password one";
const PW2 = "owner password two";
const PW3 = "owner password three";
const COORD_PW = "coordinator password";
const REFUSED = { error: "ID or password not accepted" };

const dir = mkdtempSync(join(tmpdir(), "ticket-dashboard-password-"));
const keys = join(dir, "keys");
const urlFile = join(dir, "database-url");
let url = "";
let sql: Sql;
let broker: Awaited<ReturnType<typeof startBroker>> | undefined;
let base = "";
let adminCookie = "";
const adminToken = TEST_ADMIN_TOKEN;

function cli(args: string[], stdin?: string): string {
  const result = Bun.spawnSync(["bun", "ts/broker.ts", ...args, "--keys", keys, "--database-url-file", urlFile],
    { cwd: root, env: brokerEnv(), stdin: stdin === undefined ? "ignore" : Buffer.from(stdin + "\n"), stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`${args.join(" ")} failed: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

const headers = (address?: string, cookie?: string): Record<string, string> => ({
  "content-type": "application/json", "x-ticket-dashboard": "1",
  ...(address ? { "x-forwarded-for": address } : {}), ...(cookie ? { cookie } : {}),
});
// Each sign-in from its own address unless one is given: the per-address gate (burst 20) never interferes.
let addresses = 0;
const signIn = (body: unknown, address = `198.18.${Math.floor(++addresses / 250)}.${addresses % 250 + 1}`) =>
  fetch(base + "/api/session", { method: "POST", body: JSON.stringify(body), headers: headers(address) });
const cookieOf = (response: Response) => response.headers.get("set-cookie")!.split(";")[0];
async function cookieFor(id: string, password: string) {
  const response = await signIn({ id, password });
  expect(response.status).toBe(200);
  return cookieOf(response);
}
const post = (path: string, body: unknown, cookie: string) =>
  fetch(base + path, { method: "POST", body: JSON.stringify(body), headers: headers(undefined, cookie) });
const get = (path: string, cookie: string) => fetch(base + path, { headers: { cookie } });

beforeAll(async () => {
  provision(keys, ["B"], false);
  url = await createTestDatabase("dashboard_password");
  sql = connect(url, 2);
  writeFileSync(urlFile, url + "\n", { mode: 0o600 });
  await provisionAdmin(url);
  cli(["add-admin", "owner", "--password", "--stdin"], PW);
  cli(["add-admin", "owner2", "--password", "--stdin"], PW);
  cli(["add-coordinator", "owner-web", "--password", "--stdin"], COORD_PW);
  broker = await startBroker(keys, url, dir, ["--trusted-proxy", "127.0.0.1"]);
  base = broker.base;
  adminCookie = cookieOf(await signIn(TEST_ADMIN_SIGN_IN, "192.0.2.200"));
});
afterAll(async () => {
  await broker?.stop();
  await sql?.close();
  if (url) await dropTestDatabase(url);
  rmSync(dir, { recursive: true, force: true });
});

describe("PasswordLimiter", () => {
  test("10 failures in 15 minutes block the (case-folded ID, address) pair for 15 minutes", () => {
    const limiter = new PasswordLimiter();
    const t = 1_000_000;
    for (let i = 0; i < 9; i++) limiter.fail("Owner", "a", t + i);
    expect(limiter.check("owner", "a", t + 9)).toBeNull();
    limiter.fail("OWNER", "a", t + 9);
    expect(limiter.check("owner", "a", t + 9)).toBe(15 * 60);
    expect(limiter.check("owner", "b", t + 9)).toBeNull();
    expect(limiter.check("other", "a", t + 9)).toBeNull();
    expect(limiter.check("owner", "a", t + 9 + 15 * 60 * 1000 - 1500)).toBe(2);
    expect(limiter.check("owner", "a", t + 9 + 15 * 60 * 1000)).toBeNull();
  });

  test("failures older than the window do not count; clear forgets every address of the ID", () => {
    const limiter = new PasswordLimiter();
    for (let i = 0; i < 9; i++) limiter.fail("owner", "a", i);
    limiter.fail("owner", "a", 15 * 60 * 1000 + 5);
    expect(limiter.check("owner", "a", 15 * 60 * 1000 + 5)).toBeNull();
    for (let i = 0; i < 10; i++) { limiter.fail("owner", "a", 0); limiter.fail("owner", "b", 0); limiter.fail("owner2", "a", 0); }
    limiter.clear("OWNER");
    expect([limiter.check("owner", "a", 1), limiter.check("owner", "b", 1)]).toEqual([null, null]);
    expect(limiter.check("owner2", "a", 1)).not.toBeNull();
  });

  test("bounded: past the cap, stale pairs and then the least recent go first", () => {
    const limiter = new PasswordLimiter(4);
    for (let i = 0; i < 10; i++) limiter.fail("blocked", "a", 0);
    for (const id of ["p", "q", "r", "s", "t"]) limiter.fail(id, "a", 1);
    expect((limiter as unknown as { pairs: Map<string, unknown> }).pairs.size).toBeLessThanOrEqual(4);
  });
});

test("the dummy hash can be built before the first refusal; warming it is no verify", async () => {
  const before = dummyVerifies();
  await warmDummyHash();
  expect(dummyVerifies()).toBe(before);
});

test("admin signs in with ID and password; token bodies and wrong passwords are refused alike", async () => {
  const ok = await signIn({ id: "owner", password: PW });
  expect(ok.status).toBe(200);
  expect(ok.headers.get("cache-control")).toBe("no-store");
  expect(await ok.json()).toEqual({ actor: "A", label: "A", admin: "owner" });
  // The session row: the identity's stored ID (sign-in is case-folded), role admin, bound to its password marker.
  const cookie = cookieOf(await signIn({ id: "OWNER", password: PW }));
  const [row] = await sql`SELECT actor, role, key_digest FROM dashboard_sessions WHERE session_digest=${digest(cookie.split("=")[1])}`;
  const [owner] = await sql`SELECT password_changed_at FROM identities WHERE id='owner'`;
  expect(row).toEqual({ actor: "owner", role: "admin", key_digest: passwordMarker("owner", owner.password_changed_at) });
  expect((await get("/api/overview", cookie)).status).toBe(200);

  expect(await (await signIn({ id: "owner", password: "wrong password!!" })).json()).toEqual(REFUSED);
  expect(await (await signIn({ id: "nobody", password: PW })).json()).toEqual(REFUSED);
  expect(await (await signIn({ id: "owner-web", password: COORD_PW })).json()).toEqual(REFUSED); // coordinator
  expect(await (await signIn({ id: "A", password: PW })).json()).toEqual(REFUSED); // the file coordinator, no password
  expect(await (await signIn({ id: "B", password: PW })).json()).toEqual(REFUSED); // a worker
  expect(await (await signIn({ id: "not an id!", password: PW })).json()).toEqual(REFUSED);
  for (const body of [{ id: "nobody", password: PW }, { id: "owner", password: "wrong password!!" }]) {
    expect((await signIn(body)).status).toBe(401);
  }
  const token = await signIn({ token: adminToken });
  expect([token.status, await token.json()]).toEqual([400, { error: "Sign in with your ID and password" }]);
  expect((await signIn({ id: "owner" })).status).toBe(400);
  expect((await signIn({ id: "owner", password: 12 })).status).toBe(400);
});

test("10 failures block that ID from that address only", async () => {
  for (let i = 0; i < 10; i++) expect((await signIn({ id: "owner", password: "bad password xx" }, "203.0.113.9")).status).toBe(401);
  const blocked = await signIn({ id: "owner", password: PW }, "203.0.113.9");
  expect(blocked.status).toBe(429);
  const body = await blocked.json();
  expect(body).toEqual({ ...REFUSED, retry_after: expect.any(Number) });
  expect(body.retry_after).toBeGreaterThan(0);
  expect(blocked.headers.get("retry-after")).toBe(String(body.retry_after));
  // Case-folded ID: the same pair.
  expect((await signIn({ id: "Owner", password: PW }, "203.0.113.9")).status).toBe(429);
  expect((await signIn({ id: "owner", password: PW }, "198.51.100.7")).status).toBe(200);
  expect((await signIn({ id: "owner2", password: PW }, "203.0.113.9")).status).toBe(200);
});

test("changing my password keeps this session and ends my other sessions", async () => {
  const a = await cookieFor("owner", PW), b = await cookieFor("owner", PW);
  const wrong = await post("/api/me/password", { old: "not my password", new: PW2 }, a);
  expect(wrong.status).toBe(401);
  expect((await post("/api/me/password", { old: PW, new: "short" }, a)).status).toBe(400);
  expect((await get("/api/overview", b)).status).toBe(200);
  const changed = await post("/api/me/password", { old: PW, new: PW2 }, a);
  expect([changed.status, await changed.json()]).toEqual([200, { ok: true }]);
  expect((await get("/api/overview", a)).status).toBe(200);
  expect((await get("/api/overview", b)).status).toBe(401);
  expect((await signIn({ id: "owner", password: PW })).status).toBe(401);
  expect((await signIn({ id: "owner", password: PW2 })).status).toBe(200);
  const [event] = await sql`SELECT actor, data FROM events WHERE kind='password_changed' ORDER BY id DESC LIMIT 1`;
  expect(event).toEqual({ actor: "owner", data: { id: "owner", by: "owner" } });
});

test("admin reset ends the target's password sessions and clears its failure limit", async () => {
  const other = await cookieFor("owner2", PW);
  for (let i = 0; i < 10; i++) await signIn({ id: "owner2", password: "bad password xx" }, "203.0.113.20");
  expect((await signIn({ id: "owner2", password: PW }, "203.0.113.20")).status).toBe(429);
  expect((await post("/api/identities/owner2/password", { new: "short" }, adminCookie)).status).toBe(400);
  expect((await post("/api/identities/B/password", { new: PW2 }, adminCookie)).status).toBe(400);
  expect((await post("/api/identities/nobody/password", { new: PW2 }, adminCookie)).status).toBe(404);
  const reset = await post("/api/identities/owner2/password", { new: PW2 }, adminCookie);
  expect([reset.status, await reset.json()]).toEqual([200, { ok: true }]);
  expect((await get("/api/overview", other)).status).toBe(401);
  expect((await get("/api/overview", adminCookie)).status).toBe(200);
  expect((await signIn({ id: "owner2", password: PW2 }, "203.0.113.20")).status).toBe(200);
  const [event] = await sql`SELECT actor, data FROM events WHERE kind='password_set' ORDER BY id DESC LIMIT 1`;
  expect(event).toEqual({ actor: "admin", data: { id: "owner2", by: "admin" } });
  // No session: sign in first; no dashboard header: refused.
  expect((await fetch(base + "/api/identities/owner2/password", { method: "POST", body: JSON.stringify({ new: PW3 }),
    headers: { "x-ticket-dashboard": "1", "content-type": "application/json" } })).status).toBe(401);
  expect((await fetch(base + "/api/me/password", { method: "POST", body: JSON.stringify({ old: PW2, new: PW3 }),
    headers: { cookie: adminCookie, "content-type": "application/json" } })).status).toBe(403);
});

test("a CLI set-password (another process) clears the ID's limit once this broker reloads", async () => {
  for (let i = 0; i < 10; i++) await signIn({ id: "owner", password: "bad password xx" }, "203.0.113.30");
  expect((await signIn({ id: "owner", password: PW2 }, "203.0.113.30")).status).toBe(429);
  cli(["set-password", "owner", "--stdin"], PW3);
  await waitFor(async () => (await signIn({ id: "owner", password: PW3 }, "203.0.113.30")).status === 200,
    "the reload to clear owner's limit");
});

test("a token rotation keeps the admin's password sessions; a revoke ends them", async () => {
  const session = await cookieFor("owner2", PW2);
  cli(["rotate", "owner2"]);
  // The reload has happened once a later identity change is loaded.
  const later = cli(["add-coordinator", "c9"]);
  await waitFor(async () => (await fetch(base + "/v1/me", { headers: { authorization: "Bearer " + later } })).status === 200,
    "the broker to load c9");
  expect((await get("/api/overview", session)).status).toBe(200);
  cli(["revoke", "owner2"]);
  await waitFor(async () => (await get("/api/overview", session)).status === 401, "owner2's session to end");
  expect((await signIn({ id: "owner2", password: PW2 })).status).toBe(401);
});

test("a revoke ends the password too: an identity rotated back to life has none until one is set again", async () => {
  // owner2 was revoked above: its password is gone with it.
  expect((await sql`SELECT password_hash, password_changed_at FROM identities WHERE id='owner2'`)[0])
    .toEqual({ password_hash: null, password_changed_at: null });
  cli(["rotate", "owner2"]);
  const later = cli(["add-coordinator", "c10"]);
  await waitFor(async () => (await fetch(base + "/v1/me", { headers: { authorization: "Bearer " + later } })).status === 200,
    "the broker to load c10 (and owner2's rotation before it)");
  expect((await signIn({ id: "owner2", password: PW2 })).status).toBe(401);
  expect((await post("/api/identities/owner2/password", { new: PW3 }, adminCookie)).status).toBe(200);
  expect((await signIn({ id: "owner2", password: PW3 })).status).toBe(200);
});

test("a revoke committed but not yet reloaded refuses sign-in already", async () => {
  cli(["add-admin", "owner4", "--password", "--stdin"], PW);
  await waitFor(async () => (await signIn({ id: "owner4", password: PW })).status === 200, "owner4 to load");
  // No NOTIFY: this broker's Auth still has owner4 live with its marker.
  await sql`UPDATE identities SET revoked_at = now() WHERE id = 'owner4'`;
  expect(await (await signIn({ id: "owner4", password: PW })).json()).toEqual(REFUSED);
});

test("socketClient: CF-Connecting-IP, else the right-most valid X-Forwarded-For entry that is no trusted proxy; else none", () => {
  const trusted = trustedProxies(["10.19.46.1"]);
  const h = (values: Record<string, string>) => new Headers(values);
  expect(socketClient(h({ "cf-connecting-ip": "203.0.113.7", "x-forwarded-for": "198.51.100.1" }), trusted)).toBe("203.0.113.7");
  expect(socketClient(h({ "cf-connecting-ip": "2001:DB8::1" }), trusted)).toBe("2001:db8::1");
  expect(socketClient(h({ "cf-connecting-ip": "not an ip", "x-forwarded-for": "198.51.100.1, 203.0.113.9" }), trusted)).toBe("203.0.113.9");
  expect(socketClient(h({ "x-forwarded-for": "198.51.100.1, 203.0.113.9, 10.19.46.1" }), trusted)).toBe("203.0.113.9");
  // A malformed entry is skipped, never taken for "no address" (that would turn the failure limit off).
  expect(socketClient(h({ "x-forwarded-for": "198.51.100.1, nope" }), trusted)).toBe("198.51.100.1");
  expect(socketClient(h({ "x-forwarded-for": "nope, 203.0.113.9, 10.19.46.1" }), trusted)).toBe("203.0.113.9");
  expect(socketClient(h({ "x-forwarded-for": "203.0.113.9, , 10.19.46.1" }), trusted)).toBe("203.0.113.9");
  // Every valid entry a trusted proxy: the left-most valid one.
  expect(socketClient(h({ "x-forwarded-for": "junk, 10.19.46.1" }), trusted)).toBe("10.19.46.1");
  expect(socketClient(h({ "x-forwarded-for": "nope, also nope" }), trusted)).toBeUndefined();
  expect(socketClient(h({ "x-forwarded-for": "" }), trusted)).toBeUndefined();
  expect(socketClient(h({}), trusted)).toBeUndefined();
});

describe("serve --socket (behind cloudflared)", () => {
  const socket = join(dir, "broker.sock");
  let child: ReturnType<typeof Bun.spawn> | undefined;
  const PW5 = "socket admin password";
  const viaSocket = (body: unknown, extra: Record<string, string> = {}) => fetch("http://localhost/api/session",
    { unix: socket, method: "POST", body: JSON.stringify(body), headers: { ...headers(), ...extra } } as RequestInit);
  beforeAll(async () => {
    cli(["add-admin", "sockadm", "--password", "--stdin"], PW5);
    child = Bun.spawn(["bun", "ts/broker.ts", "serve", "--keys", keys, "--database-url-file", urlFile, "--socket", socket],
      { cwd: root, env: brokerEnv(), stdout: "pipe", stderr: "pipe" });
    let out = "";
    const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
    await waitFor(async () => {
      const { value, done } = await reader.read();
      if (done) throw new Error("socket broker exited: " + out);
      out += new TextDecoder().decode(value);
      return out.includes("Listening on Unix socket");
    }, "the socket broker to listen", { timeoutMs: 30_000 });
    reader.releaseLock();
  });
  afterAll(async () => { child?.kill(); await child?.exited; });

  test("two CF-Connecting-IP clients get separate failure limits", async () => {
    for (let i = 0; i < 10; i++) {
      expect((await viaSocket({ id: "sockadm", password: "bad password xx" }, { "cf-connecting-ip": "203.0.113.40" })).status).toBe(401);
    }
    expect((await viaSocket({ id: "sockadm", password: PW5 }, { "cf-connecting-ip": "203.0.113.40" })).status).toBe(429);
    expect((await viaSocket({ id: "sockadm", password: PW5 }, { "cf-connecting-ip": "203.0.113.41" })).status).toBe(200);
    // X-Forwarded-For when there is no CF-Connecting-IP: its own pair.
    expect((await viaSocket({ id: "sockadm", password: PW5 }, { "x-forwarded-for": "203.0.113.42" })).status).toBe(200);
  });

  test("a request with no resolvable address never blocks the ID for another client", async () => {
    for (let i = 0; i < 12; i++) expect((await viaSocket({ id: "sockadm", password: "bad password xx" })).status).toBe(401);
    expect((await viaSocket({ id: "sockadm", password: PW5 })).status).toBe(200);
    expect((await viaSocket({ id: "sockadm", password: PW5 }, { "cf-connecting-ip": "203.0.113.43" })).status).toBe(200);
  });
});
