// 用途：【记账】原版 JoshMoney 三栏视图（总览/明细/分类）、期间筹码与可折叠三列汇总、挂账未付虚影行、复式分录详情与闪电键盘。

import { emptyHtml } from './ui-empty.mjs';
import { refreshPersonaInsights } from './adaptive-ui.mjs';
import { cashLineChart, monthBarChart, hBars, dataTable } from './charts.mjs';
import { renderLogCategories } from './jm-log-categories.mjs';
import { renderLogOverview } from './jm-log-overview.mjs';
import { renderIndustryDashboardWidgets } from './industry-ui.mjs';
import {
  ACTION_LABEL, zhEntryKind, zhDocType, zhMemo, zhStatus, getBookLockDate,
  buildDetailBodyHtml, renderDetail, editStandaloneTx, flipStandaloneTxKind,
  voidStandaloneTx, reverseStandaloneTx, restoreStandaloneTx,
} from './ledger-detail.mjs';
import { resolveRange, rangeLabel } from './quick-parse.mjs';
import {
  wb, icons, $, esc, nowIso, today, uid, fmt, centsToArg,
  toast, modal, closeModal, idbGet, idbSet, persist, rpc, tool, acctName, ownerDo, act, switchTab,
  isCapsuleEnabled, isLegacyJoshMoneyBook,
} from './wb-state.mjs';

export {
  renderDetail, editStandaloneTx, flipStandaloneTxKind,
  voidStandaloneTx, reverseStandaloneTx, restoreStandaloneTx,
};

const PERIOD_LABEL = { month: '本月', quarter: '本季', year: '今年' };
const PREV_LABEL = { month: '上月同期', quarter: '上季同期', year: '去年同期' };
const FREQ_LABEL = { monthly: '本月', quarterly: '本季', annual: '本年度' };
const MIN_ENTRIES_FOR_CHARTS = 5;

let dashPeriod = 'month';
let drillState = null; // { kind, arg }
let pins = [];
let pinsBook = null;
let keypadExpr = '';
let keypadIncome = false;
let keypadTaxOn = true;
let keypadTaxRate = null;

let logSubTab = 'entries'; // 'overview' | 'entries' | 'categories'
let logYear = Number(today().slice(0, 4));
let logMonth = Number(today().slice(5, 7)); // 0 = 全年, 1..12 = 月份
let logYearBook = null;
let logTypeFilter = 'all'; // 'all' | 'income' | 'expense'
let logShowVoided = false;
let logSumCollapsed = false;
let logSearchOpen = false;
let logSearch = '';

const chartDraws = new Map();
let resizeTimer = null;
addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(drawCharts, 120); });

export function isPinsLoadedForBook() {
  return pinsBook === wb.book;
}

function readSyncedPins() {
  try {
    const ws = rpc('book.get', { bookId: wb.book })?.workspace;
    return Array.isArray(ws?.pinnedCharts) ? ws.pinnedCharts : null;
  } catch { return null; }
}

export async function loadPins() {
  pinsBook = wb.book;
  const synced = readSyncedPins();
  let legacy = [];
  try { legacy = (await idbGet(`dashPins:${wb.book}`)) || []; } catch { legacy = []; }
  if (synced && synced.length) { pins = synced; return; }
  if (legacy.length) { pins = legacy; savePins(); return; }
  pins = synced || [];
}

function savePins() {
  idbSet(`dashPins:${wb.book}`, pins).catch(() => {});
  try {
    rpc('book.update', { bookId: wb.book, changes: { workspace: { pinnedCharts: pins } } });
    persist();
  } catch { toast('看板挂件保存失败', 'error'); }
}

export function drawCharts() {
  for (const [id, draw] of chartDraws) {
    const el = document.getElementById(id);
    if (!el) { chartDraws.delete(id); continue; }
    const w = el.clientWidth;
    if (!w || el.dataset.drawnWidth === String(w)) continue;
    el.innerHTML = draw(w);
    el.dataset.drawnWidth = String(w);
  }
}

export function chartSlot(id, draw) {
  chartDraws.set(id, draw);
  return `<div class="ch-slot" id="${id}"></div>`;
}

export function chartBody(spec, slotId) {
  const range = resolveRange(spec.range, today());
  const res = tool('query_ledger', { scope: 'transactions', limit: 50, ...spec.args, ...range });
  const groups = res.groups || [];
  if (!groups.length || (!res.totals.incomeCents && !res.totals.expenseCents)) {
    return `<div class="ch-empty">${esc(range.date_from)} 至 ${esc(range.date_to)} 没有符合的记录${spec.args.text ? `。账本里的科目名可能是英文，试试去掉「${esc(spec.args.text)}」或换个说法` : ''}。</div>`;
  }
  const metric = spec.metric || 'expense';
  const tot = res.totals;
  const totalLine = `<div class="ch-total">${esc(range.date_from)} 至 ${esc(range.date_to)} · ${metric === 'both' ? `收入 ${fmt(tot.incomeCents)}，支出 ${fmt(tot.expenseCents)}` : metric === 'income' ? `收入合计 ${fmt(tot.incomeCents)}` : metric === 'net' ? `利润合计 ${fmt(tot.netCents, { sign: true })}` : `支出合计 ${fmt(tot.expenseCents)}`}（不含税）</div>`;
  if (spec.args.group_by === 'month') {
    const byKey = Object.fromEntries(groups.map((g) => [g.key, g]));
    const months = [];
    for (let [y, m] = range.date_from.split('-').map(Number); `${y}-${String(m).padStart(2, '0')}` <= range.date_to.slice(0, 7); m === 12 ? (y++, m = 1) : m++) {
      const key = `${y}-${String(m).padStart(2, '0')}`;
      months.push(byKey[key] || { key, label: key, incomeCents: 0, expenseCents: 0, netCents: 0, count: 0 });
    }
    return totalLine + chartSlot(slotId, (w) => monthBarChart(months, metric, w, fmt))
      + dataTable(months, [{ label: '月份', key: 'key' }, { label: '收入', key: 'incomeCents', money: true }, { label: '支出', key: 'expenseCents', money: true }, { label: '利润', key: 'netCents', money: true }], fmt);
  }
  const key = metric === 'income' ? 'incomeCents' : metric === 'net' ? 'netCents' : 'expenseCents';
  const rows = groups.filter((g) => g[key] !== 0).slice(0, 8)
    .map((g) => ({ label: acctName(g.key, g.label), cents: g[key], tone: metric === 'income' ? 'income' : metric === 'net' ? 'neutral' : 'expense' }));
  return totalLine + hBars(rows, fmt) + (groups.length > 8 ? `<div class="ch-total">共 ${groups.length} 项，只显示前 8 项。</div>` : '')
    + dataTable(groups, [{ label: '名称', key: 'label' }, { label: '收入', key: 'incomeCents', money: true }, { label: '支出', key: 'expenseCents', money: true }], fmt);
}

export function pinSpec(spec) {
  if (pins.some((p) => JSON.stringify([p.args, p.metric, p.range]) === JSON.stringify([spec.args, spec.metric, spec.range]))) {
    toast('这张图已经在看板上了。');
    return;
  }
  pins.push({ id: uid(), ...spec });
  savePins();
  renderLedger();
  toast('已钉到账本栏的看板。每次打开都会按最新账目重算。');
}

export function unpinChart(id) {
  pins = pins.filter((p) => p.id !== id);
  savePins();
  renderLedger();
}

function pctLabel(bps) {
  if (bps === null || bps === undefined) return null;
  return `${bps > 0 ? '↑' : bps < 0 ? '↓' : ''}${Math.round(Math.abs(bps) / 100)}%`;
}

export function renderDashboard(st) {
  document.querySelectorAll('.seg-btn[data-period]').forEach((b) => b.classList.toggle('active', b.dataset.period === dashPeriod));
  const pl = st.profitAndLoss, cf = st.cashflow, tax = st.salesTax;
  // A CA corporation with a non-December year end reports on its fiscal year; label it so the
  // number can never be mistaken for the calendar-year ledger total.
  const plLabel = pl.fiscalYear ? `FY${pl.fiscalYear}` : PERIOD_LABEL[dashPeriod];
  $('wb-dash-period-note').textContent = `${pl.periodStart} 至 ${pl.periodEnd}${pl.fiscalYear ? '（财年）' : ''}，对比${pl.fiscalYear ? `FY${pl.fiscalYear - 1}` : PREV_LABEL[dashPeriod]}`;
  const netChange = pctLabel(pl.changeBps.net);
  const taxRegistered = st.book.taxRegistered;
  const tile = (key, title, value, color, sub) => `
    <button class="metric-stat-box dash-tile ${drillState?.kind === key ? 'active' : ''}" onclick="window.OBB.app.drill('${key}')">
      <div class="metric-stat-title">${title}</div>
      <div class="metric-stat-val num" style="color:${color};">${value}</div>
      <div class="dash-tile-sub">${sub}</div>
    </button>`;
  $('wb-dash-tiles').innerHTML = [
    tile('cash', '现金', fmt(cf.cashCents), 'var(--text-primary)',
      cf.creditCardOwingCents ? `信用卡欠 ${fmt(cf.creditCardOwingCents)}` : '30 天后预计 ' + fmt(cf.projectedCash30DaysCents)),
    tile('receivable', '客户欠我', fmt(cf.receivableCents), 'var(--income-text)',
      cf.receivableOverdueCents > 0 ? `<span style="color:var(--expense-text);">其中逾期 ${fmt(cf.receivableOverdueCents)}</span>` : '没有逾期'),
    tile('tax', '该留的销售税', taxRegistered ? fmt(tax.netPayableCents) : '--', 'var(--tax-text)',
      taxRegistered ? `${FREQ_LABEL[tax.filingFrequency] || '本期'} · ${tax.filingFrequencyAssumed ? '预计 ' : ''}${tax.filingDueDate} 截止` : '未登记销售税'),
    tile('profit', `${plLabel}利润`, fmt(pl.netCents, { sign: true }), pl.netCents < 0 ? 'var(--expense-text)' : 'var(--income-text)',
      netChange ? `比${pl.fiscalYear ? `FY${pl.fiscalYear - 1}` : PREV_LABEL[dashPeriod]} ${netChange}` : `${pl.fiscalYear ? `FY${pl.fiscalYear - 1}` : PREV_LABEL[dashPeriod]}没有数据`),
  ].join('');

  const box = $('wb-dash-insight');
  const driver = pl.expenseDrivers?.[0];
  const parts = [`${plLabel}收入 ${fmt(pl.revenueCents)}，支出 ${fmt(pl.expenseCents)}，利润 ${fmt(pl.netCents, { sign: true })}`];
  if (netChange) parts.push(`比${pl.fiscalYear ? `FY${pl.fiscalYear - 1}` : PREV_LABEL[dashPeriod]}${pl.changeBps.net > 0 ? '多' : '少'} ${pctLabel(pl.changeBps.net).slice(1)}`);
  if (driver && driver.deltaCents !== 0) parts.push(`变化最大的支出是「${acctName(driver.code ?? driver.accountCode, driver.name)}」，${driver.deltaCents > 0 ? '多了' : '少了'} ${fmt(Math.abs(driver.deltaCents))}`);
  const ue = (wb.persona || refreshPersonaInsights())?.unitEconomics;
  if (ue?.summaryZh) parts.push(`本行核心指标${ue.labelZh ? `（${ue.labelZh}）` : ''}：${ue.summaryZh}`);
  box.hidden = !(pl.revenueCents || pl.expenseCents || pl.previous.revenueCents || pl.previous.expenseCents);
  box.innerHTML = box.hidden ? '' : `${icons.render('sparkles', 16)} <span>${esc(parts.join('；'))}。</span>`;
}

function drillArgs(st) {
  if (!drillState) return null;
  const pl = st.profitAndLoss;
  switch (drillState.kind) {
    case 'cash': return { label: '现金账户的流水', tx: { account: '1000' } };
    case 'receivable':
    case 'overdue': return { label: '客户还欠的发票', docs: { doc_type: 'invoice', open_only: true } };
    case 'tax': {
      const range = { date_from: st.salesTax.periodStart, date_to: st.salesTax.periodEnd };
      return { label: `${FREQ_LABEL[st.salesTax.filingFrequency] || '本期'}销售税：收的税和可抵的税（${st.salesTax.periodStart} 起）`, tx: [{ account: '2200', ...range }, { account: '1200', ...range }, { account: '2210', ...range }, { account: '1210', ...range }, { account: '2220', ...range }] };
    }
    case 'category': {
      const a = drillState.arg;
      return { label: `「${acctName(a.code, a.name)}」${a.date_from} 至 ${a.date_to}`, tx: { account: a.code, date_from: a.date_from, date_to: a.date_to, status: 'posted' } };
    }
    case 'query': {
      const { scope = 'transactions', group_by, limit, ...rest } = drillState.arg || {};
      return scope === 'documents' ? { label: '查询结果', docs: rest } : { label: '查询结果', tx: rest };
    }
    case 'profit': return { label: `${PERIOD_LABEL[dashPeriod]}的收支（${pl.periodStart} 至 ${pl.periodEnd}）`, tx: { date_from: pl.periodStart, date_to: pl.periodEnd, status: 'posted' } };
    case 'day': return { label: `${drillState.arg} 的流水`, tx: { date_from: drillState.arg, date_to: drillState.arg } };
    default: return null;
  }
}

function mergeById(lists) {
  const seen = new Map();
  for (const it of lists.flat()) if (!seen.has(it.id)) seen.set(it.id, it);
  return [...seen.values()].sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.createdAt || '').localeCompare(a.createdAt || ''));
}

export function drill(kind, arg) {
  drillState = kind ? { kind, arg } : null;
  if (kind) logSubTab = 'entries';
  wb.selected = null;
  switchTab('ledger');
  renderLedger();
  if (kind) $('wb-tx-list')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
}

export function setDashPeriod(p) {
  dashPeriod = p;
  renderLedger();
}

export function renderCharts(st) {
  const box = $('wb-dash-charts');
  const cards = [];
  const posted = tool('query_ledger', { scope: 'transactions', status: 'posted', limit: MIN_ENTRIES_FOR_CHARTS }).count;
  const cf = st.cashflow, pl = st.profitAndLoss;

  if (posted < MIN_ENTRIES_FOR_CHARTS) {
    const legacy = isLegacyJoshMoneyBook();
    cards.push(`
      <div class="dash-card dash-card-wide dash-empty">
        <div class="dash-card-title">再记 ${MIN_ENTRIES_FOR_CHARTS - posted} 笔，就能看到现金走势和钱花在哪</div>
        <div class="dash-card-sub">${legacy ? '在「助手」页底部输入一句话、拍小票，或从 JoshMoney 导入历史账目。' : '在「助手」页底部输入一句话，或拍一张小票。'}</div>
        <div style="display:flex;gap:var(--space-2);flex-wrap:wrap;margin-top:var(--space-3);">
          <button class="btn btn-primary btn-sm" onclick="window.OBB.app.focusCommand()">记一笔</button>
          ${legacy ? '<button class="btn btn-secondary btn-sm" onclick="window.OBB.app.openSettings()">导入历史账目</button>' : ''}
        </div>
      </div>`);
  } else {
    const s = st.cashSeries, low = s.forecastLow;
    cards.push(`
      <div class="dash-card dash-card-wide">
        <div class="dash-card-title">${low ? `未来 13 周现金最低约 ${fmt(low.projectedCashCents)}（${esc(low.date)} 那周）` : '现金走势'}</div>
        <div class="dash-card-sub">实线：过去 13 周银行余额；虚线：按客户准时付款估算，不含以后的支出。</div>
        ${chartSlot('ch-cash', (w) => cashLineChart(s, w, fmt))}
        ${dataTable([...s.history.map((p) => ({ date: p.date, kind: '实际', v: p.cashCents })), ...s.forecast.map((p) => ({ date: p.date, kind: '预计', v: p.projectedCashCents }))],
          [{ label: '日期', key: 'date' }, { label: '', key: 'kind' }, { label: '现金', key: 'v', money: true }], fmt)}
      </div>`);

    const cur = tool('query_ledger', { scope: 'transactions', group_by: 'category', entry_kind: 'expense', date_from: pl.periodStart, date_to: pl.periodEnd, limit: 50 }).groups;
    const prev = tool('query_ledger', { scope: 'transactions', group_by: 'category', entry_kind: 'expense', date_from: pl.previous.periodStart, date_to: pl.previous.periodEnd, limit: 50 }).groups;
    const prevBy = Object.fromEntries(prev.map((g) => [g.key, g.expenseCents]));
    const top = cur.filter((g) => g.expenseCents > 0).slice(0, 5);
    cards.push(`
      <div class="dash-card">
        <div class="dash-card-title">${PERIOD_LABEL[dashPeriod]}钱花在哪</div>
        <div class="dash-card-sub">前 5 类支出（不含税），竖线是${PREV_LABEL[dashPeriod]}。点一行看明细。</div>
        ${top.length ? hBars(top.map((g) => ({ label: acctName(g.key, g.label), cents: g.expenseCents, prevCents: prevBy[g.key] ?? 0, tone: 'expense',
            action: `window.OBB.app.drill('category', ${esc(JSON.stringify({ code: g.key, name: g.label, date_from: pl.periodStart, date_to: pl.periodEnd }))})` })), fmt, { prevLabel: PREV_LABEL[dashPeriod] })
          : `<div class="ch-empty">${PERIOD_LABEL[dashPeriod]}还没有支出。</div>`}
        ${cur.length > 5 ? `<div class="ch-total">共 ${cur.length} 类，只显示前 5 类。</div>` : ''}
      </div>`);
  }

  const invoicing = wb.manifest.tools.some((t) => t.name === 'propose_invoice');
  if (invoicing || cf.receivableCents) {
    const ag = cf.receivableAging;
    cards.push(`
      <div class="dash-card">
        <div class="dash-card-title">客户欠款：${cf.receivableOverdueCents > 0 ? `逾期 ${fmt(cf.receivableOverdueCents)}` : '没有逾期'}</div>
        <div class="dash-card-sub">按到期日分组。点一行看是哪几张发票。</div>
        ${cf.receivableCents ? hBars([
          { label: '未到期', cents: ag.notDueCents, tone: 'neutral', action: "window.OBB.app.drill('receivable')" },
          { label: '逾期 1–30 天', cents: ag.overdue1To30Cents, tone: 'alert', action: "window.OBB.app.drill('receivable')" },
          { label: '逾期 31–60 天', cents: ag.overdue31To60Cents, tone: 'alert', action: "window.OBB.app.drill('receivable')" },
          { label: '逾期 60 天以上', cents: ag.overdue61PlusCents, tone: 'alert', action: "window.OBB.app.drill('receivable')" },
        ], fmt) : '<div class="ch-empty">客户都付清了。</div>'}
      </div>`);
  }

  if (pinsBook === wb.book) {
    const latestSynced = readSyncedPins();
    if (latestSynced) pins = latestSynced;
  }
  cards.push(...renderIndustryDashboardWidgets(st));
  pins.forEach((pin, i) => {
    const isPreset = pin.source === 'industry_pack';
    cards.push(`
      <div class="dash-card ${pin.args.group_by === 'month' ? 'dash-card-wide' : ''}">
        <div class="dash-card-head">
          <div class="dash-card-title">${esc(pin.title)}</div>
          <button class="btn btn-secondary btn-xs" title="从看板移除" onclick="window.OBB.app.unpinChart('${esc(pin.id)}')">移除</button>
        </div>
        <div class="dash-card-sub">${isPreset ? '行业专属看板' : '钉住的图表'} · 按${esc(rangeLabel(pin.range))}重算</div>
        ${chartBody(pin, `ch-pin-${i}`)}
      </div>`);
  });

  box.innerHTML = cards.join('');
  drawCharts();
}

function periodRange(year, month) {
  if (!year) return {};
  if (!month) return { date_from: `${year}-01-01`, date_to: `${year}-12-31` };
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const mm = String(month).padStart(2, '0');
  return { date_from: `${year}-${mm}-01`, date_to: `${year}-${mm}-${String(lastDay).padStart(2, '0')}` };
}

function syncLogSubTabDom() {
  for (const k of ['overview', 'entries', 'categories']) {
    $(`jm-log-tab-${k}`)?.classList.toggle('active', logSubTab === k);
    $(`jm-log-dot-${k}`)?.classList.toggle('active', logSubTab === k);
    const pane = $(`jm-log-${k}-pane`);
    if (pane) pane.hidden = logSubTab !== k;
  }
}

export function renderLedger() {
  const status = tool('get_tax_and_cashflow_status', { as_of: today(), period: dashPeriod, include_series: true });
  renderDashboard(status);
  renderCharts(status);
  const inv = rpc('ledger.verifyInvariants', { bookId: wb.book, repair: false });
  const health = $('wb-dash-health');
  health.hidden = inv.ok;
  health.innerHTML = inv.ok ? '' : `${icons.render('shield', 16)} 账本自检发现 ${inv.violations.length} 处借贷不平，请联系支持或在设置里导出账本备份。`;

  syncLogSubTabDom();
  if (logSubTab === 'overview') renderLogOverview();
  if (logSubTab === 'categories') renderLogCategories();

  let allMonths = { groups: [] };
  try { allMonths = tool('query_ledger', { scope: 'transactions', group_by: 'month', status: 'posted', limit: 400 }); } catch { /* ignore */ }
  const todayStr = today();
  const curY = Number(todayStr.slice(0, 4));
  const curM = Number(todayStr.slice(5, 7));
  const dataYears = [...new Set((allMonths.groups || []).filter((g) => g.incomeCents || g.expenseCents || g.count).map((g) => Number(String(g.key || '').slice(0, 4))).filter((y) => y >= 1990))].sort((a, b) => b - a);
  if (logYearBook !== wb.book) {
    logYearBook = wb.book;
    logYear = curY;
    logMonth = curM;
    logTypeFilter = 'all';
  }
  const years = [...new Set([curY, ...(logYear > 0 ? [logYear] : []), ...dataYears])].sort((a, b) => b - a);
  const monthsWithData = logYear === 0 ? [] : [...new Set([
    ...(logYear === curY ? [curM] : []),
    ...(allMonths.groups || [])
      .filter((g) => String(g.key || '').startsWith(`${logYear}-`) && (g.incomeCents || g.expenseCents || g.count))
      .map((g) => Number(String(g.key || '').slice(5, 7)))
      .filter((m) => m >= 1 && m <= 12),
  ])].sort((a, b) => b - a);
  if (logMonth > 0 && !monthsWithData.includes(logMonth)) logMonth = 0;

  let totInc = 0, totExp = 0, totCount = 0;
  for (const g of (allMonths.groups || [])) {
    const k = String(g.key || '');
    if (logYear > 0 && !k.startsWith(`${logYear}-`)) continue;
    if (logMonth > 0 && Number(k.slice(5, 7)) !== logMonth) continue;
    totInc += g.incomeCents || 0;
    totExp += g.expenseCents || 0;
    totCount += g.count || 0;
  }
  const totNet = totInc - totExp;
  const periodTitle = logYear === 0 ? '全部年度' : (logMonth > 0 ? `${logYear} 年 ${logMonth} 月` : `${logYear} 全年`);

  const hdr = $('jm-log-entries-header');
  if (hdr) {
    const isMonth = logYear > 0 && logMonth > 0;
    const flowSum = totInc + totExp;
    const incPct = flowSum > 0 ? Math.max(4, Math.min(96, Math.round((totInc / flowSum) * 100))) : 50;
    hdr.innerHTML = `
      <div class="jm-period-strip jm-hscroll">
        <select class="mf-input jm-period-year" id="jm-log-year-sel" aria-label="明细年份" onchange="window.OBB.app.jmLogSetYear(this.value)">
          <option value="0" ${logYear === 0 ? 'selected' : ''}>全部</option>
          ${years.map((y) => `<option value="${y}" ${logYear === y ? 'selected' : ''}>${y}</option>`).join('')}
        </select>
        <span class="jm-period-divider" aria-hidden="true"></span>
        ${logYear > 0 ? `<button type="button" class="jm-chip ${logMonth === 0 ? 'active' : ''}" onclick="window.OBB.app.jmLogSetMonth(0)">全年</button>` : ''}
        ${monthsWithData.map((m) => `<button type="button" class="jm-chip ${logMonth === m ? 'active' : ''}" onclick="window.OBB.app.jmLogSetMonth(${m})">${m}月</button>`).join('')}
      </div>
      <div class="jm-log-summary">
        <div class="jm-log-sum-head">
          <span class="jm-log-sum-title">${esc(periodTitle)}</span>
          <span class="jm-log-sum-count">${totCount} 笔</span>
        </div>
        ${logSumCollapsed ? '' : `<div class="jm-log-sum-grid">
          <button type="button" class="jm-log-sum-col ${logTypeFilter === 'income' ? 'is-active' : ''}" onclick="window.OBB.app.jmLogToggleType('income')" title="点击只看收入">
            <span class="jm-log-sum-k">${isMonth ? '月收入' : '年收入'}${logTypeFilter === 'income' ? ` ${icons.render('check', 11)}` : ''}</span>
            <strong class="jm-log-sum-v num" style="color:var(--income-text);">${fmt(totInc)}</strong>
          </button>
          <button type="button" class="jm-log-sum-col ${logTypeFilter === 'expense' ? 'is-active' : ''}" onclick="window.OBB.app.jmLogToggleType('expense')" title="点击只看支出">
            <span class="jm-log-sum-k">${isMonth ? '月支出' : '年支出'}${logTypeFilter === 'expense' ? ` ${icons.render('check', 11)}` : ''}</span>
            <strong class="jm-log-sum-v num" style="color:var(--expense-text);">${fmt(totExp)}</strong>
          </button>
          <div class="jm-log-sum-col is-static">
            <span class="jm-log-sum-k">${isMonth ? '月结余' : '年结余'}</span>
            <strong class="jm-log-sum-v num" style="color:${totNet >= 0 ? 'var(--income-text)' : 'var(--expense-text)'};">${fmt(totNet, { sign: true })}</strong>
          </div>
        </div>${flowSum > 0 ? `<div class="jm-ratio-track"><div class="jm-ratio-in" style="width:${incPct}%;"></div><div class="jm-ratio-out" style="width:${100 - incPct}%;"></div></div>` : ''}`}
      </div>`;
    const fitSumVals = () => {
      const els = [...hdr.querySelectorAll('.jm-log-sum-v')];
      if (!els.length) return;
      let shared = 20;
      for (const el of els) {
        if (!el.clientWidth) continue;
        let size = 20;
        el.style.fontSize = `${size}px`;
        while (size > 11 && el.scrollWidth > el.clientWidth) {
          size -= 1;
          el.style.fontSize = `${size}px`;
        }
        shared = Math.min(shared, size);
      }
      for (const el of els) el.style.fontSize = `${shared}px`;
    };
    fitSumVals();
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(fitSumVals);
  }

  const dArgs = drillArgs(status);
  const pRange = periodRange(logYear, logMonth);
  const showTx = !dArgs || dArgs.tx;
  const txFilters = dArgs?.tx ? (Array.isArray(dArgs.tx) ? dArgs.tx : [dArgs.tx]) : [pRange];
  const allTxItems = showTx ? mergeById(txFilters.map((f) => tool('query_ledger', { scope: 'transactions', limit: 200, ...f }).items)) : [];
  let txItems = allTxItems;
  if (!dArgs && logTypeFilter !== 'all') {
    txItems = txItems.filter((t) => logTypeFilter === 'income'
      ? (t.colorRole === 'income_green' || ['income', 'invoice', 'payment'].includes(t.entryKind))
      : (t.colorRole === 'expense_red' || ['expense', 'payroll'].includes(t.entryKind)));
  }
  const qLower = logSearch.toLowerCase();
  if (qLower) {
    txItems = txItems.filter((t) => `${t.memo || ''} ${t.contact || ''} ${t.date || ''} ${fmt(t.totalCents)}`.toLowerCase().includes(qLower));
  }
  const voidTxItems = txItems.filter((t) => t.status === 'void');
  const activeTxItems = txItems.filter((t) => t.status !== 'void');
  const visibleTxItems = logShowVoided ? [...activeTxItems, ...voidTxItems] : activeTxItems;

  let ghostBills = [];
  if (!dArgs && logTypeFilter !== 'income' && isCapsuleEnabled('mod-recurring')) {
    try {
      ghostBills = (tool('query_ledger', { scope: 'documents', module_id: 'mod-recurring', doc_type: 'bill', limit: 60 }).items || [])
        .filter((b) => {
          if (b.status === 'void' || b.status === 'paid' || ((b.totalCents || 0) - (b.paidCents || 0)) <= 0) return false;
          const dt = String(b.dueDate || b.docDate || '');
          if (pRange.date_from && dt && dt < pRange.date_from) return false;
          if (pRange.date_to && dt && dt > pRange.date_to) return false;
          if (qLower && !`${b.payload?.vendorName || ''} ${b.summary || ''} ${b.docNumber || ''}`.toLowerCase().includes(qLower)) return false;
          return true;
        });
    } catch { ghostBills = []; }
  }

  const drillDocs = dArgs?.docs ? (tool('query_ledger', { scope: 'documents', limit: 100, ...dArgs.docs }).items || []) : [];

  $('wb-drill-chip').innerHTML = dArgs
    ? `<button class="drill-chip" onclick="window.OBB.app.drill(null)" title="显示全部">${esc(dArgs.label)} ${icons.render('close', 12)}</button>`
    : (logTypeFilter !== 'all' ? `<button class="drill-chip" onclick="window.OBB.app.jmLogToggleType('all')">仅看${logTypeFilter === 'income' ? '收入' : '支出'} ${icons.render('close', 12)}</button>` : '');

  const ghostHtml = ghostBills.length ? `
    <div class="jm-month-group">
      <div class="jm-month-hdr"><span>待付账单</span><span class="num">${ghostBills.length} 笔</span></div>
      <div class="jm-grouped-card">
        ${ghostBills.map((b) => {
          const dt = String(b.dueDate || b.docDate || '').slice(5).replace('-', '/');
          const isSel = wb.selected?.kind === 'doc' && wb.selected.id === b.id;
          return `<div class="jm-tx-row tx-item-row jm-ghost-bill-row ${isSel ? 'selected' : ''}" onclick="window.OBB.app.selectItem('doc','${esc(b.id)}')">
            <span class="jm-tx-badge is-warn" aria-hidden="true">${icons.render('receipt', 15)}</span>
            <div class="jm-tx-body">
              <div class="jm-tx-top"><span class="jm-tx-title">${esc(b.payload?.vendorName || b.payload?.vendor || b.summary || b.docNumber)}</span><span class="pill pill-subtle jm-micro-pill">挂账未付</span></div>
              <div class="jm-tx-sub">${esc(dt || '--/--')} · 应付账单 · 到期 ${esc(b.dueDate || b.docDate || '')}</div>
            </div>
            <div class="jm-tx-right">
              <span class="num jm-tx-amt" style="color:var(--text-tertiary);">-${fmt(b.openCents || ((b.totalCents || 0) - (b.paidCents || 0)) || b.totalCents)}</span>
              <span class="jm-tx-chev" aria-hidden="true">${icons.render('chevron-right', 14)}</span>
            </div>
          </div>`;
        }).join('')}
      </div>
    </div>` : '';

  const drillDocHtml = drillDocs.length ? `
    <div class="jm-month-group">
      <div class="jm-month-hdr"><span>关联单据</span><span class="num">${drillDocs.length} 份</span></div>
      <div class="jm-grouped-card">
        ${drillDocs.map((d) => {
          const isSel = wb.selected?.kind === 'doc' && wb.selected.id === d.id;
          const isInv = d.docType === 'invoice';
          return `<div class="jm-tx-row tx-item-row ${isSel ? 'selected' : ''}" onclick="window.OBB.app.selectItem('doc','${esc(d.id)}')">
            <span class="jm-tx-badge ${isInv ? 'is-inc' : 'is-exp'}" aria-hidden="true">${icons.render('receipt', 15)}</span>
            <div class="jm-tx-body">
              <div class="jm-tx-top"><span class="jm-tx-title">${esc(d.payload?.customerName || d.summary || d.docNumber)}</span><span class="pill pill-subtle jm-micro-pill">${esc(zhStatus(d.status))}</span></div>
              <div class="jm-tx-sub">${esc(String(d.docDate || '').slice(5).replace('-', '/'))} · ${esc(d.docNumber)} · ${esc(zhDocType(d.docType))}${d.openCents > 0 ? ` · 未结 ${fmt(d.openCents)}` : ''}</div>
            </div>
            <div class="jm-tx-right">
              <span class="num jm-tx-amt" style="color:${isInv ? 'var(--income-text)' : 'var(--expense-text)'};">${fmt(d.totalCents)}</span>
              <span class="jm-tx-chev" aria-hidden="true">${icons.render('chevron-right', 14)}</span>
            </div>
          </div>`;
        }).join('')}
      </div>
    </div>` : '';

  const lockDate = getBookLockDate();
  const renderTxRow = (t) => {
    const mmdd = String(t.date || '').slice(5).replace('-', '/');
    const isSel = wb.selected?.kind === 'tx' && wb.selected.id === t.id;
    const isVoid = t.status === 'void';
    const standalone = !t.sourceDocId;
    const isLocked = Boolean(lockDate && t.date && String(t.date) <= lockDate);
    const isExp = t.colorRole === 'expense_red';
    const isInc = t.colorRole === 'income_green';
    const signed = isExp ? -t.totalCents : t.totalCents;
    const kindZh = zhEntryKind(t.entryKind);
    const titleZh = zhMemo(t.memo, t.contact, kindZh);
    const amtTone = isVoid ? 'var(--text-tertiary)' : (isExp ? 'var(--expense-text)' : isInc ? 'var(--income-text)' : 'var(--text-primary)');
    const badgeCls = isVoid ? 'is-void' : (isInc ? 'is-inc' : isExp ? 'is-exp' : 'is-neu');
    const badgeIcon = isVoid ? 'trash' : (isInc ? 'arrow-down-left' : isExp ? 'arrow-up-right' : 'repeat');
    let inlineOps = '';
    if (isSel) {
      if (isVoid && standalone) {
        inlineOps = `<div class="jm-tx-inline-ops"><button type="button" class="btn btn-primary btn-xs" onclick="event.stopPropagation(); window.OBB.app.restoreStandaloneTx('${esc(t.id)}')">恢复入账</button></div>`;
      } else if (!isVoid && standalone && !isLocked) {
        const flipBtn = (t.entryKind === 'expense' || t.entryKind === 'income')
          ? `<button type="button" class="btn btn-secondary btn-xs" onclick="event.stopPropagation(); window.OBB.app.flipStandaloneTxKind('${esc(t.id)}')">${t.entryKind === 'income' ? '转支出' : '转收入'}</button>`
          : '';
        const revBtn = t.entryKind !== 'adjusting'
          ? `<button type="button" class="btn btn-ghost btn-xs" onclick="event.stopPropagation(); window.OBB.app.reverseStandaloneTx('${esc(t.id)}')">红字对冲</button>`
          : '';
        inlineOps = `<div class="jm-tx-inline-ops">
          <button type="button" class="btn btn-primary btn-xs" onclick="event.stopPropagation(); window.OBB.app.editStandaloneTx('${esc(t.id)}')">修改</button>
          ${flipBtn}
          <button type="button" class="btn btn-secondary btn-xs" style="color:var(--expense-text);" onclick="event.stopPropagation(); window.OBB.app.voidStandaloneTx('${esc(t.id)}')">删除</button>
          ${revBtn}
        </div>`;
      } else if (!isVoid && t.entryKind !== 'adjusting') {
        inlineOps = `<div class="jm-tx-inline-ops">
          ${t.sourceDocId ? `<button type="button" class="btn btn-secondary btn-xs" onclick="event.stopPropagation(); window.OBB.app.selectItem('doc','${esc(t.sourceDocId)}')">打开单据</button>` : ''}
          <button type="button" class="btn btn-primary btn-xs" onclick="event.stopPropagation(); window.OBB.app.reverseStandaloneTx('${esc(t.id)}')">红字对冲</button>
        </div>`;
      }
    }
    const swipeAttrs = (!isVoid && standalone && !isLocked) ? ` data-swipe-id="${esc(t.id)}" data-swipe-edit="editStandaloneTx" data-swipe-del="voidStandaloneTx"` : '';
    return `<div class="jm-tx-row tx-item-row ${isSel ? 'selected' : ''}${isVoid ? ' is-voided' : ''}"${swipeAttrs} onclick="window.OBB.app.selectItem('tx','${esc(t.id)}')">
      <span class="jm-tx-badge ${badgeCls}" aria-hidden="true">${icons.render(badgeIcon, 15)}</span>
      <div class="jm-tx-body">
        <div class="jm-tx-top">
          <span class="jm-tx-title">${esc(titleZh)}</span>
          ${t.driveFileId ? `<span class="jm-tx-rcpt-ico" title="含原始小票">${icons.render('receipt', 12)}</span>` : ''}
          ${isVoid ? '<span class="pill pill-subtle jm-micro-pill">已删除</span>' : ''}
        </div>
        <div class="jm-tx-sub">${esc(mmdd)} · ${esc(kindZh)}${t.contact && t.contact !== titleZh ? ` · ${esc(t.contact)}` : ''}${t.taxCents ? ` · <span class="jm-tx-taxnote">含税 ${fmt(Math.abs(t.taxCents))}</span>` : ''}</div>
        ${inlineOps}
      </div>
      <div class="jm-tx-right">
        <span class="num jm-tx-amt" style="color:${amtTone};">${fmt(signed, { sign: true })}</span>
      </div>
    </div>`;
  };

  let txRowsHtml = '';
  if (visibleTxItems.length) {
    if (!dArgs && logMonth === 0) {
      const grouped = [];
      const byYm = new Map();
      for (const t of visibleTxItems) {
        const ym = String(t.date || '').slice(0, 7) || 'other';
        let g = byYm.get(ym);
        if (!g) { g = { ym, items: [], inc: 0, exp: 0 }; byYm.set(ym, g); grouped.push(g); }
        g.items.push(t);
        if (t.status !== 'void') {
          if (t.colorRole === 'income_green') g.inc += t.totalCents || 0;
          else if (t.colorRole === 'expense_red') g.exp += t.totalCents || 0;
        }
      }
      txRowsHtml = grouped.map((g) => {
        const [yStr, mStr] = g.ym.includes('-') ? g.ym.split('-') : ['', ''];
        const title = yStr && mStr ? `${yStr}年${Number(mStr)}月` : '其他记录';
        const subParts = [];
        if (g.inc > 0) subParts.push(`收 ${fmt(g.inc)}`);
        if (g.exp > 0) subParts.push(`支 ${fmt(g.exp)}`);
        return `<div class="jm-month-group">
          <div class="jm-month-hdr">
            <span>${esc(title)}</span>
            ${subParts.length ? `<span class="num jm-month-sub">${esc(subParts.join(' · '))}</span>` : ''}
          </div>
          <div class="jm-grouped-card">${g.items.map(renderTxRow).join('')}</div>
        </div>`;
      }).join('');
    } else {
      txRowsHtml = `<div class="jm-month-group"><div class="jm-grouped-card">${visibleTxItems.map(renderTxRow).join('')}</div></div>`;
    }
  }

  const voidToggleHtml = voidTxItems.length > 0
    ? `<div class="jm-void-toggle-bar"><button type="button" class="btn btn-ghost btn-xs" onclick="window.OBB.app.jmLogToggleVoided()">${logShowVoided ? `收起已删除流水（${voidTxItems.length} 笔）` : `已删除流水 ${voidTxItems.length} 笔 · 查看/恢复`}</button></div>`
    : '';

  $('wb-tx-list').innerHTML = ghostHtml + drillDocHtml + (txRowsHtml || (!ghostHtml && !drillDocHtml
    ? (dArgs || qLower || logTypeFilter !== 'all' ? emptyHtml({ icon: 'eye-off', title: '这个筛选范围里没有记录', hint: '换一个月份或类型看看。' }) : emptyHtml({ icon: 'receipt', title: '这个月还没有记录', hint: '拍张小票、说一句话，交给 Bibi 就行。', action: { label: '交给 Bibi 记第一笔', onclick: 'window.OBB.app.openAssist()' } }))
    : '')) + voidToggleHtml;

  if (!wb.selected) {
    if (drillDocs[0]) wb.selected = { kind: 'doc', id: drillDocs[0].id };
    else if (activeTxItems[0]) wb.selected = { kind: 'tx', id: activeTxItems[0].id };
    else if (visibleTxItems[0]) wb.selected = { kind: 'tx', id: visibleTxItems[0].id };
    else if (ghostBills[0]) wb.selected = { kind: 'doc', id: ghostBills[0].id };
  }
  renderDetail();
}

export function jmLogSwitchSubTab(sub) {
  logSubTab = ['overview', 'entries', 'categories'].includes(sub) ? sub : 'entries';
  syncLogSubTabDom();
  if (logSubTab === 'overview') renderLogOverview();
  else if (logSubTab === 'categories') renderLogCategories();
  else renderLedger();
}

export const jmLogActions = {
  jmLogSwitchSubTab,
  jmLogSetYear(y) { logYearBook = wb.book; logYear = Number(y); logMonth = 0; logTypeFilter = 'all'; drillState = null; renderLedger(); },
  jmLogSetMonth(m) { logYearBook = wb.book; logMonth = Number(m) || 0; logTypeFilter = 'all'; drillState = null; renderLedger(); },
  jmLogToggleType(t) { logTypeFilter = (t === 'all' || logTypeFilter === t) ? 'all' : t; drillState = null; renderLedger(); },
  jmLogToggleVoided() { logShowVoided = !logShowVoided; renderLedger(); },
  jmLogToggleSumCollapse() { logSumCollapsed = !logSumCollapsed; renderLedger(); },
  jmLogToggleSearch() {
    logSearchOpen = !logSearchOpen;
    const wrap = $('jm-log-search-wrap');
    if (wrap) wrap.hidden = !logSearchOpen;
    $('btn-jm-log-search')?.classList.toggle('is-active', logSearchOpen);
    if (logSearchOpen) {
      if (logSubTab !== 'entries') jmLogSwitchSubTab('entries');
      $('wb-ledger-search')?.focus();
    }
  },
  jmLogClearSearch() {
    logSearch = '';
    logSearchOpen = false;
    const inp = $('wb-ledger-search');
    if (inp) inp.value = '';
    const wrap = $('jm-log-search-wrap');
    if (wrap) wrap.hidden = true;
    $('btn-jm-log-search')?.classList.remove('is-active');
    renderLedger();
  },
  jmLogOnSearchInput(raw) {
    logSearch = String(raw ?? '').trim();
  },
  jmLogJumpEntries({ year, month, type } = {}) {
    if (year !== undefined || month !== undefined) logYearBook = wb.book;
    if (year !== undefined) logYear = Number(year);
    if (month !== undefined) logMonth = Number(month) || 0;
    logTypeFilter = type || 'all';
    drillState = null;
    jmLogSwitchSubTab('entries');
  },
};

export function selectItem(kind, id) {
  wb.selected = { kind, id };
  renderLedger();
  if (typeof innerWidth === 'number' && innerWidth <= 960 && document.body?.dataset?.activeTab === 'ledger') {
    const bodyHtml = buildDetailBodyHtml();
    if (bodyHtml) {
      modal('obb-tx-sheet', `<div class="m-sheet-nav"><span></span><span class="m-nav-title">${kind === 'doc' ? '单据详情' : '账目详情'}</span><button type="button" class="m-nav-act is-close" onclick="window.OBB.app.closeModal('obb-tx-sheet')" aria-label="关闭">${icons.render('close', 18)}</button></div><div>${bodyHtml}</div>`, '520px');
    }
  }
}

export function docAction(docId, action) {
  closeModal('obb-tx-sheet');
  if (action === 'record_payment') {
    const d = tool('get_document_detail', { id: docId }).document;
    wb.manual.open('income', { invoiceId: d.id, amount: centsToArg(d.openCents), customer: d.payload?.customerName || '' });
    return;
  }
  act(() => ownerDo('propose_document_transition', { doc_id: docId, action }), `已${ACTION_LABEL[action] || action}。`);
}

export function triggerLockTest(docId) {
  const fb = $('tx-lock-test-feedback');
  const d = tool('get_document_detail', { id: docId }).document;
  const r = wb.k.invoke('moduleDoc.upsert', { now: nowIso(), doc: { ...d, bookId: wb.book, totalCents: d.totalCents + 1, requireEnabledModule: false } });
  fb.style.display = 'block';
  fb.innerHTML = r.ok
    ? '<span style="color:var(--expense-text);">意外：修改成功了（请报告）</span>'
    : `<span style="color:var(--locked-text);">${icons.render('lock', 12)} SQLite 硬锁拦下了：<strong>${esc(r.errorDetail?.code)}</strong><br>${esc(r.errorDetail?.recoveryHint || '')}</span>`;
}

export function renderKeypad(display) {
  $('keypad-display-val').textContent = display ?? (keypadExpr || '0.00');
  $('btn-keypad-type-exp')?.classList.toggle('active', !keypadIncome);
  $('btn-keypad-type-inc')?.classList.toggle('active', keypadIncome);
  $('btn-keypad-tax-on')?.classList.toggle('active', keypadTaxOn && keypadTaxRate === null);
  $('btn-keypad-tax-off')?.classList.toggle('active', !keypadTaxOn);
  const rateSel = $('sel-keypad-rate');
  if (rateSel && keypadTaxRate !== null) rateSel.value = String(keypadTaxRate);
}

export function setKeypadType(t) { keypadIncome = t === 'INCOME'; renderKeypad(); }
export function setKeypadTax(on) { keypadTaxOn = on; keypadTaxRate = null; renderKeypad(); }

export function setKeypadRate(val) {
  if (val === 'default') { keypadTaxOn = true; keypadTaxRate = null; }
  else if (val === '0') { keypadTaxOn = false; keypadTaxRate = 0; }
  else { keypadTaxOn = true; keypadTaxRate = Number(val); }
  renderKeypad();
}

export function pressKey(key) {
  if (key === 'C') keypadExpr = '';
  else if (key === '⌫') keypadExpr = keypadExpr.slice(0, -1);
  else if (key === '=') {
    const r = rpc('keypad.evaluate', { expression: keypadExpr });
    keypadExpr = r.valid ? r.display : keypadExpr;
    if (!r.valid) toast('算式无效（例如除以 0）', 'error');
  } else keypadExpr += key;
  renderKeypad();
}

export function commitKeypad() {
  const r = rpc('keypad.evaluate', { expression: keypadExpr || '0' });
  if (!r.valid || r.cents <= 0) { toast('请先输入正数金额', 'error'); return; }
  const args = { amount: centsToArg(r.cents), date: today(), memo: keypadIncome ? '闪电键盘收入' : '闪电键盘支出', source_ref: `keypad:${keypadExpr}` };
  if (!keypadTaxOn) args.tax_rate = 0;
  else if (keypadTaxRate !== null) args.tax_rate = keypadTaxRate;
  act(() => ownerDo(keypadIncome ? 'propose_income_or_payment' : 'propose_expense', keypadIncome ? { ...args, treat_as_new_income: true } : args), `已入账 ${fmt(r.cents)}。`);
  keypadExpr = '';
  renderKeypad();
}
