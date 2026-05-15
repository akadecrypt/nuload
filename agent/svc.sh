#!/bin/bash
# ---------------------------------------------------------------
# NuLoad Agent – service manager
# Usage:  ./svc.sh {start|stop|restart|status}
# ---------------------------------------------------------------
set -euo pipefail

BASE=/home/nutanix
APP_DIR=$BASE/nuload-agent
LOG_DIR=$APP_DIR/logs
AGENT_PORT=9100
LOG_FILE=$LOG_DIR/agent.log

mkdir -p "$LOG_DIR"

_pid_of() {
  pgrep -f "uvicorn agent.main.*$AGENT_PORT" 2>/dev/null | head -1
}

_is_running() {
  [ -n "$(_pid_of)" ]
}

do_start() {
  if _is_running; then
    echo "[agent] already running (PID $(_pid_of))"
    return
  fi
  cd "$APP_DIR"
  nohup python3 -m uvicorn agent.main:app \
    --host 0.0.0.0 --port $AGENT_PORT \
    > "$LOG_FILE" 2>&1 &
  sleep 2
  if _is_running; then
    echo "[agent] started (PID $(_pid_of)) on :$AGENT_PORT"
  else
    echo "[agent] FAILED to start – check $LOG_FILE"
    return 1
  fi
}

do_stop() {
  if _is_running; then
    pkill -f "uvicorn agent.main" 2>/dev/null || true
    sleep 2
    pkill -9 -f "uvicorn agent.main" 2>/dev/null || true
    echo "[agent] stopped"
  else
    echo "[agent] not running"
  fi
}

do_restart() {
  do_stop
  sleep 1
  do_start
}

do_status() {
  if _is_running; then
    echo "[agent] running (PID $(_pid_of)) on :$AGENT_PORT"
  else
    echo "[agent] stopped"
  fi
}

case "${1:-}" in
  start)   do_start ;;
  stop)    do_stop ;;
  restart) do_restart ;;
  status)  do_status ;;
  *)
    echo "NuLoad Agent – service manager"
    echo ""
    echo "Usage: $0 {start|stop|restart|status}"
    exit 1
    ;;
esac
