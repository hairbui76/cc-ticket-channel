import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, chownSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CANARY_PREFIX, DEFAULT_BWRAP, EXIT_SANDBOX_UNAVAILABLE, PROC_TREE_MARKER, describeSandbox, preflight, removeStaleCanaries, sandboxArgs,
  sandboxEnabled, sandboxLayout, selfCheck, sessionEnvAllow, type SandboxPaths,
} from "./claude-sandbox";
import { ProcTree } from "./proc-tree";

// Fixtures live in the worktree, not /tmp: /tmp is an empty tmpfs inside the sandbox.
const root = join(import.meta.dir, "..", ".test-sandbox");
mkdirSync(root, { recursive: true });
const fixture = mkdtempSync(join(root, "run-"));
afterAll(() => rmSync(fixture, { recursive: true, force: true }));

const HIDDEN_DIRS = [".claude", ".codex", ".gemini", ".ticket-channel", ".config/ticket-channel", ".config/rclone", ".gnupg",
  ".cache/claude", ".cache/claude-cli-nodejs", ".cache/antigravity", ".cache/rclone", "agy-staging", "staging"];
const HIDDEN_FILES = [".claude.json", ".claude.json.backup", ".google_authenticator", ".bash_history", ".viminfo",
  ".ssh/ticket_tunnel", ".ssh/ticket_tunnel.pub", ".ssh/authorized_keys"];
/** ~/.claude.json* backups the layout finds by name, after the listed files (sorted). */
const GLOB_FILES = [".claude.json.bak-x", ".claude.json.old"];
/** In argv order; ~/.ssh/github_ed25519 is listed too but lies inside ~/.ssh, so it is not bound on its own. */
const READ_ONLY = [".local", ".bun/bin", ".gitconfig", ".profile", ".bashrc", ".zshrc", ".config/systemd", "ctc-runtime",
  ".ssh", ".config/ticket-test"];
const READ_ONLY_FILES = [".gitconfig", ".profile", ".bashrc", ".zshrc"];
/** The masked files that lie inside ~/.ssh: re-applied after its read-only bind. */
const SSH_MASKED = HIDDEN_FILES.filter(file => file.startsWith(".ssh/"));
const SECRET = "fixture-secret-value";
const PUSH_KEY = "fixture-push-key";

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
    if (READ_ONLY_FILES.includes(path)) writeFileSync(join(home, path), "# fixture\n");
    else { mkdirSync(join(home, path), { recursive: true }); writeFileSync(join(home, path, "kept"), "kept\n"); }
  }
  if (!skip.includes(".ssh")) {
    writeFileSync(join(home, ".ssh", "github_ed25519"), PUSH_KEY, { mode: 0o600 });
    writeFileSync(join(home, ".ssh", "config"), "Host fixture\n");
    writeFileSync(join(home, ".ssh", "known_hosts"), "fixture.invalid ssh-ed25519 AAAA\n");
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

function systemPrefix(bwrap = DEFAULT_BWRAP) {
  const prefix = [bwrap, "--die-with-parent", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try",
    "--bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp"];
  if (existsSync("/var/tmp")) prefix.push("--tmpfs", "/var/tmp");
  prefix.push("--tmpfs", "/dev/shm");
  if (existsSync("/run/user")) prefix.push("--tmpfs", "/run/user");
  if (existsSync("/run/lxd-installer.socket")) prefix.push("--ro-bind", "/dev/null", "/run/lxd-installer.socket");
  return prefix;
}

// Rule: tests prove visibility only with files in the fake HOME or canaries they create themselves;
// they never open, stat or list a real secret. These helpers look at the fake HOME and at the exact
// canary paths a self-check run passed to bwrap.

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

describe("sandboxArgs", () => {
  test("builds the argv in order: namespaces, masked dirs, masked files, config dir, read-only paths, chdir", () => {
    const { home, claudeHome, cwd, paths } = fakeHome("order");
    const extra = join(fixture, "order-extra");
    mkdirSync(extra);
    const args = sandboxArgs({ ...paths, hide: [extra, join(fixture, "order-missing")], bwrap: "/opt/bwrap" });
    expect(args).toEqual([
      ...systemPrefix("/opt/bwrap"),
      ...HIDDEN_DIRS.flatMap(dir => ["--tmpfs", join(home, dir)]), "--tmpfs", extra,
      ...[...HIDDEN_FILES, ...GLOB_FILES].flatMap(file => ["--ro-bind", "/dev/null", join(home, file)]),
      "--bind", claudeHome, claudeHome,
      ...READ_ONLY.flatMap(path => ["--ro-bind", join(home, path), join(home, path),
        ...(path === ".ssh" ? SSH_MASKED.flatMap(file => ["--ro-bind", "/dev/null", join(home, file)]) : [])]),
      "--chdir", cwd, "--",
    ]);
    expect(args).toContain("--unshare-pid");
    expect(args).toContain("--die-with-parent");
    expect(args.slice(args.indexOf("--proc"), args.indexOf("--proc") + 2)).toEqual(["--proc", "/proc"]);
  });

  test("skips paths that do not exist, so bwrap never creates mount points on the host", () => {
    const skip = [".codex", ".gemini", ".gnupg", ".viminfo", ".ssh/authorized_keys", ".zshrc", "ctc-runtime", "staging"];
    const { home, paths } = fakeHome("missing", skip);
    const args = sandboxArgs({ ...paths, hide: [join(home, "not-there")] });
    for (const path of [...skip, "not-there"]) expect(args).not.toContain(join(home, path));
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
    for (const name of matched) expect(args).toContain(`--ro-bind\n/dev/null\n${join(home, name)}\n`);
    // A file created later is masked by the next call: the glob runs at sandboxArgs time.
    writeFileSync(join(home, ".claude.json.later"), SECRET);
    expect(sandboxArgs(paths).join("\n")).toContain(`--ro-bind\n/dev/null\n${join(home, ".claude.json.later")}\n`);
    // No backups (and no ~/.claude.json): nothing is mounted for them.
    const bare = fakeHome("glob-none", [".claude.json", ".claude.json.backup", ...GLOB_FILES]);
    expect(sandboxArgs(bare.paths).filter(arg => arg.includes(".claude.json"))).toEqual([]);
  });

  test("~/.ssh and ~/.config/ticket-test are read-only, the ssh masks stay, a push key linked out of ~/.ssh is bound read-only", () => {
    const { home, paths } = fakeHome("ssh");
    const layout = sandboxLayout(paths);
    expect(layout.readOnly).toEqual(expect.arrayContaining([join(home, ".ssh"), join(home, ".config", "ticket-test")]));
    expect(layout.readOnly).not.toContain(join(home, ".ssh", "github_ed25519"));
    const args = sandboxArgs(paths);
    const bind = args.lastIndexOf(join(home, ".ssh"));
    expect(args.slice(bind - 2, bind + 1 + 3 * SSH_MASKED.length)).toEqual(["--ro-bind", join(home, ".ssh"), join(home, ".ssh"),
      ...SSH_MASKED.flatMap(file => ["--ro-bind", "/dev/null", join(home, file)])]);
    const keys = join(fixture, "ssh-keys");
    mkdirSync(keys);
    writeFileSync(join(keys, "github_ed25519"), PUSH_KEY);
    rmSync(join(home, ".ssh", "github_ed25519"));
    symlinkSync(join(keys, "github_ed25519"), join(home, ".ssh", "github_ed25519"));
    expect(sandboxArgs(paths).join(" ")).toContain(`--ro-bind ${join(keys, "github_ed25519")} ${join(keys, "github_ed25519")}`);
  });

  test("masks a token file outside the masked dirs, but not one already inside them", () => {
    const { home, paths } = fakeHome("token");
    const outside = join(home, "keys", "actor.token");
    mkdirSync(join(home, "keys"));
    writeFileSync(outside, SECRET);
    const args = sandboxArgs({ ...paths, tokenFile: outside });
    expect(args.join(" ")).toContain(`--ro-bind /dev/null ${outside}`);
    expect(sandboxArgs(paths)).not.toContain(paths.tokenFile);
  });

  test("uses real paths, and re-applies a mask that lies below a read-only path", () => {
    const { home, paths } = fakeHome("nested");
    const real = join(fixture, "nested-claude-real");
    mkdirSync(real);
    rmSync(join(home, ".claude"), { recursive: true });
    symlinkSync(real, join(home, ".claude"));
    const secret = join(home, ".local", "share", "secret-dir");
    mkdirSync(secret, { recursive: true });
    const args = sandboxArgs({ ...paths, hide: [secret] });
    expect(args.join(" ")).toContain(`--tmpfs ${real}`);
    const bind = args.lastIndexOf(join(home, ".local"));
    expect(args.slice(bind + 1, bind + 3)).toEqual(["--tmpfs", secret]);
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
      TMPDIR: "/var/x", UNSET: undefined,
    });
    expect(sessionEnvAllow(env, "/state/claude-worker-home")).toEqual({
      PATH: "/usr/bin", HOME: "/home/u", USER: "u", LOGNAME: "u", SHELL: "/bin/bash", LANG: "C.UTF-8", LC_ALL: "C", TZ: "UTC", TERM: "xterm",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-fixture", ANTHROPIC_BASE_URL: "https://api.invalid", HTTPS_PROXY: "http://proxy.invalid:3128",
      no_proxy: "localhost", NODE_EXTRA_CA_CERTS: "/etc/ca.pem", [PROC_TREE_MARKER]: "fixture-tag",
      CLAUDE_CONFIG_DIR: "/state/claude-worker-home", TMPDIR: "/tmp", DISABLE_AUTOUPDATER: "1",
    });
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
    // Every path the probe tests is a canary of this run (same nonce), except the env and /proc checks.
    const nonce = canaryPaths(specs)[0].split("/").pop()!.slice(CANARY_PREFIX.length).split("-")[0];
    for (const spec of specs) {
      const [kind, ...rest] = spec.split(":");
      const path = rest.join(":");
      if (kind === "env") expect(path).toBe("");
      else if (kind === "proc") expect(path).toBe(String(process.pid));
      else expect(path.split("/").pop()!.startsWith(`${CANARY_PREFIX}${nonce}-`)).toBe(true);
    }
    const byKind = (kind: string) => specs.filter(spec => spec.startsWith(`${kind}:`)).map(spec => spec.slice(kind.length + 1));
    const dirOf = (path: string) => path.slice(0, path.lastIndexOf("/"));
    expect(byKind("absent").map(dirOf)).toEqual(expect.arrayContaining(HIDDEN_DIRS.map(dir => join(home, dir))));
    expect(byKind("masked").map(dirOf).sort()).toEqual([home, join(home, ".ssh")].sort());
    expect(byKind("present").map(dirOf)).toEqual([cwd]);
    expect(byKind("writable").map(dirOf)).toEqual([claudeHome]);
    expect(byKind("readonly").map(dirOf)).toEqual([".local", ".bun/bin", ".config/systemd", "ctc-runtime", ".ssh", ".config/ticket-test"]
      .map(dir => join(home, dir)));
    // Each masked-file canary is masked like a hidden file (/dev/null bound on it).
    for (const path of byKind("masked")) expect(argv.join("\n")).toContain(`--ro-bind\n/dev/null\n${path}`);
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
      for (const dir of [home, join(home, ".ssh")]) expect(result.reason).toContain(`a file hidden in ${dir} is readable inside the sandbox`);
      for (const dir of [".local", ".ssh", ".config/ticket-test"]) expect(result.reason).toContain(`${join(home, dir)} is writable inside the sandbox`);
      expect(result.reason).toContain("the worker's process is visible");
      expect(result.reason).not.toContain(`${claudeHome} is not writable`);
      expect(result.reason).not.toContain("working directory");
      expect(result.reason).not.toContain("cannot remove");
    }
    // The probe ran on the host: it created the config-dir and read-only canaries there; all are gone.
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
    for (const path of stale) writeFileSync(path, "stale\n");
    const similar = join(home, ".gnupg", ".sbx-canary-0123456789abcdef-x");
    writeFileSync(similar, "old prefix\n");
    const fake = fakeBwrap("stale-check", "exit 1");
    expect(selfCheck({ ...paths, bwrap: fake.path }).ok).toBe(false);
    for (const path of stale) expect(existsSync(path)).toBe(false);
    expect(existsSync(similar)).toBe(true);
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
      ...[...HIDDEN_FILES, ...GLOB_FILES].map(file => `[ "$(head -c 1 ${quoted(join(home, file))} 2>/dev/null | wc -c)" -eq 0 ]; echo "file:${file} $?"`),
      `[ "$(cat ${quoted(join(home, ".ssh", "github_ed25519"))})" = ${PUSH_KEY} ] && [ -s ${quoted(join(home, ".ssh", "config"))} ] && [ -s ${quoted(join(home, ".ssh", "known_hosts"))} ] && [ -s ${quoted(join(home, ".config", "ticket-test", "database-url"))} ]; echo "ssh-readable $?"`,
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
});
