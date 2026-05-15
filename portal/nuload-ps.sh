#!/usr/bin/env bash
# -------------------------------------------------------------------
# NuLoad Portal Process Manager
# Usage: ./nuload-ps.sh start|stop|restart|status [service|all]
#
# Services:
#   portal         - Web UI & API proxy          (:8000)
#   taskman        - Run lifecycle & dispatch     (:8001)
#   cluster-health - Continuous cluster monitor   (:8002)
#   prometheus     - Metrics TSDB                 (:9090)
#   grafana        - Dashboard visualization      (:3000)
# -------------------------------------------------------------------

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
RUN_DIR="$PROJECT_DIR/run"
LOG_DIR="$PROJECT_DIR/logs"

mkdir -p "$RUN_DIR" "$LOG_DIR"

PORTAL_PORT="${NULOAD_PORTAL_PORT:-8000}"
TASKMAN_PORT="${NULOAD_TASKMAN_PORT:-8001}"
CLUSTER_HEALTH_PORT="${NULOAD_CLUSTER_HEALTH_PORT:-8002}"

declare -A SVC_MODULE=(
  [portal]="portal.web.main:app"
  [taskman]="portal.taskman.main:app"
  [cluster-health]="portal.cluster_health.main:app"
)

declare -A SVC_PORT=(
  [portal]="$PORTAL_PORT"
  [taskman]="$TASKMAN_PORT"
  [cluster-health]="$CLUSTER_HEALTH_PORT"
)

ALL_SERVICES=(portal taskman cluster-health)

_pid_file() { echo "$RUN_DIR/$1.pid"; }
_log_file() { echo "$LOG_DIR/nuload-$1.log"; }

_is_running() {
  local pf
  pf="$(_pid_file "$1")"
  [[ -f "$pf" ]] && kill -0 "$(cat "$pf")" 2>/dev/null
}

_start_svc() {
  local svc="$1"
  if _is_running "$svc"; then
    echo "[nuload-ps] $svc already running (pid $(cat "$(_pid_file "$svc")"))"
    return 0
  fi

  local module="${SVC_MODULE[$svc]:-}"
  local port="${SVC_PORT[$svc]:-}"
  local log="$(_log_file "$svc")"
  local pf="$(_pid_file "$svc")"

  if [[ -z "$module" ]]; then
    echo "[nuload-ps] Unknown service: $svc"
    return 1
  fi

  echo "[nuload-ps] Starting $svc on :$port ..."
  cd "$PROJECT_DIR"
  nohup python3 -m uvicorn "$module" \
    --host 0.0.0.0 --port "$port" \
    >> "$log" 2>&1 &
  local pid=$!
  echo "$pid" > "$pf"
  sleep 1

  if kill -0 "$pid" 2>/dev/null; then
    echo "[nuload-ps] $svc started (pid $pid, log $log)"
  else
    echo "[nuload-ps] $svc FAILED to start (check $log)"
    rm -f "$pf"
    return 1
  fi
}

_stop_svc() {
  local svc="$1"
  local pf="$(_pid_file "$svc")"
  if ! _is_running "$svc"; then
    echo "[nuload-ps] $svc not running"
    rm -f "$pf"
    return 0
  fi

  local pid
  pid="$(cat "$pf")"
  echo "[nuload-ps] Stopping $svc (pid $pid) ..."
  kill "$pid" 2>/dev/null || true
  local wait=0
  while kill -0 "$pid" 2>/dev/null && (( wait < 10 )); do
    sleep 1
    (( wait++ ))
  done
  if kill -0 "$pid" 2>/dev/null; then
    echo "[nuload-ps] Force killing $svc (pid $pid)"
    kill -9 "$pid" 2>/dev/null || true
  fi
  rm -f "$pf"
  echo "[nuload-ps] $svc stopped"
}

_status_svc() {
  local svc="$1"
  local pf="$(_pid_file "$svc")"
  if _is_running "$svc"; then
    local pid
    pid="$(cat "$pf")"
    local port="${SVC_PORT[$svc]:-?}"
    echo "[nuload-ps] $svc  RUNNING  pid=$pid  port=$port"
  else
    echo "[nuload-ps] $svc  STOPPED"
    rm -f "$pf" 2>/dev/null
  fi
}

_resolve_targets() {
  local target="${1:-all}"
  if [[ "$target" == "all" ]]; then
    echo "${ALL_SERVICES[@]}"
  else
    echo "$target"
  fi
}

action="${1:-status}"
target="${2:-all}"

case "$action" in
  start)
    for svc in $(_resolve_targets "$target"); do
      _start_svc "$svc"
    done
    ;;
  stop)
    for svc in $(_resolve_targets "$target"); do
      _stop_svc "$svc"
    done
    ;;
  restart)
    for svc in $(_resolve_targets "$target"); do
      _stop_svc "$svc"
      _start_svc "$svc"
    done
    ;;
  status)
    for svc in $(_resolve_targets "$target"); do
      _status_svc "$svc"
    done
    ;;
  *)
    echo "Usage: $0 start|stop|restart|status [service|all]"
    echo "Services: ${ALL_SERVICES[*]}"
    exit 1
    ;;
esac
