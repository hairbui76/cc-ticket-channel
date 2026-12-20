# Multiple coordinators and an admin role — design

Date: 2026-12-20 · Status: draft for approval

## Intent

Today the broker has exactly one coordinator (`serve --coordinator master`). Its token is also
the only credential that can open the dashboard, and its single session pin is why a second MCP
connection (for example a claude.ai connector) gets 409 "master is pinned to another session".

The owner wants **other people** to drive the same worker pool. Each person connects their own
MCP client (claude.ai, Claude Desktop, Claude Code) with their own token. **A token is an
identity, and work is separated by identity**: every coordinator plans, assigns, reviews and
acks its own tickets, and never sees or steers anyone else's. Workers stay one shared pool. The
broker keeps coordinators from stepping on each other's files in the same repository.

This adds a third permission tier above the coordinators:

| Tier | Who | Can |
|------|-----|-----|
| Admin | the owner | issue and revoke coordinator and worker tokens, see every ticket, act on any ticket, worker defaults, settings, deploy |
| Coordinator | each person / MCP client, one per token | assign to any worker, see and control only its own tickets, receive its own tickets' results, questions and notes |
| Worker | unchanged | claim, work, report; routing back is by ticket |

## Decisions already made (owner)

- Several coordinators, one identity per token. Tickets belong to the coordinator that created them.
- People other than the owner will hold coordinator tokens.
- **Cross-identity visibility on worker machines is accepted.** Workers share `~/work`, home
  directories and session memory; a worker doing B's ticket can read A's files. No per-identity
  sandbox, workspace or worker allowlist is in scope.
- Approach B (below): identities live in the database and the admin issues and revokes them at
  runtime from the dashboard, without restarting the broker. Delivered in two waves.

## Goals

1. Any number of coordinator identities, each with its own token, its own session pin and its
   own MCP connection, active at the same time.
2. Every ticket has an **owner** (a coordinator ID). Only the owner (or the admin) can see it,
   ack it, cancel it, reassign it, release its lease, message it, answer its questions, depend on
   it (`depends_on`) or continue it (`continue_of`).
3. Results, `ask_master` questions, notes and late answers route to the ticket's owner (socket
   push and connect replay). Nothing about another coordinator's tickets reaches a coordinator.
4. File leases are per repository and apply across all coordinators. Coordinator B cannot slip
   past A's lease by assigning to the worker that holds it.
5. An admin credential, separate from every coordinator, opens the full dashboard. The admin can
   issue a coordinator (or worker) token, see it once, rename it, and revoke it. Revocation takes
   effect immediately: OAuth grants, dashboard sessions, MCP/channel pins and open sockets of
   that identity end in one transaction.
6. A coordinator can sign in to the dashboard with its own token and sees only its own tickets,
   goals, questions, files, events, leases (its own plus a redacted view of others', see §Leases)
   and its own chat with the admin. It cannot reach admin pages.
7. Existing deployments keep working: file tokens (`<keys>/<id>.token`) still load; the current
   `master` becomes an ordinary coordinator; all existing tickets get owner `master`; worker,
   CI and app credentials behave as today.

## Non-goals

- Per-identity isolation on workers (accepted risk, see above).
- Per-coordinator worker allowlists, quotas, priorities or fair-share scheduling. The pool is
  first come, first served, as today. The existing "refuse unavailable or out-of-quota worker"
  rule still applies to everyone.
- Per-coordinator Telegram notifications. Notifications stay admin-level, as today.
- Coordinators issuing tokens, or a coordinator acting for another coordinator.
- Changing app credentials (Creative Studio). Apps keep their own `creator` scoping.

## Anti-goals (would make this a failure even if it works)

- Any read path (REST, SSE, MCP, Code Mode, `search_tickets`, replay on connect) that returns
  another coordinator's ticket body, result, question, message or file to a coordinator.
- A revoked token that still works anywhere (OAuth access/refresh, dashboard cookie, open WS).
- Breaking the running production flow during rollout: the on-VM `master` session, the three
  Claude/Codex/Gemini adapters, CI and Creative Studio must keep working through the deploy.
- The admin locked out (for example the only admin revoked, or admin login depending on a
  coordinator token).

## Approaches considered

- **A. File tokens + CLI + restart.** Owner column, checks and routing as below, but identities
  stay files created on the VM and a broker restart loads them. Smallest; every issue/revoke
  needs SSH and a restart, and revoke-everything-at-once is manual.
- **B. Identities in the database (chosen).** Everything in A plus an `identities` table and
  admin issue/revoke at runtime, with coordinator-scoped dashboard login. About 1.5–2× A. Chosen
  because other people hold tokens, so revocation must be immediate and clean.
- **C. Grow app credentials into coordinators.** Rejected: apps cannot use `paths`,
  `depends_on`, `continue_of`, are auto-acked and get no questions; removing all that costs as
  much as A and blurs two concepts.

## Design

### Identities and roles

New table `identities`:

```
id text PRIMARY KEY            -- actor ID, same syntax and case-folded uniqueness as today
role text NOT NULL CHECK (role IN ('admin','coordinator','worker'))
label text                     -- display name, 1..40 chars
key_digest text UNIQUE         -- digest of the token (same digest() as today); NULL when revoked
created_at, created_by, revoked_at, revoked_by
```

- **Token sources.** At start the broker loads file tokens as today (worker, `ci_`, `app_`
  keys unchanged) and merges DB identities. A file-token actor named by `--coordinator` (today
  `master`) is registered as a coordinator. IDs must be unique across files and DB
  (case-folded); a clash refuses the issue (runtime) or refuses to start (startup).
- **Role lookup.** `Auth.roleOf(actor)` returns `admin | coordinator | worker | ci | app`. Every
  `actor === auth.coordinator` test (core.ts `operate` lead check and Code Mode op list,
  mcp.ts `toolsFor`/`instructions`, broker.ts `/v1/me` and the MCP identity, dashboard) uses it
  instead. `auth.coordinator` as a single ID disappears from runtime code; `--coordinator` remains
  only as "register this file-token actor as a coordinator" and as the owner backfill value.
- **Runtime reload (one mechanism for CLI and dashboard).** Every identity change (issue,
  rotate, revoke, from the CLI or the dashboard) is a DB transaction that ends with
  `NOTIFY identities_changed`. The broker `LISTEN`s on that channel; on each notification (and
  once at start) it reloads DB identities into the in-memory key maps and, for every revoked or
  rotated actor, closes its open WebSockets/SSE with the pin-reset close code. So the CLI needs
  only the database URL (it already runs on the VM), not an admin token or a restart. If the
  LISTEN connection drops, the broker reconnects and does a full reload. *(Builder-check answer;
  my call.)*
- **Admin bootstrap.** `bun run broker add-admin <id>` writes nothing to `<keys>`: it inserts an
  admin identity and prints the token once. Running it again with a new ID adds another admin;
  the broker refuses to revoke the last un-revoked admin. Admins have no session pin and no MCP
  tools in wave 1 (dashboard only).
- **Issue.** Admin → dashboard → "New coordinator" (or worker): ID, label. The token
  (`randomBytes(32)` hex, same as `add-worker`) is shown once, never stored in clear.
  Issuing a worker this way only creates the identity; the machine setup (tunnel, adapter) stays
  manual as today.
- **Revoke.** One transaction: set `revoked_at`, `key_digest = NULL`; revoke all `oauth_tokens`
  and unused `oauth_codes` of that actor; delete its `dashboard_sessions`; delete its
  `actor_sessions` pin. After commit: drop the key from memory, close the actor's open
  WebSockets / SSE with the same close code as a pin reset. File-token identities can be
  revoked too (the broker records the revoked digest so the file is ignored on next start) — the
  file itself is left for the admin to delete.
- **Rotate** = revoke + issue a new identity, or a "rotate token" action that keeps the ID and
  replaces `key_digest` (same invalidation as revoke). Rotate keeps the ID's tickets.
- **Revoked coordinator's tickets** stay with that owner ID. Queued and running ones continue;
  results wait unacked. The admin can ack, cancel or reassign them (admin acts on any ticket).
  Re-issuing a token for the same ID is allowed only through rotate.

### Ticket ownership

- New column `tickets.owner text` (migration). Backfill: every existing ticket with
  `creator IS NULL` gets `owner = '<--coordinator value>'` (prod: `master`). App tickets get
  `owner = NULL` and keep `creator` exactly as today; nothing that reads `creator IS NULL`
  changes meaning, because coordinator tickets still have `creator IS NULL`.
- `assign_task` by a coordinator sets `owner = caller`. By the admin (dashboard "New ticket"),
  the admin picks the owner coordinator (default: the admin's last choice); admin-created
  tickets always have a coordinator owner, so results have somewhere to go.
- Owner predicate in `operate` for every ticket-addressed operation: `ack_result`,
  `cancel_task`, `reassign_task`, `release_lease`, `message_ticket`, `answer_question`,
  `get_task`, `depends_on` targets, `continue_of` source. A coordinator addressing a ticket it
  does not own gets **404 as if it did not exist** (same as the app precedent in `lookup`), not
  403, so IDs of other owners are not confirmed. Admin bypasses the predicate.
- Ticket IDs stay globally unique. A coordinator reusing another owner's ID gets 409 "ticket ID
  already used" without details.
- Reads: `list_tasks`, `search_tickets` (coordinator: own tickets only; workers: unchanged —
  finished tickets, accepted under the shared-visibility decision), `get_task`, ticket files,
  goals/ETA (`goal` namespaces are per owner: the same goal name under two owners is two goals).
- `rename-actor` adds `tickets.owner` (and identity tables) to `ACTOR_COLUMNS`.

### Routing to the owner

Broker-side only; workers keep sending `ticket_id` as today.

- Result push and connect replay: to `connected.get(ticket.owner)`; replay returns unacked
  results where `owner = me`.
- `ask_master`: push to the owner; "master offline" means **the owner** is offline; replay on
  connect returns open questions of own tickets only. The tool keeps its name `ask_master` for
  wire compatibility; its description says "the coordinator that owns this ticket".
- `note()` (worker notes, dependency-cancel notes) goes to the ticket's owner.
- **CI notes.** Today `postCiRun` notes with no ticket. New rule: if the CI branch is
  `wip/<ticket-id>` (or `wip/<ticket-id>-…`) and that ticket exists, the note goes to its owner;
  otherwise it goes to the admins **and** to the `--coordinator` coordinator (`master`), which
  keeps today's production flow unchanged. `ci_status` stays open to all roles (shared
  visibility accepted). *(My call.)*
- **Coordinators that connect only through `/mcp`** (the claude.ai connector — the main use
  case) have no WebSocket, so nothing can be pushed to them. Wave 1 adds an MCP tool `inbox`
  (coordinator only): unacked results, open questions, notes and admin chat for its own tickets,
  with an `after` cursor, marking messages delivered as WebSocket delivery does. "Owner online"
  for `ask_master` becomes: a WebSocket that declared `QUESTIONS`, **or** MCP activity by that
  owner within the last 5 minutes (the same window the dashboard already uses for MCP presence).
  So a question to an active connector-only owner waits for an answer instead of failing as
  "unavailable"; the coordinator instructions tell MCP coordinators to call `inbox` while they
  have tickets running. *(My call.)*
- `message_ticket`: sender = caller; only the owner or admin.
- Admin chat: the dashboard chat is admin ↔ any actor, as today's operator chat. The rule "an
  operator message to a worker also posts a note to the coordinator" becomes "… to the owner of
  the ticket the message is about"; a worker message with no ticket notes nobody.

### Leases

- `tickets.repo text` (or on `ticket_leases`; builder's choice). `assign_task` accepts an
  **optional** `repo`, free text the broker trusts but normalizes: a git URL
  (`git@github.com:o/n.git`, `https://github.com/o/n`, `github-ssh:o/n.git`) and `o/n` all become
  `o/n`, lower-cased, `.git` stripped; anything else is kept as a lower-cased bare name.
- Overlap check: same repo **and** overlapping globs. A lease **without** a repo (old tickets,
  or a caller that did not send one) conflicts with every repo — exactly today's behaviour. So
  `repo` is optional and the on-VM `master` keeps working unchanged; adding `repo` only makes
  leases narrower. `channel.py`'s `assign_task` schema gains the optional `repo` field (plugin
  version bump) and the coordinator instructions ask for it. *(My call: optional rather than
  required, so nothing breaks at deploy.)*
- The "follow-up to the lease holder" exception (assigning to the worker that holds the lease)
  applies **only when the caller owns the leased ticket**. Coordinator B assigning overlapping
  paths to the worker holding A's lease gets 409 like any other overlap.
- **`force`** keeps both of today's meanings, with one limit. A coordinator's `force` still
  overrides worker unavailability / quota (unchanged), and overrides lease conflicts with **its
  own** tickets. It never overrides a conflict with another owner's lease: that answer is the
  plain lease 409 (with the redaction below), `force` or not. The admin's `force` overrides
  everything, as the operator's does today. *(My call.)*
- The 409 to a coordinator names the holder worker, repo, overlapping globs and the holding
  owner's **label**, but not the other ticket's ID or body. The dashboard Leases view shows a
  coordinator its own leases in full and others' as "held by <label>: repo, paths".

### Worker-side changes (wave 1)

- The three adapters (`claude-worker.ts`, `codex-worker.ts`, `gemini-worker.ts`) accept a
  `message` whose sender is `operator` or any coordinator. The broker adds `from: "coordinator"
  | "operator"` to the message event; adapters trust that instead of comparing against one ID.
  `checkWorkerRole` checks `role === "worker"` from `/v1/me` and stops comparing with a single
  coordinator ID. `/v1/me` keeps returning a `coordinator` field (the caller's ticket owners are
  per ticket; the field is kept for old adapters and set to the `--coordinator` value).
- Wording: "master" → "the coordinator that owns this ticket" in ask-bridge texts,
  `FILES_POLICY`, input policies; steer prefix names the sender (`Message from coordinator
  "<label>" about ticket …`). `channel.py` needs no routing change; it gains the optional
  `repo` field on `assign_task` (see §Leases) and text changes, so the plugin version is bumped.
- Rollout order: broker first (old adapters keep working because `master` still sends), then
  adapters restart. Until they restart, chat from other coordinators is dropped — acceptable for
  the deploy window, not after.

### Workers and models

- `list_workers` (status, availability, quota) stays visible to every coordinator — the pool is
  shared.
- `set_worker_model` (persistent default for a worker) becomes **admin-only**: it changes the
  shared pool for everyone. Coordinators choose per ticket with the existing `tier` / `model`
  fields of `assign_task`.
- `reset-session`, worker stop, model tiers/config, token prices, notifications, usage refresh,
  write-queue: admin-only.

### MCP and OAuth

- The OAuth consent page accepts **coordinator and worker** tokens (not admin, CI or app);
  admin MCP access is out of scope for wave 1.
- `toolsFor` / `instructions` / Code Mode op list by `roleOf`. Coordinator instructions name
  the caller's own label, not a global one.
- Pins stay per actor, so N coordinators connect concurrently with no change to pin logic.
- A coordinator's re-authorization still hits its own pin (409) until reset. Wave 1 keeps this;
  the admin resets from the dashboard, and in wave 2 a coordinator can reset **its own** pin from
  its own dashboard view.
- `grants bound to key digest` already ends OAuth access when a key changes; revocation (above)
  additionally marks tokens revoked so it does not depend on a restart.

### Dashboard

- `dashboard_sessions` gains `actor` and `role`. `liveSession` binds the cookie to the signed-in
  identity's current `key_digest` (revoke or rotate ends it). Sign-in accepts admin or
  coordinator tokens.
- Admin view = today's operator view plus: an **Identities** page (list, issue, rotate, revoke,
  last seen, open tickets per owner), an owner filter / column on tickets, goals, questions,
  events and leases, one card per coordinator on Workers (online, pin, awaiting ack), "New
  ticket" with an owner picker. All existing operator write endpoints act as admin (bypass
  owner predicate) instead of "as the coordinator".
- Coordinator view = the same app scoped to `owner = me` on every read path and SSE filter
  (the app-credential pattern in `handleApp` / stream `creator` filter is the precedent, extended
  to overview counts, questions, events, leases, messages, conversations). Hidden: Identities,
  settings, model config, prices, notifications, reset of other actors, worker stop. Chat: with
  the admin only, plus `message_ticket` on own tickets.

### Delivery in two waves

- **Wave 1 — core (usable with CLI-issued tokens).** `identities` table + `add-admin` +
  `add-coordinator` CLI (DB insert, token printed once, runtime-loaded), `roleOf`, owner column +
  backfill, owner predicate on all ops and reads, routing to owner, repo-scoped leases and the
  cross-owner exception fix, `continue_of`/`depends_on` owner check, OAuth consent role filter,
  MCP role switch, MCP `inbox` tool and MCP presence for `ask_master`, CI note routing, optional
  `repo` in `channel.py` (plugin bump), worker adapter chat filter + wording, admin dashboard
  login (existing UI, acting as admin), `LISTEN/NOTIFY` reload. Deploy, then the owner's claude.ai connector can use a new coordinator token
  instead of fighting the `master` pin.
- **Wave 2 — dashboard.** Identities page (issue/rotate/revoke with the one-transaction
  invalidation), per-owner cards and filters for the admin, coordinator-scoped dashboard login,
  self pin reset.

Revocation exists in wave 1 as a CLI command with the full invalidation (so a leaked token can be
killed before wave 2 ships).

## Constraints

- Postgres migrations are append-only (`ts/db.ts`); the next version number follows the last
  shipped one. Production backup before migrating, as for every goal.
- Wire compatibility: tool names, `/v1/*` shapes and WebSocket close codes stay; new fields only.
- Single broker process; no distributed cache concerns.
- Deploy through `ctc-deploy.sh` as usual; the on-VM `master` session must not need a token
  change (its file token keeps working as coordinator `master`).
- The dashboard sign-in today uses the `master` token. After wave 1 that token opens only the
  coordinator view (wave 2) or is refused (wave 1, where only admin may sign in) — so `add-admin`
  must run **before** the wave 1 broker starts, as part of the deploy.

## Left to the builder

- Exact schema shapes beyond the columns named, index choices, whether `repo` sits on `tickets`
  or `ticket_leases`, repo normalization details.
- Ticket split, test layout (R12–R14 apply: tests for security/persistence/concurrency/protocol;
  the owner predicate and every scoped read path are security tests and must each have one).
- Dashboard layout of the new pages, within the existing style.
- How the in-memory key maps are restructured.
