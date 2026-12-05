# Goal 13 design 1: contain Codex and Gemini/agy sessions (pid namespace or cgroup)

Status: built (Goal 14).

**As built.**
- The wrapper is `setpriv --pdeathsig KILL -- bwrap --die-with-parent --unshare-pid --dev-bind / / --proc /proc -- <agent argv>`
  (`ts/session-pidns.ts`). bwrap does not replace `setpriv`: setpriv stays outermost, so the worker's death
  kills bwrap, and `--die-with-parent` with the namespace init then takes the rest.
- The real binaries were verified inside this wrapper on 2026-12-05 (codex-cli 0.173 app-server
  `initialize` + `thread/start`, agy acp `initialize`; canaries gone), see deploy/staging/README.md.
- The preflight proves a new pid namespace: the probe's own pid is small (a namespace init's child) and
  `/proc/self/ns/pid` differs from the worker's. Readiness comes from the detached canary (a `setsid` sleep
  that holds a pipe open), which must be gone shortly after the wrapper exits. A "bwrap" that runs the command
  without a namespace fails both checks. Only a clean EOF on the pipe counts: a read error fails the check.
- The final sweep (`cleanDescendants`) repeats until two consecutive sweeps find nothing. A process the tree
  saw before stays a member, and is signalled, while it lives with the same start time, even when a walk of
  `/proc` omits it, so two walks that miss a live process cannot end the cleanup. The stop waits for the
  members in 50 ms steps until the grace deadline, not for the whole grace.
- The spine (outer bwrap, the namespace init, the agent) is recorded at first sight, with NSpid 2 (the agent is
  the init's first child) as the tie-break. Stop and timeout cleanup spare it and never kill an unowned pid.
- Exit 5 (`EXIT_SANDBOX_UNAVAILABLE`) is not restarted by the units; the switch and its warning are as
  designed below.

Code references are to `github/wip/g12-codex` (Codex) and `github/wip/g12-agy-ask` (agy,
Gemini); `ts/proc-tree.ts` and `ts/claude-sandbox.ts` are the same on `wip/g12-docs`. Probes ran on
worker2 on 2026-12-04. Anything marked **(unverified)** was not tested.

## Problem

Codex and agy/Gemini sessions are not sandboxed. Each worker starts one long-lived agent process and runs
every ticket in it:

- Codex: `setpriv --pdeathsig KILL -- codex app-server` with `detached: true` (`ts/codex-app-server.ts:273-282`).
- agy/Gemini: `agy acp ...` with `detached: true` (`ts/acp-client.ts:83-91`, called from `ts/gemini-worker.ts:538`).

Cleanup depends on `ProcTree`, which walks the parent links down from the worker. To catch
detached processes the worker makes itself a child subreaper (`ts/proc-tree.ts:58-65`). An adopted
process counts as the session's only when an earlier sweep saw it in the tree, or when it is still in
the root's session (`provable()`, `ts/proc-tree.ts:288-294`). Sweeps run once a second (`ts/proc-tree.ts:226-231`).
A process that calls `setsid` and loses its parent before the next sweep fails both tests. The worker
logs it as "left alone" (`ts/proc-tree.ts:204-206`) and never kills it. It outlives the stop or timeout cleanup
(`cleanDescendants`, `ts/codex-app-server.ts:751`, `ts/gemini-worker.ts:910`), and it outlives the agent
until the systemd unit stops. Claude sessions don't have this problem. They run in
`bwrap --die-with-parent --unshare-pid ...` (`ts/claude-sandbox.ts:476-479`). There, an orphan is
reparented to the namespace's init, and every process dies when the session ends.

## What these VMs allow (worker2)

All probes ran **inside the Claude worker's own bwrap sandbox**, which is how this session runs: pid 1 is
`bwrap`, and the AppArmor label is `bwrap (unconfined)`. So each nesting result below has one more
namespace level than production would. The host-level facts come from files the sandbox can read.

| Fact | Result |
|---|---|
| OS, kernel, systemd, bwrap | Ubuntu 24.04.5, 6.8.0-147, systemd 255 (`default-hierarchy=unified`), bubblewrap 0.9.0 |
| `kernel.apparmor_restrict_unprivileged_userns` | `1` (and `unprivileged_userns_clone=1`, `max_user_namespaces` very large) |
| Profile that lets bwrap create namespaces | `/etc/apparmor.d/bwrap`: `profile bwrap /usr/bin/bwrap flags=(unconfined) { userns, }`. It covers only `/usr/bin/bwrap`. An unprofiled program on the host fails (`deploy/systemd/README.md:411-416`, not re-probed from inside) |
| cgroup | v2 only (`cgroup2fs`, `nsdelegate`). The `user@1000.service` subtree is owned by `ubuntu`, with `cpu memory pids` delegated. The unit cgroups (`ticket-codex@worker2-codex.service`, ...) are owned by `ubuntu` and have `cgroup.kill`. **The units do not set `Delegate=`** |
| `bwrap --unshare-pid --die-with-parent --ro-bind / / -- /bin/true` | exit 0 |
| Detach test: `setsid sleep`, `nohup sh -c sleep`, double-fork `setsid sh -c 'sleep &'` inside `bwrap --die-with-parent --unshare-pid --dev-bind / / --proc /proc` | While the session runs, the orphans' parent is the namespace init, not the worker. 0 left after the session exits, 0 after SIGKILL of the namespace init, 0 (and no bwrap) after SIGKILL of the wrapper's parent |
| Nesting: `bwrap --unshare-all ...` (new user, pid, net, ipc, uts and cgroup namespaces) inside the wrapper | exit 0. Network gone (1 link), uid map `1000 0 1` |
| PTY inside the wrapper (`script -qec tty`) | `/dev/pts/0`, exit 0 |
| Side effects inside the wrapper | `NoNewPrivs: 1`, so `sudo` and other setuid programs fail. Root-owned files show as uid 65534. `/proc` shows only the namespace |
| `systemd-run --user --scope -- /bin/true` | **(unverified)**: "Failed to connect to bus" inside the Claude sandbox, which has an empty `/run/user` |
| Creating a sub-cgroup and moving a process into it | **(unverified)**: not probed, because it would change the cgroup of a production unit |

Every probe process was removed afterwards. A check of `ps` found no `sleep`, `script` or extra `bwrap`.

## Options

**A. Wrap the agent in a pid namespace with bwrap (no filesystem masking).**
`/usr/bin/bwrap --die-with-parent --unshare-pid --dev-bind / / --proc /proc -- <agent argv>`. bwrap
runs under `setpriv --pdeathsig KILL`, which stays outermost (see "As built").
- Inside the namespace, an orphan is reparented to the namespace init (an inner `bwrap`), which is part of
  the tree. The walk is then complete, and the gap in `provable()` no longer matters.
- When the agent exits, bwrap's init exits too and the kernel kills everything left. When the worker dies,
  `--die-with-parent` does the same (verified).
- It reuses what already works for Claude: the same binary and AppArmor profile, the bwrap TERM exemption
  (`ts/proc-tree.ts:13`), and the exit-5 preflight pattern.
- Cost: a user namespace changes what the agent sees. No-new-privileges is set, so there is no `sudo` or
  setuid. Root files appear as `nobody`, and `/proc` is private.
- Per-ticket cleanup (the agent stays alive) needs one change in proc-tree. `cleanDescendants(false)`
  spares only the root today. With bwrap in front, the root is the outer bwrap, so the cleanup would kill
  the namespace init and the agent. It must spare the whole spine: outer bwrap, then the init, then the agent.

**B. A cgroup per agent in the worker's own unit (`Delegate=yes`).**
The worker creates `<own cgroup>/agent-N`. A small `sh` wrapper writes `0` to that cgroup's
`cgroup.procs` and then `exec`s the agent, so every descendant is born inside. Ticket cleanup kills every
pid in `cgroup.procs` except the agent, and repeats until none are left. Agent exit triggers
`cgroup.kill` and `rmdir`.
- Membership is exact, and the agent sees no change.
- Leftovers sit inside the unit, so `KillMode=mixed` still kills them when the unit stops.
- Cost: a unit change (`Delegate=yes`, probably `DelegateSubgroup=` from systemd 254 so the worker
  itself lives in a leaf), a self-move wrapper, stale-cgroup cleanup at start, and a delegation preflight.
- It cannot be tested inside a Claude session, which has a cgroup namespace whose root is unwritable. It
  works only under a real delegated unit **(unverified)**.
- Weaker than A against a deliberate escape: one `echo $$ >` into another cgroup the user owns (such as
  `app.slice/cgroup.procs`) leaves the group, because `ubuntu` owns the common ancestor.

**C. `systemd-run --user --scope` per agent.** This is B with systemd creating the cgroup. The worker
needs the user D-Bus at runtime **(unverified)**. The scope lands in `app.slice`, outside the worker's
unit, so it survives a worker crash unless the worker links the two units or cleans up stale scopes. Per-ticket cleanup
still needs "everything but the agent". It brings B's costs and adds a D-Bus dependency, so it is rejected.

| | A: pid namespace | B: delegated cgroup |
|---|---|---|
| setsid, nohup, double fork | contained (verified) | contained (kernel semantics, not probed) |
| Deliberate escape | only through the user manager (`systemd-run --user` over D-Bus) or `ssh localhost`. `crontab` and `at` are setuid and blocked by no-new-privileges | the same, plus one write to another user-owned `cgroup.procs` |
| What the agent sees | user namespace: no setuid or sudo, root files as `nobody`, private `/proc` | unchanged |
| Deploy | none beyond the bwrap profile that Claude workers already need. Codex/Gemini units add exit 5 to `RestartPreventExitStatus` | `Delegate=` in two units, daemon-reload, restart |
| Testable inside a Claude session | yes (nested bwrap works) | no |

**Is a pid namespace alone enough?** Yes. The goal is process lifetime. Filesystem masking is a separate
and much larger problem, because Codex and agy need their own credentials and Codex has its own sandbox.
A cgroup kill is as strong against accidental detaching. It is weaker against a deliberate escape, and it
is not simpler in this fleet: it needs unit changes, delegation, and tests that run only under systemd.

## Nesting (option A)

- **Codex's own command sandbox.** Codex uses `/usr/bin/bwrap`; the profile's comment names it. A nested
  `bwrap --unshare-all` worked one level deeper than production would be. No-new-privileges is
  compatible with seccomp sandboxes, which need it anyway. **(unverified: the real Codex sandbox, its
  `workspace-write` mode with network off and on, and any Landlock or seccomp layer)**
- **Network.** Not unshared, so it is unchanged.
- **ACP and App Server stdio pipes.** bwrap passes the inherited fds 0, 1 and 2 through. Claude's
  stream-json already runs through bwrap in production.
- **ask_master relay socket.** A path-based Unix socket under `<state-dir>/ask/<hex>/s`. It stays reachable
  because `--dev-bind / /` keeps the host filesystem. The bridge checks no peer credentials
  (`git grep` finds no `SO_PEERCRED`); it uses a nonce.
- **git push over ssh.** This document's commit was pushed from inside the Claude bwrap, which has user and
  pid namespaces. `ssh-agent` and `/run/user` stay visible under A.
- **agy `--dangerously-skip-permissions`.** It only approves tool calls, so the namespace does not
  interact with it. **(unverified: anything inside agy that needs setuid or a browser-style sandbox)**
- **Behaviour change.** Sessions lose `sudo`. Whether any Codex or agy ticket relies on it is unknown.

## Recommendation

Option A, the pid namespace with bwrap, for both adapters. It closes the setsid gap by construction and
matches the Claude sandbox. It needs no unit delegation and can be tested wherever bwrap works.

**Fail closed, like Claude.**
- At start, a preflight runs the real wrapper. A missing bwrap, a bwrap error (no AppArmor profile) or a
  failed canary exits 5 (`EXIT_SANDBOX_UNAVAILABLE`), and the unit does not retry. Add `5` to
  `RestartPreventExitStatus` in `deploy/systemd/ticket-codex@.service:11` and `ticket-gemini@.service:11`.
- The canary needs no `/proc` reads: the wrapper's stdout is a pipe, and inside it `setsid sleep 30 &`
  keeps the pipe open. EOF within about 2 s of the main process exiting proves the detached process died.
- A later spawn failure fails the launch through the existing restart and backoff path. It never falls
  back to an uncontained agent.
- Emergency switch: `TICKET_SESSION_CONTAINMENT=off` in the actor's env file, or `--no-containment`. It warns
  in the log and the dashboard chat, like `TICKET_CLAUDE_SANDBOX=off`. The units set `=on` in `Environment=`.

**Scope decisions (conservative).**
- When cleanup runs does not change: stop and timeout only. After a normal ticket end, leftover background
  processes stay alive until the agent restarts, as they do today. Killing them on every ticket end is
  left as an operator question.
- `agy usage` and `agy models` helpers stay outside the wrapper; they are short-lived and run with a timeout.
- Filesystem masking for Codex and agy is out of scope.

## Tickets

| # | Ticket | Paths | Tier | Worker |
|---|---|---|---|---|
| 1 | Shared wrapper and preflight, plus a proc-tree spine exemption: per-ticket cleanup spares outer bwrap, then the namespace init, then the agent (the earliest child of the init). Identify them by stat only. | `ts/session-pidns.ts` (new), `ts/session-pidns.test.ts` (new), `ts/proc-tree.ts`, `ts/proc-tree.test.ts` | M | Claude (hard): needs bwrap, which works nested in its sandbox |
| 2 | Codex: spawn the App Server through the wrapper (setpriv stays outermost), preflight with exit 5, the switch, unit exit 5 | `ts/codex-app-server.ts`, `ts/codex-worker.ts`, `ts/codex-worker.test.ts`, `deploy/systemd/ticket-codex@.service`, `ts/systemd-units.test.ts` | M | Claude, with a fake App Server; after 1 |
| 3 | agy and Gemini: the same for `AcpConnection` | `ts/acp-client.ts`, `ts/acp-client.test.ts`, `ts/gemini-worker.ts`, `ts/gemini-worker.test.ts`, `deploy/systemd/ticket-gemini@.service`, `ts/systemd-units.test.ts` | M | Claude, with a fake ACP agent; after 1, in parallel with 2 (both touch `systemd-units.test.ts`, so merge in order) |
| 4 | Docs: containment, the switch, exit 5, the sudo change, residual escapes | `README.md`, `README.vi.md`, `deploy/systemd/README.md`, `deploy/staging/README.md` | S | any; after 2 and 3 |
| 5 | Staging check with the real CLIs on a throwaway actor, never production | `deploy/staging/README.md` (results only) | S | operator, or a worker allowed to run codex and agy |

Built as Goal 14: ticket 1 also carries the unit changes (`5` in `RestartPreventExitStatus`,
`Environment=... TICKET_SESSION_CONTAINMENT=on`, asserted in `ts/systemd-units.test.ts`), so tickets 2 and 3 do not
touch `deploy/systemd/` or `ts/systemd-units.test.ts`.

## Test plan

**Automated (tickets 1-3, in a worktree, on bwrap).**
- The exact gap. A fake agent's "ticket" runs `setsid sleep`, `nohup` and a double fork, and its
  intermediate parent exits within 100 ms. A stop or timeout then runs `cleanDescendants`. Expect all
  three gone (the pipe reaches EOF and `procStat` shows the pid gone), the agent alive, and the agent still answering JSON-RPC.
- Without the wrapper (switch off), the same test leaves the process alive, which proves the test can fail.
  The test then kills it itself.
- Agent exits, agent is SIGKILLed, worker parent is SIGKILLed (a subprocess harness): nothing remains.
- On stop, the agent gets TERM and no bwrap does. The KILL sweep then removes the rest.
- Through the wrapper, the fake App Server and the fake ACP agent complete a stdio round trip. The
  ask relay connects to a socket at a host path.
- Preflight failures, each exiting 5 with a message that names the cause:
  - `--bwrap /nonexistent`;
  - a bwrap that exits 1;
  - a "bwrap" script that runs the command without a namespace (`exec "$@"` after dropping its options),
    so the canary survives.
- The switch off: runs uncontained, with the warning.
- Units: `RestartPreventExitStatus` includes 5.
- Each suite ends with an assertion that it left no `sleep` and no stray bwrap processes.

**Staging (ticket 5).**
- Real codex:
  - a `workspace-write` turn that runs shell commands, with network off and on;
  - a PTY command;
  - an ask_master round trip;
  - `git push` over ssh to a scratch branch;
  - `--sandbox full`.
- Real agy: a prompt that runs a shell command and an ask_master round trip.
- For each agent, a ticket that runs `setsid sleep 300 &` and is then stopped, timed out, or interrupted
  by a worker restart. Expect the sleep gone each time.
- Record anything that needed `sudo`.
