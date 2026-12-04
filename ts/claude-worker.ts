// Claude worker: runs each ticket in a fresh headless Claude Code session (ts/claude-headless.ts)
// and holds the broker pin like the Codex worker. Goal 7 contract:
// 1. a new session per ticket; operator chat during a ticket goes to that session (stream-json
//    input); chat while idle starts a fresh chat-only session, kept for follow-ups until it has
//    been idle for --chat-idle seconds (default 1800) or a ticket starts;
// 2. SIGTERM/SIGINT: stop claiming, cancel the running session (grace, then SIGKILL of its tree),
//    report the ticket failed "worker stopped", POST /v1/session/release (best effort, 5 s),
//    exit 0. A reset (close 4000) exits 3 and a pinned-out 409 exits 4, as for Codex;
// 3. every session runs in its own process group. On Linux cleanup also reaches escaped descendants;
// 4/5. model config: applies "next_turn" (each new session starts with the desired model and
//    effort), with the Opus and Sonnet subagents reported and passed to every session.
// Auth for Claude Code is the CLAUDE_CODE_OAUTH_TOKEN the launcher sets: it is passed through to the
// sessions and never read, printed or changed here; nothing ever logs in or out. Sessions run with
// CLAUDE_CONFIG_DIR = a worker-owned directory (--claude-home, default <state-dir>/claude-worker-home)
// whose settings.json the worker writes, so no session loads the user's plugins, hooks or status line.
// Goal 11 b: every session runs inside the bubblewrap sandbox of ts/claude-sandbox.ts
// (`bwrap <sandboxArgs> -- claude -p ...` with the allow-listed sessionEnvAllow() environment).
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
// returned question_id (or the wait); check waits for an answer to a question of this session. An answer that
// comes after its wait, while the session still takes input, is sent to it as a user message ("Late answer
// from master (question N): ..."); once the session ends it is not delivered (it stays with the ticket on the
// broker). The bridge's job ends when the ticket ends, stops or times out; chat sessions get no relay.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import WebSocket from "ws";
import { accountLabel, fileAccount } from "./account";
import { AskBridge, type AskOutcome, MAX_WAIT_SECONDS } from "./ask-bridge";
import { DEFAULT_COORDINATOR, actorId, isObject, RequestError } from "./auth";
import { ClaudeProcess, ClaudeUsage, type Exit, type ModelOption, type Totals, type TurnResult, addTotals, claudeModels, headlessArgs,
  prepareClaudeHome, remainderEvents, subagentReport, tokenEventOf } from "./claude-headless";
import { EXIT_SANDBOX_UNAVAILABLE, SANDBOX_USAGE, type SandboxPaths, type SandboxSwitch, askSocketInside, describeSandbox, preflight, sandboxArgs,
  sandboxEnabled, sandboxLayout, sandboxOptions, sessionEnvAllow, within } from "./claude-sandbox";
import { DEFAULT_QUOTA_TTL_MINUTES } from "./gemini-usage";
import { ProcTree } from "./proc-tree";
import { type Billing, TokenQueue } from "./token-queue";

export type Options = {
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
  /** Extra arguments for every session (--claude-arg, repeatable). */
  extra: string[];
  /** Whether sessions run in the bubblewrap sandbox (sandboxEnabled), and its paths. */
  sandbox: SandboxSwitch;
  sandboxPaths: SandboxPaths;
  /** The bun that runs the sessions' ask-relay (the worker's own, ~/.bun/bin/bun). */
  bun: string;
  /** The ask-relay script, <runtime>/ts/ask-relay.ts. */
  relay: string;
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

type SessionEnd = "reset" | "pinned";
/** A ticket session's ask_master state (Goal 12). */
type Ask = {
  bridge: AskBridge;
  ticket: string;
  /** The question IDs this session asked (the broker's answers to ask_master). */
  questions: Set<string>;
  /** Answers pushed for this ticket, by question ID (a replayed one is ignored). */
  answers: Map<string, string>;
  /** A call waiting for the answer to this question. */
  waiters: Map<string, (answer: string | null) => void>;
  closed: boolean;
};
type Job = { id: string; process?: ClaudeSession; stop: boolean; timedOut: boolean; ended?: SessionEnd; ask?: Ask };
/** What a session starts with: model and effort (null: Claude Code's own default) and whether a ticket's run set them. */
type SessionModel = { model: string | null; effort: string | null; override: boolean };
type Chat = { process: ClaudeSession; timer?: ReturnType<typeof setTimeout> };

const report = (message: string) => console.error(`[ticket-claude] ${message}`);

class ClaudeSession extends ClaudeProcess {
  private readonly tree: ProcTree;
  private stopping?: Promise<Exit>;
  /** The model its system/init line names (what really runs), once seen. */
  initModel?: string;

  constructor(sessionId: string, command: string, args: string[], cwd: string, env: Record<string, string>) {
    const tree = new ProcTree(() => report("Some Claude session processes are still present after SIGKILL."), sessionId);
    super(sessionId, command, args, cwd, tree.env(env), report);
    this.tree = tree;
    tree.attach(this.pid);
  }

  override stop(graceMs: number): Promise<Exit> {
    return this.stopping ??= process.platform === "linux" ? this.stopTree(graceMs) : super.stop(graceMs);
  }

  private async stopTree(graceMs: number): Promise<Exit> {
    this.endInput();
    await this.tree.stop(graceMs, this.exited);
    return this.exited;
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
 * ~/.claude (its plugins, hooks, status line or stored login).
 */
export function sessionEnv(env: Record<string, string | undefined>, claudeHome: string): Record<string, string> {
  return { ...Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] =>
    entry[1] !== undefined && !entry[0].startsWith("TICKET_") && entry[0] !== "CLAUDECODE")), CLAUDE_CONFIG_DIR: claudeHome };
}

/** How a session is spawned: the command, its argv and its environment (before ProcTree's marker). */
export type SessionCommand = { command: string; args: string[]; env: Record<string, string> };

/**
 * Sandbox on: `bwrap <sandboxArgs(paths)> -- <claude> <args>` with the allow-listed environment
 * (sessionEnvAllow). Off: claude itself with sessionEnv. sandboxArgs reads the layout again for every
 * session (a new ~/.claude.json backup is masked too) and throws when it cannot protect it.
 */
export function sessionCommand(options: Pick<Options, "claude" | "claudeHome" | "sandbox" | "sandboxPaths">, args: string[],
                               env: Record<string, string | undefined>, askDir?: string): SessionCommand {
  if (!options.sandbox.enabled) return { command: options.claude, args, env: sessionEnv(env, options.claudeHome) };
  const [command, ...wrapper] = sandboxArgs(askDir === undefined ? options.sandboxPaths : { ...options.sandboxPaths, askDir });
  return { command, args: [...wrapper, options.claude, ...args], env: sessionEnvAllow(env, options.claudeHome) };
}

/** The relay's per-call timeout in the session's MCP config: the longest ask_master wait plus a minute. */
export const RELAY_TIMEOUT_MS = (MAX_WAIT_SECONDS + 60) * 1000;
/** A late answer reaches the session as a user message that starts with this. */
export const LATE_ANSWER_PREFIX = "Late answer from master";
const questionId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

/** A session's ask directory name: 16 hex digits of its session ID (a short socket path, 64 bits). */
export const askSessionName = (sessionId: string) => sessionId.replace(/-/g, "").slice(0, 16);

/**
 * The session's --mcp-config (Goal 12): the stdio server "ticket" runs the ask-relay with the bridge's socket
 * (inside the sandbox: its read-only bind, askSocketInside) and nonce. Nothing else reaches the relay: no
 * broker token, no TICKET_* setting of the worker.
 */
export function askMcpConfig(options: Pick<Options, "bun" | "relay" | "sandbox">, bridge: { socketPath: string; nonce: string }): string {
  const env = { TICKET_ASK_SOCKET: options.sandbox.enabled ? askSocketInside() : bridge.socketPath, TICKET_ASK_NONCE: bridge.nonce };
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
    "claude-arg": { type: "string", multiple: true },
    ...sandboxOptions,
    help: { type: "boolean" },
  } });
  if (values.help) {
    console.log("Usage: bun ts/claude-worker.ts --actor ID --cwd PROJECT [--broker URL] [--token-file PATH] [--socket PATH] "
      + "[--claude COMMAND] [--timeout SECONDS] [--chat-idle SECONDS] [--stop-grace SECONDS] [--state-dir DIR] [--claude-home DIR] "
      + `[--usage-heartbeat SECONDS] [--claude-arg ARG ...] ${SANDBOX_USAGE}\n`
      + "Claude Code authenticates with CLAUDE_CODE_OAUTH_TOKEN (or ANTHROPIC_API_KEY) from the environment.\n"
      + "Sessions run in a bubblewrap sandbox; --no-sandbox or TICKET_CLAUDE_SANDBOX=off runs them without it.");
    return;
  }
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
  const ttl = Number(env.TICKET_CLAUDE_QUOTA_TTL_MINUTES ?? DEFAULT_QUOTA_TTL_MINUTES);
  if (!Number.isFinite(ttl) || ttl <= 0 || ttl > 7 * 1440) throw new Error("TICKET_CLAUDE_QUOTA_TTL_MINUTES must be 1..10080 minutes");
  const stateDir = values["state-dir"] ?? join(homedir(), ".ticket-channel");
  const cwd = realpathSync(values.cwd);
  const claudeHome = prepareClaudeHome(values["claude-home"] ?? join(stateDir, "claude-worker-home"));
  return { actor, broker, socket: values.socket, cwd, timeout, claude, key, stateDir, claudeHome,
    sandbox, sandboxPaths: { home: homedir(), claudeHome, stateDir, tokenFile, cwd },
    account: env.TICKET_ACCOUNT ? accountLabel(env.TICKET_ACCOUNT) : fileAccount(env, actor, report),
    chatIdle: seconds("chat-idle", values["chat-idle"], 86400), grace: seconds("stop-grace", values["stop-grace"], 60),
    usageHeartbeat: seconds("usage-heartbeat", values["usage-heartbeat"], 86400), quotaTtl: ttl * 60_000,
    extra: values["claude-arg"] ?? [], bun: process.execPath, relay: join(import.meta.dir, "ask-relay.ts") };
}

export class Worker {
  private queue: string[] = [];
  private pending = new Set<string>();
  private processing?: Promise<void>;
  private serial: Promise<void> = Promise.resolve();
  private seenMessages = new Set<string>();
  private job?: Job;
  private chat?: Chat;
  private ended?: SessionEnd;
  /** Set on SIGTERM/SIGINT: claim nothing more, finish the running ticket as "worker stopped". */
  private stopping = false;
  /**
   * The broker closes the socket with 4000 both for an operator reset and after this worker's own
   * POST /v1/session/release. Only a release that answered ok makes a 4000 close ours; one that comes
   * while the release is in flight waits for its answer; any other 4000 is a reset (exit 3).
   */
  private releasing = false;
  private released = false;
  private resetDuringRelease = false;
  exitCode = 0;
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

  constructor(private options: Options, private env: Record<string, string | undefined> = process.env) {
    this.billing = claudeBilling(env);
    this.usage = new ClaudeUsage(Date.now, options.quotaTtl, env);
    this.tokens = new TokenQueue({
      broker: options.broker, socket: options.socket, billing: this.billing,
      costSource: this.billing === "api_key" ? "client" : null, log: report,
      state: { path: join(options.stateDir, `${options.actor}.claude-worker`), actor: options.actor, account: options.account },
      authorize: () => ({ headers: this.headers() }),
      onPinned: () => this.endSession("pinned"),
    });
  }

  private headers() {
    return { Authorization: "Bearer " + this.options.key, "X-Ticket-Actor": this.options.actor,
      "X-Ticket-Client": CLIENT, "X-Ticket-Session": SESSION_ID, "X-Ticket-Capabilities": CAPABILITIES };
  }

  /** A broker tool call, retried on network and server errors until the worker is told to quit. */
  private async operation(tool: string, payload: Record<string, unknown>, once = false): Promise<Record<string, unknown>> {
    let delay = 1000;
    while (true) {
      if (this.ended) throw new RequestError(409, `Session ended (${this.ended}); not calling the broker`);
      if (this.signal.aborted) throw new Error("worker exiting");
      try {
        const response = await fetch(new URL("v1/tools/" + tool, this.options.broker), {
          method: "POST", headers: { ...this.headers(), "content-type": "application/json" },
          body: JSON.stringify(payload), redirect: "error", unix: this.options.socket,
          signal: AbortSignal.any([this.signal, AbortSignal.timeout(once ? 5000 : 15000)]),
        });
        if (!response.ok) {
          const error = brokerError(await response.text());
          if (response.status === 409 && error.includes(PINNED)) {
            this.endSession("pinned", error);
            throw new RequestError(409, error);
          }
          if (![408, 429].includes(response.status) && response.status < 500) throw new RequestError(response.status, error);
          throw new Error(`Broker returned HTTP ${response.status}`);
        }
        const data: unknown = await response.json();
        if (!isObject(data)) throw new Error("Invalid broker response");
        return data;
      } catch (error) {
        if (error instanceof RequestError || once) throw error;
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

  private reply(body: string, ticket?: string) {
    if (this.ended) return Promise.resolve();
    return this.operation("reply", ticket ? { body, ticket_id: ticket } : { body }, this.stopping).then(() => {});
  }

  /** finish_task; ran: the model and effort that really ran (Goal 12), each sent when known. */
  private async finish(id: string, status: "done" | "failed", result: string,
                       ran: { model: string | null; effort: string | null } = { model: null, effort: null }) {
    const text = Array.from(result.trim() || (status === "done" ? "Done." : "Failed.")).slice(0, 12000).join("");
    await this.operation("finish_task", { id, status, result: text,
      ...(ran.model ? { model: ran.model } : {}), ...(ran.effort ? { effort: ran.effort } : {}) }, this.stopping);
    report(`Reported ticket ${id} as ${status}`);
  }

  // ---------- usage and model config ----------

  private reportUsage(force = false) {
    const body = this.usage.body();
    const key = JSON.stringify({ ...body, observed_at: null });
    if (!force && key === this.usageSent) return;
    this.usageSent = key;
    this.post("usage", body).catch(() => { this.usageSent = undefined; });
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
                       sessionId: string = randomUUID(), ask?: AskBridge): ClaudeSession {
    const args = headlessArgs({ sessionId, model: spec.model, effort: spec.effort, extra: this.options.extra,
      ...(ask ? { mcpConfig: askMcpConfig(this.options, ask) } : {}) });
    const spawn = sessionCommand(this.options, args, this.env, ask?.dir);
    if (!this.options.sandbox.enabled) {
      report(`WARNING: Claude session ${sessionId} runs WITHOUT the sandbox (${switchName(this.options.sandbox)}): it sees the whole home directory.`);
    }
    const process = new ClaudeSession(sessionId, spawn.command, spawn.args, this.options.cwd, spawn.env);
    // Per-message events by model, so that the session's remainder never counts them again.
    const reported = new Map<string, Totals>();
    void process.exited.then(() => {
      for (const event of remainderEvents(process.results.at(-1)?.modelUsage, reported, sessionId, ticket)) this.tokens.enqueue(event);
    });
    process.onLine = line => {
      if (line.type === "system" && line.subtype === "init" && typeof line.model === "string") {
        process.initModel = line.model;
        // A ticket's own model (Goal 12 run) is not the worker's default: report nothing from it.
        if (!spec.override && line.model !== this.lastModel) {
          this.lastModel = line.model;
          this.reportModels();
        }
      }
      if (line.type === "rate_limit_event" && this.usage.rateLimit(line.rate_limit_info)) this.reportUsage(true);
      if (line.type === "assistant" && line.error) {
        const message = isObject(line.message) && Array.isArray(line.message.content)
          ? line.message.content.map(part => isObject(part) && typeof part.text === "string" ? part.text : "").join(" ") : "";
        if (this.usage.failed(line.error, message)) this.reportUsage(true);
      }
      const event = tokenEventOf(line, sessionId, ticket);
      if (event) {
        addTotals(reported, event);
        this.tokens.enqueue(event);
      }
    };
    process.onResult = result => {
      // The session is alive while it reports a turn: record its tree now, so what the turn left running
      // (a background job, a detached child) stays the session's once the session exits.
      process.observe();
      if (!result.isError && this.usage.succeeded()) this.reportUsage(true);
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

  /** Runs one ticket in its own session and reports it; run is the claim answer's (Goal 12; absent from older brokers). */
  private async runTicket(id: string, body: string, run?: unknown) {
    const startedAt = Date.now();
    const job: Job = { id, stop: false, timedOut: false };
    this.job = job;
    this.dropChat("a ticket started");
    const spec = ticketSessionModel(run, this.desired, this.models);
    if (spec.ignored.length) report(`Ticket ${id}: ignoring the broker's ${spec.ignored.join(" and ")} for this ticket; using the default`);
    if (spec.override) report(`Ticket ${id} runs with model ${spec.model ?? "default"}, effort ${spec.effort ?? "default"}`);
    const sessionId = randomUUID();
    job.ask = await this.openAsk(id, sessionId, startedAt);
    if (job.stop) {
      // Stopped (or the worker's session ended) while the ask bridge was set up: no session was started.
      await this.closeAsk(job);
      this.job = undefined;
      if (job.ended) report(`Ticket ${id} not reported: this worker's session ${job.ended === "reset" ? "was reset" : "is pinned out"}`);
      else if (this.stopping) await this.finish(id, "failed", STOPPED);
      else {
        await this.finish(id, "failed", "Stopped by operator");
        await this.reply(`Stopped ticket ${id} before its Claude session started; the ticket was reported as failed.`, id);
      }
      return;
    }
    let process: ClaudeSession;
    try {
      process = this.startSession(id, spec, sessionId, job.ask?.bridge);
    } catch (error) {
      await this.closeAsk(job);
      this.job = undefined;
      const reason = error instanceof Error ? error.message : "error";
      report(`Ticket ${id}: cannot start the sandboxed session: ${reason}`);
      await this.finish(id, "failed", `Could not start the Claude session in its sandbox: ${reason}. The worker took no action.`);
      return;
    }
    job.process = process;
    // A turn's result ends the ticket once nothing more is queued: closing stdin lets Claude Code
    // finish what it already read (a chat message just sent included) and exit.
    process.onResult = (original => (result: TurnResult, line: Record<string, unknown>) => {
      original?.(result, line);
      const queued = typeof line.queued_turn_count === "number" ? line.queued_turn_count : 0;
      if (queued <= 0) process.endInput();
    })(process.onResult);
    process.send(body);
    const timer = setTimeout(() => {
      job.timedOut = true;
      job.ask?.bridge.endJob();
      void process.stop(this.options.grace);
    }, this.options.timeout * 1000);
    let exit;
    try { exit = await process.exited; }
    finally { clearTimeout(timer); await process.cleanup(); await this.closeAsk(job); }
    this.job = undefined;
    const last = process.results.at(-1);
    // What really ran: the init line's model (else the one it was given) and the effort it was given.
    const ran = { model: process.initModel ?? spec.model, effort: spec.effort };
    if (job.ended) {
      report(`Ticket ${id} not reported: this worker's session ${job.ended === "reset" ? "was reset" : "is pinned out"}`);
    } else if (this.stopping && job.stop) {
      await this.finish(id, "failed", STOPPED, ran);
    } else if (job.stop) {
      await this.finish(id, "failed", "Stopped by operator", ran);
      await this.reply(`Stopped ticket ${id}: its Claude session was cancelled and the ticket reported as failed.`, id);
    } else if (job.timedOut) {
      await this.finish(id, "failed", `Timed out after ${this.options.timeout} s; the Claude session was killed. `
        + "Inspect the workspace before retrying.", ran);
    } else if (last && !last.isError) {
      await this.finish(id, "done", last.text, ran);
    } else if (last) {
      await this.finish(id, "failed", `Claude Code error${last.apiError ? ` (${last.apiError})` : ""}: ${last.text || "no result"}. `
        + "Inspect the workspace before retrying.", ran);
    } else {
      await this.finish(id, "failed", `Claude Code exited (${exit.signal ?? `code ${exit.code}`}) without a result. `
        + "Inspect the workspace before retrying.", ran);
    }
  }

  private async processQueue() {
    while (this.queue.length && !this.signal.aborted && !this.stopping && !this.ended) {
      const id = this.queue.shift()!;
      try {
        const claim = await this.operation("claim_task", { id });
        if (claim.claimed_now !== true || typeof claim.body !== "string") {
          report(`Ticket ${id} was already claimed or finished`);
          continue;
        }
        if (this.ended) break;
        if (this.stopping) {
          await this.finish(id, "failed", STOPPED);
          break;
        }
        await this.runTicket(id, claim.body, claim.run);
      } catch (error) {
        if (this.signal.aborted) break;
        report(`Ticket ${id}: ${error instanceof Error ? error.message : "worker error"}`);
      } finally {
        this.pending.delete(id);
      }
    }
  }

  // ---------- ask_master (Goal 12) ----------

  /**
   * The ticket session's ask bridge, listening and running the ticket (its ID, timeout and start). When it
   * cannot be set up, the session runs without ask_master (logged): the tool is an aid, not a requirement.
   */
  private async openAsk(ticket: string, sessionId: string, startedAt: number): Promise<Ask | undefined> {
    let bridge: AskBridge | undefined;
    try {
      // The callbacks run only once the bridge listens, after state is set.
      let state: Ask | undefined;
      bridge = new AskBridge({ stateDir: resolve(this.options.stateDir), session: askSessionName(sessionId),
        ask: (ticketId, question, wait, signal) => this.askMaster(state!, ticketId, question, wait, signal),
        check: (id, wait, signal) => this.checkAnswer(state!, id, wait, signal) });
      state = { bridge, ticket, questions: new Set(), answers: new Map(), waiters: new Map(), closed: false };
      await bridge.listen();
      bridge.startJob({ ticketId: ticket, timeoutSeconds: this.options.timeout, startedAt });
      return state;
    } catch (error) {
      report(`Ticket ${ticket}: ask_master is not available in this session: ${error instanceof Error ? error.message : "error"}`);
      await bridge?.close().catch(() => {});
      return undefined;
    }
  }

  /** The ticket is over: wake any waiting call, stop the bridge and remove its socket directory. */
  private async closeAsk(job: Job) {
    const state = job.ask;
    if (!state || state.closed) return;
    state.closed = true;
    for (const done of [...state.waiters.values()]) done(null);
    try { await state.bridge.close(); } catch { report(`Ticket ${job.id}: could not close its ask bridge.`); }
  }

  /** The bridge's ask: the broker op ask_master, then the answer push for its question_id, or the wait. */
  private async askMaster(state: Ask, ticket: string, question: string, wait: number, signal: AbortSignal): Promise<AskOutcome> {
    const answer = await this.operation("ask_master", { ticket_id: ticket, body: question, wait_seconds: wait }, true);
    const raw = answer.question_id;
    const id = typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? String(raw) : typeof raw === "string" ? raw : "";
    if (!questionId.test(id)) {
      // No question was recorded: the broker's notice says why (master cannot receive it).
      const notice = [answer.notice, answer.error, answer.message].find(value => typeof value === "string" && value.trim());
      throw new Error(typeof notice === "string" ? notice.trim() : "master cannot receive the question now");
    }
    report(`Ticket ${ticket}: asked master (question ${id})`);
    if (state.closed) return { question_id: id, answer: null };
    state.questions.add(id);
    const until = typeof answer.wait_until === "string" ? Date.parse(answer.wait_until) : NaN;
    const ms = Math.min(wait * 1000, Number.isFinite(until) ? until - Date.now() : Infinity);
    return { question_id: id, answer: await this.waitAnswer(state, id, ms, signal) };
  }

  /** The bridge's check: only for a question this session asked. */
  private async checkAnswer(state: Ask, id: string, wait: number, signal: AbortSignal): Promise<AskOutcome> {
    if (!state.questions.has(id)) throw new Error(`question ${id} was not asked in this ticket's session`);
    return { question_id: id, answer: await this.waitAnswer(state, id, wait * 1000, signal) };
  }

  /** The answer already pushed, or the next push for id within ms; null when none comes or the call ends. */
  private waitAnswer(state: Ask, id: string, ms: number, signal: AbortSignal): Promise<string | null> {
    const known = state.answers.get(id);
    if (known !== undefined) return Promise.resolve(known);
    if (!(ms > 0) || state.closed || signal.aborted) return Promise.resolve(null);
    return new Promise(resolve => {
      const done = (answer: string | null) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", aborted);
        if (state.waiters.get(id) === done) state.waiters.delete(id);
        resolve(answer);
      };
      const aborted = () => done(null);
      const timer = setTimeout(aborted, ms);
      signal.addEventListener("abort", aborted, { once: true });
      state.waiters.set(id, done);
    });
  }

  /**
   * A pushed {kind: "answer", question_id, ticket_id, body}: wakes the call waiting for it; a late one (no call
   * waits) goes to the still-running session as a user message. A replay of an answer already seen, or an answer
   * for a ticket whose session is not running here, is not delivered (it stays with the ticket on the broker).
   */
  private onAnswer(event: Record<string, unknown>) {
    const raw = event.question_id;
    const id = typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? String(raw) : typeof raw === "string" ? raw : "";
    const ticket = event.ticket_id;
    if (!questionId.test(id) || typeof ticket !== "string" || !ticketId.test(ticket) || typeof event.body !== "string" || !event.body.trim()) {
      report("Ignoring an invalid answer from the broker.");
      return;
    }
    const job = this.job;
    const state = job?.ask;
    if (!job || !state || state.closed || state.ticket !== ticket) {
      report(`Answer to question ${id}: ticket ${ticket}'s session is not running here; not delivered.`);
      return;
    }
    if (state.answers.has(id)) return;
    state.answers.set(id, event.body);
    const waiting = state.waiters.get(id);
    if (waiting) {
      report(`Ticket ${ticket}: master answered question ${id}`);
      waiting(event.body);
      return;
    }
    // Not (yet) a question of this session: kept, in case its ask_master call has not returned yet.
    if (!state.questions.has(id)) return;
    const sent = !job.stop && !job.timedOut && job.process?.send(`${LATE_ANSWER_PREFIX} (question ${id}):\n${event.body}`) === true;
    report(sent ? `Ticket ${ticket}: late answer to question ${id} sent to its session`
      : `Ticket ${ticket}: late answer to question ${id} not delivered: its session is ending`);
  }

  // ---------- operator chat and stop ----------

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

  private async onMessage(body: string, ticket: string | undefined, messageId: string) {
    const job = this.job;
    if (job) {
      if (ticket && ticket !== job.id) return this.reply(`Ticket ${ticket} is not running on this worker; nothing to deliver.`, ticket);
      if (job.stop) return this.reply(`Ticket ${job.id} is being stopped; message not delivered.`, job.id);
      return this.reply(job.process?.send(body) ? `Message delivered to ticket ${job.id}'s session.`
        : `Ticket ${job.id} is finishing; message not delivered.`, job.id);
    }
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
    const job = this.job;
    if (job?.id !== ticket) return this.reply(`Ticket ${ticket} is not running on this worker; nothing to stop.`, ticket);
    if (job.stop) return;
    job.stop = true;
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
    if (event.kind === "usage_refresh") return this.reportUsage(true);
    if (event.kind === "model_config") return this.applyModelPush(event);
    if (event.kind === "answer") return this.onAnswer(event);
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
      if (event.peer !== this.options.actor || event.sender !== "operator" || event.note === true || typeof event.body !== "string") return;
      const ticket = typeof event.ticket_id === "string" && ticketId.test(event.ticket_id) ? event.ticket_id : undefined;
      const body = event.body;
      report(`Operator message ${messageId}${ticket ? ` about ticket ${ticket}` : ""}`);
      this.serialize(() => this.onMessage(body, ticket, messageId));
      return;
    }
    if (event.worker !== this.options.actor || typeof event.id !== "string" || !ticketId.test(event.id) || this.pending.has(event.id)) return;
    if (event.kind === "recover") {
      report(`Ticket ${event.id} was already claimed by an earlier session. Inspect its workspace before retrying.`);
    } else if (event.kind === "assigned" && !this.stopping) {
      if (this.queue.length >= 128) return ws.close(1013, "Reconnect to replay queued events");
      this.pending.add(event.id);
      this.queue.push(event.id);
      this.processing ??= this.processQueue().finally(() => { this.processing = undefined; });
    }
  }

  private async connect(): Promise<void> {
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
    this.tokens.stop(true);
    this.exitCode = kind === "reset" ? EXIT_SESSION_RESET : EXIT_PINNED_ELSEWHERE;
    report(kind === "reset"
      ? "Session was reset by the operator. Not reconnecting; restart the worker to pin a new session."
      : `${detail ?? `${this.options.actor} is ${PINNED}`}. Not retrying; reset the session from the dashboard, then restart the worker.`);
    this.queue.length = 0;
    if (this.job) {
      this.job.ended = kind;
      this.job.stop = true;
      this.job.ask?.bridge.endJob();
      void this.job.process?.stop(this.options.grace);
    }
    this.dropChat("the session ended");
    void this.drain().then(() => this.abort.abort());
  }

  /** Waits (at most 20 s) for the running ticket and operator requests to settle. */
  private async drain() {
    const limit = new AbortController();
    await Promise.race([Promise.allSettled([this.processing, this.serial]),
      sleep(20000, undefined, { signal: limit.signal }).catch(() => {})]);
    limit.abort();
  }

  /**
   * SIGTERM/SIGINT (contract 2): claim nothing more, cancel the running session, report its ticket
   * failed "worker stopped", release the pin (best effort, 5 s), and exit 0.
   */
  async shutdown() {
    if (this.stopping || this.ended) return;
    this.stopping = true;
    report("Stopping: no new tickets.");
    this.queue.length = 0;
    if (this.job) {
      this.job.stop = true;
      this.job.ask?.bridge.endJob();
      void this.job.process?.stop(this.options.grace);
    }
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
    }, Math.min(this.options.usageHeartbeat, 60_000));
    let delay = 1000;
    try {
      while (!this.signal.aborted && !this.ended) {
        const started = performance.now();
        try { await this.connect(); }
        catch (error) { if (!this.signal.aborted) report(error instanceof Error ? error.message : "Broker disconnected"); }
        if (performance.now() - started > 20000) delay = 1000;
        if (this.ended || this.signal.aborted) break;
        try { await sleep(delay, undefined, { signal: this.signal }); } catch { break; }
        delay = Math.min(delay * 2, 20000);
      }
    } finally {
      clearInterval(this.heartbeat);
      await this.processing;
      await this.serial;
      // Nothing a session started outlives the worker.
      await this.job?.process?.cleanup();
      await this.chat?.process.cleanup();
    }
  }

  get signalled() { return this.signal; }
}

/** Refuse to run as the coordinator (GET /v1/me); start anyway when the broker cannot be asked. */
async function checkWorkerRole(options: Options) {
  let coordinator = DEFAULT_COORDINATOR;
  let role: unknown;
  try {
    const response = await fetch(new URL("v1/me", options.broker), {
      headers: { Authorization: "Bearer " + options.key, "X-Ticket-Actor": options.actor }, redirect: "error",
      unix: options.socket, signal: AbortSignal.timeout(15000),
    });
    if (response.ok) {
      const data: unknown = await response.json();
      if (isObject(data) && typeof data.coordinator === "string") ({ coordinator, role } = data);
    } else {
      await response.body?.cancel();
      if (response.status !== 404) return report(`Could not check this worker's role (HTTP ${response.status}); starting anyway.`);
    }
  } catch {
    return report("Could not reach the broker to check this worker's role; starting anyway.");
  }
  if (role === "coordinator" || options.actor === coordinator) {
    throw new Error(`${options.actor} is the broker's coordinator; a Claude worker must run as a worker`);
  }
}

if (import.meta.main) {
  try {
    const options = config();
    // Fail closed, before anything reaches the broker: no role check, no connection, no claim.
    let unavailable: string | undefined;
    if (options) {
      try {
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
      await checkWorkerRole(options);
      const worker = new Worker(options);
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
