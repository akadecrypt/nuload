#!/bin/bash
# ---------------------------------------------------------------
# nuload-ctl – remote service manager for NuLoad portal & agents
#
# Usage:
#   ./nuload-ctl.sh portal  {start|stop|restart|status} [service|all]
#   ./nuload-ctl.sh agent   {start|stop|restart|status} [ip|all]
#   ./nuload-ctl.sh status
#   ./nuload-ctl.sh deploy-portal
#   ./nuload-ctl.sh deploy-agent  [ip|all]
#   ./nuload-ctl.sh logs    {portal|taskman|cluster-health|<agent-ip>} [lines]
#
# Environment:
#   NULOAD_PASS  – SSH password (default: nutanix/4u)
#   NULOAD_USER  – SSH user     (default: nutanix)
# ---------------------------------------------------------------
set -euo pipefail

SSH_USER="${NULOAD_USER:-nutanix}"
SSH_PASS="${NULOAD_PASS:-nutanix/4u}"
PORTAL_IP="10.40.178.24"
REMOTE_DIR="/home/nutanix/nuload-objects"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

AGENTS=(
  10.36.8.159
  10.36.8.226
  10.36.8.230
  10.36.9.165
  10.36.9.201
  10.36.9.207
  10.36.9.209
  10.36.9.26
  10.36.9.33
  10.36.9.61
  10.40.178.104
  10.40.178.149
  10.40.178.15
  10.40.178.20
  10.40.178.24
  10.40.178.32
  10.40.178.50
  10.40.178.59
  10.40.178.61
  10.40.178.63
  10.40.178.66
  10.40.178.78
  10.40.178.89
)

_ssh() {
  local host="$1"; shift
  sshpass -p "$SSH_PASS" ssh \
    -o "StrictHostKeyChecking no" \
    -o "PubkeyAuthentication no" \
    -o "PreferredAuthentications password" \
    -o "ConnectTimeout 8" \
    -o "PasswordAuthentication yes" \
    "$SSH_USER@$host" "$@"
}

_rsync() {
  local src="$1" host="$2" dest="$3"
  sshpass -p "$SSH_PASS" rsync -avz --delete \
    --exclude '__pycache__' \
    --exclude '*.pyc' \
    --exclude '.DS_Store' \
    --exclude 'logs/' \
    --exclude 'run/' \
    --exclude '*.db' \
    --exclude '*.db-journal' \
    --exclude '.env' \
    --exclude '.git/' \
    --exclude '.venv/' \
    --exclude '.idea/' \
    -e "ssh -o 'StrictHostKeyChecking no' -o 'PubkeyAuthentication no' -o 'PreferredAuthentications password' -o 'ConnectTimeout 8' -o 'PasswordAuthentication yes'" \
    "$src" "$SSH_USER@$host:$dest"
}

_resolve_agents() {
  local target="${1:-all}"
  if [ "$target" = "all" ]; then
    echo "${AGENTS[@]}"
  else
    echo "$target"
  fi
}

# ---------------------------------------------------------------
# Portal commands – delegates to portal/nuload-ps.sh on remote
# ---------------------------------------------------------------
cmd_portal() {
  local action="${1:-status}"
  local service="${2:-all}"
  echo "=== Portal ($PORTAL_IP) – $action $service ==="
  _ssh "$PORTAL_IP" "cd $REMOTE_DIR && bash portal/nuload-ps.sh $action $service"
}

# ---------------------------------------------------------------
# Agent commands – delegates to agent/nuload-ps.sh on remote
# ---------------------------------------------------------------
cmd_agent() {
  local action="${1:-status}"
  local target="${2:-all}"
  local hosts
  hosts=($(_resolve_agents "$target"))

  for host in "${hosts[@]}"; do
    echo "--- Agent $host – $action ---"
    _ssh "$host" "cd $REMOTE_DIR && bash agent/nuload-ps.sh $action" 2>&1 || \
      echo "  [WARN] could not reach $host"
  done
}

# ---------------------------------------------------------------
# Quick status overview
# ---------------------------------------------------------------
cmd_status() {
  echo "========================================"
  echo " NuLoad Status Overview"
  echo "========================================"
  echo ""
  echo "--- Portal Services ---"
  cmd_portal status
  echo ""

  printf "%-18s %-10s %-10s\n" "AGENT" "WEB" "RUNNER"
  printf "%-18s %-10s %-10s\n" "-----" "---" "------"
  for host in "${AGENTS[@]}"; do
    web=$(_ssh "$host" "
      PF=$REMOTE_DIR/run/agent.pid
      if [ -f \$PF ] && kill -0 \$(cat \$PF) 2>/dev/null; then
        echo UP
      else
        echo DOWN
      fi
    " 2>/dev/null) || web="ERR"
    runner=$(_ssh "$host" "
      PF=$REMOTE_DIR/run/runner.pid
      if [ -f \$PF ] && kill -0 \$(cat \$PF) 2>/dev/null; then
        echo UP
      else
        echo DOWN
      fi
    " 2>/dev/null) || runner="ERR"
    printf "%-18s %-10s %-10s\n" "$host" "$web" "$runner"
  done
}

# ---------------------------------------------------------------
# Deploy portal – rsync code + restart services
# ---------------------------------------------------------------
cmd_deploy_portal() {
  echo "=== Deploying portal to $PORTAL_IP via rsync ==="
  _ssh "$PORTAL_IP" "mkdir -p $REMOTE_DIR/logs $REMOTE_DIR/run" 2>/dev/null || true

  _rsync "$SCRIPT_DIR/portal/" "$PORTAL_IP" "$REMOTE_DIR/portal/"
  _rsync "$SCRIPT_DIR/requirements.txt" "$PORTAL_IP" "$REMOTE_DIR/requirements.txt"

  echo "  Restarting portal services..."
  _ssh "$PORTAL_IP" "cd $REMOTE_DIR && bash portal/nuload-ps.sh restart all"
  echo "=== Portal deploy complete ==="
}

# ---------------------------------------------------------------
# Deploy agent – rsync code + restart services
# ---------------------------------------------------------------
cmd_deploy_agent() {
  local target="${1:-all}"
  local hosts
  hosts=($(_resolve_agents "$target"))

  for host in "${hosts[@]}"; do
    echo "--- Deploying agent to $host via rsync ---"
    _ssh "$host" "mkdir -p $REMOTE_DIR/logs $REMOTE_DIR/run" 2>/dev/null || true

    _rsync "$SCRIPT_DIR/agent/" "$host" "$REMOTE_DIR/agent/" || \
      { echo "  [WARN] rsync failed for $host"; continue; }
    _rsync "$SCRIPT_DIR/requirements.txt" "$host" "$REMOTE_DIR/requirements.txt" 2>/dev/null || true

    echo "  Restarting agent services..."
    _ssh "$host" "cd $REMOTE_DIR && bash agent/nuload-ps.sh restart all" 2>&1 || \
      echo "  [WARN] restart failed on $host"
  done
  echo "=== Agent deploy complete ==="
}

# ---------------------------------------------------------------
# Deploy all – portal + all agents
# ---------------------------------------------------------------
cmd_deploy_all() {
  cmd_deploy_portal
  echo ""
  cmd_deploy_agent all
}

# ---------------------------------------------------------------
# Logs – tail recent log from portal service or agent
# ---------------------------------------------------------------
cmd_logs() {
  local target="${1:-portal}"
  local lines="${2:-50}"

  case "$target" in
    portal|taskman|cluster-health)
      echo "=== Portal $target log (last $lines lines) ==="
      _ssh "$PORTAL_IP" "tail -$lines $REMOTE_DIR/logs/nuload-$target.log"
      ;;
    *)
      echo "=== Agent $target logs (last $lines lines) ==="
      echo "--- nuload-agent.log ---"
      _ssh "$target" "tail -$lines $REMOTE_DIR/logs/nuload-agent.log" 2>/dev/null || echo "(no log)"
      echo "--- nuload-runner.log ---"
      _ssh "$target" "tail -$lines $REMOTE_DIR/logs/nuload-runner.log" 2>/dev/null || echo "(no log)"
      ;;
  esac
}

# ---------------------------------------------------------------
# Main dispatch
# ---------------------------------------------------------------
print_usage() {
  cat <<'USAGE'
nuload-ctl – remote service manager for NuLoad portal & agents

Usage:
  ./nuload-ctl.sh portal  {start|stop|restart|status} [portal|taskman|cluster-health|all]
  ./nuload-ctl.sh agent   {start|stop|restart|status} [<ip>|all]
  ./nuload-ctl.sh status
  ./nuload-ctl.sh deploy-portal
  ./nuload-ctl.sh deploy-agent   [<ip>|all]
  ./nuload-ctl.sh deploy-all
  ./nuload-ctl.sh logs           [portal|taskman|cluster-health|<agent-ip>] [lines]

Deployment uses rsync (only changed files are transferred).

Portal Services:
  portal         - Web UI & API proxy          (:8000)
  taskman        - Run lifecycle & dispatch     (:8001)
  cluster-health - Continuous cluster monitor   (:8002)

Agent Services:
  agent   - HTTP API (always alive)             (:9100)
  runner  - Workload execution daemon

Examples:
  ./nuload-ctl.sh deploy-portal               # rsync & restart all portal services
  ./nuload-ctl.sh deploy-agent all            # rsync & restart all agents
  ./nuload-ctl.sh deploy-agent 10.40.178.15   # deploy to one agent only
  ./nuload-ctl.sh deploy-all                  # deploy everything
  ./nuload-ctl.sh portal restart taskman      # restart only the task manager
  ./nuload-ctl.sh agent restart all           # restart all agents (no code update)
  ./nuload-ctl.sh status                      # full overview
  ./nuload-ctl.sh logs portal 100             # last 100 lines of portal web log
  ./nuload-ctl.sh logs 10.40.178.15           # last 50 lines of agent logs
USAGE
}

case "${1:-}" in
  portal)        shift; cmd_portal "$@" ;;
  agent)         shift; cmd_agent "$@" ;;
  status)        cmd_status ;;
  deploy-portal) cmd_deploy_portal ;;
  deploy-agent)  shift; cmd_deploy_agent "$@" ;;
  deploy-all)    cmd_deploy_all ;;
  logs)          shift; cmd_logs "$@" ;;
  *)             print_usage; exit 1 ;;
esac
