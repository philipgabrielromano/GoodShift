#!/usr/bin/env bash
set -uo pipefail

state_dir="$HOME/.tailscale"
socket="$state_dir/tailscaled.sock"
port=13306
script_dir="$(cd "$(dirname "$0")" && pwd)"
interval="${TS_SUPERVISOR_INTERVAL:-30}"
retry_base="${TS_SUPERVISOR_RETRY_BASE:-60}"
mkdir -p "$state_dir"

# Lock the supervisor, not daemon names (Nix wrappers can have different names).
# Children close this fd so an orphan cannot retain the lock after supervisor exit.
exec 9>"$state_dir/supervisor.lock"
if ! flock -n 9; then
  echo "[Tailscale] Connection supervisor already running"
  exit 0
fi

# State changes are also appended, with a time, to a file that
# scripts/log-forwarder.cjs reads, so they can be seen outside the deployment
# log. Truncated here because this supervisor now owns it. Never fatal.
ops_log="$state_dir/supervisor.log"
: > "$ops_log" 2>/dev/null || true
say() {
  echo "$1"
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" >> "$ops_log" 2>/dev/null || true
}

daemon_pid=""
proxy_pid=""
cleanup() {
  trap '' TERM INT
  for pid in "$proxy_pid" "$daemon_pid"; do
    [[ -n "$pid" ]] && kill -TERM "$pid" 2>/dev/null || true
  done
  sleep 1
  for pid in "$proxy_pid" "$daemon_pid"; do
    [[ -n "$pid" ]] && kill -KILL "$pid" 2>/dev/null || true
  done
}
trap cleanup EXIT
trap 'exit 0' TERM INT

backend_state() {
  # status exit codes alone do not reliably mean the backend is Running.
  timeout -k 2s 5s tailscale --socket="$socket" status --json 2>/dev/null |
    node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try{process.stdout.write(JSON.parse(s).BackendState||"")}catch{}})'
}
alive() { [[ -n "$1" ]] && kill -0 "$1" 2>/dev/null; }

next_up=0
failures=0
last_state="unobserved"
while true; do
  state="$(backend_state)" || state=""
  if ! alive "$daemon_pid" && [[ -z "$state" ]]; then
    # A responsive existing socket takes precedence over process-name guesses.
    [[ -n "$daemon_pid" ]] && wait "$daemon_pid" 2>/dev/null || true
    say "[Tailscale] Starting owned daemon"
    tailscaled --tun=userspace-networking \
      --state="$state_dir/tailscaled.state" --socket="$socket" \
      --no-logs-no-support 9>&- &
    daemon_pid=$!
  fi

  # Always start/recover the listener, including after a failed tailscale up.
  # Bind to loopback only. A listener is not proof of remote database readiness.
  if ! alive "$proxy_pid"; then
    [[ -n "$proxy_pid" ]] && wait "$proxy_pid" 2>/dev/null || true
    say "[Tailscale] Starting local MySQL proxy listener"
    socat "TCP-LISTEN:$port,bind=127.0.0.1,fork,reuseaddr" \
      "EXEC:node $script_dir/tailscale-mysql-connect.cjs" 9>&- &
    proxy_pid=$!
  fi

  if [[ "$state" != "$last_state" ]]; then
    say "[Tailscale] Backend state: ${state:-unavailable}"
    last_state="$state"
  fi
  if [[ "$state" == "Running" ]]; then
    failures=0
    next_up=0
  elif (( $(date +%s) >= next_up )); then
    say "[Tailscale] Attempting tailnet connection (bounded timeout)"
    # Outer deadline also bounds a CLI stuck communicating with its daemon.
    if timeout -k 5s 70s tailscale --socket="$socket" up \
      --auth-key="$TAILSCALE_AUTH_KEY" --hostname="replit-goodshift" \
      --accept-routes --timeout=60s 9>&-; then
      failures=0
      next_up=$(( $(date +%s) + retry_base ))
    else
      failures=$((failures + 1))
      delay=$(( retry_base * (1 << (failures < 5 ? failures - 1 : 4)) ))
      (( delay > 900 )) && delay=900
      next_up=$(( $(date +%s) + delay ))
      say "[Tailscale] Connection attempt failed; retry in ${delay}s (cause not inferred)"
    fi
  fi
  sleep "$interval"
done
