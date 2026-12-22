# Passwords and Identities tab Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** People (admin, coordinators) sign in to the dashboard and the OAuth consent page with ID + password only, and the admin manages identities, tokens and passwords from a new dashboard tab.

**Architecture:** Passwords live on `identities` rows (argon2id hash + `password_changed_at`). A password-based session or OAuth grant stores a *password marker* — `digest("pw\n" + id + "\n" + password_changed_at ISO)` — in the existing `key_digest` column; `Auth` keeps each identity's current marker from the NOTIFY reload, so a password change, reset or revoke ends exactly those sessions and grants without new session/grant columns. The Identities API calls the same functions as the CLI.

**Tech Stack:** Bun 1.4 (`Bun.password`), TypeScript, Postgres, `bun:test` + `ts/testing.ts`, plain-JS dashboard (`dashboard/*.js`).

**Spec:** `docs/superpowers/specs/2026-12-22-passwords-identities-ui-design.md`

## Global Constraints

- One new migration: **version 21** in `ts/db.ts`: `ALTER TABLE identities ADD COLUMN password_hash text, ADD COLUMN password_changed_at timestamptz; DELETE FROM dashboard_sessions;`.
- Password length **12..256** characters (JS string length of code points), no other rules, not trimmed. Hash: `Bun.password.hash(pw, { algorithm: "argon2id" })`.
- Sign-in refusal text on both pages: **"ID or password not accepted"** (identical for unknown ID, wrong password, no password, revoked, wrong role).
- Limit: **10 failures in 15 minutes per (case-folded ID, client address) → 15-minute refusal** for that pair, with a retry hint; in memory; cleared for an ID by `set-password`/reset. The global `SignInLimiter` no longer counts password sign-ins.
- Dashboard sign-in accepts **admins** only; OAuth consent accepts **coordinators** only.
- Workers never get passwords (`setPassword` refuses role `worker`, file workers included).
- `master` (the `--coordinator` file actor) may get a password; still cannot be revoked or rotated.
- Responses that carry a token: `cache-control: no-store`; tokens and passwords never in events, logs or later responses.
- Audit events: `identity_issued`, `identity_rotated`, `identity_revoked`, `password_set`, `password_changed` with `by` = acting admin (or `cli`), never secrets.
- Plugin/server version → **0.22.0**; release notes only in `CHANGELOG.md` / `CHANGELOG.vi.md`.
- Tests per R12–R14; gate per task: `bun test <task files>` + `bun run typecheck`; full suite once in Task 6. `TEST_DATABASE_URL=postgres://test:test@127.0.0.1:55432/postgres`.
- Commits: plain subject line, **no Co-Authored-By or AI attribution**. Never assign anything to Gemini workers (owner rule).

## Review Focus

1. **A file actor with a password row** (`master` + an `identities` row with `key_digest` NULL, `revoked_at` NULL) must not be treated as an ID clash by `applyIdentities` at start or reload, and its file token must keep working. Test in Task 1.
2. **Timing of refusals**: an unknown ID must still run one argon2 verify (dummy hash) — assert the code path is taken (spy/counter), not wall-clock. Test in Task 2.
3. **Self password change keeps the caller signed in** while every other session of that admin ends. Test in Task 2.
4. **Old pasted-token OAuth grants** (created before this release, bound to a key digest) keep working after deploy until the token rotates; new consent only by password. Test in Task 3.
5. **Admin-only**: every `/api/identities*` and password endpoint refuses a missing session (401) and a missing `X-Ticket-Dashboard` header (403), and no response other than create/rotate ever contains a token. Test in Task 4.

---

### Task 1: Password store, markers in `Auth`, CLI `set-password`

**Files:**
- Create: `ts/passwords.ts`
- Modify: `ts/db.ts` (migration 21), `ts/identities.ts` (`loadIdentities` selects `password_changed_at`, password-only rows for file actors; `issueIdentity` optional password), `ts/auth.ts` (markers), `ts/broker.ts` (CLI)
- Test: `ts/passwords.test.ts`

**Interfaces:**
- Produces (`ts/passwords.ts`):
  - `validatePassword(pw: unknown): string` — throws `RequestError(400, "Password must be 12 to 256 characters")`.
  - `hashPassword(pw: string): Promise<string>`; `verifyPassword(pw: string, hash: string | null): Promise<boolean>` (null → verifies against a fixed dummy hash and returns false; exposes `dummyVerifies()` counter for tests).
  - `passwordMarker(id: string, changedAt: Date): string` = `digest("pw\n" + id + "\n" + changedAt.toISOString())`.
  - `setPassword(sql: Sql, auth: Auth, id: string, pw: string, by: string): Promise<{ marker: string }>` — one transaction under the identity lock: refuses unknown/revoked IDs (404) and workers (400 "Workers have no password"); for a file coordinator/admin without a row inserts `{id, role, key_digest: NULL}`; sets hash and `password_changed_at = now()`; deletes `dashboard_sessions` and revokes `oauth_tokens`/unused `oauth_codes` whose `key_digest` equals the previous marker; writes event `password_set` (or `password_changed` when `by === id`); `NOTIFY identities_changed`; returns the new marker.
  - `readPasswordHash(sql, id): Promise<{ hash: string | null; role: Role | null; live: boolean }>` (case-folded lookup).
- Produces (`Auth`): `passwordMarkerOf(actor): string | undefined`; `credentialLive(actor, keyDigest): boolean` (= static key of that actor, or its current password marker); `applyIdentities` accepts rows with `key_digest` NULL for file actors (no clash) and records markers from `password_changed_at` for live rows that have a password (the row needs a `has_password` flag from `loadIdentities`).
- CLI: `set-password <id>` (tty: prompt twice without echo; `--stdin`: one line), `add-admin`/`add-coordinator --password` (prompt) — all run `migrate()` first, print nothing secret.

- [ ] **Step 1: Write failing tests** in `ts/passwords.test.ts`:

```ts
test("validatePassword bounds", () => {
  expect(() => validatePassword("short")).toThrow(/12 to 256/);
  expect(validatePassword("a".repeat(12))).toBe("a".repeat(12));
  expect(() => validatePassword("a".repeat(257))).toThrow(/12 to 256/);
});
test("setPassword stores argon2id, bumps the marker and ends sessions bound to the old marker", async () => {
  const first = await setPassword(sql, auth, "owner", "correct horse battery", "cli");
  const [row] = await sql`SELECT password_hash FROM identities WHERE id='owner'`;
  expect(row.password_hash.startsWith("$argon2id$")).toBe(true);
  await sql`INSERT INTO dashboard_sessions(session_digest,key_digest,expires_at,actor,role) VALUES ('s1',${first.marker},now()+interval '1 day','owner','admin')`;
  const second = await setPassword(sql, auth, "owner", "another long password", "cli");
  expect(second.marker).not.toBe(first.marker);
  expect((await sql`SELECT count(*)::int n FROM dashboard_sessions WHERE session_digest='s1'`)[0].n).toBe(0);
});
test("workers get no password; a file coordinator gets a password-only row and keeps its token", async () => {
  await expect(setPassword(sql, auth, "B", "long enough password", "cli")).rejects.toMatchObject({ status: 400 });
  await setPassword(sql, auth, "A", "long enough password", "cli");
  const { rows, revoked } = await loadIdentities(sql);
  auth.applyIdentities(rows, revoked);            // no clash throw
  expect(auth.staticKey(fileToken("A"))?.actor).toBe("A");
  expect(auth.passwordMarkerOf("A")).toBeDefined();
});
test("verifyPassword with no hash runs the dummy verify", async () => {
  const before = dummyVerifies();
  expect(await verifyPassword("whatever-long-pw", null)).toBe(false);
  expect(dummyVerifies()).toBe(before + 1);
});
```
Plus one CLI test: `set-password owner --stdin` with a piped password sets the hash and prints nothing containing it.

- [ ] **Step 2: Run** `bun test ts/passwords.test.ts` — Expected: FAIL (module missing).
- [ ] **Step 3: Implement** the interfaces above.
- [ ] **Step 4: Run** `bun test ts/passwords.test.ts ts/identities.test.ts ts/identities-live.test.ts && bun run typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Passwords on identities: argon2id store, markers in Auth, CLI set-password"`

---

### Task 2: Dashboard sign-in by password, change and reset

**Files:**
- Create: `ts/password-limiter.ts`
- Modify: `ts/dashboard.ts` (`signIn`, `liveSession`, new `POST /api/me/password`, `POST /api/identities/<id>/password`)
- Test: `ts/dashboard-password.test.ts`

**Interfaces:**
- Consumes: Task 1 (`readPasswordHash`, `verifyPassword`, `setPassword`, `Auth.passwordMarkerOf`, `credentialLive`).
- Produces:
  - `class PasswordLimiter { check(id: string, address: string, now?: number): number | null /* retry-after s */; fail(id, address, now?); clear(id) }` — 10 failures / 15 min per (lower(id), address) → 15 min block.
  - `POST /api/session {id, password}` → 200 + cookie for a live **admin** with a password; session row `key_digest = marker`, `role='admin'`. Any refusal → 401 `{"error":"ID or password not accepted"}`; blocked pair → 429 with `retry_after`. `{token}` bodies → 400 "Sign in with your ID and password".
  - `liveSession`: live while `auth.roleOf(actor) === "admin"` and `row.key_digest === auth.passwordMarkerOf(actor)`.
  - `POST /api/me/password {old, new}` → verifies `old`; `setPassword(..., by = actor)`; then re-binds **the caller's** session row to the new marker (same transaction or immediately after, before responding); other sessions ended by `setPassword`. 401 wrong old password.
  - `POST /api/identities/<id>/password {new}` (admin) → `setPassword(..., by = admin)`; clears the limiter for that ID.

- [ ] **Step 1: Write failing tests**:

```ts
test("admin signs in with ID and password; token bodies and wrong passwords are refused alike", async () => {
  expect((await signIn({ id: "owner", password: PW })).status).toBe(200);
  expect(await (await signIn({ id: "owner", password: "wrong password!!" })).json()).toEqual({ error: "ID or password not accepted" });
  expect(await (await signIn({ id: "nobody", password: PW })).json()).toEqual({ error: "ID or password not accepted" });
  expect(await (await signIn({ id: "owner-web", password: COORD_PW })).json()).toEqual({ error: "ID or password not accepted" }); // coordinator
  expect((await signIn({ token: adminToken })).status).toBe(400);
});
test("10 failures block that ID from that address only", async () => {
  for (let i = 0; i < 10; i++) await signIn({ id: "owner", password: "bad password xx" }, "203.0.113.9");
  expect((await signIn({ id: "owner", password: PW }, "203.0.113.9")).status).toBe(429);
  expect((await signIn({ id: "owner", password: PW }, "198.51.100.7")).status).toBe(200);
});
test("changing my password keeps this session and ends my other sessions", async () => {
  const a = await cookieFor("owner", PW), b = await cookieFor("owner", PW);
  expect((await post("/api/me/password", { old: PW, new: PW2 }, a)).status).toBe(200);
  expect((await get("/api/overview", a)).status).toBe(200);
  expect((await get("/api/overview", b)).status).toBe(401);
});
test("admin reset ends the target's password sessions", async () => {
  const other = await cookieFor("owner2", PW);
  expect((await post("/api/identities/owner2/password", { new: PW2 }, adminCookie)).status).toBe(200);
  expect((await get("/api/overview", other)).status).toBe(401);
});
```
(Sign-in requests from a test address use the trusted-proxy `X-Forwarded-For` path the harness already supports, or the limiter is unit-tested directly — the builder picks.)

- [ ] **Step 2: Run** `bun test ts/dashboard-password.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** Existing dashboard tests that sign in with an admin token switch to `set-password` + `{id, password}` sign-in via a shared helper in `ts/testing.ts`.
- [ ] **Step 4: Run** `bun test ts/dashboard-password.test.ts ts/dashboard*.test.ts ts/app-auth.test.ts && bun run typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Dashboard: sign in with ID and password; change and reset passwords"`

---

### Task 3: OAuth consent by ID and password

**Files:**
- Modify: `ts/oauth.ts` (`consent` form, `authorizePost`, `verifyAccess`, refresh/code grants)
- Test: `ts/oauth-password.test.ts`

**Interfaces:**
- Consumes: Task 1 (`readPasswordHash`, `verifyPassword`, `credentialLive`, `passwordMarkerOf`), Task 2 (`PasswordLimiter`).
- Produces: consent page fields `id` (`autocomplete="username"`) and `password` (`autocomplete="current-password"`); accepts live **coordinators** with a password; code/tokens stored with `key_digest = marker`; `verifyAccess` and both grants check `auth.credentialLive(row.actor, row.key_digest)` instead of `auth.hasKey(row.key_digest)`. The refusal text on the page is "ID or password not accepted"; a posted `actor_token` field is ignored (refused like an empty form).

- [ ] **Step 1: Write failing tests**:

```ts
test("consent with a coordinator's ID and password issues a grant; admin, worker and token are refused", async () => {
  expect(await consent({ id: "owner-web", password: COORD_PW })).toBe(302);
  expect(await consentText({ id: "owner", password: PW })).toContain("ID or password not accepted");
  expect(await consentText({ actor_token: coordToken })).toContain("ID or password not accepted");
});
test("a password change ends the password grant; an old token grant survives until rotate", async () => {
  const pwGrant = await fullFlow({ id: "owner-web", password: COORD_PW });
  const tokenGrant = await legacyGrantFor("owner-web");   // inserted with the static key digest, as before this release
  await setPassword(sql, auth, "owner-web", "brand new password", "owner");
  await waitFor(async () => (await mcpWith(pwGrant.access)).status === 401);
  expect((await mcpWith(tokenGrant.access)).status).toBe(200);
  cli("rotate", "owner-web");
  await waitFor(async () => (await mcpWith(tokenGrant.access)).status === 401);
});
```

- [ ] **Step 2: Run** `bun test ts/oauth-password.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** Update `ts/remote.test.ts` consent helpers to the password form.
- [ ] **Step 4: Run** `bun test ts/oauth-password.test.ts ts/remote.test.ts ts/mcp-multi.test.ts && bun run typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "OAuth consent: coordinators connect with ID and password"`

---

### Task 4: Identities API (admin)

**Files:**
- Modify: `ts/dashboard.ts` (routes), `ts/identities.ts` (`listIdentities` for the API; audit events in issue/rotate/revoke when called with an admin `by`)
- Test: `ts/dashboard-identities.test.ts`

**Interfaces:**
- Consumes: Tasks 1–2; existing `issueIdentity`, `rotateIdentity`, `revokeIdentity`, `POST /api/actors/<id>/reset-session`.
- Produces (admin session + `X-Ticket-Dashboard: 1`):
  - `GET /api/identities` → `{ identities: [{ id, role, label, source: "file"|"db"|"oauth-config", state: "live"|"revoked", revoked_at, has_password, password_changed_at, online, last_seen_at, open_tickets }] }` (`open_tickets` = queued/running/blocked owned or worked by it).
  - `POST /api/identities {id, role, label?, password?}` → 201 `{ id, token }` (no-store).
  - `POST /api/identities/<id>/rotate` → `{ id, token }` (no-store).
  - `POST /api/identities/<id>/revoke {confirm: <id>}` → 200; `confirm` must equal the ID (400 otherwise).
  - Audit events as in Global Constraints.

- [ ] **Step 1: Write failing tests**:

```ts
test("every identities route needs an admin session and the dashboard header", async () => {
  for (const [m, p] of routes) {
    expect((await call(m, p, { cookie: null })).status).toBe(401);
    expect((await call(m, p, { header: false })).status).toBe(403);
  }
});
test("create shows the token once; list never shows tokens or hashes", async () => {
  const r = await post("/api/identities", { id: "phuong", role: "coordinator", label: "Phương", password: PW3 });
  expect(r.status).toBe(201); expect(r.headers.get("cache-control")).toBe("no-store");
  const { token } = await r.json(); expect(token).toMatch(/^[a-f0-9]{64}$/);
  const list = await (await get("/api/identities")).text();
  expect(list).not.toContain(token); expect(list).not.toContain("$argon2");
  expect(JSON.parse(list).identities.find(i => i.id === "phuong")).toMatchObject({ role: "coordinator", has_password: true, state: "live" });
});
test("revoke needs the typed ID; master and the last admin are refused; events are written without secrets", async () => {
  expect((await post("/api/identities/phuong/revoke", { confirm: "x" })).status).toBe(400);
  expect((await post("/api/identities/phuong/revoke", { confirm: "phuong" })).status).toBe(200);
  expect((await post("/api/identities/master/revoke", { confirm: "master" })).status).toBe(409);
  const ev = await sql`SELECT kind, data FROM events WHERE kind LIKE 'identity_%' OR kind LIKE 'password_%'`;
  expect(JSON.stringify(ev)).not.toMatch(/[a-f0-9]{64}|\$argon2/);
});
```

- [ ] **Step 2: Run** `bun test ts/dashboard-identities.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `bun test ts/dashboard-identities.test.ts ts/identities*.test.ts && bun run typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Dashboard API: manage identities, tokens and passwords"`

---

### Task 5: Dashboard UI — sign-in, Identities tab, change password

**Files:**
- Create: `dashboard/identities.js`, `dashboard/identities.css`
- Modify: `dashboard/index.html` (sign-in fields, tab link `#identities` shown to admins, view section, account-menu "Change password"), `dashboard/app.js` (mount, sign-in submit `{id,password}`), `dashboard/dev/mock-server.mjs` (the new routes with fixtures)
- Test: `ts/dashboard-identities-ui.test.ts` (pure helpers only)

**Interfaces:**
- Consumes: Task 2 and Task 4 routes.
- Produces `createIdentitiesUI(api, h)` with pure helpers exported for tests: `identityRows(list)` (sort: admins, coordinators, workers; then ID), `actionsFor(identity, { defaultCoordinator, liveAdmins })` returning a subset of `["rotate","password","reset","revoke"]` (`reset` = the existing reset-session endpoint, for live identities; no rotate/revoke for `master`; no revoke for the last live admin; no password for workers; nothing for revoked rows), `passwordError(pw, again)` ("Use 12 to 256 characters" / "The two passwords differ" / null).
- UI rules: table on desktop, cards ≤ 1000px; token dialog with monospace token, Copy button, "Shown once — store it now", closing clears it from the DOM; revoke dialog requires typing the ID; no horizontal page scroll at 390px.

- [ ] **Step 1: Write failing tests** for the three helpers (assert the exact rules above, e.g. `actionsFor({id:"master",role:"coordinator",source:"file"}, {defaultCoordinator:"master", liveAdmins:2})` excludes `rotate` and `revoke`; `actionsFor({id:"owner",role:"admin"},{liveAdmins:1})` excludes `revoke`; workers exclude `password`).
- [ ] **Step 2: Run** `bun test ts/dashboard-identities-ui.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** the UI and mock routes.
- [ ] **Step 4: Run** `bun test ts/dashboard-identities-ui.test.ts ts/dashboard*.test.ts && bun run typecheck` — Expected: PASS. Then open the mock dashboard in Chromium (playwright-core, `/usr/bin/google-chrome`) at 1400×1000 and 390×844: sign in, open Identities, create, rotate (token dialog), set password, revoke dialog; record "no horizontal overflow" and attach screenshot paths in the report.
- [ ] **Step 5: Commit** `git commit -m "Dashboard UI: password sign-in, Identities tab, change password"`

---

### Task 6: Docs, version, runbook, full suite

**Files:**
- Create: `docs/deploy/2026-12-22-passwords-identities.md`
- Modify: `README.md`, `README.vi.md` (sign-in by password, Identities tab, `set-password`), `CHANGELOG.md`, `CHANGELOG.vi.md` (0.22.0 entry, incl. release note: workers no longer use the consent page; dashboard sessions end at deploy), `.claude-plugin/plugin.json` + `SERVER_VERSION` (0.22.0), `CODEMAP.md`

- [ ] **Step 1:** Runbook in order: backup (`pgenv` as in the wave-1 runbook) → checkout release → `set-password owner` and `set-password owner-web` (migration 21 runs here) → restart broker → sign in as `owner` with the password → check the Identities tab lists every actor → reconnect the claude.ai connector with `owner-web` + password → rollback notes (`227967f`: old broker ignores the new columns; people sign in with tokens again; sessions were wiped).
- [ ] **Step 2:** `bun run typecheck && bun run test:full --shards 8` — Expected: all pass (record counts; the known flaky `ts/claude-worker-continue.test.ts` may be re-run alone).
- [ ] **Step 3: Commit** `git commit -m "Passwords and Identities tab: docs, 0.22.0 and deploy runbook"`
