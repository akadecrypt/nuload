import { api, toast, confirmDelete } from './api.js';

const STEP_TYPES = {
  create_bucket:        { label: 'Create Bucket',       cat: 'bucket',  color: '#22a7f0', icon: '＋' },
  delete_bucket:        { label: 'Delete Bucket',       cat: 'bucket',  color: '#ff5630', icon: '✕' },
  head_bucket:          { label: 'Head Bucket',         cat: 'bucket',  color: '#8777d9', icon: '?' },
  put_bucket_policy:    { label: 'Put Bucket Policy',   cat: 'bucket',  color: '#ffab00', icon: '🔒' },
  delete_bucket_policy: { label: 'Delete Bucket Policy',cat: 'bucket',  color: '#ff8b6a', icon: '🔓' },
  put_objects:          { label: 'Put Object(s)',       cat: 'object',  color: '#22a7f0', icon: '↑' },
  get_object:           { label: 'Get Object',          cat: 'object',  color: '#36b37e', icon: '↓' },
  head_object:          { label: 'Head Object',         cat: 'object',  color: '#8777d9', icon: '?' },
  copy_object:          { label: 'Copy Object',         cat: 'object',  color: '#ffab00', icon: '⧉' },
  delete_object:        { label: 'Delete Object',       cat: 'object',  color: '#ff5630', icon: '✕' },
  list_objects:         { label: 'List Objects',        cat: 'object',  color: '#6554c0', icon: '☰' },
  multipart_upload:     { label: 'Multipart Upload',    cat: 'object',  color: '#00b8d9', icon: '⇈' },
  wait:                 { label: 'Wait / Delay',        cat: 'utility', color: '#505f79', icon: '⏱' },
  log:                  { label: 'Log Message',         cat: 'utility', color: '#505f79', icon: '📝' },
  verify_bucket_exists: { label: 'Verify Bucket Exists',cat: 'verify',  color: '#36b37e', icon: '✓' },
  verify_object_exists: { label: 'Verify Object Exists',cat: 'verify',  color: '#36b37e', icon: '✓' },
  verify_object_count:  { label: 'Verify Object Count', cat: 'verify',  color: '#36b37e', icon: '#' },
  verify_access_denied: { label: 'Verify Access Denied',cat: 'verify',  color: '#ff5630', icon: '⊘' },
};

const PARAM_DEFS = {
  create_bucket:        [{ key:'bucket_name', label:'Bucket Name', type:'text', required:true }],
  delete_bucket:        [{ key:'bucket_name', label:'Bucket Name', type:'text', required:true }, { key:'force', label:'Force (delete objects)', type:'checkbox' }],
  head_bucket:          [{ key:'bucket_name', label:'Bucket Name', type:'text', required:true }],
  put_bucket_policy:    [{ key:'bucket_name', label:'Bucket Name', type:'text', required:true }, { key:'policy', label:'Policy JSON', type:'textarea' }],
  delete_bucket_policy: [{ key:'bucket_name', label:'Bucket Name', type:'text', required:true }],
  put_objects:          [{ key:'bucket_name', label:'Bucket Name', type:'text', required:true }, { key:'count', label:'Object Count', type:'number', def:10 }, { key:'prefix', label:'Key Prefix', type:'text', def:'wf_obj_' }, { key:'size_min_mb', label:'Min Size (MB)', type:'number', def:0.01, step:0.001 }, { key:'size_max_mb', label:'Max Size (MB)', type:'number', def:1, step:0.1 }],
  get_object:           [{ key:'bucket_name', label:'Bucket Name', type:'text', required:true }, { key:'key', label:'Object Key', type:'text', required:true }],
  head_object:          [{ key:'bucket_name', label:'Bucket Name', type:'text', required:true }, { key:'key', label:'Object Key', type:'text', required:true }],
  copy_object:          [{ key:'bucket_name', label:'Bucket Name', type:'text', required:true }, { key:'source_key', label:'Source Key', type:'text', required:true }, { key:'dest_key', label:'Dest Key (blank=random)', type:'text' }],
  delete_object:        [{ key:'bucket_name', label:'Bucket Name', type:'text', required:true }, { key:'key', label:'Object Key', type:'text', required:true }],
  list_objects:         [{ key:'bucket_name', label:'Bucket Name', type:'text', required:true }, { key:'prefix', label:'Prefix Filter', type:'text' }, { key:'max_keys', label:'Max Keys', type:'number', def:1000 }],
  multipart_upload:     [{ key:'bucket_name', label:'Bucket Name', type:'text', required:true }, { key:'size_mb', label:'Total Size (MB)', type:'number', def:50 }, { key:'chunk_mb', label:'Chunk Size (MB)', type:'number', def:10 }, { key:'prefix', label:'Key Prefix', type:'text', def:'mpu_' }],
  wait:                 [{ key:'seconds', label:'Wait Seconds', type:'number', def:5 }],
  log:                  [{ key:'message', label:'Log Message', type:'text' }],
  verify_bucket_exists: [{ key:'bucket_name', label:'Bucket Name', type:'text', required:true }],
  verify_object_exists: [{ key:'bucket_name', label:'Bucket Name', type:'text', required:true }, { key:'key', label:'Object Key', type:'text', required:true }],
  verify_object_count:  [{ key:'bucket_name', label:'Bucket Name', type:'text', required:true }, { key:'prefix', label:'Prefix', type:'text' }, { key:'expected_count', label:'Expected Count', type:'number', def:0 }],
  verify_access_denied: [{ key:'bucket_name', label:'Bucket Name', type:'text', required:true }, { key:'operation', label:'Operation', type:'select', options:['get_object','put_object','delete_object','list_objects'], def:'get_object' }, { key:'key', label:'Object Key', type:'text', def:'test-key' }],
};

const CATS = [
  { id: 'bucket', label: 'S3 Bucket' },
  { id: 'object', label: 'S3 Object' },
  { id: 'utility', label: 'Utility' },
  { id: 'verify', label: 'Verification' },
];

let _steps = [];
let _selectedIdx = -1;
let _editingWf = null;
let _dragIdx = -1;
let _pollTimer = null;

function uid() {
  return 'step_' + Math.random().toString(36).slice(2, 10);
}

function renderList(container) {
  container.innerHTML = `
    <input type="text" class="search-bar" id="wf-search"
      placeholder="Search workflows by name or description...">
    <div class="card-grid" id="wf-list-grid">
      <div class="empty-state"><h3>Loading workflows...</h3></div>
    </div>`;
  loadList(container);

  const searchInput = container.querySelector('#wf-search');
  if (searchInput) {
    searchInput.addEventListener('input', () => {
      const term = searchInput.value.toLowerCase();
      container.querySelectorAll('.profile-card').forEach(card => {
        card.style.display = card.textContent.toLowerCase().includes(term) ? '' : 'none';
      });
    });
  }
}

async function loadList(container) {
  const grid = container.querySelector('#wf-list-grid');
  try {
    const workflows = await api.workflows.list();
    if (!workflows.length) {
      grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1">
        <h3>No workflows yet</h3>
        <p>Create a workflow to design sequential S3 test scenarios.</p>
      </div>`;
      return;
    }
    grid.innerHTML = workflows.map(wf => {
      const stepCount = wf.steps?.length || 0;
      const badge = wf.status === 'running' ? 'badge-running'
        : wf.status === 'completed' ? 'badge-completed'
        : wf.status === 'failed' ? 'badge-failed'
        : 'badge-idle';
      const lastResult = wf.last_result || {};
      const stepResults = lastResult.steps || [];
      const passedCount = stepResults.filter(r => r.status === 'passed').length;
      const failedCount = stepResults.filter(r => r.status === 'failed').length;
      const totalMs = stepResults.reduce((s, r) => s + (r.elapsed_ms || 0), 0);
      const elapsed = totalMs > 0 ? `${(totalMs / 1000).toFixed(1)}s` : '';
      const agentHost = lastResult.agent_host || '';

      const stepMeta = stepResults.length
        ? `<span class="card-meta-item" style="color:var(--green)">${passedCount} passed</span>
           ${failedCount ? `<span class="card-meta-item" style="color:var(--red)">${failedCount} failed</span>` : ''}
           ${elapsed ? `<span class="card-meta-item">${elapsed}</span>` : ''}`
        : '';

      const opTypes = {};
      for (const step of (wf.steps || [])) {
        const meta = STEP_TYPES[step.type];
        if (meta) opTypes[step.type] = (opTypes[step.type] || 0) + 1;
      }
      const opSummary = Object.entries(opTypes).map(([type, count]) => {
        const meta = STEP_TYPES[type];
        return `<span style="background:${meta.color};color:#fff;padding:1px 5px;border-radius:3px;font-size:10px;font-weight:600">${meta.icon} ${count}</span>`;
      }).join(' ');

      return `<div class="profile-card" data-id="${wf.id}" style="cursor:pointer">
        <div class="flex justify-between items-center">
          <div class="card-name">${wf.name}</div>
          <span class="badge ${badge}">${wf.status}</span>
        </div>
        <div class="card-desc">${wf.description || 'No description'}</div>
        <div style="display:flex;gap:4px;flex-wrap:wrap;margin:4px 0">${opSummary}</div>
        <div class="card-meta">
          <span class="card-meta-item">${stepCount} step${stepCount !== 1 ? 's' : ''}</span>
          ${stepMeta}
          ${agentHost ? `<span class="card-meta-item">${agentHost}</span>` : ''}
        </div>
        <div class="card-actions">
          <button class="btn btn-sm btn-success" data-exec="${wf.id}" ${stepCount > 0 ? '' : 'disabled'}>Execute</button>
          <button class="btn btn-sm btn-primary" data-edit="${wf.id}">Edit</button>
          <button class="btn btn-sm btn-ghost" data-dup="${wf.id}">Duplicate</button>
          <button class="btn btn-sm btn-danger" data-del="${wf.id}" data-del-name="${wf.name}">Delete</button>
        </div>
      </div>`;
    }).join('');

    grid.querySelectorAll('.profile-card[data-id]').forEach(card => {
      card.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        window.location.hash = `workflow/${card.dataset.id}`;
      });
    });
    grid.querySelectorAll('[data-edit]').forEach(b =>
      b.addEventListener('click', async (e) => {
        e.stopPropagation();
        const wf = await api.workflows.get(b.dataset.edit);
        openDesigner(container, wf);
      })
    );
    grid.querySelectorAll('[data-exec]').forEach(b =>
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        window.location.hash = `workflow/${b.dataset.exec}`;
      })
    );
    grid.querySelectorAll('[data-dup]').forEach(b =>
      b.addEventListener('click', async (e) => {
        e.stopPropagation();
        const wf = await api.workflows.get(b.dataset.dup);
        await api.workflows.create({
          name: wf.name + ' (copy)',
          description: wf.description,
          steps: wf.steps,
        });
        toast('Workflow duplicated', 'success');
        loadList(container);
      })
    );
    grid.querySelectorAll('[data-del]').forEach(b =>
      b.addEventListener('click', async (e) => {
        e.stopPropagation();
        const confirmed = await confirmDelete(b.dataset.delName || 'this workflow');
        if (!confirmed) return;
        await api.workflows.delete(b.dataset.del);
        toast('Workflow deleted', 'success');
        loadList(container);
      })
    );
  } catch (err) {
    grid.innerHTML = `<div class="empty-state"><p>${err.message}</p></div>`;
  }
}

function openDesigner(container, editWf = null) {
  _editingWf = editWf;
  _steps = editWf?.steps
    ? editWf.steps.map(s => ({ ...s }))
    : [];
  _selectedIdx = -1;

  container.innerHTML = `
    <div class="wf-designer">
      <div class="wf-topbar">
        <button class="btn btn-ghost btn-sm" id="wf-back">&larr; Back</button>
        <input class="wf-name-input" id="wf-name" placeholder="Workflow name"
               value="${editWf?.name || ''}">
        <input class="wf-desc-input" id="wf-desc" placeholder="Description (optional)"
               value="${editWf?.description || ''}">
        <div class="wf-topbar-actions">
          <button class="btn btn-primary btn-sm" id="wf-save">Save</button>
          <button class="btn btn-success btn-sm" id="wf-exec">Execute</button>
        </div>
      </div>

      <div class="wf-body">
        <div class="wf-palette" id="wf-palette"></div>
        <div class="wf-canvas-wrap">
          <div class="wf-canvas" id="wf-canvas"></div>
          <div class="wf-canvas-hint" id="wf-canvas-hint">
            Drag steps from the palette to build your workflow
          </div>
        </div>
        <div class="wf-config" id="wf-config">
          <div class="wf-config-empty">Select a step to configure</div>
        </div>
      </div>
    </div>

    <div id="wf-exec-modal" class="modal-backdrop" style="display:none">
      <div class="modal">
        <div class="modal-title">Execute Workflow</div>
        <form id="wf-exec-form">
          <div class="field"><label>Agent</label>
            <select name="agent_id" id="wf-agent-sel" required></select>
          </div>
          <div class="field mt-8"><label>S3 Endpoint URL</label>
            <input name="endpoint_url" placeholder="https://10.0.0.1:443">
          </div>
          <div class="field mt-8"><label>Access Key</label>
            <input name="access_key">
          </div>
          <div class="field mt-8"><label>Secret Key</label>
            <input type="password" name="secret_key">
          </div>
          <div class="field mt-8"><label>Use SSL</label>
            <select name="use_ssl">
              <option value="true" selected>Yes</option>
              <option value="false">No</option>
            </select>
          </div>
          <div class="modal-actions">
            <button type="button" class="btn btn-ghost" id="wf-exec-cancel">Cancel</button>
            <button type="submit" class="btn btn-success">Run Workflow</button>
          </div>
        </form>
      </div>
    </div>`;

  renderPalette();
  renderCanvas(container);

  container.querySelector('#wf-back').addEventListener('click', () => {
    stopPoll();
    renderList(container);
  });

  container.querySelector('#wf-save').addEventListener('click', async () => {
    const name = container.querySelector('#wf-name').value.trim();
    if (!name) { toast('Name required', 'error'); return; }
    const payload = {
      name,
      description: container.querySelector('#wf-desc').value.trim(),
      steps: _steps,
    };
    try {
      if (_editingWf) {
        _editingWf = await api.workflows.update(_editingWf.id, payload);
        toast('Workflow saved', 'success');
      } else {
        _editingWf = await api.workflows.create(payload);
        toast('Workflow created', 'success');
      }
    } catch (err) { toast(err.message, 'error'); }
  });

  container.querySelector('#wf-exec').addEventListener('click', async () => {
    if (!_editingWf) {
      toast('Save the workflow first', 'error');
      return;
    }
    if (!_steps.length) {
      toast('Add at least one step', 'error');
      return;
    }
    const modal = container.querySelector('#wf-exec-modal');
    const sel = container.querySelector('#wf-agent-sel');
    try {
      const agents = await api.agents.list();
      const online = agents.filter(a => a.status === 'online');
      sel.innerHTML = online.length
        ? online.map(a => `<option value="${a.id}">${a.host}:${a.port} (${a.label || 'agent'})</option>`).join('')
        : '<option disabled>No online agents</option>';

      const profiles = await api.profiles.list();
      if (profiles.length) {
        const cfg = profiles[0].config;
        const form = container.querySelector('#wf-exec-form');
        if (cfg.endpoints?.length)
          form.querySelector('[name="endpoint_url"]').value = cfg.endpoints[0];
        form.querySelector('[name="access_key"]').value = cfg.access_key || '';
        form.querySelector('[name="secret_key"]').value = cfg.secret_key || '';
      }
    } catch (err) { toast(err.message, 'error'); }
    modal.style.display = 'flex';
  });

  container.querySelector('#wf-exec-cancel').addEventListener('click', () => {
    container.querySelector('#wf-exec-modal').style.display = 'none';
  });

  container.querySelector('#wf-exec-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const submitBtn = e.target.querySelector('[type="submit"]');
    submitBtn.disabled = true;
    submitBtn.textContent = 'Starting...';
    try {
      await api.workflows.execute(_editingWf.id, {
        agent_id: +fd.get('agent_id'),
        endpoint_url: fd.get('endpoint_url'),
        access_key: fd.get('access_key'),
        secret_key: fd.get('secret_key'),
        use_ssl: fd.get('use_ssl') === 'true',
      });
      toast('Workflow started', 'success');
      container.querySelector('#wf-exec-modal').style.display = 'none';
      startPoll(container);
    } catch (err) { toast(err.message, 'error'); }
    finally {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Run Workflow';
    }
  });

  if (_editingWf?.status === 'running') {
    startPoll(container);
  }
}

function renderPalette() {
  const el = document.getElementById('wf-palette');
  if (!el) return;
  el.innerHTML = CATS.map(cat => {
    const items = Object.entries(STEP_TYPES)
      .filter(([, v]) => v.cat === cat.id)
      .map(([type, meta]) => `
        <div class="wf-pal-item" draggable="true" data-type="${type}"
             style="border-left:3px solid ${meta.color}">
          <span class="wf-pal-icon">${meta.icon}</span>
          <span>${meta.label}</span>
        </div>
      `).join('');
    return `<div class="wf-pal-group">
      <div class="wf-pal-cat">${cat.label}</div>
      ${items}
    </div>`;
  }).join('');

  el.querySelectorAll('.wf-pal-item').forEach(item => {
    item.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/plain', item.dataset.type);
      e.dataTransfer.effectAllowed = 'copy';
    });
    item.addEventListener('click', () => {
      const type = item.dataset.type;
      if (!type || !STEP_TYPES[type]) return;
      const newStep = { id: uid(), type, label: '', params: buildDefaults(type) };
      _steps.push(newStep);
      _selectedIdx = _steps.length - 1;
      const container = document.getElementById('app-root');
      renderCanvas(container);
      renderConfig(container);
    });
  });
}

function renderCanvas(container) {
  const canvas = document.getElementById('wf-canvas');
  const hint = document.getElementById('wf-canvas-hint');
  if (!canvas) return;

  hint.style.display = _steps.length ? 'none' : '';

  canvas.innerHTML = _steps.map((step, idx) => {
    const meta = STEP_TYPES[step.type] || { label: step.type, color: '#555', icon: '?' };
    const selected = idx === _selectedIdx ? ' wf-step-selected' : '';
    const statusCls = step._status ? ` wf-step-${step._status}` : '';
    const statusBadge = step._status
      ? `<span class="wf-step-badge wf-step-badge-${step._status}">${step._status}</span>`
      : '';
    const elapsed = step._elapsed_ms
      ? `<span class="wf-step-elapsed">${(step._elapsed_ms / 1000).toFixed(2)}s</span>`
      : '';
    const msg = step._message
      ? `<div class="wf-step-msg">${step._message}</div>`
      : '';

    return `
      ${idx > 0 ? '<div class="wf-connector"></div>' : ''}
      <div class="wf-step${selected}${statusCls}" data-idx="${idx}" draggable="true"
           style="border-left:4px solid ${meta.color}">
        <div class="wf-step-head">
          <span class="wf-step-icon" style="color:${meta.color}">${meta.icon}</span>
          <span class="wf-step-label">${step.label || meta.label}</span>
          <div class="wf-step-right">
            ${elapsed}${statusBadge}
            <button class="wf-step-del" data-delidx="${idx}" title="Remove">&times;</button>
          </div>
        </div>
        <div class="wf-step-summary">${stepSummary(step)}</div>
        ${msg}
      </div>`;
  }).join('');

  canvas.querySelectorAll('.wf-step').forEach(el => {
    const idx = +el.dataset.idx;
    el.addEventListener('click', (e) => {
      if (e.target.closest('.wf-step-del')) return;
      _selectedIdx = idx;
      renderCanvas(container);
      renderConfig(container);
    });

    el.addEventListener('dragstart', (e) => {
      _dragIdx = idx;
      e.dataTransfer.setData('text/plain', '');
      e.dataTransfer.effectAllowed = 'move';
      el.classList.add('wf-step-dragging');
    });
    el.addEventListener('dragend', () => {
      _dragIdx = -1;
      el.classList.remove('wf-step-dragging');
    });
    el.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = _dragIdx >= 0 ? 'move' : 'copy';
      el.classList.add('wf-step-dragover');
    });
    el.addEventListener('dragleave', () => el.classList.remove('wf-step-dragover'));
    el.addEventListener('drop', (e) => {
      e.preventDefault();
      el.classList.remove('wf-step-dragover');
      if (_dragIdx >= 0) {
        const moved = _steps.splice(_dragIdx, 1)[0];
        _steps.splice(idx, 0, moved);
        _selectedIdx = idx;
      } else {
        const type = e.dataTransfer.getData('text/plain');
        if (type && STEP_TYPES[type]) {
          const newStep = { id: uid(), type, label: '', params: buildDefaults(type) };
          _steps.splice(idx + 1, 0, newStep);
          _selectedIdx = idx + 1;
        }
      }
      _dragIdx = -1;
      renderCanvas(container);
      renderConfig(container);
    });
  });

  canvas.querySelectorAll('.wf-step-del').forEach(btn => {
    btn.addEventListener('click', () => {
      _steps.splice(+btn.dataset.delidx, 1);
      if (_selectedIdx >= _steps.length) _selectedIdx = _steps.length - 1;
      renderCanvas(container);
      renderConfig(container);
    });
  });

  if (!canvas._wfListenersAttached) {
    canvas.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = _dragIdx >= 0 ? 'move' : 'copy';
    });
    canvas.addEventListener('drop', (e) => {
      if (e.target.closest('.wf-step')) return;
      e.preventDefault();
      const type = e.dataTransfer.getData('text/plain');
      if (type && STEP_TYPES[type] && _dragIdx < 0) {
        const newStep = { id: uid(), type, label: '', params: buildDefaults(type) };
        _steps.push(newStep);
        _selectedIdx = _steps.length - 1;
        renderCanvas(container);
        renderConfig(container);
      }
    });
    canvas._wfListenersAttached = true;
  }
}

function buildDefaults(type) {
  const defs = {};
  for (const p of (PARAM_DEFS[type] || [])) {
    if (p.def !== undefined) defs[p.key] = p.def;
    else if (p.type === 'checkbox') defs[p.key] = false;
    else defs[p.key] = '';
  }
  return defs;
}

function stepSummary(step) {
  const p = step.params || {};
  switch (step.type) {
    case 'create_bucket':
    case 'delete_bucket':
    case 'head_bucket':
    case 'verify_bucket_exists':
    case 'delete_bucket_policy':
      return p.bucket_name ? `<code>${p.bucket_name}</code>` : '<em>configure bucket</em>';
    case 'put_objects':
      return p.bucket_name ? `${p.count || 1} obj &rarr; <code>${p.bucket_name}</code>` : '<em>configure</em>';
    case 'get_object':
    case 'head_object':
    case 'delete_object':
    case 'verify_object_exists':
      return p.key ? `<code>${p.bucket_name}/${p.key}</code>` : '<em>configure</em>';
    case 'copy_object':
      return p.source_key ? `<code>${p.source_key}</code> &rarr; <code>${p.dest_key || 'random'}</code>` : '<em>configure</em>';
    case 'list_objects':
      return p.bucket_name ? `<code>${p.bucket_name}</code> (max ${p.max_keys || 1000})` : '<em>configure</em>';
    case 'multipart_upload':
      return p.bucket_name ? `${p.size_mb || 50}MB &rarr; <code>${p.bucket_name}</code>` : '<em>configure</em>';
    case 'wait':
      return `${p.seconds || 0}s`;
    case 'log':
      return p.message || '<em>no message</em>';
    case 'put_bucket_policy':
      return p.bucket_name ? `<code>${p.bucket_name}</code>` : '<em>configure</em>';
    case 'verify_object_count':
      return p.bucket_name ? `<code>${p.bucket_name}</code> = ${p.expected_count ?? '?'}` : '<em>configure</em>';
    case 'verify_access_denied':
      return `${p.operation || '?'} on <code>${p.bucket_name || '?'}</code>`;
    default:
      return '';
  }
}

function renderConfig(container) {
  const panel = document.getElementById('wf-config');
  if (!panel) return;
  if (_selectedIdx < 0 || _selectedIdx >= _steps.length) {
    panel.innerHTML = '<div class="wf-config-empty">Select a step to configure</div>';
    return;
  }
  const step = _steps[_selectedIdx];
  const meta = STEP_TYPES[step.type] || { label: step.type, color: '#555' };
  const params = PARAM_DEFS[step.type] || [];

  panel.innerHTML = `
    <div class="wf-cfg-header" style="border-left:3px solid ${meta.color}">
      <div class="wf-cfg-type">${meta.label}</div>
      <div class="wf-cfg-step-num">Step ${_selectedIdx + 1}</div>
    </div>
    <div class="wf-cfg-field">
      <label>Custom Label</label>
      <input id="wf-cfg-label" value="${step.label || ''}" placeholder="${meta.label}">
    </div>
    ${params.map(p => {
      const val = step.params[p.key] ?? p.def ?? '';
      if (p.type === 'checkbox') {
        return `<div class="wf-cfg-field wf-cfg-check">
          <label><input type="checkbox" data-param="${p.key}" ${val ? 'checked' : ''}> ${p.label}</label>
        </div>`;
      }
      if (p.type === 'textarea') {
        return `<div class="wf-cfg-field">
          <label>${p.label}</label>
          <textarea data-param="${p.key}" rows="4">${typeof val === 'object' ? JSON.stringify(val, null, 2) : val}</textarea>
        </div>`;
      }
      if (p.type === 'select') {
        return `<div class="wf-cfg-field">
          <label>${p.label}</label>
          <select data-param="${p.key}">
            ${(p.options || []).map(o => `<option value="${o}" ${o === val ? 'selected' : ''}>${o}</option>`).join('')}
          </select>
        </div>`;
      }
      return `<div class="wf-cfg-field">
        <label>${p.label}${p.required ? ' *' : ''}</label>
        <input type="${p.type || 'text'}" data-param="${p.key}" value="${val}"
               ${p.step ? `step="${p.step}"` : ''} ${p.required ? 'required' : ''}>
      </div>`;
    }).join('')}
    <div class="wf-cfg-field wf-cfg-check">
      <label><input type="checkbox" id="wf-cfg-continue"
        ${step.params.continue_on_failure ? 'checked' : ''}> Continue on failure</label>
    </div>`;

  panel.querySelector('#wf-cfg-label').addEventListener('input', (e) => {
    step.label = e.target.value;
    renderCanvas(container);
  });

  panel.querySelectorAll('[data-param]').forEach(el => {
    const handler = () => {
      const key = el.dataset.param;
      if (el.type === 'checkbox') {
        step.params[key] = el.checked;
      } else if (el.type === 'number') {
        step.params[key] = +el.value;
      } else {
        step.params[key] = el.value;
      }
      renderCanvas(container);
    };
    el.addEventListener('input', handler);
    el.addEventListener('change', handler);
  });

  panel.querySelector('#wf-cfg-continue')?.addEventListener('change', (e) => {
    step.params.continue_on_failure = e.target.checked;
  });
}

function startPoll(container) {
  stopPoll();
  _pollTimer = setInterval(async () => {
    if (!_editingWf) return;
    try {
      const wf = await api.workflows.get(_editingWf.id);
      _editingWf = wf;
      const results = wf.last_result?.steps || [];
      for (const step of _steps) {
        const res = results.find(r => r.step_id === step.id);
        if (res) {
          step._status = res.status;
          step._message = res.message || '';
          step._elapsed_ms = res.elapsed_ms || 0;
        }
      }
      renderCanvas(container);
      if (wf.status === 'completed' || wf.status === 'failed') {
        stopPoll();
        toast(`Workflow ${wf.status}`, wf.status === 'completed' ? 'success' : 'error');
      }
    } catch (_) {}
  }, 2000);
}

function stopPoll() {
  if (_pollTimer) { clearInterval(_pollTimer); _pollTimer = null; }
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

async function renderWorkflowDetail(container, wfId) {
  container.innerHTML = '<div class="empty-state"><h3>Loading workflow...</h3></div>';
  let wf;
  try {
    wf = await api.workflows.get(wfId);
  } catch (err) {
    container.innerHTML = `<div class="empty-state"><h3>Error</h3><p>${err.message}</p></div>`;
    return;
  }

  const steps = wf.steps || [];
  const lastResult = wf.last_result || {};
  const stepResults = lastResult.steps || [];

  const badge = wf.status === 'running' ? 'running'
    : wf.status === 'completed' ? 'completed'
    : wf.status === 'failed' ? 'failed' : 'idle';

  const totalElapsed = stepResults.reduce((s, r) => s + (r.elapsed_ms || 0), 0);
  const passedCount = stepResults.filter(r => r.status === 'passed').length;
  const failedCount = stepResults.filter(r => r.status === 'failed').length;
  const pendingCount = stepResults.filter(r => r.status === 'pending' || !r.status).length;

  container.innerHTML = `
    <div class="rd-page">
      <div class="rd-header">
        <div class="rd-header-top">
          <button class="btn btn-ghost btn-sm" id="wfd-back">
            <svg viewBox="0 0 20 20" width="16" height="16"><path d="M12 4l-6 6 6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
            All Workflows
          </button>
          <div class="rd-actions">
            <button class="btn btn-xs btn-primary" id="wfd-edit">Edit / Design</button>
            <button class="btn btn-xs btn-success" id="wfd-exec">Execute</button>
            <button class="btn btn-xs btn-ghost" id="wfd-dup">Duplicate</button>
            <button class="btn btn-xs btn-danger" id="wfd-del">Delete</button>
          </div>
        </div>
        <div class="rd-title-row">
          <div>
            <h2 class="rd-title">${wf.name}</h2>
            <div class="rd-subtitle">${wf.description || 'No description'}
              &nbsp;&middot;&nbsp; ${steps.length} steps
              &nbsp;&middot;&nbsp; Updated: ${wf.updated_at ? wf.updated_at.replace('T', ' ').slice(0, 19) : '—'}
            </div>
          </div>
          <span class="badge badge-${badge}" style="font-size:13px;padding:5px 14px">${wf.status}</span>
        </div>
      </div>

      ${stepResults.length ? `<div class="stat-row rd-stat-row">
        <div class="stat-tile"><div class="stat-label">Total Steps</div><div class="stat-value accent">${steps.length}</div></div>
        <div class="stat-tile"><div class="stat-label">Passed</div><div class="stat-value green">${passedCount}</div></div>
        <div class="stat-tile"><div class="stat-label">Failed</div><div class="stat-value ${failedCount > 0 ? 'red' : 'green'}">${failedCount}</div></div>
        <div class="stat-tile"><div class="stat-label">Pending</div><div class="stat-value accent">${pendingCount}</div></div>
        <div class="stat-tile"><div class="stat-label">Total Time</div><div class="stat-value accent">${(totalElapsed / 1000).toFixed(2)}s</div></div>
        ${lastResult.agent_host ? `<div class="stat-tile"><div class="stat-label">Agent</div><div class="stat-value accent" style="font-size:13px">${lastResult.agent_host}:${lastResult.agent_port || 9100}</div></div>` : ''}
      </div>` : ''}

      <div class="rd-section">
        <h3 class="rd-section-title">Steps</h3>
        <div class="rd-table-wrap">
          <table class="data-table">
            <thead><tr>
              <th>#</th><th>Type</th><th>Label</th><th>Details</th>
              ${stepResults.length ? '<th>Status</th><th>Time</th><th>Message</th>' : ''}
            </tr></thead>
            <tbody>${steps.map((step, idx) => {
              const meta = STEP_TYPES[step.type] || { label: step.type, color: '#555', icon: '?' };
              const res = stepResults.find(r => r.step_id === step.id) || {};
              const statusBadge = res.status
                ? `<span class="badge badge-${res.status === 'passed' ? 'completed' : res.status === 'failed' ? 'failed' : res.status === 'running' ? 'running' : 'idle'}">${res.status}</span>`
                : '';
              return `<tr>
                <td>${idx + 1}</td>
                <td><span style="color:${meta.color}">${meta.icon}</span> ${meta.label}</td>
                <td>${step.label || '—'}</td>
                <td style="max-width:200px;overflow:hidden;text-overflow:ellipsis">${stepSummary(step)}</td>
                ${stepResults.length ? `<td>${statusBadge}</td>
                <td class="text-right font-mono">${res.elapsed_ms ? (res.elapsed_ms / 1000).toFixed(2) + 's' : '—'}</td>
                <td style="font-size:11px;max-width:250px;overflow:hidden;text-overflow:ellipsis;color:${res.status === 'failed' ? 'var(--red)' : 'var(--text-muted)'}">${res.message || ''}</td>` : ''}
              </tr>`;
            }).join('')}</tbody>
          </table>
        </div>
      </div>
    </div>

    <div id="wfd-exec-modal" class="modal-backdrop" style="display:none">
      <div class="modal">
        <div class="modal-title">Execute Workflow</div>
        <form id="wfd-exec-form">
          <div class="field"><label>Agent</label>
            <select name="agent_id" id="wfd-agent-sel" required></select>
          </div>
          <div class="field mt-8"><label>S3 Endpoint URL</label>
            <input name="endpoint_url" placeholder="https://10.0.0.1:443">
          </div>
          <div class="field mt-8"><label>Access Key</label>
            <input name="access_key">
          </div>
          <div class="field mt-8"><label>Secret Key</label>
            <input type="password" name="secret_key">
          </div>
          <div class="field mt-8"><label>Use SSL</label>
            <select name="use_ssl">
              <option value="true" selected>Yes</option>
              <option value="false">No</option>
            </select>
          </div>
          <div class="modal-actions">
            <button type="button" class="btn btn-ghost" id="wfd-exec-cancel">Cancel</button>
            <button type="submit" class="btn btn-success">Run Workflow</button>
          </div>
        </form>
      </div>
    </div>`;

  container.querySelector('#wfd-back').addEventListener('click', () => {
    window.location.hash = 'workflows';
  });
  container.querySelector('#wfd-edit').addEventListener('click', async () => {
    const fresh = await api.workflows.get(wfId);
    openDesigner(container, fresh);
  });
  container.querySelector('#wfd-dup').addEventListener('click', async () => {
    await api.workflows.create({ name: wf.name + ' (copy)', description: wf.description, steps: wf.steps });
    toast('Workflow duplicated', 'success');
    window.location.hash = 'workflows';
  });
  container.querySelector('#wfd-del').addEventListener('click', async () => {
    const confirmed = await confirmDelete(wf.name);
    if (!confirmed) return;
    await api.workflows.delete(wfId);
    toast('Workflow deleted', 'success');
    window.location.hash = 'workflows';
  });

  container.querySelector('#wfd-exec').addEventListener('click', async () => {
    const modal = container.querySelector('#wfd-exec-modal');
    const sel = container.querySelector('#wfd-agent-sel');
    try {
      const agents = await api.agents.list();
      const online = agents.filter(a => a.status === 'online');
      sel.innerHTML = online.length
        ? online.map(a => `<option value="${a.id}">${a.host}:${a.port} (${a.label || 'agent'})</option>`).join('')
        : '<option disabled>No online agents</option>';
      const profiles = await api.profiles.list();
      if (profiles.length) {
        const cfg = profiles[0].config;
        const form = container.querySelector('#wfd-exec-form');
        if (cfg.endpoints?.length) form.querySelector('[name="endpoint_url"]').value = cfg.endpoints[0];
        form.querySelector('[name="access_key"]').value = cfg.access_key || '';
        form.querySelector('[name="secret_key"]').value = cfg.secret_key || '';
      }
    } catch (err) { toast(err.message, 'error'); }
    modal.style.display = 'flex';
  });
  container.querySelector('#wfd-exec-cancel').addEventListener('click', () => {
    container.querySelector('#wfd-exec-modal').style.display = 'none';
  });
  container.querySelector('#wfd-exec-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const submitBtn = e.target.querySelector('[type="submit"]');
    submitBtn.disabled = true;
    submitBtn.textContent = 'Starting...';
    try {
      await api.workflows.execute(wfId, {
        agent_id: +fd.get('agent_id'),
        endpoint_url: fd.get('endpoint_url'),
        access_key: fd.get('access_key'),
        secret_key: fd.get('secret_key'),
        use_ssl: fd.get('use_ssl') === 'true',
      });
      toast('Workflow started', 'success');
      container.querySelector('#wfd-exec-modal').style.display = 'none';
      renderWorkflowDetail(container, wfId);
    } catch (err) { toast(err.message, 'error'); }
    finally { submitBtn.disabled = false; submitBtn.textContent = 'Run Workflow'; }
  });
}

export function mountWorkflows(root) {
  renderList(root);
}

export function mountWorkflowDetail(root, wfId) {
  renderWorkflowDetail(root, wfId);
}

export function setWorkflowActions(bar) {
  bar.innerHTML = `<button class="btn btn-primary btn-sm" id="new-wf-btn">+ New Workflow</button>`;
  bar.querySelector('#new-wf-btn').addEventListener('click', () => {
    openDesigner(document.getElementById('app-root'));
  });
}

export function unmountWorkflows() {
  stopPoll();
}
