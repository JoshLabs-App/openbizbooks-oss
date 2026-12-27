// 用途：外部 AI 连接列表的纯格式化（scope/状态/类型中文标签与一行摘要），无 DOM 依赖可单测。
// 英文模式由 i18n 词典翻译这些中文原文。

export function scopeLabel(scopes) {
  const list = Array.isArray(scopes) ? scopes : [];
  const parts = [];
  if (list.includes('read')) parts.push('只读查账');
  if (list.includes('propose')) parts.push('提议记账');
  return parts.join(' + ') || '无权限';
}

export function connectionKindLabel(kind) {
  return { oauth: 'OAuth 连接', static: '静态令牌', legacy: '旧版令牌' }[kind] || '连接';
}

export function connectionStatusLabel(status) {
  return { active: '生效中', expired: '已过期', revoked: '已撤销' }[status] || status || '';
}

export function auditOutcomeLabel(outcome) {
  return {
    ok: '成功', error: '出错', tool_error: '工具报错', scope_denied: '权限不足被拒',
    rate_limited: '太频繁被限速', book_scope_denied: '跨账本被拒',
  }[outcome] || outcome || '';
}

/** 连接一行摘要：类型 · 账本 · 权限 · 状态（日期由调用方按本地时区拼）。 */
export function connectionSummary(conn) {
  return `${connectionKindLabel(conn.kind)} · 账本 ${conn.bookId || '最近一本'} · ${scopeLabel(conn.scopes)} · ${connectionStatusLabel(conn.status)}`;
}

/** P0-5 死信（过期/出卡失败）状态标签。 */
export function deadProposalStateLabel(state) {
  return { expired: '已过期', failed_on_device: '出卡失败' }[state] || state || '';
}

const DEAD_TOOL_LABEL = {
  propose_expense: '记一笔支出', propose_income_or_payment: '记一笔收入/收款',
  propose_invoice: '起草发票', propose_pay_run: '发一次工资', propose_plan: '一次办多件事',
  propose_document_transition: '单据状态变更', propose_employee: '新增员工',
  manage_workspace_preference: '改设置', manage_merchant_rule: '商家分类规则', manage_probe_alert: '提醒设置',
};
export function deadProposalToolLabel(tool) {
  return DEAD_TOOL_LABEL[tool] || tool || '';
}

/** 死信一行摘要：动作 · 账本 · 状态 · 关键参数（商家/金额/日期等，服务端已摘选）。 */
export function deadProposalSummary(item) {
  const a = item?.argsSummary || {};
  const bits = [a.merchant || a.customer || a.customer_or_source || a.description || a.setting || a.probe_id || '',
    a.amount ? `$${a.amount}` : '', a.date || ''].filter(Boolean);
  return `${deadProposalToolLabel(item?.tool)} · 账本 ${item?.bookName || item?.bookId || ''} · ${deadProposalStateLabel(item?.state)}${bits.length ? ` · ${bits.join(' · ')}` : ''}`;
}
