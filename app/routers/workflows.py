"""Workflow CRUD and execution endpoints."""
import json
import logging
import socket
from datetime import datetime, timezone
from typing import List

import httpx
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from app.db import get_db
from app.models import (
  WorkflowCreate,
  WorkflowExecute,
  WorkflowOut,
  WorkflowStepReport,
)
from app.services.agent_client import get_agent_status

router = APIRouter()
logger = logging.getLogger("nuload.workflows")


def _row_to_workflow(row) -> WorkflowOut:
  """Convert a DB row to WorkflowOut."""
  steps = []
  try:
    steps = json.loads(row["steps_json"])
  except (json.JSONDecodeError, TypeError):
    pass
  last_result = None
  if row["last_result"]:
    try:
      last_result = json.loads(row["last_result"])
    except (json.JSONDecodeError, TypeError):
      pass
  return WorkflowOut(
    id=row["id"],
    name=row["name"],
    description=row["description"] or "",
    steps=steps,
    status=row["status"],
    last_result=last_result,
    created_at=row["created_at"],
    updated_at=row["updated_at"],
  )


@router.get("/", response_model=List[WorkflowOut])
async def list_workflows():
  """Return all workflows."""
  with get_db() as conn:
    conn.execute(
      "UPDATE workflows SET status='idle' WHERE status='draft'"
    )
    rows = conn.execute(
      "SELECT * FROM workflows ORDER BY updated_at DESC"
    ).fetchall()
  return [_row_to_workflow(row) for row in rows]


@router.post("/", response_model=WorkflowOut, status_code=201)
async def create_workflow(body: WorkflowCreate):
  """Create a new workflow."""
  steps_json = json.dumps(
    [s.model_dump() for s in body.steps]
  )
  now = datetime.now(timezone.utc).isoformat()
  with get_db() as conn:
    cursor = conn.execute(
      "INSERT INTO workflows "
      "(name, description, steps_json, status, created_at, updated_at)"
      " VALUES (?, ?, ?, 'idle', ?, ?)",
      (body.name, body.description, steps_json, now, now),
    )
    row = conn.execute(
      "SELECT * FROM workflows WHERE id = ?",
      (cursor.lastrowid,),
    ).fetchone()
  return _row_to_workflow(row)


@router.get("/{wf_id}", response_model=WorkflowOut)
async def get_workflow(wf_id: int):
  """Return a single workflow."""
  with get_db() as conn:
    row = conn.execute(
      "SELECT * FROM workflows WHERE id = ?", (wf_id,)
    ).fetchone()
  if not row:
    raise HTTPException(status_code=404, detail="Workflow not found")
  return _row_to_workflow(row)


@router.put("/{wf_id}", response_model=WorkflowOut)
async def update_workflow(wf_id: int, body: WorkflowCreate):
  """Update an existing workflow."""
  steps_json = json.dumps(
    [s.model_dump() for s in body.steps]
  )
  now = datetime.now(timezone.utc).isoformat()
  with get_db() as conn:
    row = conn.execute(
      "SELECT status FROM workflows WHERE id = ?", (wf_id,)
    ).fetchone()
    new_status = 'idle' if not row or row['status'] != 'running' else 'running'
    updated = conn.execute(
      "UPDATE workflows SET name=?, description=?, "
      "steps_json=?, status=?, updated_at=? WHERE id=?",
      (body.name, body.description, steps_json, new_status, now, wf_id),
    ).rowcount
    if not updated:
      raise HTTPException(
        status_code=404, detail="Workflow not found"
      )
    row = conn.execute(
      "SELECT * FROM workflows WHERE id = ?", (wf_id,)
    ).fetchone()
  return _row_to_workflow(row)


@router.delete("/{wf_id}", status_code=204)
async def delete_workflow(wf_id: int):
  """Delete a workflow."""
  with get_db() as conn:
    deleted = conn.execute(
      "DELETE FROM workflows WHERE id = ?", (wf_id,)
    ).rowcount
  if not deleted:
    raise HTTPException(status_code=404, detail="Workflow not found")


@router.post("/{wf_id}/execute", response_model=WorkflowOut)
async def execute_workflow(wf_id: int, body: WorkflowExecute):
  """Send a workflow to an agent for execution."""

  with get_db() as conn:
    wf_row = conn.execute(
      "SELECT * FROM workflows WHERE id = ?", (wf_id,)
    ).fetchone()
  if not wf_row:
    raise HTTPException(
      status_code=404, detail="Workflow not found"
    )

  with get_db() as conn:
    agent_row = conn.execute(
      "SELECT * FROM agents WHERE id = ?", (body.agent_id,)
    ).fetchone()
  if not agent_row:
    raise HTTPException(
      status_code=404, detail="Agent not found"
    )

  host = agent_row["host"]
  port = agent_row["port"]

  status = await get_agent_status(host, port)
  if status and status.get("state") == "running":
    raise HTTPException(
      status_code=409,
      detail=f"Agent {host}:{port} is busy running a workload",
    )

  steps = json.loads(wf_row["steps_json"])

  portal_url = f"http://{agent_row['host']}:8000"
  try:
    local_ip = socket.gethostbyname(socket.gethostname())
    portal_url = f"http://{local_ip}:8000"
  except Exception:
    pass

  payload = {
    "workflow_id": wf_id,
    "portal_url": portal_url,
    "steps": steps,
    "credentials": {
      "endpoint_url": body.endpoint_url,
      "access_key": body.access_key,
      "secret_key": body.secret_key,
      "use_ssl": body.use_ssl,
    },
  }

  try:
    async with httpx.AsyncClient(
      timeout=httpx.Timeout(30, connect=10),
    ) as client:
      resp = await client.post(
        f"http://{host}:{port}/workflow/start",
        json=payload,
      )
    if resp.status_code != 200:
      detail = resp.json().get("detail", resp.text)
      raise HTTPException(
        status_code=502,
        detail=f"Agent refused workflow: {detail}",
      )
  except httpx.HTTPError as err:
    raise HTTPException(
      status_code=502,
      detail=f"Cannot reach agent: {err}",
    )

  initial_result = {
    "agent_host": host,
    "agent_port": port,
    "status": "running",
    "steps": [
      {"step_id": s["id"], "status": "pending"}
      for s in steps
    ],
  }
  now = datetime.now(timezone.utc).isoformat()
  with get_db() as conn:
    conn.execute(
      "UPDATE workflows SET status='running', "
      "last_result=?, updated_at=? WHERE id=?",
      (json.dumps(initial_result), now, wf_id),
    )
    row = conn.execute(
      "SELECT * FROM workflows WHERE id = ?", (wf_id,)
    ).fetchone()
  return _row_to_workflow(row)


@router.post("/{wf_id}/report")
async def receive_step_report(
  wf_id: int, report: WorkflowStepReport,
):
  """Receive a per-step progress report from the agent."""
  with get_db() as conn:
    row = conn.execute(
      "SELECT * FROM workflows WHERE id = ?", (wf_id,)
    ).fetchone()
    if not row:
      raise HTTPException(
        status_code=404, detail="Workflow not found"
      )

    existing = {}
    if row["last_result"]:
      try:
        existing = json.loads(row["last_result"])
      except (json.JSONDecodeError, TypeError):
        pass

    step_results = existing.get("steps", [])
    for step in step_results:
      if step["step_id"] == report.step_id:
        step["status"] = report.status
        step["message"] = report.message
        step["elapsed_ms"] = report.elapsed_ms
        step["result"] = report.result
        break

    all_done = all(
      s.get("status") in ("passed", "failed", "skipped")
      for s in step_results
    )
    any_failed = any(
      s.get("status") == "failed" for s in step_results
    )

    if all_done:
      existing["status"] = "failed" if any_failed else "completed"
      wf_status = "failed" if any_failed else "completed"
    else:
      existing["status"] = "running"
      wf_status = "running"

    existing["steps"] = step_results
    now = datetime.now(timezone.utc).isoformat()
    conn.execute(
      "UPDATE workflows SET last_result=?, status=?, "
      "updated_at=? WHERE id=?",
      (json.dumps(existing), wf_status, now, wf_id),
    )
  return {"status": "accepted"}
