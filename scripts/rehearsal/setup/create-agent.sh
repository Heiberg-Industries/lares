#!/bin/bash
# Rehearsal setup: create the test agent from the settings file kept on this server.
# The runner exports SETTINGS_FILE. That file holds KEY=value lines; this step reads one:
#   AGENT_DEFINITION_DIR   the folder with the test agent's agent.json, duties.md and voice.md
# Uses the previous release's own `lares agent import`, so the agent is made the way an owner would.
set -eu
: "${SETTINGS_FILE:?the runner sets SETTINGS_FILE}"
dir=$(sed -n 's/^AGENT_DEFINITION_DIR=//p' "$SETTINGS_FILE" | head -n 1)
[ -n "$dir" ] && [ -d "$dir" ] || { echo "create-agent: the settings file has no AGENT_DEFINITION_DIR that is a folder" >&2; exit 2; }
# The connect step gives this agent an outside server, which the console refuses unless the agent holds an "outside"
# grant. The neutral template has none, so say so here, before anything is imported.
python3 - "$dir/agent.json" <<'EOF' || { echo 'create-agent: the test agent has no "outside" grant; add {"capability": "outside", "scope": "read"} to the grants in its agent.json' >&2; exit 2; }
import json, sys
grants = json.load(open(sys.argv[1])).get("grants", [])
sys.exit(0 if any(g.get("capability") == "outside" for g in grants) else 1)
EOF
# The imported agent has no owner yet; the connect step (browser/connect-outside-server.mts) adopts it before connecting.
sudo lares agent import "$dir" --yes
