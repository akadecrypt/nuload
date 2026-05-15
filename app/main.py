import asyncio
import logging
import os
import time
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from app.config import STATIC_DIR
from app.db import init_db
from app.logging_setup import setup_portal_logging
from app.routers import (
  clusters, dashboard, tests, runs, metrics, agents, workflows,
)
from app.routers.auth import get_current_user, router as auth_router
from app.routers.runs import queue_poller
from app.services.agent_watchdog import watchdog_loop

setup_portal_logging()
logger = logging.getLogger("nuload.portal")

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


def _detect_portal_url() -> str:
  """Best-effort detection of the portal's callback URL for agents."""
  import socket
  host = os.environ.get("PORTAL_HOST", "")
  port = os.environ.get("PORTAL_PORT", "8000")
  if not host:
    try:
      host = socket.gethostbyname(socket.gethostname())
    except Exception:
      host = "127.0.0.1"
  return f"http://{host}:{port}"


@asynccontextmanager
async def lifespan(application: FastAPI):
  """Initialize the database and start background tasks on startup."""
  init_db()
  portal_url = _detect_portal_url()
  poller_task = asyncio.create_task(queue_poller(portal_url))
  watchdog_task = asyncio.create_task(watchdog_loop())
  yield
  poller_task.cancel()
  watchdog_task.cancel()


app = FastAPI(
  title="NuLoad Objects",
  description="S3 Longevity & Load Test Portal for Nutanix Objects",
  version="0.4.0",
  lifespan=lifespan,
)


_SILENT_PREFIXES = ("/static/", "/docs", "/openapi", "/metrics")


@app.middleware("http")
async def logging_and_auth_middleware(request: Request, call_next):
  """Log API requests and enforce authentication."""
  path = request.url.path
  method = request.method

  start_ts = time.monotonic()
  response = None

  if path in _PUBLIC_PATHS:
    response = await call_next(request)
  elif any(path.startswith(p) for p in _PUBLIC_PREFIXES):
    response = await call_next(request)
  elif path.endswith("/report") and (
    "/api/runs/" in path or "/api/workflows/" in path
  ):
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


app.include_router(auth_router, tags=["auth"])
app.include_router(
  clusters.router, prefix="/api/clusters", tags=["clusters"]
)
app.include_router(
  tests.router, prefix="/api/profiles", tags=["profiles"]
)
app.include_router(
  agents.router, prefix="/api/agents", tags=["agents"]
)
app.include_router(
  runs.router, prefix="/api/runs", tags=["runs"]
)
app.include_router(
  workflows.router, prefix="/api/workflows", tags=["workflows"]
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
