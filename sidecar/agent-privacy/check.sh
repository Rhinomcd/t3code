#!/usr/bin/env bash
# Warns when the running T3 Code backend did not load the hook, so nothing is hidden from agents.
# systemd runs it each time a backend starts (t3code-agent-privacy.path).
set -u
runtime=${T3CODE_HOME:-$HOME/.t3}/userdata/server-runtime.json
status=${XDG_STATE_HOME:-$HOME/.local/state}/t3code-agent-privacy/status.json
for _ in 1 2 3 4 5 6; do
  backend=$(jq -r '.pid // empty' "$runtime" 2>/dev/null)
  [ -n "$backend" ] && [ -d "/proc/$backend" ] || exit 0
  [ "$(jq -r '.pid // empty' "$status" 2>/dev/null)" = "$backend" ] && { echo "hook active in backend $backend"; exit 0; }
  sleep 5
done
echo "hook NOT loaded in backend $backend"
notify-send -u critical "T3 Code: hidden threads are visible to agents" \
  "The agent-privacy sidecar did not load in this version. See ~/.local/share/t3code-agent-privacy/README.md"
exit 1
