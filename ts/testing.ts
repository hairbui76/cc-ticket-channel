// Test support: throwaway PostgreSQL databases and a broker subprocess.
// TEST_DATABASE_URL names a role that may CREATE DATABASE. Each test file gets its own database
// named tc_test_*, and only databases with that prefix are ever dropped.
import { SQL, type Server, type Subprocess } from "bun";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Auth, digest } from "./auth";
import type { Dashboard } from "./dashboard";
import { connect, migrate, type Sql } from "./db";
import { hashPassword } from "./passwords";

const PREFIX = "tc_test_";

function adminUrl(): string {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("Set TEST_DATABASE_URL to a PostgreSQL URL whose role may create databases");
  return url;
}

export async function createTestDatabase(label: string): Promise<string> {
  const name = PREFIX + label.toLowerCase().replace(/[^a-z0-9]/g, "_").slice(0, 20) + "_" + randomBytes(5).toString("hex");
  const admin = new SQL(adminUrl(), { max: 1 });
  try { await admin.unsafe(`CREATE DATABASE "${name}"`); }
  finally { await admin.close(); }
  const url = new URL(adminUrl());
  url.pathname = "/" + name;
  return url.toString();
}

export async function dropTestDatabase(url: string) {
  const name = decodeURIComponent(new URL(url).pathname.slice(1));
  if (!name.startsWith(PREFIX) || !/^[a-z0-9_]+$/.test(name)) throw new Error("Refusing to drop a non-test database");
  const admin = new SQL(adminUrl(), { max: 1 });
  try {
    // WITH (FORCE) ends our own connections, but the test role may not end another role's: an
    // autovacuum worker visiting the fresh database makes the drop fail with 42501 (or 55006, being
    // accessed by other users). Such a visit is short, so try again for a few seconds.
    let attempts = 0;
    await waitFor(async () => {
      attempts++;
      try {
        await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
        return true;
      } catch (error) {
        const code = (error as { errno?: string }).errno;
        if (attempts >= 25 || (code !== "42501" && code !== "55006")) throw error;
        return false;
      }
    }, "autovacuum to release the test database", { timeoutMs: 10_000, intervalMs: 200 });
  }
  finally { await admin.close(); }
}

/** The dashboard's sign-in in tests: an admin identity (as add-admin issues it) with a fixed token and password. */
export const TEST_ADMIN = "admin";
export const TEST_ADMIN_TOKEN = "test-admin-token-".padEnd(48, "0");
export const TEST_ADMIN_PASSWORD = "test admin password";
/** The body of POST /api/session for the test admin. */
export const TEST_ADMIN_SIGN_IN = { id: TEST_ADMIN, password: TEST_ADMIN_PASSWORD } as const;

/** argon2id is slow on purpose: each test password is hashed once per process. */
const testHashes = new Map<string, Promise<string>>();
export const testPasswordHash = (password: string) => {
  let hash = testHashes.get(password);
  if (!hash) testHashes.set(password, hash = hashPassword(password));
  return hash;
};

/** Insert an admin row with a key and a password (as add-admin --password does) unless the ID exists; its row back. */
async function insertAdmin(sql: Sql, token: string, id: string, password: string) {
  await sql`INSERT INTO identities(id, role, key_digest, created_by, password_hash, password_changed_at)
    VALUES (${id}, 'admin', ${digest(token)}, 'test', ${await testPasswordHash(password)}, date_trunc('milliseconds', now()))
    ON CONFLICT DO NOTHING`;
  const [row] = await sql`SELECT password_changed_at FROM identities WHERE id = ${id}`;
  return row as { password_changed_at: Date | null };
}

/**
 * Issue the test admin in the database (migrated first), as add-admin --password does. Call it
 * before startBroker: serve loads the identities when it starts. Idempotent. Sign in with
 * TEST_ADMIN_SIGN_IN (or the id and password given).
 */
export async function provisionAdmin(databaseUrl: string, token = TEST_ADMIN_TOKEN, id = TEST_ADMIN,
                                     password = TEST_ADMIN_PASSWORD): Promise<string> {
  const sql = connect(databaseUrl, 1);
  try {
    await migrate(sql);
    await insertAdmin(sql, token, id, password);
  } finally { await sql.close(); }
  return token;
}

/**
 * The test admin in process: its row in the (migrated) database, with a password, and in Auth as
 * serve loads it. Returns the POST /api/session body that signs it in.
 */
export async function addAdmin(auth: Auth, sql: Sql, token = TEST_ADMIN_TOKEN, id = TEST_ADMIN,
                               password = TEST_ADMIN_PASSWORD): Promise<{ id: string; password: string }> {
  const row = await insertAdmin(sql, token, id, password);
  auth.applyIdentities([{ id, role: "admin", label: null, key_digest: digest(token), revoked_at: null,
    has_password: row.password_changed_at !== null, password_changed_at: row.password_changed_at?.toISOString() ?? null }], new Set());
  return { id, password };
}

/**
 * Sign the test admin in to an in-process Dashboard (addAdmin: its row and Auth) with its ID and
 * password; returns the session cookie ("tc_session=..."). server: what the dashboard is handed as
 * the Bun server; token and id: another admin than the test one.
 */
export async function signInDashboard(dashboard: Dashboard, auth: Auth, sql: Sql, server: unknown = null,
                                      token = TEST_ADMIN_TOKEN, id = TEST_ADMIN): Promise<string> {
  const body = await addAdmin(auth, sql, token, id);
  const request = new Request("http://x/api/session", { method: "POST", body: JSON.stringify(body),
    headers: { "content-type": "application/json", "x-ticket-dashboard": "1" } });
  const response = (await dashboard.handle(request, new URL(request.url), server as Server<unknown>))!;
  if (response.status !== 200) throw new Error(`Dashboard sign-in failed: ${response.status} ${await response.text()}`);
  return response.headers.get("set-cookie")!.split(";")[0];
}

/** Wait for an observable fixture or application state, with a diagnostic on timeout. */
export async function waitFor<T>(
  check: () => T | Promise<T>,
  what: string,
  { timeoutMs = 5000, intervalMs = 10 }: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<NonNullable<T>> {
  const deadline = performance.now() + timeoutMs;
  const timeoutError = new Error(`Timed out waiting for ${what} after ${timeoutMs} ms`);
  let stopped = false;
  const poll = async () => {
    while (!stopped) {
      const value = await check();
      if (value) return value;
      const remaining = deadline - performance.now();
      if (stopped || remaining <= 0) break;
      await Bun.sleep(Math.min(intervalMs, remaining));
    }
    throw timeoutError;
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(timeoutError), timeoutMs); });
  try {
    return await Promise.race([poll(), timeout]);
  } finally {
    stopped = true;
    clearTimeout(timer);
  }
}

export function freePort() {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = probe.port!;
  probe.stop(true);
  return port;
}

export const root = join(import.meta.dir, "..");

/** A server process started by spawnListening, with its output so far and in full. */
export interface Listening {
  child: Subprocess;
  port: number;
  base: string;
  /** stdout and (when piped) stderr so far, interleaved in arrival order. */
  output(): string;
  /** The whole stream, once the process has closed it ("" for one not piped). */
  stdout: Promise<string>;
  stderr: Promise<string>;
}

/**
 * Spawn a server that prints "Listening on HOST:PORT" and wait for that line (polling the
 * output, not a clock). Without `ports` the server is given port 0: the kernel picks a free port
 * at bind time and the bound port is read back from the line, so no other process can take it in
 * between. A caller that must know the port before the spawn (it is in an argument, such as
 * --public-url) passes `ports`, typically freePort: that port is probed then released, so another
 * process can bind it first; a server that exits without listening is spawned again on a new
 * port, up to `tries` times in all.
 */
export async function spawnListening(spawn: (port: number) => Subprocess, ports?: () => number,
                                     { tries = 3, timeoutMs = 30_000, what = "Server" }: { tries?: number; timeoutMs?: number; what?: string } = {},
): Promise<Listening> {
  let last = "";
  for (let attempt = 1; attempt <= (ports ? tries : 1); attempt++) {
    const preset = ports?.() ?? 0;
    const child = spawn(preset);
    let output = "";
    const drain = (stream: unknown) => {
      if (!(stream instanceof ReadableStream)) return Promise.resolve("");
      return (async () => {
        let text = "";
        const decoder = new TextDecoder();
        try {
          for await (const chunk of stream as ReadableStream<Uint8Array>) {
            const part = decoder.decode(chunk, { stream: true });
            text += part;
            output += part;
          }
        } catch { /* a stream error ends the capture; what arrived so far is the result */ }
        const tail = decoder.decode();
        output += tail;
        return text + tail;
      })();
    };
    const stdout = drain(child.stdout), stderr = drain(child.stderr);
    const listening = () => Number(/Listening on \S*:(\d+)\r?\n/.exec(output)?.[1] ?? 0);
    let port = 0;
    try {
      port = await waitFor(() => {
        if (listening()) return listening();
        if (child.exitCode !== null || child.signalCode !== null) return -1;
        return 0;
      }, "the server's Listening line", { timeoutMs, intervalMs: 20 });
    } catch (error) {
      child.kill("SIGKILL");
      await child.exited;
      throw new Error(`${what} did not start: ` + output, { cause: error });
    }
    if (port > 0) {
      if (preset && port !== preset) {
        child.kill("SIGKILL");
        await child.exited;
        throw new Error(`${what} listens on ${port}, not the ${preset} it was given`);
      }
      return { child, port, base: `http://127.0.0.1:${port}`, output: () => output, stdout, stderr };
    }
    // Exited: read what it wrote (bounded: a grandchild could hold the pipe open). A Listening
    // line found only now means it listened and then died, not that its port was taken.
    await child.exited;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.all([stdout, stderr]).catch(() => {}),
      new Promise(resolve => { timer = setTimeout(resolve, 5000); })]);
    clearTimeout(timer);
    if (listening()) throw new Error(`${what} exited right after listening: ` + output);
    last = output;
  }
  throw new Error(`${what} did not start after ${ports ? tries : 1} ${ports && tries > 1 ? "tries" : "try"}: ` + last);
}

/** The environment for a test broker: never a real deployment's TICKET_* settings (database, public URL, broker). */
export function brokerEnv(env: Record<string, string> = {}): Record<string, string> {
  return { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("TICKET_"))) as Record<string, string>,
    ...env };
}

/**
 * Start `broker.ts serve` and wait for its Listening line. A broker whose arguments or environment
 * name "{base}" needs its port before the spawn: it gets a freePort() port, retried on a new one
 * when taken in the gap (see spawnListening); any other broker binds port 0. `ports` picks each
 * port (tests use it to hand out a taken one).
 */
export async function startBroker(keys: string, databaseUrl: string, dir: string, extra: string[] = [],
                                  env: Record<string, string> = {}, ports?: () => number) {
  const urlFile = join(dir, "database-url");
  writeFileSync(urlFile, databaseUrl + "\n", { mode: 0o600 });
  const needsBase = [...extra, ...Object.values(env)].some(value => value.includes("{base}"));
  const server = await spawnListening(port => {
    const base = `http://127.0.0.1:${port}`;
    return Bun.spawn(["bun", "ts/broker.ts", "serve", "--keys", keys, "--database-url-file", urlFile,
      "--port", String(port), ...extra.map(arg => arg.replaceAll("{base}", base))],
      { cwd: root, stdout: "pipe", stderr: "inherit",
        env: brokerEnv(Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v.replaceAll("{base}", base)]))) });
  }, ports ?? (needsBase ? freePort : undefined), { what: "Broker" });
  const { base, child } = server;
  return { base, child, stop: async () => { child.kill(); await child.exited; } };
}

// CLI for smoke_test.py: `bun ts/testing.ts create LABEL` prints a URL; `drop URL` removes it.
if (import.meta.main) {
  const [command, value] = Bun.argv.slice(2);
  if (command === "create" && value) console.log(await createTestDatabase(value));
  else if (command === "drop" && value) await dropTestDatabase(value);
  else { console.error("Usage: bun ts/testing.ts create LABEL | drop URL"); process.exit(2); }
}
