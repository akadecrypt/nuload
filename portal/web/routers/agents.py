import asyncio
import hashlib
import json
import logging
import os
import time
from datetime import datetime, timezone
from typing import List

import math

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel

from portal.shared.db import get_db
from portal.shared.models import AgentCreate, AgentDeploy, AgentOut, AgentUpdate
from portal.taskman.services.agent_client import (
  AGENT_LOG_DIR,
  AGENT_LOG_FILE,
  DEFAULT_SSH_PASSWORD,
  DEFAULT_SSH_USER,
  deploy_agent_via_ssh,
  get_agent_status,
  get_agent_system,
  get_all_agents_status,
  ping_agent,
  update_agent_code,
)
from portal.taskman.services.agent_watchdog import get_watchdog_status

logger = logging.getLogger("nuload.agents")

_fleet_cache: dict = {"ts": 0.0, "data": None}
FLEET_CACHE_TTL = 4

EDITOR_PASS_HASH = hashlib.sha256(
  os.environ.get("NULOAD_EDITOR_PASS", "EditCode@2026").encode()
).hexdigest()

router = APIRouter()


def _row_to_agent(row) -> AgentOut:
  group = ""
  try:
    group = row["group_name"] or ""
  except (IndexError, KeyError):
    pass
  return AgentOut(
    id=row["id"],
    host=row["host"],
    port=row["port"],
    label=row["label"],
    group_name=group,
    status=row["status"],
    last_seen=row["last_seen"],
    created_at=row["created_at"],
  )


@router.get("/")
async def list_agents(
  page: int = Query(1, ge=1),
  per_page: int = Query(20, ge=1, le=100),
):
  """Return registered agents with pagination."""
  with get_db() as conn:
    total = conn.execute(
      "SELECT COUNT(*) AS cnt FROM agents"
    ).fetchone()["cnt"]
    rows = conn.execute(
      "SELECT * FROM agents ORDER BY created_at DESC "
      "LIMIT ? OFFSET ?",
      (per_page, (page - 1) * per_page),
    ).fetchall()
  return {
    "items": [_row_to_agent(row) for row in rows],
    "total": total,
    "page": page,
    "per_page": per_page,
    "pages": math.ceil(total / per_page) if total else 1,
  }


@router.get("/fleet-status")
async def fleet_status():
  """Return all agents with live status and system info in one call.

  Polls every online agent concurrently so the frontend only needs
  a single request instead of N+1.  Results are cached for a few
  seconds to avoid hammering agents on rapid page refreshes.
  """
  now = time.monotonic()
  if (
    _fleet_cache["data"] is not None
    and (now - _fleet_cache["ts"]) < FLEET_CACHE_TTL
  ):
    return _fleet_cache["data"]

  with get_db() as conn:
    rows = conn.execute(
      "SELECT * FROM agents ORDER BY created_at DESC"
    ).fetchall()

  agents = [dict(row) for row in rows]
  online_agents = [
    {"id": a["id"], "host": a["host"],
     "port": a["port"], "status": a["status"]}
    for a in agents
  ]

  live = await get_all_agents_status(online_agents)

  result = []
  for agent in agents:
    aid = agent["id"]
    info = live.get(aid, {})
    status_data = info.get("status_data")
    system_data = info.get("system_data")

    entry = _row_to_agent(
      next(r for r in rows if r["id"] == aid)
    ).model_dump()
    entry["live_status"] = status_data
    entry["system_info"] = system_data
    result.append(entry)

  _fleet_cache["ts"] = time.monotonic()
  _fleet_cache["data"] = result
  return result


@router.get("/groups")
async def list_groups():
  """Return all distinct group names used by agents.

  Returns:
    Dict with 'groups' list of unique non-empty group names.
  """
  with get_db() as conn:
    rows = conn.execute(
      "SELECT DISTINCT group_name FROM agents "
      "WHERE group_name IS NOT NULL AND group_name != '' "
      "ORDER BY group_name"
    ).fetchall()
  return {"groups": [r["group_name"] for r in rows]}


@router.patch("/{agent_id}", response_model=AgentOut)
async def update_agent(agent_id: int, body: AgentUpdate):
  """Update agent metadata (label, group).

  Args:
    agent_id: ID of the agent to update.
    body: Fields to update (only non-None fields are applied).

  Returns:
    Updated agent.
  """
  with get_db() as conn:
    row = conn.execute(
      "SELECT * FROM agents WHERE id = ?", (agent_id,)
    ).fetchone()
  if not row:
    raise HTTPException(status_code=404, detail="Agent not found")

  updates = []
  params = []
  if body.label is not None:
    updates.append("label = ?")
    params.append(body.label)
  if body.group_name is not None:
    updates.append("group_name = ?")
    params.append(body.group_name)

  if not updates:
    return _row_to_agent(row)

  params.append(agent_id)
  with get_db() as conn:
    conn.execute(
      f"UPDATE agents SET {', '.join(updates)} WHERE id = ?",
      params,
    )
    row = conn.execute(
      "SELECT * FROM agents WHERE id = ?", (agent_id,)
    ).fetchone()

  logger.info(
    f"Agent {agent_id} updated: label='{body.label}', "
    f"group='{body.group_name}'"
  )
  return _row_to_agent(row)


@router.post("/", response_model=AgentOut, status_code=201)
async def register_agent(body: AgentCreate):
  """Register a new agent host."""
  import asyncio
  logger.info(
    f"Registering agent {body.host}:{body.port} "
    f"label='{body.label}'"
  )
  is_online = False
  for attempt in range(6):
    is_online = await ping_agent(body.host, body.port)
    if is_online:
      break
    if attempt < 5:
      logger.info(
        f"Agent {body.host}:{body.port} not reachable yet, "
        f"retrying ({attempt + 1}/6)..."
      )
      await asyncio.sleep(3)
  status = "online" if is_online else "offline"
  logger.info(
    f"Agent {body.host}:{body.port} ping result: {status}"
  )
  now = (
    datetime.now(timezone.utc).isoformat() if is_online else None
  )

  with get_db() as conn:
    try:
      cursor = conn.execute(
        "INSERT INTO agents "
        "(host, port, label, group_name, status, last_seen) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        (body.host, body.port, body.label,
         body.group_name, status, now),
      )
    except Exception as err:
      if "UNIQUE" in str(err):
        logger.warning(
          f"Agent {body.host}:{body.port} already registered"
        )
        raise HTTPException(
          status_code=409,
          detail=f"Agent {body.host}:{body.port} already registered",
        )
      raise
    agent_id = cursor.lastrowid
    row = conn.execute(
      "SELECT * FROM agents WHERE id = ?", (agent_id,)
    ).fetchone()
  logger.info(
    f"Agent registered: id={agent_id}, "
    f"{body.host}:{body.port}, status={status}"
  )
  return _row_to_agent(row)


@router.get("/{agent_id}", response_model=AgentOut)
async def get_agent(agent_id: int):
  """Return a single agent by ID."""
  with get_db() as conn:
    row = conn.execute(
      "SELECT * FROM agents WHERE id = ?", (agent_id,)
    ).fetchone()
  if not row:
    raise HTTPException(status_code=404, detail="Agent not found")
  return _row_to_agent(row)


@router.get("/{agent_id}/workload")
async def get_agent_workload(agent_id: int):
  """Proxy the live workload status from the agent process."""
  with get_db() as conn:
    row = conn.execute(
      "SELECT * FROM agents WHERE id = ?", (agent_id,)
    ).fetchone()
  if not row:
    raise HTTPException(status_code=404, detail="Agent not found")

  status = await get_agent_status(row["host"], row["port"])
  if status is None:
    return {
      "reachable": False,
      "state": "unreachable",
      "elapsed_secs": 0,
      "operations": {},
      "errors": {},
      "known_keys": 0,
    }
  status["reachable"] = True
  return status


@router.get("/{agent_id}/system")
async def get_agent_system_info(agent_id: int):
  """Proxy system resource info from the agent."""
  with get_db() as conn:
    row = conn.execute(
      "SELECT * FROM agents WHERE id = ?", (agent_id,)
    ).fetchone()
  if not row:
    raise HTTPException(status_code=404, detail="Agent not found")

  info = await get_agent_system(row["host"], row["port"])
  if info is None:
    return {"reachable": False}
  info["reachable"] = True
  return info


def _summarize_report(report_json: str):
  """Return a compact summary dict from a raw report JSON string."""
  if not report_json:
    return None
  try:
    report = json.loads(report_json)
  except (json.JSONDecodeError, TypeError):
    return None
  if not isinstance(report, dict):
    return None
  ops = report.get("operations", {})
  return {
    "state": report.get("state", ""),
    "elapsed_secs": report.get("elapsed_secs", 0),
    "total_ops": sum(v.get("total", 0) for v in ops.values()),
    "total_pass": sum(v.get("pass", 0) for v in ops.values()),
    "total_fail": sum(v.get("fail", 0) for v in ops.values()),
    "total_errors": sum(report.get("errors", {}).values()),
    "bytes_written": report.get("bytes_written", 0),
    "bytes_read": report.get("bytes_read", 0),
    "known_keys": report.get("known_keys", 0),
  }


@router.get("/{agent_id}/runs")
async def get_agent_runs(agent_id: int):
  """Return all runs that have been executed on this agent."""
  with get_db() as conn:
    row = conn.execute(
      "SELECT id FROM agents WHERE id = ?", (agent_id,)
    ).fetchone()
    if not row:
      raise HTTPException(
        status_code=404, detail="Agent not found"
      )
    agent_id_str = str(agent_id)
    rows = conn.execute(
      """SELECT r.*, p.name AS profile_name
         FROM runs r
         LEFT JOIN test_profiles p ON r.profile_id = p.id
         WHERE r.agent_id = ?
            OR r.agent_ids LIKE ?
            OR r.agent_ids LIKE ?
            OR r.agent_ids LIKE ?
            OR r.agent_ids = ?
         ORDER BY r.created_at DESC""",
      (
        agent_id,
        agent_id_str + ",%",
        "%," + agent_id_str + ",%",
        "%," + agent_id_str,
        agent_id_str,
      ),
    ).fetchall()

  runs = []
  for r in rows:
    duration_secs = 3600
    try:
      duration_secs = r["duration_secs"] or 3600
    except (IndexError, KeyError):
      pass
    report_src = None
    try:
      report_src = r["final_report"] or r["last_report"]
    except (IndexError, KeyError):
      report_src = r["last_report"]
    runs.append({
      "id": r["id"],
      "profile_id": r["profile_id"],
      "profile_name": r["profile_name"] or "",
      "status": r["status"],
      "duration_secs": duration_secs,
      "started_at": r["started_at"],
      "stopped_at": r["stopped_at"],
      "error_message": r["error_message"],
      "last_report": _summarize_report(report_src),
      "created_at": r["created_at"],
    })
  return runs


@router.delete("/{agent_id}", status_code=204)
async def delete_agent(agent_id: int):
  """Remove an agent registration."""
  with get_db() as conn:
    row = conn.execute(
      "SELECT host, port FROM agents WHERE id = ?",
      (agent_id,),
    ).fetchone()
    deleted = conn.execute(
      "DELETE FROM agents WHERE id = ?", (agent_id,)
    ).rowcount
  if not deleted:
    raise HTTPException(status_code=404, detail="Agent not found")
  host_info = f"{row['host']}:{row['port']}" if row else "unknown"
  logger.info(f"Agent removed: id={agent_id}, {host_info}")


@router.post("/{agent_id}/ping", response_model=AgentOut)
async def ping(agent_id: int):
  """Check if an agent is reachable and update its status."""
  with get_db() as conn:
    row = conn.execute(
      "SELECT * FROM agents WHERE id = ?", (agent_id,)
    ).fetchone()
  if not row:
    raise HTTPException(status_code=404, detail="Agent not found")

  is_online = await ping_agent(row["host"], row["port"])
  now = datetime.now(timezone.utc).isoformat()
  new_status = "online" if is_online else "offline"

  with get_db() as conn:
    conn.execute(
      "UPDATE agents SET status=?, last_seen=? WHERE id=?",
      (new_status, now if is_online else row["last_seen"], agent_id),
    )
    row = conn.execute(
      "SELECT * FROM agents WHERE id = ?", (agent_id,)
    ).fetchone()
  return _row_to_agent(row)


@router.post("/deploy", response_model=AgentOut, status_code=201)
async def deploy_and_register(body: AgentDeploy):
  """Deploy agent to a remote host via SSH, then register it."""
  logger.info(
    f"Deploying agent to {body.host}:{body.port} "
    f"(ssh_user={body.ssh_user}, label='{body.label}')"
  )
  agent_dir = os.path.join(
    os.path.dirname(os.path.dirname(os.path.dirname(__file__))),
    "agent",
  )

  success = await deploy_agent_via_ssh(
    host=body.host,
    ssh_user=body.ssh_user,
    ssh_password=body.ssh_password,
    ssh_key_path=body.ssh_key_path,
    port=body.port,
    agent_source_dir=agent_dir,
  )
  if not success:
    logger.error(f"Deploy failed for {body.host}:{body.port}")
    raise HTTPException(
      status_code=500, detail="Agent deployment failed"
    )

  logger.info(
    f"Deploy succeeded for {body.host}:{body.port}, "
    f"verifying agent health..."
  )

  agent_body = AgentCreate(
    host=body.host, port=body.port,
    label=body.label, group_name=body.group_name,
  )
  return await register_agent(agent_body)


def _agent_source_dir() -> str:
  """Resolve the local agent/ source directory on the portal."""
  return os.path.join(
    os.path.dirname(os.path.dirname(os.path.dirname(__file__))),
    "agent",
  )


@router.post("/{agent_id}/update")
async def update_single_agent(agent_id: int):
  """Push latest agent code to a single agent and restart it."""
  with get_db() as conn:
    row = conn.execute(
      "SELECT * FROM agents WHERE id = ?", (agent_id,)
    ).fetchone()
  if not row:
    raise HTTPException(status_code=404, detail="Agent not found")

  result = await update_agent_code(
    host=row["host"],
    port=row["port"],
    agent_source_dir=_agent_source_dir(),
  )

  if not result["success"]:
    raise HTTPException(
      status_code=500,
      detail=f"Update failed: {result['error']}",
    )

  import asyncio
  is_online = False
  for attempt in range(6):
    await asyncio.sleep(3)
    is_online = await ping_agent(row["host"], row["port"])
    if is_online:
      break
    logger.info(
      f"Agent {row['host']}:{row['port']} not ready yet "
      f"after update ({attempt + 1}/6)"
    )

  now = datetime.now(timezone.utc).isoformat()
  new_status = "online" if is_online else "offline"
  with get_db() as conn:
    conn.execute(
      "UPDATE agents SET status=?, last_seen=? WHERE id=?",
      (new_status, now if is_online else row["last_seen"], agent_id),
    )

  result["status"] = new_status
  return result


@router.post("/update-all")
async def update_all_agents():
  """Push latest agent code to every registered agent."""
  with get_db() as conn:
    rows = conn.execute("SELECT * FROM agents").fetchall()

  if not rows:
    return {"results": [], "summary": "No agents registered"}

  import asyncio
  source_dir = _agent_source_dir()
  raw_results = await asyncio.gather(*[
    update_agent_code(
      host=row["host"], port=row["port"],
      agent_source_dir=source_dir,
    )
    for row in rows
  ], return_exceptions=True)

  results = []
  for row, raw in zip(rows, raw_results):
    result = raw if isinstance(raw, dict) else {
      "success": False, "error": str(raw),
    }
    result["agent_id"] = row["id"]
    result["label"] = row["label"]
    results.append(result)

  await asyncio.sleep(5)

  ping_results = await asyncio.gather(*[
    ping_agent(row["host"], row["port"]) for row in rows
  ])
  ok_count = 0
  now = datetime.now(timezone.utc).isoformat()
  for row, result, is_online in zip(rows, results, ping_results):
    new_status = "online" if is_online else "offline"
    with get_db() as conn:
      conn.execute(
        "UPDATE agents SET status=?, last_seen=? WHERE id=?",
        (
          new_status,
          now if is_online else row["last_seen"],
          row["id"],
        ),
      )
    result["status"] = new_status
    if result.get("success"):
      ok_count += 1

  return {
    "results": results,
    "summary": f"{ok_count}/{len(rows)} agents updated",
  }


_ALLOWED_EXTENSIONS = {".py", ".txt", ".cfg", ".ini", ".json", ".yml", ".yaml", ".toml", ".md"}


@router.get("/code/files")
async def list_agent_files():
  """List editable agent source files on the portal."""
  source_dir = _agent_source_dir()
  files = []
  for filename in sorted(os.listdir(source_dir)):
    filepath = os.path.join(source_dir, filename)
    if not os.path.isfile(filepath):
      continue
    ext = os.path.splitext(filename)[1].lower()
    if ext not in _ALLOWED_EXTENSIONS:
      continue
    stat = os.stat(filepath)
    files.append({
      "name": filename,
      "size": stat.st_size,
      "modified": datetime.fromtimestamp(
        stat.st_mtime, tz=timezone.utc
      ).isoformat(),
    })
  return {"files": files, "directory": "agent/"}


@router.get("/code/files/{filename}")
async def read_agent_file(filename: str):
  """Read the contents of a single agent source file."""
  source_dir = _agent_source_dir()
  safe_name = os.path.basename(filename)
  filepath = os.path.join(source_dir, safe_name)
  if not os.path.isfile(filepath):
    raise HTTPException(
      status_code=404, detail=f"File not found: {safe_name}"
    )
  ext = os.path.splitext(safe_name)[1].lower()
  if ext not in _ALLOWED_EXTENSIONS:
    raise HTTPException(
      status_code=403, detail="File type not editable"
    )
  with open(filepath, "r", encoding="utf-8") as fh:
    content = fh.read()
  return {"name": safe_name, "content": content}


class EditorPassBody(BaseModel):
  """Request body for editor password verification."""
  password: str


class FileSaveBody(BaseModel):
  """Request body for saving an agent file."""
  content: str
  editor_password: str


def _verify_editor_password(password: str):
  """Check the editor password and raise 403 if wrong."""
  if hashlib.sha256(password.encode()).hexdigest() != EDITOR_PASS_HASH:
    raise HTTPException(
      status_code=403,
      detail="Invalid editor password",
    )


@router.post("/code/verify-password")
async def verify_editor_password(body: EditorPassBody):
  """Verify the editor password without performing any write."""
  _verify_editor_password(body.password)
  return {"valid": True}


@router.put("/code/files/{filename}")
async def save_agent_file(filename: str, body: FileSaveBody):
  """Write updated content to an agent source file on the portal."""
  _verify_editor_password(body.editor_password)
  source_dir = _agent_source_dir()
  safe_name = os.path.basename(filename)
  filepath = os.path.join(source_dir, safe_name)
  ext = os.path.splitext(safe_name)[1].lower()
  if ext not in _ALLOWED_EXTENSIONS:
    raise HTTPException(
      status_code=403, detail="File type not editable"
    )
  with open(filepath, "w", encoding="utf-8") as fh:
    fh.write(body.content)
  stat = os.stat(filepath)
  return {
    "name": safe_name,
    "size": stat.st_size,
    "saved": True,
  }


def _ssh_service_action(
  host: str, port: int, action: str,
) -> dict:
  """Execute a service action on a remote agent via SSH.

  Args:
    host: Agent host IP.
    port: Agent port.
    action: One of 'start', 'stop', 'restart', 'status'.

  Returns:
    Dict with 'success', 'output', and optional 'error'.
  """
  import paramiko

  result = {
    "success": False,
    "action": action,
    "host": host,
    "port": port,
    "output": "",
    "error": None,
  }

  client = paramiko.SSHClient()
  client.set_missing_host_key_policy(paramiko.AutoAddPolicy())

  try:
    client.connect(
      hostname=host,
      username=DEFAULT_SSH_USER,
      password=DEFAULT_SSH_PASSWORD,
      timeout=15,
    )

    base_dir = f"/home/{DEFAULT_SSH_USER}/nuload-agent"
    svc_check = f"test -f {base_dir}/svc.sh && echo EXISTS"
    _, stdout, _ = client.exec_command(svc_check, timeout=10)
    has_svc = "EXISTS" in stdout.read().decode()

    if has_svc:
      cmd = f"cd {base_dir} && bash svc.sh {action}"
    elif action == "status":
      cmd = (
        f"pgrep -f 'uvicorn agent.main.*{port}' > /dev/null "
        f"&& echo '[agent] running on :{port}' "
        f"|| echo '[agent] stopped'"
      )
    elif action == "stop":
      cmd = (
        f"pkill -f 'uvicorn agent.main' 2>/dev/null; "
        f"sleep 1; echo '[agent] stopped'"
      )
    elif action in ("start", "restart"):
      cmd = (
        f"pkill -f 'uvicorn agent.main' 2>/dev/null; "
        f"sleep 2; "
        f"mkdir -p {base_dir}/{AGENT_LOG_DIR} && "
        f"cd {base_dir} && "
        f"nohup python3 -m uvicorn agent.main:app "
        f"--host 0.0.0.0 --port {port} "
        f"> {base_dir}/{AGENT_LOG_FILE} 2>&1 & "
        f"sleep 2; "
        f"pgrep -f 'uvicorn agent.main.*{port}' > /dev/null "
        f"&& echo '[agent] started on :{port}' "
        f"|| echo '[agent] FAILED to start'"
      )
    else:
      result["error"] = f"Unknown action: {action}"
      return result

    _, stdout, stderr = client.exec_command(cmd, timeout=30)
    exit_code = stdout.channel.recv_exit_status()
    output = stdout.read().decode().strip()
    err_output = stderr.read().decode().strip()

    result["output"] = output
    result["success"] = exit_code == 0

    if exit_code != 0 and err_output:
      result["error"] = err_output

    logger.info(
      f"Service {action} on {host}:{port}: "
      f"exit={exit_code}, output={output}"
    )

  except Exception as err:
    result["error"] = f"{type(err).__name__}: {err}"
    logger.error(
      f"Service {action} failed on {host}:{port}: "
      f"{result['error']}"
    )
  finally:
    client.close()

  return result


@router.post("/{agent_id}/service/{action}")
async def agent_service_control(agent_id: int, action: str):
  """Start, stop, restart, or check status of the agent process.

  Args:
    agent_id: ID of the agent.
    action: One of 'start', 'stop', 'restart', 'status'.

  Returns:
    Dict with action result and updated agent status.
  """
  if action not in ("start", "stop", "restart", "status"):
    raise HTTPException(
      status_code=400,
      detail=(
        f"Invalid action '{action}'. "
        f"Use: start, stop, restart, status"
      ),
    )

  with get_db() as conn:
    row = conn.execute(
      "SELECT * FROM agents WHERE id = ?", (agent_id,)
    ).fetchone()
  if not row:
    raise HTTPException(status_code=404, detail="Agent not found")

  loop = asyncio.get_running_loop()
  result = await loop.run_in_executor(
    None,
    _ssh_service_action,
    row["host"], row["port"], action,
  )

  if action in ("start", "restart") and result["success"]:
    await asyncio.sleep(3)
    is_online = await ping_agent(row["host"], row["port"])
    now = datetime.now(timezone.utc).isoformat()
    new_status = "online" if is_online else "offline"
    with get_db() as conn:
      conn.execute(
        "UPDATE agents SET status=?, last_seen=? WHERE id=?",
        (
          new_status,
          now if is_online else row["last_seen"],
          agent_id,
        ),
      )
    result["agent_status"] = new_status
  elif action == "stop" and result["success"]:
    with get_db() as conn:
      conn.execute(
        "UPDATE agents SET status='offline' WHERE id=?",
        (agent_id,),
      )
    result["agent_status"] = "offline"
  elif action == "status":
    is_online = await ping_agent(row["host"], row["port"])
    result["agent_status"] = "online" if is_online else "offline"

  return result


@router.get("/watchdog/status")
async def watchdog_status():
  """Return the current watchdog state for all tracked agents."""
  return get_watchdog_status()
