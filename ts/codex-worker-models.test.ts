// Codex worker against a fake broker and App Server: ticket and chat threads, steering and shutdown.
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { RequestError } from "./auth";
import { MESSAGE_MAX, requiredText } from "./core";
import { FakeBroker } from "./testing/fake-broker";
import { STOP_TEXT, timeoutText } from "./ask-bridge";
import { DEFAULT_BWRAP, EXIT_SANDBOX_UNAVAILABLE, PIDNS_OPTIONS } from "./session-pidns";

/** The complete lines of a log a fake may be in the middle of appending to (seen on a busy machine). */
const completeLines = (text: string) => text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean);

const root = join(import.meta.dir, "..");
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
type Logged = { pid: number; run: string; method: string; params: Record<string, any> };

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

// Goal 14: the App Server runs in a bwrap pid namespace by default, so the pid the fake logs is its namespace
// pid. These read stat and status only (never another process's command line or environment).
type Stat = { parent: number; started: number; comm: string; state: string };
function procStat(pid: number): Stat | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return { state: fields[0], parent: Number(fields[1]), started: Number(fields[19]), comm: stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")")) };
  } catch { return undefined; }
}
/** The pid of a process in each pid namespace it belongs to, outermost (this /proc's) first. */
function nsPids(pid: number): number[] {
  try { return /^NSpid:\s+(.*)$/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1].trim().split(/\s+/).map(Number) ?? []; }
  catch { return []; }
}
function descendantsOf(root: number): number[] {
  const children = new Map<number, number[]>();
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const parent = procStat(Number(name))?.parent;
    if (parent !== undefined) children.set(parent, [...children.get(parent) ?? [], Number(name)]);
  }
  const found: number[] = [];
  const queue = [root];
  while (queue.length) for (const child of children.get(queue.shift()!) ?? []) { found.push(child); queue.push(child); }
  return found;
}
/** The host pid of root's descendant whose innermost pid is pid (the pid it sees itself, as the fake logs). */
function hostPid(root: number, pid: number): number | undefined {
  return descendantsOf(root).find(candidate => nsPids(candidate).at(-1) === pid && procStat(candidate)?.state !== "Z");
}
/** Whether pid still runs as the process that started at started (not gone, not a zombie, not reused). */
function alive(pid: number, started: number): boolean {
  const stat = procStat(pid);
  return stat !== undefined && stat.started === started && stat.state !== "Z";
}

function setup(finalAnswer?: string) {
  const dir = mkdtempSync(join(tmpdir(), "ticket-codex-"));
  const broker = new FakeBroker();
  const codex = join(dir, "fake-codex");
  const fixture = join(import.meta.dir, "testing", "fake-codex.ts");
  let appServer = fixture;
  if (finalAnswer !== undefined) {
    appServer = join(dir, "fake-codex.ts");
    const source = readFileSync(fixture, "utf8");
    const finalMessage = 'phase: "final_answer", text: answer';
    if (!source.includes(finalMessage)) throw new Error("Fake Codex final message fixture changed");
    writeFileSync(appServer, source
      .replace('"./fake-token-frames"', JSON.stringify(join(import.meta.dir, "testing", "fake-token-frames.ts")))
      .replace(finalMessage, () => `phase: "final_answer", text: ${JSON.stringify(finalAnswer)}`));
  }
  writeFileSync(codex, `#!/bin/sh\nexec "${process.execPath}" "${appServer}" "$@"\n`);
  chmodSync(codex, 0o700);
  writeFileSync(join(dir, "B.token"), "test-token-B\n");
  const log = join(dir, "codex.log");
  cleanup.push(() => broker.stop(), () => rmSync(dir, { recursive: true, force: true }));
  const requests = (method?: string): Logged[] => existsSync(log)
    ? completeLines(readFileSync(log, "utf8")).map(line => JSON.parse(line)).filter(entry => !method || entry.method === method)
    : [];
  function start(timeout = 30, extra: { args?: string[]; env?: Record<string, string> } = {}) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("TICKET_")));
    const worker = Bun.spawn(["bun", "ts/codex-worker.ts", "--actor", "B", "--broker", broker.url,
      "--token-file", join(dir, "B.token"), "--cwd", dir, "--codex", codex, "--timeout", String(timeout),
      "--thread-file", join(dir, "state", "B.thread"), ...extra.args ?? []],
      { cwd: root, env: { ...env, HOME: dir, CODEX_HOME: join(dir, "codex-home"),
        TICKET_FABLE_PROBE_SECONDS: "0", FAKE_CODEX_LOG: log, ...extra.env }, stdout: "inherit", stderr: "pipe" });
    let stderr = "";
    const collected = (async () => {
      for await (const chunk of worker.stderr as ReadableStream<Uint8Array>) stderr += new TextDecoder().decode(chunk);
    })();
    cleanup.push(async () => { worker.kill(); await worker.exited; });
    return { worker, stderr: async () => { await collected; return stderr; } };
  }
  async function until(test: () => boolean, what: string, milliseconds = 15000) {
    const deadline = performance.now() + milliseconds;
    while (!test()) {
      if (performance.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
      await Bun.sleep(25);
    }
  }
  return { dir, broker, log, requests, start, until };
}

describe("codex worker", () => {
  describe("X-Ticket-Account", () => {
    const idToken = (claims: unknown) => ["e30", Buffer.from(JSON.stringify(claims)).toString("base64url"), "c2ln"].join(".");
    /** A fresh CODEX_HOME (and HOME, so ~/.codex is not read), with auth.json when given. */
    function codexHome(dir: string, auth?: unknown): Record<string, string> {
      const home = join(dir, "codex-home");
      mkdirSync(home, { recursive: true });
      if (auth !== undefined) writeFileSync(join(home, "auth.json"), JSON.stringify(auth));
      return { HOME: dir, CODEX_HOME: home, OPENAI_API_KEY: "" };
    }
    async function account(env: (dir: string) => Record<string, string>) {
      const { broker, dir, start } = setup();
      const { worker, stderr } = start(30, { env: env(dir) });
      await broker.connected();
      /** Stops the worker and returns everything it logged. */
      const log = async () => { worker.kill(); await worker.exited; return stderr(); };
      return { broker, headers: broker.connections[0].headers, log };
    }
    const chatgpt = (email: unknown) => ({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: {
      id_token: idToken({ email, sub: "user-1" }), access_token: "access-secret", refresh_token: "refresh-secret", account_id: "acc-1" } });

    test("sends TICKET_ACCOUNT on every upgrade, including a reconnect, and never on tool calls", async () => {
      const { broker } = await account(dir => ({ ...codexHome(dir, chatgpt("file@example.com")), TICKET_ACCOUNT: " ops@example.com " }));
      expect(broker.connections[0].headers["x-ticket-account"]).toBe("ops@example.com");
      broker.assign("B", "t1", "quick");
      await broker.call("finish_task");
      for (const call of broker.calls) expect(call.headers["x-ticket-account"]).toBeUndefined();
      broker.closeAll(1011, "restart");
      await broker.until(() => broker.upgrades.length >= 2 && broker.connections.length > 0, 15000, "a reconnect");
      expect(broker.upgrades.map(headers => headers["x-ticket-account"])).toEqual(["ops@example.com", "ops@example.com"]);
    }, 30000);

    test("takes the email claim of the id_token in $CODEX_HOME/auth.json, never a token", async () => {
      const auth = chatgpt("dev@example.com");
      const { broker, headers, log } = await account(dir => codexHome(dir, auth));
      expect(headers["x-ticket-account"]).toBe("dev@example.com");
      broker.assign("B", "t1", "quick");
      await broker.call("finish_task");
      const seen = JSON.stringify(broker.upgrades) + JSON.stringify(broker.calls) + await log();
      for (const secret of [auth.tokens.id_token, "access-secret", "refresh-secret"]) expect(seen).not.toContain(secret);
    }, 30000);

    test("says \"API key\" in API-key mode, never the key", async () => {
      const mode = await account(dir => codexHome(dir, { auth_mode: "apikey", OPENAI_API_KEY: "sk-secret-1", tokens: null }));
      expect(mode.headers["x-ticket-account"]).toBe("API key");
      expect(JSON.stringify(mode.broker.upgrades)).not.toContain("sk-secret-1");
      const legacy = await account(dir => codexHome(dir, { OPENAI_API_KEY: "sk-secret-2" }));
      expect(legacy.headers["x-ticket-account"]).toBe("API key");
      const env = await account(dir => ({ ...codexHome(dir, { tokens: null }), OPENAI_API_KEY: "sk-secret-3" }));
      expect(env.headers["x-ticket-account"]).toBe("API key");
    }, 60000);

    test("sends no header when no account is known", async () => {
      const missing = await account(dir => codexHome(dir));
      expect(missing.headers).not.toHaveProperty("x-ticket-account");
      const noEmail = await account(dir => codexHome(dir, { auth_mode: "chatgpt", tokens: { id_token: idToken({ sub: "user-1" }) } }));
      expect(noEmail.headers).not.toHaveProperty("x-ticket-account");
    }, 60000);

    test("uses ~/.ticket-channel/B.account after TICKET_ACCOUNT and before auth.json", async () => {
      const writeAccount = (dir: string, name: string, text: string) => {
        mkdirSync(join(dir, ".ticket-channel"), { recursive: true });
        writeFileSync(join(dir, ".ticket-channel", name), text);
      };
      const file = await account(dir => {
        writeAccount(dir, "B.account", " file@example.com \nmore\n");
        writeAccount(dir, "account", "claude@example.com\n");
        return codexHome(dir, chatgpt("dev@example.com"));
      });
      expect(file.headers["x-ticket-account"]).toBe("file@example.com");
      const custom = await account(dir => {
        writeAccount(dir, "other", "custom@example.com");
        return { ...codexHome(dir, { auth_mode: "apikey" }), TICKET_ACCOUNT_FILE: join(dir, ".ticket-channel", "other") };
      });
      expect(custom.headers["x-ticket-account"]).toBe("custom@example.com");
      const env = await account(dir => { writeAccount(dir, "B.account", "file@example.com"); return { ...codexHome(dir), TICKET_ACCOUNT: "env@example.com" }; });
      expect(env.headers["x-ticket-account"]).toBe("env@example.com");
    }, 60000);

    test("never reads the shared ~/.ticket-channel/account, which belongs to the Claude watcher", async () => {
      const writeShared = (dir: string) => {
        mkdirSync(join(dir, ".ticket-channel"), { recursive: true });
        writeFileSync(join(dir, ".ticket-channel", "account"), "claude@example.com\n");
        writeFileSync(join(dir, ".ticket-channel", "C.account"), "other-actor@example.com\n");
      };
      const email = await account(dir => { writeShared(dir); return codexHome(dir, chatgpt("codex@example.com")); });
      expect(email.headers["x-ticket-account"]).toBe("codex@example.com");
      const apiKey = await account(dir => { writeShared(dir); return codexHome(dir, { auth_mode: "apikey" }); });
      expect(apiKey.headers["x-ticket-account"]).toBe("API key");
      const nothing = await account(dir => { writeShared(dir); return codexHome(dir); });
      expect(nothing.headers).not.toHaveProperty("x-ticket-account");
      expect(await nothing.log()).not.toContain("claude@example.com");
    }, 60000);

    test("an invalid or missing account file falls through to auth.json", async () => {
      const bad = await account(dir => {
        mkdirSync(join(dir, ".ticket-channel"));
        writeFileSync(join(dir, ".ticket-channel", "B.account"), "secret\tvalue\n");
        return codexHome(dir, chatgpt("dev@example.com"));
      });
      expect(bad.headers["x-ticket-account"]).toBe("dev@example.com");
      const log = await bad.log();
      expect(log).toMatch(/\.ticket-channel\/B\.account does not start with 1\.\.200 printable ASCII characters; ignoring it/);
      expect(log).not.toContain("secret");
      const missing = await account(dir => ({ ...codexHome(dir, { auth_mode: "apikey" }), TICKET_ACCOUNT_FILE: join(dir, "nope") }));
      expect(missing.headers["x-ticket-account"]).toBe("API key");
      expect(await missing.log()).not.toContain("nope");
    }, 60000);

    test("omits an over-long or bad value", async () => {
      const long = await account(dir => ({ ...codexHome(dir, chatgpt("dev@example.com")), TICKET_ACCOUNT: "a".repeat(201) }));
      expect(long.headers).not.toHaveProperty("x-ticket-account");
      expect(await long.log()).toContain("TICKET_ACCOUNT is not 1..200 printable ASCII characters");
      const control = await account(dir => codexHome(dir, chatgpt("evil@example.com\r\nX-Other: 1")));
      expect(control.headers).not.toHaveProperty("x-ticket-account");
      const garbage = await account(dir => codexHome(dir, { auth_mode: "chatgpt", tokens: { id_token: "not-a-jwt" } }));
      expect(garbage.headers).not.toHaveProperty("x-ticket-account");
      const notJson = await account(dir => { const env = codexHome(dir); writeFileSync(join(env.CODEX_HOME, "auth.json"), "{oops"); return env; });
      expect(notJson.headers).not.toHaveProperty("x-ticket-account");
    }, 60000);
  });

  describe("token events", () => {
    const options = { FAKE_CODEX_TOKEN_SAMPLES: "1" };
    const events = (broker: FakeBroker) => broker.tokens.flatMap(post => post.body.events as Record<string, unknown>[]);

    test("posts one cumulative delta per turn, subtracting caches and keeping reasoning informational", async () => {
      const { dir, broker, requests, start } = setup();
      const auth = join(dir, "fake-codex-home");
      mkdirSync(auth);
      writeFileSync(join(auth, "auth.json"), JSON.stringify({ auth_mode: "apikey" }));
      start(30, { env: { ...options, CODEX_HOME: auth, TICKET_ACCOUNT: "Test account" } });
      await broker.connected();
      for (const ticket of ["token-first", "token-second"]) {
        broker.assign("B", ticket, "quick");
        await broker.call("finish_task", call => call.body.id === ticket);
      }
      await broker.until(() => events(broker).length >= 2, 5000, "two per-turn events");
      const threadIds = requests("turn/start").map(entry => entry.params.threadId);
      expect(new Set(threadIds).size).toBe(2);
      const run = requests("thread/start")[0].run;
      expect(events(broker)).toEqual(["token-first", "token-second"].map((ticket_id, i) => ({
        key: `${threadIds[i]}:turn-${i + 1}-${run}`, at: expect.any(String), model: "base-model-low",
        input: 60, cached_input: 45, cache_creation: 15, output: 22, reasoning: 10, source_total: 142, ticket_id,
      })));
      for (const post of broker.tokens) {
        expect(post.body.billing).toBe("api_key");
        expect(post.body.cost_source).toBeNull();
        expect(post.headers["x-ticket-session"]).toBe(broker.upgrades[0]["x-ticket-session"]);
      }
    }, 15000);

    test("uses replayed history as the baseline and aborts a rejected token batch on reset", async () => {
      const { broker, start } = setup();
      const first = start(30, { args: ["--reuse-thread"], env: options });
      await broker.connected();
      broker.assign("B", "history", "quick");
      await broker.call("finish_task", call => call.body.id === "history");
      await broker.until(() => events(broker).length === 1, 5000, "the history event");
      first.worker.kill("SIGTERM");
      await first.worker.exited;
      await broker.until(() => broker.connections.length === 0, 5000, "disconnect");
      let reject = true;
      broker.tokensHandler = () => reject ? { status: 500, json: {} } : undefined;
      const next = start(30, { args: ["--reuse-thread"], env: options });
      await broker.connected();
      broker.assign("B", "after-resume", "quick");
      await broker.until(() => events(broker).some(event => event.ticket_id === "after-resume"), 5000, "the new turn's event");
      const attempt = broker.tokens.at(-1)!;
      expect(attempt.body.billing).toBe("subscription");
      expect(events(broker).find(event => event.ticket_id === "after-resume")).toMatchObject({ input: 60, source_total: 142 });
      reject = false;
      broker.closeAll(4000, "reset");
      expect(await next.worker.exited).toBe(3);
      await Bun.sleep(1200);
      expect(broker.tokens.at(-1)).toBe(attempt);
    }, 20000);
  });

  describe("model configuration", () => {
    const models = [
      { id: "base", label: "Base", efforts: ["low", "medium", "high"], default_effort: "medium" },
      { id: "alternate", label: "Alternate", efforts: ["medium", "high"], default_effort: "medium" },
      { id: "plain", label: "Plain", efforts: [], default_effort: null },
    ];
    const initial = (broker: FakeBroker) => broker.until(() => broker.modelConfigs.length > 0, 7000, "the initial model report");
    const push = (broker: FakeBroker, model: string | null, effort: string | null, request_id: string = crypto.randomUUID()) => {
      broker.push({ kind: "model_config", model, effort, request_id });
      return request_id;
    };
    const applied = (broker: FakeBroker, id: string) => broker.until(
      () => broker.modelConfigs.some(report => report.body.applied_request_id === id), 7000, "the applied model report");
    const choice = (params: Logged["params"]) => ({ model: params.model, effort: params.effort });

    test("advertises model-config and reports the catalog and configured defaults on connect", async () => {
      const { broker, requests, start } = setup();
      start();
      await initial(broker);
      const [report] = broker.modelConfigs;
      expect(broker.upgrades[0]["x-ticket-capabilities"].split(",").map(token => token.trim()).sort())
        .toEqual(["ask-master", "model-config", "ticket-model", "usage-refresh"]);
      expect(report.headers["x-ticket-session"]).toBe(broker.upgrades[0]["x-ticket-session"]);
      expect(report.body).toEqual({ current: { model: "base", effort: "low" }, models, subagents: [], applies: "next_turn",
        applied_request_id: null, observed_at: expect.any(String) });
      expect(Number.isNaN(Date.parse(String(report.body.observed_at)))).toBe(false);
      expect(requests("turn/start")).toHaveLength(0);
    }, 15000);

    test("applies a push received during discovery and restores configured defaults on null", async () => {
      const { broker, requests, start } = setup();
      start(30, { env: { FAKE_CODEX_MODEL_DELAY: "600" } });
      await broker.connected();
      const applyId = push(broker, "alternate", "high");
      broker.assign("B", "first-model", "quick");
      await broker.call("finish_task", call => call.body.id === "first-model");
      await applied(broker, applyId);
      expect(broker.modelConfigs.find(report => report.body.applied_request_id === applyId)?.body.current)
        .toEqual({ model: "alternate", effort: "high" });
      const clearId = push(broker, null, null);
      await applied(broker, clearId);
      broker.assign("B", "default-model", "quick");
      await broker.call("finish_task", call => call.body.id === "default-model");
      expect(requests("turn/start").map(entry => choice(entry.params))).toEqual([
        { model: "alternate-model", effort: "high" }, { model: "base-model", effort: "low" },
      ]);
      expect(broker.modelConfigs.at(-1)?.body.current).toEqual({ model: "base", effort: "low" });
    }, 30000);

    test("rejects an invalid model or effort and reports the unchanged active configuration", async () => {
      const { broker, requests, start } = setup();
      const { worker, stderr } = start();
      await initial(broker);
      const good = push(broker, "alternate", "high");
      await applied(broker, good);
      push(broker, "missing", null);
      push(broker, "alternate", "low");
      await broker.until(() => broker.modelConfigs.length === 4, 7000, "reports for the rejected requests");
      for (const report of broker.modelConfigs.slice(-2)) {
        expect(report.body.current).toEqual({ model: "alternate", effort: "high" });
        expect(report.body.applied_request_id).toBe(good);
      }
      broker.assign("B", "unchanged-model", "quick");
      await broker.call("finish_task");
      expect(choice(requests("turn/start")[0].params)).toEqual({ model: "alternate-model", effort: "high" });
      worker.kill("SIGTERM");
      await worker.exited;
      expect((await stderr()).match(/Ignoring invalid model configuration/g)).toHaveLength(2);
    }, 30000);

    test("changing defaults leaves a running turn alone and configures the next one", async () => {
      const { broker, requests, start, until } = setup();
      start();
      await initial(broker);
      broker.assign("B", "held-model", "hold");
      await until(() => requests("turn/start").length === 1, "the running turn");
      await applied(broker, push(broker, "alternate", "high"));
      expect(requests("turn/start").map(entry => choice(entry.params))).toEqual([{ model: "base-model", effort: "low" }]);
      expect(requests("turn/interrupt")).toHaveLength(0);
      expect(requests("turn/settings/update")).toHaveLength(0);
      expect(broker.calls.some(call => call.tool === "finish_task")).toBe(false);
      broker.message("B", "finish normally", { ticket_id: "held-model" });
      expect((await broker.call("finish_task", call => call.body.id === "held-model")).body.status).toBe("done");
      broker.assign("B", "new-model", "quick");
      await broker.call("finish_task", call => call.body.id === "new-model");
      expect(choice(requests("turn/start")[1].params)).toEqual({ model: "alternate-model", effort: "high" });
    }, 30000);

    test("uses the selected model's default effort or its non-reasoning setting when effort is cleared", async () => {
      const { broker, requests, start } = setup();
      start();
      await initial(broker);
      for (const model of ["alternate", "plain"]) {
        await applied(broker, push(broker, model, null));
        expect(broker.modelConfigs.at(-1)?.body.current).toEqual({ model, effort: null });
        broker.assign("B", `test-${model}`, "quick");
        await broker.call("finish_task", call => call.body.id === `test-${model}`);
      }
      expect(requests("turn/start").map(entry => choice(entry.params))).toEqual([
        { model: "alternate-model", effort: "medium" }, { model: "plain-model", effort: "none" },
      ]);
    }, 30000);

    test("uses the catalog default and reports catalog changes and reconnects", async () => {
      const { broker, start } = setup();
      start(30, { env: { FAKE_CODEX_USE_CATALOG_DEFAULT: "1" } });
      await initial(broker);
      expect(broker.modelConfigs[0].body.current).toEqual({ model: "base", effort: "medium" });
      broker.assign("B", "catalog-change", "quick new-catalog");
      await broker.call("finish_task");
      await broker.until(() => broker.modelConfigs.length === 2, 7000, "the refreshed catalog");
      expect(broker.modelConfigs[1].body.models).toEqual([
        ...models, { id: "new", label: "New", efforts: ["medium", "high"], default_effort: "medium" },
      ]);
      broker.closeAll(1001, "test reconnect");
      await broker.until(() => broker.modelConfigs.length === 3, 7000, "the reconnect report");
      expect(broker.modelConfigs[2].body.models).toEqual(broker.modelConfigs[1].body.models);
    }, 30000);

    test("defers a request until a temporarily unavailable catalog can validate it", async () => {
      const { broker, requests, start } = setup();
      start(30, { env: { FAKE_CODEX_FAIL_MODEL_LIST: "once" } });
      await initial(broker);
      expect(broker.modelConfigs[0].body.models).toEqual([]);
      const id = push(broker, "alternate", "high");
      broker.assign("B", "before-catalog", "quick new-catalog");
      await broker.call("finish_task", call => call.body.id === "before-catalog");
      await applied(broker, id);
      broker.assign("B", "after-catalog", "quick");
      await broker.call("finish_task", call => call.body.id === "after-catalog");
      expect(requests("turn/start").map(entry => choice(entry.params))).toEqual([
        { model: "base-model", effort: "low" }, { model: "alternate-model", effort: "high" },
      ]);
    }, 30000);
  });
});

describe("Codex context lifecycle", () => {
  test("chooses the newest Sol and Terra numerically, then refreshes role files on catalog changes", async () => {
    const { broker, requests, start } = setup();
    start(30, { env: { FAKE_CODEX_SUBAGENTS: "gpt-6.2-sol,gpt-6.10-sol,gpt-6.1-terra,gpt-5.12-terra" } });
    await broker.until(() => broker.modelConfigs.length > 0);
    const expected = [{ role: "sol", model: "gpt-6.10-sol", effort: "medium" },
      { role: "terra", model: "gpt-6.1-terra", effort: "high" }];
    expect(broker.modelConfigs[0].body.subagents).toEqual(expected);
    broker.assign("B", "catalog-update", "quick new-catalog");
    await broker.call("finish_task", call => call.body.id === "catalog-update");
    await broker.until(() => broker.modelConfigs.some(post =>
      Array.isArray(post.body.subagents) && post.body.subagents.some(agent => agent.model === "gpt-6.11-sol")));
    broker.assign("B", "next", "quick");
    await broker.call("finish_task", call => call.body.id === "next");
    expect(requests("thread/start").map(call => call.params.config.features.multi_agent_v2)).toEqual([true, true]);
    expect(requests("agent/config").map(call => call.params)).toEqual([
      { role: "sol", toml: 'model = "gpt-6.10-sol"\nmodel_reasoning_effort = "medium"\n' },
      { role: "terra", toml: 'model = "gpt-6.1-terra"\nmodel_reasoning_effort = "high"\n' },
      { role: "sol", toml: 'model = "gpt-6.11-sol"\nmodel_reasoning_effort = "medium"\n' },
      { role: "terra", toml: 'model = "gpt-6.1-terra"\nmodel_reasoning_effort = "high"\n' },
    ]);
    expect(requests("turn/start").map(call => call.params.model)).toEqual(["base-model", "base-model"]);
  }, 30000);

  test("omits an absent subagent family instead of selecting a different model", async () => {
    const { broker, requests, start } = setup();
    start(30, { env: { FAKE_CODEX_SUBAGENTS: "gpt-6.2-sol,gpt-6.3-sol" } });
    await broker.until(() => broker.modelConfigs.length > 0);
    expect(broker.modelConfigs[0].body.subagents).toEqual([{ role: "sol", model: "gpt-6.3-sol", effort: "medium" }]);
    broker.assign("B", "one-role", "quick");
    await broker.call("finish_task");
    expect(Object.keys(requests("thread/start")[0].params.config.agents)).toEqual(["sol"]);
  }, 30000);
});

describe("Goal 12: per-ticket model tiers", () => {
  const ready = (broker: FakeBroker) => broker.until(() => broker.modelConfigs.length > 0, 7000, "the initial model report");
  const choice = (entry: Logged) => ({ model: entry.params.model, effort: entry.params.effort });

  test("a claim's run picks the ticket's model and effort; chat and the default stay; finish reports what ran", async () => {
    const { broker, requests, start, until } = setup();
    start(30, { env: { FAKE_CODEX_SUBAGENTS: "gpt-5.9-sol,gpt-5.10-sol" } });
    await ready(broker);
    broker.assign("B", "t1", "quick", { model: "sol-latest", effort: "high", tier: "L", source: "tier" });
    const first = await broker.call("finish_task", call => call.body.id === "t1");
    expect(first.body).toEqual({ id: "t1", status: "done", result: "Done t1", model: "gpt-5.10-sol", effort: "high" });
    expect(choice(requests("turn/start")[0])).toEqual({ model: "gpt-5.10-sol", effort: "high" });
    expect(broker.calls.find(call => call.tool === "claim_task")!.headers["x-ticket-capabilities"].split(", "))
      .toEqual(["usage-refresh", "model-config", "ticket-model", "ask-master"]);

    // Codex never runs xhigh or max: the model's default effort instead.
    broker.assign("B", "t2", "quick", { model: "sol-latest", effort: "xhigh", tier: null, source: "explicit" });
    const second = await broker.call("finish_task", call => call.body.id === "t2");
    expect(second.body).toMatchObject({ model: "gpt-5.10-sol", effort: "medium" });
    expect(choice(requests("turn/start")[1])).toEqual({ model: "gpt-5.10-sol", effort: "medium" });

    // Chat turns keep the worker default; so does an older broker's claim without a run.
    broker.message("B", "quick chat");
    await broker.call("reply");
    expect(choice(requests("turn/start")[2])).toEqual({ model: "base-model", effort: "low" });
    broker.assign("B", "t3", "quick");
    const third = await broker.call("finish_task", call => call.body.id === "t3");
    expect(third.body).toEqual({ id: "t3", status: "done", result: "Done t3", model: "base-model", effort: "low" });
    expect(choice(requests("turn/start")[3])).toEqual({ model: "base-model", effort: "low" });
    await until(() => requests("turn/start").length === 4, "four turns");
    for (const report of broker.modelConfigs) expect(report.body.current).toEqual({ model: "base", effort: "low" });
  }, 30000);

  test("a run model the catalog lacks is ignored; the run's effort still applies to the default model", async () => {
    const { broker, requests, start } = setup();
    start();
    await ready(broker);
    broker.assign("B", "t1", "quick", { model: "sol-latest", effort: "high", tier: "L", source: "tier" });
    const finished = await broker.call("finish_task");
    expect(finished.body).toMatchObject({ model: "base-model", effort: "high" });
    expect(choice(requests("turn/start")[0])).toEqual({ model: "base-model", effort: "high" });
  }, 30000);
});
