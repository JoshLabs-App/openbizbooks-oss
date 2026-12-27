// 体检 2026-12-23 H2 回归（由探针 PROBE-2 收编）：先记账后登录，本机条目不能被抹掉，也不能被并进云端同名账本。
// 已决定的做法：本机账本有内容、云端有同编号账本 → 本机账本整本另存为新账本，云端账本原样，不做静默合并。
// 第二部分（换账号登录）：甲登录并同步后退出、乙在同一台设备登录，甲的条目不能进乙的云端账本，也不能丢。
// 用真实 WASM 内核 + 仓库自带的 D1/R2 替身 + 网页端 CloudSync，登录后的同步轮次与网页端 syncNow 的顺序一致。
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
const NO_GUARD = process.env.H2_NO_GUARD === "1"; // 只用来演示修之前的现状
const NO_ACCOUNT_MEMORY = process.env.H2_NO_ACCOUNT === "1"; // 只用来演示「不记上一次登录账号」的现状

async function req(env, method, url, body) {
  const res = await worker.fetch(new Request(`https://cloud.openbizbooks.local${url}`, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined }), env);
  return { status: res.status, data: await res.json() };
}

async function world(fn) {
  const { CloudSync } = await import("../../../apps/web/src/cloud-sync.mjs");
  const { setAsideLocalBooks } = await import("../../../apps/web/src/login-book-guard.mjs");
  const env = { DB: createLocalD1(loadSchema(here)), BOOKS: createLocalR2(), DEV_MODE: "1", OBB_WASM: wasm, OBB_CAPSULES: capsules };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => worker.fetch(new Request(url, init), env);
  try {
    const device = async (id) => {
      const k = await ObbKernel.load(wasm, { dbPath: `h2-${id}-${Math.random()}.sqlite` });
      const c = new CloudSync({ kernel: k, bookId: "default", capsules });
      c.baseUrl = "https://cloud.openbizbooks.local";
      const mem = new Map();
      return { k, c, id, store: { getItem: (key) => mem.get(key) ?? null, setItem: (key, v) => mem.set(key, String(v)) } };
    };
    const signIn = async (d, email = "owner@example.com") => {
      await env.DB.prepare("DELETE FROM otp_codes").run();
      const code = (await req(env, "POST", "/v1/auth/request-code", { email })).data.devCode;
      const r = await req(env, "POST", "/v1/auth/verify-code", { email, code, deviceId: d.id, deviceName: "Phone", platform: "web" });
      assert.equal(r.status, 200);
      d.c.token = r.data.token;
      d.c.email = email;
    };
    // 与网页端 syncNow 同序：先过「撞车保护」，再同步。
    const syncAsWebDoes = async (d) => {
      const guard = NO_GUARD ? { moved: [], backup: null } : await setAsideLocalBooks({ cloud: d.c, kernel: d.k, now: NOW, store: NO_ACCOUNT_MEMORY ? null : d.store });
      return { ...(await d.c.syncOnce()), guard };
    };
    await fn({ env, device, signIn, syncAsWebDoes });
  } finally {
    globalThis.fetch = realFetch;
  }
}

const owner = (k, bookId, name, args) => k.call("tools.call", { bookId, name, arguments: args, callerOrigin: OWNER, capsules, now: NOW });
function expense(k, bookId, key, amount, date, account = "8810") {
  const p = owner(k, bookId, "propose_expense", { idempotency_key: key, amount, date, merchant: `M-${key}`, expense_account: account });
  owner(k, bookId, "resolve_proposal", { proposal_id: p.proposalId, decision: "approve" });
}
function createBook(k, bookId, name, opening = 0) {
  k.call("book.create", { bookId, name, country: "CA", region: "ON", currency: "CAD", taxRegistered: true, openingBankCents: opening, now: NOW });
}
/** 一本账里每条交易的「日期 / 总额 / 各行 科目编号:借:贷」，排好序，用来逐条比。 */
function entries(k, bookId) {
  const s = k.call("sync.exportSnapshot", { bookId }).tables;
  const code = new Map(s.accounts.map((a) => [a.id, a.code]));
  return s.transactions.map((t) => `${t.date}|${t.total_cents}|` + s.transaction_lines.filter((l) => l.transaction_id === t.id).map((l) => `${code.get(l.account_id)}:${l.debit_cents}:${l.credit_cents}`).sort().join(",")).sort();
}
const bookIds = (k) => k.call("sync.preparePush", { limit: 0 }).books.map((b) => b.id).sort();
const THREE = [["l1", "55.00", "2026-11-03"], ["l2", "12.50", "2026-11-09"], ["l3", "99.99", "2026-11-15"]];

test("H2：未登录记 3 条，登录有同编号账本的账号：3 条完整留在新账本，云端原账本不变", async () => {
  await world(async ({ env, device, signIn, syncAsWebDoes }) => {
    const A = await device("A");
    await signIn(A);
    createBook(A.k, "default", "Cloud Co", 300000);
    expense(A.k, "default", "a0", "10.00", "2026-11-01");
    await A.c.syncOnce();
    const cloudBefore = entries(A.k, "default");
    assert.equal(cloudBefore.length, 1);

    // B：新设备，未登录就记 3 条（账本编号同样叫 default）。
    const B = await device("B");
    createBook(B.k, "default", "My Business");
    for (const [key, amount, date] of THREE) expense(B.k, "default", key, amount, date);
    const mine = entries(B.k, "default");
    assert.equal(mine.length, 3);

    await signIn(B);
    const r = await syncAsWebDoes(B);
    await A.c.syncOnce();
    await B.c.syncOnce();

    // 云端的 default：内容不变（还是 A 的那 1 条），两台设备看到的一致。
    assert.deepEqual(entries(A.k, "default"), cloudBefore, "云端原账本条目数和内容不变（A 端）");
    assert.deepEqual(entries(B.k, "default"), cloudBefore, "云端原账本在 B 上也是原样");
    // 本机 3 条：在一本新账本里，金额、日期、科目逐条相等。
    assert.equal(r.guard.moved.length, 1);
    const moved = r.guard.moved[0];
    assert.equal(moved.fromBookId, "default");
    assert.notEqual(moved.toBookId, "default");
    assert.equal(moved.transactions, 3);
    assert.deepEqual(entries(B.k, moved.toBookId), mine, "本机 3 条逐条相等");
    assert.ok(r.guard.backup instanceof Uint8Array && r.guard.backup.length > 0, "挪动前整库备份");
    // 新账本也上了云：A 也能看到它，里面同样是这 3 条。
    assert.ok(bookIds(A.k).includes(moved.toBookId), "新账本同步到了别的设备");
    assert.deepEqual(entries(A.k, moved.toBookId), mine);
    // 再同步几轮也不重复、不再挪。
    const again = await syncAsWebDoes(B);
    assert.equal(again.guard.moved.length, 0);
    await A.c.syncOnce();
    assert.deepEqual(entries(B.k, moved.toBookId), mine);
    assert.deepEqual(entries(A.k, "default"), cloudBefore);
    // 云端 D1 里 default 账本的流水里没有这 3 条。
    const cloud = (await A.c.listBooks()).map((b) => b.bookId).sort();
    assert.deepEqual(cloud, ["default", moved.toBookId].sort());
  });
});

test("H2：本机账本是空的时登录，行为不变（直接用云端账本，不另存）", async () => {
  await world(async ({ device, signIn, syncAsWebDoes }) => {
    const A = await device("A");
    await signIn(A);
    createBook(A.k, "default", "Cloud Co", 300000);
    expense(A.k, "default", "a0", "10.00", "2026-11-01");
    await A.c.syncOnce();
    const B = await device("B");
    createBook(B.k, "default", "My Business"); // 只建了账本，没记账
    await signIn(B);
    const r = await syncAsWebDoes(B);
    assert.equal(r.guard.moved.length, 0);
    assert.deepEqual(bookIds(B.k), ["default"]);
    assert.deepEqual(entries(B.k, "default"), entries(A.k, "default"));
  });
});

test("H2：已登录用户两台设备的正常同步，行为不变（同一本账、不另存、不丢）", async () => {
  await world(async ({ device, signIn, syncAsWebDoes }) => {
    const A = await device("A");
    await signIn(A);
    createBook(A.k, "default", "Cloud Co", 300000);
    expense(A.k, "default", "a0", "10.00", "2026-11-01");
    await syncAsWebDoes(A);
    const B = await device("B");
    await signIn(B);
    let rb = await syncAsWebDoes(B); // B 首次：本机没有任何账本，直接拿云端的
    assert.equal(rb.guard.moved.length, 0);
    expense(B.k, "default", "b1", "20.00", "2026-11-02");
    expense(A.k, "default", "a1", "30.00", "2026-11-03");
    for (let i = 0; i < 2; i++) { await syncAsWebDoes(A); rb = await syncAsWebDoes(B); assert.equal(rb.guard.moved.length, 0); }
    await syncAsWebDoes(A);
    assert.equal(entries(A.k, "default").length, 3);
    assert.deepEqual(entries(A.k, "default"), entries(B.k, "default"));
    assert.deepEqual(bookIds(A.k), ["default"]);
    assert.deepEqual(bookIds(B.k), ["default"]);
  });
});

test("H2：同一台设备退出再登录，本机账本已经同步过，不会被当成撞车另存", async () => {
  await world(async ({ device, signIn, syncAsWebDoes }) => {
    const A = await device("A");
    await signIn(A);
    createBook(A.k, "default", "Cloud Co", 300000);
    expense(A.k, "default", "a0", "10.00", "2026-11-01");
    await syncAsWebDoes(A);
    await syncAsWebDoes(A); // 拉过一轮，游标 > 0
    A.c.signOut();
    expense(A.k, "default", "a1", "11.00", "2026-11-02"); // 退出期间记一笔
    await signIn(A);
    const r = await syncAsWebDoes(A);
    assert.equal(r.guard.moved.length, 0);
    assert.deepEqual(bookIds(A.k), ["default"]);
    assert.equal(entries(A.k, "default").length, 2);
    const B = await device("B");
    await signIn(B);
    await syncAsWebDoes(B);
    assert.deepEqual(entries(B.k, "default"), entries(A.k, "default"));
  });
});

const localBooksOf = (k) => k.call("sync.preparePush", { limit: 0, includeLocalOnly: true }).books;

async function accountSwitchWorld(bobHasCloudBook, fn) {
  await world(async (w) => {
    const { device, signIn, syncAsWebDoes } = w;
    // 这台设备 D：甲登录，记 2 条并同步（两轮，拉取游标 > 0），然后退出。
    const D = await device("D");
    await signIn(D, "alice@example.com");
    createBook(D.k, "default", "Alice Co", 100000);
    expense(D.k, "default", "al1", "21.00", "2026-11-02");
    expense(D.k, "default", "al2", "34.50", "2026-11-06");
    await syncAsWebDoes(D);
    await syncAsWebDoes(D);
    const aliceEntries = entries(D.k, "default");
    assert.equal(aliceEntries.length, 2);
    D.c.signOut();
    // 乙：另一台设备上，云端有（或没有）自己的 default。
    const BOB = await device("BOB");
    await signIn(BOB, "bob@example.com");
    if (bobHasCloudBook) {
      createBook(BOB.k, "default", "Bob Co", 500000);
      expense(BOB.k, "default", "bo1", "9.00", "2026-11-04");
      await syncAsWebDoes(BOB);
    }
    await fn({ ...w, D, BOB, aliceEntries });
  });
}

test("H2 换账号：甲登录记 2 条同步后退出，乙在同一台设备登录，乙的云端账本里没有甲的条目，甲的 2 条仍在本机且逐条相等", async () => {
  await accountSwitchWorld(true, async ({ device, signIn, syncAsWebDoes, D, BOB, aliceEntries }) => {
    const bobOnly = entries(BOB.k, "default");
    await signIn(D, "bob@example.com");
    const r = await syncAsWebDoes(D);
    await syncAsWebDoes(D);
    await syncAsWebDoes(BOB);
    // 乙的云端：只有乙自己的账本和条目。
    assert.deepEqual(entries(BOB.k, "default"), bobOnly, "乙的云端账本里没有甲的条目");
    assert.deepEqual((await BOB.c.listBooks()).map((b) => b.bookId), ["default"], "甲的账本没有出现在乙的云端");
    assert.deepEqual(entries(D.k, "default"), bobOnly, "这台设备上乙的 default 就是乙的云端账本");
    // 甲的 2 条还在本机：另存成一本仅在本机的账本，逐条相等。
    assert.equal(r.guard.foreign, true);
    assert.equal(r.guard.moved.length, 1);
    assert.equal(r.guard.moved[0].localOnly, true);
    const aside = localBooksOf(D.k).find((b) => b.localOnly);
    assert.ok(aside, "本机有一本仅在本机的账本");
    assert.deepEqual(entries(D.k, aside.id), aliceEntries, "甲的条目逐条相等");
    assert.ok(r.guard.backup.length > 0, "挪动前整库备份");
    assert.ok(!bookIds(D.k).includes(aside.id), "同步用的账本清单不含它");
    // 在这本账里继续记账也不会上传到乙。
    expense(D.k, aside.id, "al3", "5.00", "2026-11-08");
    await syncAsWebDoes(D);
    await syncAsWebDoes(BOB);
    assert.deepEqual((await BOB.c.listBooks()).map((b) => b.bookId), ["default"]);
    assert.deepEqual(entries(BOB.k, "default"), bobOnly);
    // 甲的云端原样（甲在另一台设备登录，看到的还是 2 条）。
    const A2 = await device("A2");
    await signIn(A2, "alice@example.com");
    await syncAsWebDoes(A2);
    assert.deepEqual(entries(A2.k, "default"), aliceEntries, "甲的云端账本不变");
    assert.deepEqual(bookIds(A2.k), ["default"]);
  });
});

test("H2 换账号：乙的云端什么都没有时，甲的账本也只留在本机，乙的云端仍是空的", async () => {
  await accountSwitchWorld(false, async ({ signIn, syncAsWebDoes, D, BOB, aliceEntries }) => {
    await signIn(D, "bob@example.com");
    await syncAsWebDoes(D);
    await syncAsWebDoes(D);
    await syncAsWebDoes(BOB);
    assert.deepEqual(await BOB.c.listBooks(), [], "乙的云端没有任何账本");
    const aside = localBooksOf(D.k).find((b) => b.localOnly);
    assert.deepEqual(entries(D.k, aside.id), aliceEntries);
  });
});

test("H2 换账号：甲再登录回来，乙留在本机的账本同样不进甲的云端；甲的云端账本不被乙污染", async () => {
  await accountSwitchWorld(true, async ({ device, signIn, syncAsWebDoes, D, BOB, aliceEntries }) => {
    await signIn(D, "bob@example.com");
    await syncAsWebDoes(D);
    await syncAsWebDoes(D);
    D.c.signOut();
    await signIn(D, "alice@example.com");
    const r = await syncAsWebDoes(D);
    await syncAsWebDoes(D);
    assert.equal(r.guard.foreign, true);
    assert.deepEqual(entries(D.k, "default"), aliceEntries, "甲回来后拿到的是甲自己的云端账本");
    const asides = localBooksOf(D.k).filter((b) => b.localOnly);
    assert.equal(asides.length, 2, "甲、乙各一本仅在本机的账本，都没丢");
    assert.deepEqual(bookIds(D.k), ["default"]);
    assert.deepEqual((await D.c.listBooks()).map((x) => x.bookId), ["default"], "甲的云端只有自己的账本");
    const A3 = await device("A3");
    await signIn(A3, "alice@example.com");
    await syncAsWebDoes(A3);
    assert.deepEqual(entries(A3.k, "default"), aliceEntries);
    await syncAsWebDoes(BOB);
    assert.equal(entries(BOB.k, "default").length, 1, "乙的云端仍只有乙自己的 1 条");
  });
});
