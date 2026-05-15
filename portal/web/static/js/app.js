import { mountDesigner, mountProfileDetail, setDesignerActions } from './test-designer.js';
import { mountAgents, setAgentActions, unmountAgents } from './agents.js';
import { mountRunManager, setRunActions, unmountRunManager } from './run-manager.js';
import { mountRunDetail, unmountRunDetail } from './run-detail.js';
import { mountAgentDetail, unmountAgentDetail } from './agent-detail.js';
import { mountCodeEditor, setEditorActions, unmountCodeEditor } from './code-editor.js';
import { mountDashboard, setDashboardActions, unmountDashboard } from './dashboard.js';
import { mountWorkflows, mountWorkflowDetail, setWorkflowActions, unmountWorkflows } from './workflow-designer.js';
import { mountClusters, mountClusterDetail, setClustersActions, unmountClusters } from './clusters.js';

const loginScreen = document.getElementById('login-screen');
const appShell = document.getElementById('app-shell');
const loginForm = document.getElementById('login-form');
const loginError = document.getElementById('login-error');

function initTheme() {
  const saved = localStorage.getItem('nuload-theme') || 'dark';
  applyTheme(saved);
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute('content', theme === 'dark' ? '#09090b' : '#eef0f4');
  }
  const darkIcon = document.querySelector('.theme-icon-dark');
  const lightIcon = document.querySelector('.theme-icon-light');
  if (darkIcon && lightIcon) {
    darkIcon.style.display = theme === 'dark' ? '' : 'none';
    lightIcon.style.display = theme === 'light' ? '' : 'none';
  }
}

function wireThemeToggle() {
  const btn = document.getElementById('theme-toggle-btn');
  if (!btn) return;
  btn.addEventListener('click', () => {
    const current = document.documentElement.dataset.theme || 'dark';
    const next = current === 'dark' ? 'light' : 'dark';
    localStorage.setItem('nuload-theme', next);
    applyTheme(next);
  });
}

initTheme();

let root, pageTitle, topbarActions, navItems;

const GRAFANA_HOST = `${window.location.hostname}:3000`;

const PAGE_TITLES = {
  dashboard: 'Dashboard',
  designer: 'Test Designer',
  workflows: 'Workflow Designer',
  clusters: 'Cluster Manager',
  agents: 'Agent Manager',
  runs: 'Run Manager',
  editor: 'Code Editor',
};

let currentRoute = null;
let badgeInterval = null;

async function checkAuth() {
  try {
    const resp = await fetch('/api/auth/check');
    const data = await resp.json();
    return data.authenticated;
  } catch (_) {
    return false;
  }
}

function showApp() {
  loginScreen.classList.add('fade-out');
  setTimeout(() => {
    loginScreen.style.display = 'none';
    appShell.style.display = '';
    initApp();
  }, 300);
}

function showLogin() {
  loginScreen.style.display = '';
  loginScreen.classList.remove('fade-out');
  appShell.style.display = 'none';
  if (badgeInterval) { clearInterval(badgeInterval); badgeInterval = null; }
}

loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  loginError.textContent = '';
  const btn = document.getElementById('login-submit');
  btn.disabled = true;
  btn.textContent = 'Signing in...';

  const username = document.getElementById('login-user').value;
  const password = document.getElementById('login-pass').value;

  try {
    const resp = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    if (!resp.ok) {
      const err = await resp.json();
      loginError.textContent = err.detail || 'Login failed';
      btn.disabled = false;
      btn.textContent = 'Sign In';
      return;
    }
    showApp();
  } catch (err) {
    loginError.textContent = 'Connection error';
    btn.disabled = false;
    btn.textContent = 'Sign In';
  }
});

function initApp() {
  root = document.getElementById('app-root');
  pageTitle = document.getElementById('page-title');
  topbarActions = document.getElementById('topbar-actions');
  navItems = document.querySelectorAll('.nav-item');

    const routes = {
      dashboard: () => { setDashboardActions(topbarActions); mountDashboard(root); },
      designer:  () => { setDesignerActions(topbarActions); mountDesigner(root); },
      workflows: () => { setWorkflowActions(topbarActions); mountWorkflows(root); },
      clusters:  () => { setClustersActions(topbarActions); mountClusters(root); },
      agents:    () => { setAgentActions(topbarActions); mountAgents(root); },
      runs:      () => { setRunActions(topbarActions); mountRunManager(root); },
      editor:    () => { setEditorActions(topbarActions); mountCodeEditor(root); },
    };

    function teardown() {
      if (currentRoute === 'dashboard') unmountDashboard();
      if (currentRoute === 'agents') unmountAgents();
      if (currentRoute === 'runs') unmountRunManager();
      if (currentRoute === 'editor') unmountCodeEditor();
      if (currentRoute === 'workflows') unmountWorkflows();
      if (currentRoute === 'clusters') unmountClusters();
      if (currentRoute?.startsWith('run/')) unmountRunDetail();
      if (currentRoute?.startsWith('agent/')) unmountAgentDetail();
    }

  function navigate(route) {
    teardown();
    currentRoute = route;

    root.classList.remove('page-enter');
    void root.offsetWidth;
    root.classList.add('page-enter');

    const runMatch = route.match(/^run\/(\d+)$/);
    if (runMatch) {
      pageTitle.textContent = `Run #${runMatch[1]}`;
      topbarActions.innerHTML = '';
      navItems.forEach(n =>
        n.classList.toggle('active', n.dataset.route === 'runs'),
      );
      mountRunDetail(root, +runMatch[1]);
      return;
    }

    const wfMatch = route.match(/^workflow\/(\d+)$/);
    if (wfMatch) {
      pageTitle.textContent = 'Workflow Detail';
      topbarActions.innerHTML = '';
      navItems.forEach(n =>
        n.classList.toggle('active', n.dataset.route === 'workflows'),
      );
      mountWorkflowDetail(root, +wfMatch[1]);
      return;
    }

    const clusterMatch = route.match(/^cluster\/(\d+)$/);
    if (clusterMatch) {
      pageTitle.textContent = 'Cluster Detail';
      topbarActions.innerHTML = '';
      navItems.forEach(n =>
        n.classList.toggle('active', n.dataset.route === 'clusters'),
      );
      mountClusterDetail(root, +clusterMatch[1]);
      return;
    }

    const profileMatch = route.match(/^profile\/(\d+)$/);
    if (profileMatch) {
      pageTitle.textContent = 'Profile Detail';
      topbarActions.innerHTML = '';
      navItems.forEach(n =>
        n.classList.toggle('active', n.dataset.route === 'designer'),
      );
      mountProfileDetail(root, +profileMatch[1]);
      return;
    }

    const agentMatch = route.match(/^agent\/(\d+)$/);
    if (agentMatch) {
      pageTitle.textContent = `Agent #${agentMatch[1]}`;
      topbarActions.innerHTML = '';
      navItems.forEach(n =>
        n.classList.toggle('active', n.dataset.route === 'agents'),
      );
      mountAgentDetail(root, +agentMatch[1]);
      return;
    }

    pageTitle.textContent = PAGE_TITLES[route] || route;
    navItems.forEach(n =>
      n.classList.toggle('active', n.dataset.route === route),
    );

    const handler = routes[route];
    if (handler) handler();
  }

  navItems.forEach(n => {
    n.addEventListener('click', (e) => {
      e.preventDefault();
      window.location.hash = n.dataset.route;
      navigate(n.dataset.route);
    });
  });

  function onHashChange() {
    const hash = window.location.hash.replace('#', '') || 'dashboard';
    navigate(hash);
  }

  window.addEventListener('hashchange', onHashChange);
  onHashChange();

  updateBadges();
  badgeInterval = setInterval(updateBadges, 15000);

  document.getElementById('logout-btn')?.addEventListener('click', async () => {
    await fetch('/api/auth/logout', { method: 'POST' });
    showLogin();
  });

  wireThemeToggle();
}

async function updateBadges() {
  try {
    const [runCounts, agentsData, clustersData, healthData] =
      await Promise.all([
        fetch('/api/runs/counts').then(r => r.json()),
        fetch('/api/agents/?per_page=100').then(r => r.json()),
        fetch('/api/clusters/?per_page=100').then(r => r.json()),
        fetch('/api/clusters/health/all').then(r => r.json())
          .catch(() => ({})),
      ]);

    const agents = agentsData.items || agentsData;
    const totalAgents = agents.length;
    const busyIds = new Set(runCounts.busy_agent_ids || []);
    const freeAgents = agents.filter(
      a => !busyIds.has(a.id)).length;
    const activeRuns = runCounts.running || 0;

    const clusters = clustersData.items || [];
    const totalClusters = clusters.length;
    let healthyClusters = 0;
    let monitoredClusters = 0;
    for (const cl of clusters) {
      const hd = healthData[String(cl.id)];
      if (!hd || !hd.nodes || !hd.nodes.length) continue;
      monitoredClusters++;
      let hasIssue = false;
      for (const node of hd.nodes) {
        const fatals = (node.fatals || {}).fatal_logs || 0;
        const ooms = (node.crashes || {}).oom_kills || 0;
        if (fatals > 0 || ooms > 0) { hasIssue = true; break; }
      }
      if (!hasIssue) healthyClusters++;
    }

    const cb = document.getElementById('badge-clusters');
    if (cb) {
      if (totalClusters > 0) {
        const dot = monitoredClusters > 0
          ? (healthyClusters === monitoredClusters ? 'live' : 'warn')
          : 'idle';
        cb.innerHTML =
          `<span class="badge-dot ${dot}"></span>` +
          `<span class="badge-num">${monitoredClusters}</span>` +
          `<span class="badge-sep">/</span>` +
          `<span>${totalClusters}</span>`;
        cb.style.display = '';
      } else {
        cb.style.display = 'none';
      }
    }

    const ab = document.getElementById('badge-agents');
    if (ab) {
      const dot = freeAgents > 0 ? 'live' : 'idle';
      ab.innerHTML =
        `<span class="badge-dot ${dot}"></span>` +
        `<span class="badge-num">${freeAgents}</span>` +
        `<span class="badge-sep">/</span>` +
        `<span>${totalAgents}</span>`;
      ab.style.display = totalAgents > 0 ? '' : 'none';
    }

    const rb = document.getElementById('badge-runs');
    if (rb) {
      if (activeRuns > 0) {
        rb.innerHTML =
          `<span class="badge-dot live"></span>` +
          `<span class="badge-num">${activeRuns}</span>`;
        rb.style.display = '';
      } else {
        rb.style.display = 'none';
      }
    }
  } catch (_) {}
}

(async () => {
  const authed = await checkAuth();
  if (authed) {
    showApp();
  } else {
    showLogin();
  }
})();
