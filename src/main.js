const { app, BrowserWindow, ipcMain, dialog, shell, Menu, nativeTheme } = require('electron');
const { execFile, spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const crypto = require('crypto');

const DEV_ICON = path.join(__dirname, '..', 'build', 'icon.png');

function createWindow() {
  const win = (mainWin = new BrowserWindow({
    width: 1400,
    height: 880,
    minWidth: 900,
    minHeight: 560,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1e1f22' : '#ffffff',
    title: 'KGitty',
    // Packaged builds take the icon embedded in the .exe; running from source uses the one in build/.
    ...(fs.existsSync(DEV_ICON) ? { icon: DEV_ICON } : {}),
    autoHideMenuBar: true,
    // Windows: the menus and the title live in the page's own top bar and the system draws only the window buttons
    // over it. macOS: the menus are in the system menu bar; the traffic lights sit at the left of the top bar.
    titleBarStyle: 'hidden',
    ...(process.platform === 'darwin'
      ? { trafficLightPosition: { x: 14, y: 9 } }
      : { titleBarOverlay: { color: nativeTheme.shouldUseDarkColors ? '#1e1f22' : '#ffffff', symbolColor: nativeTheme.shouldUseDarkColors ? '#dddddd' : '#222222', height: 31 } }),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  }));
  // Keyboard shortcuts live in the renderer; the default menu would claim Ctrl+R / Ctrl+W for itself.
  if (process.platform === 'darwin') setNativeMenu([]); else Menu.setApplicationMenu(null);
  win.webContents.on('before-input-event', (_e, input) => {
    const devtools = input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i');
    if (input.type === 'keyDown' && devtools) win.webContents.toggleDevTools();
  });
  // Links open in the default browser, and only web addresses: never file:, custom protocols or anything else.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  // The window only ever shows index.html; any navigation away from it (a stray link, a redirect) is refused.
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.on('will-redirect', (e) => e.preventDefault());
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

/* ---------- credential prompts ----------
   Git and ssh ask for passwords through an "askpass" helper. The helper is a tiny script that runs this
   executable as plain node, connects to a loopback server in this process and prints the answer the
   user typed into the app's own dialog. A credential helper (e.g. Git Credential Manager) then stores it. */

let askpass = null; // { port, token, sh }
let mainWin = null;
const pendingAsks = new Map();
let askSeq = 0;
const authOpts = { gcmWindow: false };

function startAskpass() {
  // Git runs GIT_ASKPASS without a shell, so the path must not contain spaces.
  let dir = path.join(app.getPath('userData'), 'askpass');
  if (/[ \t]/.test(dir)) dir = path.join(process.env.ProgramData || os.tmpdir(), 'KGitty-askpass');
  fs.mkdirSync(dir, { recursive: true });
  const fwd = (p) => p.replace(/\\/g, '/');
  const js = path.join(dir, 'askpass.js');
  const sh = path.join(dir, 'askpass.sh');
  fs.writeFileSync(js, `const http = require('http');
const body = JSON.stringify({ prompt: process.argv[2] || '' });
const req = http.request({ host: '127.0.0.1', port: +process.env.KGITTY_ASKPASS_PORT, path: '/ask', method: 'POST',
  headers: { 'x-token': process.env.KGITTY_ASKPASS_TOKEN, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
  let d = '';
  res.on('data', (c) => (d += c));
  res.on('end', () => { if (res.statusCode !== 200) process.exit(1); process.stdout.write(JSON.parse(d).answer + '\\n'); });
});
req.on('error', () => process.exit(1));
req.end(body);
`);
  fs.writeFileSync(sh, `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "${fwd(process.execPath)}" "${fwd(js)}" "$@"\n`, { mode: 0o755 });
  const token = crypto.randomBytes(24).toString('hex');
  const server = http.createServer((req, res) => {
    if (req.headers['x-token'] !== token || req.method !== 'POST') { res.statusCode = 403; return res.end(); }
    let d = '';
    req.on('data', (c) => (d += c));
    req.on('end', () => {
      let prompt = '';
      try { prompt = String(JSON.parse(d).prompt); } catch { /* ignore */ }
      if (!mainWin || mainWin.isDestroyed()) { res.statusCode = 410; return res.end(); }
      const id = ++askSeq;
      pendingAsks.set(id, (answer) => {
        if (answer == null) { res.statusCode = 401; return res.end(); }
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ answer }));
      });
      req.socket.on('close', () => { if (pendingAsks.delete(id) && mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('askpass-cancel', id); });
      mainWin.show();
      mainWin.webContents.send('askpass', { id, prompt });
    });
  });
  server.listen(0, '127.0.0.1', () => { askpass = { port: server.address().port, token, sh: fwd(sh) }; });
}

ipcMain.handle('askpass-answer', (_e, id, answer) => {
  const done = pendingAsks.get(id);
  if (done) { pendingAsks.delete(id); done(answer == null ? null : String(answer)); }
});
ipcMain.handle('set-auth-opts', (_e, o) => { authOpts.gcmWindow = !!(o && o.gcmWindow); });

function authEnv() {
  if (!askpass) return { GIT_TERMINAL_PROMPT: '0' };
  return {
    GIT_ASKPASS: askpass.sh,
    SSH_ASKPASS: askpass.sh,
    SSH_ASKPASS_REQUIRE: 'force',
    KGITTY_ASKPASS_PORT: String(askpass.port),
    KGITTY_ASKPASS_TOKEN: askpass.token,
    GIT_TERMINAL_PROMPT: '0',
    // GCM would open its own sign-in window; by default the app's dialog is used so prompts look the same everywhere.
    ...(authOpts.gcmWindow ? {} : { GCM_INTERACTIVE: 'never' }),
  };
}

// Runs git and always resolves with { code, stdout, stderr }.
function runGit(cwd, args, input, extraEnv, onData) {
  return new Promise((resolve) => {
    const child = execFile(
      'git',
      args,
      {
        cwd,
        maxBuffer: 256 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, ...authEnv(), LC_ALL: 'C.UTF-8', ...extraEnv },
      },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === 'number' ? err.code : -1) : 0;
        resolve({ code, stdout, stderr: err && code === -1 ? String(err.message) : stderr });
      }
    );
    if (input != null) child.stdin.end(input);
    if (onData) {
      child.stdout.on('data', (d) => onData(d.toString()));
      child.stderr.on('data', (d) => onData(d.toString()));
    }
  });
}

// With `live`, the output of the command is also sent to the window while it runs (Preferences › Show Git output
// in real time). Network commands get --progress so git reports progress even though its output is not a terminal.
ipcMain.handle('git', (e, cwd, args, input, live) => {
  if (typeof live !== 'number') return runGit(cwd, args, input);
  const a = ['push', 'fetch', 'pull', 'clone'].includes(args[0]) ? [args[0], '--progress', ...args.slice(1)] : args;
  return runGit(cwd, a, input, undefined, (t) => { if (!e.sender.isDestroyed()) e.sender.send('git-out', { id: live, text: t }); });
});

// Background git (automatic fetch, status of other tabs): never asks for credentials, it just fails instead.
ipcMain.handle('git-quiet', (_e, cwd, args) => runGit(cwd, args, null, {
  GIT_ASKPASS: '', SSH_ASKPASS: '', SSH_ASKPASS_REQUIRE: 'never', GCM_INTERACTIVE: 'never', GIT_TERMINAL_PROMPT: '0',
  ...(process.env.GIT_SSH_COMMAND ? {} : { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' }),
}));

// True if a path inside the git dir exists (e.g. "rebase-merge" while a rebase is running).
// The changelog shipped with the app (CHANGELOG.md), shown in Preferences › Updates.
ipcMain.handle('changelog', () => {
  try { return fs.readFileSync(path.join(app.getAppPath(), 'CHANGELOG.md'), 'utf8'); } catch { return ''; }
});

ipcMain.handle('git-path-exists', async (_e, repo, name) => {
  const r = await runGit(repo, ['rev-parse', '--git-path', name]);
  return r.code === 0 && fs.existsSync(path.resolve(repo, r.stdout.trim()));
});

// Starts `git rebase -i` non-interactively: the todo list is supplied through GIT_SEQUENCE_EDITOR.
// Rewording is expressed as pick + `exec git commit --amend -F <file>`.
ipcMain.handle('rebase-interactive', (_e, repo, base, items) => {
  const hex = /^[0-9a-f]{7,64}$/;
  const actions = ['pick', 'reword', 'edit', 'squash', 'fixup', 'drop'];
  if ((base && !hex.test(base)) || !Array.isArray(items) || !items.length) throw new Error('Invalid rebase request');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kgitty-rebase-'));
  const fwd = (p) => p.replace(/\\/g, '/');
  const lines = [];
  items.forEach((it, i) => {
    if (!hex.test(it.hash) || !actions.includes(it.action)) throw new Error('Invalid rebase item');
    if (it.action === 'reword') {
      const f = path.join(dir, `msg${i}.txt`);
      fs.writeFileSync(f, String(it.message).trim() + '\n', 'utf8');
      lines.push(`pick ${it.hash}`, `exec git commit --amend -q -F "${fwd(f)}"`);
    } else lines.push(`${it.action} ${it.hash}`);
    if (it.finalMessage && (it.action === 'squash' || it.action === 'fixup')) {
      const f = path.join(dir, `final${i}.txt`);
      fs.writeFileSync(f, String(it.finalMessage).trim() + '\n', 'utf8');
      lines.push(`exec git commit --amend -q -F "${fwd(f)}"`);
    }
  });
  const todo = path.join(dir, 'todo.txt');
  fs.writeFileSync(todo, lines.join('\n') + '\n', 'utf8');
  return runGit(repo, ['rebase', '-i', '--autostash', ...(base ? [base] : ['--root'])], undefined, {
    GIT_SEQUENCE_EDITOR: `cp "${fwd(todo)}"`,
    GIT_EDITOR: 'true',
  });
});

// File access is limited to paths inside the given repository, also after symbolic links are followed: a link in
// the repository that points elsewhere (for example at a file in the user's profile) is refused.
function repoPath(repo, rel) {
  const root = path.resolve(repo);
  const p = path.resolve(root, rel);
  if (p !== root && !p.startsWith(root + path.sep)) throw new Error('Path outside repository');
  const same = process.platform === 'win32' ? (a) => a.toLowerCase() : (a) => a;
  const realRoot = fs.realpathSync(root);
  // A file that does not exist yet (about to be written) is judged by its folder.
  const real = fs.existsSync(p) ? fs.realpathSync(p) : path.join(fs.realpathSync(path.dirname(p)), path.basename(p));
  if (same(real) !== same(realRoot) && !same(real).startsWith(same(realRoot) + path.sep)) throw new Error('Path outside repository');
  return p;
}

ipcMain.handle('read-file', (_e, repo, rel) => {
  try { return { ok: true, text: fs.readFileSync(repoPath(repo, rel), 'utf8') }; } catch { return { ok: false, text: '' }; }
});

// Binary content as base64 (for image previews): a git object, or a file inside the repository.
const MAX_BLOB = 40 * 1024 * 1024;
ipcMain.handle('git-blob', (_e, repo, spec) => new Promise((resolve) => {
  execFile('git', ['cat-file', 'blob', String(spec)], { cwd: repo, encoding: 'buffer', maxBuffer: MAX_BLOB, windowsHide: true }, (err, out) =>
    resolve(err ? { ok: false } : { ok: true, b64: out.toString('base64'), size: out.length }));
}));

ipcMain.handle('read-file-b64', (_e, repo, rel) => {
  try {
    const p = repoPath(repo, rel);
    if (fs.statSync(p).size > MAX_BLOB) return { ok: false };
    const buf = fs.readFileSync(p);
    return { ok: true, b64: buf.toString('base64'), size: buf.length };
  } catch { return { ok: false }; }
});

// Finds the repositories below a folder (a folder holding .git is a repository and is not searched further).
ipcMain.handle('scan-repos', async (_e, root, depth) => {
  const paths = [];
  const LIMIT = 1000;
  const maxDepth = Math.min(Math.max(+depth || 3, 1), 6);
  const skip = new Set(['node_modules', '$RECYCLE.BIN', 'System Volume Information', 'AppData']);
  let truncated = false;
  const walk = async (dir, d) => {
    if (truncated) return;
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    if (entries.some((x) => x.name === '.git')) { paths.push(dir.split(path.sep).join('/')); if (paths.length >= LIMIT) truncated = true; return; }
    if (d >= maxDepth) return;
    for (const x of entries) {
      if (!x.isDirectory() || x.name.startsWith('.') || skip.has(x.name)) continue;
      await walk(path.join(dir, x.name), d + 1);
      if (truncated) return;
    }
  };
  await walk(path.resolve(root), 0);
  return { paths, truncated };
});

ipcMain.handle('write-file', (_e, repo, rel, text) => {
  fs.writeFileSync(repoPath(repo, rel), text, 'utf8');
  return true;
});

ipcMain.handle('set-zoom', (e, f) => { e.sender.setZoomFactor(Math.min(2, Math.max(0.6, +f || 1))); });

ipcMain.handle('set-titlebar-colors', (e, color, symbolColor) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (process.platform !== 'darwin' && w && typeof w.setTitleBarOverlay === 'function' && /^#[0-9a-f]{3,8}$/i.test(color) && /^#[0-9a-f]{3,8}$/i.test(symbolColor)) w.setTitleBarOverlay({ color, symbolColor, height: 31 });
});

/* ---------- macOS menu bar ----------
   On macOS the window's menus (File, View, Repository, ...) are shown in the system menu bar. The page owns the menu
   definitions and their enabled state and sends them here as plain data; choosing an entry sends its path back and
   the page runs it. Shortcuts are only displayed (registerAccelerator: false): the page handles the keys itself. */
function nativeItem(it, path) {
  if (it.hidden) return null;
  if (it.type === 'separator') return { type: 'separator' };
  const label = String(it.label || '');
  if (it.sub) return { label, enabled: it.enabled !== false, submenu: it.sub.map((s, i) => nativeItem(s, `${path}.${i}`)).filter(Boolean) };
  const item = { label, enabled: it.enabled !== false, click: () => { if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('menu-run', path); } };
  if (it.keys) {
    const accelerator = String(it.keys).replace(/\bCtrl\b/g, 'Cmd');
    try { Menu.buildFromTemplate([{ label: 'x', accelerator, registerAccelerator: false }]); Object.assign(item, { accelerator, registerAccelerator: false }); } catch { /* not a valid accelerator: shown without it */ }
  }
  return item;
}
function setNativeMenu(model) {
  const menus = (Array.isArray(model) ? model : []).map((m, i) => ({ label: String(m.label || ''), submenu: (m.items || []).map((it, j) => nativeItem(it, `${i}.${j}`)).filter(Boolean) }));
  // Copy and paste in text boxes need the standard Edit entries; Undo/Redo are left out because Ctrl/Cmd+Z is the app's own undo.
  const edit = { label: 'Edit', submenu: [{ role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] };
  Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, ...menus.slice(0, 1), edit, ...menus.slice(1)]));
}
ipcMain.handle('set-native-menu', (_e, model) => { if (process.platform === 'darwin') setNativeMenu(model); });
ipcMain.handle('set-theme-source', (_e, pref) => {
  if (['system', 'light', 'dark'].includes(pref)) nativeTheme.themeSource = pref;
});

ipcMain.handle('pick-folder', async (_e, defaultPath) => {
  const r = await dialog.showOpenDialog({ properties: ['openDirectory'], ...(typeof defaultPath === 'string' && defaultPath && fs.existsSync(defaultPath) ? { defaultPath } : {}) });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('initial-repo', () => process.argv.slice(app.isPackaged ? 1 : 2).find((a) => !a.startsWith('-')) || null);

ipcMain.handle('reveal', (_e, p) => shell.showItemInFolder(path.normalize(p)));

/* ---------- open the repository in other programs ---------- */

const whereAll = (cmd) => new Promise((resolve) => execFile('where', [cmd], { windowsHide: true }, (err, out) => resolve(err ? [] : out.split(/\r?\n/).filter(Boolean))));
const firstExisting = (list) => list.find((p) => p && fs.existsSync(p)) || null;

// Git Bash (MinGW64) sits in the root of the Git for Windows install, next to cmd\ and mingw64\.
async function findGitBash() {
  const fromPath = (await whereAll('git')).map((g) => {
    const parts = path.normalize(g).split(path.sep);
    const i = parts.findIndex((x) => /^(cmd|mingw64|bin)$/i.test(x));
    return i > 0 ? path.join(parts.slice(0, i).join(path.sep), 'git-bash.exe') : null;
  });
  return firstExisting([...fromPath, path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'git-bash.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Git', 'git-bash.exe')]);
}

async function findVsCode() {
  const fromPath = (await whereAll('code')).map((c) => path.join(path.dirname(c), '..', 'Code.exe'));
  return firstExisting([path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Microsoft VS Code', 'Code.exe'),
    path.join(process.env.ProgramFiles || '', 'Microsoft VS Code', 'Code.exe'), ...fromPath,
    ...(process.platform === 'darwin' ? ['/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code', path.join(os.homedir(), 'Applications', 'Visual Studio Code.app', 'Contents', 'Resources', 'app', 'bin', 'code')] : [])]);
}

// Visual Studio solutions in the repository root and up to two folders below it.
async function findSolutions(repo) {
  const found = [];
  const skip = new Set(['node_modules', 'bin', 'obj', 'packages']);
  const walk = async (dir, d) => {
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const x of entries) {
      if (x.isFile() && /\.sln$/i.test(x.name)) found.push(path.relative(repo, path.join(dir, x.name)).split(path.sep).join('/'));
      else if (x.isDirectory() && d < 2 && !x.name.startsWith('.') && !skip.has(x.name)) await walk(path.join(dir, x.name), d + 1);
    }
  };
  await walk(repo, 0);
  return found.sort().slice(0, 20);
}

const launch = (exe, args, cwd) => new Promise((resolve) => {
  const child = spawn(exe, args, { cwd, detached: true, stdio: 'ignore', windowsHide: false });
  child.on('error', (e) => resolve(e.message));
  child.on('spawn', () => { child.unref(); resolve(null); });
});

ipcMain.handle('open-with-options', async (_e, repo) => {
  const [bash, code, sln] = await Promise.all([findGitBash(), findVsCode(), findSolutions(path.resolve(repo))]);
  return { console: !!bash, vscode: !!code, solutions: sln };
});

ipcMain.handle('open-console', async (_e, repo) => {
  const bash = await findGitBash();
  if (!bash) return 'Git Bash (git-bash.exe) was not found. Install Git for Windows.';
  return launch(bash, ['--cd=' + path.resolve(repo)], path.resolve(repo));
});

ipcMain.handle('open-vscode', async (_e, repo) => {
  const code = await findVsCode();
  if (!code) return 'Visual Studio Code was not found.';
  return launch(code, [path.resolve(repo)], path.resolve(repo));
});

// Opens a solution found by findSolutions with its default program (Visual Studio).
ipcMain.handle('open-solution', async (_e, repo, rel) => {
  if (!/\.sln$/i.test(rel) || !(await findSolutions(path.resolve(repo))).includes(rel)) return 'Not a solution of this repository.';
  const err = await shell.openPath(repoPath(repo, rel));
  return err || null;
});

/* ---------- file context menu: open, open with, diff in VS Code, save as ---------- */
const safeRel = (rel) => typeof rel === 'string' && rel && !rel.includes('\0');
ipcMain.handle('file-exists', (_e, repo, rel) => { try { return safeRel(rel) && fs.statSync(repoPath(repo, rel)).isFile(); } catch { return false; } });
// A file from a repository can be a program or a script; opening it with its default program would run it.
const RUNS_CODE = /\.(exe|com|scr|msi|msp|bat|cmd|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|hta|reg|cpl|lnk|url|jar|sh|command|app|pkg|dmg|desktop|appimage)$/i;
ipcMain.handle('open-file', async (_e, repo, rel) => {
  try {
    if (!safeRel(rel)) return 'Invalid path.';
    if (RUNS_CODE.test(rel)) return 'Files that can run code are not opened from here. Use Open With… to pick a program, or show the file in the file manager.';
    return (await shell.openPath(repoPath(repo, rel))) || null;
  } catch (e) { return e.message; }
});
// "Open With…": the system's own chooser on Windows; on macOS and Linux the user picks the program.
ipcMain.handle('open-file-with', async (e, repo, rel) => {
  try {
    if (!safeRel(rel)) return 'Invalid path.';
    const file = repoPath(repo, rel);
    if (process.platform === 'win32') return launch('rundll32.exe', ['shell32.dll,OpenAs_RunDLL', file], path.dirname(file));
    const win = BrowserWindow.fromWebContents(e.sender);
    const mac = process.platform === 'darwin';
    const r = await dialog.showOpenDialog(win, { title: 'Open With…', defaultPath: mac ? '/Applications' : '/usr/bin', properties: ['openFile'], ...(mac ? { filters: [{ name: 'Applications', extensions: ['app'] }] } : {}) });
    if (r.canceled || !r.filePaths[0]) return null;
    return launch(mac ? 'open' : r.filePaths[0], mac ? ['-a', r.filePaths[0], file] : [file], path.dirname(file));
  } catch (err) { return err.message; }
});
// Editors and viewers found on this machine, for the "Open With" submenu: { name, exe, app } (app = a macOS bundle).
async function openWithApps() {
  const list = [];
  const add = (name, p, app) => { if (p && fs.existsSync(p) && !list.some((x) => x.name === name)) list.push({ name, exe: p, app: !!app }); };
  const env = process.env;
  if (process.platform === 'win32') {
    const pf = [env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean);
    const local = path.join(env.LOCALAPPDATA || '', 'Programs');
    add('Visual Studio Code', await findVsCode());
    add('Kiro', path.join(local, 'Kiro', 'Kiro.exe'));
    for (const d of pf) add('Kiro', path.join(d, 'Kiro', 'Kiro.exe'));
    add('Cursor', path.join(local, 'cursor', 'Cursor.exe'));
    add('Windsurf', path.join(local, 'Windsurf', 'Windsurf.exe'));
    for (const d of pf) add('Notepad++', path.join(d, 'Notepad++', 'notepad++.exe'));
    for (const d of pf) add('Sublime Text', path.join(d, 'Sublime Text', 'sublime_text.exe'));
    add('Notepad', path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'notepad.exe'));
  } else if (process.platform === 'darwin') {
    const dirs = ['/Applications', path.join(os.homedir(), 'Applications'), '/System/Applications', '/Applications/Utilities'];
    const names = ['Visual Studio Code', 'Kiro', 'Cursor', 'Windsurf', 'Zed', 'Sublime Text', 'Xcode', 'WebStorm', 'IntelliJ IDEA', 'IntelliJ IDEA CE', 'PyCharm', 'PyCharm CE', 'Rider', 'GoLand', 'PhpStorm', 'Android Studio', 'BBEdit', 'CotEditor', 'Nova', 'TextMate', 'MacVim', 'Typora', 'TextEdit', 'Preview'];
    for (const n of names) for (const d of dirs) add(n, path.join(d, n + '.app'), true);
  } else {
    const dirs = (env.PATH || '').split(path.delimiter);
    const cmds = [['Visual Studio Code', 'code'], ['Kiro', 'kiro'], ['Cursor', 'cursor'], ['Sublime Text', 'subl'], ['Kate', 'kate'], ['gedit', 'gedit'], ['Xed', 'xed'], ['Mousepad', 'mousepad'], ['Pluma', 'pluma']];
    for (const [n, c] of cmds) for (const d of dirs) add(n, path.join(d, c));
  }
  return list;
}
ipcMain.handle('open-with-apps', async () => (await openWithApps()).map((a) => a.name));
ipcMain.handle('open-file-with-app', async (_e, repo, rel, name) => {
  try {
    if (!safeRel(rel)) return 'Invalid path.';
    const file = repoPath(repo, rel);
    const a = (await openWithApps()).find((x) => x.name === name);
    if (!a) return 'That program was not found.';
    return a.app ? launch('open', ['-a', a.exe, file], path.dirname(file)) : launch(a.exe, [file], path.dirname(file));
  } catch (err) { return err.message; }
});// One side of a diff: a git object ({ rev, path }, rev being HEAD, a commit, its parent or an index stage :0-:3) or the working file ({ work: true, path }).
const REV_OK = /^(?:(?:HEAD|[0-9a-f]{7,40})\^?|:[0-3])$/;
function sideBuffer(repo, s) {
  return new Promise((resolve) => {
    if (!s || !safeRel(s.path)) return resolve(null);
    if (s.work) { try { return resolve(fs.readFileSync(repoPath(repo, s.path))); } catch { return resolve(null); } }
    if (!REV_OK.test(String(s.rev))) return resolve(null);
    const spec = `${s.rev}:${s.path}`;
    execFile('git', ['cat-file', 'blob', spec], { cwd: repo, encoding: 'buffer', maxBuffer: MAX_BLOB, windowsHide: true }, (err, out) => resolve(err ? null : out));
  });
}
ipcMain.handle('diff-in-vscode', async (_e, repo, left, right) => {
  const code = await findVsCode();
  if (!code) return 'Visual Studio Code was not found.';
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kgitty-diff-'));
    const files = [];
    for (const [side, label] of [[left, 'before'], [right, 'after']]) {
      const buf = await sideBuffer(repo, side);
      const f = path.join(dir, `${label}-${path.basename(side.path)}`);
      fs.writeFileSync(f, buf || Buffer.alloc(0)); // a side that does not exist (added or deleted file) is empty
      files.push(f);
    }
    return launch(code, ['--diff', files[0], files[1]], path.resolve(repo));
  } catch (err) { return err.message; }
});
// Saves a file, as it is in a commit or in the working copy, under a name the user chooses.
ipcMain.handle('save-file-as', async (e, repo, side) => {
  try {
    const buf = await sideBuffer(repo, side);
    if (!buf) return 'The file could not be read.';
    const r = await dialog.showSaveDialog(BrowserWindow.fromWebContents(e.sender), { defaultPath: path.join(app.getPath('downloads'), path.basename(side.path)) });
    if (r.canceled || !r.filePath) return null;
    fs.writeFileSync(r.filePath, buf);
    return null;
  } catch (err) { return err.message; }
});app.whenReady().then(() => {
  startAskpass();
  require('./updater').init(() => mainWin);
  createWindow();
  app.on('activate', () => BrowserWindow.getAllWindows().length || createWindow());
});
app.on('window-all-closed', () => process.platform !== 'darwin' && app.quit());
