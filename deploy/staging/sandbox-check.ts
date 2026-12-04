// Staging step for the Claude worker's session sandbox (Goal 11 b, ts/claude-sandbox.ts): on the worker
// VM, as the account the unit runs as, check that bwrap works and list what a session can see.
//   bun deploy/staging/sandbox-check.ts [--cwd DIR] [--state-dir DIR] [--claude-home DIR]
//       [--token-file FILE] [--hide PATH]... [--bwrap PATH]
// Defaults follow the worker: --cwd $TICKET_CWD (else the current directory), --state-dir
// ~/.ticket-channel, --claude-home <state-dir>/claude-worker-home, --token-file $TICKET_TOKEN_FILE.
// It prints paths, entry names and environment variable NAMES only: never a file's contents or an
// environment value. It changes nothing on the host (the probe writes nothing; it tests access(2) only).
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
console.log("PASS: preflight (masked paths empty, kept paths readable, config dir writable, environment filtered, worker out of /proc)");

const layout = sandboxLayout(paths);
console.log("\nLayout:");
for (const dir of layout.maskedDirs) console.log(`  hidden (empty tmpfs)   ${dir}`);
for (const file of layout.maskedFiles) console.log(`  hidden (/dev/null)     ${file}`);
console.log(`  read-write (config)    ${layout.claudeHome}`);
for (const path of layout.readOnly) console.log(`  read-only              ${path}`);
console.log(`  working directory      ${layout.cwd}`);

// Inside the sandbox: classify each entry by access(2) only, print names, never contents or values.
const LIST = `
classify() {
  if [ -c "$1" ] && [ ! -s "$1" ] && [ "$1" != /dev/null ] && [ "$(stat -c %t:%T -- "$1" 2>/dev/null)" = "1:3" ]; then echo "hidden (/dev/null)"
  elif [ -d "$1" ]; then
    if ! ls -A -- "$1" >/dev/null 2>&1; then echo "unopenable"
    elif [ -z "$(ls -A -- "$1" 2>/dev/null)" ]; then echo "empty"
    elif [ -w "$1" ]; then echo "dir, read-write"
    else echo "dir, read-only"; fi
  elif [ -r "$1" ] && [ -w "$1" ]; then echo "read-write"
  elif [ -r "$1" ]; then echo "read-only"
  elif [ -e "$1" ] || [ -L "$1" ]; then echo "unreadable"
  else echo "missing"; fi
}
for d in "$HOME" "$HOME/.config" "$HOME/.cache" "$HOME/.ssh" "$HOME/.local/share" /run/user /tmp; do
  [ -d "$d" ] || continue
  echo ""
  echo "$d: $(classify "$d")"
  ls -A1 -- "$d" 2>/dev/null | while IFS= read -r name; do
    printf '  %-40s %s\\n' "$name" "$(classify "$d/$name")"
  done
done
echo ""
echo "processes visible in /proc: $(ls /proc | grep -c '^[0-9][0-9]*$')"
echo "environment variable names: $(awk 'BEGIN { for (k in ENVIRON) printf "%s ", k }')"
`;
const args = sandboxArgs(paths);
const listing = spawnSync(args[0], [...args.slice(1), "/bin/sh", "-c", LIST], {
  env: sessionEnvAllow(process.env, layout.claudeHome), encoding: "utf8", timeout: 30_000,
});
console.log("\nWhat a session can see (names and access only):");
process.stdout.write(listing.stdout ?? "");
if (listing.status !== 0) {
  console.log(`FAIL: the listing exited ${listing.status ?? listing.signal}`);
  process.exit(1);
}
console.log("\nReview the read-write and read-only entries above: anything private there needs --hide (or a new mask).");
console.log("RESULT: PASS");
