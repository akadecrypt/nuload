import { api, toast, confirmDelete, buildPagination, wirePagination } from './api.js';

let _profilesPage = 1;
const PROFILES_PER_PAGE = 15;

const OP_COLORS = {
  put_object: '#22a7f0', get_object: '#36b37e', head_object: '#8777d9',
  copy_object: '#ffab00', list_objects: '#ff5630', delete_object: '#ff8b6a',
  multipart_upload: '#6554c0',
};
const OP_LABELS = {
  put_object: 'PUT', get_object: 'GET', head_object: 'HEAD',
  copy_object: 'COPY', list_objects: 'LIST', delete_object: 'DEL',
  multipart_upload: 'MPU',
};

function opMixBar(mix) {
  const ops = Object.entries(mix).filter(([, v]) => v > 0);
  const total = ops.reduce((s, [, v]) => s + v, 0) || 1;
  return `<div class="op-mix-bar">${ops.map(([k, v]) =>
    `<div class="op-mix-segment" style="flex:${v};background:${OP_COLORS[k] || '#555'}" title="${OP_LABELS[k]}: ${v}">${Math.round(v/total*100)}%</div>`
  ).join('')}</div>`;
}

let _profileSelected = new Set();

function updateProfileSelectionUI(container) {
  const info = container.querySelector('.list-select-info');
  const bulk = container.querySelector('.list-bulk-actions');
  const count = _profileSelected.size;
  if (info) {
    info.textContent = `${count} selected`;
    info.classList.toggle('visible', count > 0);
  }
  if (bulk) bulk.classList.toggle('visible', count > 0);
  container.querySelectorAll('.list-table tbody tr').forEach(row => {
    const id = +row.dataset.profileId;
    if (!id) return;
    row.classList.toggle('row-selected', _profileSelected.has(id));
    const cb = row.querySelector('.col-check input');
    if (cb) cb.checked = _profileSelected.has(id);
  });
  const selectAll = container.querySelector('#profiles-select-all');
  if (selectAll) {
    const total = container.querySelectorAll(
      '.list-table tbody tr[data-profile-id]',
    ).length;
    selectAll.checked = count > 0 && count === total;
    selectAll.indeterminate = count > 0 && count < total;
  }
}

function opMixBarSmall(mix) {
  const ops = Object.entries(mix).filter(([, v]) => v > 0);
  return `<div class="op-mix-bar-sm">${ops.map(([k, v]) =>
    `<div class="op-mix-segment" style="flex:${v};background:${OP_COLORS[k] || '#555'}" title="${OP_LABELS[k]}: ${v}"></div>`
  ).join('')}</div>`;
}

function renderProfiles(container) {
  _profileSelected.clear();
  container.innerHTML = `
    <div class="list-page">
      <div class="list-toolbar">
        <div class="list-toolbar-left">
          <input type="text" class="list-search" id="profile-search"
            placeholder="Search profiles by name or description...">
          <span class="list-select-info"></span>
          <div class="list-bulk-actions">
            <div class="list-divider"></div>
            <button class="btn btn-xs btn-danger" id="profiles-bulk-delete">Delete</button>
          </div>
        </div>
        <div class="list-toolbar-right">
          <button class="btn btn-xs btn-primary" id="new-profile-btn">+ New Profile</button>
        </div>
      </div>
      <div class="list-table-wrap">
        <table class="list-table" id="profiles-table">
          <thead>
            <tr>
              <th class="col-check">
                <input type="checkbox" id="profiles-select-all">
              </th>
              <th>Name</th>
              <th>Cluster</th>
              <th class="text-right">Duration</th>
              <th class="text-right">Workers</th>
              <th class="text-right">Buckets</th>
              <th class="text-right">Agents</th>
              <th>Op Mix</th>
              <th class="col-actions">Actions</th>
            </tr>
          </thead>
          <tbody id="profiles-tbody">
            <tr><td colspan="9" class="list-empty">
              <h3>Loading...</h3></td></tr>
          </tbody>
        </table>
      </div>
      <div id="profiles-pagination"></div>
    </div>`;

  _profilesPage = 1;
  loadProfiles(container);

  const search = container.querySelector('#profile-search');
  if (search) {
    search.addEventListener('input', () => {
      const term = search.value.toLowerCase();
      container.querySelectorAll('#profiles-tbody tr').forEach(row => {
        if (!row.dataset.profileId) return;
        row.style.display =
          row.textContent.toLowerCase().includes(term) ? '' : 'none';
      });
    });
  }

  const selectAll = container.querySelector('#profiles-select-all');
  if (selectAll) {
    selectAll.addEventListener('change', () => {
      _profileSelected.clear();
      if (selectAll.checked) {
        container.querySelectorAll(
          '#profiles-tbody tr[data-profile-id]',
        ).forEach(row => {
          if (row.style.display !== 'none') {
            _profileSelected.add(+row.dataset.profileId);
          }
        });
      }
      updateProfileSelectionUI(container);
    });
  }

  container.querySelector('#profiles-bulk-delete')
    ?.addEventListener('click', async () => {
      if (!_profileSelected.size) return;
      const confirmed = await confirmDelete(
        `${_profileSelected.size} profile(s)`,
      );
      if (!confirmed) return;
      for (const id of _profileSelected) {
        try { await api.profiles.delete(id); } catch (_) {}
      }
      _profileSelected.clear();
      toast('Profiles deleted', 'success');
      loadProfiles(container);
    });

  container.querySelector('#new-profile-btn')
    ?.addEventListener('click', () => renderWizard(container));
}

async function loadProfiles(container) {
  const tbody = container.querySelector('#profiles-tbody');
  try {
    const data = await api.profiles.list(_profilesPage, PROFILES_PER_PAGE);
    const profiles = data.items || data;
    if (!profiles.length) {
      tbody.innerHTML = `<tr><td colspan="9" class="list-empty">
        <h3>No test profiles yet</h3>
        <p>Create your first profile to get started.</p>
      </td></tr>`;
      return;
    }
    tbody.innerHTML = profiles.map(p => {
      const mix = p.config.operation_mix || {};
      const dur = p.config.duration_hours || 1;
      const agentCount = p.agent_ids?.length || 0;
      const hasAgents = agentCount > 0;
      const checked = _profileSelected.has(p.id) ? 'checked' : '';
      const selectedCls = _profileSelected.has(p.id) ? ' row-selected' : '';

      return `<tr data-profile-id="${p.id}" class="${selectedCls}">
        <td class="col-check" onclick="event.stopPropagation()">
          <input type="checkbox" data-check="${p.id}" ${checked}>
        </td>
        <td>
          <div class="cell-primary">${p.name}</div>
          <div class="cell-muted">${p.description || ''}</div>
        </td>
        <td class="cell-secondary">${p.cluster_name || '<span style="color:var(--orange)">None</span>'}</td>
        <td class="text-right cell-mono">${dur}h</td>
        <td class="text-right cell-mono">${p.config.concurrency || 10}</td>
        <td class="text-right cell-mono">${p.config.num_buckets || 10}</td>
        <td class="text-right">
          ${hasAgents
            ? `<span class="agent-count-badge">${agentCount}</span>`
            : '<span style="color:var(--orange);font-size:12px">0</span>'}
        </td>
        <td>${opMixBarSmall(mix)}</td>
        <td class="col-actions" onclick="event.stopPropagation()">
          <div class="row-actions">
            <button class="btn btn-xs btn-success" data-run="${p.id}"
              ${hasAgents ? '' : 'disabled title="Assign agents first"'}>Run</button>
            <button class="btn btn-xs btn-primary" data-edit="${p.id}">Edit</button>
            <button class="btn btn-xs btn-ghost" data-dup="${p.id}">Dup</button>
            <button class="btn btn-xs btn-danger" data-del="${p.id}"
              data-del-name="${p.name}">Del</button>
          </div>
        </td>
      </tr>`;
    }).join('');

    wireProfileTableEvents(container);
    updateProfileSelectionUI(container);

    const pgWrap = container.querySelector('#profiles-pagination');
    if (pgWrap && data.pages) {
      pgWrap.innerHTML = buildPagination(data, () => {});
      wirePagination(pgWrap, (p) => {
        _profilesPage = p;
        _profileSelected.clear();
        loadProfiles(container);
      });
    }
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="9" class="list-empty">
      <p>${err.message}</p></td></tr>`;
  }
}

function wireProfileTableEvents(container) {
  container.querySelectorAll('#profiles-tbody [data-check]').forEach(cb => {
    cb.addEventListener('change', () => {
      const id = +cb.dataset.check;
      if (cb.checked) _profileSelected.add(id);
      else _profileSelected.delete(id);
      updateProfileSelectionUI(container);
    });
  });

  container.querySelectorAll('#profiles-tbody tr[data-profile-id]')
    .forEach(row => {
      row.addEventListener('click', () => {
        window.location.hash = `profile/${row.dataset.profileId}`;
      });
    });

  container.querySelectorAll('#profiles-tbody [data-run]').forEach(b =>
    b.addEventListener('click', async (e) => {
      e.stopPropagation();
      b.disabled = true;
      b.textContent = '...';
      try {
        const result = await api.runs.create({
          profile_id: +b.dataset.run,
        });
        if (result.status === 'queued') {
          toast(`Run #${result.id} queued`, 'info');
        } else {
          toast(`Run #${result.id} launched`, 'success');
        }
      } catch (err) { toast(err.message, 'error'); }
      finally { b.disabled = false; b.textContent = 'Run'; }
    }),
  );

  container.querySelectorAll('#profiles-tbody [data-edit]').forEach(b =>
    b.addEventListener('click', async (e) => {
      e.stopPropagation();
      const profile = await api.profiles.get(b.dataset.edit);
      renderWizard(container, profile);
    }),
  );

  container.querySelectorAll('#profiles-tbody [data-del]').forEach(b =>
    b.addEventListener('click', async (e) => {
      e.stopPropagation();
      const confirmed = await confirmDelete(
        b.dataset.delName || 'this profile',
      );
      if (!confirmed) return;
      await api.profiles.delete(b.dataset.del);
      toast('Profile deleted', 'success');
      loadProfiles(container);
    }),
  );

  container.querySelectorAll('#profiles-tbody [data-dup]').forEach(b =>
    b.addEventListener('click', async (e) => {
      e.stopPropagation();
      const p = await api.profiles.get(b.dataset.dup);
      await api.profiles.create({
        name: p.name + ' (copy)', description: p.description,
        config: p.config, agent_ids: p.agent_ids || [],
        cluster_id: p.cluster_id || null,
      });
      toast('Profile duplicated', 'success');
      loadProfiles(container);
    }),
  );
}

const STEPS = ['Target', 'Workload', 'Advanced', 'Agents', 'Review'];

function renderWizard(container, editProfile = null) {
  const cfg = editProfile?.config || {};
  const mix = cfg.operation_mix || {put_object:40,get_object:30,head_object:5,copy_object:5,list_objects:10,delete_object:10,multipart_upload:0};
  const existingAgentIds = editProfile?.agent_ids || [];
  const existingClusterId = editProfile?.cluster_id || '';
  let currentStep = 0;

  container.innerHTML = `
    <div class="flex items-center justify-between mb-16">
      <button class="btn btn-ghost btn-sm" id="back-to-list">&larr; Back to profiles</button>
      <h2 style="font-size:15px;font-weight:600">${editProfile ? 'Edit' : 'New'} Profile</h2>
      <div></div>
    </div>
    <div class="stepper" id="stepper">
      ${STEPS.map((s, i) => `<div class="step ${i===0?'active':''}" data-step="${i}"><span class="step-num">${i+1}</span>${s}</div>`).join('')}
    </div>
    <form id="wiz-form">
      <div class="step-body active" data-body="0">
        <div class="card"><div class="card-title">Target Cluster</div>
        <div class="form-grid">
          <div class="field" style="grid-column:1/-1">
            <label>Select Cluster *</label>
            <div class="flex gap-8 items-center">
              <select name="cluster_id" id="wiz-cluster-select" style="flex:1">
                <option value="">Loading clusters...</option>
              </select>
              <button type="button" class="btn btn-sm btn-ghost" id="wiz-new-cluster">+ New Cluster</button>
            </div>
          </div>
          <div id="wiz-cluster-summary" style="grid-column:1/-1"></div>
        </div></div>
      </div>
      <div class="step-body" data-body="1">
        <div class="card"><div class="card-title">S3 Operation Mix</div>
        <div id="mix-vis">${opMixBar(mix)}</div>
        <div class="form-grid mt-16">
          ${Object.entries(mix).map(([k,v]) => `<div class="slider-group"><div class="slider-label-row"><span class="slider-label">${OP_LABELS[k]||k}</span><span class="slider-value" data-sv="${k}">${v}</span></div><input type="range" name="${k}" min="0" max="100" value="${v}" data-op></div>`).join('')}
        </div></div>
        <div class="card mt-16"><div class="card-title">Workload Parameters</div>
        <div class="form-grid">
          <div class="field"><label>Concurrency</label><input type="number" name="concurrency" min="1" max="500" value="${cfg.concurrency||10}"></div>
          <div class="field"><label>Duration (hours)</label><input type="number" name="duration_hours" step="0.5" min="0.01" value="${cfg.duration_hours||1}"></div>
          <div class="field"><label>Number of Buckets</label><input type="number" name="num_buckets" min="1" value="${cfg.num_buckets||10}"></div>
          <div class="field"><label>Ramp-Up Period (secs)</label><input type="number" name="ramp_up_secs" min="0" value="${cfg.ramp_up_secs||0}" placeholder="0 = instant start"></div>
          <div class="field"><label>Think Time (ms)</label><input type="number" name="think_time_ms" min="0" value="${cfg.think_time_ms||0}" placeholder="0 = no delay"></div>
          <div class="field"><label>Report Interval (secs)</label><input type="number" name="report_interval_secs" min="1" value="${cfg.report_interval_secs||10}"></div>
        </div></div>
      </div>
      <div class="step-body" data-body="2">
        <div class="card"><div class="card-title">Object Sizes</div>
        <div class="form-grid">
          <div class="field"><label>Min Size (MB)</label><input type="number" name="object_min_size_mb" step="0.001" min="0.001" value="${cfg.object_min_size_mb||0.1}"></div>
          <div class="field"><label>Max Size (MB)</label><input type="number" name="object_max_size_mb" step="0.1" min="0.001" value="${cfg.object_max_size_mb||64}"></div>
          <div class="field"><label>Multipart Threshold (MB)</label><input type="number" name="multipart_threshold_mb" step="1" value="${cfg.multipart_threshold_mb||50}"></div>
          <div class="field"><label>Multipart Chunk (MB)</label><input type="number" name="multipart_chunk_mb" step="1" value="${cfg.multipart_chunk_mb||10}"></div>
        </div></div>
        <div class="card mt-16"><div class="card-title">Naming</div>
        <div class="form-grid">
          <div class="field"><label>Profile Name</label><input name="name" required value="${editProfile?.name||''}" placeholder="longevity-24h-mixed"></div>
          <div class="field"><label>Description</label><input name="description" value="${editProfile?.description||''}"></div>
          <div class="field"><label>Bucket Prefix</label><input name="bucket_prefix" value="${cfg.bucket_prefix||'nuload'}"></div>
          <div class="field"><label>Object Prefix</label><input name="object_prefix" value="${cfg.object_prefix||'NuLoadObj_'}"></div>
        </div></div>
      </div>
      <div class="step-body" data-body="3">
        <div class="card"><div class="card-title">Assign Agents</div>
        <p class="text-sm text-muted" style="margin-bottom:12px">
          Select which agents this profile will run on. Runs are auto-queued if agents are busy.
        </p>
        <input type="text" class="search-bar" id="wiz-agent-search"
          placeholder="Search agents by host, label, or group...">
        <div id="wiz-agent-list" class="agent-checkbox-list">
          <div class="text-muted text-sm" style="padding:8px">Loading agents...</div>
        </div>
        </div>
      </div>
      <div class="step-body" data-body="4">
        <div class="card" id="review-card"><div class="card-title">Review Configuration</div><div id="review-body"></div></div>
      </div>
      <div class="step-actions">
        <button type="button" class="btn btn-ghost" id="wiz-prev" disabled>&larr; Previous</button>
        <div class="flex gap-8">
          <button type="button" class="btn btn-primary" id="wiz-next">Next &rarr;</button>
          <button type="button" class="btn btn-success" id="wiz-save" style="display:none">${editProfile?'Update':'Save'} Profile</button>
        </div>
      </div>
    </form>`;

  const form = container.querySelector('#wiz-form');
  const steps = container.querySelectorAll('.step');
  const bodies = container.querySelectorAll('.step-body');
  const prevBtn = container.querySelector('#wiz-prev');
  const nextBtn = container.querySelector('#wiz-next');
  const saveBtn = container.querySelector('#wiz-save');

  function goStep(n) {
    currentStep = n;
    steps.forEach((s, i) => { s.classList.toggle('active', i===n); s.classList.toggle('completed', i<n); });
    bodies.forEach((b, i) => b.classList.toggle('active', i===n));
    prevBtn.disabled = n===0;
    nextBtn.style.display = n===STEPS.length-1 ? 'none' : '';
    saveBtn.style.display = n===STEPS.length-1 ? '' : 'none';
    if (n === 3) loadAgentStep();
    if (n === STEPS.length-1) fillReview();
  }

  steps.forEach(s => s.addEventListener('click', () => goStep(+s.dataset.step)));
  prevBtn.addEventListener('click', () => goStep(Math.max(0, currentStep-1)));
  nextBtn.addEventListener('click', () => goStep(Math.min(STEPS.length-1, currentStep+1)));

  form.querySelectorAll('[data-op]').forEach(sl => {
    sl.addEventListener('input', () => {
      container.querySelector(`[data-sv="${sl.name}"]`).textContent = sl.value;
      const mixObj = {};
      form.querySelectorAll('[data-op]').forEach(s => mixObj[s.name] = +s.value);
      container.querySelector('#mix-vis').innerHTML = opMixBar(mixObj);
    });
  });

  container.querySelector('#back-to-list').addEventListener('click', () => renderProfiles(container));

  const clusterSelect = container.querySelector('#wiz-cluster-select');
  const clusterSummary = container.querySelector('#wiz-cluster-summary');
  let _clusterCache = {};

  (async function loadClusterDropdown() {
    try {
      const clData = await api.clusters.list(1, 100);
      const clusters = clData.items || clData;
      _clusterCache = {};
      clusters.forEach(c => { _clusterCache[c.id] = c; });
      clusterSelect.innerHTML = '<option value="">-- Select a cluster --</option>' +
        clusters.map(c => {
          const ep = c.config?.endpoints?.[0] || '';
          return `<option value="${c.id}" ${c.id === +existingClusterId ? 'selected' : ''}>${c.name}${ep ? ` (${ep})` : ''}</option>`;
        }).join('');
      updateClusterSummary();
    } catch (err) {
      clusterSelect.innerHTML = `<option value="">Failed to load clusters</option>`;
    }
  })();

  function updateClusterSummary() {
    const cid = +clusterSelect.value;
    const cluster = _clusterCache[cid];
    if (!cluster) {
      clusterSummary.innerHTML = '<p class="text-muted text-sm">Select a cluster to see its configuration.</p>';
      return;
    }
    const c = cluster.config || {};
    clusterSummary.innerHTML = `
      <div style="background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:12px;margin-top:4px">
        <div style="font-weight:600;font-size:13px;margin-bottom:8px">${cluster.name}</div>
        <div class="form-grid" style="font-size:12px;gap:4px 12px">
          <div><span class="text-muted">Endpoints:</span> <span class="font-mono">${(c.endpoints || []).join(', ') || 'none'}</span></div>
          <div><span class="text-muted">SSL:</span> ${c.use_ssl !== false ? 'Yes' : 'No'}</div>
          <div><span class="text-muted">Access Key:</span> ${c.access_key ? c.access_key.slice(0, 8) + '...' : 'not set'}</div>
          <div><span class="text-muted">PC/PE IPs:</span> ${(c.cluster_ips || []).join(', ') || 'none'}</div>
        </div>
      </div>`;
  }
  clusterSelect.addEventListener('change', updateClusterSummary);

  container.querySelector('#wiz-new-cluster').addEventListener('click', () => {
    window.open('#clusters', '_blank');
    toast('Create a cluster in the Clusters page, then return here and refresh', 'info');
  });

  let _agentsLoaded = false;

  async function loadAgentStep() {
    if (_agentsLoaded) return;
    const listEl = container.querySelector('#wiz-agent-list');
    const searchEl = container.querySelector('#wiz-agent-search');
    try {
      const fleet = await api.agents.fleetStatus();
      const enriched = fleet.map(a => {
        const live = a.live_status || {};
        const reachable = !!a.live_status;
        const state = reachable ? (live.state || 'unknown') : 'offline';
        return { ...a, _state: state, _runId: live.run_id || null };
      });

      if (!enriched.length) {
        listEl.innerHTML = '<div class="text-muted text-sm" style="padding:8px">No agents registered</div>';
        _agentsLoaded = true;
        return;
      }

      const groups = {};
      for (const a of enriched) {
        const g = a.group_name || '';
        if (!groups[g]) groups[g] = [];
        groups[g].push(a);
      }
      const sortedGroups = Object.keys(groups).sort((a, b) => {
        if (a === '') return 1;
        if (b === '') return -1;
        return a.localeCompare(b);
      });
      const namedGroups = sortedGroups.filter(g => g !== '');

      let html = `<div class="launch-group-btns">
        <button type="button" class="btn btn-xs btn-ghost" data-select-idle>Idle Only</button>
        <button type="button" class="btn btn-xs btn-ghost" data-select-all>All</button>
        <button type="button" class="btn btn-xs btn-ghost" data-select-none>None</button>
        ${namedGroups.map(g =>
          `<button type="button" class="btn btn-xs btn-ghost" data-select-group="${g}">${g}</button>`
        ).join('')}
      </div>`;

      for (const gName of sortedGroups) {
        const label = gName || 'Ungrouped';
        if (sortedGroups.length > 1 || gName !== '') {
          html += `<div class="launch-group-label">${label}</div>`;
        }
        for (const a of groups[gName]) {
          const groupTag = a.group_name
            ? `<span class="agent-group-badge" style="font-size:9px;padding:1px 6px">${a.group_name}</span>`
            : '';
          const isIdle = a._state === 'idle' || a._state === 'failed';
          const isBusy = a._state === 'running' || a._state === 'initializing';
          const isOffline = !isIdle && !isBusy;
          const dotClass = isIdle ? 'status-dot-idle'
            : isBusy ? 'status-dot-busy' : 'status-dot-offline';
          const checked = existingAgentIds.includes(a.id) ? 'checked' : '';
          const runLink = isBusy && a._runId
            ? `<a href="#run/${a._runId}" class="launch-run-link" onclick="event.stopPropagation()">Run #${a._runId}</a>`
            : '';
          const stateLabel = isBusy ? 'Busy' : isOffline ? 'Offline' : '';
          html += `<label class="agent-check-item"
            data-group="${a.group_name || ''}" data-search-text="${a.host}:${a.port} ${a.label || ''} ${a.group_name || ''}">
            <input type="checkbox" name="wiz_agent_ids" value="${a.id}" ${checked}>
            <span class="status-dot ${dotClass}"></span>
            <span class="font-mono">${a.host}:${a.port}</span>
            <span class="text-muted text-sm">${a.label || ''}</span>
            ${groupTag}
            ${stateLabel ? `<span class="text-muted text-sm">${stateLabel}</span>` : ''}
            ${runLink}
          </label>`;
        }
      }
      listEl.innerHTML = html;

      listEl.querySelectorAll('[data-select-idle]').forEach(b =>
        b.addEventListener('click', () => {
          listEl.querySelectorAll('input[type="checkbox"]').forEach(cb => {
            const item = cb.closest('.agent-check-item');
            const dot = item?.querySelector('.status-dot');
            cb.checked = dot?.classList.contains('status-dot-idle') || false;
          });
        })
      );
      listEl.querySelectorAll('[data-select-all]').forEach(b =>
        b.addEventListener('click', () => {
          listEl.querySelectorAll('input[type="checkbox"]')
            .forEach(cb => { cb.checked = true; });
        })
      );
      listEl.querySelectorAll('[data-select-none]').forEach(b =>
        b.addEventListener('click', () => {
          listEl.querySelectorAll('input[type="checkbox"]')
            .forEach(cb => { cb.checked = false; });
        })
      );
      listEl.querySelectorAll('[data-select-group]').forEach(b =>
        b.addEventListener('click', () => {
          const g = b.dataset.selectGroup;
          listEl.querySelectorAll('input[type="checkbox"]')
            .forEach(cb => { cb.checked = false; });
          listEl.querySelectorAll(`[data-group="${g}"] input[type="checkbox"]`)
            .forEach(cb => { cb.checked = true; });
        })
      );

      if (searchEl) {
        searchEl.addEventListener('input', () => {
          const term = searchEl.value.toLowerCase();
          listEl.querySelectorAll('.agent-check-item').forEach(item => {
            const text = (item.dataset.searchText || '').toLowerCase();
            item.style.display = text.includes(term) ? '' : 'none';
          });
        });
      }

      _agentsLoaded = true;
    } catch (err) {
      listEl.innerHTML = `<div class="text-muted text-sm" style="padding:8px">Failed to load agents: ${err.message}</div>`;
    }
  }

  function getSelectedAgentIds() {
    const cbs = container.querySelectorAll('input[name="wiz_agent_ids"]:checked');
    return [...cbs].map(cb => +cb.value);
  }

  function buildPayload() {
    const fd = new FormData(form);
    const cid = +fd.get('cluster_id') || null;
    return {
      name: fd.get('name'), description: fd.get('description')||'',
      cluster_id: cid,
      config: {
        bucket_prefix: fd.get('bucket_prefix')||'nuload', object_prefix: fd.get('object_prefix')||'NuLoadObj_',
        concurrency: +fd.get('concurrency')||10, duration_hours: +fd.get('duration_hours')||1, num_buckets: +fd.get('num_buckets')||10,
        operation_mix: {put_object:+fd.get('put_object'),get_object:+fd.get('get_object'),head_object:+fd.get('head_object'),copy_object:+fd.get('copy_object'),list_objects:+fd.get('list_objects'),delete_object:+fd.get('delete_object'),multipart_upload:+fd.get('multipart_upload')},
        object_min_size_mb: +fd.get('object_min_size_mb')||0.1, object_max_size_mb: +fd.get('object_max_size_mb')||64,
        multipart_threshold_mb: +fd.get('multipart_threshold_mb')||50, multipart_chunk_mb: +fd.get('multipart_chunk_mb')||10,
        ramp_up_secs: +fd.get('ramp_up_secs')||0,
        think_time_ms: +fd.get('think_time_ms')||0,
        report_interval_secs: +fd.get('report_interval_secs')||10,
      },
      agent_ids: getSelectedAgentIds(),
    };
  }

  function fillReview() {
    const p = buildPayload();
    const c = p.config;
    const agentCount = p.agent_ids.length;
    const cluster = _clusterCache[p.cluster_id];
    const clusterLabel = cluster
      ? `<a href="#cluster/${cluster.id}" style="color:var(--accent)">${cluster.name}</a>`
      : '<span style="color:var(--orange)">None selected</span>';
    const epLabel = cluster?.config?.endpoints?.join(', ') || 'from cluster';
    container.querySelector('#review-body').innerHTML = `
      <div class="form-grid">
        <div><strong>Name:</strong> ${p.name||'<em>unnamed</em>'}</div>
        <div><strong>Cluster:</strong> ${clusterLabel}</div>
        <div><strong>Endpoints:</strong> ${epLabel}</div>
        <div><strong>Concurrency:</strong> ${c.concurrency}</div>
        <div><strong>Duration:</strong> ${c.duration_hours}h</div>
        <div><strong>Buckets:</strong> ${c.num_buckets}</div>
        <div><strong>Object Size:</strong> ${c.object_min_size_mb} - ${c.object_max_size_mb} MB</div>
        <div><strong>Ramp-Up:</strong> ${c.ramp_up_secs || 0}s</div>
        <div><strong>Think Time:</strong> ${c.think_time_ms || 0}ms</div>
        <div><strong>Report Interval:</strong> ${c.report_interval_secs || 10}s</div>
        <div><strong>Agents:</strong> ${agentCount > 0 ? agentCount + ' selected' : '<span style="color:var(--orange)">None selected</span>'}</div>
      </div>
      ${opMixBar(c.operation_mix)}`;
  }

  saveBtn.addEventListener('click', async () => {
    try {
      const payload = buildPayload();
      if (!payload.name) { toast('Profile name required', 'error'); return; }
      if (editProfile) { await api.profiles.update(editProfile.id, payload); toast('Profile updated', 'success'); }
      else { await api.profiles.create(payload); toast('Profile created', 'success'); }
      renderProfiles(container);
    } catch (err) { toast(err.message, 'error'); }
  });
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

async function renderProfileDetail(container, profileId) {
  container.innerHTML = '<div class="empty-state"><h3>Loading profile...</h3></div>';
  let profile;
  try {
    profile = await api.profiles.get(profileId);
  } catch (err) {
    container.innerHTML = `<div class="empty-state"><h3>Error</h3><p>${err.message}</p></div>`;
    return;
  }

  const cfg = profile.config || {};
  const mix = cfg.operation_mix || {};
  const agentIds = profile.agent_ids || [];
  const dur = cfg.duration_hours || 1;

  let clusterInfo = null;
  if (profile.cluster_id) {
    try { clusterInfo = await api.clusters.get(profile.cluster_id); } catch (_) {}
  }
  const clusterCfg = clusterInfo?.config || {};
  const endpoints = clusterCfg.endpoints || cfg.endpoints || [];
  const clusterLabel = clusterInfo
    ? `<a href="#cluster/${clusterInfo.id}" style="color:var(--accent)">${clusterInfo.name}</a>`
    : '<span class="text-muted">None</span>';

  let runsHTML = '<div class="text-muted text-sm">Loading run history...</div>';

  container.innerHTML = `
    <div class="rd-page">
      <div class="rd-header">
        <div class="rd-header-top">
          <button class="btn btn-ghost btn-sm" id="pd-back">
            <svg viewBox="0 0 20 20" width="16" height="16"><path d="M12 4l-6 6 6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
            All Profiles
          </button>
          <div class="rd-actions">
            <button class="btn btn-xs btn-primary" id="pd-edit">Edit</button>
            <button class="btn btn-xs btn-success" id="pd-run" ${agentIds.length ? '' : 'disabled title="Assign agents first"'}>Run</button>
            <button class="btn btn-xs btn-ghost" id="pd-dup">Duplicate</button>
            <button class="btn btn-xs btn-danger" id="pd-del">Delete</button>
          </div>
        </div>
        <div class="rd-title-row">
          <div>
            <h2 class="rd-title">${profile.name}</h2>
            <div class="rd-subtitle">${profile.description || 'No description'} &nbsp;&middot;&nbsp; Created: ${profile.created_at || '—'}</div>
          </div>
          <span class="badge badge-idle" style="font-size:13px;padding:5px 14px">${dur}h</span>
        </div>
      </div>

      <div class="rd-section">
        <h3 class="rd-section-title">Cluster</h3>
        <div class="form-grid" style="gap:8px 24px">
          <div><span class="text-muted">Cluster:</span> ${clusterLabel}</div>
          <div><span class="text-muted">Endpoints:</span> <span class="font-mono">${endpoints.join(', ') || 'none'}</span></div>
          <div><span class="text-muted">SSL:</span> ${(clusterCfg.use_ssl ?? cfg.use_ssl) !== false ? 'Yes' : 'No'}</div>
          <div><span class="text-muted">PC/PE IPs:</span> ${(clusterCfg.cluster_ips || cfg.cluster_ips || []).join(', ') || '—'}</div>
        </div>
      </div>

      <div class="rd-section">
        <h3 class="rd-section-title">Operation Mix</h3>
        ${opMixBar(mix)}
        <div class="rd-mix-legend" style="margin-top:8px">
          ${Object.entries(mix).filter(([,v]) => v > 0).map(([k, v]) => {
            const total = Object.values(mix).reduce((s, x) => s + x, 0) || 1;
            return `<div class="rd-legend-item">
              <span class="rd-legend-dot" style="background:${OP_COLORS[k] || '#555'}"></span>
              ${OP_LABELS[k] || k} <span class="text-muted">${Math.round(v / total * 100)}%</span>
            </div>`;
          }).join('')}
        </div>
      </div>

      <div class="rd-section">
        <h3 class="rd-section-title">Configuration</h3>
        <div class="form-grid" style="gap:8px 24px">
          <div><span class="text-muted">Concurrency:</span> <strong>${cfg.concurrency || 10}</strong> workers</div>
          <div><span class="text-muted">Duration:</span> <strong>${dur}</strong> hours</div>
          <div><span class="text-muted">Buckets:</span> <strong>${cfg.num_buckets || 10}</strong></div>
          <div><span class="text-muted">Object Size:</span> <strong>${cfg.object_min_size_mb || 0.1}</strong> — <strong>${cfg.object_max_size_mb || 64}</strong> MB</div>
          <div><span class="text-muted">Bucket Prefix:</span> <code>${cfg.bucket_prefix || 'nuload'}</code></div>
          <div><span class="text-muted">Object Prefix:</span> <code>${cfg.object_prefix || 'NuLoadObj_'}</code></div>
          <div><span class="text-muted">Ramp-Up:</span> ${cfg.ramp_up_secs || 0}s</div>
          <div><span class="text-muted">Think Time:</span> ${cfg.think_time_ms || 0}ms</div>
          <div><span class="text-muted">Report Interval:</span> ${cfg.report_interval_secs || 10}s</div>
          <div><span class="text-muted">Multipart Threshold:</span> ${cfg.multipart_threshold_mb || 50} MB</div>
          <div><span class="text-muted">Multipart Chunk:</span> ${cfg.multipart_chunk_mb || 10} MB</div>
        </div>
      </div>

      <div class="rd-section">
        <h3 class="rd-section-title">Assigned Agents <span style="font-size:12px;color:var(--text-muted);text-transform:none;letter-spacing:0">${agentIds.length} agent${agentIds.length !== 1 ? 's' : ''}</span></h3>
        <div id="pd-agent-list">${agentIds.length ? 'Loading...' : '<span class="text-muted">No agents assigned</span>'}</div>
      </div>

      <div class="rd-section">
        <h3 class="rd-section-title">Run History</h3>
        <div id="pd-runs">${runsHTML}</div>
      </div>
    </div>`;

  container.querySelector('#pd-back').addEventListener('click', () => {
    window.location.hash = 'designer';
  });
  container.querySelector('#pd-edit').addEventListener('click', async () => {
    const p = await api.profiles.get(profileId);
    renderWizard(container, p);
  });
  container.querySelector('#pd-run').addEventListener('click', async () => {
    const btn = container.querySelector('#pd-run');
    btn.disabled = true;
    btn.textContent = 'Starting...';
    try {
      const result = await api.runs.create({ profile_id: profileId });
      if (result.status === 'queued') {
        toast(`Run #${result.id} queued`, 'info');
      } else {
        toast(`Run #${result.id} launched`, 'success');
      }
      window.location.hash = `run/${result.id}`;
    } catch (err) { toast(err.message, 'error'); }
    finally { btn.disabled = false; btn.textContent = 'Run'; }
  });
  container.querySelector('#pd-dup').addEventListener('click', async () => {
    await api.profiles.create({
      name: profile.name + ' (copy)', description: profile.description,
      config: profile.config, agent_ids: profile.agent_ids || [],
      cluster_id: profile.cluster_id || null,
    });
    toast('Profile duplicated', 'success');
    window.location.hash = 'designer';
  });
  container.querySelector('#pd-del').addEventListener('click', async () => {
    const confirmed = await confirmDelete(profile.name);
    if (!confirmed) return;
    await api.profiles.delete(profileId);
    toast('Profile deleted', 'success');
    window.location.hash = 'designer';
  });

  if (agentIds.length) {
    try {
      const fleet = await api.agents.fleetStatus();
      const assigned = fleet.filter(a => agentIds.includes(a.id));
      const agentEl = container.querySelector('#pd-agent-list');
      agentEl.innerHTML = assigned.map(a => {
        const ls = a.live_status || {};
        const state = ls.state || 'offline';
        const cls = state === 'running' || state === 'initializing' ? 'running'
          : state === 'idle' ? 'completed' : 'offline';
        const label = state === 'running' || state === 'initializing' ? 'busy'
          : a.status === 'online' ? 'idle' : 'offline';
        return `<div class="agent-card-compact" data-agent-id="${a.id}" style="margin-bottom:4px">
          <div class="agent-compact-left">
            <span class="agent-status-dot agent-status-${cls}"></span>
            <span class="agent-compact-host font-mono">${a.host}:${a.port}</span>
            <span class="agent-compact-label">${a.label || ''}</span>
          </div>
          <span class="badge badge-${cls}" style="font-size:10px;padding:2px 8px">${label}</span>
        </div>`;
      }).join('') || '<span class="text-muted">Agents not found</span>';
      agentEl.querySelectorAll('[data-agent-id]').forEach(card => {
        card.style.cursor = 'pointer';
        card.addEventListener('click', () => {
          window.location.hash = `agent/${card.dataset.agentId}`;
        });
      });
    } catch (_) {}
  }

  try {
    const runsData = await api.runs.list(1, 100);
    const allRuns = runsData.items || runsData;
    const profileRuns = allRuns.filter(r => r.profile_id === profileId)
      .sort((a, b) => b.id - a.id).slice(0, 20);
    const runsEl = container.querySelector('#pd-runs');
    if (!profileRuns.length) {
      runsEl.innerHTML = '<span class="text-muted">No runs yet for this profile</span>';
    } else {
      runsEl.innerHTML = `<div class="rd-table-wrap"><table class="data-table">
        <thead><tr>
          <th>Run</th><th>Status</th><th>Agents</th><th>Ops</th><th>Errors</th><th>Data Written</th><th>Elapsed</th><th>Started</th>
        </tr></thead>
        <tbody>${profileRuns.map(r => {
          const rep = r.last_report || {};
          let totalOps = 0, totalFail = 0;
          if (typeof rep.total_ops === 'number') {
            totalOps = rep.total_ops;
            totalFail = rep.total_fail || 0;
          } else if (rep.operations) {
            Object.values(rep.operations).forEach(o => { totalOps += o.total || 0; totalFail += o.fail || 0; });
          }
          const elapsed = rep.elapsed_secs || 0;
          const bw = rep.bytes_written || 0;
          return `<tr style="cursor:pointer" data-run-id="${r.id}">
            <td><strong>#${r.id}</strong></td>
            <td><span class="badge badge-${r.status}">${r.status}</span></td>
            <td>${r.agent_ids?.length || 1}</td>
            <td class="text-right font-mono">${fmtNumber(totalOps)}</td>
            <td class="text-right" style="color:${totalFail > 0 ? 'var(--red)' : 'inherit'}">${fmtNumber(totalFail)}</td>
            <td class="text-right">${fmtBytes(bw)}</td>
            <td class="text-right">${fmtDuration(elapsed)}</td>
            <td>${r.started_at ? r.started_at.replace('T', ' ').slice(0, 19) : '—'}</td>
          </tr>`;
        }).join('')}</tbody>
      </table></div>`;
      runsEl.querySelectorAll('[data-run-id]').forEach(row => {
        row.addEventListener('click', () => {
          window.location.hash = `run/${row.dataset.runId}`;
        });
      });
    }
  } catch (_) {}
}

export function mountDesigner(root) {
  renderProfiles(root);
}

export function mountProfileDetail(root, profileId) {
  renderProfileDetail(root, profileId);
}

export function setDesignerActions(bar) {
  bar.innerHTML = '';
}
