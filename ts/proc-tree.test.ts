import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "./agy-usage";
import { isSubreaper, ProcTree, registeredKind } from "./proc-tree";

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
    const deadline = performance.now() + 3000;
    while (!ready()) {
      if (performance.now() >= deadline) throw new Error("Timed out waiting for the detached and orphaned fixtures");
      await Bun.sleep(10);
    }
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
      const deadline = performance.now() + 3000;
      while (!pids("bwrap.pid") || !pids("session.pid")) {
        if (performance.now() > deadline) throw new Error("Timed out waiting for the fake sandbox");
        await Bun.sleep(10);
      }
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
async function waitFor(test: () => boolean, what: string, ms = 3000) {
  const deadline = performance.now() + ms;
  while (!test()) {
    if (performance.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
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
  await Bun.sleep(20);
  const root = Bun.spawn(["sleep", "120"], { env: tree.env(process.env), detached: true } as Parameters<typeof Bun.spawn>[1]);
  tree.attach(root.pid);
  try {
    expect(running(pid)).toBe(true);
    await tree.stop(100, root.exited);
    await root.exited;
    expect(running(pid)).toBe(true);
  } finally {
    try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    root.kill("SIGKILL");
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
  await Bun.sleep(20);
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
  await Bun.sleep(20);
  const root = Bun.spawn(["sleep", "120"], { env: tree.env(process.env), detached: true } as Parameters<typeof Bun.spawn>[1]);
  tree.attach(root.pid);
  try {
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
    root.kill("SIGKILL");
  }
});
