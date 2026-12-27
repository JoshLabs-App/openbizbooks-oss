// 用途：疑似重复支出的逐笔多行明细（时间/分类/备注分行列出）、AI 同事异同推理、直接点选保留/冲销、1 秒合并、标记非重复与一键撤销。

import { GoogleDrive } from './google-drive.mjs';
import { isLocalReceiptId } from './receipt-queue.mjs';
import { wb, icons, esc, fmt, toast, explain, modal, closeModal, persist, rpc, acctName } from './wb-state.mjs';

let lastDupUndo = null;
let dupModalState = null;
const inlineDupState = new Map(); // `${book}:${date}:${totalCents}` -> { keepSet, expanded, userTouched }
const aiVerdictCache = new Map(); // sig -> string (or 'pending')

function formatRecordedAt(createdAt) {
  const s = String(createdAt || '').trim();
  if (!s) return '';
  return s.slice(0, 16).replace('T', ' ');
}

function sourceLabel(origin) {
  if (origin === 'joshmoney') return 'JoshMoney 迁入';
  if (origin === 'receipt') return '小票识别';
  return '';
}

/** Formats one entry strictly on separate lines (时间 / 分类 / 备注与付款), never mixed into one sentence. */
function renderEntryFieldsHtml(r, { isIncome = false } = {}) {
  const rec = formatRecordedAt(r.createdAt);
  const src = sourceLabel(r.sourceOrigin);
  const timeExtra = [rec ? `录入 ${rec}` : '', src].filter(Boolean).join(' · ');
  const cat = acctName(r.expenseCode || r.revenueCode, r.expenseName || r.revenueName) || (isIncome ? '未分类收入' : '未分类支出');
  const pay = acctName(r.paymentCode, r.paymentName) || '未指定账户';
  const memo = (r.memo || '').trim();
  const contact = (r.contactName || '').trim();
  const memoText = memo
    ? `${esc(memo)}${contact && !memo.toLowerCase().includes(contact.toLowerCase()) ? `（${esc(contact)}）` : ''}`
    : (contact ? esc(contact) : '<span style="color:var(--text-tertiary);">未填备注</span>');
  const taxHtml = r.taxCents ? `<span style="color:var(--tax-text);">含税 ${fmt(r.taxCents)}</span>` : '无税';
  const driveHtml = r.driveFileId
    ? (isLocalReceiptId(r.driveFileId)
      ? ` · <button type="button" class="de-link-btn" onclick="event.stopPropagation(); window.OBB.app.previewReceiptByDriveId(${esc(JSON.stringify(r.driveFileId))})">看本机小票</button>`
      : ` · <a href="${esc(GoogleDrive.viewUrl(r.driveFileId))}" target="_blank" rel="noopener" onclick="event.stopPropagation()" style="color:var(--brand-teal);font-weight:600;">查看小票原图</a>`)
    : '';

  return `
    <div class="dup-entry-lines">
      <div class="dup-entry-line"><span class="dup-line-key">时间</span><span>${esc(r.date)}${timeExtra ? ` <span style="color:var(--text-tertiary);">（${esc(timeExtra)}）</span>` : ''}</span></div>
      <div class="dup-entry-line"><span class="dup-line-key">分类</span><strong>${esc(cat)}</strong></div>
      <div class="dup-entry-line"><span class="dup-line-key">备注</span><span>${memoText}</span></div>
      <div class="dup-entry-line"><span class="dup-line-key">账户</span><span>${esc(pay)} · ${taxHtml}${driveHtml}</span></div>
    </div>`;
}

function requestCloudAiVerdict(sig, facts) {
  if (!wb.cloud?.signedIn || (typeof navigator !== 'undefined' && !navigator.onLine)) return null;
  const cached = aiVerdictCache.get(sig);
  if (cached && cached !== 'pending') return cached;
  if (cached === 'pending') return null;
  aiVerdictCache.set(sig, 'pending');
  wb.cloud.colleagueReply(facts, '请按同事规则判断这组同日同金额支出哪里相同、哪里不同，并给老板一句拍板建议')
    .then((rep) => {
      if (rep?.verdict) {
        aiVerdictCache.set(sig, rep.verdict);
        wb.onRenderAll();
      } else {
        aiVerdictCache.delete(sig);
      }
    })
    .catch(() => { aiVerdictCache.delete(sig); });
  return null;
}

function getOrInitInlineState(key, rows, recommendedKeepId, canAutoMerge) {
  const validIds = new Set(rows.map((r) => r.id));
  const cur = inlineDupState.get(key);
  if (cur) {
    const pruned = [...cur.keepSet].filter((id) => validIds.has(id));
    if (pruned.length > 0 || cur.userTouched) {
      cur.keepSet = new Set(pruned);
      return cur;
    }
  }
  const initialKeep = canAutoMerge
    ? new Set([recommendedKeepId || rows[0].id])
    : new Set(rows.map((r) => r.id));
  const next = { keepSet: initialKeep, expanded: false, userTouched: false };
  inlineDupState.set(key, next);
  return next;
}

/** Builds the colleague's anomaly review card: structured multi-line evidence per entry + AI colleague reasoning. */
export function duplicateProbeCard(d = {}) {
  const cents = Number(d.totalCents || 0);
  const dateArg = esc(JSON.stringify(d.date));
  let info = null;
  if (wb.k && d.date && cents > 0) {
    try { info = rpc('ledger.inspectDuplicates', { bookId: wb.book, date: d.date, totalCents: cents }); } catch { info = null; }
  }
  const rows = info?.rows || [];
  if (rows.length < 2) {
    return {
      title: `${d.date} 有 ${d.count} 笔 ${fmt(cents)} 的支出`,
      summary: '请核对是否为重复记账。',
      actions: [
        { label: '不是重复', cls: 'btn-secondary', action: `window.OBB.app.dismissDuplicates(${dateArg},${cents})` },
        { label: '核对合并', cls: 'btn-approve', action: `window.OBB.app.openDuplicateModal(${dateArg},${cents})` },
      ],
    };
  }

  const key = `${wb.book}:${d.date}:${cents}`;
  const state = getOrInitInlineState(key, rows, info.recommendedKeepId, info.canAutoMerge);
  const keepIds = rows.filter((r) => state.keepSet.has(r.id)).map((r) => r.id);
  const voidCount = rows.length - keepIds.length;
  const shownRows = !state.expanded && rows.length > 5 ? rows.slice(0, 4) : rows;
  const hiddenCount = rows.length - shownRows.length;

  let preview = null;
  if (keepIds.length >= 1 && voidCount >= 1) {
    try { preview = rpc('ledger.mergeDuplicates', { bookId: wb.book, date: d.date, totalCents: cents, keepTxIds: keepIds, dryRun: true }); } catch { preview = null; }
  }

  const sig = `${key}:${rows.map((r) => r.id).join(',')}`;
  const aiVerdict = requestCloudAiVerdict(sig, {
    date: d.date,
    eachAmount: fmt(cents),
    count: rows.length,
    canAutoMerge: info.canAutoMerge,
    allSameCategory: info.allSameCategory,
    redundantSavings: preview ? fmt(preview.savedTotalCents) : fmt(d.redundantTotalCents),
    entries: rows.map((r, i) => ({
      index: i + 1,
      date: r.date,
      recordedAt: formatRecordedAt(r.createdAt),
      category: acctName(r.expenseCode, r.expenseName),
      memo: r.memo || '未填备注',
      paymentAccount: acctName(r.paymentCode, r.paymentName),
      amount: fmt(r.totalCents),
      tax: fmt(r.taxCents),
      hasReceipt: Boolean(r.driveFileId),
    })),
  });

  const listHtml = `
    <div class="dup-inline-list">
      ${shownRows.map((r, idx) => {
        const keep = state.keepSet.has(r.id);
        return `
        <button type="button" class="dup-check-row dup-entry-card ${keep ? 'is-keep' : 'is-void'}" onclick="window.OBB.app.toggleInlineDuplicate(${dateArg},${cents},'${esc(r.id)}')">
          <div class="dup-entry-head">
            <span style="font-weight:700;font-size:var(--fs-sm);">第 ${idx + 1} 笔</span>
            <span style="display:inline-flex;align-items:center;gap:var(--space-2);">
              <span class="num pill-expense" style="font-size:var(--fs-sm);font-weight:700;">${fmt(r.totalCents)}</span>
              <span class="dup-check-pill ${keep ? 'pill-income' : 'pill-expense'}">${keep ? '保留' : '冲销'}</span>
            </span>
          </div>
          ${renderEntryFieldsHtml(r)}
        </button>`;
      }).join('')}
      ${hiddenCount > 0 ? `<button type="button" class="btn btn-secondary btn-xs" style="align-self:flex-start;" onclick="window.OBB.app.expandInlineDuplicate(${dateArg},${cents})">展开其余 ${hiddenCount} 笔（共 ${rows.length} 笔）</button>` : ''}
    </div>`;

  const cats = (d.categories || []).map((c) => acctName(c.code, c.name)).filter(Boolean);
  const label = d.label ? (cats.length === 1 && d.label === d.categories[0]?.name ? cats[0] : d.label) : (cats[0] || '');

  if (keepIds.length === 0) {
    return {
      title: `${d.date} 有 ${rows.length} 笔 ${fmt(cents)} 支出`,
      summary: '请至少点选下面 1 笔为「保留」，再确认合并：',
      bodyHtml: listHtml,
      actions: [
        { label: '不是重复', cls: 'btn-secondary', action: `window.OBB.app.dismissDuplicates(${dateArg},${cents})` },
      ],
    };
  }

  if (voidCount > 0 && preview) {
    const taxNote = preview.savedTaxCents ? `，含税 ${fmt(preview.savedTaxCents)}` : '';
    const defaultVerdict = `这 ${rows.length} 笔的时间、分类与付款信息已逐笔分行在下面（点任意一笔可切换保留/冲销）；合并后留 ${keepIds.length} 笔、冲销 ${voidCount} 笔，支出少算 ${fmt(preview.savedTotalCents)}${taxNote}。`;
    return {
      title: `${d.date} 有 ${rows.length} 笔${info.canAutoMerge ? '相同的' : ''} ${fmt(cents)} 支出${info.canAutoMerge && label ? `（${label}）` : ''}`,
      summary: aiVerdict || defaultVerdict,
      bodyHtml: listHtml,
      actions: [
        { label: keepIds.length === 1 ? '合并成 1 笔' : `留 ${keepIds.length} 笔合并`, cls: 'btn-approve', action: `window.OBB.app.confirmInlineDuplicate(${dateArg},${cents})` },
        { label: '不是重复', cls: 'btn-secondary', action: `window.OBB.app.dismissDuplicates(${dateArg},${cents})` },
      ],
    };
  }

  const diffReason = d.allSameCategory === false ? '（分类不同）' : '（内容不同）';
  const defaultDiffVerdict = `这 ${rows.length} 笔同日同金额，但${d.allSameCategory === false ? '分类不同' : '明细不同'}，我按时间与分类逐笔分行在下面供你对比：`;
  const actions = [
    { label: '不是重复', cls: 'btn-primary', action: `window.OBB.app.dismissDuplicates(${dateArg},${cents})` },
  ];
  if (rows.length === 2) {
    actions.push(
      { label: '只留第 1 笔', cls: 'btn-secondary', action: `window.OBB.app.mergeDuplicates(${dateArg},${cents},[${esc(JSON.stringify(rows[0].id))}])` },
      { label: '只留第 2 笔', cls: 'btn-secondary', action: `window.OBB.app.mergeDuplicates(${dateArg},${cents},[${esc(JSON.stringify(rows[1].id))}])` },
    );
  }
  return {
    title: `${d.date} 有 ${rows.length} 笔同为 ${fmt(cents)} 的支出${diffReason}`,
    summary: aiVerdict || defaultDiffVerdict,
    bodyHtml: listHtml,
    actions,
  };
}

/** Renders an inline multi-line comparison warning inside a pending expense/income card BEFORE "确认入账". */
export function renderSameDayProposalWarning(p) {
  const matches = p?.payload?.sameDayMatches;
  if (!Array.isArray(matches) || !matches.length) return '';
  const isIncome = p?.payload?.entryKind === 'income' || p?.toolName === 'propose_income_or_payment';
  const kindLabel = isIncome ? '收入' : '支出';
  const pillCls = isIncome ? 'pill-income' : 'pill-expense';
  return `
    <div class="dup-proposal-warn">
      <div style="font-weight:700;font-size:var(--fs-sm);margin-bottom:var(--space-2);color:var(--locked-text, var(--text-primary));">
        ${icons.render('sparkles', 14)} 同日（${esc(p.payload.date)}）账上已有 ${Number(p.payload.sameDayMatchCount) || matches.length} 笔 ${fmt(p.totalCents)} ${kindLabel}，${(Number(p.payload.sameDayMatchCount) || matches.length) > matches.length ? `先列出最早的 ${matches.length} 笔给你对比：` : '先列出来给你对比：'}
      </div>
      <div style="display:flex;flex-direction:column;gap:var(--space-2);">
        ${matches.map((r, idx) => `
          <div class="dup-check-row dup-entry-card is-keep" style="cursor:default;">
            <div class="dup-entry-head">
              <span style="font-weight:700;font-size:var(--fs-sm);">已入账第 ${idx + 1} 笔</span>
              <span class="num ${pillCls}" style="font-size:var(--fs-sm);font-weight:700;">${fmt(isIncome ? Math.abs(r.totalCents) : -Math.abs(r.totalCents), { sign: true })}</span>
            </div>
            ${renderEntryFieldsHtml(r, { isIncome })}
          </div>`).join('')}
      </div>
    </div>`;
}

export function toggleInlineDuplicate(date, totalCents, txId) {
  const cents = Number(totalCents);
  const key = `${wb.book}:${date}:${cents}`;
  let st = inlineDupState.get(key);
  if (!st) {
    try {
      const info = rpc('ledger.inspectDuplicates', { bookId: wb.book, date, totalCents: cents });
      st = getOrInitInlineState(key, info.rows || [], info.recommendedKeepId, info.canAutoMerge);
    } catch { return; }
  }
  st.userTouched = true;
  if (st.keepSet.has(txId)) st.keepSet.delete(txId);
  else st.keepSet.add(txId);
  wb.onRenderAll();
}

export function expandInlineDuplicate(date, totalCents) {
  const st = inlineDupState.get(`${wb.book}:${date}:${Number(totalCents)}`);
  if (st) { st.expanded = true; wb.onRenderAll(); }
}

export function confirmInlineDuplicate(date, totalCents) {
  const cents = Number(totalCents);
  const st = inlineDupState.get(`${wb.book}:${date}:${cents}`);
  mergeDuplicates(date, cents, st ? [...st.keepSet] : null);
}

export function mergeDuplicates(date, totalCents, keepTxIds = null) {
  try {
    const cents = Number(totalCents);
    const params = { bookId: wb.book, date, totalCents: cents };
    if (Array.isArray(keepTxIds)) params.keepTxIds = keepTxIds;
    const r = rpc('ledger.mergeDuplicates', params);
    inlineDupState.delete(`${wb.book}:${date}:${cents}`);
    persist();
    lastDupUndo = { kind: 'merge', voidedIds: r.voidedIds, count: r.voidedCount };
    closeModal('obb-dup-modal');
    dupModalState = null;
    wb.onRenderAll();
    toast(
      `已保留 ${r.keptIds.length} 笔 ${fmt(r.totalCents)}，冲销多余 ${r.voidedCount} 笔（支出少算 ${fmt(r.savedTotalCents)}） ✓ <button class="btn btn-secondary btn-xs" style="margin-left:var(--space-2);" onclick="window.OBB.app.undoDuplicateAction()">撤销</button>`,
      'ok',
    );
  } catch (e) { toast(explain(e), 'error'); }
}

export function dismissDuplicates(date, totalCents) {
  try {
    const cents = Number(totalCents);
    rpc('ledger.dismissDuplicateGroup', { bookId: wb.book, date, totalCents: cents });
    inlineDupState.delete(`${wb.book}:${date}:${cents}`);
    persist();
    lastDupUndo = { kind: 'dismiss', date, totalCents: cents };
    closeModal('obb-dup-modal');
    dupModalState = null;
    wb.onRenderAll();
    toast(
      `已标记为正常支出，不再重复提醒 ✓ <button class="btn btn-secondary btn-xs" style="margin-left:var(--space-2);" onclick="window.OBB.app.undoDuplicateAction()">撤销</button>`,
      'info',
    );
  } catch (e) { toast(explain(e), 'error'); }
}

export function undoDuplicateAction() {
  if (!lastDupUndo) return;
  const u = lastDupUndo;
  lastDupUndo = null;
  try {
    if (u.kind === 'merge') {
      rpc('ledger.restoreTransactions', { bookId: wb.book, txIds: u.voidedIds });
      persist();
      wb.onRenderAll();
      toast(`已撤销合并，恢复了刚才冲销的 ${u.count} 笔支出。`, 'info');
    } else if (u.kind === 'dismiss') {
      rpc('ledger.dismissDuplicateGroup', { bookId: wb.book, date: u.date, totalCents: u.totalCents, undo: true });
      persist();
      wb.onRenderAll();
      toast('已恢复这条重复支出提醒。', 'info');
    }
  } catch (e) { toast(explain(e), 'error'); }
}

function renderDuplicateModalBody() {
  if (!dupModalState) return;
  const { date, totalCents, rows, keepSet } = dupModalState;
  const keepIds = rows.filter((r) => keepSet.has(r.id)).map((r) => r.id);
  const preview = keepIds.length >= 1 && keepIds.length < rows.length
    ? (() => { try { return rpc('ledger.mergeDuplicates', { bookId: wb.book, date, totalCents, keepTxIds: keepIds, dryRun: true }); } catch { return null; } })()
    : null;
  const rowsHtml = rows.map((r, idx) => {
    const keep = keepSet.has(r.id);
    return `
      <button type="button" class="dup-check-row dup-entry-card ${keep ? 'is-keep' : 'is-void'}" onclick="window.OBB.app.toggleDuplicateKeep('${esc(r.id)}')">
        <div class="dup-entry-head">
          <span style="font-weight:700;font-size:var(--fs-sm);">第 ${idx + 1} 笔</span>
          <span style="display:inline-flex;align-items:center;gap:var(--space-2);">
            <span class="num pill-expense" style="font-size:var(--fs-sm);font-weight:700;">${fmt(r.totalCents)}</span>
            <span class="dup-check-pill ${keep ? 'pill-income' : 'pill-expense'}">${keep ? '保留' : '冲销'}</span>
          </span>
        </div>
        ${renderEntryFieldsHtml(r)}
      </button>`;
  }).join('');
  const diffHtml = preview
    ? `<div class="dup-preview-box">确认后：保留 ${preview.keptIds.length} 笔，冲销多余 ${preview.voidedCount} 笔（支出少算 <span class="num">${fmt(preview.savedTotalCents)}</span>）</div>`
    : `<div class="dup-preview-box" style="color:var(--text-secondary);">${keepIds.length === 0 ? '请至少点选 1 笔「保留」。' : '当前全部处于「保留」状态；若确实花了多笔点「不是重复」。'}</div>`;
  const dateArg = esc(JSON.stringify(date));
  modal('obb-dup-modal', `
    <div class="mf-head">
      <div><div style="font-size:var(--fs-lg);font-weight:700;">核对疑似重复支出</div>
      <div style="font-size:var(--fs-xs);color:var(--text-secondary);margin-top:2px;">${esc(date)} · 共 ${rows.length} 笔 ${fmt(totalCents)}</div></div>
      <button class="icon-btn" onclick="window.OBB.app.closeModal('obb-dup-modal')" aria-label="关闭">${icons.render('close', 18)}</button>
    </div>
    <div style="display:flex;flex-direction:column;gap:var(--space-2);">${rowsHtml}</div>
    ${diffHtml}
    <div style="display:flex;justify-content:space-between;gap:var(--space-2);flex-wrap:wrap;margin-top:var(--space-1);">
      <button class="btn btn-secondary btn-sm" onclick="window.OBB.app.dismissDuplicates(${dateArg},${totalCents})">不是重复（全部保留）</button>
      <button class="btn btn-approve btn-sm" ${!preview ? 'disabled' : ''} onclick="window.OBB.app.confirmDuplicateModal()">${preview ? `确认合并（冲销 ${preview.voidedCount} 笔）` : '请先选要冲销的项'}</button>
    </div>`);
}

export function openDuplicateModal(date, totalCents) {
  try {
    const info = rpc('ledger.inspectDuplicates', { bookId: wb.book, date, totalCents: Number(totalCents) });
    if (!info.rows || info.rows.length < 2) { toast('这一组已经没有重复支出了。', 'info'); wb.onRenderAll(); return; }
    dupModalState = { date, totalCents: Number(totalCents), rows: info.rows, keepSet: new Set([info.recommendedKeepId || info.rows[0].id]) };
    renderDuplicateModalBody();
  } catch (e) { toast(explain(e), 'error'); }
}

export function toggleDuplicateKeep(txId) {
  if (!dupModalState) return;
  dupModalState.keepSet.has(txId) ? dupModalState.keepSet.delete(txId) : dupModalState.keepSet.add(txId);
  renderDuplicateModalBody();
}

export function confirmDuplicateModal() {
  if (!dupModalState) return;
  mergeDuplicates(dupModalState.date, dupModalState.totalCents, dupModalState.rows.filter((r) => dupModalState.keepSet.has(r.id)).map((r) => r.id));
}
