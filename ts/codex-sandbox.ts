// The Codex worker's sandbox: options, validation and the Codex App Server params they produce.
// Names follow `codex app-server generate-json-schema` of codex-cli 0.173.0:
// - ThreadStartParams / ThreadResumeParams: `sandbox: SandboxMode` ("read-only" | "workspace-write" |
//   "danger-full-access") and `approvalPolicy: AskForApproval` ("untrusted" | "on-request" | "never" | {granular}).
// - TurnStartParams: `sandboxPolicy: SandboxPolicy`, here `{type: "dangerFullAccess"}` or
//   `{type: "workspaceWrite", writableRoots: AbsolutePathBuf[], networkAccess: boolean,
//   excludeSlashTmp, excludeTmpdirEnvVar}`, and `approvalPolicy`.
import { statSync } from "node:fs";
import { resolve } from "node:path";

/** full: no sandbox and network on. workspace: write access to cwd plus extra roots, network as given. */
export type SandboxConfig =
  | { mode: "full" }
  | { mode: "workspace"; writableRoots: string[]; network: boolean };

/** Today's behaviour: workspace-write on the cwd only, network off. */
export const DEFAULT_SANDBOX: SandboxConfig = { mode: "workspace", writableRoots: [], network: false };

/** parseArgs option specs, for codex-worker.ts to spread into its own options. */
export const sandboxOptions = {
  sandbox: { type: "string" },
  "writable-root": { type: "string", multiple: true },
  network: { type: "string" },
} as const;

export const SANDBOX_USAGE = "[--sandbox full|workspace] [--writable-root PATH]... [--network on|off]";

export type SandboxValues = { sandbox?: string; "writable-root"?: string[]; network?: string };

/**
 * The sandbox from parsed options, then TICKET_CODEX_SANDBOX, then the default (workspace).
 * Throws an Error that names the bad option; it never repeats an environment value.
 */
export function parseSandbox(values: SandboxValues, env: Record<string, string | undefined> = process.env): SandboxConfig {
  const fromEnv = values.sandbox === undefined && env.TICKET_CODEX_SANDBOX !== undefined && env.TICKET_CODEX_SANDBOX !== "";
  const mode = (values.sandbox ?? (fromEnv ? env.TICKET_CODEX_SANDBOX! : "workspace")).trim();
  if (mode !== "full" && mode !== "workspace") {
    throw new Error(fromEnv ? "TICKET_CODEX_SANDBOX must be full or workspace" : "Expected --sandbox full or workspace");
  }
  const roots = values["writable-root"] ?? [];
  if (mode === "full") {
    if (roots.length || values.network !== undefined) {
      throw new Error("--writable-root and --network apply only to --sandbox workspace; full access already writes anywhere and has the network");
    }
    return { mode: "full" };
  }
  if (values.network !== undefined && values.network !== "on" && values.network !== "off") {
    throw new Error("Expected --network on or off");
  }
  const writableRoots: string[] = [];
  for (const root of roots) {
    const path = resolve(root);
    if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`--writable-root ${path} is not a directory`);
    if (!writableRoots.includes(path)) writableRoots.push(path);
  }
  return { mode: "workspace", writableRoots, network: values.network === "on" };
}

/** thread/start and thread/resume params. Workspace roots and network are per turn (TurnStartParams). */
export function threadSandbox(config: SandboxConfig) {
  return {
    sandbox: config.mode === "full" ? "danger-full-access" as const : "workspace-write" as const,
    approvalPolicy: "never" as const,
  };
}

/** turn/start params: the sandbox policy and approval policy for this turn and the ones after it. */
export function turnSandbox(config: SandboxConfig, cwd: string) {
  if (config.mode === "full") return { approvalPolicy: "never" as const, sandboxPolicy: { type: "dangerFullAccess" as const } };
  return {
    approvalPolicy: "never" as const,
    sandboxPolicy: {
      type: "workspaceWrite" as const, networkAccess: config.network,
      writableRoots: [cwd, ...config.writableRoots.filter(root => root !== cwd)],
      excludeSlashTmp: true, excludeTmpdirEnvVar: true,
    },
  };
}

/** One line for the start log. It holds the mode and paths given as flags, never an environment value. */
export function describeSandbox(config: SandboxConfig): string {
  if (config.mode === "full") return "Codex sandbox: full (danger-full-access, network on)";
  const extra = config.writableRoots.length ? `, extra writable roots: ${config.writableRoots.join(", ")}` : "";
  return `Codex sandbox: workspace (workspace-write, network ${config.network ? "on" : "off"}, writes the working directory${extra})`;
}
