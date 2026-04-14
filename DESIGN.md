# NuLoad Objects — System Design Document

> **Version**: 0.3.0
> **Last Updated**: March 2026

## 1. Overview

NuLoad Objects is a **distributed S3 longevity and load testing platform** purpose-built for Nutanix Objects. It orchestrates a fleet of remote agents that generate sustained S3 workloads against object store endpoints while simultaneously monitoring the underlying infrastructure for crashes, FATALs, and OOM events.

The system answers a critical testing question: *"Can our Objects cluster sustain continuous S3 operations for days/weeks without service degradation, crashes, or data corruption?"*

### 1.1 Key Capabilities

- Multi-agent parallel S3 load generation across multiple endpoints
- Configurable operation mix (PUT/GET/HEAD/COPY/LIST/DELETE/Multipart)
- Real-time metrics aggregation and visualization
- Automated cluster health monitoring (FATAL logs, crash signals, OOM)
- Workflow engine for sequential test-case execution
- One-click agent deployment and fleet-wide code updates
- Run queuing with auto-dispatch when agents become free

---

## 2. Architecture

```
 ┌─────────────────────────────────────────────────────────┐
 │                     USER BROWSER                        │
 │            Single-Page App (vanilla JS)                 │
 │   Dashboard │ Profiles │ Runs │ Agents │ Workflows      │
 └──────────────────────┬──────────────────────────────────┘
                        │  HTTP (REST API + Static Assets)
                        ▼
 ┌──────────────────────────────────────────────────────────┐
 │                PORTAL SERVER (port 8000)                 │
 │                                                         │
 │  ┌─────────┐ ┌──────────┐ ┌─────────┐ ┌─────────────┐  │
 │  │  Auth   │ │ Profiles │ │  Runs   │ │  Clusters   │  │
 │  │ Router  │ │  Router  │ │ Router  │ │   Router    │  │
 │  └─────────┘ └──────────┘ └────┬────┘ └─────────────┘  │
 │  ┌─────────┐ ┌──────────┐      │      ┌─────────────┐  │
 │  │ Agents  │ │Workflows │      │      │  Metrics    │  │
 │  │ Router  │ │  Router  │      │      │   Router    │  │
 │  └────┬────┘ └──────────┘      │      └──────┬──────┘  │
 │       │                        │              │         │
 │  ┌────▼────────────────────────▼──────────────▼──────┐  │
 │  │                   SERVICES                        │  │
 │  │  agent_client │ cluster_monitor │ metrics_collector│  │
 │  └───────────────────────┬───────────────────────────┘  │
 │                          │                              │
 │  ┌───────────────────────▼───────────────────────────┐  │
 │  │               SQLite (nuload.db)                  │  │
 │  │  clusters │ test_profiles │ agents │ runs │ wfs   │  │
 │  └───────────────────────────────────────────────────┘  │
 └──────────┬───────────────────────────────┬──────────────┘
            │ HTTP (start/stop/status)      │ SSH (deploy/monitor)
            ▼                               ▼
 ┌──────────────────┐            ┌─────────────────────┐
 │   AGENT FLEET    │            │  NUTANIX OBJECTS     │
 │                  │            │  INFRASTRUCTURE      │
 │ ┌──────────────┐ │            │                     │
 │ │ Agent 1:9100 │─┼─ boto3 ──▶│  S3 Endpoints       │
 │ │  S3 Engine   │ │            │  (4 VIPs per OSS)   │
 │ │  WF Engine   │ │            │                     │
 │ └──────────────┘ │            │  MSP K8s Workers    │
 │ ┌──────────────┐ │            │  (envoy, s3-adapter,│
 │ │ Agent 2:9100 │─┼─ boto3 ──▶│   atlas, zookeeper) │
 │ │  S3 Engine   │ │            │                     │
 │ └──────────────┘ │            │  Prism Central      │
 │ ┌──────────────┐ │            │  (objectstore API)  │
 │ │ Agent N:9100 │─┼─ boto3 ──▶│                     │
 │ └──────────────┘ │            └─────────────────────┘
 └──────────────────┘

 ┌────────────────┐     ┌────────────────┐
 │ Prometheus     │◀────│  Portal /metrics│
 │  (port 9090)  │     │  Agent /metrics │
 └───────┬────────┘     └────────────────┘
         │
 ┌───────▼────────┐
 │ Grafana (3000) │
 │ S3 Workload    │
 │ Dashboard      │
 └────────────────┘
```

### 2.1 Component Summary

| Component | Technology | Port | Role |
|-----------|-----------|------|------|
| Portal | FastAPI + SQLite | 8000 | Central orchestrator, API server, SPA host |
| Agent | FastAPI + boto3 | 9100 | S3 load generator, executes on remote VMs |
| Prometheus | Binary | 9090 | Time-series metrics storage |
| Grafana | Binary | 3000 | Dashboards and visualization |
| Frontend | Vanilla JS SPA | (via 8000) | User interface, no build step |

---

## 3. Entity Model

### 3.1 Entity Relationship Diagram

```
 ┌──────────┐     ┌───────────────┐     ┌──────────┐
 │ CLUSTER  │◀────│ TEST PROFILE  │────▶│  AGENTS  │
 │          │  FK │               │ M:N │          │
 │ endpoints│     │ config (mix,  │     │ host:port│
 │ creds    │     │  concurrency, │     │ status   │
 │ IPs      │     │  duration...) │     │ group    │
 └──────────┘     └───────┬───────┘     └──────────┘
                          │ FK
                    ┌─────▼─────┐
                    │   RUNS    │
                    │           │
                    │ status    │
                    │ reports   │
                    │ agent_ids │
                    └───────────┘

 ┌──────────┐
 │ WORKFLOW  │──────▶ Executed on a single Agent
 │ steps[]  │        with Cluster credentials
 └──────────┘
```

### 3.2 Table Descriptions

**`clusters`** — Centralized infrastructure configuration.

| Column | Type | Description |
|--------|------|-------------|
| id | INTEGER PK | Auto-increment ID |
| name | TEXT UNIQUE | Human-readable name (e.g., "LIKEYOU01-Objects") |
| description | TEXT | Optional notes |
| config_json | TEXT (JSON) | `ClusterConfig`: endpoints[], access_key, secret_key, use_ssl, cluster_ips[], pc_user, pc_password, ssh_user, ssh_password |
| deleted | INTEGER | Soft-delete flag (0=active, 1=deleted) |

**`test_profiles`** — Workload definitions that combine a Cluster with test parameters.

| Column | Type | Description |
|--------|------|-------------|
| id | INTEGER PK | Auto-increment ID |
| name | TEXT UNIQUE | Profile name |
| config_json | TEXT (JSON) | `TestProfileConfig`: operation_mix, concurrency, duration_hours, object sizes, bucket_prefix, ramp_up, think_time, etc. |
| agent_ids | TEXT | Comma-separated agent IDs assigned to this profile |
| cluster_id | INTEGER FK | Links to clusters.id for endpoint/credential resolution |
| deleted | INTEGER | Soft-delete flag |

**`agents`** — Registered load-generation hosts.

| Column | Type | Description |
|--------|------|-------------|
| id | INTEGER PK | Auto-increment ID |
| host | TEXT | IP address |
| port | INTEGER | Agent HTTP port (default 9100) |
| label | TEXT | Display label |
| group_name | TEXT | Logical grouping (e.g., "cluster-LIKEYOU01-Load-VMs") |
| status | TEXT | "online" / "offline" / "unknown" |
| last_seen | TEXT | ISO timestamp of last successful ping |

**`runs`** — Execution records for load tests.

| Column | Type | Description |
|--------|------|-------------|
| id | INTEGER PK | Auto-increment ID |
| profile_id | INTEGER FK | Which profile was executed |
| agent_id | INTEGER | Primary agent (legacy, for single-agent runs) |
| agent_ids | TEXT | Comma-separated IDs for multi-agent runs |
| status | TEXT | "queued" → "starting" → "running" → "completed" / "stopped" / "failed" |
| duration_secs | INTEGER | Planned duration |
| last_report | TEXT (JSON) | Latest aggregated metrics from all agents |
| final_report | TEXT (JSON) | Frozen snapshot when run ends (preserves data after agents reset) |
| error_message | TEXT | Error details if failed |

**`workflows`** — Sequential test-case definitions.

| Column | Type | Description |
|--------|------|-------------|
| id | INTEGER PK | Auto-increment ID |
| name | TEXT | Workflow name |
| steps_json | TEXT (JSON) | Array of WorkflowStep objects |
| cluster_id | INTEGER FK | Optional cluster link for credentials |
| status | TEXT | "draft" / "running" / "completed" / "failed" |
| last_result | TEXT (JSON) | Execution results per step |

---

## 4. Data Flows

### 4.1 Run Lifecycle (Load Test)

This is the primary flow — executing a sustained S3 load test across multiple agents.

```
 User clicks "Run" on a Profile
         │
         ▼
 ┌─ Portal: POST /api/runs/ ──────────────────────────────────┐
 │                                                             │
 │  1. Read profile config + cluster config                    │
 │  2. Resolve agent_ids from profile                          │
 │  3. Check if all agents are free                            │
 │     ├─ YES → status = "starting", dispatch immediately      │
 │     └─ NO  → status = "queued", wait for agents             │
 └─────────────┬───────────────────────────────────────────────┘
               │
               ▼  (dispatch_run)
 ┌─────────────────────────────────────────────────────────────┐
 │  For each agent:                                            │
 │   1. Build WorkloadConfig:                                  │
 │      - Resolve S3 credentials from Cluster entity           │
 │      - Pick endpoint (round-robin across cluster endpoints) │
 │      - Set portal_url for callback reporting                │
 │      - Convert profile config → agent config                │
 │   2. POST /start to agent with WorkloadConfig               │
 │   3. Agent responds immediately (init runs in background)   │
 │                                                             │
 │  If ALL agents accept → status = "running"                  │
 │  If ANY agent rejects → status = "failed" with error_msg    │
 └─────────────────────────────────────────────────────────────┘
               │
               ▼
 ┌─────── AGENT S3 ENGINE ────────────────────────────────────┐
 │                                                             │
 │  _init_and_run() (background thread):                       │
 │   1. Create boto3 S3 client                                 │
 │   2. _ensure_buckets(): head_bucket or create_bucket        │
 │      └─ Retry loop (10x, 5-30s backoff) if no buckets      │
 │   3. Seed initial objects (5 objects × 3 buckets)           │
 │   4. Launch ThreadPoolExecutor with N workers               │
 │   5. Each worker loops:                                     │
 │      a. Pick weighted random operation                      │
 │      b. Execute S3 op via boto3                             │
 │      c. Record latency, success/failure, bytes              │
 │      d. Handle errors (StorageFull, NoSuchKey, etc.)        │
 │   6. Reporter thread: POST /api/runs/{id}/report            │
 │      every report_interval_secs with aggregated stats       │
 │   7. Stop when: duration expires OR /stop received          │
 │                                                             │
 └─────────────────────────────────────────────────────────────┘
               │
               ▼  (every report_interval_secs)
 ┌─────── PORTAL: receive_report() ───────────────────────────┐
 │                                                             │
 │  1. Store per-agent report in agents_data[agent_host]       │
 │  2. Aggregate across all agents:                            │
 │     - Sum operations, errors, bytes_written, bytes_read     │
 │     - Weighted-average latencies                            │
 │     - Max elapsed_secs                                      │
 │  3. Determine run status:                                   │
 │     - All agents idle → "completed"                         │
 │     - Some failed, rest running → keep "running" (partial)  │
 │     - All done, some failed → "completed" with error_msg    │
 │     - All failed → "failed"                                 │
 │  4. Update DB: runs.last_report, runs.status                │
 │                                                             │
 └─────────────────────────────────────────────────────────────┘
```

### 4.2 Queue Poller

A background task runs every 10 seconds, checking for queued runs:

```
 queue_poller (asyncio task, started at portal boot)
         │
         ▼ every 10s
 1. SELECT runs WHERE status = 'queued' ORDER BY created_at
 2. For each queued run:
    a. Get assigned agent_ids from the profile
    b. Poll each agent's /status endpoint
    c. If ALL agents are idle:
       → dispatch_run() → status changes to "running"
    d. If any agent is busy:
       → skip, try again next cycle
```

### 4.3 Agent Deployment

```
 User clicks "Deploy Agent" with target IP
         │
         ▼
 Portal: POST /api/agents/deploy
         │
         ▼
 1. SSH into target host (paramiko)
 2. mkdir /home/{user}/nuload-agent/agent/
 3. SFTP upload all agent/*.py files + requirements.txt
 4. SSH exec: pip install -r requirements.txt
 5. SSH exec: pkill old agent process
 6. SSH exec: nohup uvicorn agent.main:app --host 0.0.0.0 --port 9100
 7. Wait 5s, then ping agent HTTP /health
 8. If healthy → INSERT into agents table, status = "online"
```

### 4.4 Credential Resolution Chain

When a run is dispatched, S3 credentials are resolved through this chain:

```
 Profile.cluster_id
     │
     ▼
 Cluster.config_json
     │
     ├─ endpoints[]     → S3 endpoint URLs (round-robin per agent)
     ├─ access_key      → S3 access key
     ├─ secret_key      → S3 secret key
     ├─ use_ssl         → HTTPS toggle
     ├─ cluster_ips[]   → PC/PE IPs for health monitoring
     ├─ pc_user         → Prism Central username
     ├─ pc_password     → Prism Central password
     ├─ ssh_user        → SSH user for MSP worker VMs
     └─ ssh_password    → SSH password for MSP worker VMs
```

If no cluster is linked (legacy profiles), credentials fall back to the profile's own `config_json` fields.

### 4.5 Cluster Health Monitoring

Runs every 30 seconds for all active runs:

```
 monitor_all_active_runs()
     │
     ▼
 1. JOIN runs + profiles + clusters for active runs
 2. For each run:
     │
     ▼
 resolve_cluster_ips(provided_ips)
     │
     ├─ Try each IP as Prism Central:
     │   POST /oss/api/nutanix/v3/objectstores/list
     │   └─ If objectstores found:
     │       GET /api/microseg/v1/msp-clusters
     │       → Extract K8s worker IPs
     │
     └─ If not a PC → treat as direct CVM/MSP IP
     │
     ▼
 For each resolved MSP worker IP:
     ├─ check_fatals(): SSH → grep FATAL logs → count
     ├─ check_crashes(): SSH → grep SIGSEGV/SIGABRT → count
     └─ check_crashes(): SSH → dmesg OOM-killer → count
     │
     ▼
 Export to Prometheus gauges:
     nuload_cluster_fatals_total{run_id, node, category}
     nuload_cluster_crashes_total{run_id, node, category}
```

---

## 5. Agent S3 Engine Internals

The S3 engine (`agent/s3_engine.py`) is the core workload generator. Each agent runs one engine instance at a time.

### 5.1 State Machine

```
 idle ──▶ initializing ──▶ running ──▶ idle
                │                        ▲
                └── failed ──────────────┘
                    (auto-reset after report)
```

### 5.2 Worker Architecture

```
 ┌─ WorkloadEngine ─────────────────────────────────────────┐
 │                                                           │
 │  ThreadPoolExecutor (concurrency workers)                 │
 │  ┌─────────┐ ┌─────────┐ ┌─────────┐     ┌─────────┐    │
 │  │Worker 1 │ │Worker 2 │ │Worker 3 │ ... │Worker N │    │
 │  │  loop:  │ │  loop:  │ │  loop:  │     │  loop:  │    │
 │  │  pick op│ │  pick op│ │  pick op│     │  pick op│    │
 │  │  exec op│ │  exec op│ │  exec op│     │  exec op│    │
 │  │  record │ │  record │ │  record │     │  record │    │
 │  └─────────┘ └─────────┘ └─────────┘     └─────────┘    │
 │                                                           │
 │  Reporter Thread (every report_interval_secs)             │
 │  ┌───────────────────────────────────────────────────┐    │
 │  │ Aggregate stats → POST /api/runs/{id}/report      │    │
 │  └───────────────────────────────────────────────────┘    │
 │                                                           │
 │  Shared State (thread-safe with locks):                   │
 │  • _ops_counter{operation → {total, pass, fail}}          │
 │  • _latency_windows{operation → deque of (ts, ms)}        │
 │  • _error_counter{error_type → count}                     │
 │  • _known_keys: list of (bucket, key) for GET/HEAD/COPY   │
 │  • _buckets: list of available bucket names                │
 │  • _bytes_written, _bytes_read                            │
 │  • _stop_event: threading.Event                           │
 └───────────────────────────────────────────────────────────┘
```

### 5.3 Operation Selection

Operations are selected via **weighted random sampling**:

```python
operation_mix = {
    "put_object": 40,      # 40% chance
    "get_object": 30,      # 30% chance
    "head_object": 5,      # 5% chance
    "copy_object": 5,      # 5% chance
    "list_objects": 10,    # 10% chance
    "delete_object": 10,   # 10% chance
    "multipart_upload": 0, # disabled
}
```

A cumulative weight array is precomputed at startup. Each worker generates a random number and uses binary search (`bisect`) to select the operation in O(log n).

### 5.4 Adaptive Error Handling

| Error Condition | Behavior |
|----------------|----------|
| **StorageFull** | Suppress all PUT operations for 120 seconds. Tracks suppression count. Auto-resumes. |
| **NoSuchKey** | Remove stale key from `_known_keys` tracking cache. Operation counted as success (expected during concurrent deletes). |
| **NoSuchBucket** | Attempt to recreate the bucket. If recreate fails, remove from bucket list. |
| **ConnectionClosedError** | Track consecutive failures per worker. After 10, recreate the boto3 S3 client. |
| **90%+ failure rate** (60s window) | All workers back off for 5 seconds to allow endpoint recovery. |
| **No buckets at init** | Retry up to 10 times with 5-30s backoff. Other agents may be creating them. |

### 5.5 Metrics Reported to Portal

Every `report_interval_secs` (default 10s), the agent sends:

```json
{
  "state": "running",
  "run_id": 29,
  "elapsed_secs": 3612.5,
  "agent_host": "10.36.9.201",
  "operations": {
    "put_object": { "total": 15420, "pass": 15380, "fail": 40,
                    "latency_ms": { "min": 12, "max": 890, "avg": 85, "p95": 210, "p99": 450 } },
    "get_object": { "total": 11200, "pass": 11180, "fail": 20, "latency_ms": { ... } }
  },
  "errors": { "StorageFull": 30, "ConnectionClosedError": 10 },
  "error_samples": [ { "ts": "...", "operation": "put_object", "code": "StorageFull", ... } ],
  "bytes_written": 1073741824,
  "bytes_read": 536870912,
  "known_keys": 25000
}
```

---

## 6. Frontend Architecture

### 6.1 SPA Routing

The frontend is a **zero-build vanilla JavaScript SPA**. Navigation uses hash-based routing (`#dashboard`, `#runs`, `#run/29`, etc.).

```
 index.html
     │
     ├─ Login Screen (session cookie auth)
     │
     └─ App Shell
         ├─ Sidebar Navigation
         │   ├─ #dashboard    → dashboard.js
         │   ├─ #designer     → test-designer.js (profiles)
         │   ├─ #workflows    → workflow-designer.js
         │   ├─ #clusters     → clusters.js
         │   ├─ #agents       → agents.js
         │   ├─ #runs         → run-manager.js
         │   └─ #editor       → code-editor.js
         │
         ├─ Detail Routes (matched via regex)
         │   ├─ #run/{id}     → run-detail.js
         │   ├─ #agent/{id}   → agent-detail.js
         │   ├─ #profile/{id} → test-designer.js
         │   ├─ #workflow/{id} → workflow-designer.js
         │   └─ #cluster/{id} → clusters.js
         │
         └─ Topbar (page title + context actions)
```

### 6.2 API Client

`api.js` provides a centralized HTTP client with:

- **4-second TTL cache** for GET requests (avoids re-fetching during rapid navigation)
- **Automatic cache invalidation** on mutations (POST/PUT/DELETE)
- **Error handling** with toast notifications
- Namespace-based organization: `api.profiles.list()`, `api.runs.create({...})`, etc.

### 6.3 Page Modules

Each page is a self-contained ES module exporting `mount`, `unmount`, and `setActions` functions:

| Module | Responsibility |
|--------|---------------|
| `dashboard.js` | Hero stats, Chart.js performance charts, agent fleet grid, recent runs table. Auto-refreshes every 30s. Uses `fleetStatus` API for live agent state. |
| `test-designer.js` | Profile card grid, 5-step wizard editor, profile detail page with run history. |
| `workflow-designer.js` | Workflow cards, drag-drop step editor with operation palette, execution modal. |
| `clusters.js` | Cluster card grid, CRUD editor, detail page showing linked profiles/workflows. |
| `agents.js` | Compact agent cards with live system metrics, deploy modal, group management. |
| `run-manager.js` | Run list with status badges, filters, bulk actions. |
| `run-detail.js` | Live stat tiles (with `data-stat` selectors for safe incremental updates), per-op breakdown table, error samples, Grafana embeds. Auto-refreshes. |
| `agent-detail.js` | System info (CPU/RAM/disk/network), run history, live workload view. |
| `code-editor.js` | In-browser syntax-highlighted editor for agent source files. Password-protected save with push-to-agents. |

---

## 7. Authentication & Security

### 7.1 Session-Based Auth

- Login: `POST /api/auth/login` with `{username, password}`
- Password hashed with SHA-256 and compared against env var `NULOAD_ADMIN_PASS` (default: `NuLoad@2026`)
- On success, a random 64-char hex token is set as an `httponly` cookie (`nuload_session`)
- Session TTL: 7 days
- All `/api/*` routes require a valid session (enforced by middleware)
- Exceptions: `/api/auth/*`, `/metrics`, `/api/runs/{id}/report` (agent callback), static assets

### 7.2 Public Endpoints

These endpoints bypass authentication:

| Path | Reason |
|------|--------|
| `/` | Serves the SPA HTML |
| `/static/*` | CSS, JS, images |
| `/api/auth/login` | Login endpoint |
| `/api/auth/check` | Auth status check |
| `/api/auth/logout` | Logout |
| `/metrics` | Prometheus scraping |
| `/api/runs/{id}/report` | Agent metrics callback |

---

## 8. Database Design

### 8.1 SQLite with WAL

The portal uses a single SQLite database (`nuload.db`) with:
- **WAL journal mode** for concurrent reads during writes
- **Foreign keys enabled** for referential integrity
- **Context manager** pattern: auto-commit on success, rollback on error

### 8.2 Migration Strategy

Schema migrations are applied idempotently at startup via `_MIGRATIONS` list in `db.py`. Each migration is an `ALTER TABLE` wrapped in a try/except that silently ignores "column already exists" errors. This allows the portal to upgrade its schema automatically on restart.

### 8.3 Auto-Migration (Clusters)

When the Cluster entity was introduced, existing profiles had S3 credentials embedded in their `config_json`. The `_auto_migrate_clusters()` function:

1. Scans all non-deleted profiles without a `cluster_id`
2. Groups them by unique `(sorted endpoints, access_key)` tuple
3. Creates one Cluster per group (named "Auto: {endpoint_host}")
4. Sets `cluster_id` on all matching profiles

This runs at every startup but is a no-op if all profiles already have cluster assignments.

---

## 9. Observability Stack

### 9.1 Prometheus Metrics

The portal exposes these metrics at `/metrics`:

| Metric | Type | Description |
|--------|------|-------------|
| `nuload_s3_ops_total` | Counter | Cumulative S3 ops by run, operation, status |
| `nuload_s3_ops_rate` | Gauge | Instantaneous ops/sec by run and operation |
| `nuload_s3_fail_ratio` | Gauge | Failure rate (0-1) by operation |
| `nuload_s3_latency_ms` | Gauge | Latency percentiles (p50, p95, p99) |
| `nuload_s3_errors_total` | Counter | Error counts by error type |
| `nuload_s3_write_throughput_mbps` | Gauge | Write throughput in MB/s |
| `nuload_cluster_fatals_total` | Gauge | FATAL log count per node |
| `nuload_cluster_crashes_total` | Gauge | Crash/OOM count per node |

Each agent also exposes `/metrics` with per-agent operation and latency gauges.

### 9.2 Prometheus Configuration

```yaml
scrape_configs:
  - job_name: "nuload-portal"
    metrics_path: "/metrics"
    static_configs:
      - targets: ["localhost:8000"]
```

Scrape interval: 15 seconds. Retention: 30 days.

### 9.3 Grafana Dashboard

A pre-provisioned dashboard (`s3-workload.json`) provides:
- S3 throughput (ops/sec) by operation type
- Latency p95 over time
- Write throughput (MB/s)
- Cluster health (FATALs + crashes)

The dashboard is embedded in the Run Detail page via iframes.

---

## 10. Deployment Architecture

### 10.1 Production vs Testing

| Environment | IP | Purpose |
|-------------|-----|---------|
| **Production/LTS** | 10.118.26.0 | Stable portal, no experimental changes |
| **Testing/Dev** | 10.40.178.24 | Changes tested here first |

### 10.2 Services Per VM

Each portal VM runs three services:

```
 ┌─────────────────────────────────────────────┐
 │  Portal VM                                  │
 │                                             │
 │  uvicorn app.main:app   ── port 8000        │
 │  prometheus              ── port 9090       │
 │  grafana-server          ── port 3000       │
 │                                             │
 │  Data:                                      │
 │   /home/nutanix/nuload-objects/nuload.db    │
 │   /home/nutanix/prometheus-data/            │
 │   /home/nutanix/grafana-data/               │
 └─────────────────────────────────────────────┘
```

### 10.3 Agent VM Layout

```
 ┌─────────────────────────────────────────────┐
 │  Agent VM                                   │
 │                                             │
 │  /home/nutanix/nuload-agent/                │
 │    ├── agent/                               │
 │    │   ├── main.py                          │
 │    │   ├── s3_engine.py                     │
 │    │   ├── s3_ops.py                        │
 │    │   ├── workflow_engine.py               │
 │    │   └── config.py                        │
 │    └── requirements.txt                     │
 │                                             │
 │  uvicorn agent.main:app  ── port 9100       │
 └─────────────────────────────────────────────┘
```

### 10.4 Agent Update Flow

The portal keeps the canonical agent code in its `agent/` directory. When "Update All Agents" is triggered:

1. Portal reads `agent/` source files
2. For each registered agent:
   - SSH into agent VM
   - SFTP upload all `.py` files
   - Kill existing uvicorn process
   - Start new uvicorn process
   - Wait and ping `/health`
3. Update agent status in DB

---

## 11. Key Design Decisions

### 11.1 Why SQLite?

- Zero-config deployment (no database server to manage)
- Single-file database, easy to backup/migrate
- WAL mode handles concurrent reads well
- Sufficient for the expected scale (dozens of agents, hundreds of runs)
- JSON columns for flexible config storage

### 11.2 Why Vanilla JS (No React/Vue)?

- Zero build step: edit a `.js` file, refresh the browser
- Portal serves static files directly, no webpack/vite needed
- Simpler deployment to restricted enterprise environments
- Code Editor page allows live editing of agent code in the browser
- Total JS payload is small (~150KB uncompressed)

### 11.3 Why Agents Instead of Direct boto3 on Portal?

- **Distributed load**: A single machine can't saturate a multi-node Objects cluster
- **Isolated failures**: If one agent crashes, others continue
- **Network locality**: Agents can be placed in the same subnet as Objects for lower latency
- **Resource isolation**: Each agent has its own CPU/memory for thread pool workers
- **Independent scaling**: Add more agents to increase load without changing the portal

### 11.4 Why Push-Based Reporting (Agent → Portal)?

- Portal doesn't need to poll N agents every few seconds
- Agents own their reporting interval (configurable per profile)
- If the portal is temporarily unreachable, agents continue running
- Report data is aggregated on arrival, not in a batch

### 11.5 Why Cluster Entity (Separated from Profile)?

- Same cluster infrastructure is shared across many profiles
- Changing an endpoint or credential updates all linked profiles at once
- Profiles focus on *what* workload to run; clusters define *where*
- Cleaner separation of infrastructure config vs test parameters

---

## 12. File Reference

```
nuload-objects/
├── app/                            # Portal backend (FastAPI)
│   ├── main.py                     # App factory, middleware, lifespan, router mounts
│   ├── config.py                   # Env vars: paths, ports, intervals
│   ├── db.py                       # SQLite schema, migrations, auto-cluster-migration
│   ├── models.py                   # All Pydantic models (Cluster, Profile, Agent, Run, Workflow)
│   ├── routers/
│   │   ├── auth.py                 # Login/logout, session cookie management
│   │   ├── clusters.py             # Cluster CRUD (list, get, create, update, soft-delete)
│   │   ├── tests.py                # Profile CRUD with cluster_name resolution
│   │   ├── agents.py               # Agent CRUD, deploy via SSH, update-all, fleet-status, code editor
│   │   ├── runs.py                 # Run create/dispatch, queue poller, report aggregation, stop
│   │   ├── workflows.py            # Workflow CRUD, execute on agent, step reports
│   │   └── metrics.py              # /metrics endpoint, Prometheus proxy, background collector
│   └── services/
│       ├── agent_client.py         # Async HTTP client for agents (httpx), SSH deploy, code push
│       ├── cluster_monitor.py      # PC discovery → MSP workers → FATAL/crash/OOM SSH checks
│       └── metrics_collector.py    # Reads run reports → exports Prometheus counters/gauges
│
├── agent/                          # Agent code (deployed to remote VMs)
│   ├── main.py                     # Agent FastAPI app: /start, /stop, /status, /health, /system, /metrics
│   ├── config.py                   # WorkloadConfig, S3Credentials, OperationMix models
│   ├── s3_engine.py                # Core engine: thread pool workers, bucket init, error handling, reporting
│   ├── s3_ops.py                   # Low-level boto3 ops: put, get, head, copy, list, delete, multipart
│   ├── workflow_engine.py          # Sequential step executor for workflow test cases
│   └── requirements.txt            # Agent-specific Python deps
│
├── static/                         # Frontend SPA (no build step)
│   ├── index.html                  # HTML shell: login screen, sidebar nav, app root, toast container
│   ├── css/styles.css              # Complete stylesheet: dark/light themes, badges, forms, tables, charts
│   └── js/
│       ├── app.js                  # SPA router, auth flow, hash navigation, badge updates
│       ├── api.js                  # HTTP client with TTL cache, toast helper, confirm dialog
│       ├── dashboard.js            # Dashboard: hero stats, Chart.js graphs, agent grid, recent runs
│       ├── test-designer.js        # Profile: card list, 5-step wizard, detail page with run history
│       ├── workflow-designer.js    # Workflow: cards, drag-drop editor, step palette, execute modal
│       ├── clusters.js             # Cluster: cards, editor form, detail with linked entities
│       ├── agents.js               # Agents: compact cards, deploy modal, group filter, bulk ops
│       ├── agent-detail.js         # Agent detail: system info, run history, live workload
│       ├── run-manager.js          # Run list: status filters, profile name, agent count
│       ├── run-detail.js           # Run detail: live stat tiles, op table, error viewer, Grafana embeds
│       └── code-editor.js          # In-browser code editor with syntax highlighting and save-to-agents
│
├── grafana/provisioning/           # Grafana auto-provisioning
│   ├── dashboards/
│   │   ├── dashboard.yml           # Dashboard provider config
│   │   └── s3-workload.json        # Pre-built S3 workload dashboard
│   └── datasources/
│       └── prometheus.yml          # Prometheus datasource config
│
├── prometheus/prometheus.yml       # Prometheus scrape config
├── docker-compose.yml              # Alternative: Prometheus + Grafana via Docker
├── requirements.txt                # Portal Python dependencies
├── start.sh                        # Start all services (portal + prometheus + grafana)
├── stop.sh                         # Stop all services
└── README.md                       # Quick-start and API reference
```
