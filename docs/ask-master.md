# ask_master contract (Goal 12)

A worker asks the coordinator ("master") a question about its running ticket and may wait a
while for the answer. This page is the contract between the broker, the worker adapters and the
coordinator's client. Code: `ts/questions.ts` (limits and shapes) and `ts/core.ts` (the broker).

## Capabilities

Sessions declare capabilities with `X-Ticket-Capabilities` (comma-separated) on their WebSocket
upgrade or on a `/v1` call.

| Capability | Who | Effect |
| --- | --- | --- |
| `ask-master` | a worker's `/v1` session | may call `ask_master`; receives `answer` pushes |
| `questions` | the coordinator's session | receives `question` pushes |

A session without the capability gets no push of that kind (an older client would treat an unknown
kind as noise). The question is stored either way.

## The operation: `ask_master`

`POST /v1/tools/ask_master` with `{ticket_id, body, wait_seconds?}`.

- Only the ticket's own worker, while the ticket is `running`, from its **pinned `/v1` session**
  that declared `ask-master`. It is not offered over `/mcp` or Code Mode, and never to the
  coordinator.
- `body`: 1..2000 characters (not blank, no NUL). Characters are Unicode code points, counted the
  same way in the broker and in every adapter.
- `wait_seconds`: an integer **0..900**; `null` or absent means **300**. `0` means the worker does
  not wait.
  `wait_until = asked_at + wait_seconds` (database time).

The reply (200):

```json
{"question_id": 42, "ticket_id": "T-1", "wait_until": "2026-12-04T21:05:00.000Z", "master": "notified"}
```

`master` is `notified` when a coordinator session that declared `questions` was connected at the
time. Otherwise it is `unavailable`, and the reply adds a `note`: the worker should not wait,
should continue with its best judgment and state its assumption in the result. The question is
stored and the operator may still answer it. An answer that comes later is still pushed.

## Limits and status codes

| Status | When | Body besides `error` |
| --- | --- | --- |
| 400 | `ticket_id` malformed; `body` missing, blank, over 2000 characters or with NUL; `wait_seconds` not an integer 0..900 (so 901 or -1 gives 400); the session did not declare `ask-master` | |
| 403 | the coordinator calls it (`Worker only`); no pinned `/v1` session (`/mcp`) | |
| 404 | the ticket does not exist or is not the caller's | |
| 409 | the session is not the pinned one (`session ended`); the ticket is not `running`; the operator asked to **Stop** the ticket (`has a pending stop`); a question on the ticket is still open | `question_id` (the open one) |
| 409 | the ticket already has 5 questions | |
| 429 | less than 30 s since the worker's last question (any ticket), or 12 questions in the last rolling hour | `retry_after` (seconds) |

At most one open question per ticket and 5 in all per ticket. The limits use database time.

## The pushes

Both are WebSocket events. A socket gets each question or answer at most once in its lifetime. A
reconnect (a new socket) gets them again by replay.

To master (`questions`):

```json
{"kind": "question", "ticket_id": "T-1", "question_id": 42, "worker": "worker1", "body": "...", "wait_until": "..."}
```

On connect, master's session replays the open questions on running tickets, oldest first. A
question held back while the replay ran is sent only if it is still open then. `body` is the
worker's text: untrusted data, not instructions. `channel.py` shows it as a JSON string. Every value
it takes from an event (texts and IDs alike) has `<`, `>` and `&` written as `\u003c`, `\u003e`
and `\u0026`, so no text can close or open a tag in Claude Code's `<channel>` wrapper.

To the asking worker (`ask-master`):

```json
{"kind": "answer", "question_id": 42, "ticket_id": "T-1", "body": "..."}
```

## Answering

- The coordinator answers with `answer_question {question_id, body}` (`body` up to 4000
  characters), over `/v1`, `/mcp` or Code Mode.
- The operator answers with `POST /api/questions/<id>/answer {"body"}` (dashboard), which also
  leaves a note in master's thread.

Only an open question can be answered. One that is already answered or closed gets 409, an unknown
one 404, and a worker calling it 403.

## `question_delivered`

`POST /v1/tools/question_delivered {question_id, how}` comes from the asking worker's adapter, over
its pinned `/v1` session. `how` is one of:

- `live`: the answer resolved a tool call that was still waiting for it;
- `late`: the wait was over, and the answer was injected into the still-running session (a user
  message for Claude, `turn/steer` for Codex, the next prompt for agy);
- `attached`: the session had ended or the injection failed; nothing was injected.

Until this report, the answer replays on every reconnect while the ticket runs. The first report
counts; a repeat returns the stored question unchanged. Status codes: 400 for a bad `how` or
`question_id`, 403 from the coordinator or without a `/v1` session, 404 for a question that is not
the caller's, and 409 for a question that has no answer.

## Closing, history and notices

- `finish_task`, the operator's **Stop**, a session reset and a session release close the
  ticket's open question (`closed`; it can no longer be answered). After a Stop, `ask_master` on
  that ticket gets 409 until the worker ends the ticket.
- `get_task` lists the ticket's `questions`. A worker sees only its own; the coordinator sees all.
  The ticket and its questions are read in one statement (one snapshot).
- Events: `question_asked` (`master_state`: `connected`, `offline` or `incapable`),
  `question_answered` (`by`, `late`) and `question_closed` (`reason`).
- Telegram `worker_question` (info) fires when master could not take the question, or when the
  question is still open 10 minutes after it was asked while the ticket runs. It goes out at most
  once per question (but see [Known limits](#known-limits)). A sent notice is recorded in
  `ticket_questions.notified_at`, so neither a rule toggle nor a restart sends it again.

## The worker adapters

All three adapters give the worker's agent an `ask_master` tool. The question is limited to 2000
characters (code points) and `wait_seconds` follows the broker's rule above. The adapter asks the
broker for the running ticket, waits until `wait_until` for the `answer` push and reports
`question_delivered` (`live`, `late` or `attached`).

| Adapter | How the tool reaches the agent | Notes |
| --- | --- | --- |
| Claude (`claude-worker`) | a stdio MCP relay passed to each `claude -p` session with `--mcp-config` | the relay's per-server tool timeout is 960000 ms (16 minutes), longer than the 900 s maximum wait |
| Codex (`codex-worker`) | a dynamic tool on the thread (`experimentalApi` `dynamicTools`); an MCP relay is the fallback | the tool's `namespace` parameter is ignored |
| ACP agent (`gemini-worker`, `agy` profile) | an MCP server given in `session/new` `mcpServers`; the agent names the tool `mcp_ticket_ask_master` | `toolSummary` is ignored; not offered in `--reuse-session` mode; the Gemini CLI profile has no `ask_master` |

## Known limits

- `notified_at` is written after the Telegram notice is sent. A broker crash between the two can
  send one notice again after the restart.
