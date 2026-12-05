#!/usr/bin/env bun
// One prebuilt Python venv with requirements.txt installed, for tests that start channel.py and
// friends: `uv run --with-requirements` per spawn costs about a second each. The venv lives under
// $TEST_VENV_CACHE (default ~/.cache/ticket-test-venv), keyed by requirements.txt's hash, so it is
// built once and reused by every later run and shard. Each builder stages a separate directory.
// Publication is serialized and atomically updates the cache symlink only if repair is still needed. Set
// TICKET_PYTHON (or TEST_VENV_CACHE) when ~/.cache is not writable.
// As a script it prints the venv's python, e.g. `export TICKET_PYTHON=$(bun scripts/test-venv.ts)`.
import { createHash } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

const root = join(import.meta.dir, "..");

function completedPython(venv: string): string | undefined {
  if (!existsSync(join(venv, ".complete"))) return;
  const python = join(venv, "bin", "python");
  try {
    // stat and access follow the symlink, including the one to uv's base interpreter.
    if (!statSync(python).isFile()) return;
    accessSync(python, constants.X_OK);
    return python;
  } catch {
    return;
  }
}

/** The python of the cached venv for requirements.txt, built first when missing. */
export function testPython(requirements = join(root, "requirements.txt")): string {
  const hash = createHash("sha256").update(readFileSync(requirements)).digest("hex").slice(0, 16);
  const cache = resolve(process.env.TEST_VENV_CACHE ?? join(homedir(), ".cache", "ticket-test-venv"));
  const current = join(cache, `${hash}.current`);
  // Reuse caches from before publication used a symlink. Even a broken legacy directory is left in place.
  const cached = () => completedPython(current) ?? completedPython(join(cache, hash));
  const existing = cached();
  if (existing) return existing;
  mkdirSync(cache, { recursive: true });
  const building = mkdtempSync(join(cache, `${hash}.env-`));
  let published = false;
  try {
    const run = (command: string[]) => {
      const result = Bun.spawnSync(command, { cwd: root, stdout: "pipe", stderr: "pipe", timeout: 300_000 });
      if (result.exitCode !== 0 || result.exitedDueToTimeout) {
        throw new Error(`${command.join(" ")} failed (${result.exitCode}): ${result.stderr.toString()}`);
      }
    };
    // --relocatable: the venv's scripts also work when invoked through the published symlink.
    run(["uv", "venv", "--quiet", "--relocatable", "--allow-existing", building]);
    run(["uv", "pip", "install", "--quiet", "--python", join(building, "bin", "python"), "-r", requirements]);
    writeFileSync(join(building, ".complete"), "");
    if (!completedPython(building)) throw new Error("The staged test venv has no executable Python");

    const lock = openSync(join(cache, `${hash}.lock`), "a", 0o600);
    try {
      // The child acquires flock on the inherited file description. The parent holds it until close.
      const result = Bun.spawnSync(["flock", "--exclusive", "--timeout", "30", "0"],
        { stdin: lock, stdout: "ignore", stderr: "pipe", timeout: 31_000 });
      if (result.exitCode !== 0 || result.exitedDueToTimeout) {
        throw new Error(`Could not lock the test venv cache: ${result.stderr.toString().trim()}`);
      }
      const winner = cached();
      if (winner) return winner;
      // Stage a sibling symlink under a unique name and atomically replace the broken entry.
      const next = building + ".current";
      symlinkSync(basename(building), next);
      try {
        renameSync(next, current);
        published = true;
      } finally {
        if (!published) rmSync(next, { force: true });
      }
      return join(current, "bin", "python");
    } finally {
      closeSync(lock);
    }
  } finally {
    if (!published) rmSync(building, { recursive: true, force: true });
  }
}

if (import.meta.main) console.log(testPython());
