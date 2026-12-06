// The CI runner's two security invariants: no secret reaches a log line, and cancelling a run
// leaves none of its processes alive.
import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addSecret, childTicks, killTree, LineRedactor, maskArgv, maskEnv, parseSummary, Tail } from "./ci-runner";
import { firstErrorBlocks } from "./test-sharded";

test("the token, the database URL and its password, and URL credentials never reach a log line, even split across chunks", () => {
  const secrets = new Set<string>();
  addSecret("tok_9f8e7d6c5b4a\n", secrets);
  addSecret("postgres://ci:p%40ss%2Fw0rd@db.internal:5432/ticket_test", secrets);
  const text = "token=tok_9f8e7d6c5b4a url=postgres://ci:p%40ss%2Fw0rd@db.internal:5432/ticket_test "
    + "pw=p@ss/w0rd raw=p%40ss%2Fw0rd remote=https://x-access-token:ghs_abcdef123@github.com/o/r.git\nbare tok_9f8e7d6c5b4a";
  const lines: string[] = [];
  const out = new LineRedactor(line => lines.push(line), secrets);
  for (let i = 0; i < text.length; i += 5) out.write(text.slice(i, i + 5));
  out.end();
  expect(lines).toEqual([
    "token=[redacted] url=[redacted] pw=[redacted] raw=[redacted] remote=https://[redacted]@github.com/o/r.git",
    "bare [redacted]",
  ]);
});

const gone = (pid: number) => {
  try { return / Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\)/, ")")); } catch { return true; }
};

test("killTree kills the group, the descendants and a marked orphan in its own session, also when they ignore SIGTERM", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ci-kill-"));
  const pids = join(dir, "pids");
  const mark = `ci-test-${process.pid}-${Date.now()}`;
  // The leader and a child ignore SIGTERM (inherited by their sleeps); an orphan escapes the group
  // and the session (double fork + setsid): only the CI_RUN_MARK sweep can find it.
  // A third scrubs its environment (no marker) but stays in the group: only the group kill and the
  // descendant walk can find it.
  const script = `trap "" TERM
(setsid sh -c 'trap "" TERM; echo $$ >> "$P"; exec sleep 300' </dev/null >/dev/null 2>&1 &)
env -i P="$P" /bin/sh -c 'trap "" TERM; echo $$ >> "$P"; exec sleep 300' &
sh -c 'trap "" TERM; sleep 300 & echo $! >> "$P"; echo $$ >> "$P"; wait' &
echo $$ >> "$P"
wait`;
  const child = spawn("/bin/sh", ["-c", script], { env: { ...process.env, P: pids, CI_RUN_MARK: mark }, stdio: "ignore", detached: true });
  let exited = false;
  child.on("exit", () => { exited = true; });
  const since = childTicks(child.pid);
  const read = () => existsSync(pids) ? readFileSync(pids, "utf8").trim().split("\n").filter(Boolean).map(Number) : [];
  try {
    for (let i = 0; i < 500 && read().length < 5; i++) await Bun.sleep(20);
    const started = read();
    expect(started.length).toBe(5);
    expect(started.every(pid => !gone(pid))).toBe(true);

    const left = await killTree({ pid: child.pid, exited: () => exited, mark, since }, 200);
    expect(left).toEqual([]);
    expect(started.filter(pid => !gone(pid))).toEqual([]);
  } finally {
    // Never leave the sleeps behind when an assertion failed.
    for (const pid of read()) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a masked step cannot read the hidden directories or the token, cannot write outside its worktree, and gets no token in its environment", () => {
  // Not under /tmp: the mask covers /tmp too.
  const root = join(import.meta.dir, "..", ".test-sandbox");
  mkdirSync(root, { recursive: true });
  const home = mkdtempSync(join(root, "ci-mask-"));
  try {
    for (const dir of [".hidden", "work", "cfg", "stash"]) mkdirSync(join(home, dir));
    writeFileSync(join(home, ".hidden", "canary"), "CANARY-HIDDEN", { mode: 0o600 });
    writeFileSync(join(home, "ci.token"), "CANARY-TOKEN", { mode: 0o600 });
    writeFileSync(join(home, "visible"), "VISIBLE");
    // A symlinked secret file: its directory is hidden, and so is its target elsewhere.
    writeFileSync(join(home, "stash", "db-url"), "CANARY-LINKED", { mode: 0o600 });
    symlinkSync(join(home, "stash", "db-url"), join(home, "cfg", "db-url"));
    const probe = 'cat "$HOME/.hidden/canary" "$HOME/ci.token" "$HOME/cfg/db-url" "$HOME/stash/db-url" "$HOME/visible"; ls -A "$HOME/.hidden";'
      + ' echo x > "$HOME/startup" || echo HOME-RO; echo y > "$HOME/work/out" && echo WORK-RW; env';
    const argv = [...maskArgv(home, [join(home, "ci.token"), join(home, "cfg", "db-url")], [join(home, "work")], [".hidden"]), "/bin/sh", "-c", probe];
    const base = { PATH: "/usr/bin:/bin", HOME: home, TICKET_CI_TOKEN_FILE: join(home, "ci.token"), GH_TOKEN: "CANARY-ENV", TEST_DATABASE_URL: "postgres://t" };
    const result = spawnSync(argv[0], argv.slice(1), { env: maskEnv(base, "m1"), encoding: "utf8" });
    const out = result.stdout + result.stderr;
    expect(result.stdout).toContain("VISIBLE");
    expect(out).not.toContain("CANARY");
    expect(out).not.toContain("TICKET_");
    expect(result.stdout).toContain("TEST_DATABASE_URL=postgres://t");
    expect(result.stdout).toContain("HOME-RO\nWORK-RW");
    expect(existsSync(join(home, "startup"))).toBe(false);
    expect(readFileSync(join(home, "work", "out"), "utf8")).toBe("y\n");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the TEST_FULL_SUMMARY line wins over the table; the table is the fallback", () => {
  const table = ["total     10    100     2     1     1   9.0s", "1 problem:", "  s3: (fail) table name"];
  const line = 'TEST_FULL_SUMMARY {"pass":7,"fail":2,"skip":1,"todo":3,"failing":["s1: a > b","iso1: c"],"problems":["s2: TIMEOUT; see x"]}';
  expect(parseSummary([...table, line])).toEqual({ found: true, passed: 7, failed: 2, skipped: 4, failing: ["a > b", "c"], problems: ["s2: TIMEOUT; see x"] });
  expect(parseSummary(table)).toEqual({ found: true, passed: 100, failed: 1, skipped: 3, failing: ["table name"], problems: [] });
  expect(parseSummary([...table, "TEST_FULL_SUMMARY {broken"]).passed).toBe(100);
  // The in-memory tail is bounded but keeps the summary line, wherever it came.
  const tail = new Tail();
  tail.push(line);
  for (let i = 0; i < 3000; i++) tail.push("x".repeat(1000));
  expect(tail.all().join("\n").length).toBeLessThan(2_100_000);
  expect(parseSummary(tail.all()).passed).toBe(7);
});

test("a failed run's log keeps each failing test's first error block from the shard output, bounded and redacted", () => {
  const dir = mkdtempSync(join(tmpdir(), "ci-blocks-"));
  try {
    // Real bun test output: a passing test, one failing after 100 lines of noise with a 100-line diff, and one
    // whose 11 KB message repeats a database password with spaces in it (any cut of that line could split it), and one
    // whose name holds the password past character 200 (a cut heading would leave "p ss" unredacted).
    writeFileSync(join(dir, "f.test.ts"), `import { expect, test } from "bun:test";
test("fine", () => {});
test("logs", () => { console.log("error: a passing test's log line"); });
test("noisy", () => { for (let i = 0; i < 100; i++) console.log("noise " + i); expect(["tok_9f8e7d6c5b4a", "p ss w0rd!", ...Array.from({ length: 100 }, (_, i) => i)]).toEqual([]); });
test("wide", () => { throw new Error("short line\\n" + "p ss w0rd! ".repeat(1000)); });
test("${"x".repeat(195)} p ss w0rd! tail", () => { throw new Error("named"); });
`);
    const run = spawnSync(process.execPath, ["test", "./f.test.ts"], { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH } });
    const blocks = firstErrorBlocks(run.stdout + run.stderr, "s1");
    expect(blocks.map(block => block.name)).toEqual(["noisy", "wide", `${"x".repeat(195)} p ss w0rd! tail`]);
    const secrets = new Set<string>();
    addSecret("tok_9f8e7d6c5b4a", secrets);
    addSecret("postgres://ci:p%20ss%20w0rd!@db.internal:5432/ticket_test", secrets);
    const logged = blocks.map(({ printed }) => {
      const kept: string[] = [];
      const out = new LineRedactor(line => kept.push(line), secrets);
      out.write(printed.join("\n") + "\n");
      out.end();
      // Everything printed for one test, heading and markers included, is within 40 lines and 4 KB.
      expect(printed.length).toBeLessThanOrEqual(40);
      expect(Buffer.byteLength(printed.join("\n") + "\n")).toBeLessThanOrEqual(4096);
      const text = kept.join("\n");
      expect(text).not.toMatch(/tok_|w0rd|p ss/);
      return text;
    });
    // The heading, then the error from bun's code frame on (not the test's own output); the cut is marked.
    expect(blocks[0].printed[0]).toBe("--- s1: (fail) noisy");
    expect(blocks[0].printed[1]).toMatch(/^ {2}\d+ \| /);
    expect(logged[0]).not.toContain("noise 0");
    expect(logged[0]).not.toMatch(/^ {2}error: a passing test's log line$/m);
    expect(logged[0]).toContain("  error: expect(received).toEqual(expected)");
    expect(logged[0]).toContain('  +   "[redacted]",');
    expect(blocks[0].printed.at(-1)).toBe("  [... cut]");
    // The over-long line is dropped whole, never cut; the lines after it are kept.
    expect(logged[1]).toContain("  error: short line\n  [line of 11000 bytes dropped]\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
