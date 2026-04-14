"""Cluster health monitor for Nutanix Objects.

Discovery chain: PC/PE IP → Objectstore → MSP cluster → K8s worker IPs.
Checks FATAL logs and crash signals inside MSP container logs on
the K8s worker VMs where Objects services run.
"""
import json
import logging
import os
import urllib3
from typing import Optional

import paramiko
import requests
from prometheus_client import Gauge

from app.config import DEFAULT_SSH_KEY_PATH, DEFAULT_SSH_USER
from app.db import get_db

urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)

logger = logging.getLogger("nuload.cluster")

cluster_fatals = Gauge(
  "nuload_cluster_fatals_total",
  "Count of FATAL log entries on OSS nodes",
  ["run_id", "node", "category"],
)

cluster_crashes = Gauge(
  "nuload_cluster_crashes_total",
  "Count of process crash/OOM events on OSS nodes",
  ["run_id", "node", "category"],
)

DEFAULT_SSH_PASSWORD = os.environ.get(
  "NULOAD_SSH_PASSWORD", "nutanix/4u"
)

FATAL_COMMANDS = [
  (
    "find /var/log/ctrlog/default/*/*/*/logs/*FATAL* "
    "2>/dev/null -type f -mmin -{minutes} | "
    "xargs zgrep -H -m 50 '' 2>/dev/null | "
    "grep -Ev 'QFATAL|exit handler invoked by user|"
    "Running on machine|Log file created at|Log line format|"
    "Binary: Built with|Binary file.*matches|expired on server' "
    "| wc -l"
  ),
  (
    "find /var/log/ctrlog/default/*/*/*/logs/*.out* "
    "-type f -mmin -{minutes} 2>/dev/null | "
    "xargs zgrep -H -m 3 "
    "'SIGSEGV\\|SIGABRT\\|SIGFPE\\|SIGILL\\|"
    "Segmentation fault\\|Killing process\\|"
    "exited with status: 11' 2>/dev/null | "
    "grep -Ev 'Killing process as application has not notified' "
    "| wc -l"
  ),
]

OOM_COMMAND = (
  "dmesg 2>/dev/null | "
  "grep -ci 'oom-killer\\|out of memory' "
  "|| echo 0"
)

SERVICES_RUNNING_CHECK = (
  "crictl ps 2>/dev/null | "
  "grep -cE 'envoy|s3-adapter|atlas|msp_controller|zookeeper' "
  "|| kubectl get pods -A 2>/dev/null | "
  "grep -cE 'envoy|s3-adapter|atlas|msp-controller|zookeeper' "
  "|| echo 0"
)


def _ssh_exec(
  host: str,
  command: str,
  user: str = DEFAULT_SSH_USER,
  password: str = "",
  timeout: int = 30,
) -> str:
  """Execute a command on a remote host via SSH.

  Args:
    host: Remote host IP.
    command: Shell command to execute.
    user: SSH username.
    password: SSH password.
    timeout: Command timeout in seconds.

  Returns:
    The stdout output as a string.
  """
  client = paramiko.SSHClient()
  client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
  pw = password or DEFAULT_SSH_PASSWORD
  try:
    client.connect(
      hostname=host, username=user,
      password=pw, timeout=15,
      allow_agent=False, look_for_keys=False,
    )
    _, stdout, _ = client.exec_command(command, timeout=timeout)
    return stdout.read().decode().strip()
  finally:
    client.close()


def _pc_api(
  pc_ip: str,
  path: str,
  method: str = "POST",
  body: Optional[dict] = None,
  user: str = "admin",
  password: str = DEFAULT_SSH_PASSWORD,
) -> dict:
  """Make a Prism Central API call.

  Args:
    pc_ip: PC IP address.
    path: API endpoint path (e.g. /api/nutanix/v3/groups).
    method: HTTP method.
    body: JSON request body.
    user: PC username.
    password: PC password.

  Returns:
    Parsed JSON response.
  """
  url = f"https://{pc_ip}:9440{path}"
  resp = requests.request(
    method, url,
    json=body,
    auth=(user, password),
    verify=False,
    timeout=30,
  )
  resp.raise_for_status()
  return resp.json()


def discover_objectstores(pc_ip: str, pc_user: str = "admin",
                          pc_password: str = "") -> list:
  """Discover all objectstores registered on a Prism Central.

  Args:
    pc_ip: Prism Central IP.
    pc_user: PC username.
    pc_password: PC password.

  Returns:
    List of dicts with objectstore info: name, uuid, state,
    client_access_ips, num_msp_workers, etc.
  """
  pw = pc_password or DEFAULT_SSH_PASSWORD
  try:
    result = _pc_api(
      pc_ip, "/oss/api/nutanix/v3/objectstores/list",
      body={"kind": "objectstore", "length": 100},
      user=pc_user, password=pw,
    )
    stores = []
    for entity in result.get("entities", []):
      meta = entity.get("metadata", {})
      status = entity.get("status", {})
      resources = status.get("resources", {})
      stores.append({
        "name": status.get("name", meta.get("name", "")),
        "uuid": meta.get("uuid", ""),
        "state": resources.get("state", status.get("state", "")),
        "domain": resources.get("domain", ""),
        "num_msp_workers": resources.get(
          "num_msp_workers", 0
        ),
        "client_access_ips": resources.get(
          "client_access_network_ip_used_list", []
        ),
      })
    return stores
  except Exception as err:
    logger.warning(
      f"Failed to list objectstores from PC {pc_ip}: {err}"
    )
    return []


def discover_msp_worker_ips(
  pc_ip: str, objectstore_name: str = "",
  pc_user: str = "admin", pc_password: str = "",
) -> list:
  """Discover MSP worker VM IPs for an objectstore.

  Uses the MSP cluster API on PC to resolve the K8s worker IPs
  where Objects services actually run.

  Args:
    pc_ip: Prism Central IP.
    objectstore_name: Name of the objectstore (to match MSP cluster).
    pc_user: PC username.
    pc_password: PC password.

  Returns:
    List of K8s worker IP strings.
  """
  pw = pc_password or DEFAULT_SSH_PASSWORD
  worker_ips = []
  try:
    result = _pc_api(
      pc_ip, "/api/microseg/v1/msp-clusters",
      method="GET", user=pc_user, password=pw,
    )
    clusters = result if isinstance(result, list) else result.get(
      "entities", result.get("clusters", [])
    )

    for cluster in clusters:
      name = cluster.get("name", cluster.get("cluster_name", ""))
      if objectstore_name and objectstore_name.lower() not in name.lower():
        continue
      masters = cluster.get("MasterIPs", cluster.get("master_ips", []))
      workers = cluster.get("WorkerIPs", cluster.get("worker_ips", []))
      worker_ips.extend(masters)
      worker_ips.extend(workers)

    if not worker_ips:
      cvm_result = _pc_api(
        pc_ip, "/api/nutanix/v3/groups",
        body={
          "entity_type": "msp_cluster",
          "group_member_attributes": [
            {"attribute": "name"},
            {"attribute": "worker_ip_list"},
            {"attribute": "master_ip_list"},
          ],
          "group_member_count": 50,
        },
        user=pc_user, password=pw,
      )
      for group in cvm_result.get("group_results", []):
        for entity in group.get("entity_results", []):
          attrs = {}
          for attr in entity.get("data", []):
            attr_name = attr.get("name", "")
            vals = attr.get("values", [])
            if vals:
              attrs[attr_name] = vals[0].get("values", vals)
          name = attrs.get("name", "")
          if objectstore_name and objectstore_name.lower() not in str(name).lower():
            continue
          for ip_field in ["worker_ip_list", "master_ip_list"]:
            ip_val = attrs.get(ip_field, [])
            if isinstance(ip_val, list):
              worker_ips.extend(ip_val)
            elif isinstance(ip_val, str):
              worker_ips.extend(ip_val.split(","))

  except Exception as err:
    logger.warning(
      f"Failed to discover MSP workers from PC {pc_ip}: {err}"
    )

  return list(set(ip.strip() for ip in worker_ips if ip and ip.strip()))


def resolve_cluster_ips(
  provided_ips: list,
  pc_user: str = "admin",
  pc_password: str = "",
) -> dict:
  """From a list of user-provided IPs (PC or PE), discover the
  actual Objects MSP worker IPs to monitor.

  Tries each IP as a PC first (objectstore list API). If that works,
  discovers MSP workers. If the IP isn't a PC, treats it as a
  direct CVM/MSP IP.

  Args:
    provided_ips: List of IPs from the profile config.
    pc_user: Prism username.
    pc_password: Prism password.

  Returns:
    Dict with keys 'msp_worker_ips' (list), 'objectstores' (list),
    'pc_ip' (str or None), 'direct_ips' (list).
  """
  result = {
    "msp_worker_ips": [],
    "objectstores": [],
    "pc_ip": None,
    "direct_ips": [],
  }

  for ip in provided_ips:
    ip = ip.strip()
    if not ip:
      continue

    stores = discover_objectstores(ip, pc_user, pc_password)
    if stores:
      result["pc_ip"] = ip
      result["objectstores"] = stores
      for store in stores:
        workers = discover_msp_worker_ips(
          ip, store["name"], pc_user, pc_password,
        )
        result["msp_worker_ips"].extend(workers)
      break
    else:
      result["direct_ips"].append(ip)

  result["msp_worker_ips"] = list(set(result["msp_worker_ips"]))
  return result


def check_fatals(
  node_ip: str,
  run_id: int,
  minutes: int = 60,
  ssh_user: str = DEFAULT_SSH_USER,
  ssh_password: str = "",
) -> dict:
  """Check for FATAL log entries on an MSP worker node.

  Searches container logs at /var/log/ctrlog/ for FATAL entries,
  crash signals (SIGSEGV, SIGABRT, etc.).

  Args:
    node_ip: MSP worker VM IP.
    run_id: The associated run ID.
    minutes: How far back to look (in minutes).
    ssh_user: SSH username.
    ssh_password: SSH password.

  Returns:
    Dict with 'fatal_count' and 'crash_signal_count'.
  """
  results = {}
  for idx, cmd_template in enumerate(FATAL_COMMANDS):
    cmd = cmd_template.replace("{minutes}", str(minutes))
    category = "fatal_logs" if idx == 0 else "crash_signals"
    try:
      count_str = _ssh_exec(
        node_ip, cmd, user=ssh_user, password=ssh_password,
      )
      count = int(count_str.strip().split("\n")[-1])
    except (ValueError, IndexError):
      count = 0
    except Exception as err:
      logger.debug(f"FATAL check failed on {node_ip}: {err}")
      count = -1

    results[category] = count
    if count >= 0:
      cluster_fatals.labels(
        run_id=str(run_id), node=node_ip, category=category,
      ).set(count)

  return results


def check_crashes(
  node_ip: str,
  run_id: int,
  ssh_user: str = DEFAULT_SSH_USER,
  ssh_password: str = "",
) -> dict:
  """Check for OOM kills and verify key services are running.

  Args:
    node_ip: MSP worker VM IP.
    run_id: The associated run ID.
    ssh_user: SSH username.
    ssh_password: SSH password.

  Returns:
    Dict with 'oom_kills' count and 'services_running' count.
  """
  oom_count = 0
  try:
    oom_str = _ssh_exec(
      node_ip, OOM_COMMAND, user=ssh_user, password=ssh_password,
    )
    oom_count = int(oom_str.strip().split("\n")[-1])
  except (ValueError, IndexError):
    pass
  except Exception as err:
    logger.debug(f"OOM check failed on {node_ip}: {err}")

  cluster_crashes.labels(
    run_id=str(run_id), node=node_ip, category="oom_kills",
  ).set(oom_count)

  svc_count = 0
  try:
    svc_str = _ssh_exec(
      node_ip, SERVICES_RUNNING_CHECK,
      user=ssh_user, password=ssh_password,
    )
    svc_count = int(svc_str.strip().split("\n")[-1])
  except (ValueError, IndexError):
    pass
  except Exception as err:
    logger.debug(f"Service check failed on {node_ip}: {err}")

  cluster_crashes.labels(
    run_id=str(run_id), node=node_ip, category="services_running",
  ).set(svc_count)

  return {"oom_kills": oom_count, "services_running": svc_count}


def monitor_run(run_id: int, config: dict):
  """Run FATAL and crash checks for a single run's cluster.

  Resolves the user-provided IPs (PC/PE) down to actual MSP
  worker IPs, then checks each one.

  Args:
    run_id: The run being monitored.
    config: The test profile config dict.
  """
  cluster_ips = config.get("cluster_ips", [])
  if not cluster_ips:
    return

  ssh_user = config.get("ssh_user", DEFAULT_SSH_USER)
  ssh_pw = config.get("ssh_password", "")
  pc_user = config.get("pc_user", "admin")
  pc_pw = config.get("pc_password", ssh_pw or DEFAULT_SSH_PASSWORD)

  resolved = resolve_cluster_ips(cluster_ips, pc_user, pc_pw)

  target_ips = resolved["msp_worker_ips"] or resolved["direct_ips"]

  if not target_ips:
    logger.info(
      f"Run {run_id}: No monitorable IPs resolved from "
      f"{cluster_ips}. Skipping cluster checks."
    )
    return

  if resolved["objectstores"]:
    stores_summary = ", ".join(
      f"{s['name']} ({s['state']})"
      for s in resolved["objectstores"]
    )
    logger.info(
      f"Run {run_id}: Discovered objectstores: {stores_summary}. "
      f"Monitoring {len(target_ips)} MSP worker(s)."
    )

  for node_ip in target_ips:
    try:
      check_fatals(
        node_ip, run_id, ssh_user=ssh_user, ssh_password=ssh_pw,
      )
      check_crashes(
        node_ip, run_id, ssh_user=ssh_user, ssh_password=ssh_pw,
      )
    except Exception as error:
      logger.error(
        f"Cluster monitor failed for {node_ip} "
        f"(run {run_id}): {error}"
      )


def monitor_all_active_runs():
  """Run FATAL and crash checks for all cluster IPs of active runs.

  Resolves cluster IPs and SSH/PC credentials from the linked
  Cluster entity. Falls back to legacy profile config fields for
  profiles that haven't been migrated.
  """
  with get_db() as conn:
    rows = conn.execute(
      "SELECT r.id, p.config_json, p.cluster_id, "
      "       c.config_json AS cluster_config_json "
      "FROM runs r "
      "JOIN test_profiles p ON r.profile_id = p.id "
      "LEFT JOIN clusters c ON p.cluster_id = c.id "
      "WHERE r.status = 'running'"
    ).fetchall()

  for row in rows:
    run_id = row["id"]
    try:
      cluster_json = row["cluster_config_json"]
      if cluster_json:
        cluster_cfg = json.loads(cluster_json)
        config = {
          "cluster_ips": cluster_cfg.get("cluster_ips", []),
          "ssh_user": cluster_cfg.get("ssh_user", DEFAULT_SSH_USER),
          "ssh_password": cluster_cfg.get("ssh_password", ""),
          "pc_user": cluster_cfg.get("pc_user", "admin"),
          "pc_password": cluster_cfg.get(
            "pc_password",
            cluster_cfg.get("ssh_password", ""),
          ),
        }
      else:
        config = json.loads(row["config_json"])
    except (json.JSONDecodeError, TypeError):
      continue
    try:
      monitor_run(run_id, config)
    except Exception as error:
      logger.error(
        f"Cluster monitor failed for run {run_id}: {error}"
      )
