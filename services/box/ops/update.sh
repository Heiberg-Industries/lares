#!/usr/bin/env bash
# update.sh — the command that changes which images this installation runs.
# Nothing updates until a backup has actually been taken.
#
# WHY THE ORDER IS THE WHOLE POINT. An update that half-runs leaves an installation whose
# images and database disagree, and an update that skips the backup removes the only way
# back. So this script does one thing at a time, in one order, and every step says what
# undoes it:
#
#   1. read the release file            — digests only, or it is refused (lib/release-manifest.ts)
#   2. read what is running now         — from the installation's own compose file(s)
#   3. confirm a backup was VERIFIED    — backup_status's 'verify' row (sql/001_baseline.sql)
#   4. take a fresh backup              — ops/backup.sh; a failure here changes nothing
#   5. write down what is running       — beginUpdate (sql/001_baseline.sql)
#   6. pull the new digests             — the compose file now names them
#   7. apply migrations                 — the ledger runner, never a file applied by hand
#   8. start the new images             — this is the first moment anything is switched
#   9. check they came up, then close the record with 'ok' or 'failed'
#
# A failure at ANY step leaves the images that were running still running and the record
# saying 'failed' with a one-sentence reason. It never leaves a half-switched installation
# that the record calls 'ok'.
#
# THE AGENT STORES ARE THE ONE EXCEPTION TO "STILL RUNNING", AND THEY FAIL CLOSED. Each agent
# keeps its conversations in a database of its own (its store), all made from one empty
# template. The agent framework's package owns that schema, and a release that moves to a newer
# package needs the package's own schema step run on the template and on every existing store.
# Between steps 2 and 3 this script looks (changing nothing) at every store: one that is exactly
# as the previous release left it is upgraded; one that is exactly at this release keeps its
# tables (when none needs upgrading, each one's permissions are checked after step 7 and repaired,
# with everything running, where they are not this release's); anything else is refused before a
# thing is changed. When at least one needs upgrading:
#
#   a. the keeper, then every agent, is stopped                  (before step 4's backup, so the
#      backup is exactly the state the upgrade starts from)
#   b. after step 7, with everything stopped and nothing else connected, every store is looked
#      at again; then the stopped container of every agent with a store is REMOVED (it would
#      come back on the previous agent software); then each store is upgraded by the release's
#      own role image, given its permissions and verified
#   c. the agents stay stopped through step 8. `lares update` starts them on the new release
#      after it has moved the keeper (install.sh --yes, then `lares agent refresh`).
#
# A failure before (b) changes no store: what was stopped is started again. A failure during or
# after (b) leaves the keeper and the agents STOPPED: an agent started on a half-upgraded store
# could lose conversations, and the previous software cannot run on an upgraded one. Running
# the same update again continues: stores already upgraded are skipped. The only way back to
# before is the backup (a clean server, the previous release, `lares restore`); rollback.sh
# does not undo it.
#
# The whole run holds maintenance custody's run lock exclusively (maintenance-custody.py): no
# second update, backup, restore or rollback can start while this one runs, and this one does
# not start while one of those runs.
#
# IT NEVER ROLLS THE DATABASE BACK, AND NEITHER DOES ANYTHING ELSE.
# There are no down migrations, by decision (see services/box/lib/migration-runner.ts's own
# header). Once step 7 has run, ops/rollback.sh puts the SOFTWARE back and the database stays
# where the migration left it; going back past a migration means restoring the backup taken
# in step 4 (docs/runbooks/export-and-teardown.md).
#
# IT REACHES NOTHING BUT THE REGISTRY. The only thing that leaves this box is `docker pull`,
# to whatever registry the release file names. No heartbeat, no version ping, no telemetry,
# and no new version is ever looked for — you give this command a release file, it never goes
# to find one.
#
# WHERE "WHAT IS RUNNING NOW" COMES FROM, AND WHEN IT IS NOT THERE. This repository is the
# ENGINE and ships no stack: `services/box/compose.lares-keeper.yaml` is the only compose file
# in it, and it starts the keeper and the egress proxy only. The file that names the running
# digests is INSTALLATION data on the box — the same file ops/backup-verify.sh already reaches
# for through DB_COMPOSE_DIR, plus whatever else UPDATE_COMPOSE_FILES names (an installation
# whose agents are rendered by the keeper adds that rendered file here). If no compose file on
# this box names an image by digest, there is nothing to write down, and this command refuses
# rather than guess. It does not invent a source.
#
# AND ONE THING IT CANNOT DO FOR YOU: if an agent's image is rendered by the keeper from the
# keeper's own configuration, the keeper writes that file itself and will put its configured
# image back the next time it reconciles. Change that configuration too. This script says so
# on the way out rather than pretending otherwise.
#
# Deploy: copy to the installation's ops directory (chmod 0750, root) beside backup.sh.
# Run: update.sh --release <file> [--dry-run] [--yes] [--even-though-the-backup-is-unproven]
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ORIGINAL_ARGS=("$@")
# Where backup.sh and rollback.sh live. Defaults to this script's own directory, which is
# true both in the repository and on a box where the ops scripts are copied together.
OPS_DIR="${LARES_OPS_DIR:-$HERE}"
# Where migrate.ts and lib/ live — the ledger runner (`pnpm -C "$BOX_DIR" migrate`, or the same
# program in the engine image) is the ONLY way this script applies a migration (never a file applied by hand: the ledger is what makes an update
# repeatable).
BOX_DIR="${LARES_BOX_DIR:-$(cd "$HERE/.." && pwd)}"
# The same variable name ops/backup-verify.sh and ops/restore-drill.sh already use, but
# defaulting to the installer's own path (F1: $PREFIX/opt/lares/compose.yaml — one file, no
# override, since this engine now renders exactly one).
# Empty is the real server: `lares` exports LARES_PREFIX="" there, and the custody check
# accepts only a canonical directory, so it must read as `/`.
if [ -n "${LARES_PREFIX:-}" ]; then ADMISSION_PREFIX="$LARES_PREFIX"; else ADMISSION_PREFIX=/; fi
if [ "${DB_COMPOSE_DIR+x}" = x ]; then COMPOSE_DIR="$DB_COMPOSE_DIR"
elif [ "$ADMISSION_PREFIX" != / ]; then COMPOSE_DIR=""
else COMPOSE_DIR="${ADMISSION_PREFIX%/}/opt/lares"; fi
if [ "${UPDATE_COMPOSE_FILES+x}" = x ]; then COMPOSE_FILES="$UPDATE_COMPOSE_FILES"; else COMPOSE_FILES=compose.yaml; fi
ENGINE_MODE=host
# backup-verify.sh runs at 05:00 against a 03:00 backup, so a passing check is normally under
# 26h old. Older than this and the proof is last night's at best.
MAX_AGE_HOURS="${UPDATE_BACKUP_MAX_AGE_HOURS:-26}"
PG_USER="${PGUSER:-lares_app}"
if [ "${LARES_OPERATOR_PASSWORD_FILE+x}" = x ]; then OPERATOR_PASSWORD_FILE="$LARES_OPERATOR_PASSWORD_FILE"; else OPERATOR_PASSWORD_FILE="${ADMISSION_PREFIX%/}/etc/lares/operator/database-password"; fi
SECRETS_DIR="${ADMISSION_PREFIX%/}/etc/lares/secrets"
# The agent stores: the logins that may change and use them, the keeper and the agents that
# must be stopped while they change, and the one durable note of how far that got. The note
# lives beside the other maintenance records: root only, in no backup, outside the scratch
# folder that is deleted when this script ends.
WORKFLOW_PROVISIONER_PASSWORD_FILE="$SECRETS_DIR/workflow-provisioner-password"
WORKFLOW_PASSWORD_FILE="$SECRETS_DIR/workflow-password"
WORKFLOW_STATE_FILE="${ADMISSION_PREFIX%/}/var/lib/lares-maintenance/update/workflow-step.json"
KEEPER_ENV_FILE="${ADMISSION_PREFIX%/}/etc/lares/keeper.env"
KEEPER_JSON_FILE="${ADMISSION_PREFIX%/}/etc/lares/keeper.json"
AGENTS_DIR="${ADMISSION_PREFIX%/}/srv/lares"
AGENTS_COMPOSE_FILE="$AGENTS_DIR/compose.lares-agents.yaml"
WORKFLOW_NEEDED=0    # 1: at least one store must be upgraded, or an earlier run must be finished
WORKFLOW_STOPPED=0   # 1: this run stopped the keeper and the agents and has not started them again
WORKFLOW_MOVED=0     # 1: at least one store may be on the new format
WORKFLOW_SAID=0      # 1: a failure path has already told the operator what state this is in
WORKFLOW_REASON=""
WORKFLOW_REPAIRED=""  # the stores whose permissions this run already brought up to this release
WORKFLOW_OLD=0
ROLE_IMAGE=""
if [ "${PGHOST+x}" = x ]; then UPDATE_PGHOST="$PGHOST"; else UPDATE_PGHOST=127.0.0.1; fi
if [ "${PGPORT+x}" = x ]; then UPDATE_PGPORT="$PGPORT"; else UPDATE_PGPORT=5432; fi
if [ "${PGDATABASE+x}" = x ]; then UPDATE_PGDATABASE="$PGDATABASE"; else UPDATE_PGDATABASE=lares_state; fi
PG_DATABASE="$UPDATE_PGDATABASE"
MAINTENANCE_TEST_OWNER=0
if [ "${LARES_MAINTENANCE_TESTING:-}" = 1 ] && [ "$(id -u)" -ne 0 ]; then
  MAINTENANCE_TEST_OWNER=1
fi

# 64 usage · 75 the backup failed · 78 refused before anything changed · 70 failed afterwards.
EX_USAGE=64
EX_FAILED=70
EX_BACKUP=75
EX_REFUSED=78

RELEASE_FILE=""
DRY_RUN=0
ASSUME_YES=0
UNPROVEN_OK=0

usage() {
  cat <<'EOF' >&2
Usage: update.sh --release <file> [--dry-run] [--yes] [--even-though-the-backup-is-unproven]

Updates this installation to the images the release file names. Takes a backup first, writes
down which images were running, and stops at the first thing that goes wrong.

  --release <file>   the release file: a list of image digests, nothing else
  --dry-run          say what would happen and change nothing
  --yes              do not ask for confirmation (for an unattended run)
  --even-though-the-backup-is-unproven
                     go ahead although last night's backup was never verified. Deliberately
                     long to type, and written into this update's record.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --release)
      if [ $# -lt 2 ]; then
        echo "update: --release needs the path to a release file" >&2
        exit "$EX_USAGE"
      fi
      RELEASE_FILE="$2"
      shift 2
      ;;
    --dry-run) DRY_RUN=1; shift ;;
    --yes) ASSUME_YES=1; shift ;;
    --even-though-the-backup-is-unproven) UNPROVEN_OK=1; shift ;;
    -h|--help) usage; exit "$EX_USAGE" ;;
    *)
      echo "update: I do not know the argument '$1', so I have not done anything." >&2
      usage
      exit "$EX_USAGE"
      ;;
  esac
done

if [ -z "$RELEASE_FILE" ]; then
  echo "update: no --release file was given, so there is nothing to update to." >&2
  usage
  exit "$EX_USAGE"
fi

if [ ! -f "$RELEASE_FILE" ]; then
  echo "update: there is no release file at '$RELEASE_FILE'. Nothing has been changed." >&2
  exit "$EX_USAGE"
fi

# How long one agent store's upgrade may take (ops/engine-run.sh, workflow_store_step). Checked
# here too, so that a mistyped value stops the update before anything is stopped.
if [ -n "${LARES_WORKFLOW_UPGRADE_SECONDS:-}" ] && { ! [[ "$LARES_WORKFLOW_UPGRADE_SECONDS" =~ ^[0-9]{2,5}$ ]] \
    || [ "$LARES_WORKFLOW_UPGRADE_SECONDS" -lt 60 ] || [ "$LARES_WORKFLOW_UPGRADE_SECONDS" -gt 86400 ]; }; then
  echo "update: LARES_WORKFLOW_UPGRADE_SECONDS must be a number of seconds from 60 to 86400. Nothing has been changed." >&2
  exit "$EX_USAGE"
fi

# Validate the complete target before creating scratch files or contacting Docker/Postgres.
if [ -r "$HERE/engine-run.sh" ]; then
  # shellcheck source=engine-run.sh
  . "$HERE/engine-run.sh"
  if engine_image_mode; then ENGINE_MODE=image; fi
fi
validate_target() {
  if [ "$MAINTENANCE_TEST_OWNER" = 1 ]; then
    python3 "$HERE/maintenance-custody.py" validate-update-target "$ADMISSION_PREFIX" "$COMPOSE_DIR" \
      "$COMPOSE_FILES" "$SECRETS_DIR/database-password" "$OPERATOR_PASSWORD_FILE" \
      "$UPDATE_PGHOST" "$UPDATE_PGPORT" "$UPDATE_PGDATABASE" --test-owner
  else
    python3 "$HERE/maintenance-custody.py" validate-update-target "$ADMISSION_PREFIX" "$COMPOSE_DIR" \
      "$COMPOSE_FILES" "$SECRETS_DIR/database-password" "$OPERATOR_PASSWORD_FILE" \
      "$UPDATE_PGHOST" "$UPDATE_PGPORT" "$UPDATE_PGDATABASE"
  fi
}
if ! validate_target; then
  echo "update: the requested Compose, credentials, or database do not match one installed Lares target." >&2
  exit "$EX_REFUSED"
fi

if [ "${LARES_MAINTENANCE_ADMITTED:-}" != 1 ]; then
  if [ "$MAINTENANCE_TEST_OWNER" = 1 ]; then
    exec python3 "$HERE/maintenance-custody.py" run-normal "$ADMISSION_PREFIX" update --test-owner -- "${ORIGINAL_ARGS[@]}"
  fi
  exec python3 "$HERE/maintenance-custody.py" run-normal "$ADMISSION_PREFIX" update \
    -- "${ORIGINAL_ARGS[@]}"
fi
if [ "$MAINTENANCE_TEST_OWNER" = 1 ]; then
  python3 "$HERE/maintenance-custody.py" assert-normal-held "$ADMISSION_PREFIX" update --test-owner >/dev/null 2>&1
else
  python3 "$HERE/maintenance-custody.py" assert-normal-held "$ADMISSION_PREFIX" update >/dev/null 2>&1
fi
if [ "$?" -ne 0 ]; then
  echo "update: normal maintenance admission is not valid; nothing has been changed." >&2
  exit "$EX_REFUSED"
fi

POLICY_MOVED=unchanged
# The database access rules are moved to this release's version just before the switch. Until the
# outer `lares update` makes this release current, the release that is current only reads the
# previous version, so when this run fails after the move it puts them back first.
# Tells the database to read its access rules again and waits for the answer t (f means the signal
# was not sent). A database that was just recreated may need a moment, so it tries $1 times.
reload_database_rules() {
  local tries="$1" i answer
  for ((i = 0; i < tries; i++)); do
    answer=$(LARES_OPERATOR_PASSWORD_FILE="$OPERATOR_PASSWORD_FILE" PGPORT="$UPDATE_PGPORT" OPERATOR_DB_TIMEOUT="${STATUS_TIMEOUT:-}" \
      operator_db_run ${COMPOSE_ARGS[@]+"${COMPOSE_ARGS[@]}"} -- \
      psql -U lares_operator -d "$PG_DATABASE" -tAc "SELECT pg_reload_conf()" 2>/dev/null) || answer=""
    [ "$(printf '%s' "$answer" | tr -d '\r[:space:]')" != t ] || return 0
    [ "$i" -ge $((tries - 1)) ] || sleep 2
  done
  return 1
}
# True when the release that is current still reads only version 2 of the access rules.
current_release_reads_v2() {
  local root version
  root="$(cd "$HERE/../../../../.." 2>/dev/null && pwd)" || return 1
  version=$(sed -n 's/^_NORMAL_POLICY_VERSION = \([0-9][0-9]*\)$/\1/p' "$root/current/services/box/ops/maintenance-custody.py" 2>/dev/null | head -1) || return 1
  [ "$version" = 2 ]
}
policy_put_back() {
  case "$POLICY_MOVED" in
    upgraded) ;;
    # Only a reload was owed, but the files are on this release's version: put them back too when
    # the release that is current cannot read it.
    reload-owed) current_release_reads_v2 || return 0 ;;
    *) return 0 ;;
  esac
  local -a owner=()
  [ "$MAINTENANCE_TEST_OWNER" != 1 ] || owner=(--test-owner)
  if python3 "$HERE/maintenance-custody.py" downgrade-policy "$ADMISSION_PREFIX" ${owner[@]+"${owner[@]}"} >/dev/null; then
    POLICY_MOVED=unchanged
    echo "update: the database access rules were put back to the version the current release reads." >&2
    # The database may already be enforcing the newer rules; make it read the restored ones.
    reload_database_rules 3 || echo "update: I could not confirm that the database now enforces the restored access rules. Restart the database to be sure." >&2
  else
    echo "update: I could not put the database access rules back to the version the current release reads. Run the same update again; it finishes the job." >&2
  fi
}
WORK=$(mktemp -d "${TMPDIR:-/tmp}/lares-update-XXXXXX")
trap 'client_status=$?; trap - EXIT; workflow_last_word "$client_status"; if [ "$client_status" -ne 0 ]; then policy_put_back; fi; if engine_normal_client_cleanup; then rm -rf "$WORK"; else client_status=78; echo "update: client cleanup is uncertain; evidence retained at $WORK" >&2; fi; exit "$client_status"' EXIT
# If this script ends for a reason none of its own messages covered while the agents are stopped,
# say so: a silent exit must never leave someone guessing why nothing answers.
workflow_last_word() {
  [ "$1" -ne 0 ] && [ "$WORKFLOW_STOPPED" = 1 ] && [ "$WORKFLOW_SAID" = 0 ] || return 0
  echo "update: this update ended unexpectedly after it stopped your agents. They are still stopped. Run the same update again: it continues from where this one ended." >&2
}

TAB=$(printf '\t')

# --- the seam into this repository's own TypeScript ----------------------------------------
# The release rules (lib/release-manifest.ts) and the update record (lib/update-history.ts)
# are engine code, not something to restate in shell where the two copies would drift.
# bin/update-record.ts is the one place that calls them. LARES_UPDATE_RECORDER replaces it for
# the database half in tests — the release half always runs for real.
#
# TWO MODES. On a box whose engine came from an image (ops/engine-run.sh: an `engine-image` file
# in the box folder, or LARES_ENGINE_IMAGE) there is no node and no pnpm: every program runs in
# a throwaway container of the engine image, and for an update that image is the TARGET
# release's keeper image, so the new release's own parser and migrations are the ones that run.
# On a checkout (no such file) everything runs on the host exactly as it always has.
# Where the database password FILE is, for a container that reaches the database (never a value
# in argv or in the environment — see engine-run.sh).
DB_ENV=(--env "DATABASE_PASSWORD_FILE=$SECRETS_DIR/database-password"
  --env "PGHOST=$UPDATE_PGHOST" --env "PGPORT=$UPDATE_PGPORT"
  --env "PGDATABASE=$PG_DATABASE" --env "PGUSER=$PG_USER")
MIGRATION_ENV=(--env "DATABASE_PASSWORD_FILE=$OPERATOR_PASSWORD_FILE"
  --env "LARES_OPERATOR_PASSWORD_FILE=$OPERATOR_PASSWORD_FILE"
  --env "PGHOST=$UPDATE_PGHOST" --env "PGPORT=$UPDATE_PGPORT"
  --env "PGDATABASE=$PG_DATABASE" --env "PGUSER=lares_operator")

# Reading a release file needs no database, only the file.
release_program() {
  if [ "$ENGINE_MODE" = image ]; then
    local file="$RELEASE_FILE"
    case "$file" in /*) ;; *) file="$PWD/$file" ;; esac
    engine_normal_client update --ro "$file" bin/update-record.ts release "$file"
  else
    node "$BOX_DIR/bin/update-record.ts" release "$RELEASE_FILE"
  fi
}

# The database half of the seam. A non-zero exit here is never swallowed: a lost update
# record is exactly the failure the table exists to prevent.
recorder() {
  if [ -n "${LARES_UPDATE_RECORDER:-}" ] && [ "${LARES_MAINTENANCE_TESTING:-}" = 1 ] && [ "$(id -u)" -ne 0 ]; then
    "$LARES_UPDATE_RECORDER" "$@"
  elif [ "$ENGINE_MODE" = image ]; then
    engine_normal_client update --ro "$SECRETS_DIR/database-password" "${DB_ENV[@]}" bin/update-record.ts "$@"
  else
    node "$BOX_DIR/bin/update-record.ts" "$@"
  fi
}

# The migration runner: in the target release's engine image, or (on a checkout) through pnpm.
run_migrations() {
  [ -f "$OPERATOR_PASSWORD_FILE" ] && [ ! -L "$OPERATOR_PASSWORD_FILE" ] \
    && [ "$(stat -c '%u:%a' "$OPERATOR_PASSWORD_FILE" 2>/dev/null || true)" = 0:600 ] \
    || { echo "update: the explicit offline operator credential is missing or unsafe; migrations were not run." >&2; return 78; }
  if [ "$ENGINE_MODE" = image ]; then
    engine_normal_client update --ro "$OPERATOR_PASSWORD_FILE" "${MIGRATION_ENV[@]}" migrate.ts --schema-owner
  else
    LARES_OPERATOR_PASSWORD_FILE="$OPERATOR_PASSWORD_FILE" DATABASE_PASSWORD_FILE="$OPERATOR_PASSWORD_FILE" \
      PGHOST="$UPDATE_PGHOST" PGPORT="$UPDATE_PGPORT" PGDATABASE="$PG_DATABASE" PGUSER=lares_operator \
      pnpm -C "$BOX_DIR" migrate -- --schema-owner
  fi
}

# --- the agent stores -----------------------------------------------------------------------
# One of the box's fixed agent-store programs: in the target release's engine image, or (on a
# checkout) through pnpm. Leading `--ro FILE` pairs name the credential files it may read.
workflow_engine() {
  local -a mounts=()
  while [ "$#" -gt 1 ] && [ "$1" = --ro ]; do mounts+=(--ro "$2"); shift 2; done
  if [ "$ENGINE_MODE" = image ]; then
    engine_normal_client update ${mounts[@]+"${mounts[@]}"} --env "PGHOST=$UPDATE_PGHOST" --env "PGPORT=$UPDATE_PGPORT" "$@" </dev/null
  else
    PGHOST="$UPDATE_PGHOST" PGPORT="$UPDATE_PGPORT" pnpm -C "$BOX_DIR" exec tsx "$@" </dev/null
  fi
}

# The per-store steps restore.sh runs too: workflow_reason_from, workflow_store_state and
# workflow_store_bring_current. They call workflow_apply_one below for the permissions.
# shellcheck source=workflow-store-steps.sh
. "$HERE/workflow-store-steps.sh"

# The permissions half of a store's step, through this update's own engine client.
workflow_apply_one() { # KIND DATABASE ERRFILE
  if [ "$1" = template ]; then
    workflow_engine --ro "$WORKFLOW_PROVISIONER_PASSWORD_FILE" --ro "$WORKFLOW_PASSWORD_FILE" bin/workflow-template.ts apply \
      --host "$UPDATE_PGHOST" --port "$UPDATE_PGPORT" --provisioner-password-file "$WORKFLOW_PROVISIONER_PASSWORD_FILE" \
      --runtime-password-file "$WORKFLOW_PASSWORD_FILE" > /dev/null 2> "$3"
  else
    workflow_engine --ro "$WORKFLOW_PROVISIONER_PASSWORD_FILE" --ro "$WORKFLOW_PASSWORD_FILE" bin/workflow-template.ts apply-database \
      --host "$UPDATE_PGHOST" --port "$UPDATE_PGPORT" --database "$2" \
      --provisioner-password-file "$WORKFLOW_PROVISIONER_PASSWORD_FILE" \
      --runtime-password-file "$WORKFLOW_PASSWORD_FILE" > /dev/null 2> "$3"
  fi
}

# The durable note (see WORKFLOW_STATE_FILE). One writer, whole-file replace, mode 0600.
#   read FIELD            print release, updateId, snapshotId or phase; `agents` prints one per line
#   begin RELEASE         create it for this release (phase stopping), or keep the one for it
#   agents NAME...        add agent names; names already there are kept
#   set FIELD VALUE       phase or updateId
#   keep-first FIELD VALUE  snapshotId: only when none is written down yet
#   clear                 remove it
# Exit 3: the note is there and unreadable. Exit 4: it belongs to a different release.
workflow_state() {
  python3 - "$WORKFLOW_STATE_FILE" "$@" <<'PYSTATE'
import json, os, re, sys, tempfile
path, op, args = sys.argv[1], sys.argv[2], sys.argv[3:]
PHASES = ("stopping", "migrating", "migrated")
NAME = re.compile(r"[a-z][a-z0-9-]{1,30}")
def load():
    if os.path.islink(path):
        raise SystemExit(3)
    try:
        with open(path, encoding="utf-8") as handle:
            value = json.load(handle)
    except FileNotFoundError:
        return None
    except (OSError, ValueError):
        raise SystemExit(3)
    if (not isinstance(value, dict) or value.get("version") != 1 or not isinstance(value.get("release"), str) or not value["release"]
            or value.get("phase") not in PHASES or not isinstance(value.get("agents"), list)
            or any(not isinstance(name, str) or not NAME.fullmatch(name) for name in value["agents"])
            or any(not isinstance(value.get(key), str) for key in ("updateId", "snapshotId"))):
        raise SystemExit(3)
    return value
def save(value):
    directory = os.path.dirname(path)
    os.makedirs(directory, mode=0o700, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(dir=directory, prefix=".workflow-step-")
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            json.dump(value, handle, sort_keys=True)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temporary, 0o600)
        os.replace(temporary, path)
    except BaseException:
        try: os.unlink(temporary)
        except OSError: pass
        raise
    folder = os.open(directory, os.O_RDONLY)
    try: os.fsync(folder)
    finally: os.close(folder)
state = load()
if op == "read":
    if state is not None:
        value = state[args[0]]
        print("\n".join(value) if isinstance(value, list) else value)
elif op == "begin":
    if state is None:
        save({"version": 1, "release": args[0], "updateId": "", "snapshotId": "", "phase": "stopping", "agents": []})
    elif state["release"] != args[0]:
        # A finished earlier update may still list agents that did not start afterwards. That
        # must not block the next update: the names are kept, the rest starts over.
        if state["phase"] != "migrated":
            raise SystemExit(4)
        save({"version": 1, "release": args[0], "updateId": "", "snapshotId": "", "phase": "stopping", "agents": state["agents"]})
elif op == "clear":
    if state is not None:
        os.unlink(path)
elif state is None:
    raise SystemExit(3)
elif op == "agents":
    if any(not NAME.fullmatch(name) for name in args):
        raise SystemExit(2)
    state["agents"] = sorted(set(state["agents"]) | set(args))
    save(state)
elif op == "set" and args[0] == "phase" and args[1] in PHASES:
    state["phase"] = args[1]
    save(state)
elif op == "set" and args[0] == "updateId":
    state["updateId"] = args[1]
    save(state)
elif op == "keep-first" and args[0] == "snapshotId":
    if not state["snapshotId"] and args[1]:
        state["snapshotId"] = args[1]
        save(state)
else:
    raise SystemExit(2)
PYSTATE
}

keeper_compose() { env -u COMPOSE_FILE docker compose --env-file "$KEEPER_ENV_FILE" "$@" </dev/null; }
# The keeper renders the agents into one compose file of its own. Other services share its
# project name (the Notion sync, from a second file), so agents are named by this FILE, never by
# the project.
agents_project() {
  local project
  project=$(sed -n 's/.*"project" *: *"\([^"]*\)".*/\1/p' "$KEEPER_JSON_FILE" 2>/dev/null | head -1)
  printf '%s' "${project:-lares}"
}
agents_compose() {
  docker compose --project-name "$(agents_project)" --project-directory "$AGENTS_DIR" -f "$AGENTS_COMPOSE_FILE" "$@" </dev/null
}

# Which databases this update may touch, and what state each is in. Reads only.
#   $1  --require-quiet to also prove that nothing else is connected to any of them
# Writes kind<TAB>database<TAB>state<TAB>what-to-call-it per database to workflow-states.tsv and
# counts the ones still as the previous release left them in WORKFLOW_OLD. Returns 1 with a plain
# sentence in WORKFLOW_REASON for anything that is not exactly `old` or `current`. An unreadable
# answer counts as a refusal, never as a pass.
workflow_survey() {
  local kind database agent state label reason lines=0
  local -a plan_args=()
  [ -z "${1:-}" ] || plan_args=("$1")
  WORKFLOW_REASON=""
  WORKFLOW_OLD=0
  : > "$WORK/workflow-states.tsv"
  if ! workflow_engine --ro "$OPERATOR_PASSWORD_FILE" bin/workflow-template.ts update-plan \
      --host "$UPDATE_PGHOST" --port "$UPDATE_PGPORT" --operator-password-file "$OPERATOR_PASSWORD_FILE" \
      ${plan_args[@]+"${plan_args[@]}"} > "$WORK/workflow-plan.tsv" 2> "$WORK/workflow-plan.err"; then
    WORKFLOW_REASON=$(workflow_reason_from "$WORK/workflow-plan.err")
    [ -n "$WORKFLOW_REASON" ] || WORKFLOW_REASON="I could not read which agent stores this server has"
    return 1
  fi
  while IFS="$TAB" read -r kind database agent <&3; do
    lines=$(( lines + 1 ))
    case "$kind" in
      template)
        if [ "$lines" -ne 1 ] || [ "$database" != empty_workflow ] || [ -n "$agent" ]; then kind=""; fi
        label="the template new agents are made from"
        ;;
      store)
        if [ "$lines" -eq 1 ] || ! [[ "$database" =~ ^lares_[a-f0-9]{32}$ ]] || ! [[ "$agent" =~ ^[a-z][a-z0-9-]{1,30}$ ]]; then kind=""; fi
        label="the store of agent $agent"
        ;;
      *) kind="" ;;
    esac
    if [ -z "$kind" ]; then
      WORKFLOW_REASON="the list of agent stores came back unreadable, and an unreadable check counts as a failing one"
      return 1
    fi
    if ! state=$(workflow_store_state "$ROLE_IMAGE" "$database" "$UPDATE_PGHOST" "$UPDATE_PGPORT" \
        "$WORKFLOW_PROVISIONER_PASSWORD_FILE" "$WORK/workflow-check.err"); then
      reason=$(workflow_reason_from "$WORK/workflow-check.err")
      WORKFLOW_REASON="$label: ${reason:-it could not be checked}"
      return 1
    fi
    case "$state" in
      old) WORKFLOW_OLD=$(( WORKFLOW_OLD + 1 )) ;;
      current) ;;
      empty) WORKFLOW_REASON="$label: it has no workflow tables at all, so it was not left by the previous release"; return 1 ;;
      *) WORKFLOW_REASON="$label: its check came back unreadable, and an unreadable check counts as a failing one"; return 1 ;;
    esac
    printf '%s\t%s\t%s\t%s\n' "$kind" "$database" "$state" "$label" >> "$WORK/workflow-states.tsv"
  done 3< "$WORK/workflow-plan.tsv"
  if [ "$lines" -lt 1 ]; then
    WORKFLOW_REASON="the list of agent stores came back empty, and an unreadable check counts as a failing one"
    return 1
  fi
  return 0
}

# Start again what this update stopped. ONLY for a failure before any store was changed: the
# agents come back on the previous software and the previous schema, which still match.
# Agents first, then the keeper: the keeper starts any stopped agent by itself when it comes up,
# and must find them already running instead of racing this.
workflow_start_again() {
  local names name failed="" phase
  local -a services=()
  # `stopping` is the only phase in which every store is still as the previous release left it.
  # An earlier run of this same update may have upgraded some already; then nothing is started.
  phase=$(workflow_state read phase 2>/dev/null) || phase=""
  if [ "$phase" != stopping ]; then
    echo "update: your agents stay stopped: an earlier run of this update already started upgrading their stores, and an agent must never start on a half-upgraded store. Fix the cause and run the same update again." >&2
    return 1
  fi
  names=$(workflow_state read agents 2>/dev/null) || names=""
  for name in $names; do services+=("lares-$name"); done
  if [ "${#services[@]}" -gt 0 ] && [ -f "$AGENTS_COMPOSE_FILE" ]; then
    agents_compose start "${services[@]}" >/dev/null 2>&1 || failed="your agents"
  fi
  if ! keeper_compose start lares-keeper >/dev/null 2>&1; then
    if [ -n "$failed" ]; then failed="$failed and the keeper"; else failed="the keeper"; fi
  fi
  if [ -n "$failed" ]; then
    echo "update: I could not start $failed again. Start the keeper with: env -u COMPOSE_FILE docker compose --env-file $KEEPER_ENV_FILE start lares-keeper" >&2
    echo "update: then start each agent that is still stopped with: sudo lares agent start <name>" >&2
    return 1
  fi
  workflow_state clear || true
  WORKFLOW_STOPPED=0
  return 0
}

# For every failure between stopping the agents and changing the first store.
workflow_put_back() {
  [ "$WORKFLOW_STOPPED" = 1 ] || return 0
  WORKFLOW_SAID=1
  if workflow_start_again; then
    echo "update: no agent store was changed by this run, and your agents are running again on the previous release." >&2
  else
    echo "update: no agent store was changed by this run. Your agents are still stopped; the lines above say why and what to do." >&2
  fi
}

# Step (a): the keeper first, so nothing can start an agent again; then every agent.
workflow_stop() {
  local running service names="" code=0
  workflow_state begin "$TO_RELEASE" || code=$?
  if [ "$code" -ne 0 ]; then
    echo "update: I could not write down that this update is about to stop your agents, so I have not stopped anything. Nothing has been changed." >&2
    return 2
  fi
  WORKFLOW_STOPPED=1
  echo "update: stopping the keeper and your agents while their stores are upgraded."
  if ! keeper_compose stop lares-keeper >/dev/null 2> "$WORK/workflow-stop.err"; then
    WORKFLOW_SAID=1
    echo "update: I could not stop the keeper. No agent store was changed." >&2
    sed 's/^/update: /' "$WORK/workflow-stop.err" >&2
    workflow_start_again || true
    echo "update: once the keeper is running again, run the update again." >&2
    return 1
  fi
  [ -f "$AGENTS_COMPOSE_FILE" ] || return 0
  if ! running=$(agents_compose ps --services --filter status=running 2> "$WORK/workflow-stop.err"); then
    WORKFLOW_SAID=1
    echo "update: I could not ask Docker which agents are running, so I have not stopped any. No agent store was changed." >&2
    workflow_start_again || true
    return 1
  fi
  for service in $running; do
    if ! [[ "$service" =~ ^lares-[a-z][a-z0-9-]{1,30}$ ]]; then
      WORKFLOW_SAID=1
      echo "update: the agents' compose file lists something that is not an agent ($service), so I have not stopped anything in it. No agent store was changed." >&2
      workflow_start_again || true
      return 1
    fi
    names="$names ${service#lares-}"
  done
  if [ -n "$names" ]; then
    # shellcheck disable=SC2086 # agent names, one word each, checked above
    if ! workflow_state agents $names; then
      WORKFLOW_SAID=1
      echo "update: I could not write down which agents were running, so I have not stopped them. No agent store was changed." >&2
      workflow_start_again || true
      return 1
    fi
  fi
  if ! agents_compose stop >/dev/null 2> "$WORK/workflow-stop.err"; then
    WORKFLOW_SAID=1
    echo "update: I could not stop your agents. No agent store was changed." >&2
    sed 's/^/update: /' "$WORK/workflow-stop.err" >&2
    workflow_start_again || true
    echo "update: once they are running again, run the update again." >&2
    return 1
  fi
  return 0
}

# Step (b), first: remove the stopped container of every agent whose store is about to change,
# and prove that none is left. A stopped container keeps the image it was created from, and the
# keeper starts every stopped agent container by itself when it comes up, from the agents' compose
# file as the previous keeper wrote it. Left in place, the previous agent software would start
# on an upgraded store. With no container, nothing can start an agent except the keeper's own
# start step, which writes the new release's compose file first (`lares agent refresh` and
# `lares agent start` both end there). Returns 1 with WORKFLOW_REASON; nothing is started again.
workflow_remove_agent_containers() {
  local project agent names ids left
  project=$(agents_project)
  if ! names=$({ awk -F "$TAB" '$1 == "store" { print $3 }' "$WORK/workflow-plan.tsv" && workflow_state read agents; } | sort -u); then
    WORKFLOW_REASON="I could not read which agents' containers to remove"
    return 1
  fi
  for agent in $names; do
    if ! [[ "$agent" =~ ^[a-z][a-z0-9-]{1,30}$ ]]; then
      WORKFLOW_REASON="an agent name came back unreadable, so its container was not removed"
      return 1
    fi
    if ! ids=$(docker ps --all --quiet --filter "label=com.docker.compose.project=$project" \
        --filter "label=com.docker.compose.service=lares-$agent" </dev/null 2> "$WORK/workflow-remove.err"); then
      WORKFLOW_REASON="agent $agent: I could not ask Docker for its container"
      return 1
    fi
    if [ -n "$ids" ]; then
      # Without --force: a container that is somehow running again is refused, never killed here.
      # shellcheck disable=SC2086 # container ids, one word each
      if ! docker rm $ids >/dev/null 2> "$WORK/workflow-remove.err" </dev/null; then
        WORKFLOW_REASON="agent $agent: its container of the previous release could not be removed ($(workflow_reason_from "$WORK/workflow-remove.err"))"
        return 1
      fi
    fi
    if ! left=$(docker ps --all --quiet --filter "label=com.docker.compose.project=$project" \
        --filter "label=com.docker.compose.service=lares-$agent" </dev/null 2> "$WORK/workflow-remove.err") || [ -n "$left" ]; then
      WORKFLOW_REASON="agent $agent: a container of the previous release is still there after removing it"
      return 1
    fi
  done
  return 0
}

# Step (b), second half: the template first (it holds no conversations, so it is the safe first
# try), then each store in name order. A store already at this release is not migrated again,
# but its permissions are applied and checked like every other: an earlier run may have ended
# between the two. Returns 1 with WORKFLOW_REASON naming the store.
workflow_upgrade_stores() {
  local kind database state label
  workflow_state set phase migrating || { WORKFLOW_REASON="I could not write down that the upgrade has started"; return 1; }
  WORKFLOW_MOVED=1
  # From here on nothing is started again by this update, so the containers can go.
  workflow_remove_agent_containers || return 1
  while IFS="$TAB" read -r kind database state label <&3; do
    [ -n "$kind" ] || continue
    workflow_store_bring_current update "$ROLE_IMAGE" "$UPDATE_PGHOST" "$UPDATE_PGPORT" \
      "$WORKFLOW_PROVISIONER_PASSWORD_FILE" "$WORK" "$kind" "$database" "$state" "$label" || return 1
  done 3< "$WORK/workflow-states.tsv"
  return 0
}

# Step (b), last: every one of them again, as the login the agents use, and the template's own
# rules (still a template, still empty). Only after this is the note marked `migrated`, which is
# what lets `lares agent refresh` start the agents.
workflow_verify_stores() {
  local kind database state label
  while IFS="$TAB" read -r kind database state label <&3; do
    [ -n "$kind" ] || continue
    if ! workflow_check_one "$kind" "$database" "$WORK/workflow-verify.err"; then
      WORKFLOW_REASON="$label: it did not pass its final check ($(workflow_reason_from "$WORK/workflow-verify.err"))"
      return 1
    fi
  done 3< "$WORK/workflow-states.tsv"
  workflow_state set phase migrated || { WORKFLOW_REASON="I could not write down that every store passed its final check"; return 1; }
  return 0
}

# One store's check, as the login the agents use; for the template also its own rules. Changes nothing.
workflow_check_one() { # KIND DATABASE ERRFILE
  if [ "$1" = template ]; then
    workflow_engine --ro "$OPERATOR_PASSWORD_FILE" --ro "$WORKFLOW_PASSWORD_FILE" bin/database-setup.ts --verify-workflow-template \
      --operator-password-file "$OPERATOR_PASSWORD_FILE" --workflow-password-file "$WORKFLOW_PASSWORD_FILE" > /dev/null 2> "$3"
  else
    workflow_engine --ro "$WORKFLOW_PASSWORD_FILE" bin/workflow-template.ts verify-database \
      --host "$UPDATE_PGHOST" --port "$UPDATE_PGPORT" --database "$2" \
      --runtime-password-file "$WORKFLOW_PASSWORD_FILE" > /dev/null 2> "$3"
  fi
}

# Every update in which no store needs upgrading: the permissions half alone. A release can change
# the list of permissions the agents' login needs without changing a store's tables (the framework
# starts to call one more database function), and the new keeper will not start on a store whose
# list is incomplete. So every store is checked; only one that fails gets this release's list and
# is checked again. The keeper and the agents keep running: the list is applied in one transaction,
# so a running agent sees the old list or the new one, never half of each. No note is written: no
# store's tables change. The apply never takes away a TABLE right, so a release that drops a table
# from the list keeps failing its check here and the update is refused, loudly, by design. It does
# take away every function and type right that is not on this release's list (it revokes them all,
# then grants the list back). So repairing while the previous release still runs is only safe when
# this release's list adds to the previous one; a release that takes a function away must not rely
# on this step, and its release note must say so. And the previous release's keeper checks its own
# list exactly, so it refuses a repaired store the next time it starts: hence the warning on failure.
#   $1  check (a dry run: nothing is applied) or repair
# Returns 1 with WORKFLOW_REASON naming the store.
workflow_refresh_permissions() {
  local kind database state label found=0
  echo "update: checking the permissions of every agent store against this release's list."
  while IFS="$TAB" read -r kind database state label <&3; do
    [ -n "$kind" ] || continue
    workflow_check_one "$kind" "$database" "$WORK/workflow-verify.err" && continue
    found=1
    if [ "$1" = check ]; then
      echo "update: $label did not pass its permissions check ($(workflow_reason_from "$WORK/workflow-verify.err")). The update would apply this release's list to it, with your agents running, and check it again."
      continue
    fi
    if ! workflow_apply_one "$kind" "$database" "$WORK/workflow-apply.err"; then
      WORKFLOW_REASON="$label: its permissions could not be brought up to this release's list ($(workflow_reason_from "$WORK/workflow-apply.err"))"
      return 1
    elif ! workflow_check_one "$kind" "$database" "$WORK/workflow-verify.err"; then
      WORKFLOW_REASON="$label: it still did not pass its check after this release's permissions were applied ($(workflow_reason_from "$WORK/workflow-verify.err"))"
      return 1
    fi
    WORKFLOW_REPAIRED="$WORKFLOW_REPAIRED${WORKFLOW_REPAIRED:+; }$label"
    echo "update: $label did not have exactly this release's permissions. They were applied, and it passes its check now."
  done 3< "$WORK/workflow-states.tsv"
  [ "$found" = 1 ] || echo "update: every agent store has this release's permissions."
  return 0
}

# What to say when the upgrade of the stores did not finish. The keeper and the agents stay
# stopped: this is the fail-closed half of the rule at the top of this file.
workflow_say_stuck() {
  local snapshot
  snapshot=$(workflow_state read snapshotId 2>/dev/null) || snapshot=""
  [ -n "$snapshot" ] || snapshot="${SNAPSHOT_ID:-}"
  [ -n "$snapshot" ] || snapshot="ID (the snapshot id the backup step printed)"
  WORKFLOW_SAID=1
  echo "update: the update stopped while upgrading the agent stores: $WORKFLOW_REASON." >&2
  echo "update: your agents are stopped and will stay stopped, because starting them on a half-upgraded store could lose conversations." >&2
  echo "update: you can (1) fix the cause and run the same update again; stores already upgraded are skipped. Or (2) go back to before the update: build a clean server, install the previous release, and run: sudo lares restore --snapshot $snapshot" >&2
  echo "update: do not use rollback.sh for this: the previous software cannot run on upgraded stores." >&2
}

# For a failure of the switch after the stores were upgraded: rollback.sh puts the software back,
# and the previous software cannot run on upgraded stores.
workflow_say_moved() {
  local snapshot
  [ "$(workflow_state read phase 2>/dev/null || true)" = migrated ] || return 0
  snapshot=$(workflow_state read snapshotId 2>/dev/null) || snapshot=""
  [ -n "$snapshot" ] || snapshot="ID (the snapshot id the backup step printed)"
  WORKFLOW_SAID=1
  echo "update: your agent stores are already on the new format, and your agents are stopped. Fix the cause and run the same update again." >&2
  echo "update: going back to the previous software needs a restore (a clean server, the previous release, then: sudo lares restore --snapshot $snapshot), not rollback.sh." >&2
}

# In image mode the engine is the TARGET release's keeper image. It is fetched now, before
# anything is read or changed, so a registry problem is a plain refusal and not a half-update.
if [ "$ENGINE_MODE" = image ]; then
  if ! engine_resolve_target_image "$RELEASE_FILE"; then
    echo "update: this release file names no engine image (images.\"lares-keeper\" as a full digest), so the new migrations cannot be run. Nothing has been changed." >&2
    exit "$EX_REFUSED"
  fi
  if ! docker image inspect "$ENGINE_IMAGE" >/dev/null 2>&1 && ! docker pull "$ENGINE_IMAGE" >/dev/null; then
    echo "update: could not download the engine image $ENGINE_IMAGE, so nothing was changed." >&2
    exit "$EX_REFUSED"
  fi
fi

is_digest_reference() {
  printf '%s' "$1" | grep -Eq '^[a-z0-9][a-z0-9./:_-]*@sha256:[a-f0-9]{64}$'
}

# service<TAB>image for every service in one compose file, taking the FIRST image line under
# each service key. Plain awk, no gawk extensions, no bash associative arrays (bash 3.2).
compose_images() {
  awk '
    /^services:[ \t]*$/ { in_services = 1; next }
    /^[^ \t#]/ { in_services = 0 }
    in_services != 1 { next }
    /^[ \t]*#/ { next }
    /^  [A-Za-z0-9][A-Za-z0-9._-]*:[ \t]*$/ {
      name = $0
      sub(/^[ \t]*/, "", name)
      sub(/:[ \t]*$/, "", name)
      seen = 0
      next
    }
    name != "" && seen == 0 && /^[ \t]+image:[ \t]*/ {
      image = $0
      sub(/^[ \t]*image:[ \t]*/, "", image)
      gsub(/^"|"$/, "", image)
      gsub(/^'"'"'|'"'"'$/, "", image)
      print name "\t" image
      seen = 1
    }
  ' "$1"
}

# Replace the image line of every service named in the map file, and touch nothing else —
# not the other services, not the indentation, not a comment.
rewrite_compose() {
  awk -v mapfile="$2" '
    BEGIN {
      while ((getline line < mapfile) > 0) {
        cut = index(line, "\t")
        if (cut > 0) replacement[substr(line, 1, cut - 1)] = substr(line, cut + 1)
      }
    }
    /^services:[ \t]*$/ { in_services = 1; print; next }
    /^[^ \t#]/ { in_services = 0 }
    in_services == 1 && /^  [A-Za-z0-9][A-Za-z0-9._-]*:[ \t]*$/ {
      name = $0
      sub(/^[ \t]*/, "", name)
      sub(/:[ \t]*$/, "", name)
      seen = 0
      print
      next
    }
    in_services == 1 && name != "" && seen == 0 && /^[ \t]+image:[ \t]*/ {
      seen = 1
      if (name in replacement) {
        indentation = $0
        sub(/image:.*$/, "", indentation)
        print indentation "image: " replacement[name]
        next
      }
      print
      next
    }
    { print }
  ' "$1" > "$WORK/rewritten" && cat "$WORK/rewritten" > "$1"
}

# --- 1. the release file -------------------------------------------------------------------
if ! recorder_out=$(release_program 2>"$WORK/release.err"); then
  echo "update: this release file was refused, so nothing has been changed." >&2
  sed 's/^/update: /' "$WORK/release.err" >&2
  exit "$EX_REFUSED"
fi
printf '%s\n' "$recorder_out" > "$WORK/manifest.tsv"

TO_RELEASE=$(awk -F'\t' '$1 == "release" { print $2 }' "$WORK/manifest.tsv")
awk -F'\t' '$1 == "image" { print $2 "\t" $3 }' "$WORK/manifest.tsv" > "$WORK/release-images.tsv"
awk -F'\t' '$1 == "breaking" { print $2 }' "$WORK/manifest.tsv" > "$WORK/breaking.txt"

# --- 2. what is running now ----------------------------------------------------------------
: > "$WORK/current.tsv"
: > "$WORK/not-pinned.txt"
FOUND_COMPOSE=""
COMPOSE_ARGS=()
for file in $COMPOSE_FILES; do
  case "$file" in
    /*) path="$file" ;;
    *) path="$COMPOSE_DIR/$file" ;;
  esac
  [ -f "$path" ] || continue
  FOUND_COMPOSE="$FOUND_COMPOSE $path"
  COMPOSE_ARGS+=(-f "$path")
  while IFS="$TAB" read -r service image; do
    [ -n "$service" ] || continue
    if is_digest_reference "$image"; then
      printf '%s\t%s\t%s\n' "$service" "$image" "$path" >> "$WORK/current.tsv"
    else
      printf '%s\n' "$service" >> "$WORK/not-pinned.txt"
    fi
  done < <(compose_images "$path")
done

if [ ! -s "$WORK/current.tsv" ]; then
  echo "update: I could not write down what is running, so I cannot promise to put it back. Nothing has been changed." >&2
  if [ -z "$FOUND_COMPOSE" ]; then
    echo "update: there is no compose file at any of these paths. Name the installation's own compose file(s) in UPDATE_COMPOSE_FILES, relative to DB_COMPOSE_DIR ($COMPOSE_DIR), or as absolute paths." >&2
  else
    echo "update: none of$FOUND_COMPOSE names an image by digest (name@sha256:...), so there is no version of anything to put back." >&2
  fi
  exit "$EX_REFUSED"
fi

# What this release changes here, matched by image NAME: the release says which image, the
# compose file says which service runs it. No mapping between the two is invented.
: > "$WORK/plan.tsv"
while IFS="$TAB" read -r service image path; do
  [ -n "$service" ] || continue
  repository=${image%@*}
  replacement=$(awk -F'\t' -v repository="$repository" '
    { candidate = $2; sub(/@.*$/, "", candidate); if (candidate == repository) print $2 }
  ' "$WORK/release-images.tsv" | head -1)
  [ -n "$replacement" ] || continue
  printf '%s\t%s\t%s\t%s\n' "$service" "$path" "$image" "$replacement" >> "$WORK/plan.tsv"
done < "$WORK/current.tsv"

if [ ! -s "$WORK/plan.tsv" ]; then
  echo "update: this release names no image that this installation is running, so there is nothing here for it to update. Nothing has been changed." >&2
  exit "$EX_REFUSED"
fi

# --- 3. say what this would do -------------------------------------------------------------
echo "update: release $TO_RELEASE"
if [ -s "$WORK/breaking.txt" ]; then
  echo "update: this release changes how things work. Read this before going on:"
  while IFS= read -r sentence; do
    [ -n "$sentence" ] || continue
    echo "  - $sentence"
  done < "$WORK/breaking.txt"
fi
echo "update: this would change:"
while IFS="$TAB" read -r service path image replacement; do
  [ -n "$service" ] || continue
  echo "  $service"
  echo "    from $image"
  echo "    to   $replacement"
done < "$WORK/plan.tsv"
if [ -s "$WORK/not-pinned.txt" ]; then
  echo "update: left alone, because their images are not named by digest and so cannot be put back: $(tr '\n' ' ' < "$WORK/not-pinned.txt")"
fi

# --- 3b. the agent stores: look, and change nothing ----------------------------------------
# Every store must be exactly as the previous release left it, or exactly at this release.
# This is decided here, before the backup and before anything is stopped, by the release's own
# role image; the same look is repeated with everything stopped before any store is changed.
WORKFLOW_PENDING=""
WORKFLOW_PENDING_RELEASE=""
state_code=0
WORKFLOW_PENDING_RELEASE=$(workflow_state read release 2>/dev/null) || state_code=$?
if [ "$state_code" -ne 0 ]; then
  echo "update: the note an earlier update left about your agent stores ($WORKFLOW_STATE_FILE) cannot be read, so I cannot tell how far that update got. Nothing has been changed." >&2
  exit "$EX_REFUSED"
fi
if [ -n "$WORKFLOW_PENDING_RELEASE" ]; then
  WORKFLOW_PENDING=$(workflow_state read phase 2>/dev/null) || WORKFLOW_PENDING=""
  if [ "$WORKFLOW_PENDING_RELEASE" != "$TO_RELEASE" ]; then
    # A finished store upgrade for another release only still lists agents that did not start
    # afterwards; that never blocks a later update. An unfinished one does.
    if [ "$WORKFLOW_PENDING" != migrated ]; then
      echo "update: an earlier update to $WORKFLOW_PENDING_RELEASE did not finish. Finish it first: run that same update again. Nothing has been changed." >&2
      exit "$EX_REFUSED"
    fi
    WORKFLOW_PENDING=""
  fi
fi
ROLE_IMAGE=$(awk -F'\t' '$1 == "creative" { print $2 }' "$WORK/release-images.tsv" | head -1)
if ! is_digest_reference "$ROLE_IMAGE"; then
  echo "update: this release names no creative role image (images.creative as a full digest), so the agent stores cannot be checked against it. Nothing has been changed." >&2
  exit "$EX_REFUSED"
fi
if ! docker image inspect "$ROLE_IMAGE" >/dev/null 2>&1 && ! docker pull "$ROLE_IMAGE" >/dev/null; then
  echo "update: could not download the role image $ROLE_IMAGE, so the agent stores could not be checked. Nothing has been changed." >&2
  exit "$EX_REFUSED"
fi
if ! workflow_survey; then
  echo "update: I will not update this server: $WORKFLOW_REASON. Nothing has been changed." >&2
  if [ -n "$WORKFLOW_PENDING" ]; then
    echo "update: your agents are still stopped from the earlier run of this update." >&2
  else
    echo "update: your agents are still running." >&2
  fi
  exit "$EX_REFUSED"
fi
if [ "$WORKFLOW_OLD" -gt 0 ] || { [ -n "$WORKFLOW_PENDING" ] && [ "$WORKFLOW_PENDING" != migrated ]; }; then
  WORKFLOW_NEEDED=1
  if [ ! -f "$KEEPER_ENV_FILE" ]; then
    echo "update: the agent stores need upgrading, but I cannot find the keeper's settings ($KEEPER_ENV_FILE) to stop it first. Nothing has been changed." >&2
    exit "$EX_REFUSED"
  fi
  if [ -n "$WORKFLOW_PENDING" ]; then
    echo "update: an earlier run of this update stopped your agents and did not finish. This run continues it: stores already upgraded are skipped, and every store is checked again."
  else
    echo "update: your agents will be stopped during this update, and started again on the new release at the end."
  fi
  if [ "$WORKFLOW_OLD" -gt 0 ]; then
    echo "update: $WORKFLOW_OLD of $(awk 'END { print NR }' "$WORK/workflow-states.tsv") agent stores (counting the template new agents are made from) get the new workflow tables."
  fi
elif [ "$WORKFLOW_PENDING" = migrated ]; then
  echo "update: an earlier run of this update already upgraded and verified every agent store. Your agents are stopped until this update finishes."
else
  echo "update: every agent store already has this release's workflow tables, so nothing is stopped for that."
fi

# --- 4. has a backup been taken AND verified? ----------------------------------------------
# backup-verify.sh is the single owner of that verdict (sql/001_baseline.sql). An
# unreadable check counts as failing, never as passing — the same rule backup-verify.sh
# applies to every check it makes. It reads the row the way backup-verify.sh writes it: as the
# operator, from a short-lived client. The database refuses the app role on its own local
# socket, so `compose exec db psql` can never read it on an installed server.
STATUS_SQL="SELECT ok, extract(epoch from now() - checked_at)::bigint FROM backup_status WHERE check_name = 'verify';"
# Bounded to 20s where `timeout` exists, as backup-verify.sh bounds it: a hung database must not
# hang the update.
STATUS_TIMEOUT=""
command -v timeout >/dev/null 2>&1 && STATUS_TIMEOUT=20
STATUS_ROW=$(LARES_OPERATOR_PASSWORD_FILE="$OPERATOR_PASSWORD_FILE" PGPORT="$UPDATE_PGPORT" OPERATOR_DB_TIMEOUT="$STATUS_TIMEOUT" \
  operator_db_run ${COMPOSE_ARGS[@]+"${COMPOSE_ARGS[@]}"} -- \
  psql -U lares_operator -d "$PG_DATABASE" -tAc "$STATUS_SQL" 2>/dev/null) || STATUS_ROW=""
STATUS_ROW=$(printf '%s' "$STATUS_ROW" | tr -d '\r' | sed '/^$/d' | head -1)

BACKUP_REFUSAL=""
if [ -z "$STATUS_ROW" ]; then
  BACKUP_REFUSAL="I could not read whether this installation's backup has ever been verified. If services/box/sql/001_baseline.sql has not been applied on this box yet, that is why."
else
  STATUS_OK=${STATUS_ROW%%|*}
  STATUS_AGE=${STATUS_ROW#*|}
  if [ -z "$STATUS_AGE" ] || [ -z "$STATUS_OK" ]; then
    BACKUP_REFUSAL="this installation's backup has never been verified, so there is no proof that what you have can be restored."
  else
    case "$STATUS_AGE" in
      ''|*[!0-9]*)
        BACKUP_REFUSAL="the backup check's own age came back unreadable ('$STATUS_AGE'), and an unreadable check counts as a failing one."
        ;;
      *)
        STATUS_AGE_HOURS=$(( STATUS_AGE / 3600 ))
        if [ "$STATUS_OK" != "t" ]; then
          BACKUP_REFUSAL="the last backup check did not pass, ${STATUS_AGE_HOURS}h ago. A backup nobody has proven can be restored is not a backup yet."
        elif [ "$STATUS_AGE_HOURS" -gt "$MAX_AGE_HOURS" ]; then
          BACKUP_REFUSAL="the last backup check passed ${STATUS_AGE_HOURS}h ago, which is older than the ${MAX_AGE_HOURS}h this command will accept, so it says nothing about what is on this box now."
        fi
        ;;
    esac
  fi
fi

OVERRIDE_NOTE=""
if [ -n "$BACKUP_REFUSAL" ]; then
  if [ "$UNPROVEN_OK" -eq 1 ]; then
    OVERRIDE_NOTE="ran with --even-though-the-backup-is-unproven: $BACKUP_REFUSAL"
    echo "update: going ahead with an unproven backup, because you asked for that in so many words."
    echo "update: $BACKUP_REFUSAL"
  else
    echo "update: $BACKUP_REFUSAL Nothing has been changed." >&2
    echo "update: take one and prove it first: $OPS_DIR/backup.sh && $OPS_DIR/backup-verify.sh" >&2
    echo "update: or, if you have decided to go ahead without that proof, run this again with --even-though-the-backup-is-unproven." >&2
    exit "$EX_REFUSED"
  fi
fi

# --- 5. a dry run stops here, having changed nothing ---------------------------------------
if [ "$DRY_RUN" -eq 1 ]; then
  # When the stores need upgrading, every one gets this release's permissions anyway (9b).
  [ "$WORKFLOW_NEEDED" = 1 ] || workflow_refresh_permissions check
  echo "update: this was a dry run. Nothing has been changed."
  exit 0
fi

if [ "$ASSUME_YES" -ne 1 ]; then
  if [ -t 0 ]; then
    printf 'update: go ahead? Type yes to continue: '
    read -r answer || answer=""
    if [ "$answer" != "yes" ]; then
      echo "update: not going ahead. Nothing has been changed." >&2
      exit "$EX_REFUSED"
    fi
  else
    echo "update: there is nobody here to ask, so I am not going ahead. Nothing has been changed. Read the list above and run this again with --yes." >&2
    exit "$EX_REFUSED"
  fi
fi

# --- 5b. stop the keeper and the agents, when their stores are about to change --------------
# Before the backup, so that nothing is written between the backup and the upgrade: the backup
# is then exactly what the upgrade started from.
# undo: workflow_put_back starts them again, for as long as no store has been changed.
if [ "$WORKFLOW_NEEDED" = 1 ]; then
  stop_code=0
  workflow_stop || stop_code=$?
  [ "$stop_code" -ne 2 ] || exit "$EX_REFUSED"
  [ "$stop_code" -eq 0 ] || exit "$EX_FAILED"
fi

# --- 6. a fresh backup, before anything else -----------------------------------------------
# undo: none needed — a backup adds a snapshot and changes nothing on this box.
echo "update: taking a backup first."
if ! "$OPS_DIR/backup.sh" 2>&1 | tee "$WORK/backup.out"; then
  echo "update: the backup did not finish, so nothing else has been done. The message above says why. Nothing has been changed." >&2
  workflow_put_back
  exit "$EX_BACKUP"
fi
# restic prints "snapshot <id> saved" on success. Best effort only: the record's own list of
# digests is what a rollback needs, and an empty snapshot id costs nothing.
SNAPSHOT_ID=$(sed -n 's/.*snapshot \([0-9a-f][0-9a-f]*\) saved.*/\1/p' "$WORK/backup.out" | tail -1)

# --- 7. write down what is running ---------------------------------------------------------
# undo: the row is closed as 'failed' by every failure path below.
FROM_RELEASE=$(recorder previous-release 2>/dev/null | tr -d '\r' | head -1) || FROM_RELEASE=""
IMAGES_JSON=$(awk -F'\t' '
  BEGIN { printf "{" }
  { gsub(/"/, "", $1); gsub(/"/, "", $3); printf "%s\"%s\":\"%s\"", (written++ ? "," : ""), $1, $3 }
  END { printf "}" }
' "$WORK/plan.tsv")

if ! UPDATE_ID=$(recorder begin "$FROM_RELEASE" "$TO_RELEASE" "$IMAGES_JSON" "$SNAPSHOT_ID"); then
  echo "update: I could not write down what is running, so I cannot promise to put it back. Nothing has been changed." >&2
  echo "update: if this installation's database has not had services/box/sql/001_baseline.sql applied yet, that is why. Apply it with: pnpm -C services/box migrate" >&2
  workflow_put_back
  exit "$EX_REFUSED"
fi
UPDATE_ID=$(printf '%s' "$UPDATE_ID" | tr -d '\r' | head -1)
if [ "$WORKFLOW_NEEDED" = 1 ]; then
  # The snapshot written down is the one taken before any store was touched: a later run of an
  # unfinished update keeps the first one and never replaces it with its own, newer backup.
  if ! { workflow_state set updateId "$UPDATE_ID" && workflow_state keep-first snapshotId "$SNAPSHOT_ID"; }; then
    recorder finish "$UPDATE_ID" failed "could not write down the backup this update's store upgrade starts from" || true
    echo "update: I could not write down which backup the store upgrade starts from, so I have not gone on." >&2
    workflow_put_back
    exit "$EX_FAILED"
  fi
fi

close_record() {
  local outcome="$1" detail="$2"
  if [ -n "$OVERRIDE_NOTE" ]; then detail="$detail ($OVERRIDE_NOTE)"; fi
  # The column holds 400 characters; a record that is refused for being too long is a lost
  # record, which is the one thing this table must not be.
  detail=$(printf '%s' "$detail" | cut -c1-400)
  recorder finish "$UPDATE_ID" "$outcome" "$detail" \
    || echo "update: I could not close this update's record (id $UPDATE_ID, $outcome). The row still says what was running before." >&2
}

# undo: put every compose file back exactly as it was.
awk -F'\t' '{ print $1 "\t" $4 }' "$WORK/plan.tsv" > "$WORK/replacements.tsv"
: > "$WORK/originals.tsv"
INDEX=0
for path in $(awk -F'\t' '{ print $2 }' "$WORK/plan.tsv" | sort -u); do
  INDEX=$(( INDEX + 1 ))
  cat "$path" > "$WORK/original-$INDEX"
  printf '%s\t%s\n' "$INDEX" "$path" >> "$WORK/originals.tsv"
  rewrite_compose "$path" "$WORK/replacements.tsv"
done

restore_compose_files() {
  while IFS="$TAB" read -r index path; do
    [ -n "$index" ] || continue
    cat "$WORK/original-$index" > "$path"
  done < "$WORK/originals.tsv"
}

# --- 8. pull the new digests ----------------------------------------------------------------
# The compose file now names them, and it can only name digests: a name that is not a full
# digest reference never reaches it (step 2 refuses one, lib/release-manifest.ts refuses one).
echo "update: pulling the new images."
if ! docker compose ${COMPOSE_ARGS[@]+"${COMPOSE_ARGS[@]}"} pull; then
  restore_compose_files
  close_record failed "the new images could not be pulled"
  echo "update: the new images could not be pulled, so nothing was switched. The images that were running before are still running." >&2
  workflow_put_back
  exit "$EX_FAILED"
fi
# The keeper runs these outside any compose file this script pulls: the agents from a compose file
# it renders from the role images (`lares agent refresh` restarts them onto it after the switch),
# and its firewall and proxy checks as short-lived containers on every save, start and reseal.
# Download them now, so none of those waits on a download inside its own time limit.
for role in chief-of-staff creative lares-firewall-helper lares-egress-proxy; do
  role_image=$(awk -F'\t' -v key="$role" '$1 == key { print $2 }' "$WORK/release-images.tsv" | head -1)
  [ -n "$role_image" ] || continue
  if ! docker pull "$role_image" >/dev/null; then
    restore_compose_files
    close_record failed "the $role image could not be pulled"
    echo "update: the $role image could not be pulled, so nothing was switched. The images that were running before are still running." >&2
    workflow_put_back
    exit "$EX_FAILED"
  fi
done

# --- 9. migrations, after the backup and before the switch ----------------------------------
# Through the ledger runner, never by applying a file by hand. There is no way back from a
# migration except the backup taken in step 6 — which is why that step is not optional.
echo "update: applying migrations."
if ! run_migrations; then
  restore_compose_files
  close_record failed "the migrations were refused"
  echo "update: the migrations were refused, so the new images have not been started and the software you were running is still running." >&2
  echo "update: nothing needs putting back. If you do find this installation on the new images, $OPS_DIR/rollback.sh puts the previous ones back." >&2
  workflow_put_back
  exit "$EX_FAILED"
fi

# --- 9b. the agent stores, with everything stopped -------------------------------------------
# There is no way back from this except the backup taken in step 6. So: look again first, now
# that nothing can change underneath; a refusal here still changes nothing and starts the agents
# again. From the first store onwards a failure leaves the keeper and the agents stopped.
if [ "$WORKFLOW_NEEDED" = 1 ]; then
  echo "update: checking the agent stores again, now that everything is stopped."
  if ! workflow_survey --require-quiet; then
    restore_compose_files
    close_record failed "the agent stores were refused before any was changed"
    echo "update: something changed while I was stopping your agents: $WORKFLOW_REASON." >&2
    workflow_put_back
    exit "$EX_REFUSED"
  fi
  if ! workflow_upgrade_stores || ! workflow_verify_stores; then
    restore_compose_files
    close_record failed "stopped while upgrading the agent stores; the keeper and the agents are stopped"
    workflow_say_stuck
    exit "$EX_FAILED"
  fi
  echo "update: every agent store is upgraded and verified."
# --- 9c. no store needs upgrading: check every store's permissions, repair only what fails ---
# With the keeper and the agents running (workflow_refresh_permissions). A failure here switches
# nothing and stops nothing.
elif ! workflow_refresh_permissions repair; then
  restore_compose_files
  close_record failed "$WORKFLOW_REASON"
  echo "update: I stopped before starting the new images: $WORKFLOW_REASON." >&2
  if [ "$WORKFLOW_PENDING" = migrated ]; then
    # An earlier run of this update already upgraded the stores and left the keeper and the agents stopped.
    workflow_say_moved
  else
    echo "update: nothing was switched and nothing was stopped for this: the software you were running is still running." >&2
    if [ -n "$WORKFLOW_REPAIRED" ]; then
      echo "update: before that, this update already gave this release's permissions to: $WORKFLOW_REPAIRED. Your server keeps running as it is now, but the keeper you are running checks for its own release's permissions exactly, so it would refuse these the next time it starts." >&2
      echo "update: so do not restart the keeper or the server until this update has been run again and has finished." >&2
    fi
    echo "update: fix the cause and run the same update again." >&2
  fi
  exit "$EX_FAILED"
fi

# --- 10. the switch — the first moment anything changes -------------------------------------
# undo: $OPS_DIR/rollback.sh, which puts back exactly the digests written down in step 7.
# A server prepared by an earlier release keeps its previous database access rules until here: the
# dry run, the backup proof, the confirmation, the backup, the pull and the migrations are all behind
# us, so a refused or unfinished update has changed nothing about them. Only now are they moved (and
# only an admitted update can move them: maintenance-custody.py).
if [ "$MAINTENANCE_TEST_OWNER" = 1 ]; then
  POLICY_MOVED=$(python3 "$HERE/maintenance-custody.py" upgrade-policy "$ADMISSION_PREFIX" --test-owner) || POLICY_MOVED=failed
else
  POLICY_MOVED=$(python3 "$HERE/maintenance-custody.py" upgrade-policy "$ADMISSION_PREFIX") || POLICY_MOVED=failed
fi
if [ "$POLICY_MOVED" = failed ]; then
  close_record failed "the database access rules could not be moved to this release's version"
  echo "update: the database access rules could not be moved to this release's version, so nothing was switched. Run the same update again." >&2
  exit "$EX_FAILED"
fi
echo "update: starting the new images."
if ! docker compose ${COMPOSE_ARGS[@]+"${COMPOSE_ARGS[@]}"} up -d; then
  close_record failed "the new images could not be started"
  echo "update: the new images could not be started. Put the previous ones back with: $OPS_DIR/rollback.sh" >&2
  workflow_say_moved
  exit "$EX_FAILED"
fi

# The access rules were moved to this release's version above, before the switch. A database that
# was not recreated by the step above reads them again only when told to; one that was recreated
# already has them.
if [ "$POLICY_MOVED" = upgraded ] || [ "$POLICY_MOVED" = reload-owed ]; then
  RELOADED=0
  if reload_database_rules 15; then RELOADED=1; fi
  if [ "$RELOADED" -ne 1 ]; then
    close_record failed "the database could not be told to read its access rules again"
    echo "update: the database could not be told to read its access rules again, so I put them back and stopped. Run the same update again." >&2
    exit "$EX_FAILED"
  fi
  if [ "$MAINTENANCE_TEST_OWNER" = 1 ]; then
    python3 "$HERE/maintenance-custody.py" policy-reloaded "$ADMISSION_PREFIX" --test-owner >/dev/null || RELOADED=0
  else
    python3 "$HERE/maintenance-custody.py" policy-reloaded "$ADMISSION_PREFIX" >/dev/null || RELOADED=0
  fi
  if [ "$RELOADED" -ne 1 ]; then
    close_record failed "the note that the database was told to read its access rules could not be cleared"
    echo "update: I could not clear the note that the database was told to read its access rules. Run the same update again." >&2
    exit "$EX_FAILED"
  fi
fi

# --- 11. did they come up? ------------------------------------------------------------------
RUNNING=$(docker compose ${COMPOSE_ARGS[@]+"${COMPOSE_ARGS[@]}"} ps --services --filter status=running 2>/dev/null) || RUNNING=""
MISSING=""
while IFS="$TAB" read -r service path image replacement; do
  [ -n "$service" ] || continue
  case "
$RUNNING
" in
    *"
$service
"*) : ;;
    *) MISSING="$MISSING $service" ;;
  esac
done < "$WORK/plan.tsv"

if [ -n "$MISSING" ]; then
  close_record failed "did not come up after the switch:$MISSING"
  echo "update: these did not come up after the switch:$MISSING" >&2
  echo "update: the new images are in place and they are not running. This command will not put them back on its own — you decide that, with: $OPS_DIR/rollback.sh" >&2
  workflow_say_moved
  exit "$EX_FAILED"
fi

close_record ok "updated to $TO_RELEASE"
echo "update: $TO_RELEASE is in place."
echo "update: the images that were running before are written down. $OPS_DIR/rollback.sh puts them back — the software, not the database."
echo "update: if any of these images is rendered into a compose file by the keeper from its own configuration, change that configuration too, or the keeper puts its configured image back the next time it reconciles."
if { [ "$WORKFLOW_NEEDED" = 1 ] || [ "$WORKFLOW_PENDING" = migrated ]; } && [ "$(workflow_state read phase 2>/dev/null || true)" = migrated ]; then
  WORKFLOW_SAID=1
  echo "update: your agents are stopped. They start again when this update finishes: the keeper moves to the new release, then each agent is started on it."
  echo "update: lares update does both next. If you ran update.sh on its own, run: $HERE/install.sh --yes --release $RELEASE_FILE, then: sudo lares agent refresh"
fi
