// 用途：会计协作补强（P1-6）：CPA 包 ZIP 打包、访问审计、老板批注回复。
import { json } from "./http.js";

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
export function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Store-only ZIP (no compression dependency in Worker); files: [{filename, content}] */
export function buildZip(files) {
  const enc = new TextEncoder();
  const chunks = []; const central = []; let offset = 0;
  for (const f of files || []) {
    const name = enc.encode(String(f.filename || "file.txt").replace(/[\\"]/g, "_"));
    const data = typeof f.content === "string" ? enc.encode(f.content) : new Uint8Array(f.content || []);
    const crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // UTF-8 names
    local.setUint32(14, crc, true); local.setUint32(18, data.length, true); local.setUint32(22, data.length, true);
    local.setUint16(26, name.length, true);
    chunks.push(new Uint8Array(local.buffer), name, data);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true); cen.setUint16(4, 20, true); cen.setUint16(6, 20, true);
    cen.setUint16(8, 0x0800, true);
    cen.setUint32(16, crc, true); cen.setUint32(20, data.length, true); cen.setUint32(24, data.length, true);
    cen.setUint16(28, name.length, true); cen.setUint32(42, offset, true);
    central.push(new Uint8Array(cen.buffer), name);
    offset += 30 + name.length + data.length;
  }
  const centralSize = central.reduce((n, c) => n + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, (files || []).length, true); end.setUint16(10, (files || []).length, true);
  end.setUint32(12, centralSize, true); end.setUint32(16, offset, true);
  const all = [...chunks, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0));
  let pos = 0;
  for (const c of all) { out.set(c, pos); pos += c.length; }
  return out;
}

export async function ensureCpaCollabTables(env) {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS cpa_access_audit (
       id TEXT PRIMARY KEY, user_id TEXT NOT NULL, book_id TEXT NOT NULL, share_link_id TEXT,
       action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL)`,
  ).run();
  for (const col of ["owner_reply TEXT", "owner_replied_at INTEGER"]) {
    try { await env.DB.prepare(`ALTER TABLE cpa_review_notes ADD COLUMN ${col}`).run(); } catch { /* 已有列 */ }
  }
}

export async function auditCpaAccess(env, link, action, detail = "") {
  try {
    await ensureCpaCollabTables(env);
    await env.DB.prepare(
      "INSERT INTO cpa_access_audit (id, user_id, book_id, share_link_id, action, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).bind(`ca_${crypto.randomUUID()}`, link.user_id, link.book_id, link.id || null, action, String(detail).slice(0, 200), Date.now()).run();
  } catch { /* 审计失败不挡会计看账 */ }
}

export async function handleCpaCollabOwnerRoutes(request, env, path, session) {
  const replyMatch = path.match(/^\/v1\/cpa\/notes\/([^/]+)\/reply$/);
  if (replyMatch && request.method === "POST") {
    await ensureCpaCollabTables(env);
    const id = decodeURIComponent(replyMatch[1]);
    const body = await request.json().catch(() => ({}));
    const reply = String(body.reply || "").trim().slice(0, 4000);
    if (!reply) return json({ error: "reply is required", code: "INVALID_INPUT" }, 400);
    const existing = await env.DB.prepare(
      "SELECT id, book_id FROM cpa_review_notes WHERE id = ? AND user_id = ?",
    ).bind(id, session.user_id).first();
    if (!existing) return json({ error: "Review note not found", code: "NOTE_NOT_FOUND" }, 404);
    const now = Date.now();
    await env.DB.prepare(
      "UPDATE cpa_review_notes SET owner_reply = ?, owner_replied_at = ? WHERE id = ? AND user_id = ?",
    ).bind(reply, now, id, session.user_id).run();
    return json({ ok: true, id, bookId: existing.book_id, ownerReply: reply, ownerRepliedAt: now });
  }
  if (path === "/v1/cpa/audit" && request.method === "GET") {
    await ensureCpaCollabTables(env);
    const url = new URL(request.url);
    const bookId = String(url.searchParams.get("bookId") || "").trim();
    let sql = "SELECT id, book_id, share_link_id, action, detail, created_at FROM cpa_access_audit WHERE user_id = ?";
    const binds = [session.user_id];
    if (bookId) { sql += " AND book_id = ?"; binds.push(bookId); }
    sql += " ORDER BY created_at DESC LIMIT 200";
    const { results } = await env.DB.prepare(sql).bind(...binds).all();
    return json({
      ok: true,
      audit: (results || []).map((r) => ({
        id: r.id, bookId: r.book_id, shareLinkId: r.share_link_id, action: r.action,
        detail: r.detail, createdAt: Number(r.created_at),
      })),
    });
  }
  return null;
}

export async function handleCpaZipRoute(request, env, path, url, { validateShareToken, loadCpaBundle, jsonResponse, corsHeaders }) {
  const zipMatch = path.match(/^\/cpa\/([^/]+)\/bundle\.zip$/);
  if (!zipMatch) return null;
  if (request.method !== "GET") return jsonResponse({ error: "Read-only CPA portal: method not allowed" }, 405);
  const auth = await validateShareToken(env, decodeURIComponent(zipMatch[1]));
  if (auth.error) return jsonResponse({ error: auth.error.message, code: auth.error.code }, auth.error.status);
  let loaded;
  try { loaded = await loadCpaBundle(env, auth.link, url.searchParams.get("asOf")); }
  catch (e) { return jsonResponse({ error: e.message || "Failed to export CPA bundle", code: e.code || "EXPORT_ERROR" }, 500); }
  if (loaded.missingBackup) return jsonResponse({ error: "No synced ledger backup found for this book yet.", code: "NO_CLOUD_BACKUP" }, 404);
  await auditCpaAccess(env, auth.link, "download_zip", `${(loaded.bundle.files || []).length} files`);
  return new Response(buildZip(loaded.bundle.files || []), {
    status: 200,
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="openbizbooks-cpa-${auth.link.year}.zip"`,
      "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow", "X-Content-Type-Options": "nosniff",
      ...corsHeaders,
    },
  });
}
