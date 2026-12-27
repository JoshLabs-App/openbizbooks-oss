// 用途：迁移导入 UI（P2-1：QuickBooks IIF / Xero journal CSV 预览→逐笔确认卡；全量分录导出）。
import { wb, $, esc, toast, explain, modal, closeModal, tool } from './wb-state.mjs';
import { parseMigrationFile, trialTotals } from './migration-import-core.mjs';

let pending = null;
export function openMigrationImport() {
  pending = null;
  modal('obb-migration', `
    <div class="m-sheet-nav"><span></span><span class="m-nav-title">从 QuickBooks / Xero 迁入</span>
      <button type="button" class="m-nav-act is-close" onclick="window.OBB.app.closeModal('obb-migration')" aria-label="关闭">✕</button></div>
    <div class="m-section">
      <div class="m-section-foot">选择 QuickBooks 导出的 IIF，或 Xero / QuickBooks 的 journal CSV（Date / Account / Debit / Credit）。先预览借贷平衡，逐笔出确认卡，你批准才入账；借贷不平的分录不会导入。银行流水请用「银行流水导入与对账」（CSV/OFX/QIF）。</div>
      <input type="file" id="migration-file" accept=".iif,.csv,text/csv" style="width:100%;">
      <div id="migration-preview" style="margin-top:var(--space-3);"></div>
      <div style="display:flex;gap:8px;margin-top:var(--space-3);flex-wrap:wrap;">
        <button type="button" class="btn btn-secondary btn-sm" onclick="window.OBB.app.exportJournal('journal_csv')">导出全量分录 CSV</button>
        <button type="button" class="btn btn-secondary btn-sm" onclick="window.OBB.app.exportJournal('journal_json')">导出全量分录 JSON</button>
      </div>
      <div class="m-section-foot">全量分录含作废分录与来源标记，不截断到 2000 笔（上限 100000 行，超限会明说）。</div>
    </div>`);
  $('migration-file').onchange = async (e) => {
    const file = e.target.files?.[0]; if (!file) return;
    try {
      pending = { ...parseMigrationFile(file.name, await file.text()), fileName: file.name };
      renderPreview();
    } catch (err) { toast(explain(err), 'error'); }
  };
}
function renderPreview() {
  const box = $('migration-preview'); if (!box || !pending) return;
  const t = trialTotals(pending.entries);
  box.innerHTML = `
    <div class="m-section-label">${esc(pending.fileName)} · 可导入 ${pending.entries.length} 笔分录，借贷各 $${(t.debitCents / 100).toFixed(2)}${pending.rejected.length ? `；${pending.rejected.length} 笔借贷不平/不完整已剔除` : ''}${pending.skipped ? `；跳过 ${pending.skipped} 行` : ''}</div>
    <div class="m-group">${pending.entries.slice(0, 20).map((e) => `
      <div class="m-cell"><div class="m-cell-body">
        <span class="m-cell-label">${esc(e.date)} · ${esc(e.memo)}</span>
        <span class="m-cell-sub">${e.lines.map((l) => `${esc(l.account)} ${l.debitCents ? '借' : '贷'} $${((l.debitCents || l.creditCents) / 100).toFixed(2)}`).join('；')}</span>
      </div></div>`).join('')}</div>
    ${pending.entries.length ? `<button type="button" class="btn btn-primary" style="margin-top:var(--space-3);" onclick="window.OBB.app.stageMigration()">逐笔出确认卡（${pending.entries.length} 张）</button>` : ''}`;
}
export function stageMigration() {
  if (!pending?.entries.length) return;
  let staged = 0, failed = 0;
  pending.entries.forEach((e, i) => {
    try {
      tool('propose_custom_journal', {
        idempotency_key: `migration-${pending.fileName}-${e.date}-${i}-${e.totalCents}`,
        title: `迁入分录 ${e.date}`, memo: e.memo, date: e.date,
        lines: e.lines.map((l) => ({ account: l.account, debit_cents: l.debitCents, credit_cents: l.creditCents })),
        reasoning: 'QuickBooks/Xero 迁移导入，老板逐笔确认', source_ref: 'migration-import',
      });
      staged++;
    } catch { failed++; }
  });
  closeModal('obb-migration');
  wb.onRenderAll?.();
  toast(`已出 ${staged} 张待确认卡${failed ? `，${failed} 笔失败（科目不存在等）` : ''}，批准后才入账`, failed ? 'error' : 'ok');
}
export function exportJournal(format) {
  try {
    const r = tool('export_ledger', { format });
    const isJson = format === 'journal_json';
    const body = isJson ? JSON.stringify(r.entries || [], null, 2) : (r.csv || '');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([body], { type: isJson ? 'application/json' : 'text/csv' }));
    a.download = `journal-export.${isJson ? 'json' : 'csv'}`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    toast(r.truncated ? '已导出（超过上限已截断，请缩小日期范围）' : '全量分录已导出', 'ok');
  } catch (e) { toast(explain(e), 'error'); }
}
