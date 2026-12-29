// reset_worker: a coordinator frees a worker whose old session the broker still holds after a crash,
// and nothing else: never a live worker, one that may still reconnect, or another owner's running ticket.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth, provision } from "./auth";
import { aTools, Broker, RESET_AWAY_MS, workerTools } from "./core";
import { connect, migrate, type Sql } from "./db";
import { issueIdentity, loadIdentities } from "./identities";
import { createTestDatabase, dropTestDatabase } from "./testing";

const dir = mkdtempSync(join(tmpdir(), "ticket-reset-"));
let dbUrl = "", sql: Sql, broker: Broker;
const sessions: Record<string, string> = {};
let seq = 0;

beforeAll(async () => {
  const keys = join(dir, "keys");
  provision(keys, ["B"], false);
  const auth = new Auth(keys);
  dbUrl = await createTestDatabase("resetworker");
  sql = connect(dbUrl, 10);
  await migrate(sql);
  await issueIdentity(sql, auth, "K", "coordinator", null, "cli");
  const { rows, revoked } = await loadIdentities(sql);
  auth.applyIdentities(rows, revoked);
  broker = new Broker(sql, auth);
  broker.startedAt = performance.now() - RESET_AWAY_MS - 1000;
});
afterAll(async () => {
  await broker?.settle();
  await sql?.close();
  if (dbUrl) await dropTestDatabase(dbUrl);
  rmSync(dir, { recursive: true, force: true });
});

const pin = () => broker.pin("B", sessions.B = crypto.randomUUID(), "claude");
const away = (seconds: number) => sql`UPDATE actor_sessions SET last_seen_at = now() - make_interval(secs => ${seconds}) WHERE actor='B'`;
const reset = (actor = "A", worker = "B") => broker.dispatch({ actor }, "reset_worker", { worker }) as Promise<any>;
async function refusal(call: Promise<unknown>) {
  try { await call; } catch (error: any) { return `${error.status} ${error.message}`; }
  throw new Error("expected a refusal");
}
async function running(owner: string) {
  const id = `r-${++seq}`;
  await broker.dispatch({ actor: owner }, "assign_task", { id, worker: "B", body: "work", force: true });
  await broker.dispatch({ actor: "B" }, "claim_task", { id }, sessions.B);
  return id;
}

test("frees a crashed worker: its own ticket fails, the audit names the coordinator, a new process connects", async () => {
  await pin();
  const id = await running("A");
  await away(600);
  const old = sessions.B;
  expect(await reset()).toEqual({ ok: true, worker: "B", failed_tickets: [id] });
  const [ticket] = await sql`SELECT status, result FROM tickets WHERE id=${id}`;
  expect(ticket).toMatchObject({ status: "failed", result: expect.stringContaining("Session reset by A") });
  const [event] = await sql`SELECT actor, data FROM events WHERE kind='session_reset' ORDER BY id DESC LIMIT 1`;
  expect(event).toMatchObject({ actor: "A", data: { actor: "B", failed_tickets: [id] } });
  await pin();
  expect(await refusal(broker.pin("B", old, "claude"))).toStartWith("409");
});

test("refuses a live worker, one that may be reconnecting, a fresh broker, and one without a pin", async () => {
  await away(600);
  broker.connected.set("B", { data: {} } as any);
  expect(await refusal(reset())).toContain("409 B is online");
  broker.connected.delete("B");
  await away(30);
  expect(await refusal(reset())).toContain("409 B may still be reconnecting");
  await away(600);
  const started = broker.startedAt;
  broker.startedAt = performance.now();
  expect(await refusal(reset())).toContain("409 B may still be reconnecting");
  broker.startedAt = started;
  expect(await reset()).toMatchObject({ ok: true, failed_tickets: [] });
  expect(await refusal(reset())).toContain("409 B has no session to reset");
});

test("another owner's running ticket refuses the reset and keeps running", async () => {
  await pin();
  const id = await running("K");
  await away(600);
  expect(await refusal(reset("A"))).toBe("409 B has a running ticket that is not yours; ask its owner or an admin");
  expect((await sql`SELECT status FROM tickets WHERE id=${id}`)[0].status).toBe("running");
  expect(await reset("K")).toMatchObject({ failed_tickets: [id] });
});

test("only coordinators, only workers, and not in Code Mode", async () => {
  await pin();
  await away(600);
  expect(await refusal(broker.dispatch({ actor: "B" }, "reset_worker", { worker: "B" }, sessions.B))).toStartWith("403");
  expect(await refusal(reset("A", "K"))).toStartWith("400");
  expect(await refusal(reset("K", "A"))).toStartWith("400");
  expect(aTools.has("reset_worker") || workerTools.has("reset_worker")).toBe(false);
});
