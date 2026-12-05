// Tests for the sharded runner (scripts/test-sharded.ts): `bun test scripts/`. Not part of the
// `bun test ts/` full suite. The last test starts the runner on tiny fixture suites.
import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkAssignment, discover, ISOLATED, marked, parseJunit, parseOutput, RUNNER_START, shardEnv, shardPython, split, startTicks, strippedTicketVars, TEST_INPUTS } from "./test-sharded";

describe("discover", () => {
  test("finds every repo test file bun test runs (ts/ and scripts/), sorted", () => {
    const files = discover();
    expect(files.length).toBeGreaterThanOrEqual(54);
    expect(files).toContain("ts/e2e.test.ts");
    expect(files).toContain("ts/leases.fuzz.test.ts");
    expect(files).toContain("scripts/test-sharded.test.ts");
    expect(files.some(file => file.includes("node_modules/"))).toBe(false);
    expect(files).toEqual([...files].sort());
  });

  test("matches bun's own discovery on a fixture tree: dot files kept, dot dirs and node_modules skipped, bun's extensions only", () => {
    const top = mkdtempSync(join(tmpdir(), "sharded-discover-"));
    const names = ["ts/a.test.ts", "ts/.dot.test.ts", "ts/sub/b_test.ts", "ts/.hid/c.test.ts", "scripts/d.test.ts", "other/e.spec.js",
      ".hdir/f.test.ts", "node_modules/x/g.test.ts", "ts/h.test.mjs", "ts/i.test.cjs", "ts/j.test.mts", "ts/k.test.cts", "ts/l.test.tsx",
      "ts/m.test.jsx", "ts/n.spec.ts", "ts/o_spec.ts", "ts/p.test.mjsx", "ts/q.test.py"];
    try {
      for (const name of names) {
        mkdirSync(join(top, name, ".."), { recursive: true });
        writeFileSync(join(top, name), 'import { test } from "bun:test"; test("x", () => {});\n');
      }
      const junit = join(top, "j.xml");
      const run = Bun.spawnSync([process.execPath, "test", "--reporter=junit", `--reporter-outfile=${junit}`], { cwd: top, env: { ...process.env } });
      expect(run.exitCode).toBe(0);
      const ran = Object.keys(parseJunit(readFileSync(junit, "utf8"))).sort();
      expect(discover(top)).toEqual(ran);
      expect(ran).toContain("ts/.dot.test.ts");
      expect(ran).not.toContain("ts/.hid/c.test.ts");
    } finally { rmSync(top, { recursive: true, force: true }); }
  }, 30_000);

  test("ISOLATED entries name real files and give a reason", () => {
    const files = discover();
    for (const entry of ISOLATED) {
      expect(files).toContain(entry.file);
      expect(entry.reason.length).toBeGreaterThan(10);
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
  test("strips TICKET_* (test inputs kept when set), pins the Fable probe off, own scratch dirs and marker", () => {
    const base = { PATH: "/bin", TICKET_BROKER: "http://x", TICKET_FABLE_PROBE_SECONDS: "60", TMPDIR: "/tmp", TEST_DATABASE_URL: "postgres://h/d",
      TICKET_REQUIRE_SANDBOX: "1", TICKET_PYTHON: "/usr/bin/python3", TICKET_STATUSLINE_PYTHON: "/opt/py" };
    expect(shardEnv(base, "/s/tmp", "s2", "run-s2")).toEqual({ PATH: "/bin", TEST_DATABASE_URL: "postgres://h/d", TICKET_FABLE_PROBE_SECONDS: "0",
      TICKET_REQUIRE_SANDBOX: "1", TICKET_PYTHON: "/usr/bin/python3", TICKET_STATUSLINE_PYTHON: "/opt/py",
      TMPDIR: "/s/tmp", TMP: "/s/tmp", TEMP: "/s/tmp", TEST_SHARD: "s2", TEST_FULL_RUN: "run-s2" });
    expect(TEST_INPUTS).toEqual(["TICKET_REQUIRE_SANDBOX", "TICKET_PYTHON", "TICKET_STATUSLINE_PYTHON"]);
    expect(strippedTicketVars(base)).toEqual(["TICKET_BROKER", "TICKET_FABLE_PROBE_SECONDS"]);
    // Unset inputs stay unset.
    expect(shardEnv({ PATH: "/bin" }, "/t", "s1")).toEqual({ PATH: "/bin", TICKET_FABLE_PROBE_SECONDS: "0", TMPDIR: "/t", TMP: "/t", TEMP: "/t", TEST_SHARD: "s1" });
  });
});

describe("the marker scan reads only processes born during the run", () => {
  const stat = (pid: number) => readFileSync(`/proc/${pid}/stat`, "utf8");

  test("startTicks reads field 22, also with spaces and parentheses in the command name", () => {
    expect(startTicks("1 (a b) c) S 0 1 1 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 98765 1 2")).toBe(98765);
    expect(startTicks("garbage")).toBeUndefined();
    expect(RUNNER_START).toBe(startTicks(stat(process.pid)));
  });

  test("a process started BEFORE the runner, even with a matching marker, is never read or signalled; one started after is found", async () => {
    const mark = `scan-test-${process.pid}-${Date.now()}`;
    const env = { ...process.env, TEST_FULL_RUN: mark };
    const before = Bun.spawn(["sleep", "60"], { env, stdout: "ignore" });
    await Bun.sleep(100); // more than a clock tick
    const after = Bun.spawn(["sleep", "60"], { env, stdout: "ignore" });
    try {
      const read: string[] = [];
      const reading = (path: string) => { read.push(path); return readFileSync(path, "utf8"); };
      // Runner start = after `before` was born, before `after`: use after's own start as the runner start.
      const since = startTicks(stat(after.pid))!;
      expect(marked(mark, since, reading)).toEqual([after.pid]);
      expect(read).not.toContain(`/proc/${before.pid}/environ`);
      expect(read).toContain(`/proc/${before.pid}/stat`);
      expect(read).toContain(`/proc/${after.pid}/environ`);
      // A runner start before both: both are found (the marker is what counts).
      expect(marked(mark, startTicks(stat(before.pid))!).sort()).toEqual([before.pid, after.pid].sort());
      // Fail safe: no start time for the runner, or an unreadable stat, means nothing is read or returned.
      expect(marked(mark, undefined, () => { throw new Error("must not read"); })).toEqual([]);
      expect(marked(mark, since, path => { if (path.endsWith("/stat")) throw new Error("no stat"); return readFileSync(path, "utf8"); })).toEqual([]);
    } finally {
      before.kill("SIGKILL");
      after.kill("SIGKILL");
    }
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
  function run(fixtures: Record<string, string>, args: string[], onStart?: (pid: number) => void,
               options: { venv?: string; env?: Record<string, string | undefined> } = {}) {
    const top = mkdtempSync(join(tmpdir(), "sharded-runner-"));
    mkdirSync(join(top, "ts"));
    mkdirSync(join(top, "scripts"));
    writeFileSync(join(top, "scripts", "test-sharded.ts"), readFileSync(script));
    if (options.venv !== undefined) writeFileSync(join(top, "scripts", "test-venv.ts"), options.venv);
    for (const [name, body] of Object.entries(fixtures)) writeFileSync(join(top, "ts", name), body);
    // No TICKET_PYTHON from the caller unless a test sets one: the venv step is under test.
    const env = { ...process.env, TICKET_PYTHON: undefined, TICKET_PROBE_ME: "leak-value-7f3a", TICKET_REQUIRE_SANDBOX: "kept-1", TEST_FULL_SWEEP_GRACE_MS: "1000", ...options.env };
    for (const [name, value] of Object.entries(env)) if (value === undefined) delete env[name];
    return new Promise<{ out: string; code: number | null; top: string }>(resolve => {
      const child = spawn(process.execPath, [join(top, "scripts", "test-sharded.ts"), ...args],
        { cwd: top, env, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", chunk => { out += chunk; });
      child.stderr.on("data", chunk => { out += chunk; });
      onStart?.(child.pid!);
      child.on("close", code => resolve({ out, code, top }));
    });
  }

  const passing = (n: number) => `import { test, expect } from "bun:test";
test("env ${n}", () => { expect(process.env.TICKET_PROBE_ME).toBeUndefined(); expect(process.env.TICKET_FABLE_PROBE_SECONDS).toBe("0");
  expect(process.env.TICKET_REQUIRE_SANDBOX).toBe("kept-1"); expect(process.env.TEST_FULL_RUN).toEndWith("-" + process.env.TEST_SHARD);
  expect(process.env.TMPDIR).toContain("/s" + process.env.TEST_SHARD!.slice(1) + "/tmp"); });
test.skip("skipped ${n}", () => {});\n`;

  test("merges counts from every shard and exits 0", async () => {
    const { out, code, top } = await run({ "a.test.ts": passing(1), "b.test.ts": passing(2), "c.test.ts": passing(3) }, ["--shards", "2"]);
    expect(code).toBe(0);
    expect(out).toContain("3 test files: 2 shards");
    // Names of the stripped TICKET_* variables, never their values.
    // (Inside test:full the outer shard has set TICKET_FABLE_PROBE_SECONDS too, so match by name.)
    expect(out).toMatch(/not passed to the shards: [A-Z_, ]*\bTICKET_PROBE_ME\b/);
    expect(out).not.toContain("leak-value-7f3a");
    expect(out).toContain("test inputs passed through: TICKET_REQUIRE_SANDBOX");
    expect(out).toMatch(/total\s+3\s+3\s+3\s+0\s+0/);
    rmSync(top, { recursive: true, force: true });
  }, 30_000);

  /** A stub venv builder: counts its runs in <top>/venv-runs and prints a fake python path. */
  const stubVenv = `import { appendFileSync } from "node:fs"; import { join } from "node:path";
appendFileSync(join(import.meta.dir, "..", "venv-runs"), "run\\n"); console.log("building..."); console.log("/stub/venv/bin/python");\n`;
  const seesPython = (n: number, python: string | undefined) => `import { test, expect } from "bun:test";
test("python ${n}", () => { expect(process.env.TICKET_PYTHON).toBe(${JSON.stringify(python)}); });\n`;

  test("without TICKET_PYTHON the venv is built once and its python reaches every shard", async () => {
    const files = Object.fromEntries([1, 2, 3].map(n => [`p${n}.test.ts`, seesPython(n, "/stub/venv/bin/python")]));
    const { out, code, top } = await run(files, ["--shards", "3"], undefined, { venv: stubVenv });
    expect(code).toBe(0);
    expect(out).toContain("3 test files: 3 shards");
    expect(out).toContain("test venv built once for every shard: TICKET_PYTHON=/stub/venv/bin/python");
    expect(readFileSync(join(top, "venv-runs"), "utf8")).toBe("run\n");
    expect(out).toMatch(/total\s+3\s+3\s+0\s+0/);
    rmSync(top, { recursive: true, force: true });
  }, 30_000);

  test("a TICKET_PYTHON of the caller wins (no build); with no builder the shards get none", async () => {
    const given = await run({ "p1.test.ts": seesPython(1, "/given/python"), "p2.test.ts": seesPython(2, "/given/python") }, ["--shards", "2"], undefined,
      { venv: stubVenv, env: { TICKET_PYTHON: "/given/python" } });
    expect(given.code).toBe(0);
    expect(existsSync(join(given.top, "venv-runs"))).toBe(false);
    rmSync(given.top, { recursive: true, force: true });
    const none = await run({ "p1.test.ts": seesPython(1, undefined), "p2.test.ts": seesPython(2, undefined) }, ["--shards", "2"]);
    expect(none.code).toBe(0);
    expect(none.out).not.toContain("test venv built");
    rmSync(none.top, { recursive: true, force: true });
  }, 30_000);

  test("a failed venv build stops the run before any shard starts (exit 1)", async () => {
    const { out, code, top } = await run({ "p1.test.ts": seesPython(1, undefined) }, [], undefined,
      { venv: `console.error("uv: no network"); process.exit(3);\n` });
    expect(code).toBe(1);
    expect(out).toContain("building the test venv failed (exit 3): uv: no network");
    expect(out).not.toMatch(/total\s+/);
    rmSync(top, { recursive: true, force: true });
  }, 30_000);

  test("shardPython: no build when TICKET_PYTHON is set or the builder is missing; a hung build is killed at its timeout", () => {
    expect(shardPython({ TICKET_PYTHON: "/p" }, "/nonexistent/test-venv.ts")).toEqual({ python: "/p", built: false });
    expect(shardPython({}, "/nonexistent/test-venv.ts")).toEqual({ built: false });
    const dir = mkdtempSync(join(tmpdir(), "sharded-venv-"));
    try {
      writeFileSync(join(dir, "hang.ts"), "setInterval(() => {}, 1000);\n");
      const hung = shardPython({}, join(dir, "hang.ts"), 1000);
      expect(hung.built).toBe(false);
      expect(hung.error).toMatch(/^building the test venv failed \(.*(ETIMEDOUT|SIGKILL)/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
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

  /**
   * A test that starts a plain child and a REALLY detached one (its own session via setsid, SIGTERM
   * ignored, then exec sleep), writes both pids to `${file}-<shard>`, and hangs.
   */
  const stubborn = (file: string) => `import { test } from "bun:test"; import { spawn } from "node:child_process"; import { existsSync, readFileSync, writeFileSync } from "node:fs";
test("hangs", async () => {
  const plain = spawn("sleep", ["600"], { stdio: "ignore" });
  const pidFile = ${JSON.stringify(file)} + "-" + process.env.TEST_SHARD + ".detached";
  spawn("setsid", ["sh", "-c", 'trap "" TERM; echo $$ > "$0"; exec sleep 600', pidFile], { stdio: "ignore" });
  while (!existsSync(pidFile) || !readFileSync(pidFile, "utf8").trim()) await Bun.sleep(20);
  writeFileSync(${JSON.stringify(file)} + "-" + process.env.TEST_SHARD, plain.pid + " " + readFileSync(pidFile, "utf8").trim());
  await new Promise(() => {});
}, 600_000);\n`;
  /** The pids a stubborn() test wrote, killed here whatever the outcome (so a failing run leaves nothing). */
  const stubbornPids = (file: string, shard: string) => {
    const pids = readFileSync(`${file}-${shard}`, "utf8").trim().split(" ").map(Number);
    return { pids, cleanup: () => { for (const pid of pids) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } } };
  };

  test("a hanging shard is killed at its timeout, with a detached, TERM-ignoring descendant: no survivor", async () => {
    const marker = join(tmpdir(), `sharded-hang-${process.pid}-${Date.now()}`);
    const { out, code, top } = await run({ "a.test.ts": passing(1), "hang.test.ts": stubborn(marker) }, ["--shards", "2", "--shard-timeout", "0.05"]);
    const shard = existsSync(`${marker}-s1`) ? "s1" : "s2";
    const { pids, cleanup } = stubbornPids(marker, shard);
    try {
      expect(code).toBe(1);
      expect(out).toContain("timed out");
      expect(out).toContain("TIMEOUT");
      // The detached one really left the shard's session and ignores SIGTERM; it must be gone anyway.
      expect(pids.map(alive)).toEqual([false, false]);
    } finally {
      cleanup();
      for (const name of [`${marker}-${shard}`, `${marker}-${shard}.detached`]) rmSync(name, { force: true });
      rmSync(top, { recursive: true, force: true });
    }
  }, 60_000);

  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const) test(`${signal} stops every shard and their detached, TERM-ignoring descendants, exit 130`, async () => {
    const marker = join(tmpdir(), `sharded-int-${process.pid}-${Date.now()}`);
    let runner = 0;
    const done = run({ "h1.test.ts": stubborn(marker), "h2.test.ts": stubborn(marker) }, ["--shards", "2"], pid => { runner = pid; });
    const deadline = Date.now() + 20_000;
    while (!(existsSync(marker + "-s1") && existsSync(marker + "-s2")) && Date.now() < deadline) await Bun.sleep(100);
    process.kill(runner, signal);
    const { out, code, top } = await done;
    const all = ["s1", "s2"].map(shard => stubbornPids(marker, shard));
    try {
      expect(code).toBe(130);
      expect(out).toContain("stopping every shard");
      for (const { pids } of all) expect(pids.map(alive)).toEqual([false, false]);
    } finally {
      for (const { cleanup } of all) cleanup();
      for (const shard of ["s1", "s2"]) for (const name of [`${marker}-${shard}`, `${marker}-${shard}.detached`]) rmSync(name, { force: true });
      rmSync(top, { recursive: true, force: true });
    }
  }, 60_000);

  test("--shard-timeout must be finite and positive: Infinity, 0, NaN and -1 are refused (exit 2)", async () => {
    for (const bad of ["Infinity", "0", "NaN", "-1", "abc"]) {
      const { out, code, top } = await run({ "a.test.ts": passing(1) }, [`--shard-timeout=${bad}`]);
      expect([bad, code]).toEqual([bad, 2]);
      expect(out).toContain("--shard-timeout must be a finite positive number");
      rmSync(top, { recursive: true, force: true });
    }
  }, 30_000);

  test.skipIf(!existsSync("/usr/bin/setpriv"))("a SIGKILLed runner takes its shards' bun processes with it (pdeathsig)", async () => {
    const marker = join(tmpdir(), `sharded-kill-${process.pid}-${Date.now()}`);
    const hang = `import { test } from "bun:test"; import { writeFileSync } from "node:fs";
test("hangs", async () => { writeFileSync(${JSON.stringify(marker)} + "-" + process.env.TEST_SHARD, String(process.pid)); await new Promise(() => {}); }, 600_000);\n`;
    let runner = 0;
    const done = run({ "h1.test.ts": hang }, ["--shards", "1"], pid => { runner = pid; });
    const deadline = Date.now() + 20_000;
    while (!existsSync(marker + "-s1") && Date.now() < deadline) await Bun.sleep(100);
    const shardBun = Number(readFileSync(marker + "-s1", "utf8"));
    try {
      expect(alive(shardBun)).toBe(true);
      process.kill(runner, "SIGKILL");
      const { top } = await done;
      const end = Date.now() + 5_000;
      while (alive(shardBun) && Date.now() < end) await Bun.sleep(50);
      expect(alive(shardBun)).toBe(false);
      rmSync(top, { recursive: true, force: true });
    } finally {
      try { process.kill(shardBun, "SIGKILL"); } catch { /* gone */ }
      rmSync(marker + "-s1", { force: true });
    }
  }, 60_000);
});
