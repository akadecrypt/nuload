"""NuLoad Cluster Health -- continuous cluster monitoring service."""
import logging
import threading
import time
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException

from portal.shared.config import (
  CLUSTER_HEALTH_INTERVAL_SECS,
  CLUSTER_HEALTH_PORT,
)
from portal.shared.db import init_db
from portal.shared.logging_setup import setup_logging

setup_logging("nuload-cluster-health")
logger = logging.getLogger("nuload-cluster-health")

from portal.cluster_health.monitor import (
  auto_health_active_clusters,
  get_all_cached_health,
  get_cached_health,
  probe_cluster_health,
)
from portal.shared.db import get_db

_health_thread_running = False
_health_lock = threading.Lock()
_stop = threading.Event()


def _background_health_loop():
  """Continuously probe cluster health at the configured interval."""
  logger.info(
    f"Background health loop started "
    f"(interval={CLUSTER_HEALTH_INTERVAL_SECS}s)"
  )
  while not _stop.is_set():
    _stop.wait(CLUSTER_HEALTH_INTERVAL_SECS)
    if _stop.is_set():
      break
    try:
      auto_health_active_clusters()
    except Exception as err:
      logger.error(f"Health probe cycle error: {err}")


@asynccontextmanager
async def lifespan(application: FastAPI):
  """Start health checker background thread."""
  init_db()
  thread = threading.Thread(
    target=_background_health_loop, daemon=True,
  )
  thread.start()
  logger.info(
    f"Cluster health service started on :{CLUSTER_HEALTH_PORT}"
  )
  yield
  _stop.set()


app = FastAPI(
  title="NuLoad Cluster Health",
  description="Continuous cluster monitoring service",
  version="1.0.0",
  lifespan=lifespan,
)


@app.get("/health")
async def health():
  """Health check for the process manager."""
  return {"status": "ok", "service": "nuload-cluster-health"}


@app.get("/api/cluster-health")
async def all_health():
  """Return cached health for all clusters."""
  return get_all_cached_health()


@app.get("/api/cluster-health/{cluster_id}")
async def cluster_health(cluster_id: int):
  """Return cached health for a specific cluster."""
  cached = get_cached_health(cluster_id)
  if not cached:
    raise HTTPException(
      status_code=404,
      detail="No health data available for this cluster",
    )
  return cached


@app.post("/api/cluster-health/{cluster_id}/probe")
async def trigger_probe(cluster_id: int):
  """Trigger an on-demand health probe for a cluster."""
  import json
  with get_db() as conn:
    row = conn.execute(
      "SELECT config_json FROM clusters "
      "WHERE id = ? AND COALESCE(deleted, 0) = 0",
      (cluster_id,),
    ).fetchone()
  if not row:
    raise HTTPException(
      status_code=404, detail="Cluster not found",
    )
  cfg = json.loads(row["config_json"])
  if not cfg.get("cluster_ips"):
    return {
      "cluster_id": cluster_id,
      "error": "No PC/PE IPs configured on this cluster",
    }

  thread = threading.Thread(
    target=probe_cluster_health,
    args=(cluster_id, cfg),
    daemon=True,
  )
  thread.start()
  return {
    "cluster_id": cluster_id,
    "status": "triggered",
    "message": "Health probe triggered in background",
  }
