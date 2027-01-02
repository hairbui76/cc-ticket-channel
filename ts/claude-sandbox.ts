// The Claude worker's session sandbox (Goal 11 b): every headless `claude -p` session runs inside
// bubblewrap. The host filesystem stays visible (`--bind / /`) so the session works in the project as
// before, but the credentials and state of the other agents and of the worker itself are masked, and
// nothing that runs later OUTSIDE the sandbox can be changed from inside it:
// - private directories become empty tmpfs mounts, private files an empty read-only file; the other agents'
//   config dirs (~/.claude, ~/.codex, ~/.gemini, ~/.gnupg, ~/.config/ticket-channel) are masked even
//   when they do not exist yet, so a session cannot create them on the host;
// - the worker's own CLAUDE_CONFIG_DIR is bound back in (it lies inside the masked ~/.ticket-channel);
// - every existing ~/.claude.json* (the config and its backups, found by name) is masked like a file;
// - ~/.ssh is an empty read-only tmpfs that holds only ~/.ssh/config, known_hosts and the GitHub push
//   key pair (the IdentityFile of the github.com Host block in ~/.ssh/config), all read-only;
// - every shell and login startup file (STARTUP_FILES, STARTUP_DIRS: ~/.bashrc, ~/.profile,
//   ~/.config/environment.d, ~/.gitconfig, ...) is read-only; a missing one gets a read-only placeholder
//   (the empty file, or an empty read-only tmpfs for a directory). bwrap leaves that placeholder on the host
//   as an empty file or directory, so a session can never create the real one;
// - in every git repository directly under HOME or the working directory (and in those two), the
//   common git dir's hooks/, info/, config and config.worktree are read-only, as are each worktree's
//   commondir and config.worktree and the .git pointer files of worktrees there: the Codex workers run
//   git outside any sandbox in these repos;
// - every directory between HOME (or the working directory) and a protected path is bound onto itself
//   ("pinned"): a mount point cannot be renamed or removed, so a session cannot move ~/.config or
//   ~/repo/.git aside and recreate it with its own content. A protected path reached through a
//   symbolic link cannot be pinned: the layout refuses it (fail closed);
// - the git protections and the pins only they need are made by a setup step inside bwrap's namespaces
//   (ts/claude-sandbox-mounts.ts), not by bwrap options: bwrap refuses more than 9000 arguments. An argv or a
//   number of mounts that would still be too large is refused with the numbers (checkSandboxSize);
// - ~/.local (the claude binary), ~/.bun/bin, ~/ctc-runtime and ~/.config/ticket-test are read-only;
// - new PID, IPC, UTS and cgroup namespaces, a fresh /proc, /dev and /tmp; /run/user is empty;
// - Goal 12 ask_master: the session's own ask-bridge directory (<state dir>/ask/<session>, holding the bridge's
//   Unix socket) is bound read-only to /run/user/<uid>/ticket-ask (askMountDir), after the /run/user tmpfs.
//   Connecting to a socket needs no write access to its mount, so the relay can reach the bridge while the
//   session can neither remove nor replace the socket. The state dir stays masked, so no session sees
//   another session's ask directory;
// - an allow-listed environment (sessionEnvAllow): no TICKET_*, no agent sockets, no other secrets.
// Readable on purpose: ~/.config/ticket-test (the TEST database URL, for the test suites) and the
// session's own Claude credential (claude needs it). Every lookup error fails closed: a path the layout
// cannot inspect stops the session instead of losing its mask.
// systemd user-unit sandboxing fails silently on these VMs (AppArmor restricts unprivileged user
// namespaces); bwrap works only with the AppArmor profile /etc/apparmor.d/bwrap (see
// deploy/systemd/README.md). preflight() checks the real sandbox before the worker takes tickets, with
// canary files it creates and removes itself (selfCheck): it never opens, reads or lists a real secret.
// The layout lists names only (in HOME, the working directory and git dirs) and lstats paths; the one
// file it reads is ~/.ssh/config, for the github.com IdentityFile.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, type Stats, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { checkSandboxSize, type GitMount, gitMountArgs, HELPER_PREFIX } from "./claude-sandbox-mounts";

/** The worker exits with this status when the sandbox is required but does not work (not retried by systemd). */
export const EXIT_SANDBOX_UNAVAILABLE = 5;
export const DEFAULT_BWRAP = "/usr/bin/bwrap";
/** The setpriv that sets bwrap's parent-death signal before bwrap runs (util-linux). */
export const DEFAULT_SETPRIV = "/usr/bin/setpriv";
/**
 * The setpriv options in front of bwrap: SIGKILL when the worker (the parent) dies, set before the exec. bwrap's own
 * --die-with-parent is armed only during its setup (and its namespace init arms it only after the setup gate,
 * bubblewrap #633), so a worker crash before that would leave the outer bwrap, and with it the sandbox, running.
 */
export const PDEATHSIG_OPTIONS = ["--pdeathsig", "KILL"] as const;
/** ProcTree's session tag variable (ts/proc-tree.ts); it is passed to the session as before. */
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
/**
 * Hidden dirs masked even when they do not exist (bwrap then leaves an empty directory on the host):
 * the other agents' configs can run commands (hooks, notify, MCP servers, pinentry), and the env files
 * in ~/.config/ticket-channel configure the units.
 */
const HIDDEN_EVEN_IF_MISSING = new Set<string>([".claude", ".codex", ".gemini", ".gnupg", ".config/ticket-channel"]);
/** Files under HOME masked by the empty file (EMPTY_FILE). */
const HIDDEN_HOME_FILES = [
  ".claude.json", ".claude.json.backup", ".google_authenticator", ".bash_history", ".viminfo",
] as const;
/** Every entry in HOME whose name starts with this is masked (~/.claude.json and its backups). */
const HIDDEN_HOME_PREFIX = ".claude.json";
/** ~/.ssh: an empty read-only tmpfs (also when missing) holding only SSH_KEPT and the GitHub key pair. */
const SSH_DIR = ".ssh";
const SSH_KEPT = ["config", "known_hosts"] as const;
/** Paths under HOME a session needs but must not change (only when they exist). */
const READ_ONLY_HOME = [".local", ".bun/bin", "ctc-runtime", ".config/ticket-test"] as const;
/**
 * Shell, login and tool startup files: read-only, or a read-only empty placeholder when missing.
 * They run (or configure what runs) outside the sandbox: at the next login, in the units' manager
 * environment, in git, bun and npm.
 */
export const STARTUP_FILES = [
  ".bashrc", ".bash_profile", ".bash_login", ".profile", ".bash_logout",
  ".zshenv", ".zprofile", ".zshrc", ".zlogin", ".zlogout",
  ".pam_environment", ".xprofile", ".xsessionrc",
  ".gitconfig", ".bunfig.toml", ".config/.bunfig.toml", ".npmrc",
] as const;
/** Startup directories: read-only, or an empty read-only tmpfs when missing. */
export const STARTUP_DIRS = [".config/environment.d", ".config/autostart", ".config/git", ".config/systemd"] as const;
/** bash runs the first of these that exists and is readable for a login shell. */
const BASH_LOGIN_CHAIN = [".bash_profile", ".bash_login", ".profile"] as const;
const LXD_INSTALLER_SOCKET = "/run/lxd-installer.socket";
/** The session's ask-bridge directory is bound here, under /run/user/<uid> (an empty tmpfs otherwise). */
export const ASK_MOUNT_NAME = "ticket-ask";
/** The bridge's socket name in its directory (ts/ask-bridge.ts). */
export const ASK_SOCKET_NAME = "s";
/** Where the session's ask-bridge directory appears inside the sandbox. */
export function askMountDir(uid: number | undefined = process.getuid?.()): string {
  if (uid === undefined) throw new Error("The sandbox needs a uid for the ask_master socket directory");
  return `/run/user/${uid}/${ASK_MOUNT_NAME}`;
}
/** TICKET_ASK_SOCKET inside the sandbox. */
export const askSocketInside = (uid?: number) => join(askMountDir(uid), ASK_SOCKET_NAME);
/** The system directories sandboxArgs() mounts an empty tmpfs on. */
const SANDBOX_TMPFS = ["/tmp", "/var/tmp", "/dev/shm", "/run/user"] as const;
/**
 * Git settings for every session (GIT_CONFIG_COUNT/KEY/VALUE): the repos' config is read-only, so
 * `git worktree add -b x origin/y` and `git push` must not try to record an upstream there. Sessions
 * push without -u.
 */
export const SESSION_GIT_CONFIG = [["branch.autoSetupMerge", "false"], ["push.autoSetupRemote", "false"]] as const;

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
  /** Extra paths to mask (directories become empty, files the empty file). */
  hide?: string[];
  /** The bwrap binary, /usr/bin/bwrap by default. */
  bwrap?: string;
  /** The setpriv binary that runs bwrap with a parent-death signal, /usr/bin/setpriv by default. */
  setpriv?: string;
  /**
   * The session's ask-bridge directory (Goal 12), a directory inside the state dir: bound read-only to
   * askMountDir() inside the sandbox. Absent: no ask_master socket in the session.
   */
  askDir?: string;
};

/**
 * The empty read-only file in the state dir that masks hidden files and fills placeholders. A bind of
 * /dev/null cannot be opened inside the sandbox (bwrap mounts it nodev), so a mask of it would only be
 * unreadable; this one reads as empty, which the preflight can prove. The state dir is hidden from the
 * sessions, so none can change it.
 */
export const EMPTY_FILE = "sandbox-empty";

/** What a session sees: the masks, the paths bound back in, and the read-only ones (all real paths). */
export type SandboxLayout = {
  /** The mask source: EMPTY_FILE in the state dir (an empty regular file, mode 0444). */
  empty: string;
  maskedDirs: string[];
  maskedFiles: string[];
  claudeHome: string;
  /** ~/.ssh (a read-only tmpfs) and the files bound into it: source (real path) onto path. */
  ssh: { dir: string; kept: { source: string; path: string }[] };
  readOnly: string[];
  /** Missing protected files: the empty file bound read-only (bwrap leaves an empty file on the host). */
  placeholderFiles: string[];
  /** Missing protected directories: an empty read-only tmpfs (bwrap leaves an empty directory on the host). */
  placeholderDirs: string[];
  /**
   * Directories bound onto themselves, shallowest first, so that nothing below them can be moved aside
   * (a missing one is an empty tmpfs).
   */
  pins: string[];
  cwd: string;
  /** The session's ask-bridge directory (real path), when it has one. */
  ask?: string;
};

const MISSING = new Set(["ENOENT", "ENOTDIR"]);
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code ?? "error";

/** lstat (never follows a link): undefined when the path does not exist, an Error naming it on any other failure. */
function lstatOrMissing(path: string): Stats | undefined {
  try { return lstatSync(path); } catch (error) {
    if (MISSING.has(codeOf(error))) return undefined;
    throw new Error(`The sandbox cannot look up ${path}: ${codeOf(error)}`);
  }
}

/** The real path of an existing path, or undefined when it does not exist; any other error fails closed. */
function existing(path: string): string | undefined {
  try { return realpathSync(path); } catch (error) {
    if (MISSING.has(codeOf(error))) return undefined;
    throw new Error(`The sandbox cannot resolve ${path}: ${codeOf(error)}`);
  }
}

/** Whether this process may read path (access R_OK: nothing is opened); any failure counts as unreadable. */
function readable(path: string): boolean {
  try { accessSync(path, constants.R_OK); return true; } catch { return false; }
}

/** A directory, not a link to one (lstat: existence and type only). */
const isDir = (path: string) => lstatOrMissing(path)?.isDirectory() === true;

/** The entry names in dir (names only: nothing is opened); fails closed. */
function names(dir: string): string[] {
  try { return readdirSync(dir); } catch (error) {
    throw new Error(`The sandbox cannot list the names in ${dir}: ${codeOf(error)}`);
  }
}

/** path is base or lies below it. */
export function within(path: string, base: string): boolean {
  return path === base || base === "/" || path.startsWith(base + "/");
}

function unique(paths: string[]): string[] {
  return [...new Set(paths)];
}

/** A directory above path is in set. */
function isBelow(path: string, set: ReadonlySet<string>): boolean {
  for (let dir = path; dir !== dirname(dir);) if (set.has(dir = dirname(dir))) return true;
  return false;
}

const defined = <T>(value: T | undefined): value is T => value !== undefined;

/** The directories strictly between base and path (shallowest first); [] when path is not below base. */
function between(base: string, path: string): string[] {
  if (path === base || !within(path, base)) return [];
  const parts = relative(base, path).split(sep);
  return parts.slice(0, -1).map((_, index) => join(base, ...parts.slice(0, index + 1)));
}

/**
 * Check that path can be protected from base down: no component below base (the path included) is a
 * symbolic link, since a link cannot be made a mount point and a session could replace it. Returns the
 * path's lstat, or undefined when it (or a directory above it) does not exist.
 */
function protectable(base: string, path: string): Stats | undefined {
  for (const component of [...between(base, path), path]) {
    const stat = lstatOrMissing(component);
    if (!stat) return undefined;
    if (stat.isSymbolicLink()) throw new Error(`The sandbox cannot protect ${path}: ${component} is a symbolic link`);
  }
  return lstatOrMissing(path);
}

/**
 * A home with ~/.profile or ~/.bash_login but no ~/.bash_profile (a stock Ubuntu) would get an empty
 * ~/.bash_profile from bwrap, on the host too, and bash login shells would stop reading the other file
 * (sandboxLayout refuses that). Create it first, loading the file bash reads today: login shells behave
 * as before. Never touches an existing entry, not even a dangling link. Returns the path it
 * created, or undefined when there was nothing to do.
 */
export function ensureBashProfile(home: string): string | undefined {
  const [first, ...rest] = BASH_LOGIN_CHAIN;
  const path = join(home, first);
  if (lstatOrMissing(path)) return undefined;
  const current = rest.find(name => readable(join(home, name)));
  if (!current) return undefined;
  // The guard (not exported: a login shell inside this one loads the file again) stops a ~/.profile that
  // sources ~/.bash_profile, harmless while that was missing, from looping.
  const text = `# Created by the Ticket Channel Claude worker. bash reads only the first of ${BASH_LOGIN_CHAIN.map(name => `~/${name}`).join(", ")}.
if [ -z "\${_ticket_bash_profile-}" ]; then
  _ticket_bash_profile=1
  if [ -f ~/${current} ]; then . ~/${current}; fi
  unset _ticket_bash_profile
fi
`;
  // Written aside, then renamed: a failed write must not leave the empty file this avoids. Not a hard link:
  // a worker killed before it removed the second name would leave sessions a writable way to this file.
  const temporary = `${path}.ticket-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(temporary, text, { flag: "wx", mode: 0o644 });
    if (lstatOrMissing(path)) return undefined; // another worker of this user was faster
    renameSync(temporary, path);
  } catch (error) {
    throw new Error(`The sandbox cannot create ${path}: ${codeOf(error)}`);
  } finally {
    rmSync(temporary, { force: true });
  }
  return path;
}

/**
 * EMPTY_FILE in the state dir: created (mode 0444) when missing, and replaced when it is anything but an
 * empty regular file of this uid with one link. Fails closed.
 */
function emptyFile(stateDir: string): string {
  const path = join(stateDir, EMPTY_FILE);
  const good = (stat: Stats | undefined) => stat !== undefined && stat.isFile() && stat.size === 0 && stat.nlink === 1
    && (process.getuid === undefined || stat.uid === process.getuid());
  try {
    const stat = lstatOrMissing(path);
    if (good(stat)) return path;
    if (stat) unlinkSync(path);
    writeFileSync(path, "", { flag: "wx", mode: 0o444 });
  } catch (error) {
    throw new Error(`The sandbox cannot prepare its empty mask file ${path}: ${error instanceof Error && error.message.startsWith("The sandbox") ? error.message : codeOf(error)}`);
  }
  if (!good(lstatOrMissing(path))) throw new Error(`The sandbox cannot prepare its empty mask file ${path}`);
  return path;
}

/** The names in HOME that start with HIDDEN_HOME_PREFIX, sorted (names only: nothing is opened). */
function prefixedHomeEntries(home: string): string[] {
  return names(home).filter(name => name.startsWith(HIDDEN_HOME_PREFIX)).sort();
}

/** Expand ~ and %d (HOME) in an ssh_config path; undefined for any other token or a relative path. */
function sshPath(value: string, home: string): string | undefined {
  const unquoted = value.replace(/^"(.*)"$/, "$1");
  const expanded = unquoted.replace(/^~(?=\/|$)/, home).replace(/%d/g, home);
  if (/%[^%]/.test(expanded.replace(/%%/g, ""))) return undefined;
  const path = expanded.replace(/%%/g, "%");
  return isAbsolute(path) ? resolve(path) : undefined;
}

/**
 * The github.com IdentityFile(s) and UserKnownHostsFile(s) in ssh_config text: from the Host blocks
 * that name github.com as a pattern or as their HostName (case ignored). Global options, Match blocks
 * and Include are not followed.
 */
export function githubSshFiles(text: string, home: string): { identities: string[]; knownHosts: string[] } {
  type Block = { patterns: string[]; hostName?: string; identities: string[]; knownHosts: string[] };
  const blocks: Block[] = [];
  let current: Block | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(\S+?)(?:\s*=\s*|\s+)(.+)$/.exec(line);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const values = match[2].trim().split(/\s+/);
    if (key === "host") blocks.push(current = { patterns: values.map(value => value.toLowerCase()), identities: [], knownHosts: [] });
    else if (key === "match") current = undefined;
    else if (!current) continue;
    else if (key === "hostname") current.hostName ??= values[0].replace(/^"(.*)"$/, "$1").toLowerCase();
    else if (key === "identityfile") current.identities.push(match[2].trim());
    else if (key === "userknownhostsfile") current.knownHosts.push(...values);
  }
  const github = blocks.filter(block => block.patterns.includes("github.com") || block.hostName === "github.com");
  const paths = (values: string[]) => unique(values.map(value => sshPath(value, home)).filter(defined));
  return { identities: paths(github.flatMap(block => block.identities)), knownHosts: paths(github.flatMap(block => block.knownHosts)) };
}

/** The git common dirs (and worktree pointer files) a layout protects: see protectGit(). */
type GitTargets = { readOnly: string[]; placeholderFiles: string[]; placeholderDirs: string[]; repositories: number };

/**
 * In root and in each directory directly below it (names only, lstat only): a `.git` directory is a
 * common git dir: its hooks/ and info/ (directories), config and config.worktree (files) are protected
 * (a placeholder when missing), and so is each existing worktrees/<name>/config.worktree and commondir.
 * A `.git` file (a worktree's pointer to its git dir) is protected as it is. A `.git` link fails closed.
 */
function gitTargets(root: string, skip: (path: string) => boolean): GitTargets {
  const targets: GitTargets = { readOnly: [], placeholderFiles: [], placeholderDirs: [], repositories: 0 };
  const candidates = [root, ...names(root).map(name => join(root, name)).filter(path => !skip(path) && isDir(path))];
  for (const dir of candidates) {
    const git = join(dir, ".git");
    const stat = lstatOrMissing(git);
    if (!stat || skip(git)) continue;
    if (stat.isSymbolicLink()) throw new Error(`The sandbox cannot protect the git dir ${git}: it is a symbolic link`);
    if (stat.isFile() || stat.isDirectory()) targets.repositories++;
    if (stat.isFile()) { targets.readOnly.push(git); continue; }
    if (!stat.isDirectory()) continue;
    for (const name of ["hooks", "info"]) (isDir(join(git, name)) ? targets.readOnly : targets.placeholderDirs).push(join(git, name));
    for (const name of ["config", "config.worktree"]) (lstatOrMissing(join(git, name)) ? targets.readOnly : targets.placeholderFiles).push(join(git, name));
    if (!isDir(join(git, "worktrees"))) continue;
    for (const name of names(join(git, "worktrees"))) {
      for (const file of ["config.worktree", "commondir"]) {
        const path = join(git, "worktrees", name, file);
        if (lstatOrMissing(path)) targets.readOnly.push(path);
      }
    }
  }
  return targets;
}

/**
 * Resolve the layout and refuse the ones the masks cannot protect. Throws an Error that names the path
 * (never a file's contents). Every lookup error fails closed.
 */
export function sandboxLayout(paths: SandboxPaths): SandboxLayout {
  return resolveLayout(paths).layout;
}

/** What only the git protections need: mounted by the setup step (gitMountArgs), not by bwrap options. */
type GitLayout = {
  /** The layout's read-only paths, placeholders and pins that are there for a git repository only. */
  paths: ReadonlySet<string>;
  /** The scanned directory with the most repositories and worktrees, for the message of checkSandboxSize. */
  busiest?: { dir: string; repositories: number };
};

function resolveLayout(paths: SandboxPaths): { layout: SandboxLayout; git: GitLayout } {
  const home = existing(resolve(paths.home));
  if (!home || !isDir(home)) throw new Error(`The home directory ${paths.home} does not exist`);
  for (const entry of paths.hide ?? []) {
    if (!isAbsolute(entry)) throw new Error(`Sandbox hide path must be absolute: ${entry}`);
  }
  const homeDirs = [...HIDDEN_HOME_DIRS, "", ...HIDDEN_HOME_DIRS_AFTER_STATE];
  // The built-in masks under HOME must not be reached through a link; the missing ones that matter
  // are masked all the same (their mount point becomes an empty directory on the host).
  const stateDir = existing(resolve(paths.stateDir));
  if (!stateDir || !isDir(stateDir)) throw new Error(`The state directory ${paths.stateDir} does not exist`);
  const empty = join(stateDir, EMPTY_FILE);
  const masks = unique([
    ...homeDirs.flatMap(name => {
      if (name === "") return [stateDir];
      const path = join(home, name);
      const stat = protectable(home, path);
      return stat ? [path] : HIDDEN_EVEN_IF_MISSING.has(name) ? [path] : [];
    }),
    ...(paths.hide ?? []).map(entry => existing(resolve(entry))).filter(defined),
  ]);
  for (const mask of masks) {
    if (mask === "/" || mask === home) throw new Error(`The sandbox cannot hide ${mask === "/" ? "/" : "the home directory"}`);
  }
  // Directories (and the missing ones) become tmpfs; a listed directory that is a file is masked as a file.
  const isFileMask = (path: string) => { const stat = lstatOrMissing(path); return stat !== undefined && !stat.isDirectory(); };
  const maskedDirs = masks.filter(path => !isFileMask(path));
  const fileMasks = masks.filter(isFileMask);
  const files = unique([
    ...fileMasks,
    ...unique([...HIDDEN_HOME_FILES, ...prefixedHomeEntries(home)]).map(name => existing(join(home, name))).filter(defined),
  ]);
  maskedDirs.push(...files.filter(path => isDir(path) && !maskedDirs.includes(path)));
  const maskedFiles = files.filter(path => !isDir(path));
  const token = paths.tokenFile === undefined ? undefined : existing(paths.tokenFile);
  if (token && !maskedDirs.some(dir => within(token, dir)) && !maskedFiles.includes(token)) maskedFiles.push(token);

  // ~/.ssh: a tmpfs (also when missing) with config, known_hosts and the GitHub key pair bound in.
  const sshDir = join(home, SSH_DIR);
  const sshStat = protectable(home, sshDir);
  if (sshStat && !sshStat.isDirectory()) throw new Error(`The sandbox cannot protect ${sshDir}: it is not a directory`);
  const kept: { source: string; path: string }[] = [];
  const keep = (path: string) => {
    if (kept.some(entry => entry.path === path)) return;
    const stat = lstatOrMissing(path);
    if (!stat) return;
    const source = existing(path);
    if (source && !isDir(source)) kept.push({ source, path });
  };
  if (sshStat) {
    for (const name of SSH_KEPT) keep(join(sshDir, name));
    const config = join(sshDir, "config");
    if (lstatOrMissing(config)?.isFile()) {
      let text: string;
      try { text = readFileSync(config, "utf8"); } catch (error) { throw new Error(`The sandbox cannot read ${config}: ${codeOf(error)}`); }
      const github = githubSshFiles(text, home);
      for (const key of github.identities) { keep(key); keep(`${key}.pub`); }
      for (const file of github.knownHosts) keep(file);
    }
  }
  if (!maskedDirs.includes(sshDir)) maskedDirs.push(sshDir);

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
  const reexposed = unique([existing(join(home, ".ticket-channel")), stateDir].filter(defined));
  if (!within(empty, stateDir) || hidden.every(mask => !within(empty, mask))) throw new Error(`The empty mask file ${empty} is not hidden`);
  const covering = hidden.find(mask => within(claudeHome, mask) && !(reexposed.includes(mask) && claudeHome !== mask));
  if (covering) throw new Error(`The Claude config directory ${claudeHome} lies inside the hidden path ${covering}`);
  const below = hidden.find(mask => mask !== claudeHome && within(mask, claudeHome));
  if (below) throw new Error(`The Claude config directory ${claudeHome} contains the hidden path ${below}`);
  if (token && within(token, claudeHome)) throw new Error(`The token file ${token} lies inside the Claude config directory ${claudeHome}`);
  if (within(home, claudeHome)) throw new Error("The Claude config directory must not contain the home directory");

  // bash reads the first of the chain that exists AND is readable. A missing one before it would get an
  // empty (readable) placeholder inside the sandbox, which bash would read instead.
  const chain = BASH_LOGIN_CHAIN.map(name => {
    const path = join(home, name);
    const stat = protectable(home, path);
    return { name, path, stat, readable: stat !== undefined && readable(path) };
  });
  const read = chain.findIndex(entry => entry.readable);
  const hiding = read > 0 ? chain.slice(0, read).find(entry => !entry.stat) : undefined;
  if (hiding) {
    const target = chain[read];
    const fix = `(deploy/systemd/README.md, Claude session sandbox)`;
    if (hiding === chain[0]) {
      throw new Error(`${hiding.path} does not exist: the sandbox would leave an empty read-only placeholder there, `
        + `which hides ${target.path} from bash login shells. Create ${hiding.path} first, `
        + `for example with the line ". ~/${target.name}" ${fix}`);
    }
    throw new Error(`${chain[0].path} is not readable, so bash login shells skip it; the sandbox would leave an empty read-only `
      + `placeholder at ${hiding.path}, which hides ${target.path} from bash login shells. Make ${chain[0].path} readable `
      + `(for example with the line ". ~/${target.name}") or create ${hiding.path} ${fix}`);
  }

  // Read-only paths and placeholders. A path inside a mask stays hidden (binding it would expose it);
  // one inside another read-only path is covered by it.
  const readOnly: string[] = [];
  const placeholderFiles: string[] = [];
  const placeholderDirs: string[] = [];
  const pinBases = new Map<string, string>();
  const protect = (base: string, path: string, kind: "file" | "dir" | "optional") => {
    if (inside(path)) return;
    const stat = protectable(base, path);
    if (stat) {
      if (kind === "dir" && !stat.isDirectory()) throw new Error(`The sandbox cannot protect ${path}: it is not a directory`);
      if (kind === "file" && stat.isDirectory()) throw new Error(`The sandbox cannot protect ${path}: it is a directory`);
      readOnly.push(path);
    } else if (kind === "file") placeholderFiles.push(path);
    else if (kind === "dir") placeholderDirs.push(path);
    else return;
    pinBases.set(path, base);
  };
  for (const name of READ_ONLY_HOME) protect(home, join(home, name), "optional");
  for (const name of STARTUP_FILES) protect(home, join(home, name), "file");
  for (const name of STARTUP_DIRS) protect(home, join(home, name), "dir");
  // Git: the repos directly under the working directory and HOME, and those two themselves.
  const beforeGit = new Set([...readOnly, ...placeholderFiles, ...placeholderDirs]);
  const readOnlySet = new Set(readOnly);
  const covered = (path: string) => inside(path) !== undefined || isBelow(path, readOnlySet);
  let busiest: GitLayout["busiest"];
  for (const root of unique([cwd, home])) {
    const git = gitTargets(root, covered);
    if (git.repositories > (busiest?.repositories ?? 0)) busiest = { dir: root, repositories: git.repositories };
    const base = within(root, home) ? home : root;
    for (const path of git.readOnly) protect(base, path, "optional");
    for (const path of git.placeholderFiles) protect(base, path, "file");
    for (const path of git.placeholderDirs) protect(base, path, "dir");
    for (const path of readOnly) readOnlySet.add(path);
  }
  const finalReadOnly = unique(readOnly).filter(path => !isBelow(path, readOnlySet));
  const finalFiles = unique(placeholderFiles).filter(path => !covered(path));
  const finalDirs = unique(placeholderDirs).filter(path => !covered(path));

  // Pins: every directory between a protected path (or a mask under HOME) and its base, unless it is
  // itself a mount point of the layout or lies inside a mask or a read-only path.
  const mounted = new Set([...maskedDirs, ...maskedFiles, claudeHome, ...finalReadOnly, ...finalFiles, ...finalDirs]);
  const finalReadOnlySet = new Set(finalReadOnly);
  const above = (path: string) => between(pinBases.get(path) ?? home, path);
  const protectedPaths = [...finalReadOnly, ...finalFiles, ...finalDirs];
  const pinnedByBwrap = new Set([
    ...protectedPaths.filter(path => beforeGit.has(path)).flatMap(above),
    ...hidden.filter(mask => within(mask, home)).flatMap(mask => between(home, mask)),
  ]);
  const pinned = unique([...pinnedByBwrap, ...protectedPaths.flatMap(above)])
    .filter(dir => !mounted.has(dir) && !inside(dir) && !isBelow(dir, finalReadOnlySet));
  const gitPaths = new Set([...protectedPaths.filter(path => !beforeGit.has(path)), ...pinned.filter(dir => !pinnedByBwrap.has(dir))]);
  for (const dir of pinned) if (lstatOrMissing(dir)?.isSymbolicLink()) throw new Error(`The sandbox cannot pin ${dir}: it is a symbolic link`);
  const pins = pinned.sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : a > b ? 1 : 0));

  if (within(empty, claudeHome)) throw new Error(`The empty mask file ${empty} lies inside the Claude config directory ${claudeHome}`);
  const ask = paths.askDir === undefined ? undefined : askDirectory(stateDir, paths.askDir, claudeHome);
  // Last, once every check passed: a refused layout leaves nothing behind.
  emptyFile(stateDir);
  return { layout: { empty, maskedDirs, maskedFiles, claudeHome, ssh: { dir: sshDir, kept }, readOnly: finalReadOnly,
    placeholderFiles: finalFiles, placeholderDirs: finalDirs, pins, cwd, ...(ask ? { ask } : {}) }, git: { paths: gitPaths, busiest } };
}

/**
 * The session's ask-bridge directory: a real directory (no symbolic link from the state dir down) of this
 * uid, strictly inside the masked state dir and outside the Claude config dir, so that only the session
 * it is bound into can reach it. Fails closed.
 */
function askDirectory(stateDir: string, askDir: string, claudeHome: string): string {
  if (!isAbsolute(askDir)) throw new Error(`The ask_master directory must be absolute: ${askDir}`);
  const path = resolve(askDir);
  if (path === stateDir || !within(path, stateDir)) throw new Error(`The ask_master directory ${path} does not lie inside the state directory ${stateDir}`);
  const stat = protectable(stateDir, path);
  if (!stat || !stat.isDirectory()) throw new Error(`The ask_master directory ${path} is not a directory`);
  if (process.getuid !== undefined && stat.uid !== process.getuid()) throw new Error(`The ask_master directory ${path} belongs to another user`);
  if (within(path, claudeHome) || within(claudeHome, path)) throw new Error(`The ask_master directory ${path} overlaps the Claude config directory`);
  return path;
}

const GIT_MOUNT_KIND = { pins: "bind", readOnly: "readOnly", placeholderFiles: "emptyFile", placeholderDirs: "emptyDir" } as const;

/**
 * The sandbox argv up to and including `--`; append the command and its arguments. It starts with
 * `setpriv --pdeathsig KILL -- bwrap` (as ts/session-pidns.ts does): setpriv execs bwrap in place (same pid), so a
 * worker crash kills the outer bwrap at any point of its setup. The order of bwrap's options matters:
 * bwrap binds from the host's view, so the pins come first, then the masks on top of them, the config
 * dir, ~/.ssh's kept files, the read-only paths (re-applying a mask below one) and the placeholders.
 * A missing pinned directory is an empty tmpfs; placeholders and masks of missing paths leave an empty
 * file or directory on the host (the mount point bwrap creates).
 * The mounts that only git repositories need follow in the setup step of gitMountArgs, on top of bwrap's: it copies
 * what is mounted below a path along with it, so the masks stay. Throws when the sandbox would be too large to start
 * (checkSandboxSize), here and so for the preflight and for every session.
 */
export function sandboxArgs(paths: SandboxPaths): string[] {
  const { layout, git } = resolveLayout(paths);
  const byBwrap = (path: string) => !git.paths.has(path);
  const args = [
    paths.setpriv ?? DEFAULT_SETPRIV, ...PDEATHSIG_OPTIONS, "--", paths.bwrap ?? DEFAULT_BWRAP,
    "--die-with-parent", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try",
    "--bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp",
  ];
  let runUser = false;
  for (const dir of ["/var/tmp", "/dev/shm", "/run/user"]) {
    const real = existing(dir);
    if (dir === "/dev/shm" || (real && isDir(real))) args.push("--tmpfs", dir === "/dev/shm" ? dir : real!);
    if (dir === "/run/user" && real && isDir(real)) runUser = true;
  }
  // The ask bind's target lies in the /run/user tmpfs: without it bwrap would create it on the host.
  if (layout.ask && !runUser) throw new Error("The ask_master socket needs /run/user, which does not exist on this machine");
  if (lstatOrMissing(LXD_INSTALLER_SOCKET)) args.push("--ro-bind", layout.empty, LXD_INSTALLER_SOCKET);
  for (const dir of layout.pins.filter(byBwrap)) {
    // A missing one becomes an empty tmpfs: whatever a session writes there never reaches the host.
    if (lstatOrMissing(dir)) args.push("--bind", dir, dir);
    else args.push("--tmpfs", dir);
  }
  const mask = (path: string, out: string[]) => {
    if (path === layout.ssh.dir) out.push("--perms", "0700", "--tmpfs", path);
    else if (layout.maskedDirs.includes(path)) out.push("--tmpfs", path);
    else out.push("--ro-bind", layout.empty, path);
  };
  for (const dir of layout.maskedDirs) mask(dir, args);
  for (const file of layout.maskedFiles) mask(file, args);
  args.push("--bind", layout.claudeHome, layout.claudeHome);
  for (const { source, path } of layout.ssh.kept) args.push("--ro-bind", source, path);
  args.push("--remount-ro", layout.ssh.dir);
  for (const path of layout.readOnly.filter(byBwrap)) {
    args.push("--ro-bind", path, path);
    // bwrap binds from the host view, so a mask below a read-only path must be applied again.
    for (const hidden of [...layout.maskedDirs, ...layout.maskedFiles]) if (hidden !== path && within(hidden, path)) mask(hidden, args);
  }
  for (const file of layout.placeholderFiles.filter(byBwrap)) args.push("--ro-bind", layout.empty, file);
  for (const dir of layout.placeholderDirs.filter(byBwrap)) args.push("--tmpfs", dir, "--remount-ro", dir);
  // After the /run/user tmpfs: bwrap creates the target directories inside that tmpfs, not on the host.
  if (layout.ask) args.push("--ro-bind", layout.ask, askMountDir());
  const mounts = (["pins", "readOnly", "placeholderFiles", "placeholderDirs"] as const)
    .flatMap(list => layout[list].filter(path => !byBwrap(path)).map((path): GitMount => ({ kind: GIT_MOUNT_KIND[list], path })));
  if (!mounts.length) args.push("--chdir", layout.cwd, "--");
  else args.push(...gitMountArgs(mounts, layout.cwd, paths.setpriv ?? DEFAULT_SETPRIV, { uid: process.getuid!(), gid: process.getgid!() }));
  checkSandboxSize(args, mounts.length, git.busiest);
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
 * the proxy and CA settings and ProcTree's marker, plus the session git settings (SESSION_GIT_CONFIG).
 * Everything else (TICKET_*, CLAUDECODE, SSH_AUTH_SOCK, DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR,
 * INVOCATION_ID, GIT_CONFIG_*, other tokens and keys) is dropped.
 */
export function sessionEnvAllow(env: Record<string, string | undefined>, claudeHome: string): Record<string, string> {
  const kept = Object.entries(env).filter((entry): entry is [string, string] =>
    entry[1] !== undefined && (KEEP.has(entry[0]) || entry[0].startsWith("LC_")));
  const git = Object.fromEntries([["GIT_CONFIG_COUNT", String(SESSION_GIT_CONFIG.length)],
    ...SESSION_GIT_CONFIG.flatMap(([key, value], index) => [[`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value]])]);
  return { ...Object.fromEntries(kept), CLAUDE_CONFIG_DIR: claudeHome, TMPDIR: "/tmp", DISABLE_AUTOUPDATER: "1", ...git };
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
 * The prefix of the ask_master canary directory in <state dir>/ask. With its 8 hex digits the name is no longer
 * than a session's directory name there (16 hex digits), so a state dir that fits the canary's socket path fits
 * every session's.
 */
export const ASK_CANARY_PREFIX = "canary-";
/** sun_path is 108 bytes on Linux, including the terminating NUL (as in ts/ask-bridge.ts). */
const SOCKET_PATH_LIMIT = 107;

/**
 * One probe check, run inside the sandbox. Every path a check names is a canary of this run, never a
 * real file: "absent" must not exist, "masked" must read as empty, "present" must hold the run's token,
 * "writable" must be creatable and "readonly" must not be. The probe prints the numbers of failed checks.
 */
type Check = { kind: "absent" | "masked" | "present" | "writable" | "readonly" | "env" | "proc" | "connect"; path: string; label: string };

// Inside the sandbox: the probe opens, creates and tests canaries only, and never prints a path's
// contents or an environment value, only check numbers. noclobber (set -C): it never truncates a file.
// The writes run in a subshell: a failed redirection of the special builtin ":" exits dash. A masked
// canary passes only when it can be read and is empty: a read error is a failure, not zero bytes.
// After the arguments come "readonly" paths on stdin, one per line: the git directories, too many for arguments.
// "connect" opens a Unix socket connection with the worker's own bun ($SANDBOX_PROBE_BUN) and sends nothing.
const PROBE = `
set -C
token=$1; shift
i=0; failed=
for spec; do
  i=$((i+1)); kind=\${spec%%:*}; p=\${spec#*:}
  case $kind in
    absent) if [ -e "$p" ] || [ -L "$p" ]; then failed="$failed $i"; fi ;;
    masked) [ "$( { head -c 1 -- "$p" || echo unreadable; } 2>/dev/null | wc -c)" -eq 0 ] || failed="$failed $i" ;;
    present) [ "$(head -c 64 -- "$p" 2>/dev/null)" = "$token" ] || failed="$failed $i" ;;
    writable) (: > "$p") 2>/dev/null || failed="$failed $i" ;;
    readonly) if (: > "$p") 2>/dev/null; then failed="$failed $i"; fi ;;
    env)
      awk 'BEGIN { for (k in ENVIRON) if (k ~ /^TICKET_/ || k == "SSH_AUTH_SOCK" || k == "DBUS_SESSION_BUS_ADDRESS" || k == "XDG_RUNTIME_DIR" || k == "CLAUDECODE") bad = 1; exit bad }' \\
        || failed="$failed $i" ;;
    proc)
      # p is "<pid>:<start time>": a sandbox process can have the worker's pid number (a worker that is
      # itself pid 1-3 in its own namespace), never its start time (field 22 of stat; sandbox processes
      # start later). A pid that exists but whose start time cannot be read as digits fails too.
      pid=\${p%%:*}; start=\${p#*:}
      st=$(awk '{ sub(/^.*\\) /, ""); print $20 }' "/proc/$pid/stat" 2>/dev/null)
      case $st in
        "$start"|*[!0-9]*) failed="$failed $i" ;;
        "") [ ! -e "/proc/$pid" ] || failed="$failed $i" ;;
      esac ;;
    connect)
      "$SANDBOX_PROBE_BUN" -e 'const s = require("node:net").createConnection(process.argv.at(-1)); s.on("connect", () => process.exit(0)); s.on("error", () => process.exit(1)); setTimeout(() => process.exit(1), 5000)' "$p" </dev/null >/dev/null 2>&1 \\
        || failed="$failed $i" ;;
  esac
done
while IFS= read -r p; do
  i=$((i+1))
  if { true > "$p"; } 2>/dev/null; then failed="$failed $i"; fi
done
echo "SANDBOX-PROBE:$i$failed"
exit 0
`;

/** A process's start time in clock ticks since boot (field 22 of /proc/<pid>/stat); throws when unreadable. */
export function procStartTicks(pid: number): string {
  const fields = readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "").split(" ");
  if (!/^\d+$/.test(fields[19] ?? "")) throw new Error(`cannot read the start time of pid ${pid}`);
  return fields[19];
}

function bwrapMissing(bwrap: string, setpriv: string): string | undefined {
  try { accessSync(setpriv, constants.X_OK); } catch {
    return `setpriv not found or not executable at ${setpriv} (install util-linux, or run with --no-sandbox)`;
  }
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
    layout.cwd, layout.claudeHome, ...readOnlyDirs(layout),
  ]);
}

/** The read-only directories a probe checks: the existing ones, ~/.ssh and the placeholder dirs. */
function readOnlyDirs(layout: SandboxLayout): string[] {
  return unique([...layout.readOnly.filter(isDir), layout.ssh.dir, ...layout.placeholderDirs]);
}

/** A canary younger than this (by mtime) may belong to a self-check running right now: never swept. */
export const STALE_CANARY_AGE_MS = 10 * 60 * 1000;

/**
 * The owner tag in a canary file's name, after the nonce: "-o<pid>.<start ticks>" of the worker that placed it, so
 * a sweep can tell a canary of a live self-check (another worker in the same tmp or state dir, stalled past the age
 * threshold, or a wall clock that jumped) from one a killed run left behind.
 */
const OWNED_CANARY = new RegExp(`^${CANARY_PREFIX.replaceAll(".", "\\.")}[0-9a-f]{16}-o(\\d+)\\.(\\d+)-`);

/**
 * The process pid with this start time still runs (as procStartTicks reads it). Only a pid that is gone (ENOENT) or
 * now has another start time counts as dead; anything unreadable counts as alive, so it is never swept.
 */
export function ownerAlive(pid: number, startTicks: string): boolean {
  try {
    return procStartTicks(pid) === startTicks;
  } catch (error) {
    // ENOENT is a dead owner only where /proc shows this process (a /proc that is missing tells nothing).
    return (error as NodeJS.ErrnoException).code !== "ENOENT" || !present("/proc/self/stat");
  }
}

/** The listening Unix sockets of /proc/net/unix (listeningUnixSockets): has(path) is true when one is bound at path. */
export interface ListeningSockets { has(path: string): boolean }

/**
 * The Unix sockets that are listening in this network namespace (/proc/net/unix), or undefined when the table cannot
 * be read or tells nothing sure: it lists no socket at all (a stub), does not end with a newline (cut mid-line) or has
 * a line that starts like a row but is not a whole one (a row cut short). A socket whose process died (a killed
 * self-check) is no longer listed. The path is the rest of the line after the seventh field, kept byte for byte
 * (spaces and CR included). The kernel prints a path raw, so a path with a newline spans lines: has() matches a path
 * with k newlines against a listening row and the k lines after it, whatever those lines look like. Memory stays
 * linear in the table (no joined paths are built).
 */
export function listeningUnixSockets(table = "/proc/net/unix"): ListeningSockets | undefined {
  let text: string;
  try { text = readFileSync(table, "utf8"); } catch { return undefined; }
  if (!text.endsWith("\n")) return undefined;
  const lines = text.slice(0, -1).split("\n").slice(1);
  const starts = new Map<string, number[]>(); // first line of a listening path -> the indexes of its rows
  let rows = 0;
  for (let i = 0; i < lines.length; i++) {
    // Num RefCount Protocol Flags Type St Inode [Path]: flag 0x10000 (__SO_ACCEPTCON) is a listening socket.
    const row = /^\s*[0-9A-Fa-f]+:\s+\S+\s+\S+\s+([0-9A-Fa-f]+)\s+\S+\s+\S+\s+\S+(?: ([^\n]*))?$/.exec(lines[i]);
    if (!row) {
      // The rest of a path with a newline, or a row cut short (which may be a live listener's): then nothing is sure.
      if (/^\s*[0-9A-Fa-f]+:/.test(lines[i])) return undefined;
      continue;
    }
    rows++;
    if (row[2] === undefined || (Number.parseInt(row[1], 16) & 0x10000) === 0) continue;
    const at = starts.get(row[2]);
    if (at) at.push(i); else starts.set(row[2], [i]);
  }
  if (!rows) return undefined;
  return {
    has(path: string): boolean {
      const [first, ...rest] = path.split("\n");
      return (starts.get(first) ?? []).some(i => rest.every((part, k) => lines[i + 1 + k] === part));
    },
  };
}

/**
 * Delete the canaries, at least 10 minutes old, that an earlier self-check left behind (a worker killed mid-check). In each dir it
 * reads the entry NAMES only and keeps those that start with CANARY_PREFIX; of those it lstats each
 * (never following a symlink) and removes only a regular file or an empty directory owned by uid
 * whose mtime is at least STALE_CANARY_AGE_MS before now: a fresh one may be the live canary of a
 * concurrent self-check (another worker or test shard). A name with an owner tag (-o<pid>.<ticks>) is
 * removed only when that owner is gone as well (ownerAlive). Nothing else is opened or stat'ed but the
 * owner's /proc/<pid>/stat. Best effort: an entry it cannot remove stays. Returns the removed paths.
 */
export function removeStaleCanaries(dirs: string[], uid: number | undefined = process.getuid?.(), now: number = Date.now(),
                                    alive: (pid: number, startTicks: string) => boolean = ownerAlive): string[] {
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
        if (!(now - stat.mtimeMs >= STALE_CANARY_AGE_MS)) continue; // fresh (or a bad clock): maybe live
        const owner = OWNED_CANARY.exec(name);
        if (owner && alive(Number(owner[1]), owner[2])) continue; // its worker still runs: maybe a live check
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
  private readonly name = CANARY_PREFIX + randomBytes(8).toString("hex") + Canaries.ownerTag();

  /** "-o<pid>.<start ticks>" of this process (see OWNED_CANARY), or nothing when its start time cannot be read. */
  private static ownerTag(): string {
    try { return `-o${process.pid}.${procStartTicks(process.pid)}`; } catch { return ""; }
  }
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

  /** The ask_master canary: its directory, and the listener on its socket. */
  private ask?: { dir: string; socket: string; listener?: { stop(force?: boolean): void } };

  /**
   * The ask_master canary (Goal 12): a new 0700 directory <state dir>/ask/<ASK_CANARY_PREFIX><8 hex> with a
   * Unix socket listening in it, like a session's ask bridge. Bun.listen binds synchronously, and the kernel
   * completes a connection into the backlog while this process waits for the probe. Throws a message.
   */
  placeAskSocket(stateDir: string): { dir: string; socket: string } {
    const parent = join(stateDir, "ask");
    const dir = join(parent, ASK_CANARY_PREFIX + randomBytes(4).toString("hex"));
    const socket = join(dir, ASK_SOCKET_NAME);
    try {
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      throw new Error(`cannot create the ask_master canary in ${parent}: ${(error as NodeJS.ErrnoException).code ?? "error"}`);
    }
    this.ask = { dir, socket };
    if (Buffer.byteLength(socket) > SOCKET_PATH_LIMIT) {
      throw new Error(`the ask_master socket path ${socket} is longer than ${SOCKET_PATH_LIMIT} bytes; use a shorter --state-dir`);
    }
    try {
      this.ask.listener = Bun.listen({ unix: socket, socket: { data() {}, open(client) { client.end(); } } });
    } catch (error) {
      throw new Error(`cannot listen on the ask_master canary socket ${socket}: ${(error as NodeJS.ErrnoException).code ?? "error"}`);
    }
    return { dir, socket };
  }

  /** Remove every canary of this run; returns the paths that could not be removed. */
  remove(): string[] {
    const left: string[] = [];
    for (const path of this.owned) {
      try { rmSync(path, { force: true }); } catch { left.push(path); }
    }
    if (this.ask) {
      try { this.ask.listener?.stop(true); } catch { /* already stopped */ }
      try { rmSync(this.ask.socket, { force: true }); rmdirSync(this.ask.dir); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") left.push(this.ask.dir); }
    }
    return left;
  }
}

/** A canary is still there (lstat; a failed lookup counts as gone). */
function present(path: string): boolean {
  try { return lstatSync(path, { throwIfNoEntry: false }) !== undefined; } catch { return false; }
}

/**
 * Delete the ask_master canaries an earlier self-check left behind in <state dir>/ask: a directory named
 * ASK_CANARY_PREFIX + 8 hex of this uid (lstat, never a link), after its socket ASK_SOCKET_NAME (a socket of this
 * uid), only when the directory is at least STALE_CANARY_AGE_MS old by mtime and nothing listens on that socket any
 * more (listeningUnixSockets: a live self-check's listener is listed, a killed one's is not, a path with a newline
 * is matched across lines; an unreadable or cut table keeps every directory). Anything else in it keeps the
 * directory. Best effort; returns the removed directories.
 */
export function removeStaleAskCanaries(askRoot: string, uid: number | undefined = process.getuid?.(), now: number = Date.now(),
                                       listening: () => ListeningSockets | undefined = listeningUnixSockets): string[] {
  const removed: string[] = [];
  if (uid === undefined) return removed;
  let entries: string[];
  try { entries = readdirSync(askRoot); } catch { return removed; }
  let live: ListeningSockets | undefined | null = null; // read once, and only when an old canary dir is found
  for (const name of entries.filter(entry => new RegExp(`^${ASK_CANARY_PREFIX}[0-9a-f]{8}$`).test(entry))) {
    const dir = join(askRoot, name);
    try {
      const stat = lstatSync(dir);
      if (!stat.isDirectory() || stat.uid !== uid) continue;
      // Younger than STALE_CANARY_AGE_MS (or a future/unreadable mtime): maybe the live canary of a concurrent check.
      if (!(now - stat.mtimeMs >= STALE_CANARY_AGE_MS)) continue;
      const socket = join(dir, ASK_SOCKET_NAME);
      if (live === null) live = listening();
      if (live === undefined || live.has(socket)) continue; // its listener still runs (or cannot be told): maybe live
      const inner = lstatSync(socket, { throwIfNoEntry: false });
      if (inner && inner.isSocket() && inner.uid === uid) unlinkSync(socket);
      rmdirSync(dir);
      removed.push(dir);
    } catch { /* not ours, not empty or gone */ }
  }
  return removed;
}

/** Place the canaries, run the probe in the real sandbox and compare. Throws on a canary error. */
function probeSandbox(paths: SandboxPaths, { layout, git }: ReturnType<typeof resolveLayout>, env: Record<string, string | undefined>, canaries: Canaries,
                      bun: string): SandboxCheck {
  const checks: Check[] = [];
  // A canary in every hidden directory and every system tmpfs: it must not be seen inside. A hidden
  // directory that does not exist yet has nothing to hide (the mask still keeps it from being created).
  for (const dir of layout.maskedDirs.filter(dir => lstatSync(dir, { throwIfNoEntry: false }) !== undefined)) {
    checks.push({ kind: "absent", path: canaries.place(dir, "-d"), label: `${dir} is visible inside the sandbox` });
  }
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
  for (const dir of readOnlyDirs(layout).filter(dir => !git.paths.has(dir))) {
    checks.push({ kind: "readonly", path: canaries.reserve(dir, "-r"), label: `${dir} is writable inside the sandbox` });
  }
  checks.push(
    { kind: "env", path: "", label: "the session environment still holds TICKET_*, SSH_AUTH_SOCK, DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR or CLAUDECODE" },
    { kind: "proc", path: `${process.pid}:${procStartTicks(process.pid)}`, label: "the worker's process is visible in the sandbox's /proc" },
  );
  // ask_master (Goal 12): a socket in an ask directory of the state dir, bound like a session's, must accept a
  // connection inside the sandbox, from the worker's bun (what runs the relay), while its host path stays hidden.
  const ask = canaries.placeAskSocket(dirname(layout.empty));
  checks.push(
    { kind: "connect", path: askSocketInside(), label: `a socket in the ask_master directory cannot be reached at ${askSocketInside()} inside the sandbox with ${bun}` },
    { kind: "absent", path: ask.socket, label: `the ask_master directory ${ask.dir} is visible inside the sandbox` },
  );

  // The git directories are checked too, from stdin (one path per line) unless the path itself holds a newline.
  const gitChecks = readOnlyDirs(layout).filter(dir => git.paths.has(dir))
    .map((dir): Check => ({ kind: "readonly", path: canaries.reserve(dir, "-r"), label: `${dir} is writable inside the sandbox` }));
  checks.push(...gitChecks.filter(check => check.path.includes("\n")));
  const onStdin = gitChecks.filter(check => !check.path.includes("\n"));
  const args = sandboxArgs({ ...paths, hide: [...(paths.hide ?? []), ...fileCanaries.map(canary => canary.path)], askDir: ask.dir });
  const result = spawnSync(args[0], [...args.slice(1), "/bin/sh", "-c", PROBE, "sandbox-probe", canaries.token,
    ...checks.map(check => `${check.kind}:${check.path}`)], {
    env: { ...sessionEnvAllow(env, layout.claudeHome), SANDBOX_PROBE_BUN: bun }, encoding: "utf8", timeout: 20_000, stdio: ["pipe", "pipe", "pipe"],
    input: onStdin.map(check => `${check.path}\n`).join(""),
  });
  checks.push(...onStdin);
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    return { ok: false, reason: code === "ETIMEDOUT" ? "the sandbox probe timed out after 20 s" : `cannot run ${args[0]}: ${code ?? "error"}` };
  }
  const line = (result.stdout ?? "").split("\n").find(text => text.startsWith("SANDBOX-PROBE:"));
  if (line !== undefined && result.status !== 0) {
    // The marker alone is not enough: bwrap or the probe failed after printing it.
    return { ok: false, reason: `the sandbox probe exited ${result.status ?? result.signal} after its report` };
  }
  if (line === undefined) {
    // The setup step names the path and the error itself (HELPER_PREFIX); otherwise it is bwrap's own error, such as
    // "setting up uid map: Permission denied" without the AppArmor profile.
    const detail = (result.stderr ?? "").split("\n").find(text => text.trim())?.trim().slice(0, 200);
    if (detail?.startsWith(HELPER_PREFIX)) return { ok: false, reason: `the sandbox setup failed (exit ${result.status ?? result.signal}): ${detail}` };
    return { ok: false, reason: `bwrap failed (exit ${result.status ?? result.signal})${detail ? `: ${detail}` : ""}; `
      + "check the AppArmor profile /etc/apparmor.d/bwrap (deploy/systemd/README.md)" };
  }
  const [made, ...failed] = line.slice("SANDBOX-PROBE:".length).trim().split(/\s+/).map(Number);
  if (made !== checks.length) return { ok: false, reason: `the sandbox probe made ${made} of ${checks.length} checks` };
  const reasons = failed.map(index => checks[index - 1]?.label ?? `probe check ${index} failed`);
  // Outside: the canaries are still visible, and the write inside reached the real config dir.
  const vanished = canaries.placed.filter(path => !present(path));
  if (vanished.length) reasons.push(`the sandbox canaries ${vanished.join(", ")} disappeared from the host`);
  if (!failed.includes(checks.findIndex(check => check.path === written) + 1) && !present(written)) {
    reasons.push(`a write to the Claude config directory ${layout.claudeHome} inside the sandbox did not reach the host`);
  }
  return reasons.length ? { ok: false, reason: reasons.join("; ") } : { ok: true };
}

/**
 * Prove the real sandbox with canaries only: the check first deletes the stale canaries of an earlier
 * run that was killed (removeStaleCanaries: names with CANARY_PREFIX only, older than 10 minutes, whose owner is gone), then creates a file with a random name in every
 * hidden directory, next to every hidden file (masked like it), in the system tmp dirs, the working
 * directory and the config dir, runs the sandbox around a probe that tests those canaries (by exit codes
 * only), the filtered environment and the worker's absence from /proc, and that a Unix socket in a canary
 * ask_master directory (<state dir>/ask/canary-<hex>, bound like a session's) accepts a connection inside, and
 * removes every canary again in a finally block, also when a step fails. It never opens or reads any other
 * path, and lists only the names in the canary directories (and in HOME, for ~/.claude.json*). Returns ok
 * or the reasons.
 */
export function selfCheck(paths: SandboxPaths, env: Record<string, string | undefined> = process.env, bun = process.execPath): SandboxCheck {
  let resolved: ReturnType<typeof resolveLayout>;
  try {
    resolved = resolveLayout(paths);
  } catch (error) {
    return { ok: false, reason: (error as Error).message };
  }
  const { layout } = resolved;
  removeStaleCanaries(canaryDirs(layout));
  removeStaleAskCanaries(join(dirname(layout.empty), "ask"));
  const canaries = new Canaries();
  let result: SandboxCheck;
  let left: string[] = [];
  try {
    result = probeSandbox(paths, resolved, env, canaries, bun);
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

/**
 * Before taking tickets: setpriv and bwrap exist, then the real sandbox passes selfCheck(). bun: what runs the sessions'
 * ask-relay (the worker's own bun); the check connects to its ask_master canary socket with it.
 */
export function preflight(paths: SandboxPaths, env: Record<string, string | undefined> = process.env, bun = process.execPath): SandboxCheck {
  const missing = bwrapMissing(paths.bwrap ?? DEFAULT_BWRAP, paths.setpriv ?? DEFAULT_SETPRIV);
  if (missing) return { ok: false, reason: missing };
  return selfCheck(paths, env, bun);
}

/** One line for the start log: paths only, never an environment value. */
export function describeSandbox(state: SandboxSwitch, paths?: SandboxPaths): string {
  if (!state.enabled) {
    return `Claude sandbox: off (${state.by === "flag" ? "--no-sandbox" : "TICKET_CLAUDE_SANDBOX=off"}); sessions see the whole home directory`;
  }
  const layout = paths ? sandboxLayout(paths) : undefined;
  return `Claude sandbox: bwrap${layout ? `, ${layout.maskedDirs.length + layout.maskedFiles.length} paths hidden, config dir ${layout.claudeHome}` : ""}`;
}
