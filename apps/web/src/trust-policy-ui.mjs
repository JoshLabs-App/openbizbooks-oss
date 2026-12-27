// 用途：P1 信任策略设置界面——按连接/收票邮箱设自动入账额度（单笔+每日、可按商家/科目收窄）、
// 看每个来源的信任分与建议、看自动入账批次并整批撤销。策略存云端（跨设备一致），
// 改动要明确确认并写审计；工资/税务/删除/对外发送/设置/跨账本永远人工，界面上明说。

import { wb, $, esc, fmt, toast, rpc, persist, localDateStr } from './wb-state.mjs';
import { TRUST_SUGGESTION_LABEL, normalizeMerchantKey, runBatchUndo } from './trust-policy.mjs';

let state = null; // { version, policy, usageByRule, stats, batches, sources: [{sourceKey,label}] }

const dollars = (cents) => (Number(cents || 0) / 100).toFixed(2);
const toCents = (v) => Math.max(0, Math.round(Number(String(v || '').replace(/[^0-9.]/g, '')) * 100) || 0);

function statsFor(sourceKey) {
  return state?.stats?.bySource?.find((s) => s.sourceKey === sourceKey) || null;
}

function ruleRowHtml(rule) {
  const used = state.usageByRule?.[rule.id] || 0;
  const scope = [
    rule.category === 'income' ? '新收入' : rule.category === 'any' ? '支出和新收入' : '支出',
    rule.merchantLabel || rule.merchantNorm ? `商家「${rule.merchantLabel || rule.merchantNorm}」` : '',
    rule.accountCode ? `科目 ${rule.accountCode}` : '',
  ].filter(Boolean).join(' · ');
  return `
    <div class="m-cell">
      <div>
        <span class="m-cell-label">${esc(scope)}</span>
        <span class="pill ${rule.enabled ? 'pill-income' : 'pill-subtle'}">${rule.enabled ? '自动入账已开' : '已暂停'}</span>
      </div>
      <span class="m-cell-sub">单笔不超过 ${fmt(rule.perTxCents)} · 每天不超过 ${fmt(rule.dailyCents)} · 今天已自动入账 ${fmt(used)}</span>
      <div>
        <label class="m-cell-sub">单笔上限 $<input id="trust-pertx-${esc(rule.id)}" class="m-cell-input" inputmode="decimal" value="${dollars(rule.perTxCents)}"></label>
        <label class="m-cell-sub">每日上限 $<input id="trust-daily-${esc(rule.id)}" class="m-cell-input" inputmode="decimal" value="${dollars(rule.dailyCents)}"></label>
        <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.saveTrustRuleLimits('${esc(rule.id)}')">保存额度</button>
        <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.toggleTrustRuleEnabled('${esc(rule.id)}')">${rule.enabled ? '暂停' : '重新开启'}</button>
        <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.deleteTrustRule('${esc(rule.id)}')">删除规则</button>
      </div>
    </div>`;
}

function sourceBlockHtml(source) {
  const rules = (state.policy.rules || []).filter((r) => r.sourceKey === source.sourceKey);
  const st = statsFor(source.sourceKey);
  const statsText = st
    ? `信任分 ${st.score ?? '—'}（批准 ${st.approved} · 改后批准 ${st.modified} · 驳回 ${st.rejected} · 自动入账 ${st.auto} · 撤销 ${st.undone}）· ${TRUST_SUGGESTION_LABEL[st.suggestion] || ''}`
    : '还没有确认记录，先逐笔确认';
  const sid = source.sourceKey.replace(/[^a-zA-Z0-9_-]/g, '_');
  return `
    <div class="m-cell">
      <span class="m-cell-label">${esc(source.label)}</span>
      <span class="m-cell-sub">${esc(statsText)}</span>
      ${rules.length ? '' : '<span class="m-cell-sub">自动入账额度为零：这个来源提的卡全部等你确认。</span>'}
    </div>
    ${rules.map(ruleRowHtml).join('')}
    <div class="m-cell">
      <span class="m-cell-sub">给「${esc(source.label)}」加一条自动入账规则（只对普通小额支出/新收入生效）：</span>
      <div>
        <select id="trust-new-cat-${sid}" class="m-cell-input">
          <option value="expense">支出</option>
          <option value="income">新收入</option>
          <option value="any">支出和新收入</option>
        </select>
        <input id="trust-new-merchant-${sid}" class="m-cell-input" placeholder="只限商家（可空）">
        <input id="trust-new-account-${sid}" class="m-cell-input" placeholder="只限科目（可空）">
        <label class="m-cell-sub">单笔 $<input id="trust-new-pertx-${sid}" class="m-cell-input" inputmode="decimal" value="50.00"></label>
        <label class="m-cell-sub">每日 $<input id="trust-new-daily-${sid}" class="m-cell-input" inputmode="decimal" value="200.00"></label>
        <button type="button" class="btn btn-primary btn-xs" onclick="window.OBB.app.addTrustRule('${esc(source.sourceKey)}')">添加规则</button>
      </div>
    </div>`;
}

function batchHtml(batch) {
  const when = batch.createdAt ? `${localDateStr(new Date(batch.createdAt))} ${new Date(batch.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : '';
  const allUndone = batch.undoneCount >= batch.items.length;
  const rows = batch.items.map((item) => `
    <div class="m-cell">
      <div class="m-cell-body">
        <span class="m-cell-label">${esc(item.merchantLabel || item.toolName)} · ${esc(fmt(item.amountCents))}</span>
        <span class="m-cell-sub">科目 ${esc(item.accountCode || '—')} · 规则版本 ${esc(String(item.policyVersion))} · ${item.state === 'undone' ? '已撤销' : item.state === 'undo_failed' ? `撤销失败：${esc(item.undoError)}` : '已入账'}</span>
      </div>
    </div>`).join('');
  return `
    <div class="m-cell">
      <div>
        <span class="m-cell-label">自动入账 ${batch.items.length} 笔 · 共 ${esc(fmt(batch.totalCents))}</span>
        <span class="m-cell-sub">${esc(when)}</span>
      </div>
      ${rows}
      ${allUndone
        ? '<span class="pill pill-subtle">整批已撤销</span>'
        : `<button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.undoTrustBatch('${esc(batch.batchId)}')">撤销整批</button>`}
    </div>`;
}

export function trustSectionHtml() {
  return `
    <div class="m-section">
      <div class="m-section-label">自动入账规则（信任额度）</div>
      <div class="m-section-foot">默认全部逐笔确认。你可以给某个连接或收票邮箱开小额自动入账：只对普通支出/新收入生效，超单笔或每日上限、疑似重复、金额反常、敏感科目都会回到待确认卡。发工资、报税、删除、对外发送、改设置、跨账本永远由你确认，规则也放宽不了。单笔硬上限 $1,000、每日硬上限 $5,000。</div>
      <div class="m-group">
        <label class="m-cell">
          <div class="m-cell-body">
            <span class="m-cell-label" style="font-weight:700;">允许 AI 直接入账</span>
            <span class="m-cell-sub">默认关。打开后，AI 提议直接写入账本，不再逐张等你点确认；每笔都有审计记录、可整批撤销，并会系统通知你。发工资、报税、删除、对外发送、改设置（包括改这个开关）永远要你亲自确认。</span>
          </div>
          <input type="checkbox" id="trust-direct-post" onchange="window.OBB.app.toggleDirectPostUi(this.checked)">
        </label>
      </div>
      <div class="m-group" id="trust-policy-list"><div class="m-cell"><span class="m-cell-sub">正在读取…</span></div></div>
    </div>
    <div class="m-section">
      <div class="m-section-label">自动入账记录</div>
      <div class="m-section-foot">每笔自动入账都可追溯到规则版本与来源。撤销整批会逐笔作废并暂停所用规则；已锁定或期间已关账的会逐笔说明，不会静默改历史。</div>
      <div class="m-group" id="trust-audit-list"><div class="m-cell"><span class="m-cell-sub">正在读取…</span></div></div>
    </div>`;
}

export async function refreshTrustSection(connections = []) {
  const listEl = $('trust-policy-list');
  const auditEl = $('trust-audit-list');
  if (!listEl) return;
  try {
    const [policyData, stats, audit] = await Promise.all([
      wb.cloud.trustPolicy(), wb.cloud.trustStats(), wb.cloud.trustAudit(100),
    ]);
    const sources = [
      ...connections.filter((c) => c.status === 'active').map((c) => ({ sourceKey: c.id, label: c.label || '外部 AI 连接' })),
      { sourceKey: 'email-agent', label: '专属收票邮箱' },
    ];
    // 已有规则但连接已撤销的来源也显示，避免规则看不见删不掉。
    for (const rule of policyData.policy?.rules || []) {
      if (!sources.some((s) => s.sourceKey === rule.sourceKey)) {
        sources.push({ sourceKey: rule.sourceKey, label: rule.sourceLabel || rule.sourceKey });
      }
    }
    state = {
      version: policyData.version, policy: policyData.policy || { rules: [], directPost: false },
      usageByRule: policyData.usageByRule || {}, stats, batches: audit.batches || [], sources,
    };
    const directBox = $('trust-direct-post');
    if (directBox) directBox.checked = state.policy.directPost === true;
    listEl.innerHTML = sources.map(sourceBlockHtml).join('')
      + `<div class="m-cell"><span class="m-cell-sub">规则版本 ${state.version} · 改动会同步到你的所有设备并留下记录。</span></div>`;
    if (auditEl) {
      auditEl.innerHTML = state.batches.length
        ? state.batches.map(batchHtml).join('')
        : '<div class="m-cell"><span class="m-cell-sub">还没有自动入账记录。</span></div>';
    }
  } catch (e) {
    listEl.innerHTML = `<div class="m-cell"><span class="m-cell-sub">读取失败：${esc(e.message)}</span></div>`;
    if (auditEl) auditEl.innerHTML = '';
  }
}

async function savePolicy(nextRules, confirmText, directPost = state?.policy?.directPost === true) {
  if (!state) return;
  if (!window.confirm(confirmText)) return;
  try {
    const data = await wb.cloud.saveTrustPolicy({ rules: nextRules, directPost }, state.version);
    state.version = data.version;
    state.policy = data.policy;
    toast('自动入账规则已保存，所有设备同步生效。', 'ok');
    const connections = await wb.cloud.mcpConnections().catch(() => []);
    await refreshTrustSection(connections);
  } catch (e) {
    toast(e.code === 'POLICY_VERSION_CONFLICT' ? '规则刚在另一台设备上改过，已刷新，请再改一次。' : `保存失败：${esc(e.message)}`, 'error');
    const connections = await wb.cloud.mcpConnections().catch(() => []);
    await refreshTrustSection(connections);
  }
}

export async function addTrustRule(sourceKey) {
  if (!state) return;
  const sid = sourceKey.replace(/[^a-zA-Z0-9_-]/g, '_');
  const source = state.sources.find((s) => s.sourceKey === sourceKey);
  const merchant = ($(`trust-new-merchant-${sid}`)?.value || '').trim();
  const rule = {
    id: `rule_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    sourceKey, sourceLabel: source?.label || '',
    category: $(`trust-new-cat-${sid}`)?.value || 'expense',
    merchantNorm: normalizeMerchantKey(merchant), merchantLabel: merchant,
    accountCode: ($(`trust-new-account-${sid}`)?.value || '').trim(),
    enabled: true,
    perTxCents: toCents($(`trust-new-pertx-${sid}`)?.value),
    dailyCents: toCents($(`trust-new-daily-${sid}`)?.value),
  };
  if (rule.perTxCents <= 0 || rule.dailyCents <= 0) { toast('单笔和每日上限都要大于零。', 'error'); return; }
  await savePolicy([...state.policy.rules, rule],
    `确认开启自动入账？\n来源：${source?.label || sourceKey}\n单笔不超过 ${fmt(rule.perTxCents)}，每天不超过 ${fmt(rule.dailyCents)}${merchant ? `\n只限商家「${merchant}」` : ''}${rule.accountCode ? `\n只限科目 ${rule.accountCode}` : ''}\n工资/税务/删除/对外发送/改设置/跨账本永远由你确认。`);
}

export async function saveTrustRuleLimits(ruleId) {
  if (!state) return;
  const next = state.policy.rules.map((r) => (r.id === ruleId
    ? { ...r, perTxCents: toCents($(`trust-pertx-${ruleId}`)?.value), dailyCents: toCents($(`trust-daily-${ruleId}`)?.value) }
    : r));
  const rule = next.find((r) => r.id === ruleId);
  await savePolicy(next, `确认改额度？单笔不超过 ${fmt(rule.perTxCents)}，每天不超过 ${fmt(rule.dailyCents)}。`);
}

export async function toggleTrustRuleEnabled(ruleId) {
  if (!state) return;
  const rule = state.policy.rules.find((r) => r.id === ruleId);
  const next = state.policy.rules.map((r) => (r.id === ruleId ? { ...r, enabled: !r.enabled } : r));
  await savePolicy(next, rule?.enabled ? '暂停这条自动入账规则？之后这个来源的卡全部等你确认。' : '重新开启这条自动入账规则？');
}

export async function deleteTrustRule(ruleId) {
  if (!state) return;
  await savePolicy(state.policy.rules.filter((r) => r.id !== ruleId), '删除这条自动入账规则？');
}

/** 整批撤销：逐笔内核 void（已锁定/关账逐笔拒绝说明），结果回报云端审计并熔断规则。 */
export async function undoTrustBatch(batchId) {
  const batch = state?.batches?.find((b) => b.batchId === batchId);
  if (!batch) return;
  if (!window.confirm(`撤销这批自动入账（${batch.items.length} 笔，共 ${fmt(batch.totalCents)}）？\n会逐笔作废并暂停所用规则；已锁定或期间已关账的会逐笔说明。`)) return;
  const result = runBatchUndo(batch.items, (item) => {
    if (!item.entityId) throw Object.assign(new Error('这笔没有可作废的分录编号'), { code: 'NO_ENTITY' });
    return rpc('ledger.voidJournal', { bookId: item.bookId, txId: item.entityId, standaloneOnly: true });
  });
  persist();
  wb.onRenderAll();
  const results = [
    ...result.ok.map(({ item }) => ({ auditId: item.id, ok: true })),
    ...result.failed.map(({ item, error }) => ({ auditId: item.id, ok: false, error })),
    ...result.skipped.map(({ item }) => ({ auditId: item.id, ok: true, alreadyUndone: true })),
  ];
  try {
    await wb.cloud.reportTrustUndo(batchId, results);
  } catch { /* 账已作废，审计回报失败下次刷新如实显示状态差异 */ }
  if (result.failed.length) {
    const lines = result.failed.map((f) => `「${f.item.merchantLabel || f.item.toolName} ${fmt(f.item.amountCents)}」${f.error}`).join('；');
    toast(`已撤销 ${result.ok.length} 笔，${result.failed.length} 笔没撤销成：${lines}`, 'error');
  } else {
    toast(`整批已撤销（${result.ok.length} 笔），所用规则已暂停。`, 'ok');
  }
  const connections = await wb.cloud.mcpConnections().catch(() => []);
  await refreshTrustSection(connections);
}

/** 「允许 AI 直接入账」开关：打开要二次确认并写清风险；关闭立即生效。 */
export async function toggleDirectPostUi(enabled) {
  if (!state) return;
  if (enabled) {
    const ok1 = window.confirm('打开「允许 AI 直接入账」？\n\n打开后，AI 提议会直接写入账本，不再逐张等你点确认。AI 记错时账会先错着，你事后在「自动入账记录」里整批撤销。\n\n永远仍要你亲自确认：发工资、报税、删除、对外发送、改设置（包括改这个开关）。');
    const ok2 = ok1 && window.confirm('再确认一次：你确定要让 AI 不经逐张确认就直接入账吗？每笔都会系统通知你，并留下可撤销的审计记录。');
    if (!ok2) { const box = $('trust-direct-post'); if (box) box.checked = false; return; }
  }
  await savePolicy(state.policy.rules || [],
    enabled ? '确认打开「允许 AI 直接入账」？' : '关闭「允许 AI 直接入账」？之后 AI 提议全部回到逐张确认。',
    Boolean(enabled));
  const box = $('trust-direct-post');
  if (box) box.checked = state.policy.directPost === true;
}
