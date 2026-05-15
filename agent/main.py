"""NuLoad Agent -- standalone S3 load generator controlled via REST API."""
from __future__ import annotations

import logging
import threading
from typing import Optional

from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import PlainTextResponse
from prometheus_client import Gauge, generate_latest, CONTENT_TYPE_LATEST
from pydantic import BaseModel

from agent.config import WorkloadConfig
from agent.logging_setup import setup_agent_logging
from agent.s3_engine import WorkloadEngine
from agent.workflow_engine import WorkflowEngine as WFEngine

setup_agent_logging()
logger = logging.getLogger("nuload.agent")

app = FastAPI(
  title="NuLoad Agent",
  description="Standalone S3 load generator",
  version="0.2.0",
)

_engines: dict[int, WorkloadEngine] = {}
_engine_lock = threading.Lock()

_wf_engine: WFEngine | None = None
_wf_lock = threading.Lock()

agent_ops = Gauge(
  "nuload_agent_ops",
  "S3 operation counts on this agent",
  ["operation", "status"],
)
agent_latency = Gauge(
  "nuload_agent_latency_ms",
  "S3 operation latency on this agent",
  ["operation", "percentile"],
)

_IDLE_RESPONSE = {
  "state": "idle",
  "run_id": None,
  "elapsed_secs": 0,
  "operations": {},
  "errors": {},
  "known_keys": 0,
}


def _active_engines() -> dict[int, WorkloadEngine]:
  """Return engines that are not idle (running, initializing, etc.)."""
  return {
    rid: eng for rid, eng in _engines.items()
    if eng.state in ("running", "initializing")
  }


def _update_prometheus():
  """Sync engine stats into Prometheus gauges across all engines."""
  for engine in _engines.values():
    stats = engine.get_stats()
    for op_name, op_data in stats.get("operations", {}).items():
      agent_ops.labels(operation=op_name, status="total").set(
        op_data["total"]
      )
      agent_ops.labels(operation=op_name, status="pass").set(
        op_data["pass"]
      )
      agent_ops.labels(operation=op_name, status="fail").set(
        op_data["fail"]
      )
      for pct_key, pct_val in op_data.get("latency_ms", {}).items():
        agent_latency.labels(
          operation=op_name, percentile=pct_key
        ).set(pct_val)


@app.post("/start")
async def start_workload(config: WorkloadConfig):
  """Accept a workload config and begin executing S3 operations.

  Supports concurrent runs: rejects only if the same run_id is
  already active, not if other runs are running.
  """
  run_id = config.run_id
  ep_count = len(config.endpoints) if config.endpoints else 1
  logger.info(
    f"START request: run_id={run_id} | "
    f"portal={config.portal_url} | "
    f"endpoints={ep_count} | "
    f"concurrency={config.concurrency} | "
    f"duration={config.duration_secs}s | "
    f"buckets={config.num_buckets} | "
    f"obj_size={config.object_min_bytes}-{config.object_max_bytes}B | "
    f"ops=[put={config.operation_mix.put_object},"
    f"get={config.operation_mix.get_object},"
    f"head={config.operation_mix.head_object},"
    f"copy={config.operation_mix.copy_object},"
    f"list={config.operation_mix.list_objects},"
    f"del={config.operation_mix.delete_object},"
    f"mpu={config.operation_mix.multipart_upload}]"
  )
  with _engine_lock:
    existing = _engines.get(run_id)
    if existing is not None and existing.state in (
      "running", "initializing",
    ):
      logger.warning(
        f"Rejected START: run_id={run_id} already active "
        f"(state={existing.state})"
      )
      raise HTTPException(
        status_code=409,
        detail=f"Run {run_id} already active, stop it first",
      )
    engine = WorkloadEngine(config)
    _engines[run_id] = engine
    engine.start()

  active = _active_engines()
  logger.info(
    f"Workload ACCEPTED: run_id={run_id} "
    f"(total active engines: {len(active)})"
  )
  return {"status": "started", "run_id": run_id}


@app.post("/stop")
async def stop_workload(
  run_id: Optional[int] = Query(default=None),
):
  """Stop a running workload.

  Args:
    run_id: Specific run to stop. If omitted, stops ALL active engines.
  """
  logger.info(f"STOP request received (run_id={run_id})")
  with _engine_lock:
    if run_id is not None:
      engine = _engines.get(run_id)
      if engine is None or engine.state not in (
        "running", "initializing",
      ):
        state = engine.state if engine else "not found"
        logger.warning(
          f"Rejected STOP: run_id={run_id} state={state}"
        )
        raise HTTPException(
          status_code=400,
          detail=f"Run {run_id} is not active ({state})",
        )
      elapsed = engine.elapsed_secs
      engine.stop()
      logger.info(
        f"Workload STOPPED: run_id={run_id}, "
        f"elapsed={elapsed:.1f}s"
      )
      return {"status": "stopped", "run_id": run_id}

    active = _active_engines()
    if not active:
      raise HTTPException(
        status_code=400, detail="No workload running",
      )
    stopped_ids = []
    for rid, eng in active.items():
      eng.stop()
      stopped_ids.append(rid)
      logger.info(
        f"Workload STOPPED: run_id={rid}, "
        f"elapsed={eng.elapsed_secs:.1f}s"
      )
  return {"status": "stopped", "run_ids": stopped_ids}


@app.get("/status")
async def get_status(
  run_id: Optional[int] = Query(default=None),
):
  """Return current agent state and live stats.

  Args:
    run_id: If provided, return stats for that specific run only.
      If omitted, return backward-compatible single-engine response
      plus an 'engines' key listing all active engines.
  """
  if run_id is not None:
    engine = _engines.get(run_id)
    if engine is None:
      return dict(_IDLE_RESPONSE, run_id=run_id)
    _update_prometheus()
    return engine.get_stats()

  _update_prometheus()
  active = {
    rid: eng for rid, eng in _engines.items()
    if eng.state != "idle"
  }

  if not active:
    return dict(_IDLE_RESPONSE)

  engines_list = [eng.get_stats() for eng in active.values()]

  if len(active) == 1:
    primary = engines_list[0]
    primary["engines"] = engines_list
    return primary

  primary = engines_list[0]
  primary["engines"] = engines_list
  return primary


@app.get("/health")
async def health_check():
  """Simple health check endpoint."""
  active = _active_engines()
  if not active:
    return {"status": "ok", "state": "idle"}
  states = [eng.state for eng in active.values()]
  return {
    "status": "ok",
    "state": states[0] if len(states) == 1 else "running",
    "active_runs": len(active),
  }


@app.get("/system")
async def system_info():
  """Return host resource usage via psutil."""
  import platform

  import psutil

  vm = psutil.virtual_memory()
  du = psutil.disk_usage("/")
  net = psutil.net_io_counters()
  cpu_freq = psutil.cpu_freq()
  return {
    "hostname": platform.node(),
    "platform": platform.platform(),
    "cpu_count": psutil.cpu_count(),
    "cpu_freq_mhz": round(cpu_freq.current, 0) if cpu_freq else 0,
    "cpu_percent": psutil.cpu_percent(interval=0.5),
    "memory_total_gb": round(vm.total / (1024 ** 3), 1),
    "memory_used_gb": round(vm.used / (1024 ** 3), 1),
    "memory_percent": vm.percent,
    "disk_total_gb": round(du.total / (1024 ** 3), 1),
    "disk_used_gb": round(du.used / (1024 ** 3), 1),
    "disk_percent": du.percent,
    "net_bytes_sent": net.bytes_sent,
    "net_bytes_recv": net.bytes_recv,
  }


@app.get("/metrics")
async def prometheus_metrics():
  """Prometheus scrape endpoint for this agent."""
  _update_prometheus()
  return PlainTextResponse(
    content=generate_latest().decode("utf-8"),
    media_type=CONTENT_TYPE_LATEST,
  )


class WorkflowStartBody(BaseModel):
  """Request body for starting a workflow."""
  workflow_id: int
  portal_url: str = ""
  steps: list = []
  credentials: dict = {}


@app.post("/workflow/start")
async def start_workflow(body: WorkflowStartBody):
  """Accept a workflow definition and execute it."""
  global _wf_engine
  logger.info(
    f"WORKFLOW START request: workflow_id={body.workflow_id}, "
    f"steps={len(body.steps)}"
  )
  with _wf_lock:
    if _wf_engine is not None and _wf_engine.state == "running":
      logger.warning(
        f"Rejected WORKFLOW START: workflow "
        f"{_wf_engine.workflow_id} already running"
      )
      raise HTTPException(
        status_code=409,
        detail="A workflow is already running",
      )
    _wf_engine = WFEngine(
      workflow_id=body.workflow_id,
      portal_url=body.portal_url,
      steps=body.steps,
      credentials=body.credentials,
    )
    _wf_engine.start()
  logger.info(
    f"Workflow {body.workflow_id} STARTED with {len(body.steps)} steps"
  )
  return {"status": "started", "workflow_id": body.workflow_id}


@app.get("/workflow/status")
async def workflow_status():
  """Return current workflow execution status."""
  if _wf_engine is None:
    return {"state": "idle", "workflow_id": None}
  return _wf_engine.get_status()
