// MCP and OAuth for many coordinators (Task 6 of the multi-coordinator plan): the /mcp tool list,
// instructions and Code Mode operations follow the caller's role, a coordinator's instructions name
// its own label, the coordinator-only `inbox` tool returns the caller's own results, questions and
// messages (marking the messages delivered), an owner active on /mcp counts as reachable for
// ask_master, and the OAuth consent page takes a coordinator's ID and password only (no token, no
// admin, no worker). Real broker subprocess on a throwaway database (TEST_DATABASE_URL).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provision, provisionCi } from "./auth";
import { connect, type Sql } from "./db";
import { brokerEnv, createTestDatabase, dropTestDatabase, root, startBroker, waitFor } from "./testing";

const dir = mkdtempSync(join(tmpdir(), "ticket-mcp-multi-"));
const keys = join(dir, "keys");
const urlFile = join(dir, "database-url");
let url = "";
let sql: Sql;
let broker: Awaited<ReturnType<typeof startBroker>> | undefined;
let base = "";
let c2Token = "";
let c3Token = "";
let adminToken = "";
let ciToken = "";

const fileToken = (actor: string) => readFileSync(join(keys, `${actor}.token`), "utf8").trim();
const C2_PASSWORD = "coordinator two password";
const ADMIN_PASSWORD = "admin adm password";
/** Run an identity command; stdin: the password it reads with --stdin. */
function cliIn(stdin: string | undefined, ...args: string[]): string {
  const result = Bun.spawnSync(["bun", "ts/broker.ts", ...args, "--keys", keys, "--database-url-file", urlFile],
    { cwd: root, env: brokerEnv(), stdin: stdin === undefined ? "ignore" : Buffer.from(stdin + "\n"), stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`${args.join(" ")} failed: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}
const cli = (...args: string[]) => cliIn(undefined, ...args);
const me = (token: string) => fetch(base + "/v1/me", { headers: { authorization: "Bearer " + token } });

let rpcId = 0;
/** A stateless MCP client for one bearer token: call returns {status, isError, text, ...structuredContent}. */
function mcpSession(token: string) {
  const rpc = async (method: string, params: unknown = {}) => {
    const response = await fetch(base + "/mcp", { method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }) });
    return { status: response.status, body: await response.json() as any };
  };
  return {
    rpc,
    async call(name: string, args: Record<string, unknown> = {}): Promise<any> {
      const { status, body } = await rpc("tools/call", { name, arguments: args });
      const result = body.result ?? {};
      return { status, error: body.error, isError: result.isError ?? body.error !== undefined, text: result.content?.[0]?.text,
        ...(result.structuredContent ?? {}) };
    },
    async tools(): Promise<{ name: string; description: string }[]> { return (await rpc("tools/list")).body.result.tools; },
    async instructions(): Promise<string> { return (await rpc("initialize", { protocolVersion: "2025-06-18" })).body.result.instructions; },
  };
}
type Session = ReturnType<typeof mcpSession>;

/** A worker's /v1 tool call from its pinned session, declaring ask-master. */
const sessions: Record<string, string> = { B: crypto.randomUUID(), C: crypto.randomUUID(), D: crypto.randomUUID() };
const v1 = (worker: string, op: string, args: unknown) => fetch(`${base}/v1/tools/${op}`, { method: "POST",
  body: JSON.stringify(args), headers: { authorization: "Bearer " + fileToken(worker), "x-ticket-session": sessions[worker],
    "x-ticket-capabilities": "ask-master", "content-type": "application/json" } });
const askMaster = (worker: string, ticket: string, body: string) => v1(worker, "ask_master", { ticket_id: ticket, body });
async function claim(worker: string, id: string) {
  const response = await v1(worker, "claim_task", { id });
  expect(response.status).toBe(200);
  expect((await response.json() as any).claimed_now).toBe(true);
}

/** Submit the OAuth consent form with these fields: "302" when accepted, else the status and page text. */
async function consent(fields: Record<string, string>): Promise<string> {
  const redirectUri = "http://127.0.0.1:33418/callback";
  const client = await (await fetch(base + "/oauth/register", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ redirect_uris: [redirectUri], client_name: "Multi test" }) })).json() as { client_id: string };
  const authorize = new URL(base + "/oauth/authorize");
  for (const [k, v] of Object.entries({ response_type: "code", client_id: client.client_id, redirect_uri: redirectUri,
    code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", code_challenge_method: "S256", state: "s",
    scope: "tickets", resource: base + "/mcp" })) authorize.searchParams.set(k, v);
  const html = await (await fetch(authorize, { redirect: "manual" })).text();
  const form = new URLSearchParams();
  for (const m of html.matchAll(/<input type="hidden" name="([a-z_]+)" value="([^"]*)">/g)) form.set(m[1], m[2].replace(/&amp;/g, "&"));
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  form.set("action", "approve");
  const response = await fetch(base + "/oauth/authorize", { method: "POST", redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" }, body: form });
  return response.status === 302 ? "302" : `${response.status} ${await response.text()}`;
}

let a: Session;
let c: Session;

beforeAll(async () => {
  provision(keys, ["B", "C", "D", "E"], false);
  provisionCi(keys, "ci");
  url = await createTestDatabase("mcp_multi");
  sql = connect(url, 2);
  broker = await startBroker(keys, url, dir, ["--public-url", "{base}"]);
  base = broker.base;
  c2Token = cliIn(C2_PASSWORD, "add-coordinator", "c2", "--label", "Coord Two", "--password", "--stdin");
  c3Token = cli("add-coordinator", "c3");
  adminToken = cliIn(ADMIN_PASSWORD, "add-admin", "adm", "--password", "--stdin");
  ciToken = fileToken("ci");
  for (const token of [c2Token, c3Token]) await waitFor(async () => (await me(token)).status === 200, "the broker to load the coordinators");
  a = mcpSession(fileToken("A"));
  c = mcpSession(c2Token);
});
afterAll(async () => {
  await broker?.stop();
  await sql?.close();
  if (url) await dropTestDatabase(url);
  rmSync(dir, { recursive: true, force: true });
});

test("two coordinators connect over MCP at once, each sees only its tickets", async () => {
  expect((await a.call("list_workers")).status).toBe(200);
  expect((await c.call("list_workers")).status).toBe(200);
  const names = (await c.tools()).map(t => t.name);
  expect(names).toContain("inbox");
  expect(names).not.toContain("claim_task");
  // set_worker_model is admin only: no coordinator is offered it, nor any worker.
  expect(names).not.toContain("set_worker_model");
  // E is a worker that uses /mcp only (pins are per actor: B, C and D use /v1 below).
  const worker = mcpSession(fileToken("E"));
  const workerNames = (await worker.tools()).map(t => t.name);
  expect(workerNames).toContain("claim_task");
  expect(workerNames).not.toContain("inbox");
  expect((await worker.call("inbox")).error.message).toBe("Unknown tool for this identity");
  expect(await worker.instructions()).toStartWith("You are worker E of a ticket broker.");
  // Each coordinator's instructions name its own label and tell it to call inbox.
  const own = await c.instructions();
  expect(own).toStartWith("You are coordinator Coord Two (actor c2) of a ticket broker.");
  expect(own).toContain("inbox");
  expect(own).not.toContain("set_worker_model");
  expect(await a.instructions()).toStartWith("You are coordinator A of a ticket broker.");
  // The execute description lists inbox among the coordinator's operations, not set_worker_model.
  const execute = (await c.tools()).find(t => t.name === "execute")!;
  expect(execute.description).toContain("inbox");
  expect(execute.description).not.toContain("set_worker_model");
  // Each one's tickets are its own.
  expect((await a.call("assign_task", { id: "a-1", worker: "C", body: "x", force: true })).isError).toBe(false);
  expect((await c.call("assign_task", { id: "c-1", worker: "B", body: "x", force: true })).isError).toBe(false);
  expect((await a.call("list_tasks")).tasks.map((t: any) => t.id)).toEqual(["a-1"]);
  expect((await c.call("list_tasks")).tasks.map((t: any) => t.id)).toEqual(["c-1"]);
  // /v1/me: the caller's role and its own label; coordinator stays the --coordinator one.
  expect(await (await me(c2Token)).json()).toEqual({ actor: "c2", coordinator: "A", label: "Coord Two", role: "coordinator" });
  expect(await (await me(fileToken("B"))).json()).toEqual({ actor: "B", coordinator: "A", label: "B", role: "worker" });
});

test("inbox returns own results, questions and messages once", async () => {
  // c2's ticket finished by B; B asked a question on another running c2 ticket.
  await claim("B", "c-1");
  expect((await v1("B", "finish_task", { id: "c-1", status: "done", result: "r" })).status).toBe(200);
  expect((await c.call("assign_task", { id: "c-2", worker: "B", body: "y", force: true })).isError).toBe(false);
  await claim("B", "c-2");
  expect((await askMaster("B", "c-2", "which file?")).status).toBe(200);
  // A's finished ticket is not c2's.
  await claim("C", "a-1");
  expect((await v1("C", "finish_task", { id: "a-1", status: "done", result: "r" })).status).toBe(200);
  // Messages to c2 from the operator (and one to A, which c2 never sees).
  const [m1] = await sql`INSERT INTO messages(peer,sender,kind,body,ticket_id) VALUES ('c2','operator','chat','hello c2',NULL) RETURNING id`;
  await sql`INSERT INTO messages(peer,sender,kind,body,ticket_id) VALUES ('A','operator','chat','hello A',NULL)`;
  const [m2] = await sql`INSERT INTO messages(peer,sender,kind,body,ticket_id) VALUES ('c2','operator','note','a note','c-2') RETURNING id`;

  const first = await c.call("inbox", {});
  expect(first.isError).toBe(false);
  expect(first.results.map((r: any) => r.id)).toEqual(["c-1"]);
  expect(first.results[0]).toEqual({ id: "c-1", worker: "B", status: "done" });
  expect(first.questions).toHaveLength(1);
  expect(first.questions[0]).toMatchObject({ ticket_id: "c-2", worker: "B", body: "which file?" });
  expect(typeof first.questions[0].question_id).toBe("number");
  expect(typeof first.questions[0].wait_until).toBe("string");
  expect(first.messages.map((m: any) => m.body)).toEqual(["hello c2", "a note"]);
  expect(first.cursor).toBe(Number(m2.id));
  // Marked delivered as WebSocket delivery does; A's message stays pending.
  const rows = await sql`SELECT id, delivered_at FROM messages WHERE peer IN ('c2','A') ORDER BY id`;
  expect(rows.filter((r: any) => [Number(m1.id), Number(m2.id)].includes(Number(r.id))).every((r: any) => r.delivered_at !== null)).toBe(true);
  expect(rows.some((r: any) => r.delivered_at === null)).toBe(true);

  const again = await c.call("inbox", { after: first.cursor });
  expect(again.messages).toEqual([]);
  expect(again.cursor).toBe(first.cursor);
  // Without a cursor only undelivered messages come back: none now.
  expect((await c.call("inbox", {})).messages).toEqual([]);
  // A's inbox: its own result and message, nothing of c2's.
  const mine = await a.call("inbox", {});
  expect(mine.results.map((r: any) => r.id)).toEqual(["a-1"]);
  expect(mine.questions).toEqual([]);
  expect(mine.messages.map((m: any) => m.body)).toEqual(["hello A"]);
  // Code Mode: inbox is a coordinator operation, set_worker_model is not.
  const batch = await c.call("execute", { code: `ticket.call("inbox", {after: ${first.cursor}}).messages.length` });
  expect(batch.isError).toBe(false);
  const refused = await c.call("execute", { code: `ticket.call("set_worker_model", {worker: "B", model: "sol-latest", effort: "high"})` });
  expect(refused.isError).toBe(true);
  // A bad cursor is refused.
  expect((await c.call("inbox", { after: -1 })).isError).toBe(true);
});

test("an MCP-only owner seen in the last 5 minutes is notified, not unavailable", async () => {
  // c3 works through /v1 only, with no watcher and never on /mcp: a question about its ticket is unavailable at once.
  const c3 = { token: c3Token, session: crypto.randomUUID() };
  const assigned = await fetch(`${base}/v1/tools/assign_task`, { method: "POST",
    body: JSON.stringify({ id: "c3-1", worker: "D", body: "z", force: true }),
    headers: { authorization: "Bearer " + c3.token, "x-ticket-session": c3.session, "content-type": "application/json" } });
  expect(assigned.status).toBe(200);
  await claim("D", "c3-1");
  expect((await (await askMaster("D", "c3-1", "q")).json() as any).master).toBe("unavailable");
  // c2: active on /mcp only (no WebSocket), with a running ticket of C.
  expect((await c.call("assign_task", { id: "c-3", worker: "C", body: "w", force: true })).isError).toBe(false);
  await claim("C", "c-3");
  await c.call("list_tasks");
  expect((await (await askMaster("C", "c-3", "q")).json() as any).master).toBe("notified");
  // The question waits in c2's inbox.
  expect((await c.call("inbox")).questions.map((q: any) => q.ticket_id)).toEqual(["c-2", "c-3"]);
});

test("OAuth consent takes a coordinator's ID and password: never a token, an admin or a worker", async () => {
  for (const token of [adminToken, ciToken, c2Token, fileToken("B")]) {
    expect(await consent({ actor_token: token })).toMatch(/^401 [^]*ID or password not accepted/);
  }
  expect(await consent({ id: "adm", password: ADMIN_PASSWORD })).toMatch(/^401 [^]*ID or password not accepted/);
  expect(await consent({ id: "B", password: C2_PASSWORD })).toMatch(/^401 [^]*ID or password not accepted/);
  expect(await consent({ id: "c2", password: C2_PASSWORD })).toBe("302");
});
