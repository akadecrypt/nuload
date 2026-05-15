"""Cluster CRUD + health trigger endpoints (proxies health to cluster_health service)."""
import json
import logging
import math
import threading
import time
from typing import Dict

from fastapi import APIRouter, HTTPException, Query

from portal.shared.db import get_db
from portal.shared.models import (
  ClusterConfig,
  ClusterCreate,
  ClusterOut,
  ClusterUpdate,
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
  """Return cached health for ALL clusters from the DB."""
  from portal.cluster_health.monitor import get_all_cached_health
  return get_all_cached_health()


@router.get("/{cluster_id}/health/cached")
async def cluster_health_cached(cluster_id: int):
  """Return the last stored health result from DB (fast, no SSH)."""
  from portal.cluster_health.monitor import get_cached_health
  cached = get_cached_health(cluster_id)
  return cached or {
    "cluster_id": cluster_id,
    "error": "No cached health data. Run a probe first.",
    "nodes": [],
    "discovery": {},
  }
