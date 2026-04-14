import { api, toast, invalidateCache, confirmDelete, buildPagination, wirePagination } from './api.js';

let refreshTimer = null;
let _activeGroupFilter = null;
let _selected = new Set();
let _agentsPage = 1;
const AGENTS_PER_PAGE = 15;

function fmtBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const idx = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1,
  );
  const val = bytes / Math.pow(1024, idx);
  return `${val < 10 ? val.toFixed(2) : val.toFixed(1)} ${units[idx]}`;
}

function fmtNumber(n) {
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
  return n.toLocaleString();
}

function fmtDuration(secs) {
  if (!secs || secs <= 0) return '0s';
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  if (m > 0) return `${m}m`;
  return `${Math.round(secs)}s`;
}

function agentDisplayStatus(agent, workload) {
  if (agent.status !== 'online') {
    return { label: 'offline', cls: 'offline', dot: 'dot-muted' };
  }
  if (!workload?.reachable) {
    return { label: 'offline', cls: 'offline', dot: 'dot-muted' };
  }
  const wlState = workload.state || 'idle';
  if (wlState === 'running' || wlState === 'initializing') {
    return { label: 'busy', cls: 'busy', dot: 'dot-orange' };
  }
  return { label: 'idle', cls: 'completed', dot: 'dot-green' };
}

function updateSelectionUI(container) {
  const info = container.querySelector('.list-select-info');
  const bulk = container.querySelector('.list-bulk-actions');
  const count = _selected.size;
  if (info) {
    info.textContent = `${count} selected`;
    info.classList.toggle('visible', count > 0);
  }
  if (bulk) bulk.classList.toggle('visible', count > 0);
  container.querySelectorAll('.list-table tbody tr').forEach(row => {
    const id = +row.dataset.agentId;
    row.classList.toggle('row-selected', _selected.has(id));
    const cb = row.querySelector('.col-check input');
    if (cb) cb.checked = _selected.has(id);
  });
  const selectAll = container.querySelector('#agents-select-all');
  if (selectAll) {
    const total = container.querySelectorAll(
      '.list-table tbody tr[data-agent-id]',
    ).length;
    selectAll.checked = count > 0 && count === total;
    selectAll.indeterminate = count > 0 && count < total;
  }
}

function renderAgents(container) {
  _selected.clear();
  container.innerHTML = `
    <div class="list-page">
      <div id="agents-group-filter" class="agents-group-bar"></div>
      <div class="list-toolbar">
        <div class="list-toolbar-left">
          <input type="text" class="list-search" id="agents-search"
            placeholder="Search agents by host, label, or group...">
          <span class="list-select-info"></span>
          <div class="list-bulk-actions">
            <div class="list-divider"></div>
            <button class="btn btn-xs btn-ghost" id="bulk-group">Assign Group</button>
            <button class="btn btn-xs btn-danger" id="bulk-delete">Delete</button>
          </div>
        </div>
        <div class="list-toolbar-right">
          <button class="btn btn-xs btn-ghost" id="register-agent-btn">Register</button>
          <button class="btn btn-xs btn-primary" id="deploy-agent-btn">Deploy</button>
          <button class="btn btn-xs btn-success" id="update-all-btn"
            title="Push latest code & restart">Update All</button>
        </div>
      </div>
      <div class="list-table-wrap">
        <table class="list-table" id="agents-table">
          <thead>
            <tr>
              <th class="col-check">
                <input type="checkbox" id="agents-select-all"
                  title="Select all">
              </th>
              <th>Host</th>
              <th>Label</th>
              <th>Group</th>
              <th class="col-status">Status</th>
              <th class="text-right">CPU</th>
              <th class="text-right">MEM</th>
              <th>Workload</th>
              <th class="col-actions">Actions</th>
            </tr>
          </thead>
          <tbody id="agents-tbody">
            <tr><td colspan="9" class="list-empty">
              <h3>Loading agents...</h3></td></tr>
          </tbody>
        </table>
      </div>
      <div id="agents-pagination"></div>
    </div>
    ${agentModalsHTML()}`;

  _agentsPage = 1;
  loadAgents(container);
  wireModals(container);
  wireToolbar(container);

  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = setInterval(() => loadAgents(container), 15000);
}

function wireToolbar(container) {
  const search = container.querySelector('#agents-search');
  if (search) {
    search.addEventListener('input', () => {
      const term = search.value.toLowerCase();
      container.querySelectorAll('#agents-tbody tr').forEach(row => {
        if (!row.dataset.agentId) return;
        row.style.display =
          row.textContent.toLowerCase().includes(term) ? '' : 'none';
      });
    });
  }

  const selectAll = container.querySelector('#agents-select-all');
  if (selectAll) {
    selectAll.addEventListener('change', () => {
      _selected.clear();
      if (selectAll.checked) {
        container.querySelectorAll(
          '#agents-tbody tr[data-agent-id]',
        ).forEach(row => {
          if (row.style.display !== 'none') {
            _selected.add(+row.dataset.agentId);
          }
        });
      }
      updateSelectionUI(container);
    });
  }

  container.querySelector('#bulk-delete')
    ?.addEventListener('click', async () => {
      if (!_selected.size) return;
      const confirmed = await confirmDelete(
        `${_selected.size} agent(s)`,
      );
      if (!confirmed) return;
      for (const id of _selected) {
        try {
          await api.agents.delete(id);
        } catch (_) {}
      }
      _selected.clear();
      toast('Agents removed', 'success');
      invalidateCache('/api/agents');
      loadAgents(container);
    });

  container.querySelector('#bulk-group')
    ?.addEventListener('click', () => {
      if (!_selected.size) return;
      openGroupAssignModal([..._selected][0]);
    });
}

function buildGroupFilterBar(groups, allCount) {
  if (!groups.length) return '';
  const pills = groups.map(g => {
    const active = _activeGroupFilter === g ? ' active' : '';
    return `<button class="group-pill${active}"
      data-group="${g}">${g}</button>`;
  });
  const allActive = _activeGroupFilter === null ? ' active' : '';
  return `<div class="group-filter-row">
    <span class="group-filter-label">Groups:</span>
    <button class="group-pill${allActive}" data-group="">
      All (${allCount})</button>
    ${pills.join('')}
  </div>`;
}

function renderAgentRows(container, agents, extras) {
  const tbody = container.querySelector('#agents-tbody');
  const filterBar = container.querySelector('#agents-group-filter');

  const allGroups = [...new Set(
    agents.map(a => a.group_name).filter(Boolean),
  )].sort();

  if (filterBar) {
    filterBar.innerHTML = buildGroupFilterBar(allGroups, agents.length);
    filterBar.querySelectorAll('.group-pill').forEach(btn => {
      btn.addEventListener('click', () => {
        _activeGroupFilter = btn.dataset.group || null;
        renderAgentRows(container, agents, extras);
      });
    });
  }

  const filtered = _activeGroupFilter
    ? agents.filter(a => a.group_name === _activeGroupFilter)
    : agents;

  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="9" class="list-empty">
      <h3>${_activeGroupFilter
        ? `No agents in "${_activeGroupFilter}"`
        : 'No agents registered'}</h3>
      <p>Register an agent or deploy one to a remote host.</p>
    </td></tr>`;
    return;
  }

  tbody.innerHTML = filtered.map(a => {
    const ex = extras[a.id] || {};
    const ds = agentDisplayStatus(a, ex.workload);
    const cpu = ex.sys?.reachable ? `${(ex.sys.cpu_percent || 0).toFixed(0)}%` : '—';
    const mem = ex.sys?.reachable ? `${(ex.sys.memory_percent || 0).toFixed(0)}%` : '—';

    let wlInfo = '';
    if (ex.workload?.reachable &&
        (ex.workload.state === 'running' ||
         ex.workload.state === 'initializing')) {
      const elapsed = ex.workload.elapsed_secs || 0;
      let totalOps = 0;
      if (ex.workload.operations) {
        Object.values(ex.workload.operations)
          .forEach(o => { totalOps += o.total || 0; });
      }
      const opsPerSec = elapsed > 0
        ? (totalOps / elapsed).toFixed(1) : '0';
      wlInfo = `${opsPerSec} ops/s · ${fmtNumber(totalOps)} ops · ${fmtDuration(elapsed)}`;
    }

    const groupBadge = a.group_name
      ? `<span class="agent-group-badge">${a.group_name}</span>`
      : '<span class="cell-muted">—</span>';

    const checked = _selected.has(a.id) ? 'checked' : '';
    const selectedCls = _selected.has(a.id) ? ' row-selected' : '';

    return `<tr data-agent-id="${a.id}" class="${selectedCls}">
      <td class="col-check" onclick="event.stopPropagation()">
        <input type="checkbox" data-check="${a.id}" ${checked}>
      </td>
      <td>
        <span class="list-status-dot ${ds.dot}"></span>
        <span class="cell-mono">${a.host}:${a.port}</span>
      </td>
      <td class="cell-secondary">${a.label || '—'}</td>
      <td>${groupBadge}</td>
      <td class="col-status">
        <span class="badge badge-${ds.cls}"
          style="font-size:10px;padding:2px 8px">${ds.label}</span>
      </td>
      <td class="text-right cell-mono">${cpu}</td>
      <td class="text-right cell-mono">${mem}</td>
      <td class="cell-secondary" style="font-size:12px;font-family:var(--font-mono)">
        ${wlInfo || '<span class="cell-muted">—</span>'}
      </td>
      <td class="col-actions" onclick="event.stopPropagation()">
        <div class="row-actions">
          <button class="btn btn-xs btn-ghost"
            data-assign-group="${a.id}" title="Change group">Group</button>
          <button class="btn btn-xs btn-danger"
            data-del="${a.id}"
            data-del-name="${a.label || a.host}">Del</button>
        </div>
      </td>
    </tr>`;
  }).join('');

  wireTableEvents(container);
  populateGroupDatalist(container, allGroups);
  updateSelectionUI(container);
}

async function loadAgents(container) {
  const tbody = container.querySelector('#agents-tbody');
  try {
    const data = await api.agents.list(_agentsPage, AGENTS_PER_PAGE);
    const agentList = data.items || data;
    const agents = agentList.map(a => ({
      id: a.id, host: a.host, port: a.port,
      label: a.label, group_name: a.group_name || '',
      status: a.status, last_seen: a.last_seen,
    }));

    renderAgentRows(container, agents, {});

    const pgWrap = container.querySelector('#agents-pagination');
    if (pgWrap && data.pages) {
      pgWrap.innerHTML = buildPagination(data, () => {});
      wirePagination(pgWrap, (p) => {
        _agentsPage = p;
        _selected.clear();
        loadAgents(container);
      });
    }

    api.agents.fleetStatus().then(fleet => {
      if (!container.querySelector('#agents-tbody')) return;
      const extras = {};
      for (const entry of fleet) {
        const sys = entry.system_info
          ? { reachable: true, ...entry.system_info }
          : null;
        const workload = entry.live_status
          ? { reachable: true, ...entry.live_status }
          : null;
        extras[entry.id] = { sys, workload };
      }
      const liveAgents = fleet.map(a => ({
        id: a.id, host: a.host, port: a.port,
        label: a.label, group_name: a.group_name || '',
        status: a.status, last_seen: a.last_seen,
      }));
      renderAgentRows(container, liveAgents, extras);
    }).catch(() => {});
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="9" class="list-empty">
      <p>${err.message}</p></td></tr>`;
  }
}

function wireTableEvents(container) {
  container.querySelectorAll('[data-check]').forEach(cb => {
    cb.addEventListener('change', () => {
      const id = +cb.dataset.check;
      if (cb.checked) _selected.add(id);
      else _selected.delete(id);
      updateSelectionUI(container);
    });
  });

  container.querySelectorAll('#agents-tbody tr[data-agent-id]')
    .forEach(row => {
      row.addEventListener('click', () => {
        window.location.hash = `agent/${row.dataset.agentId}`;
      });
    });

  container.querySelectorAll('[data-del]').forEach(b =>
    b.addEventListener('click', async (e) => {
      e.stopPropagation();
      const confirmed = await confirmDelete(
        b.dataset.delName || 'this agent',
      );
      if (!confirmed) return;
      await api.agents.delete(b.dataset.del);
      toast('Agent removed', 'success');
      invalidateCache('/api/agents');
      loadAgents(container);
    }),
  );

  container.querySelectorAll('[data-assign-group]').forEach(b =>
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      openGroupAssignModal(b.dataset.assignGroup);
    }),
  );
}

function openGroupAssignModal(agentId) {
  const modal = document.querySelector('#group-assign-modal');
  modal.querySelector('[name="agent_id"]').value = agentId;
  api.agents.groups().then(data => {
    const dl = modal.querySelector('#assign-group-datalist');
    dl.innerHTML = (data.groups || [])
      .map(g => `<option value="${g}">`).join('');
  });
  modal.style.display = 'flex';
  modal.querySelector('[name="group_name"]').focus();
}

function agentModalsHTML() {
  return `
    <div id="register-modal" class="modal-backdrop" style="display:none">
      <div class="modal">
        <div class="modal-title">Register Agent</div>
        <form id="register-form">
          <div class="field"><label>Host IP</label>
            <input name="host" placeholder="10.0.0.50" required></div>
          <div class="field mt-8"><label>Port</label>
            <input type="number" name="port" value="9100"></div>
          <div class="field mt-8"><label>Label (optional)</label>
            <input name="label" placeholder="workload-host-1"></div>
          <div class="field mt-8"><label>Group (optional)</label>
            <input name="group_name" placeholder="e.g. cluster-A"
              list="group-datalist">
            <datalist id="group-datalist"></datalist></div>
          <div class="modal-actions">
            <button type="button" class="btn btn-ghost"
              id="reg-cancel">Cancel</button>
            <button type="submit"
              class="btn btn-primary">Register</button>
          </div>
        </form>
      </div>
    </div>
    <div id="deploy-modal" class="modal-backdrop" style="display:none">
      <div class="modal">
        <div class="modal-title">Deploy Agent to Remote Host</div>
        <form id="deploy-form">
          <div class="field"><label>Host IP</label>
            <input name="host" placeholder="10.0.0.50" required></div>
          <div class="field mt-8"><label>SSH User</label>
            <input name="ssh_user" value="nutanix"></div>
          <div class="field mt-8"><label>SSH Password</label>
            <input type="password" name="ssh_password"></div>
          <div class="field mt-8"><label>Agent Port</label>
            <input type="number" name="port" value="9100"></div>
          <div class="field mt-8"><label>Label</label>
            <input name="label" placeholder="workload-host-1"></div>
          <div class="field mt-8"><label>Group (optional)</label>
            <input name="group_name" placeholder="e.g. cluster-A"
              list="deploy-group-datalist">
            <datalist id="deploy-group-datalist"></datalist></div>
          <div class="modal-actions">
            <button type="button" class="btn btn-ghost"
              id="dep-cancel">Cancel</button>
            <button type="submit"
              class="btn btn-success">Deploy & Register</button>
          </div>
        </form>
      </div>
    </div>
    <div id="group-assign-modal" class="modal-backdrop"
         style="display:none">
      <div class="modal" style="max-width:360px">
        <div class="modal-title">Assign Group</div>
        <form id="group-assign-form">
          <input type="hidden" name="agent_id" value="">
          <div class="field">
            <label>Group Name</label>
            <input name="group_name"
              placeholder="Type or pick a group"
              list="assign-group-datalist" autocomplete="off">
            <datalist id="assign-group-datalist"></datalist>
          </div>
          <div class="text-xs text-muted" style="margin-top:4px">
            Leave blank to remove from all groups</div>
          <div class="modal-actions">
            <button type="button" class="btn btn-ghost"
              id="grp-cancel">Cancel</button>
            <button type="submit"
              class="btn btn-primary">Save</button>
          </div>
        </form>
      </div>
    </div>`;
}

function populateGroupDatalist(container, groups) {
  const options = groups.map(g => `<option value="${g}">`).join('');
  const dl1 = container.querySelector('#group-datalist');
  const dl2 = container.querySelector('#deploy-group-datalist');
  if (dl1) dl1.innerHTML = options;
  if (dl2) dl2.innerHTML = options;
}

function wireModals(container) {
  const regModal = container.querySelector('#register-modal');
  const depModal = container.querySelector('#deploy-modal');
  const grpModal = container.querySelector('#group-assign-modal');

  container.querySelector('#reg-cancel')
    .addEventListener('click', () => regModal.style.display = 'none');
  container.querySelector('#dep-cancel')
    .addEventListener('click', () => depModal.style.display = 'none');
  container.querySelector('#grp-cancel')
    .addEventListener('click', () => grpModal.style.display = 'none');

  container.querySelector('#register-agent-btn')
    .addEventListener('click', () => regModal.style.display = 'flex');
  container.querySelector('#deploy-agent-btn')
    .addEventListener('click', () => depModal.style.display = 'flex');

  container.querySelector('#update-all-btn')
    .addEventListener('click', async () => {
      const btn = container.querySelector('#update-all-btn');
      btn.disabled = true;
      btn.textContent = 'Updating...';
      try {
        const result = await api.agents.updateAll();
        toast(result.summary, 'success');
        invalidateCache('/api/agents');
        loadAgents(container);
      } catch (err) { toast(err.message, 'error'); }
      finally {
        btn.disabled = false;
        btn.textContent = 'Update All';
      }
    });

  container.querySelector('#register-form')
    .addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      try {
        await api.agents.register({
          host: fd.get('host'), port: +fd.get('port'),
          label: fd.get('label'),
          group_name: fd.get('group_name') || '',
        });
        toast('Agent registered', 'success');
        regModal.style.display = 'none';
        invalidateCache('/api/agents');
        loadAgents(container);
      } catch (err) { toast(err.message, 'error'); }
    });

  container.querySelector('#deploy-form')
    .addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const submitBtn = e.target.querySelector('[type="submit"]');
      submitBtn.disabled = true;
      submitBtn.textContent = 'Deploying...';
      try {
        await api.agents.deploy({
          host: fd.get('host'), ssh_user: fd.get('ssh_user'),
          ssh_password: fd.get('ssh_password'),
          port: +fd.get('port'), label: fd.get('label'),
          group_name: fd.get('group_name') || '',
        });
        toast('Agent deployed and registered', 'success');
        depModal.style.display = 'none';
        invalidateCache('/api/agents');
        loadAgents(container);
      } catch (err) { toast(err.message, 'error'); }
      finally {
        submitBtn.disabled = false;
        submitBtn.textContent = 'Deploy & Register';
      }
    });

  container.querySelector('#group-assign-form')
    .addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const agentId = fd.get('agent_id');
      const groupName = fd.get('group_name') || '';
      try {
        await api.agents.patch(agentId, { group_name: groupName });
        toast(groupName
          ? `Assigned to "${groupName}"` : 'Removed from group',
          'success');
        grpModal.style.display = 'none';
        invalidateCache('/api/agents');
        loadAgents(container);
      } catch (err) { toast(err.message, 'error'); }
    });
}

export function mountAgents(root) {
  _activeGroupFilter = null;
  renderAgents(root);
}

export function setAgentActions(bar) {
  bar.innerHTML = '';
}

export function unmountAgents() {
  if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
}
