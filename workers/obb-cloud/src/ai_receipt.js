// 用途：云端纯内存零留存小票视觉识图网关（@cf/meta/llama-4-scout-17b-16e-instruct，≤1.5MB 校验、日配额拦截、只原样提取票面文字与数字、严禁自行算税）。
import { resolveReplyLang, t } from "./reply_lang.js";
import { extractAiText } from "./ai_provider.js";

const DEFAULT_RECEIPT_MODEL = "@cf/meta/llama-4-scout-17b-16e-instruct";
const MAX_IMAGE_BYTES = Math.floor(1.5 * 1024 * 1024); // 1,572,864 bytes (1.5 MiB)
const DEFAULT_DAILY_LIMIT = 300;
const ALLOWED_MIMES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/heic",
  "image/heif",
]);

const RECEIPT_SYSTEM_PROMPT = [
  "You are a receipt and invoice OCR transcription and literal field extraction engine for OpenBizBooks.",
  "Output ONLY one valid JSON object, with no markdown fences and no commentary:",
  '{"receipts":[{"lines":["<printed line 1>","<printed line 2>"],"merchant":"<printed store/vendor/issuer name or null>","amount":<printed final grand total number or null>,"subtotal":<printed subtotal before tax or null>,"taxAmount":<printed tax amount number or null>,"date":"<YYYY-MM-DD or null>","paymentMethod":"<cash|credit_card|bank|null>","entryKind":"<expense|income|null>"}]}',
  "HARD RULES:",
  "1) MULTI-RECEIPT DETECTION: A single photo may contain 1, 2, or more separate paper receipts or invoices placed side-by-side or stacked. Detect EVERY distinct receipt/invoice in the photo and emit one object per receipt inside `receipts` (from left-to-right / top-to-bottom). Never merge two separate receipts into one or drop the second receipt.",
  "2) Transcribe every legible printed text line on each receipt verbatim from top to bottom into `lines` (keep Chinese/English merchant names, numbers, labels, tender/payment lines, and dates exactly as printed).",
  "3) NEVER calculate, derive, back-calculate, or estimate tax, subtotal, or total. Only copy numbers that are literally printed on the receipt.",
  "4) If no tax line is printed on a receipt, set `taxAmount` to null. Do NOT multiply by GST/HST/VAT/sales tax rates.",
  "5) `amount` MUST be the literally printed final total / grand total / amount due / balance due / amount paid / 合计 / 总计 / 实付 / 价税合计 (never change due or cash tendered). NEVER pick invoice numbers (e.g. #42, Inv 42), order IDs, item counts/quantities (Qty), page numbers, store/unit/street numbers, phone numbers, tax IDs, or percentages as `amount`. Set to null if unreadable or absent.",
  "6) `date` must be the literally printed receipt/invoice date formatted as YYYY-MM-DD (or null if absent/unreadable).",
  "7) `paymentMethod`: set to \"cash\" ONLY if cash/现金/找零/change due is printed; \"credit_card\" if Visa/Mastercard/Amex/Discover/credit card is printed (without Debit); \"bank\" if Debit/Interac/chequing/e-Transfer is printed; otherwise null.",
  "8) `entryKind`: set to \"income\" ONLY if the document is clearly a sales receipt/payment received/refund received by the user's business; otherwise \"expense\" or null.",
  "9) If the image is not a receipt/invoice or no text is legible, return {\"receipts\":[]}.",
].join("\n");

function normalizeMime(raw) {
  const base = String(raw || "image/jpeg").split(";")[0].trim().toLowerCase();
  if (!base) return "image/jpeg";
  if (base === "image/jpg") return "image/jpeg";
  return base;
}

function parseImagePayload(body, lang = "zh") {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "JSON request body is required", code: "INVALID_INPUT", status: 400 };
  }
  if (typeof body.imageBase64 !== "string") {
    return { error: "imageBase64 is required", code: "EMPTY_IMAGE", status: 400 };
  }

  const trimmed = body.imageBase64.trim();
  if (!trimmed) {
    return { error: t(lang, "小票图片为空，请重新拍摄或选择图片。", "The receipt image is empty. Please retake or choose another image."), code: "EMPTY_IMAGE", status: 400 };
  }

  const dataUriMatch = trimmed.match(/^data:([^;]+);base64,(.*)$/is);
  const rawB64 = dataUriMatch ? dataUriMatch[2] : trimmed;
  const stripped = rawB64.replace(/\s+/g, "");
  if (!stripped) {
    return { error: t(lang, "小票图片为空，请重新拍摄或选择图片。", "The receipt image is empty. Please retake or choose another image."), code: "EMPTY_IMAGE", status: 400 };
  }

  if (
    stripped.length % 4 === 1 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(stripped) ||
    (stripped.includes("=") && stripped.length % 4 !== 0)
  ) {
    return { error: t(lang, "无效的 base64 图片数据。", "Invalid base64 image data."), code: "BAD_IMAGE", status: 400 };
  }

  const unpaddedLen = stripped.replace(/=+$/, "").length;
  const estimatedBytes = Math.floor((unpaddedLen * 3) / 4);
  if (estimatedBytes === 0) {
    return { error: t(lang, "小票图片为空，请重新拍摄或选择图片。", "The receipt image is empty. Please retake or choose another image."), code: "EMPTY_IMAGE", status: 400 };
  }
  if (estimatedBytes > MAX_IMAGE_BYTES) {
    return {
      error: t(lang, "小票图片超过 1.5 MB 上限，请压缩或重新拍摄后再试。", "The receipt image is over the 1.5 MB limit. Please compress it or retake the photo and try again."),
      code: "IMAGE_TOO_LARGE",
      status: 413,
      maxBytes: MAX_IMAGE_BYTES,
    };
  }

  let byteLength = 0;
  try {
    const bin = atob(stripped);
    byteLength = bin.length;
  } catch {
    return { error: t(lang, "无效的 base64 图片数据。", "Invalid base64 image data."), code: "BAD_IMAGE", status: 400 };
  }

  if (byteLength === 0) {
    return { error: t(lang, "小票图片为空，请重新拍摄或选择图片。", "The receipt image is empty. Please retake or choose another image."), code: "EMPTY_IMAGE", status: 400 };
  }
  if (byteLength > MAX_IMAGE_BYTES) {
    return {
      error: t(lang, "小票图片超过 1.5 MB 上限，请压缩或重新拍摄后再试。", "The receipt image is over the 1.5 MB limit. Please compress it or retake the photo and try again."),
      code: "IMAGE_TOO_LARGE",
      status: 413,
      maxBytes: MAX_IMAGE_BYTES,
    };
  }

  const explicitMime = typeof body.mime === "string" ? body.mime.trim() : "";
  const mime = normalizeMime(explicitMime || dataUriMatch?.[1] || "image/jpeg");
  if (!ALLOWED_MIMES.has(mime)) {
    return { error: t(lang, "仅支持常见图片格式（JPEG/PNG/WebP/GIF/HEIC）。", "Only common image formats are supported (JPEG/PNG/WebP/GIF/HEIC)."), code: "INVALID_MIME", status: 400 };
  }

  return { cleanBase64: stripped, byteLength, mime };
}

function parsePrintedNumber(raw, { allowZero = false } = {}) {
  let n;
  if (typeof raw === "number") {
    n = raw;
  } else if (typeof raw === "string") {
    const cleaned = raw.trim().replace(/^(?:CA|US|HK|AU|NZ|C|U)?\$\s*/i, "").replace(/,/g, "");
    if (!/^\d+(?:\.\d{1,2})?$/.test(cleaned)) return undefined;
    n = Number(cleaned);
  } else {
    return undefined;
  }
  if (!Number.isFinite(n)) return undefined;
  if (allowZero ? n < 0 : n <= 0) return undefined;
  if (n >= 10_000_000) return undefined;
  return Math.round(n * 100) / 100;
}

function parseIsoDate(raw) {
  if (typeof raw !== "string") return undefined;
  const m = raw.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return undefined;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (y < 1990 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return undefined;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== mo || dt.getUTCDate() !== d) return undefined;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

function parsePaymentMethod(raw) {
  if (typeof raw !== "string") return undefined;
  const s = raw.trim().toLowerCase();
  if (!s || s === "null" || s === "unknown") return undefined;
  if (s === "cash" || s === "现金") return "cash";
  if (s === "credit_card" || s === "credit" || s === "信用卡") return "credit_card";
  if (s === "bank" || s === "debit" || s === "chequing" || s === "checking" || s === "interac") return "bank";
  return undefined;
}

function parseEntryKind(raw) {
  if (typeof raw !== "string") return undefined;
  const s = raw.trim().toLowerCase();
  if (s === "income" || s === "收入") return "income";
  if (s === "expense" || s === "支出") return "expense";
  return undefined;
}

function normalizeSingleReceipt(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { lines: [], text: "" };
  }
  let lines = [];
  if (Array.isArray(parsed.lines)) {
    lines = parsed.lines
      .map((line) => String(line ?? "").trim().slice(0, 300))
      .filter(Boolean)
      .slice(0, 200);
  }
  if (lines.length === 0 && typeof parsed.text === "string") {
    lines = parsed.text
      .split(/\r?\n/)
      .map((line) => line.trim().slice(0, 300))
      .filter(Boolean)
      .slice(0, 200);
  }

  const out = {
    lines,
    text: lines.join("\n"),
  };

  if (typeof parsed.merchant === "string") {
    const merchant = parsed.merchant.trim().slice(0, 120);
    if (merchant) out.merchant = merchant;
  }

  const amount = parsePrintedNumber(parsed.amount, { allowZero: false });
  if (amount !== undefined) out.amount = amount;

  const subtotal = parsePrintedNumber(parsed.subtotal, { allowZero: false });
  if (subtotal !== undefined) out.subtotal = subtotal;

  const taxAmount = parsePrintedNumber(parsed.taxAmount, { allowZero: true });
  if (taxAmount !== undefined) out.taxAmount = taxAmount;

  const date = parseIsoDate(parsed.date);
  if (date !== undefined) out.date = date;

  const paymentMethod = parsePaymentMethod(parsed.paymentMethod);
  if (paymentMethod !== undefined) out.paymentMethod = paymentMethod;

  const entryKind = parseEntryKind(parsed.entryKind);
  if (entryKind !== undefined) out.entryKind = entryKind;

  return out;
}

function isNonEmptyReceipt(item) {
  return Boolean(item && (item.lines?.length || item.amount !== undefined || item.merchant));
}

function normalizeReceiptResult(parsed) {
  if (Array.isArray(parsed.receipts)) {
    const receipts = parsed.receipts
      .slice(0, 12)
      .map(normalizeSingleReceipt)
      .filter(isNonEmptyReceipt);
    const primary = receipts[0] || { lines: [], text: "" };
    return {
      ...primary,
      receipts,
      receiptCount: receipts.length,
    };
  }
  const single = normalizeSingleReceipt(parsed);
  const receipts = isNonEmptyReceipt(single) ? [single] : [];
  return {
    ...single,
    receipts,
    receiptCount: receipts.length,
  };
}


/** 字节版小票识别（MCP 文件接入复用）：只提取票面字面字段，永不算税。 */
export async function recognizeReceiptBytes(env, { bytes, mime, bookCurrency = "", today = "" }) {
  if (!env.AI) throw Object.assign(new Error("AI receipt gateway not configured"), { code: "AI_UNAVAILABLE" });
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const cleanBase64 = btoa(bin);
  const contextParts = [
    "Transcribe all printed text lines and literal fields from every distinct receipt or invoice visible in this photo. If there are 2 or more receipts in the photo, return each separately inside `receipts`. Do not calculate tax.",
  ];
  if (bookCurrency) contextParts.push(`Book currency hint: ${bookCurrency}.`);
  if (today) contextParts.push(`Today: ${today}.`);
  const model = env.AI_RECEIPT_MODEL || env.AI_MODEL || DEFAULT_RECEIPT_MODEL;
  let reply;
  try {
    const r = await env.AI.run(model, {
      messages: [
        { role: "system", content: RECEIPT_SYSTEM_PROMPT },
        { role: "user", content: [
          { type: "text", text: contextParts.join(" ") },
          { type: "image_url", image_url: { url: `data:${mime};base64,${cleanBase64}` } },
        ] },
      ],
      max_tokens: 1600, temperature: 0,
    });
    reply = extractAiText(r);
  } catch (e) {
    throw Object.assign(new Error(`Receipt scanning failed: ${e.message}`), { code: "AI_UPSTREAM" });
  }
  const match = String(reply).match(/\{[\s\S]*\}/);
  let parsed;
  try { parsed = JSON.parse(match ? match[0] : reply); } catch {
    throw Object.assign(new Error("model did not return valid JSON"), { code: "AI_BAD_OUTPUT" });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw Object.assign(new Error("model did not return a JSON object"), { code: "AI_BAD_OUTPUT" });
  }
  return { ...normalizeReceiptResult(parsed), model };
}


export async function handleAiReceipt(request, env, session, helpers) {
  const { bumpUsage, extractAiText, json, AI_DAILY_LIMIT, DEFAULT_AI_MODEL } = helpers;

  const body = await request.json().catch(() => null);
  const lang = resolveReplyLang(body);
  const parsedImg = parseImagePayload(body, lang);
  if (parsedImg.error) {
    const payload = { error: parsedImg.error, code: parsedImg.code };
    if (parsedImg.maxBytes !== undefined) payload.maxBytes = parsedImg.maxBytes;
    return json(payload, parsedImg.status);
  }

  if (!env.AI) {
    return json({ error: "AI receipt gateway not configured", code: "AI_UNAVAILABLE" }, 503);
  }

  const dailyLimit = Number(env.AI_RECEIPT_DAILY_LIMIT || AI_DAILY_LIMIT || DEFAULT_DAILY_LIMIT);
  const used = await bumpUsage(env, session.user_id);
  if (used > dailyLimit) {
    return json(
      { error: t(lang, "今日云端小票识别次数已达上限，请明天再试或手工输入。", "Today's cloud receipt-scanning limit is reached. Please try again tomorrow or enter it manually."), code: "AI_RATE_LIMITED" },
      429
    );
  }

  const bookCurrency = String(body.bookCurrency || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 6);
  const todayHint = parseIsoDate(body.today);
  const contextParts = [
    "Transcribe all printed text lines and literal fields from every distinct receipt or invoice visible in this photo. If there are 2 or more receipts in the photo, return each separately inside `receipts`. Do not calculate tax.",
  ];
  if (bookCurrency) contextParts.push(`Book currency hint: ${bookCurrency}.`);
  if (todayHint) contextParts.push(`Today: ${todayHint}.`);

  const model = env.AI_RECEIPT_MODEL || env.AI_MODEL || DEFAULT_AI_MODEL || DEFAULT_RECEIPT_MODEL;
  let reply;
  try {
    const r = await env.AI.run(model, {
      messages: [
        { role: "system", content: RECEIPT_SYSTEM_PROMPT },
        {
          role: "user",
          content: [
            { type: "text", text: contextParts.join(" ") },
            {
              type: "image_url",
              image_url: { url: `data:${parsedImg.mime};base64,${parsedImg.cleanBase64}` },
            },
          ],
        },
      ],
      max_tokens: 1600,
      temperature: 0,
    });
    reply = extractAiText(r);
  } catch (e) {
    return json({ error: t(lang, `小票识图失败：${e.message}`, `Receipt scanning failed: ${e.message}`), code: "AI_UPSTREAM" }, 502);
  }

  const match = String(reply).match(/\{[\s\S]*\}/);
  let parsed;
  try {
    parsed = JSON.parse(match ? match[0] : reply);
  } catch {
    return json(
      { error: "model did not return valid JSON", code: "AI_BAD_OUTPUT", raw: String(reply).slice(0, 300) },
      502
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return json({ error: "model did not return a JSON object", code: "AI_BAD_OUTPUT" }, 502);
  }

  const extracted = normalizeReceiptResult(parsed);
  return json({
    ...extracted,
    model,
    bytes: parsedImg.byteLength,
    remainingToday: Math.max(0, dailyLimit - used),
  });
}
