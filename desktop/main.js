'use strict';

/**
 * Tentacode desktop shell.
 *
 * The app is the same server + web UI that `npm start` runs, in its own window
 * instead of a browser tab:
 *
 *   Electron main (this file)
 *     ├─ forks  server/src/index.js   as a plain Node process (ELECTRON_RUN_AS_NODE)
 *     └─ opens  a window on           http://127.0.0.1:<port>
 *
 * The server is a child process rather than code loaded here on purpose: a
 * transcript scan can hold its event loop for a long time, and in Electron the
 * main process's loop is what moves and resizes the window.
 *
 * If a Tentacode server is already answering on the usual port (`npm start` in
 * a terminal), the window simply attaches to it and leaves it running on quit.
 */

const { app, BrowserWindow, Menu, dialog, screen, shell } = require('electron');
const { fork, spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const APP_NAME = 'Tentacode';
const HOST = '127.0.0.1';
/** Kept stable where possible: the UI's saved preferences are tied to the origin. */
const DEFAULT_PORT = 4517;
// Generous: the first launch of a freshly installed copy is slow, because
// Windows scans every new file the server loads (over 30s was measured, against
// about 1s on every launch after).
const READY_TIMEOUT_MS = 120000;
const STOP_GRACE_MS = 4000;
/** Height of the strip holding the window buttons, drawn over the app's header. */
const TITLEBAR_H = 40;

// A separate data folder is a separate copy of the app: its own window state,
// logs, updates and single-instance lock. Used to test an update without
// touching the copy someone is working in.
if (process.env.TENTACODE_USER_DATA) app.setPath('userData', process.env.TENTACODE_USER_DATA);

const packaged = app.isPackaged;
/** The engine that came with the installed program. */
const BUNDLED = packaged ? process.resourcesPath : path.join(__dirname, '..');
const ICON = path.join(__dirname, 'build', 'icon.png');
/** An update gets less patience than a first launch: if it does not come up, the old engine comes back. */
const UPDATE_READY_MS = 45000;

let win = null;
/** The server child, when this shell started one (null when attached to another). */
let server = null;
let serverUrl = null;
let quitting = false;
/** True while the engine is being swapped: its exit is then expected, not a crash. */
let restarting = false;
let logStream = null;

// ------------------------------------------------------------------ helpers

/** The shell's own diary (start, stop, anything odd), beside the server's log. */
function note(...parts) {
  try {
    const dir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'shell.log'), `${new Date().toISOString()} ${parts.join(' ')}
`);
  } catch {
    /* logging must never be the thing that breaks */
  }
}

function getJson(url, timeout = 1500) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch {
          resolve(null);
        }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

function postJson(url) {
  return new Promise((resolve) => {
    const req = http.request(url, { method: 'POST', timeout: 1500, headers: { 'Content-Type': 'application/json' } }, (res) => {
      res.resume();
      res.on('end', resolve);
    });
    req.on('timeout', () => req.destroy());
    req.on('error', resolve);
    req.end('{}');
  });
}

/** `preferred` if nothing is listening there, otherwise whatever the OS hands out. */
function freePort(preferred) {
  const tryPort = (port) =>
    new Promise((resolve) => {
      const probe = net.createServer();
      probe.once('error', () => resolve(null));
      probe.listen(port, HOST, () => {
        const { port: got } = probe.address();
        probe.close(() => resolve(got));
      });
    });
  return tryPort(preferred).then((p) => p || tryPort(0));
}

/**
 * The `claude` CLI the server drives. An app started from the Start menu gets
 * the PATH of the moment the user logged in, which can predate the CLI's
 * install -- so fall back to where its installer puts it.
 */
function findClaude(env) {
  if (env.CLAUDE_BIN) return env.CLAUDE_BIN;
  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const onPath = (env.PATH || env.Path || '').split(path.delimiter).some((dir) => dir && fs.existsSync(path.join(dir, exe)));
  if (onPath) return null;
  const fallback = path.join(os.homedir(), '.local', 'bin', exe);
  return fs.existsSync(fallback) ? fallback : null;
}

// ------------------------------------------------------------------- engine
//
// Updating without reinstalling.
//
// The installed program (this shell, Electron, about 370 MB) is one thing; the
// *engine* it runs -- server, web interface, documentation, agents, about
// 12 MB -- is another, and only the engine changes when a feature is added. So
// an update is a new engine folder, not a new installer:
//
//   <user data>/updates/incoming   an update someone delivered (make-update.js)
//   <user data>/updates/current    the update in use, if newer than the bundled engine
//   <user data>/updates/previous   the one before it, kept so a bad update can be undone
//
// At start, and when the interface asks, an incoming update is moved to
// `current` and the engine is started from it. If it does not come up, it is
// thrown away, the previous engine is started instead, and the person is told.
// Versions are timestamps, so "newer" is a string comparison -- and a freshly
// installed program, whose bundled engine is newer than an old update, wins.

const updatesDir = () => path.join(app.getPath('userData'), 'updates');
const rm = (dir) => fs.rmSync(dir, { recursive: true, force: true });

/** An engine folder that is complete enough to start, or null. */
function readEngine(dir) {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'payload.json'), 'utf8'));
    if (!meta.version) return null;
    if (!fs.existsSync(path.join(dir, 'server', 'src', 'index.js'))) return null;
    if (!fs.existsSync(path.join(dir, 'web', 'dist', 'index.html'))) return null;
    return { root: dir, version: String(meta.version), notes: String(meta.notes || ''), bundled: false };
  } catch {
    return null;
  }
}

function bundledEngine() {
  let version = '0';
  try {
    version = String(JSON.parse(fs.readFileSync(path.join(BUNDLED, 'payload.json'), 'utf8')).version || '0');
  } catch {
    /* run from source: no stamp, so any update is newer */
  }
  return { root: BUNDLED, version, notes: '', bundled: true };
}

/** The engine to run: the newer of the bundled one and the installed update. */
function activeEngine() {
  const bundled = bundledEngine();
  const updated = readEngine(path.join(updatesDir(), 'current'));
  return updated && updated.version > bundled.version ? updated : bundled;
}

/** Move a delivered update into place. Returns its version, or null when there is none to take. */
function adoptIncoming() {
  const incoming = path.join(updatesDir(), 'incoming');
  if (!fs.existsSync(incoming)) return null;
  const engine = readEngine(incoming);
  if (!engine) {
    note('update: ignored an incomplete delivery in', incoming);
    return null;
  }
  if (engine.version <= activeEngine().version) {
    note('update: ignored', engine.version, '- not newer than the engine in use');
    rm(incoming);
    return null;
  }
  const current = path.join(updatesDir(), 'current');
  const previous = path.join(updatesDir(), 'previous');
  rm(previous);
  if (fs.existsSync(current)) fs.renameSync(current, previous);
  fs.renameSync(incoming, current);
  note('update: adopted', engine.version);
  return engine.version;
}

/** Undo the update in use: back to the one before it, or to the bundled engine. */
function rollBack() {
  const current = path.join(updatesDir(), 'current');
  const previous = path.join(updatesDir(), 'previous');
  rm(current);
  if (fs.existsSync(previous)) fs.renameSync(previous, current);
}

/** The update that was rolled back during this start, for telling the person. */
let failedUpdate = null;

/** Start the newest engine that works. Resolves with the address of the interface. */
async function startEngine() {
  let adopted = null;
  try {
    adopted = adoptIncoming();
  } catch (err) {
    note('update: could not adopt the delivery:', err.message);
  }
  const engine = activeEngine();
  note('engine', engine.bundled ? 'bundled' : 'update', engine.version);
  try {
    return await startServer(await freePort(DEFAULT_PORT), engine, engine.bundled ? READY_TIMEOUT_MS : UPDATE_READY_MS);
  } catch (err) {
    if (engine.bundled) throw err;
    note('update:', engine.version, 'did not start:', err.message, '- rolling back');
    // Stopping the failed engine is expected here, not a crash to report.
    const was = restarting;
    restarting = true;
    await stopServer();
    restarting = was;
    rollBack();
    failedUpdate = { version: engine.version, reason: err.message, wasNew: adopted === engine.version };
    const fallback = activeEngine();
    note('engine', fallback.bundled ? 'bundled' : 'update', fallback.version, '(after rollback)');
    return startServer(await freePort(DEFAULT_PORT), fallback, READY_TIMEOUT_MS);
  }
}

/** The interface asked for the waiting update: swap the engine under the open window. */
async function applyUpdate() {
  if (restarting || quitting || !server) return;
  const data = await getJson(`${serverUrl}/api/runs`);
  const busy = (data?.runs || []).filter((r) => r.status === 'busy' || r.status === 'starting');
  if (busy.length && win && !win.isDestroyed()) {
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: ['Stop them and update', 'Not now'],
      defaultId: 1,
      cancelId: 1,
      title: APP_NAME,
      message: `${busy.length} agent${busy.length === 1 ? ' is' : 's are'} still working.`,
      detail: 'Applying the update restarts the engine, which stops them mid-task. Their conversations are saved and can be continued afterwards.',
    });
    if (response !== 0) {
      if (win && !win.isDestroyed()) win.webContents.reload();
      return;
    }
  }
  restarting = true;
  failedUpdate = null;
  try {
    if (win && !win.isDestroyed()) await win.loadFile(path.join(__dirname, 'splash.html'));
    await stopServer();
    serverUrl = await startEngine();
    note('ui at', serverUrl, '(after update)');
    if (win && !win.isDestroyed()) await win.loadURL(serverUrl);
    reportFailedUpdate();
  } catch (err) {
    dialog.showErrorBox(APP_NAME, `${APP_NAME} could not restart after the update.\n\n${err.message}`);
    app.quit();
  } finally {
    restarting = false;
  }
}

function reportFailedUpdate() {
  if (!failedUpdate || !win || win.isDestroyed()) return;
  const f = failedUpdate;
  failedUpdate = null;
  dialog.showMessageBox(win, {
    type: 'warning',
    title: APP_NAME,
    message: 'The update could not start, so it was removed.',
    detail: `Update ${f.version} failed: ${f.reason}\n\n${APP_NAME} is running the engine it had before. Details are in ${path.join(app.getPath('userData'), 'logs', 'server.log')}.`,
  });
}

function startServer(port, engine, readyMs) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', PORT: String(port), HOST };
    env.TENTACODE_PAYLOAD_VERSION = engine.version;
    env.TENTACODE_UPDATES_DIR = updatesDir();
    if (packaged || !engine.bundled) {
      env.TENTACODE_WEB_DIST = path.join(engine.root, 'web', 'dist');
      if (fs.existsSync(path.join(engine.root, 'docs'))) env.TENTACODE_DOCS_DIR = path.join(engine.root, 'docs');
    }
    // An update carries the engine's own code, not its libraries: those come
    // with the installed program unless the update brought its own.
    if (!engine.bundled && !fs.existsSync(path.join(engine.root, 'server', 'node_modules'))) {
      env.NODE_PATH = path.join(BUNDLED, 'server', 'node_modules');
    }
    if (packaged) {
      // Installed programs cannot write beside themselves; the index and the
      // extracted images go in the per-user data folder.
      if (!env.TENTACODE_CACHE_DIR) env.TENTACODE_CACHE_DIR = path.join(app.getPath('userData'), 'cache');
    }
    const claude = findClaude(env);
    if (claude) env.CLAUDE_BIN = claude;

    const logDir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    logStream = fs.createWriteStream(path.join(logDir, 'server.log'), { flags: 'w' });

    const child = fork(path.join(engine.root, 'server', 'src', 'index.js'), [], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
    child.stdout.pipe(logStream, { end: false });
    child.stderr.pipe(logStream, { end: false });
    server = child;

    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`the server did not start within ${readyMs / 1000}s`));
    }, readyMs);

    child.on('message', (msg) => {
      // Sent long after start-up, when the interface's "Apply the update" is pressed.
      if (msg && msg.type === 'apply-update') {
        applyUpdate();
        return;
      }
      if (settled || !msg) return;
      note('server message', msg.type);
      if (msg.type === 'ready') {
        settled = true;
        clearTimeout(timer);
        resolve(msg.url);
      } else if (msg.type === 'error') {
        settled = true;
        clearTimeout(timer);
        reject(new Error(msg.message));
      }
    });
    child.once('exit', (code) => {
      note('server exit', code);
      server = null;
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(new Error(`the server exited with code ${code} before it was ready`));
      } else if (!quitting && !restarting) {
        // It died under a running app: the window is now a dead page.
        dialog.showErrorBox(APP_NAME, `The ${APP_NAME} server stopped unexpectedly (code ${code}).\n\nSee ${path.join(logDir, 'server.log')}`);
        app.quit();
      }
    });
  });
}

/** Ask the server to stop its agents and exit; kill it only if it will not. */
function stopServer() {
  return new Promise((resolve) => {
    const child = server;
    if (!child) return resolve();
    const hard = setTimeout(() => {
      note('server did not stop in time: killing it');
      killTree(child);
      // taskkill is itself a process to start, which a busy machine can make
      // slow. Do not let quitting hang on it: agents that outlive the server
      // see their input close and end after their current turn.
      setTimeout(() => child.kill(), 3000).unref();
    }, STOP_GRACE_MS);
    child.once('exit', () => {
      clearTimeout(hard);
      resolve();
    });
    note('asking server to stop');
    try {
      child.send({ type: 'shutdown' });
    } catch {
      killTree(child);
    }
  });
}

/**
 * The last resort. A plain kill on Windows ends only the server and would
 * leave the agents it started running (and billing) with no one watching, so
 * take the whole tree.
 */
function killTree(child) {
  if (process.platform === 'win32' && child.pid) {
    const tk = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    tk.on('error', () => child.kill());
  } else {
    child.kill();
  }
}

// ------------------------------------------------------------------- window

const stateFile = () => path.join(app.getPath('userData'), 'window.json');

function loadWindowState() {
  const fallback = { width: 1480, height: 920 };
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    if (!(s.width >= 640 && s.height >= 480)) return fallback;
    // A monitor that has since been unplugged must not strand the window off screen.
    const visible = screen.getAllDisplays().some((d) => {
      const a = d.workArea;
      return s.x < a.x + a.width - 80 && s.x + s.width > a.x + 80 && s.y >= a.y - 10 && s.y < a.y + a.height - 80;
    });
    return visible ? s : { ...fallback, maximized: s.maximized };
  } catch {
    return fallback;
  }
}

function saveWindowState() {
  if (!win || win.isDestroyed()) return;
  try {
    const bounds = win.isMaximized() || win.isFullScreen() ? win.getNormalBounds() : win.getBounds();
    fs.writeFileSync(stateFile(), JSON.stringify({ ...bounds, maximized: win.isMaximized() }));
  } catch {
    /* a preference, never worth failing over */
  }
}

/**
 * Desktop-only styling, injected rather than baked into the web app so the
 * same build still serves a browser tab. The app's own header becomes the
 * title bar: draggable, with room on the right for the window buttons.
 */
// Injected sheets sort *before* the page's own in the cascade, so anything that
// competes with an app rule (the header's padding) needs !important to win.
const DESKTOP_CSS = `
  .statusbar { -webkit-app-region: drag; padding-right: 160px !important; }
  .statusbar button, .statusbar a, .statusbar input, .statusbar select, .statusbar label { -webkit-app-region: no-drag; }
  .splash { -webkit-app-region: drag; }
`;

function createWindow() {
  const state = loadWindowState();
  win = new BrowserWindow({
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    minWidth: 960,
    minHeight: 600,
    title: APP_NAME,
    icon: fs.existsSync(ICON) ? ICON : undefined,
    backgroundColor: '#000000',
    // No system title bar: the window buttons sit over the app's own header.
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#000000', symbolColor: '#ffffff', height: TITLEBAR_H },
    webPreferences: {
      // The page is ordinary web content talking to the local server; it gets
      // no Node access at all.
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      spellcheck: false,
      // Tells the page where a dropped file lives (see preload.js); nothing else.
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  if (state.maximized) win.maximize();

  // Shown at once, not on first paint: on a fresh install the first paint can be
  // a long time coming (about 100s was measured), and an app that shows nothing
  // looks like it never started. The black background covers the gap.
  win.on('close', onWindowClose);
  for (const ev of ['resized', 'moved', 'maximize', 'unmaximize']) win.on(ev, saveWindowState);
  win.on('closed', () => {
    win = null;
  });

  const wc = win.webContents;
  wc.on('dom-ready', () => {
    wc.insertCSS(DESKTOP_CSS).catch(() => {});
    wc.executeJavaScript("document.documentElement.classList.add('is-desktop')").catch(() => {});
  });
  // Links out of the app (docs, a URL in a transcript) belong in the real browser.
  const external = (url) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
  };
  wc.setWindowOpenHandler(({ url }) => {
    external(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (event, url) => {
    if (serverUrl && url.startsWith(serverUrl)) return;
    if (url.startsWith('file:')) return;
    event.preventDefault();
    external(url);
  });

  win.loadFile(path.join(__dirname, 'splash.html'));
}

/** Closing the window stops every agent, so say so first when some are mid-work. */
let closeConfirmed = false;
async function onWindowClose(event) {
  saveWindowState();
  if (closeConfirmed || quitting || !serverUrl || !server) return;
  event.preventDefault();
  const data = await getJson(`${serverUrl}/api/runs`);
  const list = Array.isArray(data) ? data : data?.runs || [];
  const busy = list.filter((r) => r.status && !['idle', 'stopped', 'error', 'done'].includes(r.status));
  if (busy.length && win && !win.isDestroyed()) {
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: ['Stop them and quit', 'Keep working'],
      defaultId: 1,
      cancelId: 1,
      title: APP_NAME,
      message: `${busy.length} agent${busy.length === 1 ? ' is' : 's are'} still working.`,
      detail: 'Quitting stops them mid-task. Their conversations are saved and can be continued later.',
    });
    if (response !== 0) return;
  }
  closeConfirmed = true;
  if (win && !win.isDestroyed()) win.close();
}

function buildMenu() {
  // The menu bar is not shown (hidden title bar), but its accelerators work.
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: 'View',
        submenu: [
          { role: 'reload' },
          { role: 'forceReload' },
          { role: 'toggleDevTools' },
          { type: 'separator' },
          { role: 'resetZoom' },
          { role: 'zoomIn' },
          { role: 'zoomIn', accelerator: 'CommandOrControl+=', visible: false },
          { role: 'zoomOut' },
          { type: 'separator' },
          { role: 'togglefullscreen' },
        ],
      },
      { label: 'Edit', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
      { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'close' }, { role: 'quit' }] },
    ]),
  );
}

// --------------------------------------------------------------------- boot

async function boot() {
  note('--- boot', packaged ? 'packaged' : 'dev', process.versions.electron);
  buildMenu();
  createWindow();
  try {
    const running = process.env.TENTACODE_NO_ATTACH ? null : await getJson(`http://${HOST}:${DEFAULT_PORT}/api/health`, 800);
    if (running && running.app === APP_NAME) {
      // `npm start` is already up: share it rather than index everything twice.
      serverUrl = `http://${HOST}:${DEFAULT_PORT}`;
    } else {
      const bundled = bundledEngine();
      if (!fs.existsSync(path.join(bundled.root, 'server', 'src', 'index.js'))) throw new Error(`server not found in ${bundled.root}`);
      if (!fs.existsSync(path.join(bundled.root, 'web', 'dist', 'index.html'))) {
        throw new Error(`the web UI is not built (${path.join(bundled.root, 'web', 'dist')}). Run "npm run build" first.`);
      }
      serverUrl = await startEngine();
    }
    note('ui at', serverUrl, server ? '(own server)' : '(attached)');
    if (win && !win.isDestroyed()) await win.loadURL(serverUrl);
    reportFailedUpdate();
  } catch (err) {
    dialog.showErrorBox(APP_NAME, `${APP_NAME} could not start.\n\n${err.message}`);
    app.quit();
  }
}

// One window, one server: a second launch just brings the first to the front.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.setName(APP_NAME);
  if (process.platform === 'win32') app.setAppUserModelId('com.tentacode.desktop');

  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });
  app.whenReady().then(boot);
  app.on('window-all-closed', () => app.quit());

  // Quit waits for the server to stop its agents: on Windows a killed parent
  // would otherwise leave every `claude` process running, and billing.
  app.on('will-quit', () => note('quit'));
  app.on('before-quit', (event) => {
    note('before-quit', quitting ? '(server already stopped)' : server ? '(own server running)' : '(nothing to stop)');
    if (quitting || !server) return;
    event.preventDefault();
    quitting = true;
    stopServer().then(() => {
      if (logStream) logStream.end();
      app.quit();
    });
  });
}

// A scripted smoke test: `--smoke=<png path>` saves a screenshot once the UI has
// loaded, then quits. The result goes to shell.log, since a packaged Windows
// app has no console to print to.
const smoke = process.argv.find((a) => a.startsWith('--smoke='));
if (smoke) {
  app.whenReady().then(() => {
    const out = smoke.slice('--smoke='.length);
    const tick = setInterval(async () => {
      if (!win || !serverUrl || !win.webContents.getURL().startsWith(serverUrl)) return;
      clearInterval(tick);
      await new Promise((r) => setTimeout(r, 6000));
      let result = 'no screenshot (the window was not visible)';
      try {
        win.show();
        win.moveTop();
        // capturePage never settles for a covered window, so do not wait on it forever.
        const image = await Promise.race([win.webContents.capturePage(), new Promise((r) => setTimeout(() => r(null), 8000))]);
        if (image) {
          fs.writeFileSync(out, image.toPNG());
          result = `screenshot ${out}`;
        }
      } catch (err) {
        result = `screenshot failed: ${err.message}`;
      }
      const b = win.getBounds();
      const health = await getJson(`${serverUrl}/api/health`, 4000);
      const dirs = await getJson(`${serverUrl}/api/fs/dirs?path=${encodeURIComponent('C:/xampp/htd')}`, 4000);
      note('smoke: folders matching C:/xampp/htd ->', dirs ? (dirs.dirs || []).join(', ') : 'no answer');
      note('smoke:', win.webContents.getURL(), server ? 'own server' : 'attached', `${b.width}x${b.height}`, result, '| engine', health ? `${health.version} managed=${health.managed}` : 'no answer', failedUpdate ? `| rolled back ${failedUpdate.version}` : '');
      console.log('smoke:', result);
      closeConfirmed = true;
      app.quit();
    }, 500);
  });
}
