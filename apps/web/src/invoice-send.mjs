// 用途：发票真发送确认页 + 发信身份设置 + 发送记录/分享链接。
// 老板在确认页核对收件人/主题/正文/发信身份后点「确认发送」，云端才经邮件服务商发出；
// 状态只认服务商回执（sent=服务商已接受，delivered/bounced/opened 来自 webhook，
// 分享链接 viewed 来自真实打开）。不带任何在线付款入口。
import { wb, $, esc, toast, explain, modal, closeModal, rpc, tool, persist, fmt } from './wb-state.mjs';
import { invoiceMaterial, recentDeliveries } from './delivery-outbox.mjs';

const STATE_ZH = {
  queued: '排队中', sent: '已发出（邮件服务商已接受）', delivered: '已送达', bounced: '退信',
  opened: '客户已打开邮件', clicked: '客户已点击', failed: '发送失败',
};
export function deliveryStateText(state) { return STATE_ZH[state] || state || ''; }

let pending = null; // { delivery, material, sender }

function field(label, inner) {
  return `<label style="display:block;margin:0 0 var(--space-3);"><span class="mf-hint" style="display:block;margin-bottom:4px;">${esc(label)}</span>${inner}</label>`;
}
const inputStyle = 'width:100%;box-sizing:border-box;padding:10px;border:1px solid var(--border-default);border-radius:8px;background:var(--bg-surface);color:var(--text-primary);';

/** 打开真发送确认页：先拉发信身份，核对无误老板点确认才发。 */
export async function openInvoiceSendConfirm(id) {
  const d = recentDeliveries().find((x) => x.id === id);
  if (!d || d.channel !== 'email_document') { toast('找不到这条发票发送记录。', 'error'); return; }
  if (!wb.cloud?.signedIn) { toast('要先登录云端账号才能直接发送；也可以用系统分享自己发。', 'error'); return; }
  let mat;
  try { mat = invoiceMaterial(d); } catch (e) { toast(explain(e), 'error'); return; }
  let sender = null;
  try { sender = await wb.cloud.invoiceSender(wb.book); } catch { sender = null; }
  pending = { delivery: d, material: mat, sender };
  const fromLine = sender
    ? `${sender.senderName || ''} <${sender.effectiveFrom}>${sender.customDomainActive ? '' : '（经 OpenBizBooks 发出）'}`
    : '经 OpenBizBooks 发出';
  const replyLine = sender?.effectiveReplyTo ? `客户回复到：${sender.effectiveReplyTo}` : '';
  modal('obb-invoice-send', `
    <div class="m-sheet-nav"><span></span><span class="m-nav-title" style="font-size:var(--fs-md);">确认发送发票</span>
      <button type="button" class="m-nav-act is-close" aria-label="关闭" onclick="window.OBB.app.closeModal('obb-invoice-send')">✕</button></div>
    <p class="mf-hint" style="margin:0 0 var(--space-3);">核对收件人、主题和正文，点「确认发送」才会发出。发件人：${esc(fromLine)}${replyLine ? `<br>${esc(replyLine)}` : ''}</p>
    ${field('收件人邮箱', `<input id="inv-send-to" type="email" value="${esc(mat.to || '')}" style="${inputStyle}">`)}
    ${field('主题', `<input id="inv-send-subject" type="text" value="${esc(mat.subject || '')}" style="${inputStyle}">`)}
    ${field('正文', `<textarea id="inv-send-body" rows="7" style="${inputStyle}">${esc(mat.body || '')}</textarea>`)}
    <p class="mf-hint">附件是发票文件，邮件里还会附一个查看发票的链接（90 天有效，可撤销）。</p>
    <div style="display:flex;gap:var(--space-2);margin-top:var(--space-3);">
      <button type="button" class="btn btn-secondary" style="flex:1;" onclick="window.OBB.app.openInvoiceSenderSettings()">发信身份设置</button>
      <button type="button" class="btn btn-primary" style="flex:1;" onclick="window.OBB.app.confirmInvoiceSend()">确认发送</button>
    </div>`);
}

export async function confirmInvoiceSend() {
  if (!pending) return;
  const to = $('inv-send-to')?.value?.trim() || '';
  const subject = $('inv-send-subject')?.value?.trim() || '';
  const text = $('inv-send-body')?.value || '';
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(to)) { toast('收件人邮箱不对，请检查。', 'error'); return; }
  const d = pending.delivery;
  const docId = d.payload.doc_id;
  let snapshotHtml = '';
  try { snapshotHtml = await pending.material.files[0].text(); } catch { snapshotHtml = ''; }
  if (!snapshotHtml) { toast('没能准备好发票文件，请再试一次。', 'error'); return; }
  const book = rpc('book.get', { bookId: wb.book });
  try {
    const r = await wb.cloud.sendInvoice({
      confirm: true, bookId: wb.book, docId, docNumber: d.payload.doc_number || '',
      to, subject, text, snapshotHtml, businessName: book?.name || '',
      idempotencyKey: `inv-send:${d.id}:${to}`,
    });
    tool('mark_delivery', { delivery_id: d.id, status: 'sent', method: 'email_cloud', note: `${r.delivery.provider} ${r.delivery.id}` });
    persist();
    closeModal('obb-invoice-send');
    pending = null;
    toast(r.duplicate ? '这封之前已经发出过了，没有重复发送。' : `已发出到 ${to}。送达/退信/打开状态会在发送记录里更新。`, 'ok');
  } catch (e) {
    toast(`没发出去：${explain(e)}。可以改用系统分享自己发。`, 'error');
  }
}

/** 发信身份设置：显示名/回复邮箱/自有域名发件地址（未验证域名会被云端拒绝并说明）。 */
export async function openInvoiceSenderSettings() {
  if (!wb.cloud?.signedIn) { toast('要先登录云端账号。', 'error'); return; }
  let s = null;
  try { s = await wb.cloud.invoiceSender(wb.book); } catch (e) { toast(explain(e), 'error'); return; }
  modal('obb-invoice-sender', `
    <div class="m-sheet-nav"><span></span><span class="m-nav-title" style="font-size:var(--fs-md);">发信身份</span>
      <button type="button" class="m-nav-act is-close" aria-label="关闭" onclick="window.OBB.app.closeModal('obb-invoice-sender')">✕</button></div>
    <p class="mf-hint" style="margin:0 0 var(--space-3);">发票邮件的发件人显示名和客户回复到的邮箱。当前发件地址：${esc(s.effectiveFrom)}${s.customDomainActive ? '（你的已验证域名）' : '（经 OpenBizBooks 发出，回复直达你的邮箱）'}。</p>
    ${field('发件人显示名（通常是生意名）', `<input id="inv-sender-name" type="text" value="${esc(s.senderName || '')}" style="${inputStyle}">`)}
    ${field('客户回复到的邮箱', `<input id="inv-sender-reply" type="email" value="${esc(s.replyTo || '')}" placeholder="${esc(s.effectiveReplyTo || '')}" style="${inputStyle}">`)}
    ${field('自有域名发件地址（可选，域名须先完成发信验证）', `<input id="inv-sender-from" type="email" value="${esc(s.customFrom || '')}" placeholder="invoices@yourbusiness.ca" style="${inputStyle}">`)}
    <button type="button" class="btn btn-primary" style="width:100%;" onclick="window.OBB.app.saveInvoiceSenderSettings()">保存</button>`);
}

export async function saveInvoiceSenderSettings() {
  try {
    await wb.cloud.saveInvoiceSender({
      bookId: wb.book,
      senderName: $('inv-sender-name')?.value?.trim() || '',
      replyTo: $('inv-sender-reply')?.value?.trim() || '',
      customFrom: $('inv-sender-from')?.value?.trim() || '',
    });
    closeModal('obb-invoice-sender');
    toast('发信身份已保存。', 'ok');
  } catch (e) { toast(explain(e), 'error'); }
}

/** 发送记录 + 分享链接打开情况。 */
export async function openInvoiceDeliveries() {
  if (!wb.cloud?.signedIn) { toast('要先登录云端账号。', 'error'); return; }
  let data;
  try { data = await wb.cloud.invoiceDeliveries(wb.book); } catch (e) { toast(explain(e), 'error'); return; }
  const rows = (data.deliveries || []).map((d) => `
    <div class="m-cell" style="cursor:default;"><div class="m-cell-body">
      <span class="m-cell-label">${esc(d.docNumber || '发票')} → ${esc(d.to)}</span>
      <span class="m-cell-sub">${esc(deliveryStateText(d.state))}${d.error ? ` · ${esc(d.error)}` : ''} · ${esc(new Date(d.createdAt).toLocaleString())}</span>
    </div></div>`).join('');
  const links = (data.shareLinks || []).filter((l) => !l.revoked).map((l) => `
    <div class="m-cell" style="cursor:default;"><div class="m-cell-body">
      <span class="m-cell-label">${esc(l.docNumber || '发票')} 查看链接</span>
      <span class="m-cell-sub">${l.viewCount > 0 ? `客户已打开 ${l.viewCount} 次` : '客户还没打开'} · 有效期到 ${esc(new Date(l.expiresAt).toLocaleDateString())}</span>
    </div><div class="m-cell-right"><button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.revokeInvoiceShare('${esc(l.id)}')">撤销链接</button></div></div>`).join('');
  modal('obb-invoice-deliveries', `
    <div class="m-sheet-nav"><span></span><span class="m-nav-title" style="font-size:var(--fs-md);">发票发送记录</span>
      <button type="button" class="m-nav-act is-close" aria-label="关闭" onclick="window.OBB.app.closeModal('obb-invoice-deliveries')">✕</button></div>
    ${rows ? `<div class="m-group">${rows}</div>` : '<p class="mf-hint">还没有直接发送的发票记录。</p>'}
    ${links ? `<p class="mf-hint" style="margin:var(--space-3) 0 var(--space-2);">分享链接</p><div class="m-group">${links}</div>` : ''}
    <button type="button" class="btn btn-secondary" style="width:100%;margin-top:var(--space-3);" onclick="window.OBB.app.openInvoiceSenderSettings()">发信身份设置</button>`);
}

export async function revokeInvoiceShare(id) {
  try {
    await wb.cloud.revokeInvoiceShare(id);
    toast('链接已撤销，客户再打开会看到已失效。', 'ok');
    openInvoiceDeliveries();
  } catch (e) { toast(explain(e), 'error'); }
}

export { fmt };
