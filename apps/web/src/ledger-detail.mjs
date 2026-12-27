// 用途：【记账】单笔流水与单据详情视图、一键修改、支出/收入互转、删除作废与红字对冲操作。

import { GoogleDrive } from './google-drive.mjs';
import { isLocalReceiptId } from './receipt-queue.mjs';
import {
  wb, icons, $, esc, today, fmt, centsToArg,
  toast, explain, closeModal, persist, rpc, tool, acctName,
} from './wb-state.mjs';

export const ACTION_LABEL = { issue: '发出', send: '发送', void: '作废', revert_to_draft: '退回草稿', archive: '归档', record_payment: '记收款', edit: '编辑', delete: '删除' };
export const ENTRY_KIND_LABEL = {
  expense: '支出', income: '收入', transfer: '转账', journal: '凭证',
  opening: '期初余额', adjustment: '调整', adjusting: '红字对冲',
  invoice: '发票入账', payment: '收款', payroll: '发薪',
};
export const DOC_TYPE_LABEL = { invoice: '发票', contract: '合同报价', pay_run: '发薪单', bill: '应付账单', estimate: '报价单', mileage: '里程记录' };
export const STATUS_LABEL = { posted: '已入账', void: '已删除', draft: '草稿', issued: '已发出', sent: '已发送', paid: '已结清', partial: '部分收款', archived: '已归档' };

export const zhEntryKind = (k) => ENTRY_KIND_LABEL[k] || k || '';
export const zhDocType = (k) => DOC_TYPE_LABEL[k] || k || '';
export const zhStatus = (k) => STATUS_LABEL[k] || k || '';
export const zhMemo = (m, contact, kindZh) => String(m || '')
  .replace(/^Issue invoice\s+/i, '开立发票 ').replace(/^Payment for invoice\s+/i, '发票收款 ')
  .replace(/^Pay run\s+/i, '发薪单 ').replace(/^Income from\s+/i, '收款 · ')
  .replace(/^Income$/i, contact ? `收款 · ${contact}` : '营业收入')
  .replace(/^Expense$/i, contact || '日常支出') || contact || kindZh;

function nextDayIso(iso) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return today();
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

export function getBookLockDate() {
  try {
    const bk = rpc('book.get', { bookId: wb.book }) || {};
    return String(bk.lockDate || bk.metadata?.lockDate || bk.lockedThroughDate || bk.periodLockedThrough || '');
  } catch {
    return '';
  }
}

function linesTable(lines, dk = 'debit_cents', ck = 'credit_cents') {
  return `<div class="jm-entry-lines">
    <div class="jm-entry-line-hdr"><span>科目</span><span>借方</span><span>贷方</span></div>
    ${lines.map((l) => `<div class="jm-entry-line-row">
      <span class="jm-entry-line-acct">${esc(acctName(l.code, l.name))}</span>
      <span class="num">${l[dk] ? fmt(l[dk]) : '—'}</span>
      <span class="num">${l[ck] ? fmt(l[ck]) : '—'}</span>
    </div>`).join('')}
  </div>`;
}

export function buildDetailBodyHtml() {
  if (!wb.selected) return '<div style="color:var(--text-secondary);text-align:center;padding:var(--space-6);">点左侧任意一条流水，即可查看明细、修改、删除或红字对冲</div>';
  let d;
  try { d = tool('get_document_detail', { id: wb.selected.id }); } catch { return ''; }
  if (d.entityType === 'transaction') {
    const t = d.transaction;
    const standalone = !t.source_doc_id;
    const lockDate = getBookLockDate();
    const isPeriodLocked = Boolean(lockDate && t.date && String(t.date) <= lockDate);
    const isAdjusting = t.entry_kind === 'adjusting' || Boolean(d.provenance?.reversesTransactionId);
    const canFlipKind = standalone && t.status === 'posted' && !isPeriodLocked && (t.entry_kind === 'expense' || t.entry_kind === 'income');
    const flipLabel = t.entry_kind === 'income' ? '改为支出' : '改为收入';
    const titleZh = zhMemo(t.memo, t.contact, zhEntryKind(t.entry_kind));
    const amtColor = d.colorRole === 'expense_red' ? 'var(--expense-text)' : d.colorRole === 'income_green' ? 'var(--income-text)' : 'var(--text-primary)';
    const receiptBtn = d.driveFileId
      ? (isLocalReceiptId(d.driveFileId)
        ? `<button type="button" class="btn btn-secondary btn-sm" onclick="window.OBB.app.previewReceiptByDriveId(${esc(JSON.stringify(d.driveFileId))})">${icons.render('gdrive', 14)} 看本机小票</button>`
        : `<a class="btn btn-secondary btn-sm" href="${esc(GoogleDrive.viewUrl(d.driveFileId))}" target="_blank" rel="noopener">${icons.render('gdrive', 14)} 看小票原图</a>`)
      : '';

    const actionBtns = [];
    if (standalone && t.status === 'posted' && !isPeriodLocked) {
      actionBtns.push(`<button type="button" class="btn btn-primary btn-sm" onclick="window.OBB.app.editStandaloneTx('${esc(t.id)}')">${icons.render('edit', 14)} 修改这笔</button>`);
      if (canFlipKind) {
        actionBtns.push(`<button type="button" class="btn btn-secondary btn-sm" onclick="window.OBB.app.flipStandaloneTxKind('${esc(t.id)}')">${icons.render('repeat', 14)} ${flipLabel}</button>`);
      }
      actionBtns.push(`<button type="button" class="btn btn-secondary btn-sm" style="color:var(--expense-text);border-color:var(--expense-border);" onclick="window.OBB.app.voidStandaloneTx('${esc(t.id)}')">${icons.render('trash', 14)} 删除这笔</button>`);
      if (!isAdjusting) {
        actionBtns.push(`<button type="button" class="btn btn-ghost btn-sm" onclick="window.OBB.app.reverseStandaloneTx('${esc(t.id)}')">红字对冲</button>`);
      }
    } else if (t.status === 'posted' && isPeriodLocked && !isAdjusting) {
      actionBtns.push(`<button type="button" class="btn btn-primary btn-sm" onclick="window.OBB.app.reverseStandaloneTx('${esc(t.id)}')">一键红字对冲（本期冲销）</button>`);
    } else if (!standalone && t.status === 'posted') {
      actionBtns.push(`<button type="button" class="btn btn-primary btn-sm" onclick="window.OBB.app.selectItem('doc','${esc(t.source_doc_id)}')">打开关联单据处理</button>`);
      if (!isAdjusting) {
        actionBtns.push(`<button type="button" class="btn btn-secondary btn-sm" onclick="window.OBB.app.reverseStandaloneTx('${esc(t.id)}')">一键红字对冲</button>`);
      }
    } else if (standalone && t.status === 'void') {
      actionBtns.push(`<button type="button" class="btn btn-primary btn-sm" onclick="window.OBB.app.restoreStandaloneTx('${esc(t.id)}')">恢复入账</button>`);
    }
    if (receiptBtn) actionBtns.push(receiptBtn);

    const hintZh = t.status === 'void'
      ? '这笔流水已删除作废，不计入余额与报表；如需恢复点上方「恢复入账」。'
      : isAdjusting
        ? '这是红字对冲冲销分录，用于抵消原分录并保留完整审计轨迹。'
        : isPeriodLocked
          ? `该日期（${t.date}）位于已关账期内（关账至 ${lockDate}），不能直接删除；点上方「一键红字对冲」即可在当前开放期自动生成反向冲销分录。`
          : !standalone
            ? '由关联单据自动生成：可点「打开关联单据处理」退回草稿/作废，或直接点「一键红字对冲」。'
            : '可直接修改、切换支出/收入、删除（自动回退余额，可在已删除列表恢复），或点「红字对冲」生成反向冲销分录留痕。';

    return `
      <div class="m-group" style="padding:14px var(--space-4);">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:var(--space-3);">
          <div style="min-width:0;">
            <div style="font-size:var(--fs-xl);font-weight:700;">${esc(titleZh)}</div>
            <div style="font-size:var(--fs-sm);color:var(--text-secondary);margin-top:var(--space-1);">${esc(t.date)} · ${esc(zhEntryKind(t.entry_kind))} · ${esc(zhStatus(t.status))}</div>
          </div>
          <div class="num" style="font-size:var(--fs-xl);font-weight:700;color:${amtColor};flex-shrink:0;">${fmt(t.total_cents)}</div>
        </div>
        ${actionBtns.length ? `<div class="jm-detail-actions">${actionBtns.join('')}</div>` : ''}
      </div>
      <div class="m-group" style="padding:var(--space-3) 14px;font-size:var(--fs-xs);margin-top:10px;">
        <div style="font-weight:700;margin-bottom:6px;color:var(--text-secondary);">复式借贷分录</div>${linesTable(d.lines)}
      </div>
      <div style="font-size:var(--fs-xs);color:var(--text-tertiary);margin-top:10px;line-height:1.5;">${esc(hintZh)}</div>`;
  }
  const doc = d.document;
  const actions = (doc.allowedActions || []).filter((a) => !['edit', 'delete', 'send'].includes(a));
  const sumZh = String(doc.summary || '').replace(/^Bill\s+[A-Z0-9-]+\s*·\s*/i, '应付账单 · ').replace(/^Invoice\s+[A-Z0-9-]+\s*·\s*/i, '发票 · ');
  return `
    <div class="m-group" style="padding:14px var(--space-4);">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:var(--space-3);">
        <div style="min-width:0;">
          <div style="font-size:var(--fs-xl);font-weight:700;display:flex;align-items:center;gap:var(--space-2);flex-wrap:wrap;">${esc(doc.docNumber)}
            ${doc.lockedReason ? `<span class="pill pill-locked">${icons.render('lock', 12)} ${esc(zhStatus(doc.status))} 已锁定</span>` : `<span class="pill pill-subtle">草稿</span>`}</div>
          <div style="font-size:var(--fs-sm);color:var(--text-secondary);margin-top:var(--space-1);">${esc(sumZh)}${doc.dueDate ? ` · 到期 ${esc(doc.dueDate)}` : ''}</div>
        </div>
        <div class="num" style="font-size:var(--fs-xl);font-weight:700;color:${doc.docType === 'invoice' ? 'var(--income-text)' : 'var(--expense-text)'};flex-shrink:0;">${fmt(doc.totalCents)}</div>
      </div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:10px;">
        <span class="pill pill-subtle">小计 ${fmt(doc.subtotalCents)}</span>
        ${doc.taxCents ? `<span class="pill pill-tax">税 ${fmt(doc.taxCents)}</span>` : ''}
        ${doc.paidCents && doc.docType === 'invoice' ? `<span class="pill pill-income">已收 ${fmt(doc.paidCents)}</span>` : ''}
        ${doc.openCents > 0 && doc.lockedReason && doc.docType === 'invoice' ? `<span class="pill pill-expense">未收 ${fmt(doc.openCents)}</span>` : doc.openCents > 0 && doc.lockedReason && doc.docType === 'bill' ? `<span class="pill pill-expense">未付 ${fmt(doc.openCents)}</span>` : ''}
      </div>
    </div>
    ${d.postedLines?.length ? `<div class="m-group" style="padding:var(--space-3) 14px;margin-top:10px;font-size:var(--fs-xs);"><div style="font-weight:700;margin-bottom:6px;color:var(--text-secondary);">已入账分录</div>${linesTable(d.postedLines)}</div>` : ''}
    ${doc.lockedReason ? `<div style="font-size:var(--fs-xs);color:var(--locked-text);margin-top:var(--space-2);">${esc(doc.lockedReason)}</div>` : ''}
    <div style="display:flex;gap:var(--space-2);flex-wrap:wrap;margin-top:var(--space-3);">
      ${doc.docType === 'invoice' ? `<button class="btn btn-primary btn-sm" onclick="window.OBB.app.closeModal('obb-tx-sheet'); window.OBB.app.openInvoicesWorkspace('detail', { docId: '${esc(doc.id)}' })">打开完整发票 / 打印</button>` : ''}
      ${doc.docType === 'contract' ? `<button class="btn btn-primary btn-sm" onclick="window.OBB.app.closeModal('obb-tx-sheet'); window.OBB.app.openContractsWorkspace('detail', { docId: '${esc(doc.id)}' })">打开合同 / 转发票</button>` : ''}
      ${doc.docType === 'pay_run' ? `<button class="btn btn-primary btn-sm" onclick="window.OBB.app.closeModal('obb-tx-sheet'); window.OBB.app.jmPayOpenRunDetail('${esc(doc.id)}')">工资条详情 / 打印</button>` : ''}
      ${actions.map((a) => `<button class="btn btn-secondary btn-sm" onclick="window.OBB.app.docAction('${esc(doc.id)}','${a}')">${ACTION_LABEL[a] || a}</button>`).join('')}
      ${doc.lockedReason ? `<button class="btn btn-secondary btn-sm" style="border-color:var(--locked-border);color:var(--locked-text);" onclick="window.OBB.app.triggerLockTest('${esc(doc.id)}')">${icons.render('shield', 14)} 试试直接改金额</button>` : ''}
    </div>
    <div id="tx-lock-test-feedback" style="display:none;margin-top:10px;font-size:var(--fs-xs);"></div>`;
}

export function renderDetail() {
  const box = $('wb-tx-detail-box');
  if (box) box.innerHTML = buildDetailBodyHtml();
}

export function editStandaloneTx(txId) {
  try {
    const d = tool('get_document_detail', { id: txId });
    if (d?.entityType !== 'transaction') return;
    const t = d.transaction, isInc = t.entry_kind === 'income' || d.colorRole === 'income_green', lines = d.lines || [];
    const payLine = lines.find((l) => /^10[0-9]{2}$|^2000$|^2100$/.test(String(l.code)));
    const catLine = lines.find((l) => l !== payLine && !/^22[0-9]{2}$|^12[0-9]{2}$|^13[0-9]{2}$/.test(String(l.code)));
    closeModal('obb-tx-sheet');
    wb.manual?.open?.(isInc ? 'income' : 'expense', {
      txId: t.id, amount: centsToArg(t.total_cents), taxAmount: t.tax_cents > 0 ? centsToArg(t.tax_cents) : undefined,
      date: t.date, memo: t.memo || '', customer: t.contact || '', merchant: t.contact || '',
      expenseAccount: !isInc ? catLine?.code : undefined, revenueAccount: isInc ? catLine?.code : undefined, paymentAccount: payLine?.code,
    });
  } catch (e) { toast(explain(e), 'error'); }
}

export function flipStandaloneTxKind(txId) {
  try {
    const d = tool('get_document_detail', { id: txId });
    if (d?.entityType !== 'transaction' || !d.transaction) return;
    const curKind = d.transaction.entry_kind === 'income' ? 'income' : 'expense';
    const nextKind = curKind === 'income' ? 'expense' : 'income';
    rpc('ledger.amendStandaloneJournal', { bookId: wb.book, txId, entryKind: nextKind });
    closeModal('obb-tx-sheet');
    persist();
    wb.onRenderAll?.();
    toast(`已将这笔流水转为${nextKind === 'income' ? '收入' : '支出'} ✓`, 'ok');
  } catch (e) { toast(explain(e), 'error'); }
}

export function voidStandaloneTx(txId) {
  try {
    closeModal('obb-tx-sheet');
    rpc('ledger.voidJournal', { bookId: wb.book, txId, standaloneOnly: true });
    if (wb.selected?.kind === 'tx' && wb.selected.id === txId) wb.selected = null;
    persist();
    wb.onRenderAll?.();
    toast(
      `已删除这笔流水并回退余额 ✓ <button class="btn btn-secondary btn-xs" style="margin-left:var(--space-2);" onclick="window.OBB.app.restoreStandaloneTx('${esc(txId)}')">撤销恢复</button>`,
      'ok',
    );
  } catch (e) { toast(explain(e), 'error'); }
}

export function reverseStandaloneTx(txId) {
  try {
    closeModal('obb-tx-sheet');
    const lockDate = getBookLockDate();
    const t = today();
    const adjustingDate = lockDate && t <= lockDate ? nextDayIso(lockDate) : t;
    const res = rpc('period.adjustEntry', {
      bookId: wb.book,
      originalTxId: txId,
      adjustingDate,
      memo: '红字对冲冲销',
    });
    if (res?.adjustingTransactionId) {
      wb.selected = { kind: 'tx', id: res.adjustingTransactionId };
    }
    persist();
    wb.onRenderAll?.();
    toast(`已生成红字对冲分录（${esc(adjustingDate)}），原账余额已完全抵消 ✓`, 'ok');
  } catch (e) { toast(explain(e), 'error'); }
}

export function restoreStandaloneTx(txId) {
  try {
    closeModal('obb-tx-sheet');
    rpc('ledger.restoreTransactions', { bookId: wb.book, txIds: [txId] });
    wb.selected = { kind: 'tx', id: txId };
    persist();
    wb.onRenderAll?.();
    toast('已恢复这笔流水为入账状态 ✓', 'ok');
  } catch (e) { toast(explain(e), 'error'); }
}
