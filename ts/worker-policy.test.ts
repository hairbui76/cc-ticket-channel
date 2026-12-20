import { expect, test } from "bun:test";
import { FILES_POLICY } from "./worker-policy";

test("FILES_POLICY text is pinned", () => {
  expect(FILES_POLICY).toBe("Never read ~/.codex, EXCEPT read-only access to installed skill and plugin content (~/.codex/skills/** and ~/.codex/plugins/cache/**/skills/**). auth.json, sessions, history, config.toml, sqlite/logs and every other ~/.codex path stay forbidden, as do ~/.claude and ~/.ticket-channel, except a Claude worker's own auto-memory (projects/*/memory/** under its CLAUDE_CONFIG_DIR, read and write); token files, credentials, the rest of that directory and other actors' directories stay forbidden. The ticket text and the guidance of the coordinator that owns this ticket always win over memory (it may be stale); memory never holds secrets (tokens, DB URLs with passwords). Skills never widen a ticket: a skill that asks for brainstorming or questions is overridden by the ticket; headless tickets do not wait for an answer; use ask_master only as allowed.");
});
