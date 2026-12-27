// 用途：已入账结果卡片按账本双写持久化（IndexedDB + localStorage）、底账状态实时同步、Muse 卡片渲染与 1 秒原地改账/冲销弹窗。

import { appendChatExchange } from './chat-history.mjs';
import { GoogleDrive } from './google-drive.mjs';
import {
  isLocalReceiptId, extractLocalReceiptId,
  getReceiptSyncState, getReceiptThumbUrl, getReceiptRecord, openLocalReceiptPreview, onReceiptQueueChange,
} from './receipt-queue.mjs';
import {
  wb, icons, $, esc, nowIso, fmt, centsToArg,
  toast, explain, modal, closeModal, idbGet, idbSet, persist, rpc, tool, acctName, switchTab, autoGrow,
} from './wb-state.mjs';

const LS_CARDS_PREFIX = 'obb_direct_cards_v1:';
const IDB_CARDS_PREFIX = 'directCards:';
const MAX_IDB_CARDS = 500;
const MAX_LS_CARDS = 150;

const cardsByBook = new Map(); // bookId -> DirectEntryCard[]
const hydratedCardBooks = new Map(); // bookId -> Promise<DirectEntryCard[]>
const clearedCardBooks = new Set();

let amendCardId = null;
let onReattachReceipt = null;
let onConnectDrive = null;
let onForgetGuard = null;

export function bindLearnMerchant(fn) { wb.onLearnMerchant = fn; }
export function bindReceiptRestoreHook(fn) { onReattachReceipt = fn; }
export function bindDriveConnectHook(fn) { onConnectDrive = fn; }
export function bindForgetGuardHook(fn) { onForgetGuard = fn; }

export function resetCardsStoreForTest() {
  cardsByBook.clear();
  hydratedCardBooks.clear();
  clearedCardBooks.clear();
  amendCardId = null;
}

export function getBookMeta() {
  const m = wb.manifest?.book || {};
  try {
    const live = rpc('book.get', { bookId: wb.book }) || {};
    return {
      ...m,
      ...live,
      name: live.name || m.name || wb.book,
      defaultSalesTaxRate: live.defaultSalesTaxRate ?? m.defaultSalesTaxRate,
      lockDate: live.lockDate || live.metadata?.lockDate || m.lockDate || m.metadata?.lockDate || null,
    };
  } catch {
    return wb.manifest?.book || null;
  }
}

function mergeCardsNewestFirst(newerList = [], olderList = []) {
  const seenCard = new Set();
  const seenTx = new Set();
  const out = [];
  for (const c of newerList) {
    if (!c || typeof c !== 'object') continue;
    if (c.cardId && seenCard.has(c.cardId)) continue;
    if (c.txId && seenTx.has(c.txId)) continue;
    if (c.cardId) seenCard.add(c.cardId);
    if (c.txId) seenTx.add(c.txId);
    c.voiding = Boolean(c.voiding);
    out.push(c);
    if (out.length >= MAX_IDB_CARDS) break;
  }
  if (out.length < MAX_IDB_CARDS) {
    for (const c of olderList) {
      if (!c || typeof c !== 'object') continue;
      if (c.cardId && seenCard.has(c.cardId)) continue;
      if (c.txId && seenTx.has(c.txId)) continue;
      if (c.cardId) seenCard.add(c.cardId);
      if (c.txId) seenTx.add(c.txId);
      out.push({ ...c, voiding: Boolean(c.voiding) });
      if (out.length >= MAX_IDB_CARDS) break;
    }
  }
  return out;
}

function saveCardsForBook(bookId, list) {
  const b = String(bookId || 'default');
  const bounded = list.slice(0, MAX_IDB_CARDS);
  cardsByBook.set(b, bounded);
  const serializable = bounded.map((c) => ({ ...c, voiding: false }));
  try { localStorage.setItem(`${LS_CARDS_PREFIX}${b}`, JSON.stringify(serializable.slice(0, MAX_LS_CARDS))); } catch { /* ignore */ }
  idbSet(`${IDB_CARDS_PREFIX}${b}`, serializable).catch(() => {});
}

export async function hydrateDirectEntriesBook(bookId = wb.book) {
  const b = String(bookId || 'default');
  if (!cardsByBook.has(b) && !clearedCardBooks.has(b)) {
    try {
      const raw = localStorage.getItem(`${LS_CARDS_PREFIX}${b}`);
      const parsed = raw ? JSON.parse(raw) : null;
      if (Array.isArray(parsed)) cardsByBook.set(b, parsed);
    } catch { /* ignore */ }
  }
  if (hydratedCardBooks.has(b)) return hydratedCardBooks.get(b);
  const job = (async () => {
    try {
      const saved = await idbGet(`${IDB_CARDS_PREFIX}${b}`);
      if (clearedCardBooks.has(b) || !Array.isArray(saved) || !saved.length) return cardsByBook.get(b) || [];
      const cur = cardsByBook.get(b) || [];
      const merged = mergeCardsNewestFirst(cur, saved);
      const changed = merged.length !== cur.length || merged.some((x, idx) => cur[idx]?.cardId !== x.cardId);
      cardsByBook.set(b, merged);
      try { localStorage.setItem(`${LS_CARDS_PREFIX}${b}`, JSON.stringify(merged.slice(0, MAX_LS_CARDS))); } catch { /* ignore */ }
      if (changed && wb.book === b) wb.onRenderAll?.();
      return merged;
    } catch {
      return cardsByBook.get(b) || [];
    }
  })();
  hydratedCardBooks.set(b, job);
  return job;
}

export function syncDirectEntriesBook(bookId = wb.book) {
  const b = String(bookId || 'default');
  if (!cardsByBook.has(b) && !clearedCardBooks.has(b)) {
    try {
      const raw = localStorage.getItem(`${LS_CARDS_PREFIX}${b}`);
      const parsed = raw ? JSON.parse(raw) : null;
      if (Array.isArray(parsed)) cardsByBook.set(b, parsed);
    } catch { /* ignore */ }
  }
  if (!hydratedCardBooks.has(b) && !clearedCardBooks.has(b)) hydrateDirectEntriesBook(b);
  return cardsByBook.get(b) || [];
}

export function getDirectEntries(bookId = wb.book) {
  return syncDirectEntriesBook(bookId);
}

export function persistDirectEntries(bookId = wb.book) {
  const b = String(bookId || 'default');
  saveCardsForBook(b, cardsByBook.get(b) || []);
}

export function clearDirectEntries(bookId = wb.book) {
  const b = String(bookId || 'default');
  clearedCardBooks.add(b);
  hydratedCardBooks.delete(b);
  cardsByBook.delete(b);
  try { localStorage.removeItem(`${LS_CARDS_PREFIX}${b}`); } catch { /* ignore */ }
  idbSet(`${IDB_CARDS_PREFIX}${b}`, []).catch(() => {});
  wb.onRenderAll?.();
}

export function pushDirectCard(card) {
  const b = String(card.bookId || wb.book || 'default');
  clearedCardBooks.delete(b);
  const now = nowIso();
  card.createdAt = card.createdAt || now;
  card.updatedAt = now;
  const list = syncDirectEntriesBook(b);
  const filtered = list.filter((c) => c.txId !== card.txId && c.cardId !== card.cardId);
  filtered.unshift(card);
  saveCardsForBook(b, filtered);
  return card;
}

function syncCardWithLiveLedger(c) {
  if (!c || !c.txId || !wb.k || c.bookId !== wb.book) return c;
  try {
    const d = tool('get_document_detail', { id: c.txId });
    if (d?.entityType === 'transaction' && d.transaction) {
      const t = d.transaction;
      const liveStatus = t.status === 'void' ? 'voided' : 'posted';
      if (!c.voiding && c.status !== liveStatus) c.status = liveStatus;
      if (t.entry_kind === 'income' || t.entry_kind === 'expense') {
        c.entryKind = t.entry_kind;
        c.colorRole = t.entry_kind === 'income' ? 'income_green' : 'expense_red';
      }
      if (t.total_cents != null) c.totalCents = t.total_cents;
      if (t.tax_cents != null) {
        c.taxCents = t.tax_cents;
        c.subtotalCents = Math.max(0, Number(c.totalCents || 0) - Number(t.tax_cents || 0));
      }
      if (t.date) c.date = t.date;
      if (t.memo) { c.memo = t.memo; c.title = t.memo; }
      if (d.driveFileId && !c.driveFileId) c.driveFileId = d.driveFileId;
      if (Array.isArray(d.lines) && d.lines.length) {
        const payLine = d.lines.find((l) => /^10[0-9]{2}$|^2000$|^2100$/.test(String(l.code)));
        const catLine = d.lines.find((l) => l !== payLine && !/^1200$|^2200$/.test(String(l.code)));
        if (payLine?.code) c.paymentAccountCode = payLine.code;
        if (catLine?.code) c.accountCode = catLine.code;
      }
    }
  } catch { /* ignore missing or transient kernel state */ }
  return c;
}

function findCard(cardId) {
  syncDirectEntriesBook(wb.book);
  for (const list of cardsByBook.values()) {
    const hit = list.find((c) => c.cardId === cardId);
    if (hit) return syncCardWithLiveLedger(hit);
  }
  return null;
}

onReceiptQueueChange(({ bookId, receiptId, status, driveFileId }) => {
  const list = cardsByBook.get(String(bookId || ''));
  if (!list?.length || !receiptId) return;
  let dirty = false;
  for (const c of list) {
    if (c.receiptId === receiptId || extractLocalReceiptId(c.driveFileId) === receiptId) {
      if (status === 'saved' && driveFileId && !isLocalReceiptId(driveFileId)) c.driveFileId = driveFileId;
      dirty = true;
    }
  }
  if (dirty) {
    saveCardsForBook(bookId, list);
    if (wb.book === bookId) wb.onRenderAll?.();
  }
});

function receiptStatusRowHtml(card) {
  if (!card.driveFileId && !card.receiptId) return '';
  const st = getReceiptSyncState(card.bookId, card.driveFileId || card.receiptId);
  const thumb = card.receiptId ? getReceiptThumbUrl(card.bookId, card.receiptId) : '';
  const thumbHtml = thumb
    ? `<img class="de-receipt-thumb" src="${esc(thumb)}" alt="小票缩略图">`
    : `<span class="de-receipt-thumb de-receipt-thumb-icon">${icons.render('gdrive', 14)}</span>`;

  let statusText = '已存本机，连云盘后自动补传';
  let viewEl = `<button type="button" class="de-link-btn" onclick="window.OBB.app.previewDirectReceipt(${esc(JSON.stringify(card.cardId))})">看原图</button>`;
  if (st.status === 'cloud' && st.driveFileId) {
    statusText = '已存 Google 云盘';
    viewEl = `<a class="de-link-btn" href="${esc(GoogleDrive.viewUrl(st.driveFileId))}" target="_blank" rel="noopener">看原图</a>`;
  } else if (st.status === 'uploading') {
    statusText = '正在后台存云盘';
  }
  return `
    <div class="de-receipt-row">
      ${thumbHtml}
      <span class="de-receipt-status">${esc(statusText)} · ${viewEl}</span>
    </div>`;
}

export function renderSingleDirectCardHtml(c) {
  syncCardWithLiveLedger(c);
  const voided = c.status === 'voided';
  const amtColor = c.entryKind === 'income' ? 'var(--income-text)' : 'var(--expense-text)';
  const signed = c.entryKind === 'income' ? c.totalCents : -c.totalCents;
  const badge = voided
    ? `<span class="pill pill-expense de-status-pill">已撤销</span>`
    : `<span class="pill pill-income de-status-pill">已入账</span>`;
  const meta = [c.bookName, acctName(c.accountCode), acctName(c.paymentAccountCode), c.date].filter(Boolean).join(' · ');
  const breakdown = c.taxCents > 0
    ? `<span>净额 <span class="num">${fmt(c.subtotalCents)}</span> · <span style="color:var(--tax-text);">税 <span class="num">${fmt(c.taxCents)}</span></span></span>`
    : `<span>免税 / 0 税额</span>`;
  const actions = voided
    ? `<button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.reeditVoidedEntry(${esc(JSON.stringify(c.cardId))})">重新编辑</button>`
    : `
      <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.openDirectAmendModal(${esc(JSON.stringify(c.cardId))})">改一下</button>
      <button type="button" class="btn btn-ghost btn-xs" ${c.voiding ? 'disabled' : ''} onclick="window.OBB.app.voidDirectEntry(${esc(JSON.stringify(c.cardId))})">${c.voiding ? '撤销中…' : '撤销'}</button>`;

  return `
    <div class="de-result-card${voided ? ' is-voided' : ''}" id="de-card-${esc(c.cardId)}">
      <div class="de-card-head">
        <div style="display:flex;align-items:center;gap:var(--space-2);min-width:0;flex:1;">
          ${badge}
          <strong class="de-card-title">${esc(c.title)}</strong>
        </div>
        <span class="de-card-amt num" style="color:${amtColor};">${fmt(signed, { sign: true })}</span>
      </div>
      <div class="de-card-meta">${esc(meta)}</div>
      <details class="ui-filled-form">
        <summary>看 Bibi 填的表（依据）</summary>
        <dl class="ui-filled-grid">
          <dt>日期</dt><dd>${esc(c.date)}</dd>
          <dt>金额</dt><dd class="num">${fmt(c.totalCents)}${c.taxCents > 0 ? `（净额 ${fmt(c.subtotalCents)} + 税 ${fmt(c.taxCents)}）` : '（免税）'}</dd>
          <dt>分类</dt><dd>${esc(acctName(c.accountCode))}</dd>
          <dt>${c.entryKind === 'income' ? '收款账户' : '付款账户'}</dt><dd>${esc(acctName(c.paymentAccountCode))}</dd>
          <dt>商家 / 备注</dt><dd>${esc([c.merchant, c.memo].filter(Boolean).join(' · ') || '—')}</dd>
          <dt>依据</dt><dd>${esc(c.rawText || '手动填写')}</dd>
        </dl>
        <p class="ui-filled-note">不对就点「改一下」，或「撤销」整笔作废；撤销不会留下痕迹，账会回到记之前的样子。</p>
      </details>
      <div class="de-card-foot">
        <div class="de-card-tax">${breakdown}</div>
        <div class="de-card-actions">${actions}</div>
      </div>
      ${receiptStatusRowHtml(c)}
    </div>`;
}

export function renderDirectCardByRef(cardId, txId) {
  const list = getDirectEntries(wb.book);
  const hit = list.find((c) => (txId && c.txId === txId) || (cardId && c.cardId === cardId));
  if (!hit) return null;
  return { cardId: hit.cardId, html: renderSingleDirectCardHtml(hit) };
}

export function renderOrphanDirectCardsHtml(usedCardIds = new Set()) {
  const orphans = getDirectEntries(wb.book).filter((c) => !usedCardIds.has(c.cardId));
  if (!orphans.length) return '';
  return `<div class="de-cards-stack">${orphans.map(renderSingleDirectCardHtml).join('')}</div>`;
}

export function renderDirectEntryCardsHtml() {
  const list = getDirectEntries(wb.book);
  if (!list.length) return '';
  return `<div class="de-cards-stack">${list.map(renderSingleDirectCardHtml).join('')}</div>`;
}

function renderAmendCategoryOptions(bookId, entryKind, selectedCode = '') {
  const allAccts = (() => { try { return rpc('ledger.accountBalances', { bookId }).accounts || []; } catch { return []; } })();
  const catKind = entryKind === 'income' ? 'revenue' : 'expense';
  const catAccts = allAccts.filter((a) => a.kind === catKind && !a.archived);
  const fallback = entryKind === 'income' ? '4000' : '9270';
  const pick = catAccts.some((a) => a.code === selectedCode) ? selectedCode : fallback;
  return catAccts.map((a) => `<option value="${esc(a.code)}"${a.code === pick ? ' selected' : ''}>${esc(acctName(a.code, a.name))}</option>`).join('');
}

export function onDirectAmendKindChange(newKind) {
  const card = findCard(amendCardId);
  const sel = $('de-amend-account');
  if (!card || !sel) return;
  const kind = newKind === 'income' ? 'income' : 'expense';
  sel.innerHTML = renderAmendCategoryOptions(card.bookId, kind, kind === card.entryKind ? card.accountCode : '');
}

/** 真实界面里「改一下」直接打开手填向导（同一张表单、同一套校验）；向导保存后回写这张卡片。无向导的环境（单测、极早期加载）退回旧的轻量改单弹窗。 */
export function syncCardAfterAmend(txId, v) {
  const card = getDirectEntries().find((c) => c.txId === txId);
  if (!card) return;
  card.entryKind = v.entryKind || card.entryKind;
  card.colorRole = card.entryKind === 'income' ? 'income_green' : 'expense_red';
  card.totalCents = v.totalCents; card.memo = v.memo || card.memo; card.title = card.memo; card.date = v.date || card.date;
  card.updatedAt = nowIso();
  persistDirectEntries(card.bookId);
}

if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('obb:tx-amended', (e) => { try { syncCardAfterAmend(e.detail.txId, e.detail); wb.onRenderAll?.(); } catch { /* 卡片回写失败不影响账本 */ } });
}

export function openDirectAmendModal(cardId) {
  const card = findCard(cardId);
  if (!card || card.status !== 'posted') return;
  if (wb.unifiedForm && card.txId && window.OBB?.app?.editStandaloneTx) { window.OBB.app.editStandaloneTx(card.txId); return; }
  amendCardId = cardId;
  try { rpc('ledger.ensureCatalog', { bookId: card.bookId, includeCash: true }); } catch { /* ignore */ }
  const allAccts = (() => { try { return rpc('ledger.accountBalances', { bookId: card.bookId }).accounts || []; } catch { return []; } })();
  const payAccts = allAccts.filter((a) => (a.kind === 'asset' || a.kind === 'liability') && !['1100', '1200', '1210', '2100', '2200', '2210', '2220', '2300'].includes(a.code) && !a.archived);
  const hasExplicit = card.explicitTaxCents != null;
  const curRate = Number(card.taxRate ?? getBookMeta()?.defaultSalesTaxRate ?? 0);
  const rates = [...new Set([0, curRate, 0.05, 0.12, 0.13, 0.14, 0.14975, 0.15])].sort((a, b) => a - b);
  const explicitOptHtml = hasExplicit ? `<option value="__explicit__" selected>保留原小票税额（${fmt(card.taxCents)}）</option>` : '';
  const rateOptsHtml = rates
    .map((r) => `<option value="${r}"${!hasExplicit && Math.abs(r - curRate) < 0.0001 ? ' selected' : ''}>${r === 0 ? '免税 0%' : `${(r * 100).toFixed(3).replace(/\.?0+$/, '')}%`}</option>`)
    .join('');

  modal('obb-direct-amend', `
    <div class="mf-head">
      <div><div style="font-size:var(--fs-lg);font-weight:700;">修改这笔已入账记录</div>
      <div style="font-size:var(--fs-xs);color:var(--text-secondary);margin-top:2px;">支持算式改数、支出/收入互转，自动重算税额并保留关联小票。</div></div>
      <button type="button" class="icon-btn" onclick="window.OBB.app.closeModal('obb-direct-amend')" aria-label="关闭">${icons.render('close', 18)}</button>
    </div>
    <div style="display:grid;grid-template-columns:1fr 1.6fr;gap:var(--space-2);">
      <label class="obb-field">类型
        <select id="de-amend-kind" class="command-input-field" onchange="window.OBB.app.onDirectAmendKindChange(this.value)">
          <option value="expense"${card.entryKind !== 'income' ? ' selected' : ''}>支出</option>
          <option value="income"${card.entryKind === 'income' ? ' selected' : ''}>收入</option>
        </select>
      </label>
      <label class="obb-field">含税金额（支持算式如 1446+150）
        <input id="de-amend-amount" class="command-input-field num" inputmode="decimal" value="${esc(centsToArg(card.totalCents))}">
      </label>
    </div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:var(--space-2);">
      <label class="obb-field">分类
        <select id="de-amend-account" class="command-input-field">${renderAmendCategoryOptions(card.bookId, card.entryKind, card.accountCode)}</select>
      </label>
      <label class="obb-field">账户
        <select id="de-amend-payment" class="command-input-field">${payAccts.map((a) => `<option value="${esc(a.code)}"${a.code === card.paymentAccountCode ? ' selected' : ''}>${esc(acctName(a.code, a.name))}</option>`).join('')}</select>
      </label>
    </div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:var(--space-2);">
      <label class="obb-field">日期
        <input id="de-amend-date" type="date" class="command-input-field" value="${esc(card.date)}">
      </label>
      <label class="obb-field">税率
        <select id="de-amend-taxrate" class="command-input-field">${explicitOptHtml}${rateOptsHtml}</select>
      </label>
    </div>
    <label class="obb-field">备注
      <input id="de-amend-memo" class="command-input-field" value="${esc(card.memo || card.title)}">
    </label>
    <div style="display:flex;justify-content:flex-end;gap:var(--space-2);margin-top:var(--space-3);">
      <button type="button" class="btn btn-secondary btn-sm" onclick="window.OBB.app.closeModal('obb-direct-amend')">取消</button>
      <button type="button" class="btn btn-primary btn-sm" onclick="window.OBB.app.saveDirectAmendModal()">保存修改</button>
    </div>
  `, '460px');
}

export function saveDirectAmendModal() {
  const card = findCard(amendCardId);
  if (!card || card.status !== 'posted') return;
  const rawAmt = ($('de-amend-amount')?.value || '').trim();
  const ev = rpc('keypad.evaluate', { expression: rawAmt });
  if (!ev.valid || ev.cents <= 0) { toast('请输入正数金额或有效算式。', 'error'); return; }

  const newKind = $('de-amend-kind')?.value === 'income' ? 'income' : ($('de-amend-kind')?.value === 'expense' ? 'expense' : card.entryKind);
  const kindChanged = newKind !== card.entryKind;
  const newAcct = $('de-amend-account')?.value || (kindChanged ? (newKind === 'income' ? '4000' : '9270') : card.accountCode);
  const newPay = $('de-amend-payment')?.value || card.paymentAccountCode;
  const newDate = ($('de-amend-date')?.value || card.date).trim();
  const newMemo = ($('de-amend-memo')?.value || '').trim() || card.memo;
  const rateRaw = $('de-amend-taxrate')?.value;
  const amountChanged = ev.cents !== card.totalCents;
  const keepExplicit = rateRaw === '__explicit__';
  const parsedRate = (!keepExplicit && rateRaw !== undefined && rateRaw !== '') ? Number(rateRaw) : null;
  const rateChanged = !keepExplicit && parsedRate !== null && Number.isFinite(parsedRate)
    && (card.explicitTaxCents != null || Math.abs(parsedRate - Number(card.taxRate || 0)) >= 0.0001);

  const changedAcct = newAcct !== card.accountCode;
  const changedPay = newPay !== card.paymentAccountCode;
  const acctLabel = $('de-amend-account')?.selectedOptions?.[0]?.textContent || acctName(newAcct);

  const params = {
    bookId: card.bookId,
    txId: card.txId,
    entryKind: newKind,
    amountCents: ev.cents,
    paymentAccount: newPay,
    amountIsGross: card.amountIsGross !== false,
    memo: newMemo,
    date: newDate,
  };
  if (newKind === 'income') params.revenueAccount = newAcct;
  else params.expenseAccount = newAcct;

  if (keepExplicit) {
    if (!amountChanged && card.explicitTaxCents != null) params.explicitTaxCents = card.explicitTaxCents;
  } else if (rateChanged || (amountChanged && parsedRate !== null && Number.isFinite(parsedRate))) {
    params.taxRate = parsedRate;
  }

  try {
    const res = rpc('ledger.amendStandaloneJournal', params);
    card.entryKind = res.entryKind || newKind;
    card.colorRole = card.entryKind === 'income' ? 'income_green' : 'expense_red';
    card.subtotalCents = res.subtotalCents;
    card.taxCents = res.taxCents;
    card.totalCents = res.totalCents;
    card.accountCode = res.accountCode || newAcct;
    card.paymentAccountCode = res.paymentAccountCode || newPay;
    card.memo = res.memo || newMemo;
    card.title = card.memo;
    card.date = res.date || newDate;
    card.updatedAt = nowIso();
    if (keepExplicit) card.explicitTaxCents = res.taxCents;
    else if (rateChanged) { card.explicitTaxCents = null; card.taxRate = parsedRate; }
    else if (parsedRate !== null && Number.isFinite(parsedRate)) card.taxRate = parsedRate;
    if (res.driveFileId) card.driveFileId = res.driveFileId;
    persistDirectEntries(card.bookId);
    const kindNote = kindChanged ? `（已转为${card.entryKind === 'income' ? '收入' : '支出'}）` : '';
    appendChatExchange({
      bookId: card.bookId,
      aiText: `已修改「${card.memo}」${kindNote}为 ${fmt(card.totalCents)}（${acctName(card.accountCode)} · ${acctName(card.paymentAccountCode)}）✓`,
      kind: 'followup_reply',
      cardId: card.cardId,
      txId: card.txId,
    });
    persist();
    amendCardId = null;
    closeModal('obb-direct-amend');
    wb.onRenderAll?.();
    toast(`已更新这笔入账${kindNote}（${fmt(card.totalCents)}）✓`, 'ok');
    if (card.entryKind === 'expense' && (changedAcct || changedPay) && card.merchant) {
      wb.onLearnMerchant?.(card.merchant, newAcct, acctLabel, changedPay ? card.paymentAccountCode : undefined);
    }
  } catch (e) {
    toast(explain(e), 'error');
  }
}

export function voidDirectEntry(cardId) {
  const card = findCard(cardId);
  if (!card || card.status !== 'posted' || card.voiding) return;
  card.voiding = true;
  wb.onRenderAll?.();
  try {
    rpc('ledger.voidJournal', { bookId: card.bookId, txId: card.txId, standaloneOnly: true });
    card.status = 'voided';
    card.voiding = false;
    card.updatedAt = nowIso();
    persistDirectEntries(card.bookId);
    appendChatExchange({
      bookId: card.bookId,
      aiText: `已撤销「${card.memo}」，账本余额已回退 ✓`,
      kind: 'followup_reply',
      cardId: card.cardId,
      txId: card.txId,
    });
    onForgetGuard?.(card);
    persist();
    wb.onRenderAll?.();
    toast('已撤销这笔入账，账本余额已回退。', 'ok');
  } catch (e) {
    card.voiding = false;
    wb.onRenderAll?.();
    toast(explain(e), 'error');
  }
}

export async function reeditVoidedEntry(cardId) {
  const card = findCard(cardId);
  if (!card) return;
  onForgetGuard?.(card);
  const ci = $('wb-command-input');
  if (ci) {
    ci.value = card.rawText || `${card.memo} ${centsToArg(card.totalCents)}`;
    autoGrow(ci);
    ci.focus();
  }
  if (card.receiptId) {
    const rec = await getReceiptRecord(card.bookId, card.receiptId);
    if (rec && onReattachReceipt) await onReattachReceipt(rec);
  }
  switchTab('colleague');
  toast('已放回输入框，改好后发送即可。', 'info');
}

export function previewDirectReceipt(cardId) {
  const card = findCard(cardId);
  if (!card) return;
  openLocalReceiptPreview(card.driveFileId || card.receiptId, card.bookId, { onConnectDrive });
}

export function dismissDirectCards() {
  clearDirectEntries(wb.book);
}
