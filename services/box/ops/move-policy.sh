#!/usr/bin/env bash
# Moves the database access rules to this release's version, as the last step of `lares update`
# (after the new release is current), and makes the database read them. Run only through maintenance
# admission: maintenance-custody.py run-normal <prefix> move-policy -- <prefix> [--test-owner].
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
PREFIX="${1:?move-policy: the installation prefix is needed}"
OWNER=()
[ "${2:-}" != --test-owner ] || OWNER=(--test-owner)
[ "${LARES_MAINTENANCE_ADMITTED:-}" = 1 ] || { echo "move-policy: run this only through maintenance admission." >&2; exit 78; }
python3 "$HERE/maintenance-custody.py" assert-normal-held "$PREFIX" move-policy ${OWNER[@]+"${OWNER[@]}"}
state=$(python3 "$HERE/maintenance-custody.py" upgrade-policy "$PREFIX" ${OWNER[@]+"${OWNER[@]}"})
if [ "$state" = unchanged ]; then exit 0; fi
# The rules are on disk (or were, from an earlier stopped run); the database reads them only when told.
# shellcheck source=engine-run.sh
. "$HERE/engine-run.sh"
answer=""
for _ in 1 2 3 4 5 6 7 8 9 10; do
  answer=$(operator_db_run -f "${DB_COMPOSE_DIR:-${PREFIX%/}/opt/lares}/compose.yaml" -- psql -X -qAt -U lares_operator -d "${PGDATABASE:-lares_state}" -c "SELECT pg_reload_conf()" </dev/null 2>/dev/null) || answer=""
  [ "$(printf '%s' "$answer" | tr -d '\r[:space:]')" != t ] || break
  sleep 2
done
[ "$(printf '%s' "$answer" | tr -d '\r[:space:]')" = t ] || { echo "move-policy: the database did not confirm that it read its access rules again." >&2; exit 70; }
python3 "$HERE/maintenance-custody.py" policy-reloaded "$PREFIX" ${OWNER[@]+"${OWNER[@]}"}
