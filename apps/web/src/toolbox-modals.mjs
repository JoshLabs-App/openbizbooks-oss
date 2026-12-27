// 用途：【工具箱】固定收支、供应商账单与到期提醒弹窗及单据核销动作。

import {
  wb, $, esc, today, uid, fmt, toast, explain, modal, closeModal,
  rpc, tool, acctName, ownerDo, act,
} from './wb-state.mjs';
import { RECURRING_FREQ_LABELS, RECURRING_PRIORITY_LABELS } from './toolbox.mjs';
import { syncJoshMoneyModules } from './toolbox-invoicing-assets.mjs';

let recurringTab = 'recurring_entry';
let recurringListFilter = 'all';
let recurringPreviewTimer = null;

function recurringVal(name) {
  return ($('obb-recurring')?.querySelector(`[name="${name}"]`)?.value ?? '').trim();
}
function recurringChecked(name) {
  return $('obb-recurring')?.querySelector(`[name="${name}"]:checked`)?.value;
}

async function upgradeLegacyRecurring() {
  const rep = await syncJoshMoneyModules(false);
  if (rep && $('obb-recurring')?.classList.contains('open')) {
    recurringTab = 'list';
    renderRecurringModal();
  }
}

function listRecurringDocs() {
  try {
    return tool('query_ledger', { scope: 'documents', module_id: 'mod-recurring', limit: 200 }).items || [];
  } catch { return []; }
}

function openRecurringModal(tab) {
  if (tab) {
    recurringTab = tab;
  } else {
    recurringTab = listRecurringDocs().length ? 'list' : 'recurring_entry';
  }
  renderRecurringModal();
}

function setRecurringListFilter(filter) {
  recurringListFilter = filter;
  renderRecurringModal();
}

function switchRecurringTab(tab) {
  recurringTab = tab;
  renderRecurringModal();
}

function buildRecurringArgs() {
  const clean = (s) => String(s || '').replace(/[$,\s]/g, '');
  const taxMode = recurringChecked('tax') || 'gross';
  const taxExtra = taxMode === 'gross' ? { amount_is_gross: true }
    : taxMode === 'net' ? { amount_is_gross: false }
      : { tax_exempt: true, tax_rate: 0 };

  if (recurringTab === 'recurring_entry') {
    const a = {
      doc_type: 'recurring_entry',
      title: recurringVal('title'),
      direction: recurringVal('direction') || 'expense',
      frequency: recurringVal('frequency') || 'monthly',
      amount: clean(recurringVal('amount')),
      date: recurringVal('date') || today(),
      ...taxExtra,
    };
    if (recurringVal('memo')) a.memo = recurringVal('memo');
    return a;
  }
  if (recurringTab === 'bill') {
    const a = {
      doc_type: 'bill',
      vendor: recurringVal('vendor'),
      amount: clean(recurringVal('amount')),
      date: recurringVal('date') || today(),
      ...taxExtra,
    };
    if (recurringVal('due_date')) a.due_date = recurringVal('due_date');
    if (recurringVal('bill_number')) a.bill_number = recurringVal('bill_number');
    if (recurringVal('expense_account')) a.expense_account = recurringVal('expense_account');
    if (recurringVal('memo')) a.memo = recurringVal('memo');
    return a;
  }
  const a = {
    doc_type: 'reminder',
    title: recurringVal('title'),
    due_date: recurringVal('due_date') || today(),
    frequency: recurringVal('frequency') || 'once',
    priority: recurringVal('priority') || 'important_not_urgent',
    lead_days: Number(recurringVal('lead_days') || 7),
  };
  if (recurringVal('amount')) a.amount = clean(recurringVal('amount'));
  if (recurringVal('memo')) a.memo = recurringVal('memo');
  return a;
}

function previewRecurring() {
  const box = $('rec-preview');
  if (!box || recurringTab === 'list') return;
  const args = buildRecurringArgs();
  const ready = recurringTab === 'bill'
    ? (args.vendor && args.amount)
    : recurringTab === 'reminder'
      ? (args.title && args.due_date)
      : (args.title && args.amount);
  if (!ready) {
    box.innerHTML = '<span class="mf-hint">填好必填项后，这里显示账本内核算出的金额与到期安排。</span>';
    return;
  }
  try {
    const r = tool('propose_recurring_or_bill', { ...args, idempotency_key: uid(), dry_run: true });
    const c = r.card || {};
    box.innerHTML = `<div class="mf-preview-row"><span>${esc(c.title || '预览')}</span><strong class="num">${c.totalCents ? fmt(c.totalCents) : '提醒'}</strong></div>
      ${c.taxCents ? `<div class="mf-preview-row mf-sub"><span>其中税额</span><span class="num" style="color:var(--tax-text);">${fmt(c.taxCents)}</span></div>` : ''}
      <div class="mf-hint">由账本内核校验，确认后保存。</div>`;
  } catch (e) {
    box.innerHTML = `<span class="mf-error">${explain(e)}</span>`;
  }
}

function scheduleRecurringPreview() {
  clearTimeout(recurringPreviewTimer);
  recurringPreviewTimer = setTimeout(previewRecurring, 180);
}

function submitRecurring() {
  const args = buildRecurringArgs();
  act(() => {
    ownerDo('propose_recurring_or_bill', { ...args, reasoning: '老板在工具箱记固定收支 / 账单 / 提醒', source_ref: 'toolbox-recurring' });
    recurringTab = 'list';
    renderRecurringModal();
  }, '已保存。');
}

function payBill(docId) {
  act(() => {
    ownerDo('propose_pay_bill', { bill_id: docId, date: today(), reasoning: '老板付款核销供应商账单', source_ref: 'toolbox-recurring' });
    if ($('obb-recurring')?.classList.contains('open')) renderRecurringModal();
  }, '账单已付款核销并入账。');
}

function issueModuleDoc(docId, refreshFn) {
  act(() => {
    ownerDo('propose_document_transition', { doc_id: docId, action: 'issue', reasoning: '老板在工具箱确认发出', source_ref: 'toolbox' });
    if (typeof refreshFn === 'function') refreshFn();
  }, '已启用并锁定。');
}

function renderRecurringModal() {
  const items = listRecurringDocs();
  const tabs = [
    { id: 'recurring_entry', label: '固定收支' },
    { id: 'bill', label: '供应商账单' },
    { id: 'reminder', label: '到期提醒' },
    { id: 'list', label: `已有记录 (${items.length})` },
  ];
  const accts = (rpc('ledger.accountBalances', { bookId: wb.book }).accounts || []).filter((a) => a.kind === 'expense' && !a.archived);
  const vendors = (() => { try { return (rpc('contact.list', { bookId: wb.book, role: 'vendor' }).contacts || []).map((c) => c.name); } catch { return []; } })();

  let bodyHtml = '';
  if (recurringTab === 'list') {
    const typeLabel = { recurring_entry: '固定收支', bill: '账单', reminder: '提醒' };
    const statusLabel = { draft: '草稿', issued: '启用中', sent: '待处理', partial: '部分结清', paid: '已完成', archived: '已停用', void: '已作废' };
    const recCount = items.filter((d) => d.docType === 'recurring_entry').length;
    const billCount = items.filter((d) => d.docType === 'bill').length;
    const remCount = items.filter((d) => d.docType === 'reminder').length;
    const shown = recurringListFilter === 'all' ? items : items.filter((d) => d.docType === recurringListFilter);
    bodyHtml = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:var(--space-2);flex-wrap:wrap;margin-bottom:var(--space-2);">
        <div class="mf-tabs" style="margin:0;">
          <button class="seg-btn ${recurringListFilter === 'all' ? 'active' : ''}" onclick="window.OBB.app.setRecurringListFilter('all')">全部 (${items.length})</button>
          <button class="seg-btn ${recurringListFilter === 'recurring_entry' ? 'active' : ''}" onclick="window.OBB.app.setRecurringListFilter('recurring_entry')">固定收支 (${recCount})</button>
          <button class="seg-btn ${recurringListFilter === 'bill' ? 'active' : ''}" onclick="window.OBB.app.setRecurringListFilter('bill')">账单 (${billCount})</button>
          <button class="seg-btn ${recurringListFilter === 'reminder' ? 'active' : ''}" onclick="window.OBB.app.setRecurringListFilter('reminder')">提醒 (${remCount})</button>
        </div>
        <button class="btn btn-secondary btn-xs" onclick="window.OBB.app.upgradeLegacyRecurring()">同步旧版记录</button>
      </div>
      <div class="tb-sublist">
        ${shown.length ? shown.map((d) => {
          const open = (d.totalCents || 0) - (d.paidCents || 0);
          const freq = d.payload?.frequency ? ` · ${RECURRING_FREQ_LABELS[d.payload.frequency] || d.payload.frequency}` : '';
          const memo = d.payload?.memo ? ` · ${d.payload.memo}` : '';
          const canIssue = d.status === 'draft';
          const canPay = d.docType === 'bill' && open > 0 && d.status !== 'void';
          return `
            <div class="tb-subcard">
              <div class="tb-subcard-main">
                <div class="tb-subcard-title">
                  <span class="pill pill-subtle">${esc(typeLabel[d.docType] || d.docType)}</span>
                  <span>${esc(d.payload?.name || d.payload?.vendorName || d.payload?.title || d.docNumber)}</span>
                </div>
                <div class="tb-subcard-meta">${esc(d.docNumber)} · ${esc(statusLabel[d.status] || d.status)}${d.dueDate ? ` · 到期 ${esc(d.dueDate)}` : ''}${esc(freq)}${esc(memo)}</div>
              </div>
              <div class="tb-subcard-right">
                ${d.totalCents ? `<strong class="num">${fmt(d.totalCents)}</strong>` : ''}
                ${d.docType === 'bill' && open > 0 && d.status !== 'void' ? `<span class="pill pill-expense">未付 ${fmt(open)}</span>` : ''}
                <div class="tb-subcard-btns">
                  ${canIssue ? `<button class="btn btn-secondary btn-xs" onclick="window.OBB.app.issueModuleDoc('${esc(d.id)}', () => window.OBB.app.openRecurringModal('list'))">启用 / 发出</button>` : ''}
                  ${canPay ? `<button class="btn btn-primary btn-xs" onclick="window.OBB.app.payBill('${esc(d.id)}')">付款核销</button>` : ''}
                </div>
              </div>
            </div>`;
        }).join('') : '<div class="ch-empty">还没有固定收支、账单或提醒。切换到前面几个标签页添加，或点右上角同步旧版记录。</div>'}
      </div>`;
  } else {
    const taxBlock = `
      <label class="mf-field"><span class="mf-label">税</span>
        <div class="mf-seg">
          <label><input type="radio" name="tax" value="gross" checked> 金额含税</label>
          <label><input type="radio" name="tax" value="net"> 不含税（内核另加）</label>
          <label><input type="radio" name="tax" value="exempt"> 免税</label>
        </div>
      </label>`;
    if (recurringTab === 'recurring_entry') {
      bodyHtml = `
        <label class="mf-field"><span class="mf-label">项目名称 *</span><input class="mf-input" name="title" placeholder="例如 办公室房租、软件订阅"></label>
        <div class="mf-row">
          <label class="mf-field"><span class="mf-label">收支方向</span>
            <select class="mf-input" name="direction"><option value="expense">固定支出</option><option value="income">固定收入</option></select></label>
          <label class="mf-field"><span class="mf-label">重复周期</span>
            <select class="mf-input" name="frequency">${['monthly', 'weekly', 'biweekly', 'quarterly', 'yearly'].map((f) => `<option value="${f}">${RECURRING_FREQ_LABELS[f]}</option>`).join('')}</select></label>
        </div>
        <div class="mf-row">
          <label class="mf-field"><span class="mf-label">金额 *</span><input class="mf-input" name="amount" inputmode="decimal" placeholder="例如 1800.00"></label>
          <label class="mf-field"><span class="mf-label">开始日期</span><input class="mf-input" name="date" type="date" value="${esc(today())}"></label>
        </div>
        ${taxBlock}
        <label class="mf-field"><span class="mf-label">备注</span><input class="mf-input" name="memo" placeholder="可不填"></label>`;
    } else if (recurringTab === 'bill') {
      bodyHtml = `
        <datalist id="rec-vendors">${[...new Set(vendors)].map((n) => `<option value="${esc(n)}"></option>`).join('')}</datalist>
        <label class="mf-field"><span class="mf-label">供应商 *</span><input class="mf-input" name="vendor" list="rec-vendors" autocomplete="off" placeholder="例如 Rogers、供货商名称"></label>
        <div class="mf-row">
          <label class="mf-field"><span class="mf-label">金额 *</span><input class="mf-input" name="amount" inputmode="decimal" placeholder="例如 320.00"></label>
          <label class="mf-field"><span class="mf-label">账单号</span><input class="mf-input" name="bill_number" placeholder="可不填"></label>
        </div>
        <div class="mf-row">
          <label class="mf-field"><span class="mf-label">账单日期</span><input class="mf-input" name="date" type="date" value="${esc(today())}"></label>
          <label class="mf-field"><span class="mf-label">到期日</span><input class="mf-input" name="due_date" type="date"><span class="mf-hint">不填默认 30 天后到期</span></label>
        </div>
        <label class="mf-field"><span class="mf-label">支出科目</span>
          <select class="mf-input" name="expense_account"><option value="">按商家记忆自动选</option>${accts.map((a) => `<option value="${esc(a.code)}">${esc(acctName(a.code, a.name))}</option>`).join('')}</select></label>
        ${taxBlock}
        <label class="mf-field"><span class="mf-label">备注</span><input class="mf-input" name="memo" placeholder="可不填"></label>`;
    } else {
      bodyHtml = `
        <label class="mf-field"><span class="mf-label">提醒事项 *</span><input class="mf-input" name="title" placeholder="例如 申报季度销售税、营业执照续期"></label>
        <div class="mf-row">
          <label class="mf-field"><span class="mf-label">到期日期 *</span><input class="mf-input" name="due_date" type="date" value="${esc(today())}"></label>
          <label class="mf-field"><span class="mf-label">提前几天提醒</span><input class="mf-input" name="lead_days" type="number" min="0" value="7"></label>
        </div>
        <div class="mf-row">
          <label class="mf-field"><span class="mf-label">重复周期</span>
            <select class="mf-input" name="frequency">${['once', 'monthly', 'quarterly', 'yearly'].map((f) => `<option value="${f}">${RECURRING_FREQ_LABELS[f]}</option>`).join('')}</select></label>
          <label class="mf-field"><span class="mf-label">重要程度</span>
            <select class="mf-input" name="priority">${Object.entries(RECURRING_PRIORITY_LABELS).map(([k2, v]) => `<option value="${k2}" ${k2 === 'important_not_urgent' ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
        </div>
        <label class="mf-field"><span class="mf-label">预计金额（选填）</span><input class="mf-input" name="amount" inputmode="decimal" placeholder="可不填"></label>
        <label class="mf-field"><span class="mf-label">备注</span><input class="mf-input" name="memo" placeholder="可不填"></label>`;
    }
    bodyHtml = `
      <form class="mf-form" onsubmit="event.preventDefault(); window.OBB.app.submitRecurring();" oninput="window.OBB.app.scheduleRecurringPreview()" onchange="window.OBB.app.scheduleRecurringPreview()">
        ${bodyHtml}
        <div class="mf-preview" id="rec-preview"></div>
        <div class="mf-actions">
          <button type="button" class="btn btn-secondary btn-sm" onclick="window.OBB.app.closeModal('obb-recurring')">取消</button>
          <button type="submit" class="btn btn-approve btn-sm">保存</button>
        </div>
      </form>`;
  }

  modal('obb-recurring', `
    <div class="mf-head"><div style="font-weight:700;font-size:var(--fs-lg);">固定收支与账单提醒</div>
      <button class="btn btn-secondary btn-xs" onclick="window.OBB.app.closeModal('obb-recurring')">关闭</button></div>
    <div class="mf-tabs" role="tablist">${tabs.map((t) => `<button role="tab" class="seg-btn ${t.id === recurringTab ? 'active' : ''}" onclick="window.OBB.app.switchRecurringTab('${t.id}')">${t.label}</button>`).join('')}</div>
    ${bodyHtml}`);
  if (recurringTab !== 'list') previewRecurring();
}

export {
  openRecurringModal, switchRecurringTab, setRecurringListFilter, scheduleRecurringPreview, submitRecurring, upgradeLegacyRecurring, payBill, issueModuleDoc,
};
