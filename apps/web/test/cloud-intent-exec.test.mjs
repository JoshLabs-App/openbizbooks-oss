// 用途：云端意图结果在网页端的通用落地——反问原样显示、缺信息先问、写类只出待确认卡、计划里被拿掉的发送步骤给出说明。
import test from 'node:test';
import assert from 'node:assert/strict';

if (typeof globalThis.window === 'undefined') {
  globalThis.window = globalThis;
  globalThis.matchMedia = () => ({ matches: false });
  globalThis.addEventListener = () => {};
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };
}
const { isGenericIntentTool, showCloudQuestion, askMissingFirst, runGenericIntent } = await import('../src/cloud-intent-exec.mjs');

function mkEnv(callResult = { proposalId: 'p1' }) {
  const log = { said: [], calls: [], refreshed: 0 };
  return {
    log,
    env: {
      say: (u, a, extra = {}) => log.said.push({ u, a, ...extra }),
      refresh: () => { log.refreshed += 1; },
      callTool: (name, args) => { log.calls.push({ name, args }); return callResult; },
      act: (fn) => fn(),
      persist: () => {},
      uid: () => 'k1',
    },
  };
}

test('哪些工具走通用落地：新工具和计划走，专有界面的 4 个与普通 propose_* 不走', () => {
  for (const t of ['void_entry', 'amend_entry', 'close_period', 'propose_plan', 'get_year_end_forms', 'deliver_document']) assert.equal(isGenericIntentTool(t), true, t);
  for (const t of ['query_ledger', 'get_tax_and_cashflow_status', 'manage_probe_alert', 'manage_workspace_preference', 'propose_expense', 'propose_invoice', null]) assert.equal(isGenericIntentTool(t), false, String(t));
  // P0-6：老板专用工具永不走云端意图落地，云端 AI 不能借本机 owner 身份确认卡片。
  for (const t of ['resolve_proposal', 'mark_delivery']) assert.equal(isGenericIntentTool(t), false, t);
});

test('云端反问/拒绝：原话放进对话，不再去问求解器；没有 question 则不处理', () => {
  const { env, log } = mkEnv();
  assert.equal(showCloudQuestion('转了3000给老王', { tool: null, question: '这笔转账我拿不准方向' }, env), true);
  assert.equal(log.said[0].a, '这笔转账我拿不准方向');
  assert.equal(showCloudQuestion('x', { tool: null }, env), false);
});

test('缺必填（找不到是哪一笔）：先问，绝不调用任何写入工具', () => {
  const { env, log } = mkEnv();
  const i = { tool: 'void_entry', args: {}, missing: ['tx_id'] };
  assert.equal(runGenericIntent(i, '把上一笔删掉', env), true);
  assert.equal(log.calls.length, 0);
  assert.match(log.said[0].a, /哪一笔/);
  assert.equal(askMissingFirst({ tool: 'x' }, 'y', env), false);
});

test('写类工具：调内核后只说「已生成待确认卡片」，带上计划里对外发送步骤的说明', () => {
  const { env, log } = mkEnv({ proposalId: 'p9' });
  runGenericIntent({ tool: 'propose_plan', args: { title: 't', steps: [] }, note: '其中「发送」对外发送，计划确认后再单独出一张发送确认卡' }, '开发票并发出', env);
  assert.equal(log.calls[0].name, 'propose_plan');
  assert.equal(log.calls[0].args.idempotency_key, 'k1');
  assert.match(log.said[0].a, /待确认卡片/);
  assert.match(log.said[0].a, /对外发送/);
  assert.equal(log.said[0].kind, 'proposal_staged');
  assert.doesNotMatch(log.said[0].a, /已入账|已发出/);
});

test('只读工具：显示内核给的摘要，不冒充待确认卡', () => {
  const { env, log } = mkEnv({ summary: '10 月关账清单：2 项待办' });
  runGenericIntent({ tool: 'get_period_checklist', args: {} }, '这个月账平了吗', env);
  assert.equal(log.said[0].a, '10 月关账清单：2 项待办');
  assert.equal(log.said[0].kind, undefined);
});
