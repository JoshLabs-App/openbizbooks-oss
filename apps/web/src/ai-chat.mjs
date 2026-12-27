// 用途：【助手】开场白、首次见面引导、探针行动卡、非官方税包隔离提示、对话直答、紧凑待确认卡片流、1 秒改数与端侧 STT。

import { refreshPersonaInsights, renderProposalAdaptiveBanners, applyGoalFromChat, openGoalModal } from './adaptive-ui.mjs';
import { bindQueryRunner, syncAnswersBook, hydrateAnswersBook, loadSavedCommands, saveLearnedQuery, matchLearnedQuery, closeCmdPalette, showAnswer, renderAnswers, pinAnswer, clearAnswers, clearChatHistory, loadOlderChatHistory, toggleOlderChatHistory, answerArgs, toggleCmdPalette, handleCommandInputChange, handleCommandKeydown, runCmdPaletteItem, saveAnswerCommand, removeSavedCommand } from './ai-answers.mjs';
import { renderWheels, isNegationFollowUp, matchSavedWheel, runSavedWheelBySlug, trySynthesizeLocalWheel, solveUnmatchedOrRejected, recordAiTurn, getLastTurnContext, openRejectedProposalRecovery, isDirtyTablePaste, handleDirtyTableInput } from './ai-wheels.mjs';
import { renderProposalCapsuleBreakdown } from './capsule-views.mjs';
import { pickYearWarning, renderYearWarning } from './tax-year-warning.mjs';
import { appendChatExchange, clearComposerDraft } from './chat-history.mjs';
import { buildGreeting, suggestedQuestions, summaryRanges, rhythmOf, daysBetween, buildCollectionDraft, categoryQuickChoices } from './colleague.mjs';
import { renderPeaceStatusStripHtml, mountPeaceStrip, buildPendingBatchPlan, toggleRoutineExpandedState, splitPendingProposalsForFunnel, runBatchApprove, runBatchReject } from './colleague-batch.mjs';
import { openCpaHandoverModal } from './cpa-handover.mjs';
import { askMissingFirst, isGenericIntentTool, runGenericIntent, showCloudQuestion } from './cloud-intent-exec.mjs';
import { afterOwnerApprove } from './delivery-outbox.mjs';
import { tryDirectPostParsed, tryDirectPostBatch, recordApprovedProposalCard, bindPostApproveReceipt, bindLearnMerchant, bindEntryRecordedHook } from './direct-entry.mjs';
import { duplicateProbeCard, openDuplicateModal, renderSameDayProposalWarning } from './duplicate-merge.mjs';
import { tryHandleEntryFollowUp } from './entry-followup.mjs';
import { GoogleDrive } from './google-drive.mjs';
import { colleagueName, tradeBadgeLabel, industryExamples, shouldShowMeet, renderMeet, meetNext, meetToggle, meetTradeInput, meetPickTrade, finishMeet, meetLater, startMeet, meetFirstEntry, meetConnectAi, applyIndustryFromChat } from './industry-ui.mjs';
import { parseCommand, parseCommandBatch } from './quick-parse.mjs';
import { executeChatProbeCommand, executeWorkspacePreferenceCommand, renderArchivedProbesFoldHtml } from './probe-control.mjs';
import { isLocalReceiptId } from './receipt-queue.mjs';
import { isModuleSynthesisCommand, tryMatchSyncedIntent, recordIntentDistillation, recordFriction, reportUnresolvedIssue, renderAdaptiveChipsHtml, synthesizeCapsuleFromInput } from './self-evolve-ui.mjs';
import { bindVoiceCommandRunner, updateSttText, triggerNativeSTT, startCloudWhisperSTT, toggleSttLang, dismissSTT, confirmSTTAndSend, toggleHandsFreeCall, setMorningSpeechText, renderSpeakBtnHtml } from './voice.mjs';
import { renderAiCard } from './ui-ai-cards.mjs';
import { isOwnerCard, proposalToCard, renderFeed, approveOwner, bindOwnerEnv, pushNotice, matchNotSupported } from './ui-ai-owner.mjs';
import { allBooks } from './sync-bar.mjs';
import { allBooksPending, otherBookCardHtml, resolveOtherBookProposal, batchResolveOtherBookProposals } from './proposal-notify.mjs';
import { openEditPopover, closeEditPopover, saveEditPopover, onEditPopoverKindChange, bindProposalEditLearnMerchant } from './proposal-edit.mjs';
import { wb, OWNER, icons, $, esc, today, localTimeStr, uid, fmt, centsToArg, pillFor, toast, explain, persist, rpc, tool, acctName, act, switchTab, autoGrow } from './wb-state.mjs';

export {
  showAnswer, renderAnswers, pinAnswer, clearAnswers, clearChatHistory, loadOlderChatHistory, toggleOlderChatHistory, hydrateAnswersBook, answerArgs,
  toggleCmdPalette, closeCmdPalette, handleCommandInputChange, handleCommandKeydown, runCmdPaletteItem,
  saveAnswerCommand, removeSavedCommand,
  renderMeet, meetNext, meetToggle, meetTradeInput, meetPickTrade, finishMeet, meetLater, startMeet, meetFirstEntry, meetConnectAi,
  updateSttText, triggerNativeSTT, startCloudWhisperSTT, toggleSttLang, dismissSTT, confirmSTTAndSend, toggleHandsFreeCall,
  openEditPopover, closeEditPopover, saveEditPopover, onEditPopoverKindChange,
};

const SEVERITY = { action_required: 'high', warning: 'warning', info: 'info' };
const SEVERITY_RANK = { action_required: 0, warning: 1, info: 2 };
const MAX_ACTIONS = 3;
const NEW_BOOK_SUPPRESSED_PROBES = new Set(['mileage_no_recent_trips', 'sales_tax_filing_due']);

const lastOpenSeen = {};
let showAllActions = false;
let lastLearned = null;

function previousOpen(book) {
  if (book in lastOpenSeen) return lastOpenSeen[book];
  let prev = null;
  try { prev = localStorage.getItem(`obb_last_open_${book}`); localStorage.setItem(`obb_last_open_${book}`, today()); } catch { /* private mode */ }
  lastOpenSeen[book] = prev && prev < today() ? prev : null;
  return lastOpenSeen[book];
}

function bookInfo() {
  try { return rpc('book.get', { bookId: wb.book }); } catch { return null; }
}

function periodTotals(range) {
  try {
    const r = tool('query_ledger', { scope: 'transactions', group_by: 'month', ...range });
    const count = (r.groups || []).reduce((n, g) => n + (g.count || 0), 0);
    return { ...r.totals, count };
  } catch { return null; }
}

/** Owner-language action card for a kernel probe. Numbers come straight from the probe; no arithmetic here. */
export function probeCard(a) {
  const d = a.details || {};
  switch (a.probeId) {
    case 'overdue_invoices': {
      const top = (d.items || [])[0];
      const more = (d.items || []).length - 1;
      const actions = top ? [
        { label: '复制催款信息', cls: 'btn-primary', action: `window.OBB.app.copyCollectionDraft(${esc(JSON.stringify(top.docId))})` },
        { label: '收到钱了', cls: 'btn-secondary', action: `window.OBB.app.settleOverdueInvoice(${esc(JSON.stringify(top.docId))})` },
        { label: '已约好·延后7天', cls: 'btn-ghost', action: `window.OBB.app.snoozeProbe('overdue_invoices',7)` },
      ] : null;
      return {
        title: top ? `催款：${top.customerName || top.docNumber} 欠你 ${fmt(top.owingCents)}，已逾期 ${top.daysOverdue} 天` : `${d.overdueCount} 张发票逾期`,
        summary: `逾期未收合计 ${fmt(d.owingCents)}${more > 0 ? `，另有 ${more} 张未结清` : ''}。点一下直接复制礼貌催款话术发微信/短信。`,
        actions,
        button: '看欠款', action: `window.OBB.app.askChip('谁欠我钱？')`,
      };
    }
    case 'missing_receipt_audit': {
      const thr = fmt(d.thresholdCents || 10000).replace(/\.00$/, '');
      const isBulk = (d.missingCount || 0) >= 10;
      const actions = isBulk
        ? [{ label: `归档现有 ${d.missingCount} 笔旧账`, cls: 'btn-primary', action: `window.OBB.app.dismissProbe('missing_receipt_audit','ignore_existing')` }, { label: '不再提醒', cls: 'btn-secondary', action: `window.OBB.app.dismissProbe('missing_receipt_audit','mute')` }, { label: '去账本看', cls: 'btn-ghost', action: `window.OBB.app.drill('profit')` }]
        : [{ label: '去账本看', cls: 'btn-secondary', action: `window.OBB.app.drill('profit')` }, { label: `仅归档现有 ${d.missingCount} 笔`, cls: 'btn-secondary', action: `window.OBB.app.dismissProbe('missing_receipt_audit','ignore_existing')` }, { label: '不再提醒', cls: 'btn-ghost', action: `window.OBB.app.dismissProbe('missing_receipt_audit','mute')` }];
      return { title: `${d.missingCount} 笔满 ${thr} 支出缺小票照片`, summary: `合计 ${fmt(d.totalCents)}，${isBulk ? '若是以前导入的旧账可一键归档，仅提醒以后新记的支出。' : '有空顺手补拍留底，报税被查更踏实。'}`, actions, button: '去账本看', action: `window.OBB.app.drill('profit')` };
    }
    case 'pending_ai_proposals':
      return { title: `${d.pendingCount} 张卡片等你确认`, summary: `合计 ${fmt(d.totalCents)}，确认后才会入账。`, button: '去确认', action: `window.OBB.app.handleProbeAction('list_pending_proposals')` };
    case 'sales_tax_filing_due': {
      const refund = d.netPayableCents < 0;
      return {
        title: `销售税 ${d.dueDate} 截止申报，还剩 ${d.daysLeft} 天`,
        summary: `${d.periodStart} 至 ${d.periodEnd}：${refund ? `可退 ${fmt(-d.netPayableCents)}` : `应缴 ${fmt(d.netPayableCents)}`}（按季度申报估算）。`,
        button: '看税额', action: `window.OBB.app.askChip('这季要交多少税？')`,
      };
    }
    case 'duplicate_expense_suspect':
      return duplicateProbeCard(d);
    case 'ca_gst_registration_threshold':
      return { title: d.mustRegister ? '收入已超过 $30,000，需要登记 GST/HST' : '收入快到 $30,000 的 GST/HST 登记线', summary: a.summary, button: '看收入', action: `window.OBB.app.drill('profit')` };
    case 'mileage_no_recent_trips':
      return { title: '最近 14 天没有记行车里程', summary: '没记的里程就是丢掉的抵扣。', button: '记一趟', action: `window.OBB.app.handleProbeAction('propose_mileage_trip')` };
    case 'draft_payroll_runs':
      return { title: `${d.draftCount} 笔工资单草稿待发放`, summary: `合计 ${fmt(d.totalCents)}。`, button: '去处理', action: `window.OBB.app.handleProbeAction('propose_document_transition')` };
    case 'upcoming_bills_and_reminders': {
      const bills = Number(d.billCount || 0), rems = Number(d.reminderCount || 0);
      const parts = [...(bills ? [`${bills} 笔待付账单`] : []), ...(rems ? [`${rems} 条提醒`] : [])];
      const stats = [...(d.overdueCount ? [`已逾期 ${d.overdueCount} 项`] : []), ...(d.dueSoonCount ? [`7 天内到期 ${d.dueSoonCount} 项`] : [])];
      return { title: `近期账单提醒：${parts.join('、') || `${d.totalCount || 1} 项待办`}`, summary: `${stats.join('，')}${d.owingCents ? `，待付合计 ${fmt(d.owingCents)}` : ''}。点一下直接核销或查看。`, button: bills > 0 ? '看应付账单' : '去处理', action: `window.OBB.app.openRecurringModal('${bills > 0 ? 'bill' : 'recurring_entry'}')` };
    }
    case 'ungeocoded_client_addresses':
      return { title: `有 ${d.ungeocodedCount || 1} 位客户地址尚未标上地图`, summary: '一键补齐坐标后，拜访客户可顺手算里程抵税。', button: '打开客户地图', action: `window.OBB.app.openClientsMapModal()` };
    case 'project_budget_overrun':
      return { title: `项目成本预警：${d.overrunCount || 1} 个合同接近预算上限`, summary: '建议核对近期材料与分包支出，守住项目毛利。', button: '看项目合同', action: `window.OBB.app.openContractsWorkspace('list')` };
    case 'year_end_depreciation_reminder':
      return { title: '财年末将至：记得计提固定资产折旧', summary: `共 ${d.assetCount || 1} 项设备/车辆可按税局规则计提折旧抵税。`, button: '看固定资产', action: `window.OBB.app.openAssetsModal()` };
    case 'industry_auto_detected': {
      const sigs = Array.isArray(d.matchedSignals) && d.matchedSignals.length ? d.matchedSignals.join('、') : '近期同特征收支';
      return {
        title: `看账识人：看流水你像是做「${d.industryLabel || '专属行业'}」？`,
        summary: `从近期记录识别到 ${sigs}。一键切换即可配齐该行专属人话分类、常用工具与行业看板。`,
        actions: [
          { label: `切换「${d.industryLabel || '专属行业'}」模式`, cls: 'btn-primary', action: `window.OBB.app.acceptInferredIndustry(${esc(JSON.stringify(d.industry || ''))})` },
          { label: '不用了', cls: 'btn-secondary', action: `window.OBB.app.dismissInferredIndustry()` },
        ],
        button: '一键切换',
        action: `window.OBB.app.acceptInferredIndustry(${esc(JSON.stringify(d.industry || ''))})`,
      };
    }
    default:
      if (String(a.probeId || '').startsWith('custom_probe_')) {
        const slug = d.slug || String(a.probeId).replace(/^custom_probe_/, '');
        return {
          title: a.title,
          summary: a.summary,
          actions: [
            { label: '查看盯梢', cls: 'btn-secondary', action: `window.OBB.app.runSavedWheelBySlug(${esc(JSON.stringify(slug))})` },
            { label: '忽略此次', cls: 'btn-ghost', action: `window.OBB.app.dismissCustomProbe(${esc(JSON.stringify(d.auditKey || `custom_probe:${slug}`))})` },
          ],
        };
      }
      return { title: a.title, summary: a.summary, button: a.suggestedTool ? '去处理' : '', action: `window.OBB.app.handleProbeAction('${esc(a.suggestedTool || '')}')` };
  }
}

function renderSuggestions(st, rhythm, b) {
  const row = $('wb-suggestions');
  if (!row) return;
  const saved = loadSavedCommands().slice(0, 2).map((c) => c.query);
  const qs = suggestedQuestions({
    alerts: st.alerts || wb.manifest.alerts || [], cashflow: st.cashflow, rhythm: rhythm?.kind,
    invoicingEnabled: wb.manifest.tools.some((x) => x.name === 'propose_invoice'),
  });
  const merged = [...new Set([...saved, ...qs])].slice(0, 4);
  const examples = (b?.transactionCount || 0) < 5 ? industryExamples(b) : [];
  const chip = (text) => `<span class="suggestion-chip" role="button" tabindex="0" onclick="window.OBB.app.askChip(${esc(JSON.stringify(text))})">${esc(text)}</span>`;
  row.innerHTML = renderAdaptiveChipsHtml() + [...merged, ...examples].map(chip).join('');
}

export function askChip(text) {
  closeCmdPalette();
  $('wb-command-input').value = text;
  submitCommand(text);
}

bindQueryRunner(askChip);

function synthesizeOverdueAlertIfNeeded(baseAlerts, cf) {
  if (!(cf?.receivableOverdueCents > 0) || baseAlerts.some((a) => a.probeId === 'overdue_invoices')) return baseAlerts;
  try {
    const mods = rpc('module.list', { bookId: wb.book, enabledOnly: false }).modules || [];
    if (mods.some((m) => m.moduleId === 'mod-invoicing' && !m.enabled)) return baseAlerts;
    const t = today();
    const openDocs = (tool('query_ledger', { scope: 'documents', doc_type: 'invoice', open_only: true, limit: 50 }).items || [])
      .filter((it) => it.dueDate && it.dueDate < t && it.openCents > 0)
      .sort((x, y) => (y.openCents || 0) - (x.openCents || 0));
    if (!openDocs.length) return baseAlerts;
    return [...baseAlerts, {
      probeId: 'overdue_invoices', severity: 'action_required', amountCents: cf.receivableOverdueCents,
      details: {
        overdueCount: openDocs.length, owingCents: cf.receivableOverdueCents,
        items: openDocs.map((it) => ({
          docId: it.id, docNumber: it.docNumber, customerName: it.payload?.customerName || it.summary || '',
          dueDate: it.dueDate, owingCents: it.openCents, daysOverdue: Math.max(1, daysBetween(it.dueDate, t)),
        })),
      },
    }];
  } catch { return baseAlerts; }
}

function isHistoricalAlert(a, t) {
  if (a.probeId === 'duplicate_expense_suspect') return Boolean(a.details?.date && daysBetween(a.details.date, t) > 90);
  if (a.probeId === 'missing_receipt_audit') {
    const newest = a.details?.items?.[0]?.date;
    return Boolean(newest && daysBetween(newest, t) > 90);
  }
  return false;
}

function renderNonOfficialTaxpackBanner(b) {
  const host = $('wb-taxpack-banner');
  if (!host) return;
  const isNonOfficial = b?.isOfficialTaxpack === false || wb.manifest?.book?.isOfficialTaxpack === false;
  if (!isNonOfficial) { host.hidden = true; host.innerHTML = ''; return; }
  const packId = b?.activeTaxpack || wb.manifest?.book?.activeTaxpack || '自定义模板';
  host.hidden = false;
  host.innerHTML = `<div class="non-official-taxpack-banner" role="alert"><strong>非官方参考模板</strong><span>当前账本使用「${esc(packId)}」，税率与科目仅供参考；发薪与代扣税入账已锁定，正式报税请以当地税务师为准。</span></div>`;
}

function renderProbeItemHtml(a) {
  const c = probeCard(a);
  const baseBtns = c.actions
    ? c.actions.map((b) => `<button class="btn ${b.cls || 'btn-secondary'} btn-sm" onclick="${b.action}">${esc(b.label)}</button>`).join('')
    : (c.button ? `<button class="btn btn-secondary btn-sm" onclick="${c.action}">${esc(c.button)}</button>` : '');
  const hasDismiss = a.probeId === 'pending_ai_proposals' || /dismissProbe|dismissDuplicates/.test(baseBtns);
  const muteBtn = hasDismiss ? '' : `<button class="btn btn-ghost btn-sm" onclick="window.OBB.app.dismissProbe(${esc(JSON.stringify(a.probeId))},'mute')">不再提醒</button>`;
  const btns = baseBtns + muteBtn;
  return `
  <div class="probe-card${c.actions || c.bodyHtml ? ' probe-card-multi' : ''}${c.bodyHtml ? ' probe-card-stacked' : ''} severity-${SEVERITY[a.severity] || 'info'}">
    <div style="flex:1;min-width:0;width:100%;">
      <div style="font-weight:700;font-size:var(--fs-md);margin-bottom:var(--space-1);display:flex;align-items:center;gap:var(--space-2);">
        ${icons.render(a.severity === 'action_required' ? 'shield' : 'sparkles', 16)} <span>${esc(c.title)}</span>
      </div>
      <div style="font-size:var(--fs-sm);color:var(--text-secondary);line-height:1.45;">${esc(c.summary)}</div>
      ${c.bodyHtml || ''}
    </div>
    ${btns ? `<div class="probe-actions">${btns}</div>` : ''}
  </div>`;
}

export function renderGreeting(b, st, pending, allAlerts = wb.manifest.alerts || []) {
  const heroBox = $('wb-today-hero');
  if (heroBox) { heroBox.hidden = true; heroBox.innerHTML = ''; }
  if (!b) { $('wb-greeting').innerHTML = ''; return; }
  if (shouldShowMeet(b)) { renderMeet(b); renderSuggestions(st, null, b); return; }
  const t = today();
  const prev = previousOpen(wb.book);
  const ranges = summaryRanges(t);
  const rhythm = rhythmOf(t, b.fiscalYearEndMonth || 12);
  let safe = null;
  try { safe = rpc('cfo.safeToSpend', { bookId: wb.book, asOfDate: t }); } catch { /* fallback below */ }
  let quickMethodSavingsCents = 0;
  if (b.country === 'CA' && b.taxRegistered && (b.transactionCount || 0) >= 10) {
    try {
      const qm = rpc('cfo.whatIf', { bookId: wb.book, asOfDate: t, req: { scenario: 'compare_gst_quick_vs_regular' } });
      if (qm?.recommendedMethod === 'quick' && qm.eligibleUnder400kThreshold) quickMethodSavingsCents = qm.estimatedSavingsCents || 0;
    } catch { /* ignore */ }
  }
  const recentAlerts = allAlerts.filter((a) => !isHistoricalAlert(a, t));
  const matStage = wb.persona?.maturity?.stage || 'starter';
  const g = buildGreeting({
    today: t, hour: new Date().getHours(), profile: b.profile, lastOpenDate: prev,
    bookCreatedAt: b.createdAt, txCount: b.transactionCount || 0, cashflow: st.cashflow,
    alerts: recentAlerts.map((a) => ({ ...a, title: probeCard(a).title })), pendingCount: pending.length,
    lowConfidenceCount: pending.filter((p) => p.confidence < 0.8).length,
    sinceLastOpen: prev ? periodTotals({ date_from: prev, date_to: t }) : null,
    lastWeek: rhythm?.kind === 'monday' ? periodTotals(ranges.lastWeek) : null,
    lastMonth: rhythm?.kind === 'month_start' ? periodTotals(ranges.lastMonth) : null,
    fiscalYearEndMonth: b.fiscalYearEndMonth, taxRegistered: b.taxRegistered,
    mileageEnabled: wb.manifest.tools.some((x) => x.name === 'propose_mileage_trip'),
    quickMethodSavingsCents, maturityStage: matStage,
  }, fmt, { omitCashLine: true });

  const cf = st.cashflow || {};
  const safeCents = safe ? safe.safeToSpendCents : (cf.safeToSpendCents ?? cf.cashCents ?? 0);
  const cashCents = safe ? safe.cashCents : (cf.cashCents ?? 0);
  const taxResCents = safe ? safe.totalTaxReserveCents : (cf.taxSetAsideCents ?? 0);
  const cardCents = safe ? safe.creditCardOwingCents : (cf.creditCardOwingCents ?? 0);
  const pills = [
    `<span>账上现金 <strong class="num">${fmt(cashCents)}</strong></span>`,
    `<span>已预留税款 <strong class="num" style="color:var(--tax-text);">${fmt(taxResCents)}</strong></span>`,
  ];
  if (cardCents > 0) pills.push(`<span>信用卡待还 <strong class="num" style="color:var(--expense-text);">${fmt(cardCents)}</strong></span>`);
  if (cf.receivableOverdueCents > 0) pills.push(`<span style="color:var(--expense-text);">逾期未收 <strong class="num">${fmt(cf.receivableOverdueCents)}</strong></span>`);
  if (cf.projectedCash30DaysCents !== cashCents || cf.projectedCash30DaysCents < 0) {
    pills.push(`<span>30 天预计 <strong class="num">${fmt(cf.projectedCash30DaysCents)}</strong></span>`);
  }
  const breakdownRows = safe?.breakdown?.length
    ? safe.breakdown.map((ln) => `<div><span>− ${esc(ln.labelZh)}</span><span class="num" style="color:${ln.colorRole === 'expense_red' ? 'var(--expense-text)' : 'var(--tax-text)'};">${fmt(-ln.amountCents)}</span></div>`).join('')
    : `<div><span>− 信用卡与应留税款</span><span class="num">${fmt(-(cardCents + taxResCents))}</span></div>`;

  const badge = tradeBadgeLabel(b);
  setMorningSpeechText(`${g.hello} ${g.lines.join(' ')} 现在扣除税款和卡债后，可放心动用 ${fmt(safeCents)}。${g.closing}`);
  const speakBtn = renderSpeakBtnHtml('briefing', 'window.OBB.app.speakBriefing()', '听 Bibi 语音播报今日交班');
  $('wb-greeting').innerHTML = `
    <div class="say-who"><button class="say-name" onclick="window.OBB.app.startMeet()" title="改称呼、地区和行业">${icons.render('sparkles', 14)} ${esc(colleagueName(b))}</button><button class="say-trade-pill" onclick="window.OBB.app.startMeet()" title="点击按你的营生定制专属分类与看板">${esc(badge ? `专属 · ${badge}` : '定制我的行业')}</button>${speakBtn}<span class="pill pill-ai-spectrum say-brand-pill">3.0 OpenBizBooks · 你的 AI 财务助手</span></div>
    <div class="say-text"><strong>${esc(g.hello)}</strong>${g.lines.map((l) => `<div class="${l.startsWith('小知识：') ? 'say-tip' : 'say-line'}">${esc(l)}</div>`).join('')}</div>
    <div class="say-safe-box">
      <div class="say-safe-head">
        <div>
          <div class="hero-label">现在可放心动用（已扣税款与卡债）</div>
          <div class="say-safe-val num" style="color:${safeCents < 0 ? 'var(--expense-text)' : 'var(--income-text)'};">${fmt(safeCents)}</div>
        </div>
        <button class="btn btn-secondary btn-xs" onclick="window.OBB.app.drill('cash')">看明细</button>
      </div>
      <div class="say-safe-pills">${pills.join(' · ')}</div>
      <details class="hero-explain">
        <summary>怎么算出来的（已帮你留出哪些钱）</summary>
        <div class="hero-formula">
          <div><span>银行与现金余额</span><span class="num">${fmt(cashCents)}</span></div>
          ${breakdownRows}
          <div class="hero-formula-total"><span>= 现在可放心动用</span><span class="num" style="color:${safeCents < 0 ? 'var(--expense-text)' : 'var(--income-text)'};">${fmt(safeCents)}</span></div>
          <p>${esc(safe?.assumptionsZh || '已自动留出应交销售税、预估所得税/自雇税及信用卡待还额，避免年底报税时钱不够。')}</p>
        </div>
      </details>
    </div>
    ${matStage === 'veteran' && !pending.length && !recentAlerts.some((a) => a.severity === 'action_required') ? '' : `<div class="say-closing">${esc(g.closing)}</div>`}`;
  $('wb-greeting').dataset.kind = g.kind;
  renderMonthStrip(t);
  renderSuggestions({ ...st, alerts: allAlerts }, rhythm, b);
}

/** 首页辅助数字条：本月进账 / 支出 / 净利润（数字全部来自内核查询，这里只排版）。AI 同事汇报在上，数字只是旁证。 */
function renderMonthStrip(t) {
  const box = $('wb-today-hero');
  if (!box) return;
  const m = periodTotals({ date_from: `${t.slice(0, 7)}-01`, date_to: t });
  if (!m || !m.count) { box.hidden = true; box.innerHTML = ''; return; }
  const netCls = m.netCents < 0 ? 'is-expense' : 'is-income';
  box.hidden = false;
  box.innerHTML = `<button type="button" class="ui-card ui-month-strip ui-pressable" onclick="window.OBB.app.switchTab('ledger')" aria-label="本月数字，点开看账本">
    <span class="ui-month-main"><span class="ui-month-lab">本月净利润</span><span class="ui-amount is-hero ${netCls}">${esc(fmt(m.netCents, { sign: true }))}</span></span>
    <span class="ui-month-side"><span>进账 <b class="ui-amount is-income">${esc(fmt(m.incomeCents))}</b></span><span>支出 <b class="ui-amount is-expense">${esc(fmt(m.expenseCents))}</b></span></span>
  </button>`;
}

function actorLabel(actor = '') {
  if (/^owner/.test(actor)) return '你输入的';
  if (/receipt|ocr/i.test(actor)) return '小票识别';
  if (/claude|mcp|ai|agent/i.test(actor)) return 'AI 提的';
  return actor || '待确认';
}

export function renderColleague() {
  syncAnswersBook();
  refreshPersonaInsights();
  const t = today();
  $('wb-today-date').textContent = t;
  const st = tool('get_tax_and_cashflow_status', { as_of: t });
  const cf = st.cashflow;
  const pending = tool('list_pending_proposals').proposals;
  const b = bookInfo();
  renderNonOfficialTaxpackBanner(b);
  document.body?.classList?.toggle('is-empty-book', (b?.transactionCount || 0) === 0 && pending.length === 0);

  const bookAgeDays = b?.createdAt ? daysBetween(b.createdAt, t) : 99;
  const isNewBook = (b?.transactionCount || 0) === 0 || bookAgeDays < 7;
  const rawAlerts = synthesizeOverdueAlertIfNeeded([...(wb.manifest.alerts || [])], cf)
    .filter((a) => !(isNewBook && NEW_BOOK_SUPPRESSED_PROBES.has(a.probeId)));
  const sortedAlerts = rawAlerts.sort((x, y) =>
    (SEVERITY_RANK[x.severity] ?? 9) - (SEVERITY_RANK[y.severity] ?? 9) || Math.abs(y.amountCents || 0) - Math.abs(x.amountCents || 0));
  renderGreeting(b, st, pending, sortedAlerts);
  renderWheels();
  renderAnswers();

  const urgentAlerts = sortedAlerts.filter((a) => !isHistoricalAlert(a, t));
  mountPeaceStrip(renderPeaceStatusStripHtml({ cashflow: cf, salesTax: st.salesTax, pendingCount: pending.length, urgentCount: urgentAlerts.length }));
  const historicalAlerts = sortedAlerts.filter((a) => isHistoricalAlert(a, t));
  const shown = showAllActions ? urgentAlerts : urgentAlerts.slice(0, MAX_ACTIONS);
  const foldHtml = historicalAlerts.length
    ? `<details class="old-audits-fold"><summary><span>有空顺手理一下的历史旧账（${historicalAlerts.length} 项）</span></summary><div style="display:flex;flex-direction:column;gap:var(--space-2);margin-top:var(--space-2);">${historicalAlerts.map(renderProbeItemHtml).join('')}</div></details>`
    : '';
  $('wb-probes-list').innerHTML = (urgentAlerts.length
    ? shown.map(renderProbeItemHtml).join('') + (urgentAlerts.length > MAX_ACTIONS
      ? `<button class="btn btn-secondary btn-sm" style="align-self:flex-start;" onclick="window.OBB.app.toggleAllActions()">${showAllActions ? '收起' : `还有 ${urgentAlerts.length - MAX_ACTIONS} 条`}</button>` : '')
    : `<div class="probe-card is-quiet-empty severity-info"><div style="flex:1;font-size:var(--fs-sm);color:var(--text-secondary);">今天没有急着要你处理的事。</div></div>`) + foldHtml + renderArchivedProbesFoldHtml();

  const otherPending = allBooksPending().other; // P0-4 跨账本待确认（标明账本，批准写回该账本）
  const otherSimple = otherPending.filter((item) => !isOwnerCard(item) && (item.actionKind === 'post_journal' || item.actionKind === 'record_doc_payment'));
  const otherBatchBar = otherSimple.length >= 2
    ? `<div class="batch-approve-bar"><span>其它账本简单记账 <strong>${otherSimple.length}</strong> 笔</span><button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.rejectOtherBookProposals()">全部驳回</button><button type="button" class="btn btn-approve btn-xs" onclick="window.OBB.app.approveOtherBookProposals()">全部确认入账（${otherSimple.length} 笔）</button></div>`
    : '';
  const otherHtml = otherPending.length ? `<div class="m-section-label" style="margin-top:var(--space-3);">其它账本的待确认（${otherPending.length}）</div>` + otherBatchBar + otherPending.map((item) => otherBookCardHtml(item, { fmt, isOwnerCard })).join('') : '';
  $('wb-proposals-count').textContent = pending.length + otherPending.length;
  $('wb-colleague-layout')?.classList.toggle('has-pending', pending.length + otherPending.length > 0);
  const list = $('wb-proposals-list');
  const feedHtml = renderFeed();
  if (!pending.length && !otherPending.length) {
    list.innerHTML = feedHtml + `<div class="pending-empty"><div style="width:44px;height:44px;border-radius:50%;background:var(--income-bg);color:var(--income-text);display:inline-flex;align-items:center;justify-content:center;margin-bottom:var(--space-3);">${icons.render('check', 24)}</div><div style="font-weight:700;font-size:var(--fs-lg);">没有待确认的卡片</div><div style="font-size:var(--fs-sm);color:var(--text-secondary);margin-top:var(--space-1);">在下方输入、说话或拍小票记账；外部 AI 提的卡片也会出现在这里。</div></div>`;
    return;
  }
  const plan = buildPendingBatchPlan(pending, (p) => Boolean(renderSameDayProposalWarning(p)));
  const batchable = pending.filter((p) => !isOwnerCard(p)); // 改账 / 计划卡必须一张张确认，不进「全部确认」
  const batchBarHtml = !plan.collapseRoutine && batchable.length >= 2
    ? `<div class="batch-approve-bar"><span>一口气待确认 <strong>${batchable.length}</strong> 笔</span><button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.rejectAllProposals()">全部驳回</button><button type="button" class="btn btn-approve btn-xs" onclick="window.OBB.app.approveAllProposals()">${icons.render('check', 14)} 全部确认入账（${batchable.length} 笔）</button></div>`
    : '';
  list.innerHTML = feedHtml + plan.routineCardHtml + batchBarHtml + plan.visibleCards.map((p) => {
    if (isOwnerCard(p)) return renderAiCard(proposalToCard(p, { byline: `${actorLabel(p.actor)} · ${localTimeStr(p.createdAt)}`, ...ownerEnv() }));
    const editable = (p.actionKind === 'post_journal' && !p.payload?.lines) || p.actionKind === 'record_doc_payment';
    const diff = (p.ledgerDiff || []).map((d) => `<tr><td>${esc(acctName(d.code, d.name))}</td><td class="num">${fmt(d.beforeCents)}</td><td class="num" style="color:${d.deltaCents >= 0 ? 'var(--income-text)' : 'var(--expense-text)'};">${fmt(d.deltaCents, { sign: true })}</td></tr>`).join('');
    const sameDayWarn = renderSameDayProposalWarning(p);
    const hasSameDay = Boolean(sameDayWarn);
    const quickCats = p.actionKind === 'post_journal' && !p.payload?.lines && p.payload?.entryKind !== 'income'
      ? categoryQuickChoices({ ...p.payload, confidence: p.confidence }, b?.profile?.industry)
      : [];
    const quickCatHtml = quickCats.length
      ? `<div class="quick-cat-row"><span class="quick-cat-label">选分类直接入账：</span>${quickCats.map((c) => `<button type="button" class="quick-cat-chip${c.current ? ' is-current' : ''}" onclick="window.OBB.app.quickApproveCategory(${esc(JSON.stringify(p.proposalId))},${esc(JSON.stringify(c.code))},${esc(JSON.stringify(c.label))})">${esc(c.label)}</button>`).join('')}</div>`
      : '';
    const catCode = p.payload?.expenseAccount || p.payload?.revenueAccount || '';
    const payCode = p.payload?.paymentAccount || p.payload?.depositAccount || '';
    const editTap = editable ? `onclick="window.OBB.app.openEditPopover('${esc(p.proposalId)}')"` : '';
    const quoteText = p.sourceRef || p.reasoning || '';
    const rcptId = p.payload?.driveFileId;
    const rcptPill = rcptId
      ? (isLocalReceiptId(rcptId)
        ? `<button type="button" class="pill pill-subtle proposal-tap-pill" onclick="window.OBB.app.previewReceiptByDriveId(${esc(JSON.stringify(rcptId))})">${icons.render('gdrive', 12)} 小票</button>`
        : `<a class="pill pill-subtle" href="${esc(GoogleDrive.viewUrl(rcptId))}" target="_blank" rel="noopener">${icons.render('gdrive', 12)} 小票</a>`)
      : '';
    return `
      <div class="proposal-full-card proposal-compact-card" id="card-${esc(p.proposalId)}">
        <div class="proposal-header proposal-line-1">
          <div style="display:flex;align-items:center;gap:var(--space-2);flex-wrap:wrap;">
            <span class="proposal-amount-pill num ${pillFor(p.colorRole)}" ${editTap} title="点一下改金额">${fmt(p.totalCents)} ${editable ? icons.render('edit', 13) : ''}</span>
            ${p.taxCents ? (p.actionKind === 'post_journal' && p.payload?.entryKind !== 'income' && b?.taxRegistered === false
              ? `<span class="pill pill-subtle">全额入成本（小票含税 ${fmt(p.taxCents)}，未登记税号）</span>`
              : `<span class="pill pill-tax">含税 ${fmt(p.taxCents)}</span>`) : ''}
          </div>
          <div style="display:flex;align-items:center;gap:6px;font-size:var(--fs-xs);color:var(--text-tertiary);">
            <span class="pill pill-subtle">${esc(actorLabel(p.actor))}</span>
            <span>${esc(localTimeStr(p.createdAt))}</span>
          </div>
        </div>
        <div class="proposal-line-2">
          <strong class="proposal-title-inline">${esc(p.title)}</strong>
          ${catCode ? `<button type="button" class="pill pill-subtle proposal-tap-pill" ${editTap}>${esc(acctName(catCode))}</button>` : ''}
          ${payCode ? `<button type="button" class="pill pill-subtle proposal-tap-pill" ${editTap}>付款：${esc(acctName(payCode))}</button>` : ''}
          ${rcptPill}
        </div>
        ${quoteText ? `<div class="proposal-quote-line" title="${esc(p.reasoning || quoteText)}">${esc(quoteText)}</div>` : ''}
        ${renderYearWarning(pickYearWarning(p))}${renderProposalCapsuleBreakdown(p)}${renderProposalAdaptiveBanners(p, fmt)}${sameDayWarn}${quickCatHtml}
        ${diff ? `<details class="dry-run-collapsible"><summary><span>确认后账户变化</span><span class="pill pill-income" style="font-size:var(--fs-2xs);">借贷平衡</span></summary><table class="dry-run-table"><thead><tr><th>科目</th><th>现在</th><th>变化</th></tr></thead><tbody>${diff}</tbody></table></details>` : ''}
        <div class="proposal-actions-row">
          <button class="btn btn-secondary btn-sm" onclick="window.OBB.app.rejectProposal('${esc(p.proposalId)}')">${icons.render('close', 14)} ${hasSameDay ? '重记作废' : '驳回'}</button>
          <div style="display:flex;gap:6px;">
            ${editable ? `<button class="btn btn-secondary btn-sm" onclick="window.OBB.app.openEditPopover('${esc(p.proposalId)}')">改一下</button>` : ''}
            <button class="btn btn-approve btn-sm" onclick="window.OBB.app.approveProposal('${esc(p.proposalId)}')">${icons.render('check', 16)} ${hasSameDay ? '非重复入账' : '确认入账'}</button>
          </div>
        </div>
      </div>`;
  }).join('') + otherHtml;
}

export function toggleAllActions() {
  showAllActions = !showAllActions;
  renderColleague();
}

export function approveProposal(id) {
  const prop = (tool('list_pending_proposals').proposals || []).find((p) => p.proposalId === id) || null;
  if (isOwnerCard(prop)) { approveOwner(prop); afterOwnerApprove(prop); return; }
  const ok = act(() => {
    const res = tool('resolve_proposal', { proposal_id: id, decision: 'approve' });
    bindPostApproveReceipt(res);
    recordApprovedProposalCard(prop, res);
    persist();
    return true;
  }, '已入账。');
  if (ok) wb.onBibiCelebrate('已入账 ✓');
}

export function toggleRoutineBatchExpand() { toggleRoutineExpandedState(); renderColleague(); }
const routinePending = () => splitPendingProposalsForFunnel(tool('list_pending_proposals').proposals || [], (p) => Boolean(renderSameDayProposalWarning(p))).routine;
export function approveRoutineProposals() { runBatchApprove({ list: routinePending(), tool, bindPostApproveReceipt, recordApprovedProposalCard, persist, toast, emptyMsg: '当前没有常规小票待批。' }); }
export function rejectRoutineProposals() { const routine = routinePending(); if (!routine.length || window.confirm(`驳回这 ${routine.length} 笔常规小票？账本不会变化。`)) runBatchReject({ list: routine, tool, persist, toast, emptyMsg: '当前没有常规小票待批。' }); }
export function approveAllProposals() {
  const pending = tool('list_pending_proposals').proposals || [];
  const safeBatch = pending.filter((p) => !renderSameDayProposalWarning(p) && !isOwnerCard(p));
  const result = runBatchApprove({ list: safeBatch, tool, bindPostApproveReceipt, recordApprovedProposalCard, persist, toast, emptyMsg: '当前卡片含疑似同日重记提醒，请逐张核对确认。' });
  if (result && pending.length > safeBatch.length && !result.failed.length) toast(`已入账 ${result.ok.length} 笔（留 ${pending.length - safeBatch.length} 张需单独核对）。`, 'ok');
}
export function rejectAllProposals() { const batchable = (tool('list_pending_proposals').proposals || []).filter((p) => !isOwnerCard(p)); if (!batchable.length || window.confirm(`驳回这 ${batchable.length} 张待确认卡？账本不会变化。`)) runBatchReject({ list: batchable, tool, persist, toast, emptyMsg: '当前没有可批量驳回的卡片。' }); }

export function quickApproveCategory(id, code, label) {
  const prop = tool('list_pending_proposals').proposals.find((p) => p.proposalId === id);
  if (!prop) return;
  const merchant = (prop.payload?.merchant || '').trim();
  const changed = code && code !== prop.payload?.expenseAccount;
  const ok = act(() => {
    const res = tool('resolve_proposal', { proposal_id: id, decision: 'approve', override: { expenseAccount: code } });
    bindPostApproveReceipt(res);
    recordApprovedProposalCard(prop, res, { expenseAccount: code });
    persist();
    return true;
  }, `已按「${label}」入账。`);
  if (ok) wb.onBibiCelebrate('已入账 ✓');
  if (ok && changed && merchant) learnMerchant(merchant, code, label);
}

function findOpenInvoiceDoc(docId) {
  try {
    return (tool('query_ledger', { scope: 'documents', doc_type: 'invoice', open_only: true, limit: 100 }).items || []).find((it) => it.id === docId);
  } catch { return null; }
}

export function copyCollectionDraft(docId, lang = 'zh') {
  const doc = findOpenInvoiceDoc(docId);
  if (!doc) { toast('未找到这张待收发票，可能刚刚已结清。', 'info'); return; }
  const t = today(), b = bookInfo();
  const draft = buildCollectionDraft({
    docId: doc.id, docNumber: doc.docNumber, customerName: doc.payload?.customerName || doc.summary || '',
    dueDate: doc.dueDate, owingCents: doc.openCents, daysOverdue: doc.dueDate ? Math.max(1, daysBetween(doc.dueDate, t)) : 0,
  }, { bookName: b?.name, ownerName: b?.profile?.ownerName }, fmt);
  const text = lang === 'en' ? draft.en : draft.zh;
  const altBtn = `<button class="btn btn-secondary btn-xs" style="margin-left:var(--space-2);" onclick="window.OBB.app.copyCollectionDraft(${esc(JSON.stringify(docId))},'${lang === 'en' ? 'zh' : 'en'}')">${lang === 'en' ? '切中文版' : '复制英文版'}</button>`;
  const done = () => toast(`已复制催款话术 ✓ 可直接粘贴发微信/短信 ${altBtn}`, 'ok');
  if (navigator.clipboard?.writeText) { navigator.clipboard.writeText(text).then(done, () => toast(esc(text), 'info')); return; }
  const ta = document.createElement('textarea');
  ta.value = text; document.body.appendChild(ta); ta.select();
  try { document.execCommand('copy'); done(); } catch { toast(esc(text), 'info'); }
  ta.remove();
}

export function settleOverdueInvoice(docId) {
  const doc = findOpenInvoiceDoc(docId);
  if (!doc) { wb.manual.open('income'); return; }
  wb.manual.open('income', { invoiceId: doc.id, amount: centsToArg(doc.openCents), customer: doc.payload?.customerName || '' });
}

export function rejectProposal(id) {
  const snap = (tool('list_pending_proposals').proposals || []).find((p) => p.proposalId === id) || null;
  recordFriction('proposal_rejected', id, snap ? { tool: snap.toolName, title: snap.title } : {});
  act(() => { tool('resolve_proposal', { proposal_id: id, decision: 'reject', reason: '老板驳回' }); persist(); },
    `已驳回，账本没有变化。 <button class="btn btn-secondary btn-xs" style="margin-left:var(--space-2);" onclick="window.OBB.app.reopenRejectedProposal(${esc(JSON.stringify(id))})">撤销驳回</button>`);
  if (snap) openRejectedProposalRecovery(snap);
}

export function approveOtherBookProposal(bookId, proposalId) { act(() => { resolveOtherBookProposal(bookId, proposalId, 'approve'); return true; }, '已入账到那本账。'); }
export function rejectOtherBookProposal(bookId, proposalId) { act(() => { resolveOtherBookProposal(bookId, proposalId, 'reject'); return true; }, '已驳回，账本没有变化。'); }
export function approveOtherBookProposals() { batchResolveOtherBookProposals(allBooksPending().other, 'approve', { isOwnerCard }); }
export function rejectOtherBookProposals() { batchResolveOtherBookProposals(allBooksPending().other, 'reject', { isOwnerCard }); }
export function dismissCustomProbe(auditKey) {
  act(() => { rpc('audit.dismiss', { bookId: wb.book, auditKey, reason: '老板知悉忽略', deviceId: 'web', now: new Date().toISOString() }); persist(); }, '已忽略本条提醒（可在工具箱随时管理盯梢）。');
}

/** Owner corrected a category or payment account: remember it for this merchant, with a one-tap undo (D-32 / D-43). */
export function learnMerchant(merchant, code, label, paymentAccount) {
  try {
    const prior = rpc('merchant.matchRule', { bookId: wb.book, merchant }).rule;
    const norm = (x) => String(x || '').trim().replace(/\s+/g, ' ').toLowerCase();
    const exact = prior && norm(prior.merchantPattern) === norm(merchant) ? prior : null;
    const ruleArgs = { merchant, expense_account: code };
    if (paymentAccount) ruleArgs.payment_account = paymentAccount;
    else if (exact?.paymentAccountId) ruleArgs.payment_account = exact.paymentAccountId;
    tool('manage_merchant_rule', ruleArgs);
    persist();
    lastLearned = { merchant, prior: exact };
    const paySuffix = paymentAccount ? `（${esc(acctName(paymentAccount))}）` : '';
    toast(`记住了：以后「${esc(merchant)}」都记成「${esc(label)}」${paySuffix} ✓ <button class="btn btn-secondary btn-xs" style="margin-left:var(--space-2);" onclick="window.OBB.app.undoLearn()">撤销</button>`, 'ok');
  } catch (e) { toast(explain(e), 'error'); }
}

export function undoLearn() {
  if (!lastLearned) return;
  const { merchant, prior } = lastLearned;
  lastLearned = null;
  try {
    if (prior) rpc('merchant.upsertRule', {
      bookId: wb.book, merchantPattern: prior.merchantPattern, expenseAccount: prior.expenseAccountId,
      paymentAccount: prior.paymentAccountId || undefined, defaultTaxCode: prior.defaultTaxCode || '', verified: prior.verified,
    });
    else rpc('merchant.deleteRule', { bookId: wb.book, merchantPattern: merchant });
    persist();
    toast(prior ? `好，不改了。以后「${esc(merchant)}」还是按原来的分类记。` : `好，不记了。这一笔已经按你选的分类入账，以后「${esc(merchant)}」还是让我先猜。`, 'info');
  } catch (e) { toast(explain(e), 'error'); }
}

function resetComposer() {
  const input = $('wb-command-input');
  if (input) { input.value = ''; autoGrow(input); }
  clearComposerDraft(wb.book);
}

export function submitCommand(text) {
  const input = $('wb-command-input');
  const rawText = String(text ?? input.value ?? '');
  const trimmed = rawText.trim();
  closeCmdPalette();
  if (trimmed && tryHandleEntryFollowUp(trimmed)) return;
  if (trimmed && isNegationFollowUp(trimmed)) {
    const prevCtx = getLastTurnContext();
    reportUnresolvedIssue('negation_followup', trimmed);
    wb.onBibiAsyncStart('正在重新核对…');
    Promise.resolve(solveUnmatchedOrRejected(trimmed, { mode: 'rejected_previous', summary: prevCtx?.summary || '上一条回复不符合预期', rawQuery: prevCtx?.rawQuery || '', reason: trimmed }, showAnswer))
      .finally(() => wb.onBibiAsyncEnd());
    return;
  }
  if (trimmed && isDirtyTablePaste(rawText)) { handleDirtyTableInput(rawText); return; }
  const savedWheel = trimmed ? matchSavedWheel(trimmed) : null;
  if (savedWheel && runSavedWheelBySlug(savedWheel.slug, trimmed)) return;
  if (isModuleSynthesisCommand(rawText)) {
    resetComposer();
    switchTab('toolbox');
    const sp = $('wb-synth-prompt');
    if (sp) sp.value = trimmed;
    synthesizeCapsuleFromInput(trimmed);
    return;
  }
  const parseOpts = { today: today(), mileageEnabled: true, invoicingEnabled: true };
  const batch = parseCommandBatch(rawText, parseOpts);
  if (batch) {
    const res = tryDirectPostBatch(batch, rawText);
    if (res.mode !== 'deduplicated') {
      resetComposer();
      recordAiTurn(trimmed, 'batch_proposals', `连报 ${batch.length} 笔`);
      switchTab('colleague');
    }
    return res;
  }
  const syncedRule = tryMatchSyncedIntent(rawText);
  if (syncedRule?.tool) {
    if (syncedRule.tool === 'manage_probe_alert') { executeChatProbeCommand(syncedRule.args || {}, trimmed); return; }
    if (syncedRule.tool === 'manage_workspace_preference') { executeWorkspacePreferenceCommand(syncedRule.args || {}, trimmed); return; }
    if (!syncedRule.tool.startsWith('propose_')) {
      showAnswer({ tool: syncedRule.tool, args: syncedRule.args || {}, summary: trimmed }, `你问：「${trimmed}」`, trimmed);
      return;
    }
    act(() => {
      wb.ensureToolCapsuleReady?.(syncedRule.tool);
      const staged = rpc('tools.call', {
        bookId: wb.book, name: syncedRule.tool,
        arguments: { idempotency_key: uid(), source_ref: trimmed, reasoning: `按你常用的说法「${trimmed}」生成`, ...(syncedRule.args || {}) },
        callerOrigin: OWNER, capsules: wb.capsules, now: new Date().toISOString(), deviceId: 'web',
      });
      appendChatExchange({ bookId: wb.book, userText: trimmed, aiText: '已按常用说法生成待确认卡片，核对无误点「确认入账」即可 ✓', kind: 'proposal_staged', proposalId: staged?.proposalId || null });
      persist();
      resetComposer();
    }, '已生成待确认卡片，确认后入账。');
    switchTab('colleague');
    return;
  }
  if (trimmed && trySynthesizeLocalWheel(trimmed, today())) {
    solveUnmatchedOrRejected(trimmed, null, showAnswer);
    return;
  }
  const learned = matchLearnedQuery(rawText);
  if (learned && !learned.tool.startsWith('propose_')) {
    showAnswer(learned, `你问：「${trimmed}」`, trimmed);
    return;
  }
  const parsed = parseCommand(rawText, parseOpts);
  if (parsed.error) {
    if (trimmed) { recordFriction('l0_miss', trimmed); aiFallback(trimmed); return; }
    toast(esc(parsed.error), 'error');
    return;
  }
  if (parsed.tool === 'manage_probe_alert') { executeChatProbeCommand(parsed.args || {}, trimmed); return; }
  if (parsed.tool === 'manage_workspace_preference') { executeWorkspacePreferenceCommand(parsed.args || {}, trimmed); return; }
  if (parsed.tool === 'open_industry_meet') { resetComposer(); startMeet(); return; }
  if (parsed.tool === 'apply_industry_pack') {
    resetComposer();
    try { applyIndustryFromChat(parsed.args.trade_text, showAnswer); } catch (e) { toast(explain(e), 'error'); }
    return;
  }
  if (parsed.tool === 'open_goal_modal') { resetComposer(); openGoalModal(parsed.args?.kind || 'annual_profit'); return; }
  if (parsed.tool === 'upsert_owner_goal') { resetComposer(); applyGoalFromChat(parsed.args || {}, trimmed); return; }
  if (parsed.tool === 'open_cpa_handover') { resetComposer(); openCpaHandoverModal(); return; }
  if (parsed.tool === 'review_duplicate_expenses') {
    resetComposer();
    const firstDup = (wb.manifest?.alerts || []).find((a) => a.probeId === 'duplicate_expense_suspect');
    if (!firstDup) {
      appendChatExchange({ bookId: wb.book, userText: trimmed, aiText: '目前没有发现疑似重复的支出 ✓', kind: 'system_reply' });
      wb.onRenderAll?.();
      toast('目前没有发现疑似重复的支出。', 'ok');
      return;
    }
    openDuplicateModal(firstDup.details.date, firstDup.details.totalCents);
    return;
  }
  if (!parsed.tool.startsWith('propose_')) { showAnswer(parsed, `你问：「${trimmed}」`, trimmed); return; }
  const res = tryDirectPostParsed(parsed, trimmed, { source: 'l0_single' });
  if (res.mode !== 'error') resetComposer();
  if (res.mode === 'direct' || res.mode === 'pending') {
    recordAiTurn(trimmed, parsed.tool, parsed.summary);
    switchTab('colleague');
  }
  return res;
}

let lastUnparsedRaw = '';

/** AI 没能自动记账（离线 / 看不懂）时降级：打开同一张手动填表，并把能解析的金额、商家、日期、原话带进去，已输入内容不丢。 */
export function openManualFromText(raw = lastUnparsedRaw) {
  let args = {};
  try { args = parseCommand(String(raw || ''), { today: today() })?.args || {}; } catch { /* 解析失败就只带原话 */ }
  const income = /^propose_income/.test(String(parseCommand(String(raw || ''), { today: today() })?.tool || ''));
  window.OBB?.manual?.open?.(income ? 'income' : 'expense', {
    amount: args.amount, merchant: args.merchant, customer: args.customer, date: args.date,
    memo: args.memo || String(raw || '').trim(),
  });
}

export async function aiFallback(raw) {
  wb.onBibiAsyncStart('正在核对…');
  try {
    if (wb.cloud?.signedIn && navigator.onLine) {
      try {
        const dynDir = (wb.manifest?.tools || []).filter((t) => t.origin !== 'core');
        const activeAlerts = (wb.manifest?.alerts || []).slice(0, 6).map((a) => ({ probeId: a.probeId, count: a.details?.missingCount ?? a.details?.count ?? 1 }));
        const lastTurn = getLastTurnContext();
        const recentContext = lastTurn ? { lastMode: lastTurn.mode, lastSummary: String(lastTurn.summary || '').slice(0, 120) } : null;
        const intent = await wb.cloud.intent(raw, today(), dynDir, activeAlerts, recentContext);
        if (intent?.tool) {
          if (!isGenericIntentTool(intent.tool) && askMissingFirst(intent, raw)) return;
          if (isGenericIntentTool(intent.tool)) {
            if (runGenericIntent(intent, raw)) { recordIntentDistillation(raw, intent.tool, intent.args || {}); recordAiTurn(raw, intent.tool, raw); }
            return;
          } else if (intent.tool === 'manage_probe_alert' || intent.tool === 'manage_workspace_preference') {
            (intent.tool === 'manage_probe_alert' ? executeChatProbeCommand : executeWorkspacePreferenceCommand)(intent.args || {}, raw);
            recordIntentDistillation(raw, intent.tool, intent.args || {});
            return;
          }
          if (!intent.tool.startsWith('propose_')) {
            if (intent.tool === 'query_ledger' || intent.tool === 'get_tax_and_cashflow_status') {
              const resolved = { tool: intent.tool, args: intent.args || {}, summary: `理解：${raw}` };
              saveLearnedQuery(raw, resolved);
              recordIntentDistillation(raw, intent.tool, intent.args || {});
              showAnswer(resolved, `你问：「${raw}」`, raw);
              return;
            }
          } else {
            const ok = act(() => {
              wb.ensureToolCapsuleReady?.(intent.tool);
              const staged = rpc('tools.call', {
                bookId: wb.book, name: intent.tool,
                arguments: { idempotency_key: uid(), source_ref: raw, reasoning: `按你的输入「${raw}」生成`, ...(intent.args || {}), dry_run: false },
                callerOrigin: OWNER, capsules: wb.capsules, now: new Date().toISOString(), deviceId: 'web',
              });
              appendChatExchange({ bookId: wb.book, userText: raw, aiText: '已为你生成待确认卡片，核对无误点「确认入账」即可 ✓', kind: 'proposal_staged', proposalId: staged?.proposalId || null });
              persist();
              resetComposer();
              return true;
            }, '已生成待确认卡片，确认后入账。');
            if (ok) recordIntentDistillation(raw, intent.tool, intent.args || {});
            recordAiTurn(raw, intent.tool, raw);
            switchTab('colleague');
            return;
          }
        } else if (showCloudQuestion(raw, intent)) {
          recordFriction('cloud_asked', raw.trim(), { reason: intent?.reason || '' });
          return;
        } else {
          recordFriction('capability_gap', raw.trim(), { question: intent?.question || '' });
        }
      } catch (e) {
        if (e?.code === 'AI_RATE_LIMITED' || e?.status === 429) {
          // 今日 AI 额度用完：明说，不静默退回容易出错的离线路径；原话带进手动填表，由老板确认后再记
          lastUnparsedRaw = raw;
          appendChatExchange({ bookId: wb.book, userText: raw, aiText: '今天的 AI 额度用完了，我先不猜、也不替你记。你的原话已带进手动填表，核对金额和科目后再保存就行；明天额度恢复后我再帮你。', kind: 'system_reply' });
          pushNotice('quota');
          toast('今天的 AI 额度用完了，<button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.openManualFromText()">打开手动填表（已带入原话）</button>', 'info');
          return;
        }
        /* 其它错误：交给下面的第一性原理求解器 */
      }
    }
    let showedAnswer = false;
    await solveUnmatchedOrRejected(raw, null, (p, src, q) => { showedAnswer = true; showAnswer(p, src, q); });
    if (!showedAnswer) {
      lastUnparsedRaw = raw;
      const unsupported = matchNotSupported(raw, wb.manifest);
      if (unsupported) {
        appendChatExchange({ bookId: wb.book, userText: raw, aiText: `${unsupported.replace(/老板/g, '你')}。我不会假装办成。`, kind: 'system_reply' });
        pushNotice('unsupported', { sentence: unsupported });
        switchTab('colleague');
        return;
      }
      const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
      appendChatExchange({ bookId: wb.book, userText: raw, aiText: `${offline ? '现在没有网络，我先不猜。' : '这句我没完全看懂，不敢乱记。'}你写的内容已经带进手动填表，补全后保存就行。`, kind: 'system_reply' });
      wb.onRenderAll?.();
      toast('没能自动记账，<button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.openManualFromText()">打开手动填表（已带入原话）</button>', 'info');
    }
  } finally {
    wb.onBibiAsyncEnd();
  }
}

export function handleProbeAction(t) {
  if (t === 'list_pending_proposals') { switchTab('colleague'); $('wb-proposals-list').scrollIntoView({ behavior: 'smooth' }); }
  else if (t === 'propose_mileage_trip') { $('wb-command-input').value = '开车  公里 '; $('wb-command-input').focus(); }
  else switchTab('ledger');
}

const ownerEnv = () => { const l = allBooks(); return { multiBook: l.length > 1, bookName: l.find((x) => x.bookId === wb.book)?.name || '' }; };
bindOwnerEnv(ownerEnv);
bindLearnMerchant(learnMerchant);
bindProposalEditLearnMerchant(learnMerchant);
bindEntryRecordedHook(recordAiTurn);
bindVoiceCommandRunner(submitCommand);
