// The ACP client against the fake Gemini agent (ts/testing/fake-acp.ts) over real stdio, uncontained and
// through the real pid-namespace wrapper (ts/session-pidns.ts, Goal 14).
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { accessSync, chmodSync, constants, existsSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpConnection, AcpError, AcpExited, AcpTimeout, METHOD_NOT_FOUND } from "./acp-client";
import { waitFor } from "./testing";
import { type ContainmentSwitch, DEFAULT_BWRAP, DEFAULT_SETPRIV, PDEATHSIG_OPTIONS, pidnsArgv } from "./session-pidns";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

const ON: ContainmentSwitch = { enabled: true };
const OFF: ContainmentSwitch = { enabled: false, by: "flag" };
const hasBwrap = (() => { try { accessSync(DEFAULT_BWRAP, constants.X_OK); return true; } catch { return false; } })();
const ownPidns = readlinkSync("/proc/self/ns/pid");
const alive = (pid: number) => { if (!(pid > 0)) return false; try { process.kill(pid, 0); return true; } catch { return false; } };
/** The host pids of the processes in a pid namespace ([] once it is gone). */
function pidnsMembers(pidns: string): number[] {
  return readdirSync("/proc").filter(name => /^\d+$/.test(name)).filter(name => {
    try { return readlinkSync(`/proc/${name}/ns/pid`) === pidns; } catch { return false; }
  }).map(Number);
}
/** The host pid of the process with pid inner in pidns (the test's own namespace: inner itself), or -1. */
function hostPid(pidns: string, inner: number): number {
  if (pidns === ownPidns) return alive(inner) ? inner : -1;
  return pidnsMembers(pidns).find(pid => {
    try { return /^NSpid:.*\s(\d+)$/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] === String(inner); } catch { return false; }
  }) ?? -1;
}
/** The FAKE_ACP_LOG of every setup in this test process. */
const ownLogs = new Set<string>();
/** The fake's detached `sleep 3171` processes of this test process's setups still running (killed when found). */
function leftoverSleeps(): number[] {
  const found = readdirSync("/proc").filter(name => /^\d+$/.test(name)).filter(name => {
    try {
      if (readFileSync(`/proc/${name}/cmdline`, "utf8") !== "sleep\u00003171\u0000") return false;
      return readFileSync(`/proc/${name}/environ`, "utf8").split("\0")
        .some(entry => entry.startsWith("FAKE_ACP_LOG=") && ownLogs.has(entry.slice("FAKE_ACP_LOG=".length)));
    } catch { return false; }
  }).map(Number);
  for (const pid of found) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  return found;
}
afterAll(() => { expect(leftoverSleeps()).toEqual([]); });

function setupWith(env: Record<string, string> = {}, containment: ContainmentSwitch = OFF, bwrap?: string) {
  const dir = mkdtempSync(join(tmpdir(), "ticket-acp-"));
  const agent = join(dir, "fake-gemini");
  writeFileSync(agent, `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "testing", "fake-acp.ts")}" "$@"\n`);
  chmodSync(agent, 0o700);
  const log = join(dir, "acp.log");
  ownLogs.add(log);
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const requests = (method?: string): any[] => existsSync(log)
    ? readFileSync(log, "utf8").split("\n").flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } })
      .filter(e => !method || e.method === method) : [];
  const notifications: { method: string; params: any }[] = [];
  const asked: { method: string; params: any }[] = [];
  function spawn(onRequest?: (method: string, params: any) => unknown) {
    // YOLO, as the Gemini profile starts it: tool calls need no permission round trip here.
    const conn = AcpConnection.spawn(agent, ["--acp", "--approval-mode", "yolo"], {
      cwd: dir, env: { PATH: process.env.PATH, HOME: process.env.HOME, FAKE_ACP_LOG: log, ...env }, containment, bwrap,
      onNotification: (method, params) => notifications.push({ method, params }),
      onRequest: onRequest && ((method, params) => { asked.push({ method, params }); return onRequest(method, params); }),
    });
    cleanup.push(() => conn.close(1000));
    return conn;
  }
  return { dir, agent, log, requests, notifications, asked, spawn };
}

for (const contained of [false, true]) describe.skipIf(contained && !hasBwrap)(`ACP client (${contained ? "contained" : "uncontained"})`, () => {
  const setup = (env: Record<string, string> = {}) => setupWith(env, contained ? ON : OFF);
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
    await waitFor(() => requests("promptHeld").some(entry => entry.params.sessionId === sessionId), "the prompt to be held");
    conn.notify("session/cancel", { sessionId });
    expect(await held).toEqual({ stopReason: "cancelled" });
    expect(requests("session/cancel")).toEqual([expect.objectContaining({ params: { sessionId } })]);
  }, 20000);

  test("close kills an agent ignoring SIGTERM and reaps its entire process group (no orphans)", async () => {
    const { spawn, requests } = setup({ FAKE_ACP_IGNORE_SIGTERM: "1", FAKE_ACP_SPAWN_GRANDCHILD: "1" });
    const conn = spawn();
    await conn.request("initialize", { protocolVersion: 1 }, 5000);
    const agentPid = conn.pid!;
    const grandchildPid = hostPid(requests("grandchild")[0]?.pidns, requests("grandchild")[0]?.params?.childPid as number);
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
    await waitFor(() => !alive(agentPid) && !alive(grandchildPid), "the agent and grandchild to exit", { timeoutMs: 1000, intervalMs: 25 });
    expect(alive(agentPid)).toBe(false);
    expect(alive(grandchildPid)).toBe(false);
  }, 20000);
});

describe.skipIf(!hasBwrap)("ACP client: session containment (Goal 14)", () => {
  const argvOf = (pid: number) => readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").slice(0, -1);

  test("the agent runs as `setpriv --pdeathsig KILL -- bwrap --die-with-parent --unshare-pid --dev-bind / / --proc /proc -- <agent>` with the env unchanged; off: the agent itself", async () => {
    const on = setupWith({}, ON);
    const conn = on.spawn();
    await conn.request("initialize", { protocolVersion: 1 }, 5000);
    // The spawned process is setpriv, which sets the parent-death signal and execs bwrap (same pid).
    const spawned = pidnsArgv([on.agent, "--acp", "--approval-mode", "yolo"]);
    expect(spawned.slice(0, 4)).toEqual([DEFAULT_SETPRIV, ...PDEATHSIG_OPTIONS, "--"]);
    expect(argvOf(conn.pid!)).toEqual(spawned.slice(4));
    expect(argvOf(conn.pid!)).toEqual([DEFAULT_BWRAP, "--die-with-parent", "--unshare-pid", "--dev-bind", "/", "/", "--proc", "/proc", "--",
      on.agent, "--acp", "--approval-mode", "yolo"]);
    const [init] = on.requests("initialize");
    expect(init.pidns).not.toBe(ownPidns);
    // The agent is the namespace init's child; its environment (FAKE_ACP_LOG and all) came through.
    expect(init.pid).toBe(2);
    expect(init.args).toEqual(["--acp", "--approval-mode", "yolo"]);
    await conn.close(1000);
    expect(pidnsMembers(init.pidns)).toEqual([]);

    const off = setupWith({}, OFF);
    const plain = off.spawn();
    await plain.request("initialize", { protocolVersion: 1 }, 5000);
    expect(off.requests("initialize")[0].pidns).toBe(ownPidns);
    expect(off.requests("initialize")[0].pid).toBe(plain.pid);
  }, 20000);

  test("a spawn that fails (no bwrap, bwrap errors) ends the connection; the agent never runs uncontained", async () => {
    const missing = setupWith({}, ON, "/nonexistent/bwrap");
    const gone = missing.spawn();
    expect((await gone.exited).message).toContain("ACP agent exited (");
    expect(await gone.request("initialize", {}).catch(e => e)).toBeInstanceOf(AcpExited);
    expect(missing.requests()).toEqual([]);

    const failing = setupWith({}, ON);
    const bwrap = join(failing.dir, "bwrap-fails");
    writeFileSync(bwrap, "#!/bin/sh\necho 'bwrap: setting up uid map: Permission denied' >&2\nexit 1\n", { mode: 0o700 });
    const broken = setupWith({}, ON, bwrap);
    const conn = broken.spawn();
    expect((await conn.exited).message).toBe("ACP agent exited (exit code 1)");
    expect(broken.requests()).toEqual([]);
  }, 20000);

  test("cleanDescendants kills a detached grandchild (setsid, its parent gone) and spares the agent, which keeps answering", async () => {
    const { dir, spawn, requests } = setupWith({}, ON);
    const conn = spawn();
    await conn.request("initialize", { protocolVersion: 1 }, 5000);
    const { sessionId }: any = await conn.request("session/new", { cwd: dir, mcpServers: [] }, 5000);
    const first: any = await conn.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Ticket d1\n\ndetach quick" }] });
    expect(first.stopReason).toBe("end_turn");
    const [detached] = requests("detached");
    const sleeper = hostPid(detached.pidns, detached.params.childPid);
    expect(sleeper).toBeGreaterThan(0);
    // Its own session, and its parent is the namespace init (pid 1 inside), not the agent or the worker.
    const stat = readFileSync(`/proc/${sleeper}/stat`, "utf8").slice(readFileSync(`/proc/${sleeper}/stat`, "utf8").lastIndexOf(")") + 2).split(" ");
    expect(Number(stat[3])).toBe(sleeper);
    expect(readFileSync(`/proc/${stat[1]}/comm`, "utf8").trim()).toBe("bwrap");
    const agent = hostPid(detached.pidns, detached.pid);
    await conn.cleanDescendants(300);
    await waitFor(() => !alive(sleeper), "the session child to exit", { timeoutMs: 1000, intervalMs: 25 });
    expect(alive(sleeper)).toBe(false);
    expect(alive(agent)).toBe(true);
    expect(alive(conn.pid!)).toBe(true);
    expect(conn.alive).toBe(true);
    const again: any = await conn.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Ticket d2\n\nquick" }] }, 5000);
    expect(again.stopReason).toBe("end_turn");
    expect(requests("session/prompt").at(-1)!.instance).toBe(detached.instance);
    await conn.close(1000);
    expect(pidnsMembers(detached.pidns)).toEqual([]);
  }, 20000);

  test("closing the contained agent takes down what it detached (the namespace dies with it)", async () => {
    const { dir, spawn, requests } = setupWith({}, ON);
    const conn = spawn();
    await conn.request("initialize", { protocolVersion: 1 }, 5000);
    const { sessionId }: any = await conn.request("session/new", { cwd: dir, mcpServers: [] }, 5000);
    await conn.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "detach quick" }] });
    const [detached] = requests("detached");
    const sleeper = hostPid(detached.pidns, detached.params.childPid);
    expect(alive(sleeper)).toBe(true);
    await conn.close(1000);
    await waitFor(() => !alive(sleeper), "the session child to exit", { timeoutMs: 1000, intervalMs: 25 });
    expect(alive(sleeper)).toBe(false);
    expect(pidnsMembers(detached.pidns)).toEqual([]);
  }, 20000);
});
