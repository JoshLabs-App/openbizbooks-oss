// OpenBizBooks desktop shell (Mac/Windows).
// Thin shell over the same web pack: loads https://openbizbooks.com/app.html in a
// persistent session, so login, cloud sync, Service Worker hot updates and the
// offline local ledger behave exactly like the web app. Native parts: system
// notifications bridge, single instance, external links, downloads, auto-update.
const { app, BrowserWindow, Notification, dialog, ipcMain, session, shell } = require('electron');
const path = require('node:path');

const APP_URL = 'https://openbizbooks.com/app.html';
const ALLOWED_HOSTS = new Set(['openbizbooks.com', 'www.openbizbooks.com', 'cloud.openbizbooks.com']);
let win = null;

function isAllowed(url) {
  try { return ALLOWED_HOSTS.has(new URL(url).hostname); } catch { return false; }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 860, minWidth: 900, minHeight: 600,
    title: 'OpenBizBooks',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      partition: 'persist:openbizbooks',
    },
  });
  win.loadURL(APP_URL).catch(() => showOffline());
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowed(url)) { win.loadURL(url); return { action: 'deny' }; }
    shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (!isAllowed(url)) { event.preventDefault(); shell.openExternal(url); }
  });
  win.webContents.on('did-fail-load', (_e, code, _desc, url, isMainFrame) => {
    // Offline: the Service Worker serves the cached pack + local ledger.
    // Only show the retry page when there is no cached pack at all.
    if (isMainFrame && code !== -3 && url.startsWith('https://openbizbooks.com')) showOffline();
  });
  win.on('closed', () => { win = null; });
}

function showOffline() {
  if (!win) return;
  const html = `<!doctype html><meta charset="utf-8"><title>OpenBizBooks</title>
    <body style="font-family:-apple-system,Segoe UI,sans-serif;display:grid;place-items:center;height:100vh;margin:0">
    <div style="text-align:center;max-width:420px;padding:24px">
      <h1>OpenBizBooks</h1>
      <p>Can't reach openbizbooks.com yet. Your ledger stays safe on this computer.
      Check the connection, then retry — after the first successful load the app also works offline.</p>
      <p>暂时连不上 openbizbooks.com。账本在本机安全无恙；检查网络后重试。首次成功加载后，断网也能用。</p>
      <button style="font-size:16px;padding:10px 22px" onclick="location.href='${APP_URL}'">Retry / 重试</button>
    </div></body>`;
  win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
}

// Native system notifications from the web layer (system-notify.mjs bridge).
ipcMain.on('obb:notify', (_event, payload = {}) => {
  if (!Notification.isSupported()) return;
  const n = new Notification({
    title: String(payload.title || 'OpenBizBooks'),
    body: String(payload.body || ''),
  });
  n.on('click', () => {
    if (!win) createWindow();
    if (win.isMinimized()) win.restore();
    win.focus();
    const url = String(payload.url || '');
    if (url.startsWith('/')) win.loadURL(`https://openbizbooks.com${url}`);
    else if (isAllowed(url)) win.loadURL(url);
  });
  n.show();
});

// Fully automatic updates: check on launch + every 6 hours, download in the
// background, ask once to restart. Users never hunt for an installer.
function setupAutoUpdate() {
  if (!app.isPackaged) return;
  let autoUpdater;
  try { ({ autoUpdater } = require('electron-updater')); } catch { return; }
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('update-downloaded', async (info) => {
    const { response } = await dialog.showMessageBox({
      type: 'info',
      title: 'OpenBizBooks update ready',
      message: `Version ${info.version} is downloaded. Restart now to finish updating?`,
      detail: 'Your books and sign-in stay as they are. / 新版本已下载，重启即可完成更新，账本与登录不受影响。',
      buttons: ['Restart now / 现在重启', 'Later / 稍后'],
      defaultId: 0,
    });
    if (response === 0) autoUpdater.quitAndInstall();
  });
  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  check();
  setInterval(check, 6 * 3600 * 1000);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });
  app.whenReady().then(() => {
    // Notifications allowed; camera/mic/location denied by default in the shell.
    session.fromPartition('persist:openbizbooks').setPermissionRequestHandler((_wc, permission, cb) => {
      cb(permission === 'notifications');
    });
    createWindow();
    setupAutoUpdate();
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}
