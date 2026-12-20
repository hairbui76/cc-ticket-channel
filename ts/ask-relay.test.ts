// The relay's tool results as the agent's MCP client receives them. Claude Code shows the model a result's
// structuredContent instead of its text when both are present, so every result must carry its full text in content
// and have no structuredContent (Goal 13: a Claude session saw only {"question_id":"3","answered":true}).
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AskBridge, AskCore, toolRequest } from "./ask-bridge";
import { RequestError } from "./auth";
import { handleMessage } from "./ask-relay";

const NONCE = "n".repeat(32);
const servers: Server[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A stand-in ask bridge that answers every request line with `reply`. */
async function standIn(reply: Record<string, unknown>): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "relay-"));
  dirs.push(dir);
  const socket = join(dir, "s");
  const server = createServer(connection => {
    let buffer = "";
    connection.on("data", chunk => {
      buffer += chunk.toString();
      if (buffer.includes("\n")) connection.end(JSON.stringify(reply) + "\n");
    });
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(socket, resolve));
  return socket;
}

async function callTool(socket: string | null, name: string, args: Record<string, unknown>): Promise<any> {
  const response: any = await handleMessage(socket ? { socket, nonce: NONCE } : null,
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  return response.result;
}

describe("tool results carry the full text in content and no structuredContent", () => {
  const answered = "Answer from the coordinator that owns this ticket (question 3):\nok";
  const noAnswer = "No answer yet from the coordinator that owns this ticket (question 4). Proceed conservatively: take the reversible, in-scope option.";

  test("ask_master answered", async () => {
    const socket = await standIn({ ok: true, answered: true, question_id: "3", text: answered });
    const result = await callTool(socket, "ask_master", { question: "which branch?" });
    expect(result).toEqual({ content: [{ type: "text", text: answered }] });
  });

  test("ask_master and check_answer without an answer (timeout, unavailable, session stop)", async () => {
    const socket = await standIn({ ok: true, answered: false, question_id: "4", text: noAnswer });
    expect(await callTool(socket, "ask_master", { question: "q", wait_seconds: 1 })).toEqual({ content: [{ type: "text", text: noAnswer }] });
    expect(await callTool(socket, "check_answer", { question_id: 4 })).toEqual({ content: [{ type: "text", text: noAnswer }] });
  });

  test("check_answer answered", async () => {
    const socket = await standIn({ ok: true, answered: true, question_id: "3", text: answered });
    expect(await callTool(socket, "check_answer", { question_id: "3" })).toEqual({ content: [{ type: "text", text: answered }] });
  });

  test("errors: a bridge refusal, an unreachable bridge, no bridge", async () => {
    const refused = await standIn({ ok: false, error: "could not ask the coordinator that owns this ticket: the ticket is not running" });
    expect(await callTool(refused, "ask_master", { question: "q" }))
      .toEqual({ content: [{ type: "text", text: "could not ask the coordinator that owns this ticket: the ticket is not running" }], isError: true });
    const unreachable = await callTool(join(tmpdir(), "no-such-relay-socket"), "check_answer", { question_id: 1 });
    expect(unreachable.isError).toBe(true);
    expect(unreachable.structuredContent).toBeUndefined();
    expect(unreachable.content[0].text).toStartWith("the ask bridge is unreachable");
    expect(await callTool(null, "ask_master", { question: "q" })).toEqual({ isError: true,
      content: [{ type: "text", text: "ask_master is not available in this session (no ask bridge is configured)." }] });
  });

  test("tools/list declares no outputSchema", async () => {
    const list: any = await handleMessage(null, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    for (const tool of list.result.tools) expect(tool.outputSchema).toBeUndefined();
  });
});

describe("search_tickets (token-diet td-4): relay -> bridge wire format", () => {
  test("listed and callable only with the search option; forwarded as op search; the bridge asks with query and limit", async () => {
    const list = async (search: boolean) => ((await handleMessage(null, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { search })) as any)
      .result.tools.map((t: any) => t.name);
    expect(await list(false)).not.toContain("search_tickets");
    expect(await list(true)).toContain("search_tickets");
    const refused: any = await handleMessage(null, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_tickets", arguments: {} } });
    expect(refused.error.code).toBe(-32602);
    expect(toolRequest("search_tickets", { query: "abc", limit: 3, toolSummary: "x" })).toEqual({ op: "search", query: "abc", limit: 3 });

    const calls: unknown[] = [];
    const core = new AskCore({ ask: async () => ({ question_id: 1, answer: null }), check: async () => ({ question_id: 1, answer: null }),
      searchTickets: async args => { calls.push(args); return { tickets: [{ id: "t1", snippet: "found it" }] }; } });
    expect(await core.handle({ op: "search", query: "abc" })).toEqual({ ok: false, error: "no ticket is running in this session" });
    core.startJob({ ticketId: "t9", timeoutSeconds: 600 });
    const reply = await core.handle({ op: "search", query: "abc", limit: 3 });
    expect(calls).toEqual([{ query: "abc", limit: 3 }]);
    expect(reply).toMatchObject({ ok: true });
    expect((reply as any).text).toContain('"snippet": "found it"');
    expect(await new AskCore({ ask: async () => ({ question_id: 1, answer: null }), check: async () => ({ question_id: 1, answer: null }) })
      .handle({ op: "search", query: "abc" })).toEqual({ ok: false, error: "search_tickets is not available in this session" });
  });
});

describe("search_tickets (th-1): relay -> real AskBridge over its Unix socket", () => {
  test("the bridge refuses a bad query or limit without a broker call and passes the broker's 4xx text through", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-th1-"));
    dirs.push(dir);
    const calls: unknown[] = [];
    let reply: () => Promise<{ tickets: unknown[] }> = async () => ({ tickets: [{ id: "old-1", snippet: "found it" }] });
    const bridge = new AskBridge({ stateDir: dir, session: "th1", ask: async () => ({ question_id: 1, answer: null }),
      check: async () => ({ question_id: 1, answer: null }), searchTickets: args => { calls.push(args); return reply(); } });
    await bridge.listen();
    try {
      bridge.startJob({ ticketId: "t1", timeoutSeconds: 600 });
      const link = { socket: bridge.socketPath, nonce: bridge.nonce };
      const call = async (args: Record<string, unknown>) => ((await handleMessage(link, { jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "search_tickets", arguments: args } }, { search: true })) as any).result;
      const ok = await call({ query: "needle", limit: 3 });
      expect(ok.isError).toBeFalsy();
      expect(ok.content[0].text).toContain('"snippet": "found it"');
      // Code points, as the schema counts them: one astral character is too short, two are enough.
      for (const args of [{ query: "😀" }, { query: "a\u0000b" }, { query: "ab", limit: 1.5 }, { query: "ab", limit: 0 }, { query: "ab", limit: "3" }]) {
        expect((await call(args)).isError).toBe(true);
      }
      expect(calls).toEqual([{ query: "needle", limit: 3 }]);
      expect((await call({ query: "😀😀" })).isError).toBeFalsy();
      reply = async () => { throw new RequestError(400, "Expected query: 2..200 characters"); };
      const refused = await call({ query: "abc" });
      expect([refused.isError, refused.content[0].text]).toEqual([true, "search_tickets refused (400): Expected query: 2..200 characters"]);
    } finally { await bridge.close(); }
  });
});
