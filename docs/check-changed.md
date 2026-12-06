# Changed-file gate

Run `bun run check:changed` once after your final edit. The gate compares the
working tree, index and branch commits with the merge base of the newest
remote-tracking `wip/*-final` ref. Pass `--base <ref>` or set
`CHECK_CHANGED_BASE` to choose a specific goal branch in an integration.

On a cache miss the gate runs typecheck, changed tests and one hop of direct
test imports. It also selects tests that name changed non-TypeScript files and
pytest files associated with changed Python modules. Each selected file is
printed with its reason. Bun tests run in isolated shards, and pytest uses the
test venv's Python. Export `TEST_DATABASE_URL` for tests that need PostgreSQL.

A successful run with changes is cached under `.cache/check-changed/` by
changed paths and contents, the Bun lockfile, package manifest and gate script.
Use `bun run check:changed --force` to rerun the checks, for example after
changing the test environment. With no changes the gate runs typecheck only.
