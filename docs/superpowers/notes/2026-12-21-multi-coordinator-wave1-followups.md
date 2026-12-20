# Multi-coordinator wave 1: rulings and follow-ups

Spec: docs/superpowers/specs/2026-12-20-multi-coordinator-design.md · Plan: docs/superpowers/plans/2026-12-20-multi-coordinator-wave1.md · Runbook: docs/deploy/2026-12-20-multi-coordinator-wave1.md

Kept from the execution ledger: every decision taken during implementation, and every review finding deferred to wave 2.

## Rulings

- Ruling (a): T3 test assigns without `repo` (paths only); repo arrives in T5 — avoids T3 depending on T5 — cost if wrong: none.
- Ruling (b): T4 adds `sender_label` (labelOf(sender)) to worker message events alongside `from` — T8 consumes it — cost: one extra field.
- Ruling (c): per-owner goal namespacing deferred to wave 2 (coordinators have no goals view in wave 1; admin sees all) — cost if wrong: two owners' same goal name merge in the admin ETA strip until wave 2.
- Carry → T2: move backfillOwner+loadIdentities after holdBrokerLock (rev minor 1); loadIdentities in one REPEATABLE READ tx (minor 2); `dropped` = key changed, not role changed (minor 3); forbid revoking/rotating the --coordinator file actor? → Ruling: rotate allowed? NO: revoke of defaultCoordinator refused (409) in wave 1 — the constructor invariant and CI/no-ticket notes depend on it — cost: owner must restart with another --coordinator to retire master.
- Task 3: review — Important 1 (app tickets owner NULL lose answerer/steerer) → Ruling: no fix. askMaster already refuses app tickets ("App tickets cannot ask the coordinator"), so no app-ticket question exists to answer; steering/cancel/reassign of app tickets becomes admin-only (spec: admin acts on any ticket; apps keep creator scoping), restored for the dashboard by T7's admin path. Regression window T3→T7 only; no deploy before T9. Cost if wrong: a coordinator can no longer steer Creative Studio tickets (admin still can).
- Task 7: ⚠ /api/info has no `admin` field (public route) → Ruling: accepted, correct (no session there; would leak admin IDs) — cost: none.
- Task 8: ⚠ channel.py worker notification ignores `from` → Ruling: defer to wave 2 (no broker path sends admin chat with from:"operator" + admin sender today) — cost: mislabel if added later.
- Task 9: Ruling: folded 2 runbook minors (define KEYS/DBURL; --oauth-config placeholder) into fix round 1 — same file and same lines as Important 1/2, trivially cheap — cost if wrong: none.
- Task 9: ⚠ 7 defaultCoordinator uses outside allowed list (identities.ts:70 refuse revoke default; core 1459 app assign, 3077/3094 model config/usage; dashboard 293/782/798 wave-1 single-master views; notify 415 operator_message; oauth 534) → Ruling: accepted as wave-1 scope (dashboard multi-coordinator views are wave 2) — cost: admin dashboard chat/accounts show only master until wave 2.
- Final fix wave: I1, I2, I3 (runbook workaround + dashboard card? → Ruling: runbook workaround + no UI in wave 1, UI is wave 2 — cost: owner must use curl/rotate to reset a DB coordinator pin until wave 2), I4, M1, M2 (doc only), M3. Deferred to wave 2: M4, M5, M6 + triaged wave-2 list.
- Final: parked — IdentityReloader.stop() vs a retry starting after stop (shutdown can wait up to 30 s during a DB outage) — Ruling: real, deferred to wave 2 (one-line fix: check stopped in catch) — cost: broker stop/restart may take up to 30 s longer while Postgres is down.
- Final: parked — leftover pin row for a revoked actor when the re-pin lands before the reload — Ruling: real, cosmetic (token still refused); wave 2 identities page cleans pins — cost: stale pin row until rotate.
- Final: parked — stillAuthorized may delete a rotated actor's new shared "mcp:static" pin — Ruling: pin churn only, re-pins on next call — cost: one extra pin cycle.

## Deferred findings (wave 2 candidates)

- Carry → T3: Broker.workers (core.ts ~833) must use auth.workers; every coordinator/admin-created ticket gets explicit owner (else restart backfill assigns it to default).
- Minor parked: identities.test index predicate not asserted (minor 4); rename-actor fixture role 'admin' for A (minor 5).
- Task 2: minor (deferred): pin race commit→reload can re-insert actor_sessions (disconnectActors could delete DB pin); dashboard SSE revoke hook untested (Task 7 should test); revoke/rotate lookup case-sensitive vs case-folded IDs; OAuth-config actors listed as source 'file'; `as any` in test helper.
- Carry → T3: add back "c2 token can assign_task → 200" assertion (dropped from T2 test 1).
- Task 2: minor (deferred): revoking a clashing row whose digest equals a live file key would revoke that file key (needs duplicate token; practically unreachable).
- Task 3: minor (deferred → T7 brief): setWorkerModel set_by "master" hard-coded + loadModelConfigs set_by null for admin; setWorkerModel target check should use isWorker. (→ T6 brief): drop set_worker_model from coordinator MCP list/aTools/description. Minor: redundant `AND creator IS NULL` at depends_on; unknown continue_of 400→404 (release note in T9).
- Task 4: minor (deferred): MCP-only owner "notified" w/o inbox until T6 (ships together, no deploy between); mcpSeen refreshed every 30 s (window up to 30 s short — comment); admin answers labelled "Operator" (use labelOf(by)) → T7 brief; CI notes ticket_id NULL when routed; no test for non-QUESTIONS socket + recent /mcp.
- Task 5: implemented de9dfda. Carry → T8: channel.py assign_task optional repo + coordinator instructions ask for repo (T6 instructions).
- Task 5: minor (deferred): follow-up exemption test masked by force:true (assert no lease_forced for a-2); mixed own/other conflicts under coordinator force untested; normalizeRepo fails open for host/o/n and URLs with extra path; mcp.ts assign_task description outdated for redacted 409 + same-owner exemption (→ T6 brief); LeaseConflict message readability.
- Carry → T7: admin force integration test; ensure lease_forced events (unredacted) not shown to coordinators via per-ticket event views (wave 2 matter, note); admin assign retry uses args.owner — check lookup scoping.
- Task 6: implemented 4012041. Carry → T9: ts/ticket-files.test.ts 'migration 19 within one second' fails on base too (check:changed). → T8: channel.py already lost set_worker_model text (T6).
- Task 6: minor (deferred): handleMcp `caller` optional → falls back to ID "A" role (make required); core imports INBOX_MESSAGES_MAX from mcp.ts (layering); inbox results/questions uncapped; inbox mixed after-modes re-return delivered msgs (doc); mcp-multi test delivered_at assertion imprecise.
- Carry → T8: plugin/SERVER_VERSION bump (tool list changed: set_worker_model removed, inbox added). → T9: docs README/README.vi/deploy/systemd/README still list set_worker_model as coordinator tool; notify.ts/dashboard logic.js worker_model_set "by master"; ticket-files "migration 19 within one second" failing (since T1?) — fix in T9.
- Task 7: minor (deferred): /api/info test uses toMatchObject (assert admin absent); dashboard-admin test revoke c4 then expects 400 without waitFor (possible flake → fix in T9 if seen); ws.close not in finally; testing.ts addAdmin replaces all DB identity rows (doc); stale set_by comments tiers.js/mock-server; decision 4 lease-exemption retry not directly tested.
- Task 8: implemented 4ba983c. Carry → T9: questions.ts MASTER_UNAVAILABLE text 'Master…' → owner wording; README plugin 0.21.0 changes entry + 'master's guidance'.
- Task 8: minor (deferred → T9): deploy/systemd/README.md:450 smoke check quotes old "Answer from master"; gemini-worker log/comment "master"; questions.ts MASTER_UNAVAILABLE wording; fail-closed on malformed /v1/me (doc note).
- Task 9: minor (deferred): pg_dump URL with password on command line (ps-visible); no regression tests for refreshUsage/Stop worker-only fixes; notify owner label untested.
- Task 9: minor (deferred): runbook revoke paragraph overlong line; rollback tar leaves post-backup ticket-files (harmless; doc line).
- Final fix re-review: all 7 addressed. Residual minors parked:

## Final review items deferred to wave 2

- M4: file add-worker/add-ci/add-app do not check DB identity IDs (a clash makes the next restart refuse to start).
- M5: normalizeRepo keeps github.com/o/n and URLs with extra path parts distinct from o/n.
- M6: list-identities shows a revoked-then-recreated file worker as revoked.
- Shared-visibility paths accepted by the spec but not documented in README: a worker's search_tickets returns finished tickets of every owner; list_workers shows other owners' lease paths and labels.
