// 用途：待确认卡片 1 秒改数弹窗（支持算式求值、支出/收入方向互转、分类与付款账户修改与确认入账）。

import { recordApprovedProposalCard, bindPostApproveReceipt } from './direct-entry.mjs';
import { recordFriction } from './self-evolve-ui.mjs';
import {
  wb, $, esc, today, uid, fmt, centsToArg, persist, rpc, tool, acctName, act,
} from './wb-state.mjs';

let editing = null;
let onLearnMerchantCb = null;

export function bindProposalEditLearnMerchant(fn) {
  onLearnMerchantCb = fn;
}

function bookInfo() {
  try { return rpc('book.get', { bookId: wb.book }); } catch { return null; }
}

function popoverCents() {
  const raw = ($('popover-input-amount')?.value || '').trim().replace(/[$,\s]/g, '').replace(/×/g, '*').replace(/÷/g, '/').replace(/−/g, '-');
  const r = rpc('keypad.evaluate', { expression: raw });
  return r.valid ? r.cents : null;
}

function selectedPopoverKind() {
  const el = $('popover-input-kind');
  if (el && !$('popover-kind-row')?.hidden) {
    return el.value === 'income' ? 'income' : 'expense';
  }
  return editing?.payload?.entryKind === 'income' ? 'income' : 'expense';
}

function populatePopoverAccounts(targetKind) {
  const allAccts = (() => {
    try {
      rpc('ledger.ensureCatalog', { bookId: wb.book, includeCash: true });
      return rpc('ledger.accountBalances', { bookId: wb.book }).accounts || [];
    } catch { return []; }
  })();
  const isInc = targetKind === 'income';
  const accts = allAccts.filter((a) => a.kind === (isInc ? 'revenue' : 'expense') && !a.archived);
  const currentCode = isInc
    ? (editing?.payload?.revenueAccount || '4000')
    : (editing?.payload?.expenseAccount || '9270');
  const pickCode = accts.some((a) => a.code === currentCode) ? currentCode : (isInc ? '4000' : '9270');
  const acctSel = $('popover-input-account');
  if (acctSel) {
    acctSel.innerHTML = accts.map((a) => `<option value="${esc(a.code)}"${a.code === pickCode ? ' selected' : ''}>${esc(acctName(a.code, a.name))}</option>`).join('');
    acctSel.onchange = updatePopoverPreview;
  }
  const paySel = $('popover-input-payment');
  if (paySel) {
    const payAccts = allAccts.filter((a) => (a.kind === 'asset' || a.kind === 'liability') && !['1100', '1200', '1210', '2100', '2200', '2210', '2220', '2300'].includes(a.code) && !a.archived);
    const curPay = editing?.payload?.depositAccount || editing?.payload?.paymentAccount || '1000';
    paySel.innerHTML = payAccts.map((a) => `<option value="${esc(a.code)}"${a.code === curPay ? ' selected' : ''}>${esc(acctName(a.code, a.name))}</option>`).join('');
  }
  const m = (editing?.payload?.merchant || editing?.payload?.customer || '').trim();
  const hint = $('popover-account-hint');
  if (hint) {
    hint.textContent = (!isInc && m) ? `改了分类或付款卡，我会记住：以后「${m}」都这样记。` : '';
  }
}

function updatePopoverPreview() {
  const box = $('popover-split-preview');
  if (!box || !editing) return;
  const cents = popoverCents();
  if (cents === null || cents <= 0) {
    box.innerHTML = '<div style="color:var(--expense-text);font-size:var(--fs-xs);margin-top:6px;">请输入正数金额或有效算式（如 1446+150）</div>';
    return;
  }
  if (editing.actionKind !== 'post_journal') {
    box.innerHTML = `<div style="font-size:var(--fs-xs);margin-top:6px;">核销 ${fmt(cents)}</div>`;
    return;
  }
  const p = editing.payload || {};
  const bk = bookInfo() || wb.manifest?.book || {};
  const selRate = $('popover-input-taxrate')?.value;
  const rate = selRate !== undefined && selRate !== '' ? Number(selRate) : (p.taxRate ?? bk.defaultSalesTaxRate ?? 0);
  const isGross = $('popover-input-taxmode') ? $('popover-input-taxmode').value !== 'net' : (p.amountIsGross !== false);
  const isIncome = selectedPopoverKind() === 'income';
  let itcEligible = true;
  let mealsPercent = 100;
  if (!isIncome) {
    const selAcct = $('popover-input-account')?.value || p.expenseAccount;
    try {
      const acct = (rpc('ledger.accountBalances', { bookId: wb.book }).accounts || []).find((a) => a.code === selAcct);
      itcEligible = acct?.itcEligible !== false;
      mealsPercent = acct?.mealsPercent ?? 100;
    } catch { /* fallback */ }
  }
  const r = rpc('entry.computeTax', {
    amount: Number(centsToArg(cents)), rate, amountIsGross: isGross,
    type: isIncome ? 'income' : 'expense', gstRegistered: Boolean(bk.taxRegistered), itcEligible,
    country: bk.country || 'CA', region: bk.region || '', mealsPercent,
  });
  if (!isIncome && (!bk.taxRegistered || !itcEligible)) {
    const why = !bk.taxRegistered ? '未登记税号，进项税 $0.00' : '该分类不可退进项税';
    const rcptTax = rate > 0 ? Math.round(isGross ? r.grossCents - r.grossCents / (1 + rate) : r.grossCents - cents) : 0;
    box.innerHTML = `<div style="display:flex;gap:var(--space-2);margin-top:var(--space-2);flex-wrap:wrap;font-size:var(--fs-xs);"><span class="pill pill-subtle">全额入成本 ${fmt(r.grossCents)}</span><span style="color:var(--text-tertiary);">${rcptTax > 0 ? `小票含税 ${fmt(rcptTax)} · ` : ''}${why}</span></div>`;
    return;
  }
  const comps = (r.components || []).filter((c) => c.cents > 0);
  const compPills = comps.length > 1 || mealsPercent < 100
    ? comps.map((c) => {
      if (isIncome) return `<span class="pill pill-tax">${c.type} ${fmt(c.cents)}</span>`;
      if (c.type === 'PST') return `<span class="pill pill-subtle">PST ${fmt(c.cents)} 计入成本不可抵</span>`;
      if (c.type === 'QST') return `<span class="pill pill-tax">QST ${fmt(c.recoverableCents ?? c.cents)} 可抵扣单独申报</span>`;
      return `<span class="pill pill-tax">${c.type} ${fmt(c.recoverableCents ?? c.cents)} 可抵扣进项税</span>`;
    }).join('') + (mealsPercent < 100 && !isIncome ? '<span style="color:var(--text-tertiary);">餐饮进项税只抵一半</span>' : '')
    : '';
  box.innerHTML = `<div style="display:flex;gap:var(--space-2);margin-top:var(--space-2);flex-wrap:wrap;font-size:var(--fs-xs);"><span class="pill pill-subtle">净额 ${fmt(r.netCents)}</span><span class="pill pill-tax">税 ${fmt(r.lineTaxCents)}</span>${compPills}<span style="color:var(--text-tertiary);">合计 ${fmt(r.grossCents)} · 自动精算</span></div>`;
}

export function onEditPopoverKindChange() {
  if (!editing) return;
  populatePopoverAccounts(selectedPopoverKind());
  updatePopoverPreview();
}

export function openEditPopover(id) {
  editing = tool('list_pending_proposals').proposals.find((p) => p.proposalId === id);
  if (!editing) return;
  const cents = editing.actionKind === 'record_doc_payment' ? editing.payload.paymentCents : editing.payload.amountCents;
  $('popover-input-amount').value = centsToArg(cents);
  $('popover-input-amount').oninput = updatePopoverPreview;
  const isJournal = editing.actionKind === 'post_journal' && !Array.isArray(editing.payload?.lines);
  const origKind = editing.payload?.entryKind === 'income' ? 'income' : 'expense';
  const kindRow = $('popover-kind-row');
  if (kindRow) {
    kindRow.hidden = !isJournal;
    const kindSel = $('popover-input-kind');
    if (kindSel && isJournal) {
      kindSel.value = origKind;
      kindSel.onchange = onEditPopoverKindChange;
    }
  }
  const taxRow = $('popover-tax-row');
  if (taxRow) {
    taxRow.hidden = !isJournal;
    if (isJournal) {
      const curRate = Number(editing.payload.taxRate ?? wb.manifest.book.defaultSalesTaxRate ?? 0);
      const rateSel = $('popover-input-taxrate');
      const modeSel = $('popover-input-taxmode');
      if (rateSel) {
        const rates = [...new Set([0, curRate, 0.05, 0.12, 0.13, 0.14, 0.14975, 0.15])].sort((a, b) => a - b);
        rateSel.innerHTML = rates.map((r) => `<option value="${r}"${Math.abs(r - curRate) < 0.0001 ? ' selected' : ''}>${r === 0 ? '免税 0%' : `${(r * 100).toFixed(3).replace(/\.?0+$/, '')}%`}</option>`).join('');
        rateSel.onchange = updatePopoverPreview;
      }
      if (modeSel) {
        modeSel.value = editing.payload.amountIsGross === false ? 'net' : 'gross';
        modeSel.onchange = updatePopoverPreview;
      }
    }
  }
  const showAccts = isJournal;
  if ($('popover-account-row')) $('popover-account-row').hidden = !showAccts;
  if ($('popover-payment-row')) $('popover-payment-row').hidden = !showAccts;
  if (showAccts) populatePopoverAccounts(origKind);
  updatePopoverPreview();
  $('edit-popover-overlay').classList.add('active', 'open');
  $('edit-popover-overlay').style.display = 'flex';
  setTimeout(() => $('popover-input-amount').select(), 30);
}

export function closeEditPopover() {
  $('edit-popover-overlay').classList.remove('active', 'open');
  $('edit-popover-overlay').style.display = 'none';
  editing = null;
}

export function saveEditPopover() {
  const cents = popoverCents();
  if (!editing || cents === null || cents <= 0) return;
  const snapProp = editing;
  const isJournal = editing.actionKind === 'post_journal' && !Array.isArray(editing.payload?.lines);
  const origKind = editing.payload?.entryKind === 'income' ? 'income' : 'expense';
  const targetKind = isJournal ? selectedPopoverKind() : origKind;
  const kindChanged = isJournal && targetKind !== origKind;
  const id = editing.proposalId;
  const rateSel = $('popover-input-taxrate');
  const modeSel = $('popover-input-taxmode');
  const newAcct = !$('popover-account-row')?.hidden ? $('popover-input-account')?.value || '' : '';
  const newPay = !$('popover-payment-row')?.hidden ? $('popover-input-payment')?.value || '' : '';
  const acctLabel = $('popover-input-account')?.selectedOptions?.[0]?.textContent || newAcct;
  const merchant = (editing.payload?.merchant || editing.payload?.customer || '').trim();

  closeEditPopover();

  if (kindChanged) {
    const pl = snapProp.payload || {};
    const targetInc = targetKind === 'income';
    const nextArgs = {
      idempotency_key: uid(),
      amount: centsToArg(cents),
      date: pl.date || today(),
      amount_is_gross: modeSel?.value ? modeSel.value !== 'net' : (pl.amountIsGross !== false),
      memo: pl.memo || undefined,
      drive_file_id: pl.driveFileId || undefined,
      book_kind: pl.bookKind || undefined,
      source_ref: snapProp.sourceRef || pl.memo || '',
      reasoning: `老板在确认弹窗将方向改为${targetInc ? '收入' : '支出'}并确认入账`,
    };
    if (rateSel && rateSel.value !== '') nextArgs.tax_rate = Number(rateSel.value);
    if (targetInc) {
      nextArgs.treat_as_new_income = true;
      if (merchant) nextArgs.customer = merchant;
      nextArgs.revenue_account = newAcct || '4000';
      nextArgs.deposit_account = newPay || pl.depositAccount || pl.paymentAccount || '1000';
    } else {
      if (merchant) nextArgs.merchant = merchant;
      nextArgs.expense_account = newAcct || '9270';
      nextArgs.payment_account = newPay || pl.paymentAccount || pl.depositAccount || '1000';
    }
    const ok = act(() => {
      tool('resolve_proposal', { proposal_id: id, decision: 'reject', reason: '已切换方向重新入账' });
      const staged = tool(targetInc ? 'propose_income_or_payment' : 'propose_expense', nextArgs);
      const nextProp = (tool('list_pending_proposals').proposals || []).find((p) => p.proposalId === staged?.proposalId) || null;
      const res = tool('resolve_proposal', { proposal_id: staged.proposalId, decision: 'approve' });
      bindPostApproveReceipt(res);
      if (nextProp) recordApprovedProposalCard(nextProp, res);
      persist();
      return true;
    }, `已转为${targetInc ? '收入' : '支出'}并入账 ✓`);
    if (ok) wb.onBibiCelebrate?.('已入账 ✓');
    return;
  }

  const key = snapProp.actionKind === 'record_doc_payment' ? 'paymentCents' : 'amountCents';
  const override = { [key]: cents };
  if (snapProp.actionKind === 'post_journal') {
    if (rateSel && rateSel.value !== '') override.taxRate = Number(rateSel.value);
    if (modeSel && modeSel.value) override.amountIsGross = modeSel.value !== 'net';
  }
  const isExpense = targetKind !== 'income' && isJournal;
  const changedAcct = isJournal && newAcct && newAcct !== (isExpense ? snapProp.payload.expenseAccount : snapProp.payload.revenueAccount);
  if (changedAcct) {
    if (isExpense) override.expenseAccount = newAcct;
    else override.revenueAccount = newAcct;
  }
  const origPay = isExpense ? (snapProp.payload.paymentAccount || '1000') : (snapProp.payload.depositAccount || snapProp.payload.paymentAccount || '1000');
  const changedPay = isJournal && newPay && newPay !== origPay;
  if (changedPay) {
    if (isExpense) override.paymentAccount = newPay;
    else override.depositAccount = newPay;
  }
  const finalAcct = newAcct || snapProp.payload.expenseAccount;
  const finalPay = newPay || origPay;
  const ok = act(() => {
    const res = tool('resolve_proposal', { proposal_id: id, decision: 'approve', override });
    bindPostApproveReceipt(res);
    recordApprovedProposalCard(snapProp, res, override);
    persist();
    return true;
  }, '已按确认金额入账。');
  if (ok) wb.onBibiCelebrate?.('已入账 ✓');
  if (ok) recordFriction('proposal_override', merchant || newAcct || key, override);
  if (ok && isExpense && (changedAcct || changedPay) && merchant) {
    onLearnMerchantCb?.(merchant, finalAcct, acctLabel, changedPay ? finalPay : undefined);
  }
}
