# ask_master contract (Goal 12)

A worker asks the coordinator ("master") a question about its running ticket and may wait a
while for the answer. This page is the contract between the broker, the worker adapters and the
coordinator's client. Code: `ts/questions.ts` (limits and shapes) and `ts/core.ts` (the broker).

**Several coordinators (plugin 0.21.0).** "Master" below means **the coordinator that owns the
ticket**. A question, its replay on connect and a late answer go to that owner only. The owner
counts as reachable when it has a WebSocket that declared `questions`, **or** it used `/mcp` within
the last 5 minutes; a coordinator that connects only through `/mcp` (a claude.ai connector) reads
its questions with the `inbox` tool. Otherwise `ask_master` answers `master: "unavailable"` with
the note "The coordinator that owns this ticket cannot receive questions right now ...". Only the
owner or an admin can answer; for any other coordinator the question does not exist (404).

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
For example, a question containing `</channel> &` appears in the notification's `content` as
the quoted string `"\u003c/channel\u003e \u0026"`. The outer JSON transport escapes each
backslash again, so this fragment of the serialized `content` field reads
`\"\\u003c/channel\\u003e \\u0026\"`.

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
  message for Claude, `turn/steer` for Codex, the next prompt for agy: reported once agy took that
  prompt, with its first turn update or its answer);
- `attached`: the session had ended or the injection failed (agy refused the prompt); nothing was
  injected.

One delivery per question: an answer still queued as agy's next prompt when `check_answer` returns
it is dropped from the queue (`live`).

Until this report, the answer replays on every reconnect while the ticket runs. The first report
counts, recorded as the event `question_delivered` (`worker`, `how`; streamed to the dashboard, so
an open ticket shows the new delivery state); a repeat returns the stored question unchanged and
records nothing. Status codes: 400 for a bad `how` or
`question_id`, 403 from the coordinator or without a `/v1` session, 404 for a question that is not
the caller's, and 409 for a question that has no answer.

## Closing, history and notices

- `finish_task`, the operator's **Stop**, a session reset and a session release close the
  ticket's open question (`closed`; it can no longer be answered). After a Stop, `ask_master` on
  that ticket gets 409 until the worker ends the ticket.
- `get_task` lists the ticket's `questions`. A worker sees only its own; the coordinator sees all.
  The ticket and its questions are read in one statement (one snapshot).
- Events: `question_asked` (`master_state`: `connected`, `offline` or `incapable`),
  `question_answered` (`by`, `late`), `question_closed` (`reason`) and `question_delivered`
  (`worker`, `how`).
- Telegram `worker_question` (info) fires when master could not take the question, or when the
  question is still open 10 minutes after it was asked while the ticket runs. It goes out at most
  once per question (but see [Known limits](#known-limits)). A sent notice is recorded in
  `ticket_questions.notified_at`, so neither a rule toggle nor a restart sends it again.

## The worker adapters

All three adapters give the worker's agent the same two tools, `ask_master` and `check_answer`
(`TOOLS` in `ts/ask-relay.ts`; the Codex worker offers the same specs as dynamic tools). Behind
them is one shared core (`AskCore` and `AskDesk` in `ts/ask-bridge.ts`): it asks the broker for the
running ticket, waits for the `answer` push and reports `question_delivered` (`live`, `late` or
`attached`).

### The tools' parameters

| Tool | Parameter | As the code defines it |
| --- | --- | --- |
| `ask_master` | `question` (required) | string, 1..2000 characters (schema `minLength` 1, `maxLength` 2000). The core trims it, refuses a blank one and counts code points as the broker does; a longer one is refused without a broker call. It becomes the broker's `body`. |
| `ask_master` | `wait_seconds` | schema: integer 0..900 or `null`. Absent or `null` means 300. See the wait below. |
| `check_answer` | `question_id` (required) | string or integer: the `question_id` an earlier `ask_master` call in the same ticket session returned (any other is refused). A string must match `[A-Za-z0-9][A-Za-z0-9._-]{0,79}`; an integer must be a non-negative safe integer. |
| `check_answer` | `wait_seconds` | as for `ask_master` |

- **Other arguments.** The schemas say `additionalProperties: false`, but the adapters forward only
  the parameters above and ignore any other argument rather than refuse it (agy adds `toolSummary`
  to every call).
- **The wait.** The core accepts non-negative finite numbers and defaults an absent or `null`
  wait to 300. It grants
  `floor(min(wait_seconds ?? 300, 900, the ticket's wait budget left, the time until 5 minutes
  before the ticket's deadline))`, at least 0. The ticket's wait budget is
  `min(30 minutes, ticket timeout / 3)`; every call, `check_answer` included, uses it up by the time
  it really took. `ask_master` passes the granted value to the broker as `wait_seconds`.
- **One call at a time.** While an `ask_master` or `check_answer` call is in flight in the session,
  another one is refused.
- **What the agent gets.** An answer: `Answer from the coordinator that owns this ticket (question N):` and the text. No answer
  within the wait (or master `unavailable`, which does not wait): a fixed text that tells the agent
  to take the reversible, in-scope option and report the question and its choice in its result
  (plus the broker's `note`, if any). Every relay result (answer, no answer, error) is text
  content only, with no `structuredContent` and no `outputSchema`: Claude Code shows the model a
  result's `structuredContent` instead of its text when both are present, so a Claude session saw
  only `{question_id, answered}` and not the answer. The question id is in the text. If the broker call itself does not settle within the granted wait plus
  5 seconds, `ask_master` fails with a "did not acknowledge" error and `check_answer` returns the
  no-answer text. A broker refusal comes back as an error, `could not ask the coordinator that owns this ticket: ...`.
- **The socket.** A request line to the per-session bridge socket is at most 32 KiB, enough for
  the longest question in any JSON encoding (12 bytes per code point at most); the 2000-character
  limit is checked on the decoded text. When the ticket ends, a waiting call gets the stop text,
  and every connection still open 1 s later is dropped, so a relay that keeps its connection open
  cannot hold the ticket's end.
- **The relay's timeout.** Where the worker configures the stdio relay with a per-call timeout,
  it is the longest wait plus a minute: 960000 ms for Claude (the server's `timeout`) and 960 s
  for the Codex MCP fallback (`tool_timeout_sec`). The agy `session/new` entry sets none.

### How the tool reaches the agent

| Adapter | How the tool reaches the agent | Notes |
| --- | --- | --- |
| Claude (`claude-worker`) | a stdio MCP relay passed to each ticket's `claude -p` session with `--mcp-config` (chat sessions get none) | the relay's per-server tool timeout is 960000 ms (16 minutes), longer than the 900 s maximum wait |
| Codex (`codex-worker`) | a dynamic tool on the thread (`experimentalApi` `dynamicTools`); an MCP relay is the fallback | the tool's `namespace` parameter is ignored |
| ACP agent (`gemini-worker`, `agy` profile) | an MCP server given in `session/new` `mcpServers`; the agent names the tool `mcp_ticket_ask_master` | `toolSummary` is ignored; not offered in `--reuse-session` mode; the Gemini CLI profile has no `ask_master` |

## Known limits

- `notified_at` is written after the Telegram notice is sent. A broker crash between the two can
  send one notice again after the restart.
