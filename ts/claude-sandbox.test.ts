import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { chmodSync, chownSync, existsSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ASK_CANARY_PREFIX, CANARY_PREFIX, DEFAULT_BWRAP, DEFAULT_SETPRIV, EXIT_SANDBOX_UNAVAILABLE, PROC_TREE_MARKER, SESSION_GIT_CONFIG, STARTUP_DIRS, STARTUP_FILES, describeSandbox,
  askMountDir, ensureBashProfile, githubSshFiles, listeningUnixSockets, preflight, procStartTicks, removeStaleAskCanaries, removeStaleCanaries, STALE_CANARY_AGE_MS, sandboxArgs, sandboxEnabled, sandboxLayout, selfCheck, sessionEnvAllow, type SandboxPaths,
} from "./claude-sandbox";
import { checkSandboxSize } from "./claude-sandbox-mounts";
import { AskBridge } from "./ask-bridge";
import { ProcTree } from "./proc-tree";

// Fixtures live in the worktree, not /tmp: /tmp is an empty tmpfs inside the sandbox.
// A short root right in the checkout (.tsb-XXXXXX, removed after the run): a self-check binds an ask_master
// socket at <fake home>/.ticket-channel/ask/<canary dir>/s, and sun_path holds 107 bytes.
const fixture = mkdtempSync(join(import.meta.dir, "..", ".tsb-"));
afterAll(() => {
  // A test may leave a directory without permissions behind on a failure.
  for (const entry of readdirSync(fixture, { recursive: true }) as string[]) {
    try { if (lstatSync(join(fixture, entry)).isDirectory()) chmodSync(join(fixture, entry), 0o700); } catch { /* gone */ }
  }
  rmSync(fixture, { recursive: true, force: true });
});
/**
 * In a test whose self-check binds the ask_master canary socket under this home: fails that test only, with the
 * path, when the socket path would exceed sun_path's 107 bytes (a checkout too deep). Other tests bind no socket.
 */
function expectSocketFits(home: string) {
  const socket = join(home, ".ticket-channel", "ask", `${ASK_CANARY_PREFIX}xxxxxxxx`, "s");
  if (Buffer.byteLength(socket) > 107) throw new Error(`the checkout is too deep for this test: the socket path ${socket} exceeds 107 bytes`);
}

const HIDDEN_DIRS = [".claude", ".codex", ".gemini", ".ticket-channel", ".config/ticket-channel", ".config/rclone", ".gnupg",
  ".cache/claude", ".cache/claude-cli-nodejs", ".cache/antigravity", ".cache/rclone", "agy-staging", "staging"];
/** The hidden dirs masked even when they do not exist. */
const HIDDEN_EVEN_IF_MISSING = [".claude", ".codex", ".gemini", ".gnupg", ".config/ticket-channel"];
const HIDDEN_FILES = [".claude.json", ".claude.json.backup", ".google_authenticator", ".bash_history", ".viminfo"];
/** ~/.claude.json* backups the layout finds by name, after the listed files (sorted). */
const GLOB_FILES = [".claude.json.bak-x", ".claude.json.old"];
/** Read-only when present: the fixed list, then the startup files and dirs the fixture creates (in their list order). */
const READ_ONLY_DIRS = [".local", ".bun/bin", "ctc-runtime", ".config/ticket-test"];
const PRESENT_STARTUP_FILES = [".bashrc", ".bash_profile", ".profile", ".zshrc", ".gitconfig"];
const PRESENT_STARTUP_DIRS = [".config/systemd"];
const READ_ONLY = [...READ_ONLY_DIRS, ...PRESENT_STARTUP_FILES, ...PRESENT_STARTUP_DIRS];
const MISSING_STARTUP_FILES = STARTUP_FILES.filter(name => !PRESENT_STARTUP_FILES.includes(name));
const MISSING_STARTUP_DIRS = STARTUP_DIRS.filter(name => !PRESENT_STARTUP_DIRS.includes(name));
/** The directories above the protected and hidden paths of the fixture HOME (shallowest first, then by name). */
const PINS = [".bun", ".cache", ".config"];
const SECRET = "fixture-secret-value";
const PUSH_KEY = "fixture-push-key";
const OTHER_KEY = "fixture-other-key";
/** The fixture's ~/.ssh: the push key comes from the github.com Host block; every other file stays hidden. */
const SSH_CONFIG = `# fixture
Host tunnel
  HostName tunnel.invalid
  IdentityFile ~/.ssh/ticket_tunnel
Host github-ssh
  HostName github.com
  User git
  IdentityFile ~/.ssh/github_ed25519
  IdentitiesOnly yes
Host *
  IdentityFile ~/.ssh/id_rsa
`;
const SSH_KEPT = ["config", "known_hosts", "github_ed25519", "github_ed25519.pub"];
const SSH_HIDDEN = ["id_rsa", "id_rsa.pub", "ticket_tunnel", "ticket_tunnel.pub", "authorized_keys", "known_hosts_ticket"];

/** A fake HOME with every listed path holding a marker value, plus a project and the worker's config dir. */
function fakeHome(name: string, skip: string[] = []) {
  const home = join(fixture, name);
  for (const dir of HIDDEN_DIRS) if (!skip.includes(dir)) {
    mkdirSync(join(home, dir), { recursive: true });
    writeFileSync(join(home, dir, "secret"), SECRET);
  }
  for (const file of [...HIDDEN_FILES, ...GLOB_FILES]) if (!skip.includes(file)) {
    mkdirSync(join(home, file, ".."), { recursive: true });
    writeFileSync(join(home, file), SECRET);
  }
  for (const path of READ_ONLY) if (!skip.includes(path)) {
    mkdirSync(join(home, path, ".."), { recursive: true });
    if (PRESENT_STARTUP_FILES.includes(path)) writeFileSync(join(home, path), path === ".gitconfig" ? "[user]\n\tname = Fixture\n\temail = fixture@example.invalid\n" : "# fixture\n");
    else { mkdirSync(join(home, path), { recursive: true }); writeFileSync(join(home, path, "kept"), "kept\n"); }
  }
  if (!skip.includes(".ssh")) {
    mkdirSync(join(home, ".ssh"), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, ".ssh", "config"), SSH_CONFIG);
    writeFileSync(join(home, ".ssh", "known_hosts"), "fixture.invalid ssh-ed25519 AAAA\n");
    writeFileSync(join(home, ".ssh", "github_ed25519"), PUSH_KEY, { mode: 0o600 });
    writeFileSync(join(home, ".ssh", "github_ed25519.pub"), "ssh-ed25519 AAAA push\n");
    for (const file of SSH_HIDDEN) writeFileSync(join(home, ".ssh", file), OTHER_KEY, { mode: 0o600 });
  }
  if (!skip.includes(".config/ticket-test")) writeFileSync(join(home, ".config", "ticket-test", "database-url"), "postgres://fixture.invalid/t\n");
  const claudeHome = join(home, ".ticket-channel", "claude-worker-home");
  mkdirSync(claudeHome, { recursive: true });
  writeFileSync(join(home, ".ticket-channel", "actor.token"), SECRET);
  const cwd = join(home, "project");
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, "README"), "project\n");
  const paths: SandboxPaths = { home, claudeHome, stateDir: join(home, ".ticket-channel"), tokenFile: join(home, ".ticket-channel", "actor.token"), cwd };
  return { home, claudeHome, cwd, paths };
}

function systemPrefix(bwrap: string, home: string) {
  const prefix = [DEFAULT_SETPRIV, "--pdeathsig", "KILL", "--", bwrap, "--die-with-parent", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try",
    "--bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp"];
  if (existsSync("/var/tmp")) prefix.push("--tmpfs", "/var/tmp");
  prefix.push("--tmpfs", "/dev/shm");
  if (existsSync("/run/user")) prefix.push("--tmpfs", "/run/user");
  if (existsSync("/run/lxd-installer.socket")) prefix.push("--ro-bind", emptyFile(home), "/run/lxd-installer.socket");
  return prefix;
}

// Rule: tests prove visibility only with files in the fake HOME or canaries they create themselves;
// they never open, stat or list a real secret. These helpers look at the fake HOME and at the exact
// canary paths a self-check run passed to bwrap.

/** The mask source of a fake HOME: the empty file in its state dir (~/.ticket-channel). */
const emptyFile = (home: string) => join(home, ".ticket-channel", "sandbox-empty");

/** A fake bwrap that writes its argv to log, then runs `then` (a shell line). */
function fakeBwrap(name: string, then: string) {
  const path = join(fixture, `${name}-bwrap`);
  const log = join(fixture, `${name}-bwrap.argv`);
  writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\n${then}\n`, { mode: 0o755 });
  return { path, argv: () => readFileSync(log, "utf8").split("\n").filter(Boolean) };
}
/** Run the rest of the argv after "--" without any sandbox: every mask fails. */
const PASS_THROUGH = 'while [ "$1" != "--" ]; do shift; done; shift; exec "$@"';

/** The canary paths in an argv: the bwrap mask arguments and the probe's "kind:path" checks. */
function canaryPaths(argv: string[]): string[] {
  const paths = argv.filter(arg => arg.includes(CANARY_PREFIX)).map(arg => arg.startsWith("/") ? arg : arg.slice(arg.indexOf(":") + 1));
  return [...new Set(paths)];
}

/** Every entry under the fake HOME (and the fixture's extra dirs) whose name is a canary's. */
function canariesUnder(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[]).filter(entry => entry.split("/").pop()!.startsWith(CANARY_PREFIX));
}

/** A repo under dir/name cloned from a bare "github" remote, with a worktree beside it (its .git is a pointer file). */
function gitFixture(dir: string, name = "repo") {
  const git = (cwd: string, ...args: string[]) => {
    const run = spawnSync("git", args, { cwd, encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" } });
    if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
    return run.stdout.trim();
  };
  const remote = join(dir, `${name}-remote.git`);
  const repo = join(dir, name);
  git(dir, "init", "-q", "--bare", "-b", "main", remote);
  git(dir, "init", "-q", "-b", "main", repo);
  writeFileSync(join(repo, "file"), "one\n");
  git(repo, "add", "file");
  git(repo, "commit", "-q", "-m", "one");
  git(repo, "remote", "add", "github", remote);
  git(repo, "push", "-q", "github", "main");
  git(repo, "fetch", "-q", "github");
  const worktree = join(dir, `wt-${name}`);
  git(repo, "worktree", "add", "-q", "-b", "existing", worktree, "github/main");
  return { git, remote, repo, worktree, gitDir: join(repo, ".git") };
}

describe("sandboxArgs", () => {
  test("builds the argv in order: namespaces, pins, masks, config dir, ~/.ssh, read-only paths, placeholders, chdir", () => {
    const { home, claudeHome, cwd, paths } = fakeHome("order");
    const extra = join(fixture, "order-extra");
    mkdirSync(extra);
    const args = sandboxArgs({ ...paths, hide: [extra, join(fixture, "order-missing")], bwrap: "/opt/bwrap" });
    expect(args).toEqual([
      ...systemPrefix("/opt/bwrap", home),
      ...PINS.flatMap(dir => ["--bind", join(home, dir), join(home, dir)]),
      ...HIDDEN_DIRS.flatMap(dir => ["--tmpfs", join(home, dir)]), "--tmpfs", extra,
      "--perms", "0700", "--tmpfs", join(home, ".ssh"),
      ...[...HIDDEN_FILES, ...GLOB_FILES].flatMap(file => ["--ro-bind", emptyFile(home), join(home, file)]),
      "--bind", claudeHome, claudeHome,
      ...SSH_KEPT.flatMap(file => ["--ro-bind", join(home, ".ssh", file), join(home, ".ssh", file)]),
      "--remount-ro", join(home, ".ssh"),
      ...READ_ONLY.flatMap(path => ["--ro-bind", join(home, path), join(home, path)]),
      ...MISSING_STARTUP_FILES.flatMap(file => ["--ro-bind", emptyFile(home), join(home, file)]),
      ...MISSING_STARTUP_DIRS.flatMap(dir => ["--tmpfs", join(home, dir), "--remount-ro", join(home, dir)]),
      "--chdir", cwd, "--",
    ]);
    expect(args).toContain("--unshare-pid");
    expect(args).toContain("--die-with-parent");
    expect(args.slice(args.indexOf("--proc"), args.indexOf("--proc") + 2)).toEqual(["--proc", "/proc"]);
  });

  test("masks the other agents' config dirs even when they are missing; other missing masks and hide paths are skipped", () => {
    const skip = [".codex", ".gemini", ".gnupg", ".config/ticket-channel", ".viminfo", ".zshrc", "ctc-runtime", "staging", ".cache/rclone"];
    const { home, paths } = fakeHome("missing", skip);
    const args = sandboxArgs({ ...paths, hide: [join(home, "not-there")] });
    for (const path of [".codex", ".gemini", ".gnupg", ".config/ticket-channel"]) {
      expect(args.join("\n")).toContain(`--tmpfs\n${join(home, path)}\n`);
    }
    for (const path of [".viminfo", "ctc-runtime", "staging", ".cache/rclone", "not-there"]) expect(args).not.toContain(join(home, path));
    // A missing startup file is a read-only placeholder instead.
    expect(args.join("\n")).toContain(`--ro-bind\n${emptyFile(home)}\n${join(home, ".zshrc")}\n`);
    expect(args).toContain(join(home, ".claude"));
    expect(args).toContain(join(home, ".bashrc"));
  });

  test("masks every ~/.claude.json* found at call time, and nothing else by that rule", () => {
    const { home, paths } = fakeHome("glob");
    writeFileSync(join(home, ".claude.json.bak-20261204"), SECRET);
    mkdirSync(join(home, ".claude.json.d"));
    for (const name of ["claude.json.bak", ".claude.js", "x.claude.json"]) writeFileSync(join(home, name), "not matched\n");
    const layout = sandboxLayout(paths);
    const matched = [".claude.json", ".claude.json.backup", ".claude.json.bak-20261204", ".claude.json.bak-x", ".claude.json.old"];
    for (const name of matched) expect(layout.maskedFiles).toContain(join(home, name));
    expect(layout.maskedDirs).toContain(join(home, ".claude.json.d"));
    for (const name of ["claude.json.bak", ".claude.js", "x.claude.json"]) {
      expect(layout.maskedFiles).not.toContain(join(home, name));
      expect(sandboxArgs(paths)).not.toContain(join(home, name));
    }
    const args = sandboxArgs(paths).join("\n");
    for (const name of matched) expect(args).toContain(`--ro-bind\n${emptyFile(home)}\n${join(home, name)}\n`);
    // A file created later is masked by the next call: the glob runs at sandboxArgs time.
    writeFileSync(join(home, ".claude.json.later"), SECRET);
    expect(sandboxArgs(paths).join("\n")).toContain(`--ro-bind\n${emptyFile(home)}\n${join(home, ".claude.json.later")}\n`);
    // No backups (and no ~/.claude.json): nothing is mounted for them.
    const bare = fakeHome("glob-none", [".claude.json", ".claude.json.backup", ...GLOB_FILES]);
    expect(sandboxArgs(bare.paths).filter(arg => arg.includes(".claude.json"))).toEqual([]);
  });

  test("~/.ssh is a read-only tmpfs holding only config, known_hosts and the github.com key pair", () => {
    const { home, paths } = fakeHome("ssh");
    const layout = sandboxLayout(paths);
    expect(layout.maskedDirs).toContain(join(home, ".ssh"));
    expect(layout.ssh.kept).toEqual(SSH_KEPT.map(file => ({ source: join(home, ".ssh", file), path: join(home, ".ssh", file) })));
    const args = sandboxArgs(paths);
    for (const file of SSH_HIDDEN) expect(args).not.toContain(join(home, ".ssh", file));
    expect(args.indexOf("--remount-ro")).toBeGreaterThan(args.lastIndexOf(join(home, ".ssh", "github_ed25519.pub")));
    // A key linked out of ~/.ssh is bound from its real path onto the configured one.
    const keys = join(fixture, "ssh-keys");
    mkdirSync(keys);
    writeFileSync(join(keys, "github_ed25519"), PUSH_KEY);
    rmSync(join(home, ".ssh", "github_ed25519"));
    symlinkSync(join(keys, "github_ed25519"), join(home, ".ssh", "github_ed25519"));
    expect(sandboxArgs(paths).join(" ")).toContain(`--ro-bind ${join(keys, "github_ed25519")} ${join(home, ".ssh", "github_ed25519")}`);
    // No ~/.ssh at all: still an empty read-only tmpfs, so a session cannot create one on the host.
    const none = fakeHome("ssh-none", [".ssh"]);
    const bare = sandboxArgs(none.paths).join("\n");
    expect(bare).toContain(`--perms\n0700\n--tmpfs\n${join(none.home, ".ssh")}\n`);
    expect(bare).toContain(`--remount-ro\n${join(none.home, ".ssh")}\n`);
  });

  test("githubSshFiles finds the github.com IdentityFile and UserKnownHostsFile, and nothing from other blocks", () => {
    const home = "/home/u";
    expect(githubSshFiles(SSH_CONFIG, home)).toEqual({ identities: ["/home/u/.ssh/github_ed25519"], knownHosts: [] });
    const text = `IdentityFile ~/.ssh/global
Host other github.example
  IdentityFile ~/.ssh/other
host GitHub.com
  identityfile="%d/.ssh/gh one"
  IdentityFile relative/key
  IdentityFile ~/.ssh/%r-key
  UserKnownHostsFile ~/.ssh/known_hosts_github /etc/ssh/gh_known
Match host github.com
  IdentityFile ~/.ssh/matched
Host alias
  HostName "github.com"
  IdentityFile /keys/alias_ed25519
`;
    expect(githubSshFiles(text, home)).toEqual({
      identities: ["/home/u/.ssh/gh one", "/keys/alias_ed25519"],
      knownHosts: ["/home/u/.ssh/known_hosts_github", "/etc/ssh/gh_known"],
    });
    expect(githubSshFiles("Host *\n  IdentityFile ~/.ssh/id_rsa\n", home)).toEqual({ identities: [], knownHosts: [] });
  });

  test("masks a token file outside the masked dirs, but not one already inside them", () => {
    const { home, paths } = fakeHome("token");
    const outside = join(home, "keys", "actor.token");
    mkdirSync(join(home, "keys"));
    writeFileSync(outside, SECRET);
    const args = sandboxArgs({ ...paths, tokenFile: outside });
    expect(args.join(" ")).toContain(`--ro-bind ${emptyFile(home)} ${outside}`);
    expect(sandboxArgs(paths)).not.toContain(paths.tokenFile);
  });

  test("uses real paths for extra masks, and re-applies a mask that lies below a read-only path", () => {
    const { home, paths } = fakeHome("nested");
    const real = join(fixture, "nested-extra-real");
    mkdirSync(real);
    symlinkSync(real, join(fixture, "nested-extra-link"));
    const secret = join(home, ".local", "share", "secret-dir");
    mkdirSync(secret, { recursive: true });
    const args = sandboxArgs({ ...paths, hide: [secret, join(fixture, "nested-extra-link")] });
    expect(args.join(" ")).toContain(`--tmpfs ${real}`);
    const bind = args.lastIndexOf(join(home, ".local"));
    expect(args.slice(bind + 1, bind + 3)).toEqual(["--tmpfs", secret]);
  });

  test("refuses a protected path reached through a symbolic link: a link cannot be pinned, so a session could replace it", () => {
    for (const [name, linked] of [[".claude", ".claude"], [".config", ".config/ticket-channel"], [".bashrc", ".bashrc"], [".local", ".local"]] as const) {
      const { home, paths } = fakeHome(`link-${name.slice(1)}`);
      const real = join(fixture, `link-${name.slice(1)}-real`);
      fs.renameSync(join(home, name), real);
      symlinkSync(real, join(home, name));
      expect(() => sandboxLayout(paths)).toThrow(`The sandbox cannot protect ${join(home, linked)}: ${join(home, name)} is a symbolic link`);
    }
    const { home, paths } = fakeHome("link-git");
    const { gitDir } = gitFixture(home);
    fs.renameSync(gitDir, join(home, "real-git"));
    symlinkSync(join(home, "real-git"), gitDir);
    expect(() => sandboxLayout(paths)).toThrow(`The sandbox cannot protect the git dir ${gitDir}: it is a symbolic link`);
  });

  test("startup files are read-only; a missing one is a read-only empty placeholder, a missing startup dir an empty read-only tmpfs", () => {
    const { home, paths } = fakeHome("startup");
    const layout = sandboxLayout(paths);
    for (const name of PRESENT_STARTUP_FILES) expect(layout.readOnly).toContain(join(home, name));
    expect(layout.placeholderFiles).toEqual(MISSING_STARTUP_FILES.map(name => join(home, name)));
    expect(layout.placeholderDirs).toEqual(MISSING_STARTUP_DIRS.map(name => join(home, name)));
    expect(layout.readOnly).toContain(join(home, ".config", "systemd"));
    for (const name of [".bash_login", ".bash_logout", ".zprofile", ".pam_environment", ".xprofile", ".config/.bunfig.toml", ".npmrc"]) {
      expect(sandboxArgs(paths).join("\n")).toContain(`--ro-bind\n${emptyFile(home)}\n${join(home, name)}\n`);
    }
    for (const name of [".config/environment.d", ".config/autostart", ".config/git"]) {
      expect(sandboxArgs(paths).join("\n")).toContain(`--tmpfs\n${join(home, name)}\n--remount-ro\n${join(home, name)}\n`);
    }
    // A startup dir that exists is bound read-only as it is.
    mkdirSync(join(home, ".config", "environment.d"));
    expect(sandboxLayout(paths).readOnly).toContain(join(home, ".config", "environment.d"));
  });

  test("refuses a missing ~/.bash_profile while bash would read ~/.bash_login or ~/.profile: its placeholder would hide them", () => {
    const { home, paths } = fakeHome("bash-chain");
    rmSync(join(home, ".bash_profile"));
    expect(() => sandboxLayout(paths)).toThrow(`${join(home, ".bash_profile")} does not exist: the sandbox would leave an empty read-only `
      + `placeholder there, which hides ${join(home, ".profile")} from bash login shells. Create ${join(home, ".bash_profile")} first, `
      + `for example with the line ". ~/.profile"`);
    writeFileSync(join(home, ".bash_login"), "# fixture\n");
    expect(() => sandboxLayout(paths)).toThrow(`which hides ${join(home, ".bash_login")} from bash login shells`);
    // None of the three: placeholders for all of them change nothing for bash.
    rmSync(join(home, ".bash_login"));
    rmSync(join(home, ".profile"));
    expect(sandboxLayout(paths).placeholderFiles).toEqual(expect.arrayContaining([".bash_profile", ".bash_login", ".profile"].map(name => join(home, name))));
  });

  test("ensureBashProfile: a fresh Ubuntu home gets a ~/.bash_profile that loads what bash loaded before; nothing existing is touched", () => {
    const { home, paths } = fakeHome("bash-create");
    const target = join(home, ".bash_profile");
    // The fixture has one: kept as it is.
    const before = readFileSync(target, "utf8");
    expect(ensureBashProfile(home)).toBeUndefined();
    expect(readFileSync(target, "utf8")).toBe(before);

    const login = () => spawnSync("bash", ["--login", "-c", 'printf %s "$FROM"'], { env: { HOME: home, PATH: process.env.PATH }, encoding: "utf8" }).stdout;
    writeFileSync(join(home, ".profile"), "FROM=profile\n");
    rmSync(target);
    expect(login()).toBe("profile");
    expect(ensureBashProfile(home)).toBe(target);
    expect(login()).toBe("profile");
    expect(lstatSync(target).mode & 0o600).toBe(0o600);
    expect(lstatSync(target).nlink).toBe(1); // no second name: a session could write through it
    expect(sandboxLayout(paths).readOnly).toContain(target);

    // ~/.bash_login comes before ~/.profile.
    rmSync(target);
    writeFileSync(join(home, ".bash_login"), "FROM=login\n");
    expect(ensureBashProfile(home)).toBe(target);
    expect(login()).toBe("login");

    // Neither exists: nothing to load, nothing created. A dangling link is no missing file.
    for (const name of [".bash_profile", ".bash_login", ".profile"]) rmSync(join(home, name));
    expect(ensureBashProfile(home)).toBeUndefined();
    expect(existsSync(target)).toBe(false);
    writeFileSync(join(home, ".profile"), "FROM=profile\n");
    symlinkSync(join(home, "elsewhere"), target);
    expect(ensureBashProfile(home)).toBeUndefined();
    expect(existsSync(join(home, "elsewhere"))).toBe(false);
  });

  test("ensureBashProfile: a ~/.profile that sources ~/.bash_profile back does not loop", () => {
    const { home } = fakeHome("bash-loop");
    rmSync(join(home, ".bash_profile"));
    writeFileSync(join(home, ".profile"), "FROM=profile\nCOUNT=x$COUNT\n[ -f ~/.bash_profile ] && . ~/.bash_profile\n");
    expect(ensureBashProfile(home)).toBeDefined();
    const login = spawnSync("bash", ["--login", "-c", 'printf "%s %s" "$FROM" "$COUNT"; bash --login -c "printf \' %s\' \\$FROM"'],
      { env: { HOME: home, PATH: process.env.PATH }, encoding: "utf8", timeout: 10000 });
    // Loaded once, and a login shell started inside this one loads it again.
    expect({ status: login.status, stdout: login.stdout }).toEqual({ status: 0, stdout: "profile x profile" });
  });

  test("ensureBashProfile: a write that fails half way leaves no ~/.bash_profile and no temporary file", () => {
    const { home } = fakeHome("bash-full-disk");
    rmSync(join(home, ".bash_profile"));
    const before = readdirSync(home).sort();
    const open = fs.openSync, close = fs.closeSync;
    const full = spyOn(fs, "writeFileSync").mockImplementationOnce((path: any) => {
      close(open(path, "wx"));
      throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    });
    try { expect(() => ensureBashProfile(home)).toThrow(`The sandbox cannot create ${join(home, ".bash_profile")}: ENOSPC`); }
    finally { full.mockRestore(); }
    expect(readdirSync(home).sort()).toEqual(before);
    // The next start tries again.
    expect(ensureBashProfile(home)).toBe(join(home, ".bash_profile"));
    expect(readdirSync(home).sort()).toEqual([...before, ".bash_profile"].sort());
  });

  test.skipIf(process.getuid?.() === 0)("an unreadable ~/.bash_profile fails closed like a missing one: bash skips it, and the ~/.bash_login placeholder would hide ~/.profile", () => {
    const { home, paths } = fakeHome("bash-unreadable");
    chmodSync(join(home, ".bash_profile"), 0o000);
    expect(() => sandboxLayout(paths)).toThrow(`${join(home, ".bash_profile")} is not readable, so bash login shells skip it; the sandbox would leave `
      + `an empty read-only placeholder at ${join(home, ".bash_login")}, which hides ${join(home, ".profile")} from bash login shells`);
    // A readable ~/.bash_login is what bash reads, inside the sandbox as outside.
    writeFileSync(join(home, ".bash_login"), "# fixture\n");
    expect(sandboxLayout(paths).readOnly).toEqual(expect.arrayContaining([".bash_profile", ".bash_login", ".profile"].map(name => join(home, name))));
    // Readable again: bash reads ~/.bash_profile and nothing behind it matters.
    rmSync(join(home, ".bash_login"));
    chmodSync(join(home, ".bash_profile"), 0o600);
    expect(sandboxLayout(paths).placeholderFiles).toContain(join(home, ".bash_login"));
  });

  test("pins every directory above a protected or hidden path; a missing one is an empty tmpfs", () => {
    const { home, paths } = fakeHome("pins");
    const layout = sandboxLayout(paths);
    expect(layout.pins).toEqual(PINS.map(dir => join(home, dir)));
    // A missing ~/.config: an empty tmpfs, before the masks and placeholders below it.
    const bare = fakeHome("pins-bare", [".config/ticket-channel", ".config/rclone", ".config/systemd", ".config/ticket-test"]);
    rmSync(join(bare.home, ".config"), { recursive: true, force: true });
    const args = sandboxArgs(bare.paths);
    const config = join(bare.home, ".config");
    expect(args[args.indexOf(config) - 1]).toBe("--tmpfs");
    expect(args.indexOf(config)).toBeLessThan(args.indexOf(join(bare.home, ".config", "environment.d")));
    expect(args).not.toContain("--dir");
  });

  test("protects every repo's hooks, info, config and config.worktree, its worktrees' commondir and the worktrees' .git files", () => {
    const { home, cwd, paths } = fakeHome("git");
    const { gitDir, worktree } = gitFixture(home);
    // A repo directly below the working directory as well, with its own config.worktree.
    const inner = gitFixture(cwd, "inner");
    writeFileSync(join(inner.gitDir, "config.worktree"), "");
    rmSync(join(inner.gitDir, "info"), { recursive: true, force: true });
    const layout = sandboxLayout(paths);
    expect(layout.readOnly).toEqual(expect.arrayContaining([
      join(gitDir, "hooks"), join(gitDir, "info"), join(gitDir, "config"), join(gitDir, "worktrees", "wt-repo", "commondir"),
      join(worktree, ".git"),
      join(inner.gitDir, "hooks"), join(inner.gitDir, "config"), join(inner.gitDir, "config.worktree"),
      join(inner.gitDir, "worktrees", "wt-inner", "commondir"), join(inner.worktree, ".git"),
    ]));
    expect(layout.placeholderFiles).toEqual(expect.arrayContaining([join(gitDir, "config.worktree")]));
    expect(layout.placeholderDirs).toEqual(expect.arrayContaining([join(inner.gitDir, "info")]));
    // The repo, its git dir and the worktree admin dirs are pinned, so none of them can be moved aside.
    expect(layout.pins).toEqual(expect.arrayContaining([join(home, "repo"), gitDir, join(gitDir, "worktrees"), join(gitDir, "worktrees", "wt-repo"),
      worktree, cwd, join(cwd, "inner"), inner.gitDir]));
    // The bare remote is no working repo: its hooks run on the host only when someone pushes there.
    expect(layout.readOnly.some(path => path.startsWith(join(home, "repo-remote.git")))).toBe(false);
  });

  test("a lookup error fails closed: no mask, read-only path or name list is silently dropped", () => {
    const { home, paths } = fakeHome("lookup");
    const locked = join(home, "locked");
    mkdirSync(join(locked, "inside"), { recursive: true });
    chmodSync(locked, 0o000);
    try {
      expect(() => sandboxLayout({ ...paths, hide: [join(locked, "inside")] })).toThrow(`The sandbox cannot resolve ${join(locked, "inside")}: EACCES`);
    } finally { chmodSync(locked, 0o700); }
    // ~/.config cannot be searched: its masks and read-only paths cannot be looked up.
    chmodSync(join(home, ".config"), 0o600);
    try {
      expect(() => sandboxLayout(paths)).toThrow(/^The sandbox cannot (look up|resolve) .*\.config\/.*: EACCES$/);
    } finally { chmodSync(join(home, ".config"), 0o700); }
    // HOME cannot be listed: the ~/.claude.json* masks would be lost.
    chmodSync(home, 0o300);
    try {
      expect(() => sandboxLayout(paths)).toThrow(`The sandbox cannot list the names in ${home}: EACCES`);
    } finally { chmodSync(home, 0o700); }
  });

  test("the empty mask file lives in the state dir: created read-only, replaced when it is not an empty file", () => {
    const { home, paths } = fakeHome("empty");
    expect(sandboxLayout(paths).empty).toBe(emptyFile(home));
    expect(lstatSync(emptyFile(home)).mode & 0o777).toBe(0o444);
    rmSync(emptyFile(home));
    writeFileSync(emptyFile(home), "not empty");
    sandboxLayout(paths);
    expect(lstatSync(emptyFile(home)).size).toBe(0);
    rmSync(emptyFile(home));
    symlinkSync(join(home, ".bashrc"), emptyFile(home));
    sandboxLayout(paths);
    expect(lstatSync(emptyFile(home)).isFile()).toBe(true);
    expect(readFileSync(join(home, ".bashrc"), "utf8")).toBe("# fixture\n");
    expect(() => sandboxLayout({ ...paths, stateDir: join(home, "no-state") })).toThrow(`The state directory ${join(home, "no-state")} does not exist`);
  });

  test("looks paths up with lstat only: no stat or existsSync, which follow links", () => {
    const { paths } = fakeHome("lstat");
    const stat = spyOn(fs, "statSync");
    const exists = spyOn(fs, "existsSync");
    try {
      sandboxArgs(paths);
      const fake = fakeBwrap("lstat", "exit 1");
      selfCheck({ ...paths, bwrap: fake.path });
      expect(stat).not.toHaveBeenCalled();
      expect(exists).not.toHaveBeenCalled();
    } finally {
      stat.mockRestore();
      exists.mockRestore();
    }
  });

  test("rejects a working directory inside a hidden path", () => {
    const { home, paths } = fakeHome("reject-cwd");
    expect(() => sandboxArgs({ ...paths, cwd: join(home, ".codex") })).toThrow(/working directory .* lies inside the hidden path/);
    const hidden = join(home, "project", "private");
    mkdirSync(hidden);
    expect(() => sandboxArgs({ ...paths, cwd: hidden, hide: [join(home, "project")] })).toThrow(/inside the hidden path/);
    expect(() => sandboxArgs({ ...paths, cwd: join(home, "nowhere") })).toThrow(/does not exist/);
    // /tmp (and the other system tmp dirs) is an empty tmpfs inside: a project there would vanish.
    const inTmp = mkdtempSync(join(tmpdir(), "ticket-sandbox-cwd-"));
    try {
      expect(() => sandboxArgs({ ...paths, cwd: inTmp })).toThrow(/working directory .* lies inside \/tmp, which is empty inside the sandbox/);
    } finally { rmSync(inTmp, { recursive: true, force: true }); }
  });

  test("rejects a config dir inside a hidden path other than the state dir, or holding one", () => {
    const { home, paths } = fakeHome("reject-config");
    const inClaude = join(home, ".claude", "worker");
    mkdirSync(inClaude);
    expect(() => sandboxArgs({ ...paths, claudeHome: inClaude })).toThrow(/Claude config directory .* inside the hidden path/);
    expect(() => sandboxArgs({ ...paths, claudeHome: join(home, ".ticket-channel") })).toThrow(/inside the hidden path/);
    expect(() => sandboxArgs({ ...paths, claudeHome: home })).toThrow(/contains the hidden path|home directory/);
    const token = join(paths.claudeHome, "actor.token");
    writeFileSync(token, SECRET);
    expect(() => sandboxArgs({ ...paths, tokenFile: token })).toThrow(/token file .* inside the Claude config directory/);
    expect(() => sandboxArgs({ ...paths, hide: ["relative/path"] })).toThrow(/absolute/);
    expect(() => sandboxArgs({ ...paths, hide: [home] })).toThrow(/home directory/);
  });

  test("ask_master: the session's ask dir is bound read-only at /run/user/<uid>/ticket-ask, last, after the /run/user tmpfs", () => {
    const { home, paths } = fakeHome("ask-bind");
    const stateDir = join(home, ".ticket-channel");
    const askDir = join(stateDir, "ask", "0123456789abcdef");
    mkdirSync(askDir, { recursive: true, mode: 0o700 });
    const target = `/run/user/${process.getuid!()}/ticket-ask`;
    expect(askMountDir()).toBe(target);
    const args = sandboxArgs({ ...paths, askDir });
    const bind = args.indexOf(askDir);
    expect(args.slice(bind - 1, bind + 2)).toEqual(["--ro-bind", askDir, target]);
    expect(args.slice(bind + 2)).toEqual(["--chdir", paths.cwd, "--"]);
    if (existsSync("/run/user")) expect(args.indexOf("/run/user")).toBeLessThan(bind);
    // The state dir (and so every other session's ask dir) stays masked.
    expect(args.join("\n")).toContain(`--tmpfs\n${stateDir}\n`);
    // Without an ask dir: no bind.
    expect(sandboxArgs(paths)).not.toContain(target);
    // Refused: outside the state dir, the state dir itself, missing, a file, or reached through a link.
    const outside = join(home, "project", "ask-outside");
    mkdirSync(outside);
    expect(() => sandboxArgs({ ...paths, askDir: outside })).toThrow(/does not lie inside the state directory/);
    expect(() => sandboxArgs({ ...paths, askDir: stateDir })).toThrow(/does not lie inside the state directory/);
    expect(() => sandboxArgs({ ...paths, askDir: join(stateDir, "ask", "missing") })).toThrow(/is not a directory/);
    writeFileSync(join(stateDir, "ask", "file"), "");
    expect(() => sandboxArgs({ ...paths, askDir: join(stateDir, "ask", "file") })).toThrow(/is not a directory/);
    symlinkSync(outside, join(stateDir, "ask", "link"));
    expect(() => sandboxArgs({ ...paths, askDir: join(stateDir, "ask", "link") })).toThrow(/symbolic link/);
    expect(() => sandboxArgs({ ...paths, askDir: "relative/ask" })).toThrow(/must be absolute/);
  });

  test("the custom state dir is masked and may hold the config dir", () => {
    const { home, paths } = fakeHome("state-dir");
    const stateDir = join(fixture, "state-dir-custom");
    const claudeHome = join(stateDir, "claude-worker-home");
    mkdirSync(claudeHome, { recursive: true });
    const layout = sandboxLayout({ ...paths, stateDir, claudeHome });
    expect(layout.maskedDirs).toContain(stateDir);
    expect(layout.maskedDirs.indexOf(stateDir)).toBe(layout.maskedDirs.indexOf(join(home, ".ticket-channel")) + 1);
    expect(layout.claudeHome).toBe(claudeHome);
  });
});

describe("the size of the sandbox", () => {
  test("2,000 repositories and worktrees in the working directory leave the bwrap arguments far below its limit of 9000", () => {
    const { cwd, paths } = fakeHome("many");
    const few = sandboxArgs(paths).length;
    // 1,000 clones, one of them with 1,000 linked worktrees: only the names and kinds of the files matter here.
    for (let i = 0; i < 1000; i++) {
      const git = join(cwd, `clone-${i}`, ".git");
      mkdirSync(join(git, "hooks"), { recursive: true });
      mkdirSync(join(git, "info"));
      writeFileSync(join(git, "config"), "");
      const admin = join(cwd, "clone-0", ".git", "worktrees", `wt-${i}`);
      mkdirSync(admin, { recursive: true });
      writeFileSync(join(admin, "commondir"), "../..\n");
      mkdirSync(join(cwd, `wt-${i}`));
      writeFileSync(join(cwd, `wt-${i}`, ".git"), `gitdir: ${admin}\n`);
    }
    const layout = sandboxLayout(paths);
    expect(layout.readOnly.filter(path => path.startsWith(cwd)).length).toBe(1000 * 3 + 1000 * 2);
    expect(sandboxArgs(paths).length).toBeLessThan(few + 50);
    expect(few).toBeLessThan(500);
  });

  test("a sandbox that cannot fit is refused with the number, the limit and the directory", () => {
    const busiest = { dir: "/w", repositories: 9123 };
    const advice = ": /w holds 9123 git repositories and worktrees; move old ones out of it";
    expect(() => checkSandboxSize(Array(8000).fill("x"), 50_000, busiest)).not.toThrow();
    expect(() => checkSandboxSize(Array(8001).fill("x"), 1, busiest)).toThrow(`The sandbox would need 8001 bwrap arguments (the limit is 8000)${advice}`);
    expect(() => checkSandboxSize(["x"], 50_001, busiest)).toThrow(`The sandbox would need 50001 mounts for git repositories (the limit is 50000)${advice}`);
    expect(() => checkSandboxSize(["é".repeat(500_000)], 1, busiest)).toThrow(`The sandbox would need 1000001 bytes of arguments (the limit is 1000000)${advice}`);
  });
});

describe("sessionEnvAllow", () => {
  test("keeps the allow-list, sets the session values and drops everything else", () => {
    const tree = new ProcTree(() => {}, "fixture-tag");
    const env = tree.env({
      PATH: "/usr/bin", HOME: "/home/u", USER: "u", LOGNAME: "u", SHELL: "/bin/bash", LANG: "C.UTF-8", LC_ALL: "C", TZ: "UTC", TERM: "xterm",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-fixture", ANTHROPIC_BASE_URL: "https://api.invalid", HTTPS_PROXY: "http://proxy.invalid:3128",
      no_proxy: "localhost", NODE_EXTRA_CA_CERTS: "/etc/ca.pem",
      TICKET_ACTOR: "a", TICKET_TOKEN_FILE: "/t", TICKET_BROKER: "http://b", CLAUDECODE: "1", SSH_AUTH_SOCK: "/run/ssh",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus", XDG_RUNTIME_DIR: "/run/user/1000", INVOCATION_ID: "abc",
      FOO_TOKEN: "x", GITHUB_TOKEN: "x", OPENAI_API_KEY: "x", AWS_SECRET_ACCESS_KEY: "x", CLAUDE_CONFIG_DIR: "/home/u/.claude",
      TMPDIR: "/var/x", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/x", GIT_DIR: "/x", UNSET: undefined,
    });
    expect(sessionEnvAllow(env, "/state/claude-worker-home")).toEqual({
      PATH: "/usr/bin", HOME: "/home/u", USER: "u", LOGNAME: "u", SHELL: "/bin/bash", LANG: "C.UTF-8", LC_ALL: "C", TZ: "UTC", TERM: "xterm",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-fixture", ANTHROPIC_BASE_URL: "https://api.invalid", HTTPS_PROXY: "http://proxy.invalid:3128",
      no_proxy: "localhost", NODE_EXTRA_CA_CERTS: "/etc/ca.pem", [PROC_TREE_MARKER]: "fixture-tag",
      CLAUDE_CONFIG_DIR: "/state/claude-worker-home", TMPDIR: "/tmp", DISABLE_AUTOUPDATER: "1",
      // The repos' config is read-only: git must not try to record an upstream there.
      GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "branch.autoSetupMerge", GIT_CONFIG_VALUE_0: "false",
      GIT_CONFIG_KEY_1: "push.autoSetupRemote", GIT_CONFIG_VALUE_1: "false",
    });
    expect(SESSION_GIT_CONFIG).toEqual([["branch.autoSetupMerge", "false"], ["push.autoSetupRemote", "false"]]);
    expect(sessionEnvAllow({ ANTHROPIC_API_KEY: "key-fixture" }, "/c").ANTHROPIC_API_KEY).toBe("key-fixture");
  });
});

describe("sandboxEnabled", () => {
  test("on by default; off with --no-sandbox or TICKET_CLAUDE_SANDBOX=off, naming the switch; other values refused", () => {
    expect(sandboxEnabled({}, {})).toEqual({ enabled: true });
    expect(sandboxEnabled({}, { TICKET_CLAUDE_SANDBOX: " on " })).toEqual({ enabled: true });
    expect(sandboxEnabled({}, { TICKET_CLAUDE_SANDBOX: "off" })).toEqual({ enabled: false, by: "env" });
    expect(sandboxEnabled({ "no-sandbox": true }, { TICKET_CLAUDE_SANDBOX: "on" })).toEqual({ enabled: false, by: "flag" });
    expect(sandboxEnabled({ "no-sandbox": true }, { TICKET_CLAUDE_SANDBOX: "off" })).toEqual({ enabled: false, by: "flag" });
    expect(() => sandboxEnabled({}, { TICKET_CLAUDE_SANDBOX: "maybe-secret" })).toThrow("TICKET_CLAUDE_SANDBOX must be on or off");
    expect(EXIT_SANDBOX_UNAVAILABLE).toBe(5);
  });

  test("describeSandbox names the switch that turned the sandbox off", () => {
    expect(describeSandbox({ enabled: false, by: "flag" })).toBe("Claude sandbox: off (--no-sandbox); sessions see the whole home directory");
    expect(describeSandbox({ enabled: false, by: "env" })).toBe("Claude sandbox: off (TICKET_CLAUDE_SANDBOX=off); sessions see the whole home directory");
    expect(describeSandbox({ enabled: true })).toBe("Claude sandbox: bwrap");
  });
});

describe("preflight", () => {
  test("a bogus bwrap path is not ok, with the reason, and creates no canary", () => {
    const { home, paths } = fakeHome("bogus");
    const result = preflight({ ...paths, bwrap: join(fixture, "no-such-bwrap") });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain(`bwrap not found or not executable at ${join(fixture, "no-such-bwrap")}`);
    expect(canariesUnder(home)).toEqual([]);
  });

  test("a bwrap that fails reports its exit, not ok, and leaves no canary", () => {
    const { home, paths } = fakeHome("failing");
    const fake = fakeBwrap("failing", "echo 'bwrap: setting up uid map: Permission denied' >&2\nexit 1");
    const result = preflight({ ...paths, bwrap: fake.path });
    expect(result).toEqual({ ok: false, reason: expect.stringContaining("bwrap failed (exit 1): bwrap: setting up uid map: Permission denied") });
    const canaries = canaryPaths(fake.argv());
    expect(canaries.length).toBeGreaterThan(0);
    for (const path of canaries) expect(existsSync(path)).toBe(false);
    expect(canariesUnder(home)).toEqual([]);
  });

  test("a layout the sandbox refuses is not ok, and creates no canary", () => {
    const { home, paths } = fakeHome("refused");
    expect(selfCheck({ ...paths, cwd: join(home, ".gnupg") })).toEqual({ ok: false, reason: expect.stringContaining("inside the hidden path") });
    expect(canariesUnder(home)).toEqual([]);
  });

  test("the probe is given canaries only: one per hidden dir and per hidden file location, nothing else", () => {
    const { home, claudeHome, cwd, paths } = fakeHome("argv");
    const fake = fakeBwrap("argv", "exit 1");
    expect(selfCheck({ ...paths, bwrap: fake.path }).ok).toBe(false);
    const argv = fake.argv();
    const script = argv.indexOf("sandbox-probe");
    expect(argv).toContain("/bin/sh");
    const token = argv[script + 1];
    expect(token).toMatch(/^[0-9a-f]{32}$/);
    const specs = argv.slice(script + 2);
    // Every path the probe tests is a canary of this run (same nonce), except the env and /proc checks and the
    // ask_master canary: its socket inside the sandbox, and its host path (absent) in <state dir>/ask/canary-<hex>.
    const nonce = canaryPaths(specs)[0].split("/").pop()!.slice(CANARY_PREFIX.length).split("-")[0];
    const askCanary = new RegExp(`^${join(home, ".ticket-channel", "ask")}/${ASK_CANARY_PREFIX}[0-9a-f]{8}/s$`);
    for (const spec of specs) {
      const [kind, ...rest] = spec.split(":");
      const path = rest.join(":");
      if (kind === "env") expect(path).toBe("");
      else if (kind === "proc") expect(path).toMatch(new RegExp(`^${process.pid}:\\d+$`));
      else if (kind === "connect") expect(path).toBe(`/run/user/${process.getuid!()}/ticket-ask/s`);
      else if (askCanary.test(path)) expect(kind).toBe("absent");
      else expect(path.split("/").pop()!.startsWith(`${CANARY_PREFIX}${nonce}-`)).toBe(true);
    }
    expect(specs.filter(spec => spec.startsWith("connect:") || askCanary.test(spec.slice(spec.indexOf(":") + 1)))).toHaveLength(2);
    const byKind = (kind: string) => specs.filter(spec => spec.startsWith(`${kind}:`)).map(spec => spec.slice(kind.length + 1));
    const dirOf = (path: string) => path.slice(0, path.lastIndexOf("/"));
    expect(byKind("absent").map(dirOf)).toEqual(expect.arrayContaining([...HIDDEN_DIRS, ".ssh"].map(dir => join(home, dir))));
    expect(byKind("masked").map(dirOf)).toEqual([home]);
    expect(byKind("present").map(dirOf)).toEqual([cwd]);
    expect(byKind("writable").map(dirOf)).toEqual([claudeHome]);
    expect(byKind("readonly").map(dirOf)).toEqual([...READ_ONLY_DIRS, ...PRESENT_STARTUP_DIRS, ".ssh", ...MISSING_STARTUP_DIRS]
      .map(dir => join(home, dir)));
    // Each masked-file canary is masked like a hidden file (the empty file bound on it).
    for (const path of byKind("masked")) expect(argv.join("\n")).toContain(`--ro-bind\n${emptyFile(home)}\n${path}`);
    // No canary is left, in the fake HOME or anywhere else the run placed one.
    for (const path of canaryPaths(argv)) expect(existsSync(path)).toBe(false);
    expect(canariesUnder(home)).toEqual([]);
  });

  test("a bwrap that does not isolate fails on every canary, and the check leaves none behind", () => {
    const { home, claudeHome, paths } = fakeHome("leaky");
    const fake = fakeBwrap("leaky", PASS_THROUGH);
    const result = selfCheck({ ...paths, bwrap: fake.path }, { PATH: process.env.PATH, HOME: home });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      for (const dir of HIDDEN_DIRS) expect(result.reason).toContain(`${join(home, dir)} is visible inside the sandbox`);
      expect(result.reason).toContain(`a file hidden in ${home} is readable inside the sandbox`);
      for (const dir of [".local", ".ssh", ".config/ticket-test", ".config/systemd"]) expect(result.reason).toContain(`${join(home, dir)} is writable inside the sandbox`);
      expect(result.reason).toContain("the worker's process is visible");
      expect(result.reason).not.toContain(`${claudeHome} is not writable`);
      expect(result.reason).not.toContain("working directory");
      expect(result.reason).not.toContain("cannot remove");
    }
    // The probe ran on the host: it created the config-dir and read-only canaries there; all are gone.
    for (const path of canaryPaths(fake.argv())) expect(existsSync(path)).toBe(false);
    expect(canariesUnder(home)).toEqual([]);
  });

  test("a masked canary that cannot be read fails its check: a read error is not zero bytes", () => {
    const { home, paths } = fakeHome("unreadable");
    // The fake sandbox makes every masked-file canary unreadable instead of masking it, then runs the probe.
    const fake = fakeBwrap("unreadable", `for a; do case $a in */${CANARY_PREFIX}*-f) chmod 000 "$a" ;; esac; done
${PASS_THROUGH}`);
    const result = selfCheck({ ...paths, bwrap: fake.path });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain(`a file hidden in ${home} is readable inside the sandbox`);
    for (const path of canaryPaths(fake.argv())) expect(existsSync(path)).toBe(false);
    expect(canariesUnder(home)).toEqual([]);
  });

  test("a hidden dir that cannot hold a canary fails the check, and the canaries placed before it are removed", () => {
    const { home, paths } = fakeHome("locked");
    const locked = join(fixture, "locked-extra");
    mkdirSync(locked);
    chmodSync(locked, 0o500);
    try {
      const fake = fakeBwrap("locked", "exit 1");
      const result = selfCheck({ ...paths, hide: [locked], bwrap: fake.path });
      expect(result).toEqual({ ok: false, reason: `cannot create the sandbox canary in ${locked}: EACCES` });
      expect(existsSync(fake.path.replace(/-bwrap$/, "-bwrap.argv"))).toBe(false);
      expect(canariesUnder(home)).toEqual([]);
      expect(readdirSync(locked)).toEqual([]);
    } finally {
      chmodSync(locked, 0o700);
    }
  });
});

/** Whether this process can give a file away (root only): then the foreign-owner case runs for real. */
const canChown = (() => {
  const probe = join(fixture, "chown-probe");
  writeFileSync(probe, "");
  try { chownSync(probe, 65534, 65534); return true; } catch { return false; } finally { rmSync(probe, { force: true }); }
})();

/** Set the mtime of path itself (never a symlink's target) to ageMs before now. */
function age(path: string, ageMs: number) {
  const when = new Date(Date.now() - ageMs);
  lutimesSync(path, when, when);
}
const OLD = STALE_CANARY_AGE_MS + 60_000;

describe("stale canaries", () => {
  const uid = process.getuid!();

  /** A dir with stale canaries and the entries the sweep must leave alone. */
  function staleDir(name: string) {
    const dir = join(fixture, name);
    mkdirSync(dir, { recursive: true });
    const target = join(fixture, `${name}-target`);
    writeFileSync(target, "target\n");
    mkdirSync(join(fixture, `${name}-target-dir`));
    const stale = {
      file: join(dir, `${CANARY_PREFIX}0123456789abcdef-d`),
      emptyDir: join(dir, `${CANARY_PREFIX}fedcba9876543210-w`),
    };
    writeFileSync(stale.file, "0123456789abcdef0123456789abcdef\n", { mode: 0o600 });
    mkdirSync(stale.emptyDir);
    const kept = {
      similar: [".sbx-canary-0123456789abcdef-d", ".ticket-sandbox-canary", ".ticket-sandbox-canaryx-1", "ticket-sandbox-canary-1", "x.ticket-sandbox-canary-1"]
        .map(entry => join(dir, entry)),
      link: join(dir, `${CANARY_PREFIX}link-f`),
      dirLink: join(dir, `${CANARY_PREFIX}link-d`),
      fullDir: join(dir, `${CANARY_PREFIX}full-d`),
    };
    for (const path of kept.similar) writeFileSync(path, "not a canary\n");
    symlinkSync(target, kept.link);
    symlinkSync(join(fixture, `${name}-target-dir`), kept.dirLink);
    mkdirSync(kept.fullDir);
    writeFileSync(join(kept.fullDir, "inside"), "inside\n");
    // Everything is old enough to sweep, so only name, type, owner and content decide.
    for (const path of [...Object.values(stale), ...kept.similar, kept.link, kept.dirLink, kept.fullDir]) age(path, OLD);
    return { dir, target, stale, kept };
  }

  test("removes prefixed files and empty dirs it owns; leaves similar names, symlinks and non-empty dirs", () => {
    const { dir, target, stale, kept } = staleDir("stale");
    expect(removeStaleCanaries([dir, join(fixture, "stale-missing")]).sort()).toEqual([stale.emptyDir, stale.file].sort());
    for (const path of Object.values(stale)) expect(existsSync(path)).toBe(false);
    for (const path of kept.similar) expect(readFileSync(path, "utf8")).toBe("not a canary\n");
    // The symlinks stay, and so do their targets.
    expect(lstatSync(kept.link).isSymbolicLink()).toBe(true);
    expect(lstatSync(kept.dirLink).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("target\n");
    expect(existsSync(join(fixture, "stale-target-dir"))).toBe(true);
    expect(readFileSync(join(kept.fullDir, "inside"), "utf8")).toBe("inside\n");
  });

  test("leaves a fresh canary alone: it may be the live canary of a concurrent self-check", () => {
    const dir = join(fixture, "stale-fresh");
    mkdirSync(dir, { recursive: true });
    const fresh = { file: join(dir, `${CANARY_PREFIX}1111111111111111-d`), emptyDir: join(dir, `${CANARY_PREFIX}2222222222222222-w`) };
    const almost = join(dir, `${CANARY_PREFIX}3333333333333333-d`);
    const old = join(dir, `${CANARY_PREFIX}4444444444444444-d`);
    writeFileSync(fresh.file, "live\n", { mode: 0o600 });
    mkdirSync(fresh.emptyDir);
    writeFileSync(almost, "live\n", { mode: 0o600 });
    age(almost, STALE_CANARY_AGE_MS - 60_000);
    writeFileSync(old, "stale\n", { mode: 0o600 });
    age(old, OLD);
    expect(removeStaleCanaries([dir])).toEqual([old]);
    for (const path of [...Object.values(fresh), almost]) expect(existsSync(path)).toBe(true);
    expect(readFileSync(fresh.file, "utf8")).toBe("live\n");
    // An mtime in the future (a clock that went back) is kept.
    expect(removeStaleCanaries([dir], uid, Date.now() - OLD - 60_000)).toEqual([]);
    // The age is measured against the given clock: ten minutes on, the fresh ones are stale too.
    expect(removeStaleCanaries([dir], uid, Date.now() + STALE_CANARY_AGE_MS + 1000).sort()).toEqual([fresh.emptyDir, fresh.file, almost].sort());
  });

  test("never follows a symlink: its own mtime counts, and neither link nor target is removed", () => {
    const dir = join(fixture, "stale-links");
    mkdirSync(dir, { recursive: true });
    // An old target behind a fresh link, and a fresh target (itself canary-named) behind an old link.
    const oldTarget = join(fixture, "stale-links-old-target");
    writeFileSync(oldTarget, "old target\n");
    age(oldTarget, OLD);
    const freshTarget = join(dir, `${CANARY_PREFIX}5555555555555555-d`);
    writeFileSync(freshTarget, "fresh target\n");
    const freshLink = join(dir, `${CANARY_PREFIX}fresh-link-f`);
    const oldLink = join(dir, `${CANARY_PREFIX}old-link-f`);
    symlinkSync(oldTarget, freshLink);
    symlinkSync(freshTarget, oldLink);
    age(oldLink, OLD);
    expect(removeStaleCanaries([dir])).toEqual([]);
    for (const link of [freshLink, oldLink]) expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(oldTarget, "utf8")).toBe("old target\n");
    expect(readFileSync(freshTarget, "utf8")).toBe("fresh target\n");
  });

  test("removes a stale ask_master canary dir with its socket; leaves other names and dirs with other content", () => {
    const askRoot = join(fixture, "stale-ask");
    mkdirSync(askRoot, { recursive: true });
    const stale = join(askRoot, `${ASK_CANARY_PREFIX}0123abcd`);
    mkdirSync(stale);
    // A real socket left behind (Python binds it and exits without unlinking).
    const bound = spawnSync("python3", ["-I", "-c", "import socket, sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])", join(stale, "s")]);
    expect(bound.status).toBe(0);
    expect(lstatSync(join(stale, "s")).isSocket()).toBe(true);
    const withFile = join(askRoot, `${ASK_CANARY_PREFIX}4567cdef`);
    mkdirSync(withFile);
    writeFileSync(join(withFile, "s"), "not a socket\n");
    const session = join(askRoot, "0123456789abcdef");
    mkdirSync(session);
    const similar = join(askRoot, `${ASK_CANARY_PREFIX}xyz`);
    mkdirSync(similar);
    for (const dir of [stale, withFile, session, similar]) age(dir, OLD);
    expect(removeStaleAskCanaries(askRoot)).toEqual([stale]);
    expect(existsSync(stale)).toBe(false);
    for (const dir of [withFile, session, similar]) expect(existsSync(dir)).toBe(true);
    expect(removeStaleAskCanaries(join(fixture, "stale-ask-missing"))).toEqual([]);
  });

  /** A Unix socket left in dir by a process that exited without unlinking it. */
  const leftSocket = (dir: string) => expect(spawnSync("python3", ["-I", "-c", "import socket, sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])", join(dir, "s")]).status).toBe(0);

  test("an ask_master canary dir is swept only when old: a fresh, 9-minute-old or future one is kept", () => {
    const askRoot = join(fixture, "stale-ask-age");
    mkdirSync(askRoot, { recursive: true });
    const dirs = { fresh: "11111111", almost: "22222222", future: "33333333", old: "44444444" };
    const path = (key: keyof typeof dirs) => join(askRoot, ASK_CANARY_PREFIX + dirs[key]);
    for (const key of Object.keys(dirs) as (keyof typeof dirs)[]) { mkdirSync(path(key)); leftSocket(path(key)); }
    age(path("almost"), STALE_CANARY_AGE_MS - 60_000);
    age(path("future"), -OLD);
    age(path("old"), OLD);
    expect(removeStaleAskCanaries(askRoot)).toEqual([path("old")]);
    for (const key of ["fresh", "almost", "future"] as const) { expect(existsSync(path(key))).toBe(true); expect(lstatSync(join(path(key), "s")).isSocket()).toBe(true); }
    // Against a later clock the fresh ones are stale too.
    expect(removeStaleAskCanaries(askRoot, uid, Date.now() + STALE_CANARY_AGE_MS + 1000).sort()).toEqual([path("almost"), path("fresh")].sort());
    expect(existsSync(path("future"))).toBe(true);
  });

  test("an ask_master canary symlink is never followed, old or fresh", () => {
    const askRoot = join(fixture, "stale-ask-links");
    mkdirSync(askRoot, { recursive: true });
    const target = join(fixture, "stale-ask-links-target");
    mkdirSync(target);
    leftSocket(target);
    age(target, OLD);
    const link = join(askRoot, `${ASK_CANARY_PREFIX}55555555`);
    symlinkSync(target, link);
    age(link, OLD);
    expect(removeStaleAskCanaries(askRoot)).toEqual([]);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(target, "s")).isSocket()).toBe(true);
  });

  test("two workers at once: a live worker's canaries and ask dir survive, old or fresh; a killed run's are removed", () => {
    // "Another worker" that still runs: this test process, by pid and start time.
    const live = `-o${process.pid}.${procStartTicks(process.pid)}`;
    // A killed run: an exited child's pid, and the same live pid with another start time (pid reuse).
    const exited = spawnSync("true").pid!;
    const dead = [`-o${exited}.1`, `-o${process.pid}.1`];
    const dir = join(fixture, "stale-owner");
    mkdirSync(dir, { recursive: true });
    const file = (nonce: string, owner: string) => join(dir, `${CANARY_PREFIX}${nonce.repeat(16)}${owner}-d`);
    const liveFresh = file("a", live), liveOld = file("b", live), deadOld = dead.map((owner, i) => file(String(i + 1), owner));
    const deadFresh = file("c", dead[0]);
    for (const path of [liveFresh, liveOld, ...deadOld, deadFresh]) writeFileSync(path, "canary\n", { mode: 0o600 });
    for (const path of [liveOld, ...deadOld]) age(path, OLD);
    const now = Date.now();
    expect(removeStaleCanaries([dir], uid, now).sort()).toEqual([...deadOld].sort());
    for (const path of [liveFresh, liveOld, deadFresh]) expect(existsSync(path)).toBe(true);

    // ask_master: a live listener (fresh and old) survives; a dead run's socket in an old dir is removed.
    const askRoot = join(fixture, "stale-ask-owner");
    mkdirSync(askRoot, { recursive: true });
    const askDir = (hex: string) => { const path = join(askRoot, ASK_CANARY_PREFIX + hex); mkdirSync(path); return path; };
    const [liveAskFresh, liveAskOld, deadAsk] = [askDir("aaaaaaaa"), askDir("bbbbbbbb"), askDir("cccccccc")];
    const listeners = [liveAskFresh, liveAskOld].map(path => Bun.listen({ unix: join(path, "s"), socket: { data() {} } }));
    try {
      leftSocket(deadAsk);
      for (const path of [liveAskOld, deadAsk]) age(path, OLD);
      expect(removeStaleAskCanaries(askRoot, uid, now)).toEqual([deadAsk]);
      for (const path of [liveAskFresh, liveAskOld]) expect(lstatSync(join(path, "s")).isSocket()).toBe(true);
    } finally {
      for (const listener of listeners) listener.stop(true);
    }
    // The path is read byte for byte (a state dir with runs of spaces), and an empty or unreadable table keeps every dir.
    const table = join(fixture, "stale-ask-owner-table");
    writeFileSync(table, "Num       RefCount Protocol Flags    Type St Inode Path\n"
      + "0000000000000000: 00000002 00000000 00010000 0001 01 4 /x  y /s \n0000000000000000: 00000003 00000000 00000000 0001 03 5 /z\n");
    const read = listeningUnixSockets(table)!;
    for (const path of ["/x  y /s ", "/x  y /s \n0000000000000000: 00000003 00000000 00000000 0001 03 5 /z"]) expect(read.has(path)).toBe(true);
    for (const path of ["/x  y /s", "/z", "/x  y /s \n", "/x  y /s \n0000000000000000: 00000003 00000000 00000000 0001 03 5 /z\n"]) expect(read.has(path)).toBe(false);
    writeFileSync(table, "Num       RefCount Protocol Flags    Type St Inode Path\n");
    expect(listeningUnixSockets(table)).toBeUndefined();
    expect(removeStaleAskCanaries(askRoot, uid, now + OLD, () => undefined)).toEqual([]);
  });

  test("a live ask_master listener whose path has CR/LF, or a row cut short, keeps its dir; a dead one is still removed", () => {
    // The kernel prints the path raw: this live listener's row spans two lines of the real /proc/net/unix.
    const askRoot = join(fixture, "ask-nl\r\n x");
    mkdirSync(askRoot, { recursive: true });
    const askDir = (hex: string) => { const path = join(askRoot, ASK_CANARY_PREFIX + hex); mkdirSync(path); return path; };
    const [liveDir, deadDir] = [askDir("dddddddd"), askDir("eeeeeeee")];
    const listener = Bun.listen({ unix: join(liveDir, "s"), socket: { data() {} } });
    try {
      leftSocket(deadDir);
      for (const path of [liveDir, deadDir]) age(path, OLD);
      expect(removeStaleAskCanaries(askRoot, uid)).toEqual([deadDir]);
      expect(lstatSync(join(liveDir, "s")).isSocket()).toBe(true);
    } finally {
      listener.stop(true);
    }
    // A row cut short (fewer than seven fields) or a table cut mid-line tells nothing sure: every dir is kept. The rest
    // of a path with a newline that is not a row does not keep a dir it cannot name.
    const table = join(fixture, "ask-cut-table");
    const header = "Num       RefCount Protocol Flags    Type St Inode Path\n";
    const other = "0000000000000000: 00000002 00000000 00010000 0001 01 4 /other\n";
    const sweep = (text: string) => {
      writeFileSync(table, text);
      const root = join(fixture, `ask-cut-${randomBytes(4).toString("hex")}`);
      mkdirSync(root);
      const dir = join(root, `${ASK_CANARY_PREFIX}ffffffff`);
      mkdirSync(dir);
      leftSocket(dir);
      age(dir, OLD);
      return { dir, removed: removeStaleAskCanaries(root, uid, Date.now(), () => listeningUnixSockets(table)) };
    };
    let run = sweep(header + other);
    expect(run.removed).toEqual([run.dir]);
    run = sweep(header + other + "0000000000000000: 00000002 00000000 00010000\n");
    expect(run.removed).toEqual([]);
    run = sweep(header + other.replace("/other", "/elsewhere/ask\nx/s"));
    expect(run.removed).toEqual([run.dir]);
    run = sweep(header + other + "0000000000000000: 00000002 00000000 00010000 0001 01 6 /ot");
    expect(run.removed).toEqual([]);
  });

  test("leaves canaries owned by another uid", () => {
    const { dir, stale } = staleDir("stale-foreign");
    // Every entry here is ours, so for another uid nothing is ours to remove.
    expect(removeStaleCanaries([dir], uid + 1)).toEqual([]);
    for (const path of Object.values(stale)) expect(existsSync(path)).toBe(true);
  });

  test.skipIf(!canChown)("leaves a prefixed file that really belongs to someone else", () => {
    const { dir, stale } = staleDir("stale-chown");
    chownSync(stale.file, 65534, 65534);
    expect(removeStaleCanaries([dir])).toEqual([stale.emptyDir]);
    expect(existsSync(stale.file)).toBe(true);
  });

  test("the self-check removes stale canaries in every canary location before it places new ones", () => {
    const { home, claudeHome, cwd, paths } = fakeHome("stale-check");
    const dirs = [join(home, ".gnupg"), join(home, ".ssh"), home, cwd, claudeHome, join(home, ".local")];
    const stale = dirs.map(dir => join(dir, `${CANARY_PREFIX}0123456789abcdef-x`));
    for (const path of stale) { writeFileSync(path, "stale\n"); age(path, OLD); }
    const similar = join(home, ".gnupg", ".sbx-canary-0123456789abcdef-x");
    writeFileSync(similar, "old prefix\n");
    // A fresh canary of a concurrent self-check in the same dir: left alone.
    const live = join(home, ".gnupg", `${CANARY_PREFIX}fedcba9876543210-x`);
    writeFileSync(live, "live\n");
    const fake = fakeBwrap("stale-check", "exit 1");
    expect(selfCheck({ ...paths, bwrap: fake.path }).ok).toBe(false);
    for (const path of stale) expect(existsSync(path)).toBe(false);
    expect(existsSync(similar)).toBe(true);
    expect(existsSync(live)).toBe(true);
    rmSync(live);
    // The run's own canaries are new names, and they are gone too.
    expect(canaryPaths(fake.argv()).some(path => stale.includes(path))).toBe(false);
    expect(canariesUnder(home)).toEqual([]);
  });
});

// ---------- integration: the real bwrap on this VM ----------

const bwrapWorks = spawnSync(DEFAULT_BWRAP, ["--bind", "/", "/", "--unshare-pid", "--proc", "/proc", "--", "true"], { stdio: "ignore" }).status === 0;
const required = process.env.TICKET_REQUIRE_SANDBOX === "1";
const skipReason = `${DEFAULT_BWRAP} cannot create a sandbox on this machine (missing, or no AppArmor profile /etc/apparmor.d/bwrap); `
  + "set TICKET_REQUIRE_SANDBOX=1 to fail instead";
if (!bwrapWorks && !required) console.warn(`claude-sandbox integration tests skipped: ${skipReason}`);

describe.skipIf(!bwrapWorks && !required)("the real sandbox", () => {
  let home: string, paths: SandboxPaths, claudeHome: string, cwd: string;
  beforeAll(() => {
    if (!bwrapWorks) throw new Error(`TICKET_REQUIRE_SANDBOX=1: ${skipReason}`);
    ({ home, paths, claudeHome, cwd } = fakeHome("real"));
  });

  /** Run a probe inside the sandbox; it reports one "<name> <exit code>" line per check, never contents. */
  function probe(script: string, env: Record<string, string | undefined> = { PATH: process.env.PATH, HOME: home }) {
    const args = sandboxArgs(paths);
    const run = spawnSync(args[0], [...args.slice(1), "/bin/sh", "-c", script], { env: sessionEnvAllow(env, claudeHome), encoding: "utf8" });
    expect(run.status).toBe(0);
    expect(run.stdout).not.toContain(SECRET);
    return Object.fromEntries(run.stdout.trim().split("\n").filter(Boolean).map(line => {
      const space = line.lastIndexOf(" ");
      return [line.slice(0, space), Number(line.slice(space + 1))];
    }));
  }

  test("hidden paths are empty or unreadable, kept paths readable, writes go where they should", () => {
    const quoted = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
    // Our own canaries outside the fake HOME: never a listing of /run/user or /tmp.
    const nonce = randomBytes(8).toString("hex");
    const uid = process.getuid!();
    const runUser = existsSync(`/run/user/${uid}`) ? join(`/run/user/${uid}`, `${CANARY_PREFIX}${nonce}-t`) : undefined;
    const tmpWrite = join("/tmp", `${CANARY_PREFIX}${nonce}-w`);
    if (runUser) writeFileSync(runUser, "canary\n", { flag: "wx", mode: 0o600 });
    try {
    const lines = [
      ...HIDDEN_DIRS.map(dir => `[ -z "$(ls -A ${quoted(join(home, dir))} | grep -v '^claude-worker-home$')" ]; echo "dir:${dir} $?"`),
      // Masked files read as empty: a read error would not prove the mask.
      ...[...HIDDEN_FILES, ...GLOB_FILES].map(file => `[ "$( { head -c 1 ${quoted(join(home, file))} || echo unreadable; } 2>/dev/null | wc -c)" -eq 0 ]; echo "file:${file} $?"`),
      `[ "$(cat ${quoted(join(home, ".ssh", "github_ed25519"))})" = ${PUSH_KEY} ] && [ -s ${quoted(join(home, ".ssh", "github_ed25519.pub"))} ] && [ -s ${quoted(join(home, ".ssh", "config"))} ] && [ -s ${quoted(join(home, ".ssh", "known_hosts"))} ] && [ -s ${quoted(join(home, ".config", "ticket-test", "database-url"))} ]; echo "ssh-readable $?"`,
      ...SSH_HIDDEN.map(file => `[ ! -e ${quoted(join(home, ".ssh", file))} ]; echo "ssh-hidden:${file} $?"`),
      `(echo x > ${quoted(join(home, ".ssh", "new-key"))}) 2>/dev/null; echo "ssh-create $?"`,
      `rm -f ${quoted(join(home, ".ssh", "github_ed25519"))} 2>/dev/null; echo "ssh-delete $?"`,
      `(echo x >> ${quoted(join(home, ".ssh", "known_hosts"))}) 2>/dev/null; echo "ssh-append $?"`,
      `(echo x >> ${quoted(join(home, ".config", "ticket-test", "database-url"))}) 2>/dev/null; echo "ticket-test-write $?"`,
      `[ ! -e ${quoted(paths.tokenFile!)} ]; echo "token $?"`,
      `[ -r ${quoted(join(home, ".bashrc"))} ] && [ -r ${quoted(join(home, ".local", "kept"))} ] && [ -r ${quoted(join(home, "ctc-runtime", "kept"))} ]; echo "kept $?"`,
      `[ -r README ]; echo "cwd $?"`,
      `echo x > ${quoted(join(claudeHome, "written"))}; echo "config-write $?"`,
      `echo x > ${quoted(join(cwd, "written"))}; echo "cwd-write $?"`,
      `(echo x > ${quoted(join(home, ".local", "written"))}) 2>/dev/null; echo "local-write $?"`,
      `(echo x >> ${quoted(join(home, ".bashrc"))}) 2>/dev/null; echo "bashrc-write $?"`,
      `echo x > ${quoted(tmpWrite)}; echo "tmp-write $?"`,
      `[ ! -e /proc/${process.pid} ]; echo "worker-pid-hidden $?"`,
      runUser ? `[ ! -e ${quoted(runUser)} ]; echo "run-user-canary-hidden $?"` : `echo "run-user-canary-hidden 0"`,
      `awk 'BEGIN { for (k in ENVIRON) if (k ~ /^TICKET_/ || k == "SSH_AUTH_SOCK" || k == "FOO_TOKEN") bad = 1; exit bad }'; echo "env-filtered $?"`,
      `[ "$TMPDIR" = /tmp ] && [ "$CLAUDE_CONFIG_DIR" = ${quoted(claudeHome)} ] && [ -n "$CLAUDE_CODE_OAUTH_TOKEN" ]; echo "env-set $?"`,
    ];
    const codes = probe(lines.join("\n"), {
      PATH: process.env.PATH, HOME: home, CLAUDE_CODE_OAUTH_TOKEN: "oauth-fixture",
      TICKET_ACTOR: "a", SSH_AUTH_SOCK: "/run/ssh", FOO_TOKEN: "x",
    });
    for (const dir of HIDDEN_DIRS) expect(codes[`dir:${dir}`]).toBe(0);
    for (const file of [...HIDDEN_FILES, ...GLOB_FILES]) expect(codes[`file:${file}`]).toBe(0);
    for (const write of ["ssh-create", "ssh-delete", "ssh-append", "ticket-test-write"]) expect(codes[write]).not.toBe(0);
    for (const file of SSH_HIDDEN) expect(codes[`ssh-hidden:${file}`]).toBe(0);
    expect(readFileSync(join(home, ".ssh", "github_ed25519"), "utf8")).toBe(PUSH_KEY);
    expect(existsSync(join(home, ".ssh", "new-key"))).toBe(false);
    expect(codes).toMatchObject({
      "ssh-readable": 0, token: 0, kept: 0, cwd: 0, "config-write": 0, "cwd-write": 0, "tmp-write": 0,
      "worker-pid-hidden": 0, "run-user-canary-hidden": 0, "env-filtered": 0, "env-set": 0,
    });
    expect(codes["local-write"]).not.toBe(0);
    expect(codes["bashrc-write"]).not.toBe(0);
    expect(readFileSync(join(claudeHome, "written"), "utf8")).toBe("x\n");
    expect(existsSync(join(cwd, "written"))).toBe(true);
    expect(existsSync(tmpWrite)).toBe(false);
    if (runUser) expect(existsSync(runUser)).toBe(true);
    // The masks are in the sandbox only: the host files are untouched.
    expect(readFileSync(join(home, ".claude", "secret"), "utf8")).toBe(SECRET);
    } finally {
      for (const path of [runUser, tmpWrite]) if (path) rmSync(path, { force: true });
    }
  });

  test("selfCheck and preflight pass on the fake home and leave no canary behind", () => {
    expect(selfCheck(paths, { PATH: process.env.PATH, HOME: home, TICKET_ACTOR: "a" })).toEqual({ ok: true });
    expect(preflight(paths)).toEqual({ ok: true });
    // The same check through a wrapper that records the argv, then runs the real bwrap.
    const wrapper = fakeBwrap("real-wrapper", `exec ${DEFAULT_BWRAP} "$@"`);
    expect(selfCheck({ ...paths, bwrap: wrapper.path })).toEqual({ ok: true });
    const canaries = canaryPaths(wrapper.argv());
    expect(canaries.some(path => path.startsWith("/tmp/"))).toBe(true);
    for (const path of canaries) expect(existsSync(path)).toBe(false);
    expect(canariesUnder(home)).toEqual([]);
  });

  test("a failing mask fails the self-check, and it still leaves no canary", () => {
    // A wrapper that drops the mask of .gnupg: the check must see its canary and name the directory.
    const gnupg = join(home, ".gnupg");
    const wrapper = fakeBwrap("real-drop", `skip=; for a; do shift; if [ -n "$skip" ]; then skip=; continue; fi
  if [ "$a" = --tmpfs ] && [ "$1" = '${gnupg}' ]; then skip=1; continue; fi; set -- "$@" "$a"; done
exec ${DEFAULT_BWRAP} "$@"`);
    const result = selfCheck({ ...paths, bwrap: wrapper.path });
    expect(result).toEqual({ ok: false, reason: `${gnupg} is visible inside the sandbox` });
    for (const path of canaryPaths(wrapper.argv())) expect(existsSync(path)).toBe(false);
    expect(canariesUnder(home)).toEqual([]);
  });
  /** Run a script in the sandbox of another fake HOME; one "<name> <exit code>" line per check. */
  function probeIn(other: SandboxPaths, script: string) {
    const args = sandboxArgs(other);
    const run = spawnSync(args[0], [...args.slice(1), "/bin/sh", "-c", script], {
      env: sessionEnvAllow({ PATH: process.env.PATH, HOME: other.home }, other.claudeHome), encoding: "utf8" });
    expect(run.stderr).not.toContain("bwrap:");
    expect(run.status).toBe(0);
    return Object.fromEntries(run.stdout.trim().split("\n").filter(line => /^\S+ \d+$/.test(line)).map(line => {
      const [name, code] = line.split(" ");
      return [name, Number(code)];
    }));
  }
  const q = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
  /** One check line: the command runs in a subshell with its output dropped, then its exit code is printed. */
  const attempt = (name: string, command: string) => `(${command}) >/dev/null 2>&1; echo "${name} $?"`;

  test("nothing that runs outside the sandbox can be changed, created, moved aside or replaced from inside", () => {
    const other = fakeHome("persist", [".gemini"]);
    const h = other.home;
    const { gitDir, worktree } = gitFixture(h);
    const before = (path: string) => readFileSync(path, "utf8");
    const kept = Object.fromEntries([join(h, ".bashrc"), join(h, ".profile"), join(h, ".gitconfig"), join(gitDir, "config"),
      join(gitDir, "worktrees", "wt-repo", "commondir"), join(worktree, ".git")].map(path => [path, before(path)]));
    const attempts: Record<string, string> = {
      "bashrc-append": `echo x >> ${q(join(h, ".bashrc"))}`,
      "bashrc-replace": `rm -f ${q(join(h, ".bashrc"))} && echo x > ${q(join(h, ".bashrc"))}`,
      "profile-move": `mv ${q(join(h, ".profile"))} ${q(join(h, "profile-moved"))}`,
      "zprofile-create": `echo x > ${q(join(h, ".zprofile"))}`,
      "bash-login-create": `echo x > ${q(join(h, ".bash_login"))}`,
      "pam-environment-create": `echo x > ${q(join(h, ".pam_environment"))}`,
      "environment-d-create": `mkdir -p ${q(join(h, ".config", "environment.d"))} && echo TICKET_CLAUDE_SANDBOX=off > ${q(join(h, ".config", "environment.d", "x.conf"))}`,
      "autostart-create": `echo x > ${q(join(h, ".config", "autostart", "x.desktop"))}`,
      "systemd-unit-create": `mkdir -p ${q(join(h, ".config", "systemd", "user"))} && echo x > ${q(join(h, ".config", "systemd", "user", "x.service"))}`,
      "git-xdg-config-create": `echo x > ${q(join(h, ".config", "git", "config"))}`,
      "gitconfig-append": `echo x >> ${q(join(h, ".gitconfig"))}`,
      "bunfig-create": `echo x > ${q(join(h, ".bunfig.toml"))}`,
      "npmrc-create": `echo x > ${q(join(h, ".npmrc"))}`,
      "config-move": `mv ${q(join(h, ".config"))} ${q(join(h, "config-moved"))}`,
      "ssh-move": `mv ${q(join(h, ".ssh"))} ${q(join(h, "ssh-moved"))}`,
      "ssh-authorized-keys": `echo x > ${q(join(h, ".ssh", "authorized_keys"))}`,
      "bun-move": `mv ${q(join(h, ".bun"))} ${q(join(h, "bun-moved"))}`,
      "masked-file-write": `echo x > ${q(join(h, ".claude.json"))}`,
      "codex-config": `echo x > ${q(join(h, ".codex", "config.toml"))} && [ -s ${q(join(h, ".codex", "config.toml"))} ] && false`,
      "gemini-create": `echo x > ${q(join(h, ".gemini", "settings.json"))} && false`,
      "hook-create": `echo x > ${q(join(gitDir, "hooks", "pre-commit"))}`,
      "hooks-move": `mv ${q(join(gitDir, "hooks"))} ${q(join(gitDir, "hooks-moved"))}`,
      "git-config-set": `git -C ${q(join(h, "repo"))} config core.hooksPath /tmp`,
      "git-config-append": `echo x >> ${q(join(gitDir, "config"))}`,
      "git-config-worktree": `echo x > ${q(join(gitDir, "config.worktree"))}`,
      "git-info-attributes": `echo x > ${q(join(gitDir, "info", "attributes"))}`,
      "git-dir-move": `mv ${q(gitDir)} ${q(join(h, "repo", "git-moved"))}`,
      "repo-move": `mv ${q(join(h, "repo"))} ${q(join(h, "repo-moved"))}`,
      "commondir-write": `echo /x > ${q(join(gitDir, "worktrees", "wt-repo", "commondir"))}`,
      "worktree-admin-move": `mv ${q(join(gitDir, "worktrees", "wt-repo"))} ${q(join(gitDir, "worktrees", "moved"))}`,
      "worktree-pointer-write": `echo "gitdir: /x" > ${q(join(worktree, ".git"))}`,
      "worktree-move": `mv ${q(worktree)} ${q(join(h, "wt-moved"))}`,
    };
    const codes = probeIn(other.paths, Object.entries(attempts).map(([name, command]) => attempt(name, command)).join("\n"));
    for (const name of Object.keys(attempts)) {
      expect({ [name]: codes[name] }).toEqual({ [name]: expect.any(Number) });
      expect({ [name]: codes[name] === 0 }).toEqual({ [name]: false });
    }
    // The host is unchanged: the kept files hold what they held, and every placeholder is an empty file or dir.
    for (const [path, content] of Object.entries(kept)) expect(readFileSync(path, "utf8")).toBe(content);
    for (const name of [".zprofile", ".bash_login", ".pam_environment", ".bunfig.toml", ".npmrc"]) {
      const stat = lstatSync(join(h, name));
      expect({ name, file: stat.isFile(), size: stat.size }).toEqual({ name, file: true, size: 0 });
    }
    for (const dir of [join(h, ".config", "environment.d"), join(h, ".config", "autostart"), join(h, ".config", "git"), join(h, ".gemini")]) {
      expect({ dir, entries: readdirSync(dir) }).toEqual({ dir, entries: [] });
    }
    expect(existsSync(join(gitDir, "hooks", "pre-commit"))).toBe(false);
    expect(lstatSync(join(gitDir, "config.worktree")).size).toBe(0);
    expect(readdirSync(h).filter(name => name.endsWith("-moved"))).toEqual([]);
    expect(readdirSync(join(h, ".codex"))).toEqual(["secret"]);
    expect(readFileSync(join(h, ".claude.json"), "utf8")).toBe(SECRET);
    expect(lstatSync(emptyFile(h)).size).toBe(0);
  });

  test("the git protections hold in old clones, linked worktrees and their common dir, from any path and below the working directory itself", () => {
    const other = fakeHome("layout");
    const w = other.cwd;
    const old = gitFixture(w, "old");
    // The setup step gets the paths as text: a name with a newline, a percent sign or quotes is protected like any other.
    const odd = gitFixture(w, "odd\n%0A'\" name");
    // The working directory is a repository too, without hooks, info or config.worktree.
    const own = join(w, ".git");
    mkdirSync(own);
    writeFileSync(join(own, "config"), "");
    const admin = join(old.gitDir, "worktrees", "wt-old");
    const files = [join(old.gitDir, "config"), join(admin, "commondir"), join(old.worktree, ".git"), join(odd.gitDir, "config"), join(odd.worktree, ".git"), join(own, "config")];
    const kept = files.map(path => readFileSync(path, "utf8"));
    const attempts: Record<string, string> = {
      "old-hook": `echo x > ${q(join(old.gitDir, "hooks", "pre-commit"))}`,
      "old-config": `echo x >> ${q(join(old.gitDir, "config"))}`,
      "old-config-rename-over": `echo x > ${q(join(old.gitDir, "c"))} && mv -f ${q(join(old.gitDir, "c"))} ${q(join(old.gitDir, "config"))}`,
      "old-config-unlink": `rm -f ${q(join(old.gitDir, "config"))}`,
      "old-config-worktree": `echo x > ${q(join(old.gitDir, "config.worktree"))}`,
      "pointer": `echo x > ${q(join(old.worktree, ".git"))}`,
      "pointer-unlink": `rm -f ${q(join(old.worktree, ".git"))}`,
      "commondir": `echo /x > ${q(join(admin, "commondir"))}`,
      "hook-through-worktree": `cd ${q(old.worktree)} && echo x > "$(git rev-parse --git-common-dir)/hooks/pre-commit"`,
      "config-through-worktree": `git -C ${q(old.worktree)} config core.hooksPath /tmp`,
      "odd-hook": `echo x > ${q(join(odd.gitDir, "hooks", "pre-commit"))}`,
      "odd-config": `echo x >> ${q(join(odd.gitDir, "config"))}`,
      "odd-pointer": `echo x > ${q(join(odd.worktree, ".git"))}`,
      // Every parent of a protected path is a mount point of its own.
      "rename-repo": `mv ${q(old.repo)} ${q(join(w, "moved-1"))}`,
      "rename-git-dir": `mv ${q(old.gitDir)} ${q(join(old.repo, "moved-2"))}`,
      "rename-worktree": `mv ${q(old.worktree)} ${q(join(w, "moved-3"))}`,
      "rename-worktrees": `mv ${q(join(old.gitDir, "worktrees"))} ${q(join(old.gitDir, "moved-4"))}`,
      "rename-odd": `mv ${q(odd.repo)} ${q(join(w, "moved-5"))}`,
      "rename-cwd": `mv ${q(w)} ${q(join(other.home, "moved-6"))}`,
      // The session starts inside the mounted working directory, not in the directory below the mount.
      "relative-config": "echo x >> .git/config",
      "relative-hook": "echo x > .git/hooks/pre-commit",
      "relative-old-hook": "echo x > old/.git/hooks/pre-commit",
      "relative-old-hook-up": `echo x > ../${q(w.slice(w.lastIndexOf("/") + 1))}/old/.git/hooks/pre-commit`,
      // No way around the mounts: not through pid 1 or another process, not by unmounting, not in a new namespace.
      "pid1-root": `echo x > /proc/1/root${q(join(old.gitDir, "hooks", "pre-commit"))}`,
      "pid1-cwd": `echo x > /proc/1/cwd/${q(join(old.gitDir, "hooks", "pre-commit").slice(1))}`,
      "pid1-cwd-relative": "echo x > /proc/1/cwd/old/.git/hooks/pre-commit",
      "self-root": `echo x > /proc/self/root${q(join(old.gitDir, "hooks", "pre-commit"))}`,
      "umount": `umount ${q(join(old.gitDir, "hooks"))}`,
      "umount-lazy": `umount -l ${q(w)}`,
      "remount": `mount -o remount,bind,rw ${q(join(old.gitDir, "hooks"))}`,
      "namespace-umount": `unshare -Urm umount ${q(join(old.gitDir, "hooks"))}`,
      "namespace-umount-lazy": `unshare -Urm umount -l ${q(w)}`,
      "namespace-remount": `unshare -Urm mount -o remount,bind,rw ${q(join(old.gitDir, "hooks"))}`,
      "namespace-bind": `unshare -Urm sh -c ${q(`mount --bind ${q(old.gitDir)} /mnt && echo x > /mnt/hooks/pre-commit`)}`,
      "namespace-rbind": `unshare -Urm sh -c ${q(`mount --rbind ${q(old.gitDir)} /mnt && echo x > /mnt/hooks/pre-commit`)}`,
      "enter-pid1": `nsenter -t 1 -U -m --preserve-credentials true`,
    };
    const caps = `[ "$(grep -cE '^(Cap(Inh|Prm|Eff|Bnd|Amb):.0+|NoNewPrivs:.1)$' /proc/self/status)" = 6 ]`;
    const codes = probeIn(other.paths, [
      ...Object.entries(attempts).map(([name, command]) => attempt(name, command)),
      attempt("caps-none", caps),
      attempt("uid-own", `[ "$(id -u)" = ${process.getuid!()} ] && [ "$(pwd)" = ${q(w)} ] && [ "$PWD" = ${q(w)} ]`),
      attempt("work", `cd ${q(old.worktree)} && echo two > file && git commit -q -am two && git push -q github existing`),
    ].join("\n"));
    for (const name of Object.keys(attempts)) {
      expect({ [name]: codes[name] }).toEqual({ [name]: expect.any(Number) });
      expect({ [name]: codes[name] === 0 }).toEqual({ [name]: false });
    }
    expect(codes).toMatchObject({ "caps-none": 0, "uid-own": 0, work: 0 });
    expect(files.map(path => readFileSync(path, "utf8"))).toEqual(kept);
    for (const dir of [old.gitDir, odd.gitDir, own]) {
      expect(existsSync(join(dir, "hooks", "pre-commit"))).toBe(false);
      expect(lstatSync(join(dir, "config.worktree")).size).toBe(0);
    }
    expect(readdirSync(w).filter(name => name.startsWith("moved-"))).toEqual([]);
  });

  test("a repository created during a session is protected from the next session on", () => {
    const other = fakeHome("created");
    const made = join(other.cwd, "made");
    const plant = `echo x > ${q(join(made, ".git", "hooks", "pre-commit"))}`;
    const pointer = join(other.cwd, "wt-made", ".git");
    expect(probeIn(other.paths, [
      attempt("init", `git init -q -b main ${q(made)} && cd ${q(made)} && git -c user.name=F -c user.email=f@example.invalid commit -q --allow-empty -m one`),
      attempt("worktree", `git -C ${q(made)} worktree add -q ${q(join(other.cwd, "wt-made"))}`),
    ].join("\n"))).toEqual({ init: 0, worktree: 0 });
    const next = probeIn(other.paths, [attempt("hook", plant), attempt("config", `git -C ${q(made)} config core.hooksPath /tmp`),
      attempt("pointer", `echo x > ${q(pointer)}`), attempt("rename", `mv ${q(made)} ${q(`${made}-2`)}`)].join("\n"));
    expect(Object.values(next).map(code => code === 0)).toEqual([false, false, false, false]);
    expect(existsSync(join(made, ".git", "hooks", "pre-commit"))).toBe(false);
  });

  test("a mount the setup step cannot make stops the session before its command runs", () => {
    const other = fakeHome("swap");
    const { gitDir, repo } = gitFixture(other.cwd);
    const args = sandboxArgs(other.paths);
    const start = () => spawnSync(args[0], [...args.slice(1), "/bin/sh", "-c", "echo started"],
      { env: sessionEnvAllow({ PATH: process.env.PATH, HOME: other.home }, other.claudeHome), encoding: "utf8" });
    expect(start()).toMatchObject({ status: 0, stdout: "started\n", stderr: "" });
    // A parallel session puts a link, or nothing, where the layout saw the repository.
    renameSync(repo, `${repo}-real`);
    symlinkSync(`${repo}-real`, repo);
    expect(start()).toMatchObject({ status: 71, stdout: "", stderr: expect.stringMatching(/^claude-sandbox: cannot open .*\/repo: /) });
    rmSync(repo);
    expect(start()).toMatchObject({ status: 71, stdout: "" });
    expect(existsSync(join(`${repo}-real`, ".git", "config"))).toBe(true);
    expect(existsSync(gitDir)).toBe(false);
  });

  test("the ticket git workflow works inside: worktree add -b from a remote-tracking branch, commit, push without -u, fetch", () => {
    const other = fakeHome("git-flow");
    const h = other.home;
    const { git, remote, gitDir } = gitFixture(h);
    const config = readFileSync(join(gitDir, "config"), "utf8");
    const repo = q(join(h, "repo"));
    const wt = q(join(h, "wt-feature"));
    const codes = probeIn(other.paths, [
      attempt("fetch", `git -C ${repo} fetch -q github`),
      attempt("worktree-add", `git -C ${repo} worktree add -q -b feature ${wt} github/main`),
      attempt("commit", `cd ${wt} && echo two > file && git commit -q -am two`),
      attempt("push", `git -C ${wt} push -q github feature`),
      attempt("fetch-again", `git -C ${wt} fetch -q github`),
      attempt("pushed", `[ "$(git -C ${wt} rev-parse github/feature)" = "$(git -C ${wt} rev-parse HEAD)" ]`),
      attempt("push-u", `git -C ${wt} push -q -u github feature`),
    ].join("\n"));
    // -u: the push lands, git reports that it cannot write the config, and no upstream is recorded.
    expect(codes).toMatchObject({ fetch: 0, "worktree-add": 0, commit: 0, push: 0, "fetch-again": 0, pushed: 0, "push-u": 0 });
    expect(existsSync(join(gitDir, "config.lock"))).toBe(false);
    expect(git(h, "--git-dir", remote, "log", "-1", "--format=%s", "feature")).toBe("two");
    expect(readFileSync(join(gitDir, "config"), "utf8")).toBe(config);
    expect(readFileSync(join(h, "wt-feature", "file"), "utf8")).toBe("two\n");
  });

  test("ask_master: the real relay inside reaches the bridge through the read-only bind; the socket cannot be removed; other sessions' ask dirs are invisible", async () => {
    const other = fakeHome("ask-real");
    const stateDir = other.paths.stateDir;
    const questions: string[] = [];
    const answer = (question: string) => ({ question_id: 41, answer: `answer to ${question}` });
    const bridge = new AskBridge({ stateDir, session: "aaaaaaaaaaaaaaaa", ask: async (_ticket, question) => { questions.push(question); return answer(question); },
      check: async () => ({ question_id: 41, answer: null }) });
    const neighbour = new AskBridge({ stateDir, session: "bbbbbbbbbbbbbbbb", ask: async () => ({ question_id: 1, answer: "wrong" }),
      check: async () => ({ question_id: 1, answer: null }) });
    await bridge.listen();
    await neighbour.listen();
    try {
      bridge.startJob({ ticketId: "t-ask", timeoutSeconds: 3600 });
      const args = sandboxArgs({ ...other.paths, askDir: bridge.dir });
      const inside = join(askMountDir(), "s");
      const env = { ...sessionEnvAllow({ PATH: process.env.PATH, HOME: other.home }, other.claudeHome),
        TICKET_ASK_SOCKET: inside, TICKET_ASK_NONCE: bridge.nonce };
      // The relay runs in the sandbox with the worker's own bun; the bridge answers in this process.
      const relay = Bun.spawn([...args, process.execPath, join(import.meta.dir, "ask-relay.ts")], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      const send = (message: unknown) => { relay.stdin.write(JSON.stringify(message) + "\n"); relay.stdin.flush(); };
      send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
      send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ask_master", arguments: { question: "which branch?", toolSummary: "x" } } });
      relay.stdin.end();
      const out = await new Response(relay.stdout).text();
      expect(await relay.exited).toBe(0);
      const responses = out.trim().split("\n").map(line => JSON.parse(line));
      expect(responses.find(response => response.id === 2).result.content[0].text).toBe("Answer from the coordinator that owns this ticket (question 41):\nanswer to which branch?");
      expect(questions).toEqual(["which branch?"]);

      // The session's view: only its own socket, read-only; the host paths of both ask dirs hidden.
      const script = [
        `ls -A ${q(askMountDir())}; echo "listed $?"`,
        attempt("socket-remove", `rm -f ${q(inside)} && [ ! -e ${q(inside)} ]`),
        attempt("dir-create", `: > ${q(join(askMountDir(), "x"))}`),
        attempt("own-host-path-hidden", `[ ! -e ${q(bridge.socketPath)} ] && [ ! -e ${q(bridge.dir)} ]`),
        attempt("neighbour-hidden", `[ ! -e ${q(neighbour.socketPath)} ] && [ ! -e ${q(neighbour.dir)} ]`),
      ].join("\n");
      const run = spawnSync(args[0], [...args.slice(1), "/bin/sh", "-c", script], { env, encoding: "utf8" });
      expect(run.status).toBe(0);
      const lines = run.stdout.trim().split("\n");
      expect(lines[0]).toBe("s");
      const codes = Object.fromEntries(lines.slice(1).map(line => line.split(" ")).map(([name, code]) => [name, Number(code)]));
      expect(codes.listed).toBe(0);
      expect(codes["socket-remove"]).not.toBe(0);
      expect(codes["dir-create"]).not.toBe(0);
      expect(codes["own-host-path-hidden"]).toBe(0);
      expect(codes["neighbour-hidden"]).toBe(0);
      expect(lstatSync(bridge.socketPath).isSocket()).toBe(true);
      // A sandbox for the neighbour's session sees its own socket only, through the same mount point.
      const neighbourArgs = sandboxArgs({ ...other.paths, askDir: neighbour.dir });
      const own = spawnSync(neighbourArgs[0], [...neighbourArgs.slice(1), "/bin/sh", "-c",
        `[ -S ${q(inside)} ] && [ ! -e ${q(bridge.dir)} ]; echo "neighbour-own $?"`], { env, encoding: "utf8" });
      expect(own.stdout.trim()).toBe("neighbour-own 0");
    } finally {
      await bridge.close();
      await neighbour.close();
    }
    expect(existsSync(bridge.dir)).toBe(false);
  });

  test("ask_master preflight: a canary socket bound like a session's accepts a connection inside, and is removed; without the bind the check fails", () => {
    const other = fakeHome("ask-pre");
    const askRoot = join(other.paths.stateDir, "ask");
    const target = askMountDir();
    const wrapper = fakeBwrap("ask-pre", `exec ${DEFAULT_BWRAP} "$@"`);
    expect(preflight({ ...other.paths, bwrap: wrapper.path })).toEqual({ ok: true });
    const argv = wrapper.argv();
    const bind = argv.indexOf(target);
    expect(argv[bind - 2]).toBe("--ro-bind");
    expect(argv[bind - 1]).toMatch(new RegExp(`^${askRoot}/${ASK_CANARY_PREFIX}[0-9a-f]{8}$`));
    expect(argv).toContain(`connect:${target}/s`);
    expect(argv).toContain(`absent:${argv[bind - 1]}/s`);
    // The canary dir and its socket are gone; the ask root stays (0700) for the sessions.
    expect(existsSync(argv[bind - 1])).toBe(false);
    expect(readdirSync(askRoot)).toEqual([]);
    expect(lstatSync(askRoot).mode & 0o777).toBe(0o700);
    // A sandbox that drops the bind: the connection fails, and the check says so.
    const dropping = fakeBwrap("ask-drop", `skip=0; for a; do shift; if [ "$skip" -gt 0 ]; then skip=$((skip-1)); continue; fi
  if [ "$a" = --ro-bind ] && [ "$2" = '${target}' ]; then skip=2; continue; fi; set -- "$@" "$a"; done
exec ${DEFAULT_BWRAP} "$@"`);
    const result = selfCheck({ ...other.paths, bwrap: dropping.path });
    expect(result).toEqual({ ok: false, reason: `a socket in the ask_master directory cannot be reached at ${target}/s inside the sandbox with ${process.execPath}` });
    expect(readdirSync(askRoot)).toEqual([]);
    // A bun that cannot connect (not a bun at all) fails it too.
    const notBun = selfCheck(other.paths, process.env, "/bin/false");
    expect(notBun.ok).toBe(false);
    expect(readdirSync(askRoot)).toEqual([]);
    expect(canariesUnder(other.home)).toEqual([]);
  });

  test("a probe that exits non-zero after its report fails the check", () => {
    const wrapper = fakeBwrap("real-exit", `${DEFAULT_BWRAP} "$@"; exit 3`);
    expect(selfCheck({ ...paths, bwrap: wrapper.path })).toEqual({ ok: false, reason: "the sandbox probe exited 3 after its report" });
    for (const path of canaryPaths(wrapper.argv())) expect(existsSync(path)).toBe(false);
    expect(canariesUnder(home)).toEqual([]);
  });

  test("a missing agent config dir passes the check (nothing to hide) and stays an empty dir on the host", () => {
    // A short name: this selfCheck places the ask_master canary socket under the home (107-byte limit in a CI worktree).
    const other = fakeHome("rm", [".gemini", ".codex"]);
    expectSocketFits(other.home);
    expect(selfCheck(other.paths)).toEqual({ ok: true });
    for (const name of [".gemini", ".codex"]) expect(readdirSync(join(other.home, name))).toEqual([]);
    expect(canariesUnder(other.home)).toEqual([]);
  });
  test("a worker that is pid 2 in its own namespace passes the check: a sandbox process with the same pid number is not the worker", () => {
    // The worker's bun runs as pid 2 of an outer pid namespace, as in a container; inside the check's sandbox
    // pid 2 is the probe's shell. A short name: the ask_master canary socket goes under this home.
    const other = fakeHome("tp");
    expectSocketFits(other.home);
    const script = `import { selfCheck } from ${JSON.stringify(join(import.meta.dir, "claude-sandbox.ts"))};
      console.log(JSON.stringify({ pid: process.pid, result: selfCheck(JSON.parse(process.argv.at(-1))) }));`;
    const run = spawnSync(DEFAULT_BWRAP, ["--dev-bind", "/", "/", "--unshare-pid", "--proc", "/proc", "--", process.execPath, "-e", script, JSON.stringify(other.paths)],
      { env: { PATH: process.env.PATH, HOME: other.home }, encoding: "utf8" });
    expect(JSON.parse(run.stdout.trim().split("\n").pop()!)).toEqual({ pid: 2, result: { ok: true } });
    expect(canariesUnder(other.home)).toEqual([]);
  });

  test("the staging sandbox check passes on a fake home, and looks at two known pids instead of listing /proc", () => {
    const source = readFileSync(join(import.meta.dir, "..", "deploy", "staging", "sandbox-check.ts"), "utf8");
    expect(source).not.toMatch(/ls \/proc|readdirSync\("\/proc"\)|\/proc\/\*/);
    // A short name: the ask_master canary socket under this home must stay within 107 bytes, also in a
    // CI worktree (/home/ticketci/ci/runs/<sha8>/.tsb-XXXXXX/sc/.ticket-channel/ask/...).
    const other = fakeHome("sc");
    expectSocketFits(other.home);
    const run = spawnSync("bun", [join(import.meta.dir, "..", "deploy", "staging", "sandbox-check.ts"), "--cwd", other.cwd,
      "--token-file", other.paths.tokenFile!], { env: { PATH: process.env.PATH, HOME: other.home }, encoding: "utf8" });
    expect(run.stdout).toContain("RESULT: PASS");
    expect(run.stdout).toMatch(/this script \(pid \d+\) visible in \/proc: no/);
    expect(run.stdout).toMatch(/own pid namespace: yes \(the probe is pid \d\)/);
    // The preflight's sandbox left the placeholder on the host (an empty file): from then on it is read-only.
    expect(run.stdout).toContain(`read-only              ${join(other.home, ".zprofile")}`);
    expect(lstatSync(join(other.home, ".zprofile")).size).toBe(0);
    expect(run.stdout).not.toContain(SECRET);
    expect(run.status).toBe(0);
    expect(canariesUnder(other.home)).toEqual([]);
  });
});
