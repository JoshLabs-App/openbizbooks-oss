// P0-7：备份还原（归档当前、换当前备份、快照代次推进、统计对照）+
// 删单本账清 R2 全部对象（含历史）+ 删账/删号 R2 分页清理（>1000 不漏）。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../src/index.js";
import { deleteR2Prefix } from "../src/r2_cleanup.js";
import { ObbKernel } from "../kernel/obb-kernel.mjs";
import { createLocalD1, createLocalR2, loadSchema } from "./local-env.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const wasm = new WebAssembly.Module(fs.readFileSync(path.join(here, "../kernel/obb_core.wasm")));
const capsules = JSON.parse(fs.readFileSync(path.join(here, "../kernel/capsules.json"), "utf8"));
const NOW = "2026-12-26T12:00:00.000Z";
const OWNER = { type: "in_app_owner", actor_id: "owner" };

function makeEnv() {
  return { DB: createLocalD1(loadSchema(here)), BOOKS: createLocalR2(), DEV_MODE: "1", OBB_WASM: wasm, OBB_CAPSULES: capsules };
}
async function req(env, method, url, { token, body, raw, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await worker.fetch(new Request(`https://cloud.openbizbooks.local${url}`, { method, headers: h, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined) }), env);
  const ct = res.headers.get("Content-Type") || "";
  const data = ct.includes("json") ? await res.json() : new Uint8Array(await res.arrayBuffer());
  return { status: res.status, data, headers: res.headers };
}
async function login(env) {
  const code = (await req(env, "POST", "/v1/auth/request-code", { body: { email: "owner@example.com" } })).data.devCode;
  const r = await req(env, "POST", "/v1/auth/verify-code", { body: { email: "owner@example.com", code, deviceId: "phone", deviceName: "Phone", platform: "web" } });
  assert.equal(r.status, 200);
  return r.data.token;
}
async function deviceKernel() {
  const k = await ObbKernel.load(wasm, { dbPath: `p07-${Math.random()}.sqlite` });
  k.call("book.create", { bookId: "default", name: "Cloud Co", country: "CA", region: "ON", currency: "CAD", taxRegistered: false, openingBankCents: 300000, now: NOW });
  k.call("book.create", { bookId: "second", name: "Second Co", country: "CA", region: "ON", currency: "CAD", taxRegistered: false, openingBankCents: 0, now: NOW });
  return k;
}
function postExpense(k, bookId, key, amount) {
  const s = k.call("tools.call", { bookId, callerOrigin: OWNER, name: "propose_expense",
    arguments: { idempotency_key: key, amount, date: "2026-12-01", expense_account: "8523", memo: key } });
  k.call("tools.call", { bookId, callerOrigin: OWNER, name: "resolve_proposal",
    arguments: { proposal_id: s.proposalId, decision: "approve" } });
}
const sliceOf = (k, bookId) => Uint8Array.from(Buffer.from(k.call("backup.bookSlice", { bookId }).bytesBase64, "base64"));
const upload = (env, token, bookId, bytes, seq) =>
  req(env, "PUT", `/v1/books/${bookId}/db`, { token, raw: bytes, headers: { "X-OBB-Backup-Scope": "book", ...(seq != null ? { "X-OBB-Backup-Seq": String(seq) } : {}) } });

test("还原历史备份：当前先归档、快照代次推进、统计与备份对上、其它设备拉到还原快照", async () => {
  const env = makeEnv();
  const token = await login(env);
  const k = await deviceKernel();
  postExpense(k, "default", "e1", "50.00");
  const v1 = sliceOf(k, "default");
  await req(env, "POST", "/v1/sync/push", { token, body: { books: [{ id: "default", name: "Cloud Co", country: "CA", currency: "CAD" }], ops: [{ bookId: "default", opId: "op-1", hlc: "1", entityType: "x", entityId: "op-1", operation: "upsert", payload: {} }] } });
  assert.equal((await upload(env, token, "default", v1, 1)).status, 200);
  // 备份之后又记一笔并上传，v1 进历史。
  postExpense(k, "default", "e2", "999.00");
  assert.equal((await upload(env, token, "default", sliceOf(k, "default"), 1)).status, 200);
  const list = (await req(env, "GET", "/v1/books/default/backups", { token })).data.backups;
  assert.equal(list.length, 2);
  const history = list[1];
  assert.notEqual(history.version, "current");

  const r = await req(env, "POST", "/v1/books/default/backups/restore", { token, body: { version: history.version } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.headSeq, 2, "head 推进一代");
  assert.equal(r.data.stats.transactionCount, 1, "还原到 v1 的笔数（一笔支出）");
  assert.ok(r.data.stats.accounts.length > 0);

  // 当前备份已换成 v1；还原前的状态归档进了历史（还能换回来）。
  const cur = await req(env, "GET", "/v1/books/default/db", { token });
  assert.deepEqual([...cur.data], [...v1]);
  const list2 = (await req(env, "GET", "/v1/books/default/backups", { token })).data.backups;
  assert.equal(list2.length, 3, "current=v1 + 历史里有还原前状态与更早的 v1");
  assert.equal(list2[0].seq, 2);

  // 其它设备（游标在旧 head=1）拉取时拿到还原快照，整体换账。
  const pull = (await req(env, "GET", "/v1/sync/pull?bookId=default&afterSeq=1", { token })).data;
  assert.ok(pull.snapshot, "snapshot present");
  assert.equal(pull.snapshot.baseSeq, 2);
  assert.equal(pull.headSeq, 2);
  const txs = pull.snapshot.tables.transactions || [];
  assert.equal(txs.length, 1, "快照里是还原后的交易");

  // 不存在的版本明确 404，不动现状。
  const bad = await req(env, "POST", "/v1/books/default/backups/restore", { token, body: { version: "1234567890123-abcdefabcdef" } });
  assert.equal(bad.status, 404);
  const cur2 = await req(env, "GET", "/v1/books/default/db", { token });
  assert.deepEqual([...cur2.data], [...v1]);
});

test("删单本账：R2 该账对象清零（含历史/快照），他账不受影响，D1 关联行清掉", async () => {
  const env = makeEnv();
  const token = await login(env);
  const k = await deviceKernel();
  postExpense(k, "default", "e1", "50.00");
  await upload(env, token, "default", sliceOf(k, "default"), 0);
  postExpense(k, "default", "e2", "60.00");
  await upload(env, token, "default", sliceOf(k, "default"), 0); // 产生一份历史
  await upload(env, token, "second", sliceOf(k, "second"), 0);
  // 同步快照 + 排队提议 + CPA 链接 + 外部连接
  const snap = k.call("sync.exportSnapshot", { bookId: "default" });
  await req(env, "PUT", "/v1/sync/snapshot", { token, body: { bookId: "default", baseSeq: 0, snapshot: snap } });
  const mcp = await req(env, "POST", "/v1/mcp/tokens", { token, body: { label: "Claude", bookId: "default" } });
  assert.equal(mcp.status, 200);
  const keysBefore = [...env.BOOKS.store.keys()];
  assert.ok(keysBefore.some((x) => x.includes("/backups/default/")), "历史备份存在");
  assert.ok(keysBefore.some((x) => x.endsWith("/books/default.sqlite")));
  assert.ok(keysBefore.some((x) => x.endsWith("/snapshots/default.json")));

  const r = await req(env, "DELETE", "/v1/books/default", { token });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(r.data.r2ObjectsDeleted >= 3, `deleted ${r.data.r2ObjectsDeleted}`);
  const left = [...env.BOOKS.store.keys()];
  assert.ok(!left.some((x) => x.includes("default")), `R2 无该账对象，剩：${left.join(",")}`);
  assert.ok(left.some((x) => x.endsWith("/books/second.sqlite")), "他账备份还在");
  // 备份清单为空、账本列表不再出现、绑该账的令牌失效。
  assert.deepEqual((await req(env, "GET", "/v1/books/default/backups", { token })).data.backups, []);
  const books = (await req(env, "GET", "/v1/books", { token })).data.books;
  assert.ok(!books.some((b) => b.bookId === "default"));
  const conns = (await req(env, "GET", "/v1/mcp/connections", { token })).data.connections || [];
  assert.ok(!conns.some((c) => c.bookId === "default"), "外部 AI 连接已清");
});

test("R2 分页清理：2500 个对象删干净（删号路径同理）", async () => {
  const env = makeEnv();
  for (let i = 0; i < 2500; i++) await env.BOOKS.put(`users/u1/backups/b/${String(i).padStart(13, "0")}-aaaaaaaaaaaa.sqlite`, new Uint8Array([1]));
  await env.BOOKS.put("users/u2/books/keep.sqlite", new Uint8Array([1]));
  const n = await deleteR2Prefix(env, "users/u1/");
  assert.equal(n, 2500);
  assert.deepEqual([...env.BOOKS.store.keys()], ["users/u2/books/keep.sqlite"]);

  // 删号端到端：超过一页的对象也清零。
  const token = await login(env);
  const me = await env.DB.prepare("SELECT id FROM users").first();
  for (let i = 0; i < 1500; i++) await env.BOOKS.put(`users/${me.id}/backups/x/${i}.sqlite`, new Uint8Array([1]));
  const r = await req(env, "DELETE", "/v1/account", { token });
  assert.equal(r.status, 200);
  assert.ok(![...env.BOOKS.store.keys()].some((x) => x.startsWith(`users/${me.id}/`)), "删号后 R2 无该用户对象");
});
