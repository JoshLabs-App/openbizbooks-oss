// 用途：银行流水导入 UI（选 CSV/OFX/QIF → 预览匹配 → 提议入账确认卡 → 标记已对账持久保存）。
import { wb, icons, $, esc, toast, explain, modal, closeModal, persist, rpc, tool } from './wb-state.mjs';
import { parseBankFile, matchRows, chunkRows } from './bank-import-core.mjs';

let pending = null; // { rows, skipped, format, fileName }

function existingEntries() {
  try {
    const r = tool('query_ledger', { scope: 'transactions', limit: 500 });
    return (r.items || []).map((it) => ({
      id: it.id || it.entryId || it.journalId,
      date: it.date || it.entryDate,
      amountCents: it.amountCents ?? it.netCents ?? it.cents,
    })).filter((e) => e.id && e.date);
  } catch { return []; }
}

function reconciliation() {
  try { return rpc('book.get', { bookId: wb.book })?.workspace?.reconciliation || {}; } catch { return {}; }
}

export function openBankImport() {
  pending = null;
  const rec = reconciliation();
  const cleared = Array.isArray(rec.clearedIds) ? rec.clearedIds.length : 0;
  modal('obb-bank-import', `
    <div class="m-sheet-nav">
      <span></span><span class="m-nav-title">银行流水导入与对账</span>
      <button type="button" class="m-nav-act is-close" onclick="window.OBB.app.closeModal('obb-bank-import')" aria-label="关闭">✕</button>
    </div>
    <div class="m-section">
      <div class="m-section-foot">从银行下载 CSV、OFX/QFX 或 QIF 流水文件导入。先预览、再出确认卡，你批准才入账；已存在的同日同额会自动跳过。${cleared ? `已对账标记 ${cleared} 笔${rec.reconciledThrough ? `，对账到 ${esc(rec.reconciledThrough)}` : ''}。` : ''}</div>
      <input type="file" id="bank-file" accept=".csv,.ofx,.qfx,.qif,text/csv" style="width:100%;">
      <div id="bank-preview" style="margin-top:var(--space-3);"></div>
    </div>`);
  $('bank-file').onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = parseBankFile(file.name, text);
      const rows = matchRows(parsed.rows, existingEntries());
      pending = { ...parsed, rows, fileName: file.name };
      renderPreview();
    } catch (err) { toast(explain(err), 'error'); }
  };
}

function renderPreview() {
  const box = $('bank-preview');
  if (!box || !pending) return;
  const matched = pending.rows.filter((r) => r.matchedId).length;
  const fresh = pending.rows.length - matched;
  box.innerHTML = `
    <div class="m-section-label">${esc(pending.fileName)} · ${pending.rows.length} 行（${esc(pending.format.toUpperCase())}）${pending.skipped ? `，跳过 ${pending.skipped} 行无法识别` : ''}</div>
    <div class="m-group">${pending.rows.slice(0, 30).map((r) => `
      <div class="m-cell"><div class="m-cell-body">
        <span class="m-cell-label">${esc(r.date)} · ${esc(r.description || '银行流水')}</span>
        <span class="m-cell-sub">${r.matchedId ? '账本已有同日同额，可标记已对账' : '新流水，待提议入账'}</span>
      </div><span class="num">${esc(r.amount)}</span></div>`).join('')}
    </div>
    ${pending.rows.length > 30 ? `<div class="m-section-foot">只显示前 30 行，导入会处理全部 ${pending.rows.length} 行。</div>` : ''}
    <button type="button" class="btn btn-primary" style="width:100%;margin-top:var(--space-3);" onclick="window.OBB.app.proposeBankImport()">提议入账 ${fresh} 笔新流水（出确认卡）</button>
    <button type="button" class="btn btn-secondary" style="width:100%;margin-top:var(--space-2);" onclick="window.OBB.app.markBankReconciled()">标记 ${matched} 笔已对账</button>`;
}

export function proposeBankImport() {
  if (!pending?.rows?.length) { toast('先选择银行流水文件。', 'error'); return; }
  const fresh = pending.rows.filter((r) => !r.matchedId);
  if (!fresh.length) { toast('没有新流水：这些都已在账本里，可直接标记已对账。', 'info'); return; }
  try {
    let cards = 0;
    for (const chunk of chunkRows(fresh, 100)) {
      tool('import_bank_statement', {
        idempotency_key: `bank-import-${wb.book}-${chunk[0].date}-${chunk.length}-${chunk[chunk.length - 1].date}`,
        rows: chunk.map(({ date, description, amount }) => ({ date, description, amount })),
      });
      cards++;
    }
    persist();
    closeModal('obb-bank-import');
    wb.onRenderAll();
    toast(`已生成 ${cards} 张银行流水确认卡，核对后批准入账。`, 'ok');
  } catch (e) { toast(explain(e), 'error'); }
}

export function markBankReconciled() {
  if (!pending?.rows?.length) { toast('先选择银行流水文件。', 'error'); return; }
  const matchedIds = pending.rows.map((r) => r.matchedId).filter(Boolean);
  if (!matchedIds.length) { toast('没有可标记的已匹配分录。', 'info'); return; }
  try {
    const rec = reconciliation();
    const clearedIds = [...new Set([...(rec.clearedIds || []), ...matchedIds])];
    const through = pending.rows.map((r) => r.date).sort().pop();
    rpc('book.update', {
      bookId: wb.book,
      changes: { workspace: { reconciliation: { clearedIds, reconciledThrough: through, lastImportAt: new Date().toISOString() } } },
    });
    persist();
    toast(`已标记 ${matchedIds.length} 笔已对账（对账到 ${through}），跨设备保留。`, 'ok');
    renderPreview();
  } catch (e) { toast(explain(e), 'error'); }
}
