# Passwords for people and an Identities tab — design

Date: 2026-12-22 · Status: draft for approval · Builds on: [multi-coordinator wave 1](2026-12-20-multi-coordinator-design.md) (deployed 21/12, `227967f`)

## Intent

Since wave 1, every person signs in by pasting a 64-character token, on two pages: the dashboard sign-in
and the OAuth consent page that the claude.ai / Claude Desktop connector opens ("Connect to Ticket
Channel"). The owner wants **people to sign in with an ID and a password they choose**, and wants to
manage identities (tokens, accounts and passwords) **from the dashboard** instead of the VM's CLI.

Tokens stay, but only for machines: worker adapters, the `master` watcher on the VM, CI, apps, and MCP
clients that send a fixed `Authorization: Bearer` header (Claude Code, Codex).

## Decisions already made (owner)

- People sign in with **ID + password, password only**. The two sign-in pages (dashboard, OAuth consent)
  no longer accept a token.
- People set their own password (it is chosen, not generated). The admin chooses their own on the dashboard;
  a coordinator's password is set (and later reset) by the admin on the Identities tab and handed to that
  person; coordinators change it themselves only once they can sign in to the dashboard (a later wave).
  (Owner, 22/12: option A.)
- The dashboard gets an **Identities** tab for the admin: list identities, create them, rotate tokens,
  revoke, set or reset passwords.
- Machine access keeps tokens: static `Bearer` on `/v1` and `/mcp`, worker/CI/app tokens, file tokens.
- Passwords are at least 8 characters (at most 256, counted after NFC, not trimmed). (Owner, 22/12:
  minimum 8, not 12.)

## Goals

1. **Passwords.** Admin and coordinator identities can hold a password. Stored as an argon2id hash
   (`Bun.password.hash`, default parameters), never in clear, never logged. Length 8..256 characters
   (any characters, no composition rules; trimmed of nothing; normalized to Unicode NFC before
   counting, hashing and verifying). An identity without a password cannot
   sign in on the two pages. Workers never hold passwords.
2. **Sign-in by password.** The dashboard sign-in page and the OAuth consent page ask for **ID** and
   **password**. On the dashboard only admins are accepted (unchanged in this release); on the consent
   page only coordinators are accepted (workers connect with their token through adapters; the consent
   page no longer serves them — release note), admins are not. A wrong ID, a wrong
   password, a revoked identity, a role not allowed on that page and an identity without a password all
   answer the same generic refusal ("ID or password not accepted").
3. **Change own password.** A signed-in admin opens "Change password" (old password, new password twice).
   Success ends **every other** dashboard session and every password-based OAuth grant of that identity;
   the current session continues.
4. **Admin sets or resets a password** for any admin or coordinator from the Identities tab (no old
   password needed). It ends that identity's dashboard sessions and password-based OAuth grants.
5. **CLI recovery.** `bun ts/broker.ts set-password <id>` (same flags as the other identity commands)
   reads the password twice from the terminal without echo, or once from stdin with `--stdin`; it is how
   the first admin gets a password and how a locked-out admin recovers. `add-admin` and
   `add-coordinator` gain `--password` prompting (optional; without it the identity has no password).
6. **Identities tab (admin only).** One table of every identity: ID, role, label, source (file / db /
   oauth-config), state (live / revoked), password set (yes / no, and when it was changed), online now
   (pinned session, last seen), open tickets it owns or runs. Actions:
   - **New identity**: role (coordinator / worker / admin), ID, label, optional initial password. The
     token is shown **once** in a dialog with a copy button and a warning; it is never retrievable later.
   - **Rotate token**: new token shown once; ends the identity's token-based access (static bearer,
     token-based OAuth grants, pin) as the CLI `rotate` does. Password sessions survive a token rotation.
   - **Set / reset password** (goal 4).
   - **Reset session** (the existing `POST /api/actors/<id>/reset-session`): this also closes the wave-1
     gap where DB coordinators had no reset button.
   - **Revoke**: confirmation by typing the ID; ends everything (token, password, sessions, grants, pin),
     as the CLI `revoke` does.
   The same refusals as the CLI apply: the `--coordinator` actor (`master`) cannot be revoked or rotated,
   the last live admin cannot be revoked, ID clashes are refused.
7. **Every action is audited** as an event (`identity_issued`, `identity_rotated`, `identity_revoked`,
   `password_set`, `password_changed`) with the acting admin, never the secret.

## Non-goals

- Coordinators signing in to the dashboard (scoped coordinator view) — still a later wave; their
  password is used on the consent page only for now.
- Usernames separate from identity IDs; email; password reset by email; two-factor authentication.
- Replacing machine tokens with passwords.
- Setting up a worker machine from the UI (the "node agent" idea) — issuing a worker identity here only
  creates the identity and shows its token, as `add-worker`/`add-coordinator` do.

## Anti-goals

- **The admin locked out.** Deploying this must not leave the owner without a way in: `set-password owner`
  runs before the new broker starts (runbook), and the CLI always works from the VM.
- A password or token appearing in logs, events, API responses after creation, or the browser's storage.
- A failed-sign-in limit that lets anyone on the internet lock every person out indefinitely.
- An old password, a rotated token or a revoked identity still opening anything.

## Approaches considered

- **Password columns on `identities` (chosen).** One identity = one person or machine; a password is an
  optional second credential on the same row. Small, fits wave 1's store and reload.
- **A separate users table mapping people to identities.** Rejected: one person per identity is the
  model today; it adds a layer with no current need.
- **Keep tokens accepted on the sign-in pages too.** Rejected by the owner.

## Design

### Storage (migration 21)

- `identities.password_hash text` (null = no password) and `identities.password_changed_at timestamptz`.
- File-token actors (`master`, file workers) have no `identities` row today. Setting a password on
  `master` creates a row for it with `key_digest` NULL and the role from the file, without changing how
  its token loads (the same mechanism `revoke` already uses for file actors' rows). Workers never get
  passwords (refused).
- Migration 21 deletes every existing dashboard session (they were opened with a pasted token); after the
  deploy everyone signs in with a password. *(My call.)*
- Password-based dashboard sessions and OAuth grants record how they were created
  (`credential = 'password'`, plus the identity's `password_changed_at` at creation) so that a password
  change or reset ends exactly those. Token-pasted OAuth grants created before this release keep working
  until their token is rotated (they are bound to the key digest, as today).

### Sign-in

- Both pages post `{id, password}`. Verification: look up the live identity (case-folded ID), check the
  role allowed on that page, `Bun.password.verify`. When the ID is unknown or has no password, still run
  one `Bun.password.verify` against a fixed dummy hash so response time does not reveal which IDs exist.
- Limits: keep the per-address gate already used by these pages; add a limit per **(ID, client
  address)** pair (10 failures in 15 minutes → that pair refuses sign-in for 15 minutes, answered with the
  same generic refusal plus a retry hint), so a stranger guessing an ID locks only their own address,
  never the person. The client address is the one the trusted-proxy logic already resolves. Limiter state
  lives in memory (a broker restart clears it) and `set-password`/a password reset clears that ID's
  entries. The existing global limiter, which lets any 10 failures lock all sign-ins, must no longer apply
  to password sign-in (it would let anyone lock the owner out). *(Builder-check answer; my call.)*
- A successful dashboard sign-in stores the session with `actor`, `role`, `credential='password'` and
  the `password_changed_at` it saw; `liveSession` rejects it once the identity is revoked or its
  `password_changed_at` differs.
- OAuth consent issues the code and tokens with the same binding (identity + `password_changed_at`);
  `verifyAccess` and refresh reject them after a password change or revoke.

### Change and reset

- `POST /api/me/password {old, new}` (admin session): verify `old`, store the new hash, set
  `password_changed_at`, end the identity's other sessions and its password-based grants in the same
  transaction, keep the caller's session (re-bound to the new `password_changed_at`), `NOTIFY
  identities_changed`.
- `POST /api/identities/<id>/password {new}` (admin): same without `old`; ends all that identity's
  password sessions and grants (including the admin's own if it targets itself; then the UI asks to sign
  in again).
- CLI `set-password <id>`: same as the admin reset.

### Identities API (admin session, `X-Ticket-Dashboard: 1`)

- `GET /api/identities` — the table in goal 6.
- `POST /api/identities {id, role, label?, password?}` → `{token}` once.
- `POST /api/identities/<id>/rotate` → `{token}` once.
- `POST /api/identities/<id>/revoke`.
- `POST /api/identities/<id>/password {new}`.
- Existing `POST /api/actors/<id>/reset-session`.
These call the same functions as the CLI (`issueIdentity`, `rotateIdentity`, `revokeIdentity`, the new
`setPassword`) so the CLI and the dashboard cannot drift. Responses carrying a token are `no-store`.

### Dashboard UI

- New **Identities** tab, admin only, in the existing style (table on desktop, cards on phone, no
  horizontal page scroll). Token dialog: monospace token, copy button, "shown once" warning, closing it
  clears the value from the page.
- "Change password" in the account menu (top bar).
- Sign-in page: ID and password fields (`autocomplete="username"` / `"current-password"`), so browsers and
  password managers can store them. The consent page the same.

### Rollout

- Runbook: backup → migrate → `set-password owner` (and for each person who uses the connector, e.g.
  `owner-web`) **before** restarting the broker; after restart the token-paste sign-in is gone. A spare
  admin with a password is recommended.
- Existing connector grants (pasted-token OAuth) keep working; reconnecting later uses the password.
- Rollback to `227967f`: the old broker ignores the new columns; people sign in with tokens again.

## Constraints

- Postgres migrations are append-only; this adds version 21.
- Wire compatibility for machines: `/v1/*`, static `/mcp` bearer, worker/CI/app tokens unchanged.
- Tests per R12–R14: sign-in, limits, invalidation on change/reset/revoke, and admin-only access to every
  Identities endpoint are security tests and each needs one; no UI copy tests.

## Left to the builder

- Exact column names and how session/grant rows record the password binding.
- Table layout, dialogs and confirm wording within the dashboard's existing style.
- Whether `GET /api/identities` joins tickets/pins in one query or several.
- The dummy-hash mechanism for constant-time refusals.

## Addendum (22/12): deleting a revoked identity

Owner decision (option B): a **revoked DB identity with no history** can be deleted for good, which
frees its ID. "Hiding" deleted rows (option A) was rejected.

- Allowed only when all hold: source `db` (file-token and OAuth-config actors are refused — remove
  their token file or config and restart the broker); state revoked; no ticket with `owner` or `worker` = the ID; no
  message with `peer` or `sender` = the ID; no event with `actor` = the ID; no `actor_usage` /
  `usage_samples` row for it. Otherwise 409 naming the first reason (e.g. "has 3 tickets").
- Effect, in one transaction under the identity lock: delete the `identities` row, its
  `oauth_tokens` / `oauth_codes`, `dashboard_sessions`, `actor_sessions`,
  `released_sessions` and model-config rows; write an `identity_deleted` event `{id, by}` (actor = the
  admin); `NOTIFY identities_changed`. Events written by admins about the ID (`identity_issued`,
  `identity_revoked`, …) stay.
- Its `revoked_keys` rows are **kept** (ruling after review): they hold only digests and a re-issued ID
  gets a new random token, while deleting them would let a leftover or restored token file in again.
  A leftover file whose digest is in `revoked_keys` is no clash with a DB identity of the same ID, at
  the strict start as on a reload.
- API: `POST /api/identities/<id>/delete {confirm: <id>}` (admin, `X-Ticket-Dashboard: 1`); CLI
  `delete-identity <id>` (same rules). `GET /api/identities` adds `deletable: boolean` and
  `delete_blocker: string | null` per row.
- UI: revoked rows get a **Delete…** action; disabled with the blocker as its hint when not deletable;
  the dialog requires typing the ID.
