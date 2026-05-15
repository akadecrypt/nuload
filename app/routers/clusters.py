"""Cluster CRUD + health endpoints."""
import json
import logging
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Dict, List, Optional

import math

from fastapi import APIRouter, BackgroundTasks, HTTPException, Query

from app.db import get_db
from app.models import (
  ClusterConfig,
  ClusterCreate,
  ClusterOut,
  ClusterUpdate,
)
from app.services.cluster_monitor import (
  get_all_cached_health,
  get_cached_health,
  probe_cluster_health,
  resolve_cluster_ips,
)

logger = logging.getLogger("nuload.clusters")

router = APIRouter()

_active_probes: Dict[int, dict] = {}
_probe_lock = threading.Lock()


def _row_to_cluster(row) -> ClusterOut:
  """Convert a sqlite3.Row to a ClusterOut model."""
  return ClusterOut(
    id=row["id"],
    name=row["name"],
    description=row["description"] or "",
    config=ClusterConfig(**json.loads(row["config_json"])),
    created_at=row["created_at"],
    updated_at=row["updated_at"],
  )


@router.get("/")
async def list_clusters(
  page: int = Query(1, ge=1),
  per_page: int = Query(20, ge=1, le=100),
):
  """Return non-deleted clusters with pagination."""
  with get_db() as conn:
    total = conn.execute(
      "SELECT COUNT(*) AS cnt FROM clusters "
      "WHERE COALESCE(deleted, 0) = 0"
    ).fetchone()["cnt"]
    rows = conn.execute(
      "SELECT * FROM clusters "
      "WHERE COALESCE(deleted, 0) = 0 "
      "ORDER BY updated_at DESC LIMIT ? OFFSET ?",
      (per_page, (page - 1) * per_page),
    ).fetchall()
  return {
    "items": [_row_to_cluster(row) for row in rows],
    "total": total,
    "page": page,
    "per_page": per_page,
    "pages": math.ceil(total / per_page) if total else 1,
  }


@router.get("/{cluster_id}", response_model=ClusterOut)
async def get_cluster(cluster_id: int):
  """Return a single non-deleted cluster by ID."""
  with get_db() as conn:
    row = conn.execute(
      "SELECT * FROM clusters "
      "WHERE id = ? AND COALESCE(deleted, 0) = 0",
      (cluster_id,),
    ).fetchone()
  if not row:
    raise HTTPException(status_code=404, detail="Cluster not found")
  return _row_to_cluster(row)


@router.post("/", response_model=ClusterOut, status_code=201)
async def create_cluster(body: ClusterCreate):
  """Create a new cluster."""
  config_json = body.config.model_dump_json()
  with get_db() as conn:
    try:
      cursor = conn.execute(
        "INSERT INTO clusters "
        "(name, description, config_json) "
        "VALUES (?, ?, ?)",
        (body.name, body.description, config_json),
      )
    except Exception as error:
      if "UNIQUE" in str(error):
        raise HTTPException(
          status_code=409,
          detail=f"Cluster '{body.name}' already exists",
        )
      raise
    row = conn.execute(
      "SELECT * FROM clusters WHERE id = ?",
      (cursor.lastrowid,),
    ).fetchone()
  ep_count = len(body.config.endpoints) if body.config else 0
  logger.info(
    f"Cluster CREATED: id={cursor.lastrowid} "
    f"name='{body.name}' endpoints={ep_count}"
  )
  return _row_to_cluster(row)


@router.put("/{cluster_id}", response_model=ClusterOut)
async def update_cluster(cluster_id: int, body: ClusterUpdate):
  """Update an existing cluster."""
  with get_db() as conn:
    existing = conn.execute(
      "SELECT * FROM clusters WHERE id = ? "
      "AND COALESCE(deleted, 0) = 0",
      (cluster_id,),
    ).fetchone()
    if not existing:
      raise HTTPException(
        status_code=404, detail="Cluster not found",
      )

    name = (
      body.name if body.name is not None
      else existing["name"]
    )
    desc = (
      body.description if body.description is not None
      else existing["description"]
    )
    config_json = (
      body.config.model_dump_json()
      if body.config is not None
      else existing["config_json"]
    )

    conn.execute(
      "UPDATE clusters "
      "SET name = ?, description = ?, config_json = ?, "
      "    updated_at = datetime('now') "
      "WHERE id = ?",
      (name, desc, config_json, cluster_id),
    )
    row = conn.execute(
      "SELECT * FROM clusters WHERE id = ?",
      (cluster_id,),
    ).fetchone()
  logger.info(
    f"Cluster UPDATED: id={cluster_id} name='{name}'"
  )
  return _row_to_cluster(row)


@router.delete("/{cluster_id}", status_code=204)
async def delete_cluster(cluster_id: int):
  """Soft-delete a cluster."""
  with get_db() as conn:
    updated = conn.execute(
      "UPDATE clusters SET deleted = 1, "
      "updated_at = datetime('now') "
      "WHERE id = ? AND COALESCE(deleted, 0) = 0",
      (cluster_id,),
    ).rowcount
  if not updated:
    raise HTTPException(
      status_code=404, detail="Cluster not found",
    )
  logger.info(f"Cluster DELETED: id={cluster_id}")


@router.get("/health/all")
async def all_cluster_health():
  """Return cached health for ALL clusters in one call.

  Returns:
    Dict mapping cluster_id (str) to its last health probe result.
  """
  return get_all_cached_health()


# -------------------------------------------------------------------
#  Health & discovery endpoints
# -------------------------------------------------------------------

_health_executor = ThreadPoolExecutor(max_workers=2)


def _get_cluster_config(cluster_id: int) -> dict:
  """Load and parse a cluster's config by ID."""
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
  return json.loads(row["config_json"])


def _run_probe_in_background(cluster_id: int, cfg: dict):
  """Execute a health probe in a background thread.

  Updates _active_probes with progress and final result so the
  status endpoint can report what's happening.
  """
  with _probe_lock:
    _active_probes[cluster_id] = {
      "status": "running",
      "started_at": time.strftime(
        "%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
      "message": "Probe started",
    }
  try:
    result = probe_cluster_health(cluster_id, cfg)
    with _probe_lock:
      _active_probes[cluster_id] = {
        "status": "completed",
        "completed_at": time.strftime(
          "%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "elapsed_secs": result.get("elapsed_secs", 0),
        "node_count": len(result.get("nodes", [])),
      }
  except Exception as err:
    logger.error(f"Background probe for cluster {cluster_id}: {err}")
    with _probe_lock:
      _active_probes[cluster_id] = {
        "status": "failed",
        "error": str(err),
        "completed_at": time.strftime(
          "%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
      }


def _run_discover_in_background(cluster_id: int, cfg: dict):
  """Execute discovery in a background thread."""
  cluster_ips = cfg.get("cluster_ips", [])
  with _probe_lock:
    _active_probes[cluster_id] = {
      "status": "discovering",
      "started_at": time.strftime(
        "%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
      "message": "Discovery started",
    }
  try:
    resolve_cluster_ips(
      cluster_ips,
      pc_user=cfg.get("pc_user", "admin"),
      pc_password=cfg.get("pc_password", ""),
      configured_endpoints=cfg.get("endpoints", []),
      ssh_user=cfg.get("ssh_user", "nutanix"),
      ssh_password=cfg.get("ssh_password", ""),
    )
    with _probe_lock:
      _active_probes[cluster_id] = {
        "status": "completed",
        "completed_at": time.strftime(
          "%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
      }
  except Exception as err:
    logger.error(
      f"Background discover for cluster {cluster_id}: {err}")
    with _probe_lock:
      _active_probes[cluster_id] = {
        "status": "failed",
        "error": str(err),
        "completed_at": time.strftime(
          "%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
      }


@router.post("/{cluster_id}/discover")
async def discover_cluster(cluster_id: int):
  """Trigger discovery in the background and return immediately.

  Returns:
    Acknowledgement dict with triggered status.
  """
  cfg = _get_cluster_config(cluster_id)
  cluster_ips = cfg.get("cluster_ips", [])
  if not cluster_ips:
    return {
      "cluster_id": cluster_id,
      "error": "No PC/PE IPs configured on this cluster",
    }

  with _probe_lock:
    active = _active_probes.get(cluster_id, {})
    if active.get("status") in ("running", "discovering"):
      return {
        "cluster_id": cluster_id,
        "status": "already_running",
        "message": (
          f"A {active['status']} operation is already in "
          f"progress (started {active.get('started_at', '?')})"
        ),
      }

  thread = threading.Thread(
    target=_run_discover_in_background,
    args=(cluster_id, cfg),
    daemon=True,
  )
  thread.start()

  return {
    "cluster_id": cluster_id,
    "status": "triggered",
    "message": "Discovery triggered in background",
  }


@router.post("/{cluster_id}/health")
async def cluster_health(cluster_id: int):
  """Trigger a full health probe in the background.

  The probe (discovery + SSH checks on all MSP workers) runs
  in a daemon thread. Results are persisted to the DB and
  can be polled via GET /{cluster_id}/health/cached or
  GET /{cluster_id}/health/status.

  Returns:
    Acknowledgement dict with triggered/already_running status.
  """
  cfg = _get_cluster_config(cluster_id)
  cluster_ips = cfg.get("cluster_ips", [])
  if not cluster_ips:
    return {
      "cluster_id": cluster_id,
      "error": "No PC/PE IPs configured on this cluster",
      "nodes": [],
      "discovery": {},
    }

  with _probe_lock:
    active = _active_probes.get(cluster_id, {})
    if active.get("status") in ("running", "discovering"):
      return {
        "cluster_id": cluster_id,
        "status": "already_running",
        "message": (
          f"A probe is already in progress "
          f"(started {active.get('started_at', '?')})"
        ),
      }

  thread = threading.Thread(
    target=_run_probe_in_background,
    args=(cluster_id, cfg),
    daemon=True,
  )
  thread.start()

  return {
    "cluster_id": cluster_id,
    "status": "triggered",
    "message": (
      "Health probe triggered. Poll /health/cached or "
      "/health/status for results."
    ),
  }


@router.get("/{cluster_id}/health/status")
async def cluster_health_status(cluster_id: int):
  """Check whether a background probe is in progress."""
  _get_cluster_config(cluster_id)
  with _probe_lock:
    active = _active_probes.get(cluster_id)
  return {
    "cluster_id": cluster_id,
    "probe": active or {"status": "idle"},
  }


@router.get("/{cluster_id}/health/cached")
async def cluster_health_cached(cluster_id: int):
  """Return the last stored health result from DB (fast, no SSH)."""
  _get_cluster_config(cluster_id)
  with _probe_lock:
    active = _active_probes.get(cluster_id, {})
  cached = get_cached_health(cluster_id)
  result = cached or {
    "cluster_id": cluster_id,
    "error": "No cached health data. Run a probe first.",
    "nodes": [],
    "discovery": {},
  }
  result["probe_status"] = active.get("status", "idle")
  return result
