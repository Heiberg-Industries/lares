#!/bin/bash
# Rehearsal setup: create the test agent from the settings file kept on this server.
# The runner exports SETTINGS_FILE. That file holds KEY=value lines; this step reads one:
#   AGENT_DEFINITION_DIR   the folder with the test agent's agent.json, duties.md and voice.md
# Uses the previous release's own `lares agent import`, so the agent is made the way an owner would.
set -eu
: "${SETTINGS_FILE:?the runner sets SETTINGS_FILE}"
dir=$(sed -n 's/^AGENT_DEFINITION_DIR=//p' "$SETTINGS_FILE" | head -n 1)
[ -n "$dir" ] && [ -d "$dir" ] || { echo "create-agent: the settings file has no AGENT_DEFINITION_DIR that is a folder" >&2; exit 2; }
# The imported agent has no owner yet; the connect step (browser/connect-outside-server.mts) adopts it before connecting.
sudo lares agent import "$dir" --yes
