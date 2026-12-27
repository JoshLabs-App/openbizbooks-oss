// 用途：P0-4 老板提醒与深链——邮件/Web Push 点开直达确认卡（?confirm=<inboxId>&book=<bookId>）、
// App 前台轻量轮询云端排队摘要（有新卡立即同步出卡+提醒，不等 60 秒后台同步）、
// Web Push 订阅开关（浏览器/PWA；原生壳没有 PushManager，如实说明走邮件+应用内提醒）。

import { wb, esc, toast, switchTab, persist, tool, toolForBook, today, localDateStr } from './wb-state.mjs';
import { inboxCardFor } from './cloud-sync.mjs';
import { runBatchResolve } from './trust-policy.mjs';
import { systemNotify } from './system-notify.mjs';

/** 解析确认卡深链。confirm 可以是排队回执的 proposalId（inbox id）或设备上的卡片 id。 */
export function parseConfirmDeepLink(search) {
  try {
    const q = new URLSearchParams(String(search || ''));
    const confirm = q.get('confirm') || '';
    if (!confirm) return null;
    return { confirm, bookId: q.get('book') || '' };
  } catch { return null; }
}

/** 跨账本待确认聚合（纯函数）：current 本账卡 + other 其它账本卡（带账本名）。 */
export function aggregatePending(currentBookId, booksPending) {
  const current = [];
  const other = [];
  for (const { bookId, bookName, proposals } of booksPending || []) {
    for (const p of proposals || []) {
      const item = { ...p, bookId, bookName };
      if (bookId === currentBookId) current.push(item); else other.push(item);
    }
  }
  return { current, other, total: current.length + other.length };
}

/** 读全部本机账本的待确认卡（跨账本可见，P0-4）。localOnly 账本也读（卡可能在里面）。 */
export function allBooksPending() {
  let books = [];
  try {
    books = wb.k.call('sync.preparePush', { limit: 0, includeLocalOnly: true }).books || [];
  } catch { books = []; }
  if (!books.length) books = [{ id: wb.book, name: wb.manifest?.book?.name || wb.book }];
  const per = books.map((b) => {
    const bookId = b.id || b.bookId;
    let proposals = [];
    try { proposals = toolForBook(bookId, 'list_pending_proposals').proposals || []; } catch { proposals = []; }
    return { bookId, bookName: b.name || bookId, proposals };
  });
  return aggregatePending(wb.book, per);
}

let deepLinkHandledFor = '';

/**
 * 处理确认卡深链：切到卡所在账本 → 同步拉卡 → 切到同事页 → 滚到卡片并高亮。
 * deps 由 workbench 注入（switchBook/syncNow），避免循环依赖。返回是否处理了深链。
 */
export async function handleConfirmDeepLink(deps = {}) {
  if (typeof location === 'undefined') return false;
  const link = parseConfirmDeepLink(location.search);
  if (!link) return false;
  const key = `${link.bookId}:${link.confirm}`;
  if (deepLinkHandledFor === key) return true;
  deepLinkHandledFor = key;
  try {
    const mapped = inboxCardFor(link.confirm);
    const targetBook = link.bookId || mapped?.bookId || '';
    if (targetBook && targetBook !== wb.book && deps.switchBook) {
      await deps.switchBook(targetBook);
    }
    if (deps.syncNow) await deps.syncNow();
    switchTab('colleague');
    wb.onRenderAll?.();
    const cardId = mapped?.proposalId || inboxCardFor(link.confirm)?.proposalId || link.confirm;
    const el = document.getElementById(`card-${cardId}`)
      || document.querySelector(`[data-id="${CSS.escape(cardId)}"]`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.classList.add('proposal-deep-link-highlight');
      setTimeout(() => el.classList.remove('proposal-deep-link-highlight'), 4000);
      toast('这张卡在等你确认，点「确认入账」或「驳回」。', 'ok');
    } else {
      toast('已打开待确认列表；如果卡还没出现，等同步完成再看。', 'info');
    }
  } catch { /* 深链处理失败不挡正常使用 */ }
  try {
    const url = new URL(location.href);
    url.searchParams.delete('confirm');
    url.searchParams.delete('book');
    history.replaceState(null, '', url.toString());
  } catch { /* private mode */ }
  return true;
}

// ------------------------------------------------------------------ 前台轮询提醒

let pollTimer = null;
let lastKnownQueued = null;
let lastKnownLatest = null;

/**
 * App 在前台时每 20 秒问一次云端排队摘要：有新卡排队就立即同步出卡并提醒，
 * 不用等 60 秒后台同步。页面隐藏时停（后台靠邮件/Web Push）。
 */
export function startProposalPoll(deps = {}) {
  if (pollTimer || typeof document === 'undefined') return;
  const tick = async () => {
    if (document.visibilityState !== 'visible' || !wb.cloud?.signedIn || !navigator.onLine) return;
    let summary;
    try { summary = await wb.cloud.inboxSummary(); } catch { return; }
    const queued = summary.queued ?? 0;
    const latest = summary.latestAt ?? null;
    const isNew = lastKnownLatest !== null && latest !== null && latest > lastKnownLatest && queued > 0;
    lastKnownQueued = queued;
    if (latest !== null) lastKnownLatest = Math.max(lastKnownLatest || 0, latest);
    if (isNew) {
      toast(`外部 AI 提了新卡，正在同步…（排队 ${queued} 张）`, 'info');
      if (deps.syncNow) await deps.syncNow();
      wb.onRenderAll?.();
      notifyInApp(queued);
    }
  };
  pollTimer = setInterval(tick, 20_000);
  tick();
  checkDeadlineReminders();
}

function notifyInApp(queued) {
  // 系统提醒统一层：分类开关 + 同类合并 + 桌面桥/浏览器通知，点击直达待确认。
  systemNotify({
    category: 'confirm', key: 'queued',
    title: 'OpenBizBooks 待确认',
    body: `有 ${queued} 张卡在等你确认，点开查看。`,
    target: { tab: 'colleague' },
  });
}

// ------------------------------------------------------------------ Web Push 开关

export function webPushSupported() {
  return typeof navigator !== 'undefined'
    && 'serviceWorker' in navigator
    && typeof window !== 'undefined' && 'PushManager' in window
    && typeof Notification !== 'undefined';
}

function urlBase64ToUint8Array(base64) {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const b64 = (base64 + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(b64);
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

/** 打开 Web Push：要通知权限 → 订阅 → 登记云端。返回状态文字给设置页显示。 */
export async function enableWebPush() {
  if (!webPushSupported()) {
    return { ok: false, reason: 'unsupported', text: '这个浏览器/壳不支持 Web Push。原生 App 的系统推送需要新版壳（提审），现在先用邮件提醒 + 打开 App 时的应用内提醒。' };
  }
  if (!wb.cloud?.signedIn) return { ok: false, reason: 'signed-out', text: '请先登录账号，再打开推送提醒。' };
  const { publicKey, enabled } = await wb.cloud.pushVapidKey();
  if (!enabled || !publicKey) {
    return { ok: false, reason: 'server-disabled', text: '云端推送还没启用，先用邮件提醒 + 应用内提醒。' };
  }
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    return { ok: false, reason: 'denied', text: '通知权限没打开。可以在浏览器/系统设置里允许 OpenBizBooks 通知后再试；邮件提醒照常。' };
  }
  const registration = await navigator.serviceWorker.ready;
  let subscription = await registration.pushManager.getSubscription();
  if (!subscription) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey),
    });
  }
  await wb.cloud.savePushSubscription(subscription);
  try { localStorage.setItem('obb_push_enabled', '1'); } catch { /* private mode */ }
  return { ok: true, text: '推送已打开：外部 AI 提卡时，这个设备会收到通知，点开直达确认卡。' };
}

export async function disableWebPush() {
  try {
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.getSubscription();
    if (subscription) {
      await wb.cloud?.deletePushSubscription(subscription.endpoint).catch(() => {});
      await subscription.unsubscribe();
    }
  } catch { /* 关不掉也如实清本地标记 */ }
  try { localStorage.removeItem('obb_push_enabled'); } catch { /* private mode */ }
  return { ok: true, text: '推送已关闭，邮件提醒照常。' };
}

export const webPushEnabledLocally = () => {
  try { return localStorage.getItem('obb_push_enabled') === '1'; } catch { return false; }
};

/** 跨账本卡片行 HTML（标明所属账本；简单记账卡可直接批准写回该账本，复杂卡去该账本处理）。 */
export function otherBookCardHtml(item, { fmt, isOwnerCard }) {
  const simple = !isOwnerCard(item) && (item.actionKind === 'post_journal' || item.actionKind === 'record_doc_payment');
  const actions = simple
    ? `<button class="btn btn-secondary btn-sm" onclick="window.OBB.app.rejectOtherBookProposal('${esc(item.bookId)}','${esc(item.proposalId)}')">驳回</button>
       <button class="btn btn-approve btn-sm" onclick="window.OBB.app.approveOtherBookProposal('${esc(item.bookId)}','${esc(item.proposalId)}')">确认入账</button>`
    : `<button class="btn btn-secondary btn-sm" onclick="window.OBB.app.openOtherBookProposal('${esc(item.bookId)}')">去这本账处理</button>`;
  return `
    <div class="proposal-full-card proposal-compact-card" id="card-${esc(item.proposalId)}">
      <div class="proposal-header proposal-line-1">
        <span class="proposal-amount-pill num">${esc(fmt(item.totalCents))}</span>
        <span class="pill pill-subtle">账本：${esc(item.bookName)}</span>
      </div>
      <div class="proposal-line-2"><strong class="proposal-title-inline">${esc(item.title || '')}</strong></div>
      <div class="proposal-actions-row">
        <span style="font-size:var(--fs-xs);color:var(--text-tertiary);">确认后写回「${esc(item.bookName)}」，当前账本不动。</span>
        <div style="display:flex;gap:6px;">${actions}</div>
      </div>
    </div>`;
}

/** 跨账本批准/驳回：写回卡所属账本（不切当前账本），批准回报由 wb-state 钩子统一发出。 */
/** P1 跨账本批量：只批简单记账卡，逐笔写回各自账本，部分失败不回滚、逐笔列出。 */
export function batchResolveOtherBookProposals(items, decision, { isOwnerCard }) {
  const simple = (items || []).filter((item) => !isOwnerCard(item)
    && (item.actionKind === 'post_journal' || item.actionKind === 'record_doc_payment'));
  if (!simple.length) { toast('其它账本没有可批量处理的简单记账卡。', 'info'); return null; }
  if (decision === 'reject' && !window.confirm(`驳回其它账本这 ${simple.length} 张卡？账本不会变化。`)) return null;
  const result = runBatchResolve(simple, (item) => toolForBook(item.bookId, 'resolve_proposal', {
    proposal_id: item.proposalId, decision,
    ...(decision === 'reject' ? { reason: '老板批量驳回' } : {}),
  }));
  persist();
  wb.onRenderAll();
  const verb = decision === 'approve' ? '入账' : '驳回';
  if (result.failed.length) {
    const lines = result.failed.map((x) => `「${x.item.bookName} · ${x.item.title || x.item.proposalId}」${x.error}`).join('；');
    toast(`其它账本已${verb} ${result.ok.length} 笔，${result.failed.length} 笔没成功（已${verb}的不受影响）：${lines}`, 'error');
  } else {
    toast(`其它账本已${verb} ${result.ok.length} 笔。`, 'ok');
  }
  return result;
}

export function resolveOtherBookProposal(bookId, proposalId, decision) {
  const res = toolForBook(bookId, 'resolve_proposal', {
    proposal_id: proposalId,
    decision,
    ...(decision === 'reject' ? { reason: '老板驳回' } : {}),
  });
  persist();
  return res;
}

let lastDeadlineCheckDay = '';
/** 到期账单 + 工资/税务截止提醒：每天最多查一次，7 天内到期才提醒，同类合并防刷屏。 */
export function checkDeadlineReminders() {
  const day = today();
  if (lastDeadlineCheckDay === day) return;
  lastDeadlineCheckDay = day;
  const soon = localDateStr(new Date(Date.now() + 7 * 24 * 3600 * 1000));
  try {
    const st = tool('get_tax_and_cashflow_status', { as_of: day });
    const due = st?.salesTax?.filingDueDate || '';
    if (due && due <= soon && Number(st.salesTax.netPayableCents || 0) > 0) {
      systemNotify({ category: 'deadlines', key: `sales-tax-${due}`, title: '销售税申报截止临近',
        body: `本期销售税 ${due} 截止，点开查看应交金额。`, target: { tab: 'tax' } });
    }
  } catch { /* 税务状态读不到不挡记账 */ }
  try {
    const open = [
      ...(tool('query_ledger', { scope: 'documents', doc_type: 'invoice', open_only: true, limit: 100 }).items || []),
      ...(tool('query_ledger', { scope: 'documents', doc_type: 'bill', open_only: true, limit: 100 }).items || []),
    ].filter((d) => d.dueDate && d.dueDate <= soon);
    if (open.length) {
      systemNotify({ category: 'bills', key: `due-${day}`, title: '有账单/发票到期',
        body: `${open.length} 张单据 7 天内到期或已逾期，点开查看。`, target: { tab: 'invoices' } });
    }
  } catch { /* 单据读不到不挡记账 */ }
}
