import { api, toast, utcToLocal } from './api.js';

let _autoRefreshTimer = null;
const AUTO_REFRESH_INTERVAL = 15_000;

const OP_COLORS = {
  put_object: '#22a7f0', get_object: '#36b37e', head_object: '#8777d9',
  copy_object: '#ffab00', list_objects: '#ff5630', delete_object: '#ff8b6a',
  multipart_upload: '#6366f1',
};
const CHART_DEFAULTS = {
  borderWidth: 2, pointRadius: 0, pointHoverRadius: 4, tension: 0.3, fill: true,
};
let _activeCharts = [];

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

function progressBarHTML(pct, label) {
  return `<div class="rd-progress-wrap">
    <div class="rd-progress-bar">
      <div class="rd-progress-fill" style="width:${Math.min(pct, 100)}%"></div>
    </div>
    <div class="rd-progress-label">${label}</div>
  </div>`;
}

function buildHeader(run) {
  const report = run.last_report;
  const elapsed = report?.elapsed_secs || 0;
  const durSecs = run.duration_secs || 3600;
  const pct = run.status === 'completed' ? 100
    : run.status === 'running'
      ? Math.min(100, (elapsed / durSecs) * 100)
      : 0;
  const remaining = Math.max(0, durSecs - elapsed);
  const now = new Date().toLocaleTimeString();

  const agentCount = run.agent_ids?.length || 1;
  const details = run.agent_details || [];
  let agentLabel;
  if (details.length) {
    agentLabel = details.map(ad =>
      `<a href="#agent/${ad.id}" class="agent-link font-mono">${ad.host}:${ad.port}</a>`
    ).join(', ');
  } else if (agentCount > 1) {
    agentLabel = `<span class="agent-count-badge">${agentCount} agents</span>`;
  } else {
    agentLabel = `<span class="font-mono">${run.agent_host || 'unknown'}</span>`;
  }

  return `<div class="rd-header">
    <div class="rd-header-top">
      <button class="btn btn-ghost btn-sm rd-back" id="rd-back">
        <svg viewBox="0 0 20 20" width="16" height="16"><path d="M12 4l-6 6 6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
        All Runs
      </button>
      <div class="rd-actions">
        <span class="text-xs text-muted" style="line-height:28px">Updated ${now}</span>
        <button class="btn btn-xs btn-primary" id="rd-refresh">
          <svg viewBox="0 0 16 16" width="13" height="13" style="margin-right:2px"><path d="M13.65 2.35A7 7 0 1 0 15 8h-2a5 5 0 1 1-1-3.35L10 7h6V1z" fill="currentColor"/></svg>
          Refresh
        </button>
        ${run.status === 'running' ? `<button class="btn btn-xs btn-warning" id="rd-pause">Pause Run</button>` : ''}
        ${run.status === 'paused' ? `<button class="btn btn-xs btn-success" id="rd-resume">Resume Run</button>` : ''}
        ${['running', 'paused'].includes(run.status) ? `<button class="btn btn-xs btn-danger" id="rd-stop">Stop Run</button>` : ''}
      </div>
    </div>
    <div class="rd-title-row">
      <div>
        <h2 class="rd-title">Run #${run.id} — ${run.profile_name || 'Unnamed'}</h2>
        <div class="rd-subtitle">
          Agent: ${agentLabel}
          &nbsp;·&nbsp; Created: ${utcToLocal(run.created_at)}
          ${run.started_at ? `&nbsp;·&nbsp; Started: ${utcToLocal(run.started_at)}` : ''}
        </div>
      </div>
      <span class="badge badge-${run.status}" style="font-size:13px;padding:5px 14px">${run.status}</span>
    </div>
    ${run.error_message ? `<div class="rd-error-banner">${run.error_message}</div>` : ''}
    ${progressBarHTML(pct,
      run.status === 'running'
        ? `${pct.toFixed(1)}% — ${fmtDuration(elapsed)} elapsed · ${fmtDuration(remaining)} remaining`
        : run.status === 'paused'
          ? `Paused — ${fmtDuration(elapsed)} elapsed · ${fmtDuration(remaining)} remaining`
          : run.status === 'completed'
            ? `Completed in ${fmtDuration(elapsed)}`
            : `${fmtDuration(elapsed)} elapsed`
    )}
  </div>`;
}

function buildStatTiles(run) {
  const report = run.last_report;
  if (!report || !report.operations) {
    return '<div class="rd-empty">No stats reported yet.</div>';
  }

  const elapsed = report.elapsed_secs || 1;
  const ops = report.operations;
  let totalOps = 0, totalPass = 0, totalFail = 0;
  Object.values(ops).forEach(o => {
    totalOps += o.total || 0;
    totalPass += o.pass || 0;
    totalFail += o.fail || 0;
  });
  const opsPerSec = (totalOps / elapsed).toFixed(1);
  const passRate = totalOps > 0
    ? ((totalPass / totalOps) * 100).toFixed(1) : '0.0';
  const totalErrors = report.errors
    ? Object.values(report.errors).reduce((s, v) => s + v, 0) : 0;
  const bytesWritten = report.bytes_written || 0;
  const bytesRead = report.bytes_read || 0;

  return `<div class="stat-row rd-stat-row">
    <div class="stat-tile" data-stat="total-ops">
      <div class="stat-label">Total Operations</div>
      <div class="stat-value accent">${fmtNumber(totalOps)}</div>
    </div>
    <div class="stat-tile" data-stat="throughput">
      <div class="stat-label">Throughput</div>
      <div class="stat-value green">${opsPerSec} <span style="font-size:14px;color:var(--text-muted)">ops/s</span></div>
    </div>
    <div class="stat-tile" data-stat="pass-rate">
      <div class="stat-label">Pass Rate</div>
      <div class="stat-value" style="color:${parseFloat(passRate) >= 95 ? 'var(--green)' : 'var(--orange)'}">${passRate}%</div>
    </div>
    <div class="stat-tile" data-stat="errors">
      <div class="stat-label">Errors</div>
      <div class="stat-value ${totalErrors > 0 ? 'red' : 'green'}">${fmtNumber(totalErrors)}</div>
    </div>
    <div class="stat-tile" data-stat="data-written">
      <div class="stat-label">Data Written</div>
      <div class="stat-value accent">${fmtBytes(bytesWritten)}</div>
    </div>
    <div class="stat-tile" data-stat="data-read">
      <div class="stat-label">Data Read</div>
      <div class="stat-value accent">${fmtBytes(bytesRead)}</div>
    </div>
    <div class="stat-tile" data-stat="elapsed">
      <div class="stat-label">Elapsed</div>
      <div class="stat-value accent">${fmtDuration(elapsed)}</div>
    </div>
  </div>`;
}

function buildAgentBreakdown(run) {
  const agents = run.agent_reports || {};
  const hostEntries = Object.entries(agents);
  if (hostEntries.length <= 1) return '';

  const detailsByHostPort = {};
  for (const ad of (run.agent_details || [])) {
    detailsByHostPort[`${ad.host}:${ad.port}`] = ad;
  }

  return `<div class="rd-section">
    <h3 class="rd-section-title">
      Per-Agent Breakdown
      <span style="float:right;font-size:12px;color:var(--text-muted);text-transform:none;letter-spacing:0">
        ${hostEntries.length} agents
      </span>
    </h3>
    <div class="agent-grid">
      ${hostEntries.map(([host, data]) => {
        const ops = data.operations || {};
        const totalOps = Object.values(ops)
          .reduce((s, o) => s + (o.total || 0), 0);
        const totalPass = Object.values(ops)
          .reduce((s, o) => s + (o.pass || 0), 0);
        const elapsed = data.elapsed_secs || 1;
        const opsPerSec = (totalOps / elapsed).toFixed(1);
        const passRate = totalOps > 0
          ? ((totalPass / totalOps) * 100).toFixed(1) : '0';
        const state = data.state || 'unknown';
        const stateClass = state === 'running' ? 'running'
          : state === 'idle' ? 'completed' : 'stopped';
        const totalErrors = data.errors
          ? Object.values(data.errors).reduce((s, v) => s + v, 0) : 0;

        const meta = detailsByHostPort[host] || {};
        const agentLink = meta.id
          ? `<a href="#agent/${meta.id}" class="agent-link">${host}</a>`
          : host;
        const labelTag = meta.label
          ? `<span class="text-muted text-sm">${meta.label}</span>` : '';
        const groupTag = meta.group_name
          ? `<span class="agent-group-badge" style="font-size:9px;padding:1px 6px">${meta.group_name}</span>` : '';

        return `<div class="agent-stat-card">
          <div class="agent-stat-host">
            <span class="badge badge-${stateClass}" style="padding:2px 8px;font-size:9px">${state}</span>
            ${agentLink} ${labelTag} ${groupTag}
          </div>
          <div class="agent-stat-row"><span>Throughput</span><span style="color:var(--green)">${opsPerSec} ops/s</span></div>
          <div class="agent-stat-row"><span>Total Ops</span><span>${fmtNumber(totalOps)}</span></div>
          <div class="agent-stat-row"><span>Pass Rate</span><span style="color:${parseFloat(passRate) >= 95 ? 'var(--green)' : 'var(--orange)'}">${passRate}%</span></div>
          <div class="agent-stat-row"><span>Errors</span><span style="color:${totalErrors > 0 ? 'var(--red)' : 'var(--text-muted)'}">${fmtNumber(totalErrors)}</span></div>
          <div class="agent-stat-row"><span>Elapsed</span><span>${fmtDuration(elapsed)}</span></div>
          <div class="agent-stat-row"><span>Known Keys</span><span>${fmtNumber(data.known_keys || 0)}</span></div>
        </div>`;
      }).join('')}
    </div>
  </div>`;
}

function buildOpsTable(report) {
  if (!report || !report.operations) return '';
  const ops = report.operations;
  const entries = Object.entries(ops).filter(([, v]) => v.total > 0);
  if (!entries.length) return '';

  const elapsed = report.elapsed_secs || 1;

  const rows = entries.map(([name, data]) => {
    const passRate = data.total > 0
      ? ((data.pass / data.total) * 100).toFixed(1) : '0.0';
    const lat = data.latency_ms || {};
    const perSec = (data.total / elapsed).toFixed(2);
    return `<tr>
      <td><span class="rd-op-name">${name.replace(/_/g, ' ')}</span></td>
      <td class="text-right">${fmtNumber(data.total)}</td>
      <td class="text-right" style="color:var(--green)">${fmtNumber(data.pass)}</td>
      <td class="text-right" style="color:${data.fail > 0 ? 'var(--red)' : 'var(--text-muted)'}">${fmtNumber(data.fail)}</td>
      <td class="text-right">${passRate}%</td>
      <td class="text-right font-mono">${perSec}</td>
      <td class="text-right font-mono">${(lat.min || 0).toFixed(1)}</td>
      <td class="text-right font-mono">${(lat.avg || 0).toFixed(1)}</td>
      <td class="text-right font-mono">${(lat.p50 || 0).toFixed(1)}</td>
      <td class="text-right font-mono" style="color:var(--orange)">${(lat.p95 || 0).toFixed(1)}</td>
      <td class="text-right font-mono" style="color:var(--red)">${(lat.p99 || 0).toFixed(1)}</td>
      <td class="text-right font-mono">${(lat.max || 0).toFixed(1)}</td>
    </tr>`;
  });

  return `<div class="rd-section">
    <h3 class="rd-section-title">Operations Breakdown</h3>
    <div class="rd-table-wrap">
      <table class="data-table rd-ops-table">
        <thead>
          <tr>
            <th>Operation</th>
            <th class="text-right">Total</th>
            <th class="text-right">Pass</th>
            <th class="text-right">Fail</th>
            <th class="text-right">Pass %</th>
            <th class="text-right">Ops/s</th>
            <th class="text-right">Min ms</th>
            <th class="text-right">Avg ms</th>
            <th class="text-right">p50 ms</th>
            <th class="text-right">p95 ms</th>
            <th class="text-right">p99 ms</th>
            <th class="text-right">Max ms</th>
          </tr>
        </thead>
        <tbody>${rows.join('')}</tbody>
      </table>
    </div>
  </div>`;
}

function buildLatencyBars(report) {
  if (!report || !report.operations) return '';
  const entries = Object.entries(report.operations)
    .filter(([, v]) => v.total > 0);
  if (!entries.length) return '';

  const maxP95 = Math.max(
    ...entries.map(([, v]) => v.latency_ms?.p95 || 0), 1,
  );

  return `<div class="rd-section">
    <h3 class="rd-section-title">Latency Overview (p95)</h3>
    <div class="rd-latency-bars">
      ${entries.map(([name, data]) => {
        const p95 = data.latency_ms?.p95 || 0;
        const pct = (p95 / maxP95) * 100;
        const color = p95 > 5000 ? 'var(--red)'
          : p95 > 1000 ? 'var(--orange)' : 'var(--accent)';
        return `<div class="rd-lat-row">
          <div class="rd-lat-label">${name.replace(/_/g, ' ')}</div>
          <div class="rd-lat-bar-wrap">
            <div class="rd-lat-bar" style="width:${pct}%;background:${color}"></div>
          </div>
          <div class="rd-lat-value">${p95.toFixed(0)}ms</div>
        </div>`;
      }).join('')}
    </div>
  </div>`;
}

function buildErrorTable(report) {
  if (!report || !report.errors) return '';
  const entries = Object.entries(report.errors);
  if (!entries.length) return '';

  const total = entries.reduce((s, [, v]) => s + v, 0);
  const samples = collectErrorSamples(report);

  const errorTypes = [...new Set(samples.map(s =>
    s.error_type || s.http_status || 'unknown'
  ))].sort();
  const operations = [...new Set(samples.map(s =>
    s.operation || 'unknown'
  ))].sort();

  const openAttr = total <= 10 ? 'open' : '';

  let summaryHtml = `<table class="data-table">
    <thead><tr>
      <th>Error Type</th>
      <th class="text-right">Count</th>
      <th class="text-right">% of Errors</th>
    </tr></thead>
    <tbody>
      ${entries.sort((a, b) => b[1] - a[1]).map(([name, count]) => `<tr>
        <td style="color:var(--red)">${name}</td>
        <td class="text-right">${fmtNumber(count)}</td>
        <td class="text-right">${total > 0 ? ((count / total) * 100).toFixed(1) : 0}%</td>
      </tr>`).join('')}
    </tbody>
  </table>`;

  let detailHtml = '';
  if (samples.length) {
    detailHtml = `
      <div class="error-filters mt-12">
        <input type="text" class="search-bar" id="error-search"
          placeholder="Search errors by type, operation, message...">
        <div class="error-filter-pills" id="error-type-pills">
          <span class="error-pill-label">Type:</span>
          <button class="error-pill active" data-error-type="">All</button>
          ${errorTypes.map(t =>
            `<button class="error-pill" data-error-type="${t}">${t}</button>`
          ).join('')}
        </div>
        <div class="error-filter-pills" id="error-op-pills">
          <span class="error-pill-label">Operation:</span>
          <button class="error-pill active" data-error-op="">All</button>
          ${operations.map(op =>
            `<button class="error-pill" data-error-op="${op}">${op.replace(/_/g, ' ')}</button>`
          ).join('')}
        </div>
      </div>
      <div class="rd-error-samples" id="error-samples-list">
        ${samples.map((s, idx) => {
          const ts = s.timestamp
            ? new Date(s.timestamp * 1000).toLocaleTimeString()
            : '';
          const errType = s.error_type || s.http_status || 'unknown';
          const op = s.operation || 'unknown';
          return `<div class="rd-err-sample" data-err-type="${errType}" data-err-op="${op}">
            <div class="rd-err-sample-head">
              <span class="rd-err-num">#${idx + 1}</span>
              <span class="badge badge-failed" style="font-size:9px;padding:1px 6px">
                ${s.http_status || s.error_type || 'ERROR'}
              </span>
              <span class="rd-err-op">${s.operation || '?'}</span>
              <span class="rd-err-ts">${ts}</span>
              <span class="rd-err-elapsed">${s.elapsed_ms ? (s.elapsed_ms / 1000).toFixed(2) + 's' : ''}</span>
            </div>
            <div class="rd-err-sample-body">
              <div class="rd-err-row">
                <span class="rd-err-label">Endpoint</span>
                <code>${s.endpoint || '-'}</code>
              </div>
              ${s.bucket ? `<div class="rd-err-row">
                <span class="rd-err-label">Bucket / Key</span>
                <code>${s.bucket}${s.key ? '/' + s.key : ''}</code>
              </div>` : ''}
              ${s.error_code ? `<div class="rd-err-row">
                <span class="rd-err-label">Error Code</span>
                <code style="color:var(--red)">${s.error_code}</code>
              </div>` : ''}
              ${s.error_message ? `<div class="rd-err-row">
                <span class="rd-err-label">API Response</span>
                <span class="rd-err-msg">${s.error_message}</span>
              </div>` : ''}
              ${s.message && s.message !== s.error_message ? `<div class="rd-err-row">
                <span class="rd-err-label">Exception</span>
                <span class="rd-err-msg">${s.message}</span>
              </div>` : ''}
              ${s.request_id ? `<div class="rd-err-row">
                <span class="rd-err-label">Request ID</span>
                <code class="rd-err-reqid">${s.request_id}</code>
              </div>` : ''}
              ${s.x_amz_request_id ? `<div class="rd-err-row">
                <span class="rd-err-label">x-amz-request-id</span>
                <code class="rd-err-reqid">${s.x_amz_request_id}</code>
              </div>` : ''}
            </div>
          </div>`;
        }).join('')}
      </div>`;
  }

  return `<div class="rd-section">
    <details class="error-collapsible" ${openAttr}>
      <summary class="error-collapsible-header">
        <h3 class="rd-section-title" style="display:inline">
          Errors &amp; Failures
          <span style="font-size:12px;color:var(--red);text-transform:none;letter-spacing:0;margin-left:8px">
            ${fmtNumber(total)} total
          </span>
        </h3>
        <span class="error-toggle-hint">click to expand/collapse</span>
      </summary>
      <div class="error-collapsible-body">
        ${summaryHtml}
        ${detailHtml}
      </div>
    </details>
  </div>`;
}

function collectErrorSamples(report) {
  const samples = [];
  if (report.error_samples?.length) {
    samples.push(...report.error_samples);
  }
  const agents = report.agents || {};
  for (const [host, data] of Object.entries(agents)) {
    if (data.error_samples?.length) {
      for (const s of data.error_samples) {
        samples.push({ ...s, agent_host: host });
      }
    }
  }
  samples.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
  return samples.slice(0, 500);
}

function buildOpsMixChart(report) {
  if (!report || !report.operations) return '';
  const entries = Object.entries(report.operations)
    .filter(([, v]) => v.total > 0);
  if (!entries.length) return '';
  const total = entries.reduce((s, [, v]) => s + v.total, 0);
  if (total === 0) return '';

  const colors = {
    put_object: '#22a7f0',
    get_object: '#36b37e',
    head_object: '#8777d9',
    copy_object: '#ffab00',
    list_objects: '#ff5630',
    delete_object: '#ff8b6a',
    multipart_upload: '#5b6b88',
  };

  return `<div class="rd-section">
    <h3 class="rd-section-title">Operation Mix</h3>
    <div class="rd-mix-bar">
      ${entries.map(([name, data]) => {
        const pct = (data.total / total) * 100;
        if (pct < 1) return '';
        return `<div class="rd-mix-segment" style="flex:${pct};background:${colors[name] || '#5b6b88'}"
          title="${name}: ${pct.toFixed(1)}%">
          ${pct >= 5 ? name.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()).split(' ')[0] : ''}
        </div>`;
      }).join('')}
    </div>
    <div class="rd-mix-legend">
      ${entries.map(([name, data]) => {
        const pct = ((data.total / total) * 100).toFixed(1);
        return `<div class="rd-legend-item">
          <span class="rd-legend-dot" style="background:${colors[name] || '#5b6b88'}"></span>
          ${name.replace(/_/g, ' ')} <span class="text-muted">${pct}%</span>
        </div>`;
      }).join('')}
    </div>
  </div>`;
}

function buildChartsSection(run) {
  const label = run.status === 'running' ? 'Live Metrics' : 'Run Metrics';
  return `<div class="rd-section">
    <h3 class="rd-section-title">${label}
      <span style="float:right;font-size:12px;color:var(--text-muted);text-transform:none;letter-spacing:0">
        Run #${run.id} · Prometheus time-series
      </span>
    </h3>
    <div class="rd-charts-grid">
      <div class="rd-chart-card">
        <div class="rd-chart-title">S3 Throughput (ops/sec)</div>
        <canvas id="chart-ops-rate"></canvas>
      </div>
      <div class="rd-chart-card">
        <div class="rd-chart-title">Latency p95 (ms)</div>
        <canvas id="chart-lat-p95"></canvas>
      </div>
      <div class="rd-chart-card">
        <div class="rd-chart-title">Latency p99 (ms)</div>
        <canvas id="chart-lat-p99"></canvas>
      </div>
      <div class="rd-chart-card">
        <div class="rd-chart-title">Write Throughput (MB/s)</div>
        <canvas id="chart-write-mbps"></canvas>
      </div>
      <div class="rd-chart-card">
        <div class="rd-chart-title">Cumulative Data Written</div>
        <canvas id="chart-bytes-written"></canvas>
      </div>
      <div class="rd-chart-card">
        <div class="rd-chart-title">Failure Rate by Operation (%)</div>
        <canvas id="chart-fail-ratio"></canvas>
      </div>
      <div class="rd-chart-card">
        <div class="rd-chart-title">Cluster CPU %</div>
        <canvas id="chart-cluster-cpu"></canvas>
      </div>
      <div class="rd-chart-card">
        <div class="rd-chart-title">Cluster Memory %</div>
        <canvas id="chart-cluster-mem"></canvas>
      </div>
      <div class="rd-chart-card">
        <div class="rd-chart-title">Cluster Disk %</div>
        <canvas id="chart-cluster-disk"></canvas>
      </div>
      <div class="rd-chart-card">
        <div class="rd-chart-title">Network RX / TX (bytes/s)</div>
        <canvas id="chart-cluster-net"></canvas>
      </div>
    </div>
  </div>`;
}

function darkChartOptions(yLabel) {
  return {
    responsive: true,
    maintainAspectRatio: false,
    animation: { duration: 400 },
    interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: {
        labels: { color: '#8d9bb5', font: { size: 11 }, boxWidth: 12, padding: 10 },
      },
      tooltip: {
        backgroundColor: 'rgba(19,26,43,.95)',
        titleColor: '#e8ecf4',
        bodyColor: '#8d9bb5',
        borderColor: '#1e2d44',
        borderWidth: 1,
        padding: 10,
        cornerRadius: 8,
      },
    },
    scales: {
      x: {
        type: 'time',
        time: { tooltipFormat: 'HH:mm:ss', displayFormats: { minute: 'HH:mm', hour: 'HH:mm' } },
        grid: { color: 'rgba(30,45,68,.5)' },
        ticks: { color: '#4f6080', font: { size: 10 }, maxTicksLimit: 10 },
      },
      y: {
        beginAtZero: true,
        title: { display: !!yLabel, text: yLabel || '', color: '#4f6080' },
        grid: { color: 'rgba(30,45,68,.5)' },
        ticks: { color: '#4f6080', font: { size: 10 } },
      },
    },
  };
}

function promToDatasets(result, colorMap) {
  return result.map(series => {
    const metric = series.metric;
    const label = metric.operation || metric.process || metric.service
      || metric.node || metric.run_id || 'value';
    const baseColor = colorMap?.[label] || OP_COLORS[label] || '#22a7f0';
    return {
      label: label.replace(/_/g, ' '),
      data: series.values.map(([ts, val]) => ({
        x: ts * 1000, y: parseFloat(val),
      })),
      borderColor: baseColor,
      backgroundColor: baseColor + '20',
      ...CHART_DEFAULTS,
    };
  });
}

function buildChart(canvasId, datasets, yLabel) {
  const canvas = document.getElementById(canvasId);
  if (!canvas) return null;
  const existing = Chart.getChart(canvas);
  if (existing) { existing.destroy(); }
  if (!datasets.length) {
    canvas.parentElement.querySelector('.rd-chart-title').insertAdjacentHTML(
      'afterend', '<div class="rd-chart-empty">No data available</div>',
    );
    canvas.style.display = 'none';
    return null;
  }
  const chart = new Chart(canvas, {
    type: 'line',
    data: { datasets },
    options: darkChartOptions(yLabel),
  });
  _activeCharts.push(chart);
  return chart;
}

function fmtBytesAxis(value) {
  if (value >= 1e12) return (value / 1e12).toFixed(1) + ' TB';
  if (value >= 1e9) return (value / 1e9).toFixed(1) + ' GB';
  if (value >= 1e6) return (value / 1e6).toFixed(1) + ' MB';
  if (value >= 1e3) return (value / 1e3).toFixed(1) + ' KB';
  return value + ' B';
}

async function renderCharts(run) {
  const rid = run.id;
  const now = Math.floor(Date.now() / 1000);
  function _asUtc(ts) {
    let s = String(ts).trim();
    if (!s.includes('T')) s = s.replace(' ', 'T');
    if (!s.endsWith('Z') && !s.includes('+')) s += 'Z';
    return new Date(s).getTime();
  }
  let startTs;
  if (run.started_at) {
    startTs = Math.floor(_asUtc(run.started_at) / 1000);
  } else {
    startTs = now - 3600;
  }
  const end = run.status === 'running' ? String(now) : String(
    run.stopped_at ? Math.floor(_asUtc(run.stopped_at) / 1000) + 120 : now,
  );
  const start = String(startTs - 60);
  const duration = parseInt(end) - parseInt(start);
  const step = duration > 7200 ? '60s' : duration > 1800 ? '30s' : '15s';

  const cid = run.cluster_id;
  const queries = {
    opsRate:  `nuload_s3_ops_rate{run_id="${rid}"}`,
    latP95:   `nuload_s3_latency_ms{run_id="${rid}", percentile="p95"}`,
    latP99:   `nuload_s3_latency_ms{run_id="${rid}", percentile="p99"}`,
    writeMbps: `nuload_s3_write_throughput_mbps{run_id="${rid}"}`,
    bytesWritten: `nuload_s3_bytes_written_total{run_id="${rid}"}`,
    failRatio: `nuload_s3_fail_ratio{run_id="${rid}"} * 100`,
    ...(cid ? {
      clusterCpu:  `nuload_cluster_cpu_percent{cluster_id="${cid}"}`,
      clusterMem:  `nuload_cluster_mem_percent{cluster_id="${cid}"}`,
      clusterDisk: `nuload_cluster_disk_percent{cluster_id="${cid}"}`,
      clusterNetRx: `nuload_node_net_rx_bytes_sec{cluster_id="${cid}"}`,
      clusterNetTx: `nuload_node_net_tx_bytes_sec{cluster_id="${cid}"}`,
    } : {}),
  };

  const results = {};
  const fetches = Object.entries(queries).map(async ([key, query]) => {
    try {
      const resp = await api.prometheus.queryRange(query, start, end, step);
      results[key] = resp?.data?.result || [];
    } catch {
      results[key] = [];
    }
  });
  await Promise.all(fetches);

  buildChart('chart-ops-rate', promToDatasets(results.opsRate, OP_COLORS), 'ops/sec');
  buildChart('chart-lat-p95', promToDatasets(results.latP95, OP_COLORS), 'ms');
  buildChart('chart-lat-p99', promToDatasets(results.latP99, OP_COLORS), 'ms');

  const writeDs = promToDatasets(results.writeMbps, { [String(rid)]: '#6366f1' });
  writeDs.forEach(ds => { ds.label = 'Write MB/s'; ds.borderColor = '#6366f1'; ds.backgroundColor = '#6366f120'; });
  buildChart('chart-write-mbps', writeDs, 'MB/s');

  const bytesDs = promToDatasets(results.bytesWritten, { [String(rid)]: '#8b5cf6' });
  bytesDs.forEach(ds => { ds.label = 'Bytes Written'; ds.borderColor = '#8b5cf6'; ds.backgroundColor = '#8b5cf620'; });
  const bytesCanvas = document.getElementById('chart-bytes-written');
  if (bytesCanvas) {
    const existingBytes = Chart.getChart(bytesCanvas);
    if (existingBytes) { existingBytes.destroy(); }
  }
  if (bytesCanvas && bytesDs.length) {
    const chart = new Chart(bytesCanvas, {
      type: 'line',
      data: { datasets: bytesDs },
      options: {
        ...darkChartOptions(''),
        scales: {
          ...darkChartOptions('').scales,
          y: {
            ...darkChartOptions('').scales.y,
            ticks: { color: '#4f6080', font: { size: 10 }, callback: fmtBytesAxis },
          },
        },
      },
    });
    _activeCharts.push(chart);
  } else if (bytesCanvas) {
    bytesCanvas.parentElement.querySelector('.rd-chart-title').insertAdjacentHTML(
      'afterend', '<div class="rd-chart-empty">No data available</div>',
    );
    bytesCanvas.style.display = 'none';
  }

  const failDs = promToDatasets(results.failRatio, OP_COLORS);
  buildChart('chart-fail-ratio', failDs, '%');

  const NODE_COLORS = [
    '#22a7f0', '#36b37e', '#8777d9', '#ffab00',
    '#ff5630', '#6366f1', '#ec4899', '#14b8a6',
    '#f59e0b', '#8b5cf6', '#ef4444', '#06b6d4',
  ];
  function nodeColorMap(series) {
    const map = {};
    const nodes = [...new Set(
      series.map(s => s.metric?.node || 'unknown')
    )];
    nodes.forEach((n, i) => { map[n] = NODE_COLORS[i % NODE_COLORS.length]; });
    return map;
  }

  if (cid) {
    const cpuDs = promToDatasets(results.clusterCpu || [], nodeColorMap(results.clusterCpu || []));
    buildChart('chart-cluster-cpu', cpuDs, '%');

    const memDs = promToDatasets(results.clusterMem || [], nodeColorMap(results.clusterMem || []));
    buildChart('chart-cluster-mem', memDs, '%');

    const diskDs = promToDatasets(results.clusterDisk || [], nodeColorMap(results.clusterDisk || []));
    buildChart('chart-cluster-disk', diskDs, '%');

    const netRx = (results.clusterNetRx || []).map(s => ({
      ...s, metric: { ...s.metric, node: (s.metric?.node || '?') + ' RX' },
    }));
    const netTx = (results.clusterNetTx || []).map(s => ({
      ...s, metric: { ...s.metric, node: (s.metric?.node || '?') + ' TX' },
    }));
    const netAll = [...netRx, ...netTx];
    const netDs = promToDatasets(netAll, nodeColorMap(netAll));
    netDs.forEach(ds => {
      if (ds.label.includes('TX')) {
        ds.borderDash = [5, 3];
      }
    });
    const netCanvas = document.getElementById('chart-cluster-net');
    if (netCanvas) {
      const existingNet = Chart.getChart(netCanvas);
      if (existingNet) existingNet.destroy();
      if (netDs.length) {
        const chart = new Chart(netCanvas, {
          type: 'line',
          data: { datasets: netDs },
          options: {
            ...darkChartOptions(''),
            scales: {
              ...darkChartOptions('').scales,
              y: {
                ...darkChartOptions('').scales.y,
                ticks: {
                  color: '#4f6080', font: { size: 10 },
                  callback: fmtBytesAxis,
                },
              },
            },
          },
        });
        _activeCharts.push(chart);
      } else {
        netCanvas.parentElement.querySelector('.rd-chart-title')
          .insertAdjacentHTML('afterend',
            '<div class="rd-chart-empty">No data available</div>');
        netCanvas.style.display = 'none';
      }
    }
  } else {
    ['chart-cluster-cpu', 'chart-cluster-mem',
     'chart-cluster-disk', 'chart-cluster-net'].forEach(id => {
      const el = document.getElementById(id);
      if (el) {
        el.parentElement.querySelector('.rd-chart-title')
          .insertAdjacentHTML('afterend',
            '<div class="rd-chart-empty">No cluster linked to this run</div>');
        el.style.display = 'none';
      }
    });
  }
}

function destroyCharts() {
  _activeCharts.forEach(c => { try { c.destroy(); } catch {} });
  _activeCharts = [];
}

function wireErrorFilters(container) {
  let activeType = '';
  let activeOp = '';
  const searchInput = container.querySelector('#error-search');
  const samplesList = container.querySelector('#error-samples-list');
  if (!samplesList) return;

  function applyFilters() {
    const term = searchInput ? searchInput.value.toLowerCase() : '';
    samplesList.querySelectorAll('.rd-err-sample').forEach(el => {
      const matchType = !activeType || el.dataset.errType === activeType;
      const matchOp = !activeOp || el.dataset.errOp === activeOp;
      const matchSearch = !term || el.textContent.toLowerCase().includes(term);
      el.style.display = (matchType && matchOp && matchSearch) ? '' : 'none';
    });
  }

  if (searchInput) {
    searchInput.addEventListener('input', applyFilters);
  }

  container.querySelectorAll('[data-error-type]').forEach(btn => {
    btn.addEventListener('click', () => {
      activeType = btn.dataset.errorType;
      container.querySelectorAll('[data-error-type]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      applyFilters();
    });
  });

  container.querySelectorAll('[data-error-op]').forEach(btn => {
    btn.addEventListener('click', () => {
      activeOp = btn.dataset.errorOp;
      container.querySelectorAll('[data-error-op]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      applyFilters();
    });
  });
}

async function fetchRunData(runId) {
  return await api.runs.get(runId);
}

function backgroundRefresh(container, runId) {
  api.runs.refresh(runId)
    .then(async () => {
      if (!container.isConnected) return;
    })
    .catch(() => {});
}

function paintDetail(container, run) {
  destroyCharts();
  const scrollParent = container.closest('.content') || container;
  const scrollTop = scrollParent.scrollTop;

  container.innerHTML = `
    <div class="rd-page">
      ${buildHeader(run)}
      ${buildStatTiles(run)}
      ${buildAgentBreakdown(run)}
      ${buildOpsMixChart(run.last_report)}
      ${buildLatencyBars(run.last_report)}
      ${buildOpsTable(run.last_report)}
      ${buildChartsSection(run)}
      ${buildErrorTable(run.last_report)}
    </div>`;

  scrollParent.scrollTop = scrollTop;

  renderCharts(run).catch(err =>
    console.warn('Chart render failed:', err)
  );

  container.querySelector('#rd-back')?.addEventListener('click', () => {
    window.location.hash = 'runs';
  });
  container.querySelector('#rd-stop')?.addEventListener('click', async () => {
    const btn = container.querySelector('#rd-stop');
    btn.disabled = true;
    btn.textContent = 'Stopping...';
    try {
      await api.runs.stop(run.id);
      toast('Run stopped', 'success');
      const updated = await api.runs.get(run.id);
      paintDetail(container, updated);
    } catch (err) {
      toast(err.message, 'error');
      btn.disabled = false;
      btn.textContent = 'Stop Run';
    }
  });
  container.querySelector('#rd-pause')?.addEventListener('click', async () => {
    const btn = container.querySelector('#rd-pause');
    btn.disabled = true;
    btn.textContent = 'Pausing...';
    try {
      await api.runs.pause(run.id);
      toast('Run paused', 'success');
      const updated = await api.runs.get(run.id);
      paintDetail(container, updated);
    } catch (err) {
      toast(err.message, 'error');
      btn.disabled = false;
      btn.textContent = 'Pause Run';
    }
  });
  container.querySelector('#rd-resume')?.addEventListener('click', async () => {
    const btn = container.querySelector('#rd-resume');
    btn.disabled = true;
    btn.textContent = 'Resuming...';
    try {
      await api.runs.resume(run.id);
      toast('Run resumed', 'success');
      const updated = await api.runs.get(run.id);
      paintDetail(container, updated);
    } catch (err) {
      toast(err.message, 'error');
      btn.disabled = false;
      btn.textContent = 'Resume Run';
    }
  });
  wireErrorFilters(container);

  container.querySelector('#rd-refresh')?.addEventListener('click', async () => {
    const btn = container.querySelector('#rd-refresh');
    btn.disabled = true;
    btn.textContent = 'Refreshing...';
    try {
      if (run.status === 'running') {
        await api.runs.refresh(run.id);
      }
      const updated = await fetchRunData(run.id);
      paintDetail(container, updated);
      toast('Refreshed', 'info');
    } catch (err) { toast(err.message, 'error'); }
    finally { btn.disabled = false; btn.textContent = 'Refresh'; }
  });
}

function incrementalUpdate(container, run) {
  const report = run.last_report;
  if (!report) return;
  const now = new Date().toLocaleTimeString();

  const timeSpan = container.querySelector('.text-xs.text-muted');
  if (timeSpan) timeSpan.textContent = `Updated ${now}`;

  const elapsed = report.elapsed_secs || 0;
  const durSecs = run.duration_secs || 3600;
  const pct = Math.min(100, (elapsed / durSecs) * 100);
  const remaining = Math.max(0, durSecs - elapsed);
  const progressFill = container.querySelector('.rd-progress-fill');
  if (progressFill) progressFill.style.width = `${pct}%`;
  const progressLabel = container.querySelector('.rd-progress-label');
  if (progressLabel && run.status === 'running') {
    progressLabel.textContent = `${pct.toFixed(1)}% — ${fmtDuration(elapsed)} elapsed · ${fmtDuration(remaining)} remaining`;
  }

  const ops = report.operations || {};
  let totalOps = 0, totalPass = 0, totalFail = 0;
  Object.values(ops).forEach(o => {
    totalOps += o.total || 0;
    totalPass += o.pass || 0;
    totalFail += o.fail || 0;
  });
  const opsPerSec = (totalOps / Math.max(elapsed, 1)).toFixed(1);
  const passRate = totalOps > 0 ? ((totalPass / totalOps) * 100).toFixed(1) : '0.0';
  const totalErrors = report.errors ? Object.values(report.errors).reduce((s, v) => s + v, 0) : 0;
  const bytesWritten = report.bytes_written || 0;
  const bytesRead = report.bytes_read || 0;

  const tile = (key) => container.querySelector(`[data-stat="${key}"] .stat-value`);
  const tOps = tile('total-ops');
  if (tOps) tOps.textContent = fmtNumber(totalOps);
  const tThroughput = tile('throughput');
  if (tThroughput) tThroughput.innerHTML = `${opsPerSec} <span style="font-size:14px;color:var(--text-muted)">ops/s</span>`;
  const tPassRate = tile('pass-rate');
  if (tPassRate) {
    tPassRate.textContent = `${passRate}%`;
    tPassRate.style.color = parseFloat(passRate) >= 95 ? 'var(--green)' : 'var(--orange)';
  }
  const tErrors = tile('errors');
  if (tErrors) {
    tErrors.textContent = fmtNumber(totalErrors);
    tErrors.className = `stat-value ${totalErrors > 0 ? 'red' : 'green'}`;
  }
  const tWritten = tile('data-written');
  if (tWritten) tWritten.textContent = fmtBytes(bytesWritten);
  const tRead = tile('data-read');
  if (tRead) tRead.textContent = fmtBytes(bytesRead);
  const tElapsed = tile('elapsed');
  if (tElapsed) tElapsed.textContent = fmtDuration(elapsed);

  const opsTableBody = container.querySelector('.rd-ops-table tbody');
  if (opsTableBody) {
    const entries = Object.entries(ops).filter(([, v]) => v.total > 0);
    opsTableBody.innerHTML = entries.map(([name, data]) => {
      const pr = data.total > 0 ? ((data.pass / data.total) * 100).toFixed(1) : '0.0';
      const lat = data.latency_ms || {};
      const perSec = (data.total / Math.max(elapsed, 1)).toFixed(2);
      return `<tr>
        <td><span class="rd-op-name">${name.replace(/_/g, ' ')}</span></td>
        <td class="text-right">${fmtNumber(data.total)}</td>
        <td class="text-right" style="color:var(--green)">${fmtNumber(data.pass)}</td>
        <td class="text-right" style="color:${data.fail > 0 ? 'var(--red)' : 'var(--text-muted)'}">${fmtNumber(data.fail)}</td>
        <td class="text-right">${pr}%</td>
        <td class="text-right font-mono">${perSec}</td>
        <td class="text-right font-mono">${(lat.min || 0).toFixed(1)}</td>
        <td class="text-right font-mono">${(lat.avg || 0).toFixed(1)}</td>
        <td class="text-right font-mono">${(lat.p50 || 0).toFixed(1)}</td>
        <td class="text-right font-mono" style="color:var(--orange)">${(lat.p95 || 0).toFixed(1)}</td>
        <td class="text-right font-mono" style="color:var(--red)">${(lat.p99 || 0).toFixed(1)}</td>
        <td class="text-right font-mono">${(lat.max || 0).toFixed(1)}</td>
      </tr>`;
    }).join('');
  }

  const agentCards = container.querySelectorAll('.agent-stat-card');
  const agents = run.agent_reports || {};
  const hostEntries = Object.entries(agents);
  agentCards.forEach((card, idx) => {
    if (idx >= hostEntries.length) return;
    const [, data] = hostEntries[idx];
    const cardOps = data.operations || {};
    const cardTotalOps = Object.values(cardOps).reduce((s, o) => s + (o.total || 0), 0);
    const cardTotalPass = Object.values(cardOps).reduce((s, o) => s + (o.pass || 0), 0);
    const cardElapsed = data.elapsed_secs || 1;
    const rows = card.querySelectorAll('.agent-stat-row span:last-child');
    if (rows.length >= 5) {
      rows[0].textContent = `${(cardTotalOps / cardElapsed).toFixed(1)} ops/s`;
      rows[1].textContent = fmtNumber(cardTotalOps);
      rows[2].textContent = `${cardTotalOps > 0 ? ((cardTotalPass / cardTotalOps) * 100).toFixed(1) : '0'}%`;
      const cardErrors = data.errors ? Object.values(data.errors).reduce((s, v) => s + v, 0) : 0;
      rows[3].textContent = fmtNumber(cardErrors);
      rows[4].textContent = fmtDuration(cardElapsed);
    }
  });
}

export function mountRunDetail(root, runId) {
  root.innerHTML = '<div class="empty-state"><h3>Loading run details...</h3></div>';
  if (_autoRefreshTimer) { clearInterval(_autoRefreshTimer); _autoRefreshTimer = null; }
  fetchRunData(runId)
    .then(run => {
      paintDetail(root, run);
      if (run.status === 'running') {
        backgroundRefresh(root, runId);
        _autoRefreshTimer = setInterval(async () => {
          if (!root.isConnected) {
            clearInterval(_autoRefreshTimer);
            _autoRefreshTimer = null;
            return;
          }
          try {
            await api.runs.refresh(runId).catch(() => null);
            const updated = await fetchRunData(runId);
            if (!root.isConnected) return;
            incrementalUpdate(root, updated);
            if (updated.status !== 'running') {
              clearInterval(_autoRefreshTimer);
              _autoRefreshTimer = null;
            }
          } catch {}
        }, AUTO_REFRESH_INTERVAL);
      }
    })
    .catch(err => {
      root.innerHTML = `<div class="empty-state"><h3>Error</h3><p>${err.message}</p></div>`;
    });
}

export function unmountRunDetail() {
  if (_autoRefreshTimer) { clearInterval(_autoRefreshTimer); _autoRefreshTimer = null; }
  destroyCharts();
}
