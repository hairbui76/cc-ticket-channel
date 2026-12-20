# File leases

A ticket can declare the repository paths it will edit. While that ticket's lease is active, the broker refuses to give overlapping paths to another worker. This stops two workers from editing the same files in parallel and then conflicting when their work is merged. The broker enforces it; the coordinator only has to declare paths and follow the policy below.

A lease is **active** while its ticket is queued, running, or done/failed and not yet acknowledged. It ends when the coordinator acknowledges the result (`ack_result`, reason `acked`), releases it explicitly (`release_lease`, or the dashboard; reason `released`) or cancels the queued ticket (`cancel_task`, reason `cancelled`). Tickets without paths have no lease and never conflict.

## Coordinator policy

1. **Declare paths** with every `assign_task` that edits files.
2. **Follow-ups go to the holder.** An overlapping ticket may go to the worker that holds the lease when that worker is available and has at most 1 ticket waiting (see `list_workers` `leases` and `queue_depth`, or the 409's `suggestion`).
3. **Otherwise split** the work by files, or use wip branches plus a merge ticket.
4. **Force only on the operator's explicit instruction.** `force: true` assigns despite the conflict and writes the audit event `lease_forced`.
5. **Release after merging.** Once a ticket's work is merged, call `release_lease` so its paths are free before the ticket is acknowledged.

## Several coordinators (migration 20, plugin 0.21.0)

Leases apply across every coordinator: the worker pool is shared, and so are the files.
- **Repository.** `assign_task` takes an optional `repo`. The broker normalizes it: a git URL
  (`git@github.com:o/n.git`, `https://github.com/o/n`, `github-ssh:o/n.git`) and `o/n` all become
  `o/n`, lower-cased, `.git` stripped; anything else is kept as a lower-cased bare name. Two leases
  conflict when they have the same repo **and** overlapping globs. A lease without a repo (an older
  ticket, or a caller that sent none) conflicts with every repo, as before. Send `repo` so leases
  in different repositories never block each other.
- **Follow-up to the holder** (rule 2) applies only when the caller owns the leased ticket. Another
  coordinator assigning overlapping paths to the holder gets the plain 409.
- **`force`** overrides a conflict with the caller's **own** tickets only. A conflict with another
  coordinator's lease is always 409, `force` or not; only an admin's `force` (the dashboard)
  overrides it. `force` still overrides worker unavailability and quota as before.
- **What a coordinator sees.** The 409 and `list_workers` name the holding worker, the repo, the
  overlapping globs and the other owner's label, never the other ticket's ID or body.

## Paths and matching

`paths` is a list of 1..50 repo-relative globs. Each glob is 1..200 printable characters.

**Syntax.** `/` separates segments.

| Glob | Matches |
| --- | --- |
| a literal segment | itself |
| `*` | any run of characters within one segment |
| `?` | exactly one character within one segment |
| `**` | any number of whole segments, zero included; it must be a whole segment |

**Normalization.**
- `./` segments collapse: `./ts/./core.ts` becomes `ts/core.ts`.
- A trailing `/` means the whole folder: `dashboard/` becomes `dashboard/**`, and `./` alone becomes `**`.
- Repeated `**` segments collapse into one.
- Duplicates in one list are dropped.
- The stored and returned paths are the normalized ones.

**Refused (400 `Invalid paths[i]: <why>`):**
- a leading `/`;
- `..` segments;
- backslashes;
- empty segments (`a//b`);
- `**` mixed with other characters in a segment (`a**`);
- `[ ] { }`: they are not supported, and are refused rather than taken literally, since that could hide an overlap;
- control or format characters;
- more than 200 characters, checked before and after normalizing. So `normalize(normalize(x)) == normalize(x)`: for example, 198 characters plus `/` would become 201 characters with `/**`, and is refused.

**Matching** is case-sensitive, a deliberate choice: the repositories live on Linux, where `README.md` and `readme.md` are different files.

**Overlap** is conservative: two globs overlap when some path could match both, and anything unsure counts as an overlap. The check is exact for this syntax: a segment-wise search where `**` absorbs zero or more segments, and per segment `*` and `?` are matched against each other. A fuzz test against a brute-force oracle found no false negatives. Examples:
- `ts/*.ts` and `ts/testing/x.ts`: no overlap;
- `dashboard/**` and `dashboard/app.js`: overlap;
- `dashboard/**` and `dashboard`: overlap (`**` matches zero segments);
- `**/x.ts` and `x.ts`: overlap;
- `ts/co?.ts` and `ts/core.ts`: no overlap.

## API

**`assign_task` `{id, worker, body, force?, paths?}`** (coordinator tool, `/v1`, Code Mode, `/mcp`, and the dashboard's `POST /api/tickets`).
- **Lock:** assignments with paths are checked one at a time, under a database advisory lock.
- **Follow-up:** the holder itself may take overlapping paths.
- **Forced:** `force: true` succeeds and writes `lease_forced` `{ticket, worker, conflicts}`.
- **Event:** the `assigned` event's data gains `paths`.
- **Retries:** a retry of the same `id`, worker and body keeps the lease. Sent again with paths, it refreshes them and is checked like a new assignment (audited when forced). A retry of an acknowledged ticket gets no check and no lease.
- **Conflict:** an overlap with another worker's active lease is refused:

```json
HTTP 409
{"error": "paths leased by B (t-12)",
 "conflicts": [{"actor": "B", "ticket": "t-12", "paths": ["ts/**"], "status": "running"}],
 "suggestion": "assign to B as a follow-up (it has 1 waiting)"}
```

- **`error`** names the first (oldest) conflicting ticket.
- **`suggestion`:**
  - `assign to <actor> as a follow-up (it has <n> waiting)` when every conflict belongs to one actor that is available and has at most 1 queued ticket;
  - otherwise `split the ticket by files, or use a wip branch and a merge ticket`.
- **Code Mode:** an uncaught 409 rolls back the whole batch and has the same body. A script may catch it (`try`/`catch` around `ticket.call`): the error carries `status` 409 and the `message`, only that call is undone, and the script does not see the `conflicts` list.
- **`/mcp`:** the tool error's text is the message, a newline, then this JSON.
- **Plugin (`channel.py`):** in a direct tool and in Code Mode's `execute`, the error text is `Broker 409: <error>`, a newline, then `{"conflicts": [...], "suggestion": "..."}`. Any other broker error stays `Broker <status>: <error>`.

**Ticket fields.** Every ticket row has `paths: string[] | null`: `get_task` for the coordinator and the worker, `list_tasks`, and the dashboard list and detail. The dashboard detail (`GET /api/tickets/:id`) also has `lease`:

```json
{"active": true, "paths": ["ts/**"], "created_at": "...", "released_at": null, "released_by": null, "reason": null}
```

`lease` is null for a ticket without paths. `reason` is `acked`, `released` or null. `released_by` is the coordinator's ID or `operator`.

**`release_lease {id}`** (coordinator only):
- **Answers:** `{id, released, lease}`. `released` is false when nothing was active; `lease` is null without paths.
- **Errors:** 403 for the ticket's own worker, 404 for other workers and unknown tickets.
- **Event:** `lease_released` `{ticket, worker, reason: "released"}`, written only when it released.

**`POST /api/tickets/:id/release-lease`** (dashboard session plus `X-Ticket-Dashboard: 1`; no body). The same as `release_lease`, with `released_by: "operator"`. 404 for an unknown ticket.

**`reassign_task {id, worker, force?}`** (coordinator only; the dashboard's `POST /api/tickets/:id/reassign` `{worker, force?}` as `operator`). Moves a **queued** ticket to another worker; running and finished tickets are refused with 409.
- **Availability:** the new worker must be available, as for a new assignment; `force: true` overrides it (audited as `assign_forced`).
- **Lease check:** the ticket's active lease (if any) is checked against **every other active lease except the new worker's own**. That includes the old holder's other leases: moving a ticket away from B conflicts with B's other tickets on the same paths, since B and the new worker would then edit them in parallel. `force: true` overrides it (audited as `lease_forced`).
- **The lease moves:** the ticket's active lease changes holder to the new worker; its paths and `created_at` stay.
- **Event:** `ticket_reassigned {ticket, from, to, forced}`. The new worker gets the assignment like a new one; the old one no longer sees the ticket.

**`cancel_task {id, reason}`** (coordinator only; the dashboard's `POST /api/tickets/:id/cancel` `{reason}` as `operator`). Ends a **queued** ticket as `cancelled` (reason: 1..500 characters).
- `cancelled` is terminal, counts as acknowledged and has no result: no `finished` event and nothing for the coordinator to acknowledge.
- Its active lease ends with reason `cancelled` (a `lease_released` event), so its paths are free at once.
- **A cancelled ticket's ID can never be reused.** `assign_task` with the same ID, worker and body answers with the cancelled ticket (a retry); with another worker or body it is refused with 409 "ID already belongs to a different assignment". Assign new work under a new ID.
- **Event:** `ticket_cancelled {ticket, worker, reason, by}`.

**`list_workers`.** Per worker:
- `leases: [{ticket, paths, status}]`: active leases, oldest first;
- `queue_depth`: the number of queued tickets.

**`GET /api/overview`.** Its `workers[]` carry the same `leases` and `queue_depth`. The SSE `presence` worker does not, so refetch the overview after lease events.

**`GET /api/leases`** (dashboard session) returns `{leases: [{ticket, actor, paths, status, created_at}]}`: every active lease, oldest ticket first.

**Events** (in `GET /api/events`, filterable by `kind`, and in the ticket detail):
- `lease_forced` `{ticket, worker, conflicts}`;
- `lease_released` `{ticket, worker, reason}`.

The event's actor is the coordinator's ID, or `operator` from the dashboard. An acknowledgement releases a lease without a `lease_released` event: the `acked` event marks it.

## Storage, rollback and rename

**Migration 10** creates `ticket_leases`:

| Column | Meaning |
| --- | --- |
| `ticket_id` | primary key, referencing `tickets` |
| `actor` | the lease holder |
| `paths` | `text[]`, 1..50 entries |
| `created_at` | when the lease was created |
| `released_at`, `released_by` | when it ended, and by whom |
| `release_reason` | `acked`, `released` or (migration 11) `cancelled`; set exactly when `released_at` is |

The partial index `ticket_leases_active` on `(actor)` covers the rows where `released_at IS NULL`.

**Rollback.** Older broker code ignores the table: it can stay. Rolled-back code accepts assignments without checking leases. When the new code returns, leases of tickets acknowledged in between are inactive (their tickets are acknowledged), and any others are honoured again.

**Migration 11** (Goal 10) adds the ticket status `cancelled` and the release reason `cancelled` (it replaces the two CHECK constraints). Stop the broker before it runs; with a single broker a normal restart does that (see the [runbook](../deploy/systemd/README.md#goal-10-deploy-order-reassign-cancel-worker-state)).

**rename-actor** knows schema version 11. It renames `ticket_leases.actor` and `ticket_leases.released_by` (also guarded as an actor-like column), and each `actor` inside a `lease_forced` event's `conflicts`, reported as `events.data.conflicts.actor`. In events it renames `from` and `to` only in `ticket_reassigned`, and `by` only in `ticket_cancelled`, `assign_forced` and `model_config_set`: other events may use these words for something that is not an actor.
