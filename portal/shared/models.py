from __future__ import annotations

from typing import Optional

from pydantic import BaseModel, Field


# ---------------------------------------------------------------------------
# Cluster models
# ---------------------------------------------------------------------------

class ClusterConfig(BaseModel):
  """Infrastructure config stored as JSON inside the clusters table."""
  endpoints: list[str] = Field(
    default_factory=list,
    description="Object store S3 endpoint URLs",
  )
  access_key: str = ""
  secret_key: str = ""
  use_ssl: bool = True
  cluster_ips: list[str] = Field(
    default_factory=list,
    description="PC/PE IPs for FATAL/crash monitoring",
  )
  pc_user: str = "admin"
  pc_password: str = ""
  ssh_user: str = "nutanix"
  ssh_password: str = ""


class ClusterCreate(BaseModel):
  """Request body for creating a cluster."""
  name: str
  description: str = ""
  config: ClusterConfig


class ClusterUpdate(BaseModel):
  """Request body for updating a cluster."""
  name: Optional[str] = None
  description: Optional[str] = None
  config: Optional[ClusterConfig] = None


class ClusterOut(BaseModel):
  """Response model for a cluster."""
  id: int
  name: str
  description: str
  config: ClusterConfig
  created_at: str
  updated_at: str


# ---------------------------------------------------------------------------
# S3 operation mix
# ---------------------------------------------------------------------------

class S3OperationMix(BaseModel):
  """Weighted operation mix for S3 operations."""
  put_object: int = Field(default=40, ge=0, le=100)
  get_object: int = Field(default=30, ge=0, le=100)
  head_object: int = Field(default=5, ge=0, le=100)
  copy_object: int = Field(default=5, ge=0, le=100)
  list_objects: int = Field(default=10, ge=0, le=100)
  delete_object: int = Field(default=10, ge=0, le=100)
  multipart_upload: int = Field(default=0, ge=0, le=100)


# ---------------------------------------------------------------------------
# Test profile models
# ---------------------------------------------------------------------------

class TestProfileConfig(BaseModel):
  """Workload configuration for a longevity test profile.

  Legacy fields (endpoints, access_key, secret_key, use_ssl,
  cluster_ips) are kept for deserialization of old data but are
  ignored at runtime -- the linked Cluster provides these values.
  """
  endpoints: list[str] = Field(
    default_factory=list,
    description="(legacy) Object store endpoint URLs",
  )
  access_key: str = ""
  secret_key: str = ""
  use_ssl: bool = True
  bucket_prefix: str = "nuload"
  object_prefix: str = "NuLoadObj_"
  concurrency: int = Field(default=10, ge=1, le=500)
  duration_hours: float = Field(default=1.0, ge=0.01)
  operation_mix: S3OperationMix = Field(
    default_factory=S3OperationMix,
  )
  object_min_size_mb: float = Field(default=0.1, ge=0.001)
  object_max_size_mb: float = Field(default=64.0, ge=0.001)
  num_buckets: int = Field(default=10, ge=1)
  multipart_threshold_mb: float = Field(default=50.0)
  multipart_chunk_mb: float = Field(default=10.0)
  ramp_up_secs: int = Field(
    default=0, ge=0,
    description="Gradually ramp concurrency over N seconds",
  )
  think_time_ms: int = Field(
    default=0, ge=0,
    description="Delay between operations per worker (ms)",
  )
  report_interval_secs: int = Field(
    default=10, ge=1,
    description="How often agents send stats to the portal",
  )
  cluster_ips: list[str] = Field(
    default_factory=list,
    description="(legacy) PC/PE CVM IPs for FATAL/crash monitoring",
  )


class TestProfileCreate(BaseModel):
  """Request body for creating a test profile."""
  name: str
  description: str = ""
  config: TestProfileConfig
  agent_ids: list[int] = Field(default_factory=list)
  cluster_id: Optional[int] = None


class TestProfileUpdate(BaseModel):
  """Request body for updating a test profile."""
  name: Optional[str] = None
  description: Optional[str] = None
  config: Optional[TestProfileConfig] = None
  agent_ids: Optional[list[int]] = None
  cluster_id: Optional[int] = None


class TestProfileOut(BaseModel):
  """Response model for a test profile."""
  id: int
  name: str
  description: str
  config: TestProfileConfig
  agent_ids: list[int] = Field(default_factory=list)
  cluster_id: Optional[int] = None
  cluster_name: Optional[str] = None
  created_at: str
  updated_at: str


class AgentCreate(BaseModel):
  """Request body for registering an agent."""
  host: str
  port: int = 9100
  label: str = ""
  group_name: str = ""


class AgentOut(BaseModel):
  """Response model for an agent."""
  id: int
  host: str
  port: int
  label: str
  group_name: str = ""
  status: str
  last_seen: Optional[str] = None
  created_at: str


class AgentDeploy(BaseModel):
  """Request body for deploying an agent to a remote host."""
  host: str
  ssh_user: str = "nutanix"
  ssh_password: str = ""
  ssh_key_path: str = ""
  port: int = 9100
  label: str = ""
  group_name: str = ""


class AgentUpdate(BaseModel):
  """Request body for updating agent metadata."""
  label: Optional[str] = None
  group_name: Optional[str] = None


class RunCreate(BaseModel):
  """Request body for starting a new run.

  Agent IDs are read from the profile. The run is queued if any
  assigned agent is currently busy, and auto-dispatched when free.
  """
  profile_id: int


class RunReport(BaseModel):
  """Metrics report pushed by the agent during a run."""
  state: str = ""
  run_id: Optional[int] = None
  elapsed_secs: float = 0
  operations: dict = Field(default_factory=dict)
  errors: dict = Field(default_factory=dict)
  error_samples: list = Field(default_factory=list)
  known_keys: int = 0
  bytes_written: int = 0
  bytes_read: int = 0
  agent_host: str = ""
  init_error: Optional[str] = None


class RunAgentInfo(BaseModel):
  """Lightweight agent info embedded in RunOut."""
  id: int
  host: str
  port: int
  label: str = ""
  group_name: str = ""


class RunOut(BaseModel):
  """Response model for a run."""
  id: int
  profile_id: int
  agent_id: int
  agent_ids: list[int] = Field(default_factory=list)
  cluster_id: Optional[int] = None
  status: str
  agent_host: str = ""
  profile_name: str = ""
  duration_secs: int = 3600
  started_at: Optional[str] = None
  stopped_at: Optional[str] = None
  error_message: Optional[str] = None
  paused_at: Optional[str] = None
  elapsed_at_pause: float = 0.0
  last_report: Optional[dict] = None
  agent_reports: dict = Field(default_factory=dict)
  agent_details: list[RunAgentInfo] = Field(default_factory=list)
  created_at: str


class WorkflowStep(BaseModel):
  """A single step in a workflow."""
  id: str
  type: str
  label: str = ""
  params: dict = Field(default_factory=dict)


class WorkflowCreate(BaseModel):
  """Request body for creating/updating a workflow."""
  name: str
  description: str = ""
  steps: list[WorkflowStep] = Field(default_factory=list)
  cluster_id: Optional[int] = None


class WorkflowOut(BaseModel):
  """Response model for a workflow."""
  id: int
  name: str
  description: str
  steps: list[dict] = Field(default_factory=list)
  status: str
  last_result: Optional[dict] = None
  cluster_id: Optional[int] = None
  cluster_name: Optional[str] = None
  created_at: str
  updated_at: str


class WorkflowExecute(BaseModel):
  """Request body for executing a workflow on an agent."""
  agent_id: int
  cluster_id: Optional[int] = None
  endpoint_url: str = ""
  access_key: str = ""
  secret_key: str = ""
  use_ssl: bool = True


class WorkflowStepReport(BaseModel):
  """Progress report for a single workflow step from the agent."""
  step_id: str
  status: str = ""
  message: str = ""
  elapsed_ms: float = 0
  result: dict = Field(default_factory=dict)
