"""Shared configuration and data models for agent services."""
from __future__ import annotations

import os
from pathlib import Path
from typing import Optional

from pydantic import BaseModel, Field

AGENT_DIR = Path(__file__).resolve().parent.parent
PROJECT_DIR = AGENT_DIR.parent
LOG_DIR = PROJECT_DIR / "logs"
RUN_DIR = PROJECT_DIR / "run"
SPOOL_DIR = Path(os.environ.get(
  "NULOAD_SPOOL_DIR", "/tmp/nuload-runs",
))

AGENT_PORT = int(os.environ.get("NULOAD_AGENT_PORT", 9100))
RUNNER_SOCKET = str(SPOOL_DIR / "runner.sock")


class S3Credentials(BaseModel):
  """S3 endpoint credentials."""
  access_key: str
  secret_key: str
  endpoint_url: str
  use_ssl: bool = True
  verify_ssl: bool = False
  region: str = "us-east-1"


class OperationMix(BaseModel):
  """Weighted operation mix (values are relative weights, not %)."""
  put_object: int = Field(default=40, ge=0)
  get_object: int = Field(default=30, ge=0)
  head_object: int = Field(default=5, ge=0)
  copy_object: int = Field(default=5, ge=0)
  list_objects: int = Field(default=10, ge=0)
  delete_object: int = Field(default=10, ge=0)
  multipart_upload: int = Field(default=0, ge=0)

  def as_weights(self) -> list:
    """Return non-zero operations as (name, weight) pairs."""
    return [
      (name, weight) for name, weight in [
        ("put_object", self.put_object),
        ("get_object", self.get_object),
        ("head_object", self.head_object),
        ("copy_object", self.copy_object),
        ("list_objects", self.list_objects),
        ("delete_object", self.delete_object),
        ("multipart_upload", self.multipart_upload),
      ] if weight > 0
    ]


class WorkloadConfig(BaseModel):
  """Full workload configuration sent from the portal."""
  run_id: Optional[int] = None
  portal_url: Optional[str] = None
  agent_host: str = ""
  credentials: S3Credentials
  endpoints: list = Field(default_factory=list)
  bucket_prefix: str = "nuload"
  object_prefix: str = "NuLoadObj_"
  num_buckets: int = Field(default=10, ge=1)
  concurrency: int = Field(default=10, ge=1, le=500)
  duration_secs: int = Field(default=3600, ge=1)
  operation_mix: OperationMix = Field(
    default_factory=OperationMix,
  )
  object_min_bytes: int = Field(default=1024, ge=1)
  object_max_bytes: int = Field(default=67108864, ge=1)
  multipart_threshold_bytes: int = Field(default=52428800)
  multipart_chunk_bytes: int = Field(default=10485760)
  report_interval_secs: int = Field(default=10, ge=1)
  ramp_up_secs: int = Field(default=0, ge=0)
  think_time_ms: int = Field(default=0, ge=0)
