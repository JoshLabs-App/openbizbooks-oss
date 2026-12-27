// 用途：外部 AI 的「执行回执」（O-25 / D-323 + P0-4）：设备拉取收件箱后回报每条意图是出卡了还是失败了；
// 批准/拒绝由设备立即回报到 mcp_proposal_resolutions（proposal_events.js），get_proposal_status
// 先看云端回执（排队 / 出卡失败 / 等老板 / 已批准 / 已拒绝），不再等下一次备份上传；
// 备份快照只作旧版 App 的兜底。排队回执带 proposalId（= inbox id），可直接按 ID 查状态。
// 全部对「回执表还没迁移」降级：表不存在时按旧行为工作，不会报错。

import { dispatchProposalEvent, ensureProposalEventTables } from "./proposal_events.js";
import {
  WAITING_TTL_MS, ensureInboxLifecycleColumns, expireDueProposals, expiresAtOf, handleDeadProposalRoutes,
} from "./proposal_lifecycle.js";

const MAX_RETRIES = 3;

function isMissingTable(e) {
  return /no such table/i.test(String(e?.message || e));
}

/** 设备确认收件箱：results 里失败且可重试的留在队列里（最多 3 次），其余确认并记回执；旧客户端只传 ids 时与以前一样全部确认。
 *  bookId 传 null = 跨账本确认（每条 result 带 bookId，P0-4 inbox 跨账本可见）。 */
export async function ackInbox(env, userId, bookId, body, { waitUntil } = {}) {
  const ids = Array.isArray(body.ids) ? body.ids.slice(0, 200).map(String) : [];
  const results = Array.isArray(body.results) ? body.results.slice(0, 200) : [];
  const byId = new Map(results.map((r) => [String(r.id), r]));
  const now = Date.now();
  let acknowledged = 0;
  let retrying = 0;
  let receipts = true;
  for (const id of new Set([...ids, ...byId.keys()])) {
    const r = byId.get(id);
    const itemBook = bookId || (r?.bookId ? String(r.bookId) : null);
    if (!itemBook) continue;
    let deliver = true;
    let outcome = null;
    if (r && receipts) {
      try {
        const prev = await env.DB.prepare("SELECT attempts FROM mcp_inbox_receipts WHERE inbox_id = ?").bind(id).first();
        const attempts = (prev?.attempts || 0) + 1;
        const failed = r.outcome === "failed";
        const exhausted = failed && r.retryable && attempts >= MAX_RETRIES;
        outcome = !failed ? "staged" : r.retryable && !exhausted ? "retrying" : "failed";
        deliver = outcome !== "retrying";
        await env.DB.prepare(
          `INSERT INTO mcp_inbox_receipts (inbox_id, user_id, book_id, outcome, proposal_id, error_code, error_message, attempts, updated_at)
           SELECT id, user_id, book_id, ?, ?, ?, ?, ?, ? FROM mcp_inbox WHERE id = ? AND user_id = ? AND book_id = ?
           ON CONFLICT(inbox_id) DO UPDATE SET outcome = excluded.outcome, proposal_id = excluded.proposal_id, error_code = excluded.error_code,
             error_message = excluded.error_message, attempts = excluded.attempts, updated_at = excluded.updated_at`
        ).bind(outcome, r.proposalId ? String(r.proposalId).slice(0, 80) : null, r.errorCode ? String(r.errorCode).slice(0, 60) : null,
          r.errorMessage ? String(r.errorMessage).slice(0, 300) : null, attempts, now, id, userId, itemBook).run();
      } catch (e) {
        if (!isMissingTable(e)) throw e;
        receipts = false;
        outcome = null;
      }
    }
    if (!deliver) { retrying++; continue; }
    await env.DB.prepare("UPDATE mcp_inbox SET status = 'delivered', delivered_at = ? WHERE id = ? AND user_id = ? AND book_id = ?").bind(now, id, userId, itemBook).run();
    // P0-5 生命周期：出卡成功 → 过期线改到「出卡等老板 30 天」且清掉可能的已过期标记
    // （设备取走后才 ack，卡真实存在）；出卡失败 → 记终态时刻（死信/派生 key 释放用）。
    await ensureInboxLifecycleColumns(env).catch(() => {});
    if (outcome === "staged") {
      await env.DB.prepare(
        "UPDATE mcp_inbox SET expired_at = NULL, terminal_at = NULL, expires_at = created_at + ? WHERE id = ? AND user_id = ? AND book_id = ?"
      ).bind(WAITING_TTL_MS, id, userId, itemBook).run().catch(() => {});
    } else if (outcome === "failed") {
      await env.DB.prepare(
        "UPDATE mcp_inbox SET terminal_at = COALESCE(terminal_at, ?) WHERE id = ? AND user_id = ? AND book_id = ?"
      ).bind(now, id, userId, itemBook).run().catch(() => {});
    }
    acknowledged++;
    if (outcome === "staged" || outcome === "failed") {
      const row = await env.DB.prepare("SELECT tool_name FROM mcp_inbox WHERE id = ?").bind(id).first().catch(() => null);
      await dispatchProposalEvent(env, {
        type: outcome === "staged" ? "proposal.staged" : "proposal.failed",
        userId, bookId: itemBook, proposalId: id,
        kernelProposalId: r.proposalId || null, toolName: row?.tool_name || null,
        state: outcome === "staged" ? "waiting_for_owner" : "failed_on_device",
      }, { waitUntil });
    }
  }
  return { ok: true, acknowledged, retrying, receipts };
}

async function inboxRow(env, userId, bookId, { key, proposalId }) {
  const base = `SELECT i.id, i.book_id, i.tool_name, i.status, i.created_at, i.delivered_at, i.expires_at, i.expired_at,
    r.outcome, r.proposal_id AS kernel_proposal_id, r.error_code, r.error_message, r.attempts,
    res.decision, res.resolved_at, res.resolved_entity_type, res.resolved_entity_id, res.summary AS resolution_summary`;
  const joins = `FROM mcp_inbox i
    LEFT JOIN mcp_inbox_receipts r ON r.inbox_id = i.id
    LEFT JOIN mcp_proposal_resolutions res ON res.inbox_id = i.id`;
  const attempts = [];
  if (proposalId) {
    attempts.push([`${base} ${joins} WHERE i.user_id = ? AND i.book_id = ? AND i.id = ?`, [userId, bookId, proposalId]]);
    attempts.push([`${base} ${joins} WHERE i.user_id = ? AND i.book_id = ? AND r.proposal_id = ? ORDER BY i.created_at DESC LIMIT 1`, [userId, bookId, proposalId]]);
  }
  if (key) attempts.push([`${base} ${joins} WHERE i.user_id = ? AND i.book_id = ? AND i.idempotency_key = ?`, [userId, bookId, key]]);
  for (const [sql, binds] of attempts) {
    try {
      const row = await env.DB.prepare(sql).bind(...binds).first();
      if (row) return row;
    } catch (e) {
      if (!isMissingTable(e)) throw e;
      // 回执/批准表还没迁移：退回只看收件箱本身（旧行为）
      const where = proposalId ? "id = ?" : "idempotency_key = ?";
      return await env.DB.prepare(
        `SELECT id, book_id, tool_name, status, created_at, delivered_at FROM mcp_inbox WHERE user_id = ? AND book_id = ? AND ${where}`
      ).bind(userId, bookId, proposalId || key).first();
    }
  }
  return null;
}

/**
 * get_proposal_status（P0-4）：按 proposal_id（排队回执给的 ID 或设备上的卡片 ID）
 * 或 idempotency_key 查。批准/拒绝看设备立即回报的 resolutions，不等备份；
 * 只有旧版 App 没回报时才退回备份快照里的卡片状态。
 */
export async function proposalStatus(ctx, kernel, base, args) {
  const key = String(args.idempotency_key || "").trim();
  const proposalId = String(args.proposal_id || "").trim();
  const asKernel = async () => kernel.call("tools.call", { ...base, name: "get_proposal_status", arguments: args });
  if (!key && !proposalId) return asKernel();
  await ensureProposalEventTables(ctx.env).catch(() => {});
  await expireDueProposals(ctx.env, Date.now(), { userId: ctx.session.user_id, bookId: ctx.bookId, waitUntil: ctx.waitUntil }).catch(() => {});
  const row = await inboxRow(ctx.env, ctx.session.user_id, ctx.bookId, { key, proposalId });
  if (!row) {
    // 云端没有这条：可能是本机 Bibi 的卡，问备份快照；连备份也没有就如实说没找到。
    const k = await asKernel();
    return k?.found ? { ...k, source: "latest synced backup" } : k;
  }
  const common = {
    ok: true, found: true, proposalId: row.id, kernelProposalId: row.kernel_proposal_id || null,
    bookId: row.book_id, toolName: row.tool_name, queuedAt: row.created_at,
    expiresAt: expiresAtOf(row), expiredAt: row.expired_at || null,
  };
  if (row.decision) {
    const approved = row.decision === "approved";
    return {
      ...common, state: row.decision, status: row.decision, resolvedAt: row.resolved_at,
      resolvedEntityType: row.resolved_entity_type || null, resolvedEntityId: row.resolved_entity_id || null,
      summary: approved ? "老板已批准，已经入账 / 已执行。" : "老板没批准这张卡，账没有变。",
      summaryEn: approved ? "The owner approved it; it has been posted/executed." : "The owner did not approve this card; the books are unchanged.",
      source: "owner device (reported immediately on confirm)",
      nextStep: approved ? "Done. Read the ledger if you need the resulting figures." : "Do not resubmit the same request unless the owner asks; the books are unchanged.",
    };
  }
  if (row.expired_at) {
    // P0-5 TTL：排队 7 天没被设备取走 / 出卡 30 天老板未决 → 过期。账没变；
    // 老板事后在设备上批准了那张卡，决议回报会覆盖这里（上面 decision 分支优先）。
    return {
      ...common, state: "expired", status: "expired",
      summary: "这张卡过期了（排队 7 天没被老板设备取走，或出卡 30 天老板还没确认），账没有变。老板可以在 App「外部 AI 连接 → 过期/失败的提议」里重提。",
      summaryEn: "This proposal expired (queued 7 days without the owner's device picking it up, or staged 30 days without a decision); the books are unchanged. The owner can requeue it in the app under Settings → External AI connections → Expired/failed proposals.",
      source: "cloud inbox (TTL)",
      nextStep: "Do not reuse this idempotency_key. If the request is still wanted, ask the owner to requeue it from the dead-letter list, or submit again with a NEW idempotency_key.",
    };
  }
  if (row.status === "queued") {
    return {
      ...common, state: row.outcome === "retrying" ? "device_retrying" : "queued_in_cloud",
      summary: row.outcome === "retrying" ? `老板的手机试过 ${row.attempts} 次还没成功出卡（${row.error_message || row.error_code || "原因未知"}），会自动再试。` : "已排队，老板已收到提醒；他打开 App 同步后变成待确认的卡，现在账里什么都没变。",
      summaryEn: row.outcome === "retrying" ? `The owner's phone tried ${row.attempts} time(s) and hasn't produced the card yet (${row.error_message || row.error_code || "unknown reason"}); it will retry automatically.` : "Queued and the owner has been notified. It becomes a pending confirmation card when the owner opens the app and syncs; nothing in the books has changed yet.",
      nextStep: "Do not resend. Register a webhook or open the SSE stream (GET /mcp) to be notified, or ask again later with proposal_id.",
    };
  }
  if (row.outcome === "failed") {
    return {
      ...common, state: "failed_on_device", errorCode: row.error_code, errorMessage: row.error_message,
      summary: `老板的手机没能把这条变成卡片（${row.error_message || row.error_code || "原因未知"}），账没有变。`,
      summaryEn: `The owner's phone couldn't turn this into a card (${row.error_message || row.error_code || "unknown reason"}); the books are unchanged.`,
      nextStep: "Fix the cause named in errorMessage and submit again with a NEW idempotency_key.",
    };
  }
  if (row.outcome === "staged") {
    // 出过卡但还没批准回报：先看备份（旧版 App 批准后不回报，只能靠备份），备份里已批/已拒就以备份为准。
    const k = await asKernel().catch(() => null);
    if (k?.found && (k.state === "approved" || k.state === "rejected" || k.state === "expired")) {
      return { ...common, ...k, proposalId: row.id, kernelProposalId: k.proposalId || row.kernel_proposal_id, queuedAt: row.created_at, source: "latest synced backup" };
    }
    return {
      ...common, state: "waiting_for_owner",
      summary: "卡片已经在老板的待确认里，等老板点「好」或「不要」；批准前账不会变。批准/拒绝会立即回报，不用等备份。",
      summaryEn: "The card is in the owner's pending confirmations, waiting for their tap. The books do not change until they approve; the decision is reported back immediately.",
      source: "owner device (card staged)",
      nextStep: "Wait for the webhook/SSE notification or ask again later with proposal_id. Do not resend.",
    };
  }
  const k = await asKernel().catch(() => null);
  if (k?.found) return { ...common, ...k, proposalId: row.id, kernelProposalId: k.proposalId || null, queuedAt: row.created_at, source: "latest synced backup" };
  return {
    ...common, state: "delivered_outcome_unknown",
    summary: "手机已经取走这条请求，但没有留下处理结果（旧版本手机或回执功能未启用），不能确定出没出卡。",
    summaryEn: "The phone picked up this request but left no outcome (old app version or receipts not enabled), so it's unknown whether a card was created.",
    nextStep: "Ask the owner to check the pending confirmations; do not resend with a new key.",
  };
}

/** 老板侧收件箱路由：跨账本拉取/摘要/确认（P0-4）+ 旧的单账本拉取/确认（兼容旧客户端）。 */
export async function handleInboxRoutes(request, env, path, session, helpers) {
  const userId = session.user_id;
  const dead = await handleDeadProposalRoutes(request, env, path, session);
  if (dead) return dead;
  await ensureProposalEventTables(env).catch(() => {});
  await expireDueProposals(env, Date.now(), { userId, waitUntil: helpers?.waitUntil }).catch(() => {});
  const json = (data, status = 200) => new Response(JSON.stringify(data), {
    status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" },
  });
  // P0-4 inbox 跨账本：一次拉全部账本的排队卡（每条带 bookId/bookName），确认也跨账本回报。
  if (path === "/v1/mcp-inbox" && request.method === "GET") {
    const { results } = await env.DB.prepare(
      `SELECT i.id, i.book_id, i.tool_name, i.args_json, i.idempotency_key, i.client_id, i.created_at, i.payload_hash, i.status, b.name AS book_name, c.connection_id
       FROM mcp_inbox i LEFT JOIN books b ON b.user_id = i.user_id AND b.book_id = i.book_id
       LEFT JOIN mcp_inbox_connections c ON c.inbox_id = i.id
       LEFT JOIN mcp_inbox_receipts r ON r.inbox_id = i.id
       LEFT JOIN mcp_proposal_resolutions res ON res.inbox_id = i.id
       WHERE i.user_id = ? AND i.expired_at IS NULL
         AND (i.status = 'queued' OR (i.status = 'delivered' AND r.outcome = 'staged' AND res.inbox_id IS NULL))
       ORDER BY i.created_at ASC LIMIT 200`
    ).bind(userId).all();
    return json({ items: results.map((r) => ({ id: r.id, redeliver: r.status === 'delivered', bookId: r.book_id, bookName: r.book_name || r.book_id, tool: r.tool_name, args: JSON.parse(r.args_json), idempotencyKey: r.idempotency_key, clientId: r.client_id, connectionId: r.connection_id || null, sourceKey: String(r.client_id || "").startsWith("colleague-email") ? "email-agent" : (r.connection_id || r.client_id), payloadHash: r.payload_hash || "", createdAt: r.created_at })) });
  }
  if (path === "/v1/mcp-inbox/summary" && request.method === "GET") {
    const row = await env.DB.prepare(
      "SELECT COUNT(*) AS n, MAX(created_at) AS latest FROM mcp_inbox WHERE user_id = ? AND status = 'queued' AND expired_at IS NULL"
    ).bind(userId).first();
    const byBook = await env.DB.prepare(
      "SELECT book_id, COUNT(*) AS n FROM mcp_inbox WHERE user_id = ? AND status = 'queued' AND expired_at IS NULL GROUP BY book_id"
    ).bind(userId).all();
    return json({ ok: true, queued: row?.n ?? 0, latestAt: row?.latest ?? null, byBook: (byBook.results || []).map((r) => ({ bookId: r.book_id, queued: r.n })) });
  }
  if (path === "/v1/mcp-inbox/ack" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    return json(await ackInbox(env, userId, null, body, { waitUntil: helpers?.waitUntil }));
  }

  const inboxMatch = path.match(/^\/v1\/books\/([^/]+)\/mcp-inbox(\/ack)?$/);
  if (inboxMatch) {
    const bookId = decodeURIComponent(inboxMatch[1]);
    if (!inboxMatch[2] && request.method === "GET") {
      const { results } = await env.DB.prepare(
        `SELECT i.id, i.tool_name, i.args_json, i.idempotency_key, i.client_id, i.created_at, i.payload_hash, i.status, c.connection_id
         FROM mcp_inbox i LEFT JOIN mcp_inbox_connections c ON c.inbox_id = i.id
         LEFT JOIN mcp_inbox_receipts r ON r.inbox_id = i.id
         LEFT JOIN mcp_proposal_resolutions res ON res.inbox_id = i.id
         WHERE i.user_id = ? AND i.book_id = ? AND i.expired_at IS NULL
           AND (i.status = 'queued' OR (i.status = 'delivered' AND r.outcome = 'staged' AND res.inbox_id IS NULL))
         ORDER BY i.created_at ASC LIMIT 200`
      ).bind(userId, bookId).all();
      return json({ items: results.map((r) => ({ id: r.id, redeliver: r.status === 'delivered', tool: r.tool_name, args: JSON.parse(r.args_json), idempotencyKey: r.idempotency_key, clientId: r.client_id, connectionId: r.connection_id || null, sourceKey: String(r.client_id || "").startsWith("colleague-email") ? "email-agent" : (r.connection_id || r.client_id), payloadHash: r.payload_hash || "", createdAt: r.created_at })) });
    }
    if (inboxMatch[2] && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      return json(await ackInbox(env, userId, bookId, body, { waitUntil: helpers?.waitUntil }));
    }
  }
  return null;
}

/** list_pending_proposals 与 get_proposal_status 一致：已出卡未决的云端提议补进列表。 */
export async function mergePendingFromInbox(env, userId, bookId, data) {
  await ensureProposalEventTables(env);
  const { results } = await env.DB.prepare(
    `SELECT i.id, i.tool_name, i.args_json, i.created_at, r.proposal_id AS kernel_proposal_id
     FROM mcp_inbox i
     LEFT JOIN mcp_inbox_receipts r ON r.inbox_id = i.id
     LEFT JOIN mcp_proposal_resolutions res ON res.inbox_id = i.id
     WHERE i.user_id = ? AND i.book_id = ? AND i.expired_at IS NULL AND res.inbox_id IS NULL
       AND (i.status = 'queued' OR (i.status = 'delivered' AND r.outcome = 'staged'))
     ORDER BY i.created_at ASC LIMIT 200`
  ).bind(userId, bookId).all();
  const known = new Set((data.proposals || []).map((x) => x.proposalId));
  for (const r of results || []) {
    if (known.has(r.kernel_proposal_id) || known.has(r.id)) continue;
    let a = {}; try { a = JSON.parse(r.args_json || "{}"); } catch { a = {}; }
    const amount = Number(a.amount || 0);
    data.proposals = [...(data.proposals || []), {
      proposalId: r.id, kernelProposalId: r.kernel_proposal_id || null,
      title: a.merchant || a.customer || r.tool_name, toolName: r.tool_name,
      totalCents: Number.isFinite(amount) ? Math.round(amount * 100) : 0,
      state: "waiting_for_owner", createdAt: r.created_at,
      note: "Staged on the owner's device; open the app to confirm. If it is not visible there, sync once — the card is redelivered to every device until resolved.",
    }];
  }
  data.count = (data.proposals || []).length;
  return data;
}
