# Goal 17 design 3: a restart-proof offline clock for a never-connected worker

Status: **design only, revision 2 (g17-t3b) of the version that review g17-t3-rev-1 rejected on `110cbc9`.** No code. A later goal
may build it, but this revision **recommends shelving it** (§11). Owner decision D1 = B: a migration only if unavoidable; this
design needs none.

All code references are to `d0a3987` (`github/wip/g16-final`, production) unless stated. The dropped Goal 16 attempts are
`54532a5` and `213d62f` (`wip/g16-t2` history). The production behaviour they had to keep is pinned by `1369a3f`.

## 0. What changed in this revision

The core idea stands: production's offline alert is not touched, and a separate "clock alert" covers the restart loop. The
first version still **shared production resources** with the clock: the serialized scan, the retry map, the cap window and the
delivery-log budget. Review g17-t3-rev-1 found six defects, all of that kind. This revision removes the sharing.

| Review point | Fix | Sections |
| --- | --- | --- |
| 1 HIGH: awaited clock reads and sends delay production scans | The clock is a separate watcher with its own timer, its own database connection and its own bounds. Nothing in `ts/notify.ts` changes, so scan timing is that of `d0a3987` by construction. | §5.1, §5.5, §6 |
| 2 HIGH: a failed clock send can evict a production retry; the `none` path refunds a slot it never charged | The clock has its own bounded retry store. It has no charge to the production cap, so nothing is refunded. | §5.6 |
| 3 HIGH: clock attempts consume the 10,000-row delivery-log budget | Clock deliveries write nothing to `notify_log`. Their record is an `events` row with its own pruning. Rollback is clean. | §5.2, §5.6, §5.9 |
| 4 MEDIUM: a fresh database cannot discover its first eligible worker | The clock's own discovery query finds eligible workers directly, with no prior clock. | §5.3 |
| 5 MEDIUM: connecting during the send loop; a second back-online; rename leaves keys under the old actor | Re-check right before sending. No back-online from the clock at all. All clock state lives in `events` rows, which `rename-actor` renames. | §5.5, §5.7, §5.8 |
| 6 MEDIUM: missing cases; the "clock off" arm must run no clock code | New cases for slow reads and sends, retry and log saturation, multi-scan recovery and rename after delivery. The off arm never loads the clock module. | §7 |

Two things the owner should know before reading on:

1. **The clock no longer goes through the production notification cap or handled-key path.** The owner's rule was that a fix
   must go through them. That rule exists to protect production alerts from loss, and sharing them is exactly what caused
   rev-2 and the new findings. The clock has its own cap and its own durable handled records instead (§5.6). This is a
   deliberate deviation, listed as decision D-a in §9.
2. **Full isolation still needs two additive edits in production files** (one new method in `ts/telegram.ts` and the wiring in
   `ts/broker.ts`). Neither changes an existing production path, but they are edits to production files (§5.9).

## 1. Summary

A never-connected worker that holds undated work takes the current broker process's start as the start of its offline period.
If nothing recorded that start, every broker restart moves it later, and in a restart loop the alert may never fire.

**Recommendation if built (option 3): a separate `ClockWatch`.** It is a small component in a new file, `ts/notify-clock.ts`,
and it runs beside the notifier, not inside it:

- It has its own timer, its own database connection (`connect(url, 1)`), its own statement and send timeouts, and its own
  retry store. It reads no notifier state and writes none.
- It finds never-connected workers with undated pending work by its own query. It records the first time it saw each as an
  `offline_clock` event, and records each alert it delivers as an `offline_clock_sent` event.
- It sends one alert per worker and outage, only from a process **other than** the one that wrote the clock, only when the
  worker is still unseen, and only when production has not already delivered an offline alert for that worker.
- It sends no back-online notice.

`ts/notify.ts` is unchanged: `git diff d0a3987 -- ts/notify.ts ts/notify.test.ts` is empty. Every production notice keeps its
timing, key, cap charge, summary count and handled-key state, because that code does not run differently.

Shelved case (b) is **not** covered (§10).

## 2. The problem

### 2.1 Where the start comes from

`Notifier.periodStart` (`ts/notify.ts:752-768`) sets the start of an offline period from these sources, in order:

1. **The worker's sighting** (`last_seen`, or the pin-reset `since`): `sighting`, `ts/notify.ts:686-689`, used at `:753-754`.
2. **An established period** (`established`, `ts/notify.ts:722-725`):
   - the latest offline alert in the delivery log for this worker (`loggedOffline`, from `lastSent`, `ts/notify.ts:470-477`);
   - else an `offline_grace` record that an earlier process wrote while the worker was never seen (`priorGraces`, read at
     `ts/notify.ts:479-483`);
   - else one that this process wrote (`gracedUnseen`, `:804`).
3. **The oldest current assignment** (`assignedSince`, from `readAssignedSince`, `ts/notify.ts:698-719`; the query is at
   `:707-710`). This is the latest `assigned` or `ticket_reassigned` event of each queued or running ticket, else the ticket's
   `created_at`.
4. **The process start**, `ts/notify.ts:764`:
   `this.assignedSince.get(worker.id) ?? new Date(Math.min(this.startedAt ?? now, now)).toISOString()`.
   Within one process, `unseenFloor` keeps this start from moving later (`:765-767`, `:735-740`).

The known-limit comment from `1369a3f` is at `ts/notify.ts:757-763`.

### 2.2 When the fallback is used and nothing establishes it

The process-start fallback is used for a never-seen, offline, non-stopped worker with pending work and no dated pending work.
It is also used, for one scan, when the assignment query fails (`:715-718`). Within the startup grace, `graceAllowed`
(`ts/notify.ts:786-812`) writes an `offline_grace` record `{since: <process start>, seen: false}`, and that record establishes
the start for every later process. The fallback therefore survives a restart only when that record is never written:

- **The process crashes or restarts before its first scan's grace write.**
- **The grace write fails** (`:805-808`). This process then does not try again (`:797`, `this.graces`), and judges the period
  at once.
- **The rule is off, or the worker has no work, during the 90 s grace.** `graceAllowed` grants without recording (`:792`),
  and it is only called within the grace (`ts/notify.ts:636-637`), so no later scan of that process records the start. This
  case is not named in the brief, but it has the same effect.

In each of these cases the next process starts with its own `startedAt` as the start again. With the default 5-minute
threshold, a broker that restarts more often than every 5 minutes (plus one scan) never reports the worker.

### 2.3 Which work is undated

Undated work comes only from the SQLite import:

- `ts/migrate-sqlite.ts:30-31` inserts every ticket with `created_at` `NULL`. The import refuses a target that already holds
  tickets at the same positions, so it fills a new database.
- Every ticket the broker creates is dated. `assign_task` inserts with the column default `now()` (`ts/core.ts:1021-1023`,
  `ts/db.ts:22`) and writes an `assigned` event (`ts/core.ts:1037`).
- Reassignment writes `ticket_reassigned` (`ts/core.ts:1431-1435`), so it dates the ticket too.
- No path sets a ticket back to `queued` or `running`. The only status updates are the claim (`ts/core.ts:1081`), finish and
  cancel (`:1454`).

So the set of undated pending tickets is fixed when the import runs and can only get smaller. It belongs to workers that have
not connected to the PostgreSQL broker since then. **This is why the problem is rare** (§11).

A worker is "never seen" only while no pin and no pin-reset sighting exists (`sighting`, `ts/notify.ts:686-689`). A connection
creates a pin, a pin reset keeps the old `last_seen_at` in its event (`ts/core.ts:1773-1780`), and a release writes a
`released_sessions` row (`ts/core.ts:1806`). After its first connection, a worker never counts as never-seen again.

The existing test `ts/notify.test.ts:1677-1687` pins today's fallback for undated imports.

## 3. Why the earlier attempts failed

| Attempt | What it did | Finding | Root cause |
| --- | --- | --- | --- |
| `54532a5` | Used the worker's **earliest** event as a floor under the process start (`SELECT actor, min(at) FROM events WHERE actor = ANY(...)`). Also bounded a reconnect start from scan times (`seqStartedAfter`). | **g16-t2-rev-1:** (1) the reconnect bound could be later than the real disconnect: a cached `/v1` request moves `presenceSeq` without refreshing `last_seen`, so an alert was missed. That behaviour is now pinned at `ts/notify.test.ts:1467`. (2) The events query has no `actor` index (`ts/db.ts:30-39` only indexes `(ticket_id, id)` and `(kind, id)`), so the aggregate scans the table inside the serialized scan and blocks every notice. | It inferred an outage start from data that does not measure it (scan times, presence sequence), and it ran an unbounded query inside the scan. |
| `213d62f` | Reverted the reconnect bound. Read the **latest own** event in the background under a 2 s `statement_timeout`. | **g16-t2-rev-2:** the earlier start makes the production key's alert due earlier. If the cap is full at that moment, `offline()` has already added the key to `handled` (`ts/notify.ts:953-954`) and `send()` only counts it (`:1079-1091`). The key stays handled while the period lasts (`:522`), so the alert is summarised and never delivered. Production's later start would deliver it after the cap cleared. Pinned at `ts/notify.test.ts:1689-1721`. | It changed the start of an alert production delivers, and a shared cap that counts and forgets cannot absorb a timing change. |
| Goal 13 (b), shelved | n/a (`docs/design/g13-notifier-edges.md`) | A failed alert can retry with the previous outage's age after overlapping presence writes. | It concerns seen workers (§10). |

### 3.1 Why the first version of this design (`110cbc9`) failed

Review g17-t3-rev-1 found that, although the production alert was untouched, the clock alert still ran **inside the notifier**
and used its shared resources:

- **Scan serialization.** `tick()` chains scans (`ts/notify.ts:451-454`) and each scan awaits its sends (`:536`). Awaited clock
  reads and sends therefore delayed production sends, and awaited clock deliveries delayed later scans. A delivery also writes
  to `notify_log` through the broker queue (`ts/telegram.ts:557-559`). An index does not rule out lock waits.
- **Retry map.** `send()` keeps one retry map for all keys and evicts the oldest at 100 entries (`ts/notify.ts:1112`). A failed
  clock send could evict a production retry. The `none` path (`:1103`) refunds a slot that the uncharged clock never took.
- **Delivery-log budget.** Every attempt writes a `notify_log` row, and `prune` keeps the newest 10,000 rows
  (`ts/telegram.ts:34-35`, `:576-579`). Clock attempts could evict production's dedup and recovery history, and a rollback
  inherits the pruned history.
- Plus a discovery gap, a connect race in the send loop, an expiring recovery suppression and a rename gap (§0 table).

The lesson: **any state or await shared with the production scan can hurt production.** The only safe clock owns all of its
own.

## 4. Options

### Option 1: a floor from the worker's own events (the Goal 16 approach, repaired)

Read `min` or `max(at)` of the worker's own events, made fast with a new index `events(actor, id)` (a migration), and use it as
an earlier start for the production key.

- **Against:** it needs a migration and an index on the busiest table. A never-connected imported worker usually has no own
  events. Above all, it moves the production key earlier, so the rev-2 cap loss returns.
- **Verdict:** rejected.

### Option 2: make the production start durable (a retried `offline_grace`, or a migration that dates the imported tickets)

Write the period start until it lands, and use it as the production key's start. A variant backfills `created_at` on undated
tickets.

- **Against:** the production key's start still moves earlier in exactly the failure cases, which is rev-2. A retried
  `offline_grace` also changes grace semantics (`priorGraces` denies a grace in the next process, `ts/notify.ts:795`). The
  backfill rewrites ticket data, needs a migration, and the date it gives has no meaning.
- **Verdict:** rejected.

### Option 3a: the clock alert inside the notifier (design version 1, `110cbc9`)

Rejected by review g17-t3-rev-1 (§3.1).

### Option 3 (this revision): an isolated `ClockWatch`

Production's notifier is untouched. A separate watcher with its own loop, connection, bounds, retry store and records finds
the never-connected worker and sends one extra alert when a restart loop would hide the outage (§5).

- **For:** production notices cannot be changed by it (§6). No migration. A rollback is clean. Switching it off loads no
  clock code.
- **Against:** a new component, a new Telegram send method, new wiring, a dedicated database connection, and two new event
  kinds, all for a rare case (§11). It may produce one duplicate alert per outage (§5.4, D-b).

## 5. The recommended design in detail

The new names are proposals for the build.

### 5.1 Isolation rule and layout

**No clock read, write or send runs inside, or is awaited by, the production scan or any other production path.**

- **New file `ts/notify-clock.ts`**, with a class `ClockWatch`. `ts/notify.ts` does not import it and has no reference to it.
  `ts/notify-clock.ts` may import pure helpers (`compose`, `SEVERITY_PREFIX`, `iso`) and nothing with state.
- **Own timer.** `setInterval` every `CLOCK_INTERVAL_MS` (30 s), `unref`'d, started by `broker.ts` after the notifier starts.
  It does not subscribe to the broker's bus. A pass is **single-flight**: a tick that finds the previous pass still running
  returns at once. A pass has a hard deadline (`CLOCK_PASS_MS`, 45 s): when it is exceeded the pass is abandoned (its
  pending awaits are ignored) and the next tick starts a new one.
- **Own database connection.** `broker.ts:87` creates the pool with `connect(url)`. The clock gets its own,
  `connect(url, 1)` (`ts/db.ts:377-379`, `max` is a parameter). Production's pool of 10 is never used by the clock for
  clock queries, so the clock cannot starve it and a stuck clock query holds only its own connection.
- **Own bounds.** Every clock query runs in a transaction that starts with
  `SET LOCAL statement_timeout = 2000; SET LOCAL lock_timeout = 1000` (`CLOCK_QUERY_MS`, 2 s; `CLOCK_LOCK_MS`, 1 s), and
  is also raced against a JS timer of 5 s, which covers connection acquisition. A query that times out fails the pass step
  that needed it: nothing is sent on a step that failed (fail-closed for the extra alert).
- **Own send bound.** A delivery is raced against a 30 s timer (`CLOCK_SEND_MS`). On timeout the pass treats the send as
  failed. The send itself is not cancelled; it may still arrive, and the worst case is the benign duplicate of §5.6.
- **Own state.** All in-memory state (`backoff`, the hourly send count, the process id) is private to `ClockWatch`. It reads
  no field of `Notifier` and no field of `Broker` except the synchronous map `broker.connected` (§5.5), which involves no
  await, no lock and no queue.
- **Lifecycle.** `stop()` clears the timer. Errors in a pass are caught and logged by name, like the notifier's
  (`ts/notify.ts:456-459`). The watcher never throws into the broker.
- **Switch.** Constructed only when `TICKET_NOTIFY_CLOCK` is not `0`, and loaded by a dynamic `import()` inside that branch.
  With the switch off, `ts/notify-clock.ts` is never loaded: no clock code runs, which is the "clock off" arm of §7.

### 5.2 The records

Two event kinds, both in `events`, both with `actor` = the worker and `ticket_id` NULL. Neither uses `notify_log`.

- **`offline_clock`**, `data = {actor, since, proc}`: the first time any pass saw this worker never-seen with undated pending
  work. `since` is the database time of that pass (ISO). `proc` is the random id of the writing process's `ClockWatch`.
- **`offline_clock_sent`**, `data = {actor, since, how}`: this clock's alert is done. `how` is `sent` (delivered) or
  `covered` (production had already delivered an offline alert for the worker, so none was needed).

Both are written on the clock's own connection by a plain `INSERT INTO events(kind,actor,ticket_id,data)`, **not** through the
broker's write queue (`broker.queue.run`). The queue is a shared resource that a stalled write could hold up, and the clock
needs none of its ordering: the rows are append-only and read as a minimum or an existence check. The build ticket confirms
that no consumer needs these rows on the broker's event bus (the dashboard history reads the table).

**Pruning** is the clock's own, once an hour, on its own connection and under the same timeouts:

- delete clock and sent rows of workers that are no longer eligible (§5.4 conditions 1 and 2 false for them) and older than
  30 days;
- keep at most 1,000 rows of these two kinds (`DELETE ... WHERE kind IN (...) AND id <= (SELECT id FROM events WHERE kind IN
  (...) ORDER BY id DESC OFFSET 1000 LIMIT 1)`).

Both limits are on `events` rows of the clock's two kinds only, so no production budget is touched. A pruned row of a still
eligible worker would restart that worker's clock at the next pass, which is the same as production's behaviour today.

The clock is written **once per worker** (not once per process): a pass writes one only when the worker has none. Concurrent
duplicates are harmless because every reader takes the minimum `since`.

### 5.3 Discovery (review point 4)

The clock finds eligible workers itself, on every pass, with no prior clock and no state of the notifier. On a fresh database
the first pass finds the first one.

```sql
-- candidates: pending undated work, worker never seen (all on the clock's own connection)
SELECT t.worker, count(*) FILTER (WHERE t.status = 'queued') AS queued,
       count(*) FILTER (WHERE t.status = 'running') AS running
FROM tickets t
WHERE t.status IN ('queued', 'running') AND t.created_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM events e WHERE e.ticket_id = t.id AND e.kind IN ('assigned', 'ticket_reassigned'))
  AND NOT EXISTS (SELECT 1 FROM actor_sessions s WHERE s.actor = t.worker)
  AND NOT EXISTS (SELECT 1 FROM released_sessions r WHERE r.actor = t.worker)
  AND NOT EXISTS (SELECT 1 FROM actor_usage u WHERE u.actor = t.worker)
GROUP BY t.worker
```

- It uses `tickets_worker_pending` (`ts/db.ts:27`) for the pending set, `events_ticket` (`ts/db.ts:38`) for the event check,
  and the primary keys of the other tables. The pending set is small, and in the case this design serves it holds only
  undated imported work.
- A second query excludes workers that had a pin reset (a reset deletes the pin, `ts/core.ts:1773-1780`, so the first
  conditions would call a reset worker never-seen):
  `SELECT DISTINCT data->>'actor' FROM events WHERE kind IN ('session_reset', 'session_released')`, which uses `events_kind`
  and returns few rows. The clock drops those workers from the candidates.
- **The two clock reads** are `SELECT data->>'actor' AS actor, min(data->>'since') AS since, (array_agg(data->>'proc'
  ORDER BY id))[1] AS proc FROM events WHERE kind = 'offline_clock' GROUP BY 1` and the `offline_clock_sent` rows
  (`actor`, `since`). Both use `events_kind` and return a row per affected worker.
- A worker with no clock gets one written in the same pass, `since` = the database `now()` that the pass's first query read.
  A failed write is retried by the next pass.
- If any of these reads fails or times out, the pass does nothing else (no write, no send).

This is a plain read of the current state; it does not wait for a clock to exist. Conservative bias: every extra exclusion
only removes a worker from eligibility, so the clock alert can only be missed for a worker that is not actually never-seen,
and that worker is production's.

### 5.4 When a clock alert is sent

A worker W gets a clock alert in a pass when **all** of these hold:

1. W is a candidate (§5.3): undated pending work, no pin, release, usage row or reset. `broker.connected` does not hold W.
2. The `worker_offline` rule is on and the `error` severity is on. The clock reads them through the injected `settings()`
   (the same function the notifier gets), raced against 5 s. A failed read means no send this pass.
3. W has a clock row, `dbNow - since > rule.minutes` (the threshold, in the same minutes the notifier uses), and the clock was
   written by **another process**: `proc` differs from this watcher's own id. In the process that wrote the clock the
   production alert starts from the same moment (its start is that process's start), so production alone covers it, and the
   clock alert only exists for the case where a restart moved production's start.
4. W has no `offline_clock_sent` row for this `since`.
5. Production has not already delivered an offline alert for W: a read-only check of the delivery log on the clock's own
   connection, `SELECT 1 FROM notify_log WHERE ok AND key ~ '^offline:<W escaped>:' LIMIT 1` (bounded by the 10,000-row table;
   `notify_log_sent` cannot serve a prefix match in every collation, and the table is small). If one exists, the clock writes
   `offline_clock_sent {how: 'covered'}` and sends nothing. A failed or timed-out check means no send this pass.
6. W is not in the clock's backoff (§5.6), and the pass and hour budgets are not used up (§5.6).

If production delivered nothing for W (including when the cap summarised its alert away), the clock alert delivers it. That
only adds a delivery.

**Duplicate by design (D-b).** If the process that evaluates W lives on until production's own alert is due, production
delivers its alert later than the clock alert. That is one extra message per outage at most, because production's own key is
stable and its delivery is logged. Suppressing it would suppress an alert that production delivers, which the owner forbids.

### 5.5 The send, and the connect race (review point 5a)

Immediately before sending, the pass **re-evaluates W once more**: a fresh run of the §5.3 candidate query restricted to W, the
coverage check, and a synchronous `broker.connected.has(W)`. Any of these failing cancels the send. This closes the window in
which W connects (or production delivers) while the pass was waiting on other workers or on the settings read. A connection
that lands during the Bot API call itself is not preventable and is not harmful: the outage was true when the message was
sent, as with any production notice.

The message is composed with the pure `compose` helper (`ts/notify.ts:243-249`): severity `error`, event `worker_offline`,
key `offline_clock:<W>:<since>`, text
`📴 W offline for at least N min (never connected; timed from the first broker start that saw it) with Q queued, R running`,
plus the workers link. It is delivered by `deliver`, which `broker.ts` sets to the new Telegram method of §5.9, **not**
`sendNotice`.

### 5.6 Cap, retry store and delivery record (review points 2 and 3)

The clock has no use of the production cap, so it cannot charge or refund it. It has its own bounded limits:

- **Own rate limit:** at most 3 clock deliveries per pass and at most 10 per hour (`CLOCK_MAX_PER_PASS`, `CLOCK_MAX_PER_HOUR`,
  in-memory, per process). A worker over the limit stays eligible and is offered again in a later pass. It is deferred, never
  dropped and never summarised. A restart resets the in-memory count, which bounds the burst to 10 per process start.
- **Own retry store:** `backoff`, a `Map<worker, {attempts, nextAt}>` private to `ClockWatch`, at most 100 entries. It is
  rebuilt from the candidates each pass (entries for workers no longer eligible are removed first, so it can never grow past
  the number of eligible workers). After a failed or empty send the worker waits `CLOCK_RETRY_MS` (5 min). After 6 failed
  attempts in this process it is not tried again until the process restarts. This map is not the notifier's `retries` map
  (`ts/notify.ts:377`, `:1112`), so a clock failure cannot evict a production retry.
- **Outcomes** of the new send method: `sent` (at least one recipient got it) writes `offline_clock_sent {how:'sent'}`;
  `failed` or `none` (no bot or no recipients, or every recipient failed) backs the worker off. There is no cap slot to
  refund.
- **Delivery record:** the `offline_clock_sent` event (§5.2). **The clock writes nothing to `notify_log`.** The new send method
  (§5.9) skips the log row. The 10,000-row log budget (`ts/telegram.ts:34-35`, `:576-579`) therefore sees no clock attempt,
  and production's dedup and recovery history (`recentKeys`, `ts/telegram.ts:569-572`) is exactly what it would have been.
  The dashboard's delivery log does not list clock alerts; its event history lists them (`offline_clock_sent`).
- **Duplicate on a lost record.** If the process dies between delivery and the sent record, or the record write fails
  (logged), a later process may deliver the same clock alert once more. This is the same accepted single-resend window that
  `ts/notify.ts:831-851` documents for questions. Writing the record before delivery would instead lose the alert when
  delivery fails.

### 5.7 No back-online from the clock (review point 5b)

The clock sends **no back-online notice**. The earlier version's recovery suppression was an in-memory flag that expired after
one scan, so a worker that connected during a cap-held or retried send could get a second back-online. With no clock
back-online there is nothing to suppress and nothing to expire. A recovery notice still comes from production when
production's own offline alert went out for that outage (`ts/notify.ts:916-927`). When only the clock alert went out, the
operator sees the worker online on the dashboard, and the clock alert's text says so (it says "never connected").

This is decision D-e (§9). A durable once-only clock back-online is possible (a third record kind) but it would send a
second back-online whenever production also alerted, and the clock cannot see production's recovery state without sharing it.

### 5.8 Rename (review point 5c)

All clock state is in `events` rows with `actor` = the worker and `data.actor` = the worker. `rename-actor` renames
`events.actor` (`ts/rename-actor.ts:15-35`, the `events.actor` entry) and `data.actor` of every event kind
(`ts/rename-actor.ts:44-48`, `:153-163`). So `offline_clock` and `offline_clock_sent` follow the rename, and a delivered
alert stays delivered after `D` becomes `E`: the new process reads `E`'s sent row and sends nothing. The clock keeps **no key
under the old actor name** (no `notify_log` key, no in-memory key that survives a restart), unlike production's `offline:` log
keys, which stay under the old name after a rename (an existing production limitation, not changed here). `rename-actor`
needs no code change, only a test (§7, case 17). The rename tool refuses to run while a broker holds the lock
(`ts/rename-actor.ts:126`), so no `ClockWatch` is running during it.

### 5.9 What production files change, and rollback

`ts/notify.ts`, `ts/notify.test.ts`, `ts/core.ts`, `ts/db.ts` and every existing test file are **unchanged**. Two production
files get an **addition** that no existing path calls:

- **`ts/telegram.ts`: a new method `sendNoticeUnlogged(notice)`.** It does what `sendNotice` does (`ts/telegram.ts:530-565`:
  the bot, the recipients, the per-recipient severity filter, the send, the error state) but writes no `notify_log` row, and
  it is written as a separate method, not as a flag inside `sendNotice`, so `sendNotice`, `recentKeys` and `prune` stay
  byte-identical. It still shares Telegram's `bot()` and recipients reads (two small queries on the shared pool) and the
  Bot API's own rate limits. These shared reads happen once per delivered clock alert and are bounded by the clock's send
  timeout, and the notifier's scan never awaits them (§6).
- **`ts/broker.ts`: the wiring.** Create `connect(url, 1)`, construct `ClockWatch` after `notifier.start()` (`ts/broker.ts:126-129`), pass `deliver: n => telegram.sendNoticeUnlogged(n)` and `settings: () => telegram.settings()`, stop it where the
  notifier stops. Behind `TICKET_NOTIFY_CLOCK`.

If the owner requires **no edit at all** to production files, full isolation cannot be had: the clock must send through
Telegram without writing the delivery log, and it must get its own connection. In that case the item should be shelved.

**Rollback to `d0a3987`:** the old code never reads `offline_clock` or `offline_clock_sent` (the `offline_grace` query filters
by kind, `ts/notify.ts:479-481`), and it never sees a clock key because clock alerts have no `notify_log` row. The delivery
log and `recentKeys` hold exactly production's history, unpruned by the clock. The rows left in `events` are inert. The
dashboard shows an unknown kind as raw JSON. `TICKET_NOTIFY_CLOCK=0` stops the clock without a code rollback.

**Dashboard:** text for the two kinds, like `offline_grace`'s (`dashboard/tickets-admin.js:146-151`, `dashboard/app.js:1985`),
and a filter option (`dashboard/index.html:244`).

## 6. Why production's scan cannot be affected

- **No shared await.** The clock's timer, queries, writes and deliveries are separate promise chains. `Notifier.tick`
  (`ts/notify.ts:451-454`) is not touched and never awaits them. `ts/notify.ts` is unchanged, so every await inside a scan is
  the one on `d0a3987`.
- **No shared connection.** The clock's queries use its own `connect(url, 1)` connection. It cannot hold one of production's
  10 pool connections and cannot be queued behind production's pool users.
- **No shared queue.** The clock's writes bypass `broker.queue` (§5.2), so a stalled or long write job cannot be held up by
  the clock and the clock cannot hold up a job.
- **No lock waits that matter.** The clock's queries take only ordinary read locks (`ACCESS SHARE`), and its `INSERT`s into
  `events` take row locks on new rows only. `lock_timeout` is 1 s and `statement_timeout` 2 s, so even a pathological wait ends
  inside those bounds and fails only the clock pass.
- **No shared retry state, cap window or log budget.** §5.6.
- **What is still shared, plainly:** the Postgres server's CPU and I/O (a few indexed queries every 30 s); the JavaScript event
  loop (microseconds of work per pass); the two Telegram reads and the Bot API limits per delivered clock alert (§5.9); and the
  `settings()` read per pass (one small query, 5 s bound, on the Telegram sql pool). None is awaited by a production scan, so
  none can delay one.

This is checked by a structural test (`ts/notify.ts` unchanged) and a timing-parity test (§7, cases 1 and 2).

## 7. Behaviour in every case, and the tests that prove it

All new tests go in `ts/notify-clock.test.ts`, with these fixtures (copied from `ts/notify.test.ts`, which is not edited):
`processes` (`:988`), `restartLoop` (`:1143`), `failingGrace` (`:1597-1607`), `capScenario` (`:1692-1709`), the undated import
inserted as at `:1678`. New helpers: a `ClockWatch` constructed with an injected clock, `deliver`, `settings` and a handle
to its own connection, so a test can **stall, fail or slow** each of its queries, writes and sends independently.

**The "clock off" arm** of every parity test never imports `ts/notify-clock.ts`. Case 1 proves this (the module is not in the
import graph and not loaded when `TICKET_NOTIFY_CLOCK=0`). So the baseline arm runs **no** clock code and equals `d0a3987`.

| # | Case | Expected behaviour | Test |
| --- | --- | --- | --- |
| 1 | The off arm and the structure | `git diff d0a3987 -- ts/notify.ts` is empty; `ts/notify.ts` has no reference to the clock; with `TICKET_NOTIFY_CLOCK=0`, `ts/notify-clock.ts` is not loaded (a loaded-modules check). | `g17: the notifier is unchanged and the off arm loads no clock code` |
| 2 | Timing parity (review point 1) | The same scripted scans (several workers, a pending alert, retries, a full cap) run three ways: no clock, a healthy clock, and a clock whose every query hangs and every send hangs. The production notices (key, scan time, text), summaries, `sentTimes`, and each scan's real wall duration (within noise, no scan longer than the no-clock arm's maximum plus a fixed tolerance) are identical in all three. | `g17: production scans are unaffected by a healthy, hung or slow clock` |
| 3 | A slow read | A clock query that takes longer than 2 s is cancelled by `statement_timeout` and the pass sends nothing. A hung connection fails the 5 s race. The next pass tries again. Production notices as in case 2. | `g17: a slow or hung clock read changes no production notice` |
| 4 | A slow send | A delivery that never returns fails the 30 s bound. The worker is backed off. Later passes still run (single-flight, 45 s deadline). Production's later scans and sends continue meanwhile. | `g17: a hung clock delivery never delays a production scan or send` |
| 5 | Retry saturation (review point 2) | Fill the notifier's retry map with 100 failing production notices, then fail 200 clock sends. The production retries are all present and are retried as on `d0a3987`. The clock's `backoff` never exceeds the number of eligible workers, and a `none` outcome changes no production counter. | `g17: clock failures never evict a production retry` |
| 6 | Log saturation (review point 3) | Seed `notify_log` with 9,999 production rows and run 500 clock attempts. `notify_log` row count and content are unchanged, `recentKeys` returns the same map, and `prune` deletes exactly what it would have. The `events` table gains only `offline_clock`/`offline_clock_sent` rows, capped at 1,000 by the clock's own pruning. | `g17: clock deliveries write nothing to notify_log; its own records are bounded` |
| 7 | Discovery on a fresh database (review point 4) | A database with only an imported undated ticket for `D` and no `offline_clock` rows: the first pass writes `D`'s clock. A worker with dated work, a pin, a release, usage or a reset is not discovered. | `g17: the first pass discovers a never-connected worker with no prior clock` |
| 8 | The brief's problem | An undated import for never-seen `D`, a restart every minute, every grace write failing: exactly one `offline_clock` row, and one clock alert on the first pass after clock + 5 min from a process other than the writer. No repeat in later restarts. Production's own notices equal the no-clock arm's (none, as on `d0a3987`). | `g17: restart loop with failing grace records reports a never-connected worker once` |
| 9 | Same process | The process that wrote the clock sends no clock alert; production alone alerts when it is due. | `g17: the writing process leaves the alert to production` |
| 10 | Production already alerted | An `offline:D:<t>` row with `ok` in `notify_log` (from an earlier process): the clock writes `offline_clock_sent {how:'covered'}` and sends nothing, and a later process also sends nothing even after `notify_log` is pruned. | `g17: a production alert already delivered covers the clock alert durably` |
| 11 | Production's alert was summarised away (the rev-2 cap scenario) | Both `capScenario` offsets: production's sends and summary text equal the no-clock arm's. In the case where production's alert is counted in the summary and never delivered, the clock alert is delivered (nothing in `notify_log`). | `g17: rev-2 cap scenarios: production unchanged, the clock alert delivered where production summarised` |
| 12 | A connect during the pass (review point 5a) | `D` connects (a) before the final re-check, (b) after it but before the send call. (a) no send; (b) the message goes out and is not repeated. In both, `D` is never alerted a second time. | `g17: a worker that connects during the pass is re-checked right before the send` |
| 13 | Multi-scan recovery (review point 5b) | `D` connects after the clock alert: across 10 passes and 2 restarts, no message of any kind is sent by the clock. With production's alert also delivered, exactly one back-online (production's). | `g17: the clock never sends a back-online, across passes and restarts` |
| 14 | Delivery failure and `none` | A failed send backs `D` off for 5 min and tries again, up to 6 times per process, and writes no sent record until one succeeds. `none` (no recipients) does the same and affects no counter. | `g17: failed and empty clock sends are retried within bounds` |
| 15 | Settings | Rule off, `error` severity off, threshold raised, or `settings()` failing: no clock alert. Turned back on: sent once. | `g17: the clock follows the offline rule and the error severity` |
| 16 | Own limits | 20 eligible workers: at most 3 per pass and 10 per hour. All 20 are eventually alerted and none is dropped or summarised. | `g17: the clock's own rate limits defer, never drop` |
| 17 | Rename after delivery (review point 5c) | Deliver the clock alert for `D`, stop the broker, run `rename-actor D E`, restart: the clock rows are under `E`, no alert is sent for `E`. A rename before delivery moves the clock and times the alert from the same `since`. | `ts/rename-actor.test.ts`: `renames offline_clock and offline_clock_sent`; `g17: a delivered clock alert stays delivered after a rename` |
| 18 | End of the undated work | The undated tickets finish, are cancelled or reassigned: `D` stops being a candidate, no alert, and the rows are pruned after 30 days. | `g17: the clock ends with the undated work` |
| 19 | Dashboard | The two kinds read as text. | `ts/dashboard-tickets-admin.test.ts` |
| 20 | Rollback | Run `d0a3987`'s `ts/notify.test.ts` and a startup of the old code over a database with clock rows and a populated `notify_log`: no error, identical `recentKeys`. | `g17: d0a3987 runs over a database written by the clock` (in the build's verification, not a unit test) |

All existing tests must pass unchanged, in particular `ts/notify.test.ts:1401`, `:1611-1687` and `:1689-1721`. The build
ticket must also run the new tests against `d0a3987`: the restart-loop test (case 8) must fail there.

## 8. Risks of missed or wrongly attributed events, compared with production

| Risk | Production (`d0a3987`) | With this design |
| --- | --- | --- |
| Missed offline alert for a never-connected worker in a restart loop | Missed whenever no grace record lands (§2.2) | Delivered once, once the clock lands, from the first observation. Still missed if every clock write fails for good, or every process dies before its first pass. No design could do better. |
| A production alert suppressed, delayed, evicted or summarised away | n/a | None by construction: no change to `ts/notify.ts`, no shared state, no shared await (§6). |
| Production's dedup history evicted | n/a | None. The clock writes nothing to `notify_log` (§5.6). |
| Age overstated or wrongly attributed | n/a | The clock is a lower bound: the real outage is at least as old as the clock (§2.3). Eligibility is limited to workers with no pin, release, usage or reset and undated work, which cannot reappear once it ends. A renamed worker keeps its clock (§5.8). |
| False "never connected" for a seen worker | n/a | Possible only if a worker was seen without any of the recorded traces (§5.3). The text then overstates "never connected" but the outage is still real. Production's `sighting` stays authoritative for its own alert. |
| Duplicate alerts | One per period | At most one clock alert plus production's own alert per outage (D-b), and one back-online (production's). |
| Messages beyond `max_per_minute` | Never | Up to 3 clock messages per 30 s pass and 10 per hour, outside the production cap and never charged to it (D-a). |
| A clock delivery lost to a crash | n/a | A crash between send and record causes a duplicate, not a loss (§5.6). |
| Scan blocked | The grace write is awaited (`ts/notify.ts:801`) | Unchanged. The clock is not awaited by any scan (§6). |
| Dated work after an assignment-query failure in the first scan | The grace record freezes the process start, so the alert is late. Pre-existing. | Unchanged and out of scope: the clock covers only undated work. Listed for the owner. |
| Shelved case (b) | Present | Unchanged (§10). |

## 9. Owner decisions for the review

- **D-a: the clock has its own cap and its own handled records, outside the production cap and handled-key path
  (recommended).** The owner's rule asked for the production path. Sharing it is what caused rev-2 and the three HIGH findings
  of g17-t3-rev-1, so the isolated design cannot use it. Decide whether this deviation is accepted.
- **D-b: keep production's later alert after a clock alert (recommended).** Suppressing it would suppress an alert that
  production delivers.
- **D-c: no migration.** The design needs none.
- **D-d: two additive edits to production files** (`ts/telegram.ts`, `ts/broker.ts`; §5.9). Without them, shelve the item.
- **D-e: no clock back-online** (§5.7).

## 10. Shelved case (b)

**Not covered. D3 keeps it shelved.** Case (b) and its related LOW concern workers **with** a sighting whose presence writes
overlap a reconnect and a second disconnect (`docs/design/g13-notifier-edges.md`). They need a change to `ts/core.ts`. This
design reads and changes none of that: it covers only workers that were never seen, and it reads neither `presenceSeq` nor
`last_seen`.

## 11. Recommendation, and the ticket split if built

**Recommendation: shelve it.** Keep this document as the ready design.

- **The isolation is achievable:** a separate watcher with its own loop, connection, bounds, retry store and records leaves
  `ts/notify.ts` unchanged and shares no awaited resource with production (§6).
- **The case is very rare.** It needs imported undated pending tickets (§2.3, only from the SQLite import), a worker that has
  never connected since, and a broker that restarts more often than every 5 minutes with no grace record landing. The import
  happened once, and after any worker's first connection the problem cannot occur for it.
- **The cost is not small for such a case:** a new component, a new event pair, a new Telegram send method, a dedicated
  database connection, extra duplicates (D-b) and two additive edits to production files (D-d), plus a rollback surface.
- **When to build instead:** if a real deployment has such a worker and a restart loop (or the owner wants the guarantee), build
  as below. If the owner forbids any edit to production files, shelve for good.

If built:

| Ticket | Paths | Tier | Worker kind |
| --- | --- | --- | --- |
| **T1:** `ClockWatch` (records, discovery, eligibility, pass, own limits and retry store, pruning) and its tests, cases 1-16 and 18 | `ts/notify-clock.ts`, `ts/notify-clock.test.ts` | M | Claude worker |
| **T2:** `sendNoticeUnlogged` and the `broker.ts` wiring behind `TICKET_NOTIFY_CLOCK`; tests that `sendNotice`, `recentKeys` and `prune` are unchanged and that no `notify_log` row is written | `ts/telegram.ts`, `ts/broker.ts`, `ts/telegram.test.ts` | S | Claude worker |
| **T3:** dashboard text and filter; rename-actor test (cases 17 and 19) | `dashboard/tickets-admin.js`, `dashboard/app.js`, `dashboard/index.html`, `ts/dashboard-tickets-admin.test.ts`, `ts/rename-actor.test.ts` | S | any |
| **T4:** integration, rollback check (case 20) and a runbook note | `deploy/` docs | S | any |

T1 and T2 can run in parallel (T2 only needs the method's signature). T3 and T4 follow. Each build ticket's review checks that
`git diff d0a3987 -- ts/notify.ts` stays empty.

## 12. Verification of this document

- The repository at `d0a3987` was read: `ts/notify.ts`, `ts/notify.test.ts`, `ts/db.ts`, `ts/core.ts`, `ts/migrate-sqlite.ts`,
  `ts/telegram.ts`, `ts/broker.ts`, `ts/rename-actor.ts` and the dashboard files cited, and the `54532a5` and `213d62f` diffs.
- The baseline `bun test ts/notify.test.ts` on `d0a3987` with the test database: 84 pass, 0 fail (from the first version of
  this task; the revision changed no code).
- No external sources were used.
- The proposed tests, the clock's queries and plans, and the clock alert's behaviour have **not** been built or run. Open
  points for the build: that no consumer needs the clock's rows on the event bus (§5.2), and that the queries' plans use the
  indexes named in §5.3.
