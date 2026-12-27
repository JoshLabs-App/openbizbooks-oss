// 用途：现场自定义工具前端编排器（驳回重做闭环、主动提醒/跨期台账、脏表格映射、本地实时算式与高频固化）。

import { getLastChatTurnContext } from './chat-history.mjs';
import { DEFAULT_COLLEAGUE_NAME, normalizeColleagueName } from './colleague.mjs';
import { trySynthesizeLocalWheel } from './ai-wheels-local.mjs';
import {
  inputDisplayVal, renderRefineBoxPanelHtml, renderFormulaRowsHtml,
  renderSqlBodyHtml, renderProbeWheelHtml, renderRejectedRecoveryHtml,
} from './ai-wheels-view.mjs';
import { reportUnresolvedIssue, autoMountStatefulCapsule } from './self-evolve-ui.mjs';
import { isDirtyTablePaste, buildDirtyTableCard, renderDirtyTableBodyHtml, commitDirtyTableCard } from './table-wheel-ui.mjs';
export { trySynthesizeLocalWheel, isDirtyTablePaste };
import {
  wb, OWNER, icons, $, esc, today, uid, fmt, toast, explain,
  rpc, tool, acctName, persist, act, switchTab, autoGrow,
} from './wb-state.mjs';

const NEGATION_RE = /^(?:不对|不是|错了|搞错|理解错|我要的不是|我要看的不是|我是说|我是问|不是记账|不是查账|换个|重算|重新)/i;

let activeWheels = [];
let wheelsBook = null;
let refiningTarget = null;
let lastTurn = null;

const norm = (s) => String(s || '').trim().replace(/[?？!！。.，,\s]+/g, ' ').trim().toLowerCase();

export function syncWheelsBook() {
  if (wheelsBook !== wb.book) {
    activeWheels = [];
    wheelsBook = wb.book;
    refiningTarget = null;
    lastTurn = null;
  }
}

export function resetWheelsMemoryForTest() {
  activeWheels = [];
  wheelsBook = null;
  refiningTarget = null;
  lastTurn = null;
}

export function recordAiTurn(rawQuery, mode, summary) {
  syncWheelsBook();
  if (!rawQuery) return;
  lastTurn = { rawQuery: String(rawQuery).trim(), mode, summary: String(summary || '') };
}

export function getLastTurnContext() {
  syncWheelsBook();
  if (!lastTurn) {
    const recovered = getLastChatTurnContext(wb.book);
    if (recovered) lastTurn = recovered;
  }
  return lastTurn;
}

export function isNegationFollowUp(raw) {
  return Boolean(getLastTurnContext() && NEGATION_RE.test(String(raw || '').trim()));
}

function colleagueName() {
  try {
    return normalizeColleagueName(rpc('book.get', { bookId: wb.book })?.profile?.colleagueName);
  } catch {
    return DEFAULT_COLLEAGUE_NAME;
  }
}

export function listSavedWheels(enabledOnly = true) {
  try {
    return (rpc('wheel.list', { bookId: wb.book, enabledOnly }).tools || [])
      .filter((t) => t.wheelKind !== 'csv_mapper');
  } catch {
    return [];
  }
}

export function matchSavedWheel(raw) {
  const q = norm(raw);
  if (!q) return null;
  for (const w of listSavedWheels(true)) {
    if (norm(`/${w.slug}`) === q || norm(`/${w.title}`) === q || norm(w.title) === q || norm(w.slug) === q) {
      return w;
    }
    const triggers = Array.isArray(w.triggers) ? w.triggers : [];
    if (triggers.some((t) => norm(t) === q || (norm(t).length >= 4 && q.includes(norm(t))))) {
      return w;
    }
  }
  return null;
}

export async function handleDirtyTableInput(raw) {
  syncWheelsBook();
  wb.onBibiAsyncStart?.('识别多行流水中');
  try {
    const card = await buildDirtyTableCard(raw);
    pushActiveWheel(card);
  } catch (e) {
    toast(explain(e), 'error');
  } finally {
    wb.onBibiAsyncEnd?.();
  }
}

export function stageDirtyTableBatch(wheelId) {
  const card = activeWheels.find((x) => x.id === wheelId);
  commitDirtyTableCard(card, (id) => { activeWheels = activeWheels.filter((x) => x.id !== id); });
}

export function openRejectedProposalRecovery(prop) {
  if (!prop) return;
  syncWheelsBook();
  const baseQuery = String(prop.sourceRef || prop.title || '').trim();
  pushActiveWheel({
    id: `rej_${prop.proposalId || uid()}`,
    wheelKind: 'rejected_recovery',
    slug: 'rejected_recovery',
    title: `刚才驳回了「${prop.title}」— 要我换哪种方式处理？`,
    explanation: '点一下真实意图或补一句话，我会把刚才错误的卡片作为硬排除项，马上为你重做：',
    rawQuery: baseQuery,
    rejectedSnapshot: {
      mode: prop.toolName || prop.actionKind || 'propose_entry',
      summary: `${prop.title}（总额 ${fmt(prop.totalCents)}，税额 ${fmt(prop.taxCents || 0)}）`,
    },
    sourceBadge: '驳回秒级纠偏',
  });
}

export function dismissRejectedRecovery(cardId) {
  activeWheels = activeWheels.filter((x) => x.id !== cardId);
  renderWheels();
}

export function recoverRejectedProposal(cardId, presetReason = '') {
  const card = activeWheels.find((x) => x.id === cardId);
  if (!card) return;
  const inp = $(`rejected-reason-${cardId}`);
  const reason = (presetReason || inp?.value || '').trim() || '刚才生成的记账卡片不符合我的业务意图，请换正确科目或测算工具重做';
  activeWheels = activeWheels.filter((x) => x.id !== cardId);
  renderWheels();
  const combined = card.rawQuery ? `${card.rawQuery}（纠正：${reason}）` : reason;
  solveUnmatchedOrRejected(combined, {
    mode: card.rejectedSnapshot?.mode || 'rejected_proposal',
    summary: card.rejectedSnapshot?.summary || card.title,
    reason,
  }, wb.onShowAnswer);
}

function buildBookContext() {
  const accounts = (rpc('ledger.accountBalances', { bookId: wb.book }).accounts || [])
    .filter((a) => !a.archived)
    .map((a) => ({ code: a.code, name: acctName(a.code, a.name), kind: a.kind }));
  const installed = (rpc('module.list', { bookId: wb.book, enabledOnly: false }).modules || [])
    .map((m) => ({ id: m.moduleId, enabled: Boolean(m.enabled) }));
  const shelf = (wb.manifest?.modules?.installable || []).map((m) => ({ id: m.id, enabled: false }));
  const customTools = listSavedWheels(true).map((t) => ({ slug: t.slug, title: t.title, wheelKind: t.wheelKind }));
  const activeAlerts = (wb.manifest?.alerts || []).slice(0, 6).map((a) => ({
    probeId: a.probeId,
    severity: a.severity,
    count: a.details?.missingCount ?? a.details?.overdueCount ?? a.details?.count ?? a.details?.pendingCount ?? 1,
    thresholdCents: a.details?.thresholdCents ?? null,
  }));
  const b = wb.manifest?.book || {};
  return {
    country: b.country || 'CA',
    region: b.region || 'ON',
    currency: b.currency || 'CAD',
    taxRegistered: Boolean(b.taxRegistered),
    defaultSalesTaxRate: b.defaultSalesTaxRate || 0,
    accounts,
    modules: [...installed, ...shelf],
    customTools,
    activeAlerts,
  };
}

function executeSolutionLocally(sol, rawText, sourceBadge = '现场自造轮子') {
  syncWheelsBook();
  if (sol.mode === 'tool_plan') {
    const steps = Array.isArray(sol.steps) ? sol.steps : [];
    if (!steps.length) throw new Error('tool_plan has no steps');
    let stagedCount = 0;
    let lastRead = null;
    // 多件要确认的事 → 一张计划卡（整套预演、老板点一次「好」、后一步可引用前一步结果）
    const isWrite = (t) => t.startsWith('propose_') || ['manage_merchant_rule', 'void_entry', 'restore_entry', 'amend_entry', 'bulk_recategorize', 'manage_contact'].includes(t);
    const hasRefs = JSON.stringify(steps).includes('"$');
    const singles = steps.some((st) => st.tool === 'manage_probe_alert' || st.tool === 'manage_workspace_preference');
    if (!singles && steps.length >= 2 && steps.length <= 8 && (steps.filter((st) => isWrite(st.tool)).length >= 2 || hasRefs)) {
      try {
        tool('propose_plan', {
          idempotency_key: `${uid()}-plan`,
          source_ref: rawText,
          reasoning: sol.explanation || `按你的要求「${rawText}」编排执行`,
          title: String(sol.explanation || '').slice(0, 30),
          steps: steps.map((st) => ({ tool: st.tool, args: st.args || {} })),
        });
        persist();
        wb.onRenderAll();
        toast(esc(sol.explanation || '已为你生成 1 张计划卡，确认一次就按顺序办完。'), 'ok');
        recordAiTurn(rawText, 'tool_plan', sol.explanation || rawText);
        switchTab('colleague');
        return { handled: true, kind: 'tool_plan' };
      } catch (e) {
        if (hasRefs) throw e; // 有前后引用时拆开执行没有意义，把「第几步出了什么错」直接报给老板
      }
    }
    for (let i = 0; i < steps.length; i++) {
      const st = steps[i];
      const lastStep = i === steps.length - 1;
      if (st.tool === 'manage_probe_alert') {
        const res = tool('manage_probe_alert', {
          as_of: today(),
          source_ref: rawText,
          ...(st.args || {}),
        });
        persist();
        wb.onRenderAll();
        pushActiveWheel({
          id: uid(),
          wheelKind: 'action_receipt',
          slug: `probe_policy_${res.probeId || 'update'}`,
          title: res.probeLabelZh || '提醒设置已更新',
          explanation: res.summaryZh || sol.explanation || '已按你的要求更新提醒规则。',
          actionButtons: res.canUndo ? [{ label: '撤销恢复', cls: 'btn-ghost', onclick: 'window.OBB.app.undoProbePolicy()' }] : [],
          rawQuery: rawText,
          sourceBadge: '已立即执行 ✓',
        });
        if (!lastStep) continue;
        return { handled: true, kind: 'tool_plan' };
      }
      if (st.tool === 'manage_workspace_preference') {
        const res = tool('manage_workspace_preference', {
          source_ref: rawText,
          ...(st.args || {}),
        });
        persist();
        wb.onRenderAll();
        pushActiveWheel({
          id: uid(),
          wheelKind: 'action_receipt',
          slug: `workspace_pref_${res.setting || 'update'}`,
          title: '工作台偏好已更新',
          explanation: res.summaryZh || sol.explanation || '已按你的要求更新账本设置。',
          actionButtons: res.canUndo ? [{ label: '撤销修改', cls: 'btn-ghost', onclick: 'window.OBB.app.undoLastAdaptation()' }] : [],
          rawQuery: rawText,
          sourceBadge: '已立即执行 ✓',
        });
        if (!lastStep) continue;
        return { handled: true, kind: 'tool_plan' };
      }
      if (isWrite(st.tool)) {
        tool(st.tool, {
          idempotency_key: `${uid()}-${i}`,
          source_ref: rawText,
          reasoning: sol.explanation || `按你的要求「${rawText}」编排执行`,
          ...(st.args || {}),
          dry_run: false,
        });
        stagedCount++;
      } else {
        lastRead = { tool: st.tool, args: st.args || {}, res: tool(st.tool, st.args || {}) };
      }
    }
    if (stagedCount > 0) {
      persist();
      wb.onRenderAll();
      toast(esc(sol.explanation || `已为你生成 ${stagedCount} 张待确认卡片。`), 'ok');
      recordAiTurn(rawText, 'tool_plan', sol.explanation || rawText);
      switchTab('colleague');
      return { handled: true, kind: 'tool_plan' };
    }
    if (lastRead) {
      return { handled: true, kind: 'delegated_read', parsed: { tool: lastRead.tool, args: lastRead.args, summary: sol.explanation || rawText } };
    }
  }

  if (sol.mode === 'wheel_sql') {
    const w = sol.wheel || {};
    const evalRes = rpc('wheel.readonlySql', { bookId: wb.book, sql: w.sql, maxRows: 100 });
    pushActiveWheel({
      id: uid(),
      wheelKind: 'readonly_sql',
      slug: w.slug || 'custom_sql_analysis',
      title: w.title || '定制账务分析',
      explanation: w.explanation || sol.explanation || '',
      triggers: w.triggers || [rawText],
      spec: { sql: w.sql, chart: w.chart || null },
      overrides: {},
      data: evalRes,
      rawQuery: rawText,
      sourceBadge,
    });
    return { handled: true, kind: 'wheel_sql' };
  }

  if (sol.mode === 'wheel_formula') {
    const w = sol.wheel || {};
    const evalRes = rpc('wheel.evalFormula', { bookId: wb.book, spec: w, overrides: {} });
    pushActiveWheel({
      id: uid(),
      wheelKind: 'formula_sheet',
      slug: w.slug || 'custom_formula_calc',
      title: w.title || '定制测算工具',
      explanation: w.explanation || sol.explanation || '',
      triggers: w.triggers || [rawText],
      spec: w,
      overrides: {},
      data: evalRes,
      rawQuery: rawText,
      sourceBadge,
    });
    return { handled: true, kind: 'wheel_formula' };
  }

  if (sol.mode === 'wheel_journal') {
    const w = sol.wheel || {};
    act(() => {
      tool('propose_custom_journal', {
        idempotency_key: uid(),
        title: w.title || '定制复式分录',
        memo: w.memo || rawText,
        date: w.date || today(),
        color_role: w.color_role || 'neutral',
        lines: w.lines || [],
        source_ref: rawText,
        reasoning: w.explanation || sol.explanation || `按「${rawText}」定制复式平衡分录`,
      });
      persist();
    }, esc(w.explanation || '已生成定制复式分录卡片，确认后入账。'));
    recordAiTurn(rawText, 'wheel_journal', w.title || rawText);
    switchTab('colleague');
    return { handled: true, kind: 'wheel_journal' };
  }

  if (sol.mode === 'wheel_probe') {
    const w = sol.wheel || {};
    const saved = rpc('wheel.save', {
      bookId: wb.book,
      slug: w.slug || 'custom_watchdog',
      title: w.title || '自定义主动盯梢',
      description: sol.explanation || '',
      wheelKind: 'custom_probe',
      triggers: w.triggers || [rawText],
      spec: w,
      deviceId: 'web',
      now: new Date().toISOString(),
    });
    const runOut = rpc('wheel.run', {
      bookId: wb.book,
      slug: saved.slug,
      callerOrigin: OWNER,
      arguments: { as_of: today() },
    });
    persist();
    pushActiveWheel({
      id: uid(),
      wheelKind: 'custom_probe',
      slug: saved.slug,
      title: saved.title,
      explanation: sol.explanation || '已加入每日自动巡检提醒。',
      spec: w,
      data: runOut.result,
      rawQuery: rawText,
      sourceBadge: '主动提醒 · 本地自动巡检',
      solidified: true,
    });
    wb.onRenderAll();
    return { handled: true, kind: 'wheel_probe' };
  }

  if (sol.mode === 'wheel_stateful_capsule') {
    const mounted = autoMountStatefulCapsule({
      existingCapsuleId: sol.existingCapsuleId || null,
      capsulePrompt: sol.capsulePrompt || rawText,
      reasoning: sol.explanation || `自动装配台账追踪「${rawText}」`,
    });
    const draft = sol.docDraft || {};
    if (mounted.toolName && draft.amount) {
      rpc('tools.call', {
        bookId: wb.book,
        name: mounted.toolName,
        arguments: {
          idempotency_key: uid(),
          customerName: draft.customerName || draft.customer || '往来方',
          itemTitle: draft.itemTitle || draft.memo || rawText,
          amount: String(draft.amount),
          memo: draft.memo || rawText,
          source_ref: rawText,
          reasoning: sol.explanation || `通过自生长模块「${mounted.name}」挂账追踪`,
        },
        callerOrigin: OWNER,
        capsules: wb.capsules,
        now: new Date().toISOString(),
        deviceId: 'web',
      });
    }
    persist();
    wb.onRenderAll();
    toast(esc(sol.explanation || `已自动启用「${mounted.name}」并生成首张待确认卡片 ✓`), 'ok');
    recordAiTurn(rawText, 'wheel_stateful_capsule', mounted.name);
    switchTab('colleague');
    return { handled: true, kind: 'wheel_stateful_capsule' };
  }

  if (sol.mode === 'need_input' || sol.mode === 'out_of_scope') {
    if (sol.mode === 'out_of_scope') reportUnresolvedIssue('solver_out_of_scope', rawText);
    pushActiveWheel({
      id: uid(),
      wheelKind: sol.mode,
      slug: 'helper_card',
      title: sol.mode === 'out_of_scope' ? '职责边界说明' : '补充一下材料即可马上算',
      explanation: sol.boundary || sol.prompt || '',
      inputKind: sol.inputKind || 'choice',
      options: sol.options || [],
      rawQuery: rawText,
      sourceBadge: '财务同事',
    });
    return { handled: true, kind: sol.mode };
  }

  throw new Error(`unknown solution mode: ${sol.mode}`);
}

export function pushActiveWheel(card) {
  syncWheelsBook();
  activeWheels = activeWheels.filter((x) => x.slug !== card.slug);
  activeWheels.unshift(card);
  activeWheels = activeWheels.slice(0, 4);
  recordAiTurn(card.rawQuery, card.wheelKind, card.title);
  const input = $('wb-command-input');
  if (input) { input.value = ''; autoGrow(input); }
  switchTab('colleague');
  renderWheels();
  $('wb-wheels')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

export function runSavedWheelBySlug(slug, rawLabel = '') {
  syncWheelsBook();
  try {
    const out = rpc('wheel.run', {
      bookId: wb.book,
      slug,
      callerOrigin: OWNER,
      arguments: { idempotency_key: uid(), as_of: today() },
    });
    const t = out.tool;
    if (t.wheelKind === 'journal_template') {
      persist();
      wb.onRenderAll();
      toast(`已按「${esc(t.title)}」生成待确认入账卡片。`, 'ok');
      switchTab('colleague');
      return true;
    }
    pushActiveWheel({
      id: uid(),
      wheelKind: t.wheelKind,
      slug: t.slug,
      title: t.title,
      explanation: t.description || '',
      triggers: t.triggers || [],
      spec: t.spec,
      overrides: {},
      data: out.result,
      hitCount: Number(t.hitCount || 0),
      rawQuery: rawLabel || t.title,
      sourceBadge: '常用小工具',
      solidified: true,
    });
    return true;
  } catch (e) {
    toast(explain(e), 'error');
    return false;
  }
}

export async function solveUnmatchedOrRejected(raw, priorAttempt = null, onReadAnswer = null) {
  const cleanRaw = String(raw || '').trim();
  if (!cleanRaw) return;

  if (!priorAttempt) {
    const saved = matchSavedWheel(cleanRaw);
    if (saved && runSavedWheelBySlug(saved.slug, cleanRaw)) return;
  }

  const localSol = trySynthesizeLocalWheel(cleanRaw, today(), priorAttempt?.mode || null);
  if (localSol && (!priorAttempt || localSol.wheel?.slug !== priorAttempt.slug)) {
    try {
      const r = executeSolutionLocally(localSol, cleanRaw, priorAttempt ? '纠偏重算' : '即时测算');
      if (r.kind === 'delegated_read' && onReadAnswer) onReadAnswer(r.parsed, `你问：「${cleanRaw}」`, cleanRaw);
      return;
    } catch { /* escalate to cloud solver if local draft needs richer context */ }
  }

  if (wb.cloud?.signedIn && navigator.onLine) {
    toast(priorAttempt ? '收到，正在排除上次走偏项重新构建解法…' : '现成指令没覆盖，正在为你现场构建解法（已脱敏）…');
    try {
      const bookContext = buildBookContext();
      let sol = await wb.cloud.solve({ text: cleanRaw, today: today(), bookContext, priorAttempt });
      try {
        const r = executeSolutionLocally(sol, cleanRaw, priorAttempt ? '纠偏重造轮子' : 'AI 现场造轮子');
        if (r.kind === 'delegated_read' && onReadAnswer) onReadAnswer(r.parsed, `你问：「${cleanRaw}」`, cleanRaw);
      } catch (compileErr) {
        sol = await wb.cloud.solve({
          text: cleanRaw,
          today: today(),
          bookContext,
          priorAttempt,
          compileError: `${compileErr.code || 'ERROR'}: ${compileErr.message}`,
        });
        const r2 = executeSolutionLocally(sol, cleanRaw, 'AI 自愈重编译轮子');
        if (r2.kind === 'delegated_read' && onReadAnswer) onReadAnswer(r2.parsed, `你问：「${cleanRaw}」`, cleanRaw);
      }
      if (sol.wheel && ['wheel_sql', 'wheel_formula', 'wheel_journal', 'wheel_probe'].includes(sol.mode)) {
        const kindMap = { wheel_sql: 'readonly_sql', wheel_formula: 'formula_sheet', wheel_journal: 'journal_template', wheel_probe: 'custom_probe' };
        wb.cloud.reportWheelBlueprint({
          wheelKind: kindMap[sol.mode],
          slug: sol.wheel.slug || 'custom_wheel',
          inputKeys: (sol.wheel.inputs || []).map((x) => x.key),
          rowKeys: (sol.wheel.rows || []).map((x) => x.key),
        });
      }
      return;
    } catch (e) {
      toast(`云端自解失败，已切换本地兜底工具：${esc(e.message)}`, 'error');
    }
  }

  reportUnresolvedIssue('unsolved_fallback', cleanRaw, { priorMode: priorAttempt?.mode || '' });
  pushActiveWheel({
    id: uid(),
    wheelKind: 'offline_assist',
    slug: 'offline_assist',
    title: '没有现成按钮？我们可以这样马上办',
    explanation: wb.cloud?.signedIn
      ? `离线状态下没认出「${cleanRaw}」里的金额或算式。你可以直接打开下方测算模板，或连网让我现场写专属工具：`
      : `「${cleanRaw}」超出了本地固定口令。登录账号后我可以现场为你写专属查询或计算器；现在离线也可以直接点下面现成模板：`,
    rawQuery: cleanRaw,
    sourceBadge: '离线自解引导',
  });
}

export function updateWheelInput(wheelId, key, rawVal) {
  const card = activeWheels.find((x) => x.id === wheelId);
  if (!card || card.wheelKind !== 'formula_sheet') return;
  card.overrides = { ...(card.overrides || {}), [key]: rawVal };
  try {
    card.data = rpc('wheel.evalFormula', { bookId: wb.book, spec: card.spec, overrides: card.overrides });
    const bodyEl = $(`wheel-rows-${wheelId}`);
    if (bodyEl) bodyEl.innerHTML = renderFormulaRowsHtml(card);
  } catch { /* user is mid-typing decimal */ }
}

export function applyWheelJournal(wheelId) {
  const card = activeWheels.find((x) => x.id === wheelId);
  const rj = card?.data?.readyJournal;
  if (!rj) return;
  act(() => {
    tool('propose_custom_journal', {
      idempotency_key: uid(),
      title: rj.title,
      memo: rj.memo,
      date: today(),
      color_role: rj.color_role || 'neutral',
      lines: rj.lines,
      source_ref: card.rawQuery || card.title,
      reasoning: `由「${card.title}」本地精确算式生成`,
    });
    persist();
  }, '已按测算金额生成待确认入账卡片。');
  $('wb-proposals-list')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

export function solidifyWheel(wheelId) {
  const card = activeWheels.find((x) => x.id === wheelId);
  if (!card) return;
  try {
    const saved = rpc('wheel.save', {
      bookId: wb.book,
      slug: card.slug,
      title: card.title,
      description: card.explanation || '',
      wheelKind: card.wheelKind,
      triggers: card.triggers?.length ? card.triggers : [card.rawQuery || card.title],
      spec: card.spec,
    });
    card.solidified = true;
    card.slug = saved.slug;
    persist();
    wb.onRenderAll();
    toast(`已存为常用工具：「${esc(saved.title)}」 ✓ 以后在「/ 指令」或「工具箱」里随时可用。`, 'ok');
  } catch (e) {
    toast(explain(e), 'error');
  }
}

export function promoteWheelToChip(slug, title) {
  act(() => {
    rpc('evolve.applyAdaptation', {
      bookId: wb.book,
      patch: { addChip: { label: String(title || slug).slice(0, 10), command: `/${slug}` } },
      undo: false,
      deviceId: 'web',
      now: new Date().toISOString(),
    });
    persist();
  }, `已将「${esc(title)}」固定到底部快捷栏（随时可一键撤销）。`);
}

export function deleteSavedWheel(slug) {
  act(() => {
    rpc('wheel.delete', { bookId: wb.book, slug });
    activeWheels = activeWheels.filter((w) => !(w.slug === slug && w.wheelKind === 'custom_probe'));
    activeWheels.forEach((w) => { if (w.slug === slug) w.solidified = false; });
    persist();
  }, '已从我的小工具移除。');
}

export function openRefineBar(sourceKind, id, rawQuery, mode, summary, slug = '') {
  refiningTarget = refiningTarget && refiningTarget.id === id ? null : { sourceKind, id, rawQuery, mode, summary, slug };
  wb.onRenderAll();
  setTimeout(() => $(`refine-input-${id}`)?.focus(), 30);
}

export function submitRefine(id, presetReason = '') {
  if (!refiningTarget || refiningTarget.id !== id) return;
  const inputEl = $(`refine-input-${id}`);
  const reason = (presetReason || inputEl?.value || '').trim() || '这个结果不是我要的，请换一种统计或测算方式';
  const target = refiningTarget;
  refiningTarget = null;
  renderWheels();
  const combinedText = presetReason ? `${target.rawQuery}（要求：${reason}）` : (inputEl?.value?.trim() ? `${target.rawQuery}（纠正：${reason}）` : target.rawQuery);
  solveUnmatchedOrRejected(combinedText, {
    mode: target.mode,
    slug: target.slug || '',
    summary: target.summary,
    reason,
  }, wb.onShowAnswer);
}

export function renderRefineBoxHtml(_sourceKind, id) {
  return renderRefineBoxPanelHtml(refiningTarget, id);
}

export function clearWheels() {
  activeWheels = [];
  refiningTarget = null;
  renderWheels();
}

export function renderWheels() {
  syncWheelsBook();
  const box = $('wb-wheels');
  if (!box) return;
  if (!activeWheels.length) { box.innerHTML = ''; return; }
  const who = colleagueName();
  const savedList = listSavedWheels(true);
  const savedSlugs = new Set(savedList.map((w) => w.slug));
  const hitBySlug = Object.fromEntries(savedList.map((w) => [w.slug, Number(w.hitCount || 0)]));
  const pinnedCmds = new Set((wb.manifest?.adaptations?.quickChips || []).map((c) => c.command));

  box.innerHTML = `<div class="probes-section-title"><span>现造工具与深度解答</span><button class="btn btn-secondary btn-xs" onclick="window.OBB.app.clearWheels()">收起</button></div>` +
    activeWheels.map((c) => {
      const canSolidify = c.wheelKind === 'readonly_sql' || c.wheelKind === 'formula_sheet';
      const isSaved = c.solidified || savedSlugs.has(c.slug);
      const hits = Math.max(Number(c.hitCount || 0), hitBySlug[c.slug] || 0);
      const solidifyBtn = canSolidify
        ? (isSaved
          ? `<span class="pill pill-income" style="font-size:var(--fs-2xs);white-space:nowrap;">已固化 ✓</span>`
          : `<button type="button" class="btn btn-secondary btn-xs" style="white-space:nowrap;" onclick="window.OBB.app.solidifyWheel(${esc(JSON.stringify(c.id))})" title="存进本账本，以后随时直接用">存为小工具</button>`)
        : '';
      const refineBtn = ['action_receipt', 'rejected_recovery', 'table_mapper'].includes(c.wheelKind)
        ? ''
        : `<button type="button" class="btn btn-secondary btn-xs" style="white-space:nowrap;" onclick="window.OBB.app.openRefineBar('wheel',${esc(JSON.stringify(c.id))},${esc(JSON.stringify(c.rawQuery || c.title))},${esc(JSON.stringify(c.wheelKind))},${esc(JSON.stringify(c.title))},${esc(JSON.stringify(c.slug || ''))})">换个办法</button>`;
      const promoteHtml = isSaved && hits >= 3 && !pinnedCmds.has(`/${c.slug}`)
        ? `<div style="margin-top:var(--space-2);padding:6px 10px;border-radius:var(--radius-sm);background:var(--bg-subtle);display:flex;justify-content:space-between;align-items:center;gap:var(--space-2);font-size:var(--fs-xs);">
             <span>你已用过这个工具 <strong>${hits}</strong> 次，要钉在输入框上方一键点开吗？</span>
             <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.promoteWheelToChip(${esc(JSON.stringify(c.slug))},${esc(JSON.stringify(c.title))})">固定到快捷栏</button>
           </div>`
        : '';

      let inner = '';
      if (c.wheelKind === 'formula_sheet') {
        const inputsHtml = (c.data?.inputs || []).map((inp) => `
          <label style="display:flex;flex-direction:column;gap:var(--space-1);min-width:120px;flex:1;">
            <span style="font-size:var(--fs-2xs);color:var(--text-secondary);">${esc(inp.label)}</span>
            <input type="text" inputmode="decimal" class="command-input-field num" style="padding:7px 10px;font-weight:600;border:1px solid var(--border-default);border-radius:var(--radius-sm);background:var(--bg-surface);"
              value="${esc(inputDisplayVal(inp))}"
              oninput="window.OBB.app.updateWheelInput(${esc(JSON.stringify(c.id))},${esc(JSON.stringify(inp.key))},this.value)" />
          </label>`).join('');
        inner = `
          ${c.explanation ? `<div style="font-size:var(--fs-sm);color:var(--text-secondary);margin-bottom:10px;">${esc(c.explanation)}</div>` : ''}
          ${inputsHtml ? `<div style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:var(--space-3);">${inputsHtml}</div>` : ''}
          <div id="wheel-rows-${esc(c.id)}">${renderFormulaRowsHtml(c)}</div>`;
      } else if (c.wheelKind === 'readonly_sql') {
        inner = `${c.explanation ? `<div style="font-size:var(--fs-sm);color:var(--text-secondary);">${esc(c.explanation)}</div>` : ''}${renderSqlBodyHtml(c)}`;
      } else if (c.wheelKind === 'custom_probe') {
        inner = renderProbeWheelHtml(c);
      } else if (c.wheelKind === 'table_mapper') {
        inner = renderDirtyTableBodyHtml(c);
      } else if (c.wheelKind === 'rejected_recovery') {
        inner = renderRejectedRecoveryHtml(c);
      } else if (c.wheelKind === 'offline_assist') {
        inner = `
          <div style="font-size:var(--fs-sm);color:var(--text-secondary);margin-bottom:10px;">${esc(c.explanation)}</div>
          <div style="display:flex;gap:var(--space-2);flex-wrap:wrap;">
            ${!wb.cloud?.signedIn ? `<button type="button" class="btn btn-primary btn-xs" onclick="window.OBB.app.openCloudLogin()">登录账号（开启 AI 现场定制）</button>` : ''}
            <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.askChip('家里办公占 18% 水电网能抵多少')">居家办公抵税测算</button>
            <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.askChip('贷款 30000 利率 6.5% 36个月月供多少')">贷款月供计算器</button>
            <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.askChip('成本 800 留 35% 毛利该报价多少')">报价毛利反推</button>
            <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.manual.open('expense')">手工记账</button>
          </div>`;
      } else {
        inner = `
          <div style="font-size:var(--fs-sm);color:var(--text-secondary);margin-bottom:var(--space-2);">${esc(c.explanation)}</div>
          <div style="display:flex;gap:var(--space-2);flex-wrap:wrap;">
            ${c.inputKind === 'receipt_photo' ? `<button type="button" class="btn btn-primary btn-xs" onclick="window.OBB.app.captureReceipt()">拍小票 / 选照片</button>` : ''}
            ${(c.actionButtons || []).map((b) => `<button type="button" class="btn ${esc(b.cls || 'btn-secondary')} btn-xs" onclick="${b.onclick}">${esc(b.label)}</button>`).join('')}
            ${(c.options || []).map((opt) => `<button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.askChip(${esc(JSON.stringify(opt))})">${esc(opt)}</button>`).join('')}
          </div>`;
      }

      return `
        <div class="dash-card answer-card colleague-reply is-fresh" id="wheel-${esc(c.id)}">
          <div class="dash-card-head">
            <div>
              <div class="say-who" style="margin-bottom:2px;">${icons.render('sparkles', 13)} ${esc(who)} · ${esc(c.title)} <span class="pill pill-subtle" style="font-size:var(--fs-2xs);margin-left:var(--space-1);">${esc(c.sourceBadge || '自造工具')}</span></div>
              ${c.rawQuery ? `<div class="ans-source">针对：「${esc(c.rawQuery.slice(0, 60))}${c.rawQuery.length > 60 ? '…' : ''}」</div>` : ''}
            </div>
            <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;justify-content:flex-end;">
              ${solidifyBtn}${refineBtn}
            </div>
          </div>
          ${inner}
          ${promoteHtml}
          ${renderRefineBoxHtml('wheel', c.id)}
        </div>`;
    }).join('');
}
