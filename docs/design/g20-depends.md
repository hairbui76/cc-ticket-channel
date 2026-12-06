# Goal 20: ticket dependencies (depends_on)

The coordinator can plan a whole goal in one Code Mode `execute`: each ticket names the tickets it
waits for, and the broker releases it when they are done. Built in `ts/core.ts` (assign_task,
`settleDependents`), `ts/leases.ts` (`relatedTickets`), migration 15 in `ts/db.ts`.

## Rules as built

- **assign_task `depends_on`**: optional, 1..20 unique ticket IDs, none the ticket itself (400).
  Each must already exist (404 `depends_on ticket <id> not found`). Tickets created earlier in the
  same execute count, as the batch is one transaction. Since dependencies must exist first, there
  are no cycles. `continue_of` may be combined with it. A retry of the same ID must send the same
  dependencies (else 409 "ID already belongs to a different assignment").
- **blocked**: if any dependency is not `done`, the new ticket has status `blocked`. A dependency
  that already ended `failed` or `cancelled` is refused (409 `depends_on ticket <id> is <status>`):
  nothing could ever release or cancel the new ticket, so the coordinator replans. It is not
  claimable (claim_task answers `claimed_now: false, status: "blocked"`), is not pushed to its worker
  and is not replayed on connect. queue_depth leaves it out, and list_workers counts it in
  `blocked_depth`. If every dependency is already done, the ticket is `queued` at once. Availability,
  quota and force checks at assign are unchanged.
- **Release**: the transaction that marks a ticket `done` (finish_task, acknowledged or not) moves to
  `queued` every blocked dependent whose dependencies are now all done. It records a
  `ticket_released` event (`{ticket, worker, after}`) and wakes the worker like a new assignment, in
  `created_at` order (then `seq`).
- **Failure**: when a ticket ends `failed` (finish_task, or a session reset or release failing its
  running tickets) or `cancelled` (cancel_task), its blocked dependents are cancelled transitively,
  in the same transaction. Each one gets a `ticket_cancelled` event with reason
  `dependency <id> <status>` (the root ticket), and its lease is released as `cancelled`. The
  coordinator gets ONE note message, `Dependency <id> <status>: cancelled X, Y`. It arrives through
  the existing note path, so channel.py needs no new event kind. Its `note` event carries
  `{dependency, status, cancelled}`.
- **Leases**: a blocked ticket holds its lease like a queued one. The lease check skips the leases
  of the ticket's transitive dependencies and transitive dependents (a dependent never runs beside
  them). Sibling tickets that share a dependency are not exempt from each other. Every other overlap
  rule stays, including 409 and force.
- **reassign_task / cancel_task** take blocked tickets as they take queued ones. A reassigned blocked
  ticket stays blocked, and its new worker hears of it on release. **message_ticket** on a blocked
  ticket is 409 (it needs a running ticket).
- **Visible**: list_tasks and get_task (and the dashboard's `/api/tickets`, `/api/tickets/:id`)
  show `status: "blocked"` and, for a ticket with dependencies, `depends_on: [{id, status}]` sorted
  by ID. A ticket without dependencies has no `depends_on` field, so its wire shape is unchanged. The
  dashboard shows a `blocked` pill and "waiting on X, Y" on the ticket row and detail. There is no
  creation UI.

## Concurrency

Broker writes run one at a time in the write queue. LEASE_LOCK guards against out-of-process writers
and a second broker: every transaction that can change several ticket rows takes it before its first
ticket row. finish_task now takes it before its status update, because it may release or cancel
dependents. assign_task reads dependency statuses under it. A release therefore happens exactly once,
even when two dependencies finish at once on two brokers (`ts/g20-depends.test.ts`). The cost is
that a worker's finish waits for a coordinator batch that holds the lock.

## Migration 15 and rollback

Migration 15 is additive. It adds `'blocked'` to the tickets status CHECK (the old CHECK is found by
its definition, as in migration 11) and a `ticket_dependencies(ticket_id, depends_on)` table (no
self-row, an index on depends_on).

The table has **no foreign keys**, as with `continue_of`. Tickets can be deleted out of band, and
tests run `TRUNCATE tickets`. assign_task checks that every dependency exists. A dependency whose
ticket was later deleted shows as `{id, status: "missing"}` in list_tasks and get_task. It never
counts as done, so it never releases anything. Every transaction that assigns or ends a ticket
(under LEASE_LOCK) cancels the blocked dependents of a missing dependency, as for a failed one:
reason `dependency <id> missing` and one note. Such a ticket is never left blocked once any ticket
work happens.

The production broker (65c3044) never reads the table. While no ticket is blocked it serves the
migrated schema unchanged (`deploy/staging/g20-rollback-check.sh`). **Blocked rows on rollback**: the
old broker lists them as `blocked`, never delivers them (its claim needs `queued`), never releases
them, and refuses cancel_task (409). They stay stuck. Before rolling back, cancel blocked tickets
with the new broker. Afterwards, run:

```sql
UPDATE tickets SET status='cancelled', acknowledged=true, finished_at=now(), acked_at=now() WHERE status='blocked';
UPDATE ticket_leases SET released_at=now(), released_by='operator', release_reason='cancelled'
  WHERE released_at IS NULL AND ticket_id IN (SELECT id FROM tickets WHERE status='cancelled');
```

Rolling forward again needs nothing: dependency rows stay, and later finishes release as usual. A
dependent whose dependency finished under the old broker stays blocked until it is cancelled.

## Known limits

- The notifier's offline-worker clock (`ts/notify.ts`) dates pending work from its `assigned` or
  `ticket_reassigned` event. A released ticket is therefore dated from its assignment, not its
  release. Blocked tickets are not counted while blocked.
