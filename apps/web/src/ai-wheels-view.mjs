// 用途：现场自造轮子卡片纯视图渲染器（算式实时行、只读 SQL 表、自定义探针状态卡、否定追问栏与驳回纠偏卡）。

import { icons, esc, fmt, centsToArg } from './wb-state.mjs';

const TONE_COLOR = {
  tax: 'var(--tax-text)',
  income: 'var(--income-text)',
  expense: 'var(--expense-text)',
  neutral: 'var(--text-primary)',
};

export function formatUnit(val, unit) {
  if (unit === 'cents') return fmt(val);
  if (unit === 'bps' || unit === 'percent_bps') {
    const whole = Math.trunc(val / 100);
    const rem = Math.abs(val % 100);
    return rem ? `${whole}.${String(rem).padStart(2, '0')}%` : `${whole}%`;
  }
  if (unit === 'months') return `${val} 个月`;
  return String(val ?? 0);
}

export function inputDisplayVal(inp) {
  if (inp.kind === 'cents') return centsToArg(inp.value);
  if (inp.kind === 'bps' || inp.kind === 'percent_bps') {
    const whole = Math.trunc(inp.value / 100);
    const rem = Math.abs(inp.value % 100);
    return rem ? `${whole}.${String(rem).padStart(2, '0')}` : `${whole}`;
  }
  return String(inp.value ?? 0);
}

export function renderRefineBoxPanelHtml(refiningTarget, id) {
  if (!refiningTarget || refiningTarget.id !== id) return '';
  const chips = ['我要做成可调比例的计算器', '我要按明细排行逐笔列出来', '我要生成复式分录卡片入账'];
  return `
    <div class="wheel-refine-box" style="margin-top:10px;padding:10px var(--space-3);border-radius:var(--radius-md);background:var(--bg-subtle);border:1px solid var(--border-default);">
      <div style="font-size:var(--fs-xs);font-weight:600;margin-bottom:6px;">哪里不对？点一下或说一句，我马上换办法重做：</div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:var(--space-2);">
        ${chips.map((c) => `<button type="button" class="suggestion-chip" onclick="window.OBB.app.submitRefine(${esc(JSON.stringify(id))},${esc(JSON.stringify(c))})">${esc(c)}</button>`).join('')}
      </div>
      <div style="display:flex;gap:6px;">
        <input id="refine-input-${esc(id)}" class="command-input-field" style="flex:1;padding:6px 10px;font-size:var(--fs-sm);border:1px solid var(--border-default);border-radius:var(--radius-sm);background:var(--bg-surface);" placeholder="例如：不含税算 / 按月拆分 / 只看餐饮科目…" onkeydown="if(event.key==='Enter'){event.preventDefault();window.OBB.app.submitRefine(${esc(JSON.stringify(id))});}" />
        <button type="button" class="btn btn-primary btn-xs" onclick="window.OBB.app.submitRefine(${esc(JSON.stringify(id))})">重做</button>
      </div>
    </div>`;
}

export function renderFormulaRowsHtml(card) {
  const d = card.data || {};
  const bindingsHtml = (d.bindings || []).map((b) => `
    <div class="ans-formula-row" style="font-size:var(--fs-xs);color:var(--text-secondary);">
      <span>账本实时读取 · ${esc(b.label)}</span>
      <span class="num">${fmt(b.cents)}</span>
    </div>`).join('');
  const rowsHtml = (d.rows || []).map((r) => `
    <div class="ans-formula-row${r.highlight ? ' is-total' : ''}">
      <span>${esc(r.label)}</span>
      <span class="num" style="color:${TONE_COLOR[r.tone] || TONE_COLOR.neutral};font-weight:${r.highlight ? '700' : '600'};">${esc(formatUnit(r.value, r.unit))}</span>
    </div>`).join('');
  const journalBtn = d.readyJournal
    ? `<div style="margin-top:10px;display:flex;justify-content:flex-end;">
         <button type="button" class="btn btn-approve btn-xs" onclick="window.OBB.app.applyWheelJournal(${esc(JSON.stringify(card.id))})">${icons.render('check', 14)} 按此结果生成入账卡片</button>
       </div>`
    : '';
  return `${bindingsHtml}<div class="ans-formula">${rowsHtml}</div>${journalBtn}`;
}

export function renderSqlBodyHtml(card) {
  const d = card.data || {};
  const cols = d.columns || [];
  const rows = d.rows || [];
  if (!rows.length) {
    return `<div class="ans-verdict" style="padding:var(--space-2) 0;">当前账本里还没有符合这个维度的已入账记录（0 笔）。</div>`;
  }
  const head = cols.map((c) => `<th>${esc(c.replace(/_cents$/i, ''))}</th>`).join('');
  const body = rows.slice(0, 15).map((r) => `<tr>${cols.map((c) => {
    const v = r[c];
    const isCents = /cents$/i.test(c) && typeof v === 'number';
    return `<td class="${isCents ? 'num' : ''}">${isCents ? fmt(v) : esc(v ?? '—')}</td>`;
  }).join('')}</tr>`).join('');
  const totals = d.columnTotalsCents || {};
  const totalKeys = Object.keys(totals);
  const foot = totalKeys.length
    ? `<div class="ans-footnote" style="margin-top:6px;">合计：${totalKeys.map((k) => `${esc(k.replace(/_cents$/i, ''))} <strong>${fmt(totals[k])}</strong>`).join(' · ')}</div>`
    : '';
  return `
    <div style="overflow-x:auto;margin-top:var(--space-2);">
      <table class="dry-run-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>
    </div>
    ${foot}
    <details class="dry-run-collapsible" style="margin-top:var(--space-2);">
      <summary><span>查看数据筛选口径</span></summary>
      <pre style="font-size:var(--fs-2xs);white-space:pre-wrap;margin:var(--space-2) 0 0;color:var(--text-secondary);">${esc(card.spec?.sql || '')}</pre>
    </details>`;
}

export function renderProbeWheelHtml(card) {
  const d = card.data || {};
  const actual = Number(d.actualCents ?? 0);
  const threshold = Number(d.thresholdCents ?? card.spec?.thresholdCents ?? 0);
  const triggered = Boolean(d.triggered);
  return `
    <div style="font-size:var(--fs-sm);color:var(--text-secondary);margin-bottom:var(--space-2);">${esc(card.explanation)}</div>
    <div class="ans-formula">
      <div class="ans-formula-row"><span>当前实测数值</span><span class="num" style="font-weight:700;color:${triggered ? 'var(--expense-text)' : 'var(--income-text)'};">${fmt(actual)}</span></div>
      <div class="ans-formula-row"><span>设定预警阈值</span><span class="num">${fmt(threshold)}</span></div>
      <div class="ans-formula-row"><span>巡检状态</span><span class="pill ${triggered ? 'pill-expense' : 'pill-income'}">${triggered ? '当前已越线 · 已置顶提醒' : '当前安全 · 持续盯梢中'}</span></div>
    </div>
    <div style="margin-top:var(--space-2);display:flex;justify-content:flex-end;">
      <button type="button" class="btn btn-ghost btn-xs" onclick="window.OBB.app.deleteSavedWheel(${esc(JSON.stringify(card.slug))})">停用此盯梢</button>
    </div>`;
}

export function renderRejectedRecoveryHtml(card) {
  const chips = [
    '不是普通收支，是押金/借款/股东往来（不计税）',
    '需要按比例或分期拆算',
    '含税 / 免税口径不对',
    '我是想查账或测算，不是要记账',
  ];
  return `
    <div style="font-size:var(--fs-sm);color:var(--text-secondary);margin-bottom:var(--space-2);">${esc(card.explanation)}</div>
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:var(--space-2);">
      ${chips.map((ch) => `<button type="button" class="suggestion-chip" onclick="window.OBB.app.recoverRejectedProposal(${esc(JSON.stringify(card.id))},${esc(JSON.stringify(ch))})">${esc(ch)}</button>`).join('')}
    </div>
    <div style="display:flex;gap:6px;flex-wrap:wrap;">
      <input id="rejected-reason-${esc(card.id)}" class="command-input-field" style="flex:1;min-width:180px;padding:6px 10px;font-size:var(--fs-sm);border:1px solid var(--border-default);border-radius:var(--radius-sm);background:var(--bg-surface);"
        placeholder="或直接说一句真实意图，例如：这是退给客户的钱 / 按 12 个月摊销…"
        onkeydown="if(event.key==='Enter'){event.preventDefault();window.OBB.app.recoverRejectedProposal(${esc(JSON.stringify(card.id))});}" />
      <button type="button" class="btn btn-primary btn-xs" onclick="window.OBB.app.recoverRejectedProposal(${esc(JSON.stringify(card.id))})">换个办法重做</button>
      <button type="button" class="btn btn-ghost btn-xs" onclick="window.OBB.app.dismissRejectedRecovery(${esc(JSON.stringify(card.id))})">不用重做</button>
    </div>`;
}
