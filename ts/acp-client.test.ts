// The ACP client against the fake Gemini agent (ts/testing/fake-acp.ts) over real stdio.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpConnection, AcpError, AcpExited, AcpTimeout, METHOD_NOT_FOUND } from "./acp-client";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

function setup(env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ticket-acp-"));
  const agent = join(dir, "fake-gemini");
  writeFileSync(agent, `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "testing", "fake-acp.ts")}" "$@"\n`);
  chmodSync(agent, 0o700);
  const log = join(dir, "acp.log");
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const requests = (method?: string): any[] => existsSync(log)
    ? readFileSync(log, "utf8").split("\n").flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } })
      .filter(e => !method || e.method === method) : [];
  const notifications: { method: string; params: any }[] = [];
  const asked: { method: string; params: any }[] = [];
  function spawn(onRequest?: (method: string, params: any) => unknown) {
    // YOLO, as the Gemini profile starts it: tool calls need no permission round trip here.
    const conn = AcpConnection.spawn(agent, ["--acp", "--approval-mode", "yolo"], {
      cwd: dir, env: { PATH: process.env.PATH, HOME: process.env.HOME, FAKE_ACP_LOG: log, ...env },
      onNotification: (method, params) => notifications.push({ method, params }),
      onRequest: onRequest && ((method, params) => { asked.push({ method, params }); return onRequest(method, params); }),
    });
    cleanup.push(() => conn.close(1000));
    return conn;
  }
  return { dir, log, requests, notifications, asked, spawn };
}

describe("ACP client", () => {
  test("initialize, session/new, a prompt with its updates, then session/load in a new process", async () => {
    const { dir, spawn, notifications, requests } = setup();
    const conn = spawn();
    const init: any = await conn.request("initialize", { protocolVersion: 1, clientCapabilities: {} }, 5000);
    expect(init).toMatchObject({ protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: "gemini-cli" } });
    const created: any = await conn.request("session/new", { cwd: dir, mcpServers: [] }, 5000);
    expect(created.sessionId).toMatch(/^sess-\d+-1$/);
    expect(created.models).toEqual({ currentModelId: "auto", availableModels: expect.arrayContaining([{ modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }]) });
    const answer: any = await conn.request("session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "Ticket t1\n\nquick" }] });
    expect(answer).toMatchObject({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } });
    const chunks = notifications.filter(n => n.params.update.sessionUpdate === "agent_message_chunk").map(n => n.params.update.content.text);
    expect(chunks).toEqual(["Working", "Done t1 with auto"]);
    expect(notifications.every(n => n.method === "session/update" && n.params.sessionId === created.sessionId)).toBe(true);
    await conn.close();
    expect(conn.alive).toBe(false);

    const again = spawn();
    await again.request("initialize", { protocolVersion: 1 }, 5000);
    const loaded: any = await again.request("session/load", { sessionId: created.sessionId, cwd: dir, mcpServers: [] }, 5000);
    expect(loaded.models.currentModelId).toBe("auto");
    expect(requests("session/load")).toHaveLength(1);
    await expect(again.request("session/load", { sessionId: "nope", cwd: dir, mcpServers: [] }, 5000)).rejects.toBeInstanceOf(AcpError);
  }, 20000);

  test("answers the agent's session/request_permission through onRequest", async () => {
    const { dir, spawn, asked, requests } = setup();
    const conn = spawn(() => ({ outcome: { outcome: "selected", optionId: "once" } }));
    await conn.request("initialize", { protocolVersion: 1 }, 5000);
    const { sessionId }: any = await conn.request("session/new", { cwd: dir, mcpServers: [] }, 5000);
    await conn.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "permission" }] });
    expect(asked.map(a => a.method)).toEqual(["session/request_permission"]);
    expect(requests("response")[0].params).toEqual({ outcome: { outcome: "selected", optionId: "once" } });
  }, 20000);

  test("an agent request without a handler gets method not found", async () => {
    const { dir, spawn, requests } = setup();
    const conn = spawn();
    await conn.request("initialize", { protocolVersion: 1 }, 5000);
    const { sessionId }: any = await conn.request("session/new", { cwd: dir, mcpServers: [] }, 5000);
    await conn.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "permission" }] });
    // The fake reads the error answer as "no selection".
    expect(requests("response")[0].params).toMatchObject({ code: METHOD_NOT_FOUND });
  }, 20000);

  test("error answers keep their code; timeouts and the agent's exit reject pending calls", async () => {
    const { dir, spawn } = setup();
    const conn = spawn();
    await conn.request("initialize", { protocolVersion: 1 }, 5000);
    const { sessionId }: any = await conn.request("session/new", { cwd: dir, mcpServers: [] }, 5000);
    const quota: any = await conn.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "quota" }] }).catch(e => e);
    expect(quota).toBeInstanceOf(AcpError);
    expect(quota.code).toBe(429);
    expect(quota.message).toContain("RESOURCE_EXHAUSTED");
    expect((await conn.request("nope/method", {}).catch((e: any) => e) as any).code).toBe(METHOD_NOT_FOUND);
    expect(await conn.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "never" }] }, 200).catch(e => e)).toBeInstanceOf(AcpTimeout);
    const pending = conn.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "die" }] }).catch(e => e);
    expect(await pending).toBeInstanceOf(AcpExited);
    expect((await conn.exited).message).toBe("ACP agent exited (exit code 3)");
    expect(await conn.request("initialize", {}).catch(e => e)).toBeInstanceOf(AcpExited);
  }, 20000);

  test("a cancel notification ends a held prompt with stopReason cancelled", async () => {
    const { dir, spawn, requests } = setup();
    const conn = spawn();
    await conn.request("initialize", { protocolVersion: 1 }, 5000);
    const { sessionId }: any = await conn.request("session/new", { cwd: dir, mcpServers: [] }, 5000);
    const held = conn.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hold" }] });
    await Bun.sleep(200);
    conn.notify("session/cancel", { sessionId });
    expect(await held).toEqual({ stopReason: "cancelled" });
    expect(requests("session/cancel")).toEqual([expect.objectContaining({ params: { sessionId } })]);
  }, 20000);

  test("close kills an agent ignoring SIGTERM and reaps its entire process group (no orphans)", async () => {
    const { spawn, requests } = setup({ FAKE_ACP_IGNORE_SIGTERM: "1", FAKE_ACP_SPAWN_GRANDCHILD: "1" });
    const conn = spawn();
    await conn.request("initialize", { protocolVersion: 1 }, 5000);
    const agentPid = conn.pid!;
    const grandchildPid = requests("grandchild")[0]?.params?.childPid as number;
    expect(agentPid).toBeGreaterThan(0);
    expect(grandchildPid).toBeGreaterThan(0);
    const alive = (pid: number) => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    };
    expect(alive(agentPid)).toBe(true);
    expect(alive(grandchildPid)).toBe(true);
    await conn.close(300);
    expect(conn.alive).toBe(false);
    // Give the kernel a moment to finish reaping the grandchild after SIGKILL.
    for (let i = 0; i < 40 && (alive(agentPid) || alive(grandchildPid)); i++) await Bun.sleep(25);
    expect(alive(agentPid)).toBe(false);
    expect(alive(grandchildPid)).toBe(false);
  }, 20000);
});
