// Split from e2e.test.ts so test:full shards balance; the setup below is a copy of its (its own broker and database).
// End-to-end operator chat: the real broker on a throwaway PostgreSQL database, real channel.py
// watchers over stdio, and the real Codex worker driving the fake App Server (ts/testing/fake-codex.ts).
// No real codex or claude process is ever started. Set TICKET_PYTHON to a Python with
// requirements.txt installed to skip uv.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { provision } from "./auth";
import { connect } from "./db";
import { createTestDatabase, dropTestDatabase, provisionAdmin, root, startBroker, TEST_ADMIN_SIGN_IN } from "./testing";

type Json = Record<string, any>;
const python = process.env.TICKET_PYTHON
  ? [process.env.TICKET_PYTHON]
  : ["uv", "run", "--quiet", "--no-project", "--with-requirements", "requirements.txt", "python"];
// Children never inherit a real watcher's broker, token or mode from this shell, and their HOME is a
// throwaway dir: a default path that no variable overrides lands there, never in the real
// ~/.ticket-channel (account files, claude-oauth.token, tokens-state) or the real CLI configs.
// uv keeps the machine's cache and Python installs, so the watchers start offline as before.
const realHome = homedir();
const cleanEnv = () => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !name.startsWith("TICKET_") && !["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY"].includes(name))),
  HOME: home,
  UV_CACHE_DIR: process.env.UV_CACHE_DIR ?? join(realHome, ".cache", "uv"),
  UV_PYTHON_INSTALL_DIR: process.env.UV_PYTHON_INSTALL_DIR ?? join(realHome, ".local", "share", "uv", "python"),
});

const dir = mkdtempSync(join(tmpdir(), "ticket-e2e-"));
const home = join(dir, "home");
mkdirSync(home, { mode: 0o700 });
const keys = join(dir, "keys");
const codexLog = join(dir, "codex.log");
let dbUrl = "";
let base = "";
let broker: Awaited<ReturnType<typeof startBroker>>;
let tokens: Record<string, string> = {};
let cookie = "";
const stops: (() => Promise<unknown>)[] = [];

// Setup waits carry their own deadline: bun's default 5 s hook timeout kills `broker init` on a busy machine.
beforeAll(async () => {
  const init = Bun.spawnSync(["bun", "ts/broker.ts", "init", "--keys", keys,
    "--worker", "B", "--worker", "C", "--worker", "X", "--worker", "M", "--worker", "Y", "--worker", "Q",
    "--worker", "R", "--worker", "S", "--worker", "O", "--worker", "K", "--worker", "L", "--worker", "G", "--worker", "U", "--worker", "V",
    "--worker", "TC", "--worker", "TX", "--worker", "TG", "--worker", "CL", "--worker", "CX", "--worker", "GM"],
    { cwd: root });
  expect(init.exitCode).toBe(0);
  tokens = Object.fromEntries(["A", "B", "C", "X", "M", "Y", "Q", "R", "S", "O", "K", "L", "G", "U", "V", "TC", "TX", "TG", "CL", "CX", "GM"]
    .map(a => [a, readFileSync(join(keys, a + ".token"), "utf-8").trim()]));
  dbUrl = await createTestDatabase("e2e");
  // The dashboard signs in with an admin token: serve loads the admin identity at start.
  await provisionAdmin(dbUrl);
  broker = await startBroker(keys, dbUrl, dir);
  base = broker.base;
  const r = await fetch(base + "/api/session", { method: "POST",
    headers: { "content-type": "application/json", "x-ticket-dashboard": "1" }, body: JSON.stringify(TEST_ADMIN_SIGN_IN) });
  expect(r.status).toBe(200);
  cookie = r.headers.get("set-cookie")!.split(";")[0];
}, 60_000);
afterAll(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
  await broker?.stop();
  if (dbUrl) await dropTestDatabase(dbUrl);
  rmSync(dir, { recursive: true, force: true });
});

// ---------- helpers ----------

async function api(method: string, path: string, body?: unknown, expected = 200): Promise<any> {
  const headers: Record<string, string> = { cookie };
  if (method !== "GET") headers["x-ticket-dashboard"] = "1";
  if (body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await r.json();
  if (r.status !== expected) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(data)}`);
  return data;
}

/** Poll until fn returns a truthy value. A throw (a value read before it exists, a reset socket) counts as
 *  "not yet"; at the deadline it fails naming what it waited for and the last error, never a bare TypeError. */
async function until<T>(fn: () => Promise<T | undefined | null | false> | T | undefined | null | false,
                        what: string, ms = 20000): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown;
  while (true) {
    try {
      const value = await fn();
      if (value) return value;
      last = undefined;
    } catch (error) { last = error; }
    if (Date.now() > end) {
      throw new Error(`Timed out after ${ms} ms waiting for ${what}` + (last ? `; last error: ${last instanceof Error ? last.message : last}` : ""));
    }
    await Bun.sleep(50);
  }
}

const pin = async (actor: string) => (await api("GET", "/api/sessions")).find((s: any) => s.actor === actor);
const online = (actor: string) => until(async () => (await pin(actor))?.online, `${actor} online`);
const thread = async (peer: string) => (await api("GET", `/api/messages?peer=${peer}&limit=200`)).messages as any[];
const events = async (query: string) => (await api("GET", `/api/events?limit=200&${query}`)).events as any[];

/** A real channel.py process speaking MCP over stdio. */
async function channel(actor: string, env: Record<string, string> = {}) {
  const tokenFile = join(dir, `${actor}-${crypto.randomUUID()}.token`);
  writeFileSync(tokenFile, tokens[actor] + "\n", { mode: 0o600 });
  // No Fable probe: this machine may hold a real setup token.
  const child = Bun.spawn([...python, "channel.py", "--actor", actor, "--broker", base, "--token-file", tokenFile],
    // Each watcher reads (and on a model push writes) a settings file of its own, never ~/.claude/settings.json,
    // and never the machine's account or status line files.
    // Token counting reads its own (absent unless a test writes it) handoff and checkpoint: without them channel.py finds
    // the Claude process running these tests and reads its real status-line handoff under ~/.ticket-channel.
    { cwd: root, env: { ...cleanEnv(), TICKET_FABLE_PROBE_SECONDS: "0", TICKET_CLAUDE_SETTINGS: join(dir, `${actor}-claude-settings.json`),
        TICKET_TOKENS_SOURCE: join(dir, `${actor}-no-handoff.json`), TICKET_TOKENS_STATE: join(dir, `${actor}-tokens-state.json`),
        TICKET_ACCOUNT: `${actor.toLowerCase()}@example.test`, TICKET_USAGE_FILE: join(dir, `${actor}-usage.json`), ...env },
      stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  let stderr = "";
  (async () => { for await (const c of child.stderr as ReadableStream<Uint8Array>) stderr += new TextDecoder().decode(c); })();
  const responses = new Map<number, (message: Json) => void>();
  const notifications: Json[] = [];
  (async () => {
    let buffer = "";
    for await (const chunk of child.stdout as ReadableStream<Uint8Array>) {
      buffer += new TextDecoder().decode(chunk);
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const message = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        if (typeof message.id === "number" && !message.method) responses.get(message.id)?.(message);
        else if (message.method === "notifications/claude/channel") notifications.push(message.params);
      }
    }
  })();
  let sequence = 0;
  const send = (message: Json) => { child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n"); child.stdin.flush(); };
  // initialize waits for `uv run` and Python to start, which takes far longer on a busy machine.
  async function rpc(method: string, params: Json = {}, ms = method === "initialize" ? 90_000 : 30_000): Promise<Json> {
    const id = ++sequence;
    const answer = new Promise<Json>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${actor} ${method}: channel.py gave no answer within ${ms} ms`)), ms);
      responses.set(id, message => { clearTimeout(timer); resolve(message); });
    });
    send({ id, method, params });
    const message = await answer;
    if (message.error) throw new Error(JSON.stringify(message.error));
    return message.result;
  }
  const stop = async () => { child.kill(); await child.exited; };
  stops.push(stop);
  const answer = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } });
  expect(answer.capabilities.experimental["claude/channel"]).toBeDefined();
  send({ method: "notifications/initialized" });
  return {
    notifications,
    stderr: () => stderr,
    stop,
    async tool(name: string, args: Json = {}) {
      const result = await rpc("tools/call", { name, arguments: args });
      if (result.isError) throw new Error(result.content[0].text);
      return JSON.parse(result.content[0].text);
    },
    /** Wait for (and remove) the first notification matching the predicate. */
    async next(match: (n: Json) => boolean, what: string) {
      const found = await until(() => notifications.find(match), `${actor}: ${what}`);
      notifications.splice(notifications.indexOf(found), 1);
      return found;
    },
  };
}

/** The real Codex worker with the fake App Server. */
function codexWorker(actor: string, env: Record<string, string> = {}) {
  const fake = join(dir, "fake-codex");
  if (!existsSync(fake)) {
    writeFileSync(fake, `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "testing", "fake-codex.ts")}" "$@"\n`);
    chmodSync(fake, 0o700);
  }
  mkdirSync(join(dir, "codex-home"), { recursive: true });
  const tokenFile = join(dir, `${actor}.codex.token`);
  writeFileSync(tokenFile, tokens[actor] + "\n", { mode: 0o600 });
  const child = Bun.spawn(["bun", "ts/codex-worker.ts", "--actor", actor, "--broker", base, "--token-file", tokenFile,
    "--cwd", dir, "--codex", fake, "--timeout", "60", "--thread-file", join(dir, "state", actor + ".thread")],
    // Its own CODEX_HOME and account: never the machine's ~/.codex.
    { cwd: root, env: { ...cleanEnv(), FAKE_CODEX_LOG: codexLog, CODEX_HOME: join(dir, "codex-home"),
        TICKET_ACCOUNT: `${actor.toLowerCase()}@example.test`, ...env },
      stdout: "inherit", stderr: "pipe" });
  let stderr = "";
  (async () => { for await (const c of child.stderr as ReadableStream<Uint8Array>) stderr += new TextDecoder().decode(c); })();
  const stop = async () => { child.kill(); await child.exited; };
  stops.push(stop);
  return { pid: child.pid, stop, exited: child.exited, stderr: () => stderr, kill: (signal: NodeJS.Signals) => child.kill(signal) };
}

/** A process's parent, start time and state from its stat (undefined once it is gone). */
function procStat(pid: number): { parent: number; started: number; state: string } | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return { state: fields[0], parent: Number(fields[1]), started: Number(fields[19]) };
  } catch { return undefined; }
}
/**
 * The host pid and start time of root's live descendant whose innermost pid is pid. A contained agent (Goal 14: a
 * bwrap pid namespace) logs the pid it sees itself (the App Server or ACP agent is 2 there), so it is mapped through
 * the NSpid line of /proc/<pid>/status (its last field is the innermost namespace's pid); uncontained it is the same.
 */
function hostProcess(root: number, pid: number): { pid: number; started: number } | undefined {
  const children = new Map<number, number[]>();
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const parent = procStat(Number(name))?.parent;
    if (parent !== undefined) children.set(parent, [...children.get(parent) ?? [], Number(name)]);
  }
  const queue = [root];
  while (queue.length) {
    for (const child of children.get(queue.shift()!) ?? []) {
      queue.push(child);
      let innermost: number;
      try { innermost = Number(/^NSpid:\s+(.*)$/m.exec(readFileSync(`/proc/${child}/status`, "utf8"))?.[1].trim().split(/\s+/).at(-1)); }
      catch { continue; }
      const stat = procStat(child);
      if (innermost === pid && stat && stat.state !== "Z") return { pid: child, started: stat.started };
    }
  }
  return undefined;
}
/** Whether that process still runs (same pid and start time, not a zombie). */
const stillRuns = (proc: { pid: number; started: number }) => {
  const stat = procStat(proc.pid);
  return stat !== undefined && stat.started === proc.started && stat.state !== "Z";
};

const codexRequests = (method: string): Json[] => existsSync(codexLog)
  ? readFileSync(codexLog, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(e => e.method === method)
  : [];

/** Collects /api/stream into a list of {event, data}. */
async function stream() {
  const controller = new AbortController();
  const response = await fetch(base + "/api/stream", { headers: { cookie }, signal: controller.signal });
  expect(response.status).toBe(200);
  const seen: { event: string; data: any }[] = [];
  (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of response.body as ReadableStream<Uint8Array>) {
        buffer += decoder.decode(chunk);
        let split;
        while ((split = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, split); buffer = buffer.slice(split + 2);
          const event = /^event: (.*)$/m.exec(block)?.[1];
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (event && data) seen.push({ event, data: JSON.parse(data) });
        }
      }
    } catch { /* aborted */ }
  })();
  stops.push(async () => controller.abort());
  return { seen, close: () => controller.abort() };
}

// ---------- tests ----------

test("token usage end to end: real client reports, separate money, attribution, duplicate replay and reset", async () => {
  const sql = connect(dbUrl, 2);
  const feeds = await stream();
  const stats = (group: string, extra = "") => api("GET", `/api/tokens?range=all&group=${group}${extra}`);
  const detail = async (id: string) => (await api("GET", `/api/tickets/${id}`)).ticket;

  function claudeSource(actor: string, paid = false) {
    const session = `tokens-${actor}`;
    const transcript = join(dir, `${session}.jsonl`);
    const handoff = join(dir, `${session}-handoff.json`);
    const state = join(dir, `${session}-checkpoint.json`);
    const env = { ...cleanEnv(), TICKET_TOKENS_SOURCE: handoff, TICKET_TOKENS_STATE: state, TICKET_TOKENS_INTERVAL: "0.05",
      TICKET_CLAUDE_SETTINGS: join(dir, `${actor}-tokens-settings.json`), TICKET_USAGE_FILE: join(dir, `${actor}-tokens-usage.json`),
      ...(paid ? { ANTHROPIC_API_KEY: "fixture-only" } : {}) };
    writeFileSync(transcript, "");
    const statusline = (cost?: number) => {
      const result = Bun.spawnSync([...python, "statusline.py"], { cwd: root, env, stdin: Buffer.from(JSON.stringify({
        session_id: session, transcript_path: transcript, model: { id: "opus" },
        ...(cost === undefined ? {} : { cost: { total_cost_usd: cost } }),
      })) });
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(readFileSync(handoff, "utf8")).billing).toBe(paid ? "api_key" : "subscription");
    };
    const append = (id: string, model = "opus") => appendFileSync(transcript, JSON.stringify({
      type: "assistant", sessionId: session, timestamp: new Date().toISOString(),
      message: { id, model, stop_reason: "end_turn", usage: {
        input_tokens: 12, cache_read_input_tokens: 3, cache_creation_input_tokens: 4,
        cache_creation: { ephemeral_1h_input_tokens: 1 }, output_tokens: 8,
      } },
    }) + "\n");
    statusline(paid ? 0.2 : undefined);
    return { env, state, statusline, append };
  }

  try {
    const baseline = await stats("actor");
    // In e2e.test.ts the preceding coordinator test pinned A to a temporary direct-tools session; harmless here.
    await api("POST", "/api/actors/A/reset-session");
    const coordinator = claudeSource("A", true);
    const claude = claudeSource("TC");
    const [lead, watcher] = await Promise.all([channel("A", coordinator.env), channel("TC", claude.env)]);
    await until(() => existsSync(coordinator.state) && existsSync(claude.state), "both transcript baselines");
    expect(JSON.parse(readFileSync(coordinator.state, "utf8")).sessions["tokens-A"].cost.micros).toBe(200000);

    const codex = codexWorker("TX", { FAKE_CODEX_TOKEN_SAMPLES: "1", FAKE_CODEX_BASE_MODEL: "gpt-6.2-sol" });
    const agyProgram = join(dir, "agy");
    writeFileSync(agyProgram, `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "testing", "fake-acp.ts")}" "$@"\n`, { mode: 0o700 });
    const agy = Bun.spawn(["bun", "ts/gemini-worker.ts", "--actor", "TG", "--broker", base,
      "--token-file", join(keys, "TG.token"), "--cwd", dir, "--profile", "agy", "--gemini", agyProgram,
      "--session-file", join(dir, "state", "TG.session")], { cwd: root, env: { ...cleanEnv(),
        TICKET_AGENT_PROFILE: "agy", FAKE_ACP_LOG: join(dir, "tokens-acp.log"), FAKE_ACP_CONFIG_OPTIONS: "1",
        FAKE_ACP_CONFIG_MODEL: "gemini-4-neon", FAKE_ACP_AGY_TOKENS: "1", GEMINI_CLI_HOME: join(dir, "agy-home") },
      stdout: "inherit", stderr: "inherit" });
    stops.push(async () => { agy.kill(); await agy.exited; });
    await Promise.all([online("TX"), online("TG")]);
    await until(async () => (await api("GET", "/api/model-config")).some((row: Json) =>
      row.actor === "TX" && row.reported?.models.some((model: Json) => model.id === "base")), "Codex model catalog");

    coordinator.append("paid");
    coordinator.statusline(0.337);
    const work = [["TC", "tokens-claude"], ["TX", "tokens-codex"], ["TG", "tokens-agy"]] as const;
    for (const [worker, id] of work) await lead.tool("assign_task", { id, worker, body: "quick" });
    await watcher.next(n => n.meta.ticket_id === "tokens-claude" && n.meta.event === "assigned", "Claude ticket");
    expect(await watcher.tool("claim_task", { id: "tokens-claude" })).toMatchObject({ claimed_now: true });
    claude.append("priced");
    await until(async () => (await detail("tokens-claude")).tokens?.total === 27, "Claude transcript attribution");
    await watcher.tool("finish_task", { id: "tokens-claude", status: "done", result: "Done" });
    claude.append("unknown", "no-published-price");

    await until(async () => (await detail("tokens-codex")).tokens?.total === 142
      && (await detail("tokens-agy")).tokens?.total === 39636, "Codex and agy tokens");
    await until(async () => (await stats("model")).rows.some((row: Json) => row.key === "no-published-price"),
      "unknown model report");
    await until(async () => (await stats("actor")).rows.find((row: Json) => row.key === "A" && row.spent_usd !== null), "client spend");

    const actors = await stats("actor");
    const actor = (key: string) => actors.rows.find((row: Json) => row.key === key);
    expect(actor("A")).toMatchObject({ total: 27, events: 2, spent_usd: 0.137, api_equivalent_usd: null });
    expect(actor("TC")).toMatchObject({ total: 54, spent_usd: null });
    expect(actor("TC").api_equivalent_usd).toBeCloseTo(0.0002316, 8);
    expect(actor("TX").api_equivalent_usd).toBeCloseTo(0.000382, 8);
    expect(actor("TG").api_equivalent_usd).toBeCloseTo(0.06460035, 8);
    const models = (await stats("model")).rows;
    expect(models.map((row: Json) => row.key)).toEqual(expect.arrayContaining(["gpt-6.2-sol-low", "gemini-4-neon-medium"]));
    expect(models.find((row: Json) => row.key === "no-published-price")).toMatchObject({ spent_usd: null, api_equivalent_usd: null });
    // The coordinator's client cost is attributed to its session model (the handoff's "opus"), so the
    // Model breakdown shows its Spent there and nothing under "Unknown model" (key null).
    expect(models.find((row: Json) => row.key === "opus")).toMatchObject({ spent_usd: 0.137 });
    expect(models.find((row: Json) => row.key === null)?.spent_usd ?? null).toBeNull();
    const { formatTokenMoney } = await import(join(root, "dashboard", "logic.js"));
    expect(formatTokenMoney(models.find((row: Json) => row.key === "no-published-price").api_equivalent_usd)).toBe("—");
    expect((await stats("ticket")).rows.find((row: Json) => row.key === null)).toMatchObject({ key: null, label: "chat/idle" });

    const days = await stats("day", "&by=model&tz=Asia%2FHo_Chi_Minh");
    expect(days).toMatchObject({ by: "model", tz: "Asia/Ho_Chi_Minh" });
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    expect(days.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ day, key: "gpt-6.2-sol-low", spent_usd: null, api_equivalent_usd: expect.any(Number) }),
      expect.objectContaining({ day, key: "opus", spent_usd: 0.137 }),
    ]));
    for (const period of ["today", "d7", "d30"]) {
      expect(actors.kpi[`spent_${period}`] - (baseline.kpi[`spent_${period}`] ?? 0)).toBeCloseTo(0.137, 8);
      const equivalent = actor("TC").api_equivalent_usd + actor("TX").api_equivalent_usd + actor("TG").api_equivalent_usd;
      expect(actors.kpi[`api_equivalent_${period}`] - (baseline.kpi[`api_equivalent_${period}`] ?? 0)).toBeCloseTo(equivalent, 8);
      expect(actors.kpi).not.toHaveProperty(`cost_${period}`);
    }
    const list = (await api("GET", "/api/tickets?limit=30")).tickets;
    for (const [, id] of work) {
      const expected = (await detail(id)).tokens;
      expect(expected).not.toHaveProperty("cost_usd");
      expect(list.find((row: Json) => row.id === id).tokens).toEqual(expected);
      expect((await lead.tool("get_task", { id })).tokens).toEqual(expected);
    }
    await until(() => feeds.seen.some(row => row.event === "tokens" && row.data.actors.includes("TX")
      && row.data.tickets.includes("tokens-codex")), "tokens SSE with matching actor and ticket");

    // A lost acknowledgement can replay this exact client event on the same pin.
    const [pinRow] = await sql`SELECT session_id FROM actor_sessions WHERE actor='TX'`;
    const [record] = await sql`SELECT key,at,model,input::int,cached_input::int,cache_creation::int,output::int,
      reasoning::int,source_total::int,ticket_id FROM token_events WHERE actor='TX'`;
    const retry = await fetch(base + "/v1/tokens", { method: "POST", headers: {
      authorization: "Bearer " + tokens.TX, "content-type": "application/json", "x-ticket-client": "codex-worker",
      "x-ticket-session": pinRow.session_id,
    }, body: JSON.stringify({ billing: "subscription", cost_source: null, events: [record] }) });
    expect(await retry.json()).toEqual({ accepted: 0, duplicates: 1, unattributed: 0 });
    expect((await stats("actor")).totals).toEqual(actors.totals);

    for (const id of ["A", "TC", "TX", "TG"]) await api("POST", `/api/actors/${id}/reset-session`);
    await Promise.all([lead.next(n => n.meta.event === "session_reset", "coordinator reset"),
      watcher.next(n => n.meta.event === "session_reset", "Claude reset")]);
    expect(await codex.exited).toBe(3);
    expect(await agy.exited).toBe(3);
    coordinator.append("after-reset");
    coordinator.statusline(3);
    claude.append("after-reset");
    await Bun.sleep(400);
    expect((await stats("actor")).totals).toEqual(actors.totals);
    for (const id of ["A", "TC", "TX", "TG"]) expect(await pin(id)).toBeUndefined();
  } finally {
    await feeds.close();
    await sql.close();
  }
}, 90_000);

describe("claude worker end to end", () => {
  /** The real Claude worker (ts/claude-worker.ts) on the fake `claude -p` (ts/testing/fake-claude.ts). */
  const claudeLog = join(dir, "claude.log");
  const fake = join(dir, "fake-claude");
  const tokenFile = join(dir, "CL.claude.token");
  const work = join(dir, "CL-work");
  const logged = (event: string): Json[] => existsSync(claudeLog)
    ? readFileSync(claudeLog, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(entry => entry.event === event) : [];
  const sessionOf = (entry: Json) => entry.args[entry.args.indexOf("--session-id") + 1] as string;
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  function claudeWorker() {
    if (!existsSync(fake)) {
      writeFileSync(fake, `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "testing", "fake-claude.ts")}" "$@"\n`);
      chmodSync(fake, 0o700);
      writeFileSync(tokenFile, tokens.CL + "\n", { mode: 0o600 });
      mkdirSync(work, { recursive: true });
    }
    const child = Bun.spawn(["bun", "ts/claude-worker.ts", "--actor", "CL", "--broker", base, "--token-file", tokenFile, "--cwd", work,
      "--claude", fake, "--state-dir", join(dir, "CL-state"), "--stop-grace", "1", "--no-sandbox"],
      { cwd: root, env: { ...cleanEnv(), FAKE_CLAUDE_LOG: claudeLog, FAKE_CLAUDE_SLOW_MS: "2500",
        CLAUDE_CODE_OAUTH_TOKEN: "fixture-oauth-value" }, stdout: "inherit", stderr: "inherit" });
    stops.push(async () => { child.kill("SIGKILL"); await child.exited; });
    return child;
  }
  const ticket = async (id: string) => (await api("GET", `/api/tickets/${id}`)).ticket;
  const finished = (id: string) => until(async () => { const t = await ticket(id); return t.status !== "running" && t.status !== "queued" && t; },
    `${id} finished`, 30000);
  const assign = (id: string, body: string) => api("POST", "/api/tickets", { id, worker: "CL", body, force: true });

  test("fresh session per ticket, chat, stop, subagents, token remainders, SIGTERM release and a fresh start", async () => {
    const worker = claudeWorker();
    await until(async () => (await pin("CL"))?.online && (await pin("CL")).kind === "claude", "CL online as a claude session");
    const first = (await pin("CL")).session_id_short;

    // Two tickets, two sessions.
    await assign("cl-1", "subagent first");
    expect(await finished("cl-1")).toMatchObject({ status: "done", result: "Done: subagent first" });
    await assign("cl-2", "second");
    expect(await finished("cl-2")).toMatchObject({ status: "done", result: "Done: second" });
    const starts = logged("start");
    expect(starts).toHaveLength(2);
    expect(sessionOf(starts[0])).not.toBe(sessionOf(starts[1]));
    expect(starts.every(entry => entry.env.length === 0 && entry.configDir === join(dir, "CL-state", "claude-worker-home"))).toBe(true);

    // Chat during a ticket reaches that ticket's session.
    await assign("cl-3", "slow work");
    await until(() => logged("start").length === 3, "the third session");
    await api("POST", "/api/messages", { peer: "CL", body: "also check the docs", ticket_id: "cl-3" });
    // Goal 16 T4: each turn result is kept; the chat's turn is joined after the first with a --- divider.
    expect(await finished("cl-3")).toMatchObject({ status: "done", result: "Done: slow work\n\n---\n\nDone: also check the docs" });
    const third = logged("start")[2].pid;
    expect(logged("message").filter(entry => entry.pid === third).map(entry => entry.text)).toEqual(["slow work", "also check the docs"]);
    expect((await thread("CL")).some((m: any) => m.sender === "CL" && m.body === "Message delivered to ticket cl-3's session.")).toBe(true);

    // A stop from the broker is a stop event for a claude-worker; the session's process is gone afterwards.
    await assign("cl-4", "slow");
    await until(() => logged("start").length === 4, "the fourth session");
    expect(await api("POST", "/api/workers/CL/stop", { ticket_id: "cl-4" })).toEqual({ ok: true, delivered: "stop" });
    expect(await finished("cl-4")).toMatchObject({ status: "failed", result: "Stopped by operator" });
    expect(alive(logged("start")[3].pid)).toBe(false);

    // Model config: next_turn with the hard and bulk subagents.
    const config = await until(async () => (await api("GET", "/api/model-config")).find((row: any) => row.actor === "CL" && row.reported),
      "CL's model report");
    expect(config.reported).toMatchObject({ applies: "next_turn", subagents: [{ role: "hard", model: "opus", effort: "high" },
      { role: "bulk", model: "sonnet", effort: "high" }] });

    // Tokens: per message, and the subagent remainder of the first session as <session>:rest:<model>.
    const sql = connect(dbUrl, 1);
    try {
      const rest = `${sessionOf(starts[0])}:rest:claude-sonnet-5-5`;
      const rows = await until(async () => {
        const found = await sql`SELECT key, ticket_id, model, input, output FROM token_events WHERE actor='CL' ORDER BY id`;
        return found.some((row: any) => row.key === rest) && found;
      }, "the remainder event");
      expect(rows.find((row: any) => row.key === rest)).toMatchObject({ ticket_id: "cl-1", model: "claude-sonnet-5-5", input: "500", output: "50" });
      expect(rows.filter((row: any) => row.ticket_id === "cl-1").map((row: any) => row.key).sort())
        .toEqual([`${sessionOf(starts[0])}:msg_fake_1_${starts[0].pid}`, rest].sort());
    } finally { await sql.close(); }

    // SIGTERM during a ticket: reported failed "worker stopped", the pin released, exit 0, nothing left behind.
    await assign("cl-5", "grandchild slow");
    await until(() => logged("start").length === 5, "the fifth session");
    worker.kill("SIGTERM");
    expect(await worker.exited).toBe(0);
    expect(await ticket("cl-5")).toMatchObject({ status: "failed", result: "worker stopped" });
    expect(await pin("CL")).toBeUndefined();
    expect((await events("kind=session_released")).some((e: any) => e.actor === "CL" && e.data.actor === "CL")).toBe(true);
    for (const entry of logged("start")) expect(alive(entry.pid)).toBe(false);

    // A fresh start pins without an operator reset.
    claudeWorker();
    await until(async () => (await pin("CL"))?.online && (await pin("CL")).kind === "claude", "CL online again");
    expect((await pin("CL")).session_id_short).not.toBe(first);
    await assign("cl-6", "after restart");
    expect(await finished("cl-6")).toMatchObject({ status: "done", result: "Done: after restart" });
  }, 120_000);
});

describe("clean stop end to end: Codex and Gemini workers", () => {
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const ticket = async (id: string) => (await api("GET", `/api/tickets/${id}`)).ticket;
  const finished = (id: string) => until(async () => { const t = await ticket(id); return t.status !== "running" && t.status !== "queued" && t; },
    `${id} finished`, 30000);
  const running = (id: string) => until(async () => (await ticket(id)).status === "running", `${id} running`);
  const released = async (actor: string) => (await events("kind=session_released")).filter((e: any) => e.actor === actor && e.data.actor === actor);

  test("Codex: SIGTERM during a ticket exits 0 (not 3), releases the pin, and a fresh start pins without a reset", async () => {
    const subagents = { FAKE_CODEX_SUBAGENTS: "gpt-6.2-sol,gpt-6.1-terra" };
    const worker = codexWorker("CX", subagents);
    await until(async () => (await pin("CX"))?.online && (await pin("CX")).kind === "codex", "CX online as a codex session");
    const first = (await pin("CX")).session_id_short;
    // Online is the pin; the model report is a separate message that can land a while later under load.
    const config = await until(async () => (await api("GET", "/api/model-config")).find((row: any) => row.actor === "CX" && row.reported),
      "CX's model report");
    expect(config.reported.applies).toBe("next_turn");
    expect(config.reported.subagents).toEqual([{ role: "sol", model: "gpt-6.2-sol", effort: "medium" },
      { role: "terra", model: "gpt-6.1-terra", effort: "high" }]);

    await api("POST", "/api/tickets", { id: "stop-cx-1", worker: "CX", body: "hold", force: true });
    await running("stop-cx-1");
    // The App Server that runs this ticket's turn: the shared log also holds earlier tests' servers.
    const appServer = await until(() => codexRequests("turn/start").find(e => e.params?.input?.[0]?.text === "Ticket stop-cx-1\n\nhold"),
      "the stop-cx-1 turn");
    // It logged its own pid, a namespace pid when contained: find it on the host while it runs.
    const appServerHost = hostProcess(worker.pid, appServer.pid);
    expect(appServerHost).toBeDefined();
    worker.kill("SIGTERM");
    expect(await worker.exited).toBe(0);
    expect(worker.stderr()).not.toContain("Session was reset by the operator");
    expect(await ticket("stop-cx-1")).toMatchObject({ status: "failed", result: "worker stopped" });
    expect(await pin("CX")).toBeUndefined();
    expect(await released("CX")).toHaveLength(1);
    expect(stillRuns(appServerHost!)).toBe(false);

    const again = codexWorker("CX", subagents);
    await until(async () => (await pin("CX"))?.online, "CX online again");
    expect((await pin("CX")).session_id_short).not.toBe(first);
    await api("POST", "/api/tickets", { id: "stop-cx-2", worker: "CX", body: "quick", force: true });
    expect(await finished("stop-cx-2")).toMatchObject({ status: "done" });
    again.kill("SIGTERM");
    expect(await again.exited).toBe(0);
    expect(await released("CX")).toHaveLength(2);
  }, 90_000);

  test("Gemini: SIGTERM during a ticket exits 0 (not 3), releases the pin, and a fresh start pins without a reset", async () => {
    const agent = join(dir, "fake-gemini-stop");
    writeFileSync(agent, `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "testing", "fake-acp.ts")}" "$@"\n`);
    chmodSync(agent, 0o700);
    const log = join(dir, "acp-stop.log");
    const tokenFile = join(dir, "GM.gemini.token");
    writeFileSync(tokenFile, tokens.GM + "\n", { mode: 0o600 });
    const work = join(dir, "GM-work");
    mkdirSync(work, { recursive: true });
    const start = () => {
      let stderr = "";
      const child = Bun.spawn(["bun", "ts/gemini-worker.ts", "--actor", "GM", "--broker", base, "--token-file", tokenFile,
        "--cwd", work, "--gemini", agent, "--session-file", join(dir, "state", "GM.session")],
        // The gemini profile: the default (agy) would also run `agy usage` and `agy models`, which must never reach a real agy.
        { cwd: root, env: { ...cleanEnv(), TICKET_AGENT_PROFILE: "gemini", FAKE_ACP_LOG: log, GEMINI_CLI_HOME: join(dir, "gemini-home-stop") },
          stdout: "inherit", stderr: "pipe" });
      (async () => { for await (const c of child.stderr as ReadableStream<Uint8Array>) stderr += new TextDecoder().decode(c); })();
      stops.push(async () => { child.kill("SIGKILL"); await child.exited; });
      return { child, stderr: () => stderr };
    };
    const agentPids = () => existsSync(log) ? [...new Set(readFileSync(log, "utf8").split("\n")
      .flatMap(line => { try { return [JSON.parse(line).pid as number]; } catch { return []; } }))] : [];

    const worker = start();
    await until(async () => (await pin("GM"))?.online && (await pin("GM")).kind === "gemini", "GM online as a gemini session");
    const first = (await pin("GM")).session_id_short;
    await api("POST", "/api/tickets", { id: "stop-gm-1", worker: "GM", body: "hold", force: true });
    await running("stop-gm-1");
    await until(() => existsSync(log) && readFileSync(log, "utf8").includes("session/prompt"), "the stop-gm-1 prompt");
    // The agent logs its own pid, a namespace pid when contained: find the running agent on the host first.
    const agentsHost = agentPids().map(pid => hostProcess(worker.child.pid, pid)).filter(proc => proc !== undefined);
    expect(agentsHost.length).toBeGreaterThan(0);
    worker.child.kill("SIGTERM");
    expect(await worker.child.exited).toBe(0);
    expect(worker.stderr()).not.toContain("Session was reset by the operator");
    expect(await ticket("stop-gm-1")).toMatchObject({ status: "failed", result: "worker stopped" });
    expect(await pin("GM")).toBeUndefined();
    expect(await released("GM")).toHaveLength(1);
    for (const proc of agentsHost) expect(stillRuns(proc)).toBe(false);

    const again = start();
    await until(async () => (await pin("GM"))?.online, "GM online again");
    expect((await pin("GM")).session_id_short).not.toBe(first);
    await api("POST", "/api/tickets", { id: "stop-gm-2", worker: "GM", body: "quick", force: true });
    expect(await finished("stop-gm-2")).toMatchObject({ status: "done" });
    again.child.kill("SIGTERM");
    expect(await again.child.exited).toBe(0);
    expect(await released("GM")).toHaveLength(2);
  }, 90_000);
});
