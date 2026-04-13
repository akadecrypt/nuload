"""Sequential workflow engine for executing test-case steps."""
from __future__ import annotations

import io
import logging
import os
import random
import string
import threading
import time
from typing import Optional

import boto3
import requests
from botocore.config import Config as BotoConfig

logger = logging.getLogger("nuload.workflow")


def _random_key(prefix: str, length: int = 16) -> str:
  suffix = "".join(
    random.choices(string.ascii_lowercase + string.digits, k=length)
  )
  return f"{prefix}{suffix}"


def _random_payload(min_bytes: int, max_bytes: int) -> io.BytesIO:
  size = random.randint(min_bytes, max_bytes)
  return io.BytesIO(os.urandom(size))


class WorkflowEngine:
  """Executes a list of workflow steps sequentially."""

  def __init__(
    self,
    workflow_id: int,
    portal_url: str,
    steps: list[dict],
    credentials: dict,
  ):
    self.workflow_id = workflow_id
    self.portal_url = portal_url
    self.steps = steps
    self.credentials = credentials
    self._state = "idle"
    self._current_step_idx = -1
    self._results: list[dict] = []
    self._thread: Optional[threading.Thread] = None
    self._client = None

  @property
  def state(self) -> str:
    return self._state

  def get_status(self) -> dict:
    """Return current workflow execution status."""
    return {
      "workflow_id": self.workflow_id,
      "state": self._state,
      "current_step": self._current_step_idx,
      "total_steps": len(self.steps),
      "results": list(self._results),
    }

  def _create_client(self):
    creds = self.credentials
    return boto3.client(
      "s3",
      endpoint_url=creds.get("endpoint_url", ""),
      aws_access_key_id=creds.get("access_key", ""),
      aws_secret_access_key=creds.get("secret_key", ""),
      region_name="us-east-1",
      use_ssl=creds.get("use_ssl", True),
      verify=False,
      config=BotoConfig(
        retries={"max_attempts": 2, "mode": "standard"},
      ),
    )

  def start(self):
    """Start executing the workflow in a background thread."""
    if self._state == "running":
      raise RuntimeError("Workflow already running")
    self._state = "running"
    self._results = []
    self._client = self._create_client()
    self._thread = threading.Thread(
      target=self._run_all, daemon=True,
    )
    self._thread.start()

  def _report_step(
    self, step_id: str, status: str,
    message: str = "", elapsed_ms: float = 0,
    result: Optional[dict] = None,
  ):
    """POST step result back to the portal."""
    url = (
      f"{self.portal_url}"
      f"/api/workflows/{self.workflow_id}/report"
    )
    payload = {
      "step_id": step_id,
      "status": status,
      "message": message,
      "elapsed_ms": round(elapsed_ms, 1),
      "result": result or {},
    }
    try:
      requests.post(url, json=payload, timeout=10)
    except Exception as err:
      logger.warning(
        f"Workflow {self.workflow_id}: report POST failed "
        f"for step '{step_id}': {err}"
      )

  def _run_all(self):
    """Execute all steps sequentially."""
    logger.info(
      f"Workflow {self.workflow_id}: executing "
      f"{len(self.steps)} steps"
    )
    abort = False
    passed_count = 0
    failed_count = 0
    skipped_count = 0
    for idx, step in enumerate(self.steps):
      self._current_step_idx = idx
      step_id = step.get("id", f"step_{idx}")
      step_type = step.get("type", "unknown")
      params = step.get("params", {})

      if abort:
        logger.info(
          f"Workflow {self.workflow_id}: step "
          f"{idx + 1}/{len(self.steps)} '{step_id}' "
          f"({step_type}) SKIPPED (earlier failure)"
        )
        self._report_step(step_id, "skipped", "Skipped due to earlier failure")
        self._results.append({
          "step_id": step_id, "status": "skipped",
        })
        skipped_count += 1
        continue

      logger.info(
        f"Workflow {self.workflow_id}: step "
        f"{idx + 1}/{len(self.steps)} '{step_id}' "
        f"({step_type}) RUNNING"
      )
      self._report_step(step_id, "running")

      start_time = time.monotonic()
      try:
        result = self._execute_step(step_type, params)
        elapsed = (time.monotonic() - start_time) * 1000
        logger.info(
          f"Workflow {self.workflow_id}: step '{step_id}' "
          f"PASSED ({elapsed:.0f}ms) - "
          f"{result.get('message', 'OK')}"
        )
        self._report_step(
          step_id, "passed",
          message=result.get("message", "OK"),
          elapsed_ms=elapsed,
          result=result,
        )
        self._results.append({
          "step_id": step_id, "status": "passed",
          "elapsed_ms": round(elapsed, 1),
          "result": result,
        })
        passed_count += 1
      except Exception as err:
        elapsed = (time.monotonic() - start_time) * 1000
        msg = f"{type(err).__name__}: {err}"
        logger.error(
          f"Workflow {self.workflow_id}: step '{step_id}' "
          f"FAILED ({elapsed:.0f}ms) - {msg}"
        )
        self._report_step(
          step_id, "failed", message=msg,
          elapsed_ms=elapsed,
        )
        self._results.append({
          "step_id": step_id, "status": "failed",
          "elapsed_ms": round(elapsed, 1),
          "error": msg,
        })
        failed_count += 1
        if params.get("continue_on_failure") is not True:
          abort = True

    self._state = "completed" if not abort else "failed"
    logger.info(
      f"Workflow {self.workflow_id} FINISHED: {self._state} "
      f"(passed={passed_count}, failed={failed_count}, "
      f"skipped={skipped_count})"
    )

  def _execute_step(self, step_type: str, params: dict) -> dict:
    """Dispatch to the appropriate step handler."""
    handler = getattr(self, f"_step_{step_type}", None)
    if handler is None:
      raise ValueError(f"Unknown step type: {step_type}")
    return handler(params)

  def _step_create_bucket(self, params: dict) -> dict:
    bucket = params["bucket_name"]
    try:
      self._client.create_bucket(Bucket=bucket)
    except self._client.exceptions.BucketAlreadyOwnedByYou:
      return {"message": f"Bucket '{bucket}' already exists"}
    except self._client.exceptions.BucketAlreadyExists:
      return {"message": f"Bucket '{bucket}' already exists"}
    return {"message": f"Created bucket '{bucket}'"}

  def _step_delete_bucket(self, params: dict) -> dict:
    bucket = params["bucket_name"]
    if params.get("force"):
      paginator = self._client.get_paginator(
        "list_objects_v2"
      )
      for page in paginator.paginate(Bucket=bucket):
        objects = page.get("Contents", [])
        if objects:
          self._client.delete_objects(
            Bucket=bucket,
            Delete={
              "Objects": [
                {"Key": obj["Key"]} for obj in objects
              ]
            },
          )
    self._client.delete_bucket(Bucket=bucket)
    return {"message": f"Deleted bucket '{bucket}'"}

  def _step_head_bucket(self, params: dict) -> dict:
    bucket = params["bucket_name"]
    self._client.head_bucket(Bucket=bucket)
    return {"message": f"Bucket '{bucket}' exists"}

  def _step_put_bucket_policy(self, params: dict) -> dict:
    import json
    bucket = params["bucket_name"]
    policy = params.get("policy", "{}")
    if isinstance(policy, dict):
      policy = json.dumps(policy)
    self._client.put_bucket_policy(
      Bucket=bucket, Policy=policy,
    )
    return {"message": f"Policy set on '{bucket}'"}

  def _step_delete_bucket_policy(self, params: dict) -> dict:
    bucket = params["bucket_name"]
    self._client.delete_bucket_policy(Bucket=bucket)
    return {"message": f"Policy removed from '{bucket}'"}

  def _step_put_objects(self, params: dict) -> dict:
    bucket = params["bucket_name"]
    count = params.get("count", 1)
    prefix = params.get("prefix", "wf_obj_")
    min_bytes = int(params.get("size_min_mb", 0.001) * 1024 * 1024)
    max_bytes = int(params.get("size_max_mb", 1) * 1024 * 1024)
    total_bytes = 0
    keys_created = []
    for _ in range(count):
      key = _random_key(prefix)
      body = _random_payload(min_bytes, max_bytes)
      size = body.getbuffer().nbytes
      self._client.put_object(
        Bucket=bucket, Key=key, Body=body,
      )
      total_bytes += size
      keys_created.append(key)
    return {
      "message": f"Uploaded {count} objects to '{bucket}'",
      "keys": keys_created[:20],
      "total_bytes": total_bytes,
    }

  def _step_get_object(self, params: dict) -> dict:
    bucket = params["bucket_name"]
    key = params["key"]
    resp = self._client.get_object(Bucket=bucket, Key=key)
    data = resp["Body"].read()
    return {
      "message": f"Downloaded '{key}' ({len(data)} bytes)",
      "size": len(data),
    }

  def _step_head_object(self, params: dict) -> dict:
    bucket = params["bucket_name"]
    key = params["key"]
    resp = self._client.head_object(Bucket=bucket, Key=key)
    return {
      "message": f"HEAD '{key}': {resp.get('ContentLength', 0)} bytes",
      "content_length": resp.get("ContentLength", 0),
    }

  def _step_copy_object(self, params: dict) -> dict:
    bucket = params["bucket_name"]
    src = params["source_key"]
    dst = params.get("dest_key", _random_key("copy_"))
    self._client.copy_object(
      Bucket=bucket,
      CopySource={"Bucket": bucket, "Key": src},
      Key=dst,
    )
    return {"message": f"Copied '{src}' -> '{dst}'"}

  def _step_delete_object(self, params: dict) -> dict:
    bucket = params["bucket_name"]
    key = params["key"]
    self._client.delete_object(Bucket=bucket, Key=key)
    return {"message": f"Deleted '{key}'"}

  def _step_list_objects(self, params: dict) -> dict:
    bucket = params["bucket_name"]
    prefix = params.get("prefix", "")
    max_keys = params.get("max_keys", 1000)
    resp = self._client.list_objects_v2(
      Bucket=bucket, Prefix=prefix, MaxKeys=max_keys,
    )
    count = resp.get("KeyCount", 0)
    return {
      "message": f"Listed {count} objects in '{bucket}'",
      "count": count,
    }

  def _step_multipart_upload(self, params: dict) -> dict:
    bucket = params["bucket_name"]
    prefix = params.get("prefix", "mpu_")
    key = _random_key(prefix)
    size_mb = params.get("size_mb", 50)
    chunk_mb = params.get("chunk_mb", 10)
    total_size = int(size_mb * 1024 * 1024)
    chunk_bytes = int(chunk_mb * 1024 * 1024)

    mpu = self._client.create_multipart_upload(
      Bucket=bucket, Key=key,
    )
    upload_id = mpu["UploadId"]
    parts = []
    uploaded = 0
    part_num = 1
    try:
      while uploaded < total_size:
        remaining = total_size - uploaded
        this_chunk = min(chunk_bytes, remaining)
        body = io.BytesIO(os.urandom(this_chunk))
        resp = self._client.upload_part(
          Bucket=bucket, Key=key,
          UploadId=upload_id, PartNumber=part_num,
          Body=body,
        )
        parts.append({
          "PartNumber": part_num, "ETag": resp["ETag"],
        })
        uploaded += this_chunk
        part_num += 1
      self._client.complete_multipart_upload(
        Bucket=bucket, Key=key,
        UploadId=upload_id,
        MultipartUpload={"Parts": parts},
      )
    except Exception:
      self._client.abort_multipart_upload(
        Bucket=bucket, Key=key, UploadId=upload_id,
      )
      raise
    return {
      "message": f"MPU '{key}': {len(parts)} parts, {size_mb}MB",
      "key": key,
      "parts": len(parts),
    }

  def _step_wait(self, params: dict) -> dict:
    seconds = params.get("seconds", 1)
    time.sleep(seconds)
    return {"message": f"Waited {seconds}s"}

  def _step_log(self, params: dict) -> dict:
    message = params.get("message", "")
    logger.info(f"[Workflow {self.workflow_id}] {message}")
    return {"message": message}

  def _step_verify_bucket_exists(self, params: dict) -> dict:
    bucket = params["bucket_name"]
    self._client.head_bucket(Bucket=bucket)
    return {"message": f"Verified: bucket '{bucket}' exists"}

  def _step_verify_object_exists(self, params: dict) -> dict:
    bucket = params["bucket_name"]
    key = params["key"]
    self._client.head_object(Bucket=bucket, Key=key)
    return {"message": f"Verified: '{key}' exists in '{bucket}'"}

  def _step_verify_object_count(self, params: dict) -> dict:
    bucket = params["bucket_name"]
    prefix = params.get("prefix", "")
    expected = params.get("expected_count", 0)
    resp = self._client.list_objects_v2(
      Bucket=bucket, Prefix=prefix, MaxKeys=10000,
    )
    actual = resp.get("KeyCount", 0)
    if actual != expected:
      raise AssertionError(
        f"Expected {expected} objects, found {actual}"
      )
    return {
      "message": f"Verified: {actual} objects (expected {expected})",
      "actual": actual,
    }

  def _step_verify_access_denied(self, params: dict) -> dict:
    """Attempt an operation and expect it to fail with 403."""
    operation = params.get("operation", "get_object")
    bucket = params["bucket_name"]
    key = params.get("key", "test-key")
    try:
      if operation == "get_object":
        self._client.get_object(Bucket=bucket, Key=key)
      elif operation == "put_object":
        self._client.put_object(
          Bucket=bucket, Key=key, Body=b"test",
        )
      elif operation == "delete_object":
        self._client.delete_object(Bucket=bucket, Key=key)
      elif operation == "list_objects":
        self._client.list_objects_v2(Bucket=bucket)
      else:
        raise ValueError(f"Unsupported op: {operation}")
      raise AssertionError(
        f"{operation} succeeded but expected AccessDenied"
      )
    except self._client.exceptions.ClientError as err:
      code = err.response["Error"]["Code"]
      if code in ("AccessDenied", "403"):
        return {
          "message": f"Verified: {operation} correctly denied",
        }
      raise

  def _step_loop(self, params: dict) -> dict:
    """Placeholder -- loops are unrolled by the frontend."""
    return {"message": "Loop marker (no-op)"}
