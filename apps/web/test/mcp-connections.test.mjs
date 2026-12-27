// 用途：P0-3——外部 AI 连接 UI 的纯格式化（scope/状态/类型标签）与 cloud-sync 连接管理客户端方法。
import test from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
const { scopeLabel, connectionKindLabel, connectionStatusLabel, auditOutcomeLabel, connectionSummary, deadProposalStateLabel, deadProposalToolLabel, deadProposalSummary } =
  await import('../src/mcp-connection-format.mjs');
const { CloudSync } = await import('../src/cloud-sync.mjs');

test('连接标签：scope/类型/状态/审计结果中文口径', () => {
  assert.equal(scopeLabel(['read']), '只读查账');
  assert.equal(scopeLabel(['propose']), '提议记账');
  assert.equal(scopeLabel(['read', 'propose']), '只读查账 + 提议记账');
  assert.equal(scopeLabel([]), '无权限');
  assert.equal(connectionKindLabel('oauth'), 'OAuth 连接');
  assert.equal(connectionKindLabel('static'), '静态令牌');
  assert.equal(connectionKindLabel('legacy'), '旧版令牌');
  assert.equal(connectionStatusLabel('active'), '生效中');
  assert.equal(connectionStatusLabel('expired'), '已过期');
  assert.equal(connectionStatusLabel('revoked'), '已撤销');
  assert.equal(auditOutcomeLabel('scope_denied'), '权限不足被拒');
  assert.equal(auditOutcomeLabel('rate_limited'), '太频繁被限速');
  assert.equal(
    connectionSummary({ kind: 'oauth', bookId: 'default', scopes: ['read'], status: 'active' }),
    'OAuth 连接 · 账本 default · 只读查账 · 生效中',
  );
});

test('cloud-sync 连接管理：列表/撤销/审计/静态令牌带 scope 与有效期', async () => {
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
    const payload = url.endsWith('/v1/mcp/connections') && (opts.method || 'GET') === 'GET'
      ? { connections: [{ id: 'conn_1', label: 'Claude', kind: 'oauth', scopes: ['read'], status: 'active' }] }
      : url.includes('/v1/mcp/audit')
        ? { audit: [{ tool: 'get_system_manifest', outcome: 'ok' }] }
        : url.endsWith('/v1/mcp/tokens')
          ? { token: 'obb_mcp_x', scopes: ['read'], expiresAt: 123 }
          : { ok: true, revoked: true };
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => payload };
  };
  const cloud = new CloudSync({ kernel: { call: () => ({ books: [{ bookId: 'default', localOnly: false }] }) }, bookId: 'default', capsules: [] });
  cloud.token = 'owner-token';
  const conns = await cloud.mcpConnections();
  assert.equal(conns[0].label, 'Claude');
  await cloud.revokeMcpConnection('conn_1');
  const audit = await cloud.mcpAudit(20);
  assert.equal(audit[0].outcome, 'ok');
  const issued = await cloud.mcpToken('外部 AI 连接', { scopes: ['read'], expiresInDays: 30 });
  assert.deepEqual(issued.scopes, ['read']);
  assert.deepEqual(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`), [
    'GET /v1/mcp/connections',
    'DELETE /v1/mcp/connections/conn_1',
    'GET /v1/mcp/audit',
    'POST /v1/mcp/tokens',
  ]);
  assert.deepEqual(calls[3].body, { label: '外部 AI 连接', bookId: 'default', scopes: ['read'], expiresInDays: 30 });
});

test('P0-5 死信：状态/动作标签与一行摘要', () => {
  assert.equal(deadProposalStateLabel('expired'), '已过期');
  assert.equal(deadProposalStateLabel('failed_on_device'), '出卡失败');
  assert.equal(deadProposalToolLabel('propose_expense'), '记一笔支出');
  assert.equal(deadProposalToolLabel('manage_workspace_preference'), '改设置');
  assert.equal(
    deadProposalSummary({ tool: 'propose_expense', bookName: '我的账本', state: 'expired', argsSummary: { merchant: 'Shell', amount: '20.00', date: '2026-11-20' } }),
    '记一笔支出 · 账本 我的账本 · 已过期 · Shell · $20.00 · 2026-11-20',
  );
  assert.equal(
    deadProposalSummary({ tool: 'manage_workspace_preference', bookId: 'default', state: 'failed_on_device', argsSummary: { setting: 'tax_method' } }),
    '改设置 · 账本 default · 出卡失败 · tax_method',
  );
});

test('P0-5 死信客户端：列表/重提/清除走 /v1/mcp-inbox/dead', async () => {
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET' });
    const payload = url.endsWith('/v1/mcp-inbox/dead') && (opts.method || 'GET') === 'GET'
      ? { items: [{ id: 'mi_1', state: 'expired' }] }
      : { ok: true };
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => payload };
  };
  const cloud = new CloudSync({ kernel: { call: () => ({ books: [{ bookId: 'default', localOnly: false }] }) }, bookId: 'default', capsules: [] });
  cloud.token = 'owner-token';
  assert.equal((await cloud.deadProposals())[0].id, 'mi_1');
  await cloud.requeueDeadProposal('mi_1');
  await cloud.clearDeadProposal('mi_1');
  assert.deepEqual(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`), [
    'GET /v1/mcp-inbox/dead',
    'POST /v1/mcp-inbox/dead/mi_1/requeue',
    'DELETE /v1/mcp-inbox/dead/mi_1',
  ]);
});
