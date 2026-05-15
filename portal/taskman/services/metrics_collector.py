"""Metrics collector that reads agent reports from the DB and exposes
them as Prometheus metrics.

Cumulative counts are exposed as Counters so Grafana can use rate()
and increase(). Latencies and point-in-time values stay as Gauges.
"""
import json
import logging

from prometheus_client import Counter, Gauge

from portal.shared.db import get_db

logger = logging.getLogger("nuload.metrics")

s3_ops_total = Counter(
  "nuload_s3_ops_total",
  "Cumulative S3 API calls by operation and status",
  ["run_id", "operation", "status"],
)

s3_ops_rate = Gauge(
  "nuload_s3_ops_rate",
  "Instantaneous ops/sec by operation",
  ["run_id", "operation"],
)

s3_fail_ratio = Gauge(
  "nuload_s3_fail_ratio",
  "Failure rate (0-1) by operation",
  ["run_id", "operation"],
)

s3_latency = Gauge(
  "nuload_s3_latency_ms",
  "S3 operation latency percentiles",
  ["run_id", "operation", "percentile"],
)

s3_errors = Counter(
  "nuload_s3_error_count",
  "S3 error counts by run and error type",
  ["run_id", "error_type"],
)

s3_bytes_written = Counter(
  "nuload_s3_bytes_written",
  "Total bytes written to the object store (PUT + multipart)",
  ["run_id"],
)

s3_write_throughput = Gauge(
  "nuload_s3_write_throughput_mbps",
  "Write throughput in MB/s",
  ["run_id"],
)

run_elapsed = Gauge(
  "nuload_run_elapsed_secs",
  "Elapsed seconds for each active run",
  ["run_id"],
)

_prev_totals: dict[str, float] = {}
_prev_errors: dict[str, float] = {}


def _inc_counter_to(counter, labels: dict, target: float):
  """Increment a Counter so its value reaches `target`.

  Prometheus Counters only support inc(), so we track the previous
  value and increment by the delta.
  """
  label_key = "|".join(f"{k}={v}" for k, v in sorted(labels.items()))
  metric_key = f"{counter._name}:{label_key}"
  prev = _prev_totals.get(metric_key, 0.0)
  delta = target - prev
  if delta > 0:
    counter.labels(**labels).inc(delta)
  _prev_totals[metric_key] = target


def _inc_error_to(counter, labels: dict, target: float):
  """Same as _inc_counter_to but uses a separate prev dict."""
  label_key = "|".join(f"{k}={v}" for k, v in sorted(labels.items()))
  metric_key = f"{counter._name}:{label_key}"
  prev = _prev_errors.get(metric_key, 0.0)
  delta = target - prev
  if delta > 0:
    counter.labels(**labels).inc(delta)
  _prev_errors[metric_key] = target


def collect_all_active_runs():
  """Read last_report from all active runs and sync to Prometheus."""
  with get_db() as conn:
    rows = conn.execute(
      "SELECT id, last_report FROM runs WHERE status = 'running'"
    ).fetchall()

  for row in rows:
    rid = str(row["id"])
    raw = row["last_report"]
    if not raw:
      continue

    try:
      report = json.loads(raw)
    except (json.JSONDecodeError, TypeError):
      continue

    elapsed = report.get("elapsed_secs", 0)
    run_elapsed.labels(run_id=rid).set(elapsed)

    for op_name, op_data in report.get("operations", {}).items():
      total = op_data.get("total", 0)
      passed = op_data.get("pass", 0)
      failed = op_data.get("fail", 0)

      _inc_counter_to(s3_ops_total, {
        "run_id": rid, "operation": op_name, "status": "total",
      }, total)
      _inc_counter_to(s3_ops_total, {
        "run_id": rid, "operation": op_name, "status": "pass",
      }, passed)
      _inc_counter_to(s3_ops_total, {
        "run_id": rid, "operation": op_name, "status": "fail",
      }, failed)

      rate = total / max(elapsed, 1)
      s3_ops_rate.labels(
        run_id=rid, operation=op_name,
      ).set(round(rate, 2))

      fail_pct = failed / max(total, 1)
      s3_fail_ratio.labels(
        run_id=rid, operation=op_name,
      ).set(round(fail_pct, 4))

      for pct, val in op_data.get("latency_ms", {}).items():
        s3_latency.labels(
          run_id=rid, operation=op_name, percentile=pct,
        ).set(val)

    bw = report.get("bytes_written", 0)
    if bw > 0:
      _inc_counter_to(s3_bytes_written, {"run_id": rid}, bw)
      throughput_mbps = (bw / max(elapsed, 1)) / (1024 * 1024)
      s3_write_throughput.labels(run_id=rid).set(
        round(throughput_mbps, 2),
      )

    for err_type, count in report.get("errors", {}).items():
      _inc_error_to(s3_errors, {
        "run_id": rid, "error_type": err_type,
      }, count)
