// 邮件确认链接登录验收（D-53，JoshLabs 标准 email-link-login.md 验收清单）。
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../src/index.js";
import { pickNumbers } from "../src/email_link.js";
import { createLocalD1, loadSchema } from "./local-env.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const makeEnv = () => ({ DB: createLocalD1(loadSchema(here)), DEV_MODE: "1" });

async function req(env, method, url, body) {
  const res = await worker.fetch(new Request(`https://cloud.openbizbooks.local${url}`, {
    method, headers: body ? { "Content-Type": "application/json", "User-Agent": "Mozilla/5.0 (Macintosh; Mac OS X) Chrome/120 Safari/537" } : {},
    body: body ? JSON.stringify(body) : undefined,
  }), env);
  const ct = res.headers.get("Content-Type") || "";
  return { status: res.status, data: ct.includes("json") ? await res.json() : await res.text(), headers: res.headers };
}
const start = (env, email = "owner@example.com") => req(env, "POST", "/v1/auth/request-code", { email });
const poll = (env, pendingId) => req(env, "POST", "/v1/auth/verify-code", { pendingId, deviceId: "web1", platform: "web" });

test("三个数互不相同且含 pick", () => {
  for (let i = 0; i < 200; i++) {
    const { pick, choices } = pickNumbers();
    assert.equal(new Set(choices).size, 3);
    assert.ok(choices.includes(pick));
    choices.forEach((n) => assert.ok(n >= 10 && n <= 99));
  }
});

test("只打开不确认：仍 pending，link-info 不回 pick", async () => {
  const env = makeEnv();
  const s = (await start(env)).data;
  assert.ok(s.pendingId && s.pick);
  const info = (await req(env, "POST", "/v1/auth/link-info", { token: s.devLinkToken })).data;
  assert.equal(info.state, "pending");
  assert.ok(info.choices.includes(s.pick));
  assert.equal(info.pick, undefined);
  assert.equal(info.email, "o***@example.com");
  assert.match(info.device, /Mac/);
  const p = await poll(env, s.pendingId);
  assert.equal(p.status, 409);
  assert.equal(p.data.code, "link_pending");
});

test("点对 → 轮询登进且只发一次会话", async () => {
  const env = makeEnv();
  const s = (await start(env)).data;
  const c = (await req(env, "POST", "/v1/auth/link-confirm", { token: s.devLinkToken, pick: s.pick })).data;
  assert.equal(c.result, "ok");
  const p = await poll(env, s.pendingId);
  assert.equal(p.status, 200);
  assert.match(p.data.token, /^jm_/);
  assert.equal(p.data.email, "owner@example.com");
  assert.equal((await poll(env, s.pendingId)).status, 401);
  assert.equal((await req(env, "POST", "/v1/auth/link-info", { token: s.devLinkToken })).data.state, "done");
  // 验证码已随确认作废
  const v = await req(env, "POST", "/v1/auth/verify-code", { email: "owner@example.com", code: s.devCode });
  assert.equal(v.status, 401);
});

test("点错 → 整条作废", async () => {
  const env = makeEnv();
  const s = (await start(env)).data;
  const info = (await req(env, "POST", "/v1/auth/link-info", { token: s.devLinkToken })).data;
  const wrong = info.choices.find((n) => n !== s.pick);
  assert.equal((await req(env, "POST", "/v1/auth/link-confirm", { token: s.devLinkToken, pick: wrong })).data.result, "wrong");
  assert.equal((await req(env, "POST", "/v1/auth/link-confirm", { token: s.devLinkToken, pick: s.pick })).data.result, "expired");
  const p = await poll(env, s.pendingId);
  assert.equal(p.status, 401);
  assert.equal(p.data.code, "link_login_expired");
});

test("重发后旧链接失效", async () => {
  const env = makeEnv();
  const s1 = (await start(env)).data;
  await env.DB.prepare("UPDATE otp_codes SET created_at = 0").run(); // 跳过 45 秒冷却
  const s2 = (await start(env)).data;
  assert.equal((await req(env, "POST", "/v1/auth/link-info", { token: s1.devLinkToken })).data.state, "expired");
  assert.equal((await poll(env, s1.pendingId)).status, 401);
  assert.equal((await req(env, "POST", "/v1/auth/link-info", { token: s2.devLinkToken })).data.state, "pending");
});

test("6 位验证码兜底照常（旧客户端不带 pendingId）", async () => {
  const env = makeEnv();
  const s = (await start(env)).data;
  const v = await req(env, "POST", "/v1/auth/verify-code", { email: "owner@example.com", code: s.devCode, deviceId: "old" });
  assert.equal(v.status, 200);
  assert.match(v.data.token, /^jm_/);
});

test("乱码不报错 + 确认页安全头", async () => {
  const env = makeEnv();
  assert.equal((await req(env, "POST", "/v1/auth/link-info", { token: "garbage" })).data.state, "expired");
  assert.equal((await req(env, "POST", "/v1/auth/link-info", {})).data.state, "expired");
  assert.equal((await req(env, "POST", "/v1/auth/link-confirm", { token: "x".repeat(43), pick: 11 })).data.result, "expired");
  assert.equal((await poll(env, "nope")).status, 401);
  const page = await req(env, "GET", "/v1/auth/confirm");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("Content-Security-Policy"), /frame-ancestors 'none'/);
  assert.equal(page.headers.get("Cache-Control"), "private, no-store");
  assert.match(page.data, /history\.replaceState/);
});
