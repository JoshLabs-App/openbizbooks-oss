// 用途：首跑漏斗埋点聚合（只存步骤+语言+省份大类的日计数，无金额/商家/PII/用户标识）。
import { json } from "./http.js";

export const FUNNEL_STEPS = new Set([
  "meet_start", "step_ownerName", "step_regionTax", "step_industry", "step_taxRegistered",
  "step_fiscalCurrency", "step_moneyChannels", "step_firstEntry", "step_connectAi",
  "meet_done", "meet_later", "first_entry_typed", "first_entry_receipt", "connect_ai_opened",
  "login_code_requested",
]);

export function sanitizeFunnelEvent(raw) {
  const step = String(raw?.step || "");
  if (!FUNNEL_STEPS.has(step)) return null;
  const lang = raw?.lang === "zh" ? "zh" : "en";
  const rc = String(raw?.regionClass || "").toUpperCase();
  const regionClass = /^[A-Z]{2}$/.test(rc) ? rc : "other";
  return { step, lang, regionClass };
}

export async function ensureFunnelTable(env) {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS funnel_counts (
       day TEXT NOT NULL, step TEXT NOT NULL, lang TEXT NOT NULL, region_class TEXT NOT NULL,
       n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, step, lang, region_class))`,
  ).run();
}

export async function handleFunnelRoutes(request, env, path) {
  if (path !== "/v1/funnel/events" || request.method !== "POST") return null;
  const body = await request.json().catch(() => ({}));
  const events = (Array.isArray(body.events) ? body.events : []).slice(0, 20)
    .map(sanitizeFunnelEvent).filter(Boolean);
  if (!events.length) return json({ ok: true, accepted: 0 });
  await ensureFunnelTable(env);
  const day = new Date().toISOString().slice(0, 10);
  for (const ev of events) {
    await env.DB.prepare(
      `INSERT INTO funnel_counts (day, step, lang, region_class, n) VALUES (?, ?, ?, ?, 1)
       ON CONFLICT(day, step, lang, region_class) DO UPDATE SET n = n + 1`,
    ).bind(day, ev.step, ev.lang, ev.regionClass).run();
  }
  return json({ ok: true, accepted: events.length });
}

export async function funnelSummary(env, day) {
  try {
    await ensureFunnelTable(env);
    const rows = await env.DB.prepare(
      "SELECT step, lang, SUM(n) AS n FROM funnel_counts WHERE day = ? GROUP BY step, lang ORDER BY step, lang",
    ).bind(day).all();
    return (rows.results || []).map((r) => ({ step: r.step, lang: r.lang, count: Number(r.n || 0) }));
  } catch {
    return [];
  }
}
