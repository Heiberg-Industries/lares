#!/bin/bash
# Scripted rehearsal of an update from the previous release to a candidate release, for a THROWAWAY
# server only. Run it before each test release is published (ADR-0021). Never run it on a server
# that holds anyone's real data.
#
#   scripts/rehearsal/update-rehearsal.sh --config FILE [--dry-run | --checks-only]
#
# FILE lives on the throwaway server, never in this repository. It holds KEY=value lines:
#   PREVIOUS_RELEASE   the previous release's name
#   INSTALL_PREVIOUS_CMD  command that installs the previous release fresh (for example the
#                      get-lares.sh run for that release); it may read PREVIOUS_RELEASE
#   CREATE_AGENT_CMD   command that creates the test agent from SETTINGS_FILE
#   INSTALL_BROWSER_CMD  command that puts the headless browser on this server (setup/install-browser.sh)
#   BACKUP_ARGS        the options for `lares backups` (where backups go); the rehearsal takes and verifies a
#                      backup with the normal command before updating, because the update refuses without one
#   CONNECT_OUTSIDE_CMD  command that connects one real outside server with the test key from
#                      OUTSIDE_SERVER_FILE, confirms its levels and saves the token
#   CANDIDATE_RELEASE  release record to update to, by name (a release already on main)
#   CANDIDATE_RELEASE_FILE  instead of CANDIDATE_RELEASE: path on this server to the candidate's release file, for a
#                      test release whose record is only on its release branch and not on main yet. Set exactly one
#                      of the two; setting both is refused. The update then runs `lares update --release-file`.
#   SETTINGS_FILE      settings file for the test agent (on this server)
#   OUTSIDE_SERVER_FILE  file with the outside server's address and test key (on this server)
#   CHECKS_DIR         folder of executable live checks (on this server), one file per check below
#   LOG_DIR            where container logs are saved before anything is replaced
# Each check file is run with no arguments and passes when it exits 0. The files read their own
# secrets and addresses from this server; nothing here knows them.
#
# The checks live in scripts/rehearsal/checks/ and read their own settings from the files FILE names
# (see rehearsal.conf.example); the runner gives them the config path in REHEARSAL_CONFIG.
# --checks-only skips the install, the agent, the update and the log saving and runs just the checks.
#
# --dry-run reads and validates FILE (the names only, never the values), prints every step it would
# take (including which update form it would use) and each check it would run, and touches nothing: no Docker,
# no network, no server commands. With CANDIDATE_RELEASE_FILE it only checks that the file exists.
set -u

CHECKS=(
  slack-public-lookup-channel slack-private-lookup-channel
  slack-public-lookup-dm slack-private-lookup-dm
  slack-second-person web-chat-approval-card connect-new-server
  level-change-after-keeper-restart
)
REQUIRED=(INSTALL_BROWSER_CMD BACKUP_ARGS INSTALL_PREVIOUS_CMD CREATE_AGENT_CMD CONNECT_OUTSIDE_CMD PREVIOUS_RELEASE SETTINGS_FILE OUTSIDE_SERVER_FILE CHECKS_DIR LOG_DIR)

config=""; dry=0; only=0
while [ $# -gt 0 ]; do
  case "$1" in
    --config)
      [ $# -ge 2 ] && [ -n "$2" ] || { echo "rehearsal: --config needs a FILE after it" >&2; exit 2; }
      config="$2"; shift 2 ;;
    --dry-run) dry=1; shift ;;
    --checks-only) only=1; shift ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
[ "$dry" -eq 0 ] || [ "$only" -eq 0 ] || { echo "rehearsal: use --dry-run or --checks-only, not both" >&2; exit 2; }
[ -n "$config" ] && [ -f "$config" ] || { echo "rehearsal: give --config FILE, a file on this server (see the top of this script)" >&2; exit 2; }

declare -A cfg=()
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in ''|'#'*) continue ;; esac
  key=${line%%=*}; value=${line#*=}
  [[ "$key" =~ ^[A-Z_]+$ ]] || { echo "rehearsal: unreadable line in the config (keys are CAPITAL_LETTERS)" >&2; exit 2; }
  cfg[$key]=$value
done < "$config"
missing=0
for key in "${REQUIRED[@]}"; do
  [ -n "${cfg[$key]:-}" ] || { echo "rehearsal: the config has no $key" >&2; missing=1; }
done
if [ -n "${cfg[CANDIDATE_RELEASE]:-}" ] && [ -n "${cfg[CANDIDATE_RELEASE_FILE]:-}" ]; then
  echo "rehearsal: set CANDIDATE_RELEASE or CANDIDATE_RELEASE_FILE, not both" >&2; missing=1
elif [ -z "${cfg[CANDIDATE_RELEASE]:-}" ] && [ -z "${cfg[CANDIDATE_RELEASE_FILE]:-}" ]; then
  echo "rehearsal: the config has no CANDIDATE_RELEASE (or CANDIDATE_RELEASE_FILE for a candidate not on main yet)" >&2; missing=1
fi
[ "$missing" -eq 0 ] || exit 2
if [ -n "${cfg[CANDIDATE_RELEASE_FILE]:-}" ]; then
  [ -f "${cfg[CANDIDATE_RELEASE_FILE]}" ] || { echo "rehearsal: CANDIDATE_RELEASE_FILE does not point at a file on this server" >&2; exit 2; }
  update_cmd=(sudo lares update --release-file "${cfg[CANDIDATE_RELEASE_FILE]}" --yes)
  update_form="update to the candidate release (from its release file)"
else
  update_cmd=(sudo lares update --release "${cfg[CANDIDATE_RELEASE]}" --yes)
  update_form="update to the candidate release"
fi

pass=0; fail=0; results=()
record() { # name status
  results+=("$2  $1"); if [ "$2" = PASS ]; then pass=$((pass+1)); else fail=$((fail+1)); fi
}
step() { # name, command...
  local name=$1; shift
  if [ "$dry" -eq 1 ]; then echo "would run: $name"; return 0; fi
  echo "== $name"
  if "$@"; then return 0; fi
  echo "rehearsal: step failed: $name" >&2; return 1
}
save_logs() {
  mkdir -p "${cfg[LOG_DIR]}" || return 1
  local c names
  names="$(docker ps -a --format '{{.Names}}')" || return 1
  for c in $(printf '%s\n' "$names" | grep '^lares-' || true); do
    docker logs "$c" > "${cfg[LOG_DIR]}/$c.$(date +%Y%m%dT%H%M%S).log" 2>&1 || return 1
  done
}

abort() { echo "rehearsal: stopped before the checks. Container logs are in ${cfg[LOG_DIR]}." >&2; exit 1; }

# A Chromium named in the config must reach the browser setup, so no download happens.
[ -z "${cfg[CHROMIUM_PATH]:-}" ] || export CHROMIUM_PATH="${cfg[CHROMIUM_PATH]}"
export REHEARSAL_CONFIG="$(cd "$(dirname "$config")" && pwd)/$(basename "$config")"
if [ "$only" -eq 0 ]; then
step "save container logs before anything is replaced" save_logs || abort
export PREVIOUS_RELEASE="${cfg[PREVIOUS_RELEASE]}" SETTINGS_FILE="${cfg[SETTINGS_FILE]}" OUTSIDE_SERVER_FILE="${cfg[OUTSIDE_SERVER_FILE]}"
step "install the headless browser (rehearsal tooling only)" bash -c "${cfg[INSTALL_BROWSER_CMD]}" || abort
step "install the previous release fresh" bash -c "${cfg[INSTALL_PREVIOUS_CMD]}" || abort
step "create the test agent from the settings file" bash -c "${cfg[CREATE_AGENT_CMD]}" || abort
step "connect one outside server, confirm its levels, save the token" bash -c "${cfg[CONNECT_OUTSIDE_CMD]}" || abort
# The update refuses without a verified backup, so take and verify one the normal way first. No override flag.
# --yes: nobody is at a terminal here, and without it the update stops at its question and changes nothing.
# shellcheck disable=SC2086
step "take and verify a backup (lares backups)" sudo lares backups --yes ${cfg[BACKUP_ARGS]} || abort
step "save container logs before the update replaces them" save_logs || abort
step "$update_form" "${update_cmd[@]}" || abort
else
  mkdir -p "${cfg[LOG_DIR]}" || exit 1
fi

for check in "${CHECKS[@]}"; do
  file="${cfg[CHECKS_DIR]}/$check"
  if [ "$dry" -eq 1 ]; then
    if [ -x "$file" ]; then echo "would run check: $check"; else echo "would run check: $check (NO executable file in the checks folder)"; record "$check" FAIL; fi
    continue
  fi
  if [ ! -x "$file" ]; then record "$check (no executable check file)" FAIL; continue; fi
  if "$file" >"${cfg[LOG_DIR]}/check-$check.log" 2>&1; then record "$check" PASS
  else record "$check: $(head -n 1 "${cfg[LOG_DIR]}/check-$check.log" | cut -c1-200)" FAIL; fi
done

if [ "$dry" -eq 1 ]; then echo "dry run: nothing was run."; [ "$fail" -eq 0 ]; exit; fi
printf '%s\n' "${results[@]}"
echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
