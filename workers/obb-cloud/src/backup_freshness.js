// 用途：MCP 读回执与 CPA 门户的数据新鲜度戳（P0-2）。外部 AI / 会计读的是 R2 整库备份，
// 不是 D1 OpLog 的最新账；回执必须自带「这份数据截至何时、覆盖到第几条同步记录、
// 云端还有几条更新的记录没进这份备份」，读的人才能判断能不能拿它说话。
//
// 字段（snake_case，与分析报告 P0-2 验收命名一致）：
//   book_id        账本 id
//   backup_at      备份上传时间（ISO 8601 UTC）；老备份查不到时间为 null
//   backup_at_ms   同上，毫秒时间戳
//   seq            这份备份覆盖到的 OpLog 序号（上传设备当时的同步游标）；
//                  旧客户端上传的备份没带序号，为 null（未知，不猜）
//   cloud_head_seq 云端 OpLog 当前序号（books.head_seq）；无同步记录时为 null
//   pending_ops    cloud_head_seq - seq：已同步到云端、但还没进这份备份的记录数；
//                  seq 未知时为 null。>0 说明读到的是旧账，应请老板打开 App 同步一次再读
//   stale_seconds  距 backup_at 的秒数（读的这一刻算）；backup_at 未知时为 null
//   sha256         备份镜像的 SHA-256（与 book_images 记录一致时）

function toNonNegInt(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/** 纯函数：把各来源的原始值拼成新鲜度戳。nowMs 可注入，方便测试。 */
export function buildFreshness({ bookId, backupAtMs, seq, cloudHeadSeq, sha256, materializedOps = null, nowMs = Date.now() } = {}) {
  const atMs = toNonNegInt(backupAtMs) || null; // 0 = 没记录，按未知处理
  const s = toNonNegInt(seq);
  const head = toNonNegInt(cloudHeadSeq);
  return {
    book_id: bookId ?? null,
    backup_at: atMs ? new Date(atMs).toISOString() : null,
    backup_at_ms: atMs,
    seq: s,
    cloud_head_seq: head,
    pending_ops: s !== null && head !== null ? Math.max(0, head - s) : null,
    stale_seconds: atMs ? Math.max(0, Math.floor((nowMs - atMs) / 1000)) : null,
    sha256: sha256 || null,
    materialized_ops: toNonNegInt(materializedOps),
  };
}

/**
 * 查 D1 拼新鲜度戳。meta / uploaded 来自刚读到的 R2 对象（customMetadata.seq 是上传时
 * 设备申报的覆盖序号，createdAt 是上传时间）；book_images.updated_at 是服务端记录的
 * 上传时间，优先于对象自带时间。查不到任何记录时仍返回全 null 字段的戳（不静默省略）。
 */
export async function loadFreshness(env, userId, bookId, { meta = {}, uploaded = null, nowMs = Date.now() } = {}) {
  let row = null;
  try {
    row = await env.DB.prepare(
      `SELECT bi.updated_at AS backup_at, bi.sha256 AS sha256, b.head_seq AS head_seq
         FROM book_images bi
         LEFT JOIN books b ON b.user_id = bi.user_id AND b.book_id = bi.book_id
        WHERE bi.user_id = ? AND bi.book_id = ?`
    ).bind(userId, bookId).first();
    if (!row) {
      const b = await env.DB.prepare("SELECT head_seq FROM books WHERE user_id = ? AND book_id = ?").bind(userId, bookId).first();
      if (b) row = { backup_at: null, sha256: null, head_seq: b.head_seq };
    }
  } catch {
    row = null; // 新鲜度是附加信息：D1 抖动时降级为未知，绝不挡住读本身
  }
  const uploadedMs = uploaded instanceof Date ? uploaded.getTime() : toNonNegInt(uploaded);
  return buildFreshness({
    bookId,
    backupAtMs: row?.backup_at ?? meta.createdAt ?? uploadedMs,
    seq: meta.seq,
    cloudHeadSeq: row?.head_seq,
    sha256: row?.sha256 || meta.sha256,
    materializedOps: meta.materializedOps,
    nowMs,
  });
}

/** 给人看的一行说明（CPA 门户用）：数据截至何时、有没有更新的记录没进来。 */
export function freshnessNote(f) {
  if (!f?.backup_at) return "Data as of: unknown (this backup was uploaded before freshness tracking — ask the owner to sync once in OpenBizBooks).";
  const at = f.backup_at.replace("T", " ").slice(0, 19) + " UTC";
  let note = `Data as of ${at} (latest synced backup${f.seq !== null ? `, covers sync record #${f.seq}` : ""})`;
  if (f.pending_ops > 0) note += ` — ${f.pending_ops} newer synced change${f.pending_ops === 1 ? "" : "s"} not yet in this backup; ask the owner to open OpenBizBooks and sync, then reload`;
  return note + ".";
}
