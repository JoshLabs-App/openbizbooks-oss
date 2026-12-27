// 用途：与 AI 同事永久连续聊天记录单测（双写持久化、重开冷恢复、卡片改一下/底账作废同步、多账本严格隔离、>30 条按需分页与日期分隔）。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const lsMap = new Map();
const ssMap = new Map();
if (typeof globalThis.window === 'undefined') {
  globalThis.window = globalThis;
  globalThis.matchMedia = () => ({ matches: false });
  globalThis.addEventListener = () => {};
  globalThis.localStorage = {
    getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
    setItem: (k, v) => lsMap.set(k, String(v)),
    removeItem: (k) => lsMap.delete(k),
    clear: () => lsMap.clear(),
  };
  globalThis.sessionStorage = {
    getItem: (k) => (ssMap.has(k) ? ssMap.get(k) : null),
    setItem: (k, v) => ssMap.set(k, String(v)),
    removeItem: (k) => ssMap.delete(k),
    clear: () => ssMap.clear(),
  };
}

const { ObbKernel } = await import('../kernel/obb-kernel.mjs');
const {
  MAX_IDB_EXCHANGES,
  MAX_LS_EXCHANGES,
  DEFAULT_VISIBLE_TURNS,
  appendChatExchange,
  getChatHistory,
  clearChatTimelineData,
  loadOlderChatHistory,
  saveComposerDraft,
  restoreComposerDraft,
  resetChatHistoryMemoryForTest,
} = await import('../src/chat-history.mjs');
const {
  clearDirectEntryGuards,
  getDirectEntries,
  clearDirectEntries,
  openDirectAmendModal,
  saveDirectAmendModal,
  resetDirectEntriesMemoryForTest,
} = await import('../src/direct-entry.mjs');
const { hydrateAnswersBook, resetAnswersMemoryForTest } = await import('../src/ai-answers.mjs');
const { getLastTurnContext, resetWheelsMemoryForTest } = await import('../src/ai-wheels.mjs');
const { submitCommand, renderAnswers } = await import('../src/ai-chat.mjs');
const { wb, tool, rpc, today, localDateStr } = await import('../src/wb-state.mjs');

function decodeHtmlAttr(s) {
  return String(s || '').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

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
      options: [],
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
          child.options = opts;
          const picked = opts.find((o) => o.selected) || opts[0];
          if (picked) {
            child.value = picked.value;
            child.selectedOptions = [{ textContent: picked.textContent }];
          }
          byId.set(idAttr, child);
        }
        for (const m of this._innerHTML.matchAll(/<input\b[^>]*\bid="([^"]+)"[^>]*>/gi)) {
          const idAttr = m[1];
          const child = makeEl(idAttr, 'input');
          const vm = m[0].match(/\bvalue="([^"]*)"/i);
          if (vm) child.value = decodeHtmlAttr(vm[1]);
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
    'wb-command-input', 'wb-cmd-palette', 'wb-answers', 'wb-toast-container',
    'wb-proposals-list', 'wb-proposals-count', 'wb-colleague-layout', 'wb-probes-list',
    'wb-greeting', 'wb-today-date', 'wb-today-hero', 'wb-taxpack-banner', 'wb-suggestions',
  ]) {
    byId.set(id, makeEl(id));
  }
  const body = makeEl('body', 'body');
  body.dataset.activeTab = 'home';
  return {
    byId,
    document: {
      body,
      activeElement: null,
      hidden: false,
      hasFocus: () => true,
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

function simulateColdRestart({ wipeLocalStorage = false } = {}) {
  if (wipeLocalStorage) {
    for (const k of [...lsMap.keys()]) {
      if (k.startsWith('obb_chat_') || k.startsWith('obb_direct_') || k.startsWith('obb_answers_')) {
        lsMap.delete(k);
      }
    }
  }
  resetChatHistoryMemoryForTest();
  resetDirectEntriesMemoryForTest();
  resetAnswersMemoryForTest();
  resetWheelsMemoryForTest();
  clearDirectEntryGuards();
}

test('persistent AI chat history: chronological bubbles, reload hydration, card interactivity, book isolation & >30 pagination', async () => {
  assert.ok(MAX_IDB_EXCHANGES >= 500, 'IndexedDB capacity >= 500 exchanges');
  assert.equal(MAX_LS_EXCHANGES, 150, 'localStorage fast mirror retains latest 150 exchanges');
  assert.equal(DEFAULT_VISIBLE_TURNS, 30, 'default visible window is latest 30 exchanges');

  const prevDoc = globalThis.document;
  const prevIdb = globalThis.indexedDB;
  const prevState = {
    k: wb.k, book: wb.book, manifest: wb.manifest, capsules: wb.capsules,
    receipt: wb.receipt, onRenderAll: wb.onRenderAll, onClearReceipt: wb.onClearReceipt,
    onBibiCelebrate: wb.onBibiCelebrate, onBibiAsyncStart: wb.onBibiAsyncStart, onBibiAsyncEnd: wb.onBibiAsyncEnd,
  };
  const { byId, document } = makeMiniDom();
  const memIdb = makeMemoryIdb();
  globalThis.document = document;
  globalThis.indexedDB = memIdb;
  clearDirectEntryGuards();

  try {
    const wasm = fs.readFileSync(path.join(WEB_DIR, 'kernel/obb_core.wasm'));
    const capsules = JSON.parse(fs.readFileSync(path.join(WEB_DIR, 'kernel/capsules.json'), 'utf8'));
    const k = await ObbKernel.load(wasm, { dbPath: `chat-history-${Date.now()}.sqlite` });
    const t = today();

    k.call('book.create', {
      bookId: 'book-a', name: '多伦多花店', country: 'CA', region: 'ON', currency: 'CAD',
      taxRegistered: true, openingBankCents: 200000, now: `${t}T12:00:00Z`,
    });
    k.call('book.create', {
      bookId: 'book-b', name: '温哥华烘焙坊', country: 'CA', region: 'BC', currency: 'CAD',
      taxRegistered: true, openingBankCents: 50000, now: `${t}T12:00:00Z`,
    });

    wb.k = k;
    wb.book = 'book-a';
    wb.capsules = capsules;
    wb.manifest = tool('get_system_manifest', { as_of: t });
    wb.receipt = null;
    wb.onRenderAll = () => renderAnswers();
    wb.onClearReceipt = () => { wb.receipt = null; };
    wb.onBibiCelebrate = () => {};
    wb.onBibiAsyncStart = () => {};
    wb.onBibiAsyncEnd = () => {};

    clearChatTimelineData('book-a');
    clearChatTimelineData('book-b');
    clearDirectEntries('book-a');
    clearDirectEntries('book-b');

    // (a) Continuous entry + "是现金" follow-up + query in chronological order (old top -> new bottom)
    submitCommand('买包装丝带 22.60');
    clearDirectEntryGuards();
    submitCommand('是现金');
    submitCommand('现在能放心花多少？');
    await new Promise((r) => setTimeout(r, 20));

    renderAnswers();
    const htmlA = byId.get('wb-answers').innerHTML;
    assert.match(htmlA, /对话记录 · 自动保存/);
    assert.ok(!htmlA.includes('清空对话'), 'main chat header must NOT expose an easy-to-misclick 清空对话 button');

    const idxEntry = htmlA.indexOf('买包装丝带 22.60');
    const idxFollowup = htmlA.indexOf('是现金');
    const idxQuery = htmlA.indexOf('现在能放心花多少？');
    assert.ok(idxEntry > 0 && idxFollowup > idxEntry && idxQuery > idxFollowup, 'bubbles must render top-to-bottom in chronological order');
    assert.match(htmlA, /class="[^"]*answer-card colleague-reply[^"]*"/, 'query answer card stays embedded with full colleague-reply controls');

    // Verify dual-write keys exist in both localStorage and IndexedDB
    assert.ok(localStorage.getItem('obb_chat_v1_book-a'), 'localStorage obb_chat_v1_book-a written');
    assert.ok(Array.isArray(memIdb.store.get('chat_history_v1:book-a')), 'IndexedDB chat_history_v1:book-a written');

    // (b) Simulate cold page reload (wiping in-memory maps AND localStorage so only IndexedDB survives!)
    simulateColdRestart({ wipeLocalStorage: true });
    assert.equal(getDirectEntries('book-a').length, 0);

    await hydrateAnswersBook('book-a');
    renderAnswers();
    const reloadedHtml = byId.get('wb-answers').innerHTML;
    assert.ok(reloadedHtml.includes('买包装丝带 22.60') && reloadedHtml.includes('是现金') && reloadedHtml.includes('现在能放心花多少？'), 'cold IndexedDB hydration restores full chat history');
    assert.match(reloadedHtml, /openDirectAmendModal/, 'reloaded DirectEntryCard preserves interactive 改一下 button');
    assert.equal(getLastTurnContext()?.rawQuery, '现在能放心花多少？', 'cross-restart lastTurn context recovered for follow-up');

    // Click "改一下" on the restored card and save a new amount ($33.90) -> updates ledger & card in place
    const restoredCard = getDirectEntries('book-a')[0];
    assert.ok(restoredCard, 'DirectEntryCard restored from IndexedDB');
    assert.equal(restoredCard.paymentAccountCode, '1010');
    openDirectAmendModal(restoredCard.cardId);
    byId.get('de-amend-amount').value = '33.90';
    saveDirectAmendModal();
    assert.equal(getDirectEntries('book-a')[0].totalCents, 3390, '改一下 after reload updates posted transaction cleanly');

    // Cross-restart contextual follow-up ("改成信用卡") still hits the restored transaction
    simulateColdRestart({ wipeLocalStorage: false });
    await hydrateAnswersBook('book-a');
    submitCommand('改成信用卡');
    assert.equal(getDirectEntries('book-a')[0].paymentAccountCode, '2000', 'follow-up after reload amends restored card to 2000 credit card');

    // Void transaction from Ledger side -> card status syncs live on re-render (never stale "已入账")
    rpc('ledger.voidJournal', { bookId: 'book-a', txId: restoredCard.txId, standaloneOnly: true });
    renderAnswers();
    assert.match(byId.get('wb-answers').innerHTML, /已撤销/, 'ledger-tab void syncs live onto historical DirectEntryCard');
    assert.match(byId.get('wb-answers').innerHTML, /重新编辑/, 'voided historical DirectEntryCard exposes 重新编辑 action');

    // (c) Multi-book isolation (book-a vs book-b) + per-book draft isolation
    saveComposerDraft('花店未发草稿 88', 'book-a');
    wb.book = 'book-b';
    wb.manifest = tool('get_system_manifest', { as_of: t });
    await hydrateAnswersBook('book-b');
    restoreComposerDraft('book-b', { force: true });
    assert.equal(byId.get('wb-command-input').value, '', 'switching to book-b clears book-a unsent draft');
    renderAnswers();
    assert.ok(!byId.get('wb-answers').innerHTML.includes('买包装丝带'), 'book-b chat timeline never leaks book-a messages');

    submitCommand('买面粉 45 现金');
    renderAnswers();
    assert.match(byId.get('wb-answers').innerHTML, /买面粉 45 现金/);
    assert.ok(!byId.get('wb-answers').innerHTML.includes('买包装丝带'));

    // Switch back to book-a -> book-a history & draft intact, zero leak from book-b
    wb.book = 'book-a';
    wb.manifest = tool('get_system_manifest', { as_of: t });
    await hydrateAnswersBook('book-a');
    restoreComposerDraft('book-a', { force: true });
    assert.equal(byId.get('wb-command-input').value, '花店未发草稿 88', 'switching back to book-a restores book-a draft');
    byId.get('wb-command-input').value = '';
    renderAnswers();
    assert.ok(!byId.get('wb-answers').innerHTML.includes('买面粉 45 现金'), 'book-a never leaks book-b messages');

    // (d) >30 turns pagination & local date dividers (今天 / 昨天 / YYYY-MM-DD)
    clearChatTimelineData('book-b');
    wb.book = 'book-b';
    const now = new Date();
    const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 10, 15, 0);
    const olderDay = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 5, 9, 30, 0);
    const olderYmd = localDateStr(olderDay);

    for (let i = 1; i <= 35; i++) {
      const dt = i <= 3 ? olderDay : (i <= 10 ? yest : now);
      appendChatExchange({
        bookId: 'book-b',
        createdAt: dt.toISOString(),
        userText: `第 ${i} 条烘焙记录`,
        aiText: `收到第 ${i} 条 ✓`,
        kind: 'system_reply',
      });
    }
    assert.equal(getChatHistory('book-b').length, 35);
    renderAnswers();
    const pagedHtml = byId.get('wb-answers').innerHTML;
    assert.match(pagedHtml, /查看更早的聊天记录（还有 5 条）/, 'renders loadOlderChatHistory button with exact hidden count 5');
    assert.ok(!pagedHtml.includes('第 1 条烘焙记录') && !pagedHtml.includes('第 5 条烘焙记录'), 'oldest 5 turns folded initially');
    assert.ok(pagedHtml.includes('第 6 条烘焙记录') && pagedHtml.includes('第 35 条烘焙记录'), 'latest 30 turns visible');
    assert.ok(pagedHtml.includes('<span>昨天</span>') && pagedHtml.includes('<span>今天</span>'), 'renders 昨天 and 今天 date dividers');

    // Click loadOlderChatHistory -> expands remaining 5 turns + YYYY-MM-DD date divider
    loadOlderChatHistory();
    const expandedHtml = byId.get('wb-answers').innerHTML;
    assert.ok(!expandedHtml.includes('查看更早的聊天记录'), 'fold button disappears once all turns are shown');
    assert.ok(expandedHtml.includes('第 1 条烘焙记录') && expandedHtml.includes('第 35 条烘焙记录'), 'all 35 turns rendered');
    assert.ok(expandedHtml.includes(`<span>${olderYmd}</span>`), 'renders YYYY-MM-DD divider for older dates');
  } finally {
    wb.onRenderAll = () => {};
    await new Promise((r) => setTimeout(r, 320));
    clearChatTimelineData('book-a');
    clearChatTimelineData('book-b');
    clearDirectEntries('book-a');
    clearDirectEntries('book-b');
    clearDirectEntryGuards();
    await new Promise((r) => setTimeout(r, 40));
    globalThis.document = prevDoc;
    globalThis.indexedDB = prevIdb;
    Object.assign(wb, prevState);
  }
});
