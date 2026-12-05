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

**Yes, in `params._meta` of every `tools/call`, including a plain stdio server like the relay.**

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
because Claude Code and agy may send their own `_meta`.

### 5.2 Bridge (`ts/ask-bridge.ts`)

- `AskCoreOptions` gains an optional `admit(identity: {thread_id?: string; turn_id?: string}) =>
  Promise<string | null>`. A non-null result is the refusal text. Without `admit` (the Claude
  worker, agy, and the Codex in-process core), behaviour is unchanged. Unknown request fields are
  already ignored (`handle` reads only known keys), so an old bridge with a new relay works, and so
  does a new bridge with an old relay.
- In `handle`, the `admit` call goes **after** the existing job check (`:172`) and **before** the
  in-flight check and claim (`:173-187`). Production's texts therefore stay the same for every
  case production already refuses: `no ticket is running in this session` during recovery or with
  no ticket. After `admit` resolves, `handle` checks that the bridge's job is still the same ticket
  it captured. If not, it answers `no ticket is running in this session` and posts nothing.
- `admit` is called only when the request carries both `thread_id` and `turn_id`.

### 5.3 Admission rule (`CodexSession.relayAdmission`, `ts/codex-app-server.ts`)

`AskHub` builds each bridge with `admit: id => session.relayAdmission(id.thread_id, id.turn_id)`.
The worker passes the session to `AskHub` after it creates it (`ts/codex-worker.ts:1252-1257`). Let
`T = this.thread` (the ticket's current thread) and `known` = every thread ID this App Server
connection started or resumed (`recordThread`), kept for the session's lifetime with a cap of
1,000, oldest dropped first.

1. **Same thread** (`thread_id === T`): the shared `toolCall` logic, factored into one private
   method used by both paths. If a `turn/start` is pending and `turn_id` is not one of
   `previousTurns`, wait for `starting.accepted`. That promise settles on the reply or the RPC
   timeout (`--rpc-timeout`), and settles at once if the App Server exits. Then accept only if
   `active` exists, `turn_id === active.turnId` and that turn has not completed. Otherwise refuse
   with `stale turn`.
2. **Another thread the worker opened** (`thread_id !== T` and `thread_id ∈ known`): refuse with
   `stale turn`. These are earlier tickets' threads (the parked `--reuse-thread` thread, earlier
   fresh threads sharing the session bridge). The worker runs one ticket turn at a time, so a
   legitimate call never comes from them.
3. **Unknown thread** (a subagent thread from `multi_agent_v2`, nested at any depth, or any thread
   Codex created itself): accept, as production does. Its `parent_thread_id` is not required.
4. **No identity** (Codex without the `_meta` fields, malformed values, an old relay): accept, as
   production does. The worker logs `ask_master: an MCP relay call carried no Codex turn
   identity` once per bridge.

Each refusal writes one log line with the ticket ID, the two IDs and `stale turn`, never the
question. Nothing is posted to the broker.

### 5.4 Why the follow-up always keeps ask_master where production has it

- The relay command, socket, nonce and `mcp_servers` config on every `thread/start` and
  `thread/resume` stay exactly as at `d0a3987`. Whichever relay Codex keeps, it reaches the same
  bridge, holding the same job, as in production.
- The only new refusals are rules 1 and 2. A call from the follow-up's own turn carries that
  turn's `sub_id` (Q1), which equals `active.turnId` once `turn/start` is accepted. A call that
  arrives before the reply waits for it (rule 1). So rule 1 refuses a follow-up call only when the
  dynamicTools path would refuse it too. Rule 2 never applies to the current thread.
- Everything else falls through to production behaviour.

### 5.5 Behaviour in every case

"Prod" is `d0a3987` on the MCP fallback. "A" is this design with Codex 0.173 `_meta`. "Old" is a
delayed request from turn `tA` of the previous ticket; "new" is a request from follow-up turn `tB`.

| # | Case | Relay Codex uses for the follow-up | Prod: old request | Prod: new request | A: old request | A: new request |
|---|---|---|---|---|---|---|
| 1 | Same-thread resume, idle thread, clean reload | thread's bridge (or session bridge) | during recovery: refused (`no ticket…`); after `tB` confirmed: **posted under B** | posted | recovery: `no ticket…`; after: **`stale turn`** | posted |
| 2 | rev-1: old turn active at resume, interrupted | old relay (same bridge) | as #1 | posted | as #1 | posted |
| 3 | rev-1: `thread/unsubscribe` failed | old relay (same bridge) | as #1 | posted | as #1 | posted |
| 4 | rev-2: idle thread, Codex shutdown timed out (10 s) | old relay (same bridge) | as #1 | posted | as #1 | posted |
| 5 | Follow-up's ask before the `turn/start` reply | same | — | posted once begun | — | waits for the reply, then posted |
| 6 | Plain ticket's ask before the `turn/start` reply (`earlymcp`) | session bridge | — | posted | — | waits, then posted |
| 7 | `turn/start` never answers (`loststart`) and the turn really runs | same | — | posted under the ticket that is failing | — | `stale turn` after the RPC timeout (as dynamicTools) |
| 8 | Fresh continuation after a failed resume | new fresh-thread bridge | the old thread's relay reaches its own bridge, which has no job: refused | posted | same (rule 2 as well) | posted |
| 9 | `--reuse-thread`: ticket N-1's late ask during ticket N | session bridge | **posted under N** | posted | `stale turn` (rule 1) | posted |
| 10 | Earlier fresh plain thread's late ask, shared session bridge | session bridge | **posted under the running ticket** | posted | `stale turn` (rule 2) | posted |
| 11 | Subagent of the follow-up asks | inherited relay | — | posted | — | posted (rule 3) |
| 12 | Subagent of the **old** turn still running asks | same | **posted under B** | — | **posted under B** (rule 3, unchanged) | — |
| 13 | Codex without `_meta` identity | same | as Prod | posted | as Prod (rule 4, logged) | posted |
| 14 | Stop, timeout or end while `admit` waits | — | — | — | `no ticket…` (job re-check) | same |
| 15 | Old relay retries after the worker evicted that thread's bridge (>20) | — | socket gone: relay error | — | unchanged | — |
| 16 | `check_answer` from the old turn | as above | same as `ask_master` | | same rules: `stale turn` | posted |

Cases 2-4 are the review cases. A neither loses ask_master there nor misattributes. The "old"
column shows production's misattribution removed, without guessing which relay Codex kept.

### 5.6 Tests (the build adds them; each fix has one)

Fake Codex (`ts/testing/fake-codex.ts`): `relayAsk` (`:384-402`) sends a 0.173-shaped `_meta`
(`callId`, `threadId`, `sessionId`, `x-codex-turn-metadata.{thread_id, turn_id, codex_version}`)
for the turn it runs in. New switches: `FAKE_CODEX_MCP_META=none|malformed|mismatch`; a keyword
(e.g. `lateask`) that holds an `mcpask` request until the next turn on the same thread is
confirmed, then sends it with the old turn ID through the relay the fake kept (`oldMcpServer`);
and `FAKE_CODEX_RESUME_KEEPS_RELAY=1`, which on resume keeps the thread's previous relay whatever
config arrives (warm resume: cases 2-4).

Unit tests (`ts/ask-relay.test.ts`, `ts/ask-bridge.test.ts`):

- The relay forwards `thread_id` and `turn_id` from a 0.173 `_meta`. It forwards neither when
  `_meta` is missing, not an object, has values that are too long or use other characters, or has
  a mismatched nested `thread_id`. It never forwards other `_meta` keys.
- `AskCore` with `admit`: a refusal text is returned and nothing is posted; `admit` is not called
  without identity or without a job (production text kept); a job that changes during `admit`
  gives `no ticket…`; two calls waiting in `admit` still get the one-in-flight rule.
- `AskCore` without `admit` (the Claude path) ignores the new fields.

Session tests (`ts/codex-app-server.test.ts`) for `relayAdmission`: same thread with the active
turn is accepted; same thread with an earlier turn is refused; a pending start for the right turn
waits and is accepted; a pending start that times out is refused, and the wait ends at the RPC
timeout; a known other thread is refused; an unknown thread is accepted; the App Server exits
during the wait and the call is refused promptly.

Worker tests (`ts/codex-worker.test.ts`, `FAKE_CODEX_REFUSE=dynamicTools`):

- Cases 1-4: a delayed old-turn ask after `tB` is confirmed gets `stale turn` and posts nothing,
  and the follow-up's own `mcpask` is posted under B. Run once per mode: `active`, a failed
  unsubscribe (fake unsubscribe error), and `FAKE_CODEX_RESUME_KEEPS_RELAY=1` with an idle resume.
- Cases 5 and 6: the existing "posts a plain ticket's MCP ask before the turn/start reply" test
  passes unchanged with `_meta`, plus a continuation variant.
- Case 7: `loststart` with `mcpask` gives `stale turn`.
- Case 9: `--reuse-thread`, ticket N-1's late ask during N gives `stale turn`.
- Case 10: two plain tickets; the first thread's late ask during the second gives `stale turn`.
- Case 11: a request whose `threadId` is unknown is posted.
- Case 13: `FAKE_CODEX_MCP_META=none` reproduces production exactly, including the late ask being
  posted under B (a pinned regression test that documents the residual), and logs once.
- The existing test "refuses retained MCP asks during continuation recovery" and the eviction and
  SIGTERM tests pass unchanged.

## 6. Risks versus production

**Missed (a legitimate call refused).** The only paths are rules 1 and 2.

- Rule 1 refuses a call from the active turn only if Codex stamped a turn ID different from the
  one `turn/start` returned. Q1 shows they are the same `sub_id`, and production's dynamicTools
  path already depends on that.
- Case 7 is a deliberate change: the ticket is already failing with `turn/start got no answer`,
  and dynamicTools refuses the same call.
- Rule 2 needs a worker-opened thread other than the current one, and a ticket's turn never runs
  there.
- If a future Codex stamps a different ID (for example a root turn ID for review turns), rule 1
  would refuse. The pinned fake-Codex `_meta` shape and an integration check on Codex upgrades
  (section 7) guard against that. A Codex that drops the fields falls back to production.

**Wrongly attributed (stale call accepted).** What remains is a subset of production's exposure:

- no identity (rule 4);
- a subagent still running from the old turn (rule 3, case 12; whether Codex closes an interrupted
  turn's subagents was not verified in this design);
- a malformed or mismatched `_meta`.

Each of these behaves as production does.

**Other risks.**

- The `admit` wait adds a bounded wait (at most `--rpc-timeout`) only while a `turn/start` is
  pending, as the dynamicTools path does.
- `known` is bounded (1,000 entries).
- The relay forwards only validated ID strings, so no worker text or `_meta` content reaches the
  bridge, the broker or logs beyond the two IDs.

## 7. Ticket split and tiers

1. **T1, relay and bridge (tier S).** Section 5.1 and 5.2, `ts/ask-relay.ts` and
   `ts/ask-bridge.ts`, with their unit tests. No behaviour change without `admit`.
2. **T2, admission and worker (tier M).** `CodexSession.relayAdmission`, with the `toolCall` check
   factored into one method, the `known` set, `AskHub` wiring, fake-Codex `_meta`, `lateask`,
   `FAKE_CODEX_RESUME_KEEPS_RELAY` and `FAKE_CODEX_MCP_META`, and the session and worker tests in
   5.6. It also updates `docs/design/g15-continue-of.md:61-65` and the Codex row of
   `docs/ask-master.md`. It depends on T1.
3. **T3, integration (tier S).** Merge, run the full suite, and run one owner-approved staging
   check of the MCP fallback against real codex-cli 0.173.0 that logs one relay request's `_meta`
   keys, never values beyond the IDs. This confirms Q1 on the deployed binary. If the check shows
   no identity, A degrades to production behaviour (rule 4) and the goal reports that rather than
   shipping a guess.

Out of scope: changing which relay serves a thread, per-turn bridges, and the Claude and agy
paths.
