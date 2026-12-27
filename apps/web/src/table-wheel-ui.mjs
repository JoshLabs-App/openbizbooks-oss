// 用途：多行脏表格/微信/外卖/银行乱序流水粘贴识别、本地列映射预览、脱敏表头 AI 补映射与一键批量暂存卡片。

import { wb, icons, $, esc, today, uid, fmt, toast, explain, rpc, persist, act, switchTab } from './wb-state.mjs';

const DATE_CELL_RE = /(?:\b20\d{2}[-/.]\d{1,2}[-/.]\d{1,2}\b|\b\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?\b|\d{1,2}\s*月\s*\d{1,2}\s*日?)/;
const MONEY_CELL_RE = /[+-]?\s*(?:\$|¥|￥|CAD|USD)?\s*\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?/;

/** Detects pasted multi-line CSV/TSV/platform statement or multi-row date+amount ledger lines. */
export function isDirtyTablePaste(raw = '') {
  const lines = String(raw || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return false;
  const delimitedLines = lines.filter((l) => (l.includes('\t') || l.includes(',') || l.includes('|') || /\s{2,}/.test(l)) && /\d/.test(l));
  if (delimitedLines.length >= 2) return true;
  const dateAmountLines = lines.filter((l) => DATE_CELL_RE.test(l) && MONEY_CELL_RE.test(l.replace(DATE_CELL_RE, ' ')));
  return dateAmountLines.length >= 2;
}

/** Runs local Rust/WASM schema_mapper preview, escalating header+3-rows to zero-PII `/v1/ai/map-table` only if needed. */
export async function buildDirtyTableCard(raw) {
  const clean = String(raw || '').trim();
  let preview = rpc('wheel.previewTable', { bookId: wb.book, rawText: clean, asOfDate: today() });
  let sourceBadge = preview.confidenceBps >= 9500 ? '已命中表头记忆 · 本地解析' : '本地表格解析';

  if ((preview.needsAiMapping || preview.totalRows === 0) && wb.cloud?.signedIn && navigator.onLine) {
    try {
      const aiMapping = await wb.cloud.mapTable({
        headers: preview.sampleHeaders || [],
        sampleRows: (preview.sampleRows || []).slice(0, 3),
      });
      if (aiMapping && typeof aiMapping.dateCol === 'number') {
        preview = rpc('wheel.previewTable', {
          bookId: wb.book,
          rawText: clean,
          asOfDate: today(),
          mapping: aiMapping,
        });
        sourceBadge = '脱敏表头推断 · 自动记住格式';
      }
    } catch { /* keep local heuristic preview */ }
  }

  return {
    id: uid(),
    wheelKind: 'table_mapper',
    slug: `table_${(preview.headerFingerprint || 'paste').slice(0, 8)}`,
    title: `多行流水智能解析（共 ${preview.totalRows} 笔）`,
    explanation: preview.duplicateCount > 0
      ? `已自动对齐列结构，其中 ${preview.duplicateCount} 笔与账本 ±2 天内已记流水吻合（自动跳过防重），待生成 ${preview.readyCount} 张确认卡片。`
      : `已自动对齐列结构与收支/抽成拆分，确认无误可一键生成 ${preview.readyCount} 张待确认卡片并永久记住该表头。`,
    data: preview,
    mapping: preview.mapping,
    rawQuery: clean,
    sourceBadge,
  };
}

export function renderDirtyTableBodyHtml(card) {
  const d = card.data || {};
  const rows = d.rows || [];
  if (!rows.length) {
    return `<div class="ans-verdict" style="padding:var(--space-2) 0;">未从粘贴文本中识别出有效的「日期 + 金额」行，请确认每行包含日期与数字。</div>`;
  }
  const body = rows.slice(0, 12).map((r) => {
    const isInc = r.entryKind === 'income';
    const amtColor = isInc ? 'var(--income-text)' : 'var(--expense-text)';
    const feeNote = r.feeCents > 0 ? ` <span class="pill pill-subtle" style="font-size:var(--fs-2xs);">含抽成 ${fmt(r.feeCents)}</span>` : '';
    const statusPill = r.duplicateTxId
      ? `<span class="pill pill-subtle" style="font-size:var(--fs-2xs);">疑似已记 · 跳过</span>`
      : `<span class="pill ${isInc ? 'pill-income' : 'pill-expense'}" style="font-size:var(--fs-2xs);">${isInc ? '收入' : '支出'}</span>`;
    return `<tr>
      <td class="mono">${esc(r.date)}</td>
      <td>${esc(r.description || '流水记录')}${feeNote}</td>
      <td>${statusPill}</td>
      <td class="num" style="color:${amtColor};font-weight:600;">${fmt(r.grossCents)}</td>
    </tr>`;
  }).join('');

  const summaryBits = [];
  if (d.totalIncomeCents > 0) summaryBits.push(`总进账 <strong class="num" style="color:var(--income-text);">${fmt(d.totalIncomeCents)}</strong>`);
  if (d.totalExpenseCents > 0) summaryBits.push(`总支出 <strong class="num" style="color:var(--expense-text);">${fmt(d.totalExpenseCents)}</strong>`);
  if (d.duplicateCount > 0) summaryBits.push(`自动防重跳过 <strong>${d.duplicateCount}</strong> 笔`);

  const actionBtn = d.readyCount > 0
    ? `<div style="margin-top:10px;display:flex;justify-content:flex-end;">
         <button type="button" class="btn btn-approve btn-sm" onclick="window.OBB.app.stageDirtyTableBatch(${esc(JSON.stringify(card.id))})">
           ${icons.render('check', 15)} 一键生成 ${d.readyCount} 张待确认卡片（记住该表头格式）
         </button>
       </div>`
    : `<div class="ans-footnote" style="margin-top:var(--space-2);">全部 ${d.totalRows} 笔均已在账本中记过，无需重复入账 ✓</div>`;

  return `
    ${card.explanation ? `<div style="font-size:var(--fs-sm);color:var(--text-secondary);margin-bottom:var(--space-2);">${esc(card.explanation)}</div>` : ''}
    <div style="overflow-x:auto;">
      <table class="dry-run-table">
        <thead><tr><th>日期</th><th>摘要 / 商户</th><th>方向</th><th>金额</th></tr></thead>
        <tbody>${body}</tbody>
      </table>
    </div>
    ${rows.length > 12 ? `<div class="ans-footnote" style="margin-top:var(--space-1);">仅预览前 12 行，共 ${rows.length} 行全部参与批量处理。</div>` : ''}
    ${summaryBits.length ? `<div class="ans-footnote" style="margin-top:6px;">${summaryBits.join(' · ')}</div>` : ''}
    ${actionBtn}`;
}

export function commitDirtyTableCard(card, removeCard) {
  if (!card || card.wheelKind !== 'table_mapper') return;
  const ok = act(() => {
    const res = rpc('wheel.stageTable', {
      bookId: wb.book,
      rawText: card.rawQuery,
      mapping: card.mapping || undefined,
      saveMapping: true,
      deviceId: 'web',
      now: new Date().toISOString(),
    });
    removeCard(card.id);
    persist();
    toast(`已批量生成 ${res.stagedCount} 张待确认卡片${res.skippedDuplicateCount ? `（自动跳过 ${res.skippedDuplicateCount} 笔重记）` : ''}，且已记住此表头格式 ✓`, 'ok');
    return true;
  });
  if (ok) {
    wb.onBibiCelebrate?.('批量识别完成 ✓');
    switchTab('colleague');
    $('wb-proposals-list')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}
