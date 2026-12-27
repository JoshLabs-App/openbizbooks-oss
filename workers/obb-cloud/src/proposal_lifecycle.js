// 用途：P0-5 幂等与提案生命周期硬化——云端存 payload hash，同 key 不同参数明确报
// IDEMPOTENCY_KEY_REUSED（与内核 ai_proposals 口径一致，预览不再误导）；派生 key
// （偏好/规则/提醒/收票）加作用域与参数哈希，终态后释放，不再永久判重复；提案 TTL
// （排队 7 天未被设备取走 / 出卡 30 天老板未决 → expired）由 cron + 惰性判定双路置过期，
// 过期发 proposal.expired Webhook/SSE；死信（过期/失败）老板可在 App 内查看、重提、清除；
// 终态记录保留 180 天后自动清理，inbox 不再无限增长。存量兼容：旧派生 key 行仍可去重，
// 旧行无 payload_hash 时用 args_json 现算比对，不误判冲突。

import { json, sha256Hex } from "./http.js";
import { dispatchProposalEvent, ensureProposalEventTables } from "./proposal_events.js";

export const QUEUED_TTL_MS = 7 * 24 * 3600 * 1000; // 排队未被设备取走：7 天过期
export const WAITING_TTL_MS = 30 * 24 * 3600 * 1000; // 已出卡等老板：30 天过期（云端视角）
export const DERIVED_KEY_GRACE_MS = 5 * 60 * 1000; // 派生 key 终态后 5 分钟内重试仍去重，之后同动作可再提
export const EXPLICIT_KEY_RETENTION_MS = 90 * 24 * 3600 * 1000; // 显式 key 终态后保留 90 天去重
export const TERMINAL_PURGE_MS = 180 * 24 * 3600 * 1000; // 终态记录 180 天后清理

const COLUMNS = [
  ["payload_hash", "TEXT"],
  ["expires_at", "INTEGER"],
  ["expired_at", "INTEGER"],
  ["terminal_at", "INTEGER"],
];

const readyByDb = new WeakMap();
/** 生产表加列（幂等）：新装走 schema.sql，存量靠这里 ALTER，重复列错误吞掉。 */
export function ensureInboxLifecycleColumns(env) {
  let p = readyByDb.get(env.DB);
  if (!p) {
    p = (async () => {
      for (const [name, type] of COLUMNS) {
        try {
          await env.DB.prepare(`ALTER TABLE mcp_inbox ADD COLUMN ${name} ${type}`).run();
        } catch (e) {
          if (!/duplicate column/i.test(String(e?.message || e))) throw e;
        }
      }
      await env.DB.prepare(
        "CREATE INDEX IF NOT EXISTS idx_mcp_inbox_expiry ON mcp_inbox(status, expired_at, created_at)"
      ).run().catch(() => {});
    })().catch((e) => { readyByDb.delete(env.DB); throw e; });
    readyByDb.set(env.DB, p);
  }
  return p;
}

/** 规范化 JSON：键排序递归，数组保序。金额字符串原样（"20.00"≠"20" 视为不同参数，宁可报错不误导）。 */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

// 不进 hash 的易变字段：防重标识本身、预览开关、AI 自由文本理由/来源（重试时常被改写，
// 不代表换了一件事；金额/商家/科目/日期等实质参数全进 hash）。
const HASH_EXCLUDE = new Set(["idempotency_key", "dry_run", "reasoning", "reason", "source_ref"]);

export function payloadForHash(toolName, args) {
  const clean = {};
  for (const [k, v] of Object.entries(args || {})) {
    if (!HASH_EXCLUDE.has(k) && v !== undefined) clean[k] = v;
  }
  return { tool: toolName, args: clean };
}

export async function payloadHash(toolName, args) {
  return sha256Hex(canonicalJson(payloadForHash(toolName, args)));
}

/**
 * 派生 key（外部 AI 没给 idempotency_key 的设置类工具）：作用域 = 工具 + 主体 + 参数哈希，
 * 同一动作重试去重、参数不同是新卡；终态后过宽限期同动作可再提（见 release 逻辑）。
 * 旧格式（pref:<setting>:<value> 等）只作存量去重比对，不再新发。
 */
export async function derivedIdempotencyKey(toolName, args) {
  const hash = (await payloadHash(toolName, args)).slice(0, 16);
  if (toolName === "manage_workspace_preference") {
    return { key: `pref:v2:${String(args.setting || "")}:${hash}`, legacyKey: `pref:${String(args.setting || "")}:${String(args.value ?? "")}` };
  }
  if (toolName === "manage_probe_alert") {
    return { key: `probe:v2:${String(args.probe_id || "auto")}:${String(args.operation || "mute")}:${hash}`, legacyKey: `probe:${String(args.probe_id || "auto")}:${String(args.operation || "mute")}` };
  }
  if (toolName === "manage_merchant_rule") {
    return { key: `rule:v2:${String(args.merchant || "").toLowerCase()}:${hash}`, legacyKey: `rule:${String(args.merchant || "").toLowerCase()}` };
  }
  return { key: `derived:v2:${toolName}:${hash}`, legacyKey: null };
}

const ROW_SELECT = `SELECT i.*, r.outcome, r.proposal_id AS kernel_proposal_id, r.error_code, r.error_message,
  r.attempts, r.updated_at AS receipt_updated_at, res.decision, res.resolved_at
  FROM mcp_inbox i
  LEFT JOIN mcp_inbox_receipts r ON r.inbox_id = i.id
  LEFT JOIN mcp_proposal_resolutions res ON res.inbox_id = i.id`;

async function findByKey(env, userId, bookId, key) {
  try {
    return await env.DB.prepare(`${ROW_SELECT} WHERE i.user_id = ? AND i.book_id = ? AND i.idempotency_key = ?`)
      .bind(userId, bookId, key).first();
  } catch (e) {
    if (!/no such table/i.test(String(e?.message || e))) throw e;
    return env.DB.prepare("SELECT * FROM mcp_inbox WHERE user_id = ? AND book_id = ? AND idempotency_key = ?")
      .bind(userId, bookId, key).first();
  }
}

/** 行的终态时刻（批准/拒绝/过期/出卡失败），未终态返回 null。旧行无 terminal_at 时用回执/决议时刻兜底。 */
export function terminalAtOf(row) {
  if (!row) return null;
  if (row.decision) return row.resolved_at || row.terminal_at || null;
  if (row.expired_at) return row.expired_at;
  if (row.outcome === "failed") return row.terminal_at || row.receipt_updated_at || row.delivered_at || null;
  return null;
}

export function isTerminal(row) {
  return terminalAtOf(row) !== null;
}

/** 对外状态语义（与 get_proposal_status / Webhook 共用一套词）。 */
export function proposalStateOf(row) {
  if (row.decision) return row.decision; // approved | rejected（过期后老板仍批准，决议优先）
  if (row.expired_at) return "expired";
  if (row.outcome === "failed") return "failed_on_device";
  if (row.status === "queued") return row.outcome === "retrying" ? "device_retrying" : "queued_in_cloud";
  if (row.outcome === "staged") return "waiting_for_owner";
  return "delivered_outcome_unknown";
}

export function expiresAtOf(row) {
  if (row.expires_at) return row.expires_at;
  const ttl = row.status === "delivered" || row.outcome === "staged" ? WAITING_TTL_MS : QUEUED_TTL_MS;
  return row.created_at ? row.created_at + ttl : null;
}

async function rowHash(row) {
  if (row.payload_hash) return row.payload_hash;
  // 存量行没存 hash：用队列里的原始参数现算（args_json 含 dry_run，hash 时已排除）
  try {
    return await payloadHash(row.tool_name, JSON.parse(row.args_json || "{}"));
  } catch {
    return null;
  }
}

function conflictResult(row, key) {
  return {
    outcome: "conflict",
    proposalId: row.id,
    state: proposalStateOf(row),
    error: {
      code: "IDEMPOTENCY_KEY_REUSED",
      message: `idempotency_key '${key}' was already used for proposal ${row.id} (${row.tool_name}, state ${proposalStateOf(row)}); this call has different parameters so it was NOT queued and the queued card is unchanged.`,
      recoveryHint: "Use a NEW idempotency_key for a different request; reuse the same key only to retry the identical request. Check the original with get_proposal_status (proposal_id).",
      suggestedTool: "get_proposal_status",
    },
  };
}

/**
 * 入队前判定（不写库）：existing 同参数 → deduplicated；同 key 不同参数 → conflict；
 * 终态且过保留期 → releasable（调用方预览校验通过后再真正释放+入队，避免预览失败先毁旧记录）。
 */
export async function checkIdempotency(env, { userId, bookId, key, legacyKey, hash, derived, now = Date.now(), waitUntil }) {
  await ensureInboxLifecycleColumns(env);
  await expireDueProposals(env, now, { userId, bookId, waitUntil }).catch(() => {});
  let row = await findByKey(env, userId, bookId, key);
  if (!row && legacyKey && legacyKey !== key) {
    const legacy = await findByKey(env, userId, bookId, legacyKey);
    // 存量旧派生 key：未终态且参数相同才去重到旧卡；参数不同/已终态则走新 v2 key，不被旧行永久挡住
    if (legacy && !isTerminal(legacy) && (await rowHash(legacy)) === hash) row = legacy;
  }
  if (!row) return { outcome: "new" };
  const terminalAt = terminalAtOf(row);
  if (terminalAt !== null) {
    const retention = derived ? DERIVED_KEY_GRACE_MS : EXPLICIT_KEY_RETENTION_MS;
    // 终态过保留期：key 释放，同参异参都视为新提议（旧记录归档保留）
    if (now - terminalAt >= retention) return { outcome: "releasable", existing: row };
  }
  if ((await rowHash(row)) !== hash) return conflictResult(row, key);
  return { outcome: "deduplicated", existing: row, proposalId: row.id, state: proposalStateOf(row) };
}

/**
 * 真正入队（预览校验已通过后调用）。releasable 时把旧行 key 改名归档（历史仍可按
 * proposal_id 查），新行用原 key。并发同 key 靠 UNIQUE 兜底：撞上后重判 hash。
 */
export async function enqueueProposal(env, { userId, bookId, toolName, args, key, legacyKey, hash, derived, clientId, inboxId, now = Date.now(), waitUntil }) {
  const pre = await checkIdempotency(env, { userId, bookId, key, legacyKey, hash, derived, now, waitUntil });
  if (pre.outcome === "conflict" || pre.outcome === "deduplicated") return pre;
  if (pre.outcome === "releasable") {
    await env.DB.prepare("UPDATE mcp_inbox SET idempotency_key = ? WHERE id = ?")
      .bind(`${key}#archived:${pre.existing.id}`, pre.existing.id).run();
  }
  const expiresAt = now + QUEUED_TTL_MS;
  const ins = await env.DB.prepare(
    `INSERT INTO mcp_inbox (id, user_id, book_id, tool_name, args_json, idempotency_key, client_id, status, created_at, payload_hash, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?) ON CONFLICT(user_id, book_id, idempotency_key) DO NOTHING`
  ).bind(inboxId, userId, bookId, toolName, JSON.stringify({ ...args, dry_run: false }), key, clientId, now, hash, expiresAt).run();
  if ((ins.meta?.changes ?? 1) === 0) {
    // 并发同 key 先入队了：重判，参数不同明确报错、相同去重，绝不返回错位预览
    const again = await checkIdempotency(env, { userId, bookId, key, legacyKey, hash, derived, now, waitUntil });
    if (again.outcome === "new" || again.outcome === "releasable") {
      const row = await findByKey(env, userId, bookId, key);
      return row ? { outcome: "deduplicated", existing: row, proposalId: row.id, state: proposalStateOf(row) } : again;
    }
    return again;
  }
  return { outcome: pre.outcome === "releasable" ? "requeued_after_terminal" : "queued", proposalId: inboxId, state: "queued_in_cloud", expiresAt };
}

/**
 * TTL 扫描：排队超 7 天 / 出卡超 30 天未决 → expired（置 expired_at+terminal_at，
 * 发 proposal.expired Webhook，SSE 靠 expired_at 轮询）。cron 全局跑，惰性判定按用户跑。
 * 顺带清理 180 天前终态记录（inbox+回执+决议+连接映射），只在全局扫描时做。
 */
export async function expireDueProposals(env, now = Date.now(), { userId, bookId, waitUntil, limit = 200 } = {}) {
  await ensureInboxLifecycleColumns(env);
  await ensureProposalEventTables(env).catch(() => {});
  const scope = userId ? " AND i.user_id = ?" + (bookId ? " AND i.book_id = ?" : "") : "";
  const scopeBinds = userId ? (bookId ? [userId, bookId] : [userId]) : [];
  let rows = [];
  try {
    const res = await env.DB.prepare(
      `${ROW_SELECT} WHERE i.expired_at IS NULL AND res.decision IS NULL AND (r.outcome IS NULL OR r.outcome != 'failed')
       AND ((i.status = 'queued' AND i.created_at <= ?) OR (r.outcome = 'staged' AND i.created_at <= ?))${scope}
       ORDER BY i.created_at ASC LIMIT ?`
    ).bind(now - QUEUED_TTL_MS, now - WAITING_TTL_MS, ...scopeBinds, limit).all();
    rows = res.results || [];
  } catch (e) {
    if (!/no such table/i.test(String(e?.message || e))) throw e;
    const res = await env.DB.prepare(
      `SELECT * FROM mcp_inbox i WHERE i.expired_at IS NULL AND i.status = 'queued' AND i.created_at <= ?${scope.replaceAll("i.", "i.")} LIMIT ?`
    ).bind(now - QUEUED_TTL_MS, ...scopeBinds, limit).all();
    rows = res.results || [];
  }
  let expired = 0;
  for (const row of rows) {
    const upd = await env.DB.prepare(
      "UPDATE mcp_inbox SET expired_at = ?, terminal_at = COALESCE(terminal_at, ?) WHERE id = ? AND expired_at IS NULL"
    ).bind(now, now, row.id).run();
    if ((upd.meta?.changes ?? 0) > 0) {
      expired++;
      await dispatchProposalEvent(env, {
        type: "proposal.expired", userId: row.user_id, bookId: row.book_id, proposalId: row.id,
        kernelProposalId: row.kernel_proposal_id || null, toolName: row.tool_name, state: "expired",
      }, { waitUntil });
    }
  }
  let purged = 0;
  if (!userId) purged = await purgeTerminalProposals(env, now).catch(() => 0);
  return { expired, purged };
}

/** 终态超 180 天清理（决议/过期/失败都算；先删子表再删 inbox）。 */
export async function purgeTerminalProposals(env, now = Date.now()) {
  const cutoff = now - TERMINAL_PURGE_MS;
  let ids = [];
  try {
    const res = await env.DB.prepare(
      `SELECT i.id FROM mcp_inbox i
       LEFT JOIN mcp_inbox_receipts r ON r.inbox_id = i.id
       LEFT JOIN mcp_proposal_resolutions res ON res.inbox_id = i.id
       WHERE COALESCE(res.resolved_at, i.expired_at,
              CASE WHEN r.outcome = 'failed' THEN COALESCE(i.terminal_at, r.updated_at) END) <= ?
       LIMIT 500`
    ).bind(cutoff).all();
    ids = (res.results || []).map((r) => r.id);
  } catch {
    return 0;
  }
  for (const id of ids) {
    await env.DB.prepare("DELETE FROM mcp_inbox_receipts WHERE inbox_id = ?").bind(id).run().catch(() => {});
    await env.DB.prepare("DELETE FROM mcp_proposal_resolutions WHERE inbox_id = ?").bind(id).run().catch(() => {});
    await env.DB.prepare("DELETE FROM mcp_inbox_connections WHERE inbox_id = ?").bind(id).run().catch(() => {});
    await env.DB.prepare("DELETE FROM mcp_inbox WHERE id = ?").bind(id).run().catch(() => {});
  }
  return ids.length;
}

// ------------------------------------------------------------------ 死信（老板侧）

function argsSummary(row) {
  try {
    const a = JSON.parse(row.args_json || "{}");
    const pick = {};
    for (const k of ["merchant", "customer", "customer_or_source", "description", "amount", "date", "setting", "value", "probe_id", "operation", "expense_account"]) {
      if (a[k] !== undefined && a[k] !== null && a[k] !== "") pick[k] = String(a[k]).slice(0, 80);
    }
    return pick;
  } catch {
    return {};
  }
}

/** 死信列表：过期/出卡失败、老板还没决议的提案（跨账本）。 */
export async function listDeadProposals(env, userId) {
  await ensureInboxLifecycleColumns(env);
  await expireDueProposals(env, Date.now(), { userId }).catch(() => {});
  let rows = [];
  try {
    const res = await env.DB.prepare(
      `SELECT i.*, b.name AS book_name, r.outcome, r.proposal_id AS kernel_proposal_id, r.error_code, r.error_message, r.attempts, r.updated_at AS receipt_updated_at
       FROM mcp_inbox i
       LEFT JOIN books b ON b.user_id = i.user_id AND b.book_id = i.book_id
       LEFT JOIN mcp_inbox_receipts r ON r.inbox_id = i.id
       LEFT JOIN mcp_proposal_resolutions res ON res.inbox_id = i.id
       WHERE i.user_id = ? AND res.decision IS NULL AND (i.expired_at IS NOT NULL OR r.outcome = 'failed')
       ORDER BY COALESCE(i.expired_at, r.updated_at, i.created_at) DESC LIMIT 100`
    ).bind(userId).all();
    rows = res.results || [];
  } catch (e) {
    if (!/no such table|no such column/i.test(String(e?.message || e))) throw e;
  }
  return rows.map((r) => ({
    id: r.id, bookId: r.book_id, bookName: r.book_name || r.book_id, tool: r.tool_name,
    state: r.expired_at ? "expired" : "failed_on_device",
    createdAt: r.created_at, expiredAt: r.expired_at || null,
    failedAt: r.outcome === "failed" ? (r.receipt_updated_at || null) : null,
    errorCode: r.error_code || null, errorMessage: r.error_message || null,
    attempts: r.attempts || 0, clientId: r.client_id, argsSummary: argsSummary(r),
  }));
}

async function isDeadRow(env, row) {
  const receipt = await env.DB.prepare("SELECT outcome FROM mcp_inbox_receipts WHERE inbox_id = ?").bind(row.id).first().catch(() => null);
  const resolution = await env.DB.prepare("SELECT decision FROM mcp_proposal_resolutions WHERE inbox_id = ?").bind(row.id).first().catch(() => null);
  if (resolution?.decision) return false; // 过期后老板仍批准/拒绝的不是死信，不能清/重提
  return Boolean(row.expired_at) || receipt?.outcome === "failed";
}

/** 老板重提死信：同一条重新排队（新 TTL 窗口，清过期/失败回执，设备下次同步出卡）。 */
export async function requeueDeadProposal(env, userId, id, now = Date.now()) {
  await ensureInboxLifecycleColumns(env);
  const row = await env.DB.prepare("SELECT * FROM mcp_inbox WHERE id = ? AND user_id = ?").bind(id, userId).first();
  if (!row) return { ok: false, error: "not found" };
  if (!(await isDeadRow(env, row))) return { ok: false, error: "not a dead proposal" };
  await env.DB.prepare("DELETE FROM mcp_inbox_receipts WHERE inbox_id = ?").bind(id).run().catch(() => {});
  await env.DB.prepare(
    "UPDATE mcp_inbox SET status = 'queued', delivered_at = NULL, expired_at = NULL, terminal_at = NULL, created_at = ?, expires_at = ? WHERE id = ? AND user_id = ?"
  ).bind(now, now + QUEUED_TTL_MS, id, userId).run();
  return { ok: true, id, state: "queued_in_cloud", expiresAt: now + QUEUED_TTL_MS };
}

/** 老板清除死信：删记录（含回执/连接映射），账本不受影响。 */
export async function clearDeadProposal(env, userId, id) {
  await ensureInboxLifecycleColumns(env);
  const row = await env.DB.prepare("SELECT * FROM mcp_inbox WHERE id = ? AND user_id = ?").bind(id, userId).first();
  if (!row) return { ok: false, error: "not found" };
  if (!(await isDeadRow(env, row))) return { ok: false, error: "not a dead proposal" };
  await env.DB.prepare("DELETE FROM mcp_inbox_receipts WHERE inbox_id = ?").bind(id).run().catch(() => {});
  await env.DB.prepare("DELETE FROM mcp_inbox_connections WHERE inbox_id = ?").bind(id).run().catch(() => {});
  await env.DB.prepare("DELETE FROM mcp_inbox WHERE id = ? AND user_id = ?").bind(id, userId).run();
  return { ok: true, id, cleared: true };
}

/** 老板侧死信路由（挂在 handleInboxRoutes 前面，路径 /v1/mcp-inbox/dead*）。 */
export async function handleDeadProposalRoutes(request, env, path, session) {
  const userId = session.user_id;
  if (path === "/v1/mcp-inbox/dead" && request.method === "GET") {
    return json({ ok: true, items: await listDeadProposals(env, userId) });
  }
  const m = path.match(/^\/v1\/mcp-inbox\/dead\/([^/]+)(\/requeue)?$/);
  if (m) {
    const id = decodeURIComponent(m[1]);
    if (m[2] && request.method === "POST") {
      const r = await requeueDeadProposal(env, userId, id);
      return json(r, r.ok ? 200 : 404);
    }
    if (!m[2] && request.method === "DELETE") {
      const r = await clearDeadProposal(env, userId, id);
      return json(r, r.ok ? 200 : 404);
    }
  }
  return null;
}

/**
 * dry_run 语义：只用内核预览校验/算卡，绝不排队、不通知、不占幂等键。
 * 所有 QUEUE 工具（含 custom_/pref/manage_book 写动作）在 cloud.js 统一拦截到这里；
 * 内核预览需要 idempotency_key 才能算卡，缺省时给一次性占位 key（不落库）。
 */
export function dryRunPreview(k, base, name, args, freshness) {
  const preview = name === "manage_merchant_rule"
    ? k.call("tools.call", { ...base, name, arguments: args })
    : k.call("tools.call", { ...base, name, arguments: { ...args, dry_run: true, idempotency_key: args.idempotency_key || "dry-run-preview" } });
  return {
    dryRun: true, queued: false, proposalId: null, state: "dry_run",
    card: preview.card ?? null, details: preview.details ?? preview.rule ?? null, diff: preview.diff ?? null,
    summary: preview.summary ?? null,
    nextStep: "Dry run only: validated and previewed by the kernel. Nothing was queued, the owner was not notified, and nothing is in the ledger. Call again without dry_run (with an idempotency_key) to actually propose it.",
    _freshness: freshness,
  };
}
