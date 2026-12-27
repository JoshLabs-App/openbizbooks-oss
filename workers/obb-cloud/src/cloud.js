// 用途：R2 整库云备份、Remote MCP（只读快照查询 + 写意图排入 mcp_inbox）、PII 脱敏 AI 意图网关、区域税包 L2 起草与 CPA 零账号只读协作者门户。
//
// Safety model: the cloud NEVER writes the ledger. Remote MCP reads run the real WASM kernel
// on the owner's latest backup; write intents are dry-run there (kernel validates and computes
// the card), then queued. The owner's device pulls the queue, stages each intent with its local
// kernel as an ExternalMcp proposal, and the owner confirms in-app.

import { ObbKernel, OBB_TOOLS, OBB_ERRORS } from "../kernel/obb-kernel.mjs";
import { handleEvolveRoutes } from "./evolve.js";
import { badOutputRetryMessage, CATALOG, INTENT_RULES, lenientParseJsonObject, planRetryMessage, preRouteGuard, repairJsonObject, sanitizeIntentOutput, selectCandidateTools } from "./intent_router.js";
import { aiRateLimitedBody, replyLangInstruction, resolveReplyLang, t } from "./reply_lang.js";
import { handleJoshMoney } from "./joshmoney.js";
import { handleCpaOwnerRoutes, handleCpaPublicRoutes } from "./cpa_portal.js";
import { handleAiSolve, handleAiMapTable, handleWheelBlueprint } from "./ai_solver.js";
import { handleAiStt } from "./ai_voice.js";
import { handleAiReceipt } from "./ai_receipt.js";
import { handleInboxRoutes, proposalStatus, mergePendingFromInbox } from "./mcp_receipts.js";
import { ensureProposalEventTables, handleMcpEventStream, notifyOwnerQueued, processDueWebhookDeliveries, validWebhookUrl } from "./proposal_events.js";
import { loadFreshness } from "./backup_freshness.js";
import { handleBackupRestore } from "./backup_restore.js";
import { checkIdempotency, derivedIdempotencyKey, dryRunPreview, enqueueProposal, expiresAtOf, payloadHash } from "./proposal_lifecycle.js";
import { auditMcp, authenticateMcpPrincipal, issueStaticToken, mcpRateLimited, parseScopes } from "./oauth.js";
import { handleAiColleague } from "./colleague_reply.js";
import { FILE_TOOLS, FILE_TOOL_NAMES, handleFileToolCall } from "./file_intake.js";
import { MCP_RESOURCES, MCP_PROMPTS, handleResourcePrompt } from "./mcp_resources.js";
import { loadMaterializedKernel } from "./materialize.js";
export { COLLEAGUE_REPLY_RULES, COLLEAGUE_REPLY_RULES_EN } from "./colleague_reply.js";
import { extractAiText, runChatModel, parseJsonObject } from "./ai_provider.js";
import { aiDailyLimit } from "./entitlements.js";
export { handleCpaPublicRoutes };
const MCP_PROTOCOL = "2025-06-18";
const MAX_DB_BYTES = 64 * 1024 * 1024;
const AI_DAILY_LIMIT = 300;
const DEFAULT_AI_MODEL = "@cf/meta/llama-4-scout-17b-16e-instruct";
const READ_TOOLS = new Set(OBB_TOOLS.READ);
const QUEUE_TOOLS = new Set(OBB_TOOLS.QUEUE);
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-OBB-Book, Mcp-Session-Id, Mcp-Protocol-Version, X-Content-Sha256, X-OBB-Backup-Format, X-OBB-Backup-Scope, X-OBB-Backup-Seq" };
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...cors } });
const r2Key = (userId, bookId) => `users/${userId}/books/${encodeURIComponent(bookId)}.sqlite`;
// H5 备份保留：每本账共最多 8 份 = 当前这份（r2Key，MCP / 会计门户照旧读它）+ 上一份 + 最近 3 个有改动的日子（UTC 日历日）各留当天第一份和最后一份。
// 历史放在同一用户前缀下（账号删除时按 `users/<id>/` 整体清掉），不新增表、不新增存储服务。
const RETAIN_DAYS = 3; // 与 apps/web/src/backup-rotation.mjs 同值，测试锁住一致
export const BACKUP_KEEP = 2 + RETAIN_DAYS * 2; // 8
const backupPrefix = (userId, bookId) => `users/${userId}/backups/${encodeURIComponent(bookId)}/`;
const BACKUP_VERSION_RE = /^\d{13}-[0-9a-f]{12}$/;
/**
 * 保留规则（与 apps/web/src/backup-rotation.mjs 同一套，两处由测试锁住一致，H5 / D-331）：当前 1 + 上一份 1 + 最近 3 个有改动的 UTC 日各「第一份 + 最后一份」，最多 8 份。
 * ats：各份的创建时间（毫秒），新 → 旧，下标 0 = 当前。返回要保留的下标集合。
 * 每天 = UTC 日历日（本机与云端同一把尺子，不依赖时区；北美晚上 7 点前后换日）；某天只有一份时第一份就是最后一份。
 */
export function pickRetained(ats) {
  const keep = new Set(ats.slice(0, 2).map((_, i) => i));
  const days = new Map(); // UTC 日 -> 该日（当前、上一份之外）的下标，新 → 旧
  for (let i = 2; i < ats.length; i++) {
    const day = Math.floor(ats[i] / 86_400_000);
    if (!days.has(day)) days.set(day, []);
    days.get(day).push(i);
  }
  for (const idxs of [...days.values()].slice(0, RETAIN_DAYS)) { // 最近 3 个有改动的日子
    keep.add(idxs[0]); // 当天最后一份
    keep.add(idxs[idxs.length - 1]); // 当天第一份（= 那天开始改之前的样子）
  }
  return keep;
}
async function listBackupVersions(env, userId, bookId) {
  const prefix = backupPrefix(userId, bookId);
  const out = [];
  let cursor;
  do {
    const page = await env.BOOKS.list({ prefix, cursor, include: ["customMetadata"] });
    for (const o of page.objects || []) out.push({ key: o.key, version: o.key.slice(prefix.length).replace(/\.sqlite$/, ""), size: o.size ?? null, meta: o.customMetadata || {} });
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return out.sort((a, b) => (a.version < b.version ? 1 : a.version > b.version ? -1 : 0)); // 新 → 旧
}
/** 新内容覆盖「当前」之前，先把旧的当前存成历史版本（版本时间 = 它自己的上传时间）；内容没变不产生新版本。 */
async function archiveCurrentBackup(env, userId, bookId, incomingSha, createdAt) {
  const prev = await env.BOOKS.get(r2Key(userId, bookId));
  if (!prev) return;
  const prevMeta = prev.customMetadata || {};
  const prevBytes = new Uint8Array(await prev.arrayBuffer());
  const prevSha = prevMeta.sha256 || (await sha256HexBytes(prevBytes));
  if (prevSha === incomingSha) return;
  const history = await listBackupVersions(env, userId, bookId);
  const lastTs = history.length ? Number(history[0].version.slice(0, 13)) : 0;
  const ts = Math.max(createdAt || Date.now(), lastTs + 1); // 版本号 = 这一份被创建（上传）的时间，严格递增，排序 = 时间顺序
  await env.BOOKS.put(`${backupPrefix(userId, bookId)}${ts}-${prevSha.slice(0, 12)}.sqlite`, prevBytes, {
    customMetadata: { sha256: prevSha, format: prevMeta.format || "1", scope: prevMeta.scope || "all", createdAt: String(ts), ...(prevMeta.seq !== undefined ? { seq: prevMeta.seq } : {}) },
  });
}
async function pruneBackupHistory(env, userId, bookId, currentAt) {
  const history = await listBackupVersions(env, userId, bookId);
  const keep = pickRetained([currentAt, ...history.map((h) => Number(h.version.slice(0, 13)))]);
  for (let i = 0; i < history.length; i++) if (!keep.has(i + 1)) await env.BOOKS.delete(history[i].key);
}
async function sha256HexBytes(bytes) {
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function isSqliteImage(bytes) {
  const head = new TextDecoder().decode(bytes.slice(0, 15));
  return bytes.length >= 100 && head === "SQLite format 3";
}
async function loadBookKernel(env, userId, bookId) {
  // P2-5：备份 + OpLog 物化读（物化后收紧 external_mcp 天花板，见 materialize.js）
  return loadMaterializedKernel(env, userId, bookId, r2Key);
}
// D-315 MCP 令牌绑账本：不加库列，把账本编进已有的 sessions.device_id（`mcp_<随机>~<账本>`）。
const MCP_BOOK_SEP = "~";
const MAX_BOUND_BOOK_LEN = 56;
export function mcpBoundBook(session) {
  if (session?.platform !== "mcp") return null;
  const id = String(session.device_id || "");
  const i = id.indexOf(MCP_BOOK_SEP);
  return i >= 0 && id.length > i + 1 ? id.slice(i + 1) : null;
}
async function resolveBookId(env, userId, requested) {
  if (requested) return requested;
  const row = await env.DB.prepare("SELECT book_id FROM book_images WHERE user_id = ? ORDER BY updated_at DESC LIMIT 1").bind(userId).first();
  return row?.book_id || null;
}

// ------------------------------------------------------------------ authed REST routes

/** Returns a Response for OpenBizBooks routes, or null to let the base worker continue. */
export async function handleCloudRoutes(request, env, path, session, helpers) {
  const userId = session.user_id;

  const dbMatch = path.match(/^\/v1\/books\/([^/]+)\/db$/);
  if (dbMatch) {
    const bookId = decodeURIComponent(dbMatch[1]);
    if (request.method === "PUT") {
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.length > MAX_DB_BYTES) return json({ error: "ledger image too large" }, 413);
      if (!isSqliteImage(bytes)) return json({ error: "not a SQLite ledger image" }, 400);
      const sha = await sha256HexBytes(bytes);
      const claimed = request.headers.get("X-Content-Sha256");
      if (claimed && claimed !== sha) return json({ error: "sha256 mismatch", expected: claimed, actual: sha }, 400);
      // D-315 备份格式 v2 = 单账本切片：声明了 scope=book 的上传必须只含这一本账；没声明的（旧客户端的整库镜像，格式 v1）照旧收，保持兼容。
      const scope = request.headers.get("X-OBB-Backup-Scope") === "book" ? "book" : "all";
      // P0-2 新鲜度：上传设备申报这份备份覆盖到的 OpLog 序号（它的同步游标）；没带/带错 = 未知，不猜。
      const seqClaim = request.headers.get("X-OBB-Backup-Seq");
      const backupSeq = seqClaim !== null && /^\d+$/.test(seqClaim.trim()) ? Number(seqClaim) : null;
      if (scope === "book") {
        let ids;
        try {
          const k = await ObbKernel.load(env.OBB_WASM, { dbPath: `cloud-${userId}-${bookId}.sqlite`, identity: { type: "in_app_owner", actor_id: "cloud-backup-check" } });
          k.importDb(bytes);
          ids = k.call("backup.scope", {}).bookIds;
        } catch {
          return json({ error: "backup image could not be opened", code: "BACKUP_INVALID" }, 400);
        }
        if (ids.length !== 1 || ids[0] !== bookId) {
          return json({ error: "Backup image must contain exactly this book (scope=book).", code: "BACKUP_SCOPE", message: "备份镜像里只能有这一本账的数据。", expectedBook: bookId, found: ids.length }, 400);
        }
      }
      // H5：先把旧的当前存成历史，再写新的当前，最后淘汰超出的最旧份；任何一步失败，旧备份都还在。
      const now = Date.now();
      const curRow = await env.DB.prepare("SELECT updated_at FROM book_images WHERE user_id = ? AND book_id = ?").bind(userId, bookId).first();
      await archiveCurrentBackup(env, userId, bookId, sha, curRow?.updated_at);
      await env.BOOKS.put(r2Key(userId, bookId), bytes, { customMetadata: { sha256: sha, format: scope === "book" ? "2" : "1", scope, createdAt: String(now), ...(backupSeq !== null ? { seq: String(backupSeq) } : {}) } });
      await pruneBackupHistory(env, userId, bookId, now);
      await env.DB.prepare(
        `INSERT INTO book_images (user_id, book_id, sha256, size_bytes, device_id, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, book_id) DO UPDATE SET sha256 = excluded.sha256, size_bytes = excluded.size_bytes, device_id = excluded.device_id, updated_at = excluded.updated_at`
      ).bind(userId, bookId, sha, bytes.length, session.device_id || "", now).run();
      return json({ ok: true, bookId, sha256: sha, sizeBytes: bytes.length, updatedAt: now, seq: backupSeq });
    }
    if (request.method === "GET") {
      // H5：?version=<历史版本号> 取某一份历史备份（版本号来自 /backups 列表）；不带 = 当前这份，行为不变。
      const version = new URL(request.url).searchParams.get("version");
      let key = r2Key(userId, bookId);
      if (version && version !== "current") {
        if (!BACKUP_VERSION_RE.test(version)) return json({ error: "no such backup version" }, 404);
        key = `${backupPrefix(userId, bookId)}${version}.sqlite`;
      }
      const obj = await env.BOOKS.get(key);
      if (!obj) return json({ error: version ? "no such backup version" : "no backup for this book yet" }, 404);
      const bytes = await obj.arrayBuffer();
      return new Response(bytes, { headers: { "Content-Type": "application/vnd.sqlite3", "Cache-Control": "no-store", "X-Content-Sha256": obj.customMetadata?.sha256 || "", ...cors } });
    }
  }

  const restoreRes = await handleBackupRestore(request, env, path, session, { archiveCurrentBackup, pruneBackupHistory });
  if (restoreRes) return restoreRes;
  const backupsMatch = path.match(/^\/v1\/books\/([^/]+)\/backups$/);
  if (backupsMatch && request.method === "GET") {
    const bookId = decodeURIComponent(backupsMatch[1]);
    const cur = await env.DB.prepare("SELECT sha256, size_bytes, updated_at FROM book_images WHERE user_id = ? AND book_id = ?").bind(userId, bookId).first();
    const history = await listBackupVersions(env, userId, bookId);
    const backups = [];
    if (cur) {
      const head = env.BOOKS.head ? await env.BOOKS.head(r2Key(userId, bookId)).catch(() => null) : null;
      const seq = head?.customMetadata?.seq;
      backups.push({ version: "current", sha256: cur.sha256, sizeBytes: cur.size_bytes, at: cur.updated_at, seq: seq !== undefined && /^\d+$/.test(seq) ? Number(seq) : null });
    }
    for (const h of history) backups.push({ version: h.version, sha256: h.meta.sha256 || "", sizeBytes: h.size, at: Number(h.version.slice(0, 13)), seq: h.meta.seq !== undefined && /^\d+$/.test(h.meta.seq) ? Number(h.meta.seq) : null });
    return json({ keep: BACKUP_KEEP, backups: backups.slice(0, BACKUP_KEEP) });
  }

  const inboxRes = await handleInboxRoutes(request, env, path, session, helpers);
  if (inboxRes) return inboxRes;

  if (path === "/v1/mcp/tokens" && request.method === "POST") {
    // 高级选项：静态 token 同样受 scope/过期/撤销治理（进 mcp_connections，只存哈希）。
    // 主流 AI 连接器优先走 OAuth 一键连接（/.well-known/oauth-protected-resource）。
    const body = await request.json().catch(() => ({}));
    const label = String(body.label || "MCP connector").slice(0, 60);
    const boundBook = String(body.bookId || (await resolveBookId(env, userId, null)) || "");
    if (!boundBook) return json({ error: "Pick a book for this token (send bookId).", code: "BOOK_REQUIRED", message: "请先选定要授权给外部 AI 的账本（bookId）。" }, 400);
    if (boundBook.length > MAX_BOUND_BOOK_LEN || boundBook.includes(MCP_BOOK_SEP)) return json({ error: "Invalid bookId.", code: "BOOK_INVALID" }, 400);
    const scopes = parseScopes(body.scopes ?? body.scope, { defaultAll: true });
    if (!scopes || !scopes.length) return json({ error: "scopes must be a subset of [\"read\", \"propose\"].", code: "SCOPE_INVALID" }, 400);
    let expiresInDays = 90;
    if (body.expiresInDays === null || body.expiresInDays === 0) expiresInDays = null;
    else if (body.expiresInDays !== undefined) {
      expiresInDays = Number(body.expiresInDays);
      if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 365) {
        return json({ error: "expiresInDays must be 1-365, or null for no expiry.", code: "EXPIRY_INVALID" }, 400);
      }
    }
    const issued = await issueStaticToken(env, session, { label, bookId: boundBook, scopes, expiresInDays });
    let webhook = null;
    if (body.webhookUrl) {
      const url = String(body.webhookUrl).trim();
      if (!validWebhookUrl(url)) return json({ error: "webhookUrl must be a public https URL.", code: "WEBHOOK_URL_INVALID" }, 400);
      await ensureProposalEventTables(env);
      const secret = `whsec_${crypto.randomUUID().replace(/-/g, "")}`;
      const now = Date.now();
      await env.DB.prepare(
        "INSERT INTO mcp_webhooks (connection_id, user_id, book_id, url, secret, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
      ).bind(issued.connectionId, userId, boundBook, url, secret, now, now).run();
      webhook = { url, secret };
    }
    const u = new URL(request.url);
    const origin = ["localhost", "127.0.0.1"].includes(u.hostname) ? u.origin : `https://${u.host}`;
    return json({
      token: issued.token, connectionId: issued.connectionId, bookId: boundBook, scopes: issued.scopes, ...(webhook ? { webhook } : {}),
      expiresAt: issued.expiresAt, mcpUrl: `${origin}/mcp`, header: `Authorization: Bearer ${issued.token}`,
      note: `This token is bound to book "${boundBook}" with scopes [${issued.scopes.join(", ")}]${issued.expiresAt ? ` and expires ${new Date(issued.expiresAt).toISOString()}` : " and no expiry"}. It works on /mcp only and can never confirm proposals, sync, back up, delete, issue tokens or manage devices. Revoke it anytime under Settings → External AI connections; revocation is immediate.`,
    });
  }

  if (path === "/v1/ai/intent" && request.method === "POST") {
    return handleAiIntent(request, env, session);
  }

  if (path === "/v1/ai/stt" && request.method === "POST") {
    return handleAiStt(request, env, session, { json });
  }

  if (path === "/v1/ai/receipt" && request.method === "POST") {
    return handleAiReceipt(request, env, session, { bumpUsage, extractAiText, json, AI_DAILY_LIMIT, DEFAULT_AI_MODEL });
  }

  if (path === "/v1/ai/colleague" && request.method === "POST") {
    return handleAiColleague(request, env, session, { json, redact, bumpUsage, AI_DAILY_LIMIT, DEFAULT_AI_MODEL });
  }

  if (path === "/v1/ai/solve" && request.method === "POST") {
    return handleAiSolve(request, env, session, { redact, bumpUsage, extractAiText, json });
  }

  if (path === "/v1/ai/map-table" && request.method === "POST") {
    return handleAiMapTable(request, env, session, { redact, bumpUsage, extractAiText, json });
  }

  if (path === "/v1/ai/wheel-blueprint" && request.method === "POST") {
    return handleWheelBlueprint(request, env, session, { redact, json });
  }

  if (path.startsWith("/v1/joshmoney/") && request.method === "GET") {
    const r = await handleJoshMoney(request, env, path, session, json);
    if (r) return r;
  }

  if (path === "/v1/taxpacks/draft" && request.method === "POST") {
    return handleTaxpackDraft(request, env, session);
  }

  if (path.startsWith("/v1/cpa/")) {
    const cpaRes = await handleCpaOwnerRoutes(request, env, path, session);
    if (cpaRes) return cpaRes;
  }

  if (path === "/v1/capsules/synthesize" || path.startsWith("/v1/evolve/")) {
    const er = await handleEvolveRoutes(request, env, path, session, {
      json,
      redact,
      bumpUsage,
      extractAiText,
      AI_DAILY_LIMIT,
      waitUntil: helpers?.waitUntil,
    });
    if (er) return er;
  }

  return null;
}

// ------------------------------------------------------------------ Remote MCP

function rpcOk(id, result) {
  return { jsonrpc: "2.0", id, result };
}
function rpcErr(id, code, message, data) {
  return { jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } };
}

// P0-2：无备份时明确报错并引导先同步，绝不静默返回空工具集误导外部 AI 以为「没有工具」。
const NO_BACKUP = {
  code: "NO_CLOUD_BACKUP",
  message: "No synced ledger backup found for this book yet, so there is nothing to read or queue against.",
  recoveryHint: "Ask the owner to open OpenBizBooks, sign in to cloud sync and let it sync once (the ledger backup uploads automatically), then reconnect / retry. Do not tell the owner the book is empty — it simply has not synced yet.",
};
function toolResult(payload, isError = false) {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], structuredContent: payload, isError };
}

export async function handleMcp(request, env, helpers) {
  if (request.method === "GET") {
    // P0-4：Streamable HTTP 的服务端通知流——打开后批准/拒绝/出卡状态实时推过来，不用轮询。
    if (!(request.headers.get("Accept") || "").includes("text/event-stream")) {
      return json({ error: "This MCP endpoint uses Streamable HTTP POST (JSON responses). For live proposal-status notifications, GET with Accept: text/event-stream.", code: "SSE_ACCEPT_REQUIRED" }, 405);
    }
    const authn = await authenticateMcpPrincipal(request, env);
    if (authn.response) return authn.response;
    const bound = authn.principal.book_id || (await resolveBookId(env, authn.principal.user_id, null));
    return handleMcpEventStream(request, env, authn.principal, bound);
  }
  if (request.method !== "POST") return json({ error: "Method Not Allowed" }, 405);
  const authn = await authenticateMcpPrincipal(request, env);
  if (authn.response) return authn.response;
  const session = authn.principal;
  let msg;
  try {
    msg = await request.json();
  } catch {
    return json(rpcErr(null, -32700, "parse error"), 400);
  }
  const url = new URL(request.url);
  const requestedBook = request.headers.get("X-OBB-Book") || url.searchParams.get("book");
  // 连接只能操作授权的那本账；没绑账本的旧令牌只能用最近一本，指定别的账本一律拒绝。
  const bound = session.book_id || (await resolveBookId(env, session.user_id, null));
  if (requestedBook && requestedBook !== bound) {
    await auditMcp(env, session, "mcp", "", "book_scope_denied");
    return json({
      error: `This MCP connection is bound to book "${bound}" and cannot access "${requestedBook}".`,
      code: "MCP_BOOK_SCOPE",
      message: `这个 MCP 连接只能操作账本「${bound}」，不能访问「${requestedBook}」。`,
      boundBook: bound,
      recoveryHint: "Drop the X-OBB-Book header / ?book= (the bound book is used automatically), or ask the owner to authorize the other book in the app.",
    }, 403);
  }
  const bookId = bound;
  session.book_id = bookId;
  const ctx = { env, session, bookId, kernel: null, backupMeta: null, backupUploaded: null, waitUntil: helpers?.waitUntil, origin: url.origin };
  const retryRun = processDueWebhookDeliveries(env).catch(() => {});
  if (helpers?.waitUntil) helpers.waitUntil(retryRun);
  const batch = Array.isArray(msg) ? msg : [msg];
  const out = [];
  for (const m of batch) {
    if (m?.id !== undefined && m?.id !== null && (await mcpRateLimited(env, session))) {
      await auditMcp(env, session, m.method, m.params?.name, "rate_limited");
      out.push(rpcErr(m.id, -32029, "RATE_LIMITED: too many MCP requests for this connection; slow down and retry in a minute.", { code: "RATE_LIMITED", retryAfterSec: 60 }));
      continue;
    }
    const r = await handleMcpMessage(m, ctx);
    if (r) {
      out.push(r);
      const outcome = r.error ? "error" : r.result?.isError ? (r.result.structuredContent?.error?.code === "INSUFFICIENT_SCOPE" ? "scope_denied" : "tool_error") : "ok";
      await auditMcp(env, session, m.method, m.params?.name, outcome);
    }
  }
  if (out.length === 0) return new Response(null, { status: 202, headers: cors });
  return json(Array.isArray(msg) ? out : out[0]);
}

async function kernelFor(ctx) {
  if (ctx.kernel) return ctx.kernel;
  if (!ctx.bookId) return null;
  const loaded = await loadBookKernel(ctx.env, ctx.session.user_id, ctx.bookId);
  if (!loaded) return null;
  ctx.kernel = loaded.kernel;
  ctx.backupMeta = loaded.meta;
  ctx.backupUploaded = loaded.uploaded;
  return ctx.kernel;
}

/** 这次读的备份新鲜度戳（P0-2）：每次调用现算 stale_seconds / pending_ops。 */
async function freshnessFor(ctx) {
  return loadFreshness(ctx.env, ctx.session.user_id, ctx.bookId, { meta: ctx.backupMeta || {}, uploaded: ctx.backupUploaded });
}

function mcpCaller(ctx) {
  return { type: "external_mcp", client_id: `remote:${ctx.session.device_name || ctx.session.device_id || "mcp"}` };
}

async function handleMcpMessage(m, ctx) {
  const id = m?.id;
  if (id === undefined || id === null) return null; // notification
  const params = m.params || {};
  switch (m.method) {
    case "initialize":
      return rpcOk(id, {
        protocolVersion: params.protocolVersion || MCP_PROTOCOL,
        capabilities: { tools: { listChanged: false }, resources: {}, prompts: {} },
        serverInfo: { name: "openbizbooks-cloud", title: "OpenBizBooks", version: "0.1.0" },
        instructions:
          `OpenBizBooks Remote MCP (AI Financial Colleague). Granted scopes for this connection: [${(ctx.session.scopes || []).join(", ")}] on book "${ctx.bookId}"${(ctx.session.scopes || []).includes("propose") ? "" : " — READ-ONLY: write/propose tools are not available; do not promise to record anything"}. 1) Call get_system_manifest first. 2) Reads run the deterministic kernel; never compute money yourself — cite kernel figures verbatim. 3) COLLEAGUE REPLY RULES: Never ask the owner to decide ('不是重复' / '确认入账' / '合并') blindly. Always inspect the underlying records first and reply in the owner's language (English owner → English, Chinese owner → Chinese) and present each record in its own block with separate lines for date & recorded time, category, memo/vendor & payment account (state 'No memo' / '未填备注' if empty), and amount — never mix multiple entries or fields into a single run-on sentence. Explicitly highlight whether categories/memos match or differ before recommending an action. 4) dry_run:true on any write/file tool only previews — nothing is queued, stored or notified, and no idempotency_key is needed. Write tools otherwise require idempotency_key and queue confirmation cards on the owner's device. Reuse a key ONLY to retry the identical request: same key with different parameters is rejected with IDEMPOTENCY_KEY_REUSED and nothing new is queued. Queued proposals expire after 7 days if the device never picks them up (30 days once staged); expiry arrives as proposal.expired webhook/SSE and get_proposal_status state 'expired' — resubmit with a NEW key if still wanted. 5) DATA FRESHNESS: reads run on the owner's latest synced backup with newer synced changes materialized on top (pending_ops is normally 0). Every read/queue receipt carries _freshness {backup_at, seq, cloud_head_seq, pending_ops, stale_seconds}. If pending_ops > 0 or stale_seconds is large, say the figures are as of backup_at and ask the owner to open the app and sync before relying on them; never present stale figures as current. 6) RECEIPTS: every queued write returns proposalId immediately. The owner is notified (email/push) with a deep link to the card. Approval/rejection is reported back immediately — register a webhook (owner: Settings → External AI connections, or webhookUrl when issuing a static token; signed X-OBB-Signature HMAC-SHA256) or open the SSE stream (GET /mcp, Accept: text/event-stream, notifications/proposal_status) to learn the outcome within seconds; otherwise call get_proposal_status with proposal_id. 7) TRUST POLICY: queued is NOT posted. A proposal auto-posts only when the owner pre-authorized that connection/category/merchant within per-transaction and daily limits (small ordinary expenses/income only; payroll, tax, deletes, sends, settings and cross-book actions always need the owner). Never claim something is recorded until get_proposal_status says approved; if it says waiting_for_owner, say it is waiting for the owner's confirmation. You cannot read or change the owner's trust policy. 8) ZERO-EXCUSE SELF-SOLVING: Never tell the owner 'unsupported / feedback collected' for in-scope finance needs — compose tools, run run_wheel_sandbox (readonly_sql or formula_sheet), or stage propose_custom_journal. 9) FILES: when the owner gives you a receipt/invoice photo, PDF or bank CSV, send it with upload_file (base64, ≤4 MiB; images ≤1.5 MiB) or request_file_upload + PUT for larger files — do not transcribe amounts yourself, the scan + kernel compute the card. Then report file_id/state and check get_file_status / get_proposal_status. Identical files are deduplicated. You cannot read uploaded file contents back.`,
      });
    case "ping":
      return rpcOk(id, {});
    case "tools/list": {
      const scopes = ctx.session.scopes || [];
      const k = await kernelFor(ctx);
      if (!k) { // 文件接入不依赖账本备份：无备份时仍列文件工具，读/提议工具等首次同步后再出现
        if (scopes.includes("propose")) return rpcOk(id, { _scopes: scopes, _warning: NO_BACKUP, tools: FILE_TOOLS });
        return rpcErr(id, -32001, `${NO_BACKUP.code}: ${NO_BACKUP.message} ${NO_BACKUP.recoveryHint}`, { ...NO_BACKUP, bookId: ctx.bookId });
      }
      const tools = k.call("tools.list", { bookId: ctx.bookId, callerOrigin: mcpCaller(ctx), capsules: ctx.env.OBB_CAPSULES || [] }).tools
        .filter((t) => toolScopeAllowed(scopes, t.name, t.annotations?.readOnlyHint));
      return rpcOk(id, {
        _freshness: await freshnessFor(ctx),
        _scopes: scopes,
        tools: [...tools.map((t) => ({
          name: t.name,
          title: t.name,
          description: `[Tier ${t.tier}]${QUEUE_TOOLS.has(t.name) ? " [queued for owner's device]" : ""} ${t.description}`,
          inputSchema: t.inputSchema,
          annotations: t.annotations,
        })), ...(scopes.includes("propose") ? FILE_TOOLS : [])],
      });
    }
    case "tools/call":
      return rpcOk(id, await callRemoteTool(ctx, params.name, params.arguments || {}));
    case "resources/list":
      return rpcOk(id, { resources: MCP_RESOURCES });
    case "resources/read":
    case "prompts/get":
      return handleResourcePrompt(m, ctx, { rpcOk, rpcErr, kernelFor, freshnessFor, mcpCaller, bookLocalDate, NO_BACKUP });
    default:
      return rpcErr(id, -32601, `method not found: ${m.method}`);
  }
}

/** 账本所在地的「今天」：读账本 profile.timezone（IANA），没有就退回 UTC（kernel 不传 localDate）。 */
export function bookLocalDate(k, bookId, nowMs = Date.now()) {
  try {
    const tz = k.call("book.get", { bookId })?.profile?.timezone;
    if (!tz) return undefined;
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(nowMs));
    return /^\d{4}-\d{2}-\d{2}$/.test(parts) ? parts : undefined;
  } catch {
    return undefined;
  }
}

/** 工具所需 scope：读工具要 read，排队写工具要 propose，get_proposal_status 两者皆可；
 *  custom_ 轮子按 annotations.readOnlyHint 分；未知/老板专用工具按 propose 把关后再由内核拒绝。 */
export function toolScopeAllowed(scopes, name, readOnlyHint) {
  if (FILE_TOOL_NAMES.has(name)) return scopes.includes("propose");
  if (name === "get_proposal_status") return scopes.includes("read") || scopes.includes("propose");
  if (READ_TOOLS.has(name)) return scopes.includes("read");
  if (QUEUE_TOOLS.has(name)) return scopes.includes("propose");
  if (String(name).startsWith("custom_")) return readOnlyHint ? scopes.includes("read") : scopes.includes("propose");
  return scopes.includes("propose");
}

async function callRemoteTool(ctx, name, args) {
  if (FILE_TOOL_NAMES.has(name)) return handleFileToolCall(ctx, name, args, toolResult);
  const k = await kernelFor(ctx);
  if (!k) {
    return toolResult({ error: { ...NO_BACKUP, bookId: ctx.bookId } }, true);
  }
  const _freshness = await freshnessFor(ctx);
  const base = { bookId: ctx.bookId, callerOrigin: mcpCaller(ctx), capsules: ctx.env.OBB_CAPSULES || [], now: new Date().toISOString(), deviceId: "cloud", localDate: bookLocalDate(k, ctx.bookId) };
  const scopes = ctx.session.scopes || [];
  if (!toolScopeAllowed(scopes, name, undefined) && !String(name).startsWith("custom_")) {
    return toolResult({
      error: {
        code: "INSUFFICIENT_SCOPE",
        message: `This connection has scopes [${scopes.join(", ")}] and cannot call ${name}.`,
        recoveryHint: scopes.includes("propose")
          ? "This is a propose-only connection. Ask the owner to re-authorize with the read scope for queries."
          : "This is a read-only connection. Ask the owner to re-authorize with the propose scope (Settings → External AI connections) before recording anything; do not claim the entry was recorded.",
      },
      _freshness,
    }, true);
  }
  try {
    if (name === "get_proposal_status") {
      return toolResult({ ...(await proposalStatus(ctx, k, base, args)), _source: "cloud inbox + materialized ledger", _freshness });
    }
    if (READ_TOOLS.has(name)) {
      const data = k.call("tools.call", { ...base, name, arguments: args });
      if (name === "list_pending_proposals") await mergePendingFromInbox(ctx.env, ctx.session.user_id, ctx.bookId, data).catch(() => {});
      return toolResult({ ...data, _source: "latest synced backup + materialized changes (read-only)", _freshness });
    }
    // manage_book list/switch 是读动作，不排队出卡（switch 只换看法；连接仍绑定原账本，明说）。
    if (name === "manage_book" && ["list", "switch"].includes(String(args.action || "list"))) {
      if (!scopes.includes("read") && !scopes.includes("propose")) return toolResult({ error: { code: "INSUFFICIENT_SCOPE", message: "manage_book list/switch needs read or propose scope" }, _freshness }, true);
      const data = k.call("tools.call", { ...base, name, arguments: args });
      return toolResult({ ...data, _source: "latest synced backup + materialized changes (read-only)", _freshness,
        ...(args.action === "switch" ? { note: "This connection stays bound to its authorized book; switch only tells you which book the owner means. To work in another book, authorize a connection for that book." } : {}) });
    }
    const isCustomTool = name.startsWith("custom_");
    if (isCustomTool) {
      const listed = k.call("tools.list", { bookId: ctx.bookId, callerOrigin: mcpCaller(ctx), capsules: ctx.env.OBB_CAPSULES || [] }).tools || [];
      const meta = listed.find((t) => t.name === name);
      if (!toolScopeAllowed(scopes, name, meta?.annotations?.readOnlyHint)) {
        return toolResult({ error: { code: "INSUFFICIENT_SCOPE", message: `This connection has scopes [${scopes.join(", ")}] and cannot call ${name}.`, recoveryHint: "Ask the owner to re-authorize this connection with the missing scope in Settings → External AI connections." }, _freshness }, true);
      }
      if (meta?.annotations?.readOnlyHint) {
        const data = k.call("tools.call", { ...base, name, arguments: args });
        return toolResult({ ...data, _source: "latest synced backup (custom wheel read-only)", _freshness });
      }
    }
    if (!QUEUE_TOOLS.has(name) && !isCustomTool) {
      // Unknown / forbidden tools (e.g. resolve_proposal) — let the kernel explain.
      const data = k.call("tools.call", { ...base, name, arguments: args });
      return toolResult({ ...data, _freshness });
    }
    if (args.dry_run === true) return toolResult(dryRunPreview(k, base, name, args, _freshness));
    const key = String(args.idempotency_key || "").trim();
    const isPrefTool = name === "manage_merchant_rule" || name === "manage_probe_alert" || name === "manage_workspace_preference";
    if (!key && !isPrefTool) {
      return toolResult({ error: { code: "IDEMPOTENCY_KEY_REQUIRED", message: `${name} requires an idempotency_key`, recoveryHint: "Generate one stable key per user intent and reuse it on retries." }, _freshness }, true);
    }
    // P0-5 幂等硬化：先按 payload hash 判定，再算预览。同 key 不同参数明确报错且不给预览
    // （旧行为预览按新参数算、队列仍是旧参数，误导外部 AI）；同参数重试预览与队列一致。
    const derived = !key;
    const { key: idem, legacyKey } = key ? { key, legacyKey: null } : await derivedIdempotencyKey(name, args);
    const hash = await payloadHash(name, args);
    const idemArgs = { userId: ctx.session.user_id, bookId: ctx.bookId, key: idem, legacyKey, hash, derived, waitUntil: ctx.waitUntil };
    const preCheck = await checkIdempotency(ctx.env, idemArgs);
    if (preCheck.outcome === "conflict") {
      return toolResult({ error: preCheck.error, proposalId: preCheck.proposalId, state: preCheck.state, _freshness }, true);
    }
    // Kernel validation + card computation on a throwaway copy of the backup.
    const preview = name === "manage_merchant_rule"
      ? k.call("tools.call", { ...base, name, arguments: args })
      : k.call("tools.call", { ...base, name, arguments: { ...args, dry_run: true } });
    const inboxId = `mi_${crypto.randomUUID()}`;
    const enqueued = await enqueueProposal(ctx.env, {
      ...idemArgs, toolName: name, args, clientId: mcpCaller(ctx).client_id, inboxId,
    });
    if (enqueued.outcome === "conflict") {
      return toolResult({ error: enqueued.error, proposalId: enqueued.proposalId, state: enqueued.state, _freshness }, true);
    }
    const deduplicated = enqueued.outcome === "deduplicated";
    const proposalId = enqueued.proposalId;
    if (!deduplicated) {
      // P0-4：记下提议连接（Webhook 路由）+ 立即提醒老板（邮件深链 / Web Push），不等他打开 App 才知道有卡。
      await ensureProposalEventTables(ctx.env).catch(() => {});
      if (ctx.session.connection_id) {
        await ctx.env.DB.prepare(
          "INSERT OR IGNORE INTO mcp_inbox_connections (inbox_id, user_id, connection_id, created_at) VALUES (?, ?, ?, ?)"
        ).bind(inboxId, ctx.session.user_id, ctx.session.connection_id, Date.now()).run().catch(() => {});
      }
      await notifyOwnerQueued(ctx.env, {
        userId: ctx.session.user_id, bookId: ctx.bookId, inboxId, toolName: name,
        clientLabel: ctx.session.label || ctx.session.device_name || "",
      }, { waitUntil: ctx.waitUntil });
    }
    const state = enqueued.state || "queued_in_cloud";
    return toolResult({
      queued: state === "queued_in_cloud" || state === "device_retrying" || state === "waiting_for_owner",
      deduplicated,
      proposalId,
      inboxId: proposalId,
      idempotencyKey: idem,
      bookId: ctx.bookId,
      state,
      expiresAt: enqueued.expiresAt ?? (enqueued.existing ? expiresAtOf(enqueued.existing) : null),
      card: preview.card ?? null,
      details: preview.details ?? preview.rule ?? null,
      diff: preview.diff ?? null,
      nextStep: deduplicated
        ? `Already submitted earlier with this idempotency_key and identical parameters; proposalId is the original request (state: ${state}). Check get_proposal_status with proposal_id — do not resend.`
        : "Validated by the kernel and queued; the owner has been notified with a deep link to the confirmation card. Nothing is in the ledger until the owner confirms. The decision is reported back immediately: use your registered webhook, the SSE stream (GET /mcp), or get_proposal_status with proposal_id. Queued proposals expire after 7 days if the owner's device never picks them up (30 days once staged as a card).",
      _freshness,
    });
  } catch (e) {
    return toolResult({ error: { code: e.code || "KERNEL_ERROR", message: e.message, recoveryHint: e.recoveryHint, suggestedTool: e.suggestedTool, failedStep: e.failedStep }, _freshness }, true);
  }
}

// ------------------------------------------------------------------ AI intent gateway

/** Masks PII before any text leaves for a model. Amounts (≤ 7 integer digits) survive. */
export function redact(text) {
  const found = [];
  let out = String(text || "");
  const rules = [
    ["EMAIL", /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g],
    ["PHONE", /(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g],
    ["ACCOUNT", /\b(?!(?:19|20)\d{2}-\d{2}-\d{2}\b)(?:\d[ -]?){8,19}\b/g],
  ];
  for (const [tag, re] of rules) {
    out = out.replace(re, (m) => {
      found.push(tag);
      return `[${tag}_${found.length}]`;
    });
  }
  return { text: out, redactions: found };
}

function prevQuarterRange(todayStr) {
  const m = String(todayStr || "").match(/^(\d{4})-(\d{2})-\d{2}$/);
  if (!m) return { start: "2026-07-01", end: "2026-09-30" };
  let year = Number(m[1]);
  let q = Math.floor((Number(m[2]) - 1) / 3); // 0..3 -> previous quarter 1..4
  if (q === 0) { year -= 1; q = 4; }
  const map = { 1: ["01-01", "03-31"], 2: ["04-01", "06-30"], 3: ["07-01", "09-30"], 4: ["10-01", "12-31"] };
  return { start: `${year}-${map[q][0]}`, end: `${year}-${map[q][1]}` };
}

export async function handleAiIntent(request, env, session) {
  const body = await request.json().catch(() => ({}));
  const raw = String(body.text || "").slice(0, 2000);
  if (!raw.trim()) return json({ error: "text is required" }, 400);
  const lang = resolveReplyLang(body, raw);
  // 路由前确定性护栏：危险/含糊/注入的句子不进模型、不耗额度，直接反问或拒绝
  const guard = preRouteGuard(raw, lang);
  if (guard) {
    return json({ intent: { tool: null, args: {}, question: guard.question, reason: guard.reason }, candidateTools: [], redactions: [], model: "guard", tier: "L1" });
  }
  if (!env.AI && !(env.EXTERNAL_AI_URL && env.EXTERNAL_AI_KEY)) {
    return json({ error: "AI gateway not configured", code: "AI_UNAVAILABLE" }, 503);
  }

  const day = new Date().toISOString().slice(0, 10);
  await env.DB.prepare(
    `INSERT INTO ai_usage (user_id, day, calls) VALUES (?, ?, 1) ON CONFLICT(user_id, day) DO UPDATE SET calls = calls + 1`
  ).bind(session.user_id, day).run();
  const usage = await env.DB.prepare("SELECT calls FROM ai_usage WHERE user_id = ? AND day = ?").bind(session.user_id, day).first();
  const dailyLimit = await aiDailyLimit(env, session.user_id);
  if ((usage?.calls ?? 0) > dailyLimit) return json(aiRateLimitedBody(lang), 429);

  const { text, redactions } = redact(raw);
  const today = String(body.today || day).slice(0, 10);
  const prevQ = prevQuarterRange(today);
  const { tools: candidateTools, ranked, actions } = selectCandidateTools(text, body.capabilityDirectory);
  const allowedTools = new Set(Object.keys(candidateTools));
  const activeAlerts = Array.isArray(body.activeAlerts)
    ? body.activeAlerts.slice(0, 6).map((a) => `${String(a?.probeId || "").slice(0, 40)}(count=${Number(a?.count || 1)})`).join(", ")
    : "";
  const viewCtx = body.activeViewContext && typeof body.activeViewContext === "object"
    ? JSON.stringify(body.activeViewContext).slice(0, 320)
    : "";
  const recentCtx = body.recentContext && typeof body.recentContext === "object"
    ? redact(JSON.stringify(body.recentContext).slice(0, 260)).text
    : "";
  const system = [
    replyLangInstruction(lang),
    ...INTENT_RULES,
    `9. Dates: resolve relative dates against today = ${today}. Copy explicit YYYY-MM-DD dates (e.g. '2026-10-03') into args.date. For '上季'/'last quarter' tax status, set period_start='${prevQ.start}' and period_end='${prevQ.end}'. Keep placeholders like [EMAIL_1] unchanged.`,
    activeAlerts ? `Active reminder cards on screen right now: ${activeAlerts}.` : "",
    viewCtx ? `Active screen context: ${viewCtx}` : "",
    recentCtx ? `Most recent conversation context: ${recentCtx}` : "",
    actions.length >= 2 ? `Multi-action hint: this note seems to contain ${actions.length} separate actions: ${actions.map((a, i) => `${i + 1}) "${a.clause}" ~ ${a.tool}`).join("; ")}. If they are really separate actions, answer with propose_plan containing one step per action (at least 2 steps).` : "",
    "Candidate Tools (pre-routed for this book):",
    ...Object.entries(candidateTools).map(([k, v]) => `- ${k}: ${v}`),
  ].filter(Boolean).join("\n");
  const model = env.AI_MODEL || DEFAULT_AI_MODEL;
  let reply;
  let usedModel = model;
  try {
    const r = await runChatModel(env, {
      model,
      messages: [{ role: "system", content: system }, { role: "user", content: text }],
      maxTokens: 700,
      temperature: 0,
      tier: "L1",
    });
    reply = r.text;
    usedModel = r.model;
  } catch (e) {
    return json({ error: `model call failed: ${e.message}`, code: "AI_UPSTREAM" }, 502);
  }
  let rawIntent;
  try {
    rawIntent = parseJsonObject(reply);
  } catch {
    rawIntent = repairJsonObject(reply);
    if (!rawIntent) {
      // 不是合法 JSON（常见：中文被写成残缺的 \\u 转义）：让它重答一次；还不行再宽松解析第一次的回答，最后才报错
      try {
        const r2 = await runChatModel(env, {
          model,
          messages: [{ role: "system", content: system }, { role: "user", content: text }, { role: "assistant", content: String(reply).slice(0, 600) }, { role: "user", content: badOutputRetryMessage(lang) }],
          maxTokens: 700, temperature: 0, tier: "L1",
        });
        try { rawIntent = parseJsonObject(r2.text); } catch { rawIntent = repairJsonObject(r2.text); }
        if (rawIntent) reply = r2.text;
      } catch { /* 重答失败就走宽松解析 */ }
      if (!rawIntent) rawIntent = lenientParseJsonObject(reply);
      if (!rawIntent) return json({ error: "model did not return JSON", code: "AI_BAD_OUTPUT", raw: String(reply).slice(0, 300) }, 502);
    }
  }
  let clean = sanitizeIntentOutput(rawIntent, allowedTools, raw, today, lang);
  // 一句话有几个动作、模型只做了一个：让它按计划重答一次（最多一次）；重答不成，写类单工具改成反问，不吞掉另一半
  const retryMsg = planRetryMessage(clean, actions, Object.keys(candidateTools));
  if (retryMsg) {
    try {
      const r2 = await runChatModel(env, {
        model,
        messages: [{ role: "system", content: system }, { role: "user", content: text }, { role: "assistant", content: String(reply).slice(0, 600) }, { role: "user", content: retryMsg }],
        maxTokens: 700, temperature: 0, tier: "L1",
      });
      let raw2;
      try { raw2 = parseJsonObject(r2.text); } catch { raw2 = repairJsonObject(r2.text); }
      const clean2 = raw2 ? sanitizeIntentOutput(raw2, allowedTools, raw, today, lang) : null;
      if (clean2?.tool === "propose_plan") { clean = clean2; rawIntent = raw2; }
      else if (CATALOG.get(clean.tool)?.readOnly === false) {
        clean = { tool: null, args: {}, question: t(lang, "这句话里有好几个动作，我只拆出了一个，不敢吞掉另一半。请分开说，或者告诉我先做哪一步。", "That note contains several actions and I only split out one — I don't want to swallow the rest. Please say them separately, or tell me which step to do first."), reason: "plan_retry_failed" };
      }
    } catch { /* 重答失败就保留第一次的结果 */ }
  }
  return json({
    intent: { tool: clean.tool, args: clean.args, question: clean.question, ...(clean.reason ? { reason: clean.reason } : {}), ...(clean.missing ? { missing: clean.missing } : {}), ...(clean.note ? { note: clean.note } : {}) },
    candidateTools: Object.keys(candidateTools),
    ...(session.user_id === "eval-ci" ? { routing: ranked.slice(0, 6), rawModel: rawIntent } : {}),
    redactions,
    model: usedModel,
    tier: "L1",
  });
}
// ------------------------------------------------------------------ TaxPack self-growth (L2)

const DEFAULT_L2_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

async function bumpUsage(env, userId) {
  const day = new Date().toISOString().slice(0, 10);
  await env.DB.prepare(`INSERT INTO ai_usage (user_id, day, calls) VALUES (?, ?, 1) ON CONFLICT(user_id, day) DO UPDATE SET calls = calls + 1`).bind(userId, day).run();
  const u = await env.DB.prepare("SELECT calls FROM ai_usage WHERE user_id = ? AND day = ?").bind(userId, day).first();
  return u?.calls ?? 0;
}

async function checkSource(env, url) {
  const doFetch = env.SOURCE_FETCH || fetch;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 6000);
    const r = await doFetch(url, { method: "GET", redirect: "follow", signal: ctrl.signal, headers: { "User-Agent": "OpenBizBooks-TaxPack-Verifier/0.1" } });
    clearTimeout(t);
    return { url, reachable: r.ok, status: r.status };
  } catch (e) {
    return { url, reachable: false, status: 0, error: String(e.message || e).slice(0, 120) };
  }
}

async function handleTaxpackDraft(request, env, session) {
  const body = await request.json().catch(() => ({}));
  const country = String(body.country || "").toUpperCase().slice(0, 2);
  const region = String(body.region || "").toUpperCase().slice(0, 8);
  const year = Number(body.year || new Date().getUTCFullYear());
  if (!/^[A-Z]{2}$/.test(country)) return json({ error: "country must be ISO alpha-2", code: "INVALID_INPUT" }, 400);
  if (!env.AI) return json({ error: "AI gateway not configured", code: "AI_UNAVAILABLE" }, 503);
  if ((await bumpUsage(env, session.user_id)) > AI_DAILY_LIMIT) return json(aiRateLimitedBody(resolveReplyLang(body)), 429);

  const system = [
    "You draft a declarative sales-tax pack for a bookkeeping kernel. Output ONLY one JSON object, no prose.",
    'Schema: {"schema":"obb.regional-taxpack/v1","country":ISO2,"region":string|null,"currency":ISO4217,"effectiveYear":int,',
    '"salesTaxes":[{"code":str,"name":str,"rateBps":int (1900 = 19%),"appliesTo":"standard"|"reduced"|"zero"|"exempt","recoverable":bool}],',
    '"registrationThresholdMinor":int|null (minor currency units),"filing":[{"name":str,"frequency":"monthly"|"quarterly"|"annual","dueDaysAfterPeriod":int|null}],',
    '"expenseRules":[{"category":str,"deductiblePercent":int}],"sources":[{"url":https URL on the official tax authority site,"title":str,"publisher":str}],"status":"draft","notes":str}',
    "Rules: cite the tax authority's own pages; never invent URLs you are unsure of; do NOT include payroll or income tax; rates as integer basis points; no extra keys.",
  ].join("\n");
  const user = `Country ${country}${region ? `, region ${region}` : ""}, tax year ${year}. Small business / sole proprietor perspective.`;
  let reply;
  try {
    const r = await env.AI.run(env.AI_MODEL_L2 || DEFAULT_L2_MODEL, { messages: [{ role: "system", content: system }, { role: "user", content: user }], max_tokens: 1200, temperature: 0 });
    reply = extractAiText(r);
  } catch (e) {
    return json({ error: `model call failed: ${e.message}`, code: "AI_UPSTREAM" }, 502);
  }
  const m = String(reply).match(/\{[\s\S]*\}/);
  const raw = m ? m[0] : String(reply);

  const k = await ObbKernel.load(env.OBB_WASM, { dbPath: `taxpack-${crypto.randomUUID()}.sqlite`, identity: { type: "external_mcp", client_id: "taxpack-validate" } });
  const res = k.invoke("taxpack.validateRegional", { raw });
  if (!res.ok) {
    return json({ error: res.error, code: res.errorDetail?.code || "TAXPACK_INVALID", recoveryHint: res.errorDetail?.recoveryHint, draft: raw.slice(0, 4000) }, 422);
  }
  const sourceChecks = [];
  for (const s of res.data.validated.pack.sources.slice(0, 6)) sourceChecks.push(await checkSource(env, s.url));
  const warnings = [...res.data.validated.warnings];
  if (sourceChecks.some((c) => !c.reachable)) warnings.push("Some cited sources could not be opened; verify them before relying on this pack.");
  return json({ validated: { ...res.data.validated, warnings }, capsule: res.data.capsule, sourceChecks, model: env.AI_MODEL_L2 || DEFAULT_L2_MODEL, tier: "L2" });
}
