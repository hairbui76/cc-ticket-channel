// CodexSession against the fake App Server: Goal 12 dynamic tools (ask_master) with the MCP fallback, and the
// per-ticket model selection from a claim's run.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOOLS } from "./ask-relay";
import { appServerArgv, CodexSession, parseCodexAutoCompact, ticketRunSelection, type ModelCatalog, type SessionTools } from "./codex-app-server";
import { DEFAULT_BWRAP, DEFAULT_SETPRIV, PDEATHSIG_OPTIONS, PIDNS_OPTIONS } from "./session-pidns";

/** The complete lines of a log a fake may be in the middle of appending to (seen on a busy machine). */
const completeLines = (text: string) => text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean);

type Logged = { pid: number; method: string; params: Record<string, any> };
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

const entry = (id: string, efforts: string[], defaultEffort: string | null, isDefault = false, slug = id) =>
  ({ slug, isDefault, defaultEffort, option: { id, label: id, efforts, default_effort: defaultEffort } });
const catalog: ModelCatalog = {
  configured: { model: "base-model", effort: "low" },
  models: [
    entry("base", ["low", "medium", "high", "xhigh"], "medium", true, "base-model"),
    entry("gpt-5.9-sol", ["low", "medium", "high", "xhigh"], "medium"),
    entry("gpt-5.10-sol", ["low", "medium", "high", "xhigh"], "medium"),
    entry("gpt-6-terra", ["medium", "high"], "high"),
    entry("plain", [], null),
  ],
};
const none = { model: null, effort: null };

describe("ticketRunSelection", () => {
  test("an older broker's claim (no run) and a run of nulls keep the worker default", () => {
    for (const run of [undefined, null, {}, { model: null, effort: null, tier: "S", source: "default" }]) {
      expect(ticketRunSelection(run, catalog, { model: "gpt-6-terra", effort: "medium" }))
        .toEqual({ selection: { model: "gpt-6-terra", effort: "medium" }, ignored: [], override: false });
    }
  });

  test("sol-latest is the newest gpt-N-sol in the catalog, with the run's effort", () => {
    expect(ticketRunSelection({ model: "sol-latest", effort: "high", tier: "L", source: "tier" }, catalog, none))
      .toEqual({ selection: { model: "gpt-5.10-sol", effort: "high" }, ignored: [], override: true });
    expect(ticketRunSelection({ model: "gpt-6-terra", effort: null }, catalog, none).selection).toEqual({ model: "gpt-6-terra", effort: null });
  });

  test("xhigh and max run when the ticket asks for them and its model offers them, else the model's default effort", () => {
    expect(ticketRunSelection({ model: "sol-latest", effort: "xhigh" }, catalog, none))
      .toEqual({ selection: { model: "gpt-5.10-sol", effort: "xhigh" }, ignored: [], override: true });
    expect(ticketRunSelection({ model: null, effort: "max" }, catalog, none))
      .toEqual({ selection: { model: null, effort: "medium" }, ignored: ["effort"], override: true });
    // The worker default's xhigh does not carry over to a ticket's own model either.
    expect(ticketRunSelection({ model: "gpt-6-terra" }, catalog, { model: "base", effort: "xhigh" }).selection)
      .toEqual({ model: "gpt-6-terra", effort: "high" });
    // An effort the model does not offer is clamped the same way.
    expect(ticketRunSelection({ model: "gpt-6-terra", effort: "low" }, catalog, none).selection).toEqual({ model: "gpt-6-terra", effort: "high" });
  });

  test("a model the catalog lacks is ignored; without a catalog nothing is applied", () => {
    expect(ticketRunSelection({ model: "terra-latest-x", effort: "high" }, catalog, { model: "base", effort: "low" }))
      .toEqual({ selection: { model: "base", effort: "high" }, ignored: ["model"], override: true });
    expect(ticketRunSelection({ model: "sol-latest", effort: "high" }, undefined, none))
      .toEqual({ selection: none, ignored: ["model", "effort"], override: false });
  });
});

function fakeCodex(env: Record<string, string> = {}, source?: string) {
  const dir = mkdtempSync(join(tmpdir(), "ticket-codex-session-"));
  const log = join(dir, "codex.log");
  const codex = join(dir, "fake-codex");
  const exports = Object.entries({ FAKE_CODEX_LOG: log, ...env }).map(([name, value]) => `${name}=${JSON.stringify(value)}`).join(" ");
  const script = source === undefined ? join(import.meta.dir, "testing", "fake-codex.ts") : join(dir, "fake-codex.ts");
  if (source !== undefined) writeFileSync(script, source);
  writeFileSync(codex, `#!/bin/sh\nexport ${exports}\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(codex, 0o700);
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const requests = (method?: string): Logged[] => existsSync(log)
    ? completeLines(readFileSync(log, "utf8")).map(line => JSON.parse(line)).filter(item => !method || item.method === method)
    : [];
  const until = async (test: () => boolean, what: string) => {
    const deadline = performance.now() + 10_000;
    while (!test()) {
      if (performance.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
      await Bun.sleep(20);
    }
  };
  return { dir, codex, requests, until };
}

async function session(env: Record<string, string> = {}, tools?: Partial<SessionTools>) {
  const fake = fakeCodex(env);
  const calls: { tool: string; args: Record<string, unknown>; context: unknown }[] = [];
  const logs: string[] = [];
  const full: SessionTools = {
    specs: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    call: async (tool, args, context) => {
      calls.push({ tool, args, context });
      return { success: true, text: `stub answer to ${tool}` };
    },
    ...tools,
  };
  const codex = await CodexSession.start({ command: fake.codex, cwd: fake.dir, threadFile: join(fake.dir, "thread"),
    log: line => logs.push(line), tools: full });
  cleanup.push(() => codex.close());
  return { ...fake, codex, calls, logs };
}

test("reports the persistent ticket thread before sending the production-shaped turn", async () => {
  const { codex, dir, requests } = await session();
  let recorded = "";
  await codex.startTurn("normal", "quick", dir, undefined, undefined, {
    onThread: async thread => {
      expect(requests("thread/start")[0].params.ephemeral).toBe(false);
      expect(requests("turn/start")).toEqual([]);
      recorded = thread;
    },
  });
  expect(requests("turn/start")[0].params).toMatchObject({
    threadId: recorded, cwd: dir, input: [{ type: "text", text: "Ticket normal\n\nquick", text_elements: [] }],
  });
  expect((await codex.finishTurn(10)).result).toBe("Done normal");
  expect(requests("thread/unsubscribe").map(entry => entry.params.threadId)).toEqual([recorded]);
}, 20000);

test("thread/start config carries model_auto_compact_token_limit (token-diet, Codex 0.177 key)", async () => {
  const { codex, dir, requests } = await session();
  await codex.startTurn("normal", "quick", dir);
  expect(requests("thread/start")[0].params.config.model_auto_compact_token_limit).toBe(150000);
  expect(parseCodexAutoCompact(undefined)).toBe(150000);
  expect(parseCodexAutoCompact("250000")).toBe(250000);
  for (const bad of ["99999", "1000001", "1.5e5", " 150000", "-150000"]) expect(() => parseCodexAutoCompact(bad)).toThrow(/TICKET_CODEX_AUTOCOMPACT/);
});

describe("final answer classification", () => {
  test.each([
    { name: "NUL before BLOCKED", answer: "\0BLOCKED: x", status: "failed" },
    { name: "NUL and whitespace before BLOCKED", answer: "\n\0 BLOCKED: x", status: "failed" },
    { name: "NUL and whitespace only", answer: " \0\n", status: "failed", empty: true },
    { name: "NUL after a normal answer", answer: "ok\0", status: "done" },
    { name: "plain BLOCKED", answer: " \nBLOCKED: x", status: "failed" },
    { name: "plain normal answer", answer: "ok", status: "done" },
    { name: "lone surrogate and NUL before BLOCKED", answer: "\uD800\0BLOCKED: x", status: "done" },
  ])("classifies $name as $status", async ({ answer, status, empty }) => {
    const fake = fakeCodex({}, `
      import { createInterface } from "node:readline";

      const send = message => process.stdout.write(JSON.stringify(message) + "\\n");
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method } = JSON.parse(line);
        if (id === undefined) continue;
        if (method === "thread/start") {
          send({ id, result: { thread: { id: "test-thread" } } });
        } else if (method === "turn/start") {
          send({ id, result: { turn: { id: "test-turn", status: "inProgress", items: [] } } });
          send({ method: "item/completed", params: { threadId: "test-thread", turnId: "test-turn",
            item: { type: "agentMessage", phase: "final_answer", text: ${JSON.stringify(answer)} } } });
          send({ method: "turn/completed", params: { threadId: "test-thread",
            turn: { id: "test-turn", status: "completed", items: [], error: null } } });
        } else {
          send({ id, result: {} });
        }
      }
    `);
    const codex = await CodexSession.start({ command: fake.codex, cwd: fake.dir, threadFile: join(fake.dir, "thread") });
    cleanup.push(() => codex.close());
    await codex.startTurn("classification", "quick", fake.dir);
    expect(await codex.finishTurn(10)).toMatchObject({
      status, completed: true,
      result: empty ? "Codex completed turn test-turn in thread test-thread without a final response." : answer,
    });
  }, 20000);
});

describe("ask_master as App Server dynamic tools", () => {
  test("initializes with experimentalApi and registers ask_master and check_answer on thread/start", async () => {
    const { codex, dir, requests } = await session();
    expect(codex.askPath).toBe("dynamicTools");
    expect(requests("initialize")[0].params).toEqual({ clientInfo: { name: "ticket-channel", version: "0.2.0" },
      capabilities: { experimentalApi: true } });
    await codex.startTurn("t1", "quick", dir);
    await codex.finishTurn(10);
    const [start] = requests("thread/start");
    expect(start.params.dynamicTools.map((tool: any) => tool.name)).toEqual(["ask_master", "check_answer"]);
    expect(start.params.dynamicTools[0]).toEqual({ name: "ask_master", description: TOOLS[0].description, inputSchema: TOOLS[0].inputSchema });
    // The Codex path has no question limit of its own: the shared AskDesk's 2000 characters (ts/ask-bridge.ts), as the spec says.
    expect(start.params.dynamicTools[0].inputSchema.properties.question.maxLength).toBe(2000);
    expect(start.params.config.mcp_servers).toBeUndefined();
  }, 20000);

  test("answers item/tool/call with success and inputText content; unknown tools fail; other requests get -32601", async () => {
    const { codex, dir, requests, calls } = await session();
    await codex.startTurn("t1", "ask:30", dir);
    const outcome = await codex.finishTurn(10);
    expect(outcome.result).toBe("Tool said: stub answer to ask_master");
    expect(calls).toEqual([{ tool: "ask_master", args: { question: "Which database?", wait_seconds: 30, unknown_argument: "ignored" },
      context: { threadId: codex.threadId || expect.any(String), turnId: expect.stringMatching(/^turn-1-/),
        ticketId: "t1", callId: "call-1" } }]);
    expect(requests("client/response")[0].params.result).toEqual({ success: true,
      contentItems: [{ type: "inputText", text: "stub answer to ask_master" }] });

    await codex.startTurn("t2", "toolcall:shell", dir);
    expect((await codex.finishTurn(10)).result).toBe("Tool said: Unknown tool: shell");
    expect(requests("client/response")[1].params.result.success).toBe(false);
    expect(calls).toHaveLength(1);

    await codex.startTurn("t3", "approval", dir);
    await codex.finishTurn(10);
    expect(requests("client/response")[2].params.error.code).toBe(-32601);
  }, 20000);

  test("routes a tool request received before turn/start answers to the validated new turn", async () => {
    const { codex, dir, calls } = await session();
    const turnId = await codex.startTurn("early", "ask earlytool", dir);
    expect((await codex.finishTurn(10)).result).toBe("Tool said: stub answer to ask_master");
    expect(calls.map(call => call.context)).toEqual([
      { threadId: expect.any(String), turnId, ticketId: "early", callId: "call-1" },
    ]);
  }, 20000);

  test("an item/tool/call that carries a namespace (codex-cli 0.173.0) is answered as without one; the namespace is ignored", async () => {
    const { codex, dir, requests, calls } = await session();
    await codex.startTurn("t1", "ask:30 namespace", dir);
    expect((await codex.finishTurn(10)).result).toBe("Tool said: stub answer to ask_master");
    await codex.startTurn("t2", "ask namespace:null", dir);
    expect((await codex.finishTurn(10)).result).toBe("Tool said: stub answer to ask_master");
    const turn = expect.stringMatching(/^turn-/);
    expect(calls).toEqual([
      { tool: "ask_master", args: { question: "Which database?", wait_seconds: 30, unknown_argument: "ignored" },
        context: { threadId: codex.threadId || expect.any(String), turnId: turn, ticketId: "t1", callId: "call-1" } },
      { tool: "ask_master", args: { question: "Which database?", unknown_argument: "ignored" },
        context: { threadId: codex.threadId || expect.any(String), turnId: turn, ticketId: "t2", callId: "call-1" } },
    ]);
    expect(requests("client/response").map(item => item.params.result)).toEqual([0, 1].map(() => ({ success: true,
      contentItems: [{ type: "inputText", text: "stub answer to ask_master" }] })));
  }, 20000);

  test("a handler that throws gives success false", async () => {
    const { codex, dir } = await session({}, { call: async () => { throw new Error("boom"); } });
    await codex.startTurn("t1", "ask", dir);
    expect((await codex.finishTurn(10)).result).toBe("Tool said: ask_master failed: boom");
  }, 20000);

  for (const refuse of ["experimental", "dynamicTools"]) {
    test(`falls back to the ask-relay MCP server when the App Server refuses ${refuse}`, async () => {
      const server = { command: "/usr/bin/bun", args: ["/opt/ask-relay.ts"], env: { TICKET_ASK_SOCKET: "/tmp/s", TICKET_ASK_NONCE: "ab" } };
      const { codex, dir, requests, logs } = await session({ FAKE_CODEX_REFUSE: refuse }, { fallback: async () => server });
      await codex.startTurn("t1", "quick", dir);
      await codex.finishTurn(10);
      expect(codex.askPath).toBe("mcp");
      const started = requests("thread/start");
      expect(started.at(-1)!.params.dynamicTools).toBeUndefined();
      expect(started.at(-1)!.params.config.mcp_servers).toEqual({ ticket: server });
      expect(logs.some(line => line.includes("ask-relay MCP server"))).toBe(true);
      if (refuse === "experimental") {
        expect(requests("initialize").map(item => item.params.capabilities)).toEqual([{ experimentalApi: true }, undefined]);
        expect(started).toHaveLength(1);
      } else {
        expect(started).toHaveLength(2);
        expect(started[0].params.dynamicTools).toHaveLength(2);
      }
    }, 20000);
  }

  test("without a fallback a refused experimental API leaves threads without ask_master", async () => {
    const { codex, dir, requests } = await session({ FAKE_CODEX_REFUSE: "experimental" }, { fallback: undefined });
    await codex.startTurn("t1", "toolcall:ask_master", dir);
    await codex.finishTurn(10);
    expect(codex.askPath).toBe("none");
    expect(requests("thread/start")[0].params.dynamicTools).toBeUndefined();
    expect(requests("client/response")[0].params.error.code).toBe(-32601);
  }, 20000);

  test("a session without tools initializes as before", async () => {
    const fake = fakeCodex();
    const codex = await CodexSession.start({ command: fake.codex, cwd: fake.dir, threadFile: join(fake.dir, "thread") });
    cleanup.push(() => codex.close());
    expect(codex.askPath).toBe("none");
    expect(fake.requests("initialize")[0].params).toEqual({ clientInfo: { name: "ticket-channel", version: "0.2.0" } });
  }, 20000);

  test("the turn's outcome names the model and effort it ran with", async () => {
    const { codex, dir } = await session();
    await codex.startTurn("t1", "quick", dir, { model: "alternate-model", effort: "high" });
    expect((await codex.finishTurn(10)).ran).toEqual({ model: "alternate-model", effort: "high" });
    await codex.startTurn("t2", "quick", dir);
    expect((await codex.finishTurn(10)).ran).toEqual({ model: "base-model", effort: "low" });
  }, 20000);
});

describe("Goal 14: the App Server argv", () => {
  const agent = ["/opt/codex", "app-server", "--listen", "stdio://"];
  test("contained by default and when on: setpriv --pdeathsig outside the bwrap pid-namespace wrapper", () => {
    for (const options of [{ command: "/opt/codex" }, { command: "/opt/codex", containment: { enabled: true as const } }]) {
      expect(appServerArgv(options)).toEqual([DEFAULT_SETPRIV, ...PDEATHSIG_OPTIONS, "--", DEFAULT_BWRAP, ...PIDNS_OPTIONS, "--", ...agent]);
    }
    expect(appServerArgv({ command: "/opt/codex", bwrap: "/x/bwrap" })).toEqual([DEFAULT_SETPRIV, ...PDEATHSIG_OPTIONS, "--", "/x/bwrap", ...PIDNS_OPTIONS, "--", ...agent]);
  });

  test.skipIf(process.platform !== "linux")("off: under setpriv --pdeathsig KILL, as before", () => {
    for (const by of ["flag", "env"] as const) {
      expect(appServerArgv({ command: "/opt/codex", containment: { enabled: false, by } }))
        .toEqual([Bun.which("setpriv")!, "--pdeathsig", "KILL", "--", ...agent]);
    }
  });

  test("a wrapper that cannot be spawned fails the start; nothing runs uncontained", async () => {
    const { codex, dir, requests } = fakeCodex();
    const logs: string[] = [];
    await expect(CodexSession.start({ command: codex, cwd: dir, threadFile: join(dir, "thread"), log: line => logs.push(line),
      bwrap: join(dir, "no-bwrap") })).rejects.toThrow("Codex App Server exited");
    expect(requests()).toEqual([]);
  });
});
