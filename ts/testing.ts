// Test support: throwaway PostgreSQL databases and a broker subprocess.
// TEST_DATABASE_URL names a role that may CREATE DATABASE. Each test file gets its own database
// named tc_test_*, and only databases with that prefix are ever dropped.
import { SQL } from "bun";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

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

/**
 * Start `broker.ts serve` on a free port and wait for its Listening line. freePort() releases its
 * probe before the broker binds, so another process (a parallel test run) can take the port in that
 * gap: a broker that does not start is tried again on a new port, up to 3 times in all. `ports`
 * picks each port (tests use it to hand out a taken one).
 */
export async function startBroker(keys: string, databaseUrl: string, dir: string, extra: string[] = [],
                                  env: Record<string, string> = {}, ports: () => number = freePort) {
  const urlFile = join(dir, "database-url");
  writeFileSync(urlFile, databaseUrl + "\n", { mode: 0o600 });
  let lastLine = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    const port = ports();
    const base = `http://127.0.0.1:${port}`;
    const child = Bun.spawn(["bun", "ts/broker.ts", "serve", "--keys", keys, "--database-url-file", urlFile,
      "--port", String(port), ...extra.map(arg => arg.replaceAll("{base}", base))],
      { cwd: root, stdout: "pipe", stderr: "inherit",
        // Never inherit a real deployment's TICKET_* settings (database, public URL, broker).
        env: { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("TICKET_"))),
          ...Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v.replaceAll("{base}", base)])) } });
    const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
    const { value } = await reader.read();
    reader.releaseLock();
    lastLine = value ? new TextDecoder().decode(value) : "";
    if (lastLine.includes("Listening")) return { base, child, stop: async () => { child.kill(); await child.exited; } };
    child.kill();
    await child.exited;
  }
  throw new Error("Broker did not start after 3 tries: " + lastLine);
}

// CLI for smoke_test.py: `bun ts/testing.ts create LABEL` prints a URL; `drop URL` removes it.
if (import.meta.main) {
  const [command, value] = Bun.argv.slice(2);
  if (command === "create" && value) console.log(await createTestDatabase(value));
  else if (command === "drop" && value) await dropTestDatabase(value);
  else { console.error("Usage: bun ts/testing.ts create LABEL | drop URL"); process.exit(2); }
}
