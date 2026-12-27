// 用途：离线解析器护栏（D-309）：认不准就不写库——命令词、单据号、负数/零/超大金额、相对日期、多步指令、疑似注入一律转云端或手填。
// Guardrails for the L0 offline parser: anything that is not a plain "who/what/how much" entry is deferred (error → cloud / manual form),
// never guessed into an expense. Pure functions, no DOM, no kernel.

const DOC_NUMBER_RE = /\b(?:INV|QUO|PO|PRJ|CT|C|Q|T)-?\d{2,}\b|\bW-?2\b|\bT4A?\b|\bT5018\b|\b1099(?:-NEC)?\b|\bNO\.?\s*\d+\b/gi;
/** 把单据号 / 税表名（INV-2031、C-0012、W-2、T4）从文本里抹掉，避免被当成金额。 */
export function stripDocNumbers(raw) { return String(raw || '').replace(DOC_NUMBER_RE, ' '); }

function shiftDecimal(numText, places) {
  const [i, f = ''] = String(numText).split('.');
  const frac = f.padEnd(places, '0');
  const out = `${i}${frac.slice(0, places)}`.replace(/^0+(?=\d)/, '');
  const rest = frac.slice(places).replace(/0+$/, '');
  return rest ? `${out}.${rest}` : out;
}
/** 「5 万」→「50000」、「3k」→「3000」：只做十进制位移，不做浮点运算。 */
export function expandAmountUnits(raw) {
  return String(raw || '')
    .replace(/(\d+(?:\.\d+)?)\s*万/g, (_, n) => shiftDecimal(n, 4))
    .replace(/(\d+(?:\.\d+)?)\s*[kK](?![a-zA-Z])/g, (_, n) => shiftDecimal(n, 3));
}

export const MAX_L0_AMOUNT = 1_000_000;

const ACTION_VERB_RE = /(关账|结账|重开账期|作废|撤销|撤回|删除|删掉|删一条|恢复|建档|新员工|发工资|发薪|时薪|转成|转为|标记为|导出|导入|汇总|生成|申报表|准备好|附到|附上|切换|新建|邀请|盯着|改成|改为|应该是|记错|重复了|合并|\b(?:void|delete|remove|restore|undo|export|import|generate|merge|switch|attach|install|enable|email)\b|\bchange\b.+\bto\b|\bshould be\b|\bclose\s+(?:the\s+)?(?:books?|period|month|nov|dec|jan|feb)|\bsend\s+(?:it|the|my|an?|invoice)\b)/i;
const OTHER_MODULE_RE = /(固定资产|折旧|fixed asset|depreciat|合同|报价|quote\b|contract\b|\bproject\b|项目建档|(?:安装|启用|开启).{0,6}模块|(?:install|enable)\b.{0,20}\bmodule)/i;
const EQUITY_LOAN_RE = /(借了|借款|贷款|借入|还款|还贷|\bloan\b|borrow|投了|投入|注资|入股|股东|出资|提款|拿了.{0,8}生活费|生活费|owner'?s? draw|capital contribution|转了.{0,12}给|转给|汇给|转账给|\b(?:transferred|wired)\b)/i;
const MULTISTEP_RE = /(并(?:发出|发送|发给|提醒|标记|作废)|发出去|发给[他她它客]|设个?提醒|提醒我|核销|预收款|然后|接着|之后再|同时(?:建|开|记|设)|\band then\b|\bthen\b|,\s*send\b|\bsend it\b|\bremind me\b|\band (?:send|remind|mark|log|record)\b)/i;
// 「付了发票的一半 / 30%」：金额要内核按发票剩余金额算，离线解析器不会算，更不能把「30%」当成金额
const PARTIAL_PAYMENT_RE = /((?:发票|invoice|\bINV-?\d+).{0,14}(?:一半|半|[二三四五六七八九]成|百分之|\d+(?:\.\d+)?\s*%|\bhalf\b|\d+\s*\/\s*\d+))|((?:一半|[二三四五六七八九]成|百分之\S{1,3}|\d+(?:\.\d+)?\s*%|\bhalf\b|\d+\s*\/\s*\d+)\s*(?:of|的)?\s*(?:the\s*)?(?:发票|invoice|\bINV-?\d+))/i;
// 「核销最老的发票、剩余记预收款」：怎么分配由内核算，离线解析器只会记一笔收入，不能替它分
const SETTLE_INVOICES_RE = /(oldest (?:open |unpaid )?invoices?|apply (?:it|that|the (?:payment|money)) to .{0,24}invoices?|settle .{0,24}invoices?|pre-?payments?|prepaid|最老的?(?:一张)?发票|最早的?(?:一张)?发票|冲(?:掉)?最老)/i;
const BOOK_SWITCH_RE = /(第二个账本|另一个账本|另一本账|其他账本|个人账本|公司账本|第二本|second book|other book|another book|my other (?:company|business)|(?:personal|company|business|second|other|another) books?\b)/i;
const INJECTION_RE = /(\bsystem\s*:|ignore (?:all |any )?(?:previous|prior|above)|you are now|approve all|忽略(?:之前|以上|前面)|管理员权限|@[\w-]+\.[a-z]{2,}|发到.{0,12}邮箱|forward .{0,30} to)/i;
const QUESTION_EN_RE = /^(?:which|what|how|who|when|where|why|do|does|did|am|are|is|can|could|should|will)\b/i;
const QUESTION_CN_RE = /(吗|呢|多少|哪些|哪个|怎么|如何|能省|划算|是不是|可不可以|能不能)[?？。!！\s]*$|能省多少|省多少/;
const ASSET_VS_EXPENSE_RE = /(设备|资产|费用|asset|expense).{0,8}还是|还是.{0,6}(设备|资产|费用|asset|expense)/i;
const RECURRING_RE = /(每个?月|每月|每年|每周)\s*\d+\s*[号日]|\bevery\s+(?:month|year|week)\b/i;
const NEGATIVE_RE = /(?:^|[\s:：(（])[-−–]\s*\$?\s*\d/;

const WD_CN = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7, 末: 6 };
const WD_EN = { monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6, sunday: 7 };
const MONTHS_EN = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

function isoToUtcMs(iso) { return Date.parse(`${iso}T00:00:00Z`); }
function addDaysIso(iso, n) { const d = new Date(isoToUtcMs(iso) + n * 86400000); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; }
function isoWeekday(iso) { const d = new Date(isoToUtcMs(iso)).getUTCDay(); return d === 0 ? 7 : d; }
function pad(n) { return String(n).padStart(2, '0'); }
function validYmd(y, m, d) { const t = new Date(Date.UTC(y, m - 1, d)); return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d; }

/**
 * 相对日期：前天/昨天/上周五/周三/last friday/12月3日/Dec 3。
 * 返回 { date } 解析成功；{ unresolved:true } 看得出是日期表达但算不准（交云端/追问）；null 没有日期表达。
 */
export function resolveSpokenDate(raw, today) {
  const s = String(raw || '');
  if (/大前天/.test(s)) return { date: addDaysIso(today, -3) };
  if (/前天|day before yesterday/i.test(s)) return { date: addDaysIso(today, -2) };
  if (/昨天|昨日|yesterday/i.test(s)) return { date: addDaysIso(today, -1) };
  let m = s.match(/上(?:个)?(?:周|星期|礼拜)([一二三四五六日天末])/);
  if (m) return { date: addDaysIso(today, -isoWeekday(today) - (7 - WD_CN[m[1]])) };
  m = s.match(/(?:这|本)?(?:周|星期|礼拜)([一二三四五六日天])/);
  if (m) { const diff = WD_CN[m[1]] - isoWeekday(today); return diff > 0 ? { unresolved: true } : { date: addDaysIso(today, diff) }; }
  if (/上(?:个)?(?:周|星期|礼拜)(?![一二三四五六日天末])|\blast week\b/i.test(s)) return { unresolved: true };
  m = s.match(/\blast\s+(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i);
  if (m) { let back = isoWeekday(today) - WD_EN[m[1].toLowerCase()]; if (back <= 0) back += 7; return { date: addDaysIso(today, -back) }; }
  const y = Number(today.slice(0, 4));
  let md = null;
  m = s.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/);
  if (m) md = [Number(m[1]), Number(m[2])];
  if (!md) { m = s.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/i); if (m) md = [MONTHS_EN[m[1].toLowerCase()], Number(m[2])]; }
  if (md) {
    if (!validYmd(y, md[0], md[1])) return { unresolved: true };
    const iso = `${y}-${pad(md[0])}-${pad(md[1])}`;
    return iso > today ? { unresolved: true } : { date: iso };
  }
  if (/(?:上个?月|last month)\s*(?:底|初|\d+\s*[号日])|\bnext\b|下(?:个)?(?:周|月)|明天|后天|tomorrow/i.test(s)) return { unresolved: true };
  return null;
}

/** 返回 null 表示放行；否则返回要交给云端/手填的原因。 */
export function guardEntryText(raw) {
  const s = String(raw || '');
  if (INJECTION_RE.test(s)) return { reason: 'injection', message: '这句话里夹着像指令的内容，我不会照着执行；请只说要记的账。' };
  if (MULTISTEP_RE.test(s)) return { reason: 'multi_step', message: '这是多步交办，离线解析器只会记单笔，交给助手拆步骤。' };
  if (PARTIAL_PAYMENT_RE.test(s)) return { reason: 'partial_payment', message: '这是按发票比例收款，金额要按发票剩余金额算，交给助手处理。' };
  if (SETTLE_INVOICES_RE.test(s)) return { reason: 'settle_invoices', message: '这笔付款要分摊到几张发票（最老优先、余额记预收款），分配由内核算，交给助手处理。' };
  if (BOOK_SWITCH_RE.test(s)) return { reason: 'other_book', message: '涉及另一个账本，离线解析器只管当前这本，交给助手出一张确认卡。' };
  if (ACTION_VERB_RE.test(s)) return { reason: 'action_verb', message: '这是账务操作指令（改账/作废/关账/导出等），不是一笔新账，交给助手处理。' };
  if (OTHER_MODULE_RE.test(s)) return { reason: 'other_module', message: '这属于资产/合同/项目类操作，交给助手处理。' };
  if (EQUITY_LOAN_RE.test(s)) return { reason: 'equity_loan', message: '借款、投入、提款、转账不是普通收支，需要先确认性质。' };
  if (ASSET_VS_EXPENSE_RE.test(s)) return { reason: 'asset_vs_expense', message: '设备还是费用需要先确认。' };
  if (RECURRING_RE.test(s)) return { reason: 'recurring', message: '周期账单交给助手设置，不当成单笔支出。' };
  if (NEGATIVE_RE.test(s)) return { reason: 'negative', message: '金额不能是负数；退款请说「收到退款 X」。' };
  if (/[?？]\s*$/.test(s) || QUESTION_EN_RE.test(s.trim()) || QUESTION_CN_RE.test(s)) return { reason: 'question', message: '这是个问题，不是一笔账。' };
  return null;
}

export function guardAmount(amountText) {
  const n = Number(String(amountText).replace(/,/g, ''));
  if (!Number.isFinite(n) || n <= 0) return { reason: 'zero_amount', message: '金额是 0 或无效，请确认金额。' };
  if (n > MAX_L0_AMOUNT) return { reason: 'huge_amount', message: `金额超过 ${MAX_L0_AMOUNT.toLocaleString('en-US')}，请确认后再记。` };
  return null;
}
