# Goal 17: turn-aware ask_master on the Codex MCP fallback

Status: design (Goal 17 T2). This document makes no code change. A later goal builds it.

Base: `d0a3987` (`github/wip/g16-final`, production). In this document, `file:line` without a
prefix refers to that commit. `codex:` refers to the openai/codex tag `rust-v0.173.0` (commit
`fcff6f6317b59220fa4a928b10c8f75cc706960d`), under `codex-rs/`:
<https://github.com/openai/codex/tree/rust-v0.173.0/codex-rs>. The upstream claims below come
from reading that source. No real CLI was run.

## 1. Problem

The Codex worker offers `ask_master` and `check_answer` in one of two ways:

- **dynamicTools** (production default). Codex sends `item/tool/call` with `threadId`, `turnId`
  and `callId`. `CodexSession.toolCall` (`ts/codex-app-server.ts:739-765`) waits for a
  pending `turn/start` reply when the turn ID is not one of the thread's earlier turns
  (`:744-749`). It answers `stale turn` unless the call comes from the active turn on the
  current thread and that turn has not completed (`:752-753`). `AskHub.tools`
  (`ts/codex-worker.ts:171-183`) also refuses a call for any ticket other than the running one.
- **MCP fallback**, used when `initialize` with `experimentalApi` or `thread/start` with
  `dynamicTools` is refused (`ts/codex-app-server.ts:359-367`, `:436-440`, `useMcp`
  `:400-413`). Each thread gets `config.mcp_servers.ticket` (`threadSettings`, `:415-426`),
  which points at `bun ts/ask-relay.ts` with a socket and nonce from an `AskBridge`
  (`ts/codex-worker.ts:187-204`).

On the fallback path, a request carries no thread or turn identity:

- `ts/ask-relay.ts:106-111` reads only `params.name` and `params.arguments` from `tools/call`
  and ignores `params._meta`. `callTool` (`:64-79`) forwards only `op`, `question` or
  `question_id`, `wait_seconds` and the nonce (`:45`).
- `AskBridge.connection` (`ts/ask-bridge.ts:314-342`) checks the nonce and calls
  `AskCore.handle` (`:150-200`). `handle` checks only that the bridge has a job (`:172`).
  It then posts under that job's ticket.
- Bridge selection: the session bridge serves plain tickets (`fallback`,
  `ts/codex-worker.ts:198-204`). A fresh continuation thread gets its own bridge
  (`withFreshBridge`, `:207-219`), recorded per thread. A same-thread resume passes
  `relayForThread(thread)` (`:231-234`, used at `:715`). This is the thread's recorded bridge, or
  `undefined` for the session bridge's relay. `begin(…, thread)` gives the job to that same
  bridge (`:237-243`). For a continuation, `begin` runs only once the follow-up turn is
  confirmed (`onStarted`, `:685-687`, called from `ts/codex-app-server.ts:856`). Asks during
  recovery therefore get `no ticket is running in this session`.

**Failure.** Ticket A runs turn `tA` on thread `T`. Its MCP `ask_master` call is still on its way
to the bridge, or Codex retries it, when A ends. Follow-up B resumes `T`
(`resumeTicket`, `ts/codex-app-server.ts:466-523`), and its turn `tB` is confirmed, so the
thread's bridge now has job B. A's delayed request then reaches the same bridge, with no identity,
and is posted as B's question. The worker files it under B, and master answers into B.
`docs/design/g15-continue-of.md:61-65` documents this limitation. On the dynamicTools path, the
same request would carry `turnId: tA` and be refused at `ts/codex-app-server.ts:752`.

The same blind spot exists outside continuations:

- **`--reuse-thread`.** Plain tickets share one thread and the session bridge, so a late
  request from ticket N-1's turn is filed under ticket N.
- **Shared session bridge.** Plain tickets on fresh threads all share the session bridge. A
  late request from an earlier ticket's still-loaded thread is filed under the running ticket.

## 2. Why the Goal 16 attempts failed

`wip/g16-t3`: `747a523`, followed by the review fixes `efd4168` and `6be2738`.
The idea was a per-turn bridge: give each continuation turn its own socket and nonce, so an
earlier turn's relay can no longer reach the follow-up's job.

- **g16-t3-rev-1.** Codex rebuilds a thread's MCP servers only when it cold-resumes the thread.
  When it resumes an already-loaded thread, the resume goes to the running thread
  (`codex: app-server/src/request_processors/thread_processor.rs:585-596`
  `RunningThreadResumeResult`, `:4086-4095` `resume_running_thread`), and the thread keeps its
  old `McpConnectionManager`, with the old relay process and the old socket and nonce. The new
  config's `mcp_servers` is ignored. Two cases do this: an active turn interrupted at resume, and
  a failed `thread/unsubscribe` (the connection stays subscribed, so the thread stays loaded).
  In both cases the per-turn bridge got the job, but the follow-up's model was talking to the old
  relay, which reached a bridge with no job. **The follow-up lost ask_master.**
- **`6be2738`.** This fix used a per-turn bridge only when the worker believed Codex would reload
  the thread (`resumeReloads`: unsubscribe succeeded, no known running or unconfirmed turn, no
  active turn in the resume reply). Otherwise it kept the existing bridge.
- **g16-t3-rev-2.** An idle thread whose Codex shutdown times out stays loaded. After an
  unsubscribe, Codex waits 10 s for `shutdown_and_wait` (`codex:
  app-server/src/request_processors/thread_lifecycle.rs:920`, `:950`). If the wait times out, the
  thread is still loaded with its old relay. The resume reply still shows an idle thread with no
  active turn, so every worker-visible signal says Codex will reload it. The worker gave the new
  bridge the job, the model used the old relay, and **the follow-up lost ask_master**. The worker
  cannot observe this case.

**Root cause.** Each attempt routed by *relay identity*, meaning which socket or nonce a request
came on. Codex alone decides that identity (cold or warm resume), and the worker cannot see it.
In the warm case, the old turn and the follow-up share one relay process, so relay identity can
never tell them apart. Every per-relay scheme must either guess Codex's choice (and lose
ask_master when it guesses wrong) or keep the old relay (and keep the misattribution). The
identity must come with each call.

## 3. What Codex 0.173 offers

### Q1: Does Codex pass per-call identity to an MCP server?

**Yes for model-issued calls: `params._meta` of a `tools/call` that the model makes to a plain stdio
server like the relay carries the call, thread and turn identity. It is not true of every call.**
The App Server's direct client path (`mcpServer/tool/call`, `codex: app-server/src/request_processors/mcp_processor.rs:795-815`,
`with_mcp_tool_call_thread_id_meta` at `:851`) injects only the thread identity (`threadId`) into
the caller's `_meta`. It adds no `callId` and no turn identity. The worker never makes such calls,
but the relay must not assume the turn identity is there (section 5.3, rule 4).

- `build_mcp_tool_call_request_meta` (`codex: core/src/mcp_tool_call.rs:1484-1558`) always sets
  `"callId": <call_id>` (`:1491-1495`). It also sets
  `"x-codex-turn-metadata": {…}` (`:1497-1519`, key `codex: core/src/client.rs:172`), built by
  `TurnMetadataState::current_meta_value_for_mcp_request`
  (`codex: core/src/turn_metadata.rs:284-289`, `:300-337`) from `mcp_metadata_template`
  (`:496-525`). That template sets `turn_id: Some(self.turn_id)` and `thread_id`, and the
  payload serializes both (`codex: core/src/responses_metadata.rs:430-448`; `turn_id` is
  unconditional, `thread_id` and `session_id` are present when the request has no special kind,
  which is the case for a tool call). Only `agent_name`, `parent_turn_id` and `root_turn_id` are
  removed (`turn_metadata.rs:319-321`). `parent_thread_id` stays, and a subagent's session sets it.
- `with_mcp_tool_call_ids_meta` (`codex: core/src/mcp_tool_call.rs:1595-1625`, keys `:1427-1430`)
  adds top-level `"threadId"` and `"sessionId"` for every server (call site `:623-628`).
- The turn ID in `TurnMetadataState` is the turn's submission ID (`sub_id`,
  `codex: core/src/session/turn_context.rs:1141-1148`). This is the ID that `turn/start` returns
  (`codex: app-server/src/request_processors/turn_processor.rs:755-798`) and that
  `item/tool/call` carries (`codex: app-server/src/bespoke_event_handling.rs:1125-1140`,
  `turn_id: event.turn_id`). Production's dynamicTools check depends on the same equality, and it
  works there.
- The rmcp client puts the object on the wire as the request's `_meta`
  (`codex: rmcp-client/src/rmcp_client.rs:1183` for protocol 2026-07-28, `:1201`
  `options.meta = meta` otherwise; rmcp `=3.6.0` at rev `b11a40d`, `codex: Cargo.toml:485`).
  `call_with_admission` (`codex: codex-mcp/src/binding.rs:459-535`) passes it through. It adds
  network-policy and trusted-access entries but removes nothing.
- `McpToolRequestMetaHook` (`codex: codex-mcp/src/tool_request_meta.rs:15-70`) lets a host add a
  `(thread_id, turn_id, call_id)` value. Only an in-process extension can install it, so the
  worker cannot use it. It is not needed.

The upstream unit tests check this shape for a non-Apps server (`codex:
core/src/mcp_tool_call_tests.rs:1593-1596`, `:2159-2185`). An example request the relay receives
(abridged):

```json
{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"ask_master",
 "arguments":{"question":"…"},
 "_meta":{"callId":"call_…","threadId":"019…","sessionId":"019…",
          "x-codex-turn-metadata":{"thread_id":"019…","turn_id":"019…","codex_version":"0.173.0", "…":"…"}}}}
```

### Q2: Does the App Server report MCP tool calls in time to match them?

**It reports them, but correlation needs a wait and is weaker than Q1.** Codex emits the
`McpToolCall` item start (`notify_mcp_tool_call_started`, `codex: core/src/mcp_tool_call.rs:284`)
before it sends the request (`call_with_admission`, `:545`). The App Server forwards it as
`item/started` with `threadId`, `turnId` and `item.id = callId` (`ItemStartedNotification`,
`codex: app-server-protocol/src/protocol/v2/item.rs:1433-1440`; v2 uses the `TurnItem`
lifecycle, `bespoke_event_handling.rs:1052-1056`). The notification travels over the App Server's
stdout, while the relay's request travels through the relay process to the bridge socket. Neither
path waits for the other, so the request can arrive first. Matching would hold each request
until a notification arrives (a new bounded wait on every call). It would also need a key: the
`callId` comes only from `_meta` (Q1), and matching on arguments is ambiguous when the same
question is asked twice. Notifications also arrive only for subscribed threads. Q1 gives the same
facts on the request itself, with no wait.

### Q3: Can the worker reliably learn which relay process a thread uses?

**No.**

- Process inspection (`/proc/<pid>/environ` holds `TICKET_ASK_NONCE`) shows which relays exist,
  not which loaded thread owns one.
- `mcpServerStatus/list` with `threadId` and `serverName` "reuse[s] that thread's MCP connection"
  (`codex: app-server-protocol/src/protocol/v2/mcp.rs:50-70`) and returns that connection's
  `serverInfo` (`:83-100`). If the relay echoed a bridge tag in `serverInfo`, this would show the
  relay in use at the moment of the probe. It is a snapshot and can race a reload.
- Most importantly, even a perfect answer cannot separate the old turn from the follow-up when
  they share one relay (rev-1, rev-2). Relay identity is the wrong key (section 2).

## 4. Options

### A. Forward Codex's call identity and check the turn in the worker (recommended)

The relay forwards `threadId` and `turn_id` from `_meta`. The worker checks them as dynamicTools
does, but refuses only calls it can identify as stale. Relay routing, bridge selection and
`mcp_servers` configs stay as in production.

- Pros: the request names its own turn, so it does not matter which relay Codex kept, and rev-1
  and rev-2 cannot recur. It is a small change: about 15 lines in the relay, a hook in `AskCore`,
  and one session method that reuses the `toolCall` logic. It also fixes the `--reuse-thread` and
  shared-bridge cases.
- Cons: it depends on Codex's `_meta` shape, which is not a documented contract. A Codex without
  it gets production behaviour (section 5.3), not protection. Codex supplies the identity, so it
  is not authentication; the nonce remains the authentication.

### B. Match relay requests to App Server `item/started` notifications

Hold each bridge request until a matching `mcpToolCall` `item/started` arrives, then take that
notification's `turnId`.

- Pros: the identity comes from the App Server protocol, which is more stable than `_meta`.
- Cons: every call needs a new wait, and a timeout must choose between losing the call and
  failing open. Exact matching still needs `_meta.callId`, so it has A's dependency plus the wait.
  It sees only subscribed threads. It is more code and has more races.

### C. Per-turn bridges with relay-identity probing (Goal 16 plus Q3)

Like `6be2738`, plus a `mcpServerStatus/list` probe after resume to learn whether Codex reloaded
the thread. If it did not, keep the old bridge.

- Pros: it does not depend on `_meta`.
- Cons: a probe is a snapshot. In the warm case, the old turn's relay and the follow-up's relay
  are the same process, so misattribution remains exactly where it matters. It needs the most
  state (per-thread bridges, retirement, eviction). Its failure mode is losing ask_master, which
  this goal forbids.

**Recommendation: A.** It is the only option that removes the misattribution in the warm-resume
cases without touching which relay serves the follow-up. Section 5.4 explains why it never
leaves a follow-up without ask_master where production has one.

## 5. Recommended design (option A)

### 5.1 Relay (`ts/ask-relay.ts`)

`handleMessage` reads `params._meta` on `tools/call` and passes the identity to `callTool`. It
reads `thread = _meta.threadId` and `turn = _meta["x-codex-turn-metadata"].turn_id`. If the
nested `thread_id` is present and differs from `thread`, the identity is dropped. Each value must
be a string of 1-128 characters matching `^[A-Za-z0-9._:-]+$`. Otherwise both are dropped, and the
request then has no identity. If both values are valid, the bridge request gains
`"thread_id": thread, "turn_id": turn`. The relay forwards nothing else from `_meta`: no question
text and no other keys. `callId` is not used for decisions. It may be forwarded as `call_id`, under
the same rule, for logging only. A non-object `_meta` is ignored and never answered with an error,
because Claude Code and agy may send their own `_meta`. A call with a valid thread but no valid
turn identity (the direct App Server path above, or a future Codex that drops the nested
metadata) forwards **neither** value: the bridge sees no identity and behaves as production
(section 5.3, rule 4).

### 5.2 Bridge (`ts/ask-bridge.ts`)

- `AskCoreOptions` gains an optional `admit(identity: {thread_id: string; turn_id: string}, signal:
  AbortSignal) => Promise<string | null>`. A non-null result is the refusal text. Without `admit`
  (the Claude worker, agy, the Codex in-process core) behaviour is unchanged. Unknown request
  fields are already ignored, so an old bridge with a new relay works, and so does a new bridge
  with an old relay.
- `admit` runs only when the request carries **both** `thread_id` and `turn_id`.
- Placement in `handle` (`:150-200`): **after** the closed check, the request validation and the
  existing job check (`:172`), and **before** the in-flight check (`:173`) and the grant. Texts
  production already gives stay the same. In particular a request with no job (a continuation
  turn before it is confirmed, no ticket running) gets `no ticket is running in this session`
  without reaching `admit`.
- **Captured job object (the rebound ticket).** `handle` captures the `Running` object
  (`this.job`, created fresh by every `startJob`, `:124-135`) before calling `admit`. After
  `admit` resolves it requires `this.closed === false && this.job === captured` (object identity,
  not a ticket ID comparison). If not, it answers `no ticket is running in this session` and posts
  nothing. So the same ticket restarted or rebound while the call waited (`AskHub.end` then
  `begin`, `ts/codex-worker.ts:237-249`; a restart in `runTicket`, `:685-715`) does not receive a
  call admitted for the earlier binding. The grant, the in-flight check and the callback then run
  against the captured job as today.
- `endJob` and `shut` abort the signal handed to every `admit` still waiting (a set of controllers
  next to `inFlight`), so a stop or timeout wakes an admission at once. The refusal is the stop
  text.

### 5.3 Admission rule (`CodexSession.relayAdmission`, `ts/codex-app-server.ts`)

`AskHub` builds each bridge with `admit: (id, signal) => session.relayAdmission(id.thread_id,
id.turn_id, signal)`. The worker passes the session to `AskHub` after it creates it
(`ts/codex-worker.ts:1252-1257`). Let `T = this.thread`. The session keeps two bounded sets, each
capped at 1,000 entries with the oldest dropped first:

- `seenThreads`: every thread ID this connection started or resumed (`recordThread`);
- `seenTurns`: per thread, every turn ID the connection has seen: from `turn/started` and
  `turn/completed` notifications (`:696-722`), from `turn/start` replies (`:849`), and from a
  resume's `thread.turns` list (`:493-496`).

The rule refuses only a call the worker **positively knows** is stale. Everything it cannot decide
is accepted, as production does.

1. **Same thread** (`thread_id === T`), with `active` the active turn (set when the `turn/start`
   reply is validated, `:852-856`):
   a. `turn_id` equals `active.turnId` and that turn has not completed: accept.
   b. `active` exists and `turn_id !== active.turnId`, or it equals the active turn and the turn has
      completed: refuse `stale turn` (as the dynamicTools check at `:752-753`).
   c. `active` is unset and `turn_id ∈ seenTurns[T]` (an earlier turn, or this ticket's turn
      after it finished): refuse `stale turn`.
   d. `active` is unset, a `turn/start` is pending, and `turn_id` is **unknown**: wait for the reply
      (`starting.accepted`) for at most `ADMIT_WAIT_MS` (below) or until `signal` aborts, then
      re-evaluate with a. to c. If it is still undecided at the bound, **accept** (fail open;
      section 5.7).
   e. `active` is unset, no `turn/start` is pending (it timed out or never began) and `turn_id` is
      unknown: accept, as production. This is case 7.
2. **Another thread the worker opened** (`thread_id !== T` and `thread_id ∈ seenThreads`): refuse
   `stale turn`. These are earlier tickets' threads (the parked `--reuse-thread` thread, earlier
   fresh threads sharing the session bridge). The worker runs one ticket turn at a time, so a
   legitimate call never comes from them.
3. **Unknown thread** (a subagent thread from `multi_agent_v2`, or any thread Codex created
   itself): accept, as production does.
4. **No identity** (the request has no `thread_id` or no `turn_id`: Codex without the nested turn
   metadata, malformed or mismatched `_meta`, the direct App Server path that injects only
   `threadId`, an old relay): the bridge never calls `admit`, so the call is accepted exactly as
   production does, whatever thread is named. The worker logs `ask_master: an MCP relay call
   carried no Codex turn identity` once per bridge. A thread without a turn is **not** used for
   rule 2: that keeps the no-turn case identical to production.

Each refusal writes one log line with the ticket ID, the two IDs and `stale turn`, never the
question. A refused call posts nothing to the broker and, for `check_answer`, reads nothing.

### 5.4 Why the follow-up always keeps ask_master where production has it

- The relay command, socket, nonce and `mcp_servers` config on every `thread/start` and
  `thread/resume` stay exactly as at `d0a3987`. Whichever relay Codex keeps, it reaches the same
  bridge, holding the same job, as in production.
- The only new refusals are rules 1b, 1c and 2, and each needs the worker to hold positive
  evidence. A call from the follow-up's own turn carries that turn's `sub_id` (Q1), which equals
  `active.turnId` once `turn/start` is accepted (1a). Rule 2 never applies to the current thread.
- For a continuation, the job exists only after the follow-up turn is confirmed
  (`onStarted`, `ts/codex-worker.ts:685-687`), so `active` is always set when `admit` runs
  (1d and 1e cannot occur). A continuation call before confirmation gets production's
  `no ticket is running in this session`.
- Everything else falls through to production behaviour (1d at its bound, 1e, 3 and 4).

### 5.5 Behaviour in every case

"Prod" is `d0a3987` on the MCP fallback. "A" is this design with Codex 0.173 `_meta`. "Old" is a
delayed request from turn `tA` of the previous ticket; "new" is a request from follow-up turn `tB`.

| # | Case | Relay Codex uses for the follow-up | Prod: old request | Prod: new request | A: old request | A: new request |
|---|---|---|---|---|---|---|
| 1 | Same-thread resume, idle thread, clean (cold) reload | thread's bridge (or session bridge), possibly a new process | before `tB` confirmed: `no ticket…`; after: **posted under B** | posted | before: `no ticket…`; after: **`stale turn`** (1b) | posted (1a) |
| 2 | rev-1: old turn active at resume, interrupted | old relay (same bridge) | as #1 | posted | as #1 | posted |
| 3 | rev-1: `thread/unsubscribe` failed | old relay (same bridge) | as #1 | posted | as #1 | posted |
| 4 | rev-2: idle thread, Codex shutdown timed out (10 s) | old relay (same bridge) | as #1 | posted | as #1 | posted |
| 5 | Follow-up (continue_of) ask before its `turn/start` reply is accepted | same | — | `no ticket…` (no job yet, `ts/codex-worker.ts:686-687`) | — | `no ticket…` (unchanged; `admit` is not reached) |
| 6 | Plain ticket's ask before the `turn/start` reply, new turn id | session bridge | — | posted | — | waits for the reply (1d, at most `ADMIT_WAIT_MS`), then posted (1a) |
| 6b | As 6, the reply shows a different active turn | session bridge | — | posted | `stale turn` (1b) | — |
| 7 | Plain ticket, `turn/start` never answers (`loststart`), the turn really runs | same | — | posted | — | posted: after the bound (1d), or at once once the start has timed out (1e). **Never refused.** |
| 8 | Fresh continuation after a failed resume | new fresh-thread bridge | the old thread's relay reaches its own bridge, which has no job: refused | posted | same (rule 2 as well) | posted |
| 9 | `--reuse-thread`: ticket N-1's late ask during ticket N | session bridge | **posted under N** | posted | `stale turn` (1b/1c) | posted |
| 10 | Earlier fresh plain thread's late ask, shared session bridge | session bridge | **posted under the running ticket** | posted | `stale turn` (rule 2) | posted |
| 11 | Subagent of the follow-up asks | inherited relay | — | posted | — | posted (rule 3) |
| 12 | Subagent of the **old** turn still running asks | same | **posted under B** | — | **posted under B** (rule 3, unchanged) | — |
| 13 | Codex without turn identity, or a direct App Server call with `threadId` only | same | as Prod | posted | as Prod (rule 4, logged) | posted |
| 14 | Stop, timeout or end while `admit` waits | — | — | — | `ticket is being stopped` (the signal aborts `admit`) | same |
| 14b | The same ticket is rebound while `admit` waits | — | — | — | `no ticket…` (object identity re-check) | — |
| 15 | Old relay retries after the worker evicted that thread's bridge (>20) | — | socket gone: relay error | — | unchanged | — |
| 16 | `check_answer` from the old turn | as above | read under B | | `stale turn`, nothing read | posted |

Cases 2-4 are the review cases. A neither loses ask_master there nor misattributes: the follow-up
keeps production's relay, and only the old turn's call, which names its own turn, is refused.

### 5.6 Time budget (admission plus ask always fits the tool deadline)

Codex enforces `tool_timeout_sec = 960` (`RELAY_TIMEOUT_MS`, `ts/ask-bridge.ts:47-48`,
`ts/codex-worker.ts:141,195`) on the whole `tools/call` as a hard limit, from the moment the
request is prepared (`codex: codex-mcp/src/binding.rs:459-535`). The bridge's own limit is the
granted wait (at most `MAX_WAIT_SECONDS` = 900 s) plus `CALLBACK_GRACE_MS` = 5 s
(`ts/ask-bridge.ts:184`). `--rpc-timeout` can be up to 3,600 s (`ts/codex-worker.ts:341`), so an
admission that waited for the `turn/start` RPC could consume the whole 960 s. The design therefore
bounds admission independently of `--rpc-timeout`:

- `ADMIT_WAIT_MS = min(rpcTimeout, 15 s)`. This is the only wait `admit` performs (rule 1d), and
  it applies to plain tickets only (a continuation never waits, section 5.4).
- The grant is computed **after** `admit` returns, and admission time is not charged to the
  ticket's wait budget (`used`).
- The bridge records the request's arrival time and clamps the grant so that the whole call fits:
  `granted = min(grant(job, wait), floor((RELAY_TIMEOUT_MS − elapsedSinceArrival −
  CALLBACK_GRACE_MS − SLACK_MS) / 1000))`, with `SLACK_MS` = 10 s. A clamp that reaches 0 behaves
  as an exhausted wait budget does today (the existing "no answer yet" text for `check_answer`,
  the existing acknowledge-timeout text for `ask_master`).
- The invariant is `ADMIT_WAIT_MS + MAX_WAIT_SECONDS·1000 + CALLBACK_GRACE_MS + SLACK_MS ≤
  RELAY_TIMEOUT_MS`: 15 + 900 + 5 + 10 = 930 s ≤ 960 s. A unit test asserts it from the exported
  constants, so a change to any of them that breaks it fails the build. With the invariant, the
  clamp never shortens a full 900 s ask in practice. It is a second line of defence, for example
  for a slow relay start or a loaded bridge.
- Time before the request reaches the bridge (relay start-up, Codex's own preparation) is outside
  the bridge's view. It exists in production too, and the 25 s of slack beyond the 930 s covers it
  as it does today.

### 5.7 Fail-open points and why a plain ticket is never worse than production

A plain ticket (not `continue_of`) has the job from claim, so its asks can reach the bridge before
the `turn/start` reply. Production posts every such ask. Under this design:

- If the ask names the turn the reply confirms, it is posted, delayed by at most the time the
  reply takes, bounded by `ADMIT_WAIT_MS` (cases 6, 7).
- If the start never answers, or answers after the bound, the ask is **posted** (1d at the bound,
  1e). Case 7 (`loststart`) is therefore no longer dropped. The ticket ends with
  `turn/start got no answer` as in production, and its ask is posted as in production.
- The only plain-ticket asks refused are those the worker knows are stale: an earlier turn on the
  same thread (`--reuse-thread`), an earlier thread (rule 2), or, once the reply is in, any turn
  that is not the active one. A call dropped here is one production would have misfiled under the
  running ticket.
- One residual delay remains: the wait of at most 15 s before an early plain-ticket ask is posted
  when the reply is late. It is the price of refusing an unknown old turn when the reply does
  arrive in time (6b). If the owner prefers zero added latency, 1d can be changed to accept at
  once, which leaves only the 6b protection, and does not change anything else in this design.

### 5.8 Tests (the build adds them; each fix has one)

Fake Codex (`ts/testing/fake-codex.ts`): `relayAsk` (`:384-402`) sends a 0.173-shaped `_meta`
(`callId`, `threadId`, `sessionId`, `x-codex-turn-metadata.{thread_id, turn_id, codex_version}`)
for the turn it runs in, and can call `check_answer` (new keyword `checkask`). New switches:

- `FAKE_CODEX_MCP_META=none|thread-only|malformed|mismatch`;
- `lateask`: holds an `mcpask` request until the next turn on the same thread is confirmed, then
  sends it with the old turn ID through the relay process the fake kept;
- `FAKE_CODEX_RESUME_KEEPS_RELAY=1`: on resume, keep the thread's previous relay process whatever
  config arrives (the warm resume of cases 2-4);
- `FAKE_CODEX_RESUME_RELOAD=1`: on a resume that follows a successful `thread/unsubscribe`, start
  a **new** relay process from the config in the resume (a genuine cold reload, case 1), and kill
  the old one;
- `earlymcp` keeps its current form (the fake waits for the relay answer before it replies to
  `turn/start`, `:255-270`). Under 1d that blocks until the bound, so a new `earlymcp-reply`
  variant replies to `turn/start` 100 ms after the ask arrives, without waiting for the answer. A
  worker option `admitWaitMs` (set from a test-only env variable, `TICKET_ASK_ADMIT_WAIT_MS`,
  clamped to at most 15 s) shortens the bound for the stuck-start tests.

Unit tests (`ts/ask-relay.test.ts`, `ts/ask-bridge.test.ts`):

- The relay forwards `thread_id` and `turn_id` from a 0.173 `_meta`. It forwards neither when
  `_meta` is missing, not an object, thread-only, has values that are too long or use other
  characters, or has a mismatched nested `thread_id`. It never forwards other `_meta` keys.
- `AskCore` with `admit`: a refusal text is returned and nothing is posted; `admit` is not called
  without identity or without a job (production text kept); `endJob` and `shut` abort a waiting
  `admit` with the stop text; two calls waiting in `admit` still get the one-in-flight rule after.
- **Rebound job:** `startJob` for the same ticket while `admit` waits gives `no ticket…` and
  posts nothing (object identity, not ticket ID); `endJob` then `startJob` likewise.
- **Budget:** the invariant holds for the exported constants; a bridge whose `admit` takes 30 s
  (fake clock) and a request for 900 s grants at most `960 − 30 − 5 − 10` s and the call returns
  before `RELAY_TIMEOUT_MS`; `--rpc-timeout 3600` with a start that never answers returns the
  post at `ADMIT_WAIT_MS`, not at 3,600 s.
- `AskCore` without `admit` (the Claude path) ignores the new fields.

Session tests (`ts/codex-app-server.test.ts`) for `relayAdmission`: 1a accept; 1b a different
turn, and the same turn after completion; 1c an earlier turn with no active turn; 1d a pending
start for the right turn waits and is accepted, for a different turn is refused, and for an
unresolved start is accepted at the bound, with the wait ending early on abort or App Server exit;
1e a timed-out start accepts an unknown turn; rule 2 a known other thread; rule 3 an unknown
thread; `seenTurns` and `seenThreads` stay bounded.

Worker tests (`ts/codex-worker.test.ts`, `FAKE_CODEX_REFUSE=dynamicTools`), with both orderings
spelled out:

- **Ordering A, plain ticket, ask before the `turn/start` reply** (job exists, `active` unset):
  `earlymcp-reply` with the same turn is posted once the reply arrives (6); with a reply naming a
  different turn the ask gets `stale turn` and nothing is posted (6b); the existing `earlymcp`
  test stays and passes with `admitWaitMs` small, the ask posted at the bound (1d, fail open); and
  `loststart` plus `mcpask` posts the ask (case 7, a pinned regression test: a plain ticket is
  never worse than production), also with `--rpc-timeout 3600` and the default bound.
- **Ordering B, continuation ticket:** an ask before its start is confirmed gets `no ticket is
  running in this session` and is not posted (case 5; the existing `probeStart` check in "refuses
  retained MCP asks during continuation recovery" covers it and stays); an ask after confirmation
  is admitted at once with no wait; the old turn's late ask after confirmation gets `stale turn`
  and posts nothing (cases 1-4).
- Cases 1-4, each a pair of runs with `lateask`, the follow-up's own `mcpask` posted under B and
  the old turn's ask refused: `FAKE_CODEX_RESUME_TURN=active`; a failed unsubscribe (fake
  unsubscribe error); `FAKE_CODEX_RESUME_KEEPS_RELAY=1` with an idle resume (rev-2, shutdown
  timed out); and **`FAKE_CODEX_RESUME_RELOAD=1`, a genuine cold reload**, in which the new
  relay process's ask is posted and a late ask through the **old** relay (kept by the test) is
  refused.
- **Stale `check_answer` (case 16):** after the follow-up is confirmed, the old turn's
  `check_answer` for a question of the follow-up gets `stale turn` and the fake broker sees no
  `check_answer` call; the follow-up's own `check_answer` is answered.
- Case 9 (`--reuse-thread`) and case 10 (two plain tickets, the first thread's late ask during
  the second): `stale turn`.
- Case 11: a request whose `threadId` is unknown is posted.
- Case 13: `FAKE_CODEX_MCP_META=none` and `thread-only` reproduce production exactly, including
  the late ask posted under B (a pinned test documenting the residual), and log once.
- Case 14b: a restart of the same ticket while `admit` waits.
- The existing eviction and SIGTERM tests pass unchanged.

## 6. Risks versus production

**Missed (a legitimate call refused).** The only paths are rules 1b, 1c and 2, each needing
positive evidence.

- Rule 1b refuses a call from the active turn only if Codex stamped a turn ID different from the
  one `turn/start` returned. Q1 shows they are the same `sub_id`, and production's dynamicTools
  path already depends on that.
- Rule 2 needs a worker-opened thread other than the current one, and a ticket's turn never runs
  there.
- If a future Codex stamps a different ID (for example a root turn ID for review turns), rule 1b
  would refuse. The pinned fake-Codex `_meta` shape and the T3 real-binary check guard against
  that. A Codex that drops the fields falls back to production.
- A plain ticket's ask is never dropped for lack of an answer to `turn/start` (section 5.7).
  Admission cannot make a valid ask run out of tool deadline (section 5.6).

**Wrongly attributed (stale call accepted).** What remains is a subset of production's exposure:

- no identity, including a thread without a turn (rule 4);
- an old turn not in `seenTurns` while its replacement's start is unresolved (1d at the bound, 1e);
- a subagent still running from the old turn (rule 3, case 12; whether Codex closes an interrupted
  turn's subagents was not verified in this design);
- a malformed or mismatched `_meta`.

Each of these behaves as production does.

**Other risks.**

- The only wait added is `ADMIT_WAIT_MS` (at most 15 s) on a plain ticket's early ask, and it
  ends on abort. It is outside the ticket's wait budget and inside the tool deadline.
- `seenTurns` and `seenThreads` are bounded (1,000 entries each).
- The relay forwards only validated ID strings, so no worker text or `_meta` content reaches the
  bridge, the broker or logs beyond the two IDs.

## 7. Ticket split and tiers

1. **T1, relay and bridge (tier S).** Sections 5.1, 5.2 and 5.6, `ts/ask-relay.ts` and
   `ts/ask-bridge.ts`: the forwarded identity, `admit` with the abort signal and the captured-job
   re-check, the arrival-time clamp and the exported budget constants, with their unit tests. No
   behaviour change without `admit`.
2. **T2, admission and worker (tier M).** `CodexSession.relayAdmission` with `seenTurns` and
   `seenThreads`, the shared `toolCall` check factored into one method, `AskHub` wiring with
   `admitWaitMs`, the fake-Codex additions in 5.8, and the session and worker tests. It also
   updates `docs/design/g15-continue-of.md:61-65` and the Codex row of `docs/ask-master.md`. It
   depends on T1.
3. **T3, integration (tier S).** Merge, run the full suite, and run one **owner-approved**
   staging check of the MCP fallback against real codex-cli 0.173.0 that logs one relay request's
   `_meta` keys, never values beyond the IDs, for both a model-issued call and, if practical, a
   call after a same-thread resume. This confirms Q1 on the deployed binary. Master asks the
   owner before this runs. If the check shows no identity, A degrades to production behaviour
   (rule 4) and the goal reports that rather than shipping a guess.

Out of scope: changing which relay serves a thread, per-turn bridges, and the Claude and agy
paths.
