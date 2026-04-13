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

export const api = {
  profiles: {
    list:   ()           => request('GET', '/api/profiles/'),
    get:    (id)         => request('GET', `/api/profiles/${id}`),
    create: (body)       => request('POST', '/api/profiles/', body),
    update: (id, body)   => request('PUT', `/api/profiles/${id}`, body),
    delete: (id)         => request('DELETE', `/api/profiles/${id}`),
  },
  agents: {
    list:        ()         => request('GET', '/api/agents/'),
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
  },
  runs: {
    list:    ()          => request('GET', '/api/runs/'),
    get:     (id)        => request('GET', `/api/runs/${id}`),
    create:  (body)      => request('POST', '/api/runs/', body),
    stop:    (id)        => request('POST', `/api/runs/${id}/stop`),
    refresh: (id)        => request('POST', `/api/runs/${id}/refresh`),
  },
  workflows: {
    list:    ()          => request('GET', '/api/workflows/'),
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
