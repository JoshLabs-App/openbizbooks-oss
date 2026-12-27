// 用途：P1 信任策略确认引擎（纯判定，无 DOM/网络依赖，可单测）。
// 红线：自动入账只发生在老板预先设定的额度内、且只对普通支出/新收入分录；
// 工资、税务、删除、对外发送、设置变更、跨账本等永远人工，策略也放宽不了。
// 金额只认内核提案卡的确定性 totalCents，绝不信模型自报；未知/异常一律降级人工。

export const TRUST_HARD_PER_TX_CENTS = 100_000; // 单笔硬上限 $1,000（策略只能调低）
export const TRUST_HARD_DAILY_CENTS = 500_000; // 每日硬上限 $5,000（按每条规则计）
export const TRUST_MIN_CONFIDENCE = 0.85;

// 只有这两类普通分录才可能自动入账；其余工具一律人工（白名单，不是黑名单）。
export const AUTO_ELIGIBLE_TOOLS = new Set(['propose_expense', 'propose_income_or_payment']);

// 永不自动的类别（硬编码，策略不可放宽）：发薪/员工、税务、删除/作废、对外发送、
// 设置/策略变更、跨账本、计划、单据、自定义分录、改账、导入等。
export const NEVER_AUTO_TOOLS = new Set([
  'propose_pay_run', 'propose_employee', 'prepare_tax_return', 'propose_taxpack',
  'void_entry', 'restore_entry', 'amend_entry', 'bulk_recategorize', 'merge_duplicates',
  'deliver_document', 'create_cpa_link', 'export_cpa_pack', 'mark_delivery',
  'manage_workspace_preference', 'manage_merchant_rule', 'manage_probe_alert', 'manage_book',
  'close_period', 'propose_module_toggle', 'transfer_between_books', 'undo_book_transfer',
  'propose_expense_in_book', 'propose_plan', 'propose_invoice', 'propose_recurring_or_bill',
  'propose_document_transition', 'amend_document', 'propose_custom_journal', 'settle_customer_payment',
  'import_bank_statement', 'manage_contact', 'create_reminder', 'set_goal', 'attach_receipt',
  'propose_fixed_asset', 'propose_project', 'resolve_proposal',
]);

// 报税敏感科目 + 工资科目：永远人工（与 Bibi 自动保存、邮件围栏同一口径，再加工资 9060）。
export const TRUST_SENSITIVE_ACCOUNTS = new Set(['8523', '9200', '9281', '9945', '9060']);

export function normalizeMerchantKey(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, ' ')
    .trim()
    .slice(0, 64);
}

/** 提案卡 → 判定所需的确定性字段（商家/科目只在卡上能确定提取时才有）。 */
export function cardTrustFacts(card = {}) {
  const p = card.payload || {};
  const tool = card.toolName || card.tool || '';
  const category = tool === 'propose_expense' ? 'expense' : tool === 'propose_income_or_payment' ? 'income' : 'other';
  const merchant = String(p.merchant || p.customer || p.customerOrSource || p.customer_or_source || '').trim();
  const accountCode = String(p.expenseAccount || p.revenueAccount || '').trim();
  return {
    tool,
    category,
    actionKind: card.actionKind || '',
    amountCents: Math.trunc(Number(card.totalCents ?? card.amountCents ?? 0)),
    currency: String(card.currency || '').trim().toUpperCase(),
    merchant,
    merchantNorm: normalizeMerchantKey(merchant),
    accountCode,
    confidence: typeof card.confidence === 'number' ? card.confidence : null,
    date: String(p.date || p.paymentDate || '').slice(0, 10),
    bookKind: String(p.bookKind || 'operating'),
    hasLines: Array.isArray(p.lines) && p.lines.length > 0,
    duplicateSuspect: Number(p.sameDayMatchCount || 0) > 0 || (Array.isArray(p.sameDayMatches) && p.sameDayMatches.length > 0),
    amountAnomaly: Boolean(p.amountAnomaly),
    warnings: Array.isArray(card.warnings) ? card.warnings : [],
  };
}

function ruleSpecificity(rule) {
  return (rule.merchantNorm ? 2 : 0) + (rule.accountCode ? 1 : 0);
}

function ruleMatches(rule, facts, sourceKey) {
  if (rule.sourceKey !== sourceKey && rule.sourceKey !== '*') return false;
  if (rule.category !== 'any' && rule.category !== facts.category) return false;
  if (rule.merchantNorm && rule.merchantNorm !== facts.merchantNorm) return false;
  if (rule.accountCode && rule.accountCode !== facts.accountCode) return false;
  return true;
}

/**
 * 分级判定。policy = { version, rules: [...] }（无规则 = 零自动额度，默认全人工）。
 * usageByRule = { [ruleId]: 今日已自动入账分 }（云端审计 + 本机待回报队列）。
 * 返回 { decision: 'auto'|'manual', reason, ruleId?, policyVersion, facts }。
 */
export function evaluateTrustPolicy({ policy = null, usageByRule = {}, card = {}, sourceKey = '', bookCurrency = '', today = '' } = {}) {
  const facts = cardTrustFacts(card);
  const version = Number(policy?.version || 0);
  const manual = (reason, ruleId = null) => ({ decision: 'manual', reason, ruleId, policyVersion: version, facts });

  if (!sourceKey) return manual('unknown_source');
  // 永不自动硬线：工资/税务/删除/对外发送/改设置（含改这个开关本身）/跨账本，directPost 也放宽不了。
  if (NEVER_AUTO_TOOLS.has(facts.tool)) return manual('never_auto_category');
  const direct = policy?.directPost === true;
  if (!direct && !AUTO_ELIGIBLE_TOOLS.has(facts.tool)) return manual('never_auto_category');
  if (!direct && facts.actionKind !== 'post_journal') return manual('never_auto_category');
  if (!direct && facts.hasLines) return manual('custom_journal');
  if (!direct && facts.bookKind !== 'operating') return manual('balance_sheet_entry');
  if (!Number.isFinite(facts.amountCents) || facts.amountCents <= 0) return manual('unknown_amount');
  if (!direct && facts.amountCents > TRUST_HARD_PER_TX_CENTS) return manual('over_hard_cap');
  const bookCur = String(bookCurrency || '').trim().toUpperCase();
  if (!facts.currency || !bookCur || facts.currency !== bookCur) return manual('currency_mismatch');
  if (TRUST_SENSITIVE_ACCOUNTS.has(facts.accountCode)) return manual('sensitive_account');
  const acctNum = Number(facts.accountCode);
  if (facts.category === 'expense' && (!Number.isFinite(acctNum) || acctNum < 5000)) return manual('sensitive_account');
  if (facts.category === 'income' && (!Number.isFinite(acctNum) || acctNum < 4000 || acctNum >= 5000)) return manual('sensitive_account');
  if (!direct && facts.duplicateSuspect) return manual('duplicate_suspect');
  if (!direct && facts.amountAnomaly) return manual('amount_anomaly');
  if (!direct && facts.warnings.length) return manual('card_warning');
  if (!direct && facts.confidence !== null && facts.confidence < TRUST_MIN_CONFIDENCE) return manual('low_confidence');
  if (!direct && today && facts.date) {
    if (facts.date > today) return manual('future_date');
    const ageDays = Math.round((Date.parse(today) - Date.parse(facts.date)) / 86400000);
    if (Number.isFinite(ageDays) && ageDays > 90) return manual('stale_date');
  }
  // 老板开关「允许 AI 直接入账」：除硬线外直接入账；审计/可撤销/系统通知由扫批层保证。
  if (direct) return { decision: 'auto', reason: 'direct_post_owner_switch', ruleId: 'direct-post', policyVersion: version, facts };

  const rules = Array.isArray(policy?.rules) ? policy.rules : [];
  const matched = rules
    .filter((r) => r && ruleMatches(r, facts, sourceKey))
    .sort((a, b) => ruleSpecificity(b) - ruleSpecificity(a) || Number(a.perTxCents || 0) - Number(b.perTxCents || 0));
  if (!matched.length) return manual('no_policy_rule'); // 默认零额度：新连接/未授权一律人工
  const rule = matched[0]; // 最具体的规则说了算，不 fallthrough 到更宽的规则
  if (!rule.enabled) return manual('rule_disabled', rule.id);
  const perTx = Math.min(TRUST_HARD_PER_TX_CENTS, Math.trunc(Number(rule.perTxCents || 0)));
  const daily = Math.min(TRUST_HARD_DAILY_CENTS, Math.trunc(Number(rule.dailyCents || 0)));
  if (perTx <= 0 || daily <= 0) return manual('zero_limit', rule.id);
  if (facts.amountCents > perTx) return manual('over_per_tx_limit', rule.id);
  const used = Math.max(0, Math.trunc(Number(usageByRule[rule.id] || 0)));
  if (used + facts.amountCents > daily) return manual('over_daily_limit', rule.id);
  return {
    decision: 'auto', reason: 'within_owner_policy', ruleId: rule.id, policyVersion: version, facts,
    usageBeforeCents: used, usageAfterCents: used + facts.amountCents,
  };
}

/** 判定理由的人话（界面/审计展示；英文由 i18n 词典翻译）。 */
export const TRUST_REASON_LABEL = {
  within_owner_policy: '在你设定的自动入账额度内',
  direct_post_owner_switch: '你已打开「允许 AI 直接入账」',
  no_policy_rule: '没有给这个来源开自动入账',
  rule_disabled: '这条自动入账规则已暂停',
  zero_limit: '自动入账额度为零',
  over_per_tx_limit: '超过单笔自动入账上限',
  over_daily_limit: '超过今日自动入账上限',
  over_hard_cap: '超过自动入账硬上限',
  never_auto_category: '这类操作永远由你确认',
  custom_journal: '自定义分录由你确认',
  balance_sheet_entry: '资产/贷款/权益类由你确认',
  unknown_amount: '金额不确定，由你确认',
  currency_mismatch: '币种与账本不一致，由你确认',
  sensitive_account: '敏感科目由你确认',
  duplicate_suspect: '疑似重复，由你确认',
  amount_anomaly: '金额与历史相差较大，由你确认',
  card_warning: '卡片有提醒，由你确认',
  low_confidence: '把握不高，由你确认',
  future_date: '日期在未来，由你确认',
  stale_date: '日期太久以前，由你确认',
  unknown_source: '来源不明确，由你确认',
};

/**
 * 信任分（只展示与建议，绝不自动提高老板上限）。
 * counts = { approved, modified, rejected, auto, undone }
 */
export function trustScore(counts = {}) {
  const approved = Number(counts.approved || 0);
  const modified = Number(counts.modified || 0);
  const rejected = Number(counts.rejected || 0);
  const auto = Number(counts.auto || 0);
  const undone = Number(counts.undone || 0);
  const total = approved + modified + rejected + auto + undone;
  if (!total) return { score: null, total: 0, suggestion: 'insufficient' };
  const good = approved + auto + modified * 0.5;
  const score = Math.max(0, Math.min(100, Math.round((good / total) * 100)));
  let suggestion = 'watch';
  if (total < 5) suggestion = 'insufficient';
  else if (score >= 90 && total >= 10) suggestion = 'consider_small_auto';
  else if (score < 70) suggestion = 'keep_manual';
  return { score, total, suggestion };
}

export const TRUST_SUGGESTION_LABEL = {
  insufficient: '记录还太少，先逐笔确认',
  consider_small_auto: '一直很准，可考虑给小额开自动入账（仍需你手动设定）',
  watch: '继续逐笔确认，观察一段时间',
  keep_manual: '改动/驳回较多，建议保持逐笔确认',
};

/**
 * 批量批准/拒绝运行器：逐笔执行、逐笔回执，部分失败不回滚已成功项。
 * items: [{ proposalId, bookId, title }]; resolveOne(item) 同步执行，抛错即该笔失败。
 */
export function runBatchResolve(items = [], resolveOne) {
  const ok = [];
  const failed = [];
  for (const item of items) {
    try {
      const res = resolveOne(item);
      ok.push({ item, res });
    } catch (e) {
      failed.push({ item, error: String(e?.message || e || '失败'), code: e?.code || '' });
    }
  }
  return { ok, failed, total: items.length };
}

/** 整批撤销运行器：逐笔 void，逐笔结果；已撤销的由调用方标记 alreadyUndone 跳过。 */
export function runBatchUndo(items = [], voidOne) {
  const ok = [];
  const failed = [];
  const skipped = [];
  for (const item of items) {
    if (item.state === 'undone' || item.undoneAt) { skipped.push({ item, reason: 'already_undone' }); continue; }
    try {
      const res = voidOne(item);
      ok.push({ item, res });
    } catch (e) {
      failed.push({ item, error: String(e?.message || e || '失败'), code: e?.code || '' });
    }
  }
  return { ok, failed, skipped, total: items.length };
}

/** 本机 inbox 映射里按内核卡片 id 反查来源（wb-state / cloud-sync 共用）。 */
export function inboxSourceForProposal(store, proposalId) {
  try {
    const map = JSON.parse((store || globalThis.localStorage)?.getItem('obb_inbox_map') || '{}');
    for (const [inboxId, v] of Object.entries(map)) {
      if (v && v.proposalId === proposalId) return { inboxId, ...v };
    }
  } catch { /* 私密模式 */ }
  return null;
}
