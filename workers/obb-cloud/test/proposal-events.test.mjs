// P0-4 实时回执与推送：排队立即返回 proposalId、批准/拒绝立即回写（不等备份）、
// Webhook 签名+重试、老板邮件提醒深链+合并窗口、跨账本 inbox、SSE 通知流、Web Push 加密往返。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../src/index.js";
import { ObbKernel } from "../kernel/obb-kernel.mjs";
import { createLocalD1, createLocalR2, loadSchema } from "./local-env.mjs";
import { b64url, b64urlDecode, encryptPushPayload, processDueWebhookDeliveries, validWebhookUrl } from "../src/proposal_events.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const wasm = new WebAssembly.Module(fs.readFileSync(path.join(here, "../kernel/obb_core.wasm")));
const capsules = JSON.parse(fs.readFileSync(path.join(here, "../kernel/capsules.json"), "utf8"));
const OWNER = { type: "in_app_owner", actor_id: "phone" };
const NOW = "2026-11-21T12:00:00.000Z";

const makeEnv = (extra = {}) => ({
  DB: createLocalD1(loadSchema(here)), BOOKS: createLocalR2(), DEV_MODE: "1",
  OBB_WASM: wasm, OBB_CAPSULES: capsules, ...extra,
});

async function req(env, method, url, { token, body, raw, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await worker.fetch(new Request(`https://cloud.openbizbooks.local${url}`, {
    method, headers: h, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
  }), env);
  const ct = res.headers.get("Content-Type") || "";
  return { status: res.status, res, data: ct.includes("json") ? await res.json() : await res.text() };
}
async function login(env, email = "owner@example.com") {
  const code = (await req(env, "POST", "/v1/auth/request-code", { body: { email } })).data.devCode;
  return (await req(env, "POST", "/v1/auth/verify-code", {
    body: { email, code, deviceId: "phone", deviceName: "Phone", platform: "web" },
  })).data.token;
}
async function deviceKernel(books = ["default"]) {
  const k = await ObbKernel.load(wasm, { dbPath: `device-${Math.random()}.sqlite` });
  const tool = (bookId, name, args, caller = OWNER) =>
    k.call("tools.call", { bookId, name, arguments: args, callerOrigin: caller, capsules, now: NOW });
  for (const bookId of books) {
    k.call("book.create", { bookId, name: `Book ${bookId}`, country: "CA", region: "ON", currency: "CAD", taxRegistered: true, openingBankCents: 300000, now: NOW });
  }
  return { k, tool };
}
const mcp = async (env, token, name, args) =>
  (await req(env, "POST", "/mcp", { token, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } })).data.result;
const expense = (key) => ({ idempotency_key: key, amount: "20.00", merchant: "Shell", date: "2026-11-20" });

async function setup(extra = {}, books = ["default"]) {
  const env = makeEnv(extra);
  const token = await login(env);
  const { k, tool } = await deviceKernel(books);
  for (const bookId of books) {
    // 单账本切片备份：整库镜像也收（scope=all 兼容），这里直接传整库
    await req(env, "PUT", `/v1/books/${bookId}/db`, { token, raw: k.exportDb() });
  }
  const issued = (await req(env, "POST", "/v1/mcp/tokens", { token, body: { label: "Claude", bookId: books[0] } })).data;
  return { env, token, mcpToken: issued.token, connectionId: issued.connectionId, k, tool };
}

test("排队立即返回 proposalId；同 key 重试返回同一个 ID；按 ID 查状态", async () => {
  const { env, mcpToken } = await setup();
  const first = (await mcp(env, mcpToken, "propose_expense", expense("p-1"))).structuredContent;
  assert.equal(first.queued, true);
  assert.match(first.proposalId, /^mi_/);
  assert.equal(first.state, "queued_in_cloud");
  const again = (await mcp(env, mcpToken, "propose_expense", expense("p-1"))).structuredContent;
  assert.equal(again.deduplicated, true);
  assert.equal(again.proposalId, first.proposalId, "去重返回原 proposalId，不发新 ID");
  const byId = (await mcp(env, mcpToken, "get_proposal_status", { proposal_id: first.proposalId })).structuredContent;
  assert.equal(byId.state, "queued_in_cloud");
  assert.equal(byId.proposalId, first.proposalId);
  assert.equal(byId.bookId, "default");
});

test("批准/拒绝立即回写：出卡等老板 → 设备回报后立刻 approved/rejected，不等备份上传", async () => {
  const { env, token, mcpToken, tool } = await setup();
  const a = (await mcp(env, mcpToken, "propose_expense", expense("a-1"))).structuredContent;
  const b = (await mcp(env, mcpToken, "propose_expense", expense("b-1"))).structuredContent;
  const items = (await req(env, "GET", "/v1/mcp-inbox", { token })).data.items;
  assert.equal(items.length, 2);
  const staged = {};
  for (const item of items) {
    staged[item.id] = tool("default", item.tool, item.args, { type: "external_mcp", client_id: item.clientId });
  }
  await req(env, "POST", "/v1/mcp-inbox/ack", {
    token,
    body: { ids: items.map((i) => i.id), results: items.map((i) => ({ id: i.id, bookId: i.bookId, outcome: "staged", proposalId: staged[i.id].proposalId })) },
  });
  const waiting = (await mcp(env, mcpToken, "get_proposal_status", { proposal_id: a.proposalId })).structuredContent;
  assert.equal(waiting.state, "waiting_for_owner");
  assert.equal(waiting.kernelProposalId, staged[a.proposalId].proposalId);

  // 老板在设备上批准 a、拒绝 b，并立即回报（注意：没有上传新备份）
  const approved = tool("default", "resolve_proposal", { proposal_id: staged[a.proposalId].proposalId, decision: "approve" });
  tool("default", "resolve_proposal", { proposal_id: staged[b.proposalId].proposalId, decision: "reject", reason: "老板驳回" });
  const report = (await req(env, "POST", "/v1/mcp/proposal-resolutions", {
    token,
    body: {
      resolutions: [
        { bookId: "default", proposalId: staged[a.proposalId].proposalId, decision: "approved", resolvedEntityId: approved.proposal?.resolvedEntityId || null, resolvedAt: Date.now() },
        { bookId: "default", proposalId: staged[b.proposalId].proposalId, decision: "rejected", resolvedAt: Date.now() },
        { bookId: "default", proposalId: "local-bibi-card", decision: "approved" },
      ],
    },
  })).data;
  assert.deepEqual([report.recorded, report.unmatched], [2, 1], "本机卡匹配不到如实计 unmatched");

  const doneA = (await mcp(env, mcpToken, "get_proposal_status", { proposal_id: a.proposalId })).structuredContent;
  assert.equal(doneA.state, "approved", "批准立即可见，不等备份");
  assert.match(doneA.source, /immediately/);
  const doneB = (await mcp(env, mcpToken, "get_proposal_status", { idempotency_key: "b-1" })).structuredContent;
  assert.equal(doneB.state, "rejected");
});

test("Webhook：登记后批准事件立即 POST 且签名可验；失败进重试队列并可补发成功", async () => {
  const calls = [];
  let failNext = false;
  const env0 = {
    WEBHOOK_FETCH: async (url, init) => {
      calls.push({ url, headers: init.headers, body: init.body });
      if (failNext) { failNext = false; return { ok: false, status: 500 }; }
      return { ok: true, status: 200 };
    },
  };
  const { env, token, mcpToken, connectionId, tool } = await setup(env0);
  // SSRF 防护
  assert.equal(validWebhookUrl("https://hooks.example.com/obb"), true);
  assert.equal(validWebhookUrl("http://hooks.example.com/obb"), false);
  assert.equal(validWebhookUrl("https://127.0.0.1/hook"), false);
  assert.equal(validWebhookUrl("https://169.254.169.254/latest"), false);
  assert.equal(validWebhookUrl("https://user:pass@hooks.example.com/"), false);
  const bad = await req(env, "PUT", `/v1/mcp/connections/${connectionId}/webhook`, { token, body: { url: "https://localhost/hook" } });
  assert.equal(bad.status, 400);

  const reg = (await req(env, "PUT", `/v1/mcp/connections/${connectionId}/webhook`, {
    token, body: { url: "https://hooks.example.com/obb" },
  })).data;
  assert.match(reg.secret, /^whsec_/);
  const listed = (await req(env, "GET", "/v1/mcp/connections", { token })).data.connections;
  assert.equal(listed.find((c) => c.id === connectionId).webhookUrl, "https://hooks.example.com/obb");
  assert.equal(JSON.stringify(listed).includes(reg.secret), false, "secret 不进连接列表");

  const q = (await mcp(env, mcpToken, "propose_expense", expense("w-1"))).structuredContent;
  const item = (await req(env, "GET", "/v1/mcp-inbox", { token })).data.items[0];
  const staged = tool("default", item.tool, item.args, { type: "external_mcp", client_id: item.clientId });
  await req(env, "POST", "/v1/mcp-inbox/ack", {
    token, body: { ids: [item.id], results: [{ id: item.id, bookId: "default", outcome: "staged", proposalId: staged.proposalId }] },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers["X-OBB-Event"], "proposal.staged");

  failNext = true; // 批准事件第一次投递失败 → 进重试
  tool("default", "resolve_proposal", { proposal_id: staged.proposalId, decision: "approve" });
  await req(env, "POST", "/v1/mcp/proposal-resolutions", {
    token, body: { resolutions: [{ bookId: "default", proposalId: staged.proposalId, decision: "approved", resolvedAt: Date.now() }] },
  });
  assert.equal(calls.length, 2);
  const approvedCall = calls[1];
  assert.equal(approvedCall.headers["X-OBB-Event"], "proposal.approved");
  const payload = JSON.parse(approvedCall.body);
  assert.equal(payload.proposalId, q.proposalId);
  assert.equal(payload.state, "approved");
  // 验签：HMAC-SHA256(secret, raw body)
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(reg.secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(approvedCall.body)))]
    .map((x) => x.toString(16).padStart(2, "0")).join("");
  assert.equal(approvedCall.headers["X-OBB-Signature"], `sha256=${sig}`);

  const pending = await env.DB.prepare("SELECT * FROM mcp_webhook_deliveries WHERE status = 'pending'").first();
  assert.ok(pending && pending.attempts === 1, "失败投递留在重试队列");
  const retry = await processDueWebhookDeliveries(env, Date.now() + 10 * 60 * 1000);
  assert.deepEqual([retry.tried, retry.delivered], [1, 1], "到期重试补发成功");
  assert.equal(calls.length, 3);
});

test("老板提醒：排队立即发邮件深链（不带金额），5 分钟内第二张合并；摘要接口跨账本计数", async () => {
  const sent = [];
  const { env, token, mcpToken } = await setup();
  env.EMAIL = { send: async (m) => { sent.push(m); } }; // 登录后才装邮件桩，避免截走验证码邮件
  const q = (await mcp(env, mcpToken, "propose_expense", expense("e-1"))).structuredContent;
  assert.equal(sent.length, 1, "第一张立即发邮件");
  assert.equal(sent[0].to, "owner@example.com");
  assert.match(sent[0].text, new RegExp(`confirm=${q.proposalId}`));
  assert.match(sent[0].text, /book=default/);
  assert.doesNotMatch(sent[0].text, /20\.00|Shell/, "邮件不带金额/商家");
  await mcp(env, mcpToken, "propose_expense", expense("e-2"));
  assert.equal(sent.length, 1, "5 分钟内第二张合并，不刷屏");
  const summary = (await req(env, "GET", "/v1/mcp-inbox/summary", { token })).data;
  assert.equal(summary.queued, 2);
  assert.deepEqual(summary.byBook, [{ bookId: "default", queued: 2 }]);
});

test("跨账本 inbox：一次拉全部账本、带账本名，确认回报按账本落位", async () => {
  const { env, token, tool } = await setup({}, ["default", "second"]);
  const tokenSecond = (await req(env, "POST", "/v1/mcp/tokens", { token, body: { label: "Claude2", bookId: "second" } })).data.token;
  const tokenDefault = (await req(env, "POST", "/v1/mcp/tokens", { token, body: { label: "Claude1", bookId: "default" } })).data.token;
  await mcp(env, tokenDefault, "propose_expense", expense("x-1"));
  const q2 = (await mcp(env, tokenSecond, "propose_expense", expense("x-2"))).structuredContent;
  const items = (await req(env, "GET", "/v1/mcp-inbox", { token })).data.items;
  assert.deepEqual(items.map((i) => i.bookId).sort(), ["default", "second"]);
  assert.ok(items.find((i) => i.bookId === "second").bookName, "带账本名（同步注册后为真实名称）");
  // 出卡到各自账本并跨账本 ack
  const results = items.map((item) => {
    const staged = tool(item.bookId, item.tool, item.args, { type: "external_mcp", client_id: item.clientId });
    return { id: item.id, bookId: item.bookId, outcome: "staged", proposalId: staged.proposalId };
  });
  const ack = (await req(env, "POST", "/v1/mcp-inbox/ack", { token, body: { ids: items.map((i) => i.id), results } })).data;
  assert.equal(ack.acknowledged, 2);
  // 批准 second 账本的卡，状态在 second 连接上立即可见
  const secondResult = results.find((r) => r.bookId === "second");
  tool("second", "resolve_proposal", { proposal_id: secondResult.proposalId, decision: "approve" });
  await req(env, "POST", "/v1/mcp/proposal-resolutions", {
    token, body: { resolutions: [{ bookId: "second", proposalId: secondResult.proposalId, decision: "approved", resolvedAt: Date.now() }] },
  });
  const st = (await mcp(env, tokenSecond, "get_proposal_status", { proposal_id: q2.proposalId })).structuredContent;
  assert.equal(st.state, "approved");
  assert.equal(st.bookId, "second");
});

test("SSE：GET /mcp 打开通知流，批准事件实时推过来；无 Accept 仍 405", async () => {
  const { env, token, mcpToken, tool } = await setup({ MCP_SSE_MAX_MS: "4000", MCP_SSE_POLL_MS: "250" });
  const noAccept = await req(env, "GET", "/mcp", { token: mcpToken });
  assert.equal(noAccept.status, 405);
  const q = (await mcp(env, mcpToken, "propose_expense", expense("s-1"))).structuredContent;
  const item = (await req(env, "GET", "/v1/mcp-inbox", { token })).data.items[0];
  const staged = tool("default", item.tool, item.args, { type: "external_mcp", client_id: item.clientId });
  await req(env, "POST", "/v1/mcp-inbox/ack", {
    token, body: { ids: [item.id], results: [{ id: item.id, bookId: "default", outcome: "staged", proposalId: staged.proposalId }] },
  });

  const res = await worker.fetch(new Request("https://cloud.openbizbooks.local/mcp", {
    method: "GET",
    headers: { Authorization: `Bearer ${mcpToken}`, Accept: "text/event-stream" },
  }), env);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Content-Type"), /text\/event-stream/);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const readUntil = async (needle, timeoutMs = 6000) => {
    const start = Date.now();
    while (!text.includes(needle) && Date.now() - start < timeoutMs) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    return text.includes(needle);
  };
  // 打开流后批准，事件应在轮询周期内到达（远小于 10 秒验收）
  setTimeout(async () => {
    tool("default", "resolve_proposal", { proposal_id: staged.proposalId, decision: "approve" });
    await req(env, "POST", "/v1/mcp/proposal-resolutions", {
      token, body: { resolutions: [{ bookId: "default", proposalId: staged.proposalId, decision: "approved", resolvedAt: Date.now() }] },
    });
  }, 300);
  assert.equal(await readUntil("proposal.approved"), true, `SSE 应推批准事件，实际收到：${text.slice(0, 400)}`);
  assert.match(text, new RegExp(q.proposalId));
  await reader.cancel().catch(() => {});
});

test("Web Push：aes128gcm 加密可被订阅方私钥解开；订阅登记与排队推送", async () => {
  // 订阅方密钥对（浏览器侧）
  const uaKeys = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const uaPublic = new Uint8Array(await crypto.subtle.exportKey("raw", uaKeys.publicKey));
  const authSecret = crypto.getRandomValues(new Uint8Array(16));
  const subscription = { p256dh: b64url(uaPublic), auth: b64url(authSecret) };
  const body = await encryptPushPayload(subscription, JSON.stringify({ title: "t", body: "b", url: "https://x/?confirm=mi_1" }));
  // 按 RFC 8291 解密验证
  const salt = body.slice(0, 16);
  const idlen = body[20];
  const asPublic = body.slice(21, 21 + idlen);
  const ciphertext = body.slice(21 + idlen);
  const asKey = await crypto.subtle.importKey("raw", asPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: asKey }, uaKeys.privateKey, 256));
  const hkdf = async (ikm, saltBytes, info, len) => new Uint8Array(await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: saltBytes, info },
    await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]), len * 8));
  const enc = new TextEncoder();
  const info = new Uint8Array([...enc.encode("WebPush: info\0"), ...uaPublic, ...asPublic]);
  const ikm = await hkdf(shared, authSecret, info, 32);
  const cek = await hkdf(ikm, salt, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(ikm, salt, enc.encode("Content-Encoding: nonce\0"), 12);
  const aesKey = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["decrypt"]);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, aesKey, ciphertext));
  assert.equal(plain.at(-1), 2, "填充界定符");
  assert.match(new TextDecoder().decode(plain.slice(0, -1)), /confirm=mi_1/);

  // VAPID 密钥对 + 订阅登记 + 排队时推送到 endpoint
  const vapidKeys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const vapidPub = new Uint8Array(await crypto.subtle.exportKey("raw", vapidKeys.publicKey));
  const vapidJwk = await crypto.subtle.exportKey("jwk", vapidKeys.privateKey);
  const pushes = [];
  const { env, token, mcpToken } = await setup({
    VAPID_PUBLIC_KEY: b64url(vapidPub),
    VAPID_PRIVATE_KEY: vapidJwk.d,
    PUSH_FETCH: async (url, init) => { pushes.push({ url, headers: init.headers }); return { ok: true, status: 201 }; },
  });
  const keyRes = (await req(env, "GET", "/v1/push/vapid-public-key", { token })).data;
  assert.equal(keyRes.enabled, true);
  assert.equal(keyRes.publicKey, b64url(vapidPub));
  const sub = await req(env, "POST", "/v1/push/subscriptions", {
    token, body: { endpoint: "https://push.example.com/sub/1", keys: subscription },
  });
  assert.equal(sub.data.subscribed, true);
  await mcp(env, mcpToken, "propose_expense", expense("push-1"));
  assert.equal(pushes.length, 1, "排队立即推送");
  assert.match(pushes[0].headers.Authorization, /^vapid t=/);
  assert.equal(pushes[0].headers["Content-Encoding"], "aes128gcm");
  assert.equal(b64urlDecode(subscription.p256dh).length, 65);
});
