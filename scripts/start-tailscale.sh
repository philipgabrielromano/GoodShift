#!/usr/bin/env bash
set -eu

if [[ -z "${TAILSCALE_AUTH_KEY:-}" ]]; then
  echo "[Tailscale] No TAILSCALE_AUTH_KEY set; orders connection unavailable"
  exit 0
fi

# Keep HTTP startup independent of VPN/control-plane latency. The supervisor
# starts the local proxy and keeps recovering even if initial authentication fails.
# It remains in the production launcher's process group for crash cleanup.
bash "$(dirname "$0")/tailscale-supervisor.sh" &
echo "[Tailscale] Connection supervisor started; database readiness is independent"
