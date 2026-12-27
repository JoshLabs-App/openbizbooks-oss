// P1 信任策略（云端）：老板专属策略（确认+版本+审计）、外部令牌读改策略被拒、
// 自动入账审计回报与复核、整批撤销回报与规则熔断、学习统计、邮件批准计数真回写与话术。
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../src/index.js";
import { createLocalD1, createLocalR2, loadSchema } from "./local-env.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const makeEnv = () => ({ DB: createLocalD1(loadSchema(here)), BOOKS: createLocalR2(), DEV_MODE: "1" });

async function req(env, method, url, { token, body } = {}) {
  const h = {};
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await worker.fetch(new Request(`https://cloud.openbizbooks.local${url}`, {
    method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined,
  }), env);
  const ct = res.headers.get("Content-Type") || "";
  return { status: res.status, data: ct.includes("json") ? await res.json() : await res.text() };
}
async function login(env, email = "owner@example.com") {
  const code = (await req(env, "POST", "/v1/auth/request-code", { body: { email } })).data.devCode;
  return (await req(env, "POST", "/v1/auth/verify-code", {
    body: { email, code, deviceId: "phone", deviceName: "Phone", platform: "web" },
  })).data.token;
}
const rule = (over = {}) => ({
  id: "r1", sourceKey: "conn1", category: "expense", merchantNorm: "", accountCode: "",
  enabled: true, perTxCents: 5000, dailyCents: 10000, ...over,
});

test("策略默认零额度；改策略需确认、版本递增、冲突 409、审计留痕、硬上限钳制", async () => {
  const env = makeEnv();
  const token = await login(env);
  const initial = (await req(env, "GET", "/v1/trust/policy", { token })).data;
  assert.equal(initial.version, 0);
  assert.deepEqual(initial.policy.rules, [], "默认零自动额度");

  const noConfirm = await req(env, "PUT", "/v1/trust/policy", {
    token, body: { policy: { rules: [rule()] }, expectedVersion: 0 },
  });
  assert.equal(noConfirm.status, 400);
  assert.equal(noConfirm.data.code, "CONFIRM_REQUIRED");

  const saved = await req(env, "PUT", "/v1/trust/policy", {
    token, body: { policy: { rules: [rule({ perTxCents: 99999999, dailyCents: 99999999 })] }, expectedVersion: 0, confirm: true },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.version, 1);
  assert.equal(saved.data.policy.rules[0].perTxCents, 100000, "单笔硬上限 $1,000 钳制");
  assert.equal(saved.data.policy.rules[0].dailyCents, 500000, "每日硬上限 $5,000 钳制");

  const conflict = await req(env, "PUT", "/v1/trust/policy", {
    token, body: { policy: { rules: [] }, expectedVersion: 0, confirm: true },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.data.code, "POLICY_VERSION_CONFLICT");

  const audit = (await req(env, "GET", "/v1/trust/policy-audit", { token })).data;
  assert.equal(audit.entries.length, 1);
  assert.equal(audit.entries[0].action, "owner_update");
  assert.equal(audit.entries[0].version, 1);
});

test("外部 AI/MCP 令牌不能读改策略与审计", async () => {
  const env = makeEnv();
  const token = await login(env);
  // 直接造一个 mcp 平台会话令牌（静态令牌同路径）
  const issued = (await req(env, "POST", "/v1/mcp/tokens", { token, body: { label: "Claude", bookId: "default" } })).data;
  assert.ok(issued.token);
  for (const [method, url, body] of [
    ["GET", "/v1/trust/policy", undefined],
    ["PUT", "/v1/trust/policy", { policy: { rules: [rule()] }, expectedVersion: 0, confirm: true }],
    ["GET", "/v1/trust/audit", undefined],
    ["GET", "/v1/trust/stats", undefined],
  ]) {
    const res = await req(env, method, url, { token: issued.token, body });
    assert.equal(res.status, 403, `${method} ${url}`);
  }
  const after = (await req(env, "GET", "/v1/trust/policy", { token })).data;
  assert.equal(after.version, 0, "外部令牌没能改动策略");
});

test("自动入账审计：回报幂等、用量计入今日额度、批次可查、撤销回报熔断规则", async () => {
  const env = makeEnv();
  const token = await login(env);
  await req(env, "PUT", "/v1/trust/policy", {
    token, body: { policy: { rules: [rule()] }, expectedVersion: 0, confirm: true },
  });
  const item = {
    batchId: "auto_test1", bookId: "default", inboxId: "mi_1", kernelProposalId: "prop_1",
    sourceKey: "conn1", toolName: "propose_expense", category: "expense",
    merchantNorm: "bell", merchantLabel: "Bell", accountCode: "9220", amountCents: 4000,
    currency: "CAD", policyVersion: 1, ruleId: "r1", reason: "within_owner_policy",
    payloadHash: "abc123", entityType: "transaction", entityId: "tx_1",
    dayKey: "2026-12-26", usageBeforeCents: 0, usageAfterCents: 4000, createdAt: Date.now(),
  };
  const first = (await req(env, "POST", "/v1/trust/audit", { token, body: { items: [item] } })).data;
  assert.equal(first.recorded, 1);
  assert.deepEqual(first.warnings, []);
  const again = (await req(env, "POST", "/v1/trust/audit", { token, body: { items: [item] } })).data;
  assert.equal(again.recorded, 0, "同一 inbox 重复回报不重复记审计");

  const policy = (await req(env, "GET", "/v1/trust/policy?day=2026-12-26", { token })).data;
  assert.equal(policy.usageByRule.r1, 4000, "今日额度占用以云端审计为准");
  const nextDay = (await req(env, "GET", "/v1/trust/policy?day=2026-12-27", { token })).data;
  assert.equal(nextDay.usageByRule.r1 || 0, 0, "跨日额度重置");

  const audit = (await req(env, "GET", "/v1/trust/audit", { token })).data;
  assert.equal(audit.batches.length, 1);
  assert.equal(audit.batches[0].totalCents, 4000);
  assert.equal(audit.batches[0].items[0].payloadHash, "abc123");
  const auditId = audit.batches[0].items[0].id;

  const stats = (await req(env, "GET", "/v1/trust/stats", { token })).data.stats;
  const conn = stats.bySource.find((s) => s.sourceKey === "conn1");
  assert.equal(conn.auto, 1);
  assert.ok(stats.byMerchant.some((m) => m.dim === "bell" && m.auto === 1));
  assert.ok(stats.byAccount.some((a) => a.dim === "9220"));

  const undo = (await req(env, "POST", "/v1/trust/audit/undo-report", {
    token, body: { batchId: "auto_test1", results: [{ auditId, ok: true }] },
  })).data;
  assert.equal(undo.undone, 1);
  assert.ok(undo.policyVersion > 1, "撤销触发策略版本递增");
  const after = (await req(env, "GET", "/v1/trust/policy", { token })).data;
  assert.equal(after.policy.rules[0].enabled, false, "撤销整批熔断暂停所用规则");

  const undoAgain = (await req(env, "POST", "/v1/trust/audit/undo-report", {
    token, body: { batchId: "auto_test1", results: [{ auditId, ok: true }] },
  })).data;
  assert.equal(undoAgain.alreadyUndone, 1, "重复撤销幂等");
  assert.equal(undoAgain.undone, 0);

  const stats2 = (await req(env, "GET", "/v1/trust/stats", { token })).data.stats;
  assert.equal(stats2.bySource.find((s) => s.sourceKey === "conn1").undone, 1);
});

test("审计复核：未知策略版本/超额度如实警告但不丢审计；永不自动工具拒绝记账", async () => {
  const env = makeEnv();
  const token = await login(env);
  const bad = (await req(env, "POST", "/v1/trust/audit", {
    token, body: { items: [{
      batchId: "auto_bad", bookId: "default", inboxId: "mi_bad", sourceKey: "conn1",
      toolName: "propose_pay_run", amountCents: 1000, policyVersion: 9, ruleId: "rX", dayKey: "2026-12-26",
    }] },
  })).data;
  assert.equal(bad.recorded, 0, "发薪类永不自动，审计不接受冒充");
  assert.equal(bad.warnings[0].warning, "invalid_audit_item");
});

test("邮件 Agent：排队只是待确认（话术不超前）；批准计数真回写；改后批准不刷计数", async () => {
  const env = makeEnv();
  const token = await login(env);
  const bill = (n) => ({
    from: "Billing <billing@bell.ca>", subject: `Bell bill ${n}`,
    text: `Total Due $124.30 (HST $14.30) Date 2026-12-2${n}`,
  });
  const first = (await req(env, "POST", "/v1/books/default/agent/ingest-email", { token, body: bill(1) })).data;
  assert.equal(first.queued, true);
  assert.equal(first.autoPosted, false, "排队不称已代办");
  assert.equal(first.state, "staged_l1");

  const inbox1 = (await req(env, "GET", "/v1/mcp-inbox", { token })).data.items;
  assert.equal(inbox1.length, 1);
  assert.equal(inbox1[0].sourceKey, "email-agent");
  // 设备出卡后老板直接批准 → 回报决议
  await req(env, "POST", "/v1/mcp-inbox/ack", {
    token, body: { ids: [inbox1[0].id], results: [{ id: inbox1[0].id, bookId: "default", outcome: "staged", proposalId: "prop_bell1" }] },
  });
  await req(env, "POST", "/v1/mcp/proposal-resolutions", {
    token, body: { resolutions: [{ bookId: "default", proposalId: "prop_bell1", decision: "approved", resolvedAt: Date.now() }] },
  });
  let agent = (await req(env, "GET", "/v1/books/default/agent/inbox", { token })).data;
  const bellRule = agent.trustRules.find((r) => r.merchant_norm.includes("bell"));
  assert.ok(bellRule, "批准后商家规则出现");
  assert.equal(bellRule.approved_count, 1, "批准计数真回写");
  assert.equal(agent.workItems[0].state, "done", "批准后工作项已入账");

  // 第二封改后批准：计数不涨，统计记 modified
  const second = (await req(env, "POST", "/v1/books/default/agent/ingest-email", { token, body: bill(2) })).data;
  const inbox2 = (await req(env, "GET", "/v1/mcp-inbox", { token })).data.items;
  const item2 = inbox2.find((i) => i.id === second.inboxId) || inbox2[0];
  await req(env, "POST", "/v1/mcp-inbox/ack", {
    token, body: { ids: [item2.id], results: [{ id: item2.id, bookId: "default", outcome: "staged", proposalId: "prop_bell2" }] },
  });
  await req(env, "POST", "/v1/mcp/proposal-resolutions", {
    token, body: { resolutions: [{ bookId: "default", proposalId: "prop_bell2", decision: "approved", modified: true, resolvedAt: Date.now() }] },
  });
  agent = (await req(env, "GET", "/v1/books/default/agent/inbox", { token })).data;
  assert.equal(agent.trustRules.find((r) => r.merchant_norm.includes("bell")).approved_count, 1, "改后批准不刷信任计数");
  const stats = (await req(env, "GET", "/v1/trust/stats", { token })).data.stats;
  const emailStats = stats.bySource.find((s) => s.sourceKey === "email-agent");
  assert.equal(emailStats.approved, 1);
  assert.equal(emailStats.modified, 1);

  // 晨报话术：没有真自动入账时不说已代办
  const brief = (await req(env, "POST", "/v1/books/default/agent/morning-brief/refresh", { token, body: {} })).data.brief;
  assert.ok(!brief.summary.includes("已静默代办") && !brief.summary.includes("已按你的自动入账规则入账"), brief.summary);
});

test("旧邮件围栏已开启规则迁入信任策略（老板已授权，不静默扩大）", async () => {
  const env = makeEnv();
  const token = await login(env);
  const user = await env.DB.prepare("SELECT id FROM users LIMIT 1").first();
  await env.DB.prepare(
    `INSERT INTO agent_trust_rules (user_id, book_id, merchant_norm, merchant_label, expense_account, approved_count, avg_cents, max_cents, l2_enabled, cooldown_until, updated_at)
     VALUES (?, 'default', 'bell', 'Bell', '9220', 5, 12000, 20000, 1, 0, ?)`
  ).bind(user.id, Date.now()).run();
  const policy = (await req(env, "GET", "/v1/trust/policy", { token })).data;
  assert.equal(policy.version, 1);
  assert.equal(policy.policy.rules.length, 1);
  assert.equal(policy.policy.rules[0].sourceKey, "email-agent");
  assert.equal(policy.policy.rules[0].merchantNorm, "bell");
  assert.equal(policy.policy.rules[0].perTxCents, 20000);
});
