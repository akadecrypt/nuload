import { api, toast, invalidateCache, confirmDelete } from './api.js';

let refreshTimer = null;
let _activeGroupFilter = null;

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

function gaugeBar(pct) {
  const color = pct >= 85 ? 'var(--red)' : pct >= 60 ? 'var(--orange)' : 'var(--green)';
  return `<div class="agent-gauge-track">
    <div class="agent-gauge-fill" style="width:${Math.min(pct, 100)}%;background:${color}"></div>
  </div>`;
}

function renderAgents(container) {
  container.innerHTML = `
    <div id="agents-group-filter" class="agents-group-bar"></div>
    <input type="text" class="search-bar" id="agents-search"
      placeholder="Search agents by host, label, or group...">
    <div class="card-grid" id="agents-grid">
      <div class="empty-state"><h3>Loading agents...</h3></div>
    </div>
    <div id="register-modal" class="modal-backdrop" style="display:none">
      <div class="modal">
        <div class="modal-title">Register Agent</div>
        <form id="register-form">
          <div class="field"><label>Host IP</label><input name="host" placeholder="10.0.0.50" required></div>
          <div class="field mt-8"><label>Port</label><input type="number" name="port" value="9100"></div>
          <div class="field mt-8"><label>Label (optional)</label><input name="label" placeholder="workload-host-1"></div>
          <div class="field mt-8"><label>Group (optional)</label><input name="group_name" placeholder="e.g. cluster-A" list="group-datalist"></div>
          <datalist id="group-datalist"></datalist>
          <div class="modal-actions">
            <button type="button" class="btn btn-ghost" id="reg-cancel">Cancel</button>
            <button type="submit" class="btn btn-primary">Register</button>
          </div>
        </form>
      </div>
    </div>
    <div id="deploy-modal" class="modal-backdrop" style="display:none">
      <div class="modal">
        <div class="modal-title">Deploy Agent to Remote Host</div>
        <form id="deploy-form">
          <div class="field"><label>Host IP</label><input name="host" placeholder="10.0.0.50" required></div>
          <div class="field mt-8"><label>SSH User</label><input name="ssh_user" value="nutanix"></div>
          <div class="field mt-8"><label>SSH Password</label><input type="password" name="ssh_password"></div>
          <div class="field mt-8"><label>Agent Port</label><input type="number" name="port" value="9100"></div>
          <div class="field mt-8"><label>Label</label><input name="label" placeholder="workload-host-1"></div>
          <div class="field mt-8"><label>Group (optional)</label><input name="group_name" placeholder="e.g. cluster-A" list="deploy-group-datalist"></div>
          <datalist id="deploy-group-datalist"></datalist>
          <div class="modal-actions">
            <button type="button" class="btn btn-ghost" id="dep-cancel">Cancel</button>
            <button type="submit" class="btn btn-success">Deploy & Register</button>
          </div>
        </form>
      </div>
    </div>
    <div id="group-assign-modal" class="modal-backdrop" style="display:none">
      <div class="modal" style="max-width:360px">
        <div class="modal-title">Assign Group</div>
        <form id="group-assign-form">
          <input type="hidden" name="agent_id" value="">
          <div class="field">
            <label>Group Name</label>
            <input name="group_name" placeholder="Type or pick a group" list="assign-group-datalist" autocomplete="off">
            <datalist id="assign-group-datalist"></datalist>
          </div>
          <div class="text-xs text-muted" style="margin-top:4px">Leave blank to remove from all groups</div>
          <div class="modal-actions">
            <button type="button" class="btn btn-ghost" id="grp-cancel">Cancel</button>
            <button type="submit" class="btn btn-primary">Save</button>
          </div>
        </form>
      </div>
    </div>`;

  loadAgents(container);
  wireModals(container);

  const agentSearch = container.querySelector('#agents-search');
  if (agentSearch) {
    agentSearch.addEventListener('input', () => {
      const term = agentSearch.value.toLowerCase();
      const grid = container.querySelector('#agents-grid');
      grid.querySelectorAll('.agent-card-compact').forEach(card => {
        card.style.display = card.textContent.toLowerCase().includes(term) ? '' : 'none';
      });
      grid.querySelectorAll('.agent-group-header').forEach(hdr => {
        hdr.style.display = term ? 'none' : '';
      });
    });
  }

  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = setInterval(() => loadAgents(container), 15000);
}

function buildGroupFilterBar(groups, allCount) {
  if (!groups.length) return '';
  const pills = groups.map(g => {
    const active = _activeGroupFilter === g ? ' active' : '';
    return `<button class="group-pill${active}" data-group="${g}">${g}</button>`;
  });
  const allActive = _activeGroupFilter === null ? ' active' : '';
  return `<div class="group-filter-row">
    <span class="group-filter-label">Groups:</span>
    <button class="group-pill${allActive}" data-group="">All (${allCount})</button>
    ${pills.join('')}
  </div>`;
}

function agentDisplayStatus(agent, workload) {
  if (agent.status !== 'online') return { label: 'offline', cls: 'offline' };
  if (!workload?.reachable) return { label: 'offline', cls: 'offline' };
  const wlState = workload.state || 'idle';
  if (wlState === 'running' || wlState === 'initializing') {
    return { label: 'busy', cls: 'running' };
  }
  return { label: 'idle', cls: 'completed' };
}

function buildCardHTML(agent, sys, workload, allGroups) {
  const group = agent.group_name || '';
  const ds = agentDisplayStatus(agent, workload);

  const groupBadge = group
    ? `<span class="agent-group-badge">${group}</span>`
    : '';

  let metricsHTML = '';
  if (sys?.reachable) {
    const cpu = sys.cpu_percent || 0;
    const mem = sys.memory_percent || 0;
    metricsHTML = `<span class="agent-mini-metric">CPU ${cpu.toFixed(0)}%</span>
      <span class="agent-mini-metric">MEM ${mem.toFixed(0)}%</span>`;
  }

  let workloadHTML = '';
  if (workload?.reachable && (workload.state === 'running' || workload.state === 'initializing')) {
    const elapsed = workload.elapsed_secs || 0;
    let totalOps = 0, totalErrors = 0;
    if (workload.operations) {
      Object.values(workload.operations).forEach(o => { totalOps += o.total || 0; });
    }
    if (workload.errors) {
      Object.values(workload.errors).forEach(v => { totalErrors += v; });
    }
    const opsPerSec = elapsed > 0 ? (totalOps / elapsed).toFixed(1) : '0';
    workloadHTML = `<div class="agent-compact-wl">
      <span>${opsPerSec} ops/s</span>
      <span>${fmtNumber(totalOps)} ops</span>
      <span style="color:${totalErrors > 0 ? 'var(--red)' : 'inherit'}">${fmtNumber(totalErrors)} err</span>
      <span>${fmtDuration(elapsed)}</span>
    </div>`;
  }

  return `<div class="agent-card-compact" data-agent-id="${agent.id}">
    <div class="agent-compact-left">
      <span class="agent-status-dot agent-status-${ds.cls}"></span>
      <div class="agent-compact-info">
        <span class="agent-compact-host font-mono">${agent.host}:${agent.port}</span>
        <span class="agent-compact-label">${agent.label || ''}</span>
      </div>
    </div>
    <div class="agent-compact-center">
      ${groupBadge}
      <span class="badge badge-${ds.cls}" style="font-size:10px;padding:2px 8px">${ds.label}</span>
      ${metricsHTML}
    </div>
    <div class="agent-compact-right">
      ${workloadHTML}
      <div class="agent-compact-actions">
        <button class="btn btn-xs btn-ghost" data-assign-group="${agent.id}" title="Change group">Group</button>
        <button class="btn btn-xs btn-danger" data-del="${agent.id}" data-del-name="${agent.label || agent.host}">Del</button>
      </div>
    </div>
  </div>`;
}

function renderGroupedCards(grid, agents, extras, allGroups) {
  if (!agents.length) {
    grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1">
      <h3>No agents registered</h3>
      <p>Register an existing agent or deploy one to a remote host.</p>
    </div>`;
    return;
  }

  const filtered = _activeGroupFilter
    ? agents.filter(a => (a.group_name || '') === _activeGroupFilter)
    : agents;

  if (!filtered.length) {
    grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1">
      <h3>No agents in group "${_activeGroupFilter}"</h3>
    </div>`;
    return;
  }

  const grouped = {};
  for (const a of filtered) {
    const g = a.group_name || '';
    if (!grouped[g]) grouped[g] = [];
    grouped[g].push(a);
  }

  const groupNames = Object.keys(grouped).sort((a, b) => {
    if (a === '') return 1;
    if (b === '') return -1;
    return a.localeCompare(b);
  });

  const showHeaders = groupNames.length > 1 || (groupNames.length === 1 && groupNames[0] !== '');

  let html = '';
  for (const gName of groupNames) {
    if (showHeaders) {
      const label = gName || 'Ungrouped';
      const count = grouped[gName].length;
      html += `<div class="agent-group-header" style="grid-column:1/-1">
        <span class="agent-group-header-name">${label}</span>
        <span class="agent-group-header-count">${count} agent${count !== 1 ? 's' : ''}</span>
      </div>`;
    }
    for (const a of grouped[gName]) {
      const ex = extras[a.id] || {};
      html += buildCardHTML(a, ex.sys, ex.workload, allGroups);
    }
  }

  grid.innerHTML = html;
  wireCardActions(grid);
}

function wireCardActions(grid) {
  grid.querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', async (e) => {
    e.stopPropagation();
    const confirmed = await confirmDelete(b.dataset.delName || 'this agent');
    if (!confirmed) return;
    await api.agents.delete(b.dataset.del);
    toast('Agent removed', 'success');
    invalidateCache('/api/agents');
    loadAgents(grid.closest('.content') || grid.parentElement);
  }));
  grid.querySelectorAll('[data-assign-group]').forEach(b => b.addEventListener('click', (e) => {
    e.stopPropagation();
    openGroupAssignModal(b.dataset.assignGroup);
  }));
  grid.querySelectorAll('.agent-card-compact[data-agent-id]').forEach(card => {
    card.style.cursor = 'pointer';
    card.addEventListener('click', () => {
      window.location.hash = `agent/${card.dataset.agentId}`;
    });
  });
}

function openGroupAssignModal(agentId) {
  const modal = document.querySelector('#group-assign-modal');
  modal.querySelector('[name="agent_id"]').value = agentId;
  api.agents.groups().then(data => {
    const dl = modal.querySelector('#assign-group-datalist');
    dl.innerHTML = (data.groups || []).map(g => `<option value="${g}">`).join('');
  });
  modal.style.display = 'flex';
  modal.querySelector('[name="group_name"]').focus();
}

async function loadAgents(container) {
  const grid = container.querySelector('#agents-grid');
  const filterBar = container.querySelector('#agents-group-filter');
  try {
    const fleet = await api.agents.fleetStatus();

    const agents = fleet.map(a => ({
      id: a.id, host: a.host, port: a.port,
      label: a.label, group_name: a.group_name || '',
      status: a.status, last_seen: a.last_seen,
    }));

    const allGroups = [...new Set(
      agents.map(a => a.group_name).filter(Boolean),
    )].sort();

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

    if (filterBar) {
      filterBar.innerHTML = buildGroupFilterBar(allGroups, agents.length);
      filterBar.querySelectorAll('.group-pill').forEach(btn => {
        btn.addEventListener('click', () => {
          const g = btn.dataset.group;
          _activeGroupFilter = g || null;
          loadAgents(container);
        });
      });
    }

    renderGroupedCards(grid, agents, extras, allGroups);

    populateGroupDatalist(container, allGroups);
  } catch (err) {
    grid.innerHTML = `<div class="empty-state"><p>${err.message}</p></div>`;
  }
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

  container.querySelector('#reg-cancel').addEventListener('click', () => regModal.style.display = 'none');
  container.querySelector('#dep-cancel').addEventListener('click', () => depModal.style.display = 'none');
  container.querySelector('#grp-cancel').addEventListener('click', () => grpModal.style.display = 'none');

  container.querySelector('#register-form').addEventListener('submit', async (e) => {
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

  container.querySelector('#deploy-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const submitBtn = e.target.querySelector('[type="submit"]');
    submitBtn.disabled = true;
    submitBtn.textContent = 'Deploying...';
    try {
      await api.agents.deploy({
        host: fd.get('host'), ssh_user: fd.get('ssh_user'),
        ssh_password: fd.get('ssh_password'), port: +fd.get('port'),
        label: fd.get('label'),
        group_name: fd.get('group_name') || '',
      });
      toast('Agent deployed and registered', 'success');
      depModal.style.display = 'none';
      invalidateCache('/api/agents');
      loadAgents(container);
    } catch (err) { toast(err.message, 'error'); }
    finally { submitBtn.disabled = false; submitBtn.textContent = 'Deploy & Register'; }
  });

  container.querySelector('#group-assign-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const agentId = fd.get('agent_id');
    const groupName = fd.get('group_name') || '';
    try {
      await api.agents.patch(agentId, { group_name: groupName });
      toast(groupName ? `Assigned to "${groupName}"` : 'Removed from group', 'success');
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
  bar.innerHTML = `
    <button class="btn btn-ghost btn-sm" id="register-agent-btn">Register</button>
    <button class="btn btn-primary btn-sm" id="deploy-agent-btn">Deploy Agent</button>
    <button class="btn btn-success btn-sm" id="update-all-btn" title="Push latest code to all agents and restart them">Update All Agents</button>`;
  bar.querySelector('#register-agent-btn').addEventListener('click', () => {
    document.querySelector('#register-modal').style.display = 'flex';
  });
  bar.querySelector('#deploy-agent-btn').addEventListener('click', () => {
    document.querySelector('#deploy-modal').style.display = 'flex';
  });
  bar.querySelector('#update-all-btn').addEventListener('click', async () => {
    const btn = bar.querySelector('#update-all-btn');
    btn.disabled = true;
    btn.textContent = 'Updating...';
    try {
      const result = await api.agents.updateAll();
      toast(result.summary, 'success');
      const content = document.querySelector('.content');
      if (content) {
        invalidateCache('/api/agents');
        loadAgents(content);
      }
    } catch (err) { toast(err.message, 'error'); }
    finally { btn.disabled = false; btn.textContent = 'Update All Agents'; }
  });
}

export function unmountAgents() {
  if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
}
