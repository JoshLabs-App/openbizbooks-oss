// 用途：P0-4 实时回执与推送——批准/拒绝立即回写（不等备份上传）、连接 Webhook 回调
// （HMAC 签名 + 退避重试）、老板提醒（邮件深链 + Web Push）、MCP SSE 状态通知流。
// 红线不变：这里只传「状态」，永不写账本；批准仍只能由老板在设备上点确认卡。
// 邮件/推送正文不带金额与商家（锁屏与邮箱都不泄漏账目），点开深链才看卡。

import { json, randomHex } from "./http.js";
import { recordResolutionTrust, recordTrustEvent } from "./trust_policy.js";

const TABLES = [
  `CREATE TABLE IF NOT EXISTS mcp_inbox_receipts (
     inbox_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, book_id TEXT NOT NULL,
     outcome TEXT NOT NULL CHECK (outcome IN ('staged','retrying','failed')),
     proposal_id TEXT, error_code TEXT, error_message TEXT,
     attempts INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_mcp_inbox_receipts_book ON mcp_inbox_receipts(user_id, book_id, updated_at)`,
  // 设备批准/拒绝后立即回报的结果（外部 AI 不再等下一次备份上传才知道）
  `CREATE TABLE IF NOT EXISTS mcp_proposal_resolutions (
     inbox_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, book_id TEXT NOT NULL,
     proposal_id TEXT, decision TEXT NOT NULL CHECK (decision IN ('approved','rejected')),
     resolved_entity_type TEXT, resolved_entity_id TEXT, summary TEXT NOT NULL DEFAULT '',
     resolved_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_mcp_resolutions_user ON mcp_proposal_resolutions(user_id, resolved_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_mcp_resolutions_proposal ON mcp_proposal_resolutions(user_id, proposal_id)`,
  // 排队时记下是哪个连接提的（Webhook 只发给提议的那个连接登记的回调）
  `CREATE TABLE IF NOT EXISTS mcp_inbox_connections (
     inbox_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, connection_id TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  // 连接登记的回调。secret 是 HMAC 签名密钥，服务端必须留明文才能签名；只在登记时回显一次。
  `CREATE TABLE IF NOT EXISTS mcp_webhooks (
     connection_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, book_id TEXT NOT NULL,
     url TEXT NOT NULL, secret TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_mcp_webhooks_user_book ON mcp_webhooks(user_id, book_id)`,
  `CREATE TABLE IF NOT EXISTS mcp_webhook_deliveries (
     id TEXT PRIMARY KEY, connection_id TEXT NOT NULL, user_id TEXT NOT NULL,
     event_type TEXT NOT NULL, inbox_id TEXT NOT NULL DEFAULT '', payload_json TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','failed')),
     attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL,
     last_error TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_mcp_webhook_deliveries_due ON mcp_webhook_deliveries(status, next_attempt_at)`,
  // 老板邮件提醒合并窗口（防外部 AI 连提多张时邮箱被刷屏；第一封立即发）
  `CREATE TABLE IF NOT EXISTS owner_notify_state (
     user_id TEXT PRIMARY KEY, last_email_at INTEGER NOT NULL DEFAULT 0, last_inbox_id TEXT NOT NULL DEFAULT '')`,
  // Web Push 订阅（浏览器/PWA；原生壳没有 PushManager，见客户端说明）
  `CREATE TABLE IF NOT EXISTS push_subscriptions (
     id TEXT PRIMARY KEY, user_id TEXT NOT NULL, endpoint TEXT NOT NULL UNIQUE,
     p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER)`,
  `CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions(user_id)`,
];

const readyByDb = new WeakMap();
export function ensureProposalEventTables(env) {
  let p = readyByDb.get(env.DB);
  if (!p) {
    p = (async () => { for (const sql of TABLES) await env.DB.prepare(sql).run(); })()
      .catch((e) => { readyByDb.delete(env.DB); throw e; });
    readyByDb.set(env.DB, p);
  }
  return p;
}

const enc = new TextEncoder();
export function b64url(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function b64urlDecode(s) {
  const b64 = String(s || "").replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function hmacSha256Hex(secret, text) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(text));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Webhook 地址校验：只收 https 公网地址（防 SSRF 打内网/云元数据），禁 userinfo/fragment。 */
export function validWebhookUrl(raw) {
  let u;
  try { u = new URL(String(raw || "")); } catch { return false; }
  if (u.protocol !== "https:" || u.username || u.password || u.hash) return false;
  const host = u.hostname.toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [a, b] = host.split(".").map(Number);
    if (a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)) return false;
  }
  if (host.includes(":")) return false; // IPv6 字面量一律不收（域名走 DNS 的残余风险靠超时+只发状态数据兜底）
  return true;
}

const RETRY_DELAYS_MS = [60_000, 300_000, 1_800_000, 7_200_000, 21_600_000];
const MAX_DELIVERY_ATTEMPTS = RETRY_DELAYS_MS.length + 1;

async function attemptDelivery(env, delivery, webhook, now = Date.now()) {
  const fetchFn = env.WEBHOOK_FETCH || fetch;
  const body = delivery.payload_json;
  let error = "";
  try {
    const signature = await hmacSha256Hex(webhook.secret, body);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10_000);
    try {
      const res = await fetchFn(webhook.url, {
        method: "POST",
        signal: ctrl.signal,
        headers: {
          "Content-Type": "application/json",
          "X-OBB-Event": delivery.event_type,
          "X-OBB-Delivery": delivery.id,
          "X-OBB-Signature": `sha256=${signature}`,
          "User-Agent": "OpenBizBooks-Webhook/1.0",
        },
        body,
      });
      if (res.ok) {
        await env.DB.prepare("UPDATE mcp_webhook_deliveries SET status = 'delivered', attempts = attempts + 1, last_error = '', updated_at = ? WHERE id = ?")
          .bind(now, delivery.id).run();
        return true;
      }
      error = `HTTP ${res.status}`;
    } finally { clearTimeout(timer); }
  } catch (e) {
    error = String(e?.message || e).slice(0, 200);
  }
  const attempts = (delivery.attempts || 0) + 1;
  const exhausted = attempts >= MAX_DELIVERY_ATTEMPTS;
  await env.DB.prepare(
    "UPDATE mcp_webhook_deliveries SET status = ?, attempts = ?, next_attempt_at = ?, last_error = ?, updated_at = ? WHERE id = ?"
  ).bind(exhausted ? "failed" : "pending", attempts, now + (RETRY_DELAYS_MS[attempts - 1] || RETRY_DELAYS_MS.at(-1)), error, now, delivery.id).run();
  return false;
}

/**
 * 状态变更 → Webhook。优先发给提议连接登记的回调；该连接没登记时，发给老板为这本账
 * 登记的全部回调（登记动作本身就是老板授权）。立即试一次，失败进退避重试队列。
 */
export async function dispatchProposalEvent(env, event, { waitUntil } = {}) {
  const run = (async () => {
    await ensureProposalEventTables(env);
    const origin = await env.DB.prepare("SELECT connection_id FROM mcp_inbox_connections WHERE inbox_id = ?")
      .bind(event.proposalId).first().catch(() => null);
    let hooks = [];
    if (origin?.connection_id) {
      const row = await env.DB.prepare("SELECT * FROM mcp_webhooks WHERE connection_id = ? AND user_id = ?")
        .bind(origin.connection_id, event.userId).first();
      if (row) hooks = [row];
    }
    if (!hooks.length) {
      const rows = await env.DB.prepare("SELECT * FROM mcp_webhooks WHERE user_id = ? AND book_id = ?")
        .bind(event.userId, event.bookId).all();
      hooks = rows.results || [];
    }
    const now = Date.now();
    const payload = JSON.stringify({
      type: event.type,
      proposalId: event.proposalId,
      kernelProposalId: event.kernelProposalId || null,
      bookId: event.bookId,
      toolName: event.toolName || null,
      state: event.state,
      decision: event.decision || null,
      resolvedEntityType: event.resolvedEntityType || null,
      resolvedEntityId: event.resolvedEntityId || null,
      fileId: event.fileId || null,
      fileState: event.fileState || null,
      at: now,
    });
    let delivered = 0;
    for (const hook of hooks) {
      const id = `whd_${randomHex(10)}`;
      await env.DB.prepare(
        `INSERT INTO mcp_webhook_deliveries (id, connection_id, user_id, event_type, inbox_id, payload_json, status, attempts, next_attempt_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`
      ).bind(id, hook.connection_id, event.userId, event.type, event.proposalId, payload, now, now, now).run();
      if (await attemptDelivery(env, { id, event_type: event.type, payload_json: payload, attempts: 0 }, hook, now)) delivered++;
    }
    return { hooks: hooks.length, delivered };
  })().catch(() => ({ hooks: 0, delivered: 0 }));
  if (waitUntil) { waitUntil(run); return { queued: true }; }
  return run;
}

/** 定时/机会性重试到期未送达的 Webhook（cron 每 5 分钟 + 每次 MCP 调用顺带）。 */
export async function processDueWebhookDeliveries(env, now = Date.now()) {
  await ensureProposalEventTables(env);
  const rows = await env.DB.prepare(
    "SELECT d.*, w.url, w.secret FROM mcp_webhook_deliveries d JOIN mcp_webhooks w ON w.connection_id = d.connection_id WHERE d.status = 'pending' AND d.next_attempt_at <= ? AND d.attempts > 0 ORDER BY d.next_attempt_at ASC LIMIT 50"
  ).bind(now).all();
  let delivered = 0;
  for (const d of rows.results || []) {
    if (await attemptDelivery(env, d, { url: d.url, secret: d.secret }, now)) delivered++;
  }
  return { tried: (rows.results || []).length, delivered };
}

/**
 * 设备批准/拒绝后立即回报。按内核 proposalId（出卡回执里存的）或 inbox id 匹配；
 * 匹配不到的（本机 Bibi 自己的卡）如实计 unmatched，不报错、不写账。
 */
export async function recordResolutions(env, userId, list, { waitUntil } = {}) {
  await ensureProposalEventTables(env);
  let recorded = 0;
  let unmatched = 0;
  for (const item of (Array.isArray(list) ? list : []).slice(0, 100)) {
    const kernelProposalId = String(item.proposalId || item.kernelProposalId || "").slice(0, 120);
    const decision = item.decision === "reject" || item.decision === "rejected" ? "rejected" : item.decision === "approve" || item.decision === "approved" ? "approved" : null;
    if (!kernelProposalId || !decision) { unmatched++; continue; }
    const bookId = item.bookId ? String(item.bookId) : null;
    let inbox = await env.DB.prepare(
      `SELECT i.id, i.book_id, i.tool_name, i.client_id, i.args_json FROM mcp_inbox i JOIN mcp_inbox_receipts r ON r.inbox_id = i.id
       WHERE i.user_id = ? AND r.proposal_id = ? ${bookId ? "AND i.book_id = ?" : ""} ORDER BY i.created_at DESC LIMIT 1`
    ).bind(...(bookId ? [userId, kernelProposalId, bookId] : [userId, kernelProposalId])).first().catch(() => null);
    if (!inbox) {
      inbox = await env.DB.prepare("SELECT id, book_id, tool_name, client_id, args_json FROM mcp_inbox WHERE user_id = ? AND id = ?")
        .bind(userId, kernelProposalId).first();
    }
    if (!inbox) {
      // 本机 Bibi 自己的卡（云端没排过队）：只记学习闭环统计，不写决议回执。
      if (item.sourceKey) {
        await recordTrustEvent(env, {
          id: `local:${kernelProposalId}`, userId, bookId: bookId || "", sourceKey: item.sourceKey,
          toolName: item.toolName || "", merchantNorm: item.merchantNorm || "", accountCode: item.accountCode || "",
          outcome: decision === "rejected" ? "rejected" : item.modified ? "modified_approved" : "approved",
          amountCents: Number(item.amountCents || 0), at: Number(item.resolvedAt) || Date.now(),
        }).catch(() => {});
      }
      unmatched++; continue;
    }
    const now = Number(item.resolvedAt) > 0 ? Number(item.resolvedAt) : Date.now();
    const ins = await env.DB.prepare(
      `INSERT OR IGNORE INTO mcp_proposal_resolutions
         (inbox_id, user_id, book_id, proposal_id, decision, resolved_entity_type, resolved_entity_id, summary, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(inbox.id, userId, inbox.book_id, kernelProposalId, decision,
      item.resolvedEntityType ? String(item.resolvedEntityType).slice(0, 60) : null,
      item.resolvedEntityId ? String(item.resolvedEntityId).slice(0, 120) : null,
      String(item.summary || "").slice(0, 300), now).run();
    if ((ins.meta?.changes ?? 0) > 0) {
      recorded++;
      // P0-5：决议即终态（派生 key 释放/保留期清理的计时起点）；过期标记保留作历史，状态以决议为准。
      await env.DB.prepare("UPDATE mcp_inbox SET terminal_at = COALESCE(terminal_at, ?) WHERE id = ?")
        .bind(now, inbox.id).run().catch(() => {});
      // P1 学习闭环：统计 + 邮件批准计数真回写（失败不挡回执）
      await recordResolutionTrust(env, userId, inbox, item, decision);
      await dispatchProposalEvent(env, {
        type: decision === "approved" ? "proposal.approved" : "proposal.rejected",
        userId, bookId: inbox.book_id, proposalId: inbox.id, kernelProposalId,
        toolName: inbox.tool_name, state: decision, decision,
        resolvedEntityType: item.resolvedEntityType || null, resolvedEntityId: item.resolvedEntityId || null,
      }, { waitUntil });
    }
  }
  return { ok: true, recorded, unmatched };
}

// ------------------------------------------------------------------ 老板提醒（邮件 + Web Push）

const TOOL_LABEL = {
  propose_expense: ["记一笔支出", "record an expense"],
  propose_income_or_payment: ["记一笔收入/收款", "record income/a payment"],
  propose_invoice: ["起草发票", "draft an invoice"],
  propose_pay_run: ["发一次工资", "run payroll"],
  propose_plan: ["一次办多件事", "do several things at once"],
};

export function confirmDeepLink(env, { inboxId, bookId }) {
  const base = String(env.APP_URL || "https://openbizbooks.com/app.html");
  return `${base}?confirm=${encodeURIComponent(inboxId)}&book=${encodeURIComponent(bookId)}`;
}

const EMAIL_COALESCE_MS = 5 * 60 * 1000;

/**
 * 有卡排队 → 立即提醒老板：邮件（5 分钟合并窗口，第一封立即发）+ Web Push（每张都发，
 * Topic 折叠）。正文不带金额/商家。任何失败只吞掉，绝不挡排队本身。
 */
export async function notifyOwnerQueued(env, { userId, bookId, inboxId, toolName, clientLabel = "" }, { waitUntil } = {}) {
  const run = (async () => {
    await ensureProposalEventTables(env);
    const now = Date.now();
    const [user, book, pending] = await Promise.all([
      env.DB.prepare("SELECT email FROM users WHERE id = ?").bind(userId).first().catch(() => null),
      env.DB.prepare("SELECT name FROM books WHERE user_id = ? AND book_id = ?").bind(userId, bookId).first().catch(() => null),
      env.DB.prepare("SELECT COUNT(*) AS n FROM mcp_inbox WHERE user_id = ? AND status = 'queued'").bind(userId).first().catch(() => null),
    ]);
    const link = confirmDeepLink(env, { inboxId, bookId });
    const [zh, en] = TOOL_LABEL[toolName] || ["处理一件事", "handle a request"];
    const bookName = book?.name || bookId;
    const pendingCount = pending?.n ?? 1;
    let emailed = false;
    if (user?.email && env.EMAIL && typeof env.EMAIL.send === "function") {
      const state = await env.DB.prepare("SELECT last_email_at FROM owner_notify_state WHERE user_id = ?").bind(userId).first();
      if (!state || now - state.last_email_at >= EMAIL_COALESCE_MS) {
        await env.DB.prepare(
          `INSERT INTO owner_notify_state (user_id, last_email_at, last_inbox_id) VALUES (?, ?, ?)
           ON CONFLICT(user_id) DO UPDATE SET last_email_at = excluded.last_email_at, last_inbox_id = excluded.last_inbox_id`
        ).bind(userId, now, inboxId).run();
        const subject = `OpenBizBooks：有 ${pendingCount} 张待确认卡 / ${pendingCount} card(s) waiting for your confirmation`;
        const text = `外部 AI 刚提了一张待确认卡（${zh}），账本「${bookName}」${clientLabel ? `，来自 ${clientLabel}` : ""}。\n现在共有 ${pendingCount} 张在等你确认，点开直达确认卡：\n${link}\n\n你点确认之前，账不会变。\n\nAn external AI just proposed a card (${en}) in book "${bookName}". ${pendingCount} card(s) are waiting. Open the confirmation card:\n${link}\n\nNothing changes in your books until you confirm.`;
        const html = `<div style="font-family:-apple-system,BlinkMacSystemFont,sans-serif;max-width:440px;margin:0 auto;padding:24px;">
          <h2 style="margin:0 0 12px;color:#0E7660;">有待确认卡</h2>
          <p style="color:#444;font-size:14px;line-height:1.6;">外部 AI 提了一张卡（${zh}），账本「${bookName}」。现在共有 ${pendingCount} 张在等你确认；你点确认之前，账不会变。</p>
          <p style="text-align:center;margin:20px 0;"><a href="${link}" style="display:inline-block;background:#0E7660;color:#fff;text-decoration:none;font-size:17px;font-weight:600;padding:14px 32px;border-radius:12px;">打开确认卡 / Open card</a></p>
          <p style="color:#888;font-size:12px;">Cards waiting in "${bookName}". Nothing changes until you confirm.</p></div>`;
        await env.EMAIL.send({
          to: user.email,
          from: { email: env.FROM_EMAIL_ADDRESS || "noreply@auth.openbizbooks.com", name: "OpenBizBooks" },
          subject, text, html,
        });
        emailed = true;
      }
    }
    let pushed = 0;
    if (env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY) {
      const subs = await env.DB.prepare("SELECT * FROM push_subscriptions WHERE user_id = ?").bind(userId).all();
      for (const sub of subs.results || []) {
        const ok = await sendWebPush(env, sub, {
          title: "OpenBizBooks 待确认",
          body: `有 ${pendingCount} 张卡在等你确认（${bookName}），点开查看。`,
          url: link,
        }).catch(() => false);
        if (ok) pushed++;
      }
    }
    return { emailed, pushed, pendingCount };
  })().catch(() => ({ emailed: false, pushed: 0 }));
  if (waitUntil) { waitUntil(run); return { queued: true }; }
  return run;
}

// ------------------------------------------------------------------ Web Push（VAPID + aes128gcm，RFC 8291/8292）

async function vapidJwt(env, endpoint) {
  const pub = b64urlDecode(env.VAPID_PUBLIC_KEY);
  const priv = b64urlDecode(env.VAPID_PRIVATE_KEY);
  if (pub.length !== 65 || pub[0] !== 4 || priv.length !== 32) throw new Error("VAPID keys malformed");
  const jwk = {
    kty: "EC", crv: "P-256",
    x: b64url(pub.slice(1, 33)), y: b64url(pub.slice(33, 65)), d: b64url(priv),
  };
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const header = b64url(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const payload = b64url(enc.encode(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: env.VAPID_SUBJECT || "https://openbizbooks.com",
  })));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(`${header}.${payload}`));
  return `${header}.${payload}.${b64url(new Uint8Array(sig))}`;
}

async function hkdf(ikm, salt, info, length) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8);
  return new Uint8Array(bits);
}

/** RFC 8291 aes128gcm 加密。opts 可注入 salt/临时密钥对供测试做确定性往返验证。 */
export async function encryptPushPayload(subscription, payloadText, opts = {}) {
  const uaPublic = b64urlDecode(subscription.p256dh);
  const authSecret = b64urlDecode(subscription.auth);
  const asKeys = opts.ephemeralKeyPair || await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", asKeys.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, asKeys.privateKey, 256));
  const info = new Uint8Array([...enc.encode("WebPush: info\0"), ...uaPublic, ...asPublic]);
  const ikm = await hkdf(shared, authSecret, info, 32);
  const salt = opts.salt || crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(ikm, salt, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(ikm, salt, enc.encode("Content-Encoding: nonce\0"), 12);
  const aesKey = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["encrypt"]);
  const plaintext = new Uint8Array([...enc.encode(payloadText), 2]); // 0x02 = 最后一条记录的填充界定符
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aesKey, plaintext));
  const header = new Uint8Array(16 + 4 + 1 + asPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = asPublic.length;
  header.set(asPublic, 21);
  return new Uint8Array([...header, ...ciphertext]);
}

export async function sendWebPush(env, sub, payloadObj) {
  const fetchFn = env.PUSH_FETCH || fetch;
  const body = await encryptPushPayload(sub, JSON.stringify(payloadObj));
  const jwt = await vapidJwt(env, sub.endpoint);
  const res = await fetchFn(sub.endpoint, {
    method: "POST",
    headers: {
      Authorization: `vapid t=${jwt}, k=${env.VAPID_PUBLIC_KEY}`,
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: "3600",
      Urgency: "high",
      Topic: "obb-confirm",
    },
    body,
  });
  if (res.status === 404 || res.status === 410) {
    await env.DB.prepare("DELETE FROM push_subscriptions WHERE id = ?").bind(sub.id).run().catch(() => {});
    return false;
  }
  if (res.ok || res.status === 201) {
    await env.DB.prepare("UPDATE push_subscriptions SET last_used_at = ? WHERE id = ?").bind(Date.now(), sub.id).run().catch(() => {});
    return true;
  }
  return false;
}

// ------------------------------------------------------------------ 老板侧路由（Webhook 登记 / Push 订阅 / 批准回报）

export async function handleProposalEventRoutes(request, env, path, session, helpers = {}) {
  const userId = session.user_id;
  const webhookMatch = path.match(/^\/v1\/mcp\/connections\/([^/]+)\/webhook$/);
  if (webhookMatch && (request.method === "PUT" || request.method === "DELETE")) {
    await ensureProposalEventTables(env);
    const connectionId = decodeURIComponent(webhookMatch[1]);
    const conn = await env.DB.prepare("SELECT id, book_id FROM mcp_connections WHERE id = ? AND user_id = ?")
      .bind(connectionId, userId).first().catch(() => null);
    if (!conn) {
      return json({ error: "Connection not found. Webhooks can be registered on OAuth/static connections (legacy tokens: reconnect first).", code: "CONNECTION_NOT_FOUND", message: "没找到这个连接。旧版令牌不能登记回调，请先重新连接。" }, 404);
    }
    if (request.method === "DELETE") {
      await env.DB.prepare("DELETE FROM mcp_webhooks WHERE connection_id = ? AND user_id = ?").bind(connectionId, userId).run();
      return json({ ok: true, webhook: null });
    }
    const body = await request.json().catch(() => ({}));
    const url = String(body.url || "").trim();
    if (!validWebhookUrl(url)) {
      return json({ error: "Webhook URL must be a public https URL (no localhost/private IPs, no credentials or fragment).", code: "WEBHOOK_URL_INVALID", message: "回调地址必须是公网 https 地址。" }, 400);
    }
    const now = Date.now();
    const existing = await env.DB.prepare("SELECT secret FROM mcp_webhooks WHERE connection_id = ?").bind(connectionId).first();
    const secret = existing?.secret || `whsec_${randomHex(24)}`;
    await env.DB.prepare(
      `INSERT INTO mcp_webhooks (connection_id, user_id, book_id, url, secret, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(connection_id) DO UPDATE SET url = excluded.url, book_id = excluded.book_id, updated_at = excluded.updated_at`
    ).bind(connectionId, userId, conn.book_id, url, secret, now, now).run();
    return json({
      ok: true, connectionId, url,
      ...(existing ? {} : { secret }),
      note: "Status changes (proposal.staged/approved/rejected/failed) are POSTed as JSON with header X-OBB-Signature: sha256=<HMAC-SHA256(secret, raw body)>. Verify it before trusting the payload. The secret is shown only once.",
    });
  }

  if (path === "/v1/mcp/proposal-resolutions" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    const list = Array.isArray(body.resolutions) ? body.resolutions : [body];
    return json(await recordResolutions(env, userId, list, { waitUntil: helpers.waitUntil }));
  }

  if (path === "/v1/push/vapid-public-key" && request.method === "GET") {
    return json({ ok: true, publicKey: env.VAPID_PUBLIC_KEY || null, enabled: !!(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY) });
  }
  if (path === "/v1/push/subscriptions" && request.method === "POST") {
    await ensureProposalEventTables(env);
    const body = await request.json().catch(() => ({}));
    const endpoint = String(body.endpoint || "");
    const p256dh = String(body.keys?.p256dh || body.p256dh || "");
    const auth = String(body.keys?.auth || body.auth || "");
    let ok = false;
    try { ok = new URL(endpoint).protocol === "https:" && b64urlDecode(p256dh).length === 65 && b64urlDecode(auth).length >= 16; } catch { ok = false; }
    if (!ok) return json({ error: "Invalid push subscription.", code: "PUSH_SUBSCRIPTION_INVALID" }, 400);
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth`
    ).bind(`push_${randomHex(10)}`, userId, endpoint, p256dh, auth, now).run();
    return json({ ok: true, subscribed: true, pushEnabled: !!(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY) });
  }
  if (path === "/v1/push/subscriptions" && request.method === "DELETE") {
    await ensureProposalEventTables(env);
    const body = await request.json().catch(() => ({}));
    await env.DB.prepare("DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?")
      .bind(userId, String(body.endpoint || "")).run();
    return json({ ok: true, subscribed: false });
  }
  return null;
}

// ------------------------------------------------------------------ MCP SSE 状态通知流

/**
 * GET /mcp（Accept: text/event-stream）：连接打开后，状态变更（出卡/批准/拒绝/失败）
 * 以 notifications/proposal_status 事件推过来，外部 AI 不用轮询。流最长约 4.5 分钟，
 * 客户端按 Streamable HTTP 规范重连（可带 Last-Event-ID = 上次事件时间戳续传）。
 */
export async function handleMcpEventStream(request, env, principal, bookId) {
  await ensureProposalEventTables(env);
  const maxMs = Math.min(270_000, Math.max(1_000, Number(env.MCP_SSE_MAX_MS || 270_000)));
  const pollMs = Math.max(250, Number(env.MCP_SSE_POLL_MS || 2_000));
  let since = Number(request.headers.get("Last-Event-ID") || 0) || Date.now();
  const started = Date.now();
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (text) => { try { controller.enqueue(encoder.encode(text)); } catch { /* client gone */ } };
      send(`: openbizbooks proposal status stream (book ${bookId})\nretry: 3000\n\n`);
      let lastBeat = Date.now();
      try {
        while (Date.now() - started < maxMs) {
          const events = await pollProposalEvents(env, principal.user_id, bookId, since);
          for (const ev of events) {
            since = Math.max(since, ev.at);
            send(`id: ${ev.at}\nevent: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              method: "notifications/proposal_status",
              params: ev,
            })}\n\n`);
          }
          if (Date.now() - lastBeat > 15_000) { send(": heartbeat\n\n"); lastBeat = Date.now(); }
          await new Promise((r) => setTimeout(r, pollMs));
        }
      } catch { /* stream ends; client reconnects */ }
      try { controller.close(); } catch { /* already closed */ }
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

async function pollProposalEvents(env, userId, bookId, sinceMs) {
  const out = [];
  const resolutions = await env.DB.prepare(
    `SELECT r.inbox_id, r.proposal_id, r.decision, r.resolved_entity_type, r.resolved_entity_id, r.resolved_at, i.tool_name
     FROM mcp_proposal_resolutions r JOIN mcp_inbox i ON i.id = r.inbox_id
     WHERE r.user_id = ? AND r.book_id = ? AND r.resolved_at > ? ORDER BY r.resolved_at ASC LIMIT 50`
  ).bind(userId, bookId, sinceMs).all().catch(() => ({ results: [] }));
  for (const r of resolutions.results || []) {
    out.push({
      type: r.decision === "approved" ? "proposal.approved" : "proposal.rejected",
      proposalId: r.inbox_id, kernelProposalId: r.proposal_id, bookId,
      toolName: r.tool_name, state: r.decision, decision: r.decision,
      resolvedEntityType: r.resolved_entity_type, resolvedEntityId: r.resolved_entity_id,
      at: r.resolved_at,
    });
  }
  const receipts = await env.DB.prepare(
    `SELECT r.inbox_id, r.proposal_id, r.outcome, r.error_code, r.updated_at, i.tool_name
     FROM mcp_inbox_receipts r JOIN mcp_inbox i ON i.id = r.inbox_id
     WHERE r.user_id = ? AND r.book_id = ? AND r.updated_at > ? AND r.outcome IN ('staged','failed')
     ORDER BY r.updated_at ASC LIMIT 50`
  ).bind(userId, bookId, sinceMs).all().catch(() => ({ results: [] }));
  for (const r of receipts.results || []) {
    out.push({
      type: r.outcome === "staged" ? "proposal.staged" : "proposal.failed",
      proposalId: r.inbox_id, kernelProposalId: r.proposal_id, bookId,
      toolName: r.tool_name, state: r.outcome === "staged" ? "waiting_for_owner" : "failed_on_device",
      errorCode: r.error_code || null, at: r.updated_at,
    });
  }
  // P0-5：过期事件（TTL 置过期时写 expired_at，SSE 轮询带出，与 Webhook proposal.expired 同语义）
  const expired = await env.DB.prepare(
    `SELECT i.id, i.tool_name, i.expired_at, r.proposal_id AS kernel_proposal_id
     FROM mcp_inbox i LEFT JOIN mcp_inbox_receipts r ON r.inbox_id = i.id
     LEFT JOIN mcp_proposal_resolutions res ON res.inbox_id = i.id
     WHERE i.user_id = ? AND i.book_id = ? AND i.expired_at > ? AND res.decision IS NULL
     ORDER BY i.expired_at ASC LIMIT 50`
  ).bind(userId, bookId, sinceMs).all().catch(() => ({ results: [] }));
  for (const r of expired.results || []) {
    out.push({
      type: "proposal.expired", proposalId: r.id, kernelProposalId: r.kernel_proposal_id || null,
      bookId, toolName: r.tool_name, state: "expired", at: r.expired_at,
    });
  }
  return out.sort((a, b) => a.at - b.at);
}
