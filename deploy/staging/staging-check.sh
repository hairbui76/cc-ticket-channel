#!/usr/bin/env bash
# staging-check.sh ADAPTER [--fake] [--env-file FILE] [--model NAME [--effort LIST]] [--keep]
#
# One tiny real ticket per adapter against a THROWAWAY broker: a free high port, a throwaway database
# created from TEST_DATABASE_URL, throwaway tokens and a temp dir. It checks the result, the token_events
# row and the clean stop (SIGTERM, exit 0, session_released, no orphan processes), prints PASS/FAIL lines
# and removes everything it made. See deploy/staging/README.md.
#
#   ADAPTER     claude | codex | gemini   (claude-worker, codex-worker, gemini-worker on agy)
#   --fake      use the fake CLI from ts/testing/ instead of the real one (no login, no network)
#   --env-file  claude only: a mode-600 file holding CLAUDE_CODE_OAUTH_TOKEN=... (never printed)
#   --model     run the ticket on this model: an ID or (part of) a label from the worker's own model
#               list, set as the desired model config of the staging actor on the throwaway broker only
#   --effort    with --model: efforts to try in order, comma separated (e.g. low,medium)
#   --keep      keep the temp dir (logs) and print its path
#
# Environment: TEST_DATABASE_URL (required: a postgres URL whose role may CREATE DATABASE);
# STAGING_ONLINE_SECONDS (120), STAGING_TICKET_SECONDS (300), STAGING_STOP_SECONDS (40);
# STAGING_PROD_URL_FILES (space separated; default ~/.ticket-channel/database-url and database.url).
# Exit: 0 all PASS, 1 a FAIL, 2 refused to start or bad usage.
set -u

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
ROOT=$(cd "$HERE/../.." && pwd -P)
PROBE="$HERE/staging-probe.ts"

usage() {
    cat >&2 <<'EOF'
Usage: TEST_DATABASE_URL=postgres://... staging-check.sh claude|codex|gemini [--fake] [--env-file FILE]
         [--model NAME [--effort LIST]] [--keep]
EOF
    exit 2
}

refuse() {
    printf 'REFUSED: %s\n' "$1" >&2
    exit 2
}

# ---------------------------------------------------------------- arguments

ADAPTER_ARG=""
FAKE=0
KEEP=0
ENV_FILE=""
MODEL=""
EFFORT=""
while [ $# -gt 0 ]; do
    case $1 in
        --fake) FAKE=1 ;;
        --keep) KEEP=1 ;;
        --env-file)
            [ $# -ge 2 ] || usage
            ENV_FILE=$2
            shift
            ;;
        --model)
            { [ $# -ge 2 ] && [ -n "$2" ]; } || usage
            MODEL=$2
            shift
            ;;
        --effort)
            { [ $# -ge 2 ] && [ -n "$2" ]; } || usage
            EFFORT=$2
            shift
            ;;
        -h | --help) usage ;;
        -*) usage ;;
        *)
            [ -z "$ADAPTER_ARG" ] || usage
            ADAPTER_ARG=$1
            ;;
    esac
    shift
done
[ -n "$ADAPTER_ARG" ] || usage
[ -z "$EFFORT" ] || [ -n "$MODEL" ] || usage

case $ADAPTER_ARG in
    claude | claude-worker) ADAPTER=claude ACTOR=staging-claude CLI=claude KIND=claude ;;
    codex | codex-worker) ADAPTER=codex ACTOR=staging-codex CLI=codex KIND=codex ;;
    gemini | gemini-worker | agy) ADAPTER=gemini ACTOR=staging-gemini CLI=agy KIND=gemini ;;
    *) usage ;;
esac
COORD=staging-master

# The throwaway broker and the adapters never inherit a real deployment's settings.
for name in $(compgen -e); do
    case $name in TICKET_*) unset "$name" ;; esac
done
ONLINE_SECONDS=${STAGING_ONLINE_SECONDS:-120}
TICKET_SECONDS=${STAGING_TICKET_SECONDS:-300}
STOP_SECONDS=${STAGING_STOP_SECONDS:-40}
# The worker gives up on its own prompt a little before this script stops waiting for it.
WORKER_TIMEOUT=$((TICKET_SECONDS > 20 ? TICKET_SECONDS - 15 : 5))

# ---------------------------------------------------------------- pre-flight (nothing created yet)

command -v bun >/dev/null 2>&1 || refuse "bun is not on PATH"
[ -n "${TEST_DATABASE_URL:-}" ] || refuse "set TEST_DATABASE_URL to a test database server URL (a role that may CREATE DATABASE)"
[ "$ADAPTER" != codex ] || command -v setpriv >/dev/null 2>&1 || refuse "the Codex worker needs setpriv (util-linux) on PATH"

# Never run against the production database: compare with the URL files in ~/.ticket-channel. Only the
# comparison result is reported, never a URL.
PROD_FILES=${STAGING_PROD_URL_FILES-"${HOME:-/nonexistent}/.ticket-channel/database-url ${HOME:-/nonexistent}/.ticket-channel/database.url"}
read -r -a PROD_FILE_LIST <<<"$PROD_FILES"
(cd "$ROOT" && bun "$PROBE" guard "${PROD_FILE_LIST[@]}") || refuse "TEST_DATABASE_URL failed the production-database guard"

CLAUDE_TOKEN=""
if [ "$ADAPTER" = claude ] && [ "$FAKE" = 0 ]; then
    [ -n "$ENV_FILE" ] || refuse "claude needs --env-file FILE (mode 600) holding CLAUDE_CODE_OAUTH_TOKEN=..."
    if ! [ -f "$ENV_FILE" ] || ! [ -r "$ENV_FILE" ]; then refuse "--env-file is not a readable file"; fi
    mode=$(stat -c '%a' "$ENV_FILE") || refuse "cannot stat --env-file"
    [ "$(stat -c '%u' "$ENV_FILE")" = "$(id -u)" ] || refuse "--env-file must be owned by you"
    [ $((8#$mode & 8#077)) -eq 0 ] || refuse "--env-file must be mode 600 (it is $mode)"
    # Parsed, never sourced: only the one variable is read, and it is never printed.
    while IFS= read -r line || [ -n "$line" ]; do
        line=${line#export }
        case $line in
            CLAUDE_CODE_OAUTH_TOKEN=*)
                CLAUDE_TOKEN=${line#CLAUDE_CODE_OAUTH_TOKEN=}
                CLAUDE_TOKEN=${CLAUDE_TOKEN%$'\r'}
                case $CLAUDE_TOKEN in
                    \"*\") CLAUDE_TOKEN=${CLAUDE_TOKEN#\"} CLAUDE_TOKEN=${CLAUDE_TOKEN%\"} ;;
                    \'*\') CLAUDE_TOKEN=${CLAUDE_TOKEN#\'} CLAUDE_TOKEN=${CLAUDE_TOKEN%\'} ;;
                esac
                ;;
        esac
    done <"$ENV_FILE"
    [ -n "$CLAUDE_TOKEN" ] || refuse "--env-file has no CLAUDE_CODE_OAUTH_TOKEN=... line"
    case $CLAUDE_TOKEN in *[!\!-~]*) refuse "CLAUDE_CODE_OAUTH_TOKEN must be printable ASCII without spaces" ;; esac
elif [ -n "$ENV_FILE" ]; then
    printf 'INFO: --env-file is ignored (only the real claude check uses it)\n'
fi
# The ambient login variables are never passed on: claude gets the --env-file token only.
unset CLAUDE_CODE_OAUTH_TOKEN
[ "$ADAPTER" != claude ] || unset ANTHROPIC_API_KEY

CLI_PATH=""
if [ "$FAKE" = 0 ]; then
    CLI_PATH=$(command -v "$CLI") || refuse "the real $CLI is not on PATH (use --fake for the fake CLI)"
fi

# ---------------------------------------------------------------- state and cleanup

# The Claude worker runs its sessions in the bubblewrap sandbox (ts/claude-sandbox.ts), where /tmp is an
# empty tmpfs and ~/staging is hidden: its temp dir (workspace, fake CLI) goes to ~/.cache instead.
TMP_PARENT=${TMPDIR:-/tmp}
# STAGING_TMP_PARENT overrides it (tests: a short parent keeps the ask_master socket path under 107 bytes).
if [ "$ADAPTER" = claude ]; then
    TMP_PARENT=${STAGING_TMP_PARENT:-$HOME/.cache/ticket-staging}
    mkdir -p "$TMP_PARENT" && chmod 700 "$TMP_PARENT" || refuse "cannot create $TMP_PARENT"
fi
T=$(mktemp -d "$TMP_PARENT/staging-check.XXXXXX") || refuse "cannot create a temp dir"
chmod 700 "$T"
mkdir -p "$T/work" "$T/state" "$T/bin"
umask 077
# The staging database URL and the throwaway tokens live in the worker's --state-dir, which the Claude
# worker's sandbox hides from its sessions (ts/claude-sandbox.ts): a staged session cannot read them.
# A canary there proves it on every claude run (the CLI wrapper below looks for it inside the session).
SECRETS="$T/state/secrets"
KEYS="$SECRETS/keys"
DB_URL_FILE="$SECRETS/database-url"
# The dashboard signs in an admin identity only, by its ID and password (migration 21): the probe uses this one.
ADMIN_TOKEN_FILE="$SECRETS/staging-admin.admin-token"
ADMIN_PASSWORD_FILE="$SECRETS/staging-admin.password"
mkdir -p "$SECRETS"
SECRETS_CANARY="$SECRETS/.ticket-sandbox-canary-staging"
od -An -tx1 -N16 /dev/urandom | tr -d ' \n' >"$SECRETS_CANARY"
BASE=""
BROKER_PID=""
WORKER_JOB=""
WORKER_PID=""
DB_CREATED=0
FAILS=0
declare -A TRACKED=()

pass() { printf 'PASS: %s\n' "$1"; }
fail() { printf 'FAIL: %s\n' "$1"; FAILS=$((FAILS + 1)); }
info() { printf 'INFO: %s\n' "$1"; }
warn() { printf 'WARN: %s\n' "$1"; }

# Prints stdin with every known secret (and the database URL) replaced.
redact() {
    local line secret
    while IFS= read -r line || [ -n "$line" ]; do
        for secret in "$CLAUDE_TOKEN" "${TEST_DATABASE_URL:-}" "${COORD_TOKEN:-}" "${WORKER_TOKEN:-}" "${ADMIN_TOKEN:-}" "${ADMIN_PASSWORD:-}"; do
            [ -z "$secret" ] || line=${line//"$secret"/[redacted]}
        done
        printf '%s\n' "$line"
    done
}

show_tail() {
    [ -s "$2" ] || return 0
    printf -- '---- last lines of the %s log ----\n' "$1"
    tail -n 30 "$2" | redact
    printf -- '----\n'
}

starttime() {
    local stat fields
    stat=$(cat "/proc/$1/stat" 2>/dev/null) || return 1
    stat=${stat##*) }
    read -r -a fields <<<"$stat"
    printf '%s' "${fields[19]:-}"
}

# Every descendant pid of $1, from one ps snapshot.
descendants() {
    ps -eo pid=,ppid= 2>/dev/null | awk -v root="$1" '
        { parent[$1] = $2; pids[n++] = $1 }
        END {
            found[root] = 1; changed = 1
            while (changed) {
                changed = 0
                for (i = 0; i < n; i++) {
                    p = pids[i]
                    if (!(p in found) && (parent[p] in found)) { found[p] = 1; changed = 1; print p }
                }
            }
        }'
}

# Remember the worker's descendants (with their start times, so a reused pid is never mistaken for one).
track() {
    [ -n "$WORKER_PID" ] || return 0
    local pid start
    while IFS= read -r pid; do
        [ -n "$pid" ] || continue
        [ -z "${TRACKED[$pid]:-}" ] || continue
        start=$(starttime "$pid") || continue
        TRACKED[$pid]=$start
    done < <(descendants "$WORKER_PID")
}

worker_alive() { [ -n "$WORKER_PID" ] && kill -0 "$WORKER_PID" 2>/dev/null; }

# Pids that should be gone after a clean stop: tracked descendants, anything whose cwd is in the temp
# dir, anything left in the worker's session, and (with --fake) every pid a fake CLI logged.
leftovers() {
    local pid start dir log
    declare -A found=()
    for pid in "${!TRACKED[@]}"; do
        start=$(starttime "$pid") || continue
        [ "$start" = "${TRACKED[$pid]}" ] && found[$pid]=1
    done
    for dir in /proc/[0-9]*; do
        pid=${dir#/proc/}
        case $(readlink "$dir/cwd" 2>/dev/null) in "$T" | "$T"/*) found[$pid]=1 ;; esac
    done
    if [ -n "$WORKER_PID" ]; then
        while IFS= read -r pid; do
            [ -n "$pid" ] && found[$pid]=1
        done < <(ps -eo pid=,sid= 2>/dev/null | awk -v sid="$WORKER_PID" '$2 == sid { print $1 }')
    fi
    if [ "$FAKE" = 1 ]; then
        for log in "$T"/fake-*.log; do
            [ -f "$log" ] || continue
            while IFS= read -r pid; do
                [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && found[$pid]=1
            done < <(grep -o '"pid":[0-9]*' "$log" 2>/dev/null | cut -d: -f2 | sort -u)
        done
    fi
    for pid in "${!found[@]}"; do
        [ "$pid" != "$$" ] && [ "$pid" != "${BROKER_PID:-0}" ] && kill -0 "$pid" 2>/dev/null || continue
        # A zombie runs nothing and holds no files; it waits for its parent (systemd, or whatever
        # subreaper adopted it) to reap it, so it is not an escaped process. kill -0 succeeds on it.
        [ "$(proc_state "$pid")" = Z ] && continue
        printf '%s\n' "$pid"
    done
}

# The state letter of a pid (R, S, Z, ...), empty if it is gone.
proc_state() {
    local stat
    stat=$(cat "/proc/$1/stat" 2>/dev/null) || return 0
    stat=${stat##*) }
    printf '%s' "${stat%% *}"
}

# shellcheck disable=SC2317,SC2329  # runs from the EXIT trap (SC2317 in shellcheck 0.9, SC2329 later)
cleanup() {
    local rc=$?
    trap - EXIT INT TERM HUP
    if worker_alive; then
        kill -TERM -- "-$WORKER_PID" 2>/dev/null
        for _ in 1 2 3 4 5 6 7 8 9 10; do worker_alive || break; sleep 0.5; done
        kill -KILL -- "-$WORKER_PID" 2>/dev/null
    fi
    local pid
    while IFS= read -r pid; do
        [ -z "$pid" ] || kill -KILL "$pid" 2>/dev/null
    done < <(leftovers 2>/dev/null)
    if [ -n "$BROKER_PID" ] && kill -0 "$BROKER_PID" 2>/dev/null; then
        kill -TERM "$BROKER_PID" 2>/dev/null
        for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do kill -0 "$BROKER_PID" 2>/dev/null || break; sleep 0.5; done
        kill -KILL "$BROKER_PID" 2>/dev/null
    fi
    [ -z "$WORKER_JOB" ] || wait "$WORKER_JOB" 2>/dev/null
    [ -z "$BROKER_PID" ] || wait "$BROKER_PID" 2>/dev/null
    if [ "$DB_CREATED" = 1 ]; then
        (cd "$ROOT" && bun "$PROBE" db-drop "$DB_URL_FILE" 2>&1 | redact) || warn "could not drop the throwaway database"
    fi
    if [ "$KEEP" = 1 ]; then
        info "kept $T (logs: broker.log, worker.log)"
    else
        rm -rf "$T"
    fi
    exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

probe() {
    (cd "$ROOT" && STAGING_BASE=$BASE STAGING_ADMIN_PASSWORD_FILE=$ADMIN_PASSWORD_FILE STAGING_DB_URL_FILE=$DB_URL_FILE \
        exec bun "$PROBE" "$@")
}

# Runs a probe that waits for something, while watching that the worker stays alive and tracking its children.
probe_watching_worker() {
    local out=$1 child status
    shift
    probe "$@" >"$out" 2>"$out.err" &
    child=$!
    while kill -0 "$child" 2>/dev/null; do
        track
        if ! worker_alive; then
            kill "$child" 2>/dev/null
            wait "$child" 2>/dev/null
            return 99
        fi
        sleep 0.5
    done
    wait "$child"
    status=$?
    return "$status"
}

printf 'INFO: staging check of %s (%s) as %s\n' "$ADAPTER" "$([ "$FAKE" = 1 ] && echo "fake CLI" || echo "real CLI")" "$ACTOR"

# ---------------------------------------------------------------- throwaway database, tokens, broker

if ! created=$(cd "$ROOT" && bun "$PROBE" db-create "$DB_URL_FILE" 2>"$T/db.err"); then
    redact <"$T/db.err" >&2
    refuse "could not create the throwaway database (does TEST_DATABASE_URL name a role that may CREATE DATABASE?)"
fi
DB_CREATED=1
pass "throwaway database ready (${created#created })"

(cd "$ROOT" && bun ts/broker.ts init --keys "$KEYS" --coordinator "$COORD" --worker "$ACTOR") >"$T/init.log" 2>&1 \
    || { fail "could not create the throwaway tokens"; show_tail init "$T/init.log"; exit 1; }
COORD_TOKEN=$(tr -d '\n' <"$KEYS/$COORD.token")
WORKER_TOKEN=$(tr -d '\n' <"$KEYS/$ACTOR.token")
ADMIN_PASSWORD="staging-$(od -An -tx1 -N16 /dev/urandom | tr -d ' \n')"
(umask 077 && printf '%s\n' "$ADMIN_PASSWORD" >"$ADMIN_PASSWORD_FILE")
(cd "$ROOT" && unset TEST_DATABASE_URL && exec bun ts/broker.ts add-admin staging-admin --password --stdin --keys "$KEYS" --coordinator "$COORD" \
    --database-url-file "$DB_URL_FILE") <"$ADMIN_PASSWORD_FILE" >"$ADMIN_TOKEN_FILE" 2>"$T/admin.log" \
    || { fail "could not create the throwaway admin"; show_tail add-admin "$T/admin.log"; exit 1; }
ADMIN_TOKEN=$(tr -d '\n' <"$ADMIN_TOKEN_FILE")
pass "throwaway coordinator ($COORD), worker ($ACTOR) and admin (staging-admin) tokens created"

free_port() {
    local port
    for _ in $(seq 1 100); do
        port=$((20000 + (RANDOM * 32768 + RANDOM) % 40000))
        # Nobody listening there: the connection is refused.
        if ! (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
            printf '%s' "$port"
            return 0
        fi
    done
    return 1
}

for _ in 1 2 3 4 5; do
    PORT=$(free_port) || { fail "no free port found"; exit 1; }
    [ "$PORT" != 8765 ] || continue
    : >"$T/broker.log"
    (cd "$ROOT" && unset TEST_DATABASE_URL && exec bun ts/broker.ts serve --keys "$KEYS" --coordinator "$COORD" \
        --database-url-file "$DB_URL_FILE" --host 127.0.0.1 --port "$PORT") >"$T/broker.log" 2>&1 &
    BROKER_PID=$!
    for _ in $(seq 1 100); do
        grep -q Listening "$T/broker.log" 2>/dev/null && break
        kill -0 "$BROKER_PID" 2>/dev/null || break
        sleep 0.2
    done
    if grep -q Listening "$T/broker.log" 2>/dev/null && kill -0 "$BROKER_PID" 2>/dev/null; then
        BASE="http://127.0.0.1:$PORT"
        break
    fi
    wait "$BROKER_PID" 2>/dev/null
    BROKER_PID=""
done
if [ -z "$BASE" ]; then
    fail "the throwaway broker did not start"
    show_tail broker "$T/broker.log"
    exit 1
fi
pass "throwaway broker listening on 127.0.0.1:$PORT (never 8765)"

# ---------------------------------------------------------------- the adapter

WORK_ENV=()
case $ADAPTER in
    claude)
        WORKER_ARGS=(ts/claude-worker.ts --actor "$ACTOR" --broker "$BASE" --token-file "$KEYS/$ACTOR.token" --cwd "$T/work"
            --state-dir "$T/state" --timeout "$WORKER_TIMEOUT" --stop-grace 5)
        ;;
    codex)
        WORKER_ARGS=(ts/codex-worker.ts --actor "$ACTOR" --broker "$BASE" --token-file "$KEYS/$ACTOR.token" --cwd "$T/work"
            --timeout "$WORKER_TIMEOUT" --thread-file "$T/state/$ACTOR.thread")
        ;;
    gemini)
        WORKER_ARGS=(ts/gemini-worker.ts --actor "$ACTOR" --broker "$BASE" --token-file "$KEYS/$ACTOR.token" --cwd "$T/work"
            --timeout "$WORKER_TIMEOUT" --session-file "$T/state/$ACTOR.session")
        WORK_ENV+=(TICKET_AGENT_PROFILE=agy)
        ;;
esac

BUN_PATH=$(command -v bun)
if [ "$FAKE" = 1 ]; then
    # The fake CLI answers to the real CLI's name, first on PATH, with its own logs and homes in the temp dir.
    case $ADAPTER in
        claude) FAKE_SCRIPT=fake-claude.ts; WORK_ENV+=(FAKE_CLAUDE_LOG="$T/fake-claude.log" CLAUDE_CODE_OAUTH_TOKEN=fake-oauth-value) ;;
        # FAKE_CODEX_TOKEN_SAMPLES: the fake App Server reports token usage only when asked to.
        codex) FAKE_SCRIPT=fake-codex.ts; WORK_ENV+=(FAKE_CODEX_LOG="$T/fake-codex.log" CODEX_HOME="$T/codex-home" FAKE_CODEX_TOKEN_SAMPLES=1) ;;
        # FAKE_ACP_CONFIG_OPTIONS: model and thinking-level selects, like the real agy.
        gemini) FAKE_SCRIPT=fake-acp.ts; WORK_ENV+=(FAKE_ACP_LOG="$T/fake-acp.log" GEMINI_CLI_HOME="$T/gemini-home" FAKE_ACP_CONFIG_OPTIONS=1) ;;
    esac
    printf '#!/bin/sh\nexec "%s" "%s/ts/testing/%s" "$@"\n' "$BUN_PATH" "$ROOT" "$FAKE_SCRIPT" >"$T/bin/$CLI"
    chmod 700 "$T/bin/$CLI"
    CLI_PATH="$T/bin/$CLI"
    WORK_ENV+=(PATH="$T/bin:$PATH")
    # Never reach a real account from a fake run.
    for name in ANTHROPIC_API_KEY OPENAI_API_KEY GEMINI_API_KEY; do unset "$name"; done
else
    [ "$ADAPTER" != claude ] || WORK_ENV+=(CLAUDE_CODE_OAUTH_TOKEN="$CLAUDE_TOKEN")
fi
if [ "$ADAPTER" = claude ]; then
    # Every session starts through this wrapper, inside the sandbox: it records whether the staging
    # secrets are in sight (existence tests only, nothing is read), then runs the CLI.
    printf '#!/bin/sh\nif [ -e "%s" ] || [ -e "%s" ] || [ -e "%s" ]; then v=VISIBLE; else v=hidden; fi\necho "$v" >>"%s"\nexec "%s" "$@"\n' \
        "$SECRETS_CANARY" "$DB_URL_FILE" "$KEYS" "$T/session-secrets.log" "$CLI_PATH" >"$T/bin/claude-session"
    chmod 700 "$T/bin/claude-session"
    WORKER_ARGS+=(--claude "$T/bin/claude-session")
fi
[ "$ADAPTER" != codex ] || WORKER_ARGS+=(--codex "$CLI_PATH")
# A label for the dashboard so no account file or login file is read for it.
WORK_ENV+=(TICKET_ACCOUNT="$ACTOR@example.test")

# Its own session and process group (the pid file holds the worker's own pid), so SIGTERM goes to the
# worker alone, as systemd sends it, and anything it leaves behind is found by its session.
(
    cd "$ROOT" || exit 2
    unset TEST_DATABASE_URL
    for assignment in "${WORK_ENV[@]}"; do export "${assignment?}"; done
    # shellcheck disable=SC2016  # $$ and $0 must expand in the inner bash
    exec setsid -w bash -c 'echo $$ >"$0"; exec bun "$@"' "$T/worker.pid" "${WORKER_ARGS[@]}"
) >"$T/worker.log" 2>&1 &
WORKER_JOB=$!
for _ in $(seq 1 50); do
    [ -s "$T/worker.pid" ] && break
    sleep 0.1
done
WORKER_PID=$(cat "$T/worker.pid" 2>/dev/null || true)
if [ -z "$WORKER_PID" ]; then
    fail "the $ADAPTER worker did not start"
    show_tail worker "$T/worker.log"
    exit 1
fi

if ! probe_watching_worker "$T/online.out" online "$ACTOR" "$ONLINE_SECONDS"; then
    fail "$ACTOR did not come online within ${ONLINE_SECONDS}s$(worker_alive || echo ' (the worker exited)')"
    show_tail worker "$T/worker.log"
    exit 1
fi
kind=$(cat "$T/online.out")
pass "$ACTOR online as a $kind session"
[ "$kind" = "$KIND" ] || warn "expected the session kind $KIND, the broker says $kind"
track

# ---------------------------------------------------------------- the model (optional)

# Set on the throwaway broker only, as the staging actor's desired model config: never a real actor's.
MODEL_ID=""
MODEL_EFFORT=""
if [ -n "$MODEL" ]; then
    if probe model "$ACTOR" "$MODEL" "$EFFORT" "$ONLINE_SECONDS" >"$T/model.out" 2>"$T/model.err"; then
        IFS=$'\t' read -r MODEL_ID label MODEL_EFFORT <"$T/model.out"
        pass "model for $ACTOR on the throwaway broker: $MODEL_ID ($label), effort $MODEL_EFFORT"
    else
        fail "could not set the model '$MODEL'$([ -z "$EFFORT" ] || printf ' with effort %s' "$EFFORT")"
        redact <"$T/model.err"
        exit 1
    fi
fi

# ---------------------------------------------------------------- one tiny ticket

TICKET="staging-pong-$$"
BODY="Reply with the single word PONG and nothing else. Do not edit any files and do not run any commands."
PATTERN='(^|[^A-Za-z])PONG([^A-Za-z]|$)'
if [ "$FAKE" = 1 ]; then
    # The fake CLIs answer a ticket that says "quick" (Done ...) and echo the rest.
    BODY="$BODY quick"
    PATTERN='^Done'
fi
if ! probe assign "$TICKET" "$ACTOR" "$BODY" >"$T/assign.out" 2>&1; then
    fail "could not assign the ticket"
    redact <"$T/assign.out"
    exit 1
fi
info "assigned ticket $TICKET; waiting up to ${TICKET_SECONDS}s for it to finish"
probe_watching_worker "$T/ticket.out" wait "$TICKET" "$TICKET_SECONDS"
status=$?
if [ "$status" = 99 ]; then
    fail "the worker exited while ticket $TICKET ran"
elif [ "$status" != 0 ]; then
    fail "ticket $TICKET did not reach a final status within ${TICKET_SECONDS}s"
else
    final=$(head -n 1 "$T/ticket.out")
    result=$(tail -n +2 "$T/ticket.out")
    shown=$(printf '%s' "$result" | head -c 200 | tr '\n' ' ' | redact)
    if [ "$final" = "STATUS done" ]; then
        pass "ticket $TICKET is done"
    else
        fail "ticket $TICKET ended as '${final#STATUS }': $shown"
    fi
    if [[ $result =~ $PATTERN ]]; then
        pass "the result is as expected: $shown"
    else
        fail "the result is not as expected: $shown"
    fi
fi
track

if probe tokens "$ACTOR" "$TICKET" 60 >"$T/tokens.out" 2>"$T/tokens.err"; then
    pass "token_events row for the ticket: $(cat "$T/tokens.out")"
else
    fail "no token_events row for the ticket within 60s"
    redact <"$T/tokens.err"
fi

if [ -n "$MODEL_ID" ]; then
    if probe current "$ACTOR" >"$T/current.out" 2>"$T/current.err"; then
        IFS=$'\t' read -r cur_model cur_effort <"$T/current.out"
        if [ "$cur_model" = "$MODEL_ID" ] && { [ "$MODEL_EFFORT" = - ] || [ "$cur_effort" = "$MODEL_EFFORT" ]; }; then
            pass "the worker reports running $cur_model, effort $cur_effort"
        else
            fail "the worker reports running $cur_model, effort $cur_effort (expected $MODEL_ID, effort $MODEL_EFFORT)"
        fi
    else
        fail "the worker reported no current model"
        redact <"$T/current.err"
    fi
fi

if [ "$ADAPTER" = claude ]; then
    if [ ! -s "$T/session-secrets.log" ]; then
        fail "no staged session reported on the staging secrets (the session wrapper did not run)"
    elif grep -qv '^hidden$' "$T/session-secrets.log"; then
        fail "a staged session could see the staging secrets (database URL, tokens, canary) in $SECRETS"
    else
        pass "the staged session could not see the staging secrets (canary, database URL, tokens; $(wc -l <"$T/session-secrets.log") session start(s))"
    fi
fi

if [ -n "$(find "$T/work" -mindepth 1 -print -quit)" ]; then
    warn "the workspace is not empty: the ticket said to edit nothing ($(find "$T/work" -mindepth 1 | wc -l) entries)"
else
    pass "the workspace is untouched"
fi

# ---------------------------------------------------------------- clean stop

if worker_alive; then
    kill -TERM "$WORKER_PID" 2>/dev/null
    for _ in $(seq 1 $((STOP_SECONDS * 2))); do
        worker_alive || break
        track
        sleep 0.5
    done
    if worker_alive; then
        fail "the worker did not stop within ${STOP_SECONDS}s of SIGTERM"
        kill -KILL -- "-$WORKER_PID" 2>/dev/null
    fi
    wait "$WORKER_JOB" 2>/dev/null
    code=$?
    WORKER_JOB=""
    if [ "$code" = 0 ]; then
        pass "SIGTERM: the worker exited 0"
    else
        fail "SIGTERM: the worker exited $code (expected 0)"
    fi
else
    fail "the worker was already gone before SIGTERM"
fi

if probe released "$ACTOR" 20 >/dev/null 2>"$T/released.err"; then
    pass "session_released is recorded and the pin is released"
else
    fail "no session_released event, or the pin is still held"
    redact <"$T/released.err"
fi

left=""
for _ in $(seq 1 20); do
    left=$(leftovers | tr '\n' ' ')
    [ -z "${left// /}" ] && break
    sleep 0.5
done
if [ -z "${left// /}" ]; then
    pass "no orphan processes (${#TRACKED[@]} child processes seen)"
else
    fail "orphan processes remain: $(for pid in $left; do printf '%s(%s) ' "$pid" "$(ps -o comm=,stat=,ppid= -p "$pid" 2>/dev/null | awk '{ print $1 " " $2 " ppid " $3 }')"; done)"
fi

if [ "$FAILS" != 0 ]; then
    show_tail worker "$T/worker.log"
    show_tail broker "$T/broker.log"
    printf 'RESULT: FAIL (%s failed checks)\n' "$FAILS"
    exit 1
fi
printf 'RESULT: PASS (%s, %s)\n' "$ADAPTER" "$([ "$FAKE" = 1 ] && echo fake || echo real)"
exit 0
