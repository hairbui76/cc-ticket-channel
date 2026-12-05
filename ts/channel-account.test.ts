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

describe("channel.py", () => {
  describe("X-Ticket-Account", () => {
    test("sends TICKET_ACCOUNT on every upgrade, including a reconnect, and never on tool calls", async () => {
      const { broker, tool } = await launch("B", { env: { ...fakeHome({ oauthAccount: { emailAddress: "file@example.com" } }),
        TICKET_ACCOUNT: "  ops@example.com ", ANTHROPIC_API_KEY: "sk-ant-secret-1" } });
      expect(broker.connections[0].headers["x-ticket-account"]).toBe("ops@example.com");
      await tool("list_tasks");
      expect((await broker.call("list_tasks")).headers["x-ticket-account"]).toBeUndefined();
      broker.closeAll(1011, "restart");
      await broker.until(() => broker.upgrades.length >= 2 && broker.connections.length > 0, 15000, "a reconnect");
      expect(broker.upgrades.map(headers => headers["x-ticket-account"])).toEqual(["ops@example.com", "ops@example.com"]);
      expect(broker.connections[0].headers["x-ticket-account"]).toBe("ops@example.com");
    }, 60000);

    test("takes the email from ~/.claude.json before API-key mode", async () => {
      const { broker } = await launch("B", { env: { ...fakeHome({ oauthAccount: { emailAddress: "dev@example.com",
        accountUuid: "u-1" }, primaryApiKey: "sk-ant-secret-2" }), TICKET_ACCOUNT: "", ANTHROPIC_API_KEY: "sk-ant-secret-3" } });
      expect(broker.connections[0].headers["x-ticket-account"]).toBe("dev@example.com");
    }, 60000);

    test("says \"API key\" when only ANTHROPIC_API_KEY is set, never the key", async () => {
      const { broker } = await launch("B", { env: { ...fakeHome({ numStartups: 3 }), ANTHROPIC_API_KEY: "sk-ant-secret-4" } });
      const headers = broker.connections[0].headers;
      expect(headers["x-ticket-account"]).toBe("API key");
      expect(JSON.stringify(broker.upgrades)).not.toContain("sk-ant-secret-4");
    }, 60000);

    test("sends no header when no account is known", async () => {
      const { broker } = await launch("B", { env: { ...fakeHome(), ANTHROPIC_API_KEY: undefined } });
      expect(broker.connections[0].headers).not.toHaveProperty("x-ticket-account");
    }, 60000);

    test("omits an over-long or bad value", async () => {
      const long = await launch("B", { env: { ...fakeHome(), TICKET_ACCOUNT: "a".repeat(201), ANTHROPIC_API_KEY: "sk-ant-secret-5" } });
      expect(long.broker.connections[0].headers).not.toHaveProperty("x-ticket-account");
      const bad = await launch("B", { env: { ...fakeHome({ oauthAccount: { emailAddress: "evil@example.com\u0007" } }),
        ANTHROPIC_API_KEY: "sk-ant-secret-6" } });
      expect(bad.broker.connections[0].headers).not.toHaveProperty("x-ticket-account");
      const unicode = await launch("B", { env: { ...fakeHome({ oauthAccount: { emailAddress: "ünï@example.com" } }) } });
      expect(unicode.broker.connections[0].headers).not.toHaveProperty("x-ticket-account");
    }, 90000);

    test("the per-actor ~/.ticket-channel/<actor>.account wins over the shared legacy file", async () => {
      const both = await launch("B", { env: fakeHome({ oauthAccount: { emailAddress: "dev@example.com" } },
        "shared@example.com\n", { "B.account": " b@example.com \nmore\n", "C.account": "c@example.com\n" }) });
      expect(both.broker.connections[0].headers["x-ticket-account"]).toBe("b@example.com");
      const invalid = await launch("B", { env: fakeHome(undefined, "shared@example.com\n", { "B.account": "bad\u0001\n" }) });
      expect(invalid.broker.connections[0].headers["x-ticket-account"]).toBe("shared@example.com");
      expect(invalid.stderr()).toMatch(/\.ticket-channel\/B\.account does not start with 1\.\.200 printable ASCII characters; ignoring it/);
      const other = await launch("B", { env: fakeHome({ oauthAccount: { emailAddress: "dev@example.com" } }, undefined,
        { "C.account": "c@example.com\n" }) });
      expect(other.broker.connections[0].headers["x-ticket-account"]).toBe("dev@example.com");
    }, 120000);

    test("TICKET_ACCOUNT_FILE replaces both default files", async () => {
      const home = fakeHome({ oauthAccount: { emailAddress: "dev@example.com" } }, "shared@example.com\n", { "B.account": "b@example.com\n" });
      writeFileSync(join(home.HOME, "custom"), "custom@example.com\n");
      const custom = await launch("B", { env: { ...home, TICKET_ACCOUNT_FILE: join(home.HOME, "custom") } });
      expect(custom.broker.connections[0].headers["x-ticket-account"]).toBe("custom@example.com");
      const missing = await launch("B", { env: { ...home, TICKET_ACCOUNT_FILE: join(home.HOME, "missing") } });
      expect(missing.broker.connections[0].headers["x-ticket-account"]).toBe("dev@example.com");
    }, 90000);

    test("the shared legacy ~/.ticket-channel/account still works, before ~/.claude.json and API-key mode", async () => {
      const { broker } = await launch("B", { env: { ...fakeHome({ oauthAccount: { emailAddress: "dev@example.com" } },
        "  file@example.com \nsecond line\n"), ANTHROPIC_API_KEY: "sk-ant-secret-7" } });
      expect(broker.connections[0].headers["x-ticket-account"]).toBe("file@example.com");
    }, 60000);

    test("reads TICKET_ACCOUNT_FILE when set, and TICKET_ACCOUNT wins over the file", async () => {
      const home = fakeHome(undefined, "default@example.com\n");
      writeFileSync(join(home.HOME, "custom"), "custom@example.com\n");
      const custom = await launch("B", { env: { ...home, TICKET_ACCOUNT_FILE: join(home.HOME, "custom") } });
      expect(custom.broker.connections[0].headers["x-ticket-account"]).toBe("custom@example.com");
      const env = await launch("B", { env: { ...home, TICKET_ACCOUNT_FILE: join(home.HOME, "custom"), TICKET_ACCOUNT: "env@example.com" } });
      expect(env.broker.connections[0].headers["x-ticket-account"]).toBe("env@example.com");
    }, 90000);

    test("an invalid account file is skipped with a warning that does not repeat it", async () => {
      const bad = await launch("B", { env: { ...fakeHome({ oauthAccount: { emailAddress: "dev@example.com" } },
        "secret\u0007value\n") } });
      expect(bad.broker.connections[0].headers["x-ticket-account"]).toBe("dev@example.com");
      expect(bad.stderr()).toMatch(/\.ticket-channel\/account does not start with 1\.\.200 printable ASCII characters; ignoring it/);
      expect(bad.stderr()).not.toContain("secret");
      const long = await launch("B", { env: { ...fakeHome(undefined, "x".repeat(201)), ANTHROPIC_API_KEY: "sk-ant-secret-8" } });
      expect(long.broker.connections[0].headers["x-ticket-account"]).toBe("API key");
      const empty = await launch("B", { env: { ...fakeHome(undefined, ""), ANTHROPIC_API_KEY: undefined } });
      expect(empty.broker.connections[0].headers).not.toHaveProperty("x-ticket-account");
    }, 120000);

    test("a missing account file falls through quietly", async () => {
      const home = fakeHome({ oauthAccount: { emailAddress: "dev@example.com" } });
      const { broker, stderr } = await launch("B", { env: { ...home, TICKET_ACCOUNT_FILE: join(home.HOME, "nope") } });
      expect(broker.connections[0].headers["x-ticket-account"]).toBe("dev@example.com");
      expect(stderr()).not.toContain("nope");
    }, 60000);

    test("an exactly 200-character value is sent", async () => {
      const { broker } = await launch("B", { env: { ...fakeHome(), TICKET_ACCOUNT: "b".repeat(200) } });
      expect(broker.connections[0].headers["x-ticket-account"]).toBe("b".repeat(200));
    }, 60000);
  });
});
