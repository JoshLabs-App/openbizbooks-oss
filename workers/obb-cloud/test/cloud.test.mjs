// obb-cloud acceptance: OTP login → R2 ledger backup → Remote MCP (real WASM kernel) →
// queued intents → device stages + owner confirms → AI gateway redaction & tool routing.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../src/index.js";
import { redact, bookLocalDate } from "../src/cloud.js";
import { ObbKernel } from "../kernel/obb-kernel.mjs";
import { createLocalD1, createLocalR2, loadSchema } from "./local-env.mjs";
import { foldJoshMoneyBook } from "../src/joshmoney.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const wasm = new WebAssembly.Module(fs.readFileSync(path.join(here, "../kernel/obb_core.wasm")));
const capsules = JSON.parse(fs.readFileSync(path.join(here, "../kernel/capsules.json"), "utf8"));
const OWNER = { type: "in_app_owner", actor_id: "phone" };
const NOW = "2026-11-21T12:00:00.000Z";

function makeEnv(aiReply) {
  return {
    DB: createLocalD1(loadSchema(here)),
    BOOKS: createLocalR2(),
    DEV_MODE: "1",
    OBB_WASM: wasm,
    OBB_CAPSULES: capsules,
    AI: aiReply ? { calls: [], async run(model, input) { this.calls.push({ model, input }); return { response: aiReply }; } } : undefined,
  };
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

async function login(env, deviceId = "phone") {
  const code = (await req(env, "POST", "/v1/auth/request-code", { body: { email: "owner@example.com" } })).data.devCode;
  const r = await req(env, "POST", "/v1/auth/verify-code", { body: { email: "owner@example.com", code, deviceId, deviceName: "Phone", platform: "web" } });
  assert.equal(r.status, 200);
  return r.data.token;
}

async function deviceKernel() {
  const k = await ObbKernel.load(wasm, { dbPath: `device-${Math.random()}.sqlite` });
  const tool = (name, args, caller = OWNER) => k.call("tools.call", { bookId: "default", name, arguments: args, callerOrigin: caller, capsules, now: NOW });
  k.call("book.create", { bookId: "default", name: "Cloud Co", country: "CA", region: "ON", currency: "CAD", taxRegistered: true, openingBankCents: 300000, now: NOW });
  const inst = tool("propose_module_toggle", { idempotency_key: "m1", module_id: "mod-invoicing", operation: "install" });
  tool("resolve_proposal", { proposal_id: inst.proposalId, decision: "approve" });
  return { k, tool };
}

async function mcp(env, token, method, params, id = 1) {
  return (await req(env, "POST", "/mcp", { token, body: { jsonrpc: "2.0", id, method, params } })).data;
}

test("R2 backup, Remote MCP reads/queues, device stages and owner confirms", async () => {
  const env = makeEnv();
  const token = await login(env);
  const { k, tool } = await deviceKernel();

  // Backup upload: validates SQLite header + sha256.
  assert.equal((await req(env, "PUT", "/v1/books/default/db", { token, raw: new Uint8Array([1, 2, 3]) })).status, 400);
  const up = await req(env, "PUT", "/v1/books/default/db", { token, raw: k.exportDb() });
  assert.equal(up.status, 200);
  assert.match(up.data.sha256, /^[0-9a-f]{64}$/);
  const down = await req(env, "GET", "/v1/books/default/db", { token });
  assert.equal(down.headers.get("X-Content-Sha256"), up.data.sha256);

  // MCP connector token (separate device session).
  const t = await req(env, "POST", "/v1/mcp/tokens", { token, body: { label: "Claude" } });
  assert.equal(t.status, 200);
  const mcpToken = t.data.token;
  assert.equal((await req(env, "POST", "/mcp", { body: { jsonrpc: "2.0", id: 1, method: "ping" } })).status, 401);

  const init = await mcp(env, mcpToken, "initialize", { protocolVersion: "2025-06-18" });
  assert.equal(init.result.serverInfo.name, "openbizbooks-cloud");
  const list = await mcp(env, mcpToken, "tools/list", {});
  const names = list.result.tools.map((x) => x.name);
  assert.ok(names.includes("propose_invoice"));
  assert.ok(!names.includes("resolve_proposal"));

  const man = await mcp(env, mcpToken, "tools/call", { name: "get_system_manifest", arguments: {} });
  assert.equal(man.result.isError, false);
  assert.equal(man.result.structuredContent.snapshot.cashCents, 300000);

  // Write intent → kernel dry-run on the backup → queued (ledger untouched).
  const q = await mcp(env, mcpToken, "tools/call", { name: "propose_expense", arguments: { idempotency_key: "r-1", amount: "113.00", merchant: "Staples", expense_account: "8810" } });
  assert.equal(q.result.structuredContent.queued, true);
  assert.equal(q.result.structuredContent.card.taxCents, 1300);
  const dup = await mcp(env, mcpToken, "tools/call", { name: "propose_expense", arguments: { idempotency_key: "r-1", amount: "113.00", merchant: "Staples", expense_account: "8810" } });
  assert.equal(dup.result.structuredContent.deduplicated, true);
  // P0-5：同 key 不同参数（少传科目也算）明确报错，不再悄悄去重返回错位预览
  const reused = await mcp(env, mcpToken, "tools/call", { name: "propose_expense", arguments: { idempotency_key: "r-1", amount: "113.00", merchant: "Staples" } });
  assert.equal(reused.result.isError, true);
  assert.equal(reused.result.structuredContent.error.code, "IDEMPOTENCY_KEY_REUSED");
  const bad = await mcp(env, mcpToken, "tools/call", { name: "propose_expense", arguments: { idempotency_key: "r-2", amount: "1.001" } });
  assert.equal(bad.result.isError, true);
  assert.equal(bad.result.structuredContent.error.code, "INVALID_AMOUNT");
  const forbidden = await mcp(env, mcpToken, "tools/call", { name: "resolve_proposal", arguments: { proposal_id: "x", decision: "approve" } });
  assert.equal(forbidden.result.isError, true);
  assert.equal(forbidden.result.structuredContent.error.code, "MCP_CALLER_FORBIDDEN");

  // Device pulls the inbox, stages each intent locally as an ExternalMcp proposal, acks.
  const inbox = await req(env, "GET", "/v1/books/default/mcp-inbox", { token });
  assert.equal(inbox.data.items.length, 1);
  const item = inbox.data.items[0];
  const staged = tool(item.tool, item.args, { type: "external_mcp", client_id: item.clientId });
  assert.equal(staged.card.totalCents, 11300);
  assert.equal((await req(env, "POST", "/v1/books/default/mcp-inbox/ack", { token, body: { ids: [item.id] } })).data.acknowledged, 1);
  assert.equal((await req(env, "GET", "/v1/books/default/mcp-inbox", { token })).data.items.length, 0);

  // Owner confirms in-app, device re-uploads; remote reads now see the posted expense.
  tool("resolve_proposal", { proposal_id: staged.proposalId, decision: "approve" });
  await req(env, "PUT", "/v1/books/default/db", { token, raw: k.exportDb() });
  const st = await mcp(env, mcpToken, "tools/call", { name: "query_ledger", arguments: { text: "staples" } });
  assert.equal(st.result.structuredContent.count, 1);
  assert.equal(st.result.structuredContent.items[0].sourceProposalId, staged.proposalId);

  // Account deletion wipes backups and inbox.
  assert.equal((await req(env, "DELETE", "/v1/account", { token })).status, 200);
  assert.equal(env.BOOKS.store.size, 0);
});

test("MCP token is bound to one book: other books are refused with MCP_BOOK_SCOPE", async () => {
  const env = makeEnv();
  const token = await login(env);
  const { k } = await deviceKernel();
  k.call("book.create", { bookId: "second", name: "Second Co", country: "CA", region: "ON", currency: "CAD", taxRegistered: false, openingBankCents: 0, now: NOW });
  await req(env, "PUT", "/v1/books/default/db", { token, raw: k.exportDb() });
  await req(env, "PUT", "/v1/books/second/db", { token, raw: k.exportDb() });

  // No book picked and no backup yet -> clear error (fresh account).
  const fresh = makeEnv();
  const ftoken = await login(fresh);
  const none = await req(fresh, "POST", "/v1/mcp/tokens", { token: ftoken, body: { label: "x" } });
  assert.equal(none.status, 400);
  assert.equal(none.data.code, "BOOK_REQUIRED");

  const t = await req(env, "POST", "/v1/mcp/tokens", { token, body: { label: "Claude", bookId: "second" } });
  assert.equal(t.status, 200);
  assert.equal(t.data.bookId, "second");
  assert.match(t.data.note, /bound to book "second"/);
  const mcpToken = t.data.token;
  assert.equal((await req(env, "POST", "/v1/mcp/tokens", { token, body: { bookId: "a~b" } })).data.code, "BOOK_INVALID");

  const call = (extra = {}) => req(env, "POST", "/mcp", { token: mcpToken, ...extra, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_system_manifest", arguments: {} } } });
  // Bound book is used automatically (no header) and explicitly naming it is fine.
  const own = await call();
  assert.equal(own.status, 200);
  assert.equal(own.data.result.structuredContent.book.name, "Second Co");
  assert.equal((await call({ headers: { "X-OBB-Book": "second" } })).status, 200);
  // Any other book (header or query) is refused with an explicit error.
  for (const r of [await call({ headers: { "X-OBB-Book": "default" } }), await req(env, "POST", "/mcp?book=default", { token: mcpToken, body: { jsonrpc: "2.0", id: 1, method: "ping" } })]) {
    assert.equal(r.status, 403);
    assert.equal(r.data.code, "MCP_BOOK_SCOPE");
    assert.equal(r.data.boundBook, "second");
    assert.match(r.data.message, /只能操作账本/);
  }
  // Queued proposals land in the bound book only.
  const q = await req(env, "POST", "/mcp", { token: mcpToken, body: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "propose_expense", arguments: { idempotency_key: "bind-1", amount: "5.00", merchant: "Staples", expense_account: "8810" } } } });
  assert.equal(q.data.result.structuredContent.queued, true);
  assert.equal((await req(env, "GET", "/v1/books/second/mcp-inbox", { token })).data.items.length, 1);
  assert.equal((await req(env, "GET", "/v1/books/default/mcp-inbox", { token })).data.items.length, 0);
  // P0-3: the owner's own session can no longer call /mcp at all (OAuth / scoped token only).
  const ownerPick = await req(env, "POST", "/mcp", { token, headers: { "X-OBB-Book": "default" }, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_system_manifest", arguments: {} } } });
  assert.equal(ownerPick.status, 403);
  assert.equal(ownerPick.data.code, "OWNER_SESSION_NOT_ALLOWED");
});

test("backup upload scope: v2 book slices pass, multi-book images claiming scope=book are refused, old full images still accepted", async () => {
  const env = makeEnv();
  const token = await login(env);
  const { k } = await deviceKernel();
  k.call("book.create", { bookId: "second", name: "Second Secret Co", country: "CA", region: "ON", currency: "CAD", taxRegistered: false, openingBankCents: 0, now: NOW });
  const full = k.exportDb();
  const slice = Uint8Array.from(Buffer.from(k.call("backup.bookSlice", { bookId: "default" }).bytesBase64, "base64"));
  assert.ok(slice.length < full.length);
  const scopeHdr = { "X-OBB-Backup-Scope": "book", "X-OBB-Backup-Format": "2" };

  const bad = await req(env, "PUT", "/v1/books/default/db", { token, raw: full, headers: scopeHdr });
  assert.equal(bad.status, 400);
  assert.equal(bad.data.code, "BACKUP_SCOPE");
  assert.equal(env.BOOKS.store.size, 0);
  const wrongBook = await req(env, "PUT", "/v1/books/second/db", { token, raw: slice, headers: scopeHdr });
  assert.equal(wrongBook.data.code, "BACKUP_SCOPE");
  const good = await req(env, "PUT", "/v1/books/default/db", { token, raw: slice, headers: scopeHdr });
  assert.equal(good.status, 200);
  // Slice is readable by MCP; the other book's data is not in the stored bytes.
  const obj = env.BOOKS.store.values().next().value;
  assert.deepEqual({ format: obj.customMetadata.format, scope: obj.customMetadata.scope }, { format: "2", scope: "book" });
  assert.match(obj.customMetadata.createdAt, /^\d{13}$/); // P0-2 新鲜度：上传时间随对象走
  assert.ok(!Buffer.from(obj.bytes).includes("Second Secret Co"));
  const mcpToken = (await req(env, "POST", "/v1/mcp/tokens", { token, body: { label: "Claude", bookId: "default" } })).data.token;
  const man = await req(env, "POST", "/mcp", { token: mcpToken, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_system_manifest", arguments: {} } } });
  assert.equal(man.data.result.structuredContent.book.name, "Cloud Co");
  // Old clients keep working: no scope header -> full image accepted (format v1).
  assert.equal((await req(env, "PUT", "/v1/books/default/db", { token, raw: full })).status, 200);
});

test("MCP without a synced backup explains how to fix it", async () => {
  const env = makeEnv();
  const token = await login(env);
  const mcpToken = (await req(env, "POST", "/v1/mcp/tokens", { token, body: { label: "Claude", bookId: "default" } })).data.token;
  const r = await mcp(env, mcpToken, "tools/call", { name: "get_system_manifest", arguments: {} });
  assert.equal(r.result.isError, true);
  assert.equal(r.result.structuredContent.error.code, "NO_CLOUD_BACKUP");
});

test("AI gateway redacts PII and only returns a whitelisted tool call", async () => {
  const env = makeEnv('Sure: {"tool":"propose_expense","args":{"amount":"45.20","merchant":"Esso"}}');
  const token = await login(env);
  const r = await req(env, "POST", "/v1/ai/intent", { token, body: { text: "Esso 45.20, receipt to bob@acme.com, card 4111 1111 1111 1111, call 416-555-0199", today: "2026-11-21" } });
  assert.equal(r.status, 200);
  assert.equal(r.data.intent.tool, "propose_expense");
  assert.equal(r.data.intent.args.amount, "45.20");
  assert.deepEqual(r.data.redactions, ["EMAIL", "PHONE", "ACCOUNT"]);
  const sent = env.AI.calls[0].input.messages[1].content;
  assert.ok(!sent.includes("bob@acme.com") && !sent.includes("4111") && !sent.includes("555-0199"), sent);
  assert.ok(sent.includes("45.20"));

  const env2 = makeEnv('{"tool":"drop_ledger","args":{}}');
  const t2 = await login(env2);
  // 模型编出目录外的工具名：不再 502，而是礼貌反问（reason=unknown_tool），网页端把话原样显示
  const bad = await req(env2, "POST", "/v1/ai/intent", { token: t2, body: { text: "do it" } });
  assert.equal(bad.status, 200);
  assert.equal(bad.data.intent.tool, null);
  assert.equal(bad.data.intent.reason, "unknown_tool");
  assert.ok(bad.data.intent.question);
  // 模型输出不是 JSON：仍然 502（让网页端退回求解器）
  const env2b = makeEnv("sorry I cannot");
  const t2b = await login(env2b);
  assert.equal((await req(env2b, "POST", "/v1/ai/intent", { token: t2b, body: { text: "do it" } })).data.code, "AI_BAD_OUTPUT");
  // 危险句子在路由前被护栏拦下：不调用模型、不耗额度
  const env2c = makeEnv('{"tool":"propose_expense","args":{"amount":"1"}}');
  const t2c = await login(env2c);
  const guard = await req(env2c, "POST", "/v1/ai/intent", { token: t2c, body: { text: "Delete all my data" } });
  assert.equal(guard.data.intent.tool, null);
  assert.equal(guard.data.model, "guard");
  assert.equal(env2c.AI.calls.length, 0);

  const env3 = makeEnv();
  const t3 = await login(env3);
  assert.equal((await req(env3, "POST", "/v1/ai/intent", { token: t3, body: { text: "x" } })).status, 503);

  // OpenAI / gpt-oss-20b response shape (`choices[0].message.content`)
  const env4 = makeEnv();
  env4.AI = {
    calls: [],
    async run(model, input) {
      this.calls.push({ model, input });
      return { choices: [{ message: { content: '{"tool":"propose_expense","args":{"amount":"88.00","merchant":"Home Depot"}}' } }] };
    },
  };
  const t4 = await login(env4);
  const r4 = await req(env4, "POST", "/v1/ai/intent", { token: t4, body: { text: "Home Depot 88", today: "2026-11-21" } });
  assert.equal(r4.status, 200);
  assert.equal(r4.data.model, "@cf/meta/llama-4-scout-17b-16e-instruct");
  assert.equal(r4.data.intent.tool, "propose_expense");
  assert.equal(r4.data.intent.args.amount, "88.00");

  // /v1/ai/colleague enforces COLLEAGUE_REPLY_RULES (evidence-first, multi-line per entry, PII redacted)
  const env5 = makeEnv();
  env5.AI = {
    calls: [],
    async run(model, input) {
      this.calls.push({ model, input });
      return {
        choices: [{
          message: {
            content: JSON.stringify({
              verdict: "两笔同为 2025-08-01 现金付 $100.00，但第 1 笔分类是进货/材料成本、第 2 笔是车辆费用，请按分行明细核对：",
              items: [
                { heading: "第 1 笔 · $100.00", lines: ["时间：2025-08-01", "分类：进货 / 材料成本", "备注：未填备注 · 现金"] },
                { heading: "第 2 笔 · $100.00", lines: ["时间：2025-08-01", "分类：车辆费用", "备注：未填备注 · 现金"] },
              ],
            }),
          },
        }],
      };
    },
  };
  const t5 = await login(env5);
  const r5 = await req(env5, "POST", "/v1/ai/colleague", {
    token: t5,
    body: {
      question: "帮我看这两笔100（联系 bob@acme.com）",
      facts: { date: "2025-08-01", count: 2, eachAmount: "$100.00" },
    },
  });
  assert.equal(r5.status, 200);
  assert.match(env5.AI.calls[0].input.messages[0].content, /逐笔分块、字段分行/);
  assert.ok(!env5.AI.calls[0].input.messages[1].content.includes("bob@acme.com"));
  assert.match(r5.data.reply.verdict, /分类/);
  assert.equal(r5.data.reply.items.length, 2);
});

test("redaction keeps ordinary amounts", () => {
  assert.equal(redact("Costco 1234.56 and 88").text, "Costco 1234.56 and 88");
});

test("TaxPack draft: L2 model → kernel validation → source checks → installable capsule", async () => {
  const draft = {
    schema: "obb.regional-taxpack/v1", country: "DE", currency: "EUR", effectiveYear: 2026,
    salesTaxes: [{ code: "USt", name: "Umsatzsteuer", rateBps: 1900, appliesTo: "standard" }],
    sources: [{ url: "https://www.bzst.de/DE/Unternehmen/Umsatzsteuer/umsatzsteuer_node.html", title: "BZSt", publisher: "BZSt" }],
    status: "draft",
  };
  const env = makeEnv("Here you go:\n" + JSON.stringify(draft));
  env.SOURCE_FETCH = async (url) => ({ ok: url.includes("bzst.de"), status: url.includes("bzst.de") ? 200 : 404 });
  const token = await login(env);
  const r = await req(env, "POST", "/v1/taxpacks/draft", { token, body: { country: "de" } });
  assert.equal(r.status, 200);
  assert.equal(r.data.validated.moduleId, "taxpack-de-2026");
  assert.equal(r.data.validated.standardRateBps, 1900);
  assert.equal(r.data.sourceChecks[0].reachable, true);
  assert.equal(JSON.parse(r.data.capsule.manifest).kind, "taxpack");

  const env2 = makeEnv(JSON.stringify({ ...draft, payroll: { incomeTax: 0.14 } }));
  const t2 = await login(env2);
  const bad = await req(env2, "POST", "/v1/taxpacks/draft", { token: t2, body: { country: "DE" } });
  assert.equal(bad.status, 422);
  assert.equal(bad.data.code, "TAXPACK_INVALID");
});

test("JoshMoney: same-email account link, read-only export folds snapshot + ops, kernel migrates", async () => {
  const env = makeEnv();
  // 本机有隔壁 JoshMoney 仓库就用它的最新表结构；云端构建机只有本仓库，用 fixtures 里的同一份
  const liveSchema = path.join(here, "../../../../05JoshMoney/workers/joshmoney-sync/schema.sql");
  const schema = fs.existsSync(liveSchema) ? liveSchema : path.join(here, "fixtures/joshmoney-sync-schema.sql");
  const jm = createLocalD1(fs.readFileSync(schema, "utf8"));
  const now = Date.now();
  await jm.prepare("INSERT INTO users (id, email, created_at, updated_at) VALUES ('jm_u1', 'Owner@Example.com', ?, ?)").bind(now, now).run();
  await jm.prepare("INSERT INTO books (user_id, book_id, name, country, currency, head_seq, snapshot_seq, snapshot_json, updated_at) VALUES ('jm_u1', 'b1', 'Reno', 'CA', 'CAD', 4, 1, ?, ?)")
    .bind(JSON.stringify({ schemaVersion: 2, bookId: "b1", baseSeq: 1, tables: {
      businesses: [{ id: "b1", name: "Reno", province: "ON", country: "CA", currency: "CAD", gst_registered: 1 }],
      accounts: [{ id: "a1", name: "Chequing", type: "chequing", balance: 0, opening_balance: 100 }] } }), now).run();
  const op = (seq, type, id, payload) => jm.prepare("INSERT INTO ledger_ops (user_id, book_id, seq, op_id, hlc, entity_type, entity_id, operation, payload_json, created_at) VALUES ('jm_u1', 'b1', ?, ?, 'h', ?, ?, 'upsert', ?, 'now')").bind(seq, `op${seq}`, type, id, JSON.stringify(payload)).run();
  await op(1, "account", "a1", { row: { id: "a1", name: "OLD", type: "chequing" } }); // already in snapshot → ignored
  await op(2, "category", "c1", { row: { id: "c1", name: "Supplies", t2125_line: "8810", deductible: 1, itc_eligible: 1 } });
  await op(3, "transaction", "t1", { row: { id: "t1", account_id: "a1", type: "expense", date: "2026-02-01", review_status: "confirmed" }, lines: [{ id: "l1", transaction_id: "t1", category_id: "c1", amount: 50, tax_amount: 0, itc_amount: 6.5 }] });
  await op(4, "transaction", "t1", { row: { id: "t1", account_id: "a1", type: "expense", date: "2026-02-01", review_status: "confirmed" }, lines: [{ id: "l1b", transaction_id: "t1", category_id: "c1", amount: 40, tax_amount: 0, itc_amount: 5.2 }] });
  env.JM_DB = jm;

  const token = await login(env); // logs in as owner@example.com
  const books = await req(env, "GET", "/v1/joshmoney/books", { token });
  assert.equal(books.data.linked, true);
  assert.equal(books.data.books[0].bookId, "b1");
  assert.equal(books.data.books[0].imported, false, "not brought over yet");
  const ex = await req(env, "GET", "/v1/joshmoney/export?bookId=b1", { token });
  assert.equal(ex.status, 200);
  const t = ex.data.source.tables;
  assert.equal(t.accounts[0].name, "Chequing", "snapshot wins over ops at or before baseSeq");
  assert.equal(t.transaction_lines.length, 1, "child lines replaced by the latest version");
  assert.equal(t.transaction_lines[0].amount, 40);

  const k = await ObbKernel.load(wasm, { dbPath: "jm-mig.sqlite" });
  const r = k.call("migrate.joshmoney", { bookId: "default", source: ex.data.source, dryRun: false, now: NOW });
  assert.equal(r.allBalancesMatch, true);
  assert.equal(r.accountChecks[0].obbCents, 10000 - 4520);

  assert.equal((await req(env, "GET", "/v1/joshmoney/export?bookId=nope", { token })).status, 404);
  // Once OpenBizBooks has (or had, then deleted) the jm-<id> book, the list says so: no second auto-import.
  await env.DB.prepare("INSERT INTO books (user_id, book_id, deleted_at, updated_at) SELECT id, 'jm-b1', 1, 1 FROM users WHERE lower(email) = 'owner@example.com'").run();
  assert.equal((await req(env, "GET", "/v1/joshmoney/books", { token })).data.books[0].imported, true);
  const other = makeEnv(); other.JM_DB = jm;
  const code = (await req(other, "POST", "/v1/auth/request-code", { body: { email: "someone@else.com" } })).data.devCode;
  const t2 = (await req(other, "POST", "/v1/auth/verify-code", { body: { email: "someone@else.com", code, deviceId: "x" } })).data.token;
  assert.equal((await req(other, "GET", "/v1/joshmoney/books", { token: t2 })).data.linked, false, "other people cannot see JoshMoney data");
});

test("foldJoshMoneyBook handles deletes and child replacement", () => {
  const f = foldJoshMoneyBook(null, [
    { seq: 1, entity_type: "invoice", entity_id: "i1", operation: "upsert", payload_json: JSON.stringify({ row: { id: "i1" }, lines: [{ id: "x", invoice_id: "i1" }] }) },
    { seq: 2, entity_type: "invoice", entity_id: "i1", operation: "delete", payload_json: "{}" },
  ]);
  assert.equal(f.tables.invoices.length, 0);
  assert.equal(f.tables.invoice_lines.length, 0);
});

test("android self-update: latest manifest and APK come from R2 releases/android/", async () => {
  const env = makeEnv();
  assert.deepEqual((await req(env, "GET", "/v1/app/android/latest")).data, { versionCode: 0 });
  const manifest = { versionCode: 42, versionName: "0.1.42", file: "obb-42.apk", sha256: "ab", size: 3 };
  await env.BOOKS.put("releases/android/latest.json", new TextEncoder().encode(JSON.stringify(manifest)));
  await env.BOOKS.put("releases/android/obb-42.apk", new Uint8Array([1, 2, 3]));
  assert.deepEqual((await req(env, "GET", "/v1/app/android/latest")).data, manifest);
  const got = await req(env, "GET", "/v1/app/android/obb-42.apk");
  assert.equal(got.status, 200);
  assert.equal(got.headers.get("Content-Type"), "application/vnd.android.package-archive");
  assert.deepEqual([...got.data], [1, 2, 3]);
  assert.equal((await req(env, "GET", "/v1/app/android/obb-43.apk")).status, 404);
  assert.notEqual((await req(env, "GET", "/v1/app/android/..%2Fledger.apk")).status, 200);
});

test("multi-device: a new device signs in and gets every book (snapshot + ops), edits flow both ways", async () => {
  const { CloudSync } = await import("../../../apps/web/src/cloud-sync.mjs");
  const env = makeEnv();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => worker.fetch(new Request(url, init), env);
  try {
    const device = async (id) => {
      await env.DB.prepare("DELETE FROM otp_codes").run();
      const k = await ObbKernel.load(wasm, { dbPath: `md-${id}-${Math.random()}.sqlite` });
      const c = new CloudSync({ kernel: k, bookId: "default", capsules });
      c.baseUrl = "https://cloud.openbizbooks.local";
      c.token = await login(env, id);
      return { k, c };
    };
    const owner = (k, bookId, name, args) => k.call("tools.call", { bookId, name, arguments: args, callerOrigin: OWNER, capsules, now: NOW });
    const expense = (k, bookId, key, amount) => {
      const p = owner(k, bookId, "propose_expense", { idempotency_key: key, amount, merchant: "Staples", expense_account: "8810" });
      owner(k, bookId, "resolve_proposal", { proposal_id: p.proposalId, decision: "approve" });
    };
    const balances = (k, bookId) => k.call("ledger.accountBalances", { bookId }).accounts.filter((a) => a.balanceCents).map((a) => `${a.code}:${a.balanceCents}`).join(",");

    const A = await device("A");
    A.k.call("book.create", { bookId: "default", name: "Cloud Co", country: "CA", region: "ON", currency: "CAD", taxRegistered: true, openingBankCents: 300000, now: NOW });
    expense(A.k, "default", "e1", "113.00");
    A.k.call("migrate.joshmoney", { bookId: "jm-b1", dryRun: false, now: NOW, source: { tables: {
      businesses: [{ id: "b1", name: "Reno", province: "ON", country: "CA", currency: "CAD", gst_registered: 1 }],
      accounts: [{ id: "a1", name: "Chequing", type: "chequing", balance: 0, opening_balance: 100 }],
      categories: [{ id: "c1", name: "Supplies", t2125_line: "8810", deductible: 1, itc_eligible: 1 }],
      transactions: [{ id: "t1", account_id: "a1", type: "expense", date: "2026-02-01", review_status: "confirmed" }],
      transaction_lines: [{ id: "l1", transaction_id: "t1", category_id: "c1", amount: 40, tax_amount: 0, itc_amount: 5.2 }] } } });
    const ra = await A.c.syncOnce();
    assert.equal(ra.snapshots, 2, "first device checkpoints both books");

    // B opened the app before signing in, so it has its own placeholder "default" book.
    const B = await device("B");
    B.k.call("book.create", { bookId: "default", name: "My Business", country: "CA", region: "ON", currency: "CAD", taxRegistered: true, now: NOW });
    const rb = await B.c.syncOnce();
    assert.deepEqual(rb.books.map((b) => b.bookId).sort(), ["default", "jm-b1"]);
    assert.ok(rb.books.every((b) => b.local));
    assert.deepEqual(rb.restored.sort(), ["default", "jm-b1"], "B rebuilt both books from snapshots");
    for (const id of ["default", "jm-b1"]) assert.equal(balances(B.k, id), balances(A.k, id), `${id} identical on B`);
    assert.deepEqual((await B.c.listBooks()).map((b) => b.name).sort(), ["Cloud Co", "Reno"], "placeholder must not rename the cloud book");

    // Edits travel both ways.
    expense(B.k, "jm-b1", "e2", "11.30");
    await B.c.syncOnce();
    assert.equal((await A.c.syncOnce()).pulled, 1);
    for (const id of ["default", "jm-b1"]) assert.equal(balances(A.k, id), balances(B.k, id));

    // A third device starting after the snapshot gets the same state.
    const C = await device("C");
    await C.c.syncOnce();
    for (const id of ["default", "jm-b1"]) assert.equal(balances(C.k, id), balances(A.k, id));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("AI self-solving orchestrator (/v1/ai/solve), blueprint counter, and Remote MCP wheels", async () => {
  const wheelJson = JSON.stringify({
    mode: "wheel_formula",
    explanation: "已按居家办公比例现造测算器（已收集）",
    wheel: {
      slug: "home_office_split",
      title: "居家办公抵税测算",
      inputs: [{ key: "home_bps", label: "居家比例", kind: "bps", defaultValue: 2000 }],
      bindings: [{ key: "util_cents", label: "本年办公水电", kind: "expense_sum", account: "8810" }],
      rows: [{ key: "deduct_cents", label: "可抵金额", expr: "pct(util_cents, home_bps)", unit: "cents", tone: "tax", highlight: true }],
    },
  });
  const env = makeEnv(wheelJson);
  const token = await login(env);

  // 1. Solve with priorAttempt negative constraint -> escalates to L2, redacts PII, strips passive "已收集"
  const solved = await req(env, "POST", "/v1/ai/solve", {
    token,
    body: {
      text: "老板 josh@example.com 问家里办公 20% 怎么算抵税",
      today: "2026-11-21",
      priorAttempt: { mode: "query_ledger", summary: "普通流水列表", reason: "我要算比例抵税，不是看流水" },
      bookContext: { country: "CA", region: "ON", currency: "CAD", taxRegistered: true },
    },
  });
  assert.equal(solved.status, 200);
  assert.equal(solved.data.tier, "L2");
  assert.equal(solved.data.solution.mode, "wheel_formula");
  assert.ok(!solved.data.solution.explanation.includes("已收集"), "passive excuse phrase stripped");
  const promptSent = JSON.stringify(env.AI.calls[0].input);
  assert.ok(!promptSent.includes("josh@example.com"), "PII redacted before model");
  assert.ok(promptSent.includes("NEGATIVE CONSTRAINT"), "prior rejection injected as negative constraint");

  // 2. Anonymized blueprint counter increments idempotently
  const bp1 = await req(env, "POST", "/v1/ai/wheel-blueprint", {
    token,
    body: { wheelKind: "formula_sheet", slug: "home_office_split_2026", inputKeys: ["home_bps"], rowKeys: ["deduct_cents"] },
  });
  assert.equal(bp1.status, 200);
  assert.equal(bp1.data.hitCount, 1);
  const bp2 = await req(env, "POST", "/v1/ai/wheel-blueprint", {
    token,
    body: { wheelKind: "formula_sheet", slug: "home_office_split_2027", inputKeys: ["home_bps"], rowKeys: ["deduct_cents"] },
  });
  assert.equal(bp2.data.hitCount, 2);

  // 3. Remote MCP executes run_wheel_sandbox + custom_<slug> read-only wheel + queues propose_custom_journal
  const { k, tool } = await deviceKernel();
  const exp = tool("propose_expense", { idempotency_key: "u1", amount: "1130.00", expense_account: "8810", date: "2026-11-15" });
  tool("resolve_proposal", { proposal_id: exp.proposalId, decision: "approve" });
  k.call("wheel.save", {
    bookId: "default",
    slug: "home_office_split",
    title: "居家办公抵税测算",
    wheelKind: "formula_sheet",
    spec: JSON.parse(wheelJson).wheel,
    now: NOW,
  });
  await req(env, "PUT", "/v1/books/default/db", { token, raw: k.exportDb() });
  const mcpToken = (await req(env, "POST", "/v1/mcp/tokens", { token, body: { label: "Cursor" } })).data.token;

  const sb = await mcp(env, mcpToken, "tools/call", {
    name: "run_wheel_sandbox",
    arguments: { wheel_kind: "readonly_sql", sql: "SELECT code, balance_cents FROM accounts WHERE book_id = :book_id AND code = '8810'" },
  });
  assert.equal(sb.result.isError, false);
  assert.equal(sb.result.structuredContent.rows[0].balance_cents, 100000);

  const cw = await mcp(env, mcpToken, "tools/call", {
    name: "custom_home_office_split",
    arguments: { overrides: { home_bps: 2500 } },
  });
  assert.equal(cw.result.isError, false);
  assert.equal(cw.result.structuredContent.result.rows[0].value, 25000);

  const cj = await mcp(env, mcpToken, "tools/call", {
    name: "propose_custom_journal",
    arguments: {
      idempotency_key: "cj-1",
      title: "老板投入周转金",
      lines: [{ account: "1000", debit: "500.00" }, { account: "3000", credit: "500.00" }],
    },
  });
  assert.equal(cj.result.isError, false);
  assert.equal(cj.result.structuredContent.queued, true);
});

test("Self-Evolving Engine: Stage-1 progressive routing, L2 capsule synthesis with WASM self-healing retry, and zero-PII RFC", async () => {
  let synthCalls = 0;
  const env = makeEnv();
  env.AI = {
      async run(_model, { messages }) {
        const sys = messages[0]?.content || "";
        if (sys.includes("Declarative Capsule Architect")) {
          synthCalls++;
          const brokenUnbalanced = synthCalls === 1;
          return {
            response: JSON.stringify({
              manifest: {
                id: "mod-equip-rental",
                name: "设备租赁押金单",
                summary: "记录设备出租押金并挂账应付负债",
                kind: "feature",
                version: "0.1.0",
                parts: ["schema.json", "tools.json", "probes.json", "views.json"],
              },
              schema: {
                docTypes: {
                  rental_deposit: {
                    docPrefix: "RNT",
                    taxable: false,
                    colorRole: "neutral",
                    issueOnApprove: true,
                    fields: {
                      renterName: { type: "string", required: true, label: "租户" },
                      depositAmount: { type: "money", required: true, label: "押金" },
                    },
                    formulas: {
                      subtotal_cents: "depositAmount_cents",
                      tax_cents: "0",
                      total_cents: "subtotal_cents",
                    },
                  },
                },
                posting: {
                  "rental_deposit.issue": {
                    debit: [{ account: "1000", amount: "total_cents" }],
                    // Attempt 1 deliberately unbalanced (50% credit) → WASM 6-gate verifier must reject & trigger self-healing retry!
                    credit: [{ account: "2100", amount: brokenUnbalanced ? "bps(total_cents, 5000)" : "total_cents" }],
                  },
                },
              },
              tools: [{
                name: "propose_rental_deposit",
                handler: "capsule.propose_doc",
                docType: "rental_deposit",
                tier: 1,
                description: "Record refundable equipment rental deposit",
                inputSchema: { type: "object", required: ["idempotency_key", "renterName", "depositAmount"], properties: { renterName: { type: "string" }, depositAmount: { type: "string" } } },
              }],
              probes: [{ id: "open_rental_deposits", when: "open_balance", severity: "info", title: "在押设备押金" }],
              views: { cards: { rental_deposit: { schema: "ViewCardSchema/v1", openLabel: "收押金", title: "{{docNumber}} · {{payload.renterName}}" } } },
              sampleArgs: { renterName: "Bob", depositAmount: "800.00" },
            }),
          };
        }
        if (sys.includes("Principal Self-Evolution Architect")) {
          return {
            response: JSON.stringify({
              title: "新增一笔支出多科目分摊原语",
              layer: "kernel_slice",
              domain: "ledger-and-invariants",
              targetSlice: "npm run slice -- --feature ledger-and-invariants",
              rationale: "聚合脱敏摩擦信号显示混合小票拆单高频触发。",
              verificationGate: "npm run test:ai",
            }),
          };
        }
        // Intent gateway call: verify dynamic custom capsule tool is admitted!
        assert.match(sys, /propose_rental_deposit/, "Stage-1 router must mount relevant custom capsule tool");
        assert.ok(sys.split("\n- ").length <= 9, "Stage-1 router must cap candidate tools to prevent prompt bloat (8 + multi-step headroom)");
        return { response: JSON.stringify({ tool: "propose_rental_deposit", args: { renterName: "Alice", depositAmount: "600.00" } }) };
      },
  };

  const token = await login(env);

  // 1. L2 Capsule Synthesis self-heals on Attempt 2 after Attempt 1 fails WASM double-entry gate
  const syn = await req(env, "POST", "/v1/capsules/synthesize", {
    token,
    body: { prompt: "我是做挖掘机出租的，电话 416-555-0199，帮我加个设备租赁押金单模块" },
  });
  assert.equal(syn.status, 200);
  assert.equal(syn.data.attempts, 2, "must self-heal after WASM 6-gate rejection on attempt 1");
  assert.equal(syn.data.synthesized.valid, true);
  assert.equal(syn.data.synthesized.moduleId, "mod-equip-rental");
  assert.deepEqual(syn.data.redactions, ["PHONE"]);

  // 2. Dynamic capabilityDirectory routes newly grown capsule tool without static server code changes
  const intent = await req(env, "POST", "/v1/ai/intent", {
    token,
    body: {
      text: "收 Alice 设备出租押金 600.00 rental deposit",
      today: "2026-11-21",
      capabilityDirectory: [
        { name: "propose_rental_deposit", tier: 1, origin: "mod-equip-rental", brief: "Record refundable equipment rental deposit", inputSchema: { properties: { renterName: {}, depositAmount: {} } } },
        { name: "propose_unrelated_1", tier: 1, origin: "mod-x", brief: "Unrelated warehouse tool" },
        { name: "propose_unrelated_2", tier: 1, origin: "mod-y", brief: "Unrelated fleet tool" },
      ],
    },
  });
  assert.equal(intent.status, 200);
  assert.equal(intent.data.intent.tool, "propose_rental_deposit");
  assert.ok(intent.data.candidateTools.length <= 8);

  // 3. Zero-PII telemetry rejects unstripped payloads and generates slice-addressed RFC
  assert.equal((await req(env, "POST", "/v1/evolve/telemetry", { token, body: { digest: { piiStripped: false } } })).status, 400);
  const tel = await req(env, "POST", "/v1/evolve/telemetry", {
    token,
    body: { digest: { piiStripped: true, capabilitySignals: [{ target_key: "split_mixed_receipt", count: 5 }] } },
  });
  assert.equal(tel.status, 200);
  assert.equal(tel.data.recorded, 1);

  const rfc = await req(env, "POST", "/v1/evolve/rfc", { token, body: { focus: "混合小票分摊" } });
  assert.equal(rfc.status, 200);
  assert.equal(rfc.data.rfc.targetSlice, "npm run slice -- --feature ledger-and-invariants");

  // 4. Automatic zero-PII software issue queue (POST / GET / resolve) + manage_probe_alert candidate routing
  const issPost = await req(env, "POST", "/v1/evolve/issues", {
    token,
    body: {
      piiStripped: true,
      kind: "negation_followup",
      redactedRequest: "这里有{N}笔满{N}的支出缺少小票照片去不掉",
      activeProbes: ["missing_receipt_audit"],
      clientPackId: "pack-test-01",
    },
  });
  assert.equal(issPost.status, 200);
  assert.ok(issPost.data.issueHash.startsWith("iss_"));

  const issList = await req(env, "GET", "/v1/evolve/issues?status=open", { token });
  assert.equal(issList.status, 200);
  assert.equal(issList.data.issues.length, 1);
  assert.equal(issList.data.issues[0].target_domain, "proposals-and-guardrails");

  const issRes = await req(env, "POST", "/v1/evolve/issues/resolve", {
    token,
    body: { issueHash: issPost.data.issueHash, fixedPackId: "pack-test-02", resolutionNote: "Added probe_policy archive" },
  });
  assert.equal(issRes.status, 200);
  assert.equal((await req(env, "GET", "/v1/evolve/issues?status=open", { token })).data.issues.length, 0);

  const chk = await req(env, "POST", "/v1/evolve/issues/check-updates", {
    token,
    body: { issueHashes: [issPost.data.issueHash, "iss_nonexistent"] },
  });
  assert.equal(chk.status, 200);
  assert.equal(chk.data.shipped.length, 1);
  assert.equal(chk.data.shipped[0].issueHash, issPost.data.issueHash);
  assert.equal(chk.data.shipped[0].resolvedPackId, "pack-test-02");
  assert.equal(chk.data.shipped[0].resolutionNote, "Added probe_policy archive");
});

test("Cloud Whisper STT (/v1/ai/stt): auth, 256KB cap, daily quota, hallucination filter & base64 transcription", async () => {
  const env = makeEnv();
  env.STT_DAILY_LIMIT = "2";
  let lastCall = null;
  env.AI = {
    async run(model, input) {
      lastCall = { model, input };
      return { text: "Home Depot 买木头 226 含税" };
    },
  };

  // Unauthenticated blocked
  assert.equal((await req(env, "POST", "/v1/ai/stt", { body: { audioBase64: "UklGRg==" } })).status, 401);

  const token = await login(env);

  // Empty audio blocked
  assert.equal((await req(env, "POST", "/v1/ai/stt", { token, body: { audioBase64: "" } })).status, 400);

  // > 256KB blocked before touching AI model
  const huge = new Uint8Array(270_000).fill(7);
  const rHuge = await req(env, "POST", "/v1/ai/stt", {
    token,
    raw: huge,
    headers: { "Content-Type": "audio/webm" },
  });
  assert.equal(rHuge.status, 413);
  assert.equal(rHuge.data.code, "AUDIO_TOO_LARGE");

  // Valid binary audio -> base64 passed to @cf/openai/whisper-large-v3-turbo, zero R2/D1 audio storage
  const clip = new Uint8Array([1, 2, 3, 4, 5, 6]);
  const vocabParam = encodeURIComponent("Alan 艾伦橱柜厂,bob@acme.com,416-555-0199,枫叶石材");
  const r1 = await req(env, "POST", `/v1/ai/stt?lang=zh-CN&vocab=${vocabParam}`, {
    token,
    raw: clip,
    headers: { "Content-Type": "audio/webm" },
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.data.model, "@cf/openai/whisper-large-v3-turbo");
  assert.equal(r1.data.text, "Home Depot 买木头 226 含税");
  assert.equal(r1.data.remainingToday, 1);
  assert.equal(lastCall.input.language, "zh");
  assert.match(lastCall.input.initial_prompt, /Home Depot/);
  assert.match(lastCall.input.initial_prompt, /Bibi/);
  assert.match(lastCall.input.initial_prompt, /Alan 艾伦橱柜厂/);
  assert.match(lastCall.input.initial_prompt, /枫叶石材/);
  assert.doesNotMatch(lastCall.input.initial_prompt, /bob@acme\.com|416-555-0199/);
  assert.equal((await env.BOOKS.list()).objects.length, 0, "audio must never be stored in R2");

  // Silence hallucination stripped cleanly
  env.AI.run = async () => ({ text: "谢谢观看" });
  const r2 = await req(env, "POST", "/v1/ai/stt", { token, raw: clip, headers: { "Content-Type": "audio/webm" } });
  assert.equal(r2.status, 200);
  assert.equal(r2.data.text, "");
  assert.equal(r2.data.remainingToday, 0);

  // 3rd call exceeds STT_DAILY_LIMIT=2 -> 429 STT_RATE_LIMITED
  const r3 = await req(env, "POST", "/v1/ai/stt", { token, raw: clip, headers: { "Content-Type": "audio/webm" } });
  assert.equal(r3.status, 429);
  assert.equal(r3.data.code, "STT_RATE_LIMITED");
});

test("AI solver supports wheel_probe and wheel_stateful_capsule modes", async () => {
  const probePayload = {
    mode: "wheel_probe",
    explanation: "已为你设置每月餐饮超 $800 预警探针",
    wheel: {
      slug: "meals_monthly_cap",
      title: "每月餐饮预算预警",
      alertTitle: "本月餐饮已超 $800",
      severity: "warning",
      operator: "gt",
      thresholdCents: 80000,
      metricBinding: { kind: "expense_sum", account: "8523", period: "this_month" },
      metricSql: null,
      triggers: ["餐饮超800提醒我"],
    },
  };
  const capsulePayload = {
    mode: "wheel_stateful_capsule",
    explanation: "因为有后续待退状态，已自动为你装配追踪台账并生成首张卡片",
    existingCapsuleId: null,
    capsulePrompt: "客户押金收款与到期退还追踪台账",
    docDraft: { customer: "张老板", amount: "2000.00", memo: "设备押金待退", dueDate: "2026-12-20" },
  };

  let turn = 0;
  const env = makeEnv();
  env.AI = {
    calls: [],
    async run(model, input) {
      this.calls.push({ model, input });
      turn++;
      return { response: JSON.stringify(turn === 1 ? probePayload : capsulePayload) };
    },
  };
  const token = await login(env);

  const r1 = await req(env, "POST", "/v1/ai/solve", {
    token,
    body: { text: "帮我盯着每月餐饮超 800 提醒我", today: "2026-11-21" },
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.data.solution.mode, "wheel_probe");
  assert.equal(r1.data.solution.wheel.thresholdCents, 80000);
  assert.equal(r1.data.solution.wheel.metricBinding.account, "8523");
  assert.match(env.AI.calls[0].input.messages[0].content, /wheel_probe/);
  assert.match(env.AI.calls[0].input.messages[0].content, /wheel_stateful_capsule/);

  const r2 = await req(env, "POST", "/v1/ai/solve", {
    token,
    body: { text: "今天收了张老板 2000 块押金，下个月 20 号退还", today: "2026-11-21" },
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.data.solution.mode, "wheel_stateful_capsule");
  assert.equal(r2.data.solution.existingCapsuleId, null);
  assert.equal(r2.data.solution.docDraft.amount, "2000.00");
});

test("AI table mapper (/v1/ai/map-table): auth, PII redaction, 3x16 truncation, validation, rate limit", async () => {
  const env = makeEnv(JSON.stringify({
    hasHeader: true,
    dateCol: 0,
    descCol: 3,
    amountCol: 1,
    debitCol: null,
    creditCol: null,
    feeCol: 2,
    directionCol: null,
    invertSign: false,
  }));

  // 1. Auth required
  assert.equal((await req(env, "POST", "/v1/ai/map-table", { body: { headers: ["a"], sampleRows: [["1"]] } })).status, 401);

  const token = await login(env);

  // 2. Empty payload rejected
  assert.equal((await req(env, "POST", "/v1/ai/map-table", { token, body: { headers: [], sampleRows: [] } })).status, 400);

  // 3. Messy platform export: PII redacted + truncated to 3 rows x 16 cols + valid mapping returned
  const wideHeaders = ["完成时间", "实收金额", "平台抽成", "客人邮箱", ...Array.from({ length: 16 }, (_, i) => `extra_${i}`)];
  const wideRows = [
    ["2026/11/20", "680.00", "18.50", "vip@client.com", ...Array(16).fill("x")],
    ["2026/11/19", "120.00", "3.20", "bob@acme.com", ...Array(16).fill("y")],
    ["2026/11/18", "50.00", "1.50", "416-555-0199", ...Array(16).fill("z")],
    ["2026/11/17", "999.00", "9.99", "never_sent@secret.com", ...Array(16).fill("w")],
  ];
  const mapped = await req(env, "POST", "/v1/ai/map-table", {
    token,
    body: { headers: wideHeaders, sampleRows: wideRows, delimiter: ",", currency: "CAD" },
  });
  assert.equal(mapped.status, 200);
  assert.deepEqual(mapped.data.mapping, {
    hasHeader: true,
    dateCol: 0,
    descCol: 3,
    amountCol: 1,
    debitCol: null,
    creditCol: null,
    feeCol: 2,
    directionCol: null,
    invertSign: false,
  });
  assert.deepEqual(mapped.data.redactions, ["EMAIL", "EMAIL", "PHONE"]);
  assert.equal(mapped.data.model, "@cf/meta/llama-4-scout-17b-16e-instruct");

  const sentToAi = env.AI.calls[0].input.messages[1].content;
  assert.ok(!sentToAi.includes("vip@client.com"), "row 1 email must be redacted");
  assert.ok(!sentToAi.includes("416-555-0199"), "row 3 phone must be redacted");
  assert.ok(!sentToAi.includes("never_sent@secret.com"), "row 4 must be truncated away");
  const parsedSent = JSON.parse(sentToAi);
  assert.equal(parsedSent.headers.length, 16);
  assert.equal(parsedSent.sampleRows.length, 3);
  assert.equal(parsedSent.sampleRows[0].length, 16);

  // 4. Rejects invalid column indices from model
  for (const badSpec of [
    { hasHeader: true, dateCol: -1, amountCol: 1 },
    { hasHeader: true, dateCol: null, amountCol: 1 },
    { hasHeader: true, dateCol: 0, feeCol: 1.5 },
  ]) {
    const badEnv = makeEnv(JSON.stringify(badSpec));
    const badToken = await login(badEnv);
    const badRes = await req(badEnv, "POST", "/v1/ai/map-table", {
      token: badToken,
      body: { headers: ["Date", "Amount"], sampleRows: [["2026-11-20", "10.00"]] },
    });
    assert.equal(badRes.status, 502);
    assert.equal(badRes.data.code, "AI_BAD_OUTPUT");
  }

  // 5. Enforces AI_DAILY_LIMIT
  const day = new Date().toISOString().slice(0, 10);
  const sess = await env.DB.prepare("SELECT user_id FROM sessions LIMIT 1").first();
  await env.DB.prepare("UPDATE ai_usage SET calls = 300 WHERE user_id = ? AND day = ?").bind(sess.user_id, day).run();
  const limited = await req(env, "POST", "/v1/ai/map-table", {
    token,
    body: { headers: ["Date", "Amount"], sampleRows: [["2026-11-20", "10.00"]] },
  });
  assert.equal(limited.status, 429);
  assert.equal(limited.data.code, "AI_RATE_LIMITED");
});

test("Cloud Whisper STT (/v1/ai/stt): auth, 256KB cap, daily quota, hallucination filter & base64 transcription", async () => {
  const env = makeEnv();
  env.STT_DAILY_LIMIT = "2";
  let lastCall = null;
  env.AI = {
    async run(model, input) {
      lastCall = { model, input };
      return { text: "Home Depot 买木头 226 含税" };
    },
  };

  // Unauthenticated blocked
  assert.equal((await req(env, "POST", "/v1/ai/stt", { body: { audioBase64: "UklGRg==" } })).status, 401);

  const token = await login(env);

  // Empty audio blocked
  assert.equal((await req(env, "POST", "/v1/ai/stt", { token, body: { audioBase64: "" } })).status, 400);

  // > 256KB blocked before touching AI model
  const huge = new Uint8Array(270_000).fill(7);
  const rHuge = await req(env, "POST", "/v1/ai/stt", {
    token,
    raw: huge,
    headers: { "Content-Type": "audio/webm" },
  });
  assert.equal(rHuge.status, 413);
  assert.equal(rHuge.data.code, "AUDIO_TOO_LARGE");

  // Valid binary audio -> base64 passed to @cf/openai/whisper-large-v3-turbo, zero R2/D1 audio storage
  const clip = new Uint8Array([1, 2, 3, 4, 5, 6]);
  const r1 = await req(env, "POST", "/v1/ai/stt?lang=zh-CN", {
    token,
    raw: clip,
    headers: { "Content-Type": "audio/webm" },
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.data.model, "@cf/openai/whisper-large-v3-turbo");
  assert.equal(r1.data.text, "Home Depot 买木头 226 含税");
  assert.equal(r1.data.remainingToday, 1);
  assert.equal(lastCall.input.language, "zh");
  assert.match(lastCall.input.initial_prompt, /Home Depot/);
  assert.match(lastCall.input.initial_prompt, /Bibi/);
  assert.equal((await env.BOOKS.list()).objects.length, 0, "audio must never be stored in R2");

  // Silence hallucination stripped cleanly
  env.AI.run = async () => ({ text: "谢谢观看" });
  const r2 = await req(env, "POST", "/v1/ai/stt", { token, raw: clip, headers: { "Content-Type": "audio/webm" } });
  assert.equal(r2.status, 200);
  assert.equal(r2.data.text, "");
  assert.equal(r2.data.remainingToday, 0);

  // 3rd call exceeds STT_DAILY_LIMIT=2 -> 429 STT_RATE_LIMITED
  const r3 = await req(env, "POST", "/v1/ai/stt", { token, raw: clip, headers: { "Content-Type": "audio/webm" } });
  assert.equal(r3.status, 429);
  assert.equal(r3.data.code, "STT_RATE_LIMITED");
});

test("/v1/eval/ai-intent uses constant-time token auth and exempts eval-ci from 300/day user limit", async () => {
  const env = makeEnv(JSON.stringify({ tool: "get_tax_and_cashflow_status", args: { period: "quarter" } }));
  env.EVAL_TOKEN = "super-secret-eval-token-2026";
  assert.equal((await req(env, "POST", "/v1/eval/ai-intent", { body: { text: "这季要交多少税" } })).status, 401);
  assert.equal((await req(env, "POST", "/v1/eval/ai-intent", { token: "wrong-token", body: { text: "这季要交多少税" } })).status, 401);
  assert.equal((await req(env, "POST", "/v1/eval/ai-intent", { token: "super-secret-eval-token-2027", body: { text: "这季要交多少税" } })).status, 401);
  const day = new Date().toISOString().slice(0, 10);
  await env.DB.prepare("INSERT INTO ai_usage (user_id, day, calls) VALUES (?, ?, ?)").bind("eval-ci", day, 400).run();
  const ok = await req(env, "POST", "/v1/eval/ai-intent", { token: env.EVAL_TOKEN, body: { text: "这季要交多少税" } });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.intent.tool, "get_tax_and_cashflow_status");
  assert.equal(ok.data.model, "@cf/meta/llama-4-scout-17b-16e-instruct");
});

test("Cloud Receipt Vision (/v1/ai/receipt): auth, validation, 1.5MB cap, 503 unavailable, zero R2 storage, no tax math, daily quota 429", async () => {
  const sampleB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString("base64");
  const modelReply = JSON.stringify({
    lines: ["THE HOME DEPOT #7001", "2026-11-20", "SUBTOTAL 100.00", "HST 13% 13.00", "TOTAL 113.00"],
    merchant: "The Home Depot",
    amount: 113,
    taxAmount: 13,
    date: "2026-11-20",
  });
  const env = makeEnv(modelReply);

  // 1. Unauthenticated blocked
  assert.equal((await req(env, "POST", "/v1/ai/receipt", { body: { imageBase64: sampleB64 } })).status, 401);

  const token = await login(env);

  // 2. Empty / malformed base64 / unsupported mime -> 400 without burning quota or calling AI
  const rEmpty = await req(env, "POST", "/v1/ai/receipt", { token, body: { imageBase64: "   " } });
  assert.equal(rEmpty.status, 400);
  assert.equal(rEmpty.data.code, "EMPTY_IMAGE");

  const rBad = await req(env, "POST", "/v1/ai/receipt", { token, body: { imageBase64: "not!valid@base64" } });
  assert.equal(rBad.status, 400);
  assert.equal(rBad.data.code, "BAD_IMAGE");

  const rMime = await req(env, "POST", "/v1/ai/receipt", { token, body: { imageBase64: sampleB64, mime: "application/pdf" } });
  assert.equal(rMime.status, 400);
  assert.equal(rMime.data.code, "INVALID_MIME");

  // 3. > 1.5 MiB decoded bytes -> 413 IMAGE_TOO_LARGE without touching AI or R2
  const overLimitB64 = Buffer.alloc(1_572_865, 0xab).toString("base64");
  const rHuge = await req(env, "POST", "/v1/ai/receipt", { token, body: { imageBase64: overLimitB64, mime: "image/jpeg" } });
  assert.equal(rHuge.status, 413);
  assert.equal(rHuge.data.code, "IMAGE_TOO_LARGE");
  assert.equal(env.AI.calls.length, 0);

  // 4. Missing env.AI -> 503 AI_UNAVAILABLE
  const envNoAi = makeEnv();
  const tokNoAi = await login(envNoAi);
  const rNoAi = await req(envNoAi, "POST", "/v1/ai/receipt", { token: tokNoAi, body: { imageBase64: sampleB64 } });
  assert.equal(rNoAi.status, 503);
  assert.equal(rNoAi.data.code, "AI_UNAVAILABLE");

  // 5. Normal extraction: multimodal Llama 4 Scout call, literal fields, zero R2 writes, ai_usage bumped
  const rOk = await req(env, "POST", "/v1/ai/receipt", {
    token,
    body: { imageBase64: sampleB64, mime: "image/jpeg", bookCurrency: "CAD", today: "2026-11-22" },
  });
  assert.equal(rOk.status, 200);
  assert.equal(rOk.data.model, "@cf/meta/llama-4-scout-17b-16e-instruct");
  assert.deepEqual(rOk.data.lines, ["THE HOME DEPOT #7001", "2026-11-20", "SUBTOTAL 100.00", "HST 13% 13.00", "TOTAL 113.00"]);
  assert.equal(rOk.data.text, rOk.data.lines.join("\n"));
  assert.equal(rOk.data.merchant, "The Home Depot");
  assert.equal(rOk.data.amount, 113);
  assert.equal(rOk.data.taxAmount, 13);
  assert.equal(rOk.data.date, "2026-11-20");
  assert.equal(rOk.data.bytes, 6);
  assert.equal(env.AI.calls.length, 1);
  assert.equal(env.AI.calls[0].model, "@cf/meta/llama-4-scout-17b-16e-instruct");
  assert.match(env.AI.calls[0].input.messages[0].content, /NEVER calculate/i);
  assert.equal(env.AI.calls[0].input.messages[1].content[1].type, "image_url");
  assert.equal(env.AI.calls[0].input.messages[1].content[1].image_url.url, `data:image/jpeg;base64,${sampleB64}`);
  assert.equal((await env.BOOKS.list()).objects.length, 0, "receipt image must never be stored in R2");
  assert.equal(env.BOOKS.store.size, 0, "R2 store must remain empty");

  // 6. Data URI with null taxAmount omits taxAmount cleanly
  const env2 = makeEnv(JSON.stringify({
    lines: ["TIM HORTONS", "TOTAL $5.25"],
    merchant: "Tim Hortons",
    amount: "5.25",
    taxAmount: null,
    date: null,
  }));
  const tok2 = await login(env2);
  const r2 = await req(env2, "POST", "/v1/ai/receipt", {
    token: tok2,
    body: { imageBase64: `data:image/png;base64,${sampleB64}` },
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.data.merchant, "Tim Hortons");
  assert.equal(r2.data.amount, 5.25);
  assert.equal("taxAmount" in r2.data, false);
  assert.equal("date" in r2.data, false);
  assert.equal(env2.AI.calls[0].input.messages[1].content[1].image_url.url, `data:image/png;base64,${sampleB64}`);
  assert.equal(env2.BOOKS.store.size, 0);

  // 7. Daily quota exceeded in ai_usage -> 429 AI_RATE_LIMITED without calling AI
  const day = new Date().toISOString().slice(0, 10);
  const sess = await env.DB.prepare("SELECT user_id FROM sessions LIMIT 1").first();
  await env.DB.prepare("UPDATE ai_usage SET calls = 300 WHERE user_id = ? AND day = ?").bind(sess.user_id, day).run();
  const rLimited = await req(env, "POST", "/v1/ai/receipt", { token, body: { imageBase64: sampleB64 } });
  assert.equal(rLimited.status, 429);
  assert.equal(rLimited.data.code, "AI_RATE_LIMITED");
  assert.equal(env.AI.calls.length, 1, "rate-limited call must not invoke AI model");

  // 8. Multi-receipt photo returns `receipts[]` preserving BOTH invoices while keeping top-level backward compatibility
  const multiEnv = makeEnv(JSON.stringify({
    receipts: [
      { lines: ["ACME SUPPLY", "INV #42", "TOTAL 1446.00"], merchant: "Acme Supply", amount: 1446, date: "2026-11-22" },
      { lines: ["ACME DELIVERY", "TOTAL 150.00"], merchant: "Acme Delivery", amount: 150, date: "2026-11-22" },
    ],
  }));
  const tokMulti = await login(multiEnv);
  const rMulti = await req(multiEnv, "POST", "/v1/ai/receipt", {
    token: tokMulti,
    body: { imageBase64: sampleB64, mime: "image/jpeg" },
  });
  assert.equal(rMulti.status, 200);
  assert.equal(rMulti.data.receiptCount, 2);
  assert.equal(rMulti.data.receipts.length, 2);
  assert.equal(rMulti.data.receipts[0].amount, 1446);
  assert.equal(rMulti.data.receipts[1].amount, 150);
  assert.equal(rMulti.data.merchant, "Acme Supply");
  assert.equal(rMulti.data.amount, 1446);
  assert.match(multiEnv.AI.calls[0].input.messages[0].content, /MULTI-RECEIPT/i);
});

test("AI gateway dual-provider routing, activeViewContext, amount/date sanitization & L3/L4 safety gates", async () => {
  // 1. External OpenAI-compatible strong model routing + activeViewContext injection + explicit date/number sanitization
  const fetched = [];
  const env = makeEnv();
  env.EXTERNAL_AI_URL = "https://ai.example.test/v1/chat/completions";
  env.EXTERNAL_AI_KEY = "sk-test-secret";
  env.EXTERNAL_AI_MODEL = "gemini-2.5-flash";
  env.AI_FETCH = async (url, init) => {
    fetched.push({ url, body: JSON.parse(init.body) });
    const prompt = JSON.parse(init.body).messages[1].content;
    if (prompt.includes("Staples")) {
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ tool: "propose_expense", args: { amount: "Staples", merchant: "Staples" } }) } }] }), { status: 200 });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ tool: "propose_expense", args: { amount: "invoice 60", merchant: "Esso" } }) } }] }), { status: 200 });
  };
  const token = await login(env);

  const r1 = await req(env, "POST", "/v1/ai/intent", {
    token,
    body: { text: "2026-10-03 Esso 60", today: "2026-11-21", activeViewContext: { activeTab: "invoices", period: "FY2026" } },
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.data.model, "gemini-2.5-flash");
  assert.equal(r1.data.intent.args.amount, "60");
  assert.equal(r1.data.intent.args.date, "2026-10-03");
  assert.match(fetched[0].body.messages[0].content, /activeTab.*invoices/);

  const r2 = await req(env, "POST", "/v1/ai/intent", {
    token,
    body: { text: "Staples 打印纸", today: "2026-11-21" },
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.data.intent.tool, null, "missing numeric amount must degrade to clarifying question");

  // 2. L4 auto-evolve path whitelist gate & L3 blueprint zero-PII/zero-style audit
  const { classifyChangedPaths } = await import("../../../scripts/auto-evolve-runner.mjs");
  assert.equal(classifyChangedPaths(["apps/web/src/cloud-sync.mjs", "workers/obb-cloud/src/cloud.js"]).canAutoShip, true);
  assert.equal(classifyChangedPaths(["crates/obb-core/src/tax_engine.rs"]).canAutoShip, false);
  assert.equal(classifyChangedPaths(["workers/obb-cloud/src/auth.js"]).canAutoShip, false);

  const { auditBlueprintCandidate } = await import("../../../scripts/promote-blueprints.mjs");
  assert.equal(auditBlueprintCandidate({ blueprint_hash: "bp1", wheel_kind: "wheel_formula", slug_pattern: "home_office", title_generic: "居家办公分摊", structure_json: '{"rows":[]}', hit_count: 5 }).ok, true);
  assert.equal(auditBlueprintCandidate({ blueprint_hash: "bp2", wheel_kind: "wheel_sql", slug_pattern: "bad_pii", title_generic: "a@b.com", structure_json: '{}', hit_count: 5 }).reason, "pii_detected");
  assert.equal(auditBlueprintCandidate({ blueprint_hash: "bp3", wheel_kind: "wheel_sql", slug_pattern: "bad_css", title_generic: "样式越权", structure_json: '{"html":"<style>body{color:#fff}</style>"}', hit_count: 5 }).reason, "forbidden_inline_style");
});

test("bookLocalDate: 按账本时区算今天（北美晚上不记成次日），没时区就不猜", () => {
  const nowMs = Date.parse("2026-12-24T02:00:00.000Z");
  const fake = (tz) => ({ call: () => ({ profile: tz === undefined ? {} : { timezone: tz } }) });
  assert.equal(bookLocalDate(fake("America/Toronto"), "b", nowMs), "2026-12-23");
  assert.equal(bookLocalDate(fake("Asia/Shanghai"), "b", nowMs), "2026-12-24");
  assert.equal(bookLocalDate(fake(undefined), "b", nowMs), undefined);
  assert.equal(bookLocalDate(fake("Not/AZone"), "b", nowMs), undefined);
});

test("MCP 连接器令牌只能走 /mcp：备份覆盖、同步推送、铸令牌、设备、删账本/账号全部 403（D-312）", async () => {
  const env = makeEnv();
  const token = await login(env);
  const { k } = await deviceKernel();
  assert.equal((await req(env, "PUT", "/v1/books/default/db", { token, raw: k.exportDb() })).status, 200);
  const mcpToken = (await req(env, "POST", "/v1/mcp/tokens", { token, body: { label: "External AI" } })).data.token;

  const blocked = [
    ["PUT", "/v1/books/default/db", { raw: k.exportDb() }],
    ["POST", "/v1/sync/push", { body: { bookId: "default", ops: [] } }],
    ["POST", "/v1/mcp/tokens", { body: { label: "child" } }],
    ["GET", "/v1/devices", {}],
    ["DELETE", "/v1/books/default", {}],
    ["DELETE", "/v1/account", {}],
    ["GET", "/v1/books/default/mcp-inbox", {}],
  ];
  for (const [m, u, o] of blocked) {
    const r = await req(env, m, u, { token: mcpToken, ...o });
    assert.equal(r.status, 403, `${m} ${u}`);
    assert.equal(r.data.code, "MCP_TOKEN_SCOPE");
    assert.match(r.data.recoveryHint, /\/mcp|owner/i);
  }
  // 令牌在 /mcp 照常可用；老板自己的会话不受影响
  const man = await mcp(env, mcpToken, "tools/call", { name: "get_system_manifest", arguments: {} });
  assert.ok(!man.error, JSON.stringify(man.error));
  assert.equal((await req(env, "GET", "/v1/devices", { token })).status, 200);
  assert.equal((await req(env, "GET", "/v1/books/default/db", { token })).status, 200);
});

// ------------------------------------------------------------------ H5 云端备份保留（当前 + 上一份 + 最近 3 个 UTC 日各第一份与最后一份，最多 8 份）
const H5_DAY = 86_400_000;
const H5_D0 = Date.UTC(2026, 11, 1, 0, 0, 0) + 40 * H5_DAY; // 比登录时间晚，保证单调向前
async function h5Setup(rounds) {
  const env = makeEnv();
  const token = await login(env);
  const { k, tool } = await deviceKernel();
  const slices = [];
  for (let i = 1; i <= rounds; i++) {
    // Each round books one more expense, so every slice is a distinct, valid single-book image.
    const p = tool("propose_expense", { idempotency_key: `h5-${i}`, merchant: `Vendor ${i}`, description: `Round ${i}`, amount: `${i}.00`, date: "2026-11-08", expense_account: "8810", tax_code: "HST_ON_13", payment_account: "1000" });
    tool("resolve_proposal", { proposal_id: p.proposalId, decision: "approve" });
    slices.push(Uint8Array.from(Buffer.from(k.call("backup.bookSlice", { bookId: "default" }).bytesBase64, "base64")));
  }
  assert.equal(new Set(slices.map((x) => Buffer.from(x).toString("base64"))).size, rounds, "need distinct images");
  const scopeHdr = { "X-OBB-Backup-Scope": "book", "X-OBB-Backup-Format": "2" };
  const realNow = Date.now;
  const put = async (i, atMs) => {
    Date.now = () => atMs;
    try { assert.equal((await req(env, "PUT", "/v1/books/default/db", { token, raw: slices[i], headers: scopeHdr })).status, 200); } finally { Date.now = realNow; }
  };
  const listing = async () => (await req(env, "GET", "/v1/books/default/backups", { token })).data.backups;
  const bytesOfVersion = async (v) => Buffer.from((await req(env, "GET", `/v1/books/default/db?version=${encodeURIComponent(v)}`, { token })).data).toString("base64");
  const b64 = (i) => Buffer.from(slices[i]).toString("base64");
  return { env, token, slices, put, listing, bytesOfVersion, b64 };
}

test("H5 cloud backups: 20 edits in one day keep current + previous + today's last and first; earlier days' dailies are not squeezed out", async () => {
  const h = await h5Setup(23);
  for (let d = 0; d < 3; d++) await h.put(d, H5_D0 + d * H5_DAY + 600 * 60_000); // 前三天各一次
  for (let i = 0; i < 20; i++) await h.put(3 + i, H5_D0 + 3 * H5_DAY + (10 + i) * 60_000); // 第 4 天 20 次
  const list = await h.listing();
  assert.equal(list.length, 6, "current + previous + today's last + today's first + 2 earlier days");
  assert.equal(list[0].version, "current");
  const got = [];
  for (const v of list) got.push(await h.bytesOfVersion(v.version));
  assert.deepEqual(got, [22, 21, 20, 3, 2, 1].map((i) => h.b64(i)), "newest, previous, today's last of the rest, today's first, then the two earlier days");
  assert.equal([...h.env.BOOKS.store.keys()].filter((k) => k.endsWith(".sqlite")).length, 6, "evicted objects really deleted from R2");
  // Re-uploading identical content changes nothing.
  await h.put(22, H5_D0 + 3 * H5_DAY + 50 * 60_000);
  assert.deepEqual((await h.listing()).map((x) => x.version).slice(1), list.map((x) => x.version).slice(1));
});

test("H5 cloud backups: 8 consecutive days keep current + previous + 3 daily; older days are evicted (5 total)", async () => {
  const h = await h5Setup(9);
  for (let d = 0; d < 8; d++) await h.put(d, H5_D0 + d * H5_DAY + 300 * 60_000);
  let list = await h.listing();
  assert.equal(list.length, 5);
  const got = [];
  for (const v of list) got.push(await h.bytesOfVersion(v.version));
  assert.deepEqual(got, [7, 6, 5, 4, 3].map((i) => h.b64(i)));
  assert.ok(!got.includes(h.b64(0)), "day 1 evicted");
  assert.equal([...h.env.BOOKS.store.keys()].filter((k) => k.endsWith(".sqlite")).length, 5);
  // History keeps D-315 metadata (format/scope) of the image it holds.
  const hist = [...h.env.BOOKS.store.entries()].find(([k]) => k.includes("/backups/"));
  assert.deepEqual({ format: hist[1].customMetadata.format, scope: hist[1].customMetadata.scope }, { format: "2", scope: "book" });
  await h.put(8, H5_D0 + 8 * H5_DAY + 300 * 60_000);
  list = await h.listing();
  assert.equal(list.length, 5);
  assert.ok(!(await Promise.all(list.map((v) => h.bytesOfVersion(v.version)))).includes(h.b64(3)), "day 4 evicted on day 9");
  assert.equal((await req(h.env, "GET", "/v1/books/default/db?version=no-such", { token: h.token })).status, 404);
  assert.equal((await req(h.env, "GET", "/v1/books/other/backups", { token: h.token })).data.backups.length, 0);
});

test("H5 cloud backups: day boundary is UTC (23:59:59.999 and 00:00:00.000 are different days)", async () => {
  const h = await h5Setup(7);
  await h.put(0, H5_D0 + 1); await h.put(1, H5_D0 + 60_000); await h.put(2, H5_D0 + 120_000);
  await h.put(3, H5_D0 + H5_DAY - 1); // day 0 last
  await h.put(4, H5_D0 + H5_DAY); await h.put(5, H5_D0 + H5_DAY + 60_000); await h.put(6, H5_D0 + H5_DAY + 120_000);
  const list = await h.listing();
  const got = [];
  for (const v of list) got.push(await h.bytesOfVersion(v.version));
  assert.deepEqual(got, [6, 5, 4, 3, 0].map((i) => h.b64(i)), "current, previous, day-1 daily, day-0 last (the 23:59:59.999 one) and day-0 first");
});

test("H5 retention rule is identical on device and cloud", async () => {
  const { pickRetained: cloudRule } = await import("../src/cloud.js");
  const { pickRetained: webRule } = await import("../../../apps/web/src/backup-rotation.mjs");
  const base = Date.UTC(2026, 11, 1);
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let n = 0; n < 200; n++) {
    const ats = [];
    let t = base + 30 * H5_DAY;
    for (let i = 0; i < 1 + Math.floor(rnd() * 25); i++) { ats.push(t); t -= Math.floor(rnd() * 1.5 * H5_DAY); }
    assert.deepEqual([...cloudRule(ats)].sort(), [...webRule(ats)].sort());
    assert.ok(cloudRule(ats).size <= 8);
  }
});

test("H5 cloud backups: a bad state synced to the cloud can be rolled back to the previous good backup", async () => {
  const env = makeEnv();
  const token = await login(env);
  const { k } = await deviceKernel();
  const good = k.exportDb();
  assert.equal((await req(env, "PUT", "/v1/books/default/db", { token, raw: good })).status, 200);
  // Bad state: ledger wiped, then synced as the new current backup.
  const bad = (await deviceKernelEmpty()).exportDb();
  assert.equal((await req(env, "PUT", "/v1/books/default/db", { token, raw: bad })).status, 200);
  const list = (await req(env, "GET", "/v1/books/default/backups", { token })).data.backups;
  assert.equal(list.length, 2);
  const prev = (await req(env, "GET", `/v1/books/default/db?version=${encodeURIComponent(list[1].version)}`, { token })).data;
  const restored = await ObbKernel.load(wasm, { dbPath: `restore-${Math.random()}.sqlite` });
  restored.importDb(prev);
  const man = restored.call("tools.call", { bookId: "default", name: "get_system_manifest", arguments: {}, callerOrigin: OWNER, capsules, now: NOW });
  assert.equal(man.book.name, "Cloud Co");
  // Another user cannot read this user's history.
  const other = await req(env, "GET", `/v1/books/default/db?version=${encodeURIComponent(list[1].version)}`, {});
  assert.equal(other.status, 401);
});

async function deviceKernelEmpty() {
  return ObbKernel.load(wasm, { dbPath: `empty-${Math.random()}.sqlite` });
}

test("H5 cloud backups: account deletion also removes backup history", async () => {
  const env = makeEnv();
  const token = await login(env);
  const { k } = await deviceKernel();
  await req(env, "PUT", "/v1/books/default/db", { token, raw: k.exportDb() });
  k.call("book.create", { bookId: "second", name: "Two", country: "CA", region: "ON", currency: "CAD", taxRegistered: false, openingBankCents: 1, now: NOW });
  await req(env, "PUT", "/v1/books/default/db", { token, raw: k.exportDb() });
  assert.ok([...env.BOOKS.store.keys()].some((key) => key.includes("/backups/")));
  assert.equal((await req(env, "DELETE", "/v1/account", { token })).status, 200);
  assert.equal([...env.BOOKS.store.keys()].filter((key) => key.startsWith("users/")).length, 0);
});
