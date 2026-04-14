import asyncio
import json
import logging
from datetime import datetime, timezone
from typing import Dict, List, Optional, Set

import math

from fastapi import APIRouter, HTTPException, Query, Request

from app.db import get_db
from app.models import (
  ClusterConfig,
  RunAgentInfo,
  RunCreate,
  RunOut,
  RunReport,
  TestProfileConfig,
)
from app.services.agent_client import (
  get_agent_status,
  start_agent_workload,
  stop_agent_workload,
)

router = APIRouter()
logger = logging.getLogger("nuload.runs")


def _freeze_report(conn, run_id: int, report_json: str):
  """Snapshot the report into final_report exactly once.

  The IS NULL guard ensures a frozen report can never be overwritten.
  """
  conn.execute(
    "UPDATE runs SET final_report=? "
    "WHERE id=? AND final_report IS NULL",
    (report_json, run_id),
  )


def _aggregate_reports(agents_data: dict) -> dict:
  """Merge per-agent reports into a combined view.

  Args:
    agents_data: Dict keyed by agent host, values are report dicts.

  Returns:
    Combined report with aggregated operations, errors, and latencies.
  """
  combined_ops: dict = {}
  combined_errors: dict = {}
  max_elapsed = 0.0
  total_bytes_written = 0
  total_bytes_read = 0
  total_keys = 0
  states: set = set()

  for _host, report in agents_data.items():
    if not isinstance(report, dict):
      continue
    elapsed = report.get("elapsed_secs", 0)
    max_elapsed = max(max_elapsed, elapsed)
    total_bytes_written += report.get("bytes_written", 0)
    total_bytes_read += report.get("bytes_read", 0)
    total_keys += report.get("known_keys", 0)
    states.add(report.get("state", "unknown"))

    for op_name, op_data in report.get("operations", {}).items():
      if op_name not in combined_ops:
        combined_ops[op_name] = {
          "total": 0, "pass": 0, "fail": 0,
          "latency_ms": {}, "_lat_src": [],
        }
      combo = combined_ops[op_name]
      combo["total"] += op_data.get("total", 0)
      combo["pass"] += op_data.get("pass", 0)
      combo["fail"] += op_data.get("fail", 0)
      lat = op_data.get("latency_ms", {})
      if lat:
        combo["_lat_src"].append(
          (op_data.get("total", 1), lat),
        )

    for err_type, count in report.get("errors", {}).items():
      combined_errors[err_type] = (
        combined_errors.get(err_type, 0) + count
      )

  for combo in combined_ops.values():
    sources = combo.pop("_lat_src", [])
    if not sources:
      continue
    merged = {}
    for key in ("min", "avg", "p50", "p95", "p99", "max"):
      vals = [
        (w, s.get(key, 0))
        for w, s in sources if s.get(key, 0) > 0
      ]
      if not vals:
        merged[key] = 0
        continue
      if key == "min":
        merged[key] = round(min(v for _, v in vals), 2)
      elif key in ("max", "p95", "p99"):
        merged[key] = round(max(v for _, v in vals), 2)
      else:
        total_w = sum(w for w, _ in vals) or 1
        merged[key] = round(
          sum(w * v for w, v in vals) / total_w, 2,
        )
    combo["latency_ms"] = merged

  if "running" in states or "initializing" in states:
    combined_state = "running"
  elif states <= {"idle"}:
    combined_state = "idle"
  elif states <= {"idle", "failed"}:
    combined_state = "partial_failure" if "idle" in states else "failed"
  elif states <= {"failed"}:
    combined_state = "failed"
  elif "stopping" in states:
    combined_state = "stopping"
  else:
    combined_state = next(iter(states), "unknown")

  return {
    "state": combined_state,
    "elapsed_secs": round(max_elapsed, 1),
    "operations": combined_ops,
    "errors": combined_errors,
    "bytes_written": total_bytes_written,
    "bytes_read": total_bytes_read,
    "known_keys": total_keys,
  }


def _parse_agent_ids(row) -> List[int]:
  """Extract agent_ids list from a DB row's comma-separated string."""
  try:
    ids_str = row["agent_ids"] or ""
    return [int(x) for x in ids_str.split(",") if x.strip()]
  except (IndexError, KeyError, ValueError):
    return []


def _bulk_resolve_agents(
  all_agent_ids: Set[int],
) -> Dict[int, RunAgentInfo]:
  """Resolve agent details for a batch of IDs in a single query."""
  if not all_agent_ids:
    return {}
  with get_db() as conn:
    placeholders = ",".join("?" * len(all_agent_ids))
    rows = conn.execute(
      f"SELECT id, host, port, label, group_name "
      f"FROM agents WHERE id IN ({placeholders})",
      list(all_agent_ids),
    ).fetchall()
  result = {}
  for ar in rows:
    group = ""
    try:
      group = ar["group_name"] or ""
    except (IndexError, KeyError):
      pass
    result[ar["id"]] = RunAgentInfo(
      id=ar["id"], host=ar["host"], port=ar["port"],
      label=ar["label"] or "", group_name=group,
    )
  return result


def _extract_run_summary(report_json: str) -> Optional[dict]:
  """Extract a lightweight summary from a run report JSON string.

  Returns a small dict with aggregated totals instead of the full
  report, keeping the list API response compact.
  """
  if not report_json:
    return None
  try:
    report = json.loads(report_json)
  except (json.JSONDecodeError, TypeError):
    return None
  if not isinstance(report, dict):
    return None

  ops = report.get("operations", {})
  total_ops = sum(v.get("total", 0) for v in ops.values())
  total_pass = sum(v.get("pass", 0) for v in ops.values())
  total_fail = sum(v.get("fail", 0) for v in ops.values())

  return {
    "state": report.get("state", ""),
    "elapsed_secs": report.get("elapsed_secs", 0),
    "total_ops": total_ops,
    "total_pass": total_pass,
    "total_fail": total_fail,
    "bytes_written": report.get("bytes_written", 0),
    "bytes_read": report.get("bytes_read", 0),
    "known_keys": report.get("known_keys", 0),
    "agents": list((report.get("agents") or {}).keys()),
  }


def _row_to_run(
  row,
  agent_lookup: Optional[dict] = None,
  summary_only: bool = False,
) -> RunOut:
  """Convert a DB row (with JOINed fields) to RunOut.

  Args:
    row: SQLite row with run + joined agent/profile columns.
    agent_lookup: Pre-resolved agent details keyed by ID.
    summary_only: If True, replace last_report with a compact summary.
  """
  last_report = None
  report_source = None
  try:
    report_source = row["final_report"] or row["last_report"]
  except (IndexError, KeyError):
    report_source = row["last_report"]

  if summary_only:
    last_report = _extract_run_summary(report_source)
  elif report_source:
    try:
      last_report = json.loads(report_source)
    except (json.JSONDecodeError, TypeError):
      pass

  agent_host = ""
  profile_name = ""
  try:
    agent_host = row["agent_host"]
  except (IndexError, KeyError):
    pass
  try:
    profile_name = row["profile_name"]
  except (IndexError, KeyError):
    pass

  duration_secs = 3600
  try:
    duration_secs = row["duration_secs"] or 3600
  except (IndexError, KeyError):
    pass

  agent_ids = _parse_agent_ids(row)

  agent_reports = {}
  if not summary_only and last_report and isinstance(
    last_report, dict
  ):
    agent_reports = last_report.get("agents", {})
    if agent_reports:
      agent_host = ", ".join(sorted(agent_reports.keys()))
  elif summary_only and last_report:
    agents_list = last_report.get("agents", [])
    if agents_list:
      agent_host = ", ".join(sorted(agents_list))

  agent_details = []
  if agent_ids and agent_lookup is not None:
    agent_details = [
      agent_lookup[aid] for aid in agent_ids
      if aid in agent_lookup
    ]
  elif agent_ids:
    agent_details = list(
      _bulk_resolve_agents(set(agent_ids)).values()
    )

  return RunOut(
    id=row["id"],
    profile_id=row["profile_id"],
    agent_id=row["agent_id"],
    agent_ids=agent_ids,
    status=row["status"],
    agent_host=agent_host,
    profile_name=profile_name,
    duration_secs=duration_secs,
    started_at=row["started_at"],
    stopped_at=row["stopped_at"],
    error_message=row["error_message"],
    last_report=last_report,
    agent_reports=agent_reports,
    agent_details=agent_details,
    created_at=row["created_at"],
  )


_RUNS_QUERY = """
  SELECT r.*,
         a.host AS agent_host,
         p.name AS profile_name
  FROM runs r
  LEFT JOIN agents a ON r.agent_id = a.id
  LEFT JOIN test_profiles p ON r.profile_id = p.id
"""


@router.get("/")
async def list_runs(
  summary: bool = False,
  page: int = Query(1, ge=1),
  per_page: int = Query(20, ge=1, le=100),
):
  """Return runs with pagination, most recent first.

  Args:
    summary: When True, return compact report summaries.
    page: Page number (1-indexed).
    per_page: Items per page (max 100).
  """
  with get_db() as conn:
    total = conn.execute(
      "SELECT COUNT(*) AS cnt FROM runs"
    ).fetchone()["cnt"]
    rows = conn.execute(
      f"{_RUNS_QUERY} ORDER BY r.created_at DESC "
      "LIMIT ? OFFSET ?",
      (per_page, (page - 1) * per_page),
    ).fetchall()

  all_ids: Set[int] = set()
  for row in rows:
    all_ids.update(_parse_agent_ids(row))
  agent_lookup = _bulk_resolve_agents(all_ids)

  items = [
    _row_to_run(row, agent_lookup, summary_only=summary)
    for row in rows
  ]
  return {
    "items": items,
    "total": total,
    "page": page,
    "per_page": per_page,
    "pages": math.ceil(total / per_page) if total else 1,
  }


@router.get("/counts")
async def run_counts():
  """Return lightweight status counts for dashboard badges."""
  with get_db() as conn:
    rows = conn.execute(
      "SELECT status, COUNT(*) as cnt FROM runs GROUP BY status"
    ).fetchall()
  counts = {r["status"]: r["cnt"] for r in rows}
  return {
    "total": sum(counts.values()),
    "running": counts.get("running", 0),
    "completed": counts.get("completed", 0),
    "stopped": counts.get("stopped", 0),
    "failed": counts.get("failed", 0),
    "queued": counts.get("queued", 0),
  }


@router.get("/{run_id}", response_model=RunOut)
async def get_run(run_id: int):
  """Return a single run by ID."""
  with get_db() as conn:
    row = conn.execute(
      f"{_RUNS_QUERY} WHERE r.id = ?", (run_id,)
    ).fetchone()
  if not row:
    raise HTTPException(status_code=404, detail="Run not found")
  return _row_to_run(row)


def _load_cluster_config(conn, cluster_id: int):
  """Load a ClusterConfig from the DB by cluster ID.

  Returns:
    ClusterConfig or None if not found.
  """
  if not cluster_id:
    return None
  row = conn.execute(
    "SELECT config_json FROM clusters WHERE id = ?",
    (cluster_id,),
  ).fetchone()
  if not row:
    return None
  return ClusterConfig(**json.loads(row["config_json"]))


def _build_agent_config(
  config: TestProfileConfig,
  run_id: int,
  portal_url: str,
  agent_host: str = "",
  cluster_cfg: ClusterConfig = None,
) -> dict:
  """Build the workload config dict sent to an agent.

  S3 connection details come from the linked Cluster when available,
  falling back to legacy fields in the profile config.

  Args:
    config: Test profile configuration.
    run_id: Portal run ID for report callbacks.
    portal_url: Base URL of the portal.
    agent_host: Host IP so the agent can self-identify in reports.
    cluster_cfg: Cluster config providing S3 endpoints/credentials.

  Returns:
    Config dict to POST to the agent's /start endpoint.
  """
  if cluster_cfg:
    endpoints = cluster_cfg.endpoints
    access_key = cluster_cfg.access_key
    secret_key = cluster_cfg.secret_key
    use_ssl = cluster_cfg.use_ssl
  else:
    endpoints = config.endpoints
    access_key = config.access_key
    secret_key = config.secret_key
    use_ssl = config.use_ssl

  raw_endpoint = endpoints[0] if endpoints else ""
  if raw_endpoint and "://" not in raw_endpoint:
    scheme = "https" if use_ssl else "http"
    raw_endpoint = f"{scheme}://{raw_endpoint}"
  return {
    "run_id": run_id,
    "portal_url": portal_url,
    "agent_host": agent_host,
    "credentials": {
      "access_key": access_key,
      "secret_key": secret_key,
      "endpoint_url": raw_endpoint,
      "use_ssl": use_ssl,
      "verify_ssl": False,
    },
    "bucket_prefix": config.bucket_prefix,
    "object_prefix": config.object_prefix,
    "num_buckets": config.num_buckets,
    "concurrency": config.concurrency,
    "duration_secs": int(config.duration_hours * 3600),
    "operation_mix": {
      "put_object": config.operation_mix.put_object,
      "get_object": config.operation_mix.get_object,
      "head_object": config.operation_mix.head_object,
      "copy_object": config.operation_mix.copy_object,
      "list_objects": config.operation_mix.list_objects,
      "delete_object": config.operation_mix.delete_object,
      "multipart_upload": config.operation_mix.multipart_upload,
    },
    "object_min_bytes": int(
      config.object_min_size_mb * 1024 * 1024,
    ),
    "object_max_bytes": int(
      config.object_max_size_mb * 1024 * 1024,
    ),
    "multipart_threshold_bytes": int(
      config.multipart_threshold_mb * 1024 * 1024,
    ),
    "multipart_chunk_bytes": int(
      config.multipart_chunk_mb * 1024 * 1024,
    ),
    "report_interval_secs": config.report_interval_secs,
    "ramp_up_secs": config.ramp_up_secs,
    "think_time_ms": config.think_time_ms,
  }


def _get_run_agent_ids(row) -> list:
  """Extract agent IDs list from a run row.

  Falls back to the single agent_id when agent_ids column is empty.
  """
  try:
    ids_str = row["agent_ids"] or ""
    ids = [int(x) for x in ids_str.split(",") if x.strip()]
    if ids:
      return ids
  except (IndexError, KeyError, ValueError):
    pass
  return [row["agent_id"]]


async def dispatch_run(
  run_id: int,
  profile_id: int,
  resolved_ids: List[int],
  portal_url: str,
):
  """Dispatch a run to its agents. Reused by create_run and the queue poller."""
  with get_db() as conn:
    profile_row = conn.execute(
      "SELECT config_json, cluster_id FROM test_profiles "
      "WHERE id = ?",
      (profile_id,),
    ).fetchone()
  if not profile_row:
    with get_db() as conn:
      conn.execute(
        "UPDATE runs SET status='failed', "
        "error_message='Profile deleted' WHERE id=?",
        (run_id,),
      )
    return

  config = TestProfileConfig(
    **json.loads(profile_row["config_json"])
  )

  cluster_cfg = None
  cluster_id = None
  try:
    cluster_id = profile_row["cluster_id"]
  except (IndexError, KeyError):
    pass
  if cluster_id:
    with get_db() as conn:
      cluster_cfg = _load_cluster_config(conn, cluster_id)

  agent_rows = []
  for aid in resolved_ids:
    with get_db() as conn:
      agent_row = conn.execute(
        "SELECT * FROM agents WHERE id = ?", (aid,)
      ).fetchone()
    if agent_row:
      agent_rows.append(agent_row)

  if not agent_rows:
    with get_db() as conn:
      conn.execute(
        "UPDATE runs SET status='failed', "
        "error_message='No valid agents found' WHERE id=?",
        (run_id,),
      )
    return

  async def _start_one(agent_row):
    host = agent_row["host"]
    port = agent_row["port"]
    agent_config = _build_agent_config(
      config, run_id, portal_url, host,
      cluster_cfg=cluster_cfg,
    )
    try:
      await start_agent_workload(host, port, agent_config)
      return None
    except Exception as error:
      logger.error(
        f"Failed to start on {host}:{port}: {error}"
      )
      return f"{host}: {error}"

  results = await asyncio.gather(*[
    _start_one(row) for row in agent_rows
  ])
  errors = [e for e in results if e is not None]

  now = datetime.now(timezone.utc).isoformat()
  started_count = len(agent_rows) - len(errors)
  if errors and len(errors) == len(agent_rows):
    logger.error(
      f"Run {run_id} FAILED: all {len(agent_rows)} agents "
      f"failed to start: {errors}"
    )
    with get_db() as conn:
      conn.execute(
        "UPDATE runs SET status='failed', error_message=? "
        "WHERE id=?",
        ("; ".join(errors), run_id),
      )
  else:
    logger.info(
      f"Run {run_id} STARTED: {started_count}/{len(agent_rows)} "
      f"agents running, profile_id={profile_id}, "
      f"duration={int(config.duration_hours * 3600)}s"
    )
    with get_db() as conn:
      conn.execute(
        "UPDATE runs SET status='running', started_at=? "
        "WHERE id=?",
        (now, run_id),
      )
      if errors:
        logger.warning(
          f"Run {run_id}: partial failures: {errors}"
        )
        conn.execute(
          "UPDATE runs SET error_message=? WHERE id=?",
          ("; ".join(errors), run_id),
        )


async def queue_poller(portal_url: str):
  """Background FIFO dispatcher for queued runs.

  Checks every 10 seconds for the oldest queued run, verifies its
  agents are idle, and dispatches it if possible.
  """
  logger.info("Run queue poller started")
  while True:
    await asyncio.sleep(10)
    try:
      with get_db() as conn:
        row = conn.execute(
          "SELECT id, profile_id, agent_ids, agent_id "
          "FROM runs WHERE status = 'queued' "
          "ORDER BY created_at ASC LIMIT 1"
        ).fetchone()
      if not row:
        continue

      run_id = row["id"]
      agent_ids = _get_run_agent_ids(row)

      agent_rows = []
      for aid in agent_ids:
        with get_db() as conn:
          ar = conn.execute(
            "SELECT host, port FROM agents WHERE id = ?", (aid,)
          ).fetchone()
        if ar:
          agent_rows.append(ar)

      if not agent_rows:
        with get_db() as conn:
          conn.execute(
            "UPDATE runs SET status='failed', "
            "error_message='Agents no longer exist' WHERE id=?",
            (run_id,),
          )
        continue

      statuses = await asyncio.gather(*[
        get_agent_status(r["host"], r["port"])
        for r in agent_rows
      ])
      busy = any(
        s and s.get("state") == "running"
        for s in statuses
      )
      if busy:
        continue

      logger.info(
        f"Queue poller: dispatching queued run {run_id}"
      )
      await dispatch_run(
        run_id, row["profile_id"], agent_ids, portal_url,
      )
    except Exception as exc:
      logger.error(f"Queue poller error: {exc}")


@router.post("/", status_code=201, response_model=RunOut)
async def create_run(body: RunCreate, request: Request):
  """Create a run from a profile. Queued automatically if agents are busy."""
  with get_db() as conn:
    profile_row = conn.execute(
      "SELECT * FROM test_profiles WHERE id = ?",
      (body.profile_id,),
    ).fetchone()
    if not profile_row:
      raise HTTPException(
        status_code=404, detail="Profile not found",
      )

  agent_ids_str = ""
  try:
    agent_ids_str = profile_row["agent_ids"] or ""
  except (IndexError, KeyError):
    pass
  resolved_ids = [
    int(x) for x in agent_ids_str.split(",") if x.strip()
  ]
  if not resolved_ids:
    raise HTTPException(
      status_code=400,
      detail="Profile has no agents assigned. Edit the profile first.",
    )

  config = TestProfileConfig(
    **json.loads(profile_row["config_json"])
  )
  duration_secs = int(config.duration_hours * 3600)
  portal_url = str(request.base_url).rstrip("/")

  logger.info(
    f"Creating run: profile_id={body.profile_id}, "
    f"agent_ids={resolved_ids}"
  )

  agent_rows = []
  for aid in resolved_ids:
    with get_db() as conn:
      agent_row = conn.execute(
        "SELECT * FROM agents WHERE id = ?", (aid,)
      ).fetchone()
    if not agent_row:
      raise HTTPException(
        status_code=404,
        detail=f"Agent id={aid} not found",
      )
    agent_rows.append(agent_row)

  statuses = await asyncio.gather(*[
    get_agent_status(r["host"], r["port"])
    for r in agent_rows
  ])
  busy_agents = [
    f"{r['host']}:{r['port']}"
    for r, s in zip(agent_rows, statuses)
    if s and s.get("state") == "running"
  ]

  ids_str = ",".join(str(a) for a in resolved_ids)

  if busy_agents:
    logger.info(
      f"Agents busy ({', '.join(busy_agents)}), "
      f"queuing run for profile {body.profile_id}"
    )
    with get_db() as conn:
      cursor = conn.execute(
        "INSERT INTO runs "
        "(profile_id, agent_id, agent_ids, status, duration_secs)"
        " VALUES (?, ?, ?, 'queued', ?)",
        (body.profile_id, resolved_ids[0], ids_str, duration_secs),
      )
      run_id = cursor.lastrowid
  else:
    with get_db() as conn:
      cursor = conn.execute(
        "INSERT INTO runs "
        "(profile_id, agent_id, agent_ids, status, duration_secs)"
        " VALUES (?, ?, ?, 'starting', ?)",
        (body.profile_id, resolved_ids[0], ids_str, duration_secs),
      )
      run_id = cursor.lastrowid
    await dispatch_run(
      run_id, body.profile_id, resolved_ids, portal_url,
    )

  with get_db() as conn:
    row = conn.execute(
      f"{_RUNS_QUERY} WHERE r.id = ?", (run_id,)
    ).fetchone()
  return _row_to_run(row)


@router.post("/{run_id}/stop", response_model=RunOut)
async def stop_run(run_id: int):
  """Stop a running workload across all its agents."""
  with get_db() as conn:
    row = conn.execute(
      f"{_RUNS_QUERY} WHERE r.id = ?", (run_id,)
    ).fetchone()
  if not row:
    raise HTTPException(status_code=404, detail="Run not found")
  if row["status"] == "queued":
    now = datetime.now(timezone.utc).isoformat()
    with get_db() as conn:
      conn.execute(
        "UPDATE runs SET status='cancelled', stopped_at=? "
        "WHERE id=?",
        (now, run_id),
      )
      result = conn.execute(
        f"{_RUNS_QUERY} WHERE r.id = ?", (run_id,)
      ).fetchone()
    return _row_to_run(result)

  if row["status"] not in ("running", "starting", "failed"):
    raise HTTPException(
      status_code=400,
      detail=f"Run is '{row['status']}', not stoppable",
    )

  agent_ids = _get_run_agent_ids(row)
  logger.info(
    f"Stopping run {run_id}: sending stop to "
    f"{len(agent_ids)} agent(s)"
  )
  agent_hosts = []
  for aid in agent_ids:
    with get_db() as conn:
      agent_row = conn.execute(
        "SELECT host, port FROM agents WHERE id = ?",
        (aid,),
      ).fetchone()
    if agent_row:
      agent_hosts.append((agent_row["host"], agent_row["port"]))

  async def _stop_one(host, port):
    try:
      await stop_agent_workload(host, port)
      logger.info(f"Run {run_id}: stop sent to {host}:{port}")
    except Exception as err:
      logger.warning(
        f"Run {run_id}: stop failed for {host}:{port}: {err}"
      )

  await asyncio.gather(*[
    _stop_one(h, p) for h, p in agent_hosts
  ])

  now = datetime.now(timezone.utc).isoformat()
  with get_db() as conn:
    current = conn.execute(
      "SELECT last_report FROM runs WHERE id = ?",
      (run_id,),
    ).fetchone()
    if current and current["last_report"]:
      _freeze_report(conn, run_id, current["last_report"])
    conn.execute(
      "UPDATE runs SET status='stopped', stopped_at=? "
      "WHERE id=?",
      (now, run_id),
    )
    row = conn.execute(
      f"{_RUNS_QUERY} WHERE r.id = ?", (run_id,)
    ).fetchone()
  logger.info(f"Run {run_id} STOPPED at {now}")
  return _row_to_run(row)


@router.post("/{run_id}/report")
async def receive_report(run_id: int, report: RunReport):
  """Receive a metrics report from an agent.

  Reports are keyed by agent_host and merged into a combined
  view stored in last_report.
  """
  with get_db() as conn:
    row = conn.execute(
      "SELECT id, status, last_report FROM runs WHERE id = ?",
      (run_id,),
    ).fetchone()
    if not row:
      raise HTTPException(
        status_code=404, detail="Run not found",
      )

    if row["status"] in ("completed", "stopped", "failed"):
      return {"status": "ignored", "reason": "run already finished"}

    existing = {}
    if row["last_report"]:
      try:
        existing = json.loads(row["last_report"])
      except (json.JSONDecodeError, TypeError):
        pass

    agent_host = report.agent_host or "unknown"
    report_data = report.model_dump()

    agents_data = existing.get("agents", {})
    agents_data[agent_host] = report_data

    combined = _aggregate_reports(agents_data)
    combined["agents"] = agents_data
    report_json = json.dumps(combined)

    new_status = row["status"]
    expected_count = len(_get_run_agent_ids(row))
    reported_count = len(agents_data)
    agent_states = [
      a.get("state", "unknown") for a in agents_data.values()
    ]
    running_agents = [s for s in agent_states if s in ("running", "initializing")]
    failed_agents = [s for s in agent_states if s == "failed"]
    idle_agents = [s for s in agent_states if s == "idle"]
    all_idle = all(s == "idle" for s in agent_states)
    all_reported = reported_count >= expected_count
    all_done = all(s in ("idle", "failed") for s in agent_states)
    any_failed = any(s == "failed" for s in agent_states)

    if all_idle and row["status"] == "running":
      new_status = "completed"
    elif all_done and all_reported and any_failed and row["status"] in (
      "running", "starting",
    ):
      init_errors = [
        f"{h}: {a.get('init_error', 'unknown')}"
        for h, a in agents_data.items()
        if a.get("state") == "failed"
      ]
      error_msg = "; ".join(init_errors)
      if idle_agents:
        new_status = "completed"
        error_msg = (
          f"{len(failed_agents)} agent(s) failed, "
          f"{len(idle_agents)} completed OK; " + error_msg
        )
      else:
        new_status = "failed"
      conn.execute(
        "UPDATE runs SET error_message=? WHERE id=?",
        (error_msg, run_id),
      )
    elif any_failed and running_agents and row["status"] in (
      "running", "starting",
    ):
      partial_errors = [
        f"{h}: {a.get('init_error', 'unknown')}"
        for h, a in agents_data.items()
        if a.get("state") == "failed"
      ]
      partial_msg = (
        f"{len(failed_agents)} agent(s) failed, "
        f"{len(running_agents)} still running; "
        + "; ".join(partial_errors)
      )
      conn.execute(
        "UPDATE runs SET error_message=? WHERE id=?",
        (partial_msg, run_id),
      )

    if (new_status == "running"
        and combined.get("elapsed_secs", 0) > 0):
      dur_row = conn.execute(
        "SELECT duration_secs FROM runs WHERE id = ?",
        (run_id,),
      ).fetchone()
      duration = (dur_row["duration_secs"] or 3600) if dur_row else 3600
      if combined["elapsed_secs"] >= duration + 60:
        new_status = "completed"

    if new_status != row["status"]:
      logger.info(
        f"Run {run_id} status change via report: "
        f"{row['status']} -> {new_status} "
        f"(agent={agent_host})"
      )

    stopped_clause = ""
    params: list = [report_json, new_status]
    if new_status == "completed":
      stopped_clause = ", stopped_at=?"
      params.append(
        datetime.now(timezone.utc).isoformat(),
      )
      _freeze_report(conn, run_id, report_json)
      logger.info(
        f"Run {run_id} COMPLETED via agent report "
        f"(all agents idle)"
      )
    params.append(run_id)
    conn.execute(
      f"UPDATE runs SET last_report=?, status=?"
      f"{stopped_clause} WHERE id=?",
      params,
    )
  return {"status": "accepted"}


@router.post("/{run_id}/refresh", response_model=RunOut)
async def refresh_run_status(run_id: int):
  """Poll all agents for current status and update the run."""
  with get_db() as conn:
    row = conn.execute(
      f"{_RUNS_QUERY} WHERE r.id = ?", (run_id,)
    ).fetchone()
  if not row:
    raise HTTPException(
      status_code=404, detail="Run not found",
    )
  if row["status"] != "running":
    return _row_to_run(row)

  agent_ids = _get_run_agent_ids(row)

  existing = {}
  if row["last_report"]:
    try:
      existing = json.loads(row["last_report"])
    except (json.JSONDecodeError, TypeError):
      pass

  agents_data = existing.get("agents", {})

  agent_info = []
  for aid in agent_ids:
    with get_db() as conn:
      agent_row = conn.execute(
        "SELECT host, port FROM agents WHERE id = ?",
        (aid,),
      ).fetchone()
    if agent_row:
      agent_info.append((agent_row["host"], agent_row["port"]))

  poll_results = await asyncio.gather(*[
    get_agent_status(h, p, use_cache=False)
    for h, p in agent_info
  ])

  polled_ok = 0
  polled_fail = 0
  for (host, port), status_data in zip(agent_info, poll_results):
    if not status_data:
      polled_fail += 1
      logger.warning(
        f"Run {run_id} refresh: agent {host}:{port} "
        f"unreachable"
      )
      continue

    polled_ok += 1
    agent_state = status_data.get("state", "unknown")
    agent_run_id = status_data.get("run_id")

    if agent_run_id == run_id:
      agents_data[host] = status_data
    elif agent_run_id is not None and agent_run_id != run_id:
      prev = agents_data.get(host, {})
      prev["state"] = "idle"
      agents_data[host] = prev
      logger.info(
        f"Run {run_id} refresh: {host} now on "
        f"different run {agent_run_id}, marking idle"
      )
    else:
      if agent_state == "idle":
        prev = agents_data.get(host, {})
        prev["state"] = "idle"
        agents_data[host] = prev

  agent_states = {
    h: d.get("state", "?")
    for h, d in agents_data.items()
  }
  logger.info(
    f"Run {run_id} refresh: polled={polled_ok} "
    f"failed={polled_fail}, states={agent_states}"
  )

  if agents_data:
    combined = _aggregate_reports(agents_data)
    combined["agents"] = agents_data
    report_json = json.dumps(combined)

    all_idle = all(
      a.get("state") == "idle"
      for a in agents_data.values()
    )
    all_done = all(
      a.get("state") in ("idle", "failed")
      for a in agents_data.values()
    )
    any_running = any(
      a.get("state") in ("running", "initializing")
      for a in agents_data.values()
    )
    if all_idle:
      new_status = "completed"
    elif all_done and not any_running:
      new_status = "completed"
    else:
      new_status = "running"

    if new_status == "running" and combined.get("elapsed_secs", 0) > 0:
      dur = row["duration_secs"] or 3600
      if combined["elapsed_secs"] >= dur + 60:
        new_status = "completed"
        logger.info(
          f"Run {run_id}: elapsed {combined['elapsed_secs']:.0f}s "
          f"> duration {dur}s + 60s buffer, auto-completing"
        )

    if new_status != row["status"]:
      logger.info(
        f"Run {run_id} status: {row['status']} -> {new_status}"
      )

    now = datetime.now(timezone.utc).isoformat()
    with get_db() as conn:
      updates = "last_report=?, status=?"
      params: list = [report_json, new_status]
      if new_status == "completed":
        updates += ", stopped_at=?"
        params.append(now)
        _freeze_report(conn, run_id, report_json)
        logger.info(
          f"Run {run_id} COMPLETED (all agents idle)"
        )
      params.append(run_id)
      conn.execute(
        f"UPDATE runs SET {updates} WHERE id=?", params,
      )

  with get_db() as conn:
    row = conn.execute(
      f"{_RUNS_QUERY} WHERE r.id = ?", (run_id,)
    ).fetchone()
  return _row_to_run(row)
