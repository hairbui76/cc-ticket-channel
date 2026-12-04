# Goal 13 design 3 — offline notifier edges

Status: **(a) built; (b) and the related LOW overlap shelved.**
- **(a) built** in `ts/notify.ts` (`wip/g13-notify-1`) as option 2 describes it: a never-seen worker's start is the oldest current
  assignment to it (the latest `assigned` or `ticket_reassigned` event of each queued or running ticket, `created_at` as the legacy
  fallback, the process start when neither is dated). Two additions came with the build: a 30-second reconnect window after each
  broker process's start in which a never-seen worker gets no notice (`RECONNECT_WINDOW_MS`), with one follow-up scan when the
  window alone held a due notice back; and a floor, so queue churn never moves a floating start later while the work stays pending.
- **(b) and the LOW overlap are shelved to the backlog.** They need a core change (`ts/core.ts`: the watcher's disconnect time and
  `presenceSeq` captured before the write) and a retry rule bound to the presence generation. The window is narrow: a reconnect and a
  second disconnect while the first disconnect's write is still pending, then a failed alert. The effect is a notice with the earlier
  outage's age, not a missed one, and the worker is offline at delivery. The cost and review risk in the broker's most concurrent
  code outweigh that. Reopen it if a notice with a wrong age is seen in production.

Code references are to `beccc29` (`github/wip/g12-docs`), which includes the Goal 11 round-two fix `fc1206b`.

## Problem

**(a) A never-seen worker can stay unreported through one-minute restarts.** `periodStart` uses the last sighting, then the start from a previously logged notice or an earlier grace for a never-seen worker. With none of those, it uses the current broker start. A failed `offline_grace` insert correctly denies the 90-second grace, but the five-minute age still starts at zero in every process. The worker has queued work and the scans run, yet none sees an old enough outage. The existing insert-failure test establishes a durable sighting with a heartbeat, so it never exercises this fallback. See `ts/notify.ts:52–57,171–179,426–448,618–678,747–754` and `ts/notify.test.ts:1378–1399`.

**(b) A failed alert can retry with the previous outage’s age.** A reconnect and another disconnect can occur between scans while an earlier disconnect write is still pending. The broker changes the live socket immediately and increments `presenceSeq` when it queues the writes. The database and `last_seen` can still describe the earlier outage. While waiting, the notifier can mark the old key active from its stored start and the current rule, work count and threshold. Past the wait bound, it still needs a later visible sighting to replace that start. An active key lets the retry send its original text. The worker is offline at delivery, but the age belongs to the earlier outage. See `ts/core.ts:1991–2045,2092–2107,2189–2193` and `ts/notify.ts:560–592,747–805,939–978`.

**Related LOW.** The same overlap can give a *new* alert an old start even without a failed send. The wait budget measures the age of the whole pending chain, and an older write can land before the later connect and disconnect writes. A higher sequence signals newer activity but cannot identify which transition produced the visible timestamp. The existing reconnect-between-scans test clears the earlier chain first. See `ts/core.ts:2008–2045,2048–2087` and `ts/notify.test.ts:1401–1482`.

The broker seeds recent successful keys and hands notices to Telegram (`ts/broker.ts:110–124`). Telegram retries individual requests and logs outcomes (`ts/telegram.ts:92–139,530–572`). The failed-notice retry discussed here is the notifier’s in-memory retry after delivery fails for every recipient or throws (`ts/notify.ts:953–978,993–1007`).

## Options and recommendation

1. **Persist a separate never-seen start.** Set it with the first work assignment in the ticket transaction. This gives a fixed start through queue churn and grace failures. It adds a migration, lifecycle rules for reassignment and first presence, and a backfill policy for existing work. A new notifier-side write alone could fail alongside the grace insert.
2. **Read the existing assignment history. Recommended for (a).** For a worker with no recorded sighting or established period, use the oldest current pending ticket’s assignment time *to that worker*. Take the latest `assigned` or `ticket_reassigned` event for each pending ticket, then the minimum across those assigned to the worker. The ticket and its event commit together. There is no `queued_at` column, and reassignment changes the worker without changing `created_at`. Use valid `created_at` as a legacy fallback only when assignment history is absent. A legacy import can have neither timestamp. In that case keep the process-start fallback and acknowledge that the restart guarantee requires dated work. Limit the history lookup to pending tickets and keep the existing queued/running eligibility. See `ts/db.ts:14–39`, `ts/core.ts:859–879,1219–1226` and `ts/migrate-sqlite.ts:26–32`.
3. **Bind retry eligibility to presence and record the disconnect independently of its write. Recommended for (b) and the overlapping-write LOW case.** Capture the actor’s `presenceSeq` when evaluating the notice and carry it into the retry on failure. If the sequence moves during an asynchronous presence read, evaluate a fresh snapshot. Recheck the sequence just before delivery so an intervening scan await cannot send the stale payload. An unchanged generation can still retry when its existing eligibility holds. Sequence changes from pins and heartbeats require revalidation too. Use a real socket transition to confirm a reconnect in the overlap case. A sequence-only guard would discard the queued retry but leave the ordinary scan free to send a fresh alert with the old age. Waiting for writes to settle could hide the new outage indefinitely.

For (a), preserve any established period, including one recovered from a successful send or a recorded never-seen grace. Use the assignment fallback consistently for grace and alert evaluation. Avoid freezing a process-start value for an unseen worker before it has work. Queue churn can change the candidate anchor across restarts before any grace or successful send records it. The guaranteed case is a continuously pending, dated assignment. Once a worker has a sighting, use the presence clock again.

For (b), capture the latest live watcher disconnect with monotonic time and its sequence before enqueueing the write. Use that observation when an overlapping reconnect/disconnect is known and persisted presence can still describe the previous generation. Convert elapsed monotonic time against the scan’s database clock (`ts/notify.ts:372–376`), and keep the chosen start stable for that in-process outage. This gives the new outage its own threshold even if the earlier chain stays stuck. Older writes landing or clearing must neither roll back the new start nor generate a recovery. Send back-online only if the old offline alert was delivered and a real recovery was observed. Keep the ISO-time delivery keys and existing Telegram and restart handling. Loss of an unpersisted watcher edge across process death is outside this fix.

## Proposed tickets

| Ticket | Paths | Tier | Worker kind |
| --- | --- | --- | --- |
| (a) Restart-safe start for never-seen workers with pending work | `ts/notify.ts`, `ts/notify.test.ts` | M | Claude worker with PostgreSQL experience |
| (b) Reject stale offline retries and time the new watcher outage (includes the LOW overlap) | `ts/core.ts`, `ts/core.test.ts`, `ts/notify.ts`, `ts/notify.test.ts` | M | Codex worker with broker concurrency experience |

Land (a) first to reduce overlap in the notifier and test files.

## Test plan and verification

- **(a)** Force-assign a dated ticket to a worker with no pin or sighting. Reject every `offline_grace` insert and recreate the broker and notifier each minute over the same database, with scans every 30 seconds. Keep delivery available. Expect no alert through the exact five-minute boundary and one on the first later scan, with the assignment-based key. Keep restarting and expect no duplicate. Cover a newly marked reassignment of an old ticket, oldest ticket removal, an undated import, no work, and normal first grace and reconnect behavior. Reuse the restart harness and failure injection in `ts/notify.test.ts:970–985,1119–1131,1378–1399`.
- **(b) and LOW.** Gate an earlier disconnect and invoke actual broker open/close callbacks for a second outage between scans, without waiting for the gated writes. Fail the old alert, restore delivery, and make its retry due while the old write is pending. Cover scans both before and after the pending bound, and an old write committing without clearing the chain. Expect zero further delivery attempts with the old key, then exactly one alert with the second disconnect’s age after its own threshold, including when the gate never opens during evaluation. Repeat with an old alert that succeeded and with no old alert. Check one recovery only for the successful old alert, no false recovery from an unchanged-sequence late commit, and no duplicate once writes settle. Keep same-outage retry, empty-queue, raised-threshold, and disablement cases. Use `ts/notify.test.ts:838–869,1323–1367,1401–1513` and `ts/core.test.ts:824–880,1023–1074` as fixtures.

Baseline verified on the configured test database with `bun test ts/notify.test.ts` using the existing checkout’s dependencies. All 66 passed. The proposed regressions, assignment-history query cost and production behavior were not verified. Broker, core and Telegram tests were read as references.
