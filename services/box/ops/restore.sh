#!/usr/bin/env bash
# restore.sh — put an installation back from a nightly restic snapshot, onto a NEW server.
#
#   restore.sh --snapshot <id|latest> [--old-server-stopped] [--dry-run] [--yes] [--prefix <dir>]
#
# This is the guided form of docs/runbooks/export-and-teardown.md section 5 ("Current
# /opt/lares restore sequence") for restic snapshots. It restores into a server that
# install.sh has just finished and that holds nothing of its own yet.
#
# THE STARTING POINT (docs/install.md, "Restoring onto a new server"; this script checks it):
#   1. On YOUR machine you decrypted the snapshot's age bundle (the age private key never
#      touches this server) and copied ONLY these onto this server: etc/lares/installation.env,
#      etc/lares/console-oauth.env, etc/lares/backup.env, etc/lares/restic-password,
#      etc/lares/secrets/ and srv/lares/secrets/ (the agents' token folder). NEVER keeper.json or
#      keeper.env: they pin the old server's image digests.
#   2. You ran install.sh --yes --release <the same or a newer release>. It reuses those
#      answers and secrets, so the database came up with the OLD password.
#
# WHAT IT DOES, in this order. Nothing on this server changes until every check has passed:
#   checks -> restic restore into a private scratch folder -> checks on the snapshot ->
#   stop the keeper, then console, caddy and gateway (the database stays up) ->
#   drop, recreate and pg_restore each agent store, upgrading one from the release before this
#   one right after it is restored (ops/workflow-store-steps.sh, the steps `lares update` runs) ->
#   drop, recreate and pg_restore every other database -> migrate -> copy the agents, retired, taste
#   and installation folders from the snapshot -> start the base stack, then the keeper.
#
# WHY IT ASKS WHETHER THE OLD SERVER IS STOPPED. Two servers would both answer the chat
# doors, and both would write to one backup repository. It cannot see the old server, so it
# asks; with --yes you must say it with --old-server-stopped.
#
# Exit codes (same scheme as install.sh): 0 ok · 64 bad usage · 75 a step failed AFTER changes
# began (the message says exactly what was and was not changed) · 77 not running as root ·
# 78 refused (nothing was changed).
# LARES_PREFIX / --prefix keeps every write testable; host commands resolve from PATH so
# tests can put logging stubs ahead of them. NO SUDO. Nothing phones home: the only network
# use is restic reaching the repository named in /etc/lares/backup.env.
set -euo pipefail
umask 077

EX_OK=0
EX_USAGE=64
EX_TEMPFAIL=75
EX_NOTROOT=77
EX_REFUSED=78

HERE="$(cd "$(dirname "$0")" && pwd)"
ORIGINAL_ARGS=("$@")
BOX_DIR="$(cd "$HERE/.." && pwd)"

# The migration runner runs in the engine image when this box's engine came from one (an
# `engine-image` file in the box folder, or LARES_ENGINE_IMAGE; ops/engine-run.sh), and through
# pnpm on a checkout exactly as before. Only the checkout mode needs pnpm on this host.
ENGINE_MODE=host
if [ -r "$HERE/engine-run.sh" ]; then
  # shellcheck source=engine-run.sh
  . "$HERE/engine-run.sh"
  if engine_image_mode; then ENGINE_MODE=image; fi
fi
# The agent-store steps update.sh runs too (check, upgrade, check again, permissions), for a
# store restored from an older release's backup. workflow_apply_one is defined further down.
# shellcheck source=workflow-store-steps.sh
. "$HERE/workflow-store-steps.sh"

say() { printf 'restore: %s\n' "$1"; }
die() { printf 'restore: %s\n' "$1" >&2; exit "$2"; }

usage() {
  cat <<'EOF' >&2
Usage: restore.sh --snapshot <id|latest> [--old-server-stopped] [--dry-run] [--yes]
                  [--prefix <dir>]

Restores this installation from a nightly restic snapshot onto a new server that install.sh
has just finished. Run it as root from the checkout, after you have copied the secrets over
(docs/install.md, "Restoring onto a new server"). It refuses, changing nothing, when this
server is not a fresh install, when the snapshot is not usable, or when anything looks wrong.

  --snapshot <id|latest>  the restic snapshot to restore ("latest" = the newest nightly one)
  --old-server-stopped    you confirm the OLD server is switched off (required with --yes;
                          otherwise you are asked). Two live servers would both answer chat
                          and both write to the backup repository.
  --dry-run               do every check, including reading the snapshot into a private
                          scratch folder, then say what would happen. Changes nothing here.
  --yes                   do not ask for confirmation (unattended)
  --prefix <dir>          treat this directory as the install root instead of / (for testing)
  -h, --help              show this message

It replaces every database in the snapshot, and the agents, retired, taste and installation
folders. install.sh --restore <archive> (the check of an export archive) is a different job
and is unchanged.
EOF
}

DRY=0
ASSUME_YES="${LARES_ASSUME_YES:-0}"
PREFIX_ARG=""
SNAPSHOT=""
OLD_STOPPED=0

need_value() { [ "$2" -ge 2 ] || { echo "restore: $1 needs a value" >&2; exit "$EX_USAGE"; }; }

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1; shift ;;
    --yes) ASSUME_YES=1; shift ;;
    --old-server-stopped) OLD_STOPPED=1; shift ;;
    --snapshot) need_value "$1" $#; SNAPSHOT="$2"; shift 2 ;;
    --prefix) need_value "$1" $#; PREFIX_ARG="$2"; shift 2 ;;
    -h|--help) usage; exit "$EX_USAGE" ;;
    *)
      echo "restore: I do not know the argument '$1', so I have not done anything." >&2
      usage
      exit "$EX_USAGE"
      ;;
  esac
done

# The snapshot this run reads (latest is looked up once, in step 6), how messages name it, and what
# the advice to run again adds when the owner asked for latest.
SNAPSHOT_ID="$SNAPSHOT"
SNAPSHOT_SHOWN="$SNAPSHOT"
RUN_AGAIN_TAIL=""
# Set where a message tells the owner to run the same restore again (only agent stores changed).
RERUN_ADVISED=0

PREFIX="${PREFIX_ARG:-${LARES_PREFIX:-/}}"
# P: where a logical path (/etc/lares/...) really lives, given the prefix.
export LARES_PREFIX="${PREFIX%/}"
P() { printf '%s%s' "${PREFIX%/}" "$1"; }
keeper_dc() { env -u COMPOSE_FILE docker compose --env-file "$KEEPER_ENV" "$@"; }

if [ -z "$SNAPSHOT" ]; then
  echo "restore: --snapshot <id|latest> is required, so I have not done anything." >&2
  usage
  exit "$EX_USAGE"
fi
printf '%s' "$SNAPSHOT" | grep -Eq '^[A-Za-z0-9]+$' || die "'$SNAPSHOT' is not a snapshot id (letters and digits only) or the word latest. Nothing was changed." "$EX_USAGE"

ETC_LARES=$(P /etc/lares)
OPT_LARES=$(P /opt/lares)
SRV_LARES=$(P /srv/lares)
TASTE_DIR=$(P /srv/taste)
COMPOSE_FILE="$OPT_LARES/compose.yaml"
KEEPER_COMPOSE="$OPT_LARES/compose.lares-keeper.yaml"
KEEPER_VAULT_COMPOSE="$OPT_LARES/compose.lares-keeper-vault.yaml"
KEEPER_VAULT_COMPOSE_SOURCE="$BOX_DIR/compose.lares-keeper-vault.yaml"
KEEPER_PERSONAL_COMPOSE="$OPT_LARES/compose.lares-keeper-personal.yaml"
KEEPER_ENV="$ETC_LARES/keeper.env"
KEEPER_JSON="$ETC_LARES/keeper.json"
AGENTS_COMPOSE="$SRV_LARES/compose.lares-agents.yaml"
INSTALL_ENV="$ETC_LARES/installation.env"
SECRETS_DIR="$SRV_LARES/secrets"
ENV_FILE="$ETC_LARES/backup.env"

# --- 0. root ------------------------------------------------------------------------------
ROOT_ID=$(id -u 2>/dev/null) || ROOT_ID=""
if [ "$ROOT_ID" != "0" ]; then
  die "this needs to run as root (found user id '${ROOT_ID:-unknown}'). Try again with: sudo $0 $*" "$EX_NOTROOT"
fi

# Restoration holds the shared maintenance lease from before it reads installation or backup
# settings through ordinary cleanup. This also covers --dry-run because that path creates and
# drops a disposable verification database.
ADMISSION_PREFIX="${PREFIX%/}"
[ -n "$ADMISSION_PREFIX" ] || ADMISSION_PREFIX=/
TEST_OWNER_FLAG=""
if [ "${LARES_MAINTENANCE_TESTING:-}" = 1 ] && [ -n "${LARES_MAINTENANCE_TEST_PREFIX:-}" ]; then
  ADMISSION_PREFIX="$LARES_MAINTENANCE_TEST_PREFIX"
  TEST_OWNER_FLAG=1
fi
if [ "${LARES_MAINTENANCE_ADMITTED:-}" = 1 ]; then
  if [ "$TEST_OWNER_FLAG" = 1 ]; then
    python3 "$HERE/maintenance-custody.py" assert-normal-held "$ADMISSION_PREFIX" restore --test-owner \
      || die 'normal maintenance admission is no longer valid; restore stopped before reading settings' "$EX_REFUSED"
  else
    python3 "$HERE/maintenance-custody.py" assert-normal-held "$ADMISSION_PREFIX" restore \
      || die 'normal maintenance admission is no longer valid; restore stopped before reading settings' "$EX_REFUSED"
  fi
else
  if [ "$TEST_OWNER_FLAG" = 1 ]; then
    exec python3 "$HERE/maintenance-custody.py" run-normal "$ADMISSION_PREFIX" restore --test-owner -- "${ORIGINAL_ARGS[@]}"
  else
    exec python3 "$HERE/maintenance-custody.py" run-normal "$ADMISSION_PREFIX" restore -- "${ORIGINAL_ARGS[@]}"
  fi
fi

if [ "$DRY" != 1 ] && [ "$ASSUME_YES" = 1 ] && [ "$OLD_STOPPED" != 1 ]; then
  die "with --yes I cannot ask whether the OLD server is switched off, and two live servers would both answer chat and both write to the backup repository. Switch the old server off, then run again with --old-server-stopped. Nothing was changed." "$EX_REFUSED"
fi

# --- scratch folder and its trap ------------------------------------------------------------
SCRATCH=""
SCRATCH_ROOT=""
VAULT_SNAPSHOT_DB=""
VAULT_SNAPSHOT_DB_STATE="none"
VAULT_SNAPSHOT_DB_OID=""
RESTORE_DB_INTENT_CLEAR_UNCERTAIN=0
RESTORE_TEMP_DB_DROP_CONFIRMED=0
RESTORE_TEMP_DB_DROP_UNCERTAIN=0
PRESERVE_SCRATCH=0
VAULT_TARGET_PRESENT=0
vault_storage_unlock() { :; }
if [ "$ADMISSION_PREFIX" = / ]; then
  RESTORE_WORK_ROOT="/var/lib/lares-maintenance/restore-runs"
else
  RESTORE_WORK_ROOT="${ADMISSION_PREFIX%/}/var/lib/lares-maintenance/restore-runs"
fi
RESTORE_WORK=""
RESTORE_INTENT=""
RESTORE_CLEANUP_FAILURES=()
RESTORE_CLIENT_CONTEXT=0

# The run directory is private and durable. Its intent records only fixed operation state,
# never secrets or arbitrary commands. The maintenance root is prepared by install/restore
# admission; refuse unsafe ancestry instead of creating state through a symlink.
RESTORE_WORK=$(python3 - "$RESTORE_WORK_ROOT" <<'PYWORK'
import os, pathlib, secrets, stat, sys
root = pathlib.Path(sys.argv[1])
parent = root.parent
try:
    info = parent.lstat()
    if (not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode) or
            info.st_uid != os.geteuid() or info.st_mode & 0o022 or
            parent.resolve(strict=True) != parent):
        raise ValueError()
    parent_fd = os.open(parent, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0) | getattr(os, 'O_NOFOLLOW', 0))
    try:
        parent_opened = os.fstat(parent_fd)
        if (parent_opened.st_dev, parent_opened.st_ino) != (info.st_dev, info.st_ino):
            raise ValueError()
        try:
            os.mkdir(root.name, 0o700, dir_fd=parent_fd)
            os.fsync(parent_fd)
        except FileExistsError:
            pass
    finally:
        os.close(parent_fd)
    info = root.lstat()
    if (not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode) or
            info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700):
        raise ValueError()
    fd = os.open(root, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0) | getattr(os, 'O_NOFOLLOW', 0))
    try:
        opened = os.fstat(fd)
        if (opened.st_dev, opened.st_ino) != (info.st_dev, info.st_ino):
            raise ValueError()
        if os.listdir(fd):
            raise ValueError()
        name = 'restore-' + secrets.token_hex(16)
        # A fixed exclusive claim closes the empty-directory check race. A leftover claim
        # blocks later restores after abrupt loss or uncertain cleanup; recovery is manual.
        claim = os.open('restore-active.lock', os.O_WRONLY | os.O_CREAT | os.O_EXCL |
                        getattr(os, 'O_NOFOLLOW', 0), 0o600, dir_fd=fd)
        try:
            os.write(claim, (name + '\n').encode('ascii'))
            os.fsync(claim)
        finally:
            os.close(claim)
        os.fsync(fd)
        os.mkdir(name, 0o700, dir_fd=fd)
        run_fd = os.open(name, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0) | getattr(os, 'O_NOFOLLOW', 0), dir_fd=fd)
        try:
            os.fsync(run_fd)
        finally:
            os.close(run_fd)
        os.fsync(fd)
    finally:
        os.close(fd)
    print(root / name)
except Exception:
    raise SystemExit(1)
PYWORK
) || die 'could not create a private restore work record under the protected maintenance state' "$EX_REFUSED"
RESTORE_INTENT="$RESTORE_WORK/intent.json"
RESTORE_RUN_NAME="${RESTORE_WORK##*/}"
RESTORE_CLIENT_CONTEXT=1

write_restore_intent() {
  local phase="$1" cleanup_text="$2" clear_database="${3:-0}"
  python3 - "$RESTORE_WORK" "$phase" "$SCRATCH" "$VAULT_SNAPSHOT_DB" "$VAULT_SNAPSHOT_DB_STATE" "$VAULT_SNAPSHOT_DB_OID" "$cleanup_text" "$clear_database" <<'PYINTENT'
import json, os, pathlib, secrets, stat, sys
directory = pathlib.Path(sys.argv[1])
database_name = '' if sys.argv[8] == '1' else sys.argv[4]
database_state = 'none' if sys.argv[8] == '1' else sys.argv[5]
database_oid = '' if sys.argv[8] == '1' else sys.argv[6]
record = {
    "version": 1,
    "phase": sys.argv[2],
    "scratch": sys.argv[3] or None,
    "temporaryDatabase": ({"name": database_name, "state": database_state, "oid": int(database_oid) if database_oid.isdigit() else None}
                          if database_name else None),
    "cleanup": sys.argv[7] or None,
}
raw = (json.dumps(record, sort_keys=True, separators=(",", ":")) + "\n").encode("ascii")
if len(raw) > 4096:
    raise SystemExit(1)
fd = os.open(directory, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0))
try:
    info = os.fstat(fd)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700:
        raise SystemExit(1)
    name = ".intent-" + secrets.token_hex(12)
    out = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600, dir_fd=fd)
    try:
        with os.fdopen(out, "wb", closefd=False) as stream:
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
    finally:
        os.close(out)
    os.replace(name, "intent.json", src_dir_fd=fd, dst_dir_fd=fd)
    os.fsync(fd)
finally:
    os.close(fd)
PYINTENT
}

restore_database_intent_is_owned() {
  python3 - "$RESTORE_INTENT" "$VAULT_SNAPSHOT_DB" "$VAULT_SNAPSHOT_DB_OID" <<'PYREAD'
import json, os, pathlib, stat, sys
path = pathlib.Path(sys.argv[1])
try:
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or
                stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1 or info.st_size > 4096):
            raise ValueError()
        raw = os.read(fd, 4097)
    finally:
        os.close(fd)
    record = json.loads(raw)
    if (not isinstance(record, dict) or record.get("version") != 1 or record.get("phase") != "active" or
            raw != (json.dumps(record, sort_keys=True, separators=(",", ":")) + "\n").encode("ascii")):
        raise ValueError()
    database = record.get("temporaryDatabase")
    if (not isinstance(database, dict) or database.get("name") != sys.argv[2] or
            database.get("state") != "owned" or type(database.get("oid")) is not int or
            str(database["oid"]) != sys.argv[3]):
        raise ValueError()
except Exception:
    raise SystemExit(1)
PYREAD
}

release_restore_claim() {
  python3 - "$RESTORE_WORK_ROOT" "$RESTORE_RUN_NAME" <<'PYCLAIM'
import os, pathlib, stat, sys
root = pathlib.Path(sys.argv[1])
try:
    fd = os.open(root, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0) | getattr(os, 'O_NOFOLLOW', 0))
    try:
        root_info = os.fstat(fd)
        if not stat.S_ISDIR(root_info.st_mode) or root_info.st_uid != os.geteuid() or stat.S_IMODE(root_info.st_mode) != 0o700:
            raise ValueError()
        claim = os.open('restore-active.lock', os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | os.O_NONBLOCK, dir_fd=fd)
        try:
            info = os.fstat(claim)
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or
                    stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1 or
                    os.read(claim, 129) != (sys.argv[2] + '\n').encode('ascii')):
                raise ValueError()
        finally:
            os.close(claim)
        os.unlink('restore-active.lock', dir_fd=fd)
        os.fsync(fd)
    finally:
        os.close(fd)
except Exception:
    raise SystemExit(1)
PYCLAIM
}

remove_restore_work_record() {
  python3 - "$RESTORE_WORK_ROOT" "$RESTORE_RUN_NAME" <<'PYREMOVE'
import json, os, pathlib, re, stat, sys
root = pathlib.Path(sys.argv[1])
name = sys.argv[2]
try:
    if not re.fullmatch(r'restore-[a-f0-9]{32}', name):
        raise ValueError()
    root_fd = os.open(root, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0) | getattr(os, 'O_NOFOLLOW', 0))
    try:
        root_info = os.fstat(root_fd)
        if (not stat.S_ISDIR(root_info.st_mode) or root_info.st_uid != os.geteuid() or
                stat.S_IMODE(root_info.st_mode) != 0o700):
            raise ValueError()
        run_fd = os.open(name, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0) | getattr(os, 'O_NOFOLLOW', 0), dir_fd=root_fd)
        try:
            run_info = os.fstat(run_fd)
            if (not stat.S_ISDIR(run_info.st_mode) or run_info.st_uid != os.geteuid() or
                    stat.S_IMODE(run_info.st_mode) != 0o700 or os.listdir(run_fd) != ['intent.json']):
                raise ValueError()
            record_fd = os.open('intent.json', os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | os.O_NONBLOCK, dir_fd=run_fd)
            try:
                info = os.fstat(record_fd)
                if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or
                        stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1 or info.st_size > 4096):
                    raise ValueError()
                raw = os.read(record_fd, 4097)
            finally:
                os.close(record_fd)
            record = json.loads(raw)
            if (not isinstance(record, dict) or record.get('version') != 1 or
                    record.get('phase') != 'cleanup-ready' or record.get('temporaryDatabase') is not None or
                    record.get('cleanup') is not None or
                    raw != (json.dumps(record, sort_keys=True, separators=(',', ':')) + '\n').encode('ascii')):
                raise ValueError()
            scratch = record.get('scratch')
            if scratch is not None and (not isinstance(scratch, str) or os.path.lexists(scratch)):
                raise ValueError()
            os.unlink('intent.json', dir_fd=run_fd)
            os.fsync(run_fd)
        finally:
            os.close(run_fd)
        os.rmdir(name, dir_fd=root_fd)
        os.fsync(root_fd)
    finally:
        os.close(root_fd)
except Exception:
    raise SystemExit(1)
PYREMOVE
}

# Removes only the folder THIS run made, and only when it is under the configured scratch
# root: a trap that runs on every exit path is exactly where a wrong variable turns into rm -rf.
remove_scratch() {
  [ -n "$SCRATCH" ] && [ -n "$SCRATCH_ROOT" ] || return 0
  [ "$SCRATCH" != "/" ] || return 0
  [ -d "$SCRATCH" ] || return 0
  if [ "$PRESERVE_SCRATCH" = 1 ]; then echo "restore: incomplete restore staging retained privately at $SCRATCH; services remain stopped" >&2;return 1;fi
  case "$SCRATCH" in
    "$SCRATCH_ROOT"/restore-snapshot.*) rm -rf "$SCRATCH" || return 1 ;;
    *) echo "restore: not removing '$SCRATCH': it is not under $SCRATCH_ROOT" >&2; return 1 ;;
  esac
}

# When a message has just told the owner to run the same restore again but this run could not
# confirm its own cleanup, it keeps its claim, and the next run would be refused with no next step.
# Say so, and what to check and remove by hand first.
rerun_blocked_advice() {
  [ "$RERUN_ADVISED" = 1 ] || return 0
  echo "restore: the message above says to run the same restore again, but for now that run would be refused (\"could not create a private restore work record\"): this run could not confirm its own cleanup, so it kept its claim on restoring this server. Before running it again, by hand:" >&2
  echo "restore:   - docker ps --all --filter name=lares-restore- --filter name=lares-workflow-store- must list nothing; remove anything it lists with docker rm --force <name>" >&2
  if [ -n "$SCRATCH" ] && [ -d "$SCRATCH" ]; then
    echo "restore:   - remove the private scratch folder, which holds decrypted backup files: rm -rf $SCRATCH" >&2
  fi
  echo "restore:   - remove this run's record and its claim: rm -rf $RESTORE_WORK $RESTORE_WORK_ROOT/restore-active.lock" >&2
  # The Vault lock is kept too when a client's cleanup is uncertain (a Vault client may still run).
  # The keeper, the only other writer, stays stopped, so once the docker check lists nothing the
  # lock is this run's alone. The mark it holds proves that.
  local entry lock_path lock_mark
  while IFS= read -r entry; do
    [ -n "$entry" ] || continue
    lock_path="${entry%%$'\t'*}"; lock_mark="${entry#*$'\t'}"
    echo "restore:   - once the docker check lists nothing, remove the Vault lock this run left: rm -f $lock_path (it holds this run's mark $lock_mark; if it holds anything else, something else is writing to the Vault: leave it and find out what)" >&2
  done <<< "${VAULT_STORAGE_LOCKS:-}"
  echo "restore: Then run the same restore again${RUN_AGAIN_TAIL}. Nothing else needs undoing: the services stay stopped, only agent stores were replaced, and the next run restores them from the backup again." >&2
}

cleanup() {
  local rc=$? cleanup_text='' restore_client_uncertain=0
  trap - EXIT INT TERM
  if ! engine_restore_client_cleanup; then
    RESTORE_CLEANUP_FAILURES+=(restore-client-identity-or-cleanup-uncertain)
    restore_client_uncertain=1
  fi
  if ! engine_restore_client_intents_clear; then
    RESTORE_CLEANUP_FAILURES+=(restore-client-identity-or-cleanup-uncertain)
    restore_client_uncertain=1
  fi
  if [ "$restore_client_uncertain" = 0 ]; then
    vault_storage_unlock || RESTORE_CLEANUP_FAILURES+=(vault-unlock)
  fi
  # The record of agent stores this run restored for upgrade lives only as long as this run.
  if [ -n "$RESTORE_WORK" ]; then
    rm -f -- "$RESTORE_WORK/workflow-upgrade-stores" || RESTORE_CLEANUP_FAILURES+=(upgrade-record-removal)
  fi
  if [ -n "$VAULT_SNAPSHOT_DB" ]; then
    if [ "$restore_client_uncertain" = 1 ]; then
      RESTORE_TEMP_DB_DROP_UNCERTAIN=1
      RESTORE_CLEANUP_FAILURES+=(temporary-database-identity-or-drop-uncertain)
    elif [ "$RESTORE_TEMP_DB_DROP_CONFIRMED" = 1 ] || [ "$RESTORE_TEMP_DB_DROP_UNCERTAIN" = 1 ]; then
      RESTORE_CLEANUP_FAILURES+=(temporary-database-identity-or-drop-uncertain)
    elif [ "$VAULT_SNAPSHOT_DB_STATE" = owned ] && [ -n "$VAULT_SNAPSHOT_DB_OID" ]; then
      drop_snapshot_database_if_owned || RESTORE_CLEANUP_FAILURES+=(temporary-database-identity-or-drop-uncertain)
    else
      # A failed or interrupted create has no recorded server identity. Never infer ownership
      # from a database name and never drop a database whose creation was not confirmed.
      RESTORE_CLEANUP_FAILURES+=(temporary-database-creation-uncertain)
    fi
  fi
  [ "$RESTORE_DB_INTENT_CLEAR_UNCERTAIN" = 0 ] || RESTORE_CLEANUP_FAILURES+=(temporary-database-intent-clear-uncertain)
  [ "${#RESTORE_CLEANUP_FAILURES[@]}" -eq 0 ] || PRESERVE_SCRATCH=1
  if [ "${#RESTORE_CLEANUP_FAILURES[@]}" -gt 0 ]; then
    cleanup_text=$(IFS=,; printf '%s' "${RESTORE_CLEANUP_FAILURES[*]}")
    write_restore_intent cleanup-required "$cleanup_text" || echo 'restore: cleanup state could not be durably updated; work evidence remains in place' >&2
    echo "restore: cleanup is uncertain (${cleanup_text}); durable run evidence retained at $RESTORE_WORK" >&2
    rerun_blocked_advice
    [ "$rc" -ne 0 ] || rc=$EX_TEMPFAIL
  else
    if ! write_restore_intent cleanup-ready ''; then
      RESTORE_CLEANUP_FAILURES+=(completion-eligibility-not-durable)
      PRESERVE_SCRATCH=1
    fi
    if [ "${#RESTORE_CLEANUP_FAILURES[@]}" -eq 0 ] && [ -n "$SCRATCH" ] && [ -d "$SCRATCH" ]; then
      if remove_scratch; then SCRATCH=""; else RESTORE_CLEANUP_FAILURES+=(scratch-retained); fi
    fi
    if [ "${#RESTORE_CLEANUP_FAILURES[@]}" -gt 0 ]; then
      cleanup_text=$(IFS=,; printf '%s' "${RESTORE_CLEANUP_FAILURES[*]}")
      write_restore_intent cleanup-required "$cleanup_text" || echo 'restore: cleanup state could not be durably updated; remaining evidence is retained' >&2
      echo "restore: cleanup is uncertain (${cleanup_text}); remaining durable evidence retained at $RESTORE_WORK" >&2
      rerun_blocked_advice
      [ "$rc" -ne 0 ] || rc=$EX_TEMPFAIL
    elif remove_restore_work_record; then
      release_restore_claim || {
        echo 'restore: completed run record was removed but its active claim remains; manual review is required' >&2
        [ "$rc" -ne 0 ] || rc=$EX_TEMPFAIL
      }
    else
      echo "restore: scratch cleanup finished, but its owned run record could not be removed; evidence retained at $RESTORE_WORK" >&2
      [ "$rc" -ne 0 ] || rc=$EX_TEMPFAIL
    fi
  fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
write_restore_intent active '' || die 'could not durably record the restore work state' "$EX_REFUSED"

# --- 1. this must be a finished current-layout install ----------------------------------------
{ [ -f "$COMPOSE_FILE" ] && [ -d "$ETC_LARES" ]; } || die "this is not a finished Lares installation: /opt/lares/compose.yaml or /etc/lares is missing. Run install.sh first. Nothing was changed." "$EX_REFUSED"
[ -f "$INSTALL_ENV" ] || die "/etc/lares/installation.env is missing: copy it from the decrypted bundle (docs/install.md, \"Restoring onto a new server\"), then run install.sh. Nothing was changed." "$EX_REFUSED"
{ [ -f "$KEEPER_COMPOSE" ] && [ -f "$KEEPER_ENV" ] && [ -f "$KEEPER_JSON" ]; } || die "the keeper is not installed here (/opt/lares/compose.lares-keeper.yaml, /etc/lares/keeper.env or keeper.json is missing). Run install.sh first; it sets the keeper up. Nothing was changed." "$EX_REFUSED"
[ -f "$ENV_FILE" ] || die "/etc/lares/backup.env is missing, and it names the backup repository to restore from. Copy it from the decrypted bundle (with /etc/lares/restic-password). Nothing was changed." "$EX_REFUSED"

missing=""
ENGINE_TOOLS="restic docker pnpm python3"
[ "$ENGINE_MODE" = image ] && ENGINE_TOOLS="restic docker python3"
for tool in $ENGINE_TOOLS; do
  command -v "$tool" >/dev/null 2>&1 || missing="$missing $tool"
done
if [ -n "$missing" ]; then
  msg="these tools are missing:$missing."
  case "$missing" in *restic*) msg="$msg Install restic with: apt-get install -y restic." ;; esac
  die "$msg Nothing was changed." "$EX_REFUSED"
fi
if [ "$ENGINE_MODE" = image ]; then
  engine_resolve_image "" || die "the engine image is not known: there is no digest in LARES_ENGINE_IMAGE or in $BOX_DIR/engine-image. Nothing was changed." "$EX_REFUSED"
  if ! docker image inspect "$ENGINE_IMAGE" >/dev/null 2>&1 && ! docker pull "$ENGINE_IMAGE" >/dev/null; then
    die "could not download the engine image $ENGINE_IMAGE. Nothing was changed." "$EX_REFUSED"
  fi
fi

# --- 2. the backup settings (repository, password file) -----------------------------------------
# shellcheck source=/dev/null
source "$ENV_FILE"
[ -n "${RESTIC_PASSWORD_FILE:-}" ] || die "/etc/lares/backup.env names no RESTIC_PASSWORD_FILE, so the repository cannot be opened. Nothing was changed." "$EX_REFUSED"
if [ ! -f "$RESTIC_PASSWORD_FILE" ] && [ -f "$(P "$RESTIC_PASSWORD_FILE")" ]; then
  RESTIC_PASSWORD_FILE=$(P "$RESTIC_PASSWORD_FILE")
fi
[ -s "$RESTIC_PASSWORD_FILE" ] || die "the repository password file ($RESTIC_PASSWORD_FILE) is missing or empty: copy /etc/lares/restic-password from the decrypted bundle. Nothing was changed." "$EX_REFUSED"
export RESTIC_PASSWORD_FILE
if [ -n "${AWS_ACCESS_KEY_ID:-}" ]; then export AWS_ACCESS_KEY_ID; fi
if [ -n "${AWS_SECRET_ACCESS_KEY:-}" ]; then export AWS_SECRET_ACCESS_KEY; fi
if [ -n "${RESTIC_REPOSITORY:-}" ]; then
  RESTIC=(restic -r "$RESTIC_REPOSITORY")
elif [ -n "${RESTIC_REPO_PATH:-}" ]; then
  RCLONE_PROGRAM="ssh -p ${STORAGEBOX_PORT:-23} -i ${STORAGEBOX_SSH_KEY:-} ${STORAGEBOX_USER:-}@${STORAGEBOX_HOST:-}"
  RESTIC=(restic -o rclone.program="${RCLONE_PROGRAM}" -r "rclone:${RESTIC_REPO_PATH}")
else
  die "/etc/lares/backup.env names no RESTIC_REPOSITORY, so I do not know where the backups are. Nothing was changed." "$EX_REFUSED"
fi

# Restores retain the archived object owners and grants. A short-lived database client
# authenticates with the explicit offline operator credential kept outside online mounts.
DB_USER=lares_operator
DB_NAME="${PGDATABASE:-lares_state}"
OPERATOR_PASSWORD_FILE="${LARES_OPERATOR_PASSWORD_FILE:-$(P /etc/lares/operator/database-password)}"
export LARES_OPERATOR_PASSWORD_FILE="$OPERATOR_PASSWORD_FILE"
REQUIRED_PATH="${BACKUP_REQUIRED_PATH:-/var/backups/pg}"
# Same scratch settings as the monthly restore rehearsal, so one setting serves both.
SCRATCH_ROOT="${RESTORE_SCRATCH_ROOT:-${DRILL_SCRATCH_ROOT:-/var/tmp}}"
MIN_FREE_MB="${DRILL_MIN_FREE_MB:-5120}"

dc() { docker compose -f "$COMPOSE_FILE" "$@"; }
db_run() { operator_db_run -f "$COMPOSE_FILE" -- "$@"; }
snapshot_database_oid() { # emit one numeric PostgreSQL catalog OID, empty when absent
  local database="$1" result
  result=$(db_run psql -U "$DB_USER" -d postgres -Atc \
    "SELECT oid FROM pg_database WHERE datname = '$database'" </dev/null 2>/dev/null) || return 1
  result="${result%$'\r'}"
  [ -z "$result" ] || [[ "$result" =~ ^[1-9][0-9]*$ ]] || return 1
  printf '%s' "$result"
}
drop_snapshot_database_if_owned() {
  local observed
  [ -n "$VAULT_SNAPSHOT_DB" ] || return 0
  if [ "$RESTORE_TEMP_DB_DROP_UNCERTAIN" = 1 ] || [ "$RESTORE_TEMP_DB_DROP_CONFIRMED" = 1 ] ||
      [ "$VAULT_SNAPSHOT_DB_STATE" != owned ] || [ -z "$VAULT_SNAPSHOT_DB_OID" ]; then
    RESTORE_TEMP_DB_DROP_UNCERTAIN=1
    return 1
  fi
  if ! restore_database_intent_is_owned; then
    RESTORE_TEMP_DB_DROP_UNCERTAIN=1
    return 1
  fi
  observed=$(snapshot_database_oid "$VAULT_SNAPSHOT_DB") || { RESTORE_TEMP_DB_DROP_UNCERTAIN=1; return 1; }
  if [ -z "$observed" ] || [ "$observed" != "$VAULT_SNAPSHOT_DB_OID" ]; then
    RESTORE_TEMP_DB_DROP_UNCERTAIN=1
    return 1
  fi
  if ! db_run dropdb -U "$DB_USER" --if-exists "$VAULT_SNAPSHOT_DB" </dev/null >/dev/null 2>&1; then
    RESTORE_TEMP_DB_DROP_UNCERTAIN=1
    return 1
  fi
  observed=$(snapshot_database_oid "$VAULT_SNAPSHOT_DB") || { RESTORE_TEMP_DB_DROP_UNCERTAIN=1; return 1; }
  if [ -n "$observed" ]; then RESTORE_TEMP_DB_DROP_UNCERTAIN=1; return 1; fi
  RESTORE_TEMP_DB_DROP_CONFIRMED=1
  VAULT_SNAPSHOT_DB_STATE=drop-confirmed
  if ! write_restore_intent active ''; then
    RESTORE_DB_INTENT_CLEAR_UNCERTAIN=1
    return 1
  fi
  if ! write_restore_intent active '' 1; then
    RESTORE_DB_INTENT_CLEAR_UNCERTAIN=1
    return 1
  fi
  VAULT_SNAPSHOT_DB=""
  VAULT_SNAPSHOT_DB_STATE=none
  VAULT_SNAPSHOT_DB_OID=""
  RESTORE_TEMP_DB_DROP_CONFIRMED=0
  return 0
}

[ -f "$OPERATOR_PASSWORD_FILE" ] && [ ! -L "$OPERATOR_PASSWORD_FILE" ] \
  && [ "$(stat -c '%u:%a' "$OPERATOR_PASSWORD_FILE" 2>/dev/null || true)" = 0:600 ] \
  || die "the explicit offline operator credential is missing or unsafe. Nothing was changed." "$EX_REFUSED"

# The engine roles are created at install time even when prepared financial custody is not
# configured. Check both role password files before any restore side effect; the financial role
# password stays in the protected install secret store and is not a Keeper config binding.
ENGINE_APP_PASSWORD_FILE=$(python3 - "$KEEPER_JSON" <<'PYAPP'
import json, sys
try:
    config=json.load(open(sys.argv[1]))
    db=config['db']
    if not isinstance(db,dict) or set(db)!={'host','port','database','user','passwordFile'} or db['user']!='lares_app':
        raise ValueError()
    if not isinstance(db['passwordFile'],str) or not db['passwordFile'].startswith('/'):
        raise ValueError()
    print(db['passwordFile'])
except Exception:
    raise SystemExit(1)
PYAPP
) || die 'Keeper configuration has no explicit application database credential.' "$EX_REFUSED"
ENGINE_FINANCIAL_PASSWORD_FILE="$(P /etc/lares/secrets/financial-database-password)"
ENGINE_OUTSIDE_CUSTODY_PASSWORD_FILE="$(P /etc/lares/secrets/outside-custody-database-password)"
for credential_file in "$ENGINE_APP_PASSWORD_FILE" "$ENGINE_FINANCIAL_PASSWORD_FILE" "$ENGINE_OUTSIDE_CUSTODY_PASSWORD_FILE"; do
  [ -f "$credential_file" ] && [ ! -L "$credential_file" ] \
    && [ -s "$credential_file" ] \
    && [ "$(stat -c '%u:%g:%a' "$credential_file" 2>/dev/null || true)" = 0:10001:440 ] \
    || die 'An engine role credential file is missing or unsafe. Nothing was changed.' "$EX_REFUSED"
done

# --- 3. the domain this server was installed with must match the restored one ---------------------
read_env_value() { # read_env_value <NAME> <file>: the value, unquoted
  local raw
  raw=$(sed -n "s/^${1}=//p" "$2" 2>/dev/null | head -1) || raw=""
  raw="${raw#\'}"; raw="${raw%\'}"; raw="${raw#\"}"; raw="${raw%\"}"
  printf '%s' "$raw"
}
RESTORED_DOMAIN=$(read_env_value LARES_DOMAIN "$INSTALL_ENV")
[ -n "$RESTORED_DOMAIN" ] || die "/etc/lares/installation.env holds no LARES_DOMAIN. Copy the real file from the decrypted bundle. Nothing was changed." "$EX_REFUSED"
# install.sh wrote the address it was installed with into the stack file it rendered.
INSTALLED_DOMAIN=$(sed -n 's/^ *LARES_DOMAIN: *//p' "$COMPOSE_FILE" | head -1 | tr -d "\"' \r")
if [ -n "$INSTALLED_DOMAIN" ] && [ "$INSTALLED_DOMAIN" != "$RESTORED_DOMAIN" ]; then
  die "this server was installed for the address '$INSTALLED_DOMAIN', but the restored installation.env says '$RESTORED_DOMAIN'. Restoring onto a different address is not supported yet. Put the restored installation.env in place, run install.sh again, then restore. Nothing was changed." "$EX_REFUSED"
fi

# --- 4. the target must be fresh ------------------------------------------------------------------
db_run pg_isready -U "$DB_USER" >/dev/null 2>&1 </dev/null \
  || die "the database container is not answering. Start it (docker compose -f /opt/lares/compose.yaml up -d db) or finish install.sh first. Nothing was changed." "$EX_REFUSED"

COUNTS=$(db_run psql -U "$DB_USER" -d "$DB_NAME" -tAc \
  "SELECT (SELECT count(*) FROM agent_definitions) || ' ' || (SELECT count(*) FROM agent_conversations) || ' ' || (SELECT count(*) FROM conversation_entries)" \
  </dev/null 2>/dev/null | tr -d '\r') || COUNTS=""
printf '%s' "$COUNTS" | grep -Eq '^[0-9]+ [0-9]+ [0-9]+$' \
  || die "I could not read how much this server already holds (the agent and conversation tables). Finish install.sh first; it creates them. Nothing was changed." "$EX_REFUSED"
read -r N_DEFS N_CONVS N_ENTRIES <<EOF
$COUNTS
EOF
[ "$N_DEFS" = 0 ] || die "this server already has $N_DEFS agent definition(s). A restore only goes onto a server that has none, because it replaces every database. Rebuild a clean server, run install.sh, then restore. Nothing was changed." "$EX_REFUSED"
{ [ "$N_CONVS" = 0 ] && [ "$N_ENTRIES" = 0 ]; } || die "this server already holds conversations ($N_CONVS conversation(s), $N_ENTRIES message(s)). A restore would erase them. Rebuild a clean server, run install.sh, then restore. Nothing was changed." "$EX_REFUSED"

if [ -d "$SRV_LARES/agents" ] && [ -n "$(ls -A "$SRV_LARES/agents" 2>/dev/null)" ]; then
  die "$SRV_LARES/agents is not empty, so agents already exist on this server. A restore only goes onto a fresh install. Nothing was changed." "$EX_REFUSED"
fi

PROJECT=$(sed -n 's/.*"project" *: *"\([^"]*\)".*/\1/p' "$KEEPER_JSON" | head -1)
[ -n "$PROJECT" ] || PROJECT=lares
if [ -f "$AGENTS_COMPOSE" ]; then
  RUNNING=$(docker compose --project-name "$PROJECT" --project-directory "$SRV_LARES" -f "$AGENTS_COMPOSE" ps -q </dev/null 2>/dev/null) \
    || die "I could not ask Docker which agents are running here. A restore needs none running. Nothing was changed." "$EX_REFUSED"
  [ -z "$RUNNING" ] || die "an agent container is running on this server. A restore only goes onto a fresh install with no agents. Nothing was changed." "$EX_REFUSED"
fi

# A fresh install may already own two initialized empty Vault repositories. Refuse
# meaningful content; preserve the verified bootstrap in staging until the restore verifies.
if [ -r "$HERE/vault-storage.sh" ]; then
  . "$HERE/vault-storage.sh"
  vault_storage_load "${PREFIX%/}" || die 'target Vault storage is incomplete; finish or reconcile its pending plan before restore preparation' "$EX_REFUSED"
  VAULT_TARGET_PRESENT="$VAULT_STORAGE_PRESENT"
  if [ "$VAULT_TARGET_PRESENT" = 1 ];then vault_storage_verify "${PREFIX%/}" "$DB_NAME" verify-files >/dev/null || die 'target Vault repository identity did not verify' "$EX_REFUSED"; vault_storage_lock || die 'target Vault repositories are busy' "$EX_REFUSED";fi
  vault_storage_verify "${PREFIX%/}" "$DB_NAME" verify-empty >/dev/null || die 'restore preparation requires untouched empty target Vault stores with matching database identity; export existing notes first' "$EX_REFUSED"
fi

# --- 5. room for the scratch copy -----------------------------------------------------------------------
if [ ! -d "$SCRATCH_ROOT" ] || [ ! -w "$SCRATCH_ROOT" ]; then
  die "the scratch folder $SCRATCH_ROOT does not exist or cannot be written. Set RESTORE_SCRATCH_ROOT (or DRILL_SCRATCH_ROOT) to a disk-backed folder with room for the whole snapshot. Nothing was changed." "$EX_REFUSED"
fi
AVAIL_KB=$(df -Pk "$SCRATCH_ROOT" | awk 'NR==2 {print $4}')
case "$AVAIL_KB" in
  ''|*[!0-9]*) die "I could not read the free space on $SCRATCH_ROOT. An unreadable check counts as failing. Nothing was changed." "$EX_REFUSED" ;;
esac
AVAIL_MB=$(( AVAIL_KB / 1024 ))
[ "$AVAIL_MB" -ge "$MIN_FREE_MB" ] || die "only ${AVAIL_MB}MB is free on $SCRATCH_ROOT and I need at least ${MIN_FREE_MB}MB (DRILL_MIN_FREE_MB). Free some space, or point RESTORE_SCRATCH_ROOT at a bigger disk. Nothing was changed." "$EX_REFUSED"

# --- 6. read the snapshot into a private scratch folder ------------------------------------------
SCRATCH=$(mktemp -d "$SCRATCH_ROOT/restore-snapshot.XXXXXX")
chmod 0700 "$SCRATCH"
write_restore_intent active '' || die 'could not durably record the private restore scratch path' "$EX_REFUSED"
# "latest" is looked up once, here, and this run reads exactly that snapshot. Every message names
# it by its id, so running the restore again reads the same backup even if a newer snapshot (say a
# nightly backup on a server whose timer was switched on early) has been written in the meantime.
if [ "$SNAPSHOT" = latest ]; then
  RESOLVED_SNAPSHOT=$("${RESTIC[@]}" snapshots --json --tag nightly </dev/null | python3 -c '
import datetime, json, re, sys
def moment(snapshot):
    value = re.sub(r"(\.\d{6})\d+", r"\1", snapshot["time"]).replace("Z", "+00:00")
    return datetime.datetime.fromisoformat(value)
try:
    snapshots = json.load(sys.stdin)
    if not isinstance(snapshots, list) or not snapshots:
        raise ValueError()
    newest = max(snapshots, key=moment)
    full, short = newest["id"], newest.get("short_id") or newest["id"][:8]
    if not re.fullmatch(r"[0-9a-f]{64}", full) or not re.fullmatch(r"[0-9a-f]{8,64}", short) or not full.startswith(short):
        raise ValueError()
    print(full, short)
except Exception:
    raise SystemExit(1)
') || die "restic could not list the nightly snapshots in the backup repository, so I do not know which one is the newest (its message, if any, is above). Check the network and the repository password, or name a snapshot id instead of latest. Nothing on this server was changed." "$EX_REFUSED"
  read -r SNAPSHOT_ID SNAPSHOT_SHOWN <<EOF
$RESOLVED_SNAPSHOT
EOF
  RUN_AGAIN_TAIL=", with --snapshot $SNAPSHOT_SHOWN in place of latest, so that it reads this same snapshot even if a newer one has been written since"
  say "the newest nightly snapshot is $SNAPSHOT_SHOWN; this run restores exactly that one."
fi
say "reading snapshot $SNAPSHOT_SHOWN from the backup repository into a private scratch folder (removed when this ends). This can take a while."
if ! "${RESTIC[@]}" restore "$SNAPSHOT_ID" --target "$SCRATCH" \
     --include "$REQUIRED_PATH" --include /srv/lares/agents --include /srv/lares/retired \
     --include /srv/lares/installation --include /srv/taste --include /srv/vault --include /var/lib/lares-vault-git </dev/null; then
  die "restic could not restore snapshot '$SNAPSHOT_SHOWN' (its message is above). Check the snapshot id, the network and the repository password. Nothing on this server was changed." "$EX_REFUSED"
fi

# --- 7. the snapshot must hold what a restore needs -----------------------------------------------
DUMP_DIR="$SCRATCH$REQUIRED_PATH"
[ -f "$DUMP_DIR/$DB_NAME.dump" ] || die "the snapshot has no $DB_NAME.dump, so it does not hold the main database. Choose another snapshot. Nothing was changed." "$EX_REFUSED"

DUMPS=()
for f in "$DUMP_DIR"/*.dump; do
  [ -e "$f" ] || continue
  name=$(basename "$f" .dump)
  # These names go into database commands: only plain lower-case names pass.
  printf '%s' "$name" | grep -Eq '^[a-z0-9_]+$' || die "the snapshot holds a database dump with the unsafe name '$name'. Names may only use a-z, 0-9 and _. Refusing the whole snapshot. Nothing was changed." "$EX_REFUSED"
  DUMPS+=("$name")
done
[ "${#DUMPS[@]}" -gt 0 ] || die "the snapshot holds no database dumps. Nothing was changed." "$EX_REFUSED"
[ -d "$SCRATCH/srv/lares/agents" ] || die "the snapshot has no agents folder (/srv/lares/agents), so it is not a complete backup. Choose another snapshot. Nothing was changed." "$EX_REFUSED"

# The snapshot's migration record, read straight out of the dump without touching any database
# (pg_restore with -f - and no -d never connects). A snapshot written by a NEWER release than
# this checkout cannot be understood by this checkout.
LEDGER=$(db_run pg_restore --data-only --table=schema_migrations -f - < "$DUMP_DIR/$DB_NAME.dump" 2>/dev/null \
  | tr -d '\r' | awk -F'\t' '
      /^COPY .*schema_migrations \(/ {
        cols = $0; sub(/^[^(]*\(/, "", cols); sub(/\).*$/, "", cols)
        n = split(cols, c, /, */); col = 0
        for (i = 1; i <= n; i++) if (c[i] == "filename") col = i
        incopy = (col > 0); next }
      incopy && /^\\\.$/ { incopy = 0; next }
      incopy { print $col }') || LEDGER=""
[ -n "$LEDGER" ] || die "I could not read the migration record out of $DB_NAME.dump, so I cannot tell which release wrote this snapshot. Nothing was changed." "$EX_REFUSED"
SNAP_NEWEST=$(printf '%s\n' "$LEDGER" | LC_ALL=C sort | tail -1)
OWN_NEWEST=$(for f in "$BOX_DIR"/sql/[0-9]*.sql; do [ -e "$f" ] && basename "$f"; done | LC_ALL=C sort | tail -1) || OWN_NEWEST=""
[ -n "$OWN_NEWEST" ] || die "I found no migration files in $BOX_DIR/sql, so I cannot compare releases. Nothing was changed." "$EX_REFUSED"
if [ "$(printf '%s\n%s\n' "$SNAP_NEWEST" "$OWN_NEWEST" | LC_ALL=C sort | tail -1)" != "$OWN_NEWEST" ]; then
  die "the snapshot comes from a newer release (its newest database change is $SNAP_NEWEST; this checkout only knows up to $OWN_NEWEST). Check out the same or a newer release, run install.sh with it, then restore. Nothing was changed." "$EX_REFUSED"
fi

# Each agent store's layout, read straight out of its dump like the record above (pg_restore
# with -f - or -l never connects): exactly this release's (restored as it is), exactly what the
# previous release left (restored, then upgraded by the same steps `lares update` runs), or
# anything else, which is refused here, before anything has been dropped.
read_workflow_password_file() {
  python3 - "$KEEPER_JSON" <<'PYWORKFLOW'
import json, sys
try:
    cfg=json.load(open(sys.argv[1]))
    value=cfg['lifecycle']['runtime']['workflowPasswordFile']
    if not isinstance(value,str) or not value.startswith('/'):
        raise ValueError()
    print(value)
except Exception:
    raise SystemExit(1)
PYWORKFLOW
}
store_refused() { # store_refused <database> <what was found>
  die "the agent store $1 in this snapshot cannot be restored by this release: $2. This release restores an agent store written by this release, or by the release before it (it upgrades those after restoring them). If a newer release wrote this backup, install that release or a newer one with install.sh, then restore. Otherwise restore with the release that wrote it, then update with lares update. Nothing has been changed." "$EX_REFUSED"
}
WORKFLOW_OLD_STORES=()
# This release's full list of store schema steps is engine code. A checkout has it under lib/; an
# installed server has only ops/ and sql/ of the box (ops/unpack-engine.sh), so it is read out of
# the engine image, whose keeper checks every store against this same file. Only `cat` runs, with
# no network, nothing mounted and none of this server's environment, for at most a minute (a
# Docker that does not answer must not hold restore here). A failed read refuses, changing nothing,
# with Docker's last line of error as the reason: it can only be about the image or Docker, since
# nothing of this server's settings reaches that command. An empty or cut-off copy is refused by
# the parser below.
WORKFLOW_STEPS_LIB="$BOX_DIR/lib/workflow-database-privileges.ts"
WORKFLOW_STEPS_READ=0
WORKFLOW_STEPS_SECONDS=60
read_workflow_steps_list() {
  [ "$WORKFLOW_STEPS_READ" = 0 ] || return 0
  WORKFLOW_STEPS_READ=1
  [ "$ENGINE_MODE" = image ] || return 0
  WORKFLOW_STEPS_LIB="$SCRATCH/.workflow-database-privileges.ts"
  local err="$SCRATCH/.workflow-steps-read.err" code=0 why
  command -v timeout >/dev/null 2>&1 \
    || die "this release's own list of agent store schema steps could not be read out of the engine image: this server has no timeout command to bound that read (it comes with coreutils). Nothing has been changed." "$EX_REFUSED"
  timeout --kill-after=5 "$WORKFLOW_STEPS_SECONDS" docker run --rm --network none --read-only --cap-drop ALL \
    --security-opt no-new-privileges --entrypoint cat "$ENGINE_IMAGE" /app/services/box/lib/workflow-database-privileges.ts \
    </dev/null > "$WORKFLOW_STEPS_LIB" 2> "$err" || code=$?
  [ "$code" -eq 0 ] && return 0
  if [ "$code" -eq 124 ] || [ "$code" -eq 137 ]; then
    why="Docker did not answer within $WORKFLOW_STEPS_SECONDS seconds"
  else
    why=$(tr -d '\r' < "$err" 2>/dev/null | sed '/^[[:space:]]*$/d' | tail -1 | tr -cd '[:print:]' | cut -c1-300)
    [ -n "$why" ] || why="docker run ended with exit code $code"
  fi
  die "this release's own list of agent store schema steps could not be read out of the engine image $ENGINE_IMAGE ($why). Nothing has been changed." "$EX_REFUSED"
}
for db in "${DUMPS[@]}"; do
  # Other lares_ names are refused later, as before, by the same rules restore_database keeps.
  [[ "$db" =~ ^lares_[a-f0-9]{32}$ ]] || continue
  read_workflow_steps_list
  layout_toc="$SCRATCH/.workflow-layout-$db.toc"; layout_data="$SCRATCH/.workflow-layout-$db.data"
  db_run pg_restore -l < "$DUMP_DIR/$db.dump" > "$layout_toc" 2>/dev/null \
    || store_refused "$db" "its contents could not be read out of the backup file"
  db_run pg_restore --data-only -n workflow_drizzle -n graphile_worker -t workflow_migrations -t migrations -f - \
    < "$DUMP_DIR/$db.dump" > "$layout_data" 2>/dev/null \
    || store_refused "$db" "its record of schema steps could not be read out of the backup file"
  layout_code=0
  layout=$(python3 "$HERE/workflow-backup-layout.py" "$WORKFLOW_STEPS_LIB" "$HERE/workflow-store-migrate.mjs" \
    "$layout_toc" "$layout_data" 2> "$SCRATCH/.workflow-layout.err") || layout_code=$?
  [ "$layout_code" -ne 1 ] || die "this release's own list of agent store schema steps could not be read ($(workflow_reason_from "$SCRATCH/.workflow-layout.err")). Nothing has been changed." "$EX_REFUSED"
  [ "$layout_code" -eq 0 ] || store_refused "$db" "$(workflow_reason_from "$SCRATCH/.workflow-layout.err")"
  case "$layout" in
    current) ;;
    old) WORKFLOW_OLD_STORES+=("$db") ;;
    *) store_refused "$db" "its layout could not be read" ;;
  esac
done
ROLE_IMAGE=""
WORKFLOW_PROVISIONER_PASSWORD_FILE="$ETC_LARES/secrets/workflow-provisioner-password"
if [ "${#WORKFLOW_OLD_STORES[@]}" -gt 0 ]; then
  # Upgrading needs the creative role image of the release installed here (the release file the
  # installer was given), the provisioner login and the agents' login. All checked now.
  INSTALLED_RELEASE="$OPT_LARES/current/release.json"
  ROLE_IMAGE=$(python3 - "$INSTALLED_RELEASE" <<'PYIMAGE'
import json,re,sys
try:
 value=json.load(open(sys.argv[1]))['images']['creative']
except (OSError,ValueError,KeyError,TypeError):raise SystemExit(1)
if not isinstance(value,str) or not re.fullmatch(r'[a-z0-9][a-z0-9./_-]*@sha256:[a-f0-9]{64}',value):raise SystemExit(1)
print(value)
PYIMAGE
  ) || die "the snapshot holds ${#WORKFLOW_OLD_STORES[@]} agent store(s) from the release before this one, which this restore upgrades, but the installed release file ($INSTALLED_RELEASE) names no creative role image by digest to upgrade them with. Run install.sh with this release first. Nothing has been changed." "$EX_REFUSED"
  if ! docker image inspect "$ROLE_IMAGE" >/dev/null 2>&1 && ! docker pull "$ROLE_IMAGE" >/dev/null; then
    die "could not download the role image $ROLE_IMAGE, which upgrades the agent stores from the release before this one. Nothing has been changed." "$EX_REFUSED"
  fi
  [ -f "$WORKFLOW_PROVISIONER_PASSWORD_FILE" ] && [ ! -L "$WORKFLOW_PROVISIONER_PASSWORD_FILE" ] && [ -s "$WORKFLOW_PROVISIONER_PASSWORD_FILE" ] \
    || die "the workflow provisioner credential ($WORKFLOW_PROVISIONER_PASSWORD_FILE), which upgrades the agent stores from the release before this one, is missing or unsafe. Run install.sh first. Nothing has been changed." "$EX_REFUSED"
  WORKFLOW_PASSWORD_FILE=$(read_workflow_password_file) && [ -r "$WORKFLOW_PASSWORD_FILE" ] && [ ! -L "$WORKFLOW_PASSWORD_FILE" ] \
    || die "the agents' workflow credential named in keeper.json is missing or unsafe, so upgraded agent stores could not be given their permissions. Nothing has been changed." "$EX_REFUSED"
fi

# A restored store already in this release's format is still checked, and given this release's
# permissions when a backup from an older release left it with fewer. That needs the agents' login
# file; it is read here without refusing, because most restores never need it to repair anything. A
# store that fails its check with no usable credential stops the restore (fail closed) before the
# main database is replaced, the same way the final check would.
if [ "${#WORKFLOW_OLD_STORES[@]}" -eq 0 ]; then
  WORKFLOW_PASSWORD_FILE=$(read_workflow_password_file 2>/dev/null) || WORKFLOW_PASSWORD_FILE=""
fi

# The agents' token folder must have arrived with the secrets, or every door and outside tool
# would have to be reconnected by hand.
AGENT_NAMES=()
for d in "$SCRATCH/srv/lares/agents"/*/; do
  [ -d "$d" ] || continue
  AGENT_NAMES+=("$(basename "$d")")
done
if [ "${#AGENT_NAMES[@]}" -gt 0 ] && { [ ! -d "$SECRETS_DIR" ] || [ -z "$(ls -A "$SECRETS_DIR" 2>/dev/null)" ]; }; then
  die "the snapshot holds ${#AGENT_NAMES[@]} agent(s) but $SECRETS_DIR (the agents' token folder) is empty here. Copy srv/lares/secrets/ from the decrypted bundle first (docs/install.md, \"Restoring onto a new server\"). Nothing was changed." "$EX_REFUSED"
fi
[ -r "$ETC_LARES/secrets/database-password" ] || die "$ETC_LARES/secrets/database-password is missing, so the migration step could not sign in. Copy etc/lares/secrets/ from the decrypted bundle and run install.sh. Nothing was changed." "$EX_REFUSED"

# Validate complete incoming files first. The owner/area comparison uses the actual
# restored snapshot database, never current grants or a guessed COPY-text parser.
VAULT_INCOMING_PRESENT=0
if [ -r "$HERE/vault-storage.sh" ];then
  vault_storage_load "$SCRATCH" || die 'snapshot Vault inventory or either storage root is missing or conflicting' "$EX_REFUSED"
  VAULT_INCOMING_PRESENT="$VAULT_STORAGE_PRESENT"
  vault_storage_verify "$SCRATCH" "$DB_NAME" verify-files >/dev/null || die 'snapshot Vault Git integrity or local origin pairing failed' "$EX_REFUSED"
  if [ "$VAULT_INCOMING_PRESENT" = 1 ] || [ -r "$OPT_LARES/vault-recovery-engine-image" ];then
    db_token=$(python3 -c 'import secrets; print(secrets.token_hex(16))') || die 'cannot create a unique private snapshot verification identity' "$EX_REFUSED"
    VAULT_SNAPSHOT_DB="drill_vault_restore_$db_token"
    prior_oid=$(snapshot_database_oid "$VAULT_SNAPSHOT_DB") || die 'cannot verify that the private snapshot verification name is unused' "$EX_REFUSED"
    [ -z "$prior_oid" ] || die 'the private snapshot verification name already exists; refusing to use it' "$EX_REFUSED"
    VAULT_SNAPSHOT_DB_STATE=creating
    write_restore_intent active '' || die 'could not durably record the pending snapshot verification database' "$EX_REFUSED"
    db_run createdb -U "$DB_USER" -O lares_operator "$VAULT_SNAPSHOT_DB" </dev/null || die 'cannot create the private snapshot verification database' "$EX_REFUSED"
    VAULT_SNAPSHOT_DB_OID=$(snapshot_database_oid "$VAULT_SNAPSHOT_DB") || die 'snapshot verification database identity could not be read' "$EX_REFUSED"
    [[ "$VAULT_SNAPSHOT_DB_OID" =~ ^[0-9]+$ ]] || die 'snapshot verification database identity could not be confirmed' "$EX_REFUSED"
    VAULT_SNAPSHOT_DB_STATE=owned
    if ! write_restore_intent active ''; then
      VAULT_SNAPSHOT_DB_STATE=creating
      VAULT_SNAPSHOT_DB_OID=""
      die 'snapshot verification database ownership could not be durably recorded; it was retained for inspection' "$EX_REFUSED"
    fi
    db_run pg_restore --exit-on-error -U "$DB_USER" -d "$VAULT_SNAPSHOT_DB" < "$DUMP_DIR/$DB_NAME.dump" || die 'snapshot database could not be verified before restoration' "$EX_REFUSED"
    vault_storage_verify "$SCRATCH" "$VAULT_SNAPSHOT_DB" verify-snapshot >/dev/null || die 'snapshot Vault metadata, ownership and stored markers disagree' "$EX_REFUSED"
    drop_snapshot_database_if_owned || die 'snapshot verification database cleanup is uncertain; evidence was retained' "$EX_REFUSED"
  fi
fi

say "the snapshot is usable: ${#DUMPS[@]} database dump(s), ${#AGENT_NAMES[@]} agent folder(s), newest database change $SNAP_NEWEST."

# Custody is not part of a database backup. Missing prepared custody must never look like
# an unprepared legacy install. Read-only, including on --dry-run; no journal file is opened.
FINANCIAL_PREPARED=$(python3 - "$KEEPER_JSON" "$(P /var/lib/lares/budget-financial)" <<'PYFINANCIAL'
import json, os, sys
try:
    config = json.load(open(sys.argv[1]))
    if 'budgetFinancial' in config:
        financial = config['budgetFinancial']
        app = config['db']
        fields = {'host', 'port', 'database', 'user', 'passwordFile'}
        if not isinstance(app, dict) or set(app) != fields or app['user'] != 'lares_app':
            raise ValueError('invalid app database binding')
        if not isinstance(financial, dict) or set(financial) != {'directory', 'db'} or financial['directory'] != '/var/lib/lares/budget-financial':
            raise ValueError('invalid financial binding')
        db = financial['db']
        if not isinstance(db, dict) or set(db) != fields or db['user'] != 'lares_financial':
            raise ValueError('invalid financial database binding')
        if any(not isinstance(db[k], str) or not db[k] for k in ('host', 'database')) or not isinstance(db['port'], int) or db['port'] < 1 or db['port'] > 65535:
            raise ValueError('invalid financial database coordinates')
        if any(db[k] != app[k] for k in ('host', 'port', 'database')):
            raise ValueError('financial database must match the engine database')
        if any(not isinstance(value, str) or not value.startswith('/') for value in (app['passwordFile'], db['passwordFile'])):
            raise ValueError('invalid database password file')
        if not os.path.isdir(sys.argv[2]) or os.path.islink(sys.argv[2]):
            raise ValueError('prepared custody is missing')
        print('1')
    else:
        if os.path.lexists(sys.argv[2]):
            raise ValueError('unbound custody needs recovery')
        print('0')
except Exception:
    sys.exit(1)
PYFINANCIAL
) || die 'financial custody is missing, unsafe or unbound; recovery is required before restore. Nothing was changed.' "$EX_REFUSED"
if [ "$FINANCIAL_PREPARED" = 0 ];then
  say 'financial custody is not configured (legacy inactive path)'
fi
NATIVE_PREPARED=$(python3 - "$KEEPER_JSON" "$(P /var/lib/lares/budget-native)" "$(P /etc/lares/native-policy.json)" <<'PYNATIVE'
import json, os, sys
try:
    config = json.load(open(sys.argv[1]))
    if 'budgetNative' in config:
        native = config['budgetNative']
        policy = '/etc/lares/native-policy.json'
        if native not in ({'directory': '/var/lib/lares/budget-native'}, {'directory': '/var/lib/lares/budget-native', 'reviewedPolicyFile': policy}) or 'budgetFinancial' not in config:
            raise ValueError('invalid native binding')
        # lares budget setup writes this file; it travels in the encrypted /etc/lares bundle.
        if 'reviewedPolicyFile' in native and (not os.path.isfile(sys.argv[3]) or os.path.islink(sys.argv[3])):
            raise ValueError('reviewed policy is missing')
        if not os.path.isdir(sys.argv[2]) or os.path.islink(sys.argv[2]):
            raise ValueError('prepared native custody is missing')
        print('1')
    else:
        if os.path.lexists(sys.argv[2]):
            raise ValueError('unbound native custody needs recovery')
        print('0')
except Exception:
    sys.exit(1)
PYNATIVE
) || die 'native custody is missing, unsafe or unbound; recovery is required before restore. Nothing was changed.' "$EX_REFUSED"
if [ "$NATIVE_PREPARED" = 1 ];then
  say 'prepared native custody is recorded outside backups and will be drained before restore'
fi

# An agent store check or upgrade from an earlier attempt that is still running (its restore was
# killed, or install or update left one behind) works on a store this run is about to drop and
# restore again. Two of them on one store fail each other, so wait for it to end first.
LEFTOVER_STORE_STEPS=$(docker ps --filter label=lares.maintenance=workflow-store --format '{{.Names}}' </dev/null) \
  || die "I could not ask Docker whether an agent store step from an earlier attempt is still running. This run has changed nothing (an earlier run of this same restore may already have stopped services and restored agent stores)." "$EX_REFUSED"
if [ -n "$LEFTOVER_STORE_STEPS" ]; then
  LEFTOVER_STORE_NAMES=$(printf '%s\n' "$LEFTOVER_STORE_STEPS" | tr -d '\r' | grep -E '^[A-Za-z0-9][A-Za-z0-9_.-]*$' | head -5 | tr '\n' ' ' | sed 's/ *$//') || LEFTOVER_STORE_NAMES=""
  die "an agent store step from an earlier attempt is still running (${LEFTOVER_STORE_NAMES:-a container labelled lares.maintenance=workflow-store}). It checks or upgrades one agent store, and this restore would drop and restore that store while it runs. Wait until it ends (docker ps --filter label=lares.maintenance=workflow-store lists it until then), or stop it with docker rm --force <name>, then run the same restore again. This run has changed nothing (an earlier run of this same restore may already have stopped services and restored agent stores)." "$EX_REFUSED"
fi

# --- 8. dry run stops here ----------------------------------------------------------------------------
if [ "$DRY" = 1 ]; then
  say "dry run: nothing on this server was changed. With these answers I would:"
  say "  1. drain configured native cleanup and permanently freeze prepared financial custody, then stop the keeper, console, caddy and the model gateway (the database stays up)"
  say "  2. drop, recreate and restore these databases from the snapshot: ${DUMPS[*]}"
  if [ "${#WORKFLOW_OLD_STORES[@]}" -gt 0 ]; then
    say "     and, right after restoring them, upgrade these agent stores from the release before this one: ${WORKFLOW_OLD_STORES[*]}"
  fi
  say "  3. apply any newer database changes (pnpm -C services/box migrate)"
  say "  4. copy the agents, retired, taste and installation folders from the snapshot, keeping owners and modes"
  say "  5. start the base stack, then the keeper"
  say "  and then print the steps that stay yours."
  exit "$EX_OK"
fi

# --- 9. the owner's last say --------------------------------------------------------------------------
if [ "$ASSUME_YES" != 1 ]; then
  say "This replaces EVERY database on this server with snapshot $SNAPSHOT_SHOWN, and copies the agents, retired, taste and installation folders over."
  printf 'restore: is the OLD server switched off? Two live servers would both answer chat and both write to the backup repository. Type stopped to confirm: ' >&2
  ans=""; IFS= read -r ans || ans=""
  [ "$ans" = "stopped" ] || die "not confirmed, so nothing was changed." "$EX_REFUSED"
  printf 'restore: replace this server with snapshot %s now? [y/N] ' "$SNAPSHOT_SHOWN" >&2
  ans=""; IFS= read -r ans || ans=""
  case "$ans" in y|Y|yes|YES) ;; *) die "not confirmed, so nothing was changed." "$EX_REFUSED" ;; esac
fi

# --- 10. from here on, things change ---------------------------------------------------------------------
CHANGED="nothing yet"
ONLY_AGENT_STORES_CHANGED=0
midway() { # midway <what failed>
  # While only agent stores have been replaced, this server still passes every fresh-install
  # check above, so the same restore can be run again (and a damaged store file needs an earlier
  # snapshot; a rebuilt server would fail on it the same way).
  if [ "$ONLY_AGENT_STORES_CHANGED" = 1 ]; then
    RERUN_ADVISED=1
    die "$1 This restore stopped while restoring the agent stores from snapshot $SNAPSHOT_SHOWN. Nothing outside the agent stores was changed, so this server still counts as a fresh install. Already changed: $CHANGED. The services that were stopped stay stopped. Run the same restore command again${RUN_AGAIN_TAIL}. If the backup file of an agent store is damaged it will stop here again: then list the snapshots with restic snapshots and restore an earlier one. The backup repository was never written to." "$EX_TEMPFAIL"
  fi
  die "$1 This restore is only part done. Already changed: $CHANGED. The services that were stopped stay stopped. This server is no longer a fresh install, so do not simply run restore.sh again: rebuild a clean server, run install.sh, then restore. The backup repository was never written to." "$EX_TEMPFAIL"
}
# valid_name: the last guard in front of any database command.
valid_name() { printf '%s' "$1" | grep -Eq '^[a-z0-9_]+$'; }

# Persist the exact, trusted compose selection in keeper.env. Future `docker compose
# --env-file /etc/lares/keeper.env` calls therefore keep the prepared Vault overlay selected.
write_keeper_compose_selection() { # 0 base only; 1 verified Vault inventory and overlay
  local include_vault="$1" temporary
  temporary=$(mktemp "$ETC_LARES/.keeper.env.XXXXXX") || midway 'Could not prepare the keeper compose selection.'
  if ! awk -F= '$1 != "COMPOSE_FILE" && $1 != "LARES_VAULT_WORKING_ROOT" && $1 != "LARES_VAULT_BARE_ROOT"' "$KEEPER_ENV" > "$temporary"; then
    rm -f "$temporary"
    midway 'Could not read the existing keeper environment while selecting its compose files.'
  fi
  if [ "$include_vault" = 1 ]; then
    [ -f "$KEEPER_VAULT_COMPOSE_SOURCE" ] || midway 'The release is missing the optional keeper Vault compose file.'
    if [ -e "$KEEPER_VAULT_COMPOSE" ]; then
      cmp -s "$KEEPER_VAULT_COMPOSE_SOURCE" "$KEEPER_VAULT_COMPOSE" || midway 'The installed keeper Vault compose file differs from this release; reconcile it before restore.'
    else
      cp -p "$KEEPER_VAULT_COMPOSE_SOURCE" "$KEEPER_VAULT_COMPOSE" || midway 'Could not install the verified keeper Vault compose file.'
    fi
    printf 'LARES_VAULT_WORKING_ROOT="%s"\nLARES_VAULT_BARE_ROOT="%s"\nCOMPOSE_FILE="%s:%s"\n' \
      "$(P /srv/vault)" "$(P /var/lib/lares-vault-git)" "$KEEPER_COMPOSE" "$KEEPER_VAULT_COMPOSE" >> "$temporary" || midway 'Could not save the prepared keeper compose selection.'
  else
    printf 'COMPOSE_FILE="%s"\n' "$KEEPER_COMPOSE" >> "$temporary" || midway 'Could not save the base keeper compose selection.'
  fi
  # The installer's exact mounts for the personal Google and Microsoft files stay selected when it wrote them.
  if [ -f "$KEEPER_PERSONAL_COMPOSE" ]; then
    awk -F= -v personal="$KEEPER_PERSONAL_COMPOSE" '$1 == "COMPOSE_FILE" { sub(/"$/, ":" personal "\"") } { print }' "$temporary" > "$temporary.next" \
      && mv -f "$temporary.next" "$temporary" || midway 'Could not keep the personal-file mounts in the keeper compose selection.'
  fi
  chmod 0640 "$temporary" && mv -f "$temporary" "$KEEPER_ENV" || midway 'Could not install the selected keeper compose environment.'
}

# A host-only action stops admission synchronously, drains the current owner boundedly,
# fsyncs a permanent freeze under the lifetime kernel lock, then acknowledges. If the keeper
# is unavailable, the host command must acquire that SAME lock; contention stops restore.
if [ "$FINANCIAL_PREPARED" = 1 ];then
  say 'draining native custody and permanently freezing prepared financial custody before stopping any service'
  if [ "$ENGINE_MODE" = image ];then
    engine_restore_keeper_client financial-freeze </dev/null \
      || die 'financial freeze was not durably acknowledged; this run stopped no service and replaced no database (an earlier run of this same restore may already have stopped services and restored agent stores)' "$EX_REFUSED"
  else
    if ! keeper_dc exec -T lares-keeper \
      /app/services/keeper/node_modules/.bin/tsx /app/services/keeper/bin/budget-financial.ts freeze --host </dev/null;then
      pnpm -C "$BOX_DIR/../keeper" exec tsx bin/budget-financial.ts freeze --host "$KEEPER_JSON" </dev/null \
        || die 'financial freeze was not durably acknowledged; this run stopped no service and replaced no database (an earlier run of this same restore may already have stopped services and restored agent stores)' "$EX_REFUSED"
    fi
  fi
  CHANGED='financial custody is permanently frozen'
fi

say "stopping the keeper, then console, caddy and the model gateway (the database stays up)"
keeper_dc stop </dev/null || midway "Could not stop the keeper."
CHANGED="the keeper is stopped"
dc stop console caddy lares-gateway </dev/null || midway "Could not stop console, caddy and the gateway."
CHANGED="the keeper, console, caddy and gateway are stopped"
# A restored installation never starts syncing by itself. The Notion sync container, if this server has one,
# goes now: it writes to the databases that are about to be replaced. Its settings are cleared further down.
SYNC_CONTAINERS=$(docker ps -a -q --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.service=lares-notion-sync" </dev/null) \
  || midway "Could not look for the Notion sync container."
# shellcheck disable=SC2086 # container ids, one word each
[ -z "$SYNC_CONTAINERS" ] || docker rm -f $SYNC_CONTAINERS </dev/null >/dev/null || midway "Could not remove the Notion sync container."
CHANGED="$CHANGED; the Notion sync is stopped"

restore_database() { # restore_database <name> <already-exists: 0|1>
  local db="$1" existing="$2" owner
  valid_name "$db" || midway "Refused to touch a database named '$db'."
  case "$db" in
    lares_state) owner=lares_schema_owner ;;
    litellm) owner=lares_gateway ;;
    postgres) owner=postgres ;;
    lares_[a-f0-9][a-f0-9][a-f0-9][a-f0-9]*)
      printf '%s' "$db" | grep -Eq '^lares_[a-f0-9]{32}$' || midway "Refused unknown workflow database '$db'."
      owner=lares_workflow_owner ;;
    *) midway "Refused database '$db' because its intended owner is unknown." ;;
  esac
  say "restoring database $db"
  if [ "$existing" = 0 ]; then
    db_run dropdb -U "$DB_USER" --if-exists --force "$db" </dev/null || midway "Could not drop database $db."
    CHANGED="$CHANGED; database $db dropped"
    # Fresh custom-format dumps include database metadata. Let pg_restore create the database
    # from that archive so its owner, comment and database ACL survive alongside object grants.
    db_run pg_restore --exit-on-error --create -U "$DB_USER" -d postgres < "$DUMP_DIR/$db.dump" \
      || midway "pg_restore could not create database $db with its archived ownership and grants."
    CHANGED="$CHANGED; database $db restored"
    return 0
  fi
  db_run pg_restore --exit-on-error -U "$DB_USER" -d "$db" < "$DUMP_DIR/$db.dump" \
    || midway "pg_restore of database $db failed."
  CHANGED="$CHANGED; database $db restored"
}

# The permissions half of upgrading one restored agent store (workflow-store-steps.sh calls it):
# in image mode through the one fixed restore job for it (engine-run.sh), which runs only for a
# store named in this run's own record; on a checkout through pnpm, as update.sh does.
WORKFLOW_UPGRADE_LIST="$RESTORE_WORK/workflow-upgrade-stores"
workflow_apply_one() { # KIND DATABASE ERRFILE
  [ "$1" = store ] || { echo "a restore only applies permissions to an agent store it restored" > "$3"; return 1; }
  if [ "$ENGINE_MODE" = image ]; then
    engine_restore_keeper_client workflow-apply-database "$2" "${PGPORT:-5432}" </dev/null >/dev/null 2> "$3"
  else
    pnpm -C "$BOX_DIR" exec tsx bin/workflow-template.ts apply-database --host 127.0.0.1 --port "${PGPORT:-5432}" \
      --database "$2" --provisioner-password-file "$WORKFLOW_PROVISIONER_PASSWORD_FILE" \
      --runtime-password-file "$WORKFLOW_PASSWORD_FILE" </dev/null >/dev/null 2> "$3"
  fi
}
# The agents' own login checking one restored store, changing nothing (the same fixed job and
# program the final check uses). Returns 1 when the store does not pass.
restored_store_permissions_ok() { # DATABASE
  if [ "$ENGINE_MODE" = image ]; then
    engine_restore_keeper_client workflow-database "$1" "${PGPORT:-5432}" </dev/null >/dev/null 2>&1
  else
    pnpm -C "$BOX_DIR" exec tsx bin/workflow-template.ts verify-database --host 127.0.0.1 --port "${PGPORT:-5432}" \
      --database "$1" --runtime-password-file "$WORKFLOW_PASSWORD_FILE" </dev/null >/dev/null 2>&1
  fi
}
# The agent stores are restored (and upgraded) before the main database, the gateway database
# and the Vault stores are touched. A failed upgrade therefore leaves this server a fresh install
# with its services stopped, and the same restore can simply be run again: it drops and restores
# every agent store from the backup a second time.
store_upgrade_stopped() {
  RERUN_ADVISED=1
  die "$WORKFLOW_REASON. This restore stopped while upgrading the agent stores from snapshot $SNAPSHOT_SHOWN, before your main database, the model gateway's database, the Vault and the folders were replaced, so this server still counts as a fresh install. Already changed: $CHANGED. The services that were stopped stay stopped. Fix the cause and run the same restore command again${RUN_AGAIN_TAIL}: it restores every agent store from the backup again and upgrades it again. The backup repository was never written to." "$EX_TEMPFAIL"
}
# The check and the upgrade are NOT fixed restore jobs: like install.sh and update.sh, they run
# through workflow_store_step (engine-run.sh), a short-lived `docker run --rm` of the installed
# release's creative role image that this restore's trap does not track. Why that is safe here:
#  - it reaches exactly one database, the store just restored (its address names that store; the
#    provisioner login with the workflow owner role; the password read from a read-only file
#    inside the container), and it never touches the main database, the Vault or the folders;
#  - each upgrade is one transaction: stopped at any point, the store stays as the backup had it;
#  - it is time-limited (two minutes for a check, LARES_WORKFLOW_UPGRADE_SECONDS, 15 minutes by
#    default, for an upgrade) and removed by force when it runs out, as long as the host
#    `timeout` that watches it is still alive (a kill of the whole process group takes that too);
#  - if this restore is killed while one runs, the container may finish or fail on its own, but
#    only inside that one store. A second run of this restore refuses, before it changes
#    anything, while any such container is still running (the check above the dry run), so two
#    of them never work on one store; once it has ended, the second run drops that store with
#    `dropdb --force` and restores it again. It holds no restore claim or run record.
# The permissions step, which needs the agents' login as well, is the fixed restore job.
ONLY_AGENT_STORES_CHANGED=1
for db in "${DUMPS[@]}"; do
  [[ "$db" =~ ^lares_[a-f0-9]{32}$ ]] || continue
  restore_database "$db" 0
  upgrade=0
  for old_store in ${WORKFLOW_OLD_STORES[@]+"${WORKFLOW_OLD_STORES[@]}"}; do [ "$old_store" != "$db" ] || upgrade=1; done
  label="the agent store $db"
  printf '%s\n' "$db" >> "$WORKFLOW_UPGRADE_LIST" || { WORKFLOW_REASON="$label: I could not write down that this run restored it"; store_upgrade_stopped; }
  if [ "$upgrade" != 1 ]; then
    # Already in this release's format, but a backup can carry older permissions than this release
    # names. Check it as the agents' own login; only one that fails gets this release's list.
    if ! restored_store_permissions_ok "$db"; then
      say "$label has permissions from an older release; applying this release's list."
      if ! workflow_apply_one store "$db" "$SCRATCH/.workflow-apply.err"; then
        WORKFLOW_REASON="$label: its permissions could not be brought up to this release's list ($(workflow_reason_from "$SCRATCH/.workflow-apply.err"))"
        store_upgrade_stopped
      fi
      CHANGED="$CHANGED; agent store $db permissions repaired"
    fi
    continue
  fi
  if ! state=$(workflow_store_state "$ROLE_IMAGE" "$db" 127.0.0.1 "${PGPORT:-5432}" "$WORKFLOW_PROVISIONER_PASSWORD_FILE" "$SCRATCH/.workflow-check.err"); then
    WORKFLOW_REASON="$label: $(workflow_reason_from "$SCRATCH/.workflow-check.err")"
    store_upgrade_stopped
  fi
  [ "$state" = old ] || { WORKFLOW_REASON="$label: after restoring it, its own check says '$state', not what the release before this one leaves"; store_upgrade_stopped; }
  workflow_store_bring_current restore "$ROLE_IMAGE" 127.0.0.1 "${PGPORT:-5432}" "$WORKFLOW_PROVISIONER_PASSWORD_FILE" \
    "$SCRATCH" store "$db" old "$label" || store_upgrade_stopped
  CHANGED="$CHANGED; agent store $db upgraded"
done
rm -f -- "$WORKFLOW_UPGRADE_LIST" || midway 'Could not remove the record of the agent stores this run upgraded.'
ONLY_AGENT_STORES_CHANGED=0

if [ "$VAULT_TARGET_PRESENT" = 1 ];then
  PRESERVE_SCRATCH=1
  vault_storage_stage_empty "${PREFIX%/}" "$SCRATCH" || midway 'Could not stage the exact empty target Vault stores.'
  vault_storage_unlock
  CHANGED="$CHANGED; exact empty target Vault stores retained in private staging"
fi
for db in "${DUMPS[@]}"; do
  [ "$db" != postgres ] || continue
  [[ ! "$db" =~ ^lares_[a-f0-9]{32}$ ]] || continue
  restore_database "$db" 0
done
# PostgreSQL roles are recreated by the fresh installer with the fixed role names and safe
# flags. Object ownership and grants are restored from each database archive; global role
# passwords stay with this host's explicitly escrowed operator credential.
for db in "${DUMPS[@]}"; do
  [ "$db" = postgres ] || continue
  restore_database postgres 1
done

say "applying any newer database changes"
code=0
if [ "$ENGINE_MODE" = image ]; then
  engine_restore_keeper_client migrate || code=$?
else
  LARES_OPERATOR_PASSWORD_FILE="$OPERATOR_PASSWORD_FILE" DATABASE_PASSWORD_FILE="$OPERATOR_PASSWORD_FILE" \
    PGHOST="${PGHOST:-127.0.0.1}" PGPORT="${PGPORT:-5432}" PGDATABASE="$DB_NAME" PGUSER="$DB_USER" \
    pnpm -C "$BOX_DIR" migrate -- --schema-owner || code=$?
fi
[ "$code" -eq 0 ] || midway "The database migration did not finish (exit $code)."
CHANGED="$CHANGED; migrations applied"

if [ "$ENGINE_MODE" = image ]; then
  engine_restore_keeper_client verify-restored-engine \
    || midway 'Restored engine ownership or database grants do not match the required role boundary.'
else
  LARES_OPERATOR_PASSWORD_FILE="$OPERATOR_PASSWORD_FILE" DATABASE_PASSWORD_FILE="$OPERATOR_PASSWORD_FILE" \
    PGHOST=127.0.0.1 PGPORT="${PGPORT:-5432}" PGDATABASE=lares_state PGUSER=lares_operator \
    pnpm -C "$BOX_DIR" exec tsx bin/database-setup.ts --verify-restored-engine \
    --operator-password-file "$OPERATOR_PASSWORD_FILE" --app-password-file "$ENGINE_APP_PASSWORD_FILE" \
    --financial-password-file "$ENGINE_FINANCIAL_PASSWORD_FILE" \
    --outside-custody-password-file "$ENGINE_OUTSIDE_CUSTODY_PASSWORD_FILE" \
    || midway 'Restored engine ownership or database grants do not match the required role boundary.'
fi

# The Notion sync is off after every restore, whatever the snapshot said: switched off, and the owner's
# accepted preview forgotten, so it needs a new preview before it can start again.
db_run psql -U "$DB_USER" -d "$DB_NAME" -v ON_ERROR_STOP=1 -qc \
  "DELETE FROM settings WHERE key IN ('sync.notion.enabled','sync.notion.preview_ack','sync.notion.preview')" </dev/null \
  || midway 'Could not switch the restored Notion sync off.'
CHANGED="$CHANGED; the Notion sync is switched off"

# Prove every restored per-agent database still has its recorded owner marker and the exact
# restricted runtime ACL before any Keeper or agent service is restarted.
WORKFLOW_ROWS=$(db_run psql -U "$DB_USER" -d "$DB_NAME" -F $'\t' -Atc \
  "SELECT a.workflow_database, a.ownership, a.ownership_token, COALESCE(pg_get_userbyid(d.datdba),''), COALESCE(shobj_description(d.oid,'pg_database'),'') FROM agent_resources a LEFT JOIN pg_database d ON d.datname=a.workflow_database WHERE a.workflow_database IS NOT NULL ORDER BY a.workflow_database") \
  || midway 'Could not verify restored workflow database ownership records.'
WORKFLOW_PASSWORD_FILE=$(read_workflow_password_file) || midway 'Keeper configuration has no explicit workflow runtime password file.'
WORKFLOW_DATABASES=()
while IFS=$'\t' read -r workflow_db ownership token db_owner marker; do
  [ -n "$workflow_db" ] || continue
  printf '%s' "$workflow_db" | grep -Eq '^lares_[a-f0-9]{32}$' \
    || midway "Restored workflow database name '$workflow_db' is unsupported."
  [ "$ownership" = owned ] && printf '%s' "$token" | grep -Eq '^[0-9a-f-]{36}$' \
    && [ "$db_owner" = lares_workflow_owner ] && [ "$marker" = "lares-owned:$token" ] \
    || midway "Workflow database $workflow_db ownership could not be verified."
  found=0
  for dumped in "${DUMPS[@]}"; do [ "$dumped" = "$workflow_db" ] && found=1; done
  [ "$found" = 1 ] || midway "Workflow database $workflow_db has no restored archive."
  WORKFLOW_DATABASES+=("$workflow_db")
done <<< "$WORKFLOW_ROWS"
for dumped in "${DUMPS[@]}"; do
  case "$dumped" in
    lares_[a-f0-9][a-f0-9][a-f0-9][a-f0-9]*)
      printf '%s' "$dumped" | grep -Eq '^lares_[a-f0-9]{32}$' || midway "Restored database '$dumped' has an unsupported name."
      found=0
      for known in "${WORKFLOW_DATABASES[@]}"; do [ "$known" = "$dumped" ] && found=1; done
      [ "$found" = 1 ] || midway "Restored workflow database $dumped has no matching ownership record."
      ;;
  esac
done
if [ "${#WORKFLOW_DATABASES[@]}" -gt 0 ]; then
  [ -r "$WORKFLOW_PASSWORD_FILE" ] && [ ! -L "$WORKFLOW_PASSWORD_FILE" ] \
    || midway 'Workflow runtime credential is missing or unsafe; restored agents remain stopped.'
  for workflow_db in "${WORKFLOW_DATABASES[@]}"; do
    if [ "$ENGINE_MODE" = image ]; then
      engine_restore_keeper_client workflow-database "$workflow_db" "${PGPORT:-5432}" \
        || midway "The restricted workflow login could not verify database $workflow_db."
    else
      pnpm -C "$BOX_DIR" exec tsx bin/workflow-template.ts verify-database --host 127.0.0.1 --port "${PGPORT:-5432}" \
        --database "$workflow_db" --runtime-password-file "$WORKFLOW_PASSWORD_FILE" \
        || midway "The restricted workflow login could not verify database $workflow_db."
    fi
  done
fi

# restic restored these as root, so each file keeps its numeric owner and mode; cp -a keeps them
# on the way in (the agent containers run as uid 10001 and read these folders by number).
copy_folder() { # copy_folder <from in scratch> <to on this server> <label>
  local from="$1" to="$2" label="$3"
  if [ ! -d "$from" ]; then
    say "the snapshot has no $label folder; leaving $to as it is"
    return 0
  fi
  mkdir -p "$to" || midway "Could not create $to."
  cp -a "$from/." "$to/" || midway "Could not copy the $label folder."
  CHANGED="$CHANGED; $label folder copied"
}
copy_folder "$SCRATCH/srv/lares/agents" "$SRV_LARES/agents" agents
copy_folder "$SCRATCH/srv/lares/retired" "$SRV_LARES/retired" retired
copy_folder "$SCRATCH/srv/taste" "$TASTE_DIR" taste
copy_folder "$SCRATCH/srv/lares/installation" "$SRV_LARES/installation" installation
if [ "$VAULT_INCOMING_PRESENT" = 1 ];then
  copy_folder "$SCRATCH/srv/vault" "$(P /srv/vault)" 'managed Vault working'
  copy_folder "$SCRATCH/var/lib/lares-vault-git" "$(P /var/lib/lares-vault-git)" 'managed Vault Git history'
fi
if [ -r "$HERE/vault-storage.sh" ];then
  vault_storage_load "${PREFIX%/}" || midway 'Restored Vault inventory is incomplete.'
  vault_storage_verify "${PREFIX%/}" "$DB_NAME" verify >/dev/null || midway 'Restored Vault database, files, ownership or Git pairing did not verify.'
  write_keeper_compose_selection "$VAULT_STORAGE_PRESENT"
fi
PRESERVE_SCRATCH=0

if [ "$FINANCIAL_PREPARED" = 1 ];then
  say 'starting the base stack and requesting keeper start; prepared financial custody remains frozen'
else
  say "starting the base stack, then the keeper"
fi
dc up -d </dev/null || midway "Could not start the base stack."
CHANGED="$CHANGED; base stack started"
keeper_dc up -d </dev/null || midway "Could not start the keeper."
if [ "$FINANCIAL_PREPARED" = 1 ];then
  CHANGED="$CHANGED; keeper start requested (financial recovery required)"
  say "restored snapshot $SNAPSHOT_SHOWN: ${#DUMPS[@]} database(s), ${#AGENT_NAMES[@]} agent folder(s)."
  say 'Financial recovery is required. Protected custody remains permanently frozen; the keeper starts with spending closed.'
  say 'A detached compose start does not prove keeper, runtime or spending readiness. Keep agents stopped.'
  say 'Owner-directed reconciliation must preserve unknown liabilities and suppression, then invalidate restored console, resume and job authority before any fresh caps, keys or profiles.'
  say 'This release does not implement that reconciliation. Do not remove custody files, rerun fresh preparation or apply agents to bypass recovery.'
  exit "$EX_OK"
fi
CHANGED="$CHANGED; keeper started"

# --- 11. what is left for you -------------------------------------------------------------------------------
say "restored snapshot $SNAPSHOT_SHOWN: ${#DUMPS[@]} database(s), ${#AGENT_NAMES[@]} agent folder(s). The agents themselves are NOT running yet; step 4 below starts them."
say ""
say "What is left, in this order:"
step=1
say "  $step. Google connection, once per organisation: add GOOGLE_CLIENT_ID_<ORG> and GOOGLE_CLIENT_SECRET_<ORG> to /etc/lares/console-oauth.env if they are not already there, then run:"
say "       python3 $HERE/configure-google-keeper.py --org <org>"
say "       and then run the installer again so the keeper gets the new files mounted: bash /opt/lares/current/services/box/ops/install.sh --yes --release /opt/lares/current/release.json"
step=$((step + 1))
say "  $step. Point DNS for $RESTORED_DOMAIN at THIS server (the old server must stay off)."
# The installer only mounts the deadline calendar when the file is there when it runs, and the
# restore put it back AFTER that run, so the console and the chief of staff do not see it yet.
# Re-running the installer is the one place that wires it, but it needs this domain to already
# point at this server (it checks), so it is printed here, after the DNS step, not run.
if [ -f "$SRV_LARES/installation/deadline-calendar.json" ]; then
  step=$((step + 1))
  say "  $step. Deadline calendar: the restored calendar is not connected to the console and the agents yet. Once DNS points here, run the installer again with the same release; it reuses everything and mounts the calendar:"
  say "       ./services/box/ops/install.sh --yes --release releases/<release-file>.json"
fi
step=$((step + 1))
say "  $step. Sign in to the console at https://$RESTORED_DOMAIN/ and open each agent."
# The agent's plaintext model-gateway key lives in the token folder (<agent>-gateway-key), which
# came back with the secrets, so the key helper is only needed for an agent whose key file is
# not there.
NO_KEY=()
for n in ${AGENT_NAMES[@]+"${AGENT_NAMES[@]}"}; do
  [ -e "$SECRETS_DIR/$n-gateway-key" ] || NO_KEY+=("$n")
done
step=$((step + 1))
if [ "${#NO_KEY[@]}" -eq 0 ]; then
  say "  $step. Model gateway keys: nothing to do. Every agent's key file came back with the token folder, so rotate-restored-gateway-key.py is not needed."
else
  say "  $step. Model gateway keys: these agents have no key file in the token folder: ${NO_KEY[*]}. BEFORE applying each one (the next step), run:"
  for n in "${NO_KEY[@]}"; do
    say "       python3 $HERE/rotate-restored-gateway-key.py --agent $n            (checks only)"
    say "       python3 $HERE/rotate-restored-gateway-key.py --agent $n --execute"
  done
fi
step=$((step + 1))
say "  $step. Apply each agent once: press \"Start agent (applies saved definition)\" when it is stopped, or \"Apply connection changes (restarts agent)\" when the console offers that instead."
if [ "${#AGENT_NAMES[@]}" -gt 0 ]; then
  say "       agents in this snapshot: ${AGENT_NAMES[*]}"
fi
# Telegram caches the address of the webhook host, so after the DNS change it keeps sending to the
# old server. Registering the webhook again makes it look the address up again. The keeper's
# registration needs the agent applied, so it is a step for after the apply step, not something
# this script can do now.
HAS_TELEGRAM=0
for n in ${AGENT_NAMES[@]+"${AGENT_NAMES[@]}"}; do
  if [ -e "$SECRETS_DIR/$n-telegram-token" ]; then HAS_TELEGRAM=1; fi
done
if [ "$HAS_TELEGRAM" -eq 1 ]; then
  step=$((step + 1))
  say "  $step. Telegram: Telegram remembers the OLD server's address, so the first messages would time out. After the agent is applied, open the agent in the console, go to its Telegram door and press \"Register Telegram webhook\" once. Messages are delivered to this server from then on."
fi
if [ -n "${LARES_WORKFLOW_VOLUMES:-}" ]; then
  step=$((step + 1))
  say "  $step. This restore does not bring back the retained file volumes named in backup.env (${LARES_WORKFLOW_VOLUMES}); the snapshot carries them, but copying them back is still a manual job."
fi
step=$((step + 1))
say "  $step. Check: sign in at https://$RESTORED_DOMAIN/; send one chat message to an agent and read the reply; open the Backup page and confirm the next backup is scheduled (run lares backups again if it is not)."
say ""
say "Still unproven until it has been done on a real second server: the saved sign-ins decrypting with the restored key, a chat door answering, and a full agent conversation."
exit "$EX_OK"
