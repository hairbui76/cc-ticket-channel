// Several tickets at once (TICKET_PARALLEL) in the real adapters, against the fake broker and the fake agents:
// each ticket's stop, crash, timeout and chat is its own, held-back tickets run later, a stop reports them all,
// and agents that die at start do not burn the queue. The scheduler's own rules: ts/lanes.test.ts.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeBroker } from "./testing/fake-broker";

const root = join(import.meta.dir, "..");
// Not /tmp: it is an empty tmpfs inside the Claude sandbox.
const fixtures = join(root, ".test-sandbox");
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

type Adapter = {
  args: (agent: string, dir: string) => string[];
  env: (log: string) => Record<string, string>;
  /** What each agent process was told, by the process. */
  heard: (entries: Record<string, any>[]) => { process: string; text: string }[];
};
const adapters: Record<"claude" | "codex", Adapter> = {
  claude: {
    args: (agent, dir) => ["--claude", agent, "--state-dir", join(dir, "state"), "--stop-grace", "1"],
    env: log => ({ FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_SLOW_MS: "60000", FAKE_CLAUDE_LOG_RECEIVED: "1", CLAUDE_CODE_OAUTH_TOKEN: "fake-oauth-token-value" }),
    heard: entries => entries.filter(entry => entry.event === "received").map(entry => ({ process: entry.session, text: entry.text })),
  },
  codex: {
    args: (agent, dir) => ["--codex", agent, "--thread-file", join(dir, "state", "B.thread")],
    env: log => ({ FAKE_CODEX_LOG: log, TICKET_FABLE_PROBE_SECONDS: "0" }),
    heard: entries => entries.filter(entry => entry.method === "turn/start" || entry.method === "turn/steer")
      .map(entry => ({ process: entry.run, text: entry.params.input[0].text })),
  },
};

function lab(name: "claude" | "codex") {
  mkdirSync(fixtures, { recursive: true });
  const dir = mkdtempSync(join(fixtures, `lanes-${name}-`));
  const broker = new FakeBroker();
  cleanup.push(() => broker.stop(), () => rmSync(dir, { recursive: true, force: true }));
  const adapter = adapters[name], log = join(dir, "agent.log"), agent = join(dir, `fake-${name}`), free = join(dir, "free-mb"), preload = join(dir, "machine.ts");
  writeFileSync(join(dir, "B.token"), "test-token-B\n");
  const env = adapter.env(log);
  writeFileSync(agent, `#!/bin/sh
if [ -e '${dir}/broken' ]; then echo "warming up" >&2; echo "fatal: cannot open the login" >&2; exit 1; fi
${Object.entries(env).filter(([key]) => key.startsWith("FAKE_")).map(([key, value]) => `export ${key}='${value}'`).join("\n")}
exec "${process.execPath}" "${join(import.meta.dir, "testing", `fake-${name}.ts`)}" "$@"
`);
  chmodSync(agent, 0o700);
  writeFileSync(free, "9000");
  // The guard reads this file instead of the test machine's memory and load.
  writeFileSync(preload, `import { readFileSync } from "node:fs";
import { machine } from ${JSON.stringify(join(import.meta.dir, "lanes.ts"))};
Object.assign(machine, { freeMb: () => Number(readFileSync(${JSON.stringify(free)}, "utf8")), load: () => 0 });
`);
  const start = (lanes: number, ...args: string[]) => {
    const own = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("TICKET_") && key !== "CODEX_HOME" && key !== "ANTHROPIC_API_KEY"));
    const worker = Bun.spawn(["bun", "--preload", preload, `ts/${name}-worker.ts`, "--actor", "B", "--broker", broker.url, "--token-file", join(dir, "B.token"),
      "--cwd", dir, "--parallel", String(lanes), ...adapter.args(agent, dir), ...args],
      { cwd: root, stdout: "ignore", stderr: "ignore", env: { ...own, HOME: dir, ...env, TICKET_PARALLEL_START_SPACING_MS: "50" } });
    cleanup.push(async () => { worker.kill("SIGKILL"); await worker.exited; });
    return worker;
  };
  const heard = () => {
    const text = existsSync(log) ? readFileSync(log, "utf8") : "";
    return adapter.heard(text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map(line => JSON.parse(line)));
  };
  const until = async (check: () => boolean, what: string) => {
    for (const end = performance.now() + 15000; !check(); await Bun.sleep(20)) if (performance.now() > end) throw new Error(`Timed out waiting for ${what}`);
  };
  /** The process that got a ticket's text. */
  const processOf = (text: string) => heard().find(entry => entry.text.includes(text))?.process;
  /** Assigns tickets that run until they are stopped, and waits until the agents have them. */
  const running = async (...ids: string[]) => {
    for (const id of ids) broker.assign("B", id, `slow hold body-${id}`);
    await until(() => ids.every(id => processOf(`body-${id}`)), `${ids} to run`);
  };
  const finishes = () => broker.calls.filter(call => call.tool === "finish_task").map(call => call.body);
  const finished = (id: string) => broker.call("finish_task", call => call.body.id === id, 15000).then(call => String(call.body.result));
  const claims = () => broker.calls.filter(call => call.tool === "claim_task").map(call => call.body.id);
  return { dir, broker, free, start, heard, until, processOf, running, finishes, finished, claims };
}

for (const name of ["claude", "codex"] as const) describe(`${name} lanes`, () => {
  test("three at once in processes of their own; chat reaches the named ticket; Stop ends only its ticket", async () => {
    const { broker, start, heard, processOf, running, finishes, finished, until } = lab(name);
    start(3);
    await broker.connected();
    await running("a", "b", "c");
    expect(new Set(["a", "b", "c"].map(id => processOf(`body-${id}`))).size).toBe(3);
    broker.message("B", "for b only", { ticket_id: "b" });
    await until(() => processOf("for b only") !== undefined, "the chat message");
    expect(processOf("for b only")).toBe(processOf("body-b"));
    broker.message("B", "for whom");
    const reply = await broker.call("reply", call => String(call.body.body).includes("tickets are running"));
    expect(String(reply.body.body)).toContain("(a, b, c)");
    broker.stopTicket("b");
    expect(await finished("b")).toStartWith("Stopped by operator");
    // Its lane is free again, and the others still listen.
    await running("d");
    broker.message("B", "still there, c", { ticket_id: "c" });
    await until(() => processOf("still there, c") !== undefined, "the second message");
    expect(processOf("still there, c")).toBe(processOf("body-c"));
    expect(heard().some(entry => entry.text.includes("for whom"))).toBe(false);
    expect(finishes().map(body => body.id)).toEqual(["b"]);
  }, 45000);

  test("a crash, and then a timeout, of one ticket leaves the others", async () => {
    const { broker, start, running, finishes, finished } = lab(name);
    start(3, "--timeout", "5");
    await broker.connected();
    await running("a");
    await Bun.sleep(1500); // Real seconds: a must time out well before b.
    await running("b");
    broker.assign("B", "c", "crash die");
    expect(await finished("c")).toMatch(/exited|ended|stopped/);
    expect(finishes().length).toBe(1);
    expect(await finished("a")).toContain("imed out");
    expect(finishes().map(body => body.id)).toEqual(["c", "a"]);
    await broker.roundTrip();
    expect(await finished("b")).toContain("imed out");
  }, 45000);

  test("overlapping paths and a continued ticket wait and then run; the guard holds back and lets go", async () => {
    const { broker, free, start, running, processOf, finished, claims, until } = lab(name);
    start(4);
    await broker.connected();
    broker.assign("B", "a", "slow hold body-a", undefined, { paths: ["ts/**"] });
    broker.assign("B", "same", "slow hold body-same", undefined, { paths: ["ts/core.ts"] });
    broker.assign("B", "next", "slow hold body-next", undefined, { continue_of: "a" });
    await running("other");
    expect(claims()).toEqual(["a", "other"]);
    writeFileSync(free, "2999");
    broker.stopTicket("a");
    await finished("a");
    await broker.roundTrip();
    broker.assign("B", "last", "slow hold body-last");
    await Bun.sleep(300);
    expect(claims()).toEqual(["a", "other"]);
    writeFileSync(free, "3000");
    broker.push({ kind: "assigned", id: "one-more", worker: "B", status: "queued" });
    await until(() => ["same", "next", "last"].every(id => processOf(`body-${id}`)), "the held tickets");
    expect(claims()).toEqual(["a", "other", "same", "next", "last"]);
  }, 45000);

  test("SIGTERM reports every running ticket within the grace, releases the pin and exits 0", async () => {
    const { broker, start, running, finishes, claims } = lab(name);
    const worker = start(3);
    await broker.connected();
    await running("a", "b", "c");
    broker.assign("B", "queued", "slow hold");
    const since = performance.now();
    worker.kill("SIGTERM");
    expect(await worker.exited).toBe(0);
    expect(performance.now() - since).toBeLessThan(15000);
    expect(finishes().map(body => [body.id, body.status]).sort()).toEqual([["a", "failed"], ["b", "failed"], ["c", "failed"]]);
    for (const body of finishes()) expect(String(body.result)).toStartWith("worker stopped");
    expect(claims()).toEqual(["a", "b", "c"]);
    expect(broker.releases.length).toBe(1);
  }, 45000);

  test("a reset stops all running tickets and reports none", async () => {
    const { broker, start, running, finishes } = lab(name);
    const worker = start(2);
    await broker.connected();
    await running("a", "b");
    broker.closeAll(4000, "session reset");
    expect(await worker.exited).toBe(3);
    expect(finishes()).toEqual([]);
  }, 45000);

  test("three agents that die at start stop the claims: the rest stays queued, with the reason", async () => {
    const { dir, broker, start, running, finished, claims } = lab(name);
    start(2);
    await broker.connected();
    // It started before the trouble and goes on. Codex's first App Server lives as long as the worker: the others die.
    await running("a");
    writeFileSync(join(dir, "broken"), "");
    for (let i = 0; i < 8; i++) broker.assign("B", `t${i}`, "quick");
    expect(await finished("t0")).toContain("fatal: cannot open the login");
    await finished("t2");
    await broker.until(() => broker.usage.some(post => post.body.blocked), 15000, "the blocked report");
    const blocked = broker.usage.find(post => post.body.blocked)!.body.blocked as Record<string, unknown>;
    expect(String(blocked.message)).toContain("3 tickets in a row failed");
    expect(String(blocked.message)).toContain("fatal: cannot open the login");
    await Bun.sleep(300);
    expect(claims()).toEqual(["a", "t0", "t1", "t2"]);
  }, 45000);
});

test("codex: three tickets that take the only App Server with them stop the claims of the next worker process", async () => {
  const { broker, start, finished, claims } = lab("codex");
  for (const id of ["t0", "t1", "t2"]) {
    await broker.until(() => broker.connections.length === 0, 15000, "the last worker's disconnect");
    const worker = start(1);
    await broker.connected();
    broker.assign("B", id, "die");
    expect(await finished(id)).toContain("Codex App Server exited (exit code 3)");
    expect(await worker.exited).toBe(1);
  }
  start(1);
  await broker.connected();
  broker.assign("B", "t3", "quick");
  await broker.until(() => broker.usage.some(post => post.body.blocked), 15000, "the blocked report");
  expect(claims()).toEqual(["t0", "t1", "t2"]);
}, 45000);

test("codex: the first App Server's death fails its ticket only; the others finish before the worker exits", async () => {
  const { broker, start, running, finishes, finished, claims } = lab("codex");
  const worker = start(3);
  await broker.connected();
  broker.assign("B", "first", "die-on-interrupt hold");
  await running("b");
  broker.stopTicket("first");
  await finished("first");
  broker.message("B", "finish", { ticket_id: "b" });
  await finished("b");
  expect(await worker.exited).toBe(1);
  expect(finishes().map(body => [body.id, body.status])).toEqual([["first", "failed"], ["b", "done"]]);
  expect(claims()).toEqual(["first", "b"]);
}, 45000);
