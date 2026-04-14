import { api, toast, confirmDelete, buildPagination, wirePagination } from './api.js';

let _editingCluster = null;
let _refreshTimer = null;
let _clusterSelected = new Set();
let _clustersPage = 1;
const CLUSTERS_PER_PAGE = 15;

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
              <th>Access Key</th>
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

async function loadList(container) {
  const tbody = container.querySelector('#clusters-tbody');
  try {
    const data = await api.clusters.list(_clustersPage, CLUSTERS_PER_PAGE);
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
      const keyStatus = cfg.access_key
        ? cfg.access_key.slice(0, 8) + '...'
        : '<span class="cell-muted">Not set</span>';

      const checked = _clusterSelected.has(c.id) ? 'checked' : '';
      const selectedCls = _clusterSelected.has(c.id)
        ? ' row-selected' : '';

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
        <td class="cell-mono" style="font-size:11px">${keyStatus}</td>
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
      </tr>`;
    }).join('');

    wireClusterTableEvents(container, clusters);
    updateClusterSelectionUI(container);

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

async function renderDetail(container, clusterId) {
  container.innerHTML = '<div class="empty-state"><h3>Loading...</h3></div>';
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

  let linkedProfiles = [];
  let linkedWorkflows = [];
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
    </div>`;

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
}
