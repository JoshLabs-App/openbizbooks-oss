// 用途：Web 端小票压缩与云端识图、原生 OCR 直录接入、多槽本机小票队列状态栏与 Google Drive 静默补传。

import { OBB_ERRORS } from '../kernel/obb-kernel.mjs';
import { appendChatExchange } from './chat-history.mjs';
import {
  tryDirectPostReceipt, pushDirectCard, bindReceiptRestoreHook, bindDriveConnectHook,
} from './direct-entry.mjs';
import { GoogleDrive } from './google-drive.mjs';
import { inferReceiptPaymentMethod, normalizePaymentMethodHint } from './receipt-merchants.mjs';
import { parseReceiptText, receiptTotalCheck } from './receipt-parse.mjs';
import {
  isLocalReceiptId, makeLocalDriveId, enqueueReceipt, removeReceiptRecord,
  setActiveReceiptId, loadActiveReceiptForBook, uploadQueuedReceipt, flushReceiptQueue,
  getReceiptThumbUrl, openLocalReceiptPreview, onReceiptQueueChange,
} from './receipt-queue.mjs';
import {
  wb, NATIVE, icons, $, esc, today, uid, fmt, centsToArg,
  toast, persist, rpc, tool, acctName, switchTab, autoGrow,
} from './wb-state.mjs';

import { MAX_RECEIPT_EDGE_PX, MAX_RECEIPT_DECODED_BYTES, blobToBase64, compressReceiptImage } from './receipt-image.mjs';
export { MAX_RECEIPT_EDGE_PX, MAX_RECEIPT_DECODED_BYTES, blobToBase64, compressReceiptImage };
export const drive = new GoogleDrive();


let nativeAuthWaiting = false;
let nativeRetried = false;
let pendingNativeWizardCapture = false;

export function isEntryWizardOpen() {
  return Boolean($('obb-manual')?.classList.contains('active'));
}

function toComposerReceipt(rec) {
  if (!rec) return null;
  const cloudId = rec.driveFileId && !isLocalReceiptId(rec.driveFileId) ? rec.driveFileId : null;
  return {
    receiptId: rec.receiptId,
    bookId: rec.bookId,
    name: rec.name,
    type: rec.type,
    blob: rec.blob,
    driveFileId: cloudId || makeLocalDriveId(rec.receiptId),
    cloudDriveFileId: cloudId,
    status: cloudId ? 'saved' : (rec.status || 'local'),
    error: rec.error || null,
  };
}

function logReceiptNotice(targetBookId, receiptId, aiText, userText = '📷 拍了一张小票') {
  appendChatExchange({
    bookId: targetBookId,
    userText,
    isReceipt: true,
    receiptId: receiptId || null,
    driveFileId: receiptId ? makeLocalDriveId(receiptId) : null,
    aiText,
    kind: 'receipt_notice',
    turnMeta: { mode: 'receipt_notice', summary: aiText },
  });
  wb.onRenderAll?.();
}

onReceiptQueueChange(({ bookId, receiptId, status, driveFileId }) => {
  if (!wb.receipt || wb.receipt.bookId !== bookId || wb.receipt.receiptId !== receiptId) return;
  if (status === 'removed') {
    wb.receipt = null;
  } else {
    const cloudId = driveFileId && !isLocalReceiptId(driveFileId) ? driveFileId : wb.receipt.cloudDriveFileId;
    wb.receipt = {
      ...wb.receipt,
      status: cloudId ? 'saved' : status,
      cloudDriveFileId: cloudId || null,
      driveFileId: cloudId || makeLocalDriveId(receiptId),
    };
  }
  renderReceiptBar();
});

export async function setReceipt(r) {
  if (!r) {
    wb.receipt = null;
    await setActiveReceiptId(wb.book, null);
    renderReceiptBar();
    return null;
  }
  const targetBook = r.bookId || wb.book;
  const rec = r.receiptId
    ? r
    : await enqueueReceipt({
      bookId: targetBook,
      name: r.name,
      type: r.type,
      blob: r.blob,
      driveFileId: r.cloudDriveFileId || (isLocalReceiptId(r.driveFileId) ? null : r.driveFileId),
      status: r.status || 'local',
    });
  if (wb.book === targetBook) {
    wb.receipt = toComposerReceipt(rec);
    await setActiveReceiptId(targetBook, rec.receiptId);
    renderReceiptBar();
  }
  return rec;
}

export async function clearActiveReceipt() {
  wb.receipt = null;
  await setActiveReceiptId(wb.book, null);
  renderReceiptBar();
}

export async function loadReceipt() {
  const rec = await loadActiveReceiptForBook(wb.book);
  wb.receipt = rec ? toComposerReceipt(rec) : null;
  renderReceiptBar();
}

bindReceiptRestoreHook(async (rec) => {
  if (!rec) return;
  wb.receipt = toComposerReceipt(rec);
  await setActiveReceiptId(wb.book, rec.receiptId);
  renderReceiptBar();
});

export function renderReceiptBar() {
  const bar = $('wb-receipt-bar');
  if (!bar) return;
  const r = wb.receipt;
  if (!r) { bar.hidden = true; bar.innerHTML = ''; return; }
  bar.hidden = false;
  const url = getReceiptThumbUrl(r.bookId || wb.book, r.receiptId, r.blob);
  const thumb = url
    ? `<img class="receipt-thumb" src="${url}" alt="小票照片">`
    : `<span class="receipt-thumb receipt-thumb-icon">${icons.render('gdrive', 18)}</span>`;
  let title = '小票已附上';
  let sub = '已存本机，连云盘后自动补传';
  let action = '';
  if (r.status === 'saved' && r.cloudDriveFileId) {
    sub = '已存 Google 云盘 · 入账时自动关联原图';
    action = `<a class="btn btn-ghost btn-sm" href="${esc(GoogleDrive.viewUrl(r.cloudDriveFileId))}" target="_blank" rel="noopener">看原图</a>`;
  } else if (r.status === 'uploading') {
    sub = '正在后台存云盘…';
    action = `<button type="button" class="btn btn-ghost btn-xs" onclick="window.OBB.app.previewReceiptByDriveId(${esc(JSON.stringify(r.driveFileId || r.receiptId))})">看原图</button>`;
  } else {
    sub = r.error ? esc(r.error) : '已存本机，连云盘后自动补传';
    action = `<button type="button" class="btn btn-ghost btn-xs" onclick="window.OBB.app.previewReceiptByDriveId(${esc(JSON.stringify(r.driveFileId || r.receiptId))})">看原图</button>
      <button type="button" class="btn btn-secondary btn-xs" title="连上你自己的 Google 云盘，之后拍的小票会自动存原图" onclick="window.OBB.app.uploadReceipt()">连云盘</button>`;
  }
  bar.innerHTML = `${thumb}<div class="receipt-text"><div class="receipt-title">${title}</div><div class="receipt-sub">${sub}</div></div>${action}
    <button class="icon-btn receipt-close" onclick="window.OBB.app.discardReceipt()" title="移除小票" aria-label="移除小票">✕</button>`;
}

export async function uploadReceipt({ silent = false } = {}) {
  const r = wb.receipt;
  try {
    if (!drive.connected) {
      if (NATIVE) {
        if (silent && !drive.everConnected) return;
        nativeAuthWaiting = true;
        if (r) { wb.receipt = { ...r, status: 'uploading' }; renderReceiptBar(); }
        NATIVE.post({ type: 'googleAuth', interactive: !silent });
        return;
      }
      if (silent) return;
      await drive.connect();
    }
    if (r?.receiptId && r.status !== 'saved') {
      await uploadQueuedReceipt(r.bookId || wb.book, r.receiptId, { drive, silent });
    }
    await flushReceiptQueue({ drive, silent: true });
    nativeRetried = false;
    if (!silent) toast('已连上你的 Google 云盘，本机小票已开始自动补传。', 'ok');
  } catch (e) {
    const msg = e.code === OBB_ERRORS.SCOPE_DENIED ? e.message
      : e.code === OBB_ERRORS.DRIVE_AUTH_EXPIRED ? '云盘授权已过期，点右侧按钮重新连接即可。'
      : e.code === 'popup_closed' || e.code === 'popup_failed_to_open' ? '小票仍保存在本机。'
      : `原图暂存本机：${e.message}`;
    if (e.code === OBB_ERRORS.DRIVE_AUTH_EXPIRED && NATIVE && !nativeRetried) {
      nativeRetried = true;
      drive.disconnect();
      nativeAuthWaiting = true;
      if (r) { wb.receipt = { ...r, status: 'uploading' }; renderReceiptBar(); }
      NATIVE.post({ type: 'googleAuth', interactive: false });
      return;
    }
    nativeRetried = false;
    if (e.code === OBB_ERRORS.DRIVE_AUTH_EXPIRED) drive.disconnect();
    if (r && wb.receipt?.receiptId === r.receiptId) {
      wb.receipt = { ...wb.receipt, status: 'local', error: silent ? null : msg };
      renderReceiptBar();
    }
    if (!silent) toast(esc(msg), 'error');
  }
}

export async function connectDriveForReceipt() {
  return uploadReceipt({ silent: false });
}

bindDriveConnectHook(() => connectDriveForReceipt());

export function previewReceiptByDriveId(driveFileId) {
  openLocalReceiptPreview(driveFileId, wb.book, { onConnectDrive: () => connectDriveForReceipt() });
}

export async function discardReceipt() {
  const cur = wb.receipt;
  await clearActiveReceipt();
  if (cur?.receiptId) {
    await removeReceiptRecord(cur.bookId || wb.book, cur.receiptId);
  }
  toast('已移除这张小票。');
}

function mergeParsedHints(lines, text, ocrHints) {
  const base = lines?.length || text ? parseReceiptText(text || lines.join('\n'), lines) : {};
  const basePay = base.suggestedAccountType === 'chequing' ? 'bank' : base.suggestedAccountType;
  return {
    merchant: ocrHints?.merchant || base.merchant || '',
    amount: ocrHints?.amount !== undefined && Number(ocrHints.amount) > 0 ? Number(ocrHints.amount) : base.amount,
    taxAmount: ocrHints?.taxAmount !== undefined && Number(ocrHints.taxAmount) >= 0 ? Number(ocrHints.taxAmount) : base.taxAmount,
    date: ocrHints?.date || base.date || '',
    paymentMethod: basePay || normalizePaymentMethodHint(ocrHints?.paymentMethod) || undefined,
  };
}

function extractReceiptItemsFromOcr(ocr) {
  if (!ocr || typeof ocr !== 'object') return [];
  const rawList = Array.isArray(ocr.receipts) && ocr.receipts.length > 0 ? ocr.receipts : [ocr];
  return rawList
    .map((item) => {
      const lines = Array.isArray(item?.lines) && item.lines.length
        ? item.lines
        : String(item?.text || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const ocrHints = {
        merchant: item?.merchant,
        amount: item?.amount,
        subtotal: item?.subtotal,
        taxAmount: item?.taxAmount,
        date: item?.date,
        paymentMethod: item?.paymentMethod,
        entryKind: item?.entryKind,
      };
      return { lines, text: item?.text || lines.join('\n'), ocrHints };
    })
    .filter((x) => x.lines.length > 0 || (Number(x.ocrHints.amount) > 0) || Boolean(x.ocrHints.merchant));
}

function postOcrItemsForReceipt({ items, targetBookId, composerRec, receiptId, silentToast = false, skipGuard = false, batchLabel = '' }) {
  if (!items.length) return { mode: 'needs_input', reason: 'missing_amount', items: [] };
  if (items.length === 1) {
    const one = items[0];
    return tryDirectPostReceipt({
      lines: one.lines,
      text: one.text,
      ocrHints: one.ocrHints,
      receipt: composerRec,
      receiptId,
      skipGuard,
      silentToast,
      batchLabel,
    });
  }
  const results = [];
  const directCards = [];
  let directCount = 0;
  let pendingCount = 0;
  let needsInputCount = 0;
  items.forEach((item, idx) => {
    const r = tryDirectPostReceipt({
      lines: item.lines,
      text: item.text,
      ocrHints: item.ocrHints,
      receipt: composerRec,
      receiptId,
      skipGuard: true,
      silentToast: true,
      suppressChatExchange: true,
      keepActiveReceipt: idx < items.length - 1,
      batchLabel: `图内第 ${idx + 1}/${items.length} 张`,
    });
    results.push(r);
    if (r.mode === 'direct') {
      directCount += 1;
      if (r.card) directCards.push(r.card);
    } else if (r.mode === 'pending') {
      pendingCount += 1;
    } else if (r.mode === 'needs_input') {
      needsInputCount += 1;
    }
  });
  if (wb.receipt?.receiptId === receiptId) wb.onClearReceipt?.();
  const summaries = results.map((r, i) => {
    const p = r.parsed || {};
    const label = p.merchant || `第 ${i + 1} 张`;
    return p.amount > 0 ? `${label} ${fmt(Math.round(p.amount * 100))}` : `${label}（金额待补）`;
  });
  const aiText = `从这张照片里识别出 ${items.length} 张票据：${summaries.join('；')}。`
    + `${directCount > 0 ? `已直接入账 ${directCount} 笔` : ''}`
    + `${directCount > 0 && pendingCount > 0 ? '，' : ''}`
    + `${pendingCount > 0 ? `${pendingCount} 笔已放进下方待确认卡片` : ''}`
    + `${needsInputCount > 0 ? `（另有 ${needsInputCount} 张金额未看清，可直接发金额补充）` : ''}。`;
  appendChatExchange({
    bookId: targetBookId,
    userText: `上传票据照片（识别出 ${items.length} 张）`,
    isReceipt: true,
    receiptId: receiptId || null,
    driveFileId: composerRec?.driveFileId || makeLocalDriveId(receiptId),
    aiText,
    kind: directCards.length ? 'direct_batch' : (pendingCount > 0 ? 'proposal_staged' : 'receipt_notice'),
    cardIds: directCards.map((c) => c.cardId),
    txIds: directCards.map((c) => c.txId),
    turnMeta: { mode: 'multi_receipt_photo', summary: summaries.join(' / ') },
  });
  wb.onRenderAll?.();
  if (!silentToast) {
    if (directCount > 0) wb.onBibiCelebrate?.(`识别 ${items.length} 张票据 ✓`);
    toast(esc(aiText), directCount > 0 ? 'ok' : 'info');
  }
  const mode = directCount > 0 && pendingCount === 0 && needsInputCount === 0 ? 'direct'
    : (directCount > 0 || pendingCount > 0 ? 'pending' : 'needs_input');
  return { mode, multiCount: items.length, directCount, pendingCount, needsInputCount, results, directCards };
}

function shouldDeferNativeOcrToCloud(lines) {
  if (!Array.isArray(lines) || !lines.length) return true;
  const parsed = parseReceiptText(lines.join('\n'), lines);
  if (!parsed.amount || parsed.amount <= 0) return true;
  const totalHeaderCount = lines.filter((l) => /^\s*(?:grand\s*total|total\b|balance\s*due|amount\s*due|invoice\s*total|合计|总计|价税合计|实付)/i.test(String(l || '').trim())).length;
  if (totalHeaderCount >= 2) return true;
  const hasExplicitTotal = Array.isArray(parsed.amountCandidates) && parsed.amountCandidates.length > 0;
  const arithOk = Boolean(receiptTotalCheck(lines, parsed.amount));
  return !hasExplicitTotal && !arithOk;
}

/** Handles a Web/PWA chosen/captured receipt file: compress → enqueue → optional cloud vision → wizard prefill or direct entry. */
export async function processWebReceiptFile(file, opts = {}) {
  if (!file) return { mode: 'empty' };
  const targetBookId = wb.book;
  const inWizard = Boolean(opts.wizardOnly || isEntryWizardOpen());
  let compressed;
  try {
    compressed = await compressReceiptImage(file, opts);
  } catch (e) {
    toast(esc(e.message || '小票图片处理失败'), 'error');
    return { mode: 'error', error: e };
  }

  const outName = (file.name || `receipt-${today()}.jpg`).replace(/\.[^.]+$/, '') + (compressed.compressed ? '.jpg' : '');
  const rec = await enqueueReceipt({
    bookId: targetBookId,
    name: outName,
    type: compressed.mime || compressed.blob.type || 'image/jpeg',
    blob: compressed.blob,
    status: 'local',
  });
  if (wb.book === targetBookId) {
    wb.receipt = toComposerReceipt(rec);
    await setActiveReceiptId(targetBookId, rec.receiptId);
    renderReceiptBar();
  }
  if (drive.connected || (NATIVE && drive.everConnected)) {
    uploadQueuedReceipt(targetBookId, rec.receiptId, { drive, silent: true }).catch(() => {});
  }

  const isImg = /^image\//i.test(rec.type || '');
  const online = typeof navigator === 'undefined' || navigator.onLine !== false;
  if (isImg && wb.cloud?.signedIn && online) {
    wb.onBibiAsyncStart?.(opts.progressLabel || '正在识别小票…');
    try {
      const { imageBase64, mime } = await blobToBase64(rec.blob);
      const ocr = await wb.cloud.recognizeReceipt({
        imageBase64,
        mime,
        bookCurrency: wb.manifest?.book?.currency || '',
        today: today(),
      });
      if (wb.book !== targetBookId) return { mode: 'book_switched', receiptId: rec.receiptId };
      const items = extractReceiptItemsFromOcr(ocr);
      if (inWizard || isEntryWizardOpen()) {
        const first = items[0];
        const parsed = first ? mergeParsedHints(first.lines, first.text, first.ocrHints) : {};
        window.OBB?.manual?.applyReceiptOcr?.(parsed);
        toast(items.length > 1
          ? `照片内识别到 ${items.length} 张票据，已先回填第 1 张；关闭表单在首页可一次全部入账 ✓`
          : '小票已挂载到当前表单，并已自动回填可识别项 ✓', 'ok');
        return { mode: 'wizard_attached', receiptId: rec.receiptId, parsed, receiptCount: items.length };
      }
      const res = postOcrItemsForReceipt({
        items,
        targetBookId,
        composerRec: toComposerReceipt(rec),
        receiptId: rec.receiptId,
        silentToast: Boolean(opts.silentToast),
      });
      if (res.mode === 'needs_input') {
        const ci = $('wb-command-input');
        if (ci && res.draftText) { ci.value = res.draftText; autoGrow(ci); }
        ci?.focus();
        logReceiptNotice(targetBookId, rec.receiptId, '小票原图已存本机，但金额识别不清；直接回复金额（支持算式如 1446+150）即可入账并自动关联原图。', res.draftText || '上传一张小票');
        if (!opts.silentToast) toast('小票原图已存本机，但金额识别不清；直接回复金额即可。', 'info');
      } else if (res.mode === 'direct' || res.mode === 'pending') {
        switchTab('colleague');
      }
      return { ...res, receiptId: rec.receiptId };
    } catch (e) {
      if (inWizard || isEntryWizardOpen()) {
        window.OBB?.manual?.applyReceiptOcr?.(null);
        toast('小票已挂载到当前表单，保存时自动关联原图 ✓', 'info');
        return { mode: 'wizard_attached', receiptId: rec.receiptId };
      }
      const ci = $('wb-command-input');
      ci?.focus();
      const notice = `小票原图已存本机，自动识图暂不可用（${e?.message || '请手工输入'}），请直接输入金额和商户。`;
      logReceiptNotice(targetBookId, rec.receiptId, notice);
      if (!opts.silentToast) toast(esc(notice), 'info');
      return { mode: 'ocr_failed', receiptId: rec.receiptId, error: e };
    } finally {
      wb.onBibiAsyncEnd?.();
    }
  }

  if (inWizard || isEntryWizardOpen()) {
    window.OBB?.manual?.applyReceiptOcr?.(null);
    toast('小票已挂载到当前表单，保存时自动关联原图 ✓', 'ok');
    return { mode: 'wizard_attached', receiptId: rec.receiptId };
  }
  $('wb-command-input')?.focus();
  const offlineNotice = isImg ? '小票原图已存本机（离线或未登录无法自动识图），请直接输入商户和金额，入账时自动关联原图。' : '小票文件已存本机，请直接输入商户和金额。';
  logReceiptNotice(targetBookId, rec.receiptId, offlineNotice);
  if (!opts.silentToast) toast(offlineNotice, 'info');
  return { mode: 'local_only', receiptId: rec.receiptId };
}

/** Processes 1 or more selected/dropped/pasted receipt files sequentially without dropping any photo. */
export async function processWebReceiptFiles(fileList, opts = {}) {
  const files = Array.from(fileList || []).filter(Boolean);
  if (!files.length) return { mode: 'empty', results: [] };
  const wizardOnly = Boolean(opts.wizardOnly || isEntryWizardOpen());
  if (files.length === 1 || wizardOnly) {
    const single = await processWebReceiptFile(files[0], { ...opts, wizardOnly });
    if (files.length > 1 && wizardOnly) {
      toast(`单笔表单仅挂载第 1 张，其余 ${files.length - 1} 张请关闭表单后在首页一次选入。`, 'info');
    }
    return single;
  }
  const results = [];
  let directTotal = 0;
  let pendingTotal = 0;
  let needInputTotal = 0;
  for (let i = 0; i < files.length; i += 1) {
    const r = await processWebReceiptFile(files[i], {
      ...opts,
      wizardOnly: false,
      silentToast: true,
      progressLabel: `正在识别第 ${i + 1}/${files.length} 张票据…`,
    });
    results.push(r);
    if (r.multiCount > 1) {
      directTotal += r.directCount || 0;
      pendingTotal += r.pendingCount || 0;
      needInputTotal += r.needsInputCount || 0;
    } else if (r.mode === 'direct') {
      directTotal += 1;
    } else if (r.mode === 'pending') {
      pendingTotal += 1;
    } else if (r.mode === 'needs_input' || r.mode === 'ocr_failed' || r.mode === 'local_only') {
      needInputTotal += 1;
    }
  }
  const summaryParts = [];
  if (directTotal > 0) summaryParts.push(`直接入账 ${directTotal} 笔`);
  if (pendingTotal > 0) summaryParts.push(`生成 ${pendingTotal} 张待确认卡片`);
  if (needInputTotal > 0) summaryParts.push(`${needInputTotal} 张需补充金额`);
  const msg = `已处理完 ${files.length} 张票据图片：${summaryParts.join('，') || '已完成'} ✓`;
  if (directTotal > 0) wb.onBibiCelebrate?.(`已处理 ${files.length} 张 ✓`);
  toast(msg, directTotal > 0 || pendingTotal > 0 ? 'ok' : 'info');
  switchTab('colleague');
  return { mode: 'batch', fileCount: files.length, directTotal, pendingTotal, needInputTotal, results };
}

export async function captureReceipt(opts = {}) {
  const wizardOnly = Boolean(opts?.wizardOnly || isEntryWizardOpen());
  const source = opts?.source || 'any';
  if (NATIVE) {
    pendingNativeWizardCapture = wizardOnly;
    NATIVE.post({ type: 'scanReceipt' });
    return;
  }
  const input = document.createElement('input');
  input.type = 'file';
  if (source === 'camera') {
    input.accept = 'image/*';
    input.setAttribute('capture', 'environment');
  } else if (source === 'library') {
    input.accept = 'image/*';
    if (!wizardOnly) input.multiple = true;
  } else {
    input.accept = 'image/*,application/pdf';
    if (!wizardOnly) input.multiple = true;
  }
  input.onchange = async () => {
    const files = Array.from(input.files || []);
    if (!files.length) return;
    await processWebReceiptFiles(files, { wizardOnly });
  };
  input.click();
}

/** OCR lines → one editable command line (merchant, printed total, date, tender). Extraction only; kernel computes tax. */
export function receiptToCommand(lines) {
  const r = parseReceiptText(lines.join('\n'), lines);
  const pay = inferReceiptPaymentMethod(lines);
  const payZh = pay === 'cash' ? '现金' : pay === 'credit_card' ? '信用卡' : '';
  const parts = [r.merchant || '小票', r.amount !== undefined ? String(r.amount.toFixed ? r.amount.toFixed(2) : r.amount) : '', r.date || '', payZh];
  return parts.filter(Boolean).join(' ');
}

export function handleNativeGoogleToken(msg) {
  drive.setAccessToken(msg.accessToken, Number(msg.expiresIn) || 3600);
  nativeAuthWaiting = false;
  renderReceiptBar();
  flushReceiptQueue({ drive, silent: true }).catch(() => {});
}

export function handleNativeGoogleTokenError(msg) {
  const go = nativeAuthWaiting;
  nativeAuthWaiting = false;
  const notConn = msg.code === OBB_ERRORS.DRIVE_NOT_CONNECTED || msg.code === 'NOT_CONNECTED';
  if (go && wb.receipt) {
    wb.receipt = {
      ...wb.receipt,
      status: 'local',
      error: msg.code === OBB_ERRORS.SCOPE_DENIED ? '没有勾选云盘文件权限，小票暂存本机。'
        : notConn ? null : `没连上 Google：${msg.message || msg.code}`,
    };
  }
  renderReceiptBar();
}

async function refineNativeReceiptWithCloud(msg, targetBookId, composerRec, receiptId, localRes) {
  try {
    const ocr = await wb.cloud.recognizeReceipt({
      imageBase64: msg.imageBase64,
      mime: msg.mime || 'image/jpeg',
      bookCurrency: wb.manifest?.book?.currency || '',
      today: today(),
    });
    if (wb.book !== targetBookId || !ocr) return;
    const items = extractReceiptItemsFromOcr(ocr);
    if (!localRes || localRes.mode === 'needs_input') {
      const batchTotal = Number(msg.batchTotal || 1);
      const batchIndex = Number(msg.batchIndex || 0);
      const retried = postOcrItemsForReceipt({
        items,
        targetBookId,
        composerRec,
        receiptId,
        skipGuard: batchTotal > 1,
        batchLabel: batchTotal > 1 ? `第 ${batchIndex + 1}/${batchTotal} 张` : '',
      });
      if (retried.mode === 'needs_input' && msg.lines?.length) {
        const draft = receiptToCommand(msg.lines);
        const ci = $('wb-command-input');
        if (ci) { ci.value = draft; autoGrow(ci); ci.focus(); }
        logReceiptNotice(targetBookId, receiptId, '小票原图已存本机，但金额识别不清；直接回复金额（支持算式如 1446+150）即可入账。', draft || '上传一张小票');
      } else if (retried.mode === 'direct' || retried.mode === 'pending') {
        switchTab('colleague');
      }
      return;
    }
    const cloudLines = items[0]?.lines || [];
    const firstOcr = items[0]?.ocrHints || ocr;
    const cloudPay = inferReceiptPaymentMethod(cloudLines, items[0]?.text || ocr.text || '') || normalizePaymentMethodHint(firstOcr?.paymentMethod);
    if (!cloudPay || cloudPay === 'bank') return;

    if (localRes.mode === 'direct' && localRes.card?.txId && localRes.card.status === 'posted' && localRes.card.paymentAccountCode === '1000') {
      const amended = rpc('ledger.amendStandaloneJournal', { bookId: targetBookId, txId: localRes.card.txId, paymentAccount: cloudPay });
      localRes.card.paymentAccountCode = amended.paymentAccountCode || (cloudPay === 'cash' ? '1010' : '2000');
      localRes.card.subtotalCents = amended.subtotalCents;
      localRes.card.taxCents = amended.taxCents;
      localRes.card.totalCents = amended.totalCents;
      pushDirectCard(localRes.card);
      appendChatExchange({
        bookId: targetBookId,
        aiText: `从小票原图识别到「${acctName(localRes.card.paymentAccountCode)}」付款，已自动为你更正 ✓`,
        kind: 'followup_reply',
        cardId: localRes.card.cardId,
        txId: localRes.card.txId,
      });
      persist();
      wb.onRenderAll?.();
      toast(`已从小票原图识别到「${esc(acctName(localRes.card.paymentAccountCode))}」付款并自动更正 ✓`, 'ok');
    } else if (localRes.mode === 'pending' && localRes.proposalId) {
      const pending = (tool('list_pending_proposals').proposals || []).find((p) => p.proposalId === localRes.proposalId);
      const pl = pending?.payload;
      if (pending && pl && (pl.paymentAccount || '1000') === '1000' && pl.entryKind !== 'income') {
        tool('resolve_proposal', { proposal_id: pending.proposalId, decision: 'reject' });
        const nextArgs = {
          idempotency_key: uid(),
          amount: centsToArg(pl.amountCents || pending.totalCents || 0),
          date: pl.date || today(),
          amount_is_gross: pl.amountIsGross !== false,
          merchant: pl.merchant || undefined,
          memo: pl.memo || undefined,
          expense_account: pl.expenseAccount || '9270',
          payment_account: cloudPay,
          drive_file_id: pl.driveFileId || undefined,
          source_ref: pending.sourceRef || '',
          reasoning: '云端原图补识付款方式更新待确认卡',
        };
        if (pl.explicitTaxCents != null) nextArgs.explicit_tax_cents = pl.explicitTaxCents;
        else if (pl.taxRate != null) nextArgs.tax_rate = pl.taxRate;
        tool('propose_expense', nextArgs);
        persist();
        wb.onRenderAll?.();
      }
    }
  } catch { /* silent fallback: local OCR result stands */ }
}

export function handleNativeOcr(msg) {
  const batchTotal = Math.max(1, Number(msg.batchTotal || 1));
  const batchIndex = Math.max(0, Number(msg.batchIndex || 0));
  const isMultiPick = batchTotal > 1;
  const inWizard = Boolean(pendingNativeWizardCapture || isEntryWizardOpen());
  if (batchIndex + 1 >= batchTotal || msg.cancelled) pendingNativeWizardCapture = false;
  if (msg.cancelled) return;
  const targetBookId = wb.book;
  let receiptId = '';
  let composerRec = null;

  if (msg.imageBase64) {
    try {
      const blob = new Blob([Uint8Array.from(atob(msg.imageBase64), (c) => c.charCodeAt(0))], { type: msg.mime || 'image/jpeg' });
      receiptId = `rcpt-${uid()}`;
      const name = `receipt-${today()}.jpg`;
      composerRec = {
        receiptId,
        bookId: targetBookId,
        name,
        type: blob.type,
        blob,
        driveFileId: makeLocalDriveId(receiptId),
        cloudDriveFileId: null,
        status: 'local',
        error: null,
      };
      wb.receipt = composerRec;
      renderReceiptBar();
      enqueueReceipt({ bookId: targetBookId, receiptId, name, type: blob.type, blob, status: 'local' })
        .then(() => {
          if (wb.receipt?.receiptId === receiptId) setActiveReceiptId(targetBookId, receiptId);
          if (drive.connected || drive.everConnected) {
            uploadQueuedReceipt(targetBookId, receiptId, { drive, silent: true }).catch(() => {});
          }
        })
        .catch(() => {});
    } catch { /* bad base64: keep the text result only */ }
  }

  if (inWizard) {
    const parsed = msg.lines?.length ? parseReceiptText(msg.lines.join('\n'), msg.lines) : null;
    window.OBB?.manual?.applyReceiptOcr?.(parsed);
    toast(parsed ? '小票已挂载到当前表单，并已自动回填可识别项 ✓' : '小票已挂载到当前表单 ✓', 'ok');
    return;
  }

  const online = typeof navigator === 'undefined' || navigator.onLine !== false;
  const canCloudVision = Boolean(msg.imageBase64 && wb.cloud?.signedIn && online && typeof wb.cloud.recognizeReceipt === 'function');

  if (!msg.lines?.length || (canCloudVision && shouldDeferNativeOcrToCloud(msg.lines))) {
    if (canCloudVision) {
      wb.onBibiAsyncStart?.(isMultiPick ? `正在识别第 ${batchIndex + 1}/${batchTotal} 张票据…` : '正在识别小票…');
      refineNativeReceiptWithCloud(msg, targetBookId, composerRec, receiptId, null)
        .finally(() => wb.onBibiAsyncEnd?.());
      return;
    }
    const failNote = msg.imageBase64 ? '没认出文字，原图已存本机；请手工输入金额和商户。' : '没认出文字，换个角度再拍一次。';
    if (receiptId) logReceiptNotice(targetBookId, receiptId, failNote);
    toast(failNote, 'error');
    return;
  }

  const localPay = inferReceiptPaymentMethod(msg.lines);
  const res = tryDirectPostReceipt({
    lines: msg.lines,
    text: msg.lines.join('\n'),
    receipt: composerRec,
    receiptId,
    skipGuard: isMultiPick,
    batchLabel: isMultiPick ? `第 ${batchIndex + 1}/${batchTotal} 张` : '',
  });

  if (res.mode === 'needs_input') {
    if (canCloudVision) {
      wb.onBibiAsyncStart?.('正在识别小票…');
      refineNativeReceiptWithCloud(msg, targetBookId, composerRec, receiptId, res)
        .finally(() => wb.onBibiAsyncEnd?.());
      return;
    }
    const draft = receiptToCommand(msg.lines);
    const ci = $('wb-command-input');
    if (ci) { ci.value = draft; autoGrow(ci); ci.focus(); }
    switchTab('colleague');
    logReceiptNotice(targetBookId, receiptId, '已识别部分文字，请核对金额和商户后点「发送」，入账时自动关联原图。', draft || '📷 拍了一张小票');
    toast('已识别部分文字，请核对金额和商户后点「发送」。', 'info');
    return;
  }
  switchTab('colleague');

  // If on-device Latin OCR did not recognize a payment method (e.g. Chinese "实收现金 / 找零"), refine asynchronously via Cloud Vision!
  if (!localPay && canCloudVision) {
    refineNativeReceiptWithCloud(msg, targetBookId, composerRec, receiptId, res);
  }
}
