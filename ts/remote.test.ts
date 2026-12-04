// End-to-end tests for the remote MCP endpoint and the built-in OAuth server.
// Each run starts the real broker as a subprocess on a free port, on a throwaway PostgreSQL database.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestDatabase, dropTestDatabase, root, startBroker } from "./testing";

const dir = mkdtempSync(join(tmpdir(), "ticket-remote-"));
const keys = join(dir, "keys");
let dbUrl = "";
let base = "";
let broker: Awaited<ReturnType<typeof startBroker>> | undefined;
let tokens: Record<string, string> = {};
let cookie = "";

async function start() {
  broker = await startBroker(keys, dbUrl, dir, ["--public-url", "{base}", "--mcp-allow-origin", "http://localhost:6274"]);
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
  await start();
  const signIn = await fetch(base + "/api/session", { method: "POST",
    headers: { "content-type": "application/json", "x-ticket-dashboard": "1" }, body: JSON.stringify({ token: tokens.A }) });
  expect(signIn.status).toBe(200);
  cookie = signIn.headers.get("set-cookie")!.split(";")[0];
});
afterAll(async () => {
  await stop();
  await dropTestDatabase(dbUrl);
  rmSync(dir, { recursive: true, force: true });
});
// One session per actor: every test starts with no pins, as if the owner pressed Reset session.
beforeEach(async () => { for (const actor of ["A", "B", "C"]) await resetSession(actor); });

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
async function register(body: Record<string, unknown> = {}) {
  return fetch(base + "/oauth/register", { method: "POST", headers: { "content-type": "application/json" },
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
async function submit(form: URLSearchParams) {
  return fetch(base + "/oauth/authorize", { method: "POST", redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" }, body: form });
}
async function token(params: Record<string, string>, headers: Record<string, string> = {}) {
  return fetch(base + "/oauth/token", { method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(params) });
}
/** Full happy path: register, consent with an actor token, exchange the code. */
async function grant(actorToken: string) {
  const client = await (await register()).json() as any;
  const { verifier, challenge } = pkce();
  const { form } = await consentForm(authorizeUrl(client.client_id, challenge));
  form.set("actor_token", actorToken); form.set("action", "approve");
  const redirect = await submit(form);
  expect(redirect.status).toBe(302);
  const code = new URL(redirect.headers.get("location")!).searchParams.get("code")!;
  const response = await token({ grant_type: "authorization_code", code, code_verifier: verifier,
    client_id: client.client_id, redirect_uri: redirectUri });
  expect(response.status).toBe(200);
  return { client, code, verifier, ...(await response.json() as any) };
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
    expect(await (await fetch(base + "/api/info")).json()).toEqual({ coordinator: { actor: "A", label: "A" } });
    expect(await (await fetch(base + "/api/me", { headers: { cookie } })).json()).toEqual({ actor: "A", label: "A" });
    const init = await (await mcp(tokens.A, "initialize", {})).json() as any;
    expect(init.result.instructions).toStartWith("You are coordinator A of a ticket broker.");
  });

  test("--coordinator-label and TICKET_COORDINATOR_LABEL rename A in the UI and /mcp only", async () => {
    await stop();
    try {
      for (const [extra, env] of [[["--coordinator-label", "master"], {}], [[], { TICKET_COORDINATOR_LABEL: "master" }]] as const) {
        const other = await startBroker(keys, dbUrl, dir, [...extra], { ...env });
        try {
          expect(await (await fetch(other.base + "/api/info")).json()).toEqual({ coordinator: { actor: "A", label: "master" } });
          const signIn = await fetch(other.base + "/api/session", { method: "POST",
            headers: { "content-type": "application/json", "x-ticket-dashboard": "1" }, body: JSON.stringify({ token: tokens.A }) });
          expect(await signIn.json()).toEqual({ actor: "A", label: "master" });
          const own = signIn.headers.get("set-cookie")!.split(";")[0];
          expect(await (await fetch(other.base + "/api/me", { headers: { cookie: own } })).json()).toEqual({ actor: "A", label: "master" });
          await fetch(other.base + "/api/actors/A/reset-session", { method: "POST", headers: { cookie: own, "x-ticket-dashboard": "1" } });
          const init = await (await fetch(other.base + "/mcp", { method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer " + tokens.A },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) })).json() as any;
          expect(init.result.instructions).toStartWith("You are coordinator master (actor A) of a ticket broker.");
          // The protocol keeps the ID: the pin, the conversations and tools still say A.
          const sessions = await (await fetch(other.base + "/api/sessions", { headers: { cookie: own } })).json() as any[];
          expect(sessions.map(s => s.actor)).toContain("A");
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
        headers: { "content-type": "application/json", "x-ticket-dashboard": "1" }, body: JSON.stringify({ token: tokens.A }) });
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
    const names = async (t: string) => ((await (await mcp(t, "tools/list")).json()) as any).result.tools.map((x: any) => x.name).sort();
    expect(await names(tokens.A)).toEqual(["ack_result", "assign_task", "execute", "get_task", "list_tasks", "list_workers", "reply"]);
    expect(await names(tokens.B)).toEqual(["claim_task", "execute", "finish_task", "get_task", "list_tasks", "reply"]);
    const denied = await (await mcp(tokens.B, "tools/call", { name: "assign_task", arguments: {} })).json() as any;
    expect(denied.error.code).toBe(-32602);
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
  test("consent: wrong token, tampered CSRF, deny", async () => {
    const client = await (await register()).json() as any;
    const { challenge } = pkce();
    const { form } = await consentForm(authorizeUrl(client.client_id, challenge));
    const wrong = new URLSearchParams(form); wrong.set("actor_token", "x".repeat(64)); wrong.set("action", "approve");
    expect((await submit(wrong)).status).toBe(401);
    const tampered = new URLSearchParams(form); tampered.set("csrf", "abc.def"); tampered.set("actor_token", tokens.A);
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
    form.set("actor_token", tokens.A); form.set("action", "approve");
    const code = new URL((await submit(form)).headers.get("location")!).searchParams.get("code")!;
    const badVerifier = await token({ grant_type: "authorization_code", code, code_verifier: pkce().verifier, client_id: client.client_id, redirect_uri: redirectUri });
    expect(badVerifier.status).toBe(400);
    expect(((await badVerifier.json()) as any).error).toBe("invalid_grant");
    // The code was consumed by the failed attempt; a fresh grant works and its replay revokes the family.
    const g = await grant(tokens.A);
    expect(g.token_type).toBe("Bearer");
    expect((await mcp(g.access_token, "ping")).status).toBe(200);
    const replay = await token({ grant_type: "authorization_code", code: g.code, code_verifier: g.verifier, client_id: g.client.client_id, redirect_uri: redirectUri });
    expect(replay.status).toBe(400);
    expect((await mcp(g.access_token, "ping")).status).toBe(401);
    void verifier;
  });
  test("OAuth access token works on /mcp only, as the pasted actor", async () => {
    const g = await grant(tokens.B);
    const names = ((await (await mcp(g.access_token, "tools/list")).json()) as any).result.tools.map((t: any) => t.name);
    expect(names).toContain("claim_task");
    const v1 = await fetch(base + "/v1/tools/list_tasks", { method: "POST",
      headers: { authorization: "Bearer " + g.access_token, "x-ticket-session": crypto.randomUUID() }, body: "{}" });
    expect(v1.status).toBe(401);
  });
  test("refresh rotation and reuse detection", async () => {
    const g = await grant(tokens.A);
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
    const g = await grant(tokens.A);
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
    form.set("actor_token", tokens.A); form.set("action", "approve");
    const code = new URL((await submit(form)).headers.get("location")!).searchParams.get("code")!;
    const params = { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri };
    expect((await token({ ...params, client_id: client.client_id })).status).toBe(401);
    const basic = "Basic " + Buffer.from(`${encodeURIComponent(client.client_id)}:${encodeURIComponent(client.client_secret)}`).toString("base64");
    expect((await token(params, { authorization: basic })).status).toBe(200);
  });
  test("rotating an actor's static key revokes its OAuth grants", async () => {
    const g = await grant(tokens.C);
    expect((await mcp(g.access_token, "ping")).status).toBe(200);
    await stop();
    writeFileSync(join(keys, "C.token"), randomBytes(32).toString("hex") + "\n", { mode: 0o600 });
    await start();
    expect((await mcp(g.access_token, "ping")).status).toBe(401);
    const refresh = await token({ grant_type: "refresh_token", refresh_token: g.refresh_token, client_id: g.client.client_id });
    expect(refresh.status).toBe(400);
  });
  test("clients that never sign in are pruned after a day", async () => {
    const used = await grant(tokens.A);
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
    const g = await grant(tokens.A);
    const rejected = await mcp(g.access_token, "ping");
    expect(rejected.status).toBe(409);
    expect(((await rejected.json()) as any).error).toBe("A is pinned to another session; reset it from the dashboard");
    await resetSession("A");
    expect((await mcp(g.access_token, "ping")).status).toBe(200);
    // A refreshed token keeps its family, so it stays on the same session.
    const fresh = await (await token({ grant_type: "refresh_token", refresh_token: g.refresh_token, client_id: g.client.client_id })).json() as any;
    expect((await mcp(fresh.access_token, "ping")).status).toBe(200);
    // Signing in again creates a new family, which is rejected while pinned.
    const again = await grant(tokens.A);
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
      const g = await grant(tokens.A);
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
      form.set("actor_token", tokens.A); form.set("action", "approve");
      const code = new URL((await submit(form)).headers.get("location")!).searchParams.get("code")!;
      const responses = await Promise.all([1, 2].map(() => token({ grant_type: "authorization_code", code,
        code_verifier: verifier, client_id: client.client_id, redirect_uri: redirectUri })));
      expect(responses.map(r => r.status).sort()).toEqual([200, 400]);
      const winner = await responses.find(r => r.status === 200)!.json() as any;
      expect((await mcp(winner.access_token, "ping")).status).toBe(401);
    }
  });

  test("too many failed sign-ins lock the form", async () => {
    const client = await (await register()).json() as any;
    const { form } = await consentForm(authorizeUrl(client.client_id, pkce().challenge));
    form.set("actor_token", "y".repeat(64)); form.set("action", "approve");
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await submit(form)).status);
    expect(statuses.slice(0, 10).every(s => s === 401)).toBe(true);
    expect(statuses[10]).toBe(429);
    form.set("actor_token", tokens.A);
    expect((await submit(form)).status).toBe(429);
    // The dashboard sign-in shares the same global limiter.
    const dashboard = await fetch(base + "/api/session", { method: "POST",
      headers: { "content-type": "application/json", "x-ticket-dashboard": "1" }, body: JSON.stringify({ token: tokens.A }) });
    expect(dashboard.status).toBe(429);
  });
});
