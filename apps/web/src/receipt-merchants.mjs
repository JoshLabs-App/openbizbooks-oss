// 用途：加美小票常见商户词典、加油站识别、T2125 税表科目映射与收支/账户类型推断。

/** CRA T2125 Part 3 — income lines used for bookkeeping categories. */
const T2125_INCOME_LINE_KEYS = new Set(["8000", "8230"]);

/** CRA T2125 Part 4 expense line numbers (+ 9945). */
const T2125_LINE_KEYS = new Set([
  "8521", "8523", "8590", "8690", "8710", "8760", "8810", "8811", "8860", "8871", "8910",
  "8960", "9060", "9180", "9200", "9220", "9224", "9270", "9275", "9281", "9936", "9945",
]);

/** Legacy UX category keys → T2125 line (migration & receipt hints). */
const LEGACY_CATEGORY_KEY_TO_T2125_LINE = {
  "income-services": "8000",
  advertising: "8521",
  "ads-digital": "8521",
  meals: "8523",
  "bad-debts": "8590",
  insurance: "8690",
  "bank-charges": "8710",
  interest: "8710",
  "payment-fees": "8710",
  licences: "8760",
  office: "8810",
  software: "8810",
  supplies: "8811",
  "professional-fees": "8860",
  bookkeeping: "8860",
  "contract-labor": "8860",
  "management-fees": "8871",
  rent: "8910",
  "rent-equipment": "8910",
  repairs: "8960",
  "salaries-wages": "9060",
  "employee-benefits": "9060",
  "property-taxes": "9180",
  travel: "9200",
  "travel-lodging": "9200",
  "travel-transit": "9200",
  utilities: "9220",
  telephone: "9220",
  "fuel-non-vehicle": "9224",
  other: "9270",
  "delivery-freight": "9275",
  postage: "9275",
  "motor-vehicle": "9281",
  fuel: "9281",
  "parking-tolls": "9281",
  "vehicle-repair": "9281",
  cca: "9936",
  "home-office": "9945",
};

function t2125LineToCategoryKey(line) {
  if (T2125_LINE_KEYS.has(line) || T2125_INCOME_LINE_KEYS.has(line)) return line;
  return "9270";
}

/** Normalize receipt / merchant hints to a catalog category key. */
export function normalizeCategoryKey(key) {
  if (T2125_LINE_KEYS.has(key) || T2125_INCOME_LINE_KEYS.has(key)) return key;
  const line = Object.prototype.hasOwnProperty.call(LEGACY_CATEGORY_KEY_TO_T2125_LINE, key)
    ? LEGACY_CATEGORY_KEY_TO_T2125_LINE[key]
    : undefined;
  return line ? t2125LineToCategoryKey(line) : key;
}

export const TOTAL_LABEL =
  /(?:^|[\s:])(total|balance due|amount due|grand total|amt\.?\s*due|montant|amount paid|net amount|total due|total sale|total cad|cad total|you pay|amount owing|invoice total|sale total|net total|purchase total|total purchase|total incl(?:uding)?|total w\/ tax|total with tax|total amount|tot\b|ttl\b)(?:[\s:]|$)/i;

export const SUBTOTAL_LABEL = /sub\s*total|subtotal|小计|小計/i;

/** Chinese receipts (华人超市 / 中餐馆): final-total labels. Never matches 小计. */
export const CJK_TOTAL_LABEL =
  /(合计|合計|总计|總計|总额|總額|总金额|總金額|应付|應付|实付|實付|应收|應收|付款金额|付款金額)/;

export const CJK_TAX_LABEL = /(税额|稅額|税金|稅金|税费|稅費|销售税|銷售稅)/;

export const CJK_CHANGE = /(找零|找贖|找续)/;

export const TAX_LABEL =
  /^(hst|gst|pst|qst|tps|tvq|tax|taxes|sales tax|harmonized)\b|(?:^|[\s:])(hst|gst|pst|qst|tax)\b/i;

export const MERCHANT_SKIP =
  /^(欢迎|歡迎|谢谢|謝謝|电话|電話|地址|收银|收銀|单号|單號|日期|时间|時間|发票|發票|小票|welcome|thank you|thanks|receipt|invoice|store #|store no|tel|phone|fax|www\.|http|date|time|cashier|trans|transaction|copy|customer|merchant|visa|mastercard|interac|debit|credit|approved|auth|ref#|reference|terminal|mid|tid|batch|seq|visa debit|mastercard debit)/i;

const INCOME_SIGNALS = [
  /payment received/i,
  /deposit/i,
  /e-?transfer received/i,
  /autodeposit/i,
  /credit to (your )?account/i,
  /amount paid to you/i,
  /invoice paid/i,
  /client payment/i,
  /remittance/i,
  /consulting fee/i,
  /service fee received/i,
  /收款/,
  /收入/,
  /到账/,
  /客户付款/,
  /咨询费/,
  /服务费.*收/,
  /收到.*款/,
  /转账收入/,
];

const EXPENSE_SIGNALS = [
  /receipt/i,
  /thank you for (your )?purchase/i,
  /\bsale\b/i,
  /\bdebit\b/i,
  /\bpurchase\b/i,
  /paid to/i,
  /merchant copy/i,
  /customer copy/i,
  /小票/,
  /消费/,
  /支出/,
  /购物/,
  /找零/,
];

/** Gas station brands — checked before all other merchants (always → motor-vehicle / fuel). */
const GAS_STATION_KEYS = [
  "shell", "petro-canada", "petro canada", "petrocanada", "esso", "chevron", "pioneer", "ultramar",
  "husky", "irving oil", "irving", "mohawk", "fas gas", "federated co-op", "co-op gas", "coop gas",
  "macewen", "centex", "mobil", "exxon", "exxonmobil", "sunoco", "bp connect", "costco gas",
  "costco gasoline", "costco fuel", "canadian tire gas", "gas+", "parkland", "on the run",
  "race way", "raceway", "valero", "citgo", "texaco", "marathon", "speedway", "gulf", "sinclair",
  "arco", "flying j", "pilot travel", "love's", "loves travel", "circle k gas", "7-eleven gas",
  "couche-tard gas", "suncor", "bonus gas", "super save gas", "north 40", "north40", "petro pass",
  "petropass", "fuel station", "gas station", "service station",
];

/** Known merchant substrings → category (gas stations handled separately first). */
const MERCHANT_CATEGORY = [
  {
    keys: [
      "starbucks", "tim hortons", "tim's", "mcdonald", "mcdonalds", "subway", "a&w", "pizza pizza",
      "domino", "kfc", "dairy queen", "wendy", "burger king", "harvey", "swiss chalet", "popeyes",
      "chipotle", "five guys", "mary brown", "second cup", "boston pizza", "st-hubert",
      "east side mario", "white spot", "denny",
    ],
    categoryKey: "8523",
  },
  {
    keys: [
      "costco", "walmart", "canadian tire", "home depot", "lowe", "rona", "staples", "amazon",
      "dollarama", "shoppers drug mart", "shoppers", "loblaws", "nofrills", "no frills",
      "superstore", "real canadian superstore", "sobeys", "metro ", "freshco", "food basics",
      "farm boy", "longo", "t&t", "whole foods", "save-on-foods", "safeway", "iga", "maxi",
      "provigo", "zehrs", "fortinos", "rexall", "london drugs", "best buy", "ikea", "winners",
      "marshalls", "home sense", "homesense", "indigo", "chapters", "michael", "pet smart",
      "petsmart", "pet valu", "bulk barn", "dollar tree", "giant tiger", "sport chek", "marks ",
      "canadian superstore",
    ],
    categoryKey: "8811",
  },
  { keys: ["rogers", "bell ", "telus", "fido", "koodo", "freedom mobile", "virgin mobile", "public mobile"], categoryKey: "9220" },
  { keys: ["uber", "lyft", "taxi", "airbnb", "hotel", "expedia", "marriott", "hilton", "air canada", "westjet", "porter"], categoryKey: "9200" },
  { keys: ["lcbo", "beer store"], categoryKey: "8523" },
];

const CATEGORY_HINTS = [
  { keys: ["coffee", "restaurant", "cafe", "food", "meal", "lunch", "dinner", "bakery", "bistro"], categoryKey: "8523" },
  { keys: ["grocery", "supermarket", "market", "supplies", "hardware", "retail", "pharmacy", "drug mart"], categoryKey: "8811" },
  { keys: ["unleaded", "premium fuel", "regular fuel", "diesel", "gasoline", "fuel grade", "pump #", "litre", "liter"], categoryKey: "9281" },
  { keys: ["rogers", "bell", "telus", "internet", "hydro", "enbridge", "alectra", "utilities"], categoryKey: "9220" },
  { keys: ["office", "print", "copy", "rent"], categoryKey: "8810" },
  { keys: ["insurance", "accountant", "lawyer", "legal"], categoryKey: "8860" },
  { keys: ["consulting", "freelance", "contract"], categoryKey: "8000" },
];

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hayMatchesMerchantKey(hay, key) {
  const k = key.toLowerCase().trim();
  if (!k) return false;
  if (k.length <= 4) {
    return new RegExp(`\\b${escapeRegExp(k)}\\b`, "i").test(hay);
  }
  return hay.includes(k);
}

export function isGasStationReceipt(hay) {
  if (GAS_STATION_KEYS.some((key) => hayMatchesMerchantKey(hay, key))) return true;
  if (/\b(gas|fuel|diesel|unleaded|gasoline)\b/i.test(hay) && /\b(pump|grade|litre|liter)\b/i.test(hay)) {
    return true;
  }
  return false;
}

export function guessCategoryStrict(merchant, text) {
  const hay = `${merchant ?? ""} ${text}`.toLowerCase();
  if (isGasStationReceipt(hay)) return "9281";
  for (const row of MERCHANT_CATEGORY) {
    if (row.keys.some((k) => hayMatchesMerchantKey(hay, k))) return row.categoryKey;
  }
  for (const hint of CATEGORY_HINTS) {
    if (hint.keys.some((k) => hayMatchesMerchantKey(hay, k))) return hint.categoryKey;
  }
  return undefined;
}

/** Loose category guess — used for expense/income type only, not for UI pre-select. */
export function guessCategoryLoose(merchant, text) {
  const strict = guessCategoryStrict(merchant, text);
  if (strict) return strict;
  const hay = `${merchant ?? ""} ${text}`.toLowerCase();
  if (/restaurant|cafe|food|grocery|store|shop|market|mart|retail/i.test(hay)) {
    return /restaurant|cafe|food|meal|coffee/i.test(hay) ? "8523" : "8811";
  }
  return undefined;
}

export function guessCategory(merchant, text) {
  const key = guessCategoryLoose(merchant, text);
  return key ? normalizeCategoryKey(key) : undefined;
}

export function guessType(text, categoryKey) {
  if (categoryKey === "8000" || categoryKey === "8230" || categoryKey === "income-services") {
    return "income";
  }
  let incomeScore = 0;
  let expenseScore = 1;
  for (const re of INCOME_SIGNALS) {
    if (re.test(text)) incomeScore += 2;
  }
  for (const re of EXPENSE_SIGNALS) {
    if (re.test(text)) expenseScore += 2;
  }
  if (/^收|^收到|client paid|paid invoice/i.test(text)) incomeScore += 3;
  return incomeScore > expenseScore ? "income" : "expense";
}

const CASH_NOISE_RE = /\bno\s+cash(?:\s+(?:refund|value|back))?\b|\bcash\s*(?:&|and)\s*carry\b|\bcash\s*back(?:\s*[:$]?\s*0+(?:[.,]00)?)?\b|\bcashier\b|\bcash\s+register\b/gi;
const CARD_POLICY_NOISE_RE = /\b(?:we\s+accept|accepted\s+here|accepting|cards?\s+accepted)\b[^\n]*/gi;
const EXPLICIT_CASH_TENDER_RE = /\bcash\s+tender(?:ed)?\b|\btender\s*:?\s*cash\b|\bpaid\s+(?:in\s+)?cash\b|\bcash\s+paid\b|\bexact\s+cash\b|\bamt\s+tend[^\n]*\bcash\b|(?:^|\n)\s*(?:cash|comptant|esp[eè]ces)\s*(?::|\$|\n\s*\$?\s*\d|[^\n]*\d|\s*$)|(?:付款|支付|收款|结算)方式\s*[:：]?\s*现金|实收现金|收现|付现|现付|现金支付|現金支付|现金收款|找零|找贖|找续/i;
const POSITIVE_CHANGE_RE = /\b(?:change(?:\s+due)?|monnaie|remise)\s*:?\s*\$?\s*(?:[1-9]\d*\.\d{2}|0\.(?:0[1-9]|[1-9]\d))\b/i;
const CARD_APPROVAL_RE = /\b(?:approved|auth(?:\s*#|\s*code)?|aid\s*:|tvr\s*:|terminal\s*#?)\b|\*{3,}\s*\d{3,4}/i;

/** Normalizes cloud OCR or user hint strings to 'cash' | 'credit_card' | 'bank' | undefined. */
export function normalizePaymentMethodHint(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s) return undefined;
  if (s === "cash" || s === "1010" || /现金|現金|现钞|付现|收现|comptant|esp[eè]ces/.test(s)) return "cash";
  if (s === "credit_card" || s === "credit" || s === "2000" || /信用卡|visa|mastercard|amex|credit\s*card/.test(s)) {
    return /debit/.test(s) ? "bank" : "credit_card";
  }
  if (s === "bank" || s === "chequing" || s === "checking" || s === "debit" || s === "1000" || /银行|借记|储蓄|interac|e-?transfer/.test(s)) {
    return "bank";
  }
  return undefined;
}

export function guessAccountType(text) {
  const hay = text.toLowerCase();
  if (/visa|mastercard|amex|american express|credit card|信用卡|万事达/.test(hay)) {
    return "credit_card";
  }
  if (/\bcash\b|现金|找零/.test(hay)) return "cash";
  if (/debit|interac|chequing|checking|借记/.test(hay)) return "chequing";
  return undefined;
}

/** Infers normalized payment method ('cash' | 'credit_card' | 'bank') from receipt lines/text. */
export function inferReceiptPaymentMethod(lines = [], text = "") {
  const joined = (Array.isArray(lines) && lines.length ? lines.join("\n") : String(text || ""))
    .replace(CASH_NOISE_RE, " ")
    .replace(CARD_POLICY_NOISE_RE, " ");
  const hay = joined.toLowerCase();

  // 1. Explicit cash tender or non-zero change line wins unless there is a real card terminal approval slip
  if ((EXPLICIT_CASH_TENDER_RE.test(joined) || POSITIVE_CHANGE_RE.test(joined)) && !CARD_APPROVAL_RE.test(joined)) {
    return "cash";
  }
  if (/\b(?:visa|mastercard)\s+debit\b|\binterac\b|\bdebit(?:\s+card)?\b|e-?transfer|chequing|checking|借记卡?|储蓄卡/.test(hay)) {
    return "bank";
  }
  if (/\b(?:visa|mastercard|amex|american\s+express|discover|unionpay|credit\s+card)\b|信用卡|万事达|银联/.test(hay)) {
    return "credit_card";
  }
  if (EXPLICIT_CASH_TENDER_RE.test(joined) || POSITIVE_CHANGE_RE.test(joined) || /\b(?:cash|comptant|esp[eè]ces)\b|现金|現金|现钞|現鈔/.test(hay)) {
    return "cash";
  }
  return undefined;
}
