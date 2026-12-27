// 用途：AI 财务同事离线话术引擎（7 种情境开场白、零 Token 对话直答规则、周期节奏判断与推荐问题）。
// AI colleague opening lines & rule-based direct answers (docs/AI_COLLEAGUE_UX.md). Pure and offline:
// every amount comes in already computed by the kernel (integer cents) and is only formatted here —
// no money arithmetic. Amount comparisons (is it below zero?) are allowed; adding or subtracting amounts is not.

export const INDUSTRIES = [
  { id: 'contractor', label: '装修 / 承包' },
  { id: 'food', label: '餐饮 / 咖啡私厨' },
  { id: 'beauty', label: '美业 / 门店服务' },
  { id: 'rideshare', label: '网约车 / 货运配送' },
  { id: 'services', label: '服务 / 自由职业' },
  { id: 'ecommerce', label: '电商 / 跨境批发' },
  { id: 'retail', label: '小店 / 零售' },
  { id: 'landlord', label: '房东收租 / 民宿' },
  { id: 'other', label: '其他' },
];
export const MONEY_CHANNELS = [
  { id: 'bank', label: '银行卡' },
  { id: 'credit_card', label: '信用卡' },
  { id: 'cash', label: '现金' },
];
export const DEFAULT_COLLEAGUE_NAME = 'Bibi';
const LEGACY_DEFAULT_NAMES = new Set(['', '财务同事', '阿财', 'Muse', 'bibi', 'BIBi', 'BiBi']);
export function normalizeColleagueName(raw) {
  const s = String(raw ?? '').trim();
  return LEGACY_DEFAULT_NAMES.has(s) ? DEFAULT_COLLEAGUE_NAME : s;
}
export const AWAY_DAYS = 7;
export const BREAKING_IN_DAYS = 14;
export const BREAKING_IN_ENTRIES = 30;

const DAY = 86400000;
const toDate = (iso) => new Date(`${String(iso).slice(0, 10)}T00:00:00Z`);
const pad2 = (n) => String(n).padStart(2, '0');
const utcYmd = (d) => `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
export const daysBetween = (fromIso, toIso) => Math.round((toDate(toIso) - toDate(fromIso)) / DAY);
function addDaysIso(iso, n) {
  const d = toDate(iso);
  d.setUTCDate(d.getUTCDate() + n);
  return utcYmd(d);
}
function lastDayOfMonth(y, m) { // m: 1..12
  return utcYmd(new Date(Date.UTC(y, m, 0)));
}

/** Date ranges the workbench asks the kernel to total (inclusive ISO dates). */
export function summaryRanges(today) {
  const d = toDate(today);
  const dow = (d.getUTCDay() + 6) % 7; // Monday = 0
  const thisMonday = addDaysIso(today, -dow);
  const [y, m] = today.split('-').map(Number);
  const pm = m === 1 ? 12 : m - 1;
  const py = m === 1 ? y - 1 : y;
  return {
    lastWeek: { date_from: addDaysIso(thisMonday, -7), date_to: addDaysIso(thisMonday, -1) },
    lastMonth: { date_from: `${py}-${String(pm).padStart(2, '0')}-01`, date_to: lastDayOfMonth(py, pm) },
  };
}

/**
 * Which recurring check-in applies today (year end > quarter end > month start > Monday).
 * @returns {{ kind: 'year_end'|'quarter_end'|'month_start'|'monday', daysLeft?: number } | null}
 */
export function rhythmOf(today, fiscalYearEndMonth = 12) {
  const [y, m, day] = today.split('-').map(Number);
  const fyEnd = lastDayOfMonth(m > fiscalYearEndMonth ? y + 1 : y, fiscalYearEndMonth);
  const toFy = daysBetween(today, fyEnd);
  if (toFy >= 0 && toFy <= 30) return { kind: 'year_end', daysLeft: toFy };
  const qEndMonth = Math.ceil(m / 3) * 3;
  const toQ = daysBetween(today, lastDayOfMonth(y, qEndMonth));
  if (toQ >= 0 && toQ <= 14) return { kind: 'quarter_end', daysLeft: toQ };
  if (day <= 3) return { kind: 'month_start' };
  if (toDate(today).getUTCDay() === 1) return { kind: 'monday' };
  return null;
}

export function salutation(hour) {
  if (hour < 5) return '夜深了';
  if (hour < 11) return '早';
  if (hour < 14) return '中午好';
  if (hour < 18) return '下午好';
  return '晚上好';
}

const INDUSTRY_TIPS = {
  food: '超市生鲜基础食材多为零税率，而打包餐盒、清洁耗材含税可抵进项税，分开记更省税。',
  beauty: '门店房租、水电网可在「工具箱 → 周期账单」里设好提醒，美护耗材小票留好抵税。',
  rideshare: '跑网约车或货运记得每天记下营运公里数，里程抵扣往往是最大的一笔省税项。',
  services: '居家办公可按办公区面积比例分摊水电暖和网络；进项少时可问问简易计税法。',
  ecommerce: '把拿货采购、物流运费、平台投流分开记，每款产品真赚多少钱一眼清楚。',
  retail: 'POS 刷卡手续费属于免税金融服务费，单独归类方便年底跟收单行账单核对。',
  landlord: '日常小修小补当年全额抵扣；换屋顶或大电器等改良支出走「固定资产」按年折旧。',
};

/** Ledger-tied tip for the breaking-in period: one per day, chosen from what applies to this owner. */
export function tipFor(ctx) {
  const p = ctx.profile || {};
  const tips = [];
  if (ctx.taxRegistered) tips.push('你登记了销售税：买东西时付的税可以抵掉要交的税，所以小票一定要留。');
  else tips.push('你还没登记销售税：一年收入超过 $30,000 就要登记，快到的时候我会提醒你。');
  if ((p.moneyChannels || []).includes('cash')) tips.push('现金付的钱也要记：没记的支出会让利润看起来更高，年底就多交税。');
  if ((p.industry === 'contractor' || p.industry === 'rideshare') && !ctx.mileageEnabled) {
    tips.push('开车去工地、跑车或进货的里程可以抵税，「工具箱」里可以加「里程」。');
  }
  if (INDUSTRY_TIPS[p.industry]) tips.push(INDUSTRY_TIPS[p.industry]);
  if ((p.moneyChannels || []).includes('credit_card')) tips.push('信用卡买的东西，刷卡那天就算花了，不用等还款那天再记。');
  tips.push('私人花的钱不要记进来，只记生意上的，报税时才干净。');
  const idx = Math.abs(daysBetween('2026-01-01', ctx.today)) % tips.length;
  return tips[idx];
}

/**
 * Opening lines for the 今日 area.
 * @param {object} ctx
 * @param {string} ctx.today          YYYY-MM-DD
 * @param {number} ctx.hour           local hour 0–23
 * @param {object} ctx.profile        book.profile from the kernel
 * @param {string|null} ctx.lastOpenDate  last day this book was opened on this device
 * @param {string} ctx.bookCreatedAt
 * @param {number} ctx.txCount
 * @param {{cashCents:number, projectedCash30DaysCents:number, receivableOverdueCents:number}} ctx.cashflow
 * @param {Array<{severity:string,title:string}>} ctx.alerts   kernel cfo_probes
 * @param {number} ctx.pendingCount
 * @param {number} ctx.lowConfidenceCount
 * @param {{count:number,incomeCents:number,expenseCents:number}|null} ctx.sinceLastOpen  kernel totals
 * @param {{incomeCents:number,expenseCents:number,netCents:number}|null} ctx.lastWeek
 * @param {{incomeCents:number,expenseCents:number,netCents:number}|null} ctx.lastMonth
 * @param {number} ctx.fiscalYearEndMonth
 * @param {(cents:number)=>string} fmt
 * @returns {{ kind: string, hello: string, lines: string[], closing: string }}
 */
export function buildGreeting(ctx, fmt, opts = {}) {
  const { omitCashLine = false } = opts;
  const name = (ctx.profile?.ownerName || '').trim();
  const hello = `${salutation(ctx.hour ?? 9)}${name ? `，${name}` : ''}。`;
  const cf = ctx.cashflow || {};
  const alerts = ctx.alerts || [];
  // Cards waiting for confirmation are shown right below; they are never the 急事 headline.
  const urgent = alerts.filter((a) => a.severity === 'action_required' && a.probeId !== 'pending_ai_proposals');
  const todo = alerts.length;
  const lines = [];

  const cashLine = () => {
    const worry = cf.projectedCash30DaysCents < 0 ? '30 天后可能不够用，要留意。'
      : cf.cashCents < 0 ? '账上是负数，先看看是不是有收入没记。'
      : cf.receivableOverdueCents > 0 ? `有 ${fmt(cf.receivableOverdueCents)} 逾期没收回来。`
      : '不用担心。';
    return `手上 ${fmt(cf.cashCents)}，30 天后预计 ${fmt(cf.projectedCash30DaysCents)}，${worry}`;
  };
  const todoLine = () => (todo ? `今天有 ${Math.min(todo, 3)} 件事要你看一下，在下面。` : '今天没有要你处理的事。');
  const quickMethodLine = () => (
    (ctx.quickMethodSavingsCents ?? 0) > 10000
      ? `省税提示：按今年收支结构，销售税若改用简易计税法预计可少交 ${fmt(ctx.quickMethodSavingsCents)}，报税前可问问会计。`
      : null
  );
  const closing = todo || ctx.pendingCount ? '处理完就可以关了，其他我盯着。' : '其他我盯着，有事会先告诉你。';

  // Empty book: nothing to report yet, just the one first-week job.
  if (!ctx.txCount && !ctx.pendingCount) {
    return {
      kind: 'empty',
      hello,
      lines: ['账本还是空的。第一周你只要做一件事：有小票就拍给我。', '拍不了的，跟我说一句「今天加油 60」也行。'],
      closing: '记几笔之后，我就能告诉你赚没赚钱。',
    };
  }

  if (urgent.length) {
    lines.push(`先说急事：${urgent[0].title}。`);
    if (!omitCashLine) lines.push(cashLine());
    if (todo > 1) lines.push(`另外还有 ${Math.min(todo, 3) - 1} 件事在下面。`);
    return { kind: 'urgent', hello, lines, closing };
  }

  const away = ctx.lastOpenDate ? daysBetween(ctx.lastOpenDate, ctx.today) : 0;
  if (away > AWAY_DAYS) {
    const s = ctx.sinceLastOpen;
    lines.push(`好久不见，你离开了 ${away} 天。`);
    if (s && s.count) lines.push(`这段时间记了 ${s.count} 笔：进账 ${fmt(s.incomeCents)}，支出 ${fmt(s.expenseCents)}。`);
    if (!omitCashLine) lines.push(cashLine());
    lines.push(todo ? `先补 ${Math.min(todo, 3)} 件事就跟上了，在下面。` : '没有落下要补的事。');
    return { kind: 'away', hello: `${salutation(ctx.hour ?? 9)}${name ? `，${name}` : ''}。`, lines, closing };
  }

  const rhythm = rhythmOf(ctx.today, ctx.fiscalYearEndMonth || 12);
  if (rhythm) {
    if (rhythm.kind === 'year_end') {
      lines.push(`今年的账还有 ${rhythm.daysLeft} 天结束。年底前想买设备的话，可以先问我划不划算。`);
    } else if (rhythm.kind === 'quarter_end') {
      lines.push(`这一季还有 ${rhythm.daysLeft} 天结束，小票拍齐了吗？缺的趁现在补上，报税更省事。`);
    } else if (rhythm.kind === 'month_start' && ctx.lastMonth) {
      const lm = ctx.lastMonth;
      lines.push(`上个月进账 ${fmt(lm.incomeCents)}，支出 ${fmt(lm.expenseCents)}，${lm.netCents >= 0 ? `赚了 ${fmt(lm.netCents)}` : `亏了 ${fmt(-lm.netCents)}`}。`);
    } else if (rhythm.kind === 'monday' && ctx.lastWeek) {
      const lw = ctx.lastWeek;
      lines.push(`新的一周。上周进账 ${fmt(lw.incomeCents)}，支出 ${fmt(lw.expenseCents)}。`);
    }
    if (lines.length) {
      if (!omitCashLine) lines.push(cashLine());
      lines.push(todoLine());
      if (rhythm.kind === 'quarter_end' || rhythm.kind === 'year_end') {
        const qmTip = quickMethodLine();
        if (qmTip) lines.push(qmTip);
      }
      return { kind: rhythm.kind, hello, lines, closing };
    }
  }

  const ageDays = ctx.bookCreatedAt ? daysBetween(ctx.bookCreatedAt, ctx.today) : 99;
  if (ctx.maturityStage !== 'veteran' && (ctx.txCount < 10 || (ageDays < BREAKING_IN_DAYS && ctx.txCount < BREAKING_IN_ENTRIES))) {
    lines.push(`到现在你记了 ${ctx.txCount} 笔${ctx.lowConfidenceCount ? `，其中 ${ctx.lowConfidenceCount} 笔我不太确定分类，帮我看一下？` : '。'}`);
    if (!omitCashLine) lines.push(cashLine());
    lines.push(`小知识：${tipFor(ctx)}`);
    return { kind: 'breaking_in', hello, lines, closing };
  }

  if (!omitCashLine) lines.push(cashLine());
  lines.push(todoLine());
  const qmTip = quickMethodLine();
  if (qmTip) lines.push(qmTip);
  return { kind: 'normal', hello, lines, closing };
}

/** Three tappable questions above the command bar, chosen from what matters right now. Each one parses. */
export function suggestedQuestions(ctx) {
  const out = [];
  const ids = new Set((ctx.alerts || []).map((a) => a.probeId));
  if (ids.has('sales_tax_filing_due') || ctx.rhythm === 'quarter_end') out.push('这季要交多少税？');
  if (ids.has('overdue_invoices') || ctx.invoicingEnabled) out.push('谁欠我钱？');
  if (ctx.cashflow && ctx.cashflow.projectedCash30DaysCents < 0) out.push('现金够不够用？');
  out.push('这季要交多少税？', '这个月钱花哪了？', '过去 6 个月收入走势');
  return [...new Set(out)].slice(0, 3);
}

const TAX_FREQ_ZH = { monthly: '本月', quarterly: '本季', annual: '本年度' };
const PL_PERIOD_ZH = { month: '本月', quarter: '本季', year: '今年', custom: '所选期间' };
const PL_PREV_ZH = { month: '上月同期', quarter: '上季同期', year: '去年同期', custom: '上期同期' };

function bpsChangeText(bps, prevLabel) {
  if (bps === null || bps === undefined) return '';
  const pct = Math.round(Math.abs(bps) / 100);
  return `，比${prevLabel}${bps > 0 ? '↑' : bps < 0 ? '↓' : ''}${pct}%`;
}

/**
 * Deterministic rule-based direct colleague reply for status/metric questions (0 LLM tokens, 0 tab jump).
 * All figures come straight from `obb-core` `get_tax_and_cashflow_status`; no money math is done here.
 */
export function formatStatusAnswer(st, { focus = 'overview', rangeName = null } = {}, fmt, acctName = (c, n) => n || c) {
  const tax = st.salesTax || {};
  const cf = st.cashflow || {};
  const pl = st.profitAndLoss || {};
  const reg = !!st.book?.taxRegistered;

  if (focus === 'tax') {
    const label = rangeName || TAX_FREQ_ZH[tax.filingFrequency] || '本期';
    if (!reg) {
      const gt = tax.gstThreshold;
      const followUps = ['今年利润多少？', '现在能放心花多少？'];
      if (gt) {
        return {
          title: '销售税测算',
          tone: gt.mustRegister ? 'expense' : gt.approaching ? 'tax' : 'neutral',
          heroLabel: gt.mustRegister ? '已超 $30,000 销售税登记线' : '当前应交销售税（未登记）',
          heroValue: fmt(0),
          verdict: gt.mustRegister
            ? `过去 12 个月累计收入 ${fmt(gt.rollingRevenueCents)}，已超过 $30,000 法定门槛，需要尽快登记 GST/HST 税号。`
            : `这本账目前未登记销售税，本期应交 ${fmt(0)}。过去 12 个月收入 ${fmt(gt.rollingRevenueCents)}（占 $30,000 登记线的 ${gt.percentOfThreshold}%），距离必须登记还差 ${fmt(gt.remainingCents)}。`,
          rows: [
            { label: '近 12 个月累计营业收入', value: fmt(gt.rollingRevenueCents), tone: 'income' },
            { label: 'CRA 强制登记门槛', value: fmt(gt.thresholdCents) },
            { label: '距离登记线剩余额度', value: fmt(gt.remainingCents), tone: gt.mustRegister ? 'expense' : 'tax', bold: true },
          ],
          drillKind: null,
          followUps,
        };
      }
      return {
        title: '销售税测算',
        tone: 'neutral',
        heroLabel: '当前应交销售税（未登记）',
        heroValue: fmt(0),
        verdict: `这本账目前设为「未登记销售税」，不用向客户收税，也不用申报；买东西付的税已直接计入支出。${st.book?.country === 'CA' ? '一年收入快到 $30,000 登记线时我会提前提醒你。' : ''}`,
        rows: [],
        drillKind: null,
        followUps,
      };
    }
    const net = tax.netPayableCents ?? 0;
    const refund = net < 0;
    const dueStr = `${tax.filingFrequencyAssumed ? '预计 ' : ''}${tax.filingDueDate || '--'}`;
    const verdict = refund
      ? `买东西付的进项税比向客户收的税多，这期不用交税，申报后预计可退 ${fmt(-net)}（截止 ${dueStr}）。`
      : net === 0
        ? `${tax.periodStart} 至 ${tax.periodEnd} 目前收支相抵后应交税额为 ${fmt(0)}（申报截止 ${dueStr}）。`
        : `申报截止日 ${dueStr}。你账上现有现金 ${fmt(cf.cashCents)}，${cf.cashCents >= net ? '够付这笔税。' : '目前还不够覆盖这笔税，记得提前留出来。'}`;
    return {
      title: `${label}销售税测算`,
      tone: refund ? 'income' : 'tax',
      heroLabel: `${label}${refund ? '预计可退销售税' : '应留销售税'}（${tax.periodStart} 至 ${tax.periodEnd}）`,
      heroValue: refund ? `+${fmt(-net)}` : fmt(net),
      verdict,
      rows: [
        { label: '代收销售税（向客户收的）', value: fmt(tax.collectedCents), tone: 'tax' },
        { label: '− 进项税抵扣（买东西付的）', value: fmt(-tax.inputTaxCreditsCents), tone: 'income' },
        { label: refund ? '= 本期预计可退税' : '= 本期净应交销售税', value: refund ? `+${fmt(-net)}` : fmt(net), tone: refund ? 'income' : 'tax', bold: true },
        { label: '申报截止日', value: dueStr },
      ],
      footnote: tax.filingFrequencyAssumed ? '当前按季度申报估算；可在「设置 → 账本资料」改为月报或年报。' : '',
      drillKind: 'tax',
      drillLabel: '查税额分录',
      followUps: ['上季要交多少税？', '现在能放心花多少？'],
    };
  }

  if (focus === 'safe_spend') {
    const safeCents = cf.safeToSpendCents ?? cf.cashCents ?? 0;
    const taxReserveCents = cf.taxSetAsideCents ?? (reg && (tax.netPayableCents ?? 0) > 0 ? tax.netPayableCents : 0);
    const ccOwing = cf.creditCardOwingCents ?? 0;
    return {
      title: '可放心动用现金',
      tone: safeCents < 0 ? 'expense' : 'income',
      heroLabel: '扣除卡债与应留税款后可放心花',
      heroValue: fmt(safeCents),
      verdict: safeCents < 0
        ? `扣除信用卡待还和应留税款后还差 ${fmt(-safeCents)}，近期先别添置大件，优先催回欠款。`
        : `把信用卡待还和该留给税务局的钱先扣出来后，你手上还能放心动用 ${fmt(safeCents)}（30 天后预计现金 ${fmt(cf.projectedCash30DaysCents)}）。`,
      rows: [
        { label: '银行与现金余额', value: fmt(cf.cashCents) },
        { label: '− 信用卡待还欠款', value: fmt(-ccOwing), tone: ccOwing > 0 ? 'expense' : undefined },
        { label: reg ? '− 应留销售税准备金' : '− 应留销售税（未登记）', value: fmt(-taxReserveCents), tone: taxReserveCents > 0 ? 'tax' : undefined },
        { label: '= 现在可放心动用', value: fmt(safeCents), tone: safeCents < 0 ? 'expense' : 'income', bold: true },
      ],
      drillKind: 'cash',
      drillLabel: '查现金流水',
      followUps: ['这季要交多少税？', '谁欠我钱？'],
    };
  }

  if (focus === 'cash') {
    const worry = cf.projectedCash30DaysCents < 0 ? '30 天后预计会变负数，要留意催款或控制支出。'
      : cf.cashCents < 0 ? '当前账面是负数，先看看是否有收入还没记。'
      : cf.receivableOverdueCents > 0 ? `另有 ${fmt(cf.receivableOverdueCents)} 逾期发票没算进预计，催回来会更宽裕。`
      : '目前现金流稳健，够正常周转。';
    return {
      title: '现金与 30 天预计',
      tone: cf.projectedCash30DaysCents < 0 || cf.cashCents < 0 ? 'expense' : 'income',
      heroLabel: '现在手上的现金',
      heroValue: fmt(cf.cashCents),
      verdict: `30 天后预计可用 ${fmt(cf.projectedCash30DaysCents)}。${worry}`,
      rows: [
        { label: '银行与现金余额', value: fmt(cf.cashCents) },
        { label: '− 信用卡待还欠款', value: fmt(-cf.creditCardOwingCents), tone: cf.creditCardOwingCents > 0 ? 'expense' : undefined },
        { label: '+ 30 天内到期应收发票', value: fmt(cf.receivableDueNext30DaysCents, { sign: true }), tone: cf.receivableDueNext30DaysCents > 0 ? 'income' : undefined },
        { label: '= 30 天后预计现金', value: fmt(cf.projectedCash30DaysCents), tone: cf.projectedCash30DaysCents < 0 ? 'expense' : 'income', bold: true },
      ],
      footnote: cf.safeToSpendCents !== undefined ? `扣除卡债和应留税后可放心花 ${fmt(cf.safeToSpendCents)}` : '',
      drillKind: 'cash',
      drillLabel: '查现金流水',
      followUps: ['现在能放心花多少？', '谁欠我钱？'],
    };
  }

  if (focus === 'profit') {
    const pLabel = pl.fiscalYear ? `FY${pl.fiscalYear}` : (PL_PERIOD_ZH[pl.period] || '本期');
    const prevLabel = pl.fiscalYear ? `FY${pl.fiscalYear - 1}` : (PL_PREV_ZH[pl.period] || '上期同期');
    const chg = bpsChangeText(pl.changeBps?.net, prevLabel);
    const drv = pl.expenseDrivers?.[0];
    const drvNote = drv && drv.deltaCents !== 0
      ? `变化最大的支出是「${acctName(drv.code ?? drv.accountCode, drv.name)}」，比${prevLabel}${drv.deltaCents > 0 ? '多了' : '少了'} ${fmt(Math.abs(drv.deltaCents))}。`
      : '';
    const head = pl.netCents > 0 ? `${pLabel}净赚 ${fmt(pl.netCents)}`
      : pl.netCents < 0 ? `${pLabel}净亏 ${fmt(-pl.netCents)}`
      : `${pLabel}目前收支刚好持平`;
    return {
      title: `${pLabel}利润与收支`,
      tone: pl.netCents < 0 ? 'expense' : 'income',
      heroLabel: `${pLabel}净利润（${pl.periodStart} 至 ${pl.periodEnd}）`,
      heroValue: fmt(pl.netCents, { sign: true }),
      verdict: `${head}${chg}。${drvNote ? ` ${drvNote}` : ''}`.trim(),
      rows: [
        { label: '不含税收入', value: fmt(pl.revenueCents), tone: 'income' },
        { label: '− 不含税支出', value: fmt(-pl.expenseCents), tone: 'expense' },
        { label: `= ${pLabel}净利润`, value: fmt(pl.netCents, { sign: true }), tone: pl.netCents < 0 ? 'expense' : 'income', bold: true },
      ],
      drillKind: 'profit',
      drillLabel: '查收支分录',
      followUps: ['这个月钱花哪了？', pl.period === 'year' ? '这个月赚了多少钱？' : '今年利润多少？'],
    };
  }

  if (focus === 'accounts') {
    const accts = st.accountBalances || [];
    const cashCents = cf.cashCents ?? 0;
    return {
      title: '各账户当前余额',
      tone: cashCents < 0 ? 'expense' : 'income',
      heroLabel: '银行与现金合计',
      heroValue: fmt(cashCents),
      verdict: accts.length
        ? `当前共 ${accts.length} 个活跃科目有余额，信用卡待还 ${fmt(cf.creditCardOwingCents ?? 0)}，客户未收 ${fmt(cf.receivableCents ?? 0)}。`
        : '目前还没有科目余额变动。',
      rows: accts.slice(0, 8).map((a) => ({
        label: `${acctName(a.code, a.name)}`,
        value: fmt(a.balanceCents),
        tone: ['2200', '1200', '2210', '1210', '2220'].includes(a.code)
          ? 'tax'
          : a.kind === 'liability' && a.balanceCents > 0
            ? 'expense'
            : a.kind === 'asset' && a.balanceCents > 0
              ? 'income'
              : undefined,
      })),
      drillKind: 'cash',
      drillLabel: '查账户流水',
      followUps: ['现在能放心花多少？', '这季要交多少税？'],
    };
  }

  if (focus === 'duplicates') {
    const dup = st.duplicateSuspects || { groupCount: 0, redundantCents: 0, groups: [] };
    const followUps = ['这个月钱花哪了？', '这季要交多少税？'];
    if (!dup.groupCount) {
      return {
        title: '重复记账排查',
        tone: 'income',
        heroLabel: '疑似重复支出',
        heroValue: '0 笔',
        verdict: '帮你扫了一遍全部已入账支出，没有发现同一天同金额的疑似重复记账。',
        rows: [],
        drillKind: null,
        followUps,
      };
    }
    return {
      title: '重复记账排查',
      tone: 'expense',
      heroLabel: `发现 ${dup.groupCount} 组疑似重复支出`,
      heroValue: fmt(dup.redundantCents),
      verdict: `共有 ${dup.groupCount} 组同一天、同金额的支出，疑似多记了 ${fmt(dup.redundantCents)}，建议核对小票。`,
      rows: (dup.groups || []).map((g) => {
        const cats = (g.categories || []).map((c) => acctName(c.code, c.name)).filter(Boolean).join(' / ');
        const tag = g.label && (!cats || g.label !== g.categories?.[0]?.name) ? `${cats ? `${cats} · ` : ''}${g.label}` : cats;
        return {
          label: `${g.date} · 同日 ${g.count} 笔 ${fmt(g.eachCents)}${tag ? `（${tag}）` : ''}`,
          value: `多出 ${fmt(g.redundantCents)}`,
          tone: 'expense',
        };
      }),
      drillKind: 'profit',
      drillLabel: '去账本核对',
      followUps,
    };
  }

  if (focus === 'mileage') {
    const m = st.mileage || {};
    const followUps = ['这季要交多少税？', '今年利润多少？'];
    if (!m.enabled) {
      return {
        title: '本年里程抵扣',
        tone: 'neutral',
        heroLabel: '里程抵扣（未启用）',
        heroValue: fmt(0),
        verdict: '还没启用「里程抵扣」模块。直接在下方输入「今天开车 40 公里去工地」，或在「工具箱」开启后就能自动按税局标准算抵扣。',
        rows: [],
        drillKind: null,
        followUps,
      };
    }
    const unitLabel = m.unit === 'mile' ? '英里' : '公里';
    return {
      title: `${m.year} 年里程抵扣`,
      tone: 'income',
      heroLabel: `${m.year} 年累计可抵扣金额`,
      heroValue: fmt(m.deductionCents),
      verdict: `今年已记录 ${m.trips} 趟业务出行，共 ${m.distance} ${unitLabel}，按税局分段标准可抵扣 ${fmt(m.deductionCents)}。`,
      rows: [
        { label: '本年已记趟数', value: `${m.trips} 趟` },
        { label: '累计业务里程', value: `${m.distance} ${unitLabel}` },
        { label: '= 可抵扣金额', value: fmt(m.deductionCents), tone: 'income', bold: true },
      ],
      drillKind: null,
      followUps,
    };
  }

  return {
    title: '账本核心数字速览',
    tone: 'neutral',
    heroLabel: '现在手上的现金',
    heroValue: fmt(cf.cashCents),
    verdict: `30 天后预计现金 ${fmt(cf.projectedCash30DaysCents)}；${reg ? `本期应留销售税 ${fmt(tax.netPayableCents)}（${tax.filingDueDate} 截止）` : '未登记销售税'}。`,
    rows: [
      { label: '客户欠我（未收发票）', value: fmt(cf.receivableCents), tone: cf.receivableOverdueCents > 0 ? 'expense' : 'income' },
      { label: reg ? `本期应留销售税（${tax.filingDueDate} 截止）` : '销售税（未登记）', value: reg ? fmt(tax.netPayableCents) : fmt(0), tone: reg ? 'tax' : undefined },
      { label: `本期净利润（${pl.periodStart} 起）`, value: fmt(pl.netCents, { sign: true }), tone: pl.netCents < 0 ? 'expense' : 'income', bold: true },
    ],
    drillKind: 'cash',
    drillLabel: '查现金流水',
    followUps: ['这季要交多少税？', '这个月赚了多少钱？'],
  };
}

/** Polite 1-tap bilingual payment collection draft for an overdue invoice. */
export function buildCollectionDraft(inv, meta, fmt) {
  const sender = (meta?.bookName || meta?.ownerName || '').trim();
  const who = (inv?.customerName || '您好').trim();
  const doc = inv?.docNumber || '';
  const amt = fmt(inv?.owingCents ?? 0);
  const due = inv?.dueDate ?? '';
  const days = inv?.daysOverdue ?? 0;
  return {
    zh: `你好 ${who}，跟进一下发票 ${doc}（未收金额 ${amt}，原定 ${due} 到期，已逾期 ${days} 天）。方便时请安排付款；如已转出请忽略，谢谢！${sender ? `—— ${sender}` : ''}`,
    en: `Hi ${who}, just a friendly follow-up on invoice ${doc} (${amt}, due ${due}, ${days} days past due). Please let me know when payment is arranged, or disregard if already sent. Thank you!${sender ? ` — ${sender}` : ''}`,
  };
}

const FOOD_MERCHANT_RE = /tim hortons|starbucks|earls|cafe|coffee|restaurant|uber eats|doordash|餐|饭|咖啡/i;
const MIXED_STORE_RE = /costco|amazon|walmart|canadian tire/i;

/** Plain-language 1-tap category choices for ambiguous expense proposals. */
export function categoryQuickChoices(payload = {}, industry = 'other') {
  const p = payload || {};
  const isFood = FOOD_MERCHANT_RE.test(p.merchant || p.memo || '');
  const isMixed = MIXED_STORE_RE.test(p.merchant || '');
  const needsChoice = (p.confidence ?? 1) < 0.9 || p.expenseAccount === '9270' || isFood || isMixed;
  if (!needsChoice) return [];

  const byInd = {
    contractor: [{ code: '8810', label: '工地材料 / 工具' }, { code: '9281', label: '车辆 / 油费' }, { code: '8523', label: '请客户吃饭' }],
    food: [{ code: '8320', label: '食材酒水进货' }, { code: '8812', label: '餐盒与打包耗材' }, { code: '8910', label: '房租与水电燃气' }],
    beauty: [{ code: '8320', label: '美护产品与耗材' }, { code: '8518', label: '技师提成与外包' }, { code: '8910', label: '门店房租水电' }],
    rideshare: [{ code: '9282', label: '加油充电与保养' }, { code: '8690', label: '车险与高速停车' }, { code: '8523', label: '请客户吃饭' }],
    ecommerce: [{ code: '8320', label: '商品采购拿货' }, { code: '9275', label: '物流快递与仓储' }, { code: '8521', label: '平台佣金与投流' }],
    retail: [{ code: '8320', label: '店内商品进货' }, { code: '8910', label: '铺面房租水电' }, { code: '8812', label: '包装袋与耗材' }],
    landlord: [{ code: '8960', label: '房屋维修与保养' }, { code: '8910', label: '物业地税与水暖' }, { code: '8518', label: '保洁与托管费' }],
  };
  const choices = isFood
    ? [
        { code: '8523', label: '请客户吃饭（抵50%）' },
        { code: '9270', label: '日常工作餐' },
      ]
    : (byInd[industry] || [
        { code: '8810', label: '办公用品 / 耗材' },
        { code: '8811', label: '软件 / 订阅服务' },
        { code: '8523', label: '请客户吃饭' },
      ]);

  const seen = new Set();
  return choices
    .filter((c) => !seen.has(c.code) && seen.add(c.code))
    .map((c) => ({ code: c.code, label: c.label, current: c.code === p.expenseAccount }));
}

/** Format `cfo.whatIf` kernel output into the colleague answer card view shape. */
export function formatWhatIfAnswer(res, fmt) {
  if (res?.scenario === 'equipment_purchase') {
    const risk = res.riskLevel;
    return {
      title: '购置设备现金与抵税推演',
      tone: risk === 'high' ? 'expense' : 'income',
      heroLabel: '买完后账上剩余现金',
      heroValue: fmt(res.cashAfterPurchaseCents),
      verdict: risk === 'high'
        ? `现在全款买压力偏大：付完含税 ${fmt(res.grossOutflowCents)} 后现金剩 ${fmt(res.cashAfterPurchaseCents)}（30 天预计 ${fmt(res.projectedCash30DaysAfterCents)}），建议先催回欠款或分期。`
        : `买得起：付完含税 ${fmt(res.grossOutflowCents)} 后账上还剩 ${fmt(res.cashAfterPurchaseCents)}。${res.itcDeductionCents > 0 ? `当期报税可直接抵回销售税 ${fmt(res.itcDeductionCents)}，实际净掏 ${fmt(res.netCashOutflowCents)}。` : ''}`,
      rows: [
        { label: '设备含税总支出', value: fmt(-res.grossOutflowCents), tone: 'expense' },
        { label: '+ 可抵回进项销售税 (ITC)', value: fmt(res.itcDeductionCents, { sign: true }), tone: 'tax' },
        { label: '= 实际净现金成本', value: fmt(res.netCashOutflowCents), bold: true },
        { label: '购买后 30 天预计现金', value: fmt(res.projectedCash30DaysAfterCents), tone: res.projectedCash30DaysAfterCents < 0 ? 'expense' : 'income' },
      ],
      footnote: '年底前购入并投入使用的设备，还可计入当年折旧（CCA / Section 179）抵减所得税。',
      followUps: ['现在能放心花多少？', '这季要交多少税？'],
    };
  }

  if (res?.scenario === 'hire_employee') {
    const runwayStr = res.runwayMonthsAfter == null ? '现金流保持正数' : `现金够撑约 ${Number(res.runwayMonthsAfter).toFixed(1)} 个月`;
    return {
      title: '招人成本与现金跑道推演',
      tone: res.riskLevel === 'high' ? 'expense' : 'income',
      heroLabel: '包含雇主法定社保后的月总成本',
      heroValue: fmt(res.monthlyAdditionalOutflowCents),
      verdict: res.riskLevel === 'high'
        ? `暂时不建议全职扩招：加上雇主 CPP/EI（或 FICA）后每月总支出增加 ${fmt(res.monthlyAdditionalOutflowCents)}，${runwayStr}，建议先按项目外包。`
        : `现金流撑得住：员工税前月薪 ${fmt(res.monthlyGrossCents)}，加上雇主法定缴纳 ${fmt(res.monthlyEmployerContribCents)}，每月实付总成本 ${fmt(res.monthlyAdditionalOutflowCents)}（${runwayStr}）。`,
      rows: [
        { label: '员工税前月薪', value: fmt(res.monthlyGrossCents) },
        { label: '+ 雇主法定社保税费', value: fmt(res.monthlyEmployerContribCents), tone: 'tax' },
        { label: '= 老板每月真实总支出', value: fmt(res.monthlyAdditionalOutflowCents), tone: 'expense', bold: true },
        { label: '员工到手净工资（每期）', value: fmt(res.perPeriodNetPayCents), tone: 'income' },
      ],
      followUps: ['现在能放心花多少？', '今年利润多少？'],
    };
  }

  if (res?.scenario === 'compare_gst_quick_vs_regular') {
    const quickBetter = res.recommendedMethod === 'quick' && res.eligibleUnder400kThreshold;
    return {
      title: `${res.year} 年简易计税 vs 常规计税`,
      tone: quickBetter && res.estimatedSavingsCents > 0 ? 'income' : 'tax',
      heroLabel: quickBetter ? '改用简易法预计每年少交税' : '常规实报实销法更划算',
      heroValue: fmt(res.estimatedSavingsCents),
      verdict: !res.eligibleUnder400kThreshold
        ? `本年含税营业额 ${fmt(res.grossTaxableSalesCents)} 已超 $400,000 上限，只能用常规法申报。`
        : quickBetter
          ? `你进项支出较少，若向税局申请简易计税法（Quick Method），本年只需交 ${fmt(res.quickPayableCents)}，比常规法少交 ${fmt(res.estimatedSavingsCents)}。`
          : `你采购进项抵扣较多，继续用常规法（应交 ${fmt(res.regularPayableCents)}）比简易法省 ${fmt(res.estimatedSavingsCents)}。`,
      rows: [
        { label: '常规法净应交（代收 − 进项）', value: fmt(res.regularPayableCents), tone: 'tax' },
        { label: '简易法应交（按优惠固定率）', value: fmt(res.quickPayableCents), tone: 'tax' },
        { label: '= 两种方法差额', value: fmt(res.estimatedSavingsCents), tone: 'income', bold: true },
      ],
      followUps: ['这季要交多少税？', '今年利润多少？'],
    };
  }

  return {
    title: '财务推演结果',
    tone: 'neutral',
    heroLabel: '',
    heroValue: '',
    verdict: '',
    rows: [],
    followUps: ['现在能放心花多少？', '这季要交多少税？'],
  };
}
