// ask_master (Goal 12) end to end on the REAL broker: a throwaway PostgreSQL database, the broker process, a master
// session (WebSocket, capability "questions") that answers with answer_question, and the real Codex worker driving
// the fake App Server (ts/testing/fake-codex.ts), whose "ask:N" turns call the ask_master dynamic tool. Checks the
// broker's reply contract (master notified or unavailable), its refusals, and the delivery reports (live, late).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { timeoutText } from "./ask-bridge";
import { connect } from "./db";
import { MASTER_UNAVAILABLE } from "./questions";
import { createTestDatabase, dropTestDatabase, provisionAdmin, root, startBroker, TEST_ADMIN_SIGN_IN } from "./testing";

type Json = Record<string, any>;
const dir = mkdtempSync(join(tmpdir(), "ticket-codex-ask-"));
const home = join(dir, "home");
const keys = join(dir, "keys");
const codexLog = join(dir, "codex.log");
let dbUrl = "";
let broker: Awaited<ReturnType<typeof startBroker>>;
let sql: ReturnType<typeof connect>;
let tokens: Record<string, string> = {};
let cookie = "";
const stops: (() => Promise<unknown>)[] = [];

beforeAll(async () => {
  mkdirSync(home, { mode: 0o700 });
  const init = Bun.spawnSync(["bun", "ts/broker.ts", "init", "--keys", keys, "--worker", "XQ"], { cwd: root });
  expect(init.exitCode).toBe(0);
  tokens = Object.fromEntries(["A", "XQ"].map(actor => [actor, readFileSync(join(keys, actor + ".token"), "utf8").trim()]));
  dbUrl = await createTestDatabase("codex_ask");
  // The dashboard signs in with an admin token: serve loads the admin identity at start.
  await provisionAdmin(dbUrl);
  broker = await startBroker(keys, dbUrl, dir);
  sql = connect(dbUrl, 1);
  const response = await fetch(broker.base + "/api/session", { method: "POST",
    headers: { "content-type": "application/json", "x-ticket-dashboard": "1" }, body: JSON.stringify(TEST_ADMIN_SIGN_IN) });
  expect(response.status).toBe(200);
  cookie = response.headers.get("set-cookie")!.split(";")[0];
}, 60_000);
afterAll(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
  await sql?.close();
  await broker?.stop();
  if (dbUrl) await dropTestDatabase(dbUrl);
  rmSync(dir, { recursive: true, force: true });
});

async function until<T>(fn: () => T | Promise<T>, what: string, ms = 20_000): Promise<NonNullable<T>> {
  const deadline = performance.now() + ms;
  let last: unknown;
  while (performance.now() < deadline) {
    try { const value = await fn(); if (value) return value as NonNullable<T>; } catch (error) { last = error; }
    await Bun.sleep(50);
  }
  throw new Error(`Timed out waiting for ${what}${last ? `: ${last}` : ""}`);
}

async function api(method: string, path: string, body?: unknown): Promise<any> {
  const response = await fetch(broker.base + path, { method, headers: { cookie, "x-ticket-dashboard": "1", "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(data)}`);
  return data;
}

/** Master: a coordinator session that declares "questions" and answers with answer_question over /v1. */
class Master {
  readonly session = randomUUID();
  readonly questions: Json[] = [];
  private socket?: WebSocket;
  private headers() {
    return { authorization: "Bearer " + tokens.A, "x-ticket-session": this.session, "x-ticket-client": "claude-channel",
      "x-ticket-capabilities": "questions" };
  }
  async connect() {
    const socket = new WebSocket(broker.base.replace("http", "ws") + "/v1/events", { headers: this.headers() });
    socket.on("message", data => {
      const event = JSON.parse(data.toString());
      if (event.kind === "question") this.questions.push(event);
    });
    await new Promise<void>((resolve, reject) => { socket.once("open", () => resolve()); socket.once("error", reject); });
    this.socket = socket;
  }
  async disconnect() {
    const socket = this.socket;
    this.socket = undefined;
    if (!socket) return;
    const closed = new Promise(resolve => socket.once("close", resolve));
    socket.close();
    await closed;
    await until(async () => !(await pin("A"))?.online, "master offline");
  }
  async answer(question_id: number, body: string) {
    const response = await fetch(broker.base + "/v1/tools/answer_question", { method: "POST",
      headers: { ...this.headers(), "content-type": "application/json" }, body: JSON.stringify({ question_id, body }) });
    const data = await response.json();
    if (!response.ok) throw new Error(`answer_question: ${response.status} ${JSON.stringify(data)}`);
    return data;
  }
}

const pin = async (actor: string) => (await api("GET", "/api/sessions")).find((row: any) => row.actor === actor);
const requests = (method: string): Json[] => existsSync(codexLog)
  ? readFileSync(codexLog, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(entry => entry.method === method) : [];
const toolTexts = () => requests("client/response").map(entry => entry.params.result).filter(Boolean)
  .map((result: Json) => result.contentItems?.[0]?.text as string);
const question = async (id: number) => (await sql`SELECT * FROM ticket_questions WHERE id=${id}`)[0];
const questionsOf = (ticket: string) => sql`SELECT * FROM ticket_questions WHERE ticket_id=${ticket} ORDER BY id`;
/** Let the worker's 30 s spacing pass. */
const age = () => sql`UPDATE ticket_questions SET asked_at = asked_at - interval '31 seconds' WHERE worker='XQ'`;
const ticket = async (id: string) => (await api("GET", `/api/tickets/${id}`)).ticket;
const finished = (id: string) => until(async () => { const t = await ticket(id); return t.status !== "running" && t.status !== "queued" && t; },
  `${id} finished`, 40_000);
const assign = (id: string, body: string) => api("POST", "/api/tickets", { id, worker: "XQ", body, force: true });

function codexWorker() {
  const fake = join(dir, "fake-codex");
  writeFileSync(fake, `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "testing", "fake-codex.ts")}" "$@"\n`);
  chmodSync(fake, 0o700);
  const tokenFile = join(dir, "XQ.token");
  writeFileSync(tokenFile, tokens.XQ + "\n", { mode: 0o600 });
  const work = join(dir, "work");
  mkdirSync(work, { recursive: true });
  mkdirSync(join(dir, "codex-home"), { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !name.startsWith("TICKET_") && !["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY"].includes(name)));
  let stderr = "";
  // --timeout 1800: the wait budget is 600 s and the deadline margin leaves room for the waits asked here.
  const child = Bun.spawn(["bun", "ts/codex-worker.ts", "--actor", "XQ", "--broker", broker.base, "--token-file", tokenFile,
    "--cwd", work, "--codex", fake, "--timeout", "1800", "--thread-file", join(dir, "state", "XQ.thread")],
    { cwd: root, env: { ...env, HOME: home, CODEX_HOME: join(dir, "codex-home"), FAKE_CODEX_LOG: codexLog, TICKET_FABLE_PROBE_SECONDS: "0" },
      stdout: "inherit", stderr: "pipe" });
  const collected = (async () => { for await (const chunk of child.stderr as ReadableStream<Uint8Array>) stderr += new TextDecoder().decode(chunk); })();
  stops.push(async () => { child.kill("SIGKILL"); await child.exited; });
  return { child, stderr: async () => { await collected; return stderr; } };
}

describe("codex worker ask_master on the real broker", () => {
  test("live, late (steered), master unavailable and a 429 refusal; each delivery reported once (question_delivered)", async () => {
    const master = new Master();
    await master.connect();
    const { child, stderr } = codexWorker();
    await until(async () => (await pin("XQ"))?.online && (await pin("XQ")).kind === "codex", "XQ online as a codex session");

    // Live: master is notified and answers while the call waits; reported "live".
    await assign("x-live", "ask:60");
    const asked = await until(() => master.questions.find(event => event.ticket_id === "x-live"), "the question push");
    expect(asked).toMatchObject({ kind: "question", worker: "XQ", body: "Which database?" });
    await master.answer(asked.question_id, "Use Postgres");
    expect(await finished("x-live")).toMatchObject({ status: "done",
      result: `Tool said: Answer from the coordinator that owns this ticket (question ${asked.question_id}):\nUse Postgres` });
    expect(await until(async () => (await question(asked.question_id)).delivered_how, "the live report")).toBe("live");

    // Late: the 1 s wait runs out; the answer is steered into the running turn; reported "late".
    await age();
    await assign("x-late", "ask:1 hold");
    const late = await until(() => master.questions.find(event => event.ticket_id === "x-late"), "the second question push");
    await until(() => toolTexts().length === 2, "the timeout text");
    expect(toolTexts()[1]).toBe(timeoutText(String(late.question_id)));
    await master.answer(late.question_id, "Use SQLite");
    await until(() => requests("turn/steer").length === 1, "the late answer's steer");
    expect(requests("turn/steer")[0].params.input[0].text).toBe(`Late answer from the coordinator that owns this ticket (question ${late.question_id}):\nUse SQLite`);
    expect(await until(async () => (await question(late.question_id)).delivered_how, "the late report")).toBe("late");
    await api("POST", "/api/messages", { peer: "XQ", body: "finish now", ticket_id: "x-late" });
    expect((await finished("x-late")).status).toBe("done");

    // A refusal: within 30 s of the last question the broker answers 429; the agent sees its message, nothing retries.
    await assign("x-429", "ask:5");
    expect(await finished("x-429")).toMatchObject({ status: "done",
      result: expect.stringMatching(/^Tool said: could not ask the coordinator that owns this ticket: ask_master: at most one question per 30 s; try again in \d+ s$/) });
    expect(await questionsOf("x-429")).toHaveLength(0);

    // Master unavailable: stored, but the call does not wait (asked with 60 s): the fixed text and the note at once.
    await master.disconnect();
    await age();
    const started = performance.now();
    await assign("x-off", "ask:60");
    const done = await finished("x-off");
    expect(performance.now() - started).toBeLessThan(20_000);
    const [stored] = await questionsOf("x-off");
    expect(done).toMatchObject({ status: "done", result: `Tool said: ${timeoutText(String(stored.id))}\n${MASTER_UNAVAILABLE}` });

    child.kill("SIGTERM");
    expect(await child.exited).toBe(0);
    const text = await stderr();
    expect(text).toContain(`asked the coordinator that owns it (question ${stored.id}; it is unavailable, not waiting)`);
    expect(text).not.toContain("Could not report question");
    expect((await sql`SELECT id, delivered_how FROM ticket_questions WHERE worker='XQ' AND delivered_at IS NOT NULL ORDER BY id`)
      .map((row: any) => [Number(row.id), row.delivered_how])).toEqual([[asked.question_id, "live"], [late.question_id, "late"]]);
  }, 120_000);
});
