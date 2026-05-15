import { api, toast } from './api.js';

let _currentFile = null;
let _dirty = false;
let _container = null;
let _editorPassword = null;

const LANG_MAP = {
  '.py': 'python',
  '.json': 'json',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.toml': 'toml',
  '.md': 'markdown',
  '.txt': 'plaintext',
  '.cfg': 'ini',
  '.ini': 'ini',
};

function langFromName(name) {
  const ext = '.' + name.split('.').pop();
  return LANG_MAP[ext] || 'python';
}

function prismLang(name) {
  const lang = langFromName(name);
  if (lang === 'plaintext') return 'none';
  return lang;
}

function fmtSize(bytes) {
  if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return bytes + ' B';
}

function escapeHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function highlightCode(code, filename) {
  const lang = prismLang(filename);
  if (lang === 'none' || !window.Prism?.languages?.[lang]) {
    return escapeHtml(code);
  }
  try {
    return window.Prism.highlight(code, Prism.languages[lang], lang);
  } catch {
    return escapeHtml(code);
  }
}

function syncHighlight() {
  const textarea = document.getElementById('ce-textarea');
  const overlay = document.getElementById('ce-highlight');
  if (!textarea || !overlay || !_currentFile) return;
  overlay.innerHTML = highlightCode(textarea.value, _currentFile) + '\n';
}

function syncScroll() {
  const textarea = document.getElementById('ce-textarea');
  const overlay = document.getElementById('ce-highlight');
  const lineNums = document.getElementById('ce-line-nums');
  if (!textarea) return;
  if (overlay) {
    overlay.scrollTop = textarea.scrollTop;
    overlay.scrollLeft = textarea.scrollLeft;
  }
  if (lineNums) {
    lineNums.scrollTop = textarea.scrollTop;
  }
}

function updateLineNumbers(textarea, lineNums) {
  const lines = textarea.value.split('\n').length;
  const nums = [];
  for (let idx = 1; idx <= lines; idx++) {
    nums.push(idx);
  }
  lineNums.innerHTML = nums.join('<br>');
}

function renderShell(container) {
  container.innerHTML = `
    <div class="ce-layout">
      <div class="ce-sidebar">
        <div class="ce-sidebar-header">
          <span class="ce-sidebar-title">agent/</span>
        </div>
        <div class="ce-file-list" id="ce-file-list">
          <div class="ce-loading">Loading files...</div>
        </div>
        <div class="ce-sidebar-actions">
          <button class="btn btn-sm btn-success" id="ce-push-all" title="Push code to all agents">
            <svg viewBox="0 0 16 16" width="13" height="13"><path d="M8 1v10M4 7l4 4 4-4M2 13h12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
            Push to All Agents
          </button>
        </div>
      </div>
      <div class="ce-main">
        <div class="ce-toolbar" id="ce-toolbar">
          <div class="ce-file-info" id="ce-file-info">
            <span class="text-muted">Select a file to edit</span>
          </div>
          <div class="ce-toolbar-actions" id="ce-toolbar-actions"></div>
        </div>
        <div class="ce-editor-wrap" id="ce-editor-wrap">
          <div class="ce-placeholder">
            <div class="ce-lock-icon">
              <svg viewBox="0 0 48 48" width="48" height="48" style="opacity:.2;margin-bottom:12px">
                <rect x="6" y="4" width="36" height="40" rx="3" fill="none" stroke="currentColor" stroke-width="2"/>
                <line x1="14" y1="14" x2="34" y2="14" stroke="currentColor" stroke-width="2" opacity=".4"/>
                <line x1="14" y1="20" x2="28" y2="20" stroke="currentColor" stroke-width="2" opacity=".3"/>
                <line x1="14" y1="26" x2="32" y2="26" stroke="currentColor" stroke-width="2" opacity=".4"/>
                <line x1="14" y1="32" x2="24" y2="32" stroke="currentColor" stroke-width="2" opacity=".3"/>
              </svg>
            </div>
            <div style="color:var(--text-muted);font-size:14px">Select a file from the sidebar to start editing</div>
            <div style="color:var(--text-muted);font-size:12px;margin-top:6px">
              <svg viewBox="0 0 16 16" width="12" height="12" style="vertical-align:-2px;margin-right:4px;opacity:.5"><rect x="3" y="8" width="10" height="6" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M5 8V5a3 3 0 016 0v3" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>
              Saving requires an editor password for security
            </div>
          </div>
        </div>
      </div>
    </div>`;
}

function showPasswordModal() {
  return new Promise((resolve) => {
    const existing = document.getElementById('ce-pass-modal');
    if (existing) existing.remove();

    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.id = 'ce-pass-modal';
    backdrop.innerHTML = `
      <div class="modal" style="min-width:380px;max-width:420px">
        <div class="modal-title" style="display:flex;align-items:center;gap:10px">
          <svg viewBox="0 0 20 20" width="20" height="20" style="color:var(--orange)">
            <rect x="4" y="9" width="12" height="8" rx="2" fill="none" stroke="currentColor" stroke-width="1.5"/>
            <path d="M6 9V6a4 4 0 018 0v3" fill="none" stroke="currentColor" stroke-width="1.5"/>
            <circle cx="10" cy="13" r="1.5" fill="currentColor"/>
          </svg>
          Editor Password Required
        </div>
        <p style="font-size:12px;color:var(--text-secondary);margin-bottom:16px">
          Enter the editor password to save changes. This protects agent code from unauthorized modifications.
        </p>
        <div class="field">
          <label for="ce-pass-input">Password</label>
          <input type="password" id="ce-pass-input" placeholder="Enter editor password"
                 autocomplete="off" style="width:100%">
        </div>
        <div id="ce-pass-error" style="color:var(--red);font-size:12px;min-height:18px;margin-top:8px"></div>
        <div class="modal-actions">
          <button class="btn btn-ghost btn-sm" id="ce-pass-cancel">Cancel</button>
          <button class="btn btn-primary btn-sm" id="ce-pass-submit">
            <svg viewBox="0 0 16 16" width="12" height="12"><rect x="3" y="7" width="10" height="6" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M5 7V5a3 3 0 016 0v2" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>
            Unlock &amp; Save
          </button>
        </div>
      </div>`;

    document.body.appendChild(backdrop);

    const input = document.getElementById('ce-pass-input');
    const errorEl = document.getElementById('ce-pass-error');
    const submitBtn = document.getElementById('ce-pass-submit');

    input.focus();

    function cleanup() { backdrop.remove(); }

    document.getElementById('ce-pass-cancel').addEventListener('click', () => {
      cleanup();
      resolve(null);
    });

    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) { cleanup(); resolve(null); }
    });

    async function submit() {
      const pw = input.value.trim();
      if (!pw) {
        errorEl.textContent = 'Password cannot be empty';
        input.focus();
        return;
      }
      submitBtn.disabled = true;
      submitBtn.textContent = 'Verifying...';
      errorEl.textContent = '';
      try {
        await api.code.verifyPassword(pw);
        cleanup();
        resolve(pw);
      } catch (err) {
        errorEl.textContent = err.message || 'Invalid password';
        submitBtn.disabled = false;
        submitBtn.innerHTML = `
          <svg viewBox="0 0 16 16" width="12" height="12"><rect x="3" y="7" width="10" height="6" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M5 7V5a3 3 0 016 0v2" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>
          Unlock &amp; Save`;
        input.focus();
        input.select();
      }
    }

    submitBtn.addEventListener('click', submit);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') submit();
      if (e.key === 'Escape') { cleanup(); resolve(null); }
    });
  });
}

async function requireEditorPassword() {
  if (_editorPassword) return _editorPassword;
  const pw = await showPasswordModal();
  if (pw) _editorPassword = pw;
  return pw;
}

async function loadFileList() {
  const listEl = document.getElementById('ce-file-list');
  if (!listEl) return;
  try {
    const data = await api.code.listFiles();
    const files = data.files || [];
    listEl.innerHTML = files.map(f => `
      <div class="ce-file-item ${_currentFile === f.name ? 'active' : ''}" data-file="${f.name}">
        <svg viewBox="0 0 16 16" width="14" height="14" class="ce-file-icon">
          <path d="M4 1h5l4 4v9a1 1 0 01-1 1H4a1 1 0 01-1-1V2a1 1 0 011-1z" fill="none" stroke="currentColor" stroke-width="1.2"/>
          <polyline points="9,1 9,5 13,5" fill="none" stroke="currentColor" stroke-width="1.2"/>
        </svg>
        <div class="ce-file-name">${f.name}</div>
        <div class="ce-file-size">${fmtSize(f.size)}</div>
      </div>`
    ).join('');

    listEl.querySelectorAll('.ce-file-item').forEach(el => {
      el.addEventListener('click', () => openFile(el.dataset.file));
    });
  } catch (err) {
    listEl.innerHTML = `<div class="ce-loading" style="color:var(--red)">${err.message}</div>`;
  }
}

async function openFile(filename) {
  if (_dirty && _currentFile) {
    const discard = confirm(
      `You have unsaved changes in ${_currentFile}. Discard?`
    );
    if (!discard) return;
  }

  const wrap = document.getElementById('ce-editor-wrap');
  const toolbar = document.getElementById('ce-toolbar-actions');
  const info = document.getElementById('ce-file-info');
  if (!wrap) return;

  wrap.innerHTML = '<div class="ce-loading">Loading file...</div>';

  try {
    const data = await api.code.readFile(filename);
    _currentFile = filename;
    _dirty = false;

    const lockIcon = _editorPassword
      ? '<svg viewBox="0 0 16 16" width="12" height="12" style="color:var(--green)"><rect x="3" y="7" width="10" height="6" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M5 7V5a3 3 0 016 0v2" fill="none" stroke="currentColor" stroke-width="1.2"/><circle cx="8" cy="10" r="1" fill="currentColor"/></svg>'
      : '<svg viewBox="0 0 16 16" width="12" height="12" style="color:var(--orange)"><rect x="3" y="7" width="10" height="6" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M5 7V5a3 3 0 016 0v2" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>';

    info.innerHTML = `
      <span class="ce-filename font-mono">${filename}</span>
      <span class="ce-lang-badge">${langFromName(filename)}</span>
      <span class="ce-dirty-dot" id="ce-dirty-dot" style="display:none" title="Unsaved changes"></span>
      <span class="ce-lock-status" id="ce-lock-status" title="${_editorPassword ? 'Unlocked for editing' : 'Locked — password needed to save'}">${lockIcon}</span>`;

    toolbar.innerHTML = `
      <button class="btn btn-xs btn-primary" id="ce-save-btn" disabled>
        <svg viewBox="0 0 16 16" width="12" height="12"><path d="M12.5 1.5h-9a2 2 0 00-2 2v9a2 2 0 002 2h9a2 2 0 002-2v-7l-2-4z" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M5.5 1.5v4h5v-4M5.5 14.5v-4h5v4" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>
        Save
      </button>
      <button class="btn btn-xs btn-ghost" id="ce-revert-btn" disabled>Revert</button>`;

    const lineCount = data.content.split('\n').length;
    const lang = prismLang(filename);
    wrap.innerHTML = `
      <div class="ce-line-numbers" id="ce-line-nums"></div>
      <div class="ce-code-area">
        <pre class="ce-highlight language-${lang}" id="ce-highlight"><code>${highlightCode(data.content, filename)}\n</code></pre>
        <textarea class="ce-textarea" id="ce-textarea" spellcheck="false" autocomplete="off" autocorrect="off" autocapitalize="off">${escapeHtml(data.content)}</textarea>
      </div>
      <div class="ce-status-bar">
        <span>${lineCount} lines</span>
        <span>${fmtSize(data.content.length)}</span>
        <span class="font-mono">${langFromName(filename)}</span>
      </div>`;

    const textarea = document.getElementById('ce-textarea');
    const lineNums = document.getElementById('ce-line-nums');

    updateLineNumbers(textarea, lineNums);

    textarea.addEventListener('input', () => {
      _dirty = true;
      const dot = document.getElementById('ce-dirty-dot');
      if (dot) dot.style.display = '';
      const saveBtn = document.getElementById('ce-save-btn');
      const revertBtn = document.getElementById('ce-revert-btn');
      if (saveBtn) saveBtn.disabled = false;
      if (revertBtn) revertBtn.disabled = false;
      updateLineNumbers(textarea, lineNums);
      syncHighlight();
    });

    textarea.addEventListener('scroll', syncScroll);

    textarea.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 's') {
        e.preventDefault();
        saveCurrentFile();
      }
      if (e.key === 'Tab') {
        e.preventDefault();
        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;
        textarea.value = textarea.value.substring(0, start)
          + '  ' + textarea.value.substring(end);
        textarea.selectionStart = textarea.selectionEnd = start + 2;
        textarea.dispatchEvent(new Event('input'));
      }
    });

    document.getElementById('ce-save-btn')?.addEventListener(
      'click', saveCurrentFile
    );
    document.getElementById('ce-revert-btn')?.addEventListener(
      'click', () => openFile(filename)
    );

    document.querySelectorAll('.ce-file-item').forEach(el => {
      el.classList.toggle('active', el.dataset.file === filename);
    });

  } catch (err) {
    wrap.innerHTML = `<div class="ce-loading" style="color:var(--red)">Error: ${err.message}</div>`;
  }
}

async function saveCurrentFile() {
  if (!_currentFile) return;
  const textarea = document.getElementById('ce-textarea');
  if (!textarea) return;

  const pw = await requireEditorPassword();
  if (!pw) {
    toast('Save cancelled — password required', 'info');
    return;
  }

  updateLockIcon(true);

  const saveBtn = document.getElementById('ce-save-btn');
  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving...';
  }
  try {
    await api.code.saveFile(_currentFile, textarea.value, pw);
    _dirty = false;
    const dot = document.getElementById('ce-dirty-dot');
    if (dot) dot.style.display = 'none';
    const revertBtn = document.getElementById('ce-revert-btn');
    if (revertBtn) revertBtn.disabled = true;
    toast(`Saved ${_currentFile}`, 'success');
  } catch (err) {
    if (err.message.includes('Invalid editor password')) {
      _editorPassword = null;
      updateLockIcon(false);
      toast('Invalid password — please try again', 'error');
    } else {
      toast(`Save failed: ${err.message}`, 'error');
    }
  } finally {
    if (saveBtn) {
      saveBtn.disabled = !_dirty;
      saveBtn.innerHTML = `
        <svg viewBox="0 0 16 16" width="12" height="12"><path d="M12.5 1.5h-9a2 2 0 00-2 2v9a2 2 0 002 2h9a2 2 0 002-2v-7l-2-4z" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M5.5 1.5v4h5v-4M5.5 14.5v-4h5v4" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>
        Save`;
    }
  }
}

function updateLockIcon(unlocked) {
  const el = document.getElementById('ce-lock-status');
  if (!el) return;
  if (unlocked) {
    el.title = 'Unlocked for editing';
    el.innerHTML = '<svg viewBox="0 0 16 16" width="12" height="12" style="color:var(--green)"><rect x="3" y="7" width="10" height="6" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M5 7V5a3 3 0 016 0v2" fill="none" stroke="currentColor" stroke-width="1.2"/><circle cx="8" cy="10" r="1" fill="currentColor"/></svg>';
  } else {
    el.title = 'Locked — password needed to save';
    el.innerHTML = '<svg viewBox="0 0 16 16" width="12" height="12" style="color:var(--orange)"><rect x="3" y="7" width="10" height="6" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M5 7V5a3 3 0 016 0v2" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>';
  }
}

export function mountCodeEditor(root) {
  _container = root;
  _currentFile = null;
  _dirty = false;
  renderShell(root);
  loadFileList();

  document.getElementById('ce-push-all')?.addEventListener(
    'click', async () => {
      const pw = await requireEditorPassword();
      if (!pw) {
        toast('Push cancelled — password required', 'info');
        return;
      }
      const btn = document.getElementById('ce-push-all');
      btn.disabled = true;
      btn.textContent = 'Pushing...';
      try {
        const result = await api.agents.updateAll();
        toast(result.summary || 'Agents updated', 'success');
      } catch (err) {
        toast(`Push failed: ${err.message}`, 'error');
      } finally {
        btn.disabled = false;
        btn.innerHTML = `
          <svg viewBox="0 0 16 16" width="13" height="13"><path d="M8 1v10M4 7l4 4 4-4M2 13h12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
          Push to All Agents`;
      }
    }
  );
}

export function setEditorActions(bar) {
  bar.innerHTML = '';
}

export function unmountCodeEditor() {
  _currentFile = null;
  _dirty = false;
}
