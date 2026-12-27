// 用途：Phase 2B 分级直录门禁、1 秒改账/冲销（含税率保留）、免税小票、多槽小票队列竞态与回填、Web 小票压缩/云端识别及 0.9s 语音防抖单测。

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
const { CloudSync } = await import('../src/cloud-sync.mjs');
const { parseCommand, hasUncertainIntent } = await import('../src/quick-parse.mjs');
const { parseReceiptText } = await import('../src/receipt-parse.mjs');
const { renderSameDayProposalWarning } = await import('../src/duplicate-merge.mjs');
const { renderLibraryFiles } = await import('../src/muse-shell.mjs');
const {
  DIRECT_ENTRY_MAX_CENTS,
  DIRECT_SUBMIT_WINDOW_MS,
  checkReceiptArithmetic,
  evaluateDirectEntryGate,
  claimSubmitGuard,
  finishSubmitGuard,
  clearDirectEntryGuards,
  getDirectEntries,
  clearDirectEntries,
  tryDirectPostParsed,
  tryDirectPostReceipt,
  openDirectAmendModal,
  saveDirectAmendModal,
  voidDirectEntry,
  reeditVoidedEntry,
  previewDirectReceipt,
  bindLearnMerchant,
} = await import('../src/direct-entry.mjs');
const {
  enqueueReceipt,
  getReceiptRecord,
  listQueuedReceipts,
  bindReceiptToTransaction,
  uploadQueuedReceipt,
  flushReceiptQueue,
  isLocalReceiptId,
  makeLocalDriveId,
  resetReceiptQueueMemory,
} = await import('../src/receipt-queue.mjs');
const {
  drive,
  compressReceiptImage,
  processWebReceiptFile,
  processWebReceiptFiles,
  handleNativeOcr,
  previewReceiptByDriveId,
} = await import('../src/receipt-capture.mjs');
const {
  VOICE_FINAL_DEBOUNCE_MS,
  isVoiceUtteranceSubmitReady,
  updateSttText,
  cancelVoiceAutoSubmit,
  bindVoiceCommandRunner,
  dismissSTT,
} = await import('../src/voice.mjs');
const { wb, tool, rpc, ownerDo } = await import('../src/wb-state.mjs');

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

test('direct-entry gate allows safe L0/receipt entries and blocks every risk boundary', () => {
  const baseProposal = {
    proposalId: 'p-1',
    toolName: 'propose_expense',
    actionKind: 'post_journal',
    totalCents: 4520,
    subtotalCents: 4000,
    taxCents: 520,
    payload: { entryKind: 'expense', date: '2026-11-20', merchant: 'Costco', expenseAccount: '8810', paymentAccount: '1000' },
  };

  assert.equal(evaluateDirectEntryGate({ source: 'l0_single', rawText: 'Costco 45.20', proposal: baseProposal }).allow, true);
  assert.equal(evaluateDirectEntryGate({ source: 'l0_batch', rawText: 'Costco 45.20', proposal: baseProposal }).allow, true);
  assert.equal(evaluateDirectEntryGate({
    source: 'receipt',
    rawText: 'Costco 45.20',
    proposal: baseProposal,
    receiptMeta: { parsed: { merchant: 'Costco', amount: 45.20, subtotal: 40.00, taxAmount: 5.20 }, lines: [] },
  }).allow, true);
  assert.equal(checkReceiptArithmetic({ merchant: 'Costco', amount: 113.00, subtotal: 100.00, taxAmount: 13.01 }).ok, true);

  // Block >= $1,000, 0, duplicates, amountAnomaly, record_doc_payment, blindInvoiceMatch, semantic/uncertain intent, sources, tools, lockDate
  assert.equal(evaluateDirectEntryGate({ source: 'l0_single', proposal: { ...baseProposal, totalCents: DIRECT_ENTRY_MAX_CENTS } }).reason, 'amount_out_of_direct_range');
  assert.equal(evaluateDirectEntryGate({ source: 'l0_single', proposal: { ...baseProposal, totalCents: 150000 } }).reason, 'amount_out_of_direct_range');
  assert.equal(evaluateDirectEntryGate({ source: 'l0_single', proposal: { ...baseProposal, totalCents: 0 } }).reason, 'amount_out_of_direct_range');
  assert.equal(evaluateDirectEntryGate({ source: 'l0_single', proposal: { ...baseProposal, payload: { ...baseProposal.payload, sameDayMatches: [{ id: 'tx-prev' }] } } }).reason, 'same_day_duplicate');
  assert.equal(evaluateDirectEntryGate({ source: 'l0_single', proposal: { ...baseProposal, toolName: 'propose_income_or_payment', payload: { entryKind: 'income', date: '2026-11-20', sameDayMatches: [{ id: 'tx-inc' }] } } }).reason, 'same_day_duplicate');
  assert.equal(evaluateDirectEntryGate({ source: 'l0_single', proposal: { ...baseProposal, payload: { ...baseProposal.payload, amountAnomaly: { ratio: 5.2 } } } }).reason, 'amount_anomaly');
  assert.equal(evaluateDirectEntryGate({ source: 'l0_single', proposal: { ...baseProposal, toolName: 'propose_income_or_payment', actionKind: 'record_doc_payment' } }).reason, 'not_post_journal');
  assert.equal(evaluateDirectEntryGate({ source: 'l0_single', staged: { details: { blindInvoiceMatch: true } }, proposal: { ...baseProposal, toolName: 'propose_income_or_payment' } }).reason, 'blind_invoice_match');
  assert.equal(evaluateDirectEntryGate({ source: 'l0_single', proposal: { ...baseProposal, toolName: 'propose_income_or_payment', payload: { ...baseProposal.payload, blindInvoiceMatch: true } } }).reason, 'blind_invoice_match');
  assert.equal(evaluateDirectEntryGate({ source: 'l0_single', rawText: '房租 500 按 30% 分摊', proposal: baseProposal }).reason, 'semantic_residual_conflict');
  for (const hesitant of ['星巴克 25 不知道算办公还是请客', '好像买咖啡 15', 'maybe Uber 20', '买材料还是耗材 30']) {
    assert.equal(hasUncertainIntent(hesitant), true, `should flag uncertain: ${hesitant}`);
    assert.equal(evaluateDirectEntryGate({ source: 'l0_single', rawText: hesitant, proposal: baseProposal }).reason, 'uncertain_intent');
  }
  assert.equal(hasUncertainIntent('星巴克 18.50'), false);
  for (const src of ['ai_fallback', 'wheel_solver', 'synced_intent', 'mcp']) {
    assert.equal(evaluateDirectEntryGate({ source: src, proposal: baseProposal }).reason, 'disallowed_source');
  }
  assert.equal(evaluateDirectEntryGate({ source: 'l0_single', proposal: { ...baseProposal, toolName: 'propose_invoice' } }).reason, 'disallowed_tool');
  assert.equal(evaluateDirectEntryGate({ source: 'l0_single', proposal: { ...baseProposal, payload: { ...baseProposal.payload, date: '2026-10-15' } }, book: { lockDate: '2026-10-31' } }).reason, 'period_locked');
  assert.equal(evaluateDirectEntryGate({ source: 'receipt', proposal: baseProposal, receiptMeta: { parsed: { merchant: '', amount: 45.20 }, lines: [] } }).reason, 'missing_merchant');
  assert.equal(evaluateDirectEntryGate({ source: 'receipt', proposal: baseProposal, receiptMeta: { parsed: { merchant: 'Costco', amount: 60.00, subtotal: 40.00, taxAmount: 5.20 }, lines: [] } }).reason, 'receipt_arithmetic_mismatch');
  // Block receipt when staged proposal tax/subtotal diverges from printed zero-tax Subtotal == Total
  assert.equal(evaluateDirectEntryGate({
    source: 'receipt',
    proposal: { ...baseProposal, totalCents: 4000, subtotalCents: 3540, taxCents: 460 },
    receiptMeta: { parsed: { merchant: 'NO FRILLS', amount: 40.00, taxAmount: 0 }, lines: ['NO FRILLS', 'Subtotal 40.00', 'Tax 0.00', 'Total 40.00'] },
  }).reason, 'receipt_arithmetic_mismatch');

  clearDirectEntryGuards();
  const g1 = claimSubmitGuard('Costco 45.20', '', 1000);
  assert.equal(g1.allowed, true);
  assert.equal(claimSubmitGuard('Costco 45.20', '', 1500).reason, 'in_flight');
  finishSubmitGuard(g1.key, true, 1600);
  assert.equal(claimSubmitGuard('Costco 45.20', '', 4000).reason, 'recent_duplicate');
  const g2 = claimSubmitGuard('Costco 45.20', '', 1600 + DIRECT_SUBMIT_WINDOW_MS + 10);
  assert.equal(g2.allowed, true);
  finishSubmitGuard(g2.key, false, 7000);
  clearDirectEntryGuards();
});

test('direct-entry lifecycle: real WASM direct-post, zero auto-learn, 1s amend preserves default & explicit tax, exempt receipt, void & reedit', async () => {
  const prevDoc = globalThis.document;
  const prevIdb = globalThis.indexedDB;
  const prevState = {
    k: wb.k, book: wb.book, manifest: wb.manifest, capsules: wb.capsules,
    receipt: wb.receipt, onRenderAll: wb.onRenderAll, onClearReceipt: wb.onClearReceipt,
  };
  const { byId, document } = makeMiniDom();
  globalThis.document = document;
  globalThis.indexedDB = makeMemoryIdb();
  clearDirectEntryGuards();

  try {
    const wasm = fs.readFileSync(path.join(WEB_DIR, 'kernel/obb_core.wasm'));
    const capsules = JSON.parse(fs.readFileSync(path.join(WEB_DIR, 'kernel/capsules.json'), 'utf8'));
    const k = await ObbKernel.load(wasm, { dbPath: `de-test-${Date.now()}.sqlite` });
    k.call('book.create', {
      bookId: 'book-de', name: '直录测试店', country: 'CA', region: 'ON', currency: 'CAD',
      taxRegistered: true, openingBankCents: 100000, now: '2026-11-20T10:00:00Z',
    });

    wb.k = k;
    wb.book = 'book-de';
    wb.capsules = capsules;
    wb.manifest = tool('get_system_manifest', { as_of: '2026-11-20' });
    wb.receipt = null;
    wb.onRenderAll = () => {};
    wb.onClearReceipt = () => { wb.receipt = null; };

    const learnedCalls = [];
    bindLearnMerchant((merchant, code, label, pay) => learnedCalls.push({ merchant, code, label, pay }));

    // 1. Direct-post 13% HST expense -> open amend WITHOUT touching de-amend-taxrate -> tax MUST NOT reset to 0!
    const hdRes = tryDirectPostParsed(
      parseCommand('Home Depot 42.94', { today: '2026-11-20' }),
      'Home Depot 42.94',
      { source: 'l0_single' }
    );
    assert.equal(hdRes.mode, 'direct');
    assert.equal(hdRes.card.taxCents, 494);
    assert.equal(learnedCalls.length, 0, 'auto direct-entry must NEVER trigger learnMerchant');
    openDirectAmendModal(hdRes.card.cardId);
    assert.equal(byId.get('de-amend-taxrate').value, '0.13', 'amend modal must default-select actual 13% tax rate, NOT 0%');
    byId.get('de-amend-account').value = '8811';
    byId.get('de-amend-account').selectedOptions = [{ textContent: '软件与订阅' }];
    byId.get('de-amend-payment').value = '2000';
    byId.get('de-amend-memo').value = 'Home Depot 螺丝与砂纸';
    saveDirectAmendModal();
    assert.equal(hdRes.card.taxCents, 494, 'saving amend without touching tax dropdown must preserve 13% HST ($4.94)');
    assert.equal(hdRes.card.subtotalCents, 3800);
    assert.equal(hdRes.card.totalCents, 4294);
    assert.equal(learnedCalls.length, 1, 'explicit category/payment edit in amend modal may learnMerchant');
    const hdDetail = tool('get_document_detail', { id: hdRes.txId });
    assert.equal(hdDetail.transaction.tax_cents, 494);

    // 2. Non-standard explicit-tax receipt ($50.00 incl. $4.50 tax) -> amend account/memo only -> preserves exact $4.50 tax
    const expRcpt = tryDirectPostReceipt({
      lines: ['Bistro Cafe', 'Subtotal 45.50', 'HST 4.50', 'Total 50.00'],
    });
    assert.equal(expRcpt.mode, 'direct');
    assert.equal(expRcpt.card.taxCents, 450);
    assert.equal(expRcpt.card.explicitTaxCents, 450);
    openDirectAmendModal(expRcpt.card.cardId);
    assert.equal(byId.get('de-amend-taxrate').value, '__explicit__', 'explicit-tax receipt must default to __explicit__');
    byId.get('de-amend-payment').value = '2000';
    byId.get('de-amend-memo').value = '客户午餐小票';
    saveDirectAmendModal();
    assert.equal(expRcpt.card.taxCents, 450, 'amending account/memo must keep exact printed $4.50 tax');
    assert.equal(expRcpt.card.subtotalCents, 4550);
    assert.equal(tool('get_document_detail', { id: expRcpt.txId }).transaction.tax_cents, 450);

    // 3. Exempt zero-tax receipts ("Tax 0.00" and "Subtotal == Total") must post with $0.00 tax (never fabricate 13% ITC)
    assert.equal(parseReceiptText('NO FRILLS\nSubtotal 40.00\nTax 0.00\nTotal 40.00').taxAmount, 0);
    const zeroTax1 = tryDirectPostReceipt({ lines: ['NO FRILLS', 'Subtotal 40.00', 'Tax 0.00', 'Total 40.00'] });
    assert.equal(zeroTax1.mode, 'direct');
    assert.equal(zeroTax1.card.taxCents, 0, 'explicit Tax 0.00 receipt must record 0 tax');
    assert.equal(zeroTax1.card.subtotalCents, 4000);
    const zeroTax2 = tryDirectPostReceipt({ lines: ['FRESHCO', 'Subtotal 35.00', 'Total 35.00'] });
    assert.equal(zeroTax2.mode, 'direct');
    assert.equal(zeroTax2.card.taxCents, 0, 'Subtotal == Total exempt receipt must record 0 tax');
    assert.equal(zeroTax2.card.subtotalCents, 3500);

    // 4. Income direct-entry uses Chinese title ("收款 · ...") instead of "Income from ...", and uncertain phrasing stays pending
    const incRes = tryDirectPostParsed(parseCommand('收到王老板设计费 300', { today: '2026-11-20' }), '收到王老板设计费 300', { source: 'l0_single' });
    assert.equal(incRes.mode, 'direct');
    assert.equal(incRes.card.memo, '收款 · 王老板设计费');
    assert.doesNotMatch(incRes.card.title, /Income from/i);

    const hesitantRes = tryDirectPostParsed(parseCommand('星巴克 25 不知道算办公还是请客', { today: '2026-11-20' }), '星巴克 25 不知道算办公还是请客', { source: 'l0_single' });
    assert.equal(hesitantRes.mode, 'pending');
    assert.equal(hesitantRes.reason, 'uncertain_intent');

    // 5. Same-day warning renders 收入 + pill-income for income, 支出 + pill-expense for expense
    const incWarn = renderSameDayProposalWarning({
      toolName: 'propose_income_or_payment',
      totalCents: 30000,
      payload: { entryKind: 'income', date: '2026-11-20', sameDayMatches: [{ date: '2026-11-20', totalCents: 30000, memo: '收款 · 王老板' }] },
    });
    assert.match(incWarn, /收入/);
    assert.match(incWarn, /pill-income/);
    assert.match(incWarn, /\+\$300\.00/);
    assert.doesNotMatch(incWarn, /支出/);
    const expWarn = renderSameDayProposalWarning({
      toolName: 'propose_expense',
      totalCents: 4294,
      payload: { entryKind: 'expense', date: '2026-11-20', sameDayMatches: [{ date: '2026-11-20', totalCents: 4294, memo: 'Home Depot' }] },
    });
    assert.match(expWarn, /支出/);
    assert.match(expWarn, /pill-expense/);

    // 6. Single-flight voidDirectEntry reverts balance & reedit restores text
    const beforeVoidCash = tool('get_tax_and_cashflow_status', { as_of: '2026-11-20' }).cashflow.cashCents;
    voidDirectEntry(incRes.card.cardId);
    assert.equal(incRes.card.status, 'voided');
    voidDirectEntry(incRes.card.cardId); // idempotent no-op
    const afterVoidCash = tool('get_tax_and_cashflow_status', { as_of: '2026-11-20' }).cashflow.cashCents;
    assert.equal(afterVoidCash, beforeVoidCash - 30000);
    await reeditVoidedEntry(incRes.card.cardId);
    assert.equal(byId.get('wb-command-input').value, '收到王老板设计费 300');

    clearDirectEntries('book-de');
  } finally {
    globalThis.document = prevDoc;
    globalThis.indexedDB = prevIdb;
    Object.assign(wb, prevState);
    clearDirectEntryGuards();
  }
});

test('multi-slot receipt queue: sha256 race safety, ownerDo bind, switchBook isolation, library local preview & Drive backfill', async () => {
  const prevDoc = globalThis.document;
  const prevIdb = globalThis.indexedDB;
  const prevOnline = navigator.onLine;
  const prevState = {
    k: wb.k, book: wb.book, manifest: wb.manifest, capsules: wb.capsules,
    receipt: wb.receipt, onRenderAll: wb.onRenderAll, onClearReceipt: wb.onClearReceipt,
  };
  const { byId, document } = makeMiniDom();
  globalThis.document = document;
  globalThis.indexedDB = makeMemoryIdb();
  resetReceiptQueueMemory();
  clearDirectEntryGuards();

  const origUpload = drive.uploadReceipt.bind(drive);
  const origToken = drive.token;

  try {
    const wasm = fs.readFileSync(path.join(WEB_DIR, 'kernel/obb_core.wasm'));
    const capsules = JSON.parse(fs.readFileSync(path.join(WEB_DIR, 'kernel/capsules.json'), 'utf8'));
    const k = await ObbKernel.load(wasm, { dbPath: `rq-test-${Date.now()}.sqlite` });
    k.call('book.create', { bookId: 'book-a', name: 'A店', country: 'CA', region: 'ON', currency: 'CAD', taxRegistered: true, openingBankCents: 200000 });
    k.call('book.create', { bookId: 'book-b', name: 'B店', country: 'CA', region: 'ON', currency: 'CAD', taxRegistered: true, openingBankCents: 200000 });

    wb.k = k;
    wb.book = 'book-a';
    wb.capsules = capsules;
    wb.manifest = tool('get_system_manifest', { as_of: '2026-11-20' });
    wb.onRenderAll = () => {};
    wb.onClearReceipt = () => { wb.receipt = null; };
    drive.token = null;

    // 1. Multi-slot queue preserves two rapid receipts independently
    const r1 = await enqueueReceipt({ bookId: 'book-a', blob: new Blob(['img-a'], { type: 'image/jpeg' }), name: 'a.jpg', type: 'image/jpeg' });
    const r2 = await enqueueReceipt({ bookId: 'book-a', blob: new Blob(['img-b'], { type: 'image/jpeg' }), name: 'b.jpg', type: 'image/jpeg' });
    assert.notEqual(r1.receiptId, r2.receiptId);
    assert.equal((await listQueuedReceipts('book-a')).length, 2);

    // 2. handleNativeOcr offline: sha256 async completion must NOT overwrite concurrently bound txId after cold reload
    handleNativeOcr({
      type: 'ocr',
      lines: ['Costco Wholesale', 'Subtotal 40.00', 'HST 5.20', 'TOTAL 45.20'],
      imageBase64: Buffer.from('native-receipt-jpg').toString('base64'),
      mime: 'image/jpeg',
    });
    const nativeCard = getDirectEntries('book-a')[0];
    assert.ok(nativeCard?.txId && nativeCard?.receiptId);
    await new Promise((r) => setTimeout(r, 40)); // allow async sha256 + idbSet to settle
    resetReceiptQueueMemory(); // simulate cold app restart
    const reloadedRec = await getReceiptRecord('book-a', nativeCard.receiptId);
    assert.equal(reloadedRec?.txId, nativeCard.txId, 'IDB persisted txId must survive async sha256 write & cold restart');
    assert.ok(reloadedRec?.sha256 && reloadedRec.sha256.length === 64);

    // 3. Tool -> Library Files must NEVER render dead Google Drive URL for local: receipts
    renderLibraryFiles();
    const libHtml = byId.get('wb-library-files').innerHTML;
    assert.doesNotMatch(libHtml, /drive\.google\.com\/file\/d\/local/i, 'library files must never emit dead local: Drive URL');
    assert.match(libHtml, /previewReceiptByDriveId/);
    assert.match(libHtml, /已存本机，连云盘后自动补传/);

    // 4. Local preview modal opens cleanly
    await previewDirectReceipt(nativeCard.cardId);
    assert.match(byId.get('obb-receipt-preview').innerHTML, /小票原图（本机副本）/);
    await previewReceiptByDriveId(nativeCard.driveFileId);
    assert.ok(byId.get('obb-receipt-preview'));

    // 5. ownerDo (manual form / keypad) with offline wb.receipt binds txId so Drive flush backfills it!
    wb.receipt = { ...r1, driveFileId: makeLocalDriveId(r1.receiptId), cloudDriveFileId: null };
    const manualRes = ownerDo('propose_expense', { merchant: 'Manual Shop', amount: '25.00', date: '2026-11-20' });
    const manualTxId = manualRes?.proposal?.resolvedEntityId;
    assert.ok(manualTxId);
    assert.equal(wb.receipt, null, 'wb.receipt cleared after staging');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal((await getReceiptRecord('book-a', r1.receiptId))?.txId, manualTxId, 'ownerDo must bind receiptId -> txId');

    // 6. Switch books mid-upload: uploadQueuedReceipt backfills STRICTLY on snapshot book-a
    try { navigator.onLine = true; } catch { Object.defineProperty(globalThis, 'navigator', { value: { onLine: true, language: 'zh-CN' }, configurable: true }); }
    let resolveUpload;
    drive.token = 'fake-drive-token';
    drive.expiresAt = Date.now() + 3600_000;
    drive.uploadReceipt = () => new Promise((res) => { resolveUpload = res; });

    const uploadPromise = uploadQueuedReceipt('book-a', nativeCard.receiptId, { drive, silent: true });
    wb.book = 'book-b';
    for (let i = 0; i < 20 && !resolveUpload; i++) await new Promise((r) => setTimeout(r, 5));
    resolveUpload({ id: 'gdrive-file-AAA', name: '2026-11-20 native.jpg' });
    const saved = await uploadPromise;
    assert.equal(saved.driveFileId, 'gdrive-file-AAA');

    const detailA = k.call('tools.call', {
      bookId: 'book-a', name: 'get_document_detail', arguments: { id: nativeCard.txId },
      callerOrigin: { type: 'in_app_owner', actor_id: 'test' }, capsules,
    });
    assert.equal(detailA.driveFileId, 'gdrive-file-AAA');
    assert.equal(nativeCard.driveFileId, 'gdrive-file-AAA');

    // 7. flushReceiptQueue uploads r1 (from ownerDo) and r2, and backfills manualTxId on book-a
    let flushCount = 0;
    drive.uploadReceipt = async () => { flushCount += 1; return { id: `gdrive-flush-${flushCount}`, name: 'rcpt.jpg' }; };
    const flushed = await flushReceiptQueue({ drive, silent: true });
    assert.equal(flushed.uploaded, 2);
    const manualDetail = k.call('tools.call', {
      bookId: 'book-a', name: 'get_document_detail', arguments: { id: manualTxId },
      callerOrigin: { type: 'in_app_owner', actor_id: 'test' }, capsules,
    });
    assert.equal(isLocalReceiptId(manualDetail.driveFileId), false, 'ownerDo transaction must be backfilled with real Drive ID');
    assert.match(manualDetail.driveFileId, /^gdrive-flush-/);

    // 8. Native OCR with arithmetic mismatch stays in pending proposals
    wb.book = 'book-b';
    wb.manifest = tool('get_system_manifest', { as_of: '2026-11-20' });
    drive.token = null;
    handleNativeOcr({
      type: 'ocr',
      lines: ['Home Depot', 'Subtotal 40.00', 'HST 5.20', 'TOTAL 60.00'],
      imageBase64: Buffer.from('fake-jpg').toString('base64'),
      mime: 'image/jpeg',
    });
    const pendingB = tool('list_pending_proposals').proposals;
    assert.equal(pendingB.length, 1);
    assert.equal(pendingB[0].totalCents, 6000);
    assert.equal(isLocalReceiptId(pendingB[0].payload.driveFileId), true);

    clearDirectEntries('book-a');
    clearDirectEntries('book-b');
  } finally {
    drive.uploadReceipt = origUpload;
    drive.token = origToken;
    globalThis.document = prevDoc;
    globalThis.indexedDB = prevIdb;
    if (typeof prevOnline === 'boolean') {
      try { navigator.onLine = prevOnline; } catch { /* ignore */ }
    }
    Object.assign(wb, prevState);
    resetReceiptQueueMemory();
    clearDirectEntryGuards();
  }
});

test('web receipt compression (<= 1600px, < 1.2 MiB) and CloudSync.recognizeReceipt POST /v1/ai/receipt', async () => {
  let drawnW = 0;
  let drawnH = 0;
  const qualitiesTried = [];
  const fakeBigBlob = new Blob([new Uint8Array(2 * 1024 * 1024)], { type: 'image/png' });
  const compressed = await compressReceiptImage(fakeBigBlob, {
    decodeImage: async () => ({ width: 3200, height: 2400 }),
    createCanvas: (w, h) => {
      drawnW = w;
      drawnH = h;
      return {
        width: w,
        height: h,
        getContext: () => ({ drawImage() {} }),
        toBlob(cb, mime, q) {
          qualitiesTried.push(q);
          const size = q > 0.75 ? 1_400_000 : 180_000;
          cb(new Blob([new Uint8Array(size)], { type: mime }));
        },
      };
    },
  });
  assert.equal(drawnW, 1600);
  assert.equal(drawnH, 1200);
  assert.equal(compressed.compressed, true);
  assert.ok(compressed.blob.size < 1_200_000);
  assert.ok(qualitiesTried.length >= 2);

  const origFetch = globalThis.fetch;
  let captured = null;
  globalThis.fetch = async (url, init) => {
    captured = { url, method: init.method, headers: init.headers, body: JSON.parse(init.body) };
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      async json() {
        return {
          lines: ['Costco', 'TOTAL 45.20'],
          text: 'Costco\nTOTAL 45.20',
          merchant: 'Costco',
          amount: 45.2,
          taxAmount: 5.2,
          date: '2026-11-20',
          model: 'workers-vision',
          bytes: 1200,
          remainingToday: 19,
        };
      },
    };
  };
  try {
    const cs = new CloudSync({});
    cs.baseUrl = 'https://api.example.test';
    cs.token = 'tok_receipt_test';
    const out = await cs.recognizeReceipt({ imageBase64: 'YWJj', mime: 'image/jpeg', bookCurrency: 'CAD', today: '2026-11-20' });
    assert.equal(captured.url, 'https://api.example.test/v1/ai/receipt');
    assert.equal(captured.method, 'POST');
    assert.equal(captured.headers.Authorization, 'Bearer tok_receipt_test');
    assert.equal(out.merchant, 'Costco');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('voice 0.9s debounce merges breath pauses, skips empty/unclear text, and avoids double submit', async () => {
  const prevDoc = globalThis.document;
  const { document } = makeMiniDom();
  globalThis.document = document;
  assert.equal(VOICE_FINAL_DEBOUNCE_MS, 900);
  assert.equal(isVoiceUtteranceSubmitReady(''), false);
  assert.equal(isVoiceUtteranceSubmitReady('嗯'), false);
  assert.equal(isVoiceUtteranceSubmitReady('嗯... 啊？'), false);
  assert.equal(isVoiceUtteranceSubmitReady('加油 65'), true);

  const submitted = [];
  bindVoiceCommandRunner((txt) => { submitted.push(txt); return { mode: 'direct' }; });

  try {
    updateSttText('嗯嗯', { source: 'local', final: true, debounceMs: 40 });
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(submitted.length, 0);

    updateSttText('买咖啡', { source: 'local', final: true, debounceMs: 80 });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(submitted.length, 0);
    updateSttText('25块', { source: 'local', final: true, debounceMs: 80 });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(submitted.length, 1);
    assert.equal(submitted[0], '买咖啡 25元');
  } finally {
    cancelVoiceAutoSubmit();
    dismissSTT();
    globalThis.document = prevDoc;
  }
});

test('multi-receipt photo & multi-file upload capture BOTH invoices and never misread Invoice #42 as amount', async () => {
  // 1. Bare invoice/store/qty number "42" without currency/decimal must NEVER be parsed as total amount
  const noisyParsed = parseReceiptText('CABINET STUDIO\nInvoice #42\nQty 42\nUnit 42 Main St', ['CABINET STUDIO', 'Invoice #42', 'Qty 42', 'Unit 42 Main St']);
  assert.equal(noisyParsed.amount, undefined, 'bare non-money number 42 must not be guessed as amount');

  const prevDoc = globalThis.document;
  const prevIdb = globalThis.indexedDB;
  const prevState = {
    k: wb.k, book: wb.book, manifest: wb.manifest, capsules: wb.capsules, cloud: wb.cloud,
    receipt: wb.receipt, onRenderAll: wb.onRenderAll, onClearReceipt: wb.onClearReceipt,
    onBibiCelebrate: wb.onBibiCelebrate, onBibiAsyncStart: wb.onBibiAsyncStart, onBibiAsyncEnd: wb.onBibiAsyncEnd,
  };
  const { document } = makeMiniDom();
  globalThis.document = document;
  globalThis.indexedDB = makeMemoryIdb();
  resetReceiptQueueMemory();
  clearDirectEntryGuards();

  try {
    const wasm = fs.readFileSync(path.join(WEB_DIR, 'kernel/obb_core.wasm'));
    const capsules = JSON.parse(fs.readFileSync(path.join(WEB_DIR, 'kernel/capsules.json'), 'utf8'));
    const k = await ObbKernel.load(wasm, { dbPath: `multi-rcpt-${Date.now()}.sqlite` });
    k.call('book.create', { bookId: 'book-mr', name: '多票测试店', country: 'CA', region: 'ON', currency: 'CAD', taxRegistered: true, openingBankCents: 500000 });
    wb.k = k;
    wb.book = 'book-mr';
    wb.capsules = capsules;
    wb.manifest = tool('get_system_manifest', { as_of: '2026-11-22' });
    wb.onRenderAll = () => {};
    wb.onClearReceipt = () => { wb.receipt = null; };
    wb.onBibiCelebrate = () => {};
    wb.onBibiAsyncStart = () => {};
    wb.onBibiAsyncEnd = () => {};

    // 2. Weak local guess must NEVER override cloud vision's literal ocrHints.amount
    const hintWins = tryDirectPostReceipt({
      lines: ['WOODWORK CO', 'Invoice #42', '42', 'Net Due 1446'],
      ocrHints: { merchant: 'Woodwork Co', amount: 1446, date: '2026-11-22' },
    });
    assert.equal(hintWins.parsed.amount, 1446, 'cloud ocrHints.amount=1446 must beat weak bottom guess');

    // 3. Single photo containing TWO invoices -> BOTH staged/posted (never drops the 2nd)
    wb.cloud = {
      signedIn: true,
      async recognizeReceipt() {
        return {
          receiptCount: 2,
          receipts: [
            { lines: ['SUPPLIER ONE', 'Subtotal 1279.65', 'HST 166.35', 'TOTAL 1446.00'], merchant: 'Supplier One', amount: 1446, taxAmount: 166.35, date: '2026-11-22' },
            { lines: ['DELIVERY TWO', 'Subtotal 132.74', 'HST 17.26', 'TOTAL 150.00'], merchant: 'Delivery Two', amount: 150, taxAmount: 17.26, date: '2026-11-22' },
          ],
        };
      },
    };
    const fakePhoto = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], { type: 'image/jpeg' });
    fakePhoto.name = 'two-invoices.jpg';
    const singlePhotoRes = await processWebReceiptFile(fakePhoto, { decodeImage: async () => null });
    assert.equal(singlePhotoRes.multiCount, 2, 'single photo with 2 invoices must yield 2 results');
    assert.equal(singlePhotoRes.directCount + singlePhotoRes.pendingCount, 2, 'both invoices must be recorded/staged');

    // 4. Selecting TWO separate image files at once -> BOTH processed sequentially
    let callIdx = 0;
    wb.cloud = {
      signedIn: true,
      async recognizeReceipt() {
        callIdx += 1;
        return callIdx === 1
          ? { receipts: [{ lines: ['SHOP A', 'Subtotal 20.00', 'HST 2.60', 'TOTAL 22.60'], merchant: 'Shop A', amount: 22.6, taxAmount: 2.6, date: '2026-11-22' }] }
          : { receipts: [{ lines: ['SHOP B', 'Subtotal 30.00', 'HST 3.90', 'TOTAL 33.90'], merchant: 'Shop B', amount: 33.9, taxAmount: 3.9, date: '2026-11-22' }] };
      },
    };
    const f1 = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' }); f1.name = 'inv1.jpg';
    const f2 = new Blob([new Uint8Array([4, 5, 6])], { type: 'image/jpeg' }); f2.name = 'inv2.jpg';
    const batchFilesRes = await processWebReceiptFiles([f1, f2], { decodeImage: async () => null });
    assert.equal(batchFilesRes.mode, 'batch');
    assert.equal(batchFilesRes.fileCount, 2);
    assert.equal(batchFilesRes.directTotal, 2, 'both chosen files must be recognized and posted');

    clearDirectEntries('book-mr');
    await new Promise((r) => setTimeout(r, 180));
  } finally {
    globalThis.document = prevDoc;
    globalThis.indexedDB = prevIdb;
    Object.assign(wb, prevState);
    resetReceiptQueueMemory();
    clearDirectEntryGuards();
  }
});
