# Claude worker token audit

`tok.py` reads Claude Code session JSONL with Python 3 and its standard library.
It skips sidechain records, counts each assistant message ID once as an API call,
and reports sessions with at least three calls. Input context for each call is
the sum of uncached input, cache reads, and cache writes. The JSON summary reports
the number of sessions and calls, total input, average context per call, and the
largest context across calls. It also counts sessions whose peak exceeds 150,000
tokens and reports their share of total input.

Input shares by kind are estimates. The audit divides text length by 3.6,
estimates an image at 1,500 tokens, and counts each event on every subsequent
call in the session. It uses the first call's context as the base prompt estimate
for every call. Each share is a fraction of total measured input, so the estimates
can sum to a value other than one. Input before the first edit includes the call
that first emits an edit tool use. For sessions with no edit, it includes all
input.

## Run on a worker VM

Use a project directory that directly contains the worker's `*.jsonl` files.
Find it under `projects/` in the worker's Claude configuration directory, which
defaults to `~/.ticket-channel/claude-worker-home` and can be set with the
worker's `--claude-home` option. For example, from the repository root on a VM
using the default configuration directory, substitute the project directory
name below.

```sh
project_dir="$HOME/.ticket-channel/claude-worker-home/projects/PROJECT_DIRECTORY"
python3 tools/tok.py "$project_dir"
```

The default output is a JSON array with one row per session and a 10-day file
modification cutoff. Pass a number as the second positional argument to change
that cutoff. If auditing several projects together, put symlinks to their session
files in one directory using unique `.jsonl` names, and pass that directory.

## Compare before and after

Choose two date ranges of equal length on either side of the rollout and use
the same project or set of projects for both. For example, for a rollout
starting on December 8 UTC:

```sh
python3 tools/tok.py "$project_dir" --since 2026-12-01 --until 2026-12-07 --json > before.json
python3 tools/tok.py "$project_dir" --since 2026-12-08 --until 2026-12-14 --json > after.json
```

`--since` and `--until` are inclusive UTC dates (`YYYY-MM-DD`). Either can be
used on its own. The first parseable timestamp in a non-sidechain record
determines which window gets the entire session. A timestamp without a timezone
is treated as UTC. The default modification cutoff is disabled with date bounds.
If you also pass a file age explicitly, both filters apply. Sessions without a
parseable timestamp are excluded from date windows.

Compare the counts alongside input tokens, average and peak context, the
`bash:explore` and base prompt shares, the share from sessions over 150,000
tokens, and input before the first edit.
