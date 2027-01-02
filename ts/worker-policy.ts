import { DEFAULT_COORDINATOR } from "./auth";

/** Owner rules R12–R14 for worker guidance; channel.py keeps its own copy. */
export const TEST_BUDGET_POLICY = "Tests are the exception: prove a change by running it (CLI, script, smoke). Commit a new test only where a silent "
  + "regression is costly (security boundaries such as sandbox, containment, escaping and auth/tokens; persistence such "
  + "as migrations and data loss; concurrency invariants such as the write queue, leases and pins; wire formats such as "
  + "MCP, channel, ACP and App Server), calling real code with minimal mocks and hardcoded expectations, so it fails if "
  + "the fix is reverted; one invariant beats many examples. Never test UI copy, constants, wiring or mock calls, and "
  + "never wait on real time (poll a condition or use a fake clock). A low-value test you touch may be deleted instead "
  + "of updated; say so in the report. One gate per ticket: after the final edit run `bun run check:changed` once "
  + "(where the repo has no such script: typecheck plus the test files that import the changed modules); a cached pass "
  + "is not re-run. Never run the full suite; CI does. While iterating run only single tests by name; a flake gets one "
  + "re-run and is reported. A background self-review may overlap the gate run, but wait for it and for every "
  + "background task to finish before your final message; your last message is always the full report. Respect the "
  + "ticket's time box: push your wip branch at the first working state and before the final report; at 70% of the box "
  + "stop adding scope and report with a 'left for follow-up' list. Skip what the ticket says to skip.";

/** Owner rule (21/12): branch hygiene. Workers get BRANCH_HYGIENE_POLICY, coordinators COORDINATOR_BRANCH_POLICY; channel.py keeps word-for-word copies. */
export const BRANCH_HYGIENE_POLICY = "Branch hygiene: at the start of each ticket run `git fetch --prune` and delete local branches whose upstream is gone ([gone]) together with their worktrees. A ticket that merges branches (integration or merge) ends, after the merge is pushed, by deleting each merged wip branch on the remote (`git push origin --delete <branch>`) and locally and removing its worktree. Never delete main, master, production or runtime, a branch or worktree with unmerged or unpushed commits, ~/ctc-runtime, or any path a service uses; when unsure, list it in your report instead of deleting it.";

export const COORDINATOR_BRANCH_POLICY = "Branch hygiene: every merge or integration ticket you assign must end by deleting the merged wip branches (remote and local) and their worktrees; say so in its body. When you ack a ticket whose branch was merged but not deleted, put the deletion in the next integration ticket.";

/** Owner rule R2 (self-review): the worker guidance of /mcp and channel.py, which share the checklist with the headless adapters. */
export const SELF_REVIEW_POLICY = "When a ticket changes code, before you report done run an adversarial review of your "
  + "own diff. For S and M tickets, use a cheap subagent during the gate run, except for sandbox, containment, write queue, "
  + "auth or migrations. Use a hard subagent for L tickets and those areas only. If no subagent is available, run a separate "
  + "review pass. Check races and lock order; process cleanup and pid reuse; escaping and injection of "
  + "worker text; fail-open paths; regressions versus production behaviour; unbounded waits; tests only where the rule above allows. "
  + "Fix what it finds in the same session; your final message lists what it found and what you fixed. Read-only, review "
  + "and docs-only tickets skip this; a review-fix ticket changes code and does not. The review never widens the ticket: "
  + "fix only within its scope and paths, and list anything outside them in your final message instead.";

/** Owner decision (op 350): read-only access to installed skills and plugin skills. */
export const FILES_POLICY = "Never read ~/.codex, EXCEPT read-only access to installed skill and plugin content "
  + "(~/.codex/skills/** and ~/.codex/plugins/cache/**/skills/**). auth.json, sessions, history, config.toml, sqlite/logs "
  + "and every other ~/.codex path stay forbidden, as do ~/.claude and ~/.ticket-channel, except a Claude worker's own auto-memory (projects/*/memory/** under its CLAUDE_CONFIG_DIR, read and write); token files, credentials, the rest of that directory and other actors' directories stay forbidden. The ticket text and the guidance of the coordinator that owns this ticket always win over memory (it may be stale); memory never holds secrets (tokens, DB URLs with passwords). Skills never widen a ticket: "
  + "a skill that asks for brainstorming or questions is overridden by the ticket; headless tickets do not wait for an "
  + "answer; use ask_master only as allowed.";

/**
 * Goal 21 #20: the Claude worker's ci_status tool (the ask relay, TICKET_ASK_CI=1), for integration tickets. Only the
 * Claude headless adapter appends it; /mcp, channel.py and Code Mode describe their own ci_status.
 */
export const CI_STATUS_POLICY = "On integration tickets, read CI results with the ci_status tool ({branch, sha}: the "
  + "newest run of a wip/ branch, or the run of one full 40-character commit on it) instead of running the full suite "
  + "yourself; report the run's status and failing tests.";

/** token-diet td-1: explore cheaply; every worker preamble is re-read on every API call, so it stays one short paragraph. */
const EXPLORE_INTRO = "Explore cheaply: read CODEMAP.md at the repo root first if it exists. If the search_tickets "
  + "tool is available, search earlier tickets before re-investigating. ";
const EXPLORE_OUTPUT_LIMITS = "Cap output: rg ... | head, sed -n ranges; never cat a whole file above ~200 lines.";

export const EXPLORE_POLICY = EXPLORE_INTRO + "Hand a broad search to the cheapest configured "
  + "subagent role (Claude: bulk; Codex: the medium sol role) and keep only its conclusions. " + EXPLORE_OUTPUT_LIMITS;
export const EXPLORE_POLICY_NO_SUBAGENTS = EXPLORE_INTRO + EXPLORE_OUTPUT_LIMITS;

/** Added to a ticket prompt only when the ticket uses broker files. */
export const FILES_IO_POLICY = "Output files must be finished PNG, JPEG, WebP, or JSON. Use names with 1–120 ASCII letters, digits, dots, underscores, or hyphens, without a leading dot. Never commit .ticket-files/.";

/** Who sent a broker `message` event the adapter acts on. */
export type MessageSource = "operator" | "coordinator";

/**
 * Multi-coordinator wave 1: whether a broker `message` event comes from the operator or a coordinator (null: drop
 * it). The broker says so in from ("operator" for the operator and a live admin, else "coordinator"), so a message
 * from any coordinator is taken, except a worker's own (sender is its peer). An older broker sends no from: then
 * only sender "operator" or the coordinator /v1/me named is taken, as before. The caller still checks peer, note,
 * body and ticket_id.
 */
export function acceptsMessage(event: Record<string, unknown>, coordinator: string | undefined): MessageSource | null {
  if (event.from === undefined || event.from === null) {
    if (event.sender === "operator") return "operator";
    return coordinator !== undefined && event.sender === coordinator ? "coordinator" : null;
  }
  if (event.from === "operator") return "operator";
  if (event.from === "coordinator" && typeof event.sender === "string" && event.sender !== event.peer) return "coordinator";
  return null;
}

/** A display label the broker allows (1..40 characters on one line); anything else falls back to the sender ID. */
const LABEL = /^[^\p{Cc}\p{Zl}\p{Zp}]{1,40}$/u;

/** A coordinator's message about a ticket as the agent reads it: the prefix names the sender by its label. */
export function coordinatorSteer(event: { sender?: unknown; sender_label?: unknown }, ticket: string, body: string): string {
  const label = typeof event.sender_label === "string" && LABEL.test(event.sender_label) ? event.sender_label : String(event.sender);
  return `Message from coordinator "${label}" about ticket ${ticket}:\n\n${body}`;
}

/**
 * Why actor must not run as a worker, or undefined when it may. me: the GET /v1/me body, or undefined for a broker
 * from before /v1/me (404), whose only coordinator is A. With /v1/me only role "worker" runs; its coordinator field
 * is not compared (any number of coordinators).
 */
export function workerRoleRefusal(actor: string, me: Record<string, unknown> | undefined): string | undefined {
  if (me === undefined) return actor === DEFAULT_COORDINATOR ? `${actor} is the broker's coordinator` : undefined;
  if (me.role === "worker") return undefined;
  if (me.role === "coordinator") return `${actor} is the broker's coordinator`;
  return typeof me.role === "string" && /^[a-z]{1,20}$/.test(me.role)
    ? `${actor} has role ${me.role} at the broker, not worker` : `${actor} has no worker role at the broker`;
}

/** The sentence a session gets when its worker has more than one lane. */
export const PARALLEL_POLICY = "Other tickets may run on this machine and in this working directory at the same time: "
  + "work in your own git worktree, clean up only what you created (never stop processes or delete files of others), and use free ports.";
