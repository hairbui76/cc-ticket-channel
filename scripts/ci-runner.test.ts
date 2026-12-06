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
    // Real bun test output: a passing test, one failing after 100 lines of noise with a 100-line diff, one with a 10 KB line.
    writeFileSync(join(dir, "f.test.ts"), `import { expect, test } from "bun:test";
test("fine", () => {});
test("logs", () => { console.log("error: a passing test's log line"); });
test("noisy", () => { for (let i = 0; i < 100; i++) console.log("noise " + i); expect(["tok_9f8e7d6c5b4a", ...Array.from({ length: 100 }, (_, i) => i)]).toEqual([]); });
test("wide", () => { throw new Error("tok_9f8e7d6c5b4a " + "w".repeat(10000)); });
`);
    const run = spawnSync(process.execPath, ["test", "./f.test.ts"], { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH } });
    const blocks = firstErrorBlocks(run.stdout + run.stderr);
    expect(blocks.map(block => block.name)).toEqual(["noisy", "wide"]);
    const secrets = new Set<string>();
    addSecret("tok_9f8e7d6c5b4a", secrets);
    for (const { block } of blocks) {
      const kept: string[] = [];
      const out = new LineRedactor(line => kept.push(line), secrets);
      out.write(block.join("\n"));
      out.end();
      expect(kept.length).toBeLessThanOrEqual(41);
      expect(Buffer.byteLength(kept.join("\n"))).toBeLessThanOrEqual(4096 + 20);
      expect(kept.join("\n")).not.toContain("tok_9f8e7d6c5b4a");
    }
    // The block starts at the error (bun's code frame), not at the test's own output; the cut is marked.
    expect(blocks[0].block[0]).toMatch(/^\d+ \| /);
    expect(blocks[0].block).not.toContain("noise 0");
    expect(blocks[0].block).not.toContain("error: a passing test's log line");
    expect(blocks[0].block.join("\n")).toContain("error: expect(received).toEqual(expected)");
    expect(blocks[0].block.at(-1)).toBe("[... cut]");
    // A long line is cut at a word boundary: no prefix of a secret it might hold is left.
    expect(blocks[1].block.join("\n")).toMatch(/error: tok_9f8e7d6c5b4a \n\[\.\.\. cut\]$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
