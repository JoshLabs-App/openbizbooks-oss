import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GoogleDrive, DRIVE_SCOPE, OBB_GOOGLE_WEB_CLIENT_ID } from '../src/google-drive.mjs';

function fakeGis({ grant = true, error = null } = {}) {
  const calls = [];
  return {
    calls,
    accounts: {
      oauth2: {
        initTokenClient(cfg) {
          calls.push(cfg);
          return {
            requestAccessToken() {
              if (error) cfg.error_callback({ type: error });
              else cfg.callback({ access_token: 'tok-1', expires_in: 3599, scope: grant ? DRIVE_SCOPE : 'openid' });
            },
          };
        },
        hasGrantedAllScopes: (r, s) => r.scope.split(' ').includes(s),
        revoke: (t, cb) => cb(),
      },
    },
  };
}

function fakeDrive() {
  const files = new Map();
  let n = 0;
  const reqs = [];
  const fetchImpl = async (url, init = {}) => {
    reqs.push({ url, init });
    const json = (o, status = 200) => ({ ok: status < 400, status, json: async () => o });
    if (init.headers?.Authorization !== 'Bearer tok-1') return json({}, 401);
    const u = new URL(url);
    if (u.pathname.endsWith('/files') && !u.pathname.includes('upload') && (init.method || 'GET') === 'GET') {
      const q = u.searchParams.get('q');
      const name = q.match(/name = '([^']+)'/)[1];
      const parent = q.match(/'([^']+)' in parents/)[1];
      return json({ files: [...files.values()].filter((f) => f.folder && f.name === name && f.parent === parent) });
    }
    if (u.pathname.endsWith('/files') && init.method === 'POST' && !u.pathname.includes('upload')) {
      const meta = JSON.parse(init.body);
      const id = `folder${++n}`;
      files.set(id, { id, name: meta.name, parent: meta.parents[0], folder: true });
      return json({ id });
    }
    if (u.pathname.includes('/upload/')) {
      const text = await init.body.text();
      const meta = JSON.parse(text.split('\r\n\r\n')[1].split('\r\n')[0]);
      const id = `file${++n}`;
      files.set(id, { id, name: meta.name, parent: meta.parents[0] });
      return json({ id, name: meta.name, webViewLink: `https://drive.google.com/file/d/${id}/view` });
    }
    const m = u.pathname.match(/\/files\/([^/]+)$/);
    if (m) return files.has(m[1]) ? json({ id: m[1], trashed: false }) : json({}, 404);
    return json({}, 404);
  };
  return { files, reqs, fetchImpl };
}

test('connect uses the OpenBizBooks web client with drive.file only', async () => {
  const gis = fakeGis();
  const d = new GoogleDrive({ gis, fetchImpl: fakeDrive().fetchImpl });
  await d.connect();
  assert.equal(gis.calls[0].client_id, OBB_GOOGLE_WEB_CLIENT_ID);
  assert.equal(gis.calls[0].scope, DRIVE_SCOPE);
  assert.equal(d.connected, true);
});

test('upload creates OpenBizBooks/Receipts once and stores the image there', async () => {
  const fake = fakeDrive();
  const d = new GoogleDrive({ gis: fakeGis(), fetchImpl: fake.fetchImpl });
  await d.connect();
  const r1 = await d.uploadReceipt(new Blob(['jpegbytes'], { type: 'image/jpeg' }), { name: 'R-1.jpg' });
  const r2 = await d.uploadReceipt(new Blob(['jpegbytes2'], { type: 'image/jpeg' }), { name: 'R-2.jpg' });
  const folders = [...fake.files.values()].filter((f) => f.folder);
  assert.deepEqual(folders.map((f) => f.name), ['OpenBizBooks', 'Receipts']);
  assert.equal(folders[1].parent, folders[0].id);
  assert.equal(fake.files.get(r1.id).parent, folders[1].id);
  assert.equal(fake.files.get(r2.id).parent, folders[1].id);
  assert.match(r1.webViewLink, /drive\.google\.com/);
  assert.equal(GoogleDrive.viewUrl('abc'), 'https://drive.google.com/file/d/abc/view');
});

test('refused scope, closed popup and expired token are explained', async () => {
  await assert.rejects(new GoogleDrive({ gis: fakeGis({ grant: false }) }).connect(), (e) => e.code === 'SCOPE_DENIED');
  await assert.rejects(new GoogleDrive({ gis: fakeGis({ error: 'popup_closed' }) }).connect(), (e) => e.code === 'popup_closed');
  const d = new GoogleDrive({ gis: fakeGis(), fetchImpl: fakeDrive().fetchImpl });
  await assert.rejects(d.uploadReceipt(new Blob(['x'])), (e) => e.code === 'DRIVE_NOT_CONNECTED');
  d.setAccessToken('stale', 3600);
  await assert.rejects(d.uploadReceipt(new Blob(['x'])), (e) => e.code === 'DRIVE_AUTH_EXPIRED');
  assert.equal(d.connected, false);
});
