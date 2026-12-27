// 用途：工资/税务数据包 CSV 纯函数（ROE / T4A / PD7A 月度拆分 / T4 Summary / 直存净薪单）。
// 金额全部来自内核 yearEndSummary / pay_run payslips，这里只排版不算钱。
// 所有导出都是工作表：status 列明说 not filed / not paid，绝不冒充已申报/已付款。
const esc = (v) => {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const dollars = (cents) => (Number(cents || 0) / 100).toFixed(2);
const row = (cells) => cells.map(esc).join(',');

export function roeCsv(summary) {
  const lines = ['employee,first_day_worked,last_day_paid,final_pay_period_end,pay_period_end,insurable_earnings,gross,vacation_pay,insurable_hours,frequency,missing_fields,status'];
  for (const e of summary?.roe || []) {
    for (const p of e.periods || []) {
      lines.push(row([e.employeeName, e.firstDayWorked, e.lastDayPaid, e.finalPayPeriodEnd, p.payPeriodEnd,
        dollars(p.insurableEarningsCents), dollars(p.grossCents), dollars(p.vacationPayCents),
        p.hours == null ? '' : p.hours, p.frequency, (e.missingFields || []).join('; '),
        'worksheet_not_filed - enter in ROE Web']));
    }
  }
  return lines.join('\n') + '\n';
}

export function t4aCsv(summary) {
  const lines = ['recipient,tax_id,address,box_048_fees_for_services,note,status'];
  for (const c of summary?.t4a || []) {
    lines.push(row([c.name, c.taxId, c.address, dollars(c.box048FeesForServicesCents), c.note,
      'worksheet_not_filed']));
  }
  return lines.join('\n') + '\n';
}

/** PD7A 风格月度汇款拆分：CPP/EI 员工+雇主、所得税、gross、人数、常规截止日。 */
export function remittanceCsv(summary) {
  const lines = ['month,period_end,regular_remitter_due_date,employee_count,gross_payroll,cpp_employee,cpp_employer,cpp2_employee,cpp2_employer,ei_employee,ei_employer,qpip_employee,qpip_employer,income_tax,remittance_due,status,paid_date_owner_reported,confirmation_number_owner_reported'];
  for (const r of summary?.remittanceByMonth || []) {
    const [y, m] = String(r.month || '').split('-').map(Number);
    const periodEnd = y && m ? `${r.month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}` : '';
    lines.push(row([r.month, periodEnd, r.regularRemitterDueDate || '', r.employeeCount ?? '',
      dollars(r.grossPayrollCents), dollars(r.cppEmployeeCents), dollars(r.cppEmployerCents),
      dollars(r.cpp2EmployeeCents), dollars(r.cpp2EmployerCents),
      dollars(r.eiEmployeeCents), dollars(r.eiEmployerCents),
      dollars(r.qpipEmployeeCents), dollars(r.qpipEmployerCents),
      dollars(r.incomeTaxCents), dollars(r.remittanceCents),
      'worksheet_not_remitted - remit through CRA; fill paid date/confirmation after paying', '', '']));
  }
  return lines.join('\n') + '\n';
}

export function t4SummaryCsv(summary) {
  const t = summary?.t4Summary || {};
  const lines = ['field,amount_or_count,status'];
  const add = (field, value) => lines.push(row([field, value, 'worksheet_not_filed - file through CRA']));
  add('employee_count', t.employeeCount ?? 0);
  add('box_14_employment_income', dollars(t.box14EmploymentIncomeCents));
  add('box_16_employee_cpp', dollars(t.box16EmployeeCppCents));
  add('box_16a_employee_cpp2', dollars(t.box16aEmployeeCpp2Cents));
  add('box_18_employee_ei', dollars(t.box18EmployeeEiCents));
  add('box_22_income_tax_deducted', dollars(t.box22IncomeTaxDeductedCents));
  add('box_24_ei_insurable_earnings', dollars(t.box24EiInsurableEarningsCents));
  add('box_26_cpp_pensionable_earnings', dollars(t.box26CppPensionableEarningsCents));
  add('total_remittance_per_ledger', dollars(t.totalRemittanceCents));
  lines.push(row(['note', t.note || '', '']));
  return lines.join('\n') + '\n';
}

/**
 * 直存净薪单（给银行工资服务导入/核对）：每位员工一行净薪 + 控制合计。
 * 只带掩码银行识别（机构/分行/账号后4位）；完整账号在银行系统里维护，这里没有。
 * status=prepared_not_paid：导出不等于已付款，银行受理后才算 paid。
 */
export function netPayCsv(run, employeesById = new Map()) {
  const p = run?.payload || {};
  const slips = p.payslips || [];
  const lines = ['employee,employee_number,pay_date,period_start,period_end,net_pay,currency,payment_method,bank_institution,bank_transit,bank_account_last4,status'];
  let totalCents = 0;
  for (const s of slips) {
    const ep = employeesById.get(s.employeeId)?.payload || {};
    const net = Number(s.netPayCents ?? s.netCents ?? 0);
    totalCents += net;
    lines.push(row([
      s.employeeName || ep.name || '', ep.employeeNumber || s.employeeDocNumber || '',
      p.payDate || run?.docDate || '', p.periodStart || '', p.periodEnd || '',
      dollars(net), run?.currency || 'CAD',
      ep.paymentMethod || '', ep.bankInstitution || '', ep.bankTransit || '', ep.bankAccountLast4 || '',
      'prepared_not_paid - pay through your bank payroll service',
    ]));
  }
  // 控制合计：行数 + 净薪总和 + 简单校验和（防手工改行后对不上；非密码学签名）
  let checksum = 0;
  for (const s of slips) checksum = (checksum * 31 + Number(s.netPayCents ?? s.netCents ?? 0)) >>> 0;
  lines.push(row(['CONTROL_TOTAL', slips.length, '', '', '', dollars(totalCents), run?.currency || 'CAD',
    '', '', '', '', `rows=${slips.length};checksum=${checksum.toString(16)}`]));
  return lines.join('\n') + '\n';
}

/** 浏览器下载 CSV（UI 共用，避免各导出按钮重复样板）。 */
export function downloadCsv(filename, csv) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
