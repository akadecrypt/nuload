import { api, toast, buildPagination, wirePagination } from './api.js';

let refreshTimer = null;
let _runSelected = new Set();
let _runsPage = 1;
const RUNS_PER_PAGE = 15;

const GRAFANA_HOST = () => `${window.location.hostname}:3000`;

function totalOpsFromReport(report) {
  if (!report) return 0;
  if (typeof report.total_ops === 'number') return report.total_ops;
  if (report.operations) {
    return Object.values(report.operations)
      .reduce((s, o) => s + (o.total || 0), 0);
  }
  return 0;
}

function opsPerSec(report) {
  const total = totalOpsFromReport(report);
  if (!total) return '0';
  const elapsed = report.elapsed_secs || 1;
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

function updateRunSelectionUI(container) {
  const info = container.querySelector('.list-select-info');
  const bulk = container.querySelector('.list-bulk-actions');
  const count = _runSelected.size;
  if (info) {
    info.textContent = `${count} selected`;
    info.classList.toggle('visible', count > 0);
  }
  if (bulk) bulk.classList.toggle('visible', count > 0);
  container.querySelectorAll('.list-table tbody tr').forEach(row => {
    const id = +row.dataset.runId;
    if (!id) return;
    row.classList.toggle('row-selected', _runSelected.has(id));
    const cb = row.querySelector('.col-check input');
    if (cb) cb.checked = _runSelected.has(id);
  });
  const selectAll = container.querySelector('#runs-select-all');
  if (selectAll) {
    const total = container.querySelectorAll(
      '.list-table tbody tr[data-run-id]',
    ).length;
    selectAll.checked = count > 0 && count === total;
    selectAll.indeterminate = count > 0 && count < total;
  }
}

function renderRuns(container) {
  _runSelected.clear();
  container.innerHTML = `
    <div class="list-page">
      <div class="list-toolbar">
        <div class="list-toolbar-left">
          <input type="text" class="list-search" id="runs-search"
            placeholder="Search by run ID, profile, status...">
          <span class="list-select-info"></span>
          <div class="list-bulk-actions">
            <div class="list-divider"></div>
            <button class="btn btn-xs btn-danger"
              id="runs-bulk-stop">Stop Selected</button>
          </div>
        </div>
      </div>
      <div class="list-table-wrap" id="runs-grid">
        <table class="list-table">
          <thead>
            <tr>
              <th class="col-check">
                <input type="checkbox" id="runs-select-all">
              </th>
              <th>Run</th>
              <th>Profile</th>
              <th class="col-status">Status</th>
              <th>Agents</th>
              <th style="min-width:130px">Progress</th>
              <th class="text-right">Ops/s</th>
              <th class="text-right">Total Ops</th>
              <th class="text-right">Written</th>
              <th class="text-right">Duration</th>
              <th class="col-actions">Actions</th>
            </tr>
          </thead>
          <tbody id="runs-tbody">
            <tr><td colspan="11" class="list-empty">
              <h3>Loading runs...</h3></td></tr>
          </tbody>
        </table>
      </div>
      <div id="runs-pagination"></div>
    </div>`;

  _runsPage = 1;
  loadRuns(container);

  const search = container.querySelector('#runs-search');
  if (search) {
    search.addEventListener('input', () => {
      const term = search.value.toLowerCase();
      container.querySelectorAll('#runs-tbody tr').forEach(row => {
        if (!row.dataset.runId) return;
        row.style.display =
          row.textContent.toLowerCase().includes(term) ? '' : 'none';
      });
    });
  }

  const selectAll = container.querySelector('#runs-select-all');
  if (selectAll) {
    selectAll.addEventListener('change', () => {
      _runSelected.clear();
      if (selectAll.checked) {
        container.querySelectorAll('#runs-tbody tr[data-run-id]')
          .forEach(row => {
            if (row.style.display !== 'none') {
              _runSelected.add(+row.dataset.runId);
            }
          });
      }
      updateRunSelectionUI(container);
    });
  }

  container.querySelector('#runs-bulk-stop')
    ?.addEventListener('click', async () => {
      if (!_runSelected.size) return;
      for (const id of _runSelected) {
        try { await api.runs.stop(id); } catch (_) {}
      }
      _runSelected.clear();
      toast('Selected runs stopped', 'success');
      loadRuns(container);
    });

  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = setInterval(() => loadRuns(container), 8000);
}

async function loadRuns(container) {
  const tbody = container.querySelector('#runs-tbody');
  if (!tbody) return;
  try {
    const data = await api.runs.list(_runsPage, RUNS_PER_PAGE);
    const runs = data.items || data;
    renderRunRows(tbody, runs, container);

    const pgWrap = container.querySelector('#runs-pagination');
    if (pgWrap && data.pages) {
      pgWrap.innerHTML = buildPagination(data, () => {});
      wirePagination(pgWrap, (p) => {
        _runsPage = p;
        _runSelected.clear();
        loadRuns(container);
      });
    }

    const runningIds = runs
      .filter(r => r.status === 'running')
      .map(r => r.id);
    if (runningIds.length > 0) {
      Promise.all(
        runningIds.map(id =>
          api.runs.refresh(id).catch(() => null),
        ),
      ).then(async () => {
        if (!container.querySelector('#runs-tbody')) return;
        const updated = await api.runs.list(_runsPage, RUNS_PER_PAGE);
        renderRunRows(tbody, updated.items || updated, container);
      });
    }
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="11" class="list-empty">
      <p>${err.message}</p></td></tr>`;
  }
}

function renderRunRows(tbody, runs, container) {
  if (!runs.length) {
    tbody.innerHTML = `<tr><td colspan="11" class="list-empty">
      <h3>No runs yet</h3>
      <p>Create a test profile and click Run to launch a test.</p>
    </td></tr>`;
    return;
  }

  tbody.innerHTML = runs.map(r => runRow(r)).join('');
  wireRunEvents(container);
  updateRunSelectionUI(container);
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
  const totalOps = totalOpsFromReport(report);
  const bytesWritten = report?.bytes_written || 0;
  const agentCount = r.agent_ids?.length || 1;
  const agentLabel = agentCount > 1
    ? `${agentCount} agents`
    : (r.agent_host || '-');

  const isQueued = r.status === 'queued';
  const isPaused = r.status === 'paused';
  const activeCls = r.status === 'running' ? ' run-row-active'
    : isPaused ? ' run-row-active'
    : isQueued ? ' run-row-queued' : '';
  const checked = _runSelected.has(r.id) ? 'checked' : '';
  const selectedCls = _runSelected.has(r.id) ? ' row-selected' : '';

  return `<tr data-run-id="${r.id}" class="${activeCls}${selectedCls}">
    <td class="col-check" onclick="event.stopPropagation()">
      <input type="checkbox" data-check="${r.id}" ${checked}>
    </td>
    <td><strong class="accent">#${r.id}</strong></td>
    <td class="cell-secondary">${r.profile_name || '-'}</td>
    <td class="col-status">
      <span class="badge badge-${r.status}">${r.status}</span>
    </td>
    <td>
      <span class="${agentCount > 1 ? 'agent-count-badge' : 'font-mono text-sm'}">
        ${agentLabel}
      </span>
    </td>
    <td>
      ${isQueued
        ? '<span class="text-muted text-sm">Waiting...</span>'
        : `<div class="mini-progress">
            <div class="mini-progress-bar">
              <div class="mini-progress-fill"
                style="width:${pct}%"></div>
            </div>
            <span>${pct}%</span>
          </div>`}
    </td>
    <td class="text-right font-mono">${isQueued ? '-' : ops}</td>
    <td class="text-right">${isQueued ? '-' : fmtNumber(totalOps)}</td>
    <td class="text-right">${isQueued ? '-' : fmtBytes(bytesWritten)}</td>
    <td class="text-right text-sm">
      ${isQueued ? '-' : `${fmtDuration(elapsed)} <span class="text-muted">/ ${fmtDuration(durSecs)}</span>`}
    </td>
    <td class="col-actions" onclick="event.stopPropagation()">
      <div class="row-actions" style="opacity:1">
        ${r.status === 'running' ? `
          <button class="btn btn-xs btn-warning"
            data-pause="${r.id}">Pause</button>
          <button class="btn btn-xs btn-danger"
            data-stop="${r.id}">Stop</button>
        ` : ''}
        ${r.status === 'paused' ? `
          <button class="btn btn-xs btn-success"
            data-resume="${r.id}">Resume</button>
          <button class="btn btn-xs btn-danger"
            data-stop="${r.id}">Stop</button>
        ` : ''}
        ${isQueued ? `
          <button class="btn btn-xs btn-danger"
            data-cancel="${r.id}">Cancel</button>
        ` : ''}
        <button class="btn btn-xs btn-ghost"
          data-detail="${r.id}">Details</button>
        ${r.status === 'running' ? `
          <a href="http://${GRAFANA_HOST()}/d/nuload-s3/s3-workload?var-run_id=${r.id}"
             target="_blank" class="btn btn-xs btn-ghost"
             onclick="event.stopPropagation()">Grafana</a>
        ` : ''}
      </div>
    </td>
  </tr>`;
}

function wireRunEvents(container) {
  container.querySelectorAll('#runs-tbody [data-check]').forEach(cb => {
    cb.addEventListener('change', () => {
      const id = +cb.dataset.check;
      if (cb.checked) _runSelected.add(id);
      else _runSelected.delete(id);
      updateRunSelectionUI(container);
    });
  });

  container.querySelectorAll('#runs-tbody [data-stop]').forEach(b => {
    b.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        await api.runs.stop(b.dataset.stop);
        toast('Run stopped', 'success');
        loadRuns(container);
      } catch (err) { toast(err.message, 'error'); }
    });
  });
  container.querySelectorAll('#runs-tbody [data-pause]').forEach(b => {
    b.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        await api.runs.pause(b.dataset.pause);
        toast('Run paused', 'success');
        loadRuns(container);
      } catch (err) { toast(err.message, 'error'); }
    });
  });
  container.querySelectorAll('#runs-tbody [data-resume]').forEach(b => {
    b.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        await api.runs.resume(b.dataset.resume);
        toast('Run resumed', 'success');
        loadRuns(container);
      } catch (err) { toast(err.message, 'error'); }
    });
  });
  container.querySelectorAll('#runs-tbody [data-cancel]').forEach(b => {
    b.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        await api.runs.stop(b.dataset.cancel);
        toast('Queued run cancelled', 'success');
        loadRuns(container);
      } catch (err) { toast(err.message, 'error'); }
    });
  });
  container.querySelectorAll('#runs-tbody [data-detail]').forEach(b => {
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      window.location.hash = `run/${b.dataset.detail}`;
    });
  });
  container.querySelectorAll('#runs-tbody tr[data-run-id]')
    .forEach(row => {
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
