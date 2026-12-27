// 体检 2026-12-23 H1 回归（由探针 PROBE-1 收编）：落后于检查点的设备，刚记的账不能被快照抹掉。
// 用真实 WASM 内核 + 仓库自带的 D1/R2 替身 + 网页端 CloudSync，两台设备走完整同步轮次。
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

async function req(env, method, url, body) {
  const res = await worker.fetch(new Request(`https://cloud.openbizbooks.local${url}`, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined }), env);
  return { status: res.status, data: await res.json() };
}

test("H1：另一台设备上传检查点后，落后设备离线记的 77.00 不丢，两台设备余额一致", async () => {
  const { CloudSync } = await import("../../../apps/web/src/cloud-sync.mjs");
  const env = { DB: createLocalD1(loadSchema(here)), BOOKS: createLocalR2(), DEV_MODE: "1", OBB_WASM: wasm, OBB_CAPSULES: capsules };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => worker.fetch(new Request(url, init), env);
  try {
    const device = async (id) => {
      await env.DB.prepare("DELETE FROM otp_codes").run();
      const k = await ObbKernel.load(wasm, { dbPath: `replay-${id}-${Math.random()}.sqlite` });
      const c = new CloudSync({ kernel: k, bookId: "default", capsules });
      c.baseUrl = "https://cloud.openbizbooks.local";
      const code = (await req(env, "POST", "/v1/auth/request-code", { email: "owner@example.com" })).data.devCode;
      const r = await req(env, "POST", "/v1/auth/verify-code", { email: "owner@example.com", code, deviceId: id, deviceName: "Phone", platform: "web" });
      assert.equal(r.status, 200);
      c.token = r.data.token;
      return { k, c };
    };
    const owner = (k, name, args) => k.call("tools.call", { bookId: "default", name, arguments: args, callerOrigin: OWNER, capsules, now: NOW });
    const expense = (k, key, amount) => {
      const p = owner(k, "propose_expense", { idempotency_key: key, amount, merchant: "Staples", expense_account: "8810" });
      owner(k, "resolve_proposal", { proposal_id: p.proposalId, decision: "approve" });
    };
    const balances = (k) => k.call("ledger.accountBalances", { bookId: "default" }).accounts.filter((a) => a.balanceCents).map((a) => `${a.code}:${a.balanceCents}`).join(",");
    const bank = (k) => k.call("ledger.accountBalances", { bookId: "default" }).accounts.find((a) => a.code === "1000").balanceCents;

    const A = await device("A");
    A.k.call("book.create", { bookId: "default", name: "Cloud Co", country: "CA", region: "ON", currency: "CAD", taxRegistered: true, openingBankCents: 300000, now: NOW });
    expense(A.k, "a0", "10.00");
    await A.c.syncOnce();
    const B = await device("B");
    await B.c.syncOnce();
    assert.equal(balances(B.k), balances(A.k), "前置：B 与 A 起点一致");

    // B 离开期间 A 记 120 笔，两轮同步让检查点（超过 100 条）上云。
    for (let i = 1; i <= 120; i++) expense(A.k, `a${i}`, "1.00");
    await A.c.syncOnce();
    const r2 = await A.c.syncOnce();
    const cloudBook = (await A.c.listBooks()).find((b) => b.bookId === "default");
    assert.ok(cloudBook.hasSnapshot && cloudBook.snapshotSeq > 100, `前置：云端已有检查点 ${JSON.stringify(r2)} ${JSON.stringify(cloudBook)}`);

    // B 离线记一笔 77.00 后同步。
    const bankBefore = bank(B.k);
    expense(B.k, "b-offline", "77.00");
    assert.equal(bank(B.k), bankBefore - 7700);
    const rb = await B.c.syncOnce();
    assert.ok(rb.restored.includes("default"), "前置：B 这轮确实是从快照重建的（触发条件）");
    await A.c.syncOnce();

    assert.equal(bank(A.k), bank(B.k), "两台设备银行余额必须一致（旧代码差额正好 77.00）");
    assert.equal(balances(A.k), balances(B.k));
    // 再同步一次也不重复、不丢。
    await B.c.syncOnce();
    await A.c.syncOnce();
    assert.equal(balances(A.k), balances(B.k));
    // 第三台设备从云端重建，也要看到这笔：77.00 没在任何地方丢。
    const C = await device("C");
    await C.c.syncOnce();
    assert.equal(balances(C.k), balances(A.k));
    // 这笔账在 B 本机还在：银行余额 = 起点 - 120 笔 1.00 - 77.00 后的值，即比 A 的“无 77.00”状态少 7700。
    assert.equal(bank(A.k), 300000 - 1000 - 12000 - 7700);
  } finally {
    globalThis.fetch = realFetch;
  }
});
