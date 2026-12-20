// Goal 15 hardening 13: the dashboard's POST /api/tickets passes continue_of to assign_task, with the
// same checks (400 malformed, self or unknown; 409 not finished; another worker allowed). In process
// (Broker and Dashboard) on a throwaway PostgreSQL database.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth, SignInLimiter, provision } from "./auth";
import { Broker } from "./core";
import { Dashboard } from "./dashboard";
import { connect, migrate, type Sql } from "./db";
import { TICKET_MODEL } from "./ticket-model";
import { addAdmin, createTestDatabase, dropTestDatabase } from "./testing";

const dir = mkdtempSync(join(tmpdir(), "ticket-dash-cont-"));
const keys = join(dir, "keys");
let dbUrl = "";
let sql: Sql;
let broker: Broker;
let dashboard: Dashboard;
let cookie = "";
const fakeServer = { timeout() {} } as any;
const sessions: Record<string, string> = {};

async function api(method: string, path: string, body?: unknown) {
  const request = new Request(`http://x${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: { cookie, "content-type": "application/json", "x-ticket-dashboard": "1" } });
  const response = (await dashboard.handle(request, new URL(request.url), fakeServer))!;
  return { status: response.status, body: await response.json() as any };
}
const claim = (worker: string, id: string) =>
  broker.dispatch({ actor: worker }, "claim_task", { id }, sessions[worker], new Set([TICKET_MODEL])) as Promise<any>;
const post = (body: Record<string, unknown>) => api("POST", "/api/tickets", { body: "work", force: true, ...body });

/** A ticket that has run and finished on the worker. */
async function finished(worker: string, id: string, status = "done") {
  expect((await post({ id, worker })).status).toBe(200);
  expect((await claim(worker, id)).claimed_now).toBe(true);
  await broker.dispatch({ actor: worker }, "set_session", { id, session: `sess-${id}` }, sessions[worker]);
  await broker.dispatch({ actor: worker }, "finish_task", { id, status, result: `result of ${id}` }, sessions[worker]);
}

beforeAll(async () => {
  provision(keys, ["B", "C"], false);
  const auth = new Auth(keys);
  dbUrl = await createTestDatabase("dashcont");
  sql = connect(dbUrl, 10);
  await migrate(sql);
  broker = new Broker(sql, auth);
  dashboard = new Dashboard(broker, new SignInLimiter(), false);
  // The dashboard signs in with an admin token (an admin identity, as serve loads it).
  const token = addAdmin(broker.auth);
  const request = new Request("http://x/api/session", { method: "POST", body: JSON.stringify({ token }),
    headers: { "content-type": "application/json", "x-ticket-dashboard": "1" } });
  cookie = (await dashboard.handle(request, new URL(request.url), fakeServer))!.headers.get("set-cookie")!.split(";")[0];
  for (const [actor, kind] of [["B", "claude"], ["C", "codex"]] as const) {
    sessions[actor] = crypto.randomUUID();
    await broker.pin(actor, sessions[actor], kind);
  }
});
afterAll(async () => {
  await broker?.settle();
  await sql?.close();
  if (dbUrl) await dropTestDatabase(dbUrl);
  rmSync(dir, { recursive: true, force: true });
});

describe("POST /api/tickets continue_of", () => {
  test("a follow-up on the same worker: the claim's run.continue resumes the session", async () => {
    await finished("B", "dc-prev");
    const made = await post({ id: "dc-same", worker: "B", continue_of: "dc-prev" });
    expect(made.status).toBe(200);
    expect(made.body.continue_of).toBe("dc-prev");
    expect((await claim("B", "dc-same")).run.continue)
      .toEqual({ of: "dc-prev", session: "sess-dc-prev", previous_status: "done", previous_result: "result of dc-prev" });
    expect((await api("GET", "/api/tickets/dc-same")).body.ticket.continue_of).toBe("dc-prev");
  });

  test("another worker is allowed: a fresh session with the previous result", async () => {
    const made = await post({ id: "dc-other", worker: "C", continue_of: "dc-prev" });
    expect(made.status).toBe(200);
    expect((await claim("C", "dc-other")).run.continue)
      .toEqual({ of: "dc-prev", session: null, previous_status: "done", previous_result: "result of dc-prev" });
  });

  test("a failed ticket can be continued; a retry of the same POST is unchanged, a different continue_of is a 409", async () => {
    await finished("B", "dc-failed", "failed");
    expect((await post({ id: "dc-f2", worker: "B", continue_of: "dc-failed" })).status).toBe(200);
    expect((await post({ id: "dc-f2", worker: "B", continue_of: "dc-failed" })).status).toBe(200);
    expect((await post({ id: "dc-f2", worker: "B", continue_of: "dc-prev" })).status).toBe(409);
  });

  test("refused: malformed 400, itself 400, unknown 404, not finished 409; nothing is created", async () => {
    expect((await post({ id: "dc-live", worker: "B" })).status).toBe(200);
    for (const [id, continue_of, status] of [
      ["dc-bad1", "-bad", 400], ["dc-bad2", 7, 400], ["dc-bad3", "dc-bad3", 400], ["dc-bad4", "dc-missing", 404], ["dc-bad5", "dc-live", 409],
    ] as const) {
      const response = await post({ id, worker: "B", continue_of });
      expect({ id, status: response.status, error: typeof response.body.error }).toEqual({ id, status, error: "string" });
      expect((await api("GET", `/api/tickets/${id}`)).status).toBe(404);
    }
  });

  test("without continue_of (or with null) the ticket is unchanged", async () => {
    for (const [id, extra] of [["dc-none", {}], ["dc-null", { continue_of: null }]] as const) {
      const made = await post({ id, worker: "B", ...extra });
      expect(made.status).toBe(200);
      expect(made.body.continue_of).toBeNull();
      expect((await claim("B", id)).run.continue).toBeUndefined();
    }
  });
});
