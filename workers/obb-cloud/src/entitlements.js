// 用途：权益/计费基础设施（P1-5）：套餐与限额可配置，默认全员 free 且不收费；价格数字未定，不在此写死售价。
import { json } from "./http.js";

// 默认权益：与上线前口径一致（AI 300 次/天、功能全开）。改限额走 env ENTITLEMENTS_JSON 覆盖，无需发版。
export const DEFAULT_PLANS = {
  free: {
    id: "free",
    label: "Free to start",
    price: null, // 价格未定：null = 不收费，不展示售价
    limits: { aiCallsPerDay: 300, books: null, mcpConnections: null, fileRetentionDays: 90 },
    features: { mcp: true, cpaPortal: true, bankImport: true, trustPolicy: true, multiDeviceSync: true },
  },
};

export function loadPlans(env) {
  try {
    const raw = env?.ENTITLEMENTS_JSON;
    if (!raw) return DEFAULT_PLANS;
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    const plans = { ...DEFAULT_PLANS };
    for (const [id, plan] of Object.entries(parsed || {})) {
      plans[id] = {
        ...DEFAULT_PLANS.free, ...plan, id,
        limits: { ...DEFAULT_PLANS.free.limits, ...(plan?.limits || {}) },
        features: { ...DEFAULT_PLANS.free.features, ...(plan?.features || {}) },
      };
    }
    return plans;
  } catch {
    return DEFAULT_PLANS;
  }
}

export async function planForUser(env, userId) {
  const plans = loadPlans(env);
  try {
    await env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS user_plans (user_id TEXT PRIMARY KEY, plan TEXT NOT NULL, updated_at INTEGER NOT NULL)",
    ).run();
    const row = await env.DB.prepare("SELECT plan FROM user_plans WHERE user_id = ?").bind(userId).first();
    if (row?.plan && plans[row.plan]) return plans[row.plan];
  } catch { /* 表未建/读失败一律 free，绝不误伤现有用户 */ }
  return plans.free;
}

export async function aiDailyLimit(env, userId) {
  if (userId === "eval-ci") return 5000;
  const plan = await planForUser(env, userId);
  const n = Number(plan.limits.aiCallsPerDay);
  return Number.isFinite(n) && n > 0 ? n : 300;
}

export async function handleEntitlementRoutes(request, env, path, session) {
  if (path !== "/v1/entitlements" || request.method !== "GET") return null;
  if (!session) return json({ error: "Unauthorized" }, 401);
  const plan = await planForUser(env, session.user_id);
  const day = new Date().toISOString().slice(0, 10);
  let used = 0;
  try {
    const row = await env.DB.prepare("SELECT calls FROM ai_usage WHERE user_id = ? AND day = ?")
      .bind(session.user_id, day).first();
    used = Number(row?.calls || 0);
  } catch { /* 用量读不到按 0 展示 */ }
  return json({
    plan: plan.id,
    label: plan.label,
    price: plan.price,
    billing: plan.price === null ? "free_to_start" : "paid",
    limits: plan.limits,
    features: plan.features,
    usage: { aiCallsToday: used, aiCallsPerDay: plan.limits.aiCallsPerDay, day },
  });
}
