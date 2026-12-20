/* SIGNALKEY desktop shell — Electron main process.
   Spawns the bundled Python analysis server, opens a kiosk-ish window, cleans up on exit.
   DDC model + weights are bundled in server/ddc_onset; only torch/numpy are required. */
const { app, BrowserWindow, dialog } = require('electron');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

let serverProc = null;
let win = null;

const PORT = process.env.PULSE_PORT || '8765';
const URL = `http://127.0.0.1:${PORT}/`;

// Candidate Python interpreters with torch/numpy installed. The DDC model and
// weights are bundled in server/ddc_onset, so no external package is needed.
function bundledBin() {
  return path.join(process.resourcesPath || '', 'runtime', 'bin');
}

function findPython() {
  const appdata = process.env.APPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Roaming');
  const candidates = [
    process.env.PULSE_PYTHON,
    path.join(bundledBin(), 'python.exe'), // self-contained runtime
    path.join(process.resourcesPath || '', 'python', 'python.exe'),
    // Common RPE / VibePhi runtime location (auto-detected, no hardcoded user).
    appdata && path.join(appdata, 'rpe-next-desktop', 'audio-onsets', 'runtime', 'Scripts', 'python.exe'),
    'python',
    'python3',
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      if (c.includes('/') || c.includes('\\')) {
        if (fs.existsSync(c)) return c;
      } else {
        // bare command: assume PATH works
        return c;
      }
    } catch (_) {}
  }
  return candidates[candidates.length - 1];
}

// server code lives in asar.unpacked (see package.json asarUnpack)
function serverScript() {
  const inAsar = path.join(app.getAppPath(), 'server', 'server.py');
  const unpacked = inAsar.replace('app.asar', 'app.asar.unpacked');
  return fs.existsSync(unpacked) ? unpacked : inAsar;
}

function startServer() {
  const py = findPython();
  const script = serverScript();
  // Fixed path under AppData so the web version, desktop version, and manual
  // migration all share one known location (app.getPath('userData') appends the
  // app name and had caused a silent split into an empty data directory).
  const dataDir = path.join(app.getPath('appData'), 'pulseforge-data');
  fs.mkdirSync(dataDir, { recursive: true });
  // Add bundled runtime/bin to PATH so ffmpeg/ffprobe are found without install.
  const env = { ...process.env, PULSE_PORT: PORT, PULSE_DATA: dataDir,
    PATH: bundledBin() + path.delimiter + (process.env.PATH || '') };
  serverProc = spawn(py, [script], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  serverProc.stdout.on('data', (d) => process.stdout.write(`[server] ${d}`));
  serverProc.stderr.on('data', (d) => process.stderr.write(`[server:err] ${d}`));
  serverProc.on('error', (err) => {
    dialog.showErrorBox('PulseForge', `无法启动分析服务：${err.message}\nPython: ${py}`);
  });
}

async function waitForServer(timeoutMs = 15000) {
  const http = require('http');
  const start = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      const req = http.get(`${URL}api/health`, (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      });
      req.on('error', () => {
        if (Date.now() - start > timeoutMs) resolve(false);
        else setTimeout(tick, 250);
      });
      req.setTimeout(1000, () => req.destroy());
    };
    tick();
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#080a0a',
    title: 'PULSE//FORGE',
    webPreferences: { nodeIntegration: false, contextIsolation: true },
    show: false,
  });
  win.setMenuBarVisibility(false);
  win.loadURL(URL);
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => { win = null; });
}

app.whenReady().then(async () => {
  startServer();
  const ok = await waitForServer();
  if (!ok) dialog.showErrorBox('PulseForge', '分析服务未能启动。请确认 Python 环境包含 torch/ddc_onset/scipy。');
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => {
  if (serverProc) { try { serverProc.kill(); } catch (_) {} }
  if (process.platform !== 'darwin') app.quit();
});
app.on('before-quit', () => {
  if (serverProc) { try { serverProc.kill(); } catch (_) {} }
});
