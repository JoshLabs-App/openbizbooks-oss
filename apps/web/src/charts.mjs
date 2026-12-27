// 用途：零依赖离线 SVG/HTML 数据图表组件（单调三次样条平滑曲线、渐变面积图、双系列趋势曲线、环形分类图、月度柱状图与横条）。
// Dependency-free SVG / HTML charts for the owner dashboard (offline, 0 external requests).
// Red line 1: every value drawn here is an integer-cent figure the kernel already computed.
// This file only maps values to pixels (ratios for layout) and formats them for display.

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

let gradSeq = 0;
const nextGradId = (prefix) => `obb-g-${prefix}-${(gradSeq += 1)}`;

/** Compact axis label: $7.1k, $12k, $1.2M, -$300. Display only. */
export function fmtShort(cents) {
  const neg = cents < 0;
  const d = Math.abs(cents) / 100;
  const s = d >= 1e6 ? `${(d / 1e6).toFixed(d >= 1e7 ? 0 : 1)}M` : d >= 1e3 ? `${(d / 1e3).toFixed(d >= 1e4 ? 0 : 1)}k` : `${Math.round(d)}`;
  return `${neg ? '-' : ''}$${s.replace(/\.0(?=[kM])/, '')}`;
}

/** 3–5 "nice" gridline values covering [lo, hi] (cents). */
export function niceTicks(lo, hi, count = 4) {
  if (lo === hi) { hi = lo + 10000; lo = Math.min(lo, 0); }
  const span = hi - lo;
  const raw = span / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => span / s <= count) || 10 * mag;
  const start = Math.floor(lo / step) * step;
  const ticks = [];
  for (let v = start; v <= hi + step * 0.001; v += step) ticks.push(Math.round(v));
  if (ticks[ticks.length - 1] < hi) ticks.push(ticks[ticks.length - 1] + step);
  return ticks;
}

/**
 * Monotone cubic Hermite spline (Fritsch-Carlson) for smooth, overshoot-free financial curves.
 * @param {Array<[number, number]>} pts - sorted [x, y] pixel coordinates
 */
export function smoothPath(pts) {
  const n = pts?.length || 0;
  if (!n) return '';
  if (n === 1) return `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
  if (n === 2) return `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}L${pts[1][0].toFixed(1)},${pts[1][1].toFixed(1)}`;

  const dx = new Array(n - 1);
  const dy = new Array(n - 1);
  const m = new Array(n - 1);
  for (let i = 0; i < n - 1; i += 1) {
    dx[i] = Math.max(0.001, pts[i + 1][0] - pts[i][0]);
    dy[i] = pts[i + 1][1] - pts[i][1];
    m[i] = dy[i] / dx[i];
  }

  const t = new Array(n);
  t[0] = m[0];
  t[n - 1] = m[n - 2];
  for (let i = 1; i < n - 1; i += 1) {
    if (m[i - 1] * m[i] <= 0) {
      t[i] = 0;
    } else {
      const w1 = dx[i - 1] + 2 * dx[i];
      const w2 = 2 * dx[i - 1] + dx[i];
      t[i] = (w1 + w2) / (w1 / m[i - 1] + w2 / m[i]);
    }
  }

  // Clamp tangents to preserve monotonicity (no dip below zero on flat runs)
  for (let i = 0; i < n - 1; i += 1) {
    if (Math.abs(m[i]) < 1e-6) {
      t[i] = 0;
      t[i + 1] = 0;
    } else {
      const a = t[i] / m[i];
      const b = t[i + 1] / m[i];
      const s = a * a + b * b;
      if (s > 9) {
        const tau = 3 / Math.sqrt(s);
        t[i] = tau * a * m[i];
        t[i + 1] = tau * b * m[i];
      }
    }
  }

  let d = `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
  for (let i = 0; i < n - 1; i += 1) {
    const h = dx[i] / 3;
    const c1x = pts[i][0] + h;
    const c1y = pts[i][1] + t[i] * h;
    const c2x = pts[i + 1][0] - h;
    const c2y = pts[i + 1][1] - t[i + 1] * h;
    d += `C${c1x.toFixed(1)},${c1y.toFixed(1)} ${c2x.toFixed(1)},${c2y.toFixed(1)} ${pts[i + 1][0].toFixed(1)},${pts[i + 1][1].toFixed(1)}`;
  }
  return d;
}

/** Closed area path beneath a smooth monotone curve down to baselineY. */
export function smoothAreaPath(pts, baselineY) {
  if (!pts || pts.length < 2) return '';
  const line = smoothPath(pts);
  const first = pts[0];
  const last = pts[pts.length - 1];
  return `${line}L${last[0].toFixed(1)},${baselineY.toFixed(1)}L${first[0].toFixed(1)},${baselineY.toFixed(1)}Z`;
}

function areaGradientDef(id, colorVar, topOp = 0.22, botOp = 0.01) {
  return `<linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0%" stop-color="${colorVar}" stop-opacity="${topOp}"/>
    <stop offset="100%" stop-color="${colorVar}" stop-opacity="${botOp}"/>
  </linearGradient>`;
}

const md = (iso) => `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}`;

/**
 * Cash line: smooth monotone actual history + soft gradient fill + smooth dashed projection.
 * @param {{history:{date,cashCents}[], forecast:{date,projectedCashCents}[], forecastLow?:{date}}} s
 */
export function cashLineChart(s, width, fmt) {
  const pts = [
    ...s.history.map((p) => ({ date: p.date, v: p.cashCents, f: false })),
    ...s.forecast.map((p) => ({ date: p.date, v: p.projectedCashCents, f: true })),
  ];
  const W = Math.max(280, width), H = 204, L = 48, R = 14, T = 16, B = 28;
  const vals = pts.map((p) => p.v);
  const ticks = niceTicks(Math.min(...vals), Math.max(...vals), 3);
  const y0 = ticks[0], y1 = ticks[ticks.length - 1];
  const x = (i) => L + (i * (W - L - R)) / Math.max(1, pts.length - 1);
  const y = (v) => T + ((y1 - v) * (H - T - B)) / (y1 - y0 || 1);
  const ti = Math.max(0, s.history.length - 1);

  const histCoords = pts.slice(0, ti + 1).map((p, j) => [x(j), y(p.v)]);
  const fcstCoords = pts.slice(ti).map((p, j) => [x(ti + j), y(p.v)]);
  const gradId = nextGradId('cash');
  const lowIdx = s.forecastLow ? pts.findIndex((p) => p.f && p.date === s.forecastLow.date) : -1;
  const band = (W - L - R) / Math.max(1, pts.length - 1);

  const grid = ticks.map((t) => `
    <line x1="${L}" x2="${W - R}" y1="${y(t).toFixed(1)}" y2="${y(t).toFixed(1)}" class="ch-grid${t === 0 ? ' ch-zero' : ''}"/>
    <text x="${L - 8}" y="${(y(t) + 3.5).toFixed(1)}" class="ch-axis" text-anchor="end">${fmtShort(t)}</text>`).join('');

  const labelIdx = [...new Set([0, Math.round(ti / 2), ti, ti + Math.round((pts.length - 1 - ti) / 2), pts.length - 1])]
    .filter((i) => i >= 0 && i < pts.length);
  const xLabels = labelIdx.map((i) => `<text x="${x(i).toFixed(1)}" y="${H - 8}" class="ch-axis" text-anchor="${i === 0 ? 'start' : i === pts.length - 1 ? 'end' : 'middle'}">${i === ti ? '今天' : md(pts[i].date)}</text>`).join('');

  const hits = pts.map((p, i) => `<rect class="ch-hit" x="${(x(i) - band / 2).toFixed(1)}" y="${T}" width="${band.toFixed(1)}" height="${H - T - B}"
    data-tip="${esc(`${p.date}${p.f ? ' · 预计' : ''}：${fmt(p.v)}`)}"/>`).join('');

  return `
  <svg class="ch" viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;" role="img" aria-label="现金走势：过去 13 周与未来 13 周预计">
    <defs>${areaGradientDef(gradId, 'var(--chart-line)', 0.22, 0.01)}</defs>
    ${grid}
    <line x1="${x(ti).toFixed(1)}" x2="${x(ti).toFixed(1)}" y1="${T}" y2="${H - B}" class="ch-today"/>
    ${histCoords.length >= 2 ? `<path d="${smoothAreaPath(histCoords, H - B)}" fill="url(#${gradId})"/>` : ''}
    <path d="${smoothPath(histCoords)}" class="ch-line"/>
    ${fcstCoords.length >= 2 ? `<path d="${smoothPath(fcstCoords)}" class="ch-line ch-dashed"/>` : ''}
    <circle cx="${x(ti).toFixed(1)}" cy="${y(pts[ti].v).toFixed(1)}" r="7.5" fill="var(--chart-line)" fill-opacity="0.18"/>
    <circle cx="${x(ti).toFixed(1)}" cy="${y(pts[ti].v).toFixed(1)}" r="4" class="ch-dot"/>
    ${lowIdx > 0 ? `<circle cx="${x(lowIdx).toFixed(1)}" cy="${y(pts[lowIdx].v).toFixed(1)}" r="4" class="ch-dot ch-dot-low"/>
      <text x="${(x(lowIdx) > W - 92 ? x(lowIdx) - 8 : x(lowIdx) + 8).toFixed(1)}" y="${Math.max(T + 10, y(pts[lowIdx].v) - 8).toFixed(1)}" class="ch-label" text-anchor="${x(lowIdx) > W - 92 ? 'end' : 'start'}">最低 ${fmtShort(pts[lowIdx].v)}</text>` : ''}
    ${hits}
    ${xLabels}
  </svg>`;
}

/**
 * Smooth dual-series monotone spline chart (Income green + Expense red) with soft vertical gradients,
 * active-slot focus ring & tap-to-select callback.
 */
export function dualTrendCurveChart(items, {
  labelFn = (it) => String(it.label ?? ''),
  activeIndex = -1,
  onSelectFn = null,
  tipFn = null,
  masked = false,
  ariaLabel = '收支平滑趋势曲线',
} = {}) {
  const n = items?.length || 0;
  if (!n) return '';
  const W = 560, H = 186, L = 46, R = 14, T = 16, B = 28;
  const maxVal = Math.max(100, ...items.flatMap((x) => [Math.max(0, x.incomeCents || 0), Math.max(0, x.expenseCents || 0)]));
  const ticks = niceTicks(0, maxVal, 3);
  const y1 = ticks[ticks.length - 1] || 100;
  const plotW = W - L - R, plotH = H - T - B;
  const xOf = (i) => (n === 1 ? L + plotW / 2 : L + (plotW * i) / (n - 1));
  const yOf = (v) => T + plotH - ((Math.max(0, v) / y1) * plotH);
  const baseY = T + plotH;

  const incPts = items.map((it, i) => [xOf(i), yOf(it.incomeCents || 0)]);
  const expPts = items.map((it, i) => [xOf(i), yOf(it.expenseCents || 0)]);
  const incGrad = nextGradId('inc');
  const expGrad = nextGradId('exp');

  const grid = ticks.map((t) => `
    <line x1="${L}" x2="${W - R}" y1="${yOf(t).toFixed(1)}" y2="${yOf(t).toFixed(1)}" class="ch-grid${t === 0 ? ' ch-zero' : ''}"/>
    <text x="${L - 7}" y="${(yOf(t) + 3.5).toFixed(1)}" class="ch-axis" text-anchor="end">${masked ? '••' : fmtShort(t)}</text>`).join('');

  const slotW = plotW / Math.max(1, n);
  const activeGuide = activeIndex >= 0 && activeIndex < n
    ? `<line x1="${xOf(activeIndex).toFixed(1)}" x2="${xOf(activeIndex).toFixed(1)}" y1="${T}" y2="${baseY}" class="ch-active-guide"/>`
    : '';

  const dots = items.map((it, i) => {
    const isAct = i === activeIndex;
    const hasData = (it.incomeCents || 0) > 0 || (it.expenseCents || 0) > 0;
    if (!isAct && n > 6 && !hasData) return '';
    const r = isAct ? 4.5 : (n <= 6 ? 3.5 : 2.6);
    const halo = isAct
      ? `<circle cx="${incPts[i][0].toFixed(1)}" cy="${incPts[i][1].toFixed(1)}" r="8.5" fill="var(--income-solid)" fill-opacity="0.18"/>
         <circle cx="${expPts[i][0].toFixed(1)}" cy="${expPts[i][1].toFixed(1)}" r="8.5" fill="var(--expense-solid)" fill-opacity="0.18"/>`
      : '';
    return `${halo}
      ${(it.incomeCents || 0) > 0 || isAct ? `<circle cx="${incPts[i][0].toFixed(1)}" cy="${incPts[i][1].toFixed(1)}" r="${r}" fill="var(--income-solid)" stroke="var(--bg-surface)" stroke-width="2"/>` : ''}
      ${(it.expenseCents || 0) > 0 || isAct ? `<circle cx="${expPts[i][0].toFixed(1)}" cy="${expPts[i][1].toFixed(1)}" r="${r}" fill="var(--expense-solid)" stroke="var(--bg-surface)" stroke-width="2"/>` : ''}`;
  }).join('');

  const monthTickSet = new Set([0, 2, 5, 8, 11]);
  const labels = items.map((it, i) => {
    const showLbl = n <= 8 ? true : (n === 12 ? (monthTickSet.has(i) || i === activeIndex) : (i === 0 || i === n - 1 || i === activeIndex || i % 2 === 0));
    if (!showLbl) return '';
    return `<text x="${xOf(i).toFixed(1)}" y="${H - 8}" class="ch-axis${i === activeIndex ? ' is-active' : ''}" text-anchor="middle">${esc(labelFn(it, i))}</text>`;
  }).join('');

  const hits = items.map((it, i) => {
    const hx = n === 1 ? L : Math.max(L, xOf(i) - slotW / 2);
    const hw = n === 1 ? plotW : Math.min(slotW, W - R - hx);
    const tip = tipFn ? ` data-tip="${esc(tipFn(it, i))}"` : '';
    const clk = onSelectFn ? ` onclick="${onSelectFn(it, i)}" style="cursor:pointer;"` : '';
    return `<rect class="ch-hit" x="${hx.toFixed(1)}" y="${T}" width="${Math.max(12, hw).toFixed(1)}" height="${plotH + 22}"${tip}${clk}/>`;
  }).join('');

  return `<svg class="ch ch-smooth" viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;" role="img" aria-label="${esc(ariaLabel)}">
    <defs>
      ${areaGradientDef(incGrad, 'var(--income-solid)', 0.22, 0.01)}
      ${areaGradientDef(expGrad, 'var(--expense-solid)', 0.14, 0.01)}
    </defs>
    ${grid}
    ${activeGuide}
    ${n >= 2 ? `<path d="${smoothAreaPath(incPts, baseY)}" fill="url(#${incGrad})"/>` : ''}
    ${n >= 2 ? `<path d="${smoothAreaPath(expPts, baseY)}" fill="url(#${expGrad})"/>` : ''}
    ${n >= 2 ? `<path d="${smoothPath(expPts)}" fill="none" stroke="var(--expense-solid)" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/>` : ''}
    ${n >= 2 ? `<path d="${smoothPath(incPts)}" fill="none" stroke="var(--income-solid)" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>` : ''}
    ${dots}
    ${labels}
    ${hits}
  </svg>`;
}

/**
 * Multi-year / multi-series smooth monotone spline chart (powers 三年对比).
 * @param {Array<{year:number, points:number[]}>} seriesList
 */
export function multiSeriesCurveChart(seriesList, {
  masked = false,
  activeMonth = 0,
  onSelectMonth = null,
  tipFn = null,
  ariaLabel = '三年月度利润对比曲线',
} = {}) {
  const allVals = seriesList.flatMap((s) => s.points);
  const minV = Math.min(0, ...allVals);
  const maxV = Math.max(100, ...allVals);
  const ticks = niceTicks(minV, maxV, 3);
  const yLo = ticks[0], yHi = ticks[ticks.length - 1];
  const span = Math.max(100, yHi - yLo);
  const W = 560, H = 178, L = 46, R = 14, T = 16, B = 28;
  const plotW = W - L - R, plotH = H - T - B;
  const xOf = (i) => L + (plotW * i) / 11;
  const yOf = (v) => T + plotH - ((v - yLo) / span) * plotH;
  const zeroY = yOf(0);

  const strokes = ['var(--income-solid)', 'var(--tax-solid)', 'var(--text-tertiary)'];
  const widths = [2.6, 1.9, 1.5];
  const opacities = [1, 0.84, 0.65];
  const gradId = nextGradId('y3');

  const grid = ticks.map((t) => `
    <line x1="${L}" x2="${W - R}" y1="${yOf(t).toFixed(1)}" y2="${yOf(t).toFixed(1)}" class="ch-grid${t === 0 ? ' ch-zero' : ''}"/>
    <text x="${L - 7}" y="${(yOf(t) + 3.5).toFixed(1)}" class="ch-axis" text-anchor="end">${masked ? '••' : fmtShort(t)}</text>`).join('');

  const curPts = (seriesList[0]?.points || []).map((v, i) => [xOf(i), yOf(v)]);
  const area = curPts.length >= 2
    ? `<path d="${smoothAreaPath(curPts, zeroY)}" fill="url(#${gradId})"/>`
    : '';

  const paths = [...seriesList].reverse().map((s, revIdx) => {
    const sIdx = seriesList.length - 1 - revIdx;
    const pts = s.points.map((v, i) => [xOf(i), yOf(v)]);
    const dash = sIdx === 2 ? ' stroke-dasharray="4 4"' : '';
    return `<path d="${smoothPath(pts)}" fill="none" stroke="${strokes[sIdx] || 'var(--text-tertiary)'}" stroke-width="${widths[sIdx] || 1.5}" stroke-opacity="${opacities[sIdx] ?? 0.7}" stroke-linecap="round" stroke-linejoin="round"${dash}/>`;
  }).join('');

  const actIdx = activeMonth > 0 ? activeMonth - 1 : -1;
  const activeGuide = actIdx >= 0
    ? `<line x1="${xOf(actIdx).toFixed(1)}" x2="${xOf(actIdx).toFixed(1)}" y1="${T}" y2="${T + plotH}" class="ch-active-guide"/>`
    : '';

  // Highlight non-zero points on the primary year and active month
  const dots = curPts.map(([px, py], i) => {
    const val = seriesList[0]?.points?.[i] || 0;
    const isAct = i === actIdx;
    if (!isAct && val === 0) return '';
    return `${isAct ? `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="8" fill="var(--income-solid)" fill-opacity="0.18"/>` : ''}
      <circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="${isAct ? 4.4 : 2.7}" fill="${val < 0 ? 'var(--expense-solid)' : 'var(--income-solid)'}" stroke="var(--bg-surface)" stroke-width="1.8"/>`;
  }).join('');

  const y3TickSet = new Set([0, 2, 5, 8, 11]);
  const labels = Array.from({ length: 12 }, (_, i) => {
    const isAct = i === actIdx;
    if (!isAct && !y3TickSet.has(i)) return '';
    return `<text x="${xOf(i).toFixed(1)}" y="${H - 8}" class="ch-axis${isAct ? ' is-active' : ''}" text-anchor="middle">${i + 1}月</text>`;
  }).join('');

  const slotW = plotW / 11;
  const hits = Array.from({ length: 12 }, (_, i) => {
    const hx = Math.max(L, xOf(i) - slotW / 2);
    const hw = Math.min(slotW, W - R - hx);
    const tip = tipFn ? ` data-tip="${esc(tipFn(i))}"` : '';
    const clk = onSelectMonth ? ` onclick="${onSelectMonth(i + 1)}" style="cursor:pointer;"` : '';
    return `<rect class="ch-hit" x="${hx.toFixed(1)}" y="${T}" width="${Math.max(12, hw).toFixed(1)}" height="${plotH + 22}"${tip}${clk}/>`;
  }).join('');

  return `<svg class="ch ch-smooth" viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;" role="img" aria-label="${esc(ariaLabel)}">
    <defs>${areaGradientDef(gradId, 'var(--income-solid)', 0.2, 0.01)}</defs>
    ${grid}
    ${activeGuide}
    ${area}
    ${paths}
    ${dots}
    ${labels}
    ${hits}
  </svg>`;
}

/**
 * Compact embedded smooth sparkline curve for Home Overview & Tax Summary cards.
 * @param {Array<{label:string, value:number, tip?:string}>} series
 */
export function sparkCurveSvg(series, {
  colorVar = 'var(--primary)',
  height = 76,
  showZero = true,
  ariaLabel = '趋势曲线',
} = {}) {
  const n = series?.length || 0;
  if (n < 2) return '';
  const W = 340, H = height, L = 8, R = 8, T = 10, B = 20;
  const vals = series.map((p) => Number(p.value || 0));
  const minV = Math.min(showZero ? 0 : vals[0], ...vals);
  const maxV = Math.max(showZero ? 0 : vals[0], ...vals);
  const span = Math.max(100, maxV - minV);
  const plotW = W - L - R, plotH = H - T - B;
  const xOf = (i) => L + (plotW * i) / Math.max(1, n - 1);
  const yOf = (v) => T + plotH - ((v - minV) / span) * plotH;
  const coords = series.map((p, i) => [xOf(i), yOf(Number(p.value || 0))]);
  const baseY = showZero && minV < 0 && maxV > 0 ? yOf(0) : (T + plotH);
  const gradId = nextGradId('spk');
  const last = coords[coords.length - 1];
  const slotW = plotW / Math.max(1, n - 1);

  const labelsIdx = n <= 4 ? series.map((_, i) => i) : [0, Math.floor((n - 1) / 2), n - 1];
  const labels = [...new Set(labelsIdx)].map((i) => `<text x="${xOf(i).toFixed(1)}" y="${H - 4}" class="ch-spark-lbl" text-anchor="${i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle'}">${esc(series[i].label)}</text>`).join('');

  const hits = series.map((p, i) => p.tip
    ? `<rect class="ch-hit" x="${Math.max(0, xOf(i) - slotW / 2).toFixed(1)}" y="${T - 4}" width="${Math.max(14, slotW).toFixed(1)}" height="${plotH + 14}" data-tip="${esc(p.tip)}"/>`
    : '').join('');

  return `<svg class="ch ch-spark" viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;" role="img" aria-label="${esc(ariaLabel)}">
    <defs>${areaGradientDef(gradId, colorVar, 0.24, 0.01)}</defs>
    ${showZero && minV < 0 && maxV > 0 ? `<line x1="${L}" x2="${W - R}" y1="${baseY.toFixed(1)}" y2="${baseY.toFixed(1)}" class="ch-grid"/>` : ''}
    <path d="${smoothAreaPath(coords, T + plotH)}" fill="url(#${gradId})"/>
    <path d="${smoothPath(coords)}" fill="none" stroke="${colorVar}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
    <circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="6.5" fill="${colorVar}" fill-opacity="0.18"/>
    <circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="3.4" fill="${colorVar}" stroke="var(--bg-surface)" stroke-width="1.8"/>
    ${labels}
    ${hits}
  </svg>`;
}

/**
 * Clean Apple-style rounded Donut Ring chart for category breakdowns (zero hardcoded colors).
 * @param {Array<{label:string, cents:number, colorVar:string}>} segments
 */
export function donutRingSvg(segments, {
  centerLabel = '',
  centerValue = '',
  size = 132,
  ariaLabel = '分类占比环形图',
} = {}) {
  const total = segments.reduce((s, x) => s + Math.max(0, x.cents || 0), 0);
  if (!total) return '';
  const r = 46, cx = 64, cy = 64, strokeW = 14;
  const circ = 2 * Math.PI * r;
  const gap = segments.length > 1 ? 3.5 : 0;
  let offset = 0;
  const arcs = segments.map((seg) => {
    const ratio = Math.max(0, seg.cents || 0) / total;
    const rawLen = ratio * circ;
    const len = Math.max(2, rawLen - gap);
    const dashOffset = -offset;
    offset += rawLen;
    return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${seg.colorVar}" stroke-width="${strokeW}"
      stroke-dasharray="${len.toFixed(2)} ${(circ - len).toFixed(2)}" stroke-dashoffset="${dashOffset.toFixed(2)}"
      stroke-linecap="round" transform="rotate(-90 ${cx} ${cy})" data-tip="${esc(`${seg.label}：${Math.round(ratio * 100)}%`)}"/>`;
  }).join('');
  return `<svg class="ch ch-donut" width="${size}" height="${size}" viewBox="0 0 128 128" role="img" aria-label="${esc(ariaLabel)}">
    <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="var(--bg-sunken)" stroke-width="${strokeW}"/>
    ${arcs}
    ${centerLabel ? `<text x="${cx}" y="${cy - 6}" text-anchor="middle" class="ch-donut-k">${esc(centerLabel)}</text>` : ''}
    ${centerValue ? `<text x="${cx}" y="${cy + 13}" text-anchor="middle" class="ch-donut-v">${esc(centerValue)}</text>` : ''}
  </svg>`;
}

/**
 * Month columns. metric: income | expense | net | both (income + expense side by side).
 * groups: kernel `query_ledger group_by=month` rows.
 */
export function monthBarChart(groups, metric, width, fmt) {
  const series = metric === 'both'
    ? [{ key: 'incomeCents', name: '收入', cls: 'ch-income' }, { key: 'expenseCents', name: '支出', cls: 'ch-expense' }]
    : [{ key: `${metric}Cents`, name: { income: '收入', expense: '支出', net: '利润' }[metric], cls: metric === 'income' ? 'ch-income' : metric === 'expense' ? 'ch-expense' : 'ch-net' }];
  const W = Math.max(280, width), H = 204, L = 48, R = 10, T = 14, B = 26;
  const vals = groups.flatMap((g) => series.map((s) => g[s.key]));
  const ticks = niceTicks(Math.min(0, ...vals), Math.max(0, ...vals), 3);
  const y0 = ticks[0], y1 = ticks[ticks.length - 1];
  const y = (v) => T + ((y1 - v) * (H - T - B)) / (y1 - y0 || 1);
  const slot = (W - L - R) / Math.max(1, groups.length);
  const barW = Math.max(4, Math.min(24, (slot * 0.68 - 3 * (series.length - 1)) / series.length));
  const r = Math.min(5, barW / 2);
  const bar = (cx, v, cls, tip) => {
    const top = y(Math.max(v, 0)), bot = y(Math.min(v, 0)), h = Math.max(1, bot - top);
    const d = v >= 0
      ? `M${cx},${bot}V${top + r}q0,-${r} ${r},-${r}h${barW - 2 * r}q${r},0 ${r},${r}V${bot}Z`
      : `M${cx},${top}V${bot - r}q0,${r} ${r},${r}h${barW - 2 * r}q${r},0 ${r},-${r}V${top}Z`;
    return `<path d="${h < 2 * r ? `M${cx},${top}h${barW}v${h}h-${barW}Z` : d}" class="${cls}" data-tip="${esc(tip)}"/>`;
  };
  const grid = ticks.map((t) => `
    <line x1="${L}" x2="${W - R}" y1="${y(t).toFixed(1)}" y2="${y(t).toFixed(1)}" class="ch-grid${t === 0 ? ' ch-zero' : ''}"/>
    <text x="${L - 8}" y="${(y(t) + 3.5).toFixed(1)}" class="ch-axis" text-anchor="end">${fmtShort(t)}</text>`).join('');
  const bars = groups.map((g, i) => {
    const groupW = series.length * barW + (series.length - 1) * 3;
    const x0 = L + i * slot + (slot - groupW) / 2;
    const label = `${Number(g.key.slice(5, 7))}月`;
    return series.map((s, j) => bar(x0 + j * (barW + 3), g[s.key], s.cls, `${g.key} ${s.name}：${fmt(g[s.key])}`)).join('')
      + `<text x="${(L + i * slot + slot / 2).toFixed(1)}" y="${H - 8}" class="ch-axis" text-anchor="middle">${label}</text>`;
  }).join('');
  const legend = series.length > 1
    ? `<div class="ch-legend">${series.map((s) => `<span><i class="${s.cls}"></i>${s.name}</span>`).join('')}</div>` : '';
  return `${legend}<svg class="ch" viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;" role="img" aria-label="按月${series.map((s) => s.name).join('与')}">${grid}${bars}</svg>`;
}

/**
 * Horizontal bars (HTML, fluid width). rows: {label, cents, prevCents?, tone?:'income'|'expense'|'neutral'|'alert', note?}
 */
export function hBars(rows, fmt, { prevLabel = '' } = {}) {
  const max = Math.max(1, ...rows.map((r) => Math.max(Math.abs(r.cents), Math.abs(r.prevCents ?? 0))));
  const pct = (v) => `${((Math.abs(v) / max) * 100).toFixed(2)}%`;
  const hasPrev = rows.some((r) => r.prevCents !== undefined);
  return `
  ${hasPrev ? `<div class="ch-legend"><span><i class="ch-expense"></i>本期</span><span><i class="ch-tick-key"></i>${esc(prevLabel)}</span></div>` : ''}
  <div class="hb">${rows.map((r) => `
    <div class="hb-row${r.action ? ' hb-click' : ''}"${r.action ? ` role="button" tabindex="0" onclick="${r.action}" onkeydown="if(event.key==='Enter')this.click()"` : ''} data-tip="${esc(`${r.label}：${fmt(r.cents)}${r.prevCents !== undefined ? `；${prevLabel} ${fmt(r.prevCents)}` : ''}`)}">
      <div class="hb-label" title="${esc(r.label)}">${esc(r.label)}${r.note ? ` <span class="hb-note">${esc(r.note)}</span>` : ''}</div>
      <div class="hb-track">
        <div class="hb-bar ch-${r.tone || 'expense'}" style="width:${pct(r.cents)}"></div>
        ${r.prevCents !== undefined ? `<div class="hb-tick" style="left:${pct(r.prevCents)}"></div>` : ''}
      </div>
      <div class="hb-val num">${fmt(r.cents)}</div>
    </div>`).join('')}
  </div>`;
}

/** "看数字" collapsible data drawer under a chart. cols: [{label, key, money?}] */
export function dataTable(rows, cols, fmt) {
  return `<details class="ch-table"><summary><span>查看数据明细</span><span class="ch-table-cnt">${rows.length} 项</span></summary><div class="ch-table-wrap"><table>
    <thead><tr>${cols.map((c) => `<th${c.money ? ' class="num"' : ''}>${esc(c.label)}</th>`).join('')}</tr></thead>
    <tbody>${rows.map((r) => `<tr>${cols.map((c) => `<td${c.money ? ' class="num"' : ''}>${c.money ? fmt(r[c.key]) : esc(r[c.key])}</td>`).join('')}</tr>`).join('')}</tbody>
  </table></div></details>`;
}

/** One floating tooltip for every [data-tip] mark (mouse hover + touch tap). */
export function installTooltip() {
  if (document.getElementById('ch-tip')) return;
  const tip = document.createElement('div');
  tip.id = 'ch-tip';
  tip.className = 'ch-tip';
  tip.setAttribute('role', 'status');
  document.body.appendChild(tip);
  const show = (e) => {
    const t = e.target.closest?.('[data-tip]');
    if (!t) { tip.style.opacity = '0'; document.querySelectorAll('.ch-active').forEach((n) => n.classList.remove('ch-active')); return; }
    document.querySelectorAll('.ch-active').forEach((n) => n !== t && n.classList.remove('ch-active'));
    t.classList.add('ch-active');
    tip.textContent = t.getAttribute('data-tip');
    const pad = 12, w = tip.offsetWidth, h = tip.offsetHeight;
    let left = e.clientX + pad, top = e.clientY - h - pad;
    if (left + w > innerWidth - 8) left = e.clientX - w - pad;
    if (top < 8) top = e.clientY + pad;
    tip.style.left = `${Math.max(8, left)}px`;
    tip.style.top = `${top}px`;
    tip.style.opacity = '1';
  };
  document.addEventListener('pointermove', show, { passive: true });
  document.addEventListener('pointerdown', show, { passive: true });
  document.addEventListener('scroll', () => { tip.style.opacity = '0'; }, { passive: true, capture: true });
}
