// 用途：AI 同事记账路径回归：一句话 / 多笔一句话 / 拍照小票 / 含糊输入 / 金额大需确认 / 税务分类先确认 / 自动保存上限设置 / 撤销 / 离线降级 / 手动入口。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// 本文件验证旧的「小额一律直入账」流程：关掉新增的税务分类先确认；新边界另见 ai-colleague-flow.test.mjs
await import('../src/auto-save-policy.mjs').then((m) => m.setAutoSavePolicy({ taxGuard: false, maxCents: 100_000 }));

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (typeof globalThis.window === 'undefined') {
  globalThis.window = globalThis;
  globalThis.matchMedia = () => ({ matches: false });
  globalThis.addEventListener = () => {};
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };
}
const { ObbKernel } = await import('../kernel/obb-kernel.mjs');
const { parseCommand, parseCommandBatch } = await import('../src/quick-parse.mjs');
const { evaluateDirectEntryGate, clearDirectEntryGuards, clearDirectEntries, tryDirectPostParsed, tryDirectPostBatch, tryDirectPostReceipt, voidDirectEntry, getDirectEntries } = await import('../src/direct-entry.mjs');
const { renderSingleDirectCardHtml } = await import('../src/direct-entry-cards.mjs');
const { getAutoSavePolicy, setAutoSavePolicy, resetAutoSavePolicyForTest, TAX_SENSITIVE_ACCOUNTS } = await import('../src/auto-save-policy.mjs');
const { wb, tool, ownerDo } = await import('../src/wb-state.mjs');
function makeMiniDom() {
  const byId = new Map();
  const makeEl = (id = '', tag = 'div') => {
    const classes = new Set();
    const el = {
      id,
      tagName: tag.toUpperCase(),
      value: '',
      textContent: '',
      _innerHTML: '',
      hidden: false,
      disabled: false,
      checked: false,
      dataset: {},
      style: {},
      selectedOptions: [],
      children: [],
      scrollHeight: 40,
      classList: {
        add: (...c) => c.forEach((x) => classes.add(x)),
        remove: (...c) => c.forEach((x) => classes.delete(x)),
        toggle: (c, f) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (f ? classes.add(c) : classes.delete(c))),
        contains: (c) => classes.has(c),
      },
      setAttribute(k, v) { this[k] = v; },
      getAttribute(k) { return this[k]; },
      addEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
      appendChild(c) { this.children.push(c); if (c.id) byId.set(c.id, c); return c; },
      remove() { if (this.id) byId.delete(this.id); },
      focus() {},
      select() {},
      scrollIntoView() {},
      get innerHTML() { return this._innerHTML; },
      set innerHTML(v) {
        this._innerHTML = String(v);
        for (const m of this._innerHTML.matchAll(/<input\b[^>]*\bid="([^"]+)"[^>]*>/gi)) {
          const idAttr = m[1];
          const child = makeEl(idAttr, 'input');
          const vm = m[0].match(/\bvalue="([^"]*)"/i);
          if (vm) child.value = decodeHtmlAttr(vm[1]);
          byId.set(idAttr, child);
        }
        for (const m of this._innerHTML.matchAll(/<select\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/select>/gi)) {
          const idAttr = m[1];
          const child = makeEl(idAttr, 'select');
          const opts = [...m[2].matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/gi)].map((om) => {
            const valM = om[1].match(/\bvalue="([^"]*)"/i);
            return {
              value: valM ? decodeHtmlAttr(valM[1]) : '',
              selected: /\bselected\b/i.test(om[1]),
              textContent: decodeHtmlAttr(om[2].replace(/<[^>]+>/g, '').trim()),
            };
          });
          const picked = opts.find((o) => o.selected) || opts[0];
          if (picked) {
            child.value = picked.value;
            child.selectedOptions = [{ textContent: picked.textContent }];
          }
          byId.set(idAttr, child);
        }
        for (const m of this._innerHTML.matchAll(/\bid="([^"]+)"/g)) {
          if (!byId.has(m[1])) byId.set(m[1], makeEl(m[1]));
        }
      },
    };
    return el;
  };
  for (const id of [
    'wb-command-input', 'wb-answers', 'wb-stt-strip', 'stt-mode-pill', 'stt-lang-btn',
    'stt-voice-text', 'stt-detected-num', 'btn-stt-confirm', 'btn-stt-whisper',
    'wb-receipt-pill', 'wb-receipt-name', 'wb-receipt-status', 'wb-receipt-thumb',
    'wb-receipt-upload', 'wb-receipt-view', 'btn-muse-call', 'btn-muse-send', 'wb-library-files',
  ]) {
    byId.set(id, makeEl(id));
  }
  for (const id of [
    'wb-today-date', 'wb-today-section', 'wb-taxpack-banner', 'wb-greeting', 'wb-today-hero',
    'wb-probes-list', 'wb-colleague-layout', 'wb-proposals-list', 'wb-proposals-count',
    'wb-wheels', 'wb-ideas-list', 'wb-pending-section',
  ]) {
    byId.set(id, makeEl(id));
  }
  const body = makeEl('body', 'body');
  return {
    byId,
    document: {
      body,
      documentElement: makeEl('html', 'html'),
      getElementById: (id) => byId.get(id) || null,
      createElement: (tag) => makeEl('', tag),
      querySelector: () => null,
      querySelectorAll: () => [],
    },
  };
}

function makeMemoryIdb() {
  const store = new Map();
  return {
    store,
    open() {
      const req = {};
      queueMicrotask(() => {
        req.result = {
          objectStoreNames: { contains: () => true },
          createObjectStore: () => {},
          transaction: () => {
            const tx = { oncomplete: null, onerror: null };
            const obj = {
              get(k) {
                const q = {};
                queueMicrotask(() => { q.result = store.get(k); q.onsuccess?.(); });
                return q;
              },
              put(v, k) {
                store.set(k, v);
                queueMicrotask(() => tx.oncomplete?.());
                return {};
              },
            };
            tx.objectStore = () => obj;
            return tx;
          },
        };
        req.onsuccess?.();
      });
      return req;
    },
  };
}

async function setup() {
  const { byId, document } = makeMiniDom();
  globalThis.document = document;
  globalThis.indexedDB = makeMemoryIdb();
  clearDirectEntryGuards();
  resetAutoSavePolicyForTest();
  const wasm = fs.readFileSync(path.join(WEB_DIR, 'kernel/obb_core.wasm'));
  const capsules = JSON.parse(fs.readFileSync(path.join(WEB_DIR, 'kernel/capsules.json'), 'utf8'));
  const k = await ObbKernel.load(wasm, { dbPath: `ai-colleague-${Date.now()}-${Math.random()}.sqlite` });
  k.call('book.create', { bookId: 'book-ai', name: 'AI 同事测试店', country: 'CA', region: 'ON', currency: 'CAD', taxRegistered: true, openingBankCents: 500000, now: '2026-11-20T10:00:00Z' });
  wb.k = k; wb.book = 'book-ai'; wb.capsules = capsules;
  wb.manifest = tool('get_system_manifest', { as_of: '2026-11-20' });
  wb.receipt = null; wb.onRenderAll = () => {}; wb.onClearReceipt = () => { wb.receipt = null; };
  clearDirectEntries();
  return { k, byId };
}
const P = (text) => parseCommand(text, { today: '2026-11-20' });

test('一句话记账：小额高置信直接存，回执里能展开 AI 填的表并带依据，可撤销', async () => {
  await setup();
  const r = tryDirectPostParsed(P('Staples 打印纸 38.99'), 'Staples 打印纸 38.99', { source: 'l0_single' });
  assert.equal(r.mode, 'direct');
  assert.equal(r.card.totalCents, 3899);
  const html = renderSingleDirectCardHtml(r.card);
  assert.match(html, /看 Bibi 填的表/, '已入账回执应可展开 AI 填的表');
  assert.match(html, /依据/);
  assert.match(html, /Staples 打印纸 38\.99/, '依据应是用户原话');
  assert.match(html, /撤销/);
  assert.match(html, /改一下/);
  voidDirectEntry(r.card.cardId);
  const card = getDirectEntries().find((c) => c.cardId === r.card.cardId);
  assert.equal(card.status, 'voided', '撤销后回执应变为已撤销');
  assert.equal(tool('get_document_detail', { id: r.txId }).transaction.status, 'void', '内核里这笔应作废');
});

test('多笔一句话：每笔独立过关卡，各自有回执', async () => {
  await setup();
  const batch = parseCommandBatch('早上加油六十五，中午在 Home Depot 买胶水 48块5，下午收到老张尾款三千', { today: '2026-11-20' });
  assert.ok(batch && batch.length === 3, '应拆成三笔');
  const r = tryDirectPostBatch(batch, '早上加油六十五，中午在 Home Depot 买胶水 48块5，下午收到老张尾款三千');
  assert.equal(r.directCount + r.pendingCount, 3);
  assert.ok(r.directCount >= 1);
});

test('拍照小票：算术对得上自动存，对不上先确认', async () => {
  await setup();
  const ok = tryDirectPostReceipt({ lines: ['FRESHCO', 'Subtotal 35.00', 'Total 35.00'] });
  assert.equal(ok.mode, 'direct');
  const bad = tryDirectPostReceipt({ lines: ['FRESHCO', 'Subtotal 35.00', 'HST 4.55', 'Total 99.99'] });
  assert.notEqual(bad.mode, 'direct', '合计与明细对不上的小票不能自动存');
});

test('含糊输入与大金额：不乱存，先出确认卡片', async () => {
  await setup();
  const fuzzy = tryDirectPostParsed(P('好像花了 40 吧'), '好像花了 40 吧', { source: 'l0_single' });
  assert.notEqual(fuzzy.mode, 'direct', '含糊用语先确认');
  const big = tryDirectPostParsed(P('Home Depot 1500'), 'Home Depot 1500', { source: 'l0_single' });
  assert.notEqual(big.mode, 'direct', '大于 $1,000 一律先确认');
  const gate = evaluateDirectEntryGate({ source: 'l0_single', parsed: { tool: 'propose_expense' }, proposal: { toolName: 'propose_expense', actionKind: 'post_journal', totalCents: 100000, payload: {} } });
  assert.equal(gate.allow, false);
  assert.equal(gate.reason, 'amount_out_of_direct_range');
});

test('自动保存设置：上限只能调低、关闭后全部先确认、税务分类先问', async () => {
  await setup();
  assert.equal(getAutoSavePolicy().maxCents, 10000, '默认上限 $100');
  assert.equal(getAutoSavePolicy().taxGuard, true);
  setAutoSavePolicy({ maxCents: 5000_00 });
  assert.equal(getAutoSavePolicy().maxCents, 100000, '上限不能高于 $1,000');
  const mk = (total, acct) => ({ source: 'l0_single', parsed: { tool: 'propose_expense' }, proposal: { toolName: 'propose_expense', actionKind: 'post_journal', totalCents: total, payload: { expenseAccount: acct } } });
  setAutoSavePolicy({ maxCents: 20000 });
  assert.equal(evaluateDirectEntryGate(mk(15000, '8811')).allow, true);
  assert.equal(evaluateDirectEntryGate(mk(25000, '8811')).reason, 'above_user_limit');
  assert.equal(evaluateDirectEntryGate(mk(1000, '8523')).reason, 'tax_sensitive', '餐饮娱乐涉及税务分类，先确认');
  assert.ok(TAX_SENSITIVE_ACCOUNTS.has('9281'));
  setAutoSavePolicy({ taxGuard: false });
  assert.equal(evaluateDirectEntryGate(mk(1000, '8523')).allow, true, '用户明确关掉后才放行');
  setAutoSavePolicy({ maxCents: 0 });
  assert.equal(evaluateDirectEntryGate(mk(1000, '8811')).reason, 'autosave_off');
});

test('离线 / AI 失败降级：手动入口走同一内核校验，已输入内容不丢', async () => {
  await setup();
  // 离线时不依赖云端：确定性解析与手动入口照常可用
  const prevOnLine = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: false, language: 'zh-CN' }, configurable: true });
  try {
    const r = tryDirectPostParsed(P('Tim Hortons 12.45'), 'Tim Hortons 12.45', { source: 'l0_single' });
    assert.equal(r.mode, 'direct', '离线也能本地解析并入账');
    // 手动填表（同一内核、同一校验）：金额非法被拒，不静默写库
    assert.throws(() => ownerDo('propose_expense', { merchant: 'Manual Shop', amount: '-5', date: '2026-11-20' }));
    const manual = ownerDo('propose_expense', { merchant: 'Manual Shop', amount: '25.00', date: '2026-11-20' });
    assert.ok(manual?.proposal?.resolvedEntityId, '手动填表应成功入账');
  } finally {
    if (prevOnLine) Object.defineProperty(globalThis, 'navigator', prevOnLine); else delete globalThis.navigator;
  }
});

test('AI 没看懂 / 离线降级：打开同一张手动填表并带入已输入内容', async () => {
  await setup();
  const { openManualFromText } = await import('../src/ai-chat.mjs');
  const calls = [];
  globalThis.window.OBB = { manual: { open: (k, p) => calls.push({ k, p }) } };
  openManualFromText('Home Depot 买螺丝 42.94');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].k, 'expense');
  assert.match(String(calls[0].p.memo), /Home Depot 买螺丝 42\.94/, '原话要带进备注，不丢');
  assert.ok(calls[0].p.amount, '能解析出的金额要预填');
  openManualFromText('收到王老板设计费 300');
  assert.equal(calls[1].k, 'income', '收入口吻进收入表');
});
