// Claude worker: runs each ticket in a fresh headless Claude Code session (ts/claude-headless.ts)
// and holds the broker pin like the Codex worker. Up to TICKET_PARALLEL tickets run at once
// (ts/lanes.ts picks them), each in a session, sandbox and ask bridge of its own. Goal 7 contract:
// 1. a new session per ticket; operator chat during a ticket goes to that session (stream-json
//    input); chat while idle starts a fresh chat-only session, kept for follow-ups until it has
//    been idle for --chat-idle seconds (default 1800) or a ticket starts;
// 2. SIGTERM/SIGINT: stop claiming, cancel the running sessions (grace, then SIGKILL of its tree),
//    report their tickets failed "worker stopped", POST /v1/session/release (best effort, 5 s),
//    exit 0. A reset (close 4000) exits 3 and a pinned-out 409 exits 4, as for Codex;
// 3. every session runs in its own process group. On Linux cleanup also reaches escaped descendants;
// 4/5. model config: applies "next_turn" (each new session starts with the desired model and
//    effort), with the Opus and Sonnet subagents reported and passed to every session.
// Auth for Claude Code is the CLAUDE_CODE_OAUTH_TOKEN the launcher sets: it is passed through to the
// sessions and never read, printed or changed here; nothing ever logs in or out. Sessions run with
// CLAUDE_CONFIG_DIR = a worker-owned directory (--claude-home, default <state-dir>/claude-worker-home)
// whose settings.json the worker writes, so no session loads the user's plugins, hooks or status line.
// Goal 11 b: every session runs inside the bubblewrap sandbox of ts/claude-sandbox.ts
// (`setpriv --pdeathsig KILL -- bwrap <options> -- claude -p ...`, all from sandboxArgs, with the allow-listed sessionEnvAllow() environment).
// Before it connects, the worker proves the sandbox with preflight() and exits 5
// (EXIT_SANDBOX_UNAVAILABLE) when it does not work. Only --no-sandbox or TICKET_CLAUDE_SANDBOX=off run
// sessions unsandboxed: then every session logs a WARNING, the model-config report carries
// sandbox "off" with sandbox_by, and one chat reply per start tells the operator.
// Goal 12 (per-ticket model tiers): the worker declares the "ticket-model" capability; a claim answer's
// run {model, effort, tier, source} gives that ticket's fresh session --model and --effort (a null
// field: the worker's default). The default itself (desired) never changes, and the session's init line
// does not update the reported model while such an override runs. finish_task reports what ran: the
// init line's model and the effort the session was given.
// Goal 12 ask_master: the worker also declares "ask-master". Every ticket session gets its own AskBridge
// (ts/ask-bridge.ts; socket <state-dir>/ask/<16 hex of the session ID>/s) and the ask-relay MCP server "ticket"
// (--mcp-config; bun ts/ask-relay.ts with TICKET_ASK_SOCKET and TICKET_ASK_NONCE). Inside the sandbox the
// session's ask directory is bound read-only to /run/user/<uid>/ticket-ask. The bridge's ask callback calls the
// broker op ask_master {ticket_id, body, wait_seconds} and waits for the broker's {kind: "answer"} push with the
// returned question_id (or the wait; none when the reply says master "unavailable": the note comes back at once);
// check waits for an answer to a question of this session. An answer that comes after its wait, while the session
// still takes input, is sent to it as a user message ("Late answer from the coordinator that owns this ticket (question N): ..."); once the session
// ends it is attached (not injected). Each delivery is reported once with question_delivered (live, late or
// attached); a replay of a delivered answer is ignored. The questions and answers are the shared AskDesk's
// (ts/ask-bridge.ts). The bridge's job ends when the ticket ends, stops or times out; chat sessions get no relay.
// Goal 15 (continue_of): every ticket session's ID goes to the broker (set_session) as soon as it is known: a fresh
// session's right after the spawn, a resumed one's from its init line; finish_task waits at most 2 s for one still in
// flight (never while stopping: a stop ends that wait), so a fast ticket's session is recorded before it finishes.
// A claim answer's run.continue with a session resumes it (--resume, same cwd and CLAUDE_CONFIG_DIR) with the body prefixed "Follow-up ticket <id> (continues <of>):".
// A resume that exits or reports an error before its first assistant turn, or sends no init line within 60 s, is
// killed and replaced ONCE by a fresh session; a fresh session of a continue ticket (also with a null session) gets the
// preamble and the previous result in a fenced block. finish_task then says continued "resumed" or "fresh" (with a note).
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import WebSocket from "ws";
import { accountLabel, fileAccount } from "./account";
import { AskBridge, AskDesk, AskRefused, LATE_ANSWER_PREFIX, RELAY_TIMEOUT_MS, askRefusal } from "./ask-bridge";
import { DEFAULT_COORDINATOR, actorId, isObject, RequestError } from "./auth";
import { acceptsMessage, coordinatorSteer, workerRoleRefusal } from "./worker-policy";
import { cleanMessage } from "./codex-usage";
import { ClaudeProcess, ClaudeUsage, DEFAULT_AUTOCOMPACT_WINDOW, MAX_AUTOCOMPACT_WINDOW, MIN_AUTOCOMPACT_WINDOW, isStubReport, isWaitingResult, type Exit, type ModelOption, RESUME_INIT_MS, type Totals, type TurnResult, addTotals,
  claudeModels, continueOf, freshContinuePrompt, headlessArgs, prepareClaudeHome, remainderEvents, resumableSession, resumedPrompt,
  subagentReport, CallTokens, validateClaudeExtraArgs, watchResume } from "./claude-headless";
import { EXIT_SANDBOX_UNAVAILABLE, SANDBOX_USAGE, type SandboxPaths, type SandboxSwitch, askSocketInside, describeSandbox, ensureBashProfile, preflight, sandboxArgs,
  sandboxEnabled, sandboxLayout, sandboxOptions, sessionEnvAllow, within } from "./claude-sandbox";
import { probeClaudeQuota, type ProbeOptions, probeOptions } from "./claude-quota-probe";
import { DEFAULT_QUOTA_TTL_MINUTES } from "./gemini-usage";
import { LaneScheduler, StartBreaker, laneSettings, type LaneSettings, readTickets, resourceGuard, severalRunning } from "./lanes";
import { ProcTree } from "./proc-tree";
import { type Billing, TokenQueue } from "./token-queue";
import { sanitizeResultText } from "./result-text";
import { TicketFilesSync } from "./ticket-files-sync";

export type Options = LaneSettings & {
  actor: string;
  broker: URL;
  socket?: string;
  cwd: string;
  /** Seconds a ticket may run. */
  timeout: number;
  claude: string;
  key: string;
  stateDir: string;
  /** The sessions' CLAUDE_CONFIG_DIR (prepareClaudeHome), never the user's ~/.claude. */
  claudeHome: string;
  account?: string;
  /** Milliseconds: an idle chat session is dropped after this long without a message. */
  chatIdle: number;
  /** Grace in milliseconds before a cancelled session is forcibly killed. */
  grace: number;
  usageHeartbeat: number;
  quotaTtl: number;
  /** The plan usage probe, when the worker runs on a subscription token (probeOptions). */
  probe?: ProbeOptions;
  /** Extra arguments for every session (--claude-arg, repeatable). */
  extra: ReturnType<typeof validateClaudeExtraArgs>;
  /** Whether sessions run in the bubblewrap sandbox (sandboxEnabled), and its paths. */
  sandbox: SandboxSwitch;
  sandboxPaths: SandboxPaths;
  /** The bun that runs the sessions' ask-relay (the worker's own, ~/.bun/bin/bun). */
  bun: string;
  /** The ask-relay script, <runtime>/ts/ask-relay.ts. */
  relay: string;
  /** Milliseconds a resumed session has to send its init line (Goal 15; TICKET_CLAUDE_RESUME_INIT_SECONDS, default 60). */
  resumeInit?: number;
  /** How long a held result waits for a turn after its background work ended (ms; default BACKGROUND_IDLE_MS). */
  backgroundIdle?: number;
};

const SESSION_ID = randomUUID();
const CLIENT = "claude-worker";
const ticketId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const modelRequestId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** The broker closes the WebSocket with this code when the operator resets the worker's session pin. */
const CLOSE_SESSION_RESET = 4000;
const PINNED = "pinned to another session";
export const EXIT_SESSION_RESET = 3;
export const EXIT_PINNED_ELSEWHERE = 4;
export { EXIT_SANDBOX_UNAVAILABLE };
const STOPPED = "worker stopped";
const RESULT_MAX = 12000;
const RESULT_DIVIDER = "\n\n---\n\n";

/** Keep the newest text if the joined results exceed the available report space. */
function joinResultTexts(texts: string[], limit = RESULT_MAX): string {
  return Array.from(texts.map(sanitizeResultText).join(RESULT_DIVIDER).trim()).slice(-limit).join("");
}

function ticketResult(results: TurnResult[], lastText: string): string {
  if (results.length === 1) return lastText;
  return joinResultTexts([...results.slice(0, -1).map(result => result.text), lastText]);
}

function interruptedResult(reason: string, results: TurnResult[]): string {
  if (results.length === 0) return reason;
  const prefix = reason + RESULT_DIVIDER;
  return prefix + joinResultTexts(results.map(result => result.text), RESULT_MAX - Array.from(prefix).length);
}

/** Goal 19: the one message a ticket session gets shortly before its hard timeout (the same text in every adapter). */
export const SOFT_TIMEOUT_WARNING = "MASTER: time is almost up (about 5 minutes left). If your ticket edits files, commit and "
  + "push your wip branch; then send your final report now, with a 'left for follow-up' list.";

/** Goal 20 14b: the one automatic follow-up turn after a result that only says the session is waiting. */
/** Goal 20 14b: how long a held result waits for a turn after its background work ended. */
const BACKGROUND_IDLE_MS = 30_000;
/** Goal 20 14b-b: how long the one follow-up turn may stay unanswered before the ticket completes on the held result. */
const BACKGROUND_FOLLOWUP_MS = 120_000;
export const BACKGROUND_FOLLOW_UP = "Wait for your background tasks to finish, then send the full report as your final message.";

/**
 * Goal 20 14b: a ticket's wait for background work, shared by its sessions. over: the soft-timeout warning's time (the
 * deadline minus its margin) has come, no more holds; followedUp: the follow-up turn was sent (once per ticket).
 */
type BackgroundWait = { over: boolean; followedUp: boolean };

/** Seconds into a ticket of timeout seconds when the warning is sent: 300 s before the end, or at 70% of a shorter box. */
export function softWarningAfter(timeout: number): number {
  return timeout >= 600 ? timeout - 300 : timeout * 0.7;
}

/** Goal 19: the failed result of a timed-out ticket; the session's last report when it has one, else today's text. */
function timedOutResult(timeout: number, lastReport: string | null, results: TurnResult[]): string {
  const killed = `Timed out after ${timeout} s; the Claude session was killed. Inspect the workspace before retrying.`;
  if (lastReport === null) return interruptedResult(killed, results);
  const prefix = `${killed} Last report from the session:\n\n`;
  // Keep the end of a long report (its 'left for follow-up' list) within the report space.
  return prefix + joinResultTexts([lastReport], RESULT_MAX - Array.from(prefix).length);
}

/** Goal 15: how long finish_task waits for the ticket's set_session still in flight (Worker.awaitSessionRecord). */
export const SESSION_RECORD_WAIT_MS = 2000;

type SessionEnd = "reset" | "pinned";
/** A ticket session's ask_master bridge (Goal 12); its questions and answers are the worker's AskDesk's. */
type Ask = {
  bridge: AskBridge;
  ticket: string;
  closed: boolean;
};
/** A running ticket: everything that is its own. Nothing of one ticket lives in a field of the Worker. */
type Job = { files?: TicketFilesSync; id: string; process?: ClaudeSession; stop: boolean; timedOut: boolean; ended?: SessionEnd; ask?: Ask;
  /** Its lane (0..parallel-1), which names its AskDesk. */
  lane: number;
  /** For the StartBreaker: when its first session was spawned, and whether any session of it has said anything. */
  spawnedAt?: number;
  output?: boolean;
  /** A due warning waits for a pending resume or its fallback. */
  resuming?: boolean;
  warningDue?: boolean;
  /** The soft-timeout warning was sent or attempted once. */
  warned?: boolean;
  /** Goal 15: set while a failed resume is replaced by a fresh session; operator messages wait here for it. */
  switching?: string[] };
/** A claim_task answer for a ticket that is now this worker's. */
type Claim = { body: string; run?: unknown; filesIn?: unknown };
/** What a session starts with: model and effort (null: Claude Code's own default) and whether a ticket's run set them. */
type SessionModel = { model: string | null; effort: string | null; override: boolean };
type Chat = { process: ClaudeSession; timer?: ReturnType<typeof setTimeout> };
/** finish_task's continued and continue_note (Goal 15). */
type Continued = { how: "resumed" | "fresh"; note?: string };

const report = (message: string) => console.error(`[ticket-claude] ${message}`);

class ClaudeSession extends ClaudeProcess {
  private readonly tree: ProcTree;
  private stopping?: Promise<Exit>;
  /** The model its system/init line names (what really runs), once seen. */
  initModel?: string;
  /** Goal 20 14b: the index of a success result held back (background work pending or a follow-up sent), if any. */
  held?: number;
  /** Goal 20 14b: a hold was cut off (deadline or idle): a later success after input closed joins the report. */
  cutHeld = false;
  /** Goal 20 14b: a turn started (init or assistant output) after the held result and has not answered yet. */
  turnRunning = false;
  /** Goal 20 14b: the grace timer once the held result's background work ended without a new turn. */
  idleTimer?: ReturnType<typeof setTimeout>;

  /** stop() was called: results from now on are cancel flushes, never a report that replaces a stub. */
  get stopRequested() { return this.stopping !== undefined; }

  /** wrapper: the session runs in the sandbox (setpriv, then bwrap), whose root is never TERMed (ProcTree.wrapperRoot). */
  constructor(sessionId: string, command: string, args: string[], cwd: string, env: Record<string, string>, wrapper: boolean) {
    const tree = new ProcTree(() => report("Some Claude session processes are still present after SIGKILL."), sessionId);
    super(sessionId, command, args, cwd, tree.env(env), report);
    this.tree = tree;
    tree.attach(this.pid, { wrapper });
  }

  override stop(graceMs: number): Promise<Exit> {
    return this.stopping ??= process.platform === "linux" ? this.stopTree(graceMs) : super.stop(graceMs);
  }

  private async stopTree(graceMs: number): Promise<Exit> {
    this.endInput();
    await this.tree.stop(graceMs, this.exited);
    return this.exited;
  }

  /** Drain already-written results without waiting indefinitely for a leaked stdout descriptor. */
  async drainResults() {
    const timer = new AbortController();
    try {
      await Promise.race([this.outputClosed, sleep(250, undefined, { signal: timer.signal })]);
    } finally {
      timer.abort();
    }
  }

  /** Record the session's process tree now (ProcTree.observe). */
  observe() {
    if (process.platform === "linux") this.tree.observe();
  }

  /** Clean up after a normal exit, or wait for the already-running stop to finish. */
  async cleanup() {
    if (this.stopping) await this.stopping;
    else if (process.platform === "linux") await this.tree.cleanup();
    else super.kill();
  }
}

function brokerError(text: string) {
  try {
    const data: unknown = JSON.parse(text);
    if (isObject(data) && typeof data.error === "string") return data.error;
  } catch { /* not JSON */ }
  return text.slice(0, 200);
}

/**
 * The sessions' environment: the worker's own without the broker settings (TICKET_*), and with
 * CLAUDE_CONFIG_DIR set to the worker-owned config directory, so no session reads the user's
 * ~/.claude (its plugins, hooks, status line or stored login). The compaction overrides are dropped
 * too: CLAUDE_CODE_AUTO_COMPACT_WINDOW would override settings.json autoCompactWindow
 * (TICKET_CLAUDE_AUTOCOMPACT_WINDOW), and DISABLE_AUTO_COMPACT, DISABLE_COMPACT and
 * CLAUDE_AUTOCOMPACT_PCT_OVERRIDE would disable or move it.
 */
const COMPACT_ENV = new Set(["CLAUDE_CODE_AUTO_COMPACT_WINDOW", "DISABLE_AUTO_COMPACT", "DISABLE_COMPACT", "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE"]);
export function sessionEnv(env: Record<string, string | undefined>, claudeHome: string): Record<string, string> {
  return { ...Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] =>
    entry[1] !== undefined && !entry[0].startsWith("TICKET_") && entry[0] !== "CLAUDECODE"
    && !COMPACT_ENV.has(entry[0]))), CLAUDE_CONFIG_DIR: claudeHome };
}

/** How a session is spawned: the command, its argv and its environment (before ProcTree's marker). */
export type SessionCommand = { command: string; args: string[]; env: Record<string, string> };

/**
 * Sandbox on: `setpriv --pdeathsig KILL -- bwrap <options> -- <claude> <args>` (sandboxArgs(paths) up to `--`) with the allow-listed environment
 * (sessionEnvAllow). Off: claude itself with sessionEnv. sandboxArgs reads the layout again for every
 * session (a new ~/.claude.json backup is masked too) and throws when it cannot protect it.
 */
export function sessionCommand(options: Pick<Options, "claude" | "claudeHome" | "sandbox" | "sandboxPaths">, args: string[],
                               env: Record<string, string | undefined>, askDir?: string): SessionCommand {
  if (!options.sandbox.enabled) return { command: options.claude, args, env: sessionEnv(env, options.claudeHome) };
  const [command, ...wrapper] = sandboxArgs(askDir === undefined ? options.sandboxPaths : { ...options.sandboxPaths, askDir });
  return { command, args: [...wrapper, options.claude, ...args], env: sessionEnvAllow(env, options.claudeHome) };
}

// RELAY_TIMEOUT_MS is the relay's per-call "timeout" in the session's MCP config (ms): the longest ask_master wait
// plus a minute, 960000. Claude Code (2.1.336) treats it as a hard wall-clock limit per call that progress
// notifications do not extend; it ignores values under 1000.
export { LATE_ANSWER_PREFIX, RELAY_TIMEOUT_MS };

/** A session's ask directory name: 16 hex digits of its session ID (a short socket path, 64 bits). */
export const askSessionName = (sessionId: string) => sessionId.replace(/-/g, "").slice(0, 16);

/**
 * The session's --mcp-config (Goal 12): the stdio server "ticket" runs the ask-relay with the bridge's socket
 * (inside the sandbox: its read-only bind, askSocketInside) and nonce. Nothing else reaches the relay: no
 * broker token, no TICKET_* setting of the worker.
 */
export function askMcpConfig(options: Pick<Options, "bun" | "relay" | "sandbox">, bridge: { socketPath: string; nonce: string }): string {
  // TICKET_ASK_CI=1 / TICKET_ASK_SEARCH=1: the relay also lists ci_status (Goal 21 #20) and search_tickets (td-4),
  // answered by this worker with its own token.
  const env = { TICKET_ASK_SOCKET: options.sandbox.enabled ? askSocketInside() : bridge.socketPath, TICKET_ASK_NONCE: bridge.nonce,
    TICKET_ASK_CI: "1", TICKET_ASK_SEARCH: "1" };
  return JSON.stringify({ mcpServers: { ticket: { type: "stdio", command: options.bun, args: [options.relay], env, timeout: RELAY_TIMEOUT_MS } } });
}

/** The model-config report's sandbox fields: "on", or "off" with the switch that turned it off. */
export function sandboxReport(state: SandboxSwitch): { sandbox: "on" } | { sandbox: "off"; sandbox_by: "flag" | "env" } {
  return state.enabled ? { sandbox: "on" } : { sandbox: "off", sandbox_by: state.by };
}

const switchName = (state: SandboxSwitch) => state.enabled ? "" : state.by === "flag" ? "--no-sandbox" : "TICKET_CLAUDE_SANDBOX=off";

/**
 * Before connecting: when the sandbox is on, the real sandbox must pass preflight() (canaries only) and
 * the Claude CLI must not lie in a hidden path. Returns the reason it cannot run, or undefined.
 */
export function sandboxPreflight(options: Pick<Options, "claude" | "sandbox" | "sandboxPaths"> & Partial<Pick<Options, "bun">>,
                                 env: Record<string, string | undefined> = process.env): string | undefined {
  if (!options.sandbox.enabled) return undefined;
  const check = preflight(options.sandboxPaths, env, options.bun);
  if (!check.ok) return check.reason;
  const layout = sandboxLayout(options.sandboxPaths);
  const claude = existsSync(options.claude) ? realpathSync(options.claude) : options.claude;
  const hidden = [...layout.maskedDirs, ...layout.maskedFiles].find(mask => within(claude, mask) || within(options.claude, mask));
  return hidden ? `the Claude CLI ${options.claude} lies inside the hidden path ${hidden}` : undefined;
}

/** The X-Ticket-Capabilities this worker declares, on its watcher's upgrade and on its requests. */
export const CAPABILITIES = "usage-refresh, model-config, ticket-model, ask-master";

const runText = (value: unknown) => typeof value === "string" && /^[A-Za-z0-9][\x20-\x7e]{0,99}$/.test(value) ? value : null;

/**
 * A ticket's session model from the claim answer's run (Goal 12) and the worker's default. A missing
 * or null run (an older broker, or nothing to change) and a null field keep the default. A field the
 * worker cannot use falls back to the default and is named in `ignored`: a model that is not one of
 * `models` (this worker's report), an effort that the chosen model does not offer. The override flag
 * says a run field was applied, so the default model is not learned from this session.
 */
export function ticketSessionModel(run: unknown, defaults: { model: string | null; effort: string | null },
                                   models: readonly ModelOption[]): SessionModel & { ignored: string[] } {
  const ignored: string[] = [];
  if (!isObject(run)) return { ...defaults, override: false, ignored };
  let model = defaults.model, effort = defaults.effort, override = false;
  if (run.model !== undefined && run.model !== null) {
    const value = runText(run.model);
    if (value !== null && models.some(entry => entry.id === value)) [model, override] = [value, true];
    else ignored.push("model");
  }
  if (run.effort !== undefined && run.effort !== null) {
    const value = runText(run.effort);
    const offered = model === null ? models.some(entry => entry.efforts.includes(value ?? ""))
      : !!models.find(entry => entry.id === model)?.efforts.includes(value ?? "");
    if (value !== null && offered) [effort, override] = [value, true];
    else ignored.push("effort");
  }
  return { model, effort, override, ignored };
}

/** Subscription unless Claude Code runs on an API key (ANTHROPIC_API_KEY). */
export function claudeBilling(env: Record<string, string | undefined> = process.env): Billing {
  return env.ANTHROPIC_API_KEY ? "api_key" : "subscription";
}

function config(): Options | undefined {
  const env = process.env;
  const { values } = parseArgs({ args: Bun.argv.slice(2), options: {
    actor: { type: "string", default: env.TICKET_ACTOR },
    broker: { type: "string", default: env.TICKET_BROKER ?? "http://127.0.0.1:8765" },
    "token-file": { type: "string", default: env.TICKET_TOKEN_FILE },
    socket: { type: "string", default: env.TICKET_SOCKET },
    cwd: { type: "string" }, claude: { type: "string", default: "claude" },
    "state-dir": { type: "string" },
    "claude-home": { type: "string" },
    timeout: { type: "string", default: "1800" },
    "chat-idle": { type: "string", default: "1800" },
    "stop-grace": { type: "string", default: "5" },
    "usage-heartbeat": { type: "string", default: "900" },
    parallel: { type: "string", default: env.TICKET_PARALLEL },
    "claude-arg": { type: "string", multiple: true },
    ...sandboxOptions,
    help: { type: "boolean" },
  } });
  if (values.help) {
    console.log("Usage: bun ts/claude-worker.ts --actor ID --cwd PROJECT [--broker URL] [--token-file PATH] [--socket PATH] "
      + "[--claude COMMAND] [--timeout SECONDS] [--chat-idle SECONDS] [--stop-grace SECONDS] [--state-dir DIR] [--claude-home DIR] "
      + `[--usage-heartbeat SECONDS] [--parallel 1..4] [--claude-arg ARG ...] ${SANDBOX_USAGE}\n`
      + "Claude Code authenticates with CLAUDE_CODE_OAUTH_TOKEN (or ANTHROPIC_API_KEY) from the environment.\n"
      + "Sessions run in a bubblewrap sandbox; --no-sandbox or TICKET_CLAUDE_SANDBOX=off runs them without it.");
    return;
  }
  const extra = validateClaudeExtraArgs(values["claude-arg"] ?? []);
  const { actor } = values;
  if (!actor || !actorId.test(actor)) throw new Error("Set a registered worker ID, for example B");
  const broker = new URL(values.socket ? "http://localhost" : values.broker);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(broker.hostname);
  if ((broker.protocol !== "https:" && !(broker.protocol === "http:" && loopback)) ||
      broker.username || broker.password || broker.search || broker.hash) {
    throw new Error("Use a local HTTP or remote HTTPS broker without credentials, query or fragment");
  }
  broker.pathname = broker.pathname.replace(/\/+$/, "") + "/";
  const seconds = (name: string, value: string | undefined, max: number) => {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0 || number > max) throw new Error(`Expected --${name} between 0 and ${max} seconds`);
    return number * 1000;
  };
  const timeout = seconds("timeout", values.timeout, 2_147_483) / 1000;
  const claude = Bun.which(values.claude);
  if (!values.cwd || !statSync(values.cwd).isDirectory() || !claude) {
    throw new Error("Provide an existing --cwd and an installed Claude Code CLI (--claude)");
  }
  const sandbox = sandboxEnabled(values, env);
  const tokenFile = values["token-file"] ?? join(homedir(), ".ticket-channel", actor + ".token");
  const key = readFileSync(tokenFile, "ascii").trim();
  if (!/^[!-~]+$/.test(key)) throw new Error("Expected a nonempty Bearer token");
  if (env.TICKET_ACCOUNT && !accountLabel(env.TICKET_ACCOUNT)) {
    report("TICKET_ACCOUNT is not 1..200 printable ASCII characters; not sending X-Ticket-Account");
  }
  // Goal 15: how long a resumed session has to send its init line (a test setting; empty or unset: 60 s).
  const resumeInit = Number(env.TICKET_CLAUDE_RESUME_INIT_SECONDS || RESUME_INIT_MS / 1000) * 1000;
  if (!Number.isFinite(resumeInit) || resumeInit < 1000 || resumeInit > 600_000) throw new Error("TICKET_CLAUDE_RESUME_INIT_SECONDS must be 1..600 seconds");
  const backgroundIdle = Number(env.TICKET_CLAUDE_BACKGROUND_IDLE_SECONDS || BACKGROUND_IDLE_MS / 1000) * 1000;
  if (!Number.isFinite(backgroundIdle) || backgroundIdle < 1000 || backgroundIdle > 600_000) {
    throw new Error("TICKET_CLAUDE_BACKGROUND_IDLE_SECONDS must be 1..600 seconds");
  }
  const lanes = laneSettings(values.parallel, env);
  const ttl = Number(env.TICKET_CLAUDE_QUOTA_TTL_MINUTES ?? DEFAULT_QUOTA_TTL_MINUTES);
  if (!Number.isFinite(ttl) || ttl <= 0 || ttl > 7 * 1440) throw new Error("TICKET_CLAUDE_QUOTA_TTL_MINUTES must be 1..10080 minutes");
  // token-diet td-1: the context size at which a session compacts (settings.json autoCompactWindow); empty or unset: 150000.
  const compactRaw = env.TICKET_CLAUDE_AUTOCOMPACT_WINDOW || String(DEFAULT_AUTOCOMPACT_WINDOW);
  const compactWindow = /^\d{1,7}$/.test(compactRaw) ? Number(compactRaw) : Number.NaN;
  if (!Number.isInteger(compactWindow) || compactWindow < MIN_AUTOCOMPACT_WINDOW || compactWindow > MAX_AUTOCOMPACT_WINDOW) {
    throw new Error(`TICKET_CLAUDE_AUTOCOMPACT_WINDOW must be an integer of ${MIN_AUTOCOMPACT_WINDOW}..${MAX_AUTOCOMPACT_WINDOW} tokens`);
  }
  const stateDir = values["state-dir"] ?? join(homedir(), ".ticket-channel");
  const cwd = realpathSync(values.cwd);
  const claudeHome = prepareClaudeHome(values["claude-home"] ?? join(stateDir, "claude-worker-home"), homedir(), compactWindow);
  return { actor, broker, socket: values.socket, cwd, timeout, claude, key, stateDir, claudeHome,
    sandbox, sandboxPaths: { home: homedir(), claudeHome, stateDir, tokenFile, cwd },
    account: env.TICKET_ACCOUNT ? accountLabel(env.TICKET_ACCOUNT) : fileAccount(env, actor, report),
    chatIdle: seconds("chat-idle", values["chat-idle"], 86400), grace: seconds("stop-grace", values["stop-grace"], 60),
    usageHeartbeat: seconds("usage-heartbeat", values["usage-heartbeat"], 86400), quotaTtl: ttl * 60_000, probe: probeOptions(env),
    extra, bun: process.execPath, relay: join(import.meta.dir, "ask-relay.ts"), resumeInit, backgroundIdle, ...lanes };
}

/** The least time between two usage probes (Refresh, quota errors). */
const PROBE_GAP_MS = 20_000;

export class Worker {
  /** The tickets assigned and not yet started, and the lanes they start in (ts/lanes.ts). */
  private readonly scheduler: LaneScheduler<Claim>;
  private readonly breaker: StartBreaker;
  private serial: Promise<void> = Promise.resolve();
  private seenMessages = new Set<string>();
  /** The running tickets by ID. A ticket leaves before it is reported, so that nothing is delivered to it any more. */
  private readonly jobs = new Map<string, Job>();
  private chat?: Chat;
  private ended?: SessionEnd;
  /** Set on SIGTERM/SIGINT: claim nothing more, finish the running tickets as "worker stopped". */
  private stopping = false;
  /** Goal 15: each ticket's set_session attempt still in flight (recordSession), awaited briefly before its finish_task. */
  private sessionRecords = new Map<string, Promise<unknown>>();
  /** The resolvers of the awaitSessionRecord waits in progress, so a stop ends them (endSessionWait). */
  private sessionWaits = new Set<() => void>();
  /**
   * The broker closes the socket with 4000 both for an operator reset and after this worker's own
   * POST /v1/session/release. Only a release that answered ok makes a 4000 close ours; one that comes
   * while the release is in flight waits for its answer; any other 4000 is a reset (exit 3).
   */
  private releasing = false;
  private released = false;
  private resetDuringRelease = false;
  exitCode = 0;
  private probing = false;
  private probedAt = 0;
  private probeError: string | undefined;
  private abort = new AbortController();
  private signal = this.abort.signal;
  private readonly tokens: TokenQueue;
  readonly usage: ClaudeUsage;
  private readonly models: ModelOption[] = claudeModels();
  private desired: { model: string | null; effort: string | null } = { model: null, effort: null };
  private appliedRequest: string | null = null;
  private lastModel: string | null = null;
  private usageSent?: string;
  private heartbeat?: ReturnType<typeof setInterval>;
  private ws?: WebSocket;
  private readonly billing: Billing;
  /** The last cumulative cost seen per session (API-key billing only), in micro-USD. */
  private costs = new Map<string, number>();
  /** Sandbox off: the operator is told once per worker start (the first connection), not per reconnect. */
  private sandboxOffNoticeSent = false;

  constructor(private options: Options, private env: Record<string, string | undefined> = process.env,
              private coordinator?: string) {
    this.billing = claudeBilling(env);
    this.usage = new ClaudeUsage(Date.now, options.quotaTtl, env);
    this.tokens = new TokenQueue({
      broker: options.broker, socket: options.socket, billing: this.billing,
      costSource: this.billing === "api_key" ? "client" : null, log: report,
      state: { path: join(options.stateDir, `${options.actor}.claude-worker`), actor: options.actor, account: options.account },
      authorize: () => ({ headers: this.headers() }),
      onPinned: () => this.endSession("pinned"),
    });
    this.desks = Array.from({ length: options.parallel }, () => this.newDesk());
    this.breaker = new StartBreaker(message => {
      report(message ?? (this.breaker.open ? "Ready to try the next ticket." : "A session works again; claiming tickets as usual."));
      this.usage.startsFailing(message);
      this.reportUsage(true);
      this.scheduler.wake();
    });
    this.scheduler = new LaneScheduler<Claim>({
      lanes: options.parallel, startSpacing: options.startSpacing, breaker: this.breaker, log: report,
      claim: id => this.claim(id), run: (id, claim, lane) => this.runClaimed(id, claim, lane),
      closed: () => this.stopping || this.ended !== undefined || this.signal.aborted, quiet: () => this.signal.aborted,
      tickets: wanted => readTickets(args => this.operation("list_tasks", args, true), wanted),
      guard: () => resourceGuard(options.minFreeMb, this.usage.windows),
      blocked: () => {
        if (this.usage.expire()) this.reportUsage(true);
        if (!this.usage.blocked) return;
        // A billing block ends only with a turn that works (ClaudeUsage), and so does one model's limit without a probe.
        const noProbe = !options.probe || this.probeError !== undefined;
        return this.usage.clearsAt === undefined || (this.usage.modelLimit && noProbe) ? "try" : "wait";
      },
    });
  }

  private headers() {
    return { Authorization: "Bearer " + this.options.key, "X-Ticket-Actor": this.options.actor,
      "X-Ticket-Client": CLIENT, "X-Ticket-Session": SESSION_ID, "X-Ticket-Capabilities": CAPABILITIES };
  }

  private async brokerRequest(path: string, init: RequestInit & { signal: AbortSignal; headers?: Record<string, string> }) {
    const response = await fetch(new URL(path, this.options.broker), {
      ...init, headers: { ...this.headers(), ...init.headers }, redirect: "error", unix: this.options.socket,
    });
    return response;
  }

  private ticketFiles(id: string) {
    return new TicketFilesSync({ ticketId: id, root: this.options.cwd, client: {
      request: (path, { body, signal }) => this.brokerRequest(path, {
        method: body ? "POST" : "GET", body, signal: AbortSignal.any([signal, this.signal]),
      }),
    } });
  }

  /**
   * A broker tool call, retried on network and server errors until the worker is told to quit. refuse: the op's own
   * error for a refusal (its status and body), thrown as is and never retried (ask_master: askRefusal).
   */
  private async operation(tool: string, payload: Record<string, unknown>, once = false,
                          refuse?: (status: number, text: string) => Error | undefined): Promise<Record<string, unknown>> {
    let delay = 1000;
    while (true) {
      if (this.ended) throw new RequestError(409, `Session ended (${this.ended}); not calling the broker`);
      if (this.signal.aborted) throw new Error("worker exiting");
      try {
        const response = await this.brokerRequest("v1/tools/" + tool, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
          signal: AbortSignal.any([this.signal, AbortSignal.timeout(once ? 5000 : 15000)]),
        });
        if (!response.ok) {
          const text = await response.text();
          const error = brokerError(text);
          if (response.status === 409 && error.includes(PINNED)) {
            this.endSession("pinned", error);
            throw new RequestError(409, error);
          }
          const refused = refuse?.(response.status, text);
          if (refused) throw refused;
          if (![408, 429].includes(response.status) && response.status < 500) throw new RequestError(response.status, error);
          throw new Error(`Broker returned HTTP ${response.status}`);
        }
        const data: unknown = await response.json();
        if (!isObject(data)) throw new Error("Invalid broker response");
        return data;
      } catch (error) {
        if (error instanceof RequestError || error instanceof AskRefused || once) throw error;
        if (this.signal.aborted) throw error;
        report(`${tool} interrupted. Retrying.`);
      }
      await sleep(delay, undefined, { signal: this.signal });
      delay = Math.min(delay * 2, 20000);
    }
  }

  private async post(path: "usage" | "model-config" | "session/release", body: unknown): Promise<number> {
    if (this.ended) return 0;
    const response = await fetch(new URL(`v1/${path}`, this.options.broker), {
      method: "POST", headers: { ...this.headers(), "content-type": "application/json" }, body: JSON.stringify(body),
      redirect: "error", unix: this.options.socket, signal: AbortSignal.timeout(path === "session/release" ? 5000 : 15000),
    });
    const text = await response.text();
    if (response.status === 409 && brokerError(text).includes(PINNED)) this.endSession("pinned", brokerError(text));
    return response.status;
  }

  private reply(body: string, ticket?: string, once = false) {
    if (this.ended) return Promise.resolve();
    // Like the Codex and agy replies: storable text (no NUL, no lone surrogate) within the broker's limit.
    const text = Array.from(sanitizeResultText(body)).slice(0, RESULT_MAX).join("");
    return this.operation("reply", ticket ? { body: text, ticket_id: ticket } : { body: text }, once || this.stopping).then(() => {});
  }

  /**
   * finish_task; ran: the model and effort that really ran (Goal 12), each sent when known; continued: how a
   * continue ticket's session started (Goal 15), sent only for a ticket whose run had a continue.
   */
  private async finish(id: string, status: "done" | "failed", result: string,
                       ran: { model: string | null; effort: string | null } = { model: null, effort: null },
                       continued?: Continued, why?: string) {
    const trimmed = sanitizeResultText(result).trim();
    const text = Array.from(trimmed || (status === "done" ? "Done." : "Failed.")).slice(0, RESULT_MAX).join("");
    const note = continued?.note ? Array.from(continued.note).slice(0, 300).join("") : "";
    await this.awaitSessionRecord(id);
    await this.operation("finish_task", { id, status, result: text,
      ...(ran.model ? { model: ran.model } : {}), ...(ran.effort ? { effort: ran.effort } : {}),
      ...(continued ? { continued: continued.how, ...(note ? { continue_note: note } : {}) } : {}) }, this.stopping);
    report(`Reported ticket ${id} as ${status}${why ? ` (${why})` : ""}`);
  }

  // ---------- usage and model config ----------

  private reportUsage(force = false) {
    const body = this.usage.body();
    const key = JSON.stringify({ ...body, observed_at: null });
    if (!force && key === this.usageSent) return;
    this.usageSent = key;
    this.post("usage", body).catch(() => { this.usageSent = undefined; });
  }

  /**
   * Ask the API for the account's usage (ts/claude-quota-probe.ts) and report it: at start, every
   * options.probe.intervalMs, on the dashboard's Refresh, and after a quota error (is it the account's
   * limit or only one model's?). At most one at a time, PROBE_GAP_MS apart. A failure keeps the last figures.
   */
  private async probeUsage(): Promise<void> {
    const { probe } = this.options;
    if (!probe || this.probing || this.signal.aborted || Date.now() - this.probedAt < PROBE_GAP_MS) return;
    this.probing = true;
    this.probedAt = Date.now();
    try {
      this.usage.probed(await probeClaudeQuota(probe, this.signal));
      this.probeError = undefined;
      this.reportUsage(true);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!this.signal.aborted && message !== this.probeError) report(`Could not read the plan usage: ${message}`);
      this.probeError = message;
    } finally {
      this.probing = false;
    }
  }

  private probeWhenDue() {
    if (this.options.probe && Date.now() - this.probedAt >= this.options.probe.intervalMs) void this.probeUsage();
  }

  /** The model-config report: what the next session starts with, the models, and the subagents. */
  modelReport() {
    return { current: { model: this.desired.model ?? this.lastModel, effort: this.desired.effort },
      models: this.models, applies: "next_turn" as const, applied_request_id: this.appliedRequest,
      subagents: subagentReport(), ...sandboxReport(this.options.sandbox), observed_at: new Date().toISOString() };
  }

  private reportModels() {
    this.post("model-config", this.modelReport()).catch(() => report("Could not report the model configuration."));
  }

  private validChoice(model: string | null, effort: string | null): boolean {
    if (model !== null && !this.models.some(entry => entry.id === model)) return false;
    if (effort === null) return true;
    return model === null ? this.models.some(entry => entry.efforts.includes(effort))
      : this.models.find(entry => entry.id === model)!.efforts.includes(effort);
  }

  private applyModelPush(event: Record<string, unknown>) {
    const text = (value: unknown) => typeof value === "string" && /^[\x20-\x7e]{1,100}$/.test(value) ? value : null;
    const model = text(event.model), effort = text(event.effort);
    if ((event.model !== null && model === null) || (event.effort !== null && effort === null)
        || typeof event.request_id !== "string" || !modelRequestId.test(event.request_id) || !this.validChoice(model, effort)) {
      report("Ignoring invalid model configuration from the broker.");
    } else {
      this.desired = { model, effort };
      this.appliedRequest = event.request_id;
      report(`Next sessions use model ${model ?? "default"}, effort ${effort ?? "default"}`);
    }
    this.reportModels();
  }

  // ---------- sessions ----------

  /** The sandbox is off: tell the operator once per worker start (an existing path: a chat reply). */
  private noticeSandboxOff() {
    if (this.options.sandbox.enabled || this.sandboxOffNoticeSent) return;
    this.sandboxOffNoticeSent = true;
    void this.reply(`WARNING: the Claude session sandbox is off on ${this.options.actor} (${switchName(this.options.sandbox)}). `
      + "Its sessions see the whole home directory, including the other agents' logins. Turn it back on once bwrap works "
      + "(deploy/systemd/README.md, Claude session sandbox).").catch(() => report("Could not send the sandbox-off notice."));
  }

  /**
   * Start a fresh session; ticket null for chat. It starts with the worker's default model and effort,
   * or a ticket's (Goal 12 run). Its tokens, usage and cost flow to the broker. Throws when the sandbox
   * cannot be set up for it (sandboxArgs).
   */
  private startSession(ticket: string | null, spec: SessionModel = { ...this.desired, override: false },
                       sessionId: string = randomUUID(), ask?: AskBridge, resume?: string): ClaudeSession {
    // sessionId also keys the process tree, the ask directory and the token events; a resumed session keeps a fresh
    // one for them, so its events never collide with those of the run it resumes.
    const args = headlessArgs({ sessionId, model: spec.model, effort: spec.effort, extra: this.options.extra,
      ...(ask ? { mcpConfig: askMcpConfig(this.options, ask) } : {}), ...(resume !== undefined ? { resume } : {}),
      parallel: this.options.parallel > 1 });
    const spawn = sessionCommand(this.options, args, this.env, ask?.dir);
    if (!this.options.sandbox.enabled) {
      report(`WARNING: Claude session ${sessionId} runs WITHOUT the sandbox (${switchName(this.options.sandbox)}): it sees the whole home directory.`);
    }
    const process = new ClaudeSession(sessionId, spawn.command, spawn.args, this.options.cwd, spawn.env, this.options.sandbox.enabled);
    process.ignoreStaleFirstResult = resume !== undefined;
    // Per-message events by model, so that the session's remainder never counts them again.
    const reported = new Map<string, Totals>();
    const calls = new CallTokens(event => {
      addTotals(reported, event);
      this.tokens.enqueue(event);
    });
    // Exit can come before stdout's last lines: drain them (bounded) before the last call and the remainder.
    void process.exited.then(() => process.drainResults()).then(() => {
      calls.flush();
      for (const event of remainderEvents(process.results.at(-1)?.modelUsage, reported, sessionId, ticket)) this.tokens.enqueue(event);
    });
    const openedAt = Date.now();
    let metBlock = false;
    process.onLine = line => {
      if (line.type === "system" && line.subtype === "init" && typeof line.model === "string") {
        process.initModel = line.model;
        // A ticket's own model (Goal 12 run) is not the worker's default: report nothing from it.
        if (!spec.override && line.model !== this.lastModel) {
          this.lastModel = line.model;
          this.reportModels();
        }
      }
      if (line.type === "rate_limit_event") {
        if (isObject(line.rate_limit_info) && line.rate_limit_info.status === "rejected") metBlock = true;
        if (this.usage.rateLimit(line.rate_limit_info)) this.reportUsage(true);
      }
      if (line.type === "assistant" && line.error) {
        const message = isObject(line.message) && Array.isArray(line.message.content)
          ? line.message.content.map(part => isObject(part) && typeof part.text === "string" ? part.text : "").join(" ") : "";
        const reason = this.usage.failed(line.error, message);
        if (reason) {
          metBlock = true;
          this.reportUsage(true);
        }
        if (reason === "quota") void this.probeUsage();
      }
      calls.line(line, sessionId, ticket);
    };
    process.onResult = result => {
      // The session is alive while it reports a turn: record its tree now, so what the turn left running
      // (a background job, a detached child) stays the session's once the session exits.
      process.observe();
      if (!result.isError && this.usage.succeeded(metBlock ? undefined : openedAt)) this.reportUsage(true);
      this.recordCost(sessionId, result, ticket);
    };
    return process;
  }

  /** API-key billing: the session's cumulative total_cost_usd, sent as deltas (contract amendment B). */
  private recordCost(session: string, result: TurnResult, ticket: string | null) {
    if (this.billing !== "api_key" || result.costUsd === null) return;
    const micros = Math.round(result.costUsd * 1_000_000);
    const last = this.costs.get(session) ?? 0;
    if (micros <= last) return;
    this.costs.set(session, micros);
    this.tokens.enqueue({ key: `${session}:cost:${micros}`, at: new Date().toISOString(), model: null, input: null,
      cached_input: null, cache_creation: null, output: null, reasoning: null, cost_usd: (micros - last) / 1_000_000, ticket_id: ticket });
  }

  /**
   * set_session (Goal 15): record the ticket's session ID with the broker, in the background; a refusal is only logged.
   * The attempt is kept in sessionRecords until it ends, so that finish waits a little for it (awaitSessionRecord).
   */
  private recordSession(id: string, session: string, resumed = false) {
    if (!resumableSession.test(session)) return;
    // At most three tries (a refusal, such as an older broker's 404 or a finished ticket's 409, ends it at once):
    // Only finish waits on it (at most 2 s). A fallback supersedes any retries for the resumed session.
    const entry = Promise.resolve().then(async () => {
      for (let attempt = 1; this.sessionRecords.get(id) === entry && !this.signal.aborted && !this.ended; attempt++) {
        try { await this.operation("set_session", { id, session, ...(resumed ? { if_unset: true } : {}) }, true); return; }
        catch (error) {
          if (this.signal.aborted || this.ended) return;
          if (error instanceof RequestError || attempt >= 3) {
            report(`Ticket ${id}: could not record its session (${error instanceof Error ? error.message : "error"})`);
            return;
          }
        }
        try { await sleep(1000 * attempt, undefined, { signal: this.signal }); } catch { return; }
      }
    }).catch(() => {});
    this.sessionRecords.set(id, entry);
    void entry.finally(() => { if (this.sessionRecords.get(id) === entry) this.sessionRecords.delete(id); });
  }

  /**
   * Before finish_task: a fast ticket can end before its background set_session got an answer, and a finished
   * ticket refuses set_session, so its session would never be recorded and a follow-up could not resume it. Wait
   * for that pending attempt for at most SESSION_RECORD_WAIT_MS; never while stopping or after this worker's session
   * ended (a stop or session end during the wait ends it: endSessionWait), and whatever it does, the ticket's
   * outcome stays the same.
   */
  private async awaitSessionRecord(id: string) {
    const pending = this.sessionRecords.get(id);
    if (!pending || this.stopping || this.ended || this.signal.aborted) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cut!: () => void;
    const waited = new Promise<void>(resolve => { cut = resolve; timer = setTimeout(resolve, SESSION_RECORD_WAIT_MS); });
    this.sessionWaits.add(cut);
    try { await Promise.race([pending, waited]); } finally { clearTimeout(timer); this.sessionWaits.delete(cut); }
  }

  /** Ends every awaitSessionRecord wait at once: SIGTERM/SIGINT (shutdown) or a session reset or pin-out (endSession). */
  private endSessionWait() {
    for (const cut of this.sessionWaits) cut();
    this.sessionWaits.clear();
  }

  /**
   * A fresh session records its ID after spawn. A resumed session records its ID on matching init
   * and keeps the messages it receives for possible replay. Throws if the sandbox cannot start.
   */
  private startTicketSession(job: Job, spec: SessionModel, sessionId: string, wait: BackgroundWait, resume?: string): ClaudeSession {
    const { id } = job;
    job.spawnedAt ??= performance.now();
    const process = this.startSession(id, spec, sessionId, job.ask?.bridge, resume);
    if (resume === undefined) this.recordSession(id, sessionId);
    else process.sent = [];
    // A turn's result ends the ticket once nothing more is queued: closing stdin lets Claude Code
    // finish what it already read (a chat message just sent included) and exit.
    // Goal 20 14b: completion is a state machine.
    //  - HOLD: a success result with nothing queued is held (stdin stays open, held = its index) while background work is
    //    pending (process.background) and the turn did not call itself "completed" (post_turn_summary), or after a
    //    waiting-style result (isWaitingResult), which gets ONE follow-up turn (BACKGROUND_FOLLOW_UP) per ticket.
    //  - RELEASE: the next success is joined after the held result (never replaces it: held text is the floor);
    //    an error after a hold finishes on the held result; the wait ends at the soft-warning time (wait.over,
    //    endBackgroundWait) or 30 s after the work ended with no new turn (completeHeld).
    //  - LATE: a success Claude Code writes after its input closed replaces a final stub, or joins a cut-off hold.
    // Goal 19's rules are untouched: nothing of this runs once the warning is sent or a stop began.
    process.onLine = (original => (line: Record<string, unknown>) => {
      original?.(line);
      // The CLI's own system lines (init) come before the model said anything.
      if (!job.output && line.type !== "system") {
        job.output = true;
        this.breaker.worked();
      }
      if (process.held === undefined || process.completed) return;
      // Only the main session's lines start a turn: a subagent's (parent_tool_use_id set) never ends with a counted result.
      // Goal 22 #34: a parent-tagged init is a subagent's too, not turn activity.
      if ((line.type === "system" && line.subtype === "init" || line.type === "assistant")
          && (line.parent_tool_use_id === null || line.parent_tool_use_id === undefined)) {
        process.turnRunning = true;
        clearTimeout(process.idleTimer);
        process.idleTimer = undefined;
      } else if (process.background.size === 0 && !process.turnRunning && process.idleTimer === undefined) {
        // The work ended; Claude Code normally starts its notification turn at once. If none comes, do not wait for the deadline.
        process.idleTimer = setTimeout(() => {
          process.idleTimer = undefined;
          if (process.held !== undefined && !process.turnRunning && process.background.size === 0) {
            this.completeHeld(id, process, "its background work ended and no turn followed");
          }
        }, this.options.backgroundIdle ?? BACKGROUND_IDLE_MS);
      }
    })(process.onLine);
    process.onResult = (original => (result: TurnResult, line: Record<string, unknown>) => {
      original?.(result, line);
      const queued = typeof line.queued_turn_count === "number" ? line.queued_turn_count : 0;
      const index = process.results.length - 1;
      const turnStatus = process.background.lastTurnStatus;
      process.background.lastTurnStatus = null;
      process.turnRunning = false;
      clearTimeout(process.idleTimer);
      process.idleTimer = undefined;
      if (!process.stopRequested && process.warnTurns === undefined) {
        if (process.held !== undefined && index > process.held && !result.isError) {
          report(`Ticket ${id}: result ${index + 1} follows the held result ${process.held + 1}; it is joined to it`);
          process.held = undefined;
        } else if (process.held !== undefined && index > process.held && queued <= 0 && process.accepting) {
          // An error after a hold (the notification's or the follow-up's turn): the ticket ends on the held result.
          process.finalCount = process.held + 1;
          process.held = undefined;
          process.completed = true;
          report(`Ticket ${id}: the turn after a held result failed; completing with the held result`);
          process.endInput();
          return;
        } else if (!result.isError && process.completed && process.finalCount === index && index > 0
            && (process.cutHeld || isStubReport(process.results[index - 1]!.text))) {
          // A turn Claude Code ran after its input closed (a task notification): it is joined to a final stub or a cut hold.
          process.finalCount = index + 1;
          report(`Ticket ${id}: a result after the session's input closed is part of its report`);
        }
      }
      // Treat a trailing warning as advisory. A real message queued behind it still has a turn to run.
      // Goal 22 #10: the warning's turn is told apart by its marker (nothing queued behind it), not by the result's index:
      // a reminder result has no user message of its own. Without queued_turn_count, one result per message is assumed.
      if (process.warnTurns !== undefined && !process.warnAnswered) {
        const marked = typeof line.queued_turn_count === "number";
        if (marked ? queued <= 0 : process.results.length > process.warnTurns) process.warnAnswered = true;
        else if (result.isError) {
          process.warnError ??= result;
          report(`Ticket ${id}: result ${index + 1} (before the soft-timeout warning's turn) is an error; the ticket keeps it`);
        } else if (process.userMessages === process.warnTurns + 1 && process.accepting && process.finalCount === undefined
            && process.warnError === undefined
            // Only the warning is queued behind this result (a reminder may be too, once every message before it answered).
            && (marked ? queued <= 1 || process.results.length >= process.warnTurns : process.results.length === process.warnTurns)) {
          process.completed = true;
          process.warnFinal = true;
          process.finalCount = process.results.length;
          report(`Ticket ${id}: completing with result ${process.finalCount} (the turn before the soft-timeout warning)`);
        }
      }
      if (queued <= 0 && !result.isError && process.accepting && process.finalCount === undefined && process.warnTurns === undefined
          && !wait.over) {
        if (process.background.size > 0 && turnStatus !== "completed") {
          process.held = index;
          report(`Ticket ${id}: a result while ${process.background.size} background task(s) are pending`
            + ` (turn status ${turnStatus ?? "unknown"}); waiting for them`);
          return;
        }
        if (!wait.followedUp && turnStatus !== "completed" && isWaitingResult(result.text)) {
          wait.followedUp = true;
          if (process.send(BACKGROUND_FOLLOW_UP)) {
            process.held = index;
            // A silent follow-up (no turn starts, nothing pending): complete on the held text after BACKGROUND_FOLLOWUP_MS.
            process.idleTimer = setTimeout(() => {
              process.idleTimer = undefined;
              if (process.held !== undefined && !process.turnRunning) this.completeHeld(id, process, "the follow-up got no answer");
            }, BACKGROUND_FOLLOWUP_MS);
            report(`Ticket ${id}: the result only says the session is waiting; sent one follow-up turn`);
            return;
          }
        }
      }
      if (queued <= 0) {
        // Goal 19: the session's final result; a hard timeout that fires after it does not turn it into a failure.
        // Only while input is still open: a result flushed after a stop or the hard timeout began does not count.
        if (!result.isError && process.accepting) {
          process.completed = true;
          process.finalCount ??= process.results.length;
          report(`Ticket ${id}: completing with result ${process.finalCount} (nothing queued)`);
        } else if (process.accepting) {
          report(`Ticket ${id}: result ${index + 1} is an error with nothing queued; closing the session's input`);
        }
        process.endInput();
      }
    })(process.onResult);
    return process;
  }

  /** Runs one ticket in its own session and reports it; run is the claim answer's (Goal 12; absent from older brokers). */
  private async runTicket(id: string, lane: number, body: string, run?: unknown, filesIn?: unknown) {
    const startedAt = Date.now();
    const job: Job = { id, lane, stop: this.stopping || this.ended !== undefined, timedOut: false, ended: this.ended };
    this.jobs.set(id, job);
    this.dropChat("a ticket started");
    const spec = ticketSessionModel(run, this.desired, this.models);
    if (spec.ignored.length) report(`Ticket ${id}: ignoring the broker's ${spec.ignored.join(" and ")} for this ticket; using the default`);
    if (spec.override) report(`Ticket ${id} runs with model ${spec.model ?? "default"}, effort ${spec.effort ?? "default"}`);
    // Goal 15: a ticket that continues another (absent: exactly the production path).
    const cont = continueOf(run);
    let continued: Continued | undefined = cont === undefined ? undefined : cont.session !== null ? { how: "resumed" }
      : { how: "fresh", note: cont.sessionUnusable ? `The session of ticket ${cont.of} is not a usable session ID; started a fresh session with its result.`
        : `No session of ticket ${cont.of} to resume on this worker; started a fresh session with its result.` };
    if (!cont && isObject(run) && run.continue !== undefined && run.continue !== null) {
      report(`Ticket ${id}: ignoring an unusable continue from the broker; running it as a plain ticket`);
    }
    if (cont) report(`Ticket ${id} continues ticket ${cont.of}: ${cont.session !== null ? `resuming session ${cont.session}` : "fresh session"}`);
    const sessionId = randomUUID();
    const files = job.files = this.ticketFiles(id);
    try { body = await files.prompt(body, filesIn); }
    catch (error) {
      files.stop();
      if (!job.stop) {
        await files.finish();
        this.jobs.delete(id);
        await this.finish(id, "failed", `Could not prepare ticket files: ${(error as Error).message}`);
        return;
      }
    }
    if (!job.stop) job.ask = await this.openAsk(job, sessionId, startedAt);
    if (job.stop) {
      // Stopped (or the worker's session ended) while the ask bridge was set up: no session was started.
      await this.closeAsk(job);
      await files.finish();
      this.jobs.delete(id);
      if (job.ended) report(`Ticket ${id} not reported: this worker's session ${job.ended === "reset" ? "was reset" : "is pinned out"}`);
      else if (this.stopping) await this.finish(id, "failed", STOPPED, undefined, cont && { how: "fresh", note: "Stopped before any session started." });
      else {
        await this.finish(id, "failed", "Stopped by operator", undefined, cont && { how: "fresh", note: "Stopped before any session started." });
        await this.reply(`Stopped ticket ${id} before its Claude session started; the ticket was reported as failed.`, id);
      }
      return;
    }
    const sandboxFailed = async (error: unknown, after?: Continued) => {
      await this.closeAsk(job);
      const fileResult = await files.finish();
      this.jobs.delete(id);
      const reason = error instanceof Error ? error.message : "error";
      if (!job.stop) this.breaker.ended({ ms: 0, output: job.output === true, detail: cleanMessage(reason, this.env) });
      report(`Ticket ${id}: cannot start the sandboxed session: ${reason}`);
      if (after) {
        // The resume ran (and failed); its fallback could not start.
        await this.finish(id, "failed", fileResult.error ?? `Could not start the fresh Claude session in its sandbox after the resume failed: ${reason}. `
          + "Inspect the workspace before retrying.", undefined, { how: "fresh", note: `${after.note ?? ""} The fresh session could not start.` });
      } else {
        await this.finish(id, "failed", fileResult.error
          ?? `Could not start the Claude session in its sandbox: ${reason}. The worker took no action.`,
          undefined, cont && { how: "fresh", note: "No session could start." });
      }
    };
    const resume = cont?.session ?? undefined;
    const wait: BackgroundWait = { over: false, followedUp: false };
    let process: ClaudeSession;
    try {
      process = this.startTicketSession(job, spec, sessionId, wait, resume);
    } catch (error) {
      await sandboxFailed(error);
      return;
    }
    job.process = process;
    // Watched before the first message, so not even the earliest line is missed.
    let failedResume: ClaudeSession | undefined;
    const resumed = resume !== undefined ? watchResume(process, this.options.resumeInit ?? RESUME_INIT_MS, {
      session: resume,
      onInit: () => { if (!job.stop && !job.timedOut) this.recordSession(id, resume, true); },
    }) : undefined;
    job.resuming = resumed !== undefined;
    files.start();
    process.send(cont === undefined ? body : resume !== undefined ? resumedPrompt(id, cont, body) : freshContinuePrompt(cont, body));
    const timer = setTimeout(() => {
      job.timedOut = true;
      files.stop();
      job.ask?.bridge.endJob();
      void job.process?.stop(this.options.grace);
    }, this.options.timeout * 1000);
    const warning = setTimeout(() => {
      wait.over = true;
      if (this.endBackgroundWait(job)) job.warned = true;
      job.warningDue = true;
      this.softWarn(job);
    }, softWarningAfter(this.options.timeout) * 1000);
    let exit;
    let ranFor = 0;
    try {
      const failed = resumed && await resumed;
      if (resumed && failed === null) {
        process.sent = undefined;
      } else if (resumed && continued) {
        continued = { how: "fresh", note: `The resume of session ${resume} was not confirmed (${failed}).` };
      }
      if (failed && cont && !job.stop && !job.timedOut) {
        // D2: the resume failed. Kill it (the normal stop and cleanup path), then ONCE a fresh session with the
        // preamble; what was sent after the first message (operator chat) is sent again, and chat that comes
        // during the kill waits in job.switching for the fresh session.
        report(`Ticket ${id}: could not resume session ${resume}: ${failed}. Starting a fresh session.`);
        continued = { how: "fresh", note: `Resuming session ${resume} failed: ${failed}.` };
        job.switching = [];
        process.endInput();
        const replay = (process.sent ?? []).slice(1).filter(text => text !== BACKGROUND_FOLLOW_UP);
        await process.stop(this.options.grace);
        await process.cleanup();
        const waiting = job.switching;
        job.switching = undefined;
        if (!job.stop && !job.timedOut) {
          let fresh: ClaudeSession;
          try {
            fresh = this.startTicketSession(job, spec, randomUUID(), wait);
          } catch (error) {
            clearTimeout(timer);
            await sandboxFailed(error, continued);
            return;
          }
          failedResume = process;
          process = fresh;
          job.process = fresh;
          continued.note += ` Started a fresh session with the result of ticket ${cont.of}.`;
          fresh.send(freshContinuePrompt(cont, body));
          for (const text of [...replay, ...waiting]) {
            // Goal 22 #10: a replayed soft-timeout warning keeps its protection (advisory, its turn told apart).
            if (text === SOFT_TIMEOUT_WARNING) this.sendWarning(fresh);
            else fresh.send(text);
          }
        } else if (waiting.length) {
          await this.reply(`Ticket ${id} was stopped; ${waiting.length} message(s) not delivered.`, id, true)
            .catch(() => report(`Ticket ${id}: could not report that queued messages were discarded`));
        }
      }
      job.resuming = false;
      this.softWarn(job);
      exit = await process.exited;
      ranFor = performance.now() - job.spawnedAt!;
    } finally { clearTimeout(timer); clearTimeout(warning); await process.cleanup(); await this.closeAsk(job); }
    if (!job.ended && (job.stop || job.timedOut)) {
      await Promise.all([failedResume?.drainResults(), process.drainResults()]);
    } else {
      // Goal 20 14b: a result written just before exit (a notification turn after stdin closed) still counts.
      await process.drainResults();
    }
    clearTimeout(process.idleTimer);
    const fileResult = await files.finish();
    this.jobs.delete(id);
    const lastError = process.results.length ? undefined : await process.errors.lastLine(this.env);
    // A session the worker ended itself says nothing about whether sessions start.
    if (!job.stop && !job.timedOut) this.breaker.ended({ ms: ranFor, output: job.output === true, detail: lastError });
    const interruptionResults = () => failedResume ? [...failedResume.results, ...process.results] : process.results;
    // Goal 19: once the ticket's final success result is in, later results (the warning's turn, cancellation) never count.
    const ownResults = process.finalCount !== undefined ? process.results.slice(0, process.finalCount) : process.results;
    const last = ownResults.at(-1);
    // What really ran: the init line's model (else the one it was given) and the effort it was given.
    const ran = { model: process.initModel ?? spec.model, effort: spec.effort };
    const exitText = exit.signal ?? `code ${exit.code}`;
    // Goal 21 #22: the session ended before its final result (held, or a turn that never answered): the report is what
    // it gave, plus one line that says so. Never silently.
    const unfinished = !job.ended && !job.stop && last !== undefined && !last.isError
      // Not completed while the worker never closed its input (held, or a crash before the final result); or a cut hold
      // whose turn never answered. A success after the worker closed input on an error result is a normal late turn.
      && ((!process.completed && !process.inputEnded) || process.held !== undefined || (process.cutHeld && process.turnRunning))
      ? `The session ended ${process.turnRunning ? "mid-turn" : "before its final result"}`
        + ` (${job.timedOut ? "hard timeout" : `exit ${exitText}`}).` : undefined;
    if (unfinished) report(`Ticket ${id}: ${unfinished}${process.held !== undefined ? ` Reporting the held result ${process.held + 1}.` : ""}`);
    if (job.ended) {
      report(`Ticket ${id} not reported: this worker's session ${job.ended === "reset" ? "was reset" : "is pinned out"}`);
    } else if (fileResult.error) {
      await this.finish(id, "failed", fileResult.error, ran, continued, "ticket output upload failed");
    } else if (this.stopping && job.stop) {
      await this.finish(id, "failed", interruptedResult(STOPPED, interruptionResults()), ran, continued, "the worker is stopping");
    } else if (job.stop) {
      await this.finish(id, "failed", interruptedResult("Stopped by operator", interruptionResults()), ran, continued, "stopped by operator");
      await this.reply(`Stopped ticket ${id}: its Claude session was cancelled and the ticket reported as failed.`, id);
    } else if (job.timedOut && !(process.completed && last && !last.isError)) {
      await this.finish(id, "failed", timedOutResult(this.options.timeout,
        process.lastReport, interruptionResults()), ran, continued, "hard timeout before a final result");
    } else if (last && !last.isError && process.warnError && ownResults.includes(process.warnError)) {
      // Goal 22 #10: the main turn failed before the soft-timeout warning's turn answered: the ticket failed, whatever the
      // warning's turn wrote (kept in the result, followed by the error).
      const error = process.warnError;
      const line = `\n\nThe turn before the soft-timeout warning ended in an error${error.apiError ? ` (${error.apiError})` : ""}: `
        + `${error.text || "no result"}. Inspect the workspace before retrying.`;
      await this.finish(id, "failed", joinResultTexts([ticketResult(ownResults, last.text)], RESULT_MAX - Array.from(line).length) + line,
        ran, continued, "an error before the soft-timeout warning's turn");
    } else if (last && !last.isError && unfinished) {
      const line = `\n\n${unfinished}`;
      await this.finish(id, "done", joinResultTexts([ticketResult(ownResults, last.text)], RESULT_MAX - Array.from(line).length) + line,
        ran, continued, unfinished);
    } else if (last && !last.isError) {
      await this.finish(id, "done", ticketResult(ownResults, last.text), ran, continued,
        `result ${ownResults.length} of ${process.results.length}${job.timedOut ? ", completed before the hard timeout" : ""}`);
    } else if (last) {
      const error = `Claude Code error${last.apiError ? ` (${last.apiError})` : ""}: ${last.text || "no result"}. `
        + "Inspect the workspace before retrying.";
      await this.finish(id, "failed", ticketResult(ownResults, error), ran, continued, "an error result");
    } else {
      await this.finish(id, "failed", `Claude Code exited (${exitText}) without a result. `
        + `${lastError ? `Last error output: ${lastError} ` : ""}Inspect the workspace before retrying.`, ran, continued, `exit ${exitText} without a result`);
    }
  }

  /** Claims a ticket for the scheduler; undefined when there is nothing to run. */
  private async claim(id: string): Promise<Claim | undefined> {
    const claim = await this.operation("claim_task", { id });
    if (claim.claimed_now !== true || typeof claim.body !== "string") {
      report(`Ticket ${id} was already claimed or finished`);
      return;
    }
    if (this.ended) return;
    if (this.stopping) {
      await this.finish(id, "failed", STOPPED, undefined, continueOf(claim.run) && { how: "fresh", note: "Stopped before any session started." });
      return;
    }
    return { body: claim.body, run: claim.run, filesIn: claim.files_in };
  }

  private async runClaimed(id: string, { body, run, filesIn }: Claim, lane: number) {
    try { await this.runTicket(id, lane, body, run, filesIn); }
    finally {
      const job = this.jobs.get(id);
      if (job) {
        job.files?.stop();
        await job.files?.finish();
        this.jobs.delete(id);
      }
    }
  }

  // ---------- ask_master (Goal 12) ----------

  /**
   * The worker's ask_master state (ts/ask-bridge.ts, shared with the Codex worker), one desk per lane: the running
   * ticket's questions, the answer pushes and their question_delivered reports. A late answer goes to the
   * still-running ticket session as a user message.
   */
  private readonly desks: AskDesk[];

  private newDesk() {
    return new AskDesk({
      log: report,
      askMaster: payload => this.operation("ask_master", payload, true, askRefusal),
      delivered: payload => this.operation("question_delivered", payload),
      inject: (ticket, text) => {
        const job = this.jobs.get(ticket);
        return job !== undefined && !job.stop && !job.timedOut && job.ask?.closed !== true && job.process?.send(text) === true;
      },
    });
  }

  /**
   * An answer goes to the desk of its ticket's lane. Without a running ticket it goes to the desk that delivered it
   * before (a replay, known by its question) or to the first one, which reports it as attached.
   */
  private deskFor(event: Record<string, unknown>): AskDesk {
    const job = typeof event.ticket_id === "string" ? this.jobs.get(event.ticket_id) : undefined;
    return job ? this.desks[job.lane]! : this.desks.find(desk => desk.deliveredHow(String(event.question_id))) ?? this.desks[0]!;
  }

  /**
   * The ticket session's ask bridge, listening and running the ticket (its ID, timeout and start). When it
   * cannot be set up, the session runs without ask_master (logged): the tool is an aid, not a requirement.
   */
  private async openAsk({ id: ticket, lane }: Job, sessionId: string, startedAt: number): Promise<Ask | undefined> {
    let bridge: AskBridge | undefined;
    const desk = this.desks[lane]!;
    desk.begin(ticket);
    try {
      bridge = new AskBridge({ stateDir: resolve(this.options.stateDir), session: askSessionName(sessionId), ...desk.callbacks,
        ciStatus: args => this.operation("ci_status", args, true),
        searchTickets: args => this.operation("search_tickets", args, true) });
      await bridge.listen();
      bridge.startJob({ ticketId: ticket, timeoutSeconds: this.options.timeout, startedAt });
      return { bridge, ticket, closed: false };
    } catch (error) {
      report(`Ticket ${ticket}: ask_master is not available in this session: ${error instanceof Error ? error.message : "error"}`);
      await bridge?.close().catch(() => {});
      return undefined;
    }
  }

  /** The ticket is over: wake any waiting call, stop the bridge and remove its socket directory. */
  private async closeAsk(job: Job) {
    this.desks[job.lane]!.end();
    const state = job.ask;
    if (!state || state.closed) return;
    state.closed = true;
    try { await state.bridge.close(); } catch { report(`Ticket ${job.id}: could not close its ask bridge.`); }
  }

  // ---------- operator chat and stop ----------

  /**
   * Goal 19: the one soft-timeout warning, delivered like operator chat (a user message into the running session).
   * Never twice, never once the ticket is stopping, timed out, switching sessions or its turn has ended.
   */
  private softWarn(job: Job) {
    if (!job.warningDue || job.resuming || job.warned || this.jobs.get(job.id) !== job) return;
    job.warned = true;
    const process = job.process;
    if (job.stop || job.timedOut || !process || process.completed || !process.accepting) {
      report(`Ticket ${job.id}: no soft-timeout warning (the turn has ended or the ticket is stopping)`);
      return;
    }
    try {
      if (this.sendWarning(process)) {
        report(`Ticket ${job.id}: soft-timeout warning sent`);
      } else report(`Ticket ${job.id}: could not send the soft-timeout warning`);
    } catch (error) {
      report(`Ticket ${job.id}: could not send the soft-timeout warning (${error instanceof Error ? error.message : "error"})`);
    }
  }

  /** Sends the soft-timeout warning and marks it (warnTurns: the user messages before it). */
  private sendWarning(process: ClaudeSession): boolean {
    const turns = process.userMessages;
    if (!process.send(SOFT_TIMEOUT_WARNING)) return false;
    process.warnTurns = turns;
    return true;
  }

  /**
   * Goal 20 14b: the wait for background work (or the follow-up's answer) ends at the soft-timeout warning's time. A held
   * ticket with no turn running completes with what it has (logged) and the warning is not sent; with a turn running (the
   * notification's or the follow-up's), that turn's result completes it (wait.over: no new hold), so no warning either.
   * Returns true when the warning must not be sent.
   */
  private endBackgroundWait(job: Job): boolean {
    const process = job.process;
    if (this.jobs.get(job.id) !== job || !process || process.held === undefined || process.completed || job.stop || job.timedOut) return false;
    // The held (first success) result is the floor: at the deadline the ticket is done on it. A turn still running keeps
    // stdin open, so its result can still be joined (the late-result path); a stall ends at the hard timeout as done.
    this.completeHeld(job.id, process, "the deadline margin is reached", process.turnRunning);
    return true;
  }

  /** Goal 20 14b: complete a held ticket on its held result and close the session's input. */
  private completeHeld(id: string, process: ClaudeSession, why: string, keepOpen = false) {
    if (process.held === undefined || process.completed || !process.accepting || process.stopRequested) return;
    const held = process.held;
    process.held = undefined;
    clearTimeout(process.idleTimer);
    process.idleTimer = undefined;
    process.completed = true;
    process.cutHeld = true;
    process.finalCount = held + 1;
    report(`Ticket ${id}: stopped waiting (${why}); completing with result ${held + 1}`
      + ` (${process.background.size} background task(s) still pending)`);
    if (!keepOpen) process.endInput();
  }

  private dropChat(why: string) {
    const chat = this.chat;
    if (!chat) return;
    this.chat = undefined;
    clearTimeout(chat.timer);
    chat.process.endInput();
    // A chat session that is answering is cancelled; an idle one exits on its own (or is killed).
    void chat.process.stop(this.options.grace);
    report(`Chat session dropped: ${why}`);
  }

  /**
   * A chat message: to the ticket it names; without one, to the running ticket when there is exactly one (as with one
   * lane). With several running the worker does not guess: it answers which ones run.
   */
  private async onMessage(body: string, ticket: string | undefined, messageId: string, source: "Operator" | "Coordinator") {
    if (this.jobs.size) {
      if (!ticket && this.jobs.size > 1) return this.reply(severalRunning([...this.jobs.keys()]));
      const job = ticket ? this.jobs.get(ticket) : [...this.jobs.values()][0]!;
      if (!job) return this.reply(`Ticket ${ticket} is not running on this worker; nothing to deliver.`, ticket);
      if (job.stop) return this.reply(`Ticket ${job.id} is being stopped; message not delivered.`, job.id);
      if (job.switching) {
        job.switching.push(body);
        return this.reply(`Ticket ${job.id} is switching to a fresh session; the message will be delivered to it.`, job.id);
      }
      return this.reply(job.process?.send(body) ? `Message delivered to ticket ${job.id}'s session.`
        : `Ticket ${job.id} is finishing; message not delivered.`, job.id);
    }
    if (source === "Coordinator") return this.reply(`Ticket ${ticket} is not running on this worker; nothing to deliver.`, ticket);
    if (this.stopping) return this.reply("This worker is stopping; message not delivered.", ticket);
    let chat = this.chat;
    if (!chat || !chat.process.accepting) {
      let process: ClaudeSession;
      try {
        process = this.startSession(null);
      } catch (error) {
        report(`Chat: cannot start the sandboxed session: ${error instanceof Error ? error.message : "error"}`);
        return this.reply("Could not start a Claude session in its sandbox; message not delivered. See the worker's log.", ticket);
      }
      chat = { process };
      this.chat = chat;
      const current = chat;
      const original = process.onResult;
      process.onResult = (result, line) => {
        original?.(result, line);
        if (!result.isError) this.breaker.worked();
        void this.reply(result.text.trim() || (result.isError ? "The chat session reported an error." : "(no answer)"))
          .catch(() => report(`Could not deliver the chat answer to message ${messageId}`));
      };
      void process.exited.then(async () => {
        await process.cleanup();
        if (this.chat === current) { clearTimeout(current.timer); this.chat = undefined; }
      });
    }
    clearTimeout(chat.timer);
    const current = chat;
    chat.timer = setTimeout(() => { if (this.chat === current) this.dropChat("idle"); }, this.options.chatIdle);
    if (!chat.process.send(body)) await this.reply("The chat session ended; message not delivered.", ticket);
  }

  private async onStop(ticket: string) {
    const job = this.jobs.get(ticket);
    if (!job) return this.reply(`Ticket ${ticket} is not running on this worker; nothing to stop.`, ticket);
    if (job.stop) return;
    job.stop = true;
    job.files?.stop();
    job.ask?.bridge.endJob();
    report(`Stopping ticket ${ticket}`);
    await job.process?.stop(this.options.grace);
  }

  private serialize(task: () => Promise<void>) {
    this.serial = this.serial.then(task).catch(error => {
      if (!this.signal.aborted) report(`Operator request: ${error instanceof Error ? error.message : "failed"}`);
    });
  }

  private consume(ws: WebSocket, data: WebSocket.RawData) {
    let event: unknown;
    try { event = JSON.parse(data.toString()); } catch { return; }
    if (!isObject(event) || this.ended) return;
    if (event.kind === "usage_refresh") {
      this.reportUsage(true);
      return void this.probeUsage();
    }
    if (event.kind === "model_config") return this.applyModelPush(event);
    if (event.kind === "answer") return void this.deskFor(event).answer(event).catch(() => {});
    if (event.kind === "stop" && typeof event.ticket_id === "string" && ticketId.test(event.ticket_id)) {
      const ticket = event.ticket_id;
      report(`Operator asked to stop ticket ${ticket}`);
      // A stop must not wait behind a chat message, so it bypasses the queue.
      void this.onStop(ticket).catch(() => {});
      return;
    }
    if (event.kind === "message") {
      const messageId = typeof event.message_id === "number" || typeof event.message_id === "string" ? String(event.message_id) : undefined;
      if (!messageId || this.seenMessages.has(messageId)) return;
      this.seenMessages.add(messageId);
      if (this.seenMessages.size > 1024) this.seenMessages.delete(this.seenMessages.values().next().value!);
      // Any coordinator's message (the broker's from); without from (an older broker) only /v1/me's coordinator.
      const from = acceptsMessage(event, this.coordinator);
      const source = from === "operator" ? "Operator" : from === "coordinator" ? "Coordinator" : undefined;
      if (event.peer !== this.options.actor || !source || event.note === true || typeof event.body !== "string") return;
      const ticket = typeof event.ticket_id === "string" && ticketId.test(event.ticket_id) ? event.ticket_id : undefined;
      if (!ticket && (source === "Coordinator" || event.ticket_id != null)) return;
      const body = source === "Coordinator" ? coordinatorSteer(event, ticket!, event.body) : event.body;
      report(`${source} message ${messageId}${ticket ? ` about ticket ${ticket}` : ""}`);
      this.serialize(() => this.onMessage(body, ticket, messageId, source));
      return;
    }
    if (event.worker !== this.options.actor || typeof event.id !== "string" || !ticketId.test(event.id) || this.scheduler.has(event.id)) return;
    if (event.kind === "recover") {
      report(`Ticket ${event.id} was already claimed by an earlier session. Inspect its workspace before retrying.`);
    } else if (event.kind === "assigned" && !this.stopping) {
      if (this.scheduler.queued >= 128) return ws.close(1013, "Reconnect to replay queued events");
      this.scheduler.add(event.id);
    }
  }

  private async connect(): Promise<void> {
    // Re-read the coordinator on every (re)connect: it can be renamed while the worker runs. A failed lookup
    // (already reported by checkWorkerRole) keeps the last known value.
    this.coordinator = (await checkWorkerRole(this.options, this.signal)) ?? this.coordinator;
    this.signal.throwIfAborted();
    const url = new URL("v1/events", this.options.broker);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const socketPath = this.options.socket;
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url, {
        headers: { ...this.headers(),
          ...this.options.account ? { "X-Ticket-Account": this.options.account } : {} },
        handshakeTimeout: 15000, maxPayload: 65536,
        ...(socketPath ? { createConnection: () => createConnection(socketPath) } : {}),
      });
      this.ws = ws;
      const stop = () => ws.terminate();
      this.signal.addEventListener("abort", stop, { once: true });
      let ping: ReturnType<typeof setInterval> | undefined;
      let waiting = false;
      ws.on("open", () => {
        report(`Connected as ${this.options.actor}`);
        this.tokens.start();
        this.reportModels();
        this.reportUsage(true);
        this.probeWhenDue();
        this.noticeSandboxOff();
        ping = setInterval(() => {
          if (ws.readyState !== WebSocket.OPEN) return;
          if (waiting) ws.terminate();
          else { waiting = true; ws.ping(); }
        }, 20000);
      });
      ws.on("pong", () => { waiting = false; });
      ws.on("message", data => this.consume(ws, data));
      ws.on("unexpected-response", (_request, response) => {
        const status = response.statusCode;
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => { if (text.length < 4096) text += chunk; });
        response.once("end", () => {
          if (status === 409 && brokerError(text).includes(PINNED)) this.endSession("pinned", brokerError(text));
          ws.terminate();
          reject(new Error(`Broker connection returned HTTP ${status}`));
        });
      });
      ws.on("error", reject);
      ws.on("close", code => {
        if (code === CLOSE_SESSION_RESET) this.resetClosed();
        clearInterval(ping);
        if (this.ws === ws) this.ws = undefined;
        this.signal.removeEventListener("abort", stop);
        resolve();
      });
    });
  }

  /** The broker ended this session (reset or pinned out): cancel everything, call nothing, exit 3 or 4. */
  private endSession(kind: SessionEnd, detail?: string) {
    if (this.ended) return;
    this.ended = kind;
    this.endSessionWait();
    this.tokens.stop(true);
    this.exitCode = kind === "reset" ? EXIT_SESSION_RESET : EXIT_PINNED_ELSEWHERE;
    report(kind === "reset"
      ? "Session was reset by the operator. Not reconnecting; restart the worker to pin a new session."
      : `${detail ?? `${this.options.actor} is ${PINNED}`}. Not retrying; reset the session from the dashboard, then restart the worker.`);
    this.scheduler.clear();
    for (const job of this.jobs.values()) job.ended = kind;
    this.stopJobs();
    this.dropChat("the session ended");
    void this.drain().then(() => this.abort.abort());
  }

  /** Cancels every running ticket's session, all at the same time; each ticket's own runTicket reports it. */
  private stopJobs() {
    for (const job of this.jobs.values()) {
      job.stop = true;
      job.files?.stop();
      job.ask?.bridge.endJob();
      void job.process?.stop(this.options.grace);
    }
  }

  /** Waits (at most 20 s) for the running tickets and operator requests to settle. */
  private async drain() {
    const limit = new AbortController();
    await Promise.race([Promise.allSettled([this.scheduler.settled(), this.serial]),
      sleep(20000, undefined, { signal: limit.signal }).catch(() => {})]);
    limit.abort();
  }

  /**
   * SIGTERM/SIGINT (contract 2): claim nothing more, cancel the running sessions, report each ticket
   * failed "worker stopped", release the pin (best effort, 5 s), and exit 0.
   */
  async shutdown() {
    if (this.stopping || this.ended) return;
    this.stopping = true;
    this.endSessionWait();
    report("Stopping: no new tickets.");
    this.scheduler.clear();
    this.stopJobs();
    this.dropChat("the worker is stopping");
    await this.drain();
    this.tokens.stop();
    await this.trackRelease(async () => {
      try {
        // shutdown() runs only on SIGTERM/SIGINT: a deliberate stop (the broker marks the worker stopped).
        const status = await this.post("session/release", { reason: "stop" });
        report(status === 200 ? "Released the session." : `Session release answered HTTP ${status}.`);
        return status === 200;
      } catch {
        report("Could not release the session.");
        return false;
      }
    });
    this.abort.abort();
  }

  /** A 4000 close: see `released`. */
  private resetClosed() {
    if (this.released) return;
    if (this.releasing) this.resetDuringRelease = true;
    else this.endSession("reset");
  }

  /** Marks the release as in flight while `post` runs; a failed release after a 4000 close is a reset. */
  private async trackRelease(post: () => Promise<boolean>): Promise<boolean> {
    this.releasing = true;
    let ok = false;
    try { ok = await post(); } finally {
      this.releasing = false;
      this.released = ok;
      if (!ok && this.resetDuringRelease) this.endSession("reset");
    }
    return ok;
  }


  async run() {
    this.heartbeat = setInterval(() => {
      if (this.usage.expire()) this.reportUsage(true);
      else this.reportUsage();
      if (this.ws?.readyState === WebSocket.OPEN) this.probeWhenDue();
    }, Math.min(this.options.usageHeartbeat, 60_000));
    let delay = 1000;
    try {
      while (!this.signal.aborted && !this.ended) {
        const started = performance.now();
        try { await this.connect(); }
        catch (error) {
          if (error instanceof CoordinatorRoleError) {
            // A reconnect learned this actor is the coordinator: stop any running ticket before exiting.
            await this.shutdown();
            throw error;
          }
          if (!this.signal.aborted) report(error instanceof Error ? error.message : "Broker disconnected");
        }
        if (performance.now() - started > 20000) delay = 1000;
        if (this.ended || this.signal.aborted) break;
        try { await sleep(delay, undefined, { signal: this.signal }); } catch { break; }
        delay = Math.min(delay * 2, 20000);
      }
    } finally {
      clearInterval(this.heartbeat);
      this.scheduler.clear();
      await this.scheduler.settled();
      await this.serial;
      // Nothing a session started outlives the worker.
      await Promise.all([...this.jobs.values()].map(job => job.process?.cleanup()));
      await this.chat?.process.cleanup();
    }
  }

  get signalled() { return this.signal; }
}

class CoordinatorRoleError extends Error {}

/** Refuse to run as anything but a worker (GET /v1/me role "worker"); start anyway when the broker cannot be asked. */
async function checkWorkerRole(options: Options, signal?: AbortSignal) {
  let coordinator: string | undefined;
  // The /v1/me body; undefined for a broker from before /v1/me (404).
  let me: Record<string, unknown> | undefined;
  const timeout = AbortSignal.timeout(15000);
  try {
    const response = await fetch(new URL("v1/me", options.broker), {
      headers: { Authorization: "Bearer " + options.key, "X-Ticket-Actor": options.actor }, redirect: "error",
      unix: options.socket, signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (response.ok) {
      const data: unknown = await response.json();
      me = isObject(data) ? data : {};
      // Kept for the fallback of a message event without from (an older broker): see acceptsMessage.
      if (typeof me.coordinator === "string" && actorId.test(me.coordinator)) coordinator = me.coordinator;
    } else {
      await response.body?.cancel();
      if (response.status !== 404) {
        report(`Could not check this worker's role (HTTP ${response.status}); starting anyway.`);
        return;
      }
      coordinator = DEFAULT_COORDINATOR;
    }
  } catch {
    signal?.throwIfAborted();
    report("Could not reach the broker to check this worker's role; starting anyway.");
    return;
  }
  const refusal = workerRoleRefusal(options.actor, me);
  if (refusal) throw new CoordinatorRoleError(`${refusal}; a Claude worker must run as a worker`);
  return coordinator;
}

if (import.meta.main) {
  try {
    const options = config();
    // Fail closed, before anything reaches the broker: no role check, no connection, no claim.
    let unavailable: string | undefined;
    if (options) {
      try {
        // Before describeSandbox: it computes the layout, which refuses a home without the file.
        const created = options.sandbox.enabled ? ensureBashProfile(options.sandboxPaths.home) : undefined;
        if (created) report(`Created ${created}: it loads the login file bash read before; without it the sandbox would hide that file`);
        report(describeSandbox(options.sandbox, options.sandbox.enabled ? options.sandboxPaths : undefined));
        unavailable = sandboxPreflight(options);
      } catch (error) {
        unavailable = error instanceof Error ? error.message : "the sandbox check failed";
      }
    }
    if (unavailable !== undefined) {
      report(`Claude sandbox unavailable: ${unavailable}. Not connecting (exit ${EXIT_SANDBOX_UNAVAILABLE}); `
        + "fix bwrap or its AppArmor profile (deploy/systemd/README.md), or run with TICKET_CLAUDE_SANDBOX=off.");
      process.exitCode = EXIT_SANDBOX_UNAVAILABLE;
    } else if (options) {
      const coordinator = await checkWorkerRole(options);
      const worker = new Worker(options, process.env, coordinator);
      const stop = () => { void worker.shutdown(); };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      await worker.run();
      process.exitCode = worker.exitCode;
    }
  } catch (error) {
    report(error instanceof Error ? error.message : "Worker failed");
    process.exitCode = 1;
  }
}
