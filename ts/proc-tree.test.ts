import { expect, spyOn, test } from "bun:test";
import { closeSync, constants as fsConstants, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync,
  writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "./agy-usage";
import { configureProcTree, isSubreaper, ProcTree, registeredKind } from "./proc-tree";
import { pidnsArgv } from "./session-pidns";
import { waitFor as waitForCondition } from "./testing";

test.skipIf(process.platform !== "linux")("stop finds a setsid grandchild and a reparented loop, leaving an unrelated process alive", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ticket-proc-tree-"));
  const tree = new ProcTree();
  const unrelated = Bun.spawn(["sleep", "120"], { env: new ProcTree().env(process.env) });
  const root = Bun.spawn(["sh", "-c", `
    setsid sh -c '
      trap "" TERM
      echo "$$" > detached.pid
      exec env -i PATH="$PATH" sleep 120
    ' </dev/null >/dev/null 2>&1 &
    sh -c 'timeout 120 sh -c "$1" </dev/null >/dev/null 2>&1 &' sh '
      echo "$$" > loop.pid
      while :; do sleep 1; done
    '
    exec sleep 120
  `], { cwd: dir, env: tree.env(process.env), detached: true } as Parameters<typeof Bun.spawn>[1]); // As every root is spawned.
  tree.attach(root.pid);

  const fixturePids = () => readdirSync("/proc").filter(name => /^\d+$/.test(name)).map(Number).filter(pid => {
    try { return readlinkSync(`/proc/${pid}/cwd`) === dir; }
    catch { return false; }
  });
  try {
    const pidFrom = (name: string) => {
      const file = join(dir, name);
      return existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;
    };
    const parentOf = (pid: number) => {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    };
    const ready = () => {
      try {
        const detached = pidFrom("detached.pid");
        const loop = pidFrom("loop.pid");
        return detached > 0 && loop > 0 &&
          parentOf(detached) === root.pid && readlinkSync(`/proc/${detached}/exe`).endsWith("/sleep") &&
          parentOf(parentOf(loop)) !== root.pid;
      } catch { return false; }
    };
    await waitFor(ready, "the detached and orphaned fixtures");
    expect(fixturePids()).toEqual(expect.arrayContaining([pidFrom("detached.pid"), pidFrom("loop.pid")]));

    await tree.stop(100, root.exited);
    expect(await root.exited).toBeGreaterThan(0);
    expect(fixturePids()).toEqual([]);
    expect(() => process.kill(unrelated.pid, 0)).not.toThrow();
  } finally {
    for (const pid of fixturePids()) {
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
    unrelated.kill("SIGKILL");
    await Promise.all([root.exited, unrelated.exited]);
    rmSync(dir, { recursive: true, force: true });
  }
});

// A fake sandbox: a process named "bwrap" (the comm comes from the script's name) that, like bwrap
// --die-with-parent, SIGKILLs its child at once when it gets a TERM. The child takes its grace on TERM.
test.skipIf(process.platform !== "linux")("the TERM phase skips bwrap, so the session inside gets its grace; the KILL sweep still kills bwrap", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ticket-proc-tree-bwrap-"));
  const bwrap = join(dir, "bwrap");
  writeFileSync(bwrap, `#!/bin/sh
"$@" &
child=$!
echo "$$" > bwrap.pid
trap 'echo bwrap-term >> events; kill -KILL "$child"; exit 143' TERM
wait "$child"
# A TERM-ignoring session keeps bwrap waiting, as the real one does.
while kill -0 "$child" 2>/dev/null; do sleep 0.05; done
`, { mode: 0o700 });
  const session = (ignoreTerm: boolean) => `
echo "$$" > session.pid
trap '${ignoreTerm ? "echo session-ignored >> events" : "echo session-term >> events; sleep 0.2; echo session-graceful >> events; exit 0"}' TERM
while :; do sleep 0.05; done
`;
  const pids = (name: string) => existsSync(join(dir, name)) ? Number(readFileSync(join(dir, name), "utf8")) : 0;
  const alive = (pid: number) => { try { process.kill(pid, 0); return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1][0] !== "Z"; } catch { return false; } };
  const events = () => existsSync(join(dir, "events")) ? readFileSync(join(dir, "events"), "utf8").trim().split("\n") : [];
  const run = async (ignoreTerm: boolean) => {
    rmSync(join(dir, "events"), { force: true });
    for (const name of ["bwrap.pid", "session.pid"]) rmSync(join(dir, name), { force: true });
    const tree = new ProcTree();
    const root = Bun.spawn([bwrap, "sh", "-c", session(ignoreTerm)], { cwd: dir, env: tree.env(process.env) });
    tree.attach(root.pid);
    try {
      await waitFor(() => Boolean(pids("bwrap.pid") && pids("session.pid")), "the fake sandbox");
      expect(readFileSync(`/proc/${root.pid}/comm`, "utf8").trim()).toBe("bwrap");
      const started = performance.now();
      await tree.stop(ignoreTerm ? 400 : 2000, root.exited);
      await root.exited;
      return { elapsed: performance.now() - started, bwrapPid: pids("bwrap.pid"), sessionPid: pids("session.pid") };
    } finally {
      root.kill("SIGKILL");
      for (const name of ["bwrap.pid", "session.pid"]) if (pids(name)) try { process.kill(pids(name), "SIGKILL"); } catch { /* gone */ }
    }
  };
  try {
    // The session finishes its grace work; bwrap never sees the TERM and exits after its child.
    const graceful = await run(false);
    expect(events()).toEqual(["session-term", "session-graceful"]);
    expect(alive(graceful.bwrapPid) || alive(graceful.sessionPid)).toBe(false);
    // A session that ignores TERM: after the grace, the KILL sweep kills it and bwrap (still no TERM).
    const stubborn = await run(true);
    expect(events()).toEqual(["session-ignored"]);
    expect(stubborn.elapsed).toBeGreaterThanOrEqual(390);
    expect(alive(stubborn.bwrapPid) || alive(stubborn.sessionPid)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** The state letter of a pid (Z for a zombie), or undefined once it is gone. */
function stateOf(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2)[0];
  } catch { return undefined; }
}
const running = (pid: number) => { const state = stateOf(pid); return state !== undefined && state !== "Z"; };
const waitFor = (check: () => boolean, what: string, timeoutMs = 3000) =>
  waitForCondition(check, what, { timeoutMs });

function runningSleep(pid: number) {
  try { return readlinkSync(`/proc/${pid}/exe`).endsWith("/sleep"); }
  catch { return false; }
}

test("never reads /proc/<pid>/environ", () => {
  // The old ProcTree matched any same-uid process whose /proc/<pid>/environ held its tag.
  expect(readFileSync(join(import.meta.dir, "proc-tree.ts"), "utf8")).not.toMatch(/\/environ\b/);
});

test.skipIf(process.platform !== "linux")("a process outside the tree that carries the same tag survives stop", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ticket-proc-tree-tag-"));
  const tree = new ProcTree(() => {}, "shared-tag");
  // Started before the tree, detached and orphaned at once: it carries the tree's tag in its environment.
  const outsider = Bun.spawn(["sh", "-c", 'setsid sh -c \'echo "$$" > outsider.pid; exec sleep 120\' </dev/null >/dev/null 2>&1 &'],
    { cwd: dir, env: tree.env(process.env) });
  await outsider.exited;
  await waitFor(() => existsSync(join(dir, "outsider.pid")) && readFileSync(join(dir, "outsider.pid"), "utf8").trim() !== "", "the outsider");
  const pid = Number(readFileSync(join(dir, "outsider.pid"), "utf8"));
  let root: ReturnType<typeof Bun.spawn> | undefined;
  try {
    await waitFor(() => runningSleep(pid), "the outsider to exec sleep");
    root = Bun.spawn(["sleep", "120"], { env: tree.env(process.env), detached: true } as Parameters<typeof Bun.spawn>[1]);
    tree.attach(root.pid);
    expect(running(pid)).toBe(true);
    await tree.stop(100, root.exited);
    await root.exited;
    expect(running(pid)).toBe(true);
  } finally {
    try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    root?.kill("SIGKILL");
    await root?.exited;
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")("the worker is a child subreaper: an escape that keeps the session is found and reaped; one that left it before any scan is left alone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ticket-proc-tree-reaper-"));
  const tree = new ProcTree();
  expect(isSubreaper()).toBe(true);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  // setsid -f: the forking parent exits at once, before any scan, and the process leaves the session:
  // nothing proves it belongs to the session. The second one (nohup-like, no setsid) keeps the
  // session's id, which proves it while the session's leader holds that pid. env -i drops every marker.
  const root = Bun.spawn(["sh", "-c", `
    setsid -f env -i sh -c 'echo "$$" > leader.pid; exec sleep 120' </dev/null >/dev/null 2>&1
    sh -c 'env -i sh -c "echo \\$\\$ > member.pid; exec sleep 120" </dev/null >/dev/null 2>&1 &'
    exec sleep 120
  `], { cwd: dir, env: tree.env(process.env), detached: true } as Parameters<typeof Bun.spawn>[1]);
  tree.attach(root.pid);
  const pidFrom = (name: string) => existsSync(join(dir, name)) ? Number(readFileSync(join(dir, name), "utf8")) : 0;
  try {
    await waitFor(() => pidFrom("leader.pid") > 0 && pidFrom("member.pid") > 0, "the escaped processes");
    const leader = pidFrom("leader.pid");
    const member = pidFrom("member.pid");
    // Both were reparented to this process (the subreaper), not to init.
    await waitFor(() => parentOf(leader) === process.pid && parentOf(member) === process.pid, "the reparenting");
    await tree.stop(100, root.exited);
    await root.exited;
    expect(running(member)).toBe(false);
    expect(stateOf(member)).toBeUndefined(); // killed and reaped: no zombie left
    expect(running(leader)).toBe(true);
    const leftAlone = errors.mock.calls.map(call => String(call[0])).filter(line => line.includes(`pid ${leader} `));
    expect(leftAlone).toHaveLength(1);
    expect(leftAlone[0]).toContain("cannot be attributed to a session");
    // Once it ends on its own, its zombie is reaped too (it is not one Bun spawned).
    process.kill(leader, "SIGKILL");
    await waitFor(() => stateOf(leader) === undefined, "the leader's zombie to be reaped");
  } finally {
    errors.mockRestore();
    for (const name of ["leader.pid", "member.pid"]) if (pidFrom(name)) try { process.kill(pidFrom(name), "SIGKILL"); } catch { /* gone */ }
    root.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

const parentOf = (pid: number) => {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
};
/** The zombie children of this process (the worker). */
function zombieChildren(): number[] {
  const children = readdirSync(`/proc/${process.pid}/task`).flatMap(task => {
    try { return readFileSync(`/proc/${process.pid}/task/${task}/children`, "utf8").split(" ").filter(Boolean).map(Number); }
    catch { return []; }
  });
  return children.filter(pid => stateOf(pid) === "Z");
}

test.skipIf(process.platform !== "linux")("a helper like agy usage (and its children) survives a ticket cancel and a stop; the session's escaped double fork is killed and reaped", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ticket-proc-tree-helper-"));
  const tree = new ProcTree();
  const errors = spyOn(console, "error").mockImplementation(() => {});
  // A persistent agent (spawned like the ACP agent) whose tool double-forks: the middle process lives
  // long enough for the periodic scan to see the grandchild, then exits, so the worker adopts it.
  const root = Bun.spawn(["sh", "-c", `
    sh -c 'setsid sh -c "echo \\$\\$ > escaped.pid; exec sleep 120" </dev/null >/dev/null 2>&1 & sleep 2.5' </dev/null >/dev/null 2>&1 &
    exec sleep 120
  `], { cwd: dir, env: tree.env(process.env), detached: true } as Parameters<typeof Bun.spawn>[1]);
  tree.attach(root.pid);
  try {
    await waitFor(() => runningSleep(root.pid), "the session fixture to exec sleep");
  } catch (error) {
    errors.mockRestore();
    await tree.stop(100, root.exited);
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  // The helper starts after the session, as the periodic agy usage check does, with a child and an
  // adopted (setsid -f) descendant of its own.
  const helper = runCommand(["sh", "-c", `
    echo "$$" > helper.pid
    sh -c 'echo "$$" > helper-child.pid; exec sleep 120' </dev/null >/dev/null 2>&1 &
    setsid -f sh -c 'echo "$$" > helper-adopted.pid; exec sleep 120' </dev/null >/dev/null 2>&1
    exec sleep 120
  `], { cwd: dir, timeoutMs: 60_000 });
  const pidFrom = (name: string) => existsSync(join(dir, name)) ? Number(readFileSync(join(dir, name), "utf8")) : 0;
  const helpers = () => ["helper.pid", "helper-child.pid", "helper-adopted.pid"].map(pidFrom);
  try {
    await waitFor(() => pidFrom("escaped.pid") > 0 && helpers().every(pid => pid > 0), "the fixtures");
    const escaped = pidFrom("escaped.pid");
    // Every process the worker spawns is registered with its kind.
    expect(registeredKind(root.pid)).toBe("session");
    expect(registeredKind(pidFrom("helper.pid"))).toBe("helper");
    expect(registeredKind(pidFrom("helper-adopted.pid"))).toBeUndefined();
    await waitFor(() => parentOf(escaped) === process.pid && parentOf(pidFrom("helper-adopted.pid")) === process.pid, "the reparenting", 6000);
    // The ticket cancel: the agent stays, its descendants go.
    await tree.cleanDescendants(100);
    expect(running(root.pid)).toBe(true);
    expect(running(escaped)).toBe(false);
    await waitFor(() => stateOf(escaped) === undefined, "the escaped process's zombie to be reaped");
    for (const pid of helpers()) expect(running(pid)).toBe(true);
    // Stopping the agent leaves the helper alone too.
    await tree.stop(100, root.exited);
    await root.exited;
    for (const pid of helpers()) expect(running(pid)).toBe(true);
    // Bun still owns the helper's exit status: runCommand reports its end normally.
    process.kill(-pidFrom("helper.pid"), "SIGKILL");
    expect((await helper).code).toBeNull();
    expect(errors.mock.calls.map(call => String(call[0])).join("\n")).not.toContain(`pid ${pidFrom("helper.pid")} `);
  } finally {
    errors.mockRestore();
    for (const pid of [pidFrom("escaped.pid"), ...helpers()]) if (pid) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    root.kill("SIGKILL");
    await helper;
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")("20 quick cancels in a row leave no zombie child of the worker", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ticket-proc-tree-zombies-"));
  const tree = new ProcTree();
  const errors = spyOn(console, "error").mockImplementation(() => {});
  // Each tool call detaches a short-lived session leader at once (orphaned before any scan) and one the
  // cancel finds below the tool.
  writeFileSync(join(dir, "tool.sh"), `
setsid -f sh -c 'sleep 0.1' </dev/null >/dev/null 2>&1
setsid sh -c 'exec sleep 120' </dev/null >/dev/null 2>&1 &
echo "$$" > "tool-$1.pid"
exec sleep 120
`);
  const root = Bun.spawn(["sh", "-c", `while read i; do sh ./tool.sh "$i" </dev/null >/dev/null 2>&1 & done`],
    { cwd: dir, env: tree.env(process.env), stdin: "pipe", detached: true } as Parameters<typeof Bun.spawn>[1]);
  tree.attach(root.pid);
  try {
    for (let i = 1; i <= 20; i++) {
      (root.stdin as Bun.FileSink).write(`${i}\n`);
      (root.stdin as Bun.FileSink).flush();
      await waitFor(() => existsSync(join(dir, `tool-${i}.pid`)) && readFileSync(join(dir, `tool-${i}.pid`), "utf8").trim() !== "", `tool ${i}`);
      await tree.cleanDescendants(20);
    }
    expect(running(root.pid)).toBe(true);
    await waitFor(() => zombieChildren().length === 0, "no zombie children of the worker", 4000);
  } finally {
    errors.mockRestore();
    root.kill("SIGKILL");
    await root.exited;
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")("a child of the worker it spawned itself (its own session, or a detached one started before the tree) is never taken", async () => {
  const tree = new ProcTree();
  const helper = Bun.spawn(["sleep", "120"]);
  const detachedHelper = Bun.spawn(["sleep", "120"], { detached: true } as Parameters<typeof Bun.spawn>[1]);
  let root: ReturnType<typeof Bun.spawn> | undefined;
  try {
    await waitFor(() => runningSleep(helper.pid) && runningSleep(detachedHelper.pid), "both helper processes to exec sleep");
    root = Bun.spawn(["sleep", "120"], { env: tree.env(process.env), detached: true } as Parameters<typeof Bun.spawn>[1]);
    tree.attach(root.pid);
    await tree.stop(100, root.exited);
    expect(running(helper.pid)).toBe(true);
    expect(running(detachedHelper.pid)).toBe(true);
    // Bun still owns their exit status: it reports them normally.
    helper.kill("SIGKILL");
    detachedHelper.kill("SIGKILL");
    expect(await helper.exited).not.toBe(0);
    expect(await detachedHelper.exited).not.toBe(0);
  } finally {
    helper.kill("SIGKILL");
    detachedHelper.kill("SIGKILL");
    root?.kill("SIGKILL");
    await Promise.all([helper.exited, detachedHelper.exited, root?.exited]);
  }
});

// ---------------------------------------------------------------- Goal 14: an agent in a bwrap pid namespace

const hasBwrap = process.platform === "linux" && existsSync("/usr/bin/bwrap");

// The fake persistent agent: answers "ping" with "pong"; on "spawn" it detaches a TERM-ignoring setsid sleep,
// a nohup sleep and a double fork, each orphaned at once (the intermediate shell exits), as a ticket's shell
// commands can. The detached sleeps sleep 121 s, so they are told apart from anything else in the fixture dir.
const AGENT = `while read -r cmd; do
  case $cmd in
    spawn)
      sh -c 'setsid sh -c "trap \\"\\" TERM; exec sleep 121" </dev/null >/dev/null 2>&1 &'
      sh -c 'nohup sleep 121 </dev/null >/dev/null 2>&1 &'
      sh -c 'sh -c "setsid sh -c \\"exec sleep 121\\" </dev/null >/dev/null 2>&1 &" &'
      echo spawned ;;
    racer)
      # A tool that, once released through racer.fifo, double-forks (a TERM-ignoring sleep 122) and exits.
      sh -c 'trap "" TERM; read -r _ < racer.fifo; sleep 122 </dev/null >/dev/null 2>&1 & exit 0' </dev/null >/dev/null 2>&1 &
      echo raced ;;
    racer-setsid)
      # A tool with a detached (setsid) TERM-ignoring child, sleep 123; once released it exits, orphaning it.
      sh -c 'trap "" TERM; setsid sh -c "trap \\"\\" TERM; exec sleep 123" </dev/null >/dev/null 2>&1 & read -r _ < racer.fifo; exit 0' </dev/null >/dev/null 2>&1 &
      echo raced ;;
    lone)
      # One detached TERM-ignoring sleep 125 (setsid, orphaned at once).
      sh -c 'setsid sh -c "trap \\"\\" TERM; exec sleep 125" </dev/null >/dev/null 2>&1 &'
      echo detached ;;
    ping) echo pong ;;
  esac
done
`;

type Fixture = { pid: number; parent: number; comm: string; cmdline: string };
function fixturesIn(dir: string): Fixture[] {
  return readdirSync("/proc").filter(name => /^\d+$/.test(name)).map(Number).flatMap(pid => {
    try {
      if (readlinkSync(`/proc/${pid}/cwd`) !== dir) return [];
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return [{ pid, parent: Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]), comm: stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")")),
        cmdline: readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim() }];
    } catch { return []; }
  });
}
const detachedIn = (dir: string) => fixturesIn(dir).filter(p => p.cmdline === "sleep 121");

/** Spawn the fake agent as an adapter does (detached, with the tree's tag), optionally through the wrapper. */
function startAgent(dir: string, tree: ProcTree, wrapped: boolean) {
  writeFileSync(join(dir, "agent.sh"), AGENT);
  const argv = ["sh", join(dir, "agent.sh")];
  const proc = Bun.spawn(wrapped ? pidnsArgv(argv) : argv, {
    cwd: dir, env: tree.env(process.env), stdin: "pipe", stdout: "pipe", detached: true,
  } as Parameters<typeof Bun.spawn>[1]) as ReturnType<typeof Bun.spawn<"pipe", "pipe", "inherit">>;
  tree.attach(proc.pid);
  const reader = proc.stdout.getReader();
  let buffered = "";
  const ask = async (cmd: string) => {
    proc.stdin.write(`${cmd}\n`);
    proc.stdin.flush();
    while (!buffered.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) throw new Error("the agent closed its stdout");
      buffered += new TextDecoder().decode(value);
    }
    const line = buffered.slice(0, buffered.indexOf("\n"));
    buffered = buffered.slice(line.length + 1);
    return line;
  };
  return { proc, ask };
}

test.skipIf(!hasBwrap)("a bwrap pid-namespace agent: per-ticket cleanup (stop, then timeout) spares the spine and kills what a ticket detached; agent stop kills it all", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ticket-proc-tree-pidns-"));
  const tree = new ProcTree();
  const { proc, ask } = startAgent(dir, tree, true);
  try {
    expect(await ask("ping")).toBe("pong");
    // The spine: outer bwrap (the root), the namespace init (an inner bwrap), the agent (the init's child).
    const init = fixturesIn(dir).find(p => p.parent === proc.pid)!;
    expect(init.comm).toBe("bwrap");
    const agent = fixturesIn(dir).find(p => p.parent === init.pid)!;
    expect(agent.cmdline).toBe(`sh ${join(dir, "agent.sh")}`);
    const spine = [proc.pid, init.pid, agent.pid];

    for (const cleanup of ["stop", "timeout"]) { // both run cleanDescendants in the adapters
      expect(await ask("spawn")).toBe("spawned");
      // The exact gap: orphaned at once, setsid, never in the worker's tree as a child of the agent. Inside the
      // namespace they are reparented to its init, not to the worker.
      await waitFor(() => detachedIn(dir).length === 3 && detachedIn(dir).every(p => p.parent === init.pid), `the detached sleeps (${cleanup})`, 3000);
      await tree.cleanDescendants(100);
      expect(detachedIn(dir)).toEqual([]);
      expect(fixturesIn(dir).map(p => p.pid).sort((a, b) => a - b)).toEqual([...spine].sort((a, b) => a - b));
      expect(await ask("ping")).toBe("pong");
    }

    // Agent shutdown: the agent gets TERM (bwrap does not), the KILL sweep removes the rest: nothing remains.
    expect(await ask("spawn")).toBe("spawned");
    await waitFor(() => detachedIn(dir).length === 3, "the detached sleeps (agent stop)", 3000);
    await tree.stop(100, proc.exited);
    await proc.exited;
    await waitFor(() => fixturesIn(dir).length === 0, "the namespace to be empty", 2000);
  } finally {
    for (const { pid } of fixturesIn(dir)) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    proc.kill("SIGKILL");
    await proc.exited;
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Whether pid waits in open() for a fifo's writer. */
const blockedOnFifo = (pid: number) => { try { return readFileSync(`/proc/${pid}/wchan`, "utf8") === "wait_for_partner"; } catch { return false; } };

/**
 * Stage the race of the final sweep: once armed, the first time the walk has read the children of newParent
 * (the namespace init, or the worker), release the racer, which exits, and wait (inside the walk) until its
 * orphan (cmdline orphanCmd, in dir) has been reparented to newParent. The walk then reaches the racer only
 * after the orphan has left it.
 */
function armReparentRace(dir: string, newParent: number, orphanCmd: string) {
  const state = { fired: false, orphan: 0 };
  configureProcTree({ afterChildren: pid => {
    if (state.fired || pid !== newParent) return;
    state.fired = true;
    // Non-blocking: with no racer reading (already gone) the open fails instead of hanging the walk.
    const fifo = openSync(join(dir, "racer.fifo"), fsConstants.O_WRONLY | fsConstants.O_NONBLOCK);
    try { writeSync(fifo, "go\n"); } finally { closeSync(fifo); }
    const deadline = performance.now() + 3000;
    while (performance.now() < deadline) {
      const orphan = fixturesIn(dir).find(p => p.cmdline === orphanCmd && p.parent === newParent);
      if (orphan) { state.orphan = orphan.pid; return; }
      Bun.sleepSync(5);
    }
  } });
  return state;
}

test.skipIf(!hasBwrap)("the final sweep finds a process reparented to the namespace init while it ran (a double fork between reading the init's children and scanning its old parent)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ticket-proc-tree-race-"));
  expect(Bun.spawnSync(["mkfifo", join(dir, "racer.fifo")]).exitCode).toBe(0);
  configureProcTree({ scanMs: 60_000 }); // no periodic sweep may take the staged one's place
  const tree = new ProcTree();
  const { proc, ask } = startAgent(dir, tree, true);
  try {
    expect(await ask("ping")).toBe("pong");
    const init = fixturesIn(dir).find(p => p.parent === proc.pid)!;
    const agent = fixturesIn(dir).find(p => p.parent === init.pid)!;
    expect(await ask("racer")).toBe("raced");
    // Blocked opening the fifo (so its TERM trap is set): a child of the agent.
    await waitFor(() => fixturesIn(dir).some(p => p.parent === agent.pid && blockedOnFifo(p.pid)), "the racer");
    // The TERM phase runs at once (the racer ignores TERM); the race is staged in the KILL sweep after the grace.
    const cleaning = tree.cleanDescendants(100);
    const race = armReparentRace(dir, init.pid, "sleep 122");
    await cleaning;
    configureProcTree({ afterChildren: null });
    expect(race.fired).toBe(true);
    expect(race.orphan).toBeGreaterThan(0);
    await waitFor(() => !running(race.orphan), "the reparented orphan to be killed", 1000);
    expect(await ask("ping")).toBe("pong");
  } finally {
    configureProcTree({ afterChildren: null, scanMs: 1000 });
    for (const { pid } of fixturesIn(dir)) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    proc.kill("SIGKILL");
    await proc.exited;
    await waitFor(() => fixturesIn(dir).length === 0, "the race fixture's processes to be gone", 2000);
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")("a known process reparented to the worker while the final sweep ran stays the tree's and is killed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ticket-proc-tree-race-reaper-"));
  expect(Bun.spawnSync(["mkfifo", join(dir, "racer.fifo")]).exitCode).toBe(0);
  configureProcTree({ scanMs: 60_000 });
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const tree = new ProcTree();
  const { proc, ask } = startAgent(dir, tree, false);
  try {
    expect(await ask("racer-setsid")).toBe("raced");
    // The setsid sleep runs below the racer, a child of the agent: a sweep sees it in the tree.
    await waitFor(() => {
      const racer = fixturesIn(dir).find(p => p.parent === proc.pid);
      return !!racer && blockedOnFifo(racer.pid) && fixturesIn(dir).some(p => p.cmdline === "sleep 123" && p.parent === racer.pid);
    }, "the racer and its setsid child");
    tree.observe();
    const cleaning = tree.cleanDescendants(100);
    const race = armReparentRace(dir, process.pid, "sleep 123");
    await cleaning;
    configureProcTree({ afterChildren: null });
    expect(race.fired).toBe(true);
    expect(race.orphan).toBeGreaterThan(0);
    await waitFor(() => !running(race.orphan), "the reparented setsid child to be killed", 1000);
    expect(running(proc.pid)).toBe(true);
  } finally {
    configureProcTree({ afterChildren: null, scanMs: 1000 });
    errors.mockRestore();
    for (const { pid } of fixturesIn(dir)) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    proc.kill("SIGKILL");
    await proc.exited;
    await waitFor(() => fixturesIn(dir).length === 0, "the race fixture's processes to be gone", 2000);
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(!hasBwrap)("a known live process that the walk omits from two scans in a row is still killed: every known pid alive with the same start time is signalled", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ticket-proc-tree-missed-"));
  configureProcTree({ scanMs: 60_000 }); // only the cleanup's own sweeps walk the tree
  const tree = new ProcTree();
  const { proc, ask } = startAgent(dir, tree, true);
  try {
    expect(await ask("ping")).toBe("pong");
    const init = fixturesIn(dir).find(p => p.parent === proc.pid)!;
    expect(await ask("lone")).toBe("detached");
    await waitFor(() => fixturesIn(dir).some(p => p.cmdline === "sleep 125" && p.parent === init.pid), "the detached sleep");
    const lone = fixturesIn(dir).find(p => p.cmdline === "sleep 125")!.pid;
    // The TERM phase runs synchronously: its walk sees the sleep (which ignores TERM), so the tree knows it.
    const cleaning = tree.cleanDescendants(100);
    // From then on the walk's read of the namespace init's children omits it twice: the KILL sweep and the sweep
    // that would confirm it. Without the known-pid signalling those two quiet sweeps end the cleanup.
    let misses = 0;
    configureProcTree({ afterChildren: (_pid, children) => {
      const at = children.indexOf(lone);
      if (at < 0 || misses >= 2) return;
      children.splice(at, 1);
      misses++;
    } });
    await cleaning;
    configureProcTree({ afterChildren: null });
    expect(misses).toBeGreaterThan(0);
    await waitFor(() => !running(lone), "the omitted sleep to be killed", 1000);
    expect(await ask("ping")).toBe("pong");
  } finally {
    configureProcTree({ afterChildren: null, scanMs: 1000 });
    for (const { pid } of fixturesIn(dir)) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    proc.kill("SIGKILL");
    await proc.exited;
    await waitFor(() => fixturesIn(dir).length === 0, "the fixture's processes to be gone", 2000);
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")("the spine is recorded once at first sight and never re-derived by sorting: an orphan that sorts first (pid wrap, same start tick) never displaces the agent", async () => {
  const startedOf = (pid: number) => { const stat = readFileSync(`/proc/${pid}/stat`, "utf8"); return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]); };
  const stat = (parent: number, comm: string, started: number) => ({ parent, group: 0, session: 0, started, state: "S", comm });
  const snapshot = (entries: [number, ReturnType<typeof stat>][]) => {
    const stats = new Map(entries);
    const children = new Map<number, number[]>();
    for (const [pid, info] of entries) children.set(info.parent, [...(children.get(info.parent) ?? []), pid]);
    // The kernel lists children in no particular order: the orphan first.
    for (const list of children.values()) list.sort((a, b) => a - b);
    return { stats, children };
  };
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const roots: ReturnType<typeof Bun.spawn>[] = [];
  const fakeTree = () => {
    const root = Bun.spawn(["sleep", "120"], { detached: true } as Parameters<typeof Bun.spawn>[1]);
    roots.push(root);
    const tree = new ProcTree();
    tree.attach(root.pid);
    return { tree, root: root.pid, t: startedOf(root.pid) };
  };
  try {
    // Fake pids (above any pid_max, so nothing in /proc answers for them): the namespace init 5_000_000, the
    // agent 5_000_001, an orphan 4_200_000 (pids wrapped), born in the agent's start-time tick, so it sorts
    // ahead of the agent by (start time, pid).
    {
      // Seen first with the agent alone (the watch's first sight right after the spawn), then with the orphan.
      const { tree, root, t } = fakeTree();
      const base: [number, ReturnType<typeof stat>][] = [[root, stat(1, "bwrap", t)], [5_000_000, stat(root, "bwrap", t)], [5_000_001, stat(5_000_000, "codex", t + 1)]];
      tree.update(snapshot(base));
      expect(tree.spineIdentities()).toEqual([[5_000_000, t], [5_000_001, t + 1]]);
      tree.update(snapshot([...base, [4_200_000, stat(5_000_000, "sleep", t + 1)]]));
      expect(tree.spineIdentities()).toEqual([[5_000_000, t], [5_000_001, t + 1]]);
    }
    {
      // First seen only once the orphan was already there: the agent is never left out (both are spared).
      const { tree, root, t } = fakeTree();
      tree.update(snapshot([[root, stat(1, "bwrap", t)], [5_000_000, stat(root, "bwrap", t)], [5_000_001, stat(5_000_000, "codex", t + 1)],
        [4_200_000, stat(5_000_000, "sleep", t + 1)]]));
      expect(tree.spineIdentities()).toContainEqual([5_000_001, t + 1]);
    }
  } finally {
    errors.mockRestore();
    for (const root of roots) { root.kill("SIGKILL"); await root.exited; }
  }
});

test.skipIf(!hasBwrap)("an agent that detached before the first look is still told apart from its orphan: it is pid 2 in the namespace", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ticket-proc-tree-first-"));
  const proc = Bun.spawn(pidnsArgv(["sh", "-c", "sh -c 'setsid sleep 121 </dev/null >/dev/null 2>&1 &'; exec sleep 120"]), { cwd: dir });
  const tree = new ProcTree();
  try {
    // Attach only once the orphan sits next to the agent below the init: the first sight sees both.
    await waitFor(() => detachedIn(dir).length === 1 && fixturesIn(dir).filter(p => p.parent === detachedIn(dir)[0].parent).length === 2, "the orphan next to the agent");
    tree.attach(proc.pid);
    const init = fixturesIn(dir).find(p => p.parent === proc.pid)!;
    const agent = fixturesIn(dir).find(p => p.parent === init.pid && p.cmdline === "sleep 120")!;
    await waitFor(() => tree.spineIdentities().length === 2, "the spine", 2000);
    expect(tree.spineIdentities().map(([pid]) => pid)).toEqual([init.pid, agent.pid]);
    await tree.cleanDescendants(50);
    expect(detachedIn(dir)).toEqual([]);
    expect(running(agent.pid)).toBe(true);
  } finally {
    proc.kill("SIGKILL");
    await proc.exited;
    await waitFor(() => fixturesIn(dir).length === 0, "the fixture's processes to be gone", 2000);
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(!hasBwrap)("a contained agent's spine is recorded right after the spawn (the watch), before the first sweep", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ticket-proc-tree-watch-"));
  configureProcTree({ scanMs: 60_000 });
  const tree = new ProcTree();
  const { proc, ask } = startAgent(dir, tree, true);
  try {
    // No sweep has run (no periodic one, no observe, no cleanup): only the watch can have recorded it.
    await waitFor(() => tree.spineIdentities().length === 2, "the spine", 2000);
    const init = fixturesIn(dir).find(p => p.parent === proc.pid)!;
    const agent = fixturesIn(dir).find(p => p.parent === init.pid)!;
    expect(tree.spineIdentities().map(([pid]) => pid)).toEqual([init.pid, agent.pid]);
    expect(await ask("ping")).toBe("pong");
  } finally {
    configureProcTree({ scanMs: 1000 });
    proc.kill("SIGKILL");
    await proc.exited;
    await waitFor(() => fixturesIn(dir).length === 0, "the watch fixture's processes to be gone", 2000);
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")("control: without the wrapper the same setsid escape survives per-ticket cleanup (the test above can fail)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ticket-proc-tree-nopidns-"));
  const tree = new ProcTree();
  const { proc, ask } = startAgent(dir, tree, false);
  try {
    expect(await ask("spawn")).toBe("spawned");
    // The worker (a child subreaper) adopts the orphans; the two that called setsid cannot be proven the session's.
    await waitFor(() => detachedIn(dir).length === 3 && detachedIn(dir).every(p => p.parent === process.pid), "the adopted sleeps", 3000);
    await tree.cleanDescendants(100);
    expect(detachedIn(dir).length).toBeGreaterThanOrEqual(1);
    expect(await ask("ping")).toBe("pong");
  } finally {
    for (const { pid } of fixturesIn(dir)) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    proc.kill("SIGKILL");
    await proc.exited;
    await waitFor(() => fixturesIn(dir).length === 0, "the control's processes to be gone", 2000);
    rmSync(dir, { recursive: true, force: true });
  }
});

// Goal 24 #41: bubblewrap 0.9.0 clones its namespace init before that init arms its parent-death signal (#633). A fake
// outer bwrap (comm "bwrap", a session leader like every root) clones its "init" only when the test opens a barrier,
// and the test opens it from inside the stop's final walk, right after that walk read the root's children: the clone
// lands after the last snapshot and before the KILL of the outer. Window "gate": the outer is killed before it releases
// the setup gate, so the init blocks forever. Window "armed": the gate is released but the init has no death signal
// yet, so the command runs on. Either way, after stop() the init and its command must be gone.
// Stage "setpriv" (round 2): the root is still `setpriv` (comm) when the TERM sweep's walk reads it; the barrier, opened
// from inside that walk, lets it exec bwrap and clone at once, before the TERM lands. A TERM to the outer bwrap would let
// it die and be reaped (stop's grace waits for that) before any walk saw the init: a wrapper root, known from its launch
// (attach's wrapper flag), never gets TERM.
for (const [stage, window] of [["bwrap", "gate"], ["bwrap", "armed"], ["setpriv", "gate"], ["setpriv", "armed"]] as const) {
  test.skipIf(process.platform !== "linux")(`stop kills a namespace init cloned after the last snapshot (${stage} stage, window ${window}): a wrapper root is never TERMed and is frozen before the final sweep`, async () => {
    const dir = mkdtempSync(join(tmpdir(), `ticket-proc-tree-clone-${stage}-${window}-`));
    for (const fifo of ["clone.fifo", "gate.fifo", "hold.fifo"]) expect(Bun.spawnSync(["mkfifo", join(dir, fifo)]).exitCode).toBe(0);
    const bwrap = join(dir, "bwrap");
    writeFileSync(bwrap, `#!/bin/bash
[ "$2" = now ] || read -r _ < clone.fifo
(
  echo "$BASHPID" > init.tmp && mv init.tmp init.pid
  if [ "$1" = gate ]; then read -r _ < gate.fifo; fi
  sleep infinity &
  echo "$!" > command.tmp && mv command.tmp command.pid
  wait
) &
read -r _ < hold.fifo
`, { mode: 0o700 });
    // The fake setpriv: execs the fake bwrap (which then clones at once) when the barrier opens.
    const setpriv = join(dir, "setpriv");
    writeFileSync(setpriv, `#!/bin/bash
read -r _ < clone.fifo
exec ./bwrap "$1" now
`, { mode: 0o700 });
    configureProcTree({ scanMs: 60_000 });
    const tree = new ProcTree();
    const root = Bun.spawn([stage === "setpriv" ? setpriv : bwrap, window], { cwd: dir, env: tree.env(process.env), detached: true, stdout: "ignore", stderr: "ignore" } as Parameters<typeof Bun.spawn>[1]);
    tree.attach(root.pid, { wrapper: true }); // what the workers pass for a contained session
    const pidIn = (name: string) => existsSync(join(dir, name)) ? Number(readFileSync(join(dir, name), "utf8")) : 0;
    const state = (pid: number) => { try { const stat = readFileSync(`/proc/${pid}/stat`, "utf8"); return stat[stat.lastIndexOf(")") + 2]; } catch { return ""; } };
    const alive = (pid: number) => pid > 0 && !["", "Z", "X"].includes(state(pid));
    // The window is open once the init exists (gate) or its command runs (armed); a stopped outer never clones.
    const cloned = () => window === "gate" ? alive(pidIn("init.pid")) : runningSleep(pidIn("command.pid"));
    let barrier: number | undefined;
    let armed = false;
    let fired = false;
    let rootStopped = false;
    try {
      await waitFor(() => readFileSync(`/proc/${root.pid}/comm`, "utf8").trim() === stage && readFileSync(`/proc/${root.pid}/wchan`, "utf8") === "wait_for_partner",
        `the fake ${stage} at its barrier`);
      configureProcTree({ afterChildren: pid => {
        if (!armed || pid !== root.pid) return;
        armed = false;
        fired = true;
        // O_RDWR never blocks on a fifo; the descriptor stays open so the outer's open and read succeed.
        barrier = openSync(join(dir, "clone.fifo"), fsConstants.O_RDWR | fsConstants.O_NONBLOCK);
        writeSync(barrier, "go\n");
        const tick = new Int32Array(new SharedArrayBuffer(4));
        for (let i = 0; i < 10_000 && !cloned(); i++) {
          if (state(root.pid) === "T") { rootStopped = true; return; }
          Atomics.wait(tick, 0, 0, 1);
        }
      } });
      // Stage bwrap: armed after the TERM phase's walk (it runs synchronously in stop()), so the next walk is the final
      // sweep's. Stage setpriv: armed for the TERM phase's walk itself. A grace lets a TERMed root be reaped first.
      if (stage === "setpriv") armed = true;
      const stopping = tree.stop(stage === "setpriv" ? 500 : 0, root.exited);
      if (stage === "bwrap") armed = true;
      await stopping;
      configureProcTree({ afterChildren: null });
      expect(fired).toBe(true);
      expect(alive(root.pid)).toBe(false);
      const init = pidIn("init.pid");
      const command = pidIn("command.pid");
      // A cloned init (the old code's case) and its command must be dead; with the root frozen, none was cloned.
      expect({ init: alive(init), command: alive(command) }).toEqual({ init: false, command: false });
      expect(rootStopped || init > 0).toBe(true);
    } finally {
      configureProcTree({ afterChildren: null, scanMs: 1000 });
      for (const pid of [pidIn("command.pid"), pidIn("init.pid")]) if (pid > 0) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
      root.kill("SIGKILL");
      await root.exited;
      if (barrier !== undefined) closeSync(barrier);
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test.skipIf(process.platform !== "linux")("the suite leaves no sleep and no stray bwrap behind", async () => {
  const stray = () => readdirSync("/proc").filter(name => /^\d+$/.test(name)).map(Number).filter(pid => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const comm = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
      // Our own processes only: descendants of this test process (a sandbox's pid 1 bwrap is not one).
      return (comm === "sleep" || comm === "bwrap") && pid !== 1 && Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]) === process.pid;
    } catch { return false; }
  });
  await waitFor(() => stray().length === 0, "no sleep or bwrap child of the test process", 2000);
});
