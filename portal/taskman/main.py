"""NuLoad Task Manager -- run lifecycle, dispatch, reports."""
import asyncio
import logging
import os
import socket
from contextlib import asynccontextmanager

from fastapi import FastAPI

from portal.shared.config import TASKMAN_PORT
from portal.shared.db import init_db
from portal.shared.logging_setup import setup_logging

setup_logging("nuload-taskman")
logger = logging.getLogger("nuload-taskman")

from portal.taskman.routers import runs, workflows
from portal.taskman.routers.runs import queue_poller
from portal.taskman.services.agent_watchdog import watchdog_loop


def _detect_portal_url() -> str:
  """Best-effort detection of the portal's callback URL for agents."""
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
  logger.info(
    f"Taskman started on :{TASKMAN_PORT}, "
    f"portal_url={portal_url}"
  )
  yield
  poller_task.cancel()
  watchdog_task.cancel()


app = FastAPI(
  title="NuLoad Task Manager",
  description="Run lifecycle management service",
  version="1.0.0",
  lifespan=lifespan,
)

app.include_router(
  runs.router, prefix="/api/runs", tags=["runs"]
)
app.include_router(
  workflows.router, prefix="/api/workflows", tags=["workflows"]
)


@app.get("/health")
async def health():
  """Health check for the process manager."""
  return {"status": "ok", "service": "nuload-taskman"}
