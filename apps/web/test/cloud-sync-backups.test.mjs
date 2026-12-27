// 用途：P0-2——syncOnce 刷全部账本的云备份（不只当前打开的），内容没变跳过、
// 别的设备覆盖过云端旧备份时重传自愈、逐本失败不拖垮整轮且下一轮重试、
// 当前账本备份失败仍照旧抛出。外部 AI / 会计读的是备份，只刷当前账本会读到旧账。
import test from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
const { CloudSync } = await import('../src/cloud-sync.mjs');

const b64 = (s) => Buffer.from(s).toString('base64');
async function shaHex(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// 三本账：b1 当前打开、b2 同步账本、b3 仅在本机（绝不能上传）。
function setup({ cloudBackupSha = {}, failPut = new Set() } = {}) {
  const slices = { b1: 'slice-b1-v1', b2: 'slice-b2-v1', b3: 'slice-b3' };
  const cursors = { b1: 5, b2: 9, b3: 0 };
  const kernel = {
    call(method, args = {}) {
      if (method === 'sync.preparePush') {
        const all = [
          { id: 'b1', name: '一', localOnly: false },
          { id: 'b2', name: '二', localOnly: false },
          { id: 'b3', name: '三', localOnly: true },
        ];
        return { ops: [], cursors, books: args.includeLocalOnly ? all : all.filter((b) => !b.localOnly) };
      }
      if (method === 'backup.bookSlice') return { bytesBase64: b64(slices[args.bookId]), format: 2, scope: 'book' };
      return {};
    },
  };
  const puts = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const json = (data) => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => data });
    if (u.endsWith('/v1/sync/push')) return json({ ok: true, acked: [], headSeqs: {} });
    if (u.endsWith('/v1/books')) {
      return json({ ok: true, books: ['b1', 'b2'].map((id) => ({
        bookId: id, name: id, country: 'CA', currency: 'CAD', headSeq: cursors[id],
        snapshotSeq: cursors[id], hasSnapshot: true, updatedAt: 1,
        backupSha256: cloudBackupSha[id] ?? null, backupAt: cloudBackupSha[id] ? 1 : null,
      })) });
    }
    if (u.includes('/v1/sync/pull')) {
      const id = new URL(u).searchParams.get('bookId');
      return json({ ok: true, bookId: id, headSeq: cursors[id] ?? 0, cloudHeadSeq: cursors[id] ?? 0, hasMore: false, snapshot: null, ops: [] });
    }
    if (u.includes('/mcp-inbox')) return json({ items: [] });
    const m = u.match(/\/v1\/books\/([^/]+)\/db$/);
    if (m && init.method === 'PUT') {
      const id = decodeURIComponent(m[1]);
      puts.push({ id, seq: init.headers['X-OBB-Backup-Seq'], sha: init.headers['X-Content-Sha256'] });
      if (failPut.has(id)) {
        return { ok: false, status: 502, headers: { get: () => 'application/json' }, json: async () => ({ error: 'upstream down' }) };
      }
      cloudBackupSha[id] = init.headers['X-Content-Sha256'];
      return json({ ok: true, bookId: id, sha256: init.headers['X-Content-Sha256'], updatedAt: Date.now(), seq: Number(init.headers['X-OBB-Backup-Seq']) });
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  const cs = new CloudSync({ kernel, bookId: 'b1', capsules: [] });
  cs.baseUrl = 'https://x.test';
  cs.token = 'tok';
  cs.email = 'owner@example.com';
  return { cs, puts, slices, cloudBackupSha, failPut };
}

test('syncOnce 刷全部同步账本的备份（带各自 seq），仅在本机的账本不传', async () => {
  const { cs, puts } = setup();
  const r = await cs.syncOnce();
  assert.deepEqual(puts.map((p) => p.id), ['b1', 'b2']);
  assert.deepEqual(puts.map((p) => p.seq), ['5', '9']);
  assert.deepEqual(r.backups.map((b) => [b.bookId, b.skipped, b.seq]), [['b1', false, 5], ['b2', false, 9]]);
  assert.deepEqual(r.backupErrors, []);
});

test('内容没变的非当前账本跳过重传；当前账本照旧每轮传；账本变了就再传', async () => {
  const env = setup();
  await env.cs.syncOnce();
  env.puts.length = 0;
  const r2 = await env.cs.syncOnce();
  assert.deepEqual(env.puts.map((p) => p.id), ['b1']); // b2 云端哈希一致 → 跳过
  assert.equal(r2.backups.find((b) => b.bookId === 'b2').skipped, true);
  env.slices.b2 = 'slice-b2-v2'; // b2 记了一笔
  env.puts.length = 0;
  await env.cs.syncOnce();
  assert.deepEqual(env.puts.map((p) => p.id), ['b1', 'b2']);
});

test('别的设备把云端备份覆盖成旧内容：哈希对不上，重传自愈', async () => {
  const env = setup();
  await env.cs.syncOnce();
  env.cloudBackupSha.b2 = await shaHex('slice-b2-older-from-other-device');
  env.puts.length = 0;
  await env.cs.syncOnce();
  assert.deepEqual(env.puts.map((p) => p.id), ['b1', 'b2']);
});

test('非当前账本备份失败：整轮不抛、记 backupErrors、下一轮重试成功', async () => {
  const env = setup({ failPut: new Set(['b2']) });
  const r = await env.cs.syncOnce();
  assert.equal(r.backupErrors.length, 1);
  assert.match(r.backupErrors[0], /^b2: /);
  assert.deepEqual(r.backups.map((b) => b.bookId), ['b1']);
  env.failPut.delete('b2');
  env.puts.length = 0;
  const r2 = await env.cs.syncOnce();
  assert.deepEqual(env.puts.map((p) => p.id), ['b1', 'b2']); // b2 没被误记为已传，照常重试
  assert.deepEqual(r2.backupErrors, []);
});

test('当前账本备份失败：其它账本照样刷完，然后照旧抛出让界面提示', async () => {
  const env = setup({ failPut: new Set(['b1']) });
  await assert.rejects(env.cs.syncOnce(), /upstream down/);
  assert.deepEqual(env.puts.map((p) => p.id), ['b1', 'b2']);
});
