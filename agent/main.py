"""NuLoad Agent -- standalone S3 load generator controlled via REST API."""
from __future__ import annotations

import logging
import threading
import uuid

from fastapi import FastAPI, HTTPException
from fastapi.responses import PlainTextResponse
from prometheus_client import Gauge, generate_latest, CONTENT_TYPE_LATEST
from pydantic import BaseModel

from agent.config import WorkloadConfig
from agent.s3_engine import WorkloadEngine
from agent.workflow_engine import WorkflowEngine as WFEngine

logging.basicConfig(
  level=logging.INFO,
  format="%(asctime)s [%(name)s] %(levelname)s: %(message)s",
)
logger = logging.getLogger("nuload.agent")

app = FastAPI(
  title="NuLoad Agent",
  description="Standalone S3 load generator",
  version="0.1.0",
)

_engine: WorkloadEngine | None = None
_engine_lock = threading.Lock()
_run_token: str | None = None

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


def _update_prometheus():
  """Sync engine stats into Prometheus gauges."""
  if _engine is None:
    return
  stats = _engine.get_stats()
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

  Returns immediately -- bucket init and seeding run in a
  background thread. The engine state transitions from
  'initializing' to 'running' (or 'failed').
  """
  global _engine, _run_token
  logger.info(
    f"START request: run_id={config.run_id}, "
    f"endpoint={config.credentials.endpoint_url}, "
    f"concurrency={config.concurrency}, "
    f"duration={config.duration_secs}s, "
    f"buckets={config.num_buckets}, "
    f"obj_size={config.object_min_bytes}-{config.object_max_bytes}B"
  )
  with _engine_lock:
    if _engine is not None and _engine.state in (
      "running", "initializing",
    ):
      logger.warning(
        f"Rejected START: workload already active "
        f"(run_id={_engine.config.run_id}, "
        f"state={_engine.state})"
      )
      raise HTTPException(
        status_code=409,
        detail="Workload already running, stop it first",
      )
    _run_token = uuid.uuid4().hex[:12]
    _engine = WorkloadEngine(config)
    _engine.start()
  logger.info(
    f"Workload ACCEPTED: run_id={config.run_id}, "
    f"token={_run_token} (initializing in background)"
  )
  return {"status": "started", "token": _run_token}


@app.post("/stop")
async def stop_workload():
  """Stop the currently running workload."""
  global _engine
  run_id = _engine.config.run_id if _engine else None
  logger.info(f"STOP request received (current run_id={run_id})")
  with _engine_lock:
    if _engine is None or _engine.state not in (
      "running", "initializing",
    ):
      logger.warning(
        f"Rejected STOP: engine state is "
        f"'{_engine.state if _engine else 'None'}'"
      )
      raise HTTPException(
        status_code=400, detail="No workload running"
      )
    elapsed = _engine.elapsed_secs
    _engine.stop()
  logger.info(
    f"Workload STOPPED: run_id={run_id}, "
    f"elapsed={elapsed:.1f}s"
  )
  return {"status": "stopped"}


@app.get("/status")
async def get_status():
  """Return current agent state and live stats."""
  if _engine is None:
    return {
      "state": "idle",
      "run_id": None,
      "elapsed_secs": 0,
      "operations": {},
      "errors": {},
      "known_keys": 0,
    }
  _update_prometheus()
  return _engine.get_stats()


@app.get("/health")
async def health_check():
  """Simple health check endpoint."""
  return {
    "status": "ok",
    "state": _engine.state if _engine else "idle",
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
