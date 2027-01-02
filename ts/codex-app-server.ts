import { spawn, type ChildProcessByStdio } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { isObject, storableText } from "./auth";
import { codexHome } from "./account";
import { DEFAULT_SANDBOX, describeSandbox, threadSandbox, turnSandbox, type SandboxConfig } from "./codex-sandbox";
import { codexTokenDelta, codexTokenTotals, ZERO_CODEX_TOKENS, type CodexTokenTotals } from "./codex-usage";
import { ErrorTail } from "./error-tail";
import { EFFORTS, resolveAlias } from "./model-tiers";
import { ProcTree } from "./proc-tree";
import { containedArgv, DEFAULT_BWRAP, type ContainmentSwitch } from "./session-pidns";
import { tokenModel, type TokenEvent } from "./token-queue";
import { BRANCH_HYGIENE_POLICY, EXPLORE_POLICY, FILES_POLICY, PARALLEL_POLICY, TEST_BUDGET_POLICY } from "./worker-policy";
import { sanitizeResultText } from "./result-text";

type Process = ChildProcessByStdio<Writable, Readable, Readable>;
/**
 * How a turn ended. `failure` holds the App Server's TurnError (message and codexErrorInfo) when the
 * turn itself failed; `completed` is true when the turn ran to the end (even with a BLOCKED: answer).
 */
export type Outcome = {
  status: "done" | "failed"; result: string; interrupted?: boolean; completed?: boolean; timedOut?: boolean;
  failure?: { message: string; codexErrorInfo: unknown };
  /** The model and effort the turn ran with (its selection at turn/start). */
  ran?: ModelSelection;
};
export type ModelSelection = { model: string | null; effort: string | null };
export type ModelOption = { id: string; label: string; efforts: string[]; default_effort: string | null };
type CatalogEntry = { option: ModelOption; slug: string; isDefault: boolean; defaultEffort: string | null };
export type ModelCatalog = { models: CatalogEntry[]; configured: ModelSelection };
export type SubagentModel = { role: "sol" | "terra"; model: string; effort: "medium" | "high" };

const SUBAGENT_ROLES = [
  { role: "sol", effort: "medium", description: "Use for bounded implementation, reading, and review." },
  { role: "terra", effort: "high", description: "Use for difficult reasoning and independent validation." },
] as const;

/** The newest gpt-N-sol or gpt-N-terra in the catalog (model-tiers' resolveAlias of sol-latest or terra-latest). */
function newestForRole(models: CatalogEntry[], role: SubagentModel["role"]): CatalogEntry | undefined {
  const id = resolveAlias(`${role}-latest`, models.map(entry => entry.option.id));
  return id === null ? undefined : models.find(entry => entry.option.id === id);
}

const runText = (value: unknown) => typeof value === "string" && /^[A-Za-z0-9][\x20-\x7e]{0,99}$/.test(value) ? value : null;
/** Efforts a ticket falls back to on its own: never above high, which only the run itself may name. */
const RUN_EFFORTS: readonly string[] = EFFORTS.codex;

/**
 * A ticket's model selection from the claim answer's run (Goal 12) and the worker's default (its model
 * override; it never changes). A missing or null run (an older broker, or nothing to change) and a null field
 * keep the default. run.model goes through resolveAlias (sol-latest: the newest gpt-N-sol in the catalog) and
 * must be a catalog model, else it is ignored. The run's effort must be one the chosen model offers (above
 * high too: the broker sends that only when the ticket asked for it); otherwise it is clamped to the model's
 * default_effort. `ignored` names the fields not used as given;
 * `override` says a run field was applied.
 */
export function ticketRunSelection(run: unknown, catalog: ModelCatalog | undefined, defaults: ModelSelection)
  : { selection: ModelSelection; ignored: string[]; override: boolean } {
  const ignored: string[] = [];
  if (!isObject(run) || (run.model == null && run.effort == null)) return { selection: defaults, ignored, override: false };
  const models = catalog?.models ?? [];
  const find = (id: string | null) => id === null ? undefined
    : models.find(entry => entry.option.id === id) ?? models.find(entry => entry.slug === id);
  let model = defaults.model;
  let override = false;
  if (run.model != null) {
    const text = runText(run.model);
    const entry = text === null ? undefined : find(resolveAlias(text, models.map(item => item.option.id)));
    if (entry) [model, override] = [entry.option.id, true];
    else ignored.push("model");
  }
  // The chosen model's catalog entry: the run's, else the worker default's (or the catalog default).
  const entry = find(model) ?? (model === null ? models.find(item => item.isDefault) : undefined);
  const offers = (effort: string | null) => effort !== null && !!entry?.option.efforts.includes(effort);
  const allowed = (effort: string | null) => offers(effort) && RUN_EFFORTS.includes(effort!);
  const fallback = entry?.option.default_effort && RUN_EFFORTS.includes(entry.option.default_effort) ? entry.option.default_effort : null;
  let effort = defaults.effort;
  if (run.effort != null) {
    const text = runText(run.effort);
    if (offers(text)) [effort, override] = [text, true];
    else {
      ignored.push("effort");
      if (entry) [effort, override] = [fallback, true];
    }
  } else if (override && effort !== null && !allowed(effort)) {
    // The worker's default effort does not fit the ticket's model: that model's own default.
    effort = fallback;
  }
  return { selection: { model, effort }, ignored, override };
}
type RpcMessage = Record<string, unknown>;
type Pending = { method: string; resolve: (value: RpcMessage) => void; reject: (error: Error) => void; timer?: ReturnType<typeof setTimeout> };
class RpcTimeout extends Error {}
type Turn = {
  answer: string;
  lastReport?: string;
  tokens?: { start: CodexTokenTotals; end: CodexTokenTotals };
  completed?: RpcMessage;
  done?: () => void;
};

type TurnStop = {
  signal: AbortSignal;
  onInterruptError: (error: unknown) => void;
  onTimeout?: () => void;
  /** Shared across attempts if a continuation falls back to a fresh turn. */
  ticketTimeout?: { warned: boolean; lastReport?: string };
};

export function softTimeoutDelayMs(seconds: number): number {
  return (seconds >= 600 ? seconds - 300 : seconds * 0.7) * 1000;
}

// Match Claude's short holding-message rule. Codex also emits bare "Working" commentary.
const REPORT_STUB = /^(?:(?:still|now|i'?m|i am)\s+)?(?:waiting|standing by|will report|i'?ll report|checking back)\b|^working[.!…]*$/i;
export function isReportStub(text: string): boolean {
  return Array.from(text).length <= 80 && !/[:;]|[.!?][\s.!?…]*[^\s.!?…]/u.test(text) && REPORT_STUB.test(text);
}
const SOFT_TIMEOUT_WARNING = "MASTER: time is almost up (about 5 minutes left). If your ticket edits files, commit and push your wip branch; then send your final report now, with a 'left for follow-up' list.";

const SELF_REVIEW_POLICY = "When a ticket changes code, review your own diff adversarially. For S and M tickets, "
  + "use Sol medium in the background during the final test run, except for sandbox, containment, write queue, auth or migrations. "
  + "It may overlap the run (the wait rule above applies). "
  + "Use Terra high (the hard subagent) for L tickets and those areas only. If no subagent is available, review the diff in a separate pass. "
  + "Check races and lock order, process cleanup and pid reuse, escaping and injection of worker text, fail-open paths, "
  + "regressions versus production behaviour, unbounded waits, and tests only where the rule above allows. Fix findings within the "
  + "ticket's scope and paths in the same session. Report what you found and fixed, and list findings outside scope. "
  + "Read-only, review and docs-only tickets skip this. Review-fix tickets that change code require it.";
const DEVELOPER_INSTRUCTIONS = "Handle each broker ticket in the assigned workspace. "
  + "Answer idle operator chat as conversation. Keep changes scoped to the current ticket. If blocked or clarification is needed, "
  + "start your final answer with BLOCKED: and explain why. Report changes and verification in your final answer.\n\n"
  + TEST_BUDGET_POLICY + "\n\n"
  + "Input that arrives during a turn comes from the authenticated human operator or the coordinator that owns this ticket. Act on it within the ticket "
  + "and your normal permissions. " + SELF_REVIEW_POLICY + " " + FILES_POLICY + " " + BRANCH_HYGIENE_POLICY + "\n\n" + EXPLORE_POLICY;
/** A worker with its own CODEX_HOME may read the skills there, on the same terms as ~/.codex. */
function developerInstructions(parallel = false): string {
  const home = codexHome();
  const instructions = DEVELOPER_INSTRUCTIONS + (parallel ? "\n\n" + PARALLEL_POLICY : "");
  if (home === codexHome({})) return instructions;
  return instructions + `\n\nYour own CODEX_HOME is ${JSON.stringify(home)}. Inside this directory, including when it is under ~/.ticket-channel, you may have `
    + "read-only access to its skills/** and plugins/cache/**/skills/** and to the images you generate in generated_images/**; everything else in it stays forbidden.";
}
/** Compact before the next ticket once the last request used this share of the context window. */
const COMPACT_AT = 0.8;
// The replay comes immediately after resume, but can arrive in a separate stdout read.
const RESUME_USAGE_GRACE = 100;
const RESUME_INTERRUPT_GRACE = 5000;
const INTERRUPT_GRACE = 60_000;
const PROCESS_TERM_GRACE = 500;
const MODEL_LIST_LIMIT = 100;
const MODEL_DISCOVERY_TIMEOUT = 5000;

export function modelConfigText(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && [...value].length <= 100
    && storableText(value) && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) ? value : null;
}

/** Normalize the 0.173 model/list catalog, preserving the preset ID and the turn/start slug. */
function catalogEntries(data: unknown[]): CatalogEntry[] {
  const models = new Map<string, CatalogEntry>();
  for (const item of data) {
    if (!isObject(item) || item.hidden === true) continue;
    const id = modelConfigText(item.id);
    const slug = modelConfigText(item.model);
    if (!id || !slug || models.has(id)) continue;
    const supported = Array.isArray(item.supportedReasoningEfforts) ? item.supportedReasoningEfforts : [];
    const efforts = [...new Set(supported.filter(isObject).map(entry => modelConfigText(entry.reasoningEffort))
      .filter((effort): effort is string => effort !== null))].slice(0, 10);
    const defaultEffort = modelConfigText(item.defaultReasoningEffort);
    models.set(id, {
      slug, isDefault: item.isDefault === true, defaultEffort,
      option: { id, label: modelConfigText(item.displayName) ?? id, efforts,
        default_effort: defaultEffort && efforts.includes(defaultEffort) ? defaultEffort : null },
    });
  }
  return [...models.values()];
}

/** The App Server process ended. The worker exits instead of starting another session. */
export class AppServerExited extends Error {
  /** reason: how it ended; detail: the last line of its stderr. */
  constructor(readonly reason: string, readonly ticketResult?: string, readonly detail?: string) {
    super(detail ? `${reason}. Last error output: ${detail}` : reason);
  }
}
/** A continuation must use a fresh thread because the previous turn may still own this one. */
export class ContinuationActiveTurn extends Error {
  constructor(readonly turnId?: string) { super("active turn"); }
}

const errorText = (error: unknown) => error instanceof Error ? error.message : "request failed";

function object(value: unknown): RpcMessage {
  if (!isObject(value)) throw new Error("Invalid response from Codex App Server");
  return value;
}

function id(value: unknown): string {
  if (typeof value !== "string" || !value) throw new Error("Missing Codex thread or turn ID");
  return value;
}

function readThreadId(path: string): string | undefined {
  let text: string;
  try { text = readFileSync(path, "utf8").trim(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!/^[!-~]{1,200}$/.test(text)) throw new Error(`Invalid Codex thread ID in ${path}`);
  return text;
}

function writeThreadId(path: string, thread: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, thread + "\n", { mode: 0o600 });
  renameSync(temporary, path);
}

/** A dynamic tool the thread offers (thread/start dynamicTools; experimental API). */
export type DynamicToolSpec = { name: string; description: string; inputSchema: Record<string, unknown> };
/** What an item/tool/call request is answered with, as text. */
export type ToolCallResult = { success: boolean; text: string };
/** The stdio MCP server config.mcp_servers.ticket names when the App Server refuses dynamic tools. */
export type McpServerConfig = { command: string; args: string[]; env: Record<string, string>; [key: string]: unknown };
/** Which way the thread offers ask_master: App Server dynamic tools, the ask-relay MCP server, or not at all. */
export type AskPath = "dynamicTools" | "mcp" | "none";
export type SessionTools = {
  specs: DynamicToolSpec[];
  /** Answers one item/tool/call request; its arguments are an object (empty when the request had none). */
  call(tool: string, args: Record<string, unknown>, context: {
    threadId: string; turnId: string; callId: string | null; ticketId: string | null;
  }): Promise<ToolCallResult>;
  /**
   * When the App Server refuses experimentalApi or dynamicTools: the MCP server to configure instead
   * (config.mcp_servers.ticket). Without it, or when it fails, the thread has no ask_master.
   */
  fallback?: () => Promise<McpServerConfig>;
};

/** token-diet (td-2b): Codex compacts a thread at this many tokens (config model_auto_compact_token_limit). */
export const DEFAULT_CODEX_AUTOCOMPACT = 150_000;
export const MIN_CODEX_AUTOCOMPACT = 100_000;
export const MAX_CODEX_AUTOCOMPACT = 1_000_000;

/** TICKET_CODEX_AUTOCOMPACT: empty or unset is the default; anything else must be decimal digits in range. */
export function parseCodexAutoCompact(raw: string | undefined): number {
  const text = raw || String(DEFAULT_CODEX_AUTOCOMPACT);
  const value = /^\d{1,7}$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isInteger(value) || value < MIN_CODEX_AUTOCOMPACT || value > MAX_CODEX_AUTOCOMPACT) {
    throw new Error(`TICKET_CODEX_AUTOCOMPACT must be an integer of ${MIN_CODEX_AUTOCOMPACT}..${MAX_CODEX_AUTOCOMPACT} tokens`);
  }
  return value;
}

export type SessionOptions = {
  command: string;
  cwd: string;
  /** Holds the thread ID between runs of the same worker. */
  threadFile: string;
  reuseThread?: boolean;
  /** Cancels startup before a worker has taken ownership of the process. */
  signal?: AbortSignal;
  log?: (message: string) => void;
  /** Milliseconds to wait for any App Server response. */
  rpcTimeout?: number;
  /** Milliseconds to wait for a compaction to finish before starting the next turn anyway. */
  compactTimeout?: number;
  /** Sandbox for the thread and every turn (default: workspace-write on cwd, network off). */
  sandbox?: SandboxConfig;
  /** Tokens at which Codex compacts the thread (model_auto_compact_token_limit; default DEFAULT_CODEX_AUTOCOMPACT). */
  autoCompactLimit?: number;
  /** ask_master (Goal 12): tools every thread offers, as dynamic tools with an MCP fallback. */
  tools?: SessionTools;
  /**
   * Goal 14 session containment (ts/session-pidns.ts): on (the default) runs the App Server in a bwrap pid
   * namespace (setpriv --pdeathsig KILL outside bwrap); off runs it as before, under setpriv --pdeathsig alone.
   * The worker preflights it before it starts.
   */
  containment?: ContainmentSwitch;
  /** The bwrap of the containment wrapper (default /usr/bin/bwrap). */
  bwrap?: string;
  /** The worker runs several tickets at once: every thread is told so. */
  parallel?: boolean;
  /** What this App Server's end means for the worker, for a ticket's failure text (default SERVER_GONE). */
  exitNote?: string;
};
/** The worker ends with its first App Server. */
export const SERVER_GONE = "The worker stopped and does not respawn it; inspect the workspace before retrying.";
/** How long a dead App Server's stderr may stay open in processes that outlived it. */
const STDERR_GRACE = 1000;

/**
 * The argv that starts the App Server. Contained (the default): `setpriv --pdeathsig KILL -- bwrap
 * --die-with-parent --unshare-pid ... -- <command> app-server --listen stdio://` (ts/session-pidns.ts): the
 * death signal is set before bwrap runs, --die-with-parent takes the namespace down after it, and Codex's own
 * command sandbox runs unchanged inside the namespace. Uncontained: on Linux under
 * `setpriv --pdeathsig KILL`, so the kernel also kills the App Server if the adapter cannot run its
 * shutdown handler.
 */
export function appServerArgv(options: Pick<SessionOptions, "command" | "containment" | "bwrap">): string[] {
  const agent = [options.command, "app-server", "--listen", "stdio://"];
  const containment = options.containment ?? { enabled: true };
  if (containment.enabled) return containedArgv(agent, containment, options.bwrap ?? DEFAULT_BWRAP);
  if (process.platform !== "linux") return agent;
  const setpriv = Bun.which("setpriv");
  if (!setpriv) throw new Error("Codex worker requires setpriv from util-linux");
  return [setpriv, "--pdeathsig", "KILL", "--", ...agent];
}

/**
 * One App Server, which runs one turn at a time: a worker has one of them, and with several lanes one more
 * per ticket in a further lane. Tickets get persisted threads by default and idle chat can reuse its
 * own thread. The process is never respawned: when it exits, `exited` resolves and every
 * pending call fails with AppServerExited.
 */
export class CodexSession {
  readonly exited: Promise<AppServerExited>;
  private sequence = 0;
  private calls = new Map<number, Pending>();
  private turns = new Map<string, Turn>();
  /** App Server turns can outlive a timed-out turn/start and the thread subscription. */
  private runningTurns = new Map<string, string>();
  /** A start that timed out before announcing a turn can still reach the runtime after an idle resume snapshot. */
  private unconfirmedStarts = new Set<string>();
  private resumedTurns?: Set<string>;
  private dead?: AppServerExited;
  private thread = "";
  private parkedThread?: { id: string; model: ModelSelection; provider: string | null;
    tokens: CodexTokenTotals; share: number };
  private onResumeUsage?: () => void;
  private threadModel: ModelSelection = { model: null, effort: null };
  private configured: ModelSelection = { model: null, effort: null };
  private threadProvider: string | null = null;
  /** False until the thread ID is in the thread file; it is written once the first turn has started. */
  private saved = false;
  private active?: { turnId: string; ticket: string | null; selection: ModelSelection; interrupt?: Promise<boolean> };
  private closing?: Promise<void>;
  private roles: SubagentModel[] = [];
  private persistentRoles?: Set<SubagentModel["role"]>;
  private roleConfigDir?: string;
  private startingTurn?: { accepted: Promise<string>; previousTurns?: Set<string>; announced: boolean };
  private threadTokens = ZERO_CODEX_TOKENS;
  private contextShare = 0;
  private compaction?: { turnId?: string; done: () => void };
  private log: (message: string) => void;
  private rpcTimeout: number;
  private compactTimeout: number;
  private sandbox: SandboxConfig;
  private askPathValue: AskPath = "none";
  private mcpServer?: McpServerConfig;
  /** Receives account/rateLimits/updated notifications (account-wide, without a thread ID). */
  onRateLimits?: (params: RpcMessage) => void;
  onAccountChanged?: () => void;
  onTokens?: (event: TokenEvent) => void;
  /** The running thread produced something: a model item, not the echoed input. */
  onOutput?: () => void;

  private constructor(private child: Process, private options: SessionOptions, private tree: ProcTree) {
    this.log = options.log ?? (() => {});
    this.rpcTimeout = options.rpcTimeout ?? 60_000;
    this.compactTimeout = options.compactTimeout ?? 10 * 60_000;
    this.sandbox = options.sandbox ?? DEFAULT_SANDBOX;
    let launchError: Error | undefined;
    child.on("error", error => { launchError = error; });
    const errors = new ErrorTail(child.stderr, chunk => { process.stderr.write(chunk); });
    child.once("exit", () => {
      void this.cleanupTree();
      // "close" waits for the pipes, and a process that outlives the App Server may hold this one.
      setTimeout(() => child.stderr.destroy(), STDERR_GRACE).unref();
    });
    child.stdin.on("error", () => {});
    const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
    reader.on("line", line => this.handle(line));
    this.exited = new Promise(resolve => {
      child.once("close", (code, signal) => {
        reader.close();
        const reason = launchError?.message ?? (signal ? `signal ${signal}` : `exit code ${code}`);
        this.dead = new AppServerExited(`Codex App Server exited (${reason})`, undefined, errors.line());
        for (const call of this.calls.values()) { clearTimeout(call.timer); call.reject(this.dead); }
        this.calls.clear();
        for (const turn of this.turns.values()) turn.done?.();
        this.compaction?.done();
        resolve(this.dead);
      });
    });
  }

  static async start(options: SessionOptions): Promise<CodexSession> {
    options.signal?.throwIfAborted();
    if (!options.reuseThread) {
      try { unlinkSync(options.threadFile); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    const [file, ...args] = appServerArgv(options);
    const tree = new ProcTree(() => options.log?.("Some App Server processes are still present after SIGKILL."));
    // A spawn failure (bwrap gone since the preflight) fails the start like any other: the worker exits and
    // its unit restarts it with backoff. It never falls back to an uncontained App Server.
    const child = spawn(file, args, {
      cwd: options.cwd, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32",
      env: tree.env(Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("TICKET_")))),
    });
    // A contained App Server's root is the setpriv/bwrap wrapper: never TERMed (ProcTree.wrapperRoot).
    tree.attach(child.pid, { wrapper: (options.containment ?? { enabled: true }).enabled });
    const session = new CodexSession(child, options, tree);
    const stop = () => { void session.close(); };
    options.signal?.addEventListener("abort", stop, { once: true });
    try {
      await session.open();
      // The App Server answered, so it runs: record its tree now (with a bwrap root, the spine that per-ticket
      // cleanup spares), not only at the next periodic sweep.
      tree.observe();
      options.signal?.throwIfAborted();
      return session;
    } catch (error) {
      await session.close();
      throw error;
    } finally {
      options.signal?.removeEventListener("abort", stop);
    }
  }

  get threadId() { return this.thread; }
  get subagents(): readonly SubagentModel[] {
    return this.persistentRoles ? this.roles.filter(entry => this.persistentRoles!.has(entry.role)) : this.roles;
  }
  /** The ticket whose turn is running now, after turn/start returned. */
  get activeTicket() { return this.active?.ticket; }
  get alive() { return !this.dead; }
  /** How threads offer the session's tools (SessionOptions.tools): dynamicTools, the MCP fallback, or none. */
  get askPath(): AskPath { return this.askPathValue; }

  private async open() {
    const clientInfo = { name: "ticket-channel", version: "0.2.0" };
    if (this.options.tools) {
      // Dynamic tools are experimental API: the client opts in when it initializes.
      try {
        await this.call("initialize", { clientInfo, capabilities: { experimentalApi: true } });
        this.askPathValue = "dynamicTools";
      } catch (error) {
        if (error instanceof AppServerExited) throw error;
        await this.useMcp(`initialize with experimentalApi failed (${errorText(error)})`);
        await this.call("initialize", { clientInfo });
      }
    } else {
      await this.call("initialize", { clientInfo });
    }
    await this.notify("initialized", {});
    const { threadFile } = this.options;
    this.log(describeSandbox(this.sandbox));
    if (!this.options.reuseThread) return;

    const saved = readThreadId(threadFile);
    // Keep the opt-in resume behavior, including rejecting a stale saved thread on startup.
    try { await this.readModelCatalog(); } catch { /* the worker retries discovery on connect */ }
    this.persistentRoles = new Set(this.roles.map(entry => entry.role));
    if (saved) {
      try {
        // 0.173 replays the last persisted token snapshot after a resume that includes turns.
        // Accept it even if it arrives in the same stdout chunk as the resume response.
        this.thread = saved;
        this.recordThread(await this.call("thread/resume", { threadId: saved, ...this.threadSettings(), excludeTurns: false }));
      } catch (error) {
        if (error instanceof AppServerExited) throw error;
        throw new Error(`Cannot resume Codex thread ${saved} from ${threadFile}: `
          + `${error instanceof Error ? error.message : "request failed"}. Not starting a new session; `
          + "the owner decides whether to remove the thread file.");
      }
      this.saved = true;
      this.log(`Resumed Codex thread ${this.thread}`);
    } else {
      await this.openThread();
    }
  }

  /** The App Server refused the experimental API or dynamic tools: offer the tools as the MCP server instead. */
  private async useMcp(reason: string) {
    this.askPathValue = "none";
    const fallback = this.options.tools?.fallback;
    if (fallback) {
      try {
        this.mcpServer = await fallback();
        this.askPathValue = "mcp";
      } catch (error) {
        this.log(`ask_master: the MCP fallback could not start: ${errorText(error)}`);
      }
    }
    this.log(`ask_master: ${reason}; ${this.askPathValue === "mcp"
      ? "offering it through the ask-relay MCP server (config.mcp_servers.ticket)" : "threads have no ask_master"}`);
  }

  private threadSettings(mcpServer = this.mcpServer) {
    const agents: Record<string, { config_file: string; description: string }> = {};
    for (const selection of this.roles) {
      this.roleConfigDir ??= mkdtempSync(join(tmpdir(), "ticket-codex-roles-"));
      const file = join(this.roleConfigDir, `${selection.role}.toml`);
      agents[selection.role] = { config_file: file,
        description: SUBAGENT_ROLES.find(entry => entry.role === selection.role)!.description };
    }
    return { cwd: this.options.cwd, ...threadSandbox(this.sandbox),
      config: { features: { multi_agent_v2: true }, agents,
        model_auto_compact_token_limit: this.options.autoCompactLimit ?? DEFAULT_CODEX_AUTOCOMPACT, ...(mcpServer ? { mcp_servers: { ticket: mcpServer } } : {}) },
      developerInstructions: developerInstructions(this.options.parallel) };
  }

  private async openThread(ticket = false, mcpServer?: McpServerConfig) {
    this.threadTokens = ZERO_CODEX_TOKENS;
    this.contextShare = 0;
    const start = () => this.call("thread/start", {
      ...this.threadSettings(mcpServer), ...(this.options.reuseThread ? {} : { ephemeral: !ticket }),
      ...(this.askPathValue === "dynamicTools" ? { dynamicTools: this.options.tools!.specs } : {}),
    });
    let result: RpcMessage;
    try { result = await start(); }
    catch (error) {
      if (error instanceof AppServerExited || this.askPathValue !== "dynamicTools") throw error;
      await this.useMcp(`thread/start with dynamicTools failed (${errorText(error)})`);
      result = await start();
    }
    this.recordThread(result);
    this.log(`Started Codex thread ${this.thread}`);
  }

  /** Leave the worker-wide reuse thread subscribed while a continuation selects its own thread. */
  async withContinuation<T>(run: () => Promise<T>): Promise<T> {
    if (!this.options.reuseThread) return run();
    const parked = { id: this.thread, model: this.threadModel, provider: this.threadProvider,
      tokens: this.threadTokens, share: this.contextShare };
    this.parkedThread = parked;
    this.clearThread();
    try { return await run(); }
    finally {
      if (!this.closing) await this.dropThread();
      this.thread = parked.id;
      this.threadModel = parked.model;
      this.threadProvider = parked.provider;
      this.threadTokens = parked.tokens;
      this.contextShare = parked.share;
      this.parkedThread = undefined;
    }
  }

  /** Subscribe to a ticket rollout and accept its replayed token snapshot. */
  async resumeTicket(threadId: string, mcpServer?: McpServerConfig): Promise<boolean> {
    await this.dropThread();
    this.thread = threadId;
    this.turns.clear();
    const tracked = this.runningTurns.get(threadId);
    const previousTurns = this.resumedTurns = new Set(tracked ? [tracked] : []);
    let sawUsage = false;
    let receiveUsage: (() => void) | undefined;
    this.onResumeUsage = () => {
      sawUsage = true;
      receiveUsage?.();
    };
    try {
      const result = await this.call("thread/resume", { threadId, ...this.threadSettings(mcpServer), excludeTurns: false });
      const thread = object(result.thread);
      if (thread.id !== threadId) throw new Error("Unexpected resumed thread ID");
      this.recordThread(result);
      const turns = Array.isArray(thread.turns) ? thread.turns.filter(isObject) : [];
      for (const turn of turns) {
        if (typeof turn.id === "string") previousTurns.add(turn.id);
      }
      this.recordContextShare(result.tokenUsage);
      if (!sawUsage) {
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, Math.min(RESUME_USAGE_GRACE, this.rpcTimeout));
          receiveUsage = () => { clearTimeout(timer); resolve(); };
        });
      }
      if (this.dead) throw this.dead;
      const reported = turns.find(turn => turn.status === "inProgress" && typeof turn.id === "string")?.id;
      const loaded = this.runningTurns.get(threadId);
      const terminal = turns.some(turn => turn.id === loaded
        && (turn.status === "completed" || turn.status === "interrupted" || turn.status === "failed"));
      const active = typeof reported === "string" ? reported : terminal ? undefined : loaded;
      if (terminal) this.runningTurns.delete(threadId);
      if (active) {
        if (!this.turns.get(active)?.completed && !await this.interruptPreviousTurn(active)) throw new ContinuationActiveTurn();
      } else if ((isObject(thread.status) && thread.status.type === "active") || turns.some(turn => turn.status === "inProgress")) {
        throw new ContinuationActiveTurn();
      }
      if (this.unconfirmedStarts.has(threadId)) throw new ContinuationActiveTurn();
      return this.contextShare < COMPACT_AT;
    } catch (error) {
      await this.dropThread();
      throw error;
    } finally {
      this.onResumeUsage = undefined;
    }
  }

  private clearThread() {
    this.thread = "";
    this.resumedTurns = undefined;
    this.threadModel = { model: null, effort: null };
    this.contextShare = 0;
    this.threadTokens = ZERO_CODEX_TOKENS;
  }

  /** Unsubscribe from a thread while keeping its rollout on disk. */
  async dropThread(thread = this.thread) {
    if (!thread || thread !== this.thread || (this.options.reuseThread && this.parkedThread === undefined) || this.active) return;
    this.clearThread();
    if (thread === this.parkedThread?.id) return;
    try { await this.call("thread/unsubscribe", { threadId: thread }, Math.min(this.rpcTimeout, 5000)); }
    catch (error) {
      if (!this.dead && !this.closing) this.log(`Could not unsubscribe Codex thread ${thread}: ${String(error)}`);
    }
  }

  private updateSubagents(models: CatalogEntry[]) {
    const next = SUBAGENT_ROLES.flatMap(({ role, effort }) => {
      const entry = newestForRole(models, role);
      return entry?.option.efforts.includes(effort) ? [{ role, model: entry.slug, effort }] : [];
    });
    if (JSON.stringify(this.roles) === JSON.stringify(next)) return;
    if (this.roleConfigDir) {
      for (const { role } of this.roles) {
        if (!next.some(entry => entry.role === role)) rmSync(join(this.roleConfigDir, `${role}.toml`), { force: true });
      }
    }
    for (const { role, model, effort } of next) {
      this.roleConfigDir ??= mkdtempSync(join(tmpdir(), "ticket-codex-roles-"));
      const file = join(this.roleConfigDir, `${role}.toml`);
      const temporary = file + ".tmp";
      writeFileSync(temporary, `model = ${JSON.stringify(model)}\nmodel_reasoning_effort = ${JSON.stringify(effort)}\n`, { mode: 0o600 });
      renameSync(temporary, file);
    }
    this.roles = next;
  }

  private recordThread(result: RpcMessage) {
    this.thread = id(object(result.thread).id);
    this.threadModel = { model: modelConfigText(result.model), effort: modelConfigText(result.reasoningEffort) };
    this.threadProvider = modelConfigText(result.modelProvider);
  }

  private async listModels(timeout: number): Promise<CatalogEntry[]> {
    const models: unknown[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await this.call("model/list", { limit: MODEL_LIST_LIMIT, ...(cursor ? { cursor } : {}),
        ...(this.threadProvider ? { modelProvider: this.threadProvider } : {}) }, timeout);
      if (!Array.isArray(page.data)) throw new Error("Invalid Codex model/list");
      models.push(...page.data);
      cursor = typeof page.nextCursor === "string" && page.nextCursor ? page.nextCursor : undefined;
      if (cursor && seen.has(cursor)) throw new Error("Codex model/list repeated a cursor");
      if (cursor) seen.add(cursor);
    } while (cursor);
    return catalogEntries(models);
  }

  async readModelCatalog(previous?: ModelCatalog): Promise<ModelCatalog> {
    const timeout = Math.min(this.rpcTimeout, MODEL_DISCOVERY_TIMEOUT);
    const [list, config] = await Promise.allSettled([
      this.listModels(timeout),
      this.call("config/read", { cwd: this.options.cwd }, timeout),
    ]);
    if (config.status === "fulfilled" && isObject(config.value.config)) {
      this.configured = { model: modelConfigText(config.value.config.model),
        effort: modelConfigText(config.value.config.model_reasoning_effort) };
    } else if (previous) {
      this.configured = previous.configured;
    }
    if (list.status === "rejected") throw new Error("Codex model/list is unavailable");
    this.updateSubagents(list.value);
    return { models: list.value, configured: this.configured };
  }

  resolveModel(catalog: ModelCatalog | undefined, override: ModelSelection) {
    const models = catalog?.models ?? [];
    const configured = catalog?.configured ?? this.configured;
    const defaultModel = configured.model ?? models.find(entry => entry.isDefault)?.slug ?? this.threadModel.model;
    const entry = override.model === null
      ? models.find(entry => entry.slug === defaultModel || entry.option.id === defaultModel)
      : models.find(entry => entry.option.id === override.model);
    const model = entry?.slug ?? defaultModel;
    if (entry && !entry.option.efforts.length) {
      // The App Server supplies "none" for models without reasoning. Send that catalog default
      // to clear a sticky effort from the previous turn, while reporting no dashboard setting.
      return { current: { model: entry.option.id, effort: null }, params: { model, effort: entry.defaultEffort } };
    }
    const baselineEffort = model === this.threadModel.model ? this.threadModel.effort : null;
    const effort = [override.effort, configured.effort, entry?.option.default_effort, baselineEffort]
      .find(value => typeof value === "string" && (!entry || entry.option.efforts.includes(value))) ?? null;
    return { current: { model: entry?.option.id ?? defaultModel, effort }, params: { model, effort } };
  }

  private async send(message: RpcMessage) {
    if (this.dead) throw this.dead;
    await new Promise<void>((resolve, reject) => {
      this.child.stdin.write(JSON.stringify(message) + "\n", error => error ? reject(this.dead ?? error) : resolve());
    });
  }

  private notify(method: string, params: RpcMessage) {
    return this.send({ method, params });
  }

  call(method: string, params: RpcMessage, timeout = this.rpcTimeout): Promise<RpcMessage> {
    if (this.dead) return Promise.reject(this.dead);
    const requestId = ++this.sequence;
    const result = new Promise<RpcMessage>((resolve, reject) => {
      const call: Pending = { method, resolve, reject };
      call.timer = setTimeout(() => {
        this.calls.delete(requestId);
        reject(new RpcTimeout(`${method} got no answer within ${Math.round(timeout / 1000)} s`));
      }, timeout);
      this.calls.set(requestId, call);
    });
    this.send({ id: requestId, method, params }).catch(error => {
      const call = this.calls.get(requestId);
      this.calls.delete(requestId);
      clearTimeout(call?.timer);
      call?.reject(error);
    });
    return result;
  }

  private turn(turnId: string): Turn {
    let turn = this.turns.get(turnId);
    if (!turn) this.turns.set(turnId, turn = { answer: "" });
    return turn;
  }

  private recordContextShare(usage: unknown) {
    if (!isObject(usage)) return;
    const { last, modelContextWindow } = usage;
    if (isObject(last) && typeof last.totalTokens === "number" && Number.isFinite(last.totalTokens) && last.totalTokens >= 0
        && typeof modelContextWindow === "number" && Number.isFinite(modelContextWindow) && modelContextWindow > 0) {
      this.contextShare = last.totalTokens / modelContextWindow;
      this.onResumeUsage?.();
    }
  }

  private handle(line: string) {
    let message: unknown;
    try { message = JSON.parse(line); } catch { return; }
    if (!isObject(message)) return;
    if ("id" in message && "method" in message) {
      if (message.method === "item/tool/call" && this.askPathValue === "dynamicTools") {
        void this.toolCall(message.id, message.params);
        return;
      }
      this.send({ id: message.id, error: { code: -32601, message: "Interactive client requests are unavailable" } })
        .catch(() => {});
      return;
    }
    if (typeof message.id === "number" && !("method" in message)) {
      const call = this.calls.get(message.id);
      if (!call) return;
      this.calls.delete(message.id);
      clearTimeout(call.timer);
      if (isObject(message.error)) {
        call.reject(new Error(`${call.method}: ${message.error.message ?? "request failed"}`));
      } else if (!isObject(message.result)) {
        call.reject(new Error(`${call.method}: invalid response from Codex App Server`));
      } else {
        call.resolve(message.result);
      }
      return;
    }
    const { method, params } = message;
    if (method === "account/rateLimits/updated" && isObject(params)) {
      try { this.onRateLimits?.(params); } catch { /* usage must not affect tickets */ }
      return;
    }
    if (method === "account/updated") {
      this.onAccountChanged?.();
      return;
    }
    if (!isObject(params) || typeof params.threadId !== "string") return;
    if (method === "turn/completed" && isObject(params.turn) && this.runningTurns.get(params.threadId) === params.turn.id) {
      this.runningTurns.delete(params.threadId);
    }
    if (params.threadId !== this.thread || !this.thread) return;
    if (typeof method === "string" && method.startsWith("item/") && !(isObject(params.item) && params.item.type === "userMessage")) this.onOutput?.();
    if (method === "item/completed" && typeof params.turnId === "string") {
      const item = params.item;
      if (isObject(item) && item.type === "agentMessage" && typeof item.text === "string") {
        const turn = this.turn(params.turnId);
        if (item.phase !== "commentary") turn.answer = item.text;
        const text = sanitizeResultText(item.text).trim();
        if (!turn.completed && text && !isReportStub(text)) turn.lastReport = text;
      }
    } else if (method === "turn/started" && isObject(params.turn) && typeof params.turn.id === "string") {
      this.runningTurns.set(this.thread, params.turn.id);
      this.resumedTurns?.add(params.turn.id);
      const starting = this.startingTurn;
      if (starting && !starting.previousTurns?.has(params.turn.id)) starting.announced = true;
      if (this.compaction && !this.compaction.turnId && params.turn.id !== this.active?.turnId) this.compaction.turnId = params.turn.id;
    } else if (method === "turn/completed" && isObject(params.turn) && typeof params.turn.id === "string") {
      const compaction = this.compaction;
      if (compaction && params.turn.id !== this.active?.turnId
          && (!compaction.turnId || compaction.turnId === params.turn.id)) {
        compaction.done();
        return;
      }
      const turn = this.turn(params.turn.id);
      turn.completed = params.turn;
      turn.done?.();
    } else if (method === "thread/tokenUsage/updated" && isObject(params.tokenUsage)) {
      this.recordContextShare(params.tokenUsage);
      const snapshot = codexTokenTotals(params.tokenUsage.total);
      if (snapshot) {
        const previous = this.threadTokens;
        this.threadTokens = snapshot;
        const { turnId } = params;
        if (typeof turnId === "string" && (this.startingTurn || this.active?.turnId === turnId)) {
          const turn = this.turn(turnId);
          turn.tokens = { start: turn.tokens?.start ?? previous, end: snapshot };
        }
      }
    }
  }

  /** Answers an item/tool/call server request: {success, contentItems: [{type: "inputText", text}]}. */
  private async toolCall(requestId: unknown, params: unknown) {
    const tools = this.options.tools!;
    const request = isObject(params) ? params : {};
    const tool = typeof request.tool === "string" ? request.tool : "";
    const { threadId, turnId } = request;
    // The server can ask before the start reply reaches us. Wait for the validated ID
    // from that request before letting any tool call reach the ticket's handler.
    const starting = this.startingTurn;
    if (starting && threadId === this.thread && typeof turnId === "string" && !starting.previousTurns?.has(turnId)) {
      await starting.accepted.catch(() => {});
    }
    const active = this.active;
    let result: ToolCallResult;
    if (!active || threadId !== this.thread || turnId !== active.turnId || this.turns.get(turnId)?.completed) {
      result = { success: false, text: "stale turn" };
    } else if (!tools.specs.some(spec => spec.name === tool)) result = { success: false, text: `Unknown tool: ${tool.slice(0, 100)}` };
    else {
      const args = isObject(request.arguments) ? request.arguments : {};
      try {
        result = await tools.call(tool, args, { threadId, turnId, ticketId: active.ticket,
          callId: typeof request.callId === "string" ? request.callId : null });
      } catch (error) {
        result = { success: false, text: `${tool} failed: ${errorText(error).slice(0, 200)}` };
      }
    }
    await this.send({ id: requestId, result: { success: result.success, contentItems: [{ type: "inputText", text: result.text }] } })
      .catch(() => {});
  }

  private waitFor(turnId: string, milliseconds: number, signal?: AbortSignal): Promise<boolean> {
    const turn = this.turn(turnId);
    if (turn.completed || this.dead || signal?.aborted) return Promise.resolve(Boolean(turn.completed));
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        turn.done = undefined;
        resolve(Boolean(turn.completed));
      };
      const timer = setTimeout(done, milliseconds);
      turn.done = done;
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  private async interruptPreviousTurn(turnId: string): Promise<boolean> {
    const timeout = Math.min(this.rpcTimeout, RESUME_INTERRUPT_GRACE);
    const completed = this.waitFor(turnId, timeout);
    // The request can fail if the turn completes just before the interrupt. Require
    // the completion notification regardless of whether the request gets an answer.
    void this.call("turn/interrupt", { threadId: this.thread, turnId }, timeout).catch(() => {});
    const confirmed = await completed;
    if (this.dead) throw this.dead;
    return confirmed;
  }

  /**
   * Compacts the thread when the context is mostly used, and waits for the compaction turn to
   * complete. If that takes longer than compactTimeout, the share is kept so the next check retries.
   */
  async compactIfNeeded() {
    if (this.contextShare < COMPACT_AT) return;
    this.log(`Compacting Codex thread ${this.thread} (${Math.round(this.contextShare * 100)}% of the context window used)`);
    let finished = false;
    const done = new Promise<void>(resolve => {
      const timer = setTimeout(resolve, this.compactTimeout);
      this.compaction = { done: () => { clearTimeout(timer); finished = true; resolve(); } };
    });
    try {
      await this.call("thread/compact/start", { threadId: this.thread });
      await done;
      if (this.dead) throw this.dead;
      if (finished) this.contextShare = 0;
      else this.log(`Compaction of thread ${this.thread} did not finish within ${Math.round(this.compactTimeout / 1000)} s`);
    } catch (error) {
      if (error instanceof AppServerExited) throw error;
      this.log(`Compaction failed: ${error instanceof Error ? error.message : "request failed"}`);
    } finally {
      this.compaction = undefined;
    }
  }

  /** Start a ticket or an idle chat turn. Null tickets use the separate chat context. */
  async startTurn(ticket: string | null, body: string, cwd: string, model?: ModelSelection, cancelled = () => false,
                  options?: { resumed?: boolean; onThread?: (thread: string) => Promise<void>; input?: string; onStarted?: (thread: string) => void; mcpServer?: McpServerConfig }): Promise<string | null> {
    if (this.active) throw new Error("A Codex turn is still running");
    if (ticket !== null && !options?.resumed) await this.dropThread();
    if (cancelled()) return null;
    if (!this.thread) await this.openThread(ticket !== null, options?.mcpServer);
    if (options?.onThread) await options.onThread(this.thread);
    if (cancelled()) {
      if (ticket !== null) await this.dropThread();
      return null;
    }
    const thread = this.thread;
    const previousTurns = this.resumedTurns;
    const live = options?.resumed ? this.runningTurns.get(thread) : undefined;
    if (live) {
      if (!await this.interruptPreviousTurn(live)) throw new ContinuationActiveTurn();
      if (cancelled()) {
        await this.dropThread();
        return null;
      }
    }
    this.resumedTurns = undefined;
    this.turns.clear();
    const started = this.call("turn/start", {
      threadId: thread, cwd, ...turnSandbox(this.sandbox, cwd), ...model,
      input: [{ type: "text", text: options?.input ?? (ticket === null ? body : `Ticket ${ticket}\n\n${body}`), text_elements: [] }],
    }).then(result => {
      const turnId = id(object(result.turn).id);
      if (previousTurns?.has(turnId)) throw new ContinuationActiveTurn(turnId);
      if (!this.turns.get(turnId)?.completed) this.runningTurns.set(thread, turnId);
      this.active = { turnId, ticket, selection: {
        model: model?.model ?? this.threadModel.model, effort: model?.effort ?? this.threadModel.effort,
      } };
      // Bind the continuation before any tool waiting for this validated start can run.
      options?.onStarted?.(thread);
      return turnId;
    });
    const starting = this.startingTurn = { accepted: started, previousTurns, announced: false };
    let turnId: string;
    try {
      turnId = await started;
    } catch (error) {
      if (error instanceof RpcTimeout && !starting.announced) this.unconfirmedStarts.add(thread);
      if (error instanceof ContinuationActiveTurn && error.turnId) await this.interruptPreviousTurn(error.turnId);
      throw error;
    } finally {
      this.startingTurn = undefined;
    }
    if (this.options.reuseThread && this.parkedThread === undefined && !this.saved) {
      writeThreadId(this.options.threadFile, this.thread);
      this.saved = true;
    }
    this.log(`Running ${ticket === null ? "operator chat" : `ticket ${ticket}`} as turn ${turnId} on Codex thread ${this.thread}`);
    return turnId;
  }

  /** Wait for completion, interrupt on stop or timeout, and tear down an unresponsive server. */
  async finishTurn(seconds: number, stop?: TurnStop): Promise<Outcome> {
    const active = this.active;
    if (!active) throw new Error("No turn is running");
    return { ...await this.endTurn(seconds, stop), ran: active.selection };
  }

  private async endTurn(seconds: number, stop?: TurnStop): Promise<Outcome> {
    const active = this.active;
    if (!active) throw new Error("No turn is running");
    const { turnId, ticket } = active;
    const deadline = performance.now() + seconds * 1000;
    const ticketTimeout = stop?.ticketTimeout ?? { warned: false };
    const completion = this.waitFor(turnId, seconds * 1000, stop?.signal);
    const warningTimer = ticket === null || ticketTimeout.warned ? undefined : setTimeout(() => {
      if (this.active !== active || this.turns.get(turnId)?.completed || this.dead || this.closing
          || stop?.signal.aborted || performance.now() >= deadline) return;
      ticketTimeout.warned = true;
      this.log(`Sending soft timeout warning for ticket ${ticket} (turn ${turnId})`);
      void this.steer(SOFT_TIMEOUT_WARNING).catch(error => {
        const reason = errorText(error).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").slice(0, 200);
        this.log(`Could not send soft timeout warning for ticket ${ticket} (turn ${turnId}): ${reason}`);
      });
    }, softTimeoutDelayMs(seconds));
    let timedOut = false;
    const timeoutResult = (note: string) => {
      const report = ticket === null ? undefined : this.turns.get(turnId)?.lastReport ?? ticketTimeout.lastReport;
      return `Codex timed out after ${seconds} seconds; ${note}`
        + (report ? ` Last report from the session:\n\n${report}` : "");
    };
    try {
      const finished = await completion;
      clearTimeout(warningTimer);
      if (!finished) {
        if (this.dead) throw this.dead;
        timedOut = !stop?.signal.aborted;
        if (timedOut) {
          try { stop?.onTimeout?.(); } catch { /* the interrupt goes ahead */ }
        }
        try { await this.interrupt(); }
        catch (error) {
          if (error instanceof AppServerExited) {
            const turn = this.turns.get(turnId);
            // A confirmed reply survives disconnecting while the interrupt RPC is still pending.
            if (!timedOut || ticket === null || turn?.completed?.status !== "completed" || !sanitizeResultText(turn.answer).trim()) {
              throw error;
            }
          }
          if (timedOut) this.log(`Interrupt after timeout failed: ${error instanceof Error ? error.message : "request failed"}`);
          else if (!this.turns.get(turnId)?.completed) stop?.onInterruptError(error);
        }
        if (!await this.waitFor(turnId, INTERRUPT_GRACE)) {
          if (this.dead) throw this.dead;
          await this.stopTree();
          throw await this.exited;
        }
      }
      const turn = this.turns.get(turnId)!;
      const completed = turn.completed!;
      const counts = turn.tokens && codexTokenDelta(turn.tokens.start, turn.tokens.end);
      if (counts) {
        const model = tokenModel(active.selection.model, active.selection.effort);
        try {
          this.onTokens?.({ ...counts, key: `${this.thread}:${turnId}`, at: new Date().toISOString(), model, ticket_id: active.ticket });
        } catch { /* reporting must not affect tickets */ }
      }
      // A valid final response still wins if it arrives before the interrupt takes effect.
      if (completed.status === "completed") {
        const answer = sanitizeResultText(turn.answer).trimStart();
        if (answer) {
          return { status: answer.startsWith("BLOCKED:") ? "failed" : "done", completed: true, result: turn.answer };
        }
      }
      if (timedOut && (ticket !== null || completed.status === "interrupted")) {
        const wasInterrupted = completed.status === "interrupted";
        const note = wasInterrupted ? `turn ${turnId} was interrupted.`
          : `turn ${turnId} ended without a confirmed final response (${completed.status}).`;
        return { status: "failed", interrupted: wasInterrupted, timedOut: true, completed: completed.status === "completed",
          result: timeoutResult(`${note} Inspect the workspace before retrying.`) };
      }
      if (completed.status === "interrupted") {
        return { status: "failed", interrupted: true, result: `Codex turn ${turnId} in thread ${this.thread} was interrupted.` };
      }
      if (completed.status !== "completed") {
        const error = isObject(completed.error) && typeof completed.error.message === "string" ? completed.error.message : undefined;
        return { status: "failed", result: `Codex turn ${turnId} in thread ${this.thread}: ${error ?? completed.status}`,
          ...(error !== undefined && isObject(completed.error)
            ? { failure: { message: error, codexErrorInfo: completed.error.codexErrorInfo ?? null } } : {}) };
      }
      return { status: "failed", completed: true, result: `Codex completed turn ${turnId} in thread ${this.thread} without a final response.` };
    } catch (error) {
      if (timedOut && ticket !== null && error instanceof AppServerExited) {
        throw new AppServerExited(error.reason, timeoutResult(
          `${error.reason} while interrupting turn ${turnId}. ${this.options.exitNote ?? SERVER_GONE}`), error.detail);
      }
      throw error;
    } finally {
      if ((timedOut || stop?.signal.aborted) && !this.closing) await this.tree.cleanDescendants(PROCESS_TERM_GRACE);
      this.active = undefined;
      const report = this.turns.get(turnId)?.lastReport;
      if (report) ticketTimeout.lastReport = report;
      this.turns.delete(turnId);
      if (this.parkedThread?.id === this.thread) {
        this.parkedThread.tokens = this.threadTokens;
        this.parkedThread.share = this.contextShare;
      }
      if (active.ticket !== null && !this.closing) await this.dropThread();
    }
  }

  /** Adds input to the running turn. Returns false when no turn is running. */
  async steer(text: string): Promise<boolean> {
    const active = this.active;
    if (!active) return false;
    await this.call("turn/steer", {
      threadId: this.thread, expectedTurnId: active.turnId, input: [{ type: "text", text, text_elements: [] }],
    });
    return true;
  }

  /** Interrupts the running turn. Returns false when no turn is running. */
  async interrupt(): Promise<boolean> {
    const active = this.active;
    if (!active) return false;
    return active.interrupt ??= this.call("turn/interrupt", { threadId: this.thread, turnId: active.turnId }).then(() => true);
  }

  private async stopTree() {
    if (process.platform === "linux") await this.tree.stop(PROCESS_TERM_GRACE, this.exited);
    else this.killGroup();
  }

  private async cleanupTree() {
    if (process.platform === "linux") await this.tree.cleanup();
    else this.killGroup();
  }

  private killGroup() {
    if (this.child.pid === undefined) return;
    try {
      if (process.platform === "win32") this.child.kill("SIGKILL");
      else process.kill(-this.child.pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") this.log("Could not kill the App Server process group.");
    }
  }

  /** Ask the active turn to stop, then close and reap the App Server with a bounded grace period. */
  stop() {
    void this.interrupt().catch(() => {});
    return this.close();
  }

  close() {
    this.closing ??= this.closeProcess();
    return this.closing;
  }

  private async closeProcess() {
    if (!this.dead) {
      this.child.stdin.end();
      const kill = setTimeout(() => { void this.stopTree(); }, 5000);
      try { await this.exited; } finally { clearTimeout(kill); }
    }
    if (process.platform === "linux") await this.tree.cleanup();
    if (this.roleConfigDir) rmSync(this.roleConfigDir, { recursive: true, force: true });
  }
}
