// 用途：1:1 复原原版 JoshMoney 总览页（HomeView + TodoMonthCalendar + 待办 + 收支表/现金流/资产负债表三卡 + 逾期客户明细 + GST 门槛 + 六宫格 + 右下 52/58 悬浮钮），数据全部来自现有内核契约。

import { sparkCurveSvg } from './charts.mjs';
import { wb, $, esc, today, fmt, icons, rpc, tool } from './wb-state.mjs';

const MASK_KEY = 'obb_jm_home_mask_v1';
const PERIOD_KEY = 'obb_jm_home_period_v1';

const PERIODS = [
  ['total', '累计'],
  ['year', '今年'],
  ['month', '本月'],
];
const PERIOD_ZH = { total: '总计', year: '今年', month: '本月' };
const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];

let homePeriod = (() => {
  try {
    const v = localStorage.getItem(PERIOD_KEY);
    return ['total', 'year', 'month'].includes(v) ? v : 'year';
  } catch { return 'year'; }
})();
let homeMask = (() => { try { return localStorage.getItem(MASK_KEY) === '1'; } catch { return false; } })();
let calYear = Number(today().slice(0, 4)) || 2026;
let calMonth = Number(today().slice(5, 7)) || 1;
let selectedDay = null;

function maskOr(val) { return homeMask ? '••••••' : val; }

function bookObj() {
  try { return rpc('book.get', { bookId: wb.book }); } catch { return null; }
}

function homeStatus() {
  const apiPeriod = homePeriod === 'total' ? 'year' : homePeriod;
  try { return tool('get_tax_and_cashflow_status', { as_of: today(), period: apiPeriod }); } catch { return null; }
}

function allTimeTotals() {
  try {
    const res = tool('query_ledger', { scope: 'transactions', group_by: 'month', status: 'posted', limit: 400 });
    const groups = res?.groups || [];
    const activeMonths = groups.filter((g) => (g.incomeCents || 0) || (g.expenseCents || 0)).length;
    const revenueCents = res?.totals?.incomeCents ?? groups.reduce((s, g) => s + (g.incomeCents || 0), 0);
    const expenseCents = res?.totals?.expenseCents ?? groups.reduce((s, g) => s + (g.expenseCents || 0), 0);
    return { revenueCents, expenseCents, netCents: revenueCents - expenseCents, activeMonths, groups };
  } catch {
    return { revenueCents: 0, expenseCents: 0, netCents: 0, activeMonths: 0, groups: [] };
  }
}

function monthTransactions(year, month) {
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const mm = String(month).padStart(2, '0');
  try {
    return tool('query_ledger', {
      scope: 'transactions',
      date_from: `${year}-${mm}-01`,
      date_to: `${year}-${mm}-${String(lastDay).padStart(2, '0')}`,
      limit: 200,
    })?.items || [];
  } catch { return []; }
}

function openInvoices() {
  try {
    return (tool('query_ledger', { scope: 'documents', doc_type: 'invoice', limit: 200 })?.items || [])
      .filter((d) => ['issued', 'sent', 'partial'].includes(d.status) && Number(d.openCents || 0) > 0);
  } catch { return []; }
}

function daysBetween(ymdA, ymdB) {
  const a = Date.parse(`${ymdA}T12:00:00Z`);
  const b = Date.parse(`${ymdB}T12:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.max(0, Math.round((b - a) / 86400000));
}

function heroHtml(amount, tone, id, { large = false, sign = false } = {}) {
  return `<div class="jm-home-hero${large ? ' is-lg' : ''}" id="${id}" style="color:${homeMask ? 'var(--text-tertiary)' : tone};">${esc(maskOr(fmt(amount, { sign })))}</div>`;
}

function rowHtml(label, amount, { tone = null, bold = false, sign = false, border = true, group = false, action = '' } = {}) {
  const cls = `jm-home-row${border ? ' has-border' : ''}${bold ? ' is-bold' : ''}${group ? ' is-group' : ''}`;
  const toneStyle = tone ? ` style="color:${tone};"` : '';
  const inner = `<span>${esc(label)}</span><span class="num"${toneStyle}>${esc(maskOr(fmt(amount, { sign })))}</span>`;
  if (action) return `<button type="button" class="${cls}" onclick="${action}">${inner}</button>`;
  return `<div class="${cls}">${inner}</div>`;
}

function headerHtml(b) {
  const name = b?.name || '我的账本';
  const email = wb.cloud?.email ? `<div class="jm-home-email">${esc(wb.cloud.email)}</div>` : '';
  return `
    <div class="jm-home-header">
      <div class="jm-home-head-left">
        <button type="button" class="jm-home-back-pill" onclick="window.OBB.app.switchTab('home')" title="返回此刻决策台">${icons.render('chevron-left', 14)}<span>返回此刻</span></button>
        <button type="button" class="jm-home-book-btn" onclick="window.OBB.app.openBookSwitcher()" title="切换账本">
          <span class="jm-home-name">${esc(name)}</span>
          <span class="jm-home-caret" aria-hidden="true">${icons.render('chevron-down', 18)}</span>
        </button>
        ${email}
      </div>
      <button type="button" class="jm-home-icon-btn" onclick="window.OBB.app.openSettings()" title="账本与报税设置" aria-label="账本与报税设置">${icons.render('muse-sliders', 18)}</button>
    </div>`;
}

function calendarAndInboxHtml(invs) {
  const tdy = today();
  const dim = new Date(Date.UTC(calYear, calMonth, 0)).getUTCDate();
  const firstDow = new Date(Date.UTC(calYear, calMonth - 1, 1)).getUTCDay(); // 0=Sun..6=Sat
  const pad = (firstDow + 6) % 7; // Monday first (zh locale)
  const cells = Array(pad).fill(null).concat(Array.from({ length: dim }, (_, i) => i + 1));
  while (cells.length % 7 !== 0) cells.push(null);

  const monthTx = monthTransactions(calYear, calMonth);
  const marked = new Set();
  for (const t of monthTx) if (t.date) marked.add(String(t.date).slice(0, 10));
  for (const inv of invs) if (inv.dueDate) marked.add(String(inv.dueDate).slice(0, 10));

  const mm = String(calMonth).padStart(2, '0');
  const dayCells = cells.map((d) => {
    if (!d) return '<span class="jm-cal-day" aria-hidden="true"></span>';
    const iso = `${calYear}-${mm}-${String(d).padStart(2, '0')}`;
    const isToday = iso === tdy;
    const isSel = selectedDay === iso;
    const isFilled = isToday || isSel;
    const isMarked = marked.has(iso) && !isFilled;
    return `<button type="button" class="jm-cal-day${isFilled ? ' is-filled' : ''}${isMarked ? ' is-marked' : ''}" onclick="window.OBB.app.homeSelectDay('${iso}')" aria-label="${iso}"><span class="jm-cal-num">${d}</span></button>`;
  }).join('');

  // Pending / due items for 待办
  const todoRows = [];
  if (selectedDay) {
    for (const t of monthTx.filter((x) => String(x.date || '').slice(0, 10) === selectedDay).slice(0, 5)) {
      const signed = t.colorRole === 'expense_red' ? -Number(t.totalCents || 0) : Number(t.totalCents || 0);
      todoRows.push({
        date: String(t.date).slice(5),
        title: t.memo || t.contact || '收支记录',
        amount: signed,
        warn: false,
        action: `window.OBB.app.drill('day','${esc(selectedDay)}')`,
      });
    }
  }
  for (const inv of invs) {
    const due = String(inv.dueDate || inv.docDate || '').slice(0, 10);
    if (selectedDay && due !== selectedDay) continue;
    if (!selectedDay && due && due > tdy) continue;
    todoRows.push({
      date: due ? due.slice(5) : '',
      title: `${inv.payload?.customerName || inv.summary || inv.docNumber} · 待收款`,
      amount: Number(inv.openCents || 0),
      warn: true,
      action: `window.OBB.app.openInvoicesWorkspace('detail',{docId:'${esc(inv.id)}'})`,
    });
  }

  return `
    <section class="jm-cal-card" aria-label="月历">
      <div class="jm-cal-head">
        <button type="button" class="jm-cal-nav" onclick="window.OBB.app.homeShiftMonth(-1)" aria-label="上个月">${icons.render('chevron-left', 16)}</button>
        <span class="jm-cal-title">${calYear}年${calMonth}月</span>
        <button type="button" class="jm-cal-nav" onclick="window.OBB.app.homeShiftMonth(1)" aria-label="下个月">${icons.render('chevron-right', 16)}</button>
      </div>
      <div class="jm-cal-grid">
        ${WEEKDAYS.map((w) => `<span class="jm-cal-wd">${w}</span>`).join('')}
        ${dayCells}
      </div>
      ${selectedDay ? `<button type="button" class="jm-cal-showall" onclick="window.OBB.app.homeClearDay()">显示全部日期</button>` : ''}
    </section>

    <section class="jm-inbox-wrap" aria-label="待办">
      <div class="jm-inbox-head">
        <button type="button" class="jm-inbox-title-btn" onclick="window.OBB.app.switchTab('ledger')">
          <span>待办</span><span class="jm-tx-chev" aria-hidden="true">${icons.render('chevron-right', 16)}</span>
        </button>
        <div class="jm-inbox-actions">
          <button type="button" class="jm-inbox-act" onclick="window.OBB.app.openClientsMapModal()" title="客户导航">
            <span class="jm-inbox-act-ico">${icons.render('map-pin', 15)}</span>
            <span class="jm-inbox-act-lbl">导航</span>
          </button>
          <button type="button" class="jm-inbox-act" onclick="window.OBB.manual.open('expense')" title="新建记录">
            <span class="jm-inbox-act-ico">${icons.render('muse-plus', 15)}</span>
            <span class="jm-inbox-act-lbl">新建</span>
          </button>
          <button type="button" class="jm-inbox-act" onclick="window.OBB.app.switchTab('invoices')" title="去处理">
            <span class="jm-inbox-act-ico">${icons.render('check', 15)}</span>
            <span class="jm-inbox-act-lbl">完成</span>
          </button>
        </div>
      </div>
      ${todoRows.length ? `<div class="jm-inbox-lane">${todoRows.slice(0, 6).map((r) => `
        <div class="jm-inbox-row" onclick="${r.action}">
          <div style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
            ${r.date ? `<span class="num" style="color:var(--text-tertiary);margin-right:6px;font-size:var(--fs-xs);">${esc(r.date)}</span>` : ''}
            <span>${esc(r.title)}</span>
          </div>
          <span class="num" style="font-weight:600;flex-shrink:0;color:${r.warn ? 'var(--warning)' : 'var(--text-primary)'};">${esc(maskOr(fmt(r.amount)))}</span>
        </div>`).join('')}</div>` : `<div class="jm-home-empty">${selectedDay ? `${esc(selectedDay)} 暂无待办事项` : '暂无待办事项'}</div>`}
    </section>`;
}

function chronologicalMonths(groups, maxCount = 12, yearPrefix = '') {
  const rows = [...(groups || [])]
    .filter((g) => g.key && (!yearPrefix || String(g.key).startsWith(yearPrefix)))
    .sort((a, b) => String(a.key).localeCompare(String(b.key)));
  return rows.slice(-maxCount);
}

function buildProfitCurve(allTime) {
  const curY = today().slice(0, 4);
  let rows = homePeriod === 'year'
    ? chronologicalMonths(allTime.groups, 12, `${curY}-`)
    : chronologicalMonths(allTime.groups, homePeriod === 'month' ? 6 : 12);
  if (rows.length < 2) rows = chronologicalMonths(allTime.groups, 6);
  return rows.map((g) => {
    const net = g.netCents ?? ((g.incomeCents || 0) - (g.expenseCents || 0));
    const mNum = Number(String(g.key).slice(5, 7));
    return {
      label: mNum ? `${mNum}月` : String(g.key),
      value: net,
      tip: `${g.key} · 净利 ${fmt(net, { sign: true })}`,
    };
  });
}

function buildCashCurve(allTime, endCashCents) {
  const rows = chronologicalMonths(allTime.groups, 8);
  if (rows.length < 2) return [];
  const bal = new Array(rows.length);
  let cur = Number(endCashCents || 0);
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    bal[i] = cur;
    const net = rows[i].netCents ?? ((rows[i].incomeCents || 0) - (rows[i].expenseCents || 0));
    cur -= net;
  }
  return rows.map((g, i) => {
    const mNum = Number(String(g.key).slice(5, 7));
    return {
      label: mNum ? `${mNum}月` : String(g.key),
      value: bal[i],
      tip: `${g.key} 期末估算 · ${fmt(bal[i])}`,
    };
  });
}

function incomeCard(pl, st, allTime, b) {
  const isTotal = homePeriod === 'total';
  const income = isTotal ? allTime.revenueCents : (pl?.revenueCents ?? 0);
  const expense = isTotal ? allTime.expenseCents : (pl?.expenseCents ?? 0);
  const net = isTotal ? allTime.netCents : (pl?.netCents ?? (income - expense));
  const netTone = net >= 0 ? 'var(--success)' : 'var(--expense-text)';
  const periodLabel = PERIOD_ZH[homePeriod] || '今年';
  const total = Math.max(income + expense, 1);
  const incomePct = Math.max(0, Math.min(100, Math.round((income / total) * 100)));

  let avgRow = '';
  if (homePeriod === 'total' && allTime.activeMonths > 0) {
    const avg = Math.round(net / allTime.activeMonths);
    avgRow = rowHtml('月均', avg, { tone: avg >= 0 ? 'var(--success)' : 'var(--expense-text)' });
  } else if (homePeriod === 'year') {
    const curY = today().slice(0, 4);
    const yrMonths = allTime.groups.filter((g) => String(g.key || '').startsWith(`${curY}-`) && ((g.incomeCents || 0) || (g.expenseCents || 0))).length;
    if (yrMonths > 0) {
      const avg = Math.round(net / yrMonths);
      avgRow = rowHtml('月均', avg, { tone: avg >= 0 ? 'var(--success)' : 'var(--expense-text)' });
    }
  }
  const hstCollected = st?.salesTax?.collectedCents ?? 0;
  const taxLabel = String(b?.country || 'CA').toUpperCase() === 'CA' ? '代收 GST/HST' : '代收销售税';
  const sparkData = !homeMask ? buildProfitCurve(allTime) : [];

  return `
    <section class="jm-home-card" style="background:var(--surface-green);">
      <div class="jm-home-card-head">
        <span class="jm-home-card-title">利润表</span>
        <button type="button" class="jm-home-eye" onclick="window.OBB.app.homeToggleMask()" aria-label="${homeMask ? '显示金额' : '隐藏金额'}" title="${homeMask ? '显示金额' : '隐藏金额'}">${icons.render(homeMask ? 'eye-off' : 'eye', 18)}</button>
      </div>
      <div class="jm-home-periods" role="tablist" aria-label="利润期间">
        ${PERIODS.map(([p, l]) => `<button type="button" role="tab" class="jm-home-period${homePeriod === p ? ' active' : ''}" onclick="window.OBB.app.homeSetPeriod('${p}')">${l}</button>`).join('')}
      </div>
      <div class="jm-home-hero-wrap">
        ${heroHtml(net, netTone, 'jm-home-profit')}
        <div class="jm-home-hero-sub" style="color:${netTone};">${icons.render(net >= 0 ? 'arrow-up' : 'arrow-down', 13)}<span>${periodLabel} · 净利润</span></div>
        ${!homeMask && (income > 0 || expense > 0) ? `<div class="jm-home-mixbar"><div class="jm-home-mixbar-in" style="width:${incomePct}%;"></div><div class="jm-home-mixbar-out"></div></div>` : ''}
      </div>
      ${sparkData.length >= 2 ? `<div class="jm-home-spark-wrap">${sparkCurveSvg(sparkData, { colorVar: net >= 0 ? 'var(--income-solid)' : 'var(--expense-solid)', height: 74, ariaLabel: '净利润趋势曲线' })}</div>` : ''}
      ${rowHtml('收入', income, { tone: 'var(--success)' })}
      ${rowHtml('支出', expense, { tone: 'var(--expense-text)' })}
      ${avgRow}
      ${rowHtml(taxLabel, hstCollected, { tone: 'var(--tax-text)' })}
    </section>`;
}

function cashCard(cf, pl, allTime) {
  const cash = cf?.cashCents ?? 0;
  const operating = pl?.netCents ?? 0;
  const openingCash = cash - operating;
  const netTone = operating >= 0 ? 'var(--success)' : 'var(--expense-text)';
  const periodLabel = PERIOD_ZH[homePeriod] || '今年';
  const cashCurve = !homeMask ? buildCashCurve(allTime, cash) : [];
  return `
    <section class="jm-home-card" style="background:var(--surface-yellow);">
      <div class="jm-home-card-title" style="padding-bottom:var(--space-2);">现金流量表</div>
      ${heroHtml(operating, netTone, 'jm-home-cashchange', { large: true, sign: true })}
      <div class="jm-home-meta">${periodLabel} · 现金净变动</div>
      ${cashCurve.length >= 2 ? `<div class="jm-home-spark-wrap">${sparkCurveSvg(cashCurve, { colorVar: 'var(--primary)', height: 70, showZero: false, ariaLabel: '现金走势曲线' })}</div>` : ''}
      ${rowHtml('期初现金', openingCash)}
      ${rowHtml('经营活动', operating, { action: "window.OBB.app.switchTab('ledger')" })}
      ${rowHtml('期末现金', cash, { bold: true, action: 'window.OBB.app.openAccountBalancesModal()' })}
      ${(cf?.receivableCents ?? 0) > 0 ? rowHtml('客户未收（应收）', cf.receivableCents, { tone: 'var(--tax-text)', action: "window.OBB.app.switchTab('invoices')" }) : ''}
      ${(cf?.payableCents ?? 0) > 0 ? rowHtml('供应商未付（应付）', cf.payableCents) : ''}
    </section>`;
}

function balanceCard(accounts, cf) {
  const sum = (kind) => (accounts || []).filter((a) => a.kind === kind).reduce((s, a) => s + (a.balanceCents || 0), 0);
  const assets = sum('asset');
  const liabs = sum('liability');
  const equity = sum('equity');
  const netWorth = assets - liabs;
  const tone = netWorth < 0 ? 'var(--expense-text)' : 'var(--text-primary)';
  const cash = cf?.cashCents ?? 0;
  const receivable = cf?.receivableCents ?? 0;
  const payable = cf?.payableCents ?? 0;
  return `
    <section class="jm-home-card" style="background:var(--surface-gray);">
      <div class="jm-home-card-title" style="padding-bottom:10px;">资产负债表</div>
      ${heroHtml(netWorth, tone, 'jm-home-networth', { large: true })}
      <div class="jm-home-meta">净资产（资产 − 负债）</div>
      <div class="jm-bs-block">
        ${rowHtml('资产', assets, { bold: true, border: false })}
        ${rowHtml('现金与银行', cash, { action: 'window.OBB.app.openAccountBalancesModal()' })}
        ${receivable > 0 ? rowHtml('应收账款', receivable, { action: "window.OBB.app.switchTab('invoices')" }) : ''}
      </div>
      <div class="jm-bs-block">
        ${rowHtml('负债', liabs, { bold: true, border: false })}
        ${payable > 0 ? rowHtml('应付账款', payable) : ''}
      </div>
      <div class="jm-bs-block">
        ${rowHtml('所有者权益', equity, { bold: true, border: false })}
      </div>
      <div class="jm-home-row is-bold jm-bs-total-check"><span>负债 + 权益合计</span><span class="num">${esc(maskOr(fmt(liabs + equity)))}</span></div>
    </section>`;
}

function overdueCard(invs) {
  const tdy = today();
  const byClient = new Map();
  for (const d of invs) {
    const due = String(d.dueDate || '').slice(0, 10);
    if (!due || due >= tdy) continue;
    const name = String(d.payload?.customerName || d.summary || '客户').trim();
    const cur = byClient.get(name) || { name, count: 0, amount: 0, latestDue: due, maxDays: 0, docId: d.id };
    cur.count += 1;
    cur.amount += Number(d.openCents || 0);
    if (due > cur.latestDue) cur.latestDue = due;
    cur.maxDays = Math.max(cur.maxDays, daysBetween(due, tdy));
    byClient.set(name, cur);
  }
  const topClients = [...byClient.values()].sort((a, b) => b.amount - a.amount).slice(0, 3);
  return `
    <section class="jm-home-card">
      <div class="jm-home-card-head">
        <span class="jm-home-card-title">逾期收款提醒</span>
        <button type="button" class="jm-home-link-btn" onclick="window.OBB.app.switchTab('invoices')">去收款</button>
      </div>
      ${topClients.length ? `<div class="jm-home-overdue-top">前 ${topClients.length} 位逾期客户</div>` + topClients.map((c) => `
        <div class="jm-home-overdue-row" onclick="window.OBB.app.openInvoicesWorkspace('detail',{docId:'${esc(c.docId)}'})">
          <div style="min-width:0;">
            <div class="jm-home-overdue-name">${esc(c.name)}</div>
            <div class="jm-home-overdue-meta">${c.count} 张发票 · ${esc(c.latestDue)}</div>
          </div>
          <div style="text-align:right;flex-shrink:0;">
            <div class="jm-home-overdue-amt">${esc(fmt(c.amount))}</div>
            <div class="jm-home-overdue-sub" style="color:var(--expense-text);">逾期 ${c.maxDays} 天</div>
          </div>
        </div>`).join('') : '<div class="jm-home-empty">暂无逾期客户</div>'}
    </section>`;
}

function gstCard(st) {
  const gt = st?.salesTax?.gstThreshold;
  if (!gt) return '';
  const pct = Math.max(0, Math.min(100, Math.round(gt.percentOfThreshold || 0)));
  const tone = gt.mustRegister ? 'var(--expense-text)' : gt.approaching ? 'var(--warning)' : 'var(--primary)';
  const status = gt.mustRegister ? '已超登记线，需尽快登记 GST/HST 税号' : gt.approaching ? '接近登记线，请留意' : '尚未到登记线';
  return `
    <section class="jm-home-card jm-home-threshold-card">
      <div class="jm-home-card-title">GST/HST 登记线（加拿大）</div>
      <div style="font-size:var(--fs-md);color:var(--text-tertiary);margin-top:2px;">近 4 个季度滚动应税收入满 $30,000 需登记税号</div>
      <div class="jm-home-threshold num">${esc(fmt(gt.rollingRevenueCents))} <span style="font-size:var(--fs-sm);color:var(--text-tertiary);font-weight:500;">/ ${esc(fmt(gt.thresholdCents))}</span></div>
      <div class="jm-home-gstbar"><div class="jm-home-gstbar-fill" style="width:${pct}%;background:${tone};"></div></div>
      <div class="jm-home-overdue-sub" style="color:${tone};">${esc(status)}</div>
    </section>`;
}

function launcherHtml() {
  const tiles = [
    { label: '同步与账户', icon: 'cloud', action: 'window.OBB.app.openCloudLogin()', tint: 'var(--primary)' },
    { label: '账本设置', icon: 'sliders', action: 'window.OBB.app.openSettings()', tint: 'var(--primary)' },
    { label: '账户余额', icon: 'wallet', action: 'window.OBB.app.openAccountBalancesModal()', tint: 'var(--success)' },
    { label: '固定资产', icon: 'briefcase', action: 'window.OBB.app.openAssetsModal()', tint: 'var(--success)' },
    { label: '固定收支', icon: 'calendar', action: 'window.OBB.app.openRecurringModal()', tint: 'var(--text-secondary)' },
    { label: '记里程', icon: 'truck', action: "window.OBB.manual.open('mileage')", tint: 'var(--text-secondary)' },
  ];
  return `
    <section class="jm-home-launcher" aria-label="快捷工具">
      ${tiles.map((t) => `<button type="button" class="jm-home-tile" onclick="${t.action}"><span class="jm-home-tile-icon" style="color:${t.tint};">${icons.render(t.icon, 26)}</span><span class="jm-home-tile-label">${esc(t.label)}</span></button>`).join('')}
    </section>`;
}

function fabsHtml() {
  return `
    <div class="jm-home-fabs" aria-label="快捷记账">
      <button type="button" class="jm-home-fab jm-home-fab-cam" onclick="window.OBB.app.captureReceipt()" aria-label="拍小票" title="拍小票">${icons.render('camera', 22)}</button>
      <button type="button" class="jm-home-fab jm-home-fab-add" onclick="window.OBB.manual.open('expense')" aria-label="记一笔" title="记一笔">${icons.render('muse-plus', 24)}</button>
    </div>`;
}

function syncFooter() {
  const syncing = wb.pendingReload;
  const note = syncing ? '新版已就绪，空闲时无感切换' : (wb.cloud?.signedIn ? '已开启云同步 · 换设备接着记' : '本地离线记账 · 可登录同步到云端');
  return `<div class="jm-home-sync"><span>${esc(note)}</span></div>`;
}

export function renderHome() {
  const root = $('jm-home-root');
  if (!root || !wb.manifest) return;
  const b = bookObj();
  const st = homeStatus();
  const pl = st?.profitAndLoss || {};
  const cf = st?.cashflow || {};
  const accounts = st?.accountBalances || [];
  const allTime = allTimeTotals();
  const invs = openInvoices();
  root.innerHTML = `
    ${headerHtml(b)}
    ${calendarAndInboxHtml(invs)}
    ${incomeCard(pl, st, allTime, b)}
    ${cashCard(cf, pl, allTime)}
    ${balanceCard(accounts, cf)}
    ${overdueCard(invs)}
    ${gstCard(st)}
    ${launcherHtml()}
    ${syncFooter()}
    ${fabsHtml()}`;
}

export const jmHomeActions = {
  setPeriod(p) {
    if (!['total', 'year', 'month'].includes(p)) return;
    homePeriod = p;
    try { localStorage.setItem(PERIOD_KEY, p); } catch { /* ignore */ }
    renderHome();
  },
  toggleMask() {
    homeMask = !homeMask;
    try { localStorage.setItem(MASK_KEY, homeMask ? '1' : '0'); } catch { /* ignore */ }
    renderHome();
  },
  shiftMonth(delta) {
    const d = new Date(Date.UTC(calYear, calMonth - 1 + Number(delta || 0), 1));
    calYear = d.getUTCFullYear();
    calMonth = d.getUTCMonth() + 1;
    if (selectedDay && !selectedDay.startsWith(`${calYear}-${String(calMonth).padStart(2, '0')}`)) selectedDay = null;
    renderHome();
  },
  selectDay(iso) {
    selectedDay = selectedDay === iso ? null : iso;
    renderHome();
  },
  clearDay() {
    selectedDay = null;
    renderHome();
  },
};
