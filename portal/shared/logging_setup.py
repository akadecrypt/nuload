"""Logging factory for portal services.

Each service calls setup_logging() with its service name to get
a dedicated rotating log file in the project logs/ directory.
"""
import logging
import os
from logging.handlers import RotatingFileHandler

from portal.shared.config import LOG_DIR

_LOG_FORMAT = (
  "%(asctime)s [%(name)s] %(levelname)s: %(message)s"
)
_DATE_FORMAT = "%Y-%m-%d %H:%M:%S"
_MAX_BYTES = 50 * 1024 * 1024
_BACKUP_COUNT = 5


def setup_logging(service_name: str, log_dir: str = "") -> None:
  """Configure rotating file + console logging for a portal service.

  Args:
    service_name: Used for the log filename (e.g. 'nuload-portal').
    log_dir: Override log directory. Defaults to project logs/.
  """
  if not log_dir:
    log_dir = str(LOG_DIR)
  os.makedirs(log_dir, exist_ok=True)

  formatter = logging.Formatter(_LOG_FORMAT, datefmt=_DATE_FORMAT)

  file_handler = RotatingFileHandler(
    os.path.join(log_dir, f"{service_name}.log"),
    maxBytes=_MAX_BYTES,
    backupCount=_BACKUP_COUNT,
  )
  file_handler.setFormatter(formatter)
  file_handler.setLevel(logging.INFO)

  console_handler = logging.StreamHandler()
  console_handler.setFormatter(formatter)
  console_handler.setLevel(logging.INFO)

  root = logging.getLogger()
  root.setLevel(logging.INFO)
  root.addHandler(file_handler)
  root.addHandler(console_handler)

  logging.getLogger("httpx").setLevel(logging.WARNING)
  logging.getLogger("httpcore").setLevel(logging.WARNING)
  logging.getLogger("uvicorn.access").setLevel(logging.WARNING)

  logging.getLogger(service_name).info(
    f"Service {service_name} logging initialized -> {log_dir}"
  )
