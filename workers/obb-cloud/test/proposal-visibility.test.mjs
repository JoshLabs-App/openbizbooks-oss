// 用途：待确认卡跨设备可见回归——一台设备出卡 ack 后，另一台设备仍能拉到同一张卡
// （redeliver，幂等出卡），且 list_pending_proposals 与 get_proposal_status 一致。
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

async function req(env, method, url, { token, body, raw } = {}) {
  const h = {};
  if (token) h.Authorization = `Bearer ${token}`;
  let payload = raw;
  if (body !== undefined) { h["Content-Type"] = "application/json"; payload = JSON.stringify(body); }
  const res = await worker.fetch(new Request(`https://cloud.openbizbooks.local${url}`, { method, headers: h, body: payload }), env);
  const ct = res.headers.get("Content-Type") || "";
  return { status: res.status, data: ct.includes("json") ? await res.json() : await res.text() };
}
const call = (env, token, name, args) =>
  req(env, "POST", "/mcp", { token, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } });

test("staged card redelivers to other devices and list matches status", async () => {
  const env = makeEnv();
  const s = (await req(env, "POST", "/v1/auth/request-code", { body: { email: "owner@example.com" } })).data;
  await req(env, "POST", "/v1/auth/link-confirm", { body: { token: s.devLinkToken, pick: s.pick } });
  const owner = (await req(env, "POST", "/v1/auth/verify-code", { body: { pendingId: s.pendingId, deviceId: "phone", platform: "web" } })).data.token;
  const k = await ObbKernel.load(wasm, { dbPath: `vis-${Math.random()}.sqlite` });
  k.call("book.create", { bookId: "default", name: "Sample Kitchen Co", country: "CA", region: "ON", currency: "CAD", taxRegistered: true, openingBankCents: 300000, now: NOW });
  const slice = Uint8Array.from(Buffer.from(k.call("backup.bookSlice", { bookId: "default" }).bytesBase64, "base64"));
  assert.equal((await req(env, "PUT", "/v1/books/default/db", { token: owner, raw: slice })).status, 200);
  const ai = (await req(env, "POST", "/v1/mcp/tokens", { token: owner, body: { label: "AI", bookId: "default", scopes: ["read", "propose"] } })).data.token;

  const real = await call(env, ai, "propose_expense", { idempotency_key: "hd-113", amount: "113.00", merchant: "Home Depot", expense_account: "8810" });
  const proposalId = real.data.result.structuredContent.proposalId;
  assert.ok(proposalId);

  // device A pulls + stages + acks
  const inboxA = (await req(env, "GET", "/v1/mcp-inbox", { token: owner })).data.items;
  assert.equal(inboxA.length, 1);
  assert.equal(inboxA[0].redeliver, false);
  await req(env, "POST", "/v1/mcp-inbox/ack", { token: owner, body: { ids: [inboxA[0].id], results: [{ id: inboxA[0].id, bookId: "default", outcome: "staged", proposalId: "kernel-card-1" }] } });

  const status = await call(env, ai, "get_proposal_status", { proposal_id: proposalId });
  assert.equal(status.data.result.structuredContent.state, "waiting_for_owner");

  // device B (owner opening the app elsewhere) still receives the same card
  const inboxB = (await req(env, "GET", "/v1/mcp-inbox", { token: owner })).data.items;
  assert.equal(inboxB.length, 1, "staged unresolved card must redeliver");
  assert.equal(inboxB[0].id, inboxA[0].id);
  assert.equal(inboxB[0].redeliver, true);

  // external list agrees with status even though backup has no card yet
  const list = await call(env, ai, "list_pending_proposals", {});
  const props = list.data.result.structuredContent.proposals;
  assert.ok(props.some((p) => p.proposalId === proposalId && p.totalCents === 11300), JSON.stringify(props));
});
