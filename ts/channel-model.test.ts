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

describe("Claude model configuration", () => {
  const original = '{"theme":"dark","model":"sonnet","effortLevel":"low","permissions":{"allow":["Read"]},' +
    '"maxEffortLevel":"high","modelSettings":{"opus":{"effortLevel":"low"},' +
    '"claude-opus-5-5":{"effortLevel":"medium","maxEffortLevel":"xhigh","other":true},' +
    '"claude-sonnet-5-5":{"effortLevel":"medium"}}}\n';
  function settings(initial = original, reportGate?: Promise<void>) {
    const file = fakeClaudeSettings(initial, reportGate);
    cleanup.push(() => rmSync(file.dir, { recursive: true, force: true }));
    return file;
  }

  function push(broker: FakeBroker, model: unknown, effort: unknown) {
    const request_id = crypto.randomUUID();
    broker.push({ kind: "model_config", model, effort, request_id });
    return request_id;
  }

  test("advertises the capability and reports saved settings on connect", async () => {
    const file = settings();
    const { broker } = await launch("B", { prepare: file.prepare, env: { ...file.env, TICKET_USAGE_INTERVAL: "600" } });
    expect(broker.upgrades[0]["x-ticket-capabilities"]).toBe("usage-refresh,model-config");
    const report = await file.report(0);
    expect(report.headers["x-ticket-session"]).toBe(broker.connections[0].headers["x-ticket-session"]);
    expect(report.body).toMatchObject({ current: { model: "sonnet", effort: "medium" }, applies: "restart",
      applied_request_id: null, models: expect.arrayContaining([
        expect.objectContaining({ id: "opus", efforts: ["low", "medium", "high", "xhigh"], default_effort: "medium" }),
        expect.objectContaining({ id: "haiku", efforts: ["low", "medium", "high", "xhigh"], default_effort: "medium" }),
        expect.objectContaining({ id: "claude-haiku-4-5", efforts: [], default_effort: null }),
        expect.objectContaining({ id: "claude-sonnet-4-6", efforts: ["low", "medium", "high"], default_effort: "high" }),
        expect.objectContaining({ id: "opusplan" }),
      ]) });
    expect(Number.isFinite(Date.parse(String(report.body.observed_at)))).toBe(true);
    expect(readFileSync(file.path, "utf8")).toBe(original);
    expect(file.backups()).toEqual([]);
  }, 15000);

  test("reads CLAUDE_CONFIG_DIR and reports again on reconnect", async () => {
    const file = settings();
    const { broker } = await launch("B", { prepare: file.prepare,
      env: { ...file.env, TICKET_CLAUDE_SETTINGS: undefined, CLAUDE_CONFIG_DIR: file.dir } });
    const first = await file.report(0);
    expect(first.body.current).toEqual({ model: "sonnet", effort: "medium" });
    broker.closeAll(1001, "reconnect");
    const second = await file.report(1);
    expect(second.body.current).toEqual(first.body.current);
    expect(second.body.applied_request_id).toBeNull();
    expect(broker.upgrades).toHaveLength(2);
  }, 15000);

  test("a slow initial model report does not delay a WebSocket session reset", async () => {
    const gate = Promise.withResolvers<void>();
    const file = settings(original, gate.promise);
    try {
      const { broker, notification } = await launch("B", { prepare: file.prepare, env: file.env });
      await file.report(0);
      broker.closeAll(4000, "session reset");
      const stopped = await Promise.race([notification(), Bun.sleep(1000).then(() => null)]);
      expect(stopped?.meta).toEqual({ event: "session_reset" });
    } finally {
      gate.resolve();
    }
  }, 15000);

  test("atomically saves changes, preserves settings and prunes the oldest backups", async () => {
    const file = settings();
    for (let day = 1; day <= 5; day++) {
      writeFileSync(`${file.path}.bak-2026010${day}T000000.000000Z`, `older ${day}\n`);
    }
    const { broker, notification, stderr } = await launch("B", { prepare: file.prepare, env: file.env });
    await file.report(0);
    const inode = statSync(file.path).ino;
    const request = push(broker, "opus", "high");
    expect((await file.report(1)).body).toMatchObject({ current: { model: "opus", effort: "high" }, applied_request_id: request });
    const saved = JSON.parse(readFileSync(file.path, "utf8"));
    const previous = JSON.parse(original);
    expect(saved).toEqual({ ...previous, model: "opus", modelSettings: {
      ...previous.modelSettings,
      "claude-opus-5-5": { ...previous.modelSettings["claude-opus-5-5"], effortLevel: "high" },
    } });
    expect(Object.keys(saved)).toEqual(Object.keys(JSON.parse(original)));
    expect(statSync(file.path).ino).not.toBe(inode);
    expect(statSync(file.path).mode & 0o777).toBe(0o640);
    const backups = file.backups();
    expect(backups).toHaveLength(5);
    expect(backups[0]).toBe("settings.json.bak-20260102T000000.000000Z");
    expect(readFileSync(join(file.dir, backups.at(-1)!), "utf8")).toBe(original);
    expect(statSync(join(file.dir, backups.at(-1)!)).mode & 0o777).toBe(0o640);

    broker.message("B", "Next actual notification");
    expect((await notification()).content).toContain("Next actual notification");
    expect(stderr()).not.toContain("ignoring unknown broker event kind 'model_config'");
  }, 15000);

  test.each(['{"model":', '{"model":"opus","model":"sonnet"}', '{"model":"opus","number":NaN}'])(
    "reports invalid settings once and leaves the exact bytes untouched", async invalid => {
      const file = settings(invalid);
      const { broker, stderr } = await launch("B", { prepare: file.prepare, env: file.env });
      await file.report(0);
      for (const index of [1, 2]) {
        push(broker, "opus", "high");
        expect((await file.report(index)).body.applied_request_id).toBeNull();
      }
      expect(readFileSync(file.path, "utf8")).toBe(invalid);
      expect(file.backups()).toEqual([]);
      expect(stderr().match(/settings must contain a valid JSON object/g)).toHaveLength(1);
    }, 15000);

  test("rejects an unknown alias and an unsupported or unpersistable effort", async () => {
    const file = settings();
    const { broker, stderr } = await launch("B", { prepare: file.prepare, env: file.env });
    await file.report(0);
    const changes = [["invented-model", "high"], ["claude-haiku-4-5", "high"], ["claude-sonnet-4-6", "xhigh"], ["opus", "max"]];
    for (const [index, [model, effort]] of changes.entries()) {
      push(broker, model, effort);
      expect((await file.report(index + 1)).body).toMatchObject({
        current: { model: "sonnet", effort: "medium" }, applied_request_id: null,
      });
    }
    expect(stderr()).toContain("unsupported model alias");
    expect(stderr()).toContain("unsupported effort");
    expect(readFileSync(file.path, "utf8")).toBe(original);
    expect(file.backups()).toEqual([]);
  }, 15000);

  test("null leaves each setting unchanged and a no-op makes no backup", async () => {
    const file = settings();
    const { broker } = await launch("B", { prepare: file.prepare, env: file.env });
    await file.report(0);
    let request = push(broker, null, null);
    expect((await file.report(1)).body).toMatchObject({ current: { model: "sonnet", effort: "medium" }, applied_request_id: request });
    expect(readFileSync(file.path, "utf8")).toBe(original);
    expect(file.backups()).toEqual([]);
    request = push(broker, "opus", null);
    expect((await file.report(2)).body).toMatchObject({ current: { model: "opus", effort: "medium" }, applied_request_id: request });
    request = push(broker, null, "high");
    expect((await file.report(3)).body).toMatchObject({ current: { model: "opus", effort: "high" }, applied_request_id: request });
    expect(JSON.parse(readFileSync(file.path, "utf8"))).toMatchObject({ model: "opus", effortLevel: "low",
      modelSettings: { "claude-opus-5-5": { effortLevel: "high" } } });
  }, 15000);

  test("re-reads a concurrent file replacement before applying the push", async () => {
    const file = settings();
    const { broker } = await launch("B", { prepare: file.prepare, env: file.race(1) });
    await file.report(0);
    const request = push(broker, "opus", "high");
    expect((await file.report(1)).body.applied_request_id).toBe(request);
    expect(JSON.parse(readFileSync(file.path, "utf8"))).toEqual({ model: "opus", effortLevel: "medium", external: 1,
      modelSettings: { "claude-opus-5-5": { effortLevel: "high" } } });
    expect(file.backups()).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(file.dir, file.backups()[0]), "utf8"))).toEqual({
      model: "sonnet", effortLevel: "medium", external: 1,
    });
  }, 15000);

  test("a second concurrent change leaves the external edit intact", async () => {
    const file = settings();
    const { broker, stderr } = await launch("B", { prepare: file.prepare, env: file.race(2) });
    await file.report(0);
    push(broker, "opus", "high");
    expect((await file.report(1)).body).toMatchObject({
      current: { model: "sonnet", effort: "medium" }, applied_request_id: null,
    });
    expect(stderr()).toContain("settings changed twice");
    expect(JSON.parse(readFileSync(file.path, "utf8"))).toEqual({ model: "sonnet", effortLevel: "medium", external: 1 });
    expect(file.backups()).toEqual([]);
  }, 15000);

  test("resolves saved effort by canonical key, then aliases, with the model's cap", async () => {
    const file = settings(JSON.stringify({ model: "opus[1m]", effortLevel: "high", maxEffortLevel: "low",
      modelSettings: { "opus": { effortLevel: "low" }, "claude-opus-5-5": { effortLevel: "xhigh", maxEffortLevel: "high" } } }));
    await launch("B", { prepare: file.prepare, env: file.env });
    expect((await file.report(0)).body.current).toEqual({ model: "opus[1m]", effort: "high" });
    // In the absence of a canonical row, the first alias spelling that normalizes to it wins.
    writeFileSync(file.path, JSON.stringify({ model: "opus", effortLevel: "low", modelSettings: {
      "opus[1m]": { effortLevel: "xhigh" }, opus: { effortLevel: "low" },
    } }));
    expect((await file.report(1)).body.current).toEqual({ model: "opus", effort: "xhigh" });
    // Opus 5.5 skips the user-layer top-level effort and uses its baked default.
    writeFileSync(file.path, '{"model":"opus","effortLevel":"low"}');
    expect((await file.report(2)).body.current).toEqual({ model: "opus", effort: "medium" });
  }, 15000);

  test("an older Sonnet resolves and updates the top-level effort fallback", async () => {
    const file = settings('{"model":"claude-sonnet-4-6[1m]","effortLevel":"low","maxEffortLevel":"high"}');
    const { broker } = await launch("B", { prepare: file.prepare, env: file.env });
    expect((await file.report(0)).body.current).toEqual({ model: "claude-sonnet-4-6[1m]", effort: "low" });
    const request = push(broker, null, "high");
    expect((await file.report(1)).body).toMatchObject({
      current: { model: "claude-sonnet-4-6[1m]", effort: "high" }, applied_request_id: request,
    });
    expect(JSON.parse(readFileSync(file.path, "utf8"))).toEqual({
      model: "claude-sonnet-4-6[1m]", effortLevel: "high", maxEffortLevel: "high",
      modelSettings: { "claude-sonnet-4-6": { effortLevel: "high" } },
    });
  }, 15000);

  test("uses a configured alias target's canonical model key and effort list", async () => {
    const file = settings('{"model":"opus","env":{"ANTHROPIC_DEFAULT_OPUS_MODEL":"claude-opus-4-6[1m]"},"effortLevel":"low"}');
    const { broker } = await launch("B", { prepare: file.prepare, env: file.env });
    expect((await file.report(0)).body.models).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "opus", efforts: ["low", "medium", "high"] }),
    ]));
    const request = push(broker, null, "high");
    expect((await file.report(1)).body.applied_request_id).toBe(request);
    expect(JSON.parse(readFileSync(file.path, "utf8")).modelSettings).toEqual({ "claude-opus-4-6": { effortLevel: "high" } });
  }, 15000);

  test("the usage tick re-reports an external settings edit", async () => {
    const file = settings();
    await launch("B", { prepare: file.prepare, env: file.env });
    await file.report(0);
    writeFileSync(file.path, '{"model":"opus","modelSettings":{"opus":{"effortLevel":"high"}}}\n');
    expect((await file.report(1)).body).toMatchObject({
      current: { model: "opus", effort: "high" }, applied_request_id: null,
    });
    expect(file.backups()).toEqual([]);
  }, 15000);
});
