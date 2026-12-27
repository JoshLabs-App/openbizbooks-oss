// 用途：第一性原理千人千面前端编排（看账识人一键装配、动态点子、可量化进度条目标、3倍反常防呆与话风蜕皮）。

import { appendChatExchange } from './chat-history.mjs';
import { resetMeet } from './industry-ui.mjs';
import { wb, icons, $, esc, today, fmt, centsToArg, toast, explain, persist, rpc, tool, modal, closeModal, switchTab } from './wb-state.mjs';

const GOAL_KIND_META = {
  annual_profit: { label: '本年度净利润目标（到手净赚）', defaultAmount: '100000', placeholder: '例如：120000' },
  monthly_revenue: { label: '本月营业收入目标', defaultAmount: '20000', placeholder: '例如：20000' },
  monthly_expense_cap: { label: '本月总支出控制上限', defaultAmount: '4000', placeholder: '例如：3500' },
};

const TONE_PALETTE = {
  income: { bg: 'var(--income-bg)', fg: 'var(--income-text)' },
  expense: { bg: 'var(--expense-bg)', fg: 'var(--expense-text)' },
  tax: { bg: 'var(--tax-bg)', fg: 'var(--tax-text)' },
  neutral: { bg: 'var(--bg-subtle)', fg: 'var(--text-primary)' },
};

export function refreshPersonaInsights() {
  if (!wb.k || !wb.book) return null;
  try {
    wb.persona = rpc('persona.insights', { bookId: wb.book, asOfDate: today() });
    return wb.persona;
  } catch {
    return wb.persona || null;
  }
}

export function acceptInferredIndustry(industryId) {
  const ind = String(industryId || '').trim();
  if (!ind) return;
  resetMeet();
  try {
    const res = rpc('industry.apply', { bookId: wb.book, industry: ind, capsules: wb.capsules });
    persist();
    wb.onRenderAll();
    wb.onBibiCelebrate?.('专属工作台已就绪 ✓');
    toast(`已按「${esc(res.displayLabel)}」一键配齐专属分类、常用工具与行业看板 ✓`, 'ok');
  } catch (e) {
    toast(explain(e), 'error');
  }
}

export function dismissInferredIndustry() {
  try {
    rpc('book.update', { bookId: wb.book, changes: { profile: { dismissedIndustrySuggest: true } } });
    persist();
    wb.onRenderAll();
    toast('好，不再自动推荐切换行业；以后随时可点头像在「画像」里修改。', 'info');
  } catch (e) {
    toast(explain(e), 'error');
  }
}

export function setVerbosityPref(pref) {
  const v = ['auto', 'guided', 'concise'].includes(pref) ? pref : 'auto';
  try {
    rpc('book.update', { bookId: wb.book, changes: { profile: { verbosity: v } } });
    persist();
    wb.onRenderAll();
    const msg = v === 'concise'
      ? '已切换为「老手极简」：收起基础带教说明，只报关键数字与异常。'
      : v === 'guided'
        ? '已切换为「新手带教」：记账卡片附一句大白话抵税与规则提示。'
        : '已恢复「随账本自动蜕皮」：随入账笔数与商户记忆自动收拢废话。';
    toast(msg, 'ok');
  } catch (e) {
    toast(explain(e), 'error');
  }
}

export function renderProposalAdaptiveBanners(p, fmtFn = fmt) {
  const pl = p?.payload || {};
  const parts = [];
  if (pl.amountAnomaly) {
    const a = pl.amountAnomaly;
    const rawRatio = String(a.ratioX10 || 30);
    const ratioLabel = rawRatio.length > 1 ? `${rawRatio.slice(0, -1)}.${rawRatio.slice(-1)}` : rawRatio;
    const mLabel = pl.merchant || a.merchantPattern || '该商家';
    parts.push(`
      <div class="proposal-anomaly-banner" style="background:var(--locked-bg);color:var(--locked-text);border:1px solid var(--locked-border);border-radius:var(--radius-sm);padding:var(--space-2) var(--space-3);margin-bottom:var(--space-2);font-size:var(--fs-sm);line-height:1.45;display:flex;align-items:center;justify-content:space-between;gap:var(--space-2);flex-wrap:wrap;">
        <span><strong>反常金额防呆：</strong>你在「${esc(mLabel)}」平时约 ${fmtFn(a.medianCents)}（过去 ${esc(String(a.sampleCount))} 笔），这笔是 ${fmtFn(a.candidateCents)}（约 ${esc(ratioLabel)} 倍），确认没多输一位数？</span>
        <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.openEditPopover(${esc(JSON.stringify(p.proposalId))})">核对金额</button>
      </div>`);
  }
  if (pl.taxCoachHint) {
    parts.push(`
      <div class="proposal-coach-banner" style="background:var(--tax-bg);color:var(--tax-text);border:1px solid var(--tax-border);border-radius:var(--radius-sm);padding:var(--space-2) var(--space-3);margin-bottom:var(--space-2);font-size:var(--fs-xs);line-height:1.45;display:flex;align-items:center;gap:var(--space-2);">
        ${icons.render('sparkles', 14)} <span>${esc(pl.taxCoachHint)}</span>
      </div>`);
  }
  return parts.join('');
}

function ideaActionExpr(idea) {
  if (idea.actionKind === 'accept_inferred_industry') {
    return `window.OBB.app.acceptInferredIndustry(${esc(JSON.stringify(idea.actionPayload))})`;
  }
  if (idea.actionKind === 'open_mileage') {
    const hasMileage = (wb.manifest?.tools || []).some((t) => t.name === 'propose_mileage_trip');
    return hasMileage
      ? `window.OBB.manual.open('mileage')`
      : `window.OBB.app.museDrawerAsk(${esc(JSON.stringify(idea.actionPayload || '开车 35 公里 见客户'))})`;
  }
  return `window.OBB.app.museDrawerAsk(${esc(JSON.stringify(idea.actionPayload || '今年钱花哪了？'))})`;
}

export function renderDynamicIdeasPane(probeCardFn, tradeLabel, archivedFoldHtml = '') {
  const box = $('wb-ideas-list');
  if (!box || !wb.manifest) return;
  const ins = wb.persona || refreshPersonaInsights() || {};
  const dynIdeas = Array.isArray(ins.ideas) ? ins.ideas : [];
  const hasInferredIdea = dynIdeas.some((x) => x.id === 'inferred_industry');
  const alerts = (wb.manifest.alerts || []).filter((a) => !(hasInferredIdea && a.probeId === 'industry_auto_detected'));

  const items = [];
  for (const a of alerts.slice(0, 4)) {
    const c = probeCardFn(a);
    items.push({
      bg: a.severity === 'action_required' ? 'var(--expense-bg)' : 'var(--locked-bg)',
      fg: a.severity === 'action_required' ? 'var(--expense-text)' : 'var(--locked-text)',
      icon: a.severity === 'action_required' ? 'shield' : 'sparkles',
      title: `我可以帮你处理：${c.title}`,
      desc: c.summary,
      onclick: c.actions?.[0]?.action || c.action || `window.OBB.app.museDrawerNav('colleague')`,
      probeId: a.probeId !== 'pending_ai_proposals' && a.probeId !== 'industry_auto_detected' ? a.probeId : '',
    });
  }

  for (const idea of dynIdeas) {
    const pal = TONE_PALETTE[idea.tone] || TONE_PALETTE.neutral;
    items.push({
      bg: pal.bg,
      fg: pal.fg,
      icon: idea.icon || 'sparkles',
      title: idea.title,
      desc: idea.desc,
      onclick: ideaActionExpr(idea),
      dismissIndustry: idea.id === 'inferred_industry',
    });
  }

  if (!hasInferredIdea) {
    items.push({
      bg: 'var(--bg-subtle)',
      fg: 'var(--text-primary)',
      icon: 'sparkles',
      title: tradeLabel ? `已按「${tradeLabel}」为你装配行业专属科目与看板` : '告诉我你是干哪一行的，我为你装配专属分类与看板',
      desc: tradeLabel ? '记账分类记忆、常用功能与老板看板已贴合你的营生；随时可点击微调称呼或切换行业。' : '不用懂会计科目编码。无论是装修承包、美甲餐饮、电商还是独立咨询，一句话即可生成顺手分类。',
      onclick: `window.OBB.app.museDrawerNav('colleague'); window.OBB.app.startMeet()`,
    });
  }

  items.push({
    bg: 'var(--expense-bg)',
    fg: 'var(--expense-text)',
    icon: 'printer',
    title: '一键打包给会计师的年度交接资料与原图索引',
    desc: '自动核验借贷平衡，生成交接说明、T2125 / Schedule C 汇总表与完整账本备份。',
    onclick: `window.OBB.app.openCpaHandoverModal()`,
  });

  box.innerHTML = items.map((it) => `
    <div class="muse-idea-row" role="button" tabindex="0" onclick="${it.onclick}">
      <span class="muse-idea-badge" style="background:${it.bg};color:${it.fg};">${icons.render(it.icon, 22)}</span>
      <div class="muse-idea-body">
        <div class="muse-idea-title">${esc(it.title)}</div>
        <div class="muse-idea-desc">${esc(it.desc)}</div>
      </div>
      ${it.dismissIndustry ? `<button type="button" class="btn btn-ghost btn-xs" style="flex-shrink:0;" onclick="event.stopPropagation(); window.OBB.app.dismissInferredIndustry()">不用了</button>` : ''}
      ${it.probeId ? `<button type="button" class="btn btn-ghost btn-xs" style="flex-shrink:0;" onclick="event.stopPropagation(); window.OBB.app.dismissProbe(${esc(JSON.stringify(it.probeId))},'mute')">不再提醒</button>` : ''}
    </div>`).join('') + archivedFoldHtml;
}

export function renderDynamicGoalsPane(txCount = 0) {
  const box = $('wb-goals-list');
  const dot = $('muse-goals-dot');
  if (!wb.manifest) return;
  const t = today();
  const pending = tool('list_pending_proposals').proposals || [];
  let st = null;
  try { st = tool('get_tax_and_cashflow_status', { as_of: t }); } catch { /* ignore */ }
  const ins = wb.persona || refreshPersonaInsights() || {};
  const kGoals = Array.isArray(ins.goals) ? ins.goals : [];

  if (dot) {
    dot.textContent = String(pending.length);
    dot.classList.toggle('is-zero', pending.length === 0);
  }
  if (!box) return;

  const rows = [];
  for (const p of pending) {
    rows.push({
      done: false,
      checkAction: `window.OBB.app.approveProposal(${esc(JSON.stringify(p.proposalId))})`,
      mainAction: `window.OBB.app.openEditPopover(${esc(JSON.stringify(p.proposalId))})`,
      moreAction: `window.OBB.app.openEditPopover(${esc(JSON.stringify(p.proposalId))})`,
      title: `${p.title} · ${fmt(p.totalCents)}`,
      sub: `待你拍板确认后入账 · ${p.reasoning || '点左侧方框直接批准，点右侧改数或改分类'}`,
    });
  }

  for (const g of kGoals) {
    const isVault = g.kind === 'tax_reserve_ready';
    const editExpr = isVault
      ? `window.OBB.app.museDrawerAsk('现在能放心花多少？')`
      : `window.OBB.app.openGoalModal(${esc(JSON.stringify(g.kind))}, ${Number(g.targetCents || 0)})`;
    const pct = Math.min(100, Math.max(0, Math.round(Number(g.progressBps || 0) / 100)));
    const barColor = g.isCap && !g.done
      ? 'var(--expense-solid)'
      : isVault
        ? 'var(--tax-solid)'
        : 'var(--muse-track-green)';
    rows.push({
      done: Boolean(g.done),
      checkAction: editExpr,
      mainAction: editExpr,
      moreAction: editExpr,
      title: g.title,
      sub: g.sub,
      progressPct: pct,
      barColor,
    });
  }

  if (st?.salesTax && wb.manifest.book.taxRegistered) {
    const net = st.salesTax.netPayableCents || 0;
    rows.push({
      done: false,
      checkAction: `window.OBB.app.museDrawerAsk('这季要交多少税？')`,
      mainAction: `window.OBB.app.museDrawerAsk('这季要交多少税？')`,
      moreAction: `window.OBB.app.openSettings()`,
      title: `本期销售税追踪（${st.salesTax.filingDueDate || '季末次月'}截止）`,
      sub: `${st.salesTax.periodStart} 至 ${st.salesTax.periodEnd} · ${net < 0 ? `预计退税 ${fmt(-net)}` : `已预留应缴 ${fmt(net)}`}`,
    });
  }

  if ((st?.cashflow?.receivableOverdueCents || 0) > 0) {
    rows.push({
      done: false,
      checkAction: `window.OBB.app.museDrawerAsk('谁欠我钱？')`,
      mainAction: `window.OBB.app.museDrawerAsk('谁欠我钱？')`,
      moreAction: `window.OBB.app.museDrawerNav('ledger')`,
      title: `收回逾期客户欠款 ${fmt(st.cashflow.receivableOverdueCents)}`,
      sub: '点击查看逾期名单，一键复制礼貌催款短信或登记收款核销。',
    });
  }

  rows.push({
    done: txCount > 0,
    checkAction: `window.OBB.app.openCpaHandoverModal()`,
    mainAction: `window.OBB.app.openCpaHandoverModal()`,
    moreAction: `window.OBB.app.exportLedger()`,
    title: `${wb.manifest.book.name} 复式借贷平衡与报税就绪`,
    sub: '全部已入账分录严格满足整数分 ∑借 = ∑贷；随时可一键导出会计师交接包。',
  });

  const headHtml = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:var(--space-2);margin-bottom:var(--space-3);flex-wrap:wrap;">
      <span style="font-size:var(--fs-sm);color:var(--text-secondary);">按复式底账实时追踪进度（也可在聊天说「今年目标净赚 120000」）</span>
      <button type="button" class="btn btn-secondary btn-sm" onclick="window.OBB.app.openGoalModal('annual_profit')">+ 设定目标</button>
    </div>`;

  box.innerHTML = headHtml + rows.map((r) => `
    <div class="muse-goal-row">
      <button class="muse-goal-check${r.done ? ' is-done' : ''}" onclick="${r.checkAction}" aria-label="完成或查看">${r.done ? icons.render('check', 14) : ''}</button>
      <div class="muse-goal-main" onclick="${r.mainAction}">
        <div class="muse-goal-title">${esc(r.title)}</div>
        <div class="muse-goal-sub">${esc(r.sub)}</div>
        ${r.progressPct !== undefined ? `
          <div style="background:var(--bg-sunken);height:6px;border-radius:var(--radius-full);overflow:hidden;margin-top:var(--space-2);">
            <div style="width:${r.progressPct}%;height:100%;background:${r.barColor};border-radius:var(--radius-full);"></div>
          </div>` : ''}
      </div>
      <button class="muse-composer-btn" onclick="${r.moreAction}" aria-label="编辑或查看">${icons.render('muse-dots-v', 18)}</button>
    </div>`).join('');
}

function existingCustomGoal(kind) {
  try {
    const goals = rpc('book.get', { bookId: wb.book })?.workspace?.goals || [];
    return goals.find((g) => g.kind === kind) || null;
  } catch { return null; }
}

export function openGoalModal(kind = 'annual_profit', fallbackTargetCents = 0) {
  const k = GOAL_KIND_META[kind] ? kind : 'annual_profit';
  const existing = existingCustomGoal(k);
  const cents = existing?.targetCents || fallbackTargetCents || 0;
  const amountVal = cents > 0 ? centsToArg(cents).replace(/\.00$/, '') : GOAL_KIND_META[k].defaultAmount;
  const titleVal = existing?.title || '';
  modal('obb-goal-modal', `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:var(--space-3);">
      <span style="font-weight:700;font-size:var(--fs-lg);">设定经营目标</span>
      <button class="icon-btn" onclick="window.OBB.app.closeModal('obb-goal-modal')" style="width:32px;height:32px;">✕</button>
    </div>
    <div style="display:flex;flex-direction:column;gap:var(--space-3);">
      <div>
        <label for="goal-input-kind" style="font-size:var(--fs-xs);font-weight:600;color:var(--text-secondary);display:block;margin-bottom:6px;">目标类型：</label>
        <select id="goal-input-kind" class="command-input-field" style="width:100%;" onchange="window.OBB.app.onGoalKindChange(this.value)">
          ${Object.entries(GOAL_KIND_META).map(([id, m]) => `<option value="${id}"${id === k ? ' selected' : ''}>${esc(m.label)}</option>`).join('')}
        </select>
      </div>
      <div>
        <label for="goal-input-amount" style="font-size:var(--fs-xs);font-weight:600;color:var(--text-secondary);display:block;margin-bottom:6px;">目标金额（${esc(wb.manifest?.book?.currency || 'CAD')}）：</label>
        <input id="goal-input-amount" type="number" step="100" min="1" class="keypad-display" style="width:100%;font-size:var(--fs-2xl);padding:var(--space-2) var(--space-3);margin:0;" placeholder="${esc(GOAL_KIND_META[k].placeholder)}" value="${esc(amountVal)}">
      </div>
      <div>
        <label for="goal-input-title" style="font-size:var(--fs-xs);font-weight:600;color:var(--text-secondary);display:block;margin-bottom:6px;">自定义标题（可选）：</label>
        <input id="goal-input-title" class="command-input-field" style="width:100%;" maxlength="50" placeholder="留空则按标准名称展示" value="${esc(titleVal)}">
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;gap:var(--space-2);margin-top:var(--space-1);">
        <div>${existing ? `<button type="button" class="btn btn-secondary btn-sm" style="color:var(--expense-text);" onclick="window.OBB.app.deleteGoal(${esc(JSON.stringify(existing.id))})">删除此目标</button>` : ''}</div>
        <div style="display:flex;gap:var(--space-2);">
          <button type="button" class="btn btn-secondary btn-sm" onclick="window.OBB.app.closeModal('obb-goal-modal')">取消</button>
          <button type="button" class="btn btn-primary btn-sm" onclick="window.OBB.app.saveGoalFromModal()">保存目标</button>
        </div>
      </div>
    </div>`);
}

export function onGoalKindChange(kind) {
  openGoalModal(kind, 0);
}

export function saveGoalFromModal() {
  const kind = $('goal-input-kind')?.value || 'annual_profit';
  const amount = String($('goal-input-amount')?.value || '').trim();
  const title = String($('goal-input-title')?.value || '').trim();
  if (!amount || Number(amount) <= 0) {
    toast('请输入大于 0 的目标金额。', 'error');
    return;
  }
  try {
    rpc('persona.upsertGoal', { bookId: wb.book, kind, amount, title });
    persist();
    closeModal('obb-goal-modal');
    wb.onRenderAll();
    wb.onBibiCelebrate?.('目标已保存 ✓');
    toast('目标已保存 ✓ 多设备自动同步，随时在「目标」栏看实时进度。', 'ok');
  } catch (e) {
    toast(explain(e), 'error');
  }
}

export function deleteGoal(goalId) {
  if (!goalId) return;
  try {
    rpc('persona.deleteGoal', { bookId: wb.book, goalId: String(goalId) });
    persist();
    closeModal('obb-goal-modal');
    wb.onRenderAll();
    toast('已移除自定义目标。', 'info');
  } catch (e) {
    toast(explain(e), 'error');
  }
}

export function applyGoalFromChat(args = {}, rawText = '') {
  try {
    rpc('persona.upsertGoal', {
      bookId: wb.book,
      kind: args.kind || 'annual_profit',
      amount: String(args.amount || ''),
      title: args.title || '',
    });
    appendChatExchange({
      bookId: wb.book,
      userText: rawText || `设定目标 ${args.amount || ''}`.trim(),
      aiText: '已按你的话设定经营目标 ✓ 会随每笔入账实时刷新完成度。',
      kind: 'system_reply',
    });
    persist();
    wb.onRenderAll();
    switchTab('goals');
    wb.onBibiCelebrate?.('目标已设定 ✓');
    toast('已按你的话设定经营目标 ✓ 这里会随每笔入账实时刷新完成度。', 'ok');
  } catch (e) {
    toast(explain(e), 'error');
  }
}

export function renderAdaptivePersonaControls() {
  const ins = wb.persona || refreshPersonaInsights() || {};
  const mat = ins.maturity || { stage: 'starter', verbosity: 'auto', postedTxCount: 0, verifiedRulesCount: 0, stageLabelZh: '随账本自动蜕皮' };
  const cur = mat.verbosity || 'auto';
  const opts = [
    ['auto', '自动蜕皮'],
    ['guided', '新手带教'],
    ['concise', '老手极简'],
  ];
  return `
    <div class="muse-goal-row" style="align-items:flex-start;flex-direction:column;gap:var(--space-2);">
      <div class="muse-goal-main" style="width:100%;">
        <div class="muse-goal-title">助手话风与熟练度：${esc(mat.stageLabelZh || '')}</div>
        <div class="muse-goal-sub">已入账 ${esc(String(mat.postedTxCount ?? 0))} 笔 · 已记住 ${esc(String(mat.verifiedRulesCount ?? 0))} 条商户习惯</div>
      </div>
      <div style="display:flex;gap:var(--space-2);flex-wrap:wrap;">
        ${opts.map(([id, label]) => `<button type="button" class="btn ${cur === id ? 'btn-primary' : 'btn-secondary'} btn-sm" onclick="window.OBB.app.setVerbosityPref('${id}')">${esc(label)}</button>`).join('')}
      </div>
    </div>`;
}
