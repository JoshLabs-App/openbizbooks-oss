// 用途：邮件确认链接 + 6 位验证码兜底登录、多设备会话鉴权与设备管理路由。

import { json, randomHex, sha256Hex } from "./http.js";
import { confirmLink, createEmailLink, describeDevice, linkInfo, pollLink, renderConfirmPage, sendLimitInfo, sourceKey } from "./email_link.js";

const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_COOLDOWN_MS = 45 * 1000;
const MAX_OTP_ATTEMPTS = 5;

function generateOtpCode() {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return String(buf[0] % 1000000).padStart(6, "0");
}

function normalizeEmail(raw) {
  return String(raw || "").trim().toLowerCase();
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function otpEmailContent(code, confirmUrl, lang) {
  if (lang === "en") {
    return {
      subject: confirmUrl ? "OpenBizBooks — Confirm sign-in" : `OpenBizBooks sign-in code: ${code}`,
      text: (confirmUrl ? `Tap the link to confirm sign-in, then tap the number that matches your sign-in screen:\n${confirmUrl}` : `OpenBizBooks sign-in code: ${code}`)
        + `\n\nValid for 10 minutes. If you didn't request this, ignore this email.`,
      heading: "Sign in to OpenBizBooks",
      button: confirmUrl
        ? `<p style="text-align:center;margin:20px 0;"><a href="${confirmUrl}" style="display:inline-block;background:#0E7660;color:#fff;text-decoration:none;font-size:17px;font-weight:600;padding:14px 32px;border-radius:12px;">Confirm sign-in</a></p>
      <p style="color:#444;font-size:14px;line-height:1.6;">After tapping, choose the number that matches your sign-in screen.</p>`
        : `<p style="color:#444;font-size:14px;line-height:1.6;">Enter this 6-digit code within 10 minutes to sign in:</p>`,
      foot: "Valid for 10 minutes. If you didn't request this, ignore this email.",
    };
  }
  return {
    subject: confirmUrl ? "OpenBizBooks 登录确认 / Confirm sign-in" : `OpenBizBooks 登录验证码 / Sign-in Code: ${code}`,
    text: (confirmUrl ? `点下面的链接确认登录，再点和登录屏幕上一样的数字：\n${confirmUrl}` : `OpenBizBooks 登录验证码 / Sign-in Code: ${code}`)
      + `\n\n10 分钟内有效。如非本人操作请忽略此邮件。`,
    heading: "登录 OpenBizBooks",
    button: confirmUrl
      ? `<p style="text-align:center;margin:20px 0;"><a href="${confirmUrl}" style="display:inline-block;background:#0E7660;color:#fff;text-decoration:none;font-size:17px;font-weight:600;padding:14px 32px;border-radius:12px;">确认登录 / Confirm sign-in</a></p>
      <p style="color:#444;font-size:14px;line-height:1.6;">点按钮后，再点和登录屏幕上一样的数字。</p>`
      : `<p style="color:#444;font-size:14px;line-height:1.6;">请在 10 分钟内输入以下 6 位数字完成登录：</p>`,
    foot: "10 分钟内有效。如非本人操作请忽略此邮件。",
  };
}

async function sendOtpEmail(env, email, code, confirmUrl, lang) {
  const { subject, text, heading, button, foot } = otpEmailContent(code, confirmUrl, lang);
  const html = `
    <div style="font-family:-apple-system,BlinkMacSystemFont,sans-serif;max-width:440px;margin:0 auto;padding:24px;">
      <h2 style="margin:0 0 12px;color:#0E7660;">${heading}</h2>
      ${button}
      ${confirmUrl ? "" : `<div style="font-size:28px;font-weight:700;letter-spacing:8px;padding:14px;background:#F3F4F6;border-radius:12px;text-align:center;margin:12px 0;">${code}</div>`}
      <p style="color:#888;font-size:12px;">${foot}</p>
    </div>
  `;

  // Primary: Cloudflare native Email Sending binding (`[[send_email]]`, zero external API keys)
  if (env.EMAIL && typeof env.EMAIL.send === "function") {
    await env.EMAIL.send({
      to: email,
      from: {
        email: env.FROM_EMAIL_ADDRESS || "noreply@auth.openbizbooks.com",
        name: "OpenBizBooks",
      },
      subject,
      text,
      html,
    });
    return { sent: true, provider: "cloudflare-email" };
  }

  // Fallback: Resend HTTP API or DEV_MODE
  if (!env.RESEND_API_KEY) {
    if (env.DEV_MODE === "1") {
      return { sent: true, devCode: code };
    }
    throw new Error("Email sending binding not configured");
  }

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: env.FROM_EMAIL || "OpenBizBooks <noreply@auth.openbizbooks.com>",
      to: [email],
      subject,
      text,
      html,
    }),
  });

  if (!res.ok) {
    throw new Error(`Email send failed (${res.status})`);
  }
  return { sent: true, provider: "resend" };
}

// D-267 只留邮箱登录：按邮箱找原账号（第三方注册的老用户 users.email 同邮箱即原账号；apple_sub/google_sub 列保留不动）
export async function findOrCreateUser(env, { email }) {
  const now = Date.now();
  const user = await env.DB.prepare("SELECT id, email FROM users WHERE email = ?").bind(email).first();
  if (user) return { id: user.id, email: user.email };
  const userId = `usr_${randomHex(12)}`;
  await env.DB.prepare(
    "INSERT INTO users (id, email, dismissed_reminders_json, created_at, updated_at) VALUES (?, ?, '[]', ?, ?)"
  )
    .bind(userId, email, now, now)
    .run();
  return { id: userId, email };
}

export async function createDeviceSession(env, user, body) {
  const now = Date.now();
  const deviceId = String(body.deviceId || `dev_${randomHex(8)}`).slice(0, 80);
  const deviceName = String(body.deviceName || "Device").slice(0, 80);
  const platform = String(body.platform || "iOS").slice(0, 32);

  // Replace previous session for the same physical device while keeping other devices online
  await env.DB.prepare("DELETE FROM sessions WHERE user_id = ? AND device_id = ?")
    .bind(user.id, deviceId)
    .run();

  const rawToken = `jm_${randomHex(32)}`;
  const tokenHash = await sha256Hex(rawToken);
  await env.DB.prepare(
    `INSERT INTO sessions (token_hash, user_id, email, device_id, device_name, platform, created_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(tokenHash, user.id, user.email, deviceId, deviceName, platform, now, now)
    .run();

  return {
    token: rawToken,
    userId: user.id,
    email: user.email,
    deviceId,
  };
}

export async function authenticate(request, env) {
  const auth = request.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) return null;
  const token = auth.slice(7).trim();
  if (!token) return null;

  const tokenHash = await sha256Hex(token);
  const session = await env.DB.prepare(
    "SELECT token_hash, user_id, email, device_id, device_name, platform, created_at, last_seen_at FROM sessions WHERE token_hash = ?"
  )
    .bind(tokenHash)
    .first();

  if (!session) return null;
  const now = Date.now();
  await env.DB.prepare("UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?")
    .bind(now, tokenHash)
    .run();
  return session;
}


/** 校验并消费 6 位验证码（登录与 OAuth 授权页共用同一套防爆破口径）。 */
export async function verifyOtpCode(env, email, code) {
  if (!isValidEmail(email) || !/^\d{6}$/.test(code)) {
    return { ok: false, status: 400, error: "邮箱或 6 位验证码格式不正确" };
  }
  // 先原子地占一次尝试名额（有效且没满才 +1），占到才比对；并发请求最多 MAX_OTP_ATTEMPTS 个能占到
  const now = Date.now();
  const claim = await env.DB.prepare(
    "UPDATE otp_codes SET attempts = attempts + 1 WHERE email = ? AND expires_at >= ? AND attempts < ?"
  )
    .bind(email, now, MAX_OTP_ATTEMPTS)
    .run();
  if ((claim.meta?.changes ?? 0) !== 1) {
    const otp = await env.DB.prepare("SELECT attempts, expires_at FROM otp_codes WHERE email = ?").bind(email).first();
    if (otp && now <= otp.expires_at && otp.attempts >= MAX_OTP_ATTEMPTS) {
      return { ok: false, status: 429, error: "尝试次数过多，请重新获取验证码" };
    }
    return { ok: false, status: 401, error: "验证码已过期，请重新获取" };
  }
  // 码对才删，删到才算成功（同一个码并发提交只会成功一次）
  const expectedHash = await sha256Hex(`${email}:${code}`);
  const used = await env.DB.prepare("DELETE FROM otp_codes WHERE email = ? AND code_hash = ?")
    .bind(email, expectedHash)
    .run();
  if ((used.meta?.changes ?? 0) !== 1) {
    return { ok: false, status: 401, error: "验证码不正确" };
  }
  return { ok: true };
}

export async function handlePublicAuthRoutes(request, env, path) {
  if ((path === "/v1/auth/request-code" || path === "/v1/auth/otp/request") && request.method === "POST") {
    const body = await request.json();
    const email = normalizeEmail(body.email);
    if (!isValidEmail(email)) {
      return json({ error: "请输入有效的邮箱地址" }, 400);
    }

    const now = Date.now();
    const src = await sourceKey(request);
    const coolMsg = (ms) => `请等待 ${Math.ceil(ms / 1000)} 秒后再试`;
    const waitText = (ms) => (ms >= 90 * 1000 ? `${Math.ceil(ms / 60000)} 分钟` : `${Math.ceil(ms / 1000)} 秒`);
    const limitBody = (why, ms) => ({
      error: why === "source"
        ? `当前网络请求验证码过于频繁，请 ${waitText(ms)}后再试`
        : `该邮箱请求验证码过于频繁，请 ${waitText(ms)}后再试`,
      code: "otp_rate_limited",
      retryAfterSec: Math.ceil(ms / 1000),
    });
    // 只读预检：被拒的请求不改任何东西（尤其不能重置已有验证码的错误次数）
    const existing = await env.DB.prepare("SELECT created_at FROM otp_codes WHERE email = ?")
      .bind(email)
      .first();
    if (existing && now - existing.created_at < OTP_COOLDOWN_MS) {
      {
      const ms = OTP_COOLDOWN_MS - (now - existing.created_at);
      return json({ error: coolMsg(ms), retryAfterSec: Math.ceil(ms / 1000) }, 429);
    }
    }
    const limited = await sendLimitInfo(env.DB, email, src, now);
    if (limited) return json(limitBody(limited.why, limited.waitMs), 429);

    const code = generateOtpCode();
    const codeHash = await sha256Hex(`${email}:${code}`);
    // 冷却判断并进写入语句（原子）：并发同邮箱发码只会放行一个
    const put = await env.DB.prepare(
      `INSERT INTO otp_codes (email, code_hash, expires_at, attempts, created_at)
       VALUES (?, ?, ?, 0, ?)
       ON CONFLICT(email) DO UPDATE SET
         code_hash = excluded.code_hash,
         expires_at = excluded.expires_at,
         attempts = 0,
         created_at = excluded.created_at
       WHERE otp_codes.created_at <= ?`
    )
      .bind(email, codeHash, now + OTP_TTL_MS, now, now - OTP_COOLDOWN_MS)
      .run();
    if ((put.meta?.changes ?? 0) !== 1) {
      return json({ error: coolMsg(OTP_COOLDOWN_MS), retryAfterSec: Math.ceil(OTP_COOLDOWN_MS / 1000) }, 429);
    }

    const link = await createEmailLink(env.DB, email, describeDevice(request), now, src);
    if (link.limited) {
      // 并发下才会走到：撤掉刚写的、没发出去的码
      await env.DB.prepare("DELETE FROM otp_codes WHERE email = ? AND code_hash = ?").bind(email, codeHash).run();
      return json(limitBody(link.limited, link.waitMs), 429);
    }
    const confirmUrl = `${new URL(request.url).origin}/v1/auth/confirm#t=${link.linkToken}`;
    const uiLang = body.uiLang === 'en' || body.lang === 'en' || /^en/i.test(request.headers.get('Accept-Language') || '') ? 'en' : 'zh';
    const sent = await sendOtpEmail(env, email, code, confirmUrl, uiLang);
    return json({
      ok: true,
      expiresInSeconds: Math.floor(OTP_TTL_MS / 1000),
      pendingId: link.pendingId,
      pick: link.pick,
      ...(sent.devCode ? { devCode: sent.devCode, devLinkToken: link.linkToken } : {}),
    });
  }

  if (path === "/v1/auth/confirm" && request.method === "GET") {
    return renderConfirmPage();
  }

  if (path === "/v1/auth/link-info" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    return json(await linkInfo(env.DB, String(body.token || "")));
  }

  if (path === "/v1/auth/link-confirm" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    return json({ result: await confirmLink(env.DB, String(body.token || ""), body.pick) });
  }

  if ((path === "/v1/auth/verify-code" || path === "/v1/auth/otp/verify") && request.method === "POST") {
    const body = await request.json();
    if (body.pendingId && !body.code) {
      const r = await pollLink(env.DB, String(body.pendingId));
      if (r === "pending") return json({ error: "等待邮件确认", code: "link_pending" }, 409);
      if (r === "expired") return json({ error: "确认链接已失效，请重新发送登录邮件", code: "link_login_expired" }, 401);
      await env.DB.prepare("DELETE FROM otp_codes WHERE email = ?").bind(r.email).run();
      const user = await findOrCreateUser(env, { email: r.email });
      const session = await createDeviceSession(env, user, body);
      return json({ ok: true, ...session });
    }
    const email = normalizeEmail(body.email);
    const v = await verifyOtpCode(env, email, String(body.code || "").trim());
    if (!v.ok) return json({ error: v.error }, v.status);
    const user = await findOrCreateUser(env, { email });
    const session = await createDeviceSession(env, user, body);
    return json({ ok: true, ...session });
  }

  return null;
}

export async function handleAuthedDeviceRoutes(request, env, path, session) {
  const userId = session.user_id;

  if (path === "/v1/auth/logout" && request.method === "POST") {
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?")
      .bind(session.token_hash)
      .run();
    return json({ ok: true });
  }

  if (path === "/v1/devices" && request.method === "GET") {
    const rows = await env.DB.prepare(
      "SELECT device_id, device_name, platform, created_at, last_seen_at FROM sessions WHERE user_id = ? ORDER BY last_seen_at DESC"
    )
      .bind(userId)
      .all();
    const devices = (rows.results || []).map((r) => ({
      deviceId: r.device_id,
      deviceName: r.device_name,
      platform: r.platform,
      createdAt: r.created_at,
      lastSeenAt: r.last_seen_at,
      isCurrent: r.device_id === session.device_id,
    }));
    return json({ ok: true, email: session.email, userId, devices });
  }

  if (path.startsWith("/v1/devices/") && request.method === "DELETE") {
    const targetDeviceId = decodeURIComponent(path.slice("/v1/devices/".length));
    await env.DB.prepare("DELETE FROM sessions WHERE user_id = ? AND device_id = ?")
      .bind(userId, targetDeviceId)
      .run();
    return json({ ok: true });
  }

  return null;
}
