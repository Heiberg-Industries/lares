#!/usr/bin/env bash
# save-service-log.sh — sourced by ops/install.sh and ops/update.sh, never run on its own.
#
# Recreating a container discards its log, which is the evidence of what went wrong, so it is saved first.

# Set by save_service_log: the file it wrote, or tried to write.
SERVICE_LOG=""

# save_service_log <folder> <service> <docker compose command...>
# Writes the service's whole log to a new owner-only file in <folder>. Returns 0 only once the log is on disk,
# 2 when <folder> is a symbolic link, 1 otherwise. The caller must not recreate the service unless it returns 0.
save_service_log() {
  local folder="$1" service="$2"
  shift 2
  SERVICE_LOG="$folder/${service#lares-}-before-recreate-$(date -u +%Y%m%dT%H%M%SZ)-$$.log"
  [ ! -L "$folder" ] || return 2
  # noclobber: the file is created new, never written through something already there.
  mkdir -p "$folder" && ( set -o noclobber; umask 077; "$@" logs --no-color "$service" > "$SERVICE_LOG" ) || return 1
  chmod 0600 "$SERVICE_LOG" 2>/dev/null || true
}
