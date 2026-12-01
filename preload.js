// Feedback Illuminator — safe bridge between the window and the system
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('fc', {
  isDesktop: true,
  info: () => ipcRenderer.invoke('app:info'),
  openExternal: (url) => ipcRenderer.invoke('shell:open-external', url),

  consoleConnect: (board, ip) => ipcRenderer.invoke('console:connect', { board, ip }),
  consoleDisconnect: () => ipcRenderer.invoke('console:disconnect'),
  consoleStatus: () => ipcRenderer.invoke('console:status'),
  consoleDiscover: () => ipcRenderer.invoke('console:discover'),
  eqSet: (target, band, p) => ipcRenderer.invoke('console:eq-set', target, band, p),
  eqClear: (target, band) => ipcRenderer.invoke('console:eq-clear', target, band),
  eqRead: (target, bands) => ipcRenderer.invoke('console:eq-read', target, bands),
  eqRestore: (target, b) => ipcRenderer.invoke('console:eq-restore', target, b),
  busNames: () => ipcRenderer.invoke('console:bus-names'),

  on: (channel, fn) => {
    const allowed = ['console:event', 'menu:tab-feedback', 'menu:tab-autoeq', 'menu:tab-gen', 'menu:tab-console'];
    if (!allowed.includes(channel)) return;
    ipcRenderer.on(channel, (_e, ...args) => fn(...args));
  },
});
