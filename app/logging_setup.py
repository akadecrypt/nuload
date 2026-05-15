"""Centralized logging configuration for the NuLoad Portal.

Two separate log files with automatic rotation:
  - portal.log  ->  general portal activity (clusters, agents, profiles,
                     workflows, dashboard, auth, DB, middleware, watchdog)
  - run.log     ->  run lifecycle (create, dispatch, stop, pause/resume,
                     reports, queue-poller, agent-client calls)
"""
import logging
import os
from logging.handlers import RotatingFileHandler

_LOG_FORMAT = (
  "%(asctime)s [%(name)s] %(levelname)s: %(message)s"
)
_DATE_FORMAT = "%Y-%m-%d %H:%M:%S"
_MAX_BYTES = 50 * 1024 * 1024  # 50 MB per file
_BACKUP_COUNT = 5

_RUN_LOGGERS = frozenset({
  "nuload.runs",
  "nuload.agent_client",
})

_PORTAL_LOGGERS = frozenset({
  "nuload.portal",
  "nuload.clusters",
  "nuload.cluster",
  "nuload.agents",
  "nuload.db",
  "nuload.dashboard",
  "nuload.workflows",
  "nuload.metrics",
  "nuload.watchdog",
})


def setup_portal_logging(log_dir: str = "") -> None:
  """Configure dual-file logging for the portal process.

  Args:
    log_dir: Directory to write log files into. Defaults to
      the nuload-objects project root (one level above app/).
  """
  if not log_dir:
    log_dir = os.path.join(
      os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
      "logs",
    )
  os.makedirs(log_dir, exist_ok=True)

  formatter = logging.Formatter(_LOG_FORMAT, datefmt=_DATE_FORMAT)

  portal_handler = RotatingFileHandler(
    os.path.join(log_dir, "portal.log"),
    maxBytes=_MAX_BYTES,
    backupCount=_BACKUP_COUNT,
  )
  portal_handler.setFormatter(formatter)
  portal_handler.setLevel(logging.INFO)

  run_handler = RotatingFileHandler(
    os.path.join(log_dir, "run.log"),
    maxBytes=_MAX_BYTES,
    backupCount=_BACKUP_COUNT,
  )
  run_handler.setFormatter(formatter)
  run_handler.setLevel(logging.INFO)

  console_handler = logging.StreamHandler()
  console_handler.setFormatter(formatter)
  console_handler.setLevel(logging.INFO)

  for name in _PORTAL_LOGGERS:
    lgr = logging.getLogger(name)
    lgr.setLevel(logging.INFO)
    lgr.addHandler(portal_handler)
    lgr.addHandler(console_handler)
    lgr.propagate = False

  for name in _RUN_LOGGERS:
    lgr = logging.getLogger(name)
    lgr.setLevel(logging.INFO)
    lgr.addHandler(run_handler)
    lgr.addHandler(console_handler)
    lgr.propagate = False

  logging.getLogger("httpx").setLevel(logging.WARNING)
  logging.getLogger("httpcore").setLevel(logging.WARNING)
  logging.getLogger("uvicorn.access").setLevel(logging.WARNING)

  root = logging.getLogger()
  root.setLevel(logging.INFO)
  if not root.handlers:
    root.addHandler(console_handler)

  portal_lgr = logging.getLogger("nuload.portal")
  portal_lgr.info(
    f"Logging initialized: portal.log + run.log -> {log_dir}"
  )
