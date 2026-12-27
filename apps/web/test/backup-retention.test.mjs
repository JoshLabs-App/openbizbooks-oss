// 用途：H5 本机备份保留（最近 7 份，淘汰最旧）、坏状态后仍可还原上一份、热更生效前多一份备份；并锁住 D-315 的切片与两个请求头不变。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
const { createLocalBackups, KEEP_BACKUPS } = await import('../src/backup-rotation.mjs');
const { backupBeforeHotUpdate, reloadAfterBackup } = await import('../src/hot-update-backup.mjs');
const { CloudSync } = await import('../src/cloud-sync.mjs');
const { ObbKernel } = await import('../kernel/obb-kernel.mjs');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NOW = '2026-11-21T12:00:00.000Z';

function memStore() {
  const m = new Map();
  return { m, get: async (k) => m.get(k), set: async (k, v) => { m.set(k, v); }, del: async (k) => { m.delete(k); } };
}
const bytesOf = (n) => new Uint8Array([83, 81, 76, n, n >> 8, 7, 7, 7]);

test('保留份数上限是 8（当前 + 上一份 + 最近 3 个 UTC 日各「第一份 + 最后一份」）', () => assert.equal(KEEP_BACKUPS, 8));

// 时钟：第 n 天（UTC）的第 m 次保存。
const DAY = 86_400_000;
const D0 = Date.UTC(2026, 11, 1, 0, 0, 0);
const at = (day, minute = 0) => D0 + day * DAY + minute * 60_000;
function clocked() {
  const s = memStore();
  let t = 0;
  const b = createLocalBackups({ ...s, now: () => t });
  return { s, b, save: async (ms, n) => { t = ms; return (await b.add(bytesOf(n), { reason: 'sync' })).id; } };
}
const keptNs = async (b) => (await b.list()).map((x) => x.at);

test('同一天连续改 20 次：当前、上一份、今天第一份与最后一份，之前几天的每日份不被挤掉', async () => {
  const { s, b, save } = clocked();
  const old = [await save(at(0, 600), 1), await save(at(1, 600), 2), await save(at(2, 600), 3)]; // 前三天各一份
  const today = [];
  for (let i = 0; i < 20; i++) today.push(await save(at(3, 10 + i), 100 + i));
  const list = await b.list();
  assert.deepEqual(list.map((x) => x.id), [today[19], today[18], today[17], today[0], old[2], old[1]], '当前、上一份、今天最后一份、今天第一份，加前两天各一份（只留最近 3 个有改动的日子）');
  const dataKeys = [...s.m.keys()].filter((k) => k.startsWith('ledgerBackup:') && !k.endsWith(':index'));
  assert.equal(dataKeys.length, 6, '被淘汰的数据也删掉了，没有残留');
  assert.deepEqual(await b.read(today[0]), bytesOf(100), '今天第一份 = 今天开始改之前的样子，一直留着');
});

test('每个 UTC 天都留第一份和最后一份：一天里改坏了，还能退回当天最早那份', async () => {
  const { b, save } = clocked();
  const ids = [];
  for (let d = 0; d < 3; d++) for (let i = 0; i < 4; i++) ids.push(await save(at(d, 10 * i), d * 10 + i + 1));
  const list = (await b.list()).map((x) => x.id);
  // 第 2 天 4 次：当前 = [11]、上一份 = [10]；其余：第 2 天 [9]最后 [8]最早；第 1 天 [7]最后 [4]最早；第 0 天 [3]最后 [0]最早
  assert.deepEqual(list, [ids[11], ids[10], ids[9], ids[8], ids[7], ids[4], ids[3], ids[0]]);
});

test('最多 8 份：每天改很多次、连续很多天，也不超过上限，且只覆盖最近 3 个有改动的日子', async () => {
  const { b, save } = clocked();
  for (let d = 0; d < 9; d++) for (let i = 0; i < 6; i++) await save(at(d, 10 * i), d * 10 + i + 1);
  const list = await b.list();
  assert.equal(list.length, 8);
  const days = new Set(list.slice(2).map((x) => Math.floor(x.at / DAY) - Math.floor(D0 / DAY)));
  assert.ok(days.size <= 3);
});

test('连续 8 天每天改一次：当前、上一份加之前 3 天各一份，更旧的日子被淘汰（总数 5）', async () => {
  const { s, b, save } = clocked();
  const ids = [];
  for (let d = 0; d < 8; d++) ids.push(await save(at(d, 300), d + 1));
  const list = await b.list();
  assert.equal(list.length, 5);
  assert.deepEqual(list.map((x) => x.id), ids.slice(3).reverse(), '第 1 至 3 天被淘汰，其余 5 份最新在前');
  assert.equal(await b.read(ids[0]), null);
  assert.equal([...s.m.keys()].filter((k) => k.startsWith('ledgerBackup:') && !k.endsWith(':index')).length, 5);
  // 第 9 天再改：第 4 天被淘汰，仍是 5 份
  ids.push(await save(at(8, 300), 9));
  assert.deepEqual((await b.list()).map((x) => x.id), ids.slice(4).reverse());
});

test('跨日边界按 UTC：23:59:59.999 与次日 00:00:00.000 是两天，同一天的 00:00 与 23:59 是一天', async () => {
  const { b, save } = clocked();
  // 第 0 天 4 份：最后一份在 23:59:59.999 → 它是第 0 天的「每日份」
  await save(at(0, 0), 1); await save(at(0, 1), 2); await save(at(0, 2), 3);
  const lastOfDay0 = await save(at(1, 0) - 1, 4);
  // 次日 00:00:00.000 起 3 份：当前、上一份之外，第 1 天自己还有一份
  await save(at(1, 0), 5); await save(at(1, 1), 6); await save(at(1, 2), 7);
  const ids = (await b.list()).map((x) => x.id);
  assert.equal(ids.length, 5, '当前、上一份、第 1 天一份、第 0 天最后一份与最早一份');
  assert.ok(ids.includes(lastOfDay0), '第 0 天的每日份 = 当天最后一份（23:59:59.999 那份），没有并进第 1 天');
  const days = (await b.list()).map((x) => Math.floor(x.at / DAY) - Math.floor(D0 / DAY));
  assert.deepEqual(days, [1, 1, 1, 0, 0]);
});

test('内容和最新一份完全相同的同步备份不重复占位，热更前的备份（force）一定多一份', async () => {
  const b = createLocalBackups({ ...memStore() });
  await b.add(bytesOf(1), { reason: 'sync' });
  const dup = await b.add(bytesOf(1), { reason: 'sync' });
  assert.equal(dup.added, false);
  assert.equal((await b.list()).length, 1);
  const forced = await b.add(bytesOf(1), { reason: 'hot-update', force: true });
  assert.equal(forced.added, true);
  assert.equal((await b.list()).length, 2);
});

async function loadKernel() {
  const wasm = fs.readFileSync(path.join(HERE, '../kernel/obb_core.wasm'));
  return ObbKernel.load(wasm, { dbPath: `t-${Math.random()}.sqlite` });
}
const book = (k) => k.call('book.create', { bookId: 'default', name: 'Retention Co', country: 'CA', region: 'ON', currency: 'CAD', taxRegistered: true, openingBankCents: 300000, now: NOW });

test('写入坏状态并备份（同步）之后，仍能从上一份备份还原出好的状态', async () => {
  const k = await loadKernel();
  const empty = k.exportDb();
  book(k);
  const good = k.exportDb();
  const b = createLocalBackups({ ...memStore() });
  await b.add(good, { reason: 'sync' });
  // 坏状态：整库被换成一个空库（账本全丢），随后的同步前备份把它也存了下来
  k.importDb(empty);
  assert.throws(() => k.call('tools.call', { bookId: 'default', name: 'get_system_manifest', arguments: {}, callerOrigin: { type: 'in_app_owner', actor_id: 'x' }, capsules: [], now: NOW }));
  const bad = await b.add(k.exportDb(), { reason: 'sync' });
  assert.equal(bad.added, true);
  const [, previous] = await b.list();
  const restored = await loadKernel();
  restored.importDb(await b.read(previous.id));
  const man = restored.call('tools.call', { bookId: 'default', name: 'get_system_manifest', arguments: {}, callerOrigin: { type: 'in_app_owner', actor_id: 'x' }, capsules: [], now: NOW });
  assert.equal(man.book.name, 'Retention Co');
});

test('坏状态连续同步多次之后（已过一天），仍能从前一天那份还原出好账', async () => {
  const k = await loadKernel();
  book(k);
  const goodBytes = k.exportDb();
  let t = at(0, 1000);
  const mk = createLocalBackups({ ...memStore(), now: () => t });
  await mk.add(goodBytes, { reason: 'sync' }); // 第 0 天：好账
  for (let i = 0; i < 6; i++) { t = at(1, i); await mk.add(new Uint8Array([9, 9, 9, i]), { reason: 'sync' }); } // 第 1 天：6 次坏状态
  const list = await mk.list();
  assert.equal(list.length, 5, '当前、上一份、第 1 天一份、第 0 天最后与最早');
  const dayBefore = list.find((x) => Math.floor(x.at / DAY) === Math.floor(at(0) / DAY) && x.sha256 && x.size === goodBytes.length);
  assert.ok(dayBefore, '前一天那份还在');
  const restored = await loadKernel();
  restored.importDb(await mk.read(dayBefore.id));
  const man = restored.call('tools.call', { bookId: 'default', name: 'get_system_manifest', arguments: {}, callerOrigin: { type: 'in_app_owner', actor_id: 'x' }, capsules: [], now: NOW });
  assert.equal(man.book.name, 'Retention Co');
});

test('热更生效之前确实多了一份本机备份，并且先备份完才刷新', async () => {
  const b = createLocalBackups({ ...memStore() });
  await b.add(bytesOf(1), { reason: 'sync' });
  const before = (await b.list()).length;
  const order = [];
  const reload = () => order.push('reload');
  const r = await reloadAfterBackup({
    exportDb: () => bytesOf(2), backups: b, pack: 'bundle-x', cloud: { signedIn: true, uploadBackup: async () => { order.push('cloud'); } }, reload, timeoutMs: 500,
  });
  assert.equal(r.local.added, true);
  assert.equal((await b.list()).length, before + 1);
  assert.equal((await b.list())[0].reason, 'hot-update');
  assert.equal((await b.list())[0].pack, 'bundle-x');
  assert.deepEqual(order, ['cloud', 'reload']);
});

test('备份失败或卡住不会拦住热更：照样刷新', async () => {
  let reloaded = 0;
  const stuck = { signedIn: true, uploadBackup: () => new Promise(() => {}) };
  const broken = { add: async () => { throw new Error('quota'); } };
  await reloadAfterBackup({ exportDb: () => bytesOf(1), backups: broken, cloud: stuck, reload: () => { reloaded++; }, timeoutMs: 30 });
  assert.equal(reloaded, 1);
  const r = await backupBeforeHotUpdate({ exportDb: () => bytesOf(1), backups: broken, cloud: null, timeoutMs: 30 });
  assert.equal(r.local, null);
});

test('D-315 不变：云端备份按账本切片上传，并带 X-OBB-Backup-Format / X-OBB-Backup-Scope 两个头', async () => {
  const calls = [];
  const k = { call(method, args) { if (method === 'sync.preparePush') return { books: [{ id: 'b9' }] }; calls.push([method, args]); return { bytesBase64: 'AAEC', format: 2, scope: 'book' }; } };
  const cs = new CloudSync({ kernel: k, bookId: 'b9', capsules: [] });
  cs.baseUrl = 'https://x.test';
  cs.token = 'tok';
  const realFetch = globalThis.fetch;
  let seen;
  globalThis.fetch = async (url, init = {}) => { seen = { url: String(url), init }; return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ ok: true }) }; };
  try { await cs.uploadBackup(); } finally { globalThis.fetch = realFetch; }
  assert.deepEqual(calls, [['backup.bookSlice', { bookId: 'b9' }]]);
  assert.ok(seen.url.endsWith('/v1/books/b9/db'));
  assert.equal(seen.init.method, 'PUT');
  assert.equal(seen.init.headers['X-OBB-Backup-Format'], '2');
  assert.equal(seen.init.headers['X-OBB-Backup-Scope'], 'book');
});

// ---- H5 必改：并发、时钟回拨、孤儿、最小间隔、热更前守卫 ----
test('本机备份索引写入串行化：6 个并发 add 与一个接一个做的结果完全一样，一份都不丢', async () => {
  const mk = (slowDown) => {
    const s = memStore();
    let t = D0;
    const wait = () => new Promise((r) => setTimeout(r, slowDown ? 1 : 0));
    // 让 get/set 各让出一次执行权，把「读索引 → 写索引」的间隙撑开，没有串行化时必丢项
    return { s, b: createLocalBackups({ get: async (k) => { await wait(); return s.get(k); }, set: async (k, v) => { await wait(); return s.set(k, v); }, del: s.del, now: () => (t += DAY) }) };
  };
  const seq = mk(false);
  for (const n of [1, 2, 3, 4, 5, 6]) await seq.b.add(bytesOf(n), { reason: 'sync' });
  const con = mk(true);
  const rs = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => con.b.add(bytesOf(n), { reason: 'sync' })));
  assert.ok(rs.every((r) => r.added));
  const expected = (await seq.b.list()).map((x) => x.id);
  const list = await con.b.list();
  assert.deepEqual(list.map((x) => x.id), expected, '并发的结果 = 依次做的结果');
  assert.equal(list.length, 5, '6 个不同的天：当前、上一份 + 最近 3 天');
  for (const x of list) assert.ok(await con.b.read(x.id), '每份数据都在');
  const ats = list.map((x) => x.at);
  assert.deepEqual(ats, [...ats].sort((x, y) => y - x), '顺序 = 时间顺序（新在前）');
});

test('时钟回拨：新备份仍排在最前、严格递增，不会把更新的备份当成旧的淘汰；回拨后「最小间隔」不会把备份一直拦住', async () => {
  const s = memStore();
  let t = at(5, 0);
  const b = createLocalBackups({ ...s, now: () => t });
  const a1 = await b.add(bytesOf(1), { reason: 'sync' });
  t = at(2, 0); // 系统时钟被拨回 3 天
  const a2 = await b.add(bytesOf(2), { reason: 'sync', minIntervalMs: 600_000 });
  assert.equal(a2.added, true, '回拨后不因「离上一份太近」被拦');
  const list = await b.list();
  assert.deepEqual(list.map((x) => x.id), [a2.id, a1.id]);
  assert.ok(list[0].at > list[1].at);
  // 时钟恢复正常后继续往前
  t = at(6, 0);
  const a3 = await b.add(bytesOf(3), { reason: 'sync' });
  assert.deepEqual((await b.list()).map((x) => x.id), [a3.id, a2.id, a1.id]);
});

test('孤儿清理：数据写了没来得及记索引（崩溃/失败）留下的备份，下一次备份时被清掉；索引里的不动', async () => {
  const s = memStore();
  let t = D0;
  const keys = async () => [...s.m.keys()];
  const b = createLocalBackups({ ...s, keys, now: () => (t += DAY) });
  const ok = await b.add(bytesOf(1), { reason: 'sync' });
  s.m.set('ledgerBackup:0000000000001-deadbeefdead', bytesOf(9)); // 孤儿
  s.m.set('other-key', 'x'); // 别的东西不能碰
  await b.add(bytesOf(2), { reason: 'sync' });
  assert.equal(s.m.has('ledgerBackup:0000000000001-deadbeefdead'), false);
  assert.equal(s.m.get('other-key'), 'x');
  assert.ok(await b.read(ok.id));
  // 写索引失败：刚写的数据也要收回，不留孤儿
  const failing = { ...s, keys, set: async (k, v) => { if (k === 'ledgerBackup:index') throw new Error('quota'); s.m.set(k, v); } };
  const b2 = createLocalBackups({ ...failing, now: () => (t += DAY) });
  await assert.rejects(b2.add(bytesOf(3), { reason: 'sync' }), /quota/);
  const dataKeys = [...s.m.keys()].filter((k) => k.startsWith('ledgerBackup:') && !k.endsWith(':index'));
  assert.equal(dataKeys.length, 2, '失败那份没有残留');
});

test('同步前备份有最小间隔：间隔内不再新增（热更前 force 不受限）；超过间隔照常新增', async () => {
  let t = D0;
  const b = createLocalBackups({ ...memStore(), now: () => t });
  assert.equal((await b.add(bytesOf(1), { reason: 'sync', minIntervalMs: 600_000 })).added, true);
  t += 60_000;
  const r = await b.add(bytesOf(2), { reason: 'sync', minIntervalMs: 600_000 });
  assert.equal(r.added, false);
  assert.equal(r.skipped, 'interval');
  assert.equal((await b.add(bytesOf(2), { reason: 'hot-update', force: true, minIntervalMs: 600_000 })).added, true);
  t += 700_000;
  assert.equal((await b.add(bytesOf(3), { reason: 'sync', minIntervalMs: 600_000 })).added, true);
  assert.equal(await b.tooSoon(600_000), true);
  t += 700_000;
  assert.equal(await b.tooSoon(600_000), false);
});

test('热更前的云端备份同样受「仅在本机」守卫：仅在本机的账本不会被上传', async () => {
  const k = { call(method) { if (method === 'sync.preparePush') return { books: [{ id: 'b1', localOnly: true }], cursors: {}, ops: [] }; throw new Error(`unexpected ${method}`); } };
  const cs = new CloudSync({ kernel: k, bookId: 'b1', capsules: [] });
  cs.baseUrl = 'https://x.test'; cs.token = 'tok';
  const realFetch = globalThis.fetch; let fetched = 0;
  globalThis.fetch = async () => { fetched++; return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({}) }; };
  try {
    await reloadAfterBackup({ exportDb: () => bytesOf(1), backups: createLocalBackups({ ...memStore() }), cloud: cs, reload: () => {}, timeoutMs: 200 });
  } finally { globalThis.fetch = realFetch; }
  assert.equal(fetched, 0);
});

// ---- 复核后追加：索引键丢失或损坏，不能把旧备份当孤儿删光 ----
async function fourBackups(extra = {}) {
  const s = memStore();
  let t = D0;
  const b = createLocalBackups({ ...s, keys: async () => [...s.m.keys()], now: () => t, ...extra });
  const ids = [];
  for (let d = 0; d < 4; d++) { t = at(d, 300); ids.push((await b.add(bytesOf(d + 1), { reason: 'sync' })).id); }
  return { s, b, ids, setT: (v) => { t = v; } };
}

for (const [label, damage] of [
  ['索引键丢失', (s) => s.m.delete('ledgerBackup:index')],
  ['索引内容损坏（不是列表）', (s) => s.m.set('ledgerBackup:index', 'garbage')],
  ['索引里有残缺条目', (s) => s.m.set('ledgerBackup:index', [{ id: null }, 42])],
]) {
  test(`${label}后再做一次备份：旧备份一份不丢（按存储键名里的时间重建索引，本轮不做孤儿清理）`, async () => {
    const { s, b, ids, setT } = await fourBackups();
    assert.equal((await b.list()).length, 4);
    damage(s);
    setT(at(4, 300));
    const r = await b.add(bytesOf(50), { reason: 'sync' });
    assert.equal(r.added, true);
    const list = await b.list();
    assert.equal(list.length, 5, '4 份旧的加新的 1 份');
    assert.deepEqual(list.map((x) => x.id).slice(1), [...ids].reverse(), '旧的按时间排好');
    for (const id of ids) assert.deepEqual([...(await b.read(id))].slice(3, 4), [ids.indexOf(id) + 1], '旧备份数据都在');
    const dataKeys = [...s.m.keys()].filter((k) => k.startsWith('ledgerBackup:') && !k.endsWith(':index'));
    assert.equal(dataKeys.length, 5);
  });
}

test('索引丢失时只列表也能看到旧备份；重建后下一次备份恢复正常的孤儿清理', async () => {
  const { s, b, ids, setT } = await fourBackups();
  s.m.delete('ledgerBackup:index');
  assert.deepEqual((await b.list()).map((x) => x.id), [...ids].reverse());
  setT(at(4, 300));
  await b.add(bytesOf(50), { reason: 'sync' });
  s.m.set('ledgerBackup:0000000000001-deadbeefdead', bytesOf(9)); // 真孤儿
  setT(at(5, 300));
  await b.add(bytesOf(51), { reason: 'sync' });
  assert.equal(s.m.has('ledgerBackup:0000000000001-deadbeefdead'), false, '索引正常时孤儿照常清理');
});
