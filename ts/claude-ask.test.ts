// ask_master (Goal 12) end to end on the REAL broker: a throwaway PostgreSQL database, the broker process, a master
// session (WebSocket, capability "questions") that answers with answer_question, and the real Claude worker driving
// the fake `claude -p` (ts/testing/fake-claude.ts), whose "askmaster" calls go through the real ask-relay. Checks the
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
import { createTestDatabase, dropTestDatabase, provisionAdmin, root, startBroker, TEST_ADMIN_TOKEN } from "./testing";

type Json = Record<string, any>;
const dir = mkdtempSync(join(tmpdir(), "ticket-claude-ask-"));
const home = join(dir, "home");
const keys = join(dir, "keys");
const claudeLog = join(dir, "claude.log");
let dbUrl = "";
let broker: Awaited<ReturnType<typeof startBroker>>;
let sql: ReturnType<typeof connect>;
let tokens: Record<string, string> = {};
let cookie = "";
const stops: (() => Promise<unknown>)[] = [];

beforeAll(async () => {
  mkdirSync(home, { mode: 0o700 });
  const init = Bun.spawnSync(["bun", "ts/broker.ts", "init", "--keys", keys, "--worker", "CQ"], { cwd: root });
  expect(init.exitCode).toBe(0);
  tokens = Object.fromEntries(["A", "CQ"].map(actor => [actor, readFileSync(join(keys, actor + ".token"), "utf8").trim()]));
  dbUrl = await createTestDatabase("claude_ask");
  // The dashboard signs in with an admin token: serve loads the admin identity at start.
  await provisionAdmin(dbUrl);
  broker = await startBroker(keys, dbUrl, dir);
  sql = connect(dbUrl, 1);
  const response = await fetch(broker.base + "/api/session", { method: "POST",
    headers: { "content-type": "application/json", "x-ticket-dashboard": "1" }, body: JSON.stringify({ token: TEST_ADMIN_TOKEN }) });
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
const logged = (event: string): Json[] => existsSync(claudeLog)
  ? readFileSync(claudeLog, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(entry => entry.event === event) : [];
const question = async (id: number) => (await sql`SELECT * FROM ticket_questions WHERE id=${id}`)[0];
const questionsOf = (ticket: string) => sql`SELECT * FROM ticket_questions WHERE ticket_id=${ticket} ORDER BY id`;
/** Let the worker's 30 s spacing pass. */
const age = () => sql`UPDATE ticket_questions SET asked_at = asked_at - interval '31 seconds' WHERE worker='CQ'`;
const ticket = async (id: string) => (await api("GET", `/api/tickets/${id}`)).ticket;
const finished = (id: string) => until(async () => { const t = await ticket(id); return t.status !== "running" && t.status !== "queued" && t; },
  `${id} finished`, 40_000);
const assign = (id: string, body: string) => api("POST", "/api/tickets", { id, worker: "CQ", body, force: true });

function claudeWorker() {
  const fake = join(dir, "fake-claude");
  writeFileSync(fake, `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "testing", "fake-claude.ts")}" "$@"\n`);
  chmodSync(fake, 0o700);
  const tokenFile = join(dir, "CQ.token");
  writeFileSync(tokenFile, tokens.CQ + "\n", { mode: 0o600 });
  const work = join(dir, "work");
  mkdirSync(work, { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !name.startsWith("TICKET_") && !["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY"].includes(name)));
  let stderr = "";
  const child = Bun.spawn(["bun", "ts/claude-worker.ts", "--actor", "CQ", "--broker", broker.base, "--token-file", tokenFile, "--cwd", work,
    "--claude", fake, "--state-dir", join(dir, "state"), "--stop-grace", "1", "--no-sandbox"],
    { cwd: root, env: { ...env, HOME: home, FAKE_CLAUDE_LOG: claudeLog, FAKE_CLAUDE_SLOW_MS: "5000", CLAUDE_CODE_OAUTH_TOKEN: "fixture-oauth-value" },
      stdout: "inherit", stderr: "pipe" });
  const collected = (async () => { for await (const chunk of child.stderr as ReadableStream<Uint8Array>) stderr += new TextDecoder().decode(chunk); })();
  stops.push(async () => { child.kill("SIGKILL"); await child.exited; });
  return { child, stderr: async () => { await collected; return stderr; } };
}

describe("claude worker ask_master on the real broker", () => {
  test("live, late, master unavailable and a 429 refusal; each delivery reported once (question_delivered)", async () => {
    const master = new Master();
    await master.connect();
    const { child, stderr } = claudeWorker();
    await until(async () => (await pin("CQ"))?.online && (await pin("CQ")).kind === "claude", "CQ online as a claude session");

    // Live: master is notified, answers while the call waits; the result carries the answer; reported "live".
    await assign("q-live", "askmaster wait=60 which branch?");
    const asked = await until(() => master.questions.find(event => event.ticket_id === "q-live"), "the question push");
    expect(asked).toMatchObject({ kind: "question", worker: "CQ", body: "askmaster wait=60 which branch?" });
    await master.answer(asked.question_id, "use main");
    expect(await finished("q-live")).toMatchObject({ status: "done",
      result: `Done: askmaster wait=60 which branch?\nAnswer from the coordinator that owns this ticket (question ${asked.question_id}):\nuse main` });
    expect(await until(async () => (await question(asked.question_id)).delivered_how, "the live report")).toBe("live");

    // Late: the 1 s wait runs out; master's answer is injected into the still-running session; reported "late".
    await age();
    await assign("q-late", "askmaster wait=1 slow");
    const late = await until(() => master.questions.find(event => event.ticket_id === "q-late"), "the second question push");
    await until(() => logged("asked").length === 2, "the second ask_master result");
    expect(logged("asked")[1].text).toBe(timeoutText(String(late.question_id)));
    await master.answer(late.question_id, "late body");
    // g16-t4: both the original turn and the late-answer turn belong in the final report.
    expect(await finished("q-late")).toMatchObject({ status: "done",
      result: `Done: askmaster wait=1 slow\n${timeoutText(String(late.question_id))}\n\n---\n\nDone: Late answer from the coordinator that owns this ticket (question ${late.question_id}):\nlate body` });
    expect((await question(late.question_id)).delivered_how).toBe("late");

    // A refusal: within 30 s of the last question the broker answers 429; the agent sees its message, nothing retries.
    await assign("q-429", "askmaster wait=5");
    expect((await finished("q-429")).status).toBe("done");
    expect(logged("asked")[2].text).toMatch(/^could not ask the coordinator that owns this ticket: ask_master: at most one question per 30 s; try again in \d+ s$/);
    expect(await questionsOf("q-429")).toHaveLength(0);

    // Master unavailable: stored, but the call does not wait (asked with 60 s): the fixed text and the note at once.
    await master.disconnect();
    await age();
    await assign("q-off", "askmaster wait=60");
    const started = performance.now();
    expect((await finished("q-off")).status).toBe("done");
    expect(performance.now() - started).toBeLessThan(20_000);
    const [stored] = await questionsOf("q-off");
    expect(stored).toBeDefined();
    expect(logged("asked")[3].text).toBe(`${timeoutText(String(stored.id))}\n${MASTER_UNAVAILABLE}`);

    child.kill("SIGTERM");
    expect(await child.exited).toBe(0);
    const text = await stderr();
    expect(text).toContain(`asked the coordinator that owns it (question ${stored.id}; it is unavailable, not waiting)`);
    expect(text).not.toContain("Could not report question");
    // Each answered question was reported exactly once (the broker keeps the first; the worker sent no other).
    expect((await sql`SELECT id, delivered_how FROM ticket_questions WHERE worker='CQ' AND delivered_at IS NOT NULL ORDER BY id`)
      .map((row: any) => [Number(row.id), row.delivered_how])).toEqual([[asked.question_id, "live"], [late.question_id, "late"]]);
  }, 120_000);
});
