// 用途：老板批准「发送」确认卡之后的真正投递（D-325）：在设备上生成发票文件 / 会计包 / 只读会计链接，调起系统分享面板或带好收件人的邮件草稿，由老板亲手点发送；回执只写「已交给系统分享」，从不写「已发出」。
// Approved sends only queue rows in the kernel's jm_outbox; this module finishes them ON THE DEVICE with web-standard
// capabilities (Web Share with files, mailto draft, file download). Whether the mail really leaves is the owner's own tap,
// so the status we record is `handed_off`, never `sent`.

import { renderInvoicePrintHtml } from './jm-print-docs.mjs';
import { buildAccountantNote } from './cpa-handover.mjs';
import { emptyHtml } from './ui-empty.mjs';
import { wb, NATIVE, $, esc, today, fmt, toast, explain, modal, closeModal, rpc, tool, persist } from './wb-state.mjs';

export const OUTBOUND_TOOLS = new Set(['deliver_document', 'create_cpa_link', 'export_cpa_pack']);

const CHANNEL_ZH = { email_document: '发票', cpa_pack: '会计包', cpa_link: '会计查看链接' };

function b64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** 老板还没处理完的发送（排队 / 没交成），最新在前。 */
export function pendingDeliveries(callTool = tool) {
  try { return (callTool('list_deliveries', { status: 'all' }).deliveries || []).filter((d) => d.status === 'queued' || d.status === 'failed'); } catch { return []; }
}
export function recentDeliveries(callTool = tool) {
  try { return (callTool('list_deliveries', { status: 'all' }).deliveries || []).slice(0, 12); } catch { return []; }
}

function mailtoUrl({ to, subject, body }) {
  return `mailto:${encodeURIComponent(to || '')}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

/**
 * 把文件 / 文字交给系统：优先 Web Share（带文件）；不支持就下载文件 + 打开带好收件人、主题、正文的邮件草稿（网页邮件草稿不能自带附件，正文会提醒）。
 * 返回 state：shared（系统分享面板已走完）/ draft_opened（邮件草稿已打开）/ cancelled（老板关掉了面板）/ failed。
 */
export async function handOffToSystem({ to = '', subject, body, files = [], url = '' }, env = {}) {
  const nav = env.navigator ?? globalThis.navigator;
  const download = env.download ?? defaultDownload;
  const openUrl = env.openUrl ?? defaultOpenUrl;
  const text = [body, to ? `收件人：${to}` : ''].filter(Boolean).join('\n\n');
  const data = { title: subject, text, ...(url ? { url } : {}) };
  if (files.length && typeof nav?.canShare === 'function' && nav.canShare({ files })) {
    try { await nav.share({ ...data, files }); return { state: 'shared', method: 'share' }; } catch (e) {
      if (e?.name === 'AbortError') return { state: 'cancelled', method: 'share' };
    }
  } else if (!files.length && typeof nav?.share === 'function' && !to) {
    try { await nav.share(data); return { state: 'shared', method: 'share' }; } catch (e) {
      if (e?.name === 'AbortError') return { state: 'cancelled', method: 'share' };
    }
  }
  try {
    for (const f of files) await download(f);
    const note = files.length ? `\n\n（附件「${files.map((f) => f.name).join('、')}」已保存到本机，请在这封邮件里添加后再发送。）` : '';
    openUrl(mailtoUrl({ to, subject, body: `${body}${url ? `\n\n${url}` : ''}${note}` }));
    return { state: 'draft_opened', method: files.length ? 'mailto+download' : 'mailto' };
  } catch (e) {
    return { state: 'failed', method: 'mailto', error: String(e?.message || e) };
  }
}

async function defaultDownload(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (NATIVE) { NATIVE.post({ type: 'saveFile', name: file.name, base64: b64(bytes) }); return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

function defaultOpenUrl(url) {
  if (NATIVE) { NATIVE.post({ type: 'openExternal', url }); return; }
  window.location.href = url;
}

// ---------------------------------------------------------------- 各通道准备内容

export function invoiceMaterial(d, env = {}) {
  const get = env.tool ?? tool;
  const doc = get('get_document_detail', { id: d.payload.doc_id }).document;
  if (!doc) throw new Error('找不到这张单据');
  const book = (env.rpc ?? rpc)('book.get', { bookId: wb.book });
  const loc = ['zh', 'en', 'bi', 'fr'].includes(doc.payload?.documentLocale) ? doc.payload.documentLocale : 'bi';
  const html = renderInvoicePrintHtml({ doc, book, formatCents: env.fmt ?? fmt, locale: loc });
  const no = doc.docNumber || doc.id;
  const file = new File([html], `${no}.html`, { type: 'text/html' });
  const en = loc === 'en';
  const money = (env.fmt ?? fmt)(doc.totalCents || 0);
  const due = doc.dueDate || '';
  const body = en
    ? `Hello,\n\nPlease find invoice ${no} attached. Amount due: ${money}${due ? `, due ${due}` : ''}.\n\nThank you,\n${book?.name || ''}`
    : `您好，\n\n附上发票 ${no}，金额 ${money}${due ? `，到期日 ${due}` : ''}。用浏览器打开附件即可查看，也可以直接打印或另存为 PDF。\n\n谢谢！\n${book?.name || ''}`;
  return { to: d.payload.to_email || d.target, subject: en ? `Invoice ${no} from ${book?.name || ''}` : `发票 ${no}（${book?.name || ''}）`, body: d.payload.message ? `${d.payload.message}\n\n${body}` : body, files: [file] };
}

function packMaterial(d, env) {
  const call = env.rpc ?? rpc;
  const year = Number(d.payload.year) || Number(today().slice(0, 4));
  const bundle = call('cfo.cpaExport', { bookId: wb.book, asOfDate: today(), year });
  const book = call('book.get', { bookId: wb.book });
  const files = (bundle.files || []).map((f) => new File([f.content ?? ''], f.filename, { type: f.mimeType || 'text/csv;charset=utf-8' }));
  return { to: d.payload.to_email || d.target, subject: `${year} 年会计资料包（${book?.name || ''}）`, body: buildAccountantNote(bundle.summary || {}, env.fmt ?? fmt), files };
}

async function linkMaterial(d, env) {
  const cloud = env.cloud ?? wb.cloud;
  if (!cloud?.signedIn) { const e = new Error('要先登录云端账号才能生成会计查看链接'); e.code = 'NEEDS_SIGNIN'; throw e; }
  const year = Number(today().slice(0, 4));
  const r = await cloud.createCpaLink({ bookId: wb.book, year, ttlDays: Number(d.payload.expires_days) || 30, label: d.payload.accountant_name || '' });
  const book = (env.rpc ?? rpc)('book.get', { bookId: wb.book });
  return {
    to: d.payload.email || d.target || '', files: [], url: r.shareUrl,
    subject: `${book?.name || ''} 的账本只读查看链接`,
    body: `您好，这是只读查看链接（${r.ttlDays || 30} 天内有效，只能看不能改，随时可以撤销）：`,
  };
}

/** 做一条发送：准备内容 → 交给系统 → 如实记结果。返回 {state, message}。 */
export async function runDelivery(d, env = {}) {
  const callTool = env.tool ?? tool;
  let mat;
  try {
    mat = d.channel === 'email_document' ? invoiceMaterial(d, env) : d.channel === 'cpa_pack' ? packMaterial(d, env) : await linkMaterial(d, env);
  } catch (e) {
    if (e?.code === 'NEEDS_SIGNIN') return { state: 'needs_signin', message: `${e.message}，登录后再点一次。` };
    return { state: 'failed', message: `没能准备好要发的内容：${e?.message || e}` };
  }
  const r = await handOffToSystem(mat, env);
  if (r.state === 'cancelled') return { state: 'cancelled', message: '已取消，还没有发出。可以随时再点一次。' };
  if (r.state === 'failed') {
    try { callTool('mark_delivery', { delivery_id: d.id, status: 'failed', method: r.method, note: r.error || '' }); } catch { /* ignore */ }
    return { state: 'failed', message: '没能交给系统分享，请再试一次。' };
  }
  callTool('mark_delivery', { delivery_id: d.id, status: 'handed_off', method: r.method });
  return {
    state: 'handed_off',
    message: r.state === 'shared' ? '已交给系统分享，待你在里面点发送。' : '已打开邮件草稿，待你检查后点发送。',
  };
}

// ---------------------------------------------------------------- 界面（与「给会计师的交接包」同一套 m-sheet 组件）

function label(d) {
  const p = d.payload || {};
  if (d.channel === 'email_document') return `${CHANNEL_ZH.email_document} ${p.doc_number || ''}`.trim();
  if (d.channel === 'cpa_pack') return `${p.year || ''} 年${CHANNEL_ZH.cpa_pack}`.trim();
  return CHANNEL_ZH.cpa_link;
}

function renderDeliveries() {
  const list = recentDeliveries();
  const rows = list.map((d) => {
    const open = d.status === 'queued' || d.status === 'failed' || d.status === 'handed_off';
    const act = d.status === 'handed_off' ? '再分享一次' : d.status === 'failed' ? '再试一次' : '交给系统分享';
    return `
    <div class="m-cell" style="cursor:default;">
      <div class="m-cell-body">
        <span class="m-cell-label">${esc(label(d))}${d.target ? ` → ${esc(d.target)}` : ''}</span>
        <span class="m-cell-sub">${esc(d.statusText || '')}</span>
      </div>
      ${open ? `<div class="m-cell-right" style="display:flex;gap:var(--space-2);">
        ${d.status !== 'handed_off' ? `<button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.cancelDelivery('${esc(d.id)}')">不发了</button>` : ''}
        ${d.channel === 'email_document' && d.status !== 'handed_off' ? `<button type="button" class="btn btn-primary btn-xs" onclick="window.OBB.app.openInvoiceSendConfirm('${esc(d.id)}')">直接发送</button>` : ''}
        <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.runDeliveryNow('${esc(d.id)}')">${act}</button>
      </div>` : ''}
    </div>`;
  }).join('');
  modal('obb-deliveries', `
    <div class="m-sheet-nav">
      <span></span>
      <span class="m-nav-title" style="font-size:var(--fs-md);">待发送</span>
      <button type="button" class="m-nav-act is-close" aria-label="关闭" onclick="window.OBB.app.closeModal('obb-deliveries')">✕</button>
    </div>
    <p class="mf-hint" style="margin:0 0 var(--space-2);">你批准的发送都在这里。发票可以点「直接发送」，核对收件人后经邮件服务发出；也可以交给系统分享或邮件草稿，自己点发送。没确认就不会发出。</p>
    ${rows ? `<div class="m-group">${rows}</div>` : emptyHtml({ icon: 'muse-mail', title: '没有待发送的内容', hint: '让 AI 同事帮你发发票或会计资料，你批准后会出现在这里。' })}
  `);
}

export function openDeliveriesModal() { renderDeliveries(); }

export async function runDeliveryNow(id) {
  const d = recentDeliveries().find((x) => x.id === id);
  if (!d) { toast('找不到这条发送记录。', 'error'); return; }
  try {
    const r = await runDelivery(d);
    persist();
    toast(r.message, r.state === 'handed_off' ? 'ok' : r.state === 'cancelled' ? 'info' : 'error');
  } catch (e) {
    toast(explain(e), 'error');
  }
  if ($('obb-deliveries')?.classList.contains('active')) renderDeliveries();
}

export function cancelDelivery(id) {
  try { tool('mark_delivery', { delivery_id: id, status: 'cancelled' }); persist(); toast('已取消，没有发出。', 'info'); } catch (e) { toast(explain(e), 'error'); }
  renderDeliveries();
}

/** 老板批准了一张待确认卡之后：若是发送卡且确实批准成功了，直接打开「待发送」（系统分享要老板再亲手点一下才会调起）。 */
export function afterOwnerApprove(prop) {
  if (!OUTBOUND_TOOLS.has(prop?.toolName)) return false;
  const stillPending = (tool('list_pending_proposals').proposals || []).some((x) => x.proposalId === prop.proposalId);
  if (stillPending) return false;
  openDeliveriesModal();
  return true;
}

/** 批准了一张发送卡：直接打开「待发送」，下一步由老板亲手点（系统分享需要一次真实点按）。 */
export function afterApprove(res) {
  const name = res?.proposal?.toolName || res?.proposal?.tool_name || '';
  if (!OUTBOUND_TOOLS.has(name)) return false;
  openDeliveriesModal();
  return true;
}

export { closeModal };
