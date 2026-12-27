// 用途：O-25——手机拉到云端收件箱后，出卡成功/失败都要回报云端（失败不再悄悄确认掉），可重试的失败留在队列里。
import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
const { CloudSync } = await import('../src/cloud-sync.mjs');

function fakeKernel(toolImpl) {
  return {
    call(method, args) {
      if (method === 'sync.preparePush') return { ops: [], books: [{ id: 'b1' }], cursors: { b1: 0 } };
      if (method === 'sync.exportSnapshot') return { snapshot: true };
      if (method === 'backup.bookSlice') return { bytesBase64: 'AAEC' };
      if (method === 'tools.call') return toolImpl(args);
      return {};
    },
  };
}

test('收件箱：成功回报卡片 id，内核拒绝记为失败（不重试），内核异常记为可重试；全部带结果回报', async () => {
  const acks = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const json = (data) => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => data });
    if (u.endsWith('/v1/books')) return json({ books: [{ bookId: 'b1', hasSnapshot: true, snapshotSeq: 0 }] });
    if (u.includes('/v1/sync/pull')) return json({ headSeq: 0, ops: [], hasMore: false });
    if (u.endsWith('/mcp-inbox')) return json({ items: [
      { id: 'i1', tool: 'propose_expense', args: { n: 1 }, clientId: 'c' },
      { id: 'i2', tool: 'close_period', args: { n: 2 }, clientId: 'c' },
      { id: 'i3', tool: 'propose_expense', args: { n: 3 }, clientId: 'c' },
    ] });
    if (u.endsWith('/mcp-inbox/ack')) { acks.push(JSON.parse(init.body)); return json({ ok: true }); }
    return json({ ok: true });
  };
  try {
    const k = fakeKernel(({ arguments: a }) => {
      if (a.n === 1) return { proposalId: 'p1' };
      if (a.n === 2) throw Object.assign(new Error('期间已关账'), { code: 'PERIOD_LOCKED' });
      throw new Error('kernel not ready');
    });
    const cs = new CloudSync({ kernel: k, bookId: 'b1', capsules: [] });
    cs.baseUrl = 'https://x.test';
    cs.token = 'tok';
    const r = await cs.syncOnce();
    assert.equal(r.inbox, 1);
    assert.equal(r.inboxErrors.length, 2);
    assert.equal(acks.length, 1);
    assert.deepEqual(acks[0].ids, ['i1', 'i2', 'i3']);
    const by = Object.fromEntries(acks[0].results.map((x) => [x.id, x]));
    assert.deepEqual([by.i1.outcome, by.i1.proposalId], ['staged', 'p1']);
    assert.deepEqual([by.i2.outcome, by.i2.retryable, by.i2.errorCode], ['failed', false, 'PERIOD_LOCKED']);
    assert.deepEqual([by.i3.outcome, by.i3.retryable], ['failed', true]);
  } finally {
    globalThis.fetch = realFetch;
  }
});
