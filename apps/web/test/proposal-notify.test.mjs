// P0-4 web 侧：深链解析、跨账本待确认聚合、批准回报队列、跨账本 inbox 拉取与出卡落位。
import test from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
globalThis.window = globalThis;
globalThis.document = undefined;

const { parseConfirmDeepLink, aggregatePending } = await import('../src/proposal-notify.mjs');
const { CloudSync, queueResolution, pendingResolutions, clearResolutions, rememberInboxCard, inboxCardFor } =
  await import('../src/cloud-sync.mjs');

test('深链解析：confirm + book；无 confirm 返回 null', () => {
  assert.deepEqual(parseConfirmDeepLink('?confirm=mi_123&book=second'), { confirm: 'mi_123', bookId: 'second' });
  assert.deepEqual(parseConfirmDeepLink('?confirm=prop_9'), { confirm: 'prop_9', bookId: '' });
  assert.equal(parseConfirmDeepLink('?tab=ledger'), null);
  assert.equal(parseConfirmDeepLink(''), null);
});

test('跨账本聚合：当前账本与其它账本分开，其它带账本名', () => {
  const agg = aggregatePending('b1', [
    { bookId: 'b1', bookName: 'Main', proposals: [{ proposalId: 'p1' }] },
    { bookId: 'b2', bookName: 'Second Co', proposals: [{ proposalId: 'p2' }, { proposalId: 'p3' }] },
    { bookId: 'b3', bookName: 'Empty', proposals: [] },
  ]);
  assert.equal(agg.current.length, 1);
  assert.equal(agg.other.length, 2);
  assert.equal(agg.total, 3);
  assert.equal(agg.other[0].bookName, 'Second Co');
  assert.equal(agg.other[0].bookId, 'b2');
});

test('批准回报队列：入队去重、发送后清除、inbox 映射可查', () => {
  store.clear();
  queueResolution({ bookId: 'b1', proposalId: 'p1', decision: 'approved' });
  queueResolution({ bookId: 'b1', proposalId: 'p1', decision: 'approved' });
  queueResolution({ bookId: 'b2', proposalId: 'p2', decision: 'rejected' });
  assert.equal(pendingResolutions().length, 2);
  clearResolutions([{ bookId: 'b1', proposalId: 'p1' }]);
  assert.deepEqual(pendingResolutions().map((x) => x.proposalId), ['p2']);
  rememberInboxCard('mi_1', 'p9', 'b2');
  assert.deepEqual(inboxCardFor('mi_1'), { proposalId: 'p9', bookId: 'b2', at: inboxCardFor('mi_1').at });
  assert.equal(inboxCardFor('mi_none'), null);
});

test('syncOnce 跨账本拉卡：出卡到各自账本、ack 带 bookId、批准回报补发', async () => {
  store.clear();
  const stagedTo = [];
  const acks = [];
  const resolutionPosts = [];
  const kernel = {
    call(method, args) {
      if (method === 'sync.preparePush') {
        return { ops: [], books: [{ id: 'b1', name: 'Main' }, { id: 'b2', name: 'Second' }], cursors: { b1: 0, b2: 0 } };
      }
      if (method === 'sync.exportSnapshot') return { snapshot: true };
      if (method === 'backup.bookSlice') return { bytesBase64: 'AAEC' };
      if (method === 'tools.call') {
        stagedTo.push({ bookId: args.bookId, tool: args.name });
        return { proposalId: `card-${args.bookId}` };
      }
      return {};
    },
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const json = (data) => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => data });
    if (u.endsWith('/v1/books')) return json({ books: [{ bookId: 'b1', hasSnapshot: true, snapshotSeq: 0 }, { bookId: 'b2', hasSnapshot: true, snapshotSeq: 0 }] });
    if (u.includes('/v1/sync/pull')) return json({ headSeq: 0, ops: [], hasMore: false });
    if (u.endsWith('/v1/mcp-inbox')) {
      return json({ items: [
        { id: 'mi_1', bookId: 'b1', bookName: 'Main', tool: 'propose_expense', args: {}, clientId: 'c' },
        { id: 'mi_2', bookId: 'b2', bookName: 'Second', tool: 'propose_expense', args: {}, clientId: 'c' },
        { id: 'mi_3', bookId: 'b-unknown', bookName: 'Ghost', tool: 'propose_expense', args: {}, clientId: 'c' },
      ] });
    }
    if (u.endsWith('/v1/mcp-inbox/ack')) { acks.push(JSON.parse(init.body)); return json({ ok: true }); }
    if (u.endsWith('/v1/mcp/proposal-resolutions')) { resolutionPosts.push(JSON.parse(init.body)); return json({ ok: true, recorded: 1 }); }
    return json({ ok: true });
  };
  try {
    queueResolution({ bookId: 'b2', proposalId: 'card-old', decision: 'approved', resolvedAt: 1 });
    const cs = new CloudSync({ kernel, bookId: 'b1', capsules: [] });
    cs.baseUrl = 'https://x.test';
    cs.token = 'tok';
    const r = await cs.syncOnce();
    assert.equal(r.inbox, 2, '两本账的卡都出卡');
    assert.equal(r.inboxWaiting, 1, '本机还没有的账本留队列不确认掉');
    assert.deepEqual(stagedTo.map((x) => x.bookId), ['b1', 'b2'], '卡出到它自己的账本，不是当前账本');
    assert.equal(acks.length, 1);
    assert.deepEqual(acks[0].ids, ['mi_1', 'mi_2']);
    assert.deepEqual(acks[0].results.map((x) => [x.id, x.bookId, x.proposalId]),
      [['mi_1', 'b1', 'card-b1'], ['mi_2', 'b2', 'card-b2']]);
    assert.equal(inboxCardFor('mi_2').proposalId, 'card-b2', '深链映射记下');
    assert.equal(resolutionPosts.length, 1, '离线排队的批准回报在同步时补发');
    assert.equal(pendingResolutions().length, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});
