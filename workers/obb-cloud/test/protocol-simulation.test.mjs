// 用途：协议级全链路模拟（真实平台账号操作留给用户）：
// OAuth 注册 → 数字点选登录 → 批准 → token → initialize/tools/list → dry_run 不排队 →
// propose 排队 → get_proposal_status → upload_file → get_file_status。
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
const NOW = "2026-12-27T12:00:00.000Z";
const makeEnv = () => ({ DB: createLocalD1(loadSchema(here)), BOOKS: createLocalR2(), DEV_MODE: "1", OBB_WASM: wasm, OBB_CAPSULES: capsules });

async function req(env, method, url, { token, body, raw, form } = {}) {
  const h = {};
  if (token) h.Authorization = `Bearer ${token}`;
  let payload = raw;
  if (form) { h["Content-Type"] = "application/x-www-form-urlencoded"; payload = new URLSearchParams(form).toString(); }
  else if (body !== undefined) { h["Content-Type"] = "application/json"; payload = JSON.stringify(body); }
  const res = await worker.fetch(new Request(`https://cloud.openbizbooks.local${url}`, { method, headers: h, body: payload }), env);
  const ct = res.headers.get("Content-Type") || "";
  return { status: res.status, data: ct.includes("json") ? await res.json() : await res.text() };
}
const mcp = (env, token, method, params) =>
  req(env, "POST", "/mcp", { token, body: { jsonrpc: "2.0", id: 1, method, params } });
const call = (env, token, name, args) => mcp(env, token, "tools/call", { name, arguments: args });

test("protocol simulation: OAuth number-match -> token -> dry_run -> propose -> file", async () => {
  const env = makeEnv();
  // owner + book backup
  const s = (await req(env, "POST", "/v1/auth/request-code", { body: { email: "owner@example.com" } })).data;
  await req(env, "POST", "/v1/auth/link-confirm", { body: { token: s.devLinkToken, pick: s.pick } });
  const owner = (await req(env, "POST", "/v1/auth/verify-code", { body: { pendingId: s.pendingId, deviceId: "phone", platform: "web" } })).data.token;
  const k = await ObbKernel.load(wasm, { dbPath: `sim-${Math.random()}.sqlite` });
  k.call("book.create", { bookId: "default", name: "Cloud Co", country: "CA", region: "ON", currency: "CAD", taxRegistered: true, openingBankCents: 300000, now: NOW });
  const slice = Uint8Array.from(Buffer.from(k.call("backup.bookSlice", { bookId: "default" }).bytesBase64, "base64"));
  assert.equal((await req(env, "PUT", "/v1/books/default/db", { token: owner, raw: slice, headers: undefined })).status, 200);

  // dynamic registration + authorize (number matching only)
  const client = (await req(env, "POST", "/oauth/register", {
    body: { client_name: "Simulated AI", redirect_uris: ["https://ai.example/cb"], token_endpoint_auth_method: "none" },
  })).data;
  assert.ok(client.client_id);
  const verifier = "sim-verifier-" + "z".repeat(40);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const signIn = (await req(env, "POST", "/v1/auth/request-code", { body: { email: "owner@example.com" } })).data;
  await req(env, "POST", "/v1/auth/link-confirm", { body: { token: signIn.devLinkToken, pick: signIn.pick } });
  const login = await req(env, "POST", "/oauth/authorize/login", { body: { email: "owner@example.com", pendingId: signIn.pendingId } });
  assert.equal(login.status, 200, JSON.stringify(login.data));
  const approve = await req(env, "POST", "/oauth/authorize/approve", {
    body: { loginToken: login.data.loginToken, client_id: client.client_id, redirect_uri: "https://ai.example/cb",
      scope: "read propose", state: "sim", code_challenge: challenge, code_challenge_method: "S256",
      resource: "https://cloud.openbizbooks.local/mcp", bookId: "default" },
  });
  assert.equal(approve.status, 200, JSON.stringify(approve.data));
  const code = new URL(approve.data.redirect).searchParams.get("code");
  const tok = await req(env, "POST", "/oauth/token", {
    form: { grant_type: "authorization_code", code, client_id: client.client_id, redirect_uri: "https://ai.example/cb", code_verifier: verifier },
  });
  assert.equal(tok.status, 200, JSON.stringify(tok.data));
  const ai = tok.data.access_token;

  const init = await mcp(env, ai, "initialize", { protocolVersion: "2025-06-18" });
  assert.match(init.data.result.instructions, /dry_run/);
  const list = await mcp(env, ai, "tools/list", {});
  const names = list.data.result.tools.map((t) => t.name);
  assert.ok(names.includes("propose_expense") && names.includes("upload_file") && names.includes("get_proposal_status"));

  const dry = await call(env, ai, "propose_expense", { dry_run: true, amount: "113.00", merchant: "Home Depot", expense_account: "8810" });
  assert.equal(dry.data.result.structuredContent.dryRun, true);
  assert.equal(dry.data.result.structuredContent.card.taxCents, 1300); // HST 113 = 100 + 13 ITC
  assert.equal((await req(env, "GET", "/v1/books/default/mcp-inbox", { token: owner })).data.items.length, 0);

  const real = await call(env, ai, "propose_expense", { idempotency_key: "sim-1", amount: "113.00", merchant: "Home Depot", expense_account: "8810" });
  const sc = real.data.result.structuredContent;
  assert.equal(sc.queued, true);
  assert.ok(sc.proposalId);
  const status = await call(env, ai, "get_proposal_status", { proposal_id: sc.proposalId });
  assert.ok(status.data.result.structuredContent.state, JSON.stringify(status.data));

  const file = await call(env, ai, "upload_file", {
    idempotency_key: "sim-file-1", filename: "note.txt",
    content_base64: Buffer.from("receipt note").toString("base64"),
  });
  const fsc = file.data.result.structuredContent;
  assert.ok(fsc.fileId || fsc.file_id || fsc.state, JSON.stringify(file.data));
  const fid = fsc.fileId || fsc.file_id;
  if (fid) {
    const fs2 = await call(env, ai, "get_file_status", { file_id: fid });
    assert.ok(fs2.data.result.structuredContent.state, JSON.stringify(fs2.data));
  }
});
