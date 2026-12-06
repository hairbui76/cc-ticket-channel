#!/usr/bin/env bun
// Sharded full test suite: `bun run test:full [--shards N] [--record] [--shard-timeout MIN] [FILTER...]`.
//
// It finds the same test files as the serial `bun test ts/`, splits them into N shards balanced by
// scripts/test-durations.json (file size for files with no recorded duration), and runs every shard
// at once as its own `bun test <files>` process. Each shard has its own TMPDIR (and TMP, TEMP), so
// scratch files never meet; every test database is already a fresh tc_test_<label>_<random> one
// (ts/testing.ts), so shards never share a database either. Files in ISOLATED run alone after the
// shards. The environment follows the integrations: TICKET_* stripped, TICKET_FABLE_PROBE_SECONDS=0.
// Without TICKET_PYTHON the runner builds the test venv once (scripts/test-venv.ts, when present)
// and passes its python to every shard as TICKET_PYTHON.
//
// Each shard runs in its own process group under `setpriv --pdeathsig KILL` (it dies with the
// runner), with a timeout and a per-shard TEST_FULL_RUN marker in its environment, which every
// process it starts inherits. On a timeout, Ctrl-C, SIGTERM, SIGHUP or SIGQUIT, and when the shard's
// `bun test` exits, the runner sweeps every process carrying the marker (also ones that left the
// group or the session): SIGTERM, then SIGKILL after a grace, to completion; closing a shard never
// cancels a sweep. Shard logs stay in the run directory it prints. Exit status: 0 when every shard
// passed, 1 otherwise, 2 for a usage error, 130 when interrupted.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";

const root = join(import.meta.dir, "..");
/** TICKET_* variables the tests read as inputs: passed through when set, unlike every other TICKET_*. */
export const TEST_INPUTS = ["TICKET_REQUIRE_SANDBOX", "TICKET_PYTHON", "TICKET_STATUSLINE_PYTHON"];
const SETPRIV = "/usr/bin/setpriv";
/** How long a swept process gets after SIGTERM before SIGKILL. */
const SWEEP_GRACE_MS = Number(process.env.TEST_FULL_SWEEP_GRACE_MS ?? 5_000);
const durationsFile = join(root, "scripts", "test-durations.json");

/**
 * Files that need the machine to themselves; they run alone, after the shards. Every entry needs a
 * reason. Keep this empty unless a test truly cannot share the machine.
 */
export const ISOLATED: { file: string; reason: string }[] = [];

/** The test venv builder (scripts/test-venv.ts); it prints the venv's python. Optional. */
const testVenvScript = join(root, "scripts", "test-venv.ts");
/** Upper bound for building the venv (the builder bounds each of its two steps at 5 min). */
const VENV_BUILD_TIMEOUT_MS = 11 * 60_000;

/**
 * The TICKET_PYTHON every shard gets: the caller's when set; else the python the venv builder prints
 * (one build for the whole run instead of one per shard); else none, when there is no builder. A
 * failed build is an error, not a silent fallback.
 */
export function shardPython(base: NodeJS.ProcessEnv, script = testVenvScript, timeoutMs = VENV_BUILD_TIMEOUT_MS):
    { python?: string; built: boolean; error?: string } {
  if (base.TICKET_PYTHON) return { python: base.TICKET_PYTHON, built: false };
  if (!existsSync(script)) return { built: false };
  const run = spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "pipe"], killSignal: "SIGKILL" });
  const python = run.stdout?.trim().split("\n").pop()?.trim();
  if (run.status !== 0 || !python) {
    const why = run.error ? run.error.message : run.signal ? `killed by ${run.signal}` : `exit ${run.status}`;
    return { built: false, error: `building the test venv failed (${why}): ${(run.stderr ?? "").trim().slice(-2000)}` };
  }
  return { python, built: true };
}

// Bun's test file patterns: *.test.*, *_test.*, *.spec.*, *_spec.* with bun's extensions.
const TEST_FILE = /(\.|_)(test|spec)\.(ts|tsx|js|jsx|mts|cts|mjs|cjs)$/;

/**
 * Every test file of the repository that `bun test` runs: dot directories and node_modules are
 * skipped, dot files are kept (as bun does).
 */
export function discover(base = root): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { if (!entry.name.startsWith(".") && entry.name !== "node_modules") walk(path); }
      else if (entry.isFile() && TEST_FILE.test(entry.name)) found.push(relative(base, path));
    }
  };
  walk(base);
  return found.sort();
}

/** Recorded durations (ms per file), or {} when the file is missing or unreadable. */
export function readDurations(path = durationsFile): Record<string, number> {
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    return Object.fromEntries(Object.entries(data.files ?? {}).filter(([, ms]) => typeof ms === "number" && ms >= 0)) as Record<string, number>;
  } catch { return {}; }
}

/**
 * Greedy longest-first split: each file, heaviest first, goes to the lightest shard. A file with
 * no recorded duration weighs its size times the recorded ms per byte (1 ms per KB with no record).
 */
export function split(files: string[], shards: number, durations: Record<string, number>, sizeOf: (file: string) => number) {
  const known = files.filter(file => durations[file] !== undefined);
  const knownBytes = known.reduce((sum, file) => sum + sizeOf(file), 0);
  const knownMs = known.reduce((sum, file) => sum + durations[file], 0);
  const msPerByte = knownBytes > 0 && knownMs > 0 ? knownMs / knownBytes : 1 / 1024;
  const weight = (file: string) => durations[file] ?? sizeOf(file) * msPerByte;
  const bins = Array.from({ length: Math.max(1, Math.min(shards, files.length)) }, () => ({ files: [] as string[], weight: 0 }));
  for (const file of [...files].sort((a, b) => weight(b) - weight(a) || a.localeCompare(b))) {
    const bin = bins.reduce((best, bin) => bin.weight < best.weight ? bin : best);
    bin.files.push(file);
    bin.weight += weight(file);
  }
  return bins.filter(bin => bin.files.length > 0);
}

/** Fail unless every file is in exactly one group and the groups hold nothing else. */
export function checkAssignment(files: string[], groups: string[][]) {
  const seen = new Map<string, number>();
  for (const group of groups) for (const file of group) seen.set(file, (seen.get(file) ?? 0) + 1);
  const problems = [
    ...files.filter(file => seen.get(file) !== 1).map(file => `${file} is in ${seen.get(file) ?? 0} groups`),
    ...[...seen.keys()].filter(file => !files.includes(file)).map(file => `${file} was not discovered`),
  ];
  if (problems.length) throw new Error("Bad shard assignment: " + problems.join("; "));
}

/** The names of the TICKET_* variables a shard does not get: every one but TEST_INPUTS. */
export const strippedTicketVars = (base: NodeJS.ProcessEnv) =>
  Object.keys(base).filter(name => name.startsWith("TICKET_") && !TEST_INPUTS.includes(name)).sort();

/**
 * The environment every shard gets: the caller's minus TICKET_* (TEST_INPUTS kept), plus its own
 * scratch dirs and its marker (TEST_FULL_RUN), which every process it starts inherits.
 */
export function shardEnv(base: NodeJS.ProcessEnv, tmp: string, shard: string, mark = ""): Record<string, string> {
  const stripped = new Set(strippedTicketVars(base));
  const env = Object.fromEntries(Object.entries(base).filter(([name, value]) => !stripped.has(name) && value !== undefined)) as Record<string, string>;
  return { ...env, TICKET_FABLE_PROBE_SECONDS: "0", TMPDIR: tmp, TMP: tmp, TEMP: tmp, TEST_SHARD: shard, ...(mark ? { TEST_FULL_RUN: mark } : {}) };
}

export type Counts = { pass: number; skip: number; fail: number; todo: number; tests: number };

/** Counts and failing test names from bun test's console output. */
export function parseOutput(text: string) {
  const counts: Counts = { pass: 0, skip: 0, fail: 0, todo: 0, tests: 0 };
  let summary = false;
  for (const line of text.split("\n")) {
    const count = /^\s*(\d+) (pass|skip|fail|todo)$/.exec(line);
    if (count) counts[count[2] as keyof Counts] = Number(count[1]);
    const ran = /^Ran (\d+) tests? across \d+ files?/.exec(line);
    if (ran) { counts.tests = Number(ran[1]); summary = true; }
  }
  const failed = [...new Set(text.split("\n").filter(line => line.startsWith("(fail) ")).map(line => line.slice(7).replace(/ \[[\d.]+m?s\]$/, "")))];
  return { counts, failed, summary };
}

/** Bounds for the error blocks printed for CI: lines and bytes per failing test, tests per run. */
export const BLOCK_LINES = 40, BLOCK_BYTES = 4096, BLOCK_TESTS = 20;

/**
 * The first error block of each failing test in bun test's console output, as the lines to print:
 * a `--- <shard>: (fail) <name>` heading (the name cut at 200 characters), then the lines between the
 * previous result or file header line and the test's first `(fail)` line (bun prints a test's output
 * and error before its result), from the error on, indented by two spaces. Everything printed for one
 * test, heading and markers included, stays within `lines` lines and `bytes` bytes (newlines counted).
 * A line too long for what is left is never cut (a cut could split a secret that the CI runner's
 * redaction then misses): it is replaced by a `[line of N bytes dropped]` marker.
 */
export function firstErrorBlocks(text: string, shard: string, lines = BLOCK_LINES, bytes = BLOCK_BYTES): { name: string; printed: string[] }[] {
  const blocks: { name: string; printed: string[] }[] = [];
  const seen = new Set<string>();
  const size = (line: string) => Buffer.byteLength(line) + 1;
  // Room kept for the final "[... cut]" marker (one line); a dropped-line marker fits in it too.
  const RESERVE = 48;
  let start = 0;
  const all = text.split("\n");
  for (let i = 0; i < all.length; i++) {
    const line = all[i];
    if (/^\((pass|skip|todo)\) /.test(line) || /^\S.*\.test\.[cm]?[jt]sx?:$/.test(line)) { start = i + 1; continue; }
    if (!line.startsWith("(fail) ")) continue;
    const name = line.slice(7).replace(/ \[[\d.]+m?s\]$/, "");
    if (!seen.has(name)) {
      seen.add(name);
      // The name is never cut either: a heading too long for a quarter of the block's bytes names only its length.
      const heading = `--- ${shard}: (fail) ${name}`;
      const printed = [size(heading) <= bytes / 4 ? heading : `--- ${shard}: (fail) [name of ${Buffer.byteLength(name)} bytes dropped]`];
      let used = size(printed[0]);
      // The error is bun's last "error: ..." line before the result, with its code frame ("12 | ...", "  ^") above it;
      // output before it (this test's, or a passing test's that logged "error: ...") goes.
      const before = all.slice(start, i);
      let from = before.findLastIndex(text => /^error: |^\w*Error: /.test(text));
      while (from > 0 && /^\s*\d+ \| |^\s*\^\s*$/.test(before[from - 1])) from--;
      const body = before.slice(Math.max(from, 0));
      while (body.length && !body[0].trim()) body.shift();
      for (let k = 0; k < body.length; k++) {
        const last = k === body.length - 1;
        // Without the room for a final marker, only the very last line may still fit.
        const roomLines = lines - printed.length - (last ? 0 : 1);
        const roomBytes = bytes - used - (last ? 0 : RESERVE);
        if (roomLines < 1 || roomBytes < size("  [line of 0000 bytes dropped]")) { printed.push("  [... cut]"); break; }
        let out = `  ${body[k]}`;
        if (size(out) > roomBytes) out = `  [line of ${Buffer.byteLength(body[k])} bytes dropped]`;
        if (size(out) > roomBytes) { printed.push("  [... cut]"); break; }
        printed.push(out);
        used += size(out);
      }
      blocks.push({ name, printed });
    }
    start = i + 1;
  }
  return blocks;
}

/** Per-file times (ms) from a bun junit report: the top-level <testsuite> of each file. */
export function parseJunit(xml: string): Record<string, number> {
  const times: Record<string, number> = {};
  let depth = 0;
  for (const tag of xml.matchAll(/<(\/?)testsuite\b([^>]*?)(\/?)>/g)) {
    if (tag[1]) { depth--; continue; }
    if (depth === 0) {
      const file = /\bfile="([^"]*)"/.exec(tag[2])?.[1];
      const time = /\btime="([^"]*)"/.exec(tag[2])?.[1];
      if (file && time !== undefined) times[file] = Math.round(Number(time) * 1000);
    }
    if (!tag[3]) depth++;
  }
  return times;
}

type Shard = {
  name: string; files: string[]; dir: string; log: string; junit: string;
  child?: ChildProcess; started: number; wall: number; exit: number | null; signal: string | null; timedOut: boolean;
  output: string;
  /** TEST_FULL_RUN value of this shard. */
  mark: string;
  /** The leader's exit has been observed: its pid (and group id) are never signalled again. */
  exited: boolean;
  /** The sweep in progress, if any; the shard is not over until it ends. */
  sweeping?: Promise<void>;
};

/** Start time (field 22 of /proc/<pid>/stat, clock ticks since boot) of a stat line, or undefined. */
export function startTicks(stat: string): number | undefined {
  const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
  return Number.isFinite(ticks) ? ticks : undefined;
}

/** This runner's own start time, read the same way (undefined if it cannot be read: nothing is then scanned). */
export const RUNNER_START: number | undefined = (() => {
  try { return startTicks(readFileSync("/proc/self/stat", "utf8")); } catch { return undefined; }
})();

/**
 * Live (not zombie) processes whose environment holds TEST_FULL_RUN=mark, the runner excluded.
 * Only processes born during this run can carry the marker, so a process that started before the
 * runner (a long-running worker adapter, say) is skipped BEFORE its environment is read: other
 * processes' secrets are never read. Fail safe: a pid whose stat cannot be read or parsed is skipped.
 * `since` and `read` are seams for the tests.
 */
export function marked(mark: string, since: number | undefined = RUNNER_START, read: (path: string) => string = path => readFileSync(path, "utf8")): number[] {
  if (since === undefined) return [];
  const entry = `TEST_FULL_RUN=${mark}`;
  const found: number[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    try {
      const stat = read(`/proc/${name}/stat`);
      if (/\) Z /.test(stat)) continue;
      const born = startTicks(stat);
      if (born === undefined || born < since) continue;
      if (read(`/proc/${name}/environ`).split("\0").includes(entry)) found.push(Number(name));
    } catch { /* gone or not ours to read */ }
  }
  return found;
}

/**
 * Signal every process that carries mark. The marker is read just before each signal, so a pid
 * reused by an unrelated process (no marker) is left alone.
 */
function signalMarked(mark: string, signal: NodeJS.Signals) {
  for (const pid of marked(mark)) { try { process.kill(pid, signal); } catch { /* gone */ } }
}

/**
 * Stop everything of a shard: its group (only while the leader's exit is unobserved) and every
 * marked process: SIGTERM, then SIGKILL after the grace, until none is left. Runs to completion;
 * a second call joins the running sweep. `now` skips the grace (a second Ctrl-C).
 */
function sweep(shard: Shard, graceMs = SWEEP_GRACE_MS): Promise<void> {
  if (shard.sweeping) return shard.sweeping;
  shard.sweeping = (async () => {
    const pid = shard.child?.pid;
    if (pid && !shard.exited) { try { process.kill(-pid, "SIGTERM"); } catch { /* group gone */ } }
    signalMarked(shard.mark, "SIGTERM");
    const end = performance.now() + graceMs;
    while (marked(shard.mark).length && performance.now() < end) await Bun.sleep(100);
    // SIGKILL until nothing is left (bounded: SIGKILL cannot be ignored, zombies are not counted).
    for (let pass = 0; pass < 50; pass++) {
      if (pid && !shard.exited) { try { process.kill(-pid, "SIGKILL"); } catch { /* group gone */ } }
      const left = marked(shard.mark);
      if (!left.length) break;
      signalMarked(shard.mark, "SIGKILL");
      await Bun.sleep(100);
    }
  })();
  return shard.sweeping;
}

/** Run one group of files as `bun test`; resolves when it ends (or is killed after its timeout). */
function runShard(shard: Shard, timeoutMs: number, stream: boolean, base: NodeJS.ProcessEnv, quiet: boolean): Promise<void> {
  mkdirSync(join(shard.dir, "tmp"), { recursive: true });
  const out = createWriteStream(shard.log);
  // "./" makes each argument an exact path; a bare name is a substring filter in bun test.
  const args = ["test", "--reporter=junit", `--reporter-outfile=${shard.junit}`, ...(quiet ? ["--only-failures"] : []), ...shard.files.map(file => "./" + file)];
  shard.started = performance.now();
  // setpriv --pdeathsig KILL: the shard's bun dies if the runner itself is killed (SIGKILL included).
  const argv = existsSync(SETPRIV) ? [SETPRIV, "--pdeathsig", "KILL", "--", process.execPath, ...args] : [process.execPath, ...args];
  return new Promise(resolve => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd: root, env: shardEnv(base, join(shard.dir, "tmp"), shard.name, shard.mark),
      stdio: ["ignore", "pipe", "pipe"], detached: true,
    });
    shard.child = child;
    let pending = "";
    const onData = (chunk: Buffer) => {
      const text = chunk.toString();
      shard.output += text;
      out.write(text);
      pending += text;
      const lines = pending.split("\n");
      pending = lines.pop()!;
      for (const line of lines) if (!quiet && (stream || line.startsWith("(fail) "))) console.log(`[${shard.name}] ${line}`);
    };
    child.stdout!.on("data", onData);
    child.stderr!.on("data", onData);
    const timer = setTimeout(() => {
      shard.timedOut = true;
      if (!quiet) console.log(`[${shard.name}] timed out after ${duration(timeoutMs)}; stopping its processes`);
      void sweep(shard);
    }, timeoutMs);
    child.on("error", error => { shard.output += `\nspawn failed: ${error.message}\n`; });
    // When bun test itself exits: never signal its pid or group again, and sweep what it left (a
    // marked process anywhere). If something still holds the output pipes after that, stop waiting.
    let pipeTimer: ReturnType<typeof setTimeout> | undefined;
    child.on("exit", () => {
      shard.exited = true;
      clearTimeout(timer);
      void sweep(shard).then(() => {
        pipeTimer = setTimeout(() => { child.stdout!.destroy(); child.stderr!.destroy(); child.emit("close", child.exitCode, child.signalCode); }, 2_000);
      });
    });
    let closed = false;
    child.on("close", (code, signal) => {
      if (closed) return;
      closed = true;
      if (pipeTimer) clearTimeout(pipeTimer);
      clearTimeout(timer);
      shard.exited = true;
      shard.exit = code;
      shard.signal = signal;
      shard.wall = performance.now() - shard.started;
      // Closing never cancels a sweep: the shard ends when its sweep (always started) has ended.
      void sweep(shard).then(() => out.end(() => resolve()));
    });
  });
}

const seconds = (ms: number) => (ms / 1000).toFixed(1) + "s";
const duration = (ms: number) => ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : seconds(ms);

async function main() {
  const { values, positionals } = parseArgs({
    args: Bun.argv.slice(2), allowPositionals: true,
    options: {
      shards: { type: "string", default: "4" },
      record: { type: "boolean", default: false },
      "shard-timeout": { type: "string", default: "30" },
      stream: { type: "boolean", default: false },
      files: { type: "boolean", default: false },
      quiet: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    console.log("Usage: bun run test:full [--shards N] [--record] [--shard-timeout MIN] [--stream] [FILTER...]\n"
      + "  FILTER keeps the test files whose path contains it (as bun test does).\n"
      + "  --files interprets each positional argument as an exact repository-relative test path.\n"
      + "  --quiet prints failing shard diagnostics to stderr and counts as JSON to stdout.");
    return 0;
  }
  const shardCount = Number(values.shards);
  const timeoutMin = Number(values["shard-timeout"]);
  if (!Number.isInteger(shardCount) || shardCount < 1) { console.error("--shards must be a positive integer"); return 2; }
  if (!Number.isFinite(timeoutMin) || timeoutMin <= 0) { console.error("--shard-timeout must be a finite positive number of minutes"); return 2; }

  const quiet = values.quiet ?? false;
  const log = (...args: unknown[]) => { if (!quiet) console.log(...args); };
  const all = discover();
  if (values.files) {
    const unknown = positionals.filter(file => !all.includes(file));
    if (unknown.length) { console.error("Unknown test files: " + JSON.stringify(unknown)); return 2; }
  }
  const files = values.files ? [...new Set(positionals)]
    : positionals.length ? all.filter(file => positionals.some(filter => file.includes(filter))) : all;
  if (files.length === 0) { console.error(`No test files match ${positionals.join(" ")}`); return 2; }
  const isolatedFiles = ISOLATED.map(entry => entry.file).filter(file => files.includes(file));
  const unknownIsolated = ISOLATED.filter(entry => !all.includes(entry.file));
  if (unknownIsolated.length) { console.error("ISOLATED names missing files: " + unknownIsolated.map(e => e.file).join(", ")); return 2; }
  const sharded = files.filter(file => !isolatedFiles.includes(file));
  const durations = readDurations();
  const bins = sharded.length ? split(sharded, shardCount, durations, file => statSync(join(root, file)).size) : [];
  checkAssignment(files, [...bins.map(bin => bin.files), ...isolatedFiles.map(file => [file])]);

  const runDir = mkdtempSync(join(tmpdir(), "test-full-"));
  const make = (name: string, group: string[]): Shard => ({
    name, files: group, dir: join(runDir, name), log: join(runDir, name + ".log"), junit: join(runDir, name, "junit.xml"),
    started: 0, wall: 0, exit: null, signal: null, timedOut: false, output: "",
    mark: `${runDir.split("/").pop()}-${randomBytes(4).toString("hex")}-${name}`, exited: false,
  });
  const shards = bins.map((bin, i) => make(`s${i + 1}`, bin.files));
  const isolated = isolatedFiles.map((file, i) => make(`iso${i + 1}`, [file]));
  log(`${files.length} test files${positionals.length ? ` (of ${all.length}, filtered)` : ""}: `
    + `${shards.length} shards${isolated.length ? ` + ${isolated.length} isolated` : ""}; logs in ${runDir}`);
  const venv = shardPython(process.env);
  if (venv.error) { console.error(venv.error); return 1; }
  if (venv.built) log(`  test venv built once for every shard: TICKET_PYTHON=${venv.python}`);
  const base: NodeJS.ProcessEnv = venv.python ? { ...process.env, TICKET_PYTHON: venv.python } : process.env;
  const stripped = strippedTicketVars(process.env);
  if (stripped.length) log(`  not passed to the shards: ${stripped.join(", ")}`);
  const kept = TEST_INPUTS.filter(name => base[name] !== undefined);
  if (kept.length) log(`  test inputs passed through: ${kept.join(", ")}`);
  for (const [i, shard] of shards.entries()) log(`  ${shard.name}: ${shard.files.length} files, ~${seconds(bins[i].weight)} expected`);
  for (const entry of ISOLATED.filter(e => isolatedFiles.includes(e.file))) log(`  isolated: ${entry.file} (${entry.reason})`);

  let interrupted = false;
  const everything = () => [...shards, ...isolated];
  const onSignal = (signal: NodeJS.Signals) => {
    if (interrupted) {
      // A second signal: SIGKILL every marked process now (the sweeps still run to completion).
      log(`\n${signal} again: killing every shard now`);
      for (const shard of everything()) signalMarked(shard.mark, "SIGKILL");
      return;
    }
    interrupted = true;
    log(`\n${signal}: stopping every shard`);
    for (const shard of everything()) void sweep(shard);
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const) process.on(signal, onSignal);
  // Last resort (an exception in the runner): no marked process outlives it. Marked pids only: a
  // shard leader whose exit was observed is never signalled.
  process.on("exit", () => { for (const shard of everything()) signalMarked(shard.mark, "SIGKILL"); });

  const timeoutMs = timeoutMin * 60_000;
  const started = performance.now();
  await Promise.all(shards.map(shard => runShard(shard, timeoutMs, values.stream, base, quiet)));
  // Sweeps started by a signal for shards that never ran (isolated ones) end here too.
  await Promise.all(everything().map(shard => shard.sweeping));
  const shardWall = performance.now() - started;
  for (const shard of isolated) if (!interrupted) await runShard(shard, timeoutMs, values.stream, base, quiet);
  await Promise.all(everything().map(shard => shard.sweeping));
  const totalWall = performance.now() - started;

  // Results.
  const total: Counts = { pass: 0, skip: 0, fail: 0, todo: 0, tests: 0 };
  const failures: string[] = [];
  // For the TEST_FULL_SUMMARY line: failing tests as "shard: name", and every other problem line.
  const failing: string[] = [];
  const problems: string[] = [];
  const problem = (line: string) => { failures.push(line); problems.push(line); };
  const measured: Record<string, number> = {};
  log("\nshard   files   pass  skip  fail  todo   wall    status");
  for (const shard of everything()) {
    if (!shard.child && !shard.wall) { problem(`${shard.name}: not run (interrupted)`); continue; }
    const { counts, failed, summary } = parseOutput(shard.output);
    let ran: Record<string, number> = {};
    try { ran = parseJunit(readFileSync(shard.junit, "utf8")); } catch { /* crashed before the report */ }
    Object.assign(measured, ran);
    const missing = shard.files.filter(file => ran[file] === undefined);
    let status = "ok";
    if (shard.timedOut) status = "TIMEOUT";
    else if (shard.signal) status = `KILLED (${shard.signal})`;
    else if (!summary) status = `CRASHED (exit ${shard.exit})`;
    else if (shard.exit !== 0 || counts.fail > 0) status = `FAILED (exit ${shard.exit})`;
    else if (missing.length) status = "INCOMPLETE";
    for (const key of Object.keys(total) as (keyof Counts)[]) total[key] += counts[key];
    log(`${shard.name.padEnd(7)} ${String(shard.files.length).padStart(5)} ${String(counts.pass).padStart(6)} ${String(counts.skip).padStart(5)} `
      + `${String(counts.fail).padStart(5)} ${String(counts.todo).padStart(5)} ${seconds(shard.wall).padStart(7)}    ${status}`);
    for (const name of failed) { failures.push(`${shard.name}: (fail) ${name}`); failing.push(`${shard.name}: ${name}`); }
    if (status !== "ok") {
      if (quiet) {
        console.error(`${shard.name}: ${status} (${shard.files.map(file => JSON.stringify(file)).join(", ")})`);
        console.error(shard.output.trimEnd());
      }
      if (!failed.length) problem(`${shard.name}: ${status}; see ${shard.log}`);
      if (missing.length && status !== "FAILED (exit 1)") problem(`${shard.name}: no report for ${missing.join(", ")}`);
    }
    // Scratch dirs of a passing shard go; a failing shard's stay for a look.
    if (status === "ok") rmSync(join(shard.dir, "tmp"), { recursive: true, force: true });
  }
  log(`${"total".padEnd(7)} ${String(files.length).padStart(5)} ${String(total.pass).padStart(6)} ${String(total.skip).padStart(5)} `
    + `${String(total.fail).padStart(5)} ${String(total.todo).padStart(5)} ${seconds(totalWall).padStart(7)}`
    + (isolated.length ? `    (shards ${seconds(shardWall)})` : ""));
  log(`Ran ${total.tests} tests across ${files.length} files in ${seconds(totalWall)} with ${shards.length} shards.`);
  // The first error block of each failing test (bounded), for logs that keep only this output (CI).
  if (!quiet) {
    let shown = 0, more = false;
    for (const shard of everything()) {
      for (const { printed } of firstErrorBlocks(shard.output, shard.name)) {
        if (shown >= BLOCK_TESTS) { more = true; break; }
        shown++;
        for (const line of printed) log(line);
      }
    }
    if (more) log(`--- error blocks shown for the first ${BLOCK_TESTS} failing tests only`);
  }
  // One machine-readable line for CI (not in --quiet mode, whose stdout is the counts JSON alone).
  log("TEST_FULL_SUMMARY " + JSON.stringify({ pass: total.pass, fail: total.fail, skip: total.skip, todo: total.todo, failing, problems }));

  if (values.record && !interrupted) {
    const next = { ...readDurations(), ...measured };
    for (const file of Object.keys(next)) if (!all.includes(file)) delete next[file];
    const sorted = Object.fromEntries(Object.entries(next).sort(([a], [b]) => a.localeCompare(b)));
    writeFileSync(durationsFile, JSON.stringify({
      note: "Per-file bun test times in ms, written by `bun run test:full --record`; used to balance shards.",
      files: sorted,
    }, null, 2) + "\n");
    log(`Recorded ${Object.keys(measured).length} file durations in ${relative(root, durationsFile)}`);
  }

  if (quiet) console.log(JSON.stringify(total));
  if (interrupted) {
    if (quiet) console.error("Interrupted.");
    else log("Interrupted.");
    return 130;
  }
  if (failures.length) {
    log(`\n${failures.length} problem${failures.length === 1 ? "" : "s"}:`);
    for (const line of failures) {
      if (!quiet) log("  " + line);
      else if (!line.includes(": (fail) ")) console.error(line);
    }
    return 1;
  }
  return 0;
}

if (import.meta.main) process.exitCode = await main();
