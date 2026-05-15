"""Cluster health monitor for Nutanix Objects.

Discovery chain: PC/PE IP -> Objectstore -> MSP cluster -> K8s worker IPs.
Checks FATAL logs, crash signals, OOM events, and resource usage inside
MSP container logs on the K8s worker VMs where Objects services run.
"""
import json
import logging
import os
import time
import urllib3
from typing import Dict, List, Optional

import paramiko
import requests
from prometheus_client import Gauge

from portal.shared.config import DEFAULT_SSH_KEY_PATH, DEFAULT_SSH_USER
from portal.shared.db import get_db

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

cluster_cpu = Gauge(
  "nuload_cluster_cpu_percent",
  "CPU usage percent on MSP worker node",
  ["cluster_id", "node"],
)

cluster_mem = Gauge(
  "nuload_cluster_mem_percent",
  "Memory usage percent on MSP worker node",
  ["cluster_id", "node"],
)

cluster_disk = Gauge(
  "nuload_cluster_disk_percent",
  "Disk usage percent on MSP worker node",
  ["cluster_id", "node"],
)

cluster_services = Gauge(
  "nuload_cluster_services_running",
  "Number of key OSS services running on MSP worker",
  ["cluster_id", "node"],
)

cluster_oom = Gauge(
  "nuload_cluster_oom_kills",
  "OOM kill count from dmesg on MSP worker",
  ["cluster_id", "node"],
)

cluster_fatal_count = Gauge(
  "nuload_cluster_fatal_count",
  "FATAL log entry count on MSP worker",
  ["cluster_id", "node"],
)

cluster_crash_count = Gauge(
  "nuload_cluster_crash_signal_count",
  "Crash signal count on MSP worker",
  ["cluster_id", "node"],
)

_NL = ["cluster_id", "node"]
node_load_1m = Gauge("nuload_node_load_1m", "1-min load average", _NL)
node_load_5m = Gauge("nuload_node_load_5m", "5-min load average", _NL)
node_load_15m = Gauge("nuload_node_load_15m", "15-min load average", _NL)
node_disk_read_kbps = Gauge(
  "nuload_node_disk_read_kbps", "Disk read kB/s", _NL)
node_disk_write_kbps = Gauge(
  "nuload_node_disk_write_kbps", "Disk write kB/s", _NL)
node_disk_read_iops = Gauge(
  "nuload_node_disk_read_iops", "Disk read IOPS", _NL)
node_disk_write_iops = Gauge(
  "nuload_node_disk_write_iops", "Disk write IOPS", _NL)
node_disk_await = Gauge(
  "nuload_node_disk_await_ms", "Disk avg I/O wait ms", _NL)
node_disk_queue = Gauge(
  "nuload_node_disk_queue_depth", "Disk avg queue depth", _NL)
node_disk_util = Gauge(
  "nuload_node_disk_util_percent", "Disk utilization %", _NL)
node_net_rx_bytes = Gauge(
  "nuload_node_net_rx_bytes_sec", "Network RX bytes/sec", _NL)
node_net_tx_bytes = Gauge(
  "nuload_node_net_tx_bytes_sec", "Network TX bytes/sec", _NL)
node_net_rx_pps = Gauge(
  "nuload_node_net_rx_pps", "Network RX packets/sec", _NL)
node_net_tx_pps = Gauge(
  "nuload_node_net_tx_pps", "Network TX packets/sec", _NL)
node_net_errors = Gauge(
  "nuload_node_net_errors", "Network error count", _NL)
node_net_drops = Gauge(
  "nuload_node_net_drops", "Network drop count", _NL)
node_tcp_estab = Gauge(
  "nuload_node_tcp_established", "TCP established connections", _NL)
node_tcp_tw = Gauge(
  "nuload_node_tcp_time_wait", "TCP time-wait sockets", _NL)
node_tcp_retrans = Gauge(
  "nuload_node_tcp_retransmits", "TCP retransmit segments", _NL)
node_swap = Gauge(
  "nuload_node_swap_used_mb", "Swap used MB", _NL)
node_cs = Gauge(
  "nuload_node_context_switches", "Context switches/sec", _NL)
node_interrupts = Gauge(
  "nuload_node_interrupts", "Interrupts/sec", _NL)
node_fd_used = Gauge(
  "nuload_node_fd_used", "Open file descriptors", _NL)
node_fd_max = Gauge(
  "nuload_node_fd_max", "Max file descriptors", _NL)
node_inode_pct = Gauge(
  "nuload_node_inode_used_percent", "Inode usage %", _NL)

DEFAULT_SSH_PASSWORD = os.environ.get(
  "NULOAD_SSH_PASSWORD", "nutanix/4u"
)

MSPCTL_PATH = "/usr/local/nutanix/cluster/bin/mspctl"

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

FATAL_SNIPPET_CMD = (
  "find /var/log/ctrlog/default/*/*/*/logs/*FATAL* "
  "2>/dev/null -type f -mmin -{minutes} | "
  "xargs zgrep -H -m 5 '' 2>/dev/null | "
  "grep -Ev 'QFATAL|exit handler invoked by user|"
  "Running on machine|Log file created at|Log line format|"
  "Binary: Built with|Binary file.*matches|expired on server' "
  "| tail -20"
)

OOM_COMMAND = (
  "dmesg 2>/dev/null | "
  "grep -ci 'oom-killer\\|out of memory' "
  "|| echo 0"
)

SERVICES_RUNNING_CHECK = (
  "kubectl get pods -A --no-headers 2>/dev/null | "
  "grep -cE 'envoy|s3-adapter|atlas|object-controller|"
  "zk-|ms-server|buckets-tools|poseidon' "
  "|| echo 0"
)

RESOURCE_STATS_CMD = (
  "echo '---CPU---' && "
  "top -bn1 | head -5 && "
  "echo '---MEM---' && "
  "free -m && "
  "echo '---DISK---' && "
  "df -h / /var/log 2>/dev/null | head -5 && "
  "echo '---LOAD---' && "
  "cat /proc/loadavg && "
  "echo '---IOSTAT---' && "
  "iostat -dxk 1 2 2>/dev/null | tail -20 && "
  "echo '---NETDEV---' && "
  "cat /proc/net/dev && "
  "echo '---TCP---' && "
  "ss -s 2>/dev/null && "
  "echo '---FD---' && "
  "cat /proc/sys/fs/file-nr && "
  "echo '---INODE---' && "
  "df -i / 2>/dev/null | tail -1 && "
  "echo '---SWAP---' && "
  "free -m | grep -i swap && "
  "echo '---VMSTAT---' && "
  "vmstat 1 2 2>/dev/null | tail -1 && "
  "echo '---NETRX---' && "
  "sleep 1 && cat /proc/net/dev && "
  "echo '---TCPRETRANS---' && "
  "cat /proc/net/snmp 2>/dev/null | grep -A1 Tcp"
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


def _mspctl_exec(
  pc_ip: str,
  objectstore_name: str,
  worker_ip: str,
  command: str,
  pc_user: str = DEFAULT_SSH_USER,
  pc_password: str = "",
  timeout: int = 45,
) -> str:
  """Run a command on an MSP worker VM via mspctl on the PC.

  MSP workers only accept key-based SSH from the PC itself, so we
  SSH into the PC first and use ``mspctl cls ssh`` to reach them.

  Args:
    pc_ip: Prism Central IP.
    objectstore_name: Objectstore name (e.g. "oss").
    worker_ip: Target MSP worker VM IP.
    command: Shell command to run on the worker.
    pc_user: SSH username for the PC.
    pc_password: SSH password for the PC.
    timeout: Command timeout in seconds.

  Returns:
    The command stdout with mspctl banner lines stripped.
  """
  client = paramiko.SSHClient()
  client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
  pw = pc_password or DEFAULT_SSH_PASSWORD
  try:
    client.connect(
      hostname=pc_ip, username=pc_user,
      password=pw, timeout=15,
      allow_agent=False, look_for_keys=False,
    )
    safe_cmd = command.replace('"', '\\"')
    mspctl_cmd = (
      f'{MSPCTL_PATH} cls ssh {objectstore_name} '
      f'-i {worker_ip} --cmd "{safe_cmd}" 2>&1'
    )
    _, stdout, _ = client.exec_command(mspctl_cmd, timeout=timeout)
    raw = stdout.read().decode().strip()
    lines = []
    for line in raw.split("\n"):
      if line.startswith("=====") or "sign_and_send_pubkey" in line:
        continue
      lines.append(line)
    return "\n".join(lines).strip()
  finally:
    client.close()


def _pc_api(
  pc_ip: str,
  path: str,
  method: str = "POST",
  body: Optional[dict] = None,
  user: str = "admin",
  password: str = DEFAULT_SSH_PASSWORD,
  port: int = 9440,
  protocol: str = "https",
) -> dict:
  """Make a Prism Central / MSP API call.

  Args:
    pc_ip: PC IP address.
    path: API endpoint path.
    method: HTTP method.
    body: JSON request body.
    user: PC username.
    password: PC password.
    port: TCP port (9440 for PC, 2082 for MSP).
    protocol: http or https.

  Returns:
    Parsed JSON response.
  """
  url = f"{protocol}://{pc_ip}:{port}{path}"
  kwargs = {
    "auth": (user, password),
    "verify": False,
    "timeout": 30,
  }
  if body is not None:
    kwargs["json"] = body
  resp = requests.request(method, url, **kwargs)
  resp.raise_for_status()
  return resp.json()


def _strip_endpoint_to_ip(endpoint: str) -> str:
  """Extract bare IP from an endpoint string like https://10.1.2.3:443."""
  ep = endpoint.strip()
  if "://" in ep:
    ep = ep.split("://", 1)[1]
  if ":" in ep:
    ep = ep.rsplit(":", 1)[0]
  return ep.strip("/")


# ---------------------------------------------------------------
# Discovery: Objectstores via groups API
# ---------------------------------------------------------------

_OSS_GROUPS_ATTRIBUTES = [
  "uuid", "name", "domain", "num_msp_workers", "state",
  "client_access_network_ip_used_list",
  "total_capacity_gib", "deployment_version",
  "num_buckets", "num_objects",
  "client_access_floating_ip_used_list",
]


def _extract_ip_strings(raw) -> List[str]:
  """Safely extract a flat list of IP strings from groups API data.

  The groups API may return IPs as a plain comma-separated string,
  a list of strings, or a list of dicts with nested values.
  """
  if isinstance(raw, str):
    return [ip.strip() for ip in raw.split(",") if ip.strip()]
  if isinstance(raw, list):
    result = []
    for item in raw:
      if isinstance(item, str):
        result.extend(
          ip.strip() for ip in item.split(",") if ip.strip()
        )
      elif isinstance(item, dict):
        for val in item.values():
          if isinstance(val, str):
            result.extend(
              ip.strip() for ip in val.split(",") if ip.strip()
            )
          elif isinstance(val, list):
            result.extend(str(v) for v in val if v)
      else:
        result.append(str(item))
    return result
  return []


def discover_objectstores(
  pc_ip: str,
  pc_user: str = "admin",
  pc_password: str = "",
) -> List[dict]:
  """Discover all objectstores registered on a Prism Central.

  Uses the groups API (oss/api/nutanix/v3/groups) which is the
  same approach used by the nutest framework OssEntityOp._list().

  Args:
    pc_ip: Prism Central IP.
    pc_user: PC username.
    pc_password: PC password.

  Returns:
    List of dicts with objectstore info.
  """
  pw = pc_password or DEFAULT_SSH_PASSWORD
  try:
    result = _pc_api(
      pc_ip, "/oss/api/nutanix/v3/groups",
      body={
        "entity_type": "objectstore",
        "group_member_attributes": [
          {"attribute": a} for a in _OSS_GROUPS_ATTRIBUTES
        ],
        "group_member_count": 100,
      },
      user=pc_user, password=pw,
    )
    stores = []
    for group in result.get("group_results", []):
      for entity in group.get("entity_results", []):
        attrs: Dict[str, str] = {}
        for attr in entity.get("data", []):
          name = attr.get("name", "")
          vals = attr.get("values", [])
          if vals and vals[0].get("values"):
            raw = vals[0]["values"]
            attrs[name] = raw[0] if len(raw) == 1 else raw
          elif vals:
            attrs[name] = vals

        access_ips = _extract_ip_strings(attrs.get(
          "client_access_network_ip_used_list", ""
        ))
        floating_ips = _extract_ip_strings(attrs.get(
          "client_access_floating_ip_used_list", ""
        ))

        stores.append({
          "name": attrs.get("name", ""),
          "uuid": attrs.get("uuid", entity.get("entity_id", "")),
          "state": attrs.get("state", ""),
          "domain": attrs.get("domain", ""),
          "num_msp_workers": int(
            attrs.get("num_msp_workers", 0) or 0
          ),
          "client_access_ips": access_ips,
          "floating_ips": floating_ips,
          "num_buckets": int(attrs.get("num_buckets", 0) or 0),
          "num_objects": int(attrs.get("num_objects", 0) or 0),
          "version": attrs.get("deployment_version", ""),
        })
    return stores
  except Exception as err:
    logger.warning(
      f"Failed to list objectstores from PC {pc_ip}: {err}"
    )
    return []


def _match_objectstore_by_endpoints(
  stores: List[dict],
  configured_endpoints: List[str],
) -> Optional[dict]:
  """Find the objectstore whose public IPs match our S3 endpoints.

  Args:
    stores: List of objectstore dicts from discover_objectstores().
    configured_endpoints: Endpoint IPs from the cluster config.

  Returns:
    Matching objectstore dict, or None.
  """
  ep_ips = set(_strip_endpoint_to_ip(e) for e in configured_endpoints)
  if not ep_ips:
    return stores[0] if stores else None

  for store in stores:
    store_ips = set(
      str(ip) for ip in store.get("client_access_ips", [])
      if ip and isinstance(ip, str)
    )
    store_ips.update(
      str(ip) for ip in store.get("floating_ips", [])
      if ip and isinstance(ip, str)
    )
    if ep_ips & store_ips:
      return store
  return stores[0] if stores else None


# ---------------------------------------------------------------
# Discovery: MSP worker IPs
# ---------------------------------------------------------------

def _get_objectstore_detail(
  pc_ip: str, os_uuid: str,
  pc_user: str, pc_password: str,
) -> dict:
  """Fetch full objectstore detail via v3 API.

  Args:
    pc_ip: Prism Central IP.
    os_uuid: Objectstore UUID.
    pc_user: PC username.
    pc_password: PC password.

  Returns:
    Objectstore detail dict, or empty dict on failure.
  """
  try:
    return _pc_api(
      pc_ip,
      f"/oss/api/nutanix/v3/objectstores/{os_uuid}",
      method="GET", user=pc_user, password=pc_password,
    )
  except Exception as err:
    logger.debug(
      f"Failed to get objectstore {os_uuid} detail: {err}"
    )
    return {}


def _try_msp_api(
  host: str, pc_user: str, pc_password: str,
  objectstore_name: str,
) -> Dict[str, list]:
  """Try MSP API on port 2082 against a given host.

  Args:
    host: IP to try the MSP API on.
    pc_user: Username.
    pc_password: Password.
    objectstore_name: Name to match in cluster list.

  Returns:
    Dict with worker_ips, master_ips, envoy_ips, msp_uuid.
  """
  result: Dict[str, list] = {
    "worker_ips": [], "master_ips": [],
    "envoy_ips": [], "msp_uuid": "",
  }
  clusters_resp = _pc_api(
    host, "/msp/v2/clusters",
    method="GET", user=pc_user, password=pc_password,
    port=2082, protocol="http",
  )
  cluster_list = clusters_resp.get("cluster_list", [])

  matched_uuid = ""
  for cl in cluster_list:
    cl_name = cl.get("cluster_name", "")
    if objectstore_name and objectstore_name.lower() in cl_name.lower():
      matched_uuid = cl.get("cluster_uuid", "")
      break
  if not matched_uuid and cluster_list:
    matched_uuid = cluster_list[0].get("cluster_uuid", "")
  if not matched_uuid:
    return result

  detail = _pc_api(
    host, f"/msp/v2/clusters/{matched_uuid}",
    method="GET", user=pc_user, password=pc_password,
    port=2082, protocol="http",
  )
  msg = detail
  if isinstance(detail.get("message"), str):
    msg = json.loads(detail["message"])

  result["worker_ips"] = msg.get(
    "WorkerIPs", msg.get("worker_ips", [])
  )
  result["master_ips"] = msg.get(
    "MasterIPs", msg.get("master_ips", [])
  )
  result["envoy_ips"] = msg.get(
    "EnvoyIPs", msg.get("envoy_ips", [])
  )
  result["msp_uuid"] = matched_uuid
  return result


def _ssh_msp_query(
  pc_ip: str, pc_user_ssh: str, pc_password_ssh: str,
  msp_vip: str, objectstore_name: str,
) -> Dict[str, list]:
  """SSH into the PC and curl the MSP API from there.

  Port 2082 may not be reachable from the portal, but is reachable
  from the PC itself. This bridges the gap.

  Args:
    pc_ip: PC IP to SSH into.
    pc_user_ssh: SSH username for PC.
    pc_password_ssh: SSH password for PC.
    msp_vip: MSP infra VIP to query.
    objectstore_name: Objectstore name to match.

  Returns:
    Dict with worker_ips, master_ips, envoy_ips, msp_uuid.
  """
  result: Dict[str, list] = {
    "worker_ips": [], "master_ips": [],
    "envoy_ips": [], "msp_uuid": "",
  }
  cmd = (
    f"curl -s --connect-timeout 10 "
    f"'http://{msp_vip}:2082/msp/v2/clusters'"
  )
  raw = _ssh_exec(pc_ip, cmd, user=pc_user_ssh, password=pc_password_ssh)
  if not raw:
    return result

  clusters_resp = json.loads(raw)
  cluster_list = clusters_resp.get("cluster_list", [])

  matched_uuid = ""
  for cl in cluster_list:
    cl_name = cl.get("cluster_name", "")
    if objectstore_name and objectstore_name.lower() in cl_name.lower():
      matched_uuid = cl.get("cluster_uuid", "")
      break
  if not matched_uuid and cluster_list:
    matched_uuid = cluster_list[0].get("cluster_uuid", "")
  if not matched_uuid:
    return result

  detail_cmd = (
    f"curl -s --connect-timeout 10 "
    f"'http://{msp_vip}:2082/msp/v2/clusters/{matched_uuid}'"
  )
  detail_raw = _ssh_exec(
    pc_ip, detail_cmd,
    user=pc_user_ssh, password=pc_password_ssh,
  )
  if not detail_raw:
    return result

  detail = json.loads(detail_raw)
  msg = detail
  if isinstance(detail.get("message"), str):
    msg = json.loads(detail["message"])

  result["worker_ips"] = msg.get(
    "WorkerIPs", msg.get("worker_ips", [])
  )
  result["master_ips"] = msg.get(
    "MasterIPs", msg.get("master_ips", [])
  )
  result["envoy_ips"] = msg.get(
    "EnvoyIPs", msg.get("envoy_ips", [])
  )
  result["msp_uuid"] = matched_uuid
  return result


def _discover_msp_vms_via_pc_v3(
  pc_ip: str,
  objectstore_name: str,
  pc_user: str,
  pc_password: str,
) -> Dict[str, list]:
  """List VMs on PC v3 API and find MSP VMs by objectstore name prefix.

  Nutanix Objects creates VMs named {os_name}-{hash}-default-{N}
  for workers and {os_name}-{hash}-*-envoy-{N} for envoys.

  Args:
    pc_ip: Prism Central IP.
    objectstore_name: The objectstore name (e.g. "oss").
    pc_user: PC username.
    pc_password: PC password.

  Returns:
    Dict with worker_ips, master_ips, envoy_ips.
  """
  result: Dict[str, list] = {
    "worker_ips": [], "master_ips": [],
    "envoy_ips": [], "msp_uuid": "",
  }
  prefix = objectstore_name.lower() + "-"
  try:
    resp = _pc_api(
      pc_ip, "/api/nutanix/v3/vms/list",
      body={"kind": "vm", "length": 500},
      user=pc_user, password=pc_password,
    )
    for vm in resp.get("entities", []):
      vm_name = (
        vm.get("status", {}).get("name", "") or ""
      ).lower()
      if not vm_name.startswith(prefix):
        continue

      nic_list = (
        vm.get("status", {})
        .get("resources", {})
        .get("nic_list", [])
      )
      vm_ips = []
      for nic in nic_list:
        for ep in nic.get("ip_endpoint_list", []):
          ip = ep.get("ip", "")
          if ip and not ip.startswith("127."):
            vm_ips.append(ip)

      if not vm_ips:
        continue

      if "envoy" in vm_name:
        result["envoy_ips"].extend(vm_ips)
      elif "default" in vm_name:
        result["worker_ips"].append(vm_ips[0])
        if len(vm_ips) > 1:
          result["master_ips"].extend(vm_ips[1:])
      else:
        result["worker_ips"].append(vm_ips[0])

    if result["worker_ips"]:
      logger.info(
        f"Found {len(result['worker_ips'])} MSP worker VM(s) "
        f"and {len(result['envoy_ips'])} envoy VM(s) for "
        f"'{objectstore_name}' via PC v3 VM list"
      )
  except Exception as err:
    logger.warning(
      f"PC v3 VM list for '{objectstore_name}' failed: {err}"
    )
  return result


def discover_msp_worker_ips(
  pc_ip: str,
  objectstore_name: str = "",
  objectstore_uuid: str = "",
  pc_user: str = "admin",
  pc_password: str = "",
  ssh_user: str = "nutanix",
  ssh_password: str = "",
) -> Dict[str, list]:
  """Discover MSP worker VM IPs for an objectstore.

  Strategy (tries in order until one works):
  1. PC v3 VM list: filter VMs by objectstore name prefix
  2. Get objectstore v3 detail for infra VIP, try MSP port 2082
  3. SSH into PC and curl the MSP API from there

  Args:
    pc_ip: Prism Central IP.
    objectstore_name: Name of the objectstore to match.
    objectstore_uuid: UUID of the matched objectstore.
    pc_user: PC API username.
    pc_password: PC API password.
    ssh_user: SSH username for the PC.
    ssh_password: SSH password for the PC.

  Returns:
    Dict with keys: worker_ips, master_ips, envoy_ips, msp_uuid.
  """
  pw = pc_password or DEFAULT_SSH_PASSWORD

  if objectstore_name:
    vm_result = _discover_msp_vms_via_pc_v3(
      pc_ip, objectstore_name, pc_user, pw,
    )
    if vm_result.get("worker_ips"):
      return vm_result

  msp_vip = ""
  if objectstore_uuid:
    detail = _get_objectstore_detail(
      pc_ip, objectstore_uuid, pc_user, pw,
    )
    resources = (
      detail.get("status", {}).get("resources", {})
      or detail.get("spec", {}).get("resources", {})
    )
    msp_vip = resources.get("buckets_infra_network_vip", "")
    logger.info(
      f"Objectstore {objectstore_name} ({objectstore_uuid}): "
      f"infra VIP={msp_vip}"
    )

  hosts_to_try = []
  if msp_vip:
    hosts_to_try.append(msp_vip)
  hosts_to_try.append(pc_ip)

  for host in hosts_to_try:
    try:
      result = _try_msp_api(host, pc_user, pw, objectstore_name)
      if result.get("worker_ips"):
        logger.info(
          f"MSP workers found via port 2082 on {host}: "
          f"{result['worker_ips']}"
        )
        return result
    except Exception as err:
      logger.debug(
        f"MSP API on {host}:2082 failed: {err}"
      )

  if msp_vip:
    ssh_pw = ssh_password or DEFAULT_SSH_PASSWORD
    try:
      result = _ssh_msp_query(
        pc_ip, ssh_user, ssh_pw, msp_vip, objectstore_name,
      )
      if result.get("worker_ips"):
        logger.info(
          f"MSP workers found via SSH tunnel through {pc_ip}: "
          f"{result['worker_ips']}"
        )
        return result
    except Exception as err:
      logger.warning(
        f"SSH-based MSP query via {pc_ip} -> {msp_vip} failed: "
        f"{err}"
      )

  return {
    "worker_ips": [], "master_ips": [],
    "envoy_ips": [], "msp_uuid": "",
  }


# ---------------------------------------------------------------
# Discovery: PE fallback -- list VMs with MSP/Objects in name
# ---------------------------------------------------------------

def discover_msp_vms_from_pe(
  pe_ip: str,
  pc_user: str = "admin",
  pc_password: str = "",
) -> List[str]:
  """Try PE v2 API to list VMs with MSP/Objects in their name.

  Args:
    pe_ip: Prism Element IP.
    pc_user: PE username.
    pc_password: PE password.

  Returns:
    List of VM IP addresses.
  """
  pw = pc_password or DEFAULT_SSH_PASSWORD
  ips = []
  try:
    resp = _pc_api(
      pe_ip,
      "/PrismGateway/services/rest/v2.0/vms/"
      "?include_vm_nic_config=true&length=500",
      method="GET", user=pc_user, password=pw,
    )
    for vm in resp.get("entities", []):
      vm_name = (vm.get("name", "") or "").lower()
      if not any(
        k in vm_name for k in ["msp", "object", "oss", "envoy"]
      ):
        continue
      for nic in vm.get("vm_nics", []):
        ip = nic.get("ip_address", "")
        if ip and not ip.startswith("127."):
          ips.append(ip)
  except Exception as err:
    logger.debug(f"PE VM discovery failed on {pe_ip}: {err}")
  return ips


def _is_pe(
  ip: str,
  user: str = "admin",
  password: str = "",
) -> bool:
  """Quick check whether an IP is a Prism Element."""
  pw = password or DEFAULT_SSH_PASSWORD
  try:
    resp = requests.get(
      f"https://{ip}:9440"
      "/PrismGateway/services/rest/v2.0/cluster/",
      auth=(user, pw), verify=False, timeout=10,
    )
    return resp.status_code == 200
  except Exception:
    return False


# ---------------------------------------------------------------
# Resource stats via SSH
# ---------------------------------------------------------------

def _run_on_msp_worker(
  node_ip: str,
  command: str,
  pc_ip: str = "",
  objectstore_name: str = "",
  ssh_user: str = DEFAULT_SSH_USER,
  ssh_password: str = "",
) -> str:
  """Run a command on an MSP worker via mspctl (PC hop) or direct SSH.

  Uses mspctl through the PC when pc_ip and objectstore_name are
  provided; falls back to direct SSH otherwise.

  Args:
    node_ip: Target MSP worker VM IP.
    command: Shell command to execute.
    pc_ip: Prism Central IP (empty = try direct SSH).
    objectstore_name: Objectstore name for mspctl.
    ssh_user: SSH username.
    ssh_password: SSH password.

  Returns:
    Command stdout as a string.
  """
  if pc_ip and objectstore_name:
    return _mspctl_exec(
      pc_ip, objectstore_name, node_ip, command,
      pc_user=ssh_user, pc_password=ssh_password,
    )
  return _ssh_exec(
    node_ip, command,
    user=ssh_user, password=ssh_password,
  )


def _parse_netdev(lines):
  """Sum RX/TX bytes, packets, errors, drops across non-lo interfaces."""
  rx_bytes = tx_bytes = rx_pkt = tx_pkt = 0
  rx_err = tx_err = rx_drop = 0
  for line in lines:
    line = line.strip()
    if ":" not in line or line.startswith("Inter") or line.startswith("face"):
      continue
    iface, rest = line.split(":", 1)
    if iface.strip() == "lo":
      continue
    cols = rest.split()
    if len(cols) >= 11:
      rx_bytes += int(cols[0])
      rx_pkt += int(cols[1])
      rx_err += int(cols[2])
      rx_drop += int(cols[3])
      tx_bytes += int(cols[8])
      tx_pkt += int(cols[9])
      tx_err += int(cols[10])
  return rx_bytes, rx_pkt, rx_err, rx_drop, tx_bytes, tx_pkt, tx_err


def check_resource_stats(
  node_ip: str,
  pc_ip: str = "",
  objectstore_name: str = "",
  ssh_user: str = DEFAULT_SSH_USER,
  ssh_password: str = "",
) -> dict:
  """Collect extended resource and performance stats from an MSP worker.

  Args:
    node_ip: MSP worker VM IP.
    pc_ip: Prism Central IP for mspctl hop.
    objectstore_name: Objectstore name for mspctl.
    ssh_user: SSH username.
    ssh_password: SSH password.

  Returns:
    Dict with ~30 performance fields.
  """
  stats = {
    "cpu_percent": -1, "mem_total_mb": 0, "mem_used_mb": 0,
    "mem_percent": -1, "disk_used_percent": -1,
    "load_1m": -1, "load_5m": -1, "load_15m": -1,
    "disk_read_kbps": -1, "disk_write_kbps": -1,
    "disk_read_iops": -1, "disk_write_iops": -1,
    "disk_await_ms": -1, "disk_queue_depth": -1,
    "disk_util_percent": -1,
    "net_rx_bytes_sec": -1, "net_tx_bytes_sec": -1,
    "net_rx_packets_sec": -1, "net_tx_packets_sec": -1,
    "net_rx_errors": 0, "net_tx_errors": 0, "net_rx_drops": 0,
    "tcp_established": -1, "tcp_time_wait": -1,
    "tcp_retransmits": -1,
    "swap_used_mb": -1,
    "context_switches_sec": -1, "interrupts_sec": -1,
    "fd_used": -1, "fd_max": -1,
    "inode_used_percent": -1,
  }
  try:
    raw = _run_on_msp_worker(
      node_ip, RESOURCE_STATS_CMD,
      pc_ip=pc_ip, objectstore_name=objectstore_name,
      ssh_user=ssh_user, ssh_password=ssh_password,
    )
    sections = {}
    current = None
    for line in raw.split("\n"):
      stripped = line.strip()
      if stripped.startswith("---") and stripped.endswith("---"):
        current = stripped.strip("-").strip()
        sections.setdefault(current, [])
        continue
      if current is not None:
        sections.setdefault(current, []).append(line)

    for line in sections.get("CPU", []):
      if "Cpu(s)" in line or "%Cpu" in line:
        for part in line.split(","):
          if "id" in part:
            idle = float(part.strip().split()[0])
            stats["cpu_percent"] = round(100.0 - idle, 1)
            break

    for line in sections.get("MEM", []):
      if line.strip().startswith("Mem:"):
        cols = line.split()
        if len(cols) >= 3:
          stats["mem_total_mb"] = int(cols[1])
          stats["mem_used_mb"] = int(cols[2])
          if stats["mem_total_mb"] > 0:
            stats["mem_percent"] = round(
              100.0 * stats["mem_used_mb"] / stats["mem_total_mb"], 1)

    for line in sections.get("DISK", []):
      if "/" in line and "%" in line:
        for col in line.split():
          if col.endswith("%"):
            stats["disk_used_percent"] = int(col.rstrip("%"))
            break

    for line in sections.get("LOAD", []):
      parts = line.strip().split()
      if len(parts) >= 3:
        stats["load_1m"] = round(float(parts[0]), 2)
        stats["load_5m"] = round(float(parts[1]), 2)
        stats["load_15m"] = round(float(parts[2]), 2)

    io_lines = sections.get("IOSTAT", [])
    for line in reversed(io_lines):
      cols = line.split()
      if len(cols) >= 14 and not cols[0].startswith("Device"):
        try:
          stats["disk_read_iops"] = round(float(cols[3]), 1)
          stats["disk_write_iops"] = round(float(cols[4]), 1)
          stats["disk_read_kbps"] = round(float(cols[5]), 1)
          stats["disk_write_kbps"] = round(float(cols[6]), 1)
          stats["disk_await_ms"] = round(float(cols[9]), 2)
          stats["disk_queue_depth"] = round(float(cols[8]), 2)
          stats["disk_util_percent"] = round(float(cols[13]), 1)
        except (ValueError, IndexError):
          pass
        break

    net1 = sections.get("NETDEV", [])
    net2 = sections.get("NETRX", [])
    if net1 and net2:
      try:
        s1 = _parse_netdev(net1)
        s2 = _parse_netdev(net2)
        stats["net_rx_bytes_sec"] = max(0, s2[0] - s1[0])
        stats["net_rx_packets_sec"] = max(0, s2[1] - s1[1])
        stats["net_tx_bytes_sec"] = max(0, s2[4] - s1[4])
        stats["net_tx_packets_sec"] = max(0, s2[5] - s1[5])
        stats["net_rx_errors"] = s2[2]
        stats["net_rx_drops"] = s2[3]
        stats["net_tx_errors"] = s2[6]
      except Exception:
        pass

    for line in sections.get("TCP", []):
      low = line.lower()
      if "estab" in low:
        for tok in line.replace(",", " ").split():
          if tok.isdigit():
            stats["tcp_established"] = int(tok)
            break
      if "timewait" in low or "time-wait" in low:
        for tok in line.replace(",", " ").split():
          if tok.isdigit():
            stats["tcp_time_wait"] = int(tok)
            break

    for line in sections.get("TCPRETRANS", []):
      if line.strip() and not line.strip().startswith("Tcp"):
        cols = line.split()
        if len(cols) >= 13:
          try:
            stats["tcp_retransmits"] = int(cols[12])
          except (ValueError, IndexError):
            pass

    for line in sections.get("SWAP", []):
      if line.strip().lower().startswith("swap"):
        cols = line.split()
        if len(cols) >= 3:
          stats["swap_used_mb"] = int(cols[2])

    for line in sections.get("VMSTAT", []):
      cols = line.split()
      if len(cols) >= 12 and not cols[0].startswith("procs"):
        try:
          stats["interrupts_sec"] = int(cols[10])
          stats["context_switches_sec"] = int(cols[11])
        except (ValueError, IndexError):
          pass

    for line in sections.get("FD", []):
      cols = line.split()
      if len(cols) >= 3:
        stats["fd_used"] = int(cols[0])
        stats["fd_max"] = int(cols[2])

    for line in sections.get("INODE", []):
      for col in line.split():
        if col.endswith("%"):
          stats["inode_used_percent"] = int(col.rstrip("%"))
          break

  except Exception as err:
    logger.warning(f"Resource stats failed on {node_ip}: {err}")
  return stats


# ---------------------------------------------------------------
# Resolve cluster IPs: PC -> objectstore -> MSP workers
# ---------------------------------------------------------------

def resolve_cluster_ips(
  provided_ips: List[str],
  pc_user: str = "admin",
  pc_password: str = "",
  configured_endpoints: Optional[List[str]] = None,
  ssh_user: str = "nutanix",
  ssh_password: str = "",
) -> dict:
  """From user-provided IPs (PC or PE), discover MSP worker IPs.

  Tries each IP as a PC first (objectstore groups API). If that
  works, discovers MSP workers. If the IP is a PE, tries VM list.
  Otherwise treats it as a direct MSP IP.

  Args:
    provided_ips: List of IPs from the cluster config.
    pc_user: Prism username.
    pc_password: Prism password.
    configured_endpoints: S3 endpoint IPs for matching objectstore.
    ssh_user: SSH username for PC (for MSP tunnel fallback).
    ssh_password: SSH password for PC.

  Returns:
    Dict with discovery results and diagnostic info.
  """
  result = {
    "msp_worker_ips": [],
    "master_ips": [],
    "envoy_ips": [],
    "objectstores": [],
    "pc_ip": None,
    "pe_ips": [],
    "direct_ips": [],
    "msp_uuid": "",
    "matched_objectstore": None,
    "errors": [],
  }

  for ip in provided_ips:
    ip = ip.strip()
    if not ip:
      continue

    stores = discover_objectstores(ip, pc_user, pc_password)
    if stores:
      result["pc_ip"] = ip
      result["objectstores"] = stores
      matched = _match_objectstore_by_endpoints(
        stores, configured_endpoints or [],
      )
      if matched:
        result["matched_objectstore"] = matched
        msp = discover_msp_worker_ips(
          ip, matched["name"],
          objectstore_uuid=matched.get("uuid", ""),
          pc_user=pc_user, pc_password=pc_password,
          ssh_user=ssh_user, ssh_password=ssh_password,
        )
        result["msp_worker_ips"] = msp.get("worker_ips", [])
        result["master_ips"] = msp.get("master_ips", [])
        result["envoy_ips"] = msp.get("envoy_ips", [])
        result["msp_uuid"] = msp.get("msp_uuid", "")
      else:
        result["errors"].append(
          f"PC {ip}: found {len(stores)} objectstore(s) but none "
          f"matched endpoints {configured_endpoints}"
        )
      break

    pe_vms = discover_msp_vms_from_pe(ip, pc_user, pc_password)
    if pe_vms:
      result["pe_ips"].append(ip)
      result["msp_worker_ips"].extend(pe_vms)
      continue

    if _is_pe(ip, pc_user, pc_password):
      result["pe_ips"].append(ip)
      result["errors"].append(
        f"PE {ip}: reachable but no MSP/Objects VMs found"
      )
    else:
      result["direct_ips"].append(ip)
      result["errors"].append(
        f"IP {ip}: not reachable as PC or PE "
        f"(connection timed out or refused)"
      )

  all_workers = list(set(
    w.strip() for w in result["msp_worker_ips"] if w and w.strip()
  ))
  result["msp_worker_ips"] = all_workers
  return result


# ---------------------------------------------------------------
# Health checks
# ---------------------------------------------------------------

def check_fatals(
  node_ip: str,
  run_id: int = 0,
  minutes: int = 60,
  pc_ip: str = "",
  objectstore_name: str = "",
  ssh_user: str = DEFAULT_SSH_USER,
  ssh_password: str = "",
) -> dict:
  """Check for FATAL log entries on an MSP worker node.

  Args:
    node_ip: MSP worker VM IP.
    run_id: The associated run ID (0 for on-demand checks).
    minutes: How far back to look (in minutes).
    pc_ip: PC IP for mspctl hop.
    objectstore_name: Objectstore name for mspctl.
    ssh_user: SSH username.
    ssh_password: SSH password.

  Returns:
    Dict with fatal_logs count, crash_signals count, and snippets.
  """
  results: Dict[str, object] = {}
  for idx, cmd_template in enumerate(FATAL_COMMANDS):
    cmd = cmd_template.replace("{minutes}", str(minutes))
    category = "fatal_logs" if idx == 0 else "crash_signals"
    try:
      count_str = _run_on_msp_worker(
        node_ip, cmd,
        pc_ip=pc_ip, objectstore_name=objectstore_name,
        ssh_user=ssh_user, ssh_password=ssh_password,
      )
      count = int(count_str.strip().split("\n")[-1])
    except (ValueError, IndexError):
      count = 0
    except Exception as err:
      logger.warning(f"FATAL check failed on {node_ip}: {err}")
      count = -1

    results[category] = count
    if run_id and count >= 0:
      cluster_fatals.labels(
        run_id=str(run_id), node=node_ip, category=category,
      ).set(count)

  try:
    snippet_cmd = FATAL_SNIPPET_CMD.replace("{minutes}", str(minutes))
    results["fatal_snippets"] = _run_on_msp_worker(
      node_ip, snippet_cmd,
      pc_ip=pc_ip, objectstore_name=objectstore_name,
      ssh_user=ssh_user, ssh_password=ssh_password,
    )
  except Exception:
    results["fatal_snippets"] = ""

  return results


def check_crashes(
  node_ip: str,
  run_id: int = 0,
  pc_ip: str = "",
  objectstore_name: str = "",
  ssh_user: str = DEFAULT_SSH_USER,
  ssh_password: str = "",
) -> dict:
  """Check for OOM kills and verify key services are running.

  Args:
    node_ip: MSP worker VM IP.
    run_id: The associated run ID (0 for on-demand checks).
    pc_ip: PC IP for mspctl hop.
    objectstore_name: Objectstore name for mspctl.
    ssh_user: SSH username.
    ssh_password: SSH password.

  Returns:
    Dict with 'oom_kills' count and 'services_running' count.
  """
  oom_count = 0
  try:
    oom_str = _run_on_msp_worker(
      node_ip, OOM_COMMAND,
      pc_ip=pc_ip, objectstore_name=objectstore_name,
      ssh_user=ssh_user, ssh_password=ssh_password,
    )
    oom_count = int(oom_str.strip().split("\n")[-1])
  except (ValueError, IndexError):
    pass
  except Exception as err:
    logger.warning(f"OOM check failed on {node_ip}: {err}")

  if run_id:
    cluster_crashes.labels(
      run_id=str(run_id), node=node_ip, category="oom_kills",
    ).set(oom_count)

  svc_count = 0
  try:
    svc_str = _run_on_msp_worker(
      node_ip, SERVICES_RUNNING_CHECK,
      pc_ip=pc_ip, objectstore_name=objectstore_name,
      ssh_user=ssh_user, ssh_password=ssh_password,
    )
    svc_count = int(svc_str.strip().split("\n")[-1])
  except (ValueError, IndexError):
    pass
  except Exception as err:
    logger.warning(f"Service check failed on {node_ip}: {err}")

  if run_id:
    cluster_crashes.labels(
      run_id=str(run_id), node=node_ip, category="services_running",
    ).set(svc_count)

  return {"oom_kills": oom_count, "services_running": svc_count}


# ---------------------------------------------------------------
# Full health probe (called by API and background monitor)
# ---------------------------------------------------------------

def _set_if_valid(gauge, labels, value):
  """Set a gauge only if the value is non-negative."""
  if value is not None and value >= 0:
    gauge.labels(**labels).set(value)


def _publish_node_gauges(cluster_id: str, node_ip: str, node: dict):
  """Push per-node health data into Prometheus gauges for Grafana."""
  labels = {"cluster_id": cluster_id, "node": node_ip}
  res = node.get("resources", {})

  _set_if_valid(cluster_cpu, labels, res.get("cpu_percent", -1))
  _set_if_valid(cluster_mem, labels, res.get("mem_percent", -1))
  _set_if_valid(cluster_disk, labels, res.get("disk_used_percent", -1))

  _set_if_valid(node_load_1m, labels, res.get("load_1m", -1))
  _set_if_valid(node_load_5m, labels, res.get("load_5m", -1))
  _set_if_valid(node_load_15m, labels, res.get("load_15m", -1))

  _set_if_valid(node_disk_read_kbps, labels, res.get("disk_read_kbps", -1))
  _set_if_valid(node_disk_write_kbps, labels, res.get("disk_write_kbps", -1))
  _set_if_valid(node_disk_read_iops, labels, res.get("disk_read_iops", -1))
  _set_if_valid(node_disk_write_iops, labels, res.get("disk_write_iops", -1))
  _set_if_valid(node_disk_await, labels, res.get("disk_await_ms", -1))
  _set_if_valid(node_disk_queue, labels, res.get("disk_queue_depth", -1))
  _set_if_valid(node_disk_util, labels, res.get("disk_util_percent", -1))

  _set_if_valid(node_net_rx_bytes, labels, res.get("net_rx_bytes_sec", -1))
  _set_if_valid(node_net_tx_bytes, labels, res.get("net_tx_bytes_sec", -1))
  _set_if_valid(node_net_rx_pps, labels, res.get("net_rx_packets_sec", -1))
  _set_if_valid(node_net_tx_pps, labels, res.get("net_tx_packets_sec", -1))
  node_net_errors.labels(**labels).set(
    res.get("net_rx_errors", 0) + res.get("net_tx_errors", 0))
  node_net_drops.labels(**labels).set(res.get("net_rx_drops", 0))

  _set_if_valid(node_tcp_estab, labels, res.get("tcp_established", -1))
  _set_if_valid(node_tcp_tw, labels, res.get("tcp_time_wait", -1))
  _set_if_valid(node_tcp_retrans, labels, res.get("tcp_retransmits", -1))

  _set_if_valid(node_swap, labels, res.get("swap_used_mb", -1))
  _set_if_valid(node_cs, labels, res.get("context_switches_sec", -1))
  _set_if_valid(node_interrupts, labels, res.get("interrupts_sec", -1))
  _set_if_valid(node_fd_used, labels, res.get("fd_used", -1))
  _set_if_valid(node_fd_max, labels, res.get("fd_max", -1))
  _set_if_valid(node_inode_pct, labels, res.get("inode_used_percent", -1))

  crashes = node.get("crashes", {})
  cluster_services.labels(**labels).set(crashes.get("services_running", 0))
  cluster_oom.labels(**labels).set(crashes.get("oom_kills", 0))

  fatals = node.get("fatals", {})
  cluster_fatal_count.labels(**labels).set(fatals.get("fatal_logs", 0))
  cluster_crash_count.labels(**labels).set(fatals.get("crash_signals", 0))


def probe_cluster_health(
  cluster_id: int,
  cluster_cfg: dict,
) -> dict:
  """Run a full health probe for a cluster: discovery + checks.

  Args:
    cluster_id: The cluster DB id.
    cluster_cfg: The cluster config dict.

  Returns:
    Full health result dict for API / DB persistence.
  """
  t0 = time.monotonic()
  cluster_ips = cluster_cfg.get("cluster_ips", [])
  endpoints = cluster_cfg.get("endpoints", [])
  ssh_user = cluster_cfg.get("ssh_user", DEFAULT_SSH_USER)
  ssh_pw = cluster_cfg.get("ssh_password", "")
  pc_user = cluster_cfg.get("pc_user", "admin")
  pc_pw = cluster_cfg.get("pc_password", "") or DEFAULT_SSH_PASSWORD

  resolved = resolve_cluster_ips(
    cluster_ips, pc_user, pc_pw,
    configured_endpoints=endpoints,
    ssh_user=ssh_user, ssh_password=ssh_pw,
  )

  target_ips = (
    resolved["msp_worker_ips"]
    or resolved["direct_ips"]
  )

  pc_ip = resolved.get("pc_ip", "")
  matched_os = resolved.get("matched_objectstore") or {}
  os_name = matched_os.get("name", "")

  cid = str(cluster_id)
  nodes = []
  for node_ip in target_ips:
    node = {"ip": node_ip, "reachable": True}
    try:
      node["fatals"] = check_fatals(
        node_ip, run_id=0,
        pc_ip=pc_ip, objectstore_name=os_name,
        ssh_user=ssh_user, ssh_password=ssh_pw,
      )
      node["crashes"] = check_crashes(
        node_ip, run_id=0,
        pc_ip=pc_ip, objectstore_name=os_name,
        ssh_user=ssh_user, ssh_password=ssh_pw,
      )
      node["resources"] = check_resource_stats(
        node_ip,
        pc_ip=pc_ip, objectstore_name=os_name,
        ssh_user=ssh_user, ssh_password=ssh_pw,
      )
      fatals_failed = all(
        v == -1 for k, v in node.get("fatals", {}).items()
        if k != "fatal_snippets" and isinstance(v, (int, float))
      )
      res = node.get("resources", {})
      resources_failed = (
        res.get("cpu_percent", -1) == -1
        and res.get("mem_percent", -1) == -1
        and res.get("disk_used_percent", -1) == -1
      )
      if fatals_failed and resources_failed:
        node["reachable"] = False
        node["error"] = "All health checks failed (SSH unreachable)"
      else:
        _publish_node_gauges(cid, node_ip, node)
    except Exception as err:
      node["reachable"] = False
      node["error"] = str(err)
    nodes.append(node)

  all_unreachable = nodes and all(
    not n.get("reachable") for n in nodes
  )
  no_targets = not target_ips
  has_discovery_errors = bool(resolved.get("errors"))

  if no_targets or all_unreachable:
    status = "offline"
  elif any(not n.get("reachable") for n in nodes):
    status = "degraded"
  else:
    has_issue = any(
      n.get("fatals", {}).get("fatal_logs", 0) > 0
      or n.get("crashes", {}).get("oom_kills", 0) > 0
      for n in nodes
    )
    status = "unhealthy" if has_issue else "healthy"

  if no_targets and has_discovery_errors:
    logger.warning(
      f"Cluster {cluster_id}: marked offline -- "
      f"discovery errors: {resolved['errors']}"
    )

  result = {
    "cluster_id": cluster_id,
    "status": status,
    "checked_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    "elapsed_secs": round(time.monotonic() - t0, 1),
    "discovery": {
      "pc_ip": resolved.get("pc_ip"),
      "pe_ips": resolved.get("pe_ips", []),
      "objectstores": resolved.get("objectstores", []),
      "matched_objectstore": resolved.get("matched_objectstore"),
      "msp_worker_ips": resolved.get("msp_worker_ips", []),
      "master_ips": resolved.get("master_ips", []),
      "envoy_ips": resolved.get("envoy_ips", []),
      "msp_uuid": resolved.get("msp_uuid", ""),
      "direct_ips": resolved.get("direct_ips", []),
      "errors": resolved.get("errors", []),
    },
    "nodes": nodes,
  }

  _persist_health(cluster_id, result)
  return result


def _persist_health(cluster_id: int, result: dict):
  """Save health probe result to DB."""
  try:
    with get_db() as conn:
      conn.execute(
        "INSERT OR REPLACE INTO cluster_health "
        "(cluster_id, result_json, checked_at) "
        "VALUES (?, ?, datetime('now'))",
        (cluster_id, json.dumps(result)),
      )
  except Exception as err:
    logger.debug(f"Failed to persist health for cluster {cluster_id}: {err}")


def get_cached_health(cluster_id: int) -> Optional[dict]:
  """Get the last cached health result from DB.

  Args:
    cluster_id: The cluster DB id.

  Returns:
    Parsed JSON health result, or None.
  """
  try:
    with get_db() as conn:
      row = conn.execute(
        "SELECT result_json, checked_at FROM cluster_health "
        "WHERE cluster_id = ? ORDER BY checked_at DESC LIMIT 1",
        (cluster_id,),
      ).fetchone()
    if row:
      data = json.loads(row["result_json"])
      data["cached_at"] = row["checked_at"]
      return data
  except Exception:
    pass
  return None


# ---------------------------------------------------------------
# Background monitor (called from metrics.py every 30s)
# ---------------------------------------------------------------

def monitor_run(run_id: int, config: dict):
  """Run FATAL and crash checks for a single run's cluster.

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
  pc_pw = config.get("pc_password", "") or DEFAULT_SSH_PASSWORD
  endpoints = config.get("endpoints", [])

  resolved = resolve_cluster_ips(
    cluster_ips, pc_user, pc_pw,
    configured_endpoints=endpoints,
    ssh_user=ssh_user, ssh_password=ssh_pw,
  )

  target_ips = resolved["msp_worker_ips"] or resolved["direct_ips"]

  if not target_ips:
    logger.info(
      f"Run {run_id}: No monitorable IPs resolved from "
      f"{cluster_ips}. Skipping cluster checks."
    )
    return

  pc_ip = resolved.get("pc_ip", "")
  matched_os = resolved.get("matched_objectstore") or {}
  os_name = matched_os.get("name", "")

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
        node_ip, run_id,
        pc_ip=pc_ip, objectstore_name=os_name,
        ssh_user=ssh_user, ssh_password=ssh_pw,
      )
      check_crashes(
        node_ip, run_id,
        pc_ip=pc_ip, objectstore_name=os_name,
        ssh_user=ssh_user, ssh_password=ssh_pw,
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
          "endpoints": cluster_cfg.get("endpoints", []),
          "ssh_user": cluster_cfg.get("ssh_user", DEFAULT_SSH_USER),
          "ssh_password": cluster_cfg.get("ssh_password", ""),
          "pc_user": cluster_cfg.get("pc_user", "admin"),
          "pc_password": cluster_cfg.get("pc_password", ""),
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


# ---------------------------------------------------------------
# Automated full health probes for clusters with active runs
# ---------------------------------------------------------------

def auto_health_active_clusters():
  """Probe health for every cluster that has at least one active run.

  Deduplicates by cluster_id so each cluster is probed once even
  when multiple runs share it.  Results are persisted to the
  cluster_health table and published to Prometheus gauges.
  """
  with get_db() as conn:
    rows = conn.execute(
      "SELECT DISTINCT c.id, c.config_json "
      "FROM runs r "
      "JOIN test_profiles p ON r.profile_id = p.id "
      "JOIN clusters c ON p.cluster_id = c.id "
      "WHERE r.status = 'running' "
      "AND c.deleted = 0 "
      "AND c.config_json IS NOT NULL"
    ).fetchall()

  if not rows:
    return

  logger.info(
    f"Auto-health: probing {len(rows)} cluster(s) "
    f"with active runs"
  )

  for row in rows:
    cluster_id = row["id"]
    try:
      cfg = json.loads(row["config_json"])
      if not cfg.get("cluster_ips"):
        continue
      probe_cluster_health(cluster_id, cfg)
    except Exception as err:
      logger.error(
        f"Auto-health probe failed for cluster "
        f"{cluster_id}: {err}"
      )


def get_all_cached_health() -> Dict[int, dict]:
  """Return cached health for every cluster that has data.

  Returns:
    Dict mapping cluster_id to the parsed health JSON.
  """
  result: Dict[int, dict] = {}
  try:
    with get_db() as conn:
      rows = conn.execute(
        "SELECT ch.cluster_id, ch.result_json, ch.checked_at, "
        "       c.name AS cluster_name "
        "FROM cluster_health ch "
        "JOIN clusters c ON ch.cluster_id = c.id "
        "WHERE c.deleted = 0"
      ).fetchall()
    for row in rows:
      try:
        data = json.loads(row["result_json"])
        data["cluster_name"] = row["cluster_name"]
        data["cached_at"] = row["checked_at"]
        result[row["cluster_id"]] = data
      except (json.JSONDecodeError, TypeError):
        continue
  except Exception:
    pass
  return result
