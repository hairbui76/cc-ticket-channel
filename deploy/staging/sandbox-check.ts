// Staging step for the Claude worker's session sandbox (Goal 11 b, ts/claude-sandbox.ts): on the worker
// VM, as the account the unit runs as, check that bwrap works and show the layout a session gets.
//   bun deploy/staging/sandbox-check.ts [--cwd DIR] [--state-dir DIR] [--claude-home DIR]
//       [--token-file FILE] [--hide PATH]... [--bwrap PATH]
// Defaults follow the worker: --cwd $TICKET_CWD (else the current directory), --state-dir
// ~/.ticket-channel, --claude-home <state-dir>/claude-worker-home, --token-file $TICKET_TOKEN_FILE.
// It prints paths and environment variable NAMES only: never a file's contents or an environment value.
// Visibility is proven by the worker's preflight alone, with canary files it creates and removes itself;
// this script never opens, reads or lists a real secret or a hidden directory. It leaves nothing
// behind on the host.
// Exit status: 0 when the sandbox works, 1 when it does not, 2 on a usage error.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_BWRAP, preflight, sandboxArgs, sandboxLayout, sessionEnvAllow, type SandboxPaths } from "../../ts/claude-sandbox";

const usage = (message: string): never => {
  console.error(`sandbox-check: ${message}`);
  console.error("usage: bun deploy/staging/sandbox-check.ts [--cwd DIR] [--state-dir DIR] [--claude-home DIR] [--token-file FILE] [--hide PATH]... [--bwrap PATH]");
  process.exit(2);
};

let values;
try {
  ({ values } = parseArgs({ options: {
    cwd: { type: "string" }, "state-dir": { type: "string" }, "claude-home": { type: "string" },
    "token-file": { type: "string" }, hide: { type: "string", multiple: true }, bwrap: { type: "string" },
  } }));
} catch (error) { usage((error as Error).message); }
values = values!;

const home = homedir();
const stateDir = resolve(values["state-dir"] ?? join(home, ".ticket-channel"));
const paths: SandboxPaths = {
  home, stateDir,
  claudeHome: resolve(values["claude-home"] ?? join(stateDir, "claude-worker-home")),
  tokenFile: values["token-file"] ?? process.env.TICKET_TOKEN_FILE,
  cwd: resolve(values.cwd ?? process.env.TICKET_CWD ?? process.cwd()),
  hide: (values.hide ?? []).map(path => resolve(path)),
  bwrap: values.bwrap ?? DEFAULT_BWRAP,
};
if (!existsSync(paths.claudeHome)) usage(`${paths.claudeHome} does not exist: start the worker once, or pass --claude-home`);

const bwrap = paths.bwrap!;
const version = spawnSync(bwrap, ["--version"], { encoding: "utf8" });
console.log(`INFO: bwrap ${bwrap}: ${version.status === 0 ? version.stdout.trim() : "not runnable"}`);
console.log(`INFO: AppArmor profile /etc/apparmor.d/bwrap: ${existsSync("/etc/apparmor.d/bwrap") ? "present" : "MISSING"}`);
try {
  const restrict = readFileSync("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "utf8").trim();
  console.log(`INFO: kernel.apparmor_restrict_unprivileged_userns = ${restrict}${restrict === "1" ? " (bwrap needs the profile)" : ""}`);
} catch { console.log("INFO: kernel.apparmor_restrict_unprivileged_userns not present"); }

const check = preflight(paths);
if (!check.ok) {
  console.log(`FAIL: the sandbox does not work: ${check.reason}`);
  console.log("RESULT: FAIL (the worker would exit 5; see deploy/systemd/README.md, Claude session sandbox)");
  process.exit(1);
}
console.log("PASS: preflight (canaries in the hidden paths invisible, working dir readable, config dir writable, read-only dirs not writable, environment filtered, worker out of /proc)");

const layout = sandboxLayout(paths);
console.log("\nLayout:");
for (const dir of layout.pins) console.log(`  pinned (not movable)   ${dir}`);
for (const dir of layout.maskedDirs) console.log(`  hidden (empty tmpfs)   ${dir}`);
for (const file of layout.maskedFiles) console.log(`  hidden (empty file)    ${file}`);
console.log(`  read-write (config)    ${layout.claudeHome}`);
for (const { path } of layout.ssh.kept) console.log(`  read-only in ~/.ssh    ${path}`);
for (const path of layout.readOnly) console.log(`  read-only              ${path}`);
for (const path of [...layout.placeholderFiles, ...layout.placeholderDirs]) console.log(`  placeholder (ro)       ${path}`);
console.log(`  working directory      ${layout.cwd}`);

// Inside the sandbox: whether the known pids are visible (this script's and the sandbox's own init),
// and the environment variable NAMES. Nothing is listed: /proc is never read beyond these two pids.
const LIST = `
if [ -e /proc/${process.pid} ]; then echo "this script (pid ${process.pid}) visible in /proc: YES"; else echo "this script (pid ${process.pid}) visible in /proc: no"; fi
if [ -e /proc/1 ] && [ "$$" -lt 10 ]; then echo "own pid namespace: yes (the probe is pid $$)"; else echo "own pid namespace: NO (the probe is pid $$)"; fi
echo "environment variable names: $(awk 'BEGIN { for (k in ENVIRON) printf "%s ", k }')"
`;
const args = sandboxArgs(paths);
const listing = spawnSync(args[0], [...args.slice(1), "/bin/sh", "-c", LIST], {
  env: sessionEnvAllow(process.env, layout.claudeHome), encoding: "utf8", timeout: 30_000,
});
console.log("\nInside the sandbox:");
process.stdout.write(listing.stdout ?? "");
if (listing.status !== 0) {
  console.log(`FAIL: the listing exited ${listing.status ?? listing.signal}`);
  process.exit(1);
}
if (/visible in \/proc: YES|own pid namespace: NO/.test(listing.stdout ?? "")) {
  console.log("FAIL: the sandbox does not hide the host's processes");
  process.exit(1);
}
console.log("\nReview the layout above: a private path that is not hidden there needs --hide (or a new mask).");
console.log("RESULT: PASS");
