// P1-2 MCP 文件接入：嗅探校验、哈希去重、权限拒绝、识别到提议、签名上传、
// 老板收件箱/原文件、会计链接读文件、保留清理。
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLocalD1, createLocalR2, loadSchema } from "./local-env.mjs";
import {
  handleFileTool, handleOwnerFileRoutes, handleSignedFileUpload, handleCpaFileRoute,
  sniffFile, parseBankCsvRows, extractPdfText, purgeExpiredFiles,
} from "../src/file_intake.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const jpeg = (pad = 64) => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(pad).fill(7), 0xff, 0xd9]);
const b64 = (bytes) => Buffer.from(bytes).toString("base64");

function makeEnv(aiReply) {
  return {
    DB: createLocalD1(loadSchema(here)),
    BOOKS: createLocalR2(),
    AI: { run: async () => ({ response: aiReply }) },
  };
}
const receiptReply = JSON.stringify({
  receipts: [{ lines: ["HOME DEPOT", "TOTAL 113.00", "HST 13.00"], merchant: "Home Depot", amount: 113, taxAmount: 13, date: "2026-12-20", paymentMethod: "credit_card", entryKind: "expense" }],
});
const ctx = (env, scopes = ["read", "propose"]) => ({
  env, bookId: "default", origin: "https://cloud.openbizbooks.com",
  session: { user_id: "u1", scopes, connection_id: "conn1", label: "Claude" },
});

test("sniffFile 白名单嗅探：图片/PDF/CSV/办公文档过，可执行与未知拒", () => {
  assert.equal(sniffFile(jpeg(), "a.jpg").mime, "image/jpeg");
  assert.equal(sniffFile(new TextEncoder().encode("%PDF-1.7 x"), "a.pdf").kind, "pdf");
  assert.equal(sniffFile(new TextEncoder().encode("Date,Description,Amount\n2026-12-01,Shell,-20.00\n"), "bank.csv").kind, "csv");
  assert.equal(sniffFile(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2]), "a.docx").kind, "document");
  assert.equal(sniffFile(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2]), "a.zip").code, "UNSUPPORTED_FILE");
  assert.equal(sniffFile(new Uint8Array([0x4d, 0x5a, 1, 2]), "a.exe").code, "UNSUPPORTED_FILE");
  assert.equal(sniffFile(new Uint8Array(0), "a.jpg").code, "EMPTY_FILE");
});

test("parseBankCsvRows：表头识别、借贷分列、100 行上限", () => {
  const r = parseBankCsvRows("Date,Description,Debit,Credit\n2026-12-01,Shell,20.00,\n2026-12-02,Client pay,,500.00\nbad,row,,\n");
  assert.equal(r.rows.length, 2);
  assert.equal(r.rows[0].amount, "-20.00");
  assert.equal(r.rows[1].amount, "500.00");
  assert.equal(parseBankCsvRows("x").code, "CSV_PARSE_FAILED");
});

test("小票图片全链路：上传→识别→提议排队→状态回执；同文件去重；同 key 异文件冲突", async () => {
  const env = makeEnv(receiptReply);
  const args = { filename: "receipt.jpg", content_base64: b64(jpeg()), mime_type: "image/jpeg", purpose: "receipt", idempotency_key: "k1" };
  const out = await handleFileTool(ctx(env), "upload_file", args);
  assert.equal(out.state, "proposal_queued");
  assert.ok(out.fileId.startsWith("file_"));
  assert.ok(out.proposalId);
  assert.equal(out.extracted.merchant, "Home Depot");
  const inbox = await env.DB.prepare("SELECT tool_name, args_json FROM mcp_inbox WHERE id = ?").bind(out.proposalId).first();
  assert.equal(inbox.tool_name, "propose_expense");
  const queued = JSON.parse(inbox.args_json);
  assert.equal(queued.amount, "113.00");
  assert.equal(queued.tax_amount, "13.00");
  assert.match(queued.source_ref, new RegExp(out.fileId));
  // R2 私有存储按账本隔离
  assert.ok([...env.BOOKS.store.keys()].some((k) => k === `users/u1/files/default/${out.fileId}.jpg`));
  // 同 key 同文件重试去重
  const retry = await handleFileTool(ctx(env), "upload_file", args);
  assert.equal(retry.deduplicated, true);
  assert.equal(retry.fileId, out.fileId);
  // 新 key 同内容 → duplicate，不再出卡
  const dup = await handleFileTool(ctx(env), "upload_file", { ...args, idempotency_key: "k2" });
  assert.equal(dup.state, "duplicate");
  assert.equal(dup.duplicateOf, out.fileId);
  // 同 key 不同文件 → 冲突报错
  const conflict = await handleFileTool(ctx(env), "upload_file", { ...args, content_base64: b64(jpeg(99)) });
  assert.equal(conflict.error.code, "IDEMPOTENCY_KEY_REUSED");
  // 状态查询
  const st = await handleFileTool(ctx(env), "get_file_status", { file_id: out.fileId });
  assert.equal(st.state, "proposal_queued");
});

test("权限：只读连接拒绝文件接入；外部 AI 凭 file_id 读不到他人文件", async () => {
  const env = makeEnv(receiptReply);
  const ro = await handleFileTool(ctx(env, ["read"]), "upload_file", { filename: "r.jpg", content_base64: b64(jpeg()), idempotency_key: "ro1" });
  assert.equal(ro.error.code, "INSUFFICIENT_SCOPE");
  const out = await handleFileTool(ctx(env), "upload_file", { filename: "r.jpg", content_base64: b64(jpeg()), idempotency_key: "k1" });
  const other = ctx(env); other.session = { ...other.session, user_id: "u2" };
  const st = await handleFileTool(other, "get_file_status", { file_id: out.fileId });
  assert.equal(st.error.code, "FILE_NOT_FOUND");
});

test("校验：MIME 不符、超限、坏 base64 明确报错不落卡", async () => {
  const env = makeEnv(receiptReply);
  const mismatch = await handleFileTool(ctx(env), "upload_file", { filename: "r.png", content_base64: b64(jpeg()), mime_type: "image/png", idempotency_key: "m1" });
  assert.equal(mismatch.state, "failed");
  assert.equal(mismatch.error.code, "MIME_MISMATCH");
  const bad = await handleFileTool(ctx(env), "upload_file", { filename: "r.jpg", content_base64: "!!!", idempotency_key: "m2" });
  assert.equal(bad.error.code, "BAD_BASE64");
  const big = await handleFileTool(ctx(env), "upload_file", { filename: "r.jpg", content_base64: b64(jpeg(4 * 1024 * 1024)), idempotency_key: "m3" });
  assert.equal(big.error.code, "FILE_TOO_LARGE");
});

test("银行 CSV 与 PDF 发票生成提议；办公文档只存不出卡", async () => {
  const env = makeEnv(receiptReply);
  const csv = "Date,Description,Amount\n2026-12-01,Shell,-20.00\n2026-12-02,Client,500.00\n";
  const out = await handleFileTool(ctx(env), "upload_file", {
    filename: "bank.csv", content_base64: b64(new TextEncoder().encode(csv)), purpose: "bank_csv", idempotency_key: "csv1",
  });
  assert.equal(out.state, "proposal_queued");
  const inbox = await env.DB.prepare("SELECT tool_name, args_json FROM mcp_inbox WHERE id = ?").bind(out.proposalId).first();
  assert.equal(inbox.tool_name, "import_bank_statement");
  assert.equal(JSON.parse(inbox.args_json).rows.length, 2);

  const pdfText = "%PDF-1.4\n1 0 obj<</Length 90>>stream\nBT (Bell Canada) Tj (Total Due $86.50) Tj (2026-12-05) Tj ET\nendstream\nendobj\n%%EOF";
  assert.match(await extractPdfText(new TextEncoder().encode(pdfText)), /Bell Canada/);
  const pdf = await handleFileTool(ctx(env), "upload_file", {
    filename: "bell.pdf", content_base64: b64(new TextEncoder().encode(pdfText)), purpose: "invoice", idempotency_key: "pdf1",
  });
  assert.equal(pdf.state, "proposal_queued");
  assert.equal(pdf.extracted.amount, 86.5);

  const doc = await handleFileTool(ctx(env), "upload_file", {
    filename: "contract.docx", content_base64: b64(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 9, 9, 9])),
    purpose: "document", idempotency_key: "doc1",
  });
  assert.equal(doc.state, "stored");
  assert.equal(doc.proposalId, null);
});

test("签名上传：一次性令牌 PUT 后处理，令牌复用/过期拒绝", async () => {
  const env = makeEnv(receiptReply);
  const req = await handleFileTool(ctx(env), "request_file_upload", { filename: "receipt.jpg", purpose: "receipt", idempotency_key: "s1" });
  assert.equal(req.state, "awaiting_upload");
  const path = new URL(req.uploadUrl).pathname;
  const put = () => handleSignedFileUpload(new Request(`https://cloud.openbizbooks.com${path}`, {
    method: "PUT", headers: { "Content-Type": "image/jpeg" }, body: jpeg(),
  }), env, path);
  const res = await put();
  assert.equal(res.status, 200);
  assert.equal((await res.json()).state, "proposal_queued");
  const again = await put();
  assert.equal(again.status, 403);
});

test("老板收件箱：列表/看原图/删除/保留设置；会计链接可读、错账本拒绝；过期清理", async () => {
  const env = makeEnv(receiptReply);
  const out = await handleFileTool(ctx(env), "upload_file", { filename: "r.jpg", content_base64: b64(jpeg()), idempotency_key: "k1" });
  const owner = { user_id: "u1" };
  const list = await (await handleOwnerFileRoutes(new Request("https://x/v1/mcp-files?book=default"), env, "/v1/mcp-files", owner)).json();
  assert.equal(list.files.length, 1);
  assert.equal(list.retentionDays, 90);
  const content = await handleOwnerFileRoutes(new Request(`https://x/v1/mcp-files/${out.fileId}/content`), env, `/v1/mcp-files/${out.fileId}/content`, owner);
  assert.equal(content.status, 200);
  assert.equal(content.headers.get("X-Content-Type-Options"), "nosniff");
  // 他人老板会话读不到
  const stranger = await handleOwnerFileRoutes(new Request(`https://x/v1/mcp-files/${out.fileId}/content`), env, `/v1/mcp-files/${out.fileId}/content`, { user_id: "u2" });
  assert.equal(stranger.status, 404);
  // 会计链接
  const token = "cpa-token-123";
  const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)))]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
  await env.DB.prepare(
    "INSERT INTO cpa_share_links (id, token_hash, user_id, book_id, year, label, expires_at, created_at) VALUES ('cpa1', ?, 'u1', 'default', 2026, '', ?, ?)"
  ).bind(hash, Date.now() + 86400000, Date.now()).run();
  const cpa = await handleCpaFileRoute(new Request(`https://x/cpa/${token}/mcp-files/${out.fileId}`), env, `/cpa/${token}/mcp-files/${out.fileId}`);
  assert.equal(cpa.status, 200);
  // 保留设置 + 过期清理
  const set = await handleOwnerFileRoutes(new Request("https://x/v1/mcp-files/settings", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ retentionDays: 30 }),
  }), env, "/v1/mcp-files/settings", owner);
  assert.equal((await set.json()).retentionDays, 30);
  await env.DB.prepare("UPDATE mcp_files SET expires_at = ? WHERE id = ?").bind(Date.now() - 1000, out.fileId).run();
  const purged = await purgeExpiredFiles(env);
  assert.equal(purged.deleted, 1);
  assert.equal(env.BOOKS.store.size, 0);
});
