// Feedback Illuminator — Electron main process
// Freeman Creative · 2026

const { app, BrowserWindow, ipcMain, shell, Menu, session, systemPreferences } = require('electron');
const path = require('path');
const { ConsoleLink } = require('./console');

const isMac = process.platform === 'darwin';
let win = null;

function createWindow() {
  win = new BrowserWindow({
    width: 1400,
    height: 880,
    minWidth: 1080,
    minHeight: 680,
    backgroundColor: '#121212',
    title: 'Feedback Illuminator',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    titleBarStyle: isMac ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false, // keep listening when the window is behind others
    },
  });
  win.loadFile(path.join(__dirname, 'src', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

function buildMenu() {
  const send = (ch) => () => win && win.webContents.send(ch);
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(isMac ? [{ role: 'appMenu' }] : []),
      { label: 'File', submenu: [isMac ? { role: 'close' } : { role: 'quit' }] },
      { role: 'editMenu' },
      {
        label: 'View',
        submenu: [
          { label: 'Feedback', accelerator: 'CmdOrCtrl+1', click: send('menu:tab-feedback') },
          { label: 'Auto-EQ', accelerator: 'CmdOrCtrl+2', click: send('menu:tab-autoeq') },
          { label: 'Signal Generator', accelerator: 'CmdOrCtrl+3', click: send('menu:tab-gen') },
          { label: 'Console', accelerator: 'CmdOrCtrl+4', click: send('menu:tab-console') },
          { type: 'separator' },
          { role: 'reload' },
          { role: 'toggleDevTools' },
          { type: 'separator' },
          { role: 'resetZoom' },
          { role: 'zoomIn' },
          { role: 'zoomOut' },
          { type: 'separator' },
          { role: 'togglefullscreen' },
        ],
      },
      { role: 'windowMenu' },
    ])
  );
}

app.whenReady().then(() => {
  // Audio input (the mixer feed / measurement mic) and output selection (where the test signal plays)
  const allowed = new Set(['media', 'speaker-selection']);
  session.defaultSession.setPermissionRequestHandler(async (_wc, perm, cb) => {
    if (!allowed.has(perm)) return cb(false);
    if (perm === 'media' && isMac) {
      try {
        if (systemPreferences.getMediaAccessStatus('microphone') !== 'granted') return cb(await systemPreferences.askForMediaAccess('microphone'));
      } catch {}
    }
    cb(true);
  });
  session.defaultSession.setPermissionCheckHandler((_wc, perm) => allowed.has(perm));
  buildMenu();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (!isMac) app.quit();
});

ipcMain.handle('app:info', () => ({ platform: process.platform, version: app.getVersion() }));
ipcMain.handle('shell:open-external', (_e, url) => {
  if (/^https?:\/\//.test(String(url))) shell.openExternal(url);
});

// ───────── Sound console (X32 / M32 / X Air) ─────────
const desk = new ConsoleLink({
  onEvent: (ev) => {
    if (win && !win.isDestroyed()) win.webContents.send('console:event', ev);
  },
});
ipcMain.handle('console:connect', (_e, { board, ip }) => desk.connect(board, ip));
ipcMain.handle('console:disconnect', () => {
  desk.disconnect();
  return desk.status();
});
ipcMain.handle('console:status', () => desk.status());
ipcMain.handle('console:discover', () => desk.discover());
ipcMain.handle('console:eq-set', (_e, target, band, p) => desk.setEqBand(target, band, p));
ipcMain.handle('console:eq-clear', (_e, target, band) => desk.clearEqBand(target, band));
ipcMain.handle('console:eq-read', (_e, target, bands) => desk.readEq(target, bands));
ipcMain.handle('console:eq-restore', (_e, target, b) => desk.restoreEqBand(target, b));
ipcMain.handle('console:bus-names', () => desk.queryBusNames());

app.on('will-quit', () => desk.close());
