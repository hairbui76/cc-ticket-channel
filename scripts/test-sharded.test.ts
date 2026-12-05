// Tests for the sharded runner (scripts/test-sharded.ts): `bun test scripts/`. Not part of the
// `bun test ts/` full suite. The last test starts the runner on tiny fixture suites.
import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AFFINITY, checkAssignment, discover, ISOLATED, parseJunit, parseOutput, shardEnv, split } from "./test-sharded";

describe("discover", () => {
  test("finds the ts/ test files bun test finds, sorted, and nothing else", () => {
    const files = discover();
    expect(files.length).toBeGreaterThanOrEqual(53);
    expect(files.every(file => file.startsWith("ts/") && /\.test\.ts$/.test(file))).toBe(true);
    expect(files).toEqual([...files].sort());
    expect(files).toContain("ts/e2e.test.ts");
    expect(files).toContain("ts/leases.fuzz.test.ts");
  });

  test("ISOLATED entries name real files and give a reason", () => {
    const files = discover();
    for (const entry of ISOLATED) {
      expect(files).toContain(entry.file);
      expect(entry.reason.length).toBeGreaterThan(10);
    }
  });
});

describe("AFFINITY", () => {
  test("every group names real files, gives a reason, and no file is in two groups or ISOLATED", () => {
    const files = discover();
    const seen = new Set<string>();
    for (const group of AFFINITY) {
      expect(group.reason.length).toBeGreaterThan(10);
      for (const file of group.files) {
        expect(files).toContain(file);
        expect(seen.has(file)).toBe(false);
        expect(ISOLATED.map(e => e.file)).not.toContain(file);
        seen.add(file);
      }
    }
  });

  test("the real-preflight group lands in one shard at every shard count, with the rest balanced around it", () => {
    const files = discover();
    for (const shards of [1, 2, 4, 8, 64]) {
      const bins = split(files, shards, {}, () => 1000);
      checkAssignment(files, bins.map(bin => bin.files));
      for (const group of AFFINITY) expect(bins.filter(bin => bin.files.some(file => group.files.includes(file))).length).toBe(1);
    }
  });
});

describe("split", () => {
  const size = (file: string) => ({ a: 1000, b: 2000, c: 3000, d: 4000, e: 5000 } as Record<string, number>)[file] ?? 0;

  test("heaviest first onto the lightest shard; every file once", () => {
    const bins = split(["a", "b", "c", "d", "e"], 2, { a: 10, b: 20, c: 30, d: 40, e: 50 }, size);
    expect(bins.map(bin => bin.weight).sort()).toEqual([70, 80]);
    checkAssignment(["a", "b", "c", "d", "e"], bins.map(bin => bin.files));
  });

  test("unrecorded files weigh their size at the recorded ms per byte", () => {
    // a and b: 30 ms over 3000 bytes = 0.01 ms/byte, so e (5000 bytes) weighs 50.
    const bins = split(["a", "b", "e"], 2, { a: 10, b: 20 }, size);
    expect(bins.find(bin => bin.files.includes("e"))!.weight).toBe(50);
    expect(bins.find(bin => bin.files.includes("a"))!.files.sort()).toEqual(["a", "b"]);
  });

  test("no record at all still splits, by size", () => {
    const bins = split(["a", "b", "c", "d"], 2, {}, size);
    expect(bins.map(bin => bin.files.sort())).toEqual([["a", "d"], ["b", "c"]]);
  });

  test("an affinity group is one unit with its summed weight", () => {
    const bins = split(["a", "b", "c", "d", "e"], 2, { a: 10, b: 20, c: 30, d: 40, e: 50 }, size, [["a", "e"]]);
    expect(bins.find(bin => bin.files.includes("a"))!.files).toContain("e");
    expect(bins.map(bin => bin.weight).sort()).toEqual([70, 80]);
    checkAssignment(["a", "b", "c", "d", "e"], bins.map(bin => bin.files));
  });

  test("more shards than files: one file per shard, no empty shard", () => {
    const bins = split(["a", "b"], 8, {}, size);
    expect(bins.length).toBe(2);
  });
});

describe("checkAssignment", () => {
  test("refuses a file in two groups, a missing file and an unknown file", () => {
    expect(() => checkAssignment(["a", "b"], [["a"], ["a", "b"]])).toThrow("a is in 2 groups");
    expect(() => checkAssignment(["a", "b"], [["a"]])).toThrow("b is in 0 groups");
    expect(() => checkAssignment(["a"], [["a", "z"]])).toThrow("z was not discovered");
    expect(() => checkAssignment(["a", "b"], [["b"], ["a"]])).not.toThrow();
  });
});

describe("shardEnv", () => {
  test("strips TICKET_*, pins the Fable probe off and gives the shard its own scratch dirs", () => {
    const env = shardEnv({ PATH: "/bin", TICKET_BROKER: "http://x", TICKET_FABLE_PROBE_SECONDS: "60", TMPDIR: "/tmp", TEST_DATABASE_URL: "postgres://h/d" }, "/s/tmp", "s2");
    expect(env).toEqual({ PATH: "/bin", TEST_DATABASE_URL: "postgres://h/d", TICKET_FABLE_PROBE_SECONDS: "0",
      TMPDIR: "/s/tmp", TMP: "/s/tmp", TEMP: "/s/tmp", TEST_SHARD: "s2" });
  });
});

describe("parsers", () => {
  test("parseOutput reads the summary and the failing tests once each", () => {
    const text = "ts/x.test.ts:\n(pass) ok [1.00ms]\n(fail) group > broke [2.50ms]\n(skip) later\n\n1 tests failed:\n(fail) group > broke [2.50ms]\n\n 1 pass\n 1 skip\n 1 fail\n 3 expect() calls\nRan 3 tests across 1 file. [10.00ms]\n";
    expect(parseOutput(text)).toEqual({ counts: { pass: 1, skip: 1, fail: 1, todo: 0, tests: 3 }, failed: ["group > broke"], summary: true });
    expect(parseOutput("Segmentation fault\n").summary).toBe(false);
  });

  test("parseJunit takes each file's top-level suite time", () => {
    const xml = `<testsuites time="3"><testsuite name="ts/a.test.ts" file="ts/a.test.ts" time="1.5"><testsuite name="inner" file="ts/a.test.ts" time="0.2"><testcase name="t" time="0.1" /></testsuite></testsuite><testsuite name="ts/b.test.ts" file="ts/b.test.ts" time="0.0004"></testsuite></testsuites>`;
    expect(parseJunit(xml)).toEqual({ "ts/a.test.ts": 1500, "ts/b.test.ts": 0 });
  });
});

/** A live (not zombie) process. */
function alive(pid: number) {
  try { return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return false; }
}

describe("the runner", () => {
  const script = join(import.meta.dir, "test-sharded.ts");

  /** Run the runner with ts/ replaced by a fixture directory; resolves with output and exit code. */
  function run(fixtures: Record<string, string>, args: string[], onStart?: (pid: number) => void) {
    const top = mkdtempSync(join(tmpdir(), "sharded-runner-"));
    mkdirSync(join(top, "ts"));
    mkdirSync(join(top, "scripts"));
    writeFileSync(join(top, "scripts", "test-sharded.ts"), readFileSync(script));
    for (const [name, body] of Object.entries(fixtures)) writeFileSync(join(top, "ts", name), body);
    return new Promise<{ out: string; code: number | null; top: string }>(resolve => {
      const child = spawn(process.execPath, [join(top, "scripts", "test-sharded.ts"), ...args],
        { cwd: top, env: { ...process.env, TICKET_PROBE_ME: "leak" }, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", chunk => { out += chunk; });
      child.stderr.on("data", chunk => { out += chunk; });
      onStart?.(child.pid!);
      child.on("close", code => resolve({ out, code, top }));
    });
  }

  const passing = (n: number) => `import { test, expect } from "bun:test";
test("env ${n}", () => { expect(process.env.TICKET_PROBE_ME).toBeUndefined(); expect(process.env.TICKET_FABLE_PROBE_SECONDS).toBe("0");
  expect(process.env.TMPDIR).toContain("/s" + process.env.TEST_SHARD!.slice(1) + "/tmp"); });
test.skip("skipped ${n}", () => {});\n`;

  test("merges counts from every shard and exits 0", async () => {
    const { out, code, top } = await run({ "a.test.ts": passing(1), "b.test.ts": passing(2), "c.test.ts": passing(3) }, ["--shards", "2"]);
    expect(code).toBe(0);
    expect(out).toContain("3 test files: 2 shards");
    expect(out).toMatch(/total\s+3\s+3\s+3\s+0\s+0/);
    rmSync(top, { recursive: true, force: true });
  }, 30_000);

  test("names a failing test with its shard and exits 1; a filter narrows the files", async () => {
    const failing = `import { test, expect } from "bun:test";\ntest("it breaks", () => { expect(1).toBe(2); });\n`;
    const { out, code, top } = await run({ "a.test.ts": passing(1), "bad.test.ts": failing, "c.test.ts": passing(3) }, ["--shards", "2", "bad", "a.test"]);
    expect(code).toBe(1);
    expect(out).toContain("2 test files (of 3, filtered)");
    expect(out).toMatch(/s\d: \(fail\) it breaks/);
    rmSync(top, { recursive: true, force: true });
  }, 30_000);

  test("a shard that crashes is reported as crashed", async () => {
    const crash = `process.exit(7);\n`;
    const { out, code, top } = await run({ "a.test.ts": passing(1), "boom.test.ts": crash }, ["--shards", "2"]);
    expect(code).toBe(1);
    expect(out).toMatch(/CRASHED|FAILED|INCOMPLETE/);
    rmSync(top, { recursive: true, force: true });
  }, 30_000);

  test("a hanging shard is killed at its timeout, with the processes it started", async () => {
    // The test starts a detached-from-bun sleeper and then hangs; the runner must kill both.
    const marker = join(tmpdir(), `sharded-hang-${process.pid}-${Date.now()}`);
    const hang = `import { test } from "bun:test"; import { spawn } from "node:child_process"; import { writeFileSync } from "node:fs";
test("hangs", async () => { const c = spawn("sleep", ["600"], { stdio: "ignore" }); writeFileSync(${JSON.stringify(marker)}, String(c.pid));
  await new Promise(() => {}); }, 600_000);\n`;
    const { out, code, top } = await run({ "a.test.ts": passing(1), "hang.test.ts": hang }, ["--shards", "2", "--shard-timeout", "0.05"]);
    expect(code).toBe(1);
    expect(out).toContain("timed out");
    expect(out).toContain("TIMEOUT");
    expect(alive(Number(readFileSync(marker, "utf8")))).toBe(false);
    rmSync(marker, { force: true });
    rmSync(top, { recursive: true, force: true });
  }, 60_000);

  test("SIGINT stops every shard and their children, exit 130", async () => {
    const marker = join(tmpdir(), `sharded-int-${process.pid}-${Date.now()}`);
    const hang = `import { test } from "bun:test"; import { spawn } from "node:child_process"; import { writeFileSync } from "node:fs";
test("hangs", async () => { const c = spawn("sleep", ["600"], { stdio: "ignore" }); writeFileSync(${JSON.stringify(marker)} + "-" + process.env.TEST_SHARD, String(c.pid));
  await new Promise(() => {}); }, 600_000);\n`;
    let runner = 0;
    const done = run({ "h1.test.ts": hang, "h2.test.ts": hang }, ["--shards", "2"], pid => { runner = pid; });
    const deadline = Date.now() + 20_000;
    while (!(existsSync(marker + "-s1") && existsSync(marker + "-s2")) && Date.now() < deadline) await Bun.sleep(100);
    process.kill(runner, "SIGINT");
    const { out, code, top } = await done;
    expect(code).toBe(130);
    expect(out).toContain("stopping every shard");
    for (const shard of ["s1", "s2"]) {
      expect(alive(Number(readFileSync(`${marker}-${shard}`, "utf8")))).toBe(false);
      rmSync(`${marker}-${shard}`, { force: true });
    }
    rmSync(top, { recursive: true, force: true });
  }, 60_000);
});
