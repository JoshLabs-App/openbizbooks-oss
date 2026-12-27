// 用途：MCP 文件接入（P1-2）——外部 AI 经 MCP 把小票/发票图片、PDF、银行 CSV、
// 办公文档送进账本：校验嗅探 → R2 私有存储（按账本隔离）→ 识别 → 待确认提议。
// 安全模型：文件接入需 propose scope；云端永不写账本，识别结果只排队成确认卡，
// 走老板信任策略分级（文件来源不放宽额度）；文件读取仅老板会话与授权会计链接，
// 外部 AI 凭 file_id 读不到内容；文件内容不进日志，审计只记元数据。

import { enqueueProposal, payloadHash } from "./proposal_lifecycle.js";
import { dispatchProposalEvent, ensureProposalEventTables, notifyOwnerQueued } from "./proposal_events.js";
import { extractBillFromUntrustedEmail } from "./biz_agent.js";
import { recognizeReceiptBytes } from "./ai_receipt.js";
import { json, randomHex } from "./http.js";
import { parseBankCsvRows, extractPdfText } from "./file_parse.js";
export { parseBankCsvRows, extractPdfText };

export const FILE_MAX_BYTES = 10 * 1024 * 1024; // 单文件上限 10 MiB（签名上传）
export const FILE_BASE64_MAX_BYTES = 4 * 1024 * 1024; // base64 内嵌上限 4 MiB（MCP 消息体积现实）
export const FILE_OCR_MAX_BYTES = Math.floor(1.5 * 1024 * 1024); // 与小票识别网关同上限
export const FILE_UPLOAD_TOKEN_TTL_MS = 15 * 60 * 1000;
export const FILE_DEFAULT_RETENTION_DAYS = 90;
const FILE_PURPOSES = new Set(["receipt", "invoice", "bank_csv", "document"]);
const MAX_ATTEMPTS = 3;

export const FILE_TOOLS = [
  {
    name: "upload_file",
    title: "Upload a receipt/invoice file",
    description:
      "[queued for owner's device] Send a receipt or invoice photo (JPEG/PNG/WebP/GIF/HEIC, max 1.5 MiB for scanning), a PDF invoice, a bank-statement CSV, or an office document (DOCX/XLSX/TXT, stored for the owner) into the owner's book as base64 (max 4 MiB; use request_file_upload for larger files). The file is scanned and turned into a confirmation card the owner approves in the app — nothing is posted until the owner confirms (or a pre-authorized trust rule auto-posts a small ordinary expense). Returns file_id, processing state and proposalId when a card was queued. Identical files are deduplicated by content hash. Requires an idempotency_key; reuse it only to retry the identical upload.",
    inputSchema: {
      type: "object",
      properties: {
        filename: { type: "string", description: "Original file name with extension, e.g. receipt.jpg" },
        content_base64: { type: "string", description: "Base64-encoded file bytes (data: URI also accepted)" },
        mime_type: { type: "string", description: "Declared MIME type; the server sniffs the real type and rejects mismatches" },
        purpose: { type: "string", enum: ["receipt", "invoice", "bank_csv", "document"], description: "receipt/invoice: scan into an expense/income card; bank_csv: parse rows into one bank-import card; document: store only" },
        note: { type: "string", description: "Short note for the owner (what this file is)" },
        idempotency_key: { type: "string" },
      },
      required: ["filename", "content_base64", "idempotency_key"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "request_file_upload",
    title: "Request a signed file-upload URL",
    description:
      "[queued for owner's device] For files over 4 MiB (up to 10 MiB), get a one-time signed upload URL (valid 15 minutes), then HTTP PUT the raw file bytes to it with the file's Content-Type. After the PUT, call get_file_status with the returned file_id. Same scanning, confirmation-card and deduplication behaviour as upload_file.",
    inputSchema: {
      type: "object",
      properties: {
        filename: { type: "string" },
        mime_type: { type: "string" },
        purpose: { type: "string", enum: ["receipt", "invoice", "bank_csv", "document"] },
        note: { type: "string" },
        idempotency_key: { type: "string" },
      },
      required: ["filename", "idempotency_key"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "get_file_status",
    title: "Check an uploaded file's status",
    description:
      "Processing state of a file this connection uploaded: awaiting_upload / processing / proposal_queued (with proposalId) / stored (no card; owner can see it in the file inbox) / duplicate / failed (with error and whether retry helps). You cannot read file contents back; only the owner and their authorized accountant can open the original.",
    inputSchema: {
      type: "object",
      properties: { file_id: { type: "string" } },
      required: ["file_id"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];
export const FILE_TOOL_NAMES = new Set(FILE_TOOLS.map((t) => t.name));

const DDL = [
  `CREATE TABLE IF NOT EXISTS mcp_files (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, book_id TEXT NOT NULL,
    connection_id TEXT NOT NULL DEFAULT '', client_label TEXT NOT NULL DEFAULT '',
    filename TEXT NOT NULL DEFAULT '', mime TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT '',
    purpose TEXT NOT NULL DEFAULT 'receipt', note TEXT NOT NULL DEFAULT '',
    size_bytes INTEGER NOT NULL DEFAULT 0, sha256 TEXT NOT NULL DEFAULT '',
    r2_key TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT 'awaiting_upload'
      CHECK (state IN ('awaiting_upload','processing','proposal_queued','stored','duplicate','failed','deleted')),
    proposal_ids_json TEXT NOT NULL DEFAULT '[]', extracted_json TEXT NOT NULL DEFAULT '{}',
    duplicate_of TEXT NOT NULL DEFAULT '', error_code TEXT NOT NULL DEFAULT '', error_message TEXT NOT NULL DEFAULT '',
    attempts INTEGER NOT NULL DEFAULT 0, idempotency_key TEXT NOT NULL DEFAULT '',
    upload_token_hash TEXT NOT NULL DEFAULT '', upload_expires_at INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, expires_at INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mcp_files_user_book ON mcp_files(user_id, book_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_mcp_files_hash ON mcp_files(user_id, book_id, sha256)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_mcp_files_idem ON mcp_files(user_id, book_id, idempotency_key) WHERE idempotency_key != ''`,
  `CREATE TABLE IF NOT EXISTS mcp_file_settings (
    user_id TEXT PRIMARY KEY, retention_days INTEGER NOT NULL DEFAULT ${FILE_DEFAULT_RETENTION_DAYS}, updated_at INTEGER NOT NULL
  )`,
];
let tablesReady = null;
export function ensureFileTables(env) {
  if (!tablesReady) {
    tablesReady = (async () => { for (const sql of DDL) await env.DB.prepare(sql).run(); })()
      .catch((e) => { tablesReady = null; throw e; });
  }
  return tablesReady;
}

async function sha256Hex(data) {
  const buf = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const d = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const startsWith = (b, sig) => sig.every((v, i) => b[i] === v);
const ascii = (b, from, len) => new TextDecoder().decode(b.slice(from, from + len));

/** MIME 嗅探：只认文件头，不认声明。返回 {kind,mime,ext} 或 {error,code}。 */
export function sniffFile(bytes, filename = "") {
  const b = bytes;
  if (!b || b.length === 0) return { error: "File is empty.", code: "EMPTY_FILE" };
  if (startsWith(b, [0xff, 0xd8, 0xff])) return { kind: "image", mime: "image/jpeg", ext: "jpg" };
  if (startsWith(b, [0x89, 0x50, 0x4e, 0x47])) return { kind: "image", mime: "image/png", ext: "png" };
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") return { kind: "image", mime: "image/webp", ext: "webp" };
  if (ascii(b, 0, 4) === "GIF8") return { kind: "image", mime: "image/gif", ext: "gif" };
  if (ascii(b, 4, 4) === "ftyp" && /^(heic|heix|hevc|heim|heis|hevm|hevs|mif1|mif2|msf1|heim)/.test(ascii(b, 8, 4))) {
    return { kind: "image", mime: "image/heic", ext: "heic" };
  }
  if (ascii(b, 0, 5) === "%PDF-") return { kind: "pdf", mime: "application/pdf", ext: "pdf" };
  if (startsWith(b, [0x50, 0x4b, 0x03, 0x04])) {
    const ext = String(filename).toLowerCase().split(".").pop();
    if (ext === "docx") return { kind: "document", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ext };
    if (ext === "xlsx") return { kind: "document", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ext };
    return { error: "Only DOCX/XLSX office documents are accepted (ZIP archives are not).", code: "UNSUPPORTED_FILE" };
  }
  // 可执行/脚本魔数一律拒绝（病毒与恶意文件基本防护：白名单制，未知即拒）
  if (startsWith(b, [0x4d, 0x5a]) || startsWith(b, [0x7f, 0x45, 0x4c, 0x46]) || ascii(b, 0, 2) === "#!") {
    return { error: "Executable files are not accepted.", code: "UNSUPPORTED_FILE" };
  }
  const head = b.slice(0, 8192);
  if (!head.includes(0)) {
    let text;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(head); } catch { text = null; }
    if (text !== null) {
      const ext = String(filename).toLowerCase().split(".").pop();
      const lines = text.split(/\r?\n/).filter((l) => l.trim());
      const looksCsv = ext === "csv" || (lines.length >= 2 && lines.slice(0, 3).every((l) => (l.match(/,/g) || []).length >= 2));
      if (looksCsv) return { kind: "csv", mime: "text/csv", ext: "csv" };
      if (ext === "txt" || ext === "md") return { kind: "text", mime: "text/plain", ext };
      return { error: "Text files must be .csv, .txt or .md.", code: "UNSUPPORTED_FILE" };
    }
  }
  return { error: "Unsupported file type. Accepted: JPEG/PNG/WebP/GIF/HEIC images, PDF, CSV, DOCX/XLSX, TXT/MD.", code: "UNSUPPORTED_FILE" };
}

function cleanFilename(raw) {
  return String(raw || "file").replace(/[\u0000-\u001f/\\]/g, "_").slice(0, 120) || "file";
}
function cleanPurpose(raw, kind) {
  const p = String(raw || "").trim().toLowerCase();
  if (FILE_PURPOSES.has(p)) return p;
  return kind === "csv" ? "bank_csv" : kind === "document" || kind === "text" ? "document" : "receipt";
}

async function retentionDays(env, userId) {
  const row = await env.DB.prepare("SELECT retention_days FROM mcp_file_settings WHERE user_id = ?").bind(userId).first().catch(() => null);
  const d = Number(row?.retention_days);
  return Number.isFinite(d) && d >= 7 && d <= 3650 ? Math.trunc(d) : FILE_DEFAULT_RETENTION_DAYS;
}

function publicFile(row) {
  let proposalIds = [];
  let extracted = {};
  try { proposalIds = JSON.parse(row.proposal_ids_json || "[]"); } catch { /* ignore */ }
  try { extracted = JSON.parse(row.extracted_json || "{}"); } catch { /* ignore */ }
  return {
    fileId: row.id, filename: row.filename, mime: row.mime, kind: row.kind, purpose: row.purpose,
    sizeBytes: row.size_bytes, sha256: row.sha256 || null, state: row.state,
    proposalId: proposalIds[0] || null, proposalIds,
    duplicateOf: row.duplicate_of || null,
    extracted: extracted.summary ? { summary: extracted.summary, merchant: extracted.merchant || null, amount: extracted.amount ?? null, date: extracted.date || null, rows: extracted.rows ?? null, duplicateWarning: extracted.duplicateWarning || null } : null,
    error: row.error_code ? { code: row.error_code, message: row.error_message, retryable: row.attempts < MAX_ATTEMPTS } : null,
    attempts: row.attempts, createdAt: row.created_at, updatedAt: row.updated_at,
    expiresAt: row.expires_at || null,
  };
}

async function auditFile(env, row, action) {
  // 审计只记元数据，文件内容与识别文本不进日志
  await env.DB.prepare(
    `INSERT INTO mcp_audit_log (id, user_id, connection_id, client_label, method, tool_name, outcome, created_at)
     VALUES (?, ?, ?, ?, 'file', ?, ?, ?)`
  ).bind(`aud_${randomHex(10)}`, row.user_id, row.connection_id || "", row.client_label || "", action, row.state, Date.now()).run().catch(() => {});
}

async function setFileState(env, id, patch) {
  const sets = [];
  const vals = [];
  for (const [k, v] of Object.entries(patch)) { sets.push(`${k} = ?`); vals.push(v); }
  sets.push("updated_at = ?"); vals.push(Date.now(), id);
  await env.DB.prepare(`UPDATE mcp_files SET ${sets.join(", ")} WHERE id = ?`).bind(...vals).run();
  return env.DB.prepare("SELECT * FROM mcp_files WHERE id = ?").bind(id).first();
}

const centsToDecimal = (cents) => {
  const abs = String(Math.abs(Math.trunc(cents))).padStart(3, "0");
  return `${cents < 0 ? "-" : ""}${abs.slice(0, -2)}.${abs.slice(-2)}`;
};

async function enqueueFileProposal(env, row, toolName, args) {
  const inboxId = `mi_${crypto.randomUUID()}`;
  const enqueued = await enqueueProposal(env, {
    userId: row.user_id, bookId: row.book_id, toolName, args,
    key: args.idempotency_key, legacyKey: null,
    hash: await payloadHash(toolName, args), derived: true,
    clientId: `remote:${row.client_label || "mcp-file"}`, inboxId, now: Date.now(),
  });
  const proposalId = enqueued.proposalId || inboxId;
  if (enqueued.outcome === "queued" || enqueued.outcome === "requeued_after_terminal") {
    await ensureProposalEventTables(env).catch(() => {});
    if (row.connection_id) {
      await env.DB.prepare(
        "INSERT OR IGNORE INTO mcp_inbox_connections (inbox_id, user_id, connection_id, created_at) VALUES (?, ?, ?, ?)"
      ).bind(inboxId, row.user_id, row.connection_id, Date.now()).run().catch(() => {});
    }
    await notifyOwnerQueued(env, {
      userId: row.user_id, bookId: row.book_id, inboxId: proposalId, toolName,
      clientLabel: row.client_label || "外部 AI 文件",
    }).catch(() => {});
  }
  return proposalId;
}

/** 重复账单检测：同账本 90 天内已有文件提议同商家+同金额+同日期 → 警告（不拦截，老板卡上核对）。 */
async function duplicateBillWarning(env, row, merchant, amountCents, date) {
  if (!merchant || !amountCents) return null;
  const rows = await env.DB.prepare(
    "SELECT id, extracted_json FROM mcp_files WHERE user_id = ? AND book_id = ? AND id != ? AND state = 'proposal_queued' AND created_at >= ? ORDER BY created_at DESC LIMIT 50"
  ).bind(row.user_id, row.book_id, row.id, Date.now() - 90 * 86400000).all();
  for (const r of rows.results || []) {
    try {
      const ex = JSON.parse(r.extracted_json || "{}");
      if (ex.merchant && ex.merchant.toLowerCase() === merchant.toLowerCase()
        && Math.round(Number(ex.amount) * 100) === amountCents && (!date || !ex.date || ex.date === date)) {
        return `Possible duplicate: file ${r.id} already queued ${merchant} ${centsToDecimal(amountCents)}${date ? ` on ${date}` : ""}. Owner: check before approving.`;
      }
    } catch { /* ignore */ }
  }
  return null;
}

/** 处理管线：识别 → 提议。失败落 failed（可重试），识别不出落 stored（老板收件箱可见）。 */
export async function processFile(env, row) {
  await ensureFileTables(env);
  row = await setFileState(env, row.id, { state: "processing", attempts: (row.attempts || 0) + 1, error_code: "", error_message: "" });
  try {
    const obj = await env.BOOKS.get(row.r2_key);
    if (!obj) throw Object.assign(new Error("Stored file object is missing."), { code: "FILE_OBJECT_MISSING" });
    const bytes = new Uint8Array(await obj.arrayBuffer());
    const sourceRef = `文件接入 file:${row.id} ${row.filename}`;
    const finish = async (state, extracted, proposalIds = []) => {
      const updated = await setFileState(env, row.id, {
        state, extracted_json: JSON.stringify(extracted).slice(0, 4000),
        proposal_ids_json: JSON.stringify(proposalIds),
      });
      await auditFile(env, updated, "upload_file");
      await dispatchProposalEvent(env, {
        type: state === "proposal_queued" ? "file.proposal_queued" : "file.processed",
        proposalId: proposalIds[0] || row.id, fileId: row.id, fileState: state,
        userId: row.user_id, bookId: row.book_id, toolName: "upload_file", state,
      }).catch(() => {});
      return updated;
    };

    if (row.kind === "image" && row.purpose !== "document") {
      if (bytes.length > FILE_OCR_MAX_BYTES) {
        throw Object.assign(new Error("Image is over the 1.5 MiB scanning limit; compress it and upload again."), { code: "IMAGE_TOO_LARGE" });
      }
      const used = await bumpAiUsage(env, row.user_id);
      if (used > 300) throw Object.assign(new Error("Today's cloud receipt-scanning limit is reached; retry tomorrow."), { code: "AI_RATE_LIMITED" });
      const result = await recognizeReceiptBytes(env, { bytes, mime: row.mime });
      const receipts = (result.receipts || []).filter((r) => r.amount !== undefined).slice(0, 4);
      if (!receipts.length) {
        return finish("stored", { summary: "No readable receipt amount found; stored for the owner to review." });
      }
      const proposalIds = [];
      let firstExtracted = null;
      for (let i = 0; i < receipts.length; i++) {
        const r = receipts[i];
        const amountCents = Math.round(r.amount * 100);
        const dupWarn = await duplicateBillWarning(env, row, r.merchant || "", amountCents, r.date || "");
        const toolName = r.entryKind === "income" ? "propose_income_or_payment" : "propose_expense";
        const args = {
          idempotency_key: `file-${row.id}-${i}`,
          amount: centsToDecimal(amountCents),
          amount_is_gross: true,
          ...(r.taxAmount !== undefined ? { tax_amount: centsToDecimal(Math.round(r.taxAmount * 100)) } : {}),
          ...(r.merchant ? (toolName === "propose_expense" ? { merchant: r.merchant } : { customer: r.merchant }) : {}),
          ...(r.date ? { date: r.date } : {}),
          ...(r.paymentMethod === "cash" ? { payment_account: "1000" } : {}),
          memo: row.note || `Receipt file ${row.filename}`,
          source_ref: sourceRef,
          reasoning: `外部 AI 上传文件识别${dupWarn ? `；${dupWarn}` : ""}`,
        };
        proposalIds.push(await enqueueFileProposal(env, row, toolName, args));
        if (!firstExtracted) {
          firstExtracted = {
            summary: `${r.merchant || "Receipt"} ${centsToDecimal(amountCents)}${receipts.length > 1 ? ` (+${receipts.length - 1} more)` : ""}`,
            merchant: r.merchant || null, amount: r.amount, date: r.date || null,
            ...(dupWarn ? { duplicateWarning: dupWarn } : {}),
          };
        }
      }
      return finish("proposal_queued", firstExtracted, proposalIds);
    }

    if (row.kind === "csv" || row.purpose === "bank_csv") {
      const parsed = parseBankCsvRows(new TextDecoder().decode(bytes));
      if (parsed.error) throw Object.assign(new Error(parsed.error), { code: parsed.code });
      const args = {
        idempotency_key: `file-${row.id}-csv`,
        rows: parsed.rows,
        source_ref: sourceRef,
        reasoning: `外部 AI 上传银行 CSV（${parsed.rows.length} 行${parsed.truncated ? `，另有 ${parsed.truncated} 行超上限未含` : ""}）`,
      };
      const proposalId = await enqueueFileProposal(env, row, "import_bank_statement", args);
      return finish("proposal_queued", {
        summary: `Bank CSV: ${parsed.rows.length} rows${parsed.truncated ? ` (${parsed.truncated} more over the 100-row card limit)` : ""}`,
        rows: parsed.rows.length,
      }, [proposalId]);
    }

    if (row.kind === "pdf" || row.kind === "text") {
      const text = row.kind === "pdf" ? await extractPdfText(bytes) : new TextDecoder().decode(bytes).slice(0, 8000);
      if (text.trim().length >= 20) {
        const parsed = await extractBillFromUntrustedEmail(env, {
          from: "", subject: row.filename, text, dateFallback: new Date().toISOString().slice(0, 10),
        }).catch(() => null);
        if (parsed?.isBill) {
          const dupWarn = await duplicateBillWarning(env, row, parsed.merchant, parsed.amountCents, parsed.date);
          const args = {
            idempotency_key: `file-${row.id}-bill`,
            merchant: parsed.merchant,
            amount: centsToDecimal(parsed.amountCents),
            amount_is_gross: true,
            ...(parsed.taxCents > 0 ? { tax_amount: centsToDecimal(parsed.taxCents) } : {}),
            date: parsed.date,
            expense_account: parsed.expenseAccount,
            payment_account: "1000",
            memo: row.note || parsed.summary,
            source_ref: sourceRef,
            reasoning: `外部 AI 上传${row.kind === "pdf" ? " PDF 发票" : "文件"}识别${dupWarn ? `；${dupWarn}` : ""}`,
          };
          const proposalId = await enqueueFileProposal(env, row, "propose_expense", args);
          return finish("proposal_queued", {
            summary: parsed.summary, merchant: parsed.merchant,
            amount: parsed.amountCents / 100, date: parsed.date,
            ...(dupWarn ? { duplicateWarning: dupWarn } : {}),
          }, [proposalId]);
        }
      }
      return finish("stored", { summary: row.kind === "pdf" ? "PDF stored; no readable bill text found (scanned PDFs need a photo upload for scanning)." : "Document stored for the owner." });
    }

    return finish("stored", { summary: "Document stored for the owner." });
  } catch (e) {
    const updated = await setFileState(env, row.id, {
      state: "failed", error_code: e.code || "FILE_PROCESS_FAILED",
      error_message: String(e.message || e).slice(0, 300),
    });
    await auditFile(env, updated, "upload_file");
    await dispatchProposalEvent(env, {
      type: "file.failed", proposalId: row.id, fileId: row.id, fileState: "failed",
      userId: row.user_id, bookId: row.book_id, toolName: "upload_file", state: "failed",
    }).catch(() => {});
    return updated;
  }
}

async function bumpAiUsage(env, userId) {
  const day = new Date().toISOString().slice(0, 10);
  await env.DB.prepare(
    "INSERT INTO ai_usage (user_id, day, calls) VALUES (?, ?, 1) ON CONFLICT(user_id, day) DO UPDATE SET calls = calls + 1"
  ).bind(userId, day).run().catch(() => {});
  const row = await env.DB.prepare("SELECT calls FROM ai_usage WHERE user_id = ? AND day = ?").bind(userId, day).first().catch(() => null);
  return Number(row?.calls || 0);
}

function decodeBase64(raw) {
  const s = String(raw || "").replace(/^data:[^;]+;base64,/i, "").replace(/\s+/g, "");
  if (!s || s.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) return null;
  try {
    const bin = atob(s);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  } catch { return null; }
}

async function createFileRow(env, ctx, { filename, purpose, note, idempotencyKey }) {
  const now = Date.now();
  const id = `file_${randomHex(12)}`;
  const days = await retentionDays(env, ctx.session.user_id);
  await env.DB.prepare(
    `INSERT INTO mcp_files (id, user_id, book_id, connection_id, client_label, filename, purpose, note,
       idempotency_key, created_at, updated_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    id, ctx.session.user_id, ctx.bookId, ctx.session.connection_id || "",
    ctx.session.label || ctx.session.device_name || "", cleanFilename(filename),
    FILE_PURPOSES.has(String(purpose || "").toLowerCase()) ? String(purpose).toLowerCase() : "receipt",
    String(note || "").slice(0, 200), idempotencyKey, now, now, now + days * 86400000,
  ).run();
  return env.DB.prepare("SELECT * FROM mcp_files WHERE id = ?").bind(id).first();
}

/** 字节落 R2 + 嗅探/去重/处理。upload_file 与签名上传共用。 */
async function acceptFileBytes(env, row, bytes, declaredMime) {
  const sniff = sniffFile(bytes, row.filename);
  if (sniff.error) {
    return setFileState(env, row.id, { state: "failed", error_code: sniff.code, error_message: sniff.error, size_bytes: bytes.length });
  }
  const declared = String(declaredMime || "").split(";")[0].trim().toLowerCase();
  if (declared && declared !== "application/octet-stream" && declared !== sniff.mime
    && !(declared === "image/jpg" && sniff.mime === "image/jpeg")
    && !(declared === "image/heif" && sniff.mime === "image/heic")) {
    return setFileState(env, row.id, {
      state: "failed", error_code: "MIME_MISMATCH", size_bytes: bytes.length,
      error_message: `Declared type ${declared} does not match the actual file type ${sniff.mime}; upload rejected.`,
    });
  }
  const sha = await sha256Hex(bytes);
  const dup = await env.DB.prepare(
    "SELECT * FROM mcp_files WHERE user_id = ? AND book_id = ? AND sha256 = ? AND id != ? AND state != 'deleted' ORDER BY created_at ASC LIMIT 1"
  ).bind(row.user_id, row.book_id, sha, row.id).first();
  if (dup) {
    const updated = await setFileState(env, row.id, {
      state: "duplicate", sha256: sha, size_bytes: bytes.length, mime: sniff.mime, kind: sniff.kind,
      purpose: cleanPurpose(row.purpose, sniff.kind), duplicate_of: dup.id,
      proposal_ids_json: dup.proposal_ids_json || "[]",
      extracted_json: JSON.stringify({ summary: `Identical file already received as ${dup.id}; no new card queued.` }),
    });
    await auditFile(env, updated, "upload_file");
    return updated;
  }
  const r2Key = `users/${row.user_id}/files/${encodeURIComponent(row.book_id)}/${row.id}.${sniff.ext}`;
  await env.BOOKS.put(r2Key, bytes, {
    httpMetadata: { contentType: sniff.mime },
    customMetadata: { sha256: sha, bookId: row.book_id, expiresAt: String(row.expires_at || "") },
  });
  const stored = await setFileState(env, row.id, {
    sha256: sha, size_bytes: bytes.length, mime: sniff.mime, kind: sniff.kind,
    purpose: cleanPurpose(row.purpose, sniff.kind), r2_key: r2Key, state: "processing",
  });
  return processFile(env, stored);
}

/** MCP 文件工具入口（cloud.js 调用；scope 已在外层把关，这里再验 propose）。 */
export async function handleFileTool(ctx, name, args) {
  const { env, session } = ctx;
  await ensureFileTables(env);
  const scopes = session.scopes || [];
  if (!scopes.includes("propose")) {
    return { error: { code: "INSUFFICIENT_SCOPE", message: "File intake needs the propose scope; this connection is read-only.", recoveryHint: "Ask the owner to re-authorize with the propose scope (Settings → External AI connections)." } };
  }
  if (name === "get_file_status") {
    const row = await env.DB.prepare("SELECT * FROM mcp_files WHERE id = ? AND user_id = ? AND book_id = ?")
      .bind(String(args.file_id || ""), session.user_id, ctx.bookId).first();
    if (!row) return { error: { code: "FILE_NOT_FOUND", message: "No such file in this book.", recoveryHint: "Use the file_id returned by upload_file / request_file_upload for this same book." } };
    return { ...publicFile(row), nextStep: row.state === "proposal_queued" ? "Card queued for the owner; check get_proposal_status with proposal_id. Nothing is posted until the owner confirms." : row.state === "failed" ? "Processing failed; see error. Fix and re-upload with a new idempotency_key." : "Stored/processing; poll get_file_status or wait for the webhook." };
  }
  const idem = String(args.idempotency_key || "").trim();
  if (!idem) return { error: { code: "IDEMPOTENCY_KEY_REQUIRED", message: `${name} requires an idempotency_key`, recoveryHint: "Generate one stable key per file and reuse it on retries." } };
  const existing = await env.DB.prepare("SELECT * FROM mcp_files WHERE user_id = ? AND book_id = ? AND idempotency_key = ?")
    .bind(session.user_id, ctx.bookId, idem).first();
  if (name === "request_file_upload") {
    if (existing && existing.state !== "awaiting_upload") return { ...publicFile(existing), deduplicated: true };
    const row = existing || await createFileRow(env, ctx, { filename: args.filename, purpose: args.purpose, note: args.note, idempotencyKey: idem });
    const token = randomHex(32);
    await setFileState(env, row.id, {
      state: "awaiting_upload", upload_token_hash: await sha256Hex(token),
      upload_expires_at: Date.now() + FILE_UPLOAD_TOKEN_TTL_MS,
    });
    const origin = ctx.origin || "https://cloud.openbizbooks.com";
    return {
      fileId: row.id, state: "awaiting_upload",
      uploadUrl: `${origin}/v1/mcp-files/upload/${row.id}.${token}`,
      method: "PUT", maxBytes: FILE_MAX_BYTES, expiresInSec: FILE_UPLOAD_TOKEN_TTL_MS / 1000,
      nextStep: "PUT the raw file bytes to uploadUrl with the file's Content-Type within 15 minutes, then call get_file_status.",
    };
  }
  // upload_file
  const bytes = decodeBase64(args.content_base64);
  if (!bytes) return { error: { code: "BAD_BASE64", message: "content_base64 is not valid base64.", recoveryHint: "Send the raw file bytes base64-encoded." } };
  if (bytes.length > FILE_BASE64_MAX_BYTES) {
    return { error: { code: "FILE_TOO_LARGE", message: `Base64 upload is capped at ${FILE_BASE64_MAX_BYTES} bytes; this file is ${bytes.length}.`, recoveryHint: "Use request_file_upload for a signed PUT URL (up to 10 MiB), or compress the image." } };
  }
  if (existing) {
    const sha = await sha256Hex(bytes);
    if (existing.sha256 && existing.sha256 !== sha) {
      return { error: { code: "IDEMPOTENCY_KEY_REUSED", message: "This idempotency_key was already used for a different file; nothing new was stored.", recoveryHint: "Use a new key for a different file." }, fileId: existing.id, state: existing.state };
    }
    if (existing.state !== "awaiting_upload") return { ...publicFile(existing), deduplicated: true };
  }
  const row = existing || await createFileRow(env, ctx, { filename: args.filename, purpose: args.purpose, note: args.note, idempotencyKey: idem });
  const done = await acceptFileBytes(env, row, bytes, args.mime_type);
  return {
    ...publicFile(done),
    nextStep: done.state === "proposal_queued"
      ? "Scanned and queued as a confirmation card; the owner has been notified. Check get_proposal_status with proposal_id — nothing is posted until the owner confirms."
      : done.state === "duplicate"
        ? "Identical file already received; no new card queued. See duplicateOf / proposalId."
        : done.state === "stored"
          ? "Stored in the owner's file inbox; no card could be generated from it."
          : "Processing failed; see error.",
  };
}

/** 签名上传 PUT（一次性令牌，公开端点；令牌只存哈希）。 */
export async function handleSignedFileUpload(request, env, path) {
  const m = path.match(/^\/v1\/mcp-files\/upload\/(file_[0-9a-f]+)\.([0-9a-f]{64})$/);
  if (!m || request.method !== "PUT") return null;
  await ensureFileTables(env);
  const row = await env.DB.prepare("SELECT * FROM mcp_files WHERE id = ?").bind(m[1]).first();
  if (!row || row.state !== "awaiting_upload" || !row.upload_token_hash
    || row.upload_token_hash !== await sha256Hex(m[2]) || row.upload_expires_at < Date.now()) {
    return json({ error: "Upload link is invalid, expired or already used.", code: "UPLOAD_TOKEN_INVALID" }, 403);
  }
  const declaredLen = Number(request.headers.get("Content-Length") || 0);
  if (declaredLen > FILE_MAX_BYTES) return json({ error: `File exceeds the ${FILE_MAX_BYTES}-byte limit.`, code: "FILE_TOO_LARGE" }, 413);
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length > FILE_MAX_BYTES) return json({ error: `File exceeds the ${FILE_MAX_BYTES}-byte limit.`, code: "FILE_TOO_LARGE" }, 413);
  await setFileState(env, row.id, { upload_token_hash: "", upload_expires_at: 0 });
  const done = await acceptFileBytes(env, row, bytes, request.headers.get("Content-Type") || "");
  return json(publicFile(done), done.state === "failed" ? 422 : 200);
}

async function serveFileContent(env, row) {
  const obj = await env.BOOKS.get(row.r2_key);
  if (!obj) return json({ error: "File object missing.", code: "FILE_OBJECT_MISSING" }, 404);
  const inline = row.kind === "image" || row.kind === "pdf";
  return new Response(await obj.arrayBuffer(), {
    headers: {
      "Content-Type": row.mime || "application/octet-stream",
      "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${encodeURIComponent(row.filename)}"`,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox",
      "Cache-Control": "private, no-store",
    },
  });
}

/** 老板文件收件箱路由（老板会话；外部连接令牌在 index 层已被挡）。 */
export async function handleOwnerFileRoutes(request, env, path, session) {
  if (!path.startsWith("/v1/mcp-files")) return null;
  await ensureFileTables(env);
  const userId = session.user_id;
  if (path === "/v1/mcp-files" && request.method === "GET") {
    const url = new URL(request.url);
    const bookId = url.searchParams.get("book") || "";
    const rows = bookId
      ? await env.DB.prepare("SELECT * FROM mcp_files WHERE user_id = ? AND book_id = ? AND state != 'deleted' ORDER BY created_at DESC LIMIT 100").bind(userId, bookId).all()
      : await env.DB.prepare("SELECT * FROM mcp_files WHERE user_id = ? AND state != 'deleted' ORDER BY created_at DESC LIMIT 100").bind(userId).all();
    return json({ files: (rows.results || []).map((r) => ({ ...publicFile(r), bookId: r.book_id, clientLabel: r.client_label, note: r.note })), retentionDays: await retentionDays(env, userId) });
  }
  if (path === "/v1/mcp-files/settings" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    const days = Math.trunc(Number(body.retentionDays));
    if (!Number.isFinite(days) || days < 7 || days > 3650) return json({ error: "retentionDays must be 7–3650.", code: "INVALID_RETENTION" }, 400);
    await env.DB.prepare(
      "INSERT INTO mcp_file_settings (user_id, retention_days, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET retention_days = excluded.retention_days, updated_at = excluded.updated_at"
    ).bind(userId, days, Date.now()).run();
    return json({ ok: true, retentionDays: days });
  }
  if (path === "/v1/mcp-files/cleanup" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    const scope = body.scope === "failed" ? "failed" : "expired";
    const now = Date.now();
    const rows = scope === "failed"
      ? await env.DB.prepare("SELECT * FROM mcp_files WHERE user_id = ? AND state = 'failed'").bind(userId).all()
      : await env.DB.prepare("SELECT * FROM mcp_files WHERE user_id = ? AND state != 'deleted' AND expires_at > 0 AND expires_at < ?").bind(userId, now).all();
    let deleted = 0;
    for (const r of rows.results || []) {
      if (r.r2_key) await env.BOOKS.delete(r.r2_key).catch(() => {});
      await setFileState(env, r.id, { state: "deleted", r2_key: "" });
      deleted++;
    }
    return json({ ok: true, deleted });
  }
  const m = path.match(/^\/v1\/mcp-files\/(file_[0-9a-f]+)(\/content|\/retry)?$/);
  if (!m) return null;
  const row = await env.DB.prepare("SELECT * FROM mcp_files WHERE id = ? AND user_id = ?").bind(m[1], userId).first();
  if (!row || row.state === "deleted") return json({ error: "File not found.", code: "FILE_NOT_FOUND" }, 404);
  if (m[2] === "/content" && request.method === "GET") return serveFileContent(env, row);
  if (m[2] === "/retry" && request.method === "POST") {
    if (row.state !== "failed") return json({ error: "Only failed files can be retried.", code: "NOT_FAILED" }, 409);
    if (row.attempts >= MAX_ATTEMPTS) return json({ error: "Retry limit reached; delete it or upload again.", code: "RETRY_EXHAUSTED" }, 409);
    const done = await processFile(env, row);
    return json(publicFile(done));
  }
  if (!m[2] && request.method === "DELETE") {
    if (row.r2_key) await env.BOOKS.delete(row.r2_key).catch(() => {});
    await setFileState(env, row.id, { state: "deleted", r2_key: "" });
    return json({ ok: true, deleted: row.id });
  }
  if (!m[2] && request.method === "GET") return json({ ...publicFile(row), bookId: row.book_id, clientLabel: row.client_label, note: row.note });
  return null;
}

/** 授权会计读原文件：CPA 分享链接令牌（哈希校验、未撤销未过期、账本匹配）。 */
export async function handleCpaFileRoute(request, env, path) {
  const m = path.match(/^\/cpa\/([^/]+)\/mcp-files\/(file_[0-9a-f]+)$/);
  if (!m || request.method !== "GET") return null;
  await ensureFileTables(env);
  const tokenHash = await sha256Hex(decodeURIComponent(m[1]));
  const link = await env.DB.prepare("SELECT * FROM cpa_share_links WHERE token_hash = ?").bind(tokenHash).first().catch(() => null);
  if (!link || link.revoked_at || link.expires_at < Date.now()) return json({ error: "Link invalid or expired.", code: "CPA_LINK_INVALID" }, 403);
  const row = await env.DB.prepare("SELECT * FROM mcp_files WHERE id = ? AND user_id = ? AND book_id = ?")
    .bind(m[2], link.user_id, link.book_id).first();
  if (!row || row.state === "deleted" || !row.r2_key) return json({ error: "File not found.", code: "FILE_NOT_FOUND" }, 404);
  return serveFileContent(env, row);
}

/** 保留期清理（cron 每日）：过期文件删 R2 对象并标 deleted；awaiting_upload 超时标 failed。 */
export async function purgeExpiredFiles(env, now = Date.now()) {
  await ensureFileTables(env);
  const stale = await env.DB.prepare(
    "SELECT * FROM mcp_files WHERE state = 'awaiting_upload' AND upload_expires_at > 0 AND upload_expires_at < ? LIMIT 100"
  ).bind(now).all();
  for (const r of stale.results || []) {
    await setFileState(env, r.id, { state: "failed", error_code: "UPLOAD_EXPIRED", error_message: "Signed upload link expired before the file arrived." });
  }
  const rows = await env.DB.prepare(
    "SELECT * FROM mcp_files WHERE state != 'deleted' AND expires_at > 0 AND expires_at < ? LIMIT 200"
  ).bind(now).all();
  let deleted = 0;
  for (const r of rows.results || []) {
    if (r.r2_key) await env.BOOKS.delete(r.r2_key).catch(() => {});
    await setFileState(env, r.id, { state: "deleted", r2_key: "" });
    deleted++;
  }
  return { deleted, expiredUploads: (stale.results || []).length };
}

/** MCP tools/call 文件工具分流（cloud.js 调用）：scope 把关 + 错误包装，返回 toolResult 形。 */
export async function handleFileToolCall(ctx, name, args, toolResult) {
  const scopes = ctx.session.scopes || [];
  if (!scopes.includes("propose")) {
    return toolResult({ error: { code: "INSUFFICIENT_SCOPE", message: `This connection has scopes [${scopes.join(", ")}] and cannot call ${name}.`, recoveryHint: "File intake needs the propose scope. Ask the owner to re-authorize (Settings → External AI connections); do not claim the file was recorded." } }, true);
  }
  if (args.dry_run === true && name !== "get_file_status") {
    return toolResult({ dryRun: true, queued: false, state: "dry_run",
      nextStep: "Dry run only: no file was stored and no proposal was queued. Call again without dry_run to actually upload." });
  }
  try { return toolResult(await handleFileTool(ctx, name, args)); }
  catch (e) { return toolResult({ error: { code: e.code || "FILE_INTAKE_ERROR", message: e.message } }, true); }
}
