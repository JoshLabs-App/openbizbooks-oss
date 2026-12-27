// 用途：打印单据三语字典（发票/工资单）、模板归一化、YTD 汇总与加拿大版 Employee Paystub 渲染。

export function normalizePayslipTemplate(v, country = 'CA') {
  if (v === 'ca_statement') return String(country || 'CA').toUpperCase() === 'US' ? 'standard' : v;
  if (v === 'ca_stub' || v === 'standard') return v;
  return String(country || 'CA').toUpperCase() === 'US' ? 'standard' : 'ca_stub';
}

export function fmtStubNum(cents) {
  const n = Number(cents || 0) / 100;
  const neg = n < -1e-9;
  const abs = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return neg ? `-${abs}` : abs;
}

export function fmtHoursHHMM(hours) {
  const h = Number(hours || 0);
  if (!Number.isFinite(h) || h <= 0) return '';
  const totalMins = Math.round(h * 60);
  return `${Math.floor(totalMins / 60)}:${String(totalMins % 60).padStart(2, '0')}`;
}

export const INVOICE_LOCALE_OPTS = [
  { value: 'zh', label: '中文' },
  { value: 'en', label: 'EN' },
  { value: 'bi', label: '双语' },
];

export const INVOICE_DEFAULT_NOTES = {
  zh: '感谢合作！请于到期日前付款。',
  en: 'Thank you for your business! Payment is due by the due date.',
  bi: '感谢合作！请于到期日前付款。Thank you for your business!',
  fr: 'Merci pour votre confiance ! Paiement dû à la date d’échéance.',
};

export function normalizeInvoiceLocale(v, fallback = 'bi') {
  return v === 'zh' || v === 'en' || v === 'bi' || v === 'fr' ? v : fallback;
}

export function getInvoiceLocaleOpts(activeLoc) {
  return activeLoc === 'fr' ? [...INVOICE_LOCALE_OPTS, { value: 'fr', label: 'FR' }] : INVOICE_LOCALE_OPTS;
}

export function renderInvoiceLocaleSeg(activeLoc = 'bi') {
  return `<div class="jm-seg-mini jm-inv-locale-seg" role="group" aria-label="发票语言">
    ${getInvoiceLocaleOpts(activeLoc).map((opt) => `<button type="button" class="${activeLoc === opt.value ? 'active' : ''}" data-inv-locale="${opt.value}" aria-pressed="${activeLoc === opt.value ? 'true' : 'false'}" onclick="window.OBB.app.jmInvSetLocale('${opt.value}')">${opt.label}</button>`).join('')}
  </div>`;
}

export const INV_I18N = {
  zh: {
    invoice: '发票', billTo: '客户', invNo: '发票编号', date: '开票日期', due: '到期日期',
    taxIdLabel: '税号 (GST/HST)',
    desc: '项目说明', qty: '数量', price: '单价', tax: '税率', amount: '金额',
    subtotal: '税前小计', taxTotal: '销售税合计', total: '应收总计', paid: '已收金额', balance: '尚欠余额',
    notes: '备注与付款说明', etransfer: '电子转账收款邮箱 (Interac e-Transfer)', statusPaid: '已结清', print: '打印 / 存为 PDF',
    batchTitle: '发票导出', emptyBatch: '没有可导出的发票。',
  },
  en: {
    invoice: 'INVOICE', billTo: 'Bill To', invNo: 'Invoice #', date: 'Issue Date', due: 'Due Date',
    taxIdLabel: 'GST/HST / Tax ID',
    desc: 'Description', qty: 'Qty', price: 'Unit Price', tax: 'Tax', amount: 'Amount',
    subtotal: 'Subtotal', taxTotal: 'Sales Tax', total: 'Total', paid: 'Amount Paid', balance: 'Balance Due',
    notes: 'Notes & Payment Terms', etransfer: 'Interac e-Transfer', statusPaid: 'PAID', print: 'Print / Save PDF',
    batchTitle: 'Invoice Export', emptyBatch: 'No invoices to export.',
  },
  bi: {
    invoice: '发票 INVOICE', billTo: '客户 Bill To', invNo: '编号 Invoice #', date: '日期 Date', due: '到期 Due',
    taxIdLabel: '税号 Tax ID',
    desc: '项目说明 Description', qty: '数量 Qty', price: '单价 Unit Price', tax: '税率 Tax', amount: '金额 Amount',
    subtotal: '税前小计 Subtotal', taxTotal: '销售税合计 Sales Tax', total: '应收总计 Total', paid: '已收金额 Paid', balance: '尚欠余额 Balance Due',
    notes: '备注与付款说明 Notes', etransfer: '电子转账 Interac e-Transfer', statusPaid: '已结清 PAID', print: '打印 / 存为 PDF',
    batchTitle: '发票导出 Invoice Export', emptyBatch: '没有可导出的发票 / No invoices to export.',
  },
  fr: {
    invoice: 'FACTURE', billTo: 'Facturer à', invNo: 'N° de facture', date: 'Date', due: 'Échéance',
    taxIdLabel: 'N° de taxe',
    desc: 'Description', qty: 'Qté', price: 'Prix unitaire', tax: 'Taxe', amount: 'Montant',
    subtotal: 'Sous-total', taxTotal: 'Taxes', total: 'Total', paid: 'Montant payé', balance: 'Solde dû',
    notes: 'Notes et modalités', etransfer: 'Virement Interac', statusPaid: 'PAYÉ', print: 'Imprimer / PDF',
    batchTitle: 'Exportation de factures', emptyBatch: 'Aucune facture à exporter.',
  },
};

export const PAYSLIP_FREQ_I18N = {
  zh: { weekly: '每周（52 期/年）', biweekly: '每两周（26 期/年）', semimonthly: '每半月（24 期/年）', monthly: '每月（12 期/年）' },
  en: { weekly: 'Weekly (52/yr)', biweekly: 'Biweekly (26/yr)', semimonthly: 'Semi-monthly (24/yr)', monthly: 'Monthly (12/yr)' },
  bi: { weekly: '每周 Weekly', biweekly: '每两周 Biweekly', semimonthly: '每半月 Semi-monthly', monthly: '每月 Monthly' },
};

export const PAYSLIP_I18N = {
  zh: {
    docTitle: '工资单', qbTitle: '工资单明细', qbSubtitle: '标准工资单',
    caTitle: '员工工资单', chequeNo: '单号', chequeDate: '发薪日期', occupation: '职位',
    earningsHours: '应发收入与工时', qtyCol: '工时', ytdAmtCol: '本年累计',
    hourlyLbl: '按时计薪', salaryLbl: '固定薪资', vacPaidOut: '带薪假期（随发）',
    cppEe: 'CPP - 员工', qppEe: 'QPP - 员工', cpp2Ee: 'CPP2 - 员工', qpp2Ee: 'QPP2 - 员工',
    eiEe: 'EI - 员工', qpipEe: 'QPIP - 员工', ssEeStub: '社保 - 员工', medEeStub: '医保 - 员工',
    statementNo: '工资单号', payDate: '发薪日期', payPeriod: '计薪周期',
    periodStart: '周期开始', periodEnd: '周期结束', totalHours: '总工时',
    region: '地区', currency: '币种', employer: '雇主信息', employee: '员工信息',
    empNo: '工号', freq: '发薪频率', sinLabel: '税号 / SIN',
    benefits: '假期与福利', used: '已用', available: '可用余额',
    vacation: '带薪年假', paidOutVac: '随薪发放', accruedVac: '累计计提',
    paymentMethod: '付款方式', retentionNote: '请妥善保留本工资单，作为个人报税和收入证明材料（加拿大税务局可能要求提供最长 6 年内的凭证）。如与实际收款不符，请联系雇主。',
    memo: '备注与打款方式', defaultMemo: '银行直存 Direct Deposit', netPay: '实发净薪',
    earningsTitle: '一、应发与代扣明细', paySec: '应发明细 (PAY)',
    dedSec: '其他扣款 (DEDUCTIONS)', taxSec: '法定代扣税费 (TAXES)',
    summarySec: '汇总 (SUMMARY)', employerMemoSec: '雇主法定配套 (参考)',
    itemCol: '项目', hoursCol: '工时', rateCol: '单价', amtCol: '金额',
    currentCol: '本期', ytdCol: '本年累计', regularPay: '基本薪资 / 常规工时',
    grossPay: '应发税前工资', totalPay: '税前合计', taxesTotal: '税费合计',
    deductionsTotal: '其他扣款合计', vacPay: '其中：带薪假期工资', vacLine: '带薪假期工资',
    bonus: '其中：奖金', bonusLine: '奖金', overtime: '其中：加班费', overtimeLine: '加班费',
    commission: '其中：佣金 / 提成', commissionLine: '佣金 / 提成',
    retro: '其中：补发薪资', retroLine: '补发薪资',
    allowance: '其中：津贴补助', allowanceLine: '津贴补助',
    otherTaxable: '其中：其他应税收入', otherTaxableLine: '其他应税收入',
    withholdings: '代扣税费', incomeTax: '个人所得税', fedTax: '联邦所得税',
    provTax: '省所得税', stateTax: '州所得税', localTax: '地方税',
    cpp: 'CPP 养老金', qpp: 'QPP 养老金', cpp2: 'CPP2 二档养老金', qpp2: 'QPP2 二档养老金',
    ei: 'EI 失业保险', qpip: 'QPIP 育儿假保险', ssEe: '社保 (个人)',
    medEe: '医保 (个人)', addMedEe: '附加医保 (个人)', otherDed: '其他税后扣除',
    noDeductions: '本期无其他扣款', totalWithheld: '员工代扣合计',
    employerTitle: '二、雇主法定承担成本', erContribGeneric: '雇主社保 / 税费承担',
    erCpp: '雇主 CPP 匹配', erQpp: '雇主 QPP 匹配', erEi: '雇主 EI 匹配',
    erQpip: '雇主 QPIP 匹配', erSs: '雇主社保匹配', erMed: '雇主医保匹配',
    totalErContrib: '雇主额外承担合计', totalErCost: '雇主总人工成本',
    empty: '暂无员工工资条明细。', print: '打印 / 存为 PDF',
  },
  en: {
    docTitle: 'PAY STATEMENT', qbTitle: 'PAY STATEMENT', qbSubtitle: 'Pay Stub Detail',
    caTitle: 'Employee Paystub', chequeNo: 'Cheque number', chequeDate: 'Cheque Date', occupation: 'Occupation',
    earningsHours: 'Earnings and Hours', qtyCol: 'Qty', ytdAmtCol: 'YTD Amount',
    hourlyLbl: 'Hourly', salaryLbl: 'Salary', vacPaidOut: 'VacPay-Paid Out',
    cppEe: 'CPP - Employee', qppEe: 'QPP - Employee', cpp2Ee: 'CPP2 - Employee', qpp2Ee: 'QPP2 - Employee',
    eiEe: 'EI - Employee', qpipEe: 'QPIP - Employee', ssEeStub: 'Social Security - Employee', medEeStub: 'Medicare - Employee',
    statementNo: 'Statement #', payDate: 'Pay Date', payPeriod: 'Pay Period',
    periodStart: 'Period Beginning', periodEnd: 'Period Ending', totalHours: 'Total Hours',
    region: 'Region', currency: 'Currency', employer: 'EMPLOYER', employee: 'EMPLOYEE',
    empNo: 'Employee #', freq: 'Pay Frequency', sinLabel: 'SIN / ID',
    benefits: 'BENEFITS', used: 'Used', available: 'Available',
    vacation: 'Vacation', paidOutVac: 'Paid Out', accruedVac: 'Accrued',
    paymentMethod: 'Payment Method', retentionNote: 'Please keep this pay statement with your personal tax and income records (the CRA may ask for supporting documents for up to 6 years). Contact your employer if anything does not match what you received.',
    memo: 'MEMO', defaultMemo: 'Direct Deposit', netPay: 'NET PAY',
    earningsTitle: 'Earnings & Deductions', paySec: 'PAY',
    dedSec: 'DEDUCTIONS', taxSec: 'TAXES', summarySec: 'SUMMARY',
    employerMemoSec: 'EMPLOYER CONTRIBUTIONS (Memo)',
    itemCol: 'Description', hoursCol: 'Hours', rateCol: 'Rate', amtCol: 'Amount',
    currentCol: 'Current', ytdCol: 'YTD', regularPay: 'Regular Pay',
    grossPay: 'Gross Pay', totalPay: 'Total Pay', taxesTotal: 'Taxes',
    deductionsTotal: 'Deductions', vacPay: 'Vacation Pay (Included)', vacLine: 'Vacation Pay',
    bonus: 'Bonus (Included)', bonusLine: 'Bonus', overtime: 'Overtime (Included)', overtimeLine: 'Overtime',
    commission: 'Commission (Included)', commissionLine: 'Commission',
    retro: 'Retro Pay (Included)', retroLine: 'Retro Pay',
    allowance: 'Allowance (Included)', allowanceLine: 'Allowance',
    otherTaxable: 'Other Taxable (Included)', otherTaxableLine: 'Other Taxable',
    withholdings: 'Withholdings', incomeTax: 'Income Tax', fedTax: 'Federal Income Tax',
    provTax: 'Provincial Income Tax', stateTax: 'State Income Tax', localTax: 'Local Tax',
    cpp: 'CPP', qpp: 'QPP', cpp2: 'CPP2', qpp2: 'QPP2', ei: 'EI', qpip: 'QPIP',
    ssEe: 'Social Security (EE)', medEe: 'Medicare (EE)', addMedEe: 'Add. Medicare (EE)',
    otherDed: 'Other Deduction', noDeductions: 'No other deductions', totalWithheld: 'Total Deductions',
    employerTitle: 'Employer Contributions & Cost', erContribGeneric: 'Employer Taxes & Contributions',
    erCpp: 'Employer CPP (1x)', erQpp: 'Employer QPP (1x)', erEi: 'Employer EI (1.4x)',
    erQpip: 'Employer QPIP', erSs: 'Employer Social Security', erMed: 'Employer Medicare',
    totalErContrib: 'Total Employer Contributions', totalErCost: 'Total Employer Cost',
    empty: 'No payslip line items.', print: 'Print / Save PDF',
  },
  bi: {
    docTitle: '工资单 PAY STATEMENT', qbTitle: '工资单 PAY STATEMENT', qbSubtitle: 'Pay Stub Detail',
    caTitle: '员工工资单 Employee Paystub', chequeNo: '单号 Cheque #', chequeDate: '日期 Date', occupation: '职位 Occupation',
    earningsHours: '应发与工时 Earnings and Hours', qtyCol: '工时 Qty', ytdAmtCol: '累计 YTD Amount',
    hourlyLbl: '时薪 Hourly', salaryLbl: '固定薪 Salary', vacPaidOut: '假期随发 VacPay-Paid Out',
    cppEe: 'CPP - 员工 Employee', qppEe: 'QPP - 员工 Employee', cpp2Ee: 'CPP2 - 员工 Employee', qpp2Ee: 'QPP2 - 员工 Employee',
    eiEe: 'EI - 员工 Employee', qpipEe: 'QPIP - 员工 Employee', ssEeStub: '社保 Social Security (EE)', medEeStub: '医保 Medicare (EE)',
    statementNo: '单号 Statement #', payDate: '发薪日 Pay Date', payPeriod: '周期 Pay Period',
    periodStart: '周期开始 Period Beginning', periodEnd: '周期结束 Period Ending', totalHours: '总工时 Total Hours',
    region: '地区 Region', currency: '币种 Currency', employer: '雇主 EMPLOYER', employee: '员工 EMPLOYEE',
    empNo: '工号 ID', freq: '频率 Frequency', sinLabel: '税号 SIN / ID',
    benefits: '假期福利 BENEFITS', used: '已用 Used', available: '结余 Avail.',
    vacation: '年假 Vacation', paidOutVac: '随薪发放 Paid Out', accruedVac: '累计计提 Accrued',
    paymentMethod: '付款方式 Payment Method', retentionNote: '请妥善保留本工资单，作为个人报税和收入证明材料。Please keep this pay statement with your tax and income records (the CRA may ask for supporting documents for up to 6 years). 如与实际收款不符，请联系雇主 / Contact your employer if anything does not match.',
    memo: '备注 MEMO', defaultMemo: '银行直存 Direct Deposit', netPay: '实发净薪 NET PAY',
    earningsTitle: '应发与代扣 Earnings & Deductions', paySec: '应发 PAY',
    dedSec: '其他扣款 DEDUCTIONS', taxSec: '代扣税费 TAXES', summarySec: '汇总 SUMMARY',
    employerMemoSec: '雇主配套 EMPLOYER (Memo)',
    itemCol: '项目 Description', hoursCol: '工时 Hrs', rateCol: '单价 Rate', amtCol: '金额 Amount',
    currentCol: '本期 Cur.', ytdCol: '累计 YTD', regularPay: '基本薪资 Regular Pay',
    grossPay: '应发税前 Gross Pay', totalPay: '税前合计 Total Pay', taxesTotal: '税费 Taxes',
    deductionsTotal: '扣款 Deductions', vacPay: '其中带薪假期 Vacation Pay', vacLine: '带薪假期 Vacation Pay',
    bonus: '其中奖金 Bonus', bonusLine: '奖金 Bonus', overtime: '其中加班费 Overtime', overtimeLine: '加班费 Overtime',
    commission: '其中佣金 Commission', commissionLine: '佣金 Commission',
    retro: '其中补发 Retro Pay', retroLine: '补发 Retro Pay',
    allowance: '其中津贴 Allowance', allowanceLine: '津贴 Allowance',
    otherTaxable: '其中其他应税 Other Taxable', otherTaxableLine: '其他应税 Other Taxable',
    withholdings: '代扣税费 Withholdings', incomeTax: '个人所得税 Income Tax', fedTax: '联邦税 Federal Tax',
    provTax: '省税 Provincial Tax', stateTax: '州税 State Tax', localTax: '地方税 Local Tax',
    cpp: 'CPP 养老金', qpp: 'QPP 养老金', cpp2: 'CPP2 二档养老金', qpp2: 'QPP2 二档养老金',
    ei: 'EI 失业保险', qpip: 'QPIP 育儿假保险', ssEe: '社保 Social Security (EE)',
    medEe: '医保 Medicare (EE)', addMedEe: '附加医保 Add. Medicare', otherDed: '其他扣除 Other Deduction',
    noDeductions: '无其他扣款 None', totalWithheld: '员工代扣合计 Total Withheld',
    employerTitle: '雇主法定承担 Employer Cost', erContribGeneric: '雇主社保/税费 Employer Contrib.',
    erCpp: '雇主 CPP (1x)', erQpp: '雇主 QPP (1x)', erEi: '雇主 EI (1.4x)',
    erQpip: '雇主 QPIP', erSs: '雇主社保 SS (ER)', erMed: '雇主医保 Medicare (ER)',
    totalErContrib: '雇主额外承担合计 Total Employer Contrib.', totalErCost: '雇主总人工成本 Total Cost',
    empty: '没有员工工资条明细。', print: '打印 / 存为 PDF',
  },
};

/** Resolves cumulative YTD cent totals for one payslip from precomputed map or kernel ytdPrior. */
export function resolveSlipYtd(s, ytdByEmployee) {
  const pre = ytdByEmployee && s.employeeId ? ytdByEmployee[s.employeeId] : null;
  if (pre && typeof pre === 'object') return pre;
  const p = s.ytdPrior || {};
  const isQc = s.province === 'QC';
  const toCents = (v) => Math.round(Number(v || 0) * 100);
  const ot = s.oneTimeCents || {};
  const vacC = Number(ot.vacation ?? s.vacationPayCents ?? 0);
  const bonusC = Number(ot.bonus ?? s.bonusPayCents ?? 0);
  const otC = Number(ot.overtime ?? s.overtimePayCents ?? 0);
  const commC = Number(ot.commission ?? s.commissionPayCents ?? 0);
  const retroC = Number(ot.retro ?? s.retroPayCents ?? 0);
  const allowC = Number(ot.allowance ?? s.allowancePayCents ?? 0);
  const otherTaxC = Number(ot.otherTaxable ?? s.otherTaxableCents ?? 0);
  const oneTimeSum = vacC + bonusC + otC + commC + retroC + allowC + otherTaxC;
  const regC = Number(s.regularGrossCents ?? Math.max(0, Number(s.grossCents || 0) - oneTimeSum));
  const priorGross = toCents(p.pensionableEarnings || p.insurableEarnings || 0);
  const priorTax = toCents(p.incomeTax || 0);
  const priorCpp = toCents(isQc ? (p.qppContributions || p.cppContributions || 0) : (p.cppContributions || 0));
  const priorCpp2 = toCents(isQc ? (p.qpp2Contributions || p.cpp2Contributions || 0) : (p.cpp2Contributions || 0));
  const priorEi = toCents(p.eiPremiums || 0);
  const priorQpip = toCents(p.qpipPremiums || 0);
  const curFed = Number(s.federalTaxCents || 0);
  const curProv = Number(s.provincialOrStateTaxCents || 0);
  const curLocal = Number(s.localTaxCents || 0);
  const curInc = curFed + curProv + curLocal || Number(s.incomeTaxCents || 0);
  const priorFed = curInc > 0 ? Math.round(priorTax * (curFed / curInc)) : priorTax;
  const priorProv = priorTax - priorFed;
  const curCpp = Number(s.cppEmployeeCents || 0);
  const curCpp2 = Number(s.cpp2EmployeeCents || 0);
  const curEi = Number(s.eiEmployeeCents || 0);
  const curQpip = Number(s.qpipEmployeeCents || 0);
  const curOtherDed = Number(s.otherDeductionCents || 0);
  const curTaxes = Math.max(0, Number(s.employeeWithheldCents || 0) - curOtherDed);
  const priorTotalTaxes = priorTax + priorCpp + priorCpp2 + priorEi + priorQpip;
  const priorErEi = Math.round(priorEi * 1.4);
  const priorErTotal = priorCpp + priorErEi + priorQpip;
  return {
    regularGrossCents: priorGross + regC,
    vacationCents: vacC, bonusCents: bonusC, overtimeCents: otC,
    commissionCents: commC, retroCents: retroC, allowanceCents: allowC, otherTaxableCents: otherTaxC,
    grossCents: priorGross + Number(s.grossCents || 0),
    federalTaxCents: priorFed + curFed,
    provincialOrStateTaxCents: priorProv + curProv,
    localTaxCents: curLocal,
    incomeTaxCombinedCents: priorTax + Number(s.incomeTaxCombinedCents || curInc),
    cppEmployeeCents: priorCpp + curCpp, cpp2EmployeeCents: priorCpp2 + curCpp2,
    eiEmployeeCents: priorEi + curEi, qpipEmployeeCents: priorQpip + curQpip,
    ssEmployeeCents: Number(s.ssEmployeeCents || 0),
    medicareEmployeeCents: Number(s.medicareEmployeeCents || 0),
    addMedicareEmployeeCents: Number(s.addMedicareEmployeeCents || 0),
    otherDeductionCents: curOtherDed,
    taxesTotalCents: priorTotalTaxes + curTaxes,
    employeeWithheldCents: priorTotalTaxes + Number(s.employeeWithheldCents || 0),
    netPayCents: Math.max(0, priorGross + Number(s.grossCents || 0) - (priorTotalTaxes + Number(s.employeeWithheldCents || 0))),
    cppEmployerCents: priorCpp + Number(s.cppEmployerCents || 0),
    eiEmployerCents: priorErEi + Number(s.eiEmployerCents || 0),
    qpipEmployerCents: priorQpip + Number(s.qpipEmployerCents || 0),
    ssEmployerCents: Number(s.ssEmployerCents || 0),
    medicareEmployerCents: Number(s.medicareEmployerCents || 0),
    totalExpenseCents: priorGross + priorErTotal + Number(s.totalExpenseCents || (Number(s.grossCents || 0) + Number(s.employerContribCents || 0))),
  };
}

/** Renders 1:1 Canadian QuickBooks Employee Paystub layout (no employer costs, no SIN). */
export function renderCaPaystubSheet({ s, p, t, docNumber, payDate, periodText, statusBadge, bizName, bizAddr, bizContact = '', bizTax = '', empDoc, ytd, esc }) {
  const ep = empDoc?.payload || {};
  const isUs = (s.country || p.country || 'CA') === 'US';
  const empName = s.employeeName || ep.name || s.employeeDocNumber || 'Employee';
  const empAddr = s.employeeAddress || ep.address || '';
  const occupation = s.occupation || ep.role || ep.jobTitle || '';
  const ot = s.oneTimeCents || {};
  const vacC = Number(ot.vacation ?? s.vacationPayCents ?? 0);
  const bonusC = Number(ot.bonus ?? s.bonusPayCents ?? 0);
  const otC = Number(ot.overtime ?? s.overtimePayCents ?? 0);
  const commC = Number(ot.commission ?? s.commissionPayCents ?? 0);
  const retroC = Number(ot.retro ?? s.retroPayCents ?? 0);
  const allowC = Number(ot.allowance ?? s.allowancePayCents ?? 0);
  const otherTaxC = Number(ot.otherTaxable ?? s.otherTaxableCents ?? 0);
  const oneTimeSum = vacC + bonusC + otC + commC + retroC + allowC + otherTaxC;
  const regC = Number(s.regularGrossCents ?? Math.max(0, Number(s.grossCents || 0) - oneTimeSum));
  const isHourly = s.payMode === 'hourly' || Number(s.hours || 0) > 0;
  const qtyText = isHourly ? fmtHoursHHMM(s.hours || 0) : '';
  const rateText = isHourly && Number(s.hourlyRateCents || 0) > 0 ? fmtStubNum(s.hourlyRateCents) : '';

  const earnRows = [
    [isHourly ? t.hourlyLbl : t.salaryLbl, qtyText, rateText, regC, ytd.regularGrossCents],
    ...(vacC > 0 || Number(ytd.vacationCents || 0) > 0 ? [[t.vacPaidOut, '', '', vacC, ytd.vacationCents]] : []),
    ...(otC > 0 || Number(ytd.overtimeCents || 0) > 0 ? [[t.overtimeLine, '', '', otC, ytd.overtimeCents]] : []),
    ...(bonusC > 0 || Number(ytd.bonusCents || 0) > 0 ? [[t.bonusLine, '', '', bonusC, ytd.bonusCents]] : []),
    ...(commC > 0 || Number(ytd.commissionCents || 0) > 0 ? [[t.commissionLine, '', '', commC, ytd.commissionCents]] : []),
    ...(retroC > 0 || Number(ytd.retroCents || 0) > 0 ? [[t.retroLine, '', '', retroC, ytd.retroCents]] : []),
    ...(allowC > 0 || Number(ytd.allowanceCents || 0) > 0 ? [[t.allowanceLine, '', '', allowC, ytd.allowanceCents]] : []),
    ...(otherTaxC > 0 || Number(ytd.otherTaxableCents || 0) > 0 ? [[t.otherTaxableLine, '', '', otherTaxC, ytd.otherTaxableCents]] : []),
  ];

  const curOtherDed = Number(s.otherDeductionCents || 0);
  const hasNz = (c, y) => Number(c || 0) !== 0 || Number(y || 0) !== 0;
  const whRows = s.statutory === false
    ? [[t.withholdings, Number(s.employeeWithheldCents || 0), Number(ytd.employeeWithheldCents || 0)]]
    : isUs
      ? [
        ...(hasNz(s.ssEmployeeCents, ytd.ssEmployeeCents) ? [[t.ssEeStub, s.ssEmployeeCents, ytd.ssEmployeeCents]] : []),
        ...(hasNz(s.medicareEmployeeCents, ytd.medicareEmployeeCents) ? [[t.medEeStub, s.medicareEmployeeCents, ytd.medicareEmployeeCents]] : []),
        ...(hasNz(s.addMedicareEmployeeCents, ytd.addMedicareEmployeeCents) ? [[t.addMedEe, s.addMedicareEmployeeCents, ytd.addMedicareEmployeeCents]] : []),
        ...(hasNz(s.federalTaxCents, ytd.federalTaxCents) ? [[t.fedTax, s.federalTaxCents, ytd.federalTaxCents]] : []),
        ...(hasNz(s.provincialOrStateTaxCents, ytd.provincialOrStateTaxCents) ? [[t.stateTax, s.provincialOrStateTaxCents, ytd.provincialOrStateTaxCents]] : []),
        ...(hasNz(s.localTaxCents, ytd.localTaxCents) ? [[t.localTax, s.localTaxCents, ytd.localTaxCents]] : []),
        ...(hasNz(curOtherDed, ytd.otherDeductionCents) ? [[t.otherDed, curOtherDed, ytd.otherDeductionCents]] : []),
      ]
      : [
        ...(hasNz(s.cppEmployeeCents, ytd.cppEmployeeCents) ? [[s.province === 'QC' ? t.qppEe : t.cppEe, s.cppEmployeeCents, ytd.cppEmployeeCents]] : []),
        ...(hasNz(s.cpp2EmployeeCents, ytd.cpp2EmployeeCents) ? [[s.province === 'QC' ? t.qpp2Ee : t.cpp2Ee, s.cpp2EmployeeCents, ytd.cpp2EmployeeCents]] : []),
        ...(hasNz(s.eiEmployeeCents, ytd.eiEmployeeCents) ? [[t.eiEe, s.eiEmployeeCents, ytd.eiEmployeeCents]] : []),
        ...(hasNz(s.qpipEmployeeCents, ytd.qpipEmployeeCents) ? [[t.qpipEe, s.qpipEmployeeCents, ytd.qpipEmployeeCents]] : []),
        ...(s.incomeTaxCombinedCents && !s.federalTaxCents && !s.provincialOrStateTaxCents
          ? (hasNz(s.incomeTaxCombinedCents, ytd.incomeTaxCombinedCents) ? [[t.incomeTax, s.incomeTaxCombinedCents, ytd.incomeTaxCombinedCents]] : [])
          : [
            ...(hasNz(s.federalTaxCents, ytd.federalTaxCents) ? [[t.fedTax, s.federalTaxCents, ytd.federalTaxCents]] : []),
            ...(hasNz(s.provincialOrStateTaxCents, ytd.provincialOrStateTaxCents) ? [[t.provTax, s.provincialOrStateTaxCents, ytd.provincialOrStateTaxCents]] : []),
          ]),
        ...(hasNz(curOtherDed, ytd.otherDeductionCents) ? [[t.otherDed, curOtherDed, ytd.otherDeductionCents]] : []),
      ];

  const negFmt = (v) => {
    const n = Number(v || 0);
    return n === 0 ? '0.00' : fmtStubNum(-Math.abs(n));
  };
  const empLine = [empName, empAddr].filter(Boolean).join(', ');
  const flatAddr = String(bizAddr || '').replace(/\r?\n+/g, ', ').replace(/\s*,\s*/g, ', ').trim();
  const footLine = [bizName, flatAddr, bizContact].filter(Boolean).join(', ');

  return `<div class="sheet ca-sheet">
    <div class="ca-fold-area">
      ${statusBadge ? `<div class="ca-fold-badge">${statusBadge}</div>` : ''}
      <div class="ca-fold-biz">
        <div><strong>${esc(bizName)}</strong></div>
        ${bizAddr ? `<div>${esc(bizAddr)}</div>` : ''}
        ${bizContact ? `<div>${esc(bizContact)}</div>` : ''}
        ${bizTax ? `<div>BN: ${esc(bizTax)}</div>` : ''}
      </div>
      <div class="ca-fold-emp">
        <div><strong>${esc(empName)}</strong></div>
        ${empAddr ? `<div>${esc(empAddr)}</div>` : ''}
      </div>
    </div>
    <div class="ca-rule"></div>
    <div class="ca-meta-row">
      <div class="ca-meta-title">${esc(t.caTitle)}</div>
      <div>${esc(t.chequeNo)}: ${esc(docNumber)}</div>
      <div>${esc(t.payPeriod)}: ${esc(periodText || payDate)}</div>
      <div style="text-align:right;">${esc(t.chequeDate)}: ${esc(payDate)}</div>
    </div>
    <div class="ca-emp-head">
      <div>${esc(t.employee)}</div>
      <div>${esc(t.occupation)}</div>
    </div>
    <div class="ca-emp-val">
      <div>${esc(empLine)}</div>
      <div>${esc(occupation)}</div>
    </div>
    ${p.complianceNotice ? `<div class="pay-notice">${esc(p.complianceNotice)}</div>` : ''}
    <table class="ca-stub-table">
      <colgroup>
        <col style="width:43%"><col style="width:11%"><col style="width:11%"><col style="width:16%"><col style="width:19%">
      </colgroup>
      <thead>
        <tr class="ca-th-row">
          <th>${esc(t.earningsHours)}</th>
          <th class="num">${esc(t.qtyCol)}</th>
          <th class="num">${esc(t.rateCol)}</th>
          <th class="num">${esc(t.currentCol)}</th>
          <th class="num">${esc(t.ytdAmtCol)}</th>
        </tr>
      </thead>
      <tbody>
        ${earnRows.map(([lbl, q, r, cur, y]) => `<tr><td>${esc(lbl)}</td><td class="num">${esc(q)}</td><td class="num">${esc(r)}</td><td class="num">${esc(fmtStubNum(cur))}</td><td class="num">${esc(fmtStubNum(y))}</td></tr>`).join('')}
        <tr class="ca-earn-sum">
          <td></td>
          <td class="num ca-line-top">${esc(qtyText)}</td>
          <td class="ca-line-top"></td>
          <td class="num ca-line-top">${esc(fmtStubNum(s.grossCents))}</td>
          <td class="num ca-line-top">${esc(fmtStubNum(ytd.grossCents))}</td>
        </tr>
        <tr class="ca-gap-row"><td colspan="5"></td></tr>
        <tr class="ca-th-row">
          <th colspan="3">${esc(t.withholdings)}</th>
          <th class="num">${esc(t.currentCol)}</th>
          <th class="num">${esc(t.ytdAmtCol)}</th>
        </tr>
        ${whRows.map(([lbl, cur, y]) => `<tr><td colspan="3">${esc(lbl)}</td><td class="num">${esc(negFmt(cur))}</td><td class="num">${esc(negFmt(y))}</td></tr>`).join('')}
        <tr class="ca-wh-sum">
          <td colspan="3"></td>
          <td class="num ca-line-top">${esc(negFmt(s.employeeWithheldCents))}</td>
          <td class="num ca-line-top">${esc(negFmt(ytd.employeeWithheldCents))}</td>
        </tr>
        <tr class="ca-gap-row"><td colspan="5"></td></tr>
        <tr class="ca-net-row">
          <td colspan="3"><strong>${esc(t.netPay)}</strong></td>
          <td class="num"><strong>${esc(fmtStubNum(s.netPayCents))}</strong></td>
          <td class="num"><strong>${esc(fmtStubNum(ytd.netPayCents))}</strong></td>
        </tr>
      </tbody>
    </table>
    <div class="ca-foot">${esc(footLine)}</div>
  </div>`;
}
