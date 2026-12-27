// 用途：设置里「外部 AI 连接」管理——OAuth 一键连接说明、连接列表（scope/过期/状态）、
// 一键撤销（立即生效）、高级静态令牌（选权限与有效期）、最近使用审计记录。

import { wb, $, esc, toast, modal, localDateStr } from './wb-state.mjs';
import { auditOutcomeLabel, connectionSummary, deadProposalSummary } from './mcp-connection-format.mjs';
import { disableWebPush, enableWebPush, webPushEnabledLocally, webPushSupported } from './proposal-notify.mjs';
import { trustSectionHtml, refreshTrustSection } from './trust-policy-ui.mjs';
import { fileInboxSectionHtml, refreshFileInbox } from './file-inbox.mjs';
import { connectGuideHtml } from './connect-guide.mjs';
import { notifySettingsHtml, setNotifyPref, requestSystemNotifyPermission } from './system-notify.mjs';

const MCP_URL = 'https://cloud.openbizbooks.com/mcp';
const dateText = (ts) => (ts ? localDateStr(new Date(ts)) : '—');

function connectionRowHtml(c) {
  const revoke = c.status === 'active'
    ? `<button type="button" class="btn btn-secondary btn-xs" style="color:var(--expense-text);" onclick="window.OBB.app.revokeMcpConnectionUi('${esc(c.id)}')">撤销</button>`
    : '';
  const webhook = c.kind !== 'legacy' && c.status === 'active'
    ? `<button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.setConnectionWebhookUi('${esc(c.id)}','${esc(c.webhookUrl || '')}')">${c.webhookUrl ? '改回调' : '登记回调'}</button>`
    : '';
  const expiry = c.expiresAt ? ` · 到期 ${dateText(c.expiresAt)}` : ' · 不过期';
  return `
    <div class="m-cell">
      <div class="m-cell-body">
        <span class="m-cell-label" style="font-weight:700;">${esc(c.label || '外部 AI 连接')}</span>
        <span class="m-cell-sub">${esc(connectionSummary(c))}</span>
        <span class="m-cell-sub">创建 ${dateText(c.createdAt)} · 最近使用 ${dateText(c.lastUsedAt)}${expiry}</span>
        ${c.webhookUrl ? `<span class="m-cell-sub">状态回调：${esc(c.webhookUrl)}</span>` : ''}
      </div>
      ${webhook}
      ${revoke}
    </div>`;
}

function auditRowHtml(a) {
  const when = a.at ? `${localDateStr(new Date(a.at))} ${new Date(a.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : '';
  return `
    <div class="m-cell">
      <div class="m-cell-body">
        <span class="m-cell-label">${esc(a.tool || a.method || '')} · ${esc(auditOutcomeLabel(a.outcome))}</span>
        <span class="m-cell-sub">${esc(a.clientLabel || '')} · ${esc(when)}</span>
      </div>
    </div>`;
}

export async function openMcpConnections() {
  if (!wb.cloud?.signedIn) { toast('请先登录账号，再管理外部 AI 连接。', 'error'); return; }
  modal('obb-mcp-connections', `
    <div class="m-sheet-nav">
      <span></span>
      <span class="m-nav-title">外部 AI 连接</span>
      <button type="button" class="m-nav-act is-close" onclick="window.OBB.app.closeModal('obb-mcp-connections')" aria-label="关闭">✕</button>
    </div>
    <div class="m-section">
      <div class="m-section-label">一键连接（推荐）</div>
      <div class="m-group">
        <div class="m-cell"><div class="m-cell-body">
          <span class="m-cell-sub">在 Claude、ChatGPT 或 Muse 的连接器设置里添加下面的 MCP 地址，按提示用邮箱验证、选账本并批准即可，不用复制令牌。批准时可以只给「只读查账」，不给「提议记账」。</span>
          <span class="m-cell-label" style="font-family:var(--font-mono);word-break:break-all;">${MCP_URL}</span>
        </div></div>
      </div>
    </div>
    ${connectGuideHtml(esc)}
    <div class="m-section" style="margin-top:var(--space-3);">
      <div class="m-section-label">待确认提醒</div>
      <div class="m-group">
        <div class="m-cell"><div class="m-cell-body">
          <span class="m-cell-sub">外部 AI 提卡后会立即发邮件到你的登录邮箱，点开直达确认卡（5 分钟内多张合并一封）。打开 App 时也会实时提醒。</span>
        </div></div>
        <div class="m-cell">
          <div class="m-cell-body">
            <span class="m-cell-label" style="font-weight:700;">浏览器推送（Web Push）</span>
            <span class="m-cell-sub" id="mcp-push-status">${webPushSupported() ? (webPushEnabledLocally() ? '这个设备已打开推送。' : '打开后，提卡时这个设备收到通知，点开直达确认卡。') : '这个浏览器/壳不支持 Web Push（原生 App 系统推送需新版壳提审）；先用邮件 + 应用内提醒。'}</span>
          </div>
          ${webPushSupported() ? `<button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.toggleWebPushUi()">${webPushEnabledLocally() ? '关闭' : '打开'}</button>` : ''}
        </div>
        ${notifySettingsHtml(esc)}
      </div>
    </div>
    <div class="m-section" style="margin-top:var(--space-3);">
      <div class="m-section-label">已连接</div>
      <div class="m-section-foot" style="margin-bottom:var(--space-2);">给连接登记回调地址后，卡片出卡/批准/拒绝会立即 POST 到该地址（带签名），外部 AI 不用轮询。</div>
      <div class="m-group" id="mcp-connections-list"><div class="m-cell"><span class="m-cell-sub">正在读取…</span></div></div>
      <div class="m-section-foot">撤销立即生效：被撤销的 AI 马上就读不到账、也提不了卡。</div>
    </div>
    ${trustSectionHtml()}
    ${fileInboxSectionHtml()}
    <div class="m-section" style="margin-top:var(--space-3);">
      <div class="m-section-label">高级：静态令牌</div>
      <div class="m-group">
        <label class="m-cell"><span class="m-cell-label">权限</span>
          <select id="mcp-static-scope" class="m-cell-input">
            <option value="read propose">只读查账 + 提议记账</option>
            <option value="read">只读查账</option>
            <option value="propose">仅提议记账</option>
          </select></label>
        <label class="m-cell"><span class="m-cell-label">有效期</span>
          <select id="mcp-static-expiry" class="m-cell-input">
            <option value="90">90 天</option>
            <option value="30">30 天</option>
            <option value="365">365 天</option>
            <option value="">永不过期</option>
          </select></label>
      </div>
      <button type="button" class="btn btn-secondary" style="width:100%;margin-top:10px;" onclick="window.OBB.app.makeStaticMcpToken()">生成静态令牌（当前账本）</button>
      <pre id="mcp-token-box" class="manifest-viewer-box" style="display:none;margin-top:10px;white-space:pre-wrap;"></pre>
    </div>
    <div class="m-section" style="margin-top:var(--space-3);">
      <div class="m-section-label">过期/失败的提议</div>
      <div class="m-section-foot" style="margin-bottom:var(--space-2);">外部 AI 提的卡排队 7 天没被这台设备取走、或出卡 30 天你还没确认，就会过期；出卡失败的也列在这里。账都不会变，你可以重新排队或清除。</div>
      <div class="m-group" id="mcp-dead-list"><div class="m-cell"><span class="m-cell-sub">正在读取…</span></div></div>
    </div>
    <div class="m-section" style="margin-top:var(--space-3);">
      <div class="m-section-label">最近使用记录</div>
      <div class="m-group" id="mcp-audit-list"><div class="m-cell"><span class="m-cell-sub">正在读取…</span></div></div>
    </div>`);
  await Promise.all([refreshMcpConnections(), refreshDeadProposals(), refreshFileInbox()]);
}

function deadRowHtml(item) {
  const when = item.expiredAt || item.failedAt || item.createdAt;
  const err = item.errorMessage ? `<span class="m-cell-sub">${esc(item.errorMessage)}</span>` : '';
  return `
    <div class="m-cell">
      <div class="m-cell-body">
        <span class="m-cell-label" style="font-weight:700;">${esc(deadProposalSummary(item))}</span>
        <span class="m-cell-sub">提议于 ${dateText(item.createdAt)} · ${item.state === 'expired' ? '过期于' : '失败于'} ${dateText(when)}</span>
        ${err}
      </div>
      <button type="button" class="btn btn-primary btn-xs" onclick="window.OBB.app.requeueDeadProposalUi('${esc(item.id)}')">重新排队</button>
      <button type="button" class="btn btn-secondary btn-xs" style="color:var(--expense-text);" onclick="window.OBB.app.clearDeadProposalUi('${esc(item.id)}')">清除</button>
    </div>`;
}

export async function refreshDeadProposals() {
  const el = $('mcp-dead-list');
  if (!el) return;
  try {
    const items = await wb.cloud.deadProposals();
    el.innerHTML = items.length
      ? items.map(deadRowHtml).join('')
      : '<div class="m-cell"><span class="m-cell-sub">没有过期或失败的提议。</span></div>';
  } catch (e) {
    el.innerHTML = `<div class="m-cell"><span class="m-cell-sub">读取失败：${esc(e.message)}</span></div>`;
  }
}

export async function requeueDeadProposalUi(id) {
  try {
    await wb.cloud.requeueDeadProposal(id);
    toast('已重新排队，同步后会变成待确认卡。', 'ok');
    await refreshDeadProposals();
  } catch (e) { toast(`重提失败：${esc(e.message)}`, 'error'); }
}

export async function clearDeadProposalUi(id) {
  if (!window.confirm('清除这条过期/失败的提议？账本不受影响，清除后不能恢复。')) return;
  try {
    await wb.cloud.clearDeadProposal(id);
    toast('已清除。', 'ok');
    await refreshDeadProposals();
  } catch (e) { toast(`清除失败：${esc(e.message)}`, 'error'); }
}

export async function refreshMcpConnections() {
  const listEl = $('mcp-connections-list');
  const auditEl = $('mcp-audit-list');
  if (!listEl) return;
  try {
    const [connections, audit] = await Promise.all([wb.cloud.mcpConnections(), wb.cloud.mcpAudit(20)]);
    refreshTrustSection(connections).catch(() => {});
    listEl.innerHTML = connections.length
      ? connections.map(connectionRowHtml).join('')
      : '<div class="m-cell"><span class="m-cell-sub">还没有外部 AI 连接。用上面的一键连接，或生成静态令牌。</span></div>';
    if (auditEl) {
      auditEl.innerHTML = audit.length
        ? audit.map(auditRowHtml).join('')
        : '<div class="m-cell"><span class="m-cell-sub">暂无使用记录。</span></div>';
    }
  } catch (e) {
    listEl.innerHTML = `<div class="m-cell"><span class="m-cell-sub">读取失败：${esc(e.message)}</span></div>`;
    if (auditEl) auditEl.innerHTML = '';
  }
}

export async function revokeMcpConnectionUi(id) {
  if (!window.confirm('撤销这个连接？撤销后该 AI 立即不能再读账或提卡。')) return;
  try {
    await wb.cloud.revokeMcpConnection(id);
    toast('已撤销，立即生效。', 'ok');
    await refreshMcpConnections();
  } catch (e) { toast(`撤销失败：${esc(e.message)}`, 'error'); }
}

export async function makeStaticMcpToken() {
  try {
    const scopes = ($('mcp-static-scope')?.value || 'read propose').split(' ');
    const expiryRaw = $('mcp-static-expiry')?.value;
    const expiresInDays = expiryRaw === '' ? null : Number(expiryRaw || 90);
    const r = await wb.cloud.mcpToken('外部 AI 连接', { scopes, expiresInDays });
    const box = $('mcp-token-box');
    if (box) {
      box.style.display = 'block';
      box.textContent = `MCP 地址：${r.mcpUrl}\n请求头：${r.header}\n\n只显示这一次，请马上复制到 Claude / Cursor 的 MCP 设置里。\n${r.note}`;
    }
    await refreshMcpConnections();
  } catch (e) { toast(`生成失败：${esc(e.message)}`, 'error'); }
}

export async function toggleWebPushUi() {
  try {
    const r = webPushEnabledLocally() ? await disableWebPush() : await enableWebPush();
    toast(r.text, r.ok ? 'ok' : 'info');
    const el = $('mcp-push-status');
    if (el) el.textContent = r.text;
  } catch (e) { toast(`推送设置失败：${esc(e.message)}`, 'error'); }
}

export async function setConnectionWebhookUi(connectionId, currentUrl = '') {
  const url = window.prompt('状态回调地址（https，留空清除）。批准/拒绝后立即 POST 到这里，带 X-OBB-Signature 签名。', currentUrl);
  if (url === null) return;
  try {
    const r = await wb.cloud.setConnectionWebhook(connectionId, url.trim());
    if (r.secret) {
      window.prompt('回调已登记。签名密钥只显示这一次，请复制保存（验签：HMAC-SHA256(secret, 原始请求体)）：', r.secret);
    } else {
      toast(url.trim() ? '回调地址已更新。' : '回调已清除。', 'ok');
    }
    await refreshMcpConnections();
  } catch (e) { toast(`登记失败：${esc(e.message)}`, 'error'); }
}

export function setNotifyPrefUi(category, enabled) {
  setNotifyPref(category, enabled);
  toast(enabled ? '这类提醒已打开。' : '这类提醒已关闭。', 'ok');
}

export async function requestNotifyPermissionUi() {
  const r = await requestSystemNotifyPermission();
  toast(r === 'granted' ? '系统通知已开启。' : '系统通知没开启，邮件 + 应用内提醒照常。', r === 'granted' ? 'ok' : 'info');
  openMcpConnections();
}

export async function copyMcpUrlUi() {
  try { await navigator.clipboard.writeText(MCP_URL); toast('MCP 地址已复制。', 'ok'); }
  catch { toast(`复制失败，请手动复制：${MCP_URL}`, 'error'); }
}
