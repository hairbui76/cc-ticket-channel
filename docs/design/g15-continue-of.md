# Goal 15 — Ticket continuation with `continue_of`

Status: building

Owner rule R3 calls for fix rounds to continue the original agent session.
The coordinator uses `continue_of` on review-fix and integration-fix tickets so
the original worker can build on the context it already has. Each follow-up is a
separate ticket with its own outcome.

## Broker contract

- `assign_task` accepts an optional `continue_of: <ticket id>`. The referenced
  ticket must exist, differ from the new ticket, and be `done` or `failed`.
  A reference to another worker's ticket carries the previous result only.
- For a continuation, the run returned by `claim_task` includes
  `continue: { of, session, previous_status, previous_result }`. The
  `session` field is a recorded session or thread ID, or `null`. The broker
  supplies an ID only if the referenced ticket ran on the claiming worker.
  `previous_status` is `done`, `failed`, or `missing`, and
  `previous_result` is capped at 8,000 characters.
- The worker calls `set_session { id, session }` as soon as the agent session
  or thread ID is known. A stopped ticket can then be resumed once it is
  marked failed, provided its session is available. The Claude worker records
  in the background and waits at most 2 s for that call before `finish_task`,
  so a fast ticket's session is recorded first; it does not wait while the
  worker is stopping, so a ticket stopped (SIGTERM) within about its first
  second may finish before its session is recorded, and a follow-up then
  starts fresh.
- For a continuation, `finish_task` accepts `continued` as `resumed` or
  `fresh`, and `continue_note` for the reason when applicable. The dashboard
  ticket detail shows `Continues <id>: resumed` or `Continues <id>: fresh (note)`,
  with the note shown when present.
- Migration 14 adds `tickets.continue_of`, `agent_session`, `continued`, and
  `continue_note`. The migration is additive and adds no foreign key.
- Tickets without `continue_of` keep their usual execution behavior, with
  one change for Codex: new ticket threads are non-ephemeral.

## Adapter behavior and fallback

| Adapter | How it resumes | When it starts fresh |
| --- | --- | --- |
| Claude | Launches `claude --resume` with the same working directory and `CLAUDE_CONFIG_DIR`. | The resume attempt errors or 60 seconds pass without an init event. |
| Codex | Uses `thread/resume` in App Server. Ticket threads are stored on disk. | The resume attempt fails or the thread is at or above 80% of its context window. |
| agy (ACP) | Uses `session/load` with the same `mcpServers`. | The session cannot be loaded. |

A missing or unavailable session, including one from a different worker, takes
the fresh path. On that path the adapter includes the available previous result
in a preamble and runs the follow-up in a new session. A resume error triggers
this fallback. The outcome of the follow-up work determines whether the ticket
is done or failed. The continuation fields record which path ran.

## Security and limits

The previous result is worker output. The adapter passes it as data in a fenced
block, with the follow-up instructions outside the block. Session IDs are
validated, and only a ticket's own worker can set its ID.

Session histories live in each worker's own home. An adapter restart leaves
Codex and agy sessions on disk. A follow-up assigned to another worker has
access only to the previous result as continuation context.

Rollback limits: a rolled-back (Goal 14) broker accepts `continue_of` and silently ignores it,
queued follow-ups then lose their continuation context at claim, and its `rename-actor` refuses
schema 14 (see the rollback steps in the deploy order).

## Owner decisions

- **D1.** Use additive migration 14.
- **D2.** On resume failure, start fresh and include the previous result.
- **D3.** Start fresh when the Codex thread is near its context limit.
- **D4.** A follow-up on another worker starts fresh with the previous result.
- **D5.** The owner accepts the cost of self-review.
- **D6.** Update master to plugin 0.14.0 and reconnect once through `/mcp`.

See the [Goal 15 deploy order](../../deploy/systemd/README.md#goal-15-deploy-order).
