# Multiple coordinators — wave 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let any number of coordinator identities (one per token) share the worker pool, each seeing and controlling only its own tickets, with an admin above them and file leases that hold across coordinators.

**Architecture:** Identities move into Postgres (`identities`, `revoked_keys`) and are merged with today's file tokens in `Auth`, reloaded on `NOTIFY identities_changed`. Every ticket gets an `owner`; `operate()` resolves the caller's role (`admin | coordinator | worker`) and applies an owner predicate to every ticket-addressed operation and read. Pushes, replays, notes and questions route to `ticket.owner` instead of the single coordinator. Wave 1 keeps the dashboard UI, now signed in by an admin.

**Tech Stack:** Bun 1.4, TypeScript, Postgres (Bun `SQL`), `bun:test` with `ts/testing.ts` (`createTestDatabase`, `startBroker`, `waitFor`), Python plugin `channel.py`.

**Spec:** `docs/superpowers/specs/2026-12-20-multi-coordinator-design.md` — read it first; this plan argues from it.

## Global Constraints

- Migrations are append-only in `ts/db.ts`; this plan adds **version 20** only (one migration, Task 1).
- Wire compatibility: tool names (`ask_master` stays), `/v1/*` response shapes and WebSocket close codes unchanged; only new fields.
- `/v1/me` keeps its `coordinator` field = the `--coordinator` value (old adapters read it).
- The `--coordinator` file-token actor (prod `master`) keeps working unchanged as a coordinator; its token needs no change.
- A coordinator addressing a ticket it does not own gets **404 "Ticket not found"** (the existing `missing()`), never 403.
- Admin tokens never work on `/v1/*` or `/mcp`; OAuth consent accepts coordinator and worker tokens only.
- `set_worker_model` is admin-only; `list_workers` stays open to coordinators.
- MCP presence window for `ask_master`: **5 minutes** since that owner's last `/mcp` request.
- Tests: R12–R14 (tests only for security/persistence/concurrency/protocol; no real-time sleeps — use `waitFor`; one gate per task: `bun test <the task's files>` + `bun run typecheck`). Full suite once, at the end (Task 9).
- Commits: plain messages, **no `Co-Authored-By` or AI attribution trailers** (owner rule).
- Branch: `feat/multi-coordinator` (already holds the spec).

## Review Focus

1. **A coordinator using Code Mode `execute`** to batch `get_task`/`search_tickets`/`ack_result` on another owner's IDs must get the same 404s as single calls (Code Mode calls `operate` with the caller). Test in Task 3.
2. **A revoked coordinator mid-session** (open `/v1/events` socket and a live OAuth access token) must lose both at once. Test in Task 2.
3. **Old adapters before their restart**: a message from `master` must still be accepted by an adapter that only knows `coordinator = "master"` (event keeps `sender`; new `from` field is additive). Test in Task 8.
4. **The admin acting on a revoked coordinator's tickets** (ack, cancel, reassign) must still work. Test in Task 7.
5. **A ticket ID owned by B reused by A** in `assign_task` must be 409 "ID already belongs to a different assignment" with no owner, worker or body in the error. Test in Task 3.

---

### Task 1: Schema, identity store and roles in `Auth`

**Files:**
- Create: `ts/identities.ts`
- Modify: `ts/db.ts` (migration 20), `ts/auth.ts` (`Auth` class), `ts/rename-actor.ts:15` (`ACTOR_COLUMNS`)
- Test: `ts/identities.test.ts`

**Interfaces:**
- Produces (migration 20):
  - `identities(id text PRIMARY KEY, role text NOT NULL CHECK (role IN ('admin','coordinator','worker')), label text, key_digest text UNIQUE, created_at timestamptz NOT NULL DEFAULT now(), created_by text NOT NULL, revoked_at timestamptz, revoked_by text)`; unique index on `lower(id)`.
  - `revoked_keys(key_digest text PRIMARY KEY, actor text NOT NULL, revoked_at timestamptz NOT NULL DEFAULT now())`.
  - `tickets.owner text` — backfill `UPDATE tickets SET owner = <placeholder> WHERE creator IS NULL` is **not** done in SQL (the coordinator ID is a runtime flag): `migrate()` runs the backfill right after version 20 via `backfillOwner(sql, defaultCoordinator)` (idempotent: `WHERE owner IS NULL AND creator IS NULL`), called from `serve` on every start.
  - `ticket_leases.repo text`.
  - `dashboard_sessions.actor text`, `dashboard_sessions.role text`; `DELETE FROM dashboard_sessions` (every operator re-signs in as admin).
  - Index `tickets_owner_pending ON tickets(owner) WHERE status IN ('done','failed') AND NOT acknowledged`.
- Produces (`ts/identities.ts`):
  - `type Role = "admin" | "coordinator" | "worker"`
  - `type IdentityRow = { id: string; role: Role; label: string | null; key_digest: string | null; revoked_at: string | null }`
  - `loadIdentities(sql: Sql): Promise<{ rows: IdentityRow[]; revoked: Set<string> }>`
  - `issueIdentity(sql: Sql, auth: Auth, id: string, role: Role, label: string | null, by: string): Promise<string>` → returns the clear token (`randomBytes(32).toString("hex")`), stores only `digest(token)`, ends with `NOTIFY identities_changed`; 409 `RequestError` when `id` (case-folded) is in `auth.allIds()` or already in `identities`; 400 when `id` fails `actorId`.
  - `backfillOwner(sql: Sql, owner: string): Promise<number>`
- Produces (`Auth`):
  - rename field `coordinator` → `defaultCoordinator` (readonly string). **Use the compiler**: after the rename, `bun run typecheck` lists every use; in this task replace each with `defaultCoordinator` mechanically (behaviour unchanged). Later tasks change the semantic ones.
  - `roleOf(actor: string): Role | "ci" | "app" | undefined` — admin/coordinator/worker from DB identities, file `--coordinator` → coordinator, other file actors → worker.
  - `isCoordinator(actor: string): boolean`, `isWorker(actor: string): boolean`, `get coordinators(): ReadonlySet<string>`, `get workers(): ReadonlySet<string>`
  - `adminKey(token: string): { actor: string; keyDigest: string } | undefined` (admins are **not** in `keys`, so `identify`/`staticKey` never return them)
  - `labelOf(actor: string): string` (identity label, else the ID; the `--coordinator-label` still applies to the default coordinator)
  - `applyIdentities(rows: IdentityRow[], revoked: Set<string>): { dropped: string[] }` — rebuilds DB-sourced keys, removes any file key whose digest is in `revoked`; returns actors whose key disappeared or changed (for Task 2 to disconnect). File-token loading in the constructor is unchanged otherwise.
  - `allIds(): Set<string>` (case-folded, files + DB + ci + apps).

- [ ] **Step 1: Write the failing tests** in `ts/identities.test.ts`:

```ts
test("migration 20 backfills owner for coordinator tickets only", async () => {
  // insert one ticket with creator NULL and one with creator 'studio' before backfillOwner
  expect(await backfillOwner(sql, "A")).toBe(1);
  expect(rows.map(r => [r.id, r.owner])).toEqual([["t-coord", "A"], ["t-app", null]]);
  expect(await backfillOwner(sql, "A")).toBe(0); // idempotent
});
test("issueIdentity stores only the digest and refuses a case-folded clash", async () => {
  const token = await issueIdentity(sql, auth, "Phuong", "coordinator", "Phương", "admin1");
  expect(token).toMatch(/^[a-f0-9]{64}$/);
  const [row] = await sql`SELECT key_digest FROM identities WHERE id='Phuong'`;
  expect(row.key_digest).toBe(digest(token));
  await expect(issueIdentity(sql, auth, "phuong", "coordinator", null, "admin1")).rejects.toMatchObject({ status: 409 });
  await expect(issueIdentity(sql, auth, "b", "coordinator", null, "admin1")).rejects.toMatchObject({ status: 409 }); // file worker B
});
test("Auth.applyIdentities: roles, admin keys outside keys, revoked file key ignored", () => {
  const { dropped } = auth.applyIdentities(rows /* admin1, phuong */, new Set([digest(fileTokenOfB)]));
  expect(auth.roleOf("A")).toBe("coordinator");
  expect(auth.roleOf("phuong")).toBe("coordinator");
  expect(auth.roleOf("admin1")).toBe("admin");
  expect(auth.staticKey(adminToken)).toBeUndefined();
  expect(auth.adminKey(adminToken)?.actor).toBe("admin1");
  expect(auth.staticKey(fileTokenOfB)).toBeUndefined();
  expect(dropped).toEqual(["B"]);
  expect([...auth.coordinators].sort()).toEqual(["A", "phuong"]);
  expect(auth.isWorker("phuong")).toBe(false);
});
```

- [ ] **Step 2: Run** `bun test ts/identities.test.ts` — Expected: FAIL (module `./identities` not found).
- [ ] **Step 3: Implement** migration 20, `ts/identities.ts`, the `Auth` changes above, the `defaultCoordinator` rename, and add `{ table: "tickets", column: "owner" }`, `{ table: "identities", column: "id" }`, `{ table: "revoked_keys", column: "actor" }`, `{ table: "dashboard_sessions", column: "actor" }` to `ACTOR_COLUMNS`. `serve` calls `backfillOwner(sql, auth.defaultCoordinator)` after `migrate()` and `auth.applyIdentities(...)` once at start.
- [ ] **Step 4: Run** `bun test ts/identities.test.ts ts/app-auth.test.ts ts/rename-actor*.test.ts && bun run typecheck` — Expected: PASS, no type errors.
- [ ] **Step 5: Commit** `git commit -m "Identities table, ticket owner column and roles in Auth"`

---

### Task 2: CLI issue/rotate/revoke and live reload with full invalidation

**Files:**
- Modify: `ts/identities.ts`, `ts/broker.ts` (CLI commands + `serve` LISTEN), `ts/core.ts` (`Broker.disconnectActors`)
- Test: `ts/identities-live.test.ts`

**Interfaces:**
- Consumes: Task 1 (`issueIdentity`, `loadIdentities`, `Auth.applyIdentities`).
- Produces:
  - `revokeIdentity(sql: Sql, id: string, by: string): Promise<void>` — one transaction: identity row `revoked_at=now(), revoked_by, key_digest=NULL` (for a file-token actor, insert an identity row with its role first); `INSERT INTO revoked_keys` its current digest; `UPDATE oauth_tokens SET revoked=true WHERE actor=$id`; `DELETE FROM oauth_codes WHERE actor=$id AND NOT used`; `DELETE FROM dashboard_sessions WHERE actor=$id`; `DELETE FROM actor_sessions WHERE actor=$id`; `NOTIFY identities_changed`. Refuses (409) to revoke the last un-revoked admin.
  - `rotateIdentity(sql, auth, id, by): Promise<string>` — same invalidation, keeps the ID, sets a new `key_digest`, returns the new token.
  - `Broker.disconnectActors(actors: string[]): void` — closes each actor's `/v1/events` socket and SSE with the pin-reset close code (`4000`, as `resetSession`).
  - CLI (`bun ts/broker.ts …`, database URL as `serve`): `add-admin ID`, `add-coordinator ID [--label NAME]`, `rotate ID`, `revoke ID`, `list-identities`. Issue/rotate print the token once on stdout; nothing is written to `<keys>`. Every one of these commands runs `migrate()` first.
  - `serve`: a dedicated connection `LISTEN identities_changed`; on notify (and on reconnect after a drop) → `loadIdentities` → `auth.applyIdentities` → `broker.disconnectActors(dropped)`.

- [ ] **Step 1: Write the failing tests** (broker started with `startBroker`; CLI via `Bun.spawnSync(["bun","ts/broker.ts","add-coordinator","c2","--database-url-file",urlFile])`):

```ts
test("add-coordinator works without a restart and its token can assign", async () => {
  const token = cli("add-coordinator", "c2", "--label", "Coord Two");
  await waitFor(async () => (await me(token)).status === 200);
  expect(await (await me(token)).json()).toMatchObject({ actor: "c2", role: "coordinator" });
  expect((await toolAs(token, "c2", "assign_task", { id: "c2-1", worker: "B", body: "x" })).status).toBe(200);
});
test("revoke ends WS, OAuth access, dashboard session and pin in one step", async () => {
  // c2 has an open /v1/events socket (session pinned) and an OAuth access token from the consent flow
  cli("revoke", "c2");
  await waitFor(() => socketClosedWith(4000));
  expect((await mcpCall(accessToken, "list_tasks")).status).toBe(401);
  expect((await me(token)).status).toBe(401);
  expect((await sql`SELECT count(*)::int n FROM actor_sessions WHERE actor='c2'`)[0].n).toBe(0);
});
test("revoking a file-token actor survives a broker restart", async () => {
  cli("revoke", "C");
  await restartBroker();
  expect((await me(fileToken("C"))).status).toBe(401);
});
test("the last admin cannot be revoked", () => {
  expect(cliFails("revoke", "admin1")).toMatch(/last admin/);
});
```

- [ ] **Step 2: Run** `bun test ts/identities-live.test.ts` — Expected: FAIL (unknown command).
- [ ] **Step 3: Implement** the functions, CLI commands (extend the `parseArgs` allow-positionals list and `--help` text) and the LISTEN loop in `serve`.
- [ ] **Step 4: Run** `bun test ts/identities-live.test.ts ts/identities.test.ts && bun run typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Issue, rotate and revoke identities at runtime"`

---

### Task 3: Ticket ownership in `operate()` and every coordinator read

**Files:**
- Modify: `ts/core.ts` (`operate`, `lookup`, `getTask`, `reassign`, `cancel`, `messageTicket` owner check only, `answerQuestion` owner check only, `assign_task` dependency/continuation checks, `workers` getter at ~833), `searchTickets` (`ts/core.ts:438`), `ts/core.ts` `checkContinuable`/`continuation` (~560-590)
- Test: `ts/owner-scope.test.ts`

**Interfaces:**
- Consumes: Task 1 `auth.roleOf`, `auth.isWorker`, `auth.isCoordinator`.
- Produces:
  - In `operate(ctx, actor, op, args, by, creator)`: `const role = this.auth.roleOf(actor)`; `const lead = role === "coordinator" || role === "admin"`; `const scope: string | null = role === "coordinator" ? actor : null` (null = see all). Admin is accepted as `actor` (the dashboard passes its admin ID from Task 7).
  - Owner predicate helper `private owns(row: { owner: string | null }, scope: string | null): boolean` → `scope === null || row.owner === scope`. Not owned → `throw missing()`.
  - `assign_task`: `owner = role === "coordinator" ? actor : requireCoordinator(args.owner ?? this.auth.defaultCoordinator)` (admin); written to `tickets.owner` (app tickets: `owner = NULL`, unchanged `creator`). Worker check: `!this.auth.isWorker(worker)` → 400 "Unknown worker ID".
  - `depends_on`: dependencies must exist **and** be owned by the same owner (`AND owner = $owner`), else 404 `depends_on ticket X not found`.
  - `continue_of`: `checkContinuable(db, id, owner)` — source ticket must have the same owner, else 404.
  - `ack_result`, `release_lease`, `cancel_task`, `reassign_task`, `get_task`, `message_ticket`, `answer_question` (via the question's ticket): owner predicate.
  - `list_tasks` (coordinator): `WHERE owner = $1`; admin: all; workers unchanged.
  - `search_tickets(db, args, scope)`: coordinator `owner = scope`; admin all; workers unchanged (finished tickets).
  - `set_worker_model`: `role !== "admin"` → 403 "Admin only".
  - Code Mode (`core.ts:2249`): coordinator op list for `role === "coordinator"`, worker list for workers (admin never reaches `/mcp`).
  - `lookup` ID reuse: a different owner's ID → 409 "ID already belongs to a different assignment" (no details).

- [ ] **Step 1: Write the failing tests** (two coordinators `A` (file) and `c2` (issued), worker `B`):

```ts
test("a coordinator cannot see or touch another owner's ticket (404 everywhere)", async () => {
  await assignAs("A", { id: "a-1", worker: "B", body: "x", paths: ["src/**"], repo: "o/r" });
  for (const [op, args] of [["get_task", { id: "a-1" }], ["ack_result", { id: "a-1" }], ["cancel_task", { id: "a-1", reason: "r" }],
      ["reassign_task", { id: "a-1", worker: "C" }], ["release_lease", { id: "a-1" }], ["message_ticket", { ticket_id: "a-1", body: "hi" }]]) {
    const r = await toolAs("c2", op, args);
    expect([op, r.status, (await r.json()).error]).toEqual([op, 404, "Ticket not found"]);
  }
  expect((await (await toolAs("c2", "list_tasks", {})).json()).tasks.map(t => t.id)).toEqual([]);
  expect((await (await toolAs("c2", "search_tickets", { query: "x" })).json()).results).toEqual([]);
});
test("depends_on and continue_of across owners are not found", async () => {
  expect((await toolAs("c2", "assign_task", { id: "c-2", worker: "B", body: "y", depends_on: ["a-1"] })).status).toBe(404);
  expect((await toolAs("c2", "assign_task", { id: "c-3", worker: "B", body: "y", continue_of: "a-1" })).status).toBe(404);
});
test("reusing another owner's ID is a bare 409", async () => {
  const r = await toolAs("c2", "assign_task", { id: "a-1", worker: "B", body: "x" });
  expect(r.status).toBe(409);
  expect(await r.json()).toEqual({ error: "ID already belongs to a different assignment" });
});
test("Code Mode batches get the same 404s", async () => {
  const r = await toolAs("c2", "execute", { code: "try { await tools.get_task({id:'a-1'}) } catch (e) { return e.status }" });
  expect((await r.json()).result).toBe(404);
});
test("set_worker_model is admin only", async () => {
  expect((await toolAs("A", "set_worker_model", { worker: "B", model: null, effort: null })).status).toBe(403);
});
```

- [ ] **Step 2: Run** `bun test ts/owner-scope.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** the predicate and the changes listed. Existing tests that call `set_worker_model` as `A` move to the admin path (dashboard) or are updated to expect 403.
- [ ] **Step 4: Run** `bun test ts/owner-scope.test.ts ts/broker.test.ts ts/continue-of.test.ts ts/g20-*.test.ts && bun run typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Tickets have an owner; coordinators see and act on their own only"`

---

### Task 4: Route results, questions, notes and chat to the ticket's owner

**Files:**
- Modify: `ts/core.ts` — `flush` (`ticket` result push ~1131, `question` push ~1166), `masterState` → `ownerState(owner)`, `askMaster`, `answerQuestion` note, `note()` (~2145), `messageTicket`, `operatorMessage`, `settleDependents` note (~1889), `postCiRun` note (~2130), connect replay (~3135-3186)
- Test: `ts/owner-routing.test.ts`

**Interfaces:**
- Consumes: Task 3 `tickets.owner`.
- Produces:
  - `Push` variants `ticket` (result) and `question` carry `owner: string`; `flush` sends to `this.connected.get(push.owner)`.
  - `private ownerState(owner: string): MasterState` — `"connected"` if the owner's socket declared `QUESTIONS`; else `"connected"` if `this.mcpSeen.get(owner)` is within 5 min (Task 6 fills `mcpSeen`; define the map here as `readonly mcpSeen = new Map<string, number>()`); else `"offline"`/`"incapable"` as today.
  - `note(ctx, body, ticket, data)` → peer = the ticket's owner; `ticket === null` → peer = `this.auth.defaultCoordinator` (keeps prod behaviour; admin sees it in the dashboard). App tickets: unchanged (no note).
  - `messageTicket(ctx, caller, args)`: sender and note peer = `caller` (the owner).
  - `operatorMessage`: the note goes to the owner of `ticket`; no ticket → no note (unless `peer` is a coordinator, where no note is written as today).
  - `ciNoteOwner(db, branch): Promise<string | null>` — for `wip/<rest>`: try `<rest>`, then strip the last `-segment` repeatedly; the first existing ticket ID's owner wins; else null → note to `defaultCoordinator`.
  - Connect replay for a coordinator: unacked results `WHERE owner = $actor`, pending messages `peer = $actor`, open questions on running tickets `WHERE t.owner = $actor`.
  - Worker message events gain `from: "operator" | "coordinator"` (in the event sent to adapters and in `messageRow`'s pushed shape); `sender` stays.

- [ ] **Step 1: Write the failing tests** (A and c2 each with a watcher socket declaring `questions`; worker B with `ask-master`):

```ts
test("a result is pushed to its owner only, and replayed to its owner only", async () => {
  await assignAs("c2", { id: "c-1", worker: "B", body: "x" }); await claimAndFinish("B", "c-1");
  await waitFor(() => events("c2").some(e => e.id === "c-1" && e.kind === "result"));
  expect(events("A").some(e => e.id === "c-1")).toBe(false);
  const replay = await connectAndCollect("A");
  expect(replay.map(e => e.id)).not.toContain("c-1");
});
test("ask_master goes to the owner; owner offline means unavailable", async () => {
  await assignAs("c2", { id: "c-2", worker: "B", body: "x" }); await claim("B", "c-2");
  const asked = await (await askMaster("B", "c-2", "which file?")).json();
  expect(asked.master).toBe("notified");
  await waitFor(() => events("c2").some(e => e.kind === "question"));
  expect(events("A").some(e => e.kind === "question")).toBe(false);
  closeWatcher("c2");
  // next question after spacing window: use a second ticket on worker C
  expect((await (await askMaster("C", "c-3", "q")).json()).master).toBe("unavailable");
});
test("message_ticket notes the sender's own thread; worker event carries from", async () => {
  await assignAs("c2", { id: "c-4", worker: "B", body: "x" }); await claim("B", "c-4");
  await toolAs("c2", "message_ticket", { ticket_id: "c-4", body: "use v2" });
  await waitFor(() => events("B").some(e => e.kind === "message" && e.from === "coordinator" && e.sender === "c2"));
  expect((await sql`SELECT peer FROM messages WHERE kind='note' AND ticket_id='c-4'`).map(r => r.peer)).toEqual(["c2"]);
});
test("CI notes go to the owner of wip/<ticket-id>, else the default coordinator", async () => {
  expect(await ciNoteOwnerFor("wip/c-4")).toBe("c2");
  expect(await ciNoteOwnerFor("wip/c-4-fix")).toBe("c2");
  expect(await ciNoteOwnerFor("wip/g20-final")).toBeNull();
});
```

- [ ] **Step 2: Run** `bun test ts/owner-routing.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** the routing changes listed.
- [ ] **Step 4: Run** `bun test ts/owner-routing.test.ts ts/ask-master.test.ts ts/coordinator-message.test.ts ts/g20-ci.test.ts && bun run typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Route results, questions, notes and chat to the ticket's owner"`

---

### Task 5: Repository-scoped leases across owners

**Files:**
- Modify: `ts/leases.ts` (`normalizeRepo`, `conflictsWith`, `writeLease`, `Conflict`, `ActiveLease`, `leasesHeld`, `suggestion`), `ts/core.ts` (`assign_task` repo parse, `checkLease`, `reassign` lease read), `ts/core.ts` `LeaseConflict` body
- Test: `ts/leases-owner.test.ts`

**Interfaces:**
- Consumes: Task 3 owner, Task 1 `ticket_leases.repo`.
- Produces:
  - `normalizeRepo(raw: unknown): string | null` — `undefined`/`null` → null; strings: trim; `git@host:o/n(.git)`, `ssh://…/o/n(.git)`, `https://host/o/n(.git)`, `<alias>:o/n(.git)`, `o/n` → `o/n`; else the bare name; lower-cased; 1..200 chars of `[a-z0-9._/-]`, else 400 `Invalid repo`.
  - `conflictsWith(db, ticket, worker, paths, related, repo: string | null, owner: string)` → conflicts where (`l.repo IS NULL OR $repo IS NULL OR l.repo = $repo`) and globs overlap; **the same-worker exemption (`l.actor <> worker`) applies only when the leased ticket's owner = `owner`**.
  - `Conflict` gains `owner: string | null`; `writeLease(db, id, worker, paths, repo)`.
  - `checkLease(..., force, ..., owner, callerRole)`: `force` overrides only conflicts whose `owner === owner` (coordinator) or all (admin). Unoverridden conflicts → `LeaseConflict`.
  - LeaseConflict body for a coordinator caller: each conflict with another owner is `{ actor, repo, paths, status, owner_label, ticket: null }`; own conflicts keep `ticket`. `suggestion` names a follow-up only for own leases.

- [ ] **Step 1: Write the failing tests:**

```ts
test("normalizeRepo", () => {
  for (const raw of ["git@github.com:Hairbui76/CC.git", "https://github.com/hairbui76/cc", "github-ssh:hairbui76/cc.git", "hairbui76/cc"])
    expect(normalizeRepo(raw)).toBe("hairbui76/cc");
  expect(normalizeRepo(undefined)).toBeNull();
  expect(() => normalizeRepo("a b")).toThrow(/Invalid repo/);
});
test("different repos do not conflict; a missing repo conflicts with all", async () => {
  await assignAs("A", { id: "a-1", worker: "B", body: "x", paths: ["src/**"], repo: "o/one" });
  expect((await assignAs("c2", { id: "c-1", worker: "C", body: "x", paths: ["src/**"], repo: "o/two" })).status).toBe(200);
  expect((await assignAs("c2", { id: "c-2", worker: "C", body: "x", paths: ["src/a.ts"] })).status).toBe(409);
});
test("another owner cannot use the holder exemption nor force past the lease", async () => {
  const same = await assignAs("c2", { id: "c-3", worker: "B", body: "x", paths: ["src/x.ts"], repo: "o/one" });
  expect(same.status).toBe(409);
  const forced = await assignAs("c2", { id: "c-4", worker: "C", body: "x", paths: ["src/x.ts"], repo: "o/one", force: true });
  expect(forced.status).toBe(409);
  const body = await forced.json();
  expect(body.conflicts[0]).toMatchObject({ actor: "B", repo: "o/one", ticket: null, owner_label: "A" });
});
test("the owner keeps the follow-up exemption and may force over its own lease", async () => {
  expect((await assignAs("A", { id: "a-2", worker: "B", body: "x", paths: ["src/x.ts"], repo: "o/one" })).status).toBe(200);
});
```

- [ ] **Step 2: Run** `bun test ts/leases-owner.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `bun test ts/leases-owner.test.ts ts/leases*.test.ts ts/dashboard-leases.test.ts && bun run typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Leases are per repository and hold across coordinators"`

---

### Task 6: MCP and OAuth for many coordinators, `inbox`, MCP presence

**Files:**
- Modify: `ts/mcp.ts` (`toolsFor`, `instructions`, new `inbox` tool spec), `ts/oauth.ts` (`authorizePost` role filter), `ts/broker.ts` (MCP route ~150-185: pass caller identity/label, record `broker.mcpSeen`), `ts/core.ts` (`inbox` op, `allTools`, coordinator op list), `/v1/me` (`role` from `roleOf`)
- Test: `ts/mcp-multi.test.ts`

**Interfaces:**
- Consumes: Task 1 `roleOf`, `labelOf`; Task 4 `mcpSeen`.
- Produces:
  - `toolsFor(role: "coordinator" | "worker")` and `instructions(role, { actor, label })` — the coordinator text says results/questions of **your** tickets, mentions `inbox`, and asks for `repo` with `paths`.
  - MCP tool `inbox {after?: number}` (coordinator only, not a read tool: it marks delivered): returns `{ results: [{id, worker, status}], questions: [{question_id, ticket_id, worker, body, wait_until}], messages: [Message], cursor: number }` — unacked finished tickets with `owner = me`, open questions on own running tickets, messages `peer = me AND id > after` (marks `delivered_at`), `cursor` = max message id returned or `after`.
  - Every authenticated `/mcp` request sets `broker.mcpSeen.set(actor, Date.now())`.
  - `authorizePost`: after `staticKey`, `auth.roleOf(key.actor)` must be `coordinator` or `worker`, else the same "That token was not accepted." 401 (and `limiter.fail`).
  - `/v1/me`: `role` = `roleOf(actor)`; `coordinator` stays `defaultCoordinator`; `label` = `labelOf(actor)`.

- [ ] **Step 1: Write the failing tests:**

```ts
test("two coordinators connect over MCP at once, each sees only its tickets", async () => {
  const a = await mcpSession(fileToken("A")), c = await mcpSession(c2Token);
  expect((await a.call("list_workers")).status).toBe(200);
  expect((await c.call("list_workers")).status).toBe(200);
  expect((await c.tools()).map(t => t.name)).toContain("inbox");
  expect((await c.tools()).map(t => t.name)).not.toContain("claim_task");
});
test("inbox returns own results, questions and messages once", async () => {
  // c2's ticket finished by B; B asked a question on another running c2 ticket
  const first = await c.call("inbox", {});
  expect(first.results.map(r => r.id)).toEqual(["c-1"]);
  expect(first.questions).toHaveLength(1);
  const again = await c.call("inbox", { after: first.cursor });
  expect(again.messages).toEqual([]);
});
test("an MCP-only owner seen in the last 5 minutes is notified, not unavailable", async () => {
  await c.call("list_tasks");
  expect((await (await askMaster("B", "c-2", "q")).json()).master).toBe("notified");
});
test("OAuth consent refuses admin and CI tokens", async () => {
  expect(await consent(adminToken)).toMatch(/That token was not accepted/);
  expect(await consent(ciToken)).toMatch(/That token was not accepted/);
  expect(await consent(c2Token)).toBe("302");
});
```

- [ ] **Step 2: Run** `bun test ts/mcp-multi.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `bun test ts/mcp-multi.test.ts ts/remote.test.ts ts/code-mode.test.ts && bun run typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "MCP for many coordinators: role tools, inbox and presence"`

---

### Task 7: Dashboard signed in by an admin, acting as admin

**Files:**
- Modify: `ts/dashboard.ts` (`signIn` ~248-265, `liveSession` ~240-246, every `operate(ctx, this.broker.auth.coordinator, …)` ~446-499, `/api/info`, `/api/me`, `POST /api/tickets` owner field), `dashboard/index.html` + `dashboard/app.js` sign-in text only ("Sign in with an admin token")
- Test: `ts/dashboard-admin.test.ts`

**Interfaces:**
- Consumes: Task 1 `adminKey`, `dashboard_sessions.actor/role`; Task 3 admin role in `operate`.
- Produces:
  - `signIn(token)`: accepts `auth.adminKey(token)` only (wave 1); stores `actor`, `role='admin'`, `key_digest`. A coordinator or worker token → 401 "That token was not accepted".
  - `liveSession(cookie)` → `{ actor, role }` when the row's `key_digest` equals the identity's current digest; else null.
  - Dashboard writes call `operate(ctx, session.actor, op, args, "operator")` (admin bypasses owner predicates; audit stays "operator").
  - `POST /api/tickets` accepts optional `owner` (a coordinator ID), default `defaultCoordinator`. No UI change in wave 1.
  - `/api/info` / `/api/me` keep `{actor, label}` = the default coordinator (the UI's "Coordinator card" still means `master` in wave 1) and add `admin: session.actor`.

- [ ] **Step 1: Write the failing tests:**

```ts
test("only an admin token signs in; the master token is refused", async () => {
  expect((await signIn(fileToken("A"))).status).toBe(401);
  expect((await signIn(adminToken)).status).toBe(200);
});
test("admin acts on any owner's ticket, including a revoked coordinator's", async () => {
  await assignAs("c2", { id: "c-9", worker: "B", body: "x" }); await claimAndFinish("B", "c-9");
  cli("revoke", "c2");
  expect((await dashboardPost("/api/tickets/c-9/ack")).status).toBe(200);
});
test("a revoked or rotated admin loses its dashboard session", async () => {
  cli("add-admin", "admin2"); cli("rotate", "admin1");
  expect((await dashboardGet("/api/overview", oldCookie)).status).toBe(401);
});
test("POST /api/tickets assigns for a chosen owner", async () => {
  const r = await dashboardPost("/api/tickets", { id: "d-1", worker: "B", body: "x", owner: "c3" });
  expect((await sql`SELECT owner FROM tickets WHERE id='d-1'`)[0].owner).toBe("c3");
});
```

- [ ] **Step 2: Run** `bun test ts/dashboard-admin.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** Update existing dashboard tests that sign in with the coordinator token to provision an admin with `add-admin` first.
- [ ] **Step 4: Run** `bun test ts/dashboard-admin.test.ts ts/dashboard*.test.ts ts/app-auth.test.ts && bun run typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Dashboard signs in with an admin identity"`

---

### Task 8: Worker adapters and the Claude plugin accept any coordinator

**Files:**
- Modify: `ts/claude-worker.ts:1312-1317,1511-1542`, `ts/codex-worker.ts:1014-1020,1280-1312`, `ts/gemini-worker.ts:2348-2353,2651-2681`, `ts/ask-bridge.ts` (texts :51,:56,:217-230,:573-576), `ts/ask-relay.ts` (descriptions), `ts/worker-policy.ts:29-31`, `ts/claude-headless.ts:107`, `ts/codex-app-server.ts:132`, `ts/gemini-worker.ts:154`, `channel.py` (`assign_task` schema: optional `repo`; `FILES_POLICY` text), `.claude-plugin/plugin.json` (0.20.0 → 0.21.0)
- Test: `ts/worker-multi-coordinator.test.ts`, `channel_tokens_test.py` or the existing channel schema test

**Interfaces:**
- Consumes: Task 4 message events with `from` and `sender`.
- Produces:
  - Adapter message filter: accept when `event.from === "coordinator" || event.from === "operator"`; **when `from` is absent** (old broker), fall back to today's rule (`sender === "operator"` or `sender === this.coordinator`).
  - Steer prefix: `Message from coordinator "${event.sender_label ?? event.sender}" about ticket ${ticket}:` (broker adds `sender_label` in Task 4's event; if absent use `sender`).
  - `checkWorkerRole`: requires `role === "worker"` from `/v1/me`; no comparison with a coordinator ID.
  - Text: "master" → "the coordinator that owns this ticket" (tool name `ask_master` unchanged).

- [ ] **Step 1: Write the failing tests** (unit-level, the adapters' message handler fed synthetic events):

```ts
for (const kind of ["claude", "codex", "gemini"]) {
  test(`${kind}: accepts a message from any coordinator via from`, () => {
    expect(accepts(kind, { kind: "message", from: "coordinator", sender: "c2", peer: "B", ticket_id: "c-1", body: "hi", message_id: 1 })).toBe(true);
  });
  test(`${kind}: old broker events (no from) still accepted from the known coordinator`, () => {
    expect(accepts(kind, { kind: "message", sender: "master", peer: "B", ticket_id: "c-1", body: "hi", message_id: 2 }, { coordinator: "master" })).toBe(true);
    expect(accepts(kind, { kind: "message", sender: "c2", peer: "B", ticket_id: "c-1", body: "hi", message_id: 3 }, { coordinator: "master" })).toBe(false);
  });
}
```

Python: `assign_task` schema accepts `{"repo": "o/n"}` and still rejects unknown keys.

- [ ] **Step 2: Run** `bun test ts/worker-multi-coordinator.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** If the three adapters' filters are not reachable from a test, extract `acceptsMessage(event, coordinator: string | undefined): "operator" | "coordinator" | null` into `ts/worker-policy.ts` and use it in all three.
- [ ] **Step 4: Run** `bun test ts/worker-multi-coordinator.test.ts ts/claude-worker-chat.test.ts ts/codex-worker-steer.test.ts && python3 -m pytest -q channel_tokens_test.py && bun run typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Workers take messages from any coordinator; plugin 0.21.0"`

---

### Task 9: Whole-branch gate and deploy runbook

**Files:**
- Create: `docs/deploy/2026-12-20-multi-coordinator-wave1.md`
- Modify: `README.md` / `README.vi.md` (CLI commands `add-admin`, `add-coordinator`, `rotate`, `revoke`, `list-identities`; roles), `CODEMAP.md` (new files)

**Interfaces:**
- Consumes: Tasks 1–8.

- [ ] **Step 1: Grep check.** `grep -n "defaultCoordinator" ts/*.ts | grep -v test` — every remaining use must be one of: owner backfill, `note()` with no ticket, CI note fallback, `/v1/me` `coordinator` field, `--coordinator-label`, admin default owner in `POST /api/tickets`, `Auth` itself. Any other use is a missed single-coordinator assumption: fix it.
- [ ] **Step 2: Run** `bun run typecheck && bun run test:full --shards 8` — Expected: all pass (record counts in the commit message).
- [ ] **Step 3: Write the runbook**, in order: backup (`pg_dump`, as every goal); stop nothing yet; `git fetch` + checkout on master; **`bun ts/broker.ts add-admin owner --database-url-file ~/.ticket-channel/database.url`** (every identity CLI command runs `migrate()` itself first, so migration 20 is applied here, before the new broker starts; the old broker keeps running meanwhile — the migration is additive); store the printed admin token in the owner's password manager; restart `ticket-broker`; sign in to the dashboard with the admin token; plugin cache update + `/mcp` reconnect for Claude workers; restart Codex/Gemini adapters; `add-coordinator` for the owner's claude.ai connector; smoke: two MCP sessions (`master` + new) assign to the same worker, overlapping `paths` with the same `repo` → 409; rollback = previous commit + DB restore (migration 20 is additive; an old broker ignores the new columns, but dashboard sessions were wiped).
- [ ] **Step 4: Commit** `git commit -m "Multi-coordinator wave 1: docs and deploy runbook"`
