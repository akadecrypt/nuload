import { api, toast } from './api.js';

const OP_COLORS = {
  put_object: '#22a7f0', get_object: '#36b37e', head_object: '#8777d9',
  copy_object: '#ffab00', list_objects: '#ff5630', delete_object: '#ff8b6a',
  multipart_upload: '#6366f1',
};

let _charts = [];
let _refreshTimer = null;

function fmtNumber(n) {
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
  return n.toLocaleString();
}

function fmtBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const idx = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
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
  const diff = (Date.now() - new Date(iso).getTime()) / 1000;
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

function destroyCharts() {
  _charts.forEach(c => { try { c.destroy(); } catch {} });
  _charts = [];
}

function renderSkeleton(root) {
  root.innerHTML = `<div class="dash-page">
    <!-- Row 1: Hero stats -->
    <div class="dash-stats-row" id="dash-stats"></div>

    <!-- Row 2: Charts -->
    <div class="dash-section-title">Live Performance</div>
    <div class="dash-charts-row">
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
      <div class="dash-chart-card">
        <div class="dash-chart-label">Cluster Health</div>
        <canvas id="dash-chart-health"></canvas>
      </div>
    </div>

    <!-- Row 3: Agent health + Recent runs -->
    <div class="dash-two-col">
      <div>
        <div class="dash-section-title">Agent Fleet</div>
        <div class="dash-agent-grid" id="dash-agents"></div>
      </div>
      <div>
        <div class="dash-section-title">Recent Runs</div>
        <div class="dash-recent-runs" id="dash-recent"></div>
      </div>
    </div>
  </div>`;
}

function extractRunStats(runs) {
  const active = runs.filter(r => r.status === 'running');
  let totalOps = 0, totalErrors = 0, totalBytes = 0, totalElapsed = 0;
  active.forEach(r => {
    const rep = r.last_report;
    if (!rep) return;
    if (typeof rep.total_ops === 'number') {
      totalOps += rep.total_ops;
      totalErrors += rep.total_fail || 0;
    } else if (rep.operations) {
      Object.values(rep.operations).forEach(o => {
        totalOps += o.total || 0;
      });
    }
    if (rep.errors) {
      Object.values(rep.errors).forEach(v => { totalErrors += v; });
    }
    totalBytes += rep.bytes_written || 0;
    totalElapsed = Math.max(totalElapsed, rep.elapsed_secs || 0);
  });
  const opsPerSec = totalElapsed > 0 ? (totalOps / totalElapsed).toFixed(1) : '0';
  return { active, totalOps, totalErrors, totalBytes, totalElapsed, opsPerSec };
}

async function loadStats(root) {
  try {
    const [runsData, agentsData, profilesData] = await Promise.all([
      api.runs.list(1, 100),
      api.agents.list(1, 100),
      api.profiles.list(1, 100),
    ]);
    const runs = runsData.items || runsData;
    const agentList = agentsData.items || agentsData;

    const { active, totalOps, totalErrors, totalBytes, opsPerSec } = extractRunStats(runs);

    let agents = agentList;
    const online = agents.filter(a => a.status === 'online');
    let busy = [], free = online.length;

    const statsEl = document.getElementById('dash-stats');
    if (statsEl) {
      statsEl.innerHTML = `
        <div class="dash-stat">
          <div class="dash-stat-icon" style="background:var(--green-bg);color:var(--green)">
            <svg viewBox="0 0 20 20" width="20" height="20"><polygon points="6,3 18,10 6,17" fill="currentColor"/></svg>
          </div>
          <div class="dash-stat-body">
            <div class="dash-stat-value">${active.length}</div>
            <div class="dash-stat-label">Active Runs</div>
          </div>
        </div>
        <div class="dash-stat">
          <div class="dash-stat-icon" style="background:var(--accent-soft);color:var(--accent)">
            <svg viewBox="0 0 20 20" width="20" height="20"><circle cx="10" cy="10" r="7" fill="none" stroke="currentColor" stroke-width="2"/><path d="M10 6v4l3 2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
          </div>
          <div class="dash-stat-body">
            <div class="dash-stat-value">${fmtNumber(totalOps)}</div>
            <div class="dash-stat-label">Total Operations</div>
          </div>
        </div>
        <div class="dash-stat">
          <div class="dash-stat-icon" style="background:rgba(54,179,126,.08);color:var(--green)">
            <svg viewBox="0 0 20 20" width="20" height="20"><path d="M3 17l4-6 3 3 4-5 3 4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </div>
          <div class="dash-stat-body">
            <div class="dash-stat-value">${opsPerSec} <span class="dash-stat-unit">ops/s</span></div>
            <div class="dash-stat-label">Throughput</div>
          </div>
        </div>
        <div class="dash-stat">
          <div class="dash-stat-icon" style="background:rgba(99,102,241,.08);color:#6366f1">
            <svg viewBox="0 0 20 20" width="20" height="20"><path d="M4 16V8l4-4h4l4 4v8" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><rect x="7" y="11" width="6" height="5" rx="1" fill="currentColor" opacity=".3"/></svg>
          </div>
          <div class="dash-stat-body">
            <div class="dash-stat-value">${fmtBytes(totalBytes)}</div>
            <div class="dash-stat-label">Data Written</div>
          </div>
        </div>
        <div class="dash-stat">
          <div class="dash-stat-icon" style="background:var(--red-bg);color:var(--red)">
            <svg viewBox="0 0 20 20" width="20" height="20"><path d="M10 2l8 14H2L10 2z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><line x1="10" y1="8" x2="10" y2="11" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><circle cx="10" cy="13.5" r="1" fill="currentColor"/></svg>
          </div>
          <div class="dash-stat-body">
            <div class="dash-stat-value">${fmtNumber(totalErrors)}</div>
            <div class="dash-stat-label">Errors</div>
          </div>
        </div>
        <div class="dash-stat">
          <div class="dash-stat-icon" style="background:var(--accent-soft);color:var(--accent)">
            <svg viewBox="0 0 20 20" width="20" height="20"><rect x="3" y="6" width="14" height="9" rx="2" fill="none" stroke="currentColor" stroke-width="1.5"/><circle cx="7" cy="10.5" r="1" fill="currentColor"/><circle cx="13" cy="10.5" r="1" fill="currentColor"/></svg>
          </div>
          <div class="dash-stat-body">
            <div class="dash-stat-value" id="dash-agent-stat">${free} <span class="dash-stat-unit">free</span></div>
            <div class="dash-stat-label" style="display:flex;gap:8px;flex-wrap:wrap">
              <span>${busy.length} busy</span>
              <span style="opacity:.4">|</span>
              <span>${online.length} online</span>
              <span style="opacity:.4">|</span>
              <span>${agents.length} total</span>
            </div>
          </div>
        </div>`;
    }

    renderAgentGrid(agents);
    renderRecentRuns(runs);

    api.agents.fleetStatus().then(fleet => {
      const freshOnline = fleet.filter(a => a.status === 'online');
      const freshBusy = freshOnline.filter(a => {
        const st = a.live_status?.state || '';
        return st === 'running' || st === 'initializing';
      });
      const freshFree = freshOnline.length - freshBusy.length;
      const agentStat = document.getElementById('dash-agent-stat');
      if (agentStat) {
        agentStat.innerHTML = `${freshFree} <span class="dash-stat-unit">free</span>`;
        const label = agentStat.closest('.dash-stat')?.querySelector('.dash-stat-label');
        if (label) {
          label.innerHTML = `<span>${freshBusy.length} busy</span>`
            + `<span style="opacity:.4">|</span>`
            + `<span>${freshOnline.length} online</span>`
            + `<span style="opacity:.4">|</span>`
            + `<span>${fleet.length} total</span>`;
        }
      }
      renderAgentGrid(fleet);
    }).catch(() => {});

  } catch (err) {
    console.warn('Dashboard stats failed:', err);
  }
}

function renderAgentGrid(agents) {
  const el = document.getElementById('dash-agents');
  if (!el) return;
  if (!agents.length) {
    el.innerHTML = '<div class="rd-empty">No agents registered</div>';
    return;
  }
  el.innerHTML = agents.map(a => {
    const liveStatus = a.live_status || {};
    const liveState = liveStatus.state || '';
    const reachable = !!a.live_status;
    let displayStatus, badgeCls;
    if (!reachable && a.status !== 'online') {
      displayStatus = 'offline'; badgeCls = 'offline';
    } else if (liveState === 'running' || liveState === 'initializing') {
      displayStatus = 'busy'; badgeCls = 'busy';
    } else if (reachable) {
      displayStatus = 'idle'; badgeCls = 'completed';
    } else {
      displayStatus = 'offline'; badgeCls = 'offline';
    }
    const groupTag = a.group_name
      ? `<span class="agent-group-badge" style="font-size:9px;padding:1px 6px">${a.group_name}</span>`
      : '';
    const runLink = (liveState === 'running' && liveStatus.run_id)
      ? `<span class="text-xs text-muted" style="margin-left:auto">Run #${liveStatus.run_id}</span>`
      : '';
    return `<div class="dash-agent-card ${reachable || a.status === 'online' ? '' : 'offline'}" data-agent="${a.id}">
      <div class="dash-agent-top">
        <span class="badge badge-${badgeCls}">${displayStatus}</span>
        ${groupTag}
        <span class="dash-agent-label">${a.label || 'Unnamed'}</span>
        ${runLink}
      </div>
      <div class="dash-agent-host font-mono">${a.host}:${a.port}</div>
      <div class="dash-agent-seen">${a.last_seen ? fmtTimeAgo(a.last_seen) : 'never'}</div>
    </div>`;
  }).join('');
  el.querySelectorAll('.dash-agent-card').forEach(card => {
    card.style.cursor = 'pointer';
    card.addEventListener('click', () => {
      window.location.hash = `agent/${card.dataset.agent}`;
    });
  });
}

function renderRecentRuns(runs) {
  const el = document.getElementById('dash-recent');
  if (!el) return;
  const recent = runs.slice(0, 8);
  if (!recent.length) {
    el.innerHTML = '<div class="rd-empty">No runs yet</div>';
    return;
  }
  el.innerHTML = `<table class="data-table">
    <thead><tr>
      <th>Run</th><th>Profile</th><th>Status</th>
      <th class="text-right">Ops</th><th class="text-right">Elapsed</th><th class="text-right">Started</th>
    </tr></thead>
    <tbody>${recent.map(r => {
      const rep = r.last_report;
      const totalOps = typeof rep?.total_ops === 'number'
        ? rep.total_ops
        : (rep?.operations
          ? Object.values(rep.operations).reduce((s, o) => s + (o.total || 0), 0)
          : 0);
      const elapsed = rep?.elapsed_secs || 0;
      return `<tr class="dash-run-row" data-run="${r.id}" style="cursor:pointer">
        <td><strong>#${r.id}</strong></td>
        <td>${r.profile_name || '—'}</td>
        <td><span class="badge badge-${r.status}">${r.status}</span></td>
        <td class="text-right font-mono">${fmtNumber(totalOps)}</td>
        <td class="text-right">${fmtDuration(elapsed)}</td>
        <td class="text-right text-muted">${r.started_at ? fmtTimeAgo(r.started_at) : '—'}</td>
      </tr>`;
    }).join('')}</tbody>
  </table>`;
  el.querySelectorAll('.dash-run-row').forEach(row => {
    row.addEventListener('click', () => {
      window.location.hash = `run/${row.dataset.run}`;
    });
  });
}

function darkOpts(yLabel) {
  return {
    responsive: true, maintainAspectRatio: false,
    animation: { duration: 300 },
    interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: { labels: { color: '#8d9bb5', font: { size: 10 }, boxWidth: 10, padding: 8 } },
      tooltip: {
        backgroundColor: 'rgba(19,26,43,.95)', titleColor: '#e8ecf4',
        bodyColor: '#8d9bb5', borderColor: '#1e2d44', borderWidth: 1,
        padding: 8, cornerRadius: 6,
      },
    },
    scales: {
      x: {
        type: 'time',
        time: { tooltipFormat: 'HH:mm:ss', displayFormats: { minute: 'HH:mm', hour: 'HH:mm' } },
        grid: { color: 'rgba(30,45,68,.4)' },
        ticks: { color: '#4f6080', font: { size: 9 }, maxTicksLimit: 8 },
      },
      y: {
        beginAtZero: true,
        title: { display: !!yLabel, text: yLabel || '', color: '#4f6080', font: { size: 10 } },
        grid: { color: 'rgba(30,45,68,.4)' },
        ticks: { color: '#4f6080', font: { size: 9 } },
      },
    },
  };
}

function promToDs(result, colorMap) {
  return result.map(s => {
    const label = s.metric.operation || s.metric.run_id || s.metric.service || 'value';
    const color = colorMap?.[label] || OP_COLORS[label] || '#22a7f0';
    return {
      label: label.replace(/_/g, ' '),
      data: s.values.map(([ts, val]) => ({ x: ts * 1000, y: parseFloat(val) })),
      borderColor: color, backgroundColor: color + '18',
      borderWidth: 2, pointRadius: 0, tension: 0.3, fill: true,
    };
  });
}

function mkChart(id, datasets, yLabel) {
  const canvas = document.getElementById(id);
  if (!canvas) return;
  const existing = Chart.getChart(canvas);
  if (existing) { existing.destroy(); }
  if (!datasets.length) {
    canvas.parentElement.insertAdjacentHTML('beforeend',
      '<div class="dash-chart-empty">No data yet</div>');
    canvas.style.display = 'none';
    return;
  }
  const chart = new Chart(canvas, {
    type: 'line', data: { datasets }, options: darkOpts(yLabel),
  });
  _charts.push(chart);
}

async function loadCharts() {
  const now = Math.floor(Date.now() / 1000);
  const start = String(now - 3600);
  const end = String(now);
  const step = '30s';

  const queries = {
    ops:   'sum by (operation) (nuload_s3_ops_rate)',
    lat:   'nuload_s3_latency_ms{percentile="p95"}',
    write: 'nuload_s3_write_throughput_mbps',
    fatals: 'sum(nuload_cluster_fatals_total) or vector(0)',
    crashes: 'sum(nuload_cluster_crashes_total) or vector(0)',
  };

  const results = {};
  const fetches = Object.entries(queries).map(async ([key, query]) => {
    try {
      const resp = await api.prometheus.queryRange(query, start, end, step);
      results[key] = resp?.data?.result || [];
    } catch { results[key] = []; }
  });
  await Promise.all(fetches);

  mkChart('dash-chart-ops', promToDs(results.ops, OP_COLORS), 'ops/sec');
  mkChart('dash-chart-lat', promToDs(results.lat, OP_COLORS), 'ms');

  const wDs = promToDs(results.write, {});
  wDs.forEach(ds => { ds.borderColor = '#6366f1'; ds.backgroundColor = '#6366f118'; ds.label = 'Write MB/s'; });
  mkChart('dash-chart-write', wDs, 'MB/s');

  const healthDs = [];
  if (results.fatals.length) {
    const fd = promToDs(results.fatals, {})[0];
    if (fd) { fd.label = 'FATALs'; fd.borderColor = '#f87171'; fd.backgroundColor = '#f8717118'; healthDs.push(fd); }
  }
  if (results.crashes.length) {
    const cd = promToDs(results.crashes, {})[0];
    if (cd) { cd.label = 'Crashes'; cd.borderColor = '#fbbf24'; cd.backgroundColor = '#fbbf2418'; healthDs.push(cd); }
  }
  mkChart('dash-chart-health', healthDs, 'count');
}

export function mountDashboard(root) {
  destroyCharts();
  renderSkeleton(root);
  loadStats(root);
  loadCharts();
  _refreshTimer = setInterval(() => {
    loadStats(root);
  }, 30000);
}

export function setDashboardActions(bar) {
  bar.innerHTML = `<button class="btn btn-xs btn-primary" id="dash-refresh-btn">
    <svg viewBox="0 0 16 16" width="13" height="13" style="margin-right:2px"><path d="M13.65 2.35A7 7 0 1 0 15 8h-2a5 5 0 1 1-1-3.35L10 7h6V1z" fill="currentColor"/></svg>
    Refresh
  </button>`;
  bar.querySelector('#dash-refresh-btn')?.addEventListener('click', () => {
    destroyCharts();
    renderSkeleton(root);
    loadStats(root);
    loadCharts();
    toast('Dashboard refreshed', 'info');
  });
}

export function unmountDashboard() {
  destroyCharts();
  if (_refreshTimer) { clearInterval(_refreshTimer); _refreshTimer = null; }
}
