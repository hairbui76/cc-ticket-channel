// The git protections of the Claude sandbox (ts/claude-sandbox.ts), made by a small setup step inside the
// namespaces that bwrap has built. bwrap refuses more than 9000 arguments (MAX_ARGS in bubblewrap.c; the command and
// whatever --args adds count too), and every repository needs about six mounts of three arguments each.
//
// The chain, all in one process (pid 2 of the sandbox; each step execs the next):
//   setpriv --pdeathsig KILL -- bwrap <options> --unshare-user --uid 0 --gid 0 --cap-add ... --chdir / --
//     perl -e HELPER <cwd> <number of plan arguments> <plan>...
//     unshare --user --map-user=<uid> --map-group=<gid> --keep-caps --
//     setpriv --pdeathsig KILL <drop every capability set> -- <the session's command>
// Why this is as tight as bwrap's own mounts:
// - there is ONE mount namespace, the one bwrap made. A helper that unshared another one would leave bwrap's pid 1
//   in a namespace without these mounts, open to the session through /proc/1/root;
// - the helper is root only in bwrap's first user namespace, which owns the mount namespace. The session runs in a
//   second one, as its own uid and without capabilities, so it can neither unmount nor remount. bwrap itself ends in
//   the same two levels when it is not given --uid 0 (it needs them for devpts). pid 1 stays in the first level,
//   so the session cannot look into it (/proc/1/root, /proc/1/cwd, /proc/1/fd);
// - bwrap and the helper stand in / until every mount is made, and only then does the helper enter the working
//   directory: a directory entered before it was bound onto itself would still show the unprotected mount below;
// - a path is opened without following any link, and the mount is made from that open file onto that same file, so
//   nothing can be swapped in between. A mount that cannot be made stops the session (exit HELPER_FAILED).
// The helper loads no perl module and reads no file, and the programs are named by absolute paths.
import { accessSync, constants } from "node:fs";

export const PERL = "/usr/bin/perl";
export const UNSHARE = "/usr/bin/unshare";
/** The helper's exit status when it could not make a mount. Its message starts with HELPER_PREFIX. */
export const HELPER_FAILED = 71;
export const HELPER_PREFIX = "claude-sandbox:";

/**
 * bind: the directory bound onto itself (a pin). readOnly: an existing path bound onto itself, read-only.
 * emptyFile, emptyDir: the same for a missing one, which is created empty first (on the host, like a bwrap mount point).
 */
export type GitMount = { kind: "bind" | "readOnly" | "emptyFile" | "emptyDir"; path: string };
const LETTER = { bind: "b", readOnly: "r", emptyFile: "f", emptyDir: "d" } as const;

/** bubblewrap's MAX_ARGS, less what the caller appends after the sandbox argv (the claude command, the probe). */
export const MAX_SANDBOX_ARGS = 9000 - 1000;
/** Mounts per session: half of the kernel's default fs.mount-max (100,000), which counts bwrap's own mounts too. */
export const MAX_GIT_MOUNTS = 50_000;
/** Bytes of sandbox arguments: the kernel allows 2 MB for arguments and environment together (8 MB stack). */
export const MAX_SANDBOX_BYTES = 1_000_000;
/** One argument may hold 128 KiB (MAX_ARG_STRLEN). */
const PLAN_ARG_BYTES = 100_000;

// Errors are compared by number, since perl's %! loads a module: 2 is ENOENT, 17 EEXIST. The system call numbers are
// the same on every architecture: 428 open_tree, 429 move_mount, 436 close_range, 437 openat2, 442 mount_setattr.
// Octal flags: 02000000 O_CLOEXEC, 010000000 O_PATH, 01|0100|0200 O_WRONLY|O_CREAT|O_EXCL; 4 is RESOLVE_NO_SYMLINKS.
// open_tree: 1 OPEN_TREE_CLONE; 0x1000 AT_EMPTY_PATH, 0x8000 AT_RECURSIVE; move_mount: 4|0x40 both ends are open files.
const HELPER = String.raw`
my $cwd = shift @ARGV;
my $args = shift @ARGV;
my $mask = umask 0;
my $empty = "";
my $rdonly = pack "QQQQ", 1, 0, 0, 0;
sub fail { my ($what, $path) = @_; my $error = "$!"; $path =~ s/[^ -~]/?/g; print STDERR "${HELPER_PREFIX} cannot $what $path: $error\n"; exit ${HELPER_FAILED}; }
sub openat2 { my ($path, $flags, $mode) = @_; return syscall(437, -100, $path, pack("QQQ", $flags | 02000000, $mode, 4), 24); }
sub done { syscall(436, $_[0], $_[0], 0) == 0 or fail("close", "a file"); }
my $last = "";
for my $line (map { split /\n/ } splice @ARGV, 0, $args) {
  $line =~ /\A([brfd])(\d+):(.+)\z/s or fail("read the plan for", $line);
  my ($kind, $shared, $rest) = ($1, $2, $3);
  $rest =~ s/%(0A|25)/chr hex $1/ge;
  my @parts = split m{/}, $last, -1;
  my $path = join "/", @parts[0 .. $shared - 1], $rest;
  $last = $path;
  my $fd = openat2($path, 010000000, 0);
  if ($fd < 0 && $! == 2 && $kind eq "f") {
    my $new = openat2($path, 01 | 0100 | 0200, 0444);
    if ($new >= 0) { done($new); } elsif ($! != 17) { fail("create", $path); }
    $fd = openat2($path, 010000000, 0);
  } elsif ($fd < 0 && $! == 2 && $kind eq "d") {
    my ($parent, $name) = $path =~ m{\A(.*)/([^/]+)\z}s;
    my $dir = openat2($parent, 010000000, 0);
    fail("open", $parent) if $dir < 0;
    mkdir "/proc/self/fd/$dir/$name", 0755 or $! == 17 or fail("create", $path);
    done($dir);
    $fd = openat2($path, 010000000, 0);
  }
  fail("open", $path) if $fd < 0;
  my $tree = syscall(428, $fd, $empty, 1 | 02000000 | 0x1000 | 0x8000);
  fail("copy the mount of", $path) if $tree < 0;
  if ($kind ne "b") {
    syscall(442, $tree, $empty, 0x1000 | 0x8000, $rdonly, 32) == 0 or fail("make read-only", $path);
  }
  syscall(429, $tree, $empty, $fd, $empty, 0x4 | 0x40) == 0 or fail("mount", $path);
  done($tree);
  done($fd);
}
umask $mask;
chdir $cwd or fail("enter", $cwd);
$ENV{PWD} = $cwd;
delete $ENV{PERL_BADLANG};
exec { $ARGV[0] } @ARGV or fail("run", $ARGV[0]);
`;

/**
 * The plan as arguments: one line per mount, parents before what lies in them, each path as the number of components
 * it shares with the line before plus the rest ("%" and newline escaped), packed into as few arguments as fit.
 */
function encodePlan(mounts: GitMount[]): string[] {
  const args: string[] = [];
  let chunk: string[] = [];
  let bytes = 0;
  let last: string[] = [];
  const sorted = mounts.map(mount => ({ letter: LETTER[mount.kind], parts: mount.path.split("/") }))
    .sort((a, b) => {
      for (let i = 0; i < a.parts.length && i < b.parts.length; i++) if (a.parts[i] !== b.parts[i]) return a.parts[i] < b.parts[i] ? -1 : 1;
      return a.parts.length - b.parts.length;
    });
  for (const { letter, parts } of sorted) {
    let shared = 0;
    while (shared < last.length && shared < parts.length - 1 && last[shared] === parts[shared]) shared++;
    const line = `${letter}${shared}:${parts.slice(shared).join("/").replaceAll("%", "%25").replaceAll("\n", "%0A")}`;
    const size = Buffer.byteLength(line) + 1;
    if (bytes + size > PLAN_ARG_BYTES) { args.push(chunk.join("\n")); chunk = []; bytes = 0; }
    chunk.push(line);
    bytes += size;
    last = parts;
  }
  if (chunk.length) args.push(chunk.join("\n"));
  return args;
}

/** bwrap's options and the command that make the mounts and then run the rest of the argv in cwd as uid and gid. */
export function gitMountArgs(mounts: GitMount[], cwd: string, setpriv: string, ids: { uid: number; gid: number }): string[] {
  for (const program of [PERL, UNSHARE]) {
    try { accessSync(program, constants.X_OK); } catch {
      throw new Error(`The sandbox needs ${program} to protect the git repositories (install perl-base and util-linux)`);
    }
  }
  const plan = encodePlan(mounts);
  return [
    // SYS_ADMIN makes the mounts; SETFCAP lets unshare map the helper's uid 0 to the session's uid (Linux 5.12).
    "--unshare-user", "--uid", "0", "--gid", "0", "--cap-add", "CAP_SYS_ADMIN", "--cap-add", "CAP_SETFCAP",
    // No perl warning on the session's stderr for a locale that is not installed; the helper removes the variable.
    "--setenv", "PERL_BADLANG", "0", "--chdir", "/", "--",
    PERL, "-e", HELPER, cwd, String(plan.length), ...plan,
    UNSHARE, "--user", `--map-user=${ids.uid}`, `--map-group=${ids.gid}`, "--keep-caps", "--",
    setpriv, "--pdeathsig", "KILL", "--ambient-caps=-all", "--inh-caps=-all", "--bounding-set=-all", "--",
  ];
}

/**
 * Refuse, with the numbers and the directory that causes them, an argv or a plan the sandbox could not start with.
 * busiest: the scanned directory with the most git repositories and worktrees.
 */
export function checkSandboxSize(args: string[], mounts: number, busiest?: { dir: string; repositories: number }): void {
  const bytes = args.reduce((sum, arg) => sum + Buffer.byteLength(arg) + 1, 0);
  const over = args.length > MAX_SANDBOX_ARGS ? `${args.length} bwrap arguments (the limit is ${MAX_SANDBOX_ARGS})`
    : mounts > MAX_GIT_MOUNTS ? `${mounts} mounts for git repositories (the limit is ${MAX_GIT_MOUNTS})`
    : bytes > MAX_SANDBOX_BYTES ? `${bytes} bytes of arguments (the limit is ${MAX_SANDBOX_BYTES})` : undefined;
  if (!over) return;
  throw new Error(`The sandbox would need ${over}`
    + (busiest ? `: ${busiest.dir} holds ${busiest.repositories} git repositories and worktrees; move old ones out of it` : ""));
}
