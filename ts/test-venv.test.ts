// scripts/test-venv.ts: two builders racing on a broken cache (a dangling or stale <hash>.current
// link) repair it atomically, both get the winner's python, and a later start reuses it. Moved from
// .integration/g19/, where the Goal 19 integration committed it and no test run (bun test, test:full)
// found it: both skip dot directories.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("concurrent builders atomically repair a broken cache and reuse the winner", async () => {
  const dir = mkdtempSync(join(tmpdir(), "test-venv-race-"));
  const builds: Bun.Subprocess<"ignore", "pipe", "pipe">[] = [];
  try {
    const cache = join(dir, "cache");
    const bin = join(dir, "bin");
    const requirements = join(dir, "requirements.txt");
    const hash = createHash("sha256").update("").digest("hex").slice(0, 16);
    const legacy = join(cache, hash);
    const broken = join(cache, "broken");
    const current = join(cache, `${hash}.current`);
    for (const path of [bin, legacy, broken]) mkdirSync(path, { recursive: true });
    writeFileSync(requirements, "");
    writeFileSync(join(legacy, ".complete"), "");
    writeFileSync(join(broken, ".complete"), "");
    symlinkSync("broken", current);

    const fakeUv = join(dir, "fake-uv.ts");
    writeFileSync(fakeUv, `
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
if (process.argv[2] === "venv") {
  const building = process.argv.at(-1)!;
  writeFileSync(join(${JSON.stringify(dir)}, basename(building) + ".ready"), "");
  const deadline = performance.now() + 20_000;
  while (!existsSync(join(${JSON.stringify(dir)}, "release"))) {
    if (performance.now() > deadline) throw new Error("builder barrier timed out");
    await Bun.sleep(10);
  }
  mkdirSync(join(building, "bin"));
  symlinkSync(process.env.VENV_REAL_PYTHON!, join(building, "bin", "python"));
}
`);
    writeFileSync(join(bin, "uv"), `#!/bin/sh\nexec "${process.execPath}" "${fakeUv}" "$@"\n`, { mode: 0o700 });
    const python = Bun.which("python3");
    expect(python).toBeTruthy();
    const module = join(import.meta.dir, "../scripts/test-venv.ts");
    const start = () => Bun.spawn([process.execPath, "-e", `import { testPython } from ${JSON.stringify(module)};
      console.log(testPython(process.argv.at(-1)));`, requirements], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TEST_VENV_CACHE: cache, VENV_REAL_PYTHON: python! },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    builds.push(start(), start());
    const ready = () => readdirSync(dir).filter(name => name.endsWith(".ready")).length;
    const deadline = performance.now() + 15_000;
    while (ready() < 2) {
      if (performance.now() > deadline) throw new Error("two builders did not reach the barrier");
      await Bun.sleep(10);
    }
    expect(realpathSync(current)).toBe(broken);
    writeFileSync(join(dir, "release"), "");
    const paths = await Promise.all(builds.map(async child => {
      const exit = await child.exited;
      expect(await new Response(child.stderr).text()).toBe("");
      expect(exit).toBe(0);
      return (await new Response(child.stdout).text()).trim();
    }));
    expect(paths).toEqual([join(current, "bin", "python"), join(current, "bin", "python")]);
    expect(Bun.spawnSync([paths[0], "--version"]).exitCode).toBe(0);
    expect(readdirSync(cache).filter(name => name.startsWith(`${hash}.env-`))).toHaveLength(1);
    expect(existsSync(join(broken, ".complete"))).toBe(true);
    expect(existsSync(join(legacy, ".complete"))).toBe(true);

    const winner = realpathSync(current);
    const reuse = start();
    builds.push(reuse);
    expect((await new Response(reuse.stdout).text()).trim()).toBe(paths[0]);
    expect(await reuse.exited).toBe(0);
    expect(realpathSync(current)).toBe(winner);
    expect(ready()).toBe(2);
  } finally {
    for (const child of builds) if (child.exitCode === null) child.kill();
    await Promise.all(builds.map(child => child.exited));
    rmSync(dir, { recursive: true, force: true });
  }
}, 45_000);
