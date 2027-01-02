// `broker.ts rename-actor`: rename an actor ID in every table and event field that stores one, for
// example the coordinator "A" to "master". One transaction, idempotent, and it refuses (changing
// nothing) when the new ID is already in use, when the schema is not the one it knows, or when the
// broker looks like it is still running.
import { SQL } from "bun";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { actorId } from "./auth";
import { BROKER_LOCK, migrations } from "./db";

/**
 * Every column that holds an actor ID (schema in ts/db.ts; version 4, Telegram, has none).
 * token_events.ticket_id names a ticket, not an actor, so ticket references stay valid.
 */
export const ACTOR_COLUMNS: readonly { table: string; column: string }[] = [
  { table: "tickets", column: "worker" },
  { table: "events", column: "actor" },
  { table: "messages", column: "peer" },
  { table: "messages", column: "sender" },
  { table: "actor_sessions", column: "actor" },
  { table: "released_sessions", column: "actor" },
  { table: "actor_usage", column: "actor" },
  { table: "usage_samples", column: "actor" },
  { table: "oauth_codes", column: "actor" },
  { table: "oauth_tokens", column: "actor" },
  { table: "model_config_desired", column: "actor" },
  // Who set the desired config: the coordinator's ID (set_worker_model) or the word "operator".
  { table: "model_config_desired", column: "updated_by" },
  { table: "model_config_reports", column: "actor" },
  { table: "token_events", column: "actor" },
  { table: "ticket_leases", column: "actor" },
  { table: "ticket_leases", column: "released_by" },
  // ask_master (migration 13): the asking worker, and who answered (the coordinator's ID or the word "operator").
  { table: "ticket_questions", column: "worker" },
  { table: "ticket_questions", column: "answered_by" },
  // Multiple coordinators (migration 20): a ticket's owner, the identity tables and the dashboard's signed-in actor.
  { table: "tickets", column: "owner" },
  { table: "identities", column: "id" },
  { table: "identities", column: "created_by" },
  { table: "identities", column: "revoked_by" },
  { table: "revoked_keys", column: "actor" },
  { table: "dashboard_sessions", column: "actor" },
  // The web chat (migration 23): the admin a chat belongs to, the worker it was given to and the one answering it.
  { table: "chats", column: "owner" },
  { table: "chats", column: "chosen_worker" },
  { table: "chats", column: "worker" },
  { table: "chat_messages", column: "worker" },
];

/**
 * The top-level events.data keys that hold an actor ID, with the event kinds they are matched in
 * (null: every kind): worker (assigned, stop, presence, ticket_cancelled), peer and sender
 * (message) and actor (session_reset, session_released) in any event; from and to only in
 * ticket_reassigned, and by only in ticket_cancelled, assign_forced, model_config_set and question_answered (generic
 * words that another event may use for something else). Other keys hold text, ticket IDs, numbers or flags.
 */
export const EVENT_DATA_KEYS: readonly { key: string; kinds: readonly string[] | null }[] = [
  { key: "worker", kinds: null }, { key: "peer", kinds: null }, { key: "sender", kinds: null }, { key: "actor", kinds: null },
  { key: "from", kinds: ["ticket_reassigned"] }, { key: "to", kinds: ["ticket_reassigned"] },
  { key: "by", kinds: ["ticket_cancelled", "assign_forced", "model_config_set", "question_answered"] },
];
/** The WHERE condition for one key: data->>$1 = $2, and the kind when the key is limited to some. */
const keyMatch = (kinds: readonly string[] | null) => `data->>$1 = $2${kinds ? " AND kind = ANY($3::text[])" : ""}`;
const keyParams = (key: string, id: string, kinds: readonly string[] | null) => kinds ? [key, id, kinds] : [key, id];

/** A lease_forced event's data.conflicts holds [{actor, ticket, paths, status}]: each actor is renamed too. */
const CONFLICTS = "events.data.conflicts.actor";
const NAMES_IN_CONFLICTS = `jsonb_typeof(data->'conflicts') = 'array'
  AND EXISTS (SELECT 1 FROM jsonb_array_elements(data->'conflicts') c WHERE c->>'actor' = $1)`;

/** Tables the rename writes, locked for its whole transaction. */
const LOCKED = [...new Set(ACTOR_COLUMNS.map(c => c.table))];
/** Column names that look like an actor ID; any such column outside ACTOR_COLUMNS stops the rename. */
const ACTOR_LIKE = ["actor", "worker", "peer", "sender", "created_by", "assigned_by", "owner", "released_by", "updated_by", "answered_by"];
const KNOWN_VERSION = Math.max(...migrations.map(m => m.version));
const LOCK_TIMEOUT = "5s";

export type Counts = Record<string, number>;
export type RenameResult =
  | { status: "renamed" | "dry-run"; counts: Counts; total: number }
  | { status: "already-renamed"; target: number }
  | { status: "nothing" };

/** A refusal: nothing was changed. */
export class RenameRefused extends Error {}

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const sum = (counts: Counts) => Object.values(counts).reduce((a, b) => a + b, 0);

/** Rows naming `id`, per location ("table.column" or "events.data.key"). */
async function locate(tx: SQL, id: string): Promise<Counts> {
  const counts: Counts = {};
  for (const { table, column } of ACTOR_COLUMNS) {
    const [row] = await tx.unsafe(`SELECT count(*)::int AS n FROM ${quote(table)} WHERE ${quote(column)} = $1`, [id]);
    counts[`${table}.${column}`] = row.n;
  }
  for (const { key, kinds } of EVENT_DATA_KEYS) {
    const [row] = await tx.unsafe(`SELECT count(*)::int AS n FROM events WHERE ${keyMatch(kinds)}`, keyParams(key, id, kinds));
    counts[`events.data.${key}`] = row.n;
  }
  const [row] = await tx.unsafe(`SELECT count(*)::int AS n FROM events WHERE ${NAMES_IN_CONFLICTS}`, [id]);
  counts[CONFLICTS] = row.n;
  return counts;
}

/** The schema must be exactly the one this code knows, so no actor column is missed. */
async function checkSchema(tx: SQL) {
  const [version] = await tx`SELECT to_regclass('schema_migrations') IS NOT NULL AS present`;
  if (!version.present) throw new RenameRefused("No schema_migrations table: this is not a broker database");
  const [{ max }] = await tx`SELECT max(version)::int AS max FROM schema_migrations`;
  if (max !== KNOWN_VERSION) {
    throw new RenameRefused(`The database schema is version ${max ?? "none"}, but this rename knows version ${KNOWN_VERSION}. `
      + "Run it from the broker version that serves this database (start that broker once to migrate, then stop it).");
  }
  const columns = await tx`SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = current_schema() AND column_name IN ${tx(ACTOR_LIKE)}`;
  const known = new Set(ACTOR_COLUMNS.map(c => `${c.table}.${c.column}`));
  const unknown = columns.map((c: any) => `${c.table_name}.${c.column_name}`).filter((name: string) => !known.has(name));
  if (unknown.length) throw new RenameRefused(`Unknown actor-like columns: ${unknown.sort().join(", ")}; update ts/rename-actor.ts first`);
}

/**
 * Rename `from` to `to` in one transaction. Throws RenameRefused (rolled back, nothing changed)
 * when the target ID already has rows while the source has some, when the tables stay locked by
 * another transaction, or when other clients are connected (unless ignoreOtherConnections).
 */
export async function renameActor(sql: SQL, from: string, to: string,
                                  options: { dryRun?: boolean; ignoreOtherConnections?: boolean } = {}): Promise<RenameResult> {
  if (!actorId.test(from) || !actorId.test(to)) throw new RenameRefused("--from and --to must be actor IDs (letters, digits, . _ -; up to 64)");
  if (from.toLowerCase() === to.toLowerCase()) throw new RenameRefused("--from and --to must name different actors");
  let result: RenameResult | undefined;
  try {
    await sql.begin(async tx => {
      await tx.unsafe(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
      await checkSchema(tx);
      // Every running broker holds BROKER_LOCK in shared mode, even with an idle pool.
      const [{ free }] = await tx`SELECT pg_try_advisory_xact_lock(${BROKER_LOCK}) AS free`;
      if (!free) throw new RenameRefused("A broker is running (it holds the broker lock on this database). Stop it first.");
      try {
        await tx.unsafe(`LOCK TABLE ${LOCKED.map(quote).join(", ")} IN ACCESS EXCLUSIVE MODE`);
      } catch (error) {
        if ((error as { errno?: string }).errno === "55P03" || /lock timeout/i.test(String((error as Error).message))) {
          throw new RenameRefused(`The tables stayed locked for ${LOCK_TIMEOUT}: a broker is probably still running. Stop it first.`);
        }
        throw error;
      }
      if (!options.ignoreOtherConnections) {
        const [{ n }] = await tx`SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'`;
        if (n > 0) {
          throw new RenameRefused(`${n} other connection(s) to this database: is the broker still running? Stop it first `
            + "(or pass --ignore-other-connections if they are not a broker).");
        }
      }
      const source = await locate(tx, from);
      const target = await locate(tx, to);
      if (sum(source) === 0) {
        result = sum(target) > 0 ? { status: "already-renamed", target: sum(target) } : { status: "nothing" };
        return;
      }
      if (sum(target) > 0) {
        const where = Object.entries(target).filter(([, n]) => n > 0).map(([at, n]) => `${at} ${n}`).join(", ");
        throw new RenameRefused(`${to} already has rows (${where}) while ${from} has ${sum(source)}; refusing to merge two actors`);
      }
      const counts: Counts = {};
      for (const { table, column } of ACTOR_COLUMNS) {
        const rows = await tx.unsafe(`UPDATE ${quote(table)} SET ${quote(column)} = $2 WHERE ${quote(column)} = $1 RETURNING 1`, [from, to]);
        counts[`${table}.${column}`] = rows.length;
      }
      for (const { key, kinds } of EVENT_DATA_KEYS) {
        // $4 is the new ID (after the optional $3, the kinds).
        const params = [...keyParams(key, from, kinds), to];
        const rows = await tx.unsafe(`UPDATE events SET data = jsonb_set(data, ARRAY[$1::text], to_jsonb($${params.length}::text))
          WHERE ${keyMatch(kinds)} RETURNING 1`, params);
        counts[`events.data.${key}`] = rows.length;
      }
      const nested = await tx.unsafe(`UPDATE events SET data = jsonb_set(data, '{conflicts}', (SELECT jsonb_agg(
          CASE WHEN c->>'actor' = $1 THEN jsonb_set(c, '{actor}', to_jsonb($2::text)) ELSE c END ORDER BY n)
          FROM jsonb_array_elements(data->'conflicts') WITH ORDINALITY AS e(c, n)))
        WHERE ${NAMES_IN_CONFLICTS} RETURNING 1`, [from, to]);
      counts[CONFLICTS] = nested.length;
      const left = sum(await locate(tx, from));
      if (left !== 0 || sum(counts) !== sum(source)) throw new Error(`Rename check failed: ${left} rows still name ${from}`);
      result = { status: options.dryRun ? "dry-run" : "renamed", counts, total: sum(counts) };
      if (options.dryRun) throw new DryRun();
    });
  } catch (error) {
    if (!(error instanceof DryRun)) throw error;
  }
  return result!;
}

class DryRun extends Error {}

/** --database-url-file, else --database-url, else TICKET_DATABASE_URL, else DATABASE_URL. */
export function resolveDatabaseUrl(file?: string, value?: string, env: Record<string, string | undefined> = process.env): string {
  const url = (file ? readFileSync(file, "utf-8") : value ?? env.TICKET_DATABASE_URL ?? env.DATABASE_URL ?? "").trim();
  if (!url) throw new RenameRefused("Pass --database-url-file PATH (or --database-url, TICKET_DATABASE_URL or DATABASE_URL)");
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new RenameRefused("The database URL is not a valid URL"); }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") throw new RenameRefused("Expected a postgres:// database URL");
  return url;
}

/** Removes the URL and its password from a message before it is printed. */
function scrub(message: string, url: string): string {
  let text = message.replaceAll(url, "<database-url>");
  try {
    const { password } = new URL(url);
    if (password) text = text.replaceAll(password, "***").replaceAll(decodeURIComponent(password), "***");
  } catch { /* not a URL */ }
  return text;
}

export function summary(from: string, to: string, result: RenameResult): string {
  if (result.status === "already-renamed") return `already renamed: no rows name ${from}, ${result.target} name ${to}; nothing changed`;
  if (result.status === "nothing") return `nothing to rename: no rows name ${from} or ${to}`;
  const width = Math.max(...Object.keys(result.counts).map(name => name.length), 5);
  const lines = Object.entries(result.counts).map(([name, n]) => `  ${name.padEnd(width)}  ${n}`);
  const head = result.status === "dry-run" ? `Dry run (rolled back): would rename ${from} to ${to}` : `Renamed ${from} to ${to}`;
  return [head, ...lines, `  ${"total".padEnd(width)}  ${result.total}`].join("\n");
}

const USAGE = "Usage: bun ts/broker.ts rename-actor --from ID --to ID [--database-url-file PATH | --database-url URL]\n"
  + "                     [--dry-run] [--ignore-other-connections]\n"
  + "Stop the broker first. The database URL comes from --database-url-file, --database-url,\n"
  + "TICKET_DATABASE_URL or DATABASE_URL.";

/** CLI entry. Returns the exit code: 0 done (or nothing to do), 1 refused or failed, 2 usage. */
export async function main(args: string[]): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({ args, options: {
      from: { type: "string" }, to: { type: "string" }, "database-url-file": { type: "string" }, "database-url": { type: "string" },
      "dry-run": { type: "boolean" }, "ignore-other-connections": { type: "boolean" }, help: { type: "boolean" },
    } }));
  } catch (error) {
    console.error(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  if (values.help) { console.log(USAGE); return 0; }
  if (!values.from || !values.to) { console.error(USAGE); return 2; }
  let url = "";
  let sql: SQL | undefined;
  try {
    url = resolveDatabaseUrl(values["database-url-file"], values["database-url"]);
    sql = new SQL(url, { max: 1, connectionTimeout: 10 });
    const result = await renameActor(sql, values.from, values.to,
      { dryRun: values["dry-run"], ignoreOtherConnections: values["ignore-other-connections"] });
    console.log(summary(values.from, values.to, result));
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`rename-actor: ${error instanceof RenameRefused ? "refused, nothing changed: " : "failed, nothing changed: "}${url ? scrub(message, url) : message}`);
    return 1;
  } finally {
    await sql?.close();
  }
}
