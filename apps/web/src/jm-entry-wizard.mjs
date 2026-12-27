// 用途：原版 JoshMoney「记一笔」全展开三段式录单向导（无折叠、红绿切换、5×4 算式键盘、真税预览、P0 小票挂载防双记、P1 防双键盘叠压）。

import {
  BOOK_KINDS, EXPENSE_SECTION_TEMPLATES, REVENUE_SECTION_TEMPLATES,
  TaxRatePrefs, EntryPrefs, fmtPct, normPct, pctKey,
} from './jm-catalog-prefs.mjs';
import { getReceiptThumbUrl } from './receipt-queue.mjs';
import { wb, icons, centsToArg, persist, toast } from './wb-state.mjs';

const CAT_TONE_COUNT = 5;
const COMMON_EXP_RANK = new Map(['8810', '8523', '9281', '8910', '9130', '8760', '9200', '8860', '5000', '8690'].map((c, i) => [c, i]));
const KIND_SHORT = { operating: '经营', asset: '资产', loan: '借贷', equity: '股东' };

function catToneIndex(code) {
  let h = 0;
  const s = String(code || '');
  for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h) % CAT_TONE_COUNT;
}

export function createEntryWizard(ctx, onRerender) {
  const { $, esc, fmt, tool, today, closeModal, ownerDo, act } = ctx;
  let st = null;
  const catalogEnsured = new Set();
  let blurTimer = null;
  let longPressTimer = null;
  let longPressFired = false;
  let keyListenerInstalled = false;

  const bookMeta = () => {
    try { return ctx.rpc('book.get', { bookId: ctx.book() }); }
    catch { return { id: ctx.book(), country: 'CA', region: 'ON', taxRegistered: true }; }
  };

  function ensureBookCatalog(includeCash = false) {
    const bId = ctx.book();
    if (!includeCash && catalogEnsured.has(bId)) return null;
    try {
      const res = ctx.rpc('ledger.ensureCatalog', { bookId: bId, includeCash });
      catalogEnsured.add(bId);
      return res;
    } catch {
      return null;
    }
  }

  const allAccounts = () => {
    try { return (ctx.rpc('ledger.accountBalances', { bookId: ctx.book() }).accounts || []).filter((a) => !a.archived); }
    catch { return []; }
  };

  const openInvoices = () => {
    try { return tool('query_ledger', { scope: 'documents', doc_type: 'invoice', open_only: true, limit: 80 }).items || []; }
    catch { return []; }
  };

  function allInvoicesAndContracts() {
    let invs = [], ctrs = [];
    try { invs = tool('query_ledger', { scope: 'documents', doc_type: 'invoice', limit: 60 }).items || []; } catch { /* ignore */ }
    try { ctrs = tool('query_ledger', { scope: 'documents', doc_type: 'contract', limit: 60 }).items || []; } catch { /* ignore */ }
    return { invs, ctrs };
  }

  function evalExprCents(expr) {
    const raw = String(expr ?? '').trim().replace(/[$,\s]/g, '').replace(/×/g, '*').replace(/÷/g, '/').replace(/−/g, '-');
    if (!raw) return { valid: false, cents: 0, display: '0.00' };
    try { return ctx.rpc('keypad.evaluate', { expression: raw }); }
    catch { return { valid: false, cents: 0, display: raw }; }
  }

  function evalTaxExprCents(expr) {
    const raw = String(expr ?? '').trim().replace(/[$,\s]/g, '').replace(/×/g, '*').replace(/÷/g, '/').replace(/−/g, '-');
    if (!raw) return { valid: false, cents: 0, display: '0.00' };
    if (/^0+(?:\.0+)?$/.test(raw)) return { valid: true, cents: 0, display: '0.00' };
    return evalExprCents(raw);
  }

  function init(side = 'expense', p = {}) {
    const bId = ctx.book();
    ensureBookCatalog(false);
    const bk = bookMeta();
    const prefs = EntryPrefs.get(bId);
    const initTaxPct = p.taxRate !== undefined
      ? normPct(Number(p.taxRate) * 100)
      : (bk.taxRegistered === false ? 0 : TaxRatePrefs.initialPct(bk));
    const hasExplicitTax = p.taxAmount !== undefined && p.taxAmount !== null && String(p.taxAmount).trim() !== '';
    st = {
      txId: p.txId || '',
      receiptNo: p.receiptNo || (p.txId ? String(p.txId).slice(-6) : ''),
      side: side === 'income' ? 'income' : 'expense',
      bookKind: p.bookKind || 'operating',
      amountExpr: p.amount !== undefined && p.amount !== null ? String(p.amount) : '',
      manualTaxExpr: hasExplicitTax ? String(p.taxAmount) : null,
      editField: 'amount',
      taxPct: initTaxPct,
      grossMode: p.amountIsGross !== undefined ? Boolean(p.amountIsGross) : prefs.grossMode !== false,
      date: p.date || today(),
      dateOpen: false,
      counterparty: p.customer || p.merchant || '',
      invoiceId: p.invoiceId || '',
      costInvoiceId: p.costInvoiceId || '',
      contractId: p.contractId || '',
      unpaidBill: Boolean(p.unpaidBill),
      payAccount: p.paymentAccount || prefs.payAccount || '1000',
      category: p.expenseAccount || p.revenueAccount || (side === 'income' ? prefs.incCategory || '4000' : prefs.expCategory || ''),
      catQuery: '',
      showNewCat: false,
      newCatName: '',
      newCatTpl: side === 'income' ? '4000' : '9130',
      memo: p.memo || '',
      textFocused: false,
    };
    installDesktopKeyboard();
  }

  function computeSplitPreview() {
    const amt = evalExprCents(st.amountExpr);
    const bk = bookMeta();
    const gstRegistered = bk.taxRegistered !== false;
    if (!amt.valid || amt.cents <= 0) {
      return { valid: false, netCents: 0, taxCents: 0, itcCents: 0, totalCents: 0, gstRegistered, itcEligible: true, manual: false };
    }
    const noTax = Boolean(st.invoiceId || st.bookKind === 'loan' || st.bookKind === 'equity');
    if (noTax) {
      return { valid: true, netCents: amt.cents, taxCents: 0, itcCents: 0, totalCents: amt.cents, gstRegistered, itcEligible: false, manual: false };
    }
    const selAcct = st.category ? allAccounts().find((a) => a.code === st.category) : null;
    const itcEligible = st.side === 'expense'
      ? (st.bookKind === 'asset' ? true : (selAcct ? selAcct.itcEligible !== false : true))
      : true;
    const hasManualTax = st.manualTaxExpr !== null && String(st.manualTaxExpr).trim() !== '';
    const manualTax = hasManualTax ? evalTaxExprCents(st.manualTaxExpr) : null;
    const manualValid = Boolean(manualTax && manualTax.valid && manualTax.cents >= 0);
    try {
      const r = ctx.rpc('entry.computeTax', {
        amount: Number(centsToArg(amt.cents)),
        rate: st.taxPct / 100,
        amountIsGross: st.grossMode,
        explicitTaxCents: manualValid ? manualTax.cents : undefined,
        type: st.side === 'income' ? 'income' : 'expense',
        gstRegistered,
        itcEligible,
        country: bk.country || 'CA',
        region: bk.region || '',
        mealsPercent: selAcct?.mealsPercent ?? 100,
      });
      return {
        valid: true, netCents: r.netCents, taxCents: r.lineTaxCents, itcCents: r.storedItcCents ?? r.itcCents ?? 0,
        itrCents: r.storedItrCents ?? 0, components: r.components || [],
        mealsPercent: selAcct?.mealsPercent ?? 100,
        totalCents: r.grossCents, gstRegistered, itcEligible, manual: manualValid,
      };
    } catch {
      return { valid: false, netCents: amt.cents, taxCents: 0, itcCents: 0, totalCents: amt.cents, gstRegistered, itcEligible, manual: false };
    }
  }

  function syncDomInputs() {
    const root = $('obb-manual');
    if (!root || !st) return;
    const g = (n) => root.querySelector(`[name="${n}"]`);
    if (g('date')?.value) st.date = g('date').value;
    if (g('counterparty')?.value) st.counterparty = g('counterparty').value;
    if (g('memo')?.value) st.memo = g('memo').value;
    if (g('catQuery')?.value) st.catQuery = g('catQuery').value;
    if (g('invoiceId')) st.invoiceId = g('invoiceId').value;
    if (g('costInvoiceId')) st.costInvoiceId = g('costInvoiceId').value;
    if (g('contractId')) st.contractId = g('contractId').value;
    if (g('newCatName')) st.newCatName = g('newCatName').value;
    if (g('newCatTpl')) st.newCatTpl = g('newCatTpl').value;
  }

  function sideLabels() {
    if (st.bookKind === 'loan') return { exp: '还贷款', inc: '借入贷款' };
    if (st.bookKind === 'equity') return { exp: '股东提款', inc: '股东注资' };
    return { exp: '支出', inc: '收入' };
  }

  // 分税种说明：PST 计入成本、QST 单独申报、餐饮只抵一半，与入账分录一致。
  function taxSplitDetail(split, isInc) {
    const comps = (split.components || []).filter((c) => c.cents > 0);
    if (!comps.length) return '';
    if (isInc) {
      return comps.length > 1
        ? `（${comps.map((c) => `${c.type} ${fmt(c.cents)}`).join(' · ')} 分开申报）`
        : '';
    }
    const parts = comps.map((c) => {
      if (c.type === 'PST') return `PST ${fmt(c.cents)} 计入成本不可抵`;
      if (c.type === 'QST') return `QST ${fmt(c.recoverableCents ?? c.cents)} 可抵扣单独申报`;
      return `${c.type} ${fmt(c.recoverableCents ?? c.cents)} 可抵扣进项税`;
    });
    const meals = split.mealsPercent < 100 ? ' · 餐饮进项税只抵一半' : '';
    return comps.length > 1 || meals ? `（${parts.join(' · ')}${meals}）` : '';
  }

  function renderFormulaInner(split) {
    const isInc = st.side === 'income';
    const taxLockedOut = Boolean(st.invoiceId || st.bookKind === 'loan' || st.bookKind === 'equity');
    const exprActive = /[+\-*/×÷−]/.test(st.amountExpr);
    const amountDisp = st.editField === 'amount' && exprActive
      ? st.amountExpr
      : (split.valid ? fmt(split.netCents) : (st.amountExpr ? `$${st.amountExpr}` : '$0.00'));
    const taxDispVal = st.editField === 'tax' && st.manualTaxExpr !== null && /[+\-*/×÷−]/.test(st.manualTaxExpr)
      ? st.manualTaxExpr
      : (split.valid ? fmt(split.taxCents) : (st.manualTaxExpr !== null && st.manualTaxExpr !== '' ? `$${st.manualTaxExpr}` : '$0.00'));
    const totalDisp = split.valid ? fmt(split.totalCents) : '$0.00';
    const amtTone = isInc ? 'var(--income-text)' : 'var(--expense-text)';

    const note = !split.valid
      ? '输入金额或算式（如 120+35.5），实时拆算税前与税额'
      : st.invoiceId
        ? `收款核销发票 · 实收 ${fmt(split.totalCents)}（不重复计税）`
        : (st.bookKind === 'loan' || st.bookKind === 'equity')
          ? `${st.bookKind === 'loan' ? '借贷往来' : '股东往来'} · 不进损益表、不计税 · ${fmt(split.totalCents)}`
          : (st.side === 'expense' && (!split.gstRegistered || !split.itcEligible))
            ? `全额入成本 ${fmt(split.totalCents)}（${!split.gstRegistered ? '未登记税号' : '该分类不可退进项税'}，进项税 $0.00）`
            : `${st.grossMode ? '含税反算' : '税前另加'} · 税前 ${fmt(split.netCents)} + ${isInc ? '销售税' : '进项税'} ${fmt(split.taxCents)}${split.manual ? ' (手输)' : ''} = ${fmt(split.totalCents)}${taxSplitDetail(split, isInc)}`;

    return `
      <div class="jm-formula-row">
        <button type="button" class="jm-formula-slot ${st.editField === 'amount' ? 'is-active' : ''}" onclick="window.OBB.manual.focusPad('amount')">
          <span class="jm-formula-val num" style="color:${amtTone};">${esc(amountDisp)}</span>
          <span class="jm-formula-lbl">${st.grossMode ? '税前金额' : '金额'}</span>
        </button>
        <span class="jm-formula-op">+</span>
        <button type="button" class="jm-formula-slot ${st.editField === 'tax' ? 'is-active' : ''} ${taxLockedOut ? 'is-disabled' : ''}" ${taxLockedOut ? 'disabled' : ''} onclick="window.OBB.manual.focusPad('tax')">
          <span class="jm-formula-val num" style="color:var(--tax-text);">${esc(taxDispVal)}</span>
          <span class="jm-formula-lbl">税额${split.manual ? ' · 手输' : ''}</span>
        </button>
        <span class="jm-formula-op">=</span>
        <button type="button" class="jm-formula-slot jm-formula-total ${st.editField === 'amount' && st.grossMode ? 'is-gross' : ''}" onclick="window.OBB.manual.focusPad('amount')">
          <span class="jm-formula-val num" style="color:${amtTone};">${esc(totalDisp)}</span>
          <span class="jm-formula-lbl">合计</span>
        </button>
      </div>
      <div class="jm-formula-sub">${esc(note)}${st.manualTaxExpr !== null && !taxLockedOut ? ' <button type="button" class="jm-mini-link" onclick="window.OBB.manual.clearManualTax()">恢复按率算</button>' : ''}</div>
      <input id="jm-amount-input" class="jm-sr-only" readonly inputmode="none" tabindex="-1" aria-label="金额" value="${esc(st.amountExpr)}">
      <input id="jm-tax-display" class="jm-sr-only" readonly inputmode="none" tabindex="-1" aria-label="税额" value="${esc(st.manualTaxExpr !== null ? st.manualTaxExpr : (split.valid ? centsToArg(split.taxCents) : '0.00'))}">`;
  }

  function updateSplitBarOnly() {
    const el = $('jm-split-summary');
    if (!el || !st) return;
    el.innerHTML = renderFormulaInner(computeSplitPreview());
  }

  function renderPadSlotHtml() {
    const isInc = st.side === 'income';
    if (st.textFocused) {
      return `
        <div class="jm-wiz-kb-bar">
          <button type="button" class="btn btn-approve jm-wiz-kb-save" onmousedown="event.preventDefault()" onclick="window.OBB.manual.submit()">确认保存</button>
        </div>`;
    }
    return `
      <div class="jm-pad-5x4 ${isInc ? 'is-inc' : 'is-exp'}">
        <button type="button" class="jm-pad-key" onclick="window.OBB.manual.padKey('1')">1</button>
        <button type="button" class="jm-pad-key" onclick="window.OBB.manual.padKey('2')">2</button>
        <button type="button" class="jm-pad-key" onclick="window.OBB.manual.padKey('3')">3</button>
        <button type="button" class="jm-pad-key is-op" onclick="window.OBB.manual.padKey('+')">+</button>
        <button type="button" class="jm-pad-key is-op" aria-label="退格" onclick="window.OBB.manual.padKey('⌫')">⌫</button>
        <button type="button" class="jm-pad-key" onclick="window.OBB.manual.padKey('4')">4</button>
        <button type="button" class="jm-pad-key" onclick="window.OBB.manual.padKey('5')">5</button>
        <button type="button" class="jm-pad-key" onclick="window.OBB.manual.padKey('6')">6</button>
        <button type="button" class="jm-pad-key is-op" onclick="window.OBB.manual.padKey('-')">−</button>
        <button type="button" class="jm-pad-key is-again" onclick="window.OBB.manual.submitAndNext()">再记</button>
        <button type="button" class="jm-pad-key" onclick="window.OBB.manual.padKey('7')">7</button>
        <button type="button" class="jm-pad-key" onclick="window.OBB.manual.padKey('8')">8</button>
        <button type="button" class="jm-pad-key" onclick="window.OBB.manual.padKey('9')">9</button>
        <div class="jm-pad-dual">
          <button type="button" class="jm-pad-half" onclick="window.OBB.manual.padKey('*')">×</button>
          <button type="button" class="jm-pad-half" onclick="window.OBB.manual.padKey('/')">÷</button>
        </div>
        <button type="button" class="jm-pad-key is-save" onclick="window.OBB.manual.submit()">保存</button>
        <button type="button" class="jm-pad-key is-fn" onclick="window.OBB.manual.padKey('C')">C</button>
        <button type="button" class="jm-pad-key" onclick="window.OBB.manual.padKey('0')">0</button>
        <button type="button" class="jm-pad-key" onclick="window.OBB.manual.padKey('.')">.</button>
        <button type="button" class="jm-pad-key is-op" onclick="window.OBB.manual.padKey('=')">=</button>
      </div>`;
  }

  function updatePadSlotOnly() {
    const slot = $('jm-wiz-pad-slot');
    if (!slot || !st) return false;
    slot.innerHTML = renderPadSlotHtml();
    $('jm-wiz-shell')?.classList.toggle('is-text-focused', Boolean(st.textFocused));
    return true;
  }

  function renderCatChipsHtml(accts, isInc) {
    const wantKind = isInc ? 'revenue' : 'expense';
    const q = st.catQuery.trim().toLowerCase();
    const cats = accts
      .filter((a) => a.kind === wantKind && (!q || ctx.acctName(a.code, a.name).toLowerCase().includes(q) || String(a.code).includes(q) || String(a.name || '').toLowerCase().includes(q)))
      .sort((a, b) => (a.code === st.category ? -1 : b.code === st.category ? 1 : (Number(b.usageCount || 0) - Number(a.usageCount || 0)) || ((COMMON_EXP_RANK.has(a.code) ? COMMON_EXP_RANK.get(a.code) : 99) - (COMMON_EXP_RANK.has(b.code) ? COMMON_EXP_RANK.get(b.code) : 99)) || String(a.code).localeCompare(String(b.code))));
    return `${cats.map((a) => {
      const badge = a.mealsPercent === 50 ? ' · 50%' : (!isInc && a.deductible === false ? ' · 不抵税' : '');
      return `<button type="button" class="jm-cat-chip jm-cat-t${catToneIndex(a.code)} ${st.category === a.code ? 'active' : ''}" onclick="window.OBB.manual.pickCategory('${esc(a.code)}')">${esc(ctx.acctName(a.code, a.name))}${badge}</button>`;
    }).join('')}<button type="button" class="jm-chip is-dashed" onclick="window.OBB.manual.toggleNewCat()">+ 新建分类</button>`;
  }

  function renderReceiptStrip() {
    const r = wb.receipt;
    if (!r) return '';
    const thumbUrl = getReceiptThumbUrl(r.bookId || wb.book, r.receiptId, r.blob);
    const thumb = thumbUrl
      ? `<img class="jm-wiz-rcpt-thumb" src="${thumbUrl}" alt="小票">`
      : `<span class="jm-wiz-rcpt-thumb jm-wiz-rcpt-icon">${icons.render('camera', 16)}</span>`;
    return `
      <div class="jm-wiz-rcpt">
        ${thumb}
        <div class="jm-wiz-rcpt-info">
          <div class="jm-wiz-rcpt-name">${esc(r.name || '小票原图')}</div>
          <div class="jm-wiz-rcpt-sub">${r.status === 'saved' ? '已存云盘' : '已挂载小票（入账自动关联）'}</div>
        </div>
        <button type="button" class="btn btn-ghost btn-xs" onclick="window.OBB.app.previewReceiptByDriveId(${esc(JSON.stringify(r.driveFileId || r.receiptId))})">看原图</button>
        <button type="button" class="btn btn-ghost btn-xs" style="color:var(--expense-text);" onclick="window.OBB.manual.clearWizardReceipt()">移除</button>
      </div>`;
  }

  function render() {
    if (!st) init('expense');
    const bk = bookMeta();
    const accts = allAccounts();
    const isInc = st.side === 'income';
    const payAccts = accts.filter((a) => (a.kind === 'asset' && ['bank', 'cash'].includes(a.subKind)) || (a.kind === 'liability' && a.subKind === 'credit_card') || ['1000', '1010', '2000'].includes(a.code));
    const hasCash = payAccts.some((a) => a.subKind === 'cash');
    const contactNames = ctx.contacts ? ctx.contacts(isInc ? 'customer' : 'vendor') : [];
    const invs = isInc ? openInvoices() : [];
    const { invs: allInvs, ctrs: allCtrs } = !isInc ? allInvoicesAndContracts() : { invs: [], ctrs: [] };
    const presets = TaxRatePrefs.presets(bk);
    const pinnedPct = TaxRatePrefs.pinnedDefaultPct(bk.id);
    const curBookKind = BOOK_KINDS.find((x) => x.id === st.bookKind) || BOOK_KINDS[0];
    const templates = isInc ? REVENUE_SECTION_TEMPLATES : EXPENSE_SECTION_TEMPLATES;
    const split = computeSplitPreview();
    const taxLockedOut = Boolean(st.invoiceId || st.bookKind === 'loan' || st.bookKind === 'equity');
    const labels = sideLabels();
    const fh = 'onfocus="window.OBB.manual.onTextFocus()" onblur="window.OBB.manual.onTextBlur()"';

    return `
      <div id="jm-wiz-shell" class="jm-wiz-shell ${st.textFocused ? 'is-text-focused' : ''}">
        <div class="jm-wiz-top">
          <button type="button" class="btn btn-ghost btn-xs" onclick="window.OBB.manual.close()">取消</button>
          <div class="jm-wiz-title">${st.txId ? `编辑记录 #${esc(st.receiptNo)}` : ''}</div>
          ${st.txId ? '<button type="button" class="btn btn-ghost btn-xs" style="color:var(--expense-text);" onclick="window.OBB.manual.deleteEditingTx()">删除</button>' : '<span class="jm-wiz-top-spacer"></span>'}
        </div>

        <div class="jm-wiz-split">
          <div class="jm-wiz-left">
            <div class="jm-side-switch">
              <button type="button" class="jm-side-btn is-exp ${!isInc ? 'active' : ''}" onclick="window.OBB.manual.setSide('expense')">${esc(labels.exp)}</button>
              <button type="button" class="jm-side-btn is-inc ${isInc ? 'active' : ''}" onclick="window.OBB.manual.setSide('income')">${esc(labels.inc)}</button>
            </div>

            <div class="jm-wiz-scroll">
              <div class="jm-wiz-party-row">
                <input class="mf-input jm-wiz-party-inp" name="counterparty" list="mf-contacts-dl" autocomplete="off"
                  placeholder="${isInc ? '客户名称（可留空）' : '商家 / 供应商（如 Costco）'}" value="${esc(st.counterparty)}"
                  ${fh} oninput="window.OBB.manual.onCounterpartyInput(this.value)">
                <datalist id="mf-contacts-dl">${[...new Set(contactNames)].map((n) => `<option value="${esc(n)}"></option>`).join('')}</datalist>
                <div class="jm-wiz-sq-group">
                  <button type="button" class="jm-sq-btn ${st.dateOpen || st.date !== today() ? 'active' : ''}" title="日期 ${esc(st.date)}" onclick="window.OBB.manual.toggleDatePicker()">日历</button>
                  <button type="button" class="jm-sq-btn" title="拍照小票" onclick="window.OBB.manual.pickReceipt('camera')">拍照</button>
                  <button type="button" class="jm-sq-btn" title="从相册选图" onclick="window.OBB.manual.pickReceipt('library')">相册</button>
                  <button type="button" class="jm-sq-btn" title="选择文件" onclick="window.OBB.manual.pickReceipt('file')">文件</button>
                </div>
              </div>

              ${st.dateOpen || st.date !== today() ? `
                <div class="jm-wiz-date-row">
                  <span class="mf-label">记账日期</span>
                  <input class="mf-input" style="flex:1;min-height:36px;" type="date" name="date" value="${esc(st.date)}" ${fh} onchange="window.OBB.manual.onDateChange(this.value)">
                  <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.manual.quickAddContact()">+ 存联系人</button>
                </div>` : ''}

              <div class="jm-wiz-duo">
                <input class="mf-input jm-wiz-sm-inp" type="search" name="catQuery" placeholder="搜分类…" value="${esc(st.catQuery)}" ${fh} oninput="window.OBB.manual.filterCats(this.value)">
                <input class="mf-input jm-wiz-sm-inp" name="memo" placeholder="备注（如 厨房买线管）" value="${esc(st.memo)}" ${fh} oninput="window.OBB.manual.onMemoInput(this.value)">
              </div>

              <div class="jm-hscroll" role="group" aria-label="资金账户">
                ${payAccts.map((a) => `<button type="button" class="jm-chip ${!st.unpaidBill && st.payAccount === a.code ? 'active' : ''}" onclick="window.OBB.manual.setPayAccount('${esc(a.code)}')">${esc(ctx.acctName(a.code, a.name))}</button>`).join('')}
                ${!hasCash ? '<button type="button" class="jm-chip is-dashed" onclick="window.OBB.manual.enableCash()">+ 备用现金</button>' : ''}
              </div>

              ${!isInc && !st.txId ? `
                <div class="jm-wiz-credit-row">
                  <button type="button" class="jm-chip is-warn ${st.unpaidBill ? 'active' : ''}" onclick="window.OBB.manual.toggleUnpaidBill()">${st.unpaidBill ? '✓ 赊账/挂账（应付）' : '赊账 / 挂账'}</button>
                  ${allInvs.length ? `<select class="mf-input jm-wiz-link-sel" name="costInvoiceId" ${fh} onchange="window.OBB.manual.onCostInvoiceChange(this.value)"><option value="">关联发票算毛利…</option>${allInvs.map((d) => `<option value="${esc(d.id)}" ${st.costInvoiceId === d.id ? 'selected' : ''}>${esc(d.docNumber)} · ${esc(d.payload?.customerName || '')}</option>`).join('')}</select>` : ''}
                  ${allCtrs.length ? `<select class="mf-input jm-wiz-link-sel" name="contractId" ${fh} onchange="window.OBB.manual.onContractChange(this.value)"><option value="">关联合同…</option>${allCtrs.map((d) => `<option value="${esc(d.id)}" ${st.contractId === d.id ? 'selected' : ''}>${esc(d.docNumber)} · ${esc(d.payload?.customerName || '')}</option>`).join('')}</select>` : ''}
                </div>` : ''}

              ${isInc && invs.length ? `
                <div class="jm-wiz-credit-row">
                  <select class="mf-input jm-wiz-link-sel" name="invoiceId" ${fh} onchange="window.OBB.manual.pickInvoiceToSettle(this.value)">
                    <option value="">核销未结清发票（可选，不重复计税）</option>
                    ${invs.map((d) => `<option value="${esc(d.id)}" ${st.invoiceId === d.id ? 'selected' : ''}>${esc(d.docNumber)} · ${esc(d.payload?.customerName || d.summary)} · 未收 ${fmt(d.openCents)}</option>`).join('')}
                  </select>
                </div>` : ''}

              ${st.bookKind === 'operating' && !st.invoiceId ? `
                <div class="jm-wiz-cats">
                  <div id="jm-cat-flow-list" class="jm-cat-flow">${renderCatChipsHtml(accts, isInc)}</div>
                  ${st.showNewCat ? `
                    <div class="jm-newcat-box">
                      <input class="mf-input" name="newCatName" placeholder="新分类名称（如 工地午餐 / 模具耗材）" value="${esc(st.newCatName)}" ${fh}>
                      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px;">
                        <select class="mf-input" style="flex:1;min-width:170px;" name="newCatTpl" ${fh}>
                          ${templates.map((t) => `<option value="${esc(t.code)}" ${st.newCatTpl === t.code ? 'selected' : ''}>${esc(t.label)}</option>`).join('')}
                        </select>
                        <button type="button" class="btn btn-primary btn-sm" onclick="window.OBB.manual.createCategory()">创建并选中</button>
                      </div>
                    </div>` : ''}
                </div>` : ''}

              <div class="jm-wiz-kind-block">
                <div class="jm-hscroll" role="group" aria-label="入账性质">
                  ${BOOK_KINDS.map((k) => `<button type="button" class="jm-chip ${st.bookKind === k.id ? 'active' : ''}" onclick="window.OBB.manual.setBookKind('${k.id}')">${esc(KIND_SHORT[k.id] || k.label)}</button>`).join('')}
                </div>
                <div class="jm-inline-note">${esc(isInc ? curBookKind.hintInc : curBookKind.hintExp)}</div>
              </div>

              ${renderReceiptStrip()}
            </div>
          </div>

          <div class="jm-wiz-dock">
            <div class="jm-formula-card ${isInc ? 'is-inc' : 'is-exp'}" id="jm-split-summary">${renderFormulaInner(split)}</div>

            ${!taxLockedOut ? `
              <div class="jm-hscroll jm-tax-strip" role="group" aria-label="税率与含税切换">
                <button type="button" class="jm-tax-chip ${st.grossMode ? 'active' : ''}" onclick="window.OBB.manual.setGrossMode(${!st.grossMode})">${st.grossMode ? '✓ 含税' : '○ 不含税'}</button>
                ${presets.map((p) => {
                  const active = st.manualTaxExpr === null && pctKey(p) === pctKey(st.taxPct);
                  const isPin = pinnedPct !== null && pctKey(p) === pctKey(pinnedPct);
                  return `<span class="jm-tax-pill-wrap">
                    <button type="button" class="jm-tax-chip ${active ? 'active' : ''}"
                      onpointerdown="window.OBB.manual.startTaxLongPress(${p})" onpointerup="window.OBB.manual.cancelTaxLongPress()" onpointerleave="window.OBB.manual.cancelTaxLongPress()"
                      onclick="window.OBB.manual.pickTaxPct(${p})">${p === 0 ? '0%' : fmtPct(p)}</button>
                    <button type="button" class="jm-tax-star ${isPin ? 'is-pinned' : ''}" title="${isPin ? '取消默认税率' : '设为默认税率'}" onclick="window.OBB.manual.pinTaxRate(${p})">${isPin ? '★' : '☆'}</button>
                  </span>`;
                }).join('')}
                <label class="jm-custom-tax" title="自定义税率百分比">
                  <input type="number" step="0.001" min="0" max="60" placeholder="自定义" value="${presets.some((p) => pctKey(p) === pctKey(st.taxPct)) ? '' : st.taxPct}" ${fh} onchange="window.OBB.manual.setCustomTaxPct(this.value)">
                  <span>%</span>
                </label>
              </div>` : ''}

            <div id="jm-wiz-pad-slot">${renderPadSlotHtml()}</div>
          </div>
        </div>
      </div>`;
  }

  function applyReceiptOcr(parsed) {
    if (!st) return;
    syncDomInputs();
    if (parsed) {
      if (!st.counterparty.trim() && parsed.merchant) st.counterparty = String(parsed.merchant);
      if (!st.amountExpr.trim() && parsed.amount !== undefined && Number(parsed.amount) > 0) st.amountExpr = Number(parsed.amount).toFixed(2);
      if (st.manualTaxExpr === null && parsed.taxAmount !== undefined && Number(parsed.taxAmount) >= 0) st.manualTaxExpr = Number(parsed.taxAmount).toFixed(2);
      if (st.date === today() && parsed.date) st.date = parsed.date;
      const pm = parsed.paymentMethod || (parsed.suggestedAccountType === 'chequing' ? 'bank' : parsed.suggestedAccountType);
      if (pm === 'cash') {
        const res = ensureBookCatalog(true);
        st.payAccount = res?.cashAccountCode || '1010';
      } else if (pm === 'credit_card') {
        st.payAccount = '2000';
      } else if (pm === 'bank') {
        st.payAccount = '1000';
      }
    }
    onRerender();
  }

  function commitEntry(keepOpen = false) {
    syncDomInputs();
    const amt = evalExprCents(st.amountExpr);
    if (!amt.valid || amt.cents <= 0) { toast('请先输入大于 0 的金额。', 'error'); return; }
    const bId = ctx.book();
    const isInc = st.side === 'income';
    const hasManualTax = st.manualTaxExpr !== null && String(st.manualTaxExpr).trim() !== '';
    const manualTax = hasManualTax ? evalTaxExprCents(st.manualTaxExpr) : null;
    const manualTaxValid = Boolean(manualTax && manualTax.valid && manualTax.cents >= 0);

    if (st.txId) {
      const ok = act(() => {
        ctx.rpc('ledger.amendStandaloneJournal', {
          bookId: bId, txId: st.txId, entryKind: isInc ? 'income' : 'expense',
          amountCents: amt.cents, amountIsGross: st.grossMode,
          date: st.date || today(), memo: st.memo.trim() || st.counterparty.trim() || '修改记录',
          paymentAccount: st.unpaidBill ? '2100' : (st.payAccount || '1000'),
          ...(st.category ? (isInc ? { revenueAccount: st.category } : { expenseAccount: st.category }) : {}),
          ...(manualTaxValid ? { explicitTaxCents: manualTax.cents } : { taxRate: st.taxPct / 100 }),
        });
        persist();
        return true;
      }, '记录已更新 ✓');
      if (ok) {
        try { window.dispatchEvent(new CustomEvent('obb:tx-amended', { detail: { txId: st.txId, entryKind: isInc ? 'income' : 'expense', totalCents: amt.cents, memo: st.memo.trim() || st.counterparty.trim(), date: st.date } })); } catch { /* 无 CustomEvent 的环境忽略 */ }
        closeModal('obb-manual');
      }
      return;
    }

    const args = { amount: centsToArg(amt.cents), date: st.date || today(), book_kind: st.bookKind };
    if (st.memo.trim()) args.memo = st.memo.trim();

    if (isInc) {
      if (st.counterparty.trim()) args.customer = st.counterparty.trim();
      args.deposit_account = st.payAccount || '1000';
      if (st.invoiceId) {
        args.invoice_id = st.invoiceId;
      } else {
        args.treat_as_new_income = true;
        if (st.bookKind === 'operating' && st.category) args.revenue_account = st.category;
        if (st.bookKind === 'operating' || st.bookKind === 'asset') {
          args.amount_is_gross = st.grossMode;
          args.tax_rate = st.taxPct / 100;
          if (manualTaxValid) { args.tax_amount = centsToArg(manualTax.cents); args.explicit_tax_cents = manualTax.cents; }
        }
      }
      const ok = act(() => ownerDo('propose_income_or_payment', { ...args, reasoning: '老板记一笔收款', source_ref: 'jm-entry-form' }), st.invoiceId ? '已核销发票收款 ✓' : '收入已入账 ✓');
      if (!ok) return;
      TaxRatePrefs.recordUse(bId, st.taxPct);
      EntryPrefs.patch(bId, { payAccount: st.payAccount, incCategory: st.category || '4000', grossMode: st.grossMode });
    } else {
      if (st.counterparty.trim()) args.merchant = st.counterparty.trim();
      args.payment_account = st.unpaidBill ? '2100' : (st.payAccount || '1000');
      if (st.bookKind === 'operating' && st.category) args.expense_account = st.category;
      if (st.costInvoiceId) args.cost_invoice_id = st.costInvoiceId;
      if (st.contractId) args.contract_id = st.contractId;
      if (st.bookKind === 'operating' || st.bookKind === 'asset') {
        args.amount_is_gross = st.grossMode;
        args.tax_rate = st.taxPct / 100;
        if (manualTaxValid) { args.tax_amount = centsToArg(manualTax.cents); args.explicit_tax_cents = manualTax.cents; }
      }
      const ok = act(() => ownerDo('propose_expense', { ...args, reasoning: '老板记一笔支出', source_ref: 'jm-entry-form' }), st.unpaidBill ? '已登记为应付账单 ✓' : '支出已入账 ✓');
      if (!ok) return;
      TaxRatePrefs.recordUse(bId, st.taxPct);
      EntryPrefs.patch(bId, { payAccount: st.payAccount, expCategory: st.category, grossMode: st.grossMode });
    }

    if (keepOpen) {
      wb.onClearReceipt?.();
      st.txId = ''; st.receiptNo = ''; st.amountExpr = ''; st.manualTaxExpr = null;
      st.memo = ''; st.invoiceId = ''; st.editField = 'amount'; st.textFocused = false;
      onRerender();
    } else {
      closeModal('obb-manual');
    }
  }

  function padKey(key) {
    if (!st) return;
    syncDomInputs();
    const field = st.editField === 'tax' ? 'manualTaxExpr' : 'amountExpr';
    let cur = String(st[field] ?? '');
    if (key === 'C') {
      if (field === 'manualTaxExpr') { st.manualTaxExpr = null; onRerender(); return; }
      cur = '';
    } else if (key === '⌫') {
      cur = cur.slice(0, -1);
      if (field === 'manualTaxExpr' && cur === '') { st.manualTaxExpr = null; onRerender(); return; }
    } else if (key === '=') {
      const ev = evalExprCents(cur);
      if (ev.valid) cur = ev.display;
      else toast('算式不完整或除以 0', 'error');
    } else {
      cur += key;
    }
    st[field] = cur;
    updateSplitBarOnly();
  }

  function installDesktopKeyboard() {
    if (keyListenerInstalled || typeof document === 'undefined') return;
    keyListenerInstalled = true;
    document.addEventListener('keydown', (e) => {
      const modalEl = $('obb-manual');
      if (!modalEl || !modalEl.classList.contains('active') || !st) return;
      const tag = document.activeElement?.tagName;
      if ((tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') && !document.activeElement?.readOnly) return;
      if (/^[0-9.]$/.test(e.key) || ['+', '-', '*', '/'].includes(e.key)) { e.preventDefault(); padKey(e.key); }
      else if (e.key === 'Backspace') { e.preventDefault(); padKey('⌫'); }
      else if (e.key === 'Enter') { e.preventDefault(); commitEntry(false); }
      else if (e.key === 'Escape') { e.preventDefault(); closeModal('obb-manual'); }
    });
  }

  return {
    init, render, updateSplitBarOnly, applyReceiptOcr, commitEntry, padKey,
    getState: () => st,
    setSide: (s) => {
      syncDomInputs();
      const nextSide = s === 'income' ? 'income' : 'expense';
      if (st.txId) {
        if (st.side !== nextSide) {
          st.side = nextSide;
          st.unpaidBill = false;
          st.invoiceId = '';
          st.category = nextSide === 'income' ? '4000' : '9270';
          st.catQuery = '';
          st.showNewCat = false;
          st.newCatTpl = nextSide === 'income' ? '4000' : '9130';
        }
        onRerender();
        return;
      }
      init(nextSide, {
        amount: st.amountExpr,
        taxAmount: st.manualTaxExpr !== null ? st.manualTaxExpr : undefined,
        taxRate: st.taxPct / 100,
        amountIsGross: st.grossMode,
        date: st.date,
        bookKind: st.bookKind,
        paymentAccount: st.payAccount,
        merchant: st.counterparty,
        customer: st.counterparty,
        memo: st.memo,
      });
      onRerender();
    },
    setBookKind: (bk) => { syncDomInputs(); st.bookKind = bk; onRerender(); },
    focusPad: (target) => {
      st.editField = target === 'tax' ? 'tax' : 'amount';
      if (st.textFocused) { st.textFocused = false; updatePadSlotOnly(); }
      updateSplitBarOnly();
    },
    onAmountInput: (v) => { st.amountExpr = v; st.editField = 'amount'; updateSplitBarOnly(); },
    onTaxInput: (v) => { st.manualTaxExpr = v === '' ? null : String(v); st.editField = 'tax'; updateSplitBarOnly(); },
    clearManualTax: () => { syncDomInputs(); st.manualTaxExpr = null; st.editField = 'amount'; onRerender(); },
    setGrossMode: (g) => { syncDomInputs(); st.grossMode = Boolean(g); st.manualTaxExpr = null; onRerender(); },
    pickTaxPct: (pct) => { if (longPressFired) { longPressFired = false; return; } syncDomInputs(); st.taxPct = normPct(pct); st.manualTaxExpr = null; onRerender(); },
    pinTaxRate: (pct) => {
      syncDomInputs();
      const bId = ctx.book(), target = normPct(pct), cur = TaxRatePrefs.pinnedDefaultPct(bId);
      if (cur !== null && pctKey(cur) === pctKey(target)) { TaxRatePrefs.setPinnedDefaultPct(bId, null); toast('已恢复跟随账本所在省/州税率。'); }
      else { TaxRatePrefs.setPinnedDefaultPct(bId, target); st.taxPct = target; st.manualTaxExpr = null; toast(`已将 ${fmtPct(target)} 设为默认税率 ★`, 'ok'); }
      onRerender();
    },
    startTaxLongPress: (pct) => {
      clearTimeout(longPressTimer); longPressFired = false;
      longPressTimer = setTimeout(() => {
        longPressFired = true;
        TaxRatePrefs.setPinnedDefaultPct(ctx.book(), normPct(pct));
        st.taxPct = normPct(pct); st.manualTaxExpr = null;
        toast(`已将 ${fmtPct(pct)} 设为默认税率 ★`, 'ok');
        onRerender();
      }, 500);
    },
    cancelTaxLongPress: () => clearTimeout(longPressTimer),
    setCustomTaxPct: (val) => {
      syncDomInputs();
      const n = normPct(val);
      if (n >= 0 && n <= 60) { st.taxPct = n; st.manualTaxExpr = null; TaxRatePrefs.rememberCustom(ctx.book(), n); onRerender(); }
    },
    pinTaxDefault: () => {
      syncDomInputs();
      const bId = ctx.book(), cur = TaxRatePrefs.pinnedDefaultPct(bId);
      if (cur !== null && pctKey(cur) === pctKey(st.taxPct)) { TaxRatePrefs.setPinnedDefaultPct(bId, null); toast('已恢复跟随账本所在省/州税率。'); }
      else { TaxRatePrefs.setPinnedDefaultPct(bId, st.taxPct); toast(`已将 ${fmtPct(st.taxPct)} 设为默认税率 ★`, 'ok'); }
      onRerender();
    },
    onCounterpartyInput: (v) => { st.counterparty = v; },
    onMemoInput: (v) => { st.memo = v; },
    onDateChange: (v) => { st.date = v || today(); },
    toggleDatePicker: () => { syncDomInputs(); st.dateOpen = !st.dateOpen; onRerender(); },
    onPaySelect: (v) => { if (v === '__unpaid__') st.unpaidBill = true; else if (v) { st.unpaidBill = false; st.payAccount = v; } },
    onCostInvoiceChange: (v) => { st.costInvoiceId = v; },
    onContractChange: (v) => { st.contractId = v; },
    quickAddContact: () => {
      syncDomInputs();
      const name = st.counterparty.trim();
      if (!name) { toast('请先输入客户或商家名称，再点「+ 存联系人」。', 'info'); return; }
      act(() => { ctx.rpc('contact.upsert', { bookId: ctx.book(), name, role: st.side === 'income' ? 'customer' : 'vendor' }); persist(); }, `已保存联系人「${esc(name)}」✓`);
    },
    pickInvoiceToSettle: (invId) => {
      syncDomInputs(); st.invoiceId = invId;
      if (invId) {
        const d = openInvoices().find((x) => x.id === invId);
        if (d) { st.amountExpr = centsToArg(d.openCents); st.counterparty = d.payload?.customerName || st.counterparty; st.manualTaxExpr = null; }
      }
      onRerender();
    },
    toggleUnpaidBill: () => { syncDomInputs(); st.unpaidBill = !st.unpaidBill; onRerender(); },
    setPayAccount: (code) => { syncDomInputs(); st.payAccount = code; st.unpaidBill = false; onRerender(); },
    enableCash: () => { syncDomInputs(); const res = ensureBookCatalog(true); st.payAccount = res?.cashAccountCode || '1010'; st.unpaidBill = false; onRerender(); },
    filterCats: (q) => {
      st.catQuery = q;
      const box = $('jm-cat-flow-list');
      if (box) { box.innerHTML = renderCatChipsHtml(allAccounts(), st.side === 'income'); return; }
      syncDomInputs(); onRerender();
    },
    pickCategory: (code) => { syncDomInputs(); st.category = st.category === code ? '' : code; onRerender(); },
    toggleNewCat: () => { syncDomInputs(); st.showNewCat = !st.showNewCat; onRerender(); },
    createCategory: () => {
      syncDomInputs();
      const name = st.newCatName.trim();
      if (!name) { toast('请输入新分类名称。', 'error'); return; }
      const res = act(() => {
        const created = ctx.rpc('ledger.upsertAccount', { bookId: ctx.book(), name, kind: st.side === 'income' ? 'revenue' : 'expense', templateCode: st.newCatTpl });
        persist(); return created;
      }, `已新建分类「${esc(name)}」✓`);
      if (res?.code) { st.category = res.code; st.showNewCat = false; st.newCatName = ''; onRerender(); }
    },
    onTextFocus: () => {
      clearTimeout(blurTimer);
      if (st && !st.textFocused) {
        st.textFocused = true;
        if (!updatePadSlotOnly()) onRerender();
      }
    },
    onTextBlur: () => {
      clearTimeout(blurTimer);
      blurTimer = setTimeout(() => {
        if (!st) return;
        const active = typeof document !== 'undefined' ? document.activeElement : null;
        const inText = active && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName) && !active.readOnly;
        if (!inText && st.textFocused) {
          st.textFocused = false;
          if (!updatePadSlotOnly()) onRerender();
        }
      }, 140);
    },
    pickReceipt: (source) => { syncDomInputs(); ctx.captureReceipt?.({ source, wizardOnly: true }); },
    clearWizardReceipt: () => { wb.onClearReceipt?.(); onRerender(); },
    deleteEditingTx: () => {
      if (!st?.txId) return;
      const ok = act(() => { ctx.rpc('ledger.voidJournal', { bookId: ctx.book(), txId: st.txId, standaloneOnly: true }); persist(); return true; }, '已删除该笔记录 ✓');
      if (ok) closeModal('obb-manual');
    },
  };
}
