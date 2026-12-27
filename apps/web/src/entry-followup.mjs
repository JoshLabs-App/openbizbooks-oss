// 用途：记账与拍小票后的上下文追口纠偏引擎（支持「是现金 / 把银行改成现金 / 收据是现金 / 算餐饮 / 金额改成 xx / 撤销刚记的」原地秒改）。

import { recordAiTurn } from './ai-wheels.mjs';
import { appendChatExchange, clearComposerDraft } from './chat-history.mjs';
import {
  getDirectEntries, pushDirectCard, persistDirectEntries, getBookMeta, formatDirectMemo, tryDirectPostParsed,
} from './direct-entry.mjs';
import { normalizeSpokenNumbers } from './quick-parse.mjs';
import { isLocalReceiptId, extractLocalReceiptId } from './receipt-queue.mjs';
import {
  wb, $, esc, today, uid, fmt, centsToArg,
  toast, explain, persist, rpc, tool, acctName, switchTab, autoGrow,
} from './wb-state.mjs';

const HARD_QUERY_RE = /多少|够不够|哪天|什么时候|谁欠|查一下|找一下|看看|列出|汇总|报表/;
const SOFT_QUESTION_RE = /[?？]|(?:吗|呢)\s*$|怎么|为什么/;
const EXPLICIT_IMPERATIVE_AMEND_RE = /(?:改成|改为|改到|换成|换为|换到|调成|调到|转成|转到|改回|改过来|更正为?|修改为?|帮我改|请改|麻烦改|改一下|改现金|改信用卡|改银行|改收入|改支出|记成|记到|入到?|撤销|撤回|删掉|删除|作废|switch\s+to|change\s+to)/i;
const COMPLAINT_CORRECTION_RE = /(?:不是|不对|错了|录错|记错|写错|认错|识别错|怎么(?:还是|是|录|记|写)|为什么(?:还是|是|录|记|写)|其实|应该|实际|我(?:是|用|付|给))/i;
const SKIP_GLOBAL_PREF_RE = /(以后|默认|平时|每次|一律|统统|新记|都用|都走|都刷)/;
const SKIP_PROBE_OR_RECOVERY_RE = /(提醒|警告|巡检|归档|门槛|(?:驳回|拒绝).*?(?:拿回|找回|恢复))/;

const BARE_KIND_MAP = new Map([
  ['收入', 'income'],
  ['是收入', 'income'],
  ['这是收入', 'income'],
  ['改收入', 'income'],
  ['改为收入', 'income'],
  ['改成收入', 'income'],
  ['转成收入', 'income'],
  ['支出改收入', 'income'],
  ['支出改为收入', 'income'],
  ['支出改成收入', 'income'],
  ['income', 'income'],
  ['支出', 'expense'],
  ['是支出', 'expense'],
  ['这是支出', 'expense'],
  ['改支出', 'expense'],
  ['改为支出', 'expense'],
  ['改成支出', 'expense'],
  ['转成支出', 'expense'],
  ['收入改支出', 'expense'],
  ['收入改为支出', 'expense'],
  ['收入改成支出', 'expense'],
  ['expense', 'expense'],
]);

const KIND_DIRECTIONAL_RE = /(?:把|将|从|由)?\s*(?:刚[刚才]?的?|上一?[笔张条]的?|这[一笔张条]?的?|那[一笔张条]?的?|小票的?|收据的?|发票的?)?\s*(?:支出|开销|费用|收入|收款|进账)\s*(?:给|帮我|请|麻烦)?(?:改成|改为|改到|换成|换为|调成|转成|转为|改回|更正为?|修改为?|改)\s*(收入|收款|进账|营业收入|支出|开销|费用|expense|income)/i;

const NUM_TOKEN_SRC = '(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d{1,2})?';
const ARITH_EXPR_RE = new RegExp(
  `(?:\\$|¥|￥|CAD|USD)?\\s*\\(?\\s*${NUM_TOKEN_SRC}(?:\\s*(?:[+\\-*/×÷−]|加上?|减去?|乘以?|除以?)\\s*\\(?\\s*(?:\\$|¥|￥|CAD|USD)?\\s*${NUM_TOKEN_SRC}\\s*\\)?)+`,
  'gi',
);
const SINGLE_AMT_RE = /(?:\$|¥|￥|CAD|USD)?\s*(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)\s*(?:块|元|刀|dollars?|bucks)?/gi;

const BARE_PAYMENT_MAP = new Map([
  ['现金', 'cash'],
  ['备用现金', 'cash'],
  ['现钞', 'cash'],
  ['付现', 'cash'],
  ['现付', 'cash'],
  ['现金支付', 'cash'],
  ['现金付的', 'cash'],
  ['cash', 'cash'],
  ['信用卡', 'credit_card'],
  ['刷卡', 'credit_card'],
  ['刷信用卡', 'credit_card'],
  ['credit card', 'credit_card'],
  ['银行', 'bank'],
  ['银行卡', 'bank'],
  ['银行账户', 'bank'],
  ['储蓄卡', 'bank'],
  ['借记卡', 'bank'],
  ['支票账户', 'bank'],
  ['debit', 'bank'],
  ['interac', 'bank'],
]);

const VOID_FOLLOWUP_RE = /^(?:请|帮我|麻烦)?(?:把)?(?:刚[刚才]?|上一?[笔张条]|这[一笔张条]?|那[一笔张条]?)?(?:记的|拍的|识别的|录入的)?(?:小票|收据|账|记录|支出|收入)?(?:撤销|撤回|删掉|删除|作废|取消)(?:掉|了吧|吧|吗)?[。.!！?？]*$|^(?:撤销|撤回|删掉|删除|作废)(?:刚[刚才]?|上一?[笔张条]|这[一笔张条]?)(?:记的|拍的|录入的)?(?:小票|收据|账|记录|支出|收入)?[。.!！?？]*$/i;

const CORRECTION_CUE_RE = /^(?:不对|不是|错了|搞错了?|写错了?|认错了?|识别错了?|录错了?|记错了?|其实|应该|实际|一共|总共|合计|总计|我(?:是|用|付|给|说|刚)?|刚[刚才]?|上一?[笔张条]|这[一笔张条]?|那[一笔张条]?|这张?(?:小票|收据|发票)|小票|收据|发票|票据|付款(?:方式|账户)?|收款(?:方式|账户)?|账户|分类|科目|类型|方向|支出|收入|金额|数目|价格|把|将|从|帮我|请帮我|麻烦|给改|是|用|走|刷|入|付的|给的|改成|改为|改到|换成|换为|换到|调成|调到|转成|转到|改回|改过来|更正|修改|改现金|改信用卡|改银行|改收入|改支出|算成?|归到|记成|记到)/i;

const ACCOUNT_NOUN_SRC = '(?:银行账户|银行卡?|支票账户|储蓄卡|借记卡|信用卡|万事达|备用现金|现金|现钞|debit|interac|bank(?:\\s+account)?|chequing|checking|credit(?:\\s+card)?|visa|mastercard|amex|cash)';

const DIRECTIONAL_REPLACE_RE = new RegExp(
  `(?:把|将|从|由)?\\s*(?:刚[刚才]?的?|上一?[笔张条]的?|这[一笔张条]?的?|小票的?|收据的?|付款(?:方式|账户)?的?)?\\s*${ACCOUNT_NOUN_SRC}\\s*(?:给|帮我|请)?(?:改成|改为|改到|换成|换为|换到|调成|调到|转成|转到|改回|改过来|更正为?|修改为?|改)\\s*(.+)`,
  'i',
);

const CATEGORY_ALIASES = [
  { re: /(餐饮|吃饭|午饭|晚饭|早饭|午餐|晚餐|请客|招待|咖啡|奶茶|聚餐|meals?)/i, code: '8523', kind: 'expense' },
  { re: /(加油|油费|汽油|柴油|停车|过路费|高速费|洗车|修车|保养|车辆|车费|fuel|gas|parking)/i, code: '9281', kind: 'expense' },
  { re: /(办公|文具|打印|复印|软件|订阅|云服务|office|software)/i, code: '8810', kind: 'expense' },
  { re: /(材料|耗材|进货|采购|物料|工具|配件|supplies|materials?)/i, code: '8811', kind: 'expense' },
  { re: /(差旅|机票|酒店|住宿|打车|出租车|网约车|高铁|火车|travel|hotel|flight)/i, code: '9200', kind: 'expense' },
  { re: /(电话|话费|手机费|网费|宽带|水电|电费|水费|燃气|暖气|utilities|internet|phone)/i, code: '9220', kind: 'expense' },
  { re: /(房租|租金|场租|物业费|rent)/i, code: '8910', kind: 'expense' },
  { re: /(广告|推广|营销|投流|宣传|advertising|marketing)/i, code: '8521', kind: 'expense' },
  { re: /(会计|律师|法务|审计|报税费|咨询费|顾问费|professional|legal|accounting)/i, code: '8860', kind: 'expense' },
  { re: /(保险|车险|商业险|insurance)/i, code: '8690', kind: 'expense' },
  { re: /(银行手续费|手续费|利息|bank\s*charge|fee)/i, code: '8710', kind: 'expense' },
  { re: /(运费|快递|邮费|物流|shipping|freight|postage)/i, code: '9275', kind: 'expense' },
  { re: /(维修|维护|修缮|repairs?)/i, code: '8960', kind: 'expense' },
  { re: /(杂项|其他支出|其他费用|other)/i, code: '9270', kind: 'expense' },
];

function addDaysIso(iso, deltaDays) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

/** Strips negated/complaint source clauses ("不是银行，", "不是42，", "不是支出，", "把银行改成现金") so the target value wins cleanly. */
function stripNegatedPrefix(text) {
  let s = String(text || '')
    .replace(new RegExp(`(?:不是|并非|别(?:记|录|写)成?|不要(?:记|录|写)成?|(?:怎么|为什么|难道)\\s*(?:还是|又)?\\s*(?:是|录|记|写|认|识别|搞|算)(?:错?成?了?|错了|成|了|为)?|(?:还是|又)\\s*(?:是|录|记|写|认|识别|搞|算)(?:错?成?了?|错了|成|了|为)?|(?:录|记|写|认|识别|搞|算)(?:错?成?了?|错了)|上面写了?|付款写了?|写了)\\s*(?:用|走|刷)?\\s*(?:${ACCOUNT_NOUN_SRC}|支出|开销|费用|收入|收款|杂项|其他|\\$?\\d[\\d,.]*\\s*(?:块|元|刀)?)\\s*(?:了|的|呢|吗|呀|啊)?[,，、。.!！?？;；\\s]*`, 'gi'), ' ')
    .replace(/(?:\$|¥|￥)?\d[\d,.]*\s*(?:块|元|刀)?\s*(?:不对|错了|录错了?|记错了?|认错了?|识别错了?)[,，、。.!！?？;；\s]*/gi, ' ')
    .replace(/\bnot\s+(?:bank|debit|credit(?:\s+card)?|cash|expense|income|\$?\d[\d,.]*)\b[,;\s]*/gi, ' ')
    .trim();
  const dirMatch = s.match(DIRECTIONAL_REPLACE_RE);
  if (dirMatch) {
    s = `改成 ${dirMatch[1]}`.trim();
  }
  return s;
}

function normalizeMathExpr(raw) {
  return String(raw || '')
    .replace(/[$,¥￥\s]/g, '')
    .replace(/CAD|USD/gi, '')
    .replace(/加上?/g, '+')
    .replace(/减去?/g, '-')
    .replace(/乘以?/g, '*')
    .replace(/除以?/g, '/')
    .replace(/×/g, '*')
    .replace(/÷/g, '/')
    .replace(/−/g, '-')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .trim();
}

function extractAmountOrExpr(text) {
  const withoutDates = String(text || '').replace(/\b20\d{2}-\d{2}-\d{2}\b/g, ' ');
  const arithMatches = [...withoutDates.matchAll(ARITH_EXPR_RE)];
  if (arithMatches.length > 0) {
    const rawExpr = arithMatches[arithMatches.length - 1][0];
    const expr = normalizeMathExpr(rawExpr);
    if (/^[0-9.()+\-*/]+$/.test(expr) && /[+\-*/]/.test(expr)) {
      return { rawMatched: rawExpr, amountStr: expr, isExpression: true };
    }
  }
  const amtMatches = [...withoutDates.matchAll(SINGLE_AMT_RE)];
  if (amtMatches.length > 0) {
    const m = amtMatches[amtMatches.length - 1];
    return { rawMatched: m[0], amountStr: m[1].replace(/,/g, ''), isExpression: false };
  }
  return { rawMatched: '', amountStr: null, isExpression: false };
}

function detectEntryKindTarget(positiveText, origNorm) {
  const dm = String(origNorm || '').match(KIND_DIRECTIONAL_RE);
  if (dm) {
    const tgt = dm[1].toLowerCase();
    return /^(?:收入|收款|进账|营业收入|income)$/.test(tgt) ? 'income' : 'expense';
  }
  const s = String(positiveText || '').trim();
  if (!s) return null;
  const incRe = /(?:改成|改为|改到|换成|调成|转成|转为|改回|更正为?|修改为?|记成|算成?|归为|归到|是|这是|应该是|其实是|改)\s*(?:营业)?(?:收入|收款|进账)|\b(?:switch|change|convert|mark|set)\s+(?:to|as)\s+income\b|\b(?:it(?:'s|\s+is|\s+was)|this\s+is)\s+income\b/i;
  const expRe = /(?:改成|改为|改到|换成|调成|转成|转为|改回|更正为?|修改为?|记成|算成?|归为|归到|是|这是|应该是|其实是|改)\s*(?:日常)?(?:支出|开销|费用)|\b(?:switch|change|convert|mark|set)\s+(?:to|as)\s+expense\b|\b(?:it(?:'s|\s+is|\s+was)|this\s+is)\s+expense\b/i;
  const incHit = incRe.test(s);
  const expHit = expRe.test(s);
  if (incHit && !expHit) return 'income';
  if (expHit && !incHit) return 'expense';
  return null;
}

function detectPaymentTarget(positiveText) {
  const s = positiveText.trim();
  if (!s) return null;
  const patterns = [
    { kind: 'cash', re: /(?:备用)?现金|现钞|零钱|付现|现付|\bcash\b/gi },
    { kind: 'credit_card', re: /信用卡|万事达|刷卡|\b(?:credit\s*card|visa|mastercard|amex)\b/gi },
    { kind: 'bank', re: /银行(?:账户|卡)?|储蓄卡|借记卡|支票账户|\b(?:debit|interac|bank(?:\s+account)?|chequing|checking|e-?transfer)\b/gi },
  ];
  let bestKind = null;
  let bestEnd = -1;
  for (const { kind, re } of patterns) {
    for (const m of s.matchAll(re)) {
      const end = (m.index ?? 0) + m[0].length;
      if (end >= bestEnd) {
        bestEnd = end;
        bestKind = kind;
      }
    }
  }
  return bestKind;
}

function detectCategoryTarget(positiveText, entryKind, bookId) {
  const wantKind = entryKind === 'income' ? 'revenue' : 'expense';
  const cleaned = positiveText
    .replace(/^(?:不对|不是|错了|其实|应该|这笔|那笔|上一笔|刚才是?|小票是?|收据是?|帮我|请|把|分类|科目|改成|改为|换成|调成|改回|更正为?|修改为?|算成?|归到|记成|是)+/g, '')
    .replace(/(?:吧|就行|即可|了|啊|哦|吗|呢|[。.!！?？,，])+/g, '')
    .trim();
  if (!cleaned) return null;

  let accts = [];
  try {
    accts = (rpc('ledger.accountBalances', { bookId }).accounts || []).filter((a) => a.kind === wantKind && !a.archived);
  } catch {
    accts = [];
  }

  for (const a of accts) {
    const zh = acctName(a.code, a.name);
    if (cleaned === a.code || cleaned.toLowerCase() === String(a.name || '').toLowerCase() || cleaned === zh) {
      return a.code;
    }
    if (cleaned.length >= 2 && (zh.includes(cleaned) || cleaned.includes(zh))) {
      return a.code;
    }
  }

  for (const item of CATEGORY_ALIASES) {
    if (item.kind === wantKind && item.re.test(positiveText)) {
      if (!accts.length || accts.some((a) => a.code === item.code)) return item.code;
    }
  }
  return null;
}

/**
 * Parses a conversational follow-up correction.
 * Returns `{ kind: 'void' | 'amend', explicit: boolean, mentionsReceipt: boolean, ... }` or `null`.
 */
export function parseFollowUpIntent(rawInput) {
  const orig = String(rawInput || '').trim();
  if (!orig || orig.startsWith('/') || orig.length > 84) return null;
  if (HARD_QUERY_RE.test(orig) || SKIP_GLOBAL_PREF_RE.test(orig) || SKIP_PROBE_OR_RECOVERY_RE.test(orig)) {
    return null;
  }
  const hasComplaintPayFix = COMPLAINT_CORRECTION_RE.test(orig)
    && /(?:现金|现钞|信用卡|刷卡|银行|储蓄卡|借记卡|收入|支出|收款|\d|\b(?:cash|credit|debit|bank|income|expense)\b)/i.test(orig);
  if (SOFT_QUESTION_RE.test(orig) && !EXPLICIT_IMPERATIVE_AMEND_RE.test(orig) && !hasComplaintPayFix) {
    return null;
  }

  const norm = normalizeSpokenNumbers(orig);
  const mentionsReceipt = /(小票|收据|发票|票据|拍的|识别|receipt|invoice)/i.test(norm);

  if (VOID_FOLLOWUP_RE.test(norm)) {
    return { kind: 'void', explicit: true, mentionsReceipt };
  }

  const lowerKey = norm.replace(/[。.!！,，\s]+/g, ' ').trim().toLowerCase();
  if (BARE_PAYMENT_MAP.has(lowerKey)) {
    return {
      kind: 'amend',
      explicit: false,
      mentionsReceipt: false,
      payment: BARE_PAYMENT_MAP.get(lowerKey),
    };
  }
  if (BARE_KIND_MAP.has(lowerKey)) {
    const isExplicitKind = !['收入', '支出', 'income', 'expense'].includes(lowerKey);
    return {
      kind: 'amend',
      explicit: isExplicitKind,
      mentionsReceipt: false,
      entryKind: BARE_KIND_MAP.get(lowerKey),
    };
  }

  // Pure arithmetic expression reply (e.g. "1446+150", "1446加150") — contextual amount fix when a recent card/receipt exists
  const normPureExpr = normalizeMathExpr(norm.replace(/[。.!！,，]+$/g, ''));
  if (/^[0-9.()+\-*/]+$/.test(normPureExpr) && /[+\-*/]/.test(normPureExpr) && /\d/.test(normPureExpr)) {
    return {
      kind: 'amend',
      explicit: false,
      mentionsReceipt: false,
      amountStr: normPureExpr,
      isExpression: true,
      positiveText: norm,
    };
  }

  const positive = stripNegatedPrefix(norm);
  const entryKind = detectEntryKindTarget(positive, norm);
  const hasCorrectionCue = Boolean(entryKind)
    || CORRECTION_CUE_RE.test(norm)
    || EXPLICIT_IMPERATIVE_AMEND_RE.test(norm)
    || /(?:不是|不对|错了|录错|记错|写错|认错|识别错|改成|改为|改到|换成|换为|换到|调成|调到|转成|转到|改回|改过来|用现金|走现金|入现金|记现金|现金(?:付|给|买|结|支)|(?:付|给|买|结)的?是?现金|刷的?(?:信用卡|卡)|是(?:备用)?现金|是信用卡|是银行卡?|是借记卡|\bpaid\s+(?:in\s+|by\s+|with\s+)?(?:cash|credit|debit)\b|\b(?:it\s+was|change\s+to|switch\s+to)\s+(?:cash|credit|debit|bank|income|expense)\b)/i.test(norm);

  if (!hasCorrectionCue) return null;

  const { amountStr, isExpression } = extractAmountOrExpr(positive);

  if (amountStr !== null) {
    const explicitAmountCorrection = Boolean(entryKind)
      || isExpression
      || /^(?:是|不对|不是|错了|搞错了?|写错了?|认错了?|识别错了?|录错了?|记错了?|其实|应该|实际|一共|总共|合计|总计|金额|数目|价格|总价|上一笔|这笔|刚才是?|把金额|把这笔|改成|改为|换成|改回|更正|修改)/i.test(norm)
      || /(?:不是|不对|错了|录错|认错|识别错|改成|改为|改到|调成|更正为?|修改为?)/i.test(norm);
    if (!explicitAmountCorrection) return null;
    const strippedCheck = positive
      .replace(ARITH_EXPR_RE, ' ')
      .replace(/(?:\$|¥|￥|CAD|USD)?\s*\d[\d,.]*\s*(?:块|元|刀|dollars?|bucks)?/gi, ' ')
      .replace(/(不对|不是|错了|搞错了?|写错了?|认错了?|识别错了?|录错了?|记错了?|其实|应该|实际|一共|总共|合计|总计|金额|数目|价格|总价|刚[刚才]?|上一?[笔张条]|这[一笔张条]?|那[一笔张条]?|小票|收据|发票|票据|把|将|帮我|请|麻烦|是|改成|改为|改到|换成|换为|调成|转成|转为|改回|更正为?|修改为?|改|用|付的?|给的?|刷的?|备用现金|现金|信用卡|银行(?:账户|卡)?|借记卡|储蓄卡|支出|开销|费用|收入|收款|进账|营业收入|含税|不含税|未税|税前|免税|无税|零税|加上?|减去?|乘以?|除以?|的|了|吧|啊|吗|呢|[+\-*/×÷−()（）,，。.!！?？:：\s])/gi, '')
      .replace(/\b(?:switch|change|convert|to|as|income|expense|cash|bank|credit|debit|card|it'?s|is|was|this|total|amount|tax|free|no|plus)\b/gi, '')
      .trim();
    if (strippedCheck.length > 0) return null;
  }

  const payment = detectPaymentTarget(positive);
  let taxPatch = null;
  if (/(免税|无税|零税|没有税|不带税|tax[\s-]*free|no\s*tax)/i.test(positive)) {
    taxPatch = { taxRate: 0 };
  } else if (/(不含税|未税|税前|plus\s*tax|before\s*tax)/i.test(positive)) {
    taxPatch = { amountIsGross: false };
  } else if (/(含税|税后|tax\s*included)/i.test(positive)) {
    taxPatch = { amountIsGross: true };
  }

  return {
    kind: 'amend',
    explicit: true,
    mentionsReceipt,
    entryKind,
    payment,
    amountStr,
    isExpression,
    taxPatch,
    positiveText: positive,
  };
}

function getPendingJournalProposal() {
  try {
    const list = (tool('list_pending_proposals').proposals || [])
      .filter((p) => p.actionKind === 'post_journal' && (p.toolName === 'propose_expense' || p.toolName === 'propose_income_or_payment'))
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return list[0] || null;
  } catch {
    return null;
  }
}

function pickTargetPostedCard(bookId, mentionsReceipt = false) {
  const posted = getDirectEntries(bookId).filter((c) => c.status === 'posted');
  if (!posted.length) return null;
  if (mentionsReceipt) {
    const rcptHit = posted.find((c) => Boolean(c.driveFileId || c.receiptId));
    if (rcptHit) return rcptHit;
  }
  return posted[0];
}

function findRecentStandaloneTx(_bookId, mentionsReceipt = false) {
  try {
    const createdFloor = addDaysIso(today(), -7);
    const txFloor = addDaysIso(today(), -3);
    const txCeil = addDaysIso(today(), 1);
    const rows = tool('query_ledger', { scope: 'transactions', status: 'posted', limit: 200 }).items || [];
    const candidates = rows
      .filter((tx) => {
        const createdDay = String(tx.createdAt || '').slice(0, 10);
        const txDate = String(tx.date || '');
        const recent = (createdDay && createdDay >= createdFloor) || (txDate >= txFloor && txDate <= txCeil);
        return (tx.entryKind === 'expense' || tx.entryKind === 'income') && !tx.sourceDocId && recent;
      })
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')) || String(b.date || '').localeCompare(String(a.date || '')));
    if (!candidates.length) return null;
    if (mentionsReceipt) {
      const withRcpt = candidates.find((tx) => Boolean(tx.driveFileId));
      if (withRcpt) return withRcpt;
    }
    return candidates[0];
  } catch {
    return null;
  }
}

function clearComposerInput() {
  const input = $('wb-command-input');
  if (input) {
    input.value = '';
    autoGrow(input);
  }
  clearComposerDraft(wb.book);
}

function applyAmendToCardOrTx(card, txFallback, intent) {
  const bookId = card?.bookId || wb.book;
  const txId = card?.txId || txFallback?.id;
  const oldEntryKind = card?.entryKind || txFallback?.entryKind || 'expense';
  const targetEntryKind = intent.entryKind || oldEntryKind;
  const kindChanged = targetEntryKind !== oldEntryKind;
  const oldPayCode = card?.paymentAccountCode || txFallback?.accountCode || '1000';
  const oldCatCode = card?.accountCode || txFallback?.categoryCode || (oldEntryKind === 'income' ? '4000' : '9270');
  const oldTotalCents = Number(card?.totalCents ?? txFallback?.totalCents ?? 0);

  const categoryCode = intent.positiveText
    ? detectCategoryTarget(intent.positiveText, targetEntryKind, bookId)
    : null;

  let amountCents = null;
  if (intent.amountStr) {
    const ev = rpc('keypad.evaluate', { expression: intent.amountStr });
    if (ev?.valid && ev.cents > 0) amountCents = ev.cents;
  }

  if (!kindChanged && !intent.payment && !categoryCode && !amountCents && !intent.taxPatch) return false;

  const params = { bookId, txId };
  if (kindChanged) params.entryKind = targetEntryKind;
  if (intent.payment) params.paymentAccount = intent.payment;
  if (categoryCode) {
    if (targetEntryKind === 'income') params.revenueAccount = categoryCode;
    else params.expenseAccount = categoryCode;
  }
  if (amountCents) params.amountCents = amountCents;
  if (intent.taxPatch?.taxRate !== undefined) params.taxRate = intent.taxPatch.taxRate;
  if (intent.taxPatch?.amountIsGross !== undefined) params.amountIsGross = intent.taxPatch.amountIsGross;

  const rawOldMemo = card?.memo || txFallback?.memo || '';
  if (kindChanged && /^(?:小票支出|日常支出|支出|小票收入|营业收入|收入)$/.test(rawOldMemo.trim())) {
    params.memo = targetEntryKind === 'income' ? '小票收入' : '小票支出';
  }

  const res = rpc('ledger.amendStandaloneJournal', params);
  const book = getBookMeta();
  const driveFileId = res.driveFileId || card?.driveFileId || txFallback?.driveFileId || null;
  const receiptId = card?.receiptId || (isLocalReceiptId(driveFileId) ? extractLocalReceiptId(driveFileId) : '');
  const finalKind = res.entryKind || targetEntryKind;
  const memo = res.memo || card?.memo || txFallback?.memo || formatDirectMemo('', finalKind, txFallback?.contact || '');

  const updatedCard = card || {
    cardId: `de-${uid()}`,
    bookId,
    bookName: book?.name || wb.manifest?.book?.name || bookId,
    txId,
    entryKind: finalKind,
    colorRole: finalKind === 'income' ? 'income_green' : 'expense_red',
    status: 'posted',
    merchant: String(txFallback?.contact || '').trim(),
    taxRate: book?.defaultSalesTaxRate ?? 0,
    explicitTaxCents: null,
    amountIsGross: true,
    rawText: memo,
    voiding: false,
  };

  updatedCard.entryKind = finalKind;
  updatedCard.colorRole = finalKind === 'income' ? 'income_green' : 'expense_red';
  updatedCard.subtotalCents = res.subtotalCents;
  updatedCard.taxCents = res.taxCents;
  updatedCard.totalCents = res.totalCents;
  updatedCard.accountCode = res.accountCode || categoryCode || (kindChanged ? (finalKind === 'income' ? '4000' : '9270') : oldCatCode);
  updatedCard.paymentAccountCode = res.paymentAccountCode || oldPayCode;
  updatedCard.memo = memo;
  updatedCard.title = memo;
  updatedCard.date = res.date || card?.date || txFallback?.date || today();
  updatedCard.driveFileId = driveFileId;
  updatedCard.receiptId = receiptId;
  if (intent.taxPatch?.taxRate !== undefined) {
    updatedCard.taxRate = intent.taxPatch.taxRate;
    updatedCard.explicitTaxCents = null;
  }
  if (intent.taxPatch?.amountIsGross !== undefined) {
    updatedCard.amountIsGross = intent.taxPatch.amountIsGross;
  }

  pushDirectCard(updatedCard);

  const changes = [];
  if (kindChanged) {
    changes.push(finalKind === 'income' ? '从支出改为收入' : '从收入改为支出');
  }
  if (updatedCard.paymentAccountCode !== oldPayCode || intent.payment) {
    changes.push(`${finalKind === 'income' ? '收款账户' : '付款'}改为「${acctName(updatedCard.paymentAccountCode)}」`);
  }
  if ((updatedCard.accountCode !== oldCatCode && !kindChanged) || categoryCode) {
    changes.push(`分类改为「${acctName(updatedCard.accountCode)}」`);
  }
  if (amountCents && updatedCard.totalCents !== oldTotalCents) {
    changes.push(intent.isExpression
      ? `金额按 ${intent.amountStr} 改为 ${fmt(updatedCard.totalCents)}`
      : `金额改为 ${fmt(updatedCard.totalCents)}`);
  }
  if (intent.taxPatch) {
    changes.push(intent.taxPatch.taxRate === 0 ? '设为免税' : (intent.taxPatch.amountIsGross ? '按含税重算' : '按税前另加税重算'));
  }

  const plainMsg = `已把「${updatedCard.memo}」（${fmt(updatedCard.totalCents)}）${changes.join('，') || '更新'} ✓`;
  appendChatExchange({
    bookId,
    userText: intent.rawText || '',
    aiText: plainMsg,
    kind: 'followup_reply',
    cardId: updatedCard.cardId,
    txId: updatedCard.txId,
    turnMeta: { mode: 'amend_last_entry', summary: `${updatedCard.memo} ${changes.join(' ')}` },
  });

  persist();
  clearComposerInput();
  switchTab('colleague');
  wb.onRenderAll?.();
  wb.onBibiCelebrate?.('已改好 ✓');
  toast(esc(plainMsg), 'ok');
  recordAiTurn(intent.rawText || '', 'amend_last_entry', `${updatedCard.memo} ${changes.join(' ')}`);

  const merchant = (updatedCard.merchant || '').trim();
  const changedCat = updatedCard.accountCode !== oldCatCode;
  const changedPay = updatedCard.paymentAccountCode !== oldPayCode;
  if (finalKind === 'expense' && merchant && (changedCat || changedPay)) {
    wb.onLearnMerchant?.(
      merchant,
      updatedCard.accountCode,
      acctName(updatedCard.accountCode),
      changedPay ? updatedCard.paymentAccountCode : undefined,
    );
  }
  return true;
}

function applyAmendToPendingProposal(prop, intent) {
  const pl = prop.payload || {};
  const oldInc = pl.entryKind === 'income' || prop.toolName === 'propose_income_or_payment';
  const targetInc = intent.entryKind ? intent.entryKind === 'income' : oldInc;
  const kindChanged = targetInc !== oldInc;
  const categoryCode = intent.positiveText
    ? detectCategoryTarget(intent.positiveText, targetInc ? 'income' : 'expense', wb.book)
    : null;

  let amountCents = Number(pl.amountCents || prop.totalCents || 0);
  let amountStr = centsToArg(amountCents);
  let amountUpdated = false;
  if (intent.amountStr) {
    const ev = rpc('keypad.evaluate', { expression: intent.amountStr });
    if (ev?.valid && ev.cents > 0) {
      amountCents = ev.cents;
      amountStr = centsToArg(ev.cents);
      amountUpdated = true;
    }
  }

  if (!kindChanged && !intent.payment && !categoryCode && !amountUpdated && !intent.taxPatch) return false;

  const partyName = pl.merchant || pl.customer || '';
  const nextMemo = kindChanged && /^(?:小票支出|日常支出|支出|小票收入|营业收入|收入)$/.test(String(pl.memo || '').trim())
    ? (targetInc ? (partyName ? `收款 · ${partyName}` : '小票收入') : (partyName || '小票支出'))
    : (pl.memo || undefined);

  const nextArgs = {
    idempotency_key: uid(),
    amount: amountStr,
    date: pl.date || today(),
    amount_is_gross: intent.taxPatch?.amountIsGross !== undefined ? intent.taxPatch.amountIsGross : (pl.amountIsGross !== false),
    memo: nextMemo,
    drive_file_id: pl.driveFileId || undefined,
    book_kind: pl.bookKind || undefined,
    source_ref: prop.sourceRef || pl.memo || '',
    reasoning: `按你的补充「${intent.rawText}」更新待确认卡片`,
  };

  if (intent.taxPatch?.taxRate !== undefined) nextArgs.tax_rate = intent.taxPatch.taxRate;
  else if (pl.taxRate !== undefined && pl.taxRate !== null) nextArgs.tax_rate = pl.taxRate;
  else if (!amountUpdated && !kindChanged && pl.explicitTaxCents !== undefined && pl.explicitTaxCents !== null) {
    nextArgs.explicit_tax_cents = pl.explicitTaxCents;
  }

  const keepPay = intent.payment || pl.depositAccount || pl.paymentAccount || '1000';
  if (targetInc) {
    nextArgs.treat_as_new_income = true;
    if (partyName) nextArgs.customer = partyName;
    nextArgs.revenue_account = categoryCode || (kindChanged ? '4000' : (pl.revenueAccount || '4000'));
    nextArgs.deposit_account = keepPay;
  } else {
    if (partyName) nextArgs.merchant = partyName;
    nextArgs.expense_account = categoryCode || (kindChanged ? '9270' : (pl.expenseAccount || '9270'));
    nextArgs.payment_account = keepPay;
  }

  tool('resolve_proposal', { proposal_id: prop.proposalId, decision: 'reject' });
  const staged = tool(targetInc ? 'propose_income_or_payment' : 'propose_expense', nextArgs);

  const parts = [];
  if (kindChanged) parts.push(targetInc ? '改为收入' : '改为支出');
  if (amountUpdated) parts.push(intent.isExpression ? `金额按 ${intent.amountStr} 改为 ${fmt(amountCents)}` : `金额改为 ${fmt(amountCents)}`);
  if (intent.payment) parts.push(`账户改为「${intent.payment === 'cash' ? '现金' : intent.payment === 'credit_card' ? '信用卡' : '支票账户'}」`);
  if (categoryCode) parts.push(`分类改为「${acctName(categoryCode)}」`);
  if (intent.taxPatch) parts.push(intent.taxPatch.taxRate === 0 ? '设为免税' : (intent.taxPatch.amountIsGross ? '按含税重算' : '按税前另加税重算'));

  const replyMsg = `已把下方待确认卡片「${prop.title}」${parts.join('，') || '更新'}，核对无误点「确认入账」即可 ✓`;
  appendChatExchange({
    bookId: wb.book,
    userText: intent.rawText || '',
    aiText: replyMsg,
    kind: 'proposal_staged',
    proposalId: staged?.proposalId || null,
    turnMeta: { mode: 'amend_pending_proposal', summary: nextArgs.reasoning },
  });
  persist();
  clearComposerInput();
  switchTab('colleague');
  wb.onRenderAll?.();
  recordAiTurn(intent.rawText || '', 'amend_pending_proposal', nextArgs.reasoning);
  toast(esc(replyMsg), 'ok');
  return true;
}

function tryPostPendingReceiptWithFollowUp(intent) {
  if (!wb.receipt || !intent.amountStr) return false;
  const ev = rpc('keypad.evaluate', { expression: intent.amountStr });
  if (!ev?.valid || ev.cents <= 0) return false;
  const isInc = intent.entryKind === 'income';
  const amountStr = centsToArg(ev.cents);
  const args = {
    amount: amountStr,
    date: today(),
    source_ref: `小票补录：${intent.rawText}`,
  };
  if (isInc) {
    args.treat_as_new_income = true;
    args.memo = '小票收入';
    if (intent.payment) args.deposit_account = intent.payment;
  } else {
    args.memo = '小票支出';
    if (intent.payment) args.payment_account = intent.payment;
  }
  if (intent.taxPatch?.taxRate !== undefined) args.tax_rate = intent.taxPatch.taxRate;
  if (intent.taxPatch?.amountIsGross !== undefined) args.amount_is_gross = intent.taxPatch.amountIsGross;
  const res = tryDirectPostParsed(
    { tool: isInc ? 'propose_income_or_payment' : 'propose_expense', args, summary: `${isInc ? '收入' : '支出'} ${amountStr}` },
    intent.rawText,
    { source: 'l0_single' },
  );
  if (res.mode !== 'error') {
    clearComposerInput();
    switchTab('colleague');
    return true;
  }
  return false;
}

/**
 * Intercepts follow-up corrections ("是现金", "把银行改成现金", "收据是现金", "算餐饮", "金额改成 38", "撤销刚才那笔")
 * against the newest DirectEntryCard, pending proposal, or recent standalone ledger entry.
 */
export function tryHandleEntryFollowUp(rawText) {
  const intent = parseFollowUpIntent(rawText);
  if (!intent) return false;
  intent.rawText = String(rawText || '').trim();

  const activeCard = pickTargetPostedCard(wb.book, intent.mentionsReceipt);
  const pendingProp = getPendingJournalProposal();

  const preferPending = Boolean(pendingProp) && (
    !activeCard
    || (pendingProp.createdAt && activeCard.createdAt && String(pendingProp.createdAt) > String(activeCard.createdAt))
    || (intent.mentionsReceipt && Boolean(pendingProp.payload?.driveFileId) && !activeCard.driveFileId && !activeCard.receiptId)
  );

  const recentTx = (!activeCard && !pendingProp && intent.explicit)
    ? findRecentStandaloneTx(wb.book, intent.mentionsReceipt)
    : null;

  if (!activeCard && !pendingProp && !recentTx) {
    if (intent.kind === 'amend' && wb.receipt && intent.amountStr) {
      return tryPostPendingReceiptWithFollowUp(intent);
    }
    if (intent.explicit && (intent.payment || intent.entryKind || intent.kind === 'void')) {
      const msg = '没找到最近刚记的独立收支记录；你可以直接发「店名 金额 现金」或「收到 客户 金额」来新记一笔。';
      appendChatExchange({ bookId: wb.book, userText: intent.rawText, aiText: msg, kind: 'system_reply' });
      clearComposerInput();
      wb.onRenderAll?.();
      toast(msg, 'info');
      return true;
    }
    return false;
  }

  try {
    if (intent.kind === 'void') {
      if (preferPending && pendingProp) {
        tool('resolve_proposal', { proposal_id: pendingProp.proposalId, decision: 'reject' });
        appendChatExchange({ bookId: wb.book, userText: intent.rawText, aiText: `已取消待确认卡片「${pendingProp.title}」 ✓`, kind: 'followup_reply' });
        persist();
        clearComposerInput();
        wb.onRenderAll?.();
        toast('已取消这张待确认卡片 ✓', 'ok');
        return true;
      }
      const txId = activeCard?.txId || recentTx?.id;
      if (txId) {
        rpc('ledger.voidJournal', { bookId: wb.book, txId, standaloneOnly: true });
        if (activeCard) {
          activeCard.status = 'voided';
          persistDirectEntries(wb.book);
        }
        appendChatExchange({
          bookId: wb.book,
          userText: intent.rawText,
          aiText: '已撤销刚才那笔入账，账本余额已回退 ✓',
          kind: 'followup_reply',
          cardId: activeCard?.cardId || null,
          txId,
          turnMeta: { mode: 'void_last_entry', summary: '撤销刚才入账' },
        });
        persist();
        clearComposerInput();
        switchTab('colleague');
        wb.onRenderAll?.();
        toast('已撤销刚才那笔入账，账本余额已回退 ✓', 'ok');
        return true;
      }
      if (pendingProp) {
        tool('resolve_proposal', { proposal_id: pendingProp.proposalId, decision: 'reject' });
        appendChatExchange({ bookId: wb.book, userText: intent.rawText, aiText: `已取消待确认卡片「${pendingProp.title}」 ✓`, kind: 'followup_reply' });
        persist();
        clearComposerInput();
        wb.onRenderAll?.();
        toast('已取消这张待确认卡片 ✓', 'ok');
        return true;
      }
      return false;
    }

    if (preferPending && pendingProp) return applyAmendToPendingProposal(pendingProp, intent);
    if (activeCard || recentTx) return applyAmendToCardOrTx(activeCard, recentTx, intent);
    if (pendingProp) return applyAmendToPendingProposal(pendingProp, intent);
    return false;
  } catch (e) {
    toast(explain(e), 'error');
    return true;
  }
}
