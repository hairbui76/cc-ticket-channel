# token-diet td-proof: Claude auto-compaction (staging, 2026-12-14)

The operator ruled that this ticket makes no real Claude call (no token handling), so the staging run
checks everything that needs no login. The compaction proof itself is a post-deploy step (below).

## Setup (staging, wip/td-proof = wip/td-2 1a9f2f0)
- Broker: `bun ts/broker.ts serve` from the worktree on 127.0.0.1:47391, using a throwaway `tc_test_*` DB from
  TEST_DATABASE_URL (dropped afterwards). Fresh keys: coordinator A, worker TP.
- Worker: `env -i HOME PATH LANG TICKET_CLAUDE_AUTOCOMPACT_WINDOW=100000 bun ts/claude-worker.ts --actor TP
  --claude-home <scratch>/claude-home --no-sandbox ...`. CLAUDE_CODE_AUTO_COMPACT_WINDOW is not set (it would
  override the setting). `--no-sandbox` is needed because this VM's ticket session already runs inside the
  production bwrap (~/.ssh is read-only, so the sandbox canary fails with EROFS).
- `--claude` is a wrapper that writes argv (not env) to a file, then runs ts/testing/fake-claude.ts.
- Claude Code 2.1.336 takes `autoCompactWindow` >= 100000 only (smaller values are ignored with a warning),
  so 100000 is the lowest window that can be tested.

## Evidence
- Worker log: `Connected as TP`. Ticket tdp-1 (assigned via POST /api/tickets) went to `done | Done: staging argv probe`.
- `<claude-home>/settings.json` (mode 0600, directory 0700) with the window set:
  `{"attribution":{"commit":"","pr":""},"autoCompactWindow":100000}`.
- Same file with TICKET_CLAUDE_AUTOCOMPACT_WINDOW unset: `{"attribution":{"commit":"","pr":""},"autoCompactWindow":150000}`.
- Bad values are refused at startup, before any connection or settings file is created. 99999, 40000, 1000001,
  abc and 1e5 each exit with `TICKET_CLAUDE_AUTOCOMPACT_WINDOW must be an integer of 100000..1000000 tokens`.
- Session argv: `--append-system-prompt` (argv line 12) contains `Explore cheaply: read CODEMAP.md ...` and
  `Cap output: rg ... | head, sed -n ranges; ...` (EXPLORE_POLICY).

## Result
The adapter writes the low window, keeps the 150000 default and validates the env var. Every session gets the
EXPLORE preamble. No adapter fix was needed.

## Post-deploy proof (real compaction; operator + master)
1. Operator sets `TICKET_CLAUDE_AUTOCOMPACT_WINDOW=100000` on the worker1 Claude unit and restarts it, with
   CLAUDE_CODE_AUTO_COMPACT_WINDOW unset. Check that `<claude-worker-home>/settings.json` shows 100000.
2. Master assigns one large real ticket, for example: Read lines 1-200 and 201-400 of the 18 largest ts/*.ts
   files, write a one-line-per-file SUMMARY.md, commit it, and report a fixed CHECK-1..6 checklist
   (well above 100K tokens of context).
3. Check that the session transcript (`<claude-worker-home>/projects/*/<session>.jsonl`) has a compaction
   event (`grep -c compact_boundary`), and that the ticket is `done` with every checklist item correct.
4. Operator restores the default (unset, or 150000) and restarts the unit.
