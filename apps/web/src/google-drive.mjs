// 用途：小票原图直连老板自有 Google Drive（仅用 drive.file 非敏感权限上传至 OpenBizBooks/Receipts）。
// Receipt originals → the owner's own Google Drive (drive.file scope: this app can only see the
// files it created). Google Cloud project `openbizbooks` (D-21). Web uses the Google Identity
// Services token popup (client id only, no secret). Embedded WebViews (iOS / Android shells) are
// blocked by Google for OAuth; they authorise natively and pass a token in via `setAccessToken`.
//
// Usage:
//   const drive = new GoogleDrive();
//   await drive.connect();                                  // popup on first use
//   const { id, webViewLink } = await drive.uploadReceipt(blob, { name: 'R-2026-11-20.jpg' });
//   → pass `id` as drive_file_id to propose_expense; kernel `drive.recordFileId` keeps the index.

export const OBB_GOOGLE_WEB_CLIENT_ID = '765649870515-lepj1u1pn2ncmu5fc84rkdh1pvtggddq.apps.googleusercontent.com';
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const FOLDER_PATH = ['OpenBizBooks', 'Receipts'];
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

function store(key, val) {
  try { val === null ? localStorage.removeItem(key) : localStorage.setItem(key, val); } catch { /* private mode */ }
}
function load(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function storeSession(key, val) {
  try { val === null ? sessionStorage.removeItem(key) : sessionStorage.setItem(key, val); } catch { /* private mode */ }
}
function loadSession(key) {
  try { return sessionStorage.getItem(key); } catch { return null; }
}

export class GoogleDrive {
  constructor({ clientId = OBB_GOOGLE_WEB_CLIENT_ID, fetchImpl, gis } = {}) {
    this.clientId = clientId;
    this.fetch = fetchImpl || ((...a) => fetch(...a));
    this.gis = gis || null; // injectable for tests
    this.persistSession = !gis && !fetchImpl;
    this.token = this.persistSession ? loadSession('obb_drive_token') : null;
    this.expiresAt = this.persistSession ? Number(loadSession('obb_drive_exp') || 0) : 0;
    this.folderId = load('obb_drive_folder_id');
  }

  get connected() {
    return !!this.token && Date.now() < this.expiresAt - 60_000;
  }

  get everConnected() {
    return this.connected || load('obb_drive_linked') === '1';
  }

  /** Native shells hand over a token obtained via ASWebAuthenticationSession / Custom Tabs. */
  setAccessToken(token, expiresInSec = 3600) {
    this.token = token;
    this.expiresAt = Date.now() + expiresInSec * 1000;
    if (this.persistSession) {
      storeSession('obb_drive_token', token);
      storeSession('obb_drive_exp', String(this.expiresAt));
      store('obb_drive_linked', '1');
    }
  }

  disconnect() {
    if (this.token && this.gis?.accounts?.oauth2?.revoke) this.gis.accounts.oauth2.revoke(this.token, () => {});
    this.token = null;
    this.expiresAt = 0;
    if (this.persistSession) {
      storeSession('obb_drive_token', null);
      storeSession('obb_drive_exp', null);
    }
  }

  async #loadGis() {
    if (this.gis) return this.gis;
    if (window.google?.accounts?.oauth2) return (this.gis = window.google);
    await new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client';
      s.async = true;
      s.onload = resolve;
      s.onerror = () => reject(new Error('Google 登录组件加载失败（离线或被拦截）'));
      document.head.appendChild(s);
    });
    return (this.gis = window.google);
  }

  /** Opens the consent popup if needed. Must be called from a user gesture (click). */
  async connect({ prompt = '' } = {}) {
    if (this.connected) return true;
    const gis = await this.#loadGis();
    const resp = await new Promise((resolve, reject) => {
      const client = gis.accounts.oauth2.initTokenClient({
        client_id: this.clientId,
        scope: DRIVE_SCOPE,
        prompt,
        callback: (r) => (r.error ? reject(Object.assign(new Error(r.error_description || r.error), { code: r.error })) : resolve(r)),
        error_callback: (e) => reject(Object.assign(new Error(e?.message || e?.type || 'popup closed'), { code: e?.type || 'popup_closed' })),
      });
      client.requestAccessToken();
    });
    if (!gis.accounts.oauth2.hasGrantedAllScopes(resp, DRIVE_SCOPE)) {
      throw Object.assign(new Error('没有勾选「查看、编辑 OpenBizBooks 建立的 Drive 文件」，小票无法存进 Drive。'), { code: 'SCOPE_DENIED' });
    }
    this.setAccessToken(resp.access_token, Number(resp.expires_in || 3600));
    return true;
  }

  async #api(url, init = {}) {
    if (!this.connected) throw Object.assign(new Error('还没连接 Google Drive'), { code: 'DRIVE_NOT_CONNECTED' });
    const res = await this.fetch(url, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${this.token}` } });
    if (res.status === 401) { this.token = null; throw Object.assign(new Error('Google 授权已过期，请重新连接'), { code: 'DRIVE_AUTH_EXPIRED' }); }
    if (!res.ok) throw Object.assign(new Error(`Drive 请求失败（${res.status}）`), { code: 'DRIVE_HTTP', status: res.status });
    return res.json();
  }

  async #findOrCreateFolder(name, parentId) {
    const q = `name = '${name.replace(/'/g, "\\'")}' and mimeType = '${FOLDER_MIME}' and '${parentId}' in parents and trashed = false`;
    const found = await this.#api(`${API}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&spaces=drive`);
    if (found.files?.length) return found.files[0].id;
    const made = await this.#api(`${API}/files?fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parentId] }),
    });
    return made.id;
  }

  /** `OpenBizBooks/Receipts` in the owner's Drive (created once, id cached). */
  async receiptsFolder() {
    if (this.folderId) {
      try {
        const f = await this.#api(`${API}/files/${this.folderId}?fields=id,trashed`);
        if (!f.trashed) return this.folderId;
      } catch (e) {
        if (e.code !== 'DRIVE_HTTP') throw e;
      }
    }
    let parent = 'root';
    for (const name of FOLDER_PATH) parent = await this.#findOrCreateFolder(name, parent);
    this.folderId = parent;
    store('obb_drive_folder_id', parent);
    return parent;
  }

  /** Uploads one receipt image; returns { id, name, webViewLink }. */
  async uploadReceipt(blob, { name, description = '' } = {}) {
    const folder = await this.receiptsFolder();
    const meta = { name: name || `receipt-${new Date().toISOString().replace(/[:.]/g, '-')}.jpg`, parents: [folder], description };
    const boundary = `obb${Math.random().toString(36).slice(2)}`;
    const body = new Blob([
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`,
      `--${boundary}\r\nContent-Type: ${blob.type || 'image/jpeg'}\r\n\r\n`,
      blob,
      `\r\n--${boundary}--`,
    ]);
    return this.#api(`${UPLOAD}?uploadType=multipart&fields=id,name,webViewLink`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body,
    });
  }

  static viewUrl(fileId) {
    return `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/view`;
  }
}
