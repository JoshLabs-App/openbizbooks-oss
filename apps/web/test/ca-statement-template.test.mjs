// 用途：加拿大表格版工资单（EMPLOYEE PAYROLL STATEMENT）——字段与金额逐项、期间格式、双语、美国账本回退、手工覆盖开关。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderPayslipHtml, normalizePayslipTemplate } from '../src/jm-print-docs.mjs';
import { fmtStatementDate } from '../src/jm-print-ca-statement.mjs';

const slip = {
  employeeId: 'e1', employeeName: 'Qiuchen Li', country: 'CA', province: 'ON', payMode: 'hourly', hours: 126, hourlyRateCents: 2600,
  regularGrossCents: 327600, oneTimeCents: { vacation: 13104 }, grossCents: 340704,
  cppEmployeeCents: 18537, eiEmployeeCents: 5588, federalTaxCents: 24751, provincialOrStateTaxCents: 15109,
  employeeWithheldCents: 63985, netPayCents: 276719,
};
const run = (extra = {}) => ({
  docNumber: 'PAY-0001', docDate: '2026-02-01', status: 'issued',
  payload: { country: 'CA', payDate: '2026-02-01', periodStart: '2026-01-01', periodEnd: '2026-01-31', payslips: [{ ...slip, ...extra }] },
});
const cells = (html) => [...html.matchAll(/<td[^>]*>([^<]*)<\/td>/g)].map((m) => m[1]);

test('表格版：金额、期间、发薪日、单号逐项正确', () => {
  const html = renderPayslipHtml({ payRun: run(), locale: 'en', template: 'ca_statement' });
  assert.match(html, /data-payslip-template="ca_statement"/);
  assert.match(html, /EMPLOYEE PAYROLL STATEMENT/);
  assert.match(html, /Vacation Pay \(4%\)/);
  assert.deepEqual(cells(html), ['26.00', '126', '3276.00', '', '', '', '131.04', '', '3407.04', '185.37', '55.88', '398.60', '', '', '639.85', '2767.19']);
  assert.match(html, /<span class="cs-name">Qiuchen Li<\/span>/);
  assert.match(html, /<span class="cs-date">1\/1\/26<\/span>[\s\S]*<span class="cs-date">1\/31\/26<\/span>/);
  assert.match(html, /<span class="cs-paid">2\/1\/26<\/span>/);
  assert.match(html, /<span class="cs-cheque">PAY-0001<\/span>/);
  assert.match(html, /<div class="sheet cs-sheet">/);
  assert.doesNotMatch(html, /<div class="sheet ca-sheet">/);
});

test('表格版：双语带中文小字，中文版全中文；非整数百分比不写百分号；固定月薪不填时薪工时', () => {
  assert.match(renderPayslipHtml({ payRun: run(), locale: 'bi', template: 'ca_statement' }), /EMPLOYEE PAYROLL STATEMENT<span class="cs-zh">员工工资表/);
  const zh = renderPayslipHtml({ payRun: run(), locale: 'zh', template: 'ca_statement' });
  assert.match(zh, /实发工资/);
  assert.doesNotMatch(zh, /NET PAY/);
  const odd = renderPayslipHtml({ payRun: run({ oneTimeCents: { vacation: 10000 } }), locale: 'en', template: 'ca_statement' });
  assert.match(odd, /Vacation Pay<\/th>/);
  const monthly = cells(renderPayslipHtml({ payRun: run({ payMode: 'monthly', hours: 0, hourlyRateCents: 0 }), locale: 'en', template: 'ca_statement' }));
  assert.deepEqual(monthly.slice(0, 3), ['', '', '3276.00']);
});

test('表格版：模板名只在加拿大账本生效，美国回退标准版；日期格式', () => {
  assert.equal(normalizePayslipTemplate('ca_statement', 'CA'), 'ca_statement');
  assert.equal(normalizePayslipTemplate('ca_statement', 'US'), 'standard');
  assert.equal(normalizePayslipTemplate('ca_stub', 'CA'), 'ca_stub');
  assert.equal(fmtStatementDate('2026-11-30'), '11/30/26');
  assert.equal(fmtStatementDate(''), '');
});

test('手工覆盖勾选后立即出现覆盖输入框（不再要收起再展开）', () => {
  const src = readFileSync(new URL('../src/jm-payroll-ui.mjs', import.meta.url), 'utf8');
  assert.match(src, /id="jm-pay-s-manualTax"[^>]*onchange="window\.OBB\.app\.jmPayToggleManualTax\(\)"/);
  assert.match(src, /jmPayToggleManualTax\(\) \{ syncRunDom\(\); render\(\); \}/);
  assert.match(readFileSync(new URL('../src/workbench.mjs', import.meta.url), 'utf8'), /jmPayToggleManualTax: jmPayrollActions\.jmPayToggleManualTax/);
});
