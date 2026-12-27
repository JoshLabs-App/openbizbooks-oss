// 用途：H5 备份失败提示：假存储写入时抛 QuotaExceededError——第 1 次失败不提示，第 2 次提示一次，第 3 次不重复，成功后清除；原因分类；云端是否正常的说法。
import test from 'node:test';
import assert from 'node:assert/strict';

const { createBackupHealth, runLocalBackup, classifyBackupError } = await import('../src/backup-health.mjs');
const { createLocalBackups } = await import('../src/backup-rotation.mjs');

const memKv = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); }, removeItem: (k) => { m.delete(k); }, m }; };
const quota = () => Object.assign(new Error('The quota has been exceeded.'), { name: 'QuotaExceededError' });
const bytes = (n) => new Uint8Array([83, 81, 76, n, 1, 2, 3, 4]);

function setup() {
  let full = true;
  const m = new Map();
  const store = {
    get: async (k) => m.get(k),
    set: async (k, v) => { if (full) throw quota(); m.set(k, v); },
    del: async (k) => { m.delete(k); },
  };
  let t = 1_000;
  const health = createBackupHealth({ storage: memKv(), now: () => (t += 1000) });
  const backups = createLocalBackups({ ...store, now: () => (t += 1000) });
  const run = (n) => runLocalBackup({ add: () => backups.add(bytes(n), { reason: 'sync' }), health });
  return { health, run, setFull: (v) => { full = v; } };
}

test('本机备份写入抛 QuotaExceededError：第 1 次不提示，第 2 次提示一次，第 3 次不重复，成功后清除', async () => {
  const { health, run, setFull } = setup();
  await run(1);
  assert.equal(health.notice({ signedIn: true }), null, '第 1 次失败：不提示');
  assert.equal(health.state().local.fails, 1);
  await run(2);
  const n2 = health.notice({ signedIn: true });
  assert.ok(n2, '第 2 次失败：提示');
  assert.equal(health.state().local.justTripped, true, '这一次是「刚满 2 次」，界面据此弹一次');
  await run(3);
  assert.equal(health.state().local.justTripped, false, '第 3 次不再重复弹');
  assert.ok(health.notice({ signedIn: true }), '同步条上的提示仍在，直到成功');
  setFull(false);
  const ok = await run(4);
  assert.equal(ok.added, true);
  assert.equal(health.notice({ signedIn: true }), null, '成功后清除');
  assert.equal(health.state().local.fails, 0);
  assert.ok(health.state().local.okAt > 0, '记下成功时间');
  assert.ok(health.state().local.failAt > 0, '失败时间还留着，便于排查');
});

test('清除后再连续失败 2 次会重新提示一次', async () => {
  const { health, run, setFull } = setup();
  await run(1); await run(2); setFull(false); await run(3); setFull(true);
  await run(4);
  assert.equal(health.state().local.justTripped, false);
  await run(5);
  assert.equal(health.state().local.justTripped, true);
});

test('原因分类：空间不足 / 存储不可用 / 其他', () => {
  assert.equal(classifyBackupError(quota()), 'quota');
  assert.equal(classifyBackupError(Object.assign(new Error('x'), { name: 'QuotaExceededError', code: 22 })), 'quota');
  assert.equal(classifyBackupError(Object.assign(new Error('x'), { name: 'NS_ERROR_DOM_QUOTA_REACHED' })), 'quota');
  assert.equal(classifyBackupError(Object.assign(new Error('x'), { name: 'SecurityError' })), 'unavailable');
  assert.equal(classifyBackupError(Object.assign(new Error('x'), { name: 'InvalidStateError' })), 'unavailable');
  assert.equal(classifyBackupError(new Error('boom')), 'other');
});

test('失败时间与原因类别被记下来，并存在本机状态里（刷新页面后还在）', async () => {
  const storage = memKv();
  let t = 5_000;
  const h1 = createBackupHealth({ storage, now: () => (t += 1) });
  h1.record('local', { ok: false, error: quota() });
  const h2 = createBackupHealth({ storage, now: () => (t += 1) });
  const s = h2.state();
  assert.equal(s.local.lastFailKind, 'quota');
  assert.ok(s.local.failAt > 0);
  assert.equal(s.local.fails, 1);
});

test('提示文案说人话：本机没存上、账本没受影响、云端那份是否正常；不出现技术词', () => {
  const storage = memKv();
  const h = createBackupHealth({ storage, now: () => 1 });
  h.record('local', { ok: false, error: quota() }); h.record('local', { ok: false, error: quota() });
  h.record('cloud', { ok: true });
  const a = h.notice({ signedIn: true });
  assert.match(a.label, /备份/);
  assert.match(a.text, /本机备份没存上/);
  assert.match(a.text, /账本本身没受影响/);
  assert.match(a.text, /云端.*正常/);
  assert.match(a.text, /空间不足/);
  h.record('cloud', { ok: false, error: new Error('network') });
  assert.match(h.notice({ signedIn: true }).text, /云端.*(没传上|也没)/);
  assert.match(h.notice({ signedIn: false }).text, /没登录|未登录/, '没登录时云端没有备份，要明说');
  for (const bad of ['IndexedDB', 'Quota', 'quota', 'sha', 'R2', 'WASM', 'SQLite', 'API', 'Error']) {
    assert.ok(!a.text.includes(bad) && !a.label.includes(bad), `不出现技术词 ${bad}`);
  }
  assert.ok(!/[\u{1F300}-\u{1FAFF}☀-➿]/u.test(a.text + a.label), '不用 Emoji');
});

test('云端备份结果也被记下；云端单独失败不触发本机提示', () => {
  const h = createBackupHealth({ storage: memKv(), now: () => 9 });
  h.record('cloud', { ok: false, error: new Error('offline') });
  h.record('cloud', { ok: false, error: new Error('offline') });
  assert.equal(h.state().cloud.fails, 2);
  assert.equal(h.notice({ signedIn: true }), null);
});
