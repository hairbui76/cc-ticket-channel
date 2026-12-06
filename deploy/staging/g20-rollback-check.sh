#!/usr/bin/env bash
# Goal 20 rollback check (ticket dependencies, migration 15; CI runs, migration 16), in the style of g15-rollback-check.sh.
#
# On a fresh scratch database of the TEST database server (~/.config/ticket-test/database-url, never production):
#   1. migrate with the integration tree (this checkout: schema 16) and insert Goal 20 rows: a finished dependency
#      pair (g20-dep done, g20-after done, depending on it) and a queued ticket whose one dependency is done;
#      no ticket is blocked; and one ci_runs row (the old broker never reads the table);
#   2. run the current production broker (a detached worktree of --old-ref, default github/wip/g19-final = 65c3044)
#      on that database and smoke list, get_task, assign, claim, finish and ack through /v1, including a claim of
#      the queued Goal 20 ticket (a plain ticket to the old broker); its answers must be the old code's;
#   3. ROLLBACK WITH A BLOCKED TICKET: insert one blocked row and show what the old broker does with it: lists
#      it with status "blocked", never delivers it (its claim answers claimed_now false) and refuses
#      cancel_task (409: it cancels only queued tickets). A blocked ticket is therefore stuck under the old
#      broker: before a rollback, cancel blocked tickets with the new broker (cancel_task), or afterwards run
#        UPDATE tickets SET status='cancelled', acknowledged=true, finished_at=now(), acked_at=now() WHERE status='blocked';
#        UPDATE ticket_leases SET released_at=now(), released_by='operator', release_reason='cancelled'
#          WHERE released_at IS NULL AND ticket_id IN (SELECT id FROM tickets WHERE status='cancelled');
#   4. check that ticket_dependencies and ci_runs kept their rows, then roll forward: the integration broker serves
#      the same database, shows depends_on and releases the blocked ticket when its dependency is done; a ci actor
#      (add-ci) posts a run that ci_status returns, and a worker token posting a run is 403.
# ROLLBACK WITH A CI TOKEN: the old broker has no ci role and would load <keys>/ci.token as a WORKER token. Remove
# <keys>/ci.token (and stop the CI runner) before starting a rolled-back broker; ci_runs itself may stay.
# Everything it creates (the scratch database, the brokers, the worktree, the temp directory) is removed on exit,
# also on failure or Ctrl-C; a cleanup that fails makes the run fail. It never pushes, deploys or touches a service.
#
# Usage: deploy/staging/g20-rollback-check.sh [--old-ref REF] [--expect-old SHA-PREFIX] [--keep]
#   --keep leaves the logs in the temp directory; the database, processes, credentials and tokens are still removed.
set -euo pipefail

OLD_REF=github/wip/g19-final
EXPECT_OLD=65c3044
KEEP=0
while (($#)); do
  case "$1" in
    --old-ref) OLD_REF=${2:?}; shift 2 ;;
    --expect-old) EXPECT_OLD=${2:?}; shift 2 ;;
    --keep) KEEP=1; shift ;;
    -h|--help) sed -n '2,27p' "$0"; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

say() { printf '[g20-rollback] %s\n' "$*"; }
die() { printf '[g20-rollback] FAIL: %s\n' "$*" >&2; exit 1; }

# Never inherit a deployment's broker settings (database URL file, broker, token, coordinator).
while read -r name; do unset "$name"; done < <(compgen -e | grep '^TICKET_' || true)

URL_FILE="$HOME/.config/ticket-test/database-url"
[[ -r "$URL_FILE" ]] || die "no test database URL at $URL_FILE"
TEST_DATABASE_URL=$(<"$URL_FILE")
[[ -n "$TEST_DATABASE_URL" ]] || die "$URL_FILE is empty"
export TEST_DATABASE_URL

INT=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
command -v bun >/dev/null || die "bun not found"
command -v curl >/dev/null || die "curl not found"
command -v jq >/dev/null || die "jq not found"
grep -q 'version: 16,' "$INT/ts/db.ts" || die "$INT/ts/db.ts has no migration 16: not a Goal 20 CI tree"
OLD_SHA=$(git -C "$INT" rev-parse --verify --quiet "$OLD_REF^{commit}") || die "unknown ref $OLD_REF (git fetch github first)"
[[ "$OLD_SHA" == "$EXPECT_OLD"* ]] || die "$OLD_REF is $OLD_SHA, not $EXPECT_OLD (pass --expect-old to accept it)"
OLD_DB_TS=$(git -C "$INT" show "$OLD_SHA:ts/db.ts") || die "cannot read ts/db.ts of $OLD_REF"
grep -q 'version: 14,' <<<"$OLD_DB_TS" || die "$OLD_REF has no migration 14: not the expected pre-Goal-20 broker"
! grep -q 'version: 15,' <<<"$OLD_DB_TS" || die "$OLD_REF already has migration 15: not a pre-Goal-20 broker"
INT_HEAD=$(git -C "$INT" rev-parse HEAD)
say "integration tree $INT at ${INT_HEAD:0:7} ($(git -C "$INT" rev-parse --abbrev-ref HEAD)); old broker $OLD_REF at ${OLD_SHA:0:7}"

TMP=$(mktemp -d "${TMPDIR:-/tmp}/g20-rollback.XXXXXX")
OLD="$TMP/old"
DB_NAME=""
DB_URL=""
BROKER_PID=""

# SIGTERM, then SIGKILL after 10 s; reaps the process (it is this shell's child), so its pid is never reused here.
stop_broker() {
  local pid=$BROKER_PID i
  BROKER_PID=""
  [[ -n "$pid" ]] || return 0
  if kill -0 "$pid" 2>/dev/null; then
    kill -TERM "$pid" 2>/dev/null
    for ((i = 0; i < 100; i++)); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
    kill -0 "$pid" 2>/dev/null && kill -KILL "$pid" 2>/dev/null
  fi
  wait "$pid" 2>/dev/null || true
}
cleanup() {
  local status=$? failed=0
  set +e
  trap - INT TERM
  stop_broker
  if [[ -n "$DB_NAME" ]]; then
    # testing.ts drops only tc_test_* databases (DROP DATABASE IF EXISTS: also when the create never committed).
    (cd "$INT" && timeout 90 bun ts/testing.ts drop "$DB_URL") || { say "ERROR: could not drop the scratch database $DB_NAME"; failed=1; }
  fi
  if [[ -e "$OLD" ]]; then
    # Only this worktree is removed (no `git worktree prune`: other worktrees of the repository are not ours).
    git -C "$INT" worktree remove --force "$OLD" >/dev/null 2>&1 || { say "ERROR: could not remove the worktree $OLD"; failed=1; }
  fi
  rm -rf "$TMP/database-url" "$TMP/keys" "$TMP/answer.json"
  if ((KEEP)); then say "kept the logs in $TMP"; else rm -rf "$TMP"; fi
  ((status == 0 && failed)) && status=1
  ((status == 0)) && say "PASS" || say "FAILED (exit $status)"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# ---- 1. scratch database, migrated by the integration tree, with Goal 20 rows ----
# The name is chosen here, before the database exists, so a create that is cut off is still dropped by cleanup.
DB_NAME="tc_test_g20rollback_$(od -An -N5 -tx1 /dev/urandom | tr -d ' \n')"
[[ "$DB_NAME" =~ ^tc_test_g20rollback_[0-9a-f]{10}$ ]] || die "unexpected scratch database name"
DB_URL=$(cd / && DB_NAME="$DB_NAME" timeout 20 bun -e \
  'const u = new URL(process.env.TEST_DATABASE_URL!); u.pathname = "/" + process.env.DB_NAME; console.log(u.toString())') \
  || die "cannot build the scratch database URL"
(cd / && DB_NAME="$DB_NAME" timeout 60 bun -e '
  const { SQL } = await import("bun");
  const admin = new SQL(process.env.TEST_DATABASE_URL!, { max: 1 });
  try { await admin.unsafe(`CREATE DATABASE "${process.env.DB_NAME}"`); } finally { await admin.close(); }') \
  || die "cannot create the scratch database"
say "scratch database $DB_NAME"
(umask 077 && printf '%s\n' "$DB_URL" > "$TMP/database-url")

cat > "$TMP/seed.ts" <<'EOF'
// Migrate with the integration tree's ts/db.ts and insert the Goal 20 rows (none blocked).
const [dbModule, urlFile] = Bun.argv.slice(2);
const { connect, migrate } = await import(dbModule);
const sql = connect((await Bun.file(urlFile).text()).trim(), 1);
try {
  await migrate(sql);
  const [{ version }] = await sql`SELECT max(version)::int AS version FROM schema_migrations`;
  if (version !== 16) throw new Error(`schema version ${version}, expected 16`);
  await sql`INSERT INTO tickets(id, worker, body, status, result, claimed_at, finished_at)
    VALUES ('g20-dep', 'W', 'dependency', 'done', 'dep result', now(), now())`;
  await sql`INSERT INTO tickets(id, worker, body, status, result, claimed_at, finished_at)
    VALUES ('g20-after', 'W', 'dependent', 'done', 'after result', now(), now())`;
  await sql`INSERT INTO tickets(id, worker, body) VALUES ('g20-queued', 'W', 'released dependent')`;
  await sql`INSERT INTO ticket_dependencies(ticket_id, depends_on) VALUES ('g20-after', 'g20-dep'), ('g20-queued', 'g20-dep')`;
  await sql`INSERT INTO ci_runs(branch, sha, status, passed, failed, skipped, failing, wall_seconds, started_at, finished_at, note)
    VALUES ('wip/g20-rb', ${"a".repeat(40)}, 'passed', 10, 0, 1, '[]'::jsonb, 12.5, now(), now(), '')`;
  console.log("schema 16; 3 Goal 20 rows, 2 dependencies, none blocked; 1 ci_runs row");
} finally { await sql.close(); }
EOF
SEED=$(cd "$INT" && timeout 60 bun "$TMP/seed.ts" "$INT/ts/db.ts" "$TMP/database-url") || die "migrate and seed failed"
say "$SEED"

# ---- 2. the old (production) broker on that database ----
say "worktree of ${OLD_SHA:0:7} at $OLD"
timeout 120 git -C "$INT" worktree add --detach "$OLD" "$OLD_SHA" >/dev/null 2>&1 || die "git worktree add failed"
(cd "$OLD" && timeout 180 bun install --frozen-lockfile >/dev/null) || die "bun install failed in the old worktree"
(cd "$OLD" && timeout 60 bun ts/broker.ts init --keys "$TMP/keys" --worker W >/dev/null) || die "broker init failed"

# Start a broker from tree $1 on a free port; sets PORT and BROKER_PID. Waits at most 60 s for its Listening line.
start_broker() {
  local tree=$1 label=$2 i
  PORT=$(cd / && timeout 20 bun -e 'const s = Bun.serve({ port: 0, fetch: () => new Response() }); console.log(s.port); s.stop(true)') \
    || die "no free port"
  (cd "$tree" && exec bun ts/broker.ts serve --keys "$TMP/keys" --database-url-file "$TMP/database-url" \
     --host 127.0.0.1 --port "$PORT") > "$TMP/$label.log" 2>&1 &
  BROKER_PID=$!
  for ((i = 0; i < 600; i++)); do
    grep -q Listening "$TMP/$label.log" 2>/dev/null && { say "$label broker (pid $BROKER_PID) listening on 127.0.0.1:$PORT"; return 0; }
    kill -0 "$BROKER_PID" 2>/dev/null || break
    sleep 0.1
  done
  sed 's/^/    /' "$TMP/$label.log" >&2
  die "the $label broker did not start"
}

declare -A SESSION=([A]=$(cat /proc/sys/kernel/random/uuid) [W]=$(cat /proc/sys/kernel/random/uuid))
declare -A CLIENT=([A]=rollback-check [W]=claude-worker)

# call ACTOR OP JSON [CAPABILITIES]: a /v1 tool call; prints the answer body; fails unless HTTP 200.
call() {
  local actor=$1 op=$2 body=$3 caps=${4:-} status
  local -a extra=()
  [[ -n "$caps" ]] && extra=(-H "x-ticket-capabilities: $caps")
  status=$(curl -sS --max-time 20 -o "$TMP/answer.json" -w '%{http_code}' -X POST "http://127.0.0.1:$PORT/v1/tools/$op" \
    -H "authorization: Bearer $(<"$TMP/keys/$actor.token")" -H "x-ticket-session: ${SESSION[$actor]}" \
    -H "x-ticket-client: ${CLIENT[$actor]}" -H 'content-type: application/json' "${extra[@]}" --data "$body") \
    || die "$actor $op: curl failed"
  [[ "$status" == 200 ]] || die "$actor $op: HTTP $status: $(head -c 500 "$TMP/answer.json")"
  cat "$TMP/answer.json"
}
# check DESCRIPTION JQ-FILTER ACTOR OP JSON [CAPABILITIES]: the call must succeed and the filter print exactly true.
check() {
  local what=$1 filter=$2 out
  shift 2
  out=$(call "$@") || exit 1
  [[ "$(jq -r "$filter" <<<"$out")" == true ]] || die "$what: $(head -c 500 <<<"$out")"
  say "ok: $what"
}

# refused ACTOR OP JSON STATUS: the call must answer HTTP STATUS.
refused() {
  local actor=$1 op=$2 body=$3 want=$4 status
  status=$(curl -sS --max-time 20 -o "$TMP/answer.json" -w '%{http_code}' -X POST "http://127.0.0.1:$PORT/v1/tools/$op" \
    -H "authorization: Bearer $(<"$TMP/keys/$actor.token")" -H "x-ticket-session: ${SESSION[$actor]}" \
    -H "x-ticket-client: ${CLIENT[$actor]}" -H 'content-type: application/json' --data "$body") || die "$actor $op: curl failed"
  [[ "$status" == "$want" ]] || die "$actor $op: HTTP $status, expected $want: $(head -c 500 "$TMP/answer.json")"
  say "ok: $actor $op refused with $want: $(jq -r .error "$TMP/answer.json")"
}

start_broker "$OLD" old
# The old code never answers depends_on: proof that the old broker is the one serving.
check "old broker lists the Goal 20 rows, without depends_on" \
  '([.tasks[].id] | contains(["g20-dep","g20-after","g20-queued"])) and all(.tasks[]; has("depends_on") | not)' \
  A list_tasks '{}'
check "old broker get_task on a Goal 20 dependent" \
  '.id == "g20-after" and .status == "done" and .result == "after result" and (has("depends_on") | not)' \
  A get_task '{"id":"g20-after"}'
check "list_workers has no blocked_depth" '(.workers[0] | has("queue_depth")) and (.workers[0] | has("blocked_depth") | not)' \
  A list_workers '{}'
check "assign" '.id == "rb-smoke-1" and .status == "queued"' A assign_task '{"id":"rb-smoke-1","worker":"W","body":"smoke","force":true}'
check "claim" '.claimed_now == true and .status == "running" and .body == "smoke"' W claim_task '{"id":"rb-smoke-1"}'
check "finish" '.id == "rb-smoke-1" and .status == "done" and .result == "smoke done"' \
  W finish_task '{"id":"rb-smoke-1","status":"done","result":"smoke done"}'
check "claim of the queued Goal 20 ticket: a plain ticket here" '.claimed_now == true and .body == "released dependent"' \
  W claim_task '{"id":"g20-queued"}'
check "finish of it" '.id == "g20-queued" and .status == "done"' W finish_task '{"id":"g20-queued","status":"done","result":"ran plain"}'
for id in rb-smoke-1 g20-queued g20-after g20-dep; do
  check "ack $id" ".id == \"$id\" and .acknowledged == 1" A ack_result "{\"id\":\"$id\"}"
done

# ---- 3. a blocked ticket under the old broker ----
cat > "$TMP/blocked.ts" <<'EOF'
const [dbModule, urlFile] = Bun.argv.slice(2);
const { connect } = await import(dbModule);
const sql = connect((await Bun.file(urlFile).text()).trim(), 1);
try {
  await sql`INSERT INTO tickets(id, worker, body) VALUES ('g20-dep2', 'W', 'second dependency')`;
  await sql`INSERT INTO tickets(id, worker, body, status) VALUES ('g20-blocked', 'W', 'waits for g20-dep2', 'blocked')`;
  await sql`INSERT INTO ticket_dependencies(ticket_id, depends_on) VALUES ('g20-blocked', 'g20-dep2')`;
  console.log("inserted g20-dep2 (queued) and g20-blocked (blocked on it)");
} finally { await sql.close(); }
EOF
BLOCKED=$(cd "$INT" && timeout 60 bun "$TMP/blocked.ts" "$INT/ts/db.ts" "$TMP/database-url") || die "blocked insert failed"
say "$BLOCKED"
check "old broker lists the blocked ticket as blocked" '[.tasks[] | select(.id == "g20-blocked") | .status] == ["blocked"]' A list_tasks '{}'
check "old broker never runs it: claimed_now false" '.claimed_now == false and .status == "blocked"' W claim_task '{"id":"g20-blocked"}'
refused A cancel_task '{"id":"g20-blocked","reason":"rollback"}' 409
check "old broker still runs the dependency" '.claimed_now == true' W claim_task '{"id":"g20-dep2"}'
check "and finishes it, without releasing the blocked ticket (it never reads ticket_dependencies)" '.status == "done"' \
  W finish_task '{"id":"g20-dep2","status":"done","result":"dep2 done"}'
check "so the blocked ticket stays blocked" '.status == "blocked"' A get_task '{"id":"g20-blocked"}'
stop_broker

# ---- 4. the dependencies after the old broker, then roll forward ----
cat > "$TMP/verify.ts" <<'EOF'
const [dbModule, urlFile] = Bun.argv.slice(2);
const { connect } = await import(dbModule);
const sql = connect((await Bun.file(urlFile).text()).trim(), 1);
try {
  const deps = await sql`SELECT ticket_id, depends_on FROM ticket_dependencies ORDER BY ticket_id`;
  const want = [["g20-after", "g20-dep"], ["g20-blocked", "g20-dep2"], ["g20-queued", "g20-dep"]];
  if (JSON.stringify(deps.map((d: any) => [d.ticket_id, d.depends_on])) !== JSON.stringify(want)) {
    throw new Error("ticket_dependencies changed: " + JSON.stringify(deps));
  }
  const [{ version }] = await sql`SELECT max(version)::int AS version FROM schema_migrations`;
  if (version !== 16) throw new Error(`schema version ${version}`);
  const runs = await sql`SELECT branch, status FROM ci_runs`;
  if (JSON.stringify(runs.map((r: any) => [r.branch, r.status])) !== JSON.stringify([["wip/g20-rb", "passed"]])) {
    throw new Error("ci_runs changed: " + JSON.stringify(runs));
  }
  console.log("ticket_dependencies and ci_runs intact after the old broker; schema 16");
} finally { await sql.close(); }
EOF
VERIFY=$(cd "$INT" && timeout 60 bun "$TMP/verify.ts" "$INT/ts/db.ts" "$TMP/database-url") || die "dependency check failed"
say "$VERIFY"

(cd "$INT" && timeout 60 bun ts/broker.ts add-ci --keys "$TMP/keys" >/dev/null) || die "add-ci failed"
[[ "$(stat -c %a "$TMP/keys/ci.token")" == 600 ]] || die "ci.token is not mode 600"
start_broker "$INT" integration
check "roll forward: get_task shows depends_on" '.depends_on == [{"id":"g20-dep","status":"done"}]' A get_task '{"id":"g20-after"}'
# The stuck ticket (its dependency finished under the old broker) is cancelled as the procedure above says.
check "roll forward: cancel_task ends the stuck blocked ticket" '.status == "cancelled"' \
  A cancel_task '{"id":"g20-blocked","reason":"stuck after a rollback"}'
check "roll forward: assign a dependency" '.status == "queued"' A assign_task '{"id":"rb-first","worker":"W","body":"first","force":true}'
check "roll forward: assign with depends_on on it is blocked" '.status == "blocked" and .depends_on == [{"id":"rb-first","status":"queued"}]' \
  A assign_task '{"id":"rb-after","worker":"W","body":"after","force":true,"depends_on":["rb-first"]}'
check "roll forward: claim the dependency" '.claimed_now == true' W claim_task '{"id":"rb-first"}'
check "roll forward: finish it" '.status == "done"' W finish_task '{"id":"rb-first","status":"done","result":"first done"}'
check "roll forward: the dependent is released (queued)" '.status == "queued"' A get_task '{"id":"rb-after"}'
# post_run TOKEN-ACTOR WANT: POST /v1/ci/runs with that actor's token (never printed) must answer HTTP WANT.
post_run() {
  local actor=$1 want=$2 status
  status=$(curl -sS --max-time 20 -o "$TMP/answer.json" -w '%{http_code}' -X POST "http://127.0.0.1:$PORT/v1/ci/runs" \
    -H "authorization: Bearer $(<"$TMP/keys/$actor.token")" -H 'content-type: application/json' \
    --data "{\"branch\":\"wip/g20-rb\",\"sha\":\"$(printf 'b%.0s' {1..40})\",\"status\":\"failed\",\"passed\":9,\"failed\":1,\"skipped\":0,\"failing\":[\"rb test\"],\"wall_seconds\":3,\"started_at\":\"$(date -u +%FT%TZ)\",\"finished_at\":null,\"note\":\"\"}") \
    || die "$actor POST /v1/ci/runs: curl failed"
  [[ "$status" == "$want" ]] || die "$actor POST /v1/ci/runs: HTTP $status, expected $want: $(head -c 500 "$TMP/answer.json")"
  say "ok: $actor POST /v1/ci/runs answered $want"
}
post_run W 403
post_run ci 200
check "roll forward: ci_status returns the posted run" '.run.status == "failed" and .run.failing == ["rb test"]' \
  A ci_status '{"branch":"wip/g20-rb"}'
check "roll forward: ci_status by sha returns the row the old broker kept" ".run.status == \"passed\"" \
  W ci_status "{\"branch\":\"wip/g20-rb\",\"sha\":\"$(printf 'a%.0s' {1..40})\"}"
stop_broker
