// 用途：手机里旧版 JoshMoney 数据库（原生壳读出的表）按账本拆开并对账带过来（D-307）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ObbKernel } from '../kernel/obb-kernel.mjs';
import { splitLegacyTables, importLegacyLocal, legacyLocalPending } from '../src/jm-local-import.mjs';
import { autoImportJoshMoney } from '../src/jm-auto-import.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const wasm = fs.readFileSync(path.resolve(HERE, '../kernel/obb_core.wasm'));
const NOW = '2026-12-20T15:00:00Z';
let n = 0;
const load = () => ObbKernel.load(wasm, { dbPath: `jm-local-test-${process.pid}-${n++}.sqlite` });
function memStore() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) };
}
const bookIds = (k) => (k.call('sync.preparePush', { limit: 0 }).books || []).map((b) => b.id || b.bookId);
const balances = (k, bookId) => k.call('ledger.accountBalances', { bookId }).accounts.filter((a) => a.balanceCents).map((a) => `${a.code}:${a.balanceCents}`).join(',');

// 旧库的样子：所有账本合在一个文件里，靠 business_id 区分；明细行靠父记录区分。
const legacyTables = () => ({
  businesses: [
    { id: 'biz-a', name: 'Reno A', province: 'ON', country: 'CA', currency: 'CAD', gst_registered: 1 },
    { id: 'biz-b', name: 'Cafe B', province: 'ON', country: 'CA', currency: 'CAD', gst_registered: 1 },
    { id: 'biz-seed', name: 'My Business', province: 'ON', country: 'CA', currency: 'CAD', gst_registered: 0 },
  ],
  accounts: [
    { id: 'acc-a', business_id: 'biz-a', name: 'Chequing', type: 'chequing', balance: 0, opening_balance: 100 },
    { id: 'acc-b', business_id: 'biz-b', name: 'Cash', type: 'cash', balance: 0, opening_balance: 50 },
  ],
  categories: [
    { id: 'cat-a', business_id: 'biz-a', name: 'Supplies', t2125_line: '8810', deductible: 1, itc_eligible: 1 },
    { id: 'cat-b', business_id: 'biz-b', name: 'Supplies', t2125_line: '8810', deductible: 1, itc_eligible: 1 },
  ],
  transactions: [
    { id: 'tx-a1', business_id: 'biz-a', account_id: 'acc-a', type: 'expense', date: '2026-02-01', review_status: 'confirmed' },
    { id: 'tx-b1', business_id: 'biz-b', account_id: 'acc-b', type: 'expense', date: '2026-03-01', review_status: 'confirmed' },
    { id: 'tx-b2', business_id: 'biz-b', account_id: 'acc-b', type: 'expense', date: '2026-03-02', review_status: 'confirmed' },
  ],
  transaction_lines: [
    { id: 'l-a1', transaction_id: 'tx-a1', category_id: 'cat-a', amount: 40, tax_amount: 0, itc_amount: 5.2 },
    { id: 'l-b1', transaction_id: 'tx-b1', category_id: 'cat-b', amount: 10, tax_amount: 0, itc_amount: 0 },
    { id: 'l-b2', transaction_id: 'tx-b2', category_id: 'cat-b', amount: 15, tax_amount: 0, itc_amount: 0 },
  ],
  contacts: [{ id: 'ct-a', business_id: 'biz-a', name: 'Client' }],
  sync_queue: [{ id: 1, payload: '{}' }],
});

test('按账本拆开：各拿各的记录，明细跟着父记录走，旧版同步队列不带', () => {
  const books = splitLegacyTables(legacyTables());
  assert.deepEqual(books.map((b) => [b.bookId, b.name, b.transactions]), [['biz-a', 'Reno A', 1], ['biz-b', 'Cafe B', 2], ['biz-seed', 'My Business', 0]]);
  const a = books[0].source.tables;
  assert.deepEqual(a.businesses.map((r) => r.id), ['biz-a']);
  assert.deepEqual(a.transaction_lines.map((r) => r.id), ['l-a1']);
  assert.deepEqual(a.contacts.map((r) => r.id), ['ct-a']);
  assert.equal(a.sync_queue, undefined);
  assert.deepEqual(books[1].source.tables.transaction_lines.map((r) => r.id), ['l-b1', 'l-b2']);
  assert.equal(books[1].source.tables.contacts, undefined);
  assert.deepEqual(splitLegacyTables(null), []);
  assert.deepEqual(splitLegacyTables({ businesses: 'x' }), []);
});

test('对上就带过来，空壳账本不带，原有账本不动；再启动不再问原生壳、也不重复带', async () => {
  const k = await load();
  k.call('book.create', { bookId: 'default', name: 'Mine', country: 'CA', region: 'ON', currency: 'CAD', taxRegistered: true, openingBankCents: 300000, now: NOW });
  const store = memStore();
  assert.equal(legacyLocalPending(store), true);
  const msg = { type: 'legacyDb', found: true, tables: legacyTables() };
  const r = await importLegacyLocal({ msg, kernel: k, loadScratch: load, store, now: NOW });
  assert.equal(r.found, true);
  assert.deepEqual(r.imported.map((b) => [b.bookId, b.transactions]), [['jm-biz-a', 1], ['jm-biz-b', 2]]);
  assert.equal(r.needsReview.length + r.failed.length, 0);
  assert.deepEqual(bookIds(k).sort(), ['default', 'jm-biz-a', 'jm-biz-b']);
  assert.equal(balances(k, 'default'), '1000:300000');
  assert.equal(balances(k, 'jm-biz-a'), '1010:5480,1200:520,3000:10000,6001:4000');
  assert.equal(legacyLocalPending(store), false);
  const again = await importLegacyLocal({ msg, kernel: k, loadScratch: load, store, now: NOW });
  assert.equal(again.imported.length, 0);
  assert.deepEqual(bookIds(k).sort(), ['default', 'jm-biz-a', 'jm-biz-b']);
});

test('本机带过之后登录：云端同一本账不会再带一份（反过来也一样）', async () => {
  const k = await load();
  await importLegacyLocal({ msg: { found: true, tables: legacyTables() }, kernel: k, loadScratch: load, store: memStore(), now: NOW });
  let exports = 0;
  const cloud = { signedIn: true, email: 'o@example.com',
    async jmBooks() { return { linked: true, books: [{ bookId: 'biz-a', name: 'Reno A' }] }; },
    async jmExport() { exports++; return { source: splitLegacyTables(legacyTables())[0].source }; } };
  const r = await autoImportJoshMoney({ cloud, kernel: k, loadScratch: load, store: memStore(), now: NOW });
  assert.equal(r.imported.length, 0);
  assert.equal(exports, 0);

  // 反过来：云端先带过 biz-a，本机旧库里的 biz-a 跳过，只带 biz-b。
  const k2 = await load();
  const first = await autoImportJoshMoney({ cloud, kernel: k2, loadScratch: load, store: memStore(), now: NOW });
  assert.deepEqual(first.imported.map((b) => b.bookId), ['jm-biz-a']);
  const r2 = await importLegacyLocal({ msg: { found: true, tables: legacyTables() }, kernel: k2, loadScratch: load, store: memStore(), now: NOW });
  assert.deepEqual(r2.imported.map((b) => b.bookId), ['jm-biz-b']);
});

test('没有旧文件：记下不再问；读取出错：不记，下次启动再试；对不上：不带', async () => {
  const k = await load();
  const s1 = memStore();
  const none = await importLegacyLocal({ msg: { type: 'legacyDb', found: false }, kernel: k, loadScratch: load, store: s1, now: NOW });
  assert.equal(none.found, false);
  assert.equal(legacyLocalPending(s1), false);
  const s2 = memStore();
  await importLegacyLocal({ msg: { type: 'legacyDb', found: true, error: 'disk' }, kernel: k, loadScratch: load, store: s2, now: NOW });
  assert.equal(legacyLocalPending(s2), true);
  assert.deepEqual(bookIds(k), []);

  const mismatching = async () => {
    const real = await load();
    return { exportDb: () => real.exportDb(), importDb: (d) => real.importDb(d),
      call: (m, p) => { const r = real.call(m, p); return m === 'migrate.joshmoney' ? { ...r, allBalancesMatch: false } : r; } };
  };
  const r = await importLegacyLocal({ msg: { found: true, tables: legacyTables() }, kernel: k, loadScratch: mismatching, store: memStore(), now: NOW });
  assert.equal(r.imported.length, 0);
  assert.deepEqual(r.needsReview.map((b) => b.jmBookId), ['biz-a', 'biz-b']);
  assert.deepEqual(bookIds(k), []);
});
