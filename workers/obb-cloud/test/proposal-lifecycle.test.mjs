// P0-5 幂等与生命周期硬化：同 key 不同参数明确报错且队列不变、派生 key 作用域与终态释放、
// TTL 过期（排队 7 天/出卡 30 天）+ Webhook proposal.expired、死信列表/重提/清除、终态清理。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../src/index.js";
import { ObbKernel } from "../kernel/obb-kernel.mjs";
import { createLocalD1, createLocalR2, loadSchema } from "./local-env.mjs";
import {
  DERIVED_KEY_GRACE_MS, EXPLICIT_KEY_RETENTION_MS, QUEUED_TTL_MS, TERMINAL_PURGE_MS, WAITING_TTL_MS,
  canonicalJson, derivedIdempotencyKey, expireDueProposals, payloadHash,
} from "../src/proposal_lifecycle.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const wasm = new WebAssembly.Module(fs.readFileSync(path.join(here, "../kernel/obb_core.wasm")));
const capsules = JSON.parse(fs.readFileSync(path.join(here, "../kernel/capsules.json"), "utf8"));
const OWNER = { type: "in_app_owner", actor_id: "phone" };
const NOW = "2026-11-21T12:00:00.000Z";
const DAY = 24 * 3600 * 1000;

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
async function setup(extra = {}) {
  const env = makeEnv(extra);
  const token = await login(env);
  const k = await ObbKernel.load(wasm, { dbPath: `device-${Math.random()}.sqlite` });
  const tool = (bookId, name, args, caller = OWNER) =>
    k.call("tools.call", { bookId, name, arguments: args, callerOrigin: caller, capsules, now: NOW });
  k.call("book.create", { bookId: "default", name: "Book default", country: "CA", region: "ON", currency: "CAD", taxRegistered: true, openingBankCents: 300000, now: NOW });
  await req(env, "PUT", "/v1/books/default/db", { token, raw: k.exportDb() });
  const issued = (await req(env, "POST", "/v1/mcp/tokens", { token, body: { label: "Claude", bookId: "default" } })).data;
  const userId = (await env.DB.prepare("SELECT id FROM users LIMIT 1").first()).id;
  return { env, token, mcpToken: issued.token, connectionId: issued.connectionId, k, tool, userId };
}
const mcp = async (env, token, name, args) =>
  (await req(env, "POST", "/mcp", { token, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } })).data.result;
const expense = (key, amount = "20.00") => ({ idempotency_key: key, amount, merchant: "Shell", date: "2026-11-20" });
const inboxRows = async (env) => (await env.DB.prepare("SELECT * FROM mcp_inbox ORDER BY created_at ASC").all()).results;

test("payload hash：键序无关、reasoning 不算换参数、金额不同必不同；派生 key 带作用域与参数哈希", async () => {
  const a = await payloadHash("propose_expense", { amount: "20.00", merchant: "Shell", reasoning: "第一次" });
  const b = await payloadHash("propose_expense", { merchant: "Shell", amount: "20.00", reasoning: "重试时改写了理由", dry_run: true });
  const c = await payloadHash("propose_expense", { amount: "99.00", merchant: "Shell" });
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');
  const pref = await derivedIdempotencyKey("manage_workspace_preference", { setting: "tax_method", value: "quick" });
  assert.match(pref.key, /^pref:v2:tax_method:[0-9a-f]{16}$/);
  assert.equal(pref.legacyKey, "pref:tax_method:quick");
  const rule1 = await derivedIdempotencyKey("manage_merchant_rule", { merchant: "Shell", expense_account: "8811" });
  const rule2 = await derivedIdempotencyKey("manage_merchant_rule", { merchant: "Shell", expense_account: "8523" });
  assert.notEqual(rule1.key, rule2.key, "同商家不同规则是不同派生 key，不再互相挡住");
});

test("同 key 不同参数：明确报 IDEMPOTENCY_KEY_REUSED、无预览、队列不变；同参数重试去重且预览一致", async () => {
  const { env, mcpToken } = await setup();
  const first = (await mcp(env, mcpToken, "propose_expense", expense("k-1", "20.00"))).structuredContent;
  assert.equal(first.queued, true);
  assert.ok(first.expiresAt > Date.now(), "排队回执带过期线");

  const conflict = await mcp(env, mcpToken, "propose_expense", expense("k-1", "99.00"));
  assert.equal(conflict.isError, true);
  assert.equal(conflict.structuredContent.error.code, "IDEMPOTENCY_KEY_REUSED");
  assert.equal(conflict.structuredContent.proposalId, first.proposalId);
  assert.equal(conflict.structuredContent.card, undefined, "冲突不返回按新参数算的预览卡");
  const rows = await inboxRows(env);
  assert.equal(rows.length, 1, "队列不变，只有一条");
  assert.equal(JSON.parse(rows[0].args_json).amount, "20.00", "队列里仍是原参数");
  assert.ok(rows[0].payload_hash, "云端存了 payload hash");

  const retry = (await mcp(env, mcpToken, "propose_expense", { ...expense("k-1", "20.00"), reasoning: "重试" })).structuredContent;
  assert.equal(retry.deduplicated, true);
  assert.equal(retry.proposalId, first.proposalId);
  assert.equal(retry.state, "queued_in_cloud");
  assert.equal((await inboxRows(env)).length, 1);
});

test("派生 key：同商家不同规则两张卡；偏好终态过宽限期后同动作可再提（不再永久判重复）", async () => {
  const { env, token, mcpToken } = await setup();
  const r1 = (await mcp(env, mcpToken, "manage_merchant_rule", { merchant: "Shell", expense_account: "8811" })).structuredContent;
  const r2 = (await mcp(env, mcpToken, "manage_merchant_rule", { merchant: "Shell", expense_account: "8523" })).structuredContent;
  assert.equal(r1.queued, true);
  assert.equal(r2.queued, true);
  assert.notEqual(r1.proposalId, r2.proposalId, "旧派生 key rule:shell 会把第二张挡成去重，现在两张都在");
  const r1again = (await mcp(env, mcpToken, "manage_merchant_rule", { merchant: "Shell", expense_account: "8811" })).structuredContent;
  assert.equal(r1again.deduplicated, true);
  assert.equal(r1again.proposalId, r1.proposalId);

  const prefArgs = { setting: "tax_method", value: "quick" };
  const p1 = (await mcp(env, mcpToken, "manage_workspace_preference", prefArgs)).structuredContent;
  assert.match(p1.idempotencyKey, /^pref:v2:/);
  // 设备出卡失败 → 终态；宽限期内重试仍去重（防网络重试重复出卡）
  await req(env, "POST", "/v1/mcp-inbox/ack", {
    token, body: { ids: [p1.proposalId], results: [{ id: p1.proposalId, bookId: "default", outcome: "failed", retryable: false, errorCode: "X", errorMessage: "boom" }] },
  });
  const withinGrace = (await mcp(env, mcpToken, "manage_workspace_preference", prefArgs)).structuredContent;
  assert.equal(withinGrace.deduplicated, true);
  assert.equal(withinGrace.state, "failed_on_device");
  // 宽限期过后（回拨终态时刻模拟）同一动作重新排队，新 proposalId
  await env.DB.prepare("UPDATE mcp_inbox SET terminal_at = ? WHERE id = ?")
    .bind(Date.now() - DERIVED_KEY_GRACE_MS - 1000, p1.proposalId).run();
  const p2 = (await mcp(env, mcpToken, "manage_workspace_preference", prefArgs)).structuredContent;
  assert.equal(p2.queued, true);
  assert.equal(p2.deduplicated, false);
  assert.notEqual(p2.proposalId, p1.proposalId);
  const old = (await mcp(env, mcpToken, "get_proposal_status", { proposal_id: p1.proposalId })).structuredContent;
  assert.equal(old.state, "failed_on_device", "旧记录仍可按 proposal_id 查历史");
});

test("存量旧派生 key：未终态同参数去重到旧卡；已终态不挡新提议", async () => {
  const { env, mcpToken, userId } = await setup();
  const now = Date.now();
  const args = { setting: "tax_method", value: "quick", dry_run: false };
  await env.DB.prepare(
    `INSERT INTO mcp_inbox (id, user_id, book_id, tool_name, args_json, idempotency_key, client_id, status, created_at)
     VALUES ('mi_legacy1', ?, 'default', 'manage_workspace_preference', ?, 'pref:tax_method:quick', 'remote:old', 'queued', ?)`
  ).bind(userId, JSON.stringify(args), now).run();
  const dedup = (await mcp(env, mcpToken, "manage_workspace_preference", { setting: "tax_method", value: "quick" })).structuredContent;
  assert.equal(dedup.deduplicated, true);
  assert.equal(dedup.proposalId, "mi_legacy1", "过渡期不重复出卡");
  // 旧卡过期后，同一动作走新 v2 key 正常排队
  await env.DB.prepare("UPDATE mcp_inbox SET created_at = ? WHERE id = 'mi_legacy1'").bind(now - QUEUED_TTL_MS - DAY).run();
  const fresh = (await mcp(env, mcpToken, "manage_workspace_preference", { setting: "tax_method", value: "quick" })).structuredContent;
  assert.equal(fresh.queued, true);
  assert.notEqual(fresh.proposalId, "mi_legacy1");
  const legacyStatus = (await mcp(env, mcpToken, "get_proposal_status", { proposal_id: "mi_legacy1" })).structuredContent;
  assert.equal(legacyStatus.state, "expired");
});

test("TTL：排队超 7 天置 expired，状态/Webhook/死信一致，inbox 不再拉出；老板重提后重新排队", async () => {
  const calls = [];
  const { env, token, mcpToken, connectionId } = await setup({
    WEBHOOK_FETCH: async (url, init) => { calls.push({ headers: init.headers, body: JSON.parse(init.body) }); return { ok: true, status: 200 }; },
  });
  await req(env, "PUT", `/v1/mcp/connections/${connectionId}/webhook`, { token, body: { url: "https://hooks.example.com/obb" } });
  const q = (await mcp(env, mcpToken, "propose_expense", expense("ttl-1"))).structuredContent;
  await env.DB.prepare("UPDATE mcp_inbox SET created_at = ? WHERE id = ?").bind(Date.now() - QUEUED_TTL_MS - 1000, q.proposalId).run();

  const swept = await expireDueProposals(env);
  assert.equal(swept.expired, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers["X-OBB-Event"], "proposal.expired");
  assert.equal(calls[0].body.state, "expired");
  assert.equal(calls[0].body.proposalId, q.proposalId);

  const status = (await mcp(env, mcpToken, "get_proposal_status", { proposal_id: q.proposalId })).structuredContent;
  assert.equal(status.state, "expired");
  assert.ok(status.expiredAt);
  assert.match(status.nextStep, /NEW idempotency_key|requeue/);
  assert.equal((await req(env, "GET", "/v1/mcp-inbox", { token })).data.items.length, 0, "过期卡不再拉给设备");
  assert.equal((await req(env, "GET", "/v1/mcp-inbox/summary", { token })).data.queued, 0);

  const dead = (await req(env, "GET", "/v1/mcp-inbox/dead", { token })).data.items;
  assert.equal(dead.length, 1);
  assert.equal(dead[0].state, "expired");
  assert.equal(dead[0].argsSummary.merchant, "Shell");
  assert.equal(dead[0].argsSummary.amount, "20.00");

  const requeued = (await req(env, "POST", `/v1/mcp-inbox/dead/${q.proposalId}/requeue`, { token, body: {} })).data;
  assert.equal(requeued.ok, true);
  assert.equal((await req(env, "GET", "/v1/mcp-inbox", { token })).data.items.length, 1, "重提后设备能拉到");
  assert.equal((await req(env, "GET", "/v1/mcp-inbox/dead", { token })).data.items.length, 0);
  const status2 = (await mcp(env, mcpToken, "get_proposal_status", { proposal_id: q.proposalId })).structuredContent;
  assert.equal(status2.state, "queued_in_cloud");
});

test("TTL：出卡超 30 天未决置 expired；过期后老板仍批准，决议覆盖过期状态", async () => {
  const { env, token, mcpToken, tool } = await setup();
  const q = (await mcp(env, mcpToken, "propose_expense", expense("ttl-2"))).structuredContent;
  const item = (await req(env, "GET", "/v1/mcp-inbox", { token })).data.items[0];
  const staged = tool("default", item.tool, item.args, { type: "external_mcp", client_id: item.clientId });
  await req(env, "POST", "/v1/mcp-inbox/ack", {
    token, body: { ids: [item.id], results: [{ id: item.id, bookId: "default", outcome: "staged", proposalId: staged.proposalId }] },
  });
  const waiting = (await mcp(env, mcpToken, "get_proposal_status", { proposal_id: q.proposalId })).structuredContent;
  assert.equal(waiting.state, "waiting_for_owner");
  assert.ok(waiting.expiresAt > Date.now() + 29 * DAY, "出卡后过期线是 30 天");

  await env.DB.prepare("UPDATE mcp_inbox SET created_at = ?, expires_at = ? WHERE id = ?")
    .bind(Date.now() - WAITING_TTL_MS - 1000, Date.now() - 1000, q.proposalId).run();
  const expiredStatus = (await mcp(env, mcpToken, "get_proposal_status", { proposal_id: q.proposalId })).structuredContent;
  assert.equal(expiredStatus.state, "expired", "惰性判定：查状态时已置过期");

  // 老板在设备上批准那张卡并回报 → 状态以决议为准，不再报 expired
  tool("default", "resolve_proposal", { proposal_id: staged.proposalId, decision: "approve" });
  await req(env, "POST", "/v1/mcp/proposal-resolutions", {
    token, body: { resolutions: [{ bookId: "default", proposalId: staged.proposalId, decision: "approved", resolvedAt: Date.now() }] },
  });
  const done = (await mcp(env, mcpToken, "get_proposal_status", { proposal_id: q.proposalId })).structuredContent;
  assert.equal(done.state, "approved");
  assert.equal((await req(env, "GET", "/v1/mcp-inbox/dead", { token })).data.items.length, 0, "已批准不进死信");
  assert.equal((await req(env, "DELETE", `/v1/mcp-inbox/dead/${q.proposalId}`, { token })).status, 404, "过期后批准的记录不能当死信清掉");
  assert.equal((await req(env, "POST", `/v1/mcp-inbox/dead/${q.proposalId}/requeue`, { token, body: {} })).status, 404, "也不能重提");
});

test("死信清除 + 显式 key 保留期 + 终态 180 天清理", async () => {
  const { env, token, mcpToken } = await setup();
  const q = (await mcp(env, mcpToken, "propose_expense", expense("dead-1"))).structuredContent;
  await req(env, "POST", "/v1/mcp-inbox/ack", {
    token, body: { ids: [q.proposalId], results: [{ id: q.proposalId, bookId: "default", outcome: "failed", retryable: false, errorCode: "BAD", errorMessage: "nope" }] },
  });
  const dead = (await req(env, "GET", "/v1/mcp-inbox/dead", { token })).data.items;
  assert.equal(dead.length, 1);
  assert.equal(dead[0].state, "failed_on_device");
  assert.equal(dead[0].errorMessage, "nope");
  // 未终态不能清除
  const alive = (await mcp(env, mcpToken, "propose_expense", expense("alive-1"))).structuredContent;
  assert.equal((await req(env, "DELETE", `/v1/mcp-inbox/dead/${alive.proposalId}`, { token })).status, 404);
  assert.equal((await req(env, "DELETE", `/v1/mcp-inbox/dead/${q.proposalId}`, { token })).data.cleared, true);
  assert.equal((await req(env, "GET", "/v1/mcp-inbox/dead", { token })).data.items.length, 0);

  // 显式 key：终态 90 天内同参数仍去重（标准幂等语义），过保留期同 key 同参数视为新提议
  const e1 = (await mcp(env, mcpToken, "propose_expense", expense("exp-1"))).structuredContent;
  await req(env, "POST", "/v1/mcp-inbox/ack", {
    token, body: { ids: [e1.proposalId], results: [{ id: e1.proposalId, bookId: "default", outcome: "failed", retryable: false, errorCode: "BAD", errorMessage: "nope" }] },
  });
  const stillDedup = (await mcp(env, mcpToken, "propose_expense", expense("exp-1"))).structuredContent;
  assert.equal(stillDedup.deduplicated, true);
  await env.DB.prepare("UPDATE mcp_inbox SET terminal_at = ? WHERE id = ?")
    .bind(Date.now() - EXPLICIT_KEY_RETENTION_MS - 1000, e1.proposalId).run();
  await env.DB.prepare("UPDATE mcp_inbox_receipts SET updated_at = ? WHERE inbox_id = ?")
    .bind(Date.now() - EXPLICIT_KEY_RETENTION_MS - 1000, e1.proposalId).run();
  const renewed = (await mcp(env, mcpToken, "propose_expense", expense("exp-1"))).structuredContent;
  assert.equal(renewed.queued, true);
  assert.notEqual(renewed.proposalId, e1.proposalId);

  // 终态超 180 天：全局扫描清理（alive/renewed 未终态保留）
  await env.DB.prepare("UPDATE mcp_inbox SET terminal_at = ? WHERE id = ?")
    .bind(Date.now() - TERMINAL_PURGE_MS - 1000, e1.proposalId).run();
  await env.DB.prepare("UPDATE mcp_inbox_receipts SET updated_at = ? WHERE inbox_id = ?")
    .bind(Date.now() - TERMINAL_PURGE_MS - 1000, e1.proposalId).run();
  const swept = await expireDueProposals(env);
  assert.equal(swept.purged, 1);
  const ids = (await inboxRows(env)).map((r) => r.id);
  assert.ok(!ids.includes(e1.proposalId));
  assert.ok(ids.includes(alive.proposalId) && ids.includes(renewed.proposalId));
});
