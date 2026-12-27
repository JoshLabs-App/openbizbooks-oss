// 用途：实测 bug 回归——dry_run 只模拟不排队不通知；登录只保留数字点选（无 6 位验证码入口）。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../src/index.js";
import { ObbKernel } from "../kernel/obb-kernel.mjs";
import { otpEmailContent } from "../src/auth.js";
import { createLocalD1, createLocalR2, loadSchema } from "./local-env.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const wasm = new WebAssembly.Module(fs.readFileSync(path.join(here, "../kernel/obb_core.wasm")));
const capsules = JSON.parse(fs.readFileSync(path.join(here, "../kernel/capsules.json"), "utf8"));
const NOW = "2026-12-27T12:00:00.000Z";
const makeEnv = () => ({ DB: createLocalD1(loadSchema(here)), BOOKS: createLocalR2(), DEV_MODE: "1", OBB_WASM: wasm, OBB_CAPSULES: capsules });

async function req(env, method, url, { token, body, raw, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let payload = raw;
  if (body !== undefined) { h["Content-Type"] = "application/json"; payload = JSON.stringify(body); }
  const res = await worker.fetch(new Request(`https://cloud.openbizbooks.local${url}`, { method, headers: h, body: payload }), env);
  const ct = res.headers.get("Content-Type") || "";
  return { status: res.status, data: ct.includes("json") ? await res.json() : await res.text() };
}
const mcp = (env, token, name, args) =>
  req(env, "POST", "/mcp", { token, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } });

async function setup(env) {
  const s = (await req(env, "POST", "/v1/auth/request-code", { body: { email: "owner@example.com" } })).data;
  await req(env, "POST", "/v1/auth/link-confirm", { body: { token: s.devLinkToken, pick: s.pick } });
  const token = (await req(env, "POST", "/v1/auth/verify-code", { body: { pendingId: s.pendingId, deviceId: "phone", platform: "web" } })).data.token;
  const k = await ObbKernel.load(wasm, { dbPath: `dry-${Math.random()}.sqlite` });
  k.call("book.create", { bookId: "default", name: "Cloud Co", country: "CA", region: "ON", currency: "CAD", taxRegistered: true, openingBankCents: 300000, now: NOW });
  const slice = Uint8Array.from(Buffer.from(k.call("backup.bookSlice", { bookId: "default" }).bytesBase64, "base64"));
  await req(env, "PUT", "/v1/books/default/db", { token, raw: slice, headers: { "X-OBB-Backup-Scope": "book" } });
  const ai = (await req(env, "POST", "/v1/mcp/tokens", { token, body: { label: "AI", bookId: "default", scopes: ["read", "propose"] } })).data.token;
  return { token, ai };
}

test("dry_run propose_expense/income/file: preview only, inbox stays empty, no key needed", async () => {
  const env = makeEnv();
  const { token, ai } = await setup(env);
  const exp = await mcp(env, ai, "propose_expense", { dry_run: true, amount: "113.00", merchant: "Home Depot", expense_account: "8810", date: "2026-12-27" });
  const sc = exp.data.result.structuredContent;
  assert.equal(sc.dryRun, true, JSON.stringify(exp.data));
  assert.equal(sc.queued, false);
  assert.equal(sc.proposalId, null);
  assert.ok(sc.card, "dry run still returns the computed card");
  const inv = await mcp(env, ai, "propose_income_or_payment", { dry_run: true, amount: "1130.00", customer: "Acme Corp", date: "2026-12-27" });
  assert.equal(inv.data.result.structuredContent.dryRun, true, JSON.stringify(inv.data));
  assert.equal(inv.data.result.structuredContent.queued, false);
  const file = await mcp(env, ai, "upload_file", { dry_run: true, filename: "r.jpg", content_base64: Buffer.from("x").toString("base64") });
  assert.equal(file.data.result.structuredContent.dryRun, true, JSON.stringify(file.data));
  const inbox = await req(env, "GET", "/v1/books/default/mcp-inbox", { token });
  assert.equal(inbox.data.items.length, 0, "dry runs must not queue anything");
  const files = await env.DB.prepare("SELECT count(*) AS n FROM mcp_files").first().catch(() => ({ n: 0 }));
  assert.equal(files.n, 0, "dry run file upload stores nothing");
  // real call afterwards with a key still queues normally
  const real = await mcp(env, ai, "propose_expense", { idempotency_key: "real-1", amount: "113.00", merchant: "Home Depot", expense_account: "8810", date: "2026-12-27" });
  assert.equal(real.data.result.structuredContent.queued, true);
});

test("login email shows number matching only, no 6-digit code", () => {
  for (const lang of ["en", "zh"]) {
    const c = otpEmailContent("123456", "https://cloud.example.ca/confirm?token=x", lang);
    assert.doesNotMatch(c.text + c.button + c.subject, /123456/);
    assert.doesNotMatch(c.text, /6-digit|6 位验证码|enter this code|输入验证码/i);
  }
});

test("oauth authorize page has no code input; authorize/login rejects code-only login", async () => {
  const env = makeEnv();
  const reg = await req(env, "POST", "/oauth/register", { body: { client_name: "Test AI", redirect_uris: ["https://ai.example/cb"] } });
  const clientId = reg.data.client_id;
  assert.ok(clientId, JSON.stringify(reg.data));
  const q = new URLSearchParams({
    client_id: clientId, redirect_uri: "https://ai.example/cb", response_type: "code",
    code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", code_challenge_method: "S256", scope: "read propose",
  });
  const page = await req(env, "GET", `/oauth/authorize?${q}`);
  assert.equal(page.status, 200);
  assert.doesNotMatch(page.data, /6 位验证码|6-digit code|id="code"/);
  assert.match(page.data, /pick/);
  const codeOnly = await req(env, "POST", "/oauth/authorize/login", { body: { email: "owner@example.com", code: "123456" } });
  assert.equal(codeOnly.status, 400);
});
