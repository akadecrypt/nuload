"""Shared configuration for all portal services."""
import os
from pathlib import Path

PORTAL_DIR = Path(__file__).resolve().parent.parent
PROJECT_DIR = PORTAL_DIR.parent
STATIC_DIR = PORTAL_DIR / "web" / "static"
DB_PATH = PROJECT_DIR / "nuload.db"
LOG_DIR = PROJECT_DIR / "logs"

PORTAL_PORT = int(os.environ.get("NULOAD_PORTAL_PORT", 8000))
TASKMAN_PORT = int(os.environ.get("NULOAD_TASKMAN_PORT", 8001))
CLUSTER_HEALTH_PORT = int(
  os.environ.get("NULOAD_CLUSTER_HEALTH_PORT", 8002)
)
TASKMAN_URL = os.environ.get(
  "NULOAD_TASKMAN_URL",
  f"http://127.0.0.1:{TASKMAN_PORT}",
)

PROMETHEUS_PORT = int(os.environ.get("PROMETHEUS_PORT", 9090))
GRAFANA_PORT = int(os.environ.get("GRAFANA_PORT", 3000))
GRAFANA_URL = os.environ.get(
  "GRAFANA_URL", f"http://localhost:{GRAFANA_PORT}"
)

METRICS_COLLECT_INTERVAL_SECS = int(
  os.environ.get("METRICS_COLLECT_INTERVAL", 15)
)
CLUSTER_MONITOR_INTERVAL_SECS = int(
  os.environ.get("CLUSTER_MONITOR_INTERVAL", 30)
)
CLUSTER_HEALTH_INTERVAL_SECS = int(
  os.environ.get("CLUSTER_HEALTH_INTERVAL", 90)
)

DEFAULT_SSH_USER = os.environ.get("NULOAD_SSH_USER", "nutanix")
DEFAULT_SSH_KEY_PATH = os.environ.get(
  "NULOAD_SSH_KEY", str(Path.home() / ".ssh" / "id_rsa")
)
