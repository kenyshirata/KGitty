'use strict';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let ROW = window.kgRow || 26;
const LANE_W = 14;
const COLORS = ['#4a8cf0', '#e2b340', '#4fc26b', '#d96fd0', '#f0605a', '#3ec9c9', '#f08a3c', '#9b8cf0'];

const freshRepoState = () => ({
  repo: null, commits: [], graph: [], graphW: 0,
  branches: [], remotes: [], tags: [], stashes: [], head: null, headHash: null,
  status: [], sel: { type: 'log' }, file: null, filter: '', draft: '', hunks: null, op: null, conflict: null, undo: [], redo: [], submodules: [], worktrees: [], flow: null, lfs: { available: false, patterns: [] }, dtab: 'commit', treeOpen: {}, lastCommit: null,
});
const state = { ...freshRepoState() };
// "Busy" is per tab: a running operation (commit with hooks, push, ...) blocks only its own tab, so other tabs can work.
Object.defineProperty(state, 'busy', { get: () => active >= 0 && !!tabs[active] && !!tabs[active].op });

/* ---------- tabs ---------- */

const tabs = [];
let active = -1;

function snapshot() {
  if (active < 0 || tabs[active].mgr) return;
  state.draft = readDraft();
  const snap = {};
  for (const k of Object.keys(freshRepoState())) snap[k] = state[k];
  tabs[active].snap = snap;
}

function persistTabs() {
  localStorage.setItem('tabs', JSON.stringify({ repos: tabs.map((t) => (t.mgr ? '@mgr' : t.repo)), active }));
}

function renderTabs() {
  $('#tabs').innerHTML =
    tabs.map((t, i) => `<div class="tab ${i === active ? 'active' : ''}${t.mgr ? ' mgr-tab' : ''}${tabMeta(t).color ? ' colored' : ''}" style="${tabMeta(t).color ? `--tc:${tabMeta(t).color}` : ''}" data-i="${i}" draggable="true" title="${esc(t.mgr ? window.t('Repository Manager') : t.repo)}">${t.dirty && gitOpts().tabDirty ? `<span class="tab-dot" title="${esc(window.t('Uncommitted changes'))}">●</span>` : ''}${t.op ? `<span class="spinner sm tab-spin" title="${esc(window.t(t.op.label))}…"></span>` : ''}<span class="tname">${esc(tabLabel(t))}</span><span class="x" data-close="${i}">✕</span></div>`).join('') +
    '<button class="tab-add" id="tab-add" title="New tab — repository manager">+</button>';
  if (typeof renderTabList === 'function') renderTabList();
}

async function activate(i) {
  snapshot();
  // The commit box keeps its text across refreshes; a different tab starts from that tab's own draft.
  $('#wc-commit').innerHTML = '';
  active = i;
  const t = tabs[i];
  $('#welcome').classList.add('hidden');
  $('#app').classList.remove('hidden');
  $('#app').classList.toggle('mgr-mode', !!t.mgr);
  if (t.mgr) {
    Object.assign(state, freshRepoState());
    renderTabs();
    persistTabs();
    syncBusyUi();
    return showMgr();
  }
  hideMgr();
  Object.assign(state, t.snap || freshRepoState(), { repo: t.repo });
  $('#repo-title .rt-name').textContent = t.repo.split(/[\\/]/).pop();
  $('#repo-title .rt-branch-name').textContent = '';
  $('#search').value = state.filter;
  $('#detail-left').innerHTML = '';
  renderTabs();
  persistTabs();
  if (t.snap) { renderSidebar(); renderList(); renderDetail(); }
  syncBusyUi();
  // A tab with a running operation is refreshed when that operation ends, so git is not asked while it holds its locks.
  if (!t.op) await refresh();
  autoFetchTick(FOCUS_FETCH_MS);
}

function closeTab(i) {
  if (tabs[i] && tabs[i].op) return setStatus('Wait for the running operation to finish', true);
  const wasActive = i === active;
  tabs.splice(i, 1);
  if (!tabs.length) {
    active = -1;
    Object.assign(state, freshRepoState());
    $('#app').classList.add('hidden');
    $('#welcome').classList.remove('hidden');
    renderRecent();
  } else if (wasActive) {
    active = -1;
    activate(Math.min(i, tabs.length - 1));
    return;
  } else if (i < active) active--;
  renderTabs();
  persistTabs();
}

/* ---------- git helpers ---------- */

// The operation (see execRun) whose code is running right now. Its git calls go to its own repository even if the
// user has switched to another tab meanwhile; outside an operation git runs in the repository that is shown.
let curOp = null;
const keepOp = (op) => { curOp = op; setTimeout(() => { if (curOp === op) curOp = null; }, 0); };

async function apiGit(args, input) {
  const op = curOp;
  const r = await window.api.git(op ? op.repo : state.repo, args, input, op && op.live ? op.id : false);
  if (op) keepOp(op); // the code that continues after this await still belongs to the operation
  return r;
}

async function git(args, input) {
  const r = await apiGit(args, input);
  if (r.code !== 0) throw new Error((r.stderr || r.stdout || 'git failed').trim());
  return r.stdout;
}

function setStatus(msg, err = false) {
  const el = $('#statusbar');
  el.textContent = msg;
  el.classList.toggle('err', err);
}

// Runs a repository operation with busy-state, status line and error dialog. Destructive operations
// (see UNDOABLE) snapshot the repository first so they can be undone. Resolves to false on failure.
// Each tab can run one operation at a time, and tabs run theirs independently (a commit hook in one project does
// not block another project).
let opSeq = 0;
const opsById = new Map();

function pushUndoFor(tab, undo) {
  if (tabs[active] === tab) return pushUndo(undo);
  if (!tab.snap) return;
  tab.snap.undo.push(undo);
  if (tab.snap.undo.length > UNDO_LIMIT) tab.snap.undo.shift();
  tab.snap.redo = [];
}

function endOp(op) {
  if (op.ended) return;
  op.ended = true;
  const wasActive = tabs[active] === op.tab;
  if (op.tab.op === op) op.tab.op = null;
  opsById.delete(op.id);
  renderTabs();
  syncBusyUi();
  if (op.live && wasActive) liveFinish(op);
}

async function execRun(label, fn, track) {
  if (state.busy || active < 0) return;
  const tab = tabs[active];
  const op = { id: ++opSeq, label, repo: state.repo, tab, started: Date.now(), live: gitOpts().liveOutput, liveText: '' };
  const name = op.repo.split(/[\\/]/).pop();
  const where = () => (tabs[active] === tab ? '' : name + ': ');
  tab.op = op;
  opsById.set(op.id, op);
  renderTabs();
  syncBusyUi();
  let undo = null;
  if (track) { try { undo = await captureUndo(label); } catch { undo = null; } }
  try {
    curOp = op;
    const p = fn();
    curOp = null;
    const out = await p;
    endOp(op);
    setStatus(where() + label + ' — done');
    if (undo) pushUndoFor(tab, undo);
    return out;
  } catch (e) {
    endOp(op);
    setStatus(where() + e.message.split('\n')[0], true);
    const hint = errorHint(e.message);
    const repoNote = tabs[active] === tab ? '' : `<p class="hint">${esc(op.repo)}</p>`;
    const again = await modal({ title: label + ' failed', body: `${repoNote}<pre>${esc(e.message)}</pre>${hint ? `<p class="hint">${esc(hint.text)}</p>` : ''}`, buttons: [{ label: 'Close', value: hint ? 'close' : true, primary: !hint }, ...(hint ? [{ label: hint.action, value: 'fix', primary: true }] : [])] });
    if (again === 'fix') setTimeout(() => prefsDialog(hint.tab), 0);
    return false;
  } finally {
    curOp = null;
    endOp(op);
    if (tabs[active] === tab) await refresh();
  }
}

/* Feedback while an operation runs (commit hooks such as husky can take a while): the moving bar under the toolbar,
   a spinner with the elapsed time in the status line and a spinner on the commit button, for the tab shown; every
   tab with a running operation also shows a spinner. */
const activeOp = () => { const t = tabs[active]; return (t && t.op) || null; };
let busyLoadHeld = false;

function drawBusy(op) {
  const el = $('#statusbar');
  const s = Math.floor((Date.now() - op.started) / 1000);
  const hooks = /^(Commit|Amend commit)$/.test(op.label) ? ' (running hooks, if any)' : '';
  el.classList.remove('err');
  el.innerHTML = `<span class="spinner sm"></span><span>${esc(window.t(op.label))}…${esc(hooks)}${s >= 2 ? ` ${s}s` : ''}</span>`;
}

function syncBusyUi() {
  const op = activeOp();
  document.body.classList.toggle('busy', !!op);
  if (op && !busyLoadHeld) { busyLoadHeld = true; showLoading(false); }
  else if (!op && busyLoadHeld) { busyLoadHeld = false; hideLoading(); }
  const el = $('#statusbar');
  if (op) drawBusy(op);
  else if (el.querySelector('.spinner')) el.textContent = '';
  renderLive();
}
setInterval(() => { const op = activeOp(); if (op) drawBusy(op); }, 1000);

/* Git output while the command runs (Preferences › Show Git output in real time), kept per operation. */
let liveHide = null;
function livePanel() {
  let el = $('#livelog');
  if (!el) {
    el = document.createElement('div');
    el.id = 'livelog';
    el.className = 'livelog hidden';
    el.innerHTML = '<div class="ll-head"><span class="spinner sm"></span><b></b><button class="ll-x" title="Close">×</button></div><pre></pre>';
    el.querySelector('.ll-x').onclick = () => el.classList.add('hidden');
    $('#statusbar').before(el);
  }
  return el;
}
function drawLive(op, running) {
  clearTimeout(liveHide);
  const el = livePanel();
  el.querySelector('b').textContent = window.t('Git output') + ' — ' + window.t(op.label);
  el.querySelector('.spinner').classList.toggle('hidden', !running);
  // A carriage return rewrites the line (git's progress counters), so only the text after the last one is kept.
  const lines = op.liveText.split('\n').map((l) => l.slice(l.lastIndexOf('\r') + 1)).slice(-300);
  const pre = el.querySelector('pre');
  pre.textContent = lines.join('\n');
  pre.scrollTop = pre.scrollHeight;
  el.classList.remove('hidden');
}
function renderLive() {
  const op = activeOp();
  if (op && op.live) return drawLive(op, true);
  clearTimeout(liveHide);
  livePanel().classList.add('hidden');
}
function liveFinish(op) {
  drawLive(op, false);
  liveHide = setTimeout(() => livePanel().classList.add('hidden'), 2500);
}
window.api.onGitOutput(({ id, text }) => {
  const op = opsById.get(id);
  if (!op) return;
  op.liveText = (op.liveText + text.replace(/\r\n/g, '\n')).slice(-30000);
  if (activeOp() === op) drawLive(op, true);
});

const run = (label, fn) => execRun(label, fn, UNDOABLE.test(label));
const runRaw = (label, fn) => execRun(label, fn, false);

/* ---------- modal / context menu ---------- */

function modal({ title, body = '', fields = [], buttons, collect, onOpen }) {
  return new Promise((resolve) => {
    const ov = $('#overlay');
    ov.innerHTML = `<div class="modal"><h3>${esc(title)}</h3>${body}
      ${fields.map((f, i) => `<div class="field"><label>${esc(f.label)}</label><input type="text" id="mf${i}" value="${esc(f.value || '')}" placeholder="${esc(f.placeholder || '')}"></div>`).join('')}
      <div class="btns">${buttons.map((b, i) => `<button class="${b.primary ? 'primary' : ''} ${b.danger ? 'danger' : ''}" data-i="${i}">${esc(b.label)}</button>`).join('')}</div></div>`;
    ov.classList.remove('hidden');
    const done = (v) => {
      const extra = collect && v === true ? collect(ov) : null;
      const vals = fields.map((_, i) => $('#mf' + i).value.trim());
      ov.classList.add('hidden');
      ov.innerHTML = '';
      resolve(extra || (v === true || v === 'ok' ? (fields.length ? vals : true) : v === false ? null : v));
    };
    ov.querySelectorAll('button').forEach((b) => (b.onclick = () => done(buttons[+b.dataset.i].value)));
    ov.onkeydown = (e) => {
      if (e.key === 'Escape') done(false);
      if (e.key === 'Enter' && fields.length) done(buttons.find((b) => b.primary).value);
    };
    if (onOpen) onOpen(ov);
    const first = $('#mf0');
    if (first) { first.focus(); first.select(); } else ov.querySelector('button.primary, button').focus();
  });
}

const prompt2 = (title, label, value = '') =>
  modal({ title, fields: [{ label, value }], buttons: [{ label: 'Cancel', value: false }, { label: 'OK', value: true, primary: true }] }).then((v) => (v && v[0]) || null);

const confirm2 = (title, msg, danger = false) =>
  modal({ title, body: `<p>${esc(msg)}</p>`, buttons: [{ label: 'Cancel', value: false }, { label: 'Confirm', value: true, primary: !danger, danger }] });

// Items: { label, action, keys?, disabled?, sub? }. `sub` is a list of items shown in a second panel at the side.
function closeCtxSub() { document.querySelectorAll('.ctx-sub').forEach((d) => d.remove()); }
function ctxMenu(x, y, items) {
  const el = $('#ctx');
  closeCtxSub();
  const rowHtml = (it, i) => (it === '-' ? '<hr>' : `<div data-i="${i}"${it.disabled ? ' class="off"' : ''}>${esc(it.label)}${it.sub ? '<span class="ctx-keys">›</span>' : it.keys ? `<span class="ctx-keys">${esc(it.keys)}</span>` : ''}</div>`);
  el.innerHTML = items.map(rowHtml).join('');
  el.classList.remove('hidden');
  el.style.left = Math.min(x, innerWidth - 220) + 'px';
  el.style.top = Math.min(y, innerHeight - el.offsetHeight - 8) + 'px';
  const done = () => { el.classList.add('hidden'); closeCtxSub(); };
  const openSub = (row, it) => {
    closeCtxSub();
    if (it.disabled) return;
    const d = document.createElement('div');
    d.className = 'ctx ctx-sub';
    d.innerHTML = it.sub.map(rowHtml).join('');
    document.body.appendChild(d);
    const r = row.getBoundingClientRect();
    d.style.left = (r.right + d.offsetWidth + 4 > innerWidth ? Math.max(4, r.left - d.offsetWidth - 2) : r.right + 2) + 'px';
    d.style.top = Math.max(4, Math.min(r.top - 5, innerHeight - d.offsetHeight - 8)) + 'px';
    d.onclick = (e) => {
      const sr = e.target.closest('[data-i]');
      const sit = sr && it.sub[+sr.dataset.i];
      if (!sit || sit.disabled) return;
      done();
      sit.action();
    };
  };
  el.onmouseover = (e) => {
    const row = e.target.closest('[data-i]');
    const it = row && items[+row.dataset.i];
    if (it && it.sub) openSub(row, it); else closeCtxSub();
  };
  el.onclick = (e) => {
    const row = e.target.closest('[data-i]');
    if (!row) return;
    const it = items[+row.dataset.i];
    if (it.disabled) return;
    if (it.sub) return openSub(row, it);
    done();
    it.action();
  };
}
document.addEventListener('mousedown', (e) => { if (!e.target.closest('#ctx, .ctx-sub')) { $('#ctx').classList.add('hidden'); closeCtxSub(); } });

/* ---------- loading data ---------- */

async function openRepo(dir) {
  let top;
  try {
    const r = await window.api.git(dir, ['rev-parse', '--show-toplevel']);
    if (r.code !== 0) throw new Error(r.stderr);
    top = r.stdout.trim();
  } catch {
    await modal({ title: 'Not a repository', body: `<p>${esc(dir)} is not a Git repository.</p>`, buttons: [{ label: 'OK', value: true, primary: true }] });
    return;
  }
  saveRecent(top);
  let i = tabs.findIndex((t) => t.repo === top);
  // Opening a repository from the repository manager tab replaces that tab, as in a browser.
  const mgrI = active >= 0 && tabs[active].mgr ? active : -1;
  if (mgrI >= 0 && !state.busy) {
    if (i < 0) { tabs[mgrI] = { repo: top, snap: null }; i = mgrI; } else { tabs.splice(mgrI, 1); if (i > mgrI) i--; }
    active = -1;
  } else if (i < 0) { tabs.push({ repo: top, snap: null }); i = tabs.length - 1; }
  await activate(i);
}

async function pickAndOpen() {
  const dir = await window.api.pickFolder(gitOpts().sourceDir);
  if (dir) openRepo(dir);
}

// Feedback while a repository loads: a thin moving bar under the toolbar for every refresh, and, when nothing is
// on screen yet (the repository was just opened), a message with a spinner where the commits will appear.
let loadingCount = 0;
function showLoading(first) {
  loadingCount++;
  $('#loadbar').classList.remove('hidden');
  if (!first) return;
  const name = state.repo ? state.repo.split(/[\\/]/).pop() : '';
  $('#commit-list').innerHTML = `<div class="repo-loading"><span class="spinner"></span><span>${esc(window.t('Loading repository…'))}</span><small data-no-i18n>${esc(name)}</small></div>`;
  $('#sb-refs').innerHTML = `<div class="repo-loading small"><span class="spinner"></span><span>${esc(window.t('Loading…'))}</span></div>`;
  listDrawn = '';
}
function hideLoading() {
  if (--loadingCount <= 0) { loadingCount = 0; $('#loadbar').classList.add('hidden'); }
}

async function refresh() {
  if (!state.repo) return;
  showLoading(!state.commits.length);
  // The user may switch tabs (or open the repository manager) while this runs. The loaders therefore fill a scratch
  // object, never the shared state, and the result is applied only if the same tab is still shown; otherwise it is
  // dropped, so one tab's data can never leak into another tab.
  const repo = state.repo;
  const tab = tabs[active];
  const shown = () => state.repo === repo && tabs[active] === tab;
  const s = { repo };
  try {
    await Promise.all([loadRefs(s), loadLog(s), loadStatus(s), loadSubmodules(s), loadWorktrees(s), loadLfs(s), loadFlow(s)]);
    if (!shown()) return;
    for (const k of ['branches', 'remotes', 'tags', 'stashes', 'head', 'headHash', 'commits', 'graph', 'graphW', 'status', 'op', 'submodules', 'worktrees', 'lfs', 'flow']) state[k] = s[k];
    renderSidebar();
    renderList();
    renderDetail();
    updateUndoUi();
    markActiveTabDirty();
    updateSyncBadges();
    $('#repo-title .rt-branch-name').textContent = state.head || (state.headHash ? state.headHash.slice(0, 7) + ' (detached)' : '');
  } catch (e) {
    if (shown()) { setStatus(e.message.split('\n')[0], true); renderSidebar(); renderList(); }
  } finally {
    hideLoading();
  }
}

async function loadRefs(s = state) {
  const out = await git(['for-each-ref', '--format=%(refname)%09%(objectname)%09%(HEAD)%09%(upstream:short)%09%(upstream:track)', 'refs/heads', 'refs/remotes', 'refs/tags']);
  s.branches = []; s.remotes = []; s.tags = [];
  for (const line of out.split('\n').filter(Boolean)) {
    const [ref, hash, head, upstream, track] = line.split('\t');
    if (ref.startsWith('refs/heads/')) s.branches.push({ name: ref.slice(11), hash, current: head === '*', upstream, track });
    else if (ref.startsWith('refs/remotes/')) {
      const name = ref.slice(13);
      if (!name.endsWith('/HEAD')) s.remotes.push({ name, hash });
    } else s.tags.push({ name: ref.slice(10), hash });
  }
  const cur = s.branches.find((b) => b.current);
  s.head = cur ? cur.name : null;
  s.headHash = (await window.api.git(s.repo, ['rev-parse', 'HEAD'])).stdout.trim() || null;
  const st = await window.api.git(s.repo, ['stash', 'list', '--format=%gd%x09%s']);
  s.stashes = st.stdout.split('\n').filter(Boolean).map((l) => { const [ref, msg] = l.split('\t'); return { ref, msg }; });
}

async function loadLog(s = state) {
  const r = await window.api.git(s.repo, ['log', '--exclude=refs/stash', '--all', '--date-order', '--pretty=format:%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%D%x1f%s%x1f%b%x1e']);
  s.commits = r.code ? [] : r.stdout.split('\x1e').map((s) => s.trim()).filter(Boolean).map((rec) => {
    const [hash, parents, author, email, at, refs, subject, ...body] = rec.split('\x1f');
    // Only whether the message has a description is kept (for the ↩ after the subject), not the text itself.
    const hasBody = body.join('\x1f').trim().length > 0;
    return { hash, parents: parents ? parents.split(' ') : [], author, email, time: +at * 1000, refs: parseRefs(refs, s), subject, hasBody };
  });
  await prepareGravatars(s.commits);
  buildGraph(s);
}

function parseRefs(d, s = state) {
  if (!d) return [];
  return d.split(', ').map((r) => {
    if (r.startsWith('HEAD -> ')) return { type: 'head', name: r.slice(8) };
    if (r === 'HEAD') return { type: 'head', name: 'HEAD' };
    if (r.startsWith('tag: ')) return { type: 'tag', name: r.slice(5) };
    if (/\/HEAD$/.test(r)) return null;
    return { type: r.includes('/') && s.remotes.some((x) => x.name === r) ? 'remote' : 'local', name: r };
  }).filter(Boolean);
}

async function loadStatus(s = state) {
  const r = await window.api.git(s.repo, ['status', '--porcelain=v1', '-z', '-uall']);
  const parts = r.stdout.split('\0');
  const files = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p.length < 4) continue;
    const x = p[0], y = p[1], path = p.slice(3);
    let orig = null;
    if (x === 'R' || x === 'C') orig = parts[++i];
    const conflict = x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D');
    files.push({ x, y, path, orig, conflict, staged: !conflict && x !== ' ' && x !== '?', unstaged: !conflict && (y !== ' ' || x === '?'), untracked: x === '?' });
  }
  await markLfsFiles(files, s);
  s.status = files;
  s.op = await detectOperation(s);
}

/* ---------- graph ---------- */

function buildGraph(s = state) {
  let lanes = [];
  let maxLanes = 1;
  s.graph = s.commits.map((c) => {
    const top = lanes.slice();
    let col = lanes.indexOf(c.hash);
    if (col < 0) {
      col = lanes.indexOf(null);
      if (col < 0) col = lanes.length;
      lanes[col] = c.hash;
    }
    for (let i = 0; i < lanes.length; i++) if (i !== col && lanes[i] === c.hash) lanes[i] = null;
    const parentCols = [];
    c.parents.forEach((p, idx) => {
      let pi = lanes.indexOf(p);
      if (idx === 0) {
        if (pi >= 0 && pi !== col) lanes[col] = null;
        else { lanes[col] = p; pi = col; }
      } else if (pi < 0) {
        pi = lanes.indexOf(null);
        if (pi < 0) pi = lanes.length;
        lanes[pi] = p;
      }
      parentCols.push(pi);
    });
    if (!c.parents.length) lanes[col] = null;
    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
    maxLanes = Math.max(maxLanes, top.length, lanes.length, col + 1);
    return { col, top, parentCols, hash: c.hash };
  });
  s.graphW = Math.min(maxLanes, 14) * LANE_W + 10;
}

// Each row's graph is only as wide as the lanes that appear in that row (lines passing through, the commit and its
// parents), so the message starts right after the rightmost branch line of the row, as in Fork.
function graphSvg(g, wc) {
  let last = g.col;
  g.top.forEach((h, i) => { if (h && i > last) last = i; });
  (g.parentCols || []).forEach((pc) => { if (pc > last) last = pc; });
  const W = Math.min(last + 1, 14) * LANE_W + 8, H = ROW, mid = H / 2;
  const x = (i) => Math.min(i, 13) * LANE_W + LANE_W / 2 + 2;
  let s = `<svg class="graph" width="${W}" height="${H}">`;
  if (wc) return s + `<circle cx="${x(g.col)}" cy="${mid}" r="4.5" fill="none" stroke="#8b8f96" stroke-width="2" stroke-dasharray="2 2"/>` + (g.down ? `<line x1="${x(g.col)}" y1="${mid}" x2="${x(g.col)}" y2="${H}" stroke="#8b8f96" stroke-width="2" stroke-dasharray="3 3"/>` : '') + '</svg>';
  const line = (x1, y1, x2, y2, ci) => `<path d="M${x1} ${y1} C ${x1} ${(y1 + y2) / 2}, ${x2} ${(y1 + y2) / 2}, ${x2} ${y2}" stroke="${COLORS[ci % COLORS.length]}" stroke-width="2" fill="none"/>`;
  g.top.forEach((h, i) => {
    if (!h) return;
    if (h === g.hash) s += line(x(i), 0, x(g.col), mid, i);
    else s += `<line x1="${x(i)}" y1="0" x2="${x(i)}" y2="${H}" stroke="${COLORS[i % COLORS.length]}" stroke-width="2"/>`;
  });
  g.parentCols.forEach((pc) => (s += line(x(g.col), mid, x(pc), H, pc)));
  s += `<circle cx="${x(g.col)}" cy="${mid}" r="4.5" fill="${COLORS[g.col % COLORS.length]}" style="stroke:var(--bg)" stroke-width="1.5"/></svg>`;
  return s;
}

/* ---------- rendering ---------- */

// The sections under "All Commits", in the order and with the visibility chosen in Preferences › Sidebar.
const SB_SECTIONS = [['branches', 'Branches'], ['remotes', 'Remotes'], ['tags', 'Tags'], ['stashes', 'Stashes'], ['submodules', 'Submodules'], ['worktrees', 'Worktrees'], ['lfs', 'Git LFS'], ['flow', 'Git Flow']];
// Out of the box only the first five sections are shown; Worktrees, Git LFS and Git Flow can be turned on in Preferences.
const SB_DEFAULT_HIDDEN = ['worktrees', 'lfs', 'flow'];
function sbLayout() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('sbLayout')) || {}; } catch { /* ignore */ }
  const ids = SB_SECTIONS.map(([id]) => id);
  const order = [...(Array.isArray(saved.order) ? saved.order : []).filter((id) => ids.includes(id))];
  for (const id of ids) if (!order.includes(id)) order.push(id);
  return { order, hidden: (Array.isArray(saved.hidden) ? saved.hidden : SB_DEFAULT_HIDDEN).filter((id) => ids.includes(id)) };
}
function setSbLayout(l) {
  try { localStorage.setItem('sbLayout', JSON.stringify(l)); } catch { /* ignore */ }
  renderSidebar();
}

// Text typed in the sidebar's Filter box: only branches, remotes, tags and stashes whose name contains it are listed.
let sbFilter = '';
const sbMatch = (list, key = 'name') => (sbFilter ? list.filter((x) => String(x[key]).toLowerCase().includes(sbFilter)) : list);

function renderSidebar() {
  const sb = $('#sb-refs');
  const n = state.status.length;
  const sect = (title, items) => items.length ? `<div class="sb-head">${title}</div>${items.join('')}` : '';
  const parts = {
    branches: () => sect('Branches', refTree('branch', sbMatch(state.branches), (b) => b.track === '[gone]', (b, label, d) => `<div class="sb-item ${b.current ? 'current' : ''}" data-kind="branch" data-name="${esc(b.name)}" title="${esc(b.name)}"${indent(d)}>${trackText(b.track) ? `<span class="ab">${esc(trackText(b.track))}</span>` : unpushedMark(b)}${branchIcon(b.track === '[gone]')}${esc(label)}</div>`)),
    remotes: () => sect('Remotes', refTree('remote', sbMatch(state.remotes), null, (b, label, d) => `<div class="sb-item" data-kind="remote" data-name="${esc(b.name)}" title="${esc(b.name)}"${indent(d)}>${icon(BRANCH_SVG)}${esc(label)}</div>`)),
    tags: () => sect('Tags', refTree('tag', sbMatch(state.tags), null, (b, label, d) => `<div class="sb-item" data-kind="tag" data-name="${esc(b.name)}" title="${esc(b.name)}"${indent(d)}>${icon(TAG_SVG)}${esc(label)}</div>`)),
    stashes: () => sect('Stashes', sbMatch(state.stashes, 'msg').map((b) => `<div class="sb-item ${state.sel.type === 'stash' && state.sel.ref === b.ref ? 'active' : ''}" data-kind="stash" data-name="${esc(b.ref)}" title="${esc(b.msg)}">${icon(STASH_SVG)}${esc(b.msg)}</div>`)),
    submodules: () => (sbFilter ? '' : submoduleSection()), worktrees: () => (sbFilter ? '' : worktreeSection()), lfs: () => (sbFilter ? '' : lfsSection()), flow: () => (sbFilter ? '' : flowSection()),
  };
  const layout = sbLayout();
  sb.innerHTML =
    `<div class="sb-item wc ${state.sel.type === 'wc' ? 'active' : ''}" data-act="wc">Local Changes${n ? `<span class="count">${n}</span>` : ''}</div>` +
    `<div class="sb-item wc ${['commit', 'log', 'stash'].includes(state.sel.type) ? 'active' : ''}" data-act="log">All Commits</div>` +
    layout.order.filter((id) => !layout.hidden.includes(id)).map((id) => parts[id]()).join('');
  applySbSections();
  applySbPicked();
}

// Every section of the sidebar (Branches, Remotes, Tags, Stashes, Submodules...) folds away under its heading;
// the folded ones are remembered across restarts by their English title.
const sbFolded = (() => {
  try { return new Set(JSON.parse(localStorage.getItem('sbFolded') || '[]')); } catch { return new Set(); }
})();
function applySbSections() {
  let folded = false;
  for (const el of [...$('#sb-refs').children]) {
    if (el.classList.contains('sb-head')) {
      const t = [...el.childNodes].find((n) => n.nodeType === 3 && n.textContent.trim());
      const title = t ? t.textContent.trim() : '';
      if (!title) { folded = false; continue; }
      folded = sbFolded.has(title);
      el.dataset.sect = title;
      el.classList.add('sb-sect');
      const w = document.createElement('span');
      w.className = 'sb-title';
      w.innerHTML = `<span class="sb-chev${folded ? '' : ' open'}">${CHEVRON_SVG}</span>`;
      w.append(t.textContent);
      el.replaceChild(w, t);
    } else if (folded) el.classList.add('sb-hidden');
    else if (el.dataset.act === 'wc' || el.dataset.act === 'log') folded = false;
  }
}
function toggleSbSection(title) {
  if (!sbFolded.delete(title)) sbFolded.add(title);
  try { localStorage.setItem('sbFolded', JSON.stringify([...sbFolded])); } catch { /* ignore */ }
  renderSidebar();
}

const SVG = (body) => `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
const BRANCH_SVG = SVG('<circle cx="4.5" cy="3.5" r="1.75"/><circle cx="4.5" cy="12.5" r="1.75"/><circle cx="11.5" cy="5.5" r="1.75"/><path d="M4.5 5.25v5.5M11.5 7.25c0 2.5-2 3-7 3.75"/>');
const FOLDER_SVG = SVG('<path d="M1.75 4.25c0-.69.56-1.25 1.25-1.25h3l1.5 1.75h5.5c.69 0 1.25.56 1.25 1.25v6.25c0 .69-.56 1.25-1.25 1.25H3c-.69 0-1.25-.56-1.25-1.25z"/>');
const FOLDER_OPEN_SVG = SVG('<path d="M1.75 12.25V4.25c0-.69.56-1.25 1.25-1.25h3l1.5 1.75h5c.69 0 1.25.56 1.25 1.25V7"/><path d="M1.75 12.25 3.6 7.6c.15-.37.5-.6.9-.6h9.4c.5 0 .85.5.67.97l-1.6 4.1c-.15.37-.5.6-.9.6H2.5"/>');
const REMOTE_SVG = SVG('<path d="M4.5 12.5h7.25a2.75 2.75 0 0 0 .4-5.47A4 4 0 0 0 4.4 6.6 3 3 0 0 0 4.5 12.5z"/>');
const TAG_SVG = SVG('<path d="M1.75 2.75v4.1c0 .33.13.65.37.88l6.15 6.15c.49.49 1.28.49 1.77 0l3.6-3.6c.49-.49.49-1.28 0-1.77L7.48 2.36a1.25 1.25 0 0 0-.88-.36H2.5a.75.75 0 0 0-.75.75z"/><circle cx="5" cy="5.25" r="1" fill="currentColor" stroke="none"/>');
const STASH_SVG = SVG('<rect x="1.75" y="2.25" width="12.5" height="11.5" rx="1.25"/><path d="M1.75 8h12.5M6.5 5h3M6.5 10.75h3"/>');
const CHEVRON_SVG = '<svg viewBox="0 0 16 16" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 4l4 4-4 4"/></svg>';

const icon = (svg, extra = '') => `<span class="sb-ico">${svg}${extra}</span>`;
const indent = (depth) => ` style="padding-left:${22 + depth * 14}px"`;

function branchIcon(gone) {
  return `<span class="sb-ico${gone ? ' gone' : ''}">${BRANCH_SVG}${gone ? '<span class="br-alert" title="Remote branch no longer exists">!</span>' : ''}</span>`;
}

// Sidebar folders start collapsed; the ones the user opens are remembered across restarts as "kind:path/to/folder".
const sbExpanded = (() => {
  try { return new Set(JSON.parse(localStorage.getItem('sbExpanded') || '[]')); } catch { return new Set(); }
})();
function toggleSbFolder(key) {
  if (!sbExpanded.delete(key)) sbExpanded.add(key);
  try { localStorage.setItem('sbExpanded', JSON.stringify([...sbExpanded])); } catch { /* ignore */ }
  renderSidebar();
}

// Lays refs out as a folder tree split on "/": folders first, then the refs directly inside, each alphabetical.
// For remotes the top-level folder is the remote itself and gets a cloud icon. A collapsed folder holding a ref
// for which `alert` is true shows the same small alert badge as the ref itself.
function refTree(kind, refs, alert, leaf) {
  const root = { dirs: new Map(), refs: [] };
  for (const r of refs) {
    const parts = r.name.split('/');
    let node = root;
    for (const p of parts.slice(0, -1)) {
      if (!node.dirs.has(p)) node.dirs.set(p, { dirs: new Map(), refs: [] });
      node = node.dirs.get(p);
    }
    node.refs.push({ r, label: parts[parts.length - 1] });
  }
  const cmp = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true });
  const hasAlert = (node) => !!alert && (node.refs.some((x) => alert(x.r)) || [...node.dirs.values()].some(hasAlert));
  const out = [];
  const walk = (node, path, depth) => {
    for (const name of [...node.dirs.keys()].sort(cmp)) {
      const full = path ? `${path}/${name}` : name;
      const key = `${kind}:${full}`;
      const open = !!sbFilter || sbExpanded.has(key);
      const isRemote = kind === 'remote' && depth === 0;
      const ico = isRemote ? REMOTE_SVG : open ? FOLDER_OPEN_SVG : FOLDER_SVG;
      out.push(`<div class="sb-item sb-folder" data-act="sb-folder" data-key="${esc(key)}" title="${esc(full)}" style="padding-left:${8 + depth * 14}px"><span class="sb-chev${open ? ' open' : ''}">${CHEVRON_SVG}</span><span class="sb-ico${isRemote ? ' remote' : ''}">${ico}${!open && hasAlert(node.dirs.get(name)) ? '<span class="br-alert" title="Contains branches whose remote no longer exists">!</span>' : ''}</span><span data-no-i18n>${esc(name)}</span></div>`);
      if (open) walk(node.dirs.get(name), full, depth + 1);
    }
    for (const x of node.refs.sort((a, b) => cmp(a.label, b.label))) out.push(leaf(x.r, x.label, depth));
  };
  walk(root, '', 0);
  return out;
}

/* ---------- sidebar multi-select and drag & drop ---------- */

// Branches (local and remote) picked with click / Ctrl+click / Shift+click, as "kind:name".
const PICKABLE = ['branch', 'remote'];
const DRAGGABLE = ['branch', 'remote', 'tag'];
const sbPicked = new Set();
let sbAnchor = null;
const sbKey = (el) => `${el.dataset.kind}:${el.dataset.name}`;
const sbPickable = (el) => PICKABLE.includes(el.dataset.kind);

function applySbPicked() {
  document.querySelectorAll('#sidebar .sb-item[data-kind]').forEach((el) => {
    el.classList.toggle('picked', sbPicked.has(sbKey(el)));
    if (DRAGGABLE.includes(el.dataset.kind)) el.draggable = true;
  });
}

function pickSb(el, e) {
  const key = sbKey(el);
  if (e.shiftKey && sbAnchor) {
    const items = [...document.querySelectorAll('#sidebar .sb-item[data-kind]')].filter(sbPickable);
    const a = items.findIndex((x) => sbKey(x) === sbAnchor), b = items.indexOf(el);
    if (a >= 0) {
      if (!(e.ctrlKey || e.metaKey)) sbPicked.clear();
      items.slice(Math.min(a, b), Math.max(a, b) + 1).forEach((x) => sbPicked.add(sbKey(x)));
      return applySbPicked();
    }
  }
  if (e.ctrlKey || e.metaKey) { if (!sbPicked.delete(key)) sbPicked.add(key); } else { sbPicked.clear(); sbPicked.add(key); }
  sbAnchor = key;
  applySbPicked();
}

function pickedRefs() {
  const refs = [...sbPicked].map((k) => { const i = k.indexOf(':'); return { kind: k.slice(0, i), name: k.slice(i + 1) }; });
  return {
    locals: refs.filter((r) => r.kind === 'branch' && r.name !== state.head && state.branches.some((b) => b.name === r.name)).map((r) => r.name),
    remotes: refs.filter((r) => r.kind === 'remote' && state.remotes.some((b) => b.name === r.name)).map((r) => r.name),
  };
}

function pickedMenu(e) {
  const { locals, remotes } = pickedRefs();
  const n = locals.length + remotes.length;
  if (n) ctxMenu(e.clientX, e.clientY, [{ label: `Delete ${n} branches`, action: deletePickedBranches }]);
}

// Deletes the picked branches after a confirmation. Picked remote branches are deleted on the server; the
// checkbox also deletes the remote branch that each picked local branch tracks.
async function deletePickedBranches() {
  const { locals, remotes } = pickedRefs();
  if (!locals.length && !remotes.length) return;
  const upstreams = [...new Set(locals.map((n) => state.branches.find((b) => b.name === n).upstream)
    .filter((u) => u && !remotes.includes(u) && state.remotes.some((r) => r.name === u)))];
  const list = [...locals, ...remotes].map((n) => `<li>${esc(n)}</li>`).join('');
  let alsoRemote = false;
  const answer = modal({
    title: 'Delete branches',
    body: `<p>Delete ${locals.length} local and ${remotes.length} remote branch(es)?</p><ul class="del-list" data-no-i18n>${list}</ul>` +
      (upstreams.length ? `<label class="cl-opt"><input type="checkbox" id="del-remote"> Also delete on the remote (${upstreams.length})</label>` : ''),
    buttons: [{ label: 'Cancel', value: false }, { label: 'Delete', value: true, danger: true }],
  });
  const cb = $('#del-remote');
  if (cb) cb.onchange = () => { alsoRemote = cb.checked; };
  if (!(await answer)) return;
  const onServer = alsoRemote ? [...remotes, ...upstreams] : remotes;
  sbPicked.clear();
  run('Delete branches', async () => {
    if (locals.length) await git(['branch', '-D', ...locals]);
    const byRemote = {};
    onServer.forEach((x) => { const [r, ...b] = x.split('/'); (byRemote[r] = byRemote[r] || []).push(b.join('/')); });
    for (const r of Object.keys(byRemote)) await git(['push', r, '--delete', ...byRemote[r]]);
  });
}

// The Delete key acts on the picked branches only while the sidebar was the last place clicked.
let sbFocused = false;
document.addEventListener('mousedown', (e) => { sbFocused = !!e.target.closest('#sidebar'); }, true);
const deleteKeyBranches = () => { if (sbFocused && sbPicked.size) deletePickedBranches(); };
// F2 renames and Ctrl+C copies the name of the one branch picked in the sidebar.
document.addEventListener('keydown', (e) => {
  if (!sbFocused || !sbPicked.size || sbPicked.size > 1 || e.altKey || e.shiftKey || overlayOpen() || typingTarget(e.target)) return;
  const [kind, ...rest] = [...sbPicked][0].split(':');
  if (kind !== 'branch') return;
  const name = rest.join(':');
  if (e.key === 'F2' && !e.ctrlKey && !e.metaKey) { e.preventDefault(); renameBranch(name); }
  else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c' && !String(window.getSelection())) { e.preventDefault(); navigator.clipboard.writeText(name); setStatus(window.t('Copied {0}').replace('{0}', name)); }
});

// Dragging a branch, remote branch or tag onto a local branch offers merge / rebase; dragging a local branch onto
// a remote offers to push it there.
let sbDrag = null;
function sbDropTarget(e) {
  if (!sbDrag) return null;
  const it = e.target.closest('.sb-item');
  if (!it) return null;
  if (it.dataset.kind === 'branch' && !(sbDrag.kind === 'branch' && it.dataset.name === sbDrag.name)) return it;
  const k = it.dataset.key || '';
  if (sbDrag.kind === 'branch' && k.startsWith('remote:') && !k.slice(7).includes('/')) return it;
  return null;
}
function clearSbDrop(keep) {
  document.querySelectorAll('#sidebar .sb-item.drop').forEach((x) => x !== keep && x.classList.remove('drop'));
}
function sbDropMenu(e, src, t) {
  const x = src.name;
  if (t.dataset.key) {
    const r = t.dataset.key.slice(7);
    return ctxMenu(e.clientX, e.clientY, [{ label: `Push ${x} to ${r}`, action: () => run('Push', () => git(['push', '-u', r, x])) }]);
  }
  const y = t.dataset.name;
  if (y === state.head) {
    return ctxMenu(e.clientX, e.clientY, [
      { label: `Merge ${x} into ${y}`, action: () => run('Merge', () => gitAllowConflict(['merge', x])) },
      { label: `Rebase ${y} onto ${x}`, action: () => rebaseOnto(x) },
    ]);
  }
  ctxMenu(e.clientX, e.clientY, [
    { label: `Merge ${x} into ${y}`, action: () => run('Merge', async () => { await git(['checkout', y]); await afterCheckout(); return gitAllowConflict(['merge', x]); }) },
    { label: `Rebase ${y} onto ${x}`, action: async () => {
      if (await confirm2('Rebase', `Rebase ${y} onto ${x}? The commits of ${y} are rewritten.`)) run('Rebase onto ' + x, () => gitAllowConflict(['rebase', x, y]));
    } },
  ]);
}

// Small counters on the Pull and Push buttons: commits of the current branch's upstream not yet pulled, and local
// commits not yet pushed (as of the last fetch).
function updateSyncBadges() {
  const cur = state.branches.find((b) => b.current);
  const track = (cur && cur.track) || '';
  const n = (re) => { const m = re.exec(track); return m ? +m[1] : 0; };
  const set = (id, count, tip) => {
    const btn = $(id);
    if (!btn) return;
    let el = btn.querySelector('.tb-badge');
    if (!count) { if (el) el.remove(); return; }
    if (!el) { el = document.createElement('span'); el.className = 'tb-badge'; el.dataset.noI18n = ''; btn.appendChild(el); }
    el.textContent = count > 99 ? '99+' : String(count);
    el.title = window.t(tip).replace('{0}', count);
  };
  set('#tb-pull', n(/behind (\d+)/), '{0} commit(s) to pull');
  set('#tb-push', n(/ahead (\d+)/), '{0} commit(s) to push');
}

// A branch that is not on any remote yet (new, never pushed) gets a visible "new" mark in the sidebar.
function unpushedMark(b) {
  if (b.upstream || !state.remotes.length || remoteOfBranch(b.name)) return '';
  return `<span class="ab unpushed" title="${esc(window.t('Local only — not on any remote'))}">${esc(window.t('new'))}</span>`;
}

function trackText(t) {
  if (!t) return '';
  // A branch whose remote is gone shows the alert badge on its icon instead of a mark here.
  return t.replace(/ahead (\d+)/, '$1↑').replace(/behind (\d+)/, '$1↓').replace(/[\[\],]/g, '').replace('gone', '').trim();
}

// "26 nov 2026": day, month cut to three letters (in the interface language) and year.
function fmtDate(ms) {
  const d = new Date(ms);
  const month = d.toLocaleDateString(kgLocale(), { month: 'short' }).replace(/\./g, '').trim().slice(0, 3);
  return `${String(d.getDate()).padStart(2, '0')} ${month} ${d.getFullYear()}`;
}

// "26 nov 2026 10:53": the same with the time of day (24 hours).
const fmtDateTime = (ms) => {
  const d = new Date(ms);
  return `${fmtDate(ms)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

// The remote branch a local branch is published as: its upstream if that still exists, otherwise a remote
// branch with the same name. Null when the branch exists only locally.
function remoteOfBranch(name) {
  const b = state.branches.find((x) => x.name === name);
  if (!b) return null;
  if (b.upstream && state.remotes.some((r) => r.name === b.upstream)) return b.upstream;
  const same = state.remotes.find((r) => r.name.slice(r.name.indexOf('/') + 1) === name);
  return same ? same.name : null;
}

function badges(c) {
  if (!kgGetAppearance().showRefs) return '';
  // Compact labels: a remote branch on the same commit as the local branch it publishes is shown only through the
  // cloud icon on the local badge.
  const hidden = new Set();
  if (gitOpts().compactLabels) c.refs.forEach((r) => { if (r.type === 'local' || r.type === 'head') { const rem = remoteOfBranch(r.name); if (rem) hidden.add(rem); } });
  // The log may be parsed before the refs finish loading, which would leave a remote branch typed as local.
  const fixed = c.refs.map((r) => (r.type === 'local' && r.name.includes('/') && state.remotes.some((x) => x.name === r.name) ? { ...r, type: 'remote' } : r));
  return fixed.filter((r) => !(r.type === 'remote' && hidden.has(r.name))).map((r) => {
    if (r.type === 'remote') return `<span class="badge remote" title="${esc(window.t('Remote branch'))}"><span class="badge-ico">${REMOTE_SVG}</span>${esc(r.name)}</span>`;
    if (r.type === 'tag') return `<span class="badge tag" title="${esc(window.t('Tag'))}"><span class="badge-ico">${TAG_SVG}</span>${esc(r.name)}</span>`;
    if (r.type !== 'local' && r.type !== 'head') return `<span class="badge ${r.type}">${esc(r.name)}</span>`;
    const rem = remoteOfBranch(r.name);
    const tip = rem ? window.t('On the remote as {0}').replace('{0}', rem) : window.t('Local only — not on any remote');
    return `<span class="badge ${r.type}${!rem && state.remotes.length ? ' unpushed' : ''}" title="${esc(tip)}"><span class="badge-ico">${rem ? REMOTE_SVG : BRANCH_SVG}</span>${esc(r.name)}</span>`;
  }).join('');
}

// Relative dates ("3 days ago") for the log; the exact date and time stay available as a tooltip.
let relFmt = null, relLocale = '';
function fmtCommitDate(ms) {
  if (kgGetAppearance().dateFmt !== 'relative') return fmtDateTime(ms);
  if (relLocale !== kgLocale()) { relLocale = kgLocale(); relFmt = new Intl.RelativeTimeFormat(relLocale, { numeric: 'auto' }); }
  const s = Math.round((ms - Date.now()) / 1000);
  for (const [unit, secs] of [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]]) {
    if (Math.abs(s) >= secs) return relFmt.format(Math.round(s / secs), unit);
  }
  return relFmt.format(0, 'second');
}

const LOG_COLUMNS = {
  author: (c) => `<span class="auth">${avatarHtml(c.author, c.email)}<span class="an">${esc(c.author)}</span></span>`,
  date: (c) => `<span class="date" title="${esc(new Date(c.time).toLocaleString(kgLocale()))}">${fmtCommitDate(c.time)}</span>`,
  sha: (c) => `<span class="sha">${c.hash.slice(0, 7)}</span>`,
};

// The commit list holds every commit of the repository, so it is virtual: a spacer as tall as all rows keeps the
// scroll bar right, and only the rows in view (plus a margin) exist in the page. Rows have a fixed height (ROW).
let listRows = [];  // indices into state.commits shown by the list (after the filter)
let listDrawn = ''; // "first:last" of the rows currently in the page
const LIST_MARGIN = 30;

function renderList() {
  const list = $('#commit-list');
  const match = searchPredicate();
  listRows = [];
  state.commits.forEach((c, i) => { if (!match || match(c)) listRows.push(i); });
  if (!listRows.length) { list.innerHTML = `<div class="empty">${esc(window.t(searchBusy ? 'Searching…' : 'No commits'))}</div>`; listDrawn = ''; return; }
  if (!list.querySelector('.cl-spacer')) list.innerHTML = '<div class="cl-spacer"><div class="cl-win"></div></div>';
  list.querySelector('.cl-spacer').style.height = listRows.length * ROW + 'px';
  listDrawn = '';
  drawListWindow();
}

function drawListWindow() {
  const list = $('#commit-list');
  const win = list.querySelector('.cl-win');
  if (!win) return;
  const first = Math.max(0, Math.floor(list.scrollTop / ROW) - LIST_MARGIN);
  const last = Math.min(listRows.length, Math.ceil((list.scrollTop + list.clientHeight) / ROW) + LIST_MARGIN);
  const key = `${first}:${last}`;
  if (key === listDrawn) return;
  listDrawn = key;
  const f = state.filter;
  const cols = kgGetAppearance().columns.filter((k) => LOG_COLUMNS[k]);
  let html = '';
  for (let r = first; r < last; r++) {
    const i = listRows[r], c = state.commits[i];
    html += `<div class="crow ${state.sel.type === 'commit' && state.sel.hash === c.hash ? 'sel' : ''}" data-hash="${c.hash}">` +
      (f ? '' : graphSvg(state.graph[i])) +
      `<span class="msg">${badges(c)}${esc(c.subject)}${c.hasBody ? `<span class="has-body" title="${esc(window.t('The commit message has a description'))}">↩</span>` : ''}</span>` + cols.map((k) => LOG_COLUMNS[k](c)).join('') + '</div>';
  }
  win.style.transform = `translateY(${first * ROW}px)`;
  win.innerHTML = html;
}

let listScrollQueued = false;
$('#commit-list').addEventListener('scroll', () => {
  if (listScrollQueued) return;
  listScrollQueued = true;
  requestAnimationFrame(() => { listScrollQueued = false; drawListWindow(); });
});
new ResizeObserver(() => { listDrawn = ''; drawListWindow(); }).observe($('#commit-list'));

// Scrolls the list so the commit is in view: centred, or only as far as needed ('nearest').
function scrollToCommit(hash, block = 'center') {
  const list = $('#commit-list');
  const r = listRows.findIndex((i) => state.commits[i].hash === hash);
  if (r < 0) return;
  const top = r * ROW, h = list.clientHeight;
  if (block === 'center') list.scrollTop = Math.max(0, top - h / 2 + ROW / 2);
  else if (top < list.scrollTop) list.scrollTop = top;
  else if (top + ROW > list.scrollTop + h) list.scrollTop = top + ROW - h;
  drawListWindow();
}

// Moves the selection in the commit list by `delta` rows (arrow keys).
function moveCommitSelection(delta) {
  if (!listRows.length) return;
  const cur = state.sel.type === 'commit' ? listRows.findIndex((i) => state.commits[i].hash === state.sel.hash) : -1;
  const r = Math.min(listRows.length - 1, Math.max(0, cur < 0 ? 0 : cur + delta));
  const hash = state.commits[listRows[r]].hash;
  selectCommit(hash);
  scrollToCommit(hash, 'nearest');
}

const STATUS_LABEL = { M: 'M', A: 'A', D: 'D', R: 'R', C: 'C', '?': 'U', T: 'M', U: 'U' };

function fileRow(path, code, opts = {}) {
  const base = path.split('/').pop(), dir = path.slice(0, path.length - base.length);
  const sel = state.file && state.file.path === path && state.file.area === opts.area ? 'sel' : '';
  const c = STATUS_LABEL[code] || code;
  const tree = opts.depth != null;
  const pad = tree ? ` style="padding-left:${26 + opts.depth * 14}px"` : '';
  const label = tree ? esc(base) : `${esc(base)} <small>${esc(dir)}</small>`;
  return `<div class="frow ${sel}"${pad} data-path="${esc(path)}" data-area="${opts.area || ''}"><span class="st ${c === '!' ? 'X' : c}">${c}</span><span class="name" title="${esc(path)}">${label}</span>${opts.lfs ? '<span class="lfs-badge" title="Stored with Git LFS">LFS</span>' : ''}${opts.acts || ''}</div>`;
}

function renderDetail() {
  applyLayout();
  const t = state.sel.type;
  if (t === 'wc') return renderWorkingCopy();
  if (t === 'stash') return renderStashDetail();
  if (t === 'log') {
    // All Commits with nothing selected: show the latest commit of the current branch (HEAD) instead of an empty panel.
    const h = state.commits.find((c) => c.hash === state.headHash) || state.commits[0];
    if (h) return selectCommit(h.hash, true);
    $('#detail-left').innerHTML = '<div class="empty">Select a commit to see its details</div>';
    $('#detail-right').innerHTML = '';
    return;
  }
  return renderCommitDetail();
}

/* ---------- diff ---------- */

async function showFileDiff() {
  const { path, area } = state.file;
  if (area === 'conflict') return showConflict(path);
  const right = $('#detail-right');
  let r;
  if (area === 'stash') return showStashFileDiff(path);
  if (IMAGE_EXT.test(path) && ['commit', 'staged', 'unstaged'].includes(area)) return showImageDiff(path, area);
  if (area === 'tree') return showTreeFile(path);
  if (area === 'commit') {
    const c = state.commits.find((x) => x.hash === state.sel.hash);
    r = c.parents.length
      ? await window.api.git(state.repo, ['diff', '-M', c.parents[0], c.hash, '--', path])
      : await window.api.git(state.repo, ['show', '--format=', c.hash, '--', path]);
  } else if (area === 'staged') {
    r = await window.api.git(state.repo, ['diff', '--cached', '--', path]);
  } else {
    const f = state.status.find((x) => x.path === path);
    r = f && f.untracked
      ? await window.api.git(state.repo, ['diff', '--no-index', '--', '/dev/null', path])
      : await window.api.git(state.repo, ['diff', '--', path]);
  }
  if (!state.file || state.file.path !== path || state.file.area !== area) return;
  const f = state.status.find((x) => x.path === path);
  const mode = area === 'staged' ? 'staged' : area === 'unstaged' && f && !f.untracked ? 'unstaged' : null;
  const seg = (v, label) => `<button data-view="${v}" class="${diffView === v ? 'primary' : ''}">${label}</button>`;
  right.innerHTML = `<div class="diff-title"><span>${esc(path)}</span><span class="seg">${seg('unified', 'Unified')}${seg('split', 'Side by side')}</span></div>` + renderDiff(r.stdout, mode, path);
}

let diffLang = null;
let diffView = 'unified';
try { diffView = localStorage.getItem('diffView') === 'split' ? 'split' : 'unified'; } catch { /* ignore */ }

// Splits a unified diff into its file header and hunks (each hunk: header line + body lines).
function parseDiff(text) {
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const first = lines.findIndex((l) => l.startsWith('@@'));
  if (first < 0) return null;
  const hunks = [];
  for (const l of lines.slice(first)) {
    if (l.startsWith('@@')) hunks.push([l]); else hunks[hunks.length - 1].push(l);
  }
  return { header: lines.slice(0, first), hunks };
}

function hunkButtons(mode) {
  const btn = (i, op, label) => `<button data-hunk="${i}" data-op="${op}">${label}</button>`;
  return () => ''; // hunk actions appear on hover instead (see showHot)
}

// Changed lines carry their hunk/line index so a text selection can be mapped back to patch lines.
const lineData = (cls, mode, hi, k) => (cls && mode ? ` data-h="${hi}" data-l="${k}"` : '');

// Renders hunks as unified or side-by-side; when mode is set, hunks/lines can be staged individually.
function renderHunks(text, mode) {
  hideHot();
  const d = parseDiff(text);
  if (!d) return null;
  state.hunks = mode ? { mode, header: d.header.join('\n') + '\n', hunks: d.hunks.map((h) => h.join('\n') + '\n'), lines: d.hunks } : null;
  const acts = hunkButtons(mode);
  const hl = d.hunks.map((h) => highlightHunk(h, diffLang));
  const wd = d.hunks.map(hunkWordRanges);
  const codeOf = (hi, k, text) => markRanges(hl[hi][k] ?? esc(text), wd[hi][k]) || ' ';
  const bar = (h, i) => `<span>${esc(h[0])}</span><span class="hacts">${acts(i)}</span>`;
  if (diffView === 'split') return renderSplit(d, mode, bar, codeOf);
  const line = (hi, no) => (l, k) => {
    const cls = l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : '';
    const a = l[0] === '\\' || l[0] === '+' ? '' : no.o++;
    const b = l[0] === '\\' || l[0] === '-' ? '' : no.n++;
    return `<div class="${cls}"${lineData(cls, mode, hi, k + 1)}><span class="gn">${a}</span><span class="gn">${b}</span><span class="cd">${codeOf(hi, k + 1, l.slice(1))}</span></div>`;
  };
  const hunkNo = (h) => { const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(h[0]); return { o: m ? +m[1] : 1, n: m ? +m[2] : 1 }; };
  const body =
    d.hunks.map((h, i) => {
      const lines = h.slice(1).map(line(i, hunkNo(h))).join('');
      return `<div class="hunkbar">${bar(h, i)}</div>${mode ? `<div class="hbody" data-hb="${i}">${lines}</div>` : lines}`;
    }).join('');
  return `<pre class="diff">${body}</pre>`;
}

function renderSplit(d, mode, bar, codeOf) {
  const cell = (side, hi, item) => {
    if (!item) return '<td class="ln"></td><td class="code empty"></td>';
    const cls = item.type === 'ctx' ? '' : side === 'old' ? 'del' : 'add';
    return `<td class="ln">${item.no}</td><td class="code ${cls}"${lineData(cls, mode, hi, item.k)}><span class="cd">${codeOf(hi, item.k, item.text)}</span></td>`;
  };
  let rows = '';
  const hb = (hi) => (mode ? ` data-hb="${hi}"` : '');
  d.hunks.forEach((h, hi) => {
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(h[0]);
    let o = m ? +m[1] : 1, n = m ? +m[2] : 1;
    let dels = [], adds = [];
    const flush = () => {
      for (let i = 0; i < Math.max(dels.length, adds.length); i++) rows += `<tr${hb(hi)}>${cell('old', hi, dels[i])}${cell('new', hi, adds[i])}</tr>`;
      dels = []; adds = [];
    };
    rows += `<tr class="hunkbar"><td colspan="4"><div class="hb">${bar(h, hi)}</div></td></tr>`;
    for (let k = 1; k < h.length; k++) {
      const l = h[k], c = l[0], text = l.slice(1);
      if (c === '-') dels.push({ type: 'del', no: o++, text, k });
      else if (c === '+') adds.push({ type: 'add', no: n++, text, k });
      else if (c === '\\') continue;
      else { flush(); rows += `<tr${hb(hi)}>${cell('old', hi, { type: 'ctx', no: o++, text, k })}${cell('new', hi, { type: 'ctx', no: n++, text, k })}</tr>`; }
    }
    flush();
  });
  return `<table class="split"><colgroup><col class="cn"><col><col class="cn"><col></colgroup>${rows}</table>`;
}

function renderDiff(text, mode, path) {
  state.hunks = null;
  diffLang = path ? langFor(path) : null;
  if (!text.trim()) return '<div class="empty">No textual changes (empty or binary file)</div>';
  if (LFS_POINTER.test(text)) return lfsDiffHtml(text);
  if (text.split('\n').length <= 6000) { const h = renderHunks(text, mode); if (h) return h; }
  const lines = text.split('\n');
  const cut = lines.length > 6000;
  const out = lines.slice(0, 6000).map((l) => {
    let cls = '';
    if (l.startsWith('@@')) cls = 'hunk';
    else if (/^(diff --git|index |--- |\+\+\+ |new file|deleted file|similarity|rename |old mode|new mode)/.test(l)) cls = 'meta';
    else if (l[0] === '+') cls = 'add';
    else if (l[0] === '-') cls = 'del';
    return `<div class="${cls}">${esc(l) || ' '}</div>`;
  });
  if (cut) out.push('<div class="meta">… diff truncated …</div>');
  return `<pre class="diff">${out.join('')}</pre>`;
}

/* ---------- actions ---------- */

const stage = (paths) => run('Stage', () => git(['add', '--', ...paths]));
async function unstage(paths) {
  return run('Unstage', async () => {
    try { await git(['restore', '--staged', '--', ...paths]); }
    catch { await git(['rm', '--cached', '-r', '--', ...paths]); }
  });
}

const discard = (path) => discardPaths([path]);

// Throws away the changes of one or more files in the working copy, after one confirmation.
async function discardPaths(paths) {
  const files = paths.map((p) => state.status.find((x) => x.path === p)).filter(Boolean);
  if (!files.length) return;
  const what = files.length === 1 ? files[0].path : window.t('{0} file(s)').replace('{0}', files.length);
  const extra = files.some((f) => f.untracked) ? ' Untracked files are deleted.' : '';
  if (!(await confirm2('Discard changes', `Discard changes to ${what}? This cannot be undone.${extra}`, true))) return;
  const untracked = files.filter((f) => f.untracked).map((f) => f.path);
  const tracked = files.filter((f) => !f.untracked).map((f) => f.path);
  await run('Discard', async () => {
    if (tracked.length) await git(['restore', '--', ...tracked]);
    if (untracked.length) await git(['clean', '-fd', '--', ...untracked]);
  });
}

async function doCommit() {
  const msg = readDraft().trim();
  const subject = $('#msg').value.trim();
  const amend = $('#amend').checked;
  if (!subject && !amend) return setStatus('Enter a commit subject', true);
  if (state.status.some((f) => f.conflict)) return setStatus('Resolve all conflicts before committing', true);
  if (!state.status.some((f) => f.staged) && !amend) return setStatus('Nothing staged', true);
  const tab0 = tabs[active];
  const ok = await run(amend ? 'Amend commit' : 'Commit', () => git(['commit', ...(amend ? ['--amend'] : []), ...(msg ? ['-F', '-'] : ['--no-edit'])], msg || undefined));
  if (tabs[active] !== tab0) {
    // The user moved to another tab while the hooks ran: only that tab's own draft is cleared.
    if (ok !== false && ok !== undefined && tab0.snap) tab0.snap.draft = '';
    if (ok !== false && ok !== undefined && !amend && gitOpts().pushOnCommit) setStatus('Committed. Automatic push skipped because you changed tab.');
    return ok;
  }
  state.draft = '';
  if (state.sel.type === 'wc' && $('#msg')) { fillMessage(''); $('#amend').checked = false; amendFilled = null; }
  // An amended commit would need a force push, so only new commits are pushed automatically.
  if (ok !== false && ok !== undefined && !amend && gitOpts().pushOnCommit) await quickPush();
  return ok;
}

const fetchAll = () => { if (state.repo) lastFetch.set(state.repo, Date.now()); return run('Fetch', () => git(fetchArgs())); };

const FETCH_SVG = '<svg viewBox="0 0 48 48" width="56" height="56"><circle cx="24" cy="24" r="22" fill="var(--accent)"/><path d="M24 12v20m-8-8 8 8 8-8M14 36h20" fill="none" stroke="#fff" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

// Fetch dialog: one remote or all of them. The choice of "all remotes" and the remote are remembered.
async function fetchDialog() {
  if (!state.repo || state.busy) return;
  const repo = state.repo;
  const names = (await git(['remote'])).split('\n').map((s) => s.trim()).filter(Boolean);
  if (state.repo !== repo) return;
  if (!names.length) return notice('Fetch', 'This repository has no remotes.');
  let all = true, remote = names[0];
  try { all = localStorage.getItem('fetchAll') !== '0'; const r = localStorage.getItem('fetchRemote'); if (names.includes(r)) remote = r; } catch { /* ignore */ }
  const answer = modal({
    title: 'Fetch',
    body: `<div class="fd"><div class="fd-ico">${FETCH_SVG}</div><div class="fd-main"><h3>Fetch</h3>
      <p class="hint">Fetch latest changes from remote repository</p>
      <div class="fd-row"><label for="fd-remote">Remote:</label><select id="fd-remote" ${all ? 'disabled' : ''}>${names.map((n) => `<option value="${esc(n)}" ${n === remote ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select></div>
      <label class="cl-opt fd-all"><input type="checkbox" id="fd-all" ${all ? 'checked' : ''}> Fetch all remotes</label></div></div>`,
    buttons: [{ label: 'Fetch', value: true, primary: true }, { label: 'Cancel', value: false }],
  });
  const sel = $('#fd-remote'), cb = $('#fd-all');
  sel.onchange = () => { remote = sel.value; };
  cb.onchange = () => { all = cb.checked; sel.disabled = all; };
  if (!(await answer) || state.repo !== repo) return;
  try { localStorage.setItem('fetchAll', all ? '1' : '0'); localStorage.setItem('fetchRemote', remote); } catch { /* ignore */ }
  if (all) return fetchAll();
  lastFetch.set(repo, Date.now());
  return run('Fetch ' + remote, () => git(['fetch', remote, '--prune', ...(gitOpts().fetchTags ? ['--tags'] : [])]));
}
// The Pull dialog: which remote branch is merged (or rebased) into the current branch.
async function pull() {
  if (state.busy || !state.repo) return;
  if (!state.head) return notice('Pull', 'Check out a branch first (HEAD is detached).');
  const remotes = [...new Set(state.remotes.map((r) => r.name.split('/')[0]))];
  if (!remotes.length) return notice('Pull', 'This repository has no remote branches to pull from. Fetch first.');
  const cur = state.branches.find((b) => b.current);
  const branchesOf = (r) => state.remotes.filter((x) => x.name.startsWith(r + '/')).map((x) => ({ value: x.name, label: x.name }));
  const startRemote = remotes.includes(branchRemote(cur)) ? branchRemote(cur) : remotes[0];
  const startBranch = (r) => {
    const list = branchesOf(r);
    const want = cur && cur.upstream && cur.upstream.startsWith(r + '/') ? cur.upstream : r + '/' + state.head;
    return (list.find((o) => o.value === want) || list[0] || { value: '' }).value;
  };
  const cfg = await window.api.git(state.repo, ['config', '--get', 'pull.rebase']);
  const rebaseDefault = cfg.code === 0 && /^(true|merges|interactive)$/.test(cfg.stdout.trim());
  const res = await modal({
    title: 'Pull',
    body: `<p class="hint">${esc(window.t('Pull remote branches and merge them into your local branch'))}</p>
      <div class="field"><label>${esc(window.t('Remote:'))}</label><div id="pl-remote"></div></div>
      <div class="field"><label>${esc(window.t('Branch:'))}</label><div id="pl-branch"></div></div>
      <div class="field"><label>${esc(window.t('Into:'))}</label><div class="pl-into"><span class="ss-ico">${BRANCH_SVG}</span><span data-no-i18n>${esc(state.head)}</span></div></div>
      <label class="cl-opt"><input type="checkbox" id="pl-rebase" ${rebaseDefault ? 'checked' : ''}> ${esc(window.t('Rebase instead of merge'))}</label>
      <label class="cl-opt"><input type="checkbox" id="pl-stash"> ${esc(window.t('Stash and reapply local changes'))}</label>`,
    buttons: [{ label: 'Pull', value: true, primary: true }, { label: 'Cancel', value: false }],
    onOpen: (ov) => {
      const br = ov.querySelector('#pl-branch');
      searchSelect(br, { options: branchesOf(startRemote), value: startBranch(startRemote) });
      searchSelect(ov.querySelector('#pl-remote'), {
        options: remotes.map((r) => ({ value: r, label: r })), value: startRemote, icon: REMOTE_SVG, placeholder: 'Remote',
        onChange: (r) => br.ss.setOptions(branchesOf(r), startBranch(r)),
      });
    },
    collect: (ov) => ({ pull: { remote: ov.querySelector('#pl-remote').ss.value(), ref: ov.querySelector('#pl-branch').ss.value(), rebase: ov.querySelector('#pl-rebase').checked, stash: ov.querySelector('#pl-stash').checked } }),
  });
  if (!res || !res.pull || !res.pull.ref) return;
  const o = res.pull;
  const branch = o.ref.slice(o.remote.length + 1);
  return run('Pull', () => gitAllowConflict(['pull', o.rebase ? '--rebase' : '--no-rebase', ...(o.stash ? ['--autostash'] : []), o.remote, branch]));
}
const NO_UPSTREAM = /no upstream|--set-upstream/;
const PUSH_REJECTED = /rejected|non-fast-forward|fetch first|stale info/i;

// Quick push of the current branch (used after a commit when "Push automatically on commit" is on).
async function quickPush() {
  if (state.busy) return;
  let rejected = false;
  await run('Push', async () => {
    try { await git(['push']); }
    catch (e) {
      if (NO_UPSTREAM.test(e.message) && state.head) return git(['push', '--set-upstream', 'origin', state.head]);
      if (!PUSH_REJECTED.test(e.message)) throw e;
      rejected = true;
    }
  });
  if (!rejected) return;
  setStatus('Push rejected by the remote', true);
  const ok = await confirm2('Push rejected', 'The remote branch has commits you do not have, or its history differs (for example after a rebase). Force push with --force-with-lease? It overwrites the remote branch only if nobody pushed to it since your last fetch.', true);
  if (ok) forcePush(true);
}

// A drop-down with a search box (for long branch lists). host.ss exposes value() and setOptions(options, value).
function searchSelect(host, { options, value, onChange, icon = BRANCH_SVG, placeholder = 'Branch' }) {
  let opts = options, cur = value, active = 0, shown = [];
  host.classList.add('ss');
  host.innerHTML = `<button type="button" class="ss-btn"><span class="ss-ico">${icon}</span><span class="ss-txt"></span><span class="ss-car">▾</span></button>
    <div class="ss-pop hidden"><input type="text" class="ss-q" placeholder="${esc(window.t(placeholder))}" spellcheck="false"><div class="ss-list"></div></div>`;
  const btn = host.querySelector('.ss-btn'), pop = host.querySelector('.ss-pop'), q = host.querySelector('.ss-q'), list = host.querySelector('.ss-list');
  const label = () => { const o = opts.find((x) => x.value === cur); host.querySelector('.ss-txt').textContent = o ? o.label : ''; };
  const draw = () => {
    const f = q.value.trim().toLowerCase();
    shown = opts.filter((o) => !f || o.label.toLowerCase().includes(f));
    active = Math.max(0, Math.min(active, shown.length - 1));
    list.innerHTML = shown.map((o, i) => `<div class="ss-it ${i === active ? 'on' : ''} ${o.value === cur ? 'sel' : ''}" data-i="${i}"><span class="ss-ico">${icon}</span><span>${esc(o.label)}</span></div>`).join('') || `<div class="ss-none">${esc(window.t('No matches'))}</div>`;
    const on = list.querySelector('.on');
    if (on) on.scrollIntoView({ block: 'nearest' });
  };
  const close = () => { pop.classList.add('hidden'); document.removeEventListener('mousedown', outside, true); };
  const outside = (e) => { if (!host.contains(e.target)) close(); };
  const choose = (i) => {
    const o = shown[i];
    close();
    if (!o) return;
    const changed = o.value !== cur;
    cur = o.value;
    label();
    if (changed && onChange) onChange(cur);
    btn.focus();
  };
  const open = () => {
    q.value = '';
    active = Math.max(0, opts.findIndex((o) => o.value === cur));
    pop.classList.remove('hidden');
    const r = btn.getBoundingClientRect();
    pop.style.left = r.left + 'px';
    pop.style.width = r.width + 'px';
    const room = innerHeight - r.bottom - 12;
    pop.style.top = (room > 180 ? r.bottom + 2 : Math.max(8, r.top - 2 - Math.min(300, r.top - 16))) + 'px';
    list.style.maxHeight = Math.max(120, Math.min(300, room > 180 ? room - 44 : r.top - 60)) + 'px';
    draw();
    document.addEventListener('mousedown', outside, true);
    q.focus();
  };
  btn.onclick = () => (pop.classList.contains('hidden') ? open() : close());
  q.oninput = () => { active = 0; draw(); };
  list.onmousedown = (e) => { const it = e.target.closest('.ss-it'); if (it) { e.preventDefault(); choose(+it.dataset.i); } };
  q.onkeydown = (e) => {
    if (e.key === 'ArrowDown') { active = Math.min(shown.length - 1, active + 1); draw(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { active = Math.max(0, active - 1); draw(); e.preventDefault(); }
    else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); choose(active); }
    else if (e.key === 'Escape') { e.stopPropagation(); close(); btn.focus(); }
  };
  host.ss = {
    value: () => cur,
    setOptions: (o, v) => { opts = o; cur = v; label(); },
  };
  label();
}

// The Push dialog: which local branch goes to which remote branch, with tracking, tags and force options.
async function push() {
  if (state.busy || !state.repo) return;
  if (!state.branches.length) return notice('Push', 'There is no branch to push yet.');
  const remotes = [...new Set(state.remotes.map((r) => r.name.split('/')[0]))];
  const rl = await window.api.git(state.repo, ['remote']);
  for (const r of rl.stdout.split('\n').map((x) => x.trim()).filter(Boolean)) if (!remotes.includes(r)) remotes.push(r);
  if (!remotes.length) return notice('Push', 'This repository has no remote. Add one first.');
  const optsFor = (name) => {
    const b = state.branches.find((x) => x.name === name);
    const out = [];
    for (const r of remotes) {
      const has = state.remotes.some((x) => x.name === r + '/' + name);
      if (!has) out.push({ remote: r, branch: name, label: window.t('new ({0})').replace('{0}', r + '/' + name) });
    }
    for (const x of state.remotes) {
      const i = x.name.indexOf('/');
      out.push({ remote: x.name.slice(0, i), branch: x.name.slice(i + 1), label: x.name });
    }
    const want = b && b.upstream ? b.upstream : null;
    out.sort((p, q) => (p.label === want ? -1 : q.label === want ? 1 : 0));
    return out;
  };
  const start = state.head || state.branches[0].name;
  let toList = [];
  const fill = (ov) => {
    const name = ov.querySelector('#pd-branch').ss.value();
    toList = optsFor(name);
    ov.querySelector('#pd-to').ss.setOptions(toList.map((o, i) => ({ value: String(i), label: o.label })), '0');
    const b = state.branches.find((x) => x.name === name);
    ov.querySelector('#pd-track').checked = !(b && b.upstream && toList[0] && toList[0].label === b.upstream);
  };
  const res = await modal({
    title: 'Push',
    body: `<p class="hint">${esc(window.t('Push your local changes to remote repository'))}</p>
      <div class="field"><label>${esc(window.t('Branch:'))}</label><div id="pd-branch"></div></div>
      <div class="field"><label>${esc(window.t('To:'))}</label><div id="pd-to"></div></div>
      <label class="cl-opt"><input type="checkbox" id="pd-track"> ${esc(window.t('Create tracking reference'))}</label>
      <label class="cl-opt"><input type="checkbox" id="pd-tags"> ${esc(window.t('Push all tags'))}</label>
      <label class="cl-opt"><input type="checkbox" id="pd-force"> ${esc(window.t('Force push'))}</label>`,
    buttons: [{ label: 'Push', value: true, primary: true }, { label: 'Cancel', value: false }],
    onOpen: (ov) => {
      searchSelect(ov.querySelector('#pd-branch'), { options: state.branches.map((b) => ({ value: b.name, label: b.name })), value: start, onChange: () => fill(ov) });
      searchSelect(ov.querySelector('#pd-to'), { options: [], value: '0' });
      fill(ov);
    },
    collect: (ov) => {
      return { push: { branch: ov.querySelector('#pd-branch').ss.value(), to: toList[+ov.querySelector('#pd-to').ss.value()], track: ov.querySelector('#pd-track').checked, tags: ov.querySelector('#pd-tags').checked, force: ov.querySelector('#pd-force').checked } };
    },
  });
  if (!res || !res.push || !res.push.to) return;
  const o = res.push;
  const args = ['push', ...(o.force ? ['--force-with-lease'] : []), ...(o.track ? ['--set-upstream'] : []), ...(o.tags ? ['--tags'] : []), o.to.remote, `${o.branch}:refs/heads/${o.to.branch}`];
  let rejected = false;
  const tab0 = tabs[active];
  await run(o.force ? 'Force push' : 'Push', async () => {
    try { await git(args); }
    catch (e) { if (o.force || !PUSH_REJECTED.test(e.message)) throw e; rejected = true; }
  });
  if (!rejected) return;
  setStatus('Push rejected by the remote', true);
  if (tabs[active] !== tab0) return;
  const ok = await confirm2('Push rejected', 'The remote branch has commits you do not have, or its history differs (for example after a rebase). Force push with --force-with-lease? It overwrites the remote branch only if nobody pushed to it since your last fetch.', true);
  if (ok) run('Force push', () => git(['push', '--force-with-lease', ...args.slice(1).filter((a) => a !== '--force-with-lease')]));
}

async function forcePush(confirmed = false) {
  if (state.busy) return;
  if (!state.head) return notice('Force push', 'Check out a branch first (HEAD is detached).');
  if (!confirmed && !(await confirm2('Force push', `Force push ${state.head} with --force-with-lease? The remote branch is overwritten if nobody pushed to it since your last fetch.`, true))) return;
  await run('Force push', async () => {
    try { await git(['push', '--force-with-lease']); }
    catch (e) {
      if (!NO_UPSTREAM.test(e.message)) throw e;
      await git(['push', '--force-with-lease', '--set-upstream', 'origin', state.head]);
    }
  });
}

// Create Branch dialog: where it starts, its name ('/' makes folders) and whether to check it out afterwards.
async function newBranch(from, fromLabel) {
  if (state.busy || !state.repo) return;
  let checkoutAfter = true;
  try { checkoutAfter = localStorage.getItem('branchCheckout') !== '0'; } catch { /* ignore */ }
  const at = from ? (fromLabel || from.slice(0, 7)) : (state.head || 'HEAD');
  const res = await modal({
    title: 'Create Branch',
    body: `<p class="hint">${esc(window.t("Use '/' as a path separator to create folders"))}</p>
      <div class="nb-grid">
        <label>${esc(window.t('Create branch at:'))}</label><div class="nb-at"><span class="ss-ico">${BRANCH_SVG}</span><span data-no-i18n>${esc(at)}</span></div>
        <label for="nb-name">${esc(window.t('Branch name:'))}</label><div class="nb-input"><span class="ss-ico">${BRANCH_SVG}</span><input type="text" id="nb-name" placeholder="${esc(window.t('Enter branch name'))}" spellcheck="false"></div>
        <span></span><label class="cl-opt"><input type="checkbox" id="nb-checkout" ${checkoutAfter ? 'checked' : ''}> ${esc(window.t('Check out after create'))}</label>
        <span></span><div class="nb-err hint"></div>
      </div>`,
    buttons: [{ label: 'Create and Checkout', value: true, primary: true }, { label: 'Cancel', value: false }],
    onOpen: (ov) => {
      const input = ov.querySelector('#nb-name'), cb = ov.querySelector('#nb-checkout'), err = ov.querySelector('.nb-err');
      const ok = ov.querySelector('.btns button.primary');
      const check = () => {
        const name = branchNameFrom(input.value.trim());
        let msg = '';
        if (name && state.branches.some((b) => b.name === name)) msg = window.t('A branch with this name already exists.');
        else if (name && !/^(?!\/|.*(?:\.\.|\/\/|@\{|\\|\.lock$|\/$|\.$))[^\s~^:?*\[\x00-\x1f\x7f]+$/.test(name)) msg = window.t('This is not a valid branch name.');
        err.textContent = msg;
        ok.disabled = !name || !!msg;
        ok.textContent = window.t(cb.checked ? 'Create and Checkout' : 'Create');
      };
      input.oninput = check;
      cb.onchange = check;
      input.onkeydown = (e) => { if (e.key === 'Enter' && !ok.disabled) { e.preventDefault(); ok.click(); } };
      check();
      setTimeout(() => input.focus(), 0);
    },
    collect: (ov) => ({ branch: { name: branchNameFrom(ov.querySelector('#nb-name').value.trim()), checkout: ov.querySelector('#nb-checkout').checked } }),
  });
  if (!res || !res.branch || !res.branch.name) return;
  const { name, checkout: co } = res.branch;
  try { localStorage.setItem('branchCheckout', co ? '1' : '0'); } catch { /* ignore */ }
  if (co) return run('Create branch', async () => { await git(['checkout', '-b', name, ...(from ? [from] : [])]); if (from) await afterCheckout(); });
  return run('Create branch', () => git(['branch', name, ...(from ? [from] : [])]));
}

const checkout = (ref) => run('Checkout ' + ref, async () => { await git(['checkout', ref]); await afterCheckout(); });
const checkoutRemote = (name) => run('Checkout ' + name, async () => {
  const local = name.split('/').slice(1).join('/');
  if (state.branches.some((b) => b.name === local)) await git(['checkout', local]);
  else await git(['checkout', '--track', name]);
  await afterCheckout();
});

// The remote a branch is published to: the one of its upstream, else the only / first remote, else origin.
function branchRemote(b) {
  if (b && b.upstream && b.upstream.includes('/')) return b.upstream.split('/')[0];
  const names = [...new Set(state.remotes.map((r) => r.name.split('/')[0]))];
  return names.includes('origin') ? 'origin' : names[0] || 'origin';
}

// Where a pull request for `branch` is opened on the hosting site of `web` (null for hosts that are not known).
function pullRequestUrl(web, branch) {
  const b = branch.split('/').map(encodeURIComponent).join('/');
  const host = new URL(web).hostname;
  if (/github\.com$/.test(host)) return `${web}/pull/new/${b}`;
  if (/gitlab\./.test(host)) return `${web}/-/merge_requests/new?merge_request%5Bsource_branch%5D=${encodeURIComponent(branch)}`;
  if (/dev\.azure\.com$|visualstudio\.com$/.test(host) && web.includes('/_git/')) return `${web}/pullrequestcreate?sourceRef=${encodeURIComponent(branch)}`;
  if (/bitbucket\.org$/.test(host)) return `${web}/pull-requests/new?source=${encodeURIComponent(branch)}`;
  return null;
}

async function pushBranch(b, thenPullRequest) {
  const remote = branchRemote(b);
  const tab0 = tabs[active];
  await run('Push', () => git(['push', ...(b.upstream ? [] : ['-u']), remote, b.name]));
  if (!thenPullRequest || tabs[active] !== tab0) return;
  const u = await window.api.git(state.repo, ['remote', 'get-url', remote]);
  const web = u.code === 0 ? mgrWebUrl(u.stdout.trim()) : null;
  const url = web && /^https:\/\//.test(web) ? pullRequestUrl(web, b.name) : null;
  if (url) window.open(url, '_blank');
  else notice('Pull request', window.t('Could not work out the pull request address for {0}.').replace('{0}', remote));
}

async function renameBranch(name) {
  const t = await prompt2('Rename branch', 'New name', name);
  const n = t && branchNameFrom(t);
  if (n && n !== name) run('Rename', () => git(['branch', '-m', name, n]));
}

async function changeTracking(b) {
  const v = await modal({ title: 'Change tracking reference', body: '<p class="hint">The remote branch this branch pulls from and pushes to, for example origin/main. Leave empty to stop tracking.</p>',
    fields: [{ label: 'Remote branch', value: b.upstream || '' }], buttons: [{ label: 'Cancel', value: false }, { label: 'OK', value: true, primary: true }] });
  if (!v) return;
  const ref = (v[0] || '').trim();
  run('Change tracking reference', () => git(ref ? ['branch', `--set-upstream-to=${ref}`, b.name] : ['branch', '--unset-upstream', b.name]));
}

// Fast-forward: moves a local branch that is only behind its upstream (as of the last fetch) up to it, without
// checking it out. `git fetch . remote/x:x` refuses anything that is not a fast-forward, so history is never lost.
const canFastForward = (b) => !b.current && !!b.upstream && /behind/.test(b.track || '') && !/ahead/.test(b.track || '');
function fastForward(list) {
  return run('Fast-forward', async () => {
    const failed = [];
    for (const b of list) {
      try { await git(['fetch', '.', `refs/remotes/${b.upstream}:refs/heads/${b.name}`]); }
      catch (e) { failed.push(`${b.name}: ${e.message.split('\n')[0]}`); }
    }
    if (failed.length) throw new Error(failed.join('\n'));
  });
}

const deleteBranch = async (name) => { if (await confirm2('Delete branch', `Delete branch ${name}?`, true)) run('Delete branch', () => git(['branch', '-D', name])); };
const newTagAt = async (hash) => { const n = await prompt2('New tag', 'Tag name'); if (n) run('Tag', () => git(['tag', n, hash])); };

function branchMenu(e, el) {
  e.preventDefault();
  const { kind, name } = el.dataset;
  if (kind === 'submodule') return submoduleMenu(e, name);
  if (kind === 'worktree') return worktreeMenu(e, name);
  if (kind === 'lfs') return lfsMenu(e, name);
  if (kind === 'flow') return flowMenu(e, name);
  if (kind === 'branch') {
    const cur = name === state.head;
    const b = state.branches.find((x) => x.name === name);
    const remote = branchRemote(b);
    const ffAll = state.branches.filter(canFastForward);
    ctxMenu(e.clientX, e.clientY, [
      !cur && { label: 'Checkout…', action: () => checkout(name) },
      !cur && '-',
      canFastForward(b) && { label: `Fast-forward to '${b.upstream}'`, action: () => fastForward([b]) },
      ffAll.length > 1 && { label: `Fast-forward all branches (${ffAll.length})`, action: () => fastForward(ffAll) },
      (canFastForward(b) || ffAll.length > 1) && '-',
      { label: `Push to '${remote}'…`, action: () => pushBranch(b, false) },
      { label: `Push and Create Pull Request on '${remote}'`, action: () => pushBranch(b, true) },
      cur && { label: 'Force push (with lease)', action: () => forcePush() },
      !cur && '-',
      !cur && state.head && { label: `Merge into '${state.head}'…`, action: () => run('Merge', () => gitAllowConflict(['merge', name])) },
      !cur && state.head && { label: `Rebase '${state.head}' on '${name}'…`, action: () => rebaseOnto(name) },
      !cur && state.head && { label: `Interactively Rebase '${state.head}' on '${name}'…`, action: () => interactiveRebaseOnto(name) },
      '-',
      { label: 'New Branch…', action: () => newBranch(b.hash, name) },
      { label: 'New Tag…', action: () => newTagAt(b.hash) },
      { label: 'Create worktree…', action: () => addWorktreeDialog(name) },
      '-',
      { label: 'Change Tracking Reference…', action: () => changeTracking(b) },
      { label: 'Rename…', keys: 'F2', action: () => renameBranch(name) },
      !cur && { label: 'Delete…', keys: 'Del', action: () => deleteBranch(name) },
      '-',
      { label: 'Copy Branch Name', keys: 'Ctrl+C', action: () => navigator.clipboard.writeText(name) },
    ].filter(Boolean));
  } else if (kind === 'remote') {
    ctxMenu(e.clientX, e.clientY, [
      { label: 'Checkout', action: () => checkoutRemote(name) },
      { label: `Merge into ${state.head}`, action: () => run('Merge', () => gitAllowConflict(['merge', name])) },
      { label: `Rebase ${state.head} onto ${name}`, action: () => rebaseOnto(name) },
      '-',
      { label: 'Delete on remote', action: async () => { const [rm, ...b] = name.split('/'); if (await confirm2('Delete remote branch', `Delete ${name} on the server?`, true)) run('Delete remote branch', () => git(['push', rm, '--delete', b.join('/')])); } },
    ]);
  } else if (kind === 'tag') {
    ctxMenu(e.clientX, e.clientY, [
      { label: 'Checkout', action: () => checkout(name) },
      { label: 'Push to origin', action: () => run('Push tag', () => git(['push', 'origin', name])) },
      { label: 'Delete', action: async () => { if (await confirm2('Delete tag', `Delete tag ${name}?`, true)) run('Delete tag', () => git(['tag', '-d', name])); } },
    ]);
  } else if (kind === 'stash') {
    ctxMenu(e.clientX, e.clientY, [
      { label: 'Apply', action: () => run('Apply stash', () => gitAllowConflict(['stash', 'apply', name])) },
      { label: 'Pop', action: () => run('Pop stash', () => gitAllowConflict(['stash', 'pop', name])) },
      { label: 'Drop', action: async () => { if (await confirm2('Drop stash', 'Drop this stash?', true)) run('Drop stash', () => git(['stash', 'drop', name])); } },
    ]);
  }
}

function commitMenu(e, hash) {
  e.preventDefault();
  const c = state.commits.find((x) => x.hash === hash);
  const short = hash.slice(0, 7);
  ctxMenu(e.clientX, e.clientY, [
    { label: 'Checkout (detached)', action: () => checkout(hash) },
    { label: 'Create branch here…', action: () => newBranch(hash) },
    { label: 'Create tag here…', action: async () => { const n = await prompt2('New tag', 'Tag name'); if (n) run('Tag', () => git(['tag', n, hash])); } },
    '-',
    { label: 'Cherry-pick', action: () => run('Cherry-pick', () => gitAllowConflict(['cherry-pick', ...(c.parents.length > 1 ? ['-m', '1'] : []), hash])) },
    { label: 'Revert', action: () => run('Revert', () => gitAllowConflict(['revert', '--no-edit', ...(c.parents.length > 1 ? ['-m', '1'] : []), hash])) },
    '-',
    ...['soft', 'mixed', 'hard'].map((m) => ({
      label: `Reset ${state.head || 'HEAD'} here (${m})`,
      action: async () => { if (m !== 'hard' || (await confirm2('Hard reset', `Hard reset to ${short}? Uncommitted changes will be lost.`, true))) run('Reset', () => git(['reset', '--' + m, hash])); },
    })),
    '-',
    { label: `Rebase ${state.head || 'HEAD'} onto this commit`, action: () => rebaseOnto(hash, short) },
    { label: 'Interactive rebase onto here…', action: () => interactiveRebase(c, false) },
    { label: 'Interactive rebase from here…', action: () => interactiveRebase(c, true) },
    '-',
    { label: 'Copy SHA', action: () => navigator.clipboard.writeText(hash) },
  ]);
}

/* ---------- clone ---------- */

function repoNameFromUrl(url) {
  return url.trim().replace(/[\\/]+$/, '').replace(/\.git$/, '').split(/[\\/:]/).pop() || '';
}

function cloneDialog() {
  return new Promise((resolve) => {
    const ov = $('#overlay');
    ov.innerHTML = `<div class="modal"><h3>Clone repository</h3>
      <div class="field"><label>Repository URL</label><input type="text" id="cl-url" placeholder="https://github.com/user/repo.git"></div>
      <div class="field"><label>Parent folder</label><div class="row"><input type="text" id="cl-dir"><button id="cl-browse">Browse…</button></div></div>
      <div class="field"><label>Folder name</label><input type="text" id="cl-name"></div>
      <label class="cl-opt"><input type="checkbox" id="cl-sub" checked> Also clone submodules</label>
      <div class="btns"><button id="cl-cancel">Cancel</button><button class="primary" id="cl-ok">Clone</button></div></div>`;
    ov.classList.remove('hidden');
    const url = $('#cl-url'), dir = $('#cl-dir'), name = $('#cl-name');
    dir.value = localStorage.getItem('cloneDir') || gitOpts().sourceDir || '';
    let nameEdited = false;
    const close = (v) => { ov.classList.add('hidden'); ov.innerHTML = ''; ov.onkeydown = null; resolve(v); };
    url.oninput = () => { if (!nameEdited) name.value = repoNameFromUrl(url.value); };
    name.oninput = () => { nameEdited = true; };
    $('#cl-browse').onclick = async () => { const d = await window.api.pickFolder(dir.value || gitOpts().sourceDir); if (d) dir.value = d; };
    $('#cl-cancel').onclick = () => close(null);
    const submit = () => {
      if (!url.value.trim() || !dir.value.trim() || !name.value.trim()) return;
      close({ url: url.value.trim(), dir: dir.value.trim(), name: name.value.trim(), submodules: $('#cl-sub').checked });
    };
    $('#cl-ok').onclick = submit;
    ov.onkeydown = (e) => { if (e.key === 'Escape') close(null); if (e.key === 'Enter') submit(); };
    url.focus();
  });
}

async function cloneRepo() {
  const c = await cloneDialog();
  if (!c) return;
  localStorage.setItem('cloneDir', c.dir);
  const target = c.dir.replace(/[\\/]+$/, '') + '/' + c.name;
  const ok = await run('Clone ' + c.name, async () => {
    const ov = $('#overlay');
    ov.innerHTML = '<div class="modal"><h3>Cloning…</h3><p>' + esc(c.url) + '</p></div>';
    ov.classList.remove('hidden');
    try {
      const r = await window.api.git(c.dir, ['clone', ...(c.submodules ? ['--recurse-submodules'] : []), '--', c.url, c.name]);
      if (r.code !== 0) throw new Error((r.stderr || r.stdout || 'git clone failed').trim());
      return true;
    } finally {
      ov.classList.add('hidden');
      ov.innerHTML = '';
    }
  });
  if (ok) await openRepo(target);
}

/* ---------- recents ---------- */

function recents() {
  try { return JSON.parse(localStorage.getItem('recent') || '[]'); } catch { return []; }
}
function saveRecent(p) {
  localStorage.setItem('recent', JSON.stringify([p, ...recents().filter((x) => x !== p)].slice(0, 8)));
}
function renderRecent() {
  $('#recent').innerHTML = recents().map((p) => `<div class="item" data-path="${esc(p)}"><span>${esc(p.split(/[\\/]/).pop())}</span><small>${esc(p)}</small></div>`).join('');
}

/* ---------- events ---------- */

$('#btn-open').onclick = pickAndOpen;
$('#tb-open').onclick = pickAndOpen;
$('#btn-clone').onclick = cloneRepo;
$('#tb-clone').onclick = cloneRepo;
$('#recent').onclick = (e) => { const it = e.target.closest('.item'); if (it) openRepo(it.dataset.path); };
$('#tb-fetch').onclick = () => fetchDialog();
$('#tb-pull').onclick = pull;
$('#tb-push').onclick = push;
$('#tb-push').oncontextmenu = (e) => {
  e.preventDefault();
  ctxMenu(e.clientX, e.clientY, [{ label: 'Push', action: push }, { label: 'Force push (with lease)', action: () => forcePush() }]);
};
$('#tb-branch').onclick = () => newBranch();
$('#tb-stash').onclick = () => stashDialog();
$('#tb-reflog').onclick = () => showReflog();

$('#sidebar').onclick = (e) => {
  const sh = e.target.closest('.sb-sect');
  if (sh && !e.target.closest('.sb-tool')) return toggleSbSection(sh.dataset.sect);
  if (e.target.closest('[data-act=add-submodule]')) return addSubmodule();
  if (e.target.closest('[data-act=add-worktree]')) return addWorktreeDialog();
  if (e.target.closest('[data-act=flow-init]')) return flowInit();
  if (e.target.closest('[data-act=flow-start]')) return flowStartMenu(e);
  if (e.target.closest('[data-act=lfs-track]')) return lfsTrack();
  if (e.target.closest('[data-act=lfs-files]')) return lfsFilesDialog();
  if (e.target.closest('[data-act=lfs-pull]')) return lfsPull();
  if (e.target.closest('[data-act=prune-worktrees]')) return pruneWorktrees();
  if (e.target.closest('[data-act=update-submodules]')) return updateAllSubmodules();
  { const f = e.target.closest('[data-act=sb-folder]'); if (f) return toggleSbFolder(f.dataset.key); }
  if (e.target.closest('[data-act=wc]')) { selectWc(); return; }
  if (e.target.closest('[data-act=log]')) { selectLog(); return; }
  const it = e.target.closest('.sb-item[data-kind]');
  if (!it) return;
  if (e.detail === 2 && !(e.ctrlKey || e.metaKey || e.shiftKey)) return sidebarActivate(it);
  if (sbPickable(it) && (e.ctrlKey || e.metaKey || e.shiftKey)) return pickSb(it, e);
  if (sbPickable(it)) pickSb(it, {}); else { sbPicked.clear(); applySbPicked(); }
  if (it.dataset.kind === 'stash') return selectStash(it.dataset.name);
  const target = { branch: state.branches, flow: state.branches, remote: state.remotes, tag: state.tags }[it.dataset.kind];
  const hit = target && target.find((x) => x.name === it.dataset.name);
  if (hit) selectCommit(hit.hash, true);
};
// A click selects (and redraws the lists), so a double-click is recognised by the click count, not by a 'dblclick' event.
function sidebarActivate(it) {
  if (it.dataset.kind === 'worktree') {
    const w = state.worktrees.find((x) => x.path === it.dataset.name);
    return w && !w.current && !w.prunable ? openRepo(w.path) : undefined;
  }
  if (it.dataset.kind === 'submodule') {
    const s = state.submodules.find((x) => x.path === it.dataset.name);
    return s && s.flag !== '-' ? openRepo(state.repo + '/' + s.path) : undefined;
  }
  if ((it.dataset.kind === 'branch' || it.dataset.kind === 'flow') && it.dataset.name !== state.head) checkout(it.dataset.name);
  if (it.dataset.kind === 'remote') checkoutRemote(it.dataset.name);
  if (it.dataset.kind === 'tag') checkout(it.dataset.name);
}
$('#sidebar').oncontextmenu = (e) => {
  const it = e.target.closest('.sb-item[data-kind]');
  if (!it) return;
  if (sbPickable(it) && sbPicked.has(sbKey(it)) && sbPicked.size > 1) { e.preventDefault(); return pickedMenu(e); }
  if (sbPickable(it)) pickSb(it, {});
  branchMenu(e, it);
};
$('#sidebar').ondragstart = (e) => {
  const it = e.target.closest('.sb-item[data-kind]');
  if (!it || !DRAGGABLE.includes(it.dataset.kind)) return e.preventDefault();
  sbDrag = { kind: it.dataset.kind, name: it.dataset.name };
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', it.dataset.name);
};
$('#sidebar').ondragover = (e) => {
  const t = sbDropTarget(e);
  clearSbDrop(t);
  if (!t) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  t.classList.add('drop');
};
$('#sidebar').ondragleave = (e) => { if (!e.relatedTarget || !$('#sidebar').contains(e.relatedTarget)) clearSbDrop(); };
$('#sidebar').ondragend = () => { sbDrag = null; clearSbDrop(); };
$('#sidebar').ondrop = (e) => {
  const t = sbDropTarget(e), src = sbDrag;
  sbDrag = null;
  clearSbDrop();
  if (!t) return;
  e.preventDefault();
  sbDropMenu(e, src, t);
};

function selectWc() {
  state.sel = { type: 'wc' };
  state.file = null;
  renderSidebar(); renderList(); renderDetail();
}
function selectCommit(hash, scroll) {
  state.draft = readDraft();
  state.sel = { type: 'commit', hash };
  state.lastCommit = hash;
  state.file = null;
  renderSidebar(); renderList(); renderDetail();
  if (scroll) scrollToCommit(hash);
}

$('#commit-list').onclick = (e) => {
  const row = e.target.closest('.crow');
  if (!row) return;
  if (row.dataset.wc) selectWc(); else selectCommit(row.dataset.hash);
  if (e.detail === 2) commitActivate(row);
};
// Double-click on a commit checks out its branch: a local branch pointing at it, else the remote one (as a new
// tracking branch), else the commit itself with a detached HEAD.
async function commitActivate(row) {
  if (!row || row.dataset.wc || !row.dataset.hash || state.busy) return;
  const c = state.commits.find((x) => x.hash === row.dataset.hash);
  if (!c) return;
  const locals = c.refs.filter((r) => r.type === 'local' || (r.type === 'head' && r.name !== 'HEAD'));
  const remotes = c.refs.filter((r) => r.type === 'remote');
  if (locals.some((r) => r.name === state.head)) return setStatus(window.t('Already on {0}').replace('{0}', state.head));
  if (locals.length) return checkout(locals[0].name);
  if (remotes.length) return checkoutRemote(remotes[0].name);
  if (c.hash === state.headHash) return setStatus(window.t('Already on {0}').replace('{0}', c.hash.slice(0, 7)));
  if (await confirm2('Checkout (detached)', `Check out ${c.hash.slice(0, 7)} with a detached HEAD?`)) checkout(c.hash);
}
$('#commit-list').oncontextmenu = (e) => {
  const row = e.target.closest('.crow[data-hash]');
  if (row) commitMenu(e, row.dataset.hash);
};

$('#detail-left').onclick = async (e) => {
  const goto = e.target.closest('[data-goto]');
  if (goto) { e.preventDefault(); return selectCommit(goto.dataset.goto, true); }
  if (e.target.closest('[data-act=toggle-files]')) return toggleFileView();
  const ta = e.target.closest('[data-act=tree-all]');
  if (ta) return setAllDirs(ta.dataset.area, ta.dataset.open === '1');
  const dr = e.target.closest('.drow');
  if (dr) {
    const dact = e.target.closest('[data-act]');
    const pre = dr.dataset.dir + '/';
    if (dact && dact.dataset.act === 'stage-dir') return stage(state.status.filter((f) => f.unstaged && f.path.startsWith(pre)).map((f) => f.path));
    if (dact && dact.dataset.act === 'unstage-dir') return unstage(state.status.filter((f) => f.staged && f.path.startsWith(pre)).map((f) => f.path));
    toggleDir(dr.dataset.area, dr.dataset.dir);
    return renderDetail();
  }
  const act = e.target.closest('[data-act]');
  const row = e.target.closest('.frow');
  if (act && !row) {
    if (act.dataset.act === 'op-continue') return opAction('continue');
    if (act.dataset.act === 'op-abort') return opAction('abort');
    if (act.dataset.act === 'op-skip') return opAction('skip');
    if (act.dataset.act === 'op-tool') return openMergeTool();
    if (act.dataset.act === 'stage-all') return stage(state.status.filter((f) => f.unstaged).map((f) => f.path));
    if (act.dataset.act === 'unstage-all') return unstage(state.status.filter((f) => f.staged).map((f) => f.path));
    if (act.dataset.act === 'stage-sel') { const p = pickedPaths('unstaged'); return p.length && stage(p); }
    if (act.dataset.act === 'unstage-sel') { const p = pickedPaths('staged'); return p.length && unstage(p); }
  }
  if (!row) return;
  const path = row.dataset.path;
  if (act) {
    if (act.dataset.act === 'stage') return stage([path]);
    if (act.dataset.act === 'unstage') return unstage([path]);
    if (act.dataset.act === 'discard') return discard(path);
  }
  if (state.sel.type === 'commit' && state.dtab === 'commit') {
    state.dtab = 'changes';
    state.file = { path, area: row.dataset.area };
    return renderDetail();
  }
  const wcList = state.sel.type === 'wc' && (row.dataset.area === 'unstaged' || row.dataset.area === 'staged');
  if (wcList && wcPickClick(e, row)) return;
  state.file = { path, area: row.dataset.area };
  if (wcList) document.querySelectorAll('#detail-left .frow[data-area="conflict"]').forEach((r) => r.classList.remove('sel'));
  else document.querySelectorAll('#detail-left .frow').forEach((r) => r.classList.toggle('sel', r === row));
  showFileDiff();
};

$('#detail-right').onclick = async (e) => {
  if (state.file && state.file.area === 'conflict') return conflictClick(e);
  const v = e.target.closest('[data-view]');
  if (v) {
    diffView = v.dataset.view;
    try { localStorage.setItem('diffView', diffView); } catch { /* ignore */ }
    return state.file && showFileDiff();
  }
  const b = e.target.closest('[data-hunk]');
  if (!b || !state.hunks) return;
  const hi = +b.dataset.hunk;
  applyPatch(b.dataset.op, state.hunks.header + state.hunks.hunks[hi], 'hunk');
};

async function applyPatch(op, patch, what) {
  hideSelBar();
  hideHot();
  if (op === 'discard' && !(await confirm2('Discard ' + what, `Discard the selected ${what} from the working copy? This cannot be undone.`, true))) return;
  const flags = { stage: ['--cached'], unstage: ['--cached', '-R'], discard: ['-R'] }[op];
  run(op[0].toUpperCase() + op.slice(1) + ' ' + what, () => git(['apply', ...flags, '--recount', '--whitespace=nowarn', '-'], patch));
}

/* Selecting text over changed lines shows a floating Stage / Discard (or Unstage) bar. */
let selBar = null;
let selPicked = null;
function hideSelBar() { if (selBar) selBar.style.display = 'none'; selPicked = null; }

// Changed lines (hunk -> Set of line indexes) that the current text selection overlaps.
function selectedLines() {
  const sel = window.getSelection();
  if (!state.hunks || !sel || sel.isCollapsed || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  const root = $('#detail-right');
  if (!root.contains(range.commonAncestorContainer)) return null;
  const picked = new Map();
  for (const el of root.querySelectorAll('[data-l]')) {
    const cd = el.querySelector('.cd');
    if (!cd) continue;
    const r = document.createRange();
    r.selectNodeContents(cd);
    // Strict overlap, so a selection ending exactly where a line starts does not pick that line.
    if (range.compareBoundaryPoints(Range.END_TO_START, r) < 0 && range.compareBoundaryPoints(Range.START_TO_END, r) > 0) {
      const h = +el.dataset.h;
      if (!picked.has(h)) picked.set(h, new Set());
      picked.get(h).add(+el.dataset.l);
    }
  }
  return picked.size ? picked : null;
}

function updateSelBar() {
  const picked = selectedLines();
  if (!picked) return hideSelBar();
  hideHot();
  if (!selBar) {
    selBar = document.createElement('div');
    selBar.className = 'selbar';
    selBar.onmousedown = (e) => e.preventDefault(); // keep the text selection while clicking
    selBar.onclick = (e) => {
      const b = e.target.closest('button');
      if (!b || !selPicked) return;
      const op = b.dataset.op;
      const patch = state.hunks.header + [...selPicked].sort((a, c) => a[0] - c[0]).map(([h, set]) => partialHunk(state.hunks.lines[h], set, op === 'stage')).join('');
      window.getSelection().removeAllRanges();
      applyPatch(op, patch, 'lines');
    };
    document.body.appendChild(selBar);
  }
  selPicked = picked;
  const ops = state.hunks.mode === 'staged' ? [['unstage', 'Unstage']] : [['stage', 'Stage'], ['discard', 'Discard']];
  selBar.innerHTML = ops.map(([op, label]) => `<button data-op="${op}">${window.t(label)}</button>`).join('');
  selBar.style.display = 'flex';
  const rects = window.getSelection().getRangeAt(0).getClientRects();
  const last = rects[rects.length - 1];
  const w = selBar.offsetWidth, h = selBar.offsetHeight;
  selBar.style.left = Math.max(4, Math.min(window.innerWidth - w - 4, last.right + 8)) + 'px';
  selBar.style.top = Math.max(4, Math.min(window.innerHeight - h - 4, last.top - 2)) + 'px';
}

/* Hovering a hunk outlines it and shows Stage / Discard (unstaged) or Unstage (staged) beside it. */
let hotBar = null;
let hotHi = null;
const hotEls = (hi) => [...$('#detail-right').querySelectorAll(`[data-hb="${hi}"]`)];

function hideHot() {
  for (const e of document.querySelectorAll('#detail-right .hot')) e.classList.remove('hot');
  if (hotBar) hotBar.style.display = 'none';
  hotHi = null;
}

function placeHot() {
  const els = hotEls(hotHi);
  if (!els.length) return hideHot();
  const a = els[0].getBoundingClientRect(), z = els[els.length - 1].getBoundingClientRect();
  const c = $('#detail-right').getBoundingClientRect();
  const top = Math.max(a.top, c.top + 30), bottom = Math.min(z.bottom, c.bottom);
  if (bottom <= top) { hotBar.style.display = 'none'; return; }
  hotBar.style.display = 'flex';
  const w = hotBar.offsetWidth, h = hotBar.offsetHeight;
  hotBar.style.left = Math.max(c.left, Math.min(a.right, c.right) - w - 16) + 'px';
  hotBar.style.top = Math.max(top, (top + bottom) / 2 - h / 2) + 'px';
}

function showHot(hi) {
  if (hotHi === hi) return;
  hideHot();
  if (!state.hunks || !state.hunks.mode) return;
  hotHi = hi;
  for (const e of hotEls(hi)) e.classList.add('hot');
  if (!hotBar) {
    hotBar = document.createElement('div');
    hotBar.className = 'selbar';
    hotBar.onmousedown = (e) => e.preventDefault();
    hotBar.onclick = (e) => {
      const b = e.target.closest('button');
      if (!b || hotHi === null || !state.hunks) return;
      applyPatch(b.dataset.op, state.hunks.header + state.hunks.hunks[hotHi], 'hunk');
    };
    document.body.appendChild(hotBar);
  }
  const ops = state.hunks.mode === 'staged' ? [['unstage', 'Unstage']] : [['stage', 'Stage'], ['discard', 'Discard']];
  hotBar.innerHTML = ops.map(([op, label]) => `<button data-op="${op}">${window.t(label)}</button>`).join('');
  placeHot();
}

document.addEventListener('mouseover', (e) => {
  if (hotBar && hotBar.contains(e.target)) return;
  const el = e.target.closest && e.target.closest('#detail-right [data-hb]');
  if (el && !(selBar && selBar.style.display === 'flex')) showHot(+el.dataset.hb);
  else if (hotHi !== null) hideHot();
});
$('#detail-right').addEventListener('scroll', () => { if (hotHi !== null) placeHot(); }, true);

$('#detail-right').addEventListener('mouseup', () => setTimeout(updateSelBar, 0));
$('#detail-right').addEventListener('keyup', (e) => { if (e.shiftKey || e.key === 'a') updateSelBar(); });
document.addEventListener('mousedown', (e) => { if (selBar && !selBar.contains(e.target)) hideSelBar(); });
$('#detail-right').addEventListener('scroll', hideSelBar, true);

// Rebuilds a hunk so only the picked +/- lines are kept as changes. Forward patches (stage)
// turn unpicked '-' into context and drop unpicked '+'; reverse patches (unstage/discard) do the opposite.
function partialHunk(h, picked, forward) {
  const out = [h[0]];
  let lastKept = false;
  for (let k = 1; k < h.length; k++) {
    const l = h[k];
    const c = l[0];
    if (c === '\\') { if (lastKept) out.push(l); continue; }
    if (c === ' ' || picked.has(k)) { out.push(l); lastKept = true; continue; }
    const unpickedAdd = c === '+', unpickedDel = c === '-';
    if (forward ? unpickedDel : unpickedAdd) { out.push(' ' + l.slice(1)); lastKept = true; }
    else if (unpickedAdd || unpickedDel) lastKept = false;
    else { out.push(l); lastKept = true; }
  }
  return out.join('\n') + '\n';
}

$('#tabs').onclick = (e) => {
  if (e.target.closest('#tab-add')) return openMgrTab();
  const x = e.target.closest('[data-close]');
  if (x) return closeTab(+x.dataset.close);
  const t = e.target.closest('.tab');
  if (t && +t.dataset.i !== active) activate(+t.dataset.i);
};
$('#tabs').onauxclick = (e) => {
  const t = e.target.closest('.tab');
  if (e.button === 1 && t) closeTab(+t.dataset.i);
};

window.addEventListener('focus', () => state.repo && !state.busy && refresh());

renderRecent();
(async () => {
  let saved = { repos: [], active: -1 };
  try { saved = JSON.parse(localStorage.getItem('tabs')) || saved; } catch { /* ignore */ }
  saved.repos.forEach((repo) => tabs.push(repo === '@mgr' ? { mgr: true, repo: null, snap: null } : { repo, snap: null }));
  const initial = await window.api.initialRepo();
  // Later scripts (submodules, worktrees, …) define functions used while loading a repository.
  if (document.readyState !== 'complete') await new Promise((r) => window.addEventListener('load', r, { once: true }));
  if (initial) await openRepo(initial);
  else if (tabs.length) await activate(Math.min(Math.max(saved.active, 0), tabs.length - 1));
})();
