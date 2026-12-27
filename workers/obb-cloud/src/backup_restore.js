// 用途：P0-7 备份还原（服务端）——老板在 App 里选一份历史云备份还原这本账。
//
// 语义（多端一致，不靠某一台设备自觉）：
// 1. 还原前的「当前备份」先归档进历史（还原错了还能再还原回来）；
// 2. 选中的那份成为新的当前备份（MCP / 会计门户读到的就是还原后的账）；
// 3. 同步快照换成还原后的账，head_seq 推进一代（snapshot_seq = 新 head）：
//    其它设备下次同步会拉到这份快照整体换账，而不是把还原前的记录又合并回来；
// 4. 返回还原后账目的校验统计（交易笔数 + 逐科目余额），客户端还原完逐项对照。
// 旧同步记录（ledger_ops）保留作审计，但序号都在新代次之前，不会再被拉取应用。

import { ObbKernel } from "../kernel/obb-kernel.mjs";
import { bookBackupPrefix, bookDbKey, bookSnapshotKey } from "./r2_cleanup.js";

const BACKUP_VERSION_RE = /^\d{13}-[0-9a-f]{12}$/;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-OBB-Book, Mcp-Session-Id, Mcp-Protocol-Version, X-Content-Sha256, X-OBB-Backup-Format, X-OBB-Backup-Scope, X-OBB-Backup-Seq",
};
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...cors } });

async function sha256HexBytes(bytes) {
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 还原后账目的校验统计：交易笔数 + 逐科目余额（客户端还原完逐项对照）。 */
export function bookStats(kernel, bookId) {
  const book = kernel.call("book.get", { bookId });
  const accounts = (kernel.call("ledger.accountBalances", { bookId }).accounts || [])
    .map((a) => ({ code: a.code, balanceCents: a.balanceCents }))
    .sort((x, y) => (x.code < y.code ? -1 : x.code > y.code ? 1 : 0));
  return { name: book.name, transactionCount: book.transactionCount, accounts };
}

/**
 * POST /v1/books/:id/backups/restore { version: "current" | "<历史版本号>" }
 * helpers 由 cloud.js 注入（归档/淘汰与上传路径同一套保留规则，不复制逻辑）。
 */
export async function handleBackupRestore(request, env, path, session, helpers) {
  const m = path.match(/^\/v1\/books\/([^/]+)\/backups\/restore$/);
  if (!m || request.method !== "POST") return null;
  const userId = session.user_id;
  const bookId = decodeURIComponent(m[1]);
  const body = await request.json().catch(() => ({}));
  const version = String(body.version || "");
  if (version !== "current" && !BACKUP_VERSION_RE.test(version)) {
    return json({ error: "no such backup version", code: "BACKUP_NOT_FOUND" }, 404);
  }
  const key = version === "current" ? bookDbKey(userId, bookId) : `${bookBackupPrefix(userId, bookId)}${version}.sqlite`;
  const obj = env.BOOKS ? await env.BOOKS.get(key) : null;
  if (!obj) return json({ error: "no such backup version", code: "BACKUP_NOT_FOUND" }, 404);
  const bytes = new Uint8Array(await obj.arrayBuffer());
  const sha = await sha256HexBytes(bytes);

  // 先在云端内核里打开验证：镜像里必须有这本账，且能算出校验统计；打不开就不动任何东西。
  let kernel;
  let stats;
  try {
    kernel = await ObbKernel.load(env.OBB_WASM, {
      dbPath: `cloud-restore-${userId}-${bookId}.sqlite`,
      identity: { type: "in_app_owner", actor_id: "cloud-backup-restore" },
    });
    kernel.importDb(bytes);
    const ids = kernel.call("backup.scope", {}).bookIds;
    if (!ids.includes(bookId)) {
      return json({ error: "Backup image does not contain this book.", code: "BACKUP_SCOPE" }, 400);
    }
    stats = bookStats(kernel, bookId);
  } catch {
    return json({ error: "backup image could not be opened", code: "BACKUP_INVALID" }, 400);
  }

  const now = Date.now();
  const row = await env.DB.prepare("SELECT head_seq FROM books WHERE user_id = ? AND book_id = ? AND deleted_at IS NULL")
    .bind(userId, bookId).first();
  const newHead = Number(row?.head_seq || 0) + 1;

  // 1) 还原前的当前备份归档进历史（与备份内容相同时不产生新版本）。
  const curRow = await env.DB.prepare("SELECT updated_at FROM book_images WHERE user_id = ? AND book_id = ?")
    .bind(userId, bookId).first();
  await helpers.archiveCurrentBackup(env, userId, bookId, sha, curRow?.updated_at);
  // 2) 选中的那份成为当前备份；seq = 新代次（这份备份覆盖到还原点为止的全部同步记录）。
  const scope = obj.customMetadata?.scope === "book" ? "book" : "all";
  await env.BOOKS.put(bookDbKey(userId, bookId), bytes, {
    customMetadata: { sha256: sha, format: scope === "book" ? "2" : "1", scope, createdAt: String(now), seq: String(newHead), restoredFrom: version },
  });
  await helpers.pruneBackupHistory(env, userId, bookId, now);
  // 3) 同步快照换成还原后的账并推进一代：其它设备拉到快照整体换账。
  const snapshot = kernel.call("sync.exportSnapshot", { bookId });
  snapshot.baseSeq = newHead;
  const snapshotStr = JSON.stringify(snapshot);
  const snapshotSha = await sha256HexBytes(new TextEncoder().encode(snapshotStr));
  await env.BOOKS.put(bookSnapshotKey(userId, bookId), new TextEncoder().encode(snapshotStr), {
    customMetadata: { sha256: snapshotSha, baseSeq: String(newHead) },
  });
  const meta = (snapshot.tables?.books || [])[0] || {};
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO books (user_id, book_id, name, country, currency, head_seq, snapshot_seq, snapshot_sha256, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, book_id) DO UPDATE SET
         name = excluded.name, country = excluded.country, currency = excluded.currency,
         head_seq = excluded.head_seq, snapshot_seq = excluded.snapshot_seq,
         snapshot_sha256 = excluded.snapshot_sha256, snapshot_json = NULL,
         deleted_at = NULL, updated_at = excluded.updated_at`
    ).bind(userId, bookId, meta.name || bookId, meta.country || "", meta.currency || "", newHead, newHead, snapshotSha, now),
    env.DB.prepare(
      `INSERT INTO book_images (user_id, book_id, sha256, size_bytes, device_id, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, book_id) DO UPDATE SET sha256 = excluded.sha256, size_bytes = excluded.size_bytes,
         device_id = excluded.device_id, updated_at = excluded.updated_at`
    ).bind(userId, bookId, sha, bytes.length, session.device_id || "", now),
  ]);

  return json({
    ok: true, bookId, version, restoredAt: now, headSeq: newHead,
    sha256: sha, sizeBytes: bytes.length, stats,
  });
}
