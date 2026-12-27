// 用途：AI 财务同事首屏心安状态带、常规小票聚合批审漏斗（消除审批债）与对外提醒防撞辅助。

import { wb, $, esc, fmt, acctName, icons } from './wb-state.mjs';
import { runBatchResolve } from './trust-policy.mjs';

export const ROUTINE_MAX_CENTS = 20_000; // $200.00
export const ROUTINE_MIN_CONFIDENCE = 0.85;
export const ROUTINE_COLLAPSE_THRESHOLD = 3;

let routineExpanded = false;

export function isRoutineExpanded() {
  return routineExpanded;
}

export function toggleRoutineExpandedState() {
  routineExpanded = !routineExpanded;
  return routineExpanded;
}

export function resetRoutineExpandedState() {
  routineExpanded = false;
}

/**
 * Pure deterministic partition of pending proposals:
 * - routine: standard post_journal expenses/incomes <= $200, high confidence >= 0.85, no duplicate or amount anomaly
 * - needsReview: everything else (large amounts, low confidence, duplicate warnings, anomalies, invoices/payroll/locks)
 */
export function splitPendingProposalsForFunnel(pending = [], hasSameDayWarningFn = () => false) {
  const routine = [];
  const needsReview = [];
  for (const p of pending) {
    const isStandardJournal = p.actionKind === 'post_journal' && !p.payload?.lines;
    const confidence = typeof p.confidence === 'number' ? p.confidence : 0.9;
    const absCents = Math.abs(Math.trunc(Number(p.totalCents || 0)));
    const hasWarn = Boolean(hasSameDayWarningFn(p)) || Boolean(p.payload?.amountAnomaly);
    if (isStandardJournal && !hasWarn && confidence >= ROUTINE_MIN_CONFIDENCE && absCents > 0 && absCents <= ROUTINE_MAX_CENTS) {
      routine.push(p);
    } else {
      needsReview.push(p);
    }
  }
  return { routine, needsReview };
}

/**
 * Single-line Peace-of-Mind status bar on top of 「此刻」; 1-tap opens full JoshMoney 「总览」 dashboard.
 */
export function renderPeaceStatusStripHtml({ cashflow, salesTax, pendingCount = 0, urgentCount = 0 }) {
  const cashCents = Number(cashflow?.cashCents ?? 0);
  const netTax = Number(salesTax?.netPayableCents ?? 0);
  const actionCount = pendingCount + urgentCount;
  const calm = actionCount === 0 && cashCents >= 0;
  const statusTone = cashCents < 0 ? 'is-warn' : calm ? 'is-calm' : 'is-todo';
  const taxText = netTax > 0 ? `税款预留 ${fmt(netTax)}` : '税额已清';
  const badgeText = actionCount > 0 ? `待定夺 ${actionCount}` : '今日安心';

  return `
    <div class="obb-peace-strip ${statusTone}" id="obb-peace-strip" role="region" aria-label="资金心安状态带">
      <div class="obb-peace-left">
        <span class="obb-peace-dot" aria-hidden="true"></span>
        <span class="obb-peace-main">可用 <strong class="num">${esc(fmt(cashCents))}</strong></span>
        <span class="obb-peace-sep" aria-hidden="true">·</span>
        <span class="obb-peace-sub">${esc(taxText)}</span>
      </div>
      <div class="obb-peace-right">
        <span class="pill ${actionCount > 0 ? 'pill-tax' : 'pill-income'} obb-peace-badge">${esc(badgeText)}</span>
        <button type="button" class="obb-peace-overview-btn" onclick="window.OBB.app.switchTab('overview')" title="查看完整经营总览">总览 ›</button>
      </div>
    </div>`;
}

/**
 * Collapses >= 3 safe routine receipts into a single 1-tap batch approval card to prevent approval fatigue.
 */
export function renderRoutineAggregateCardHtml(routine, { expanded = routineExpanded } = {}) {
  if (!Array.isArray(routine) || routine.length < ROUTINE_COLLAPSE_THRESHOLD) return '';
  let totalCents = 0;
  const byCat = new Map();
  for (const p of routine) {
    const cents = Math.trunc(Number(p.totalCents || 0));
    totalCents += cents;
    const code = p.payload?.expenseAccount || p.payload?.revenueAccount || '';
    const label = code ? acctName(code) : '常规记账';
    const cur = byCat.get(label) || { count: 0, cents: 0 };
    cur.count += 1;
    cur.cents += cents;
    byCat.set(label, cur);
  }
  const summaryChips = [...byCat.entries()]
    .sort((a, b) => b[1].cents - a[1].cents)
    .slice(0, 4)
    .map(([label, stat]) => `<span class="pill pill-subtle">${esc(label)} ${stat.count} 笔 · <span class="num">${esc(fmt(stat.cents))}</span></span>`)
    .join('');

  return `
    <div class="obb-routine-batch-card" id="obb-routine-batch-card">
      <div class="obb-routine-batch-head">
        <div>
          <div class="obb-routine-batch-title">常规小票聚合 · ${routine.length} 笔</div>
          <div class="obb-routine-batch-sub">均 ≤ $200、已核验无重记与反常，核对总额后一键入账</div>
        </div>
        <span class="proposal-amount-pill num pill-expense">${esc(fmt(totalCents))}</span>
      </div>
      <div class="obb-routine-batch-chips">${summaryChips}</div>
      <div class="obb-routine-batch-actions">
        <button type="button" class="btn btn-secondary btn-sm" onclick="window.OBB.app.toggleRoutineBatchExpand()">${expanded ? '收起逐笔明细' : `展开抽查 (${routine.length})`}</button>
        <button type="button" class="btn btn-secondary btn-sm" onclick="window.OBB.app.rejectRoutineProposals()">全部驳回</button>
        <button type="button" class="btn btn-approve btn-sm" onclick="window.OBB.app.approveRoutineProposals()">${icons.render('check', 15)} 一键全批入账（${routine.length} 笔）</button>
      </div>
    </div>`;
}

export function mountPeaceStrip(html) {
  const host = $('wb-peace-strip');
  if (host) host.innerHTML = html || '';
}

export function buildPendingBatchPlan(pending, hasSameDayWarningFn) {
  const { routine, needsReview } = splitPendingProposalsForFunnel(pending, hasSameDayWarningFn);
  const collapseRoutine = routine.length >= ROUTINE_COLLAPSE_THRESHOLD;
  const visibleCards = collapseRoutine && !routineExpanded ? needsReview : [...needsReview, ...routine];
  const routineCardHtml = collapseRoutine ? renderRoutineAggregateCardHtml(routine, { expanded: routineExpanded }) : '';
  return { routine, needsReview, collapseRoutine, visibleCards, routineCardHtml };
}

/** P1 批量批准：逐笔执行逐笔回执，部分失败不回滚已入账的，失败原因逐笔列出。 */
export function runBatchApprove({ list, tool, bindPostApproveReceipt, recordApprovedProposalCard, persist, toast, emptyMsg }) {
  if (!list.length) { toast(emptyMsg, 'info'); return null; }
  const result = runBatchResolve(list, (p) => {
    const r = tool('resolve_proposal', { proposal_id: p.proposalId, decision: 'approve' });
    bindPostApproveReceipt(r);
    recordApprovedProposalCard(p, r);
    return r;
  });
  persist();
  wb.onRenderAll();
  if (result.failed.length) {
    const lines = result.failed.map((f) => `「${f.item.title || f.item.proposalId}」${f.error}`).join('；');
    toast(`已入账 ${result.ok.length} 笔，${result.failed.length} 笔没成功（已入账的不受影响）：${lines}`, 'error');
  } else {
    toast(`已一键入账 ${result.ok.length} 笔。`, 'ok');
    wb.onBibiCelebrate(`已入账 ${result.ok.length} 笔 ✓`);
  }
  return result;
}

/** P1 批量驳回：同上，逐笔回执、部分失败明确列出。 */
export function runBatchReject({ list, tool, persist, toast, emptyMsg }) {
  if (!list.length) { toast(emptyMsg, 'info'); return null; }
  const result = runBatchResolve(list, (p) => tool('resolve_proposal', { proposal_id: p.proposalId, decision: 'reject' }));
  persist();
  wb.onRenderAll();
  if (result.failed.length) {
    const lines = result.failed.map((f) => `「${f.item.title || f.item.proposalId}」${f.error}`).join('；');
    toast(`已驳回 ${result.ok.length} 笔，${result.failed.length} 笔没成功：${lines}`, 'error');
  } else {
    toast(`已驳回 ${result.ok.length} 笔，账本没有变化。`, 'ok');
  }
  return result;
}

export function currentBookId() {
  return wb.book;
}
