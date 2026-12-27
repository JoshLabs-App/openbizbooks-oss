import { test } from 'node:test';
import assert from 'node:assert/strict';
import { roeCsv, t4aCsv, remittanceCsv, t4SummaryCsv, netPayCsv } from '../src/payroll-export-core.mjs';

test('ROE/T4A/PD7A/T4Summary CSV from kernel summary, honest not-filed status', () => {
  const s = {
    roe: [{ employeeName: 'Vera, V', firstDayWorked: '2020-01-15', lastDayPaid: '2026-03-15', finalPayPeriodEnd: '2026-03-15', missingFields: ['full SIN'], periods: [{ payPeriodEnd: '2026-03-15', insurableEarningsCents: 212000, grossCents: 212000, vacationPayCents: 12000, hours: 80, frequency: 'biweekly' }] }],
    t4a: [{ name: 'Sub Co', taxId: '123', address: '1 Main', box048FeesForServicesCents: 500000, note: 'confirm' }],
    remittanceByMonth: [{ month: '2026-03', remittanceCents: 12345, grossPayrollCents: 500000, employeeCount: 2,
      cppEmployeeCents: 10000, cppEmployerCents: 10000, eiEmployeeCents: 5000, eiEmployerCents: 7000,
      incomeTaxCents: 20000, regularRemitterDueDate: '2026-04-15' }],
    t4Summary: { employeeCount: 2, box14EmploymentIncomeCents: 6000000, box16EmployeeCppCents: 120000,
      box18EmployeeEiCents: 60000, box22IncomeTaxDeductedCents: 240000, totalRemittanceCents: 900000, note: 'worksheet' },
  };
  assert.match(roeCsv(s), /"Vera, V",2020-01-15/);
  assert.match(roeCsv(s), /2120\.00,2120\.00,120\.00,80/);
  assert.match(roeCsv(s), /worksheet_not_filed/);
  assert.match(t4aCsv(s), /Sub Co,123,1 Main,5000\.00/);
  const remit = remittanceCsv(s);
  assert.match(remit, /2026-03,2026-03-31,2026-04-15,2,5000\.00,100\.00,100\.00/);
  assert.match(remit, /123\.45,worksheet_not_remitted/);
  const t4 = t4SummaryCsv(s);
  assert.match(t4, /box_14_employment_income,60000\.00/);
  assert.match(t4, /box_22_income_tax_deducted,2400\.00/);
  assert.match(t4, /worksheet_not_filed/);
});

test('net pay CSV: masked bank id only, control total, prepared_not_paid', () => {
  const run = { docDate: '2026-03-15', currency: 'CAD', payload: { payDate: '2026-03-15', periodStart: '2026-03-01', periodEnd: '2026-03-15',
    payslips: [{ employeeId: 'e1', employeeName: 'Vera', netPayCents: 179144 }, { employeeId: 'e2', employeeName: 'Alex', netPayCents: 200000 }] } };
  const emps = new Map([['e1', { payload: { employeeNumber: 'E01', paymentMethod: 'direct_deposit', bankInstitution: '001', bankTransit: '12345', bankAccountLast4: '6789' } }]]);
  const csv = netPayCsv(run, emps);
  assert.match(csv, /Vera,E01,2026-03-15,2026-03-01,2026-03-15,1791\.44,CAD,direct_deposit,001,12345,6789,prepared_not_paid/);
  assert.match(csv, /CONTROL_TOTAL,2,,,,3791\.44/);
  assert.doesNotMatch(csv, /\d{7,}/); // no full account number anywhere
});
