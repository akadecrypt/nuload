"""HTTP client for communicating with NuLoad agents.

Uses httpx.AsyncClient for non-blocking concurrent requests and a
short-lived TTL cache so repeated polls within a few seconds reuse the
same result instead of hammering every agent.
"""
from __future__ import annotations

import asyncio
import logging
import os
import time
from typing import Optional

import httpx

logger = logging.getLogger("nuload.agent_client")

DEFAULT_TIMEOUT = 4
DEFAULT_SSH_USER = os.environ.get("NULOAD_SSH_USER", "nutanix")
DEFAULT_SSH_PASSWORD = os.environ.get(
  "NULOAD_SSH_PASSWORD", "nutanix/4u",
)
AGENT_LOG_DIR = "logs"
AGENT_LOG_FILE = f"{AGENT_LOG_DIR}/agent.log"
AGENT_INSTALL_LOG = f"{AGENT_LOG_DIR}/install.log"

_http: Optional[httpx.AsyncClient] = None

CACHE_TTL = 5
_status_cache: dict[str, tuple[float, dict]] = {}
_system_cache: dict[str, tuple[float, dict]] = {}


def _get_http() -> httpx.AsyncClient:
  """Lazy singleton async HTTP client."""
  global _http
  if _http is None or _http.is_closed:
    _http = httpx.AsyncClient(
      timeout=httpx.Timeout(DEFAULT_TIMEOUT, connect=2),
      limits=httpx.Limits(
        max_connections=100, max_keepalive_connections=20,
      ),
    )
  return _http


def _agent_url(host: str, port: int, path: str) -> str:
  return f"http://{host}:{port}{path}"


def _cache_get(
  cache: dict, key: str, ttl: float = CACHE_TTL,
) -> Optional[dict]:
  """Return cached value if it exists and hasn't expired."""
  entry = cache.get(key)
  if entry and (time.monotonic() - entry[0]) < ttl:
    return entry[1]
  return None


def _cache_set(cache: dict, key: str, value: dict):
  cache[key] = (time.monotonic(), value)


async def ping_agent(host: str, port: int) -> bool:
  """Check if an agent is reachable.

  Args:
    host: Agent host IP.
    port: Agent port.

  Returns:
    True if the agent responds to /health.
  """
  try:
    client = _get_http()
    resp = await client.get(_agent_url(host, port, "/health"))
    return resp.status_code == 200
  except Exception as err:
    logger.warning(f"Ping failed {host}:{port}: {err}")
    return False


async def get_agent_status(
  host: str, port: int, use_cache: bool = True,
) -> Optional[dict]:
  """Get the current status from an agent.

  Args:
    host: Agent host IP.
    port: Agent port.
    use_cache: Return cached result if fresh enough.

  Returns:
    Status dict or None if unreachable.
  """
  key = f"{host}:{port}"
  if use_cache:
    cached = _cache_get(_status_cache, key)
    if cached is not None:
      return cached
  try:
    client = _get_http()
    resp = await client.get(_agent_url(host, port, "/status"))
    resp.raise_for_status()
    data = resp.json()
    _cache_set(_status_cache, key, data)
    logger.debug(
      f"Agent {key} status: state={data.get('state')}, "
      f"run_id={data.get('run_id')}"
    )
    return data
  except Exception as err:
    msg = str(err) or type(err).__name__
    logger.warning(f"Agent status failed {key}: {msg}")
    return None


async def get_agent_system(
  host: str, port: int, use_cache: bool = True,
) -> Optional[dict]:
  """Get system resource info from an agent.

  Args:
    host: Agent host IP.
    port: Agent port.
    use_cache: Return cached result if fresh enough.

  Returns:
    System info dict or None if unreachable.
  """
  key = f"{host}:{port}"
  if use_cache:
    cached = _cache_get(_system_cache, key)
    if cached is not None:
      return cached
  try:
    client = _get_http()
    resp = await client.get(_agent_url(host, port, "/system"))
    resp.raise_for_status()
    data = resp.json()
    _cache_set(_system_cache, key, data)
    return data
  except Exception as err:
    msg = str(err) or type(err).__name__
    logger.warning(f"Agent system failed {key}: {msg}")
    return None


async def get_all_agents_status(
  agents: list[dict],
) -> dict[int, dict]:
  """Poll status and system info for all agents concurrently.

  Args:
    agents: List of agent dicts with 'id', 'host', 'port', 'status'.

  Returns:
    Dict keyed by agent id with 'status_data' and 'system_data'.
  """
  results: dict[int, dict] = {}

  async def _poll_one(agent: dict):
    aid = agent["id"]
    host = agent["host"]
    port = agent["port"]
    if agent.get("status") != "online":
      results[aid] = {
        "status_data": None, "system_data": None,
      }
      return
    status_data, system_data = await asyncio.gather(
      get_agent_status(host, port),
      get_agent_system(host, port),
      return_exceptions=True,
    )
    results[aid] = {
      "status_data": (
        status_data if isinstance(status_data, dict)
        else None
      ),
      "system_data": (
        system_data if isinstance(system_data, dict)
        else None
      ),
    }

  await asyncio.gather(
    *[_poll_one(a) for a in agents],
    return_exceptions=True,
  )
  return results


async def start_agent_workload(
  host: str, port: int, config: dict,
) -> dict:
  """Send a workload config to an agent to start execution.

  Args:
    host: Agent host IP.
    port: Agent port.
    config: WorkloadConfig dict.

  Returns:
    Response dict with 'status' and 'token'.

  Raises:
    RuntimeError: If the agent rejects the request.
  """
  logger.info(
    f"Starting workload on {host}:{port} "
    f"(run_id={config.get('run_id')}, "
    f"concurrency={config.get('concurrency')}, "
    f"duration={config.get('duration_secs')}s)"
  )
  try:
    client = _get_http()
    resp = await client.post(
      _agent_url(host, port, "/start"),
      json=config,
      timeout=httpx.Timeout(120, connect=10),
    )
    if resp.status_code != 200:
      detail = resp.json().get("detail", resp.text)
      logger.error(
        f"Agent {host}:{port} refused start: {detail}"
      )
      raise RuntimeError(f"Agent refused start: {detail}")
    logger.info(f"Workload started on {host}:{port}")
    return resp.json()
  except httpx.TimeoutException as err:
    msg = f"Timeout after 120s ({type(err).__name__})"
    logger.error(f"Start failed on {host}:{port}: {msg}")
    raise RuntimeError(f"Agent start failed: {msg}") from err
  except httpx.HTTPError as err:
    msg = str(err) or type(err).__name__
    logger.error(f"Start failed on {host}:{port}: {msg}")
    raise RuntimeError(f"Agent start failed: {msg}") from err


async def stop_agent_workload(
  host: str, port: int,
  run_id: Optional[int] = None,
) -> dict:
  """Tell an agent to stop its current workload.

  Args:
    host: Agent host IP.
    port: Agent port.
    run_id: Specific run to stop. Omit to stop all engines.

  Returns:
    Response dict.

  Raises:
    RuntimeError: If the agent rejects the request.
  """
  suffix = f" (run_id={run_id})" if run_id else ""
  logger.info(f"Sending stop to {host}:{port}{suffix}")
  try:
    client = _get_http()
    url = _agent_url(host, port, "/stop")
    params = {"run_id": run_id} if run_id is not None else {}
    resp = await client.post(
      url, params=params,
      timeout=httpx.Timeout(DEFAULT_TIMEOUT),
    )
    if resp.status_code not in (200, 400):
      logger.error(
        f"Agent {host}:{port} stop failed: "
        f"HTTP {resp.status_code} - {resp.text[:200]}"
      )
      raise RuntimeError(f"Agent stop failed: {resp.text}")
    logger.info(f"Stop acknowledged by {host}:{port}")
    return resp.json()
  except httpx.HTTPError as err:
    logger.error(f"Stop failed on {host}:{port}: {err}")
    raise RuntimeError(f"Agent stop failed: {err}") from err


def _ssh_exec_wait(client, command: str, timeout: int = 120) -> int:
  """Execute a command via SSH and wait for it to finish.

  Args:
    client: Connected paramiko SSHClient.
    command: Shell command to run.
    timeout: Max seconds to wait.

  Returns:
    The exit status code.
  """
  _, stdout, _ = client.exec_command(command, timeout=timeout)
  return stdout.channel.recv_exit_status()


async def deploy_agent_via_ssh(
  host: str,
  ssh_user: str = "nutanix",
  ssh_password: str = "",
  ssh_key_path: str = "",
  port: int = 9100,
  agent_source_dir: str = "",
) -> bool:
  """SCP the agent directory to a remote host and start it.

  Runs the blocking SSH operations in a thread executor so the
  event loop isn't blocked.

  Args:
    host: Target host IP.
    ssh_user: SSH username.
    ssh_password: SSH password (if no key).
    ssh_key_path: Path to SSH private key.
    port: Port for the agent to listen on.
    agent_source_dir: Local path to the agent/ directory.

  Returns:
    True if deployment succeeded.
  """
  loop = asyncio.get_running_loop()
  return await loop.run_in_executor(
    None,
    _deploy_agent_sync,
    host, ssh_user, ssh_password, ssh_key_path,
    port, agent_source_dir,
  )


def _deploy_agent_sync(
  host, ssh_user, ssh_password, ssh_key_path,
  port, agent_source_dir,
) -> bool:
  """Synchronous SSH deploy (runs inside executor)."""
  import os

  import paramiko

  client = paramiko.SSHClient()
  client.set_missing_host_key_policy(paramiko.AutoAddPolicy())

  connect_kwargs = {
    "hostname": host,
    "username": ssh_user,
    "timeout": 15,
  }
  if ssh_key_path:
    connect_kwargs["key_filename"] = ssh_key_path
  elif ssh_password:
    connect_kwargs["password"] = ssh_password

  try:
    client.connect(**connect_kwargs)
    sftp = client.open_sftp()

    base_dir = f"/home/{ssh_user}/nuload-agent"
    pkg_dir = f"{base_dir}/agent"
    log_dir = f"{base_dir}/{AGENT_LOG_DIR}"
    for d in (base_dir, pkg_dir, log_dir):
      try:
        sftp.mkdir(d)
      except IOError:
        pass

    root_level_files = {"requirements.txt", "svc.sh"}
    for filename in os.listdir(agent_source_dir):
      local_path = os.path.join(agent_source_dir, filename)
      if os.path.isfile(local_path):
        remote_path = (
          f"{base_dir}/{filename}"
          if filename in root_level_files
          else f"{pkg_dir}/{filename}"
        )
        sftp.put(local_path, remote_path)
    sftp.close()

    logger.info(f"Files uploaded to {host}:{base_dir}")

    bootstrap_pip = (
      "python3 -m pip --version > /dev/null 2>&1 || "
      "python3 -m ensurepip --user > /dev/null 2>&1 || "
      "(curl -sSL https://bootstrap.pypa.io/get-pip.py "
      "-o /tmp/_get_pip.py && "
      "python3 /tmp/_get_pip.py --user > /dev/null 2>&1)"
    )
    _ssh_exec_wait(client, bootstrap_pip, timeout=60)

    install_cmd = (
      f"cd {base_dir} && "
      f"python3 -m pip install --user "
      f"-r requirements.txt "
      f"> {base_dir}/{AGENT_INSTALL_LOG} 2>&1"
    )
    exit_code = _ssh_exec_wait(client, install_cmd, timeout=180)
    if exit_code != 0:
      logger.warning(
        f"pip install exited {exit_code} on {host}"
      )

    start_cmd = (
      f"pkill -f 'uvicorn agent.main' 2>/dev/null; "
      f"sleep 1; "
      f"cd {base_dir} && "
      f"nohup python3 -m uvicorn agent.main:app "
      f"--host 0.0.0.0 --port {port} "
      f"> {base_dir}/{AGENT_LOG_FILE} 2>&1 &"
    )
    client.exec_command(start_cmd)
    logger.info(f"Agent deployed to {host}:{port}")

    import time
    for attempt in range(8):
      time.sleep(2)
      try:
        import requests as req_sync
        resp = req_sync.get(
          f"http://{host}:{port}/health", timeout=3,
        )
        if resp.status_code == 200:
          logger.info(
            f"Agent on {host}:{port} healthy after "
            f"{(attempt + 1) * 2}s"
          )
          break
      except Exception:
        pass
    else:
      logger.warning(
        f"Agent on {host}:{port} did not respond within 16s"
      )

    return True
  except Exception as err:
    logger.error(f"Deploy failed to {host}: {err}")
    return False
  finally:
    client.close()


async def update_agent_code(
  host: str,
  port: int = 9100,
  ssh_user: str = "",
  ssh_password: str = "",
  agent_source_dir: str = "",
) -> dict:
  """Push latest agent code to a remote host and restart it.

  Args:
    host: Target host IP.
    port: Agent port.
    ssh_user: SSH username (defaults to env or 'nutanix').
    ssh_password: SSH password (defaults to env or 'nutanix/4u').
    agent_source_dir: Local path to the agent/ source directory.

  Returns:
    Dict with 'success', 'files_updated', and optional 'error'.
  """
  loop = asyncio.get_running_loop()
  return await loop.run_in_executor(
    None,
    _update_agent_sync,
    host, port, ssh_user, ssh_password, agent_source_dir,
  )


def _update_agent_sync(
  host, port, ssh_user, ssh_password, agent_source_dir,
) -> dict:
  """Synchronous SSH code update (runs inside executor)."""
  import paramiko

  user = ssh_user or DEFAULT_SSH_USER
  password = ssh_password or DEFAULT_SSH_PASSWORD

  client = paramiko.SSHClient()
  client.set_missing_host_key_policy(paramiko.AutoAddPolicy())

  result = {
    "success": False,
    "host": host,
    "files_updated": [],
    "error": None,
  }

  try:
    client.connect(
      hostname=host, username=user,
      password=password, timeout=15,
    )
    sftp = client.open_sftp()

    base_dir = f"/home/{user}/nuload-agent"
    pkg_dir = f"{base_dir}/agent"
    log_dir = f"{base_dir}/{AGENT_LOG_DIR}"
    try:
      sftp.mkdir(log_dir)
    except IOError:
      pass

    root_level_files = {"requirements.txt", "svc.sh"}
    for filename in os.listdir(agent_source_dir):
      local_path = os.path.join(agent_source_dir, filename)
      if not os.path.isfile(local_path):
        continue
      if filename in root_level_files:
        remote_path = f"{base_dir}/{filename}"
      else:
        remote_path = f"{pkg_dir}/{filename}"
      sftp.put(local_path, remote_path)
      result["files_updated"].append(filename)

    sftp.close()
    logger.info(
      f"Updated {len(result['files_updated'])} files on {host}"
    )

    kill_cmd = (
      "pkill -f 'uvicorn agent.main' 2>/dev/null; sleep 2"
    )
    _ssh_exec_wait(client, kill_cmd, timeout=10)

    start_cmd = (
      f"mkdir -p {base_dir}/{AGENT_LOG_DIR} && "
      f"cd {base_dir} && "
      f"nohup python3 -m uvicorn agent.main:app "
      f"--host 0.0.0.0 --port {port} "
      f"> {base_dir}/{AGENT_LOG_FILE} 2>&1 & "
      f"sleep 1 && echo OK"
    )
    _ssh_exec_wait(client, start_cmd, timeout=15)
    logger.info(f"Agent restarted on {host}:{port}")
    result["success"] = True

  except Exception as err:
    logger.error(f"Update failed on {host}: {err}")
    result["error"] = str(err)
  finally:
    client.close()

  return result
