#!/usr/bin/env bash
# host-helper-on.sh — sourced by ops/install.sh, ops/update.sh and ops/lares, never run on its own.
#
# The one place that turns the server helper on (docs/decisions/0043-the-host-helper.md) and says whether it is on.
# The installer runs it on every install and update; `lares host-helper enable` runs the same function. Nothing here
# stops the caller: a server that cannot run the helper still gets its install or update.
#
# Every path is below the prefix, the check for systemd included, so a run against a test prefix never reaches this
# machine's own systemctl unless the test puts run/systemd/system there.

HOST_HELPER_UNITS="lares-host-helper.socket lares-host-helper.service"
# Where compose.lares-keeper.yaml mounts the folder inside the keeper when the helper is on.
HOST_HELPER_TARGET=/run/lares-host-helper
HOST_HELPER_WITHOUT="Without it, the console cannot list models, change a job's model, replace the main AI key, or save or remove an OpenAI or Mistral key. Everything else works, and the terminal commands sudo lares models set and sudo lares provider-key set still do."
# Set when host_helper_turn_on fails: one sentence saying why.
HOST_HELPER_PROBLEM=""

host_helper_dir() { printf '%s/run/lares-host-helper\n' "$1"; }

# systemd is running this server, not only installed on it (the same test as sd_booted).
host_helper_has_systemd() { [ -d "$1/run/systemd/system" ] && command -v systemctl >/dev/null 2>&1; }

# On: started now, started again after a restart of the server, and the folder the keeper mounts is there.
host_helper_is_on() {
  host_helper_has_systemd "$1" && [ -d "$(host_helper_dir "$1")" ] \
    && systemctl is-active --quiet lares-host-helper.socket && systemctl is-enabled --quiet lares-host-helper.socket
}

# host_helper_turn_on <prefix> <folder with the unit files>. Returns 0 when the helper is on, 1 when it is not (and
# says why in HOST_HELPER_PROBLEM). Safe to run again: on a server where it is on with the same unit files, it changes nothing.
host_helper_turn_on() {
  local prefix="$1" from="$2" unit to dir changed="" socket_changed=0
  HOST_HELPER_PROBLEM=""
  dir=$(host_helper_dir "$prefix")
  if ! host_helper_has_systemd "$prefix"; then HOST_HELPER_PROBLEM="this server does not run systemd, which starts the helper"; return 1; fi
  for unit in $HOST_HELPER_UNITS; do
    if [ ! -r "$from/$unit" ]; then HOST_HELPER_PROBLEM="$from/$unit is missing"; return 1; fi
  done
  if [ -L "$dir" ]; then HOST_HELPER_PROBLEM="$dir is a symbolic link"; return 1; fi
  for unit in $HOST_HELPER_UNITS; do
    to="$prefix/etc/systemd/system/$unit"
    if [ ! -L "$to" ] && cmp -s "$from/$unit" "$to"; then continue; fi
    if ! mkdir -p "$prefix/etc/systemd/system" || ! install -m 0644 "$from/$unit" "$to"; then HOST_HELPER_PROBLEM="$to could not be written"; return 1; fi
    changed=1
    [ "$unit" != lares-host-helper.socket ] || socket_changed=1
  done
  if ! install -d -m 0700 "$dir"; then HOST_HELPER_PROBLEM="$dir could not be made"; return 1; fi
  if [ -n "$changed" ] && ! systemctl daemon-reload; then HOST_HELPER_PROBLEM="systemd could not read the helper's unit files"; return 1; fi
  if ! host_helper_is_on "$prefix"; then
    if ! systemctl enable --now lares-host-helper.socket || ! host_helper_is_on "$prefix"; then
      HOST_HELPER_PROBLEM="systemd could not start lares-host-helper.socket (see: systemctl status lares-host-helper.socket)"
      return 1
    fi
  elif [ "$socket_changed" -eq 1 ] && ! systemctl is-active --quiet lares-host-helper.service; then
    # A running socket keeps its old settings until it is restarted. Not while the helper is at work: stopping the
    # socket would stop a change half-way. It then takes the new settings at the next restart of the server.
    if ! systemctl restart lares-host-helper.socket; then
      HOST_HELPER_PROBLEM="systemd could not restart lares-host-helper.socket (see: systemctl status lares-host-helper.socket)"
      return 1
    fi
  fi
}

# What a dry run says instead.
host_helper_would() {
  if ! host_helper_has_systemd "$1"; then
    printf 'the server helper could not be turned on, because this server does not run systemd. %s\n' "$HOST_HELPER_WITHOUT"
  elif host_helper_is_on "$1"; then
    printf 'the server helper is already on; its two unit files would be refreshed if this release changes them.\n'
  else
    printf 'would turn on the server helper (lares-host-helper.socket), so the console can change models and AI keys, and give the keeper its folder. A keeper that is running would be recreated once, after its log is saved.\n'
  fi
}

# The helper folder a running keeper container has mounted; empty when it has none. Fails when docker cannot say.
host_helper_mounted_in() {
  docker inspect --format "{{range .Mounts}}{{if eq .Destination \"$HOST_HELPER_TARGET\"}}{{.Source}}{{end}}{{end}}" "$1" 2>/dev/null
}
