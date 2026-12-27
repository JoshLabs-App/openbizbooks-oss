import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUILTIN_COMMANDS, inferStatusFocus, matchCommands, normalizeSpokenNumbers, parseCommand, parseCommandBatch, resolveRange } from '../src/quick-parse.mjs';

const today = '2026-11-21';
const p = (t, m = false) => parseCommand(t, { today, mileageEnabled: m });

test('expense with merchant, gross default', () => {
  const r = p('Home Depot 买管件 226 含税');
  assert.equal(r.tool, 'propose_expense');
  assert.equal(r.args.amount, '226');
  assert.equal(r.args.merchant, 'Home Depot 管件');
  assert.equal(r.args.amount_is_gross, true);
  assert.equal(r.args.date, today);
});

test('income / payment with customer and thousands separator', () => {
  const r = p('收到 Metro Commercial 货款 $3,390.50');
  assert.equal(r.tool, 'propose_income_or_payment');
  assert.equal(r.args.amount, '3390.50');
  assert.equal(r.args.customer, 'Metro Commercial');
});

test('tax flags and relative dates', () => {
  assert.equal(p('Staples 100 不含税').args.amount_is_gross, false);
  assert.equal(p('银行手续费 15 免税').args.tax_rate, 0);
  assert.equal(p('昨天 Costco 88.8').args.date, '2026-11-20');
  assert.equal(p('2026-10-03 Esso 60').args.date, '2026-10-03');
});

test('mileage proposes module install first, then the trip', () => {
  assert.equal(p('今天开车 80 公里 去客户那里').tool, 'propose_module_toggle');
  const r = p('今天开车 80 公里 去客户那里', true);
  assert.equal(r.tool, 'propose_mileage_trip');
  assert.equal(r.args.distance, '80');
});

test('english merchants keep their names', () => {
  assert.equal(p('spent 45.99 at Amazon').args.merchant, 'Amazon');
  assert.equal(p('Costco for office 120').args.merchant, 'Costco office');
});

test('invoice drafts (module install first)', () => {
  assert.equal(p('开票 Acme 2000').tool, 'propose_module_toggle');
  const r = parseCommand('开票 Acme Corp 2000', { today, invoicingEnabled: true });
  assert.equal(r.tool, 'propose_invoice');
  assert.equal(r.args.customer, 'Acme Corp');
  assert.equal(r.args.lines[0].unit_price, '2000');
});

test('no amount is an error, never a guess', () => {
  assert.ok(p('买了点东西').error);
  assert.ok(p('').error);
});

test('chart questions become read-only grouped queries with a relative range', async () => {
  const { resolveRange } = await import('../src/quick-parse.mjs');
  const a = p('过去 6 个月 Home Depot 支出按月');
  assert.equal(a.tool, 'query_ledger');
  assert.deepEqual(a.args, { group_by: 'month', entry_kind: 'expense', text: 'Home Depot' });
  assert.deepEqual(a.chart.range, { kind: 'lastMonths', n: 6 });
  assert.deepEqual(resolveRange(a.chart.range, today), { date_from: '2026-06-01', date_to: today });

  const b = p('钱花哪了');
  assert.deepEqual(b.args, { group_by: 'category', entry_kind: 'expense' });
  assert.equal(b.chart.metric, 'expense');
  assert.deepEqual(resolveRange(b.chart.range, today), { date_from: '2026-01-01', date_to: today });

  const c = p('今年按客户看收入');
  assert.equal(c.args.group_by, 'counterparty');
  assert.equal(c.chart.metric, 'income');
  assert.equal(c.args.text, undefined);

  const d = p('最近三个月的趋势');
  assert.equal(d.chart.metric, 'both');
  assert.deepEqual(d.chart.range, { kind: 'lastMonths', n: 3 });

  assert.deepEqual(resolveRange({ kind: 'lastMonth' }, '2026-03-10'), { date_from: '2026-02-01', date_to: '2026-02-28' });
  assert.deepEqual(resolveRange({ kind: 'lastMonths', n: 3 }, '2026-01-15'), { date_from: '2025-11-01', date_to: '2026-01-15' });
  // Still an expense entry, not a chart.
  assert.equal(p('Staples 打印纸 113').tool, 'propose_expense');
});

test('"收入和支出按月" is a two-series month chart with no stray search word', () => {
  const r = p('过去 6 个月 收入和支出按月');
  assert.equal(r.chart.metric, 'both');
  assert.deepEqual(r.args, { group_by: 'month' });
  assert.equal(p('收入 vs 支出 趋势').chart.metric, 'both');
});

test('a sentence with an amount stays an entry even with chart words', () => {
  assert.equal(p('Zoom monthly 21.46').tool, 'propose_expense');
  assert.equal(p('2026 年支出按月').tool, 'query_ledger');
  assert.equal(p('过去 12 个月收入趋势').chart.range.n, 12);
});

test('status & command shorthands resolve deterministically with 0 tokens', async () => {
  const { inferStatusFocus, resolveRange } = await import('../src/quick-parse.mjs');
  for (const q of ['这季要交多少税？', '这个季要交多少税', '这个季度要交多少税', '/税', '销售税', 'how much HST do I owe']) {
    const r = p(q);
    assert.equal(r.tool, 'get_tax_and_cashflow_status', q);
    assert.equal(r.status.focus, 'tax', q);
  }
  const prevQ = p('上季要交多少税');
  assert.equal(prevQ.tool, 'get_tax_and_cashflow_status');
  assert.equal(prevQ.status.focus, 'tax');
  assert.deepEqual(prevQ.args, { period_start: '2026-07-01', period_end: '2026-09-30' });
  assert.deepEqual(resolveRange({ kind: 'lastQuarter' }, '2026-02-10'), { date_from: '2025-10-01', date_to: '2025-12-31' });

  for (const q of ['现金够不够用？', '手上还有多少钱', '/现金', 'cash flow next 30 days']) {
    const r = p(q);
    assert.equal(r.tool, 'get_tax_and_cashflow_status', q);
    assert.equal(r.status.focus, 'cash', q);
  }
  assert.equal(p('这个月赚了多少钱').status.focus, 'profit');
  assert.equal(p('这个月赚了多少钱').args.period, 'month');
  assert.equal(p('今年利润多少').args.period, 'year');
  assert.equal(p('/利润').status.focus, 'profit');
  assert.equal(p('今年里程抵扣多少').status.focus, 'mileage');
  assert.equal(inferStatusFocus('你问：「这个季要交多少税」'), 'tax');
});

test('unpaid invoice & merchant spend queries preserve full names without pronoun noise', () => {
  const who = p('谁欠我钱？');
  assert.equal(who.tool, 'query_ledger');
  assert.deepEqual(who.args, { scope: 'documents', doc_type: 'invoice', open_only: true });

  const acme = p('Acme 还欠我多少钱');
  assert.equal(acme.tool, 'query_ledger');
  assert.equal(acme.args.scope, 'documents');
  assert.equal(acme.args.open_only, true);
  assert.equal(acme.args.text, 'Acme');

  const hd = p('上个月在 Home Depot 花了多少');
  assert.equal(hd.tool, 'query_ledger');
  assert.deepEqual(hd.args, {
    scope: 'transactions',
    date_from: '2026-10-01',
    date_to: '2026-10-31',
    text: 'Home Depot',
  });

  for (const q of ['帮我合并重复支出', '处理重复', '去重']) {
    assert.equal(p(q).tool, 'review_duplicate_expenses', q);
  }
});

test('BUILTIN_COMMANDS are frozen and every .slash and .query parses without error', () => {
  assert.equal(Object.isFrozen(BUILTIN_COMMANDS), true);
  assert.equal(BUILTIN_COMMANDS.length, 19);
  for (const cmd of BUILTIN_COMMANDS) {
    const bySlash = p(cmd.slash);
    assert.equal(bySlash.error, undefined, `${cmd.id} slash ${cmd.slash}`);
    assert.ok(bySlash.tool, `${cmd.id} slash tool`);

    const byQuery = p(cmd.query);
    assert.equal(byQuery.error, undefined, `${cmd.id} query ${cmd.query}`);
    assert.ok(byQuery.tool, `${cmd.id} query tool`);
  }
  assert.equal(p('/上季税').status.focus, 'tax');
  assert.deepEqual(p('/上季税').args, { period_start: '2026-07-01', period_end: '2026-09-30' });
  assert.equal(p('/年利润').status.focus, 'profit');
  assert.equal(p('/年利润').args.period, 'year');
  assert.equal(p('/花哪了').tool, 'query_ledger');
  assert.equal(p('/趋势').tool, 'query_ledger');
  assert.equal(p('这个月钱花哪了？').tool, 'query_ledger');
  assert.equal(p('过去 6 个月收入走势').tool, 'query_ledger');
});

test('matchCommands merges savedCommands first and filters slash keywords', () => {
  const saved = [
    { id: 'custom-vip', slash: '/VIP', label: 'VIP 客户回款', desc: '查看重点客户', query: 'VIP 客户回款', custom: true },
  ];
  const all = matchCommands('', saved);
  assert.equal(all.length, BUILTIN_COMMANDS.length + 1);
  assert.equal(all[0].id, 'custom-vip');
  assert.equal(matchCommands('/', saved).length, BUILTIN_COMMANDS.length + 1);

  assert.deepEqual(matchCommands('/vip', saved).map((c) => c.id), ['custom-vip']);
  const taxMatches = matchCommands('/税', saved);
  assert.ok(taxMatches.some((c) => c.id === 'tax-this-q'));
  assert.ok(taxMatches.some((c) => c.id === 'tax-last-q'));
  assert.deepEqual(matchCommands('税', saved), []);
  assert.deepEqual(matchCommands('现金够不够用？', saved), []);
});

test('expanded status focuses: safe_spend, accounts, duplicates, and GST threshold', () => {
  for (const q of ['/可支配', '现在能放心花多少？', '扣除税后还剩多少', 'how much can I safely spend', 'safe to spend']) {
    const r = p(q);
    assert.equal(r.tool, 'get_tax_and_cashflow_status', q);
    assert.equal(r.status.focus, 'safe_spend', q);
    assert.equal(inferStatusFocus(q), 'safe_spend', q);
  }

  for (const q of ['/账户', '各账户余额多少？', '银行和信用卡余额', 'account balances']) {
    const r = p(q);
    assert.equal(r.tool, 'get_tax_and_cashflow_status', q);
    assert.equal(r.status.focus, 'accounts', q);
    assert.equal(inferStatusFocus(q), 'accounts', q);
  }

  for (const q of ['/查重', '有没有重复记账？', '有没有重复支出', '查一下重复', 'duplicate expenses']) {
    const r = p(q);
    assert.equal(r.tool, 'get_tax_and_cashflow_status', q);
    assert.equal(r.status.focus, 'duplicates', q);
    assert.equal(inferStatusFocus(q), 'duplicates', q);
  }

  for (const q of ['离 30000 登记线还差多少', '离 3 万登记线差多少', '要不要登记 GST 税', '需要注册 HST 吗', 'do I need to register for GST', 'GST threshold']) {
    const r = p(q);
    assert.equal(r.tool, 'get_tax_and_cashflow_status', q);
    assert.equal(r.status.focus, 'tax', q);
    assert.equal(inferStatusFocus(q), 'tax', q);
  }

  // Ensure normal entries and cash flow queries do not regress.
  const exp = p('Staples 113 含税');
  assert.equal(exp.tool, 'propose_expense');
  assert.equal(exp.args.amount, '113');
  assert.equal(exp.args.merchant, 'Staples');

  const inc = p('收到 Acme 2260');
  assert.equal(inc.tool, 'propose_income_or_payment');
  assert.equal(inc.args.amount, '2260');
  assert.equal(inc.args.customer, 'Acme');

  const cf = p('cash flow next 30 days');
  assert.equal(cf.tool, 'get_tax_and_cashflow_status');
  assert.equal(cf.status.focus, 'cash');
});

test('0-Token What-If advisor & CPA handover parse deterministically without breaking real expenses', () => {
  const eq1 = p('这个月买 5000 的空压机买得起吗？');
  assert.equal(eq1.tool, 'run_what_if');
  assert.deepEqual(eq1.args, { scenario: 'equipment_purchase', amount: '5000', amount_is_gross: false });

  const eq2 = p('/买设备 8000');
  assert.equal(eq2.tool, 'run_what_if');
  assert.deepEqual(eq2.args, { scenario: 'equipment_purchase', amount: '8000', amount_is_gross: false });

  const eq3 = p('can I afford a 3000 laptop');
  assert.equal(eq3.tool, 'run_what_if');
  assert.deepEqual(eq3.args, { scenario: 'equipment_purchase', amount: '3000', amount_is_gross: false });

  const eqDefault = p('/买设备');
  assert.equal(eqDefault.tool, 'run_what_if');
  assert.deepEqual(eqDefault.args, { scenario: 'equipment_purchase', amount: '5000', amount_is_gross: false });

  const eqGross = p('买 5000 的设备含税行不行');
  assert.equal(eqGross.tool, 'run_what_if');
  assert.deepEqual(eqGross.args, { scenario: 'equipment_purchase', amount: '5000', amount_is_gross: true });

  const hire1 = p('招个月薪 4500 的师傅撑得住吗');
  assert.equal(hire1.tool, 'run_what_if');
  assert.deepEqual(hire1.args, { scenario: 'hire_employee', amount: '4500', is_annual: false });

  const hire2 = p('招人年薪 60,000 行不行');
  assert.equal(hire2.tool, 'run_what_if');
  assert.deepEqual(hire2.args, { scenario: 'hire_employee', amount: '60000', is_annual: true });

  const hire3 = p('招个月薪 4500 的人划算吗');
  assert.equal(hire3.tool, 'run_what_if');
  assert.deepEqual(hire3.args, { scenario: 'hire_employee', amount: '4500', is_annual: false });

  const hireDefault = p('/招人');
  assert.equal(hireDefault.tool, 'run_what_if');
  assert.deepEqual(hireDefault.args, { scenario: 'hire_employee', amount: '4500', is_annual: false });

  for (const q of ['简易计税法能帮我省税吗？', '简易计税省钱吗', '/简易法']) {
    const r = p(q);
    assert.equal(r.tool, 'run_what_if', q);
    assert.deepEqual(r.args, { scenario: 'compare_gst_quick_vs_regular' }, q);
  }

  for (const q of ['给会计师生成报税交接包', '给会计导出报税包', '/会计包']) {
    const r = p(q);
    assert.equal(r.tool, 'open_cpa_handover', q);
    assert.deepEqual(r.args, {}, q);
  }

  // Real expenses must NEVER fall into What-If!
  const real1 = p('买了 Canadian Tire 工具 349.99 不含税');
  assert.equal(real1.tool, 'propose_expense');
  assert.equal(real1.args.amount, '349.99');
  assert.equal(real1.args.amount_is_gross, false);

  const real2 = p('Home Depot 买管件 226 含税');
  assert.equal(real2.tool, 'propose_expense');
  assert.equal(real2.args.amount, '226');
  assert.equal(real2.args.amount_is_gross, true);
});

test('one-sentence profession & industry customization parses deterministically with 0 tokens', () => {
  assert.equal(p('/行业').tool, 'open_industry_meet');

  for (const s of ['我是独立持牌电工', '我开美甲美睫店', '把账本改成跨境电商', '切换行业：Airbnb 民宿房东']) {
    const r = p(s);
    assert.equal(r.tool, 'apply_industry_pack', s);
    assert.ok(r.args.trade_text.length >= 2, s);
  }

  // Questions or amounts must never accidentally trigger industry switch!
  assert.equal(p('我是需要注册 HST 吗').tool, 'get_tax_and_cashflow_status');
  assert.equal(p('我是今天加油 65').tool, 'propose_expense');
});

test('reminder archive / mute / ignore_existing / threshold / restore commands parse deterministically and never misparse numbers as expenses', () => {
  // Exact phone scenario: "这里有468笔满100的支出缺少小票照片，不要提醒" must NEVER become a $100 expense!
  const joshCase = p('这里有468笔满100的支出缺少小票照片，不要提醒');
  assert.equal(joshCase.tool, 'manage_probe_alert');
  assert.equal(joshCase.args.probe_id, 'missing_receipt_audit');
  assert.equal(joshCase.args.operation, 'mute');

  const ignoreOld = p('这468笔旧账不要提醒了，只提醒以后新记的小票');
  assert.equal(ignoreOld.tool, 'manage_probe_alert');
  assert.equal(ignoreOld.args.probe_id, 'missing_receipt_audit');
  assert.equal(ignoreOld.args.operation, 'ignore_existing');

  const changeThr = p('缺小票改成满 500 再提醒');
  assert.equal(changeThr.tool, 'manage_probe_alert');
  assert.equal(changeThr.args.operation, 'set_threshold');
  assert.equal(changeThr.args.threshold_amount, '500');

  const autoMute = p('不要再提醒了');
  assert.equal(autoMute.tool, 'manage_probe_alert');
  assert.equal(autoMute.args.probe_id, 'auto');
  assert.equal(autoMute.args.operation, 'mute');

  const listArch = p('查看归档的提醒');
  assert.equal(listArch.tool, 'manage_probe_alert');
  assert.equal(listArch.args.operation, 'list_archived');

  const restore = p('恢复缺小票提醒');
  assert.equal(restore.tool, 'manage_probe_alert');
  assert.equal(restore.args.probe_id, 'missing_receipt_audit');
  assert.equal(restore.args.operation, 'restore');

  // Meta UI complaint with numbers must not hallucinate an expense
  const complaint = p('这468笔卡片去不掉');
  assert.ok(complaint.error, 'meta UI complaint should escalate to AI solver/telemetry, not propose_expense');

  // Dual-Plane Control Completeness (Evolution 3)
  assert.deepEqual(p('以后记支出默认用信用卡').args, { setting: 'default_payment_account', value: '信用卡' });
  assert.deepEqual(p('报税改成按月').args, { setting: 'tax_reporting_period', value: '按月' });
  assert.deepEqual(p('计税方法改成简易法').args, { setting: 'tax_method', value: 'quick' });
  assert.deepEqual(p('把刚驳回的卡片拿回来').args, { setting: 'reopen_rejected_proposal', value: 'last' });
  assert.deepEqual(p('以后叫我老周').args, { setting: 'owner_name', value: '老周' });
  assert.deepEqual(p('切换深色模式').args, { setting: 'ui_theme', value: 'dark' });
  assert.deepEqual(p('打开账本设置').args, { setting: 'open_settings', value: 'true' });
  assert.deepEqual(p('导出底账文件').args, { setting: 'export_sqlite', value: 'true' });
});

test('0-token natural-language financial goal commands parse without colliding with questions or entries', () => {
  assert.deepEqual(p('/目标'), {
    tool: 'open_goal_modal',
    args: { kind: 'annual_profit' },
    summary: '设定经营目标',
  });
  assert.deepEqual(p('今年目标净赚 120000'), {
    tool: 'upsert_owner_goal',
    args: { kind: 'annual_profit', amount: '120000' },
    summary: '设定目标：本年净利润目标 $120000',
  });
  assert.deepEqual(p('把 2026 年利润目标定在 15万'), {
    tool: 'upsert_owner_goal',
    args: { kind: 'annual_profit', amount: '150000' },
    summary: '设定目标：本年净利润目标 $150000',
  });
  assert.deepEqual(p('本月营收目标 20000'), {
    tool: 'upsert_owner_goal',
    args: { kind: 'monthly_revenue', amount: '20000' },
    summary: '设定目标：本月营收目标 $20000',
  });
  assert.deepEqual(p('每月支出控制在 3500 以内'), {
    tool: 'upsert_owner_goal',
    args: { kind: 'monthly_expense_cap', amount: '3500' },
    summary: '设定目标：本月支出上限 $3500',
  });
  // Profit question still routes to status, not goal setting
  assert.equal(p('今年利润多少？').tool, 'get_tax_and_cashflow_status');
});

test('spoken Chinese & mixed numerals parse deterministically at L0 without mangling dates or store names', () => {
  const e1 = p('Home Depot 买木头两百二十六块五含税');
  assert.equal(e1.tool, 'propose_expense');
  assert.equal(e1.args.amount, '226.5');
  assert.equal(e1.args.amount_is_gross, true);

  const e2 = p('五金店买螺丝 48块8毛5');
  assert.equal(e2.tool, 'propose_expense');
  assert.equal(e2.args.amount, '48.85');
  assert.match(e2.args.merchant, /五金店/);

  const inc1 = p('收到老张橱柜尾款一万六千二');
  assert.equal(inc1.tool, 'propose_income_or_payment');
  assert.equal(inc1.args.amount, '16200');

  const inc2 = p('收到艾伦 1万2');
  assert.equal(inc2.tool, 'propose_income_or_payment');
  assert.equal(inc2.args.amount, '12000');

  const mil = p('开车四十公里去北约克工地', true);
  assert.equal(mil.tool, 'propose_mileage_trip');
  assert.equal(mil.args.distance, '40');

  const hire = p('招一个师傅月薪四千五撑得住吗');
  assert.equal(hire.tool, 'run_what_if');
  assert.equal(hire.args.amount, '4500');

  // Protected expressions must NEVER turn into bogus expense amounts
  assert.equal(p('离三万登记线还差多少').tool, 'get_tax_and_cashflow_status');
  assert.equal(p('过去六个月收入走势').tool, 'query_ledger');
  assert.match(normalizeSpokenNumbers('星期三去三明治店买了二十八块半'), /星期三.*三明治.*28\.5/);
});

test('one-breath multi-entry voice utterance splits into independent cards with date inheritance', () => {
  const batch = parseCommandBatch('昨天早上加油六十五，中午在 Home Depot 买胶水 48块5，下午收到老张尾款三千', { today, mileageEnabled: true });
  assert.ok(Array.isArray(batch));
  assert.equal(batch.length, 3);
  assert.equal(batch[0].tool, 'propose_expense');
  assert.equal(batch[0].args.amount, '65');
  assert.equal(batch[0].args.date, '2026-11-20');
  assert.equal(batch[1].tool, 'propose_expense');
  assert.equal(batch[1].args.amount, '48.5');
  assert.equal(batch[1].args.date, '2026-11-20');
  assert.match(batch[1].args.merchant, /Home Depot/);
  assert.equal(batch[2].tool, 'propose_income_or_payment');
  assert.equal(batch[2].args.amount, '3000');
  assert.equal(batch[2].args.date, '2026-11-20');

  // Single entries with thousands comma or non-entry questions must return null
  assert.equal(parseCommandBatch('收到 Acme 2,260.00', { today }), null);
  assert.equal(parseCommandBatch('你好，这季要交多少税？', { today }), null);
  assert.equal(parseCommandBatch('这里有468笔满100的支出缺少小票照片，不要提醒', { today }), null);
});
