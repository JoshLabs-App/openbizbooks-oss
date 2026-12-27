// P0-2 数据新鲜度：MCP 读/排队回执与 tools/list 带 _freshness（backup_at/seq/
// cloud_head_seq/pending_ops/stale_seconds），CPA 门户标明数据截至时间，无备份时
// tools/list 明确报错引导先同步（不静默空集）。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../src/index.js";
import { buildFreshness, freshnessNote } from "../src/backup_freshness.js";
import { ObbKernel } from "../kernel/obb-kernel.mjs";
import { createLocalD1, createLocalR2, loadSchema } from "./local-env.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const wasm = new WebAssembly.Module(fs.readFileSync(path.join(here, "../kernel/obb_core.wasm")));
const capsules = JSON.parse(fs.readFileSync(path.join(here, "../kernel/capsules.json"), "utf8"));
const NOW = "2026-11-21T12:00:00.000Z";

function makeEnv() {
  return { DB: createLocalD1(loadSchema(here)), BOOKS: createLocalR2(), DEV_MODE: "1", OBB_WASM: wasm, OBB_CAPSULES: capsules };
}
async function req(env, method, url, { token, body, raw, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await worker.fetch(new Request(`https://cloud.openbizbooks.local${url}`, { method, headers: h, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined) }), env);
  const ct = res.headers.get("Content-Type") || "";
  const data = ct.includes("json") ? await res.json() : ct.includes("html") ? await res.text() : new Uint8Array(await res.arrayBuffer());
  return { status: res.status, data, headers: res.headers };
}
async function login(env) {
  const code = (await req(env, "POST", "/v1/auth/request-code", { body: { email: "owner@example.com" } })).data.devCode;
  const r = await req(env, "POST", "/v1/auth/verify-code", { body: { email: "owner@example.com", code, deviceId: "phone", deviceName: "Phone", platform: "web" } });
  assert.equal(r.status, 200);
  return r.data.token;
}
async function deviceKernel() {
  const k = await ObbKernel.load(wasm, { dbPath: `fresh-${Math.random()}.sqlite` });
  k.call("book.create", { bookId: "default", name: "Cloud Co", country: "CA", region: "ON", currency: "CAD", taxRegistered: true, openingBankCents: 300000, now: NOW });
  k.call("book.create", { bookId: "second", name: "Second Co", country: "CA", region: "ON", currency: "CAD", taxRegistered: false, openingBankCents: 0, now: NOW });
  return k;
}
const mcp = async (env, token, method, params, id = 1) =>
  (await req(env, "POST", "/mcp", { token, body: { jsonrpc: "2.0", id, method, params } })).data;
const sliceOf = (k, bookId) => Uint8Array.from(Buffer.from(k.call("backup.bookSlice", { bookId }).bytesBase64, "base64"));
async function pushOp(env, token, bookId, opId) {
  const r = await req(env, "POST", "/v1/sync/push", { token, body: { books: [{ id: bookId, name: bookId, country: "CA", currency: "CAD" }], ops: [{ bookId, opId, hlc: "1", entityType: "x", entityId: opId, operation: "upsert", payload: {} }] } });
  assert.equal(r.status, 200);
  return r.data.headSeqs[bookId];
}

test("buildFreshness 纯函数：pending/stale 计算与未知值不猜", () => {
  const f = buildFreshness({ bookId: "b", backupAtMs: 1_000_000, seq: 3, cloudHeadSeq: 7, sha256: "ab", nowMs: 1_000_000 + 90_500 });
  assert.equal(f.backup_at, new Date(1_000_000).toISOString());
  assert.equal(f.pending_ops, 4);
  assert.equal(f.stale_seconds, 90);
  const unknown = buildFreshness({ bookId: "b", backupAtMs: null, seq: null, cloudHeadSeq: 7, nowMs: 5 });
  assert.deepEqual([unknown.backup_at, unknown.seq, unknown.pending_ops, unknown.stale_seconds], [null, null, null, null]);
  assert.match(freshnessNote(f), /Data as of .*4 newer synced changes not yet in this backup/);
  assert.match(freshnessNote(unknown), /Data as of: unknown/);
});

test("MCP 读/排队/tools-list 回执带新鲜度；新同步记录进来后 pending_ops 如实变大", async () => {
  const env = makeEnv();
  const token = await login(env);
  const k = await deviceKernel();
  await pushOp(env, token, "default", "op-1"); // head_seq = 1
  const up = await req(env, "PUT", "/v1/books/default/db", { token, raw: sliceOf(k, "default"), headers: { "X-OBB-Backup-Scope": "book", "X-OBB-Backup-Seq": "1" } });
  assert.equal(up.status, 200);
  assert.equal(up.data.seq, 1);
  const mcpToken = (await req(env, "POST", "/v1/mcp/tokens", { token, body: { label: "Claude", bookId: "default" } })).data.token;

  const list = await mcp(env, mcpToken, "tools/list", {});
  assert.ok(list.result.tools.length > 0);
  assert.equal(list.result._freshness.book_id, "default");
  assert.equal(list.result._freshness.seq, 1);
  assert.equal(list.result._freshness.cloud_head_seq, 1);
  assert.equal(list.result._freshness.pending_ops, 0);
  assert.ok(Math.abs(Date.parse(list.result._freshness.backup_at) - up.data.updatedAt) < 1000);
  assert.ok(list.result._freshness.stale_seconds >= 0 && list.result._freshness.stale_seconds < 60);
  assert.equal(list.result._freshness.sha256, up.data.sha256);

  const man = await mcp(env, mcpToken, "tools/call", { name: "get_system_manifest", arguments: {} });
  assert.equal(man.result.structuredContent._freshness.seq, 1);
  assert.match(man.result.structuredContent._source, /latest synced backup/);

  const q = await mcp(env, mcpToken, "tools/call", { name: "propose_expense", arguments: { idempotency_key: "f-1", amount: "10.00", merchant: "Staples", expense_account: "8810" } });
  assert.equal(q.result.structuredContent.queued, true);
  assert.equal(q.result.structuredContent._freshness.pending_ops, 0);

  const st = await mcp(env, mcpToken, "tools/call", { name: "get_proposal_status", arguments: { idempotency_key: "f-1" } });
  assert.equal(st.result.structuredContent._freshness.seq, 1);

  // P2-5：另一台设备同步了新记录、备份还没刷——服务端物化后读到最新，
  // pending_ops 归零且 materialized_ops 如实计数（不再是旧备份读）。
  await pushOp(env, token, "default", "op-2");
  const man2 = await mcp(env, mcpToken, "tools/call", { name: "get_system_manifest", arguments: {} });
  assert.equal(man2.result.structuredContent._freshness.seq, 2);
  assert.equal(man2.result.structuredContent._freshness.cloud_head_seq, 2);
  assert.equal(man2.result.structuredContent._freshness.pending_ops, 0);
  assert.equal(man2.result.structuredContent._freshness.materialized_ops, 1);

  // 备份时间老了 stale_seconds 跟着长（把服务端记录拨回 1 小时前）。
  await env.DB.prepare("UPDATE book_images SET updated_at = updated_at - 3600000").run();
  const man3 = await mcp(env, mcpToken, "tools/call", { name: "get_system_manifest", arguments: {} });
  assert.ok(man3.result.structuredContent._freshness.stale_seconds >= 3600);

  // /v1/books 带云端备份哈希（客户端跳过/自愈判断依据），/backups 清单带 seq。
  const books = (await req(env, "GET", "/v1/books", { token })).data.books;
  assert.equal(books.find((b) => b.bookId === "default").backupSha256, up.data.sha256);
  const backups = (await req(env, "GET", "/v1/books/default/backups", { token })).data.backups;
  assert.equal(backups[0].version, "current");
  assert.equal(backups[0].seq, 1);
});

test("多账本各刷备份后，绑不同账本的令牌读到各自的新鲜度", async () => {
  const env = makeEnv();
  const token = await login(env);
  const k = await deviceKernel();
  await req(env, "PUT", "/v1/books/default/db", { token, raw: sliceOf(k, "default"), headers: { "X-OBB-Backup-Scope": "book", "X-OBB-Backup-Seq": "5" } });
  await req(env, "PUT", "/v1/books/second/db", { token, raw: sliceOf(k, "second"), headers: { "X-OBB-Backup-Scope": "book", "X-OBB-Backup-Seq": "9" } });
  for (const [bookId, seq, name] of [["default", 5, "Cloud Co"], ["second", 9, "Second Co"]]) {
    const t = (await req(env, "POST", "/v1/mcp/tokens", { token, body: { label: "x", bookId } })).data.token;
    const man = await mcp(env, t, "tools/call", { name: "get_system_manifest", arguments: {} });
    assert.equal(man.result.structuredContent.book.name, name);
    assert.equal(man.result.structuredContent._freshness.book_id, bookId);
    assert.equal(man.result.structuredContent._freshness.seq, seq);
    assert.ok(man.result.structuredContent._freshness.backup_at);
  }
});

test("旧客户端备份（没带 seq）：backup_at 有、seq/pending 如实为 null 不猜", async () => {
  const env = makeEnv();
  const token = await login(env);
  const k = await deviceKernel();
  await req(env, "PUT", "/v1/books/default/db", { token, raw: k.exportDb() });
  const mcpToken = (await req(env, "POST", "/v1/mcp/tokens", { token, body: { label: "Claude", bookId: "default" } })).data.token;
  const man = await mcp(env, mcpToken, "tools/call", { name: "get_system_manifest", arguments: {} });
  const f = man.result.structuredContent._freshness;
  assert.ok(f.backup_at);
  assert.equal(f.seq, null);
  assert.equal(f.pending_ops, null);
});

test("无备份：tools/list 不静默空集（P1-2 文件工具可用+警告，只读仍报错）；tools/call 同口径", async () => {
  const env = makeEnv();
  const token = await login(env);
  const mcpToken = (await req(env, "POST", "/v1/mcp/tokens", { token, body: { label: "Claude", bookId: "default" } })).data.token;
  const list = await mcp(env, mcpToken, "tools/list", {});
  assert.equal(list.result._warning.code, "NO_CLOUD_BACKUP");
  assert.deepEqual(list.result.tools.map((t) => t.name), ["upload_file", "request_file_upload", "get_file_status"]);
  const roToken = (await req(env, "POST", "/v1/mcp/tokens", { token, body: { label: "RO", bookId: "default", scopes: ["read"] } })).data.token;
  const roList = await mcp(env, roToken, "tools/list", {});
  assert.equal(roList.result, undefined);
  assert.equal(roList.error.code, -32001);
  assert.match(roList.error.message, /NO_CLOUD_BACKUP/);
  const call = await mcp(env, mcpToken, "tools/call", { name: "get_system_manifest", arguments: {} });
  assert.equal(call.result.isError, true);
  assert.equal(call.result.structuredContent.error.code, "NO_CLOUD_BACKUP");
  assert.ok(call.result.structuredContent.error.recoveryHint);
});

test("CPA 门户 JSON 与 HTML 都标明数据截至时间，下载带备份头", async () => {
  const env = makeEnv();
  const token = await login(env);
  const k = await deviceKernel();
  const up = await req(env, "PUT", "/v1/books/default/db", { token, raw: sliceOf(k, "default"), headers: { "X-OBB-Backup-Scope": "book", "X-OBB-Backup-Seq": "3" } });
  const link = (await req(env, "POST", "/v1/cpa/links", { token, body: { bookId: "default", year: 2026 } })).data;

  const json = await req(env, "GET", `/cpa/${link.token}?format=json`);
  assert.equal(json.status, 200);
  assert.equal(json.data.freshness.seq, 3);
  assert.ok(Math.abs(Date.parse(json.data.freshness.backup_at) - up.data.updatedAt) < 1000);

  const html = await req(env, "GET", `/cpa/${link.token}`);
  assert.equal(html.status, 200);
  assert.match(html.data, /Data as of \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC \(latest synced backup, covers sync record #3\)/);

  const file = json.data.files[0];
  const dl = await req(env, "GET", file.downloadUrl);
  assert.equal(dl.status, 200);
  assert.equal(dl.headers.get("X-OBB-Backup-At"), json.data.freshness.backup_at);
  assert.equal(dl.headers.get("X-OBB-Backup-Seq"), "3");
});
