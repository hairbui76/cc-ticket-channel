#!/usr/bin/env bun
// CI runner (Goal 20): watches the wip/* branches of the GitHub remote and runs the full test suite
// on every new head, one run at a time, at the lowest CPU and IO priority, and posts each run to the
// broker (POST /v1/ci/runs). Runs as its own Unix user (ticketci) under the system unit
// deploy/ci/ticket-ci.service, installed by deploy/ci/install.sh; see docs/ci.md for the broker
// contract. Every path derives from $HOME or the environment.
//
// Every CI_POLL_SECONDS (30) it runs `git ls-remote origin 'refs/heads/wip/*'` in a dedicated bare
// clone (CI_CLONE_DIR or CI_REPO, default ~/ci/repo.git, created from CI_REMOTE_URL on first start).
// The last tested sha per branch is kept in CI_STATE_DIR/state.json (default ~/.local/state/ticket-ci).
// The first start without a state file records the current heads without running them; a deleted
// branch is dropped (and its pending or running run cancelled).
//
// A new head is queued FIFO by first sight; a newer head of a queued branch replaces the queued one,
// and a newer head of the running branch cancels that run and runs next. A run fetches the head,
// makes a fresh worktree CI_RUNS_DIR/<sha8> (default ~/ci/runs), runs `bun install --frozen-lockfile`
// and then CI_TEST_CMD (default `bun run test:full --shards 8`) under nice -n 19 ionice -c3, and
// removes the worktree. Both run branch code, so both run MASKED (maskArgv, maskEnv): a bwrap
// sandbox with the filesystem read-only but the worktree, ~/.config/ticket-ci (the token
// TICKET_CI_TOKEN_FILE, the env file, the database URL file TEST_DATABASE_URL_FILE), ~/.ssh,
// ~/.ticket-channel, ~/.claude and ~/.codex hidden, the runner's processes invisible, a private /tmp
// as TMPDIR, and an allow-listed environment (TEST_DATABASE_URL passed, no TICKET_* or token). It
// needs /usr/bin/bwrap and its AppArmor profile (deploy/systemd/README.md, Claude session sandbox). A
// run is capped at CI_RUN_TIMEOUT_MIN (30) minutes: status 'error'. Cancelling a run kills its whole
// process tree: its process group, every descendant (/proc parent links) and every process carrying
// the run's CI_RUN_MARK environment marker (also ones that left the group or were reparented):
// SIGTERM, then SIGKILL after CI_KILL_GRACE_MS (10 s), until none is left.
//
// Secrets (the broker token, TEST_DATABASE_URL and its password, credentials in any URL) are
// redacted from every line written to the journal and to the per-run logs
// (CI_STATE_DIR/logs/<sha8>.log, the last 50 kept).
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type Status = "running" | "passed" | "failed" | "cancelled" | "error";

const env = process.env;
const home = homedir();

/**
 * KEY=VALUE lines (# comments, optional quotes) of the runner's env file, read by the runner itself
 * as its own user: systemd's EnvironmentFile= would read it as root, following a symlink the CI user
 * planted. Variables already set win.
 */
export function loadEnvFile(file: string, into: NodeJS.ProcessEnv = env) {
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch { return; }
  for (const line of text.split("\n")) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!match || into[match[1]] !== undefined) continue;
    const value = match[2].trim();
    into[match[1]] = /^(["']).*\1$/.test(value) ? value.slice(1, -1) : value;
  }
}
if (import.meta.main) loadEnvFile(env.CI_ENV_FILE || join(home, ".config", "ticket-ci", "env"));
const num = (value: string | undefined, fallback: number) => {
  const n = Number(value);
  return value !== undefined && value !== "" && Number.isFinite(n) && n >= 0 ? n : fallback;
};

const config = {
  remoteUrl: env.CI_REMOTE_URL ?? "",
  repo: env.CI_CLONE_DIR || env.CI_REPO || join(home, "ci", "repo.git"),
  runsDir: env.CI_RUNS_DIR || join(home, "ci", "runs"),
  stateDir: env.CI_STATE_DIR || join(home, ".local", "state", "ticket-ci"),
  pollMs: num(env.CI_POLL_SECONDS, 30) * 1000,
  testCmd: env.CI_TEST_CMD || "bun run test:full --shards 8",
  runTimeoutMs: num(env.CI_RUN_TIMEOUT_MIN, 30) * 60_000,
  killGraceMs: num(env.CI_KILL_GRACE_MS, 10_000),
  postRetryMs: num(env.CI_POST_RETRY_SECONDS, 300) * 1000,
  brokerUrl: (env.TICKET_BROKER_URL ?? "").replace(/\/+$/, ""),
  tokenFile: env.TICKET_CI_TOKEN_FILE || join(home, ".config", "ticket-ci", "ci.token"),
  testDbUrlFile: env.TEST_DATABASE_URL_FILE || join(home, ".config", "ticket-ci", "test-database-url"),
  keepLogs: 50,
};

// ---------------------------------------------------------------------------------------------
// Redaction

const REDACTED = "[redacted]";
/** Values never written anywhere; grows as secrets are read (the token is re-read per post). */
const secrets = new Set<string>();

/** Register a secret (and, for a URL, its decoded and raw userinfo parts). Short values are ignored. */
export function addSecret(value: string | undefined, into: Set<string> = secrets) {
  const text = value?.trim();
  if (!text || text.length < 6) return;
  into.add(text);
  try {
    const url = new URL(text);
    for (const part of [url.password, url.username]) {
      if (part.length >= 6) { into.add(part); into.add(decodeURIComponent(part)); }
    }
  } catch { /* not a URL */ }
}

/**
 * The text with every registered secret replaced, and the userinfo of every URL
 * (scheme://user:pass@host) replaced as well, registered or not.
 */
export function redact(text: string, from: Set<string> = secrets): string {
  let out = text;
  // Longest first, so a URL is replaced whole before its password is.
  for (const secret of [...from].sort((a, b) => b.length - a.length)) out = out.split(secret).join(REDACTED);
  // The lookbehind anchors a match at the start of a scheme (linear time on long lines of "a-a-a-...").
  return out.replace(/(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, `$1${REDACTED}@`);
}

/**
 * Line-buffered redaction for a stream: a secret split across two chunks is still found, because
 * only whole lines are redacted (the rest is held until the next newline or the end).
 */
export class LineRedactor {
  private pending = "";
  constructor(private readonly emit: (line: string) => void, private readonly from: Set<string> = secrets) {}
  write(chunk: string) {
    const lines = (this.pending + chunk).split("\n");
    this.pending = lines.pop()!;
    // A newline-less flood is cut (and redacted) at 1 MB instead of growing without bound.
    if (this.pending.length > 1_000_000) { lines.push(this.pending); this.pending = ""; }
    for (const line of lines) this.emit(redact(line, this.from));
  }
  end() {
    if (this.pending) this.emit(redact(this.pending, this.from));
    this.pending = "";
  }
}

const log = (line: string) => console.log(redact(line));

// ---------------------------------------------------------------------------------------------
// Process trees

/** Start time (field 22 of /proc/<pid>/stat, clock ticks since boot) of a stat line, or undefined. */
function startTicks(stat: string): number | undefined {
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const ticks = Number(fields[19]);
  return Number.isFinite(ticks) ? ticks : undefined;
}

type ProcInfo = { pid: number; ppid: number; pgrp: number; zombie: boolean; born: number };

function procs(): ProcInfo[] {
  const out: ProcInfo[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const born = startTicks(stat);
      if (born === undefined) continue;
      out.push({ pid: Number(name), ppid: Number(rest[1]), pgrp: Number(rest[2]), zombie: rest[0] === "Z", born });
    } catch { /* gone */ }
  }
  return out;
}

/** A process tree to kill: the root child, whether its exit was observed, its marker and its birth. */
export type Tree = { pid?: number; exited: () => boolean; mark: string; since: number };

/** Start ticks of a just-spawned child; this runner's own (an older lower bound) if it cannot be read. */
export function childTicks(pid: number | undefined): number {
  for (const path of [`/proc/${pid}/stat`, "/proc/self/stat"]) {
    try { const ticks = startTicks(readFileSync(path, "utf8")); if (ticks !== undefined) return ticks; } catch { /* next */ }
  }
  return 0;
}

/**
 * Live members of the tree: descendants of the root (only while its exit is unobserved, so a
 * reused pid is never walked) and every process carrying CI_RUN_MARK=<mark>. Only processes born
 * after `since` are considered, and their environment is read only then: an older process (another
 * actor's worker, say) is never inspected. This process is never included.
 */
export function members(tree: Tree): number[] {
  const all = procs().filter(p => p.born >= tree.since && p.pid !== process.pid);
  const found = new Set<number>();
  if (tree.pid && !tree.exited()) {
    const children = new Map<number, number[]>();
    for (const p of all) children.set(p.ppid, [...(children.get(p.ppid) ?? []), p.pid]);
    const stack = [tree.pid];
    while (stack.length) {
      const pid = stack.pop()!;
      if (found.has(pid)) continue;
      found.add(pid);
      stack.push(...(children.get(pid) ?? []));
    }
  }
  // The root's group, also after the root exited (a pid is not reused while it names a live group),
  // catches a process that scrubbed its environment but stayed in the group.
  if (tree.pid) for (const p of all) if (p.pgrp === tree.pid) found.add(p.pid);
  const entry = `CI_RUN_MARK=${tree.mark}`;
  for (const p of all) {
    if (found.has(p.pid)) continue;
    try { if (readFileSync(`/proc/${p.pid}/environ`, "utf8").split("\0").includes(entry)) found.add(p.pid); } catch { /* gone or not ours */ }
  }
  const zombies = new Set(all.filter(p => p.zombie).map(p => p.pid));
  return [...found].filter(pid => !zombies.has(pid) && existsSync(`/proc/${pid}`));
}

function signalTree(tree: Tree, signal: NodeJS.Signals) {
  if (tree.pid && !tree.exited()) { try { process.kill(-tree.pid, signal); } catch { /* group gone */ } }
  for (const pid of members(tree)) { try { process.kill(pid, signal); } catch { /* gone */ } }
}

/**
 * Kill the whole tree: SIGTERM to its group and every member, SIGKILL after the grace, repeated
 * until no member is left (bounded: SIGKILL cannot be ignored and zombies are not counted).
 */
export async function killTree(tree: Tree, graceMs = config.killGraceMs): Promise<number[]> {
  signalTree(tree, "SIGTERM");
  const end = performance.now() + graceMs;
  while (performance.now() < end && members(tree).length) await Bun.sleep(100);
  for (let pass = 0; pass < 100; pass++) {
    if (!members(tree).length) return [];
    signalTree(tree, "SIGKILL");
    await Bun.sleep(100);
  }
  return members(tree);
}

// ---------------------------------------------------------------------------------------------
// Child environment and commands

/** The environment of every run step: TICKET_* and CI_* stripped, plus the run's marker. */
export function childEnv(base: NodeJS.ProcessEnv, mark: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined || name.startsWith("TICKET_") || name.startsWith("CI_")) continue;
    out[name] = value;
  }
  // git: never prompt; abort a transfer stalled below 1 KB/s for 60 s.
  return { ...out, CI_RUN_MARK: mark, GIT_TERMINAL_PROMPT: "0", GIT_HTTP_LOW_SPEED_LIMIT: "1000", GIT_HTTP_LOW_SPEED_TIME: "60" };
}

/** A short command (git plumbing) with a timeout; output captured, never logged unredacted. */
async function exec(argv: string[], opts: { cwd?: string; timeoutMs?: number } = {}) {
  const proc = Bun.spawn(argv, {
    cwd: opts.cwd, env: childEnv(env, ""),
    stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: opts.timeoutMs ?? 120_000, killSignal: "SIGKILL",
  });
  const reads = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  // A helper (git-remote-https) holding the pipes after git exited must not hang the caller.
  const done = await Promise.race([reads, Bun.sleep(2_000).then(() => undefined)]);
  if (!done) { void proc.stdout.cancel().catch(() => undefined); void proc.stderr.cancel().catch(() => undefined); }
  return { code, stdout: done?.[0] ?? "", stderr: done?.[1] ?? "" };
}

const BRANCH = /^wip\/[A-Za-z0-9._\/-]+$/;
const SHA = /^[0-9a-f]{40}$/;
const validBranch = (branch: string) => BRANCH.test(branch) && !branch.includes("..") && !branch.endsWith(".lock") && !branch.endsWith("/");

/** Parse `git ls-remote` output into branch -> sha (only well-formed wip/* names). */
export function parseLsRemote(text: string): Map<string, string> {
  const heads = new Map<string, string>();
  for (const line of text.split("\n")) {
    const match = /^([0-9a-f]{40})\trefs\/heads\/(\S+)$/.exec(line.trim());
    if (match && validBranch(match[2])) heads.set(match[2], match[1]);
  }
  return heads;
}

// ---------------------------------------------------------------------------------------------
// test:full output

export type Summary = { found: boolean; passed: number; failed: number; skipped: number; failing: string[]; problems: string[] };

const count = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 0;
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === "string");

/**
 * Counts and failing names from `bun run test:full` output (scripts/test-sharded.ts). First choice:
 * its last `TEST_FULL_SUMMARY {json}` line ({pass, fail, skip, todo, failing: ["sN: name"],
 * problems}; todo counts as skipped, the shard prefix is dropped). Fallback when that line is
 * missing or malformed: the `total` row of its table (files pass skip fail todo) and the
 * `  sN: (fail) name` lines of its problem list; other problem lines (a crashed or timed-out shard)
 * go to `problems`.
 */
export function parseSummary(lines: string[]): Summary {
  const json = lines.findLast(line => line.startsWith("TEST_FULL_SUMMARY {"));
  if (json) {
    try {
      const data = JSON.parse(json.slice("TEST_FULL_SUMMARY ".length));
      if (count(data.pass) && count(data.fail) && count(data.skip) && count(data.todo) && strings(data.failing) && strings(data.problems)) {
        const failing = [...new Set(data.failing.map(name => name.replace(/^[a-z]+\d+: /, "")))];
        return {
          found: true, passed: data.pass, failed: data.fail, skipped: data.skip + data.todo,
          failing: failing.slice(0, 50).map(name => name.slice(0, 200)), problems: data.problems.slice(0, 50),
        };
      }
    } catch { /* malformed: the table below */ }
  }
  return parseTable(lines);
}

function parseTable(lines: string[]): Summary {
  const summary: Summary = { found: false, passed: 0, failed: 0, skipped: 0, failing: [], problems: [] };
  let inProblems = false;
  for (const line of lines) {
    const total = /^total\s+\d+\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s/.exec(line + " ");
    if (total) {
      summary.found = true;
      summary.passed = Number(total[1]);
      summary.skipped = Number(total[2]) + Number(total[4]);
      summary.failed = Number(total[3]);
      continue;
    }
    if (/^\d+ problems?:$/.test(line)) { inProblems = true; continue; }
    if (!inProblems || !line.startsWith("  ")) continue;
    const fail = /^ {2}[a-z]+\d+: \(fail\) (.+)$/.exec(line);
    if (fail) { if (!summary.failing.includes(fail[1])) summary.failing.push(fail[1]); }
    else summary.problems.push(line.trim());
  }
  summary.failing = summary.failing.slice(0, 50).map(name => name.slice(0, 200));
  return summary;
}

// ---------------------------------------------------------------------------------------------
// Broker

type Body = {
  branch: string; sha: string; status: Status; passed: number; failed: number; skipped: number;
  failing: string[]; wall_seconds: number; started_at: string; finished_at: string | null; note: string;
};

let postingWarned = false;

/**
 * The broker connection never overlaps branch code (review finding: a masked step shares the network
 * namespace and could listen on a free broker port, 127.0.0.1:8765 during a tunnel restart, and catch
 * the bearer token). A post attempt starts only while no masked step runs; a masked step starts only
 * once no attempt is in flight, and its processes are gone (pid namespace, killTree) before it ends.
 */
let maskedSteps = 0;
const inFlight = new Set<Promise<unknown>>();
let maskedDone: Array<() => void> = [];
const masksIdle = () => maskedSteps === 0 ? Promise.resolve() : new Promise<void>(resolve => maskedDone.push(resolve));
/** Set when the runner stops: posts make their current attempt and do not retry. */
let stopRequested = false;

/**
 * POST one run record. Network errors and 5xx retry with backoff until `retryMs` has passed; 4xx
 * (404: the broker has no /v1/ci/runs yet) is logged once per run and skipped.
 */
async function post(body: Body, run: { warned4xx: boolean }, retryMs: number) {
  if (!config.brokerUrl) {
    if (!postingWarned) log("posting disabled: TICKET_BROKER_URL is not set");
    postingWarned = true;
    return;
  }
  const started = performance.now();
  for (let attempt = 0; ; attempt++) {
    let why: string;
    // 'running' is best-effort: once branch code runs it is dropped, so the final post never queues behind it.
    if (body.status === "running" && maskedSteps > 0) { log(`post running ${body.branch} ${body.sha.slice(0, 8)} dropped: not delivered before the masked steps`); return; }
    while (maskedSteps > 0) await masksIdle();
    try {
      const token = readFileSync(config.tokenFile, "utf8").trim();
      addSecret(token);
      // Synchronous from the check above to here: no masked step can start in between.
      const attempt = (async () => {
        const reply = await fetch(`${config.brokerUrl}/v1/ci/runs`, {
          method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(stopRequested ? 5_000 : 15_000), redirect: "error",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        });
        await reply.arrayBuffer().catch(() => undefined);
        return reply;
      })();
      inFlight.add(attempt);
      let response: Response;
      try { response = await attempt; } finally { inFlight.delete(attempt); }
      if (response.ok) return;
      if (response.status < 500) {
        if (!run.warned4xx) log(`post ${body.status} ${body.branch} ${body.sha.slice(0, 8)}: HTTP ${response.status}; not retried (logged once per run)`);
        run.warned4xx = true;
        return;
      }
      why = `HTTP ${response.status}`;
    } catch (error) {
      why = (error as Error).message ?? String(error);
    }
    const delay = Math.min(30_000, 1_000 * 2 ** attempt);
    if (stopRequested || performance.now() - started + delay > retryMs) {
      log(`post ${body.status} ${body.branch} ${body.sha.slice(0, 8)} given up: ${why}`);
      return;
    }
    if (attempt === 0) log(`post ${body.status} ${body.branch} ${body.sha.slice(0, 8)} failed (${why}); retrying`);
    await Bun.sleep(delay);
  }
}

// ---------------------------------------------------------------------------------------------
// Runs

type Pending = { branch: string; sha: string };
type Run = Pending & {
  mark: string; startedAt: Date; started: number; logFile: string; logBytes: number;
  cancelled?: string; timedOut: boolean; tree?: Tree; child?: ChildProcess;
  warned4xx: boolean; posting: Promise<void>; done?: Promise<void>;
};

const sha8 = (sha: string) => sha.slice(0, 8);

function runLog(run: Run, line: string) {
  try { appendFileSync(run.logFile, redact(line) + "\n"); } catch { /* log dir gone: journal still has the gist */ }
}

/**
 * One step of a run in its own process group, output into the run log (redacted, line by line);
 * `keep` collects the lines too. Resolves with the exit code (null when killed).
 */
/** Bytes of branch output written to one run log; the rest is dropped after one marker line. */
const LOG_CAP = 20_000_000;

/**
 * The output kept in memory for parseSummary: the last TAIL_CAP bytes of lines, plus the last
 * TEST_FULL_SUMMARY line wherever it appeared (LineRedactor already cuts a line at 1 MB).
 */
const TAIL_CAP = 2_000_000;
export class Tail {
  private lines: string[] = [];
  private bytes = 0;
  private summary?: string;
  push(line: string) {
    if (line.startsWith("TEST_FULL_SUMMARY {")) this.summary = line;
    this.lines.push(line);
    this.bytes += line.length + 1;
    while (this.bytes > TAIL_CAP && this.lines.length > 1) this.bytes -= this.lines.shift()!.length + 1;
  }
  all(): string[] { return this.summary ? [...this.lines, this.summary] : [...this.lines]; }
}

function step(run: Run, argv: string[], shown: string, cwd: string, keep?: Tail, stepEnv = childEnv(env, run.mark)): Promise<number | null> {
  // A cancel or timeout between two steps: the next one never starts (spawning below is synchronous,
  // so a cancel either sees this flag or kills the new child).
  if (run.cancelled || run.timedOut) return Promise.resolve(null);
  runLog(run, `$ ${shown}`);
  return new Promise(resolve => {
    const child = spawn(argv[0], argv.slice(1), { cwd, env: stepEnv, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let exited = false;
    run.child = child;
    // Every process of the run is born after its first step started: older ones are never inspected.
    run.tree = { pid: child.pid, exited: () => exited, mark: run.mark, since: run.tree?.since ?? childTicks(child.pid) };
    const emit = (line: string) => {
      // Branch output is bounded on disk (LOG_CAP per run log, then one marker line) and in memory (keep).
      if (run.logBytes <= LOG_CAP) {
        const bytes = Buffer.byteLength(line) + 1;
        const fits = run.logBytes + bytes <= LOG_CAP;
        run.logBytes = fits ? run.logBytes + bytes : LOG_CAP + 1;
        try { appendFileSync(run.logFile, fits ? line + "\n" : `[output truncated at ${LOG_CAP / 1_000_000} MB]\n`); } catch { /* ignore */ }
      }
      keep?.push(line);
    };
    // One redactor per pipe: interleaved stdout and stderr chunks never split a secret's line.
    const outs = [new LineRedactor(emit), new LineRedactor(emit)];
    child.stdout!.on("data", (chunk: Buffer) => outs[0].write(chunk.toString()));
    child.stderr!.on("data", (chunk: Buffer) => outs[1].write(chunk.toString()));
    let settled = false;
    const finish = (code: number | null) => { if (settled) return; settled = true; for (const out of outs) out.end(); resolve(code); };
    child.on("error", error => { runLog(run, `spawn failed: ${error.message}`); exited = true; finish(null); });
    child.on("exit", () => { exited = true; });
    // A grandchild holding the pipes must not hold the run: give up on them shortly after the exit.
    child.on("exit", (code) => setTimeout(() => { child.stdout!.destroy(); child.stderr!.destroy(); finish(code); }, 2_000));
    child.on("close", code => finish(code));
  });
}

/** Masked steps are the OOM killer's first choice (the unit gives the runner OOMScoreAdjust=-900). */
const OOM_FIRST = existsSync("/usr/bin/choom") ? ["/usr/bin/choom", "-n", "1000", "--"] : [];

const PRIORITY = [
  ...(existsSync("/usr/bin/setpriv") ? ["/usr/bin/setpriv", "--pdeathsig", "KILL", "--"] : []),
  ...(existsSync("/usr/bin/nice") ? ["/usr/bin/nice", "-n", "19"] : []),
  ...(existsSync("/usr/bin/ionice") ? ["/usr/bin/ionice", "-c3"] : []),
];

/** Hidden from the masked steps (owner op 467): the CI token, env and database URL file, SSH keys, agent homes. */
export const MASKED = [".config/ticket-ci", ".ssh", ".ticket-channel", ".claude", ".codex"];

/**
 * The bwrap prefix of the steps that run branch code (`bun install` runs package scripts, then the
 * test command), modelled on the Claude sandbox (ts/claude-sandbox.ts sandboxArgs): own pid, IPC and
 * UTS namespaces (the runner and its environment are invisible), the whole filesystem READ-ONLY (no
 * write reaches the runner, its bun, its state or the user's startup files), empty tmpfs on /tmp
 * (the run's private TMPDIR and caches), /var/tmp, /dev/shm and /run/user (no user-manager bus:
 * `systemd-run --user` cannot escape), an empty tmpfs on every existing MASKED directory under
 * `home` and on each secret file's directory (the token, the database URL file), /dev/null over a
 * secret file's real path outside those (a symlinked token), and `writable` (the worktree) read-write.
 * Nested bwrap (the suite's containment tests) works inside it.
 */
/** tmpfs sizes in the mask: /tmp holds the test run's scratch, logs and caches (venv ~60 MB); the rest stay small. */
const TMP_SIZE = 2 * 1024 ** 3;
const SMALL_TMPFS = 64 * 1024 ** 2;

export function maskArgv(home: string, secretFiles: string[], writable: string[], masked = MASKED, bwrap = "/usr/bin/bwrap"): string[] {
  const args = [bwrap, "--die-with-parent", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try",
    "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--size", String(TMP_SIZE), "--tmpfs", "/tmp", "--size", String(SMALL_TMPFS), "--tmpfs", "/dev/shm"];
  const real = (path: string) => { try { return realpathSync(path); } catch { return undefined; } };
  const files = secretFiles.filter(Boolean);
  const parents = files.map(file => dirname(file)).filter(dir => dir !== home && dir !== "/");
  const hidden = new Set<string>();
  for (const dir of ["/var/tmp", "/run/user", ...masked.map(path => join(home, path)), ...parents]) {
    const path = real(dir);
    if (path && statSync(path).isDirectory() && !hidden.has(path)) { hidden.add(path); args.push("--size", String(SMALL_TMPFS), "--tmpfs", path); }
  }
  // A secret file (or a symlink's target) outside every hidden directory: an unreadable file over it.
  for (const file of files) {
    const path = real(file);
    if (path && ![...hidden].some(dir => path.startsWith(dir + "/"))) args.push("--ro-bind", "/dev/null", path);
  }
  for (const dir of writable) args.push("--bind", dir, dir);
  return [...args, "--"];
}

const MASK_KEEP = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TZ", "TERM", "TEST_DATABASE_URL",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS"];

/**
 * The environment of a masked step, an allow-list (no TICKET_*, CI_* but the run marker, token,
 * key, bus or agent variable gets in): the user and locale, PATH, proxies, TEST_DATABASE_URL, the
 * run marker, and TMPDIR plus the bun, uv and test-venv caches in the private /tmp (nothing a run
 * writes reaches the next run). `venvCache`: a prebuilt test venv cache to reuse read-only.
 */
export function maskEnv(base: NodeJS.ProcessEnv, mark: string, venvCache = "/tmp/test-venv"): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of MASK_KEEP) if (base[name] !== undefined) out[name] = base[name]!;
  return { ...out, CI_RUN_MARK: mark, TMPDIR: "/tmp", TMP: "/tmp", TEMP: "/tmp", XDG_CACHE_HOME: "/tmp/cache",
    BUN_INSTALL_CACHE_DIR: "/tmp/bun-cache", UV_CACHE_DIR: "/tmp/uv-cache", TEST_VENV_CACHE: venvCache };
}

/**
 * ~/.cache/ticket-test-venv (built by deploy/ci/install.sh) when it holds a complete venv for the
 * worktree's requirements.txt (as scripts/test-venv.ts keys it); otherwise a per-run one in /tmp.
 * Call it before any branch code ran; branch content is read only as a small regular file (a
 * committed symlink to /dev/zero, say, must not hang the runner).
 */
function venvCacheFor(dir: string): string {
  const cache = join(home, ".cache", "ticket-test-venv");
  try {
    const file = join(dir, "requirements.txt");
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 1_000_000) return "/tmp/test-venv";
    const hash = createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 16);
    if ([`${hash}.current`, hash].some(name => existsSync(join(cache, name, ".complete")))) return cache;
  } catch { /* no requirements.txt */ }
  return "/tmp/test-venv";
}

async function cancel(run: Run, reason: string) {
  if (run.cancelled || run.timedOut) return;
  run.cancelled = reason;
  log(`cancel ${run.branch} ${sha8(run.sha)}: ${reason}`);
  runLog(run, `cancelling: ${reason}`);
  if (run.tree) {
    const left = await killTree(run.tree);
    if (left.length) log(`cancel ${run.branch} ${sha8(run.sha)}: ${left.length} processes survived SIGKILL: ${left.join(" ")}`);
  }
}

/** Make every directory under `dir` writable again (lstat: symlinks are never followed), so branch code cannot leave an undeletable tree. */
function unlockTree(dir: string) {
  try {
    if (!lstatSync(dir).isDirectory()) return;
    chmodSync(dir, 0o700);
    for (const name of readdirSync(dir)) unlockTree(join(dir, name));
  } catch { /* gone or not ours */ }
}

async function removeWorktree(dir: string) {
  unlockTree(dir);
  if (existsSync(dir)) await exec(["git", "-C", config.repo, "worktree", "remove", "--force", dir]).catch(() => undefined);
  rmSync(dir, { recursive: true, force: true });
  await exec(["git", "-C", config.repo, "worktree", "prune"]).catch(() => undefined);
}

function pruneLogs(dir: string) {
  try {
    const files = readdirSync(dir).filter(name => name.endsWith(".log"))
      .map(name => ({ name, mtime: statSync(join(dir, name)).mtimeMs })).sort((a, b) => b.mtime - a.mtime);
    for (const file of files.slice(config.keepLogs)) unlinkSync(join(dir, file.name));
  } catch { /* ignore */ }
}

/** Run one head end to end; returns the final status (state is updated by the caller). */
async function execute(run: Run): Promise<{ status: Status; retry: boolean }> {
  const logs = join(config.stateDir, "logs");
  mkdirSync(logs, { recursive: true });
  // A re-run of the same head (after a restart) starts its log afresh: the cap holds per file.
  try { writeFileSync(run.logFile, ""); } catch { /* the journal still has the gist */ }
  runLog(run, `=== ${run.branch} ${run.sha} started ${run.startedAt.toISOString()}`);
  log(`start ${run.branch} ${sha8(run.sha)}`);
  const base = { branch: run.branch, sha: run.sha, passed: 0, failed: 0, skipped: 0, failing: [] as string[], started_at: run.startedAt.toISOString() };
  run.posting = post({ ...base, status: "running", wall_seconds: 0, finished_at: null, note: "" }, run, config.postRetryMs);
  const timer = setTimeout(() => {
    if (run.cancelled) return;
    run.timedOut = true;
    log(`timeout ${run.branch} ${sha8(run.sha)} after ${config.runTimeoutMs / 60_000} min`);
    runLog(run, "run timed out; killing its processes");
    if (run.tree) void killTree(run.tree);
  }, config.runTimeoutMs);

  const dir = join(config.runsDir, sha8(run.sha));
  const lines = new Tail();
  let status: Status = "error";
  let note = "";
  let retry = false;
  let summary: Summary | undefined;
  const halted = () => !!run.cancelled || run.timedOut;
  try {
    const fetched = await step(run, ["git", "-C", config.repo, "fetch", "--no-tags", "--quiet", "origin", `+refs/heads/${run.branch}:refs/ci/${run.branch}`], `git fetch origin ${run.branch}`, config.repo);
    if (halted()) throw new Error("halted");
    const has = await exec(["git", "-C", config.repo, "cat-file", "-e", `${run.sha}^{commit}`]);
    if (has.code !== 0) { retry = true; note = fetched === 0 ? "head not in the fetched branch (moved?)" : `git fetch failed (exit ${fetched})`; throw new Error("fetch"); }
    await removeWorktree(dir);
    const added = await step(run, ["git", "-C", config.repo, "worktree", "add", "--detach", dir, run.sha], `git worktree add ${dir}`, config.repo);
    if (halted()) throw new Error("halted");
    if (added !== 0) { retry = true; note = `git worktree add failed (exit ${added})`; throw new Error("worktree"); }
    const venvCache = venvCacheFor(dir);
    // Branch code runs from here on (package scripts, then the tests): masked (maskArgv, maskEnv),
    // never while a broker post is in flight, and none of its processes outlives its step.
    const masked = async (argv: string[], shown: string, keep: Tail | undefined, stepEnv: Record<string, string>) => {
      while (inFlight.size) await Promise.allSettled([...inFlight]);
      maskedSteps++;
      try {
        return await step(run, [...PRIORITY, ...OOM_FIRST, ...maskArgv(home, [config.tokenFile, config.testDbUrlFile], [dir]), ...argv], `(masked) ${shown}`, dir, keep, stepEnv);
      } finally {
        if (run.tree) await killTree(run.tree, 2_000);
        maskedSteps--;
        if (!maskedSteps) { const waiting = maskedDone; maskedDone = []; for (const resolve of waiting) resolve(); }
      }
    };
    const installed = await masked([process.execPath, "install", "--frozen-lockfile"], "bun install --frozen-lockfile", undefined, maskEnv(env, run.mark));
    if (halted()) throw new Error("halted");
    if (installed !== 0) { note = `bun install --frozen-lockfile failed (exit ${installed})`; throw new Error("install"); }
    // TMPDIR is the mask's private /tmp (tests expect tmpdir() under /tmp); TEST_DATABASE_URL via env.
    const code = await masked(["/bin/sh", "-c", config.testCmd], config.testCmd, lines, maskEnv(env, run.mark, venvCache));
    if (halted()) throw new Error("halted");
    summary = parseSummary(lines.all());
    if (code === 0) status = "passed";
    else if (summary.found || summary.failing.length) {
      status = "failed";
      if (!summary.failing.length) note = summary.problems.join("; ");
    } else note = `test command ended without a summary (exit ${code})` + (summary.problems.length ? ": " + summary.problems.join("; ") : "");
  } catch (error) {
    if ((error as Error).message !== "halted" && !note) note = `runner error: ${(error as Error).message}`;
  } finally {
    clearTimeout(timer);
    if (run.cancelled) { status = "cancelled"; note = run.cancelled; retry = false; }
    else if (run.timedOut) { retry = false; status = "error"; note = `timed out after ${config.runTimeoutMs / 60_000} min`; }
    // A step that ended on its own can leave processes behind: none outlives the run.
    if (run.tree) await killTree(run.tree, 2_000);
    await removeWorktree(dir).catch(() => undefined);
  }
  const wall = Math.round((performance.now() - run.started) / 100) / 10;
  const final: Body = {
    ...base, status, passed: summary?.passed ?? 0, failed: summary?.failed ?? 0, skipped: summary?.skipped ?? 0,
    failing: summary?.failing ?? [], wall_seconds: wall, finished_at: new Date().toISOString(), note: redact(note).slice(0, 500),
  };
  // The note can carry branch text (summary problems): one line, bounded, in the logs.
  const shownNote = final.note.replace(/[\x00-\x1f\x7f]/g, " ");
  runLog(run, `=== ${status} pass ${final.passed} fail ${final.failed} skip ${final.skipped} in ${wall}s${shownNote ? `: ${shownNote}` : ""}`);
  log(`done ${run.branch} ${sha8(run.sha)} ${status} ${final.passed}/${final.failed}/${final.skipped} ${wall}s${shownNote ? ` (${shownNote.slice(0, 120)})` : ""}`);
  // Runs never wait for the broker; the two posts of a run stay in order. Stopping: one short try.
  run.posting = run.posting.then(() => post(final, run, config.postRetryMs));
  pruneLogs(logs);
  return { status, retry };
}

// ---------------------------------------------------------------------------------------------
// Main loop

type State = { branches: Record<string, string> };

function loadState(file: string): State | undefined {
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    if (data && data.branches && typeof data.branches === "object" && !Array.isArray(data.branches)) return { branches: data.branches };
    log("state file malformed; starting as a first start");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") log(`state file unreadable (${(error as Error).message}); starting as a first start`);
  }
  return undefined;
}

function saveState(file: string, state: State) {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
  renameSync(tmp, file);
}

async function main() {
  // TEST_DATABASE_URL from the environment, else from its file; masked steps get it via env only.
  if (!env.TEST_DATABASE_URL) {
    try { const url = readFileSync(config.testDbUrlFile, "utf8").trim(); if (url) env.TEST_DATABASE_URL = url; } catch { /* unset */ }
  }
  addSecret(env.TEST_DATABASE_URL);
  addSecret(env.CI_REMOTE_URL);
  if (config.tokenFile) { try { addSecret(readFileSync(config.tokenFile, "utf8")); } catch { /* read again per post */ } }
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(config.remoteUrl)) { log("CI_REMOTE_URL must not carry credentials (the clone's config is readable by the tests); exiting"); return 2; }
  if (!config.remoteUrl && !existsSync(config.repo)) { log("CI_REMOTE_URL is not set and there is no CI clone; exiting"); return 2; }
  if (!env.TEST_DATABASE_URL) log("warning: TEST_DATABASE_URL is not set; database tests will skip or fail");
  mkdirSync(config.stateDir, { recursive: true });
  mkdirSync(config.runsDir, { recursive: true });
  if (!existsSync(config.repo)) {
    const init = await exec(["git", "init", "--bare", "--quiet", config.repo]);
    const remote = init.code === 0 ? await exec(["git", "-C", config.repo, "remote", "add", "origin", config.remoteUrl]) : init;
    if (remote.code !== 0) { log(`creating the CI clone failed: ${redact(remote.stderr.trim()).slice(0, 300)}`); rmSync(config.repo, { recursive: true, force: true }); return 1; }
    log(`created the CI clone ${config.repo}`);
  } else if (config.remoteUrl) {
    await exec(["git", "-C", config.repo, "remote", "set-url", "origin", config.remoteUrl]);
  }
  // Worktrees of a run that died with an earlier runner.
  for (const name of readdirSync(config.runsDir)) {
    if (!/^[0-9a-f]{8}$/.test(name)) continue;
    try { await removeWorktree(join(config.runsDir, name)); } catch (error) { log(`removing the leftover worktree ${name} failed: ${(error as Error).message}`); }
  }

  const stateFile = join(config.stateDir, "state.json");
  let state = loadState(stateFile);
  const queue: Pending[] = [];
  let current: Run | undefined;
  let heads = new Map<string, string>();
  let stopping = false;
  let working = false;
  let wake = () => {};
  /** Fetch or worktree failures (likely transient) per sha: the head is retried, at most 3 times. */
  const attempts = new Map<string, number>();

  const work = async () => {
    if (working) return;
    working = true;
    try {
      while (queue.length && !stopping) {
        const next = queue.shift()!;
        const run: Run = {
          ...next, mark: `ci-${sha8(next.sha)}-${randomBytes(6).toString("hex")}`, startedAt: new Date(), started: performance.now(),
          logFile: join(config.stateDir, "logs", `${sha8(next.sha)}.log`), logBytes: 0, timedOut: false, warned4xx: false, posting: Promise.resolve(),
        };
        current = run;
        let result: { status: Status; retry: boolean } = { status: "error", retry: false };
        try { result = await execute(run); }
        catch (error) { log(`run ${run.branch} ${sha8(run.sha)} failed in the runner: ${(error as Error).message}`); }
        current = undefined;
        const tries = (attempts.get(run.sha) ?? 0) + (result.retry ? 1 : 0);
        if (result.retry) attempts.set(run.sha, tries);
        const retry = result.retry && tries < 3;
        if (retry) log(`${run.branch} ${sha8(run.sha)} will be retried at the next poll (attempt ${tries} of 3)`);
        // Tested (passed, failed, error): never run again. Cancelled: superseded, deleted or stopping.
        if (result.status !== "cancelled" && !retry && heads.get(run.branch) !== undefined && state) {
          attempts.delete(run.sha);
          state.branches[run.branch] = run.sha;
          saveState(stateFile, state);
        }
        if (stopping) await run.posting;
      }
    } finally { working = false; }
  };

  const poll = async () => {
    const listed = await exec(["git", "-C", config.repo, "ls-remote", "origin", "refs/heads/wip/*"], { timeoutMs: 60_000 });
    if (listed.code !== 0) { log(`ls-remote failed (exit ${listed.code}): ${redact(listed.stderr.trim()).slice(0, 200)}`); return; }
    heads = parseLsRemote(listed.stdout);
    if (!state) {
      state = { branches: Object.fromEntries(heads) };
      saveState(stateFile, state);
      log(`first start: recorded ${heads.size} heads without running them`);
      return;
    }
    let changed = false;
    for (const branch of Object.keys(state.branches)) {
      if (!heads.has(branch)) { delete state.branches[branch]; changed = true; log(`dropped deleted branch ${branch}`); }
    }
    for (let i = queue.length - 1; i >= 0; i--) if (!heads.has(queue[i].branch)) queue.splice(i, 1);
    if (current && !heads.has(current.branch)) void cancel(current, "branch deleted");
    for (const [branch, sha] of heads) {
      if (state.branches[branch] === sha || (current?.branch === branch && current.sha === sha)) {
        // Reverted to the tested (or running) head: a queued newer head of it is gone.
        const stale = queue.findIndex(entry => entry.branch === branch);
        if (stale >= 0) queue.splice(stale, 1);
        continue;
      }
      const pending = queue.find(entry => entry.branch === branch);
      if (pending) {
        if (pending.sha !== sha) { log(`queued ${branch} ${sha8(sha)} (replaces ${sha8(pending.sha)})`); pending.sha = sha; }
        continue;
      }
      if (current?.branch === branch) {
        queue.unshift({ branch, sha });
        log(`queued ${branch} ${sha8(sha)} next`);
        void cancel(current, `superseded by ${sha8(sha)}`);
        continue;
      }
      queue.push({ branch, sha });
      log(`queued ${branch} ${sha8(sha)}`);
    }
    if (changed) saveState(stateFile, state);
    void work();
  };

  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    stopRequested = true;
    log(`${signal}: stopping`);
    wake();
    if (current) await cancel(current, "runner stopped");
  };
  process.on("SIGTERM", () => void stop("SIGTERM"));
  process.on("SIGINT", () => void stop("SIGINT"));

  log(`watching wip/* every ${config.pollMs / 1000}s; ${redact(config.testCmd)}`);
  while (!stopping) {
    try { await poll(); } catch (error) { log(`poll failed: ${(error as Error).message}`); }
    if (stopping) break;
    await new Promise<void>(resolve => { const timer = setTimeout(resolve, config.pollMs); wake = () => { clearTimeout(timer); resolve(); }; });
  }
  // Bounded: systemd's TimeoutStopSec (60 s) must not be reached by a stuck step or post.
  const end = performance.now() + 40_000;
  while (working && performance.now() < end) await Bun.sleep(100);
  if (working) log("stop: a run did not end in time; exiting anyway");
  log("stopped");
  return 0;
}

if (import.meta.main) process.exit(await main());
