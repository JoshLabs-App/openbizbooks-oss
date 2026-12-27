// P1 信任策略引擎：分级判定矩阵、额度边界、默认零额度、永不自动、批量部分失败、
// 整批撤销、信任分、邮件计数口径（云端侧）、中英 UI 文案覆盖。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const {
  evaluateTrustPolicy, trustScore, runBatchResolve, runBatchUndo, normalizeMerchantKey,
  NEVER_AUTO_TOOLS, TRUST_HARD_PER_TX_CENTS,
} = await import('../src/trust-policy.mjs');

const here = path.dirname(fileURLToPath(import.meta.url));
const TODAY = '2026-12-26';
const expenseCard = (over = {}) => ({
  proposalId: 'p1', toolName: 'propose_expense', actionKind: 'post_journal',
  totalCents: 4000, currency: 'CAD', confidence: 0.95, warnings: [],
  payload: { entryKind: 'expense', date: '2026-12-25', merchant: 'Bell', expenseAccount: '9220', paymentAccount: '1000' },
  ...over,
});
const rule = (over = {}) => ({
  id: 'r1', sourceKey: 'conn1', category: 'expense', merchantNorm: '', accountCode: '',
  enabled: true, perTxCents: 5000, dailyCents: 10000, ...over,
});
const policy = (...rules) => ({ version: 3, rules });
const judge = (over = {}) => evaluateTrustPolicy({
  policy: policy(rule()), usageByRule: {}, card: expenseCard(),
  sourceKey: 'conn1', bookCurrency: 'CAD', today: TODAY, ...over,
});

test('默认零额度：无规则/新连接一律人工', () => {
  assert.equal(judge({ policy: { version: 0, rules: [] } }).reason, 'no_policy_rule');
  assert.equal(judge({ policy: null }).decision, 'manual');
  assert.equal(judge({ sourceKey: 'brand-new-conn' }).reason, 'no_policy_rule');
  assert.equal(judge({ sourceKey: '' }).reason, 'unknown_source');
});

test('额度内小额自动；单笔/每日边界逐分判定', () => {
  const ok = judge();
  assert.equal(ok.decision, 'auto');
  assert.equal(ok.policyVersion, 3);
  assert.equal(ok.usageAfterCents, 4000);
  assert.equal(judge({ card: expenseCard({ totalCents: 5000 }) }).decision, 'auto', '等于单笔上限可自动');
  assert.equal(judge({ card: expenseCard({ totalCents: 5001 }) }).reason, 'over_per_tx_limit');
  assert.equal(judge({ usageByRule: { r1: 6000 } }).decision, 'auto', '6000+4000=每日上限可自动');
  assert.equal(judge({ usageByRule: { r1: 6001 } }).reason, 'over_daily_limit');
  assert.equal(judge({ usageByRule: { r1: 10000 } }).reason, 'over_daily_limit');
});

test('跨日额度重置（usage 按 day_key 计，新的一天从零）', () => {
  // 设备按本地日期向云端取 usageByRule；新一天云端返回空 usage。
  assert.equal(judge({ usageByRule: {}, today: '2026-12-27' }).decision, 'auto');
  assert.equal(judge({ usageByRule: { r1: 10000 }, today: '2026-12-26' }).decision, 'manual');
});

test('永不自动类别：工资/税务/删除/对外发送/设置/跨账本/计划，策略也放宽不了', () => {
  const wideOpen = policy(rule({ category: 'any', perTxCents: TRUST_HARD_PER_TX_CENTS, dailyCents: 500000 }));
  for (const toolName of NEVER_AUTO_TOOLS) {
    const v = judge({ policy: wideOpen, card: expenseCard({ toolName }) });
    assert.equal(v.decision, 'manual', toolName);
  }
  for (const toolName of ['propose_pay_run', 'deliver_document', 'void_entry', 'manage_workspace_preference', 'transfer_between_books']) {
    assert.equal(judge({ policy: wideOpen, card: expenseCard({ toolName }) }).reason, 'never_auto_category', toolName);
  }
  // 收款核销（record_doc_payment）与自定义分录、资产/贷款类也不自动
  assert.equal(judge({ card: expenseCard({ toolName: 'propose_income_or_payment', actionKind: 'record_doc_payment' }) }).decision, 'manual');
  assert.equal(judge({ card: expenseCard({ payload: { entryKind: 'expense', date: '2026-12-25', merchant: 'Bell', expenseAccount: '9220', lines: [{}, {}] } }) }).reason, 'custom_journal');
  assert.equal(judge({ card: expenseCard({ payload: { entryKind: 'expense', date: '2026-12-25', merchant: 'Bank', expenseAccount: '2400', bookKind: 'loan' } }) }).decision, 'manual');
});

test('异常降级人工：未知金额/多币种/敏感科目/重复/反常/低把握/未来日期', () => {
  assert.equal(judge({ card: expenseCard({ totalCents: 0 }) }).reason, 'unknown_amount');
  assert.equal(judge({ card: expenseCard({ currency: 'USD' }) }).reason, 'currency_mismatch');
  assert.equal(judge({ card: expenseCard({ currency: '' }) }).reason, 'currency_mismatch');
  for (const acct of ['8523', '9200', '9281', '9945', '9060']) {
    const card = expenseCard({ payload: { entryKind: 'expense', date: '2026-12-25', merchant: 'X', expenseAccount: acct } });
    assert.equal(judge({ card }).reason, 'sensitive_account', acct);
  }
  assert.equal(judge({ card: expenseCard({ payload: { entryKind: 'expense', date: '2026-12-25', merchant: 'Bell', expenseAccount: '9220', sameDayMatchCount: 1 } }) }).reason, 'duplicate_suspect');
  assert.equal(judge({ card: expenseCard({ payload: { entryKind: 'expense', date: '2026-12-25', merchant: 'Bell', expenseAccount: '9220', amountAnomaly: { ratio: 3 } } }) }).reason, 'amount_anomaly');
  assert.equal(judge({ card: expenseCard({ confidence: 0.5 }) }).reason, 'low_confidence');
  assert.equal(judge({ card: expenseCard({ warnings: [{ code: 'X' }] }) }).reason, 'card_warning');
  assert.equal(judge({ card: expenseCard({ payload: { entryKind: 'expense', date: '2027-01-01', merchant: 'Bell', expenseAccount: '9220' } }) }).reason, 'future_date');
  assert.equal(judge({ card: expenseCard({ totalCents: TRUST_HARD_PER_TX_CENTS + 1 }) }).reason, 'over_hard_cap');
});

test('商家/科目收窄与最具体规则优先（窄规则不 fallthrough 到宽规则）', () => {
  const narrow = rule({ id: 'narrow', merchantNorm: 'bell', perTxCents: 3000, dailyCents: 3000 });
  const broad = rule({ id: 'broad', perTxCents: 9000, dailyCents: 9000 });
  assert.equal(judge({ policy: policy(broad, narrow) }).reason, 'over_per_tx_limit', 'Bell 4000 超窄规则 3000，不借宽规则');
  const other = expenseCard({ payload: { entryKind: 'expense', date: '2026-12-25', merchant: 'Rogers', expenseAccount: '9220' } });
  assert.equal(judge({ policy: policy(broad, narrow), card: other }).decision, 'auto');
  const acctRule = rule({ id: 'acct', accountCode: '8811' });
  assert.equal(judge({ policy: policy(acctRule) }).reason, 'no_policy_rule', '科目不符不匹配');
  const disabled = rule({ id: 'off', merchantNorm: 'bell', enabled: false });
  assert.equal(judge({ policy: policy(broad, disabled) }).reason, 'rule_disabled', '明确暂停的窄规则挡住宽规则');
  assert.equal(normalizeMerchantKey('Bell Canada!'), 'bell canada');
});

test('收入类：新收入可自动，科目不对不自动', () => {
  const income = expenseCard({
    toolName: 'propose_income_or_payment',
    payload: { entryKind: 'income', date: '2026-12-25', customer: 'Acme', revenueAccount: '4000' },
  });
  assert.equal(judge({ policy: policy(rule({ category: 'income' })), card: income }).decision, 'auto');
  assert.equal(judge({ card: income }).reason, 'no_policy_rule', '只有支出规则时收入不自动');
});

test('批量批准/拒绝：部分失败不回滚成功项，逐笔回执', () => {
  const items = [{ proposalId: 'a', title: 'A' }, { proposalId: 'b', title: 'B' }, { proposalId: 'c', title: 'C' }];
  const done = [];
  const result = runBatchResolve(items, (item) => {
    if (item.proposalId === 'b') throw Object.assign(new Error('期间已关账'), { code: 'PERIOD_LOCKED' });
    done.push(item.proposalId);
    return { ok: true };
  });
  assert.deepEqual(done, ['a', 'c'], '失败前后的成功项都保留');
  assert.equal(result.ok.length, 2);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].item.proposalId, 'b');
  assert.match(result.failed[0].error, /关账/);
});

test('整批撤销：逐笔结果、已撤销跳过（重复撤销幂等）、锁定逐笔拒绝', () => {
  const items = [
    { id: 't1', state: 'posted' }, { id: 't2', state: 'undone' }, { id: 't3', state: 'posted' },
  ];
  const voided = [];
  const result = runBatchUndo(items, (item) => {
    if (item.id === 't3') throw new Error('已发放单据锁定');
    voided.push(item.id);
  });
  assert.deepEqual(voided, ['t1']);
  assert.equal(result.skipped.length, 1);
  assert.equal(result.failed[0].item.id, 't3');
  const again = runBatchUndo(items.map((i) => ({ ...i, state: 'undone' })), () => { throw new Error('不该调用'); });
  assert.equal(again.skipped.length, 3);
  assert.equal(again.failed.length, 0);
});

test('信任分：只建议不自动提额；改后批准半分、驳回/撤销拉低', () => {
  assert.equal(trustScore({}).suggestion, 'insufficient');
  assert.equal(trustScore({ approved: 3 }).suggestion, 'insufficient');
  const good = trustScore({ approved: 18, modified: 2 });
  assert.equal(good.score, 95);
  assert.equal(good.suggestion, 'consider_small_auto');
  const poor = trustScore({ approved: 2, rejected: 6, undone: 2 });
  assert.ok(poor.score < 70);
  assert.equal(poor.suggestion, 'keep_manual');
});

test('中英 UI：信任策略新文案在词典里有英文', async () => {
  const { DICT_6 } = await import('../src/i18n-dict-6.mjs');
  for (const zh of ['自动入账规则（信任额度）', '自动入账记录', '撤销整批', '全部驳回', '信任分', '添加规则', '专属收票邮箱']) {
    assert.ok(DICT_6[zh] && !/[\u4e00-\u9fa5]/.test(DICT_6[zh]), zh);
  }
  const ui = fs.readFileSync(path.join(here, '../src/trust-policy-ui.mjs'), 'utf8');
  assert.ok(!/微内核|沙盒|token/i.test(ui), '界面不泄漏工程黑话');
});

test('设备扫批：额度内自动批准并排审计队列，超限留卡人工', async () => {
  const store = new Map([['obb_cloud_token', 'owner-token']]);
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  const { CloudSync, rememberInboxCard, pendingTrustAudit, pendingResolutions } = await import('../src/cloud-sync.mjs');
  rememberInboxCard('mi_auto', 'p_auto', 'default', null, { sourceKey: 'conn1', tool: 'propose_expense', payloadHash: 'h1' });
  rememberInboxCard('mi_big', 'p_big', 'default', null, { sourceKey: 'conn1', tool: 'propose_expense', payloadHash: 'h2' });
  const cards = [
    { ...expenseCard(), proposalId: 'p_auto', totalCents: 4000 },
    { ...expenseCard(), proposalId: 'p_big', totalCents: 9000 },
  ];
  const resolved = [];
  const kernel = {
    call(method, params) {
      if (method === 'sync.preparePush') return { books: [{ id: 'default', currency: 'CAD' }], cursors: {} };
      if (params.name === 'list_pending_proposals') return { proposals: cards.filter((c) => !resolved.includes(c.proposalId)) };
      if (params.name === 'resolve_proposal') {
        resolved.push(params.arguments.proposal_id);
        return { summary: '已确认入账', proposal: { resolvedEntityType: 'transaction', resolvedEntityId: `tx_${params.arguments.proposal_id}` } };
      }
      throw new Error(`unexpected ${method} ${params.name}`);
    },
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => ({
    ok: true, status: 200,
    headers: { get: () => 'application/json' },
    json: async () => ({
      ok: true, version: 1,
      policy: { rules: [rule()] }, usageByRule: {},
    }),
  });
  try {
    const cloud = new CloudSync({ kernel, bookId: 'default', capsules: [] });
    const sweep = await cloud.trustAutoSweep([{ id: 'default', currency: 'CAD' }]);
    assert.equal(sweep.autoPosted, 1, '只有额度内小额自动入账');
    assert.deepEqual(resolved, ['p_auto'], '超限卡留人工');
    const audit = pendingTrustAudit();
    assert.equal(audit.length, 1);
    assert.equal(audit[0].batchId, sweep.batchId);
    assert.equal(audit[0].entityId, 'tx_p_auto');
    assert.equal(audit[0].policyVersion, 1);
    assert.equal(audit[0].payloadHash, 'h1');
    const resolutions = pendingResolutions();
    assert.equal(resolutions.length, 1);
    assert.equal(resolutions[0].auto, true, '自动入账回执标记 auto，外部 AI 可查 approved');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('directPost switch: ordinary proposals auto-post, hard lines stay manual', () => {
  const policy = { version: 2, rules: [], directPost: true };
  const expense = { toolName: 'propose_expense', actionKind: 'post_journal', totalCents: 500000, currency: 'CAD', confidence: 0.5,
    payload: { merchant: 'Home Depot', expenseAccount: '8810', date: '2026-12-27' } };
  const v = evaluateTrustPolicy({ policy, card: expense, sourceKey: 'conn1', bookCurrency: 'CAD', today: '2026-12-27' });
  assert.equal(v.decision, 'auto');
  assert.equal(v.reason, 'direct_post_owner_switch');
  for (const toolName of ['propose_pay_run', 'prepare_tax_return', 'void_entry', 'deliver_document', 'manage_book', 'manage_workspace_preference', 'transfer_between_books']) {
    const hard = evaluateTrustPolicy({ policy, card: { ...expense, toolName }, sourceKey: 'conn1', bookCurrency: 'CAD', today: '2026-12-27' });
    assert.equal(hard.decision, 'manual', toolName);
    assert.equal(hard.reason, 'never_auto_category', toolName);
  }
  const off = evaluateTrustPolicy({ policy: { version: 2, rules: [], directPost: false }, card: expense, sourceKey: 'conn1', bookCurrency: 'CAD', today: '2026-12-27' });
  assert.equal(off.decision, 'manual', 'default off stays manual');
});
