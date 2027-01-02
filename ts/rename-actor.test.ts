// `broker.ts rename-actor` against real PostgreSQL databases (TEST_DATABASE_URL, see ts/testing.ts):
// every table is seeded with rows for A, B and master-codex, and the whole database is compared
// before and after.
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, migrate, migrations } from "./db";
import { ACTOR_COLUMNS, EVENT_DATA_KEYS, renameActor, RenameRefused, resolveDatabaseUrl, summary } from "./rename-actor";
import { provision } from "./auth";
import { createTestDatabase, dropTestDatabase, root, startBroker } from "./testing";

const dir = mkdtempSync(join(tmpdir(), "ticket-rename-"));
const PASSWORD = "s3cret-rename-pw";
const databases: string[] = [];
afterEach(async () => { for (const url of databases.splice(0)) await dropTestDatabase(url); }, 30_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const TABLES = ["tickets", "events", "messages", "dashboard_sessions", "actor_sessions", "released_sessions", "actor_usage", "usage_samples",
  "oauth_clients", "oauth_codes", "oauth_tokens", "model_config_desired", "model_config_reports", "token_events", "token_prices",
  "ticket_leases", "model_tiers", "ticket_questions", "identities", "revoked_keys", "schema_migrations", "chat_settings", "chats", "chat_messages", "chat_files"];

/**
 * A migrated throwaway database whose URL carries a password: the test role's own, or PASSWORD
 * when TEST_DATABASE_URL has none (trust auth then ignores it). Output must never show either.
 */
async function database(label: string) {
  const plain = await createTestDatabase(label);
  databases.push(plain);
  const url = new URL(plain);
  if (!url.password) url.password = PASSWORD;
  const file = join(dir, `${label}-${crypto.randomUUID()}.url`);
  writeFileSync(file, url.toString() + "\n", { mode: 0o600 });
  await using_(plain, sql => migrate(sql));
  return { url: url.toString(), file };
}

async function using_<T>(url: string, fn: (sql: SQL) => Promise<T>): Promise<T> {
  const sql = connect(url, 1);
  try { return await fn(sql); } finally { await sql.close(); }
}

/** Rows for A (the coordinator), B and master-codex in every table, plus text that only looks like "A". */
async function seed(sql: SQL) {
  const usage = (actor: string) => ({ source: "claude-statusline", plan: null, windows: [], spend: null, tokens: null, note: actor });
  await sql`INSERT INTO tickets(id,worker,body,status,result) VALUES
    ('t-b','B','A asks B: review','done','A'), ('t-mc','master-codex','build','running',null), ('t-a','A','self','queued',null)`;
  // Model tiers (migration 12): text that only looks like an actor stays.
  await sql`UPDATE tickets SET tier='S', req_model='A', req_effort='high', model='A', effort='high', model_source='explicit' WHERE id='t-b'`;
  await sql`UPDATE model_tiers SET model='A' WHERE kind='claude' AND tier='S'`;
  await sql`INSERT INTO events(kind,actor,ticket_id,data) VALUES
    ('assigned','A','t-b',${{ worker: "B", body: "A" }}),
    ('assigned','A','t-mc',${{ worker: "master-codex", body: "build" }}),
    ('claimed','B','t-b','{}'),
    ('finished','B','t-b',${{ status: "done", result: "A" }}),
    ('acked','A','t-b','{}'),
    ('message','operator',null,${{ message_id: 1, peer: "A", sender: "operator" }}),
    ('message','A',null,${{ message_id: 2, peer: "A", sender: "A" }}),
    ('message','master-codex','t-mc',${{ message_id: 4, peer: "master-codex", sender: "master-codex" }}),
    ('note','operator','t-b',${{ message_id: 3 }}),
    ('stop','operator','t-mc',${{ worker: "master-codex" }}),
    ('session_reset','operator',null,${{ actor: "A", session_id_short: "abcd1234", failed_tickets: ["t-a"] }}),
    ('presence','A',null,${{ worker: "A", online: true, client: "claude-channel" }}),
    ('presence','master-codex',null,${{ worker: "master-codex", online: true, client: "codex-worker" }}),
    ('lease_forced','A','t-b',${{ ticket: "t-b", worker: "B", conflicts: [{ actor: "A", ticket: "t-a", paths: ["docs/**"], status: "queued" },
      { actor: "master-codex", ticket: "t-mc", paths: ["ts/*"], status: "running" }] }}),
    ('session_rejected','A',null,${{ session_id_short: "ffff0000", kind: "channel" }}),
    ('model_config_set','operator',null,${{ actor: "A", model: "opus", effort: "high", by: "operator" }}),
    ('model_config_set','A',null,${{ actor: "B", model: "claude-sonnet-5-5", effort: "medium", by: "A" }}),
    ('model_tiers_set','operator',null,${{ mapping: { claude: { S: { model: "A", effort: "low" } } }, by: "operator" }}),
    ('assigned','A','t-a',${{ worker: "A", body: "self", tier: "S", model: "A", effort: "high" }}),
    ('ticket_reassigned','A','t-a',${{ ticket: "t-a", from: "B", to: "A", forced: false }}),
    ('ticket_reassigned','operator','t-mc',${{ ticket: "t-mc", from: "A", to: "master-codex", forced: true }}),
    ('assign_forced','A','t-mc',${{ worker: "master-codex", reason: "offline", by: "A" }}),
    ('ticket_cancelled','A','t-b',${{ ticket: "t-b", worker: "B", reason: "A is done", by: "A" }}),
    ('lease_released','A','t-b',${{ ticket: "t-b", worker: "B", reason: "cancelled" }}),
    ('note','operator','t-b',${{ message_id: 5, from: "A", to: "A", by: "A" }}),
    ('question_asked','A','t-a',${{ question_id: 2, worker: "A", body: "A", wait_until: "2026-12-04T00:10:00.000Z", master_state: "offline" }}),
    ('question_answered','A','t-mc',${{ question_id: 1, worker: "master-codex", by: "A", late: false }}),
    ('question_answered','operator','t-b',${{ question_id: 3, worker: "B", by: "operator", late: true }}),
    ('question_closed','operator','t-a',${{ question_id: 2, worker: "A", reason: "reset" }})`;
  // ask_master (migration 13): the asking worker and who answered are actors; question and answer are text.
  await sql`INSERT INTO ticket_questions(id,ticket_id,worker,body,wait_until,status,answer,answered_by,answered_at,delivered_at,delivered_how) VALUES
    (1,'t-mc','master-codex','Which branch?',now(),'answered','A','A',now(),now(),'live'),
    (2,'t-a','A','A',now(),'closed',null,null,null,null,null),
    (3,'t-b','B','Ask A?',now(),'answered','Yes','operator',now(),null,null)`;
  await sql`INSERT INTO messages(peer,sender,kind,body,ticket_id) VALUES
    ('A','operator','chat','Hello A','t-b'), ('A','A','chat','Hi','t-b'), ('A','operator','note','Operator messaged B: A','t-b'),
    ('master-codex','master-codex','chat','done',null), ('B','operator','chat','A',null)`;
  await sql`INSERT INTO dashboard_sessions(session_digest,key_digest,expires_at,actor,role) VALUES ('sd1','kdA', now() + interval '1 day','A','admin')`;
  // Multiple coordinators (migration 20): ticket owners, identities (A's file key revoked, a coordinator A
  // issued, an admin) and the revoked digest.
  await sql`UPDATE tickets SET owner='A'`;
  await sql`INSERT INTO identities(id,role,label,key_digest,created_by,revoked_at,revoked_by) VALUES
    ('A','coordinator','Old A',null,'operator',now(),'admin1'), ('phuong','coordinator','Phương','kdP','A',null,null),
    ('admin1','admin','Admin','kdAdmin','bootstrap',null,null)`;
  await sql`INSERT INTO revoked_keys(key_digest,actor) VALUES ('kdA-file','A')`;
  await sql`INSERT INTO actor_sessions(actor,session_id,kind,account) VALUES
    ('A','mcp:fam1','mcp','a@example.com'), ('B','uuid-b','channel',null), ('master-codex','uuid-mc','codex','codex@example.com'),
    ('worker1-gemini','uuid-g','gemini',null)`;
  await sql`INSERT INTO released_sessions(actor,session_id,stopped) VALUES
    ('A','released-a',false), ('B','released-b',true)`;
  const report = (actor: string) => ({ current: { model: "opus", effort: null }, models: [], applies: "restart",
    applied_request_id: null, observed_at: "2026-12-04T00:00:00.000Z", note: actor });
  await sql`INSERT INTO model_config_desired(actor,model,effort,request_id,updated_by) VALUES
    ('A','opus','high','req-a','operator'), ('B',null,'low','req-b','A')`;
  await sql`INSERT INTO model_config_reports(actor,data) VALUES ('A',${report("A")}), ('worker1-gemini',${report("worker1-gemini")})`;
  // Token events: the actor column changes, the ticket references stay (and keep pointing at the same tickets).
  await sql`INSERT INTO token_events(actor,key,at,model,input,output,total,ticket_id,account,billing) VALUES
    ('A','A:1',now(),'opus',1,2,3,null,'a@example.com','subscription'), ('A','A:2',now(),null,1,1,2,'t-b',null,null),
    ('B','B:1',now(),'opus',5,5,10,'t-b',null,'api_key'), ('master-codex','A',now(),'gpt',1,1,2,'t-mc','codex@example.com',null)`;
  await sql`INSERT INTO token_prices(model,input,output) VALUES ('A*',1,2)`;
  // File leases (migration 10): the holder and who released it are actors; the paths are text.
  await sql`INSERT INTO ticket_leases(ticket_id,actor,paths) VALUES ('t-a','A',${["docs/**"]}), ('t-mc','master-codex',${["ts/*"]})`;
  await sql`INSERT INTO ticket_leases(ticket_id,actor,paths,released_at,released_by,release_reason)
    VALUES ('t-b','B',${["A"]},now(),'A','acked')`;
  await sql`INSERT INTO actor_usage(actor,account,data,observed_at) VALUES
    ('A','a@example.com',${usage("A")},now()), ('B',null,${usage("B")},now()), ('master-codex',null,${usage("master-codex")},now())`;
  await sql`INSERT INTO usage_samples(actor,account,observed_at,data) VALUES
    ('A','a@example.com',now(),${usage("A")}), ('A','a@example.com',now(),${usage("A")}),
    ('B',null,now(),${usage("B")}), ('master-codex',null,now(),${usage("master-codex")})`;
  await sql`INSERT INTO oauth_clients(client_id,secret_digest,auth_method,redirect_uris,client_name,created_at,last_used_at)
    VALUES ('client-1',null,'none','["https://claude.ai/cb"]','A',1,2)`;
  await sql`INSERT INTO oauth_codes(code_digest,client_id,redirect_uri,code_challenge,actor,key_digest,resource,scope,family,expires_at) VALUES
    ('cd-a','client-1','https://claude.ai/cb','ch','A','kdA','https://broker/mcp','mcp','fam1',9999999999999),
    ('cd-mc','client-1','https://claude.ai/cb','ch','master-codex','kdMC','https://broker/mcp','mcp','fam2',9999999999999)`;
  await sql`INSERT INTO oauth_tokens(token_digest,kind,family,client_id,actor,key_digest,resource,scope,expires_at) VALUES
    ('tk-a1','access','fam1','client-1','A','kdA','https://broker/mcp','mcp',9999999999999),
    ('tk-a2','refresh','fam1','client-1','A','kdA','https://broker/mcp','mcp',9999999999999),
    ('tk-b','access','fam3','client-1','B','kdB','https://broker/mcp','mcp',9999999999999),
    ('tk-mc','access','fam2','client-1','master-codex','kdMC','https://broker/mcp','mcp',9999999999999)`;
  await sql`INSERT INTO chats(id,owner,title,level,chosen_worker,worker,last_activity) VALUES
    ('00000000-0000-4000-8000-00000000000a','A','mine','named','A','A','2026-07-01Z'), ('00000000-0000-4000-8000-00000000000b','B','other','named','B','B','2026-07-01Z')`;
  await sql`INSERT INTO chat_messages(chat,number,role,turn,worker,text) VALUES
    ('00000000-0000-4000-8000-00000000000a',1,'assistant',gen_random_uuid(),'A','hi'), ('00000000-0000-4000-8000-00000000000b',1,'assistant',gen_random_uuid(),'B','hi')`;
}

type Snapshot = Record<string, Record<string, unknown>[]>;
/** Tables keyed by actor sort by something the rename does not change. */
const ORDER: Record<string, string> = { actor_sessions: "session_id", released_sessions: "session_id", actor_usage: "data->>'note'",
  model_config_desired: "request_id", model_config_reports: "data->>'note'", token_events: "id", ticket_leases: "ticket_id", ticket_questions: "id",
  identities: "label", revoked_keys: "key_digest" };
async function snapshot(url: string): Promise<Snapshot> {
  return using_(url, async sql => {
    const out: Snapshot = {};
    for (const table of TABLES) {
      out[table] = [...await sql.unsafe(`SELECT * FROM ${table} ORDER BY ${ORDER[table] ?? "1"}`)].map(row => ({ ...row }));
    }
    return out;
  });
}

/** What the rename must produce: exactly the listed columns and event keys equal to `from` change. */
function renamed(before: Snapshot, from: string, to: string): Snapshot {
  const after: Snapshot = structuredClone(before);
  for (const { table, column } of ACTOR_COLUMNS) for (const row of after[table]) if (row[column] === from) row[column] = to;
  for (const row of after.events) {
    const data = row.data as Record<string, unknown>;
    for (const { key, kinds } of EVENT_DATA_KEYS) if (data[key] === from && (!kinds || kinds.includes(row.kind as string))) data[key] = to;
    // lease_forced: each conflict's actor.
    if (Array.isArray(data.conflicts)) for (const c of data.conflicts as Record<string, unknown>[]) if (c.actor === from) c.actor = to;
  }
  return after;
}

function cli(args: string[], env: Record<string, string> = {}, timeout?: number) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("TICKET_") && name !== "DATABASE_URL"));
  const result = Bun.spawnSync(["bun", "ts/broker.ts", "rename-actor", ...args], { cwd: root, env: { ...clean, ...env }, timeout, killSignal: "SIGKILL" });
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

function noSecret(output: { stdout: string; stderr: string }, url: string) {
  const password = decodeURIComponent(new URL(url).password);
  for (const text of [output.stdout, output.stderr]) {
    expect(text).not.toContain(PASSWORD);
    if (password) expect(text).not.toContain(password);
    expect(text).not.toContain(url);
    expect(text).not.toContain(new URL(url).host + new URL(url).pathname);
  }
}

describe("rename-actor", () => {
  test("migration 12 (model tiers) adds no actor columns", async () => {
    const columns = async (max: number) => {
      const url = await createTestDatabase("cols" + max);
      databases.push(url);
      const fresh = connect(url, 1);
      try {
        await fresh.begin(async tx => {
          await tx`CREATE TABLE schema_migrations (version int PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;
          for (const m of migrations.filter(m => m.version <= max)) await tx.unsafe(m.sql);
        });
        return new Set<string>((await fresh`SELECT table_name || '.' || column_name AS c FROM information_schema.columns
          WHERE table_schema = 'public'`).map((r: any) => r.c as string));
      } finally { await fresh.close(); }
    };
    const before = await columns(11), after = await columns(12);
    const added = [...after].filter(c => !before.has(c)).sort();
    expect(added).toEqual(["model_tiers.effort", "model_tiers.kind", "model_tiers.model", "model_tiers.tier", "model_tiers.updated_at",
      "notify_settings.extra_events",
      "tickets.effort", "tickets.model", "tickets.model_source", "tickets.req_effort", "tickets.req_model", "tickets.tier"].sort());
    const actorColumns = new Set(ACTOR_COLUMNS.map(c => `${c.table}.${c.column}`));
    for (const column of added) {
      expect(actorColumns.has(column)).toBe(false);
      expect(["actor", "worker", "peer", "sender", "created_by", "assigned_by", "owner", "released_by", "updated_by"])
        .not.toContain(column.split(".")[1]);
    }
  });

  test("migration 13 (ask_master) adds ticket_questions, whose actor columns worker and answered_by are both renamed", async () => {
    const columns = async (max: number) => {
      const url = await createTestDatabase("cols" + max);
      databases.push(url);
      const fresh = connect(url, 1);
      try {
        await fresh.begin(async tx => {
          await tx`CREATE TABLE schema_migrations (version int PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;
          for (const m of migrations.filter(m => m.version <= max)) await tx.unsafe(m.sql);
        });
        return new Set<string>((await fresh`SELECT table_name || '.' || column_name AS c FROM information_schema.columns
          WHERE table_schema = 'public'`).map((r: any) => r.c as string));
      } finally { await fresh.close(); }
    };
    const before = await columns(12), after = await columns(13);
    const added = [...after].filter(c => !before.has(c)).sort();
    expect(added).toEqual(["answer", "answered_at", "answered_by", "asked_at", "body", "delivered_at", "delivered_how", "id", "notified_at",
      "status", "ticket_id", "wait_until", "worker"].map(c => `ticket_questions.${c}`).sort());
    const actorColumns = new Set(ACTOR_COLUMNS.map(c => `${c.table}.${c.column}`));
    expect(added.filter(c => actorColumns.has(c))).toEqual(["ticket_questions.answered_by", "ticket_questions.worker"]);
    expect(EVENT_DATA_KEYS.find(k => k.key === "by")!.kinds).toContain("question_answered");
  });

  test("renames A to master in every actor column and event field, leaving everything else alone", async () => {
    const db = await database("rename");
    await using_(db.url, seed);
    const before = await snapshot(db.url);
    const run = cli(["--database-url-file", db.file, "--from", "A", "--to", "master"]);
    expect(run).toMatchObject({ code: 0, stderr: "" });
    noSecret(run, db.url);
    const after = await snapshot(db.url);
    expect(after).toEqual(renamed(before, "A", "master"));
    expect(after).not.toEqual(before);
    // Independent of the column list: an exact "A" may survive only in free text, and in from, to and
    // by of event kinds that do not name actors there (the note event).
    const leftovers: string[] = [];
    const scan = (value: unknown, path: string) => {
      if (value === "A") leftovers.push(path);
      else if (value && typeof value === "object" && !(value instanceof Date)) {
        for (const [key, inner] of Object.entries(value)) scan(inner, `${path}.${key}`);
      }
    };
    for (const [table, rows] of Object.entries(after)) for (const row of rows) for (const [column, value] of Object.entries(row)) scan(value, `${table}.${column}`);
    // Model tiers (migration 12) store model names, never actors.
    expect([...new Set(leftovers)].sort()).toEqual(["actor_usage.data.note", "events.data.body", "events.data.by", "events.data.from",
      "events.data.mapping.claude.S.model", "events.data.model", "events.data.result", "events.data.to",
      "messages.body", "model_config_reports.data.note", "model_tiers.model", "oauth_clients.client_name", "ticket_leases.paths.0",
      "ticket_questions.answer", "ticket_questions.body",
      "tickets.model", "tickets.req_model", "tickets.result", "token_events.key", "usage_samples.data.note"]);
    // The per-location summary.
    const counts = Object.fromEntries(run.stdout.trim().split("\n").slice(1).map(line => line.trim().split(/\s+/)).map(([k, v]) => [k, Number(v)]));
    expect(counts).toEqual({
      "tickets.worker": 1, "events.actor": 15, "messages.peer": 3, "messages.sender": 1, "actor_sessions.actor": 1, "released_sessions.actor": 1,
      "actor_usage.actor": 1, "usage_samples.actor": 2, "oauth_codes.actor": 1, "oauth_tokens.actor": 2,
      "model_config_desired.actor": 1, "model_config_desired.updated_by": 1, "model_config_reports.actor": 1, "token_events.actor": 2,
      "ticket_leases.actor": 1, "ticket_leases.released_by": 1, "ticket_questions.worker": 1, "ticket_questions.answered_by": 1,
      "chats.owner": 1, "chats.chosen_worker": 1, "chats.worker": 1, "chat_messages.worker": 1,
      "tickets.owner": 3, "identities.id": 1, "identities.created_by": 1, "identities.revoked_by": 0, "revoked_keys.actor": 1,
      "dashboard_sessions.actor": 1,
      "events.data.worker": 4, "events.data.peer": 2, "events.data.sender": 1, "events.data.actor": 2,
      "events.data.from": 1, "events.data.to": 1, "events.data.by": 4,
      "events.data.conflicts.actor": 1, total: 64 });
    expect(run.stdout.split("\n")[0]).toBe("Renamed A to master");
    // Spot checks on what must stay: master-codex, B, free text, digests and the dashboard session.
    expect(after.tickets.find(t => t.id === "t-mc")!.worker).toBe("master-codex");
    expect(after.tickets.find(t => t.id === "t-b")).toMatchObject({ worker: "B", body: "A asks B: review", result: "A" });
    expect(after.events.filter(e => e.actor === "master-codex")).toHaveLength(2);
    expect(after.events.find(e => e.kind === "finished")!.data).toEqual({ status: "done", result: "A" });
    // from, to and by are renamed only in the event kinds that put an actor there.
    expect(after.events.find(e => e.kind === "note" && (e.data as any).message_id === 5)!.data).toEqual({ message_id: 5, from: "A", to: "A", by: "A" });
    expect(after.events.filter(e => e.kind === "ticket_reassigned").map(e => e.data)).toEqual([
      { ticket: "t-a", from: "B", to: "master", forced: false }, { ticket: "t-mc", from: "master", to: "master-codex", forced: true }]);
    expect(after.events.find(e => e.kind === "session_reset")!.data).toEqual({ actor: "master", session_id_short: "abcd1234", failed_tickets: ["t-a"] });
    expect(after.messages.map(m => [m.peer, m.sender, m.body])).toEqual([["master", "operator", "Hello A"], ["master", "master", "Hi"],
      ["master", "operator", "Operator messaged B: A"], ["master-codex", "master-codex", "done"], ["B", "operator", "A"]]);
    expect(after.actor_sessions.map(s => s.actor).sort()).toEqual(["B", "master", "master-codex", "worker1-gemini"]);
    expect(after.released_sessions.map(s => [s.actor, s.session_id, s.stopped]))
      .toEqual([["master", "released-a", false], ["B", "released-b", true]]);
    // Who set a desired config: the coordinator's ID is renamed too ("operator" is no actor and stays).
    expect(after.model_config_desired.map(r => [r.actor, r.model, r.effort, r.updated_by]))
      .toEqual([["master", "opus", "high", "operator"], ["B", null, "low", "master"]]);
    expect(after.model_config_reports.map(r => r.actor)).toEqual(["master", "worker1-gemini"]);
    expect(after.token_events.map(r => [r.actor, r.key, r.ticket_id])).toEqual([["master", "A:1", null], ["master", "A:2", "t-b"],
      ["B", "B:1", "t-b"], ["master-codex", "A", "t-mc"]]);
    expect(after.token_prices).toEqual(before.token_prices);
    expect(after.ticket_leases.map(r => [r.ticket_id, r.actor, r.paths, r.released_by])).toEqual([["t-a", "master", ["docs/**"], null],
      ["t-b", "B", ["A"], "master"], ["t-mc", "master-codex", ["ts/*"], null]]);
    expect((after.events.find(e => e.kind === "lease_forced")!.data as any).conflicts.map((c: any) => [c.actor, c.ticket]))
      .toEqual([["master", "t-a"], ["master-codex", "t-mc"]]);
    expect(after.oauth_tokens.filter(t => t.actor === "master").map(t => [t.token_digest, t.key_digest, t.family]))
      .toEqual([["tk-a1", "kdA", "fam1"], ["tk-a2", "kdA", "fam1"]]);
    expect(after.oauth_clients).toEqual(before.oauth_clients);
    // The dashboard session's signed-in actor is renamed; its digests stay.
    expect(after.dashboard_sessions.map(r => [r.session_digest, r.key_digest, r.actor, r.role])).toEqual([["sd1", "kdA", "master", "admin"]]);
    // Migration 20: owners, identity IDs and their creators, and revoked digests' actors; labels and digests stay.
    expect(after.tickets.map(t => t.owner)).toEqual(["master", "master", "master"]);
    expect(after.identities.map(r => [r.id, r.label, r.key_digest, r.created_by, r.revoked_by])).toEqual([
      ["admin1", "Admin", "kdAdmin", "bootstrap", null], ["master", "Old A", null, "operator", "admin1"], ["phuong", "Phương", "kdP", "master", null]]);
    expect(after.revoked_keys.map(r => [r.key_digest, r.actor])).toEqual([["kdA-file", "master"]]);
    // ask_master: the asking worker and the coordinator as the answerer are renamed; "operator", B and the texts stay.
    expect(after.ticket_questions.map(r => [r.id, r.worker, r.body, r.answer, r.answered_by])).toEqual([
      ["1", "master-codex", "Which branch?", "A", "master"], ["2", "master", "A", null, null], ["3", "B", "Ask A?", "Yes", "operator"]]);
    expect(after.events.filter(e => String(e.kind).startsWith("question_")).map(e => [e.kind, e.actor, (e.data as any).worker, (e.data as any).by]))
      .toEqual([["question_asked", "master", "master", undefined], ["question_answered", "master", "master-codex", "master"],
        ["question_answered", "operator", "B", "operator"], ["question_closed", "operator", "master", undefined]]);
    // The usage report's JSON is data the client sent: unchanged.
    expect((after.actor_usage.find(u => u.actor === "master")!.data as any).note).toBe("A");
  }, 60000);

  test("a second run is a no-op that says already renamed", async () => {
    const db = await database("again");
    await using_(db.url, seed);
    expect(cli(["--database-url-file", db.file, "--from", "A", "--to", "master"]).code).toBe(0);
    const once = await snapshot(db.url);
    const again = cli(["--database-url-file", db.file, "--from", "A", "--to", "master"]);
    expect(again).toMatchObject({ code: 0, stderr: "" });
    expect(again.stdout.trim()).toBe("already renamed: no rows name A, 60 name master; nothing changed");
    expect(await snapshot(db.url)).toEqual(once);
    // An empty database has nothing to rename.
    const empty = await database("empty");
    expect(cli(["--database-url-file", empty.file, "--from", "A", "--to", "master"]).stdout.trim())
      .toBe("nothing to rename: no rows name A or master");
  }, 60000);

  test("refuses, changing nothing, when master already has rows anywhere", async () => {
    for (const [label, plant] of [
      ["pin", (sql: SQL) => sql`INSERT INTO actor_sessions(actor,session_id,kind) VALUES ('master','uuid-m','channel')`],
      ["usage", (sql: SQL) => sql`INSERT INTO actor_usage(actor,data,observed_at) VALUES ('master','{}',now())`],
      ["event", (sql: SQL) => sql`INSERT INTO events(kind,actor,data) VALUES ('presence','operator',${{ worker: "master" }})`],
      ["message", (sql: SQL) => sql`INSERT INTO messages(peer,sender,kind,body) VALUES ('B','master','chat','x')`],
      ["model-config", (sql: SQL) => sql`INSERT INTO model_config_desired(actor,model,effort,request_id,updated_by) VALUES ('master','m',null,'r','operator')`],
      ["identity", (sql: SQL) => sql`INSERT INTO identities(id,role,created_by) VALUES ('master','coordinator','admin1')`],
      ["owner", (sql: SQL) => sql`INSERT INTO tickets(id,worker,body,owner) VALUES ('t-m','B','x','master')`],
    ] as const) {
      const db = await database(`refuse-${label}`);
      await using_(db.url, async sql => { await seed(sql); await plant(sql); });
      const before = await snapshot(db.url);
      const run = cli(["--database-url-file", db.file, "--from", "A", "--to", "master"]);
      expect({ label, code: run.code, stdout: run.stdout }).toEqual({ label, code: 1, stdout: "" });
      expect(run.stderr).toMatch(/^rename-actor: refused, nothing changed: master already has rows \(.+ 1\) while A has 60; refusing to merge two actors\n$/);
      noSecret(run, db.url);
      expect(await snapshot(db.url)).toEqual(before);
    }
  }, 120000);

  test("rejects --from equal to --to, invalid IDs and missing options before touching the database", async () => {
    const db = await database("ids");
    await using_(db.url, seed);
    const before = await snapshot(db.url);
    for (const [from, to] of [["A", "A"], ["A", "a"], ["A", "-bad"], ["A", "has space"], ["", "master"], ["A", "x".repeat(65)]]) {
      const run = cli(["--database-url-file", db.file, `--from=${from}`, `--to=${to}`]);
      expect({ from, to, code: run.code }).toEqual({ from, to, code: from ? 1 : 2 });
    }
    expect(cli(["--database-url-file", db.file, "--from", "A", "--to", "A"]).stderr).toContain("must name different actors");
    expect(cli(["--database-url-file", db.file, "--from", "A", "--to=-bad"]).stderr).toContain("must be actor IDs");
    expect(cli(["--database-url-file", db.file, "--to", "master"]).code).toBe(2);
    expect(cli(["--database-url-file", db.file, "--from", "A", "--to", "master", "--bogus"]).code).toBe(2);
    expect(await snapshot(db.url)).toEqual(before);
    await expect(using_(db.url, sql => renameActor(sql, "A", "A"))).rejects.toBeInstanceOf(RenameRefused);
  }, 60000);

  test("master-codex is never treated as the coordinator, in either direction", async () => {
    const db = await database("mc");
    await using_(db.url, seed);
    const before = await snapshot(db.url);
    // Renaming master-codex touches only its own rows; master stays free.
    const run = cli(["--database-url-file", db.file, "--from", "master-codex", "--to", "codex-1"]);
    expect(run.code).toBe(0);
    const after = await snapshot(db.url);
    expect(after).toEqual(renamed(before, "master-codex", "codex-1"));
    expect(JSON.stringify(after)).not.toContain('"master"');
    // And renaming A to master after that still works and leaves codex-1 alone.
    expect(cli(["--database-url-file", db.file, "--from", "A", "--to", "master"]).code).toBe(0);
    expect(await snapshot(db.url)).toEqual(renamed(after, "A", "master"));
  }, 60000);

  test("--dry-run prints the counts and changes nothing", async () => {
    const db = await database("dry");
    await using_(db.url, seed);
    const before = await snapshot(db.url);
    const run = cli(["--database-url-file", db.file, "--from", "A", "--to", "master", "--dry-run"]);
    expect(run.code).toBe(0);
    expect(run.stdout.split("\n")[0]).toBe("Dry run (rolled back): would rename A to master");
    expect(run.stdout).toMatch(/total\s+60/);
    expect(await snapshot(db.url)).toEqual(before);
  }, 60000);

  test("refuses while a broker runs, even with --ignore-other-connections (the broker lock)", async () => {
    const db = await database("lock");
    await using_(db.url, seed);
    const keys = join(dir, `keys-${crypto.randomUUID()}`);
    provision(keys, ["B", "master-codex"], false);
    const brokerDir = mkdtempSync(join(dir, "broker-"));
    const broker = await startBroker(keys, db.url, brokerDir);
    try {
      const refused = cli(["--database-url-file", db.file, "--from", "A", "--to", "master", "--ignore-other-connections"]);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("A broker is running (it holds the broker lock on this database). Stop it first.");
      noSecret(refused, db.url);
    } finally { await broker.stop(); }
    const renamed = cli(["--database-url-file", db.file, "--from", "A", "--to", "master"]);
    expect(renamed.stderr).toBe("");
    expect(renamed.code).toBe(0);
  }, 60000);

  test("fails safe while a broker may be running: other connections, held locks", async () => {
    const db = await database("busy");
    await using_(db.url, seed);
    const before = await snapshot(db.url);
    // An idle connection (a running broker keeps a pool) makes it refuse.
    const other = new SQL(db.url, { max: 1, idleTimeout: 0, connectionTimeout: 10, connection: { statement_timeout: "10000" } });
    try {
      // close() completes on the client before PostgreSQL necessarily removes
      // the seed and snapshot connections from pg_stat_activity.
      const deadline = performance.now() + 10_000;
      for (;;) {
        const [{ n }] = await other`SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'`;
        if (n === 0) break;
        if (performance.now() >= deadline) throw new Error(`${n} fixture connections still visible in pg_stat_activity`);
        await Bun.sleep(25);
      }
      const args = ["--database-url-file", db.file, "--from", "A", "--to", "master"];
      const ignoreOther = [...args, "--ignore-other-connections"];
      const busy = cli(args, {}, 15_000);
      expect(busy.code).toBe(1);
      expect(busy.stderr).toContain("1 other connection(s) to this database: is the broker still running? Stop it first");
      expect(await snapshot(db.url)).toEqual(before);
      // A transaction holding a lock on a touched table: it waits 5 s for the lock, then refuses.
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      let locked!: () => void;
      const isLocked = new Promise<void>(resolve => { locked = resolve; });
      const holder = other.begin(async tx => {
        await tx`UPDATE tickets SET result=result WHERE id='t-b'`;
        locked();
        await held;
      });
      try {
        await Promise.race([isLocked, holder]);
        const started = performance.now();
        const blocked = cli(ignoreOther, {}, 15_000);
        expect(blocked.code).toBe(1);
        expect(blocked.stderr).toContain("The tables stayed locked for 5s: a broker is probably still running. Stop it first.");
        expect(performance.now() - started).toBeGreaterThan(4500);
      } finally {
        release();
        await holder;
      }
      expect(await snapshot(db.url)).toEqual(before);
      // With the lock gone, --ignore-other-connections lets it run beside that idle connection.
      expect(cli(ignoreOther, {}, 15_000).code).toBe(0);
    } finally {
      await other.close();
    }
    expect(await snapshot(db.url)).toEqual(renamed(before, "A", "master"));
  }, 60000);

  test("refuses a schema it does not know, without changing anything", async () => {
    const db = await database("schema");
    await using_(db.url, seed);
    await using_(db.url, sql => sql`INSERT INTO schema_migrations(version) VALUES (99)`);
    const newer = cli(["--database-url-file", db.file, "--from", "A", "--to", "master"]);
    expect(newer.code).toBe(1);
    expect(newer.stderr).toContain(`The database schema is version 99, but this rename knows version ${Math.max(...migrations.map(m => m.version))}`);
    await using_(db.url, async sql => {
      await sql`DELETE FROM schema_migrations WHERE version=99`;
      await sql`ALTER TABLE tickets ADD COLUMN created_by text`;
    });
    const before = await snapshot(db.url);
    const unknown = cli(["--database-url-file", db.file, "--from", "A", "--to", "master"]);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain("Unknown actor-like columns: tickets.created_by");
    expect(await snapshot(db.url)).toEqual(before);
  }, 60000);

  test("takes the URL from --database-url, TICKET_DATABASE_URL or DATABASE_URL, and never prints it", async () => {
    const db = await database("url");
    await using_(db.url, seed);
    const flag = cli(["--database-url", db.url, "--from", "A", "--to", "master", "--dry-run"]);
    expect(flag.code).toBe(0);
    noSecret(flag, db.url);
    expect(cli(["--from", "A", "--to", "master", "--dry-run"], { DATABASE_URL: db.url }).code).toBe(0);
    expect(cli(["--from", "A", "--to", "master", "--dry-run"], { TICKET_DATABASE_URL: db.url }).code).toBe(0);
    const missing = cli(["--from", "A", "--to", "master"]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("Pass --database-url-file PATH");
    // A connection failure names neither the URL nor its password.
    const wrong = new URL(db.url);
    wrong.port = "1";
    const refused = cli(["--database-url", wrong.toString(), "--from", "A", "--to", "master"]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toStartWith("rename-actor: failed, nothing changed:");
    noSecret(refused, wrong.toString());
    expect(() => resolveDatabaseUrl(undefined, "mysql://x")).toThrow("Expected a postgres:// database URL");
    expect(summary("A", "master", { status: "nothing" })).toBe("nothing to rename: no rows name A or master");
  }, 60000);
});
