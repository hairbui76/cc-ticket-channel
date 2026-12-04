// The Claude worker's session sandbox (Goal 11 b): every headless `claude -p` session runs inside
// bubblewrap. The host filesystem stays visible (`--bind / /`) so the session works in the project as
// before, but the credentials and state of the other agents and of the worker itself are masked:
// - private directories become empty tmpfs mounts, private files become /dev/null;
// - the worker's own CLAUDE_CONFIG_DIR is bound back in (it lies inside the masked ~/.ticket-channel);
// - the shell setup, ~/.local (the claude binary), ~/.config/systemd and the runtime are read-only;
// - new PID, IPC, UTS and cgroup namespaces, a fresh /proc, /dev and /tmp; /run/user is empty;
// - an allow-listed environment (sessionEnvAllow): no TICKET_*, no agent sockets, no other secrets.
// systemd user-unit sandboxing fails silently on these VMs (AppArmor restricts unprivileged user
// namespaces); bwrap works only with the AppArmor profile /etc/apparmor.d/bwrap (see
// deploy/systemd/README.md). preflight() checks the real sandbox before the worker takes tickets.
import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

/** The worker exits with this status when the sandbox is required but does not work (not retried by systemd). */
export const EXIT_SANDBOX_UNAVAILABLE = 5;
export const DEFAULT_BWRAP = "/usr/bin/bwrap";
/** ProcTree's marker variable (ts/proc-tree.ts): it must reach the session so stop() finds its processes. */
export const PROC_TREE_MARKER = "CLAUDE_WORKER_SESSION_TAG";

/** Directories under HOME that become empty tmpfs mounts, then the state dir. */
const HIDDEN_HOME_DIRS = [
  ".claude", ".codex", ".gemini", ".ticket-channel",
] as const;
const HIDDEN_HOME_DIRS_AFTER_STATE = [
  ".config/ticket-channel", ".config/rclone", ".gnupg",
  ".cache/claude", ".cache/claude-cli-nodejs", ".cache/antigravity", ".cache/rclone",
  "agy-staging", "staging",
] as const;
/** Files under HOME replaced by /dev/null. */
const HIDDEN_HOME_FILES = [
  ".claude.json", ".claude.json.backup", ".google_authenticator", ".bash_history", ".viminfo",
  ".ssh/ticket_tunnel", ".ssh/ticket_tunnel.pub", ".ssh/authorized_keys",
] as const;
/** Paths under HOME a session needs but must not change. */
const READ_ONLY_HOME = [
  ".local", ".bun/bin", ".gitconfig", ".profile", ".bashrc", ".zshrc", ".config/systemd", "ctc-runtime",
] as const;
const LXD_INSTALLER_SOCKET = "/run/lxd-installer.socket";

export type SandboxPaths = {
  /** The worker's HOME (the real one; the session keeps it as HOME). */
  home: string;
  /** The sessions' CLAUDE_CONFIG_DIR, bound back in read-write. */
  claudeHome: string;
  /** The worker's --state-dir (masked). */
  stateDir: string;
  /** The worker's bearer token file (masked). */
  tokenFile?: string;
  /** The session's working directory. */
  cwd: string;
  /** Extra paths to mask (directories become empty, files /dev/null). */
  hide?: string[];
  /** The bwrap binary, /usr/bin/bwrap by default. */
  bwrap?: string;
};

/** What a session sees: the masks, the paths bound back in, and the read-only ones (all real paths). */
export type SandboxLayout = {
  maskedDirs: string[];
  maskedFiles: string[];
  claudeHome: string;
  readOnly: string[];
  cwd: string;
};

/** The real path of an existing file or directory, or undefined. Never follows into its contents. */
function existing(path: string): string | undefined {
  try { return realpathSync(path); } catch { return undefined; }
}

const isDir = (path: string) => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

/** path is base or lies below it. */
export function within(path: string, base: string): boolean {
  return path === base || base === "/" || path.startsWith(base + "/");
}

function unique(paths: string[]): string[] {
  return paths.filter((path, index) => paths.indexOf(path) === index);
}

/**
 * Resolve the layout and refuse the ones the masks cannot protect. Throws an Error that names the path
 * (never a file's contents).
 */
export function sandboxLayout(paths: SandboxPaths): SandboxLayout {
  const home = resolve(paths.home);
  for (const entry of paths.hide ?? []) {
    if (!isAbsolute(entry)) throw new Error(`Sandbox hide path must be absolute: ${entry}`);
  }
  const masks = unique([
    ...HIDDEN_HOME_DIRS.map(name => join(home, name)),
    resolve(paths.stateDir),
    ...HIDDEN_HOME_DIRS_AFTER_STATE.map(name => join(home, name)),
    ...(paths.hide ?? []).map(entry => resolve(entry)),
  ].map(existing).filter((path): path is string => path !== undefined));
  for (const mask of masks) {
    if (mask === "/" || mask === existing(home)) throw new Error(`The sandbox cannot hide ${mask === "/" ? "/" : "the home directory"}`);
  }
  // Directories become tmpfs; a listed directory that is a file (or the reverse) is masked by type.
  const maskedDirs = masks.filter(isDir);
  const fileMasks = masks.filter(path => !isDir(path));
  const files = unique([
    ...fileMasks,
    ...HIDDEN_HOME_FILES.map(name => existing(join(home, name))).filter((path): path is string => path !== undefined),
  ]);
  const extraDirs = files.filter(isDir);
  maskedDirs.push(...extraDirs.filter(path => !maskedDirs.includes(path)));
  const maskedFiles = files.filter(path => !isDir(path));
  const token = paths.tokenFile === undefined ? undefined : existing(paths.tokenFile);
  if (token && !maskedDirs.some(dir => within(token, dir)) && !maskedFiles.includes(token)) maskedFiles.push(token);

  const claudeHome = existing(paths.claudeHome);
  if (!claudeHome || !isDir(claudeHome)) throw new Error(`The Claude config directory ${paths.claudeHome} does not exist`);
  const cwd = existing(paths.cwd);
  if (!cwd || !isDir(cwd)) throw new Error(`The working directory ${paths.cwd} does not exist`);

  const hidden = [...maskedDirs, ...maskedFiles];
  const inside = (path: string) => hidden.find(mask => within(path, mask));
  const blocking = inside(cwd);
  if (blocking) throw new Error(`The working directory ${cwd} lies inside the hidden path ${blocking}`);
  // claudeHome is meant to lie inside ~/.ticket-channel or the state dir; any other mask is an error,
  // and so is a mask below it (binding it back in would expose that mask again).
  const reexposed = unique([existing(join(home, ".ticket-channel")), existing(resolve(paths.stateDir))]
    .filter((path): path is string => path !== undefined));
  const covering = hidden.find(mask => within(claudeHome, mask) && !(reexposed.includes(mask) && claudeHome !== mask));
  if (covering) throw new Error(`The Claude config directory ${claudeHome} lies inside the hidden path ${covering}`);
  const below = hidden.find(mask => mask !== claudeHome && within(mask, claudeHome));
  if (below) throw new Error(`The Claude config directory ${claudeHome} contains the hidden path ${below}`);
  if (token && within(token, claudeHome)) throw new Error(`The token file ${token} lies inside the Claude config directory ${claudeHome}`);
  if (within(existing(home) ?? home, claudeHome)) throw new Error("The Claude config directory must not contain the home directory");

  // A read-only path inside a mask would expose it again: skip it.
  const readOnly = unique(READ_ONLY_HOME.map(name => existing(join(home, name)))
    .filter((path): path is string => path !== undefined && !inside(path)));
  return { maskedDirs, maskedFiles, claudeHome, readOnly, cwd };
}

/**
 * The bwrap argv up to and including `--`; append the command and its arguments. Only existing paths
 * are mounted on: with `--bind / /`, bwrap would create a missing mount point on the host.
 */
export function sandboxArgs(paths: SandboxPaths): string[] {
  const layout = sandboxLayout(paths);
  const args = [
    paths.bwrap ?? DEFAULT_BWRAP,
    "--die-with-parent", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try",
    "--bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp",
  ];
  for (const dir of ["/var/tmp", "/dev/shm", "/run/user"]) if (dir === "/dev/shm" || isDir(dir)) args.push("--tmpfs", dir);
  if (existsSync(LXD_INSTALLER_SOCKET)) args.push("--ro-bind", "/dev/null", LXD_INSTALLER_SOCKET);
  const mask = (path: string, out: string[]) => {
    if (layout.maskedDirs.includes(path)) out.push("--tmpfs", path);
    else out.push("--ro-bind", "/dev/null", path);
  };
  for (const dir of layout.maskedDirs) mask(dir, args);
  for (const file of layout.maskedFiles) mask(file, args);
  args.push("--bind", layout.claudeHome, layout.claudeHome);
  for (const path of layout.readOnly) {
    args.push("--ro-bind", path, path);
    // bwrap binds from the host view, so a mask below a read-only path must be applied again.
    for (const hidden of [...layout.maskedDirs, ...layout.maskedFiles]) if (hidden !== path && within(hidden, path)) mask(hidden, args);
  }
  args.push("--chdir", layout.cwd, "--");
  return args;
}

const KEEP = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "TZ", "TERM",
  "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  "NODE_EXTRA_CA_CERTS", PROC_TREE_MARKER,
]);

/**
 * The session's environment, an allow-list: PATH, HOME, the user and locale, the Claude credential,
 * the proxy and CA settings and ProcTree's marker. Everything else (TICKET_*, CLAUDECODE, SSH_AUTH_SOCK,
 * DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR, INVOCATION_ID, other tokens and keys) is dropped.
 */
export function sessionEnvAllow(env: Record<string, string | undefined>, claudeHome: string): Record<string, string> {
  const kept = Object.entries(env).filter((entry): entry is [string, string] =>
    entry[1] !== undefined && (KEEP.has(entry[0]) || entry[0].startsWith("LC_")));
  return { ...Object.fromEntries(kept), CLAUDE_CONFIG_DIR: claudeHome, TMPDIR: "/tmp", DISABLE_AUTOUPDATER: "1" };
}

/** parseArgs option spec for claude-worker.ts to spread into its options. */
export const sandboxOptions = { "no-sandbox": { type: "boolean" } } as const;
export const SANDBOX_USAGE = "[--no-sandbox]";

/**
 * Whether sessions run in the sandbox: on unless --no-sandbox or TICKET_CLAUDE_SANDBOX=off.
 * Throws on another TICKET_CLAUDE_SANDBOX value; the message never repeats it.
 */
export function sandboxEnabled(values: { "no-sandbox"?: boolean }, env: Record<string, string | undefined> = process.env): boolean {
  if (values["no-sandbox"]) return false;
  const value = (env.TICKET_CLAUDE_SANDBOX ?? "").trim();
  if (value === "" || value === "on") return true;
  if (value === "off") return false;
  throw new Error("TICKET_CLAUDE_SANDBOX must be on or off");
}

export type SandboxCheck = { ok: true } | { ok: false; reason: string };

/** One probe check, run inside the sandbox; the probe prints the numbers of failed checks only. */
type Check = { kind: "hidden" | "only" | "readable" | "writable" | "env" | "proc"; path: string; label: string };

// Inside the sandbox: never print a path's contents or an environment value, only check numbers.
const PROBE = `
i=0; failed=
for spec; do
  i=$((i+1)); kind=\${spec%%:*}; p=\${spec#*:}
  case $kind in
    hidden)
      if [ -d "$p" ]; then
        if ls -A -- "$p" >/dev/null 2>&1; then [ -z "$(ls -A -- "$p" 2>/dev/null)" ] || failed="$failed $i"; fi
      elif [ -e "$p" ]; then
        [ "$(head -c 1 -- "$p" 2>/dev/null | wc -c)" -eq 0 ] || failed="$failed $i"
      fi ;;
    only)
      # A masked directory that holds the mount point of the config directory: that one name only.
      name=\${p%%/*}; p=/\${p#*/}
      if ls -A -- "$p" >/dev/null 2>&1; then [ "$(ls -A -- "$p" 2>/dev/null)" = "$name" ] || failed="$failed $i"; fi ;;
    readable)
      if [ -d "$p" ]; then ls -- "$p" >/dev/null 2>&1 || failed="$failed $i"
      else [ -r "$p" ] || failed="$failed $i"; fi ;;
    writable)
      t="$p/.sandbox-probe.$$"
      { : > "$t" && rm -f -- "$t"; } 2>/dev/null || failed="$failed $i" ;;
    env)
      awk 'BEGIN { for (k in ENVIRON) if (k ~ /^TICKET_/ || k == "SSH_AUTH_SOCK" || k == "DBUS_SESSION_BUS_ADDRESS" || k == "XDG_RUNTIME_DIR" || k == "CLAUDECODE") bad = 1; exit bad }' \\
        || failed="$failed $i" ;;
    proc)
      [ ! -e "/proc/$p" ] || failed="$failed $i" ;;
  esac
done
echo "SANDBOX-PROBE:$failed"
`;

function probeChecks(layout: SandboxLayout): Check[] {
  const hidden = [...layout.maskedDirs, ...layout.maskedFiles];
  return [
    ...hidden.map(path => {
      const label = `${path} is visible inside the sandbox`;
      if (path === layout.claudeHome || !within(layout.claudeHome, path)) return { kind: "hidden" as const, path, label };
      // Encoded as <first component toward the config dir><path>; path is absolute, the name has no "/".
      return { kind: "only" as const, path: layout.claudeHome.slice(path.length + 1).split("/")[0] + path, label };
    }),
    ...(existsSync("/run/user") ? [{ kind: "hidden" as const, path: "/run/user", label: "/run/user is visible inside the sandbox" }] : []),
    ...layout.readOnly.map(path => ({ kind: "readable" as const, path, label: `${path} is not readable inside the sandbox` })),
    { kind: "readable", path: layout.cwd, label: `the working directory ${layout.cwd} is not readable inside the sandbox` },
    { kind: "writable", path: layout.claudeHome, label: `the Claude config directory ${layout.claudeHome} is not writable inside the sandbox` },
    { kind: "env", path: "", label: "the session environment still holds TICKET_*, SSH_AUTH_SOCK, DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR or CLAUDECODE" },
    { kind: "proc", path: String(process.pid), label: "the worker's process is visible in the sandbox's /proc" },
  ];
}

function bwrapMissing(bwrap: string): string | undefined {
  try { accessSync(bwrap, constants.X_OK); return undefined; } catch {
    return `bwrap not found or not executable at ${bwrap} (install bubblewrap, or run with --no-sandbox)`;
  }
}

/**
 * Run the real sandbox around a probe that checks, by exit codes only, that every masked path is empty
 * or unopenable, the kept paths are readable, the config dir is writable, the environment is filtered
 * and the worker's process is out of sight. Returns ok or the first reason.
 */
export function selfCheck(paths: SandboxPaths, env: Record<string, string | undefined> = process.env): SandboxCheck {
  let layout: SandboxLayout;
  let args: string[];
  try {
    layout = sandboxLayout(paths);
    args = sandboxArgs(paths);
  } catch (error) {
    return { ok: false, reason: (error as Error).message };
  }
  const checks = probeChecks(layout);
  const result = spawnSync(args[0], [...args.slice(1), "/bin/sh", "-c", PROBE, "sandbox-probe",
    ...checks.map(check => `${check.kind}:${check.path}`)], {
    env: sessionEnvAllow(env, layout.claudeHome), encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    return { ok: false, reason: code === "ETIMEDOUT" ? "the sandbox probe timed out after 20 s" : `cannot run ${args[0]}: ${code ?? "error"}` };
  }
  const line = (result.stdout ?? "").split("\n").find(text => text.startsWith("SANDBOX-PROBE:"));
  if (line === undefined) {
    // bwrap's own error, such as "setting up uid map: Permission denied" without the AppArmor profile.
    const detail = (result.stderr ?? "").split("\n").find(text => text.trim())?.trim().slice(0, 200);
    return { ok: false, reason: `bwrap failed (exit ${result.status ?? result.signal})${detail ? `: ${detail}` : ""}; `
      + "check the AppArmor profile /etc/apparmor.d/bwrap (deploy/systemd/README.md)" };
  }
  const failed = line.slice("SANDBOX-PROBE:".length).trim().split(/\s+/).filter(Boolean).map(Number);
  if (failed.length) return { ok: false, reason: failed.map(index => checks[index - 1]?.label ?? `probe check ${index} failed`).join("; ") };
  return { ok: true };
}

/** Before taking tickets: bwrap exists, then the real sandbox passes selfCheck(). */
export function preflight(paths: SandboxPaths, env: Record<string, string | undefined> = process.env): SandboxCheck {
  const missing = bwrapMissing(paths.bwrap ?? DEFAULT_BWRAP);
  if (missing) return { ok: false, reason: missing };
  return selfCheck(paths, env);
}

/** One line for the start log: paths only, never an environment value. */
export function describeSandbox(enabled: boolean, paths?: SandboxPaths): string {
  if (!enabled) return "Claude sandbox: off (--no-sandbox or TICKET_CLAUDE_SANDBOX=off); sessions see the whole home directory";
  const layout = paths ? sandboxLayout(paths) : undefined;
  return `Claude sandbox: bwrap${layout ? `, ${layout.maskedDirs.length + layout.maskedFiles.length} paths hidden, config dir ${layout.claudeHome}` : ""}`;
}
