"""Dashboard summary endpoint -- single call for the UI."""
import json
import logging

from fastapi import APIRouter

from portal.shared.db import get_db
from portal.cluster_health.monitor import get_all_cached_health

logger = logging.getLogger("nuload.dashboard")

router = APIRouter()


@router.get("/summary")
async def dashboard_summary():
  """Aggregate stats consumed by the dashboard in a single call.

  Returns:
    Dict with clusters, profiles, active_runs, agents, and
    cluster_health sections.
  """
  with get_db() as conn:
    cluster_count = conn.execute(
      "SELECT COUNT(*) AS cnt FROM clusters "
      "WHERE COALESCE(deleted, 0) = 0"
    ).fetchone()["cnt"]

    profile_count = conn.execute(
      "SELECT COUNT(*) AS cnt FROM test_profiles "
      "WHERE COALESCE(deleted, 0) = 0"
    ).fetchone()["cnt"]

    active_rows = conn.execute(
      "SELECT r.id, r.status, r.started_at, "
      "       r.last_report, "
      "       p.name AS profile_name, "
      "       c.name AS cluster_name "
      "FROM runs r "
      "JOIN test_profiles p ON r.profile_id = p.id "
      "LEFT JOIN clusters c ON p.cluster_id = c.id "
      "WHERE r.status = 'running' "
      "ORDER BY r.started_at DESC"
    ).fetchall()

    agent_rows = conn.execute(
      "SELECT status FROM agents"
    ).fetchall()

  active_runs = []
  for row in active_rows:
    run_info = {
      "id": row["id"],
      "profile": row["profile_name"],
      "cluster": row["cluster_name"] or "—",
      "started_at": row["started_at"],
    }
    try:
      report = json.loads(row["last_report"] or "{}")
      run_info["ops"] = report.get("total_ops", 0)
      run_info["throughput"] = report.get(
        "throughput_mbps", 0
      )
    except (json.JSONDecodeError, TypeError):
      run_info["ops"] = 0
      run_info["throughput"] = 0
    active_runs.append(run_info)

  agents_free = 0
  agents_busy = 0
  agents_offline = 0
  for row in agent_rows:
    st = (row["status"] or "").lower()
    if st == "online":
      agents_free += 1
    elif st == "busy":
      agents_busy += 1
    else:
      agents_offline += 1

  health_map = get_all_cached_health()
  healthy_count = 0
  unhealthy_count = 0
  offline_count = 0
  for data in health_map.values():
    status = data.get("status", "")
    if status == "offline":
      offline_count += 1
      continue
    nodes = data.get("nodes", [])
    all_unreachable = nodes and all(
      not n.get("reachable") for n in nodes
    )
    no_nodes = not nodes
    if no_nodes or all_unreachable:
      offline_count += 1
    elif status == "unhealthy" or any(
      n.get("fatals", {}).get("fatal_logs", 0) > 0
      or n.get("crashes", {}).get("oom_kills", 0) > 0
      for n in nodes
    ):
      unhealthy_count += 1
    else:
      healthy_count += 1

  return {
    "clusters": cluster_count,
    "profiles": profile_count,
    "active_runs": active_runs,
    "agents": {
      "free": agents_free,
      "busy": agents_busy,
      "offline": agents_offline,
    },
    "cluster_health": {
      "healthy": healthy_count,
      "unhealthy": unhealthy_count,
      "offline": offline_count,
      "details": {
        str(cid): data for cid, data in health_map.items()
      },
    },
  }
