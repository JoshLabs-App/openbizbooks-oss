// 用途：体检 H2 必改——「仅在本机」的账本（换账号后另存的）绝不能上传备份、绝不能发 MCP 令牌；守卫在 uploadBackup() / mcpToken() 本身，不靠调用方自觉。
import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
const { CloudSync } = await import('../src/cloud-sync.mjs');

function setup({ localOnly = false, preparePushThrows = false } = {}) {
  const calls = [];
  const kernel = {
    call(method, args) {
      calls.push(method);
      if (method === 'sync.preparePush') {
        if (preparePushThrows) throw new Error('kernel not ready');
        return { ops: [], cursors: {}, books: [{ id: 'b1', name: '账', localOnly }] };
      }
      if (method === 'backup.bookSlice') return { bytesBase64: 'AAEC' };
      return {};
    },
  };
  const fetched = [];
  globalThis.fetch = async (url, init = {}) => {
    fetched.push(String(url));
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ ok: true, mcpUrl: 'u', header: 'h', note: 'n' }) };
  };
  const cs = new CloudSync({ kernel, bookId: 'b1', capsules: [] });
  cs.baseUrl = 'https://x.test';
  cs.token = 'tok';
  return { cs, calls, fetched };
}

test('仅在本机的账本：uploadBackup() 自己拒绝，不切片、不联网', async () => {
  const { cs, calls, fetched } = setup({ localOnly: true });
  assert.equal(await cs.uploadBackup(), null);
  assert.deepEqual(fetched, []);
  assert.ok(!calls.includes('backup.bookSlice'));
});

test('仅在本机的账本：mcpToken() 自己拒绝（抛错），不联网', async () => {
  const { cs, fetched } = setup({ localOnly: true });
  await assert.rejects(cs.mcpToken('x'), /仅在本机/);
  assert.deepEqual(fetched, []);
});

test('判断不了账本是不是仅在本机（内核报错）：按「是」处理，宁可不传也不外泄', async () => {
  const a = setup({ preparePushThrows: true });
  assert.equal(await a.cs.uploadBackup(), null);
  assert.deepEqual(a.fetched, []);
  const b = setup({ preparePushThrows: true });
  await assert.rejects(b.cs.mcpToken('x'));
  assert.deepEqual(b.fetched, []);
});

test('同步账本不受影响：uploadBackup() 照常上传，mcpToken() 照常发', async () => {
  const a = setup();
  await a.cs.uploadBackup();
  assert.equal(a.fetched.length, 1);
  assert.match(a.fetched[0], /\/v1\/books\/b1\/db$/);
  const b = setup();
  const r = await b.cs.mcpToken('x');
  assert.equal(r.mcpUrl, 'u');
  assert.match(b.fetched[0], /\/v1\/mcp\/tokens$/);
});
