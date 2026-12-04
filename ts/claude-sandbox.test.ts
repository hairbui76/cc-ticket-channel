import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_BWRAP, EXIT_SANDBOX_UNAVAILABLE, PROC_TREE_MARKER, preflight, sandboxArgs, sandboxEnabled, sandboxLayout,
  selfCheck, sessionEnvAllow, type SandboxPaths,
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
const READ_ONLY = [".local", ".bun/bin", ".gitconfig", ".profile", ".bashrc", ".zshrc", ".config/systemd", "ctc-runtime"];
const SECRET = "fixture-secret-value";

/** A fake HOME with every listed path holding a marker value, plus a project and the worker's config dir. */
function fakeHome(name: string, skip: string[] = []) {
  const home = join(fixture, name);
  for (const dir of HIDDEN_DIRS) if (!skip.includes(dir)) {
    mkdirSync(join(home, dir), { recursive: true });
    writeFileSync(join(home, dir, "secret"), SECRET);
  }
  for (const file of HIDDEN_FILES) if (!skip.includes(file)) {
    mkdirSync(join(home, file, ".."), { recursive: true });
    writeFileSync(join(home, file), SECRET);
  }
  for (const path of READ_ONLY) if (!skip.includes(path)) {
    if (path.startsWith(".") && !path.includes("/") && path !== ".local") writeFileSync(join(home, path), "# fixture\n");
    else { mkdirSync(join(home, path), { recursive: true }); writeFileSync(join(home, path, "kept"), "kept\n"); }
  }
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

describe("sandboxArgs", () => {
  test("builds the argv in order: namespaces, masked dirs, masked files, config dir, read-only paths, chdir", () => {
    const { home, claudeHome, cwd, paths } = fakeHome("order");
    const extra = join(fixture, "order-extra");
    mkdirSync(extra);
    const args = sandboxArgs({ ...paths, hide: [extra, join(fixture, "order-missing")], bwrap: "/opt/bwrap" });
    expect(args).toEqual([
      ...systemPrefix("/opt/bwrap"),
      ...HIDDEN_DIRS.flatMap(dir => ["--tmpfs", join(home, dir)]), "--tmpfs", extra,
      ...HIDDEN_FILES.flatMap(file => ["--ro-bind", "/dev/null", join(home, file)]),
      "--bind", claudeHome, claudeHome,
      ...READ_ONLY.flatMap(path => ["--ro-bind", join(home, path), join(home, path)]),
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
  test("on by default; off with --no-sandbox or TICKET_CLAUDE_SANDBOX=off; other values refused", () => {
    expect(sandboxEnabled({}, {})).toBe(true);
    expect(sandboxEnabled({}, { TICKET_CLAUDE_SANDBOX: "on" })).toBe(true);
    expect(sandboxEnabled({}, { TICKET_CLAUDE_SANDBOX: "off" })).toBe(false);
    expect(sandboxEnabled({ "no-sandbox": true }, { TICKET_CLAUDE_SANDBOX: "on" })).toBe(false);
    expect(() => sandboxEnabled({}, { TICKET_CLAUDE_SANDBOX: "maybe-secret" })).toThrow("TICKET_CLAUDE_SANDBOX must be on or off");
    expect(EXIT_SANDBOX_UNAVAILABLE).toBe(5);
  });
});

describe("preflight", () => {
  test("a bogus bwrap path is not ok, with the reason", () => {
    const { paths } = fakeHome("bogus");
    const result = preflight({ ...paths, bwrap: join(fixture, "no-such-bwrap") });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain(`bwrap not found or not executable at ${join(fixture, "no-such-bwrap")}`);
  });

  test("a bwrap that fails reports its exit, not ok", () => {
    const { paths } = fakeHome("failing");
    const fake = join(fixture, "failing-bwrap");
    writeFileSync(fake, "#!/bin/sh\necho 'bwrap: setting up uid map: Permission denied' >&2\nexit 1\n", { mode: 0o755 });
    const result = preflight({ ...paths, bwrap: fake });
    expect(result).toEqual({ ok: false, reason: expect.stringContaining("bwrap failed (exit 1): bwrap: setting up uid map: Permission denied") });
  });

  test("a layout the sandbox refuses is not ok", () => {
    const { home, paths } = fakeHome("refused");
    expect(selfCheck({ ...paths, cwd: join(home, ".gnupg") })).toEqual({ ok: false, reason: expect.stringContaining("inside the hidden path") });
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
    const lines = [
      ...HIDDEN_DIRS.map(dir => `[ -z "$(ls -A ${quoted(join(home, dir))} | grep -v '^claude-worker-home$')" ]; echo "dir:${dir} $?"`),
      ...HIDDEN_FILES.map(file => `[ "$(head -c 1 ${quoted(join(home, file))} 2>/dev/null | wc -c)" -eq 0 ]; echo "file:${file} $?"`),
      `[ ! -e ${quoted(paths.tokenFile!)} ]; echo "token $?"`,
      `[ -r ${quoted(join(home, ".bashrc"))} ] && [ -r ${quoted(join(home, ".local", "kept"))} ] && [ -r ${quoted(join(home, "ctc-runtime", "kept"))} ]; echo "kept $?"`,
      `[ -r README ]; echo "cwd $?"`,
      `echo x > ${quoted(join(claudeHome, "written"))}; echo "config-write $?"`,
      `echo x > ${quoted(join(cwd, "written"))}; echo "cwd-write $?"`,
      `(echo x > ${quoted(join(home, ".local", "written"))}) 2>/dev/null; echo "local-write $?"`,
      `(echo x >> ${quoted(join(home, ".bashrc"))}) 2>/dev/null; echo "bashrc-write $?"`,
      `echo x > /tmp/sandbox-tmp-write; echo "tmp-write $?"`,
      `[ ! -e /proc/${process.pid} ]; echo "worker-pid-hidden $?"`,
      `[ -z "$(ls -A /run/user)" ]; echo "run-user-empty $?"`,
      `awk 'BEGIN { for (k in ENVIRON) if (k ~ /^TICKET_/ || k == "SSH_AUTH_SOCK" || k == "FOO_TOKEN") bad = 1; exit bad }'; echo "env-filtered $?"`,
      `[ "$TMPDIR" = /tmp ] && [ "$CLAUDE_CONFIG_DIR" = ${quoted(claudeHome)} ] && [ -n "$CLAUDE_CODE_OAUTH_TOKEN" ]; echo "env-set $?"`,
    ];
    const codes = probe(lines.join("\n"), {
      PATH: process.env.PATH, HOME: home, CLAUDE_CODE_OAUTH_TOKEN: "oauth-fixture",
      TICKET_ACTOR: "a", SSH_AUTH_SOCK: "/run/ssh", FOO_TOKEN: "x",
    });
    for (const dir of HIDDEN_DIRS) expect(codes[`dir:${dir}`]).toBe(0);
    for (const file of HIDDEN_FILES) expect(codes[`file:${file}`]).toBe(0);
    expect(codes).toMatchObject({
      token: 0, kept: 0, cwd: 0, "config-write": 0, "cwd-write": 0, "tmp-write": 0,
      "worker-pid-hidden": 0, "run-user-empty": 0, "env-filtered": 0, "env-set": 0,
    });
    expect(codes["local-write"]).not.toBe(0);
    expect(codes["bashrc-write"]).not.toBe(0);
    expect(readFileSync(join(claudeHome, "written"), "utf8")).toBe("x\n");
    expect(existsSync(join(cwd, "written"))).toBe(true);
    expect(existsSync("/tmp/sandbox-tmp-write")).toBe(false);
    // The masks are in the sandbox only: the host files are untouched.
    expect(readFileSync(join(home, ".claude", "secret"), "utf8")).toBe(SECRET);
  });

  test("selfCheck and preflight pass on the fake home", () => {
    expect(selfCheck(paths, { PATH: process.env.PATH, HOME: home, TICKET_ACTOR: "a" })).toEqual({ ok: true });
    expect(preflight(paths)).toEqual({ ok: true });
  });
});
