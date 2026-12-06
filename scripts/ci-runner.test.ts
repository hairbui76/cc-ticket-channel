// The CI runner's two security invariants: no secret reaches a log line, and cancelling a run
// leaves none of its processes alive.
import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addSecret, childTicks, killTree, LineRedactor } from "./ci-runner";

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
