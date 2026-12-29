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
import { waitFor } from "./testing";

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
  function notification() {
    return waitFor(() => notifications.shift(), "a channel notification", { timeoutMs: 15_000 });
  }
  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {},
    clientInfo: { name: "test", version: "1" } });
  send({ method: "notifications/initialized" });
  if (options.connect !== false) await broker.connected(30000);
  return { broker, init, rpc, tool, notification, stderr: () => stderr };
}

describe("channel.py", () => {
  test.each(["master", "Operations Lead"])("master gets coordinator tools and instructions with label %s", async label => {
    const { init, rpc } = await launch("master", {
      identity: { actor: "master", coordinator: "master", label, role: "coordinator" },
    });
    expect(init.instructions).toStartWith(`You are coordinator ${label}.`);
    expect(init.instructions).toContain("Check each worker's available and reason in list_workers before assign_task");
    expect(init.instructions).toContain("use force only on the operator's explicit instruction");
    const tools = (await rpc("tools/list")).tools as Json[];
    expect(tools.map(entry => entry.name).sort()).toEqual([
      "ack_result", "answer_question", "assign_task", "cancel_task", "ci_status", "get_task", "list_tasks", "list_workers",
      "message_ticket", "reassign_task", "release_lease", "reply", "reset_worker", "search_tickets",
    ]);
    // File leases: assign_task takes paths, release_lease frees a lease, and the instructions state the policy.
    const assign = tools.find(entry => entry.name === "assign_task")!;
    expect(assign.inputSchema.properties.paths).toMatchObject({ type: "array", minItems: 1, maxItems: 50,
      items: { type: "string", minLength: 1, maxLength: 200 } });
    expect(assign.inputSchema.required).toEqual(["id", "worker", "body"]);
    const release = tools.find(entry => entry.name === "release_lease")!;
    expect(release.inputSchema).toMatchObject({ required: ["id"], properties: { id: { type: "string" } } });
    for (const phrase of ["assign_task paths", "at most 1 ticket waiting", "split the work by files", "wip branches plus a merge ticket",
      "release_lease after merging"]) expect(init.instructions).toContain(phrase);
  }, 60000);

  test("Goal 12 coordinator guidance and tool schemas match ts/mcp.ts (tiers, ask_master)", async () => {
    const mcp = await import("./mcp");
    const remote = Object.fromEntries(mcp.toolsFor("coordinator").map(entry => [entry.name, entry as Json]));
    for (const codeMode of [false, true]) {
      const { init, rpc } = await launch("A", { codeMode });
      // The same guidance, word for word, as the /mcp instructions; every earlier instruction stays.
      for (const text of [mcp.TIER_POLICY, mcp.ASK_MASTER_POLICY, mcp.CONTINUE_POLICY, "assign_task paths", "release_lease after merging",
        "use reassign_task", "cancel_task with a reason", "A result event means get_task", "operator note",
        'Messages with sender "operator"']) expect(init.instructions).toContain(text);
      expect(mcp.instructions("coordinator", { actor: "A", label: "A" })).toContain(mcp.TIER_POLICY);
      expect(mcp.instructions("coordinator", { actor: "A", label: "A" })).toContain(mcp.ASK_MASTER_POLICY);
      expect(mcp.instructions("coordinator", { actor: "A", label: "A" })).toContain(mcp.CONTINUE_POLICY);
      // Owner rule (21/12) branch hygiene: coordinators get the coordinator text only, word for word.
      expect(init.instructions).toContain(mcp.COORDINATOR_BRANCH_POLICY);
      expect(mcp.instructions("coordinator", { actor: "A", label: "A" })).toContain(mcp.COORDINATOR_BRANCH_POLICY);
      expect(init.instructions).not.toContain(mcp.BRANCH_HYGIENE_POLICY);
      expect(mcp.instructions("coordinator", { actor: "A", label: "A" })).not.toContain(mcp.BRANCH_HYGIENE_POLICY);
      expect(init.instructions).not.toContain(mcp.SELF_REVIEW_POLICY);
      expect(init.instructions).not.toContain(mcp.FILES_POLICY);
      expect(init.instructions).not.toContain("read-only for you");
      if (codeMode) {
        expect(init.instructions).toContain("Code Mode is enabled");
        continue;
      }
      const tools = Object.fromEntries(((await rpc("tools/list")).tools as Json[]).map(entry => [entry.name, entry]));
      // tier, model and effort and answer_question's schema are the same as /mcp's; set_worker_model is admin only (no tool).
      for (const field of ["tier", "model", "effort", "continue_of", "depends_on", "goal", "size", "repo"]) { // g15: continue_of; g28: goal, size; repo leases
        expect(tools.assign_task.inputSchema.properties[field]).toEqual(remote.assign_task.inputSchema.properties[field]);
      }
      expect(tools.set_worker_model).toBeUndefined();
      expect(init.instructions).not.toContain("set_worker_model");
      expect(tools.answer_question.inputSchema).toEqual(remote.answer_question.inputSchema);
      expect(tools.message_ticket.inputSchema).toEqual(remote.message_ticket.inputSchema);
      expect(tools.assign_task.description).toContain("Give a tier on every assignment");
      expect(tools.answer_question.description).toContain("never a secret");
    }
    const worker = await launch("B", { identity: { actor: "B", coordinator: "A", label: "A", role: "worker" } });
    expect(worker.init.instructions).not.toContain(mcp.TIER_POLICY);
    expect(worker.init.instructions).not.toContain("question event");
    // Goal 15: the worker self-review rule (owner rule R2), word for word as /mcp's worker instructions; no continue policy.
    // One source: ts/worker-policy.ts (mcp.ts re-exports it; the headless adapters use it too); channel.py's copy matches it.
    const { BRANCH_HYGIENE_POLICY, COORDINATOR_BRANCH_POLICY, FILES_POLICY, SELF_REVIEW_POLICY } = await import("./worker-policy");
    expect(mcp.SELF_REVIEW_POLICY).toBe(SELF_REVIEW_POLICY);
    expect(mcp.FILES_POLICY).toBe(FILES_POLICY);
    expect(mcp.BRANCH_HYGIENE_POLICY).toBe(BRANCH_HYGIENE_POLICY);
    expect(mcp.COORDINATOR_BRANCH_POLICY).toBe(COORDINATOR_BRANCH_POLICY);
    // Owner rule (21/12) branch hygiene: workers get the worker text, word for word, and never the coordinator one.
    for (const text of [worker.init.instructions, mcp.instructions("worker", { actor: "B", label: "B" })]) {
      expect(text).toContain(BRANCH_HYGIENE_POLICY);
      expect(text).not.toContain(COORDINATOR_BRANCH_POLICY);
    }
    expect(worker.init.instructions).toContain(SELF_REVIEW_POLICY);
    expect(mcp.instructions("worker", { actor: "B", label: "B" })).toContain(SELF_REVIEW_POLICY);
    expect(worker.init.instructions).toContain(FILES_POLICY);
    expect(mcp.instructions("worker", { actor: "B", label: "B" })).toContain(FILES_POLICY);
    expect(worker.init.instructions).not.toContain(mcp.CONTINUE_POLICY);
    const codeWorker = await launch("B", { codeMode: true, identity: { actor: "B", coordinator: "A", label: "A", role: "worker" } });
    expect(codeWorker.init.instructions).toContain(SELF_REVIEW_POLICY);
    expect(codeWorker.init.instructions).toContain(FILES_POLICY);
    expect(codeWorker.init.instructions).toContain(BRANCH_HYGIENE_POLICY);
    expect(codeWorker.init.instructions).not.toContain(COORDINATOR_BRANCH_POLICY);
    expect(codeWorker.init.instructions).not.toContain(mcp.CONTINUE_POLICY);
  }, 60000);

  test.each(["master-codex", "A"])("worker %s sends client and session headers and answers with reply", async actor => {
    const { broker, init, rpc, tool } = await launch(actor, {
      identity: { actor, coordinator: "master", label: "master", role: "worker" },
    });
    expect(init.capabilities.experimental["claude/channel"]).toEqual({});
    expect(init.instructions).toStartWith(`You are worker ${actor}.`);
    expect(init.instructions).toContain('Messages with sender "operator" come from the authenticated human operator');
    expect(init.instructions).toContain("answer with reply");
    const ws = broker.connections[0].headers;
    expect(ws["x-ticket-client"]).toBe("claude-channel");
    expect(ws["x-ticket-session"]).toMatch(uuid);
    expect(ws["x-ticket-actor"]).toBe(actor);

    const tools = (await rpc("tools/list")).tools as Json[];
    expect(tools.map(entry => entry.name).sort()).toEqual(["ci_status", "claim_task", "finish_task", "get_task", "list_tasks", "reply", "search_tickets"]);
    const reply = tools.find(entry => entry.name === "reply")!;
    expect(reply.inputSchema.required).toEqual(["body"]);
    // g15: finish_task's continued and continue_note are the same as /mcp's.
    const remoteFinish = (await import("./mcp")).toolsFor("worker").find(entry => entry.name === "finish_task")! as Json;
    const finishTool = tools.find(entry => entry.name === "finish_task")!;
    for (const field of ["continued", "continue_note"]) {
      expect(finishTool.inputSchema.properties[field]).toEqual(remoteFinish.inputSchema.properties[field]);
    }
    expect(reply.inputSchema.properties.body.maxLength).toBe(12000);

    expect(await tool("reply", { body: "On it", ticket_id: "t1" })).toEqual({ id: 1, at: expect.any(String) });
    const call = await broker.call("reply");
    expect(call.body).toEqual({ body: "On it", ticket_id: "t1" });
    expect(call.headers["x-ticket-client"]).toBe("claude-channel");
    expect(call.headers["x-ticket-session"]).toBe(ws["x-ticket-session"]);
    await tool("list_tasks");
    expect((await broker.call("list_tasks")).headers["x-ticket-session"]).toBe(ws["x-ticket-session"]);
  }, 60000);

  test("operator messages become channel notifications", async () => {
    const { broker, notification } = await launch("B");
    const first = broker.message("B", "Please also run the linter", { ticket_id: "t1" });
    expect(await notification()).toEqual({
      content: 'Operator message about ticket "t1": "Please also run the linter" — answer with the reply tool',
      meta: { event: "message", message_id: String(first), ticket_id: "t1", sender: "operator", note: "false" },
    });
    broker.message("B", "My own reply", { sender: "B" });
    const second = broker.message("B", "Status?");
    expect(await notification()).toEqual({
      content: 'Operator message: "Status?" — answer with the reply tool',
      meta: { event: "message", message_id: String(second), sender: "operator", note: "false" },
    });
    // Ticket events: the ticket ID is quoted like every other broker-supplied value.
    broker.assign("B", "t2", "Review");
    expect(await notification()).toEqual({
      content: 'Ticket "t2": assigned. Use claim_task.',
      meta: { ticket_id: "t2", event: "assigned", worker: "B" },
    });
  }, 60000);

  test("ignores an unknown event kind even with a ticket ID, and logs it once", async () => {
    const { broker, notification, stderr } = await launch("B");
    for (const id of ["t1", "t2"]) broker.push({ kind: "future_kind", id, worker: "B" });
    broker.message("B", "Still listening");
    expect((await notification()).content).toContain("Still listening");
    expect(broker.calls).toEqual([]);
    expect(stderr().match(/ignoring unknown broker event kind 'future_kind'/g)).toHaveLength(1);
  }, 60000);

  test("a 404 from /v1/me falls back to coordinator A, including operator notes", async () => {
    const { broker, init, rpc, notification } = await launch("A");
    expect(init.instructions).toStartWith("You are coordinator A.");
    expect(init.instructions).toContain("operator note");
    const id = broker.message("A", "Operator messaged B on t1: Please also run the linter", { note: true, ticket_id: "t1" });
    const note = await notification();
    expect(note.content).toBe('Operator note: "Operator messaged B on t1: Please also run the linter"');
    expect(note.meta).toEqual({ event: "message", message_id: String(id), ticket_id: "t1", sender: "operator", note: "true" });
    const names = ((await rpc("tools/list")).tools as Json[]).map(entry => entry.name).sort();
    expect(names).toEqual(["ack_result", "answer_question", "assign_task", "cancel_task", "ci_status", "get_task", "list_tasks", "list_workers",
      "message_ticket", "reassign_task", "release_lease", "reply", "reset_worker", "search_tickets"]);
  }, 60000);

  test("an unreachable /v1/me is capped: after the wait the role comes from TICKET_COORDINATOR, logged once", async () => {
    const started = performance.now();
    // The broker answers /v1/me with 503 for the whole wait, as during a deploy.
    const master = await launch("master", { connect: false, env: { TICKET_IDENTITY_WAIT: "1.5", TICKET_COORDINATOR: "master" },
      prepare: broker => { broker.me = { status: 503, json: { error: "starting" } }; } });
    expect(performance.now() - started).toBeLessThan(15000);
    expect(master.init.instructions).toStartWith("You are coordinator master.");
    expect(master.broker.meCalls.length).toBeGreaterThan(1);
    const lines = master.stderr().split("\n").filter(line => line.includes("broker identity unknown"));
    expect(lines).toEqual(["[ticket-channel] broker identity unknown after 1.5s (HTTP 503); assuming coordinator master "
      + "from TICKET_COORDINATOR, so master runs as coordinator"]);
    const names = ((await master.rpc("tools/list")).tools as Json[]).map(entry => entry.name);
    expect(names).toContain("assign_task");
    // Without TICKET_COORDINATOR the default is A, so another actor is a worker.
    const worker = await launch("master", { connect: false, env: { TICKET_IDENTITY_WAIT: "0.5" },
      prepare: broker => { broker.me = { status: 503, json: {} }; } });
    expect(worker.init.instructions).toStartWith("You are worker master.");
    expect(worker.stderr()).toContain("assuming coordinator A from TICKET_COORDINATOR, so master runs as worker");
  }, 60000);

  test("coordinator Code Mode exposes operations in search_tools and sends headers on execute", async () => {
    const { broker, init, tool } = await launch("master", {
      codeMode: true, identity: { actor: "master", coordinator: "master", label: "master", role: "coordinator" },
    });
    expect(init.instructions).toContain('ticket.call("reply"');
    // A substring search: "assign_task" also finds reassign_task.
    expect((await tool("search_tools", { query: "assign_task" })).operations.map((entry: Json) => entry.name))
      .toEqual(["assign_task", "reassign_task"]);
    const found = await tool("search_tools", { query: "reply" });
    expect(found.operations.map((entry: Json) => entry.name)).toEqual(["reply"]);
    expect(found.operations[0].inputSchema.properties.ticket_id).toBeDefined();
    await tool("execute", { code: 'ticket.call("reply", {body: "Done"})' });
    const call = await broker.call("execute");
    expect(call.headers["x-ticket-client"]).toBe("claude-channel");
    expect(call.headers["x-ticket-session"]).toBe(broker.connections[0].headers["x-ticket-session"]);
  }, 60000);
});
