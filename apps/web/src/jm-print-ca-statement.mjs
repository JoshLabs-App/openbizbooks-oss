// 用途：加拿大版「EMPLOYEE PAYROLL STATEMENT」工资表打印版（员工名、计薪期间、时薪 / 工时 / 常规工资 / 假期工资 / 应发合计，
// CPP / EI / 所得税 / 扣款合计 / 实发，发薪日与支票号）。只负责排版：金额全部取自内核算好的工资条整分，前端不算钱。

const L = {
  en: {
    title: 'EMPLOYEE PAYROLL STATEMENT', empName: 'Employee Name:', number: 'Number:', payPeriod: 'Pay Period:', from: 'From:', to: 'To:',
    hourlyRate: 'Hourly Rate', regHours: 'Regular Hours', regPay: 'Regular Pay', statHrs: 'Hrs worked on Stat', statPay: 'Stat Pay (Hrs x 1.5)',
    holPay: 'Public Holiday Pay', vacPay: 'Vacation Pay', other: 'Other', totalGross: 'TOTAL GROSS',
    cpp: 'CPP Deduction', qpp: 'QPP Deduction', ei: 'EI Deduction', tax: 'Income Tax Deduction', otherDed: 'Other Deductions',
    descOther: 'Description of Other', totalDed: 'Total Deductions', net: 'NET PAY', datePaid: 'Date Paid:', cheque: 'Cheque Number:',
    otherEarn: 'Overtime / bonus / commission / allowance', withholdings: 'Withholdings',
  },
  zh: {
    title: '员工工资表', empName: '员工姓名：', number: '编号：', payPeriod: '计薪期间：', from: '自', to: '至',
    hourlyRate: '时薪', regHours: '常规工时', regPay: '常规工资', statHrs: '法定假日工时', statPay: '法定假日工资（工时×1.5）',
    holPay: '公共假期工资', vacPay: '假期工资', other: '其他', totalGross: '应发合计',
    cpp: 'CPP 扣款', qpp: 'QPP 扣款', ei: 'EI 扣款', tax: '所得税扣款', otherDed: '其他扣款',
    descOther: '其他扣款说明', totalDed: '扣款合计', net: '实发工资', datePaid: '发薪日：', cheque: '支票号：',
    otherEarn: '加班 / 奖金 / 佣金 / 津贴', withholdings: '代扣合计',
  },
};

/** 把 2026-01-31 写成 1/31/26（和 JOSHUA 的原表一致）；不是标准日期就原样返回。 */
export function fmtStatementDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  return m ? `${Number(m[2])}/${Number(m[3])}/${m[1].slice(2)}` : String(iso || '');
}

const money = (c) => (Number(c || 0) / 100).toFixed(2);
const moneyOrBlank = (c) => (Number(c || 0) > 0 ? money(c) : '');

/** 假期工资占常规工资的整数百分比（如 4）；对不上整数就不写百分号。 */
function vacPctLabel(vacC, regC) {
  if (!(vacC > 0) || !(regC > 0)) return '';
  const pct = (vacC / regC) * 100;
  const r = Math.round(pct);
  return Math.abs(pct - r) < 0.05 ? ` (${r}%)` : '';
}

/** 加拿大版 EMPLOYEE PAYROLL STATEMENT：一张工资条一页。locale 为 en / zh / bi（双语英文在上、中文在下）。 */
export function renderCaStatementSheet({ s, p, locale = 'en', docNumber, payDate, empDoc, esc }) {
  const ep = empDoc?.payload || {};
  const cell = (key, extra = '') => {
    const en = L.en[key] + extra;
    const zh = L.zh[key] + extra;
    if (locale === 'zh') return esc(zh);
    if (locale === 'bi') return `${esc(en)}<span class="cs-zh">${esc(zh)}</span>`;
    return esc(en);
  };
  const empName = s.employeeName || ep.name || s.employeeDocNumber || 'Employee';
  const number = s.employeeNumber || ep.employeeNumber || '';
  const ot = s.oneTimeCents || {};
  const vacC = Number(ot.vacation ?? s.vacationPayCents ?? 0);
  const otherEarnC = ['bonus', 'overtime', 'commission', 'retro', 'allowance', 'otherTaxable']
    .reduce((n, k) => n + Number(ot[k] ?? 0), 0);
  const regC = Number(s.regularGrossCents ?? Math.max(0, Number(s.grossCents || 0) - vacC - otherEarnC));
  const hours = Number(s.hours || 0);
  const rateC = Number(s.hourlyRateCents || 0);
  const isHourly = hours > 0 && rateC > 0;
  const isQc = s.province === 'QC';
  const statutory = s.statutory !== false;
  const incomeTaxC = (Number(s.federalTaxCents || 0) + Number(s.provincialOrStateTaxCents || 0)) || Number(s.incomeTaxCombinedCents || 0);
  const cppC = Number(s.cppEmployeeCents || 0) + Number(s.cpp2EmployeeCents || 0);
  const otherDedC = Number(s.otherDeductionCents || 0) + Number(s.qpipEmployeeCents || 0);
  const descParts = [];
  if (Number(s.qpipEmployeeCents || 0) > 0) descParts.push('QPIP');
  if (Number(s.otherDeductionCents || 0) > 0) descParts.push(L.en.otherDed);
  const totalDedC = Number(s.employeeWithheldCents || 0);

  return `<div class="sheet cs-sheet">
    <div class="cs-title">${cell('title')}</div>
    <div class="cs-line cs-name-row">
      <span class="cs-label">${cell('empName')}</span><span class="cs-name">${esc(empName)}</span>
      <span class="cs-label cs-number-label">${cell('number')}</span><span class="cs-number">${esc(number)}</span>
    </div>
    <div class="cs-line cs-period-row">
      <span class="cs-label">${cell('payPeriod')}</span>
      <span class="cs-label cs-sub">${cell('from')}</span><span class="cs-date">${esc(fmtStatementDate(p.periodStart))}</span>
      <span class="cs-label cs-sub">${cell('to')}</span><span class="cs-date">${esc(fmtStatementDate(p.periodEnd))}</span>
    </div>
    <table class="cs-table">
      <colgroup><col><col><col><col><col><col><col><col><col></colgroup>
      <thead><tr>
        <th>${cell('hourlyRate')}</th><th>${cell('regHours')}</th><th>${cell('regPay')}</th><th>${cell('statHrs')}</th><th>${cell('statPay')}</th>
        <th>${cell('holPay')}</th><th>${cell('vacPay', vacPctLabel(vacC, regC))}</th><th>${cell('other')}</th><th class="cs-strong">${cell('totalGross')}</th>
      </tr></thead>
      <tbody><tr class="cs-val-row">
        <td>${isHourly ? esc(money(rateC)) : ''}</td><td>${isHourly ? esc(String(hours)) : ''}</td><td>${esc(money(regC))}</td><td></td><td></td>
        <td></td><td>${esc(moneyOrBlank(vacC))}</td><td>${esc(moneyOrBlank(otherEarnC))}</td><td>${esc(money(s.grossCents))}</td>
      </tr></tbody>
      <thead><tr>
        <th>${cell(isQc ? 'qpp' : 'cpp')}</th><th>${cell('ei')}</th><th>${cell('tax')}</th><th>${cell('otherDed')}</th>
        <th colspan="3">${cell('descOther')}</th><th>${cell('totalDed')}</th><th class="cs-strong">${cell('net')}</th>
      </tr></thead>
      <tbody><tr class="cs-val-row">
        <td>${statutory ? esc(money(cppC)) : ''}</td><td>${statutory ? esc(money(s.eiEmployeeCents)) : ''}</td><td>${statutory ? esc(money(incomeTaxC)) : ''}</td>
        <td>${esc(statutory ? moneyOrBlank(otherDedC) : '')}</td><td colspan="3">${esc(statutory ? descParts.join(', ') : L.en.withholdings)}</td>
        <td>${esc(money(totalDedC))}</td><td>${esc(money(s.netPayCents))}</td>
      </tr></tbody>
    </table>
    <div class="cs-line cs-foot-row">
      <span class="cs-label">${cell('datePaid')}</span><span class="cs-paid">${esc(fmtStatementDate(payDate))}</span>
      <span class="cs-label cs-cheque-label">${cell('cheque')}</span><span class="cs-cheque">${esc(docNumber)}</span>
    </div>
  </div>`;
}

export const CA_STATEMENT_CSS = `
  /* CA statement (.cs-*) */
  .sheet.cs-sheet { padding: 40px 44px 32px; font-size: 13px; color: #000000; min-height: 0; }
  .cs-title { text-align: center; font-size: 19px; font-weight: 800; letter-spacing: 0.01em; margin: 6px 0 34px; }
  .cs-line { display: flex; align-items: baseline; gap: 14px; border-bottom: 1.5px solid #000000; padding: 0 0 4px; margin-bottom: 20px; }
  .cs-label { font-weight: 700; font-size: 14px; white-space: nowrap; }
  .cs-sub { margin-left: 18px; }
  .cs-zh { display: block; font-size: 9px; font-weight: 500; color: #334155; margin-top: 1px; }
  .cs-name { font-size: 19px; font-weight: 700; flex: 1; padding-left: 8px; }
  .cs-number-label { margin-left: auto; }
  .cs-number { min-width: 120px; }
  .cs-date { min-width: 110px; text-align: right; padding: 2px 8px; background: #e2efda; font-size: 14px; print-color-adjust: exact; -webkit-print-color-adjust: exact; }
  .cs-paid { min-width: 150px; }
  .cs-cheque-label { margin-left: auto; }
  .cs-cheque { min-width: 150px; }
  .cs-period-row { margin-bottom: 30px; }
  .cs-foot-row { margin-top: 34px; }
  table.cs-table { width: 100%; border-collapse: collapse; table-layout: fixed; border: 2px solid #000000; font-variant-numeric: tabular-nums; }
  table.cs-table th { border: 1.5px solid #000000; padding: 8px 4px; font-size: 12.5px; font-weight: 700; text-align: center; vertical-align: middle; line-height: 1.25; background: #ffffff; color: #000000; text-transform: none; letter-spacing: 0; }
  table.cs-table th.cs-strong { font-size: 15px; }
  table.cs-table td { border: 1.5px solid #000000; padding: 0 4px; height: 52px; text-align: center; vertical-align: middle; font-size: 15px; color: #000000; }
`;
