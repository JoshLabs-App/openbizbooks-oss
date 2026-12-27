// 用途：原生 App 风格「记账 · 分类」视图（期间筹码、三列汇总卡、环形分类占比图、分组卡片占比条与点击下钻明细）。

import { emptyHtml } from './ui-empty.mjs';
import { donutRingSvg, fmtShort } from './charts.mjs';
import { wb, icons, $, esc, today, fmt, tool, acctName } from './wb-state.mjs';

let catYear = Number(today().slice(0, 4));
let catMonth = Number(today().slice(5, 7));
let catYearBook = null;

const EXP_PALETTE = ['var(--expense-solid)', 'var(--locked-solid)', 'var(--tax-solid)', 'var(--primary)', 'var(--chart-neutral)'];
const INC_PALETTE = ['var(--income-solid)', 'var(--primary)', 'var(--tax-solid)', 'var(--locked-solid)', 'var(--chart-neutral)'];

function monthRange(year, month) {
  if (!year) return { date_from: '1990-01-01', date_to: '2099-12-31' };
  if (!month) return { date_from: `${year}-01-01`, date_to: `${year}-12-31` };
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const mm = String(month).padStart(2, '0');
  return { date_from: `${year}-${mm}-01`, date_to: `${year}-${mm}-${String(lastDay).padStart(2, '0')}` };
}

export function renderLogCategories() {
  const box = $('jm-log-categories-pane');
  if (!box || !wb.manifest) return;

  let allMonths = { groups: [] };
  try { allMonths = tool('query_ledger', { scope: 'transactions', group_by: 'month', status: 'posted', limit: 400 }); } catch { /* ignore */ }
  const todayStr = today();
  const curY = Number(todayStr.slice(0, 4));
  const curM = Number(todayStr.slice(5, 7));
  if (catYearBook !== wb.book) {
    catYearBook = wb.book;
    catYear = curY;
    catMonth = curM;
  }
  const years = [...new Set([curY, ...(catYear > 0 ? [catYear] : []), ...(allMonths.groups || []).map((g) => Number(String(g.key || '').slice(0, 4))).filter((y) => y >= 1990)])].sort((a, b) => b - a);
  if (catYear > 0 && !years.includes(catYear)) catYear = years[0] || curY;

  const monthsWithData = catYear === 0 ? [] : [...new Set([
    ...(catYear === curY ? [curM] : []),
    ...(allMonths.groups || [])
      .filter((g) => String(g.key || '').startsWith(`${catYear}-`) && (g.incomeCents || g.expenseCents || g.count))
      .map((g) => Number(String(g.key || '').slice(5, 7)))
      .filter((m) => m >= 1 && m <= 12),
  ])].sort((a, b) => b - a);
  if (catMonth > 0 && !monthsWithData.includes(catMonth)) catMonth = 0;

  const range = monthRange(catYear, catMonth);
  let res = { groups: [], totals: { incomeCents: 0, expenseCents: 0, netCents: 0 } };
  try {
    res = tool('query_ledger', { scope: 'transactions', group_by: 'category', status: 'posted', ...range, limit: 200 });
  } catch { /* ignore */ }

  const groups = res.groups || [];
  const expGroups = groups.filter((g) => (g.expenseCents || 0) > 0).sort((a, b) => (b.expenseCents || 0) - (a.expenseCents || 0));
  const incGroups = groups.filter((g) => (g.incomeCents || 0) > 0).sort((a, b) => (b.incomeCents || 0) - (a.incomeCents || 0));
  const totInc = res.totals?.incomeCents || incGroups.reduce((s, g) => s + (g.incomeCents || 0), 0);
  const totExp = res.totals?.expenseCents || expGroups.reduce((s, g) => s + (g.expenseCents || 0), 0);
  const totNet = res.totals?.netCents ?? (totInc - totExp);
  const periodLabel = catYear === 0 ? '全部年度' : (catMonth > 0 ? `${catYear} 年 ${catMonth} 月` : `${catYear} 全年`);

  const renderSection = (title, list, totalCents, kind) => {
    const isInc = kind === 'income';
    const valKey = isInc ? 'incomeCents' : 'expenseCents';
    const palette = isInc ? INC_PALETTE : EXP_PALETTE;
    const textCol = isInc ? 'var(--income-text)' : 'var(--expense-text)';
    const maxV = Math.max(1, ...list.map((g) => g[valKey] || 0));
    const safeTot = Math.max(1, totalCents);

    let donutCard = '';
    if (list.length) {
      const top = list.slice(0, 4).map((g, i) => ({
        label: acctName(g.key, g.label),
        cents: g[valKey] || 0,
        colorVar: palette[i % palette.length],
      }));
      const restCents = list.slice(4).reduce((s, g) => s + (g[valKey] || 0), 0);
      if (restCents > 0) top.push({ label: '其他分类', cents: restCents, colorVar: palette[4] });
      donutCard = `
        <div class="jm-cat-donut-card">
          <div class="jm-cat-donut-svg">
            ${donutRingSvg(top, {
              centerLabel: isInc ? '总收入' : '总支出',
              centerValue: fmtShort(totalCents),
              size: 120,
              ariaLabel: `${title}环形占比图`,
            })}
          </div>
          <div class="jm-cat-donut-legend">
            ${top.map((seg) => {
              const pct = Math.max(1, Math.round((seg.cents / safeTot) * 100));
              return `<div class="jm-cat-leg-row">
                <span class="jm-tone-dot" style="background:${seg.colorVar};"></span>
                <span class="jm-cat-leg-lbl">${esc(seg.label)}</span>
                <span class="jm-cat-leg-pct num">${pct}%</span>
              </div>`;
            }).join('')}
          </div>
        </div>`;
    }

    return `
      <section class="jm-cat-section-wrap">
        <div class="jm-month-hdr">
          <span>${esc(title)}</span>
          <span class="num">${list.length} 类 · ${fmt(totalCents)}</span>
        </div>
        ${donutCard}
        ${list.length ? `<div class="jm-grouped-card">${list.map((g, idx) => {
          const v = g[valKey] || 0;
          const barW = Math.max(4, Math.min(100, Math.round((v / maxV) * 100)));
          const sharePct = Math.max(1, Math.round((v / safeTot) * 100));
          const colorVar = palette[Math.min(idx, palette.length - 1)];
          const label = acctName(g.key, g.label);
          const drillPayload = JSON.stringify({ code: g.key, name: g.label, date_from: range.date_from, date_to: range.date_to });
          return `<div class="jm-cat-row" onclick="window.OBB.app.jmCatDrill(${esc(drillPayload)})">
            <span class="jm-cat-dot-badge" style="background:${colorVar};"></span>
            <div class="jm-cat-row-body">
              <div class="jm-cat-row-top">
                <span class="jm-cat-row-name">${esc(label)}</span>
                <span class="jm-cat-row-meta num">${sharePct}% · ${g.count || 0} 笔</span>
              </div>
              <div class="jm-cat-bar-track"><div class="jm-cat-bar-fill" style="width:${barW}%;background:${colorVar};"></div></div>
            </div>
            <div class="jm-cat-row-right">
              <strong class="num" style="color:${textCol};">${fmt(isInc ? v : -v, { sign: true })}</strong>
              <span class="jm-tx-chev" aria-hidden="true">${icons.render('chevron-right', 13)}</span>
            </div>
          </div>`;
        }).join('')}</div>` : `<div class="jm-grouped-card">${emptyHtml({ icon: 'bar-chart', title: `这段时间没有${isInc ? '收入' : '支出'}分类` })}</div>`}
      </section>`;
  };

  const isMonth = catYear > 0 && catMonth > 0;
  const flowSum = totInc + totExp;
  const incPct = flowSum > 0 ? Math.max(4, Math.min(96, Math.round((totInc / flowSum) * 100))) : 50;

  box.innerHTML = `
    <div class="jm-period-strip jm-hscroll">
      <select class="mf-input jm-period-year" id="jm-cat-year-sel" aria-label="分类统计年份" onchange="window.OBB.app.jmCatSetYear(this.value)">
        <option value="0" ${catYear === 0 ? 'selected' : ''}>全部</option>
        ${years.map((y) => `<option value="${y}" ${catYear === y ? 'selected' : ''}>${y}</option>`).join('')}
      </select>
      <span class="jm-period-divider" aria-hidden="true"></span>
      ${catYear > 0 ? `<button type="button" class="jm-chip ${catMonth === 0 ? 'active' : ''}" onclick="window.OBB.app.jmCatSetMonth(0)">全年</button>` : ''}
      ${monthsWithData.map((m) => `<button type="button" class="jm-chip ${catMonth === m ? 'active' : ''}" onclick="window.OBB.app.jmCatSetMonth(${m})">${m}月</button>`).join('')}
    </div>

    <div class="jm-log-summary">
      <div class="jm-log-sum-head">
        <span class="jm-log-sum-title">${esc(periodLabel)}</span>
        <span class="jm-log-sum-count">${expGroups.length + incGroups.length} 类</span>
      </div>
      <div class="jm-log-sum-grid">
        <div class="jm-log-sum-col is-static"><span class="jm-log-sum-k">${isMonth ? '月收入' : '年收入'}</span><strong class="jm-log-sum-v num" style="color:var(--income-text);">${fmt(totInc)}</strong></div>
        <div class="jm-log-sum-col is-static"><span class="jm-log-sum-k">${isMonth ? '月支出' : '年支出'}</span><strong class="jm-log-sum-v num" style="color:var(--expense-text);">${fmt(totExp)}</strong></div>
        <div class="jm-log-sum-col is-static"><span class="jm-log-sum-k">${isMonth ? '月结余' : '年结余'}</span><strong class="jm-log-sum-v num" style="color:${totNet >= 0 ? 'var(--income-text)' : 'var(--expense-text)'};">${fmt(totNet, { sign: true })}</strong></div>
      </div>
      ${flowSum > 0 ? `<div class="jm-ratio-track"><div class="jm-ratio-in" style="width:${incPct}%;"></div><div class="jm-ratio-out" style="width:${100 - incPct}%;"></div></div>` : ''}
    </div>

    ${renderSection('支出分类', expGroups, totExp, 'expense')}
    ${renderSection('收入分类', incGroups, totInc, 'income')}`;

  const fitSumVals = () => {
    const els = [...(box.querySelectorAll?.('.jm-log-sum-v') || [])];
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

export const jmLogCategoriesActions = {
  jmCatSetYear(y) { catYearBook = wb.book; catYear = Number(y); catMonth = 0; renderLogCategories(); },
  jmCatSetMonth(m) { catYearBook = wb.book; catMonth = Number(m) || 0; renderLogCategories(); },
  jmCatDrill(arg) {
    window.OBB.app.jmLogSwitchSubTab('entries');
    window.OBB.app.drill('category', arg);
  },
};
