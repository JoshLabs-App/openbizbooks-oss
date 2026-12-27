// P0-3 OAuth 2.1 + scoped 连接：metadata 发现、动态注册、PKCE 授权全流程、
// refresh 轮换、撤销/过期立即失效、静态 token scope/过期、连接列表、审计与限速。
// 本文件不依赖 WASM 内核（协议层）；/mcp 工具级 scope 集成在 oauth-mcp.test.mjs。
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  auditMcp, authenticateMcpPrincipal, handleConnectionRoutes, handleOauthPublicRoutes,
  issueStaticToken, listConnections, mcpRateLimited, parseScopes, validRedirectUri,
} from "../src/oauth.js";
import { handlePublicAuthRoutes } from "../src/auth.js";
import { sha256Hex } from "../src/http.js";
import { createLocalD1, createLocalR2, loadSchema } from "./local-env.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ORIGIN = "https://cloud.openbizbooks.local";

function makeEnv(extra = {}) {
  return { DB: createLocalD1(loadSchema(here)), BOOKS: createLocalR2(), DEV_MODE: "1", ...extra };
}
async function req(env, method, url, { token, body, form, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (form) { h["Content-Type"] = "application/x-www-form-urlencoded"; payload = new URLSearchParams(form).toString(); }
  else if (body !== undefined) { h["Content-Type"] = "application/json"; payload = JSON.stringify(body); }
  const request = new Request(`${ORIGIN}${url}`, { method, headers: h, body: payload });
  const pathName = new URL(request.url).pathname;
  const res = (await handleOauthPublicRoutes(request, env, pathName))
    || (await handlePublicAuthRoutes(request, env, pathName));
  assert.ok(res, `no route for ${method} ${url}`);
  const ct = res.headers.get("Content-Type") || "";
  const data = ct.includes("json") ? await res.json() : await res.text();
  return { status: res.status, data, headers: res.headers };
}
async function pkce() {
  const verifier = "test-verifier-" + "x".repeat(40);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return { verifier, challenge };
}
async function seedUserBook(env) {
  const code = (await req(env, "POST", "/v1/auth/request-code", { body: { email: "owner@example.com" } })).data.devCode;
  const login = await req(env, "POST", "/v1/auth/verify-code", {
    body: { email: "owner@example.com", code, deviceId: "phone", deviceName: "Phone", platform: "web" },
  });
  assert.equal(login.status, 200);
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO books (user_id, book_id, name, country, currency, head_seq, snapshot_seq, updated_at) VALUES (?, 'default', 'Cloud Co', 'CA', 'CAD', 0, 0, ?)"
  ).bind(login.data.userId, now).run();
  return { ownerToken: login.data.token, userId: login.data.userId, email: "owner@example.com" };
}
async function registerClient(env, redirect = "https://claude.ai/api/mcp/auth_callback") {
  const r = await req(env, "POST", "/oauth/register", {
    body: { client_name: "Claude", redirect_uris: [redirect], grant_types: ["authorization_code", "refresh_token"], token_endpoint_auth_method: "none" },
  });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data;
}
/** 走完授权：邮箱验证码登录授权页 → 批准 → 拿 code。返回 {code, client, verifier, redirect} */
async function authorize(env, { scope = "read propose", bookId = "default" } = {}) {
  const client = await registerClient(env);
  const { verifier, challenge } = await pkce();
  const redirect = client.redirect_uris[0];
  const page = await req(env, "GET",
    `/oauth/authorize?response_type=code&client_id=${client.client_id}&redirect_uri=${encodeURIComponent(redirect)}&scope=${encodeURIComponent(scope)}&state=st-1&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent(`${ORIGIN}/mcp`)}`);
  assert.equal(page.status, 200);
  assert.match(page.data, /Claude/);
  assert.match(page.data, /claude\.ai/);
  const signIn = (await req(env, "POST", "/v1/auth/request-code", { body: { email: "owner@example.com" } })).data;
  await req(env, "POST", "/v1/auth/link-confirm", { body: { token: signIn.devLinkToken, pick: signIn.pick } });
  const login = await req(env, "POST", "/oauth/authorize/login", { body: { email: "owner@example.com", pendingId: signIn.pendingId } });
  assert.equal(login.status, 200, JSON.stringify(login.data));
  assert.deepEqual(login.data.books.map((b) => b.bookId), ["default"]);
  const approve = await req(env, "POST", "/oauth/authorize/approve", {
    body: {
      loginToken: login.data.loginToken, client_id: client.client_id, redirect_uri: redirect,
      scope, state: "st-1", code_challenge: challenge, code_challenge_method: "S256",
      resource: `${ORIGIN}/mcp`, bookId,
    },
  });
  assert.equal(approve.status, 200, JSON.stringify(approve.data));
  const url = new URL(approve.data.redirect);
  assert.equal(url.searchParams.get("state"), "st-1");
  return { code: url.searchParams.get("code"), client, verifier, redirect };
}

test("metadata：protected-resource 与 authorization-server 可发现", async () => {
  const env = makeEnv();
  const pr = await req(env, "GET", "/.well-known/oauth-protected-resource");
  assert.equal(pr.data.resource, `${ORIGIN}/mcp`);
  assert.deepEqual(pr.data.authorization_servers, [ORIGIN]);
  assert.deepEqual(pr.data.scopes_supported, ["read", "propose", "offline_access"]);
  const pr2 = await req(env, "GET", "/.well-known/oauth-protected-resource/mcp");
  assert.equal(pr2.data.resource, `${ORIGIN}/mcp`);
  const as = await req(env, "GET", "/.well-known/oauth-authorization-server");
  assert.equal(as.data.issuer, ORIGIN);
  assert.equal(as.data.authorization_endpoint, `${ORIGIN}/oauth/authorize`);
  assert.equal(as.data.token_endpoint, `${ORIGIN}/oauth/token`);
  assert.equal(as.data.registration_endpoint, `${ORIGIN}/oauth/register`);
  assert.deepEqual(as.data.code_challenge_methods_supported, ["S256"]);
  assert.deepEqual(as.data.grant_types_supported, ["authorization_code", "refresh_token"]);
});

test("动态注册：合法 https/loopback/原生 scheme 放行，危险 redirect 拒绝", async () => {
  const env = makeEnv();
  assert.equal(validRedirectUri("https://chatgpt.com/connector/oauth/callback"), true);
  assert.equal(validRedirectUri("http://127.0.0.1:8765/callback"), true);
  assert.equal(validRedirectUri("http://localhost:3000/cb"), true);
  assert.equal(validRedirectUri("com.example.app:/oauth"), true);
  assert.equal(validRedirectUri("http://evil.example.com/cb"), false);
  assert.equal(validRedirectUri("https://example.com/cb#frag"), false);
  assert.equal(validRedirectUri("javascript:alert(1)"), false);
  const bad = await req(env, "POST", "/oauth/register", { body: { client_name: "X", redirect_uris: ["http://evil.example.com/cb"] } });
  assert.equal(bad.status, 400);
  assert.equal(bad.data.error, "invalid_redirect_uri");
  const secret = await req(env, "POST", "/oauth/register", {
    body: { client_name: "X", redirect_uris: ["https://example.com/cb"], token_endpoint_auth_method: "client_secret_post" },
  });
  assert.equal(secret.status, 400);
});

test("授权页防钓鱼与严格校验：未知客户端/redirect 不符不回跳，缺 PKCE 回跳报错", async () => {
  const env = makeEnv();
  await seedUserBook(env);
  const client = await registerClient(env);
  const unknown = await req(env, "GET", "/oauth/authorize?response_type=code&client_id=nope&redirect_uri=https://evil.example.com/cb&code_challenge=x&code_challenge_method=S256");
  assert.equal(unknown.status, 400);
  assert.match(unknown.data, /未知的客户端/);
  const mismatch = await req(env, "GET",
    `/oauth/authorize?response_type=code&client_id=${client.client_id}&redirect_uri=${encodeURIComponent("https://evil.example.com/cb")}&code_challenge=x&code_challenge_method=S256`);
  assert.equal(mismatch.status, 400);
  assert.match(mismatch.data, /不一致/);
  const noPkce = await fetchAuthorize(env, client, "");
  assert.equal(noPkce.status, 302);
  assert.match(noPkce.headers.get("Location"), /error=invalid_request/);
  const badScope = await fetchAuthorize(env, client, "&scope=admin");
  assert.match(badScope.headers.get("Location"), /error=invalid_scope/);
  const page = await fetchAuthorize(env, client, "&scope=read");
  const html = await page.text();
  assert.match(html, /只有当你刚刚在/);
  assert.match(html, /只读查账/);
  assert.doesNotMatch(html, /id="scope-propose"/); // 只请求 read 时不出现 propose 选项
  assert.equal(page.headers.get("X-Frame-Options"), "DENY");
});
async function fetchAuthorize(env, client, extra) {
  const { challenge } = await pkce();
  const url = `/oauth/authorize?response_type=code&client_id=${client.client_id}&redirect_uri=${encodeURIComponent(client.redirect_uris[0])}&code_challenge=${challenge}&code_challenge_method=S256${extra}`;
  if (extra === "") {
    return handleOauthPublicRoutes(new Request(`${ORIGIN}/oauth/authorize?response_type=code&client_id=${client.client_id}&redirect_uri=${encodeURIComponent(client.redirect_uris[0])}`), env, "/oauth/authorize");
  }
  return handleOauthPublicRoutes(new Request(`${ORIGIN}${url}`), env, "/oauth/authorize");
}

test("OAuth 全流程：code+PKCE 换 token、单次使用、refresh 轮换、撤销立即失效", async () => {
  const env = makeEnv();
  const { userId } = await seedUserBook(env);
  const { code, client, verifier, redirect } = await authorize(env, { scope: "read" });
  const wrongVerifier = await req(env, "POST", "/oauth/token", {
    form: { grant_type: "authorization_code", code, client_id: client.client_id, redirect_uri: redirect, code_verifier: "wrong-verifier-wrong-verifier-wrong-1" },
  });
  assert.equal(wrongVerifier.data.error, "invalid_grant");
  const tok = await req(env, "POST", "/oauth/token", {
    form: { grant_type: "authorization_code", code, client_id: client.client_id, redirect_uri: redirect, code_verifier: verifier },
  });
  assert.equal(tok.status, 200, JSON.stringify(tok.data));
  assert.equal(tok.data.token_type, "Bearer");
  assert.equal(tok.data.scope, "read");
  assert.ok(tok.data.expires_in > 0 && tok.data.refresh_token);
  const reuse = await req(env, "POST", "/oauth/token", {
    form: { grant_type: "authorization_code", code, client_id: client.client_id, redirect_uri: redirect, code_verifier: verifier },
  });
  assert.equal(reuse.data.error, "invalid_grant"); // code 单次使用

  const mcpReq = (token) => new Request(`${ORIGIN}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
  const principal = (await authenticateMcpPrincipal(mcpReq(tok.data.access_token), env)).principal;
  assert.deepEqual(principal.scopes, ["read"]);
  assert.equal(principal.book_id, "default");
  assert.equal(principal.kind, "oauth");

  // refresh 轮换：旧 refresh 立即失效，新 access 可用；扩 scope 被拒
  const widen = await req(env, "POST", "/oauth/token", {
    form: { grant_type: "refresh_token", refresh_token: tok.data.refresh_token, client_id: client.client_id, scope: "read propose" },
  });
  assert.equal(widen.data.error, "invalid_scope");
  const refreshed = await req(env, "POST", "/oauth/token", {
    form: { grant_type: "refresh_token", refresh_token: tok.data.refresh_token, client_id: client.client_id },
  });
  assert.equal(refreshed.status, 200);
  assert.notEqual(refreshed.data.access_token, tok.data.access_token);
  const oldRefresh = await req(env, "POST", "/oauth/token", {
    form: { grant_type: "refresh_token", refresh_token: tok.data.refresh_token, client_id: client.client_id },
  });
  assert.equal(oldRefresh.data.error, "invalid_grant");
  assert.ok((await authenticateMcpPrincipal(mcpReq(refreshed.data.access_token), env)).principal);
  assert.equal((await authenticateMcpPrincipal(mcpReq(tok.data.access_token), env)).response.status, 401);

  // 连接列表可见 + 撤销后立即失效（access 与 refresh 都死）
  const conns = await listConnections(env, userId);
  assert.equal(conns.length, 1);
  assert.equal(conns[0].kind, "oauth");
  assert.equal(conns[0].status, "active");
  const revoke = await req(env, "POST", "/oauth/revoke", { form: { token: refreshed.data.refresh_token, client_id: client.client_id } });
  assert.equal(revoke.status, 200);
  assert.equal((await authenticateMcpPrincipal(mcpReq(refreshed.data.access_token), env)).response.status, 401);
  const deadRefresh = await req(env, "POST", "/oauth/token", {
    form: { grant_type: "refresh_token", refresh_token: refreshed.data.refresh_token, client_id: client.client_id },
  });
  assert.equal(deadRefresh.data.error, "invalid_grant");
  assert.equal((await listConnections(env, userId))[0].status, "revoked");
});

test("静态 token：scope/过期治理，过期与撤销都被拒，哈希存储", async () => {
  const env = makeEnv();
  const { userId, email } = await seedUserBook(env);
  const session = { user_id: userId, email };
  const issued = await issueStaticToken(env, session, { label: "Cursor", bookId: "default", scopes: ["read"], expiresInDays: 30 });
  const row = await env.DB.prepare("SELECT token_hash FROM mcp_connections WHERE id = ?").bind(issued.connectionId).first();
  assert.equal(row.token_hash, await sha256Hex(issued.token));
  assert.notEqual(row.token_hash, issued.token);
  const mcpReq = (token) => new Request(`${ORIGIN}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
  const principal = (await authenticateMcpPrincipal(mcpReq(issued.token), env)).principal;
  assert.deepEqual(principal.scopes, ["read"]);
  // 过期
  await env.DB.prepare("UPDATE mcp_connections SET expires_at = ? WHERE id = ?").bind(Date.now() - 1000, issued.connectionId).run();
  const expired = await authenticateMcpPrincipal(mcpReq(issued.token), env);
  assert.equal(expired.response.status, 401);
  assert.match((await expired.response.json()).error, /expired/);
  assert.equal((await listConnections(env, userId))[0].status, "expired");
  // 撤销（连接管理 API）
  const issued2 = await issueStaticToken(env, session, { label: "Cursor 2", bookId: "default", scopes: ["read", "propose"], expiresInDays: null });
  const del = await handleConnectionRoutes(
    new Request(`${ORIGIN}/v1/mcp/connections/${issued2.connectionId}`, { method: "DELETE" }),
    env, `/v1/mcp/connections/${issued2.connectionId}`, session);
  assert.equal(del.status, 200);
  assert.equal((await authenticateMcpPrincipal(mcpReq(issued2.token), env)).response.status, 401);
  assert.deepEqual(parseScopes("read admin"), null);
  assert.deepEqual(parseScopes("read propose offline_access"), ["read", "propose"]);
  assert.deepEqual(parseScopes("", { defaultAll: true }), ["read", "propose"]);
});

test("老板 session 不能调 /mcp；旧版 mcp 令牌兼容且可撤销；401 带发现头", async () => {
  const env = makeEnv();
  const { ownerToken, userId, email } = await seedUserBook(env);
  const mcpReq = (token) => new Request(`${ORIGIN}/mcp`, { method: "POST", headers: token ? { Authorization: `Bearer ${token}` } : {} });
  const owner = await authenticateMcpPrincipal(mcpReq(ownerToken), env);
  assert.equal(owner.response.status, 403);
  assert.equal((await owner.response.json()).code, "OWNER_SESSION_NOT_ALLOWED");
  const anon = await authenticateMcpPrincipal(mcpReq(null), env);
  assert.equal(anon.response.status, 401);
  assert.match(anon.response.headers.get("WWW-Authenticate"), /resource_metadata="https:\/\/cloud\.openbizbooks\.local\/\.well-known\/oauth-protected-resource"/);
  // 旧版令牌：sessions platform=mcp，device_id 编账本
  const legacyToken = "jm_legacytesttoken";
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO sessions (token_hash, user_id, email, device_id, device_name, platform, created_at, last_seen_at) VALUES (?, ?, ?, 'mcp_abc123~default', 'Claude 旧版', 'mcp', ?, ?)"
  ).bind(await sha256Hex(legacyToken), userId, email, now, now).run();
  const legacy = (await authenticateMcpPrincipal(mcpReq(legacyToken), env)).principal;
  assert.equal(legacy.kind, "legacy");
  assert.equal(legacy.book_id, "default");
  assert.deepEqual(legacy.scopes, ["read", "propose"]);
  const conns = await listConnections(env, userId);
  assert.equal(conns[0].kind, "legacy");
  const del = await handleConnectionRoutes(
    new Request(`${ORIGIN}/v1/mcp/connections/${encodeURIComponent(conns[0].id)}`, { method: "DELETE" }),
    env, `/v1/mcp/connections/${encodeURIComponent(conns[0].id)}`, { user_id: userId, email });
  assert.equal(del.status, 200);
  assert.equal((await authenticateMcpPrincipal(mcpReq(legacyToken), env)).response.status, 401);
});

test("审计日志只记谁/何时/工具/结果；限速按连接计数", async () => {
  const env = makeEnv({ MCP_RATE_LIMIT_PER_MIN: "3" });
  const { userId, email } = await seedUserBook(env);
  const issued = await issueStaticToken(env, { user_id: userId, email }, { label: "Claude", bookId: "default", scopes: ["read"], expiresInDays: 90 });
  const principal = (await authenticateMcpPrincipal(
    new Request(`${ORIGIN}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${issued.token}` } }), env)).principal;
  assert.equal(await mcpRateLimited(env, principal), false);
  await auditMcp(env, principal, "tools/call", "get_system_manifest", "ok");
  await auditMcp(env, principal, "tools/call", "propose_expense", "scope_denied");
  await auditMcp(env, principal, "tools/list", "", "ok");
  assert.equal(await mcpRateLimited(env, principal), true);
  const res = await handleConnectionRoutes(
    new Request(`${ORIGIN}/v1/mcp/audit?limit=10`), env, "/v1/mcp/audit", { user_id: userId, email });
  const { audit } = await res.json();
  assert.equal(audit.length, 3);
  assert.equal(audit[1].tool, "propose_expense");
  assert.equal(audit[1].outcome, "scope_denied");
  assert.ok(!JSON.stringify(audit).includes("amount")); // 不记参数
});
