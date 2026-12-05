#!/usr/bin/env bun
// One prebuilt Python venv with requirements.txt installed, for tests that start channel.py and
// friends: `uv run --with-requirements` per spawn costs about a second each. The venv lives under
// $TEST_VENV_CACHE (default ~/.cache/ticket-test-venv), keyed by requirements.txt's hash, so it is
// built once and reused by every later run and shard. Concurrent builders race safely: each builds
// in its own temporary directory, the first rename wins and the others use the winner. Set
// TICKET_PYTHON (or TEST_VENV_CACHE) when ~/.cache is not writable.
// As a script it prints the venv's python, e.g. `export TICKET_PYTHON=$(bun scripts/test-venv.ts)`.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

/** The python of the cached venv for requirements.txt, built first when missing. */
export function testPython(requirements = join(root, "requirements.txt")): string {
  const hash = createHash("sha256").update(readFileSync(requirements)).digest("hex").slice(0, 16);
  const cache = process.env.TEST_VENV_CACHE ?? join(homedir(), ".cache", "ticket-test-venv");
  const venv = join(cache, hash);
  const python = join(venv, "bin", "python");
  // existsSync follows the symlink: a venv whose base interpreter has gone (an OS or uv Python
  // upgrade) is rebuilt instead of failing every spawn with ENOENT.
  if (existsSync(join(venv, ".complete")) && existsSync(python)) return python;
  if (existsSync(venv)) rmSync(venv, { recursive: true, force: true });
  mkdirSync(cache, { recursive: true });
  const building = mkdtempSync(join(cache, `${hash}.build-`));
  try {
    const run = (command: string[]) => {
      const result = Bun.spawnSync(command, { cwd: root, stdout: "pipe", stderr: "pipe", timeout: 300_000 });
      if (result.exitCode !== 0 || result.exitedDueToTimeout) {
        throw new Error(`${command.join(" ")} failed (${result.exitCode}): ${result.stderr.toString()}`);
      }
    };
    // --relocatable: the venv's scripts and pyvenv.cfg keep working after the rename below.
    run(["uv", "venv", "--quiet", "--relocatable", "--allow-existing", building]);
    run(["uv", "pip", "install", "--quiet", "--python", join(building, "bin", "python"), "-r", requirements]);
    writeFileSync(join(building, ".complete"), "");
    try {
      renameSync(building, venv);
    } catch (error) {
      // Another builder won the race (ENOTEMPTY/EEXIST); use theirs once it is complete.
      if (!existsSync(join(venv, ".complete"))) throw error;
    }
  } finally {
    rmSync(building, { recursive: true, force: true });
  }
  return python;
}

if (import.meta.main) console.log(testPython());
