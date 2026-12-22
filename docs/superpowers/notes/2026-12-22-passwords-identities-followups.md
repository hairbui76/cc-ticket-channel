# Passwords and Identities tab: rulings and follow-ups

Spec: docs/superpowers/specs/2026-12-22-passwords-identities-ui-design.md · Plan: docs/superpowers/plans/2026-12-22-passwords-identities.md · Runbook: docs/deploy/2026-12-22-passwords-identities.md

Kept from the execution ledger: every decision taken during implementation, and every finding deferred.

## Rulings

- Task 1: review Important 1 (file worker can get live marker) → fix round 1 (resume ab5908de41b0ae347). Ruling: folded minor 2 (marker equality assertion) into the fix — same lines, one assertion — cost: none.
- Task 2: Ruling (I2): Unix-socket peers are local-only → take client address from CF-Connecting-IP else right-most XFF; unresolvable → no shared-pair counting, gate only, log once — cost if wrong: a local non-proxy process on the socket could spoof addresses (it is already trusted with full broker access).
- Task 2: Ruling: folded minor 1 (verifyAdmin requires stored.live) into fix round 1 — same function, security, one condition — cost: none.
- Task 3: review Important 1 (verifyCoordinator/verifyAdmin + limitAddress duplicated) → fix round 1 (resume a307ae6351f0343b6). Ruling: folded minors (delete dead SignInLimiter + imports; two missing refusal tests) — they touch exactly the code being deduplicated — cost: none.
- Task 5: review Important 1 (header chip names coordinator not signed-in admin) → fix round 1 (resume a7286112cc9590cf7). Ruling: folded minors 1-5 (maxlength vs code points, mock case-fold, endpoint guard incl. identities.js, test finally, self-revoke warning) — all in this task's own files, small — cost: none. Carry → T6: run the UI once against the real broker (sign in; wrong current password on change).
- Final fix wave scope: I1, I2, I3 + runbook (step 9.4 required, script variant reads twice, set-password from separate worktree before ff, rollback notes), NFC-normalize passwords (Ruling: do now, before any hash exists — cost: none), consent ID trim, change-own-password expected-marker 409, gate shared with token refresh note, README 0.21.0 stale line. Deferred to later: last-admin-with-no-password rule, kept-session brief 401, token lost on DB blip, rename-actor EVENT_DATA_KEYS, import cycle, IPv6 keys, mock limiter.

## Deferred findings

- Task 1: minor (deferred): add-admin/add-coordinator --password writes no password_set event (→ T4 audit); dummy hash lazy (→ T2 warm at serve start); passwords.ts↔identities.ts import cycle (IDENTITY_LOCK leaf module); TTY readNewPassword untested; CODEMAP (→ T6).
- Task 2: minor (deferred): argon2 inside the global gate bound (flood delays sign-in; deploy-docs note → T6); /api/me/password response can hang while DB down (bounded wait); admin self-reset via reset route ends own session (T5 routes self-change to /api/me/password); limiter pruning drops blocked pairs at 5000+ (negligible); test gaps (reload-lag path, wrong-old-password limit).
- Task 2: minor (deferred → T6 docs/fix): socket path — malformed XFF disables limit (take right-most valid entry, or refuse); README/log say "per-address gate" but only the global in-flight cap applies without an address; README caveat: socket proxy must set or strip CF-Connecting-IP.
- Task 3: minor (deferred, note only): refresh in the reload window after a password change still mints tokens that die at verifyAccess after reload (same lag as static tokens).
- Task 4: minor (deferred → final review triage): rename-actor EVENT_DATA_KEYS lacks id/by for identity_*/password_* events; token lost if reload throws after commit (catch, still return 201) also resetPassword; listIdentities role fallback duplicates Auth rule; label message duplicated; missing tests (revoke file worker via API; concurrent issue 409); order-dependent tests.
- Task 5: minor (deferred): mock limiter keyed on raw body.id (mock only).
- Task 6: minor (deferred → final review/fix wave): runbook step 3 pathspec missing claude-headless/codex-app-server/ask-bridge/ask-relay; script variant reads password once (read twice); rollback: identities revoked under old code keep old password → need set-password after redeploy; step 4 expected output; optional set-password from separate worktree before ff; TCP vs socket malformed-XFF difference note.
- Final fix wave: d52e2e0..6feb0e5 — all addressed; full suite 1753/0/1. Residual minor: runbook "Unchanged" bullet says no daemon-reload while step 5 may need it (prod already has the flag); UI passwordError compares without NFC (cautious-only).
