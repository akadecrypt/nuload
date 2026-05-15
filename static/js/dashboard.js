import { api, toast } from './api.js';

const OP_COLORS = {
  put_object: '#22a7f0', get_object: '#36b37e', head_object: '#8777d9',
  copy_object: '#ffab00', list_objects: '#ff5630', delete_object: '#ff8b6a',
  multipart_upload: '#6366f1',
};

let _charts = {};
let _refreshTimer = null;
let _activeTab = 'clusters';

function fmtNumber(n) {
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
  return n.toLocaleString();
}

function fmtBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const idx = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1
  );
  const val = bytes / Math.pow(1024, idx);
  return `${val < 10 ? val.toFixed(2) : val.toFixed(1)} ${units[idx]}`;
}

function fmtDuration(secs) {
  if (!secs || secs <= 0) return '0s';
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  if (m > 0) return `${m}m`;
  return `${Math.round(secs)}s`;
}

function fmtTimeAgo(iso) {
  if (!iso) return '';
  let s = String(iso).trim();
  if (!s.includes('T')) s = s.replace(' ', 'T');
  if (!s.endsWith('Z') && !s.includes('+')) s += 'Z';
  const diff = (Date.now() - new Date(s).getTime()) / 1000;
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

function destroyCharts() {
  Object.values(_charts).forEach(c => {
    try { c.destroy(); } catch {}
  });
  _charts = {};
}

function fmtStat(val) {
  if (val === undefined || val === null || val < 0) return '—';
  return typeof val === 'number' ? val.toFixed(1) : val;
}

/* ------------------------------------------------------------------
   Skeleton -- rendered once on mount, never again
   ------------------------------------------------------------------ */
function renderSkeleton(root) {
  root.innerHTML = `<div class="dash-page">
    <div class="dash-stats-row" id="dash-stats"></div>
    <div id="dash-active-runs-section"></div>
    <div class="dash-section-title">Live Performance</div>
    <div class="dash-charts-row dash-charts-3col">
      <div class="dash-chart-card">
        <div class="dash-chart-label">S3 Throughput (ops/sec)</div>
        <canvas id="dash-chart-ops"></canvas>
      </div>
      <div class="dash-chart-card">
        <div class="dash-chart-label">Latency p95 (ms)</div>
        <canvas id="dash-chart-lat"></canvas>
      </div>
      <div class="dash-chart-card">
        <div class="dash-chart-label">Write Throughput (MB/s)</div>
        <canvas id="dash-chart-write"></canvas>
      </div>
    </div>
    <div id="dash-resources-section">
      <div class="dash-tab-bar" id="dash-res-tabs">
        <button class="dash-tab active" data-tab="clusters">
          Cluster Resources</button>
        <button class="dash-tab" data-tab="agents">
          Agent Resources</button>
      </div>
      <div id="dash-res-panel"></div>
    </div>
  </div>`;

  document.getElementById('dash-res-tabs')
    .addEventListener('click', (e) => {
      const btn = e.target.closest('.dash-tab');
      if (!btn) return;
      _activeTab = btn.dataset.tab;
      document.querySelectorAll('.dash-tab')
        .forEach(b => b.classList.toggle(
          'active', b.dataset.tab === _activeTab
        ));
      renderResourcePanel();
    });
}

/* ------------------------------------------------------------------
   Row 1: stat cards (in-place update)
   ------------------------------------------------------------------ */
function renderStatCards(summary) {
  const el = document.getElementById('dash-stats');
  if (!el) return;

  const activeCount = summary.active_runs.length;
  const runBadges = summary.active_runs
    .map(r => `<span class="dash-run-badge">#${r.id}</span>`)
    .join(' ');
  const ag = summary.agents;
  const ch = summary.cluster_health;

  el.innerHTML = `
    <div class="dash-stat">
      <div class="dash-stat-icon" style="background:var(--accent-soft);color:var(--accent)">
        <svg viewBox="0 0 20 20" width="20" height="20"><rect x="3" y="3" width="14" height="14" rx="3" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="10" cy="10" r="2" fill="currentColor"/></svg>
      </div>
      <div class="dash-stat-body">
        <div class="dash-stat-value">${summary.clusters}</div>
        <div class="dash-stat-label">Clusters Connected</div>
      </div>
    </div>
    <div class="dash-stat">
      <div class="dash-stat-icon" style="background:rgba(99,102,241,.08);color:#6366f1">
        <svg viewBox="0 0 20 20" width="20" height="20"><path d="M4 4h12v2H4zm0 5h8v2H4zm0 5h10v2H4z" fill="currentColor"/></svg>
      </div>
      <div class="dash-stat-body">
        <div class="dash-stat-value">${summary.profiles}</div>
        <div class="dash-stat-label">Test Profiles</div>
      </div>
    </div>
    <div class="dash-stat">
      <div class="dash-stat-icon" style="background:var(--green-bg);color:var(--green)">
        <svg viewBox="0 0 20 20" width="20" height="20"><polygon points="6,3 18,10 6,17" fill="currentColor"/></svg>
      </div>
      <div class="dash-stat-body">
        <div class="dash-stat-value">${activeCount}</div>
        <div class="dash-stat-label">Active Runs ${runBadges ? '<span class="dash-run-ids">' + runBadges + '</span>' : ''}</div>
      </div>
    </div>
    <div class="dash-stat" id="dash-ops-stat">
      <div class="dash-stat-icon" style="background:rgba(54,179,126,.08);color:var(--green)">
        <svg viewBox="0 0 20 20" width="20" height="20"><path d="M3 17l4-6 3 3 4-5 3 4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </div>
      <div class="dash-stat-body">
        <div class="dash-stat-value">—</div>
        <div class="dash-stat-label">Total Ops / Throughput</div>
      </div>
    </div>
    <div class="dash-stat">
      <div class="dash-stat-icon" style="background:var(--accent-soft);color:var(--accent)">
        <svg viewBox="0 0 20 20" width="20" height="20"><rect x="3" y="6" width="14" height="9" rx="2" fill="none" stroke="currentColor" stroke-width="1.5"/><circle cx="7" cy="10.5" r="1" fill="currentColor"/><circle cx="13" cy="10.5" r="1" fill="currentColor"/></svg>
      </div>
      <div class="dash-stat-body">
        <div class="dash-stat-value" id="dash-agent-stat"><span style="color:var(--green)">${ag.free}</span><span class="dash-stat-sep">/</span>${ag.free + ag.busy} <span class="dash-stat-unit">free</span></div>
        <div class="dash-stat-label">Agents${ag.offline > 0 ? ` · <span style="color:var(--red)">${ag.offline} offline</span>` : ''}</div>
      </div>
    </div>
    <div class="dash-stat">
      ${(() => {
        const off = ch.offline || 0;
        const bad = ch.unhealthy > 0 || off > 0;
        const iconBg = bad ? 'var(--red-bg)' : 'var(--green-bg)';
        const iconClr = bad ? 'var(--red)' : 'var(--green)';
        const excl = '<svg viewBox="0 0 20 20" width="20" height="20"><path d="M10 2a8 8 0 100 16 8 8 0 000-16zm0 11a1 1 0 110-2 1 1 0 010 2zm1-4a1 1 0 01-2 0V6a1 1 0 012 0v3z" fill="currentColor"/></svg>';
        const check = '<svg viewBox="0 0 20 20" width="20" height="20"><path d="M10 2a8 8 0 100 16 8 8 0 000-16zm-1.2 11.4L5 9.6l1.4-1.4 2.4 2.4 5-5L15.2 7l-6.4 6.4z" fill="currentColor"/></svg>';
        const total = ch.healthy + ch.unhealthy + off;
        let value;
        if (total === 0) {
          value = '<span style="color:var(--text-muted)">—</span>';
        } else if (ch.unhealthy > 0) {
          value = `<span style="color:var(--red)">${ch.unhealthy}</span>`
            + `<span class="dash-stat-sep">/</span>${total}`
            + ` <span class="dash-stat-unit">unhealthy</span>`;
        } else if (off > 0) {
          value = `<span style="color:var(--red)">${off}</span>`
            + `<span class="dash-stat-sep">/</span>${total}`
            + ` <span class="dash-stat-unit">offline</span>`;
        } else {
          value = `<span style="color:var(--green)">${ch.healthy}</span>`
            + `<span class="dash-stat-sep">/</span>${total}`
            + ` <span class="dash-stat-unit">healthy</span>`;
        }
        const offLabel = off > 0 ? ` · <span style="color:var(--red)">${off} offline</span>` : '';
        return `<div class="dash-stat-icon" style="background:${iconBg};color:${iconClr}">${bad ? excl : check}</div>`
          + `<div class="dash-stat-body">`
          + `<div class="dash-stat-value">${value}</div>`
          + `<div class="dash-stat-label">Cluster Health${offLabel}</div>`
          + `</div>`;
      })()}
    </div>`;
}

/* ------------------------------------------------------------------
   Ops stat from runs data (in-place update)
   ------------------------------------------------------------------ */
function updateOpsStatFromRuns(runs) {
  const el = document.getElementById('dash-ops-stat');
  if (!el) return;
  const active = (runs.items || runs)
    .filter(r => r.status === 'running');
  let totalOps = 0, totalBytes = 0, totalElapsed = 0;
  active.forEach(r => {
    const rep = r.last_report;
    if (!rep) return;
    if (typeof rep.total_ops === 'number') {
      totalOps += rep.total_ops;
    } else if (rep.operations) {
      Object.values(rep.operations).forEach(o => {
        totalOps += o.total || 0;
      });
    }
    totalBytes += rep.bytes_written || 0;
    totalElapsed = Math.max(totalElapsed, rep.elapsed_secs || 0);
  });
  const opsPerSec = totalElapsed > 0
    ? (totalOps / totalElapsed).toFixed(1) : '0';
  const body = el.querySelector('.dash-stat-body');
  if (body) {
    body.innerHTML = `
      <div class="dash-stat-value">${fmtNumber(totalOps)}
        <span class="dash-stat-unit">${opsPerSec} ops/s</span>
      </div>
      <div class="dash-stat-label">${fmtBytes(totalBytes)} written</div>`;
  }
}

/* ------------------------------------------------------------------
   Row 2: Active runs table (in-place update)
   ------------------------------------------------------------------ */
function renderActiveRuns(activeRuns, allRunsData) {
  const section = document.getElementById('dash-active-runs-section');
  if (!section) return;
  if (!activeRuns.length) {
    section.innerHTML = '';
    return;
  }
  const runs = allRunsData
    ? (allRunsData.items || allRunsData)
        .filter(r => r.status === 'running')
    : [];

  section.innerHTML = `
    <div class="dash-section-title">Active Runs</div>
    <div class="dash-recent-runs" style="margin-bottom:24px">
      <table class="data-table">
        <thead><tr>
          <th>Run</th><th>Profile</th><th>Cluster</th>
          <th>Status</th><th class="text-right">Ops</th>
          <th class="text-right">Throughput</th>
          <th class="text-right">Duration</th>
        </tr></thead>
        <tbody>${activeRuns.map(ar => {
          const full = runs.find(r => r.id === ar.id);
          const rep = full?.last_report;
          let ops = 0, elapsed = 0, opsPerSec = '0';
          if (rep) {
            ops = typeof rep.total_ops === 'number'
              ? rep.total_ops
              : (rep.operations
                ? Object.values(rep.operations)
                    .reduce((s, o) => s + (o.total || 0), 0)
                : 0);
            elapsed = rep.elapsed_secs || 0;
            opsPerSec = elapsed > 0
              ? (ops / elapsed).toFixed(1) : '0';
          }
          return `<tr class="dash-run-row" data-run="${ar.id}"
            style="cursor:pointer">
            <td><strong>#${ar.id}</strong></td>
            <td>${ar.profile}</td>
            <td>${ar.cluster}</td>
            <td><span class="badge badge-running">running</span></td>
            <td class="text-right font-mono">${fmtNumber(ops)}</td>
            <td class="text-right font-mono">${opsPerSec} ops/s</td>
            <td class="text-right">${fmtDuration(elapsed)}</td>
          </tr>`;
        }).join('')}</tbody>
      </table>
    </div>`;
  section.querySelectorAll('.dash-run-row').forEach(row => {
    row.addEventListener('click', () => {
      window.location.hash = `run/${row.dataset.run}`;
    });
  });
}

/* ------------------------------------------------------------------
   Row 4: Tabbed resource panel -- cached data for tab switching
   ------------------------------------------------------------------ */
let _cachedHealth = {};
let _cachedFleet = [];

function renderResourcePanel() {
  const panel = document.getElementById('dash-res-panel');
  if (!panel) return;
  if (_activeTab === 'clusters') {
    renderClusterTable(panel, _cachedHealth);
  } else {
    renderAgentTable(panel, _cachedFleet);
  }
}

/* ------------------------------------------------------------------
   Cluster resources table -- per node rows grouped by cluster
   ------------------------------------------------------------------ */
function renderClusterTable(container, healthDetails) {
  const entries = Object.entries(healthDetails || {});
  if (!entries.length) {
    container.innerHTML = '<div class="rd-empty">'
      + 'No cluster health data yet. Health probes run '
      + 'automatically for clusters with active runs.</div>';
    return;
  }

  let rows = '';
  for (const [cid, data] of entries) {
    const nodes = data.nodes || [];
    const name = data.cluster_name || `Cluster #${cid}`;
    const objstore = data.discovery
      ?.objectstores?.[0]?.name || '';
    const cachedAt = data.cached_at
      ? fmtTimeAgo(data.cached_at) : '';
    const label = objstore
      ? `${name} (${objstore})` : name;

    const clusterStatus = data.status || '';
    const isOffline = clusterStatus === 'offline'
      || (!nodes.length && (data.discovery?.errors?.length || 0) > 0)
      || (nodes.length > 0 && nodes.every(n => !n.reachable));
    const statusBadge = isOffline
      ? ' <span class="text-red" style="font-weight:600">Offline</span>'
      : '';

    rows += `<tr class="dash-group-row">
      <td colspan="8">
        <strong>${label}</strong>${statusBadge}
        <span class="text-muted text-xs"
          style="margin-left:8px">${nodes.length} node${nodes.length !== 1 ? 's' : ''}${cachedAt ? ' &middot; ' + cachedAt : ''}</span>
      </td>
    </tr>`;

    if (isOffline && !nodes.length) {
      const errMsg = (data.discovery?.errors?.[0] || 'PC/PE unreachable — connection timed out')
        .substring(0, 100);
      rows += `<tr class="dash-row-danger">
        <td colspan="8" class="text-muted" style="font-size:12px;padding-left:24px">
          ${errMsg}
        </td>
      </tr>`;
    }

    for (const n of nodes) {
      const res = n.resources || {};
      const fatals = n.fatals || {};
      const crashes = n.crashes || {};
      const fatalCount = fatals.fatal_logs || 0;
      const oomCount = crashes.oom_kills || 0;
      const hasIssue = fatalCount > 0 || oomCount > 0;
      const nodeOffline = !n.reachable;
      let statusLabel;
      if (nodeOffline) {
        statusLabel = '<span class="text-red">Offline</span>';
      } else if (hasIssue) {
        statusLabel = '<span class="text-red">Warning</span>';
      } else {
        statusLabel = '<span class="text-green">Healthy</span>';
      }
      rows += `<tr class="${hasIssue || nodeOffline ? 'dash-row-danger' : ''}">
        <td class="font-mono">${n.ip || '—'}</td>
        <td class="text-right">${fmtStat(res.cpu_percent)}</td>
        <td class="text-right">${fmtStat(res.mem_percent)}</td>
        <td class="text-right">${fmtStat(res.disk_used_percent)}</td>
        <td class="text-right">${fatalCount}</td>
        <td class="text-right">${oomCount}</td>
        <td class="text-right">${crashes.services_running != null ? crashes.services_running : '—'}</td>
        <td>${statusLabel}</td>
      </tr>`;
    }
  }

  container.innerHTML = `
    <div class="dash-recent-runs">
      <table class="data-table dash-node-table">
        <colgroup>
          <col style="width:22%">
          <col style="width:10%">
          <col style="width:10%">
          <col style="width:10%">
          <col style="width:10%">
          <col style="width:10%">
          <col style="width:12%">
          <col style="width:16%">
        </colgroup>
        <thead><tr>
          <th>Node IP</th>
          <th class="text-right">CPU %</th>
          <th class="text-right">MEM %</th>
          <th class="text-right">Disk %</th>
          <th class="text-right">FATALs</th>
          <th class="text-right">OOMs</th>
          <th class="text-right">Services</th>
          <th>Status</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

/* ------------------------------------------------------------------
   Agent resources table
   ------------------------------------------------------------------ */
function renderAgentTable(container, fleet) {
  const agents = (fleet || []).filter(a => a.status === 'online');
  if (!agents.length) {
    container.innerHTML = '<div class="rd-empty">'
      + 'No agent resource data available.</div>';
    return;
  }

  const rows = agents.map(a => {
    const sys = a.system_info || {};
    const live = a.live_status || {};
    const busy = live.state === 'running'
      || live.state === 'initializing';
    const statusBadge = busy
      ? '<span class="badge badge-busy">busy</span>'
      : '<span class="badge badge-completed">idle</span>';
    return `<tr style="cursor:pointer" data-href="agent/${a.id}">
      <td><strong>${a.label || 'Unnamed'}</strong></td>
      <td class="font-mono">${a.host}:${a.port}</td>
      <td>${statusBadge}</td>
      <td class="text-right">${sys.cpu_percent != null ? sys.cpu_percent.toFixed(1) : '—'}</td>
      <td class="text-right">${sys.memory_percent != null ? sys.memory_percent.toFixed(1) : (sys.mem_percent != null ? sys.mem_percent.toFixed(1) : '—')}</td>
      <td class="text-right">${sys.disk_percent != null ? sys.disk_percent.toFixed(1) : '—'}</td>
      <td>${live.run_id ? `<a href="#run/${live.run_id}">#${live.run_id}</a>` : '—'}</td>
    </tr>`;
  }).join('');

  container.innerHTML = `
    <div class="dash-recent-runs">
      <table class="data-table">
        <thead><tr>
          <th>Agent</th><th>Host</th><th>Status</th>
          <th class="text-right">CPU %</th>
          <th class="text-right">MEM %</th>
          <th class="text-right">Disk %</th>
          <th>Run</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;

  container.querySelectorAll('[data-href]').forEach(row => {
    row.addEventListener('click', () => {
      window.location.hash = row.dataset.href;
    });
  });
}

/* ------------------------------------------------------------------
   Charts -- update in-place when possible
   ------------------------------------------------------------------ */
function darkOpts(yLabel) {
  return {
    responsive: true, maintainAspectRatio: false,
    animation: { duration: 300 },
    interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: {
        labels: {
          color: '#8d9bb5', font: { size: 10 },
          boxWidth: 10, padding: 8,
        },
      },
      tooltip: {
        backgroundColor: 'rgba(19,26,43,.95)',
        titleColor: '#e8ecf4',
        bodyColor: '#8d9bb5',
        borderColor: '#1e2d44', borderWidth: 1,
        padding: 8, cornerRadius: 6,
      },
    },
    scales: {
      x: {
        type: 'time',
        time: {
          tooltipFormat: 'HH:mm:ss',
          displayFormats: { minute: 'HH:mm', hour: 'HH:mm' },
        },
        grid: { color: 'rgba(30,45,68,.4)' },
        ticks: {
          color: '#4f6080', font: { size: 9 },
          maxTicksLimit: 8,
        },
      },
      y: {
        beginAtZero: true,
        title: {
          display: !!yLabel, text: yLabel || '',
          color: '#4f6080', font: { size: 10 },
        },
        grid: { color: 'rgba(30,45,68,.4)' },
        ticks: { color: '#4f6080', font: { size: 9 } },
      },
    },
  };
}

function promToDs(result, colorMap) {
  return result.map(s => {
    const label = s.metric.operation
      || s.metric.run_id
      || s.metric.service
      || 'value';
    const color = colorMap?.[label]
      || OP_COLORS[label] || '#22a7f0';
    return {
      label: label.replace(/_/g, ' '),
      data: s.values.map(([ts, val]) => ({
        x: ts * 1000, y: parseFloat(val),
      })),
      borderColor: color,
      backgroundColor: color + '18',
      borderWidth: 2, pointRadius: 0,
      tension: 0.3, fill: true,
    };
  });
}

function upsertChart(id, datasets, yLabel) {
  const canvas = document.getElementById(id);
  if (!canvas) return;

  const emptyMsg = canvas.parentElement
    .querySelector('.dash-chart-empty');
  if (emptyMsg) emptyMsg.remove();
  canvas.style.display = '';

  if (!datasets.length) {
    if (!canvas.parentElement.querySelector('.dash-chart-empty')) {
      canvas.parentElement.insertAdjacentHTML('beforeend',
        '<div class="dash-chart-empty">No data yet</div>');
    }
    canvas.style.display = 'none';
    if (_charts[id]) {
      _charts[id].destroy();
      delete _charts[id];
    }
    return;
  }

  if (_charts[id]) {
    _charts[id].data.datasets = datasets;
    _charts[id].update('none');
    return;
  }

  _charts[id] = new Chart(canvas, {
    type: 'line', data: { datasets },
    options: darkOpts(yLabel),
  });
}

async function loadCharts() {
  const now = Math.floor(Date.now() / 1000);
  const start = String(now - 3600);
  const end = String(now);
  const step = '30s';

  const queries = {
    ops: 'sum by (operation) (nuload_s3_ops_rate)',
    lat: 'nuload_s3_latency_ms{percentile="p95"}',
    write: 'nuload_s3_write_throughput_mbps',
  };

  const results = {};
  await Promise.all(Object.entries(queries).map(
    async ([key, query]) => {
      try {
        const resp = await api.prometheus.queryRange(
          query, start, end, step
        );
        results[key] = resp?.data?.result || [];
      } catch { results[key] = []; }
    }
  ));

  upsertChart('dash-chart-ops',
    promToDs(results.ops, OP_COLORS), 'ops/sec');
  upsertChart('dash-chart-lat',
    promToDs(results.lat, OP_COLORS), 'ms');

  const wDs = promToDs(results.write, {});
  wDs.forEach(ds => {
    ds.borderColor = '#6366f1';
    ds.backgroundColor = '#6366f118';
    ds.label = 'Write MB/s';
  });
  upsertChart('dash-chart-write', wDs, 'MB/s');
}

/* ------------------------------------------------------------------
   Main data loader -- updates in place, no DOM teardown
   ------------------------------------------------------------------ */
async function loadDashboard() {
  try {
    const [summary, runsData, fleetData] = await Promise.all([
      api.dashboard.summary(),
      api.runs.list(1, 100),
      api.agents.fleetStatus().catch(() => []),
    ]);

    const fleet = Array.isArray(fleetData) ? fleetData : [];
    let busy = 0, free = 0, offline = 0;
    for (const a of fleet) {
      const live = a.live_status;
      const reachable = a.status === 'online' && live;
      if (!reachable) {
        offline++;
      } else if (
        live.state === 'running' || live.state === 'initializing'
      ) {
        busy++;
      } else {
        free++;
      }
    }
    summary.agents = { free, busy, offline };

    renderStatCards(summary);
    renderActiveRuns(summary.active_runs, runsData);
    updateOpsStatFromRuns(runsData);

    _cachedHealth = summary.cluster_health?.details || {};
    _cachedFleet = fleetData;
    renderResourcePanel();
  } catch (err) {
    console.warn('Dashboard load failed:', err);
  }
}

/* ------------------------------------------------------------------
   Public mount / unmount
   ------------------------------------------------------------------ */
export function mountDashboard(root) {
  destroyCharts();
  renderSkeleton(root);
  loadDashboard();
  loadCharts();
  _refreshTimer = setInterval(() => {
    loadDashboard();
    loadCharts();
  }, 30000);
}

export function setDashboardActions(bar) {
  bar.innerHTML = `<button class="btn btn-xs btn-primary"
    id="dash-refresh-btn">
    <svg viewBox="0 0 16 16" width="13" height="13"
      style="margin-right:2px">
      <path d="M13.65 2.35A7 7 0 1 0 15 8h-2a5 5 0
        1 1-1-3.35L10 7h6V1z" fill="currentColor"/>
    </svg>
    Refresh
  </button>`;
  bar.querySelector('#dash-refresh-btn')
    ?.addEventListener('click', () => {
      loadDashboard();
      loadCharts();
      toast('Dashboard refreshed', 'info');
    });
}

export function unmountDashboard() {
  destroyCharts();
  if (_refreshTimer) {
    clearInterval(_refreshTimer);
    _refreshTimer = null;
  }
}
