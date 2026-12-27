// 用途：JoshMoney 独立单文件离线打印/导出 HTML 模板（三语专业发票 A4、批量导出、甲乙双方签字合同报价单、T4/W-2/1099 年度税表）。

import { maskTaxId, openDocPreviewModal } from './jm-doc-export.mjs';
import {
  INV_I18N, INVOICE_LOCALE_OPTS, INVOICE_DEFAULT_NOTES, normalizeInvoiceLocale, getInvoiceLocaleOpts, renderInvoiceLocaleSeg,
  PAYSLIP_FREQ_I18N, PAYSLIP_I18N,
  normalizePayslipTemplate, resolveSlipYtd, renderCaPaystubSheet,
} from './jm-print-i18n.mjs';
import { renderCaStatementSheet, CA_STATEMENT_CSS } from './jm-print-ca-statement.mjs';

export { normalizePayslipTemplate, INVOICE_LOCALE_OPTS, INVOICE_DEFAULT_NOTES, normalizeInvoiceLocale, getInvoiceLocaleOpts, renderInvoiceLocaleSeg };
export const A4_PAGE_WIDTH = 794;
export const A4_PAGE_HEIGHT = 1123;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[c]);

const PRINT_BASE_CSS = `
  @page { size: A4 portrait; margin: 0; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: #eef2f6; color: #0f172a; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif; line-height: 1.48; -webkit-font-smoothing: antialiased; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  body { padding: 20px 16px 32px; }
  .print-bar { width: 794px; max-width: 100%; margin: 0 auto 12px; display: flex; gap: 8px; justify-content: flex-end; }
  .print-btn { border: 1px solid #0f172a; background: #0f172a; color: #ffffff; border-radius: 8px; padding: 8px 16px; font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; }
  .sheet { width: 794px; min-height: 1123px; margin: 0 auto 24px; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 2px; padding: 48px 52px 40px; box-shadow: 0 4px 20px rgba(15, 23, 42, 0.08); position: relative; display: flex; flex-direction: column; }
  .sheet:last-child { margin-bottom: 0; }
  .draft-stamp { display: inline-block; padding: 2px 10px; border-radius: 999px; border: 1.5px solid #d97706; background: #fef3c7; color: #92400e; font-size: 11px; font-weight: 800; letter-spacing: 0.08em; margin-left: 8px; vertical-align: middle; }
  .paid-stamp { display: inline-block; padding: 2px 10px; border-radius: 999px; border: 1.5px solid #059669; background: #ecfdf5; color: #047857; font-size: 11px; font-weight: 800; letter-spacing: 0.06em; margin-left: 8px; vertical-align: middle; }
  .head { display: flex; justify-content: space-between; align-items: flex-start; gap: 28px; border-bottom: 2px solid #0f172a; padding-bottom: 18px; margin-bottom: 22px; }
  .head-biz { flex: 1; min-width: 0; }
  .head-biz h1 { margin: 0 0 6px; font-size: 22px; font-weight: 800; letter-spacing: -0.02em; color: #0f172a; overflow-wrap: anywhere; }
  .head-meta { width: 256px; flex-shrink: 0; text-align: right; }
  .inv-title-row { font-size: 22px; font-weight: 800; letter-spacing: -0.01em; color: #0f172a; line-height: 1.2; margin-bottom: 8px; }
  .meta-table { width: 100%; border-collapse: collapse; margin: 0; font-size: 12.5px; }
  .meta-table td { padding: 2.5px 0; border: 0; color: #475569; vertical-align: baseline; }
  .meta-table td.meta-k { text-align: left; padding-right: 10px; color: #64748b; white-space: nowrap; }
  .meta-table td.meta-v { text-align: right; font-weight: 600; color: #0f172a; font-variant-numeric: tabular-nums; white-space: nowrap; }
  h1 { margin: 0; font-size: 24px; letter-spacing: -0.02em; }
  .muted { color: #475569; font-size: 12.5px; line-height: 1.5; overflow-wrap: anywhere; }
  .grid2 { display: grid; grid-template-columns: 1.35fr 1fr; gap: 18px; margin-bottom: 24px; }
  .box { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 14px 16px; font-size: 13px; min-width: 0; }
  .box-balance { display: flex; flex-direction: column; justify-content: center; align-items: flex-end; text-align: right; }
  .box-title { font-size: 10.5px; font-weight: 700; text-transform: uppercase; color: #64748b; margin-bottom: 6px; letter-spacing: 0.06em; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; margin-bottom: 22px; }
  table.inv-items { table-layout: fixed; width: 100%; border-collapse: collapse; margin-bottom: 24px; }
  thead { display: table-header-group; }
  tr { break-inside: avoid; page-break-inside: avoid; }
  th { text-align: left; font-size: 11.5px; font-weight: 700; color: #475569; border-top: 1px solid #cbd5e1; border-bottom: 1.5px solid #0f172a; background: #f8fafc; padding: 9px 8px; }
  td { padding: 11px 8px; border-bottom: 1px solid #e2e8f0; vertical-align: top; }
  table.inv-items td.desc-cell { overflow-wrap: break-word; word-break: break-word; }
  .num { font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }
  .inv-bottom { display: grid; grid-template-columns: 1fr 316px; gap: 24px; align-items: start; margin-top: 4px; }
  .inv-side-notes { min-width: 0; display: flex; flex-direction: column; gap: 12px; }
  .etransfer-box { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 11px 14px; font-size: 12.5px; }
  .totals { margin-left: auto; width: 100%; max-width: 316px; font-size: 13.5px; }
  .inv-bottom .totals { margin-left: 0; max-width: none; }
  .tot-row { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; padding: 6px 0; border-bottom: 1px solid #f1f5f9; }
  .tot-row > span:first-child { white-space: nowrap; }
  .tot-row.tax-line { color: #0056cc; }
  .tot-row.strong { font-weight: 700; font-size: 15px; border-top: 2px solid #0f172a; border-bottom: 0; padding-top: 10px; margin-top: 4px; color: #0f172a; }
  .tot-row.due { color: #b91c1c; font-weight: 800; font-size: 15.5px; background: #fef2f2; border: 1px solid #fecaca; border-radius: 6px; padding: 8px 10px; margin-top: 8px; }
  .tot-row.due.is-settled { color: #047857; background: #ecfdf5; border-color: #a7f3d0; }
  .tot-row.paid-ok { color: #047857; font-weight: 700; }
  .notes { font-size: 12.5px; line-height: 1.55; color: #334155; white-space: pre-wrap; overflow-wrap: anywhere; }
  .notes-standalone { margin-top: 18px; border-top: 1px solid #e2e8f0; padding-top: 14px; }
  .sigs { display: grid; grid-template-columns: 1fr 1fr; gap: 28px; margin-top: 34px; padding-top: 20px; border-top: 1px dashed #cbd5e1; }
  .sig-line { border-bottom: 1px solid #0f172a; height: 42px; margin-bottom: 6px; }
  .pay-notice { background: #fef3c7; border: 1px solid #fde68a; color: #92400e; padding: 10px 14px; border-radius: 8px; font-size: 12.5px; margin-bottom: 18px; }
  /* QuickBooks-style standard pay statement (.qb-*) */
  .qb-fold-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 24px; padding-bottom: 18px; }
  .qb-fold-left { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 22px; font-size: 12.5px; color: #1e293b; }
  .qb-fold-biz { font-size: 13.5px; font-weight: 700; color: #0f172a; }
  .qb-fold-emp { font-size: 13px; font-weight: 600; color: #0f172a; }
  .qb-fold-right { width: 250px; flex-shrink: 0; text-align: right; padding-top: 18px; font-size: 12.5px; color: #334155; font-variant-numeric: tabular-nums; }
  .qb-fold-title { font-size: 15px; font-weight: 800; color: #0f172a; letter-spacing: 0.01em; margin-bottom: 3px; }
  .qb-fold-net { font-size: 14px; font-weight: 800; color: #0f172a; margin-top: 3px; }
  .qb-divider { height: 4px; background: #0f296b; width: 100%; margin: 4px 0 18px; }
  .qb-mid { display: grid; grid-template-columns: 1fr 1fr; gap: 28px; padding-bottom: 16px; border-bottom: 1px dashed #cbd5e1; margin-bottom: 18px; font-size: 12px; color: #1e293b; }
  .qb-mid-col { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
  .qb-lbl { font-size: 10.5px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.05em; color: #0f172a; margin-bottom: 2px; }
  .qb-kv { display: flex; justify-content: space-between; gap: 10px; font-variant-numeric: tabular-nums; padding: 1.5px 0; }
  .qb-kv-k { color: #475569; }
  .qb-kv-v { font-weight: 600; color: #0f172a; text-align: right; }
  .qb-ben-table { width: 100%; border-collapse: collapse; margin: 2px 0 0; font-size: 12px; font-variant-numeric: tabular-nums; }
  .qb-ben-table th { background: transparent; border: 0; border-bottom: 1px solid #cbd5e1; padding: 2px 0 3px; font-size: 10.5px; font-weight: 800; color: #0f172a; }
  .qb-ben-table td { border: 0; padding: 2px 0; color: #334155; }
  .qb-net-bar { display: flex; justify-content: space-between; align-items: baseline; padding: 8px 0; border-top: 1px solid #cbd5e1; border-bottom: 1px solid #cbd5e1; margin-top: 6px; font-variant-numeric: tabular-nums; }
  .qb-net-bar-v { font-size: 17px; font-weight: 800; color: #047857; }
  .qb-grid2 { display: grid; grid-template-columns: 1.15fr 0.85fr; gap: 24px; margin-bottom: 18px; align-items: start; }
  table.qb-table { width: 100%; border-collapse: collapse; margin: 0; font-size: 12px; font-variant-numeric: tabular-nums; }
  table.qb-table th { background: transparent; border-top: 0; border-bottom: 1.5px solid #0f172a; padding: 4px 4px; font-size: 10.5px; font-weight: 800; text-transform: uppercase; color: #0f172a; white-space: nowrap; }
  table.qb-table th:first-child, table.qb-table td:first-child { padding-left: 0; }
  table.qb-table th:last-child, table.qb-table td:last-child { padding-right: 0; }
  table.qb-table td { padding: 4.5px 4px; border-bottom: 1px solid #f1f5f9; color: #1e293b; vertical-align: baseline; }
  table.qb-table tr.qb-sum-row td { border-top: 1px solid #94a3b8; border-bottom: 0; font-weight: 700; color: #0f172a; padding-top: 5px; }
  .qb-summary-box { border: 1.25px solid #0f172a; padding: 8px 10px; font-size: 12px; font-variant-numeric: tabular-nums; margin-bottom: 12px; }
  .qb-summary-head { display: grid; grid-template-columns: 1.2fr 0.9fr 0.9fr; font-size: 10.5px; font-weight: 800; text-transform: uppercase; color: #0f172a; border-bottom: 1px solid #0f172a; padding-bottom: 4px; margin-bottom: 4px; }
  .qb-summary-row { display: grid; grid-template-columns: 1.2fr 0.9fr 0.9fr; padding: 2px 0; color: #1e293b; }
  .qb-summary-row.is-net { border-top: 1px solid #0f172a; margin-top: 4px; padding-top: 5px; font-weight: 800; color: #047857; font-size: 12.5px; }
  .qb-retention { margin-top: auto; padding-top: 18px; font-size: 10px; line-height: 1.45; color: #475569; text-align: left; }
  .qb-retention + .foot { margin-top: 10px; padding-top: 10px; }
  .qb-er-memo { font-size: 11px; color: #475569; }
  .qb-er-memo table.qb-table { font-size: 11px; }
  .qb-er-memo table.qb-table th { border-bottom-color: #94a3b8; font-size: 10px; }
  .qb-er-memo table.qb-table td { padding: 3px 4px; color: #475569; }
  /* CA stub (.ca-*) */
  .ca-sheet { padding: 36px 46px 32px; font-size: 11.5px; color: #0f172a; }
  .ca-fold-area { position: relative; min-height: 185px; padding: 4px 0 16px; display: flex; flex-direction: column; justify-content: space-between; }
  .ca-fold-badge { position: absolute; top: 0; right: 0; }
  .ca-fold-biz { padding-left: 12px; font-size: 12px; line-height: 1.4; color: #1e293b; white-space: pre-line; }
  .ca-fold-emp { padding-left: 44px; margin-bottom: 12px; font-size: 12px; line-height: 1.4; color: #0f172a; white-space: pre-line; }
  .ca-rule { height: 1px; background: #0f172a; width: 100%; margin-bottom: 8px; }
  .ca-meta-row { display: grid; grid-template-columns: 1.15fr 1.15fr 1.4fr 1.1fr; gap: 10px; font-size: 11px; margin-bottom: 14px; align-items: baseline; font-variant-numeric: tabular-nums; }
  .ca-meta-title { font-weight: 700; color: #0f172a; }
  .ca-emp-head { display: grid; grid-template-columns: 1.35fr 1fr; gap: 16px; font-size: 11px; font-weight: 700; border-bottom: 1px solid #0f172a; padding-bottom: 3px; margin-bottom: 4px; }
  .ca-emp-val { display: grid; grid-template-columns: 1.35fr 1fr; gap: 16px; font-size: 11px; color: #1e293b; margin-bottom: 14px; }
  table.ca-stub-table { width: 560px; max-width: 100%; border-collapse: collapse; margin: 0; font-size: 11px; font-variant-numeric: tabular-nums; }
  table.ca-stub-table th { background: transparent; border: 0; border-bottom: 1px solid #0f172a; padding: 3px 4px 3px 0; font-size: 11px; font-weight: 700; color: #0f172a; text-align: left; white-space: nowrap; }
  table.ca-stub-table th.num { text-align: right; padding-right: 0; padding-left: 6px; }
  table.ca-stub-table td { border: 0; padding: 2px 4px 2px 0; color: #1e293b; vertical-align: baseline; }
  table.ca-stub-table td.num { text-align: right; padding-right: 0; padding-left: 6px; }
  table.ca-stub-table td.ca-line-top { border-top: 1px solid #0f172a; padding-top: 3px; }
  table.ca-stub-table tr.ca-gap-row td { height: 12px; padding: 0; }
  table.ca-stub-table tr.ca-net-row td { font-size: 11.5px; font-weight: 700; color: #0f172a; padding-top: 4px; }
  .ca-foot { margin-top: auto; padding-top: 24px; font-size: 10.5px; color: #334155; text-align: left; }
  .foot { margin-top: auto; padding-top: 24px; border-top: 1px solid #f1f5f9; font-size: 11px; color: #94a3b8; text-align: center; }
  body.is-embed { width: 794px; padding: 0; margin: 0; background: #ffffff; overflow: hidden; }
  body.is-embed .print-bar { display: none !important; }
  body.is-embed .sheet { margin: 0 auto; border: 0; border-radius: 0; box-shadow: none; }
  body.is-embed.is-batch { background: #e2e8f0; }
  body.is-embed.is-batch .sheet { margin: 0 auto 20px; box-shadow: 0 2px 10px rgba(15, 23, 42, 0.08); }
  body.is-embed.is-batch .sheet:last-child { margin-bottom: 0; }
  @media print {
    html, body { width: auto; background: #ffffff !important; padding: 0 !important; margin: 0 !important; overflow: visible !important; }
    .print-bar { display: none !important; }
    .sheet { width: 210mm; min-height: 297mm; padding: 14mm 15mm 12mm; margin: 0 !important; border: 0 !important; border-radius: 0 !important; box-shadow: none !important; break-after: page; page-break-after: always; }
    .sheet:last-child { break-after: auto; page-break-after: auto; }
  }
${CA_STATEMENT_CSS}
`;

/** Wraps standalone A4 print HTML into pure fixed-width embedded preview HTML (no outer grey padding or print bar). */
export function toEmbedA4Html(html) {
  const src = String(html ?? '');
  if (!src) return '';
  let out = src;
  if (/<body\b[^>]*class="/i.test(out)) {
    out = out.replace(/<body([^>]*?)class="([^"]*)"/i, (m, pre, cls) => (
      /\bis-embed\b/.test(cls) ? m : `<body${pre}class="${cls} is-embed"`
    ));
  } else {
    out = out.replace(/<body\b/i, '<body class="is-embed"');
  }
  return out;
}

export function openStandalonePrintWindow(html, opts = {}) {
  if (typeof document !== 'undefined') {
    openDocPreviewModal({
      title: opts.title || '单据打印与导出预览',
      html,
      filename: opts.filename || 'openbizbooks-document.html',
      isDraft: Boolean(opts.isDraft),
      pageFormat: opts.pageFormat || 'a4',
    });
  }
  return html;
}

function renderInvoiceSheetInner({ doc, book = {}, formatCents, locale, showPrintBar = true }) {
  const fmt = typeof formatCents === 'function' ? formatCents : (c) => `$${(Number(c || 0) / 100).toFixed(2)}`;
  const p = doc?.payload || {};
  const loc = INV_I18N[locale] ? locale : (INV_I18N[p.documentLocale] ? p.documentLocale : 'bi');
  const t = INV_I18N[loc];
  const comp = p.companySnapshot || {};
  const bizName = comp.name || book.legalName || book.name || 'OpenBizBooks';
  const bizTax = comp.taxNumber || book.taxRegistrationNumber || '';
  const bizAddr = comp.address || book.profile?.address || '';
  const bizContact = [comp.phone || book.profile?.phone, comp.email || book.profile?.email].filter(Boolean).join(' · ');
  const lines = Array.isArray(p.lines) ? p.lines : [];
  const openCents = Math.max(0, Number(doc.totalCents || 0) - Number(doc.paidCents || 0));
  const isDraft = doc.status === 'draft';
  const isPaid = !isDraft && openCents === 0 && Number(doc.paidCents || 0) > 0;
  const currencyCode = doc.currency || book.currency || 'CAD';

  const rowsHtml = lines.map((l) => {
    const ratePct = l.taxRate !== undefined ? `${(Number(l.taxRate) * 100).toFixed(2).replace(/\.?0+$/, '')}%`
      : l.taxRateBps !== undefined ? `${(Number(l.taxRateBps) / 100).toFixed(2).replace(/\.?0+$/, '')}%` : '-';
    const subCents = l.netCents ?? l.amountCents ?? 0;
    return `<tr>
      <td class="desc-cell"><strong>${esc(l.description || '')}</strong>${l.lineNote ? `<div class="muted" style="margin-top:3px;">${esc(l.lineNote)}</div>` : ''}</td>
      <td class="num">${esc(l.quantity ?? 1)}</td>
      <td class="num">${esc(fmt(l.unitPriceCents ?? 0))}</td>
      <td class="num">${esc(ratePct)}</td>
      <td class="num"><strong>${esc(fmt(subCents))}</strong></td>
    </tr>`;
  }).join('');

  const notesText = p.notes || p.memo || '';
  const statusBadge = isDraft
    ? '<span class="draft-stamp">DRAFT</span>'
    : isPaid
      ? `<span class="paid-stamp">${esc(t.statusPaid)}</span>`
      : '';

  return `<div class="sheet">
    <div class="head">
      <div class="head-biz">
        <h1>${esc(bizName)}</h1>
        ${bizAddr ? `<div class="muted">${esc(bizAddr)}</div>` : ''}
        ${bizContact ? `<div class="muted">${esc(bizContact)}</div>` : ''}
        ${bizTax ? `<div class="muted">${esc(t.taxIdLabel)}: ${esc(bizTax)}</div>` : ''}
      </div>
      <div class="head-meta">
        <div class="inv-title-row">${esc(t.invoice)}${statusBadge}</div>
        <table class="meta-table">
          <tbody>
            <tr><td class="meta-k">${esc(t.invNo)}</td><td class="meta-v">${esc(doc.docNumber)}</td></tr>
            <tr><td class="meta-k">${esc(t.date)}</td><td class="meta-v">${esc(doc.docDate || '')}</td></tr>
            ${doc.dueDate ? `<tr><td class="meta-k">${esc(t.due)}</td><td class="meta-v">${esc(doc.dueDate)}</td></tr>` : ''}
          </tbody>
        </table>
      </div>
    </div>
    <div class="grid2">
      <div class="box">
        <div class="box-title">${esc(t.billTo)}</div>
        <div style="font-weight:700;font-size:15px;color:#0f172a;margin-bottom:3px;">${esc(p.customerName || doc.summary || '')}</div>
        ${p.customerAddress ? `<div class="muted">${esc(p.customerAddress)}</div>` : ''}
        ${p.customerEmail || p.customerPhone ? `<div class="muted">${esc([p.customerPhone, p.customerEmail].filter(Boolean).join(' · '))}</div>` : ''}
      </div>
      <div class="box box-balance">
        <div class="box-title">${isPaid ? esc(t.statusPaid) : esc(t.balance)}</div>
        <div class="num" style="font-size:26px;font-weight:800;line-height:1.15;color:${openCents > 0 ? '#b91c1c' : '#047857'};">${esc(fmt(openCents))}</div>
        <div class="muted" style="margin-top:3px;">${esc(currencyCode)}</div>
      </div>
    </div>
    <table class="inv-items">
      <colgroup>
        <col style="width:45%;">
        <col style="width:9%;">
        <col style="width:16%;">
        <col style="width:11%;">
        <col style="width:19%;">
      </colgroup>
      <thead><tr><th>${esc(t.desc)}</th><th class="num">${esc(t.qty)}</th><th class="num">${esc(t.price)}</th><th class="num">${esc(t.tax)}</th><th class="num">${esc(t.amount)}</th></tr></thead>
      <tbody>${rowsHtml}</tbody>
    </table>
    <div class="inv-bottom">
      <div class="inv-side-notes">
        ${p.etransferEmail ? `<div class="etransfer-box"><div class="box-title">${esc(t.etransfer)}</div><div style="font-weight:600;color:#0f172a;overflow-wrap:anywhere;">${esc(p.etransferEmail)}</div></div>` : ''}
        ${notesText ? `<div class="notes"><div class="box-title">${esc(t.notes)}</div>${esc(notesText)}</div>` : ''}
      </div>
      <div class="totals">
        <div class="tot-row"><span>${esc(t.subtotal)}</span><span class="num">${esc(fmt(doc.subtotalCents))}</span></div>
        <div class="tot-row tax-line"><span>${esc(t.taxTotal)}</span><span class="num">${esc(fmt(doc.taxCents))}</span></div>
        <div class="tot-row strong"><span>${esc(t.total)} (${esc(currencyCode)})</span><span class="num">${esc(fmt(doc.totalCents))}</span></div>
        ${doc.paidCents > 0 ? `<div class="tot-row paid-ok"><span>${esc(t.paid)}</span><span class="num">-${esc(fmt(doc.paidCents))}</span></div>` : ''}
        <div class="tot-row due${openCents === 0 ? ' is-settled' : ''}"><span>${esc(t.balance)}</span><span class="num">${esc(fmt(openCents))}</span></div>
      </div>
    </div>
    <div class="foot">${esc(bizName)} · OpenBizBooks</div>
  </div>`;
}

/** Multilingual A4 Invoice HTML matching fixed 794×1123 print sheet geometry. */
export function renderInvoicePrintHtml({ doc, book = {}, formatCents, locale, embedPreview = false }) {
  const p = doc?.payload || {};
  const loc = INV_I18N[locale] ? locale : (INV_I18N[p.documentLocale] ? p.documentLocale : 'bi');
  const htmlLang = loc === 'en' ? 'en' : loc === 'fr' ? 'fr' : 'zh-CN';
  const t = INV_I18N[loc];
  const bizName = p.companySnapshot?.name || book.legalName || book.name || 'OpenBizBooks';
  const bodyCls = embedPreview ? 'is-embed' : '';
  const printBar = embedPreview ? '' : `<div class="print-bar"><button class="print-btn" onclick="window.print()">${esc(t.print)}</button></div>`;
  return `<!DOCTYPE html><html lang="${esc(htmlLang)}" data-page-format="A4" data-invoice-locale="${esc(loc)}"><head><meta charset="UTF-8"><meta name="viewport" content="width=${A4_PAGE_WIDTH}"><meta name="invoice-page-format" content="A4"><title>${esc(doc.docNumber)} · ${esc(bizName)}</title><style>${PRINT_BASE_CSS}</style></head><body data-page-format="A4" class="${bodyCls}">${printBar}${renderInvoiceSheetInner({ doc, book, formatCents, locale: loc, showPrintBar: false })}</body></html>`;
}

/** Batch read-only Invoice Export HTML (marks drafts as DRAFT, never mutates or locks). */
export function renderInvoiceBatchPrintHtml({ docs = [], book = {}, formatCents, periodLabel = '', locale, embedPreview = false }) {
  const bizName = book.legalName || book.name || 'OpenBizBooks';
  const loc = INV_I18N[locale] ? locale : '';
  const t = INV_I18N[loc || 'bi'];
  const htmlLang = loc === 'en' ? 'en' : loc === 'fr' ? 'fr' : 'zh-CN';
  const sheets = docs
    .filter((d) => d && d.status !== 'void')
    .map((doc) => renderInvoiceSheetInner({ doc, book, formatCents, locale: loc || undefined, showPrintBar: false }))
    .join('');
  const bodyCls = embedPreview ? 'is-batch is-embed' : 'is-batch';
  const printBar = embedPreview ? '' : `<div class="print-bar"><button class="print-btn" onclick="window.print()">${esc(t.print)}</button></div>`;
  return `<!DOCTYPE html><html lang="${esc(htmlLang)}" data-page-format="A4" data-invoice-locale="${esc(loc || 'auto')}"><head><meta charset="UTF-8"><meta name="viewport" content="width=${A4_PAGE_WIDTH}"><meta name="invoice-page-format" content="A4"><title>${esc(bizName)} · ${esc(t.batchTitle)}${periodLabel ? ` (${esc(periodLabel)})` : ''}</title><style>${PRINT_BASE_CSS}</style></head><body data-page-format="A4" class="${bodyCls}">${printBar}${sheets || `<div class="sheet"><p class="muted">${esc(t.emptyBatch)}</p></div>`}</body></html>`;
}

/** Bilingual A4 Contract / Quote HTML with Party A & Party B signature blocks. */
export function renderContractPrintHtml({ doc, book = {}, formatCents, embedPreview = false }) {
  const fmt = typeof formatCents === 'function' ? formatCents : (c) => `$${(Number(c || 0) / 100).toFixed(2)}`;
  const p = doc?.payload || {};
  const en = p.documentLocale === 'en';
  const bizName = book.legalName || book.name || 'OpenBizBooks';
  const lines = Array.isArray(p.lines) ? p.lines : [];
  const depBps = Number(p.depositBps || 0);
  const depCents = Math.round((Number(doc.totalCents || 0) * depBps) / 10000);
  const holdBps = Number(p.holdbackBps || 0);
  const bodyCls = embedPreview ? 'is-embed' : '';
  const printBar = embedPreview ? '' : `<div class="print-bar"><button class="print-btn" onclick="window.print()">${en ? 'Print / Save Signed PDF' : '打印合同 / 存为 PDF'}</button></div>`;

  return `<!DOCTYPE html><html lang="${en ? 'en' : 'zh-CN'}" data-page-format="A4"><head><meta charset="UTF-8"><meta name="viewport" content="width=${A4_PAGE_WIDTH}"><title>${esc(doc.docNumber)} · ${esc(p.title || 'Contract')}</title><style>${PRINT_BASE_CSS}</style></head><body data-page-format="A4" class="${bodyCls}">
  ${printBar}
  <div class="sheet">
    <div class="head">
      <div class="head-biz">
        <h1>${esc(p.title || (en ? 'Service Contract & Estimate' : '服务/工程合同与报价单'))}</h1>
        <div class="muted">${esc(bizName)}${book.taxRegistrationNumber ? ` · Tax ID: ${esc(book.taxRegistrationNumber)}` : ''}</div>
      </div>
      <div class="head-meta">
        <div style="font-size:18px;font-weight:800;">${esc(doc.docNumber)}</div>
        <div class="muted">${en ? 'Date' : '日期'}: ${esc(doc.docDate || '')}</div>
        ${doc.dueDate ? `<div class="muted">${en ? 'Valid / Target Completion' : '有效期 / 预计完工'}: ${esc(doc.dueDate)}</div>` : ''}
      </div>
    </div>
    <div class="grid2">
      <div class="box"><div class="box-title">${en ? 'Party A · Contractor / Provider' : '承接方（乙方）'}</div><strong>${esc(bizName)}</strong></div>
      <div class="box"><div class="box-title">${en ? 'Party B · Client' : '委托客户（甲方）'}</div><strong>${esc(p.customerName || '')}</strong>${p.customerAddress ? `<div class="muted">${esc(p.customerAddress)}</div>` : ''}${p.customerPhone || p.customerEmail ? `<div class="muted">${esc([p.customerPhone, p.customerEmail].filter(Boolean).join(' · '))}</div>` : ''}</div>
    </div>
    ${p.scopeOfWork ? `<div class="box" style="margin-bottom:18px;"><div class="box-title">${en ? 'Scope of Work' : '工程 / 服务工作范围'}</div><div style="white-space:pre-wrap;">${esc(p.scopeOfWork)}</div></div>` : ''}
    <table>
      <thead><tr><th>${en ? 'Item / Deliverable' : '项目明细'}</th><th class="num">${en ? 'Qty' : '数量'}</th><th class="num">${en ? 'Unit Price' : '单价'}</th><th class="num">${en ? 'Amount' : '小计'}</th></tr></thead>
      <tbody>${lines.map((l) => `<tr><td><strong>${esc(l.description || '')}</strong>${l.lineNote ? `<div class="muted">${esc(l.lineNote)}</div>` : ''}</td><td class="num">${esc(l.quantity ?? 1)}</td><td class="num">${esc(fmt(l.unitPriceCents ?? 0))}</td><td class="num">${esc(fmt(l.netCents ?? l.amountCents ?? 0))}</td></tr>`).join('')}</tbody>
    </table>
    <div class="totals">
      <div class="tot-row"><span>${en ? 'Subtotal' : '税前小计'}</span><span class="num">${esc(fmt(doc.subtotalCents))}</span></div>
      <div class="tot-row"><span>${en ? 'Sales Tax' : '销售税'}</span><span class="num">${esc(fmt(doc.taxCents))}</span></div>
      <div class="tot-row strong"><span>${en ? 'Contract Total' : '合同含税总额'} (${esc(doc.currency || 'CAD')})</span><span class="num">${esc(fmt(doc.totalCents))}</span></div>
      ${depBps > 0 ? `<div class="tot-row"><span>${en ? 'Deposit Upon Signing' : '签约应付定金'} (${(depBps / 100).toFixed(0)}%)</span><span class="num">${esc(fmt(depCents))}</span></div>` : ''}
      ${holdBps > 0 ? `<div class="tot-row"><span>${en ? 'Holdback Ratio' : '质保尾款比例'}</span><span class="num">${(holdBps / 100).toFixed(0)}%</span></div>` : ''}
    </div>
    ${p.terms ? `<div class="notes notes-standalone"><strong>${en ? 'Terms & Conditions' : '合同付款与保修条款'}:</strong>\n${esc(p.terms)}</div>` : ''}
    <div class="sigs">
      <div><div class="sig-line"></div><div class="muted"><strong>${en ? 'Client Signature (Party B)' : '客户签字确认（甲方）'}</strong> · ${en ? 'Date' : '日期'}: ____________</div></div>
      <div><div class="sig-line"></div><div class="muted"><strong>${en ? 'Authorized Signature (Party A)' : '承接方代表签字（乙方）'}</strong> · ${en ? 'Date' : '日期'}: ____________</div></div>
    </div>
  </div></body></html>`;
}

/** Printable Annual T4 (CA) / W-2 (US) + T5018 / 1099-NEC Subcontractor Summary HTML (strictly masked SIN/Tax ID). */
export function renderYearEndTaxHtml({ summary, formatCents, employeeId = null, embedPreview = false }) {
  const fmt = typeof formatCents === 'function' ? formatCents : (c) => `$${(Number(c || 0) / 100).toFixed(2)}`;
  const s = summary || {};
  const allEmps = Array.isArray(s.employees) ? s.employees : [];
  const emps = employeeId
    ? allEmps.filter((e) => e.employeeId === employeeId || e.employeeDocNumber === employeeId)
    : allEmps;
  const subs = employeeId ? [] : (Array.isArray(s.contractors) ? s.contractors : []);
  const bodyCls = embedPreview ? 'is-embed' : '';
  const printBar = embedPreview ? '' : '<div class="print-bar"><button class="print-btn" onclick="window.print()">打印 / 存为 PDF 交会计师</button></div>';

  const empBlocks = emps.map((e) => `
    <div class="box" style="margin-bottom:14px;background:#fff;">
      <div style="display:flex;justify-content:space-between;margin-bottom:8px;">
        <strong>${esc(e.employeeName)} (${esc(e.employeeDocNumber || '')})</strong>
        <span class="muted">${esc(e.region || '')} ${e.sinMasked ? `· ID ${esc(maskTaxId(e.sinMasked))}` : ''} · ${esc(e.slipCount)} 期工资单</span>
      </div>
      <table style="margin-bottom:0;">
        <thead><tr><th>${esc(s.formType || 'T4')} Box</th><th>说明</th><th class="num">全年金额</th></tr></thead>
        <tbody>${(e.boxes || []).map((b) => `<tr><td><strong>Box ${esc(b.box)}</strong></td><td>${esc(b.label)}</td><td class="num">${esc(fmt(b.cents))}</td></tr>`).join('')}</tbody>
      </table>
    </div>`).join('');

  return `<!DOCTYPE html><html lang="zh-CN" data-page-format="A4"><head><meta charset="UTF-8"><meta name="viewport" content="width=${A4_PAGE_WIDTH}"><title>${esc(s.year)} ${esc(s.formType)} 年度汇总 · ${esc(s.businessName)}</title><style>${PRINT_BASE_CSS}</style></head><body data-page-format="A4" class="${bodyCls}">
  ${printBar}
  <div class="sheet">
    <div class="head">
      <div class="head-biz"><h1>${esc(s.businessName || '')} · ${esc(s.year)} 年度 ${esc(s.formType || 'T4')}${employeeId ? ' 个人税表' : ` 与 ${esc(s.contractorForm || 'T5018')} 汇总表`}</h1>
      <div class="muted">由 OpenBizBooks 薪资系统按全年已发工资单精确汇总（仅供报税核对与交给会计师填报官方税表）</div></div>
    </div>
    <h3 style="margin:0 0 10px;">一、员工年度薪资税表 (${esc(s.formType || 'T4')}) · 共 ${emps.length} 人</h3>
    ${empBlocks || '<div class="muted" style="margin-bottom:18px;">本年度暂无已发放员工工资记录。</div>'}
    ${!employeeId ? `
    <h3 style="margin:20px 0 10px;">二、分包商与合同工年度付款 (${esc(s.contractorForm || 'T5018 / 1099-NEC')}) · 共 ${subs.length} 家</h3>
    ${subs.length ? `<table><thead><tr><th>分包商 / 合同工</th><th>税号</th><th class="num">全年付款额</th><th class="num">申报门槛提示</th></tr></thead>
      <tbody>${subs.map((c) => `<tr><td><strong>${esc(c.name)}</strong>${c.address ? `<div class="muted">${esc(c.address)}</div>` : ''}</td><td>${esc(maskTaxId(c.taxId) || '待补税号')}</td><td class="num">${esc(fmt(c.paidCents))}</td><td class="num">${c.requiresFiling ? '需申报' : '未达门槛'}</td></tr>`).join('')}</tbody></table>`
      : '<div class="muted">本年度暂无外包分包支出记录。</div>'}` : ''}
  </div></body></html>`;
}

/** Renders a pure A4 printable HTML pay statement ('ca_stub' Canadian Employee Paystub or 'standard' 4-quadrant, zh / en / bi). */
export function renderPayslipHtml({ payRun, book = {}, formatCents, locale, template, ytdByEmployee = null, employeesById = null, embedPreview = false }) {
  const fmt = typeof formatCents === 'function'
    ? formatCents
    : (c) => `$${(Number(c || 0) / 100).toFixed(2)}`;
  const p = payRun?.payload || payRun || {};
  const loc = PAYSLIP_I18N[locale] ? locale : (PAYSLIP_I18N[p.documentLocale] ? p.documentLocale : 'bi');
  const country = p.country || book?.country || 'CA';
  const tpl = normalizePayslipTemplate(template || p.documentTemplate, country);
  const t = PAYSLIP_I18N[loc];
  const freqMap = PAYSLIP_FREQ_I18N[loc] || PAYSLIP_FREQ_I18N.bi;
  const slips = Array.isArray(p.payslips) ? p.payslips : [];
  const docNumber = payRun?.docNumber || p.docNumber || 'PAY-DRAFT';
  const payDate = p.payDate || payRun?.docDate || '';
  const periodStart = p.periodStart || '';
  const periodEnd = p.periodEnd || '';
  const periodText = [periodStart, periodEnd].filter(Boolean).join(' - ');
  const comp = p.companySnapshot || {};
  const bizName = comp.name || book?.legalName || book?.name || 'OpenBizBooks';
  const bizAddr = comp.address || book?.profile?.address || '';
  const bizContact = [comp.phone || book?.profile?.phone, comp.email || book?.profile?.email].filter(Boolean).join(' · ');
  const bizTax = comp.taxNumber || book?.taxRegistrationNumber || '';
  const currency = payRun?.currency || book?.currency || (country === 'US' ? 'USD' : 'CAD');
  const isDraft = payRun?.status === 'draft';
  const statusBadge = isDraft ? '<span class="draft-stamp">DRAFT</span>' : '';

  const negAmt = (c) => (Number(c || 0) > 0 ? `-${fmt(c)}` : fmt(0));
  const payMethod = String(p.paymentMethod || '').trim();
  const renderQbRows = (rows) => rows
    .filter(([, cur, ytd]) => cur !== undefined && cur !== null && (Number(cur || 0) !== 0 || Number(ytd || 0) !== 0 || cur === 0))
    .map(([label, cur, ytd]) => `<tr><td>${esc(label)}</td><td class="num">${esc(fmt(cur))}</td><td class="num">${esc(fmt(ytd))}</td></tr>`)
    .join('');

  const sheets = slips.map((s) => {
    const isUs = (s.country || country) === 'US';
    const empDoc = employeesById?.[s.employeeId] || null;
    const ep = empDoc?.payload || {};
    const ytd = resolveSlipYtd(s, ytdByEmployee);
    if (tpl === 'ca_statement') {
      return renderCaStatementSheet({ s, p, locale: loc, docNumber, payDate, empDoc, esc });
    }
    if (tpl === 'ca_stub') {
      return renderCaPaystubSheet({ s, p, t, docNumber, payDate, periodText, statusBadge, bizName, bizAddr, bizContact, bizTax, empDoc, ytd, esc });
    }
    const region = [s.country || country, s.province || s.state || ep.province || ep.state].filter(Boolean).join('-');
    const freqLabel = s.frequency ? (freqMap[s.frequency] || s.frequency) : '';
    const empAddr = s.employeeAddress || ep.address || '';
    const sinMasked = s.sinMasked || ep.sinMasked || (ep.sin ? maskTaxId(ep.sin) : '');
    const ot = s.oneTimeCents || {};
    const vacC = Number(ot.vacation ?? s.vacationPayCents ?? 0);
    const bonusC = Number(ot.bonus ?? s.bonusPayCents ?? 0);
    const otC = Number(ot.overtime ?? s.overtimePayCents ?? 0);
    const commC = Number(ot.commission ?? s.commissionPayCents ?? 0);
    const retroC = Number(ot.retro ?? s.retroPayCents ?? 0);
    const allowC = Number(ot.allowance ?? s.allowancePayCents ?? 0);
    const otherTaxC = Number(ot.otherTaxable ?? s.otherTaxableCents ?? 0);
    const oneTimeSum = vacC + bonusC + otC + commC + retroC + allowC + otherTaxC;
    const regC = Number(s.regularGrossCents ?? Math.max(0, Number(s.grossCents || 0) - oneTimeSum));
    const hoursText = Number(s.hours || 0) > 0 ? Number(s.hours).toFixed(2) : '—';
    const rateText = Number(s.hourlyRateCents || 0) > 0 ? fmt(s.hourlyRateCents) : '—';
    const earningRows = [
      [t.regularPay, hoursText, rateText, regC, ytd.regularGrossCents],
      ...(vacC > 0 || Number(ytd.vacationCents || 0) > 0 ? [[t.vacLine, '—', '—', vacC, ytd.vacationCents]] : []),
      ...(otC > 0 || Number(ytd.overtimeCents || 0) > 0 ? [[t.overtimeLine, '—', '—', otC, ytd.overtimeCents]] : []),
      ...(bonusC > 0 || Number(ytd.bonusCents || 0) > 0 ? [[t.bonusLine, '—', '—', bonusC, ytd.bonusCents]] : []),
      ...(commC > 0 || Number(ytd.commissionCents || 0) > 0 ? [[t.commissionLine, '—', '—', commC, ytd.commissionCents]] : []),
      ...(retroC > 0 || Number(ytd.retroCents || 0) > 0 ? [[t.retroLine, '—', '—', retroC, ytd.retroCents]] : []),
      ...(allowC > 0 || Number(ytd.allowanceCents || 0) > 0 ? [[t.allowanceLine, '—', '—', allowC, ytd.allowanceCents]] : []),
      ...(otherTaxC > 0 || Number(ytd.otherTaxableCents || 0) > 0 ? [[t.otherTaxableLine, '—', '—', otherTaxC, ytd.otherTaxableCents]] : []),
    ];

    const curOtherDed = Number(s.otherDeductionCents || 0);
    const curTaxesTotal = Math.max(0, Number(s.employeeWithheldCents || 0) - curOtherDed);
    const taxRows = s.statutory === false
      ? [[t.withholdings, curTaxesTotal, ytd.taxesTotalCents]]
      : isUs
        ? [
          [t.fedTax, s.federalTaxCents, ytd.federalTaxCents],
          [t.stateTax, s.provincialOrStateTaxCents, ytd.provincialOrStateTaxCents],
          ...(s.localTaxCents || ytd.localTaxCents ? [[t.localTax, s.localTaxCents || 0, ytd.localTaxCents || 0]] : []),
          [t.ssEe, s.ssEmployeeCents, ytd.ssEmployeeCents],
          [t.medEe, s.medicareEmployeeCents, ytd.medicareEmployeeCents],
          ...(s.addMedicareEmployeeCents || ytd.addMedicareEmployeeCents ? [[t.addMedEe, s.addMedicareEmployeeCents || 0, ytd.addMedicareEmployeeCents || 0]] : []),
        ]
        : [
          ...(s.incomeTaxCombinedCents != null && !s.federalTaxCents && !s.provincialOrStateTaxCents && (s.incomeTaxCombinedCents || ytd.incomeTaxCombinedCents)
            ? [[t.incomeTax, s.incomeTaxCombinedCents, ytd.incomeTaxCombinedCents]]
            : [
              [t.fedTax, s.federalTaxCents, ytd.federalTaxCents],
              [t.provTax, s.provincialOrStateTaxCents, ytd.provincialOrStateTaxCents],
            ]),
          [s.province === 'QC' ? t.qpp : t.cpp, s.cppEmployeeCents, ytd.cppEmployeeCents],
          ...(s.cpp2EmployeeCents || ytd.cpp2EmployeeCents ? [[s.province === 'QC' ? t.qpp2 : t.cpp2, s.cpp2EmployeeCents || 0, ytd.cpp2EmployeeCents || 0]] : []),
          [t.ei, s.eiEmployeeCents, ytd.eiEmployeeCents],
          ...(s.qpipEmployeeCents || ytd.qpipEmployeeCents ? [[t.qpip, s.qpipEmployeeCents || 0, ytd.qpipEmployeeCents || 0]] : []),
        ];

    const dedRows = curOtherDed > 0 || Number(ytd.otherDeductionCents || 0) > 0
      ? [[t.otherDed, curOtherDed, ytd.otherDeductionCents]]
      : [];

    const erRows = s.statutory === false
      ? [[t.erContribGeneric, s.employerContribCents, s.employerContribCents]]
      : isUs
        ? [
          [t.erSs, s.ssEmployerCents, ytd.ssEmployerCents],
          [t.erMed, s.medicareEmployerCents, ytd.medicareEmployerCents],
        ]
        : [
          [s.province === 'QC' ? t.erQpp : t.erCpp, s.cppEmployerCents, ytd.cppEmployerCents],
          [t.erEi, s.eiEmployerCents, ytd.eiEmployerCents],
          ...(s.qpipEmployerCents || ytd.qpipEmployerCents ? [[t.erQpip, s.qpipEmployerCents || 0, ytd.qpipEmployerCents || 0]] : []),
        ];

    const empName = s.employeeName || ep.name || s.employeeDocNumber || 'Employee';
    const vacStatusText = vacC > 0 ? `${t.paidOutVac} (${fmt(vacC)})` : t.accruedVac;
    const memoText = p.memo || (payMethod ? '' : t.defaultMemo);
    const totalHoursLabel = Number(s.hours || 0) > 0 ? Number(s.hours).toFixed(2) : (freqLabel || '—');

    return `<div class="sheet">
      <div class="qb-fold-head">
        <div class="qb-fold-left">
          <div>
            <div class="qb-fold-biz">${esc(bizName)}</div>
            ${bizAddr ? `<div class="muted">${esc(bizAddr)}</div>` : ''}
          </div>
          <div>
            <div class="qb-fold-emp">${esc(empName)}</div>
            ${empAddr ? `<div class="muted">${esc(empAddr)}</div>` : ''}
          </div>
        </div>
        <div class="qb-fold-right">
          <div class="qb-fold-title">${esc(t.qbTitle)}${statusBadge}</div>
          <div class="muted">${esc(t.qbSubtitle)} · ${esc(docNumber)}</div>
          ${payDate ? `<div>${esc(t.payDate)}: <strong>${esc(payDate)}</strong></div>` : ''}
          <div class="qb-fold-net">${esc(t.netPay)}: ${esc(fmt(s.netPayCents))} ${esc(currency)}</div>
        </div>
      </div>
      <div class="qb-divider"></div>
      <div class="qb-mid">
        <div class="qb-mid-col">
          <div>
            <div class="qb-lbl">${esc(t.employer)}</div>
            <div><strong>${esc(bizName)}</strong></div>
            ${bizAddr ? `<div class="muted">${esc(bizAddr)}</div>` : ''}
            ${bizContact ? `<div class="muted">${esc(bizContact)}</div>` : ''}
            ${bizTax ? `<div class="muted">BN: ${esc(bizTax)}</div>` : ''}
          </div>
          <div>
            <div class="qb-lbl">${esc(t.employee)}</div>
            <div><strong>${esc(empName)}</strong>${s.employeeDocNumber ? ` <span class="muted">(${esc(t.empNo)} ${esc(s.employeeDocNumber)})</span>` : ''}</div>
            ${empAddr ? `<div class="muted">${esc(empAddr)}</div>` : ''}
            <div class="muted">${[region, sinMasked ? `${t.sinLabel}: ${sinMasked}` : ''].filter(Boolean).map(esc).join(' · ')}</div>
          </div>
          <div>
            <table class="qb-ben-table">
              <thead><tr><th style="text-align:left;">${esc(t.benefits)}</th><th class="num">${esc(t.used)}</th><th class="num">${esc(t.available)}</th></tr></thead>
              <tbody>
                <tr><td>${esc(t.vacation)}</td><td class="num">${esc(fmt(0))}</td><td class="num">${esc(vacStatusText)}</td></tr>
              </tbody>
            </table>
          </div>
          ${memoText ? `<div>
            <div class="qb-lbl">${esc(t.memo)}</div>
            <div class="muted">${esc(memoText)}</div>
          </div>` : ''}
        </div>
        <div class="qb-mid-col">
          <div>
            <div class="qb-lbl">${esc(t.payPeriod)}</div>
            ${periodStart ? `<div class="qb-kv"><span class="qb-kv-k">${esc(t.periodStart)}</span><span class="qb-kv-v">${esc(periodStart)}</span></div>` : ''}
            ${periodEnd ? `<div class="qb-kv"><span class="qb-kv-k">${esc(t.periodEnd)}</span><span class="qb-kv-v">${esc(periodEnd)}</span></div>` : ''}
            ${payDate ? `<div class="qb-kv"><span class="qb-kv-k">${esc(t.payDate)}</span><span class="qb-kv-v">${esc(payDate)}</span></div>` : ''}
            ${freqLabel ? `<div class="qb-kv"><span class="qb-kv-k">${esc(t.freq)}</span><span class="qb-kv-v">${esc(freqLabel)}</span></div>` : ''}
            <div class="qb-kv"><span class="qb-kv-k">${esc(t.totalHours)}</span><span class="qb-kv-v">${esc(totalHoursLabel)}</span></div>
            ${payMethod ? `<div class="qb-kv"><span class="qb-kv-k">${esc(t.paymentMethod)}</span><span class="qb-kv-v">${esc(payMethod)}</span></div>` : ''}
          </div>
          <div class="qb-net-bar">
            <span class="qb-lbl" style="margin:0;">${esc(t.netPay)} (${esc(currency)})</span>
            <span class="qb-net-bar-v num">${esc(fmt(s.netPayCents))}</span>
          </div>
        </div>
      </div>
      ${p.complianceNotice ? `<div class="pay-notice">${esc(p.complianceNotice)}</div>` : ''}
      <div class="qb-grid2">
        <div>
          <table class="qb-table">
            <thead>
              <tr>
                <th>${esc(t.paySec)}</th>
                <th class="num">${esc(t.hoursCol)}</th>
                <th class="num">${esc(t.rateCol)}</th>
                <th class="num">${esc(t.currentCol)}</th>
                <th class="num">${esc(t.ytdCol)}</th>
              </tr>
            </thead>
            <tbody>
              ${earningRows.map(([label, hrs, rate, cur, ytdVal]) => `<tr><td>${esc(label)}</td><td class="num">${esc(hrs)}</td><td class="num">${esc(rate)}</td><td class="num">${esc(fmt(cur))}</td><td class="num">${esc(fmt(ytdVal))}</td></tr>`).join('')}
              <tr class="qb-sum-row"><td colspan="3">${esc(t.grossPay)}</td><td class="num">${esc(fmt(s.grossCents))}</td><td class="num">${esc(fmt(ytd.grossCents))}</td></tr>
            </tbody>
          </table>
        </div>
        <div>
          <table class="qb-table">
            <thead>
              <tr>
                <th>${esc(t.dedSec)}</th>
                <th class="num">${esc(t.currentCol)}</th>
                <th class="num">${esc(t.ytdCol)}</th>
              </tr>
            </thead>
            <tbody>
              ${dedRows.length ? renderQbRows(dedRows) : `<tr><td colspan="3" class="muted">${esc(t.noDeductions)}</td></tr>`}
              <tr class="qb-sum-row"><td>${esc(t.deductionsTotal)}</td><td class="num">${esc(fmt(curOtherDed))}</td><td class="num">${esc(fmt(ytd.otherDeductionCents))}</td></tr>
            </tbody>
          </table>
        </div>
      </div>
      <div class="qb-grid2" style="margin-bottom:8px;">
        <div>
          <table class="qb-table">
            <thead>
              <tr>
                <th>${esc(t.taxSec)}</th>
                <th class="num">${esc(t.currentCol)}</th>
                <th class="num">${esc(t.ytdCol)}</th>
              </tr>
            </thead>
            <tbody>
              ${renderQbRows(taxRows)}
              <tr class="qb-sum-row"><td>${esc(t.taxesTotal)}</td><td class="num">${esc(fmt(curTaxesTotal))}</td><td class="num">${esc(fmt(ytd.taxesTotalCents))}</td></tr>
            </tbody>
          </table>
        </div>
        <div>
          <div class="qb-summary-box">
            <div class="qb-summary-head">
              <span>${esc(t.summarySec)}</span>
              <span class="num">${esc(t.currentCol)}</span>
              <span class="num">${esc(t.ytdCol)}</span>
            </div>
            <div class="qb-summary-row"><span>${esc(t.totalPay)}</span><span class="num">${esc(fmt(s.grossCents))}</span><span class="num">${esc(fmt(ytd.grossCents))}</span></div>
            <div class="qb-summary-row"><span>${esc(t.taxesTotal)}</span><span class="num">${esc(negAmt(curTaxesTotal))}</span><span class="num">${esc(negAmt(ytd.taxesTotalCents))}</span></div>
            <div class="qb-summary-row"><span>${esc(t.deductionsTotal)}</span><span class="num">${esc(negAmt(curOtherDed))}</span><span class="num">${esc(negAmt(ytd.otherDeductionCents))}</span></div>
            <div class="qb-summary-row is-net"><span>${esc(t.netPay)}</span><span class="num">${esc(fmt(s.netPayCents))}</span><span class="num">${esc(fmt(ytd.netPayCents))}</span></div>
          </div>
          <div class="qb-er-memo">
            <table class="qb-table">
              <thead>
                <tr>
                  <th>${esc(t.employerMemoSec)}</th>
                  <th class="num">${esc(t.currentCol)}</th>
                  <th class="num">${esc(t.ytdCol)}</th>
                </tr>
              </thead>
              <tbody>${renderQbRows(erRows)}${s.totalExpenseCents != null ? `<tr class="qb-sum-row"><td>${esc(t.totalErCost)}</td><td class="num">${esc(fmt(s.totalExpenseCents))}</td><td class="num">${esc(fmt(ytd.totalExpenseCents))}</td></tr>` : ''}</tbody>
            </table>
          </div>
        </div>
      </div>
      <div class="qb-retention">${esc(t.retentionNote)}</div>
      <div class="foot">${esc(bizName)} · OpenBizBooks</div>
    </div>`;
  }).join('');

  const isBatch = slips.length > 1;
  const bodyCls = [isBatch ? 'is-batch' : '', embedPreview ? 'is-embed' : ''].filter(Boolean).join(' ');
  const printBar = embedPreview ? '' : `<div class="print-bar"><button class="print-btn" onclick="window.print()">${esc(t.print)}</button></div>`;
  const emptySheet = `<div class="sheet"><div class="head"><div class="head-biz"><h1>${esc(bizName)}</h1></div><div class="head-meta"><div class="inv-title-row">${esc(t.docTitle)}${statusBadge}</div></div></div><div class="muted">${esc(t.empty)}</div><div class="foot">${esc(bizName)} · OpenBizBooks</div></div>`;

  return `<!DOCTYPE html><html lang="${loc === 'en' ? 'en' : 'zh-CN'}" data-page-format="A4" data-payslip-template="${esc(tpl)}"><head><meta charset="UTF-8"><meta name="viewport" content="width=${A4_PAGE_WIDTH}"><meta name="payslip-page-format" content="A4"><title>${esc(docNumber)} · ${esc(tpl === 'ca_stub' ? t.caTitle : t.docTitle)} · ${esc(bizName)}</title><style>${PRINT_BASE_CSS}</style></head><body data-page-format="A4" data-payslip-template="${esc(tpl)}" class="${bodyCls}">${printBar}${sheets || emptySheet}</body></html>`;
}
