// Desktop bridge for the web layer: native notifications + version/platform.
// The web app feature-detects window.OBBDesktop (see src/system-notify.mjs).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('OBBDesktop', {
  platform: process.platform,
  notify: (payload) => ipcRenderer.send('obb:notify', payload),
});
