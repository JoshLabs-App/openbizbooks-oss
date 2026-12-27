// 用途：D1+R2 账本列表、用户偏好、OpLog 幂等推送/增量拉取、快照检查点压缩与账户数据清除路由。

import { json, sha256Hex, snapshotKey } from "./http.js";
import { deleteBookR2Objects, deleteR2Prefix } from "./r2_cleanup.js";

const MAX_PUSH_BATCH = 250;
const DEFAULT_PULL_LIMIT = 2500;

export async function handleSyncAndBookRoutes(request, env, url, path, session) {
  const userId = session.user_id;

  if (path === "/v1/books" && request.method === "GET") {
    const rows = await env.DB.prepare(
      `SELECT b.book_id, b.name, b.country, b.currency, b.head_seq, b.snapshot_seq, b.snapshot_sha256, b.updated_at,
              bi.sha256 AS backup_sha256, bi.updated_at AS backup_at
       FROM books b
       LEFT JOIN book_images bi ON bi.user_id = b.user_id AND bi.book_id = b.book_id
       WHERE b.user_id = ? AND b.deleted_at IS NULL ORDER BY b.updated_at ASC`
    )
      .bind(userId)
      .all();
    const books = (rows.results || []).map((b) => ({
      bookId: b.book_id,
      name: b.name,
      country: b.country,
      currency: b.currency,
      headSeq: Number(b.head_seq || 0),
      snapshotSeq: Number(b.snapshot_seq || 0),
      hasSnapshot: !!b.snapshot_sha256,
      updatedAt: Number(b.updated_at || 0),
      // P0-2：云端备份现状，客户端据此决定哪本账的备份要刷（内容一致就跳过，别的设备覆盖过就重传自愈）。
      backupSha256: b.backup_sha256 || null,
      backupAt: b.backup_at ? Number(b.backup_at) : null,
    }));
    return json({ ok: true, books });
  }

  if (path.startsWith("/v1/books/") && request.method === "DELETE") {
    const rawRest = path.slice("/v1/books/".length);
    if (!rawRest.includes("/")) {
      const targetBookId = decodeURIComponent(rawRest);
      if (!targetBookId) return json({ error: "bookId required" }, 400);
      const now = Date.now();
      // P0-7：删单本账清干净——R2 当前备份 + 全部历史备份 + JSON 快照（分页删，
      // 不漏 >1000 的情况），D1 同步记录/备份索引/排队提议/CPA 链接/外部 AI
      // 连接与回调一并清，与删号承诺同一口径。books 行留墓碑（deleted_at），
      // 别的设备若还留着本机副本并再次同步，会把这本账带回来——确认文案已明说。
      const r2ObjectsDeleted = await deleteBookR2Objects(env, userId, targetBookId);
      await env.DB.batch([
        env.DB.prepare("DELETE FROM ledger_ops WHERE user_id = ? AND book_id = ?").bind(userId, targetBookId),
        env.DB.prepare("DELETE FROM book_images WHERE user_id = ? AND book_id = ?").bind(userId, targetBookId),
        env.DB.prepare("UPDATE books SET deleted_at = ?, snapshot_json = NULL, snapshot_sha256 = NULL, snapshot_seq = 0, updated_at = ? WHERE user_id = ? AND book_id = ?").bind(now, now, userId, targetBookId),
      ]);
      for (const [sql, binds] of [
        ["DELETE FROM mcp_webhook_deliveries WHERE user_id = ? AND connection_id IN (SELECT connection_id FROM mcp_webhooks WHERE user_id = ? AND book_id = ?)", [userId, userId, targetBookId]],
        ["DELETE FROM mcp_inbox_connections WHERE inbox_id IN (SELECT id FROM mcp_inbox WHERE user_id = ? AND book_id = ?)", [userId, targetBookId]],
      ]) {
        try {
          await env.DB.prepare(sql).bind(...binds).run();
        } catch (e) {
          if (!/no such table|no such column/i.test(String(e?.message || e))) throw e;
        }
      }
      for (const table of ["mcp_inbox", "mcp_inbox_receipts", "mcp_proposal_resolutions",
        "cpa_share_links", "cpa_review_notes", "agent_mailboxes", "agent_work_items",
        "agent_trust_rules", "mcp_webhooks", "mcp_connections", "mcp_audit_log", "trust_audit", "trust_events", "mcp_files",
        "invoice_deliveries", "invoice_share_links", "invoice_sender_settings"]) {
        try {
          await env.DB.prepare(`DELETE FROM ${table} WHERE user_id = ? AND book_id = ?`).bind(userId, targetBookId).run();
        } catch (e) {
          if (!/no such table|no such column/i.test(String(e?.message || e))) throw e;
        }
      }
      // 绑这本账的旧版 MCP 会话令牌一并失效（device_id 形如 mcp_<随机>~<bookId>）。
      try {
        await env.DB.prepare(
          "DELETE FROM sessions WHERE user_id = ? AND platform = 'mcp' AND substr(device_id, length(device_id) - length(?)) = '~' || ?"
        ).bind(userId, targetBookId, targetBookId).run();
      } catch (e) {
        if (!/no such table|no such column/i.test(String(e?.message || e))) throw e;
      }
      return json({ ok: true, deletedBookId: targetBookId, r2ObjectsDeleted });
    }
  }

  if (path === "/v1/prefs" && request.method === "GET") {
    const u = await env.DB.prepare("SELECT dismissed_reminders_json FROM users WHERE id = ?").bind(userId).first();
    let dismissedReminders = [];
    try {
      dismissedReminders = JSON.parse(u?.dismissed_reminders_json || "[]");
    } catch {}
    return json({ ok: true, dismissedReminders: Array.isArray(dismissedReminders) ? dismissedReminders : [] });
  }

  if (path === "/v1/prefs" && request.method === "PUT") {
    const body = await request.json();
    const arr = Array.isArray(body.dismissedReminders) ? body.dismissedReminders.map(String).slice(0, 500) : [];
    await env.DB.prepare("UPDATE users SET dismissed_reminders_json = ?, updated_at = ? WHERE id = ?")
      .bind(JSON.stringify(arr), Date.now(), userId)
      .run();
    return json({ ok: true });
  }

  // OpLog Batch Push (100% Idempotent by `op_id`, Monotonic `seq` per book)
  if (path === "/v1/sync/push" && request.method === "POST") {
    const body = await request.json();
    const booksMeta = Array.isArray(body.books) ? [...body.books] : [];
    if (body.bookId && body.bookMeta && typeof body.bookMeta === "object") {
      booksMeta.push({
        id: body.bookId,
        name: body.bookMeta.name,
        country: body.bookMeta.country,
        currency: body.bookMeta.currency,
      });
    }
    const incomingOps = Array.isArray(body.ops) ? body.ops.slice(0, MAX_PUSH_BATCH) : [];
    const now = Date.now();

    for (const bm of booksMeta) {
      if (!bm || !bm.id) continue;
      await env.DB.prepare(
        `INSERT INTO books (user_id, book_id, name, country, currency, head_seq, snapshot_seq, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, 0, ?)
         ON CONFLICT(user_id, book_id) DO UPDATE SET
           -- Once a snapshot exists it is the book's truth (a fresh device's placeholder
           -- "default" must not rename it); snapshot uploads refresh these columns.
           name = CASE WHEN books.snapshot_sha256 IS NULL THEN excluded.name ELSE books.name END,
           country = CASE WHEN books.snapshot_sha256 IS NULL THEN excluded.country ELSE books.country END,
           currency = CASE WHEN books.snapshot_sha256 IS NULL THEN excluded.currency ELSE books.currency END,
           deleted_at = NULL,
           updated_at = excluded.updated_at`
      )
        .bind(
          userId,
          String(bm.id),
          String(bm.name || "My Business"),
          String(bm.country || "CA"),
          String(bm.currency || "CAD"),
          now
        )
        .run();
    }

    const acked = [];
    const headSeqs = {};

    for (const op of incomingOps) {
      const bookId = String(op.bookId || "");
      const opId = String(op.opId || "");
      if (!bookId || !opId) continue;

      const dup = await env.DB.prepare(
        "SELECT seq FROM ledger_ops WHERE user_id = ? AND op_id = ?"
      )
        .bind(userId, opId)
        .first();

      if (dup) {
        acked.push({ opId, seq: Number(dup.seq) });
        headSeqs[bookId] = Math.max(headSeqs[bookId] || 0, Number(dup.seq));
        continue;
      }

      await env.DB.prepare(
        `INSERT INTO books (user_id, book_id, name, country, currency, head_seq, snapshot_seq, updated_at)
         VALUES (?, ?, 'My Business', 'CA', 'CAD', 0, 0, ?)
         ON CONFLICT(user_id, book_id) DO NOTHING`
      )
        .bind(userId, bookId, now)
        .run();

      const bookRow = await env.DB.prepare(
        "SELECT head_seq FROM books WHERE user_id = ? AND book_id = ?"
      )
        .bind(userId, bookId)
        .first();

      const nextSeq = Number(bookRow?.head_seq || 0) + 1;
      const payloadStr =
        typeof op.payload === "string" ? op.payload : JSON.stringify(op.payload ?? {});

      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO ledger_ops
           (user_id, book_id, seq, op_id, hlc, entity_type, entity_id, operation, issued_version, payload_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          userId,
          bookId,
          nextSeq,
          opId,
          String(op.hlc || ""),
          String(op.entityType || ""),
          String(op.entityId || ""),
          String(op.operation || "upsert"),
          Number(op.issuedVersion || 0),
          payloadStr,
          String(op.createdAt || new Date(now).toISOString())
        ),
        env.DB.prepare(
          "UPDATE books SET head_seq = ?, updated_at = ? WHERE user_id = ? AND book_id = ?"
        ).bind(nextSeq, now, userId, bookId),
      ]);

      acked.push({ opId, seq: nextSeq });
      headSeqs[bookId] = nextSeq;
    }

    return json({ ok: true, acked, headSeqs });
  }

  // OpLog Incremental Pull + Instant Snapshot Fast-Forward
  if (path === "/v1/sync/pull" && request.method === "GET") {
    const bookId = String(url.searchParams.get("bookId") || "");
    const afterSeq = Math.max(
      0,
      Number(url.searchParams.get("afterSeq") ?? url.searchParams.get("sinceSeq") ?? 0)
    );
    const limit = Math.min(
      5000,
      Math.max(1, Number(url.searchParams.get("limit") || DEFAULT_PULL_LIMIT))
    );
    if (!bookId) {
      return json({ error: "bookId required" }, 400);
    }

    const book = await env.DB.prepare(
      "SELECT head_seq, snapshot_seq, snapshot_json, snapshot_sha256 FROM books WHERE user_id = ? AND book_id = ? AND deleted_at IS NULL"
    )
      .bind(userId, bookId)
      .first();

    if (!book) {
      return json({ ok: true, bookId, headSeq: 0, hasMore: false, snapshot: null, ops: [] });
    }

    const headSeq = Number(book.head_seq || 0);
    const snapSeq = Number(book.snapshot_seq || 0);
    let snapshot = null;
    let effectiveAfter = afterSeq;

    // A device that has never pulled this book (afterSeq 0), or is behind the checkpoint, starts
    // from the snapshot: book.create / migrations seed rows (accounts, opening balances) that are
    // not in the OpLog, so ops alone cannot rebuild a book on a new device.
    if (book.snapshot_sha256 && (snapSeq > afterSeq || afterSeq === 0)) {
      const obj = await env.BOOKS.get(snapshotKey(userId, bookId));
      const text = obj ? new TextDecoder().decode(await obj.arrayBuffer()) : book.snapshot_json;
      if (text) {
        snapshot = JSON.parse(text);
        effectiveAfter = Math.max(afterSeq, snapSeq);
      }
    }

    const opRows = await env.DB.prepare(
      `SELECT seq, op_id, book_id, hlc, entity_type, entity_id, operation, issued_version, payload_json, created_at
       FROM ledger_ops
       WHERE user_id = ? AND book_id = ? AND seq > ?
       ORDER BY seq ASC
       LIMIT ?`
    )
      .bind(userId, bookId, effectiveAfter, limit)
      .all();

    const ops = (opRows.results || []).map((r) => ({
      opId: r.op_id,
      bookId: r.book_id,
      hlc: r.hlc,
      entityType: r.entity_type,
      entityId: r.entity_id,
      operation: r.operation,
      issuedVersion: Number(r.issued_version || 0),
      payload: JSON.parse(r.payload_json || "{}"),
      serverSeq: Number(r.seq),
      createdAt: r.created_at,
    }));

    const lastReturnedSeq = ops.length > 0 ? ops[ops.length - 1].serverSeq : effectiveAfter;
    return json({
      ok: true,
      bookId,
      headSeq: lastReturnedSeq,
      cloudHeadSeq: headSeq,
      hasMore: lastReturnedSeq < headSeq,
      snapshot,
      ops,
    });
  }

  // Snapshot Checkpoint Upload (Compacts old ops for <1s new-device restore)
  if (path === "/v1/sync/snapshot" && request.method === "PUT") {
    const body = await request.json();
    const bookId = String(body.bookId || "");
    const baseSeq = Number(body.baseSeq || 0);
    const snapshotObj = body.snapshot;
    if (!bookId || !Number.isInteger(baseSeq) || baseSeq < 0 || !snapshotObj || snapshotObj.bookId !== bookId) {
      return json({ error: "bookId, baseSeq >= 0, and a snapshot of that book required" }, 400);
    }

    const snapshotStr = JSON.stringify(snapshotObj);
    const sha256 = await sha256Hex(snapshotStr);
    const now = Date.now();
    const meta = (snapshotObj.tables?.books || [])[0] || {};
    await env.DB.prepare(
      `INSERT INTO books (user_id, book_id, name, country, currency, head_seq, snapshot_seq, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, 0, ?)
       ON CONFLICT(user_id, book_id) DO UPDATE SET deleted_at = NULL`
    )
      .bind(userId, bookId, meta.name || bookId, meta.country || "", meta.currency || "", now)
      .run();
    const row = await env.DB.prepare("SELECT head_seq, snapshot_seq, snapshot_sha256 FROM books WHERE user_id = ? AND book_id = ?")
      .bind(userId, bookId)
      .first();
    if (baseSeq > Number(row.head_seq || 0) || (row.snapshot_sha256 && baseSeq < Number(row.snapshot_seq || 0))) {
      return json({ ok: true, bookId, stale: true, snapshotSeq: Number(row.snapshot_seq || 0) });
    }
    await env.BOOKS.put(snapshotKey(userId, bookId), new TextEncoder().encode(snapshotStr), { customMetadata: { sha256, baseSeq: String(baseSeq) } });
    await env.DB.prepare(
      `UPDATE books SET snapshot_seq = ?, snapshot_json = NULL, snapshot_sha256 = ?, updated_at = ?,
         name = COALESCE(?, name), country = COALESCE(?, country), currency = COALESCE(?, currency)
       WHERE user_id = ? AND book_id = ?`
    )
      .bind(baseSeq, sha256, now, meta.name ?? null, meta.country ?? null, meta.currency ?? null, userId, bookId)
      .run();

    if (baseSeq > 200) {
      await env.DB.prepare(
        "DELETE FROM ledger_ops WHERE user_id = ? AND book_id = ? AND seq <= ?"
      )
        .bind(userId, bookId, baseSeq - 200)
        .run();
    }

    return json({ ok: true, bookId, snapshotSeq: baseSeq, sha256 });
  }

  // Product-Scoped Account Data Deletion (`delete_openbizbooks_data` equivalent)
  if (path === "/v1/account" && request.method === "DELETE") {
    // P0-7：分页删（跟 cursor），对象超过一页（1000）也不漏。
    await deleteR2Prefix(env, `users/${userId}/`);
    // AI 同事收件箱/晨报/商家信任规则也属于该账号（Google Play 删号页承诺「云端不留任何数据」）。
    // 这三张表晚于主表上线：旧库若缺表只跳过「no such table」，其他错误照常抛出。
    for (const table of ["agent_work_items", "agent_trust_rules", "agent_mailboxes",
      "mcp_connections", "mcp_audit_log", "oauth_authorizations", "oauth_login_sessions",
      "mcp_proposal_resolutions", "mcp_inbox_connections", "mcp_webhooks", "mcp_webhook_deliveries",
      "mcp_inbox_receipts", "owner_notify_state", "push_subscriptions",
      "trust_policies", "trust_policy_versions", "trust_policy_audit", "trust_audit", "trust_events",
      "mcp_files", "mcp_file_settings", "invoice_deliveries", "invoice_share_links", "invoice_sender_settings"]) {
      try {
        await env.DB.prepare(`DELETE FROM ${table} WHERE user_id = ?`).bind(userId).run();
      } catch (e) {
        if (!/no such table/i.test(String(e?.message || e))) throw e;
      }
    }
    // 该邮箱残留的登录验证码 / 邮件确认链接一并清掉，不留邮箱痕迹。
    const owner = await env.DB.prepare("SELECT email FROM users WHERE id = ?").bind(userId).first();
    if (owner?.email) {
      for (const table of ["otp_codes", "email_link_logins"]) {
        try {
          await env.DB.prepare(`DELETE FROM ${table} WHERE email = ?`).bind(owner.email).run();
        } catch (e) {
          if (!/no such table/i.test(String(e?.message || e))) throw e;
        }
      }
    }
    await env.DB.batch([
      env.DB.prepare("DELETE FROM cpa_review_notes WHERE user_id = ?").bind(userId),
      env.DB.prepare("DELETE FROM cpa_share_links WHERE user_id = ?").bind(userId),
      env.DB.prepare("DELETE FROM mcp_inbox WHERE user_id = ?").bind(userId),
      env.DB.prepare("DELETE FROM book_images WHERE user_id = ?").bind(userId),
      env.DB.prepare("DELETE FROM ai_usage WHERE user_id = ?").bind(userId),
      env.DB.prepare("DELETE FROM ledger_ops WHERE user_id = ?").bind(userId),
      env.DB.prepare("DELETE FROM books WHERE user_id = ?").bind(userId),
      env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(userId),
      env.DB.prepare("DELETE FROM users WHERE id = ?").bind(userId),
    ]);
    return json({ ok: true, deleted: true });
  }

  return null;
}
