"""Centralized logging configuration for the NuLoad Agent.

Two separate log files with automatic rotation:
  - agent.log   ->  run-level lifecycle (start/stop requests, config
                     received, engine init, bucket creation, reports)
  - worker.log  ->  worker-level detail (endpoint calls, S3 operation
                     results, response codes, connection errors, retries)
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


def setup_agent_logging(log_dir: str = "") -> None:
  """Configure dual-file logging for the agent process.

  Args:
    log_dir: Directory to write log files into. Defaults to
      <agent-root>/../logs/.
  """
  if not log_dir:
    log_dir = os.path.join(
      os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
      "logs",
    )
  os.makedirs(log_dir, exist_ok=True)

  formatter = logging.Formatter(_LOG_FORMAT, datefmt=_DATE_FORMAT)

  agent_handler = RotatingFileHandler(
    os.path.join(log_dir, "agent.log"),
    maxBytes=_MAX_BYTES,
    backupCount=_BACKUP_COUNT,
  )
  agent_handler.setFormatter(formatter)
  agent_handler.setLevel(logging.INFO)

  worker_handler = RotatingFileHandler(
    os.path.join(log_dir, "worker.log"),
    maxBytes=_MAX_BYTES,
    backupCount=_BACKUP_COUNT,
  )
  worker_handler.setFormatter(formatter)
  worker_handler.setLevel(logging.INFO)

  console_handler = logging.StreamHandler()
  console_handler.setFormatter(formatter)
  console_handler.setLevel(logging.INFO)

  agent_loggers = ("nuload.agent", "nuload.engine", "nuload.workflow")
  for name in agent_loggers:
    lgr = logging.getLogger(name)
    lgr.setLevel(logging.INFO)
    lgr.addHandler(agent_handler)
    lgr.addHandler(console_handler)
    lgr.propagate = False

  worker_lgr = logging.getLogger("nuload.worker")
  worker_lgr.setLevel(logging.INFO)
  worker_lgr.addHandler(worker_handler)
  worker_lgr.addHandler(console_handler)
  worker_lgr.propagate = False

  logging.getLogger("urllib3").setLevel(logging.WARNING)
  logging.getLogger("botocore").setLevel(logging.WARNING)
  logging.getLogger("boto3").setLevel(logging.WARNING)

  root = logging.getLogger()
  root.setLevel(logging.INFO)
  if not root.handlers:
    root.addHandler(console_handler)

  logging.getLogger("nuload.agent").info(
    f"Logging initialized: agent.log + worker.log -> {log_dir}"
  )
