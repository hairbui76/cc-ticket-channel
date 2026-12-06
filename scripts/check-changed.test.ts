import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cacheKey, changedPaths, selectTests } from "./check-changed";

test("selects direct importers and neighboring pytest files, and hashes edits", () => {
  const root = mkdtempSync(join(tmpdir(), "check-changed-"));
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: root, stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  };
  const write = (path: string, contents: string) => writeFileSync(join(root, path), contents);
  try {
    git("init", "-q");
    mkdirSync(join(root, "ts", "testing"), { recursive: true });
    write("ts/a.ts", "export const a = 1");
    write("ts/b.ts", 'export { a } from "./a"');
    write("ts/testing/a.ts", "export const other = 1");
    write("ts/direct.test.ts", 'import { a } from "./a.ts"');
    write("ts/dynamic.test.ts", `
      import { join } from "node:path";
      const root = join(import.meta.dir, "..");
      await import(join(root, "ts", "a"));
    `);
    write("ts/indirect.test.ts", 'import { a } from "./b"');
    write("ts/other.test.ts", 'import { other } from "./testing/a"');
    write("quota_probe.py", "flag = False");
    write("quota_probe_test.py", "def test_probe(): pass");
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "Fixture");

    write("ts/a.ts", "export const a = 2");
    write("quota_probe.py", "flag = True");
    const changed = changedPaths(root, "HEAD");
    expect(selectTests(root, changed)).toEqual([
      { file: "quota_probe_test.py", reason: "names quota_probe.py" },
      { file: "ts/direct.test.ts", reason: "imports ts/a.ts" },
      { file: "ts/dynamic.test.ts", reason: "imports ts/a.ts" },
    ]);
    const key = cacheKey(root, changed);
    write("ts/a.ts", "export const a = 3");
    expect(cacheKey(root, changed)).not.toBe(key);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
