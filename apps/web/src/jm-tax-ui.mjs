// 用途：原版 JoshMoney「报税」底栏页签（单根挂载 #obb-tax-root：年度简报、T2125/GIFI/Schedule C 栏位、GST 常规与简易法对比、小票区间与交接包）。

import { sparkCurveSvg } from './charts.mjs';
import { GoogleDrive } from './google-drive.mjs';
import { maskTaxId, openDocPreviewModal, openExternalUrl } from './jm-doc-export.mjs';
import { isLocalReceiptId } from './receipt-queue.mjs';
import { wb, NATIVE, icons, $, esc, today, fmt, toast, explain, rpc, tool } from './wb-state.mjs';

let taxYear = Number(today().slice(0, 4));
let taxBookSig = null;
let recFrom = '';
let recTo = '';
let recIncludeNonOp = false;
let lastBundle = null;

const pad2 = (n) => String(n).padStart(2, '0');

function daysInMonth(year, month) {
  if (month === 2) return ((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function isCaCorpCustomFy(bk) {
  const fyEnd = Number(bk?.fiscalYearEndMonth);
  return String(bk?.country || '').toUpperCase() === 'CA'
    && String(bk?.legalForm || '').toLowerCase() === 'corporation'
    && Number.isInteger(fyEnd) && fyEnd >= 1 && fyEnd <= 11;
}

export function periodBoundsForBookYear(bk, year) {
  const y = Number(year) || Number(today().slice(0, 4));
  if (isCaCorpCustomFy(bk)) {
    const fyEnd = Number(bk.fiscalYearEndMonth);
    return {
      start: `${y - 1}-${pad2(fyEnd + 1)}-01`,
      end: `${y}-${pad2(fyEnd)}-${pad2(daysInMonth(y, fyEnd))}`,
    };
  }
  return { start: `${y}-01-01`, end: `${y}-12-31` };
}

function monthKeyToFy(key, fyEnd) {
  const m = String(key || '').match(/^(\d{4})-(\d{2})/);
  if (!m) return NaN;
  const y = Number(m[1]), mo = Number(m[2]);
  if (y < 1990 || y > 2100 || mo < 1 || mo > 12) return NaN;
  return mo > fyEnd ? y + 1 : y;
}

function readCurrentBook() {
  try {
    return rpc('book.get', { bookId: wb.book });
  } catch {
    return { id: wb.book, country: 'CA', region: 'ON', currency: 'CAD', legalForm: 'sole_prop', fiscalYearEndMonth: 12, taxRegistered: true, isOfficialTaxpack: true };
  }
}

function bookSig(bk) {
  return `${wb.book}|${bk?.country || ''}|${bk?.legalForm || ''}|${bk?.fiscalYearEndMonth ?? 12}`;
}

function uint8ToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function fmtKernelDollar(amount, sign = false, currency = 'CAD') {
  const n = Number(amount || 0);
  const sym = currency === 'JPY' ? '¥' : currency === 'EUR' ? '€' : currency === 'GBP' ? '£' : '$';
  const absStr = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: currency === 'JPY' ? 0 : 2, maximumFractionDigits: currency === 'JPY' ? 0 : 2 });
  if (n < 0) return `-${sym}${absStr}`;
  if (sign && n > 0) return `+${sym}${absStr}`;
  return `${sym}${absStr}`;
}

function syncYearAndRangeForBook(bk) {
  const tdy = today();
  const curY = Number(tdy.slice(0, 4)) || 2026;
  const curMonth = Number(tdy.slice(5, 7)) || 1;
  const sig = bookSig(bk);
  if (taxBookSig !== sig) {
    taxBookSig = sig;
    if (isCaCorpCustomFy(bk)) {
      const fyEnd = Number(bk.fiscalYearEndMonth);
      const curFy = curMonth > fyEnd ? curY + 1 : curY;
      const closedFy = curFy - 1;
      const closedDueIdx = closedFy * 12 + (fyEnd - 1) + 6;
      const curIdx = curY * 12 + (curMonth - 1);
      let fys = [];
      try {
        const mRes = tool('query_ledger', { scope: 'transactions', group_by: 'month', status: 'posted', limit: 300 });
        fys = (mRes.groups || [])
          .filter((g) => g.incomeCents || g.expenseCents || g.count)
          .map((g) => monthKeyToFy(g.key, fyEnd))
          .filter((y) => Number.isFinite(y));
      } catch { /* ignore */ }
      if (curIdx <= closedDueIdx && (!fys.length || fys.includes(closedFy))) {
        taxYear = closedFy;
      } else if (fys.length && !fys.includes(curFy)) {
        taxYear = Math.max(...fys);
      } else {
        taxYear = curFy;
      }
    } else {
      let latestY = curY;
      try {
        const mRes = tool('query_ledger', { scope: 'transactions', group_by: 'month', status: 'posted', limit: 200 });
        const ys = (mRes.groups || []).filter((g) => g.incomeCents || g.expenseCents || g.count).map((g) => Number(String(g.key || '').slice(0, 4))).filter((y) => y >= 1990);
        if (ys.length && !ys.includes(curY)) latestY = Math.max(...ys);
      } catch { /* ignore */ }
      taxYear = latestY;
    }
    const bounds = periodBoundsForBookYear(bk, taxYear);
    recFrom = bounds.start;
    recTo = bounds.end;
  }
  if (!recFrom || !recTo) {
    const bounds = periodBoundsForBookYear(bk, taxYear);
    if (!recFrom) recFrom = bounds.start;
    if (!recTo) recTo = bounds.end;
  }
}

function availableTaxYears(bk) {
  const tdy = today();
  const curY = Number(tdy.slice(0, 4)) || 2026;
  const curMonth = Number(tdy.slice(5, 7)) || 1;
  const customFy = isCaCorpCustomFy(bk);
  const fyEnd = Number(bk?.fiscalYearEndMonth) || 12;
  const ys = new Set([curY, curY - 1, curY - 2, taxYear]);
  if (customFy) {
    const curFy = curMonth > fyEnd ? curY + 1 : curY;
    ys.add(curFy);
    ys.add(curFy - 1);
  }
  try {
    const mRes = tool('query_ledger', { scope: 'transactions', group_by: 'month', status: 'posted', limit: 300 });
    for (const g of (mRes.groups || [])) {
      const y = customFy ? monthKeyToFy(g.key, fyEnd) : Number(String(g.key || '').slice(0, 4));
      if (y >= 1990 && y <= 2100) ys.add(y);
    }
  } catch { /* ignore */ }
  return [...ys].sort((a, b) => b - a);
}

function renderGstSection(s, quickCmp) {
  const g = s.gstHst;
  const cur = s.currency || 'CAD';
  const gstRows = g ? `
    <div class="jm-tax-line-row"><span>Line 101 · 不含税应税销售额</span><strong class="num">${esc(fmtKernelDollar(g.line101, false, cur))}</strong></div>
    <div class="jm-tax-line-row"><span>Line 103 · 代收销售税 (GST/HST)</span><strong class="num" style="color:var(--tax-text);">${esc(fmtKernelDollar(g.line103, false, cur))}</strong></div>
    <div class="jm-tax-line-row"><span>Line 105 · 代收税及调整合计 (103+104)</span><strong class="num" style="color:var(--tax-text);">${esc(fmtKernelDollar(g.line105 ?? g.line103, false, cur))}</strong></div>
    <div class="jm-tax-line-row"><span>Line 106 · 可抵扣进项税 (ITC)</span><strong class="num" style="color:var(--income-text);">${esc(fmtKernelDollar(g.line106, false, cur))}</strong></div>
    <div class="jm-tax-line-row"><span>Line 108 · 进项税及调整合计 (106+107)</span><strong class="num" style="color:var(--income-text);">${esc(fmtKernelDollar(g.line108, false, cur))}</strong></div>
    <div class="jm-tax-line-row"><span><strong>Line 109 · 净应缴 / 应退销售税 (105-108)</strong></span><strong class="num" style="color:${Number(g.netTax || 0) > 0 ? 'var(--tax-text)' : 'var(--income-text)'};">${esc(fmtKernelDollar(g.netTax, true, cur))}</strong></div>
    ${(Number(g.qstCollected || 0) || Number(g.qstItr || 0)) ? `
    <div class="jm-tax-line-row"><span>QST 代收销售税（单独申报）</span><strong class="num" style="color:var(--tax-text);">${esc(fmtKernelDollar(g.qstCollected, false, cur))}</strong></div>
    <div class="jm-tax-line-row"><span>QST 可抵扣进项税 (ITR)</span><strong class="num" style="color:var(--income-text);">${esc(fmtKernelDollar(g.qstItr, false, cur))}</strong></div>
    <div class="jm-tax-line-row"><span><strong>QST 净应缴 / 应退</strong></span><strong class="num" style="color:${Number(g.qstNet || 0) > 0 ? 'var(--tax-text)' : 'var(--income-text)'};">${esc(fmtKernelDollar(g.qstNet, true, cur))}</strong></div>` : ''}
    ${Number(g.pstCollected || 0) ? `
    <div class="jm-tax-line-row"><span>PST 代收销售税（省税单独申报）</span><strong class="num" style="color:var(--tax-text);">${esc(fmtKernelDollar(g.pstCollected, false, cur))}</strong></div>` : ''}
    ${(Number(g.legacyCombinedTax || 0) || Number(g.legacyMealsItc || 0)) ? `
    <div class="mf-hint" style="margin-top:var(--space-1);">提醒：本期有旧账的销售税还没分开算，申报前请先核对更正，旧账不会被自动改动。</div>` : ''}` : '';

  let qHtml = '';
  if (quickCmp && quickCmp.eligibleUnder400kThreshold !== false) {
    const recQuick = quickCmp.recommendedMethod === 'quick';
    const saveC = Math.abs(Number(quickCmp.estimatedSavingsCents || 0));
    qHtml = `
      <div class="jm-subcard" style="margin-top:var(--space-2);">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:var(--space-1);">
          <strong style="font-size:var(--fs-xs);">GST/HST 常规法 vs 简易法 (Quick Method)</strong>
          <span class="pill ${saveC > 0 ? 'pill-income' : 'pill-subtle'}">${saveC > 0 ? `${recQuick ? '简易法' : '常规法'}预计少交 ${fmt(saveC)}` : '两种算法持平'}</span>
        </div>
        <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--space-2);font-size:var(--fs-xs);margin-top:6px;">
          <div><span class="mf-hint">常规计税净应缴</span><div class="num" style="font-weight:700;margin-top:2px;">${fmt(quickCmp.regularPayableCents || 0)}</div></div>
          <div><span class="mf-hint">简易计税净应缴</span><div class="num" style="font-weight:700;margin-top:2px;">${fmt(quickCmp.quickPayableCents || 0)}</div></div>
        </div>
      </div>`;
  }
  return gstRows + qHtml;
}

function renderUs1099Section(yearEnd) {
  const list = yearEnd?.contractors || [];
  return `
    <div class="jm-subcard" style="margin-bottom:var(--space-2);">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:var(--space-1);">
        <strong style="font-size:var(--fs-xs);">1099-NEC 独立承揽商付款汇总 (${list.length})</strong>
        <span class="mf-hint">满 $600 需申报</span>
      </div>
      ${list.length ? list.map((c) => `<div class="jm-tax-line-row">
        <span>${esc(c.name || c.vendor || '承揽商')} ${c.tin || c.taxId ? `<span class="mono" style="font-size:var(--fs-2xs);color:var(--text-tertiary);">(${esc(maskTaxId(c.tin || c.taxId))})</span>` : ''}</span>
        <strong class="num">${fmt(c.paidCents ?? c.totalPaidCents ?? c.amountCents ?? 0)}</strong>
      </div>`).join('') : '<div class="mf-hint">本年度暂无达到 1099-NEC 申报门槛的外包付款记录。</div>'}
    </div>`;
}

export function renderTaxTab() {
  const root = $('obb-tax-root');
  if (!root || !wb.manifest) return;
  const bk = readCurrentBook();
  syncYearAndRangeForBook(bk);

  const isOfficial = bk.isOfficialTaxpack !== false;
  const bounds = periodBoundsForBookYear(bk, taxYear);
  const tdy = today();
  const asOf = (tdy >= bounds.start && tdy <= bounds.end) ? tdy : bounds.end;

  let bundle = { files: [], summary: { year: taxYear, periodStart: bounds.start, periodEnd: bounds.end, revenueCents: 0, expenseCents: 0, netIncomeCents: 0, transactionsCount: 0, receiptsWithDriveCount: 0, taxFormName: '年度收支汇总', taxReportLines: [], gstHst: null, trialBalance: { isBalanced: true }, auditFindings: {} } };
  try { bundle = rpc('cfo.cpaExport', { bookId: wb.book, year: taxYear, asOfDate: asOf }); } catch { /* ignore */ }
  lastBundle = bundle;
  const s = bundle.summary || {};
  const pStart = s.periodStart || bounds.start;
  const pEnd = s.periodEnd || bounds.end;

  let quickCmp = null;
  if (bk.country === 'CA' && bk.taxRegistered !== false) {
    try { quickCmp = rpc('cfo.whatIf', { bookId: wb.book, scenario: 'compare_gst_quick_vs_regular', year: taxYear, asOfDate: asOf }); } catch { quickCmp = null; }
  }

  let status = null;
  try { status = tool('get_tax_and_cashflow_status', { as_of: asOf, period: 'year' }); } catch { status = null; }

  let yearEnd = null;
  if (isOfficial) {
    try { yearEnd = rpc('payroll.yearEndSummary', { bookId: wb.book, year: taxYear }); } catch { yearEnd = null; }
  }

  let mileageCount = 0, mileageCents = 0;
  try {
    const mDocs = (tool('query_ledger', { scope: 'documents', module_id: 'mod-mileage', doc_type: 'mileage_claim', limit: 200 }).items || [])
      .filter((d) => {
        const dt = String(d.docDate || '');
        return d.status !== 'void' && dt >= pStart && dt <= pEnd;
      });
    mileageCount = mDocs.length;
    mileageCents = mDocs.reduce((acc, d) => acc + Number(d.totalCents || 0), 0);
  } catch { /* ignore */ }

  let receipts = [];
  try {
    const rawTx = (tool('query_ledger', { scope: 'transactions', date_from: recFrom, date_to: recTo, limit: 200 }).items || [])
      .filter((t) => Boolean(t.driveFileId) && t.status !== 'void');
    receipts = recIncludeNonOp ? rawTx : rawTx.filter((t) => !['transfer', 'opening'].includes(t.entryKind));
  } catch { receipts = []; }

  const revC = Number(s.revenueCents || 0), expC = Number(s.expenseCents || 0), netC = Number(s.netIncomeCents || 0);
  const flowSum = revC + expC;
  const revPct = flowSum > 0 ? Math.max(4, Math.min(96, Math.round((revC / flowSum) * 100))) : 50;
  const nonZeroLines = (s.taxReportLines || []).filter((l) => Number(l.amount || 0) !== 0);
  const years = availableTaxYears(bk);
  const af = s.auditFindings || {};
  const th = status?.salesTax?.gstThreshold ?? status?.gstThreshold;
  const yeForm = bk.country === 'US' ? 'W-2' : 'T4';

  const legalZh = bk.legalForm === 'corporation' ? '有限公司' : bk.legalForm === 'partnership' ? '合伙' : '个体户';
  const countryZh = bk.country === 'CA' ? '加拿大' : bk.country === 'US' ? '美国' : (bk.country || '其他');
  const ruleLine = [countryZh, bk.region, legalZh].filter(Boolean).join(' · ');

  let taxMonths = [];
  try {
    taxMonths = (tool('query_ledger', { scope: 'transactions', group_by: 'month', status: 'posted', date_from: pStart, date_to: pEnd, limit: 24 }).groups || [])
      .sort((a, b) => String(a.key || '').localeCompare(String(b.key || '')));
  } catch { taxMonths = []; }
  const taxCurvePoints = taxMonths.map((g) => {
    const net = g.netCents ?? ((g.incomeCents || 0) - (g.expenseCents || 0));
    const mNum = Number(String(g.key || '').slice(5, 7));
    return { label: mNum ? `${mNum}月` : String(g.key || ''), value: net, tip: `${g.key} · 净利 ${fmt(net, { sign: true })}` };
  });

  root.innerHTML = `
    <div class="jm-tax-header">
      <div class="jm-tax-title">${isOfficial ? '报税简报' : '通用报税'}</div>
      <button type="button" class="jm-tax-rules-btn" onclick="window.OBB.app.openSettings('profile')">
        <div class="jm-tax-rules-top"><span>报税规则</span>${icons.render('chevron-right', 14)}</div>
        <div class="jm-tax-rules-sub">${esc(ruleLine)}</div>
      </button>
    </div>

    ${!isOfficial ? '<div class="proposal-anomaly-banner" style="background:var(--locked-bg);color:var(--locked-text);border:1px solid var(--locked-border);border-radius:var(--radius-sm);padding:10px var(--space-3);margin-bottom:10px;font-size:var(--fs-sm);">当前地区使用通用参考模板，收支分类与小票清单可正常导出，法定工资税表已自动保护停用。</div>' : ''}

    <div class="jm-tax-period-head">
      <div class="jm-tax-year-row">
        <select class="mf-input jm-period-year" id="jm-tax-year-sel" aria-label="报税年度" onchange="window.OBB.app.jmTaxSetYear(this.value)">
          ${years.map((y) => `<option value="${y}" ${y === taxYear ? 'selected' : ''}>${y}</option>`).join('')}
        </select>
      </div>
      <div class="jm-tax-summary-label">${esc(s.taxFormName || '年度经营收支')} 汇总 · ${taxYear}</div>
      <div class="jm-tax-period-range">${esc(pStart)} 至 ${esc(pEnd)}</div>
    </div>

    <div class="jm-tax-card">
    <div class="jm-tax-profit-card${netC < 0 ? ' is-loss' : ''}">
      <div class="jm-tax-profit-lbl">利润</div>
      <div class="jm-tax-profit-val num" style="color:${netC >= 0 ? 'var(--text-primary)' : 'var(--expense-text)'};">${fmt(netC, { sign: netC < 0 })}</div>
      <div class="jm-tax-profit-note">按报税口径算（如餐饮只能抵一半），可能和账本里的净利润不同。</div>
    </div>
      <div class="jm-tax-flow-grid">
        <div>
          <div class="jm-tax-flow-k">收入</div>
          <div class="jm-tax-flow-v num" style="color:var(--income-text);">${fmt(revC)}</div>
        </div>
        <span class="jm-pay-hero-sep" aria-hidden="true"></span>
        <div style="text-align:right;">
          <div class="jm-tax-flow-k">支出</div>
          <div class="jm-tax-flow-v num" style="color:${expC > 0 ? 'var(--expense-text)' : 'var(--text-primary)'};">${fmt(expC)}</div>
        </div>
      </div>
      ${flowSum > 0 ? `<div class="jm-flow-bar">
        <div style="width:${revPct}%;background:var(--income-solid);"></div>
        <div style="width:${100 - revPct}%;background:var(--expense-solid);"></div>
      </div>` : ''}
      ${taxCurvePoints.length >= 2 ? `<div class="jm-tax-curve-wrap"><div class="jm-tax-curve-lbl">年度月度利润曲线</div>${sparkCurveSvg(taxCurvePoints, { colorVar: netC >= 0 ? 'var(--income-solid)' : 'var(--expense-solid)', height: 74, ariaLabel: `${taxYear}年度月度利润曲线` })}</div>` : ''}
    </div>

    <div class="jm-tax-card">
      <div class="jm-tax-sec-title">税务明细与申报栏位</div>
      ${bk.country === 'CA' ? renderGstSection(s, quickCmp) : ''}
      ${bk.country === 'US' ? renderUs1099Section(yearEnd) : ''}
      ${nonZeroLines.length ? `<div style="margin-top:var(--space-2);">
        <div style="font-size:var(--fs-xs);font-weight:700;color:var(--text-secondary);margin-bottom:var(--space-1);">${esc(s.taxFormName || '税表分类栏位')}（非零项）</div>
        ${nonZeroLines.map((l) => `<div class="jm-tax-line-row"><span>${l.line ? `<span class="mono" style="color:var(--text-tertiary);margin-right:6px;">#${esc(l.line)}</span> ` : ''}${esc(l.label)}</span><strong class="num">${esc(fmtKernelDollar(l.amount, false, s.currency || bk.currency))}</strong></div>`).join('')}
      </div>` : '<div class="mf-hint" style="padding:6px 0;">本年度暂无非零税表分类栏位。</div>'}
      <div class="jm-tax-line-row" style="margin-top:var(--space-1);">
        <span>商务用车里程抵扣（${mileageCount} 次记录）</span>
        <span style="display:inline-flex;align-items:center;gap:var(--space-2);"><strong class="num">${fmt(mileageCents)}</strong><button type="button" class="jm-mini-link" onclick="window.OBB.manual.open('mileage')">记里程 ${icons.render('chevron-right', 12)}</button></span>
      </div>
    </div>

    <div class="jm-tax-card">
      <div class="jm-tax-sec-title">报税季核对清单与提示</div>
      ${th ? `<div class="jm-subcard" style="margin-bottom:var(--space-2);">
        <div style="display:flex;justify-content:space-between;font-size:var(--fs-xs);"><span>加拿大 $30,000 小型供应商注册门槛追踪</span><strong class="num">${Number(th.percentOfThreshold || 0).toFixed(0)}%</strong></div>
        <div class="jm-cat-bar-track"><div class="jm-cat-bar-fill" style="width:${Math.min(100, Math.max(4, Number(th.percentOfThreshold || 0)))}%;background:${th.mustRegister ? 'var(--expense-solid)' : 'var(--tax-solid)'};"></div></div>
        <div class="mf-hint" style="margin-top:var(--space-1);">近四季滚动收入 ${fmt(th.rollingRevenueCents || 0)} / ${fmt(th.thresholdCents || 3000000)}</div>
      </div>` : ''}
      <div class="jm-tax-line-row">
        <span>员工年度工资税表（${yeForm} · 已归集 ${(yearEnd?.employees || []).length} 人）</span>
        <button type="button" class="btn btn-secondary btn-xs" ${!isOfficial ? 'disabled' : ''} onclick="window.OBB.app.openPayrollModal('yearend')">查看 ${yeForm} ${icons.render('chevron-right', 12)}</button>
      </div>
      <div class="jm-tax-line-row">
        <span>满 $100 待补原始小票记录</span>
        <span class="pill ${(af.missingReceiptCount || 0) > 0 ? 'pill-tax' : 'pill-income'}">${(af.missingReceiptCount || 0) > 0 ? `待补 ${af.missingReceiptCount} 笔` : `${icons.render('check', 11)} 齐全`}</span>
      </div>
      ${netC < 0 ? '<div class="mf-hint" style="margin-top:6px;">提示：本年度账面呈经营净亏损，报税时可请会计师评估结转抵减往年或未来年度所得。</div>' : ''}
    </div>

    <div class="jm-tax-card">
      <button type="button" class="btn btn-primary" style="width:100%;min-height:44px;font-size:var(--fs-md);font-weight:700;" onclick="window.OBB.app.openCpaHandoverModal(${taxYear})">导出完整报税包 / 给会计师交接单</button>
    </div>

    <details class="jm-tax-card jm-tax-more">
      <summary class="jm-tax-sec-title">单项报表导出与小票原图核查</summary>
      <div style="display:flex;flex-direction:column;gap:6px;margin-bottom:var(--space-3);">
        ${(bundle.files || []).map((f, idx) => `<div style="display:flex;justify-content:space-between;align-items:center;gap:var(--space-2);padding:7px 10px;border:1px solid var(--border-subtle);border-radius:var(--radius-sm);background:var(--bg-subtle);">
          <span class="mono" style="font-size:var(--fs-xs);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(f.filename)}</span>
          <div style="display:flex;gap:6px;flex-shrink:0;">
            <button type="button" class="btn btn-ghost btn-xs" onclick="window.OBB.app.jmTaxPreviewFile(${idx})">预览</button>
            <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmTaxDownloadFile(${idx})">${icons.render('download', 12)} 导出</button>
          </div>
        </div>`).join('')}
      </div>

      <div style="border-top:1px solid var(--border-subtle);padding-top:10px;">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;margin-bottom:var(--space-2);">
          <strong style="font-size:var(--fs-sm);">期间小票凭证 (${receipts.length})</strong>
          <label class="mf-check" style="font-size:var(--fs-xs);"><input type="checkbox" id="jm-tax-rec-nonop" ${recIncludeNonOp ? 'checked' : ''} onchange="window.OBB.app.jmTaxToggleNonOp(this.checked)"> 含转账与期初凭证</label>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-bottom:var(--space-2);">
          <input type="date" class="mf-input" id="jm-tax-rec-from" style="flex:1 1 0;min-width:0;" value="${esc(recFrom)}" onchange="window.OBB.app.jmTaxSetRecRange(this.value, null)">
          <span style="color:var(--text-tertiary);font-size:var(--fs-xs);flex-shrink:0;">至</span>
          <input type="date" class="mf-input" id="jm-tax-rec-to" style="flex:1 1 0;min-width:0;" value="${esc(recTo)}" onchange="window.OBB.app.jmTaxSetRecRange(null, this.value)">
        </div>
        ${receipts.length ? `<div style="display:flex;flex-direction:column;gap:5px;max-height:180px;overflow-y:auto;">
          ${receipts.slice(0, 20).map((r) => {
            const isLoc = isLocalReceiptId(r.driveFileId);
            const actStr = isLoc
              ? `window.OBB.app.previewReceiptByDriveId(${esc(JSON.stringify(r.driveFileId))})`
              : `window.OBB.app.jmTaxOpenDriveReceipt(${esc(JSON.stringify(r.driveFileId))})`;
            return `<div class="jm-tax-line-row" style="padding:6px var(--space-1);">
              <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(r.date)} · ${esc(r.memo || r.contact || '小票')} <span class="num" style="color:var(--text-secondary);">(${fmt(r.totalCents)})</span></span>
              <button type="button" class="jm-mini-link" style="flex-shrink:0;" onclick="${actStr}">${isLoc ? '看本机原图' : `云盘原图 ${icons.render('external', 12)}`}</button>
            </div>`;
          }).join('')}
        </div>` : '<div class="mf-hint">所选日期区间内暂无附带小票图像的记录。</div>'}
      </div>
    </details>
    <div class="jm-tax-disclaimer">仅供参考与交接核对，正式申报请以注册会计师或当地税务局核定为准。</div>`;
}

export const jmTaxActions = {
  renderTaxTab,
  jmTaxSetYear(y) {
    const bk = readCurrentBook();
    taxBookSig = bookSig(bk);
    taxYear = Number(y) || Number(today().slice(0, 4));
    const bounds = periodBoundsForBookYear(bk, taxYear);
    recFrom = bounds.start;
    recTo = bounds.end;
    renderTaxTab();
  },
  jmTaxSetRecRange(fromVal, toVal) {
    if (fromVal) recFrom = fromVal;
    if (toVal) recTo = toVal;
    renderTaxTab();
  },
  jmTaxToggleNonOp(checked) {
    recIncludeNonOp = Boolean(checked);
    renderTaxTab();
  },
  jmTaxPreviewFile(idx) {
    const f = lastBundle?.files?.[idx];
    if (!f) return;
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${esc(f.filename)}</title>
      <style>body{font-family:var(--font-mono);padding:var(--space-4);font-size:var(--fs-xs);line-height:1.5;white-space:pre-wrap;word-break:break-all;color:CanvasText;background:Canvas;}</style>
      </head><body>${esc(f.content || '')}</body></html>`;
    openDocPreviewModal({ title: f.filename, html, filename: f.filename });
  },
  jmTaxDownloadFile(idx) {
    const f = lastBundle?.files?.[idx];
    if (!f) return;
    try {
      const bytes = new TextEncoder().encode(f.content ?? '');
      if (NATIVE) { NATIVE.post({ type: 'saveFile', name: f.filename, base64: uint8ToBase64(bytes) }); return; }
      const blob = new Blob([bytes], { type: f.mimeType || 'text/csv;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = f.filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      toast(`已导出 ${esc(f.filename)}`, 'ok');
    } catch (e) { toast(explain(e), 'error'); }
  },
  jmTaxOpenDriveReceipt(driveFileId) {
    openExternalUrl(GoogleDrive.viewUrl(driveFileId), { label: 'Google Drive 小票原图' });
  },
};
