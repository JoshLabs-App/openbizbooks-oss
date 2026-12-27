// 用途：P1 信任策略确认引擎（云端侧）——老板专属的自动入账策略存储（跨设备一致、
// 版本递增、变更审计）、自动入账审计账本、学习闭环统计（批准/改后批准/拒绝/自动/撤销）。
// 红线：云端永不直接写账本；这里只存策略与回执。策略只能老板会话改，外部 AI/MCP
// 令牌在路由层已被挡在 /mcp 之外，这里再验一次会话类型。信任分只展示建议，
// 绝不自动提高老板上限。金额判定在设备上用内核卡片金额完成，云端审计再复核一遍。

import { json, randomHex } from "./http.js";

export const TRUST_HARD_PER_TX_CENTS = 100_000;
export const TRUST_HARD_DAILY_CENTS = 500_000;
const AUTO_ELIGIBLE_TOOLS = new Set(["propose_expense", "propose_income_or_payment"]);
const SENSITIVE_ACCOUNTS = new Set(["8523", "9200", "9281", "9945", "9060"]);
const EMAIL_SOURCE = "email-agent";

const TABLES = [
  `CREATE TABLE IF NOT EXISTS trust_policies (
     user_id TEXT PRIMARY KEY, version INTEGER NOT NULL, policy_json TEXT NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS trust_policy_versions (
     user_id TEXT NOT NULL, version INTEGER NOT NULL, policy_json TEXT NOT NULL, created_at INTEGER NOT NULL,
     PRIMARY KEY (user_id, version))`,
  `CREATE TABLE IF NOT EXISTS trust_policy_audit (
     id TEXT PRIMARY KEY, user_id TEXT NOT NULL, version INTEGER NOT NULL, action TEXT NOT NULL,
     summary_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_trust_policy_audit_user ON trust_policy_audit(user_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS trust_audit (
     id TEXT PRIMARY KEY, user_id TEXT NOT NULL, book_id TEXT NOT NULL, batch_id TEXT NOT NULL,
     inbox_id TEXT, kernel_proposal_id TEXT, source_key TEXT NOT NULL, source_label TEXT NOT NULL DEFAULT '',
     tool_name TEXT NOT NULL, category TEXT NOT NULL DEFAULT '', merchant_norm TEXT NOT NULL DEFAULT '',
     merchant_label TEXT NOT NULL DEFAULT '', account_code TEXT NOT NULL DEFAULT '',
     amount_cents INTEGER NOT NULL, currency TEXT NOT NULL DEFAULT '', policy_version INTEGER NOT NULL,
     rule_id TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '', payload_hash TEXT NOT NULL DEFAULT '',
     entity_type TEXT, entity_id TEXT, day_key TEXT NOT NULL DEFAULT '',
     usage_before_cents INTEGER NOT NULL DEFAULT 0, usage_after_cents INTEGER NOT NULL DEFAULT 0,
     state TEXT NOT NULL DEFAULT 'posted' CHECK (state IN ('posted','undone','undo_failed')),
     undone_at INTEGER, undo_error TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_trust_audit_inbox ON trust_audit(user_id, inbox_id) WHERE inbox_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_trust_audit_user ON trust_audit(user_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_trust_audit_batch ON trust_audit(user_id, batch_id)`,
  `CREATE TABLE IF NOT EXISTS trust_events (
     id TEXT PRIMARY KEY, user_id TEXT NOT NULL, book_id TEXT NOT NULL DEFAULT '',
     source_key TEXT NOT NULL, tool_name TEXT NOT NULL DEFAULT '', merchant_norm TEXT NOT NULL DEFAULT '',
     account_code TEXT NOT NULL DEFAULT '', outcome TEXT NOT NULL
       CHECK (outcome IN ('approved','modified_approved','rejected','auto','undone')),
     amount_cents INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_trust_events_user_source ON trust_events(user_id, source_key, created_at DESC)`,
];

const readyByDb = new WeakMap();
export function ensureTrustTables(env) {
  let p = readyByDb.get(env.DB);
  if (!p) {
    p = (async () => { for (const sql of TABLES) await env.DB.prepare(sql).run(); })()
      .catch((e) => { readyByDb.delete(env.DB); throw e; });
    readyByDb.set(env.DB, p);
  }
  return p;
}

export function normalizeMerchantKey(raw) {
  return String(raw || "").toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, " ").trim().slice(0, 64);
}

function sanitizeRule(raw) {
  if (!raw || typeof raw !== "object") return null;
  const sourceKey = String(raw.sourceKey || "").trim().slice(0, 120);
  if (!sourceKey) return null;
  const category = ["expense", "income", "any"].includes(raw.category) ? raw.category : "expense";
  const perTxCents = Math.min(TRUST_HARD_PER_TX_CENTS, Math.max(0, Math.trunc(Number(raw.perTxCents || 0))));
  const dailyCents = Math.min(TRUST_HARD_DAILY_CENTS, Math.max(0, Math.trunc(Number(raw.dailyCents || 0))));
  return {
    id: String(raw.id || `rule_${randomHex(6)}`).slice(0, 80),
    sourceKey,
    sourceLabel: String(raw.sourceLabel || "").slice(0, 80),
    category,
    merchantNorm: normalizeMerchantKey(raw.merchantNorm || raw.merchant || ""),
    merchantLabel: String(raw.merchantLabel || raw.merchant || "").slice(0, 80),
    accountCode: String(raw.accountCode || "").trim().slice(0, 16),
    enabled: raw.enabled !== false,
    perTxCents,
    dailyCents,
  };
}

export function sanitizePolicy(raw) {
  const rules = (Array.isArray(raw?.rules) ? raw.rules : []).map(sanitizeRule).filter(Boolean).slice(0, 100);
  const seen = new Set();
  for (const r of rules) { if (seen.has(r.id)) r.id = `rule_${randomHex(6)}`; seen.add(r.id); }
  return { rules, directPost: raw?.directPost === true };
}

async function writePolicy(env, userId, policy, action, summary = {}) {
  const now = Date.now();
  const cur = await env.DB.prepare("SELECT version FROM trust_policies WHERE user_id = ?").bind(userId).first();
  const version = Number(cur?.version || 0) + 1;
  const policyJson = JSON.stringify(policy);
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO trust_policies (user_id, version, policy_json, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET version = excluded.version, policy_json = excluded.policy_json, updated_at = excluded.updated_at`)
      .bind(userId, version, policyJson, now),
    env.DB.prepare("INSERT OR REPLACE INTO trust_policy_versions (user_id, version, policy_json, created_at) VALUES (?, ?, ?, ?)")
      .bind(userId, version, policyJson, now),
    env.DB.prepare("INSERT INTO trust_policy_audit (id, user_id, version, action, summary_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(`tpa_${randomHex(8)}`, userId, version, action, JSON.stringify(summary).slice(0, 2000), now),
  ]);
  return { version, policy, updatedAt: now };
}

/** 读策略；首次读取时把旧邮件围栏已开启的商家规则迁成策略规则（老板已明确授权，不静默扩大）。 */
export async function getTrustPolicy(env, userId) {
  await ensureTrustTables(env);
  const row = await env.DB.prepare("SELECT version, policy_json, updated_at FROM trust_policies WHERE user_id = ?").bind(userId).first();
  if (row) {
    let policy = { rules: [], directPost: false };
    try { policy = sanitizePolicy(JSON.parse(row.policy_json || "{}")); } catch { /* 坏数据按零额度 */ }
    return { version: Number(row.version), policy, updatedAt: row.updated_at };
  }
  const legacy = await env.DB.prepare(
    "SELECT merchant_norm, merchant_label, expense_account, max_cents FROM agent_trust_rules WHERE user_id = ? AND l2_enabled = 1 LIMIT 40"
  ).bind(userId).all().catch(() => ({ results: [] }));
  const rules = (legacy.results || []).map((r) => sanitizeRule({
    id: `email_${r.merchant_norm}`.slice(0, 80), sourceKey: EMAIL_SOURCE, sourceLabel: "专属收票邮箱",
    category: "expense", merchantNorm: r.merchant_norm, merchantLabel: r.merchant_label || r.merchant_norm,
    accountCode: r.expense_account || "", enabled: true,
    perTxCents: Math.min(TRUST_HARD_PER_TX_CENTS, Number(r.max_cents || 20_000)),
    dailyCents: Math.min(TRUST_HARD_DAILY_CENTS, Number(r.max_cents || 20_000)),
  })).filter(Boolean);
  if (!rules.length) return { version: 0, policy: { rules: [], directPost: false }, updatedAt: null };
  return writePolicy(env, userId, { rules }, "migrated_email_l2", { migratedRules: rules.length });
}

/** 邮件围栏开关与策略保持同一真源：开启=写一条商家规则，熔断=停用该规则。 */
export async function syncEmailRuleToPolicy(env, userId, { merchantNorm, merchantLabel = "", accountCode = "", maxCents = 20_000, enabled }) {
  const { policy } = await getTrustPolicy(env, userId);
  const id = `email_${merchantNorm}`.slice(0, 80);
  const rest = policy.rules.filter((r) => r.id !== id);
  if (enabled) {
    rest.push(sanitizeRule({
      id, sourceKey: EMAIL_SOURCE, sourceLabel: "专属收票邮箱", category: "expense",
      merchantNorm, merchantLabel: merchantLabel || merchantNorm, accountCode,
      enabled: true, perTxCents: maxCents, dailyCents: maxCents,
    }));
  }
  return writePolicy(env, userId, { rules: rest }, enabled ? "email_rule_enabled" : "email_rule_disabled", { merchantNorm });
}

async function usageByRule(env, userId, dayKey) {
  const rows = await env.DB.prepare(
    "SELECT rule_id, SUM(amount_cents) AS used FROM trust_audit WHERE user_id = ? AND day_key = ? AND state != 'undone' GROUP BY rule_id"
  ).bind(userId, dayKey).all();
  const out = {};
  for (const r of rows.results || []) out[r.rule_id] = Number(r.used || 0);
  return out;
}

/** 学习闭环事件（幂等：同一事件 id 只记一次）。 */
export async function recordTrustEvent(env, { id, userId, bookId = "", sourceKey, toolName = "", merchantNorm = "", accountCode = "", outcome, amountCents = 0, at = Date.now() }) {
  if (!id || !sourceKey || !outcome) return false;
  await ensureTrustTables(env);
  const ins = await env.DB.prepare(
    `INSERT OR IGNORE INTO trust_events (id, user_id, book_id, source_key, tool_name, merchant_norm, account_code, outcome, amount_cents, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(String(id).slice(0, 160), userId, String(bookId || ""), String(sourceKey).slice(0, 120),
    String(toolName || "").slice(0, 80), normalizeMerchantKey(merchantNorm), String(accountCode || "").slice(0, 16),
    outcome, Math.trunc(Number(amountCents || 0)), at).run();
  return (ins.meta?.changes ?? 0) > 0;
}

function argsFacts(toolName, args = {}) {
  const merchant = String(args.merchant || args.customer || args.customer_or_source || args.customerOrSource || "");
  const accountCode = String(args.expense_account || args.expenseAccount || args.revenue_account || args.revenueAccount || "");
  const amount = Number(String(args.amount ?? "").replace(/,/g, ""));
  return {
    merchant, merchantNorm: normalizeMerchantKey(merchant), accountCode,
    amountCents: Number.isFinite(amount) ? Math.round(Math.abs(amount) * 100) : 0,
  };
}

/**
 * 设备批准/拒绝回报后接线：统计事件 + 邮件批准计数真回写 + 收票工作项状态。
 * inbox = mcp_inbox 行（含 client_id/args_json）；item = 设备回报（含 modified/auto 标记）。
 */
export async function recordResolutionTrust(env, userId, inbox, item, decision) {
  try {
    await ensureTrustTables(env);
    let args = {};
    try { args = JSON.parse(inbox.args_json || "{}"); } catch { /* 忽略 */ }
    const facts = argsFacts(inbox.tool_name, args);
    const isEmail = String(inbox.client_id || "").startsWith("colleague-email");
    let sourceKey = isEmail ? EMAIL_SOURCE : "";
    if (!sourceKey) {
      const conn = await env.DB.prepare("SELECT connection_id FROM mcp_inbox_connections WHERE inbox_id = ?")
        .bind(inbox.id).first().catch(() => null);
      sourceKey = conn?.connection_id || String(inbox.client_id || "external");
    }
    const outcome = item.auto ? "auto" : decision === "rejected" ? "rejected" : item.modified ? "modified_approved" : "approved";
    await recordTrustEvent(env, {
      id: item.auto ? `auto:${inbox.id}` : `res:${inbox.id}`,
      userId, bookId: inbox.book_id, sourceKey, toolName: inbox.tool_name,
      merchantNorm: facts.merchantNorm, accountCode: facts.accountCode, outcome,
      amountCents: facts.amountCents, at: Number(item.resolvedAt) || Date.now(),
    });
    if (isEmail) {
      // 批准计数真回写：只有老板本人未改直接批准才算一次（自动/改后批准不刷信任）。
      if (outcome === "approved" && facts.merchantNorm) {
        const existing = await env.DB.prepare(
          "SELECT approved_count, avg_cents FROM agent_trust_rules WHERE user_id = ? AND book_id = ? AND merchant_norm = ?"
        ).bind(userId, inbox.book_id, facts.merchantNorm).first();
        const prevCount = Number(existing?.approved_count || 0);
        const prevAvg = Number(existing?.avg_cents || 0);
        const nextCount = prevCount + 1;
        const nextAvg = facts.amountCents > 0 ? Math.round((prevAvg * prevCount + facts.amountCents) / nextCount) : prevAvg;
        await env.DB.prepare(
          `INSERT INTO agent_trust_rules (user_id, book_id, merchant_norm, merchant_label, expense_account, approved_count, avg_cents, max_cents, l2_enabled, cooldown_until, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 20000, 0, 0, ?)
           ON CONFLICT(user_id, book_id, merchant_norm) DO UPDATE SET
             approved_count = excluded.approved_count, avg_cents = excluded.avg_cents, updated_at = excluded.updated_at`
        ).bind(userId, inbox.book_id, facts.merchantNorm, facts.merchant.slice(0, 48),
          facts.accountCode || "8810", nextCount, nextAvg, Date.now()).run();
      }
      // 收票工作项状态与实际一致：批准/自动=已入账(done)，拒绝=已驳回(dismissed)。
      const state = decision === "approved" ? "done" : "dismissed";
      await env.DB.prepare(
        `UPDATE agent_work_items SET state = ?, updated_at = ?,
           payload_json = json_set(payload_json, '$.autoPosted', ?)
         WHERE user_id = ? AND book_id = ? AND kind = 'email_bill' AND json_extract(payload_json, '$.inboxId') = ?`
      ).bind(state, Date.now(), item.auto ? 1 : 0, userId, inbox.book_id, inbox.id).run().catch(() => {});
    }
  } catch { /* 统计失败不挡决议回执本身 */ }
}

export function trustScoreOf(counts = {}) {
  const approved = Number(counts.approved || 0), modified = Number(counts.modified || 0);
  const rejected = Number(counts.rejected || 0), auto = Number(counts.auto || 0), undone = Number(counts.undone || 0);
  const total = approved + modified + rejected + auto + undone;
  if (!total) return { score: null, total: 0, suggestion: "insufficient" };
  const score = Math.max(0, Math.min(100, Math.round(((approved + auto + modified * 0.5) / total) * 100)));
  let suggestion = "watch";
  if (total < 5) suggestion = "insufficient";
  else if (score >= 90 && total >= 10) suggestion = "consider_small_auto";
  else if (score < 70) suggestion = "keep_manual";
  return { score, total, suggestion };
}

async function trustStats(env, userId) {
  const agg = async (groupCol, limit = 60) => {
    const rows = await env.DB.prepare(
      `SELECT source_key, ${groupCol} AS dim, outcome, COUNT(*) AS n FROM trust_events
       WHERE user_id = ? GROUP BY source_key, ${groupCol}, outcome`
    ).bind(userId).all();
    const map = new Map();
    for (const r of rows.results || []) {
      const key = `${r.source_key}\n${r.dim || ""}`;
      if (!map.has(key)) map.set(key, { sourceKey: r.source_key, dim: r.dim || "", approved: 0, modified: 0, rejected: 0, auto: 0, undone: 0 });
      const entry = map.get(key);
      if (r.outcome === "modified_approved") entry.modified += Number(r.n);
      else if (entry[r.outcome] !== undefined) entry[r.outcome] += Number(r.n);
    }
    return [...map.values()].slice(0, limit).map((e) => ({ ...e, ...trustScoreOf(e) }));
  };
  const bySourceRows = await env.DB.prepare(
    "SELECT source_key, outcome, COUNT(*) AS n FROM trust_events WHERE user_id = ? GROUP BY source_key, outcome"
  ).bind(userId).all();
  const bySourceMap = new Map();
  for (const r of bySourceRows.results || []) {
    if (!bySourceMap.has(r.source_key)) bySourceMap.set(r.source_key, { sourceKey: r.source_key, approved: 0, modified: 0, rejected: 0, auto: 0, undone: 0 });
    const entry = bySourceMap.get(r.source_key);
    if (r.outcome === "modified_approved") entry.modified += Number(r.n);
    else if (entry[r.outcome] !== undefined) entry[r.outcome] += Number(r.n);
  }
  return {
    bySource: [...bySourceMap.values()].map((e) => ({ ...e, ...trustScoreOf(e) })),
    byTool: await agg("tool_name"),
    byMerchant: (await agg("merchant_norm")).filter((e) => e.dim),
    byAccount: (await agg("account_code")).filter((e) => e.dim),
  };
}

function auditRowView(r) {
  return {
    id: r.id, bookId: r.book_id, batchId: r.batch_id, inboxId: r.inbox_id, kernelProposalId: r.kernel_proposal_id,
    sourceKey: r.source_key, sourceLabel: r.source_label, toolName: r.tool_name, category: r.category,
    merchantNorm: r.merchant_norm, merchantLabel: r.merchant_label, accountCode: r.account_code,
    amountCents: r.amount_cents, currency: r.currency, policyVersion: r.policy_version, ruleId: r.rule_id,
    reason: r.reason, payloadHash: r.payload_hash, entityType: r.entity_type, entityId: r.entity_id,
    dayKey: r.day_key, usageBeforeCents: r.usage_before_cents, usageAfterCents: r.usage_after_cents,
    state: r.state, undoneAt: r.undone_at, undoError: r.undo_error, createdAt: r.created_at,
  };
}

/** 设备自动入账后回报审计（幂等：同一 inbox 只记一次）。云端复核策略版本/规则/额度。 */
async function reportAudit(env, userId, items) {
  await ensureTrustTables(env);
  let recorded = 0;
  const warnings = [];
  for (const raw of (Array.isArray(items) ? items : []).slice(0, 100)) {
    const amountCents = Math.trunc(Number(raw.amountCents || 0));
    const toolName = String(raw.toolName || "");
    if (!raw.batchId || !raw.bookId || amountCents <= 0 || !AUTO_ELIGIBLE_TOOLS.has(toolName)) {
      warnings.push({ inboxId: raw.inboxId || null, warning: "invalid_audit_item" });
      continue;
    }
    if (SENSITIVE_ACCOUNTS.has(String(raw.accountCode || "")) || amountCents > TRUST_HARD_PER_TX_CENTS) {
      warnings.push({ inboxId: raw.inboxId || null, warning: "hard_limit_violation" });
    }
    // 复核：该策略版本里这条规则存在且启用、金额在单笔额度内（查不到如实警告，不丢审计）。
    const ver = await env.DB.prepare("SELECT policy_json FROM trust_policy_versions WHERE user_id = ? AND version = ?")
      .bind(userId, Number(raw.policyVersion || 0)).first().catch(() => null);
    if (!ver) warnings.push({ inboxId: raw.inboxId || null, warning: "unknown_policy_version" });
    else {
      try {
        const rules = sanitizePolicy(JSON.parse(ver.policy_json)).rules;
        const rule = rules.find((r) => r.id === raw.ruleId);
        if (!rule || !rule.enabled) warnings.push({ inboxId: raw.inboxId || null, warning: "rule_not_enabled_in_version" });
        else if (amountCents > rule.perTxCents) warnings.push({ inboxId: raw.inboxId || null, warning: "over_per_tx_limit" });
      } catch { warnings.push({ inboxId: raw.inboxId || null, warning: "policy_parse_failed" }); }
    }
    const now = Number(raw.createdAt) || Date.now();
    const ins = await env.DB.prepare(
      `INSERT OR IGNORE INTO trust_audit (id, user_id, book_id, batch_id, inbox_id, kernel_proposal_id, source_key, source_label,
         tool_name, category, merchant_norm, merchant_label, account_code, amount_cents, currency, policy_version, rule_id,
         reason, payload_hash, entity_type, entity_id, day_key, usage_before_cents, usage_after_cents, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(`ta_${randomHex(10)}`, userId, String(raw.bookId), String(raw.batchId).slice(0, 80),
      raw.inboxId ? String(raw.inboxId) : null, raw.kernelProposalId ? String(raw.kernelProposalId) : null,
      String(raw.sourceKey || "").slice(0, 120), String(raw.sourceLabel || "").slice(0, 80), toolName,
      String(raw.category || ""), normalizeMerchantKey(raw.merchantNorm || raw.merchantLabel || ""),
      String(raw.merchantLabel || "").slice(0, 80), String(raw.accountCode || "").slice(0, 16), amountCents,
      String(raw.currency || "").slice(0, 8), Number(raw.policyVersion || 0), String(raw.ruleId || "").slice(0, 80),
      String(raw.reason || "within_owner_policy").slice(0, 80), String(raw.payloadHash || "").slice(0, 128),
      raw.entityType ? String(raw.entityType).slice(0, 60) : null, raw.entityId ? String(raw.entityId).slice(0, 120) : null,
      String(raw.dayKey || "").slice(0, 10), Math.trunc(Number(raw.usageBeforeCents || 0)),
      Math.trunc(Number(raw.usageAfterCents || 0)), now).run();
    if ((ins.meta?.changes ?? 0) > 0) {
      recorded++;
      await recordTrustEvent(env, {
        id: raw.inboxId ? `auto:${raw.inboxId}` : `auto:${raw.kernelProposalId || raw.batchId}`,
        userId, bookId: raw.bookId, sourceKey: raw.sourceKey, toolName,
        merchantNorm: raw.merchantNorm || raw.merchantLabel || "", accountCode: raw.accountCode,
        outcome: "auto", amountCents, at: now,
      });
      if (String(raw.sourceKey) === EMAIL_SOURCE && raw.inboxId) {
        await env.DB.prepare(
          `UPDATE agent_work_items SET state = 'done', updated_at = ?,
             payload_json = json_set(payload_json, '$.autoPosted', 1)
           WHERE user_id = ? AND kind = 'email_bill' AND json_extract(payload_json, '$.inboxId') = ?`
        ).bind(now, userId, String(raw.inboxId)).run().catch(() => {});
      }
    }
  }
  return { ok: true, recorded, warnings };
}

/** 整批撤销回报：逐笔更新审计状态（幂等），撤销触发规则熔断暂停。 */
async function reportUndo(env, userId, body) {
  await ensureTrustTables(env);
  const batchId = String(body.batchId || "");
  const results = Array.isArray(body.results) ? body.results.slice(0, 100) : [];
  let undone = 0, alreadyUndone = 0, failed = 0;
  const ruleIds = new Set();
  for (const r of results) {
    const row = await env.DB.prepare("SELECT * FROM trust_audit WHERE user_id = ? AND batch_id = ? AND id = ?")
      .bind(userId, batchId, String(r.auditId || "")).first();
    if (!row) { failed++; continue; }
    if (row.state === "undone") { alreadyUndone++; continue; }
    if (r.ok) {
      await env.DB.prepare("UPDATE trust_audit SET state = 'undone', undone_at = ?, undo_error = '' WHERE id = ?")
        .bind(Date.now(), row.id).run();
      undone++;
      if (row.rule_id) ruleIds.add(row.rule_id);
      await recordTrustEvent(env, {
        id: `undo:${row.id}`, userId, bookId: row.book_id, sourceKey: row.source_key,
        toolName: row.tool_name, merchantNorm: row.merchant_norm, accountCode: row.account_code,
        outcome: "undone", amountCents: row.amount_cents,
      });
      if (row.source_key === EMAIL_SOURCE && row.merchant_norm) {
        // 邮件围栏一错熔断：30 天冷静期 + 批准计数清零（既有语义）。
        await env.DB.prepare(
          `UPDATE agent_trust_rules SET l2_enabled = 0, approved_count = 0, cooldown_until = ?, updated_at = ?
           WHERE user_id = ? AND book_id = ? AND merchant_norm = ?`
        ).bind(Date.now() + 30 * 24 * 3600 * 1000, Date.now(), userId, row.book_id, row.merchant_norm).run().catch(() => {});
        await env.DB.prepare(
          "UPDATE agent_work_items SET state = 'undone', updated_at = ? WHERE user_id = ? AND kind = 'email_bill' AND json_extract(payload_json, '$.inboxId') = ?"
        ).bind(Date.now(), userId, row.inbox_id || "").run().catch(() => {});
      }
    } else {
      await env.DB.prepare("UPDATE trust_audit SET state = 'undo_failed', undo_error = ? WHERE id = ?")
        .bind(String(r.error || "撤销失败").slice(0, 300), row.id).run();
      failed++;
    }
  }
  // 熔断：撤销过的批次所用规则自动暂停，老板可重新开启。
  let policyVersion = null;
  if (ruleIds.size) {
    const { policy } = await getTrustPolicy(env, userId);
    let changed = false;
    for (const rule of policy.rules) {
      if (ruleIds.has(rule.id) && rule.enabled) { rule.enabled = false; changed = true; }
    }
    if (changed) {
      const written = await writePolicy(env, userId, policy, "circuit_break_undo", { batchId, pausedRules: [...ruleIds] });
      policyVersion = written.version;
    }
  }
  return { ok: true, batchId, undone, alreadyUndone, failed, policyVersion };
}

/** 老板专属路由。外部连接令牌在 index 层已被挡，这里再验会话不是 mcp 平台。 */
export async function handleTrustRoutes(request, env, path, session) {
  if (!path.startsWith("/v1/trust/")) return null;
  if (!session?.user_id || session.platform === "mcp") {
    return json({ error: "Trust policy is owner-only.", code: "OWNER_ONLY" }, 403);
  }
  const userId = session.user_id;
  await ensureTrustTables(env);
  const url = new URL(request.url);

  if (path === "/v1/trust/policy" && request.method === "GET") {
    const { version, policy, updatedAt } = await getTrustPolicy(env, userId);
    const day = String(url.searchParams.get("day") || new Date().toISOString().slice(0, 10)).slice(0, 10);
    return json({ ok: true, version, policy, updatedAt, day, usageByRule: await usageByRule(env, userId, day),
      hardLimits: { perTxCents: TRUST_HARD_PER_TX_CENTS, dailyCents: TRUST_HARD_DAILY_CENTS } });
  }

  if (path === "/v1/trust/policy" && request.method === "PUT") {
    const body = await request.json().catch(() => ({}));
    if (body.confirm !== true) {
      return json({ error: "Policy changes need explicit owner confirmation.", code: "CONFIRM_REQUIRED",
        message: "改自动入账规则需要你明确确认。" }, 400);
    }
    const recent = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM trust_policy_audit WHERE user_id = ? AND created_at >= ?"
    ).bind(userId, Date.now() - 3600 * 1000).first();
    if (Number(recent?.n || 0) >= 60) return json({ error: "Too many policy changes.", code: "RATE_LIMITED" }, 429);
    const current = await getTrustPolicy(env, userId);
    if (Number(body.expectedVersion) !== current.version) {
      return json({ error: "Policy changed on another device. Reload and try again.", code: "POLICY_VERSION_CONFLICT",
        message: "规则刚在另一台设备上改过，请刷新后再改。", version: current.version, policy: current.policy }, 409);
    }
    const policy = sanitizePolicy(body.policy);
    const written = await writePolicy(env, userId, policy, "owner_update", {
      rulesBefore: current.policy.rules.length, rulesAfter: policy.rules.length,
      enabledRules: policy.rules.filter((r) => r.enabled).length,
    });
    return json({ ok: true, version: written.version, policy: written.policy, updatedAt: written.updatedAt });
  }

  if (path === "/v1/trust/stats" && request.method === "GET") {
    return json({ ok: true, stats: await trustStats(env, userId) });
  }

  if (path === "/v1/trust/audit" && request.method === "GET") {
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") || 100)));
    const rows = await env.DB.prepare(
      "SELECT * FROM trust_audit WHERE user_id = ? ORDER BY created_at DESC LIMIT ?"
    ).bind(userId, limit).all();
    const items = (rows.results || []).map(auditRowView);
    const batches = [];
    const byBatch = new Map();
    for (const item of items) {
      if (!byBatch.has(item.batchId)) {
        const batch = { batchId: item.batchId, createdAt: item.createdAt, items: [], totalCents: 0, undoneCount: 0 };
        byBatch.set(item.batchId, batch); batches.push(batch);
      }
      const batch = byBatch.get(item.batchId);
      batch.items.push(item); batch.totalCents += item.amountCents;
      if (item.state === "undone") batch.undoneCount++;
      batch.createdAt = Math.max(batch.createdAt, item.createdAt);
    }
    return json({ ok: true, batches, items });
  }

  if (path === "/v1/trust/audit" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    return json(await reportAudit(env, userId, body.items));
  }

  if (path === "/v1/trust/audit/undo-report" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    if (!body.batchId) return json({ error: "batchId required", code: "INVALID_INPUT" }, 400);
    return json(await reportUndo(env, userId, body));
  }

  if (path === "/v1/trust/policy-audit" && request.method === "GET") {
    const rows = await env.DB.prepare(
      "SELECT version, action, summary_json, created_at FROM trust_policy_audit WHERE user_id = ? ORDER BY created_at DESC LIMIT 50"
    ).bind(userId).all();
    return json({ ok: true, entries: (rows.results || []).map((r) => ({
      version: r.version, action: r.action,
      summary: (() => { try { return JSON.parse(r.summary_json || "{}"); } catch { return {}; } })(),
      createdAt: r.created_at,
    })) });
  }

  return null;
}
