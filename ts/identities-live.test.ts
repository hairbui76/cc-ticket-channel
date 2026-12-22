// Identities at runtime (Task 2 of the multi-coordinator plan): the add-admin, add-coordinator,
// rotate, revoke and list-identities CLI commands against a running broker, which reloads on
// NOTIFY identities_changed (and after its LISTEN connection drops) and disconnects the actors
// whose key was revoked or rotated. Real broker subprocess on a throwaway database (TEST_DATABASE_URL).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digest, provision } from "./auth";
import { connect, type Sql } from "./db";
import { brokerEnv, createTestDatabase, dropTestDatabase, root, startBroker, waitFor } from "./testing";

const dir = mkdtempSync(join(tmpdir(), "ticket-identities-live-"));
const keys = join(dir, "keys");
const urlFile = join(dir, "database-url");
let url = "";
let sql: Sql;
let broker: Awaited<ReturnType<typeof startBroker>> | undefined;
let base = "";

const fileToken = (actor: string) => readFileSync(join(keys, `${actor}.token`), "utf8").trim();
const start = async () => {
  broker = await startBroker(keys, url, dir, ["--public-url", "{base}"]);
  base = broker.base;
};
const restartBroker = async () => { await broker?.stop(); await start(); };

function run(...args: string[]) { return runIn(undefined, ...args); }
/** stdin: the password the command reads with --stdin. */
function runIn(stdin: string | undefined, ...args: string[]) {
  return Bun.spawnSync(["bun", "ts/broker.ts", ...args, "--keys", keys, "--database-url-file", urlFile],
    { cwd: root, env: brokerEnv(), stdin: stdin === undefined ? "ignore" : Buffer.from(stdin + "\n"), stdout: "pipe", stderr: "pipe" });
}
/** Run an identity command that must succeed; its stdout (the token for issue and rotate). */
function cli(...args: string[]): string {
  const result = run(...args);
  if (result.exitCode !== 0) throw new Error(`${args.join(" ")} failed: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}
/** Run an identity command that must fail; its stderr. */
function cliFails(...args: string[]): string {
  const result = run(...args);
  expect(result.exitCode).not.toBe(0);
  return result.stderr.toString();
}

const me = (token: string) => fetch(base + "/v1/me", { headers: { authorization: "Bearer " + token } });
const toolAs = (token: string, session: string, op: string, args: unknown) => fetch(`${base}/v1/tools/${op}`, {
  method: "POST", body: JSON.stringify(args),
  headers: { authorization: "Bearer " + token, "x-ticket-session": session, "content-type": "application/json" },
});
const mcpCall = (token: string, name: string) => fetch(base + "/mcp", { method: "POST",
  headers: { authorization: "Bearer " + token, "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }) });

/** An OAuth access token for a coordinator's ID and password through the consent flow (as ts/remote.test.ts). */
async function grant(id: string, password: string): Promise<string> {
  const redirectUri = "http://127.0.0.1:33418/callback";
  const client = await (await fetch(base + "/oauth/register", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ redirect_uris: [redirectUri], client_name: "Live test" }) })).json() as { client_id: string };
  const verifier = randomBytes(32).toString("base64url");
  const authorize = new URL(base + "/oauth/authorize");
  for (const [k, v] of Object.entries({ response_type: "code", client_id: client.client_id, redirect_uri: redirectUri,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", state: "s",
    scope: "tickets", resource: base + "/mcp" })) authorize.searchParams.set(k, v);
  const html = await (await fetch(authorize, { redirect: "manual" })).text();
  const form = new URLSearchParams();
  for (const m of html.matchAll(/<input type="hidden" name="([a-z_]+)" value="([^"]*)">/g)) form.set(m[1], m[2].replace(/&amp;/g, "&"));
  form.set("id", id); form.set("password", password); form.set("action", "approve");
  const redirect = await fetch(base + "/oauth/authorize", { method: "POST", redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" }, body: form });
  expect(redirect.status).toBe(302);
  const code = new URL(redirect.headers.get("location")!).searchParams.get("code")!;
  const exchanged = await fetch(base + "/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: client.client_id,
      redirect_uri: redirectUri }) });
  expect(exchanged.status).toBe(200);
  return (await exchanged.json() as { access_token: string }).access_token;
}

/** Open /v1/events as the token's actor (which pins the session); resolves once open. */
async function openEvents(token: string, session: string) {
  const ws = new WebSocket(base.replace("http", "ws") + "/v1/events", { headers: {
    authorization: "Bearer " + token, "x-ticket-session": session, "x-ticket-client": "claude-channel" } } as any);
  let code: number | undefined;
  ws.onclose = event => { code = event.code; };
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  return { ws, closedWith: (expected: number) => code === expected };
}

beforeAll(async () => {
  provision(keys, ["B", "C"], false);
  url = await createTestDatabase("identities_live");
  sql = connect(url, 2);
  await start();
});
afterAll(async () => {
  await broker?.stop();
  await sql?.close();
  if (url) await dropTestDatabase(url);
  rmSync(dir, { recursive: true, force: true });
});

test("add-coordinator works without a restart, prints the token once and writes nothing to the keys", async () => {
  const before = readdirSync(keys).sort();
  const token = cli("add-coordinator", "c2", "--label", "Coord Two");
  expect(token).toMatch(/^[a-f0-9]{64}$/);
  expect(readdirSync(keys).sort()).toEqual(before);
  await waitFor(async () => (await me(token)).status === 200, "the broker to load c2");
  expect(await (await me(token)).json()).toMatchObject({ actor: "c2", role: "coordinator" });
  // Its token is accepted on the tools API, and it assigns as a coordinator with no restart.
  const session = crypto.randomUUID();
  expect((await toolAs(token, session, "list_tasks", {})).status).toBe(200);
  expect((await toolAs(token, session, "assign_task", { id: "c2-first", worker: "B", body: "x", force: true })).status).toBe(200);
  expect((await sql`SELECT owner FROM tickets WHERE id='c2-first'`)[0].owner).toBe("c2");
  const [row] = await sql`SELECT role, label, key_digest, created_by FROM identities WHERE id='c2'`;
  expect(row).toMatchObject({ role: "coordinator", label: "Coord Two", key_digest: digest(token), created_by: "cli" });
  expect(cliFails("add-coordinator", "C")).toMatch(/already in use/);
  const listed = cli("list-identities");
  expect(listed).toContain("c2\tcoordinator");
  expect(listed).not.toContain(token);
});

test("rotate keeps the ID and its tickets: the old token stops, the new one works, the socket closes", async () => {
  const old = cli("add-coordinator", "c3");
  await waitFor(async () => (await me(old)).status === 200, "the broker to load c3");
  const events = await openEvents(old, crypto.randomUUID());
  await sql`INSERT INTO tickets(id, worker, body, owner) VALUES ('c3-own', 'B', 'x', 'c3')`;
  const fresh = cli("rotate", "c3");
  expect(fresh).toMatch(/^[a-f0-9]{64}$/);
  expect(fresh).not.toBe(old);
  await waitFor(() => events.closedWith(4000), "c3's socket to close with 4000");
  expect((await me(old)).status).toBe(401);
  expect(await (await me(fresh)).json()).toMatchObject({ actor: "c3", role: "coordinator" });
  expect((await sql`SELECT owner FROM tickets WHERE id='c3-own'`)[0].owner).toBe("c3");
  expect((await sql`SELECT count(*)::int n FROM revoked_keys WHERE key_digest=${digest(old)} AND actor='c3'`)[0].n).toBe(1);
  expect((await sql`SELECT count(*)::int n FROM actor_sessions WHERE actor='c3'`)[0].n).toBe(0);
});

test("revoke ends WS, OAuth access, dashboard session and pin in one step", async () => {
  const result = runIn("c4 coordinator password", "add-coordinator", "c4", "--password", "--stdin");
  expect(result.exitCode).toBe(0);
  const token = result.stdout.toString().trim();
  await waitFor(async () => (await me(token)).status === 200, "the broker to load c4");
  const accessToken = await grant("c4", "c4 coordinator password");
  const events = await openEvents(token, crypto.randomUUID());
  expect((await sql`SELECT count(*)::int n FROM actor_sessions WHERE actor='c4'`)[0].n).toBe(1);
  // A dashboard session of c4 (sign-in for coordinators arrives with the dashboard tasks; the row shape is migration 20's).
  await sql`INSERT INTO dashboard_sessions(session_digest, key_digest, expires_at, actor, role)
    VALUES ('s-c4', ${digest(token)}, now() + interval '1 hour', 'c4', 'coordinator')`;
  cli("revoke", "c4");
  await waitFor(() => events.closedWith(4000), "c4's socket to close with 4000");
  expect((await mcpCall(accessToken, "list_tasks")).status).toBe(401);
  expect((await me(token)).status).toBe(401);
  expect((await sql`SELECT count(*)::int n FROM actor_sessions WHERE actor='c4'`)[0].n).toBe(0);
  expect((await sql`SELECT count(*)::int n FROM dashboard_sessions WHERE actor='c4'`)[0].n).toBe(0);
  expect((await sql`SELECT bool_and(revoked) r FROM oauth_tokens WHERE actor='c4'`)[0].r).toBe(true);
  const [row] = await sql`SELECT key_digest, revoked_at, revoked_by FROM identities WHERE id='c4'`;
  expect(row.key_digest).toBeNull();
  expect(row.revoked_at).not.toBeNull();
  expect(row.revoked_by).toBe("cli");
  // A revoked ID gets a new token only through rotate.
  expect(cliFails("add-coordinator", "c4")).toMatch(/already in use/);
  expect(cliFails("revoke", "c4")).toMatch(/already revoked/);
});

test("revoking a file-token actor survives a broker restart", async () => {
  cli("revoke", "C");
  await waitFor(async () => (await me(fileToken("C"))).status === 401, "the broker to drop C's file key");
  await restartBroker();
  expect((await me(fileToken("C"))).status).toBe(401);
  expect((await me(fileToken("B"))).status).toBe(200);
  expect((await sql`SELECT role, key_digest FROM identities WHERE id='C'`)[0]).toEqual({ role: "worker", key_digest: null });
});

test("a row that clashes with a file actor never keeps a revoked token working, and can itself be revoked", async () => {
  const token = cli("add-coordinator", "c5");
  await waitFor(async () => (await me(token)).status === 200, "the broker to load c5");
  // A clashing row (as issued by a CLI that missed an --oauth-config actor): "b" is file worker B, case-folded.
  const clashToken = randomBytes(32).toString("hex");
  await sql.begin(async tx => {
    await tx`INSERT INTO identities(id, role, key_digest, created_by) VALUES ('b', 'coordinator', ${digest(clashToken)}, 'test')`;
    await tx`NOTIFY identities_changed`;
  });
  // A later revoke still takes effect on the live broker.
  cli("revoke", "c5");
  await waitFor(async () => (await me(token)).status === 401, "the broker to drop c5 despite the clashing row");
  expect((await me(clashToken)).status).toBe(401);
  expect((await me(fileToken("B"))).status).toBe(200);
  // Issuing refuses while the clash exists; listing and revoking it work.
  expect(cliFails("add-coordinator", "c6")).toMatch(/clashes/);
  expect(cli("list-identities")).toContain("b\tcoordinator");
  cli("revoke", "b");
  expect((await sql`SELECT key_digest FROM identities WHERE id='b'`)[0].key_digest).toBeNull();
  cli("add-coordinator", "c6");
});

test("the --coordinator file actor can be neither revoked nor rotated", async () => {
  expect(cliFails("revoke", "A")).toMatch(/coordinator/);
  expect(cliFails("rotate", "A")).toMatch(/coordinator/);
  expect((await me(fileToken("A"))).status).toBe(200);
  expect(cliFails("revoke", "nobody")).toMatch(/nobody/);
});

test("the last admin cannot be revoked", async () => {
  const admin1 = cli("add-admin", "admin1");
  expect(cliFails("revoke", "admin1")).toMatch(/last admin/);
  cli("add-admin", "admin2");
  cli("revoke", "admin1");
  expect(cliFails("revoke", "admin2")).toMatch(/last admin/);
  // Admin tokens never work on /v1.
  expect((await me(admin1)).status).toBe(401);
});

test("delete-identity deletes a revoked identity without history and frees its ID; it refuses the rest", async () => {
  const old = cli("add-coordinator", "d7");
  expect(cliFails("delete-identity", "d7")).toContain("delete-identity: Cannot delete d7: Revoke it first");
  expect(cliFails("delete-identity", "A")).toContain("Remove its token file (or OAuth config) and restart the broker");
  expect(cliFails("delete-identity", "nobody")).toMatch(/No issued identity nobody/);
  cli("revoke", "d7");
  await sql`INSERT INTO messages(peer, sender, kind, body) VALUES ('B', 'd7', 'chat', 'hello')`;
  expect(cliFails("delete-identity", "d7")).toContain("Cannot delete d7: has 1 message");
  await sql`DELETE FROM messages WHERE sender = 'd7'`;
  const deleted = run("delete-identity", "d7");
  expect(deleted.exitCode).toBe(0);
  expect(deleted.stdout.toString()).toBe("");
  expect(deleted.stderr.toString()).toContain("delete-identity: d7 deleted");
  expect((await sql`SELECT count(*)::int n FROM identities WHERE id = 'd7'`)[0].n).toBe(0);
  // Its revoked digest stays: the old token can never come back.
  expect((await sql`SELECT count(*)::int n FROM revoked_keys WHERE key_digest = ${digest(old)}`)[0].n).toBe(1);
  const [event] = await sql`SELECT actor, data FROM events WHERE kind = 'identity_deleted' AND data->>'id' = 'd7'`;
  expect([event.actor, event.data]).toEqual(["cli", { id: "d7", by: "cli" }]);
  // The running broker reloads on the NOTIFY: the ID can be issued again, and only the new token works.
  const fresh = cli("add-coordinator", "d7");
  await waitFor(async () => (await me(fresh)).status === 200, "the broker to load the re-issued d7");
  expect((await me(old)).status).toBe(401);
});

test("after its LISTEN connection drops, the broker reloads every identity", async () => {
  // A change written without NOTIFY (as one missed while the connection was down) ...
  const token = randomBytes(32).toString("hex");
  await sql`INSERT INTO identities(id, role, key_digest, created_by) VALUES ('c9', 'coordinator', ${digest(token)}, 'test')`;
  expect((await me(token)).status).toBe(401);
  // ... is loaded once the broker's listener reconnects.
  const killed = await sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
    WHERE datname = current_database() AND query LIKE 'LISTEN%' AND pid <> pg_backend_pid()`;
  expect(killed.length).toBe(1);
  await waitFor(async () => (await me(token)).status === 200, "the broker to reload after reconnecting");
});

test("a restored token file of a deleted worker stays dead across a real restart, also once its ID is issued again", async () => {
  provision(keys, ["F9"], true);
  await restartBroker();
  const old = fileToken("F9");
  expect((await me(old)).status).toBe(200);
  cli("revoke", "F9");
  rmSync(join(keys, "F9.token"));
  cli("delete-identity", "F9");
  // The file comes back (a restored backup): the broker starts, and the token is still refused.
  const restore = () => writeFileSync(join(keys, "F9.token"), old + "\n", { mode: 0o600 });
  restore();
  await restartBroker();
  expect((await me(old)).status).toBe(401);
  // Issued again while the file is away, then the file is back: no clash at the strict start or on a reload.
  rmSync(join(keys, "F9.token"));
  const fresh = cli("add-coordinator", "F9");
  restore();
  await restartBroker();
  expect(await (await me(fresh)).json()).toMatchObject({ actor: "F9", role: "coordinator" });
  expect((await me(old)).status).toBe(401);
  const other = cli("add-coordinator", "after-f9");
  await waitFor(async () => (await me(other)).status === 200, "the broker to reload");
  expect((await me(fresh)).status).toBe(200);
  expect((await me(old)).status).toBe(401);
});
