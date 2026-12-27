// 用途：本机多槽小票队列（IndexedDB 持久化）、切账本隔离上传、Google Drive 后台静默补传与 drive.attachTransaction 原子回填及本机原图预览。

import { OBB_ERRORS } from '../kernel/obb-kernel.mjs';
import { GoogleDrive } from './google-drive.mjs';
import { wb, icons, esc, today, uid, nowIso, toast, modal, closeModal, idbGet, idbSet, persist, rpc, registerPostApproveReceiptHook } from './wb-state.mjs';

const QUEUE_BOOKS_KEY = 'receiptQueueBooks';
const queueKey = (bookId, receiptId) => `receiptQueue:${bookId}:${receiptId}`;
const indexKey = (bookId) => `receiptQueueIndex:${bookId}`;
const activeKey = (bookId) => `activeReceiptId:${bookId}`;

const memRecords = new Map(); // `${bookId}:${receiptId}` -> record
const inFlightUploads = new Set(); // `${bookId}:${receiptId}`
const thumbUrls = new Map(); // `${bookId}:${receiptId}` -> objectURL
const listeners = new Set();

let previewObjectUrl = '';

export function isLocalReceiptId(id) {
  return typeof id === 'string' && id.startsWith('local:');
}

export function extractLocalReceiptId(id) {
  return isLocalReceiptId(id) ? id.slice('local:'.length) : String(id || '');
}

export function makeLocalDriveId(receiptId) {
  return receiptId ? `local:${receiptId}` : null;
}

export function onReceiptQueueChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emitQueueChange(event) {
  for (const fn of listeners) {
    try { fn(event); } catch { /* listener error isolated */ }
  }
}

export async function computeBlobSha256(blob) {
  if (!blob || typeof crypto === 'undefined' || !crypto.subtle?.digest) return '';
  try {
    const buf = typeof blob.arrayBuffer === 'function' ? await blob.arrayBuffer() : null;
    if (!buf) return '';
    const digest = await crypto.subtle.digest('SHA-256', buf);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return '';
  }
}

async function readList(key) {
  try {
    const val = await idbGet(key);
    return Array.isArray(val) ? val : [];
  } catch {
    return [];
  }
}

async function writeList(key, arr) {
  try { await idbSet(key, [...new Set(arr.filter(Boolean))]); } catch { /* storage unavailable */ }
}

export function getReceiptThumbUrl(bookId, receiptId, blobOverride = null) {
  const mk = `${bookId}:${receiptId}`;
  const existing = thumbUrls.get(mk);
  if (existing) return existing;
  const blob = blobOverride || memRecords.get(mk)?.blob;
  if (!blob || !/^image\//.test(blob.type || '') || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return '';
  try {
    const u = URL.createObjectURL(blob);
    thumbUrls.set(mk, u);
    return u;
  } catch {
    return '';
  }
}

function revokeThumb(bookId, receiptId) {
  const mk = `${bookId}:${receiptId}`;
  const u = thumbUrls.get(mk);
  if (u && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    try { URL.revokeObjectURL(u); } catch { /* ignore */ }
  }
  thumbUrls.delete(mk);
}

export async function enqueueReceipt({ bookId = wb.book, name = '', type = 'image/jpeg', blob, driveFileId = null, status = 'local', receiptId = '' } = {}) {
  const id = receiptId || `rcpt-${uid()}`;
  const targetBook = String(bookId || wb.book || 'default');
  const mk = `${targetBook}:${id}`;
  const cleanDriveId = driveFileId && !isLocalReceiptId(driveFileId) ? driveFileId : null;
  const record = {
    receiptId: id,
    bookId: targetBook,
    name: name || `receipt-${today()}.jpg`,
    type: type || blob?.type || 'image/jpeg',
    blob: blob || null,
    sha256: '',
    status: cleanDriveId ? 'saved' : status,
    driveFileId: cleanDriveId,
    localDriveId: makeLocalDriveId(id),
    txId: null,
    error: null,
    createdAt: nowIso(),
  };
  memRecords.set(mk, record);
  const sha = await computeBlobSha256(blob);
  const latest = memRecords.get(mk);
  if (!latest) return record;
  const merged = sha ? { ...latest, sha256: sha } : { ...latest };
  memRecords.set(mk, merged);
  try {
    await idbSet(queueKey(targetBook, id), { ...merged, status: merged.status === 'uploading' ? 'local' : merged.status });
    const ids = await readList(indexKey(targetBook));
    if (!ids.includes(id)) await writeList(indexKey(targetBook), [...ids, id]);
    const books = await readList(QUEUE_BOOKS_KEY);
    if (!books.includes(targetBook)) await writeList(QUEUE_BOOKS_KEY, [...books, targetBook]);
  } catch { /* storage unavailable */ }
  emitQueueChange({ bookId: targetBook, receiptId: id, status: merged.status, driveFileId: merged.driveFileId, txId: merged.txId });
  return merged;
}

export async function getReceiptRecord(bookId, receiptId) {
  if (!receiptId) return null;
  const targetBook = String(bookId || wb.book || 'default');
  const mk = `${targetBook}:${receiptId}`;
  if (memRecords.has(mk)) return memRecords.get(mk);
  try {
    const rec = await idbGet(queueKey(targetBook, receiptId));
    if (rec && rec.receiptId) {
      memRecords.set(mk, rec);
      return rec;
    }
  } catch { /* ignore */ }
  return null;
}

export function getCachedReceiptRecord(bookId, receiptId) {
  if (!receiptId) return null;
  return memRecords.get(`${bookId || wb.book || 'default'}:${receiptId}`) || null;
}

export async function updateReceiptRecord(bookId, receiptId, patch) {
  const targetBook = String(bookId || wb.book || 'default');
  const mk = `${targetBook}:${receiptId}`;
  const cur = await getReceiptRecord(targetBook, receiptId);
  if (!cur) return null;
  const fresh = memRecords.get(mk) || cur;
  const next = { ...fresh, ...patch, bookId: targetBook, receiptId };
  memRecords.set(mk, next);
  try {
    await idbSet(queueKey(targetBook, receiptId), { ...next, status: next.status === 'uploading' ? 'local' : next.status });
  } catch { /* ignore */ }
  emitQueueChange({ bookId: targetBook, receiptId, status: next.status, driveFileId: next.driveFileId, txId: next.txId });
  return next;
}

export async function removeReceiptRecord(bookId, receiptId) {
  const targetBook = String(bookId || wb.book || 'default');
  memRecords.delete(`${targetBook}:${receiptId}`);
  revokeThumb(targetBook, receiptId);
  try {
    await idbSet(queueKey(targetBook, receiptId), null);
    const ids = (await readList(indexKey(targetBook))).filter((x) => x !== receiptId);
    await writeList(indexKey(targetBook), ids);
  } catch { /* ignore */ }
  emitQueueChange({ bookId: targetBook, receiptId, status: 'removed', driveFileId: null, txId: null });
}

export async function setActiveReceiptId(bookId, receiptId) {
  const targetBook = String(bookId || wb.book || 'default');
  try { await idbSet(activeKey(targetBook), receiptId || null); } catch { /* ignore */ }
}

export async function loadActiveReceiptForBook(bookId = wb.book) {
  const targetBook = String(bookId || wb.book || 'default');
  try {
    const id = await idbGet(activeKey(targetBook));
    if (id) {
      const rec = await getReceiptRecord(targetBook, id);
      if (rec) return rec;
    }
    // Migrate legacy single-slot pendingReceipt if present
    const legacy = await idbGet(`pendingReceipt:${targetBook}`);
    if (legacy && legacy.blob) {
      const rec = await enqueueReceipt({
        bookId: targetBook,
        name: legacy.name,
        type: legacy.type,
        blob: legacy.blob,
        driveFileId: legacy.driveFileId || null,
        status: legacy.status === 'saved' ? 'saved' : 'local',
      });
      await setActiveReceiptId(targetBook, rec.receiptId);
      await idbSet(`pendingReceipt:${targetBook}`, null);
      return rec;
    }
  } catch { /* ignore */ }
  return null;
}

export async function listQueuedReceipts(bookId = null) {
  const books = bookId ? [String(bookId)] : await readList(QUEUE_BOOKS_KEY);
  const out = [];
  for (const b of books) {
    const ids = await readList(indexKey(b));
    for (const id of ids) {
      const rec = await getReceiptRecord(b, id);
      if (rec) out.push(rec);
    }
  }
  return out;
}

function attachDriveToTx(targetBookId, txId, driveFileId, rec) {
  if (!wb.k || !txId || !driveFileId || isLocalReceiptId(driveFileId)) return null;
  const params = {
    bookId: targetBookId,
    txId,
    driveFileId,
    fileName: rec?.name || 'receipt.jpg',
    folderPath: 'OpenBizBooks/Receipts',
    rootKind: 'drive',
  };
  if (rec?.name && rec?.sha256) {
    params.localName = rec.name;
    params.sha256 = rec.sha256;
  }
  const res = rpc('drive.attachTransaction', params);
  persist();
  return res;
}

export async function bindReceiptToTransaction({ bookId = wb.book, receiptId, txId }) {
  if (!receiptId || !txId) return null;
  const targetBookId = String(bookId || wb.book || 'default');
  const rec = await updateReceiptRecord(targetBookId, receiptId, { txId });
  if (!rec) return null;
  if (rec.driveFileId && !isLocalReceiptId(rec.driveFileId)) {
    try {
      attachDriveToTx(targetBookId, txId, rec.driveFileId, rec);
    } catch { /* tx may not exist or already attached */ }
  }
  return rec;
}

export function bindPostApproveReceipt(resolved, bookId = wb.book) {
  const txId = resolved?.proposal?.resolvedEntityId;
  const driveFileId = resolved?.proposal?.payload?.driveFileId;
  if (txId && isLocalReceiptId(driveFileId)) {
    const receiptId = extractLocalReceiptId(driveFileId);
    bindReceiptToTransaction({ bookId, receiptId, txId }).catch(() => {});
  }
}

registerPostApproveReceiptHook(bindPostApproveReceipt);

export function getReceiptSyncState(bookId, driveFileIdOrReceiptId) {
  const raw = String(driveFileIdOrReceiptId || '');
  if (!raw) return { status: 'none', receiptId: '', driveFileId: null, record: null };
  if (!isLocalReceiptId(raw) && !raw.startsWith('rcpt-')) {
    return { status: 'cloud', receiptId: '', driveFileId: raw, record: null };
  }
  const receiptId = extractLocalReceiptId(raw);
  const rec = getCachedReceiptRecord(bookId, receiptId);
  if (rec?.driveFileId && !isLocalReceiptId(rec.driveFileId)) {
    return { status: 'cloud', receiptId, driveFileId: rec.driveFileId, record: rec };
  }
  if (inFlightUploads.has(`${bookId}:${receiptId}`) || rec?.status === 'uploading') {
    return { status: 'uploading', receiptId, driveFileId: null, record: rec };
  }
  return { status: 'local', receiptId, driveFileId: null, record: rec };
}

/** Uploads a single queued receipt bound strictly to snapshot `targetBookId` (immune to switchBook). */
export async function uploadQueuedReceipt(bookId, receiptId, { drive, silent = true, onNeedAuth } = {}) {
  const targetBookId = String(bookId || wb.book || 'default');
  const lockKey = `${targetBookId}:${receiptId}`;
  if (!receiptId || inFlightUploads.has(lockKey)) return null;
  const rec = await getReceiptRecord(targetBookId, receiptId);
  if (!rec?.blob) return null;
  if (rec.status === 'saved' && rec.driveFileId && !isLocalReceiptId(rec.driveFileId)) {
    if (rec.txId) {
      try { attachDriveToTx(targetBookId, rec.txId, rec.driveFileId, rec); } catch { /* ignore */ }
    }
    return rec;
  }
  if (!drive?.connected) {
    if (onNeedAuth) onNeedAuth(rec);
    return null;
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;

  inFlightUploads.add(lockKey);
  await updateReceiptRecord(targetBookId, receiptId, { status: 'uploading', error: null });
  try {
    const up = await drive.uploadReceipt(rec.blob, {
      name: `${today()} ${rec.name || 'receipt.jpg'}`,
      description: 'OpenBizBooks receipt',
    });
    const latest = (await getReceiptRecord(targetBookId, receiptId)) || rec;
    const saved = await updateReceiptRecord(targetBookId, receiptId, {
      driveFileId: up.id,
      status: 'saved',
      error: null,
    });
    if (latest.txId) {
      try {
        attachDriveToTx(targetBookId, latest.txId, up.id, saved);
        if (wb.book === targetBookId) wb.onRenderAll?.();
      } catch (attachErr) {
        if (attachErr?.code !== OBB_ERRORS.TRANSACTION_NOT_FOUND && !silent) {
          toast(`原图已上云，回填交易失败：${esc(attachErr.message)}`, 'error');
        }
      }
    }
    return saved;
  } catch (e) {
    const errMsg = e?.code === OBB_ERRORS.SCOPE_DENIED ? e.message
      : e?.code === OBB_ERRORS.DRIVE_AUTH_EXPIRED ? '云盘授权已过期，重新连接即可补传。'
      : `原图暂存本机：${e?.message || String(e)}`;
    if (e?.code === OBB_ERRORS.DRIVE_AUTH_EXPIRED) drive.disconnect?.();
    await updateReceiptRecord(targetBookId, receiptId, { status: 'local', error: silent ? null : errMsg });
    if (!silent) throw e;
    return null;
  } finally {
    inFlightUploads.delete(lockKey);
  }
}

export async function flushReceiptQueue({ drive, bookId = null, silent = true } = {}) {
  if (!drive?.connected) return { uploaded: 0, skipped: true };
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return { uploaded: 0, skipped: true };
  const items = await listQueuedReceipts(bookId);
  let uploaded = 0;
  for (const item of items) {
    if (!item?.blob) continue;
    if (item.status === 'saved' && item.driveFileId && !isLocalReceiptId(item.driveFileId)) {
      if (item.txId) {
        try { attachDriveToTx(item.bookId, item.txId, item.driveFileId, item); } catch { /* ignore */ }
      }
      continue;
    }
    const res = await uploadQueuedReceipt(item.bookId, item.receiptId, { drive, silent });
    if (res?.status === 'saved') uploaded += 1;
    if (!drive.connected) break;
  }
  return { uploaded, skipped: false };
}

export async function openLocalReceiptPreview(driveFileIdOrReceiptId, bookId = wb.book, { onConnectDrive } = {}) {
  const raw = String(driveFileIdOrReceiptId || '');
  if (!raw) { toast('这笔记录没有附带小票原图。', 'info'); return; }
  if (!isLocalReceiptId(raw) && !raw.startsWith('rcpt-')) {
    if (typeof window !== 'undefined' && typeof window.open === 'function') {
      window.open(GoogleDrive.viewUrl(raw), '_blank', 'noopener');
    }
    return;
  }
  const receiptId = extractLocalReceiptId(raw);
  let rec = await getReceiptRecord(bookId, receiptId);
  if (!rec) {
    const all = await listQueuedReceipts(null);
    rec = all.find((x) => x.receiptId === receiptId) || null;
  }
  if (rec?.driveFileId && !isLocalReceiptId(rec.driveFileId)) {
    if (typeof window !== 'undefined' && typeof window.open === 'function') {
      window.open(GoogleDrive.viewUrl(rec.driveFileId), '_blank', 'noopener');
    }
    return;
  }
  if (!rec?.blob) {
    toast('本机暂未找到这张小票图片（可能已被浏览器清理缓存）。', 'info');
    return;
  }
  if (previewObjectUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    try { URL.revokeObjectURL(previewObjectUrl); } catch { /* ignore */ }
    previewObjectUrl = '';
  }
  let imgSrc = '';
  if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    previewObjectUrl = URL.createObjectURL(rec.blob);
    imgSrc = previewObjectUrl;
  }
  const isPdf = /pdf/i.test(rec.type || rec.name || '');
  const statusText = rec.status === 'uploading' ? '正在后台存入 Google 云盘…' : '已安全保存在本机，连接 Google 云盘后会自动补传。';
  const connectBtn = onConnectDrive
    ? `<button type="button" class="btn btn-primary btn-sm" onclick="window.OBB.app.closeModal('obb-receipt-preview'); window.OBB.app.connectDriveForReceipt()">连云盘并补传</button>`
    : '';
  modal('obb-receipt-preview', `
    <div class="mf-head">
      <div>
        <div style="font-size:var(--fs-lg);font-weight:700;">小票原图（本机副本）</div>
        <div style="font-size:var(--fs-xs);color:var(--text-secondary);margin-top:2px;">${esc(rec.name || 'receipt.jpg')}</div>
      </div>
      <button type="button" class="icon-btn" onclick="window.OBB.app.closeModal('obb-receipt-preview')" aria-label="关闭">${icons.render('close', 18)}</button>
    </div>
    <div class="receipt-preview-stage">
      ${isPdf
        ? `<div class="receipt-preview-note">PDF 凭证已保存在本机队列，连接云盘后自动上传。</div>`
        : (imgSrc ? `<img class="receipt-preview-img" src="${esc(imgSrc)}" alt="小票原图">` : `<div class="receipt-preview-note">当前环境不支持图片预览，原图已安全保存在本机。</div>`)}
    </div>
    <div class="receipt-preview-foot">
      <span style="font-size:var(--fs-xs);color:var(--text-secondary);">${esc(statusText)}</span>
      <div style="display:flex;gap:var(--space-2);">
        ${connectBtn}
        <button type="button" class="btn btn-secondary btn-sm" onclick="window.OBB.app.closeModal('obb-receipt-preview')">关闭</button>
      </div>
    </div>
  `, '560px');
}

export function resetReceiptQueueMemory() {
  memRecords.clear();
  inFlightUploads.clear();
  for (const u of thumbUrls.values()) {
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      try { URL.revokeObjectURL(u); } catch { /* ignore */ }
    }
  }
  thumbUrls.clear();
}
