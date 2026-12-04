// The Claude worker's session sandbox (Goal 11 b): every headless `claude -p` session runs inside
// bubblewrap. The host filesystem stays visible (`--bind / /`) so the session works in the project as
// before, but the credentials and state of the other agents and of the worker itself are masked:
// - private directories become empty tmpfs mounts, private files become /dev/null;
// - the worker's own CLAUDE_CONFIG_DIR is bound back in (it lies inside the masked ~/.ticket-channel);
// - every existing ~/.claude.json* (the config and its backups, found by name) becomes /dev/null;
// - the shell setup, ~/.local (the claude binary), ~/.config/systemd, the runtime, ~/.ssh (the push key,
//   config and known_hosts) and ~/.config/ticket-test (the test DB URL) are read-only;
// - new PID, IPC, UTS and cgroup namespaces, a fresh /proc, /dev and /tmp; /run/user is empty;
// - an allow-listed environment (sessionEnvAllow): no TICKET_*, no agent sockets, no other secrets.
// systemd user-unit sandboxing fails silently on these VMs (AppArmor restricts unprivileged user
// namespaces); bwrap works only with the AppArmor profile /etc/apparmor.d/bwrap (see
// deploy/systemd/README.md). preflight() checks the real sandbox before the worker takes tickets, with
// canary files it creates and removes itself (selfCheck): it never opens, reads or lists a real secret
// (the layout only lists the names in HOME, to find ~/.claude.json*, and the stale-canary sweep only
// the names in the canary directories, keeping those with CANARY_PREFIX).
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, existsSync, lstatSync, readdirSync, realpathSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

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
/** Every entry in HOME whose name starts with this is replaced by /dev/null (~/.claude.json and its backups). */
const HIDDEN_HOME_PREFIX = ".claude.json";
/** Paths under HOME a session needs but must not change. */
const READ_ONLY_HOME = [
  ".local", ".bun/bin", ".gitconfig", ".profile", ".bashrc", ".zshrc", ".config/systemd", "ctc-runtime",
  ".ssh", ".ssh/github_ed25519", ".config/ticket-test",
] as const;
const LXD_INSTALLER_SOCKET = "/run/lxd-installer.socket";
/** The system directories sandboxArgs() mounts an empty tmpfs on. */
const SANDBOX_TMPFS = ["/tmp", "/var/tmp", "/dev/shm", "/run/user"] as const;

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

/** The names in HOME that start with HIDDEN_HOME_PREFIX, sorted (names only: nothing is opened). */
function prefixedHomeEntries(home: string): string[] {
  let names: string[];
  try { names = readdirSync(home); } catch { return []; }
  return names.filter(name => name.startsWith(HIDDEN_HOME_PREFIX)).sort();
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
    ...unique([...HIDDEN_HOME_FILES, ...prefixedHomeEntries(home)]).map(name => existing(join(home, name)))
      .filter((path): path is string => path !== undefined),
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
  // The sandbox replaces these with an empty tmpfs: a project there would not exist inside.
  const emptied = SANDBOX_TMPFS.map(existing).find(dir => dir !== undefined && within(cwd, dir));
  if (emptied) throw new Error(`The working directory ${cwd} lies inside ${emptied}, which is empty inside the sandbox`);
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

  // A read-only path inside a mask would expose it again: skip it; so is one inside another read-only
  // path (~/.ssh/github_ed25519 is listed for the case where it is a link out of ~/.ssh).
  const candidates = unique(READ_ONLY_HOME.map(name => existing(join(home, name)))
    .filter((path): path is string => path !== undefined && !inside(path)));
  const readOnly = candidates.filter(path => !candidates.some(other => other !== path && within(path, other)));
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

/** Whether sessions run in the sandbox and, when not, which switch turned it off. */
export type SandboxSwitch = { enabled: true } | { enabled: false; by: "flag" | "env" };

/**
 * Whether sessions run in the sandbox: on unless --no-sandbox (by "flag", checked first) or
 * TICKET_CLAUDE_SANDBOX=off (by "env"). Throws on another TICKET_CLAUDE_SANDBOX value; the message
 * never repeats it.
 */
export function sandboxEnabled(values: { "no-sandbox"?: boolean }, env: Record<string, string | undefined> = process.env): SandboxSwitch {
  if (values["no-sandbox"]) return { enabled: false, by: "flag" };
  const value = (env.TICKET_CLAUDE_SANDBOX ?? "").trim();
  if (value === "" || value === "on") return { enabled: true };
  if (value === "off") return { enabled: false, by: "env" };
  throw new Error("TICKET_CLAUDE_SANDBOX must be on or off");
}

export type SandboxCheck = { ok: true } | { ok: false; reason: string };

/** The prefix of every canary file the self-check creates (and removes again). */
export const CANARY_PREFIX = ".ticket-sandbox-canary-";

/**
 * One probe check, run inside the sandbox. Every path a check names is a canary of this run, never a
 * real file: "absent" must not exist, "masked" must read as empty, "present" must hold the run's token,
 * "writable" must be creatable and "readonly" must not be. The probe prints the numbers of failed checks.
 */
type Check = { kind: "absent" | "masked" | "present" | "writable" | "readonly" | "env" | "proc"; path: string; label: string };

// Inside the sandbox: the probe opens, creates and tests canaries only, and never prints a path's
// contents or an environment value, only check numbers. noclobber (set -C): it never truncates a file.
// The writes run in a subshell: a failed redirection of the special builtin ":" exits dash.
const PROBE = `
set -C
token=$1; shift
i=0; failed=
for spec; do
  i=$((i+1)); kind=\${spec%%:*}; p=\${spec#*:}
  case $kind in
    absent) if [ -e "$p" ] || [ -L "$p" ]; then failed="$failed $i"; fi ;;
    masked) [ "$(head -c 1 -- "$p" 2>/dev/null | wc -c)" -eq 0 ] || failed="$failed $i" ;;
    present) [ "$(head -c 64 -- "$p" 2>/dev/null)" = "$token" ] || failed="$failed $i" ;;
    writable) (: > "$p") 2>/dev/null || failed="$failed $i" ;;
    readonly) if (: > "$p") 2>/dev/null; then failed="$failed $i"; fi ;;
    env)
      awk 'BEGIN { for (k in ENVIRON) if (k ~ /^TICKET_/ || k == "SSH_AUTH_SOCK" || k == "DBUS_SESSION_BUS_ADDRESS" || k == "XDG_RUNTIME_DIR" || k == "CLAUDECODE") bad = 1; exit bad }' \\
        || failed="$failed $i" ;;
    proc)
      [ ! -e "/proc/$p" ] || failed="$failed $i" ;;
  esac
done
echo "SANDBOX-PROBE:$failed"
`;

function bwrapMissing(bwrap: string): string | undefined {
  try { accessSync(bwrap, constants.X_OK); return undefined; } catch {
    return `bwrap not found or not executable at ${bwrap} (install bubblewrap, or run with --no-sandbox)`;
  }
}

/** The system directories sandboxArgs() replaces with an empty tmpfs that a canary can go in. */
function systemTmpDirs(): string[] {
  const uid = process.getuid?.();
  return ["/tmp", "/var/tmp", "/dev/shm", ...(uid === undefined ? [] : [`/run/user/${uid}`])].filter(isDir);
}

/**
 * Every directory a self-check puts a canary in (or lets the probe create one in): the hidden
 * directories, the system tmp dirs, the directories of the hidden files, the working directory, the
 * config dir and the read-only directories.
 */
function canaryDirs(layout: SandboxLayout): string[] {
  return unique([
    ...layout.maskedDirs, ...systemTmpDirs(), ...layout.maskedFiles.map(file => dirname(file)),
    layout.cwd, layout.claudeHome, ...layout.readOnly.filter(isDir),
  ]);
}

/**
 * Delete the canaries an earlier self-check left behind (a worker killed mid-check). In each dir it
 * reads the entry NAMES only and keeps those that start with CANARY_PREFIX; of those it lstats each
 * (never following a symlink) and removes only a regular file or an empty directory owned by uid.
 * Nothing else is opened or stat'ed. Best effort: an entry it cannot remove stays. Returns the
 * removed paths.
 */
export function removeStaleCanaries(dirs: string[], uid: number | undefined = process.getuid?.()): string[] {
  const removed: string[] = [];
  if (uid === undefined) return removed;
  for (const dir of dirs) {
    let names: string[];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names.filter(entry => entry.startsWith(CANARY_PREFIX))) {
      const path = join(dir, name);
      try {
        const stat = lstatSync(path);
        if (stat.uid !== uid) continue;
        if (stat.isFile()) unlinkSync(path);
        else if (stat.isDirectory()) rmdirSync(path); // fails on a non-empty directory: left alone
        else continue;
        removed.push(path);
      } catch { /* gone, not empty or not ours to remove: left as it is */ }
    }
  }
  return removed;
}

/**
 * The canaries of one self-check run. Every name holds a random nonce, a file is created only when
 * nothing is at its path (flag wx), and remove() deletes exactly the paths listed here.
 */
class Canaries {
  readonly token = randomBytes(16).toString("hex");
  private readonly name = CANARY_PREFIX + randomBytes(8).toString("hex");
  /** Created by the check on the host: they must still be there after the probe. */
  readonly placed: string[] = [];
  /** Every path to delete afterwards, including the ones only the probe may have created. */
  private readonly owned: string[] = [];

  /** A path in dir for a canary that the probe creates (or must fail to create). */
  reserve(dir: string, suffix: string): string {
    const path = join(dir, this.name + suffix);
    this.owned.push(path);
    return path;
  }

  /** Create a canary holding the token in dir. Throws a message that names the directory. */
  place(dir: string, suffix: string): string {
    const path = join(dir, this.name + suffix);
    try {
      writeFileSync(path, this.token + "\n", { flag: "wx", mode: 0o600 });
    } catch (error) {
      throw new Error(`cannot create the sandbox canary in ${dir}: ${(error as NodeJS.ErrnoException).code ?? "error"}`);
    }
    this.owned.push(path);
    this.placed.push(path);
    return path;
  }

  /** Create a canary in dir, or skip dir when it cannot hold one. */
  tryPlace(dir: string, suffix: string): string | undefined {
    try { return this.place(dir, suffix); } catch { return undefined; }
  }

  /** Remove every canary of this run; returns the paths that could not be removed. */
  remove(): string[] {
    const left: string[] = [];
    for (const path of this.owned) {
      try { rmSync(path, { force: true }); } catch { left.push(path); }
    }
    return left;
  }
}

/** Place the canaries, run the probe in the real sandbox and compare. Throws on a canary error. */
function probeSandbox(paths: SandboxPaths, layout: SandboxLayout, env: Record<string, string | undefined>, canaries: Canaries): SandboxCheck {
  const checks: Check[] = [];
  // A canary in every hidden directory and every system tmpfs: it must not be seen inside.
  for (const dir of layout.maskedDirs) checks.push({ kind: "absent", path: canaries.place(dir, "-d"), label: `${dir} is visible inside the sandbox` });
  for (const dir of systemTmpDirs()) {
    const path = canaries.tryPlace(dir, "-d");
    if (path) checks.push({ kind: "absent", path, label: `${dir} is visible inside the sandbox` });
  }
  // A canary file next to every hidden file, masked the same way: it must read as empty inside.
  const fileCanaries = unique(layout.maskedFiles.map(file => dirname(file))).map(dir => ({ dir, path: canaries.place(dir, "-f") }));
  for (const { dir, path } of fileCanaries) checks.push({ kind: "masked", path, label: `a file hidden in ${dir} is readable inside the sandbox` });
  // The working directory is readable, the config dir writable (and the write reaches the host), the
  // read-only directories are not writable.
  checks.push({ kind: "present", path: canaries.place(layout.cwd, "-c"), label: `the working directory ${layout.cwd} is not readable inside the sandbox` });
  const written = canaries.reserve(layout.claudeHome, "-w");
  checks.push({ kind: "writable", path: written, label: `the Claude config directory ${layout.claudeHome} is not writable inside the sandbox` });
  for (const dir of layout.readOnly.filter(isDir)) {
    checks.push({ kind: "readonly", path: canaries.reserve(dir, "-r"), label: `${dir} is writable inside the sandbox` });
  }
  checks.push(
    { kind: "env", path: "", label: "the session environment still holds TICKET_*, SSH_AUTH_SOCK, DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR or CLAUDECODE" },
    { kind: "proc", path: String(process.pid), label: "the worker's process is visible in the sandbox's /proc" },
  );

  const args = sandboxArgs({ ...paths, hide: [...(paths.hide ?? []), ...fileCanaries.map(canary => canary.path)] });
  const result = spawnSync(args[0], [...args.slice(1), "/bin/sh", "-c", PROBE, "sandbox-probe", canaries.token,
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
  const reasons = failed.map(index => checks[index - 1]?.label ?? `probe check ${index} failed`);
  // Outside: the canaries are still visible, and the write inside reached the real config dir.
  const vanished = canaries.placed.filter(path => !existsSync(path));
  if (vanished.length) reasons.push(`the sandbox canaries ${vanished.join(", ")} disappeared from the host`);
  if (!failed.includes(checks.findIndex(check => check.path === written) + 1) && !existsSync(written)) {
    reasons.push(`a write to the Claude config directory ${layout.claudeHome} inside the sandbox did not reach the host`);
  }
  return reasons.length ? { ok: false, reason: reasons.join("; ") } : { ok: true };
}

/**
 * Prove the real sandbox with canaries only: the check first deletes the stale canaries of an earlier
 * run that was killed (removeStaleCanaries: names with CANARY_PREFIX only), then creates a file with a random name in every
 * hidden directory, next to every hidden file (masked like it), in the system tmp dirs, the working
 * directory and the config dir, runs the sandbox around a probe that tests those canaries (by exit codes
 * only), the filtered environment and the worker's absence from /proc, and removes every canary again
 * in a finally block, also when a step fails. It never opens or reads any other path, and lists only
 * the names in the canary directories (and in HOME, for ~/.claude.json*). Returns ok
 * or the reasons.
 */
export function selfCheck(paths: SandboxPaths, env: Record<string, string | undefined> = process.env): SandboxCheck {
  let layout: SandboxLayout;
  try {
    layout = sandboxLayout(paths);
  } catch (error) {
    return { ok: false, reason: (error as Error).message };
  }
  removeStaleCanaries(canaryDirs(layout));
  const canaries = new Canaries();
  let result: SandboxCheck;
  let left: string[] = [];
  try {
    result = probeSandbox(paths, layout, env, canaries);
  } catch (error) {
    result = { ok: false, reason: (error as Error).message };
  } finally {
    left = canaries.remove();
  }
  if (left.length) {
    const reason = `cannot remove the sandbox canaries ${left.join(", ")}`;
    return { ok: false, reason: result.ok ? reason : `${result.reason}; ${reason}` };
  }
  return result;
}

/** Before taking tickets: bwrap exists, then the real sandbox passes selfCheck(). */
export function preflight(paths: SandboxPaths, env: Record<string, string | undefined> = process.env): SandboxCheck {
  const missing = bwrapMissing(paths.bwrap ?? DEFAULT_BWRAP);
  if (missing) return { ok: false, reason: missing };
  return selfCheck(paths, env);
}

/** One line for the start log: paths only, never an environment value. */
export function describeSandbox(state: SandboxSwitch, paths?: SandboxPaths): string {
  if (!state.enabled) {
    return `Claude sandbox: off (${state.by === "flag" ? "--no-sandbox" : "TICKET_CLAUDE_SANDBOX=off"}); sessions see the whole home directory`;
  }
  const layout = paths ? sandboxLayout(paths) : undefined;
  return `Claude sandbox: bwrap${layout ? `, ${layout.maskedDirs.length + layout.maskedFiles.length} paths hidden, config dir ${layout.claudeHome}` : ""}`;
}
