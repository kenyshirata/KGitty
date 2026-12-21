'use strict';
// Right-click menu of a file in the file lists (changes of a commit, file tree, local changes, conflicts):
// open it, open it with another program, diff it in VS Code, reveal it, reset it to a commit, blame, history,
// save it under another name and copy its path.
let vsCodeFound = null;
const hasVsCode = () => (vsCodeFound = vsCodeFound || window.api.openWithOptions(state.repo).then((o) => !!o.vscode).catch(() => false));
const isWin = () => window.api.platform === 'win32';
const fileManagerLabel = () => (window.api.platform === 'darwin' ? 'Show in Finder' : isWin() ? 'Show in File Explorer' : 'Show in File Manager');
// The last two programs chosen in Open With, newest first.
const recentOpenWith = () => { try { const v = JSON.parse(localStorage.getItem('openWithRecent')); return Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, 2) : []; } catch { return []; } };
const rememberOpenWith = (name) => { try { localStorage.setItem('openWithRecent', JSON.stringify([name, ...recentOpenWith().filter((x) => x !== name)].slice(0, 2))); } catch { /* ignore */ } };
const fileOpResult = (err) => { if (err) setStatus(err, true); };

// The two sides of the diff for a row, or null when the area has no meaningful diff.
function diffSides(area, path, hash) {
  if ((area === 'commit' || area === 'tree') && hash) return [{ rev: hash + '^', path }, { rev: hash, path }];
  if (area === 'staged') return [{ rev: 'HEAD', path }, { rev: ':0', path }];
  if (area === 'unstaged') return [{ rev: ':0', path }, { work: true, path }];
  if (area === 'conflict') return [{ rev: ':2', path }, { rev: ':3', path }];
  return null;
}
// Makes the file tree of the selected commit show a file: its folders are opened and the file is selected.
function showInFileTree(path) {
  const parts = path.split('/');
  for (let i = 1; i < parts.length; i++) state.treeOpen['tree:' + parts.slice(0, i).join('/')] = true;
  state.dtab = 'tree';
  state.file = { path, area: 'tree' };
  renderDetail();
}
async function resetFileTo(hash, path, before) {
  const rev = before ? hash + '^' : hash;
  const what = before ? `its state before commit ${hash.slice(0, 7)}` : `its state at commit ${hash.slice(0, 7)}`;
  if (!(await confirm2('Reset file', `Replace ${path} in the working copy with ${what}? Changes you have made to this file are overwritten (Undo brings them back).`, true))) return;
  run('Reset file', () => git(['restore', `--source=${rev}`, '--worktree', '--', path]));
}
$('#detail-left').addEventListener('contextmenu', async (e) => {
  const row = e.target.closest('.frow');
  if (!row) return;
  e.preventDefault();
  const { path, area } = row.dataset;
  const { clientX: x, clientY: y } = e;
  const hash = state.sel.type === 'commit' ? state.sel.hash : null;
  const inCommit = (area === 'commit' || area === 'tree') && !!hash;
  const [vscode, exists, apps] = await Promise.all([hasVsCode(), window.api.fileExists(state.repo, path), window.api.openWithApps().catch(() => [])]);
  const sides = diffSides(area, path, hash);
  const side = inCommit ? { rev: hash, path } : { work: true, path };
  // The two programs used most recently with Open With come first, then the others found on the machine.
  const recentApps = recentOpenWith().filter((n) => apps.includes(n));
  const others = apps.filter((n) => !recentApps.includes(n));
  const appItem = (name) => ({ label: name, action: () => { rememberOpenWith(name); return window.api.openFileWithApp(state.repo, path, name).then(fileOpResult); } });
  const full = state.repo.replace(/[\\/]+$/, '') + '/' + path;
  // Stage / Unstage / Discard act on every picked file when the clicked one is among them, else on the clicked one.
  const picked = (a) => { const p = pickedPaths(a); return p.includes(path) ? p : [path]; };
  ctxMenu(x, y, [
    area === 'unstaged' && { label: 'Stage', action: () => stage(picked('unstaged')) },
    area === 'staged' && { label: 'Unstage', action: () => unstage(picked('staged')) },
    area === 'unstaged' && { label: 'Discard changes…', action: () => discardPaths(picked('unstaged')) },
    (area === 'unstaged' || area === 'staged') && '-',
    { label: 'Open', disabled: !exists, action: () => window.api.openFile(state.repo, path).then(fileOpResult) },
    { label: 'Open With', disabled: !exists, sub: [
      ...recentApps.map(appItem),
      ...(recentApps.length && others.length ? ['-'] : []),
      ...others.map(appItem),
      ...(apps.length ? ['-'] : []),
      { label: 'Choose App…', action: () => window.api.openFileWith(state.repo, path).then(fileOpResult) },
    ] },
    vscode && sides && { label: 'Diff in VS Code', action: () => window.api.diffInVsCode(state.repo, sides[0], sides[1]).then(fileOpResult) },
    { label: fileManagerLabel(), disabled: !exists, action: () => window.api.reveal(full) },
    inCommit && { label: 'Reset File To', sub: [
      { label: 'State At Commit…', action: () => resetFileTo(hash, path, false) },
      { label: 'State Before Commit…', action: () => resetFileTo(hash, path, true) },
    ] },
    '-',
    { label: 'Blame/Timeline…', action: () => showBlame(path, inCommit ? hash : null) },
    { label: 'History…', action: () => showFileHistory(path) },
    inCommit && area !== 'tree' && { label: 'Show in File Tree', action: () => showInFileTree(path) },
    '-',
    { label: 'Save as…', disabled: !inCommit && !exists, action: () => window.api.saveFileAs(state.repo, side).then(fileOpResult) },
    '-',
    { label: 'Copy Path', action: () => navigator.clipboard.writeText(isWin() ? path.replace(/\//g, '\\') : path) },
    { label: 'Copy Full Path', action: () => navigator.clipboard.writeText(isWin() ? full.replace(/\//g, '\\') : full) },
  ].filter(Boolean));
});