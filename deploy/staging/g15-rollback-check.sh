#!/usr/bin/env bash
# Goal 15 rollback check (owner rule R5). Run once at the end of the Goal 15 integration.
#
# On a fresh scratch database of the TEST database server (~/.config/ticket-test/database-url, never production):
#   1. migrate with the integration tree (this checkout: schema 14) and insert Goal 15 ticket rows that use
#      continue_of, agent_session and continued (a finished pair and a queued follow-up);
#   2. run the pre-Goal-15 broker (a detached worktree of --old-ref, default github/wip/g15-base = bbb6c76) on that
#      database and smoke assign, claim, finish, list and ack through /v1 (plus get_task and a claim of the queued
#      Goal 15 follow-up, which the old broker runs as a plain ticket); its answers must be the old code's;
#   3. check that the Goal 15 columns kept their values and the old broker's own rows have them empty, then roll
#      forward: the integration broker serves the same database and reports the Goal 15 fields.
# Everything it creates (the scratch database, the brokers, the worktree, the temp directory) is removed on exit,
# also on failure or Ctrl-C; a cleanup that fails makes the run fail. It never pushes, deploys or touches a service.
#
# Usage: deploy/staging/g15-rollback-check.sh [--old-ref REF] [--expect-old SHA-PREFIX] [--keep]
#   --keep leaves the logs in the temp directory; the database, processes, credentials and tokens are still removed.
set -euo pipefail

OLD_REF=github/wip/g15-base
EXPECT_OLD=bbb6c76
KEEP=0
while (($#)); do
  case "$1" in
    --old-ref) OLD_REF=${2:?}; shift 2 ;;
    --expect-old) EXPECT_OLD=${2:?}; shift 2 ;;
    --keep) KEEP=1; shift ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

say() { printf '[g15-rollback] %s\n' "$*"; }
die() { printf '[g15-rollback] FAIL: %s\n' "$*" >&2; exit 1; }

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
grep -q 'version: 14,' "$INT/ts/db.ts" || die "$INT/ts/db.ts has no migration 14: not a Goal 15 tree"
OLD_SHA=$(git -C "$INT" rev-parse --verify --quiet "$OLD_REF^{commit}") || die "unknown ref $OLD_REF (git fetch github first)"
[[ "$OLD_SHA" == "$EXPECT_OLD"* ]] || die "$OLD_REF is $OLD_SHA, not $EXPECT_OLD (pass --expect-old to accept it)"
OLD_DB_TS=$(git -C "$INT" show "$OLD_SHA:ts/db.ts") || die "cannot read ts/db.ts of $OLD_REF"
grep -q 'version: 13,' <<<"$OLD_DB_TS" || die "$OLD_REF has no migration 13: not the expected pre-Goal-15 broker"
! grep -q 'version: 14,' <<<"$OLD_DB_TS" || die "$OLD_REF already has migration 14: not a pre-Goal-15 broker"
INT_HEAD=$(git -C "$INT" rev-parse HEAD)
say "integration tree $INT at ${INT_HEAD:0:7} ($(git -C "$INT" rev-parse --abbrev-ref HEAD)); old broker $OLD_REF at ${OLD_SHA:0:7}"

TMP=$(mktemp -d "${TMPDIR:-/tmp}/g15-rollback.XXXXXX")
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

# ---- 1. scratch database, migrated by the integration tree, with Goal 15 rows ----
# The name is chosen here, before the database exists, so a create that is cut off is still dropped by cleanup.
DB_NAME="tc_test_g15rollback_$(od -An -N5 -tx1 /dev/urandom | tr -d ' \n')"
[[ "$DB_NAME" =~ ^tc_test_g15rollback_[0-9a-f]{10}$ ]] || die "unexpected scratch database name"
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

SESSION_ID=0199a213-81c0-7800-8aa1-bbab2a035a53
cat > "$TMP/seed.ts" <<'EOF'
// Migrate with the integration tree's ts/db.ts and insert the Goal 15 rows.
const [dbModule, urlFile, session] = Bun.argv.slice(2);
const { connect, migrate } = await import(dbModule);
const sql = connect((await Bun.file(urlFile).text()).trim(), 1);
try {
  await migrate(sql);
  const [{ version }] = await sql`SELECT max(version)::int AS version FROM schema_migrations`;
  if (version !== 14) throw new Error(`schema version ${version}, expected 14`);
  await sql`INSERT INTO tickets(id, worker, body, status, result, claimed_at, finished_at, agent_session)
    VALUES ('g15-prev', 'W', 'earlier work', 'done', 'earlier result', now(), now(), ${session})`;
  await sql`INSERT INTO tickets(id, worker, body, status, result, claimed_at, finished_at, continue_of, agent_session, continued)
    VALUES ('g15-next', 'W', 'follow-up work', 'done', 'follow-up result', now(), now(), 'g15-prev', ${session}, 'resumed')`;
  await sql`INSERT INTO tickets(id, worker, body, continue_of) VALUES ('g15-queued', 'W', 'queued follow-up', 'g15-next')`;
  console.log("schema 14; 3 Goal 15 rows");
} finally { await sql.close(); }
EOF
SEED=$(cd "$INT" && timeout 60 bun "$TMP/seed.ts" "$INT/ts/db.ts" "$TMP/database-url" "$SESSION_ID") || die "migrate and seed failed"
say "$SEED"

# ---- 2. the old broker on that database ----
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

start_broker "$OLD" old
# The old code answers without the Goal 15 fields (its TICKET_COLUMNS) and gives a session without "ticket-model"
# no run at all, where the new broker would give {continue}: proof that the old broker is the one serving.
check "old broker lists the Goal 15 rows, without the Goal 15 fields" \
  '([.tasks[].id] | contains(["g15-prev","g15-next","g15-queued"])) and all(.tasks[]; has("continue_of") | not)' \
  A list_tasks '{}'
check "old broker get_task on a Goal 15 follow-up" \
  '.id == "g15-next" and .status == "done" and .result == "follow-up result" and (has("continue_of") | not) and (has("agent_session") | not)' \
  A get_task '{"id":"g15-next"}'
check "assign" '.id == "rb-smoke-1" and .status == "queued" and (has("continue_of") | not)' \
  A assign_task '{"id":"rb-smoke-1","worker":"W","body":"smoke","force":true}'
check "claim" '.claimed_now == true and .status == "running" and .body == "smoke" and .run == null' W claim_task '{"id":"rb-smoke-1"}'
check "finish" '.id == "rb-smoke-1" and .status == "done" and .result == "smoke done"' \
  W finish_task '{"id":"rb-smoke-1","status":"done","result":"smoke done"}'
check "claim of the queued Goal 15 follow-up: a plain ticket here (run null, no continue)" \
  '.claimed_now == true and .body == "queued follow-up" and .run == null' W claim_task '{"id":"g15-queued"}'
check "finish of it" '.id == "g15-queued" and .status == "done"' W finish_task '{"id":"g15-queued","status":"done","result":"ran plain"}'
check "list after the smoke" \
  '[.tasks[] | select(.id == "rb-smoke-1" or .id == "g15-queued") | .status] == ["done","done"]' A list_tasks '{}'
for id in rb-smoke-1 g15-queued g15-next g15-prev; do
  check "ack $id" ".id == \"$id\" and .acknowledged == 1" A ack_result "{\"id\":\"$id\"}"
done
stop_broker

# ---- 3. the Goal 15 columns after the old broker, then roll forward ----
cat > "$TMP/verify.ts" <<'EOF'
const [dbModule, urlFile, session] = Bun.argv.slice(2);
const { connect } = await import(dbModule);
const sql = connect((await Bun.file(urlFile).text()).trim(), 1);
try {
  const rows = await sql`SELECT id, status, acknowledged, continue_of, agent_session, continued, continue_note FROM tickets ORDER BY id`;
  const by = Object.fromEntries(rows.map((r: any) => [r.id, r]));
  const expect = (ok: boolean, what: string) => { if (!ok) throw new Error(what + ": " + JSON.stringify(rows)); };
  expect(rows.length === 4 && rows.every((r: any) => r.acknowledged === true && r.status === "done"), "four done and acknowledged tickets");
  expect(by["g15-prev"]?.agent_session === session && by["g15-prev"].continue_of === null, "g15-prev kept its session");
  expect(by["g15-next"]?.continue_of === "g15-prev" && by["g15-next"].continued === "resumed" && by["g15-next"].agent_session === session,
    "g15-next kept its Goal 15 fields");
  expect(by["g15-queued"]?.continue_of === "g15-next" && by["g15-queued"].continued === null && by["g15-queued"].agent_session === null,
    "g15-queued: done by the old broker, continue_of kept, nothing else set");
  expect(by["rb-smoke-1"]?.continue_of === null && by["rb-smoke-1"].agent_session === null && by["rb-smoke-1"].continued === null,
    "the old broker's own ticket has empty Goal 15 fields");
  const [{ version }] = await sql`SELECT max(version)::int AS version FROM schema_migrations`;
  expect(version === 14, "schema still 14");
  console.log("Goal 15 columns intact after the old broker; schema 14");
} finally { await sql.close(); }
EOF
VERIFY=$(cd "$INT" && timeout 60 bun "$TMP/verify.ts" "$INT/ts/db.ts" "$TMP/database-url" "$SESSION_ID") || die "column check failed"
say "$VERIFY"

# The same /v1 sessions: the pins the old broker recorded are in the database.
start_broker "$INT" integration
check "roll forward: get_task shows the Goal 15 fields" \
  ".continue_of == \"g15-prev\" and .continued == \"resumed\" and .agent_session == \"$SESSION_ID\"" A get_task '{"id":"g15-next"}'
check "roll forward: assign a follow-up of the old broker's ticket" '.id == "rb-smoke-2" and .continue_of == "rb-smoke-1"' \
  A assign_task '{"id":"rb-smoke-2","worker":"W","body":"after rollback","force":true,"continue_of":"rb-smoke-1"}'
check "roll forward: its claim carries run.continue (no session recorded by the old broker)" \
  '.claimed_now == true and .run.continue == {"of":"rb-smoke-1","session":null,"previous_status":"done","previous_result":"smoke done"}' \
  W claim_task '{"id":"rb-smoke-2"}' ticket-model
stop_broker
