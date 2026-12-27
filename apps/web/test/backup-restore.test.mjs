// 用途：P0-7 还原流程——云备份还原（下载→还原前自动备份→云端还原→本机精确还原→
// 笔数/逐科目余额对照）、本机备份整库还原、删账顺序（先云端后本机）、
// 统计对照与大小格式化纯函数。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// backup-restore.mjs 依赖 wb-state（读 window/localStorage）：先备好最小环境再导入。
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.document = globalThis.document || { addEventListener: () => {}, querySelector: () => null, getElementById: () => null, body: { dataset: {} } };
try { Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-CA', onLine: true }, configurable: true }); } catch { /* Node 自带 navigator */ }
globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
const { performCloudRestore, performLocalRestore, performDeleteBook, bookStats, statsMatch, formatBytes } =
  await import('../src/backup-restore.mjs');
const { ObbKernel } = await import('../kernel/obb-kernel.mjs');

const wasm = fs.readFileSync(path.join(HERE, '../kernel/obb_core.wasm'));
const NOW = '2026-12-26T12:00:00.000Z';
const OWNER = { type: 'in_app_owner', actor_id: 'owner-web' };
const loadKernel = () => ObbKernel.load(wasm, { dbPath: `t-${Math.random()}.sqlite`, identity: OWNER });

function makeBook(k, id, name) {
  k.call('book.create', { bookId: id, name, country: 'CA', region: 'ON', currency: 'CAD', taxRegistered: false, openingBankCents: 300000, now: NOW });
}
function postExpense(k, bookId, key, amount) {
  const s = k.call('tools.call', { bookId, callerOrigin: OWNER, name: 'propose_expense',
    arguments: { idempotency_key: key, amount, date: '2026-12-01', expense_account: '8523', memo: key } });
  k.call('tools.call', { bookId, callerOrigin: OWNER, name: 'resolve_proposal',
    arguments: { proposal_id: s.proposalId, decision: 'approve' } });
}
const sliceOf = (k, bookId) => Uint8Array.from(Buffer.from(k.call('backup.bookSlice', { bookId }).bytesBase64, 'base64'));

test('云备份还原：账目回到备份时且逐科目对上，他账不动，还原前先备份', async () => {
  const k = await loadKernel();
  makeBook(k, 'b1', 'Book A');
  makeBook(k, 'b2', 'Book B');
  postExpense(k, 'b1', 'e1', '50.00');
  postExpense(k, 'b2', 'e2', '70.00');
  const backupBytes = sliceOf(k, 'b1');
  const atBackup = bookStats((m, p) => k.call(m, p), 'b1');
  const b2Before = bookStats((m, p) => k.call(m, p), 'b2');
  postExpense(k, 'b1', 'e3', '999.00'); // 备份之后记错的一笔
  assert.ok(!statsMatch(atBackup, bookStats((m, p) => k.call(m, p), 'b1')));

  const order = [];
  const cloud = {
    downloadBackup: async () => { order.push('download'); return backupBytes; },
    uploadBackup: async () => { order.push('upload-current'); return { ok: true }; },
    restoreCloudBackup: async () => { order.push('cloud-restore'); return { ok: true, headSeq: 7, sha256: 'x', stats: atBackup }; },
  };
  const r = await performCloudRestore({
    cloud, kernel: k, loadScratch: loadKernel, bookId: 'b1', version: '1234567890123-abcdefabcdef',
    preBackupLocal: async () => { order.push('pre-backup-local'); },
  });
  assert.deepEqual(order, ['download', 'pre-backup-local', 'upload-current', 'cloud-restore'],
    '还原前自动备份（本机+云端）必须在云端还原之前');
  assert.ok(statsMatch(atBackup, r.stats));
  assert.ok(statsMatch(atBackup, bookStats((m, p) => k.call(m, p), 'b1')));
  assert.ok(statsMatch(b2Before, bookStats((m, p) => k.call(m, p), 'b2')), '他账不受影响');
  // 同步游标对齐新代次，旧流水不再待推。
  const prep = k.call('sync.preparePush', { limit: 0, includeLocalOnly: true });
  assert.equal(prep.cursors.b1, 7);
});

test('云端统计对不上时中止本机还原（不假装成功）', async () => {
  const k = await loadKernel();
  makeBook(k, 'b1', 'Book A');
  postExpense(k, 'b1', 'e1', '50.00');
  const backupBytes = sliceOf(k, 'b1');
  postExpense(k, 'b1', 'e2', '60.00');
  const before = bookStats((m, p) => k.call(m, p), 'b1');
  const cloud = {
    downloadBackup: async () => backupBytes,
    uploadBackup: async () => ({ ok: true }),
    restoreCloudBackup: async () => ({ ok: true, headSeq: 3, stats: { name: 'Book A', transactionCount: 99, accounts: [] } }),
  };
  await assert.rejects(
    performCloudRestore({ cloud, kernel: k, loadScratch: loadKernel, bookId: 'b1', version: 'current', preBackupLocal: async () => {} }),
    /对不上/);
  assert.ok(statsMatch(before, bookStats((m, p) => k.call(m, p), 'b1')), '本机账未被动过');
});

test('本机备份整库还原：全部账本回到备份时并逐本对照', async () => {
  const k = await loadKernel();
  makeBook(k, 'b1', 'Book A');
  makeBook(k, 'b2', 'Book B');
  postExpense(k, 'b1', 'e1', '50.00');
  const whole = k.exportDb();
  const atBackup = bookStats((m, p) => k.call(m, p), 'b1');
  postExpense(k, 'b1', 'e2', '999.00');
  let pre = 0;
  const r = await performLocalRestore({
    kernel: k, loadScratch: loadKernel, bytes: whole,
    preBackupLocal: async () => { pre++; },
  });
  assert.equal(pre, 1);
  assert.deepEqual(r.bookIds.sort(), ['b1', 'b2']);
  assert.ok(statsMatch(atBackup, bookStats((m, p) => k.call(m, p), 'b1')));
});

test('删账顺序：先清云端再删本机；仅本机账不调云端', async () => {
  const k = await loadKernel();
  makeBook(k, 'b1', 'Book A');
  makeBook(k, 'b2', 'Book B');
  const order = [];
  const cloud = { deleteCloudBook: async (id) => { order.push(`cloud:${id}`); return { ok: true, r2ObjectsDeleted: 4 }; } };
  const origCall = k.call.bind(k);
  k.call = (m, p) => { if (m === 'book.delete') order.push('local'); return origCall(m, p); };
  const r = await performDeleteBook({ cloud, kernel: k, bookId: 'b1', cloudCopy: true });
  assert.deepEqual(order, ['cloud:b1', 'local']);
  assert.equal(r.r2ObjectsDeleted, 4);
  assert.deepEqual(k.call('backup.scope', {}).bookIds, ['b2']);
  const r2 = await performDeleteBook({ cloud, kernel: k, bookId: 'b2', cloudCopy: false });
  assert.equal(r2.r2ObjectsDeleted, 0);
  assert.deepEqual(order, ['cloud:b1', 'local', 'local'], '仅本机不调云端删除');
});

test('formatBytes / statsMatch 纯函数', () => {
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(formatBytes(3 * 1024 * 1024), '3.00 MB');
  assert.equal(formatBytes(null), '—');
  const a = { transactionCount: 2, accounts: [{ code: '1000', balanceCents: 5 }] };
  assert.ok(statsMatch(a, { transactionCount: 2, accounts: [{ code: '1000', balanceCents: 5 }] }));
  assert.ok(!statsMatch(a, { transactionCount: 2, accounts: [{ code: '1000', balanceCents: 6 }] }));
  assert.ok(!statsMatch(a, null));
});
