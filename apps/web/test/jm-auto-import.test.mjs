// 用途：登录后自动把 JoshMoney 账本带过来（D-306）——对上才写入、每本只带一次、对不上不动、不碰已有账本。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ObbKernel } from '../kernel/obb-kernel.mjs';
import { autoImportJoshMoney } from '../src/jm-auto-import.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const wasm = fs.readFileSync(path.resolve(HERE, '../kernel/obb_core.wasm'));
const NOW = '2026-12-20T15:00:00Z';
let n = 0;
const load = () => ObbKernel.load(wasm, { dbPath: `jm-auto-test-${process.pid}-${n++}.sqlite` });

const source = (name, x = '') => ({ tables: {
  businesses: [{ id: 'b1', name, province: 'ON', country: 'CA', currency: 'CAD', gst_registered: 1 }],
  accounts: [{ id: `a1${x}`, name: 'Chequing', type: 'chequing', balance: 0, opening_balance: 100 }],
  categories: [{ id: `c1${x}`, name: 'Supplies', t2125_line: '8810', deductible: 1, itc_eligible: 1 }],
  transactions: [{ id: `t1${x}`, account_id: `a1${x}`, type: 'expense', date: '2026-02-01', review_status: 'confirmed' }],
  transaction_lines: [{ id: `l1${x}`, transaction_id: `t1${x}`, category_id: `c1${x}`, amount: 40, tax_amount: 0, itc_amount: 5.2 }],
} });

function fakeCloud(books, { linked = true, sameIds = false } = {}) {
  const calls = { books: 0, exports: [] };
  return {
    calls, signedIn: true, email: 'Owner@Example.com',
    async jmBooks() { calls.books++; return { linked, books }; },
    async jmExport(id) { calls.exports.push(id); return { source: source(`Reno ${id}`, sameIds ? '' : `-${id}`) }; },
  };
}

function memStore() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) };
}

const bookIds = (k) => (k.call('sync.preparePush', { limit: 0, now: NOW, deviceId: 'web' }).books || []).map((b) => b.id || b.bookId);
const balances = (k, bookId) => k.call('ledger.accountBalances', { bookId }).accounts.filter((a) => a.balanceCents).map((a) => `${a.code}:${a.balanceCents}`).join(',');

test('对上就带过来，已有账本不动；再登录不重复带', async () => {
  const k = await load();
  k.call('book.create', { bookId: 'default', name: 'Mine', country: 'CA', region: 'ON', currency: 'CAD', taxRegistered: true, openingBankCents: 300000, now: NOW });
  const before = balances(k, 'default');
  const cloud = fakeCloud([{ bookId: 'b1', name: 'Reno' }, { bookId: 'b2', name: 'Second' }]);
  const store = memStore();

  const snapBefore = JSON.stringify(k.call('sync.exportSnapshot', { bookId: 'default' }));
  const r = await autoImportJoshMoney({ cloud, kernel: k, loadScratch: load, existingBookIds: bookIds(k), store, now: NOW });
  assert.equal(r.linked, true);
  assert.equal(JSON.stringify(k.call('sync.exportSnapshot', { bookId: 'default' })), snapBefore, '原有账本内容逐字不变');
  assert.deepEqual(r.imported.map((b) => b.bookId), ['jm-b1', 'jm-b2']);
  assert.equal(r.imported[0].transactions, 1);
  assert.equal(r.needsReview.length + r.failed.length, 0);
  assert.deepEqual(bookIds(k).sort(), ['default', 'jm-b1', 'jm-b2']);
  assert.equal(balances(k, 'default'), before, '原有账本一分不动');
  assert.ok(balances(k, 'jm-b1').length > 0);

  // 同一台设备再登录：本机已有，不读导出、不重复写。
  const again = await autoImportJoshMoney({ cloud, kernel: k, loadScratch: load, existingBookIds: bookIds(k), store, now: NOW });
  assert.equal(again.imported.length, 0);
  assert.deepEqual(cloud.calls.exports, ['b1', 'b2']);

  // 本机标记丢了、云端列表也没标（极端情况）：本机已有这本账，仍然不会写第二份。
  const third = await autoImportJoshMoney({ cloud, kernel: k, loadScratch: load, existingBookIds: [], store: memStore(), now: NOW });
  assert.equal(third.imported.length, 0);
  assert.equal(third.failed.length, 0);
  assert.deepEqual(bookIds(k).sort(), ['default', 'jm-b1', 'jm-b2']);
});

test('两本旧账记录编号相同（重复上传的副本）：第二本不带，第一本和原有账本完全不变', async () => {
  const k = await load();
  k.call('book.create', { bookId: 'default', name: 'Mine', country: 'CA', region: 'ON', currency: 'CAD', taxRegistered: true, openingBankCents: 300000, now: NOW });
  const cloud = fakeCloud([{ bookId: 'b1', name: 'Reno' }, { bookId: 'b2', name: 'Copy' }], { sameIds: true });
  const r = await autoImportJoshMoney({ cloud, kernel: k, loadScratch: load, store: memStore(), now: NOW });
  assert.deepEqual(r.imported.map((b) => b.bookId), ['jm-b1']);
  assert.deepEqual(r.needsReview.map((b) => b.jmBookId), ['b2']);
  assert.deepEqual(bookIds(k).sort(), ['default', 'jm-b1']);
  assert.equal(balances(k, 'jm-b1'), '1010:5480,1200:520,3000:10000,6001:4000');
  assert.equal(balances(k, 'default'), '1000:300000');
});

test('云端说已带过（含带过后删掉的）或换了设备已同步下来：跳过', async () => {
  const k = await load();
  const cloud = fakeCloud([{ bookId: 'b1', name: 'Reno', imported: true }, { bookId: 'b2', name: 'Second' }]);
  const r = await autoImportJoshMoney({ cloud, kernel: k, loadScratch: load, existingBookIds: ['jm-b2'], store: memStore(), now: NOW });
  assert.equal(r.imported.length, 0);
  assert.equal(cloud.calls.exports.length, 0);
  assert.deepEqual(bookIds(k), []);
});

test('对不上：不写入，记一次「待核对」，下次登录不再打扰', async () => {
  const k = await load();
  const cloud = fakeCloud([{ bookId: 'b1', name: 'Reno' }]);
  const store = memStore();
  const mismatching = async () => {
    const real = await load();
    return { exportDb: () => real.exportDb(), importDb: (d) => real.importDb(d),
      call: (m, p) => { const r = real.call(m, p); return m === 'migrate.joshmoney' ? { ...r, allBalancesMatch: false } : r; } };
  };
  const r = await autoImportJoshMoney({ cloud, kernel: k, loadScratch: mismatching, existingBookIds: [], store, now: NOW });
  assert.deepEqual(r.needsReview.map((b) => b.jmBookId), ['b1']);
  assert.equal(r.imported.length, 0);
  assert.deepEqual(bookIds(k), []);
  const again = await autoImportJoshMoney({ cloud, kernel: k, loadScratch: mismatching, existingBookIds: [], store, now: NOW });
  assert.equal(again.needsReview.length, 0);
  assert.equal(cloud.calls.exports.length, 1);
});

test('没有 JoshMoney 账户、没登录、读取失败：什么都不做，下次还会再试', async () => {
  const k = await load();
  const none = await autoImportJoshMoney({ cloud: fakeCloud([], { linked: false }), kernel: k, loadScratch: load, store: memStore(), now: NOW });
  assert.equal(none.linked, false);
  const out = await autoImportJoshMoney({ cloud: { signedIn: false }, kernel: k, loadScratch: load, now: NOW });
  assert.equal(out.linked, false);
  const flaky = fakeCloud([{ bookId: 'b1', name: 'Reno' }]);
  flaky.jmExport = async () => { throw new Error('offline'); };
  const store = memStore();
  const r = await autoImportJoshMoney({ cloud: flaky, kernel: k, loadScratch: load, existingBookIds: [], store, now: NOW });
  assert.equal(r.failed.length, 1);
  assert.equal(store.getItem('obb_jm_auto_v1'), null, '失败不留标记');
  assert.deepEqual(bookIds(k), []);
});
