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
# A rerun on the same server finds the agent already there: the import then skips it and reports nothing to import,
# which is not a failure for the rehearsal. Any other refusal still stops the run.
# The install step may have just restarted the keeper; the lares command reaches it through this socket.
for _ in $(seq 1 90); do sudo test -S /run/lares-host/keeper.sock && break; sleep 2; done
sudo test -S /run/lares-host/keeper.sock || { echo "create-agent: the keeper did not come up within 3 minutes" >&2; exit 1; }
out=$(sudo lares agent import "$dir" --yes 2>&1) && { printf '%s\n' "$out"; exit 0; }
printf '%s\n' "$out"
if printf '%s\n' "$out" | grep -q 'already exists on this server' && printf '%s\n' "$out" | grep -q 'nothing to import'; then
  echo "create-agent: the test agent is already on this server from an earlier run; using it as it is"
  exit 0
fi
exit 1
