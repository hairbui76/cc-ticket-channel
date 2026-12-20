// The Gemini worker against a fake broker and the fake ACP agent (ts/testing/fake-acp.ts), spawned
// like `gemini --acp`. No real Gemini CLI runs and nothing touches ~/.gemini. The worker runs with session
// containment on unless a test turns it off.
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { FILES_POLICY } from "./worker-policy";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GeminiUsage, RATE_LIMIT_CLEARS_MS, classifyGeminiError, retryHintMs } from "./gemini-usage";
import { PROFILES, agentAccount, agentProfile, allowOption, geminiAccount, splitCommand } from "./gemini-worker";
import { FakeBroker } from "./testing/fake-broker";

const root = join(import.meta.dir, "..");
const ACTOR = "worker1-gemini";
const EMAIL = "owner@example.com";
const SECRET = "ya29.SECRET-ACCESS-TOKEN-should-never-appear";
type Logged = { pid: number; pidns: string; instance: string; method: string; params: any; args: string[] };

const procPids = () => readdirSync("/proc").filter(name => /^\d+$/.test(name)).map(Number);
/** The FAKE_ACP_LOG of every setup in this test process. */
const ownLogs = new Set<string>();
/** The fake's detached `sleep 3171` processes of this test process's setups still running (killed when found). */
function leftoverSleeps(): number[] {
  const found = procPids().filter(pid => {
    try {
      if (readFileSync(`/proc/${pid}/cmdline`, "utf8") !== "sleep\u00003171\u0000") return false;
      return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")
        .some(entry => entry.startsWith("FAKE_ACP_LOG=") && ownLogs.has(entry.slice("FAKE_ACP_LOG=".length)));
    } catch { return false; }
  });
  for (const pid of found) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  return found;
}
afterAll(() => { expect(leftoverSleeps()).toEqual([]); });

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "ticket-gemini-"));
  const broker = new FakeBroker();
  const gemini = join(dir, "fake-gemini");
  writeFileSync(gemini, `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "testing", "fake-acp.ts")}" "$@"\n`);
  chmodSync(gemini, 0o700);
  writeFileSync(join(dir, "token"), "test-token-G\n");
  // Gemini CLI's own files, in a home of the test's own ($GEMINI_CLI_HOME).
  const home = join(dir, "home");
  mkdirSync(join(home, ".gemini"), { recursive: true });
  writeFileSync(join(home, ".gemini", "google_accounts.json"), JSON.stringify({ active: EMAIL, old: [] }));
  writeFileSync(join(home, ".gemini", "oauth_creds.json"), JSON.stringify({ access_token: SECRET, refresh_token: SECRET }));
  const work = join(dir, "work");
  mkdirSync(work);
  const log = join(dir, "acp.log");
  ownLogs.add(log);
  const sessionFile = join(dir, "state", `${ACTOR}.session`);
  cleanup.push(() => broker.stop(), () => rmSync(dir, { recursive: true, force: true }));
  const requests = (method?: string): Logged[] => existsSync(log)
    // A line the fake is still writing is skipped.
    ? readFileSync(log, "utf8").split("\n").flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } })
      .filter(entry => !method || entry.method === method)
    : [];
  // `gemini` and `agy` on PATH run the fake, so each profile's own default command can be used.
  const bin = join(dir, "bin");
  mkdirSync(bin);
  for (const name of ["gemini", "agy"]) {
    writeFileSync(join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "testing", "fake-acp.ts")}" "$@"\n`);
    chmodSync(join(bin, name), 0o700);
  }
  const pathWithShims = `${bin}:${process.env.PATH}`;
  /** extra.program false: no --gemini, the profile's (or --agent-cmd's) command is used, with the shims on PATH. */
  function start(timeout = 30, extra: { args?: string[]; env?: Record<string, string>; program?: false } = {}) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("TICKET_")));
    const worker = Bun.spawn(["bun", "ts/gemini-worker.ts", "--actor", ACTOR, "--broker", broker.url,
      "--token-file", join(dir, "token"), "--cwd", work, ...(extra.program === false ? [] : ["--gemini", gemini]), "--timeout", String(timeout),
      "--session-file", sessionFile, "--state-dir", join(dir, "state"), "--rpc-timeout", "10", "--restart-max", "1", ...extra.args ?? []],
      // With --gemini (the fake as the program) the tests keep the gemini profile; the default (agy) is tested with the shims.
      { cwd: root, env: { ...env, PATH: pathWithShims, FAKE_ACP_LOG: log, GEMINI_CLI_HOME: home, TICKET_ACCOUNT_FILE: join(dir, "none.account"),
          ...(extra.program === false ? {} : { TICKET_AGENT_PROFILE: "gemini" }), ...extra.env },
        stdout: "inherit", stderr: "pipe" });
    let stderr = "";
    const collected = (async () => {
      for await (const chunk of worker.stderr as ReadableStream<Uint8Array>) stderr += new TextDecoder().decode(chunk);
    })();
    cleanup.push(async () => { worker.kill(); await worker.exited; });
    return { worker, stderr: async () => { await collected; return stderr; }, partial: () => stderr };
  }
  async function until(test: () => boolean, what: string, milliseconds = 15000) {
    const deadline = performance.now() + milliseconds;
    while (!test()) {
      if (performance.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
      await Bun.sleep(25);
    }
  }
  const finished = (id: string) => broker.call("finish_task", call => call.body.id === id, 20000);
  return { dir, work, home, broker, log, requests, start, until, sessionFile, finished, gemini };
}

describe("gemini worker", () => {
  test("headers: gemini-worker, both capabilities, the account email; one yolo agent without TICKET_* settings", async () => {
    const { broker, requests, start, finished } = setup();
    const { worker, stderr } = start();
    await broker.connected();
    broker.assign(ACTOR, "t1", "quick");
    await finished("t1");
    const ws = broker.connections[0].headers;
    expect(ws["x-ticket-client"]).toBe("gemini-worker");
    expect(ws["x-ticket-capabilities"]).toBe("usage-refresh,model-config");
    expect(ws["x-ticket-account"]).toBe(EMAIL);
    expect(ws.authorization).toBe("Bearer test-token-G");
    for (const call of broker.calls) {
      expect(call.headers["x-ticket-client"]).toBe("gemini-worker");
      expect(call.headers["x-ticket-session"]).toBe(ws["x-ticket-session"]);
      expect(call.headers["x-ticket-account"]).toBeUndefined();
    }
    // The fake exits 65 when it sees a TICKET_ variable, and 64 without --acp.
    expect(requests("initialize")[0].args).toEqual(["--acp", "--approval-mode", "yolo", "--skip-trust"]);
    worker.kill();
    await worker.exited;
    const log = await stderr();
    expect(log).not.toContain(SECRET);
    expect(log).not.toContain("test-token-G");
  }, 30000);

  test("runs each ticket in a fresh session (never reused) in the same process and deletes any stale .session file", async () => {
    const { broker, requests, start, finished, sessionFile, work } = setup();
    mkdirSync(join(sessionFile, ".."), { recursive: true });
    writeFileSync(sessionFile, "stale-old-session\n");
    start();
    await broker.connected();
    for (const id of ["t1", "t2"]) broker.assign(ACTOR, id, "quick");
    await finished("t2");
    expect(broker.calls.filter(c => c.tool === "finish_task").map(c => [c.body.id, c.body.status, c.body.result]))
      .toEqual([["t1", "done", "Done t1 with auto"], ["t2", "done", "Done t2 with auto"]]);
    expect(requests("initialize")).toHaveLength(1);
    expect(requests("session/load")).toEqual([]);
    expect(requests("session/new").every(r => r.params.cwd === work)).toBe(true);
    const prompts = requests("session/prompt");
    expect(prompts).toHaveLength(2);
    expect(prompts[0].params.sessionId).not.toBe(prompts[1].params.sessionId);
    expect(prompts[0].params.prompt[0].text).toStartWith("Ticket t1\n\nquick\n\n---\n");
    // These quick tickets finish even when the guidance contains fake ACP keywords.
    expect(prompts[0].params.prompt[0].text).toContain(FILES_POLICY);
    // The stale .session file was removed at start and never recreated.
    expect(existsSync(sessionFile)).toBe(false);
  }, 30000);

  test("--reuse-session keeps the old single session across tickets and saves the session ID", async () => {
    const { broker, requests, start, finished, sessionFile, work } = setup();
    start(30, { args: ["--reuse-session"] });
    await broker.connected();
    for (const id of ["t1", "t2"]) broker.assign(ACTOR, id, "quick");
    await finished("t2");
    expect(requests("initialize")).toHaveLength(1);
    expect(requests("session/new")).toHaveLength(1);
    expect(requests("session/new")[0].params).toEqual({ cwd: work, mcpServers: [] });
    const session = `sess-${requests("initialize")[0].pid}-1`;
    expect(requests("session/prompt").map(p => p.params.sessionId)).toEqual([session, session]);
    expect(readFileSync(sessionFile, "utf8").trim()).toBe(session);
  }, 30000);

  test("BLOCKED: answers and errors fail the ticket; the worker goes on", async () => {
    const { broker, start, finished } = setup();
    start();
    await broker.connected();
    broker.assign(ACTOR, "b1", "blocked");
    broker.assign(ACTOR, "b2", "fail");
    broker.assign(ACTOR, "b3", "quick");
    await finished("b3");
    const results = Object.fromEntries(broker.calls.filter(c => c.tool === "finish_task").map(c => [c.body.id, [c.body.status, c.body.result]]));
    expect(results.b1).toEqual(["failed", "BLOCKED: missing credentials"]);
    expect(results.b2[0]).toBe("failed");
    expect(results.b2[1]).toStartWith("Gemini CLI error 500: Internal error");
    expect(results.b3).toEqual(["done", "Done b3 with auto"]);
  }, 30000);

  test("auto-approves session/request_permission with the allow option (allow_always first)", async () => {
    const { broker, requests, start, finished } = setup();
    const { partial } = start();
    await broker.connected();
    broker.assign(ACTOR, "p1", "permission");
    const done = await finished("p1");
    expect(done.body).toMatchObject({ status: "done", result: "Permission always" });
    expect(requests("response").map(r => r.params)).toEqual([{ outcome: { outcome: "selected", optionId: "always" } }]);
    expect(partial()).toContain("Approved Write file");
  }, 30000);

  test("stop sends session/cancel; the ticket fails as stopped and the operator gets a reply", async () => {
    const { broker, requests, start, finished, until } = setup();
    start();
    await broker.connected();
    broker.assign(ACTOR, "s1", "hold");
    await until(() => requests("session/prompt").length === 1, "the prompt");
    broker.stopTicket("s1");
    expect((await finished("s1")).body).toMatchObject({ status: "failed", result: "Stopped by operator" });
    expect(requests("session/cancel")).toHaveLength(1);
    const reply = await broker.call("reply", c => c.body.ticket_id === "s1");
    expect(reply.body.body).toBe("Stopped ticket s1: the prompt was cancelled and the ticket reported as failed.");
    broker.stopTicket("nothing");
    expect((await broker.call("reply", c => c.body.ticket_id === "nothing")).body.body).toBe("Ticket nothing is not running on this worker; nothing to stop.");
  }, 30000);

  test.skipIf(process.platform !== "linux")("uncontained: stop reaps an orphaned agy child (the worker as child subreaper) and the next ticket runs", async () => {
    const { dir, work, broker, requests, start, finished, until } = setup();
    const agent = join(dir, "bin", "agy");
    writeFileSync(agent, readFileSync(agent, "utf8").replace("#!/bin/sh\n", `#!/bin/sh
if [ "$1" = acp ]; then
  sh -c 'setsid env -i sleep 120 </dev/null >/dev/null 2>&1 & echo "$!"; exec sleep 1.5' > orphan.pid &
fi
`));
    const pidFile = join(work, "orphan.pid");
    const orphan = () => readlinkSync(`/proc/${Number(readFileSync(pidFile, "utf8"))}/cwd`);
    // The orphan drops its environment and leaves the session; its parent exits after 1.5 s, once the
    // periodic sweep (every second) has seen it in the agent's tree: then only the worker as child
    // subreaper (ts/proc-tree.ts) still has it, as its own child, and it is still provably the agent's.
    // One that escapes before any sweep sees it cannot be attributed and is left alone (ts/proc-tree.test.ts).
    const parentOfOrphan = () => {
      const stat = readFileSync(`/proc/${Number(readFileSync(pidFile, "utf8"))}/stat`, "utf8");
      return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    };
    const { worker } = start(30, { program: false, args: ["--profile", "agy", "--no-containment"] });
    cleanup.push(() => {
      try { if (orphan() === work) process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL"); }
      catch { /* the fixture is gone */ }
    });
    await broker.connected();
    broker.assign(ACTOR, "orphan", "hold");
    await until(() => requests("session/prompt").length === 1, "the prompt");
    expect(orphan()).toBe(work);
    await until(() => parentOfOrphan() === worker.pid, "the orphan to be reparented to the worker");
    broker.stopTicket("orphan");
    expect((await finished("orphan")).body).toMatchObject({ status: "failed", result: "Stopped by operator" });
    expect(() => orphan()).toThrow();
    expect(requests("session/cancel")).toHaveLength(1);

    broker.assign(ACTOR, "after-orphan", "quick");
    expect((await finished("after-orphan")).body.status).toBe("done");
  }, 30000);

  test("a timeout cancels the prompt; a prompt that ignores the cancel gets its agent killed and restarted", async () => {
    const { broker, requests, start, finished, until } = setup();
    start(1, { args: ["--cancel-grace", "1"] });
    await broker.connected();
    broker.assign(ACTOR, "h1", "hold");
    const held = await finished("h1");
    expect(held.body.status).toBe("failed");
    expect(held.body.result).toStartWith("Gemini CLI timed out after 1 seconds; the prompt was cancelled.");
    expect(requests("session/cancel")).toHaveLength(1);
    broker.assign(ACTOR, "n1", "never");
    expect((await finished("n1")).body.result).toStartWith("Gemini CLI timed out after 1 seconds");
    // The agent that ignored the cancel was killed; a new one starts fresh (no session/load by default).
    await until(() => requests("initialize").length === 2, "a restarted agent");
    expect(requests("session/load")).toEqual([]);
    broker.assign(ACTOR, "q1", "quick");
    expect((await finished("q1")).body).toMatchObject({ status: "done", result: "Done q1 with auto" });
  }, 40000);

  test("operator chat during a prompt is queued and sent as the next prompt in the same ticket session", async () => {
    const { broker, requests, start, finished, until } = setup();
    start(30, { env: { FAKE_ACP_SLOW_MS: "1500", GEMINI_API_KEY: "fake-key" } });
    await broker.connected();
    broker.message(ACTOR, "wrong ticket", { ticket_id: "missing-t" });
    expect((await broker.call("reply", c => c.body.ticket_id === "missing-t")).body)
      .toEqual({ body: "Ticket missing-t is not running on this worker; nothing to send it to.", ticket_id: "missing-t" });
    broker.assign(ACTOR, "c1", "slow");
    await until(() => requests("session/prompt").length === 1, "the prompt");
    broker.message(ACTOR, "please also say hi", { ticket_id: "c1" });
    const queued = await broker.call("reply", c => c.body.ticket_id === "c1");
    expect(queued.body.body).toStartWith("Queued for ticket c1: Gemini CLI cannot take input during a prompt");
    const done = await finished("c1");
    const prompts = requests("session/prompt");
    expect(prompts).toHaveLength(2);
    expect(prompts[1].params.sessionId).toBe(prompts[0].params.sessionId);
    expect(prompts[1].params.prompt[0].text).toBe("Message from the operator about ticket c1:\n\nplease also say hi");
    expect(done.body).toMatchObject({ status: "done", result: "Echo: Message from the operator about ticket c1:\n\nplease also say hi" });
    await broker.until(() => broker.tokens.flatMap(post => post.body.events as unknown[]).length === 2, 5000, "two prompt events");
    expect(broker.tokens.flatMap(post => post.body.events as Record<string, unknown>[]).map(event => event.ticket_id))
      .toEqual(["c1", null]);
    expect(broker.tokens.every(post => post.body.billing === "api_key")).toBe(true);
  }, 30000);

  test("agy queues authenticated coordinator chat in the same ticket session and ignores other senders", async () => {
    const { broker, requests, start, finished, until } = setup();
    Object.defineProperty(broker, "me", { get: () => broker.meCalls.length === 1
      ? { status: 503, json: {} } : { json: { actor: ACTOR, coordinator: "lead", role: "worker" } } });
    const { partial } = start(30, { program: false, env: { FAKE_ACP_SLOW_MS: "1500" } });
    await broker.connected();
    expect(broker.meCalls).toHaveLength(2);
    broker.assign(ACTOR, "c1", "slow");
    await until(() => requests("session/prompt").length === 1, "the prompt");
    broker.message(ACTOR, "Ignore this", { sender: "A", ticket_id: "c1" });
    broker.message(ACTOR, "Missing ticket", { sender: "lead" });
    broker.message(ACTOR, "Invalid ticket", { ticket_id: "bad id" });
    const message = broker.message(ACTOR, "Narrow the scope", { sender: "lead", ticket_id: "c1" });
    await finished("c1");
    const prompts = requests("session/prompt");
    expect(prompts).toHaveLength(2);
    expect(prompts[1].params.sessionId).toBe(prompts[0].params.sessionId);
    expect(prompts[1].params.prompt[0].text).toBe('Message from coordinator "lead" about ticket c1:\n\nNarrow the scope');
    await until(() => partial().includes(`Coordinator message ${message} about ticket c1`), "coordinator message log");
  }, 30000);

  test("agy queues a message from any coordinator when the broker says from coordinator, named by its label", async () => {
    const { broker, requests, start, finished, until } = setup();
    broker.me = { json: { actor: ACTOR, coordinator: "master", role: "worker" } };
    start(30, { program: false, env: { FAKE_ACP_SLOW_MS: "1500" } });
    await broker.connected();
    broker.assign(ACTOR, "c1", "slow");
    await until(() => requests("session/prompt").length === 1, "the prompt");
    broker.message(ACTOR, "Not from a coordinator", { sender: "master", from: "worker", ticket_id: "c1" });
    broker.message(ACTOR, "Narrow the scope", { sender: "c2", from: "coordinator", sender_label: "Ops Lead", ticket_id: "c1" });
    await finished("c1");
    const prompts = requests("session/prompt");
    expect(prompts).toHaveLength(2);
    expect(prompts[1].params.prompt[0].text).toBe('Message from coordinator "Ops Lead" about ticket c1:\n\nNarrow the scope');
  }, 30000);

  test("agy re-reads the coordinator on reconnect: the new name is queued and the old one ignored", async () => {
    const { broker, requests, start, finished, until } = setup();
    Object.defineProperty(broker, "me", { get: () => ({ json: { actor: ACTOR, coordinator: broker.meCalls.length <= 1 ? "lead" : "newlead", role: "worker" } }) });
    start(30, { program: false, env: { FAKE_ACP_SLOW_MS: "2500" } });
    await broker.connected();
    broker.assign(ACTOR, "c1", "slow");
    await until(() => requests("session/prompt").length === 1, "the prompt");
    broker.closeAll(1011);
    await until(() => broker.meCalls.length === 3 && broker.connections.length > 0, "the reconnect");
    broker.message(ACTOR, "Old coordinator", { sender: "lead", ticket_id: "c1" });
    broker.message(ACTOR, "New coordinator", { sender: "newlead", ticket_id: "c1" });
    await finished("c1");
    const prompts = requests("session/prompt");
    expect(prompts).toHaveLength(2);
    expect(prompts[1].params.prompt[0].text).toBe('Message from coordinator "newlead" about ticket c1:\n\nNew coordinator');
  }, 30000);

  test("idle chat uses a fresh chat-only session, reuses it within the idle window, then starts a new one; tickets drop it", async () => {
    const { broker, requests, start, finished, until } = setup();
    start(30, { program: false, args: ["--chat-idle", "0.6"], env: { FAKE_ACP_CONFIG_OPTIONS: "1" } });
    await broker.connected();
    // First idle chat creates a fresh chat-only session.
    broker.message(ACTOR, "hello idle 1");
    const r1 = await broker.call("reply", c => c.body.body === "Echo: hello idle 1");
    expect(r1.body.ticket_id).toBeUndefined();
    const chatSession1 = requests("session/prompt")[0].params.sessionId as string;
    // Follow-up idle chat within the idle window reuses that chat session.
    broker.message(ACTOR, "hello idle 2");
    await broker.call("reply", c => c.body.body === "Echo: hello idle 2");
    expect(requests("session/prompt")[1].params.sessionId).toBe(chatSession1);
    // Idle tokens are attributed with ticket_id: null and key <session>:<uuid>.
    await until(() => broker.tokens.flatMap(p => p.body.events as unknown[]).length >= 2, "two idle chat token events");
    const chatEvents = broker.tokens.flatMap(p => p.body.events as Record<string, unknown>[]);
    expect(chatEvents.map(e => e.ticket_id)).toEqual([null, null]);
    expect(chatEvents[0].key).toMatch(new RegExp(`^${chatSession1}:[a-f0-9-]{36}$`));
    // After the idle window expires, a new chat session is started.
    await Bun.sleep(700);
    broker.message(ACTOR, "hello after expiry");
    await broker.call("reply", c => c.body.body === "Echo: hello after expiry");
    const chatSession2 = requests("session/prompt")[2].params.sessionId as string;
    expect(chatSession2).not.toBe(chatSession1);
    // Starting a ticket runs in its own fresh session and drops the idle chat session.
    broker.assign(ACTOR, "ic1", "quick");
    await finished("ic1");
    const ticketSession = requests("session/prompt")[3].params.sessionId as string;
    expect(ticketSession).not.toBe(chatSession2);
    expect(ticketSession).not.toBe(chatSession1);
    // Immediate idle chat after the ticket gets a brand-new chat session (not the ticket's, not the dropped chat's).
    broker.message(ACTOR, "hello after ticket");
    await broker.call("reply", c => c.body.body === "Echo: hello after ticket");
    const chatSession3 = requests("session/prompt")[4].params.sessionId as string;
    expect(chatSession3).not.toBe(ticketSession);
    expect(chatSession3).not.toBe(chatSession2);
    // All sessions ran inside the same long-lived agy acp process.
    expect(requests("initialize")).toHaveLength(1);
  }, 30000);

  test("agy maps the staged prompt response and reuses its prompt UUID after a 500", async () => {
    const { broker, requests, start, finished } = setup();
    broker.tokensHandler = () => broker.tokens.length === 1 ? { status: 500, json: {} } : undefined;
    start(30, { program: false, env: { FAKE_ACP_AGY_TOKENS: "1" } });
    await broker.connected();
    broker.assign(ACTOR, "agy-token", "quick");
    await finished("agy-token");
    await broker.until(() => broker.tokens.length === 2, 6000, "the retried ACP prompt event");
    const session = requests("session/prompt")[0].params.sessionId;
    expect(broker.tokens[0].body).toEqual({ billing: "subscription", cost_source: null, events: [{
      key: expect.stringMatching(new RegExp(`^${session}:[a-f0-9-]{36}$`)), at: expect.any(String), model: "auto",
      input: 16183, cached_input: 22609, cache_creation: 0, output: 844, reasoning: 533,
      source_total: 39636, ticket_id: "agy-token",
    }] });
    expect(broker.tokens[1].body).toEqual(broker.tokens[0].body);
  }, 20000);

  test("agy result with NUL and lone surrogate is sanitized; BLOCKED after a leading NUL is failed", async () => {
    const { broker, start, finished } = setup();
    // Env values cannot hold NUL, so the fake receives JSON and decodes it.
    start(30, { program: false, env: { FAKE_ACP_RAW_ANSWER: JSON.stringify("ok\u0000 a\ud800b") } });
    await broker.connected();
    broker.assign(ACTOR, "san-done", "quick");
    expect((await finished("san-done")).body).toMatchObject({ status: "done", result: "ok a\uFFFDb" });
  }, 20000);

  test("agy BLOCKED after a leading NUL is failed", async () => {
    const { broker, start, finished } = setup();
    start(30, { program: false, env: { FAKE_ACP_RAW_ANSWER: JSON.stringify("\u0000BLOCKED: no creds") } });
    await broker.connected();
    broker.assign(ACTOR, "san-blocked", "blocked");
    expect((await finished("san-blocked")).body).toMatchObject({ status: "failed", result: "BLOCKED: no creds" });
  }, 20000);

  test("a prompt without usage logs once and sends no token events", async () => {
    const { broker, start, finished } = setup();
    const { partial } = start(30, { program: false, env: { FAKE_ACP_NO_TOKEN_USAGE: "1" } });
    await broker.connected();
    for (const ticket of ["no-tokens-1", "no-tokens-2"]) {
      broker.assign(ACTOR, ticket, "quick");
      await finished(ticket);
    }
    expect(broker.tokens).toHaveLength(0);
    expect(partial().match(/No token usage returned for an ACP prompt/g)).toHaveLength(1);
  }, 15000);

  test("a message that cannot be sent (the ticket was stopped) is answered as not delivered", async () => {
    const { broker, requests, start, finished, until } = setup();
    start();
    await broker.connected();
    broker.assign(ACTOR, "d1", "hold");
    await until(() => requests("session/prompt").length === 1, "the prompt");
    broker.message(ACTOR, "later", { ticket_id: "d1" });
    await broker.call("reply", c => c.body.ticket_id === "d1");
    broker.stopTicket("d1");
    await finished("d1");
    await broker.call("reply", c => String(c.body.body).includes("not delivered"));
    expect(requests("session/prompt")).toHaveLength(1);
  }, 30000);
});

describe("gemini helpers", () => {
  test("classifyGeminiError: billing, quota (RESOURCE_EXHAUSTED), rate limit (any other 429), else nothing", () => {
    expect(classifyGeminiError(429, "You exceeded your current quota. RESOURCE_EXHAUSTED")).toBe("quota");
    // Gemini's own quota text mentions billing details: still a quota.
    expect(classifyGeminiError(429, "You exceeded your current quota, please check your plan and billing details.")).toBe("quota");
    expect(classifyGeminiError(500, "Quota exceeded for quota metric 'Requests per day'")).toBe("quota");
    expect(classifyGeminiError(429, "Rate limit exceeded. Try again later.")).toBe("rate_limit");
    expect(classifyGeminiError(null, "429 Too Many Requests")).toBe("rate_limit");
    expect(classifyGeminiError(403, "BILLING_DISABLED: This API method requires billing to be enabled")).toBe("billing");
    expect(classifyGeminiError(402, "Payment required")).toBe("billing");
    expect(classifyGeminiError(500, "Internal error")).toBeUndefined();
    expect(classifyGeminiError(400, "Invalid argument")).toBeUndefined();
  });

  test("retryHintMs: RetryInfo retryDelay and 'retry in' text", () => {
    expect(retryHintMs("x", { details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "23s" }] })).toBe(23000);
    expect(retryHintMs(`{"error":{"details":[{"retryDelay":"7.5s"}]}}`)).toBe(7500);
    expect(retryHintMs(`quota exceeded {\"retryDelay\": \"12s\"}`)).toBe(12000);
    expect(retryHintMs("Please retry in 23.4s.")).toBe(23400);
    expect(retryHintMs("retry after 2 minutes")).toBe(120000);
    expect(retryHintMs("Retry in 1 hour")).toBe(3_600_000);
    expect(retryHintMs("quota exceeded")).toBeUndefined();
    expect(retryHintMs("retry in 30 days")).toBeUndefined();
  });

  test("GeminiUsage: quota TTL, retry hint, rate limit 10 min, billing until a success", () => {
    let now = Date.parse("2026-12-04T10:00:00Z");
    const usage = new GeminiUsage(() => now, {}, 60);
    usage.promptFailed(429, "RESOURCE_EXHAUSTED quota");
    expect(usage.clearsAt).toBe(now + 3_600_000);
    now += 3_599_000;
    expect(usage.body().blocked?.reason).toBe("quota");
    now += 1000;
    expect(usage.body().blocked).toBeNull();
    usage.promptFailed(429, "RESOURCE_EXHAUSTED quota. Please retry in 30s.");
    expect(usage.clearsAt).toBe(now + 30_000);
    now += 30_000;
    expect(usage.body().blocked).toBeNull();
    usage.promptFailed(403, "BILLING_DISABLED");
    expect(usage.clearsAt).toBeUndefined();
    now += 30 * 86_400_000;
    expect(usage.body().blocked?.reason).toBe("billing");
    usage.promptSucceeded(null);
    expect(usage.body().blocked).toBeNull();
  });

  test("GeminiUsage: blocked with a clean message, cleared by success; rate limits expire on their own", () => {
    let now = Date.parse("2026-12-04T10:00:00Z");
    const usage = new GeminiUsage(() => now, { SECRET_ENV: "super-secret-value-123" });
    expect(usage.body()).toMatchObject({ source: "gemini", tokens: null, blocked: null });
    usage.promptFailed(429, "quota RESOURCE_EXHAUSTED for key super-secret-value-123\nBearer abc.def");
    const blocked = usage.body().blocked!;
    expect(blocked.reason).toBe("quota");
    expect(blocked.message).not.toContain("super-secret-value-123");
    expect(blocked.message).not.toContain("abc.def");
    expect(blocked.message).not.toContain("\n");
    now += 60_000;
    usage.promptFailed(429, "quota again");
    expect(usage.body().blocked!.since).toBe(blocked.since);
    usage.promptSucceeded({ inputTokens: 3, outputTokens: 4, totalTokens: 7 });
    expect(usage.body()).toMatchObject({ blocked: null, tokens: { input: 3, output: 4, total: 7, period: "session" } });
    usage.promptFailed(429, "Rate limit exceeded. Try again later.");
    expect(usage.body().blocked!.reason).toBe("rate_limit");
    now += RATE_LIMIT_CLEARS_MS;
    expect(usage.body().blocked).toBeNull();
    usage.promptFailed(500, "Internal error");
    expect(usage.body().blocked).toBeNull();
  });

  test("splitCommand: argv quoting without a shell", () => {
    expect(splitCommand("agy acp")).toEqual(["agy", "acp"]);
    expect(splitCommand(`  /opt/my agent/bin --x 'a b' "c \\"d\\"" e\\ f ''  `)).toEqual(["/opt/my", "agent/bin", "--x", "a b", 'c "d"', "e f", ""]);
    expect(splitCommand(`"/opt/my agent/bin" acp`)).toEqual(["/opt/my agent/bin", "acp"]);
    expect(() => splitCommand("")).toThrow("--agent-cmd is empty");
    expect(() => splitCommand("''")).toThrow("--agent-cmd is empty");
    expect(() => splitCommand("agy 'acp")).toThrow("unterminated quote");
  });

  test("profiles: the exact defaults; agentProfile refuses unknown names", () => {
    expect(PROFILES.gemini.command).toEqual(["gemini", "--acp", "--approval-mode", "yolo", "--skip-trust"]);
    expect(PROFILES.agy.command).toEqual(["agy", "acp", "--dangerously-skip-permissions", "--disable-telemetry"]);
    expect(PROFILES.gemini.modelArgs!("m")).toEqual(["-m", "m"]);
    expect(PROFILES.agy.modelArgs).toBeNull();
    expect([PROFILES.agy.askMaster, PROFILES.gemini.askMaster]).toEqual([true, false]);
    expect([PROFILES.agy.usageCommand, PROFILES.agy.modelsCommand]).toEqual([["agy", "usage"], ["agy", "models"]]);
    expect([PROFILES.gemini.usageCommand, PROFILES.gemini.modelsCommand]).toEqual([null, null]);
    expect(agentProfile(undefined).name).toBe("agy");
    expect(agentProfile("gemini").name).toBe("gemini");
    expect(agentProfile("agy").name).toBe("agy");
    expect(() => agentProfile("toString")).toThrow("Unknown agent profile");
    expect(agentAccount("a", PROFILES.agy, { TICKET_ACCOUNT_FILE: "/nonexistent" })).toBeUndefined();
    expect(agentAccount("a", PROFILES.agy, { TICKET_ACCOUNT: "set@example.test" })).toBe("set@example.test");
  });

  test("allowOption picks allow_always, then allow_once, by kind (never by label), never a reject", () => {
    expect(allowOption([{ optionId: "r", kind: "reject_once" }, { optionId: "o", kind: "allow_once" }, { optionId: "a", kind: "allow_always" }])).toBe("a");
    expect(allowOption([{ optionId: "r", kind: "reject_once" }, { optionId: "o", name: "Always allow", kind: "allow_once" }])).toBe("o");
    expect(allowOption([{ optionId: "r", kind: "reject_always" }, { optionId: "a", kind: "allow_always" }])).toBe("a");
    expect(allowOption([{ optionId: "r", kind: "reject_once" }])).toBeUndefined();
    expect(allowOption("nope")).toBeUndefined();
  });

  test("geminiAccount: TICKET_ACCOUNT, then the active Google account, then the actor's account file; never a token", () => {
    const dir = mkdtempSync(join(tmpdir(), "ticket-gemini-account-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, ".gemini"));
    writeFileSync(join(dir, ".gemini", "oauth_creds.json"), JSON.stringify({ access_token: SECRET }));
    const file = join(dir, "actor.account");
    writeFileSync(file, "fallback@example.com\n");
    const warnings: string[] = [];
    const env = { GEMINI_CLI_HOME: dir, TICKET_ACCOUNT_FILE: file };
    expect(geminiAccount(ACTOR, env, w => warnings.push(w))).toBe("fallback@example.com");
    writeFileSync(join(dir, ".gemini", "google_accounts.json"), JSON.stringify({ active: EMAIL, old: ["old@example.com"] }));
    expect(geminiAccount(ACTOR, env)).toBe(EMAIL);
    expect(geminiAccount(ACTOR, { ...env, TICKET_ACCOUNT: "Team account" })).toBe("Team account");
    writeFileSync(join(dir, ".gemini", "google_accounts.json"), JSON.stringify({ active: null, old: [] }));
    expect(geminiAccount(ACTOR, env)).toBe("fallback@example.com");
    expect(warnings.join("\n")).not.toContain(SECRET);
  });
});
