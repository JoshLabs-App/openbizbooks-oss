// 用途：小票现金/刷卡自动识别 + 拍小票/记账后上下文追口纠偏 + 连续聊天记录持久化 + 空闲静默热更立即生效端到端单测。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// 本文件验证旧的「小额一律直入账」流程：关掉新增的税务分类先确认；新边界另见 ai-colleague-flow.test.mjs
await import('../src/auto-save-policy.mjs').then((m) => m.setAutoSavePolicy({ taxGuard: false, maxCents: 100_000 }));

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
  };
  globalThis.sessionStorage = {
    getItem: (k) => (ssMap.has(k) ? ssMap.get(k) : null),
    setItem: (k, v) => ssMap.set(k, String(v)),
    removeItem: (k) => ssMap.delete(k),
  };
}

const { ObbKernel } = await import('../kernel/obb-kernel.mjs');
const { inferReceiptPaymentMethod, normalizePaymentMethodHint } = await import('../src/receipt-merchants.mjs');
const { getChatTimeline, clearChatTimelineData, saveComposerDraft, restoreComposerDraft } = await import('../src/chat-timeline.mjs');
const { parseFollowUpIntent } = await import('../src/entry-followup.mjs');
const {
  clearDirectEntryGuards,
  getDirectEntries,
  clearDirectEntries,
  tryDirectPostReceipt,
  openDirectAmendModal,
  onDirectAmendKindChange,
  saveDirectAmendModal,
} = await import('../src/direct-entry.mjs');
const {
  voidStandaloneTx,
  restoreStandaloneTx,
  reverseStandaloneTx,
  flipStandaloneTxKind,
} = await import('../src/ledger-detail.mjs');
const { submitCommand, approveProposal, renderAnswers } = await import('../src/ai-chat.mjs');
const { wb, tool, rpc, today } = await import('../src/wb-state.mjs');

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

function addDaysIso(iso, delta) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

test('receipt tender inference distinguishes CASH (<$1 change, footer policy noise, CN/FR) vs DEBIT vs credit card', () => {
  assert.equal(inferReceiptPaymentMethod(['TIM HORTONS', 'TOTAL $12.57', 'CASH $20.00', 'CHANGE $7.43']), 'cash');
  assert.equal(inferReceiptPaymentMethod(['DOLLARAMA', 'TOTAL $4.50', 'TENDER $5.00', 'CHANGE $0.50']), 'cash');
  assert.equal(inferReceiptPaymentMethod(['T&T SUPERMARKET', 'TOTAL 18.80', 'CASH 20.00', 'WE ACCEPT DEBIT / INTERAC / VISA']), 'cash');
  assert.equal(inferReceiptPaymentMethod(['大统华超市', '合计 36.80', '实收现金 40.00', '找零 3.20']), 'cash');
  assert.equal(inferReceiptPaymentMethod(['METRO', 'MONTANT 14.20', 'COMPTANT 20.00', 'MONNAIE 5.80']), 'cash');
  assert.equal(inferReceiptPaymentMethod(['NO FRILLS', 'TOTAL 42.10', 'NO CASH REFUND']), undefined);
  assert.equal(inferReceiptPaymentMethod(['CASHIER: JOHN', 'SUBTOTAL 10.00', 'VISA DEBIT 11.30']), 'bank');
  assert.equal(inferReceiptPaymentMethod(['SHELL', 'TOTAL 65.00', 'MASTERCARD **** 1234', 'APPROVED']), 'credit_card');
  assert.equal(normalizePaymentMethodHint('CASH'), 'cash');
  assert.equal(normalizePaymentMethodHint('现金'), 'cash');
  assert.equal(normalizePaymentMethodHint('1010'), 'cash');
});

test('parseFollowUpIntent handles directional & polite natural corrections cleanly', () => {
  assert.equal(parseFollowUpIntent('把银行改成现金')?.payment, 'cash');
  assert.equal(parseFollowUpIntent('把现金改成银行')?.payment, 'bank');
  assert.equal(parseFollowUpIntent('把现金换成信用卡')?.payment, 'credit_card');
  assert.equal(parseFollowUpIntent('帮我改现金')?.payment, 'cash');
  assert.equal(parseFollowUpIntent('收据是现金')?.payment, 'cash');
  assert.equal(parseFollowUpIntent('刚拍的收据是现金')?.payment, 'cash');
  assert.equal(parseFollowUpIntent('能帮我改成现金吗？')?.payment, 'cash');
  assert.equal(parseFollowUpIntent('怎么还是录成银行了，帮我改成现金')?.payment, 'cash');
  assert.equal(parseFollowUpIntent('这笔是现金吗？'), null, 'pure yes/no question without amend verb stays a question');
  assert.equal(parseFollowUpIntent('现在能放心花多少？'), null);
});

test('receipt auto-post + contextual follow-up + pending receipt priority + persistent chat timeline', async () => {
  const prevDoc = globalThis.document;
  const prevIdb = globalThis.indexedDB;
  const prevState = {
    k: wb.k, book: wb.book, manifest: wb.manifest, capsules: wb.capsules,
    receipt: wb.receipt, onRenderAll: wb.onRenderAll, onClearReceipt: wb.onClearReceipt,
    onBibiCelebrate: wb.onBibiCelebrate, onBibiAsyncStart: wb.onBibiAsyncStart, onBibiAsyncEnd: wb.onBibiAsyncEnd,
  };
  const { byId, document } = makeMiniDom();
  globalThis.document = document;
  globalThis.indexedDB = makeMemoryIdb();
  clearDirectEntryGuards();

  try {
    const wasm = fs.readFileSync(path.join(WEB_DIR, 'kernel/obb_core.wasm'));
    const capsules = JSON.parse(fs.readFileSync(path.join(WEB_DIR, 'kernel/capsules.json'), 'utf8'));
    const k = await ObbKernel.load(wasm, { dbPath: `followup-test-${Date.now()}.sqlite` });
    const t = today();
    const yesterday = addDaysIso(t, -1);

    k.call('book.create', {
      bookId: 'book-fu', name: '上下文纠偏测试店', country: 'CA', region: 'ON', currency: 'CAD',
      taxRegistered: true, openingBankCents: 100000, now: `${t}T12:00:00Z`,
    });

    wb.k = k;
    wb.book = 'book-fu';
    wb.capsules = capsules;
    wb.manifest = tool('get_system_manifest', { as_of: t });
    wb.receipt = null;
    wb.onRenderAll = () => renderAnswers();
    wb.onClearReceipt = () => { wb.receipt = null; };
    wb.onBibiCelebrate = () => {};
    wb.onBibiAsyncStart = () => {};
    wb.onBibiAsyncEnd = () => {};
    clearChatTimelineData('book-fu');
    clearDirectEntries('book-fu');

    // 1. Receipt with CASH tender auto-posts directly to 1010 (Cash on Hand), NOT 1000 (Bank)!
    const cashLines = ['TIM HORTONS', 'Subtotal 11.12', 'HST 1.45', 'Total 12.57', 'CASH 20.00', 'CHANGE 7.43'];
    const cashRes = tryDirectPostReceipt({
      lines: cashLines,
      receipt: { driveFileId: 'local:rcpt-cash-1', receiptId: 'rcpt-cash-1' },
      receiptId: 'rcpt-cash-1',
    });
    assert.equal(cashRes.mode, 'direct');
    assert.equal(cashRes.card.paymentAccountCode, '1010', 'CASH receipt must auto-create and post to 1010 Cash');

    await new Promise((r) => setTimeout(r, 5));

    // 2. Receipt without tender defaults to 1000 (Bank), then owner says "把银行改成现金" -> amends in place!
    clearDirectEntryGuards();
    const bankLines = ['Staples Canada', 'Subtotal 20.00', 'HST 2.60', 'Total 22.60'];
    const bankRcpt = tryDirectPostReceipt({
      lines: bankLines,
      ocrHints: { date: yesterday },
      receipt: { driveFileId: 'local:rcpt-staples-1', receiptId: 'rcpt-staples-1' },
      receiptId: 'rcpt-staples-1',
    });
    assert.equal(bankRcpt.mode, 'direct');
    assert.equal(bankRcpt.card.paymentAccountCode, '1000');
    const origTxId = bankRcpt.card.txId;

    openDirectAmendModal(bankRcpt.card.cardId);
    const payOpts = byId.get('de-amend-payment').options.map((o) => o.value);
    assert.ok(payOpts.includes('1010'), 'DirectAmendModal must include 1010 Cash option');

    submitCommand('把银行改成现金');
    const activeAfterCash = getDirectEntries('book-fu')[0];
    assert.equal(activeAfterCash.txId, origTxId, 'follow-up must amend the same txId in place');
    assert.equal(activeAfterCash.paymentAccountCode, '1010', '"把银行改成现金" must switch payment to 1010 Cash');
    assert.equal(activeAfterCash.driveFileId, 'local:rcpt-staples-1', 'receipt attachment must stay intact');

    // Directional reverse ("把现金改成银行") and polite ("能帮我改成现金吗？")
    submitCommand('把现金改成银行');
    assert.equal(getDirectEntries('book-fu')[0].paymentAccountCode, '1000', '"把现金改成银行" must switch back to 1000 Bank');
    submitCommand('能帮我改成现金吗？');
    assert.equal(getDirectEntries('book-fu')[0].paymentAccountCode, '1010', 'polite "能帮我改成现金吗？" must switch to 1010 Cash');

    // Follow-up category & amount corrections on the same card
    submitCommand('改成餐饮');
    assert.equal(getDirectEntries('book-fu')[0].accountCode, '8523', '"改成餐饮" must switch expenseAccount to 8523');

    submitCommand('不对，是 28.25');
    assert.equal(getDirectEntries('book-fu')[0].totalCents, 2825, '"不对，是 28.25" must update totalCents to 2825');

    // 3. P0 Priority Regression: when a NEW receipt lands in pending_proposals while older DirectEntryCard exists,
    // saying "收据是现金" MUST update the newer pending proposal (NOT the older Staples card!), and approveProposal
    // records the approved card so follow-up continues seamlessly!
    await new Promise((r) => setTimeout(r, 5));
    clearDirectEntryGuards();
    const mismatchRcpt = tryDirectPostReceipt({
      lines: ['Home Depot', 'Subtotal 40.00', 'HST 5.20', 'TOTAL 60.00'],
      receipt: { driveFileId: 'local:rcpt-hd-1', receiptId: 'rcpt-hd-1' },
      receiptId: 'rcpt-hd-1',
    });
    assert.equal(mismatchRcpt.mode, 'pending');
    submitCommand('收据是现金');
    const updatedPending = tool('list_pending_proposals').proposals[0];
    assert.ok(updatedPending, 'pending receipt proposal still exists awaiting confirmation');
    assert.equal(updatedPending.payload.paymentAccount, '1010', 'newer pending receipt must be updated to 1010 Cash');
    approveProposal(updatedPending.proposalId);
    assert.equal(getDirectEntries('book-fu')[0].memo, 'Home Depot', 'approved proposal must become newest DirectEntryCard');
    assert.equal(getDirectEntries('book-fu')[0].paymentAccountCode, '1010');

    // 4. Persistent chat timeline & composer draft survive simulated reload!
    saveComposerDraft('半截草稿 19.90', 'book-fu');
    byId.get('wb-command-input').value = '';
    restoreComposerDraft('book-fu');
    assert.equal(byId.get('wb-command-input').value, '半截草稿 19.90', 'unsent composer draft restored on reopen');
    byId.get('wb-command-input').value = '';

    const timeline = getChatTimeline('book-fu');
    assert.ok(timeline.length >= 6, 'all receipt & follow-up chat exchanges recorded persistently');
    assert.ok(localStorage.getItem('obb_chat_v1_book-fu')?.includes('把银行改成现金'), 'timeline persisted in localStorage');
    renderAnswers();
    const chatHtml = byId.get('wb-answers').innerHTML;
    assert.match(chatHtml, /对话记录 · 自动保存/);
    assert.match(chatHtml, /把银行改成现金/);
    assert.match(chatHtml, /Home Depot/);

    // 5. Cross-reload follow-up: session cards cleared, old-dated receipt (30 days ago) created today -> "是现金" hits it!
    const oldReceiptDate = addDaysIso(t, -30);
    clearDirectEntryGuards();
    const oldDatedRcpt = tryDirectPostReceipt({
      lines: ['Walmart', 'Subtotal 10.00', 'HST 1.30', 'Total 11.30'],
      ocrHints: { date: oldReceiptDate },
      receipt: { driveFileId: 'local:rcpt-walmart', receiptId: 'rcpt-walmart' },
      receiptId: 'rcpt-walmart',
    });
    assert.equal(oldDatedRcpt.card.paymentAccountCode, '1000');
    const walmartTxId = oldDatedRcpt.card.txId;
    clearDirectEntries('book-fu');
    assert.equal(getDirectEntries('book-fu').length, 0);

    submitCommand('刚拍的收据是现金');
    const recoveredCard = getDirectEntries('book-fu')[0];
    assert.ok(recoveredCard, 'cross-reload follow-up must find 30-day-old receipt photographed today');
    assert.equal(recoveredCard.txId, walmartTxId);
    assert.equal(recoveredCard.paymentAccountCode, '1010');

    // 6. One-shot inline payment ("买水 5 现金") creates a NEW cash entry, NOT amending Walmart!
    clearDirectEntryGuards();
    submitCommand('买水 5 现金');
    const waterCard = getDirectEntries('book-fu')[0];
    assert.notEqual(waterCard.txId, walmartTxId, '"买水 5 现金" must create a brand-new transaction');
    assert.equal(waterCard.totalCents, 500);
    assert.equal(waterCard.paymentAccountCode, '1010');

    // 6b. Rhetorical/complaint phrasing & two-column ML Kit OCR regressions
    assert.equal(parseFollowUpIntent("怎么还是银行，是现金")?.payment, "cash");
    assert.equal(parseFollowUpIntent("付款写了银行，我付的是现金")?.payment, "cash");
    assert.equal(parseFollowUpIntent("不是银行吗？是现金")?.payment, "cash");
    assert.equal(parseFollowUpIntent("怎么是现金，应该是银行")?.payment, "bank");
    assert.equal(parseFollowUpIntent("我给的现金")?.payment, "cash");
    assert.equal(parseFollowUpIntent("现金买的")?.payment, "cash");
    assert.equal(parseFollowUpIntent("把银行改到现金")?.payment, "cash");
    assert.equal(
      inferReceiptPaymentMethod(["SUBTOTAL", "$20.00", "TOTAL", "$22.60", "CASH", "$30.00", "CHANGE", "$0.00", "NO DEBIT REFUND"]),
      "cash",
    );

    // 6c. Empty timeline state (fresh book / after clearChatHistory) must NEVER leak callback function source
    clearChatTimelineData("book-fu");
    renderAnswers();
    const emptyTimelineHtml = byId.get("wb-answers").innerHTML;
    assert.ok(!emptyTimelineHtml.includes("=>") && !emptyTimelineHtml.includes("renderOrphan"), "empty timeline must render orphan cards cleanly without function source leak");

    // 7. Bare "现金" when session cards are empty must NOT hijack cashflow query
    clearDirectEntries('book-fu');
    submitCommand('现金');
    assert.match(byId.get('wb-answers').innerHTML, /你问：「现金」/, 'bare "现金" without active session card must still answer cashflow');

    // 8. Real user bug regression: misread receipt "$42" -> reply "是1446+150" updates to $1,596.00 -> "支出改为收入" switches to income!
    clearDirectEntryGuards();
    const wrong42 = tryDirectPostReceipt({
      lines: ['CUSTOM INV', 'Subtotal 37.17', 'HST 4.83', 'Total 42.00'],
      receipt: { driveFileId: 'local:rcpt-42', receiptId: 'rcpt-42' },
      receiptId: 'rcpt-42',
    });
    assert.equal(wrong42.mode, 'direct');
    assert.equal(wrong42.card.totalCents, 4200);
    assert.equal(wrong42.card.entryKind, 'expense');
    const wrongTxId = wrong42.card.txId;

    assert.equal(parseFollowUpIntent('是1446+150')?.amountStr, '1446+150');
    assert.equal(parseFollowUpIntent('不是42，是1446+150')?.amountStr, '1446+150');
    assert.equal(parseFollowUpIntent('支出改为收入')?.entryKind, 'income');
    assert.equal(parseFollowUpIntent('把这笔支出改成收入')?.entryKind, 'income');

    submitCommand('是1446+150');
    const afterExpr = getDirectEntries('book-fu')[0];
    assert.equal(afterExpr.txId, wrongTxId, 'arithmetic follow-up must amend the same tx in place');
    assert.equal(afterExpr.totalCents, 159600, '"是1446+150" must compute and amend to $1,596.00');

    submitCommand('支出改为收入');
    const afterIncome = getDirectEntries('book-fu')[0];
    assert.equal(afterIncome.txId, wrongTxId, 'direction follow-up must amend the same tx in place');
    assert.equal(afterIncome.entryKind, 'income', '"支出改为收入" must switch entryKind to income');
    assert.equal(afterIncome.colorRole, 'income_green');
    assert.equal(afterIncome.accountCode, '4000');
    assert.equal(afterIncome.totalCents, 159600);
    assert.equal(tool('get_document_detail', { id: wrongTxId }).transaction.entry_kind, 'income');

    // 9. Direct amend modal switches income -> expense and evaluates formula expression
    openDirectAmendModal(afterIncome.cardId);
    byId.get('de-amend-kind').value = 'expense';
    onDirectAmendKindChange('expense');
    byId.get('de-amend-amount').value = '100+25';
    saveDirectAmendModal();
    assert.equal(getDirectEntries('book-fu')[0].entryKind, 'expense');
    assert.equal(getDirectEntries('book-fu')[0].totalCents, 12500);

    // 10. Pending proposal also supports arithmetic expression + expense->income switch
    const bigPending = tryDirectPostReceipt({
      lines: ['BIG CLIENT', 'TOTAL 2000.00'],
      receipt: { driveFileId: 'local:rcpt-big', receiptId: 'rcpt-big' },
      receiptId: 'rcpt-big',
    });
    assert.equal(bigPending.mode, 'pending');
    submitCommand('改为收入 1446+150');
    const pendingList = tool('list_pending_proposals').proposals;
    assert.equal(pendingList.length, 1);
    assert.equal(pendingList[0].payload.entryKind, 'income');
    assert.equal(pendingList[0].totalCents, 159600);
    tool('resolve_proposal', { proposal_id: pendingList[0].proposalId, decision: 'reject' });

    // 11. Ledger actions: flipStandaloneTxKind, voidStandaloneTx (delete), restoreStandaloneTx, reverseStandaloneTx (red-ink reversal)
    flipStandaloneTxKind(wrongTxId);
    assert.equal(tool('get_document_detail', { id: wrongTxId }).transaction.entry_kind, 'income');
    const cashBeforeDel = tool('get_tax_and_cashflow_status', { as_of: t }).cashflow.cashCents;
    voidStandaloneTx(wrongTxId);
    assert.equal(tool('get_document_detail', { id: wrongTxId }).transaction.status, 'void');
    assert.equal(tool('get_tax_and_cashflow_status', { as_of: t }).cashflow.cashCents, cashBeforeDel - 12500);
    restoreStandaloneTx(wrongTxId);
    assert.equal(tool('get_document_detail', { id: wrongTxId }).transaction.status, 'posted');
    assert.equal(tool('get_tax_and_cashflow_status', { as_of: t }).cashflow.cashCents, cashBeforeDel);
    reverseStandaloneTx(wrongTxId);
    assert.equal(tool('get_tax_and_cashflow_status', { as_of: t }).cashflow.cashCents, cashBeforeDel - 12500, 'red-ink reversal must neutralize original entry balance');
  } finally {
    await new Promise((r) => setTimeout(r, 180));
    clearChatTimelineData('book-fu');
    clearDirectEntries('book-fu');
    clearDirectEntryGuards();
    globalThis.document = prevDoc;
    globalThis.indexedDB = prevIdb;
    Object.assign(wb, prevState);
  }
});
