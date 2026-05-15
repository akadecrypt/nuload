import { api, toast, invalidateCache, utcToLocal } from './api.js';

function fmtDuration(secs) {
  if (!secs || secs <= 0) return '0s';
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = Math.round(secs % 60);
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function fmtNumber(n) {
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
  return n.toLocaleString();
}

function fmtTime(iso) {
  if (!iso) return 'N/A';
  return utcToLocal(iso) || new Date(iso).toLocaleString();
}

function buildHeader(agent) {
  const now = new Date().toLocaleTimeString();
  return `<div class="rd-header">
    <div class="rd-header-top">
      <button class="btn btn-ghost btn-sm rd-back" id="ad-back">
        <svg viewBox="0 0 20 20" width="16" height="16"><path d="M12 4l-6 6 6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
        All Agents
      </button>
      <div class="rd-actions">
        <span class="text-xs text-muted" style="line-height:28px">Updated ${now}</span>
        <button class="btn btn-xs btn-primary" id="ad-refresh">
          <svg viewBox="0 0 16 16" width="13" height="13" style="margin-right:2px"><path d="M13.65 2.35A7 7 0 1 0 15 8h-2a5 5 0 1 1-1-3.35L10 7h6V1z" fill="currentColor"/></svg>
          Refresh
        </button>
        <button class="btn btn-xs btn-ghost" id="ad-ping">Ping</button>
        <button class="btn btn-xs btn-success" id="ad-update-code">Update Code</button>
      </div>
    </div>
    <div class="rd-title-row">
      <div>
        <h2 class="rd-title">${agent.label || 'Agent'} — <span class="font-mono">${agent.host}:${agent.port}</span></h2>
        <div class="rd-subtitle">
          ID: ${agent.id}
          ${agent.group_name ? `&nbsp;·&nbsp; Group: <span class="agent-group-badge">${agent.group_name}</span>` : ''}
          &nbsp;·&nbsp; Registered: ${fmtTime(agent.created_at)}
          &nbsp;·&nbsp; Last Seen: ${fmtTime(agent.last_seen)}
        </div>
      </div>
      <span class="badge badge-${agent.status}" style="font-size:13px;padding:5px 14px">${agent.status}</span>
    </div>
  </div>`;
}

function buildInfoTiles(agent, workload) {
  const reachable = workload?.reachable ?? false;
  const state = workload?.state || 'unknown';
  const elapsed = workload?.elapsed_secs || 0;
  const knownKeys = workload?.known_keys || 0;

  let totalOps = 0, totalErrors = 0;
  if (workload?.operations) {
    Object.values(workload.operations).forEach(o => {
      totalOps += o.total || 0;
    });
  }
  if (workload?.errors) {
    Object.values(workload.errors).forEach(v => { totalErrors += v; });
  }

  const runId = workload?.run_id || null;
  const currentRunHtml = (reachable && state === 'running' && runId)
    ? `<a href="#run/${runId}" style="color:var(--accent);text-decoration:none;font-weight:700">#${runId}</a>`
    : `<span style="color:var(--text-muted)">None</span>`;

  return `<div class="stat-row rd-stat-row">
    <div class="stat-tile">
      <div class="stat-label">Connection</div>
      <div class="stat-value ${reachable ? 'green' : 'red'}">${reachable ? 'Reachable' : 'Unreachable'}</div>
    </div>
    <div class="stat-tile">
      <div class="stat-label">Engine State</div>
      <div class="stat-value ${state === 'running' ? 'green' : state === 'idle' ? 'accent' : 'red'}">${state}</div>
    </div>
    <div class="stat-tile">
      <div class="stat-label">Current Run</div>
      <div class="stat-value">${currentRunHtml}</div>
    </div>
    <div class="stat-tile">
      <div class="stat-label">Elapsed</div>
      <div class="stat-value accent">${fmtDuration(elapsed)}</div>
    </div>
    <div class="stat-tile">
      <div class="stat-label">Total Ops</div>
      <div class="stat-value accent">${fmtNumber(totalOps)}</div>
    </div>
    <div class="stat-tile">
      <div class="stat-label">Errors</div>
      <div class="stat-value ${totalErrors > 0 ? 'red' : 'green'}">${fmtNumber(totalErrors)}</div>
    </div>
    <div class="stat-tile">
      <div class="stat-label">Known Keys</div>
      <div class="stat-value accent">${fmtNumber(knownKeys)}</div>
    </div>
  </div>`;
}

function buildLiveWorkload(workload) {
  if (!workload?.reachable) {
    return `<div class="rd-section">
      <h3 class="rd-section-title">Live Workload</h3>
      <div class="rd-empty">Agent is unreachable. Cannot fetch live workload data.</div>
    </div>`;
  }

  if (workload.state === 'idle') {
    return `<div class="rd-section">
      <h3 class="rd-section-title">Live Workload</h3>
      <div class="rd-empty">Agent is idle — no workload running.</div>
    </div>`;
  }

  const ops = workload.operations || {};
  const entries = Object.entries(ops).filter(([, v]) => v.total > 0);
  if (!entries.length) {
    return `<div class="rd-section">
      <h3 class="rd-section-title">Live Workload</h3>
      <div class="rd-empty">Workload running but no operations recorded yet.</div>
    </div>`;
  }

  const elapsed = workload.elapsed_secs || 1;
  let totalOps = 0, totalPass = 0, totalFail = 0;
  entries.forEach(([, o]) => {
    totalOps += o.total || 0;
    totalPass += o.pass || 0;
    totalFail += o.fail || 0;
  });
  const opsPerSec = (totalOps / elapsed).toFixed(1);

  const rows = entries.map(([name, data]) => {
    const lat = data.latency_ms || {};
    const perSec = (data.total / elapsed).toFixed(2);
    return `<tr>
      <td><span class="rd-op-name">${name.replace(/_/g, ' ')}</span></td>
      <td class="text-right">${fmtNumber(data.total)}</td>
      <td class="text-right" style="color:var(--green)">${fmtNumber(data.pass)}</td>
      <td class="text-right" style="color:${data.fail > 0 ? 'var(--red)' : 'var(--text-muted)'}">${fmtNumber(data.fail)}</td>
      <td class="text-right">${perSec}</td>
      <td class="text-right font-mono">${(lat.avg || 0).toFixed(1)}</td>
      <td class="text-right font-mono" style="color:var(--orange)">${(lat.p95 || 0).toFixed(1)}</td>
      <td class="text-right font-mono" style="color:var(--red)">${(lat.p99 || 0).toFixed(1)}</td>
    </tr>`;
  });

  const maxP95 = Math.max(...entries.map(([, v]) => v.latency_ms?.p95 || 0), 1);

  return `<div class="rd-section">
    <h3 class="rd-section-title">
      Live Workload
      <span style="float:right;font-size:12px;color:var(--green);text-transform:none;letter-spacing:0">
        ${opsPerSec} ops/s &nbsp;·&nbsp; ${fmtNumber(totalOps)} total &nbsp;·&nbsp; ${fmtDuration(elapsed)} elapsed
      </span>
    </h3>
    <div class="rd-table-wrap">
      <table class="data-table rd-ops-table">
        <thead>
          <tr>
            <th>Operation</th>
            <th class="text-right">Total</th>
            <th class="text-right">Pass</th>
            <th class="text-right">Fail</th>
            <th class="text-right">Ops/s</th>
            <th class="text-right">Avg ms</th>
            <th class="text-right">p95 ms</th>
            <th class="text-right">p99 ms</th>
          </tr>
        </thead>
        <tbody>${rows.join('')}</tbody>
      </table>
    </div>
    <div class="rd-latency-bars mt-16">
      ${entries.map(([name, data]) => {
        const p95 = data.latency_ms?.p95 || 0;
        const pct = (p95 / maxP95) * 100;
        const color = p95 > 5000 ? 'var(--red)' : p95 > 1000 ? 'var(--orange)' : 'var(--accent)';
        return `<div class="rd-lat-row">
          <div class="rd-lat-label">${name.replace(/_/g, ' ')}</div>
          <div class="rd-lat-bar-wrap">
            <div class="rd-lat-bar" style="width:${pct}%;background:${color}"></div>
          </div>
          <div class="rd-lat-value font-mono">${p95.toFixed(0)}ms</div>
        </div>`;
      }).join('')}
    </div>
    ${workload.errors && Object.keys(workload.errors).length ? buildErrorSection(workload.errors) : ''}
  </div>`;
}

function buildErrorSection(errors) {
  const entries = Object.entries(errors).sort((a, b) => b[1] - a[1]);
  const total = entries.reduce((s, [, v]) => s + v, 0);
  return `<div class="mt-16">
    <h4 style="font-size:12px;font-weight:600;color:var(--text-secondary);text-transform:uppercase;letter-spacing:.5px;margin-bottom:10px">Active Errors</h4>
    <table class="data-table">
      <thead><tr><th>Error Type</th><th class="text-right">Count</th><th class="text-right">%</th></tr></thead>
      <tbody>
        ${entries.map(([name, count]) => `<tr>
          <td style="color:var(--red)">${name}</td>
          <td class="text-right">${fmtNumber(count)}</td>
          <td class="text-right">${total > 0 ? ((count / total) * 100).toFixed(1) : 0}%</td>
        </tr>`).join('')}
      </tbody>
    </table>
  </div>`;
}

function buildRunHistory(runs) {
  if (!runs.length) {
    return `<div class="rd-section">
      <h3 class="rd-section-title">Run History</h3>
      <div class="rd-empty">No runs have been executed on this agent.</div>
    </div>`;
  }

  const rows = runs.map(r => {
    const report = r.last_report;
    const elapsed = report?.elapsed_secs || 0;
    const durSecs = r.duration_secs || 3600;
    const totalOps = typeof report?.total_ops === 'number'
      ? report.total_ops
      : (report?.operations
        ? Object.values(report.operations).reduce((s, o) => s + (o.total || 0), 0)
        : 0);
    const opsPerSec = elapsed > 0 ? (totalOps / elapsed).toFixed(1) : '0';
    const totalErrors = typeof report?.total_errors === 'number'
      ? report.total_errors
      : (report?.errors
        ? Object.values(report.errors).reduce((s, v) => s + v, 0)
        : 0);
    const pct = r.status === 'completed' ? 100
      : r.status === 'running' ? Math.min(99, Math.round((elapsed / durSecs) * 100))
      : 0;

    return `<tr class="ad-run-row" data-run="${r.id}" style="cursor:pointer">
      <td><strong>#${r.id}</strong></td>
      <td>${r.profile_name || '—'}</td>
      <td><span class="badge badge-${r.status}">${r.status}</span></td>
      <td class="text-right">${fmtDuration(durSecs)}</td>
      <td class="text-right">${fmtDuration(elapsed)}</td>
      <td class="text-right">${pct}%</td>
      <td class="text-right">${fmtNumber(totalOps)}</td>
      <td class="text-right">${opsPerSec}</td>
      <td class="text-right" style="color:${totalErrors > 0 ? 'var(--red)' : 'var(--text-muted)'}">${fmtNumber(totalErrors)}</td>
      <td class="text-right text-muted">${r.started_at ? utcToLocal(r.started_at) : '—'}</td>
    </tr>`;
  });

  return `<div class="rd-section">
    <h3 class="rd-section-title">Run History <span style="font-size:12px;color:var(--text-muted);text-transform:none;letter-spacing:0;float:right">${runs.length} run${runs.length !== 1 ? 's' : ''}</span></h3>
    <input type="text" class="search-bar" id="ad-run-search"
      placeholder="Search by run ID, profile, status...">
    <div class="rd-table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>ID</th>
            <th>Profile</th>
            <th>Status</th>
            <th class="text-right">Duration</th>
            <th class="text-right">Elapsed</th>
            <th class="text-right">Progress</th>
            <th class="text-right">Total Ops</th>
            <th class="text-right">Ops/s</th>
            <th class="text-right">Errors</th>
            <th class="text-right">Started</th>
          </tr>
        </thead>
        <tbody>${rows.join('')}</tbody>
      </table>
    </div>
  </div>`;
}

function fmtBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const idx = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1,
  );
  const val = bytes / Math.pow(1024, idx);
  return `${val < 10 ? val.toFixed(2) : val.toFixed(1)} ${units[idx]}`;
}

function gaugeColor(pct) {
  if (pct >= 85) return 'var(--red)';
  if (pct >= 60) return 'var(--orange)';
  return 'var(--green)';
}

function buildResourceGauge(label, pct, detail) {
  const color = gaugeColor(pct);
  return `<div class="resource-gauge">
    <div class="resource-gauge-header">
      <span class="resource-gauge-label">${label}</span>
      <span class="resource-gauge-value" style="color:${color}">${pct.toFixed(1)}%</span>
    </div>
    <div class="resource-gauge-track">
      <div class="resource-gauge-fill" style="width:${Math.min(pct, 100)}%;background:${color}"></div>
    </div>
    <div class="resource-gauge-detail">${detail}</div>
  </div>`;
}

function buildSystemResources(sysInfo) {
  if (!sysInfo || !sysInfo.reachable) {
    return `<div class="rd-section">
      <h3 class="rd-section-title">System Resources</h3>
      <div class="rd-empty">Agent unreachable — cannot fetch system info.</div>
    </div>`;
  }

  const cpuDetail = `${sysInfo.cpu_count} cores` +
    (sysInfo.cpu_freq_mhz ? ` · ${sysInfo.cpu_freq_mhz} MHz` : '');
  const memDetail = `${sysInfo.memory_used_gb} / ${sysInfo.memory_total_gb} GB used`;
  const diskDetail = `${sysInfo.disk_used_gb} / ${sysInfo.disk_total_gb} GB used`;

  return `<div class="rd-section">
    <h3 class="rd-section-title">System Resources
      <span style="float:right;font-size:12px;color:var(--text-muted);text-transform:none;letter-spacing:0">
        ${sysInfo.hostname || ''} · ${sysInfo.platform || ''}
      </span>
    </h3>
    <div class="resource-gauges-grid">
      ${buildResourceGauge('CPU', sysInfo.cpu_percent || 0, cpuDetail)}
      ${buildResourceGauge('Memory', sysInfo.memory_percent || 0, memDetail)}
      ${buildResourceGauge('Disk', sysInfo.disk_percent || 0, diskDetail)}
    </div>
    <div class="resource-net-row mt-12">
      <div class="resource-net-item">
        <span class="resource-net-label">Network Sent</span>
        <span class="resource-net-value font-mono">${fmtBytes(sysInfo.net_bytes_sent)}</span>
      </div>
      <div class="resource-net-item">
        <span class="resource-net-label">Network Received</span>
        <span class="resource-net-value font-mono">${fmtBytes(sysInfo.net_bytes_recv)}</span>
      </div>
    </div>
  </div>`;
}

function buildServiceControls(agent) {
  const isOnline = agent.status === 'online';
  return `<div class="rd-section">
    <h3 class="rd-section-title">Service Controls
      <span style="float:right;font-size:12px;text-transform:none;letter-spacing:0">
        <span class="badge badge-${agent.status}" style="font-size:11px;padding:2px 10px">${agent.status}</span>
      </span>
    </h3>
    <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
      <button class="btn btn-xs btn-success" id="ad-svc-start"
        ${isOnline ? 'disabled title="Already running"' : ''}
        style="min-width:80px">
        <svg viewBox="0 0 16 16" width="12" height="12" style="margin-right:4px"><polygon points="4,2 14,8 4,14" fill="currentColor"/></svg>
        Start
      </button>
      <button class="btn btn-xs btn-danger" id="ad-svc-stop"
        ${!isOnline ? 'disabled title="Not running"' : ''}
        style="min-width:80px">
        <svg viewBox="0 0 16 16" width="12" height="12" style="margin-right:4px"><rect x="3" y="3" width="10" height="10" rx="1" fill="currentColor"/></svg>
        Stop
      </button>
      <button class="btn btn-xs btn-primary" id="ad-svc-restart"
        style="min-width:80px">
        <svg viewBox="0 0 16 16" width="12" height="12" style="margin-right:4px"><path d="M13.65 2.35A7 7 0 1 0 15 8h-2a5 5 0 1 1-1-3.35L10 7h6V1z" fill="currentColor"/></svg>
        Restart
      </button>
      <button class="btn btn-xs btn-ghost" id="ad-svc-status"
        style="min-width:80px">
        <svg viewBox="0 0 16 16" width="12" height="12" style="margin-right:4px"><circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="2"/><path d="M8 4v4l3 2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
        Check Status
      </button>
      <span id="ad-svc-output" class="text-xs font-mono" style="color:var(--text-muted);margin-left:8px"></span>
    </div>
  </div>`;
}

function buildWorkerDetails(workload) {
  if (!workload?.reachable) {
    return '';
  }

  const state = workload?.state || 'idle';
  if (state === 'idle') {
    return '';
  }

  const bucketsActive = workload?.buckets_active || 0;
  const knownKeys = workload?.known_keys || 0;
  const storageFull = workload?.storage_full || false;
  const putsSuppressed = workload?.puts_suppressed || 0;
  const bytesWritten = workload?.bytes_written || 0;
  const bytesRead = workload?.bytes_read || 0;
  const initError = workload?.init_error || null;
  const elapsed = workload?.elapsed_secs || 0;

  const writeRate = elapsed > 0
    ? fmtBytes(bytesWritten / elapsed) + '/s' : '0 B/s';
  const readRate = elapsed > 0
    ? fmtBytes(bytesRead / elapsed) + '/s' : '0 B/s';

  let totalOps = 0, totalPass = 0, totalFail = 0;
  if (workload?.operations) {
    Object.values(workload.operations).forEach(o => {
      totalOps += o.total || 0;
      totalPass += o.pass || 0;
      totalFail += o.fail || 0;
    });
  }
  const failRate = totalOps > 0
    ? ((totalFail / totalOps) * 100).toFixed(2) : '0.00';

  return `<div class="rd-section">
    <h3 class="rd-section-title">Engine Details
      <span style="float:right;font-size:12px;color:${state === 'running' ? 'var(--green)' : 'var(--orange)'};text-transform:none;letter-spacing:0">
        ${state.toUpperCase()}${workload?.run_id ? ` · Run #${workload.run_id}` : ''}
      </span>
    </h3>
    ${initError ? `<div style="background:rgba(239,68,68,.1);border:1px solid var(--red);border-radius:6px;padding:10px 14px;margin-bottom:14px;font-size:12px;color:var(--red)">
      <strong>Init Error:</strong> ${initError}
    </div>` : ''}
    <div class="stat-row rd-stat-row">
      <div class="stat-tile">
        <div class="stat-label">Buckets</div>
        <div class="stat-value accent">${bucketsActive}</div>
      </div>
      <div class="stat-tile">
        <div class="stat-label">Write Rate</div>
        <div class="stat-value accent">${writeRate}</div>
      </div>
      <div class="stat-tile">
        <div class="stat-label">Read Rate</div>
        <div class="stat-value accent">${readRate}</div>
      </div>
      <div class="stat-tile">
        <div class="stat-label">Data Written</div>
        <div class="stat-value accent">${fmtBytes(bytesWritten)}</div>
      </div>
      <div class="stat-tile">
        <div class="stat-label">Data Read</div>
        <div class="stat-value accent">${fmtBytes(bytesRead)}</div>
      </div>
      <div class="stat-tile">
        <div class="stat-label">Fail Rate</div>
        <div class="stat-value ${parseFloat(failRate) > 1 ? 'red' : 'green'}">${failRate}%</div>
      </div>
      <div class="stat-tile">
        <div class="stat-label">Storage Full</div>
        <div class="stat-value ${storageFull ? 'red' : 'green'}">${storageFull ? 'YES' : 'No'}</div>
      </div>
      ${putsSuppressed > 0 ? `<div class="stat-tile">
        <div class="stat-label">Puts Suppressed</div>
        <div class="stat-value red">${fmtNumber(putsSuppressed)}</div>
      </div>` : ''}
    </div>
  </div>`;
}

function buildAgentMeta(agent) {
  return `<div class="rd-section">
    <h3 class="rd-section-title">Agent Configuration</h3>
    <div class="ad-meta-grid">
      <div class="ad-meta-item">
        <span class="ad-meta-key">Host</span>
        <span class="ad-meta-val font-mono">${agent.host}</span>
      </div>
      <div class="ad-meta-item">
        <span class="ad-meta-key">Port</span>
        <span class="ad-meta-val font-mono">${agent.port}</span>
      </div>
      <div class="ad-meta-item">
        <span class="ad-meta-key">Label</span>
        <span class="ad-meta-val">${agent.label || '—'}</span>
      </div>
      <div class="ad-meta-item">
        <span class="ad-meta-key">Status</span>
        <span class="ad-meta-val"><span class="badge badge-${agent.status}">${agent.status}</span></span>
      </div>
      <div class="ad-meta-item">
        <span class="ad-meta-key">Last Seen</span>
        <span class="ad-meta-val">${fmtTime(agent.last_seen)}</span>
      </div>
      <div class="ad-meta-item">
        <span class="ad-meta-key">Registered</span>
        <span class="ad-meta-val">${fmtTime(agent.created_at)}</span>
      </div>
    </div>
  </div>`;
}

async function fetchAgentData(agentId) {
  const [agent, workload, runs, sysInfo] = await Promise.all([
    api.agents.get(agentId),
    api.agents.workload(agentId).catch(() => ({
      reachable: false, state: 'unreachable',
    })),
    api.agents.runs(agentId).catch(() => []),
    api.agents.system(agentId).catch(() => ({ reachable: false })),
  ]);
  return { agent, workload, runs, sysInfo };
}

function paintDetail(container, agent, workload, runs, sysInfo) {
  const scrollParent = container.closest('.content') || container;
  const scrollTop = scrollParent.scrollTop;

  container.innerHTML = `
    <div class="rd-page">
      ${buildHeader(agent)}
      ${buildInfoTiles(agent, workload)}
      ${buildServiceControls(agent)}
      ${buildSystemResources(sysInfo)}
      ${buildWorkerDetails(workload)}
      ${buildLiveWorkload(workload)}
      ${buildRunHistory(runs)}
      ${buildAgentMeta(agent)}
    </div>`;

  scrollParent.scrollTop = scrollTop;

  container.querySelector('#ad-back')?.addEventListener('click', () => {
    window.location.hash = 'agents';
  });
  container.querySelector('#ad-refresh')?.addEventListener('click', async () => {
    const btn = container.querySelector('#ad-refresh');
    btn.disabled = true;
    try {
      const data = await fetchAgentData(agent.id);
      paintDetail(container, data.agent, data.workload, data.runs, data.sysInfo);
      toast('Refreshed', 'info');
    } catch (err) { toast(err.message, 'error'); }
    finally { btn.disabled = false; }
  });
  container.querySelector('#ad-ping')?.addEventListener('click', async () => {
    const btn = container.querySelector('#ad-ping');
    btn.disabled = true;
    btn.textContent = 'Pinging...';
    try {
      const updated = await api.agents.ping(agent.id);
      toast(
        `Agent ${updated.host}: ${updated.status}`,
        updated.status === 'online' ? 'success' : 'error',
      );
      const data = await fetchAgentData(agent.id);
      paintDetail(container, data.agent, data.workload, data.runs, data.sysInfo);
    } catch (err) { toast(err.message, 'error'); btn.disabled = false; btn.textContent = 'Ping'; }
  });
  ['start', 'stop', 'restart', 'status'].forEach(action => {
    const btn = container.querySelector(`#ad-svc-${action}`);
    if (!btn) return;
    btn.addEventListener('click', async () => {
      const outputEl = container.querySelector('#ad-svc-output');
      btn.disabled = true;
      const origText = btn.textContent;
      btn.textContent = action === 'status' ? 'Checking...'
        : `${action.charAt(0).toUpperCase() + action.slice(1)}ing...`;
      if (outputEl) outputEl.textContent = '';
      try {
        const result = await api.agents.service(agent.id, action);
        const msg = result.output || (result.success ? 'OK' : 'Failed');
        if (outputEl) outputEl.textContent = msg;
        toast(
          `${action}: ${msg}`,
          result.success ? 'success' : 'error',
        );
        if (action !== 'status') {
          invalidateCache('/api/agents');
          await new Promise(r => setTimeout(r, 1000));
          const data = await fetchAgentData(agent.id);
          paintDetail(container, data.agent, data.workload, data.runs, data.sysInfo);
        }
      } catch (err) {
        toast(err.message, 'error');
        if (outputEl) outputEl.textContent = err.message;
      } finally {
        btn.disabled = false;
        btn.textContent = origText;
      }
    });
  });

  container.querySelector('#ad-update-code')?.addEventListener('click', async () => {
    const btn = container.querySelector('#ad-update-code');
    btn.disabled = true;
    btn.textContent = 'Updating...';
    try {
      const result = await api.agents.update(agent.id);
      const count = result.files_updated?.length || 0;
      toast(
        `Updated ${count} files — agent ${result.status}`,
        result.status === 'online' ? 'success' : 'error',
      );
      const data = await fetchAgentData(agent.id);
      paintDetail(container, data.agent, data.workload, data.runs, data.sysInfo);
    } catch (err) {
      toast(err.message, 'error');
      btn.disabled = false;
      btn.textContent = 'Update Code';
    }
  });
  const runSearch = container.querySelector('#ad-run-search');
  if (runSearch) {
    runSearch.addEventListener('input', () => {
      const term = runSearch.value.toLowerCase();
      container.querySelectorAll('.ad-run-row').forEach(row => {
        row.style.display = row.textContent.toLowerCase().includes(term) ? '' : 'none';
      });
    });
  }
  container.querySelectorAll('.ad-run-row').forEach(row => {
    row.addEventListener('click', () => {
      window.location.hash = `run/${row.dataset.run}`;
    });
  });
}

export function mountAgentDetail(root, agentId) {
  root.innerHTML = '<div class="empty-state"><h3>Loading agent details...</h3></div>';
  fetchAgentData(agentId)
    .then(data => paintDetail(root, data.agent, data.workload, data.runs, data.sysInfo))
    .catch(err => {
      root.innerHTML = `<div class="empty-state"><h3>Error</h3><p>${err.message}</p></div>`;
    });
}

export function unmountAgentDetail() {}
