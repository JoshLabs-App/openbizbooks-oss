// 用途：原生 App 风格「记账 · 总览」视图（全期/年度/月度筹码、小眼睛隐私遮罩、净利润英雄卡、平滑双曲线/柱状切换、三年对比平滑样条曲线及账户余额抽屉）。

import { emptyHtml } from './ui-empty.mjs';
import { dualTrendCurveChart, multiSeriesCurveChart, fmtShort, niceTicks } from './charts.mjs';
import { wb, icons, $, esc, today, fmt, modal, rpc, tool, acctName } from './wb-state.mjs';

const MASK_KEY = 'obb_jm_amount_mask_v1';
let ovYear = Number(today().slice(0, 4)); // 0 = 总（全期）
let ovMonth = 0; // 0 = 全年, 1..12 = 指定月
let ovMask = null;
let ovChartMode = 'curve'; // 'curve' | 'bar'

function isMasked() {
  if (ovMask !== null) return ovMask;
  try { ovMask = localStorage.getItem(MASK_KEY) === '1'; } catch { ovMask = false; }
  return ovMask;
}

function money(cents, opts) {
  return isMasked() ? '••••' : fmt(cents, opts);
}

function queryYearMonths(year) {
  try {
    const args = { scope: 'transactions', group_by: 'month', status: 'posted', limit: 400 };
    if (year > 0) { args.date_from = `${year}-01-01`; args.date_to = `${year}-12-31`; }
    return tool('query_ledger', args);
  } catch {
    return { groups: [], totals: { incomeCents: 0, expenseCents: 0, netCents: 0 }, count: 0 };
  }
}

function listAvailableYears(allRes) {
  const curY = Number(today().slice(0, 4));
  const ys = new Set([curY]);
  for (const g of (allRes.groups || [])) {
    const y = Number(String(g.key || '').slice(0, 4));
    if (y >= 1990 && y <= 2100) ys.add(y);
  }
  return [...ys].sort((a, b) => b - a);
}

function readBookForOverview() {
  try { return rpc('book.get', { bookId: wb.book }) || null; } catch { return null; }
}

function fiscalEndMonth(bk) {
  const fy = Number(bk?.fiscalYearEndMonth);
  return String(bk?.country || '').toUpperCase() === 'CA'
    && String(bk?.legalForm || '').toLowerCase() === 'corporation'
    && Number.isInteger(fy) && fy >= 1 && fy <= 11 ? fy : null;
}

function renderDualBarSvg(items, labelFn, { activeIndex = -1, onSelectFn = null, masked = false } = {}) {
  const maxVal = Math.max(100, ...items.flatMap((x) => [Math.abs(x.incomeCents || 0), Math.abs(x.expenseCents || 0)]));
  const ticks = niceTicks(0, maxVal, 3);
  const yMax = ticks[ticks.length - 1] || 100;
  const w = 560, h = 186, padL = 46, padR = 14, padT = 16, padB = 28;
  const plotW = w - padL - padR, chartH = h - padT - padB;
  const yOf = (v) => padT + chartH - (Math.max(0, v) / yMax) * chartH;
  const slotW = plotW / Math.max(1, items.length);
  const barW = Math.max(5, Math.min(16, Math.floor(slotW * 0.32)));
  const r = Math.min(4, barW / 2);

  const grid = ticks.map((t) => `
    <line x1="${padL}" y1="${yOf(t).toFixed(1)}" x2="${w - padR}" y2="${yOf(t).toFixed(1)}" class="ch-grid${t === 0 ? ' ch-zero' : ''}" />
    <text x="${padL - 7}" y="${(yOf(t) + 3.5).toFixed(1)}" class="ch-axis" text-anchor="end">${masked ? '••' : fmtShort(t)}</text>`).join('');

  const rBar = (bx, val, fill) => {
    const bh = Math.round((Math.max(0, val) / yMax) * chartH);
    if (bh <= 0) return `<rect x="${bx.toFixed(1)}" y="${(padT + chartH - 1.5).toFixed(1)}" width="${barW}" height="1.5" rx="0.75" fill="${fill}" fill-opacity="0.22" />`;
    const top = padT + chartH - bh;
    const rad = Math.min(r, bh / 2);
    const d = `M${bx.toFixed(1)},${(padT + chartH).toFixed(1)}V${(top + rad).toFixed(1)}q0,-${rad} ${rad},-${rad}h${(barW - 2 * rad).toFixed(1)}q${rad},0 ${rad},${rad}V${(padT + chartH).toFixed(1)}Z`;
    return `<path d="${d}" fill="${fill}" />`;
  };

  const bars = items.map((it, idx) => {
    const cx = padL + slotW * idx + slotW / 2;
    const isAct = idx === activeIndex;
    const tip = `${labelFn(it)} · 收 ${money(it.incomeCents || 0)} · 支 ${money(it.expenseCents || 0)}`;
    const clk = onSelectFn ? ` onclick="${onSelectFn(it, idx)}" style="cursor:pointer;"` : '';
    const actBg = isAct ? `<rect x="${(padL + slotW * idx + 2).toFixed(1)}" y="${padT}" width="${Math.max(8, slotW - 4).toFixed(1)}" height="${chartH}" rx="6" fill="var(--primary)" fill-opacity="0.08" />` : '';
    return `${actBg}
      ${rBar(cx - barW - 1.5, it.incomeCents || 0, 'var(--income-solid)')}
      ${rBar(cx + 1.5, it.expenseCents || 0, 'var(--expense-solid)')}
      <text x="${cx.toFixed(1)}" y="${h - 8}" text-anchor="middle" class="ch-axis${isAct ? ' is-active' : ''}">${esc(labelFn(it))}</text>
      <rect class="ch-hit" x="${(padL + slotW * idx).toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${chartH + 22}" data-tip="${esc(tip)}"${clk} />`;
  }).join('');

  return `<svg class="ch" viewBox="0 0 ${w} ${h}" style="width:100%;height:auto;" role="img" aria-label="收支对比柱状图">
    ${grid}
    ${bars}
  </svg>`;
}

function compareSentence(curNet, prevNet, prevLabel) {
  if (prevNet === null) return { text: '', dir: 'flat' };
  if (isMasked()) return { text: `对比${prevLabel}：••••`, dir: 'flat' };
  const diff = curNet - prevNet;
  if (diff === 0 && prevNet === 0) return { text: `${prevLabel}暂无收支记录`, dir: 'flat' };
  if (diff === 0) return { text: `与${prevLabel}持平`, dir: 'flat' };
  return {
    text: `比${prevLabel}${diff > 0 ? '多赚' : '少赚'} ${fmt(Math.abs(diff))}`,
    dir: diff > 0 ? 'up' : 'down',
  };
}

export function renderLogOverview() {
  const box = $('jm-log-overview-core');
  if (!box || !wb.manifest) return;
  const allRes = queryYearMonths(0);
  const years = listAvailableYears(allRes);
  if (ovYear > 0 && !years.includes(ovYear)) ovYear = years[0] || Number(today().slice(0, 4));
  const byMonthKey = new Map((allRes.groups || []).map((g) => [g.key, g]));

  const focusYear = ovYear > 0 ? ovYear : (years[0] || Number(today().slice(0, 4)));
  const monthsWithData = [];
  for (let m = 12; m >= 1; m -= 1) {
    const k = `${focusYear}-${String(m).padStart(2, '0')}`;
    const g = byMonthKey.get(k);
    if (g && (g.incomeCents || g.expenseCents || g.count)) monthsWithData.push(m);
  }
  if (ovYear === 0) ovMonth = 0;
  else if (ovMonth > 0 && !monthsWithData.includes(ovMonth)) ovMonth = 0;

  let curIncome = 0, curExpense = 0, curNet = 0, periodTitle = '全部年度累计';
  let cmp = { text: '', dir: 'flat' };
  let fiscalAnnual = false;
  if (ovYear === 0) {
    curIncome = allRes.totals?.incomeCents || 0;
    curExpense = allRes.totals?.expenseCents || 0;
    curNet = allRes.totals?.netCents ?? (curIncome - curExpense);
    const activeM = (allRes.groups || []).filter((g) => g.incomeCents || g.expenseCents).length;
    cmp = {
      text: activeM > 0 ? `共 ${activeM} 个活跃月份 · 月均净利 ${money(Math.round(curNet / activeM), { sign: true })}` : '还没有已入账收支',
      dir: curNet >= 0 ? 'up' : 'down',
    };
  } else if (ovMonth > 0) {
    const mk = `${ovYear}-${String(ovMonth).padStart(2, '0')}`;
    const g = byMonthKey.get(mk) || { incomeCents: 0, expenseCents: 0, netCents: 0 };
    curIncome = g.incomeCents || 0;
    curExpense = g.expenseCents || 0;
    curNet = g.netCents ?? (curIncome - curExpense);
    periodTitle = `${ovYear} 年 ${ovMonth} 月`;
    const prevY = ovMonth === 1 ? ovYear - 1 : ovYear;
    const prevM = ovMonth === 1 ? 12 : ovMonth - 1;
    const pg = byMonthKey.get(`${prevY}-${String(prevM).padStart(2, '0')}`);
    cmp = compareSentence(curNet, pg ? (pg.netCents ?? ((pg.incomeCents || 0) - (pg.expenseCents || 0))) : 0, '上月');
  } else {
    for (let m = 1; m <= 12; m += 1) {
      const g = byMonthKey.get(`${ovYear}-${String(m).padStart(2, '0')}`);
      if (g) { curIncome += g.incomeCents || 0; curExpense += g.expenseCents || 0; }
    }
    curNet = curIncome - curExpense;
    periodTitle = `${ovYear} 全年`;
    let pInc = 0, pExp = 0;
    for (let m = 1; m <= 12; m += 1) {
      const pg = byMonthKey.get(`${ovYear - 1}-${String(m).padStart(2, '0')}`);
      if (pg) { pInc += pg.incomeCents || 0; pExp += pg.expenseCents || 0; }
    }
    cmp = compareSentence(curNet, pInc - pExp, `${ovYear - 1} 年`);
    if (fiscalEndMonth(readBookForOverview())) {
      try {
        const pl = tool('get_tax_and_cashflow_status', { as_of: today(), period: 'year', year: ovYear })?.profitAndLoss;
        if (pl && Number(pl.fiscalYear) === ovYear) {
          curIncome = pl.revenueCents || 0;
          curExpense = pl.expenseCents || 0;
          curNet = pl.netCents || 0;
          periodTitle = `FY${ovYear} 全年（${pl.periodStart} 至 ${pl.periodEnd}）`;
          fiscalAnnual = true;
          let priorNet = null;
          try {
            priorNet = tool('get_tax_and_cashflow_status', { as_of: today(), period: 'year', year: ovYear - 1 })?.profitAndLoss?.netCents ?? null;
          } catch { /* ignore */ }
          cmp = priorNet !== null ? compareSentence(curNet, priorNet, `FY${ovYear - 1}`) : { text: '', dir: 'flat' };
        }
      } catch { /* keep the calendar-year numbers */ }
    }
  }

  const masked = isMasked();
  let trendTitle = '', trendBody = '', monthFocusHtml = '', monthlyFoldHtml = '';
  if (ovYear === 0) {
    trendTitle = '历年收支趋势';
    const yrItems = [...years].reverse().map((y) => {
      let inc = 0, exp = 0;
      for (let m = 1; m <= 12; m += 1) {
        const g = byMonthKey.get(`${y}-${String(m).padStart(2, '0')}`);
        if (g) { inc += g.incomeCents || 0; exp += g.expenseCents || 0; }
      }
      return { key: String(y), label: `${y}`, incomeCents: inc, expenseCents: exp, netCents: inc - exp };
    });
    trendBody = (ovChartMode === 'curve' && yrItems.length >= 2)
      ? dualTrendCurveChart(yrItems, {
          labelFn: (it) => it.key,
          masked,
          tipFn: (it) => `${it.key}年 · 收 ${money(it.incomeCents)} · 支 ${money(it.expenseCents)} · 净 ${money(it.netCents, { sign: true })}`,
          onSelectFn: (it) => `window.OBB.app.jmOvSetYear(${Number(it.key)})`,
          ariaLabel: '历年收支平滑趋势曲线',
        })
      : renderDualBarSvg(yrItems, (it) => it.key, {
          masked,
          onSelectFn: (it) => `window.OBB.app.jmOvSetYear(${Number(it.key)})`,
        });
  } else {
    const months12 = Array.from({ length: 12 }, (_, i) => {
      const k = `${ovYear}-${String(i + 1).padStart(2, '0')}`;
      const g = byMonthKey.get(k) || { incomeCents: 0, expenseCents: 0, netCents: 0 };
      return { m: i + 1, label: `${i + 1}月`, incomeCents: g.incomeCents || 0, expenseCents: g.expenseCents || 0, netCents: g.netCents ?? ((g.incomeCents || 0) - (g.expenseCents || 0)) };
    });
    trendTitle = fiscalAnnual ? `月度收支趋势（上方按 FY${ovYear}）` : '月度收支趋势';
    const actIdx = ovMonth > 0 ? ovMonth - 1 : -1;
    trendBody = ovChartMode === 'bar'
      ? renderDualBarSvg(months12, (it) => `${it.m}月`, {
          activeIndex: actIdx,
          masked,
          onSelectFn: (it) => `window.OBB.app.jmOvSetMonth(${it.m})`,
        })
      : dualTrendCurveChart(months12, {
          labelFn: (it) => `${it.m}月`,
          activeIndex: actIdx,
          masked,
          tipFn: (it) => `${ovYear}年${it.m}月 · 收 ${money(it.incomeCents)} · 支 ${money(it.expenseCents)} · 净 ${money(it.netCents, { sign: true })}`,
          onSelectFn: (it) => `window.OBB.app.jmOvSetMonth(${it.m})`,
          ariaLabel: `${ovYear}年月度收支平滑曲线`,
        });

    if (ovMonth > 0) {
      const sel = months12[ovMonth - 1];
      monthFocusHtml = `
        <div class="jm-ov-focus-strip">
          <div class="jm-ov-focus-meta">
            <strong>${ovYear}年${ovMonth}月</strong>
            <span class="num">收 <em style="color:var(--income-text);">${money(sel.incomeCents)}</em> · 支 <em style="color:var(--expense-text);">${money(sel.expenseCents)}</em></span>
          </div>
          <div class="jm-ov-focus-acts">
            <button type="button" class="jm-mini-pill" onclick="window.OBB.app.jmOvSetMonth(0)">看全年</button>
            <button type="button" class="jm-mini-pill is-primary" onclick="window.OBB.app.jmLogJumpEntries({ year: ${ovYear}, month: ${ovMonth}, type: 'all' })">看明细 ${icons.render('chevron-right', 12)}</button>
          </div>
        </div>`;
    }
    const activeMonthsList = months12.filter((it) => it.incomeCents || it.expenseCents).reverse();
    if (activeMonthsList.length) {
      monthlyFoldHtml = `
        <details class="jm-inline-fold">
          <summary><span>按月明细速览（${activeMonthsList.length} 个活跃月）</span><span class="jm-fold-ico">${icons.render('chevron-down', 14)}</span></summary>
          <div class="jm-inline-fold-body">
            ${activeMonthsList.map((it) => `
              <button type="button" class="jm-month-mini-row${ovMonth === it.m ? ' is-active' : ''}" onclick="window.OBB.app.jmLogJumpEntries({ year: ${ovYear}, month: ${it.m}, type: 'all' })">
                <span class="jm-month-mini-m">${it.m}月</span>
                <span class="jm-month-mini-io num">收 ${money(it.incomeCents)} · 支 ${money(it.expenseCents)}</span>
                <strong class="num" style="color:${it.netCents >= 0 ? 'var(--income-text)' : 'var(--expense-text)'};">${money(it.netCents, { sign: true })}</strong>
                <span class="jm-tx-chev" aria-hidden="true">${icons.render('chevron-right', 13)}</span>
              </button>`).join('')}
          </div>
        </details>`;
    }
  }

  const baseY = ovYear > 0 ? ovYear : (years[0] || Number(today().slice(0, 4)));
  const threeYears = [baseY, baseY - 1, baseY - 2].map((y) => {
    let inc = 0, exp = 0;
    const points = [];
    for (let m = 1; m <= 12; m += 1) {
      const g = byMonthKey.get(`${y}-${String(m).padStart(2, '0')}`);
      const gi = g?.incomeCents || 0, ge = g?.expenseCents || 0;
      inc += gi; exp += ge;
      points.push(gi - ge);
    }
    return { year: y, incomeCents: inc, expenseCents: exp, netCents: inc - exp, points };
  });

  const threeYearSvg = multiSeriesCurveChart(threeYears, {
    masked,
    activeMonth: ovMonth,
    onSelectMonth: ovYear > 0 ? (m) => `window.OBB.app.jmOvSetMonth(${m})` : null,
    tipFn: (idx) => `${idx + 1}月 · ${threeYears.map((s) => `${s.year}: ${money(s.points[idx], { sign: true })}`).join(' · ')}`,
    ariaLabel: `三年月度利润对比曲线（${baseY}/${baseY - 1}/${baseY - 2}）`,
  });

  const flowSum = curIncome + curExpense;
  const incPct = flowSum > 0 ? Math.max(4, Math.min(96, Math.round((curIncome / flowSum) * 100))) : 50;
  const eyeIcon = icons.render(masked ? 'eye-off' : 'eye', 18);
  const cmpBadge = cmp.text
    ? `<span class="jm-delta-pill is-${cmp.dir}">${cmp.dir === 'up' ? icons.render('arrow-up', 12) : cmp.dir === 'down' ? icons.render('arrow-down', 12) : ''}<span>${esc(cmp.text)}</span></span>`
    : '';

  box.innerHTML = `
    <div class="jm-period-bar-row">
      <div class="jm-period-strip jm-hscroll">
        <button type="button" class="jm-chip ${ovYear === 0 ? 'active' : ''}" onclick="window.OBB.app.jmOvSetAll()">累计</button>
        <select class="mf-input jm-period-year" id="jm-ov-year-sel" aria-label="总览年份" onchange="window.OBB.app.jmOvSetYear(this.value)">
          ${years.map((y) => `<option value="${y}" ${ovYear === y ? 'selected' : ''}>${y}</option>`).join('')}
        </select>
        ${ovYear > 0 ? '<span class="jm-period-divider" aria-hidden="true"></span>' : ''}
        ${ovYear > 0 ? `<button type="button" class="jm-chip ${ovMonth === 0 ? 'active' : ''}" onclick="window.OBB.app.jmOvSetMonth(0)">全年</button>` : ''}
        ${ovYear > 0 ? monthsWithData.map((m) => `<button type="button" class="jm-chip ${ovMonth === m ? 'active' : ''}" onclick="window.OBB.app.jmOvSetMonth(${m})">${m}月</button>`).join('') : ''}
      </div>
      <button type="button" id="jm-ov-mask-btn" class="jm-eye-circle" onclick="window.OBB.app.jmOvToggleMask()" title="${masked ? '显示金额' : '隐藏金额'}" aria-label="${masked ? '显示金额' : '隐藏金额'}">${eyeIcon}</button>
    </div>

    <div class="jm-ov-hero-card${curNet < 0 ? ' is-loss' : ''}">
      <div class="jm-ov-hero-top">
        <span class="jm-ov-flat-label">${esc(periodTitle)} · 净利润</span>
        ${cmpBadge}
      </div>
      <div class="jm-ov-flat-val num" style="color:${curNet >= 0 ? 'var(--income-text)' : 'var(--expense-text)'};">${money(curNet, { sign: true })}</div>
      ${flowSum > 0 && !masked ? `<div class="jm-ratio-track"><div class="jm-ratio-in" style="width:${incPct}%;"></div><div class="jm-ratio-out" style="width:${100 - incPct}%;"></div></div>` : ''}
      <div class="jm-ov-duo">
        <button type="button" class="jm-ov-metric-card" onclick="window.OBB.app.jmLogJumpEntries({ year: ${ovYear}, month: ${ovMonth}, type: 'income' })">
          <div class="jm-ov-metric-k"><span class="jm-tone-dot is-inc"></span><span>收入</span><span class="jm-tx-chev" aria-hidden="true">${icons.render('chevron-right', 13)}</span></div>
          <div class="num jm-ov-metric-v" style="color:var(--income-text);">${money(curIncome)}</div>
        </button>
        <button type="button" class="jm-ov-metric-card" onclick="window.OBB.app.jmLogJumpEntries({ year: ${ovYear}, month: ${ovMonth}, type: 'expense' })">
          <div class="jm-ov-metric-k"><span class="jm-tone-dot is-exp"></span><span>支出</span><span class="jm-tx-chev" aria-hidden="true">${icons.render('chevron-right', 13)}</span></div>
          <div class="num jm-ov-metric-v" style="color:var(--expense-text);">${money(curExpense)}</div>
        </button>
      </div>
    </div>

    <section class="jm-report-card">
      <div class="jm-report-head">
        <div>
          <div class="jm-report-title">${esc(trendTitle)}</div>
          <div class="jm-chart-legend">
            <span><i class="jm-tone-dot is-inc"></i>收入</span>
            <span><i class="jm-tone-dot is-exp"></i>支出</span>
          </div>
        </div>
        <div class="jm-seg-switch" role="tablist" aria-label="图表形态">
          <button type="button" role="tab" class="jm-seg-opt${ovChartMode === 'curve' ? ' active' : ''}" onclick="window.OBB.app.jmOvSetChartMode('curve')" aria-label="曲线图">${icons.render('trend-up', 13)} 曲线</button>
          <button type="button" role="tab" class="jm-seg-opt${ovChartMode === 'bar' ? ' active' : ''}" onclick="window.OBB.app.jmOvSetChartMode('bar')" aria-label="柱状图">${icons.render('bar-chart', 13)} 柱状</button>
        </div>
      </div>
      <div class="jm-chart-stage">${flowSum > 0 || curNet !== 0 || threeYears.some((r) => r.incomeCents || r.expenseCents) ? trendBody : emptyHtml({ icon: 'bar-chart', title: '记下第一笔后这里会出走势' })}</div>
      ${monthFocusHtml}
      ${monthlyFoldHtml}
    </section>

    <section class="jm-report-card">
      <div class="jm-report-head">
        <div class="jm-report-title">${fiscalAnnual ? '日历年' : ''}三年对比</div>
        <div class="jm-chart-legend">
          <span><i class="jm-tone-dot is-inc"></i>${baseY}</span>
          <span><i class="jm-tone-dot is-tax"></i>${baseY - 1}</span>
          <span><i class="jm-tone-dot is-neu"></i>${baseY - 2}</span>
        </div>
      </div>
      <div class="jm-chart-stage">${threeYears.some((r) => r.incomeCents || r.expenseCents) ? threeYearSvg : emptyHtml({ icon: 'bar-chart', title: '还没有可对比的年份' })}</div>
      <div class="jm-year-list">
        ${threeYears.map((row, idx) => `<div class="jm-year-row${idx === 0 ? ' is-current' : ''}">
          <div class="jm-year-left">
            <span class="jm-tone-dot ${idx === 0 ? 'is-inc' : idx === 1 ? 'is-tax' : 'is-neu'}"></span>
            <strong>${row.year} 年</strong>
          </div>
          <span class="num jm-year-io">收 ${money(row.incomeCents)} · 支 ${money(row.expenseCents)}</span>
          <strong class="num jm-year-net" style="color:${row.netCents >= 0 ? 'var(--income-text)' : 'var(--expense-text)'};">${money(row.netCents, { sign: true })}</strong>
        </div>`).join('')}
      </div>
    </section>

    <div class="jm-ov-links">
      <button type="button" class="jm-ov-link-card" onclick="window.OBB.app.openAccountBalancesModal()">
        <span class="jm-ov-link-ico is-inc">${icons.render('wallet', 18)}</span>
        <span class="jm-ov-link-lbl">账户余额</span>
      </button>
      <button type="button" class="jm-ov-link-card" onclick="window.OBB.app.openAssetsModal()">
        <span class="jm-ov-link-ico is-tax">${icons.render('briefcase', 18)}</span>
        <span class="jm-ov-link-lbl">固定资产</span>
      </button>
      <button type="button" class="jm-ov-link-card" onclick="window.OBB.app.openRecurringModal('recurring_entry')">
        <span class="jm-ov-link-ico is-neu">${icons.render('calendar', 18)}</span>
        <span class="jm-ov-link-lbl">固定收支</span>
      </button>
    </div>`;
}

export function openAccountBalancesModal() {
  let accounts = [];
  try {
    accounts = (rpc('ledger.accountBalances', { bookId: wb.book }).accounts || []).filter((a) => !a.archived);
  } catch { /* ignore */ }
  const assets = accounts.filter((a) => a.kind === 'asset' && String(a.code || '').startsWith('1'));
  const liabs = accounts.filter((a) => a.kind === 'liability');
  const rowHtml = (a) => `<div class="m-cell">
    <div class="m-cell-body">
      <span class="m-cell-label">${esc(acctName(a.code, a.name))}</span>
      <span class="m-cell-sub mono">#${esc(a.code)}</span>
    </div>
    <strong class="num" style="font-size:var(--fs-md);color:${(a.balanceCents || 0) < 0 ? 'var(--expense-text)' : 'var(--text-primary)'};">${fmt(a.balanceCents || 0, { sign: (a.balanceCents || 0) < 0 })}</strong>
  </div>`;
  modal('obb-acct-balances', `
    <div class="m-sheet-nav">
      <span></span>
      <span class="m-nav-title">账户余额一览</span>
      <button type="button" class="m-nav-act is-close" onclick="window.OBB.app.closeModal('obb-acct-balances')" aria-label="关闭">${icons.render('close', 18)}</button>
    </div>
    <div class="m-section-foot" style="padding:0 var(--space-1);">实时汇总银行存款、备用现金、应收款与信用卡/税款负债余额。</div>
    <div class="m-section">
      <div class="m-section-label">资金与资产账户</div>
      <div class="m-group">${assets.length ? assets.map(rowHtml).join('') : '<div class="m-cell"><span class="m-cell-sub">暂无资产账户记录</span></div>'}</div>
    </div>
    <div class="m-section">
      <div class="m-section-label">信用卡与负债账户</div>
      <div class="m-group">${liabs.length ? liabs.map(rowHtml).join('') : '<div class="m-cell"><span class="m-cell-sub">暂无负债余额</span></div>'}</div>
    </div>
    <div class="jm-detail-actions" style="border-top:none;padding-top:var(--space-1);margin-top:var(--space-1);">
      <button type="button" class="btn btn-secondary btn-sm" onclick="window.OBB.app.closeModal('obb-acct-balances'); window.OBB.manual.open('expense', { bookKind: 'loan' })">记借贷/往来</button>
      <button type="button" class="btn btn-primary btn-sm" onclick="window.OBB.app.closeModal('obb-acct-balances'); window.OBB.manual.open('expense')">手工记一笔</button>
    </div>`, '540px');
}

export const jmLogOverviewActions = {
  openAccountBalancesModal,
  jmOvSetAll() { ovYear = 0; ovMonth = 0; renderLogOverview(); },
  jmOvSetYear(y) { ovYear = Number(y) || Number(today().slice(0, 4)); ovMonth = 0; renderLogOverview(); },
  jmOvSetMonth(m) { ovMonth = Number(m) || 0; renderLogOverview(); },
  jmOvSetChartMode(mode) { ovChartMode = mode === 'bar' ? 'bar' : 'curve'; renderLogOverview(); },
  jmOvToggleMask() {
    ovMask = !isMasked();
    try { localStorage.setItem(MASK_KEY, ovMask ? '1' : '0'); } catch { /* ignore */ }
    renderLogOverview();
  },
};
