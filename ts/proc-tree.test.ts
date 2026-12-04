import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync } from "node:fs";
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
