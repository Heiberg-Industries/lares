#!/bin/bash
# Rehearsal setup: install the PREVIOUS release fresh on the throwaway server.
# The runner exports PREVIOUS_RELEASE. Runs the repository's own installer for that release.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
: "${PREVIOUS_RELEASE:?the runner sets PREVIOUS_RELEASE}"
exec sudo bash "$here/../../../services/box/ops/get-lares.sh" --release "$PREVIOUS_RELEASE"
