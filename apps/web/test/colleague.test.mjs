import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  INDUSTRIES,
  buildCollectionDraft,
  buildGreeting,
  categoryQuickChoices,
  formatStatusAnswer,
  formatWhatIfAnswer,
  rhythmOf,
  suggestedQuestions,
  summaryRanges,
  tipFor,
} from '../src/colleague.mjs';
import { parseCommand } from '../src/quick-parse.mjs';

const fmt = (c) => `$${(c / 100).toFixed(2)}`;
// 2026-11-18 is a Wednesday, not near a quarter or year end.
const base = {
  today: '2026-11-18', hour: 8, profile: { ownerName: 'JOSHUA', industry: 'contractor', moneyChannels: ['bank'] },
  lastOpenDate: '2026-11-17', bookCreatedAt: '2026-01-05', txCount: 120,
  cashflow: { cashCents: 1248000, projectedCash30DaysCents: 1890000, receivableOverdueCents: 0 },
  alerts: [], pendingCount: 0, lowConfidenceCount: 0, sinceLastOpen: null, lastWeek: null, lastMonth: null,
  fiscalYearEndMonth: 12, taxRegistered: true,
};
const g = (over) => buildGreeting({ ...base, ...over }, fmt);

test('normal day: greets by name, cash in one line, says when nothing to do', () => {
  const r = g({});
  assert.equal(r.kind, 'normal');
  assert.equal(r.hello, '早，JOSHUA。');
  assert.equal(r.lines[0], '手上 $12480.00，30 天后预计 $18900.00，不用担心。');
  assert.equal(r.lines[1], '今天没有要你处理的事。');
});

test('no name: no salutation name', () => {
  assert.equal(g({ profile: {}, hour: 15 }).hello, '下午好。');
});

test('urgent probe goes first, before anything else', () => {
  const r = g({ alerts: [{ severity: 'info', title: 'x' }, { severity: 'action_required', title: 'HST 还有 5 天截止' }], lastOpenDate: '2026-10-01' });
  assert.equal(r.kind, 'urgent');
  assert.equal(r.lines[0], '先说急事：HST 还有 5 天截止。');
  assert.match(r.lines[2], /另外还有 1 件事/);
});

test('pending cards are never the urgent headline', () => {
  const r = g({ alerts: [{ severity: 'action_required', probeId: 'pending_ai_proposals', title: '1 张卡片等你确认' }], pendingCount: 1 });
  assert.equal(r.kind, 'normal');
});

test('away > 7 days: catch-up summary from kernel totals', () => {
  const r = g({ lastOpenDate: '2026-11-06', sinceLastOpen: { count: 9, incomeCents: 820000, expenseCents: 310000 }, alerts: [{ severity: 'warning', title: 'a' }] });
  assert.equal(r.kind, 'away');
  assert.equal(r.lines[0], '好久不见，你离开了 12 天。');
  assert.equal(r.lines[1], '这段时间记了 9 笔：进账 $8200.00，支出 $3100.00。');
  assert.match(r.lines[3], /先补 1 件事/);
});

test('breaking-in period: counts unsure entries and gives a tip', () => {
  const r = g({ bookCreatedAt: '2026-11-10', txCount: 12, lowConfidenceCount: 2 });
  assert.equal(r.kind, 'breaking_in');
  assert.match(r.lines[0], /记了 12 笔，其中 2 笔我不太确定/);
  assert.match(r.lines[2], /^小知识：/);
});

test('empty book: one first-week job', () => {
  const r = g({ txCount: 0 });
  assert.equal(r.kind, 'empty');
  assert.match(r.lines[0], /有小票就拍给我/);
});

test('cash worry wording follows kernel numbers only', () => {
  assert.match(g({ cashflow: { cashCents: 100, projectedCash30DaysCents: -500, receivableOverdueCents: 0 } }).lines[0], /可能不够用/);
  assert.match(g({ cashflow: { cashCents: 100, projectedCash30DaysCents: 500, receivableOverdueCents: 320000 } }).lines[0], /\$3200.00 逾期/);
});

test('rhythm: year end > quarter end > month start > Monday', () => {
  assert.deepEqual(rhythmOf('2026-12-10', 12), { kind: 'year_end', daysLeft: 21 });
  assert.deepEqual(rhythmOf('2026-09-20', 12), { kind: 'quarter_end', daysLeft: 10 });
  assert.deepEqual(rhythmOf('2026-09-20', 9), { kind: 'year_end', daysLeft: 10 });
  assert.deepEqual(rhythmOf('2026-11-02', 12), { kind: 'month_start' });
  assert.deepEqual(rhythmOf('2026-11-09', 12), { kind: 'monday' });
  assert.equal(rhythmOf('2026-11-18', 12), null);
  assert.deepEqual(rhythmOf('2026-01-10', 6), null);
});

test('month start and Monday reports use kernel period totals', () => {
  const m = g({ today: '2026-11-02', lastMonth: { incomeCents: 500000, expenseCents: 700000, netCents: -200000 } });
  assert.equal(m.kind, 'month_start');
  assert.equal(m.lines[0], '上个月进账 $5000.00，支出 $7000.00，亏了 $2000.00。');
  const w = g({ today: '2026-11-09', lastWeek: { incomeCents: 100, expenseCents: 50, netCents: 50 } });
  assert.equal(w.kind, 'monday');
  assert.match(w.lines[0], /上周进账 \$1.00，支出 \$0.50/);
});

test('summary ranges', () => {
  assert.deepEqual(summaryRanges('2026-11-18'), {
    lastWeek: { date_from: '2026-11-09', date_to: '2026-11-15' },
    lastMonth: { date_from: '2026-10-01', date_to: '2026-10-31' },
  });
  assert.equal(summaryRanges('2026-01-05').lastMonth.date_to, '2025-12-31');
});

test('tips are tied to the owner profile', () => {
  const t = tipFor({ ...base, taxRegistered: false, profile: {} });
  assert.ok(typeof t === 'string' && t.length > 5);
});

test('every suggested question is understood by the command bar', () => {
  const qs = [
    ...suggestedQuestions({ alerts: [{ probeId: 'sales_tax_filing_due' }, { probeId: 'overdue_invoices' }], cashflow: { projectedCash30DaysCents: -1 } }),
    ...suggestedQuestions({ alerts: [] }),
  ];
  assert.equal(suggestedQuestions({ alerts: [] }).length, 3);
  for (const q of qs) {
    const r = parseCommand(q, { today: '2026-11-18' });
    assert.ok(!r.error && ['query_ledger', 'get_tax_and_cashflow_status'].includes(r.tool), `${q} → ${JSON.stringify(r)}`);
  }
});

test('formatStatusAnswer builds direct 0-token colleague replies from kernel numbers', () => {
  const fmtSigned = (c, { sign = false } = {}) => {
    const abs = `$${(Math.abs(c) / 100).toFixed(2)}`;
    return c < 0 ? `-${abs}` : sign && c > 0 ? `+${abs}` : abs;
  };
  const st = {
    book: { country: 'CA', taxRegistered: true },
    salesTax: {
      periodStart: '2026-10-01', periodEnd: '2026-12-31',
      collectedCents: 210000, inputTaxCreditsCents: 26000, netPayableCents: 184000,
      filingDueDate: '2027-01-31', filingFrequency: 'quarterly', filingFrequencyAssumed: false,
    },
    cashflow: {
      cashCents: 1248000, creditCardOwingCents: 120000,
      receivableCents: 320000, receivableDueNext30DaysCents: 200000,
      receivableOverdueCents: 0, projectedCash30DaysCents: 1328000,
    },
    profitAndLoss: {
      period: 'month', periodStart: '2026-11-01', periodEnd: '2026-11-21',
      revenueCents: 900000, expenseCents: 350000, netCents: 550000,
      changeBps: { net: 1800 },
      expenseDrivers: [{ code: '8810', name: 'Office Supplies', deltaCents: 42000 }],
    },
    mileage: { enabled: true, year: '2026', trips: 12, distance: 480.5, unit: 'km', deductionCents: 34596 },
  };

  const taxView = formatStatusAnswer(st, { focus: 'tax' }, fmtSigned);
  assert.equal(taxView.tone, 'tax');
  assert.equal(taxView.heroValue, '$1840.00');
  assert.match(taxView.verdict, /2027-01-31/);
  assert.match(taxView.verdict, /够付这笔税/);
  assert.equal(taxView.rows.length, 4);

  const refundView = formatStatusAnswer({ ...st, salesTax: { ...st.salesTax, netPayableCents: -35000 } }, { focus: 'tax' }, fmtSigned);
  assert.equal(refundView.tone, 'income');
  assert.equal(refundView.heroValue, '+$350.00');
  assert.match(refundView.verdict, /可退 \$350\.00/);

  const unregView = formatStatusAnswer({ ...st, book: { country: 'CA', taxRegistered: false } }, { focus: 'tax' }, fmtSigned);
  assert.equal(unregView.heroValue, '$0.00');
  assert.match(unregView.verdict, /未登记销售税/);

  const cashView = formatStatusAnswer(st, { focus: 'cash' }, fmtSigned);
  assert.equal(cashView.heroValue, '$12480.00');
  assert.match(cashView.verdict, /\$13280\.00/);

  const profitView = formatStatusAnswer(st, { focus: 'profit' }, fmtSigned, (_c, n) => n);
  assert.equal(profitView.heroValue, '+$5500.00');
  assert.match(profitView.verdict, /↑18%/);
  assert.match(profitView.verdict, /Office Supplies/);

  const mileView = formatStatusAnswer(st, { focus: 'mileage' }, fmtSigned);
  assert.equal(mileView.heroValue, '$345.96');
  assert.match(mileView.verdict, /12 趟/);

  // Every focus produces 2 contextual followUps
  for (const v of [taxView, refundView, unregView, cashView, profitView, mileView]) {
    assert.equal(v.followUps.length, 2);
  }
  const overviewView = formatStatusAnswer(st, { focus: 'overview' }, fmtSigned);
  assert.deepEqual(overviewView.followUps, ['这季要交多少税？', '这个月赚了多少钱？']);
});

test('formatStatusAnswer covers safe_spend, gstThreshold, accounts, duplicates, and all followUps', () => {
  const fmtSigned = (c, { sign = false } = {}) => {
    const abs = `$${(Math.abs(c) / 100).toFixed(2)}`;
    return c < 0 ? `-${abs}` : sign && c > 0 ? `+${abs}` : abs;
  };
  const st = {
    book: { country: 'CA', taxRegistered: true },
    salesTax: {
      periodStart: '2026-10-01', periodEnd: '2026-12-31',
      collectedCents: 210000, inputTaxCreditsCents: 26000, netPayableCents: 184000,
      filingDueDate: '2027-01-31', filingFrequency: 'quarterly', filingFrequencyAssumed: false,
    },
    cashflow: {
      cashCents: 1248000, creditCardOwingCents: 120000,
      receivableCents: 320000, receivableDueNext30DaysCents: 200000,
      receivableOverdueCents: 0, projectedCash30DaysCents: 1328000,
      safeToSpendCents: 944000, taxSetAsideCents: 184000,
    },
    profitAndLoss: {
      period: 'year', periodStart: '2026-01-01', periodEnd: '2026-11-21',
      revenueCents: 5000000, expenseCents: 2000000, netCents: 3000000,
    },
    accountBalances: [
      { code: '1000', name: 'Bank Chequing', kind: 'asset', balanceCents: 1248000 },
      { code: '1200', name: 'Accounts Receivable', kind: 'asset', balanceCents: 320000 },
      { code: '2100', name: 'Credit Card', kind: 'liability', balanceCents: 120000 },
      { code: '2200', name: 'GST/HST Payable', kind: 'liability', balanceCents: 184000 },
    ],
    duplicateSuspects: {
      groupCount: 1,
      redundantCents: 4500,
      groups: [{ date: '2026-11-12', count: 2, eachCents: 4500, redundantCents: 4500 }],
    },
    mileage: { enabled: false },
  };

  // safe_spend positive & negative
  const safeOk = formatStatusAnswer(st, { focus: 'safe_spend' }, fmtSigned);
  assert.equal(safeOk.tone, 'income');
  assert.equal(safeOk.title, '可放心动用现金');
  assert.equal(safeOk.heroValue, '$9440.00');
  assert.equal(safeOk.rows.length, 4);
  assert.equal(safeOk.rows[2].label, '− 应留销售税准备金');
  assert.equal(safeOk.rows[2].value, '-$1840.00');
  assert.equal(safeOk.drillKind, 'cash');
  assert.deepEqual(safeOk.followUps, ['这季要交多少税？', '谁欠我钱？']);

  const safeNeg = formatStatusAnswer(
    { ...st, book: { country: 'CA', taxRegistered: false }, cashflow: { ...st.cashflow, safeToSpendCents: -25000, taxSetAsideCents: 0 } },
    { focus: 'safe_spend' },
    fmtSigned,
  );
  assert.equal(safeNeg.tone, 'expense');
  assert.equal(safeNeg.heroValue, '-$250.00');
  assert.match(safeNeg.verdict, /还差 \$250\.00/);
  assert.equal(safeNeg.rows[2].label, '− 应留销售税（未登记）');

  // cash footnote mentions safeToSpendCents
  const cashWithSafe = formatStatusAnswer(st, { focus: 'cash' }, fmtSigned);
  assert.match(cashWithSafe.footnote, /扣除卡债和应留税后可放心花 \$9440\.00/);
  assert.deepEqual(cashWithSafe.followUps, ['现在能放心花多少？', '谁欠我钱？']);

  // profit year period flips followUp to month
  const profitYear = formatStatusAnswer(st, { focus: 'profit' }, fmtSigned);
  assert.deepEqual(profitYear.followUps, ['这个月钱花哪了？', '这个月赚了多少钱？']);

  // unregistered CA gstThreshold: approaching vs mustRegister
  const gtApproaching = formatStatusAnswer(
    {
      ...st,
      book: { country: 'CA', taxRegistered: false },
      salesTax: {
        gstThreshold: {
          rollingRevenueCents: 2600000,
          thresholdCents: 3000000,
          remainingCents: 400000,
          percentOfThreshold: 87,
          approaching: true,
          mustRegister: false,
        },
      },
    },
    { focus: 'tax' },
    fmtSigned,
  );
  assert.equal(gtApproaching.tone, 'tax');
  assert.equal(gtApproaching.heroLabel, '当前应交销售税（未登记）');
  assert.equal(gtApproaching.heroValue, '$0.00');
  assert.match(gtApproaching.verdict, /占 \$30,000 登记线的 87%/);
  assert.match(gtApproaching.verdict, /还差 \$4000\.00/);
  assert.equal(gtApproaching.rows.length, 3);
  assert.deepEqual(gtApproaching.followUps, ['今年利润多少？', '现在能放心花多少？']);

  const gtExceeded = formatStatusAnswer(
    {
      ...st,
      book: { country: 'CA', taxRegistered: false },
      salesTax: {
        gstThreshold: {
          rollingRevenueCents: 3250000,
          thresholdCents: 3000000,
          remainingCents: 0,
          percentOfThreshold: 108,
          approaching: false,
          mustRegister: true,
        },
      },
    },
    { focus: 'tax' },
    fmtSigned,
  );
  assert.equal(gtExceeded.tone, 'expense');
  assert.equal(gtExceeded.heroLabel, '已超 $30,000 销售税登记线');
  assert.match(gtExceeded.verdict, /尽快登记 GST\/HST 税号/);
  assert.equal(gtExceeded.rows[2].tone, 'expense');
  assert.deepEqual(gtExceeded.followUps, ['今年利润多少？', '现在能放心花多少？']);

  // accounts
  const acctsView = formatStatusAnswer(st, { focus: 'accounts' }, fmtSigned, (c, n) => `${c} ${n}`);
  assert.equal(acctsView.title, '各账户当前余额');
  assert.equal(acctsView.tone, 'income');
  assert.equal(acctsView.heroValue, '$12480.00');
  assert.equal(acctsView.rows.length, 4);
  assert.equal(acctsView.rows[0].tone, 'income');
  assert.equal(acctsView.rows[1].tone, 'tax');
  assert.equal(acctsView.rows[2].tone, 'expense');
  assert.equal(acctsView.rows[3].tone, 'tax');
  assert.equal(acctsView.drillKind, 'cash');
  assert.deepEqual(acctsView.followUps, ['现在能放心花多少？', '这季要交多少税？']);

  // duplicates >0 and 0
  const dupSome = formatStatusAnswer(st, { focus: 'duplicates' }, fmtSigned);
  assert.equal(dupSome.tone, 'expense');
  assert.equal(dupSome.heroLabel, '发现 1 组疑似重复支出');
  assert.equal(dupSome.heroValue, '$45.00');
  assert.equal(dupSome.rows.length, 1);
  assert.match(dupSome.rows[0].label, /2026-11-12 · 同日 2 笔 \$45\.00/);
  assert.equal(dupSome.drillKind, 'profit');
  assert.deepEqual(dupSome.followUps, ['这个月钱花哪了？', '这季要交多少税？']);

  const dupNone = formatStatusAnswer({ ...st, duplicateSuspects: { groupCount: 0, redundantCents: 0, groups: [] } }, { focus: 'duplicates' }, fmtSigned);
  assert.equal(dupNone.tone, 'income');
  assert.equal(dupNone.heroValue, '0 笔');
  assert.equal(dupNone.rows.length, 0);
  assert.equal(dupNone.drillKind, null);
  assert.deepEqual(dupNone.followUps, ['这个月钱花哪了？', '这季要交多少税？']);

  // mileage disabled also has followUps
  const mileDisabled = formatStatusAnswer(st, { focus: 'mileage' }, fmtSigned);
  assert.deepEqual(mileDisabled.followUps, ['这季要交多少税？', '今年利润多少？']);
});

test('mature imported book is normal even on day 0, slow starter < 10 tx stays breaking_in, omitCashLine & quickMethodSavingsCents work', () => {
  const mature = buildGreeting({ ...base, bookCreatedAt: base.today, txCount: 963 }, fmt);
  assert.equal(mature.kind, 'normal');
  assert.equal(mature.lines.length, 2);

  const slowStarter = g({ bookCreatedAt: '2026-01-05', txCount: 5 });
  assert.equal(slowStarter.kind, 'breaking_in');

  const omitted = buildGreeting({ ...base, bookCreatedAt: base.today, txCount: 963, quickMethodSavingsCents: 42500 }, fmt, { omitCashLine: true });
  assert.equal(omitted.kind, 'normal');
  assert.equal(omitted.lines.length, 2);
  assert.equal(omitted.lines[0], '今天没有要你处理的事。');
  assert.match(omitted.lines[1], /^省税提示：.*\$425\.00/);

  // Threshold <= $100 (10000 cents) should not trigger quickMethod tip; quarter_end > 10000 should
  const belowThreshold = buildGreeting({ ...base, quickMethodSavingsCents: 10000 }, fmt, { omitCashLine: true });
  assert.equal(belowThreshold.lines.length, 1);

  const quarterEndTip = buildGreeting({ ...base, today: '2026-09-20', quickMethodSavingsCents: 15000 }, fmt, { omitCashLine: true });
  assert.equal(quarterEndTip.kind, 'quarter_end');
  assert.ok(quarterEndTip.lines.some((l) => l.includes('省税提示') && l.includes('$150.00')));
});

test('buildCollectionDraft outputs polite zh and en reminders with invoice number and amount', () => {
  const inv = { customerName: 'Acme Studio', docNumber: 'INV-1042', dueDate: '2026-11-01', daysOverdue: 17, owingCents: 185000 };
  const draft = buildCollectionDraft(inv, { ownerName: 'JOSHUA', bookName: 'Northwood Reno' }, fmt);
  assert.match(draft.zh, /你好 Acme Studio/);
  assert.match(draft.zh, /INV-1042/);
  assert.match(draft.zh, /\$1850\.00/);
  assert.match(draft.zh, /2026-11-01/);
  assert.match(draft.zh, /17 天/);
  assert.match(draft.zh, /—— Northwood Reno$/);
  assert.match(draft.en, /Hi Acme Studio/);
  assert.match(draft.en, /INV-1042/);
  assert.match(draft.en, /\$1850\.00/);
  assert.match(draft.en, /17 days past due/);
  assert.match(draft.en, / — Northwood Reno$/);

  const noSender = buildCollectionDraft({ ...inv, customerName: '' }, {}, fmt);
  assert.match(noSender.zh, /^你好 您好/);
  assert.doesNotMatch(noSender.zh, /——/);
  assert.doesNotMatch(noSender.en, /—/);
});

test('categoryQuickChoices returns human-friendly options without raw codes in labels', () => {
  const highConfClear = categoryQuickChoices({ merchant: 'Adobe', confidence: 0.96, expenseAccount: '8811' }, 'services');
  assert.deepEqual(highConfClear, []);

  const food = categoryQuickChoices({ merchant: 'Tim Hortons', confidence: 0.95, expenseAccount: '9270' }, 'contractor');
  assert.equal(food.length, 2);
  assert.deepEqual(food.map((c) => c.code), ['8523', '9270']);
  assert.equal(food[1].current, true);
  assert.equal(food[0].current, false);
  for (const c of food) assert.doesNotMatch(c.label, /\b\d{4}\b/);

  const contractorMixed = categoryQuickChoices({ merchant: 'Costco Wholesale', confidence: 0.95, expenseAccount: '8810' }, 'contractor');
  assert.deepEqual(contractorMixed.map((c) => c.code), ['8810', '9281', '8523']);
  assert.equal(contractorMixed[0].current, true);
  for (const c of contractorMixed) assert.doesNotMatch(c.label, /\b\d{4}\b/);

  const officeLowConf = categoryQuickChoices({ merchant: 'Staples', confidence: 0.72, expenseAccount: '8811' }, 'services');
  assert.deepEqual(officeLowConf.map((c) => c.code), ['8810', '8811', '8523']);
  assert.equal(officeLowConf[1].current, true);
  for (const c of officeLowConf) assert.doesNotMatch(c.label, /\b\d{4}\b/);
});

test('formatWhatIfAnswer formats equipment_purchase, hire_employee, and compare_gst_quick_vs_regular', () => {
  const fmtSigned = (c, { sign = false } = {}) => {
    const abs = `$${(Math.abs(c) / 100).toFixed(2)}`;
    return c < 0 ? `-${abs}` : sign && c > 0 ? `+${abs}` : abs;
  };

  const equipOk = formatWhatIfAnswer({
    scenario: 'equipment_purchase',
    riskLevel: 'low',
    grossOutflowCents: 565000,
    itcDeductionCents: 65000,
    netCashOutflowCents: 500000,
    cashAfterPurchaseCents: 900000,
    projectedCash30DaysAfterCents: 1100000,
  }, fmtSigned);
  assert.equal(equipOk.title, '购置设备现金与抵税推演');
  assert.equal(equipOk.tone, 'income');
  assert.equal(equipOk.heroValue, '$9000.00');
  assert.match(equipOk.verdict, /买得起/);
  assert.match(equipOk.verdict, /抵回销售税 \$650\.00/);
  assert.equal(equipOk.rows.length, 4);
  assert.equal(equipOk.rows[0].value, '-$5650.00');
  assert.equal(equipOk.rows[1].value, '+$650.00');
  assert.match(equipOk.footnote, /CCA/);
  assert.deepEqual(equipOk.followUps, ['现在能放心花多少？', '这季要交多少税？']);

  const equipHigh = formatWhatIfAnswer({
    scenario: 'equipment_purchase',
    riskLevel: 'high',
    grossOutflowCents: 565000,
    itcDeductionCents: 65000,
    netCashOutflowCents: 500000,
    cashAfterPurchaseCents: 50000,
    projectedCash30DaysAfterCents: -120000,
  }, fmtSigned);
  assert.equal(equipHigh.tone, 'expense');
  assert.match(equipHigh.verdict, /压力偏大/);
  assert.equal(equipHigh.rows[3].tone, 'expense');

  const hireOk = formatWhatIfAnswer({
    scenario: 'hire_employee',
    riskLevel: 'low',
    monthlyGrossCents: 400000,
    monthlyEmployerContribCents: 32000,
    monthlyAdditionalOutflowCents: 432000,
    perPeriodNetPayCents: 162000,
    runwayMonthsAfter: null,
  }, fmtSigned);
  assert.equal(hireOk.title, '招人成本与现金跑道推演');
  assert.equal(hireOk.tone, 'income');
  assert.equal(hireOk.heroValue, '$4320.00');
  assert.match(hireOk.verdict, /现金流撑得住/);
  assert.match(hireOk.verdict, /现金流保持正数/);
  assert.equal(hireOk.rows.length, 4);

  const hireHigh = formatWhatIfAnswer({
    scenario: 'hire_employee',
    riskLevel: 'high',
    monthlyGrossCents: 500000,
    monthlyEmployerContribCents: 40000,
    monthlyAdditionalOutflowCents: 540000,
    perPeriodNetPayCents: 200000,
    runwayMonthsAfter: 2.34,
  }, fmtSigned);
  assert.equal(hireHigh.tone, 'expense');
  assert.match(hireHigh.verdict, /暂时不建议全职扩招/);
  assert.match(hireHigh.verdict, /现金够撑约 2\.3 个月/);

  const quickWin = formatWhatIfAnswer({
    scenario: 'compare_gst_quick_vs_regular',
    year: 2026,
    recommendedMethod: 'quick',
    eligibleUnder400kThreshold: true,
    grossTaxableSalesCents: 15000000,
    regularPayableCents: 1600000,
    quickPayableCents: 1120000,
    estimatedSavingsCents: 480000,
  }, fmtSigned);
  assert.equal(quickWin.title, '2026 年简易计税 vs 常规计税');
  assert.equal(quickWin.tone, 'income');
  assert.equal(quickWin.heroLabel, '改用简易法预计每年少交税');
  assert.equal(quickWin.heroValue, '$4800.00');
  assert.match(quickWin.verdict, /Quick Method/);
  assert.equal(quickWin.rows.length, 3);

  const over400k = formatWhatIfAnswer({
    scenario: 'compare_gst_quick_vs_regular',
    year: 2026,
    recommendedMethod: 'regular',
    eligibleUnder400kThreshold: false,
    grossTaxableSalesCents: 45000000,
    regularPayableCents: 3000000,
    quickPayableCents: 2900000,
    estimatedSavingsCents: 100000,
  }, fmtSigned);
  assert.equal(over400k.tone, 'tax');
  assert.equal(over400k.heroLabel, '常规实报实销法更划算');
  assert.match(over400k.verdict, /已超 \$400,000 上限/);
});

test('9-pack INDUSTRIES and industry-specific categoryQuickChoices cover vertical trades', () => {
  assert.equal(INDUSTRIES.length, 9);
  const beautyLow = categoryQuickChoices({ merchant: 'Sally Beauty', confidence: 0.72, expenseAccount: '8320' }, 'beauty');
  assert.deepEqual(beautyLow.map((c) => c.code), ['8320', '8518', '8910']);
  assert.equal(beautyLow[0].current, true);

  const ecomLow = categoryQuickChoices({ merchant: 'DHL', confidence: 0.75, expenseAccount: '9275' }, 'ecommerce');
  assert.deepEqual(ecomLow.map((c) => c.code), ['8320', '9275', '8521']);
  assert.equal(ecomLow[1].current, true);
});

test('veteran maturity stage skips beginner breaking-in tips even on young books', () => {
  const starter = g({ bookCreatedAt: '2026-11-10', txCount: 5 });
  assert.equal(starter.kind, 'breaking_in');
  assert.ok(starter.lines.some((l) => l.startsWith('小知识：')));

  const veteran = g({ bookCreatedAt: '2026-11-10', txCount: 5, maturityStage: 'veteran' });
  assert.equal(veteran.kind, 'normal');
  assert.ok(!veteran.lines.some((l) => l.startsWith('小知识：')));
});
