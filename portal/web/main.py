"""NuLoad Portal -- web service (UI, auth, CRUD, proxy to taskman)."""
from __future__ import annotations

import logging
import time
from typing import Optional

import httpx
from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

from portal.shared.config import STATIC_DIR, TASKMAN_URL
from portal.shared.db import init_db
from portal.shared.logging_setup import setup_logging

setup_logging("nuload-portal")
logger = logging.getLogger("nuload-portal")

from portal.web.routers import (
  clusters, profiles, agents, dashboard, metrics,
)
from portal.web.routers.auth import get_current_user, router as auth_router

_PUBLIC_PATHS = frozenset({
  "/",
  "/api/auth/login",
  "/api/auth/check",
  "/api/auth/logout",
  "/metrics",
})

_PUBLIC_PREFIXES = (
  "/static/",
  "/docs",
  "/openapi",
  "/api/runs/{run_id}/report",
)

_TASKMAN_PREFIXES = (
  "/api/runs",
  "/api/workflows",
)

_taskman_client: Optional[httpx.AsyncClient] = None


def _get_taskman_client() -> httpx.AsyncClient:
  """Lazy singleton async HTTP client for taskman proxy."""
  global _taskman_client
  if _taskman_client is None or _taskman_client.is_closed:
    _taskman_client = httpx.AsyncClient(
      base_url=TASKMAN_URL,
      timeout=httpx.Timeout(120, connect=10),
    )
  return _taskman_client


app = FastAPI(
  title="NuLoad Portal",
  description="S3 Longevity & Load Test Portal for Nutanix Objects",
  version="1.0.0",
  lifespan=None,
)


@app.on_event("startup")
async def startup():
  """Initialize the database on startup."""
  init_db()


_SILENT_PREFIXES = ("/static/", "/docs", "/openapi", "/metrics")


@app.middleware("http")
async def logging_auth_and_proxy(request: Request, call_next):
  """Log requests, enforce auth, and proxy taskman routes."""
  path = request.url.path
  method = request.method
  start_ts = time.monotonic()

  if any(path.startswith(p) for p in _TASKMAN_PREFIXES):
    if path.startswith("/api/") and not _is_public(path):
      user = get_current_user(request)
      if not user:
        return JSONResponse(
          status_code=401,
          content={"detail": "Not authenticated"},
        )
    return await _proxy_to_taskman(request)

  response = None
  if path in _PUBLIC_PATHS:
    response = await call_next(request)
  elif any(path.startswith(p) for p in _PUBLIC_PREFIXES):
    response = await call_next(request)
  elif path.endswith("/report") and "/api/" in path:
    response = await call_next(request)
  elif path.startswith("/api/"):
    user = get_current_user(request)
    if not user:
      response = JSONResponse(
        status_code=401,
        content={"detail": "Not authenticated"},
      )
    else:
      response = await call_next(request)
  else:
    response = await call_next(request)

  elapsed_ms = (time.monotonic() - start_ts) * 1000
  if not any(path.startswith(p) for p in _SILENT_PREFIXES):
    status = response.status_code if response else 0
    if status >= 400:
      logger.warning(
        f"{method} {path} -> {status} ({elapsed_ms:.0f}ms)"
      )
    elif elapsed_ms > 2000:
      logger.warning(
        f"{method} {path} -> {status} SLOW ({elapsed_ms:.0f}ms)"
      )
    elif path.startswith("/api/"):
      logger.info(
        f"{method} {path} -> {status} ({elapsed_ms:.0f}ms)"
      )

  return response


def _is_public(path: str) -> bool:
  """Check if a path should skip authentication."""
  if path in _PUBLIC_PATHS:
    return True
  if any(path.startswith(p) for p in _PUBLIC_PREFIXES):
    return True
  if path.endswith("/report"):
    return True
  return False


async def _proxy_to_taskman(request: Request):
  """Forward a request to the taskman service and stream back."""
  client = _get_taskman_client()
  url = str(request.url).split(
    request.base_url.netloc, 1
  )[-1]
  if "://" in url:
    url = "/" + url.split("/", 3)[-1]

  body = await request.body()
  headers = dict(request.headers)
  headers.pop("host", None)

  try:
    resp = await client.request(
      method=request.method,
      url=request.url.path,
      params=dict(request.query_params),
      content=body if body else None,
      headers=headers,
    )
    return StreamingResponse(
      content=iter([resp.content]),
      status_code=resp.status_code,
      headers=dict(resp.headers),
      media_type=resp.headers.get("content-type"),
    )
  except httpx.ConnectError:
    return JSONResponse(
      status_code=502,
      content={"detail": "Task manager service unavailable"},
    )
  except Exception as err:
    logger.error(f"Proxy to taskman failed: {err}")
    return JSONResponse(
      status_code=502,
      content={"detail": f"Proxy error: {err}"},
    )


app.include_router(auth_router, tags=["auth"])
app.include_router(
  clusters.router, prefix="/api/clusters", tags=["clusters"]
)
app.include_router(
  profiles.router, prefix="/api/profiles", tags=["profiles"]
)
app.include_router(
  agents.router, prefix="/api/agents", tags=["agents"]
)
app.include_router(
  dashboard.router, prefix="/api/dashboard", tags=["dashboard"]
)
app.include_router(metrics.router, tags=["metrics"])

app.mount(
  "/static", StaticFiles(directory=str(STATIC_DIR)), name="static"
)


@app.get("/")
async def root():
  """Serve the main portal page."""
  return FileResponse(str(STATIC_DIR / "index.html"))
