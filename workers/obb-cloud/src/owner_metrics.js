// 用途：主人端（feedback.joshlabs.app）只读业务汇总与待办结单接口（令牌不匹配回 404，源头邮箱脱敏）。
import { json, timingSafeEqualStr } from "./http.js";
import { redact } from "./cloud.js";
import { funnelSummary } from "./funnel.js";

const TZ = "America/Toronto";
export const PR_ONLY_DOMAINS = new Set(["ledger-and-invariants", "tax-and-payroll", "auth", "schema"]);

function torontoYesterday(nowMs = Date.now()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(nowMs));
  const get = (t) => parts.find((p) => p.type === t)?.value || "";
  const dt = new Date(Date.UTC(Number(get("year")), Number(get("month")) - 1, Number(get("day")), 12, 0, 0));
  dt.setUTCDate(dt.getUTCDate() - 1);
  return dt.toISOString().slice(0, 10);
}

export function torontoDayBoundsMs(dayStr) {
  const [y, m, d] = dayStr.split("-").map(Number);
  const findMidnight = (yy, mm, dd) => {
    for (const h of [4, 5, 3, 6]) {
      const ts = Date.UTC(yy, mm - 1, dd, h, 0, 0, 0);
      const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: TZ,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        hour12: false,
      }).formatToParts(new Date(ts));
      const v = (t) => Number(parts.find((p) => p.type === t)?.value ?? -1);
      const hr = v("hour") === 24 ? 0 : v("hour");
      if (v("year") === yy && v("month") === mm && v("day") === dd && hr === 0) return ts;
    }
    return Date.UTC(yy, mm - 1, dd, 5, 0, 0, 0);
  };
  const startMs = findMidnight(y, m, d);
  const next = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  next.setUTCDate(next.getUTCDate() + 1);
  const endMs = findMidnight(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate());
  return { startMs, endMs };
}

export function maskEmail(raw) {
  const s = String(raw || "").trim();
  const at = s.indexOf("@");
  if (at <= 0) return "u***";
  return `${s.charAt(0)}***@${s.slice(at + 1)}`;
}

export function verifyOwnerMetricsAuth(request, env) {
  const expected = String(env.OWNER_METRICS_TOKEN || "").trim();
  const auth = request.headers.get("Authorization") || "";
  const supplied = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  return Boolean(expected && supplied && timingSafeEqualStr(supplied, expected));
}

export function buildOptimizeInstruction(issue) {
  const domain = String(issue.target_domain || "self-evolve").trim() || "self-evolve";
  const reqText = String(issue.redacted_request || "").slice(0, 160);
  const probes = String(issue.active_probes_json || "[]").slice(0, 160);
  return [
    `[OpenBizBooks 业务自愈] 工单 ${issue.issue_hash} (kind=${issue.kind || "evolution_issue"}, hits=${issue.hit_count || 1}, domain=${domain})`,
    `用户脱敏诉求: ${reqText}`,
    `触发探针: ${probes}`,
    "要求: 仅修改业务层前端或云端 AI 路由代码与对应单测，定位为何触发兜底并修复体验，确保 npm run check 通过。",
  ].join("\n");
}

export async function handleOwnerMetrics(request, env, url) {
  if (!verifyOwnerMetricsAuth(request, env)) {
    return new Response("Not Found", { status: 404 });
  }

  const rawDay = url.searchParams.get("day") || "";
  const day = /^\d{4}-\d{2}-\d{2}$/.test(rawDay) ? rawDay : torontoYesterday();
  const { startMs, endMs } = torontoDayBoundsMs(day);
  const startIso = new Date(startMs).toISOString();
  const endIso = new Date(endMs).toISOString();

  const [signupRow, activeRow, opsRow, errRow, openIssues, recentUsers] = await Promise.all([
    env.DB.prepare(`SELECT COUNT(*) AS n FROM users WHERE created_at >= ?1 AND created_at < ?2`)
      .bind(startMs, endMs)
      .first(),
    env.DB.prepare(
      `SELECT COUNT(DISTINCT uid) AS n FROM (
         SELECT user_id AS uid FROM sessions WHERE last_seen_at >= ?1 AND last_seen_at < ?2
         UNION
         SELECT user_id AS uid FROM books WHERE updated_at >= ?1 AND updated_at < ?2
         UNION
         SELECT user_id AS uid FROM ai_usage WHERE day = ?3
       )`,
    )
      .bind(startMs, endMs, day)
      .first(),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM ledger_ops WHERE created_at >= ?1 AND created_at < ?2`)
      .bind(startIso, endIso)
      .first(),
    env.DB.prepare(
      `SELECT COUNT(*) AS n FROM evolution_issues WHERE status = 'open' AND updated_at >= ?1 AND updated_at < ?2`,
    )
      .bind(startMs, endMs)
      .first(),
    env.DB.prepare(
      `SELECT issue_hash, kind, redacted_request, active_probes_json, target_domain, hit_count, created_at FROM evolution_issues WHERE status = 'open' ORDER BY updated_at DESC LIMIT 10`,
    ).all(),
    env.DB.prepare(`SELECT email, created_at FROM users ORDER BY created_at DESC LIMIT 8`).all(),
  ]);

  return json({
    app: "openbizbooks",
    day,
    generatedAt: Date.now(),
    metrics: {
      signups: { label: "注册", value: Number(signupRow?.n || 0) },
      active: { label: "活跃", value: Number(activeRow?.n || 0) },
      core: { label: "记账笔数", value: Number(opsRow?.n || 0) },
      errors: { label: "待解缺口", value: Number(errRow?.n || 0) },
    },
    pending: (openIssues.results || []).map((i) => {
      const domain = String(i.target_domain || "").trim();
      const autoOptimize = !PR_ONLY_DOMAINS.has(domain);
      return {
        id: i.issue_hash,
        kind: i.kind || "evolution_issue",
        title: "AI 未决财务需求",
        detail: `${String(i.redacted_request || "").slice(0, 80)}（${i.hit_count} 次）`,
        since: Number(i.created_at || startMs),
        link: "https://openbizbooks.com",
        autoOptimize,
        resolvable: true,
        optimizeInstruction: buildOptimizeInstruction(i),
      };
    }),
    funnel: await funnelSummary(env, day),
    recent: (recentUsers.results || []).map((u) => ({
      kind: "signup",
      at: Number(u.created_at || 0),
      title: "新账本账号",
      detail: maskEmail(u.email),
    })),
  });
}

export async function handleOwnerPendingResolve(request, env) {
  if (!verifyOwnerMetricsAuth(request, env)) {
    return new Response("Not Found", { status: 404 });
  }
  const body = await request.json().catch(() => ({}));
  const id = String(body.id || "").trim().slice(0, 48);
  if (!id) return json({ error: "id is required", code: "INVALID_INPUT" }, 400);

  const resolution = body.resolution === "dismissed" ? "dismissed" : "shipped";
  const cleanNote = redact(String(body.note || "").trim().slice(0, 200)).text;
  const fixedPackId = resolution === "dismissed" ? "" : String(body.version || "").trim().slice(0, 64);
  const note = resolution === "dismissed"
    ? `[dismissed] ${cleanNote || "主人已在 Bibi 看板忽略结单"}`.trim()
    : `[bibi] ${cleanNote || "已通过 Bibi 修复并上线"}`.trim();

  const res = await env.DB.prepare(
    `UPDATE evolution_issues
     SET status = 'shipped', fixed_pack_id = ?, resolution_note = ?, updated_at = ?
     WHERE issue_hash = ?`,
  )
    .bind(fixedPackId, note.slice(0, 240), Date.now(), id)
    .run();

  return json({
    ok: true,
    id,
    status: "shipped",
    resolution,
    changes: Number(res?.meta?.changes || 0),
  });
}
