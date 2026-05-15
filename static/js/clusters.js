import { api, toast, confirmDelete, buildPagination, wirePagination, utcToLocal } from './api.js';
/* global Chart */

let _editingCluster = null;
let _refreshTimer = null;
let _clusterSelected = new Set();
let _clustersPage = 1;
let _healthMap = {};
let _statsCharts = {};
let _probePollTimer = null;
const CLUSTERS_PER_PAGE = 15;

const CHART_COLORS = [
  '#22a7f0', '#34d399', '#fbbf24', '#f87171', '#a78bfa',
  '#f472b6', '#38bdf8', '#4ade80', '#fb923c', '#818cf8',
];

const TIME_RANGES = {
  '1h': 3600, '6h': 21600, '24h': 86400, '7d': 604800, '30d': 2592000,
};

const STATS_CHARTS = [
  {
    row: 'Compute',
    charts: [
      {
        id: 'cs-cpu', label: 'CPU %',
        queries: [{ q: 'nuload_cluster_cpu_percent', tag: 'cpu' }],
        yLabel: '%',
      },
      {
        id: 'cs-load', label: 'Load Average',
        queries: [
          { q: 'nuload_node_load_1m', tag: '1m' },
          { q: 'nuload_node_load_5m', tag: '5m' },
          { q: 'nuload_node_load_15m', tag: '15m' },
        ],
        yLabel: 'load',
      },
      {
        id: 'cs-ctxsw', label: 'Ctx Switches & Interrupts',
        queries: [
          { q: 'nuload_node_context_switches', tag: 'ctx-sw' },
          { q: 'nuload_node_interrupts', tag: 'intr' },
        ],
        yLabel: '/sec',
      },
    ],
  },
  {
    row: 'Memory',
    charts: [
      {
        id: 'cs-mem', label: 'Memory %',
        queries: [{ q: 'nuload_cluster_mem_percent', tag: 'mem' }],
        yLabel: '%',
      },
      {
        id: 'cs-swap', label: 'Swap Used',
        queries: [{ q: 'nuload_node_swap_used_mb', tag: 'swap' }],
        yLabel: 'MB',
      },
      {
        id: 'cs-fd', label: 'File Descriptors',
        queries: [
          { q: 'nuload_node_fd_used', tag: 'used' },
          { q: 'nuload_node_fd_max', tag: 'max' },
        ],
        yLabel: 'count',
      },
    ],
  },
  {
    row: 'Disk Performance',
    charts: [
      {
        id: 'cs-diskrw', label: 'Disk Read / Write',
        queries: [
          { q: 'nuload_node_disk_read_kbps', tag: 'read' },
          { q: 'nuload_node_disk_write_kbps', tag: 'write' },
        ],
        yLabel: 'KB/s',
      },
      {
        id: 'cs-diskiops', label: 'Disk IOPS',
        queries: [
          { q: 'nuload_node_disk_read_iops', tag: 'read' },
          { q: 'nuload_node_disk_write_iops', tag: 'write' },
        ],
        yLabel: 'IOPS',
      },
      {
        id: 'cs-diskawait', label: 'Await & Queue Depth',
        queries: [
          { q: 'nuload_node_disk_await_ms', tag: 'await' },
          { q: 'nuload_node_disk_queue_depth', tag: 'queue' },
        ],
        yLabel: 'ms / depth',
      },
      {
        id: 'cs-diskutil', label: 'Disk Util %',
        queries: [
          { q: 'nuload_node_disk_util_percent', tag: 'util' },
        ],
        yLabel: '%',
      },
    ],
  },
  {
    row: 'Network Bandwidth',
    charts: [
      {
        id: 'cs-netbytes', label: 'RX / TX Bytes/sec',
        queries: [
          { q: 'nuload_node_net_rx_bytes_sec', tag: 'RX' },
          { q: 'nuload_node_net_tx_bytes_sec', tag: 'TX' },
        ],
        yLabel: 'B/s',
      },
      {
        id: 'cs-netpps', label: 'RX / TX Packets/sec',
        queries: [
          { q: 'nuload_node_net_rx_pps', tag: 'RX' },
          { q: 'nuload_node_net_tx_pps', tag: 'TX' },
        ],
        yLabel: 'pps',
      },
    ],
  },
  {
    row: 'Network Health',
    charts: [
      {
        id: 'cs-tcp', label: 'TCP Connections',
        queries: [
          { q: 'nuload_node_tcp_established', tag: 'estab' },
          { q: 'nuload_node_tcp_time_wait', tag: 'tw' },
        ],
        yLabel: 'count',
      },
      {
        id: 'cs-tcpretrans', label: 'TCP Retransmits',
        queries: [
          { q: 'nuload_node_tcp_retransmits', tag: 'retrans' },
        ],
        yLabel: 'count',
      },
      {
        id: 'cs-neterr', label: 'Errors & Drops',
        queries: [
          { q: 'nuload_node_net_errors', tag: 'errors' },
          { q: 'nuload_node_net_drops', tag: 'drops' },
        ],
        yLabel: 'count',
      },
    ],
  },
  {
    row: 'Capacity',
    charts: [
      {
        id: 'cs-disk', label: 'Disk Usage %',
        queries: [
          { q: 'nuload_cluster_disk_percent', tag: 'disk' },
        ],
        yLabel: '%',
      },
      {
        id: 'cs-inode', label: 'Inode Usage %',
        queries: [
          { q: 'nuload_node_inode_used_percent', tag: 'inode' },
        ],
        yLabel: '%',
      },
      {
        id: 'cs-oomfatal', label: 'OOMs & FATALs',
        queries: [
          { q: 'nuload_cluster_oom_kills', tag: 'OOM' },
          { q: 'nuload_cluster_fatal_count', tag: 'FATAL' },
        ],
        yLabel: 'count',
      },
    ],
  },
];

function _fmtPct(val) {
  if (val === undefined || val === null || val < 0) return '—';
  return val.toFixed(1) + '%';
}

function _fmtTimeAgo(iso) {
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

/* ------------------------------------------------------------------ */
/*  List view                                                          */
/* ------------------------------------------------------------------ */

function updateClusterSelectionUI(container) {
  const info = container.querySelector('.list-select-info');
  const bulk = container.querySelector('.list-bulk-actions');
  const count = _clusterSelected.size;
  if (info) {
    info.textContent = `${count} selected`;
    info.classList.toggle('visible', count > 0);
  }
  if (bulk) bulk.classList.toggle('visible', count > 0);
  container.querySelectorAll('.list-table tbody tr').forEach(row => {
    const id = +row.dataset.clusterId;
    if (!id) return;
    row.classList.toggle('row-selected', _clusterSelected.has(id));
    const cb = row.querySelector('.col-check input');
    if (cb) cb.checked = _clusterSelected.has(id);
  });
  const selectAll = container.querySelector('#clusters-select-all');
  if (selectAll) {
    const total = container.querySelectorAll(
      '.list-table tbody tr[data-cluster-id]',
    ).length;
    selectAll.checked = count > 0 && count === total;
    selectAll.indeterminate = count > 0 && count < total;
  }
}

function renderList(container) {
  _clusterSelected.clear();
  container.innerHTML = `
    <div class="list-page">
      <div class="list-toolbar">
        <div class="list-toolbar-left">
          <input type="text" class="list-search" id="cluster-search"
            placeholder="Search clusters by name, endpoint, or IP...">
          <span class="list-select-info"></span>
          <div class="list-bulk-actions">
            <div class="list-divider"></div>
            <button class="btn btn-xs btn-danger"
              id="clusters-bulk-delete">Delete</button>
          </div>
        </div>
        <div class="list-toolbar-right">
          <button class="btn btn-xs btn-success"
            id="new-cluster-btn">+ New Cluster</button>
        </div>
      </div>
      <div class="list-table-wrap">
        <table class="list-table" id="clusters-table">
          <thead>
            <tr>
              <th class="col-check">
                <input type="checkbox" id="clusters-select-all">
              </th>
              <th>Name</th>
              <th>Endpoints</th>
              <th>SSL</th>
              <th>Cluster IPs</th>
              <th>Health</th>
              <th class="col-actions">Actions</th>
            </tr>
          </thead>
          <tbody id="clusters-tbody">
            <tr><td colspan="7" class="list-empty">
              <h3>Loading clusters...</h3></td></tr>
          </tbody>
        </table>
      </div>
      <div id="clusters-pagination"></div>
    </div>`;

  _clustersPage = 1;
  loadList(container);

  const search = container.querySelector('#cluster-search');
  if (search) {
    search.addEventListener('input', () => {
      const term = search.value.toLowerCase();
      container.querySelectorAll('#clusters-tbody tr').forEach(row => {
        if (!row.dataset.clusterId) return;
        row.style.display =
          row.textContent.toLowerCase().includes(term) ? '' : 'none';
      });
    });
  }

  const selectAll = container.querySelector('#clusters-select-all');
  if (selectAll) {
    selectAll.addEventListener('change', () => {
      _clusterSelected.clear();
      if (selectAll.checked) {
        container.querySelectorAll('#clusters-tbody tr[data-cluster-id]')
          .forEach(row => {
            if (row.style.display !== 'none') {
              _clusterSelected.add(+row.dataset.clusterId);
            }
          });
      }
      updateClusterSelectionUI(container);
    });
  }

  container.querySelector('#clusters-bulk-delete')
    ?.addEventListener('click', async () => {
      if (!_clusterSelected.size) return;
      const confirmed = await confirmDelete(
        `${_clusterSelected.size} cluster(s)`,
      );
      if (!confirmed) return;
      for (const id of _clusterSelected) {
        try { await api.clusters.delete(id); } catch (_) {}
      }
      _clusterSelected.clear();
      toast('Clusters deleted', 'success');
      loadList(container);
    });

  container.querySelector('#new-cluster-btn')
    ?.addEventListener('click', () => showEditor(container));
}

function _renderHealthCell(clusterId) {
  const data = _healthMap[String(clusterId)];
  if (!data) {
    return '<span class="cell-muted">No data</span>';
  }
  const status = data.status || '';
  const nodes = data.nodes || [];
  const ago = _fmtTimeAgo(data.cached_at || data.checked_at);
  const agoHtml = ago
    ? `<div class="cell-muted" style="font-size:10px">${ago}</div>` : '';

  if (status === 'offline' || (!nodes.length
      && (data.discovery?.errors?.length || 0) > 0)) {
    const errMsg = (data.discovery?.errors?.[0] || 'Unreachable')
      .substring(0, 60);
    return '<span class="cl-dot cl-dot--red"></span>'
      + `<span style="color:var(--red)">Offline</span>`
      + `<div class="cell-muted" style="font-size:10px">`
      + `${errMsg}${ago ? ' · ' + ago : ''}</div>`;
  }

  if (!nodes.length) {
    return '<span class="cell-muted">No data</span>';
  }

  const allUnreachable = nodes.every(n => !n.reachable);
  if (allUnreachable) {
    return '<span class="cl-dot cl-dot--red"></span>'
      + `<span style="color:var(--red)">Offline</span>`
      + ` <span class="cell-muted">${nodes.length} node${nodes.length !== 1 ? 's' : ''} unreachable</span>`
      + agoHtml;
  }

  let totalFatals = 0, totalOom = 0;
  nodes.forEach(n => {
    totalFatals += (n.fatals || {}).fatal_logs || 0;
    totalOom += (n.crashes || {}).oom_kills || 0;
  });
  const hasIssue = totalFatals > 0 || totalOom > 0;
  const dot = hasIssue
    ? '<span class="cl-dot cl-dot--red"></span>'
    : '<span class="cl-dot cl-dot--green"></span>';
  const label = hasIssue
    ? `<span style="color:var(--red)">${totalFatals}F ${totalOom}O</span>`
    : '<span style="color:var(--green)">Healthy</span>';
  return `${dot}${nodes.length} node${nodes.length !== 1 ? 's' : ''} · ${label}`
    + agoHtml;
}

function _renderNodeSubRow(clusterId) {
  const data = _healthMap[String(clusterId)];
  if (!data || !data.nodes || !data.nodes.length) return '';
  const nodes = data.nodes;
  const rows = nodes.map(n => {
    const res = n.resources || {};
    const fatals = n.fatals || {};
    const crashes = n.crashes || {};
    const fatalCount = fatals.fatal_logs || 0;
    const oomCount = crashes.oom_kills || 0;
    const hasIssue = fatalCount > 0 || oomCount > 0;
    return `<tr class="${hasIssue ? 'cl-sub-danger' : ''}">
      <td class="font-mono">${n.ip || '—'}</td>
      <td class="text-right">${_fmtPct(res.cpu_percent)}</td>
      <td class="text-right">${_fmtPct(res.mem_percent)}</td>
      <td class="text-right">${_fmtPct(res.disk_used_percent)}</td>
      <td class="text-right">${fatalCount}</td>
      <td class="text-right">${oomCount}</td>
    </tr>`;
  }).join('');

  return `<tr class="cl-expand-row" data-expand-for="${clusterId}"
    style="display:none">
    <td colspan="7" style="padding:0 14px 10px 40px">
      <table class="data-table cl-sub-table">
        <thead><tr>
          <th>Node IP</th>
          <th class="text-right">CPU</th>
          <th class="text-right">MEM</th>
          <th class="text-right">Disk</th>
          <th class="text-right">FATALs</th>
          <th class="text-right">OOMs</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </td>
  </tr>`;
}

async function loadList(container) {
  const tbody = container.querySelector('#clusters-tbody');
  try {
    const [data, healthData] = await Promise.all([
      api.clusters.list(_clustersPage, CLUSTERS_PER_PAGE),
      api.clusters.healthAll().catch(() => ({})),
    ]);
    _healthMap = healthData || {};
    const clusters = data.items || data;
    if (!clusters.length) {
      tbody.innerHTML = `<tr><td colspan="7" class="list-empty">
        <h3>No clusters yet</h3>
        <p>Create a cluster to define your Nutanix Objects
          endpoints and credentials.</p>
      </td></tr>`;
      return;
    }

    tbody.innerHTML = clusters.map(c => {
      const cfg = c.config || {};
      const epCount = cfg.endpoints?.length || 0;
      const epPreview = cfg.endpoints?.slice(0, 2).join(', ')
        || 'No endpoints';
      const ipCount = cfg.cluster_ips?.length || 0;
      const ipPreview = cfg.cluster_ips?.slice(0, 2).join(', ') || '—';
      const ssl = cfg.use_ssl !== false ? 'Yes' : 'No';

      const checked = _clusterSelected.has(c.id) ? 'checked' : '';
      const selectedCls = _clusterSelected.has(c.id)
        ? ' row-selected' : '';

      const hasNodes = _healthMap[String(c.id)]?.nodes?.length > 0;
      const expandIcon = hasNodes
        ? `<svg class="cl-chevron" viewBox="0 0 16 16" width="12"
            height="12" data-toggle="${c.id}"
            style="cursor:pointer;transition:transform .2s;margin-right:4px;flex-shrink:0">
            <path d="M6 4l4 4-4 4" fill="none" stroke="currentColor"
              stroke-width="2" stroke-linecap="round"
              stroke-linejoin="round"/></svg>`
        : '';

      return `<tr data-cluster-id="${c.id}" class="${selectedCls}">
        <td class="col-check" onclick="event.stopPropagation()">
          <input type="checkbox" data-check="${c.id}" ${checked}>
        </td>
        <td>
          <div class="cell-primary">${c.name}</div>
          <div class="cell-muted">${c.description || ''}</div>
        </td>
        <td>
          <span class="cell-mono" style="font-size:11px">
            ${epPreview}${epCount > 2 ? ` +${epCount - 2}` : ''}
          </span>
        </td>
        <td class="cell-secondary">${ssl}</td>
        <td>
          <span class="cell-mono" style="font-size:11px">
            ${ipPreview}${ipCount > 2 ? ` +${ipCount - 2}` : ''}
          </span>
        </td>
        <td onclick="event.stopPropagation()" style="font-size:12px">
          <div style="display:flex;align-items:center">
            ${expandIcon}
            <div>${_renderHealthCell(c.id)}</div>
          </div>
        </td>
        <td class="col-actions" onclick="event.stopPropagation()">
          <div class="row-actions">
            <button class="btn btn-xs btn-primary"
              data-edit="${c.id}">Edit</button>
            <button class="btn btn-xs btn-ghost"
              data-dup="${c.id}">Dup</button>
            <button class="btn btn-xs btn-danger"
              data-del="${c.id}"
              data-del-name="${c.name}">Del</button>
          </div>
        </td>
      </tr>${_renderNodeSubRow(c.id)}`;
    }).join('');

    wireClusterTableEvents(container, clusters);
    updateClusterSelectionUI(container);
    wireExpandToggles(container);

    const pgWrap = container.querySelector('#clusters-pagination');
    if (pgWrap && data.pages) {
      pgWrap.innerHTML = buildPagination(data, () => {});
      wirePagination(pgWrap, (p) => {
        _clustersPage = p;
        _clusterSelected.clear();
        loadList(container);
      });
    }
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="7" class="list-empty">
      <p>${err.message}</p></td></tr>`;
  }
}

function wireExpandToggles(container) {
  container.querySelectorAll('[data-toggle]').forEach(icon => {
    icon.addEventListener('click', (e) => {
      e.stopPropagation();
      const cid = icon.dataset.toggle;
      const subRow = container.querySelector(
        `[data-expand-for="${cid}"]`
      );
      if (!subRow) return;
      const open = subRow.style.display !== 'none';
      subRow.style.display = open ? 'none' : '';
      icon.style.transform = open ? '' : 'rotate(90deg)';
    });
  });
}

function wireClusterTableEvents(container, clusters) {
  container.querySelectorAll('#clusters-tbody [data-check]').forEach(cb => {
    cb.addEventListener('change', () => {
      const id = +cb.dataset.check;
      if (cb.checked) _clusterSelected.add(id);
      else _clusterSelected.delete(id);
      updateClusterSelectionUI(container);
    });
  });

  container.querySelectorAll('#clusters-tbody tr[data-cluster-id]')
    .forEach(row => {
      row.addEventListener('click', () => {
        window.location.hash = `cluster/${row.dataset.clusterId}`;
      });
    });

  container.querySelectorAll('#clusters-tbody [data-edit]').forEach(btn =>
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const cluster = clusters.find(c => c.id === +btn.dataset.edit);
      if (cluster) showEditor(container, cluster);
    }),
  );
  container.querySelectorAll('#clusters-tbody [data-dup]').forEach(btn =>
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const cluster = clusters.find(c => c.id === +btn.dataset.dup);
      if (cluster) {
        const dup = {
          ...cluster, id: null, name: `${cluster.name} (copy)`,
        };
        showEditor(container, dup);
      }
    }),
  );
  container.querySelectorAll('#clusters-tbody [data-del]').forEach(btn =>
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (await confirmDelete(btn.dataset.delName)) {
        try {
          await api.clusters.delete(+btn.dataset.del);
          toast('Cluster deleted', 'success');
          loadList(container);
        } catch (err) { toast(err.message, 'error'); }
      }
    }),
  );
}

/* ------------------------------------------------------------------ */
/*  Editor (create / edit)                                             */
/* ------------------------------------------------------------------ */

function showEditor(container, cluster = null) {
  _editingCluster = cluster;
  const isNew = !cluster || !cluster.id;
  const cfg = cluster?.config || {};

  container.innerHTML = `
    <div class="rd-page">
      <div class="rd-header">
        <div class="rd-header-top">
          <button class="btn btn-ghost btn-sm" id="cluster-back">
            <svg viewBox="0 0 20 20" width="16" height="16"><path d="M12 4l-6 6 6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
            Back to Clusters
          </button>
        </div>
        <div class="rd-title-row">
          <h2 class="rd-title">${isNew ? 'New Cluster' : `Edit: ${cluster.name}`}</h2>
        </div>
      </div>

      <form id="cluster-form">
        <div class="rd-section">
          <h3 class="rd-section-title">General</h3>
          <div class="form-grid">
            <div class="field">
              <label>Cluster Name *</label>
              <input name="name" required value="${cluster?.name || ''}"
                     placeholder="e.g. Production Objects">
            </div>
            <div class="field">
              <label>Description</label>
              <input name="description" value="${cluster?.description || ''}"
                     placeholder="Optional description">
            </div>
          </div>
        </div>

        <div class="rd-section">
          <h3 class="rd-section-title">S3 Connection</h3>
          <div class="form-grid">
            <div class="field">
              <label>Endpoint URLs (comma-separated)</label>
              <input name="endpoints" placeholder="https://10.0.0.1:443"
                     value="${(cfg.endpoints || []).join(', ')}">
            </div>
            <div class="field">
              <label>Access Key</label>
              <input name="access_key" value="${cfg.access_key || ''}"
                     placeholder="S3 access key ID">
            </div>
            <div class="field">
              <label>Secret Key</label>
              <input type="password" name="secret_key"
                     value="${cfg.secret_key || ''}"
                     placeholder="S3 secret access key">
            </div>
            <div class="field">
              <label>Use SSL</label>
              <select name="use_ssl">
                <option value="true" ${cfg.use_ssl !== false ? 'selected' : ''}>Yes</option>
                <option value="false" ${cfg.use_ssl === false ? 'selected' : ''}>No</option>
              </select>
            </div>
          </div>
        </div>

        <div class="rd-section">
          <h3 class="rd-section-title">Nutanix Infrastructure</h3>
          <div class="form-grid">
            <div class="field">
              <label>PC/PE IPs (comma-separated)</label>
              <input name="cluster_ips"
                     placeholder="10.0.1.1, 10.0.1.2"
                     value="${(cfg.cluster_ips || []).join(', ')}">
            </div>
            <div class="field">
              <label>PC Username</label>
              <input name="pc_user" value="${cfg.pc_user || 'admin'}"
                     placeholder="admin">
            </div>
            <div class="field">
              <label>PC Password</label>
              <input type="password" name="pc_password"
                     value="${cfg.pc_password || ''}"
                     placeholder="Prism Central password">
            </div>
            <div class="field">
              <label>SSH Username</label>
              <input name="ssh_user" value="${cfg.ssh_user || 'nutanix'}"
                     placeholder="nutanix">
            </div>
            <div class="field">
              <label>SSH Password</label>
              <input type="password" name="ssh_password"
                     value="${cfg.ssh_password || ''}"
                     placeholder="SSH password for MSP worker VMs">
            </div>
          </div>
        </div>

        <div class="flex gap-8" style="margin-top:16px">
          <button type="button" class="btn btn-ghost" id="cluster-cancel">Cancel</button>
          <button type="submit" class="btn btn-success">
            ${isNew ? 'Create Cluster' : 'Save Changes'}
          </button>
        </div>
      </form>
    </div>`;

  const goBack = () => renderList(container);
  container.querySelector('#cluster-back').addEventListener('click', goBack);
  container.querySelector('#cluster-cancel').addEventListener('click', goBack);

  container.querySelector('#cluster-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const csv = (v) => (v || '').split(',').map(s => s.trim()).filter(Boolean);
    const body = {
      name: fd.get('name'),
      description: fd.get('description') || '',
      config: {
        endpoints: csv(fd.get('endpoints')),
        access_key: fd.get('access_key') || '',
        secret_key: fd.get('secret_key') || '',
        use_ssl: fd.get('use_ssl') === 'true',
        cluster_ips: csv(fd.get('cluster_ips')),
        pc_user: fd.get('pc_user') || 'admin',
        pc_password: fd.get('pc_password') || '',
        ssh_user: fd.get('ssh_user') || 'nutanix',
        ssh_password: fd.get('ssh_password') || '',
      },
    };

    try {
      if (isNew) {
        await api.clusters.create(body);
        toast('Cluster created', 'success');
      } else {
        await api.clusters.update(cluster.id, body);
        toast('Cluster updated', 'success');
      }
      renderList(container);
    } catch (err) {
      toast(err.message, 'error');
    }
  });
}

/* ------------------------------------------------------------------ */
/*  Detail view                                                        */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/*  Health rendering helpers                                           */
/* ------------------------------------------------------------------ */

function _statusDot(ok) {
  const color = ok ? 'var(--green, #22c55e)' : 'var(--red, #ef4444)';
  return `<span style="display:inline-block;width:8px;height:8px;
    border-radius:50%;background:${color};margin-right:6px"></span>`;
}

function _pctBar(pct) {
  if (pct < 0) return '<span class="cell-muted">N/A</span>';
  const color = pct > 90 ? 'var(--red, #ef4444)'
    : pct > 70 ? 'var(--yellow, #eab308)' : 'var(--green, #22c55e)';
  return `<div style="display:flex;align-items:center;gap:6px">
    <div style="width:60px;height:6px;border-radius:3px;
      background:var(--border, #333)">
      <div style="width:${Math.min(pct, 100)}%;height:100%;
        border-radius:3px;background:${color}"></div>
    </div>
    <span style="font-size:11px">${pct}%</span>
  </div>`;
}

function renderDiscoverySection(disc) {
  if (!disc) return '<p class="text-muted text-sm">No discovery data.</p>';
  const pcStatus = disc.pc_ip
    ? `${_statusDot(true)}PC detected: <span class="font-mono">${disc.pc_ip}</span>`
    : `${_statusDot(false)}No PC detected`;

  const osCount = (disc.objectstores || []).length;
  const matched = disc.matched_objectstore;
  const osInfo = osCount
    ? `${_statusDot(true)}${osCount} objectstore(s) found`
      + (matched ? ` &mdash; matched: <strong>${matched.name}</strong> (${matched.state || 'unknown'})` : '')
    : `${_statusDot(false)}No objectstores found`;

  const workers = disc.msp_worker_ips || [];
  const wkInfo = workers.length
    ? `${_statusDot(true)}${workers.length} MSP worker(s): <span class="font-mono">${workers.join(', ')}</span>`
    : `${_statusDot(false)}No MSP workers discovered`;

  const peIps = disc.pe_ips || [];
  const peInfo = peIps.length
    ? `<div style="margin-top:4px">${_statusDot(true)}PE fallback IPs: <span class="font-mono">${peIps.join(', ')}</span></div>`
    : '';

  const errors = disc.errors || [];
  const errHtml = errors.length
    ? `<div style="margin-top:8px;padding:8px 12px;border-radius:var(--radius, 6px);
        background:var(--red-bg, rgba(239,68,68,0.1));font-size:12px;color:var(--red, #ef4444)">
        ${errors.map(e => `<div>${e}</div>`).join('')}
      </div>`
    : '';

  return `
    <div style="display:flex;flex-direction:column;gap:6px;font-size:13px">
      <div>${pcStatus}</div>
      <div>${osInfo}</div>
      <div>${wkInfo}</div>
      ${peInfo}
    </div>${errHtml}`;
}

function renderNodesTable(nodes) {
  if (!nodes || !nodes.length) {
    return '<p class="text-muted text-sm">No nodes to display.</p>';
  }
  const rows = nodes.map(n => {
    const fatals = n.fatals || {};
    const crashes = n.crashes || {};
    const res = n.resources || {};
    const fatalCount = fatals.fatal_logs ?? -1;
    const crashCount = fatals.crash_signals ?? -1;
    const oomCount = crashes.oom_kills ?? -1;
    const svcCount = crashes.services_running ?? -1;

    const fatalCls = fatalCount > 0
      ? 'style="color:var(--red, #ef4444);font-weight:600"' : '';
    const crashCls = crashCount > 0
      ? 'style="color:var(--red, #ef4444);font-weight:600"' : '';
    const oomCls = oomCount > 0
      ? 'style="color:var(--yellow, #eab308);font-weight:600"' : '';

    return `<tr>
      <td class="font-mono" style="font-size:11px">
        ${_statusDot(n.reachable !== false)}${n.ip}
      </td>
      <td ${fatalCls}>${fatalCount >= 0 ? fatalCount : 'err'}</td>
      <td ${crashCls}>${crashCount >= 0 ? crashCount : 'err'}</td>
      <td ${oomCls}>${oomCount >= 0 ? oomCount : 'err'}</td>
      <td>${svcCount >= 0 ? svcCount : 'err'}</td>
      <td>${_pctBar(res.cpu_percent ?? -1)}</td>
      <td>${_pctBar(res.mem_percent ?? -1)}</td>
      <td>${_pctBar(res.disk_used_percent ?? -1)}</td>
    </tr>`;
  }).join('');

  return `<div class="rd-table-wrap">
    <table class="data-table"><thead><tr>
      <th>Node IP</th><th>FATALs</th><th>Crashes</th>
      <th>OOMs</th><th>Services</th>
      <th>CPU</th><th>Memory</th><th>Disk</th>
    </tr></thead><tbody>${rows}</tbody></table>
  </div>`;
}

function renderFatalSnippets(nodes) {
  const snippets = (nodes || [])
    .filter(n => n.fatals?.fatal_snippets)
    .map(n => `--- ${n.ip} ---\n${n.fatals.fatal_snippets}`);
  if (!snippets.length) {
    return '<p class="text-muted text-sm">No FATAL log entries found.</p>';
  }
  return `<pre style="max-height:300px;overflow:auto;padding:12px;
    border-radius:var(--radius, 6px);background:var(--bg-card, #1a1a2e);
    font-size:11px;line-height:1.5;white-space:pre-wrap;
    border:1px solid var(--border, #333)">${snippets.join('\n\n')}</pre>`;
}


/* ------------------------------------------------------------------ */
/*  Detail view                                                        */
/* ------------------------------------------------------------------ */

function _statsDarkOpts(yLabel) {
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

function _upsertStatsChart(chartId, datasets, yLabel) {
  const canvas = document.getElementById(chartId);
  if (!canvas) return;

  const emptyEl = canvas.parentElement.querySelector('.cs-chart-empty');
  if (emptyEl) emptyEl.remove();
  canvas.style.display = '';

  if (!datasets.length) {
    if (!canvas.parentElement.querySelector('.cs-chart-empty')) {
      canvas.parentElement.insertAdjacentHTML('beforeend',
        '<div class="cs-chart-empty">No data yet</div>');
    }
    canvas.style.display = 'none';
    if (_statsCharts[chartId]) {
      _statsCharts[chartId].destroy();
      delete _statsCharts[chartId];
    }
    return;
  }

  if (_statsCharts[chartId]) {
    _statsCharts[chartId].data.datasets = datasets;
    _statsCharts[chartId].update('none');
    return;
  }

  _statsCharts[chartId] = new Chart(canvas, {
    type: 'line', data: { datasets },
    options: _statsDarkOpts(yLabel),
  });
}

function _buildStatsTabHTML(nodes) {
  const nodeOpts = (nodes || [])
    .map(n => `<option value="${n.ip}">${n.ip}</option>`)
    .join('');

  const rangeOpts = Object.keys(TIME_RANGES)
    .map(k => `<option value="${k}"${k === '1h' ? ' selected' : ''}>${k}</option>`)
    .join('');

  let html = `
    <div class="cs-controls">
      <label>Node</label>
      <select id="cs-node-select">
        <option value="all">All Nodes</option>
        ${nodeOpts}
      </select>
      <label>Range</label>
      <select id="cs-range-select">${rangeOpts}</select>
      <button class="btn btn-xs btn-primary" id="cs-refresh-btn">Refresh</button>
    </div>`;

  for (const group of STATS_CHARTS) {
    html += `<div class="cs-row-title">${group.row}</div><div class="cs-chart-grid">`;
    for (const chart of group.charts) {
      html += `<div class="cs-chart-card">
        <div class="cs-chart-label">${chart.label}</div>
        <canvas id="${chart.id}"></canvas>
      </div>`;
    }
    html += '</div>';
  }
  return html;
}

async function _loadAllStatsCharts(clusterId) {
  const nodeSelect = document.getElementById('cs-node-select');
  const rangeSelect = document.getElementById('cs-range-select');
  if (!nodeSelect || !rangeSelect) return;

  const nodeVal = nodeSelect.value;
  const nodeFilter = nodeVal === 'all' ? '.+' : nodeVal;
  const rangeSecs = TIME_RANGES[rangeSelect.value] || 3600;
  const now = Math.floor(Date.now() / 1000);
  const start = String(now - rangeSecs);
  const end = String(now);
  const step = rangeSecs <= 3600 ? '15s'
    : rangeSecs <= 86400 ? '60s' : '300s';

  for (const group of STATS_CHARTS) {
    for (const chart of group.charts) {
      const datasets = [];
      let colorIdx = 0;
      for (const series of chart.queries) {
        const promql = `${series.q}{cluster_id="${clusterId}", node=~"${nodeFilter}"}`;
        try {
          const resp = await api.prometheus.queryRange(
            promql, start, end, step);
          const results = resp?.data?.result || [];
          for (const r of results) {
            const nodeLabel = r.metric.node || '';
            const color = CHART_COLORS[colorIdx % CHART_COLORS.length];
            colorIdx++;
            datasets.push({
              label: `${nodeLabel} ${series.tag}`,
              data: r.values.map(([ts, val]) => ({
                x: ts * 1000, y: parseFloat(val),
              })),
              borderColor: color,
              backgroundColor: color + '18',
              borderWidth: 2, pointRadius: 0,
              tension: 0.3, fill: true,
            });
          }
        } catch (_err) {
          /* query failed for this metric -- skip */
        }
      }
      _upsertStatsChart(chart.id, datasets, chart.yLabel);
    }
  }
}

async function renderDetail(container, clusterId) {
  container.innerHTML = '<div class="empty-state"><h3>Loading...</h3></div>';
  _destroyStatsCharts();
  let cluster;
  try {
    cluster = await api.clusters.get(clusterId);
  } catch (err) {
    container.innerHTML = `<div class="empty-state"><h3>Cluster not found</h3><p>${err.message}</p></div>`;
    return;
  }

  const cfg = cluster.config || {};
  const endpoints = cfg.endpoints || [];
  const clusterIps = cfg.cluster_ips || [];
  const hasInfra = clusterIps.length > 0;

  let linkedProfiles = [];
  let linkedWorkflows = [];
  let healthNodes = [];
  try {
    const [profData, wfData] = await Promise.all([
      api.profiles.list(1, 100),
      api.workflows.list(1, 100),
    ]);
    const profiles = profData.items || profData;
    const workflows = wfData.items || wfData;
    linkedProfiles = profiles.filter(p => p.cluster_id === clusterId);
    linkedWorkflows = workflows.filter(w => w.cluster_id === clusterId);
  } catch (_) {}

  try {
    const cached = await api.clusters.healthCached(clusterId);
    if (cached && cached.nodes) healthNodes = cached.nodes;
  } catch (_) {}

  container.innerHTML = `
    <div class="rd-page">
      <div class="rd-header">
        <div class="rd-header-top">
          <button class="btn btn-ghost btn-sm" id="cluster-detail-back">
            <svg viewBox="0 0 20 20" width="16" height="16"><path d="M12 4l-6 6 6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
            All Clusters
          </button>
          <div class="rd-actions">
            <button class="btn btn-xs btn-primary" id="cluster-detail-edit">Edit</button>
            <button class="btn btn-xs btn-danger" id="cluster-detail-delete">Delete</button>
          </div>
        </div>
        <div class="rd-title-row">
          <div>
            <h2 class="rd-title">${cluster.name}</h2>
            <div class="rd-subtitle">${cluster.description || 'No description'}
              &nbsp;&middot;&nbsp; Created: ${cluster.created_at || '\u2014'}
              &nbsp;&middot;&nbsp; Updated: ${cluster.updated_at || '\u2014'}
            </div>
          </div>
        </div>
      </div>

      <div class="cd-tab-bar">
        <button class="cd-tab active" data-tab="overview">Overview</button>
        <button class="cd-tab" data-tab="stats">Cluster Stats</button>
      </div>

      <div class="cd-tab-pane active" id="pane-overview">
        <div class="rd-section">
          <h3 class="rd-section-title">S3 Connection</h3>
          <div class="form-grid" style="gap:8px 24px">
            <div><span class="text-muted">Endpoints:</span> <span class="font-mono">${endpoints.join(', ') || 'none'}</span></div>
            <div><span class="text-muted">Access Key:</span> <span class="font-mono">${cfg.access_key ? cfg.access_key.slice(0, 8) + '...' : 'not set'}</span></div>
            <div><span class="text-muted">Secret Key:</span> ${cfg.secret_key ? '********' : 'not set'}</div>
            <div><span class="text-muted">SSL:</span> ${cfg.use_ssl !== false ? 'Yes' : 'No'}</div>
          </div>
        </div>

        <div class="rd-section">
          <h3 class="rd-section-title">Nutanix Infrastructure</h3>
          <div class="form-grid" style="gap:8px 24px">
            <div><span class="text-muted">PC/PE IPs:</span> <span class="font-mono">${clusterIps.join(', ') || 'none'}</span></div>
            <div><span class="text-muted">PC User:</span> ${cfg.pc_user || 'admin'}</div>
            <div><span class="text-muted">PC Password:</span> ${cfg.pc_password ? '********' : 'not set'}</div>
            <div><span class="text-muted">SSH User:</span> ${cfg.ssh_user || 'nutanix'}</div>
            <div><span class="text-muted">SSH Password:</span> ${cfg.ssh_password ? '********' : 'not set'}</div>
          </div>
        </div>

        ${hasInfra ? `
        <div class="rd-section" id="health-section">
          <h3 class="rd-section-title" style="display:flex;align-items:center;justify-content:space-between">
            <span>Cluster Health</span>
            <div style="display:flex;gap:6px;align-items:center">
              <span id="health-status-text" style="font-size:11px;color:var(--text-muted);
                text-transform:none;letter-spacing:0;font-weight:400"></span>
              <button class="btn btn-xs btn-primary" id="btn-discover">Discover</button>
              <button class="btn btn-xs btn-success" id="btn-probe">Probe Now</button>
            </div>
          </h3>

          <div id="health-discovery" style="margin-bottom:16px">
            <h4 style="font-size:12px;text-transform:uppercase;letter-spacing:0.5px;
              color:var(--text-muted);margin-bottom:8px">Discovery Status</h4>
            <div id="health-discovery-content">
              <p class="text-muted text-sm">Click "Discover" or "Probe Now" to check connectivity.</p>
            </div>
          </div>

          <div id="health-nodes" style="margin-bottom:16px">
            <h4 style="font-size:12px;text-transform:uppercase;letter-spacing:0.5px;
              color:var(--text-muted);margin-bottom:8px">MSP Worker Nodes</h4>
            <div id="health-nodes-content">
              <p class="text-muted text-sm">No health data yet.</p>
            </div>
          </div>

          <div id="health-logs">
            <h4 style="font-size:12px;text-transform:uppercase;letter-spacing:0.5px;
              color:var(--text-muted);margin-bottom:8px">Recent FATAL Logs</h4>
            <div id="health-logs-content">
              <p class="text-muted text-sm">Run a probe to collect log snippets.</p>
            </div>
          </div>
        </div>` : ''}

        <div class="rd-section">
          <h3 class="rd-section-title">Linked Profiles
            <span style="font-size:12px;color:var(--text-muted);text-transform:none;letter-spacing:0">
              ${linkedProfiles.length} profile${linkedProfiles.length !== 1 ? 's' : ''}
            </span>
          </h3>
          ${linkedProfiles.length ? `
            <div class="rd-table-wrap">
              <table class="data-table"><thead><tr>
                <th>Name</th><th>Workers</th><th>Duration</th><th>Agents</th>
              </tr></thead><tbody>
                ${linkedProfiles.map(p => `<tr style="cursor:pointer" data-profile-id="${p.id}">
                  <td>${p.name}</td>
                  <td>${p.config.concurrency}</td>
                  <td>${p.config.duration_hours}h</td>
                  <td>${p.agent_ids?.length || 0}</td>
                </tr>`).join('')}
              </tbody></table>
            </div>` : '<p class="text-muted text-sm">No profiles linked to this cluster.</p>'}
        </div>

        <div class="rd-section">
          <h3 class="rd-section-title">Linked Workflows
            <span style="font-size:12px;color:var(--text-muted);text-transform:none;letter-spacing:0">
              ${linkedWorkflows.length} workflow${linkedWorkflows.length !== 1 ? 's' : ''}
            </span>
          </h3>
          ${linkedWorkflows.length ? `
            <div class="rd-table-wrap">
              <table class="data-table"><thead><tr>
                <th>Name</th><th>Steps</th><th>Status</th>
              </tr></thead><tbody>
                ${linkedWorkflows.map(w => `<tr style="cursor:pointer" data-wf-id="${w.id}">
                  <td>${w.name}</td>
                  <td>${w.steps?.length || 0}</td>
                  <td><span class="badge badge-${w.status}">${w.status}</span></td>
                </tr>`).join('')}
              </tbody></table>
            </div>` : '<p class="text-muted text-sm">No workflows linked to this cluster.</p>'}
        </div>
      </div>

      <div class="cd-tab-pane" id="pane-stats">
        ${_buildStatsTabHTML(healthNodes)}
      </div>
    </div>`;

  /* --- Tab switching --- */
  let statsLoaded = false;
  container.querySelectorAll('.cd-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      container.querySelectorAll('.cd-tab').forEach(t => t.classList.remove('active'));
      container.querySelectorAll('.cd-tab-pane').forEach(p => p.classList.remove('active'));
      tab.classList.add('active');
      const pane = container.querySelector(`#pane-${tab.dataset.tab}`);
      if (pane) pane.classList.add('active');
      if (tab.dataset.tab === 'stats' && !statsLoaded) {
        statsLoaded = true;
        _loadAllStatsCharts(clusterId);
      }
    });
  });

  /* --- Stats tab controls --- */
  const refreshBtn = container.querySelector('#cs-refresh-btn');
  if (refreshBtn) {
    refreshBtn.addEventListener('click', () => _loadAllStatsCharts(clusterId));
  }
  const nodeSelect = container.querySelector('#cs-node-select');
  const rangeSelect = container.querySelector('#cs-range-select');
  if (nodeSelect) {
    nodeSelect.addEventListener('change', () => {
      if (statsLoaded) _loadAllStatsCharts(clusterId);
    });
  }
  if (rangeSelect) {
    rangeSelect.addEventListener('change', () => {
      if (statsLoaded) _loadAllStatsCharts(clusterId);
    });
  }

  /* --- Wire navigation/edit/delete --- */
  container.querySelector('#cluster-detail-back').addEventListener('click', () => {
    window.location.hash = 'clusters';
  });
  container.querySelector('#cluster-detail-edit').addEventListener('click', () => {
    showEditor(container, cluster);
  });
  container.querySelector('#cluster-detail-delete').addEventListener('click', async () => {
    if (await confirmDelete(cluster.name)) {
      try {
        await api.clusters.delete(cluster.id);
        toast('Cluster deleted', 'success');
        window.location.hash = 'clusters';
      } catch (err) { toast(err.message, 'error'); }
    }
  });

  container.querySelectorAll('[data-profile-id]').forEach(row => {
    row.addEventListener('click', () => {
      window.location.hash = `profile/${row.dataset.profileId}`;
    });
  });
  container.querySelectorAll('[data-wf-id]').forEach(row => {
    row.addEventListener('click', () => {
      window.location.hash = `workflow/${row.dataset.wfId}`;
    });
  });

  /* --- Wire health buttons --- */
  if (hasInfra) {
    const statusText = container.querySelector('#health-status-text');
    const discContent = container.querySelector('#health-discovery-content');
    const nodesContent = container.querySelector('#health-nodes-content');
    const logsContent = container.querySelector('#health-logs-content');

    const btnDiscover = container.querySelector('#btn-discover');
    const btnProbe = container.querySelector('#btn-probe');

    function applyHealthData(data) {
      if (data.discovery) {
        discContent.innerHTML = renderDiscoverySection(data.discovery);
      }
      if (data.nodes && data.nodes.length) {
        nodesContent.innerHTML = renderNodesTable(data.nodes);
        logsContent.innerHTML = renderFatalSnippets(data.nodes);

        const sel = container.querySelector('#cs-node-select');
        if (sel) {
          const existing = new Set(
            [...sel.options].map(o => o.value));
          data.nodes.forEach(n => {
            if (n.ip && !existing.has(n.ip)) {
              sel.insertAdjacentHTML('beforeend',
                `<option value="${n.ip}">${n.ip}</option>`);
            }
          });
        }
      }
      const ts = data.cached_at || data.checked_at || '';
      const st = data.status || '';
      if (st === 'offline') {
        const errMsg = (data.discovery?.errors?.[0] || 'Unreachable');
        statusText.innerHTML = `<span style="color:var(--red)">`
          + `Offline</span> — ${errMsg}`;
      } else if (ts) {
        statusText.textContent = `Last checked: ${utcToLocal(ts)}`;
      }
      if (data.elapsed_secs) {
        statusText.textContent += ` (${data.elapsed_secs}s)`;
      }
    }

    if (healthNodes.length) {
      const cachedData = await api.clusters.healthCached(clusterId)
        .catch(() => null);
      if (cachedData && !cachedData.error) applyHealthData(cachedData);
    }

    const POLL_INTERVAL_MS = 4000;

    function _stopPolling() {
      if (_probePollTimer) {
        clearInterval(_probePollTimer);
        _probePollTimer = null;
      }
    }

    function _startPolling(label) {
      _stopPolling();
      const startedAt = Date.now();
      let dots = 0;
      _probePollTimer = setInterval(async () => {
        dots = (dots + 1) % 4;
        const elapsed = Math.round((Date.now() - startedAt) / 1000);
        statusText.textContent =
          `${label} in progress (${elapsed}s)${'.'.repeat(dots)}`;
        try {
          const cached = await api.clusters.healthCached(clusterId);
          const ps = cached.probe_status;
          if (ps === 'completed' || ps === 'failed' || ps === 'idle') {
            _stopPolling();
            if (ps === 'failed') {
              toast(`${label} failed`, 'error');
              statusText.textContent = `${label} failed`;
            } else if (cached && !cached.error) {
              applyHealthData(cached);
              toast(`${label} complete`, 'success');
            }
            btnProbe.disabled = false;
            btnDiscover.disabled = false;
            btnProbe.textContent = 'Probe Now';
            btnDiscover.textContent = 'Discover';
          }
        } catch (_) { /* keep polling */ }
      }, POLL_INTERVAL_MS);
    }

    btnDiscover.addEventListener('click', async () => {
      btnDiscover.disabled = true;
      btnProbe.disabled = true;
      btnDiscover.textContent = 'Triggered...';
      statusText.textContent = 'Discovery triggered...';
      try {
        const resp = await api.clusters.discover(clusterId);
        if (resp.status === 'already_running') {
          toast(resp.message, 'info');
          statusText.textContent = resp.message;
        } else {
          toast('Discovery triggered in background', 'success');
        }
        _startPolling('Discovery');
      } catch (err) {
        toast(`Discovery trigger failed: ${err.message}`, 'error');
        btnDiscover.disabled = false;
        btnProbe.disabled = false;
        btnDiscover.textContent = 'Discover';
        statusText.textContent = '';
      }
    });

    btnProbe.addEventListener('click', async () => {
      btnProbe.disabled = true;
      btnDiscover.disabled = true;
      btnProbe.textContent = 'Triggered...';
      statusText.textContent = 'Health probe triggered...';
      try {
        const resp = await api.clusters.health(clusterId);
        if (resp.status === 'already_running') {
          toast(resp.message, 'info');
          statusText.textContent = resp.message;
        } else {
          toast('Health probe triggered in background', 'success');
        }
        _startPolling('Health probe');
      } catch (err) {
        toast(`Probe trigger failed: ${err.message}`, 'error');
        btnProbe.disabled = false;
        btnDiscover.disabled = false;
        btnProbe.textContent = 'Probe Now';
        statusText.textContent = '';
      }
    });
  }
}

function _destroyStatsCharts() {
  for (const [key, chart] of Object.entries(_statsCharts)) {
    chart.destroy();
    delete _statsCharts[key];
  }
}

/* ------------------------------------------------------------------ */
/*  Public API                                                         */
/* ------------------------------------------------------------------ */

export function mountClusters(root) {
  renderList(root);
}

export function mountClusterDetail(root, clusterId) {
  renderDetail(root, clusterId);
}

export function setClustersActions(topbar) {
  topbar.innerHTML = '';
}

export function unmountClusters() {
  if (_refreshTimer) {
    clearInterval(_refreshTimer);
    _refreshTimer = null;
  }
  if (_probePollTimer) {
    clearInterval(_probePollTimer);
    _probePollTimer = null;
  }
  _destroyStatsCharts();
}
