// 用途：登录前撞车保护（体检 H2）的判断分支：什么时候另存、什么时候不动、失败时怎么办。内核真动作见 workers/obb-cloud/test/local-first-login.test.mjs。
import test from 'node:test';
import assert from 'node:assert/strict';
import { setAsideLocalBooks, stashBeforeSignIn, STASH_KEEP } from '../src/login-book-guard.mjs';

function fake({ books = [{ id: 'default', name: '我的生意' }], cursors = { default: 0 }, count = 3, ops = [], setAside } = {}) {
  const calls = [];
  return {
    calls,
    exportDb: () => new Uint8Array([1, 2, 3]),
    call(method, args) {
      calls.push([method, args]);
      if (method === 'sync.preparePush') return { books, cursors, ops: args.limit ? ops : [] };
      if (method === 'book.get') return { transactionCount: count };
      if (method === 'sync.exportSnapshot') return { tables: {} };
      if (method === 'book.setAside') return setAside ? setAside(args) : { transactionCount: count };
      throw new Error(`unexpected ${method}`);
    },
  };
}
const cloudWith = (...ids) => ({ listBooks: async () => ids.map((id) => ({ bookId: id, name: `云端${id}` })) });
const run = (kernel, cloud) => setAsideLocalBooks({ cloud, kernel, now: '2026-12-23T00:00:00Z', makeId: () => 'local-x' });

test('本机有内容 + 云端有同编号账本：整本另存，带备份和云端账本名', async () => {
  const k = fake();
  const r = await run(k, cloudWith('default'));
  assert.deepEqual(r.moved, [{ fromBookId: 'default', toBookId: 'local-x', name: '我的生意（本机）', cloudName: '云端default', transactions: 3, localOnly: false }]);
  assert.equal(r.backup.length, 3);
  const call = k.calls.find((c) => c[0] === 'book.setAside')[1];
  assert.deepEqual([call.bookId, call.newBookId, call.newName], ['default', 'local-x', '我的生意（本机）']);
});

test('云端没有同编号账本 / 本机是空账本 / 本机已拉过这本账：什么都不动，也不做整库备份', async () => {
  for (const [k, cloud] of [
    [fake(), cloudWith('other')],
    [fake({ count: 0 }), cloudWith('default')],
    [fake({ cursors: { default: 12 } }), cloudWith('default')],
  ]) {
    const r = await run(k, cloud);
    assert.deepEqual([r.moved, r.backup], [[], null]);
    assert.ok(!k.calls.some((c) => c[0] === 'book.setAside'));
  }
});

test('没有记账但有联系人 / 单据等内容，也算有内容', async () => {
  const k = fake({ count: 0, ops: [{ bookId: 'default', entityType: 'contact' }] });
  assert.equal((await run(k, cloudWith('default'))).moved.length, 1);
});

test('这台设备自己传过（内核说已同步）：当作同一本账，不动；其它内核错误照常抛出，不会悄悄继续同步', async () => {
  const synced = fake({ setAside: () => { throw Object.assign(new Error('x'), { code: 'BOOK_ALREADY_SYNCED' }); } });
  assert.deepEqual((await run(synced, cloudWith('default'))).moved, []);
  const broken = fake({ setAside: () => { throw Object.assign(new Error('boom'), { code: 'BOOK_ID_TAKEN' }); } });
  await assert.rejects(run(broken, cloudWith('default')), /boom/);
  await assert.rejects(setAsideLocalBooks({ cloud: { listBooks: async () => { throw new Error('offline'); } }, kernel: fake(), now: 'x' }), /offline/);
});

const mem = (init = {}) => { const m = new Map(Object.entries(init)); return { m, getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)) }; };
const as = (email) => ({ listBooks: async () => [], email });
const runAs = (kernel, cloud, store) => setAsideLocalBooks({ cloud, kernel, now: '2026-12-23T00:00:00Z', makeId: () => 'local-y', store });

test('换账号：有内容的本机账本一律另存为「仅在本机」，哪怕云端没有同编号账本、本机拉过它', async () => {
  const k = fake({ cursors: { default: 12 } });
  const store = mem({ obb_last_account: 'alice@example.com' });
  const r = await runAs(k, as('Bob@Example.com'), store);
  assert.equal(r.foreign, true);
  assert.equal(r.lastAccount, 'alice@example.com');
  assert.equal(r.moved.length, 1);
  assert.equal(r.moved[0].localOnly, true);
  assert.equal(r.moved[0].name, '我的生意（上一个账号，仅在本机）');
  assert.equal(k.calls.find((c) => c[0] === 'book.setAside')[1].localOnly, true);
  assert.equal(store.m.get('obb_last_account'), 'bob@example.com', '做完才记下当前账号');
});

test('换账号：同步过的空账本也要挪（带着上一个账号的游标）；从没同步过的空账本不动；已是仅在本机的账本不再挪', async () => {
  const empty = fake({ count: 0, cursors: { default: 5 } });
  assert.equal((await runAs(empty, as('b@x.com'), mem({ obb_last_account: 'a@x.com' }))).moved.length, 1);
  const fresh = fake({ count: 0, cursors: { default: 0 } });
  assert.equal((await runAs(fresh, as('b@x.com'), mem({ obb_last_account: 'a@x.com' }))).moved.length, 0);
  const aside = fake({ books: [{ id: 'local-y', name: 'x', localOnly: true }], cursors: { 'local-y': 0 } });
  assert.equal((await runAs(aside, as('b@x.com'), mem({ obb_last_account: 'a@x.com' }))).moved.length, 0);
});

test('同一账号再登录，或本机没有上一次账号记录：不当成换账号（沿用撞车处理）；检查完记下当前账号', async () => {
  const same = fake({ cursors: { default: 12 } });
  const r1 = await runAs(same, as('A@x.com'), mem({ obb_last_account: 'a@x.com' }));
  assert.deepEqual([r1.foreign, r1.moved.length], [false, 0]);
  const none = mem();
  const r2 = await runAs(fake({ cursors: { default: 12 } }), as('a@x.com'), none);
  assert.deepEqual([r2.foreign, r2.moved.length], [false, 0]);
  assert.equal(none.m.get('obb_last_account'), 'a@x.com');
});

test('判断「有没有内容」时内核出错：按「有内容」处理，照样另存，不能当空账本被云端覆盖（H2 必改）', async () => {
  for (const broken of ['book.get', 'sync.exportSnapshot', 'sync.preparePush#ops']) {
    const k = fake({ count: 0 });
    const inner = k.call;
    k.call = (method, args) => {
      if (method === broken || (broken === 'sync.preparePush#ops' && method === 'sync.preparePush' && args.limit > 0)) throw new Error('kernel hiccup');
      return inner(method, args);
    };
    const r = await run(k, cloudWith('default'));
    assert.equal(r.moved.length, 1, `${broken} 出错时应另存`);
  }
});

test('挪前备份：每次一个带时间戳的新键，连续两次登录互不覆盖，只留最近几份', async () => {
  const m = new Map();
  const io = { idbGet: async (k) => m.get(k) ?? null, idbSet: async (k, v) => { m.set(k, v); } };
  const k1 = await stashBeforeSignIn({ ...io, backup: new Uint8Array([1]), at: '2026-12-23T10:00:00Z' });
  const k2 = await stashBeforeSignIn({ ...io, backup: new Uint8Array([2]), at: '2026-12-23T11:00:00Z' });
  assert.notEqual(k1, k2);
  assert.deepEqual([...m.get(k1)], [1]);
  assert.deepEqual([...m.get(k2)], [2]);
  for (let i = 0; i < 6; i++) await stashBeforeSignIn({ ...io, backup: new Uint8Array([9]), at: `2026-12-24T0${i}:00:00Z` });
  const index = m.get('ledger-before-sign-in:index');
  assert.equal(index.length, STASH_KEEP);
  assert.equal(index[0].at, '2026-12-24T05:00:00Z');
  assert.equal(m.get(k1), null, '最旧的被清空');
  assert.ok(m.get(index[STASH_KEEP - 1].key));
});
