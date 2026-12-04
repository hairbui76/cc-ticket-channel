import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProcTree } from "./proc-tree";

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
  `], { cwd: dir, env: tree.env(process.env) });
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
