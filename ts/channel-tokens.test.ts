// Split from channel.test.ts so test:full shards balance; the setup below is a copy of its.
// channel.py (Claude Code watcher) against the fake broker: headers, operator messages and notes,
// and the reply tool. Set TICKET_PYTHON to a Python with requirements.txt installed; otherwise the
// cached venv of scripts/test-venv.ts (built once per requirements.txt) is used.
import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { FakeBroker } from "./testing/fake-broker";
import { fakeClaudeSettings } from "./testing/fake-claude-settings";
import { testPython } from "../scripts/test-venv";

/** A JSON string in which no '<', '>' or '&' survives literally (channel.py's quoting of untrusted values). */
const escaped = (value: string) => JSON.stringify(value)
  .replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");

const root = join(import.meta.dir, "..");
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const python = [process.env.TICKET_PYTHON || testPython()];

type Json = Record<string, any>;
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

type Identity = { actor: string; coordinator: string; label: string; role: "coordinator" | "worker" };
type Options = { codeMode?: boolean; prepare?: (broker: FakeBroker) => void; connect?: boolean; identity?: Identity;
  /** Extra environment; undefined removes a variable. */
  env?: Record<string, string | undefined> };

/**
 * A fresh HOME, with ~/.claude.json, the shared legacy ~/.ticket-channel/account and other
 * ~/.ticket-channel files (such as B.account) when given. uv keeps using the real cache and Pythons.
 */
function fakeHome(claude?: unknown, account?: string, files: Record<string, string> = {}): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "ticket-home-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  if (claude !== undefined) writeFileSync(join(dir, ".claude.json"), JSON.stringify(claude));
  if (account !== undefined) files = { ...files, account };
  if (Object.keys(files).length) mkdirSync(join(dir, ".ticket-channel"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, ".ticket-channel", name), text);
  return { HOME: dir, UV_CACHE_DIR: process.env.UV_CACHE_DIR ?? join(homedir(), ".cache", "uv"),
    UV_PYTHON_INSTALL_DIR: process.env.UV_PYTHON_INSTALL_DIR ?? join(homedir(), ".local", "share", "uv", "python") };
}

async function launch(actor: string, options: Options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ticket-channel-"));
  const broker = new FakeBroker();
  if (options.identity) {
    const identity = options.identity;
    broker.server.reload({ routes: { "/v1/me": { GET: request => {
      if (request.headers.get("authorization") !== `Bearer token-${actor}`) {
        return Response.json({ error: "Invalid bearer token" }, { status: 401 });
      }
      return Response.json(identity);
    } } } });
  }
  options.prepare?.(broker);
  writeFileSync(join(dir, "token"), `token-${actor}\n`);
  // The Fable probe stays off unless a test turns it on: this machine may hold a real setup token.
  const extra: Record<string, string | undefined> = {
    ...fakeHome(), CLAUDE_CONFIG_DIR: undefined, TICKET_CLAUDE_SETTINGS: join(dir, "settings.json"),
    TICKET_FABLE_PROBE_SECONDS: "0", ...options.env,
  };
  const env = Object.fromEntries(Object.entries({ ...process.env, ...extra })
    .filter(([name, value]) => value !== undefined && (!name.startsWith("TICKET_") || extra[name] !== undefined)));
  const child = Bun.spawn([...python, "channel.py", "--actor", actor, "--broker", broker.url,
    "--token-file", join(dir, "token"), ...(options.codeMode ? ["--code-mode"] : [])],
    { cwd: root, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }), () => broker.stop(),
    async () => { child.kill(); await child.exited; });

  let stderr = "";
  (async () => {
    for await (const chunk of child.stderr as ReadableStream<Uint8Array>) {
      const text = new TextDecoder().decode(chunk);
      stderr += text;
      process.stderr.write(text);
    }
  })();
  const responses = new Map<number, (message: Json) => void>();
  const notifications: Json[] = [];
  let wake = () => {};
  (async () => {
    let buffer = "";
    for await (const chunk of child.stdout as ReadableStream<Uint8Array>) {
      buffer += new TextDecoder().decode(chunk);
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const message = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        if (typeof message.id === "number" && !message.method) responses.get(message.id)?.(message);
        else if (message.method === "notifications/claude/channel") { notifications.push(message.params); wake(); }
      }
    }
  })();
  let sequence = 0;
  const send = (message: Json) => { child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n"); child.stdin.flush(); };
  async function rpc(method: string, params: Json = {}): Promise<Json> {
    const id = ++sequence;
    const answer = new Promise<Json>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 30000);
      responses.set(id, message => { clearTimeout(timer); resolve(message); });
    });
    send({ id, method, params });
    const message = await answer;
    if (message.error) throw new Error(JSON.stringify(message.error));
    return message.result;
  }
  async function tool(name: string, args: Json = {}) {
    const result = await rpc("tools/call", { name, arguments: args });
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  }
  async function notification(): Promise<Json> {
    const deadline = performance.now() + 15000;
    while (!notifications.length) {
      if (performance.now() > deadline) throw new Error("No channel notification");
      await new Promise<void>(resolve => { wake = resolve; setTimeout(resolve, 100); });
    }
    return notifications.shift()!;
  }
  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {},
    clientInfo: { name: "test", version: "1" } });
  send({ method: "notifications/initialized" });
  if (options.connect !== false) await broker.connected(30000);
  return { broker, init, rpc, tool, notification, stderr: () => stderr };
}

describe("Claude token reporting", () => {
  type TokenPost = { body: Json; session: string | null; actor: string | null; client: string | null; at: number };

  function source(history = false) {
    const dir = mkdtempSync(join(tmpdir(), "claude-token-test-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const session = "fixture-session";
    const path = join(dir, `${session}.jsonl`);
    const handoff = join(dir, "status.json");
    const state = join(dir, "tokens-state");
    const requests: TokenPost[] = [];
    const env = { TICKET_TOKENS_SOURCE: handoff, TICKET_TOKENS_STATE: state, TICKET_TOKENS_INTERVAL: "0.05",
      ANTHROPIC_API_KEY: undefined };
    const append = (id: string, output: number, stop_reason: string | null = "end_turn") =>
      appendFileSync(path, JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(),
        sessionId: session, isSidechain: false, message: { id, model: "claude-sonnet-4-6", stop_reason,
          usage: { input_tokens: 7, cache_read_input_tokens: 3, cache_creation_input_tokens: 2, output_tokens: output } } }) + "\n");
    writeFileSync(path, "");
    if (history) append("before-watcher", 1);
    const report = (billing: "subscription" | "api_key", cost_usd?: number) =>
      writeFileSync(handoff, JSON.stringify({ session, path, billing, cost_usd, at: new Date().toISOString() }));
    report("subscription");
    return {
      env, requests, state, append, report,
      prepare(broker: FakeBroker, response?: (post: TokenPost, count: number) => Response) {
        broker.tokensHandler = (body, entry) => {
          const post = { body, session: entry.headers["x-ticket-session"] ?? null,
            actor: entry.headers["x-ticket-actor"] ?? null, client: entry.headers["x-ticket-client"] ?? null, at: entry.at };
          requests.push(post);
          return response?.(post, requests.length) ??
            Response.json({ accepted: (body.events as unknown[]).length, duplicates: 0, unattributed: 0 });
        };
      },
    };
  }

  async function until(predicate: () => boolean) {
    const deadline = performance.now() + 6000;
    while (!predicate()) {
      if (performance.now() >= deadline) throw new Error("Timed out waiting for token reporting");
      await Bun.sleep(20);
    }
  }

  test("an API-key coordinator backfills final usage with the authenticated session headers", async () => {
    const file = source(true);
    file.report("api_key", 0.1);
    const { broker } = await launch("master", { env: { ...file.env, ANTHROPIC_API_KEY: "fixture-only",
      TICKET_TOKENS_BACKFILL: "1" }, prepare: broker => {
      broker.me = { json: { actor: "master", coordinator: "master", label: "master", role: "coordinator" } };
      file.prepare(broker);
    } });
    await until(() => file.requests.length === 1);
    const { body, session, actor, client } = file.requests[0];
    expect([actor, client, session]).toEqual(["master", "claude-channel", broker.upgrades[0]["x-ticket-session"]]);
    expect(body).toEqual({ billing: "api_key", cost_source: "client", events: [{
      key: "fixture-session:before-watcher", at: expect.any(String), model: "claude-sonnet-4-6",
      input: 7, cached_input: 3, cache_creation: 2, output: 1, reasoning: null,
    }] });
    file.report("api_key", 0.123456);
    await until(() => file.requests.length === 2);
    expect(file.requests[1].body).toEqual({ billing: "api_key", cost_source: "client", events: [{
      key: "fixture-session:cost:123456", at: expect.any(String), model: "claude-sonnet-4-6", cost_usd: 0.023456,
      input: null, cached_input: null, cache_creation: null, output: null, reasoning: null,
    }] });
  }, 15000);

  test("a subscription worker starts at the end and resumes after a WebSocket reconnect", async () => {
    const file = source(true);
    file.report("subscription", 0.1);
    const { broker } = await launch("B", { env: file.env, prepare: file.prepare });
    await until(() => existsSync(file.state));
    expect(file.requests).toEqual([]);
    file.append("new-message", 1, null);
    await Bun.sleep(180);
    expect(file.requests).toEqual([]);
    file.append("new-message", 9);
    await until(() => file.requests.length === 1);
    expect(file.requests[0].body).toMatchObject({ billing: "subscription", cost_source: null,
      events: [{ key: "fixture-session:new-message", output: 9 }] });
    file.report("subscription", 0.4);
    await until(() => readFileSync(file.state, "utf8").includes("fixture-session:new-message"));
    broker.closeAll(1001, "reconnect fixture");
    await until(() => broker.upgrades.length === 2 && broker.connections.length === 1);
    file.append("new-message", 9);
    file.append("after-reconnect", 8);
    await until(() => file.requests.length === 2);
    expect(file.requests[1].body.events).toMatchObject([{ key: "fixture-session:after-reconnect", output: 8 }]);
    expect(file.requests[0].session).toBe(file.requests[1].session);
  }, 15000);

  test("a POST retry preserves its keys and accepts an idempotent duplicate acknowledgement", async () => {
    const file = source();
    await launch("B", { env: file.env, prepare: broker => file.prepare(broker, (_, count) => count === 1
      ? Response.json({ error: "fixture failure" }, { status: 503 })
      : Response.json({ accepted: 0, duplicates: 1, unattributed: 0 })) });
    await until(() => existsSync(file.state));
    const before = readFileSync(file.state, "utf8");
    file.append("retry-message", 9);
    await until(() => file.requests.length === 1);
    expect(readFileSync(file.state, "utf8")).toBe(before);
    await until(() => file.requests.length === 2);
    expect(file.requests[1].body).toEqual(file.requests[0].body);
    expect(file.requests[1].at - file.requests[0].at).toBeGreaterThanOrEqual(950);
    await until(() => readFileSync(file.state, "utf8").includes("fixture-session:retry-message"));
  }, 15000);

  test.each(["session_reset", "session_rejected"])("stops posting tokens after %s", async event => {
    const file = source();
    const watcher = await launch("B", { env: file.env, prepare: broker => file.prepare(broker, () =>
      event === "session_rejected"
        ? Response.json({ error: "B is pinned to another session" }, { status: 409 })
        : Response.json({ accepted: 1, duplicates: 0, unattributed: 1 })) });
    await until(() => existsSync(file.state));
    file.append("before-reset", 9);
    await until(() => file.requests.length === 1);
    if (event === "session_reset") watcher.broker.closeAll(4000, "fixture reset");
    expect((await watcher.notification()).meta.event).toBe(event);
    file.append("after-reset", 18);
    await Bun.sleep(1100);
    expect(file.requests).toHaveLength(1);
  }, 15000);
});
