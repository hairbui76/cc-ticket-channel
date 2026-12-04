# Goal 13, design 2: a lighter pin path for /v1 reads under a full write queue

Status: **built, as narrowed in §7** (`ts/core.ts`, `ts/broker.ts`, `ts/g13-read-pin.test.ts`; hammer test T8 in
`ts/write-queue-hammer.test.ts`). §1-§6 are the original proposal (option A: a cache fill plus an epoch). Read §7 for what
shipped. The build keeps the lock-free pool check of the pin row but narrows it after review:
- it admits **reads only**: `list_workers`, `get_task` and `list_tasks` on /v1; on /mcp also `initialize` and `tools/list`;
- it **fills no cache**, so the epoch guard was dropped;
- the **queued pin runs in the background** (one per actor and session), which keeps `last_seen_at` and the caches current in
  queue order;
- every other request (writes, WebSocket upgrades, Code Mode `execute`, reports) pins through the queue exactly as in Goal 12.

Original design branch `wip/g13-design-pin`, based on `wip/g12-docs` (beccc29); line numbers in §1-§6 refer to that base.

## 1. The problem, as the code stands today

The ticket describes the state right after Goal 11's first wiring commit (e952ca9): every /v1 request
pinned through the write queue, so on a full or blocked queue a plain read got 503 as well. **Goal 11
review round 1 (706e9b0) already fixed the common case.** What is left is narrower:

- **What is already in place.**
  - `Broker.pin` (`ts/core.ts:1405`) has a fast path (`ts/core.ts:1411`). If this process already
    pinned the actor to this exact /v1 session (`pinnedSessions`), the pin queues nothing. It counts
    a sighting (`nextPresenceSeq`) and starts a best-effort `pin_touch` of `last_seen_at`, at most once
    per actor every `PIN_TOUCH_MS` = 30 s (`ts/core.ts:47`, `touchPin` at `ts/core.ts:1453`). The
    touch is not awaited and a 503 from it is ignored.
  - The pure reads `list_tasks`, `get_task` and `list_workers` (`readTools`, `ts/core.ts:262`) then
    run in `sessionRead` (`ts/core.ts:1380`). That runs on the pool, outside the queue, and checks
    the pin row with a plain SELECT.
  - Spec §14 ("Pinned sessions do not queue for reads") and the README already document this.
    Test `write-queue-hammer.test.ts:486` ("item 2") covers it, and `:515` covers the coalesced
    touch.
- **The gaps that remain.** I measured each one with a throwaway probe (see §6). Every gap ends in
  `WriteQueueFull`, or in `WriteQueueBlocked`, which takes the same rejection path
  (`ts/write-queue.ts:324-326`).
  1. **Cold cache.** `pinnedSessions` lives only in memory. After a broker restart, every /v1 session
     whose pin row is still in the database pins through the queue on its first request
     (`ts/core.ts:1421`). The same happens after any cache drop. If the queue is full or blocked at
     that moment, the session's read gets 503. Probe result: a cold pin of the same session got
     `503 WriteQueueFull`, while `list_tasks` called directly through `sessionRead` returned `ok`.
  2. **/mcp re-pins every 30 s.** The `kind === "mcp"` pin skips the queue only within
     `MCP_TOUCH_MS` = 30 s of its last committed pin (`ts/core.ts:38`, `:1420`). After that it queues
     an **awaited** `pin` job. `mcpRoute` pins before it looks at the method (`ts/broker.ts:165`),
     so `initialize`, `ping`, `tools/list` and the read tools get 503 for as long as the queue is
     full. Probe result: within the window `ok`; after the window `503 WriteQueueFull`.
  3. **A Code Mode batch is always one write job** (`codemode_batch`, `ts/core.ts:1346-1358`), even
     when the script only reads. Probe result: a read-only `execute` from a hot session got 503.
     This is by design (spec §14: one transaction, reads included). It is listed only for scope.
- **Not a read, so out of scope.** The `/v1/events` upgrade (`ts/broker.ts:234-241`) pins, which is
  cheap once hot. `opened()` then writes `presence_connect` through the queue.
  `/v1/usage`, `/v1/model-config`, `/v1/tokens`, `/v1/session/release` and every other tool are
  writes. `/v1/me` (`ts/broker.ts:212`) never pins.

**What a read's pin must guarantee.** The caller is authenticated, and the token is not expired or
revoked. That is checked per request before the pin: `auth.identify` and `oauth.verifyAccess`
(`ts/oauth.ts:239-243`, a pool read of `revoked` and `expires_at`), plus `dispatch`'s expiry check
(`ts/core.ts:1329`). Beyond that, the actor's pin row must name **this** session: not pinned out to
another session, not reset, not released. `sessionRead` re-checks the row on every read anyway.

**What a read's pin may defer.** The `last_seen_at` write. For /v1 sessions with a watcher, the
heartbeat (60 s, also a queue job) refreshes it too. For /mcp, `last_seen_at` *is* the presence
signal: `mcp_recent` is true within `MCP_ACTIVE_MS` = 5 min (`ts/core.ts:36`, `:1579`). So a touch
that keeps failing for 5 min shows the coordinator offline, even though its requests succeed. This
is acceptable: it matches what a failing heartbeat already does to a watcher.

## 2. Options

**A. A read-only pin check on the pool for a cache miss (in `Broker.pin`).** On a miss (/v1), or
once the /mcp touch window has passed, first run
`SELECT session_id, kind, last_seen_at FROM actor_sessions WHERE actor=$1` on the pool, without a
lock. If the row names this session, treat the request as pinned:
- fill `pinnedSessions` (for /mcp, update `mcpSeen` and call `mcpActive`);
- call `nextPresenceSeq` and `touch(actor, row.last_seen_at)`;
- start the same coalesced best-effort touch (`pin_touch`, not awaited, 503 ignored);
- return.

If there is no row, or the row names another session, use the existing queued pin, unchanged. That
path creates a new pin, or produces the 409 and its audit.

Why skipping the queued pin is safe for an existing row of the same session:
- **Same request outcome.** For such a row the queued pin only refreshes `last_seen_at`.
- **Released sessions.** Release deletes the row and records the session in `released_sessions`
  (`ts/core.ts:1523-1525`), so a row that names the session cannot belong to a released session.
- **The `stopped` flag.** Every successful pin of a new session clears it
  (`ts/core.ts:1429`). Reading the code, I found no in-process path that leaves `stopped=true` while
  the same session still holds the actor's row. A test should assert this (T6).
- **Races.** A concurrent reset or release is caught by the read's own pin check in `sessionRead`,
  as on the hot path.

One new hazard: the pool SELECT is not ordered against the queue. It can see the row just before a
reset commits, and then fill the cache *after* `resetSession`'s second `forgetPin`
(`ts/core.ts:1506`). Fix: keep a per-actor pin epoch. Bump it on every reset or release *commit*,
whatever the cache holds at that moment. (Release forgets only when the cache holds that session,
`ts/core.ts:1532`, but a cold check may still be in flight.) The cold check fills the cache only if
the epoch it read before the SELECT has not changed.

- Pros: covers gaps 1 and 2 with one small change in one function. The hot path is untouched. It
  also helps a full or blocked queue for writes' pin step (the write itself still gets 503). It
  costs one indexed pool read per cache miss.
- Cons: a new lock-free path to review for reset and release races (hence the epoch). Under a full
  queue, a pinned-out session gets 503 instead of 409 (unchanged from today). `last_seen_at` lags
  while the queue is full.

**B. A small priority lane in the write queue for `pin` jobs.** Admit up to N pin jobs past
`limit`, and run them next after the current job.
- Pros: the pin keeps its exact transactional semantics.
- Cons:
  - A blocked queue (`ts/write-queue.ts:324`) still fails every read.
  - Reads still wait for the running job, up to the 30 s job timeout.
  - It breaks the queue's strict FIFO, which the review rounds relied on: a pin can overtake a
    reset queued before it.
  - It changes `ts/write-queue.ts`, the most heavily reviewed module.

  Not recommended.

**C. No pin for read routes.** `broker.ts` calls `dispatch` for a `readTools` op without
`broker.pin`, and relies on `sessionRead`'s check. When that check finds no row, it falls back to
pin, then read.
- Pros: zero queue contact for reads.
- Cons:
  - It splits the pin rule by route: /v1 tools, /mcp `tools/call`, and the /mcp methods that are
    not tools.
  - It adds a 409-then-retry branch in the router.
  - A read no longer counts as a sighting unless that is added separately.
  - /mcp `initialize`, `ping` and `tools/list` still need their own fix.

  A achieves the same result inside `pin()`.

(Out of scope, optional) **D. A read-only Code Mode fallback.** When the queue refuses a
`codemode_batch`, run the script in a `READ ONLY` transaction on the pool. A script that calls a
write op fails with the 503 it would have got anyway.
- **Unverified:** that `pg_advisory_xact_lock` (`leaseLock`) is allowed in a read-only transaction,
  and how the engine's interpreter slot interacts with a second attempt.

## 3. Recommendation

Implement **A**: a lock-free pool check of the pin row on a cache miss, for both /v1 and /mcp, with
a per-actor pin epoch so that a check racing a reset or release cannot fill the cache. Keep the
queued pin for new pins and conflicts. Keep `last_seen_at` as the existing coalesced best-effort
touch. Leave the write queue and Code Mode unchanged. D only if the coordinator turns out to read
mostly through Code Mode.

## 4. Tickets

| # | Ticket | Paths | Tier | Worker |
|---|--------|-------|------|--------|
| 1 | Cold pin check on the pool, with the epoch guard, for /v1 and /mcp (option A), plus its tests T1-T7 | `ts/core.ts`, new `ts/g13-read-pin.test.ts` | M | A careful TS/Postgres worker (Claude or Codex); concurrency-sensitive, so review round expected |
| 2 | Hammer extension: reads under a real 1000-deep full queue (T8) | `ts/write-queue-hammer.test.ts` | S | Any TS worker; better a different one from #1 (independent check) |
| 3 | Docs: spec §14 "Pinned sessions do not queue for reads" (cold check, /mcp, `last_seen_at` lag); README concurrency paragraph (en and vi) | `docs/superpowers/specs/2026-12-04-postgres-chat-dashboard-design.md`, `README.md`, `README.vi.md` | S | Docs worker (any kind) |
| 4 | (Optional, defer) Read-only Code Mode fallback (option D) | `ts/core.ts`, `ts/code-mode.ts`, tests | M | Claude or Codex; only after #1 lands |

Order: 1, then 2 and 3 in parallel.

## 5. Test plan (ticket 1 unless noted)

Each test uses its own `WriteQueue({ limit: 1 })`, made full by a held job plus one waiting job. A
"restart" is a second `Broker` instance on the same database, with an empty cache.

- **T1 Cold /v1 read.** Pin B to session S with broker 1. On broker 2 with a full queue:
  - `pin(B, S)` resolves, and `list_tasks`, `get_task` and `list_workers` (for A) succeed;
  - the `pin` label count does not move;
  - a write from S (`claim_task`) gets 503.
- **T2 Blocked.** As T1, but `queue.run` is stubbed to reject with `WriteQueueBlocked` (the technique
  of test item 3). The reads succeed.
- **T3 /mcp after the touch window.** With `mcpTouchMs: 100`, a full queue, and the window passed:
  - `pin(A, "mcp:static", "mcp")` resolves, and `handleMcp` `tools/list` and `list_workers` answer;
  - `last_seen_at` is unchanged while the queue is full, and advances within one touch interval once
    the queue is free.
- **T4 Reset race (the epoch guard).** Delay the cold check's SELECT result through a test hook.
  Run `resetSession(B)` to completion meanwhile. Then:
  - the delayed check does not fill the cache;
  - the next request of S goes through the queued pin.

  The same test for `releaseSession`, where the next request gets 409 "session ended".
- **T5 Failure cases still behave.** With the queue free:
  - no row: a queued pin creates it;
  - another session's row: 409 and one `session_rejected` audit;
  - a released session: 409 "session ended".

  With the queue full, the first two get 503, never a silent success.
- **T6 Invariant.** After `release(S1, stop)` and `pin(S2)`, no `released_sessions` row of the actor
  has `stopped=true` while `actor_sessions` names S2.
- **T7 Regressions.** The existing tests stay green: `ts/write-queue.test.ts`,
  `ts/write-queue-hammer.test.ts` (including "item 2"), `ts/broker.test.ts`, `ts/core.test.ts` and
  `ts/e2e.test.ts`.
- **T8 (ticket 2) Load.**
  - Setup: a default queue (`limit` 1000) held by one blocking job plus 1000 waiting jobs. Five
    workers and A each read 200 times (`list_tasks` and `get_task`; A also `list_workers`), half of
    them on a fresh `Broker` (cold) and half hot. Fifty writes are attempted alongside.
  - Assert: 0 reads with status 503, all 50 writes 503, `stats.retries === 0`, the `pin` label
    count unchanged during the full window, and read p95 under 1 s.
  - Then release the queue, and check that the queue drains to idle and every touch lands.

## 6. What I measured, and what I could not verify

- **Existing tests.** Run against the test database (`TEST_DATABASE_URL`):
  `bun test ts/write-queue-hammer.test.ts ts/write-queue.test.ts` gave **59 pass, 0 fail** (22 s).
  The hammer asserts `retries === 0`.
- **The probe.** A throwaway probe, outside the repo and not committed, on its own test database
  with today's code:
  - a cold same-session pin on a full queue: 503;
  - `sessionRead` directly: ok;
  - a hot pin and `list_tasks`: ok;
  - a read-only `execute`: 503;
  - an /mcp pin within the window: ok; after it: 503.
  - Load on a real 1000-deep full queue, 6 hot sessions × 200 reads (pool of 10): **0 of 1200 reads
    got 503**; p50 111 ms, p95 156 ms, max 164 ms. The only non-200 answers were expected:
    `list_workers` from workers is coordinator-only (403), and `get_task` used a missing id (404).
    All 50 writes got `503 WriteQueueFull`. `retries` was 0, and the `pin` label count was 6 (setup
    only).
- **Not verified:**
  - `WriteQueueBlocked` with a real stuck transaction. I only read the code: it is the same rejection
    path as `WriteQueueFull`.
  - How the clients (`channel.py`, the worker adapters) retry a 503 on a read.
  - Whether a session reset by the operator reconnects with the same session id. That decides how
    visible a stale cache entry would be without the epoch guard.
  - How often the queue is full in production. I looked at no production data.
  - Option D's advisory lock in a `READ ONLY` transaction.

## 7. As built (ticket 1 after review round 1)

Review round 1 of 54ca249 found that a cold check filling the caches is unsafe. A check that ran
before a queued reset could let an /mcp write of the old session through, and /mcp drops the
session id, so the write skipped the ownership check. A reset by another broker process could leave
a stale cache for 30 s. Writes and WebSocket upgrades also lost their 503. The cold path is now
narrowed:

- **Only pure reads** are admitted by the cold check: `list_workers`, `get_task`, `list_tasks` on
  /v1, and on /mcp `initialize`, `tools/list` and `tools/call` of those three tools.
  - The routes say which access they need: `pinAccessV1` and `pinAccessMcp` in `ts/core.ts`, called
    by `ts/broker.ts`. /mcp parses a copy of the body.
  - Every other request takes the queued pin, exactly as in production 4937c35 (409, 503). That
    covers every write, every WebSocket upgrade, Code Mode `execute`, the reports, `ping` and
    notifications.
- **The check admits that one request only.** It changes no state:
  - it fills no cache (`pinnedSessions`, the /mcp window `mcpSeen`);
  - it does not move the presence sequence;
  - it does not postpone the /mcp expiry push.

  A /v1 read still checks the pin itself (`sessionRead`).
- **Background queued pin.** The queued pin that the read would have run is started in the
  background (`backgroundPin`): not awaited, at most one per actor and session at a time.
  - It refreshes `last_seen_at`, and it fills the caches in queue order, as a request's queued pin
    does. A read-only /mcp client therefore stays present while the queue works.
  - A refusal (full or blocked queue), a 409 or a released session is ignored.
- **No epoch.** Without a cache fill the epoch guard has nothing left to protect, so it was removed.
  The test hook `coldPinHook` stays for the race tests.
- **Tests.** `ts/g13-read-pin.test.ts` covers T1-T6 for reads, and R1-R5 for the five findings.
  - It includes an HTTP test against a real broker with `TICKET_WRITE_QUEUE_LIMIT=1`, a tests-only
    knob in `ts/broker.ts` (1..999).
  - `ts/core.test.ts` is back to 4937c35.

### 7.1 Review round 2 (e4ed1ae)

- **The queued pin is enqueued first.** A pure read on a cache miss starts its queued pin at once,
  before the cold check (`readPin` in `ts/core.ts`), so it takes the place in the queue that
  production's would. A reset queued during the check runs after it and is never undone by it.
  - If the cold check admits the read, that pin is not awaited (refusal, 409 or a released session
    is ignored, as above).
  - Otherwise the read waits for that pin, as in production: its refusal or 409 is the answer. A read
    that found another read's pin in flight shares it for the background part only; when the cold
    check does not admit it, it queues its own.
- **Only /mcp requests with an id can be reads.** `pinAccessMcp` admits a JSON-RPC 2.0 request with
  a string or number id; a notification, any other id-less message, a batch or a body that does not
  parse is a write.
- **A /v1 read tool body that does not parse takes the queued pin** (`ts/broker.ts` reads a copy).
- Tests: `ts/g13-read-pin.test.ts`; T8 in `ts/write-queue-hammer.test.ts` checks the background pin
  coalescing and refresh under a full queue.
