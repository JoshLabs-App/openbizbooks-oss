// 用途：24×7 同事专属收票邮箱、每日 60 秒晨报与围栏托管规则设置面板（纯设计令牌，零工程黑话）。

import { syncNow } from './sync-bar.mjs';
import { wb, $, esc, fmt, toast, modal, closeModal, icons } from './wb-state.mjs';

let cachedInbox = null;

function renderAgentModalBody(data) {
  const addr = data?.mailbox?.address || '加载中…';
  const brief = data?.latestBrief;
  const items = data?.workItems || [];
  const rules = data?.trustRules || [];
  const now = Date.now();

  const briefHtml = brief
    ? `<div class="obb-peace-strip is-calm" style="margin-top:var(--space-2);">
         <div style="flex:1;min-width:0;">
           <div style="font-weight:700;font-size:var(--fs-sm);color:var(--text-primary);">${esc(brief.title)}</div>
           <div style="font-size:var(--fs-xs);color:var(--text-secondary);margin-top:2px;">${esc(brief.summary)}</div>
         </div>
         <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.refreshCloudMorningBrief()">刷新</button>
       </div>`
    : `<div class="m-group" style="margin-top:var(--space-2);">
         <button type="button" class="m-cell" onclick="window.OBB.app.refreshCloudMorningBrief()">
           <span class="m-cell-icon">${icons.render('sparkles', 17)}</span>
           <div class="m-cell-body"><span class="m-cell-label">生成今日晨间简报</span><span class="m-cell-sub">汇总可用余额、逾期提醒与新收到的账单邮件</span></div>
           <span class="m-chevron" aria-hidden="true"></span>
         </button>
       </div>`;

  const rulesHtml = rules.length
    ? rules.map((r) => {
      const cooling = Number(r.cooldown_until || 0) > now;
      const canToggle = !cooling && Number(r.approved_count || 0) >= 3;
      const statusText = cooling
        ? '已撤销冷静中（30 天内恢复人工确认）'
        : r.l2_enabled
          ? `已开启自动入账（单笔上限 ${fmt(r.max_cents || 20000)}，入账后可在自动入账记录里整批撤销）`
          : `已人工确认 ${r.approved_count} 次${canToggle ? ' · 可开启自动入账' : '（满 3 次可开启）'}`;
      return `
        <div class="m-cell">
          <div class="m-cell-body">
            <span class="m-cell-label">${esc(r.merchant_label || r.merchant_norm)}</span>
            <span class="m-cell-sub">${esc(statusText)}</span>
          </div>
          ${r.l2_enabled
            ? `<button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.toggleAgentTrustRule(${esc(JSON.stringify(r.merchant_norm))},'circuit_break')">撤销并暂停</button>`
            : cooling
              ? '<span class="pill pill-subtle">冷静中</span>'
              : canToggle
                ? `<button type="button" class="btn btn-primary btn-xs" onclick="window.OBB.app.toggleAgentTrustRule(${esc(JSON.stringify(r.merchant_norm))},'enable')">开启自动入账</button>`
                : `<span class="pill pill-subtle">${r.approved_count}/3</span>`}
        </div>`;
    }).join('')
    : '<div class="m-cell"><div class="m-cell-body"><span class="m-cell-sub">同一家常买商家连续确认满 3 次后，这里会出现「$200 以内自动入账」开关；排队中的账单在入账前都只是待确认，对外发催款与发票永远由你亲手确认。</span></div></div>';

  const recentHtml = items.length
    ? items.slice(0, 6).map((it) => `
      <div class="m-cell">
        <div class="m-cell-body">
          <span class="m-cell-label">${esc(it.title)}</span>
          <span class="m-cell-sub">${esc(it.summary)}</span>
        </div>
        <span class="pill ${it.state === 'done' ? 'pill-income' : 'pill-tax'}">${it.state === 'done' ? '已入账' : it.state === 'undone' ? '已撤销' : it.state === 'dismissed' ? '已驳回' : '待确认'}</span>
      </div>`).join('')
    : '<div class="m-cell"><div class="m-cell-body"><span class="m-cell-sub">还没有转发过电子账单。把水电单、软件月费或供应商发票转发到上方邮箱，下次打开自动排好卡片。</span></div></div>';

  return `
    <div class="m-section">
      <div class="m-section-label">专属同事收票邮箱（关 App 也能后台收账单）</div>
      <div class="m-group">
        <div class="m-cell" style="flex-direction:column;align-items:stretch;gap:var(--space-2);">
          <div class="mono" id="agent-mailbox-addr" style="font-size:var(--fs-xs);font-weight:700;color:var(--primary-dark);overflow-wrap:anywhere;line-height:1.45;">${esc(addr).replace('@', '<wbr>@')}</div>
          <div style="display:flex;gap:var(--space-2);flex-wrap:wrap;">
            <button type="button" class="btn btn-primary btn-xs" onclick="window.OBB.app.copyAgentMailbox()">复制邮箱</button>
            <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.rotateAgentMailbox()">更换新地址</button>
          </div>
        </div>
      </div>
      <div class="m-section-foot">水电、宽带、软件月费与供应商 PDF 账单直接转发到这里；高风险与对外催款永远保留草稿等你 1 秒拍板。</div>
    </div>

    <div class="m-section" style="margin-top:var(--space-3);">
      <div class="m-section-label">每日 60 秒晨报</div>
      ${briefHtml}
    </div>

    <div class="m-section" style="margin-top:var(--space-3);">
      <div class="m-section-label">常买商家自动入账（≤ $200 · 撤销一次暂停 30 天）</div>
      <div class="m-group">${rulesHtml}</div>
    </div>

    <div class="m-section" style="margin-top:var(--space-3);">
      <div class="m-section-label">最近后台收到的账单</div>
      <div class="m-group">${recentHtml}</div>
    </div>

    <details class="muse-keypad-fold" style="margin-top:var(--space-3);">
      <summary><span>贴一封电子账单试一试</span><span class="pill pill-subtle" style="font-size:var(--fs-2xs);">展开</span></summary>
      <div style="display:flex;flex-direction:column;gap:var(--space-2);margin-top:10px;">
        <input id="agent-sample-from" class="command-input-field" style="border:1px solid var(--border-default);border-radius:var(--radius-sm);padding:var(--space-2) 10px;" placeholder="发件人，如 Billing <billing@bell.ca>">
        <input id="agent-sample-subj" class="command-input-field" style="border:1px solid var(--border-default);border-radius:var(--radius-sm);padding:var(--space-2) 10px;" placeholder="邮件主题，如 Bell Fiber 11 月宽带账单">
        <textarea id="agent-sample-body" class="command-input-field" rows="3" style="border:1px solid var(--border-default);border-radius:var(--radius-sm);padding:var(--space-2) 10px;" placeholder="粘贴账单正文，如：Total Due $124.30 (HST $14.30) Date 2026-11-29"></textarea>
        <button type="button" class="btn btn-primary btn-sm" onclick="window.OBB.app.submitSampleBillEmail()">交给 Bibi 解析并同步卡片</button>
      </div>
    </details>`;
}

export async function openAgentMailboxModal() {
  if (!wb.cloud?.signedIn) {
    toast('请先登录账号，即可启用 24×7 专属同事收票邮箱。', 'info');
    return;
  }
  closeModal('obb-cloud-login');
  modal('obb-agent-mailbox', `
    <div class="m-sheet-nav">
      <button type="button" class="m-nav-back" onclick="window.OBB.app.closeModal('obb-agent-mailbox'); window.OBB.app.openCloudLogin()">‹ 返回</button>
      <span class="m-nav-title">24×7 收票邮箱与托管</span>
      <button type="button" class="m-nav-act is-close" onclick="window.OBB.app.closeModal('obb-agent-mailbox')" aria-label="关闭">✕</button>
    </div>
    <div id="agent-mailbox-body"><div class="ui-skel-list" aria-label="正在加载专属收票邮箱"><div class="ui-skeleton ui-skel-hero"></div><div class="ui-skeleton ui-skel-row"></div></div></div>`);
  try {
    cachedInbox = await wb.cloud.getAgentInbox();
    const body = $('agent-mailbox-body');
    if (body) body.innerHTML = renderAgentModalBody(cachedInbox);
  } catch (e) {
    const body = $('agent-mailbox-body');
    if (body) body.innerHTML = `<div style="padding:var(--space-5);color:var(--expense-text);">加载失败：${esc(e.message)}</div>`;
  }
}

export function copyAgentMailbox() {
  const addr = cachedInbox?.mailbox?.address || $('agent-mailbox-addr')?.textContent?.trim();
  if (!addr) return;
  const done = () => toast('专属收票邮箱已复制 ✓ 转发账单即可自动整理。', 'ok');
  if (navigator.clipboard?.writeText) { navigator.clipboard.writeText(addr).then(done, () => toast(esc(addr), 'info')); return; }
  toast(esc(addr), 'info');
}

export async function rotateAgentMailbox() {
  try {
    const r = await wb.cloud.rotateAgentMailbox();
    if (cachedInbox) cachedInbox.mailbox = r.mailbox;
    const body = $('agent-mailbox-body');
    if (body && cachedInbox) body.innerHTML = renderAgentModalBody(cachedInbox);
    toast('已更换全新收票地址，旧地址立即失效。', 'ok');
  } catch (e) { toast(`更换失败：${esc(e.message)}`, 'error'); }
}

export async function refreshCloudMorningBrief() {
  try {
    const r = await wb.cloud.refreshMorningBrief();
    cachedInbox = await wb.cloud.getAgentInbox();
    const body = $('agent-mailbox-body');
    if (body) body.innerHTML = renderAgentModalBody(cachedInbox);
    toast(r.brief?.summary ? `晨报已更新：${esc(r.brief.summary)}` : '晨报已刷新。', 'ok');
  } catch (e) { toast(`刷新失败：${esc(e.message)}`, 'error'); }
}

export async function toggleAgentTrustRule(merchantNorm, mode) {
  try {
    if (mode === 'circuit_break') {
      await wb.cloud.toggleTrustRule({ merchantNorm, action: 'circuit_break' });
      toast('已暂停该商家自动入账并进入 30 天冷静期，后续恢复逐笔确认。', 'ok');
    } else {
      await wb.cloud.toggleTrustRule({ merchantNorm, action: 'set_l2', enabled: true });
      toast('已开启自动入账（≤ $200 且在额度内时设备同步后自动入账，可整批撤销）。', 'ok');
    }
    cachedInbox = await wb.cloud.getAgentInbox();
    const body = $('agent-mailbox-body');
    if (body) body.innerHTML = renderAgentModalBody(cachedInbox);
  } catch (e) { toast(`操作失败：${esc(e.message)}`, 'error'); }
}

export async function submitSampleBillEmail() {
  const from = $('agent-sample-from')?.value?.trim() || '';
  const subject = $('agent-sample-subj')?.value?.trim() || '';
  const text = $('agent-sample-body')?.value?.trim() || '';
  if (!text && !subject) { toast('请先粘贴账单正文或主题。', 'info'); return; }
  try {
    const r = await wb.cloud.ingestBillEmail({ from, subject, text });
    if (r.ignored) { toast('未在这封邮件里识别出明确的账单金额。', 'info'); return; }
    if (r.duplicate) { toast('这封账单邮件已经收过啦，已自动防重。', 'info'); return; }
    toast(`已解析「${esc(r.extracted?.merchant || '账单')}」，正在同步卡片到「此刻」…`, 'ok');
    await syncNow({ manual: false });
    cachedInbox = await wb.cloud.getAgentInbox();
    const body = $('agent-mailbox-body');
    if (body) body.innerHTML = renderAgentModalBody(cachedInbox);
  } catch (e) { toast(`解析失败：${esc(e.message)}`, 'error'); }
}
