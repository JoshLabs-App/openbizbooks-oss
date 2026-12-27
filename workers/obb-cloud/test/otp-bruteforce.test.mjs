// 验证码登录防暴力破解验收（体检 H4）：并发错码只校验至多 5 次、上限后作废；发码按邮箱与来源限速。
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../src/index.js";
import { createLocalD1, loadSchema } from "./local-env.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const makeEnv = () => ({ DB: createLocalD1(loadSchema(here)), DEV_MODE: "1" });

async function req(env, url, body, ip) {
  const headers = { "Content-Type": "application/json", "User-Agent": "Mozilla/5.0 (Macintosh; Mac OS X) Chrome/120 Safari/537" };
  if (ip) headers["CF-Connecting-IP"] = ip;
  const res = await worker.fetch(new Request(`https://cloud.openbizbooks.local${url}`, { method: "POST", headers, body: JSON.stringify(body) }), env);
  return { status: res.status, data: await res.json() };
}
const request = (env, email, ip) => req(env, "/v1/auth/request-code", { email }, ip);
const verify = (env, email, code) => req(env, "/v1/auth/verify-code", { email, code, deviceId: "d1", platform: "web" });
const skipCooldown = (env, email) => env.DB.prepare("UPDATE otp_codes SET created_at = created_at - 60000 WHERE email = ?").bind(email).run();
const wrongOf = (right) => (right === "000000" ? "000001" : "000000");

test("并发 20 个错码：真正被校验的不超过 5 次，其余被拒", async () => {
  const env = makeEnv();
  const email = "owner@example.com";
  const { data } = await request(env, email);
  const bad = wrongOf(data.devCode);
  const rs = await Promise.all(Array.from({ length: 20 }, () => verify(env, email, bad)));
  const checked = rs.filter((r) => r.status === 401 && r.data.error === "验证码不正确").length;
  const refused = rs.filter((r) => r.status === 429).length;
  assert.ok(checked <= 5, `被校验 ${checked} 次，应不超过 5`);
  assert.equal(checked + refused, 20, "其余必须是 429 拒绝");
  const row = await env.DB.prepare("SELECT attempts FROM otp_codes WHERE email = ?").bind(email).first();
  assert.ok(row.attempts <= 5);
});

test("达到上限后验证码作废：正确的码也不能用", async () => {
  const env = makeEnv();
  const email = "owner@example.com";
  const { data } = await request(env, email);
  await Promise.all(Array.from({ length: 20 }, () => verify(env, email, wrongOf(data.devCode))));
  const ok = await verify(env, email, data.devCode);
  assert.equal(ok.status, 429);
  assert.equal(ok.data.token, undefined);
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM sessions").first()).n, 0);
});

test("没到上限时正确的码仍可登录，且只发一次会话（并发正确码）", async () => {
  const env = makeEnv();
  const email = "owner@example.com";
  const { data } = await request(env, email);
  assert.equal((await verify(env, email, wrongOf(data.devCode))).status, 401);
  const rs = await Promise.all(Array.from({ length: 5 }, () => verify(env, email, data.devCode)));
  assert.equal(rs.filter((r) => r.status === 200).length, 1);
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM sessions").first()).n, 1);
});

test("同一邮箱并发发码：45 秒冷却内只放行 1 个", async () => {
  const env = makeEnv();
  const rs = await Promise.all(Array.from({ length: 10 }, () => request(env, "owner@example.com")));
  assert.equal(rs.filter((r) => r.status === 200).length, 1);
  assert.equal(rs.filter((r) => r.status === 429).length, 9);
});

test("同一邮箱每小时发码有上限，超过明确提示；换邮箱不受影响", async () => {
  const env = makeEnv();
  const email = "owner@example.com";
  let okCount = 0;
  let last;
  for (let i = 0; i < 10; i++) {
    last = await request(env, email);
    if (last.status === 200) okCount++;
    else break;
    await skipCooldown(env, email);
  }
  assert.equal(okCount, 6);
  assert.equal(last.status, 429);
  assert.match(last.data.error, /该邮箱/);
  assert.equal((await request(env, "other@example.com")).status, 200);
});

test("被限速的请求不会重置已有验证码的错误次数", async () => {
  const env = makeEnv();
  const email = "owner@example.com";
  let data;
  for (let i = 0; i < 6; i++) { data = (await request(env, email)).data; await skipCooldown(env, email); }
  await verify(env, email, wrongOf(data.devCode));
  const r = await request(env, email);
  assert.equal(r.status, 429);
  assert.equal((await env.DB.prepare("SELECT attempts FROM otp_codes WHERE email = ?").bind(email).first()).attempts, 1);
});

test("同一来源（IP）每小时发码有上限，换来源不受影响", async () => {
  const env = makeEnv();
  const results = [];
  for (let i = 0; i < 25; i++) results.push((await request(env, `u${i}@example.com`, "203.0.113.7")).status);
  assert.equal(results.filter((s) => s === 200).length, 20);
  const blocked = await request(env, "u99@example.com", "203.0.113.7");
  assert.equal(blocked.status, 429);
  assert.match(blocked.data.error, /网络/);
  assert.equal((await request(env, "u99@example.com", "203.0.113.8")).status, 200);
});

test("正常用户流程不变：发码、确认链接登录、验证码兜底都照常", async () => {
  const env = makeEnv();
  const { status, data } = await request(env, "owner@example.com", "203.0.113.9");
  assert.equal(status, 200);
  assert.ok(data.pendingId && data.pick && data.expiresInSeconds === 600);
  const v = await verify(env, "owner@example.com", data.devCode);
  assert.equal(v.status, 200);
  assert.match(v.data.token, /^jm_/);
});

test("被限速时返回还要等多少秒（解锁时间），邮箱与来源两种都有", async () => {
  const env = makeEnv();
  const email = "owner@example.com";
  for (let i = 0; i < 6; i++) { await request(env, email); await skipCooldown(env, email); }
  // 把最早一条发码记录挪到 40 分钟前：约 20 分钟后解锁
  await env.DB.prepare("UPDATE email_link_logins SET created_at = created_at - 40*60*1000 WHERE rowid = (SELECT rowid FROM email_link_logins WHERE email = ? ORDER BY created_at ASC LIMIT 1)").bind(email).run();
  const r = await request(env, email);
  assert.equal(r.status, 429);
  assert.equal(r.data.code, "otp_rate_limited");
  assert.ok(r.data.retryAfterSec >= 19 * 60 && r.data.retryAfterSec <= 20 * 60 + 1, `retryAfterSec=${r.data.retryAfterSec}`);
  assert.match(r.data.error, /20 分钟/);

  const env2 = makeEnv();
  for (let i = 0; i < 20; i++) await request(env2, `u${i}@example.com`, "203.0.113.7");
  const b = await request(env2, "u99@example.com", "203.0.113.7");
  assert.equal(b.status, 429);
  assert.ok(b.data.retryAfterSec > 59 * 60 && b.data.retryAfterSec <= 60 * 60, `retryAfterSec=${b.data.retryAfterSec}`);
});

test("冷却中的 429 也带剩余秒数", async () => {
  const env = makeEnv();
  await request(env, "owner@example.com");
  const r = await request(env, "owner@example.com");
  assert.equal(r.status, 429);
  assert.ok(r.data.retryAfterSec > 40 && r.data.retryAfterSec <= 45);
});
