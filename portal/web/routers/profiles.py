import json
import math
from typing import List

from fastapi import APIRouter, HTTPException, Query

from portal.shared.db import get_db
from portal.shared.models import (
  TestProfileConfig,
  TestProfileCreate,
  TestProfileOut,
  TestProfileUpdate,
)

router = APIRouter()


def _parse_agent_ids(raw: str) -> list[int]:
  """Parse comma-separated agent IDs string into a list of ints."""
  if not raw:
    return []
  return [int(x) for x in raw.split(",") if x.strip()]


def _resolve_cluster_name(conn, cluster_id) -> str:
  """Look up cluster name by ID, return empty string if not found."""
  if not cluster_id:
    return ""
  row = conn.execute(
    "SELECT name FROM clusters WHERE id = ?",
    (cluster_id,),
  ).fetchone()
  return row["name"] if row else ""


def _row_to_profile(row, conn=None) -> TestProfileOut:
  """Convert a sqlite3.Row to a TestProfileOut model."""
  agent_ids_str = ""
  try:
    agent_ids_str = row["agent_ids"] or ""
  except (IndexError, KeyError):
    pass

  cluster_id = None
  try:
    cluster_id = row["cluster_id"]
  except (IndexError, KeyError):
    pass

  cluster_name = ""
  if cluster_id and conn:
    cluster_name = _resolve_cluster_name(conn, cluster_id)

  return TestProfileOut(
    id=row["id"],
    name=row["name"],
    description=row["description"],
    config=TestProfileConfig(**json.loads(row["config_json"])),
    agent_ids=_parse_agent_ids(agent_ids_str),
    cluster_id=cluster_id,
    cluster_name=cluster_name or None,
    created_at=row["created_at"],
    updated_at=row["updated_at"],
  )


@router.get("/")
async def list_profiles(
  page: int = Query(1, ge=1),
  per_page: int = Query(20, ge=1, le=100),
):
  """Return non-deleted test profiles with pagination."""
  with get_db() as conn:
    total = conn.execute(
      "SELECT COUNT(*) AS cnt FROM test_profiles "
      "WHERE COALESCE(deleted, 0) = 0"
    ).fetchone()["cnt"]
    rows = conn.execute(
      "SELECT * FROM test_profiles "
      "WHERE COALESCE(deleted, 0) = 0 "
      "ORDER BY updated_at DESC LIMIT ? OFFSET ?",
      (per_page, (page - 1) * per_page),
    ).fetchall()
    return {
      "items": [_row_to_profile(row, conn) for row in rows],
      "total": total,
      "page": page,
      "per_page": per_page,
      "pages": math.ceil(total / per_page) if total else 1,
    }


@router.get("/{profile_id}", response_model=TestProfileOut)
async def get_profile(profile_id: int):
  """Return a single non-deleted test profile by ID."""
  with get_db() as conn:
    row = conn.execute(
      "SELECT * FROM test_profiles "
      "WHERE id = ? AND COALESCE(deleted, 0) = 0",
      (profile_id,),
    ).fetchone()
    if not row:
      raise HTTPException(
        status_code=404, detail="Profile not found",
      )
    return _row_to_profile(row, conn)


@router.post("/", response_model=TestProfileOut, status_code=201)
async def create_profile(body: TestProfileCreate):
  """Create a new test profile."""
  config_json = body.config.model_dump_json()
  agent_ids_str = ",".join(str(a) for a in body.agent_ids)
  with get_db() as conn:
    if body.cluster_id:
      cluster_row = conn.execute(
        "SELECT id FROM clusters "
        "WHERE id = ? AND COALESCE(deleted, 0) = 0",
        (body.cluster_id,),
      ).fetchone()
      if not cluster_row:
        raise HTTPException(
          status_code=404,
          detail=f"Cluster id={body.cluster_id} not found",
        )
    try:
      cursor = conn.execute(
        "INSERT INTO test_profiles "
        "(name, description, config_json, agent_ids, cluster_id) "
        "VALUES (?, ?, ?, ?, ?)",
        (body.name, body.description, config_json,
         agent_ids_str, body.cluster_id),
      )
    except Exception as error:
      if "UNIQUE" in str(error):
        raise HTTPException(
          status_code=409,
          detail=f"Profile '{body.name}' already exists",
        )
      raise
    row = conn.execute(
      "SELECT * FROM test_profiles WHERE id = ?",
      (cursor.lastrowid,),
    ).fetchone()
    return _row_to_profile(row, conn)


@router.put("/{profile_id}", response_model=TestProfileOut)
async def update_profile(profile_id: int, body: TestProfileUpdate):
  """Update an existing test profile."""
  with get_db() as conn:
    existing = conn.execute(
      "SELECT * FROM test_profiles WHERE id = ?", (profile_id,)
    ).fetchone()
    if not existing:
      raise HTTPException(
        status_code=404, detail="Profile not found",
      )

    name = body.name if body.name is not None else existing["name"]
    desc = (
      body.description
      if body.description is not None
      else existing["description"]
    )
    config_json = (
      body.config.model_dump_json()
      if body.config is not None
      else existing["config_json"]
    )
    existing_aids = ""
    try:
      existing_aids = existing["agent_ids"] or ""
    except (IndexError, KeyError):
      pass
    agent_ids_str = (
      ",".join(str(a) for a in body.agent_ids)
      if body.agent_ids is not None
      else existing_aids
    )

    existing_cid = None
    try:
      existing_cid = existing["cluster_id"]
    except (IndexError, KeyError):
      pass
    cluster_id = (
      body.cluster_id if body.cluster_id is not None
      else existing_cid
    )

    if cluster_id:
      cluster_row = conn.execute(
        "SELECT id FROM clusters "
        "WHERE id = ? AND COALESCE(deleted, 0) = 0",
        (cluster_id,),
      ).fetchone()
      if not cluster_row:
        raise HTTPException(
          status_code=404,
          detail=f"Cluster id={cluster_id} not found",
        )

    conn.execute(
      "UPDATE test_profiles "
      "SET name = ?, description = ?, config_json = ?, "
      "    agent_ids = ?, cluster_id = ?, "
      "    updated_at = datetime('now') "
      "WHERE id = ?",
      (name, desc, config_json, agent_ids_str,
       cluster_id, profile_id),
    )
    row = conn.execute(
      "SELECT * FROM test_profiles WHERE id = ?", (profile_id,)
    ).fetchone()
    return _row_to_profile(row, conn)


@router.delete("/{profile_id}", status_code=204)
async def delete_profile(profile_id: int):
  """Soft-delete a test profile by marking it as deleted.

  The row stays in the DB so foreign-key references from runs
  remain valid, but it is hidden from list and get endpoints.
  """
  with get_db() as conn:
    updated = conn.execute(
      "UPDATE test_profiles SET deleted = 1, "
      "updated_at = datetime('now') "
      "WHERE id = ? AND COALESCE(deleted, 0) = 0",
      (profile_id,),
    ).rowcount
  if not updated:
    raise HTTPException(
      status_code=404, detail="Profile not found",
    )
