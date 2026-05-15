#!/bin/bash
# ---------------------------------------------------------------
# nuload-ctl – remote service manager for NuLoad portal & agents
#
# Usage:
#   ./nuload-ctl.sh portal  {start|stop|restart|status} [component]
#   ./nuload-ctl.sh agent   {start|stop|restart|status} [ip|all]
#   ./nuload-ctl.sh status                              # quick overview
#   ./nuload-ctl.sh deploy-portal                       # sync code to portal & restart
#   ./nuload-ctl.sh deploy-agent  [ip|all]              # sync code to agent(s) & restart
#
# Environment:
#   NULOAD_PASS  – SSH password (default: nutanix/4u)
#   NULOAD_USER  – SSH user     (default: nutanix)
# ---------------------------------------------------------------
set -euo pipefail

SSH_USER="${NULOAD_USER:-nutanix}"
SSH_PASS="${NULOAD_PASS:-nutanix/4u}"
PORTAL_IP="10.40.178.24"
PORTAL_REMOTE="/home/nutanix/nuload-objects"
AGENT_REMOTE="/home/nutanix/nuload-agent"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT_SRC="${SCRIPT_DIR}/../nuload-agent"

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

SSH_OPTS="-o StrictHostKeyChecking=no -o PubkeyAuthentication=no -o PreferredAuthentications=password -o ConnectTimeout=8 -o PasswordAuthentication=yes"

_ssh() {
  local host="$1"; shift
  sshpass -p "$SSH_PASS" ssh $SSH_OPTS "$SSH_USER@$host" "$@"
}

_scp() {
  sshpass -p "$SSH_PASS" scp $SSH_OPTS "$@"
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
# Portal commands
# ---------------------------------------------------------------
cmd_portal() {
  local action="${1:-status}"
  local component="${2:-all}"
  echo "=== Portal ($PORTAL_IP) – $action $component ==="
  _ssh "$PORTAL_IP" "cd $PORTAL_REMOTE && bash svc.sh $action $component"
}

# ---------------------------------------------------------------
# Agent commands
# ---------------------------------------------------------------
cmd_agent() {
  local action="${1:-status}"
  local target="${2:-all}"
  local hosts
  hosts=($(_resolve_agents "$target"))

  for host in "${hosts[@]}"; do
    echo "--- Agent $host – $action ---"
    _ssh "$host" "cd $AGENT_REMOTE && bash svc.sh $action" 2>&1 || \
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
  cmd_portal status
  echo ""

  printf "%-18s %-8s %s\n" "AGENT" "STATUS" "PID"
  printf "%-18s %-8s %s\n" "-----" "------" "---"
  for host in "${AGENTS[@]}"; do
    result=$(_ssh "$host" \
      "pgrep -f 'uvicorn agent.main' 2>/dev/null | head -1" 2>/dev/null) || result=""
    if [ -n "$result" ]; then
      printf "%-18s %-8s %s\n" "$host" "UP" "$result"
    else
      printf "%-18s %-8s %s\n" "$host" "DOWN" "-"
    fi
  done
}

# ---------------------------------------------------------------
# Deploy portal code from local → remote, then restart
# ---------------------------------------------------------------
cmd_deploy_portal() {
  echo "=== Deploying portal code to $PORTAL_IP ==="

  _scp -r "$SCRIPT_DIR/app"       "$SSH_USER@$PORTAL_IP:$PORTAL_REMOTE/app"
  _scp -r "$SCRIPT_DIR/static"    "$SSH_USER@$PORTAL_IP:$PORTAL_REMOTE/static"
  _scp -r "$SCRIPT_DIR/grafana"   "$SSH_USER@$PORTAL_IP:$PORTAL_REMOTE/grafana"
  _scp -r "$SCRIPT_DIR/prometheus" "$SSH_USER@$PORTAL_IP:$PORTAL_REMOTE/prometheus"
  _scp    "$SCRIPT_DIR/svc.sh"    "$SSH_USER@$PORTAL_IP:$PORTAL_REMOTE/svc.sh"

  echo "Files synced. Restarting portal..."
  _ssh "$PORTAL_IP" "cd $PORTAL_REMOTE && bash svc.sh restart portal"
  echo "=== Deploy complete ==="
}

# ---------------------------------------------------------------
# Deploy agent code from local → agent VM(s), then restart
# ---------------------------------------------------------------
cmd_deploy_agent() {
  local target="${1:-all}"
  local hosts
  hosts=($(_resolve_agents "$target"))

  if [ ! -d "$AGENT_SRC/agent" ]; then
    echo "ERROR: Agent source not found at $AGENT_SRC/agent"
    exit 1
  fi

  for host in "${hosts[@]}"; do
    echo "--- Deploying agent to $host ---"
    _ssh "$host" "mkdir -p $AGENT_REMOTE/logs" 2>/dev/null || true
    _scp -r "$AGENT_SRC/agent"    "$SSH_USER@$host:$AGENT_REMOTE/agent" 2>&1 || \
      { echo "  [WARN] scp failed for $host"; continue; }
    _scp    "$AGENT_SRC/svc.sh"   "$SSH_USER@$host:$AGENT_REMOTE/svc.sh" 2>&1 || true
    _ssh "$host" "cd $AGENT_REMOTE && bash svc.sh restart" 2>&1 || \
      echo "  [WARN] restart failed on $host"
  done
  echo "=== Agent deploy complete ==="
}

# ---------------------------------------------------------------
# Logs – tail recent log from portal or agent
# ---------------------------------------------------------------
cmd_logs() {
  local target="${1:-portal}"
  local lines="${2:-50}"

  if [ "$target" = "portal" ]; then
    echo "=== Portal log (last $lines lines) ==="
    _ssh "$PORTAL_IP" "tail -$lines $PORTAL_REMOTE/logs/portal.log"
  else
    echo "=== Agent $target log (last $lines lines) ==="
    _ssh "$target" "tail -$lines /home/$SSH_USER/nuload-agent/logs/agent.log"
  fi
}

# ---------------------------------------------------------------
# Main dispatch
# ---------------------------------------------------------------
print_usage() {
  cat <<'USAGE'
nuload-ctl – remote service manager for NuLoad portal & agents

Usage:
  ./nuload-ctl.sh portal  {start|stop|restart|status} [portal|prometheus|grafana|all]
  ./nuload-ctl.sh agent   {start|stop|restart|status} [<ip>|all]
  ./nuload-ctl.sh status
  ./nuload-ctl.sh deploy-portal
  ./nuload-ctl.sh deploy-agent   [<ip>|all]
  ./nuload-ctl.sh logs           [portal|<agent-ip>] [lines]

Examples:
  ./nuload-ctl.sh portal restart portal       # restart only the portal uvicorn
  ./nuload-ctl.sh portal restart              # restart portal + prometheus + grafana
  ./nuload-ctl.sh agent restart all           # restart all 23 agents
  ./nuload-ctl.sh agent restart 10.40.178.15  # restart one specific agent
  ./nuload-ctl.sh agent status all            # check all agents
  ./nuload-ctl.sh status                      # full overview of everything
  ./nuload-ctl.sh deploy-portal               # push latest code & restart portal
  ./nuload-ctl.sh deploy-agent all            # push latest code & restart all agents
  ./nuload-ctl.sh deploy-agent 10.40.178.15   # push code to one agent only
  ./nuload-ctl.sh logs portal 100             # last 100 lines of portal log
  ./nuload-ctl.sh logs 10.40.178.15           # last 50 lines of agent log
USAGE
}

case "${1:-}" in
  portal)        shift; cmd_portal "$@" ;;
  agent)         shift; cmd_agent "$@" ;;
  status)        cmd_status ;;
  deploy-portal) cmd_deploy_portal ;;
  deploy-agent)  shift; cmd_deploy_agent "$@" ;;
  logs)          shift; cmd_logs "$@" ;;
  *)             print_usage; exit 1 ;;
esac
