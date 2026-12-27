// 用途：H5 必改——没登录的人也做本机滚动备份（先记账后登录的人最需要）；本机备份连续失败时，同步条上的提示对没登录的人也能触发。
import test from 'node:test';
import assert from 'node:assert/strict';

const kvLocal = new Map();
globalThis.localStorage = { getItem: (k) => (kvLocal.has(k) ? kvLocal.get(k) : null), setItem: (k, v) => { kvLocal.set(k, String(v)); }, removeItem: (k) => { kvLocal.delete(k); } };
globalThis.addEventListener = () => {};
globalThis.window = { OBB: {}, addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }) };
globalThis.document = { getElementById: () => null, querySelector: () => null, addEventListener() {}, body: { dataset: {} }, documentElement: { dataset: {}, style: {} }, visibilityState: 'visible', createElement: () => ({ style: {}, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {} }) };

// 最小的假 IndexedDB：只支持 kv 仓的 get / put / delete / getAllKeys；failWrites 为真时写入抛配额错误
const mem = new Map();
let failWrites = false;
const req = (fn) => { const r = {}; queueMicrotask(() => { try { r.result = fn(); r.onsuccess?.(); } catch (e) { r.error = e; r.onerror?.(); } }); return r; };
globalThis.indexedDB = {
  open() {
    const r = {};
    queueMicrotask(() => {
      r.result = {
        transaction() {
          const t = {};
          t.objectStore = () => ({
            get: (k) => req(() => mem.get(k)),
            getAllKeys: () => req(() => [...mem.keys()]),
            put: (v, k) => { if (failWrites) { queueMicrotask(() => { t.error = Object.assign(new Error('quota'), { name: 'QuotaExceededError' }); t.onerror?.(); }); return; } mem.set(k, v); queueMicrotask(() => t.oncomplete?.()); },
            delete: (k) => { mem.delete(k); queueMicrotask(() => t.oncomplete?.()); },
          });
          return t;
        },
      };
      r.onsuccess?.();
    });
    return r;
  },
};

const { wb, localBackups, backupLedgerLocal } = await import('../src/wb-state.mjs');
const { syncNow, syncStatusText } = await import('../src/sync-bar.mjs');

const ledger = (n) => new Uint8Array([83, 81, 76, n, 1, 2, 3]);
const indexOf = async () => (await localBackups.list()) || [];

test('没登录也做本机滚动备份：syncNow 一跑就存一份；内容没变不重复；间隔内不再存', async () => {
  wb.k = { exportDb: () => ledger(1) };
  wb.cloud = { signedIn: false };
  await syncNow();
  assert.equal((await indexOf()).length, 1);
  await syncNow();
  assert.equal((await indexOf()).length, 1, '内容没变，不重复占位');
  wb.k = { exportDb: () => ledger(2) };
  await syncNow();
  assert.equal((await indexOf()).length, 1, '离上一份太近（最小间隔），同步前备份不再新增');
});

test('没登录、本机备份连续失败 2 次：同步条出现「本机备份未存上」，成功一次后清除', async () => {
  kvLocal.clear();
  mem.clear();
  wb.cloud = { signedIn: false };
  wb.k = { exportDb: () => ledger(5) };
  failWrites = true;
  await syncNow();
  assert.equal(syncStatusText(), '登录', '第 1 次失败不提示');
  await syncNow();
  assert.equal(syncStatusText(), '本机备份未存上', '第 2 次失败：没登录也提示');
  failWrites = false;
  await syncNow();
  assert.equal(syncStatusText(), '登录', '成功一次后清除');
});

test('390 宽手机的首页：带提示的同步胶囊放得下整句，不被裁成「本机…」', async () => {
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('../src/muse-spaces.css', import.meta.url), 'utf8');
  const narrow = css.slice(css.indexOf('@media (max-width: 430px)'));
  const base = narrow.match(/body\[data-active-tab="home"\] \.muse-sync-chip \{[^}]*max-width:\s*(\d+)px/);
  const warn = narrow.match(/body\[data-active-tab="home"\] \.muse-sync-chip\.is-warn \{[^}]*max-width:\s*(\d+)px/);
  assert.ok(base && warn, '窄屏下有带提示胶囊的专门宽度');
  // 最长的一句提示 9 个汉字，按 --fs-2xs（约 11px）估宽，再加两侧内边距
  const longest = Math.max('本机备份未存上'.length, '同步暂停，点此查看'.length);
  assert.ok(Number(warn[1]) >= longest * 11 + 16, `提示胶囊宽 ${warn[1]}px 放不下 ${longest} 个字`);
  assert.ok(Number(warn[1]) <= 150, '也不能宽到把右上角的通话按钮挤出屏幕');
});
