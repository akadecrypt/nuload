#!/bin/bash
# ---------------------------------------------------------------
# NuLoad Portal – service manager
# Usage:  ./svc.sh {start|stop|restart|status} [component]
#   component: portal | prometheus | grafana | all (default: all)
# ---------------------------------------------------------------
set -euo pipefail

BASE=/home/nutanix
APP_DIR=$BASE/nuload-objects
LOG_DIR=$APP_DIR/logs
PROM_DIR=$BASE/prometheus-bin
PROM_DATA=$BASE/prometheus-data
GRAF_DIR=$BASE/grafana-bin

PORTAL_PORT=8000
PROM_PORT=9090
GRAF_PORT=3000

ACTION="${1:-}"
COMPONENT="${2:-all}"

mkdir -p "$LOG_DIR"

_pid_of() {
  pgrep -f "$1" 2>/dev/null | head -1
}

_is_running() {
  [ -n "$(_pid_of "$1")" ]
}

# -- Portal (uvicorn) -------------------------------------------
portal_start() {
  if _is_running "uvicorn app.main"; then
    echo "[portal] already running (PID $(_pid_of 'uvicorn app.main'))"
    return
  fi
  cd "$APP_DIR"
  nohup python3 -m uvicorn app.main:app \
    --host 0.0.0.0 --port $PORTAL_PORT \
    > "$LOG_DIR/portal.log" 2>&1 &
  sleep 2
  if _is_running "uvicorn app.main"; then
    echo "[portal] started (PID $(_pid_of 'uvicorn app.main'))"
  else
    echo "[portal] FAILED to start – check $LOG_DIR/portal.log"
    return 1
  fi
}

portal_stop() {
  if _is_running "uvicorn app.main"; then
    pkill -f "uvicorn app.main" 2>/dev/null || true
    sleep 2
    pkill -9 -f "uvicorn app.main" 2>/dev/null || true
    echo "[portal] stopped"
  else
    echo "[portal] not running"
  fi
}

portal_status() {
  if _is_running "uvicorn app.main"; then
    echo "[portal] running (PID $(_pid_of 'uvicorn app.main')) on :$PORTAL_PORT"
  else
    echo "[portal] stopped"
  fi
}

# -- Prometheus --------------------------------------------------
prom_start() {
  if _is_running "prometheus.*nuload"; then
    echo "[prometheus] already running (PID $(_pid_of 'prometheus.*nuload'))"
    return
  fi
  nohup "$PROM_DIR/prometheus" \
    --config.file="$APP_DIR/prometheus/prometheus.yml" \
    --storage.tsdb.path="$PROM_DATA" \
    --storage.tsdb.retention.time=30d \
    --web.listen-address=:$PROM_PORT \
    > "$LOG_DIR/prometheus.log" 2>&1 &
  sleep 2
  if _is_running "prometheus.*nuload"; then
    echo "[prometheus] started (PID $(_pid_of 'prometheus.*nuload'))"
  else
    echo "[prometheus] FAILED to start – check $LOG_DIR/prometheus.log"
    return 1
  fi
}

prom_stop() {
  if _is_running "prometheus.*nuload"; then
    pkill -f "prometheus.*nuload" 2>/dev/null || true
    sleep 2
    echo "[prometheus] stopped"
  else
    echo "[prometheus] not running"
  fi
}

prom_status() {
  if _is_running "prometheus.*nuload"; then
    echo "[prometheus] running (PID $(_pid_of 'prometheus.*nuload')) on :$PROM_PORT"
  else
    echo "[prometheus] stopped"
  fi
}

# -- Grafana -----------------------------------------------------
GRAF_PATT="grafana.* server"

graf_start() {
  if _is_running "$GRAF_PATT"; then
    echo "[grafana] already running (PID $(_pid_of "$GRAF_PATT"))"
    return
  fi
  cd "$GRAF_DIR"
  GF_PATHS_DATA=$BASE/grafana-data \
  GF_PATHS_PROVISIONING=$APP_DIR/grafana/provisioning \
  nohup bin/grafana server \
    > "$LOG_DIR/grafana.log" 2>&1 &
  sleep 3
  if _is_running "$GRAF_PATT"; then
    echo "[grafana] started (PID $(_pid_of "$GRAF_PATT"))"
  else
    echo "[grafana] FAILED to start – check $LOG_DIR/grafana.log"
    return 1
  fi
}

graf_stop() {
  if _is_running "$GRAF_PATT"; then
    pkill -f "$GRAF_PATT" 2>/dev/null || true
    sleep 2
    echo "[grafana] stopped"
  else
    echo "[grafana] not running"
  fi
}

graf_status() {
  if _is_running "$GRAF_PATT"; then
    echo "[grafana] running (PID $(_pid_of "$GRAF_PATT")) on :$GRAF_PORT"
  else
    echo "[grafana] stopped"
  fi
}

# -- Dispatch ----------------------------------------------------
do_start() {
  case "$COMPONENT" in
    portal)     portal_start ;;
    prometheus) prom_start ;;
    grafana)    graf_start ;;
    all)        prom_start; graf_start; portal_start ;;
    *) echo "Unknown component: $COMPONENT"; exit 1 ;;
  esac
}

do_stop() {
  case "$COMPONENT" in
    portal)     portal_stop ;;
    prometheus) prom_stop ;;
    grafana)    graf_stop ;;
    all)        portal_stop; graf_stop; prom_stop ;;
    *) echo "Unknown component: $COMPONENT"; exit 1 ;;
  esac
}

do_restart() {
  do_stop
  sleep 1
  do_start
}

do_status() {
  case "$COMPONENT" in
    portal)     portal_status ;;
    prometheus) prom_status ;;
    grafana)    graf_status ;;
    all)        portal_status; prom_status; graf_status ;;
    *) echo "Unknown component: $COMPONENT"; exit 1 ;;
  esac
}

# -- Main --------------------------------------------------------
case "$ACTION" in
  start)   do_start ;;
  stop)    do_stop ;;
  restart) do_restart ;;
  status)  do_status ;;
  *)
    echo "NuLoad Portal – service manager"
    echo ""
    echo "Usage: $0 {start|stop|restart|status} [portal|prometheus|grafana|all]"
    echo ""
    echo "Examples:"
    echo "  $0 start              # start all services"
    echo "  $0 restart portal     # restart only the portal"
    echo "  $0 status             # show status of all services"
    exit 1
    ;;
esac
