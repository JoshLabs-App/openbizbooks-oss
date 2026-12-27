// 用途：确定性小票 OCR 文本解析器（只提取商户/日期/票面总计/税额候选，绝不做入账算术，算税归 obb-core）。

import {
  normalizeCategoryKey,
  TOTAL_LABEL,
  SUBTOTAL_LABEL,
  CJK_TOTAL_LABEL,
  CJK_TAX_LABEL,
  CJK_CHANGE,
  TAX_LABEL,
  MERCHANT_SKIP,
  guessCategoryStrict,
  guessCategoryLoose,
  guessCategory,
  guessType,
  guessAccountType,
} from "./receipt-merchants.mjs";
import { mergeReceiptRows } from "./receipt-rows.mjs";

export { normalizeCategoryKey, mergeReceiptRows };

/** Fix common OCR confusions inside numeric strings. */
function normalizeOcrLine(line) {
  let s = line
    .replace(/\u00a0/g, " ")
    .replace(/：/g, ":")
    .replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0))
    .replace(/．/g, ".")
    .replace(/\s+/g, " ")
    .trim();
  // Common OCR: S12.34 or l2.34 instead of $12.34. Not "5" — real 50–59.99 / 500+ amounts start with it.
  s = s.replace(/^([sS])\s*(?=\d)/, "$$");
  s = s.replace(/^([lI|])\s*(?=\d)/, "1");
  // 12.34O7 → fix trailing letter O in cents
  s = s.replace(/(\d)[Oo](?=\D|$)/g, "$10");
  s = s.replace(/(\d)[lI|](\d)/g, "$11$2");
  // Thermal receipt: TOTAL .......... 12.34
  s = s.replace(/(\b(?:total|amount due|balance due|grand total)\b)\s*[:.\s-]+(\d)/i, "$1 $2");
  // Merge spaced decimals: 12 . 34 → 12.34
  s = s.replace(/(\d)\s+[.,]\s+(\d{2})\b/g, "$1.$2");
  return s;
}

function normalizeFullText(text) {
  return text
    .split(/\r?\n/)
    .map(normalizeOcrLine)
    .filter(Boolean)
    .join("\n");
}

const NON_AMOUNT_LINE_RE =
  /^\s*(?:invoice|inv\.?|order|receipt|ref\.?|auth\.?|trans\.?|store|reg\.?|register|terminal|cashier|page|qty|quantity|items?|count|unit|suite|apt\.?|tel\.?|phone|fax|gst|hst|pst|qst|bn|tax\s*id|table|guest|server|check|ticket)\b|^\s*(?:发票号|单号|订单号|编号|页码|数量|件数|桌号|人数|收银|门店|电话|税号)/i;

function stripNonAmountTokens(s) {
  return s
    .replace(/(?:invoice|inv\.?|order|ref\.?|auth\.?|store|reg\.?|unit|suite|apt\.?|page|qty|no\.?)\s*[:#-]?\s*\d+\b/gi, " ")
    .replace(/#\s*\d+\b/g, " ")
    .replace(/\b\d+(?:\.\d+)?\s*%/g, " ");
}

function parseAmountFromFragment(raw, { allowZero = false, allowBareInteger = true } = {}) {
  const s = stripNonAmountTokens(normalizeOcrLine(raw));
  const patterns = [
    /\$\s*((?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2})/,
    /(?:CAD|cad|USD|usd)\s*\$?\s*((?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2})/,
    /\$\s*(\d+\.\d{2})/,
    /((?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2})(?!\d)/,
    /(?:\$|¥|￥|(?:CAD|USD)\s*\$?)\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?/i,
    /(\d+)[,.](\d{2})(?!\d)/,
    /(?:^|[\s:])(\d{1,4})\.(\d{2})(?:\s|$)/,
  ];
  if (allowBareInteger) {
    patterns.push(/(?:^|\s)(\d{1,4})(?:\.\d{2})?(?:\s|$)/);
  }
  const minOk = (n) => (allowZero ? n >= 0 : n > 0);

  for (const re of patterns) {
    const m = s.match(re);
    if (!m) continue;
    if (m[2] !== undefined) {
      const n = parseFloat(`${m[1]}.${m[2]}`);
      if (Number.isFinite(n) && minOk(n) && n < 100_000) return Math.round(n * 100) / 100;
    }
    const n = parseFloat(String(m[1]).replace(/,/g, ""));
    if (Number.isFinite(n) && minOk(n) && n < 100_000) return Math.round(n * 100) / 100;
  }
  return undefined;
}

function extractAllAmounts(text) {
  const found = [];
  const re = /(?:\$|CAD\s*)?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{2})|\d+[,.]\d{2}|\$\s*\d+(?:\.\d{1,2})?/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const v = parseAmountFromFragment(m[0]);
    if (v !== undefined) found.push(v);
  }
  return found;
}

function stripAmounts(line) {
  return line
    .replace(/(?:\$|CAD\s*)?\d{1,3}(?:,\d{3})*(?:\.\d{2})/gi, " ")
    .replace(/\d+[,.]\d{2}/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** "OTAL 82.53": the receipt's left edge is outside the photo and took the T with it. */
const CUT_TOTAL_LABEL = /^\s*otal\b/i;

function lineHasTotalLabel(line) {
  const stripped = stripAmounts(line);
  return (
    CUT_TOTAL_LABEL.test(line) ||
    TOTAL_LABEL.test(stripped) ||
    TOTAL_LABEL.test(line) ||
    (CJK_TOTAL_LABEL.test(line) && !SUBTOTAL_LABEL.test(line))
  );
}

function lineHasSubtotalLabel(line) {
  return SUBTOTAL_LABEL.test(stripAmounts(line)) || SUBTOTAL_LABEL.test(line);
}

function lineHasTaxLabel(line) {
  const stripped = stripAmounts(line);
  return TAX_LABEL.test(stripped) || TAX_LABEL.test(line) || CJK_TAX_LABEL.test(line);
}

function parseDateFromText(text) {
  const iso = text.match(/\b(20\d{2})[-/](\d{1,2})[-/](\d{1,2})\b/);
  if (iso) {
    const [, y, m, d] = iso;
    return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  }

  const slash = text.match(/\b(\d{1,2})[-/](\d{1,2})[-/](20\d{2}|\d{2})\b/);
  if (slash) {
    const [, a, b, yRaw] = slash;
    const y = yRaw.length === 2 ? `20${yRaw}` : yRaw;
    const m = parseInt(a, 10);
    const d = parseInt(b, 10);
    if (m <= 12 && d <= 31) {
      return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    }
    if (d <= 12 && m <= 31) {
      return `${y}-${String(d).padStart(2, "0")}-${String(m).padStart(2, "0")}`;
    }
  }

  const cjk = text.match(/(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号號]?/);
  if (cjk) {
    const [, y, m, d] = cjk;
    return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  }

  const compact = text.match(/\b(20\d{2})(\d{2})(\d{2})\b/);
  if (compact) {
    const [, y, m, d] = compact;
    return `${y}-${m}-${d}`;
  }

  const monthName = text.match(
    /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{1,2}),?\s+(20\d{2})\b/i,
  );
  if (monthName) {
    const months = {
      jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
      jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
    };
    const m = months[monthName[1].slice(0, 3).toLowerCase()];
    if (m) return `${monthName[3]}-${m}-${monthName[2].padStart(2, "0")}`;
  }

  return undefined;
}

function guessMerchant(lines) {
  for (const raw of lines.slice(0, 12)) {
    const t = normalizeOcrLine(raw);
    if (t.length < 2 || t.length > 56) continue;
    if (MERCHANT_SKIP.test(t)) continue;
    if (/\b[A-Z]\d[A-Z]\s?\d[A-Z]\d\b|\b\d{5}(?:-\d{4})?\b/i.test(t)) continue;
    if (/^\d+\s+\S+.*\b(st|street|ave|avenue|rd|road|blvd|dr|drive|hwy|way|lane|ln|cres|ct)\b/i.test(t)) continue;
    if (t.split(/\s+/).every((w) => w.length <= 3) && !/[\u3400-\u9fff]{2,}/.test(t)) continue;
    if (/^\d{4,}/.test(t)) continue;
    if (/\d[.,]\d{2}(?!\d)|\d\s*(?:lb|kg)\b|@/i.test(t)) continue;
    if (/^[\d\s$.,:/\\-]+$/.test(t)) continue;
    if (lineHasTotalLabel(t) || lineHasTaxLabel(t)) continue;
    if (/^\d{1,2}[-/]\d{1,2}[-/]\d{2,4}/.test(t)) continue;
    return t;
  }
  return undefined;
}

function extractDescription(lines, merchant) {
  const itemLines = lines.filter((line) => {
    const t = normalizeOcrLine(line);
    if (t.length < 3) return false;
    if (merchant && t === merchant) return false;
    if (lineHasTotalLabel(t) || lineHasTaxLabel(t) || lineHasSubtotalLabel(t)) return false;
    return /\$\s*[\d,.]+|\d+[,.]\d{2}/.test(t) || /^\d+\s*x\s/i.test(t);
  });
  if (itemLines.length === 0) return undefined;
  return itemLines.slice(0, 3).join(" · ");
}

function findTotalAmount(lines) {
  const scored = collectFinalTotalCandidates(lines);
  const best = resolveBestTotalCandidate(lines, scored);
  if (best !== undefined) return best.amount;
  return findBottomTotalAmount(lines);
}

function findTotalAmountLineIndex(lines) {
  const scored = collectFinalTotalCandidates(lines);
  return resolveBestTotalCandidate(lines, scored)?.lineIndex;
}

/** Receipt totals usually appear in the last few lines — avoid picking item prices. */
function findBottomTotalAmount(lines) {
  const start = Math.max(0, lines.length - 18);
  const candidates = [];

  for (let i = start; i < lines.length; i++) {
    const line = normalizeOcrLine(lines[i]);
    if (NON_AMOUNT_LINE_RE.test(line) && !lineHasTotalLabel(line)) continue;
    const amt = parseAmountFromFragment(line, { allowBareInteger: lineHasTotalLabel(line) });
    if (amt === undefined || amt <= 0) continue;
    if (lineHasSubtotalLabel(line)) continue;
    if (
      /tip|gratuity|discount|save|savings|change|coupon|rebate/i.test(line) ||
      /(优惠|優惠|折扣|找零|找贖)/.test(line)
    ) {
      continue;
    }

    let score = 25 + (i - start);
    if (lineHasTaxLabel(line) && !lineHasTotalLabel(line)) score -= 8;
    if (/payment|paid|visa|mastercard|interac|debit|credit|cash|card|auth|tap|contactless/i.test(line)) {
      score -= 6;
    }
    if (i >= lines.length - 4) score += 12;
    candidates.push({ amount: amt, score });
  }

  if (candidates.length === 0) return undefined;
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0].amount;
}

/** "HST R135772911", "GST# 123456789", "BN 12345…": the store's tax number, not a tax amount. */
const TAX_REGISTRATION = /(?:hst|gst|pst|qst|tps|tvq)\s*(?:#|no\.?|reg\.?|r\s?t?)\s*[:#]?\s*\d{5,}|\bbn\s*:?\s*\d{5,}/i;

function findTaxAmount(lines) {
  let tax = 0;
  let found = false;
  for (const raw of lines) {
    const line = normalizeOcrLine(raw);
    if (!lineHasTaxLabel(line)) continue;
    if (TAX_REGISTRATION.test(line) || !/\d[.,]\d{2}(?!\d)/.test(line)) continue;
    const amt = parseAmountFromFragment(line, { allowZero: true });
    if (amt !== undefined) {
      tax += amt;
      found = true;
    }
  }
  return found ? Math.round(tax * 100) / 100 : undefined;
}

/** Returns true when a receipt explicitly prints zero tax (e.g. "Tax 0.00") or prints Subtotal == Total with no positive tax line. */
export function isReceiptTaxExempt(ocrLines, totalAmount) {
  if (!Array.isArray(ocrLines) || !ocrLines.length || !Number.isFinite(totalAmount) || totalAmount <= 0) return false;
  const lines = ocrLines.map(normalizeOcrLine).filter(Boolean);
  const tax = findTaxAmount(lines);
  if (tax === 0) return true;
  if (tax !== undefined && tax > 0) return false;
  let subtotal;
  for (const line of lines) {
    if (!isSubtotalLine(line)) continue;
    const amts = extractAmountsFromLine(line);
    if (amts.length > 0) subtotal = amts[amts.length - 1];
  }
  return subtotal !== undefined && Math.abs(subtotal - totalAmount) <= 0.02;
}

/**
 * A big bold "$82.53" often reads as "282.53" or "482.53": the $ became a digit (TERRA, iPhone
 * 2026-09-25). Drop the first digit only when the payment right below then balances —
 * cash − change, within the 2¢ cash rounding — and the reading as printed does not.
 */
function dollarSignMisread(lines, totalLineIndex, amount) {
  if (totalLineIndex === undefined || totalLineIndex < 0) return undefined;
  const printed = amount.toFixed(2);
  if (printed.length < 6 || new RegExp(`\\$\\s*${printed.replace(".", "\\.")}`).test(lines[totalLineIndex] ?? "")) {
    return undefined;
  }
  const stripped = parseFloat(printed.slice(1));
  const after = lines
    .slice(totalLineIndex + 1, totalLineIndex + 5)
    .flatMap((l) => extractAmountsFromLine(l))
    .filter((a) => a >= 0.05);
  const balances = (x) =>
    after.some((a, i) => after.slice(i + 1).some((b) => a > b && Math.abs(a - b - x) <= 0.025));
  return balances(stripped) && !balances(amount) ? stripped : undefined;
}

function findChangeAmount(lines) {
  for (const raw of lines) {
    const line = normalizeOcrLine(raw);
    if (!/change|cash back|rebate/i.test(line) && !CJK_CHANGE.test(line)) continue;
    const amt = parseAmountFromFragment(line);
    if (amt !== undefined) return amt;
  }
  return undefined;
}

function isSubtotalLine(line) {
  const stripped = stripAmounts(line);
  return SUBTOTAL_LABEL.test(stripped) || SUBTOTAL_LABEL.test(line);
}

/** Receipt summary label at line start (not "… TOTAL" buried in item text). */
function receiptSummaryLabel(line) {
  return stripAmounts(line)
    .replace(/^[^a-zA-Z]+/, "")
    .trim();
}

const FINAL_TOTAL_PHRASE =
  /^(balance\s*due|amount\s*due|total\s*due|you\s*pay|amount\s*owing|total\s*amount|total\s*cad|cad\s*total|net\s*total|sale\s*total|invoice\s*total|grand\s*total)/i;

/** Final TOTAL row — excludes SUBTOTAL and non-leading "total" matches. */
function isFinalTotalLabelLine(line) {
  if (isSubtotalLine(line)) return false;
  if (CJK_TOTAL_LABEL.test(stripAmounts(line))) return true;
  const label = receiptSummaryLabel(line);
  if (!label) return false;
  if (FINAL_TOTAL_PHRASE.test(label)) return true;
  if (/^t?otal\b(?:\s|$|[:\.])/i.test(label)) return true;
  return /(?:^|\s)(?:grand\s*)?total[\s:.]*$/i.test(label);
}

function lastSubtotalLineIndex(lines) {
  let idx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (isSubtotalLine(normalizeOcrLine(lines[i]))) idx = i;
  }
  return idx;
}

function collectFinalTotalCandidates(lines) {
  const candidates = [];

  for (let i = 0; i < lines.length; i++) {
    const line = normalizeOcrLine(lines[i]);
    if (!isFinalTotalLabelLine(line)) continue;

    const label = receiptSummaryLabel(line);
    let score = 90;
    if (/^grand\s*total/i.test(label)) score = 100;
    else if (/^total\b/i.test(label)) score = 95;

    const onLine = extractAmountsFromLine(line);
    if (onLine.length > 0) {
      candidates.push({ amount: onLine[onLine.length - 1], lineIndex: i, score });
      continue;
    }

    for (let j = 1; j <= 2 && i + j < lines.length; j++) {
      const nextLine = normalizeOcrLine(lines[i + j]);
      if (isSubtotalLine(nextLine)) break;
      if (isFinalTotalLabelLine(nextLine)) break;
      if (lineHasTaxLabel(nextLine)) continue;

      const nextAmounts = extractAmountsFromLine(nextLine);
      if (nextAmounts.length > 0) {
        candidates.push({ amount: nextAmounts[0], lineIndex: i + j, score: score - j * 4 });
        break;
      }
    }
  }

  return candidates;
}

/** Prefer TOTAL after the last SUBTOTAL; among ties pick the later line (final total). */
function resolveBestTotalCandidate(lines, candidates) {
  if (candidates.length === 0) return undefined;
  const subIdx = lastSubtotalLineIndex(lines);
  const afterSub = candidates.filter((c) => c.lineIndex > subIdx);
  const pool = afterSub.length > 0 ? afterSub : candidates;
  pool.sort((a, b) => b.score - a.score || b.lineIndex - a.lineIndex);
  return pool[0];
}

function resolveBestTotalAmount(lines, candidates) {
  return resolveBestTotalCandidate(lines, candidates)?.amount;
}

function extractAmountsFromLine(line) {
  const found = [];
  const re =
    /(?:\$|CAD\s*)?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{2})|\d+[,.]\d{2}|\$\s*\d+(?:\.\d{1,2})?/gi;
  let m;
  while ((m = re.exec(line)) !== null) {
    const v = parseAmountFromFragment(m[0]);
    if (v !== undefined) found.push(v);
  }
  if (found.length === 0) {
    const allowBare = lineHasTotalLabel(line) || lineHasSubtotalLabel(line) || lineHasTaxLabel(line);
    const single = parseAmountFromFragment(line, { allowBareInteger: allowBare });
    if (single !== undefined) found.push(single);
  }
  return found;
}

/** Single best final TOTAL (after SUBTOTAL when present). */
function buildAmountCandidates(lines) {
  const scored = collectFinalTotalCandidates(lines);
  const amount = resolveBestTotalAmount(lines, scored);
  if (amount === undefined) return [];
  return [{ amount, label: "total" }];
}

function buildDetectedFields(result) {
  const fields = [];
  if (result.suggestedType) fields.push("type");
  if (result.amount !== undefined) fields.push("amount");
  if (result.date) fields.push("date");
  if (result.merchant) fields.push("merchant");
  if (result.suggestedCategoryKey) fields.push("category");
  if (result.taxAmount !== undefined && result.taxAmount > 0) fields.push("tax");
  if (result.suggestedAccountType) fields.push("account");
  if (result.description) fields.push("description");
  return fields;
}

function finalize(result) {
  const strictCategory =
    result.suggestedCategoryKey ?? guessCategoryStrict(result.merchant, result.rawText);
  const looseCategory = strictCategory ?? guessCategoryLoose(result.merchant, result.rawText);
  const suggestedType =
    result.suggestedType ?? guessType(result.rawText, looseCategory);
  const suggestedAccountType = result.suggestedAccountType ?? guessAccountType(result.rawText);

  let confidence = result.confidence;
  if (result.amount !== undefined && result.merchant && result.date) confidence = "high";
  else if (result.amount !== undefined && (result.merchant || strictCategory)) confidence = "medium";
  else if (result.amount !== undefined) confidence = "medium";

  const merged = {
    ...result,
    suggestedCategoryKey: strictCategory ? normalizeCategoryKey(strictCategory) : undefined,
    suggestedType:
      suggestedType === "income" && looseCategory !== "8000" && looseCategory !== "8230"
        ? "expense"
        : suggestedType,
    suggestedAccountType,
    confidence,
  };
  return { ...merged, detectedFields: buildDetectedFields(merged) };
}

const TENDER_LABEL = /\b(cash|tender(?:ed)?|paid|payment)\b|现金|現金|实收|實收|收款/i;
const CHANGE_LABEL = /\bchange\b|找零|找贖|找续/i;
const DISCOUNT_LABEL = /discount|coupon|saving|savings|\bsave\b|promo|rebate|优惠|優惠|折扣|减免/i;

/**
 * Receipt arithmetic (2026-09-25): the numbers vouch for each other.
 *   cash − change ≈ total          (strongest: that is what was actually paid)
 *   subtotal − discounts + taxes ≈ total
 * Only trusted when the result is itself printed on a line of the receipt.
 */
function arithmeticTotal(lines) {
  const rows = lines.map((line, i) => {
    const amounts = extractAmountsFromLine(line);
    return { i, line, amount: amounts.length ? amounts[amounts.length - 1] : undefined };
  });
  const near = (a, b) => Math.abs(a - b) <= 0.02;
  const settle = rows.find(
    (r) => r.amount !== undefined &&
      (lineHasSubtotalLabel(r.line) || lineHasTotalLabel(r.line) || lineHasTaxLabel(r.line) || TENDER_LABEL.test(r.line)),
  );
  const settleFrom = !settle ? 0 : TENDER_LABEL.test(settle.line) && !lineHasTotalLabel(settle.line) ? settle.i - 3 : settle.i;
  const printedAt = (x) =>
    rows.find(
      (r) => r.i >= settleFrom && r.amount !== undefined && near(r.amount, x) &&
        !TENDER_LABEL.test(r.line) && !CHANGE_LABEL.test(r.line),
    );

  const change = rows.find((r) => r.amount !== undefined && CHANGE_LABEL.test(r.line));
  if (change) {
    for (const tender of rows) {
      if (tender.amount === undefined || tender === change || !TENDER_LABEL.test(tender.line)) continue;
      if (CHANGE_LABEL.test(tender.line)) continue;
      const hit = printedAt(Math.round((tender.amount - change.amount) * 100) / 100);
      if (hit && hit.amount > 0) return { amount: hit.amount, lineIndex: hit.i };
    }
  }

  const subtotal = rows.find((r) => r.amount !== undefined && lineHasSubtotalLabel(r.line));
  if (subtotal) {
    const after = rows.filter((r) => r.i > subtotal.i && r.amount !== undefined);
    const taxes = after.filter((r) => lineHasTaxLabel(r.line) && !lineHasTotalLabel(r.line));
    const discounts = after.filter((r) => DISCOUNT_LABEL.test(r.line));
    if (taxes.length || discounts.length) {
      const x =
        subtotal.amount -
        discounts.reduce((sum, r) => sum + Math.abs(r.amount), 0) +
        taxes.reduce((sum, r) => sum + r.amount, 0);
      const hit = printedAt(Math.round(x * 100) / 100);
      if (hit && hit.i > subtotal.i) return { amount: hit.amount, lineIndex: hit.i };
    }
  }
  return undefined;
}

/** Every line that carries an amount, in receipt order, labelled — the rows of the review card. */
const NOT_ITEM_LABEL = /you\s*saved|saving|rounding|round|points|balance|approved|auth|省|优惠合计|四舍五入/i;

export function receiptAmountRows(ocrLines) {
  const rows = [];
  let pastPayment = false;
  ocrLines.forEach((raw, index) => {
    const line = normalizeOcrLine(raw);
    if (!line) return;
    if (!/\d[.,]\d{2}(?!\d)/.test(line)) return;
    if (/@|\/\s*(?:lb|1b|kg|ea)\b/i.test(line)) return;
    const amounts = extractAmountsFromLine(line);
    if (amounts.length === 0) return;
    let amount = amounts[amounts.length - 1];
    if (!(Math.abs(amount) > 0)) return;
    const kind = CHANGE_LABEL.test(line)
      ? "change"
      : TENDER_LABEL.test(line) && !lineHasTotalLabel(line)
        ? "tender"
        : lineHasSubtotalLabel(line)
          ? "subtotal"
          : lineHasTotalLabel(line)
            ? "total"
            : lineHasTaxLabel(line)
              ? "tax"
              : "item";
    const label = stripAmounts(line).replace(/[$:*]+/g, " ").replace(/\s+/g, " ").trim();
    if (kind === "total") amount = dollarSignMisread(ocrLines.map(normalizeOcrLine), index, amount) ?? amount;
    const finalKind =
      kind === "item" && (NOT_ITEM_LABEL.test(label) || (pastPayment && !/\p{L}{3,}/u.test(label))) ? "other" : kind;
    if (kind === "total" || kind === "tender") pastPayment = true;
    rows.push({ index, label, amount, kind: finalKind });
  });
  return rows;
}

/** The sum that vouches for `total`, e.g. "100.00 − 17.47 = 82.53"; null when nothing balances. */
export function receiptTotalCheck(ocrLines, total) {
  const rows = receiptAmountRows(ocrLines);
  const near = (a, b) => Math.abs(a - b) <= 0.02;
  const f = (n) => Math.abs(n).toFixed(2);
  const change = rows.find((r) => r.kind === "change");
  const tender = rows.find((r) => r.kind === "tender" && change && r.index < change.index);
  if (change && tender && near(tender.amount - change.amount, total)) {
    return `${f(tender.amount)} − ${f(change.amount)} = ${f(total)}`;
  }
  const subtotal = rows.find((r) => r.kind === "subtotal");
  if (subtotal) {
    const after = rows.filter((r) => r.index > subtotal.index);
    const taxes = after.filter((r) => r.kind === "tax");
    const discounts = after.filter((r) => r.kind === "item" && DISCOUNT_LABEL.test(r.label));
    const x =
      subtotal.amount -
      discounts.reduce((sum, r) => sum + Math.abs(r.amount), 0) +
      taxes.reduce((sum, r) => sum + r.amount, 0);
    if ((taxes.length || discounts.length) && near(x, total)) {
      const parts = [f(subtotal.amount), ...discounts.map((d) => `− ${f(d.amount)}`), ...taxes.map((tx) => `+ ${f(tx.amount)}`)];
      return `${parts.join(" ")} = ${f(total)}`;
    }
  }
  return null;
}

/** Some cash − change or subtotal + tax on the receipt comes to `total` (±0.05: cash rounding). */
function totalBalances(lines, total) {
  const amounts = lines.flatMap((l) => extractAmountsFromLine(l)).filter((n) => n > 0);
  const near = (a, b) => Math.abs(a - b) <= 0.05;
  for (const a of amounts) {
    for (const b of amounts) {
      if (a > b && near(a - b, total) && !near(b, total)) return true;
      if (near(a + b, total) && a !== total && b !== total) return true;
    }
  }
  return false;
}

export function parseReceiptText(rawText, ocrLines) {
  const normalized = normalizeFullText(rawText);
  const lines =
    ocrLines?.map(normalizeOcrLine).filter(Boolean) ??
    normalized.split(/\r?\n/).map(normalizeOcrLine).filter(Boolean);

  let totalLineIndex = findTotalAmountLineIndex(lines);
  let amount = findTotalAmount(lines);
  const checked = arithmeticTotal(lines);
  const labelled = collectFinalTotalCandidates(lines).length > 0;
  if (
    checked &&
    (amount === undefined || Math.abs(amount - checked.amount) > 0.015) &&
    !(labelled && amount !== undefined && totalBalances(lines, amount))
  ) {
    amount = checked.amount;
    totalLineIndex = checked.lineIndex;
  }
  const unmangled = amount !== undefined ? dollarSignMisread(lines, totalLineIndex, amount) : undefined;
  if (unmangled !== undefined) amount = unmangled;
  let taxAmount = findTaxAmount(lines);
  if (taxAmount !== undefined && amount !== undefined && taxAmount >= amount) taxAmount = undefined;
  const change = findChangeAmount(lines);

  if (amount === undefined) {
    amount = findBottomTotalAmount(lines);
  }

  if (amount === undefined) {
    const allAmounts = extractAllAmounts(lines.join(" "));
    if (allAmounts.length > 0) {
      let filtered = allAmounts.filter((a) => a !== taxAmount);
      if (change !== undefined) filtered = filtered.filter((a) => a !== change);
      const pool = filtered.length ? filtered : allAmounts;
      amount = pool[pool.length - 1];
    }
  }

  const merchant = guessMerchant(lines);
  const date = parseDateFromText(normalized);
  const description = extractDescription(lines, merchant);
  const amountCandidates = buildAmountCandidates(lines);
  if (amount === undefined && amountCandidates.length > 0) {
    amount = amountCandidates[0].amount;
  }

  return finalize({
    merchant,
    amount,
    taxAmount,
    date,
    description,
    amountCandidates,
    amountLineIndex: totalLineIndex,
    rawText: normalized,
    confidence: "low",
  });
}

export function parseReceiptOcr(input) {
  return parseReceiptText(input.text, input.lines);
}

/** Parse a one-line quick entry like "星巴克午餐 23.50" or "收到咨询费 500". */
export function parseQuickEntry(text) {
  const rawText = text.trim();
  if (!rawText) {
    return { rawText: "", confidence: "low", detectedFields: [] };
  }

  if (rawText.includes("\n") || rawText.length > 120) {
    return parseReceiptText(rawText);
  }

  const date = parseDateFromText(rawText);
  let working = rawText;
  if (date) {
    working = working.replace(date, " ");
    working = working.replace(/\b\d{1,2}[-/]\d{1,2}[-/]\d{2,4}\b/, " ");
  }

  const amountMatches = [...working.matchAll(/(?:\$|cad\s*)?(\d+(?:,\d{3})*(?:\.\d{1,2})?)/gi)];
  let amount;
  if (amountMatches.length > 0) {
    const last = amountMatches[amountMatches.length - 1][0];
    amount = parseAmountFromFragment(last);
    working = working.replace(amountMatches[amountMatches.length - 1][0], " ");
  }

  const remainder = working.replace(/[$,]/g, " ").replace(/\s+/g, " ").trim();
  const suggestedCategoryKey =
    guessCategory(remainder, rawText) ?? (/^(收到|收款|进账|到账)/.test(rawText) ? "8000" : undefined);
  const suggestedType = guessType(rawText, suggestedCategoryKey);
  const merchant = remainder.length >= 2 && remainder.length <= 40 ? remainder : undefined;

  return finalize({
    merchant,
    amount,
    date,
    description: merchant,
    suggestedCategoryKey,
    suggestedType,
    rawText,
    confidence: amount !== undefined ? "medium" : "low",
  });
}

/** @deprecated Use parseAmountFromFragment internally */
export function parseMoney(raw) {
  return parseAmountFromFragment(raw);
}
