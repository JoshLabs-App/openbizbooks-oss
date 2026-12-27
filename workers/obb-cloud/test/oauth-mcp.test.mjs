// P0-3 验收集成：只读 token 调写工具被拒、撤销后立即失效、过期 token 被拒、
// 限速、审计落表、OAuth token 端到端调 /mcp（经 worker 顶层路由）。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../src/index.js";
import { ObbKernel } from "../kernel/obb-kernel.mjs";
import { createLocalD1, createLocalR2, loadSchema } from "./local-env.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const wasm = new WebAssembly.Module(fs.readFileSync(path.join(here, "../kernel/obb_core.wasm")));
const capsules = JSON.parse(fs.readFileSync(path.join(here, "../kernel/capsules.json"), "utf8"));
const NOW = "2026-11-21T12:00:00.000Z";

function makeEnv(extra = {}) {
  return { DB: createLocalD1(loadSchema(here)), BOOKS: createLocalR2(), DEV_MODE: "1", OBB_WASM: wasm, OBB_CAPSULES: capsules, ...extra };
}
async function req(env, method, url, { token, body, raw, form, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let payload = raw;
  if (form) { h["Content-Type"] = "application/x-www-form-urlencoded"; payload = new URLSearchParams(form).toString(); }
  else if (body !== undefined) { h["Content-Type"] = "application/json"; payload = JSON.stringify(body); }
  const res = await worker.fetch(new Request(`https://cloud.openbizbooks.local${url}`, { method, headers: h, body: payload }), env);
  const ct = res.headers.get("Content-Type") || "";
  const data = ct.includes("json") ? await res.json() : await res.text();
  return { status: res.status, data, headers: res.headers };
}
const mcp = async (env, token, method, params, id = 1) =>
  req(env, "POST", "/mcp", { token, body: { jsonrpc: "2.0", id, method, params } });

async function setup(env) {
  const code = (await req(env, "POST", "/v1/auth/request-code", { body: { email: "owner@example.com" } })).data.devCode;
  const token = (await req(env, "POST", "/v1/auth/verify-code", {
    body: { email: "owner@example.com", code, deviceId: "phone", deviceName: "Phone", platform: "web" },
  })).data.token;
  const k = await ObbKernel.load(wasm, { dbPath: `oauth-mcp-${Math.random()}.sqlite` });
  k.call("book.create", { bookId: "default", name: "Cloud Co", country: "CA", region: "ON", currency: "CAD", taxRegistered: true, openingBankCents: 300000, now: NOW });
  const slice = Uint8Array.from(Buffer.from(k.call("backup.bookSlice", { bookId: "default" }).bytesBase64, "base64"));
  assert.equal((await req(env, "PUT", "/v1/books/default/db", { token, raw: slice, headers: { "X-OBB-Backup-Scope": "book" } })).status, 200);
  return token;
}

test("只读 token：tools/list 无写工具、调写工具被拒、读正常；仅提议 token 反之", async () => {
  const env = makeEnv();
  const token = await setup(env);
  const readOnly = (await req(env, "POST", "/v1/mcp/tokens", {
    token, body: { label: "ReadOnly AI", bookId: "default", scopes: ["read"], expiresInDays: 30 },
  })).data;
  assert.deepEqual(readOnly.scopes, ["read"]);
  assert.ok(readOnly.expiresAt > Date.now());
  const list = await mcp(env, readOnly.token, "tools/list", {});
  const names = list.data.result.tools.map((t) => t.name);
  assert.ok(names.includes("get_system_manifest"));
  assert.ok(!names.includes("propose_expense"));
  assert.deepEqual(list.data.result._scopes, ["read"]);
  const write = await mcp(env, readOnly.token, "tools/call", {
    name: "propose_expense", arguments: { idempotency_key: "ro-1", amount: "10.00", merchant: "Staples", expense_account: "8810" },
  });
  assert.equal(write.data.result.isError, true);
  assert.equal(write.data.result.structuredContent.error.code, "INSUFFICIENT_SCOPE");
  const inbox = await req(env, "GET", "/v1/books/default/mcp-inbox", { token });
  assert.equal(inbox.data.items.length, 0); // 被拒的写没有排队
  const read = await mcp(env, readOnly.token, "tools/call", { name: "get_system_manifest", arguments: {} });
  assert.ok(!read.data.result.isError);

  const proposeOnly = (await req(env, "POST", "/v1/mcp/tokens", {
    token, body: { label: "Propose AI", bookId: "default", scopes: ["propose"] },
  })).data.token;
  const deniedRead = await mcp(env, proposeOnly, "tools/call", { name: "get_system_manifest", arguments: {} });
  assert.equal(deniedRead.data.result.structuredContent.error.code, "INSUFFICIENT_SCOPE");
  const queued = await mcp(env, proposeOnly, "tools/call", {
    name: "propose_expense", arguments: { idempotency_key: "po-1", amount: "10.00", merchant: "Staples", expense_account: "8810" },
  });
  assert.equal(queued.data.result.structuredContent.queued, true);
  const status = await mcp(env, proposeOnly, "tools/call", { name: "get_proposal_status", arguments: { idempotency_key: "po-1" } });
  assert.ok(!status.data.result.isError);
});

test("撤销后立即失效；过期 token 被拒；审计记录 scope_denied 与成功调用", async () => {
  const env = makeEnv();
  const token = await setup(env);
  const issued = (await req(env, "POST", "/v1/mcp/tokens", {
    token, body: { label: "Claude", bookId: "default", scopes: ["read"] },
  })).data;
  assert.ok(!(await mcp(env, issued.token, "tools/call", { name: "get_system_manifest", arguments: {} })).data.result.isError);
  await mcp(env, issued.token, "tools/call", { name: "propose_expense", arguments: { idempotency_key: "x-1", amount: "1.00", merchant: "A", expense_account: "8810" } });
  const conns = (await req(env, "GET", "/v1/mcp/connections", { token })).data.connections;
  assert.equal(conns.length, 1);
  assert.equal(conns[0].label, "Claude");
  assert.equal((await req(env, "DELETE", `/v1/mcp/connections/${issued.connectionId}`, { token })).status, 200);
  const after = await mcp(env, issued.token, "tools/call", { name: "get_system_manifest", arguments: {} });
  assert.equal(after.status, 401);
  assert.match(after.headers.get("WWW-Authenticate"), /resource_metadata=/);
  const audit = (await req(env, "GET", "/v1/mcp/audit", { token })).data.audit;
  assert.ok(audit.some((a) => a.tool === "propose_expense" && a.outcome === "scope_denied"));
  assert.ok(audit.some((a) => a.tool === "get_system_manifest" && a.outcome === "ok"));

  const expiring = (await req(env, "POST", "/v1/mcp/tokens", {
    token, body: { label: "Short", bookId: "default", scopes: ["read"], expiresInDays: 1 },
  })).data;
  await env.DB.prepare("UPDATE mcp_connections SET expires_at = ? WHERE id = ?").bind(Date.now() - 1000, expiring.connectionId).run();
  const expired = await mcp(env, expiring.token, "ping", {});
  assert.equal(expired.status, 401);
  assert.match(expired.data.error, /expired/);
});

test("MCP 限速：超过每分钟上限回 RATE_LIMITED，审计记 rate_limited", async () => {
  const env = makeEnv({ MCP_RATE_LIMIT_PER_MIN: "2" });
  const token = await setup(env);
  const t = (await req(env, "POST", "/v1/mcp/tokens", { token, body: { label: "Fast AI", bookId: "default" } })).data.token;
  assert.ok((await mcp(env, t, "ping", {})).data.result !== undefined);
  assert.ok((await mcp(env, t, "ping", {})).data.result !== undefined);
  const third = await mcp(env, t, "ping", {});
  assert.equal(third.data.error.code, -32029);
  assert.match(third.data.error.message, /RATE_LIMITED/);
  const audit = (await req(env, "GET", "/v1/mcp/audit", { token })).data.audit;
  assert.ok(audit.some((a) => a.outcome === "rate_limited"));
});

test("OAuth 端到端：metadata → 注册 → 授权批准 → token → /mcp 只读调用", async () => {
  const env = makeEnv();
  const token = await setup(env);
  const meta = await req(env, "GET", "/.well-known/oauth-protected-resource");
  assert.equal(meta.data.resource, "https://cloud.openbizbooks.local/mcp");
  const client = (await req(env, "POST", "/oauth/register", {
    body: { client_name: "ChatGPT", redirect_uris: ["https://chatgpt.com/connector/oauth/callback"], token_endpoint_auth_method: "none" },
  })).data;
  const verifier = "e2e-verifier-" + "y".repeat(40);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const signIn = (await req(env, "POST", "/v1/auth/request-code", { body: { email: "owner@example.com" } })).data;
  await req(env, "POST", "/v1/auth/link-confirm", { body: { token: signIn.devLinkToken, pick: signIn.pick } });
  const login = await req(env, "POST", "/oauth/authorize/login", { body: { email: "owner@example.com", pendingId: signIn.pendingId } });
  assert.equal(login.status, 200);
  const approve = await req(env, "POST", "/oauth/authorize/approve", {
    body: {
      loginToken: login.data.loginToken, client_id: client.client_id,
      redirect_uri: "https://chatgpt.com/connector/oauth/callback", scope: "read", state: "s1",
      code_challenge: challenge, code_challenge_method: "S256",
      resource: "https://cloud.openbizbooks.local/mcp", bookId: "default",
    },
  });
  assert.equal(approve.status, 200, JSON.stringify(approve.data));
  const code = new URL(approve.data.redirect).searchParams.get("code");
  const tok = await req(env, "POST", "/oauth/token", {
    form: {
      grant_type: "authorization_code", code, client_id: client.client_id,
      redirect_uri: "https://chatgpt.com/connector/oauth/callback", code_verifier: verifier,
    },
  });
  assert.equal(tok.status, 200, JSON.stringify(tok.data));
  const man = await mcp(env, tok.data.access_token, "tools/call", { name: "get_system_manifest", arguments: {} });
  assert.ok(!man.data.result.isError, JSON.stringify(man.data));
  const write = await mcp(env, tok.data.access_token, "tools/call", {
    name: "propose_expense", arguments: { idempotency_key: "e2e-1", amount: "9.99", merchant: "Staples", expense_account: "8810" },
  });
  assert.equal(write.data.result.structuredContent.error.code, "INSUFFICIENT_SCOPE");
  const conns = (await req(env, "GET", "/v1/mcp/connections", { token })).data.connections;
  assert.equal(conns[0].kind, "oauth");
  assert.equal(conns[0].label, "ChatGPT");
});
