// 用途：发票真发送（老板确认后经云端邮件通道发出）+ 发票分享链接 + 送达状态回写。
//
// 安全与诚实口径：
// - 只有老板会话能发（外部 AI 连接令牌在 index.js 已被挡在 /mcp 之外）；对外发送永不自动，
//   每次发送都由老板在 App 里确认收件人/主题/正文后点「发送」才调用本模块。
// - 发信身份：默认 From 是平台已验证域名（env.FROM_EMAIL_ADDRESS），显示名 = 老板生意名，
//   Reply-To = 老板自己的邮箱（客户回复直达老板）。老板配置了已验证自有域名时才用自有 From；
//   未验证域名一律拒绝保存，不冒充老板域名发信。
// - 状态语义真实：sent = 邮件服务商已接受；delivered/bounced/opened/clicked 只来自服务商
//   webhook 事件（签名校验通过才认）；分享链接 viewed 只来自链接真实打开。没有证据就不升级状态。
// - 不做收款连接：发票/邮件/分享页不生成、不存储、不展示任何收款链接（用户 2026-12-27 决定，
//   防服务器被黑后发出错误收款链接的连带责任）。
// - 幂等：同 idempotency_key 同参数返回原记录不重发；同 key 不同参数明确冲突报错。

import { json, randomHex, sha256Hex, timingSafeEqualStr } from "./http.js";

const TABLES = [
  `CREATE TABLE IF NOT EXISTS invoice_sender_settings (
    user_id TEXT NOT NULL, book_id TEXT NOT NULL,
    sender_name TEXT NOT NULL DEFAULT '', reply_to TEXT NOT NULL DEFAULT '',
    custom_from TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, book_id))`,
  `CREATE TABLE IF NOT EXISTS invoice_share_links (
    id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE,
    user_id TEXT NOT NULL, book_id TEXT NOT NULL, doc_id TEXT NOT NULL,
    doc_number TEXT NOT NULL DEFAULT '', snapshot_html TEXT NOT NULL,
    meta_json TEXT NOT NULL DEFAULT '{}',
    view_count INTEGER NOT NULL DEFAULT 0, first_viewed_at INTEGER, last_viewed_at INTEGER,
    expires_at INTEGER NOT NULL, revoked_at INTEGER, created_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_invoice_share_user_book ON invoice_share_links(user_id, book_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS invoice_deliveries (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, book_id TEXT NOT NULL,
    doc_id TEXT NOT NULL, doc_number TEXT NOT NULL DEFAULT '',
    to_email TEXT NOT NULL, subject TEXT NOT NULL DEFAULT '',
    from_email TEXT NOT NULL DEFAULT '', from_name TEXT NOT NULL DEFAULT '', reply_to TEXT NOT NULL DEFAULT '',
    provider TEXT NOT NULL DEFAULT '', provider_id TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT 'queued'
      CHECK (state IN ('queued','sent','delivered','bounced','opened','clicked','failed')),
    share_link_id TEXT NOT NULL DEFAULT '', idempotency_key TEXT NOT NULL DEFAULT '',
    payload_hash TEXT NOT NULL DEFAULT '', error TEXT NOT NULL DEFAULT '',
    events_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_invoice_deliveries_idem ON invoice_deliveries(user_id, idempotency_key) WHERE idempotency_key != ''`,
  `CREATE INDEX IF NOT EXISTS idx_invoice_deliveries_user_book ON invoice_deliveries(user_id, book_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_invoice_deliveries_provider ON invoice_deliveries(provider_id) WHERE provider_id != ''`,
];

let ensured = false;
export async function ensureInvoiceDeliveryTables(env) {
  if (ensured) return;
  for (const sql of TABLES) await env.DB.prepare(sql).run();
  ensured = true;
}

const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
export function validEmail(e) { return typeof e === "string" && e.length <= 200 && EMAIL_RE.test(e.trim()); }

function platformFromAddress(env) {
  return String(env.INVOICE_FROM_ADDRESS || env.FROM_EMAIL_ADDRESS || "noreply@auth.openbizbooks.com").trim();
}

/** 老板可用的自有发信域名：env.VERIFIED_SEND_DOMAINS（逗号分隔，平台已在邮件服务商验证的域名）+ 平台域名本身。 */
export function verifiedSendDomains(env) {
  const list = String(env.VERIFIED_SEND_DOMAINS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const platform = platformFromAddress(env).split("@")[1]?.toLowerCase();
  if (platform && !list.includes(platform)) list.push(platform);
  return list;
}

export function senderIdentity(env, settings, { businessName = "", ownerEmail = "" } = {}) {
  const custom = String(settings?.custom_from || "").trim().toLowerCase();
  const customDomain = custom.split("@")[1] || "";
  const useCustom = validEmail(custom) && verifiedSendDomains(env).includes(customDomain);
  return {
    fromEmail: useCustom ? custom : platformFromAddress(env),
    fromName: String(settings?.sender_name || businessName || "OpenBizBooks").slice(0, 80),
    replyTo: validEmail(settings?.reply_to || "") ? settings.reply_to.trim() : (validEmail(ownerEmail) ? ownerEmail : ""),
    customDomain: useCustom,
  };
}

async function loadSettings(env, userId, bookId) {
  await ensureInvoiceDeliveryTables(env);
  return env.DB.prepare("SELECT * FROM invoice_sender_settings WHERE user_id = ? AND book_id = ?").bind(userId, bookId).first();
}

function settingsView(env, row, ownerEmail) {
  const idn = senderIdentity(env, row, { ownerEmail });
  return {
    senderName: row?.sender_name || "", replyTo: row?.reply_to || "", customFrom: row?.custom_from || "",
    effectiveFrom: idn.fromEmail, effectiveReplyTo: idn.replyTo, customDomainActive: idn.customDomain,
    verifiedDomains: verifiedSendDomains(env),
    note: idn.customDomain
      ? "Invoices send from your verified domain; replies go to your reply-to address."
      : "Invoices send via OpenBizBooks (your business name as sender); customer replies go to your own email.",
  };
}

/** 经邮件服务商真发送。优先 Resend（附件/Reply-To/provider id/webhook 事件齐全），其次 CF Email binding。 */
export async function sendViaProvider(env, { fromEmail, fromName, replyTo, to, subject, text, html, attachment }) {
  if (env.RESEND_API_KEY) {
    const body = {
      from: `${fromName} <${fromEmail}>`, to: [to], subject, text, html,
      ...(replyTo ? { reply_to: replyTo } : {}),
      ...(attachment ? { attachments: [{ filename: attachment.filename, content: attachment.contentBase64 }] } : {}),
    };
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Email provider rejected the send (${res.status}): ${data?.message || data?.error || "unknown"}`);
    return { provider: "resend", providerId: String(data.id || "") };
  }
  if (env.EMAIL && typeof env.EMAIL.send === "function") {
    const msg = {
      to, from: { email: fromEmail, name: fromName }, subject, text, html,
      ...(replyTo ? { replyTo } : {}),
      ...(attachment ? { attachments: [{ content: attachment.contentBase64, filename: attachment.filename, type: "text/html", disposition: "attachment" }] } : {}),
    };
    const r = await env.EMAIL.send(msg);
    return { provider: "cloudflare-email", providerId: String(r?.messageId || "") };
  }
  const e = new Error("No email sending channel is configured on the server yet.");
  e.code = "EMAIL_NOT_CONFIGURED";
  throw e;
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

async function createShareLink(env, userId, { bookId, docId, docNumber, snapshotHtml, meta, ttlDays }) {
  const token = randomHex(24);
  const id = `ish_${randomHex(8)}`;
  const now = Date.now();
  const expires = now + Math.min(365, Math.max(1, Number(ttlDays) || 90)) * 86_400_000;
  await env.DB.prepare(
    `INSERT INTO invoice_share_links (id, token_hash, user_id, book_id, doc_id, doc_number, snapshot_html, meta_json, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, await sha256Hex(token), userId, bookId, docId, docNumber || "", snapshotHtml, JSON.stringify(meta || {}), expires, now).run();
  return { id, token, expiresAt: expires };
}

function shareUrl(request, token) {
  const u = new URL(request.url);
  const origin = ["localhost", "127.0.0.1"].includes(u.hostname) ? u.origin : `https://${u.host}`;
  return `${origin}/i/${token}`;
}

const STATE_RANK = { queued: 0, failed: 1, sent: 2, delivered: 3, opened: 4, clicked: 5, bounced: 6 };

async function appendEvent(env, delivery, state, detail) {
  const now = Date.now();
  let events = [];
  try { events = JSON.parse(delivery.events_json || "[]"); } catch { events = []; }
  events.push({ state, at: now, ...(detail ? { detail: String(detail).slice(0, 200) } : {}) });
  const next = (STATE_RANK[state] ?? 0) >= (STATE_RANK[delivery.state] ?? 0) || delivery.state === "failed" ? state : delivery.state;
  await env.DB.prepare("UPDATE invoice_deliveries SET state = ?, events_json = ?, updated_at = ? WHERE id = ?")
    .bind(next, JSON.stringify(events.slice(-50)), now, delivery.id).run();
  return next;
}

function deliveryView(r) {
  let events = [];
  try { events = JSON.parse(r.events_json || "[]"); } catch { events = []; }
  return {
    id: r.id, bookId: r.book_id, docId: r.doc_id, docNumber: r.doc_number, to: r.to_email,
    subject: r.subject, fromEmail: r.from_email, fromName: r.from_name, replyTo: r.reply_to,
    provider: r.provider, state: r.state, error: r.error, events,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

/** 老板专属路由：发信身份设置 / 发票发送 / 分享链接 / 发送记录。session 已由 index.js 保证是老板会话。 */
export async function handleInvoiceDeliveryRoutes(request, env, path, session) {
  if (!path.startsWith("/v1/invoices/")) return null;
  const userId = session.user_id;
  await ensureInvoiceDeliveryTables(env);

  if (path === "/v1/invoices/sender" && request.method === "GET") {
    const bookId = new URL(request.url).searchParams.get("bookId") || "";
    const row = bookId ? await loadSettings(env, userId, bookId) : null;
    return json({ ok: true, ...settingsView(env, row, session.email || "") });
  }
  if (path === "/v1/invoices/sender" && request.method === "PUT") {
    const body = await request.json().catch(() => ({}));
    const bookId = String(body.bookId || "");
    if (!bookId) return json({ error: "bookId required", code: "BOOK_REQUIRED" }, 400);
    const senderName = String(body.senderName || "").slice(0, 80);
    const replyTo = String(body.replyTo || "").trim();
    const customFrom = String(body.customFrom || "").trim().toLowerCase();
    if (replyTo && !validEmail(replyTo)) return json({ error: "replyTo must be a valid email address", code: "REPLY_TO_INVALID" }, 400);
    if (customFrom) {
      if (!validEmail(customFrom)) return json({ error: "customFrom must be a valid email address", code: "CUSTOM_FROM_INVALID" }, 400);
      const domain = customFrom.split("@")[1];
      if (!verifiedSendDomains(env).includes(domain)) {
        return json({
          error: `Domain ${domain} is not verified for sending yet, so invoices cannot be sent from it. Add the domain's DNS records with the email provider first, or leave this empty to send via OpenBizBooks with replies to your own email.`,
          code: "DOMAIN_NOT_VERIFIED", verifiedDomains: verifiedSendDomains(env),
        }, 400);
      }
    }
    await env.DB.prepare(
      `INSERT INTO invoice_sender_settings (user_id, book_id, sender_name, reply_to, custom_from, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, book_id) DO UPDATE SET sender_name = excluded.sender_name, reply_to = excluded.reply_to,
         custom_from = excluded.custom_from, updated_at = excluded.updated_at`
    ).bind(userId, bookId, senderName, replyTo, customFrom, Date.now()).run();
    return json({ ok: true, ...settingsView(env, await loadSettings(env, userId, bookId), session.email || "") });
  }

  if (path === "/v1/invoices/share" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    const { bookId, docId, docNumber, snapshotHtml } = body;
    if (!bookId || !docId || typeof snapshotHtml !== "string" || !snapshotHtml || snapshotHtml.length > 2_000_000) {
      return json({ error: "bookId, docId and snapshotHtml (<=2MB) are required", code: "SHARE_INVALID" }, 400);
    }
    const link = await createShareLink(env, userId, {
      bookId: String(bookId), docId: String(docId), docNumber: String(docNumber || ""),
      snapshotHtml, meta: { amountDue: body.amountDue || "", dueDate: body.dueDate || "", businessName: body.businessName || "" },
      ttlDays: body.ttlDays,
    });
    return json({ ok: true, shareId: link.id, shareUrl: shareUrl(request, link.token), expiresAt: link.expiresAt });
  }

  const shareDel = path.match(/^\/v1\/invoices\/share\/([^/]+)$/);
  if (shareDel && request.method === "DELETE") {
    const r = await env.DB.prepare("UPDATE invoice_share_links SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL")
      .bind(Date.now(), decodeURIComponent(shareDel[1]), userId).run();
    return json({ ok: true, revoked: (r.meta?.changes || 0) > 0 });
  }

  if (path === "/v1/invoices/deliveries" && request.method === "GET") {
    const bookId = new URL(request.url).searchParams.get("bookId") || "";
    const rows = bookId
      ? (await env.DB.prepare("SELECT * FROM invoice_deliveries WHERE user_id = ? AND book_id = ? ORDER BY created_at DESC LIMIT 50").bind(userId, bookId).all()).results
      : (await env.DB.prepare("SELECT * FROM invoice_deliveries WHERE user_id = ? ORDER BY created_at DESC LIMIT 50").bind(userId).all()).results;
    const links = bookId
      ? (await env.DB.prepare("SELECT id, doc_id, doc_number, view_count, first_viewed_at, last_viewed_at, expires_at, revoked_at, created_at FROM invoice_share_links WHERE user_id = ? AND book_id = ? ORDER BY created_at DESC LIMIT 50").bind(userId, bookId).all()).results
      : [];
    return json({ ok: true, deliveries: rows.map(deliveryView), shareLinks: links.map((l) => ({
      id: l.id, docId: l.doc_id, docNumber: l.doc_number, viewCount: l.view_count,
      firstViewedAt: l.first_viewed_at, lastViewedAt: l.last_viewed_at, expiresAt: l.expires_at,
      revoked: !!l.revoked_at, createdAt: l.created_at,
    })) });
  }

  if (path === "/v1/invoices/send" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    // 老板确认是硬门槛：没有 confirm:true 一律不发（外部 AI 更调不到这里）。
    if (body.confirm !== true) {
      return json({ error: "Sending needs the owner's explicit confirmation (confirm: true) after reviewing recipient, subject and body.", code: "CONFIRM_REQUIRED" }, 400);
    }
    const bookId = String(body.bookId || ""), docId = String(body.docId || "");
    const to = String(body.to || "").trim();
    const subject = String(body.subject || "").slice(0, 200);
    const text = String(body.text || "").slice(0, 10_000);
    const snapshotHtml = typeof body.snapshotHtml === "string" ? body.snapshotHtml : "";
    if (!bookId || !docId || !validEmail(to) || !subject || !text || !snapshotHtml || snapshotHtml.length > 2_000_000) {
      return json({ error: "bookId, docId, a valid recipient, subject, text and snapshotHtml (<=2MB) are required", code: "SEND_INVALID" }, 400);
    }
    const idem = String(body.idempotencyKey || "").slice(0, 120);
    const payloadHash = await sha256Hex(JSON.stringify({ bookId, docId, to, subject, text }));
    if (idem) {
      const existing = await env.DB.prepare("SELECT * FROM invoice_deliveries WHERE user_id = ? AND idempotency_key = ?").bind(userId, idem).first();
      if (existing) {
        if (existing.payload_hash !== payloadHash) {
          return json({ error: "This idempotency key was already used with different parameters; nothing was sent again.", code: "IDEMPOTENCY_KEY_REUSED" }, 409);
        }
        return json({ ok: true, duplicate: true, delivery: deliveryView(existing) });
      }
    }
    const settings = await loadSettings(env, userId, bookId);
    const idn = senderIdentity(env, settings, { businessName: String(body.businessName || ""), ownerEmail: session.email || "" });
    // 分享链接随邮件一起给客户看发票（无收款链接）；建链失败不挡发送，附件仍在。
    let link = null;
    try {
      link = await createShareLink(env, userId, {
        bookId, docId, docNumber: String(body.docNumber || ""), snapshotHtml,
        meta: { amountDue: body.amountDue || "", dueDate: body.dueDate || "", businessName: body.businessName || "" }, ttlDays: body.ttlDays,
      });
    } catch { link = null; }
    const url = link ? shareUrl(request, link.token) : "";
    const fullText = url ? `${text}\n\nView invoice online: ${url}` : text;
    const html = `<div style="font-family:-apple-system,BlinkMacSystemFont,sans-serif;max-width:560px;margin:0 auto;padding:24px;white-space:pre-wrap;">${esc(text)}${url ? `\n\n<a href="${esc(url)}" style="display:inline-block;background:#0E7660;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;">View invoice</a>` : ""}</div>`;
    const id = `idl_${randomHex(8)}`;
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO invoice_deliveries (id, user_id, book_id, doc_id, doc_number, to_email, subject, from_email, from_name, reply_to,
        state, share_link_id, idempotency_key, payload_hash, events_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, '[]', ?, ?)`
    ).bind(id, userId, bookId, docId, String(body.docNumber || ""), to, subject, idn.fromEmail, idn.fromName, idn.replyTo,
      link?.id || "", idem, payloadHash, now, now).run();
    try {
      const sent = await sendViaProvider(env, {
        ...idn, to, subject, text: fullText, html,
        attachment: { filename: `${String(body.docNumber || "invoice").replace(/[^\w.-]+/g, "_")}.html`, contentBase64: btoa(unescape(encodeURIComponent(snapshotHtml))) },
      });
      await env.DB.prepare("UPDATE invoice_deliveries SET provider = ?, provider_id = ? WHERE id = ?").bind(sent.provider, sent.providerId, id).run();
      const row = await env.DB.prepare("SELECT * FROM invoice_deliveries WHERE id = ?").bind(id).first();
      await appendEvent(env, row, "sent", sent.provider);
      const final = await env.DB.prepare("SELECT * FROM invoice_deliveries WHERE id = ?").bind(id).first();
      return json({ ok: true, delivery: deliveryView(final), shareUrl: url || undefined });
    } catch (e) {
      const row = await env.DB.prepare("SELECT * FROM invoice_deliveries WHERE id = ?").bind(id).first();
      await env.DB.prepare("UPDATE invoice_deliveries SET error = ? WHERE id = ?").bind(String(e?.message || e).slice(0, 300), id).run();
      await appendEvent(env, row, "failed", e?.code || "");
      return json({ error: String(e?.message || e), code: e?.code || "SEND_FAILED", deliveryId: id }, e?.code === "EMAIL_NOT_CONFIGURED" ? 503 : 502);
    }
  }

  return null;
}

/** 公开分享页 GET /i/:token：只展示发票快照，记录真实打开；过期/撤销如实提示。无收款链接。 */
export async function handleInvoiceSharePage(request, env, path) {
  const m = path.match(/^\/i\/([0-9a-f]{32,})$/);
  if (!m || request.method !== "GET") return null;
  await ensureInvoiceDeliveryTables(env);
  const row = await env.DB.prepare("SELECT * FROM invoice_share_links WHERE token_hash = ?").bind(await sha256Hex(m[1])).first();
  const page = (inner, status = 200) => new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="robots" content="noindex,nofollow"><title>Invoice</title></head>` +
    `<body style="font-family:-apple-system,BlinkMacSystemFont,sans-serif;margin:0;padding:16px;background:#f6f7f8;">${inner}` +
    `<p style="text-align:center;color:#888;font-size:12px;margin-top:24px;">Shared via OpenBizBooks</p></body></html>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" } });
  if (!row || row.revoked_at) return page(`<p style="text-align:center;margin-top:64px;">This invoice link is no longer available. Please contact the sender for a new copy.</p>`, 404);
  if (row.expires_at < Date.now()) return page(`<p style="text-align:center;margin-top:64px;">This invoice link has expired. Please contact the sender for a new copy.</p>`, 410);
  const ua = request.headers.get("User-Agent") || "";
  if (!/bot|crawler|spider|preview|scanner/i.test(ua)) {
    const now = Date.now();
    await env.DB.prepare(
      "UPDATE invoice_share_links SET view_count = view_count + 1, first_viewed_at = COALESCE(first_viewed_at, ?), last_viewed_at = ? WHERE id = ?"
    ).bind(now, now, row.id).run().catch(() => {});
  }
  return page(row.snapshot_html);
}

/** Resend 事件 webhook：Svix 签名校验（RESEND_WEBHOOK_SECRET 未配置则诚实 503，不认事件）。 */
export async function handleResendWebhook(request, env, path) {
  if (path !== "/v1/webhooks/resend" || request.method !== "POST") return null;
  const secret = String(env.RESEND_WEBHOOK_SECRET || "");
  if (!secret) return json({ error: "Email event webhook is not configured.", code: "WEBHOOK_NOT_CONFIGURED" }, 503);
  const raw = await request.text();
  const id = request.headers.get("svix-id") || "", ts = request.headers.get("svix-timestamp") || "", sig = request.headers.get("svix-signature") || "";
  if (!id || !ts || !sig || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return json({ error: "Invalid webhook signature headers" }, 401);
  const keyBytes = Uint8Array.from(atob(secret.replace(/^whsec_/, "")), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${ts}.${raw}`));
  const expected = btoa(String.fromCharCode(...new Uint8Array(mac)));
  const ok = sig.split(" ").some((part) => {
    const v = part.split(",")[1] || "";
    return v && timingSafeEqualStr(v, expected);
  });
  if (!ok) return json({ error: "Invalid webhook signature" }, 401);
  let evt;
  try { evt = JSON.parse(raw); } catch { return json({ error: "Invalid JSON" }, 400); }
  const map = { "email.sent": "sent", "email.delivered": "delivered", "email.bounced": "bounced", "email.opened": "opened", "email.clicked": "clicked" };
  const state = map[evt?.type];
  const providerId = String(evt?.data?.email_id || "");
  if (!state || !providerId) return json({ ok: true, ignored: true });
  await ensureInvoiceDeliveryTables(env);
  const row = await env.DB.prepare("SELECT * FROM invoice_deliveries WHERE provider_id = ?").bind(providerId).first();
  if (!row) return json({ ok: true, ignored: true });
  const next = await appendEvent(env, row, state, evt.type);
  return json({ ok: true, deliveryId: row.id, state: next });
}
