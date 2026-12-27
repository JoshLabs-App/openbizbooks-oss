// 体检 H3：税表年份强提示。真实 WASM 内核 + 注入时钟（today 参数）覆盖 2026-12-31 / 2027-01-01 / 2028-01-01（工资税表已到 2027；里程费率仍到 2026），
// 再用网页渲染函数确认提示条里有两个年份、走中英文案、不拦截计算。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ObbKernel } from '../kernel/obb-kernel.mjs';
import { pickYearWarning, renderYearWarning, yearWarningText, uiLang } from '../src/tax-year-warning.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const wasm = new WebAssembly.Module(fs.readFileSync(path.join(here, '../kernel/obb_core.wasm')));
const req = (payDate) => ({ country: 'CA', province: 'ON', frequency: 'weekly', payDate, grossPay: 600 });

test('H3 工资：2027 税表已录入，2027 年内不提示；2028-01-01 起内核带强提示；数字不被拦截', async () => {
  const k = await ObbKernel.load(wasm, { dbPath: `tyw-${Math.random()}.sqlite` });
  const before = k.call('payroll.calculate', { req: req('2026-12-31'), today: '2026-12-31' });
  assert.equal(pickYearWarning(before), null, '2026-12-31 不能误报');
  const first = k.call('payroll.calculate', { req: req('2027-01-01'), today: '2027-01-01' });
  assert.equal(pickYearWarning(first), null, '2027 税表（CRA T4127 2027 年 1 月版）已录入，2027 年内不再提示');
  assert.equal(first.breakdown.edition, '2027-jan');
  assert.equal(before.breakdown.edition, '2026-jul', '跨年边界：2026-12-31 仍按 2026 税表');
  const last = k.call('payroll.calculate', { req: req('2027-12-31'), today: '2027-12-31' });
  assert.equal(pickYearWarning(last), null);
  const next = k.call('payroll.calculate', { req: req('2028-01-01'), today: '2028-01-01' });
  const w = pickYearWarning(next);
  assert.ok(w, '2028-01-01 必须有提示');
  assert.equal(w.blocking, false);
  assert.equal(w.tableYear, 2027);
  assert.equal(w.effectiveYear, 2028);
  assert.ok(next.payslip && next.breakdown, '照旧给出计算结果');
  assert.deepEqual(next.breakdown.federalTax, last.breakdown.federalTax, '2028 年沿用最新一版（2027）税表，不外推');
});

test('H3 里程：2027 年行程带强提示', async () => {
  const k = await ObbKernel.load(wasm, { dbPath: `tym-${Math.random()}.sqlite` });
  assert.equal(pickYearWarning(k.call('mileage.calculate', { country: 'CA', year: 2026, province: 'ON', distance: 100, today: '2026-12-31' })), null);
  const m = k.call('mileage.calculate', { country: 'CA', year: 2027, province: 'ON', distance: 100, today: '2027-01-01' });
  assert.equal(pickYearWarning(m)?.kind, 'mileage');
});

test('H3 渲染：提示条中英文案、转义、没有提示不输出', () => {
  const w = { code: 'TAX_TABLE_YEAR_STALE', messageZh: '税表只到 2026 年，现在 2027 年 <b>', messageEn: 'Tables end 2026; now 2027' };
  const zh = renderYearWarning(w, 'zh');
  assert.match(zh, /class="year-warn"/);
  assert.match(zh, /role="alert"/);
  assert.match(zh, /税表年份已过期/);
  assert.match(zh, /2026[\s\S]*2027/);
  assert.ok(!zh.includes('<b>'), '文案要转义');
  const en = renderYearWarning(w, 'en');
  assert.match(en, /Tax tables are out of date/);
  assert.match(en, /Tables end 2026/);
  assert.equal(renderYearWarning(null), '');
  assert.equal(yearWarningText({ messageEn: 'only en' }, 'zh'), 'only en');
  assert.equal(uiLang({ language: 'en-CA' }), 'en');
  assert.equal(uiLang({ language: 'zh-CN' }), 'zh');
});

test('H3 提案卡片：从提案载荷（工资单 / 里程）里也能找到提示', () => {
  const w = { code: 'TAX_TABLE_YEAR_STALE' };
  assert.equal(pickYearWarning({ payload: { payload: { taxYearWarning: w } } }), w);
  assert.equal(pickYearWarning({ details: { yearWarning: w } }), w);
  assert.equal(pickYearWarning({ payload: { payload: {} } }), null);
  assert.equal(pickYearWarning({ yearWarning: { code: 'OTHER' } }), null);
});
