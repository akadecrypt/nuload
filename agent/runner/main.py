"""NuLoad Runner -- daemon that watches the spool directory and executes workloads.

Runs as a standalone process managed by nuload-ps.sh. Communicates with
the agent web service via JSON files in the spool directory.
"""
from __future__ import annotations

import json
import logging
import os
import threading
import time
from pathlib import Path
from typing import Optional

from agent.shared.config import SPOOL_DIR, WorkloadConfig
from agent.shared.logging_setup import setup_logging
from agent.runner.engine import WorkloadEngine
from agent.runner.workflow_engine import WorkflowEngine

setup_logging("nuload-runner")
logger = logging.getLogger("nuload-runner")

_engines: dict = {}
_engine_lock = threading.Lock()

_wf_engine: Optional[WorkflowEngine] = None
_wf_lock = threading.Lock()

_stop = threading.Event()


def _active_engines() -> dict:
  """Return engines that are not idle."""
  return {
    rid: eng for rid, eng in _engines.items()
    if eng.state in ("running", "initializing")
  }


def _handle_start(data: dict):
  """Handle a start command from the spool."""
  config = WorkloadConfig(**data)
  run_id = config.run_id
  ep_count = len(config.endpoints) if config.endpoints else 1

  logger.info(
    f"START: run_id={run_id} | "
    f"endpoints={ep_count} | "
    f"concurrency={config.concurrency} | "
    f"duration={config.duration_secs}s"
  )

  with _engine_lock:
    existing = _engines.get(run_id)
    if existing is not None and existing.state in (
      "running", "initializing",
    ):
      logger.warning(
        f"Rejected START: run_id={run_id} already active"
      )
      return
    engine = WorkloadEngine(config)
    _engines[run_id] = engine
    engine.start()

  active = _active_engines()
  logger.info(
    f"Workload ACCEPTED: run_id={run_id} "
    f"(total active: {len(active)})"
  )


def _handle_stop(data: dict):
  """Handle a stop command from the spool."""
  run_id = data.get("run_id")
  logger.info(f"STOP: run_id={run_id}")

  with _engine_lock:
    if run_id is not None:
      engine = _engines.get(run_id)
      if engine and engine.state in ("running", "initializing"):
        engine.stop()
        logger.info(f"Workload STOPPED: run_id={run_id}")
      return

    active = _active_engines()
    for rid, eng in active.items():
      eng.stop()
      logger.info(f"Workload STOPPED: run_id={rid}")


def _handle_workflow_start(data: dict):
  """Handle a workflow start command."""
  global _wf_engine
  wf_id = data.get("workflow_id", 0)
  logger.info(
    f"WORKFLOW START: workflow_id={wf_id}, "
    f"steps={len(data.get('steps', []))}"
  )
  with _wf_lock:
    if _wf_engine is not None and _wf_engine.state == "running":
      logger.warning("Rejected: workflow already running")
      return
    _wf_engine = WorkflowEngine(
      workflow_id=wf_id,
      portal_url=data.get("portal_url", ""),
      steps=data.get("steps", []),
      credentials=data.get("credentials", {}),
    )
    _wf_engine.start()


def _write_status():
  """Write the current runner status to the spool directory."""
  os.makedirs(str(SPOOL_DIR), exist_ok=True)
  status = {"engines": {}, "updated_at": time.time()}

  for rid, eng in _engines.items():
    status["engines"][str(rid)] = eng.get_stats()

  if _wf_engine:
    status["workflow"] = _wf_engine.get_status()

  status_file = str(SPOOL_DIR / "runner_status.json")
  tmp_file = status_file + ".tmp"
  with open(tmp_file, "w") as fh:
    json.dump(status, fh)
  os.replace(tmp_file, status_file)


def _process_spool():
  """Scan the spool directory for new commands and process them."""
  spool = Path(str(SPOOL_DIR))
  if not spool.exists():
    return

  for filepath in sorted(spool.glob("*.json")):
    if filepath.name == "runner_status.json":
      continue
    try:
      with open(filepath) as fh:
        data = json.load(fh)
      name = filepath.stem
      if name.startswith("start_"):
        _handle_start(data)
      elif name.startswith("stop_"):
        _handle_stop(data)
      elif name.startswith("workflow_start_"):
        _handle_workflow_start(data)
      else:
        logger.warning(f"Unknown spool command: {filepath.name}")
      filepath.unlink()
    except Exception as err:
      logger.error(f"Spool processing error for {filepath}: {err}")
      try:
        filepath.unlink()
      except OSError:
        pass


def _status_loop():
  """Background thread that periodically writes status."""
  while not _stop.is_set():
    try:
      _write_status()
    except Exception as err:
      logger.error(f"Status write error: {err}")
    _stop.wait(2)


def main():
  """Runner daemon entry point."""
  os.makedirs(str(SPOOL_DIR), exist_ok=True)
  logger.info(f"Runner daemon started, spool={SPOOL_DIR}")

  status_thread = threading.Thread(
    target=_status_loop, daemon=True,
  )
  status_thread.start()

  try:
    while not _stop.is_set():
      _process_spool()
      _stop.wait(1)
  except KeyboardInterrupt:
    logger.info("Runner daemon interrupted")
  finally:
    logger.info("Runner daemon shutting down")
    with _engine_lock:
      for rid, eng in _engines.items():
        if eng.state in ("running", "initializing"):
          eng.stop()
    _write_status()


if __name__ == "__main__":
  main()
