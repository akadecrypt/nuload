"""Agent Watchdog -- background task that detects crashed agents and
restarts them via SSH.

Runs on the portal as an asyncio task. Every POLL_INTERVAL seconds it
pings all registered agents; any that are unreachable get an SSH-based
restart attempt. Restart attempts are rate-limited to avoid infinite
loops (MAX_RESTARTS_PER_HOUR per agent).
"""
from __future__ import annotations

import asyncio
import logging
import time
from collections import defaultdict
from datetime import datetime, timezone

from portal.shared.db import get_db
from portal.taskman.services.agent_client import (
  AGENT_LOG_DIR,
  AGENT_LOG_FILE,
  DEFAULT_SSH_PASSWORD,
  DEFAULT_SSH_USER,
  ping_agent,
)

logger = logging.getLogger("nuload.watchdog")

POLL_INTERVAL = 60
MAX_RESTARTS_PER_HOUR = 3
RESTART_COOLDOWN = 120
_HOUR_SECS = 3600


class _AgentTracker:
  """Tracks restart attempts and timing per agent."""

  def __init__(self):
    self.restart_times: list[float] = []
    self.last_restart: float = 0.0
    self.consecutive_failures: int = 0

  def can_restart(self) -> bool:
    """Check if a restart is allowed under rate limits."""
    now = time.monotonic()
    if now - self.last_restart < RESTART_COOLDOWN:
      return False
    cutoff = now - _HOUR_SECS
    self.restart_times = [
      ts for ts in self.restart_times if ts > cutoff
    ]
    return len(self.restart_times) < MAX_RESTARTS_PER_HOUR

  def record_restart(self):
    """Record that a restart was attempted."""
    now = time.monotonic()
    self.restart_times.append(now)
    self.last_restart = now
    self.consecutive_failures = 0

  def record_failure(self):
    """Record a failed ping (agent still down)."""
    self.consecutive_failures += 1


_trackers: dict[int, _AgentTracker] = defaultdict(_AgentTracker)


def _restart_agent_via_ssh(host: str, port: int) -> bool:
  """SSH into the agent host and restart the agent process.

  Uses svc.sh if present, otherwise falls back to direct uvicorn
  restart. Runs synchronously (caller wraps in executor).

  Args:
    host: Agent host IP.
    port: Agent port.

  Returns:
    True if the restart command succeeded.
  """
  import paramiko

  client = paramiko.SSHClient()
  client.set_missing_host_key_policy(paramiko.AutoAddPolicy())

  try:
    client.connect(
      hostname=host,
      username=DEFAULT_SSH_USER,
      password=DEFAULT_SSH_PASSWORD,
      timeout=15,
    )

    base_dir = f"/home/{DEFAULT_SSH_USER}/nuload-agent"
    svc_check = (
      f"test -f {base_dir}/svc.sh && echo EXISTS"
    )
    _, stdout, _ = client.exec_command(svc_check, timeout=10)
    has_svc = "EXISTS" in stdout.read().decode()

    if has_svc:
      cmd = f"cd {base_dir} && bash svc.sh restart"
    else:
      cmd = (
        f"pkill -f 'uvicorn agent.main' 2>/dev/null; sleep 2; "
        f"mkdir -p {base_dir}/{AGENT_LOG_DIR} && "
        f"cd {base_dir} && "
        f"nohup python3 -m uvicorn agent.main:app "
        f"--host 0.0.0.0 --port {port} "
        f"> {base_dir}/{AGENT_LOG_FILE} 2>&1 &"
      )

    _, stdout, stderr = client.exec_command(cmd, timeout=30)
    exit_code = stdout.channel.recv_exit_status()
    output = stdout.read().decode().strip()

    if exit_code == 0:
      logger.info(
        f"Watchdog: restarted agent {host}:{port} "
        f"via {'svc.sh' if has_svc else 'direct'}: {output}"
      )
      return True

    err_output = stderr.read().decode().strip()
    logger.warning(
      f"Watchdog: restart failed for {host}:{port} "
      f"(exit={exit_code}): {err_output or output}"
    )
    return False

  except Exception as err:
    logger.error(
      f"Watchdog: SSH restart failed for {host}:{port}: "
      f"{type(err).__name__}: {err}"
    )
    return False
  finally:
    client.close()


async def _restart_agent_async(host: str, port: int) -> bool:
  """Run the SSH restart in a thread executor."""
  loop = asyncio.get_running_loop()
  return await loop.run_in_executor(
    None, _restart_agent_via_ssh, host, port,
  )


async def watchdog_loop():
  """Main watchdog loop -- runs forever as a background task."""
  logger.info(
    f"Agent watchdog started "
    f"(poll={POLL_INTERVAL}s, "
    f"max_restarts={MAX_RESTARTS_PER_HOUR}/hr, "
    f"cooldown={RESTART_COOLDOWN}s)"
  )

  await asyncio.sleep(30)

  while True:
    try:
      await _watchdog_tick()
    except asyncio.CancelledError:
      logger.info("Agent watchdog cancelled")
      raise
    except Exception as err:
      logger.error(f"Watchdog tick error: {err}")
    await asyncio.sleep(POLL_INTERVAL)


async def _watchdog_tick():
  """Single watchdog iteration: ping all agents, restart dead ones."""
  with get_db() as conn:
    rows = conn.execute(
      "SELECT id, host, port, status FROM agents"
    ).fetchall()

  if not rows:
    return

  agents = [dict(row) for row in rows]

  ping_results = await asyncio.gather(*[
    ping_agent(a["host"], a["port"]) for a in agents
  ], return_exceptions=True)

  now_iso = datetime.now(timezone.utc).isoformat()
  restarted = []
  newly_offline = []

  for agent, is_online in zip(agents, ping_results):
    aid = agent["id"]
    host = agent["host"]
    port = agent["port"]
    tracker = _trackers[aid]

    if isinstance(is_online, Exception):
      is_online = False

    if is_online:
      tracker.consecutive_failures = 0
      if agent["status"] != "online":
        with get_db() as conn:
          conn.execute(
            "UPDATE agents SET status='online', last_seen=? "
            "WHERE id=?",
            (now_iso, aid),
          )
        logger.info(
          f"Watchdog: agent {host}:{port} back online"
        )
      continue

    tracker.record_failure()

    if agent["status"] == "online":
      with get_db() as conn:
        conn.execute(
          "UPDATE agents SET status='offline' WHERE id=?",
          (aid,),
        )
      newly_offline.append(f"{host}:{port}")

    if tracker.consecutive_failures < 2:
      continue

    if not tracker.can_restart():
      if tracker.consecutive_failures == 2:
        logger.debug(
          f"Watchdog: {host}:{port} down but restart "
          f"rate-limited"
        )
      continue

    logger.info(
      f"Watchdog: agent {host}:{port} unreachable "
      f"({tracker.consecutive_failures} checks), "
      f"attempting SSH restart"
    )

    success = await _restart_agent_async(host, port)
    if success:
      tracker.record_restart()
      await asyncio.sleep(5)
      alive = await ping_agent(host, port)
      if alive:
        with get_db() as conn:
          conn.execute(
            "UPDATE agents SET status='online', last_seen=? "
            "WHERE id=?",
            (now_iso, aid),
          )
        restarted.append(f"{host}:{port}")
        logger.info(
          f"Watchdog: agent {host}:{port} recovered "
          f"after restart"
        )
      else:
        logger.warning(
          f"Watchdog: agent {host}:{port} still "
          f"unreachable after restart"
        )
    else:
      tracker.record_restart()

  if restarted:
    logger.info(
      f"Watchdog tick: restarted {len(restarted)} agents: "
      f"{', '.join(restarted)}"
    )
  if newly_offline:
    logger.warning(
      f"Watchdog tick: newly offline: "
      f"{', '.join(newly_offline)}"
    )


def get_watchdog_status() -> dict:
  """Return current watchdog state for the dashboard/API."""
  status = {}
  for aid, tracker in _trackers.items():
    now = time.monotonic()
    cutoff = now - _HOUR_SECS
    recent = [ts for ts in tracker.restart_times if ts > cutoff]
    status[aid] = {
      "consecutive_failures": tracker.consecutive_failures,
      "restarts_last_hour": len(recent),
      "last_restart_secs_ago": (
        round(now - tracker.last_restart)
        if tracker.last_restart > 0 else None
      ),
      "can_restart": tracker.can_restart(),
    }
  return status
