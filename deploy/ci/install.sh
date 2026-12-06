#!/bin/sh
# Install the CI runner as the system user ticketci (Goal 20). Run as root from a checkout:
#   sudo deploy/ci/install.sh
# Idempotent: rerun it to deploy a new runner version. It creates the user (no login shell, no sudo,
# home /home/ticketci mode 700) and its directories, copies the operator's bun and uv binaries
# (BUN_BIN, UV_BIN; default: the sudo user's ~/.bun/bin/bun and ~/.local/bin/uv) and the runner to
# /opt/ticket-ci (owned by root), builds ticketci's test venv (scripts/test-venv.ts) and installs the
# system unit ticket-ci.service (daemon-reload; NOT enabled, NOT started).
# It never creates, reads or prints a token, key or database URL: the operator adds
# ~ticketci/.config/ticket-ci/ci.token and test-database-url (mode 600, owner ticketci) afterwards.
set -eu

CI_USER=ticketci
CI_HOME=/home/ticketci
OPT=/opt/ticket-ci
UNIT=/etc/systemd/system/ticket-ci.service

[ "$(id -u)" = 0 ] || { echo "install.sh: run as root (sudo)" >&2; exit 1; }
REPO=$(cd "$(dirname "$0")/../.." && pwd)
OPERATOR_HOME=$(getent passwd "${SUDO_USER:-root}" | cut -d: -f6)
BUN_BIN=${BUN_BIN:-$OPERATOR_HOME/.bun/bin/bun}
UV_BIN=${UV_BIN:-$OPERATOR_HOME/.local/bin/uv}
for bin in "$BUN_BIN" "$UV_BIN" /usr/bin/bwrap /usr/bin/setpriv /usr/bin/ionice; do
  [ -x "$bin" ] || { echo "install.sh: $bin is missing or not executable (set BUN_BIN / UV_BIN)" >&2; exit 1; }
done
[ -f /etc/apparmor.d/bwrap ] || echo "install.sh: warning: /etc/apparmor.d/bwrap is missing; the masked steps need it (deploy/systemd/README.md)" >&2

# The user: a system account, locked password, no login shell, in no other group (no sudo).
if ! id "$CI_USER" >/dev/null 2>&1; then
  useradd --system --user-group --home-dir "$CI_HOME" --no-create-home --shell /usr/sbin/nologin "$CI_USER"
  echo "created user $CI_USER"
fi
[ "$(getent passwd "$CI_USER" | cut -d: -f6)" = "$CI_HOME" ] || { echo "install.sh: $CI_USER's home is not $CI_HOME" >&2; exit 1; }

# Inside a home the CI user owns, root never creates, chmods or writes anything (a planted symlink
# would redirect it): root makes the home itself (refused if it is a symlink; /home is root's), the
# rest is created as ticketci. The binaries and the runner live in /opt/ticket-ci, owned by root.
[ ! -L "$CI_HOME" ] || { echo "install.sh: $CI_HOME is a symlink" >&2; exit 1; }
install -d -o "$CI_USER" -g "$CI_USER" -m 700 "$CI_HOME"
chmod 700 "$CI_HOME"
as_ci() { (cd / && runuser -u "$CI_USER" -- "$@"); }
as_ci install -d -m 700 "$CI_HOME/.config" "$CI_HOME/.config/ticket-ci" "$CI_HOME/.cache" "$CI_HOME/.local" "$CI_HOME/.local/state" "$CI_HOME/ci"
as_ci chmod 700 "$CI_HOME/.config/ticket-ci"
# The env template holds no secret (deploy/ci/env.example); root reads it, ticketci writes it once.
as_ci sh -c 'umask 077; [ -e "$1" ] || [ -L "$1" ] || { cat > "$1" && echo "installed $1 from deploy/ci/env.example"; }' sh \
  "$CI_HOME/.config/ticket-ci/env" < "$REPO/deploy/ci/env.example"

install -d -o root -g root -m 755 "$OPT" "$OPT/bin" "$OPT/scripts"
install -o root -g root -m 755 "$BUN_BIN" "$OPT/bin/bun"
install -o root -g root -m 755 "$UV_BIN" "$OPT/bin/uv"
install -o root -g root -m 644 "$REPO/scripts/ci-runner.ts" "$OPT/ci-runner.ts"
install -o root -g root -m 644 "$REPO/scripts/test-venv.ts" "$OPT/scripts/test-venv.ts"
install -o root -g root -m 644 "$REPO/requirements.txt" "$OPT/requirements.txt"

# ticketci's test venv in ~/.cache/ticket-test-venv: the masked test command reuses it read-only
# while requirements.txt matches (else it builds a per-run one in its private /tmp).
as_ci env -i HOME="$CI_HOME" PATH="$OPT/bin:/usr/bin:/bin" "$OPT/bin/bun" "$OPT/scripts/test-venv.ts" >/dev/null
echo "test venv ready in $CI_HOME/.cache/ticket-test-venv"

install -o root -g root -m 644 "$REPO/deploy/ci/ticket-ci.service" "$UNIT"
systemctl daemon-reload
echo "installed $UNIT (not enabled). Next: the token and test-database-url files, then systemctl enable --now ticket-ci (docs/ci.md)."
echo "A running ticket-ci keeps the old runner until: systemctl try-restart ticket-ci"
