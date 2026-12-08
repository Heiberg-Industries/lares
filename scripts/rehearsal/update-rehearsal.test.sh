#!/bin/sh
# Test for update-rehearsal.sh --dry-run. Needs no server and no Docker: dry-run runs nothing.
#   sh scripts/rehearsal/update-rehearsal.test.sh
set -u
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/update-rehearsal-test.XXXXXX") || exit 1
trap 'rm -rf "$work"' EXIT
fail=0
ok() { echo "ok: $1"; }
bad() { echo "FAIL: $1"; fail=1; }
cat > "$work/good.conf" <<C
# made-up values
PREVIOUS_RELEASE=made-up-previous
INSTALL_PREVIOUS_CMD=made-up-install
CREATE_AGENT_CMD=made-up-create
CONNECT_OUTSIDE_CMD=made-up-connect
CANDIDATE_RELEASE=made-up-candidate
SETTINGS_FILE=/made-up/settings
OUTSIDE_SERVER_FILE=/made-up/outside-secret-value
CHECKS_DIR=$work/checks
LOG_DIR=$work/logs
C
out=$(bash "$here/update-rehearsal.sh" --config "$work/good.conf" --dry-run 2>&1); code=$?
[ "$code" -eq 0 ] && ok "dry run exits 0" || bad "dry run exits $code"
for want in "would run: update to the candidate release" "would run check: slack-second-person" \
            "would run check: web-chat-approval-card" "would run check: level-change-after-keeper-restart" "dry run: nothing was run."; do
  case "$out" in *"$want"*) ok "prints: $want" ;; *) bad "missing: $want" ;; esac
done
case "$out" in *made-up*) bad "dry run printed a config value" ;; *) ok "prints no config value" ;; esac
[ ! -e "$work/logs" ] && ok "dry run wrote nothing" || bad "dry run created the log folder"
grep -v '^CANDIDATE_RELEASE' "$work/good.conf" > "$work/short.conf"
out=$(bash "$here/update-rehearsal.sh" --config "$work/short.conf" --dry-run 2>&1); code=$?
[ "$code" -eq 2 ] && ok "missing key refused" || bad "missing key exit $code"
case "$out" in *"no CANDIDATE_RELEASE"*) ok "names the missing key" ;; *) bad "did not name the key" ;; esac
bash "$here/update-rehearsal.sh" --dry-run >/dev/null 2>&1; [ $? -eq 2 ] && ok "no config refused" || bad "no config accepted"
timeout 10 bash "$here/update-rehearsal.sh" --config >/dev/null 2>&1; [ $? -eq 2 ] && ok "--config without a file refused" || bad "--config without a file not refused"
exit $fail
