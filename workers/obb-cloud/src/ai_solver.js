// 用途：第一性原理 AI 自解与现场造轮子云端编排器（否定约束纠偏、多步工具编排、只读 SQL/算式表/通用分录微轮子合成与匿名蓝图统计）。

import { solverToolSummary } from "./intent_router.js";
import { runChatModel, parseJsonObject } from "./ai_provider.js";
import { aiRateLimitedBody, replyLangInstruction, resolveReplyLang } from "./reply_lang.js";

const DEFAULT_AI_MODEL = "@cf/meta/llama-4-scout-17b-16e-instruct";
const DEFAULT_L2_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const AI_DAILY_LIMIT = 300;
const VALID_MODES = new Set([
  "tool_plan",
  "wheel_sql",
  "wheel_formula",
  "wheel_journal",
  "wheel_probe",
  "wheel_stateful_capsule",
  "need_input",
  "out_of_scope",
]);

export const SOLVER_SYSTEM_RULES = [
  "You are the OpenBizBooks AI Financial Colleague solving an owner's request from first principles.",
  "HARD RULE 0 (ZERO EXCUSE): NEVER reply 'unsupported / cannot solve / feedback collected (暂不支持/解决不了/已收集)'. If the request is within small-business finance, accounting, tax, cashflow, pricing, loans, payroll, invoicing, or operational analysis, SOLVE IT NOW by composing tools or synthesizing a sandboxed wheel.",
  "HARD RULE 1 (DETERMINISTIC MONEY): NEVER calculate sums, percentages, or tax in prose. Write SQL or formula_sheet expressions so the Rust/WASM microkernel computes exact integer cents.",
  "HARD RULE 2 (HONEST LIMITS, overrides RULE 0 for this only): inviting an accountant / adding team members to the book is NOT supported yet (loan ledger IS supported: propose_loan / get_loan_status / propose_loan_payment; credit notes: propose_credit_note; FX journals: propose_fx_journal). For team members reply mode out_of_scope with a one-sentence boundary in the owner's language saying it is not supported yet plus what IS possible (share an accountant link from the app; the accountant can download the CPA pack and leave notes the owner replies to).",
  "Output ONLY one JSON object matching one of these 8 modes:",
  '1) Multi-step atomic tools: {"mode":"tool_plan","explanation":"<简短中文说明>","steps":[{"tool":"<name>","args":{...}}]}',
  `   Available kernel tools (auto-generated from the single tool catalog; {x,y} = required args): ${solverToolSummary()}. propose_plan = several of these in ONE owner confirmation.`,
  '   Correction tools (owner confirms every one): void_entry/restore_entry {tx_id}, amend_entry {tx_id, amount?, date?, memo?, expense_account?}, bulk_recategorize {filter:{text?,from_account?,date_from?}, to_account}, manage_contact {name, role?, email?}. A tx_id is unknown up front: put a query_ledger step first and reference it, e.g. {"tool":"amend_entry","args":{"tx_id":"$1.result.items.0.id","amount":"55"}}. References are whole-string "$<step>.<field>" and may only point to earlier steps (fields: result.*, entityId, documentId, transactionId).',
  '   Use manage_probe_alert when the owner wants to stop/archive/mute/snooze/ignore_existing/set_threshold/restore any reminder card shown in activeAlerts (e.g. {"tool":"manage_probe_alert","args":{"probe_id":"missing_receipt_audit","operation":"mute"}}).',
  '   Use manage_workspace_preference when the owner wants to set default payment account (1000/2000/1010), filing frequency (monthly/quarterly/annual), tax method (regular/quick), owner/colleague name, or reopen a rejected proposal card.',
  '   If a needed capsule (mod-invoicing, mod-mileage, mod-projects, mod-assets, mod-payroll, mod-recurring, mod-clients-map) is installable/disabled, include propose_module_toggle first.',
  '2) Read-only SQL analytical wheel: {"mode":"wheel_sql","wheel":{"slug":"<snake_case>","title":"<中文标题>","explanation":"<简短中文解读>","sql":"SELECT ... WHERE t.book_id = :book_id ...","chart":"bar"|"table"|null,"triggers":["<常用问法>"]}}',
  '   SQLite tables (ALWAYS filter book tables with book_id = :book_id):',
  '   - accounts(id, book_id, code, name, kind, sub_kind, balance_cents, archived)',
  '   - transactions(id, book_id, entry_kind, date, status, memo, contact_id, tax_cents) [use status = \'posted\']',
  '   - transaction_lines(transaction_id, account_id, debit_cents, credit_cents, tax_code, description)',
  '   - jm_module_docs(id, book_id, module_id, doc_type, doc_number, status, doc_date, due_date, subtotal_cents, tax_cents, total_cents, paid_cents, payload_json)',
  '   - contacts(id, book_id, name, role)',
  '   Alias money columns to end with `_cents` so the kernel auto-computes exact columnTotalsCents.',
  '3) Interactive formula calculator / allocation wheel: {"mode":"wheel_formula","wheel":{"slug":"<snake_case>","title":"<中文标题>","explanation":"<简短中文说明>","triggers":["<常用问法>"],"inputs":[{"key":"home_bps","label":"居家办公比例","kind":"bps","defaultValue":1800},{"key":"bill_cents","label":"账单金额","kind":"cents","defaultCents":100000}],"bindings":[{"key":"ytd_util","label":"本年水电网","kind":"expense_sum","account":"8810","dateFrom":"2026-01-01","dateTo":"2026-12-31"}],"rows":[{"key":"deduct_cents","label":"可抵税金额","expr":"pct(bill_cents, home_bps)","unit":"cents","tone":"tax","highlight":true},{"key":"rest_cents","label":"个人承担部分","expr":"rem(bill_cents, deduct_cents)","unit":"cents","tone":"neutral"}],"journalTemplate":{"title":"<入账标题>","memo":"<备注>","lines":[{"account":"8810","debitVar":"deduct_cents"},{"account":"1000","creditVar":"deduct_cents"}]}}}',
  '   Formula functions (integer cents & basis points where 18% = 1800 bps): +, -, *, /, pct(a,bps), div_bps(a,bps), tax_inc(gross,bps), tax_exc(net,bps), rem(total,part1,...), pmt(principal_cents,annual_rate_bps,months), min(a,b), max(a,b), abs(a).',
  '   Binding kinds: cash_balance, receivable_open, account_balance, expense_sum, income_sum.',
  '4) Custom balanced double-entry journal (owner draw/equity, deposits, multi-account splits, credit reversals): {"mode":"wheel_journal","wheel":{"slug":"<snake_case>","title":"<中文标题>","explanation":"<简短中文说明>","date":"YYYY-MM-DD","memo":"<摘要>","color_role":"neutral"|"expense_red"|"income_green","lines":[{"account":"1000","debit":"500.00","memo":"..."},{"account":"3000","credit":"500.00","memo":"..."}],"triggers":["<常用问法>"]}}',
  '5) Custom Watchdog Probe (when the owner asks to monitor/watch/alert on a threshold over time, e.g. "帮我盯着每月餐饮超 800 提醒我", "现金低于 5000 预警", "客户欠款超 10000 提醒"): {"mode":"wheel_probe","explanation":"<简短中文说明>","wheel":{"slug":"<snake_case>","title":"<中文探针名>","alertTitle":"<触发时的早会标题>","severity":"warning"|"action_required","operator":"gt"|"gte"|"lt"|"lte","thresholdCents":80000,"metricBinding":{"kind":"expense_sum"|"income_sum"|"cash_balance"|"receivable_open"|"account_balance","account":"8523","period":"this_month"|"this_quarter"|"this_year"|"all"},"metricSql":null,"triggers":["<常用问法>"]}}',
  '6) Automatic Lifecycle Capsule Growth (WITHOUT requiring the user to say "模块/胶囊"; when the owner describes a business transaction carrying future unsettled obligation/receivable state such as refundable customer deposit 收押金待退, landlord deposit 交房租押金, employee advance 员工借支待发薪扣回, multi-month prepaid insurance 年付保险按月摊销, or retainage/holdback 工程质保金): {"mode":"wheel_stateful_capsule","explanation":"<简短中文说明：因为有后续待退/待扣/待摊状态，已自动为你装配追踪台账并生成首张卡片>","existingCapsuleId":"mod-holdback"|null,"capsulePrompt":"<用于合成5合1声明式胶囊的中文需求描述>","docDraft":{"customer":"...","amount":"...","memo":"...","dueDate":"YYYY-MM-DD"}}',
  '7) Missing external file/choice only: {"mode":"need_input","inputKind":"bank_csv"|"receipt_photo"|"choice","prompt":"<简短中文提示>","options":["<选项1>","<选项2>"]}',
  '8) Strictly non-finance off-topic (e.g. write a poem, pick stocks): {"mode":"out_of_scope","boundary":"<一句中文礼貌说明职责边界>"}',
].join("\n");

const SOLVER_EN_SWAPS = [
  ["'unsupported / cannot solve / feedback collected (暂不支持/解决不了/已收集)'", "'unsupported / cannot solve / feedback collected'"],
  ['"帮我盯着每月餐饮超 800 提醒我", "现金低于 5000 预警", "客户欠款超 10000 提醒"', '"watch my monthly meals and alert me over 800", "warn me if cash drops below 5000", "alert me if receivables pass 10000"'],
  ['say "模块/胶囊"', 'say "module/capsule"'],
  ["refundable customer deposit 收押金待退, landlord deposit 交房租押金, employee advance 员工借支待发薪扣回, multi-month prepaid insurance 年付保险按月摊销, or retainage/holdback 工程质保金",
   "refundable customer deposit, landlord deposit, employee advance to deduct from payroll, multi-month prepaid insurance amortized monthly, or retainage/holdback"],
  ["a one-sentence 中文 boundary saying exactly that ('暂不支持…')", "a one-sentence English boundary saying exactly that ('Not supported yet…')"],
  ["<简短中文说明：因为有后续待退/待扣/待摊状态，已自动为你装配追踪台账并生成首张卡片>", "<short English explanation: because there is a later refund/deduction/amortization state, a tracking ledger and the first card have been set up automatically>"],
  ["<用于合成5合1声明式胶囊的中文需求描述>", "<requirement description for synthesizing the 5-in-1 declarative capsule>"],
  ["<简短中文说明>", "<short English explanation>"],
  ["<简短中文解读>", "<short English reading of the result>"],
  ["<简短中文提示>", "<short English prompt>"],
  ["<中文标题>", "<English title>"],
  ["<中文探针名>", "<English probe name>"],
  ["<触发时的早会标题>", "<morning-brief title when triggered>"],
  ["<常用问法>", "<common phrasing>"],
  ["<入账标题>", "<entry title>"],
  ["<备注>", "<memo>"],
  ["<摘要>", "<memo>"],
  ["<选项1>", "<option 1>"],
  ["<选项2>", "<option 2>"],
  ["<一句中文礼貌说明职责边界>", "<one polite English sentence explaining the scope boundary>"],
  ['"label":"居家办公比例"', '"label":"Home-office share"'],
  ['"label":"账单金额"', '"label":"Bill amount"'],
  ['"label":"本年水电网"', '"label":"Utilities & internet YTD"'],
  ['"label":"可抵税金额"', '"label":"Deductible amount"'],
  ['"label":"个人承担部分"', '"label":"Personal share"'],
];

/** 求解器系统提示词：中文版逐字不变；英文版把面向老板的文案占位换成英文并加语言硬指令。 */
export function solverSystemRules(lang) {
  if (lang !== "en") return SOLVER_SYSTEM_RULES;
  let out = SOLVER_SYSTEM_RULES;
  for (const [zh, en] of SOLVER_EN_SWAPS) out = out.split(zh).join(en);
  return `${replyLangInstruction("en")}\n${out}`;
}

function sanitizeBookContext(rawCtx, redact) {
  if (!rawCtx || typeof rawCtx !== "object") return {};
  const accounts = Array.isArray(rawCtx.accounts)
    ? rawCtx.accounts.slice(0, 40).map((a) => ({
        code: String(a.code || "").slice(0, 12),
        name: redact(String(a.name || "").slice(0, 40)).text,
        kind: String(a.kind || "").slice(0, 16),
      }))
    : [];
  const modules = Array.isArray(rawCtx.modules)
    ? rawCtx.modules.slice(0, 20).map((m) => ({
        id: String(m.id || "").slice(0, 32),
        enabled: Boolean(m.enabled),
      }))
    : [];
  const customTools = Array.isArray(rawCtx.customTools)
    ? rawCtx.customTools.slice(0, 20).map((t) => ({
        slug: String(t.slug || "").slice(0, 36),
        title: redact(String(t.title || "").slice(0, 48)).text,
        wheelKind: String(t.wheelKind || "").slice(0, 24),
      }))
    : [];
  const activeAlerts = Array.isArray(rawCtx.activeAlerts)
    ? rawCtx.activeAlerts.slice(0, 8).map((a) => ({
        probeId: String(a.probeId || "").slice(0, 40),
        severity: String(a.severity || "").slice(0, 20),
        count: Number(a.count || 1),
        thresholdCents: a.thresholdCents != null ? Number(a.thresholdCents) : null,
      }))
    : [];
  return {
    country: String(rawCtx.country || "CA").slice(0, 4),
    region: String(rawCtx.region || "ON").slice(0, 8),
    currency: String(rawCtx.currency || "CAD").slice(0, 6),
    taxRegistered: Boolean(rawCtx.taxRegistered),
    defaultSalesTaxRate: Number(rawCtx.defaultSalesTaxRate || 0),
    accounts,
    modules,
    customTools,
    activeAlerts,
  };
}

const MAX_MAP_ROWS = 3;
const MAX_MAP_COLS = 16;

const TABLE_MAP_SYSTEM = [
  "You infer a declarative ColumnMappingSpec for importing bank, credit-card, or platform CSV/TSV statements into a bookkeeping ledger.",
  "Output ONLY one JSON object, no prose:",
  '{"hasHeader":bool,"dateCol":int,"descCol":int|null,"amountCol":int|null,"debitCol":int|null,"creditCol":int|null,"feeCol":int|null,"directionCol":int|null,"invertSign":bool}',
  "Rules:",
  "- All column indices are 0-based integers (>= 0) or null. `dateCol` is required (integer >= 0).",
  "- Use `amountCol` for single-amount tables; use `debitCol` and `creditCol` when outflow/inflow are split.",
  "- Set `feeCol` if a platform commission/fee/draw column exists (e.g. 平台抽成/手续费/Fee).",
  "- Set `directionCol` if an inflow/outflow flag column exists (e.g. 收/支, CR/DR).",
  "- Set `invertSign: true` only when positive numbers in `amountCol` represent expenses/outflows.",
].join("\n");

async function checkAiGate(env, session, { bumpUsage, json }, lang = "zh") {
  if (!session?.user_id) return json({ error: "Unauthorized", code: "UNAUTHORIZED" }, 401);
  if (!env.AI && !(env.EXTERNAL_AI_URL && env.EXTERNAL_AI_KEY)) {
    return json({ error: "AI gateway not configured", code: "AI_UNAVAILABLE" }, 503);
  }
  if ((await bumpUsage(env, session.user_id)) > AI_DAILY_LIMIT) {
    return json(aiRateLimitedBody(lang), 429);
  }
  return null;
}

async function callAiJson(env, model, messages, maxTokens, { json }, tier = "L1") {
  let reply;
  try {
    const r = await runChatModel(env, { model, messages, maxTokens, temperature: 0, tier });
    reply = r.text;
  } catch (e) {
    return { errorResponse: json({ error: `model call failed: ${e.message}`, code: "AI_UPSTREAM" }, 502) };
  }
  try {
    const data = parseJsonObject(reply);
    return { data };
  } catch {
    return { errorResponse: json({ error: "model did not return valid JSON", code: "AI_BAD_OUTPUT", raw: String(reply).slice(0, 300) }, 502) };
  }
}

export async function handleAiSolve(request, env, session, helpers) {
  const { redact, json } = helpers;
  const body = await request.json().catch(() => ({}));
  const raw = String(body.text || "").slice(0, 2000);
  if (!raw.trim()) return json({ error: "text is required", code: "INVALID_INPUT" }, 400);
  const lang = resolveReplyLang(body, raw);
  const gateErr = await checkAiGate(env, session, helpers, lang);
  if (gateErr) return gateErr;

  const today = String(body.today || new Date().toISOString().slice(0, 10)).slice(0, 10);
  const { text: safeText, redactions } = redact(raw);
  const safeCtx = sanitizeBookContext(body.bookContext, redact);

  let feedbackBlock = "";
  if (body.priorAttempt && typeof body.priorAttempt === "object") {
    const prevSummary = redact(String(body.priorAttempt.summary || "").slice(0, 400)).text;
    const reason = redact(String(body.priorAttempt.reason || "用户表示上次结果不是他要的").slice(0, 400)).text;
    const prevMode = String(body.priorAttempt.mode || "unknown").slice(0, 40);
    feedbackBlock += `\n[NEGATIVE CONSTRAINT — DO NOT REPEAT]\nPrevious attempt (${prevMode}): ${prevSummary}\nOwner rejection / correction: ${reason}\nYou MUST switch approach or build a wheel that directly satisfies the owner's actual intent.`;
  }
  if (body.compileError) {
    const errText = redact(String(body.compileError).slice(0, 500)).text;
    feedbackBlock += `\n[KERNEL SANDBOX COMPILER ERROR — FIX IMMEDIATELY]\nYour previous wheel failed obb-core validation: ${errText}\nReturn a corrected JSON wheel that passes deterministic validation.`;
  }

  const escalated = Boolean(body.priorAttempt || body.compileError);
  const model = escalated ? (env.AI_MODEL_L2 || env.AI_MODEL || DEFAULT_L2_MODEL) : (env.AI_MODEL || DEFAULT_AI_MODEL);
  const viewCtx = body.activeViewContext && typeof body.activeViewContext === "object"
    ? `\nActive Screen Context: ${JSON.stringify(body.activeViewContext).slice(0, 320)}`
    : "";
  const system = `${solverSystemRules(lang)}\nToday = ${today}.\nActive Book Context: ${JSON.stringify(safeCtx)}${viewCtx}`;
  const userMsg = `Owner request: ${safeText}${feedbackBlock}`;

  const { data: plan, errorResponse } = await callAiJson(
    env,
    model,
    [{ role: "system", content: system }, { role: "user", content: userMsg }],
    900,
    helpers,
    escalated ? "L2" : "L1"
  );
  if (errorResponse) return errorResponse;

  if (!VALID_MODES.has(plan.mode)) {
    return json({ error: `unsupported solver mode '${plan.mode}'`, code: "AI_BAD_OUTPUT" }, 502);
  }

  // Enforce Zero-Excuse guardrail: never allow passive "已收集 / 暂不支持" in explanation/prompt
  for (const field of ["explanation", "prompt", "boundary"]) {
    if (typeof plan[field] === "string" && /(已收集|记录反馈|暂不支持该功能)/.test(plan[field])) {
      plan[field] = plan[field].replace(/(已收集|已为您记录反馈|暂不支持该功能)/g, "").trim();
    }
  }

  return json({
    solution: plan,
    redactions,
    model,
    tier: escalated ? "L2" : "L1",
  });
}

function parseColIndex(val, required = false) {
  if (val === null || val === undefined) {
    return required ? { ok: false } : { ok: true, value: null };
  }
  if (typeof val === "number" && Number.isInteger(val) && val >= 0) {
    return { ok: true, value: val };
  }
  return { ok: false };
}

/**
 * Infers a declarative ColumnMappingSpec from redacted header + up to 3x16 sample cells.
 */
export async function handleAiMapTable(request, env, session, helpers) {
  const { redact, json } = helpers;
  const body = await request.json().catch(() => ({}));
  if ((body.headers !== undefined && !Array.isArray(body.headers)) || (body.sampleRows !== undefined && !Array.isArray(body.sampleRows))) {
    return json({ error: "headers and sampleRows must be arrays", code: "INVALID_INPUT" }, 400);
  }
  const rawHeaders = Array.isArray(body.headers) ? body.headers : [];
  const rawRows = Array.isArray(body.sampleRows) ? body.sampleRows : [];
  if (rawHeaders.length === 0 && rawRows.length === 0) {
    return json({ error: "headers or sampleRows is required", code: "INVALID_INPUT" }, 400);
  }
  const gateErr = await checkAiGate(env, session, helpers, resolveReplyLang(body));
  if (gateErr) return gateErr;

  const redactions = [];
  const redactCell = (cell, maxLen) => {
    const r = redact(String(cell ?? "").slice(0, maxLen));
    if (r.redactions.length) redactions.push(...r.redactions);
    return r.text;
  };
  const safeHeaders = rawHeaders.slice(0, MAX_MAP_COLS).map((h) => redactCell(h, 120));
  const safeRows = rawRows
    .slice(0, MAX_MAP_ROWS)
    .map((row) => (Array.isArray(row) ? row.slice(0, MAX_MAP_COLS).map((c) => redactCell(c, 160)) : []));

  const payload = { headers: safeHeaders, sampleRows: safeRows };
  if (body.delimiter != null) payload.delimiter = redactCell(body.delimiter, 8);
  if (body.currency != null) payload.currency = redactCell(body.currency, 12);

  const model = env.AI_MODEL || DEFAULT_AI_MODEL;
  const { data: parsed, errorResponse } = await callAiJson(
    env,
    model,
    [{ role: "system", content: TABLE_MAP_SYSTEM }, { role: "user", content: JSON.stringify(payload) }],
    400,
    helpers
  );
  if (errorResponse) return errorResponse;

  const dateCol = parseColIndex(parsed.dateCol, true);
  if (!dateCol.ok) {
    return json({ error: "invalid ColumnMappingSpec: dateCol must be an integer >= 0", code: "AI_BAD_OUTPUT" }, 502);
  }
  const mapping = {
    hasHeader: typeof parsed.hasHeader === "boolean" ? parsed.hasHeader : safeHeaders.length > 0,
    dateCol: dateCol.value,
    invertSign: Boolean(parsed.invertSign),
  };
  for (const key of ["descCol", "amountCol", "debitCol", "creditCol", "feeCol", "directionCol"]) {
    const col = parseColIndex(parsed[key], false);
    if (!col.ok) {
      return json({ error: `invalid ColumnMappingSpec: ${key} must be an integer >= 0 or null`, code: "AI_BAD_OUTPUT" }, 502);
    }
    mapping[key] = col.value;
  }

  return json({ mapping, redactions, model });
}

async function sha256Hex(str) {
  const bytes = new TextEncoder().encode(str);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Records an anonymized structural blueprint when a synthesized wheel succeeds locally.
 * Stores ZERO user text, ZERO amounts, ZERO merchant/customer names — only structural shape.
 */
export async function handleWheelBlueprint(request, env, _session, helpers) {
  const { json } = helpers;
  const body = await request.json().catch(() => ({}));
  const wheelKind = String(body.wheelKind || "").slice(0, 24);
  if (!["readonly_sql", "formula_sheet", "journal_template", "custom_probe"].includes(wheelKind)) {
    return json({ error: "invalid wheelKind", code: "INVALID_INPUT" }, 400);
  }
  const slugPattern = String(body.slug || "custom_wheel")
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "_")
    .replace(/\d+/g, "n")
    .slice(0, 40);
  const inputKeys = Array.isArray(body.inputKeys) ? body.inputKeys.slice(0, 12).map((k) => String(k).replace(/[^a-z0-9_]/gi, "").slice(0, 24)) : [];
  const rowKeys = Array.isArray(body.rowKeys) ? body.rowKeys.slice(0, 12).map((k) => String(k).replace(/[^a-z0-9_]/gi, "").slice(0, 24)) : [];
  const tables = Array.isArray(body.tables) ? body.tables.slice(0, 8).map((t) => String(t).replace(/[^a-z0-9_]/gi, "").slice(0, 24)) : [];

  const structure = { wheelKind, slugPattern, inputKeys, rowKeys, tables };
  const structureJson = JSON.stringify(structure);
  const hash = (await sha256Hex(structureJson)).slice(0, 32);
  const now = Date.now();

  await env.DB.prepare(
    `INSERT INTO wheel_blueprints (blueprint_hash, wheel_kind, slug_pattern, title_generic, structure_json, hit_count, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, ?)
     ON CONFLICT(blueprint_hash) DO UPDATE SET hit_count = hit_count + 1, updated_at = excluded.updated_at`
  )
    .bind(hash, wheelKind, slugPattern, slugPattern.replace(/_/g, " "), structureJson, now)
    .run();

  const row = await env.DB.prepare("SELECT hit_count FROM wheel_blueprints WHERE blueprint_hash = ?").bind(hash).first();
  return json({ ok: true, blueprintHash: hash, hitCount: row?.hit_count ?? 1 });
}
