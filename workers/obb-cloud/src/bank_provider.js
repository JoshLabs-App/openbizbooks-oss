// 用途：P2-2 银行聚合商供应商无关接口。默认 disabled：未签约/未配置时明确报错，
// 绝不收集银行用户名密码。签约后实现对应 adapter，流水统一走 import_bank_statement
// 确认卡管线（与 CSV/OFX 同一去重/对账语义）。评估结论见 docs/BANK-AND-EXECUTION.md。

export function bankProviderStatus(env) {
  const provider = String(env?.BANK_PROVIDER || "").trim().toLowerCase();
  if (!provider) return { configured: false, provider: null, code: "BANK_PROVIDER_NOT_CONFIGURED",
    message: "Bank feed is not connected yet. Import a CSV/OFX/QIF statement instead (Settings → Bank import & reconciliation)." };
  return { configured: true, provider };
}

function notConfigured(env) {
  const s = bankProviderStatus(env);
  return { ok: false, error: { code: s.code, message: s.message } };
}

/** 以下为 adapter 接口形状；真实实现等签约+合规审查后按供应商文档补，禁止存银行凭证。 */
export async function createLinkToken(env, _userId) { return notConfigured(env); }
export async function exchangePublicToken(env, _userId, _publicToken) { return notConfigured(env); }
export async function syncTransactions(env, _userId, _connectionId) { return notConfigured(env); }
export async function disconnect(env, _userId, _connectionId) { return notConfigured(env); }
