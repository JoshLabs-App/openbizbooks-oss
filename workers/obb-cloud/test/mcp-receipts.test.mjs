// O-25 外部 AI 执行回执：收件箱失败不再静默确认、get_proposal_status、迁移文件（幂等 + 可回滚 + 旧库降级）。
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
const OWNER = { type: "in_app_owner", actor_id: "phone" };
const NOW = "2026-11-21T12:00:00.000Z";
const MIG = (f) => fs.readFileSync(path.join(here, "../migrations", f), "utf8");

function legacySchema() {
  const s = loadSchema(here);
  const a = s.indexOf("-- 外部 AI 执行回执");
  const b = s.indexOf("CREATE TABLE IF NOT EXISTS ai_usage");
  assert.ok(a > 0 && b > a);
  return s.slice(0, a) + s.slice(b);
}
async function runSql(env, sql) {
  for (const stmt of sql.split(/;\s*\n/).map((x) => x.replace(/^--.*$/gm, "").trim()).filter(Boolean)) await env.DB.prepare(stmt).run();
}
const makeEnv = (schema = loadSchema(here)) => ({ DB: createLocalD1(schema), BOOKS: createLocalR2(), DEV_MODE: "1", OBB_WASM: wasm, OBB_CAPSULES: capsules });

async function req(env, method, url, { token, body, raw } = {}) {
  const h = {};
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await worker.fetch(new Request(`https://cloud.openbizbooks.local${url}`, { method, headers: h, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined) }), env);
  const ct = res.headers.get("Content-Type") || "";
  return { status: res.status, data: ct.includes("json") ? await res.json() : new Uint8Array(await res.arrayBuffer()) };
}
async function login(env) {
  const code = (await req(env, "POST", "/v1/auth/request-code", { body: { email: "owner@example.com" } })).data.devCode;
  return (await req(env, "POST", "/v1/auth/verify-code", { body: { email: "owner@example.com", code, deviceId: "phone", deviceName: "Phone", platform: "web" } })).data.token;
}
async function deviceKernel() {
  const k = await ObbKernel.load(wasm, { dbPath: `device-${Math.random()}.sqlite` });
  const tool = (name, args, caller = OWNER) => k.call("tools.call", { bookId: "default", name, arguments: args, callerOrigin: caller, capsules, now: NOW });
  k.call("book.create", { bookId: "default", name: "Cloud Co", country: "CA", region: "ON", currency: "CAD", taxRegistered: true, openingBankCents: 300000, now: NOW });
  return { k, tool };
}
const mcp = async (env, token, name, args) => (await req(env, "POST", "/mcp", { token, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } })).data.result;
const status = async (env, t, key) => (await mcp(env, t, "get_proposal_status", { idempotency_key: key })).structuredContent;
const expense = (key) => ({ idempotency_key: key, amount: "20.00", merchant: "Shell", date: "2026-11-20" });

async function setup(schema) {
  const env = makeEnv(schema);
  const token = await login(env);
  const { k, tool } = await deviceKernel();
  await req(env, "PUT", "/v1/books/default/db", { token, raw: k.exportDb() });
  const mcpToken = (await req(env, "POST", "/v1/mcp/tokens", { token, body: { label: "Claude" } })).data.token;
  return { env, token, mcpToken, k, tool };
}

test("回执：排队 → 设备出卡失败可见 → 可重试最多 3 次 → 出卡后跟随老板的批准", async () => {
  const { env, token, mcpToken, k, tool } = await setup();
  for (const key of ["ok-1", "bad-1", "retry-1"]) await mcp(env, mcpToken, "propose_expense", expense(key));
  assert.equal((await status(env, mcpToken, "ok-1")).state, "queued_in_cloud");
  assert.equal((await status(env, mcpToken, "never-sent")).found, false);

  const items = (await req(env, "GET", "/v1/books/default/mcp-inbox", { token })).data.items;
  const idOf = (key) => items.find((i) => i.idempotencyKey === key).id;
  const staged = tool("propose_expense", items.find((i) => i.idempotencyKey === "ok-1").args, { type: "external_mcp", client_id: "remote:x" });
  const ack = (await req(env, "POST", "/v1/books/default/mcp-inbox/ack", { token, body: {
    ids: items.map((i) => i.id),
    results: [
      { id: idOf("ok-1"), outcome: "staged", proposalId: staged.proposalId },
      { id: idOf("bad-1"), outcome: "failed", retryable: false, errorCode: "PERIOD_LOCKED", errorMessage: "该期间已关账" },
      { id: idOf("retry-1"), outcome: "failed", retryable: true, errorMessage: "kernel not ready" },
    ] } })).data;
  assert.deepEqual([ack.acknowledged, ack.retrying], [2, 1]);

  const bad = await status(env, mcpToken, "bad-1");
  assert.equal(bad.state, "failed_on_device");
  assert.equal(bad.errorCode, "PERIOD_LOCKED");
  assert.match(bad.summary, /账没有变/);
  assert.equal((await status(env, mcpToken, "retry-1")).state, "device_retrying");
  assert.equal((await req(env, "GET", "/v1/books/default/mcp-inbox", { token })).data.items.length, 2, "可重试留在队列 + 已出卡未决跨设备重投");
  for (let i = 0; i < 2; i++) await req(env, "POST", "/v1/books/default/mcp-inbox/ack", { token, body: { ids: [idOf("retry-1")], results: [{ id: idOf("retry-1"), outcome: "failed", retryable: true, errorMessage: "kernel not ready" }] } });
  assert.equal((await status(env, mcpToken, "retry-1")).state, "failed_on_device", "3 次后不再重试，记为失败");
  assert.equal((await req(env, "GET", "/v1/books/default/mcp-inbox", { token })).data.items.length, 1, "只剩已出卡未决的重投项");

  // P0-4：出卡后状态是等老板确认（批准会立即回报，不再是「等备份」）
  const waiting = await status(env, mcpToken, "ok-1");
  assert.equal(waiting.state, "waiting_for_owner");
  assert.equal(waiting.kernelProposalId, staged.proposalId);
  assert.match(waiting.proposalId, /^mi_/);
  tool("resolve_proposal", { proposal_id: staged.proposalId, decision: "approve" });
  await req(env, "PUT", "/v1/books/default/db", { token, raw: k.exportDb() });
  const done = await status(env, mcpToken, "ok-1");
  assert.equal(done.state, "approved");
  assert.equal(done.kernelProposalId, staged.proposalId);

  // 删账号：回执随收件箱一起清掉（外键级联）
  assert.equal((await req(env, "DELETE", "/v1/account", { token })).status, 200);
  assert.equal((await env.DB.prepare("SELECT count(*) AS c FROM mcp_inbox_receipts").first()).c, 0);
});

test("旧客户端只传 ids 时与以前一样全部确认", async () => {
  const { env, token, mcpToken } = await setup();
  await mcp(env, mcpToken, "propose_expense", expense("old-1"));
  const items = (await req(env, "GET", "/v1/books/default/mcp-inbox", { token })).data.items;
  const r = (await req(env, "POST", "/v1/books/default/mcp-inbox/ack", { token, body: { ids: items.map((i) => i.id) } })).data;
  assert.equal(r.acknowledged, 1);
  assert.equal((await req(env, "GET", "/v1/books/default/mcp-inbox", { token })).data.items.length, 0);
});

test("迁移文件：旧库降级可用；迁移幂等；回滚只删新表并恢复旧行为", async () => {
  const { env, token, mcpToken } = await setup(legacySchema());
  await mcp(env, mcpToken, "propose_expense", expense("legacy-1"));
  const items = (await req(env, "GET", "/v1/books/default/mcp-inbox", { token })).data.items;
  const r = (await req(env, "POST", "/v1/books/default/mcp-inbox/ack", { token, body: { ids: [items[0].id], results: [{ id: items[0].id, outcome: "failed", retryable: true, errorMessage: "x" }] } })).data;
  assert.equal(r.receipts, true, "回执表运行时自动建表，旧库不再降级");
  assert.equal((await status(env, mcpToken, "legacy-1")).state, "device_retrying");

  const up = MIG("0001_mcp_inbox_receipts.sql");
  const down = MIG("0001_mcp_inbox_receipts.rollback.sql");
  const code = up.replace(/^--.*$/gm, "").replace(/ON DELETE CASCADE/g, "");
  assert.ok(!/\b(DROP|DELETE|UPDATE|ALTER|TRUNCATE)\b/i.test(code) && /CREATE TABLE IF NOT EXISTS/.test(code), "迁移只新增、可重复执行");
  await runSql(env, up);
  await runSql(env, up); // 重复执行无副作用
  await mcp(env, mcpToken, "propose_expense", expense("legacy-2"));
  const i2 = (await req(env, "GET", "/v1/books/default/mcp-inbox", { token })).data.items.find((i) => i.idempotencyKey === "legacy-2");
  await req(env, "POST", "/v1/books/default/mcp-inbox/ack", { token, body: { ids: [i2.id], results: [{ id: i2.id, outcome: "failed", retryable: false, errorCode: "X", errorMessage: "boom" }] } });
  assert.equal((await status(env, mcpToken, "legacy-2")).state, "failed_on_device");
  const before = (await env.DB.prepare("SELECT count(*) AS c FROM mcp_inbox").first()).c;
  await runSql(env, down);
  await runSql(env, down);
  assert.equal((await env.DB.prepare("SELECT count(*) AS c FROM mcp_inbox").first()).c, before, "回滚不碰收件箱旧数据");
  await assert.rejects(env.DB.prepare("SELECT 1 FROM mcp_inbox_receipts").first(), /no such table/);
});
