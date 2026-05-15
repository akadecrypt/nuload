from __future__ import annotations

import threading
import time
from typing import Optional

import httpx
from fastapi import APIRouter, Query
from fastapi.responses import PlainTextResponse
from prometheus_client import CONTENT_TYPE_LATEST, generate_latest

from portal.shared.config import (
  CLUSTER_HEALTH_INTERVAL_SECS,
  CLUSTER_MONITOR_INTERVAL_SECS,
  METRICS_COLLECT_INTERVAL_SECS,
)
from portal.cluster_health.monitor import (
  auto_health_active_clusters,
  monitor_all_active_runs,
)
from portal.taskman.services.metrics_collector import collect_all_active_runs

router = APIRouter()

PROMETHEUS_URL = "http://localhost:9090"

_bg_thread_started = False
_lock = threading.Lock()

_prom_client: Optional[httpx.AsyncClient] = None


def _get_prom_client() -> httpx.AsyncClient:
  """Lazy singleton async HTTP client for Prometheus queries."""
  global _prom_client
  if _prom_client is None or _prom_client.is_closed:
    _prom_client = httpx.AsyncClient(
      base_url=PROMETHEUS_URL,
      timeout=httpx.Timeout(10, connect=5),
    )
  return _prom_client


_health_thread_running = False
_health_lock = threading.Lock()


def _run_health_in_thread():
  """Run auto_health_active_clusters in an isolated thread so it
  doesn't block the main collector loop."""
  global _health_thread_running
  try:
    auto_health_active_clusters()
  except Exception:
    pass
  finally:
    with _health_lock:
      _health_thread_running = False


def _background_collector():
  """Background thread that periodically collects S3 metrics,
  cluster fatals/crashes, and full cluster health probes."""
  global _health_thread_running
  metrics_tick = 0
  cluster_tick = 0
  health_tick = 0
  while True:
    time.sleep(1)
    metrics_tick += 1
    cluster_tick += 1
    health_tick += 1

    if metrics_tick >= METRICS_COLLECT_INTERVAL_SECS:
      metrics_tick = 0
      try:
        collect_all_active_runs()
      except Exception:
        pass

    if cluster_tick >= CLUSTER_MONITOR_INTERVAL_SECS:
      cluster_tick = 0
      try:
        monitor_all_active_runs()
      except Exception:
        pass

    if health_tick >= CLUSTER_HEALTH_INTERVAL_SECS:
      health_tick = 0
      with _health_lock:
        if _health_thread_running:
          continue
        _health_thread_running = True
      thread = threading.Thread(
        target=_run_health_in_thread, daemon=True,
      )
      thread.start()


def _ensure_bg_thread():
  """Start the background collector thread once."""
  global _bg_thread_started
  with _lock:
    if not _bg_thread_started:
      thread = threading.Thread(
        target=_background_collector, daemon=True,
      )
      thread.start()
      _bg_thread_started = True


@router.get("/metrics")
async def prometheus_metrics():
  """Prometheus scrape endpoint exposing all collected gauges."""
  _ensure_bg_thread()
  return PlainTextResponse(
    content=generate_latest().decode("utf-8"),
    media_type=CONTENT_TYPE_LATEST,
  )


@router.post("/api/metrics/collect")
async def trigger_collection():
  """Manually trigger a metrics collection cycle."""
  _ensure_bg_thread()
  collect_all_active_runs()
  monitor_all_active_runs()
  return {"status": "collected"}


@router.get("/api/prometheus/query_range")
async def prometheus_query_range(
  query: str = Query(...),
  start: str = Query(...),
  end: str = Query(...),
  step: str = Query(default="15s"),
):
  """Proxy Prometheus range queries for native chart rendering."""
  try:
    client = _get_prom_client()
    resp = await client.get(
      "/api/v1/query_range",
      params={
        "query": query, "start": start,
        "end": end, "step": step,
      },
    )
    return resp.json()
  except Exception as err:
    return {"status": "error", "error": str(err)}


@router.get("/api/prometheus/query")
async def prometheus_query(query: str = Query(...)):
  """Proxy instant Prometheus queries."""
  try:
    client = _get_prom_client()
    resp = await client.get(
      "/api/v1/query",
      params={"query": query},
    )
    return resp.json()
  except Exception as err:
    return {"status": "error", "error": str(err)}
