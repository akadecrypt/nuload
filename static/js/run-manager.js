import { api, toast } from './api.js';

let refreshTimer = null;

const GRAFANA_HOST = () => `${window.location.hostname}:3000`;

function opsPerSec(report) {
  if (!report || !report.operations) return '0';
  const elapsed = report.elapsed_secs || 1;
  const total = Object.values(report.operations)
    .reduce((s, o) => s + (o.total || 0), 0);
  return (total / elapsed).toFixed(1);
}

function fmtDuration(secs) {
  if (!secs || secs <= 0) return '0s';
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = Math.round(secs % 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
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

function fmtNumber(n) {
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
  return n.toLocaleString();
}

function renderRuns(container) {
  container.innerHTML = `
    <div id="runs-grid">
      <div class="empty-state"><h3>Loading runs...</h3></div>
    </div>`;

  loadRuns(container);

  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = setInterval(() => loadRuns(container), 8000);
}

async function loadRuns(container) {
  const grid = container.querySelector('#runs-grid');
  try {
    const runs = await api.runs.list();
    renderRunTable(grid, runs, container);

    const runningIds = runs
      .filter(r => r.status === 'running')
      .map(r => r.id);
    if (runningIds.length > 0) {
      Promise.all(
        runningIds.map(id =>
          api.runs.refresh(id).catch(() => null),
        ),
      ).then(async () => {
        if (!container.querySelector('#runs-grid')) return;
        const updated = await api.runs.list();
        renderRunTable(grid, updated, container);
      });
    }
  } catch (err) {
    grid.innerHTML = `<div class="empty-state">
      <p>${err.message}</p>
    </div>`;
  }
}

function renderRunTable(grid, runs, container) {
  if (!runs.length) {
    grid.innerHTML = `<div class="empty-state">
      <h3>No runs yet</h3>
      <p>Create a test profile and click Run to launch a test.</p>
    </div>`;
    return;
  }

  grid.innerHTML = `
    <input type="text" class="search-bar" id="runs-search"
      placeholder="Search by run ID, profile, status...">
    <div class="rd-table-wrap">
      <table class="data-table runs-table">
        <thead>
          <tr>
            <th>Run</th>
            <th>Profile</th>
            <th>Status</th>
            <th>Agents</th>
            <th style="min-width:130px">Progress</th>
            <th class="text-right">Ops/s</th>
            <th class="text-right">Total Ops</th>
            <th class="text-right">Written</th>
            <th class="text-right">Duration</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          ${runs.map(r => runRow(r)).join('')}
        </tbody>
      </table>
    </div>`;

  const searchInput = grid.querySelector('#runs-search');
  if (searchInput) {
    searchInput.addEventListener('input', () => {
      const term = searchInput.value.toLowerCase();
      grid.querySelectorAll('.run-row').forEach(row => {
        row.style.display = row.textContent.toLowerCase().includes(term) ? '' : 'none';
      });
    });
  }

  wireRunEvents(grid, container);
}

function runRow(r) {
  const report = r.last_report;
  const elapsed = report?.elapsed_secs || 0;
  const durSecs = r.duration_secs || 3600;
  const pct = r.status === 'completed' ? 100
    : r.status === 'running'
      ? Math.min(99, Math.round((elapsed / durSecs) * 100))
      : 0;
  const ops = opsPerSec(report);
  const totalOps = report?.operations
    ? Object.values(report.operations)
        .reduce((s, o) => s + (o.total || 0), 0)
    : 0;
  const bytesWritten = report?.bytes_written || 0;
  const agentCount = r.agent_ids?.length || 1;
  const agentLabel = agentCount > 1
    ? `${agentCount} agents`
    : (r.agent_host || '-');

  const isQueued = r.status === 'queued';
  const rowClass = r.status === 'running' ? 'run-row-active'
    : isQueued ? 'run-row-queued' : '';

  return `<tr class="run-row ${rowClass}" data-run-id="${r.id}">
    <td><strong class="accent">#${r.id}</strong></td>
    <td>${r.profile_name || '-'}</td>
    <td><span class="badge badge-${r.status}">${r.status}</span></td>
    <td>
      <span class="${agentCount > 1 ? 'agent-count-badge' : 'font-mono text-sm'}">
        ${agentLabel}
      </span>
    </td>
    <td>
      ${isQueued ? '<span class="text-muted text-sm">Waiting for agents...</span>' : `
      <div class="mini-progress">
        <div class="mini-progress-bar">
          <div class="mini-progress-fill" style="width:${pct}%"></div>
        </div>
        <span>${pct}%</span>
      </div>`}
    </td>
    <td class="text-right font-mono">${isQueued ? '-' : ops}</td>
    <td class="text-right">${isQueued ? '-' : fmtNumber(totalOps)}</td>
    <td class="text-right">${isQueued ? '-' : fmtBytes(bytesWritten)}</td>
    <td class="text-right text-sm">
      ${isQueued ? '-' : `${fmtDuration(elapsed)} <span class="text-muted"> / ${fmtDuration(durSecs)}</span>`}
    </td>
    <td>
      <div class="flex gap-8">
        ${r.status === 'running' ? `
          <button class="btn btn-xs btn-danger" data-stop="${r.id}">Stop</button>
          <button class="btn btn-xs btn-ghost" data-refresh="${r.id}">Refresh</button>
        ` : ''}
        ${isQueued ? `
          <button class="btn btn-xs btn-danger" data-cancel="${r.id}">Cancel</button>
        ` : ''}
        <button class="btn btn-xs btn-ghost" data-detail="${r.id}">Details</button>
        ${r.status === 'running' ? `
          <a href="http://${GRAFANA_HOST()}/d/nuload-s3/s3-workload?var-run_id=${r.id}"
             target="_blank" class="btn btn-xs btn-ghost"
             onclick="event.stopPropagation()">Grafana</a>
        ` : ''}
      </div>
    </td>
  </tr>`;
}

function wireRunEvents(grid, container) {
  grid.querySelectorAll('[data-stop]').forEach(b => {
    b.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        await api.runs.stop(b.dataset.stop);
        toast('Run stopped', 'success');
        loadRuns(container);
      } catch (err) { toast(err.message, 'error'); }
    });
  });
  grid.querySelectorAll('[data-cancel]').forEach(b => {
    b.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        await api.runs.stop(b.dataset.cancel);
        toast('Queued run cancelled', 'success');
        loadRuns(container);
      } catch (err) { toast(err.message, 'error'); }
    });
  });
  grid.querySelectorAll('[data-refresh]').forEach(b => {
    b.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        await api.runs.refresh(b.dataset.refresh);
        toast('Status refreshed', 'info');
        loadRuns(container);
      } catch (err) { toast(err.message, 'error'); }
    });
  });
  grid.querySelectorAll('[data-detail]').forEach(b => {
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      window.location.hash = `run/${b.dataset.detail}`;
    });
  });
  grid.querySelectorAll('.run-row[data-run-id]').forEach(row => {
    row.addEventListener('click', () => {
      window.location.hash = `run/${row.dataset.runId}`;
    });
  });
}

export function mountRunManager(root) {
  renderRuns(root);
}

export function setRunActions(bar) {
  bar.innerHTML = '';
}

export function unmountRunManager() {
  if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
}
