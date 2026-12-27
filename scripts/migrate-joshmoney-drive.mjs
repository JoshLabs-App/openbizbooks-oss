// 用途：JoshMoney 只读 Drive 客户端、OpenBizBooks Drive 客户端与本地回环 OAuth 授权辅助。

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const DEFAULT_OBB_OAUTH_PATHS = [
  '/Users/joshua/Desktop/APP/00/openbizbooks/google-oauth.json',
  resolve(dirname(fileURLToPath(import.meta.url)), '../../00/openbizbooks/google-oauth.json'),
];

export const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const DRIVE_READONLY_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';

function escapeQueryValue(s) {
  return String(s || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * Strictly read-only Google Drive client for the JoshMoney project.
 * Only GET requests are permitted; any non-GET attempt throws immediately.
 */
export function createReadOnlyJmDriveClient({ token, fetchImpl = fetch } = {}) {
  if (!token) throw new Error('缺少 JoshMoney Google Drive 访问令牌（--jm-token 或 --oauth）');

  async function apiGet(url) {
    const method = 'GET';
    if (method !== 'GET') throw new Error('JM_READ_ONLY_VIOLATION');
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`JoshMoney Drive GET 失败 (${res.status}): ${body.slice(0, 200)}`);
    }
    return res;
  }

  async function findFolder(name, parentId = 'root') {
    const q = `name = '${escapeQueryValue(name)}' and mimeType = '${FOLDER_MIME}' and '${escapeQueryValue(parentId)}' in parents and trashed = false`;
    const url = `${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&spaces=drive&pageSize=10`;
    const res = await apiGet(url);
    const data = await res.json();
    return data.files?.[0]?.id || null;
  }

  async function walkFolder(folderId, prefix = '') {
    const files = [];
    const queue = [{ id: folderId, prefix }];
    while (queue.length) {
      const cur = queue.shift();
      let pageToken = '';
      do {
        const q = `'${escapeQueryValue(cur.id)}' in parents and trashed = false`;
        const page = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
        const url = `${DRIVE_API}/files?q=${encodeURIComponent(q)}&spaces=drive&fields=nextPageToken,files(id,name,mimeType,size,md5Checksum,parents)&pageSize=200${page}`;
        const res = await apiGet(url);
        const data = await res.json();
        for (const f of data.files || []) {
          const relPath = cur.prefix ? `${cur.prefix}/${f.name}` : f.name;
          if (f.mimeType === FOLDER_MIME) {
            queue.push({ id: f.id, prefix: relPath });
          } else {
            files.push({
              id: f.id,
              name: f.name,
              mimeType: f.mimeType || 'image/jpeg',
              size: Number(f.size || 0),
              md5Checksum: f.md5Checksum || '',
              path: relPath,
            });
          }
        }
        pageToken = data.nextPageToken || '';
      } while (pageToken);
    }
    return files;
  }

  return {
    async listReceipts({ rootFolder = 'JoshMoney', subFolder = 'Receipts' } = {}) {
      let parentId = 'root';
      if (rootFolder) {
        const appId = await findFolder(rootFolder, 'root');
        if (!appId) return { folderId: null, folderPath: `${rootFolder}/${subFolder}`, files: [] };
        parentId = appId;
      }
      const receiptsId = subFolder ? await findFolder(subFolder, parentId) : parentId;
      if (!receiptsId) {
        return { folderId: null, folderPath: rootFolder ? `${rootFolder}/${subFolder}` : subFolder, files: [] };
      }
      const files = await walkFolder(receiptsId, rootFolder ? `${rootFolder}/${subFolder}` : subFolder);
      return { folderId: receiptsId, folderPath: rootFolder ? `${rootFolder}/${subFolder}` : subFolder, files };
    },
    async downloadFile(fileId) {
      const url = `${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media`;
      const res = await apiGet(url);
      const ab = await res.arrayBuffer();
      const contentType = res.headers?.get?.('content-type') || 'image/jpeg';
      return { bytes: new Uint8Array(ab), contentType };
    },
  };
}

/**
 * OpenBizBooks Google Drive client (drive.file scope only; writes only to OpenBizBooks/Receipts).
 */
export function createObbDriveClient({ token, fetchImpl = fetch } = {}) {
  if (!token) throw new Error('缺少 OpenBizBooks Google Drive 访问令牌（--obb-token 或 --oauth）');

  async function apiJson(url, init = {}) {
    const res = await fetchImpl(url, {
      ...init,
      headers: { ...(init.headers || {}), Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`OpenBizBooks Drive 请求失败 (${res.status}): ${body.slice(0, 200)}`);
    }
    return res.json();
  }

  async function findFolder(name, parentId = 'root') {
    const q = `name = '${escapeQueryValue(name)}' and mimeType = '${FOLDER_MIME}' and '${escapeQueryValue(parentId)}' in parents and trashed = false`;
    const data = await apiJson(`${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&spaces=drive&pageSize=10`);
    return data.files?.[0]?.id || null;
  }

  async function findOrCreateFolder(name, parentId = 'root') {
    const existing = await findFolder(name, parentId);
    if (existing) return existing;
    const made = await apiJson(`${DRIVE_API}/files?fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parentId] }),
    });
    return made.id;
  }

  return {
    async findReceiptsFolder() {
      const appId = await findFolder('OpenBizBooks', 'root');
      if (!appId) return null;
      return findFolder('Receipts', appId);
    },
    async ensureReceiptsFolder() {
      const appId = await findOrCreateFolder('OpenBizBooks', 'root');
      return findOrCreateFolder('Receipts', appId);
    },
    async listExistingReceipts() {
      const folderId = await this.findReceiptsFolder();
      if (!folderId) return [];
      const out = [];
      let pageToken = '';
      do {
        const q = `'${escapeQueryValue(folderId)}' in parents and mimeType != '${FOLDER_MIME}' and trashed = false`;
        const page = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
        const data = await apiJson(`${DRIVE_API}/files?q=${encodeURIComponent(q)}&spaces=drive&fields=nextPageToken,files(id,name,size,md5Checksum)&pageSize=200${page}`);
        for (const f of data.files || []) out.push(f);
        pageToken = data.nextPageToken || '';
      } while (pageToken);
      return out;
    },
    async uploadReceipt({ folderId, name, bytes, mimeType = 'image/jpeg', description = 'Migrated from JoshMoney Receipts' }) {
      const targetFolder = folderId || (await this.ensureReceiptsFolder());
      const meta = { name, parents: [targetFolder], description };
      const boundary = `obb_mig_${randomBytes(8).toString('hex')}`;
      const head = Buffer.from(
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`
        + `--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
        'utf8',
      );
      const tail = Buffer.from(`\r\n--${boundary}--`, 'utf8');
      const body = Buffer.concat([head, Buffer.from(bytes), tail]);
      return apiJson(`${DRIVE_UPLOAD}?uploadType=multipart&fields=id,name,webViewLink`, {
        method: 'POST',
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
        body,
      });
    },
  };
}

export function loadOpenBizBooksOAuthConfig(customPath) {
  const candidates = customPath ? [customPath] : DEFAULT_OBB_OAUTH_PATHS;
  for (const p of candidates) {
    if (p && existsSync(p)) {
      const json = JSON.parse(readFileSync(p, 'utf8'));
      return {
        path: p,
        projectId: json.projectId || 'openbizbooks',
        webClientId: json.clients?.web?.clientId || '',
        scopes: json.scopes || [DRIVE_FILE_SCOPE],
      };
    }
  }
  return {
    path: null,
    projectId: 'openbizbooks',
    webClientId: '765649870515-lepj1u1pn2ncmu5fc84rkdh1pvtggddq.apps.googleusercontent.com',
    scopes: [DRIVE_FILE_SCOPE],
  };
}

function tryOpenBrowser(url) {
  try {
    const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
    const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.unref();
  } catch {
    // user can always copy-paste the printed URL
  }
}

/**
 * Local loopback OAuth helper:
 * - For OpenBizBooks web client (GIS token flow on http://127.0.0.1:8791), serves a tiny local
 *   HTML page that launches Google Identity Services and posts the access_token back.
 * - For Desktop/OAuth code+PKCE clients (`clientSecret` or `mode === 'code'`), runs standard
 *   authorization_code + PKCE loopback exchange on `http://127.0.0.1:<port>/oauth2callback`.
 */
export async function runLocalLoopbackOAuth({
  label,
  clientId,
  clientSecret = '',
  scope = DRIVE_FILE_SCOPE,
  port = 8791,
  mode = 'auto',
}) {
  if (!clientId) throw new Error(`${label} 缺少 clientId`);
  const useGis = mode === 'gis' || (mode === 'auto' && !clientSecret);

  if (useGis) {
    return new Promise((resolveToken, rejectToken) => {
      const server = createServer((req, res) => {
        const u = new URL(req.url, `http://127.0.0.1:${port}`);
        if (req.method === 'GET' && u.pathname === '/') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>${label} 授权</title>
            <script src="https://accounts.google.com/gsi/client" async defer></script></head>
            <body style="font-family:system-ui;max-width:520px;margin:40px auto;padding:20px;">
              <h2>${label}</h2>
              <p>点击下方按钮完成 Google Drive 授权（范围：<code>${scope}</code>）。</p>
              <button id="go" style="padding:12px 18px;font-size:15px;border-radius:8px;border:0;background:#0f766e;color:#fff;cursor:pointer;">开始授权</button>
              <pre id="msg" style="margin-top:16px;color:#475569;"></pre>
              <script>
                document.getElementById('go').onclick = () => {
                  const c = google.accounts.oauth2.initTokenClient({
                    client_id: ${JSON.stringify(clientId)},
                    scope: ${JSON.stringify(scope)},
                    callback: async (r) => {
                      if (r.error) { document.getElementById('msg').textContent = r.error_description || r.error; return; }
                      await fetch('/token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(r) });
                      document.getElementById('msg').textContent = '授权成功，可以关闭此页面返回终端。';
                    }
                  });
                  c.requestAccessToken();
                };
              </script>
            </body></html>`);
          return;
        }
        if (req.method === 'POST' && u.pathname === '/token') {
          let body = '';
          req.on('data', (c) => { body += c; });
          req.on('end', () => {
            try {
              const data = JSON.parse(body);
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end('{"ok":true}');
              server.close();
              resolveToken(data.access_token);
            } catch (err) {
              res.writeHead(400);
              res.end('bad json');
              server.close();
              rejectToken(err);
            }
          });
          return;
        }
        res.writeHead(404);
        res.end('Not found');
      });
      server.listen(port, '127.0.0.1', () => {
        const localUrl = `http://127.0.0.1:${port}/`;
        console.log(`\n[${label}] 请在浏览器打开以下本地地址完成授权：\n  ${localUrl}\n`);
        tryOpenBrowser(localUrl);
      });
    });
  }

  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(16).toString('hex');
  const redirectUri = `http://127.0.0.1:${port}/oauth2callback`;

  return new Promise((resolveToken, rejectToken) => {
    const server = createServer(async (req, res) => {
      const u = new URL(req.url, `http://127.0.0.1:${port}`);
      if (u.pathname !== '/oauth2callback') {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const err = u.searchParams.get('error');
      const code = u.searchParams.get('code');
      const gotState = u.searchParams.get('state');
      if (err || !code || gotState !== state) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`授权失败：${err || 'missing code or state mismatch'}`);
        server.close();
        rejectToken(new Error(err || 'OAuth state mismatch'));
        return;
      }
      try {
        const params = new URLSearchParams({
          code,
          client_id: clientId,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code',
          code_verifier: verifier,
        });
        if (clientSecret) params.set('client_secret', clientSecret);
        const tokRes = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: params.toString(),
        });
        const tokJson = await tokRes.json();
        if (!tokRes.ok || !tokJson.access_token) {
          throw new Error(tokJson.error_description || tokJson.error || `token exchange ${tokRes.status}`);
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h3>授权完成，可以关闭此标签页并返回终端。</h3>');
        server.close();
        resolveToken(tokJson.access_token);
      } catch (e) {
        res.writeHead(500);
        res.end(String(e.message));
        server.close();
        rejectToken(e);
      }
    });
    server.listen(port, '127.0.0.1', () => {
      const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      authUrl.searchParams.set('client_id', clientId);
      authUrl.searchParams.set('redirect_uri', redirectUri);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('scope', scope);
      authUrl.searchParams.set('code_challenge', challenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
      authUrl.searchParams.set('access_type', 'offline');
      authUrl.searchParams.set('prompt', 'consent select_account');
      authUrl.searchParams.set('state', state);
      console.log(`\n[${label}] 请在浏览器打开以下地址完成只读/上传授权：\n  ${authUrl.toString()}\n`);
      tryOpenBrowser(authUrl.toString());
    });
  });
}
