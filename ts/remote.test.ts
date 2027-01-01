// End-to-end tests for the remote MCP endpoint and the built-in OAuth server.
// Each run starts the real broker as a subprocess on a free port, on a throwaway PostgreSQL database.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth, digest, provision } from "./auth";
import { connect } from "./db";
import { setPassword } from "./passwords";
import { createTestDatabase, dropTestDatabase, provisionAdmin, root, startBroker, TEST_ADMIN, TEST_ADMIN_SIGN_IN } from "./testing";

const dir = mkdtempSync(join(tmpdir(), "ticket-remote-"));
const keys = join(dir, "keys");
let dbUrl = "";
let base = "";
let broker: Awaited<ReturnType<typeof startBroker>> | undefined;
let tokens: Record<string, string> = {};
let cookie = "";
/** The coordinators' passwords (the consent page takes a coordinator's ID and password). */
const A_PASSWORD = "coordinator A password";
const MASTER_PASSWORD = "coordinator master password";
const signInA = { id: "A", password: A_PASSWORD };

/** Give a coordinator a password in the (migrated) database before its broker starts. */
async function givePassword(databaseUrl: string, keysDir: string, id: string, password: string, coordinator?: string) {
  const sql = connect(databaseUrl, 1);
  try { await setPassword(sql, new Auth(keysDir, undefined, coordinator), id, password, "test"); }
  finally { await sql.close(); }
}

async function start() {
  // Behind --trusted-proxy 127.0.0.1 a request names its client address in X-Forwarded-For (without
  // one the peer is the client, as before): each consent from its own address, so the per-address
  // gate and the per-(ID, address) password limit never interfere between tests.
  broker = await startBroker(keys, dbUrl, dir, ["--public-url", "{base}", "--mcp-allow-origin", "http://localhost:6274",
    "--trusted-proxy", "127.0.0.1"]);
  base = broker.base;
  tokens = Object.fromEntries(["A", "B", "C"].map(a => [a, readFileSync(join(keys, a + ".token"), "utf-8").trim()]));
}

async function stop() {
  await broker?.stop();
}

/** Dashboard call as the operator (used to reset actor session pins between tests). */
async function resetSession(actor: string) {
  const r = await fetch(`${base}/api/actors/${actor}/reset-session`, { method: "POST",
    headers: { cookie, "x-ticket-dashboard": "1" } });
  expect(r.status).toBe(200);
}

beforeAll(async () => {
  const init = Bun.spawnSync(["bun", "ts/broker.ts", "init", "--keys", keys, "--worker", "B", "--worker", "C"], { cwd: root });
  expect(init.exitCode).toBe(0);
  dbUrl = await createTestDatabase("remote");
  // The dashboard signs in with an admin's password: serve loads the admin identity at start.
  await provisionAdmin(dbUrl);
  await givePassword(dbUrl, keys, "A", A_PASSWORD);
  await start();
  const signIn = await fetch(base + "/api/session", { method: "POST",
    headers: { "content-type": "application/json", "x-ticket-dashboard": "1" }, body: JSON.stringify(TEST_ADMIN_SIGN_IN) });
  expect(signIn.status).toBe(200);
  cookie = signIn.headers.get("set-cookie")!.split(";")[0];
});
afterAll(async () => {
  await stop();
  await dropTestDatabase(dbUrl);
  rmSync(dir, { recursive: true, force: true });
});
// One session per actor: every test starts with no pins, as if the owner pressed Reset session.
// The coordinator-master tests swap in their own broker and actors (see the end of this file).
let actorsToReset = ["A", "B", "C"];
beforeEach(async () => { for (const actor of actorsToReset) await resetSession(actor); });

let rpcId = 0;
async function mcp(token: string | undefined, method: string, params?: unknown, extra: Record<string, string> = {}) {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream", ...extra };
  if (token) headers.authorization = "Bearer " + token;
  const body = method.startsWith("notifications/") ? { jsonrpc: "2.0", method, params }
    : { jsonrpc: "2.0", id: ++rpcId, method, params };
  return fetch(base + "/mcp", { method: "POST", headers, body: JSON.stringify(body) });
}
async function call(token: string, name: string, args: unknown = {}) {
  const response = await mcp(token, "tools/call", { name, arguments: args });
  expect(response.status).toBe(200);
  return (await response.json() as any).result;
}

const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};
const redirectUri = "http://127.0.0.1:33418/callback";
let addresses = 0;
const nextAddress = () => `198.18.${Math.floor(++addresses / 250)}.${addresses % 250 + 1}`;
async function register(body: Record<string, unknown> = {}) {
  return fetch(base + "/oauth/register", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": nextAddress() },
    body: JSON.stringify({ redirect_uris: [redirectUri], client_name: "Test <Client>", ...body }) });
}
function authorizeUrl(clientId: string, challenge: string, extra: Record<string, string> = {}) {
  const url = new URL(base + "/oauth/authorize");
  for (const [k, v] of Object.entries({ response_type: "code", client_id: clientId, redirect_uri: redirectUri,
    code_challenge: challenge, code_challenge_method: "S256", state: "xyz", scope: "tickets", resource: base + "/mcp", ...extra })) {
    url.searchParams.set(k, v);
  }
  return url;
}
async function consentForm(url: URL) {
  const page = await fetch(url, { redirect: "manual" });
  expect(page.status).toBe(200);
  const html = await page.text();
  const form = new URLSearchParams();
  for (const m of html.matchAll(/<input type="hidden" name="([a-z_]+)" value="([^"]*)">/g)) {
    form.set(m[1], m[2].replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">"));
  }
  return { html, form };
}
async function submit(form: URLSearchParams, address = nextAddress()) {
  return fetch(base + "/oauth/authorize", { method: "POST", redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": address }, body: form });
}
/** Fill in the consent form's ID and password and approve. */
function approve(form: URLSearchParams, signIn: { id: string; password: string }) {
  form.set("id", signIn.id); form.set("password", signIn.password); form.set("action", "approve");
}
async function token(params: Record<string, string>, headers: Record<string, string> = {}) {
  return fetch(base + "/oauth/token", { method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(params) });
}
/** Full happy path: register, consent with a coordinator's ID and password, exchange the code. */
async function grant(signIn: { id: string; password: string } = signInA) {
  const client = await (await register()).json() as any;
  const { verifier, challenge } = pkce();
  const { form } = await consentForm(authorizeUrl(client.client_id, challenge));
  approve(form, signIn);
  const redirect = await submit(form);
  expect(redirect.status).toBe(302);
  const code = new URL(redirect.headers.get("location")!).searchParams.get("code")!;
  const response = await token({ grant_type: "authorization_code", code, code_verifier: verifier,
    client_id: client.client_id, redirect_uri: redirectUri });
  expect(response.status).toBe(200);
  return { client, code, verifier, ...(await response.json() as any) };
}
/**
 * A grant made by pasting an actor's static token, as the consent page did before passwords: bound
 * to the key's digest, it keeps working until that key is rotated. Inserted as that page stored it.
 */
async function legacyGrant(actor: string, databaseUrl = dbUrl) {
  const client = await (await register()).json() as any;
  const access_token = randomBytes(32).toString("base64url"), refresh_token = randomBytes(32).toString("base64url");
  const family = randomBytes(16).toString("base64url"), expires = Date.now() + 3600e3;
  const sql = connect(databaseUrl, 1);
  try {
    await sql`INSERT INTO oauth_tokens(token_digest,kind,family,client_id,actor,key_digest,resource,scope,expires_at) VALUES
      (${digest(access_token)},'access',${family},${client.client_id},${actor},${digest(tokens[actor])},${base + "/mcp"},'tickets',${expires}),
      (${digest(refresh_token)},'refresh',${family},${client.client_id},${actor},${digest(tokens[actor])},${base + "/mcp"},'tickets',${expires})`;
  } finally { await sql.close(); }
  return { client, access_token, refresh_token };
}

describe("metadata", () => {
  test("protected resource metadata", async () => {
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const r = await fetch(base + path);
      expect(r.status).toBe(200);
      expect(r.headers.get("access-control-allow-origin")).toBe("*");
      const body = await r.json() as any;
      expect(body.resource).toBe(base + "/mcp");
      expect(body.authorization_servers).toEqual([base]);
    }
  });
  test("authorization server metadata", async () => {
    const body = await (await fetch(base + "/.well-known/oauth-authorization-server")).json() as any;
    expect(body.issuer).toBe(base);
    expect(body.code_challenge_methods_supported).toEqual(["S256"]);
    expect(body.registration_endpoint).toBe(base + "/oauth/register");
    expect(body.authorization_response_iss_parameter_supported).toBe(true);
  });
});

test("TICKET_PUBLIC_URL enables the OAuth server like --public-url", async () => {
  const other = await startBroker(keys, dbUrl, dir, [], { TICKET_PUBLIC_URL: "{base}" });
  try {
    const metadata = await fetch(other.base + "/.well-known/oauth-authorization-server");
    expect(metadata.status).toBe(200);
    expect(((await metadata.json()) as any).issuer).toBe(other.base);
  } finally { await other.stop(); }
  const none = await startBroker(keys, dbUrl, dir, [], { TICKET_PUBLIC_URL: "" });
  try { expect((await fetch(none.base + "/.well-known/oauth-authorization-server")).status).toBe(404); }
  finally { await none.stop(); }
});

describe("coordinator label", () => {
  test("defaults to A: /api/info, /api/me and the /mcp instructions", async () => {
    expect(await (await fetch(base + "/api/info")).json()).toEqual({ coordinator: { actor: "A", label: "A" }, write_queue: expect.any(Object) });
    expect(await (await fetch(base + "/api/me", { headers: { cookie } })).json()).toEqual({ actor: "A", label: "A", admin: TEST_ADMIN });
    const init = await (await mcp(tokens.A, "initialize", {})).json() as any;
    expect(init.result.instructions).toStartWith("You are coordinator A of a ticket broker.");
  });

  test("--coordinator-label and TICKET_COORDINATOR_LABEL rename A in the UI and /mcp only", async () => {
    await stop();
    try {
      for (const [extra, env] of [[["--coordinator-label", "master"], {}], [[], { TICKET_COORDINATOR_LABEL: "master" }]] as const) {
        const other = await startBroker(keys, dbUrl, dir, [...extra], { ...env });
        try {
          expect(await (await fetch(other.base + "/api/info")).json()).toEqual({ coordinator: { actor: "A", label: "master" }, write_queue: expect.any(Object) });
          const signIn = await fetch(other.base + "/api/session", { method: "POST",
            headers: { "content-type": "application/json", "x-ticket-dashboard": "1" }, body: JSON.stringify(TEST_ADMIN_SIGN_IN) });
          expect(await signIn.json()).toEqual({ actor: "A", label: "master", admin: TEST_ADMIN });
          const own = signIn.headers.get("set-cookie")!.split(";")[0];
          expect(await (await fetch(other.base + "/api/me", { headers: { cookie: own } })).json()).toEqual({ actor: "A", label: "master", admin: TEST_ADMIN });
          await fetch(other.base + "/api/actors/A/reset-session", { method: "POST", headers: { cookie: own, "x-ticket-dashboard": "1" } });
          const init = await (await fetch(other.base + "/mcp", { method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer " + tokens.A },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) })).json() as any;
          expect(init.result.instructions).toStartWith("You are coordinator master (actor A) of a ticket broker.");
          // The protocol keeps the ID: the pin, the conversations and tools still say A.
          const sessions = await (await fetch(other.base + "/api/sessions", { headers: { cookie: own } })).json() as any[];
          expect(sessions.map(s => s.actor)).toContain("A");
          await fetch(other.base + "/api/actors/A/reset-session", { method: "POST", headers: { cookie: own, "x-ticket-dashboard": "1" } });
          // Token statistics key rows by the actor ID and label the coordinator's row with its name.
          const posted = await fetch(other.base + "/v1/tokens", { method: "POST", headers: { "content-type": "application/json",
            authorization: "Bearer " + tokens.A, "x-ticket-session": crypto.randomUUID() },
            body: JSON.stringify({ events: [{ key: crypto.randomUUID(), at: new Date().toISOString(), model: null, input: 5, output: 1 }] }) });
          expect(posted.status).toBe(200);
          const stats = await (await fetch(other.base + "/api/tokens?range=24h&group=actor", { headers: { cookie: own } })).json() as any;
          expect(stats.rows.find((r: any) => r.key === "A")).toMatchObject({ key: "A", label: "master" });
          await fetch(other.base + "/api/actors/A/reset-session", { method: "POST", headers: { cookie: own, "x-ticket-dashboard": "1" } });
        } finally { await other.stop(); }
      }
      // A label that names another actor, or spans lines, is refused at startup.
      for (const label of ["b", "two\nlines", "x".repeat(41)]) {
        await expect(startBroker(keys, dbUrl, dir, ["--coordinator-label", label])).rejects.toThrow("Broker did not start");
      }
    } finally {
      await start();
      const signIn = await fetch(base + "/api/session", { method: "POST",
        headers: { "content-type": "application/json", "x-ticket-dashboard": "1" }, body: JSON.stringify(TEST_ADMIN_SIGN_IN) });
      cookie = signIn.headers.get("set-cookie")!.split(";")[0];
    }
  });
});

describe("/mcp presence", () => {
  const dashboard = async (path: string) => (await fetch(base + path, { headers: { cookie } })).json() as Promise<any>;

  test("an actor used through /mcp is online with client mcp; no presence rows; last_seen_at is throttled", async () => {
    const offline = (await dashboard("/api/conversations")).find((c: any) => c.peer === "A");
    expect(offline).toMatchObject({ online: false });
    expect((await mcp(tokens.A, "ping")).status).toBe(200);
    expect((await mcp(tokens.B, "ping")).status).toBe(200);
    const a = (await dashboard("/api/conversations")).find((c: any) => c.peer === "A");
    const seen: string = a.last_seen;
    expect(typeof seen).toBe("string");
    expect(a).toMatchObject({ online: true, client: "mcp" });
    const pin = (await dashboard("/api/sessions")).find((s: any) => s.actor === "A");
    expect(pin).toMatchObject({ kind: "mcp", online: true, last_seen_at: seen });
    const b = (await dashboard("/api/overview")).workers.find((w: any) => w.id === "B");
    expect(b).toMatchObject({ online: true, client: "mcp", session: { kind: "mcp", online: true } });
    // B is online, so its queued ticket is not flagged as waiting for an offline worker.
    expect((await call(tokens.A, "assign_task", { id: "mcp-presence-1", worker: "B", body: "x" })).isError).toBeUndefined();
    const attention = (await dashboard("/api/overview")).attention.filter((i: any) => i.ticket_id === "mcp-presence-1");
    expect(attention).toEqual([]);
    expect((await call(tokens.B, "claim_task", { id: "mcp-presence-1" })).structuredContent.claimed_now).toBe(true);
    await call(tokens.B, "finish_task", { id: "mcp-presence-1", status: "done", result: "ok" });
    await call(tokens.A, "ack_result", { id: "mcp-presence-1" });
    // More requests within 30 s do not move last_seen_at.
    await Bun.sleep(20);
    for (let i = 0; i < 3; i++) expect((await mcp(tokens.A, "ping")).status).toBe(200);
    expect((await dashboard("/api/sessions")).find((s: any) => s.actor === "A").last_seen_at).toBe(seen);
    expect((await dashboard("/api/events?kind=presence&actor=A")).events).toEqual([]);
    expect((await dashboard("/api/events?kind=presence&actor=B")).events).toEqual([]);
  });
});

describe("/mcp with static bearer tokens", () => {
  test("assign_task to an unavailable worker is a tool error; force assigns and is audited; list_workers shows why", async () => {
    // C has never connected and has no pin: offline.
    const workers = (await call(tokens.A, "list_workers")).structuredContent.workers;
    expect(workers.find((w: any) => w.id === "C")).toMatchObject({ available: false, kind: "offline", reason: "offline" });
    const refused = await call(tokens.A, "assign_task", { id: "mcp-av-1", worker: "C", body: "x" });
    expect(refused).toEqual({ content: [{ type: "text", text: "worker unavailable: offline" }], isError: true });
    const forced = await call(tokens.A, "assign_task", { id: "mcp-av-1", worker: "C", body: "x", force: true });
    expect(forced.isError).toBeUndefined();
    expect(forced.structuredContent).toMatchObject({ id: "mcp-av-1", worker: "C", status: "queued" });
    const events = await (await fetch(`${base}/api/events?ticket_id=mcp-av-1&kind=assign_forced`, { headers: { cookie } })).json() as any;
    expect(events.events[0]).toMatchObject({ actor: "A", data: { worker: "C", reason: "offline", by: "A" } });
    const tools = ((await (await mcp(tokens.A, "tools/list")).json()) as any).result.tools;
    const assign = tools.find((t: any) => t.name === "assign_task");
    expect(assign.inputSchema.properties.force).toEqual({ type: "boolean" });
    expect(assign.description).toContain("Refused with 409 when the worker is unavailable");
    expect(assign.description).toContain("force:true only on the operator's explicit instruction");
    expect(tools.find((t: any) => t.name === "list_workers").description).toContain("Check available and reason before assigning");
  });

  test("401 challenge points at resource metadata", async () => {
    const r = await mcp(undefined, "initialize", {});
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain(`resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`);
    expect((await mcp("not-a-token", "ping")).status).toBe(401);
  });
  test("initialize negotiates the protocol version", async () => {
    const r = await (await mcp(tokens.A, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } })).json() as any;
    expect(r.result.protocolVersion).toBe("2025-06-18");
    expect(r.result.capabilities.tools).toBeDefined();
    expect(r.result.instructions).toContain("coordinator A");
    const latest = await (await mcp(tokens.A, "initialize", { protocolVersion: "1999-01-01" })).json() as any;
    expect(latest.result.protocolVersion).toBe("2025-11-25");
  });
  test("plugin 0.24.2: serverInfo, the tiers, ask_master, continue and worker guidance, and the tool schemas", async () => {
    const { ASK_MASTER_POLICY, CONTINUE_POLICY, FILES_POLICY, SELF_REVIEW_POLICY, TIER_POLICY } = await import("./mcp");
    const plugin = JSON.parse(readFileSync(join(root, ".claude-plugin/plugin.json"), "utf8"));
    expect(plugin.version).toBe("0.24.2");
    const r = await (await mcp(tokens.A, "initialize", { protocolVersion: "2025-06-18" })).json() as any;
    expect(r.result.serverInfo).toEqual({ name: "ticket-channel", title: "Ticket Channel", version: plugin.version });
    for (const text of [TIER_POLICY, ASK_MASTER_POLICY, CONTINUE_POLICY, "Nothing is pushed to this connection: call inbox", "release_lease",
      "reassign_task", "cancel_task", "Answer the operator with reply"]) expect(r.result.instructions).toContain(text);
    // set_worker_model is admin only: neither the tier guidance nor the tool list offers it to a coordinator.
    expect(TIER_POLICY).not.toContain("set_worker_model");
    expect(r.result.instructions).not.toContain("set_worker_model");
    const worker = await (await mcp(tokens.B, "initialize", {})).json() as any;
    expect(worker.result.instructions).not.toContain(TIER_POLICY);
    expect(r.result.instructions).not.toContain(SELF_REVIEW_POLICY);
    expect(r.result.instructions).not.toContain(FILES_POLICY);
    // Goal 15: the coordinator sends a fix round to the same worker with continue_of; workers self-review (owner rule R2).
    expect(CONTINUE_POLICY).toContain("assign the fix to the SAME worker with continue_of: <the original ticket id>");
    expect(CONTINUE_POLICY).toContain("never for unrelated work");
    expect(CONTINUE_POLICY).toContain("continue_of changes no other rule: availability, leases, force");
    expect(SELF_REVIEW_POLICY).toContain("fix only within its scope and paths");
    expect(worker.result.instructions).toContain(SELF_REVIEW_POLICY);
    expect(worker.result.instructions).toContain(FILES_POLICY);
    expect(worker.result.instructions).not.toContain(CONTINUE_POLICY);
    expect(worker.result.instructions).not.toContain("answer_question");
    const tools = Object.fromEntries(((await (await mcp(tokens.A, "tools/list")).json() as any).result.tools as any[]).map(t => [t.name, t]));
    expect(tools.assign_task.inputSchema.properties.tier.enum).toEqual(["S", "M", "L"]);
    expect(tools.assign_task.description).toContain("give one on every assignment");
    expect(tools.assign_task.inputSchema.properties.effort.description).toContain("Codex whatever the model offers, xhigh and max included");
    expect(tools.set_worker_model).toBeUndefined();
    expect(tools.answer_question.description).toContain("never a secret");
    // The Code Mode execute description lists assign_task's optional fields, continue_of included (g15).
    expect(tools.execute.description).toContain("assign_task with optional paths, repo, tier and continue_of");
    // set_session takes if_unset over MCP as over /v1 (the schema is closed, so a client sends only what it lists).
    const workerTools = Object.fromEntries(((await (await mcp(tokens.B, "tools/list")).json() as any).result.tools as any[]).map(t => [t.name, t]));
    expect(workerTools.set_session.inputSchema).toMatchObject({ required: ["id", "session"], additionalProperties: false,
      properties: { if_unset: { type: "boolean" } } });
    expect(Object.keys(workerTools.set_session.inputSchema.properties).sort()).toEqual(["id", "if_unset", "session"]);
    // Not a coordinator tool: a call is an unknown tool.
    const refused = await (await mcp(tokens.A, "tools/call", { name: "set_worker_model",
      arguments: { worker: "B", model: "claude-sonnet-5-5", effort: "high" } })).json() as any;
    expect(refused.error.message).toBe("Unknown tool for this identity");
  });
  test("set_session if_unset through MCP tools/call: kept when a session is recorded, written when none is, a non-boolean refused", async () => {
    expect((await call(tokens.A, "assign_task", { id: "t-ifu", worker: "B", body: "x", force: true })).isError).toBeFalsy();
    expect((await call(tokens.B, "claim_task", { id: "t-ifu" })).structuredContent.claimed_now).toBe(true);
    expect((await call(tokens.B, "set_session", { id: "t-ifu", session: "first", if_unset: true })).structuredContent)
      .toEqual({ id: "t-ifu", session: "first" });
    expect((await call(tokens.B, "set_session", { id: "t-ifu", session: "resumed", if_unset: true })).structuredContent)
      .toEqual({ id: "t-ifu", session: "first" });
    const bad = await call(tokens.B, "set_session", { id: "t-ifu", session: "x", if_unset: "yes" });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toBe("if_unset must be a boolean");
    expect((await call(tokens.B, "set_session", { id: "t-ifu", session: "fresh" })).structuredContent).toEqual({ id: "t-ifu", session: "fresh" });
    expect((await call(tokens.A, "get_task", { id: "t-ifu" })).structuredContent.agent_session).toBe("fresh");
  });
  test("transport edges", async () => {
    expect((await mcp(tokens.A, "notifications/initialized")).status).toBe(202);
    expect((await fetch(base + "/mcp", { headers: { authorization: "Bearer " + tokens.A } })).status).toBe(405);
    const batch = await fetch(base + "/mcp", { method: "POST", headers: { authorization: "Bearer " + tokens.A, "content-type": "application/json" },
      body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }]) });
    expect(batch.status).toBe(400);
    expect((await mcp(tokens.A, "ping", {}, { "mcp-protocol-version": "1999-01-01" })).status).toBe(400);
    expect(((await (await mcp(tokens.A, "resources/list")).json()) as any).error.code).toBe(-32601);
  });
  test("origin check", async () => {
    expect((await mcp(tokens.A, "ping", {}, { origin: "https://evil.example" })).status).toBe(403);
    const ok = await mcp(tokens.A, "ping", {}, { origin: "http://localhost:6274" });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("access-control-allow-origin")).toBe("http://localhost:6274");
    expect((await mcp(tokens.A, "ping", {}, { origin: base })).status).toBe(200);
  });
  test("tools are filtered by role", async () => {
    const tools = async (t: string) => ((await (await mcp(t, "tools/list")).json()) as any).result.tools as
      { name: string; description: string }[];
    const names = (entries: Awaited<ReturnType<typeof tools>>) => entries.map(entry => entry.name).sort();
    const coordinatorTools = await tools(tokens.A);
    expect(names(coordinatorTools)).toEqual(["ack_result", "answer_question", "assign_task", "cancel_task", "ci_status", "execute", "get_task", "inbox", "list_tasks", "list_workers",
      "message_ticket", "reassign_task", "release_lease", "reply", "reset_worker", "search_tickets"]);
    expect(coordinatorTools.find(tool => tool.name === "execute")?.description).toContain("message_ticket");
    expect(names(await tools(tokens.B))).toEqual(["ci_status", "claim_task", "execute", "finish_task", "get_task", "list_tasks", "reply", "search_tickets", "set_session"]);
    const denied = await (await mcp(tokens.B, "tools/call", { name: "assign_task", arguments: {} })).json() as any;
    expect(denied.error.code).toBe(-32602);
    const messageDenied = await (await mcp(tokens.B, "tools/call", { name: "message_ticket",
      arguments: { ticket_id: "t-1", body: "update" } })).json() as any;
    expect(messageDenied.error.code).toBe(-32602);
  });
  test("tool calls and tool errors", async () => {
    const workers = await call(tokens.A, "list_workers");
    expect(workers.structuredContent.workers.map((w: any) => w.id)).toEqual(["B", "C"]);
    const bad = await call(tokens.A, "assign_task", { id: "t-bad", worker: "nobody", body: "x" });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toBe("Unknown worker ID");
    const batch = await call(tokens.A, "execute", { code: 'ticket.call("list_workers", {}); ticket.call("list_tasks", {limit: 1})' });
    expect(batch.structuredContent.results).toHaveLength(2);
  });
  test("reassign_task and cancel_task: queued only, errors as tool errors, results as structured content", async () => {
    // C is offline (never connected): a reassignment to it is refused unless forced.
    await call(tokens.A, "assign_task", { id: "mcp-g10-1", worker: "B", body: "x", force: true });
    expect(await call(tokens.A, "reassign_task", { id: "mcp-g10-1", worker: "C" }))
      .toEqual({ content: [{ type: "text", text: "worker unavailable: offline" }], isError: true });
    const moved = await call(tokens.A, "reassign_task", { id: "mcp-g10-1", worker: "C", force: true });
    expect(moved.structuredContent).toMatchObject({ id: "mcp-g10-1", worker: "C", status: "queued" });
    const cancelled = await call(tokens.A, "cancel_task", { id: "mcp-g10-1", reason: "plans changed" });
    expect(cancelled.structuredContent).toMatchObject({ id: "mcp-g10-1", status: "cancelled", acknowledged: 1, result: null });
    expect(await call(tokens.A, "cancel_task", { id: "mcp-g10-1", reason: "again" })).toEqual({ content: [{ type: "text",
      text: "ticket mcp-g10-1 is cancelled; use Stop for a running ticket" }], isError: true });
    const denied = await (await mcp(tokens.B, "tools/call", { name: "cancel_task", arguments: { id: "mcp-g10-1", reason: "x" } })).json() as any;
    expect(denied.error.code).toBe(-32602);
  });
  test("full ticket round trip and WebSocket push", async () => {
    const ws = new WebSocket(base.replace("http", "ws") + "/v1/events",
      { headers: { authorization: "Bearer " + tokens.B, "x-ticket-session": crypto.randomUUID() } } as any);
    const event = new Promise<any>((resolve, reject) => {
      ws.onmessage = e => resolve(JSON.parse(String(e.data)));
      ws.onerror = reject;
    });
    await new Promise(resolve => { ws.onopen = resolve; });
    await call(tokens.A, "assign_task", { id: "t-1", worker: "B", body: "say hi" });
    expect(await event).toMatchObject({ id: "t-1", worker: "B", kind: "assigned" });
    ws.close();
    // B's watcher session holds the pin; /mcp is a different session for B until it is reset.
    const pinned = await (await mcp(tokens.B, "ping")).json() as any;
    expect(pinned.error).toBe("B is pinned to another session; reset it from the dashboard");
    await resetSession("B");
    expect((await call(tokens.B, "claim_task", { id: "t-1" })).structuredContent).toMatchObject({ claimed_now: true, body: "say hi" });
    const message = await call(tokens.A, "message_ticket", { ticket_id: "t-1", body: "Keep it brief" });
    expect(message.structuredContent).toMatchObject({ ticket_id: "t-1", worker: "B" });
    expect((await call(tokens.A, "execute", {
      code: 'ticket.call("message_ticket", {ticket_id: "t-1", body: "Mention the result"})',
    })).structuredContent.results).toMatchObject([{ operation: "message_ticket", result: { ticket_id: "t-1", worker: "B" } }]);
    await call(tokens.B, "finish_task", { id: "t-1", status: "done", result: "hi" });
    expect((await call(tokens.A, "get_task", { id: "t-1" })).structuredContent).toMatchObject({ status: "done", result: "hi" });
    expect((await call(tokens.A, "ack_result", { id: "t-1" })).structuredContent.acknowledged).toBe(1);
  });
});

describe("OAuth", () => {
  test("dynamic client registration validation", async () => {
    expect((await register({ redirect_uris: ["http://evil.example/cb"] })).status).toBe(400);
    expect((await register({ redirect_uris: ["https://ok.example/cb#frag"] })).status).toBe(400);
    expect((await register({ token_endpoint_auth_method: "private_key_jwt" })).status).toBe(400);
    expect((await register({ grant_types: ["client_credentials"] })).status).toBe(400);
    const r = await register();
    expect(r.status).toBe(201);
    const body = await r.json() as any;
    expect(body.client_id).toStartWith("tc_");
    expect(body.client_secret).toBeUndefined();
  });
  test("authorize GET rejects bad requests", async () => {
    const client = await (await register()).json() as any;
    const { challenge } = pkce();
    const unknown = await fetch(authorizeUrl("tc_nope", challenge), { redirect: "manual" });
    expect(unknown.status).toBe(400);
    const wrongRedirect = await fetch(authorizeUrl(client.client_id, challenge, { redirect_uri: "https://evil.example/cb" }), { redirect: "manual" });
    expect(wrongRedirect.status).toBe(400);
    expect(wrongRedirect.headers.get("location")).toBeNull();
    const noPkce = await fetch(authorizeUrl(client.client_id, challenge, { code_challenge_method: "plain" }), { redirect: "manual" });
    expect(noPkce.status).toBe(302);
    expect(new URL(noPkce.headers.get("location")!).searchParams.get("error")).toBe("invalid_request");
    const page = await fetch(authorizeUrl(client.client_id, challenge), { redirect: "manual" });
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(page.headers.get("content-security-policy")).toContain("http://127.0.0.1:33418");
    expect(await page.text()).toContain("Test &lt;Client&gt;");
  });
  test("consent: wrong password, a pasted token, a worker, tampered CSRF, deny", async () => {
    const client = await (await register()).json() as any;
    const { challenge } = pkce();
    const { form } = await consentForm(authorizeUrl(client.client_id, challenge));
    const wrong = new URLSearchParams(form); approve(wrong, { id: "A", password: "not the password" });
    const refused = await submit(wrong);
    expect(refused.status).toBe(401);
    expect(await refused.text()).toContain("ID or password not accepted");
    // Tokens no longer sign in here, a coordinator's or a worker's; workers have no password.
    const pasted = new URLSearchParams(form); pasted.set("actor_token", tokens.A); pasted.set("action", "approve");
    expect((await submit(pasted)).status).toBe(401);
    const worker = new URLSearchParams(form); approve(worker, { id: "B", password: A_PASSWORD });
    expect((await submit(worker)).status).toBe(401);
    const tampered = new URLSearchParams(form); tampered.set("csrf", "abc.def"); approve(tampered, signInA);
    expect((await submit(tampered)).status).toBe(400);
    const deny = new URLSearchParams(form); deny.set("action", "deny");
    const r = await submit(deny);
    expect(r.status).toBe(302);
    const location = new URL(r.headers.get("location")!);
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("state")).toBe("xyz");
    expect(location.searchParams.get("iss")).toBe(base);
  });
  test("code exchange, PKCE and code replay", async () => {
    const client = await (await register()).json() as any;
    const { verifier, challenge } = pkce();
    const { form } = await consentForm(authorizeUrl(client.client_id, challenge));
    approve(form, signInA);
    const code = new URL((await submit(form)).headers.get("location")!).searchParams.get("code")!;
    const badVerifier = await token({ grant_type: "authorization_code", code, code_verifier: pkce().verifier, client_id: client.client_id, redirect_uri: redirectUri });
    expect(badVerifier.status).toBe(400);
    expect(((await badVerifier.json()) as any).error).toBe("invalid_grant");
    // The code was consumed by the failed attempt; a fresh grant works and its replay revokes the family.
    const g = await grant();
    expect(g.token_type).toBe("Bearer");
    expect((await mcp(g.access_token, "ping")).status).toBe(200);
    const replay = await token({ grant_type: "authorization_code", code: g.code, code_verifier: g.verifier, client_id: g.client.client_id, redirect_uri: redirectUri });
    expect(replay.status).toBe(400);
    expect((await mcp(g.access_token, "ping")).status).toBe(401);
    void verifier;
  });
  test("OAuth access token works on /mcp only, as the signed-in coordinator", async () => {
    const g = await grant();
    const names = ((await (await mcp(g.access_token, "tools/list")).json()) as any).result.tools.map((t: any) => t.name);
    expect(names).toContain("assign_task");
    const v1 = await fetch(base + "/v1/tools/list_tasks", { method: "POST",
      headers: { authorization: "Bearer " + g.access_token, "x-ticket-session": crypto.randomUUID() }, body: "{}" });
    expect(v1.status).toBe(401);
  });
  test("refresh rotation and reuse detection", async () => {
    const g = await grant();
    const r1 = await token({ grant_type: "refresh_token", refresh_token: g.refresh_token, client_id: g.client.client_id });
    expect(r1.status).toBe(200);
    const fresh = await r1.json() as any;
    expect(fresh.refresh_token).not.toBe(g.refresh_token);
    expect((await mcp(fresh.access_token, "ping")).status).toBe(200);
    const reuse = await token({ grant_type: "refresh_token", refresh_token: g.refresh_token, client_id: g.client.client_id });
    expect(reuse.status).toBe(400);
    expect((await mcp(fresh.access_token, "ping")).status).toBe(401);
    const stolen = await token({ grant_type: "refresh_token", refresh_token: fresh.refresh_token, client_id: g.client.client_id });
    expect(stolen.status).toBe(400);
  });
  test("revocation", async () => {
    const g = await grant();
    const r = await fetch(base + "/oauth/revoke", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: g.access_token, client_id: g.client.client_id }) });
    expect(r.status).toBe(200);
    expect((await mcp(g.access_token, "ping")).status).toBe(401);
  });
  test("confidential clients must authenticate", async () => {
    const client = await (await register({ token_endpoint_auth_method: "client_secret_basic" })).json() as any;
    expect(client.client_secret).toBeString();
    const { verifier, challenge } = pkce();
    const { form } = await consentForm(authorizeUrl(client.client_id, challenge));
    approve(form, signInA);
    const code = new URL((await submit(form)).headers.get("location")!).searchParams.get("code")!;
    const params = { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri };
    expect((await token({ ...params, client_id: client.client_id })).status).toBe(401);
    const basic = "Basic " + Buffer.from(`${encodeURIComponent(client.client_id)}:${encodeURIComponent(client.client_secret)}`).toString("base64");
    expect((await token(params, { authorization: basic })).status).toBe(200);
  });
  test("rotating an actor's static key revokes the OAuth grants made by pasting it", async () => {
    const g = await legacyGrant("C");
    expect((await mcp(g.access_token, "ping")).status).toBe(200);
    await stop();
    writeFileSync(join(keys, "C.token"), randomBytes(32).toString("hex") + "\n", { mode: 0o600 });
    await start();
    expect((await mcp(g.access_token, "ping")).status).toBe(401);
    const refresh = await token({ grant_type: "refresh_token", refresh_token: g.refresh_token, client_id: g.client.client_id });
    expect(refresh.status).toBe(400);
  });
  test("clients that never sign in are pruned after a day", async () => {
    const used = await grant();
    const idle = await (await register()).json() as any;
    const { connect } = await import("./db");
    const { OAuthServer } = await import("./oauth");
    const { Auth } = await import("./auth");
    const handle = connect(dbUrl, 1);
    const server = new OAuthServer(handle, new Auth(keys), base);
    await server.purge(Date.now() + 25 * 60 * 60 * 1000);
    const ids = (await handle`SELECT client_id FROM oauth_clients`).map((r: any) => r.client_id);
    await handle.close();
    expect(ids).toContain(used.client.client_id);
    expect(ids).not.toContain(idle.client_id);
  });
  test("/mcp pins one session per actor: static bearer, OAuth family, refresh keeps the family", async () => {
    expect((await mcp(tokens.A, "ping")).status).toBe(200);
    const g = await grant();
    const rejected = await mcp(g.access_token, "ping");
    expect(rejected.status).toBe(409);
    expect(((await rejected.json()) as any).error).toBe("A is pinned to another session; reset it from the dashboard");
    await resetSession("A");
    expect((await mcp(g.access_token, "ping")).status).toBe(200);
    // A refreshed token keeps its family, so it stays on the same session.
    const fresh = await (await token({ grant_type: "refresh_token", refresh_token: g.refresh_token, client_id: g.client.client_id })).json() as any;
    expect((await mcp(fresh.access_token, "ping")).status).toBe(200);
    // Signing in again creates a new family, which is rejected while pinned.
    const again = await grant();
    expect((await mcp(again.access_token, "ping")).status).toBe(409);
    expect((await mcp(tokens.A, "ping")).status).toBe(409);
    const sessions = await (await fetch(base + "/api/sessions", { headers: { cookie } })).json() as any[];
    const pin = sessions.find(s => s.actor === "A");
    expect(pin.kind).toBe("mcp");
    expect(pin.session_id_short).toMatch(/^mcp:[A-Za-z0-9_-]{8}$/);
  });
  test("OAuth inputs reject NUL and unpaired surrogates instead of failing in the database", async () => {
    const named = await register({ client_name: "bad\u0000name" });
    expect(named.status).toBe(400);
    expect(((await named.json()) as any).error).toBe("invalid_client_metadata");
    expect((await register({ client_name: "lone \ud800" })).status).toBe(400);
    expect((await register({ redirect_uris: ["https://x.example/cb\u0000"] })).status).toBe(400);
    const page = await fetch(base + "/oauth/authorize?client_id=%00&response_type=code", { redirect: "manual" });
    expect(page.status).toBe(400);
    const anonymous = await token({ grant_type: "refresh_token", refresh_token: "x", client_id: "tc_\u0000" });
    expect(anonymous.status).toBe(401);
  });

  // Reuse detection must also cover the pair the winning request just issued.
  test("concurrent refresh with one token: one wins, and the reuse revokes the winner's new pair", async () => {
    for (let round = 0; round < 5; round++) {
      const g = await grant();
      const responses = await Promise.all([1, 2].map(() =>
        token({ grant_type: "refresh_token", refresh_token: g.refresh_token, client_id: g.client.client_id })));
      expect(responses.map(r => r.status).sort()).toEqual([200, 400]);
      const winner = await responses.find(r => r.status === 200)!.json() as any;
      expect((await mcp(winner.access_token, "ping")).status).toBe(401);
      const next = await token({ grant_type: "refresh_token", refresh_token: winner.refresh_token, client_id: g.client.client_id });
      expect(next.status).toBe(400);
    }
  });

  test("concurrent code exchange: one wins, and the replay revokes what it issued", async () => {
    for (let round = 0; round < 5; round++) {
      const client = await (await register()).json() as any;
      const { verifier, challenge } = pkce();
      const { form } = await consentForm(authorizeUrl(client.client_id, challenge));
      approve(form, signInA);
      const code = new URL((await submit(form)).headers.get("location")!).searchParams.get("code")!;
      const responses = await Promise.all([1, 2].map(() => token({ grant_type: "authorization_code", code,
        code_verifier: verifier, client_id: client.client_id, redirect_uri: redirectUri })));
      expect(responses.map(r => r.status).sort()).toEqual([200, 400]);
      const winner = await responses.find(r => r.status === 200)!.json() as any;
      expect((await mcp(winner.access_token, "ping")).status).toBe(401);
    }
  });

  test("too many failed sign-ins lock the form for that (ID, address) pair only", async () => {
    const client = await (await register()).json() as any;
    const { form } = await consentForm(authorizeUrl(client.client_id, pkce().challenge));
    approve(form, { id: "A", password: "y".repeat(16) });
    const here = "203.0.113.70";
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await submit(form, here)).status);
    expect(statuses.slice(0, 10).every(s => s === 401)).toBe(true);
    expect(statuses[10]).toBe(429);
    approve(form, signInA);
    const blocked = await submit(form, here);
    expect(blocked.status).toBe(429);
    expect(await blocked.text()).toContain("ID or password not accepted");
    // No global lock (anyone could lock the owner out): another address still connects.
    expect((await submit(form, "203.0.113.71")).status).toBe(302);
    // The dashboard's password sign-in counts per (ID, address) too.
    const dashboard = await fetch(base + "/api/session", { method: "POST",
      headers: { "content-type": "application/json", "x-ticket-dashboard": "1" }, body: JSON.stringify(TEST_ADMIN_SIGN_IN) });
    expect(dashboard.status).toBe(200);
  });
});

describe("coordinator master (serve --coordinator master)", () => {
  const mdir = mkdtempSync(join(tmpdir(), "ticket-master-"));
  const mkeys = join(mdir, "keys");
  let mdb = "";
  let master: Awaited<ReturnType<typeof startBroker>> | undefined;
  let saved: { base: string; tokens: Record<string, string>; cookie: string } | undefined;
  const v1 = (actor: string, session: string | null = sessionOf(actor)) => ({
    authorization: "Bearer " + tokens[actor], "content-type": "application/json", ...(session ? { "x-ticket-session": session } : {}) });
  const sessions: Record<string, string> = {};
  const sessionOf = (actor: string) => (sessions[actor] ??= crypto.randomUUID());
  async function tool(actor: string, name: string, args: unknown = {}) {
    const r = await fetch(`${base}/v1/tools/${name}`, { method: "POST", headers: v1(actor), body: JSON.stringify(args) });
    return { status: r.status, data: await r.json() as any };
  }
  const dashboard = async (path: string, init: RequestInit = {}) => {
    const r = await fetch(base + path, { ...init, headers: { cookie, "x-ticket-dashboard": "1", "content-type": "application/json", ...init.headers } });
    return { status: r.status, data: await r.json() as any };
  };

  beforeAll(async () => {
    provision(mkeys, ["B", "master-codex"], false, "master");
    mdb = await createTestDatabase("master");
    saved = { base, tokens, cookie };
    await provisionAdmin(mdb);
    await givePassword(mdb, mkeys, "master", MASTER_PASSWORD, "master");
    master = await startBroker(mkeys, mdb, mdir, ["--public-url", "{base}", "--coordinator", "master"]);
    base = master.base;
    tokens = Object.fromEntries(["master", "B", "master-codex"].map(a => [a, readFileSync(join(mkeys, a + ".token"), "utf-8").trim()]));
    const signIn = await fetch(base + "/api/session", { method: "POST",
      headers: { "content-type": "application/json", "x-ticket-dashboard": "1" }, body: JSON.stringify(TEST_ADMIN_SIGN_IN) });
    expect(signIn.status).toBe(200);
    cookie = signIn.headers.get("set-cookie")!.split(";")[0];
    actorsToReset = ["master", "B", "master-codex"];
  });
  afterAll(async () => {
    await master?.stop();
    if (mdb) await dropTestDatabase(mdb);
    rmSync(mdir, { recursive: true, force: true });
    if (saved) ({ base, tokens, cookie } = saved);
    actorsToReset = ["A", "B", "C"];
  });
  beforeEach(() => { for (const actor of Object.keys(sessions)) delete sessions[actor]; });

  test("starts with master.token and no A.token; the default coordinator A then fails; TICKET_COORDINATOR works", async () => {
    expect(existsSync(join(mkeys, "A.token"))).toBe(false);
    expect(existsSync(join(mkeys, "master.token"))).toBe(true);
    await expect(startBroker(mkeys, mdb, mdir)).rejects.toThrow("Broker did not start");
    await expect(startBroker(mkeys, mdb, mdir, ["--coordinator", "B", "--coordinator-label", "master-codex"])).rejects.toThrow("Broker did not start");
    const viaEnv = await startBroker(mkeys, mdb, mdir, [], { TICKET_COORDINATOR: "master" });
    try {
      expect(await (await fetch(viaEnv.base + "/api/info")).json()).toEqual({ coordinator: { actor: "master", label: "master" }, write_queue: expect.any(Object) });
    } finally { await viaEnv.stop(); }
    expect(await (await fetch(base + "/api/info")).json()).toEqual({ coordinator: { actor: "master", label: "master" }, write_queue: expect.any(Object) });
  });

  test("init and add-worker take --coordinator or TICKET_COORDINATOR", () => {
    const run = (args: string[], env: Record<string, string> = {}) => Bun.spawnSync(["bun", "ts/broker.ts", ...args], { cwd: root,
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("TICKET_"))), ...env } });
    const flag = join(mdir, "init-flag");
    expect(run(["init", "--keys", flag, "--coordinator", "master", "--worker", "B"]).exitCode).toBe(0);
    expect(["master.token", "B.token"].every(name => existsSync(join(flag, name)))).toBe(true);
    expect(existsSync(join(flag, "A.token"))).toBe(false);
    // add-worker needs the coordinator's token: without --coordinator it looks for A.token.
    expect(run(["add-worker", "--keys", flag, "--worker", "C"]).exitCode).not.toBe(0);
    expect(run(["add-worker", "--keys", flag, "--worker", "C"], { TICKET_COORDINATOR: "master" }).exitCode).toBe(0);
    expect(existsSync(join(flag, "C.token"))).toBe(true);
    const viaEnv = join(mdir, "init-env");
    expect(run(["init", "--keys", viaEnv, "--worker", "B"], { TICKET_COORDINATOR: "master" }).exitCode).toBe(0);
    expect(existsSync(join(viaEnv, "master.token"))).toBe(true);
    expect(run(["init", "--keys", join(mdir, "init-bad"), "--coordinator", "bad id", "--worker", "B"]).exitCode).not.toBe(0);
  });

  test("GET /v1/me for the coordinator and workers, without a session or a pin", async () => {
    const me = async (actor: string, extra: Record<string, string> = {}) => {
      const r = await fetch(base + "/v1/me", { headers: { authorization: "Bearer " + tokens[actor], ...extra } });
      return { status: r.status, data: await r.json() as any };
    };
    expect(await me("master")).toEqual({ status: 200, data: { actor: "master", coordinator: "master", label: "master", role: "coordinator" } });
    // label: the caller's own (labelOf), for a worker its ID.
    expect(await me("B")).toEqual({ status: 200, data: { actor: "B", coordinator: "master", label: "B", role: "worker" } });
    expect((await me("master-codex")).data.role).toBe("worker");
    expect((await me("B", { "x-ticket-actor": "master" })).status).toBe(403);
    expect((await fetch(base + "/v1/me")).status).toBe(401);
    expect((await fetch(base + "/v1/me", { method: "POST", headers: { authorization: "Bearer " + tokens.B } })).status).toBe(405);
    expect((await dashboard("/api/sessions")).data).toEqual([]);
  });

  test("assign, result push, ack and notes run through master; list_workers excludes master; master-codex is a worker", async () => {
    const workers = await tool("master", "list_workers");
    expect(workers.data.workers.map((w: any) => w.id)).toEqual(["B", "master-codex"]);
    // The coordinator's watcher receives results.
    const ws = new WebSocket(base.replace("http", "ws") + "/v1/events", { headers: v1("master") } as any);
    const events: any[] = [];
    ws.onmessage = e => events.push(JSON.parse(String(e.data)));
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    // The workers' sessions start (a /v1 call pins them), so they are not offline.
    for (const worker of ["B", "master-codex"]) expect((await tool(worker, "list_tasks")).status).toBe(200);
    expect((await tool("master", "assign_task", { id: "m-1", worker: "B", body: "hello" })).status).toBe(200);
    expect((await tool("master", "assign_task", { id: "m-2", worker: "master-codex", body: "codex work" })).status).toBe(200);
    expect((await tool("master", "assign_task", { id: "m-3", worker: "master", body: "self" })).status).toBe(400);
    expect((await tool("B", "claim_task", { id: "m-1" })).data.claimed_now).toBe(true);
    expect((await tool("B", "finish_task", { id: "m-1", status: "done", result: "hi" })).status).toBe(200);
    expect((await tool("master-codex", "claim_task", { id: "m-2" })).data.claimed_now).toBe(true);
    const deadline = Date.now() + 5000;
    while (!events.some(e => e.id === "m-1" && e.kind === "result") && Date.now() < deadline) await Bun.sleep(25);
    expect(events.find(e => e.id === "m-1" && e.kind === "result")).toMatchObject({ worker: "B", status: "done" });
    ws.close();
    expect((await tool("master", "ack_result", { id: "m-1" })).data.acknowledged).toBe(1);
    // Operator chat to a worker about a ticket leaves a note in its owner's (master's) conversation.
    const sent = await dashboard("/api/messages", { method: "POST", body: JSON.stringify({ peer: "B", body: "thanks", ticket_id: "m-1" }) });
    expect(sent.data.note).toMatchObject({ peer: "master", kind: "note", body: "Operator messaged B on m-1: thanks" });
    const conversations = (await dashboard("/api/conversations")).data.map((c: any) => c.peer);
    expect(conversations).toEqual(["master", "B", "master-codex"]);
    expect((await dashboard("/api/overview")).data.workers.map((w: any) => w.id)).toEqual(["B", "master-codex"]);
    // The dashboard assigns as master and audits as the operator.
    const viaDashboard = await dashboard("/api/tickets", { method: "POST", body: JSON.stringify({ id: "m-4", worker: "B", body: "x" }) });
    expect(viaDashboard.status).toBe(200);
  });

  test("worker keys cannot act as the coordinator", async () => {
    for (const actor of ["B", "master-codex"]) {
      expect((await tool(actor, "assign_task", { id: `w-${actor}`, worker: "B", body: "x" })).status).toBe(403);
      expect((await tool(actor, "list_workers")).status).toBe(403);
      // ack_result is coordinator-only; a worker cannot even see another worker's ticket (403 or 404).
      expect([403, 404]).toContain((await tool(actor, "ack_result", { id: "m-1" })).status);
    }
    const spoof = await fetch(`${base}/v1/tools/list_workers`, { method: "POST", body: "{}",
      headers: { ...v1("B"), "x-ticket-actor": "master" } });
    expect(spoof.status).toBe(403);
    const tools = async (token: string) => ((await (await mcp(token, "tools/list")).json()) as any).result.tools.map((t: any) => t.name);
    await resetSession("master"); await resetSession("B");
    expect(await tools(tokens.master)).toContain("assign_task");
    expect(await tools(tokens.B)).not.toContain("assign_task");
    expect(((await (await mcp(tokens.master, "initialize", {})).json()) as any).result.instructions)
      .toStartWith("You are coordinator master of a ticket broker.");
  });

  test("dashboard sign-in accepts only an admin's ID and password, not master; the Coordinator card is master", async () => {
    for (const id of ["B", "master-codex", "master"]) {
      const r = await fetch(base + "/api/session", { method: "POST",
        headers: { "content-type": "application/json", "x-ticket-dashboard": "1" },
        body: JSON.stringify({ id, password: TEST_ADMIN_SIGN_IN.password }) });
      expect(r.status).toBe(401);
    }
    const ok = await fetch(base + "/api/session", { method: "POST",
      headers: { "content-type": "application/json", "x-ticket-dashboard": "1" }, body: JSON.stringify(TEST_ADMIN_SIGN_IN) });
    expect(await ok.json()).toEqual({ actor: "master", label: "master", admin: TEST_ADMIN });
    expect((await dashboard("/api/me")).data).toEqual({ actor: "master", label: "master", admin: TEST_ADMIN });
  });

  test("the /mcp OAuth flow works for master and keeps master-codex a worker", async () => {
    const client = await (await register()).json() as any;
    const { html, form } = await consentForm(authorizeUrl(client.client_id, pkce().challenge));
    expect(html).toContain('autocomplete="username"');
    expect(html).not.toContain(".token");
    // master-codex is a worker: never a password, so it cannot connect here.
    approve(form, { id: "master-codex", password: MASTER_PASSWORD });
    expect((await submit(form)).status).toBe(401);
    const g = await grant({ id: "master", password: MASTER_PASSWORD });
    const listed = await (await mcp(g.access_token, "tools/list")).json() as any;
    expect(listed.result.tools.map((t: any) => t.name)).toContain("assign_task");
    const workers = await call(g.access_token, "list_workers");
    expect(workers.structuredContent.workers.map((w: any) => w.id)).toEqual(["B", "master-codex"]);
    const pin = (await dashboard("/api/sessions")).data.find((s: any) => s.actor === "master");
    expect(pin.kind).toBe("mcp");
    // A grant master-codex made by pasting its token before passwords keeps its worker tools.
    const codex = await legacyGrant("master-codex", mdb);
    const codexTools = await (await mcp(codex.access_token, "tools/list")).json() as any;
    expect(codexTools.result.tools.map((t: any) => t.name)).toContain("claim_task");
    expect(codexTools.result.tools.map((t: any) => t.name)).not.toContain("assign_task");
  });
});

// Wiring review round 2: the per-address limits of the public writes (PublicWriteGate) use the
// client address: the socket peer, or behind a --trusted-proxy the right-most X-Forwarded-For entry
// that is not itself a trusted proxy. Each test failed before its fix.
describe("public-write client address (--trusted-proxy)", () => {
  const pdir = mkdtempSync(join(tmpdir(), "ticket-proxy-"));
  const pkeys = join(pdir, "keys");
  let pdb = "";
  const brokers: Awaited<ReturnType<typeof startBroker>>[] = [];
  beforeAll(async () => {
    provision(pkeys, ["B"], false);
    pdb = await createTestDatabase("proxy");
  });
  afterAll(async () => {
    for (const b of brokers) await b.stop();
    if (pdb) await dropTestDatabase(pdb);
    rmSync(pdir, { recursive: true, force: true });
  });
  async function proxied(...trusted: string[]) {
    const b = await startBroker(pkeys, pdb, pdir, ["--public-url", "{base}", ...trusted.flatMap(ip => ["--trusted-proxy", ip])]);
    brokers.push(b);
    return b.base;
  }
  /** One registration; chunked sends the body without Content-Length (Transfer-Encoding: chunked). */
  function registerAt(at: string, forwarded?: string, chunked = false) {
    const body = JSON.stringify({ redirect_uris: [redirectUri] });
    const headers: Record<string, string> = { "content-type": "application/json", ...(forwarded ? { "x-forwarded-for": forwarded } : {}) };
    const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(body)); c.close(); } });
    return fetch(at + "/oauth/register", { method: "POST", headers, body: chunked ? stream : body }).then(r => r.status);
  }
  /**
   * The registration bucket's burst is 20 per address: 20 are admitted, the 21st gets 429. The 20
   * go in waves of 4 (the gate admits 8 public writes in flight) and the 21st after they are all
   * answered: the bucket refills one token every 6 s, which 21 sequential round trips on a loaded
   * machine (a parallel test run) can exceed.
   */
  async function burst(send: (i: number) => Promise<number>) {
    const statuses: number[] = [];
    for (let wave = 0; wave < 20; wave += 4) {
      statuses.push(...await Promise.all([0, 1, 2, 3].map(j => send(wave + j))));
    }
    statuses.push(await send(20));
    return statuses;
  }
  const admittedThenLimited = [...Array(20).fill(201), 429];
  /** A broker start and 21+ sequential registrations: well past the 5 s default on a loaded machine. */
  const BURST_MS = 30_000;

  test("forwardedClient: the peer unless it is trusted; then the right-most untrusted entry; malformed falls back", async () => {
    const { forwardedClient, trustedProxies } = await import("./dashboard");
    const trusted = trustedProxies(["10.19.46.1", "127.0.0.1"]);
    expect(forwardedClient("203.0.113.5", "198.51.100.1", trusted)).toBe("203.0.113.5");
    expect(forwardedClient("203.0.113.5", null, trusted)).toBe("203.0.113.5");
    expect(forwardedClient("10.19.46.1", "198.51.100.1, 203.0.113.9", trusted)).toBe("203.0.113.9");
    expect(forwardedClient("10.19.46.1", "198.51.100.1, 203.0.113.9, 127.0.0.1", trusted)).toBe("203.0.113.9");
    expect(forwardedClient("::ffff:10.19.46.1", "203.0.113.9", trusted)).toBe("203.0.113.9");
    expect(forwardedClient("10.19.46.1", "2001:DB8::1", trusted)).toBe("2001:db8::1");
    expect(forwardedClient("10.19.46.1", "::ffff:203.0.113.9", trusted)).toBe("203.0.113.9");
    for (const bad of ["", " ", "nope", "203.0.113.9, ", "203.0.113.9,,198.51.100.1", "203.0.113.9:443", "unknown", "1.2.3.4.5"]) {
      expect(forwardedClient("10.19.46.1", bad, trusted)).toBe("10.19.46.1");
    }
    // Every entry trusted: the left-most one (the farthest hop known).
    expect(forwardedClient("10.19.46.1", "127.0.0.1, 10.19.46.1", trusted)).toBe("127.0.0.1");
    expect(forwardedClient(undefined, "203.0.113.9", trusted)).toBeUndefined();
    expect(forwardedClient("10.19.46.1", "203.0.113.9", trustedProxies([]))).toBe("10.19.46.1");
    expect(() => trustedProxies(["10.19.46.0/24"])).toThrow("--trusted-proxy");
    expect(() => trustedProxies(["proxy.example"])).toThrow("--trusted-proxy");
  });

  test("a chunked request keeps its address: the 21st chunked registration from one peer gets 429", async () => {
    const at = await proxied();
    expect(await burst(() => registerAt(at, undefined, true))).toEqual(admittedThenLimited);
  }, BURST_MS);

  test("a spoofed X-Forwarded-For from an untrusted peer is ignored", async () => {
    const at = await proxied("10.19.46.1");
    expect(await burst(i => registerAt(at, `198.51.100.${i}`))).toEqual(admittedThenLimited);
    expect(await registerAt(at, "198.51.100.99", true)).toBe(429);
  }, BURST_MS);

  test("a trusted peer with a chain: the right-most untrusted entry is the client (chunked too)", async () => {
    const at = await proxied("127.0.0.1", "10.19.46.1");
    // The left part of the chain is the client's to forge; only 203.0.113.40 counts.
    expect(await burst(i => registerAt(at, `198.51.100.${i}, 203.0.113.40, 10.19.46.1`, i % 2 === 1))).toEqual(admittedThenLimited);
    expect(await registerAt(at, "203.0.113.40")).toBe(429);
    expect(await registerAt(at, "203.0.113.41, 10.19.46.1", true)).toBe(201);
    expect(await registerAt(at, "203.0.113.42")).toBe(201);
  }, BURST_MS);

  test("a malformed X-Forwarded-For from a trusted peer falls back to the peer", async () => {
    const at = await proxied("127.0.0.1");
    const bad = ["not-an-ip", "203.0.113.60,,", "203.0.113.60:80", ""];
    expect(await burst(i => registerAt(at, bad[i % bad.length] || " "))).toEqual(admittedThenLimited);
    // Without the header the peer (127.0.0.1) is the client too: the same, exhausted bucket.
    expect(await registerAt(at)).toBe(429);
    expect(await registerAt(at, "203.0.113.61")).toBe(201);
  }, BURST_MS);
});

/** A port in 20000-32767 that is free right now (bind probe); no test binds a fixed port there. */
function portBelowEphemeral(): number {
  for (let attempt = 0; attempt < 100; attempt++) {
    const port = 20_000 + Math.floor(Math.random() * 12_768);
    try { Bun.serve({ port, hostname: "127.0.0.1", fetch: () => new Response() }).stop(true); return port; } catch { /* in use */ }
  }
  throw new Error("no free port below the ephemeral range");
}

test("startBroker tries a new port when the one it picked was taken in the gap (a parallel test run)", async () => {
  const taken = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("someone else") });
  const db = await createTestDatabase("portretry");
  const pdir = mkdtempSync(join(tmpdir(), "ticket-port-retry-"));
  const picked: number[] = [];
  // The retry's port comes from below the kernel's ephemeral range (32768 and up): other shards'
  // freePort() probes and client sockets never take it in the gap, so exactly one retry is needed.
  const ports = () => { const port = picked.length ? portBelowEphemeral() : taken.port!; picked.push(port); return port; };
  let retried: Awaited<ReturnType<typeof startBroker>> | undefined;
  try {
    retried = await startBroker(keys, db, pdir, [], {}, ports);
    expect(picked.length).toBe(2);
    expect(picked[0]).toBe(taken.port!);
    expect(retried.base).toBe(`http://127.0.0.1:${picked[1]}`);
    expect((await fetch(retried.base + "/api/info")).ok).toBe(true);
  } finally {
    await retried?.stop();
    taken.stop(true);
    await dropTestDatabase(db);
    rmSync(pdir, { recursive: true, force: true });
  }
}, 60_000);
