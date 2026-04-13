# NuLoad Objects

S3 longevity and load testing platform for Nutanix Objects. Distributed architecture with a central portal controlling a fleet of remote agents that generate S3 workloads against object store endpoints.

## Architecture

```
                        +-------------------+
                        |    Portal (8000)   |
                        |  FastAPI + SQLite  |
                        |  Static SPA UI     |
                        +--------+----------+
                                 |
                 +---------------+---------------+
                 |               |               |
          +------+------+ +-----+------+ +------+------+
          | Agent 1     | | Agent 2    | | Agent N     |
          | (9100)      | | (9100)     | | (9100)      |
          | S3 Engine   | | S3 Engine  | | S3 Engine   |
          +------+------+ +-----+------+ +------+------+
                 |               |               |
                 +---------------+---------------+
                                 |
                    +------------+------------+
                    |  Nutanix Objects (S3)   |
                    |  Endpoints              |
                    +-------------------------+

  +----------------+     +----------------+
  | Prometheus     |<--->| Grafana (3000) |
  | (9090)         |     | Dashboards     |
  +----------------+     +----------------+
```

### Components

- **Portal** (port 8000) — FastAPI backend with SQLite storage, serving a single-page JS frontend. Manages profiles, runs, workflows, agents, and cluster health monitoring.
- **Agents** (port 9100) — Lightweight FastAPI services deployed on remote hosts. Each agent runs an S3 engine that executes boto3 operations against object store endpoints and reports metrics back to the portal.
- **Prometheus** (port 9090) — Scrapes the portal `/metrics` endpoint for S3 operation rates, error counts, cluster FATAL counts, and OOM events.
- **Grafana** (port 3000) — Pre-provisioned dashboards for live S3 workload visualization and cluster health.

## Quick Start

### Portal Setup

```bash
pip install -r requirements.txt

# Start monitoring stack
docker compose up -d

# Start the portal
python3 -m uvicorn app.main:app --host 0.0.0.0 --port 8000
```

### Agent Setup

Agents can be deployed in two ways:

1. **From the UI** — Click "Deploy Agent" on the Agent Manager page. The portal will SSH into the target host, copy agent code, install dependencies, and start the agent.

2. **Manually** on the remote host:
```bash
pip install -r agent/requirements.txt
cd /path/to/nuload-objects
python3 -m uvicorn agent.main:app --host 0.0.0.0 --port 9100
```

Then register the agent in the portal UI or via API:
```bash
curl -X POST http://portal:8000/api/agents/ \
  -H 'Content-Type: application/json' \
  -d '{"host": "10.0.0.50", "port": 9100, "label": "workload-host-1"}'
```

### Update All Agents

After code changes, push updates to all registered agents at once:
```bash
curl -X POST http://portal:8000/api/agents/update-all
```
This copies the latest agent code from the portal's `agent/` directory to every registered agent, restarts them, and verifies they come back online.

## Portal Pages

### Dashboard
Overview of fleet health — active runs, agent count, ops/s, error rates. Agents shown with busy/idle/offline status.

### Test Designer (Profiles)
- **Profile List** — Card grid with operation mix bars, worker count, endpoint count, agent assignments. Click a card to open the detail page.
- **Profile Detail** (`#profile/{id}`) — Read-only view of all configuration: operation mix with legend, endpoints, concurrency, duration, object sizes, bucket/object prefixes, ramp-up, think time, SSL settings, cluster IPs. Shows assigned agents with live status and a run history table (last 20 runs with ops, errors, data written, elapsed time). Actions: Edit, Run, Duplicate, Delete.
- **Profile Editor** — 5-step wizard: Target (endpoints, credentials, cluster IPs), Workload (operation mix sliders, concurrency, duration), Advanced (object sizes, naming), Agents (select from fleet with busy/idle/offline indicators), Review.

### Workflow Designer
- **Workflow List** — Card grid showing step type badges, last execution results (passed/failed/elapsed), and status. Click to open detail page.
- **Workflow Detail** (`#workflow/{id}`) — Read-only view with stats row (passed/failed/pending counts, total time, agent used), full step table with type, label, parameters, execution status, elapsed time, and error messages. Execute directly from the detail page.
- **Workflow Editor** — Drag-and-drop canvas with palette of S3 operations (bucket CRUD, object CRUD, multipart upload, verifications, utilities). Click palette items to add steps. Configure each step in the side panel. Supports drag reordering.

#### Available Workflow Step Types
| Category | Operations |
|----------|-----------|
| S3 Bucket | Create, Delete, Head, Put Policy, Delete Policy |
| S3 Object | Put, Get, Head, Copy, Delete, List, Multipart Upload |
| Verification | Bucket Exists, Object Exists, Object Count, Access Denied |
| Utility | Wait/Delay, Log Message |

### Agent Manager
- Compact single-row cards for 23+ agent fleets with animated status dots (busy/idle/offline), CPU/MEM metrics, live workload stats (ops/s, total ops, errors, duration).
- Click any agent card to open Agent Detail (`#agent/{id}`) with system info, run history, and live workload view.
- Group management with filter bar and quick-assign modal.
- Bulk operations: Register, Deploy, Update All Agents.

### Run Manager
- List of all runs with status badges, profile name, agent count, duration.
- Click to open Run Detail (`#run/{id}`) with live-updating stats (ops, throughput, errors, data written/read), per-operation breakdown table, Grafana chart embeds, and full error sample viewer.
- Auto-refresh preserves chart state, error collapse state, and scroll position.

### Code Editor
In-browser editor for agent source files (s3_engine.py, s3_ops.py, etc.) with syntax highlighting. Push changes directly to agents.

## Agent S3 Engine

The S3 engine (`agent/s3_engine.py`) is the core workload generator on each agent:

- **Weighted random operations** — PUT, GET, HEAD, COPY, LIST, DELETE, Multipart Upload with configurable mix percentages.
- **Adaptive error handling:**
  - **StorageFull** — Suppresses PUT operations for 120s, tracks suppressed count, auto-resumes.
  - **NoSuchKey** — Removes stale keys from tracking cache.
  - **NoSuchBucket** — Attempts bucket recreation before removal.
  - **ConnectionClosedError** — Recreates S3 client after 10 consecutive connection errors per worker.
- **Sustained failure detection** — Sliding 60s window; if 90%+ of operations fail, all workers back off 5s.
- **Full error logging** — Every error stored with complete details (timestamp, HTTP status, S3 error code, request ID, headers). Per-error-type sample buffers (100 each) plus full JSONL log on disk.
- **S3 error codes** — Uses actual S3 error codes (e.g. `StorageFull`, `NoSuchKey`, `AccessDenied`) instead of Python exception class names.
- **Bytes tracking** — Tracks both `bytes_written` (PUT) and `bytes_read` (GET).
- **Ramp-up & think time** — Gradual concurrency ramp-up and configurable per-operation delay.

## Cluster Health Monitoring

The portal monitors Nutanix Objects cluster health during active runs:

### Discovery Chain
User provides any PC or PE IP in the profile's "Cluster IPs" field. The monitor automatically resolves down to the actual Objects infrastructure:

1. **PC IP** → Calls `POST /oss/api/nutanix/v3/objectstores/list` to discover objectstores
2. **Objectstore** → Calls MSP cluster API to get K8s master + worker VM IPs
3. **K8s Workers** → SSH into MSP worker VMs to check container logs

### What's Monitored
- **FATAL logs** — Scans `/var/log/ctrlog/default/*/*/*/logs/*FATAL*` on MSP workers for FATAL entries from Objects services (envoy, s3-adapter, atlas, msp_controller, etc.)
- **Crash signals** — Checks for SIGSEGV, SIGABRT, SIGFPE, SIGILL, and process kills in `.out` log files
- **OOM kills** — Parses `dmesg` output for out-of-memory events
- **Service health** — Verifies key Objects services are running via `crictl ps` / `kubectl get pods`

All metrics are exported as Prometheus gauges for Grafana dashboards. Checks run every 30 seconds for all active runs.

## Project Structure

```
nuload-objects/
├── app/                          # Portal backend
│   ├── main.py                   # FastAPI app, middleware, lifespan
│   ├── config.py                 # Environment config
│   ├── db.py                     # SQLite database init
│   ├── models.py                 # Pydantic models
│   ├── routers/
│   │   ├── agents.py             # Agent CRUD, deploy, update-all
│   │   ├── auth.py               # Session-based authentication
│   │   ├── metrics.py            # Prometheus endpoint, background collector
│   │   ├── runs.py               # Run lifecycle, multi-agent dispatch, queue
│   │   ├── tests.py              # Profile CRUD
│   │   └── workflows.py          # Workflow CRUD, execute on agent
│   └── services/
│       ├── agent_client.py       # HTTP client for agent communication
│       ├── cluster_monitor.py    # PC discovery, MSP FATAL/crash checks
│       └── metrics_collector.py  # S3 metrics aggregation
├── agent/                        # Agent (deployed to remote hosts)
│   ├── main.py                   # Agent FastAPI app
│   ├── config.py                 # Agent config
│   ├── s3_engine.py              # S3 load generator engine
│   ├── s3_ops.py                 # Low-level boto3 S3 operations
│   ├── workflow_engine.py        # Sequential workflow step executor
│   └── requirements.txt          # Agent Python dependencies
├── static/                       # Frontend SPA (no build step)
│   ├── index.html                # Shell HTML with nav, login screen
│   ├── favicon.svg               # App icon
│   ├── css/styles.css            # Full stylesheet (dark/light themes)
│   └── js/
│       ├── app.js                # Router, auth, navigation
│       ├── api.js                # API client with caching
│       ├── dashboard.js          # Dashboard page
│       ├── test-designer.js      # Profile list, detail, wizard editor
│       ├── workflow-designer.js  # Workflow list, detail, drag-drop editor
│       ├── agents.js             # Agent manager with compact cards
│       ├── agent-detail.js       # Single agent detail page
│       ├── run-manager.js        # Run list page
│       ├── run-detail.js         # Run detail with charts, errors
│       └── code-editor.js        # In-browser code editor
├── grafana/                      # Grafana provisioning
│   └── provisioning/
│       ├── dashboards/
│       │   ├── dashboard.yml
│       │   └── s3-workload.json  # Pre-built S3 workload dashboard
│       └── datasources/
│           └── prometheus.yml
├── docker-compose.yml            # Prometheus + Grafana stack
├── requirements.txt              # Portal Python dependencies
└── README.md
```

## API Reference

### Profiles
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/profiles/` | List all profiles |
| POST | `/api/profiles/` | Create a profile |
| GET | `/api/profiles/{id}` | Get profile detail |
| PUT | `/api/profiles/{id}` | Update a profile |
| DELETE | `/api/profiles/{id}` | Delete a profile |

### Runs
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/runs/` | List all runs |
| POST | `/api/runs/` | Create and dispatch a run |
| GET | `/api/runs/{id}` | Get run detail with reports |
| POST | `/api/runs/{id}/stop` | Stop a running run |
| POST | `/api/runs/{id}/refresh` | Force refresh run stats |
| POST | `/api/runs/{id}/report` | Agent pushes metrics (internal) |

### Agents
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/agents/` | List all agents |
| POST | `/api/agents/` | Register an agent |
| GET | `/api/agents/{id}` | Get agent detail |
| PATCH | `/api/agents/{id}` | Update agent metadata |
| DELETE | `/api/agents/{id}` | Remove an agent |
| POST | `/api/agents/{id}/ping` | Ping an agent |
| POST | `/api/agents/{id}/update` | Push code to one agent |
| POST | `/api/agents/update-all` | Push code to all agents |
| POST | `/api/agents/deploy` | Deploy agent to new host |
| GET | `/api/agents/fleet-status` | All agents with live status |
| GET | `/api/agents/groups` | List agent groups |

### Workflows
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/workflows/` | List all workflows |
| POST | `/api/workflows/` | Create a workflow |
| GET | `/api/workflows/{id}` | Get workflow detail |
| PUT | `/api/workflows/{id}` | Update a workflow |
| DELETE | `/api/workflows/{id}` | Delete a workflow |
| POST | `/api/workflows/{id}/execute` | Execute on an agent |
| POST | `/api/workflows/{id}/report` | Agent step report (internal) |

### Metrics
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/metrics` | Prometheus scrape endpoint |
| POST | `/api/metrics/collect` | Trigger manual collection |
| GET | `/api/prometheus/query_range` | Proxy Prometheus range queries |
| GET | `/api/prometheus/query` | Proxy Prometheus instant queries |

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORTAL_HOST` | auto-detect | Portal callback IP for agents |
| `PORTAL_PORT` | `8000` | Portal port |
| `PROMETHEUS_PORT` | `9090` | Prometheus port |
| `GRAFANA_PORT` | `3000` | Grafana port |
| `GRAFANA_URL` | `http://localhost:3000` | Grafana base URL |
| `METRICS_COLLECT_INTERVAL` | `15` | Seconds between metric collections |
| `CLUSTER_MONITOR_INTERVAL` | `30` | Seconds between cluster health checks |
| `NULOAD_SSH_USER` | `nutanix` | Default SSH user for cluster access |
| `NULOAD_SSH_PASSWORD` | `nutanix/4u` | Default SSH password |
| `NULOAD_SSH_KEY` | `~/.ssh/id_rsa` | Default SSH key path |
