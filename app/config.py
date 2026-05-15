import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
STATIC_DIR = BASE_DIR / "static"
DB_PATH = BASE_DIR / "nuload.db"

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
