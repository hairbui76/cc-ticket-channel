# Goal 17 design 3: a restart-proof offline clock for a never-connected worker

Status: **design only, for one review. A later goal builds it.** Owner decision D1 = B: design first, and a migration only if
unavoidable. This design needs none.

All code references are to `d0a3987` (`github/wip/g16-final`, production). The dropped Goal 16 attempts are `54532a5` and
`213d62f` (`wip/g16-t2` history). The production behaviour they had to keep is pinned by `1369a3f`.

## 1. Summary

A never-connected worker that holds undated work takes the current broker process's start as the start of its offline
period. If nothing recorded that start, every broker restart moves it later, and in a restart loop the alert may never
fire. Both Goal 16 attempts moved the start of the production alert earlier. Any earlier start changes when that alert
comes due, so it can land while the notification cap is full. The alert is then marked handled, counted in the summary
and never delivered, where production would have delivered it after the cap cleared (review g16-t2-rev-2).

**Recommendation (option 3): leave the production alert exactly as it is and add a separate "clock alert".**

- **The clock is a durable record.** A new `offline_clock` event, `{actor, since}`, holds the earliest period start that
  any process observed for the worker. Each scan tries to write it until the write lands. Writing it is never tied to the
  startup grace or to the grace decision, and no scan waits for the write.
- **The clock alert has its own key**, `offline_clock:<worker>:<since>`. It runs through the handled-key path (handled,
  active, held, retries, cooldown, the delivery log) and the cap check: it is not sent while the last minute already holds
  `max_per_minute` sends. It is **never charged** to the cap. When the cap holds it back it is **not** marked handled and is
  **not** counted in the summary, so the next scan offers it again.
- **It is sent after the scan's other notices.** It goes out only if the production alert for the same period has not
  gone out.

Every production notice therefore keeps its timing, its key, its charge to the cap, its summary count and its
handled-key state. The only change is one extra notice: an earlier alert, plus at most one back-online notice, for one
outage of one worker. That notice cannot take a cap slot from any other notice. Shelved case (b) is **not** covered; it
concerns workers that have been seen (§9).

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
   `:707-710`). This is the latest `assigned` or `ticket_reassigned` event of each queued or running ticket, else the
   ticket's `created_at`.
4. **The process start**, `ts/notify.ts:764`:
   `this.assignedSince.get(worker.id) ?? new Date(Math.min(this.startedAt ?? now, now)).toISOString()`.
   Within one process, `unseenFloor` keeps this start from moving later (`:765-767`, `:735-740`).

The known-limit comment from `1369a3f` is at `ts/notify.ts:757-763`.

### 2.2 When the fallback is used and nothing establishes it

The process-start fallback is used for a never-seen, offline, non-stopped worker with pending work and no dated pending
work. It is also used, for one scan, when the assignment query fails (`:715-718`). Within the startup grace,
`graceAllowed` (`ts/notify.ts:786-812`) writes an `offline_grace` record `{since: <process start>, seen: false}`, and that
record establishes the start for every later process. The fallback therefore survives a restart only when that record
is never written:

- **The process crashes or restarts before its first scan's grace write.**
- **The grace write fails** (`:805-808`). This process then does not try again (`:797`, `this.graces`), and judges the
  period at once.
- **The rule is off, or the worker has no work, during the 90 s grace.** `graceAllowed` grants without recording
  (`:792`), and it is only called within the grace (`ts/notify.ts:636-637`), so no later scan of that process records the
  start. This case is not named in the brief, but it has the same effect.

In each of these cases the next process starts with `startedAt` as the start again. With the default 5-minute threshold,
a broker that restarts more often than every 5 minutes (plus one scan) never reports the worker.

### 2.3 Which work is undated

Undated work comes only from the SQLite import:

- `ts/migrate-sqlite.ts:30-31` inserts every ticket with `created_at` `NULL`. The import refuses a target that already
  holds tickets at the same positions, so it fills a new database.
- Every ticket the broker creates is dated. `assign_task` inserts with the column default `now()`
  (`ts/core.ts:1021-1023`, `ts/db.ts:22`) and writes an `assigned` event (`ts/core.ts:1037`).
- Reassignment writes `ticket_reassigned` (`ts/core.ts:1431-1435`), so it dates the ticket too.
- No path sets a ticket back to `queued` or `running`. The only status updates are the claim (`ts/core.ts:1081`), finish
  and cancel (`:1454`).

So the set of undated pending tickets is fixed when the import runs and can only get smaller. It belongs to workers that
have not connected to the PostgreSQL broker since then.

A worker is "never seen" only while no pin and no pin-reset sighting exists (`sighting`, `ts/notify.ts:686-689`). A
connection creates a pin, a pin reset keeps the old `last_seen_at` in its event (`ts/core.ts:1773-1780`), and a release
makes the worker `stopped`. After its first connection, a worker never counts as never-seen again.

The existing test `ts/notify.test.ts:1677-1687` pins today's fallback for undated imports.

## 3. Why the earlier attempts failed

| Attempt | What it did | Finding | Root cause |
| --- | --- | --- | --- |
| `54532a5` | Used the worker's **earliest** event as a floor under the process start (`SELECT actor, min(at) FROM events WHERE actor = ANY(...)`). Also bounded a reconnect start from scan times (`seqStartedAfter`). | **g16-t2-rev-1:** (1) the reconnect bound could be later than the real disconnect: a cached `/v1` request moves `presenceSeq` without refreshing `last_seen`, so an alert was missed. That behaviour is now pinned at `ts/notify.test.ts:1467`. (2) The events query has no `actor` index (`ts/db.ts:30-39` only indexes `(ticket_id, id)` and `(kind, id)`), so the aggregate scans the table inside the serialized scan and blocks every notice. | It inferred an outage start from data that does not measure it (scan times, presence sequence), and it ran an unbounded query inside the scan. |
| `213d62f` | Reverted the reconnect bound. Read the **latest own** event in the background under a 2 s `statement_timeout`, cached it, and retried after a backoff. Never gave the grace again once it was denied. | **g16-t2-rev-2:** the earlier start makes the **production key's** alert due earlier. If the cap is full at that moment, `offline()` has already added the key to `handled` (`ts/notify.ts:953-954`) and `send()` only counts it (`:1079-1091`). The key stays handled while the period lasts (`:522`), so the alert is summarised and never delivered. With production's later start, the alert would come due after the cap cleared and be delivered. Pinned at `ts/notify.test.ts:1689-1721`. | It changed the start, and with it the timing of the alert that production delivers. A shared cap that counts and forgets cannot absorb a timing change safely. |
| Goal 13 (b), shelved | n/a (`docs/design/g13-notifier-edges.md`) | A failed alert can be retried with the age of the previous outage after a reconnect and disconnect overlap a pending presence write: churn in the presence sequence. | It concerns workers that have been seen. See §9. |

Owner constraint: any fix must go through the notification cap and the handled-key path, and it must never suppress,
delay or summarise away an offline alert that production delivers.

The lesson from both reviews is that **changing the start of the production key cannot be made safe**. In a full minute,
whichever notice comes due first takes the last slot, so moving one alert earlier can cost either that alert (rev-2) or
another notice its slot. The recommendation therefore does not move the production key at all.

## 4. Options

### Option 1: a floor from the worker's own events (the Goal 16 approach, repaired)

Read `min` or `max(at)` of the worker's own events, made fast with a new index `events(actor, id)` (a migration), and
use it as an earlier start for the production key.

- **For:** no new record. It also covers a process that crashed before its first scan, if the worker ever produced an
  event.
- **Against:**
  - It needs a migration, which D1 allows only if unavoidable, and an index on the busiest table.
  - A never-connected imported worker usually has no own events, so the floor is rarely there.
  - Above all, it moves the production key earlier, so the rev-2 cap loss returns. The only way to fix that is to change
    how the cap treats offline keys, which changes production for every offline alert.
- **Verdict:** rejected.

### Option 2: make the production start durable (a retried `offline_grace`, a separate record that feeds `established`, or a migration that dates the imported tickets)

Write the period start until it lands, and use it as the production key's start. A variant uses a migration to backfill
`created_at` on undated tickets, so that `assignedSince` always has a date.

- **For:** a single alert, with the key and age a process would have had if its grace write had succeeded. The migration
  variant needs no notifier change at all.
- **Against:**
  - The production key's start still moves earlier in exactly the failure cases, which is the rev-2 problem.
  - A retried `offline_grace` would also change grace semantics: `priorGraces` denies a grace for that period in the next
    process, `ts/notify.ts:795`.
  - The backfill rewrites ticket data that the dashboard shows. It needs a migration, and the date it gives (the time of
    the migration) has no meaning.
- **Verdict:** rejected unless the owner accepts a change to how the cap handles offline keys for every alert. It cannot
  meet the "never summarise away" rule on its own.

### Option 3 (recommended): a durable clock record plus a separate, uncharged clock alert

Keep the production path unchanged. Add a durable clock, and a second alert that is timed by the clock and only adds
deliveries (§5).

- **For:**
  - Production notices keep their timing, keys, charges, summary counts and handled-key state, so there is no regression
    by construction.
  - No migration: the clock read uses the existing `events_kind (kind, id)` index.
  - The clock write is outside the grace logic and is retried every scan, so a failed write is healed by a later one.
  - Old code ignores the new event kind and the new key prefix, so a rollback is clean.
- **Against:**
  - More code paths in an already dense file: an `uncharged` flag in `send()` and a clock pass after the sends.
  - When a process lives past the production threshold, one outage can get two alerts: the early clock alert, then
    production's own alert. Suppressing production's alert would break the owner's rule, so this design keeps both (D-b).
  - The clock alert does not use up a cap slot, so a saturated minute can carry one message over the limit per affected
    worker and outage. There are few such workers: only never-connected workers holding imported work.

## 5. The recommended design in detail

The new names below are proposals for the build.

### 5.1 The clock record

- **Kind and content.** An `offline_clock` event: `actor` = the worker, `ticket_id` NULL,
  `data = {actor, since}` (`since` in ISO format, in database time like every period start).
  - `rename-actor` already renames `events.actor` (`ts/rename-actor.ts:8`) and `data.actor` for every kind
    (`ts/rename-actor.ts:45-48`). It needs no change, only a test.
- **When it is written.** A scan writes it for a worker when all of these hold:
  - the worker is not online, not stopped and has no sighting;
  - the `worker_offline` rule is on;
  - the worker holds undated pending work (§5.3);
  - this process knows no clock for the worker (none was read at init, and none was written by this process).

  The record's `since` is the start that production uses in that scan: `periodStart(...).since` when it is floating,
  otherwise the established start. It is never earlier than an observation.
- **How it is written.** One job on the broker's write queue, label `offline_clock`. It is **not awaited by the scan**: a
  write still in flight is flagged and not started again. On success, the in-memory clock is set to `since`. On failure,
  the error is logged and the next scan tries again.
  - The write is idempotent in effect, because a reader takes the minimum.
  - With this rule a stalled queue cannot hold up the serialized scan, unlike `graceAllowed`'s awaited write
    (`ts/notify.ts:801`).
- **How it is read.** One query, run at the first scan, in its own `try`:
  ```sql
  SELECT data->>'actor' AS actor, min(data->>'since') AS since
  FROM events WHERE kind = 'offline_clock' GROUP BY 1
  ```
  - It uses the existing `events_kind` index. The rows are few: one per affected worker, plus one per process whose
    write succeeded but whose acknowledgement was lost.
  - ISO strings of equal format sort like times. Rows that do not parse are ignored.
  - If the read fails, it is logged and retried at the next scan. Until it succeeds, the process neither writes clocks nor
    sends clock alerts. This fails open to production behaviour.
  - The read never runs in `init()`. An `init()` failure would block every notice (`ts/notify.ts:497`), so it must not
    gain a new failure mode.

  The clock of a worker is the minimum of what was read and what this process wrote.

### 5.2 What the clock guarantees and what it does not

`since` is a time at which some process observed the worker never-seen, offline and holding undated pending work. By
§2.3, that work has been pending, and the worker unseen, since before `since`. **The real outage is at least `now - since`
old, so the clock never overstates the age.** It can understate the age: the clock starts at the first process that
completed a scan and a write.

Nothing can do better without a migration that dates the work, and that date would mean nothing either (option 2). A
process that crashes before its first scan observes nothing. That process could not alert in any design.

### 5.3 Who is eligible for a clock alert

The clock alert is evaluated in `scanWorkers`. A worker W qualifies in a scan when all of these hold:

1. W is not online, not stopped and has no sighting. A sighting ends eligibility for good (§2.3).
2. The `worker_offline` rule is on, and W holds at least one **undated** pending ticket: queued or running, `created_at`
   NULL, and no `assigned` or `ticket_reassigned` event.
   - This comes from one query per scan, only for workers with a known clock and only while any clock is known. It uses
     `tickets_worker_pending` and `events_ticket`.
   - If it fails, nobody qualifies in that scan (fail-open).
   - Dated work held beside it does not matter. Production's start then comes from the dated assignment, which is later
     than the clock.
3. The presence state is `settled`. A never-seen worker has no presence writes, so this always holds; it is stated for
   completeness. The worker is also not `suppressed` by production's startup grace and not `reconnecting`, using the same
   values `offline()` gets (`ts/notify.ts:636-641`, `:930`, `:948`). The clock alert never fires earlier in a process's
   life than production would let a due alert fire.
4. `clock < production's since` for W in this scan (the value `offline()` stored in `offlineSince`), and
   `now - clock > rule.minutes`. This is `due(clock)` in the terms of `:894`.
5. Production's key for W's current period, `offline:W:<since>`, has **not been announced**:
   `announced` (`ts/notify.ts:854-856`) is false.

If production's alert already went out, no clock alert is needed.

### 5.4 The clock alert's path (cap, summary and handled keys)

- **Key and text.**
  - Key: `offline_clock:W:<clock>`. It is fixed across restarts, because the clock is durable.
  - Event: `worker_offline`. Severity: `error`. The event's rule and the severity toggles apply as for production
    (`ts/notify.ts:1064-1075`).
  - Text: `📴 W offline for at least N min (never connected; timed from the first broker start that saw it) with Q queued,
    R running`, plus the workers link.
  - The prefix is not `offline:`, so `offlineKey` (`ts/notify.ts:195-198`), `loggedOffline`, `offlineSent`, back-online
    detection and `established()` never see it. Production's state stays exactly as it is today. `TIMED_KEY`
    (`ts/notify.ts:165`) gains `offline_clock` and `online_clock`, so a retry is dropped once the condition ends.
- **Handled keys.** `scanWorkers` puts the key in `active` while W qualifies. It is added to `handled` when it is
  emitted. It is put in `held` while W still meets conditions 1 and 2 and the key has been announced. That includes
  within the startup grace, mirroring `ts/notify.ts:613` and `:945`.
  - "Announced" means a new in-memory `clockSent` set holds the key, or `lastSent` does. `clockSent` is seeded at init
    from `lastSent`, because `prune` drops `lastSent` entries after 60 minutes (`ts/notify.ts:1164-1166`).
  - `lastSent` is seeded from the 7-day delivery log (`ts/broker.ts:128`, `ts/telegram.ts:570-572`), and at init every
    seeded key is handled (`ts/notify.ts:467`). A delivered clock alert is therefore not repeated by later processes
    within 7 days. That is the same horizon production has for its own offline keys.
  - The generic pruning at `:522` then needs no change.
- **When it is sent.** In a **clock pass after the main send loop** (`ts/notify.ts:536`). `scanWorkers` only collects the
  candidates. Before each send, the clock pass checks condition 5 again, because production's alert for W may have gone
  out earlier in this scan, in which case the clock alert is skipped. A clock alert that is due for a retry is sent in
  this pass too, never in `dueRetries`' place at the front.
- **The cap.** The clock alert gets a flag, `uncharged`, in `send()`:
  - **Cap check:** it is not sent while `sentTimes` (the last minute) holds `max_per_minute` entries, the same check as
    `:1078-1079`.
  - **When the cap is full:** `handled.delete(key)` and return. It is **not** added to `suppressed`, does not raise
    `suppressedSeverity`, and does not start the summary timer. The next scan emits it again while it qualifies. It is
    held back, not summarised: it will be delivered.
  - **When it is sent:** **no `sentTimes` entry.** It never takes a slot, so it cannot cause another notice to be
    suppressed. `sentTimes` contains exactly what production's would.
  - **Other outcomes** are as for any notice. Cooldown: `:1076-1077`. `"sent"`: record it in `lastSent` and `clockSent`.
    `"none"`: unhandle it, so it is emitted again (`:1100-1105`). `"failed"`: schedule a retry (`:1106-1112`), and the
    retry is uncharged too.
- **The summary.** It does not change: `flushSummary` (`ts/notify.ts:1136-1144`) counts exactly the notices production
  counts.
- **Back-online.**
  - When W is first seen again (online, or a sighting later than the clock) and the clock alert was announced, the clock
    pass sends `online_clock:W:<clock>` ("🔌 W back online") once, uncharged and cap-checked. This happens only if
    production sends no back-online for W's period in this scan (`ts/notify.ts:916-927`).
  - After a restart, "announced" comes from `lastSent`/`clockSent`. `online_clock:W:<clock>` in `lastSent` means it
    already went out. If the cap holds it back, it is offered again in the next scan while W stays seen. There is no
    deadline: W never counts as never-seen again.

### 5.5 Why this cannot suppress, delay or summarise away a production alert

Production's state is the sets `handled`/`active`/`held`, `offlineSince`, `offlineSent`, `loggedOffline`, `graces`,
`retries` for its keys, and `sentTimes`/`suppressed`.

- The clock code writes none of it, except `sentTimes`, which an uncharged notice never touches. It also adds its own
  `handled` keys, which do not overlap with production's.
- The new delivery log rows use different keys, and production reads only the `offline:` and `online:` keys it parses.

So every production decision (when a key comes due, whether the cap admits it, what the summary counts, what is
retried, and what the next process establishes) is the same as on `d0a3987`. The clock adds deliveries; it never
removes or moves one.

One exception is shared by any notice: the clock pass awaits Telegram, which adds time to a scan. The scan's `now` is
read once (`:501`), so no rule's timing changes. Telegram's own request bounds limit the extra time, as for any
production notice.

For W's own alert, the clock alert comes due no later than production's (`clock < since`). Production's alert is still
delivered whenever production would deliver it. The operator therefore hears about W no later than with production and,
in the restart-loop case, at all.

### 5.6 Migration, rollback and the dashboard

- **No migration.** The clock lives in `events` and the key in `notify_log`. The clock read uses an existing index.
- **Rollback to `d0a3987`.** Old code ignores:
  - `offline_clock` events. The `offline_grace` query filters by kind (`ts/notify.ts:479-481`).
  - `offline_clock:` and `online_clock:` keys in the log. They become handled keys that never match a production key.

  The dashboard history shows an unknown kind as raw JSON.
- **The dashboard** gets a text for `offline_clock`, like `offline_grace`'s (`dashboard/tickets-admin.js:146-151`,
  `dashboard/app.js:1985`), and a filter option (`dashboard/index.html:244`).

## 6. Behaviour in every case the reviews raised, and the tests that prove it

All of these tests go in `ts/notify.test.ts` and use the existing fixtures:

- `processes` (`:988`), `restartLoop` (`:1143`), `failingGrace` (`:1597-1607`) and `capScenario` (`:1692-1709`);
- an undated import inserted as at `:1678`;
- a new `failingClock` hook that fails the `offline_clock` queue label, and a `clockReadFails` wrapper in the style of
  `historySql` (`:1736-1747`).

**Differential check.** Every test marked **[diff]** runs its script twice:

- once with the clock disabled: no `offline_clock` rows, and the clock read made to fail;
- once with the clock enabled.

It asserts that the notices other than `offline_clock`/`online_clock` (key, scan time and text), the summary texts and
the `offline_grace` rows are identical in both runs. This is the executable form of §5.5.

| # | Case | Expected behaviour | Test |
| --- | --- | --- | --- |
| 1 | The brief's problem: an undated import for never-seen D, a restart every minute, scans every 30 s, every grace write failing | The clock is written in the first process, at P1. Exactly one `offline_clock:D:<P1>` alert, on the first scan after P1 + 5 min outside the reconnect window. No production `offline:` key, because each process's own start never gets 5 min old. No repeat in later restarts. | `g17: restart loop with failing grace records reports a never-connected worker once from the first observation` **[diff]** |
| 2 | A crash before the first scan | The processes that never scanned leave nothing. The clock is the start of the first process that completed a scan and a write, and one alert follows from it. | `g17: processes that never scan leave no clock; the first observing process starts it` |
| 3 | The clock write fails in some processes, then lands | Production behaviour until a write lands; afterwards as in case 1 from that write's `since`. If it never lands, exactly production's notices (the `:1677` expectations). | `g17: failing clock writes fall back to production; a later landed write starts the clock` **[diff]** |
| 4 | The clock read fails | No clock alert and no clock write until a read succeeds. Production notices are unchanged. | `g17: a failing clock read is retried and changes nothing meanwhile` **[diff]** |
| 5 | rev-2: the clock alert is due while the cap is full | It is not sent, not counted in the summary and not handled. It is sent at the first scan with room, uncharged. Production's sends and summary are exactly the two pinned g16c outcomes (`:1711-1721`): production delivers after the cap clears in one, and summarises in the other. In the second outcome the clock alert is still delivered. | `g17: rev-2 cap scenarios: production's outcomes unchanged, the clock alert held back and then delivered` **[diff]** (both `capScenario` offsets) |
| 6 | A saturated cap with other offline alerts in the same minute (worker E seen, alert due beside D's clock alert) | E's alert and every other notice get the same cap decision as without the clock. The clock alert takes no slot. | `g17: the clock alert never takes a cap slot from another notice` **[diff]** |
| 7 | rev-1(2): query cost | The clock read uses `events_kind`: `EXPLAIN` shows no seq scan on events, on a table seeded with 50k rows of other kinds. The scan never waits for the clock write: with the write queue stalled, scans keep running and production notices still go out. | `g17: the clock read is an index scan on events_kind`; `g17: a stalled write queue does not stall scans` |
| 8 | rev-1(1): starts from scan times or `presenceSeq` | Not used. A worker with a sighting never qualifies, so the pinned test `:1467` stays as it is. | the existing test, unchanged; `g17: a seen worker never gets a clock alert or record` |
| 9 | The startup grace and the reconnect window | No clock alert while production's grace suppresses D or D is `reconnecting`. If D connects within the window, there is no alert and no back-online. | `g17: no clock alert within the grace or the reconnect window` **[diff]** |
| 10 | Production's alert goes out first, or in the same scan | No clock alert (condition 5, checked again in the clock pass). | `g17: production's alert in the same scan pre-empts the clock alert` **[diff]** |
| 11 | Clock alert first, and the process lives past production's threshold | Production's alert is still delivered: the accepted duplicate (D-b). Back-online: production's only, not the clock's as well. | `g17: production's later alert is still delivered after a clock alert; one back-online` **[diff]** |
| 12 | Back-online after only the clock alert, including across a restart and while the cap is full | One `online_clock:D:<clock>`, uncharged, offered again until delivered, never repeated after it went out (`lastSent`). | `g17: back-online for a clock alert, once, across a restart` |
| 13 | The undated work ends (finished, cancelled, or reassigned, which dates it) | D stops qualifying. A pending retry is dropped (`TIMED_KEY`), and there is no further clock alert. | `g17: the clock ends with the undated work` |
| 14 | An established later start (grace record at P2 after the clock at P1) | The clock alert is due from P1. Production keeps P2. | `g17: a later grace-established start still gets the earlier clock alert` **[diff]** |
| 15 | Rule off, severity off, no recipients, delivery failed | The same as production for each case. A failed clock alert retries uncharged until its give-up time, and only while it qualifies. | `g17: clock alert under rule/severity toggles and delivery outcomes` |
| 16 | `rename-actor` | The `offline_clock` actor and `data.actor` are renamed, and the clock follows the new name. | `ts/rename-actor.test.ts`: `renames offline_clock records` |
| 17 | Dashboard history | The `offline_clock` event reads as text: `<actor>: offline clock started at <time>`. | `ts/dashboard-tickets-admin.test.ts` |

All existing tests in `ts/notify.test.ts` must pass unchanged, in particular `:1401`, `:1611-1687` and `:1689-1721`. The
build ticket must also run the new tests against `d0a3987`'s `notify.ts`: the restart-loop tests (1, 2) must fail there,
and the **[diff]** baselines must equal `d0a3987`'s output.

## 7. Risks of missed or wrongly attributed events, compared with production

| Risk | Production (`d0a3987`) | With this design |
| --- | --- | --- |
| Missed offline alert for a never-connected worker in a restart loop | Missed whenever no grace record lands (§2.2) | Delivered once the clock lands. Still missed if every clock write fails forever, or if every process dies before its first scan. In both cases no durable record exists, so nothing could do better. |
| A production alert suppressed, delayed or summarised away | n/a | None. The clock code only adds deliveries and never charges the cap (§5.5, cases 5 and 6). |
| Age overstated, or the alert attributed to the wrong outage | n/a | The clock is a lower bound (§5.2). Eligibility is limited to never-seen workers with imported undated work, which cannot come back once it ends (§2.3). A stale record can therefore never apply to a later outage. A renamed worker keeps its clock, and a new worker taking the old name has no undated work. |
| Duplicate alerts | One per period, plus production's own restart cases | At most one clock alert plus production's own alert per outage (case 11), and one back-online. |
| Messages beyond `max_per_minute` | Never | Up to one clock alert or clock back-online per affected worker and outage, only in a minute that already has room at the check. It is never sent while the cap is full, but it does not count toward the limit (D-a). |
| Scan blocked | The grace write is awaited (`:801`) | Unchanged. The clock write is not awaited, and its read is indexed and failure-isolated. |
| Wrong start for dated work after an assignment-query failure in the first scan | The grace record freezes the process start, which is later than the assignment, so the alert is delayed. Pre-existing. | Unchanged, and outside this scope: the clock covers only undated work. Listed for the owner. |
| Shelved case (b) | Present | Unchanged (§9) |

## 8. Owner decisions for the review

- **D-a: the clock alert is cap-checked but uncharged (recommended).** The alternative is to charge it like any notice.
  That reads "through the cap" more literally, but it moves a slot earlier, and a saturated minute can then summarise
  away another notice that production delivers. That breaks the owner's rule, so charging is not recommended.
- **D-b: keep production's later alert after a clock alert (recommended).** The alternative is to suppress it. That
  avoids the duplicate, but suppresses an alert that production delivers.
- **D-c: no migration.** Option 3 needs none. Option 1 would need one (an index), and option 2's backfill would too.

## 9. Shelved case (b)

**Not covered. D3 keeps it shelved.** Case (b) and its related LOW concern workers **with** a sighting whose presence
writes overlap a reconnect and a second disconnect (`docs/design/g13-notifier-edges.md`). They need a change to
`ts/core.ts`. This design touches only never-seen workers with undated work, and it reads neither `presenceSeq` nor
`last_seen` for them. The existing tests for those paths stay as they are.

## 10. Ticket split and tiers for the build

| Ticket | Paths | Tier | Worker kind |
| --- | --- | --- | --- |
| **T1:** clock record (write, read), eligibility query, clock alert, uncharged `send()` path, clock pass, clock back-online; tests 1-15 with the [diff] harness | `ts/notify.ts`, `ts/notify.test.ts` | M | Claude worker (built the Goal 16 notifier attempts and the g16c pins) |
| **T2:** dashboard text and filter for `offline_clock`; rename-actor test | `dashboard/tickets-admin.js`, `dashboard/app.js`, `dashboard/index.html`, `ts/dashboard-tickets-admin.test.ts`, `ts/rename-actor.test.ts` | S | any |
| **T3:** integration and runbook note (no migration; rollback as in §5.6; how to read an `offline_clock` alert) | `deploy/` docs | S | any |

T1 lands first. T2 and T3 can run in parallel after it. T1's review should rerun the [diff] tests against `d0a3987`'s
`notify.ts`.

## 11. Verification of this document

- The repository at `d0a3987` was read: `ts/notify.ts`, `ts/notify.test.ts`, `ts/db.ts`, `ts/core.ts`,
  `ts/migrate-sqlite.ts`, `ts/telegram.ts`, `ts/broker.ts`, `ts/rename-actor.ts` and the dashboard files cited. So were
  the `54532a5` and `213d62f` diffs.
- The baseline `bun test ts/notify.test.ts` on `d0a3987` with the test database: 84 pass, 0 fail.
- No external sources were used.
- The proposed tests, the clock read's plan and the clock alert's behaviour have **not** been built or run.
