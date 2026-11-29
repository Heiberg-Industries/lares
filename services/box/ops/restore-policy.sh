#!/usr/bin/env bash
# Puts the database access rules back to version 2 when `lares update` has moved them but could not
# make the new release current, so the release that still is current can read this server.
# Run only through maintenance admission: maintenance-custody.py run-normal <prefix> restore-policy.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
PREFIX="${1:?restore-policy: the installation prefix is needed}"
OWNER=()
[ "${2:-}" != --test-owner ] || OWNER=(--test-owner)
[ "${LARES_MAINTENANCE_ADMITTED:-}" = 1 ] || { echo "restore-policy: run this only through maintenance admission." >&2; exit 78; }
python3 "$HERE/maintenance-custody.py" assert-normal-held "$PREFIX" restore-policy ${OWNER[@]+"${OWNER[@]}"}
python3 "$HERE/maintenance-custody.py" downgrade-policy "$PREFIX" ${OWNER[@]+"${OWNER[@]}"}
