// 用途：OAuth 2.1 连接层（protected-resource/AS metadata、动态客户端注册、PKCE 授权、
// refresh 轮换、撤销）+ scoped 连接治理（read/propose、过期、连接列表/撤销、审计日志、限速）。
// 静态 token 与 OAuth access token 进同一张 mcp_connections 表（只存 SHA-256 哈希）；
// 旧版 platform=mcp 会话令牌继续可用，但同样进连接列表、可撤销。老板 session 不许调 /mcp。

import { json, randomHex, sha256Hex, timingSafeEqualStr } from "./http.js";
import { pollLink, randomToken, sourceKey } from "./email_link.js";
import { authenticate, findOrCreateUser } from "./auth.js";
import { ensureProposalEventTables } from "./proposal_events.js";

export const MCP_SCOPES = ["read", "propose"];
const ACCESS_TTL_MS = 60 * 60 * 1000; // OAuth access token 1 小时，靠 refresh 续
const REFRESH_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 10 * 60 * 1000;
const LOGIN_TTL_MS = 10 * 60 * 1000;
const AUDIT_KEEP_MS = 90 * 24 * 60 * 60 * 1000;
export const DEFAULT_RATE_LIMIT_PER_MIN = 120;

const TABLES = [
  `CREATE TABLE IF NOT EXISTS oauth_clients (
     client_id TEXT PRIMARY KEY, client_name TEXT NOT NULL DEFAULT '',
     redirect_uris_json TEXT NOT NULL, source_hash TEXT NOT NULL DEFAULT '',
     created_at INTEGER NOT NULL, last_used_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS oauth_authorizations (
     code_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, user_id TEXT NOT NULL,
     email TEXT NOT NULL DEFAULT '', book_id TEXT NOT NULL, scopes TEXT NOT NULL,
     redirect_uri TEXT NOT NULL, code_challenge TEXT NOT NULL, resource TEXT NOT NULL DEFAULT '',
     expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, used_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS oauth_login_sessions (
     token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, email TEXT NOT NULL DEFAULT '',
     expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS mcp_connections (
     id TEXT PRIMARY KEY, user_id TEXT NOT NULL, email TEXT NOT NULL DEFAULT '',
     book_id TEXT NOT NULL, label TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL,
     client_id TEXT, scopes TEXT NOT NULL,
     token_hash TEXT UNIQUE, refresh_token_hash TEXT UNIQUE,
     expires_at INTEGER, refresh_expires_at INTEGER,
     created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER)`,
  `CREATE INDEX IF NOT EXISTS idx_mcp_connections_user ON mcp_connections(user_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS mcp_audit_log (
     id TEXT PRIMARY KEY, user_id TEXT NOT NULL, connection_id TEXT NOT NULL DEFAULT '',
     client_label TEXT NOT NULL DEFAULT '', book_id TEXT NOT NULL DEFAULT '',
     method TEXT NOT NULL DEFAULT '', tool_name TEXT NOT NULL DEFAULT '',
     outcome TEXT NOT NULL DEFAULT 'ok', created_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_mcp_audit_user ON mcp_audit_log(user_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_mcp_audit_conn ON mcp_audit_log(connection_id, created_at DESC)`,
];

let tablesReady = null;
export async function ensureOauthTables(env) {
  if (!tablesReady) {
    tablesReady = (async () => { for (const sql of TABLES) await env.DB.prepare(sql).run(); })()
      .catch((e) => { tablesReady = null; throw e; });
  }
  return tablesReady;
}

export function originOf(request) {
  const u = new URL(request.url);
  return ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname) ? u.origin : `https://${u.host}`;
}

export function parseScopes(raw, { defaultAll = false } = {}) {
  const list = Array.isArray(raw) ? raw : String(raw || "").split(/[\s,]+/);
  const scopes = [...new Set(list.map((s) => String(s).trim().toLowerCase()).filter(Boolean))];
  if (!scopes.length) return defaultAll ? [...MCP_SCOPES] : [];
  // offline_access 是主流连接器请求 refresh token 的标准 scope：接受但不存（我们总是发 refresh）。
  if (!scopes.every((s) => MCP_SCOPES.includes(s) || s === "offline_access")) return null; // null = 有未知 scope
  return scopes.filter((s) => MCP_SCOPES.includes(s));
}

const escHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** redirect_uri 严格校验：https、http 仅 loopback、或原生 App 私有 scheme；禁 fragment/userinfo/危险 scheme。 */
export function validRedirectUri(raw) {
  let u;
  try { u = new URL(String(raw || "")); } catch { return false; }
  if (u.hash || u.username || u.password) return false;
  if (u.protocol === "https:") return !!u.hostname;
  if (u.protocol === "http:") return ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (["javascript:", "data:", "file:", "vbscript:", "blob:"].includes(u.protocol)) return false;
  return /^[a-z][a-z0-9+.-]*:$/.test(u.protocol); // 原生 App 私有 scheme（RFC 8252）
}

function oauthError(error, description, status = 400) {
  return json({ error, error_description: description }, status);
}

// ------------------------------------------------------------------ metadata

export function protectedResourceMetadata(request) {
  const origin = originOf(request);
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: [...MCP_SCOPES, "offline_access"],
    bearer_methods_supported: ["header"],
    resource_name: "OpenBizBooks",
  };
}

export function authorizationServerMetadata(request) {
  const origin = originOf(request);
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [...MCP_SCOPES, "offline_access"],
  };
}

export function wwwAuthenticate(request) {
  return `Bearer realm="openbizbooks", resource_metadata="${originOf(request)}/.well-known/oauth-protected-resource", scope="read propose"`;
}

// ------------------------------------------------------------------ 动态客户端注册

async function handleRegister(request, env) {
  await ensureOauthTables(env);
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") return oauthError("invalid_client_metadata", "JSON body required");
  const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
  if (!redirectUris.length || redirectUris.length > 10 || !redirectUris.every(validRedirectUri)) {
    return oauthError("invalid_redirect_uri", "redirect_uris must be 1-10 https (or loopback http / native app scheme) URIs without fragment");
  }
  const authMethod = String(body.token_endpoint_auth_method || "none");
  if (authMethod !== "none") return oauthError("invalid_client_metadata", "Only public clients (token_endpoint_auth_method=none, PKCE) are supported");
  const grantTypes = Array.isArray(body.grant_types) ? body.grant_types.map(String) : ["authorization_code", "refresh_token"];
  if (!grantTypes.includes("authorization_code") || grantTypes.some((g) => !["authorization_code", "refresh_token"].includes(g))) {
    return oauthError("invalid_client_metadata", "grant_types must include authorization_code and only authorization_code/refresh_token");
  }
  const now = Date.now();
  const src = await sourceKey(request);
  if (src) {
    const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_clients WHERE source_hash = ? AND created_at > ?")
      .bind(src, now - 60 * 60 * 1000).first();
    if ((recent?.n ?? 0) >= 20) return oauthError("temporarily_unavailable", "Too many client registrations from this network; try again later", 429);
  }
  const clientId = `obb_client_${randomHex(12)}`;
  const clientName = String(body.client_name || "AI connector").replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 80) || "AI connector";
  await env.DB.prepare(
    "INSERT INTO oauth_clients (client_id, client_name, redirect_uris_json, source_hash, created_at) VALUES (?, ?, ?, ?, ?)"
  ).bind(clientId, clientName, JSON.stringify(redirectUris), src, now).run();
  return json({
    client_id: clientId,
    client_id_issued_at: Math.floor(now / 1000),
    client_name: clientName,
    redirect_uris: redirectUris,
    grant_types: grantTypes,
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: MCP_SCOPES.join(" "),
  }, 201);
}

async function loadClient(env, clientId) {
  if (!clientId) return null;
  const row = await env.DB.prepare("SELECT client_id, client_name, redirect_uris_json FROM oauth_clients WHERE client_id = ?")
    .bind(String(clientId)).first();
  if (!row) return null;
  let redirectUris = [];
  try { redirectUris = JSON.parse(row.redirect_uris_json); } catch { /* 坏数据当无注册 */ }
  return { clientId: row.client_id, clientName: row.client_name, redirectUris };
}

// ------------------------------------------------------------------ 授权页（防钓鱼：客户端名/scope/账本/回跳域名全明示）

function htmlPage(title, bodyHtml, status = 200) {
  return new Response(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escHtml(title)} · OpenBizBooks</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#F6F7F5;color:#1c2420;margin:0;padding:24px 16px}
.card{max-width:480px;margin:0 auto;background:#fff;border:1px solid #E3E7E2;border-radius:16px;padding:24px}
h1{font-size:20px;margin:0 0 4px} .sub{color:#5b6a61;font-size:14px;line-height:1.6}
.warn{background:#FFF7E8;border:1px solid #F0D9A8;border-radius:12px;padding:12px 14px;font-size:14px;line-height:1.6;margin:14px 0}
.row{border-top:1px solid #EEF1EE;padding:10px 0;font-size:14px;line-height:1.6}
label{display:block;font-size:14px;margin:12px 0 6px;font-weight:600}
input[type=email],input[type=text],select{width:100%;box-sizing:border-box;padding:12px;border:1px solid #CBD5CE;border-radius:10px;font-size:16px}
.btn{display:block;width:100%;padding:14px;border-radius:12px;border:0;font-size:16px;font-weight:700;cursor:pointer;margin-top:12px}
.primary{background:#0E7660;color:#fff}.ghost{background:#EEF1EE;color:#1c2420}
.check{display:flex;gap:10px;align-items:flex-start;font-weight:400;margin:10px 0}
.check input{margin-top:3px;width:18px;height:18px}
.err{color:#B3261E;font-size:14px;min-height:20px;margin-top:8px}
.mono{font-family:ui-monospace,monospace;word-break:break-all;font-size:13px}
.pick{font-size:40px;font-weight:800;text-align:center;margin:8px 0}</style></head>
<body><div class="card">${bodyHtml}</div></body></html>`, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function authorizeErrorPage(message) {
  return htmlPage("授权出错 / Authorization error", `
    <h1>授权出错 / Authorization error</h1>
    <p class="sub">${escHtml(message)}</p>
    <p class="sub">请回到你刚才的 AI 应用里重新发起连接。/ Go back to your AI app and start the connection again.</p>`, 400);
}

function redirectWithError(redirectUri, error, description, state) {
  const u = new URL(redirectUri);
  u.searchParams.set("error", error);
  if (description) u.searchParams.set("error_description", description);
  if (state) u.searchParams.set("state", state);
  return u.toString();
}

/** 校验授权请求参数；redirect_uri 未通过注册表校验前绝不回跳。返回 {client, params} 或 {response}。 */
async function validateAuthorizeParams(env, request, p) {
  await ensureOauthTables(env);
  const client = await loadClient(env, p.client_id);
  if (!client) return { response: authorizeErrorPage("未知的客户端（client_id 不存在）。/ Unknown client.") };
  if (!p.redirect_uri || !client.redirectUris.includes(p.redirect_uri)) {
    return { response: authorizeErrorPage("回跳地址与该客户端注册的不一致，已拒绝。/ The redirect URI does not match this client's registration.") };
  }
  const fail = (error, desc) => ({ response: Response.redirect(redirectWithError(p.redirect_uri, error, desc, p.state), 302) });
  if (p.response_type !== "code") return fail("unsupported_response_type", "Only response_type=code is supported");
  if (!p.code_challenge || p.code_challenge_method !== "S256") return fail("invalid_request", "PKCE with code_challenge_method=S256 is required");
  const scopes = parseScopes(p.scope, { defaultAll: true });
  if (!scopes) return fail("invalid_scope", `Supported scopes: ${MCP_SCOPES.join(" ")}`);
  const resource = String(p.resource || "");
  if (resource && resource !== `${originOf(request)}/mcp` && resource !== originOf(request)) {
    return fail("invalid_target", `resource must be ${originOf(request)}/mcp`);
  }
  return { client, scopes, resource };
}

async function handleAuthorizePage(request, env, url) {
  const p = Object.fromEntries(url.searchParams);
  const v = await validateAuthorizeParams(env, request, p);
  if (v.response) return v.response;
  const dest = new URL(p.redirect_uri);
  const destLabel = dest.protocol === "https:" || dest.protocol === "http:" ? dest.host : `${dest.protocol}//${dest.host || dest.pathname}`;
  const scopeRows = v.scopes.map((s) => s === "read"
    ? `<label class="check"><input type="checkbox" id="scope-read" checked><span><b>只读查账 / Read</b><br><span class="sub">查看账本、报表与税务状态，不能改任何东西。/ View the ledger, reports and tax status. Cannot change anything.</span></span></label>`
    : `<label class="check"><input type="checkbox" id="scope-propose" checked><span><b>提议记账 / Propose</b><br><span class="sub">提交待确认卡片；每笔都要你在 OpenBizBooks 里点确认才入账，AI 不能替你确认。/ Submit proposal cards; nothing is posted until you confirm it in OpenBizBooks.</span></span></label>`
  ).join("");
  const paramsJson = JSON.stringify({ client_id: p.client_id, redirect_uri: p.redirect_uri, state: p.state || "", code_challenge: p.code_challenge, code_challenge_method: "S256", resource: v.resource })
    .replace(/</g, "\\u003c");
  return htmlPage("授权连接 / Authorize connection", `
    <h1>授权连接 / Authorize connection</h1>
    <p class="sub">OpenBizBooks · cloud.openbizbooks.com</p>
    <div class="warn">⚠️ 只有当你刚刚在 <b>${escHtml(v.client.clientName)}</b> 里亲自发起了连接，才继续。别人发给你的这个链接不要批准。<br>
    Only continue if you just started this connection inside <b>${escHtml(v.client.clientName)}</b> yourself. Never approve a link someone sent you.</div>
    <div class="row">应用 / App：<b>${escHtml(v.client.clientName)}</b><br><span class="mono">${escHtml(v.client.clientId)}</span></div>
    <div class="row">批准后将返回 / After approval you return to：<b>${escHtml(destLabel)}</b></div>
    <div id="step-login">
      <label for="email">你的 OpenBizBooks 邮箱 / Your OpenBizBooks email</label>
      <input type="email" id="email" autocomplete="email" placeholder="name@example.com">
      <button class="btn primary" id="send-btn" type="button">发送登录邮件 / Send sign-in email</button>
      <div id="pick-box" style="display:none"><div class="sub" style="text-align:center">在邮件里点「确认登录」，再点这个数字 / In the email tap Confirm, then this number</div><div class="pick" id="pick"></div></div>
    </div>
    <div id="step-consent" style="display:none">
      <div class="row">已登录 / Signed in：<b id="who"></b></div>
      <label for="book">授权哪本账 / Which book</label>
      <select id="book"></select>
      <label>允许这个应用做什么 / What this app may do</label>
      ${scopeRows}
      <p class="sub">连接 90 天内自动续期，你可随时在 OpenBizBooks 设置「外部 AI 连接」里撤销，撤销立即生效。/ The connection renews for up to 90 days; revoke it anytime in OpenBizBooks Settings — revocation is immediate.</p>
      <button class="btn primary" id="approve-btn" type="button">批准连接 / Approve</button>
    </div>
    <button class="btn ghost" id="deny-btn" type="button">拒绝 / Deny</button>
    <div class="err" id="err"></div>
    <script>
const P = ${paramsJson};
let loginToken = null, pendingId = null, pollTimer = null;
const $ = (id) => document.getElementById(id);
const showErr = (m) => { $("err").textContent = m || ""; };
async function post(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(d.error_description || d.error || ("HTTP " + r.status)), { status: r.status, data: d });
  return d;
}
$("send-btn").onclick = async () => {
  showErr("");
  try {
    const r = await post("/v1/auth/request-code", { email: $("email").value.trim() });
    pendingId = r.pendingId || null;
    if (r.pick) { $("pick").textContent = r.pick; $("pick-box").style.display = "block"; poll(); }
    $("send-btn").textContent = "重新发送 / Resend";
  } catch (e) { showErr(e.message); }
};
function poll() {
  clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    try { const r = await post("/oauth/authorize/login", { pendingId }); clearInterval(pollTimer); signedIn(r); }
    catch (e) { if (e.status !== 409) { clearInterval(pollTimer); showErr(e.message); } }
  }, 2000);
}
function signedIn(r) {
  loginToken = r.loginToken;
  $("who").textContent = r.email;
  const sel = $("book");
  sel.innerHTML = "";
  for (const b of r.books) { const o = document.createElement("option"); o.value = b.bookId; o.textContent = b.name + " (" + b.bookId + ")"; sel.appendChild(o); }
  if (!r.books.length) showErr("这个账号下还没有同步到云端的账本。请先打开 OpenBizBooks 登录并同步一次。/ No synced book on this account yet. Open OpenBizBooks, sign in and sync once first.");
  $("step-login").style.display = "none";
  $("step-consent").style.display = "block";
}
$("approve-btn").onclick = async () => {
  showErr("");
  const scopes = [];
  if ($("scope-read") && $("scope-read").checked) scopes.push("read");
  if ($("scope-propose") && $("scope-propose").checked) scopes.push("propose");
  if (!scopes.length) return showErr("至少选一项权限，或点拒绝。/ Pick at least one permission, or Deny.");
  if (!$("book").value) return showErr("请先选一本账。/ Pick a book first.");
  try {
    const r = await post("/oauth/authorize/approve", { ...P, loginToken, bookId: $("book").value, scope: scopes.join(" ") });
    location.href = r.redirect;
  } catch (e) { showErr(e.message); }
};
$("deny-btn").onclick = async () => {
  try { const r = await post("/oauth/authorize/deny", P); location.href = r.redirect; }
  catch (e) { showErr(e.message); }
};
</script>`);
}

async function booksForUser(env, userId) {
  const rows = await env.DB.prepare(
    `SELECT b.book_id AS bookId, b.name AS name FROM books b WHERE b.user_id = ? AND b.deleted_at IS NULL
     UNION SELECT i.book_id, i.book_id FROM book_images i WHERE i.user_id = ?
       AND i.book_id NOT IN (SELECT book_id FROM books WHERE user_id = ? AND deleted_at IS NULL)
     ORDER BY bookId`
  ).bind(userId, userId, userId).all();
  return (rows.results || []).map((r) => ({ bookId: r.bookId, name: r.name || r.bookId }));
}

async function handleAuthorizeLogin(request, env) {
  await ensureOauthTables(env);
  const body = await request.json().catch(() => ({}));
  let email = String(body.email || "").trim().toLowerCase();
  // 只保留数字点选匹配：授权登录不再接受 6 位验证码（用户反馈两种并存易混乱）。
  if (!body.pendingId) {
    return oauthError("invalid_request", "请先发送登录邮件，在邮件里点确认并点选匹配数字。/ Send the sign-in email first, then confirm and tap the matching number.", 400);
  }
  const r = await pollLink(env.DB, String(body.pendingId));
  if (r === "pending") return oauthError("authorization_pending", "Waiting for email confirmation", 409);
  if (r === "expired") return oauthError("access_denied", "确认链接已失效，请重新发送登录邮件。/ Confirmation link expired; send a new sign-in email.", 401);
  email = r.email;
  const user = await findOrCreateUser(env, { email });
  const loginToken = randomToken();
  const now = Date.now();
  await env.DB.prepare("DELETE FROM oauth_login_sessions WHERE expires_at < ?").bind(now).run();
  await env.DB.prepare(
    "INSERT INTO oauth_login_sessions (token_hash, user_id, email, expires_at, created_at) VALUES (?, ?, ?, ?, ?)"
  ).bind(await sha256Hex(loginToken), user.id, user.email, now + LOGIN_TTL_MS, now).run();
  return json({ loginToken, email: user.email, books: await booksForUser(env, user.id) });
}

async function handleAuthorizeApprove(request, env) {
  const body = await request.json().catch(() => ({}));
  const v = await validateAuthorizeParams(env, request, { ...body, response_type: "code" });
  if (v.response) {
    // approve 是 fetch 调用：把回跳错误转成 JSON 给页面显示，不真的 302
    if (v.response.status === 302) {
      const loc = new URL(v.response.headers.get("Location"));
      return oauthError(loc.searchParams.get("error") || "invalid_request", loc.searchParams.get("error_description") || "Invalid authorization request");
    }
    return oauthError("invalid_request", "Unknown client or redirect URI mismatch");
  }
  const scopes = parseScopes(body.scope);
  if (!scopes || !scopes.length) return oauthError("invalid_scope", `Pick at least one of: ${MCP_SCOPES.join(" ")}`);
  const now = Date.now();
  const login = await env.DB.prepare("SELECT user_id, email FROM oauth_login_sessions WHERE token_hash = ? AND expires_at >= ?")
    .bind(await sha256Hex(String(body.loginToken || "")), now).first();
  if (!login) return oauthError("access_denied", "登录已过期，请重新验证邮箱。/ Sign-in expired; verify your email again.", 401);
  const bookId = String(body.bookId || "");
  const books = await booksForUser(env, login.user_id);
  if (!books.some((b) => b.bookId === bookId)) return oauthError("invalid_request", "这本账不在你的账号下。/ That book is not on your account.");
  const code = randomToken();
  await env.DB.prepare("DELETE FROM oauth_authorizations WHERE expires_at < ?").bind(now).run();
  await env.DB.prepare(
    `INSERT INTO oauth_authorizations (code_hash, client_id, user_id, email, book_id, scopes, redirect_uri, code_challenge, resource, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(await sha256Hex(code), v.client.clientId, login.user_id, login.email, bookId, scopes.join(" "),
    body.redirect_uri, body.code_challenge, v.resource, now + CODE_TTL_MS, now).run();
  await env.DB.prepare("UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?").bind(now, v.client.clientId).run();
  const u = new URL(body.redirect_uri);
  u.searchParams.set("code", code);
  if (body.state) u.searchParams.set("state", String(body.state));
  return json({ redirect: u.toString() });
}

async function handleAuthorizeDeny(request, env) {
  const body = await request.json().catch(() => ({}));
  await ensureOauthTables(env);
  const client = await loadClient(env, body.client_id);
  if (!client || !client.redirectUris.includes(body.redirect_uri)) return oauthError("invalid_request", "Unknown client or redirect URI mismatch");
  return json({ redirect: redirectWithError(body.redirect_uri, "access_denied", "The owner denied the connection", body.state) });
}

// ------------------------------------------------------------------ token / revoke

async function readTokenParams(request) {
  const ct = request.headers.get("Content-Type") || "";
  if (ct.includes("application/json")) return request.json().catch(() => ({}));
  const text = await request.text().catch(() => "");
  return Object.fromEntries(new URLSearchParams(text));
}

async function issueConnectionTokens(env, conn, now) {
  const access = `obb_at_${randomToken()}`;
  const refresh = `obb_rt_${randomToken()}`;
  await env.DB.prepare(
    "UPDATE mcp_connections SET token_hash = ?, refresh_token_hash = ?, expires_at = ?, refresh_expires_at = ?, last_used_at = ? WHERE id = ?"
  ).bind(await sha256Hex(access), await sha256Hex(refresh), now + ACCESS_TTL_MS, now + REFRESH_TTL_MS, now, conn.id).run();
  return {
    access_token: access, token_type: "Bearer", expires_in: Math.floor(ACCESS_TTL_MS / 1000),
    refresh_token: refresh, scope: conn.scopes,
  };
}

async function handleToken(request, env) {
  await ensureOauthTables(env);
  const p = await readTokenParams(request);
  const now = Date.now();
  if (p.grant_type === "authorization_code") {
    if (!p.code || !p.client_id || !p.redirect_uri || !p.code_verifier) {
      return oauthError("invalid_request", "code, client_id, redirect_uri and code_verifier are required");
    }
    const codeHash = await sha256Hex(String(p.code));
    const row = await env.DB.prepare("SELECT * FROM oauth_authorizations WHERE code_hash = ?").bind(codeHash).first();
    if (!row || row.used_at || row.expires_at < now) return oauthError("invalid_grant", "Authorization code is invalid, expired or already used");
    if (row.client_id !== p.client_id || row.redirect_uri !== p.redirect_uri) {
      return oauthError("invalid_grant", "client_id / redirect_uri do not match the authorization");
    }
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(p.code_verifier)));
    const challenge = btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    if (!timingSafeEqualStr(challenge, row.code_challenge)) return oauthError("invalid_grant", "PKCE code_verifier does not match");
    // 原子单次使用：并发兑换只有一个成功
    const used = await env.DB.prepare("UPDATE oauth_authorizations SET used_at = ? WHERE code_hash = ? AND used_at IS NULL")
      .bind(now, codeHash).run();
    if ((used.meta?.changes ?? 0) !== 1) return oauthError("invalid_grant", "Authorization code already used");
    const client = await loadClient(env, row.client_id);
    const conn = { id: `conn_${randomHex(10)}`, scopes: row.scopes };
    await env.DB.prepare(
      `INSERT INTO mcp_connections (id, user_id, email, book_id, label, kind, client_id, scopes, created_at)
       VALUES (?, ?, ?, ?, ?, 'oauth', ?, ?, ?)`
    ).bind(conn.id, row.user_id, row.email, row.book_id, client?.clientName || "AI connector", row.client_id, row.scopes, now).run();
    return json(await issueConnectionTokens(env, conn, now));
  }
  if (p.grant_type === "refresh_token") {
    if (!p.refresh_token || !p.client_id) return oauthError("invalid_request", "refresh_token and client_id are required");
    const row = await env.DB.prepare("SELECT * FROM mcp_connections WHERE refresh_token_hash = ?")
      .bind(await sha256Hex(String(p.refresh_token))).first();
    if (!row || row.revoked_at || !row.refresh_expires_at || row.refresh_expires_at < now || row.client_id !== p.client_id) {
      return oauthError("invalid_grant", "Refresh token is invalid, expired or revoked");
    }
    let scopes = row.scopes;
    if (p.scope) {
      const want = parseScopes(p.scope);
      const have = parseScopes(row.scopes);
      if (!want || !want.length || want.some((s) => !have.includes(s))) return oauthError("invalid_scope", "Requested scope exceeds the granted scope");
      scopes = want.join(" ");
      await env.DB.prepare("UPDATE mcp_connections SET scopes = ? WHERE id = ?").bind(scopes, row.id).run();
    }
    // 轮换：旧 refresh 立即失效（issueConnectionTokens 覆盖哈希）
    return json(await issueConnectionTokens(env, { id: row.id, scopes }, now));
  }
  return oauthError("unsupported_grant_type", "Only authorization_code and refresh_token are supported");
}

async function handleRevoke(request, env) {
  await ensureOauthTables(env);
  const p = await readTokenParams(request);
  if (p.token) {
    const hash = await sha256Hex(String(p.token));
    await env.DB.prepare(
      "UPDATE mcp_connections SET revoked_at = COALESCE(revoked_at, ?) WHERE token_hash = ? OR refresh_token_hash = ?"
    ).bind(Date.now(), hash, hash).run();
  }
  return json({ ok: true }); // RFC 7009：无论 token 是否存在都回 200
}

/** 公开 OAuth 路由（metadata / register / authorize / token / revoke）。不匹配返回 null。 */
export async function handleOauthPublicRoutes(request, env, path) {
  const url = new URL(request.url);
  if (request.method === "GET" && (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp")) {
    return json(protectedResourceMetadata(request));
  }
  if (request.method === "GET" && (path === "/.well-known/oauth-authorization-server" || path === "/.well-known/openid-configuration")) {
    return json(authorizationServerMetadata(request));
  }
  if (path === "/oauth/register" && request.method === "POST") return handleRegister(request, env);
  if (path === "/oauth/authorize" && request.method === "GET") return handleAuthorizePage(request, env, url);
  if (path === "/oauth/authorize/login" && request.method === "POST") return handleAuthorizeLogin(request, env);
  if (path === "/oauth/authorize/approve" && request.method === "POST") return handleAuthorizeApprove(request, env);
  if (path === "/oauth/authorize/deny" && request.method === "POST") return handleAuthorizeDeny(request, env);
  if (path === "/oauth/token" && request.method === "POST") return handleToken(request, env);
  if (path === "/oauth/revoke" && request.method === "POST") return handleRevoke(request, env);
  return null;
}

// ------------------------------------------------------------------ 静态 token + 连接治理（老板登录后）

export async function issueStaticToken(env, session, { label, bookId, scopes, expiresInDays }) {
  await ensureOauthTables(env);
  const now = Date.now();
  const token = `obb_mcp_${randomToken()}`;
  const id = `conn_${randomHex(10)}`;
  const expiresAt = expiresInDays ? now + expiresInDays * 24 * 60 * 60 * 1000 : null;
  await env.DB.prepare(
    `INSERT INTO mcp_connections (id, user_id, email, book_id, label, kind, scopes, token_hash, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, 'static', ?, ?, ?, ?)`
  ).bind(id, session.user_id, session.email || "", bookId, label, scopes.join(" "), await sha256Hex(token), expiresAt, now).run();
  return { token, connectionId: id, scopes, expiresAt };
}

function connectionView(r, now) {
  const status = r.revoked_at ? "revoked" : r.expires_at && r.expires_at < now ? "expired" : "active";
  return {
    id: r.id, label: r.label, kind: r.kind, clientId: r.client_id || null, bookId: r.book_id,
    scopes: parseScopes(r.scopes), createdAt: r.created_at, lastUsedAt: r.last_used_at || null,
    expiresAt: r.expires_at || null, revokedAt: r.revoked_at || null, status,
    webhookUrl: r.webhook_url || null,
  };
}

const LEGACY_PREFIX = "legacy:";
function legacyBookId(deviceId) {
  const i = String(deviceId || "").indexOf("~");
  return i >= 0 && deviceId.length > i + 1 ? deviceId.slice(i + 1) : null;
}

export async function listConnections(env, userId) {
  await ensureOauthTables(env);
  await ensureProposalEventTables(env).catch(() => {});
  const now = Date.now();
  const rows = await env.DB.prepare(
    "SELECT c.*, w.url AS webhook_url FROM mcp_connections c LEFT JOIN mcp_webhooks w ON w.connection_id = c.id WHERE c.user_id = ? ORDER BY c.created_at DESC"
  ).bind(userId).all().catch(() =>
    env.DB.prepare("SELECT * FROM mcp_connections WHERE user_id = ? ORDER BY created_at DESC").bind(userId).all());
  const out = (rows.results || []).map((r) => connectionView(r, now));
  const legacy = await env.DB.prepare(
    "SELECT device_id, device_name, created_at, last_seen_at FROM sessions WHERE user_id = ? AND platform = 'mcp' ORDER BY created_at DESC"
  ).bind(userId).all();
  for (const s of legacy.results || []) {
    out.push({
      id: `${LEGACY_PREFIX}${s.device_id}`, label: s.device_name || "MCP connector", kind: "legacy",
      clientId: null, bookId: legacyBookId(s.device_id), scopes: [...MCP_SCOPES],
      createdAt: s.created_at, lastUsedAt: s.last_seen_at || null, expiresAt: null, revokedAt: null, status: "active",
    });
  }
  return out.sort((a, b) => b.createdAt - a.createdAt);
}

export async function revokeConnection(env, userId, id) {
  await ensureOauthTables(env);
  if (String(id).startsWith(LEGACY_PREFIX)) {
    const deviceId = String(id).slice(LEGACY_PREFIX.length);
    const r = await env.DB.prepare("DELETE FROM sessions WHERE user_id = ? AND device_id = ? AND platform = 'mcp'")
      .bind(userId, deviceId).run();
    return (r.meta?.changes ?? 0) > 0;
  }
  const r = await env.DB.prepare(
    "UPDATE mcp_connections SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL"
  ).bind(Date.now(), id, userId).run();
  return (r.meta?.changes ?? 0) > 0;
}

/** 老板侧连接管理路由（调用方已挡掉 platform=mcp 会话）。不匹配返回 null。 */
export async function handleConnectionRoutes(request, env, path, session) {
  if (path === "/v1/mcp/connections" && request.method === "GET") {
    return json({ ok: true, connections: await listConnections(env, session.user_id) });
  }
  const del = path.match(/^\/v1\/mcp\/connections\/(.+)$/);
  if (del && request.method === "DELETE") {
    const ok = await revokeConnection(env, session.user_id, decodeURIComponent(del[1]));
    return ok ? json({ ok: true, revoked: true }) : json({ error: "connection not found or already revoked", code: "CONNECTION_NOT_FOUND" }, 404);
  }
  if (path === "/v1/mcp/audit" && request.method === "GET") {
    await ensureOauthTables(env);
    const limit = Math.min(200, Math.max(1, Number(new URL(request.url).searchParams.get("limit") || 50) || 50));
    const rows = await env.DB.prepare(
      "SELECT connection_id, client_label, book_id, method, tool_name, outcome, created_at FROM mcp_audit_log WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?"
    ).bind(session.user_id, limit).all();
    return json({
      ok: true,
      audit: (rows.results || []).map((r) => ({
        connectionId: r.connection_id, clientLabel: r.client_label, bookId: r.book_id,
        method: r.method, tool: r.tool_name || null, outcome: r.outcome, at: r.created_at,
      })),
    });
  }
  return null;
}

// ------------------------------------------------------------------ /mcp 鉴权、限速、审计

/**
 * 解析 /mcp 调用者。返回 { principal } 或 { response }（401 带 resource_metadata 发现头；
 * 老板 session 明确 403——它权限太大，只能走 OAuth/静态 scoped token）。
 */
export async function authenticateMcpPrincipal(request, env) {
  await ensureOauthTables(env);
  const auth = request.headers.get("Authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const unauthorized = (message) => ({
    response: new Response(JSON.stringify({ error: message, code: "UNAUTHORIZED" }), {
      status: 401,
      headers: { "Content-Type": "application/json", "WWW-Authenticate": wwwAuthenticate(request), "Access-Control-Allow-Origin": "*" },
    }),
  });
  if (!token) return unauthorized("Unauthorized: connect via OAuth (see resource_metadata) or send a scoped MCP token");
  const now = Date.now();
  const conn = await env.DB.prepare("SELECT * FROM mcp_connections WHERE token_hash = ?")
    .bind(await sha256Hex(token)).first();
  if (conn) {
    if (conn.revoked_at) return unauthorized("This connection has been revoked by the owner. Reconnect to get a new token.");
    if (conn.expires_at && conn.expires_at < now) return unauthorized("This token has expired. Reconnect (OAuth refresh or a new token) to continue.");
    if (!conn.last_used_at || now - conn.last_used_at > 60 * 1000) {
      await env.DB.prepare("UPDATE mcp_connections SET last_used_at = ? WHERE id = ?").bind(now, conn.id).run();
    }
    return {
      principal: {
        user_id: conn.user_id, email: conn.email, book_id: conn.book_id, scopes: parseScopes(conn.scopes),
        label: conn.label, connection_id: conn.id, kind: conn.kind, client_id: conn.client_id,
        device_id: conn.id, device_name: conn.label, platform: "mcp",
      },
    };
  }
  const session = await authenticate(request, env);
  if (!session) return unauthorized("Unauthorized: connect via OAuth (see resource_metadata) or send a scoped MCP token");
  if (session.platform !== "mcp") {
    return {
      response: new Response(JSON.stringify({
        error: "The owner sign-in session cannot call /mcp directly. Connect the AI app via OAuth, or issue a scoped MCP token in OpenBizBooks Settings.",
        code: "OWNER_SESSION_NOT_ALLOWED",
        recoveryHint: "Use OAuth discovery (resource_metadata in WWW-Authenticate) or Settings → External AI connections → static token (advanced).",
      }), {
        status: 403,
        headers: { "Content-Type": "application/json", "WWW-Authenticate": wwwAuthenticate(request), "Access-Control-Allow-Origin": "*" },
      }),
    };
  }
  // 旧版静态令牌（sessions 表）：read+propose、绑账本照旧，进连接列表可撤销。
  return {
    principal: {
      user_id: session.user_id, email: session.email, book_id: legacyBookId(session.device_id),
      scopes: [...MCP_SCOPES], label: session.device_name || "MCP connector",
      connection_id: `${LEGACY_PREFIX}${session.device_id}`, kind: "legacy", client_id: null,
      device_id: session.device_id, device_name: session.device_name, platform: "mcp",
    },
  };
}

/** 这个 Bearer 是不是外部 AI 连接 token（OAuth/静态）？是的话非 /mcp 路由回 403 而非 401（D-312 口径）。 */
export async function isMcpConnectionToken(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!token) return false;
  await ensureOauthTables(env);
  const row = await env.DB.prepare("SELECT id FROM mcp_connections WHERE token_hash = ?")
    .bind(await sha256Hex(token)).first();
  return !!row;
}

export async function mcpRateLimited(env, principal) {
  const limit = Number(env.MCP_RATE_LIMIT_PER_MIN || DEFAULT_RATE_LIMIT_PER_MIN);
  if (!limit || limit < 0) return false;
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM mcp_audit_log WHERE connection_id = ? AND created_at > ? AND outcome != 'rate_limited'"
  ).bind(principal.connection_id, Date.now() - 60 * 1000).first();
  return (row?.n ?? 0) >= limit;
}

/** 审计只记谁/何时/方法/工具/结果，绝不记参数（金额、备注等敏感内容不进日志）。 */
export async function auditMcp(env, principal, method, toolName, outcome) {
  try {
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO mcp_audit_log (id, user_id, connection_id, client_label, book_id, method, tool_name, outcome, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(`aud_${randomHex(8)}`, principal.user_id, principal.connection_id, principal.label || "",
      principal.book_id || "", String(method || "").slice(0, 40), String(toolName || "").slice(0, 80), outcome, now).run();
    if (Math.random() < 0.01) {
      await env.DB.prepare("DELETE FROM mcp_audit_log WHERE created_at < ?").bind(now - AUDIT_KEEP_MS).run();
    }
  } catch { /* 审计失败不挡业务 */ }
}
