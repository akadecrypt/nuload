"""NuLoad Agent Web -- lightweight HTTP API that delegates to runner via IPC.

Always alive on :9100. The portal talks to this service.
Run management is delegated to the runner service via JSON file drops
in the spool directory.
"""
from __future__ import annotations

import json
import logging
import os
import time
from typing import Optional

from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import PlainTextResponse
from prometheus_client import Gauge, generate_latest, CONTENT_TYPE_LATEST

from agent.shared.config import (
  AGENT_PORT,
  SPOOL_DIR,
  WorkloadConfig,
)
from agent.shared.logging_setup import setup_logging

setup_logging("nuload-agent")
logger = logging.getLogger("nuload-agent")

app = FastAPI(
  title="NuLoad Agent",
  description="Agent web API -- delegates to runner via IPC",
  version="1.0.0",
)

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


def _ensure_spool():
  """Ensure the spool directory exists."""
  os.makedirs(str(SPOOL_DIR), exist_ok=True)


def _write_spool(run_id: int, action: str, data: dict):
  """Write an IPC command to the spool directory for the runner."""
  _ensure_spool()
  filename = f"{action}_{run_id}_{int(time.time() * 1000)}.json"
  filepath = str(SPOOL_DIR / filename)
  with open(filepath, "w") as fh:
    json.dump(data, fh)
  logger.info(f"IPC: wrote {filepath}")


def _read_runner_status() -> dict:
  """Read the runner's status file from the spool directory."""
  status_file = str(SPOOL_DIR / "runner_status.json")
  if not os.path.exists(status_file):
    return {}
  try:
    with open(status_file) as fh:
      return json.load(fh)
  except (json.JSONDecodeError, OSError):
    return {}


@app.on_event("startup")
async def startup():
  """Ensure spool directory exists on startup."""
  _ensure_spool()
  logger.info(f"Agent web service started on :{AGENT_PORT}")


@app.post("/start")
async def start_workload(config: WorkloadConfig):
  """Accept a workload config and forward to the runner via IPC."""
  run_id = config.run_id
  ep_count = len(config.endpoints) if config.endpoints else 1
  logger.info(
    f"START request: run_id={run_id} | "
    f"portal={config.portal_url} | "
    f"endpoints={ep_count} | "
    f"concurrency={config.concurrency} | "
    f"duration={config.duration_secs}s"
  )

  runner_status = _read_runner_status()
  engines = runner_status.get("engines", {})
  active = {
    rid: eng for rid, eng in engines.items()
    if eng.get("state") in ("running", "initializing")
  }
  if str(run_id) in active:
    raise HTTPException(
      status_code=409,
      detail=f"Run {run_id} already active, stop it first",
    )

  _write_spool(run_id, "start", config.model_dump())
  logger.info(
    f"Workload FORWARDED to runner: run_id={run_id} "
    f"(active engines: {len(active)})"
  )
  return {"status": "started", "run_id": run_id}


@app.post("/stop")
async def stop_workload(
  run_id: Optional[int] = Query(default=None),
):
  """Forward a stop command to the runner."""
  logger.info(f"STOP request received (run_id={run_id})")
  _write_spool(
    run_id or 0, "stop",
    {"run_id": run_id},
  )
  return {"status": "stopped", "run_id": run_id}


@app.get("/status")
async def get_status(
  run_id: Optional[int] = Query(default=None),
):
  """Return agent status from the runner's status file."""
  runner_status = _read_runner_status()

  if not runner_status:
    return dict(_IDLE_RESPONSE)

  engines = runner_status.get("engines", {})

  if run_id is not None:
    engine_data = engines.get(str(run_id))
    if not engine_data:
      return dict(_IDLE_RESPONSE, run_id=run_id)
    return engine_data

  active = {
    rid: eng for rid, eng in engines.items()
    if eng.get("state") not in ("idle", None)
  }

  if not active:
    return dict(_IDLE_RESPONSE)

  engines_list = list(active.values())
  if len(engines_list) == 1:
    primary = engines_list[0]
    primary["engines"] = engines_list
    return primary

  primary = engines_list[0]
  primary["engines"] = engines_list
  return primary


@app.get("/health")
async def health_check():
  """Simple health check endpoint."""
  runner_status = _read_runner_status()
  engines = runner_status.get("engines", {})
  active = sum(
    1 for eng in engines.values()
    if eng.get("state") in ("running", "initializing")
  )
  if active == 0:
    return {"status": "ok", "state": "idle"}
  return {
    "status": "ok",
    "state": "running",
    "active_runs": active,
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
  return PlainTextResponse(
    content=generate_latest().decode("utf-8"),
    media_type=CONTENT_TYPE_LATEST,
  )


@app.post("/workflow/start")
async def start_workflow(body: dict):
  """Forward workflow start to the runner."""
  wf_id = body.get("workflow_id", 0)
  logger.info(
    f"WORKFLOW START forwarded: workflow_id={wf_id}"
  )
  _write_spool(wf_id, "workflow_start", body)
  return {"status": "started", "workflow_id": wf_id}


@app.get("/workflow/status")
async def workflow_status():
  """Return current workflow status from runner."""
  runner_status = _read_runner_status()
  return runner_status.get(
    "workflow", {"state": "idle", "workflow_id": None},
  )
