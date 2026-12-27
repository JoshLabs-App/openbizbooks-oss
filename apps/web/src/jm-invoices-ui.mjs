// 用途：原版 JoshMoney「发票」底栏页签（单根挂载 #obb-invoicing：项目 · 发票 · 客户 + 56px FAB、D-48 零静默写库按需启用）。

import { emptyHtml } from './ui-empty.mjs';
import { TaxRatePrefs, fmtPct, normPct } from './jm-catalog-prefs.mjs';
import { openContactDetailModal, openContactCreateModal, getContactMerchantNote } from './jm-contact-detail.mjs';
import { buildGoogleMapsRouteUrl, openDocPreviewModal, openExternalUrl } from './jm-doc-export.mjs';
import {
  A4_PAGE_WIDTH, A4_PAGE_HEIGHT, toEmbedA4Html,
  INVOICE_DEFAULT_NOTES, normalizeInvoiceLocale, getInvoiceLocaleOpts, renderInvoiceLocaleSeg,
  renderInvoicePrintHtml, renderInvoiceBatchPrintHtml,
} from './jm-print-docs.mjs';
import { syncJoshMoneyModules } from './toolbox-invoicing-assets.mjs';
import { ensureCapsuleInstalled } from './toolbox-view.mjs';
import {
  wb, $, esc, today, utcDateStr, uid, fmt, centsToArg,
  isCapsuleEnabled, isLegacyJoshMoneyBook, toast, explain, modal, closeModal,
  persist, rpc, tool, ownerDo, act, switchTab,
} from './wb-state.mjs';

let tab = 'invoices'; // 'services' | 'invoices' | 'clients'
let view = 'list'; // 'list' | 'editor' | 'detail'
let yearFilter = Number(today().slice(0, 4));
let monthFilter = 0;
let statusFilter = 'all';
let clientRoleFilter = 'all';
let clientSort = 'amount';
let clientSearch = '';
let activeDocId = null;
let form = null;
let svcForm = null;
let previewHtmlCache = '';
let previewDocMeta = null;
let previewDoc = null;
let thumbObserver = null;
let pickedInvoiceIds = [];
let pickedBookId = '';
const invoiceLocaleCache = new Map();

function getSavedInvoiceLocale() {
  const bkId = wb.book || 'default';
  try {
    if (typeof localStorage !== 'undefined') {
      const saved = localStorage.getItem(`obb_invoice_locale_${bkId}`);
      if (saved === 'zh' || saved === 'en' || saved === 'bi' || saved === 'fr') {
        invoiceLocaleCache.set(bkId, saved);
        return saved;
      }
    }
  } catch { /* ignore */ }
  return invoiceLocaleCache.get(bkId) || '';
}

function getInvoiceLocale(doc = null) {
  const saved = getSavedInvoiceLocale();
  if (saved) return saved;
  const docLoc = doc?.payload?.documentLocale;
  return (docLoc === 'zh' || docLoc === 'en' || docLoc === 'bi' || docLoc === 'fr') ? docLoc : 'bi';
}

function setInvoiceLocale(loc) {
  const next = normalizeInvoiceLocale(loc, 'bi');
  const bkId = wb.book || 'default';
  invoiceLocaleCache.set(bkId, next);
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(`obb_invoice_locale_${bkId}`, next);
  } catch { /* ignore */ }
  return next;
}

function buildInvoicePreviewLocales(renderForLocale, activeLoc = getInvoiceLocale()) {
  return {
    value: activeLoc,
    label: '发票语言',
    options: getInvoiceLocaleOpts(activeLoc),
    onChange(nextLoc) {
      const norm = setInvoiceLocale(nextLoc);
      if (tab === 'invoices') render();
      return renderForLocale(norm);
    },
  };
}

const ICON_EXPAND = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>';
const ICON_ZOOM_IN = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/></svg>';

function syncInvoiceA4ThumbScale(root) {
  const vp = root?.querySelector?.('.jm-a4-thumb-viewport');
  const frame = root?.querySelector?.('.jm-a4-thumb-frame');
  if (!vp || !frame) return;
  const fallbackW = typeof window !== 'undefined' ? Math.max(240, window.innerWidth - 52) : 340;
  const w = vp.clientWidth > 0 ? vp.clientWidth : fallbackW;
  const scale = Math.min(1, Math.max(0.25, w / A4_PAGE_WIDTH));
  vp.style.height = `${Math.round(A4_PAGE_HEIGHT * scale)}px`;
  frame.style.transform = `scale(${scale})`;
}

function attachInvoiceA4ThumbObserver(root) {
  if (thumbObserver) {
    try { thumbObserver.disconnect(); } catch { /* ignore */ }
    thumbObserver = null;
  }
  const vp = root?.querySelector?.('.jm-a4-thumb-viewport');
  if (!vp) return;
  syncInvoiceA4ThumbScale(root);
  if (typeof ResizeObserver === 'function') {
    thumbObserver = new ResizeObserver(() => syncInvoiceA4ThumbScale(root));
    thumbObserver.observe(vp);
  }
}

const isInvoicingReady = () => isCapsuleEnabled('mod-invoicing') || Boolean(wb.manifest?.tools?.some((t) => t.name === 'propose_invoice'));
const bookMeta = () => { try { return rpc('book.get', { bookId: wb.book }); } catch { return { id: wb.book, name: 'OpenBizBooks', country: 'CA', region: 'ON', currency: 'CAD', taxRegistered: true }; } };
const listServiceItems = () => {
  try {
    return (rpc('moduleDoc.list', { bookId: wb.book, moduleId: 'mod-invoicing' }).docs || [])
      .filter((d) => d.docType === 'service_item' && d.status !== 'void' && d.status !== 'archived')
      .sort((a, b) => Number(b.payload?.pickCount || 0) - Number(a.payload?.pickCount || 0));
  } catch { return []; }
};
const listInvoices = () => { try { return tool('query_ledger', { scope: 'documents', doc_type: 'invoice', limit: 200 }).items || []; } catch { return []; } };
const listContacts = () => { try { return rpc('contact.list', { bookId: wb.book }).contacts || []; } catch { return []; } };

function addDaysStr(ymd, days) {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return utcDateStr(d);
}

/** Pure helper: prunes picked IDs when book switches, row becomes hidden by filter, or status becomes void. */
export function prunePickedInvoiceIds(picked, visibleDocs) {
  const validSet = new Set((visibleDocs || []).filter((d) => d && d.status !== 'void').map((d) => d.id));
  const seen = new Set();
  return (picked || []).filter((id) => validSet.has(id) && !seen.has(id) && seen.add(id));
}

function syncPickedForBook(visibleDocs) {
  if (pickedBookId !== wb.book) { pickedBookId = wb.book; pickedInvoiceIds = []; }
  if (visibleDocs) pickedInvoiceIds = prunePickedInvoiceIds(pickedInvoiceIds, visibleDocs);
}

function getFilteredInvoiceState() {
  const all = listInvoices().filter((d) => d.status !== 'void');
  const years = [...new Set([Number(today().slice(0, 4)), ...all.map((d) => Number(String(d.docDate || '').slice(0, 4))).filter(Boolean)])].sort((a, b) => b - a);
  const yearDocs = yearFilter === 0 ? all : all.filter((d) => String(d.docDate || '').startsWith(`${yearFilter}-`));
  const monthsWithData = [...new Set(yearDocs.map((d) => Number(String(d.docDate || '').slice(5, 7))).filter((m) => m >= 1 && m <= 12))].sort((a, b) => b - a);
  if (monthFilter > 0 && !monthsWithData.includes(monthFilter)) monthFilter = 0;
  const inPeriod = monthFilter > 0 ? yearDocs.filter((d) => Number(String(d.docDate || '').slice(5, 7)) === monthFilter) : yearDocs;
  const filtered = inPeriod.filter((d) => {
    if (statusFilter === 'open') return ['issued', 'sent', 'partial'].includes(d.status) && d.openCents > 0;
    if (statusFilter === 'draft') return d.status === 'draft';
    if (statusFilter === 'paid') return d.status === 'paid' || (d.status !== 'draft' && d.openCents <= 0);
    return true;
  });
  syncPickedForBook(filtered);
  return { all, years, monthsWithData, inPeriod, filtered };
}

function initInvoiceForm(existingDoc = null, preset = {}) {
  const bk = bookMeta();
  const defPct = TaxRatePrefs.initialPct(bk);
  if (existingDoc) {
    const p = existingDoc.payload || {}, comp = p.companySnapshot || {};
    form = {
      invoiceId: existingDoc.id, customer: p.customerName || '', customerEmail: p.customerEmail || '',
      customerPhone: p.customerPhone || '', customerAddress: p.customerAddress || '',
      date: existingDoc.docDate || today(), dueDate: existingDoc.dueDate || addDaysStr(existingDoc.docDate || today(), 30),
      pricesIncludeTax: Boolean(p.pricesIncludeTax), documentLocale: normalizeInvoiceLocale(p.documentLocale || getInvoiceLocale(existingDoc), 'bi'),
      notes: p.notes || p.memo || '', merchantNote: p.merchantNote || '', etransferEmail: p.etransferEmail || bk.profile?.email || '',
      compName: comp.name || bk.legalName || bk.name || '', compTax: comp.taxNumber || bk.taxRegistrationNumber || '', compAddr: comp.address || bk.profile?.address || '',
      lines: (Array.isArray(p.lines) && p.lines.length ? p.lines : [{ description: '', quantity: 1, unitPriceCents: 0, taxRate: defPct / 100 }]).map((l) => ({
        description: l.description || '', quantity: String(l.quantity ?? 1), unitPrice: centsToArg(l.unitPriceCents ?? 0),
        taxPct: l.taxRate !== undefined ? normPct(Number(l.taxRate) * 100) : defPct, lineNote: l.lineNote || '',
      })),
    };
    return;
  }
  const defLoc = getInvoiceLocale();
  form = {
    invoiceId: '', customer: preset.customer || '', customerEmail: preset.customerEmail || '',
    customerPhone: preset.customerPhone || '', customerAddress: preset.customerAddress || '',
    date: preset.date || today(), dueDate: preset.dueDate || addDaysStr(preset.date || today(), 30),
    pricesIncludeTax: false, documentLocale: defLoc, notes: INVOICE_DEFAULT_NOTES[defLoc] || INVOICE_DEFAULT_NOTES.zh, merchantNote: '',
    etransferEmail: bk.profile?.email || '', compName: bk.legalName || bk.name || '', compTax: bk.taxRegistrationNumber || '', compAddr: bk.profile?.address || '',
    lines: [{ description: '', quantity: '1', unitPrice: '', taxPct: defPct, lineNote: '' }],
  };
}

function syncInvoiceFormFromDom() {
  const root = $('obb-invoicing');
  if (!root || !form || view !== 'editor') return;
  const g = (n) => $(`jm-inv-${n}`) || root.querySelector?.(`[name="${n}"]`);
  for (const k of ['customer', 'customerEmail', 'customerPhone', 'customerAddress', 'date', 'dueDate', 'documentLocale', 'notes', 'merchantNote', 'etransferEmail', 'compName', 'compTax', 'compAddr']) {
    const el = g(k);
    if (el && el.value !== undefined) form[k] = el.value;
  }
  const rows = [...(root.querySelectorAll?.('.jm-doc-line') || [])];
  if (rows.length) {
    form.lines = rows.map((r) => ({
      description: r.querySelector('[name="ldesc"]')?.value ?? '', quantity: r.querySelector('[name="lqty"]')?.value ?? '1',
      unitPrice: r.querySelector('[name="lprice"]')?.value ?? '', taxPct: normPct(r.querySelector('[name="ltax"]')?.value ?? 0),
      lineNote: r.querySelector('[name="lnote"]')?.value ?? '',
    }));
  } else {
    form.lines = form.lines.map((l, idx) => ({
      description: $(`jm-inv-ldesc-${idx}`)?.value ?? l.description,
      quantity: $(`jm-inv-lqty-${idx}`)?.value ?? l.quantity,
      unitPrice: $(`jm-inv-lprice-${idx}`)?.value ?? l.unitPrice,
      taxPct: $(`jm-inv-ltax-${idx}`)?.value !== undefined ? normPct($(`jm-inv-ltax-${idx}`).value) : l.taxPct,
      lineNote: $(`jm-inv-lnote-${idx}`)?.value ?? l.lineNote,
    }));
  }
}

function buildProposeInvoiceArgs() {
  const clean = (s) => String(s ?? '').replace(/[$,\s]/g, '').trim();
  const lines = form.lines
    .map((l) => ({ description: l.description.trim() || '服务项目', quantity: clean(l.quantity) || '1', unit_price: clean(l.unitPrice), tax_rate: normPct(l.taxPct) / 100, line_note: l.lineNote.trim() }))
    .filter((l) => l.unit_price && Number(l.unit_price) > 0);
  const a = {
    customer: form.customer.trim(), customer_email: form.customerEmail.trim(), customer_phone: form.customerPhone.trim(),
    customer_address: form.customerAddress.trim(), date: form.date || today(), due_date: form.dueDate || undefined,
    prices_include_tax: form.pricesIncludeTax, document_locale: form.documentLocale || 'zh',
    notes: form.notes.trim(), merchant_note: form.merchantNote.trim(), etransfer_email: form.etransferEmail.trim(),
    company_snapshot: { name: form.compName.trim(), taxNumber: form.compTax.trim(), address: form.compAddr.trim() }, lines,
  };
  if (form.invoiceId) a.invoice_id = form.invoiceId;
  return a;
}

function renderInvoicePreviewBox() {
  const box = $('jm-inv-dryrun');
  if (!box || !form) return;
  const args = buildProposeInvoiceArgs();
  if (!args.customer || !args.lines.length) {
    box.innerHTML = '<span class="mf-hint">填好客户名称与至少一行单价后，系统自动算出税前小计、各行销售税与应收总额。</span>';
    return;
  }
  if (!isInvoicingReady()) {
    box.innerHTML = '<span class="mf-hint">点下方「保存草稿」或「保存并立即发出锁定」时，将自动按本省税率核算出各行销售税与应收总额。</span>';
    return;
  }
  try {
    const c = tool('propose_invoice', { ...args, idempotency_key: uid(), dry_run: true }).card || {};
    box.innerHTML = `<div class="mf-preview-row"><span>税前小计</span><span class="num">${fmt(c.subtotalCents)}</span></div>
      <div class="mf-preview-row mf-sub"><span>销售税合计</span><span class="num" style="color:var(--tax-text);">${fmt(c.taxCents)}</span></div>
      <div class="mf-preview-row"><strong>应收总额 (${esc(form.documentLocale.toUpperCase())})</strong><strong class="num" style="color:var(--income-text);font-size:var(--fs-lg);">${fmt(c.totalCents)}</strong></div>`;
  } catch (e) { box.innerHTML = `<span class="mf-error">${explain(e)}</span>`; }
}

function renderInvoicesListPane() {
  const { years, monthsWithData, inPeriod, filtered } = getFilteredInvoiceState();
  let billedCents = 0, paidCents = 0, openCents = 0;
  for (const d of inPeriod) {
    billedCents += Number(d.totalCents || 0);
    paidCents += Number(d.paidCents || 0);
    if (['issued', 'sent', 'partial'].includes(d.status)) openCents += Math.max(0, Number(d.openCents || 0));
  }
  const periodTitle = yearFilter === 0 ? '全部年度' : (monthFilter > 0 ? `${yearFilter} 年 ${monthFilter} 月` : `${yearFilter} 全年`);
  const pickCount = pickedInvoiceIds.length;
  return `
    <div class="jm-period-strip jm-hscroll">
      <select class="mf-input jm-period-year" onchange="window.OBB.app.jmInvSetYear(this.value)">
        <option value="0" ${yearFilter === 0 ? 'selected' : ''}>全部</option>
        ${years.map((y) => `<option value="${y}" ${y === yearFilter ? 'selected' : ''}>${y}</option>`).join('')}
      </select>
      <span class="jm-period-divider" aria-hidden="true"></span>
      <button type="button" class="jm-chip ${monthFilter === 0 ? 'active' : ''}" onclick="window.OBB.app.jmInvSetMonth(0)">全年</button>
      ${monthsWithData.map((m) => `<button type="button" class="jm-chip ${monthFilter === m ? 'active' : ''}" onclick="window.OBB.app.jmInvSetMonth(${m})">${m}月</button>`).join('')}
    </div>
    <div class="jm-flat-summary">
      <div class="jm-flat-head">
        <span class="jm-flat-title">${esc(periodTitle)}</span>
        <span class="jm-flat-count">${inPeriod.length} 张发票</span>
      </div>
      <div class="jm-flat-metrics">
        <div class="jm-flat-metric"><span class="jm-flat-k">开票总额</span><strong class="jm-flat-v num">${fmt(billedCents)}</strong></div>
        <div class="jm-flat-metric"><span class="jm-flat-k">已收款</span><strong class="jm-flat-v num" style="color:var(--income-text);">${fmt(paidCents)}</strong></div>
        <div class="jm-flat-metric"><span class="jm-flat-k">待收款</span><strong class="jm-flat-v num" style="color:var(--expense-text);">${fmt(openCents)}</strong></div>
      </div>
    </div>
    <div class="jm-inv-actions-row">
      <button type="button" class="jm-inv-circle-btn" onclick="window.OBB.app.jmInvOpenMap()" title="客户地图${pickCount ? ` (${pickCount})` : ''}" aria-label="客户地图">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="3 6 9 3 15 6 21 3 21 18 15 21 9 18 3 21 3 6"/><line x1="9" y1="3" x2="9" y2="18"/><line x1="15" y1="6" x2="15" y2="21"/></svg>
      </button>
      <button type="button" class="jm-inv-circle-btn" onclick="window.OBB.app.jmInvOpenRoute()" title="路线规划${pickCount ? ` (${pickCount})` : ''}" aria-label="路线规划">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>
      </button>
      <button type="button" class="jm-inv-circle-btn" onclick="window.OBB.app.jmInvExportBatch()" title="导出发票" aria-label="导出发票">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
      </button>
    </div>
    <div class="jm-inv-toolbar">
      <div class="jm-chip-strip">
        ${[['all', '全部'], ['open', '未结清'], ['draft', '草稿'], ['paid', '已结清']].map(([id, lbl]) =>
          `<button type="button" class="jm-chip ${statusFilter === id ? 'active' : ''}" onclick="window.OBB.app.jmInvSetStatus('${id}')">${lbl}</button>`).join('')}
      </div>
      <div style="display:flex;align-items:center;gap:var(--space-2);flex-wrap:wrap;margin-left:auto;">
        ${pickCount > 0 ? `<div class="jm-pick-bar"><span>已按序勾选 ${pickCount} 张</span><button type="button" class="jm-mini-link" onclick="window.OBB.app.jmInvClearPick()">清空</button></div>` : ''}
      </div>
    </div>
    <div class="jm-list-stack">
      ${filtered.length ? filtered.map((d) => {
        const statusZh = { draft: '草稿', issued: '已发出', sent: '已发送', partial: '部分收款', paid: '已结清', void: '已作废' }[d.status] || d.status;
        const isPaid = d.status === 'paid' || (d.status !== 'draft' && Number(d.openCents || 0) <= 0);
        const orderIdx = pickedInvoiceIds.indexOf(d.id);
        const picked = orderIdx >= 0;
        const isActive = activeDocId === d.id && view === 'detail';
        const clientLine = [d.payload?.customerName || d.summary, d.payload?.customerAddress].filter(Boolean).join(' · ');
        return `<div class="tx-item-row jm-inv-row ${isActive ? 'is-selected' : ''}">
          <button type="button" class="jm-order-chk ${picked ? 'is-checked' : ''}" aria-pressed="${picked}" title="按顺序勾选用于路线与批量导出"
            onclick="event.stopPropagation(); window.OBB.app.jmInvTogglePick('${esc(d.id)}')">${picked ? (orderIdx + 1) : ''}</button>
          <div class="jm-inv-row-body" onclick="window.OBB.app.jmInvOpenDetail('${esc(d.id)}')">
            <div class="jm-inv-no">${esc(d.docNumber)}</div>
            <div class="jm-inv-sub">${esc(clientLine)}</div>
            <div class="jm-inv-dates">开票 ${esc(shortDate(d.docDate))}${d.dueDate ? ` · 到期 ${esc(shortDate(d.dueDate, d.docDate))}` : ''}</div>
          </div>
          <div style="text-align:right;cursor:pointer;flex-shrink:0;" onclick="window.OBB.app.jmInvOpenDetail('${esc(d.id)}')">
            <div class="jm-inv-amt num ${isPaid ? 'is-paid' : d.status === 'draft' ? 'is-draft' : ''}">${fmt(d.totalCents)}</div>
            <div class="jm-inv-cap ${isPaid ? 'is-paid' : d.openCents > 0 && d.status !== 'draft' ? 'is-open' : ''}">${d.openCents > 0 && d.status !== 'draft' ? (d.openCents >= d.totalCents ? '待收款' : `未收 ${fmt(d.openCents)}`) : esc(statusZh)}</div>
          </div>
        </div>`;
      }).join('') : emptyHtml({ icon: 'receipt', title: '这段时间没有发票', hint: '开一张发票，收款进度会在这里跟着走。', action: { label: '新建发票', onclick: 'window.OBB.app.jmInvFabClick()' } })}
    </div>`;
}

// 与参照日期（缺省为今年）同一年的日期省掉年份，列表行才放得下一行；完整日期在详情页
function shortDate(iso, ref) {
  const s = String(iso || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const baseYear = ref ? String(ref).slice(0, 4) : String(new Date().getFullYear());
  return s.slice(0, 4) === baseYear ? s.slice(5) : s;
}

function renderInvoiceEditor() {
  const presets = TaxRatePrefs.presets(bookMeta()), svcs = listServiceItems();
  const clients = listContacts().filter((c) => c.role === 'customer' || !c.role);
  return `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
      <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmInvBackList()">← 返回发票列表</button>
      <span style="font-weight:700;">${form.invoiceId ? '编辑草稿发票' : '新建专业发票'}</span>
    </div>
    <div class="mf-row">
      <label class="mf-field"><span class="mf-label">客户名称 *</span>
        <input class="mf-input" id="jm-inv-customer" name="customer" list="jm-inv-clients" placeholder="输入或选择客户，例如 Maple Kitchens" value="${esc(form.customer)}" onchange="window.OBB.app.jmInvFillClient(this.value)">
        <datalist id="jm-inv-clients">${clients.map((c) => `<option value="${esc(c.name)}"></option>`).join('')}</datalist>
      </label>
      <label class="mf-field"><span class="mf-label">发票语言</span>
        <select class="mf-input" id="jm-inv-documentLocale" name="documentLocale" onchange="window.OBB.app.jmInvSetLocale(this.value)">
          <option value="zh" ${form.documentLocale === 'zh' ? 'selected' : ''}>中文</option>
          <option value="en" ${form.documentLocale === 'en' ? 'selected' : ''}>English</option>
          <option value="bi" ${form.documentLocale === 'bi' ? 'selected' : ''}>中英双语</option>
          <option value="fr" ${form.documentLocale === 'fr' ? 'selected' : ''}>Français</option>
        </select>
      </label>
    </div>
    <div class="mf-row">
      <label class="mf-field"><span class="mf-label">客户电话 / 邮箱</span>
        <div style="display:flex;gap:6px;"><input class="mf-input" id="jm-inv-customerPhone" name="customerPhone" placeholder="电话" value="${esc(form.customerPhone)}"><input class="mf-input" id="jm-inv-customerEmail" name="customerEmail" placeholder="邮箱" value="${esc(form.customerEmail)}"></div>
      </label>
      <label class="mf-field"><span class="mf-label">客户地址（印在发票抬头）</span><input class="mf-input" id="jm-inv-customerAddress" name="customerAddress" placeholder="地址（选填）" value="${esc(form.customerAddress)}"></label>
    </div>
    <div class="mf-row">
      <label class="mf-field"><span class="mf-label">开票日期</span><input class="mf-input" type="date" id="jm-inv-date" name="date" value="${esc(form.date)}"></label>
      <label class="mf-field"><span class="mf-label">到期日期 <button type="button" class="jm-mini-link" onclick="window.OBB.app.jmInvSetDueDays(14)">+14天</button> <button type="button" class="jm-mini-link" onclick="window.OBB.app.jmInvSetDueDays(30)">+30天</button></span>
        <input class="mf-input" type="date" id="jm-inv-dueDate" name="dueDate" value="${esc(form.dueDate)}">
      </label>
    </div>
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:var(--space-2);margin:10px 0 6px;">
      <span class="mf-label">项目明细 *（支持每行独立税率）</span>
      <div class="jm-seg-mini">
        <button type="button" class="${!form.pricesIncludeTax ? 'active' : ''}" onclick="window.OBB.app.jmInvSetIncTax(false)">单价不含税</button>
        <button type="button" class="${form.pricesIncludeTax ? 'active' : ''}" onclick="window.OBB.app.jmInvSetIncTax(true)">单价已含税</button>
      </div>
    </div>
    ${svcs.length ? `<div class="jm-chip-strip" style="margin-bottom:var(--space-2);"><span class="mf-hint">常用服务：</span>${svcs.map((s) => `<button type="button" class="jm-chip" onclick="window.OBB.app.jmInvPickService('${esc(s.id)}')">+ ${esc(s.payload?.name || s.summary)} (${fmt(s.totalCents)})</button>`).join('')}</div>` : ''}
    <div id="jm-inv-lines" class="jm-lines-box">
      ${form.lines.map((l, idx) => {
        const rateOpts = [...new Set([...presets, l.taxPct])];
        return `<div class="jm-doc-line"><div class="jm-doc-line-top">
          <input class="mf-input" style="flex:2;min-width:140px;" id="jm-inv-ldesc-${idx}" name="ldesc" placeholder="服务/商品名称" value="${esc(l.description)}">
          <input class="mf-input" style="width:68px;" id="jm-inv-lqty-${idx}" name="lqty" inputmode="decimal" placeholder="数量" value="${esc(l.quantity)}">
          <input class="mf-input" style="width:102px;" id="jm-inv-lprice-${idx}" name="lprice" inputmode="decimal" placeholder="单价" value="${esc(l.unitPrice)}">
          <select class="mf-input" style="width:98px;" id="jm-inv-ltax-${idx}" name="ltax">${rateOpts.map((p) => `<option value="${p}" ${normPct(p) === normPct(l.taxPct) ? 'selected' : ''}>${p === 0 ? '免税 0%' : fmtPct(p)}</option>`).join('')}</select>
          ${form.lines.length > 1 ? `<button type="button" class="btn btn-ghost btn-xs" onclick="window.OBB.app.jmInvRemoveLine(${idx})">✕</button>` : ''}
        </div><input class="mf-input" style="margin-top:5px;font-size:var(--fs-xs);" id="jm-inv-lnote-${idx}" name="lnote" placeholder="行说明（印在项目下方，可不填）" value="${esc(l.lineNote)}"></div>`;
      }).join('')}
    </div>
    <button type="button" class="btn btn-secondary btn-xs" style="margin-top:6px;" onclick="window.OBB.app.jmInvAddLine()">+ 再加一行项目</button>
    <div class="mf-preview" id="jm-inv-dryrun" style="margin-top:10px;"></div>
    <div class="mf-row" style="margin-top:var(--space-2);">
      <label class="mf-field"><span class="mf-label">e-Transfer 收款邮箱</span><input class="mf-input" id="jm-inv-etransferEmail" name="etransferEmail" placeholder="payments@company.ca" value="${esc(form.etransferEmail)}"></label>
      <label class="mf-field"><span class="mf-label">内部备注（仅老板可见）</span><input class="mf-input" id="jm-inv-merchantNote" name="merchantNote" placeholder="例如 熟客九折" value="${esc(form.merchantNote)}"></label>
    </div>
    <label class="mf-field"><span class="mf-label">客户备注 / 付款条款</span><textarea class="mf-input" rows="2" id="jm-inv-notes" name="notes">${esc(form.notes)}</textarea></label>
    <details style="margin-top:var(--space-2);font-size:var(--fs-xs);color:var(--text-secondary);">
      <summary style="cursor:pointer;font-weight:600;">票面公司资料（抬头 / GST·HST 税号 / 地址）</summary>
      <div class="mf-row" style="margin-top:6px;"><input class="mf-input" id="jm-inv-compName" name="compName" placeholder="公司名称" value="${esc(form.compName)}"><input class="mf-input" id="jm-inv-compTax" name="compTax" placeholder="GST/HST 税号" value="${esc(form.compTax)}"></div>
      <input class="mf-input" style="margin-top:6px;" id="jm-inv-compAddr" name="compAddr" placeholder="公司地址与电话" value="${esc(form.compAddr)}">
    </details>
    <div class="mf-actions" style="margin-top:var(--space-3);">
      <button type="button" class="btn btn-secondary btn-sm" onclick="window.OBB.app.jmInvSubmit(false)">保存草稿</button>
      <button type="button" class="btn btn-approve btn-sm" onclick="window.OBB.app.jmInvSubmit(true)">保存并立即发出锁定</button>
    </div>`;
}

function renderInvoiceDetailPane(docId) {
  if (!docId) return '<div class="ch-empty">点左侧任意发票查看收款台账、关联成本毛利与打印预览。</div>';
  let det;
  try { det = tool('get_document_detail', { id: docId }); } catch { return ''; }
  const doc = det?.document;
  if (!doc) return '';
  const p = doc.payload || {};
  const isDraft = doc.status === 'draft' && !doc.lockedReason;
  const openCents = Math.max(0, Number(doc.totalCents || 0) - Number(doc.paidCents || 0));
  let payments = [], costs = [];
  try { payments = (tool('query_ledger', { scope: 'transactions', source_doc_id: doc.id, limit: 50 }).items || []).filter((t) => t.entryKind === 'payment' && t.status === 'posted'); } catch { /* ignore */ }
  try { costs = (tool('query_ledger', { scope: 'transactions', cost_invoice_id: doc.id, limit: 50 }).items || []).filter((t) => t.status === 'posted'); } catch { /* ignore */ }
  const costNetCents = costs.reduce((acc, t) => acc + Math.max(0, Number(t.totalCents || 0) - Number(t.taxCents || 0)), 0);
  const grossProfitCents = Number(doc.subtotalCents || 0) - costNetCents;
  const loc = getInvoiceLocale(doc);
  previewDoc = doc;
  previewHtmlCache = renderInvoicePrintHtml({ doc, book: bookMeta(), formatCents: fmt, locale: loc });
  previewDocMeta = { id: doc.id, docNumber: doc.docNumber || doc.id, isDraft: doc.status === 'draft' };
  const embedPreviewHtml = toEmbedA4Html(previewHtmlCache);
  return `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;flex-wrap:wrap;gap:6px;">
      <button type="button" class="btn btn-secondary btn-xs jm-inv-back-btn" onclick="window.OBB.app.jmInvBackList()">← 返回列表</button>
      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
        ${renderInvoiceLocaleSeg(loc)}
        <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmInvPrint()">打印 / 导出 PDF</button>
        ${!isDraft && openCents > 0 ? `<button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.copyCollectionDraft('${esc(doc.id)}')">复制催款话术</button>` : ''}
        ${!isDraft && openCents > 0 ? `<button type="button" class="btn btn-approve btn-xs" onclick="window.OBB.app.jmInvRecordPayment('${esc(doc.id)}')">登记收款</button>` : ''}
        ${isDraft ? `<button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmInvEditDraft('${esc(doc.id)}')">编辑草稿</button>` : ''}
        ${isDraft ? `<button type="button" class="btn btn-approve btn-xs" onclick="window.OBB.app.jmInvTransition('${esc(doc.id)}','issue')">发出并锁定</button>` : ''}
        ${!isDraft && doc.paidCents === 0 ? `<button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmInvTransition('${esc(doc.id)}','revert_to_draft')">退回草稿</button>` : ''}
        ${isDraft ? `<button type="button" class="btn btn-ghost btn-xs" style="color:var(--expense-text);" onclick="window.OBB.app.jmInvDeleteDraft('${esc(doc.id)}')">删除</button>` : ''}
      </div>
    </div>
    <div class="jm-kpi-grid3" style="margin-bottom:10px;">
      <div class="jm-kpi-card"><div class="jm-kpi-k">${esc(doc.docNumber)} · ${esc(p.customerName || '')}</div><div class="jm-kpi-v num" style="color:var(--income-text);">${fmt(doc.totalCents)}</div><div class="mf-hint">小计 ${fmt(doc.subtotalCents)} + 税 ${fmt(doc.taxCents)}</div></div>
      <div class="jm-kpi-card"><div class="jm-kpi-k">未收余额</div><div class="jm-kpi-v num" style="color:${openCents > 0 ? 'var(--expense-text)' : 'var(--income-text)'};">${fmt(openCents)}</div><div class="mf-hint">已收 ${fmt(doc.paidCents)}</div></div>
      <div class="jm-kpi-card"><div class="jm-kpi-k">项目毛利（税前）</div><div class="jm-kpi-v num" style="color:${grossProfitCents >= 0 ? 'var(--income-text)' : 'var(--expense-text)'};">${fmt(grossProfitCents, { sign: true })}</div><div class="mf-hint">关联成本 ${fmt(costNetCents)}</div></div>
    </div>
    <div class="mf-row">
      <div class="jm-subcard">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;"><strong>收款台账 (${payments.length})</strong>${!isDraft && openCents > 0 ? `<button type="button" class="jm-mini-link" onclick="window.OBB.app.jmInvRecordPayment('${esc(doc.id)}')">+ 记收款</button>` : ''}</div>
        ${payments.length ? payments.map((t) => `<div class="mf-preview-row"><span>${esc(t.date)} · ${esc(t.memo || '发票收款')}</span><span class="num" style="color:var(--income-text);">${fmt(t.totalCents)}</span></div>`).join('') : '<div class="mf-hint">暂无收款记录</div>'}
      </div>
      <div class="jm-subcard">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;"><strong>关联成本 (${costs.length})</strong><button type="button" class="jm-mini-link" onclick="window.OBB.app.jmInvAddCost('${esc(doc.id)}')">+ 记成本</button></div>
        ${costs.length ? costs.map((t) => `<div class="mf-preview-row"><span>${esc(t.date)} · ${esc(t.memo || t.contact || '成本')}</span><span class="num" style="color:var(--expense-text);">-${fmt(t.totalCents - t.taxCents)}</span></div>`).join('') : '<div class="mf-hint">关联材料/外包支出自动算毛利</div>'}
      </div>
    </div>
    <div class="jm-a4-thumb-card">
      <div class="jm-a4-thumb-head">
        <div class="jm-a4-thumb-title-row">
          <span class="jm-a4-thumb-title">A4 发票打印版</span>
          <span class="jm-a4-thumb-meta">A4 · 210×297mm</span>
        </div>
        <button type="button" class="btn btn-secondary btn-xs jm-a4-thumb-open-btn" onclick="window.OBB.app.jmInvPrint()">${ICON_EXPAND}<span>放大查看</span></button>
      </div>
      <div class="jm-a4-thumb-stage" role="button" tabindex="0" aria-label="打开 A4 原尺寸预览与缩放"
        onclick="window.OBB.app.jmInvPrint()"
        onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();window.OBB.app.jmInvPrint();}">
        <div class="jm-a4-thumb-viewport">
          <iframe class="jm-a4-thumb-frame" title="发票打印预览" sandbox="allow-same-origin allow-modals allow-scripts" tabindex="-1" srcdoc="${esc(embedPreviewHtml)}"></iframe>
        </div>
        <div class="jm-a4-thumb-hint">${ICON_ZOOM_IN}<span>点击打开 A4 原尺寸预览与缩放</span></div>
      </div>
    </div>`;
}

function renderInvoicesTab() {
  if (view === 'editor') return renderInvoiceEditor();
  const detailHtml = activeDocId ? renderInvoiceDetailPane(activeDocId) : '';
  return `<div class="jm-inv-split ${view === 'detail' ? 'is-detail' : 'is-list'}"><div class="jm-inv-master">${renderInvoicesListPane()}</div><div class="jm-inv-detail">${detailHtml || '<div class="ch-empty">选择一张发票查看详情与 A4 预览。</div>'}</div></div>`;
}

function renderServicesTab() {
  const items = listServiceItems();
  return `<div class="jm-list-stack">${items.length ? items.map((s) => `<div class="tx-item-row">
    <div style="flex:1;min-width:0;"><div style="font-weight:600;">${esc(s.payload?.name || s.summary)}</div><div style="font-size:var(--fs-xs);color:var(--text-secondary);">${esc(s.payload?.defaultNote || '无默认说明')} · 已用 ${Number(s.payload?.pickCount || 0)} 次</div></div>
    <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;"><span class="num" style="font-weight:700;">${fmt(s.totalCents)}</span>
      <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmSvcStartInvoice('${esc(s.id)}')">开票</button>
      <button type="button" class="btn btn-ghost btn-xs" onclick="window.OBB.app.jmSvcEdit('${esc(s.id)}')">改</button>
      <button type="button" class="btn btn-ghost btn-xs" style="color:var(--expense-text);" onclick="window.OBB.app.jmSvcDelete('${esc(s.id)}')">删</button>
    </div></div>`).join('') : emptyHtml({ icon: 'briefcase', title: '还没有常用服务项目', hint: '建好后开发票一键点选。', action: { label: '新建项目', onclick: 'window.OBB.app.jmInvFabClick()' } })}</div>`;
}

function renderServiceEditorModal() {
  const sf = svcForm || { id: '', docNumber: '', name: '', price: '', note: '' };
  modal('obb-svc-editor', `
    <div class="mf-head"><div style="font-weight:700;font-size:var(--fs-lg);">${sf.id ? '编辑常用服务项目' : '新建常用服务项目'}</div><button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmSvcEditCancel()">关闭</button></div>
    <div class="mf-form">
      <div class="mf-row">
        <label class="mf-field"><span class="mf-label">项目名称 *</span><input class="mf-input" id="jm-svc-name" placeholder="例如 上门检修人工 / 定制橱柜延米" value="${esc(sf.name)}"></label>
        <label class="mf-field"><span class="mf-label">默认单价 ($)</span><input class="mf-input" id="jm-svc-price" inputmode="decimal" placeholder="0.00" value="${esc(sf.price)}"></label>
      </div>
      <label class="mf-field"><span class="mf-label">默认行说明（选填）</span><input class="mf-input" id="jm-svc-note" placeholder="例如 含基础辅料" value="${esc(sf.note)}"></label>
      <div class="mf-actions"><button type="button" class="btn btn-secondary btn-sm" onclick="window.OBB.app.jmSvcEditCancel()">取消</button><button type="button" class="btn btn-approve btn-sm" onclick="window.OBB.app.jmSvcSave()">${sf.id ? '保存修改' : '添加项目'}</button></div>
    </div>`, '520px');
}

function renderClientsTab() {
  const all = listContacts(), invs = listInvoices().filter((d) => d.status !== 'void'), statsByName = {};
  for (const d of invs) {
    const k = String(d.payload?.customerName || '').trim().toLowerCase();
    if (!k) continue;
    const s = (statsByName[k] ||= { total: 0, open: 0, lastDate: '' });
    s.total += Number(d.totalCents || 0);
    if (['issued', 'sent', 'partial'].includes(d.status) && d.openCents > 0) s.open += Number(d.openCents || 0);
    if (String(d.docDate || '') > s.lastDate) s.lastDate = String(d.docDate || '');
  }
  const q = clientSearch.trim().toLowerCase();
  const list = all
    .filter((c) => (clientRoleFilter === 'all' || c.role === clientRoleFilter) && (!q || `${c.name} ${c.phone} ${c.address}`.toLowerCase().includes(q)))
    .sort((a, b) => {
      const sa = statsByName[String(a.name || '').trim().toLowerCase()] || { total: 0, lastDate: '' };
      const sb = statsByName[String(b.name || '').trim().toLowerCase()] || { total: 0, lastDate: '' };
      return clientSort === 'recent'
        ? String(sb.lastDate || b.updatedAt || '').localeCompare(String(sa.lastDate || a.updatedAt || '')) || String(a.name || '').localeCompare(String(b.name || ''))
        : (sb.total - sa.total) || String(a.name || '').localeCompare(String(b.name || ''));
    });
  return `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:var(--space-2);flex-wrap:wrap;margin-bottom:10px;">
      <div class="jm-chip-strip">${[['customer', '客户'], ['vendor', '供应商'], ['all', '全部']].map(([id, lbl]) => `<button type="button" class="jm-chip ${clientRoleFilter === id ? 'active' : ''}" onclick="window.OBB.app.jmCliFilter('${id}')">${lbl}</button>`).join('')}</div>
      <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
        <div class="jm-seg-mini">
          <button type="button" class="${clientSort === 'amount' ? 'active' : ''}" onclick="window.OBB.app.jmCliSetSort('amount')">金额</button>
          <button type="button" class="${clientSort === 'recent' ? 'active' : ''}" onclick="window.OBB.app.jmCliSetSort('recent')">最近</button>
        </div>
        <input class="jm-cat-search" placeholder="搜姓名/电话/地址…" value="${esc(clientSearch)}" oninput="window.OBB.app.jmCliSearch(this.value)">
      </div>
    </div>
    <div class="jm-list-stack">
      ${list.length ? list.map((c) => {
        const st = statsByName[String(c.name || '').trim().toLowerCase()] || { total: 0, open: 0 };
        const roleZh = { customer: '客户', vendor: '供应商', contractor: '分包工' }[c.role] || '联系人';
        const note = getContactMerchantNote(c);
        return `<div class="tx-item-row" style="cursor:pointer;" onclick="window.OBB.app.jmCdOpen('${esc(c.id)}')">
          <div style="flex:1;min-width:0;">
            <div style="font-weight:600;display:flex;align-items:center;gap:6px;flex-wrap:wrap;"><span>${esc(c.name)}</span><span class="pill pill-subtle">${roleZh}</span>${st.open > 0 ? `<span class="pill pill-expense">待收 ${fmt(st.open)}</span>` : ''}</div>
            <div style="font-size:var(--fs-xs);color:var(--text-secondary);">${esc([c.phone, c.address, note].filter(Boolean).join(' · ') || '点击查看详情与补充资料')}</div>
          </div>
          <div style="display:flex;align-items:center;gap:6px;">
            ${st.total > 0 ? `<span class="num" style="font-weight:700;color:var(--income-text);">${fmt(st.total)}</span>` : ''}
            <button type="button" class="btn btn-secondary btn-xs" onclick="event.stopPropagation(); window.OBB.app.jmInvOpenCreateFor('${esc(c.id)}')">开票</button>
          </div>
        </div>`;
      }).join('') : emptyHtml({ icon: 'users', title: '没有匹配的客户或供应商', action: { label: '新增', onclick: 'window.OBB.app.jmInvFabClick()' } })}
    </div>`;
}

export function renderInvoicesTabRoot() {
  const root = $('obb-invoicing');
  if (!root || !wb.manifest) return;
  syncPickedForBook();
  const legacyBtn = ''; // 「恢复旧版档案」已收进 设置 → 数据管理
  const showFab = !(tab === 'invoices' && view === 'editor');
  const fabTitle = tab === 'services' ? '新建服务项目' : tab === 'clients' ? '新增联系人' : '新建发票';
  root.innerHTML = `
    <div class="jm-ws-shell">
      ${legacyBtn}
      <div class="mf-tabs" role="tablist">
        <button type="button" role="tab" class="seg-btn ${tab === 'services' ? 'active' : ''}" onclick="window.OBB.app.jmInvSwitchTab('services')">项目</button>
        <button type="button" role="tab" class="seg-btn ${tab === 'invoices' ? 'active' : ''}" onclick="window.OBB.app.jmInvSwitchTab('invoices')">发票</button>
        <button type="button" role="tab" class="seg-btn ${tab === 'clients' ? 'active' : ''}" onclick="window.OBB.app.jmInvSwitchTab('clients')">客户</button>
      </div>
      <div class="jm-page-frame">
        <div class="jm-ws-body" oninput="window.OBB.app.jmInvLiveInput()" onchange="window.OBB.app.jmInvLiveInput()">
          ${tab === 'services' ? renderServicesTab() : tab === 'clients' ? renderClientsTab() : renderInvoicesTab()}
        </div>
      </div>
      <div class="jm-page-dots" aria-hidden="true">
        <button type="button" class="jm-page-dot ${tab === 'services' ? 'active' : ''}" onclick="window.OBB.app.jmInvSwitchTab('services')" tabindex="-1"></button>
        <button type="button" class="jm-page-dot ${tab === 'invoices' ? 'active' : ''}" onclick="window.OBB.app.jmInvSwitchTab('invoices')" tabindex="-1"></button>
        <button type="button" class="jm-page-dot ${tab === 'clients' ? 'active' : ''}" onclick="window.OBB.app.jmInvSwitchTab('clients')" tabindex="-1"></button>
      </div>
      ${showFab ? `<button type="button" class="jm-fab" title="${esc(fabTitle)}" aria-label="${esc(fabTitle)}" onclick="window.OBB.app.jmInvFabClick()">+</button>` : ''}
    </div>`;
  if (tab === 'invoices' && view === 'list') {
    // 对齐原版 InvoicesTabView 指标金额的 minimumScaleFactor(0.5)：名义 26px，列宽不足时逐像素缩小，绝不与邻列重叠。
    const vs = [...root.querySelectorAll('.jm-flat-v')];
    const fitAll = () => {
      if (!vs.every((el) => el.clientWidth)) return; // 页签隐藏时量不出宽度，显示后由 ResizeObserver 再量
      let size = 26;
      const over = () => vs.some((el) => el.scrollWidth > el.clientWidth + 1);
      vs.forEach((el) => { el.style.fontSize = `${size}px`; });
      while (size > 13 && over()) { size -= 1; vs.forEach((el) => { el.style.fontSize = `${size}px`; }); } // 三个数字同一字号，谁长按谁缩
    };
    fitAll();
    if (typeof ResizeObserver === 'function' && vs[0]) new ResizeObserver(fitAll).observe(vs[0]);
  }
  if (tab === 'invoices' && view === 'editor') renderInvoicePreviewBox();
  if (tab === 'invoices' && view === 'detail' && activeDocId) attachInvoiceA4ThumbObserver(root);
  else if (thumbObserver) { try { thumbObserver.disconnect(); } catch { /* ignore */ } thumbObserver = null; }
}

const render = renderInvoicesTabRoot;

export function openInvoicesWorkspace(mode = 'list', preset = {}) {
  closeModal('obb-manual');
  closeModal('obb-jm-contracts');
  window.OBB?.app?.closeMuseDrawer?.();
  window.OBB?.app?.closeMusePlusTray?.();
  if (isLegacyJoshMoneyBook()) Promise.resolve().then(() => syncJoshMoneyModules(true));
  syncPickedForBook();
  const invs = listInvoices();
  if (yearFilter > 0 && invs.length && !invs.some((d) => String(d.docDate || '').startsWith(`${yearFilter}-`))) yearFilter = Number(String(invs[0].docDate || '').slice(0, 4)) || 0;
  if (mode === 'services' || mode === 'clients') { tab = mode; view = 'list'; }
  else {
    tab = 'invoices';
    if (mode === 'editor') { view = 'editor'; initInvoiceForm(null, preset); }
    else if (mode === 'detail' && preset.docId) { view = 'detail'; activeDocId = preset.docId; }
    else { view = 'list'; }
  }
  switchTab('invoices');
  render();
}

export const openInvoicingModal = openInvoicesWorkspace;

export const jmInvoiceActions = {
  openInvoicesWorkspace, openInvoicingModal,
  jmInvSwitchTab(t) { tab = t; if (t === 'invoices' && view === 'editor' && !form) view = 'list'; render(); },
  jmInvSetYear(y) { yearFilter = Number(y); monthFilter = 0; render(); },
  jmInvSetMonth(m) { monthFilter = Number(m); render(); },
  jmInvSetStatus(s) { statusFilter = s; render(); },
  jmInvSetLocale(loc) {
    if (tab === 'invoices' && view === 'editor' && form) {
      syncInvoiceFormFromDom();
      const prevNotes = String(form.notes || '').trim();
      const next = setInvoiceLocale(loc);
      form.documentLocale = next;
      if (!prevNotes || Object.values(INVOICE_DEFAULT_NOTES).includes(prevNotes)) {
        form.notes = INVOICE_DEFAULT_NOTES[next] || '';
      }
    } else {
      setInvoiceLocale(loc);
    }
    render();
  },
  jmInvTogglePick(id) { syncPickedForBook(); const idx = pickedInvoiceIds.indexOf(id); if (idx >= 0) pickedInvoiceIds.splice(idx, 1); else pickedInvoiceIds.push(id); render(); },
  jmInvClearPick() { pickedInvoiceIds = []; render(); },
  jmInvOpenMap() {
    const { filtered } = getFilteredInvoiceState();
    const byName = new Map(listContacts().map((c) => [String(c.name || '').trim().toLowerCase(), c]));
    if (pickedInvoiceIds.length > 0) {
      const contactIds = [], contactNames = [];
      for (const id of pickedInvoiceIds) {
        const d = filtered.find((x) => x.id === id);
        const name = String(d?.payload?.customerName || '').trim();
        if (!name) continue;
        contactNames.push(name);
        const c = byName.get(name.toLowerCase());
        if (c?.id) contactIds.push(c.id);
      }
      window.OBB.app.openClientsMapModal({ scope: 'inbox', contactIds, contactNames });
      return;
    }
    window.OBB.app.openClientsMapModal({ scope: 'all' });
  },
  jmInvOpenRoute() {
    const { filtered } = getFilteredInvoiceState();
    const docs = pickedInvoiceIds.length > 0 ? pickedInvoiceIds.map((id) => filtered.find((d) => d.id === id)).filter(Boolean) : filtered;
    const byName = new Map(listContacts().map((c) => [String(c.name || '').trim().toLowerCase(), c]));
    const stops = docs.map((d) => {
      const c = byName.get(String(d.payload?.customerName || '').trim().toLowerCase());
      return { address: String(d.payload?.customerAddress || c?.address || '').trim(), lat: c?.lat, lng: c?.lng };
    }).filter((s) => s.address || (Number.isFinite(Number(s.lat)) && Number.isFinite(Number(s.lng))));
    if (!stops.length) { toast('所选发票的客户还没有填写地址，请先在客户详情补全地址。', 'info'); return; }
    const { url, usedStops, truncatedCount } = buildGoogleMapsRouteUrl(stops);
    if (!url) { toast('无法生成有效路线链接。', 'error'); return; }
    if (truncatedCount > 0) toast(`Google 地图路线最多支持 10 个途经点，已按顺序截取前 10 站（共 ${usedStops.length + truncatedCount} 站）。`, 'info');
    openExternalUrl(url, { label: 'Google 地图路线' });
  },
  jmInvExportBatch() {
    const { filtered } = getFilteredInvoiceState();
    const docs = (pickedInvoiceIds.length > 0 ? pickedInvoiceIds.map((id) => filtered.find((d) => d.id === id)).filter(Boolean) : filtered).filter((d) => d.status !== 'void');
    if (!docs.length) { toast('当前没有可导出的发票。', 'info'); return; }
    const loc = getInvoiceLocale();
    const mkHtml = (l) => renderInvoiceBatchPrintHtml({ docs, book: bookMeta(), formatCents: fmt, locale: l });
    openDocPreviewModal({
      title: `发票批量导出 (${docs.length} 张 · 只读)`,
      html: mkHtml(loc),
      filename: `invoices-${yearFilter || 'all'}-${today()}-${loc}.html`,
      isDraft: docs.some((d) => d.status === 'draft'),
      pageFormat: 'a4',
      locales: buildInvoicePreviewLocales((nextLoc) => ({
        html: mkHtml(nextLoc),
        filename: `invoices-${yearFilter || 'all'}-${today()}-${nextLoc}.html`,
      }), loc),
    });
  },
  jmInvFabClick() {
    if (tab === 'services') { jmInvoiceActions.jmSvcOpenNew(); return; }
    if (tab === 'clients') { openContactCreateModal(clientRoleFilter === 'vendor' ? 'vendor' : 'customer', () => render()); return; }
    jmInvoiceActions.jmInvOpenCreate();
  },
  jmInvOpenCreate() { tab = 'invoices'; view = 'editor'; initInvoiceForm(null); render(); },
  jmInvOpenCreateFor(cid) {
    const c = listContacts().find((x) => x.id === cid);
    tab = 'invoices'; view = 'editor';
    initInvoiceForm(null, c ? { customer: c.name, customerEmail: c.email, customerPhone: c.phone, customerAddress: c.address } : {});
    render();
  },
  jmInvBackList() { view = 'list'; render(); },
  jmInvOpenDetail(id) { tab = 'invoices'; view = 'detail'; activeDocId = id; render(); },
  jmInvEditDraft(id) { view = 'editor'; initInvoiceForm(tool('get_document_detail', { id }).document); render(); },
  jmInvFillClient(name) {
    syncInvoiceFormFromDom();
    const c = listContacts().find((x) => String(x.name || '').toLowerCase() === String(name || '').trim().toLowerCase());
    if (c) { form.customerEmail = c.email || form.customerEmail; form.customerPhone = c.phone || form.customerPhone; form.customerAddress = c.address || form.customerAddress; render(); }
  },
  jmInvSetDueDays(days) { syncInvoiceFormFromDom(); form.dueDate = addDaysStr(form.date || today(), days); render(); },
  jmInvSetIncTax(inc) { syncInvoiceFormFromDom(); form.pricesIncludeTax = Boolean(inc); render(); },
  jmInvAddLine() { syncInvoiceFormFromDom(); form.lines.push({ description: '', quantity: '1', unitPrice: '', taxPct: TaxRatePrefs.initialPct(bookMeta()), lineNote: '' }); render(); },
  jmInvRemoveLine(i) { syncInvoiceFormFromDom(); form.lines.splice(i, 1); render(); },
  jmInvPickService(svcId) {
    syncInvoiceFormFromDom();
    const s = listServiceItems().find((x) => x.id === svcId);
    if (!s) return;
    const item = { description: s.payload?.name || s.summary, quantity: '1', unitPrice: centsToArg(s.totalCents), taxPct: TaxRatePrefs.initialPct(bookMeta()), lineNote: s.payload?.defaultNote || '' };
    if (form.lines.length === 1 && !form.lines[0].description && !form.lines[0].unitPrice) form.lines = [item];
    else form.lines.push(item);
    try { rpc('moduleDoc.upsert', { bookId: wb.book, doc: { ...s, bookId: wb.book, payload: { ...s.payload, pickCount: Number(s.payload?.pickCount || 0) + 1 } } }); persist(); } catch { /* ignore */ }
    render();
  },
  jmInvLiveInput() { if (tab === 'invoices' && view === 'editor') { syncInvoiceFormFromDom(); renderInvoicePreviewBox(); } },
  jmInvSubmit(issueNow) {
    syncInvoiceFormFromDom();
    const args = buildProposeInvoiceArgs();
    if (!args.customer) { toast('请填写客户名称。', 'error'); return; }
    if (!args.lines.length) { toast('请至少填写一行大于 0 的项目单价。', 'error'); return; }
    const res = act(() => {
      ensureCapsuleInstalled('mod-invoicing');
      return ownerDo('propose_invoice', { ...args, reasoning: '发票工作台开票', source_ref: 'jm-invoices' });
    }, issueNow ? null : '发票草稿已保存 ✓');
    const docId = res?.proposal?.resolvedEntityId;
    if (docId) {
      if (issueNow) act(() => ownerDo('propose_document_transition', { doc_id: docId, action: 'issue' }), '发票已发出并锁定 ✓');
      activeDocId = docId; view = 'detail'; render();
    }
  },
  jmInvTransition(id, action) { act(() => ownerDo('propose_document_transition', { doc_id: id, action }), action === 'issue' ? '发票已发出并锁定 ✓' : '已退回草稿，可修改内容。'); render(); },
  jmInvDeleteDraft(id) {
    act(() => { rpc('moduleDoc.deleteDraft', { bookId: wb.book, docId: id }); persist(); }, '草稿发票已删除。');
    pickedInvoiceIds = pickedInvoiceIds.filter((x) => x !== id);
    if (activeDocId === id) activeDocId = null;
    view = 'list'; render();
  },
  jmInvPrint() {
    const doc = previewDoc || (activeDocId ? (() => { try { return tool('get_document_detail', { id: activeDocId }).document; } catch { return null; } })() : null);
    if (!doc && !previewHtmlCache) return;
    const no = doc?.docNumber || previewDocMeta?.docNumber || activeDocId || today();
    const loc = getInvoiceLocale(doc);
    const mkHtml = (l) => (doc ? renderInvoicePrintHtml({ doc, book: bookMeta(), formatCents: fmt, locale: l }) : previewHtmlCache);
    openDocPreviewModal({
      title: `发票 ${no}`,
      html: mkHtml(loc),
      filename: `invoice-${no}-${loc}.html`,
      isDraft: Boolean(doc ? doc.status === 'draft' : previewDocMeta?.isDraft),
      pageFormat: 'a4',
      locales: doc ? buildInvoicePreviewLocales((nextLoc) => ({
        html: mkHtml(nextLoc),
        filename: `invoice-${no}-${nextLoc}.html`,
      }), loc) : null,
    });
  },
  jmInvRecordPayment(id) { const doc = tool('get_document_detail', { id }).document; wb.manual.open('income', { invoiceId: doc.id, amount: centsToArg(doc.openCents), customer: doc.payload?.customerName || '' }); },
  jmInvAddCost(id) { wb.manual.open('expense', { costInvoiceId: id }); },
  jmSvcOpenNew() { svcForm = { id: '', docNumber: '', name: '', price: '', note: '', pickCount: 0 }; renderServiceEditorModal(); },
  jmSvcSave() {
    const name = ($('jm-svc-name')?.value || '').trim();
    const priceEv = rpc('keypad.evaluate', { expression: ($('jm-svc-price')?.value || '0').trim() || '0' });
    const note = ($('jm-svc-note')?.value || '').trim();
    if (!name) { toast('请输入服务项目名称。', 'error'); return; }
    const id = svcForm?.id || `svc-${uid()}`, docNum = svcForm?.docNumber || `SVC-${String(listServiceItems().length + 1).padStart(3, '0')}`;
    act(() => {
      ensureCapsuleInstalled('mod-invoicing');
      rpc('moduleDoc.upsert', { bookId: wb.book, doc: { id, bookId: wb.book, moduleId: 'mod-invoicing', docType: 'service_item', docNumber: docNum, docDate: today(), subtotalCents: priceEv.cents, taxCents: 0, totalCents: priceEv.cents, currency: bookMeta().currency || 'CAD', summary: name, payload: { name, unitPriceCents: priceEv.cents, defaultNote: note, pickCount: svcForm?.pickCount || 0 } } });
      persist();
    }, '服务项目已保存 ✓');
    svcForm = null; closeModal('obb-svc-editor'); render();
  },
  jmSvcEdit(id) {
    const s = listServiceItems().find((x) => x.id === id);
    if (s) { svcForm = { id: s.id, docNumber: s.docNumber, name: s.payload?.name || s.summary, price: centsToArg(s.totalCents), note: s.payload?.defaultNote || '', pickCount: s.payload?.pickCount || 0 }; renderServiceEditorModal(); }
  },
  jmSvcEditCancel() { svcForm = null; closeModal('obb-svc-editor'); },
  jmSvcDelete(id) { act(() => { rpc('moduleDoc.deleteDraft', { bookId: wb.book, docId: id }); persist(); }, '已移除该项目。'); render(); },
  jmSvcStartInvoice(id) { tab = 'invoices'; view = 'editor'; initInvoiceForm(null); jmInvoiceActions.jmInvPickService(id); },
  jmCliFilter(r) { clientRoleFilter = r; render(); },
  jmCliSetSort(s) { clientSort = s === 'recent' ? 'recent' : 'amount'; render(); },
  jmCliSearch(q) { clientSearch = q; render(); $('obb-invoicing')?.querySelector?.('.jm-cat-search')?.focus(); },
  jmCliEdit(id) { openContactDetailModal(id, { edit: true, onSaved: () => render() }); },
  jmCliSave() { window.OBB.app.jmCdSave(); },
  jmUpgradeLegacyBP() { Promise.resolve(syncJoshMoneyModules(false)).then(() => render()); },
};
