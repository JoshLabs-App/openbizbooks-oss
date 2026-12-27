// 用途：P2-5 服务端 OpLog 物化读。备份之后已同步到云端的记录，在读之前应用到
// 一次性内核副本上，外部 AI/CPA 读到的是最新账而不是旧备份；备份读降级为兜底。
// 安全：物化用 owner 身份只做 sync.applyPull（应用老板自己设备已同步的记录），
// 随后立即收紧为 external_mcp 天花板再对外服务；物化失败如实退回备份读并保留
// pending_ops 新鲜度戳，绝不假装最新。
import { ObbKernel } from "../kernel/obb-kernel.mjs";
import { snapshotKey } from "./http.js";

const MAX_MATERIALIZE_OPS = 5000;

async function fetchOps(env, userId, bookId, afterSeq) {
  const rows = await env.DB.prepare(
    `SELECT seq, op_id, book_id, hlc, entity_type, entity_id, operation, issued_version, payload_json, created_at
     FROM ledger_ops WHERE user_id = ? AND book_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`
  ).bind(userId, bookId, afterSeq, MAX_MATERIALIZE_OPS).all();
  return (rows.results || []).map((r) => ({
    opId: r.op_id, bookId: r.book_id, hlc: r.hlc, entityType: r.entity_type, entityId: r.entity_id,
    operation: r.operation, issuedVersion: Number(r.issued_version || 0),
    payload: JSON.parse(r.payload_json || "{}"), serverSeq: Number(r.seq), createdAt: r.created_at,
  }));
}

export async function loadMaterializedKernel(env, userId, bookId, r2Key) {
  const obj = await env.BOOKS.get(r2Key(userId, bookId));
  let book = null;
  try {
    book = await env.DB.prepare(
      "SELECT head_seq, snapshot_seq, snapshot_sha256, snapshot_json FROM books WHERE user_id = ? AND book_id = ? AND deleted_at IS NULL"
    ).bind(userId, bookId).first();
  } catch { book = null; }
  const headSeq = Number(book?.head_seq || 0);
  if (!obj && !book?.snapshot_sha256 && !book?.snapshot_json) return null;

  const k = await ObbKernel.load(env.OBB_WASM, {
    dbPath: `cloud-${userId}-${bookId}.sqlite`,
    identity: { type: "in_app_owner", actor_id: "cloud-materialize" },
  });
  let meta = {};
  let uploaded = null;
  let baseSeq = null;
  let snapshot = null;
  if (obj) {
    k.importDb(new Uint8Array(await obj.arrayBuffer()));
    meta = { ...(obj.customMetadata || {}) };
    uploaded = obj.uploaded || null;
    baseSeq = meta.seq !== undefined && /^\d+$/.test(String(meta.seq)) ? Number(meta.seq) : null;
  } else {
    // 无备份但有同步快照：快照 + 后续 ops 现场建账（此前直接 NO_CLOUD_BACKUP）
    const snapObj = book.snapshot_sha256 ? await env.BOOKS.get(snapshotKey(userId, bookId)) : null;
    const text = snapObj ? new TextDecoder().decode(await snapObj.arrayBuffer()) : book.snapshot_json;
    if (!text) return null;
    snapshot = JSON.parse(text);
    baseSeq = Number(book.snapshot_seq || 0);
    meta = { seq: String(baseSeq), materializedFromSnapshot: "1" };
  }

  let materializedOps = 0;
  let effectiveSeq = baseSeq;
  if (baseSeq !== null && headSeq > baseSeq) {
    try {
      const ops = await fetchOps(env, userId, bookId, baseSeq);
      if (ops.length || snapshot) {
        const lastSeq = ops.length ? ops[ops.length - 1].serverSeq : baseSeq;
        k.call("sync.applyPull", {
          bookId, headSeq: lastSeq, snapshot, ops, now: new Date().toISOString(),
        });
        materializedOps = ops.length;
        effectiveSeq = lastSeq;
      }
    } catch {
      // 物化失败：退回备份读，pending_ops 如实保留（effectiveSeq 不动）
      materializedOps = 0;
      if (!obj) return null;
    }
  } else if (snapshot) {
    try {
      k.call("sync.applyPull", { bookId, headSeq: baseSeq, snapshot, ops: [], now: new Date().toISOString() });
    } catch { return null; }
  }
  if (effectiveSeq !== null) meta.seq = String(effectiveSeq);
  meta.materializedOps = String(materializedOps);
  // 收紧身份天花板：此后一切对外调用都是 external_mcp，直写 RPC 被内核拒绝
  k.tightenIdentity({ type: "external_mcp", client_id: "remote-mcp" });
  return { kernel: k, meta, uploaded, materializedOps, effectiveSeq, headSeq };
}
