// The Gemini worker against a fake broker and the fake ACP agent (ts/testing/fake-acp.ts), spawned
// like `gemini --acp`. No real Gemini CLI runs and nothing touches ~/.gemini. The worker runs with session
// containment on unless a test turns it off.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LATE_ANSWER_PREFIX, STOP_TEXT, timeoutText } from "./ask-bridge";
import { PROFILES, askEnabled, askMcpServers, workerCapabilities } from "./gemini-worker";
import { waitFor } from "./testing";
import { FakeBroker } from "./testing/fake-broker";

const root = join(import.meta.dir, "..");
const ACTOR = "worker1-gemini";
const EMAIL = "owner@example.com";
const SECRET = "ya29.SECRET-ACCESS-TOKEN-should-never-appear";
type Logged = { pid: number; pidns: string; instance: string; method: string; params: any; args: string[] };

const ownPidns = readlinkSync("/proc/self/ns/pid");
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

type Setup = () => ReturnType<typeof setup>;
const pendingCleanups = new Set<() => Promise<void>>();
afterAll(async () => {
  // Bun can time out a test while its callback is still waiting.
  const settled = await Promise.allSettled([...pendingCleanups].map(dispose => dispose()));
  const errors = settled.flatMap(result => result.status === "rejected" ? [result.reason] : []);
  try { expect(leftoverSleeps()).toEqual([]); }
  catch (error) { errors.push(error); }
  if (errors.length) throw new AggregateError(errors, "Worker test fixture cleanup failed");
}, 20000);

function withSetup(run: (setup: Setup) => Promise<void>) {
  return async () => {
    const cleanup: (() => unknown)[] = [];
    let disposal: Promise<void> | undefined;
    const dispose = () => disposal ??= (async () => {
      const errors: unknown[] = [];
      for (const step of cleanup.reverse()) {
        try { await step(); }
        catch (error) { errors.push(error); }
      }
      pendingCleanups.delete(dispose);
      if (errors.length) throw new AggregateError(errors, "Worker test fixture cleanup failed");
    })();
    pendingCleanups.add(dispose);
    try {
      await run(() => setup(cleanup, () => disposal !== undefined));
    } finally {
      await dispose();
    }
  };
}

function setup(cleanup: (() => unknown)[], disposed: () => boolean) {
  if (disposed()) throw new Error("Worker test fixture already disposed");
  const dir = mkdtempSync(join(tmpdir(), "ticket-gemini-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const broker = new FakeBroker();
  cleanup.push(() => broker.stop());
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
    if (disposed()) throw new Error("Worker test fixture already disposed");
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
    cleanup.push(async () => {
      worker.kill();
      const exited = () => worker.exitCode !== null || worker.signalCode !== null;
      const what = `worker ${worker.pid} to exit`;
      try {
        await until(exited, what, 5000);
      } catch (error) {
        worker.kill("SIGKILL");
        await until(exited, what, 2000);
        throw error;
      }
    });
    return { worker, stderr: async () => { await collected; return stderr; }, partial: () => stderr };
  }
  const until = (check: () => boolean, what: string, timeoutMs = 15000) =>
    waitFor(check, what, { timeoutMs, intervalMs: 25 });
  const finished = (id: string) => broker.call("finish_task", call => call.body.id === id, 20000);
  return { dir, work, home, broker, log, requests, start, until, sessionFile, finished, gemini };
}

describe("agy worker: ask_master (Goal 12)", () => {
  const relayScript = join(root, "ts", "ask-relay.ts");
  const agy = { program: false as const, args: ["--profile", "agy"] };
  type RelayEntry = { server: { name: string; command: string; args: string[]; env: { name: string; value: string }[] };
    environ: string[]; results: ({ content: { text: string }[]; isError?: boolean } | string | null)[] };
  /**
   * The fake broker's ask_master, in the broker's reply shape: question IDs from `first` up, master "notified" (or a
   * refusal: status and body).
   */
  function askOps(broker: FakeBroker, first: number) {
    let next = first;
    broker.handler = (tool, body) => tool !== "ask_master" ? undefined
      : { json: { question_id: next++, ticket_id: body.ticket_id, master: "notified",
        wait_until: new Date(Date.now() + Number(body.wait_seconds) * 1000).toISOString() } };
  }
  /** The question_delivered reports, as [question_id, how]. */
  const deliveries = (broker: FakeBroker) => broker.calls.filter(call => call.tool === "question_delivered")
    .map(call => [call.body.question_id, call.body.how]);
  const answer = (broker: FakeBroker, question_id: number, ticket_id: string, body: string) =>
    broker.push({ kind: "answer", question_id, ticket_id, body });
  /** The ticket session's relay server from its session/new (the probe session's has none). */
  const ticketServer = (requests: (method?: string) => Logged[]) => {
    const created = requests("session/new").filter(entry => entry.params.mcpServers.length > 0);
    expect(created).toHaveLength(1);
    return created[0].params.mcpServers[0] as RelayEntry["server"];
  };
  const socketOf = (server: RelayEntry["server"]) => server.env.find(pair => pair.name === "TICKET_ASK_SOCKET")!.value;

  test("the capability: agy declares ask-master; the Gemini CLI profile and --reuse-session do not; the mcpServers entry", withSetup(async setup => {
    expect(workerCapabilities({ profile: PROFILES.agy, reuseSession: false })).toBe("usage-refresh,model-config,ask-master,ticket-model");
    expect(workerCapabilities({ profile: PROFILES.gemini, reuseSession: false })).toBe("usage-refresh,model-config");
    expect(workerCapabilities({ profile: PROFILES.agy, reuseSession: true })).toBe("usage-refresh,model-config,ticket-model");
    expect(askEnabled({ profile: PROFILES.agy, reuseSession: false })).toBe(true);
    expect(askMcpServers({ bun: "/home/u/.bun/bin/bun", relay: "/rt/ts/ask-relay.ts" }, { socketPath: "/s/ask/0123456789abcdef/s", nonce: "ab".repeat(16) }))
      .toEqual([{ name: "ticket", command: "/home/u/.bun/bin/bun", args: ["/rt/ts/ask-relay.ts"],
        env: [{ name: "TICKET_ASK_SOCKET", value: "/s/ask/0123456789abcdef/s" }, { name: "TICKET_ASK_NONCE", value: "ab".repeat(16) },
          { name: "TICKET_ASK_SEARCH", value: "1" }] }]);
    // The real header, and a gemini worker's ticket session without any MCP server.
    const { broker, requests, start, finished } = setup();
    start(30, agy);
    await broker.connected();
    expect(broker.connections[0].headers["x-ticket-capabilities"]).toBe("usage-refresh,model-config,ask-master,ticket-model");
    const gemini = setup();
    gemini.start();
    await gemini.broker.connected();
    expect(gemini.broker.connections[0].headers["x-ticket-capabilities"]).toBe("usage-refresh,model-config");
    gemini.broker.assign(ACTOR, "g1", "quick");
    expect((await gemini.finished("g1")).body.status).toBe("done");
    expect(gemini.requests("session/new").map(entry => entry.params.mcpServers)).toEqual([[], []]);
    broker.assign(ACTOR, "q1", "quick");
    expect((await finished("q1")).body.status).toBe("done");
    expect(requests("session/new").map(entry => entry.params.mcpServers.length)).toEqual([0, 1]);
  }), 40000);

  test("session/new carries the relay (the worker's bun, the socket and nonce, no token); agy's mcp_ticket_ask_master with toolSummary is answered live; the wait budget", withSetup(async setup => {
    const { dir, broker, requests, start, finished, log } = setup();
    askOps(broker, 7);
    // A 20-minute ticket: at most 400 s of waiting in all (a third), so wait=900 becomes 400.
    const { worker, stderr } = start(1200, agy);
    await broker.connected();
    broker.assign(ACTOR, "a1", "askmaster wait=900 which branch?");
    const call = await broker.call("ask_master");
    expect(call.body).toEqual({ ticket_id: "a1", body: "askmaster wait=900 which branch?", wait_seconds: 400 });
    expect(broker.connections[0].headers["x-ticket-capabilities"]).toBe("usage-refresh,model-config,ask-master,ticket-model");
    const server = ticketServer(requests);
    expect(server).toEqual({ name: "ticket", command: process.execPath, args: [relayScript], env: [
      { name: "TICKET_ASK_SOCKET", value: expect.stringMatching(new RegExp(`^${join(dir, "state", "ask")}/[0-9a-f]{16}/s$`)) },
      { name: "TICKET_ASK_NONCE", value: expect.stringMatching(/^[0-9a-f]{32}$/) }, { name: "TICKET_ASK_SEARCH", value: "1" }] });
    const socket = socketOf(server);
    expect(lstatSync(socket).isSocket()).toBe(true);
    expect(statSync(join(socket, "..")).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, "state", "ask")).mode & 0o777).toBe(0o700);
    answer(broker, 7, "a1", "use main");
    expect((await finished("a1")).body).toMatchObject({ status: "done", result: "Done a1: Answer from the coordinator that owns this ticket (question 7):\nuse main" });
    // The relay ignored agy's toolSummary; its environment has the socket, nonce and TICKET_ASK_SEARCH only (no token).
    const relay = requests("relay")[0].params as RelayEntry;
    expect(relay.server).toEqual(server);
    // Goal 14: the agent, and the relay it started, ran in the containment wrapper's pid namespace; the relay reached the
    // bridge's host socket path from there.
    expect(requests("relay")[0].pidns).not.toBe(ownPidns);
    expect(relay.results).toEqual([{ content: [{ type: "text", text: "Answer from the coordinator that owns this ticket (question 7):\nuse main" }] }] as any);
    expect(relay.environ.filter(entry => entry.startsWith("TICKET_")).map(entry => entry.split("=")[0]).sort())
      .toEqual(["TICKET_ASK_NONCE", "TICKET_ASK_SEARCH", "TICKET_ASK_SOCKET"]);
    expect(relay.environ.some(entry => entry.includes("test-token-G"))).toBe(false);
    expect(readFileSync(log, "utf8")).not.toContain("test-token-G");
    const nonce = server.env[1].value;
    for (const call of broker.calls) expect(JSON.stringify(call.body)).not.toContain(nonce);
    expect(deliveries(broker)).toEqual([[7, "live"]]);
    // The ticket is over: the bridge closed and removed its directory.
    expect(existsSync(join(socket, ".."))).toBe(false);
    worker.kill("SIGTERM");
    expect(await worker.exited).toBe(0);
    const text = await stderr();
    expect(text).not.toContain("test-token-G");
    expect(text).not.toContain(nonce);
  }), 40000);

  // td-4b, wire: the session's relay (as agy runs it, from session/new's env) lists search_tickets and forwards it through
  // the bridge to the broker's search_tickets with the WORKER's token and {query, limit} only.
  test("search_tickets: the session's relay -> bridge -> broker with the worker's token", withSetup(async setup => {
    const { broker, requests, start, finished } = setup();
    askOps(broker, 7);
    const ask = broker.handler!;
    broker.handler = (tool, body) => {
      if (tool !== "search_tickets") return ask(tool, body);
      return body.query === "broad"
        ? { status: 400, json: { error: "Use a longer, more specific query" } }
        : { json: { tickets: [{ id: "old-1", snippet: "needle" }] } };
    };
    start(1200, agy);
    await broker.connected();
    broker.assign(ACTOR, "s1", "askmaster wait=60 which branch?");
    await broker.call("ask_master");
    const server = ticketServer(requests);
    const relay = Bun.spawn([server.command, ...server.args], { env: { PATH: process.env.PATH ?? "",
      ...Object.fromEntries(server.env.map(pair => [pair.name, pair.value])) }, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    relay.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n"
      + JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "search_tickets", arguments: { query: "needle", limit: 3 } } }) + "\n"
      + JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search_tickets", arguments: { query: "broad" } } }) + "\n");
    relay.stdin.end();
    const lines = (await new Response(relay.stdout).text()).trim().split("\n").map(line => JSON.parse(line));
    const searched = await broker.call("search_tickets", call => call.body.query === "needle");
    expect([searched.body, searched.headers.authorization]).toEqual([{ query: "needle", limit: 3 }, "Bearer test-token-G"]);
    expect(lines.find(line => line.id === 1).result.tools.map((tool: any) => tool.name)).toContain("search_tickets");
    expect(lines.find(line => line.id === 2).result.content[0].text).toContain('"snippet": "needle"');
    expect(lines.find(line => line.id === 3).result).toEqual({ isError: true,
      content: [{ type: "text", text: "search_tickets refused (400): Use a longer, more specific query" }] });
    expect(await relay.exited).toBe(0);
    answer(broker, 7, "s1", "use main");
    expect((await finished("s1")).body.status).toBe("done");
  }), 40000);

  test.concurrent("no answer within the wait gives the fixed text; the late answer is the next prompt of the same session (late); after the ticket: attached; a replay is ignored", withSetup(async setup => {
    const { broker, requests, start, finished, until } = setup();
    askOps(broker, 9);
    const { worker, stderr } = start(1200, { ...agy, env: { FAKE_ACP_SLOW_MS: "3000" } });
    await broker.connected();
    broker.assign(ACTOR, "a2", "askmaster wait=1 slow");
    await until(() => requests("asked").length === 1, "the ask_master result");
    expect(requests("asked")[0].params.text).toBe(timeoutText("9"));
    answer(broker, 9, "a2", "late body");
    const late = `${LATE_ANSWER_PREFIX} (question 9):\nlate body`;
    expect((await finished("a2")).body).toMatchObject({ status: "done", result: `Echo: ${late}` });
    const prompts = requests("session/prompt").filter(entry => entry.params.sessionId === requests("session/prompt")[0].params.sessionId);
    expect(prompts.map(entry => entry.params.prompt[0].text)).toEqual([expect.stringMatching(/^Ticket a2\n\naskmaster wait=1 slow\n/), late]);
    expect(deliveries(broker)).toEqual([[9, "late"]]);
    // After the ticket: a replay, a new answer for it and one for another ticket: none is sent; two are attached.
    answer(broker, 9, "a2", "late body");
    answer(broker, 10, "a2", "after the end");
    answer(broker, 11, "other", "not ours");
    await broker.until(() => deliveries(broker).length === 3, 5000, "three delivery reports");
    worker.kill("SIGTERM");
    expect(await worker.exited).toBe(0);
    expect(requests("session/prompt")).toHaveLength(2);
    // The two attached reports run concurrently: they arrive in either order.
    const reports = deliveries(broker);
    expect(reports[0]).toEqual([9, "late"]);
    expect(reports.slice(1).sort((a, b) => Number(a[0]) - Number(b[0]))).toEqual([[10, "attached"], [11, "attached"]]);
    const text = await stderr();
    expect(text).toContain("Sending the coordinator's late answer as the next prompt of ticket a2");
    expect(text).toContain("Ticket a2: late answer to question 9 sent to its session");
    expect(text).toContain("Answer to question 10: ticket a2's session is not running here; attached, not injected.");
  }), 40000);

  test.concurrent("a late answer is reported late only once the agent took its prompt; a late prompt that fails is attached", withSetup(async setup => {
    const { dir, broker, requests, start, finished, until } = setup();
    const gate = join(dir, "release-slow-prompt");
    askOps(broker, 9);
    start(1200, { ...agy, env: { FAKE_ACP_SLOW_GATE: gate, FAKE_ACP_SLOW_MS: "2500" } });
    await broker.connected();
    broker.assign(ACTOR, "a5", "askmaster wait=1 slow");
    await until(() => requests("asked").length === 1, "the ask_master result");
    // The late answer's prompt stays quiet until the test releases the fake agent.
    answer(broker, 9, "a5", "slow down");
    await until(() => requests("slowPromptWaiting").length === 1, "the late answer's prompt to reach its gate", 10000);
    expect(deliveries(broker)).toEqual([]);
    writeFileSync(gate, "");
    expect((await finished("a5")).body.status).toBe("done");
    await broker.until(() => deliveries(broker).length === 1, 5000, "the delivery report");
    expect(deliveries(broker)).toEqual([[9, "late"]]);
    // The agent refuses the late answer's prompt (a JSON-RPC error): attached, not late.
    broker.assign(ACTOR, "a6", "askmaster wait=1 slow");
    await until(() => requests("asked").length === 2, "the second ask_master result");
    answer(broker, 10, "a6", "fail it");
    expect((await finished("a6")).body).toMatchObject({ status: "failed", result: expect.stringContaining("error 500: Internal error") });
    await broker.until(() => deliveries(broker).length === 2, 5000, "the second delivery report");
    expect(deliveries(broker)).toEqual([[9, "late"], [10, "attached"]]);
    expect(requests("session/prompt").map(entry => entry.params.prompt[0].text).filter(text => text.startsWith(LATE_ANSWER_PREFIX)))
      .toEqual([`${LATE_ANSWER_PREFIX} (question 9):\nslow down`, `${LATE_ANSWER_PREFIX} (question 10):\nfail it`]);
  }), 40000);

  test.concurrent("a late answer's prompt cancelled before the agent sent any update for it is attached, not late", withSetup(async setup => {
    const { broker, requests, start, finished, until } = setup();
    askOps(broker, 12);
    start(1200, { ...agy, env: { FAKE_ACP_SLOW_MS: "1500" } });
    await broker.connected();
    broker.assign(ACTOR, "a7", "askmaster wait=1 slow");
    await until(() => requests("asked").length === 1, "the ask_master result");
    // The late answer's prompt: the agent sends no update for it and answers "cancelled" when the ticket is stopped.
    answer(broker, 12, "a7", "quiethold");
    await until(() => requests("promptHeld").length === 1, "the late answer's prompt to be held", 10000);
    expect(deliveries(broker)).toEqual([]);
    broker.stopTicket("a7");
    expect((await finished("a7")).body).toMatchObject({ status: "failed", result: "Stopped by operator" });
    await broker.until(() => deliveries(broker).length === 1, 5000, "the delivery report");
    expect(deliveries(broker)).toEqual([[12, "attached"]]);
    expect(requests("session/cancel")).toHaveLength(1);
  }), 40000);

  test.concurrent("one delivery per question: check_answer returns a late answer still queued (live) and the queued prompt is dropped", withSetup(async setup => {
    const { broker, requests, start, finished, until } = setup();
    askOps(broker, 12);
    const { worker } = start(1200, agy);
    await broker.connected();
    broker.assign(ACTOR, "a7", "askmaster wait=1 checkafter=1500");
    await until(() => requests("asked").length === 1, "the ask_master result");
    answer(broker, 12, "a7", "use main");
    expect((await finished("a7")).body).toMatchObject({ status: "done",
      result: `Done a7: ${timeoutText("12")}\nAnswer from the coordinator that owns this ticket (question 12):\nuse main` });
    expect(requests("checked")[0].params.text).toBe("Answer from the coordinator that owns this ticket (question 12):\nuse main");
    await broker.until(() => deliveries(broker).length === 1, 5000, "the delivery report");
    worker.kill("SIGTERM");
    expect(await worker.exited).toBe(0);
    expect(deliveries(broker)).toEqual([[12, "live"]]);
    // Only the ticket's own prompt ran: the queued late answer was dropped.
    expect(requests("session/prompt")).toHaveLength(1);
  }), 40000);

  test("a relay connection that is never closed does not hold the ticket's end, the next ticket or the shutdown", withSetup(async setup => {
    const { broker, requests, start, finished, until } = setup();
    askOps(broker, 50);
    const { worker, partial } = start(1200, { ...agy, env: { FAKE_ACP_SLOW_MS: "20000" } });
    await broker.connected();
    broker.assign(ACTOR, "h1", "askmaster wait=60 slow holdsocket");
    await broker.call("ask_master");
    const socket = socketOf(ticketServer(requests));
    await until(() => requests("heldSocket").some(entry => entry.params.ticket === "h1"), "the first held relay socket");
    await until(() => partial().includes("Ticket h1: asked the coordinator that owns it (question 50)"), "the first question to reach the ask desk");
    broker.stopTicket("h1");
    const stopped = performance.now();
    expect((await finished("h1")).body).toMatchObject({ status: "failed", result: "Stopped by operator" });
    expect(performance.now() - stopped).toBeLessThan(5000);
    expect(existsSync(join(socket, ".."))).toBe(false);
    // The queue goes on; then a shutdown with a held connection ends within its bound too.
    broker.assign(ACTOR, "h2", "quick");
    expect((await finished("h2")).body.status).toBe("done");
    broker.assign(ACTOR, "h3", "askmaster wait=60 slow holdsocket");
    await broker.until(() => broker.calls.filter(call => call.tool === "ask_master").length === 2, 10000, "the second ask_master");
    await until(() => requests("heldSocket").some(entry => entry.params.ticket === "h3"), "the second held relay socket");
    await until(() => partial().includes("Ticket h3: asked the coordinator that owns it (question 51)"), "the second question to reach the ask desk");
    const terminated = performance.now();
    worker.kill("SIGTERM");
    expect(await worker.exited).toBe(0);
    expect(performance.now() - terminated).toBeLessThan(8000);
  }), 60000);

  test("a late answer still queued when the ticket is stopped is attached, not sent", withSetup(async setup => {
    const { broker, requests, start, finished, until } = setup();
    askOps(broker, 30);
    const { worker, stderr } = start(1200, { ...agy, env: { FAKE_ACP_SLOW_MS: "20000" } });
    await broker.connected();
    broker.assign(ACTOR, "a3", "askmaster wait=1 slow");
    await until(() => requests("asked").length === 1, "the ask_master result");
    answer(broker, 30, "a3", "too late");
    await broker.roundTrip();
    expect(deliveries(broker)).toEqual([]);
    broker.stopTicket("a3");
    expect((await finished("a3")).body).toMatchObject({ status: "failed", result: "Stopped by operator" });
    await broker.until(() => deliveries(broker).length === 1, 5000, "the delivery report");
    expect(deliveries(broker)).toEqual([[30, "attached"]]);
    expect(requests("session/prompt")).toHaveLength(1);
    worker.kill("SIGTERM");
    expect(await worker.exited).toBe(0);
    // Use collected stderr to compare the worker's decisions even if the delivery HTTP request lagged.
    const log = await stderr();
    expect(log).toMatch(/Operator asked to stop ticket a3[\s\S]*late answer to question 30 not taken/);
    expect(log).not.toMatch(/Answer to question 30:.*attached/);
  }), 40000);

  for (const end of ["stop", "timeout"] as const) test(`the bridge closes when the ticket ${end === "stop" ? "is stopped" : "times out"}`, withSetup(async setup => {
    const { broker, requests, start, finished, until } = setup();
    askOps(broker, 20);
    const { partial } = start(end === "timeout" ? 3 : 1200, { ...agy, args: [...agy.args, "--cancel-grace", "2"], env: { FAKE_ACP_SLOW_MS: "20000" } });
    await broker.connected();
    broker.assign(ACTOR, "c1", "askmaster wait=60 slow");
    const call = await broker.call("ask_master");
    // With a 3 s timeout the deadline margin (5 min) leaves no wait.
    expect(call.body.wait_seconds).toBe(end === "timeout" ? 0 : 60);
    const socket = socketOf(ticketServer(requests));
    expect(existsSync(socket)).toBe(true);
    if (end === "stop") {
      // The call waits until the stop, which answers it with the stop text.
      await until(() => partial().includes("Ticket c1: asked the coordinator that owns it (question 20)"), "the question to reach the ask desk", 5000);
      broker.stopTicket("c1");
      expect((await finished("c1")).body).toMatchObject({ status: "failed", result: "Stopped by operator" });
      expect(requests("session/cancel")).toHaveLength(1);
      await until(() => requests("relay").length === 1, "the relay entry");
      expect((requests("relay")[0].params as RelayEntry).results).toEqual([{ content: [{ type: "text", text: STOP_TEXT }], isError: true }] as any);
    } else {
      await until(() => requests("asked").length === 1, "the ask_master result");
      expect(requests("asked")[0].params.text).toBe(timeoutText("20"));
      expect((await finished("c1")).body.result).toStartWith("Antigravity (agy) timed out after 3 seconds");
    }
    expect(existsSync(join(socket, ".."))).toBe(false);
    // An answer after the end is attached.
    answer(broker, 20, "c1", "after");
    await broker.until(() => deliveries(broker).length === 1, 5000, "the delivery report");
    expect(deliveries(broker)).toEqual([[20, "attached"]]);
  }), 40000);

  test("the 2000-character limit: 2001 is the tool's error without a broker call; 2000 is asked", withSetup(async setup => {
    const { broker, requests, start, finished, until } = setup();
    askOps(broker, 40);
    start(30, agy);
    await broker.connected();
    broker.assign(ACTOR, "l1", "askmaster len=2001");
    expect((await finished("l1")).body).toMatchObject({ status: "done", result: "Done l1: question is longer than 2000 characters" });
    const relay = requests("relay")[0].params as RelayEntry;
    expect(relay.results).toEqual([{ content: [{ type: "text", text: "question is longer than 2000 characters" }], isError: true }] as any);
    expect(broker.calls.filter(call => call.tool === "ask_master")).toHaveLength(0);
    broker.assign(ACTOR, "l2", "askmaster len=2000 wait=0");
    expect((await finished("l2")).body).toMatchObject({ status: "done", result: `Done l2: ${timeoutText("40")}` });
    const call = await broker.call("ask_master");
    expect(call.body).toEqual({ ticket_id: "l2", body: "x".repeat(2000), wait_seconds: 0 });
    await until(() => requests("relay").length === 2, "the second relay entry");
  }), 40000);
});
