// Helper for deploy/staging/staging-check.sh: the parts that need HTTP or SQL. It talks only to the
// throwaway broker the check started (STAGING_BASE) and to the throwaway test database it created.
// It never prints a token or a database URL. Subcommands (exit 0 = ok, 1 = not ok, 2 = usage):
//   guard FILE...             refuse (exit 3) when $TEST_DATABASE_URL names the same server and database
//                             as the URL in an existing FILE; exit 4 when such a file cannot be read
//   db-create FILE            create a tc_test_* database from $TEST_DATABASE_URL, URL into FILE (mode 600)
//   db-drop FILE              drop the database named in FILE (only tc_test_* names are ever dropped)
//   online ACTOR SECONDS      wait until ACTOR is online; prints its session kind
//   assign ID ACTOR BODY      assign a ticket as the coordinator (force: a throwaway broker has no usage yet)
//   wait ID SECONDS           wait for a final ticket status; prints "STATUS <status>", then the result
//   tokens ACTOR ID SECONDS   wait for token_events rows of the ticket; prints a one-line summary
//   released ACTOR SECONDS    wait for the session_released audit event and for the pin to be gone
//   model ACTOR NAME EFFORTS SECONDS
//                             wait for ACTOR's model report, resolve NAME in the worker's own model list
//                             (the exact ID, else an ID or label equal to it, else the one ID or label
//                             that contains it, case ignored), take the first of EFFORTS (comma list,
//                             may be empty) that the model offers, and set both as the desired model
//                             config on this throwaway broker; prints "ID<TAB>LABEL<TAB>EFFORT|-"
//   current ACTOR             the model and effort ACTOR last reported running: "MODEL<TAB>EFFORT|-"
// Environment: STAGING_BASE (http://127.0.0.1:PORT), STAGING_ADMIN_PASSWORD_FILE (the password of the admin staging-admin: the dashboard signs in admins only, by ID and password), STAGING_DB_URL_FILE.
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "../../ts/db";
import { createTestDatabase, dropTestDatabase } from "../../ts/testing";

type Json = Record<string, any>;
const [command, ...args] = Bun.argv.slice(2);

const fail = (message: string, code = 1): never => { console.error(message); process.exit(code); };
const need = (name: string) => process.env[name] || fail(`${name} is required`, 2);
const seconds = (value: string | undefined) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 && n <= 3600 ? n : fail("Expected a number of seconds between 0 and 3600", 2);
};

/** Host, port and database name of a postgres URL: what two URLs must share to be the same database. */
function identity(text: string): string | undefined {
  try {
    const url = new URL(text.trim());
    return `${url.protocol}//${url.hostname}:${url.port || "5432"}${url.pathname}`;
  } catch { return undefined; }
}

async function until<T>(test: () => Promise<T | undefined | null | false>, milliseconds: number): Promise<T | undefined> {
  const end = Date.now() + milliseconds;
  while (true) {
    try {
      const value = await test();
      if (value) return value;
    } catch { /* the broker may still be starting; try again */ }
    if (Date.now() > end) return undefined;
    await Bun.sleep(250);
  }
}

let cookie = "";
async function api(method: string, path: string, body?: unknown): Promise<Json> {
  if (!cookie) {
    // The dashboard signs in an admin by ID and password only (migration 21; staging-check.sh runs add-admin --password).
    const password = readFileSync(need("STAGING_ADMIN_PASSWORD_FILE"), "utf8").replace(/\r?\n$/, "");
    const login = await fetch(need("STAGING_BASE") + "/api/session", { method: "POST",
      headers: { "content-type": "application/json", "x-ticket-dashboard": "1" }, body: JSON.stringify({ id: "staging-admin", password }) });
    if (login.status !== 200) throw new Error(`admin sign-in answered HTTP ${login.status}`);
    cookie = login.headers.get("set-cookie")!.split(";")[0];
  }
  const headers: Record<string, string> = { cookie };
  if (method !== "GET") headers["x-ticket-dashboard"] = "1";
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(need("STAGING_BASE") + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await response.json() as Json;
  if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status} ${typeof data.error === "string" ? data.error : ""}`.trim());
  return data;
}

const configOf = async (actor: string) => ((await api("GET", "/api/model-config")) as unknown as Json[]).find(row => row.actor === actor);
const pinOf = async (actor: string) => ((await api("GET", "/api/sessions")) as unknown as Json[]).find(row => row.actor === actor);

if (command === "guard") {
  const mine = identity(process.env.TEST_DATABASE_URL ?? "");
  if (!mine) fail("TEST_DATABASE_URL must be a postgres:// URL", 2);
  for (const file of args) {
    if (!existsSync(file)) continue;
    let text: string;
    try { text = readFileSync(file, "utf8"); } catch { fail("A production database URL file exists but cannot be read; refusing to run", 4); }
    // Same server and database, or the very same text: never run against the production database.
    if (identity(text!) === mine || text!.trim() === process.env.TEST_DATABASE_URL!.trim()) {
      fail("TEST_DATABASE_URL is the production database URL; refusing to run", 3);
    }
  }
} else if (command === "db-create") {
  const [file] = args;
  if (!file) fail("Usage: db-create FILE", 2);
  const url = await createTestDatabase("staging");
  writeFileSync(file, url + "\n", { mode: 0o600 });
  chmodSync(file, 0o600);
  console.log(`created ${decodeURIComponent(new URL(url).pathname.slice(1))}`);
} else if (command === "db-drop") {
  const [file] = args;
  if (!file) fail("Usage: db-drop FILE", 2);
  if (existsSync(file)) {
    await dropTestDatabase(readFileSync(file, "utf8").trim());
    console.log("dropped");
  }
} else if (command === "online") {
  const [actor, wait] = args;
  if (!actor) fail("Usage: online ACTOR SECONDS", 2);
  const pin = await until(async () => { const row = await pinOf(actor); return row?.online && row; }, seconds(wait) * 1000);
  if (!pin) fail(`${actor} did not come online`);
  console.log(String(pin!.kind ?? "unknown"));
} else if (command === "assign") {
  const [id, actor, body] = args;
  if (!id || !actor || !body) fail("Usage: assign ID ACTOR BODY", 2);
  await api("POST", "/api/tickets", { id, worker: actor, body, force: true });
} else if (command === "wait") {
  const [id, wait] = args;
  if (!id) fail("Usage: wait ID SECONDS", 2);
  const ticket = await until(async () => {
    const { ticket } = await api("GET", `/api/tickets/${id}`);
    return ticket.status !== "queued" && ticket.status !== "running" && ticket;
  }, seconds(wait) * 1000);
  if (!ticket) fail(`Ticket ${id} did not finish in time`, 124);
  console.log(`STATUS ${ticket!.status}`);
  console.log(String(ticket!.result ?? ""));
} else if (command === "tokens") {
  const [actor, id, wait] = args;
  if (!actor || !id) fail("Usage: tokens ACTOR ID SECONDS", 2);
  const sql = connect(readFileSync(need("STAGING_DB_URL_FILE"), "utf8").trim(), 1);
  try {
    const rows = await until(async () => {
      const found = await sql`SELECT key, model, input, output, cached_input FROM token_events WHERE actor=${actor} AND ticket_id=${id}`;
      return found.length > 0 && found;
    }, seconds(wait) * 1000);
    if (!rows) fail(`No token_events row for ticket ${id} of ${actor}`);
    const models = [...new Set(rows!.map((row: Json) => row.model ?? "unknown"))].join(",");
    const total = (column: string) => rows!.reduce((sum: number, row: Json) => sum + Number(row[column] ?? 0), 0);
    console.log(`rows=${rows!.length} models=${models} input=${total("input")} output=${total("output")} cached_input=${total("cached_input")}`);
  } finally { await sql.close(); }
} else if (command === "released") {
  const [actor, wait] = args;
  if (!actor) fail("Usage: released ACTOR SECONDS", 2);
  const done = await until(async () => {
    const { events } = await api("GET", `/api/events?limit=50&kind=session_released&actor=${encodeURIComponent(actor)}`);
    return events.length > 0 && !(await pinOf(actor));
  }, seconds(wait) * 1000);
  if (!done) fail(`${actor}: no session_released event, or its pin is still held`);
} else if (command === "model") {
  const [actor, name, efforts = "", wait] = args;
  if (!actor || !name) fail("Usage: model ACTOR NAME EFFORTS SECONDS", 2);
  const row = await until(async () => {
    const found = await configOf(actor);
    return found?.reported?.models?.length > 0 && found;
  }, seconds(wait) * 1000);
  if (!row) fail(`${actor} reported no model list`);
  const models = row!.reported.models as Json[];
  const lower = name.toLowerCase();
  const describe = (list: Json[]) => list.map(m => `${m.id} (${m.label}${m.efforts?.length ? `: ${m.efforts.join("/")}` : ""})`).join(", ");
  let matches = models.filter(m => m.id === name);
  if (!matches.length) matches = models.filter(m => String(m.id).toLowerCase() === lower || String(m.label).toLowerCase() === lower);
  if (!matches.length) matches = models.filter(m => String(m.id).toLowerCase().includes(lower) || String(m.label).toLowerCase().includes(lower));
  if (matches.length !== 1) {
    fail(matches.length ? `"${name}" matches ${matches.length} models: ${describe(matches)}; give the exact ID`
      : `no model matches "${name}"; ${actor} offers: ${describe(models)}`);
  }
  const model = matches[0];
  const wanted = efforts.split(",").map(e => e.trim()).filter(Boolean);
  let effort: string | null = null;
  if (wanted.length) {
    effort = wanted.find(e => (model.efforts as string[]).includes(e)) ?? null;
    if (!effort) fail(`${model.id} accepts none of ${wanted.join(", ")}; it offers: ${(model.efforts as string[]).join(", ") || "no effort setting"}`);
  }
  await api("PUT", `/api/workers/${encodeURIComponent(actor)}/model-config`, { model: model.id, effort });
  console.log([model.id, model.label, effort ?? "-"].join("\t"));
} else if (command === "current") {
  const [actor] = args;
  if (!actor) fail("Usage: current ACTOR", 2);
  const current = (await configOf(actor))?.reported?.current;
  if (!current) fail(`${actor} reported no current model`);
  console.log(`${current!.model ?? "unknown"}\t${current!.effort ?? "-"}`);
} else {
  fail("Usage: bun staging-probe.ts guard|db-create|db-drop|online|assign|wait|tokens|released|model|current ...", 2);
}
