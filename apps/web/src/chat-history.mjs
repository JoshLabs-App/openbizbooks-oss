// 用途：按账本永久保存与 AI 同事的连续聊天记录（IndexedDB 500 轮 + localStorage 150 轮双写、分页展开、日期分隔与跨重开上下文恢复）。

import { getReceiptThumbUrl } from './receipt-queue.mjs';
import {
  wb, icons, $, esc, nowIso, today, localDateStr, localTimeStr, uid, idbGet, idbSet, autoGrow,
} from './wb-state.mjs';

export const MAX_IDB_EXCHANGES = 500;
export const MAX_LS_EXCHANGES = 150;
export const DEFAULT_VISIBLE_TURNS = 30;
export const PAGE_STEP_TURNS = 30;

const LS_HISTORY_PREFIX = 'obb_chat_v1_';
const LS_LEGACY_PREFIX = 'obb_chat_timeline_v1:';
const IDB_HISTORY_PREFIX = 'chat_history_v1:';
const IDB_LEGACY_PREFIX = 'chatTimeline:';
const LS_DRAFT_PREFIX = 'obb_chat_draft_v1:';

const timelineByBook = new Map(); // bookId -> ChatExchange[]
const hydratedIdbBooks = new Map(); // bookId -> Promise<ChatExchange[]>
const clearedBooks = new Set();
const visibleLimitByBook = new Map(); // bookId -> number
let pendingFreshTurn = null;

const bookKey = (bookId = wb.book) => String(bookId || 'default');

function normalizeExchange(raw, fallbackBookId) {
  if (!raw || typeof raw !== 'object') return null;
  const createdAt = String(raw.createdAt || raw.ts || nowIso());
  const cardId = raw.cardId || null;
  const txId = raw.txId || null;
  const cardIds = Array.isArray(raw.cardIds) && raw.cardIds.length ? raw.cardIds.filter(Boolean) : (cardId ? [cardId] : []);
  const txIds = Array.isArray(raw.txIds) && raw.txIds.length ? raw.txIds.filter(Boolean) : (txId ? [txId] : []);
  return {
    id: String(raw.id || `cx-${uid()}`),
    bookId: String(raw.bookId || fallbackBookId || 'default'),
    createdAt,
    ts: createdAt,
    userText: String(raw.userText || '').trim(),
    isReceipt: Boolean(raw.isReceipt),
    receiptId: raw.receiptId || null,
    driveFileId: raw.driveFileId || null,
    aiText: String(raw.aiText || '').trim(),
    kind: String(raw.kind || 'system_reply'),
    cardId: cardId || cardIds[0] || null,
    cardIds,
    txId: txId || txIds[0] || null,
    txIds,
    answerId: raw.answerId || null,
    answerSnapshot: raw.answerSnapshot || null,
    proposalId: raw.proposalId || null,
    turnMeta: raw.turnMeta || null,
  };
}

function mergeExchanges(olderList = [], newerList = [], b = 'default') {
  const byId = new Map();
  const order = [];
  for (const item of [...olderList, ...newerList]) {
    const norm = normalizeExchange(item, b);
    if (!norm) continue;
    if (!byId.has(norm.id)) order.push(norm.id);
    byId.set(norm.id, { ...(byId.get(norm.id) || {}), ...norm });
  }
  return order.map((id) => byId.get(id)).slice(-MAX_IDB_EXCHANGES);
}

function readLocalTimeline(b) {
  try {
    const raw = localStorage.getItem(`${LS_HISTORY_PREFIX}${b}`) || localStorage.getItem(`${LS_LEGACY_PREFIX}${b}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((x) => normalizeExchange(x, b)).filter(Boolean) : null;
  } catch {
    return null;
  }
}

function writeLocalMirror(b, list) {
  try {
    localStorage.setItem(`${LS_HISTORY_PREFIX}${b}`, JSON.stringify(list.slice(-MAX_LS_EXCHANGES)));
  } catch { /* quota or private mode: IndexedDB retains full history */ }
}

function persistTimeline(b, list) {
  const bounded = list.slice(-MAX_IDB_EXCHANGES);
  timelineByBook.set(b, bounded);
  writeLocalMirror(b, bounded);
  idbSet(`${IDB_HISTORY_PREFIX}${b}`, bounded).catch(() => {});
}

export async function hydrateChatHistoryBook(bookId = wb.book) {
  const b = bookKey(bookId);
  if (!timelineByBook.has(b) && !clearedBooks.has(b)) {
    timelineByBook.set(b, readLocalTimeline(b) || []);
  }
  if (hydratedIdbBooks.has(b)) return hydratedIdbBooks.get(b);
  const job = (async () => {
    try {
      let saved = await idbGet(`${IDB_HISTORY_PREFIX}${b}`);
      if (!Array.isArray(saved) || !saved.length) saved = await idbGet(`${IDB_LEGACY_PREFIX}${b}`);
      if (clearedBooks.has(b) || !Array.isArray(saved) || !saved.length) return timelineByBook.get(b) || [];
      const cur = timelineByBook.get(b) || [];
      const merged = mergeExchanges(saved, cur, b);
      const changed = merged.length !== cur.length || merged.some((x, idx) => cur[idx]?.id !== x.id);
      timelineByBook.set(b, merged);
      writeLocalMirror(b, merged);
      if (changed) {
        idbSet(`${IDB_HISTORY_PREFIX}${b}`, merged).catch(() => {});
        if (wb.book === b) {
          wb.onRenderAll?.();
          scrollLatestChatTurn({ behavior: 'auto', onlyFresh: false });
        }
      }
      return merged;
    } catch {
      return timelineByBook.get(b) || [];
    }
  })();
  hydratedIdbBooks.set(b, job);
  return job;
}

export function syncChatTimelineBook(bookId = wb.book) {
  const b = bookKey(bookId);
  if (!timelineByBook.has(b)) {
    timelineByBook.set(b, clearedBooks.has(b) ? [] : (readLocalTimeline(b) || []));
  }
  if (!hydratedIdbBooks.has(b) && !clearedBooks.has(b)) hydrateChatHistoryBook(b);
  return timelineByBook.get(b) || [];
}

export const syncChatHistoryBook = syncChatTimelineBook;
export const getChatTimeline = (bookId = wb.book) => syncChatTimelineBook(bookId);
export const getChatHistory = getChatTimeline;

export function getLastChatTurnContext(bookId = wb.book) {
  const list = syncChatTimelineBook(bookId);
  for (let i = list.length - 1; i >= 0; i--) {
    const ex = list[i];
    if (ex.userText) {
      return {
        rawQuery: ex.userText,
        mode: ex.turnMeta?.mode || ex.kind || 'chat',
        summary: ex.turnMeta?.summary || ex.aiText || ex.userText,
      };
    }
  }
  return null;
}

export function appendChatExchange({
  bookId = wb.book, createdAt = null, userText = '', isReceipt = false, receiptId = null, driveFileId = null,
  aiText = '', kind = 'system_reply', cardId = null, cardIds = null, txId = null, txIds = null,
  answerId = null, answerSnapshot = null, proposalId = null, turnMeta = null,
} = {}) {
  const b = bookKey(bookId);
  clearedBooks.delete(b);
  const list = [...syncChatTimelineBook(b)];
  const cleanUser = String(userText || '').trim();
  const cleanAi = String(aiText || '').trim();
  const normCardIds = Array.isArray(cardIds) && cardIds.length ? cardIds.filter(Boolean) : (cardId ? [cardId] : []);
  if (!cleanUser && !cleanAi && !normCardIds.length && !answerId) return null;

  const entry = normalizeExchange({
    id: `cx-${uid()}`,
    bookId: b,
    createdAt: createdAt || nowIso(),
    userText: cleanUser,
    isReceipt: Boolean(isReceipt),
    receiptId: receiptId || null,
    driveFileId: driveFileId || null,
    aiText: cleanAi,
    kind,
    cardId: cardId || normCardIds[0] || null,
    cardIds: normCardIds,
    txId: txId || null,
    txIds: Array.isArray(txIds) && txIds.length ? txIds.filter(Boolean) : (txId ? [txId] : []),
    answerId: answerId || null,
    answerSnapshot: answerSnapshot || null,
    proposalId: proposalId || null,
    turnMeta: turnMeta || null,
  }, b);
  list.push(entry);
  persistTimeline(b, list);
  pendingFreshTurn = { bookId: b, id: entry.id, kind: entry.kind };
  return entry;
}

export function scrollLatestChatTurn({ behavior = 'smooth', onlyFresh = true } = {}) {
  if (typeof document === 'undefined') return false;
  const b = bookKey(wb.book);
  const fresh = pendingFreshTurn && pendingFreshTurn.bookId === b ? pendingFreshTurn : null;
  if (onlyFresh && !fresh) return false;
  if (fresh) pendingFreshTurn = null;
  if (document.body?.dataset?.activeTab && document.body.dataset.activeTab !== 'home') return false;

  const focusDom = () => {
    if (fresh?.kind === 'pending' || fresh?.kind === 'proposal_staged') {
      const propDeck = $('wb-proposals-list');
      if (propDeck) { propDeck.scrollIntoView?.({ behavior, block: 'end' }); return; }
    }
    const turns = document.querySelectorAll?.('#wb-chat-timeline .chat-turn');
    const lastTurn = turns && turns.length ? turns[turns.length - 1] : $('wb-chat-timeline');
    lastTurn?.scrollIntoView?.({ behavior, block: 'end' });
  };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(focusDom);
  else focusDom();
  return true;
}

export function unlinkAnswerExchanges(bookId = wb.book) {
  const b = bookKey(bookId);
  const list = syncChatTimelineBook(b);
  if (!list.length) return;
  persistTimeline(b, list.filter((ex) => ex.kind !== 'answer'));
}

export function clearChatTimelineData(bookId = wb.book) {
  const b = bookKey(bookId);
  clearedBooks.add(b);
  visibleLimitByBook.delete(b);
  hydratedIdbBooks.delete(b);
  pendingFreshTurn = null;
  timelineByBook.set(b, []);
  try {
    localStorage.removeItem(`${LS_HISTORY_PREFIX}${b}`);
    localStorage.removeItem(`${LS_LEGACY_PREFIX}${b}`);
  } catch { /* ignore */ }
  idbSet(`${IDB_HISTORY_PREFIX}${b}`, []).catch(() => {});
  idbSet(`${IDB_LEGACY_PREFIX}${b}`, []).catch(() => {});
}

export function loadOlderChatHistory(step = PAGE_STEP_TURNS) {
  const b = bookKey(wb.book);
  const total = syncChatTimelineBook(b).length;
  const cur = visibleLimitByBook.get(b) || DEFAULT_VISIBLE_TURNS;
  visibleLimitByBook.set(b, Math.min(Math.max(total, DEFAULT_VISIBLE_TURNS), cur + Math.max(1, Number(step) || PAGE_STEP_TURNS)));
  wb.onRenderAll?.();
}

export const toggleOlderChatHistory = () => loadOlderChatHistory(PAGE_STEP_TURNS);

export function resetChatHistoryMemoryForTest() {
  timelineByBook.clear();
  hydratedIdbBooks.clear();
  clearedBooks.clear();
  visibleLimitByBook.clear();
  pendingFreshTurn = null;
}

export function saveComposerDraft(value, bookId = wb.book) {
  const b = bookKey(bookId);
  const s = String(value ?? '');
  try {
    if (s.trim()) localStorage.setItem(`${LS_DRAFT_PREFIX}${b}`, s);
    else localStorage.removeItem(`${LS_DRAFT_PREFIX}${b}`);
  } catch { /* ignore */ }
}

export const clearComposerDraft = (bookId = wb.book) => saveComposerDraft('', bookId);

export function restoreComposerDraft(bookId = wb.book, { force = false } = {}) {
  const input = $('wb-command-input');
  if (!input || (!force && input.value.trim())) return;
  try {
    const saved = localStorage.getItem(`${LS_DRAFT_PREFIX}${bookKey(bookId)}`) || '';
    if (force || saved) { input.value = saved; autoGrow(input); }
  } catch { /* ignore */ }
}

function prevDayStr(ymd) {
  const [y, m, d] = String(ymd || '').split('-').map(Number);
  return y && m && d ? localDateStr(new Date(y, m - 1, d - 1, 12, 0, 0)) : '';
}

function formatDateDividerLabel(iso, todayStr, yesterdayStr) {
  const dStr = localDateStr(iso);
  if (dStr === todayStr) return '今天';
  return dStr === yesterdayStr ? '昨天' : dStr;
}

export function renderChatTimelineHtml({
  colleagueLabel = 'Bibi',
  renderCardById = () => null,
  renderAnswerById = () => '',
  orphanCardsHtml = '',
  orphanAnswersHtml = '',
} = {}) {
  const renderOrphanCards = typeof orphanCardsHtml === 'function' ? orphanCardsHtml : () => String(orphanCardsHtml || '');
  const renderOrphanAnswers = typeof orphanAnswersHtml === 'function' ? orphanAnswersHtml : () => String(orphanAnswersHtml || '');
  const b = bookKey(wb.book);
  const all = syncChatTimelineBook(b);
  if (!all.length) return `${renderOrphanCards(new Set())}${renderOrphanAnswers(new Set())}`;

  const limit = visibleLimitByBook.get(b) || DEFAULT_VISIBLE_TURNS;
  const hiddenCount = all.length > limit ? all.length - limit : 0;
  const visible = hiddenCount > 0 ? all.slice(-limit) : all;

  const latestCardIdx = new Map();
  const latestTxIdx = new Map();
  const usedCardIds = new Set();
  const usedAnswerIds = new Set();
  visible.forEach((ex, idx) => {
    for (const cid of ex.cardIds || (ex.cardId ? [ex.cardId] : [])) latestCardIdx.set(cid, idx);
    for (const tid of ex.txIds || (ex.txId ? [ex.txId] : [])) latestTxIdx.set(tid, idx);
  });

  const olderBtn = hiddenCount > 0
    ? `<button type="button" class="chat-older-btn" onclick="window.OBB.app.loadOlderChatHistory()">查看更早的聊天记录（还有 ${hiddenCount} 条）</button>`
    : '';
  const todayStr = today();
  const yesterdayStr = prevDayStr(todayStr);
  let lastDateKey = '';

  const turnsHtml = visible.map((ex, idx) => {
    const stamp = ex.createdAt || ex.ts;
    const dateKey = localDateStr(stamp);
    let dividerHtml = '';
    if (dateKey && dateKey !== lastDateKey) {
      lastDateKey = dateKey;
      dividerHtml = `<div class="chat-date-divider"><span>${esc(formatDateDividerLabel(stamp, todayStr, yesterdayStr))}</span></div>`;
    }
    const timeLabel = localTimeStr(stamp);
    let embedHtml = '';
    let supersededNote = '';

    const cids = ex.cardIds?.length ? ex.cardIds : (ex.cardId ? [ex.cardId] : []);
    const tids = ex.txIds?.length ? ex.txIds : (ex.txId ? [ex.txId] : []);
    const slots = Math.max(cids.length, tids.length);
    if (slots > 0) {
      const htmls = [];
      let anySuperseded = false;
      for (let i = 0; i < slots; i++) {
        const cid = cids[i] || null;
        const tid = tids[i] || null;
        const isLatest = (cid ? latestCardIdx.get(cid) === idx : true) && (tid ? latestTxIdx.get(tid) === idx : true);
        if (isLatest) {
          const rendered = renderCardById(cid, tid);
          if (rendered?.html) {
            htmls.push(rendered.html);
            if (rendered.cardId) usedCardIds.add(rendered.cardId);
          }
        } else {
          anySuperseded = true;
        }
      }
      embedHtml = htmls.join('');
      if (anySuperseded) supersededNote = `<div class="chat-superseded-note">↳ 已按下方最新指令更新 ✓</div>`;
    }

    if (!embedHtml && ex.answerId && !usedAnswerIds.has(ex.answerId)) {
      const ansHtml = renderAnswerById(ex.answerId, ex.answerSnapshot);
      if (ansHtml) { embedHtml = ansHtml; usedAnswerIds.add(ex.answerId); }
    }

    const rcptDriveRef = ex.driveFileId || ex.receiptId || '';
    const thumb = ex.isReceipt && ex.receiptId ? getReceiptThumbUrl(b, ex.receiptId) : '';
    const rcptTagHtml = ex.isReceipt
      ? (rcptDriveRef
        ? `<button type="button" class="chat-rcpt-tag is-clickable" onclick="window.OBB.app.previewReceiptByDriveId(${esc(JSON.stringify(rcptDriveRef))})">${thumb ? `<img class="chat-rcpt-thumb" src="${esc(thumb)}" alt="小票">` : icons.render('camera', 12)} 小票 · 看原图</button>`
        : `<span class="chat-rcpt-tag">${icons.render('camera', 12)} 小票</span>`)
      : '';
    const userBubble = ex.userText
      ? `<div class="chat-turn-user"><div class="chat-bubble-user${ex.isReceipt ? ' is-receipt' : ''}">${rcptTagHtml}<span>${esc(ex.userText)}</span></div></div>`
      : '';
    const aiReplyBubble = ex.aiText
      ? `<div class="chat-bubble-ai">
          <div class="chat-ai-meta"><span class="chat-ai-who">${icons.render('sparkles', 12)} ${esc(colleagueLabel)}</span>${timeLabel ? `<span class="chat-turn-time">${esc(timeLabel)}</span>` : ''}</div>
          <div class="chat-ai-text">${esc(ex.aiText)}</div>
          ${supersededNote}
        </div>`
      : supersededNote;

    return `${dividerHtml}<div class="chat-turn" data-chat-id="${esc(ex.id)}" data-chat-kind="${esc(ex.kind)}">${userBubble}<div class="chat-turn-ai">${aiReplyBubble}${embedHtml}</div></div>`;
  }).join('');

  return `
    <div class="chat-timeline-shell" id="wb-chat-timeline">
      <div class="probes-section-title chat-timeline-head"><span>对话记录 · 自动保存</span></div>
      ${olderBtn}
      <div class="chat-turns-list">${turnsHtml}</div>
      ${renderOrphanCards(usedCardIds)}${renderOrphanAnswers(usedAnswerIds)}
    </div>`;
}
