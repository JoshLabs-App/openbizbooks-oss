// 用途：老板拍板与记忆归档中心（归档提醒、找回误驳回卡片、商户分类记忆管理、后台自愈升级回执）与双平面对话控制执行器。

import { pushActiveWheel } from './ai-wheels.mjs';
import { appendChatExchange, clearComposerDraft } from './chat-history.mjs';
import {
  reportUnresolvedIssue, loadHealedUpgrades, clearHealedUpgrade, undoLastAdaptation,
} from './self-evolve-ui.mjs';
import {
  wb, OWNER, icons, $, esc, uid, today, fmt, acctName, toast, explain, rpc, tool, persist, switchTab, applyTheme, autoGrow,
} from './wb-state.mjs';

let archiveExpanded = false;

function refreshSettingsPoliciesBox() {
  const box = $('probe-policies-box');
  if (!box) return;
  box.innerHTML = `<summary>已归档提醒与拍板记忆</summary>${probePoliciesBodyHtml()}`;
}

export function loadDecisionArchive() {
  let probes = [];
  let rejected = [];
  let rules = [];
  try {
    const info = rpc('audit.getProbePolicies', { bookId: wb.book }) || { items: [] };
    probes = Array.isArray(info.items) ? info.items : [];
  } catch { /* ignore */ }
  try {
    const pr = rpc('proposal.list', { bookId: wb.book, status: 'rejected' }) || { proposals: [] };
    rejected = (Array.isArray(pr.proposals) ? pr.proposals : []).slice(0, 8);
  } catch { /* ignore */ }
  try {
    const mr = rpc('merchant.listRules', { bookId: wb.book }) || { rules: [] };
    rules = (Array.isArray(mr.rules) ? mr.rules : []).filter((r) => r.verified).slice(0, 20);
  } catch { /* ignore */ }
  const healed = loadHealedUpgrades();
  return {
    probes,
    rejected,
    rules,
    healed,
    totalCount: probes.length + rejected.length + rules.length + healed.length,
  };
}

function buildFollowUpButtons(res) {
  const pid = res?.probeId || '';
  const op = res?.operation || '';
  const btns = [];
  if (pid === 'missing_receipt_audit') {
    if (op === 'mute') {
      btns.push({
        label: '改成：仅归档现有旧账（新账仍提醒）',
        cls: 'btn-secondary',
        onclick: `window.OBB.app.dismissProbe('missing_receipt_audit','ignore_existing')`,
      });
      btns.push({
        label: '改成：满 $500 才提醒',
        cls: 'btn-secondary',
        onclick: `window.OBB.app.setProbeThreshold('missing_receipt_audit','500')`,
      });
    } else if (op === 'ignore_existing') {
      btns.push({
        label: '改成：彻底不再提醒',
        cls: 'btn-secondary',
        onclick: `window.OBB.app.dismissProbe('missing_receipt_audit','mute')`,
      });
      btns.push({
        label: '改成：满 $500 才提醒',
        cls: 'btn-secondary',
        onclick: `window.OBB.app.setProbeThreshold('missing_receipt_audit','500')`,
      });
    } else if (op === 'set_threshold') {
      btns.push({
        label: '归档现有旧账',
        cls: 'btn-secondary',
        onclick: `window.OBB.app.dismissProbe('missing_receipt_audit','ignore_existing')`,
      });
      btns.push({
        label: '移入归档（不再提醒）',
        cls: 'btn-secondary',
        onclick: `window.OBB.app.dismissProbe('missing_receipt_audit','mute')`,
      });
    }
  } else if (pid && pid !== 'all' && op === 'mute') {
    btns.push({
      label: '改成：仅暂停 30 天',
      cls: 'btn-secondary',
      onclick: `window.OBB.app.snoozeProbe(${esc(JSON.stringify(pid))},30)`,
    });
  }
  if (op === 'mute' || op === 'ignore_existing' || op === 'snooze') {
    btns.push({
      label: '打开归档区查看',
      cls: 'btn-secondary',
      onclick: `window.OBB.app.openArchivedProbes()`,
    });
  }
  if (res?.canUndo && op !== 'undo') {
    btns.push({
      label: '撤销恢复',
      cls: 'btn-ghost',
      onclick: `window.OBB.app.undoProbePolicy()`,
    });
  }
  return btns;
}

export function dismissProbe(probeId, operation = 'mute', extraArgs = {}) {
  try {
    const res = tool('manage_probe_alert', {
      probe_id: probeId || 'auto',
      operation,
      as_of: today(),
      ...extraArgs,
    });
    persist();
    wb.onRenderAll?.();
    refreshSettingsPoliciesBox();
    if (res.operation === 'mute' && res.probeId && (wb.manifest?.alerts || []).some((a) => a.probeId === res.probeId)) {
      reportUnresolvedIssue('action_ineffective', `mute:${res.probeId}`);
    }
    const undoBtn = res.canUndo
      ? ` <button class="btn btn-secondary btn-xs" style="margin-left:var(--space-2);" onclick="window.OBB.app.undoProbePolicy()">撤销</button>`
      : '';
    toast(`${esc(res.summaryZh || '已归档该提醒。')}${undoBtn}`, 'ok');
    return res;
  } catch (e) {
    toast(explain(e), 'error');
    return null;
  }
}

export function setProbeThreshold(probeId, thresholdAmount) {
  return dismissProbe(probeId, 'set_threshold', { threshold_amount: String(thresholdAmount) });
}

export function snoozeProbe(probeId, days = 30) {
  return dismissProbe(probeId, 'snooze', { snooze_days: Number(days) || 30 });
}

export function restoreProbePolicy(probeId, itemKind = 'probe_policy') {
  try {
    if (itemKind === 'dismissed_audit') {
      rpc('audit.restore', { bookId: wb.book, auditKey: probeId, deviceId: 'web', now: new Date().toISOString() });
      persist();
      wb.onRenderAll?.();
      refreshSettingsPoliciesBox();
      toast('已从归档区恢复该条提醒。', 'ok');
      return true;
    }
    return dismissProbe(probeId, probeId === 'all' ? 'restore_all' : 'restore');
  } catch (e) {
    toast(explain(e), 'error');
    return null;
  }
}

export function undoProbePolicy() {
  try {
    const res = tool('manage_probe_alert', { operation: 'undo', as_of: today() });
    persist();
    wb.onRenderAll?.();
    refreshSettingsPoliciesBox();
    toast(esc(res.summaryZh || '已恢复提醒设置。'), 'info');
    return res;
  } catch (e) {
    toast(explain(e), 'error');
    return null;
  }
}

export function reopenRejectedProposal(proposalId = 'last') {
  try {
    const res = rpc('proposal.reopen', {
      bookId: wb.book,
      proposalId: proposalId || 'last',
      callerOrigin: OWNER,
      now: new Date().toISOString(),
    });
    persist();
    switchTab('colleague');
    wb.onRenderAll?.();
    refreshSettingsPoliciesBox();
    $('wb-proposals-list')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    toast('已帮你把驳回的卡片拿回「待确认」列表 ✓', 'ok');
    return res?.proposal || null;
  } catch (e) {
    toast(explain(e), 'error');
    return null;
  }
}

export function forgetMerchantRule(merchantPattern) {
  try {
    rpc('merchant.deleteRule', {
      bookId: wb.book,
      merchantPattern,
      deviceId: 'web',
      now: new Date().toISOString(),
    });
    persist();
    wb.onRenderAll?.();
    refreshSettingsPoliciesBox();
    toast(`已忘掉「${esc(merchantPattern)}」的自动分类习惯，下次记账重新让你确认。`, 'info');
  } catch (e) {
    toast(explain(e), 'error');
  }
}

export function dismissHealedUpgrade(issueHash) {
  clearHealedUpgrade(issueHash);
  wb.onRenderAll?.();
  refreshSettingsPoliciesBox();
}

export function toggleArchivedProbes(openState) {
  archiveExpanded = typeof openState === 'boolean' ? openState : !archiveExpanded;
}

export function openArchivedProbes() {
  switchTab('colleague');
  const archive = loadDecisionArchive();
  if (!archive.totalCount) {
    toast('归档与拍板记忆目前为空（暂无被屏蔽提醒、驳回卡片或分类记忆）。', 'info');
    return;
  }
  archiveExpanded = true;
  wb.onRenderAll?.();
  const el = $('wb-archived-probes');
  if (el) {
    el.open = true;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
}

export function executeChatProbeCommand(args = {}, rawText = '') {
  if (args.operation === 'list_archived') {
    const input = $('wb-command-input');
    if (input) { input.value = ''; autoGrow(input); }
    clearComposerDraft(wb.book);
    const archive = loadDecisionArchive();
    appendChatExchange({
      bookId: wb.book,
      userText: rawText,
      aiText: archive.totalCount ? `已为你展开「归档与拍板记忆」（共 ${archive.totalCount} 项）。` : '归档与拍板记忆目前为空。',
      kind: 'system_reply',
    });
    openArchivedProbes();
    wb.onRenderAll?.();
    return null;
  }
  try {
    const res = tool('manage_probe_alert', {
      as_of: today(),
      source_ref: rawText,
      ...args,
    });
    persist();
    const input = $('wb-command-input');
    if (input) { input.value = ''; autoGrow(input); }
    clearComposerDraft(wb.book);
    const summaryText = res.summaryZh || '已按你的要求移入归档区（不再提醒）。';
    appendChatExchange({
      bookId: wb.book,
      userText: rawText,
      aiText: `${summaryText} ✓`,
      kind: 'system_reply',
      turnMeta: { mode: 'manage_probe_alert', summary: summaryText },
    });
    wb.onRenderAll?.();
    refreshSettingsPoliciesBox();
    pushActiveWheel({
      id: uid(),
      wheelKind: 'action_receipt',
      slug: `probe_policy_${res.probeId || 'update'}`,
      title: res.probeLabelZh || '已归档提醒',
      explanation: summaryText,
      actionButtons: buildFollowUpButtons(res),
      rawQuery: rawText,
      sourceBadge: '已归档 ✓',
    });
    return res;
  } catch (e) {
    toast(explain(e), 'error');
    return null;
  }
}

export function executeWorkspacePreferenceCommand(args = {}, rawText = '') {
  const input = $('wb-command-input');
  const clearInput = () => {
    if (input) { input.value = ''; autoGrow(input); }
    clearComposerDraft(wb.book);
  };
  const setting = String(args.setting || '').toLowerCase();

  if (setting === 'ui_theme') {
    const next = String(args.value || '').toLowerCase() === 'dark' ? 'dark' : 'light';
    clearInput();
    applyTheme(next);
    const label = next === 'dark' ? '深色夜间模式' : '浅色清爽模式';
    appendChatExchange({
      bookId: wb.book,
      userText: rawText,
      aiText: `已切换为${label} ✓ 随时可对我说「切回${next === 'dark' ? '浅色' : '深色'}模式」。`,
      kind: 'system_reply',
      turnMeta: { mode: 'manage_workspace_preference', summary: label },
    });
    wb.onRenderAll?.();
    pushActiveWheel({
      id: uid(),
      wheelKind: 'action_receipt',
      slug: 'workspace_pref_theme',
      title: `已切换为${label}`,
      explanation: `界面已立即切换为${label}，随时可对我说「切回${next === 'dark' ? '浅色' : '深色'}模式」。`,
      actionButtons: [],
      rawQuery: rawText,
      sourceBadge: '已生效 ✓',
    });
    return { setting: 'ui_theme', appliedValue: next };
  }
  if (setting === 'open_settings') {
    clearInput();
    appendChatExchange({ bookId: wb.book, userText: rawText, aiText: '已为你打开账本设置面板 ✓', kind: 'system_reply' });
    wb.onRenderAll?.();
    window.OBB?.app?.openSettings?.();
    return { setting: 'open_settings', appliedValue: true };
  }
  if (setting === 'export_sqlite') {
    clearInput();
    appendChatExchange({ bookId: wb.book, userText: rawText, aiText: '正在为你导出账本 SQLite 备份 ✓', kind: 'system_reply' });
    wb.onRenderAll?.();
    window.OBB?.app?.exportLedger?.();
    return { setting: 'export_sqlite', appliedValue: true };
  }

  try {
    const res = tool('manage_workspace_preference', {
      source_ref: rawText,
      ...args,
    });
    persist();
    clearInput();
    const summaryText = res.summaryZh || '已按你的指令更新账本设置并多端同步。';
    appendChatExchange({
      bookId: wb.book,
      userText: rawText,
      aiText: `${summaryText} ✓`,
      kind: 'system_reply',
      turnMeta: { mode: 'manage_workspace_preference', summary: summaryText },
    });
    wb.onRenderAll?.();
    refreshSettingsPoliciesBox();
    const btns = [];
    if (res.canUndo) {
      btns.push({ label: '撤销修改', cls: 'btn-ghost', onclick: 'window.OBB.app.undoLastAdaptation()' });
    }
    if (res.setting === 'reopen_rejected_proposal') {
      btns.push({ label: '去确认卡片', cls: 'btn-primary', onclick: "window.OBB.app.handleProbeAction('list_pending_proposals')" });
    }
    pushActiveWheel({
      id: uid(),
      wheelKind: 'action_receipt',
      slug: `workspace_pref_${res.setting || 'update'}`,
      title: '工作台偏好已更新',
      explanation: summaryText,
      actionButtons: btns,
      rawQuery: rawText,
      sourceBadge: '已同步 ✓',
    });
    return res;
  } catch (e) {
    toast(explain(e), 'error');
    return null;
  }
}

function renderProbeRowHtml(it) {
  const kind = it.itemKind || 'probe_policy';
  const key = kind === 'dismissed_audit' ? it.auditKey : it.probeId;
  const dateText = it.updatedAt ? String(it.updatedAt).slice(0, 10) : '';
  return `
    <div class="probe-card severity-info" style="opacity:0.94;">
      <div style="flex:1;min-width:0;">
        <div style="display:flex;align-items:center;gap:var(--space-2);flex-wrap:wrap;margin-bottom:var(--space-1);">
          <span style="font-weight:700;font-size:var(--fs-sm);color:var(--text-primary);">${esc(it.archivedTitle || it.labelZh)}</span>
          <span class="pill pill-subtle" style="font-size:var(--fs-2xs);">${esc(it.statusZh)}</span>
          ${dateText ? `<span style="font-size:var(--fs-2xs);color:var(--text-tertiary);">${esc(dateText)}</span>` : ''}
        </div>
        ${it.archivedSummary ? `<div style="font-size:var(--fs-xs);color:var(--text-secondary);line-height:1.45;">${esc(it.archivedSummary)}</div>` : ''}
      </div>
      <div class="probe-actions">
        <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.restoreProbePolicy(${esc(JSON.stringify(key))},${esc(JSON.stringify(kind))})">恢复提醒</button>
      </div>
    </div>`;
}

function renderRejectedProposalRowHtml(p) {
  const party = p.payload?.title || p.payload?.merchant || p.payload?.customerName || p.payload?.memo || p.sourceRef || p.toolName;
  const dir = p.colorRole === 'income_green' ? '收入' : p.colorRole === 'expense_red' ? '支出' : '待办';
  const title = p.totalCents ? `${dir} ${fmt(p.totalCents)} · ${party}` : String(party);
  const dateText = (p.resolvedAt || p.updatedAt || '').slice(0, 16).replace('T', ' ');
  return `
    <div class="probe-card severity-info" style="opacity:0.94;">
      <div style="flex:1;min-width:0;">
        <div style="display:flex;align-items:center;gap:var(--space-2);flex-wrap:wrap;margin-bottom:var(--space-1);">
          <span style="font-weight:700;font-size:var(--fs-sm);color:var(--text-primary);">${esc(title)}</span>
          <span class="pill pill-expense" style="font-size:var(--fs-2xs);">已驳回</span>
          ${dateText ? `<span style="font-size:var(--fs-2xs);color:var(--text-tertiary);">${esc(dateText)}</span>` : ''}
        </div>
        <div style="font-size:var(--fs-xs);color:var(--text-secondary);line-height:1.45;">手滑点错可一键拿回「待确认」列表，未经你确认前不会改写账本。</div>
      </div>
      <div class="probe-actions">
        <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.reopenRejectedProposal(${esc(JSON.stringify(p.id))})">拿回待确认</button>
      </div>
    </div>`;
}

function renderMerchantRuleRowHtml(r) {
  const code = String(r.expenseAccountId || '').split(':').pop();
  const catLabel = acctName(code);
  return `
    <div class="probe-card severity-info" style="opacity:0.94;">
      <div style="flex:1;min-width:0;">
        <div style="display:flex;align-items:center;gap:var(--space-2);flex-wrap:wrap;margin-bottom:2px;">
          <span style="font-weight:700;font-size:var(--fs-sm);color:var(--text-primary);">商户「${esc(r.merchantPattern)}」→ ${esc(catLabel)}</span>
          <span class="pill pill-tax" style="font-size:var(--fs-2xs);">已记住习惯</span>
        </div>
      </div>
      <div class="probe-actions">
        <button type="button" class="btn btn-ghost btn-xs" onclick="window.OBB.app.forgetMerchantRule(${esc(JSON.stringify(r.merchantPattern))})">忘掉习惯</button>
      </div>
    </div>`;
}

function renderHealedUpgradeRowHtml(h) {
  return `
    <div class="probe-card severity-info">
      <div style="flex:1;min-width:0;">
        <div style="display:flex;align-items:center;gap:var(--space-2);flex-wrap:wrap;margin-bottom:var(--space-1);">
          <span style="font-weight:700;font-size:var(--fs-sm);color:var(--text-primary);">后台自愈已升级 ✓</span>
          <span class="pill pill-income" style="font-size:var(--fs-2xs);">已学会新能力</span>
        </div>
        <div style="font-size:var(--fs-xs);color:var(--text-secondary);line-height:1.45;">针对你之前反馈的「${esc(h.redactedRequest)}」：${esc(h.resolutionNote)}</div>
      </div>
      <div class="probe-actions">
        <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.dismissHealedUpgrade(${esc(JSON.stringify(h.issueHash))})">知道了</button>
      </div>
    </div>`;
}

function renderArchiveSectionsHtml(archive) {
  const sections = [];
  if (archive.healed.length) sections.push(archive.healed.map(renderHealedUpgradeRowHtml).join(''));
  if (archive.probes.length) sections.push(archive.probes.map(renderProbeRowHtml).join(''));
  if (archive.rejected.length) sections.push(archive.rejected.map(renderRejectedProposalRowHtml).join(''));
  if (archive.rules.length) sections.push(archive.rules.map(renderMerchantRuleRowHtml).join(''));
  return sections.join('');
}

export function renderArchivedProbesFoldHtml() {
  const archive = loadDecisionArchive();
  if (!archive.totalCount) return '';
  const healedPill = archive.healed.length
    ? `<span class="pill pill-income" style="font-size:var(--fs-2xs);margin-left:var(--space-1);">后台自愈升级 ${archive.healed.length}</span>`
    : '';
  return `
    <details class="old-audits-fold" id="wb-archived-probes"${archiveExpanded ? ' open' : ''} ontoggle="window.OBB.app.toggleArchivedProbes(this.open)">
      <summary><span style="display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;">${icons.render('archive', 14)} 已归档与拍板记忆（${archive.totalCount} 项）${healedPill}</span></summary>
      <div style="display:flex;flex-direction:column;gap:var(--space-2);margin-top:var(--space-2);">
        ${renderArchiveSectionsHtml(archive)}
      </div>
    </details>`;
}

export function probePoliciesBodyHtml() {
  const archive = loadDecisionArchive();
  if (!archive.totalCount) {
    return `<div class="settings-note">归档与拍板记忆目前为空。你在首页点「不再提醒」的卡片、手滑驳回的记账卡、教过 AI 的商户分类习惯，都会安静收纳到这里，随时可找回恢复。</div>`;
  }
  return `
    <div style="display:flex;flex-direction:column;gap:var(--space-2);margin-bottom:10px;">
      ${renderArchiveSectionsHtml(archive)}
    </div>
    ${archive.probes.some((x) => x.itemKind === 'probe_policy') && archive.probes.length > 1 ? `<button type="button" class="btn btn-ghost btn-xs" onclick="window.OBB.app.restoreProbePolicy('all')">全部恢复提醒</button>` : ''}`;
}

export { undoLastAdaptation };
