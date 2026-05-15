const BASE = '';

const _cache = new Map();
const CACHE_TTL_MS = 4000;

function _cacheKey(method, path) {
  return `${method}:${path}`;
}

function _cacheGet(key) {
  const entry = _cache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > CACHE_TTL_MS) {
    _cache.delete(key);
    return null;
  }
  return entry.data;
}

function _cacheSet(key, data) {
  _cache.set(key, { ts: Date.now(), data });
}

async function request(method, path, body = null) {
  const opts = {
    method,
    headers: { 'Content-Type': 'application/json' },
  };
  if (body) opts.body = JSON.stringify(body);

  if (method === 'GET') {
    const key = _cacheKey(method, path);
    const cached = _cacheGet(key);
    if (cached !== null) return cached;
  } else {
    invalidateCache(path.split('/').slice(0, 4).join('/'));
  }

  const res = await fetch(`${BASE}${path}`, opts);
  if (res.status === 204) return null;
  let data;
  try {
    data = await res.json();
  } catch (_parseErr) {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    throw new Error('Invalid JSON response from server');
  }
  if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);

  if (method === 'GET') {
    _cacheSet(_cacheKey(method, path), data);
  }

  return data;
}

export function invalidateCache(pathPrefix) {
  for (const key of _cache.keys()) {
    if (key.includes(pathPrefix)) _cache.delete(key);
  }
}

function qs(params) {
  const parts = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`);
  return parts.length ? '?' + parts.join('&') : '';
}

export const api = {
  clusters: {
    list:      (p, pp)   => request('GET', `/api/clusters/${qs({page:p, per_page:pp})}`),
    get:       (id)      => request('GET', `/api/clusters/${id}`),
    create:    (body)    => request('POST', '/api/clusters/', body),
    update:    (id, body)=> request('PUT', `/api/clusters/${id}`, body),
    delete:    (id)      => request('DELETE', `/api/clusters/${id}`),
    discover:     (id)   => request('POST', `/api/clusters/${id}/discover`),
    health:       (id)   => request('POST', `/api/clusters/${id}/health`),
    healthCached: (id)   => request('GET', `/api/clusters/${id}/health/cached`),
    healthStatus: (id)   => request('GET', `/api/clusters/${id}/health/status`),
    healthAll:    ()     => request('GET', '/api/clusters/health/all'),
  },
  dashboard: {
    summary: () => request('GET', '/api/dashboard/summary'),
  },
  profiles: {
    list:   (p, pp)      => request('GET', `/api/profiles/${qs({page:p, per_page:pp})}`),
    get:    (id)         => request('GET', `/api/profiles/${id}`),
    create: (body)       => request('POST', '/api/profiles/', body),
    update: (id, body)   => request('PUT', `/api/profiles/${id}`, body),
    delete: (id)         => request('DELETE', `/api/profiles/${id}`),
  },
  agents: {
    list:        (p, pp)   => request('GET', `/api/agents/${qs({page:p, per_page:pp})}`),
    get:         (id)       => request('GET', `/api/agents/${id}`),
    fleetStatus: ()         => request('GET', '/api/agents/fleet-status'),
    groups:      ()         => request('GET', '/api/agents/groups'),
    register:    (body)     => request('POST', '/api/agents/', body),
    patch:       (id, body) => request('PATCH', `/api/agents/${id}`, body),
    delete:      (id)       => request('DELETE', `/api/agents/${id}`),
    ping:        (id)       => request('POST', `/api/agents/${id}/ping`),
    deploy:      (body)     => request('POST', '/api/agents/deploy', body),
    update:      (id)       => request('POST', `/api/agents/${id}/update`),
    updateAll:   ()         => request('POST', '/api/agents/update-all'),
    workload:    (id)       => request('GET', `/api/agents/${id}/workload`),
    system:      (id)       => request('GET', `/api/agents/${id}/system`),
    runs:        (id)       => request('GET', `/api/agents/${id}/runs`),
    service:     (id, act)  => request('POST', `/api/agents/${id}/service/${act}`),
    watchdog:    ()         => request('GET', '/api/agents/watchdog/status'),
  },
  runs: {
    list:    (p, pp)     => request('GET', `/api/runs/${qs({summary:true, page:p, per_page:pp})}`),
    get:     (id)        => request('GET', `/api/runs/${id}`),
    create:  (body)      => request('POST', '/api/runs/', body),
    stop:    (id)        => request('POST', `/api/runs/${id}/stop`),
    pause:   (id)        => request('POST', `/api/runs/${id}/pause`),
    resume:  (id)        => request('POST', `/api/runs/${id}/resume`),
    refresh: (id)        => request('POST', `/api/runs/${id}/refresh`),
    counts:  ()          => request('GET', '/api/runs/counts'),
    pauseAgent:  (id, aid) => request('POST', `/api/runs/${id}/agents/${aid}/pause`),
    resumeAgent: (id, aid) => request('POST', `/api/runs/${id}/agents/${aid}/resume`),
  },
  workflows: {
    list:    (p, pp)     => request('GET', `/api/workflows/${qs({page:p, per_page:pp})}`),
    get:     (id)        => request('GET', `/api/workflows/${id}`),
    create:  (body)      => request('POST', '/api/workflows/', body),
    update:  (id, body)  => request('PUT', `/api/workflows/${id}`, body),
    delete:  (id)        => request('DELETE', `/api/workflows/${id}`),
    execute: (id, body)  => request('POST', `/api/workflows/${id}/execute`, body),
  },
  code: {
    listFiles:       ()               => request('GET', '/api/agents/code/files'),
    readFile:        (name)           => request('GET', `/api/agents/code/files/${name}`),
    saveFile:        (name, content, password) => request('PUT', `/api/agents/code/files/${name}`, { content, editor_password: password }),
    verifyPassword:  (password)       => request('POST', '/api/agents/code/verify-password', { password }),
  },
  prometheus: {
    queryRange: (query, start, end, step) =>
      request('GET', `/api/prometheus/query_range?query=${encodeURIComponent(query)}&start=${start}&end=${end}&step=${step}`),
  },
};

export function utcToLocal(iso) {
  if (!iso) return '';
  let s = String(iso).trim();
  if (!s.includes('T')) s = s.replace(' ', 'T');
  if (!s.endsWith('Z') && !s.includes('+')) s += 'Z';
  const d = new Date(s);
  if (isNaN(d)) return iso;
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
    + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function buildPagination(data, onPage) {
  const { page, pages, total, per_page } = data;
  if (pages <= 1) return '';
  const start = (page - 1) * per_page + 1;
  const end = Math.min(page * per_page, total);

  const btns = [];
  btns.push(`<button class="pg-btn${page <= 1 ? ' disabled' : ''}"
    data-pg="${page - 1}" ${page <= 1 ? 'disabled' : ''}>&lsaquo;</button>`);

  const range = [];
  range.push(1);
  for (let i = Math.max(2, page - 1); i <= Math.min(pages - 1, page + 1); i++) {
    range.push(i);
  }
  if (pages > 1) range.push(pages);
  const unique = [...new Set(range)].sort((a, b) => a - b);

  let prev = 0;
  for (const p of unique) {
    if (prev && p - prev > 1) btns.push('<span class="pg-dots">&hellip;</span>');
    btns.push(`<button class="pg-btn${p === page ? ' pg-active' : ''}"
      data-pg="${p}">${p}</button>`);
    prev = p;
  }

  btns.push(`<button class="pg-btn${page >= pages ? ' disabled' : ''}"
    data-pg="${page + 1}" ${page >= pages ? 'disabled' : ''}>&rsaquo;</button>`);

  return `<div class="list-pagination">
    <span class="pg-info">${start}–${end} of ${total}</span>
    <div class="pg-buttons">${btns.join('')}</div>
  </div>`;
}

export function wirePagination(container, onPage) {
  container.querySelectorAll('.pg-btn[data-pg]').forEach(btn => {
    if (btn.disabled) return;
    btn.addEventListener('click', () => onPage(+btn.dataset.pg));
  });
}

let toastContainer = null;
export function toast(message, type = 'info') {
  if (!toastContainer) toastContainer = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = `toast toast-${type}`;
  el.textContent = message;
  toastContainer.appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

export function confirmDelete(itemName) {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.innerHTML = `
      <div class="modal" style="min-width:380px;max-width:420px">
        <div style="display:flex;align-items:center;gap:12px;margin-bottom:16px">
          <div style="width:40px;height:40px;border-radius:var(--radius);
                      background:var(--red-bg);display:flex;align-items:center;
                      justify-content:center;flex-shrink:0">
            <svg viewBox="0 0 20 20" width="20" height="20" style="color:var(--red)">
              <path d="M10 2a8 8 0 100 16 8 8 0 000-16zm0 11a1 1 0 110-2 1 1 0 010 2zm1-4a1 1 0 01-2 0V6a1 1 0 012 0v3z"
                    fill="currentColor"/>
            </svg>
          </div>
          <div>
            <div style="font-size:15px;font-weight:600">Confirm Delete</div>
            <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">
              This action cannot be undone.
            </div>
          </div>
        </div>
        <p style="font-size:13px;color:var(--text-secondary);margin-bottom:20px">
          Are you sure you want to delete <strong style="color:var(--text)">${itemName}</strong>?
        </p>
        <div class="modal-actions">
          <button class="btn btn-ghost btn-sm" data-action="cancel">Cancel</button>
          <button class="btn btn-danger btn-sm" data-action="confirm">Delete</button>
        </div>
      </div>`;

    function close(result) {
      backdrop.remove();
      resolve(result);
    }

    backdrop.querySelector('[data-action="cancel"]')
      .addEventListener('click', () => close(false));
    backdrop.querySelector('[data-action="confirm"]')
      .addEventListener('click', () => close(true));
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close(false);
    });
    document.addEventListener('keydown', function onKey(e) {
      if (e.key === 'Escape') {
        document.removeEventListener('keydown', onKey);
        close(false);
      }
    });

    document.body.appendChild(backdrop);
    backdrop.querySelector('[data-action="confirm"]').focus();
  });
}
