// 用途：分级直录门禁（L0 确定性记账与清晰小票自动入账）、5 秒防重锁与小票算术核验流水线。

import { appendChatExchange } from './chat-history.mjs';
import {
  bindLearnMerchant, bindReceiptRestoreHook, bindDriveConnectHook, bindForgetGuardHook,
  resetCardsStoreForTest, getBookMeta,
  hydrateDirectEntriesBook, syncDirectEntriesBook, getDirectEntries, persistDirectEntries,
  clearDirectEntries, pushDirectCard,
  renderSingleDirectCardHtml, renderDirectCardByRef, renderOrphanDirectCardsHtml, renderDirectEntryCardsHtml,
  openDirectAmendModal, onDirectAmendKindChange, saveDirectAmendModal, voidDirectEntry, reeditVoidedEntry, previewDirectReceipt, dismissDirectCards,
} from './direct-entry-cards.mjs';
import { hasSemanticResidualConflict, hasUncertainIntent } from './quick-parse.mjs';
import { inferReceiptPaymentMethod, normalizePaymentMethodHint } from './receipt-merchants.mjs';
import { parseReceiptText, receiptAmountRows, receiptTotalCheck, isReceiptTaxExempt } from './receipt-parse.mjs';
import {
  isLocalReceiptId, extractLocalReceiptId, makeLocalDriveId,
  bindReceiptToTransaction, bindPostApproveReceipt,
} from './receipt-queue.mjs';
import {
  wb, nowIso, today, uid, fmt, toast, explain, persist, tool, acctName,
} from './wb-state.mjs';

export {
  bindPostApproveReceipt,
  bindLearnMerchant, bindReceiptRestoreHook, bindDriveConnectHook,
  getBookMeta,
  hydrateDirectEntriesBook, syncDirectEntriesBook, getDirectEntries, persistDirectEntries,
  clearDirectEntries, pushDirectCard,
  renderSingleDirectCardHtml, renderDirectCardByRef, renderOrphanDirectCardsHtml, renderDirectEntryCardsHtml,
  openDirectAmendModal, onDirectAmendKindChange, saveDirectAmendModal, voidDirectEntry, reeditVoidedEntry, previewDirectReceipt, dismissDirectCards,
};

import { getAutoSavePolicy, TAX_SENSITIVE_ACCOUNTS } from './auto-save-policy.mjs';

export const DIRECT_ENTRY_MAX_CENTS = 100_000; // Strictly < $1,000.00（设置里只能调低，不能调高）
export const DIRECT_SUBMIT_WINDOW_MS = 5_000;

const ALLOWED_DIRECT_SOURCES = new Set(['l0_single', 'l0_batch', 'receipt']);
const ALLOWED_DIRECT_TOOLS = new Set(['propose_expense', 'propose_income_or_payment']);
const DISCOUNT_ROW_RE = /discount|coupon|saving|savings|\bsave\b|promo|rebate|优惠|優惠|折扣|减免/i;

const inFlightGuards = new Set();
const recentGuards = new Map(); // sig -> timestampMs
let onEntryRecorded = null;

export function bindEntryRecordedHook(fn) { onEntryRecorded = fn; }

export function clearDirectEntryGuards() {
  inFlightGuards.clear();
  recentGuards.clear();
}

export function resetDirectEntriesMemoryForTest() {
  resetCardsStoreForTest();
  inFlightGuards.clear();
  recentGuards.clear();
}

export function normalizeGuardText(text) {
  return String(text || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function makeSubmitGuardKey(rawText, receiptId = '', bookId = wb.book) {
  return `${bookId || 'default'}::${normalizeGuardText(rawText)}::${String(receiptId || '')}`;
}

bindForgetGuardHook((card) => {
  if (card) recentGuards.delete(makeSubmitGuardKey(card.rawText, card.receiptId, card.bookId));
});

export function claimSubmitGuard(rawText, receiptId = '', nowMs = Date.now()) {
  const key = makeSubmitGuardKey(rawText, receiptId);
  if (inFlightGuards.has(key)) return { allowed: false, reason: 'in_flight', key };
  const prev = recentGuards.get(key);
  if (prev && nowMs - prev < DIRECT_SUBMIT_WINDOW_MS) return { allowed: false, reason: 'recent_duplicate', key };
  inFlightGuards.add(key);
  return { allowed: true, key };
}

export function finishSubmitGuard(key, committed = false, nowMs = Date.now()) {
  inFlightGuards.delete(key);
  if (committed) recentGuards.set(key, nowMs);
  for (const [k, ts] of recentGuards.entries()) {
    if (nowMs - ts >= DIRECT_SUBMIT_WINDOW_MS * 2) recentGuards.delete(k);
  }
}

/** Validates printed receipt clarity, printed arithmetic, and staged proposal consistency (±$0.02). */
export function checkReceiptArithmetic(parsedReceipt, lines = [], proposal = null) {
  const merchant = String(parsedReceipt?.merchant || '').trim();
  const amount = Number(parsedReceipt?.amount);
  if (!merchant || merchant.length < 2 || merchant === '小票') return { ok: false, reason: 'missing_merchant' };
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, reason: 'missing_amount' };
  const rows = Array.isArray(lines) && lines.length ? receiptAmountRows(lines) : [];
  const subRow = rows.find((r) => r.kind === 'subtotal');
  const subtotal = Number.isFinite(Number(parsedReceipt?.subtotal)) && Number(parsedReceipt.subtotal) > 0
    ? Number(parsedReceipt.subtotal)
    : subRow?.amount;
  const taxRows = subRow ? rows.filter((r) => r.index > subRow.index && r.kind === 'tax') : rows.filter((r) => r.kind === 'tax');
  const taxFromRows = taxRows.length ? taxRows.reduce((s, r) => s + r.amount, 0) : undefined;
  const parsedTax = parsedReceipt?.taxAmount !== undefined && parsedReceipt?.taxAmount !== null && Number.isFinite(Number(parsedReceipt.taxAmount))
    ? Number(parsedReceipt.taxAmount)
    : undefined;
  const exemptZero = taxFromRows === undefined && parsedTax === undefined && (
    isReceiptTaxExempt(lines, amount) || (subtotal !== undefined && Math.abs(subtotal - amount) <= 0.02)
  );
  const tax = taxFromRows !== undefined ? taxFromRows : (parsedTax !== undefined ? parsedTax : (exemptZero ? 0 : undefined));

  const discounts = subRow
    ? rows.filter((r) => r.index > subRow.index && r.kind === 'item' && DISCOUNT_ROW_RE.test(r.label))
      .reduce((s, r) => s + Math.abs(r.amount), 0)
    : 0;

  if (subtotal !== undefined && tax !== undefined) {
    const directDiff = Math.abs((subtotal + tax) - amount);
    const discDiff = discounts > 0 ? Math.abs((subtotal - discounts + tax) - amount) : directDiff;
    if (Math.min(directDiff, discDiff) > 0.02) {
      return { ok: false, reason: 'receipt_arithmetic_mismatch', subtotal, tax, total: amount };
    }
  }

  if (proposal) {
    const expectedTotalCents = Math.round(amount * 100);
    const propTotalCents = Number(proposal.totalCents);
    const propSubCents = Number(proposal.subtotalCents);
    const propTaxCents = Number(proposal.taxCents);
    if (Number.isFinite(propTotalCents) && Math.abs(propTotalCents - expectedTotalCents) > 2) {
      return { ok: false, reason: 'receipt_arithmetic_mismatch', subtotal, tax, total: amount };
    }
    if (subtotal !== undefined && Number.isFinite(propSubCents)) {
      const effectiveSub = discounts > 0 && Math.abs((subtotal - discounts + (tax || 0)) - amount) <= 0.02
        ? subtotal - discounts
        : subtotal;
      if (Math.abs(propSubCents - Math.round(effectiveSub * 100)) > 2) {
        return { ok: false, reason: 'receipt_arithmetic_mismatch', subtotal, tax, total: amount };
      }
    }
    if (tax !== undefined && Number.isFinite(propTaxCents)) {
      if (Math.abs(propTaxCents - Math.round(tax * 100)) > 2) {
        return { ok: false, reason: 'receipt_arithmetic_mismatch', subtotal, tax, total: amount };
      }
    }
  }
  return { ok: true, merchant, amount, subtotal, tax };
}

/** Pure deterministic gate deciding whether a staged proposal may auto-post directly. */
export function evaluateDirectEntryGate({ source, rawText = '', parsed = null, staged = null, proposal = null, receiptMeta = null, book = null } = {}) {
  if (!ALLOWED_DIRECT_SOURCES.has(source)) return { allow: false, reason: 'disallowed_source' };
  if (parsed?.residualConflict || (rawText && hasSemanticResidualConflict(rawText))) {
    return { allow: false, reason: 'semantic_residual_conflict' };
  }
  if (source !== 'receipt' && rawText && hasUncertainIntent(rawText)) {
    return { allow: false, reason: 'uncertain_intent' };
  }
  const toolName = proposal?.toolName || parsed?.tool || '';
  if (!ALLOWED_DIRECT_TOOLS.has(toolName)) return { allow: false, reason: 'disallowed_tool' };

  const actionKind = proposal?.actionKind || '';
  if (actionKind !== 'post_journal') return { allow: false, reason: 'not_post_journal' };

  const pl = proposal?.payload || {};
  if (staged?.details?.blindInvoiceMatch === true || pl.blindInvoiceMatch === true) return { allow: false, reason: 'blind_invoice_match' };
  if (Array.isArray(pl.lines) && pl.lines.length > 0) return { allow: false, reason: 'custom_journal_lines' };

  const totalCents = Number(proposal?.totalCents ?? staged?.card?.totalCents ?? 0);
  const policy = getAutoSavePolicy();
  if (!Number.isFinite(totalCents) || totalCents <= 0 || totalCents >= DIRECT_ENTRY_MAX_CENTS) {
    return { allow: false, reason: 'amount_out_of_direct_range' };
  }
  if (policy.maxCents === 0) return { allow: false, reason: 'autosave_off' };
  if (totalCents > policy.maxCents && policy.maxCents < DIRECT_ENTRY_MAX_CENTS) return { allow: false, reason: 'above_user_limit' };
  if (policy.taxGuard && toolName === 'propose_expense' && TAX_SENSITIVE_ACCOUNTS.has(String(pl.expenseAccount || ''))) {
    return { allow: false, reason: 'tax_sensitive' };
  }
  if (Array.isArray(pl.sameDayMatches) && pl.sameDayMatches.length > 0) return { allow: false, reason: 'same_day_duplicate' };
  if (pl.amountAnomaly) return { allow: false, reason: 'amount_anomaly' };

  const lockedThrough = book?.lockDate || book?.metadata?.lockDate || book?.lockedThroughDate || book?.periodLockedThrough || '';
  if (lockedThrough && pl.date && String(pl.date) <= String(lockedThrough)) return { allow: false, reason: 'period_locked' };

  if (source === 'receipt') {
    if (receiptMeta?.ocrAmountConflict) return { allow: false, reason: 'receipt_amount_conflict' };
    const arith = checkReceiptArithmetic(receiptMeta?.parsed || receiptMeta, receiptMeta?.lines || [], proposal);
    if (!arith.ok) return { allow: false, reason: arith.reason };
  }
  return { allow: true, reason: 'ok' };
}

function findPendingProposalById(proposalId) {
  if (!proposalId) return null;
  try {
    return (tool('list_pending_proposals').proposals || []).find((p) => p.proposalId === proposalId) || null;
  } catch {
    return null;
  }
}

export function formatDirectMemo(rawMemo, entryKind, party = '') {
  const m = String(rawMemo || '').trim();
  const p = String(party || '').trim();
  if (entryKind === 'income') {
    if (!m || /^income$/i.test(m)) return p ? `收款 · ${p}` : '收入';
    const fromMatch = m.match(/^income\s+from\s+(.+)$/i);
    if (fromMatch) return `收款 · ${fromMatch[1].trim()}`;
  }
  return m || p || (entryKind === 'income' ? '收入' : '支出');
}

function buildCardFromResolved({ proposal, resolved, book, rawText, receiptId, override = null }) {
  const pl = { ...(proposal.payload || {}), ...(override || {}) };
  const txId = resolved?.proposal?.resolvedEntityId || '';
  const entryKind = pl.entryKind === 'income' ? 'income' : 'expense';
  const accountCode = entryKind === 'income' ? (pl.revenueAccount || '4000') : (pl.expenseAccount || '9270');
  const paymentAccountCode = entryKind === 'income' ? (pl.depositAccount || pl.paymentAccount || '1000') : (pl.paymentAccount || '1000');
  const driveFileId = pl.driveFileId || makeLocalDriveId(receiptId) || null;
  const recId = receiptId || (isLocalReceiptId(driveFileId) ? extractLocalReceiptId(driveFileId) : '');
  const party = (pl.merchant || pl.customer || '').trim();
  const memo = formatDirectMemo(pl.memo || proposal.title, entryKind, party);
  const totalCents = Number(override?.amountCents ?? proposal.totalCents ?? 0);
  const taxCents = override?.amountCents != null ? Number(resolved?.proposal?.taxCents ?? proposal.taxCents ?? 0) : Number(proposal.taxCents || 0);
  const subtotalCents = override?.amountCents != null ? Math.max(0, totalCents - taxCents) : Number(proposal.subtotalCents || 0);
  const explicitTaxCents = pl.explicitTaxCents != null && Number.isFinite(Number(pl.explicitTaxCents)) ? Number(pl.explicitTaxCents) : null;
  let taxRate = 0;
  if (taxCents === 0) taxRate = 0;
  else if (pl.taxRate != null && Number.isFinite(Number(pl.taxRate))) taxRate = Number(pl.taxRate);
  else if (book?.defaultSalesTaxRate != null && Number(book.defaultSalesTaxRate) > 0) taxRate = Number(book.defaultSalesTaxRate);
  else if (subtotalCents > 0) taxRate = Math.round((taxCents / subtotalCents) * 100000) / 100000;
  const now = nowIso();
  return {
    cardId: `de-${uid()}`,
    bookId: wb.book,
    bookName: book?.name || wb.manifest?.book?.name || wb.book,
    txId,
    entryKind,
    colorRole: proposal.colorRole || (entryKind === 'income' ? 'income_green' : 'expense_red'),
    status: 'posted',
    title: memo,
    memo,
    merchant: (pl.merchant || '').trim(),
    date: pl.date || today(),
    accountCode,
    paymentAccountCode,
    subtotalCents,
    taxCents,
    totalCents,
    taxRate,
    explicitTaxCents,
    amountIsGross: pl.amountIsGross !== false,
    driveFileId,
    receiptId: recId,
    rawText: String(rawText || proposal.sourceRef || '').trim(),
    createdAt: now,
    updatedAt: now,
    voiding: false,
  };
}

/** Records a manually approved post_journal proposal into DirectEntryCards + persistent chat history. */
export function recordApprovedProposalCard(proposal, resolved, override = null) {
  if (!proposal || proposal.actionKind !== 'post_journal' || Array.isArray(proposal.payload?.lines)) return null;
  const book = getBookMeta();
  const card = buildCardFromResolved({ proposal, resolved, book, rawText: proposal.sourceRef || proposal.title, override });
  if (!card.txId) return null;
  pushDirectCard(card);
  appendChatExchange({
    bookId: card.bookId,
    userText: '',
    receiptId: card.receiptId || null,
    driveFileId: card.driveFileId || null,
    aiText: `已确认入账「${card.memo}」${fmt(card.totalCents)}（${acctName(card.accountCode)} · ${acctName(card.paymentAccountCode)}）✓`,
    kind: 'direct_entry',
    cardId: card.cardId,
    txId: card.txId,
  });
  return card;
}

/** Stages a deterministic parsed entry and auto-approves iff every direct-entry gate passes. */
export function tryDirectPostParsed(parsed, rawText, {
  source = 'l0_single', receiptMeta = null, skipGuard = false, silentToast = false, suppressChatExchange = false,
} = {}) {
  const attachedReceipt = receiptMeta?.receipt || wb.receipt || null;
  const receiptId = receiptMeta?.receiptId || attachedReceipt?.receiptId || '';
  const guard = skipGuard ? { allowed: true, key: '' } : claimSubmitGuard(rawText, receiptId);
  if (!guard.allowed) {
    if (!silentToast) toast('刚刚已记过这笔（防重拦截）。', 'info');
    return { mode: 'deduplicated', reason: guard.reason };
  }

  let committed = false;
  try {
    wb.ensureToolCapsuleReady?.(parsed.tool);
    const driveId = receiptMeta?.driveFileId
      || attachedReceipt?.cloudDriveFileId
      || attachedReceipt?.driveFileId
      || makeLocalDriveId(receiptId)
      || undefined;
    const args = {
      idempotency_key: uid(),
      reasoning: `按你的输入「${rawText}」生成：${parsed.summary}`,
      ...(parsed.args || {}),
    };
    if (parsed.tool === 'propose_income_or_payment' && !args.memo) {
      args.memo = args.customer ? `收款 · ${args.customer}` : '收入';
    }
    if (driveId && !args.drive_file_id && ALLOWED_DIRECT_TOOLS.has(parsed.tool)) {
      args.drive_file_id = driveId;
    }

    const staged = tool(parsed.tool, args);
    if (!receiptMeta?.keepActiveReceipt && driveId && wb.receipt && (wb.receipt.receiptId === receiptId || !receiptId)) {
      wb.onClearReceipt?.();
    }
    const proposal = findPendingProposalById(staged?.proposalId);
    const book = getBookMeta();
    const gate = evaluateDirectEntryGate({ source, rawText, parsed, staged, proposal, receiptMeta, book });
    const userLabel = source === 'receipt' ? (rawText ? `📷 拍了一张小票 · ${rawText}` : '📷 拍了一张小票') : rawText;

    if (gate.allow && proposal) {
      const resolved = tool('resolve_proposal', { proposal_id: proposal.proposalId, decision: 'approve' });
      const card = buildCardFromResolved({ proposal, resolved, book, rawText, receiptId });
      pushDirectCard(card);
      if (card.receiptId && card.txId) {
        bindReceiptToTransaction({ bookId: card.bookId, receiptId: card.receiptId, txId: card.txId }).catch(() => {});
      }
      if (!suppressChatExchange) {
        appendChatExchange({
          bookId: card.bookId,
          userText: userLabel,
          isReceipt: source === 'receipt',
          receiptId: card.receiptId || null,
          driveFileId: card.driveFileId || null,
          aiText: `已记：${card.memo} ${fmt(card.totalCents)}，${acctName(card.accountCode)} · ${acctName(card.paymentAccountCode)}。展开卡片可看我是怎么填的；不对就点「改一下」，或直接「撤销」。`,
          kind: 'direct_entry',
          cardId: card.cardId,
          txId: card.txId,
          turnMeta: { mode: parsed.tool, summary: `${card.memo} ${fmt(card.totalCents)}` },
        });
      }
      persist();
      committed = true;
      onEntryRecorded?.(rawText, parsed.tool, `${card.memo} ${fmt(card.totalCents)}`);
      wb.onRenderAll?.();
      if (!silentToast) {
        wb.onBibiCelebrate?.('已入账 ✓');
        toast(`已记 ${fmt(card.totalCents)}，可撤销`, 'ok');
      }
      return { mode: 'direct', card, txId: card.txId, proposalId: proposal.proposalId };
    }

    const reasonHint = gate.reason === 'blind_invoice_match' ? '匹配到未结发票，请确认后再核销。'
      : gate.reason === 'same_day_duplicate' ? '检测到同日同金额记录，请确认是否重复。'
      : gate.reason === 'amount_anomaly' ? '金额明显高于平时，请核对后确认入账。'
      : gate.reason === 'amount_out_of_direct_range' ? '满 $1,000 大额入账已放进待确认卡片。'
      : gate.reason === 'uncertain_intent' ? '检测到不确定或待选分类表述，已放进待确认卡片请你确认。'
      : gate.reason === 'missing_merchant' ? '小票未看清商户名称，已放进待确认卡片请你核对。'
      : gate.reason === 'receipt_amount_conflict' ? '票面金额存在多处候选，已按视觉识别结果放进待确认卡片请你核对。'
      : gate.reason === 'receipt_arithmetic_mismatch' ? '小票明细与总价对不上，已放进待确认卡片请你核对。'
      : gate.reason === 'tax_sensitive' ? '这类支出涉及税务分类（车辆、餐饮、差旅等），先请你确认。'
      : gate.reason === 'above_user_limit' ? '超过你设的自动保存上限，先请你确认。'
      : gate.reason === 'autosave_off' ? '你关了自动保存，先请你确认。'
      : gate.reason === 'period_locked' ? '日期落在已结账期内，已放进待确认卡片。'
      : '已生成待确认卡片，核对无误点确认后入账。';

    if (!suppressChatExchange) {
      appendChatExchange({
        bookId: wb.book,
        userText: userLabel,
        isReceipt: source === 'receipt',
        receiptId: receiptId || null,
        driveFileId: driveId || null,
        aiText: `${reasonHint}（可直接说「是现金」修改付款方式，或点卡片上的「确认入账」）`,
        kind: 'proposal_staged',
        proposalId: staged?.proposalId || null,
        turnMeta: { mode: parsed.tool, summary: parsed.summary || rawText },
      });
    }
    persist();
    committed = true;
    onEntryRecorded?.(rawText, parsed.tool, parsed.summary || rawText);
    wb.onRenderAll?.();
    if (!silentToast) toast(reasonHint, 'info');
    // 待确认卡片放在页面上部：发完话自动滚到它，免得用户看着「见上方」找不到
    if (staged?.proposalId && typeof requestAnimationFrame === 'function') requestAnimationFrame(() => { try { document.getElementById(`card-${staged.proposalId}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch { /* 忽略 */ } });
    return { mode: 'pending', reason: gate.reason, proposalId: staged?.proposalId || null };
  } catch (e) {
    toast(explain(e), 'error');
    return { mode: 'error', error: e };
  } finally {
    if (!skipGuard) finishSubmitGuard(guard.key, committed);
  }
}

/** Processes a multi-entry L0 batch: each item passes or stops at the direct-entry gate independently. */
export function tryDirectPostBatch(batch, rawText) {
  const guard = claimSubmitGuard(rawText, '');
  if (!guard.allowed) {
    toast('刚刚已处理过这批记账（防重拦截）。', 'info');
    return { mode: 'deduplicated', directCount: 0, pendingCount: 0 };
  }
  let directCount = 0;
  let pendingCount = 0;
  const directCards = [];
  let committed = false;
  try {
    for (const item of batch) {
      const res = tryDirectPostParsed(item, item.args?.source_ref || item.summary || rawText, {
        source: 'l0_batch',
        skipGuard: true,
        silentToast: true,
        suppressChatExchange: true,
      });
      if (res.mode === 'direct') {
        directCount += 1;
        if (res.card) directCards.push(res.card);
      } else if (res.mode === 'pending') {
        pendingCount += 1;
      }
    }
    committed = directCount > 0 || pendingCount > 0;
    if (committed) {
      const batchMsg = directCount > 0 && pendingCount > 0
        ? `已直接入账 ${directCount} 笔，另有 ${pendingCount} 笔放入待确认卡片 ✓`
        : directCount > 0
          ? `已一口气直接入账 ${directCount} 笔 ✓`
          : `已一口气生成 ${pendingCount} 张待确认卡片，核对无误可一键全部入账。`;
      appendChatExchange({
        bookId: wb.book,
        userText: rawText,
        aiText: batchMsg,
        kind: directCards.length ? 'direct_batch' : 'proposal_staged',
        cardIds: directCards.map((c) => c.cardId),
        txIds: directCards.map((c) => c.txId),
        turnMeta: { mode: 'batch_proposals', summary: `连报 ${batch.length} 笔` },
      });
      wb.onRenderAll?.();
    }
    if (directCount > 0) wb.onBibiCelebrate?.(`已入账 ${directCount} 笔 ✓`);
    if (directCount > 0 && pendingCount > 0) {
      toast(`已直接入账 ${directCount} 笔，另有 ${pendingCount} 笔放入待确认卡片。`, 'ok');
    } else if (directCount > 0) {
      toast(`已一口气直接入账 ${directCount} 笔 ✓`, 'ok');
    } else if (pendingCount > 0) {
      toast(`已一口气生成 ${pendingCount} 张待确认卡片，核对无误可一键全部入账。`, 'info');
    }
    return { mode: directCount > 0 && pendingCount === 0 ? 'direct' : 'mixed', directCount, pendingCount, directCards };
  } finally {
    finishSubmitGuard(guard.key, committed);
  }
}

/** Direct-entry pipeline for OCR / cloud-recognized receipts. */
export function tryDirectPostReceipt({
  lines = [], text = '', ocrHints = null, receipt = null, receiptId = '',
  skipGuard = false, silentToast = false, suppressChatExchange = false, keepActiveReceipt = false, batchLabel = '',
} = {}) {
  const normLines = Array.isArray(lines) && lines.length
    ? lines.map((l) => String(l || '').trim()).filter(Boolean)
    : String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const baseParsed = normLines.length ? parseReceiptText(normLines.join('\n'), normLines) : {};
  const inferredPay = inferReceiptPaymentMethod(normLines, text);
  const hintedPay = normalizePaymentMethodHint(ocrHints?.paymentMethod);

  const hintAmt = ocrHints?.amount !== undefined && ocrHints?.amount !== null && Number(ocrHints.amount) > 0
    ? Math.round(Number(ocrHints.amount) * 100) / 100
    : undefined;
  const localAmt = baseParsed.amount !== undefined && Number(baseParsed.amount) > 0
    ? Number(baseParsed.amount)
    : undefined;
  const hasStrongLocalTotal = Boolean(baseParsed.amountCandidates?.length)
    || (localAmt !== undefined && Boolean(receiptTotalCheck(normLines, localAmt)));

  let resolvedAmount = localAmt;
  let ocrAmountConflict = false;
  if (hintAmt !== undefined) {
    if (localAmt === undefined || !hasStrongLocalTotal) {
      // Never let a weak bottom-line guess (e.g. invoice/store #42) override cloud vision's literal total.
      resolvedAmount = hintAmt;
    } else if (Math.abs(localAmt - hintAmt) > 0.02) {
      const localChecks = Boolean(receiptTotalCheck(normLines, localAmt));
      const hintChecks = Boolean(receiptTotalCheck(normLines, hintAmt));
      if (hintChecks && !localChecks) {
        resolvedAmount = hintAmt;
      } else if (localChecks && !hintChecks) {
        resolvedAmount = localAmt;
      } else {
        resolvedAmount = hintAmt;
        ocrAmountConflict = true;
      }
    }
  }

  const hintSubtotal = ocrHints?.subtotal !== undefined && Number(ocrHints.subtotal) > 0
    ? Math.round(Number(ocrHints.subtotal) * 100) / 100
    : undefined;
  const hintTax = ocrHints?.taxAmount !== undefined && ocrHints?.taxAmount !== null && Number(ocrHints.taxAmount) >= 0
    ? Math.round(Number(ocrHints.taxAmount) * 100) / 100
    : undefined;
  const merged = {
    ...baseParsed,
    merchant: baseParsed.merchant || ocrHints?.merchant || undefined,
    amount: resolvedAmount,
    subtotal: baseParsed.subtotal !== undefined ? baseParsed.subtotal : hintSubtotal,
    taxAmount: baseParsed.taxAmount !== undefined ? baseParsed.taxAmount : hintTax,
    date: baseParsed.date || ocrHints?.date || today(),
    paymentMethod: inferredPay || hintedPay || undefined,
    suggestedType: ocrHints?.entryKind === 'income' ? 'income'
      : ocrHints?.entryKind === 'expense' ? 'expense'
        : baseParsed.suggestedType,
  };

  if (!merged.amount || merged.amount <= 0) {
    return { mode: 'needs_input', parsed: merged, reason: 'missing_amount' };
  }

  if (merged.taxAmount === undefined && isReceiptTaxExempt(normLines, merged.amount)) merged.taxAmount = 0;

  const isIncome = merged.suggestedType === 'income';
  const toolName = isIncome ? 'propose_income_or_payment' : 'propose_expense';
  const amountStr = merged.amount.toFixed(2);
  const rawSummary = [batchLabel ? `[${batchLabel}]` : '', merged.merchant || '小票', amountStr, merged.date || ''].filter(Boolean).join(' ');
  const args = {
    amount: amountStr,
    date: merged.date || today(),
    source_ref: `小票识别：${rawSummary}`,
  };
  if (isIncome) {
    args.treat_as_new_income = true;
    if (merged.merchant) args.customer = merged.merchant;
    args.memo = merged.merchant ? `收款 · ${merged.merchant}` : '小票收入';
    if (merged.paymentMethod) args.deposit_account = merged.paymentMethod;
  } else {
    if (merged.merchant) args.merchant = merged.merchant;
    args.memo = merged.merchant || '小票支出';
    if (merged.suggestedCategoryKey) args.expense_account = merged.suggestedCategoryKey;
    if (merged.paymentMethod) args.payment_account = merged.paymentMethod;
  }
  if (merged.taxAmount !== undefined && merged.taxAmount >= 0 && merged.taxAmount < merged.amount) {
    args.tax_amount = merged.taxAmount.toFixed(2);
  }

  const parsedCmd = { tool: toolName, args, summary: `${isIncome ? '收入' : '支出'} ${amountStr}${merged.merchant ? ` · ${merged.merchant}` : ''}` };
  const res = tryDirectPostParsed(parsedCmd, rawSummary, {
    source: 'receipt',
    skipGuard,
    silentToast,
    suppressChatExchange,
    receiptMeta: {
      parsed: merged,
      lines: normLines,
      receipt,
      receiptId: receiptId || receipt?.receiptId || '',
      ocrAmountConflict,
      keepActiveReceipt,
    },
  });
  return { ...res, parsed: merged, draftText: rawSummary };
}
