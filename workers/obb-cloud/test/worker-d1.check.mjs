#!/usr/bin/env node
/**
 * End-to-end verification of `workers/obb-cloud` (Cloudflare Worker + D1)
 * using Node 22+'s built-in `node:sqlite` (`DatabaseSync`) as a real SQLite D1 engine!
 */
import assert from "node:assert/strict";
import { createLocalR2 } from "./local-env.mjs";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import worker from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const schemaSql = fs.readFileSync(path.join(__dirname, "../schema.sql"), "utf8");

function createLocalD1() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(schemaSql);

  const makeStmt = (sql, bound = []) => ({
    bind(...args) {
      return makeStmt(sql, args.map((v) => (v === undefined ? null : v)));
    },
    async first() {
      const stmt = sqlite.prepare(sql);
      const row = stmt.get(...bound);
      return row ? { ...row } : null;
    },
    async all() {
      const stmt = sqlite.prepare(sql);
      const rows = stmt.all(...bound).map((r) => ({ ...r }));
      return { results: rows };
    },
    async run() {
      const stmt = sqlite.prepare(sql);
      const info = stmt.run(...bound);
      return { success: true, meta: { changes: info.changes } };
    },
  });

  return {
    prepare(sql) {
      return makeStmt(sql);
    },
    async batch(stmts) {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const out = [];
        for (const s of stmts) {
          out.push(await s.run());
        }
        sqlite.exec("COMMIT");
        return out;
      } catch (e) {
        sqlite.exec("ROLLBACK");
        throw e;
      }
    },
  };
}

async function call(env, method, urlPath, { token, body } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const req = new Request(`https://cloud.openbizbooks.local${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const res = await worker.fetch(req, env);
  const data = await res.json();
  return { status: res.status, data };
}

const env = { DB: createLocalD1(), BOOKS: createLocalR2(), DEV_MODE: "1", APPLE_AUDIENCE: "com.openbizbooks.app" };

// 1. Health check
const health = await call(env, "GET", "/v1/health");
assert.equal(health.status, 200);
assert.equal(health.data.mode, "single-user-d1");

// 2. Request 6-digit OTP & sign in Device A (iPhone) + Device B (Android) simultaneously
const otpReq = await call(env, "POST", "/v1/auth/request-code", {
  body: { email: "owner@example.com" },
});
assert.equal(otpReq.status, 200);
assert.match(otpReq.data.devCode, /^\d{6}$/);

const loginA = await call(env, "POST", "/v1/auth/verify-code", {
  body: {
    email: "owner@example.com",
    code: otpReq.data.devCode,
    deviceId: "iphone-17-pro",
    deviceName: "Josh iPhone",
    platform: "iOS",
  },
});
assert.equal(loginA.status, 200);
const tokenA = loginA.data.token;

// Advance simulated OTP for Device B
env.DB.prepare("DELETE FROM otp_codes").run();
const otpReqB = await call(env, "POST", "/v1/auth/request-code", {
  body: { email: "owner@example.com" },
});
const loginB = await call(env, "POST", "/v1/auth/verify-code", {
  body: {
    email: "owner@example.com",
    code: otpReqB.data.devCode,
    deviceId: "galaxy-s25",
    deviceName: "Josh Galaxy",
    platform: "Android",
  },
});
assert.equal(loginB.status, 200);
assert.equal(loginB.data.userId, loginA.data.userId, "same single-user account");
const tokenB = loginB.data.token;

// Verify both devices remain online simultaneously (JoshBox multi-device rule)
const devList = await call(env, "GET", "/v1/devices", { token: tokenA });
assert.equal(devList.data.devices.length, 2);

// 3. Push OpLog batch from iPhone (and test retry idempotency!)
const opsBatch = [
  {
    opId: "op_001",
    bookId: "book_main",
    hlc: "001760000000001-0000-iphone",
    entityType: "transaction",
    entityId: "tx_100",
    operation: "upsert",
    payload: {
      row: { id: "tx_100", business_id: "book_main", type: "expense", date: "2026-11-20" },
      lines: [{ id: "tl_100", transaction_id: "tx_100", amount: 88.5, tax_amount: 0, itc_amount: 11.51 }],
    },
    createdAt: "2026-11-20T17:00:00Z",
  },
  {
    opId: "op_002",
    bookId: "book_main",
    hlc: "001760000000002-0001-iphone",
    entityType: "invoice",
    entityId: "inv_200",
    operation: "upsert",
    payload: {
      row: { id: "inv_200", business_id: "book_main", status: "sent", total: 1130.0 },
      lines: [{ id: "il_200", invoice_id: "inv_200", description: "Consulting", line_total: 1000.0 }],
    },
    createdAt: "2026-11-20T17:01:00Z",
  },
];

const push1 = await call(env, "POST", "/v1/sync/push", {
  token: tokenA,
  body: {
    books: [{ id: "book_main", name: "我的商业", country: "CA", currency: "CAD" }],
    ops: opsBatch,
  },
});
assert.equal(push1.status, 200);
assert.deepEqual(push1.data.acked, [
  { opId: "op_001", seq: 1 },
  { opId: "op_002", seq: 2 },
]);

// Retry exact same push -> must return identical seq 1 & 2, headSeq stays 2!
const pushRetry = await call(env, "POST", "/v1/sync/push", {
  token: tokenA,
  body: { ops: opsBatch },
});
assert.equal(pushRetry.data.headSeqs.book_main, 2);

// 4. Pull on Android Device B
const pullB = await call(env, "GET", "/v1/sync/pull?bookId=book_main&afterSeq=0", {
  token: tokenB,
});
assert.equal(pullB.status, 200);
assert.equal(pullB.data.ops.length, 2);
assert.equal(pullB.data.headSeq, 2);
assert.equal(pullB.data.ops[0].payload.lines[0].amount, 88.5);

// 5. Upload snapshot checkpoint at seq=2, push seq=3, and test brand-new Device C fast-forward!
const snapRes = await call(env, "PUT", "/v1/sync/snapshot", {
  token: tokenA,
  body: {
    bookId: "book_main",
    baseSeq: 2,
    snapshot: { schemaVersion: 2, bookId: "book_main", baseSeq: 2, tables: { transactions: [{ id: "tx_100" }] } },
  },
});
assert.equal(snapRes.status, 200);

await call(env, "POST", "/v1/sync/push", {
  token: tokenB,
  body: {
    ops: [
      {
        opId: "op_003",
        bookId: "book_main",
        hlc: "001760000000009-0000-android",
        entityType: "affair",
        entityId: "af_300",
        operation: "upsert",
        payload: { row: { id: "af_300", title: "报税提醒", priority: "urgent_important" } },
      },
    ],
  },
});

const pullNewDevice = await call(env, "GET", "/v1/sync/pull?bookId=book_main&afterSeq=0", {
  token: tokenB,
});
assert.equal(pullNewDevice.data.snapshot.baseSeq, 2, "new device receives compacted snapshot");
assert.equal(pullNewDevice.data.ops.length, 1, "plus only tail ops after snapshot");
assert.equal(pullNewDevice.data.ops[0].serverSeq, 3);

// 6. 只留邮箱登录（D-267）：第三方接口已删；第三方注册的老用户用同一邮箱登录仍是原账号
const oauthGone = await call(env, "POST", "/v1/auth/oauth", { body: { provider: "google", idToken: "x.y.z" } });
assert.notEqual(oauthGone.status, 200, "third-party sign-in removed");
await env.DB.prepare("INSERT INTO users (id, email, apple_sub, google_sub, dismissed_reminders_json, created_at, updated_at) VALUES ('usr_legacy_apple', 'legacy@example.com', 'apple-sub-1', NULL, '[]', 1, 1)").run();
const legacyReq = await call(env, "POST", "/v1/auth/request-code", { body: { email: "Legacy@Example.com" } });
const legacyLogin = await call(env, "POST", "/v1/auth/verify-code", { body: { email: "legacy@example.com", code: legacyReq.data.devCode, deviceId: "legacy" } });
assert.equal(legacyLogin.status, 200);
assert.equal(legacyLogin.data.userId, "usr_legacy_apple", "Apple-registered user keeps the same account via email");
const legacyRow = await env.DB.prepare("SELECT apple_sub FROM users WHERE id = 'usr_legacy_apple'").first();
assert.equal(legacyRow.apple_sub, "apple-sub-1", "legacy sub kept (JoshMoney merge still uses it)");
// 7. Account wipe (`DELETE /v1/account`)
const ownerRow = await env.DB.prepare("SELECT id FROM users WHERE email = 'owner@example.com'").first();
await env.DB.prepare("INSERT INTO agent_mailboxes (user_id, book_id, alias_token, enabled, created_at, rotated_at) VALUES (?, 'bk_wipe', 'alias_wipe', 1, 1, 1)").bind(ownerRow.id).run();
await call(env, "POST", "/v1/auth/request-code", { body: { email: "owner@example.com" } });
const del = await call(env, "DELETE", "/v1/account", { token: tokenA });
assert.equal(del.status, 200);
assert.equal(await env.DB.prepare("SELECT 1 FROM agent_mailboxes WHERE user_id = ?").bind(ownerRow.id).first(), null, "AI colleague mailbox wiped with the account");
assert.equal(await env.DB.prepare("SELECT 1 FROM otp_codes WHERE email = 'owner@example.com'").first(), null, "pending sign-in code wiped with the account");
assert.equal(await env.DB.prepare("SELECT 1 FROM users WHERE id = ?").bind(ownerRow.id).first(), null, "account row wiped");
const afterDel = await call(env, "GET", "/v1/books", { token: tokenB });
assert.equal(afterDel.status, 401, "all device sessions revoked and data wiped");

console.log("[obb-cloud] ALL D1 Worker multi-device OTP, OpLog push/pull, snapshot & wipe checks PASSED!");
