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
mkdir -p "$work/checks"
for n in slack-public-lookup-channel slack-private-lookup-channel slack-public-lookup-dm slack-private-lookup-dm \
         slack-second-person web-chat-approval-card connect-new-server level-change-after-keeper-restart; do
  printf '#!/bin/sh\nexit 0\n' > "$work/checks/$n"; chmod +x "$work/checks/$n"
done
cat > "$work/good.conf" <<C
# made-up values
PREVIOUS_RELEASE=made-up-previous
INSTALL_PREVIOUS_CMD=made-up-install
CREATE_AGENT_CMD=made-up-create
INSTALL_BROWSER_CMD=made-up-browser
BACKUP_ARGS=made-up-backup-args
CONNECT_OUTSIDE_CMD=made-up-connect
CANDIDATE_RELEASE=made-up-candidate
SETTINGS_FILE=/made-up/settings
OUTSIDE_SERVER_FILE=/made-up/outside-secret-value
CHECKS_DIR=$work/checks
LOG_DIR=$work/logs
C
out=$(bash "$here/update-rehearsal.sh" --config "$work/good.conf" --dry-run 2>&1); code=$?
[ "$code" -eq 0 ] && ok "dry run exits 0" || bad "dry run exits $code"
for want in "would run: install the headless browser" "would run: take and verify a backup" "would run: update to the candidate release" "would run check: slack-second-person" \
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

# A candidate given as a file: the file form is used, and a missing file is refused.
printf 'made-up\n' > "$work/cand-file"
grep -v '^CANDIDATE_RELEASE' "$work/good.conf" > "$work/file.conf"; echo "CANDIDATE_RELEASE_FILE=$work/cand-file" >> "$work/file.conf"
out=$(bash "$here/update-rehearsal.sh" --config "$work/file.conf" --dry-run 2>&1); code=$?
[ "$code" -eq 0 ] && ok "file form dry run exits 0" || bad "file form dry run exits $code"
case "$out" in *"would run: update to the candidate release (from its release file)"*) ok "dry run names the file form" ;; *) bad "file form not named" ;; esac
case "$out" in *cand-file*|*made-up*) bad "dry run printed a path or value" ;; *) ok "file form prints no path" ;; esac
rm "$work/cand-file"
out=$(bash "$here/update-rehearsal.sh" --config "$work/file.conf" --dry-run 2>&1); code=$?
[ "$code" -eq 2 ] && ok "missing candidate file refused" || bad "missing candidate file exit $code"
case "$out" in *"CANDIDATE_RELEASE_FILE does not point at a file"*) ok "plain message for a missing file" ;; *) bad "no plain message: $out" ;; esac
grep -v '^CANDIDATE_RELEASE' "$work/good.conf" > "$work/neither.conf"
out=$(bash "$here/update-rehearsal.sh" --config "$work/neither.conf" --dry-run 2>&1); code=$?
[ "$code" -eq 2 ] && ok "neither form refused" || bad "neither form exit $code"
case "$out" in *"no CANDIDATE_RELEASE"*) ok "names the missing candidate" ;; *) bad "did not name the candidate" ;; esac
printf 'made-up\n' > "$work/cand-file"
{ cat "$work/good.conf"; echo "CANDIDATE_RELEASE_FILE=$work/cand-file"; } > "$work/both.conf"
out=$(bash "$here/update-rehearsal.sh" --config "$work/both.conf" --dry-run 2>&1); code=$?
[ "$code" -eq 2 ] && ok "both forms refused" || bad "both forms exit $code"
case "$out" in *"not both"*) ok "says not both" ;; *) bad "no 'not both' message" ;; esac

# A missing check file is found in the dry run.
mv "$work/checks/slack-second-person" "$work/second.moved"
out=$(bash "$here/update-rehearsal.sh" --config "$work/good.conf" --dry-run 2>&1); code=$?
[ "$code" -ne 0 ] && ok "dry run fails when a check file is missing" || bad "dry run passed with a missing check"
case "$out" in *"slack-second-person (NO executable"*) ok "names the missing check" ;; *) bad "did not name the missing check" ;; esac
mv "$work/second.moved" "$work/checks/slack-second-person"
# The real checks folder holds all eight, executable.
for n in slack-public-lookup-channel slack-private-lookup-channel slack-public-lookup-dm slack-private-lookup-dm \
         slack-second-person web-chat-approval-card connect-new-server level-change-after-keeper-restart; do
  [ -x "$here/checks/$n" ] && ok "repo check $n is executable" || bad "repo check $n missing"
done
# --checks-only runs the checks with the config path in the environment, and reports each.
printf '#!/bin/sh\n[ -f "$REHEARSAL_CONFIG" ] || exit 3\nexit 0\n' > "$work/checks/connect-new-server"
printf '#!/bin/sh\necho "the reason it failed"\nexit 1\n' > "$work/checks/slack-second-person"
out=$(bash "$here/update-rehearsal.sh" --config "$work/good.conf" --checks-only 2>&1); code=$?
[ "$code" -eq 1 ] && ok "checks-only exits 1 when a check fails" || bad "checks-only exit $code"
case "$out" in *"PASS  connect-new-server"*) ok "a passing check is reported (and got REHEARSAL_CONFIG)" ;; *) bad "pass not reported" ;; esac
case "$out" in *"FAIL  slack-second-person: the reason it failed"*) ok "a failing check's reason is reported" ;; *) bad "reason not reported" ;; esac
case "$out" in *"7 passed, 1 failed"*) ok "counts" ;; *) bad "counts wrong: $out" ;; esac
# The backup step comes before the update, and the update has no override flag.
dryout=$(bash "$here/update-rehearsal.sh" --config "$work/good.conf" --dry-run 2>&1)
bk=$(printf '%s\n' "$dryout" | grep -n 'take and verify a backup' | cut -d: -f1); up=$(printf '%s\n' "$dryout" | grep -n 'update to the candidate' | cut -d: -f1)
[ -n "$bk" ] && [ -n "$up" ] && [ "$bk" -lt "$up" ] && ok "the backup step comes before the update" || bad "backup step not before the update"
grep -q 'even-though-the-backup-is-unproven' "$here/update-rehearsal.sh" && bad "the rehearsal uses the backup override flag" || ok "no override flag"
# Nobody answers a question in a rehearsal: both update forms must say --yes, or the update stops and changes nothing.
[ "$(grep -c 'update_cmd=(sudo lares update .* --yes)' "$here/update-rehearsal.sh")" -eq 2 ] && ok "both update forms pass --yes" || bad "an update form lacks --yes"
# The browser steps and their files exist: wrappers executable, pinned package and lockfile present.
[ -f "$here/browser/pnpm-lock.yaml" ] && grep -q '"playwright-core": "1.63.0"' "$here/browser/package.json" && ok "browser package pinned with a lockfile" || bad "browser package not pinned"
for f in connect-outside-server connect-new-server web-chat-approval-card level-change-after-keeper-restart console; do
  [ -f "$here/browser/$f.mts" ] && ok "browser/$f.mts present" || bad "browser/$f.mts missing"
done
[ -x "$here/setup/connect-outside-server.sh" ] && ! grep -qd skip 'not written yet' "$here/setup/connect-outside-server.sh" "$here/checks/"* && ok "no step is a placeholder" || bad "a step is still a placeholder"
# A CHROMIUM_PATH set only in the config reaches the browser setup: no browser download happens.
mkdir -p "$work/bin"
printf '#!/bin/sh\necho "$*" >> "%s/pnpm.calls"\n' "$work" > "$work/bin/pnpm"; chmod +x "$work/bin/pnpm"
printf 'CHROMIUM_PATH=/made-up/chromium\n' > "$work/chromium.conf"
env -u CHROMIUM_PATH PATH="$work/bin:$PATH" REHEARSAL_CONFIG="$work/chromium.conf" sh "$here/setup/install-browser.sh" >/dev/null 2>&1
grep -q 'install --ignore-workspace' "$work/pnpm.calls" && ! grep -q 'playwright-core install' "$work/pnpm.calls" && ok "a configured Chromium skips the browser download" || bad "browser download ran despite CHROMIUM_PATH in the config"
: > "$work/pnpm.calls"; printf 'OTHER=1\n' > "$work/chromium.conf"
env -u CHROMIUM_PATH PATH="$work/bin:$PATH" REHEARSAL_CONFIG="$work/chromium.conf" sh "$here/setup/install-browser.sh" >/dev/null 2>&1
grep -q 'playwright-core install' "$work/pnpm.calls" && ok "without CHROMIUM_PATH the browser is downloaded" || bad "no download without CHROMIUM_PATH"
grep -q 'export CHROMIUM_PATH' "$here/update-rehearsal.sh" && ok "the runner exports CHROMIUM_PATH" || bad "runner does not export CHROMIUM_PATH"
exit $fail
