"""S3 Workload Engine -- thread-pool-based concurrent S3 load generator."""
from __future__ import annotations

import bisect
import itertools
import json
import logging
import os
import random
import threading
import time
import traceback
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Optional

import boto3
import requests
from botocore.config import Config as BotoConfig

from agent.shared.config import WorkloadConfig
from agent.runner import s3_ops

logger = logging.getLogger("nuload.engine")
wlog = logging.getLogger("nuload.worker")

_STORAGE_FULL_RETRY_SECS = 120
_CONN_ERRORS_BEFORE_REFRESH = 10
_SAMPLES_PER_ERROR_TYPE = 100
_SUSTAINED_FAIL_WINDOW = 60
_SUSTAINED_FAIL_THRESHOLD = 0.90
_BACKOFF_ON_SUSTAINED_FAIL = 5.0


@dataclass
class OpStats:
  """Per-operation statistics accumulator."""
  total: int = 0
  passed: int = 0
  failed: int = 0
  latencies: list = field(default_factory=list)

  def record(self, success: bool, latency_ms: float):
    """Record a single operation result."""
    self.total += 1
    if success:
      self.passed += 1
    else:
      self.failed += 1
    self.latencies.append(latency_ms)

  def snapshot(self) -> dict:
    """Return a JSON-serializable stats snapshot."""
    lats = sorted(self.latencies) if self.latencies else [0]
    count = len(lats)
    return {
      "total": self.total,
      "pass": self.passed,
      "fail": self.failed,
      "latency_ms": {
        "min": round(lats[0], 2),
        "avg": round(sum(lats) / max(count, 1), 2),
        "max": round(lats[-1], 2),
        "p50": round(lats[int(count * 0.5)], 2),
        "p95": round(lats[int(count * 0.95)], 2),
        "p99": round(lats[min(int(count * 0.99), count - 1)], 2),
      },
    }

  def reset_latencies(self):
    """Keep cumulative counters but trim latency list to save memory."""
    if len(self.latencies) > 10000:
      self.latencies = self.latencies[-5000:]


class WorkloadEngine:
  """Manages concurrent S3 workload execution."""

  _FATAL_S3_ERRORS = {
    "ConnectTimeoutError", "EndpointConnectionError",
    "ConnectionClosedError",
  }
  _FATAL_S3_CODES = {
    "InvalidAccessKeyId", "SignatureDoesNotMatch",
    "AccessDenied",
  }
  _MAX_CONSECUTIVE_ERRORS = 20
  _ERROR_BACKOFF_SECS = 2.0
  _MAX_WORKER_RESTARTS = 10

  def __init__(self, config: WorkloadConfig):
    self.config = config
    self._stop_event = threading.Event()
    self._stats_lock = threading.Lock()
    self._stats: dict[str, OpStats] = {}
    self._state = "idle"
    self._init_error: Optional[str] = None
    self._start_time: Optional[float] = None
    self._known_keys: list[tuple[str, str]] = []
    self._keys_lock = threading.Lock()
    self._buckets: list[str] = []
    self._buckets_lock = threading.Lock()
    self._executor: Optional[ThreadPoolExecutor] = None
    self._report_thread: Optional[threading.Thread] = None
    self._errors: dict[str, int] = {}
    self._error_samples: dict[str, list[dict]] = {}
    self._error_log_path: Optional[str] = None
    self._error_log_lock = threading.Lock()
    self._bytes_written: int = 0
    self._bytes_read: int = 0

    self._storage_full_until: float = 0.0
    self._puts_suppressed: int = 0

    self._recent_results: list[tuple[float, bool]] = []
    self._results_lock = threading.Lock()

    weights = config.operation_mix.as_weights()
    self._op_names = [name for name, _ in weights]
    cum = list(itertools.accumulate(w for _, w in weights))
    self._cum_weights = cum
    self._weight_total = cum[-1] if cum else 1

    for name in self._op_names:
      self._stats[name] = OpStats()

  @property
  def state(self) -> str:
    return self._state

  @property
  def elapsed_secs(self) -> float:
    if self._start_time is None:
      return 0.0
    return time.time() - self._start_time

  def _create_s3_client(self, endpoint_url: str = ""):
    """Create a boto3 S3 client.

    Args:
      endpoint_url: Override endpoint. Falls back to
        config.credentials.endpoint_url if empty.
    """
    creds = self.config.credentials
    url = endpoint_url or creds.endpoint_url
    return boto3.client(
      "s3",
      endpoint_url=url,
      aws_access_key_id=creds.access_key,
      aws_secret_access_key=creds.secret_key,
      region_name=creds.region,
      use_ssl=creds.use_ssl,
      verify=creds.verify_ssl,
      config=BotoConfig(
        connect_timeout=10,
        read_timeout=30,
        retries={"max_attempts": 2, "mode": "standard"},
        max_pool_connections=self.config.concurrency + 5,
      ),
    )

  def _endpoint_for_worker(self, worker_id: int) -> str:
    """Pick an endpoint for a worker via round-robin.

    Returns empty string if no endpoints list configured (falls
    back to the single credentials.endpoint_url).
    """
    eps = self.config.endpoints
    if not eps:
      return ""
    return eps[worker_id % len(eps)]

  def _is_fatal_s3_error(self, err) -> str:
    """Return a reason string if err is a non-recoverable S3 error."""
    err_name = type(err).__name__
    for fatal in self._FATAL_S3_ERRORS:
      if fatal in err_name:
        return f"{err_name}: {str(err)[:200]}"
    if hasattr(err, "response"):
      code = err.response.get("Error", {}).get("Code", "")
      if code in self._FATAL_S3_CODES:
        return f"{code}: {str(err)[:200]}"
    return ""

  def _extract_error_code(self, err) -> str:
    """Get the most specific error identifier from an exception.

    Prefers S3 error codes (StorageFull, NoSuchKey, etc.) over
    generic Python exception class names.
    """
    if hasattr(err, "response"):
      code = err.response.get("Error", {}).get("Code", "")
      if code:
        return code
    return type(err).__name__

  def _try_create_bucket(self, client, bucket: str) -> bool:
    """Attempt to create a bucket with backoff on rate-limiting.

    Treats BucketAlreadyOwnedByYou as success (bucket is ours).
    Retries with exponential backoff on ServiceUnavailable/SlowDown.
    Raises RuntimeError on fatal auth/connection errors.
    """
    max_attempts = 4
    for attempt in range(max_attempts):
      try:
        client.create_bucket(Bucket=bucket)
        return True
      except Exception as err:
        code = ""
        if hasattr(err, "response"):
          code = err.response.get("Error", {}).get("Code", "")
        if code == "BucketAlreadyOwnedByYou":
          return True
        fatal = self._is_fatal_s3_error(err)
        if fatal:
          raise RuntimeError(fatal) from err
        if code in ("ServiceUnavailable", "SlowDown",
                     "RequestLimitExceeded"):
          if attempt < max_attempts - 1:
            backoff = (2 ** attempt) + random.uniform(0.5, 2.0)
            logger.debug(
              f"Bucket create {bucket}: {code}, "
              f"backoff {backoff:.1f}s "
              f"(attempt {attempt + 1}/{max_attempts})"
            )
            if self._stop_event.wait(backoff):
              return False
            continue
        logger.warning(
          f"Bucket create {bucket}: {code}: {err}"
        )
        return False
    return False

  def _ensure_buckets(self, client, discover_only=False):
    """Create workload buckets if they don't exist.

    Handles Nutanix Objects quirks where head_bucket may return
    404 for owned buckets. Raises on auth/connection errors.

    Args:
      client: boto3 S3 client
      discover_only: If True, only try head_bucket (no create).
        Used during retries when waiting for other agents to
        create buckets.
    """
    prefix = self.config.bucket_prefix
    failed_count = 0
    already_known = {b for b in self._buckets}
    for idx in range(self.config.num_buckets):
      if self._stop_event.is_set():
        break
      bucket = f"{prefix}-{idx:04d}"
      if bucket in already_known:
        continue
      try:
        client.head_bucket(Bucket=bucket)
        self._buckets.append(bucket)
        continue
      except Exception as head_err:
        fatal = self._is_fatal_s3_error(head_err)
        if fatal:
          logger.error(
            f"S3 fatal error on bucket {bucket}: {fatal}"
          )
          raise RuntimeError(fatal) from head_err
        http_status = 0
        if hasattr(head_err, "response"):
          http_status = head_err.response.get(
            "ResponseMetadata", {},
          ).get("HTTPStatusCode", 0)
        logger.debug(
          f"head_bucket {bucket}: HTTP {http_status} "
          f"({type(head_err).__name__})"
          f"{', skipping create (discover_only)' if discover_only else ', trying create'}"
        )

      if discover_only:
        failed_count += 1
        continue

      if self._try_create_bucket(client, bucket):
        self._buckets.append(bucket)
        time.sleep(random.uniform(0.05, 0.2))
      else:
        failed_count += 1
        time.sleep(random.uniform(0.2, 0.5))

    logger.info(
      f"Bucket init: {len(self._buckets)} ok, "
      f"{failed_count} failed"
    )

  def _pick_operation(self) -> str:
    """Weighted random operation selection."""
    val = random.randint(1, self._weight_total)
    idx = bisect.bisect_left(self._cum_weights, val)
    return self._op_names[idx]

  def _pick_bucket(self) -> str:
    with self._buckets_lock:
      if not self._buckets:
        return ""
      return random.choice(self._buckets)

  def _pick_existing_key(self) -> Optional[tuple[str, str]]:
    """Return a random (bucket, key) pair, or None."""
    with self._keys_lock:
      if not self._known_keys:
        return None
      return random.choice(self._known_keys)

  def _add_key(self, bucket: str, key: str):
    """Track a (bucket, key) pair so read ops target it."""
    with self._keys_lock:
      self._known_keys.append((bucket, key))
      if len(self._known_keys) > 50000:
        self._known_keys = self._known_keys[-25000:]

  def _remove_key(self, bucket: str, key: str):
    """Remove a (bucket, key) pair from the tracker."""
    with self._keys_lock:
      try:
        self._known_keys.remove((bucket, key))
      except ValueError:
        pass

  def _remove_keys_for_bucket(self, bucket: str):
    """Remove all keys belonging to a specific bucket."""
    with self._keys_lock:
      self._known_keys = [
        (bkt, key) for bkt, key in self._known_keys
        if bkt != bucket
      ]

  def _rebuild_bucket(self, client, bucket: str) -> bool:
    """Attempt to recreate a missing bucket and re-add it."""
    with self._buckets_lock:
      if bucket in self._buckets:
        return True
    logger.info(f"Bucket {bucket} missing, attempting recreate")
    if self._try_create_bucket(client, bucket):
      with self._buckets_lock:
        if bucket not in self._buckets:
          self._buckets.append(bucket)
      logger.info(f"Bucket {bucket} recreated successfully")
      return True
    logger.warning(
      f"Bucket {bucket} recreation failed, removing"
    )
    with self._buckets_lock:
      self._buckets = [
        bkt for bkt in self._buckets if bkt != bucket
      ]
    self._remove_keys_for_bucket(bucket)
    return False

  def _build_error_detail(
    self, err, operation: str, elapsed_ms: float,
    bucket: str = "", key: str = "",
  ) -> dict:
    """Extract full error info from an exception."""
    error_code = self._extract_error_code(err)
    detail = {
      "timestamp": round(time.time(), 1),
      "operation": operation,
      "bucket": bucket,
      "key": key,
      "elapsed_ms": round(elapsed_ms, 1),
      "error_type": type(err).__name__,
      "error_code": error_code,
      "message": str(err)[:500],
      "endpoint": self.config.credentials.endpoint_url,
      "agent_host": self.config.agent_host,
    }
    if hasattr(err, "response"):
      resp = err.response
      error_info = resp.get("Error", {})
      detail["http_status"] = resp.get(
        "ResponseMetadata", {},
      ).get("HTTPStatusCode", 0)
      detail["error_message"] = error_info.get(
        "Message", "",
      )[:300]
      detail["request_id"] = resp.get(
        "ResponseMetadata", {},
      ).get("RequestId", "")
      headers = resp.get(
        "ResponseMetadata", {},
      ).get("HTTPHeaders", {})
      detail["server"] = headers.get("server", "")
      detail["x_amz_request_id"] = headers.get(
        "x-amz-request-id", "",
      )
      detail["x_amz_id_2"] = headers.get(
        "x-amz-id-2", "",
      )
    return detail

  def _record_error(
    self, err, op_name: str, elapsed_ms: float,
    bucket: str = "", key: str = "",
  ):
    """Record an error: update counts, store per-type samples, log."""
    error_code = self._extract_error_code(err)
    detail = self._build_error_detail(
      err, op_name, elapsed_ms, bucket, key,
    )

    with self._stats_lock:
      self._errors[error_code] = (
        self._errors.get(error_code, 0) + 1
      )
      samples = self._error_samples.setdefault(error_code, [])
      if len(samples) < _SAMPLES_PER_ERROR_TYPE:
        samples.append(detail)
      else:
        idx = random.randint(0, len(samples) - 1)
        if random.random() < 0.3:
          samples[idx] = detail

      self._stats[op_name].record(False, elapsed_ms)

    if self._error_log_path:
      with self._error_log_lock:
        try:
          with open(self._error_log_path, "a") as log_file:
            log_file.write(json.dumps(detail) + "\n")
        except Exception:
          pass

  def _record_result(self, success: bool):
    """Track recent success/failure for sustained-failure detection."""
    now = time.monotonic()
    with self._results_lock:
      self._recent_results.append((now, success))
      cutoff = now - _SUSTAINED_FAIL_WINDOW
      self._recent_results = [
        (ts, ok) for ts, ok in self._recent_results
        if ts >= cutoff
      ]

  def _is_sustained_failure(self) -> bool:
    """Check if we're in a sustained failure state."""
    with self._results_lock:
      if len(self._recent_results) < 20:
        return False
      failures = sum(
        1 for _, ok in self._recent_results if not ok
      )
      return (
        failures / len(self._recent_results)
        >= _SUSTAINED_FAIL_THRESHOLD
      )

  def _run_operation(self, client) -> str:
    """Execute a single randomly chosen S3 operation.

    Returns:
      Error code string on failure, empty string on success.
      The caller uses this to decide whether to recreate the
      S3 client (for connection errors).
    """
    op_name = self._pick_operation()
    prefix = self.config.object_prefix
    min_b = self.config.object_min_bytes
    max_b = self.config.object_max_bytes
    bucket = ""
    key = ""

    if op_name == "put_object" and self._is_storage_full():
      with self._stats_lock:
        self._puts_suppressed += 1
      return ""

    if not self._pick_bucket():
      wlog.warning("No buckets available, skipping operation")
      return ""

    start = time.monotonic()
    try:
      if op_name == "put_object":
        bucket = self._pick_bucket()
        key = s3_ops.random_key(prefix)
        result = s3_ops.put_object(
          client, bucket, key, min_b, max_b,
        )
        self._add_key(bucket, key)
        with self._stats_lock:
          self._bytes_written += result.get("size", 0)

      elif op_name == "get_object":
        existing = self._pick_existing_key()
        if existing is None:
          bucket = self._pick_bucket()
          key = s3_ops.random_key(prefix)
          result = s3_ops.put_object(
            client, bucket, key, min_b, max_b,
          )
          self._add_key(bucket, key)
          with self._stats_lock:
            self._bytes_written += result.get("size", 0)
        else:
          bucket, key = existing
        result = s3_ops.get_object(client, bucket, key)
        with self._stats_lock:
          self._bytes_read += result.get("size", 0)

      elif op_name == "head_object":
        existing = self._pick_existing_key()
        if existing is None:
          bucket = self._pick_bucket()
          key = s3_ops.random_key(prefix)
          result = s3_ops.put_object(
            client, bucket, key, min_b, max_b,
          )
          self._add_key(bucket, key)
          with self._stats_lock:
            self._bytes_written += result.get("size", 0)
        else:
          bucket, key = existing
        s3_ops.head_object(client, bucket, key)

      elif op_name == "copy_object":
        existing = self._pick_existing_key()
        if existing is None:
          bucket = self._pick_bucket()
          src = s3_ops.random_key(prefix)
          result = s3_ops.put_object(
            client, bucket, src, min_b, max_b,
          )
          self._add_key(bucket, src)
          with self._stats_lock:
            self._bytes_written += result.get("size", 0)
        else:
          bucket, src = existing
        key = src
        dst = s3_ops.random_key(prefix + "copy_")
        s3_ops.copy_object(client, bucket, src, dst)
        self._add_key(bucket, dst)

      elif op_name == "list_objects":
        bucket = self._pick_bucket()
        s3_ops.list_objects(client, bucket, prefix)

      elif op_name == "delete_object":
        existing = self._pick_existing_key()
        if existing is None:
          return ""
        bucket, key = existing
        s3_ops.delete_object(client, bucket, key)
        self._remove_key(bucket, key)

      elif op_name == "multipart_upload":
        bucket = self._pick_bucket()
        key = s3_ops.random_key(prefix + "mpu_")
        threshold = self.config.multipart_threshold_bytes
        chunk = self.config.multipart_chunk_bytes
        result = s3_ops.multipart_upload(
          client, bucket, key,
          max(min_b, threshold), max_b, chunk,
        )
        self._add_key(bucket, key)
        with self._stats_lock:
          self._bytes_written += result.get("size", 0)

    except Exception as err:
      elapsed_ms = (time.monotonic() - start) * 1000
      error_code = self._extract_error_code(err)

      wlog.warning(
        f"Op FAILED: {op_name} bucket={bucket} key={key} "
        f"time={elapsed_ms:.0f}ms code={error_code} "
        f"err={str(err)[:200]}"
      )

      self._record_error(
        err, op_name, elapsed_ms, bucket, key,
      )
      self._record_result(False)
      self._handle_adaptive_error(
        client, error_code, bucket, key,
      )
      return error_code

    elapsed_ms = (time.monotonic() - start) * 1000
    with self._stats_lock:
      self._stats[op_name].record(True, elapsed_ms)
    self._record_result(True)

    if self._storage_full_until > 0:
      self._storage_full_until = 0.0
      wlog.info("StorageFull cleared: put_object succeeded")

    return ""

  def _is_storage_full(self) -> bool:
    """Check if puts should be suppressed due to StorageFull."""
    if self._storage_full_until <= 0:
      return False
    if time.monotonic() >= self._storage_full_until:
      wlog.info(
        "StorageFull retry window reached, "
        "allowing put_object"
      )
      self._storage_full_until = 0.0
      return False
    return True

  def _handle_adaptive_error(
    self, client, error_code: str,
    bucket: str, key: str,
  ):
    """React to specific error types adaptively."""
    if error_code == "StorageFull":
      self._storage_full_until = (
        time.monotonic() + _STORAGE_FULL_RETRY_SECS
      )
      wlog.warning(
        f"StorageFull detected, suppressing put_object "
        f"for {_STORAGE_FULL_RETRY_SECS}s"
      )

    elif error_code in ("NoSuchKey", "404"):
      if bucket and key:
        self._remove_key(bucket, key)

    elif error_code in ("NoSuchBucket",):
      if bucket:
        try:
          self._rebuild_bucket(client, bucket)
        except Exception as rebuild_err:
          wlog.warning(
            f"Bucket rebuild failed for {bucket}: "
            f"{rebuild_err}"
          )

  def _worker_loop(self, worker_id: int):
    """Single worker thread loop.

    Catches ALL exceptions per iteration so a transient error can
    never kill the worker.  Recreates the S3 client after
    persistent connection errors.
    """
    ramp = self.config.ramp_up_secs
    if ramp > 0 and self.config.concurrency > 1:
      delay = worker_id * ramp / self.config.concurrency
      if delay > 0 and not self._stop_event.wait(delay):
        pass

    ep = self._endpoint_for_worker(worker_id)
    ep_display = ep or self.config.credentials.endpoint_url
    client = self._create_s3_client(endpoint_url=ep)
    think_secs = self.config.think_time_ms / 1000.0
    wlog.info(
      f"Worker {worker_id}/{self.config.concurrency} STARTED "
      f"run_id={self.config.run_id} endpoint={ep_display}"
    )
    op_count = 0
    consecutive_errors = 0
    conn_errors = 0
    while not self._stop_event.is_set():
      try:
        if self.elapsed_secs >= self.config.duration_secs:
          break

        if self._is_sustained_failure():
          self._stop_event.wait(_BACKOFF_ON_SUSTAINED_FAIL)
          if self._stop_event.is_set():
            break

        error_code = self._run_operation(client)
        op_count += 1
        consecutive_errors = 0

        if error_code and "Connection" in error_code:
          conn_errors += 1
          if conn_errors >= _CONN_ERRORS_BEFORE_REFRESH:
            wlog.info(
              f"Worker {worker_id}: {conn_errors} "
              f"connection errors on {ep_display}, "
              f"refreshing S3 client"
            )
            try:
              client = self._create_s3_client(endpoint_url=ep)
            except Exception as client_err:
              wlog.error(
                f"Worker {worker_id} client refresh "
                f"failed: {client_err}"
              )
            conn_errors = 0
        elif not error_code:
          conn_errors = 0

        if think_secs > 0:
          self._stop_event.wait(think_secs)
      except Exception as err:
        consecutive_errors += 1
        wlog.error(
          f"Worker {worker_id} iteration error "
          f"(#{consecutive_errors}) endpoint={ep_display}: "
          f"{type(err).__name__}: {err}\n"
          f"{traceback.format_exc()}"
        )
        if consecutive_errors >= self._MAX_CONSECUTIVE_ERRORS:
          wlog.warning(
            f"Worker {worker_id}: {consecutive_errors} "
            f"consecutive errors on {ep_display}, "
            f"recreating S3 client"
          )
          try:
            client = self._create_s3_client(endpoint_url=ep)
          except Exception as client_err:
            wlog.error(
              f"Worker {worker_id} client recreation "
              f"failed: {client_err}"
            )
          consecutive_errors = 0
        backoff = min(
          self._ERROR_BACKOFF_SECS * consecutive_errors,
          30.0,
        )
        self._stop_event.wait(backoff)
    wlog.info(
      f"Worker {worker_id} STOPPED after {op_count} ops "
      f"run_id={self.config.run_id} endpoint={ep_display}"
    )

  def _report_loop(self):
    """Periodically send stats to the portal and log progress."""
    log_counter = 0
    log_every = max(
      1, 30 // max(self.config.report_interval_secs, 1),
    )
    while not self._stop_event.is_set():
      time.sleep(self.config.report_interval_secs)
      self._send_report()
      log_counter += 1
      if log_counter % log_every == 0:
        self._log_progress_summary()
      with self._stats_lock:
        for stat in self._stats.values():
          stat.reset_latencies()

  def _log_progress_summary(self):
    """Log a human-readable snapshot of current progress."""
    with self._stats_lock:
      total_ops = sum(s.total for s in self._stats.values())
      total_pass = sum(s.passed for s in self._stats.values())
      total_fail = sum(s.failed for s in self._stats.values())
      op_breakdown = ", ".join(
        f"{name}={s.total}({s.failed}F)"
        for name, s in self._stats.items()
        if s.total > 0
      )
      wr_gb = self._bytes_written / (1024 ** 3)
      rd_gb = self._bytes_read / (1024 ** 3)
      err_summary = ", ".join(
        f"{k}={v}" for k, v in self._errors.items()
      ) if self._errors else "none"
      suppressed = self._puts_suppressed

    elapsed = self.elapsed_secs
    ops_per_sec = total_ops / max(elapsed, 1)
    sf_status = ""
    if self._storage_full_until > 0:
      remaining = max(
        0, self._storage_full_until - time.monotonic(),
      )
      sf_status = f" | STORAGE_FULL(retry in {remaining:.0f}s)"
    logger.info(
      f"PROGRESS run_id={self.config.run_id} | "
      f"elapsed={elapsed:.0f}s | "
      f"ops={total_ops} (pass={total_pass}, "
      f"fail={total_fail}) | "
      f"ops/s={ops_per_sec:.1f} | "
      f"written={wr_gb:.2f}GB read={rd_gb:.2f}GB | "
      f"keys={len(self._known_keys)} | "
      f"by_op=[{op_breakdown}] | "
      f"errors=[{err_summary}]"
      f"{sf_status}"
      + (f" | puts_suppressed={suppressed}"
         if suppressed else "")
    )

  def _send_report(self):
    """POST current stats to the portal."""
    if not self.config.portal_url or not self.config.run_id:
      return
    snapshot = self.get_stats()
    url = (
      f"{self.config.portal_url}"
      f"/api/runs/{self.config.run_id}/report"
    )
    try:
      resp = requests.post(url, json=snapshot, timeout=5)
      if resp.status_code != 200:
        logger.warning(
          f"Report POST to portal returned {resp.status_code}"
        )
    except Exception as err:
      logger.warning(f"Report send to portal failed: {err}")

  def get_stats(self) -> dict:
    """Return a full stats snapshot including agent identity."""
    with self._stats_lock:
      ops = {}
      for name, stat in self._stats.items():
        ops[name] = stat.snapshot()
      all_samples = []
      for samples_list in self._error_samples.values():
        all_samples.extend(samples_list)
      all_samples.sort(
        key=lambda s: s.get("timestamp", 0), reverse=True,
      )

      result = {
        "state": self._state,
        "run_id": self.config.run_id,
        "elapsed_secs": round(self.elapsed_secs, 1),
        "operations": ops,
        "errors": dict(self._errors),
        "error_samples": all_samples,
        "known_keys": len(self._known_keys),
        "bytes_written": self._bytes_written,
        "bytes_read": self._bytes_read,
        "agent_host": self.config.agent_host,
        "storage_full": self._storage_full_until > 0,
        "puts_suppressed": self._puts_suppressed,
        "buckets_active": len(self._buckets),
      }
      if self._init_error:
        result["init_error"] = self._init_error
      return result

  def start(self):
    """Start the workload engine.

    Returns immediately after launching a background init thread.
    State transitions: idle -> initializing -> running (or failed).
    """
    if self._state in ("running", "initializing"):
      raise RuntimeError("Engine already running")

    self._state = "initializing"
    self._init_error = None
    self._stop_event.clear()
    self._start_time = time.time()

    run_id = self.config.run_id or "unknown"
    log_dir = os.path.dirname(
      os.path.abspath(__file__),
    )
    log_dir = os.path.join(
      os.path.dirname(log_dir), "logs",
    )
    os.makedirs(log_dir, exist_ok=True)
    self._error_log_path = os.path.join(
      log_dir, f"errors_{run_id}.jsonl",
    )

    init_thread = threading.Thread(
      target=self._init_and_run, daemon=True,
      name="nuload-init",
    )
    init_thread.start()

    ep_count = len(self.config.endpoints) or 1
    ep_list = ", ".join(
      self.config.endpoints[:5],
    ) if self.config.endpoints else self.config.credentials.endpoint_url
    if ep_count > 5:
      ep_list += f" ... (+{ep_count - 5} more)"
    logger.info(
      f"Engine INITIALIZING: run_id={self.config.run_id} | "
      f"endpoints=[{ep_list}] ({ep_count} total) | "
      f"concurrency={self.config.concurrency} | "
      f"duration={self.config.duration_secs}s | "
      f"buckets={self.config.num_buckets} | "
      f"obj_size={self.config.object_min_bytes}-"
      f"{self.config.object_max_bytes}B | "
      f"agent_host={self.config.agent_host}"
    )

  def _init_and_run(self):
    """Background init: create buckets, seed objects, launch workers.

    If any step fails fatally, the engine transitions to 'failed'.
    Staggers startup across agents to avoid thundering herd on the
    S3 endpoint during bucket creation.
    """
    max_bucket_retries = 10
    bucket_retry_delay = 5

    jitter = random.uniform(0, 5.0)
    logger.info(
      f"Init jitter: waiting {jitter:.1f}s before "
      f"bucket creation"
    )
    if self._stop_event.wait(jitter):
      self._state = "idle"
      return

    try:
      client = self._create_s3_client()
      self._ensure_buckets(client)

      attempt = 0
      while not self._buckets and attempt < max_bucket_retries:
        if self._stop_event.is_set():
          break
        attempt += 1
        wait_secs = min(bucket_retry_delay * attempt, 30)
        discover = attempt % 2 == 1
        logger.warning(
          f"No buckets available yet (attempt {attempt}/"
          f"{max_bucket_retries}), retrying in {wait_secs}s "
          f"(mode={'discover' if discover else 'create'})"
        )
        self._stop_event.wait(wait_secs)
        if self._stop_event.is_set():
          break
        try:
          client = self._create_s3_client()
        except Exception:
          pass
        self._ensure_buckets(client, discover_only=discover)

      if not self._buckets:
        raise RuntimeError(
          "No buckets available after "
          f"{max_bucket_retries} retries -- endpoint may "
          f"be unreachable"
        )

      if self._stop_event.is_set():
        self._state = "idle"
        return

      prefix = self.config.object_prefix
      min_b = self.config.object_min_bytes
      max_b = self.config.object_max_bytes
      logger.info("Seeding initial objects...")
      for bucket in self._buckets[:3]:
        if self._stop_event.is_set():
          break
        for _ in range(5):
          key = s3_ops.random_key(prefix)
          try:
            result = s3_ops.put_object(
              client, bucket, key, min_b, max_b,
            )
            self._add_key(bucket, key)
            self._bytes_written += result.get("size", 0)
          except Exception:
            pass
    except Exception as err:
      logger.error(
        f"Engine init FAILED for run_id="
        f"{self.config.run_id}: "
        f"{type(err).__name__}: {err}"
      )
      self._init_error = (
        f"{type(err).__name__}: {str(err)[:300]}"
      )
      self._state = "failed"
      self._send_report()
      self._state = "idle"
      logger.info(
        f"Engine reset to idle after failed init "
        f"(run_id={self.config.run_id})"
      )
      return

    self._state = "running"

    self._executor = ThreadPoolExecutor(
      max_workers=self.config.concurrency,
      thread_name_prefix="nuload-worker",
    )
    futures = []
    for wid in range(self.config.concurrency):
      futures.append(
        self._executor.submit(self._worker_loop, wid)
      )

    self._report_thread = threading.Thread(
      target=self._report_loop, daemon=True,
    )
    self._report_thread.start()

    monitor = threading.Thread(
      target=self._wait_for_completion, args=(futures,),
      daemon=True,
    )
    monitor.start()

    ep_count = len(self.config.endpoints) or 1
    logger.info(
      f"Engine RUNNING: run_id={self.config.run_id} | "
      f"workers={self.config.concurrency} | "
      f"duration={self.config.duration_secs}s | "
      f"buckets={len(self._buckets)} | "
      f"endpoints={ep_count} | "
      f"obj_size={self.config.object_min_bytes}-"
      f"{self.config.object_max_bytes}B | "
      f"ops=[{', '.join(self._op_names)}] | "
      f"agent_host={self.config.agent_host}"
    )

  def _wait_for_completion(self, futures):
    """Monitor workers; restart any that crash while run is active.

    Workers should never crash thanks to the inner try/except in
    _worker_loop, but this is a safety net.
    """
    worker_futures = {
      wid: fut for wid, fut in enumerate(futures)
    }
    restart_counts = {wid: 0 for wid in worker_futures}
    total_restarts = 0

    while worker_futures and self._state == "running":
      if self._stop_event.is_set():
        break
      done_workers = []
      for wid, fut in worker_futures.items():
        if not fut.done():
          continue
        exc = fut.exception()
        if exc is None:
          done_workers.append(wid)
          continue
        wlog.error(
          f"Worker {wid} CRASHED: "
          f"{type(exc).__name__}: {exc}"
        )
        if total_restarts < self._MAX_WORKER_RESTARTS:
          total_restarts += 1
          restart_counts[wid] = (
            restart_counts.get(wid, 0) + 1
          )
          wlog.info(
            f"Worker {wid} RESTARTING "
            f"(attempt {restart_counts[wid]}, "
            f"total restarts {total_restarts})"
          )
          worker_futures[wid] = self._executor.submit(
            self._worker_loop, wid,
          )
        else:
          wlog.error(
            f"Worker {wid} NOT restarted: "
            f"max restarts ({self._MAX_WORKER_RESTARTS}) "
            f"reached"
          )
          done_workers.append(wid)

      for wid in done_workers:
        worker_futures.pop(wid, None)

      if worker_futures:
        self._stop_event.wait(2)

    if self._state == "running":
      logger.info("All workers finished, auto-completing")
      self.stop()

  def stop(self):
    """Gracefully stop the engine."""
    if self._state not in (
      "running", "stopping", "initializing",
    ):
      return
    prev_state = self._state
    self._state = "stopping"
    self._stop_event.set()
    if self._executor:
      try:
        self._executor.shutdown(
          wait=True, cancel_futures=True,
        )
      except Exception:
        pass
      self._executor = None
    self._state = "idle"
    if prev_state == "running":
      self._send_report()
      self._log_progress_summary()
    logger.info(
      f"Engine STOPPED: run_id={self.config.run_id}, "
      f"prev_state={prev_state}, "
      f"elapsed={self.elapsed_secs:.1f}s"
    )
