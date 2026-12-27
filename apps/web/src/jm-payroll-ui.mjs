// 用途：原版 JoshMoney「工资」底栏页签（单根挂载 #obb-payroll：员工 · 工资 · T4/W-2 + 56px FAB、D-48 零静默写库与非官包硬阻断）。

import { emptyHtml } from './ui-empty.mjs';
import { PAYROLL_FREQ_LABELS, US_STATES } from './toolbox.mjs';
import { pickYearWarning, renderYearWarning } from './tax-year-warning.mjs';
import { maskTaxId, openDocPreviewModal } from './jm-doc-export.mjs';
import {
  A4_PAGE_WIDTH, A4_PAGE_HEIGHT, toEmbedA4Html,
  renderPayslipHtml, renderYearEndTaxHtml, openStandalonePrintWindow,
} from './jm-print-docs.mjs';
import { syncJoshMoneyModules } from './toolbox-invoicing-assets.mjs';
import { roeCsv, t4aCsv, remittanceCsv, t4SummaryCsv, netPayCsv, downloadCsv } from './payroll-export-core.mjs';
import { ensureCapsuleInstalled } from './toolbox-view.mjs';
import {
  PAYSLIP_LOCALE_OPTS, PAYSLIP_TEMPLATE_OPTS, normVacPct,
  createEmployeeFormState, createRunFormState, buildPayRunPayloadArgs, buildPayrollSlipContext,
  resolvePayrollBook, renderPayrollCompanyModalHtml,
} from './jm-payroll-helpers.mjs';
import {
  wb, CA_REGIONS, $, esc, today, uid, fmt,
  isCapsuleEnabled, isLegacyJoshMoneyBook, toast, explain, modal, closeModal,
  persist, rpc, tool, ownerDo, act, switchTab,
} from './wb-state.mjs';

let tab = 'runs'; // 'employees' | 'runs' | 'yearend'
let runView = 'list'; // 'list' | 'editor' | 'detail'
let yearFilter = Number(today().slice(0, 4));
let monthFilter = 0;
let activeRunId = null;
let expandedSlipEmpId = null;
let empForm = null;
let runForm = null;
let lastSlipHtml = '';
let lastRunDoc = null;
let payrollThumbObserver = null;
const payslipLocaleCache = new Map();
const payslipTemplateCache = new Map();

const ICON_EXPAND = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>';
const ICON_ZOOM_IN = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/></svg>';

function normPayslipLocale(v) {
  return v === 'zh' || v === 'en' || v === 'bi' ? v : 'bi';
}

function getPayslipLocale() {
  const bkId = wb.book || 'default';
  const key = `obb_paystub_locale_${bkId}`;
  try {
    if (typeof localStorage !== 'undefined') {
      const saved = localStorage.getItem(key);
      if (saved === 'zh' || saved === 'en' || saved === 'bi') {
        payslipLocaleCache.set(bkId, saved);
        return saved;
      }
    }
  } catch { /* ignore */ }
  return payslipLocaleCache.get(bkId) || 'bi';
}

function setPayslipLocale(loc) {
  const next = normPayslipLocale(loc);
  const bkId = wb.book || 'default';
  payslipLocaleCache.set(bkId, next);
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(`obb_paystub_locale_${bkId}`, next);
  } catch { /* ignore */ }
  return next;
}

function renderPayslipLocaleSeg(activeLoc = getPayslipLocale()) {
  return `<div class="jm-seg-mini jm-pay-locale-seg" role="group" aria-label="工资单语言">
    ${PAYSLIP_LOCALE_OPTS.map((opt) => `<button type="button" class="${activeLoc === opt.value ? 'active' : ''}" data-pay-locale="${opt.value}" aria-pressed="${activeLoc === opt.value ? 'true' : 'false'}" onclick="window.OBB.app.jmPaySetLocale('${opt.value}')">${opt.label}</button>`).join('')}
  </div>`;
}

function buildPreviewLocales(renderForLocale) {
  return {
    value: getPayslipLocale(),
    label: '工资单语言',
    options: PAYSLIP_LOCALE_OPTS,
    onChange(nextLoc) {
      const norm = setPayslipLocale(nextLoc);
      if (tab === 'runs') render();
      return renderForLocale(norm, getPayslipTemplate());
    },
  };
}

function normPayslipTemplate(v) {
  if (v === 'ca_stub' || v === 'standard' || (v === 'ca_statement' && bookMeta().country !== 'US')) return v;
  return bookMeta().country === 'US' ? 'standard' : 'ca_stub';
}

function getPayslipTemplate() {
  const bkId = wb.book || 'default';
  const key = `obb_paystub_template_${bkId}`;
  try {
    if (typeof localStorage !== 'undefined') {
      const saved = localStorage.getItem(key);
      if (saved === 'ca_stub' || saved === 'standard' || saved === 'ca_statement') {
        payslipTemplateCache.set(bkId, saved);
        return saved;
      }
    }
  } catch { /* ignore */ }
  return payslipTemplateCache.get(bkId) || (bookMeta().country === 'US' ? 'standard' : 'ca_stub');
}

function setPayslipTemplate(tpl) {
  const next = normPayslipTemplate(tpl);
  const bkId = wb.book || 'default';
  payslipTemplateCache.set(bkId, next);
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(`obb_paystub_template_${bkId}`, next);
  } catch { /* ignore */ }
  return next;
}

function renderPayslipTemplateSeg(activeTpl = getPayslipTemplate()) {
  return `<div class="jm-seg-mini jm-pay-tpl-seg" role="group" aria-label="工资单模板">
    ${PAYSLIP_TEMPLATE_OPTS.map((opt) => `<button type="button" class="${activeTpl === opt.value ? 'active' : ''}" data-pay-template="${opt.value}" aria-pressed="${activeTpl === opt.value ? 'true' : 'false'}" onclick="window.OBB.app.jmPaySetTemplate('${opt.value}')">${opt.label}</button>`).join('')}
  </div>`;
}

function buildPreviewTemplates(renderForPair) {
  return {
    value: getPayslipTemplate(),
    label: '工资单模板',
    options: PAYSLIP_TEMPLATE_OPTS,
    onChange(nextTpl) {
      const norm = setPayslipTemplate(nextTpl);
      if (tab === 'runs') render();
      return renderForPair(getPayslipLocale(), norm);
    },
  };
}

const getSlipContext = (doc) => buildPayrollSlipContext({ targetDoc: doc, allEmps: listEmployees(true), allRuns: listPayRuns() });

function syncPayrollA4ThumbScale(root) {
  const vp = root?.querySelector?.('.jm-a4-thumb-viewport');
  const frame = root?.querySelector?.('.jm-a4-thumb-frame');
  if (!vp || !frame) return;
  const fallbackW = typeof window !== 'undefined' ? Math.max(240, window.innerWidth - 52) : 340;
  const w = vp.clientWidth > 0 ? vp.clientWidth : fallbackW;
  const scale = Math.min(1, Math.max(0.25, w / A4_PAGE_WIDTH));
  vp.style.height = `${Math.round(A4_PAGE_HEIGHT * scale)}px`;
  frame.style.transform = `scale(${scale})`;
}

function attachPayrollA4ThumbObserver(root) {
  if (payrollThumbObserver) {
    try { payrollThumbObserver.disconnect(); } catch { /* ignore */ }
    payrollThumbObserver = null;
  }
  const vp = root?.querySelector?.('.jm-a4-thumb-viewport');
  if (!vp) return;
  syncPayrollA4ThumbScale(root);
  if (typeof ResizeObserver === 'function') {
    payrollThumbObserver = new ResizeObserver(() => syncPayrollA4ThumbScale(root));
    payrollThumbObserver.observe(vp);
  }
}

const isPayrollReady = () => isCapsuleEnabled('mod-payroll') || Boolean(wb.manifest?.tools?.some((t) => t.name === 'propose_pay_run'));
const bookMeta = () => { try { return rpc('book.get', { bookId: wb.book }); } catch { return { id: wb.book, name: 'OpenBizBooks', country: 'CA', region: 'ON', currency: 'CAD' }; } };
function payrollBookMeta() {
  const bk = bookMeta();
  let invDocs = [];
  try { invDocs = rpc('moduleDoc.list', { bookId: wb.book, moduleId: 'mod-invoicing' }).docs || []; } catch {}
  return resolvePayrollBook(bk, invDocs);
}
const yearEndTabLabel = (bk) => (bk.country === 'US' ? 'W-2' : (bk.country === 'CA' || !bk.country) ? 'T4' : '年终');
const isRunLocked = (doc) => Boolean(doc && (doc.status !== 'draft' || doc.lockedReason));

function listEmployees(includeArchived = false) {
  try {
    return (rpc('moduleDoc.list', { bookId: wb.book, moduleId: 'mod-payroll' }).docs || [])
      .filter((d) => d.docType === 'employee' && d.status !== 'void' && (includeArchived || (d.status !== 'archived' && d.payload?.active !== false)));
  } catch { return []; }
}

function listPayRuns() {
  try {
    return (rpc('moduleDoc.list', { bookId: wb.book, moduleId: 'mod-payroll' }).docs || [])
      .filter((d) => d.docType === 'pay_run' && d.status !== 'void')
      .sort((a, b) => String(b.docDate || '').localeCompare(String(a.docDate || '')));
  } catch { return []; }
}

function initEmployeeForm(existing = null) {
  empForm = createEmployeeFormState(existing, bookMeta());
}

function initRunForm(existing = null, freqFilter = '') {
  runForm = createRunFormState({ existing, freqFilter, emps: listEmployees(false), yearFilter, monthFilter });
}

function syncRunDom() {
  const root = $('obb-payroll');
  if (!root || !runForm || tab !== 'runs' || runView !== 'editor') return;
  const g = (n) => $(`jm-pay-${n}`) || root.querySelector?.(`[name="${n}"]`);
  for (const k of ['payDate', 'periodStart', 'periodEnd', 'memo']) {
    const el = g(k);
    if (el && el.value !== undefined) runForm[k] = el.value;
  }
  for (const it of runForm.items) {
    const chk = $(`jm-pay-chk-${it.empId}`) || root.querySelector?.(`[name="chk_${it.empId}"]`);
    if (chk && chk.checked !== undefined) it.checked = chk.checked;
    if (expandedSlipEmpId === it.empId) {
      const f = (n) => $(`jm-pay-s-${n}`) || root.querySelector?.(`[name="s_${n}"]`);
      for (const k of ['payMode', 'grossPay', 'hours', 'hourlyRate', 'bonusPay', 'vacationPay', 'overtimePay', 'commissionPay', 'retroPay', 'allowancePay', 'otherTaxable', 'otherDeduction', 'fedTax', 'provTax', 'cppOrSsEe', 'eiOrMedEe']) {
        const el = f(k);
        if (el && el.value !== undefined) it[k] = el.value;
      }
      if (f('autoVac')?.checked !== undefined) it.autoVac = f('autoVac').checked;
      if (f('manualTax')?.checked !== undefined) it.manualTax = f('manualTax').checked;
    }
  }
}

const buildPayRunArgs = () => buildPayRunPayloadArgs(runForm, bookMeta().country === 'US');

function renderRunPreview() {
  const box = $('jm-pay-dryrun');
  if (!box || !runForm) return;
  const args = buildPayRunArgs();
  if (!args.items.length) { box.innerHTML = '<span class="mf-hint">请至少勾选 1 位员工计薪。</span>'; return; }
  if (!isPayrollReady()) {
    box.innerHTML = '<span class="mf-hint">点下方保存或确认发薪时，将自动按官方税包核算出代扣税费与实发净薪。</span>';
    return;
  }
  try {
    const d = tool('propose_pay_run', { ...args, idempotency_key: uid(), dry_run: true }).details || {};
    box.innerHTML = `${renderYearWarning(pickYearWarning(d))}<div class="jm-kpi-grid3" style="margin-bottom:var(--space-2);">
      <div><span class="mf-hint">税前总薪资</span><div class="num" style="font-weight:700;">${fmt(d.grossCents)}</div></div>
      <div><span class="mf-hint">员工实发净薪</span><div class="num" style="font-weight:700;color:var(--income-text);">${fmt(d.netPayCents)}</div></div>
      <div><span class="mf-hint">雇主总人工成本</span><div class="num" style="font-weight:700;color:var(--expense-text);">${fmt(d.totalExpenseCents)}</div></div>
    </div><div style="font-size:var(--fs-xs);color:var(--text-secondary);">应缴税局代扣汇款合计：<strong class="num" style="color:var(--tax-text);">${fmt(d.payrollLiabilitiesCents)}</strong></div>`;
  } catch (e) { box.innerHTML = `<span class="mf-error">${explain(e)}</span>`; }
}

function matchRunFrequency(run, freq, empFreqById) {
  const slips = run.payload?.payslips || [];
  if (run.payload?.frequency) return run.payload.frequency === freq;
  return slips.some((s) => (s.frequency || empFreqById.get(s.employeeId) || 'biweekly') === freq);
}

function renderRunsList() {
  const bk = bookMeta(), blocked = bk.isOfficialTaxpack === false;
  const runs = listPayRuns(), activeEmps = listEmployees(false), allEmps = listEmployees(true);
  const empById = new Map(allEmps.map((e) => [e.id, e]));
  const empFreqById = new Map(allEmps.map((e) => [e.id, e.payload?.frequency || 'biweekly']));
  const curYear = Number(today().slice(0, 4));
  const years = [...new Set([curYear, ...(yearFilter > 0 ? [yearFilter] : []), ...runs.map((d) => Number(String(d.docDate || '').slice(0, 4))).filter(Boolean)])].sort((a, b) => b - a);
  const yearRuns = yearFilter === 0 ? runs : runs.filter((d) => String(d.docDate || '').startsWith(`${yearFilter}-`));
  const monthsWithData = yearFilter === 0
    ? []
    : [...new Set(yearRuns.map((d) => Number(String(d.docDate || '').slice(5, 7))).filter((m) => m >= 1 && m <= 12))].sort((a, b) => b - a);
  if (monthFilter > 0 && !monthsWithData.includes(monthFilter)) monthFilter = 0;

  const periodRuns = monthFilter > 0
    ? yearRuns.filter((d) => Number(String(d.docDate || '').slice(5, 7)) === monthFilter)
    : yearRuns;
  const activeFreqs = [...new Set(activeEmps.map((e) => e.payload?.frequency || 'biweekly'))];
  const freqsToShow = activeFreqs.length ? activeFreqs : ['biweekly'];
  const yeLabel = yearEndTabLabel(bk);

  const heroCardsHtml = freqsToShow.map((freq) => {
    const freqLabel = PAYROLL_FREQ_LABELS[freq] || freq;
    const freqRuns = periodRuns.filter((r) => matchRunFrequency(r, freq, empFreqById));
    const latest = freqRuns[0] || null, locked = latest ? isRunLocked(latest) : false;
    const costC = freqRuns.reduce((s, r) => s + Number(r.totalCents || 0), 0);
    const netC = freqRuns.reduce((s, r) => s + Number(r.subtotalCents || 0), 0);
    const taxC = freqRuns.reduce((s, r) => s + Number(r.taxCents || 0), 0);
    const badgeText = !latest ? '本期未发' : locked ? '已发' : '草稿';
    const badgeCls = !latest ? 'pill-subtle' : locked ? 'pill-income' : 'pill-tax';
    const btnText = !latest ? `新建${freqLabel}工资单` : locked ? `查看${freqLabel}工资单` : `打开${freqLabel}草稿工资单`;
    const btnAction = latest ? `window.OBB.app.jmPayOpenFreqRun('${esc(freq)}','${esc(latest.id)}')` : `window.OBB.app.jmPayOpenRunNew('${esc(freq)}')`;
    return `<div class="jm-pay-hero">
      <div class="jm-pay-hero-head"><span style="font-size:var(--fs-xs);color:var(--text-tertiary);">${esc(freqLabel)} · ${badgeText}</span></div>
      <div class="jm-pay-hero-cost">
        <span class="jm-pay-hero-k" style="font-size:var(--fs-md);font-weight:600;color:var(--text-tertiary);">雇主总成本</span>
        <strong class="jm-pay-hero-v num" style="color:${costC > 0 ? 'var(--expense-text)' : 'var(--text-primary)'};">${fmt(costC)}</strong>
      </div>
      <div class="jm-pay-hero-duo">
        <div><span class="jm-pay-hero-k">实发工资</span><strong class="num" style="font-size:var(--fs-lg);color:${netC > 0 ? 'var(--expense-text)' : 'var(--text-primary)'};">${fmt(netC)}</strong></div>
        <span class="jm-pay-hero-sep" aria-hidden="true"></span>
        <div><span class="jm-pay-hero-k">税局代扣</span><strong class="num" style="font-size:var(--fs-lg);color:${taxC > 0 ? 'var(--expense-text)' : 'var(--text-primary)'};">${fmt(taxC)}</strong></div>
      </div>
      <button type="button" class="btn btn-primary btn-sm jm-pay-hero-btn" ${!latest && blocked ? 'disabled title="非官方参考模板已禁用法定发薪"' : ''} onclick="${btnAction}">${esc(btnText)}</button>
    </div>`;
  }).join('');

  const slipRows = [];
  for (const run of periodRuns) {
    for (const s of (run.payload?.payslips || [])) {
      const ep = empById.get(s.employeeId)?.payload || {};
      const name = s.employeeName || ep.name || '员工';
      slipRows.push({
        runId: run.id, runDate: run.docDate, runStatus: run.status, empId: s.employeeId, name,
        initial: name.trim().slice(0, 1).toUpperCase() || '员',
        contact: [ep.role, ep.phone || ep.email].filter(Boolean).join(' · ') || run.docNumber,
        netC: Number(s.netPayCents ?? s.netCents ?? 0),
        remitC: Number(s.payrollLiabilitiesCents ?? s.remittanceCents ?? s.totalDeductionsCents ?? 0),
        costC: Number(s.totalExpenseCents ?? s.employerTotalCostCents ?? s.totalCostCents ?? (Number(s.grossCents || 0) + Number(s.employerContribCents || 0))),
      });
    }
  }

  return `
    <div class="jm-period-strip jm-hscroll">
      <select class="mf-input jm-period-year" onchange="window.OBB.app.jmPaySetYear(this.value)">
        <option value="0" ${yearFilter === 0 ? 'selected' : ''}>全部</option>
        ${years.map((y) => `<option value="${y}" ${y === yearFilter ? 'selected' : ''}>${y}</option>`).join('')}
      </select>
      <span class="jm-period-divider" aria-hidden="true"></span>
      <button type="button" class="jm-chip ${monthFilter === 0 ? 'active' : ''}" onclick="window.OBB.app.jmPaySetMonth(0)">全年</button>
      ${monthsWithData.map((m) => `<button type="button" class="jm-chip ${monthFilter === m ? 'active' : ''}" onclick="window.OBB.app.jmPaySetMonth(${m})">${m}月</button>`).join('')}
    </div>
    <div class="jm-pay-hero-grid">${heroCardsHtml}</div>
    <div class="jm-pay-sec-head">
      <div style="display:flex;align-items:center;gap:var(--space-2);flex-wrap:wrap;"><strong>本期员工工资条 (${slipRows.length})</strong></div>
    </div>
    <div class="jm-list-stack">
      ${slipRows.length ? slipRows.map((row) => `<div class="tx-item-row jm-slip-row">
        <span class="jm-avatar">${esc(row.initial)}</span>
        <div style="flex:1;min-width:0;cursor:pointer;" onclick="window.OBB.app.jmPayOpenRunDetail('${esc(row.runId)}')">
          <div style="font-weight:600;display:flex;align-items:center;gap:6px;flex-wrap:wrap;"><span>${esc(row.name)}</span><span class="pill ${row.runStatus !== 'draft' ? 'pill-income' : 'pill-subtle'}">${row.runStatus === 'draft' ? '草稿' : '已发'}</span><span class="mf-hint">${esc(row.runDate)}</span></div>
          <div style="font-size:var(--fs-xs);color:var(--text-secondary);">${esc(row.contact)}</div>
          <div style="font-size:var(--fs-xs);margin-top:2px;">实发 <strong class="num" style="color:var(--income-text);">${fmt(row.netC)}</strong> · 税局 <strong class="num" style="color:var(--tax-text);">${fmt(row.remitC)}</strong> · 成本 <strong class="num" style="color:var(--expense-text);">${fmt(row.costC)}</strong></div>
        </div>
        <div style="display:flex;gap:5px;flex-shrink:0;">
          <button type="button" class="btn btn-ghost btn-xs" onclick="window.OBB.app.jmPayQuickSlip('${esc(row.runId)}','${esc(row.empId)}')">工资单</button>
        </div>
      </div>`).join('') : (blocked ? '<div class="ch-empty">当前账本使用非官方参考模板，已禁用法定代扣发薪。请先在账本设置切换至加拿大/美国官方税包。</div>' : emptyHtml({ icon: 'users', title: '这段时间没有发薪记录', hint: '先在「员工」添加档案，再点上方「新建工资单」自动算税。' }))}
    </div>`;
}

function renderRunEditor() {
  if (!runForm.items.length) return '<div class="ch-empty">还没有在职员工档案。<div style="margin-top:10px;"><button type="button" class="btn btn-primary btn-sm" onclick="window.OBB.app.jmPayOpenEmpNew()">先去添加第 1 位员工</button></div></div>';
  const isUs = bookMeta().country === 'US';
  const freqTitle = runForm.frequency ? ` · ${PAYROLL_FREQ_LABELS[runForm.frequency] || runForm.frequency}` : '';
  const payLoc = getPayslipLocale();
  const payTpl = getPayslipTemplate();
  return `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
      <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmPayBackList()">← 返回发薪列表</button>
      <span style="font-weight:700;">${runForm.payRunId ? '编辑草稿工资单' : `新建发薪批次${esc(freqTitle)}`}</span>
    </div>
    <div class="mf-row">
      <label class="mf-field"><span class="mf-label">发薪日 *</span><input class="mf-input" type="date" id="jm-pay-payDate" name="payDate" value="${esc(runForm.payDate)}"></label>
      <label class="mf-field"><span class="mf-label">计薪起止周期</span><div style="display:flex;gap:6px;"><input class="mf-input" type="date" id="jm-pay-periodStart" name="periodStart" value="${esc(runForm.periodStart)}"><input class="mf-input" type="date" id="jm-pay-periodEnd" name="periodEnd" value="${esc(runForm.periodEnd)}"></div></label>
    </div>
    <div class="mf-row" style="margin-top:6px;">
      <label class="mf-field"><span class="mf-label">工资单模板 / 语言</span>
        <div style="display:flex;gap:6px;">
          <select class="mf-input" id="jm-pay-template" name="payslipTemplate" onchange="window.OBB.app.jmPaySetTemplate(this.value)">
            <option value="ca_stub" ${payTpl === 'ca_stub' ? 'selected' : ''}>加拿大版 (Employee Paystub)</option>
            <option value="ca_statement" ${payTpl === 'ca_statement' ? 'selected' : ''}>加拿大表格版 (Payroll Statement)</option>
            <option value="standard" ${payTpl === 'standard' ? 'selected' : ''}>标准版 (QuickBooks 四象限)</option>
          </select>
          <select class="mf-input" id="jm-pay-locale" name="payslipLocale" onchange="window.OBB.app.jmPaySetLocale(this.value)">
            <option value="zh" ${payLoc === 'zh' ? 'selected' : ''}>中文</option>
            <option value="en" ${payLoc === 'en' ? 'selected' : ''}>English</option>
            <option value="bi" ${payLoc === 'bi' ? 'selected' : ''}>中英双语</option>
          </select>
        </div>
      </label>
      <label class="mf-field"><span class="mf-label">批次备注</span><input class="mf-input" id="jm-pay-memo" name="memo" placeholder="例如 11月上半月发薪（选填）" value="${esc(runForm.memo)}"></label>
    </div>
    <div class="jm-lines-box" style="margin-top:var(--space-2);">
      ${runForm.items.map((it) => {
        const open = expandedSlipEmpId === it.empId;
        return `<div class="jm-doc-line">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:var(--space-2);">
            <label style="display:flex;align-items:center;gap:var(--space-2);font-weight:600;cursor:pointer;"><input type="checkbox" id="jm-pay-chk-${esc(it.empId)}" name="chk_${esc(it.empId)}" ${it.checked ? 'checked' : ''}><span>${esc(it.name)}</span><span class="pill pill-subtle">${it.payMode === 'hourly' ? `时薪 ${esc(it.hours)}h × $${esc(it.hourlyRate)}` : `固定薪 $${esc(it.grossPay)}`}</span></label>
            <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmPayToggleSlip('${esc(it.empId)}')">${open ? '收起精修 ▴' : '精修奖金/工时/扣税 ▾'}</button>
          </div>
          ${open ? `<div class="jm-subcard" style="margin-top:var(--space-2);">
            <div class="mf-row">
              <label class="mf-field"><span class="mf-label">本期计薪方式</span><select class="mf-input" id="jm-pay-s-payMode" name="s_payMode"><option value="monthly" ${it.payMode === 'monthly' ? 'selected' : ''}>固定期薪</option><option value="hourly" ${it.payMode === 'hourly' ? 'selected' : ''}>按工时 × 时薪</option></select></label>
              ${it.payMode === 'hourly'
                ? `<label class="mf-field"><span class="mf-label">工时 × 时薪 ($)</span><div style="display:flex;gap:6px;"><input class="mf-input" id="jm-pay-s-hours" name="s_hours" inputmode="decimal" value="${esc(it.hours)}"><input class="mf-input" id="jm-pay-s-hourlyRate" name="s_hourlyRate" inputmode="decimal" value="${esc(it.hourlyRate)}"></div></label>`
                : `<label class="mf-field"><span class="mf-label">本期基本税前薪资 ($)</span><input class="mf-input" id="jm-pay-s-grossPay" name="s_grossPay" inputmode="decimal" value="${esc(it.grossPay)}"></label>`}
            </div>
            <label class="mf-check" style="margin:6px 0;"><input type="checkbox" id="jm-pay-s-autoVac" name="s_autoVac" ${it.autoVac ? 'checked' : ''}> 自动计提假期工资 (4%/6%)</label>
            <div class="mf-row">
              <label class="mf-field"><span class="mf-label">奖金 Bonus</span><input class="mf-input" id="jm-pay-s-bonusPay" name="s_bonusPay" inputmode="decimal" placeholder="0.00" value="${esc(it.bonusPay)}"></label>
              <label class="mf-field"><span class="mf-label">加班费 Overtime</span><input class="mf-input" id="jm-pay-s-overtimePay" name="s_overtimePay" inputmode="decimal" placeholder="0.00" value="${esc(it.overtimePay)}"></label>
            </div>
            <div class="mf-row">
              <label class="mf-field"><span class="mf-label">佣金 / 提成</span><input class="mf-input" id="jm-pay-s-commissionPay" name="s_commissionPay" inputmode="decimal" placeholder="0.00" value="${esc(it.commissionPay)}"></label>
              <label class="mf-field"><span class="mf-label">补发 Retro / 津贴</span><div style="display:flex;gap:6px;"><input class="mf-input" id="jm-pay-s-retroPay" name="s_retroPay" placeholder="补发" value="${esc(it.retroPay)}"><input class="mf-input" id="jm-pay-s-allowancePay" name="s_allowancePay" placeholder="津贴" value="${esc(it.allowancePay)}"></div></label>
            </div>
            <div class="mf-row">
              <label class="mf-field"><span class="mf-label">手填假期工资 / 其他应税</span><div style="display:flex;gap:6px;"><input class="mf-input" id="jm-pay-s-vacationPay" name="s_vacationPay" placeholder="手填假期薪" value="${esc(it.vacationPay)}"><input class="mf-input" id="jm-pay-s-otherTaxable" name="s_otherTaxable" placeholder="其他应税" value="${esc(it.otherTaxable)}"></div></label>
              <label class="mf-field"><span class="mf-label">税后其他扣款</span><input class="mf-input" id="jm-pay-s-otherDeduction" name="s_otherDeduction" inputmode="decimal" placeholder="0.00" value="${esc(it.otherDeduction)}"></label>
            </div>
            <label class="mf-check" style="margin-top:6px;"><input type="checkbox" id="jm-pay-s-manualTax" name="s_manualTax" ${it.manualTax ? 'checked' : ''} onchange="window.OBB.app.jmPayToggleManualTax()"> 手工覆盖法定代扣税额</label>
            ${it.manualTax ? `<div class="mf-row" style="margin-top:6px;"><input class="mf-input" id="jm-pay-s-fedTax" name="s_fedTax" placeholder="联邦税" value="${esc(it.fedTax)}"><input class="mf-input" id="jm-pay-s-provTax" name="s_provTax" placeholder="${isUs ? '州税' : '省税'}" value="${esc(it.provTax)}"><input class="mf-input" id="jm-pay-s-cppOrSsEe" name="s_cppOrSsEe" placeholder="${isUs ? 'Social Security' : 'CPP / QPP'}" value="${esc(it.cppOrSsEe)}"><input class="mf-input" id="jm-pay-s-eiOrMedEe" name="s_eiOrMedEe" placeholder="${isUs ? 'Medicare' : 'EI'}" value="${esc(it.eiOrMedEe)}"></div>` : ''}
          </div>` : ''}
        </div>`;
      }).join('')}
    </div>
    <div class="mf-preview" id="jm-pay-dryrun" style="margin-top:10px;"></div>
    <div class="mf-actions" style="margin-top:var(--space-3);">
      <button type="button" class="btn btn-secondary btn-sm" ${bookMeta().isOfficialTaxpack === false ? 'disabled' : ''} onclick="window.OBB.app.jmPaySubmitRun(false)">保存工资单草稿</button>
      <button type="button" class="btn btn-approve btn-sm" ${bookMeta().isOfficialTaxpack === false ? 'disabled' : ''} onclick="window.OBB.app.jmPaySubmitRun(true)">确认发薪并入账锁定</button>
    </div>`;
}

function renderRunDetail() {
  let det;
  try { det = tool('get_document_detail', { id: activeRunId }); } catch { runView = 'list'; return renderRunsList(); }
  const doc = det.document;
  if (!doc) { runView = 'list'; return renderRunsList(); }
  const bk = payrollBookMeta(), blocked = bk.isOfficialTaxpack === false, isDraft = !isRunLocked(doc);
  const loc = getPayslipLocale();
  const tpl = getPayslipTemplate();
  const tplLabel = PAYSLIP_TEMPLATE_OPTS.find((o) => o.value === tpl)?.label || '加拿大版';
  const p = doc.payload || {};
  const ctx = getSlipContext(doc);
  lastRunDoc = doc;
  lastSlipHtml = renderPayslipHtml({ payRun: doc, book: bk, formatCents: fmt, locale: loc, template: tpl, ...ctx });
  const embedSlipHtml = toEmbedA4Html(lastSlipHtml);
  const slipCount = Array.isArray(p.payslips) ? p.payslips.length : 0;
  return `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;flex-wrap:wrap;gap:var(--space-2);">
      <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmPayBackList()">← 返回列表</button>
      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
        ${renderPayslipTemplateSeg(tpl)}
        ${renderPayslipLocaleSeg(loc)}
        <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmPayPrintSlips()">打印 / 导出工资条 PDF</button>
        <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmPayExportNetPay()">导出直存净薪单 CSV</button>
        ${isDraft ? `<button type="button" class="btn btn-secondary btn-xs" ${blocked ? 'disabled' : ''} onclick="window.OBB.app.jmPayEditRun('${esc(doc.id)}')">编辑工资单</button>` : ''}
        ${isDraft ? `<button type="button" class="btn btn-approve btn-xs" ${blocked ? 'disabled title="非官方参考模板已禁用法定发薪"' : ''} onclick="window.OBB.app.jmPayTransition('${esc(doc.id)}','issue')">确认发薪并入账</button>` : `<button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmPayTransition('${esc(doc.id)}','revert_to_draft')">退回草稿</button>`}
      </div>
    </div>
    <div class="jm-kpi-grid3" style="margin-bottom:10px;">
      <div class="jm-kpi-card"><div class="jm-kpi-k">${esc(doc.docNumber)} · 税前总薪资</div><div class="jm-kpi-v num">${fmt(p.grossCents ?? doc.subtotalCents)}</div><div class="mf-hint">${esc(doc.docDate || '')} · ${slipCount} 位员工</div></div>
      <div class="jm-kpi-card"><div class="jm-kpi-k">员工实发净薪</div><div class="jm-kpi-v num" style="color:var(--income-text);">${fmt(p.netPayCents ?? doc.subtotalCents)}</div><div class="mf-hint">代扣 ${fmt(p.employeeWithheldCents ?? doc.taxCents)}</div></div>
      <div class="jm-kpi-card"><div class="jm-kpi-k">雇主总人工成本</div><div class="jm-kpi-v num" style="color:var(--expense-text);">${fmt(p.totalExpenseCents ?? doc.totalCents)}</div><div class="mf-hint">税局汇款 ${fmt(doc.taxCents)}</div></div>
    </div>
    <div class="jm-a4-thumb-card">
      <div class="jm-a4-thumb-head">
        <div class="jm-a4-thumb-title-row">
          <span class="jm-a4-thumb-title">A4 工资单打印版</span>
          <span class="jm-a4-thumb-meta">${esc(tplLabel)} · A4</span>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmPayOpenCompany()">${bk.profile?.address ? '公司抬头' : '补全公司地址'}</button>
          <button type="button" class="btn btn-secondary btn-xs jm-a4-thumb-open-btn" onclick="window.OBB.app.jmPayPrintSlips()">${ICON_EXPAND}<span>放大查看</span></button>
        </div>
      </div>
      <div class="jm-a4-thumb-stage" role="button" tabindex="0" aria-label="打开 A4 原尺寸预览与缩放"
        onclick="window.OBB.app.jmPayPrintSlips()"
        onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();window.OBB.app.jmPayPrintSlips();}">
        <div class="jm-a4-thumb-viewport">
          <iframe class="jm-a4-thumb-frame" title="工资条打印预览" sandbox="allow-same-origin allow-modals allow-scripts" tabindex="-1" srcdoc="${esc(embedSlipHtml)}"></iframe>
        </div>
        <div class="jm-a4-thumb-hint">${ICON_ZOOM_IN}<span>点击打开 A4 原尺寸预览与缩放</span></div>
      </div>
    </div>`;
}

function renderEmployeeEditorModal() {
  if (!empForm) return;
  const bk = bookMeta(), blocked = bk.isOfficialTaxpack === false, isUs = bk.country === 'US', regions = isUs ? US_STATES : CA_REGIONS, f = empForm;
  modal('obb-emp-editor', `
    <div class="mf-head"><div style="font-weight:700;font-size:var(--fs-lg);">${f.id ? '编辑员工薪资与税务档案' : '新增员工薪资档案'}</div><button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmPayCloseEmpForm()">关闭</button></div>
    <div class="mf-form">
      <div class="mf-row">
        <label class="mf-field"><span class="mf-label">员工姓名 *</span><input class="mf-input" id="je-name" value="${esc(f.name)}" placeholder="例如 Alex Chen"></label>
        <label class="mf-field"><span class="mf-label">职位 / 工号 / 入职年月</span><div style="display:flex;gap:6px;"><input class="mf-input" id="je-role" placeholder="职位" value="${esc(f.role)}"><input class="mf-input" id="je-num" placeholder="工号" value="${esc(f.employeeNumber)}"><input class="mf-input" id="je-hire" placeholder="2025-05" value="${esc(f.hireDate)}"></div></label>
      </div>
      <div class="mf-row">
        <label class="mf-field"><span class="mf-label">${isUs ? '工作州' : '工作省份'} / 发薪频率</span><div style="display:flex;gap:6px;"><select class="mf-input" id="je-region">${regions.map((r) => `<option value="${r}" ${f.region === r ? 'selected' : ''}>${r}</option>`).join('')}</select><select class="mf-input" id="je-freq">${Object.entries(PAYROLL_FREQ_LABELS).map(([k, v]) => `<option value="${k}" ${f.frequency === k ? 'selected' : ''}>${v}</option>`).join('')}</select></div></label>
        <label class="mf-field"><span class="mf-label">默认计薪方式</span><select class="mf-input" id="je-paytype" onchange="window.OBB.app.jmPaySwitchEmpType(this.value)"><option value="monthly" ${f.payType === 'monthly' ? 'selected' : ''}>固定每期薪资 (Salary)</option><option value="hourly" ${f.payType === 'hourly' ? 'selected' : ''}>按小时计薪 (Hourly)</option></select></label>
      </div>
      <div class="mf-row">
        ${f.payType === 'hourly'
          ? `<label class="mf-field"><span class="mf-label">时薪 ($/h) *</span><input class="mf-input" id="je-hourly" inputmode="decimal" placeholder="例如 32.00" value="${esc(f.hourlyRate)}"></label><label class="mf-field"><span class="mf-label">每期默认工时 (h)</span><input class="mf-input" id="je-hours" inputmode="decimal" value="${esc(f.defaultHours)}"></label>`
          : `<label class="mf-field"><span class="mf-label">每期固定税前薪资 ($) *</span><input class="mf-input" id="je-monthly" inputmode="decimal" placeholder="例如 2800.00" value="${esc(f.monthlyRate)}"></label><label class="mf-field"><span class="mf-label">备用时薪 ($/h，选填)</span><input class="mf-input" id="je-hourly" inputmode="decimal" value="${esc(f.hourlyRate)}"></label>`}
      </div>
      <div class="mf-row">
        <label class="mf-field"><span class="mf-label">${isUs ? 'SSN 社安号（脱敏保护）' : 'SIN 社保号（脱敏保护）'} / 电话</span><div style="display:flex;gap:6px;"><input class="mf-input" id="je-sin" autocomplete="off" placeholder="${f.sinMasked ? `已存 ${f.sinMasked}（留空保持不变）` : (isUs ? 'SSN' : '9位 SIN')}" value=""><input class="mf-input" id="je-phone" placeholder="电话" value="${esc(f.phone)}"></div></label>
        <label class="mf-field"><span class="mf-label">邮箱 / 家庭住址</span><div style="display:flex;gap:6px;"><input class="mf-input" id="je-email" placeholder="邮箱" value="${esc(f.email)}"><input class="mf-input" id="je-addr" placeholder="住址" value="${esc(f.address)}"></div></label>
      </div>
      <div class="mf-row">
        <label class="mf-field"><span class="mf-label">发薪方式</span><select class="mf-input" id="je-paymethod"><option value="" ${!f.paymentMethod ? 'selected' : ''}>未设置</option><option value="direct_deposit" ${f.paymentMethod === 'direct_deposit' ? 'selected' : ''}>银行直存 Direct deposit</option><option value="cheque" ${f.paymentMethod === 'cheque' ? 'selected' : ''}>支票 Cheque</option><option value="cash" ${f.paymentMethod === 'cash' ? 'selected' : ''}>现金 Cash</option><option value="other" ${f.paymentMethod === 'other' ? 'selected' : ''}>其它 Other</option></select></label>
        <label class="mf-field"><span class="mf-label">银行识别（只存掩码，不存完整账号）</span><div style="display:flex;gap:6px;"><input class="mf-input" id="je-bank-inst" inputmode="numeric" maxlength="3" placeholder="机构号 3位" value="${esc(f.bankInstitution)}"><input class="mf-input" id="je-bank-transit" inputmode="numeric" maxlength="5" placeholder="分行号 5位" value="${esc(f.bankTransit)}"><input class="mf-input" id="je-bank-last4" inputmode="numeric" maxlength="4" placeholder="账号后4位" value="${esc(f.bankAccountLast4)}"><input class="mf-input" id="je-dd-date" type="date" title="直存授权日期" value="${esc(f.ddAuthorizedDate)}"></div></label>
      </div>
      <div class="mf-hint">直存由你的银行工资服务执行；这里只记掩码识别与授权日期，完整账号只在银行系统维护。导出净薪单不等于已付款。</div>
      <details style="margin-top:6px;font-size:var(--fs-xs);color:var(--text-secondary);">
        <summary style="cursor:pointer;font-weight:600;">${isUs ? 'W-4 预扣税与地方税设置' : '加拿大假期率 (4%/6%) 与 TD1 免税额设置'}</summary>
        ${isUs
          ? `<div class="mf-row" style="margin-top:6px;"><select class="mf-input" id="je-w4status"><option value="single" ${f.w4Status === 'single' ? 'selected' : ''}>Single</option><option value="married_joint" ${f.w4Status === 'married_joint' ? 'selected' : ''}>Married Filing Jointly</option><option value="head_of_household" ${f.w4Status === 'head_of_household' ? 'selected' : ''}>Head of Household</option></select><input class="mf-input" id="je-w4extra" placeholder="每期额外预扣 ($)" value="${esc(f.w4Extra)}"><input class="mf-input" id="je-local" placeholder="地方税代码" value="${esc(f.localTaxCode)}"></div>`
          : `<div class="mf-row" style="margin-top:6px;"><input class="mf-input" id="je-vac1" placeholder="未满5年假期率%" value="${esc(f.vacEarly)}"><input class="mf-input" id="je-vac2" placeholder="满5年假期率%" value="${esc(f.vacLate)}"><input class="mf-input" id="je-td1fed" placeholder="TD1 联邦免税额" value="${esc(f.td1Fed)}"><input class="mf-input" id="je-td1prov" placeholder="TD1 省免税额" value="${esc(f.td1Prov)}"></div>`}
      </details>
      <div class="mf-actions" style="margin-top:10px;">
        <label class="mf-check" style="margin-right:auto;"><input type="checkbox" id="je-active" ${f.active ? 'checked' : ''}> 在职参与计薪</label>
        <button type="button" class="btn btn-secondary btn-sm" onclick="window.OBB.app.jmPayCloseEmpForm()">取消</button>
        <button type="button" class="btn btn-primary btn-sm" ${blocked ? 'disabled' : ''} onclick="window.OBB.app.jmPaySaveEmp()">保存员工档案</button>
      </div>
    </div>`, '680px');
}

function renderEmpRow(e) {
  const p = e.payload || {}, off = p.active === false || e.status === 'archived', name = p.name || e.docNumber, maskedSin = p.sinMasked || (p.sinLast3 ? `***-***-${p.sinLast3}` : '') || maskTaxId(p.sin || '');
  return `<div class="tx-item-row jm-slip-row" style="cursor:pointer;" onclick="window.OBB.app.jmPayEditEmp('${esc(e.id)}')">
    <span class="jm-avatar ${off ? 'is-muted' : ''}">${esc(name.trim().slice(0, 1).toUpperCase() || '员')}</span>
    <div style="flex:1;min-width:0;">
      <div style="font-weight:600;display:flex;align-items:center;gap:6px;flex-wrap:wrap;"><span>${esc(name)}</span><span class="pill pill-subtle">${esc(p.province || p.state || '')}</span>${off ? '<span class="pill pill-subtle">已停用</span>' : ''}</div>
      <div style="font-size:var(--fs-xs);color:var(--text-secondary);">${esc(p.role || '员工')} · ${esc(PAYROLL_FREQ_LABELS[p.frequency] || p.frequency || '')} · ${p.payType === 'hourly' ? `时薪 ${p.hourlyRateCents != null ? fmt(p.hourlyRateCents) : `$${Number(p.hourlyRate || 0).toFixed(2)}`}/h` : `每期 ${fmt(p.grossPayCents)}`}${maskedSin ? ` · ${esc(maskedSin)}` : ''}</div>
    </div>
    <button type="button" class="btn btn-ghost btn-xs">编辑</button>
  </div>`;
}

function renderEmployeesTab() {
  const blocked = bookMeta().isOfficialTaxpack === false, emps = listEmployees(true);
  const activeList = emps.filter((e) => e.payload?.active !== false && e.status !== 'archived');
  const inactiveList = emps.filter((e) => e.payload?.active === false || e.status === 'archived');
  return `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;"><strong style="font-size:var(--fs-md);">在职员工 (${activeList.length})</strong><button type="button" class="btn btn-primary btn-xs" ${blocked ? 'disabled title="非官方参考模板已禁用法定发薪"' : ''} onclick="window.OBB.app.jmPayOpenEmpNew()">+ 新增员工</button></div>
    <div class="jm-list-stack">${activeList.length ? activeList.map(renderEmpRow).join('') : (blocked ? '<div class="ch-empty">当前账本使用非官方参考模板，已禁用法定发薪建档。请先在账本设置切换至加拿大/美国官方税包。</div>' : '<div class="ch-empty">还没有在职员工档案，点右下角「+」添加。</div>')}</div>
    ${inactiveList.length ? `<div style="margin-top:14px;margin-bottom:6px;font-size:var(--fs-sm);font-weight:700;color:var(--text-secondary);">已停用 (${inactiveList.length})</div><div class="jm-list-stack">${inactiveList.map(renderEmpRow).join('')}</div>` : ''}`;
}

function renderYearEndTab() {
  if (bookMeta().isOfficialTaxpack === false) return '<div class="ch-empty">当前账本使用非官方参考税包，系统已禁用法定年度工资报税汇总。请先在账本设置切换为官方税包（加拿大/美国）后再生成 T4 / W-2。</div>';
  const yr = yearFilter || Number(today().slice(0, 4));
  const s = rpc('payroll.yearEndSummary', { bookId: wb.book, year: yr }), emps = s.employees || [];
  return `
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:var(--space-2);margin-bottom:var(--space-3);">
      <div style="display:flex;align-items:center;gap:var(--space-2);">
        <select class="mf-input" style="width:auto;" onchange="window.OBB.app.jmPaySetYear(this.value)">${[yr, yr - 1, yr - 2].map((y) => `<option value="${y}" ${y === yr ? 'selected' : ''}>${y} 报税年度</option>`).join('')}</select>
        <span class="mf-hint">汇总全年已发工资单生成 ${esc(s.formType)} 各栏位</span>
      </div>
      <span style="display:flex;gap:6px;flex-wrap:wrap;">
      <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmPayExportCsv('roe')">导出 ROE 数据包</button>
      <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmPayExportCsv('t4a')">导出 T4A 数据包</button>
      <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmPayExportCsv('remittance')">导出 PD7A 月度缴款拆分</button>
      <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmPayExportCsv('t4summary')">导出 T4 Summary 数据包</button>
      <button type="button" class="btn btn-primary btn-xs" onclick="window.OBB.app.jmPayPrintYearEnd()">打印 / 导出 ${esc(s.formType)} 汇总</button></span>
    </div>
    ${emps.length ? emps.map((e) => `<div class="jm-subcard" style="margin-bottom:10px;"><div style="display:flex;justify-content:space-between;margin-bottom:6px;"><strong>${esc(e.employeeName)} (${esc(e.employeeDocNumber)})</strong><span class="mf-hint">${esc(e.region)} ${e.sinMasked ? `· ${esc(e.sinMasked)}` : ''} · 全年 ${e.slipCount} 期</span></div><div class="jm-t4-grid">${(e.boxes || []).map((b) => `<div class="jm-t4-cell"><span class="mf-hint">Box ${esc(b.box)} · ${esc(b.label)}</span><strong class="num">${fmt(b.cents)}</strong></div>`).join('')}</div></div>`).join('') : `<div class="ch-empty">${yr} 年度还没有已确认发放的工资单。发出工资单后这里会自动生成每位员工的 ${esc(s.formType)} 报税栏位。</div>`}`;
}

export function renderPayrollTabRoot() {
  const root = $('obb-payroll');
  if (!root || !wb.manifest) return;
  const bk = bookMeta(), blocked = bk.isOfficialTaxpack === false;
  const nonOfficialBanner = blocked ? '<div class="proposal-anomaly-banner" style="background:var(--locked-bg);color:var(--locked-text);border:1px solid var(--locked-border);border-radius:var(--radius-sm);padding:10px var(--space-3);margin-bottom:10px;font-size:var(--fs-sm);">当前账本使用非官方参考模板，已禁用法定代扣发薪与年度报税汇总；请先在账本设置切换至加拿大/美国官方税包。</div>' : '';
  const legacyBtn = ''; // 「恢复旧版档案」已收进 设置 → 数据管理
  const yeLabel = yearEndTabLabel(bk);
  const showFab = !blocked && (tab === 'employees' || (tab === 'runs' && runView === 'list'));
  root.innerHTML = `
    <div class="jm-ws-shell">
      ${legacyBtn}
      ${nonOfficialBanner}
      <div class="mf-tabs" role="tablist">
        <button type="button" role="tab" class="seg-btn ${tab === 'employees' ? 'active' : ''}" onclick="window.OBB.app.jmPaySwitchTab('employees')">员工</button>
        <button type="button" role="tab" class="seg-btn ${tab === 'runs' ? 'active' : ''}" onclick="window.OBB.app.jmPaySwitchTab('runs')">工资</button>
        <button type="button" role="tab" class="seg-btn ${tab === 'yearend' ? 'active' : ''}" onclick="window.OBB.app.jmPaySwitchTab('yearend')">${esc(yeLabel)}</button>
      </div>
      <div class="jm-page-frame">
        <div class="jm-ws-body" oninput="window.OBB.app.jmPayLiveInput()" onchange="window.OBB.app.jmPayLiveInput()">
          ${tab === 'employees' ? renderEmployeesTab() : tab === 'yearend' ? renderYearEndTab() : runView === 'editor' ? renderRunEditor() : runView === 'detail' ? renderRunDetail() : renderRunsList()}
        </div>
      </div>
      <div class="jm-page-dots" aria-hidden="true">
        <button type="button" class="jm-page-dot ${tab === 'employees' ? 'active' : ''}" onclick="window.OBB.app.jmPaySwitchTab('employees')" tabindex="-1"></button>
        <button type="button" class="jm-page-dot ${tab === 'runs' ? 'active' : ''}" onclick="window.OBB.app.jmPaySwitchTab('runs')" tabindex="-1"></button>
        <button type="button" class="jm-page-dot ${tab === 'yearend' ? 'active' : ''}" onclick="window.OBB.app.jmPaySwitchTab('yearend')" tabindex="-1"></button>
      </div>
      ${showFab ? `<button type="button" class="jm-fab" title="${tab === 'employees' ? '新增员工' : '新建发薪批次'}" aria-label="${tab === 'employees' ? '新增员工' : '新建发薪批次'}" onclick="window.OBB.app.jmPayFabClick()">+</button>` : ''}
    </div>`;
  if (tab === 'runs' && runView === 'editor') renderRunPreview();
  if (tab === 'runs' && runView === 'detail') attachPayrollA4ThumbObserver(root);
}

const render = renderPayrollTabRoot;

export function openPayrollModal(initial = 'pay_run') {
  closeModal('obb-manual');
  closeModal('obb-jm-contracts');
  window.OBB?.app?.closeMuseDrawer?.();
  window.OBB?.app?.closeMusePlusTray?.();
  if (isLegacyJoshMoneyBook()) Promise.resolve().then(() => syncJoshMoneyModules(true));
  const runs = listPayRuns();
  if (yearFilter > 0 && runs.length && !runs.some((d) => String(d.docDate || '').startsWith(`${yearFilter}-`))) yearFilter = Number(String(runs[0].docDate || '').slice(0, 4)) || 0;
  if (initial === 'employee' || initial === 'employees') { tab = 'employees'; empForm = null; }
  else if (initial === 'yearend' || initial === 't4') { tab = 'yearend'; if (yearFilter === 0) yearFilter = Number(today().slice(0, 4)); }
  else { tab = 'runs'; runView = 'list'; }
  switchTab('payroll');
  render();
}

export const jmPayrollActions = {
  openPayrollModal,
  jmPaySwitchTab(t) { tab = t; if (t === 'runs' && runView === 'editor' && !runForm) runView = 'list'; render(); },
  jmPaySetYear(y) { yearFilter = Number(y); monthFilter = 0; render(); },
  jmPaySetMonth(m) { monthFilter = Number(m); render(); },
  jmPaySetLocale(loc) { if (tab === 'runs' && runView === 'editor') syncRunDom(); setPayslipLocale(loc); render(); },
  jmPaySetTemplate(tpl) { if (tab === 'runs' && runView === 'editor') syncRunDom(); setPayslipTemplate(tpl); render(); },
  jmPayFabClick() { if (tab === 'employees') jmPayrollActions.jmPayOpenEmpNew(); else jmPayrollActions.jmPayOpenRunNew(); },
  jmPayOpenFreqRun(freq, runId) {
    if (!runId) { jmPayrollActions.jmPayOpenRunNew(freq); return; }
    const d = tool('get_document_detail', { id: runId }).document;
    if (!d || isRunLocked(d) || bookMeta().isOfficialTaxpack === false) { tab = 'runs'; runView = 'detail'; activeRunId = runId; render(); return; }
    tab = 'runs'; runView = 'editor'; expandedSlipEmpId = null; initRunForm(d); render();
  },
  jmPayOpenRunNew(freq = '') {
    if (bookMeta().isOfficialTaxpack === false) { toast('非官方参考模板已禁用法定发薪，请先在账本设置切换加美官方税包。', 'error'); return; }
    tab = 'runs'; runView = 'editor'; expandedSlipEmpId = null; initRunForm(null, freq); render();
  },
  jmPayBackList() { runView = 'list'; render(); },
  jmPayOpenRunDetail(id) { tab = 'runs'; runView = 'detail'; activeRunId = id; render(); },
  jmPayEditRun(id) {
    if (bookMeta().isOfficialTaxpack === false) { toast('非官方参考模板已禁用法定发薪，请先在账本设置切换加美官方税包。', 'error'); return; }
    const d = tool('get_document_detail', { id }).document;
    if (d && isRunLocked(d)) { tab = 'runs'; runView = 'detail'; activeRunId = id; render(); return; }
    tab = 'runs'; runView = 'editor'; expandedSlipEmpId = null; initRunForm(d); render();
  },
  jmPayToggleSlip(empId) { syncRunDom(); expandedSlipEmpId = expandedSlipEmpId === empId ? null : empId; render(); },
  jmPayToggleManualTax() { syncRunDom(); render(); },
  jmPayLiveInput() { if (tab === 'runs' && runView === 'editor') { syncRunDom(); renderRunPreview(); } },
  jmPaySubmitRun(issueNow) {
    if (bookMeta().isOfficialTaxpack === false) { toast('非官方参考模板已禁用法定发薪，请先在账本设置切换加美官方税包。', 'error'); return; }
    syncRunDom();
    const args = buildPayRunArgs();
    if (!args.items.length) { toast('请至少勾选 1 位员工。', 'error'); return; }
    const res = act(() => {
      ensureCapsuleInstalled('mod-payroll');
      return ownerDo('propose_pay_run', { ...args, reasoning: '工资工作台生成发薪单', source_ref: 'jm-payroll' });
    }, issueNow ? null : '工资单草稿已保存 ✓');
    const id = res?.proposal?.resolvedEntityId;
    if (id) {
      if (issueNow) act(() => ownerDo('propose_document_transition', { doc_id: id, action: 'issue' }), '已确认发薪并入账锁定 ✓');
      activeRunId = id; runView = 'detail'; render();
    }
  },
  jmPayTransition(id, action) {
    if (action === 'issue' && bookMeta().isOfficialTaxpack === false) { toast('非官方参考模板已禁用法定发薪入账，请先在账本设置切换加美官方税包。', 'error'); return; }
    act(() => ownerDo('propose_document_transition', { doc_id: id, action }), action === 'issue' ? '已发薪入账并锁定 ✓' : '已退回草稿。');
    render();
  },
  jmPayPrintSlips() {
    const doc = lastRunDoc || (activeRunId ? (() => { try { return tool('get_document_detail', { id: activeRunId }).document; } catch { return null; } })() : null);
    if (!doc && !lastSlipHtml) return;
    const loc = getPayslipLocale();
    const tpl = getPayslipTemplate();
    const ctx = doc ? getSlipContext(doc) : {};
    const mkHtml = (l, tp) => (doc ? renderPayslipHtml({ payRun: doc, book: payrollBookMeta(), formatCents: fmt, locale: l, template: tp, ...ctx }) : lastSlipHtml);
    openDocPreviewModal({
      title: '工资条打印预览',
      html: mkHtml(loc, tpl),
      filename: `payslips-${doc?.docNumber || activeRunId || today()}-${tpl}-${loc}.html`,
      isDraft: Boolean(doc && doc.status === 'draft'),
      pageFormat: 'a4',
      locales: doc ? buildPreviewLocales((nextLoc, curTpl) => ({
        html: mkHtml(nextLoc, curTpl),
        filename: `payslips-${doc.docNumber || activeRunId || today()}-${curTpl}-${nextLoc}.html`,
      })) : null,
      templates: doc ? buildPreviewTemplates((curLoc, nextTpl) => ({
        html: mkHtml(curLoc, nextTpl),
        filename: `payslips-${doc.docNumber || activeRunId || today()}-${nextTpl}-${curLoc}.html`,
      })) : null,
    });
  },
  jmPayQuickSlip(runId, empId) {
    try {
      const doc = tool('get_document_detail', { id: runId }).document;
      if (!doc) return;
      const single = { ...doc, payload: { ...doc.payload, payslips: (doc.payload?.payslips || []).filter((s) => s.employeeId === empId) } };
      const loc = getPayslipLocale();
      const tpl = getPayslipTemplate();
      const ctx = getSlipContext(doc);
      const mkHtml = (l, tp) => renderPayslipHtml({ payRun: single, book: payrollBookMeta(), formatCents: fmt, locale: l, template: tp, ...ctx });
      openDocPreviewModal({
        title: '员工工资条预览',
        html: mkHtml(loc, tpl),
        filename: `payslip-${empId}-${doc.docDate || today()}-${tpl}-${loc}.html`,
        isDraft: doc.status === 'draft',
        pageFormat: 'a4',
        locales: buildPreviewLocales((nextLoc, curTpl) => ({
          html: mkHtml(nextLoc, curTpl),
          filename: `payslip-${empId}-${doc.docDate || today()}-${curTpl}-${nextLoc}.html`,
        })),
        templates: buildPreviewTemplates((curLoc, nextTpl) => ({
          html: mkHtml(curLoc, nextTpl),
          filename: `payslip-${empId}-${doc.docDate || today()}-${nextTpl}-${curLoc}.html`,
        })),
      });
    } catch (e) { toast(explain(e), 'error'); }
  },
  jmPayQuickYearEnd(empId) {
    const bk = bookMeta();
    if (bk.isOfficialTaxpack === false) { toast('非官方参考模板已禁用法定年度税表。', 'error'); return; }
    try {
      const yr = yearFilter || Number(today().slice(0, 4));
      const html = renderYearEndTaxHtml({ summary: rpc('payroll.yearEndSummary', { bookId: wb.book, year: yr }), formatCents: fmt, employeeId: empId });
      openDocPreviewModal({ title: `${yr} 年度 ${yearEndTabLabel(bk)} 预览`, html, filename: `${yearEndTabLabel(bk)}-${yr}-${empId}.html` });
    } catch (e) { toast(explain(e), 'error'); }
  },
  jmPayOpenEmpNew() {
    if (bookMeta().isOfficialTaxpack === false) { toast('非官方参考模板已禁用法定发薪，请先在账本设置切换加美官方税包。', 'error'); return; }
    tab = 'employees'; initEmployeeForm(null); render(); renderEmployeeEditorModal();
  },
  jmPayEditEmp(id) { const e = listEmployees(true).find((x) => x.id === id); if (e) { tab = 'employees'; initEmployeeForm(e); render(); renderEmployeeEditorModal(); } },
  jmPayCloseEmpForm() { empForm = null; closeModal('obb-emp-editor'); render(); },
  jmPaySwitchEmpType(v) { if (!empForm) return; empForm.name = $('je-name')?.value ?? empForm.name; empForm.payType = v; renderEmployeeEditorModal(); },
  jmPaySaveEmp() {
    const bk = bookMeta(), isUs = bk.country === 'US', name = ($('je-name')?.value || '').trim();
    if (bk.isOfficialTaxpack === false) { toast('非官方参考模板已禁用法定发薪，请先在账本设置切换加美官方税包。', 'error'); return; }
    if (!name) { toast('请输入员工姓名。', 'error'); return; }
    const payType = $('je-paytype')?.value || empForm.payType || 'monthly', typedSin = ($('je-sin')?.value || '').trim();
    const args = {
      name, role: ($('je-role')?.value || '').trim(), employee_number: ($('je-num')?.value || '').trim(),
      hire_date: ($('je-hire')?.value || '').trim(), frequency: $('je-freq')?.value || 'biweekly', pay_type: payType,
      sin: typedSin || empForm?.sinMasked || empForm?.existingSin || '', phone: ($('je-phone')?.value || '').trim(),
      email: ($('je-email')?.value || '').trim(), address: ($('je-addr')?.value || '').trim(), active: Boolean($('je-active')?.checked),
      payment_method: $('je-paymethod')?.value || '', bank_institution: ($('je-bank-inst')?.value || '').trim(),
      bank_transit: ($('je-bank-transit')?.value || '').trim(), bank_account_last4: ($('je-bank-last4')?.value || '').trim(),
      direct_deposit_authorized_date: ($('je-dd-date')?.value || '').trim(),
    };
    if (empForm?.id) args.employee_id = empForm.id;
    const reg = $('je-region')?.value || bk.region || 'ON';
    if (isUs) args.state = reg; else args.province = reg;
    if (payType === 'hourly') {
      args.hourly_rate = ($('je-hourly')?.value || '').trim(); args.default_hours = Number(($('je-hours')?.value || '80').trim() || 80);
      if (!args.hourly_rate || Number(args.hourly_rate) <= 0) { toast('请填写大于 0 的员工时薪。', 'error'); return; }
    } else {
      args.gross_pay = ($('je-monthly')?.value || '').trim(); args.monthly_rate = args.gross_pay;
      if (($('je-hourly')?.value || '').trim()) args.hourly_rate = ($('je-hourly')?.value || '').trim();
      if (!args.gross_pay || Number(args.gross_pay) <= 0) { toast('请填写大于 0 的每期固定薪资。', 'error'); return; }
    }
    if (isUs) {
      args.w4 = { filingStatus: $('je-w4status')?.value || 'single', extraPerPeriod: Number($('je-w4extra')?.value || 0) };
      if (($('je-local')?.value || '').trim()) args.local_tax_code = ($('je-local')?.value || '').trim();
    } else {
      args.vacation_rate_early = Number($('je-vac1')?.value || 4); args.vacation_rate_late = Number($('je-vac2')?.value || 6);
      const fed = ($('je-td1fed')?.value || '').trim(), prov = ($('je-td1prov')?.value || '').trim();
      if (fed || prov) args.td1 = { ...(fed ? { federalTotalClaim: Number(fed) } : {}), ...(prov ? { provincialTotalClaim: Number(prov) } : {}) };
    }
    const ok = act(() => {
      ensureCapsuleInstalled('mod-payroll');
      return ownerDo('propose_employee', { ...args, reasoning: '保存员工档案', source_ref: 'jm-payroll' });
    }, '员工档案已保存 ✓');
    if (ok) { empForm = null; closeModal('obb-emp-editor'); render(); }
  },
  jmPayExportCsv(kind) {
    const yr = yearFilter || Number(today().slice(0, 4));
    const s = rpc('payroll.yearEndSummary', { bookId: wb.book, year: yr });
    const csv = kind === 'roe' ? roeCsv(s) : kind === 't4a' ? t4aCsv(s) : kind === 't4summary' ? t4SummaryCsv(s) : remittanceCsv(s);
    downloadCsv(`${kind}-${yr}.csv`, csv);
    toast('已导出数据包（不申报、不缴款，请在 CRA / ROE Web 办理）', 'ok');
  },
  jmPayExportNetPay() {
    const doc = lastRunDoc || (activeRunId ? (() => { try { return tool('get_document_detail', { id: activeRunId }).document; } catch { return null; } })() : null);
    if (!doc) { toast('先打开一期工资单再导出净薪单。', 'error'); return; }
    downloadCsv(`net-pay-${doc.docNumber || doc.docDate || today()}.csv`,
      netPayCsv(doc, new Map(listEmployees(true).map((e) => [e.id, e]))));
    toast('已导出直存净薪单（prepared_not_paid：请在银行工资服务付款，导出不等于已付）', 'ok');
  },
  jmPayPrintYearEnd() {
    const yr = yearFilter || Number(today().slice(0, 4));
    openStandalonePrintWindow(renderYearEndTaxHtml({ summary: rpc('payroll.yearEndSummary', { bookId: wb.book, year: yr }), formatCents: fmt }), { title: `${yr} 年度税表汇总`, filename: `yearend-${yr}.html` });
  },
  jmPayOpenCompany() {
    modal('obb-pay-company', renderPayrollCompanyModalHtml(payrollBookMeta(), esc), '520px');
  },
  jmPaySaveCompany() {
    const v = (id) => ($(id)?.value ?? '').trim();
    const ok = act(() => {
      rpc('book.update', {
        bookId: wb.book,
        changes: {
          legalName: v('jm-pay-co-legal'),
          taxRegistrationNumber: v('jm-pay-co-bn'),
          profile: {
            address: v('jm-pay-co-addr'),
            phone: v('jm-pay-co-phone'),
            email: v('jm-pay-co-email'),
          },
        },
      });
      persist();
      return true;
    }, '公司抬头信息已保存 ✓');
    if (ok) {
      closeModal('obb-pay-company');
      render();
    }
  },
};
