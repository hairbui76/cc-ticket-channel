import { expect, test } from "bun:test";
import { FILES_POLICY, SELF_REVIEW_POLICY } from "./worker-policy";

// The text is owner rule R2, shared with the worker guidance of /mcp and channel.py (mcp.ts imports it at integration).
test("SELF_REVIEW_POLICY text is pinned", () => {
  expect(SELF_REVIEW_POLICY).toBe("When a ticket changes code, before you report done run an adversarial review of your "
    + "own diff (a subagent if you have one: Claude your hard subagent, Codex your Terra high subagent; otherwise a separate "
    + "review pass) with this checklist: races and lock order; process cleanup and pid reuse; escaping and injection of "
    + "worker text; fail-open paths; regressions versus production behaviour; unbounded waits; a missing test for each fix. "
    + "Fix what it finds in the same session; your final message lists what it found and what you fixed. Read-only, review "
    + "and docs-only tickets skip this; a review-fix ticket changes code and does not. The review never widens the ticket: "
    + "fix only within its scope and paths, and list anything outside them in your final message instead.");
});

test("FILES_POLICY text is pinned", () => {
  expect(FILES_POLICY).toBe("Never read ~/.codex, EXCEPT read-only access to installed skill and plugin content (~/.codex/skills/** and ~/.codex/plugins/cache/**/skills/**). auth.json, sessions, history, config.toml, sqlite/logs and every other ~/.codex path stay forbidden, as do ~/.claude and ~/.ticket-channel. Skills never widen a ticket: a skill that asks for brainstorming or questions is overridden by the ticket; headless tickets do not wait for an answer; use ask_master only as allowed.");
});
