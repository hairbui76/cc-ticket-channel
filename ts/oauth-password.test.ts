// OAuth consent by ID and password (Task 3 of the passwords plan): the consent page takes a live
// coordinator's ID and password (never an admin's or a worker's, never a pasted token); the code
// and tokens are bound to the coordinator's password marker, so a password change or a revoke ends
// them and a token rotate does not; grants made by pasting a token before this release keep working
// until that token is rotated. Failed attempts count in the same per-(ID, address) limit as the
// dashboard's sign-in. Real broker subprocess on a throwaway database (TEST_DATABASE_URL), behind
// --trusted-proxy 127.0.0.1 so a test names its client address in X-Forwarded-For.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth, digest, passwordMarker, provision } from "./auth";
import { connect, type Sql } from "./db";
import { loadIdentities } from "./identities";
import { OAuthServer } from "./oauth";
import { PasswordLimiter } from "./password-limiter";
import { setPassword } from "./passwords";
import { brokerEnv, createTestDatabase, dropTestDatabase, provisionAdmin, root, startBroker, TEST_ADMIN_SIGN_IN, waitFor } from "./testing";

const PW = "owner admin password";
const COORD_PW = "coordinator password";
const REFUSED = "ID or password not accepted";

const dir = mkdtempSync(join(tmpdir(), "ticket-oauth-password-"));
const keys = join(dir, "keys");
const urlFile = join(dir, "database-url");
let url = "";
let sql: Sql;
let auth: Auth;
let broker: Awaited<ReturnType<typeof startBroker>> | undefined;
let base = "";
let coordToken = "";
let adminCookie = "";
const tokensOf: Record<string, string> = {};

function run(args: string[], stdin?: string) {
  return Bun.spawnSync(["bun", "ts/broker.ts", ...args, "--keys", keys, "--database-url-file", urlFile],
    { cwd: root, env: brokerEnv(), stdin: stdin === undefined ? "ignore" : Buffer.from(stdin + "\n"), stdout: "pipe", stderr: "pipe" });
}
/** Run an identity command that must succeed; its stdout (the token for issue and rotate). */
function cli(...args: string[]): string {
  const result = run(args);
  if (result.exitCode !== 0) throw new Error(`${args.join(" ")} failed: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}
/** An identity command that reads a password (--stdin is added): add-admin/add-coordinator --password, set-password. */
function cliWithPassword(password: string, ...args: string[]): string {
  const result = run([...args, "--stdin"], password);
  if (result.exitCode !== 0) throw new Error(`${args.join(" ")} failed: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

// Each consent from its own address unless one is given: the per-address gate (burst 20) never interferes.
let addresses = 0;
const nextAddress = () => `198.18.${Math.floor(++addresses / 250)}.${addresses % 250 + 1}`;
const redirectUri = "http://127.0.0.1:33418/callback";

async function register(): Promise<string> {
  const response = await fetch(base + "/oauth/register", { method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": nextAddress() },
    body: JSON.stringify({ redirect_uris: [redirectUri], client_name: "Password test" }) });
  expect(response.status).toBe(201);
  return (await response.json() as { client_id: string }).client_id;
}

/** Fill in and submit the consent form with these fields (and action=approve). */
async function submitConsent(fields: Record<string, string>, address = nextAddress()) {
  const clientId = await register();
  const verifier = randomBytes(32).toString("base64url");
  const authorize = new URL(base + "/oauth/authorize");
  for (const [k, v] of Object.entries({ response_type: "code", client_id: clientId, redirect_uri: redirectUri,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", state: "s",
    scope: "tickets", resource: base + "/mcp" })) authorize.searchParams.set(k, v);
  const page = await fetch(authorize, { redirect: "manual" });
  expect(page.status).toBe(200);
  const html = await page.text();
  const form = new URLSearchParams();
  for (const m of html.matchAll(/<input type="hidden" name="([a-z_]+)" value="([^"]*)">/g)) form.set(m[1], m[2].replace(/&amp;/g, "&"));
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  form.set("action", "approve");
  const response = await fetch(base + "/oauth/authorize", { method: "POST", redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": address }, body: form });
  return { response, clientId, verifier, html };
}
const consent = async (fields: Record<string, string>, address?: string) => (await submitConsent(fields, address)).response.status;
const consentText = async (fields: Record<string, string>, address?: string) => (await (await submitConsent(fields, address)).response.text());

const tokenRequest = (params: Record<string, string>) => fetch(base + "/oauth/token", { method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params) });

/** Consent with these fields and exchange the code: the access and refresh tokens. */
async function fullFlow(fields: Record<string, string>) {
  const { response, clientId, verifier } = await submitConsent(fields);
  expect(response.status).toBe(302);
  const code = new URL(response.headers.get("location")!).searchParams.get("code")!;
  const exchanged = await tokenRequest({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId,
    redirect_uri: redirectUri });
  expect(exchanged.status).toBe(200);
  expect(exchanged.headers.get("cache-control")).toBe("no-store");
  const body = await exchanged.json() as { access_token: string; refresh_token: string };
  return { access: body.access_token, refresh: body.refresh_token, clientId };
}

/** A grant made by pasting the actor's static token, as the consent page did before this release. */
async function legacyGrantFor(actor: string) {
  const clientId = await register();
  const access = randomBytes(32).toString("base64url"), refresh = randomBytes(32).toString("base64url");
  const family = randomBytes(16).toString("base64url");
  const now = Date.now();
  await sql`INSERT INTO oauth_tokens(token_digest,kind,family,client_id,actor,key_digest,resource,scope,expires_at) VALUES
    (${digest(access)},'access',${family},${clientId},${actor},${digest(tokensOf[actor])},${base + "/mcp"},'tickets',${now + 3600e3}),
    (${digest(refresh)},'refresh',${family},${clientId},${actor},${digest(tokensOf[actor])},${base + "/mcp"},'tickets',${now + 3600e3})`;
  return { access, refresh, clientId };
}

const mcpWith = (access: string) => fetch(base + "/mcp", { method: "POST",
  headers: { authorization: "Bearer " + access, "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
const refreshWith = (grant: { refresh: string; clientId: string }) =>
  tokenRequest({ grant_type: "refresh_token", refresh_token: grant.refresh, client_id: grant.clientId });
/** The operator's Reset session for an actor (its /mcp pin). */
async function resetPin(actor: string) {
  const r = await fetch(`${base}/api/actors/${actor}/reset-session`, { method: "POST",
    headers: { cookie: adminCookie, "x-ticket-dashboard": "1" } });
  expect(r.status).toBe(200);
}
const dashboardSignIn = (id: string, password: string, address: string) => fetch(base + "/api/session", { method: "POST",
  body: JSON.stringify({ id, password }),
  headers: { "content-type": "application/json", "x-ticket-dashboard": "1", "x-forwarded-for": address } });

beforeAll(async () => {
  provision(keys, ["B"], false);
  url = await createTestDatabase("oauth_password");
  sql = connect(url, 2);
  auth = new Auth(keys);
  writeFileSync(urlFile, url + "\n", { mode: 0o600 });
  await provisionAdmin(url);
  cliWithPassword(PW, "add-admin", "owner", "--password");
  coordToken = tokensOf["owner-web"] = cliWithPassword(COORD_PW, "add-coordinator", "owner-web", "--password");
  tokensOf["c-revoke"] = cliWithPassword(COORD_PW, "add-coordinator", "c-revoke", "--password");
  cli("add-coordinator", "c-nopw");
  cliWithPassword(COORD_PW, "add-coordinator", "c-lag", "--password");
  broker = await startBroker(keys, url, dir, ["--public-url", "{base}", "--trusted-proxy", "127.0.0.1"]);
  base = broker.base;
  const signIn = await dashboardSignIn(TEST_ADMIN_SIGN_IN.id, TEST_ADMIN_SIGN_IN.password, "192.0.2.200");
  expect(signIn.status).toBe(200);
  adminCookie = signIn.headers.get("set-cookie")!.split(";")[0];
});
afterAll(async () => {
  await broker?.stop();
  await sql?.close();
  if (url) await dropTestDatabase(url);
  rmSync(dir, { recursive: true, force: true });
});

test("the consent page asks for an ID and a password that password managers can fill", async () => {
  const { html } = await submitConsent({});
  expect(html).toMatch(/<input id="id" name="id" type="text" autocomplete="username"[^>]*>/);
  expect(html).toMatch(/<input id="password" name="password" type="password" autocomplete="current-password"[^>]*>/);
  expect(html).not.toContain("actor_token");
  expect(html).not.toContain(".token");
});

test("consent with a coordinator's ID and password issues a grant; admin, worker and token are refused", async () => {
  expect(await consent({ id: "owner-web", password: COORD_PW })).toBe(302);
  expect(await consentText({ id: "owner", password: PW })).toContain(REFUSED);
  expect(await consentText({ actor_token: coordToken })).toContain(REFUSED);
  // The rest of the refusals read the same: wrong password, unknown ID, a worker, an empty form.
  for (const fields of <Record<string, string>[]>[{ id: "owner-web", password: "wrong password!" }, { id: "nobody", password: COORD_PW },
    { id: "B", password: COORD_PW }, {}, { id: "owner-web", password: "", actor_token: coordToken }]) {
    const { response } = await submitConsent(fields);
    expect(response.status).toBe(401);
    expect(await response.text()).toContain(REFUSED);
  }
  // A posted token next to a valid ID and password is ignored; the ID is case-folded.
  expect(await consent({ id: "OWNER-WEB", password: COORD_PW, actor_token: "x".repeat(64) })).toBe(302);
});

test("consent trims whitespace around the posted ID, never around the password", async () => {
  expect(await consent({ id: "  owner-web\t", password: COORD_PW })).toBe(302);
  expect(await consentText({ id: " owner-web ", password: ` ${COORD_PW} ` })).toContain(REFUSED);
});

test("the grant is bound to the password marker and acts as the coordinator", async () => {
  const grant = await fullFlow({ id: "Owner-Web", password: COORD_PW });
  const [row] = await sql`SELECT actor, key_digest FROM oauth_tokens WHERE token_digest = ${digest(grant.access)}`;
  const [identity] = await sql`SELECT password_changed_at FROM identities WHERE id = 'owner-web'`;
  expect(row).toEqual({ actor: "owner-web", key_digest: passwordMarker("owner-web", identity.password_changed_at) });
  await resetPin("owner-web");
  const listed = await (await fetch(base + "/mcp", { method: "POST",
    headers: { authorization: "Bearer " + grant.access, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })).json() as any;
  expect(listed.result.tools.map((t: any) => t.name)).toContain("assign_task");
  const refreshed = await refreshWith(grant);
  expect(refreshed.status).toBe(200);
  await resetPin("owner-web");
});

test("a password change ends the password grant; an old token grant survives until rotate", async () => {
  const pwGrant = await fullFlow({ id: "owner-web", password: COORD_PW });
  // A code issued before the change cannot be exchanged after it.
  const pending = await submitConsent({ id: "owner-web", password: COORD_PW });
  const tokenGrant = await legacyGrantFor("owner-web");   // inserted with the static key digest, as before this release
  await setPassword(sql, auth, "owner-web", "brand new password", "owner");
  await waitFor(async () => (await mcpWith(pwGrant.access)).status === 401, "the password grant to end");
  expect((await refreshWith(pwGrant)).status).toBe(400);
  const code = new URL(pending.response.headers.get("location")!).searchParams.get("code")!;
  expect((await tokenRequest({ grant_type: "authorization_code", code, code_verifier: pending.verifier, client_id: pending.clientId,
    redirect_uri: redirectUri })).status).toBe(400);
  expect((await mcpWith(tokenGrant.access)).status).toBe(200);
  // The new password connects once this broker has reloaded it (the old one no longer does).
  const fresh = await waitFor(async () => {
    const attempt = await submitConsent({ id: "owner-web", password: "brand new password" });
    return attempt.response.status === 302 ? attempt : undefined;
  }, "the new password to connect", { intervalMs: 50 });
  expect(await consent({ id: "owner-web", password: COORD_PW })).toBe(401);
  const freshCode = new URL(fresh.response.headers.get("location")!).searchParams.get("code")!;
  const exchanged = await tokenRequest({ grant_type: "authorization_code", code: freshCode, code_verifier: fresh.verifier,
    client_id: fresh.clientId, redirect_uri: redirectUri });
  expect(exchanged.status).toBe(200);
  const pwGrant2 = { ...(await exchanged.json() as { access_token: string; refresh_token: string }), clientId: fresh.clientId };
  const rotated = cli("rotate", "owner-web");
  tokensOf["owner-web"] = rotated;
  await waitFor(async () => (await mcpWith(tokenGrant.access)).status === 401, "the token grant to end");
  expect((await refreshWith(tokenGrant)).status).toBe(400);
  // The password grant survives the rotate (its pin went with the rotate: it pins again).
  expect((await mcpWith(pwGrant2.access_token)).status).toBe(200);
  const refreshed = await refreshWith({ refresh: pwGrant2.refresh_token, clientId: pwGrant2.clientId });
  expect(refreshed.status).toBe(200);
  expect((await mcpWith((await refreshed.json() as any).access_token)).status).toBe(200);
  await resetPin("owner-web");
});

test("a coordinator without a password is refused like a wrong password", async () => {
  for (const password of [COORD_PW, "", "any password at all"]) {
    const { response } = await submitConsent({ id: "c-nopw", password });
    expect(response.status).toBe(401);
    expect(await response.text()).toContain(REFUSED);
  }
});

test("a password set that this broker has not reloaded yet is refused without counting a failure", async () => {
  // An in-process consent server with its own Auth, reloaded only when the test says so.
  const local = new Auth(keys);
  const reload = async () => { const { rows, revoked } = await loadIdentities(sql); local.applyIdentities(rows, revoked, { skipClashes: true }); };
  await reload();
  const limiter = new PasswordLimiter();
  const oauth = new OAuthServer(sql, local, "https://broker.example", limiter);
  const call = async (path: string, init: RequestInit, ip?: string) => {
    const request = new Request("https://broker.example" + path, init);
    return (await oauth.handle(request, new URL(request.url), ip))!;
  };
  const consentHere = async (fields: Record<string, string>, ip: string) => {
    const client = await (await call("/oauth/register", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["https://client.example/cb"] }) })).json() as { client_id: string };
    const query = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: "https://client.example/cb",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", code_challenge_method: "S256", scope: "tickets" });
    const html = await (await call("/oauth/authorize?" + query, { method: "GET" })).text();
    const form = new URLSearchParams();
    for (const m of html.matchAll(/<input type="hidden" name="([a-z_]+)" value="([^"]*)">/g)) form.set(m[1], m[2].replace(/&amp;/g, "&"));
    for (const [k, v] of Object.entries(fields)) form.set(k, v);
    form.set("action", "approve");
    return (await call("/oauth/authorize", { method: "POST", body: form,
      headers: { "content-type": "application/x-www-form-urlencoded" } }, ip)).status;
  };
  expect(await consentHere({ id: "c-lag", password: COORD_PW }, "203.0.113.30")).toBe(302);
  // Stored now: a new password (its marker); this Auth still names the old one.
  await setPassword(sql, auth, "c-lag", "lagging password", "owner");
  const lagging = "203.0.113.31";
  for (let i = 0; i < 11; i++) expect(await consentHere({ id: "c-lag", password: "lagging password" }, lagging)).toBe(401);
  expect(limiter.check("c-lag", lagging)).toBeNull();
  // A password that does not verify is counted, in the same setup.
  const wrong = "203.0.113.32";
  for (let i = 0; i < 10; i++) expect(await consentHere({ id: "c-lag", password: COORD_PW }, wrong)).toBe(401);
  expect(limiter.check("c-lag", wrong)).not.toBeNull();
  // Once reloaded, the new password connects from the address that saw the lag.
  await reload();
  expect(await consentHere({ id: "c-lag", password: "lagging password" }, lagging)).toBe(302);
}, 30_000);

test("revoke ends the password grants too", async () => {
  const grant = await fullFlow({ id: "c-revoke", password: COORD_PW });
  expect((await mcpWith(grant.access)).status).toBe(200);
  cli("revoke", "c-revoke");
  await waitFor(async () => (await mcpWith(grant.access)).status === 401, "the password grant to end");
  expect((await refreshWith(grant)).status).toBe(400);
  expect(await consentText({ id: "c-revoke", password: COORD_PW })).toContain(REFUSED);
});

test("failures count per (ID, address) in the limit the dashboard shares; a password set clears it", async () => {
  const here = "203.0.113.10";
  for (let i = 0; i < 10; i++) expect(await consent({ id: "owner-web", password: `wrong password ${i}` }, here)).toBe(401);
  const blocked = await submitConsent({ id: "owner-web", password: "brand new password" }, here);
  expect(blocked.response.status).toBe(429);
  expect(Number(blocked.response.headers.get("retry-after"))).toBeGreaterThan(0);
  const page = await blocked.response.text();
  expect(page).toContain(REFUSED);
  expect(page).toMatch(/try again in 15 minutes/i);
  // Another address is its own pair.
  expect(await consent({ id: "owner-web", password: "brand new password" }, "203.0.113.11")).toBe(302);
  // Guesses on the consent page lock the dashboard's sign-in for that pair, and the other way round.
  const shared = "203.0.113.12";
  for (let i = 0; i < 10; i++) expect(await consent({ id: "owner", password: `wrong password ${i}` }, shared)).toBe(401);
  expect((await dashboardSignIn("owner", PW, shared)).status).toBe(429);
  const reverse = "203.0.113.13";
  for (let i = 0; i < 10; i++) expect((await dashboardSignIn("owner-web", `wrong password ${i}`, reverse)).status).toBe(401);
  expect(await consent({ id: "owner-web", password: "brand new password" }, reverse)).toBe(429);
  // set-password (another process) clears the ID's pairs on this broker's reload.
  cliWithPassword("third password!!", "set-password", "owner-web");
  await waitFor(async () => await consent({ id: "owner-web", password: "third password!!" }, here) === 302,
    "set-password to clear the limit", { intervalMs: 50 });
}, 30_000);   // some 45 argon2 verifies and as many registrations
