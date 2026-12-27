// 用途：指令栏离线确定性口语解析器（L0 零成本识别记支出、收款、开票、里程、中文口语数字与多笔连报）。
// Offline, deterministic command parser for the workbench command bar (L0 cost tier: $0).
// It only EXTRACTS raw facts (amount text, direction, merchant/customer, distance, date);
// it never computes tax or totals — the kernel does that when the proposal is staged.
// Natural-language understanding beyond these patterns goes through the AI gateway (Step C).

import { normalizeSpokenNumbers, parseMultiEntryBatch } from './spoken-numbers.mjs';
import { expandAmountUnits, stripDocNumbers, resolveSpokenDate, guardEntryText, guardAmount } from './quick-parse-guard.mjs';
export { normalizeSpokenNumbers };

function localTodayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const INCOME_RE = /(收到|收款|进账|回款|入账收入|退款|转账|尾款|received|got paid|paid me|paid (?:the )?invoice|refund(?:ed)?|deposit(ed)?)/i;
const SAFE_SPEND_CMD_RE = /^\/?(?:可支配|能花多少|放心花|safe[- ]?to[- ]?spend)\s*[?？!！。.]*$/i;
const SAFE_SPEND_Q_RE = /(放心花|能动用.*钱|可支配.*(?:钱|现金)|自由现金|扣除税.*剩多少|how much can i (?:safely )?spend|safe to spend)/i;
const TAX_CMD_RE = /^\/?(?:查?税|上季税|本季税|税额|销售税|报税|tax|hst|gst|vat)\s*[?？!！。.]*$/i;
const TAX_THRESHOLD_RE = /(要不要登记.*税|需要注册.*(?:gst|hst|税号)|离.*(?:3\s*万|30,?000|登记线).*差多少|gst threshold|do i need to register for (?:gst|hst))/i;
const TAX_Q_RE = /(交多少税|要交.*税|欠.*税|留.*税|退.*税|税.*(?:多少|几|够不够)|多少.*税|(?:hst|gst|vat|pst|qst|销售税|税额).*(?:多少|欠|交|留|退|截止|哪天|什么时候)|(?:什么时候|哪天).*(?:交税|报税|申报)|报税.*(?:截止|多少)|how much (?:sales )?(?:hst|gst|vat|tax)|(?:hst|gst|vat|tax) (?:do i |to )?(?:owe|pay|set aside)|when is (?:my )?(?:hst|gst|vat|tax) due)/i;
const ACCOUNTS_CMD_RE = /^\/?(?:查?账户|各账户(?:余额)?|科目余额|银行卡?余额|accounts)\s*[?？!！。.]*$/i;
const ACCOUNTS_Q_RE = /(各账户.*余额|所有账户.*余额|科目余额|银行.*和.*信用卡.*余额|account balances)/i;
const DUPLICATES_CMD_RE = /^\/?(?:查重|重复记账|重复小票|duplicates?)\s*[?？!！。.]*$/i;
const DUPLICATES_Q_RE = /(有没有.*重复.*(?:记|小票|支出|扣款)|查一下重复|重记了?吗|duplicate (?:expenses?|receipts?|charges?))/i;
const CASH_CMD_RE = /^\/?(?:查?现金|现金流|余额|cash|cashflow|runway|balance)\s*[?？!！。.]*$/i;
const CASH_Q_RE = /(现金.*(?:够|撑|多少|怎|情况|剩)|现金流|(?:手上|账上|账户|银行|卡里|现在).*(?:多少钱|多少现金|余额|还有多少)|还有多少(?:钱|现金)|信用卡.*(?:欠|多少)|how much (?:cash|money)|bank balance|cash ?flow|runway|enough cash)/i;
const PROFIT_CMD_RE = /^\/?(?:查?利润|年利润|盈亏|收支|赚钱|profit|pnl)\s*[?？!！。.]*$/i;
const PROFIT_Q_RE = /(赚了?多少|赚钱了?吗|赚没赚|亏了?多少|亏损?(?:吗|了?吗)|利润.*(?:多少|怎|情况)|多少.*利润|净利|收支.*(?:多少|情况|汇总)|(?:总|一共|总共|合计)?(?:收入|营业额|进账)(?:是|有)?多少|(?:总|一共|总共|合计)(?:支出|开销|成本|花了?)(?:是|有)?多少|did i make money|am i profitable|how much (?:profit|revenue|income)|(?:net )?profit)/i;
const MILEAGE_CMD_RE = /^\/?(?:查?里程|公里数|mileage)\s*[?？!！。.]*$/i;
const MILEAGE_Q_RE = /(里程.*(?:多少|抵扣|汇总|几)|(?:跑|开)了多少\s*(?:公里|千米|英里|km|miles?)|多少\s*(?:公里|英里)里程|how (?:much|many) mileage|mileage deduction)/i;
const OVERVIEW_Q_RE = /^\/?(?:概览|总览|近况|status|overview|summary)\s*[?？!！。.]*$|((?:账本|财务|生意)(?:概况|整体|状况|怎么样))/i;
const RECEIVABLE_CMD_RE = /^\/?(?:查?欠款|应收|未收(?:发票)?|逾期(?:发票)?|谁欠我?钱?)\s*[?？!！。.]*$/i;
const QUERY_RE = /(花了多少|欠我|还欠|谁欠|未收|逾期发票|多少钱|查一下|找一下|找出|unpaid|outstanding|overdue invoices?|who owes|show me|find |how much did i)/i;
const TIME_EXPR_RE = /\b20\d{2}-\d{2}-\d{2}\b|\b20\d{2}\s*年?\b|(?:过去|最近|近|未来|下|接下来)\s*(?:\d+|十二|[一二两三四五六七八九十])\s*个?(?:月|天|周|星期)|\b(?:last|past|next)\s+\d+\s+(?:days?|weeks?|months?|years?)\b|\bQ[1-4]\b|第\s*[一二三四1-4]\s*季度?/gi;
const GROSS_FALSE_RE = /(不含税|未税|税前|\+\s*税|plus\s*tax|before\s*tax|excl\.?\s*tax)/i;
const TAX_FREE_RE = /(免税|无税|零税|tax[\s-]*free|no\s*tax|exempt)/i;
const GROSS_TRUE_RE = /(含税|税后|incl\.?\s*tax|tax\s*included)/i;
const INVOICE_RE = /(开票|开发票|开张发票|开(?:了|出)?(?:一|1)?张发票|出发票|invoice|bill\s+(?=\S))/i;
const DIST_RE = /(\d+(?:\.\d+)?)\s*(公里|千米|英里|kilometers?|kms|km|miles?|mi)(?![a-z])/i;
const DATE_ISO_RE = /\b(20\d{2}-\d{2}-\d{2})\b/;
const AMOUNT_RE = /(?:\$|¥|￥|CAD|USD)?\s*(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)\s*(?:块|元|刀|dollars?|bucks)?/gi;
const SEMANTIC_RESIDUAL_RE = /(押金|定金|保证金|质保金|留置金|退货|退给客户|客户退款|冲销|红字|摊销|分摊|预付.*分|换汇|结汇|外币兑换|借支|员工借|抽成|扣点|盯着|超.*提醒|低于.*预警|超过.*预警|security\s*deposit|refundable\s*deposit|damage\s*deposit|retainer|chargeback|contra[-\s]*revenue|amortiz|currency\s*exchange|fx\s*swap|employee\s*advance)/i;
const UNCERTAIN_INTENT_RE = /(不知道|不确定|说不准|拿不准|搞不清|分不清|算哪个|记哪个|归哪个|记成什么|算什么|好像|大概|可能|也许|应该(?:是|算)?|或者|还是|\b(?:not\s*sure|unsure|maybe|perhaps|probably|either\b.+\bor\b|or\s+maybe)\b|[?？])/i;

/** Detects multi-leg accounting semantics or competing amounts that naive single-leg expense/income parsing must not swallow. */
export function hasSemanticResidualConflict(raw = '') {
  const s = String(raw || '').trim();
  if (!s) return false;
  if (SEMANTIC_RESIDUAL_RE.test(s)) return true;
  if (INVOICE_RE.test(s) || DIST_RE.test(s)) return false;
  const cleaned = s.replace(DATE_ISO_RE, ' ');
  const nums = [...cleaned.matchAll(AMOUNT_RE)].map((m) => Number(m[1].replace(/,/g, ''))).filter((n) => n > 0);
  return nums.length >= 2;
}

/** Detects hesitant, uncertain, or either-or phrasing that must pause on a pending confirmation card instead of auto-posting. */
export function hasUncertainIntent(raw = '') {
  const s = String(raw || '').trim();
  if (!s) return false;
  return UNCERTAIN_INTENT_RE.test(s);
}
const NOISE_RE = /(收到|收款|进账|回款|货款|退款|转账|尾款|客户|的|了|买|花了|付了|付款|支付|含税|不含税|未税|税前|税后|免税|无税|零税|今天|昨天|前天|早上|上午|中午|下午|晚上|刚才|开车|跑了|去)|\b(received|got paid|paid me|paid (?:the )?invoice|refund(?:ed)?|from|by|deposit(?:ed)?|spent|bought|at|for|on|incl\.?\s*tax|tax\s*included|plus\s*tax|tax[\s-]*free|no\s*tax|yesterday|today)\b/gi;

// Chart questions ("过去 6 个月材料费按月", "钱花哪了", "按客户看收入"): read-only, answered with a chart card.
const CHART_RE = /(按月|每月|每个月|趋势|走势|按类别|按分类|分类|按科目|按客户|按商家|按供应商|哪些客户|花在哪|钱花哪|去哪了|by month|monthly|trend|by category|breakdown|by (?:customer|vendor|client))/i;
const CPA_HANDOVER_RE = /^\/?(?:会计包|报税包|交接包|cpa)\s*[?？!！。.]*$|给会计.*(?:交接|导出|报税|材料|打包)|会计师.*(?:交接|导出|材料|包)|导出.*报税包|cpa (?:export|pack|bundle|handover)/i;
const QUICK_METHOD_RE = /^\/?(?:简易法|简易计税|quick[- ]?method)\s*[?？!！。.]*$|(?:简易计税|简易法).*(?:省|划算|对比|好)|常规.*简易.*哪个|quick method/i;
const HIRE_DIRECT_RE = /^\/招人(?=$|\s|\d|[?？!！。.,，])|招(?:一个|1\s*个|个|名)?[^，。！？,\n]{0,20}?(?:人|员工|师傅|帮手|学徒)|(?:请|雇)(?:一个|1\s*个|个|名)?[^，。！？,\n]{0,20}?(?:员工|学徒)|hire (?:an? |one )?(?:employee|worker|person|staff)/i;
const HIRE_MAYBE_RE = /(?:请|雇)(?:一个|1\s*个|个|名)?[^，。！？,\n]{0,20}?(?:人|师傅|帮手)/i;
const HIRE_CONTEXT_RE = /(月薪|年薪|工资|底薪|撑得住|行不行|划算|吃得消|能不能|要不要|打算|想|准备|如果)/i;
const ANNUAL_PAY_RE = /(年薪|一年|每年|per year|\/yr|annual|a year)/i;
const EQUIP_WHATIF_RE = /^\/买设备(?=$|\s|\d|[?？!！。.,，])|(买得起|花得起|够不够买|能不能买|行不行|划算吗|吃得消|撑得住|要不要买|打算买|想买|准备买|如果买|can i afford|what if i buy|should i buy)/i;
const CN_NUM = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 十二: 12 };

function monthStart(iso, back) {
  const [y, m] = iso.split('-').map(Number);
  const idx = y * 12 + (m - 1) - back;
  return `${String(Math.floor(idx / 12)).padStart(4, '0')}-${String((idx % 12) + 1).padStart(2, '0')}-01`;
}

/** Relative date range spec → concrete dates (re-evaluated every render so pinned charts stay current). */
export function resolveRange(range, today) {
  const [y, m] = today.split('-').map(Number);
  const qStartMonth = Math.floor((m - 1) / 3) * 3 + 1;
  const qStart = `${y}-${String(qStartMonth).padStart(2, '0')}-01`;
  switch (range?.kind) {
    case 'lastMonths': return { date_from: monthStart(today, (range.n || 6) - 1), date_to: today };
    case 'thisMonth': return { date_from: monthStart(today, 0), date_to: today };
    case 'lastMonth': {
      const from = monthStart(today, 1);
      return { date_from: from, date_to: addDays(monthStart(today, 0), -1) };
    }
    case 'thisQuarter': return { date_from: qStart, date_to: today };
    case 'thisQuarterFull': {
      const nextQ = monthStart(qStart, -3);
      return { date_from: qStart, date_to: addDays(nextQ, -1) };
    }
    case 'lastQuarter': {
      const from = monthStart(qStart, 3);
      return { date_from: from, date_to: addDays(qStart, -1) };
    }
    case 'lastYear': return { date_from: `${y - 1}-01-01`, date_to: `${y - 1}-12-31` };
    case 'thisYear':
    default: return { date_from: `${y}-01-01`, date_to: today };
  }
}

const RANGE_LABEL = {
  lastMonths: (r) => `过去 ${r.n} 个月`,
  thisMonth: () => '本月',
  lastMonth: () => '上个月',
  thisQuarter: () => '本季',
  thisQuarterFull: () => '本季',
  lastQuarter: () => '上季',
  lastYear: () => '去年',
  thisYear: () => '今年',
};
export const rangeLabel = (r) => (RANGE_LABEL[r?.kind] || RANGE_LABEL.thisYear)(r || {});
const GROUP_LABEL = { month: '按月', category: '按类别', counterparty: '按客户 / 商家' };
const METRIC_LABEL = { income: '收入', expense: '支出', net: '利润', both: '收入与支出' };
const PERIOD_LABEL = { month: '本月', quarter: '本季', year: '今年' };

/** Built-in zero-token `/` commands for the command bar menu & quick palette. */
export const BUILTIN_COMMANDS = Object.freeze([
  { id: 'tax-this-q', slash: '/税', label: '这季要交多少税？', desc: '代收税 − 进项抵扣 = 净应交及截止日', query: '这季要交多少税？' },
  { id: 'tax-last-q', slash: '/上季税', label: '上季要交多少税？', desc: '上一申报季度的完整销售税复盘', query: '上季要交多少税？' },
  { id: 'safe-spend', slash: '/可支配', label: '现在能放心花多少？', desc: '现金 − 信用卡欠款 − 应留销售税', query: '现在能放心花多少？' },
  { id: 'cash-30d', slash: '/现金', label: '现金够不够用？', desc: '当前现金与 30 天后预计可用', query: '现金够不够用？' },
  { id: 'profit-month', slash: '/利润', label: '这个月赚了多少钱？', desc: '本月收入、支出、净利与上月对比', query: '这个月赚了多少钱？' },
  { id: 'profit-year', slash: '/年利润', label: '今年利润多少？', desc: '本年累计净利与最大支出变动', query: '今年利润多少？' },
  { id: 'receivable', slash: '/欠款', label: '谁欠我钱？', desc: '未结清发票总额、逾期与客户明细', query: '谁欠我钱？' },
  { id: 'accounts', slash: '/账户', label: '各账户余额多少？', desc: '银行、信用卡、应收与税款科目余额', query: '各账户余额多少？' },
  { id: 'duplicates', slash: '/查重', label: '有没有重复记账？', desc: '排查同日同金额疑似重记支出', query: '有没有重复记账？' },
  { id: 'mileage', slash: '/里程', label: '今年里程抵扣多少？', desc: '本年业务行车趟数与税前抵扣额', query: '今年里程抵扣多少？' },
  { id: 'chart-spend', slash: '/花哪了', label: '这个月钱花哪了？', desc: '按支出类别排行与占比图', query: '这个月钱花哪了？' },
  { id: 'chart-trend', slash: '/趋势', label: '过去 6 个月收入走势', desc: '按月度看收入趋势图', query: '过去 6 个月收入走势' },
  { id: 'whatif-equip', slash: '/买设备', label: '买 5000 的设备买得起吗？', desc: '试算购置后剩余现金与当期可抵销售税', query: '买 5000 的设备买得起吗？' },
  { id: 'whatif-hire', slash: '/招人', label: '招个月薪 4500 的员工撑得住吗？', desc: '含雇主社保真实总成本与现金跑道推演', query: '招个月薪 4500 的员工撑得住吗？' },
  { id: 'whatif-quick', slash: '/简易法', label: '简易计税法能帮我省税吗？', desc: '对比常规法与 Quick Method 哪个少交税', query: '简易计税法能帮我省税吗？' },
  { id: 'cpa-pack', slash: '/会计包', label: '给会计师生成报税交接包', desc: '一页人话交接说明 + 税表 CSV 与完整底账', query: '给会计师生成报税交接包' },
  { id: 'mute-receipt-probe', slash: '/关闭小票提醒', label: '不要提醒缺小票照片', desc: '关闭或仅忽略历史缺小票提醒卡片（可随时恢复）', query: '不要提醒缺小票提醒' },
  { id: 'goal-set', slash: '/目标', label: '今年目标净赚 100000', desc: '设定年度净利、月营收或月支出控制上限', query: '今年目标净赚 100000' },
  { id: 'reopen-rejected', slash: '/找回驳回', label: '把刚驳回的卡片拿回来', desc: '误点驳回后一键恢复回待确认列表', query: '把刚驳回的卡片拿回来' },
].map((c) => Object.freeze(c)));

/** Filter saved + built-in `/` commands for the command palette. */
export function matchCommands(inputText = '', savedCommands = []) {
  const raw = String(inputText ?? '').trim();
  const all = [...(Array.isArray(savedCommands) ? savedCommands : []), ...BUILTIN_COMMANDS];
  if (raw === '' || raw === '/') return all;
  if (!raw.startsWith('/')) return [];
  const kw = raw.slice(1).trim().toLowerCase();
  if (!kw) return all;
  return all.filter((c) => [c.slash, c.label, c.desc, c.query].some((v) => String(v || '').toLowerCase().includes(kw)));
}

/** Infers which status metric a natural-language question is asking about (used by L0 & L1 fallback). */
export function inferStatusFocus(raw = '') {
  const s = String(raw || '').trim();
  if (SAFE_SPEND_CMD_RE.test(s) || SAFE_SPEND_Q_RE.test(s)) return 'safe_spend';
  if (TAX_CMD_RE.test(s) || TAX_Q_RE.test(s) || TAX_THRESHOLD_RE.test(s)) return 'tax';
  if (ACCOUNTS_CMD_RE.test(s) || ACCOUNTS_Q_RE.test(s)) return 'accounts';
  if (DUPLICATES_CMD_RE.test(s) || DUPLICATES_Q_RE.test(s)) return 'duplicates';
  if (MILEAGE_CMD_RE.test(s) || MILEAGE_Q_RE.test(s)) return 'mileage';
  if (PROFIT_CMD_RE.test(s) || PROFIT_Q_RE.test(s)) return 'profit';
  if (CASH_CMD_RE.test(s) || CASH_Q_RE.test(s)) return 'cash';
  return 'overview';
}

function parseStatus(raw, today) {
  if (SAFE_SPEND_CMD_RE.test(raw) || SAFE_SPEND_Q_RE.test(raw)) {
    return { tool: 'get_tax_and_cashflow_status', args: {}, summary: '可放心动用现金', status: { focus: 'safe_spend' } };
  }
  if (TAX_CMD_RE.test(raw) || TAX_Q_RE.test(raw) || TAX_THRESHOLD_RE.test(raw)) {
    let taxRange = null;
    if (/(上个?季度?|last quarter)/i.test(raw)) taxRange = { kind: 'lastQuarter' };
    else if (/(上个月|上月|last month)/i.test(raw)) taxRange = { kind: 'lastMonth' };
    else if (/(这个月|本月|this month)/i.test(raw)) taxRange = { kind: 'thisMonth' };
    else if (/(去年|上一年|last year)/i.test(raw)) taxRange = { kind: 'lastYear' };
    else if (/(今年|本年|this year)/i.test(raw)) taxRange = { kind: 'thisYear' };
    else if (/(这季|这个季度?|本季|this quarter)/i.test(raw)) taxRange = { kind: 'thisQuarterFull' };
    const custom = taxRange && taxRange.kind !== 'thisQuarterFull';
    const r = custom ? resolveRange(taxRange, today) : null;
    const args = r ? { period_start: r.date_from, period_end: r.date_to } : {};
    const label = taxRange ? rangeLabel(taxRange) : '本期';
    return { tool: 'get_tax_and_cashflow_status', args, summary: `${label}销售税测算`, status: { focus: 'tax', taxRange } };
  }
  if (ACCOUNTS_CMD_RE.test(raw) || ACCOUNTS_Q_RE.test(raw)) {
    return { tool: 'get_tax_and_cashflow_status', args: {}, summary: '各账户当前余额', status: { focus: 'accounts' } };
  }
  if (DUPLICATES_CMD_RE.test(raw) || DUPLICATES_Q_RE.test(raw)) {
    return { tool: 'get_tax_and_cashflow_status', args: {}, summary: '疑似重复记账排查', status: { focus: 'duplicates' } };
  }
  if (CASH_CMD_RE.test(raw) || CASH_Q_RE.test(raw)) {
    return { tool: 'get_tax_and_cashflow_status', args: {}, summary: '现金与 30 天预计', status: { focus: 'cash' } };
  }
  if (PROFIT_CMD_RE.test(raw) || PROFIT_Q_RE.test(raw)) {
    const period = /(今年|本年|年利润|20\d{2}\s*年|this year|ytd)/i.test(raw) ? 'year'
      : /(本季|这季|这个季度?|this quarter)/i.test(raw) ? 'quarter' : 'month';
    return { tool: 'get_tax_and_cashflow_status', args: { period }, summary: `${PERIOD_LABEL[period]}利润与收支`, status: { focus: 'profit', period } };
  }
  if (MILEAGE_CMD_RE.test(raw) || MILEAGE_Q_RE.test(raw)) {
    return { tool: 'get_tax_and_cashflow_status', args: {}, summary: '本年里程抵扣', status: { focus: 'mileage' } };
  }
  if (OVERVIEW_Q_RE.test(raw)) {
    return { tool: 'get_tax_and_cashflow_status', args: { period: 'month' }, summary: '账本核心数字速览', status: { focus: 'overview', period: 'month' } };
  }
  return null;
}

function parseChart(raw) {
  const groupBy = /(按月|每月|每个月|趋势|走势|by month|monthly|trend)/i.test(raw) ? 'month'
    : /(客户|商家|供应商|customer|vendor|client)/i.test(raw) ? 'counterparty' : 'category';
  const wantsIncome = /(收入|营业额|进账|赚|sales|revenue|income)/i.test(raw);
  const wantsExpense = /(支出|花|费|成本|spend|expense|cost)/i.test(raw);
  const metric = wantsIncome && wantsExpense ? (groupBy === 'month' ? 'both' : 'expense')
    : /(利润|profit)/i.test(raw) ? 'net'
    : /(收入|营业额|进账|赚|sales|revenue|income)/i.test(raw) ? 'income'
    : /(支出|花|费|成本|spend|expense|cost)/i.test(raw) ? 'expense'
    : groupBy === 'month' ? 'both' : 'expense';
  let range;
  const n = raw.match(/(?:过去|最近|近)\s*(\d+|十二|[一二两三四五六七八九十])\s*个?月|last\s+(\d+)\s+months?/i);
  if (n) range = { kind: 'lastMonths', n: Math.min(24, Number(n[2] || n[1]) || CN_NUM[n[1]] || 6) };
  else if (/(上个月|上月|last month)/i.test(raw)) range = { kind: 'lastMonth' };
  else if (/(本月|这个月|this month)/i.test(raw)) range = { kind: 'thisMonth' };
  else if (/(上个?季度?|last quarter)/i.test(raw)) range = { kind: 'lastQuarter' };
  else if (/(本季|这季|这个季度?|this quarter)/i.test(raw)) range = { kind: 'thisQuarter' };
  else if (/(去年|last year)/i.test(raw)) range = { kind: 'lastYear' };
  else if (/(今年|this year)/i.test(raw)) range = { kind: 'thisYear' };
  else range = groupBy === 'month' ? { kind: 'lastMonths', n: 6 } : { kind: 'thisYear' };
  const leftover = raw
    .replace(CHART_RE, ' ')
    .replace(/(?:过去|最近|近)\s*(?:\d+|十二|[一二两三四五六七八九十])\s*个?月|last\s+\d+\s+months?/gi, ' ')
    .replace(/(上个月|上月|本月|这个月|上个?季度?|本季|这季|这个季度?|去年|今年|this (?:month|quarter|year)|last (?:month|quarter|year))/gi, ' ')
    .replace(/(利润|收入|营业额|进账|赚了?|支出|花了?|成本|看看|看一下|看|显示|给我|画|图表?|对比|的|了|吗|多少|一下|钱|都|在|哪|和|与|跟|及|and|vs|versus|profit|sales|revenue|income|spend(?:ing)?|expenses?|costs?|show(?: me)?|chart|my|the|of)/gi, ' ')
    .replace(/[,，。.!！?？:：;；]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const args = { group_by: groupBy };
  if (metric === 'expense') args.entry_kind = 'expense';
  if (leftover) args.text = leftover;
  const title = `${rangeLabel(range)}${leftover ? `「${leftover}」` : ''}${METRIC_LABEL[metric]} · ${GROUP_LABEL[groupBy]}`;
  return { tool: 'query_ledger', args, summary: title, chart: { title, metric, range } };
}

function addDays(iso, n) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function cleanParty(text) {
  return text
    .replace(NOISE_RE, ' ')
    .replace(/[,，。.!！?？:：;；]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^在\s*/, '');
}

const INLINE_CASH_RE = /(?:用|付|走|付的|给的|收的)?(?:备用)?现金(?:付的?|支付|付款|收的?)?|\b(?:paid\s+(?:in\s+|with\s+|by\s+)?cash|in\s+cash|with\s+cash|cash\s+paid)\b/gi;
const INLINE_CARD_RE = /(?:用|刷|走)(?:信用卡|万事达|visa|mastercard|amex)(?:付的?|刷的?|支付|付款)?|(?:信用卡)(?:付的?|刷的?|支付|付款)|\b(?:(?:paid\s+)?(?:by|with|on)\s+(?:credit\s*card|visa|mastercard|amex)|credit\s*card\s+paid)\b/gi;
const INLINE_BANK_RE = /(?:用|刷|走)(?:银行卡?|借记卡|储蓄卡|支票账户)(?:付的?|支付|付款)?|(?:银行卡|借记卡|储蓄卡)(?:付的?|支付|付款)|\b(?:(?:paid\s+)?(?:by|with)\s+(?:debit|interac|bank)|e-?transfer)\b/gi;

function extractInlinePayment(text) {
  let cleaned = text;
  let payment = null;
  if (INLINE_CASH_RE.test(cleaned)) {
    payment = 'cash';
    cleaned = cleaned.replace(INLINE_CASH_RE, ' ');
  } else if (!/(还信用卡|信用卡还款|信用卡账单|信用卡年费|信用卡利息)/.test(cleaned) && INLINE_CARD_RE.test(cleaned)) {
    payment = 'credit_card';
    cleaned = cleaned.replace(INLINE_CARD_RE, ' ');
  } else if (INLINE_BANK_RE.test(cleaned)) {
    payment = 'bank';
    cleaned = cleaned.replace(INLINE_BANK_RE, ' ');
  }
  return { payment, cleaned };
}

function extractPositiveAmount(text, fallback) {
  const cleaned = text.replace(DATE_ISO_RE, ' ');
  const amounts = [...cleaned.matchAll(AMOUNT_RE)]
    .map((m) => m[1].replace(/,/g, ''))
    .filter((a) => Number(a) > 0);
  return amounts.length > 0 ? amounts[amounts.length - 1] : fallback;
}

function inferProbeIdFromText(s) {
  if (/(小票|收据|凭据|发票照片|receipt)/i.test(s)) return 'missing_receipt_audit';
  if (/(重复|查重|重记|duplicate)/i.test(s)) return 'duplicate_expense_suspect';
  if (/(里程|行车|开车|mileage)/i.test(s)) return 'mileage_no_recent_trips';
  if (/(催款|逾期|欠款|overdue)/i.test(s)) return 'overdue_invoices';
  if (/(登记线|3\s*万|30,?000|gst\s*threshold)/i.test(s)) return 'ca_gst_registration_threshold';
  if (/(报税|申报|交税.*截止|tax\s*due)/i.test(s)) return 'sales_tax_filing_due';
  if (/(工资单?|发薪|payroll)/i.test(s)) return 'draft_payroll_runs';
  if (/(地图|定位|地址|geocode)/i.test(s)) return 'ungeocoded_client_addresses';
  return 'auto';
}

function parseProbeControl(raw, today) {
  const s = raw.trim();
  if (/^\/?(?:已归档(?:提醒)?|归档(?:区|提醒))\s*$/i.test(s)
    || /(?:查看|打开|找回|看看|列出)[^。！？\n]{0,16}?(?:归档|不再提醒|屏蔽.*提醒)/i.test(s)
    || /(?:不再提醒|归档).*?(?:在哪|去哪了|找出来)/i.test(s)) {
    return { tool: 'manage_probe_alert', args: { operation: 'list_archived' }, summary: '查看已归档提醒' };
  }
  if (/^\/?(?:关闭小票提醒|不提醒小票)\s*$/i.test(s)) {
    return { tool: 'manage_probe_alert', args: { probe_id: 'missing_receipt_audit', operation: 'mute' }, summary: '关闭缺小票提醒' };
  }
  if (/^\/?(?:恢复提醒|开启提醒)\s*$/i.test(s)) {
    return { tool: 'manage_probe_alert', args: { operation: 'restore_all' }, summary: '恢复全部提醒' };
  }
  if (/(?:撤销|撤回).*(?:提醒|屏蔽|忽略)/i.test(s)) {
    return { tool: 'manage_probe_alert', args: { operation: 'undo' }, summary: '撤销提醒设置修改' };
  }
  if (/(?:恢复|重新开启|重新打开|取消屏蔽|继续提醒)[^。！？\n]{0,20}?(?:提醒|提示|警告|巡检|小票|里程|重复|催款|报税)/i.test(s)) {
    if (/(全部|所有|all)/i.test(s)) {
      return { tool: 'manage_probe_alert', args: { operation: 'restore_all' }, summary: '恢复全部提醒' };
    }
    return { tool: 'manage_probe_alert', args: { probe_id: inferProbeIdFromText(s), operation: 'restore' }, summary: '恢复提醒卡片' };
  }

  // Adjust missing-receipt threshold: e.g. "缺小票改成满 500 再提醒" / "满 300 才提醒小票"
  if (/(小票|收据|receipt)/i.test(s) && /(改成|调到|调成|设为|调整为|才提醒|再提醒|提醒门槛|threshold)/i.test(s) && !/(不要|别|关闭|去掉|取消)/.test(s)) {
    const m = s.match(/(?:满|超过|大于|改成|调到|调成|设为|above|over)?\s*\$?\s*(\d{2,5}(?:\.\d{1,2})?)/i);
    if (m && Number(m[1]) >= 10) {
      return {
        tool: 'manage_probe_alert',
        args: { probe_id: 'missing_receipt_audit', operation: 'set_threshold', threshold_amount: m[1] },
        summary: `缺小票门槛调为 $${m[1]}`,
      };
    }
  }

  // Snooze reminder: e.g. "暂停提醒 7 天" / "这个月先别提醒缺小票"
  if (/(?:暂停|延后|推迟|snooze)[^。！？\n]{0,20}?(?:提醒|提示|警告|小票|里程|催款)/i.test(s) || /(?:这个月|这周|近期)先?(?:不要|别)提醒/i.test(s)) {
    const dm = s.match(/(\d{1,3})\s*天/);
    const days = dm ? Number(dm[1]) : /这周/.test(s) ? 7 : 30;
    return {
      tool: 'manage_probe_alert',
      args: { probe_id: inferProbeIdFromText(s), operation: 'snooze', snooze_days: days },
      summary: `暂停提醒 ${days} 天`,
    };
  }

  // Ignore legacy/existing items while keeping future ones: e.g. "忽略以前的缺小票" / "这468笔旧账不要提醒" / "只提醒以后的小票"
  const mentionsIgnoreHistory = (/(?:忽略|跳过|不管|别管|不看|不要提醒|别提醒|去掉)/i.test(s) && /(?:以前|之前|旧账|存量|历史|现有|导入|这\s*\d+\s*笔)/i.test(s))
    || /只提醒(?:以后|之后|新记|新发生)/i.test(s);
  if (mentionsIgnoreHistory && /(提醒|小票|收据|重复|旧账|笔|receipt|alert)/i.test(s)) {
    return {
      tool: 'manage_probe_alert',
      args: { probe_id: inferProbeIdFromText(s), operation: 'ignore_existing', through_date: today },
      summary: '忽略存量旧账提醒',
    };
  }

  // Mute / turn off reminder: e.g. "这里有468笔满100的支出缺少小票照片，不要提醒" / "不要提醒这个" / "把提醒去掉"
  const muteForward = /(?:不要|别|不再|不用|无需|停止|取消|关闭|关掉|去掉|移除|消除|隐藏|屏蔽)[^。！？\n]{0,28}?(?:提醒|提示|警告|通知|巡检|卡片提醒|这个卡片|这张卡)/i.test(s);
  const muteBackward = /(?:提醒|提示|警告|缺少?小票|小票照片|补拍小票|重复记账|记里程)[^。！？\n]{0,32}?(?:不要提醒|别提醒|不再提醒|不用提醒|关掉|关闭|去掉|移除|取消|屏蔽|隐藏|去不掉|关不掉)/i.test(s);
  const muteShort = /^(?:不要再?提醒了?|别再?提醒了?|把这个?(?:提醒|卡片)?(?:去掉|关掉|关闭)|去掉(?:这个)?提醒|关掉(?:这个)?提醒|don'?t remind(?: me)?|stop reminding(?: me)?|dismiss (?:this )?(?:alert|reminder)|mute (?:this )?(?:alert|reminder))[。.!！?？]*$/i.test(s);
  if (muteForward || muteBackward || muteShort) {
    return {
      tool: 'manage_probe_alert',
      args: { probe_id: inferProbeIdFromText(s), operation: 'mute' },
      summary: '关闭提醒卡片',
    };
  }
  return null;
}

const META_UI_OR_BUG_RE = /(去不掉|关不掉|删不掉|消不掉|点不动|没反应|不管用|不会帮我|怎么去掉|怎么关掉|软件问题|系统问题|程序问题|有\s*bug)/i;

function parseGoalCommand(raw) {
  if (/^\/?(?:设?目标|经营目标)\s*$/i.test(raw)) {
    return { tool: 'open_goal_modal', args: { kind: 'annual_profit' }, summary: '设定经营目标' };
  }
  if (/[?？吗呢]|多少/.test(raw)) return null;
  const isCap = /^\/?(?:支出上限|预算上限|控支出)\b|(?:(?:本月|这个月|每月|月度?)\s*(?:总)?(?:支出|开销|花销|成本)\s*(?:控制(?:在)?|不超过|上限(?:定在|设为|是)?|预算(?:定在|设为|是)?))|(?:monthly (?:expense|spending) (?:cap|limit|budget))/i.test(raw);
  const isMonthlyRev = /^\/?(?:月营收目标|月收入目标)\b|(?:(?:本月|这个月|每月|月度?).*(?:营收|营业额|收入).*目标)|(?:目标.*(?:本月|这个月|每月).*(?:营收|营业额|收入))|(?:monthly (?:revenue|income|sales) (?:goal|target))/i.test(raw);
  const isAnnualProfit = /^\/?(?:设?目标|利润目标|年度目标)(?=\s|\d)|(?:(?:今年|本年|年度|全年|20\d{2}\s*年?)?.*(?:净赚|净利|利润|赚钱).*目标)|(?:(?:今年|本年|年度|全年|20\d{2}\s*年?)?\s*目标\s*(?:是|定在|设为)?\s*(?:净赚|赚|净利|利润)?\s*\$?\d)|(?:(?:set )?(?:annual |yearly )?profit (?:goal|target))/i.test(raw);
  if (!isCap && !isMonthlyRev && !isAnnualProfit) return null;

  let amount = null;
  const wan = raw.match(/(\d+(?:\.\d+)?)\s*万/);
  if (wan && Number(wan[1]) > 0) {
    amount = String(Math.round(Number(wan[1]) * 10000));
  } else {
    amount = extractPositiveAmount(raw.replace(/\b20\d{2}\s*年?\b/g, ' '), null);
  }
  if (!amount) return null;
  const kind = isCap ? 'monthly_expense_cap' : isMonthlyRev ? 'monthly_revenue' : 'annual_profit';
  const label = kind === 'monthly_expense_cap' ? `本月支出上限 $${amount}`
    : kind === 'monthly_revenue' ? `本月营收目标 $${amount}`
    : `本年净利润目标 $${amount}`;
  return { tool: 'upsert_owner_goal', args: { kind, amount }, summary: `设定目标：${label}` };
}

function parseWorkspaceControl(raw) {
  const s = raw.trim();
  if (/^\/?(?:找回驳回|撤销驳回|恢复驳回)\s*$/i.test(s)
    || /(?:刚[刚才]?|上一?[张笔条]|误点|手滑|不小心)[^。！？\n]{0,18}?(?:驳回|拒绝|删掉).*?(?:拿回|找回|恢复|撤回|撤销)/i.test(s)
    || /(?:拿回|找回|恢复|撤回|撤销)[^。！？\n]{0,18}?(?:刚[刚才]?|上一?[张笔条])?[^。！？\n]{0,10}?(?:驳回|拒绝)[^。！？\n]{0,10}?(?:卡片|记录|那笔)?/i.test(s)) {
    return { tool: 'manage_workspace_preference', args: { setting: 'reopen_rejected_proposal', value: 'last' }, summary: '找回刚驳回的卡片' };
  }
  if (/(?:以后|默认|平时|新记|记支出)[^。！？\n]{0,20}?(?:都用|用|走|刷|设为|改成)[^。！？\n]{0,12}?(信用卡|银行卡?|支票账户|储蓄卡|现金|credit\s*card|bank|cash)/i.test(s)
    || /(?:默认付款(?:账户|方式)?)(?:设为|改成|用)\s*(信用卡|银行卡?|现金|2000|1000|1010|credit\s*card|bank|cash)/i.test(s)) {
    const m = s.match(/(信用卡|现金|2000|1010|credit\s*card|cash)/i);
    const val = m ? m[1] : '1000';
    return { tool: 'manage_workspace_preference', args: { setting: 'default_payment_account', value: val }, summary: '更新默认付款方式' };
  }
  if (!/[?？吗呢哪个省划算对比]/.test(s) && /(?:报税|申报|gst|hst|销售税)[^。！？\n]{0,16}?(?:改成|设为|切换为|按)\s*(按月|每月|月度|按季度?|每季|季度|按年|每年|年度|monthly|quarterly|annual)/i.test(s)) {
    const m = s.match(/(按月|每月|月度|按季度?|每季|季度|按年|每年|年度|monthly|quarterly|annual)/i);
    return { tool: 'manage_workspace_preference', args: { setting: 'tax_reporting_period', value: m[1] }, summary: '更新销售税申报频率' };
  }
  if (!/[?？吗呢哪个省划算对比]/.test(s) && /(?:计税(?:方法|方式)?|gst|hst)[^。！？\n]{0,14}?(?:改成|设为|切换为|启用)\s*(简易(?:计税)?法?|常规(?:计税)?法?|quick\s*method|regular)/i.test(s)) {
    const m = s.match(/(简易|quick)/i);
    return { tool: 'manage_workspace_preference', args: { setting: 'tax_method', value: m ? 'quick' : 'regular' }, summary: '切换计税方法' };
  }
  const ownerMatch = s.match(/^(?:以后|请)?(?:叫我|称呼我)[「“"']?([^」”"'，。！？\s]{1,16})[」”"']?[。.!！]*$/i);
  if (ownerMatch) {
    return { tool: 'manage_workspace_preference', args: { setting: 'owner_name', value: ownerMatch[1] }, summary: `称呼更新为 ${ownerMatch[1]}` };
  }
  const colMatch = s.match(/^(?:你以后叫|给你改名叫|把你名字改成)[「“"']?([^」”"'，。！？\s]{1,16})[」”"']?[。.!！]*$/i);
  if (colMatch) {
    return { tool: 'manage_workspace_preference', args: { setting: 'colleague_name', value: colMatch[1] }, summary: `助手改名为 ${colMatch[1]}` };
  }
  if (/^(?:切换|换成|打开|开启|改成)?\s*(深色|暗黑|夜间|浅色|亮色|日间)\s*(?:模式|主题)?[。.!！]*$/i.test(s)
    || /^(?:dark|light)\s*(?:mode|theme)$/i.test(s)) {
    const dark = /(深色|暗黑|夜间|dark)/i.test(s);
    return { tool: 'manage_workspace_preference', args: { setting: 'ui_theme', value: dark ? 'dark' : 'light' }, summary: dark ? '切换深色模式' : '切换浅色模式' };
  }
  if (/^\/?(?:设置|账本设置|备份设置)\s*$/i.test(s) || /^(?:打开|进入)(?:账本)?设置[。.!！]*$/i.test(s)) {
    return { tool: 'manage_workspace_preference', args: { setting: 'open_settings', value: 'true' }, summary: '打开账本设置' };
  }
  if (/^\/?(?:导出底账|导出账本|备份账本)\s*$/i.test(s) || /(?:导出|下载|备份).*(?:sqlite|底账文件|完整账本)/i.test(s)) {
    return { tool: 'manage_workspace_preference', args: { setting: 'export_sqlite', value: 'true' }, summary: '导出完整 SQLite 底账' };
  }
  return null;
}

function parseWhatIfOrCpa(raw) {
  if (CPA_HANDOVER_RE.test(raw)) {
    return { tool: 'open_cpa_handover', args: {}, summary: '给会计师的报税交接包' };
  }
  if (QUICK_METHOD_RE.test(raw)) {
    return { tool: 'run_what_if', args: { scenario: 'compare_gst_quick_vs_regular' }, summary: '简易计税 vs 常规计税对比' };
  }
  if (HIRE_DIRECT_RE.test(raw) || (HIRE_MAYBE_RE.test(raw) && HIRE_CONTEXT_RE.test(raw))) {
    const amount = extractPositiveAmount(raw, '4500');
    const is_annual = ANNUAL_PAY_RE.test(raw);
    return {
      tool: 'run_what_if',
      args: { scenario: 'hire_employee', amount, is_annual },
      summary: `试算招人（${is_annual ? '年薪' : '月薪'} $${amount}）`,
    };
  }
  if (EQUIP_WHATIF_RE.test(raw)) {
    const amount = extractPositiveAmount(raw, '5000');
    const amount_is_gross = GROSS_TRUE_RE.test(raw) ? true : GROSS_FALSE_RE.test(raw) ? false : false;
    return {
      tool: 'run_what_if',
      args: { scenario: 'equipment_purchase', amount, amount_is_gross },
      summary: `试算购置 $${amount}`,
    };
  }
  return null;
}

/**
 * @param {string} text  what the owner typed / confirmed from on-device STT
 * @param {{ today: string, mileageEnabled?: boolean }} ctx
 * @returns {{ tool: string, args: object, summary: string } | { error: string }}
 */
export function parseCommand(text, { today = localTodayStr(), mileageEnabled = false, invoicingEnabled = false } = {}) {
  const origRaw = String(text || '').trim();
  if (!origRaw) return { error: '请输入内容，例如「Staples 113 含税」或「收到 Acme 2260」。' };
  const raw = expandAmountUnits(normalizeSpokenNumbers(origRaw));
  const rawNoDoc = stripDocNumbers(raw);

  if (/^\/?(?:花哪了?|支出分布)\s*[?？!！。.]*$/i.test(raw)) return parseChart('今年钱花哪了');
  if (/^\/?(?:走势|趋势)\s*[?？!！。.]*$/i.test(raw)) return parseChart('过去 6 个月收入和支出按月');
  if (!DUPLICATES_Q_RE.test(raw) && /(合并重复|处理重复|重复支出|去重|merge duplicate|deduplicate)/i.test(raw)) {
    return { tool: 'review_duplicate_expenses', args: {}, summary: '核对并合并重复支出' };
  }

  const probeCtrl = parseProbeControl(raw, today);
  if (probeCtrl) return probeCtrl;

  const goalCmd = parseGoalCommand(raw);
  if (goalCmd) return goalCmd;

  const wsCtrl = parseWorkspaceControl(raw);
  if (wsCtrl) return wsCtrl;

  const whatIf = parseWhatIfOrCpa(raw);
  if (whatIf) return whatIf;

  if (META_UI_OR_BUG_RE.test(raw)) {
    return { error: '检测到界面操作或系统反馈诉求，正在转交助手处理。' };
  }

  // A sentence with an entry amount is a bookkeeping entry ("Zoom monthly 21.46"), never a chart/status question.
  const withoutTime = rawNoDoc.replace(TIME_EXPR_RE, ' ');
  const withoutThreshold = /(登记|注册|threshold)/i.test(withoutTime)
    ? withoutTime.replace(/(?:3\s*万|30,?000)\s*(?:登记线|门槛)?/gi, ' ')
    : withoutTime;
  const hasAmount = /\d/.test(withoutThreshold);
  if (CHART_RE.test(raw) && !hasAmount) return parseChart(raw);
  if (!hasAmount) {
    if (/^\/行业\s*$/.test(raw)) {
      return { tool: 'open_industry_meet', args: {}, summary: '定制行业工作台' };
    }
    const indSwitch = raw.match(/^(?:把账本改成|切换行业[：:\s]*|行业改成[：:\s]*|定制行业[：:\s]*)(.{2,48})$/i)
      || (!/[?？吗呢谁哪怎么什么多少]/.test(raw) && raw.match(/^(?:我是(?:做|开|跑|干|一名|名|个)?|我(?:主要)?(?:做|开|跑)(?:了一家|了个|的是)?)\s*(.{2,36}?)[。.!！]*$/));
    if (indSwitch && indSwitch[1] && !/(?:登记|注册|老板|会计|客户)/.test(indSwitch[1])) {
      const trade_text = indSwitch[1].trim();
      return { tool: 'apply_industry_pack', args: { trade_text }, summary: `按「${trade_text}」定制专属工作台` };
    }
    const st = parseStatus(raw, today);
    if (st) return st;
    if (RECEIVABLE_CMD_RE.test(raw)) {
      return { tool: 'query_ledger', args: { scope: 'documents', doc_type: 'invoice', open_only: true }, summary: '客户未收欠款' };
    }
  }
  if (QUERY_RE.test(raw) && !hasAmount) {
    const isDoc = /(发票|invoice|欠|未收|逾期|unpaid|outstanding|overdue|owes)/i.test(raw);
    const q = { scope: isDoc ? 'documents' : 'transactions' };
    if (isDoc) q.doc_type = 'invoice';
    if (/(unpaid|outstanding|overdue|欠|未收|逾期)/i.test(raw)) q.open_only = true;
    if (!isDoc) {
      if (/(上个月|上月|last month)/i.test(raw)) Object.assign(q, resolveRange({ kind: 'lastMonth' }, today));
      else if (/(这个月|本月|this month)/i.test(raw)) Object.assign(q, resolveRange({ kind: 'thisMonth' }, today));
      else if (/(上个?季度?|last quarter)/i.test(raw)) Object.assign(q, resolveRange({ kind: 'lastQuarter' }, today));
      else if (/(本季|这季|这个季度?|this quarter)/i.test(raw)) Object.assign(q, resolveRange({ kind: 'thisQuarter' }, today));
      else if (/(去年|last year)/i.test(raw)) Object.assign(q, resolveRange({ kind: 'lastYear' }, today));
      else if (/(今年|本年|this year)/i.test(raw)) Object.assign(q, resolveRange({ kind: 'thisYear' }, today));
    }
    const partyText = cleanParty(
      raw
        .replace(new RegExp(QUERY_RE.source, 'gi'), ' ')
        .replace(/(上个月|上月|本月|这个月|这季|这个季度?|本季|上个?季度?|今年|去年|last (?:month|quarter|year)|this (?:month|quarter|year))/gi, ' ')
        .replace(/(还有谁|谁|哪些人?|哪家|什么|哪些|多少|钱|未收|逾期|全部|所有|一共|总共|客户|商家|发票|记录|账单|我|你|他|在|里|的|了|吗|呢|\ball\b|\bthe\b|\bmy\b|\bany\b|\bwho\b|\bowes?\b|\bme\b|\bmoney\b|\bcharges?\b|\binvoices?\b|\btransactions?\b|\bspend\b)/gi, ' '),
    );
    if (partyText) q.text = partyText;
    return { tool: 'query_ledger', args: q, summary: isDoc ? (partyText ? `「${partyText}」未收发票` : '客户未收欠款') : (partyText ? `「${partyText}」流水记录` : '查账结果' ) };
  }

  // D-309 护栏：不是「谁/什么/多少钱」的一笔普通账，就不猜，转云端或手填。
  const guard = guardEntryText(raw);
  if (guard) return { error: guard.message, guard: guard.reason };
  let date = today;
  const iso = raw.match(DATE_ISO_RE);
  if (iso) date = iso[1];
  else {
    const sd = resolveSpokenDate(raw, today);
    if (sd?.unresolved) return { error: '日期没算准，请说具体日期（例如 2026-12-18）。', guard: 'date_unresolved' };
    if (sd?.date) date = sd.date;
  }
  let rest = rawNoDoc.replace(DATE_ISO_RE, ' ');

  const dist = rest.match(DIST_RE);
  if (dist) {
    const purpose = cleanParty(rest.replace(DIST_RE, ' ')) || '业务出行';
    if (!mileageEnabled) {
      return {
        tool: 'propose_module_toggle',
        args: { module_id: 'mod-mileage', operation: 'install', reasoning: `你提到开车 ${dist[1]}${dist[2]}，里程模块可以自动算抵扣。`, source_ref: raw },
        summary: '需要先装「里程抵扣」模块',
      };
    }
    return {
      tool: 'propose_mileage_trip',
      args: { distance: dist[1], purpose, date, source_ref: raw },
      summary: `里程 ${dist[1]} ${dist[2]} · ${purpose}`,
    };
  }

  if (hasSemanticResidualConflict(raw)) {
    return { error: '检测到跨期或复合账务语义，交由造轮子引擎精确拆解。', residualConflict: true };
  }

  const amounts = [...rest.matchAll(AMOUNT_RE)].map((m) => m[1]);
  if (amounts.length === 0) return { error: '没认出金额。请带上数字，例如「Home Depot 226」。' };
  const amountText = amounts[amounts.length - 1];
  const amount = amountText.replace(/,/g, '');
  const amountGuard = guardAmount(amount);
  if (amountGuard) return { error: amountGuard.message, guard: amountGuard.reason };
  rest = rest.replace(new RegExp(`(?:\\$|¥|￥|CAD|USD)?\\s*${amountText.replace(/[.,$]/g, (c) => '\\' + c)}\\s*(?:块|元|刀|dollars?|bucks)?`, 'i'), ' ');

  const { payment: inlinePayment, cleaned: restNoPay } = extractInlinePayment(rest);
  const args = { amount, date, source_ref: raw };
  if (TAX_FREE_RE.test(raw)) args.tax_rate = 0;
  if (GROSS_FALSE_RE.test(raw)) args.amount_is_gross = false;
  else if (GROSS_TRUE_RE.test(raw)) args.amount_is_gross = true;

  const party = cleanParty(restNoPay.replace(INVOICE_RE, ' '));
  if (INVOICE_RE.test(raw) && !INCOME_RE.test(raw)) {
    if (!invoicingEnabled) {
      return {
        tool: 'propose_module_toggle',
        args: { module_id: 'mod-invoicing', operation: 'install', reasoning: '你要开发票，发票模块可以开票、发出并自动核销收款。', source_ref: raw },
        summary: '需要先装「发票」模块',
      };
    }
    if (!party) return { error: '开给哪位客户？例如「开票 Acme 2000」。' };
    const inv = { customer: party, date, lines: [{ description: '服务费', quantity: 1, unit_price: amount }], source_ref: raw };
    if (args.tax_rate === 0) inv.tax_exempt = true;
    return { tool: 'propose_invoice', args: inv, summary: `发票 · ${party} · ${amount}（税额由内核另加）` };
  }
  if (INCOME_RE.test(raw)) {
    if (party) args.customer = party;
    if (inlinePayment) args.deposit_account = inlinePayment;
    return { tool: 'propose_income_or_payment', args, summary: `收入 ${amount}${party ? ` · ${party}` : ''}` };
  }
  if (party) args.merchant = party;
  if (inlinePayment) args.payment_account = inlinePayment;
  return { tool: 'propose_expense', args, summary: `支出 ${amount}${party ? ` · ${party}` : ''}` };
}

/**
 * Parses a spoken/typed utterance that may contain multiple independent bookkeeping entries
 * in one breath (e.g. "早上加油 65，中午 Home Depot 买胶水 48块5，下午收到老张 3000").
 * Returns `Array<ParsedCommand>` when >= 2 valid `propose_*` entries are found, otherwise `null`.
 */
export function parseCommandBatch(text, opts = {}) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const today = opts.today || localTodayStr();
  const norm = normalizeSpokenNumbers(raw);
  if (parseProbeControl(norm, today) || parseWhatIfOrCpa(norm) || META_UI_OR_BUG_RE.test(norm)) return null;
  return parseMultiEntryBatch(raw, parseCommand, opts);
}
