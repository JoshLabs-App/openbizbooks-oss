// 用途：软件自带「标准版」工资单补全项（加拿大专业工资单）：付款方式、保留说明页脚、零扣款不出现 -$0.00、无拆分所得税合并一行、社保号只显示后三位。
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderPayslipHtml } from '../src/jm-print-docs.mjs';

const slip = {
  employeeId: 'e1', employeeName: 'Qiuchen Li', country: 'CA', province: 'ON', hours: 126, hourlyRateCents: 2600,
  regularGrossCents: 327600, oneTimeCents: { vacation: 13104 }, grossCents: 340704,
  cppEmployeeCents: 18537, eiEmployeeCents: 5553, federalTaxCents: 0, provincialOrStateTaxCents: 0, incomeTaxCombinedCents: 39895,
  employeeWithheldCents: 63985, netPayCents: 276719, cppEmployerCents: 18537, eiEmployerCents: 7822, employerContribCents: 26359, totalExpenseCents: 367063,
};
const mk = (payload = {}, extra = {}) => renderPayslipHtml({
  payRun: { docNumber: 'PAY-1', docDate: '2026-02-01', status: 'issued', payload: { country: 'CA', payDate: '2026-02-01', periodStart: '2026-01-01', periodEnd: '2026-01-31', payslips: [{ ...slip, ...extra }], ...payload } },
  book: { country: 'CA', name: 'Sample Kitchen Co', profile: { address: '2285 Dunwin Drive, unit 2, Mississauga ON L5L 3S3' } },
  locale: 'en', template: 'standard',
  ytdByEmployee: { e1: { regularGrossCents: 327600, vacationCents: 13104, grossCents: 340704, incomeTaxCombinedCents: 39895, cppEmployeeCents: 18537, eiEmployeeCents: 5553, taxesTotalCents: 63985, employeeWithheldCents: 63985, netPayCents: 276719, cppEmployerCents: 18537, eiEmployerCents: 7822, totalExpenseCents: 367063, otherDeductionCents: 0 } },
});

test('标准版：页脚有保留说明；中文版与双语版也有', () => {
  assert.match(mk(), /Please keep this pay statement with your personal tax and income records/);
  const zh = renderPayslipHtml({ payRun: { docNumber: 'P', docDate: '2026-02-01', payload: { country: 'CA', payslips: [slip] } }, locale: 'zh', template: 'standard', ytdByEmployee: { e1: {} } });
  assert.match(zh, /请妥善保留本工资单/);
  const bi = renderPayslipHtml({ payRun: { docNumber: 'P', docDate: '2026-02-01', payload: { country: 'CA', payslips: [slip] } }, locale: 'bi', template: 'standard', ytdByEmployee: { e1: {} } });
  assert.match(bi, /Please keep this pay statement/);
});

test('标准版：付款方式只在有数据时显示，且不再默认写 Direct Deposit', () => {
  const none = mk({ memo: 'Note A' });
  assert.doesNotMatch(none, /Payment Method/);
  const withPm = mk({ paymentMethod: 'Interac e-Transfer' });
  assert.match(withPm, /Payment Method<\/span><span class="qb-kv-v">Interac e-Transfer/);
  assert.doesNotMatch(withPm, /Direct Deposit/);
  assert.match(mk(), /Direct Deposit/, '没填付款方式也没填备注时保持原来的默认备注');
});

test('标准版：无联邦/省拆分的所得税合并成一行；零扣款不出现 -$0.00；雇主地址与应发扣款逐项', () => {
  const html = mk();
  assert.match(html, /<td>Income Tax<\/td><td class="num">\$398\.95<\/td><td class="num">\$398\.95<\/td>/);
  assert.doesNotMatch(html, /Federal Income Tax|Provincial Income Tax/);
  assert.doesNotMatch(html, /-\$0\.00/);
  assert.match(html, /2285 Dunwin Drive, unit 2, Mississauga ON L5L 3S3/);
  assert.match(html, /<td>Regular Pay<\/td><td class="num">126\.00<\/td><td class="num">\$26\.00<\/td><td class="num">\$3,276\.00|<td>Regular Pay<\/td><td class="num">126\.00<\/td><td class="num">\$26\.00<\/td><td class="num">\$3276\.00/);
  assert.match(html, /\$2767\.19|\$2,767\.19/);
});

test('标准版：当期所得税 0 但年内有累计时仍显示合并的 Income Tax 一行，有联邦/省拆分的工资条不变', () => {
  const zero = mk({}, { incomeTaxCombinedCents: 0, grossCents: 81120, netPayCents: 76707, employeeWithheldCents: 4413, cppEmployeeCents: 3091, eiEmployeeCents: 1322 });
  assert.match(zero, /<td>Income Tax<\/td><td class="num">\$0\.00<\/td>/);
  const split = mk({}, { incomeTaxCombinedCents: undefined, federalTaxCents: 24751, provincialOrStateTaxCents: 15109 });
  assert.match(split, /Federal Income Tax/);
  assert.match(split, /Provincial Income Tax/);
});

test('标准版：社保号只显示后三位', () => {
  const html = renderPayslipHtml({
    payRun: { docNumber: 'P', docDate: '2026-02-01', payload: { country: 'CA', payslips: [{ ...slip, sinMasked: '***-***-123' }] } },
    locale: 'en', template: 'standard', ytdByEmployee: { e1: {} },
  });
  assert.match(html, /SIN \/ ID: \*\*\*-\*\*\*-123/);
  assert.doesNotMatch(html, /987654123/);
});
