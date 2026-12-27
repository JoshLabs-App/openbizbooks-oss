// 用途：P1-3 英文首跑回归（省份推断/税口径默认值/英文示例与默认名/漏斗无 PII/首跑文案无中文残留）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { translateText } from '../src/i18n.mjs';
import {
  MEET_STEPS, inferBookDefaults, provinceFromTimeZone, CA_TAX_LABELS,
  localizedExamples, defaultBookName, defaultBusinessName, funnelEvent, FUNNEL_STEPS,
} from '../src/onboarding-core.mjs';
import { buildAccountantNote } from '../src/cpa-note.mjs';

const CJK = /[㐀-鿿]/;

test('province inferred from timezone, CAD default for Canada', () => {
  assert.equal(provinceFromTimeZone('America/Toronto'), 'ON');
  assert.equal(provinceFromTimeZone('America/Vancouver'), 'BC');
  assert.equal(provinceFromTimeZone('America/Montreal'), 'QC');
  assert.deepEqual(inferBookDefaults({ timeZone: 'America/Vancouver', language: 'en-CA' }),
    { country: 'CA', region: 'BC', currency: 'CAD', taxRegistered: true });
  assert.equal(inferBookDefaults({ timeZone: 'Europe/London', language: 'en-CA' }).currency, 'CAD');
  assert.equal(inferBookDefaults({ timeZone: 'America/New_York', language: 'en-US' }).currency, 'USD');
});

test('sales-tax labels match P0-1 split by province', () => {
  assert.equal(CA_TAX_LABELS.ON, '13% HST');
  assert.equal(CA_TAX_LABELS.BC, '5% GST + 7% PST');
  assert.match(CA_TAX_LABELS.QC, /QST/);
  assert.equal(CA_TAX_LABELS.AB, '5% GST');
});

test('onboarding covers province, business, GST status, fiscal year, currency, first entry, connect AI — all skippable steps listed', () => {
  for (const s of ['regionTax', 'industry', 'taxRegistered', 'fiscalCurrency', 'firstEntry', 'connectAi']) {
    assert.ok(MEET_STEPS.includes(s), s);
  }
});

test('english defaults and examples have no Chinese; chinese unchanged', () => {
  assert.equal(defaultBookName('en'), 'My Books');
  assert.equal(defaultBookName('zh'), '我的账本');
  assert.equal(defaultBusinessName('en'), 'My Business');
  for (const ex of localizedExamples(['Home Depot 买材料 226 含税'], 'en')) assert.ok(!CJK.test(ex), ex);
  assert.deepEqual(localizedExamples([], 'zh'), ['Home Depot 买材料 226 含税', '收到 Acme 2260']);
});

test('funnel events carry only step/lang/region class, never PII', () => {
  const ev = funnelEvent('step_regionTax', { lang: 'en', region: 'BC', email: 'a@b.c', amount: 123 });
  assert.deepEqual(ev, { step: 'step_regionTax', lang: 'en', regionClass: 'BC' });
  assert.equal(funnelEvent('not_a_step', {}), null);
  assert.ok(FUNNEL_STEPS.includes('meet_done'));
});

test('first-run screens render with no Chinese residue in English mode', () => {
  const files = ['src/industry-ui.mjs', 'src/sync-bar.mjs', 'src/mcp-connections.mjs'];
  for (const f of files) {
    const s = fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    const lits = new Set();
    for (const m of s.matchAll(/'([^'\n]*[㐀-鿿][^'\n]*)'|"([^"\n]*[㐀-鿿][^"\n]*)"/g)) {
      const t = m[1] || m[2];
      if (t && t.length < 120 && !/[<>{}$`]/.test(t)) lits.add(t);
    }
    const residue = [...lits].filter((t) => CJK.test(translateText(t)));
    assert.deepEqual(residue, [], `${f} residue: ${residue.join(' | ')}`);
  }
});

test('CPA handover note is fully English in English mode, Chinese unchanged', () => {
  const summary = {
    year: 2026, bookName: 'Maple Studio', country: 'CA', region: 'BC', currency: 'CAD',
    taxFormName: 'T2125', periodStart: '2026-01-01', periodEnd: '2026-12-31',
    trialBalance: { isBalanced: true }, transactionsCount: 42, receiptsWithDriveCount: 30,
    revenueCents: 100000, expenseCents: 40000, netIncomeCents: 60000,
    gstHst: { collectedCents: 5000, itcCents: 2000, netPayableCents: 3000 },
    auditFindings: { overdueInvoiceCount: 1, overdueReceivableCents: 226000, missingReceiptCount: 2, duplicateExpenseCount: 0 },
  };
  const fmt = (c) => `$${(c / 100).toFixed(2)}`;
  const en = buildAccountantNote(summary, fmt, 'en');
  assert.ok(!CJK.test(en), en);
  assert.match(en, /handover/);
  assert.match(buildAccountantNote(summary, fmt, 'zh'), /交接说明/);
});

test('no forever-free promises in site or store copy; free-to-start present', () => {
  const roots = ['../index.html', '../privacy.html', '../terms.html', '../src/site.js'];
  for (const f of roots) {
    const s = fs.readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.ok(!/forever free|free forever|lifetime free|永远免费|终身免费|永久免费/i.test(s), f);
  }
  const index = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(index, /Free to start/);
  const store = fs.readFileSync(new URL('../../../store/metadata/ios/en-CA/description.txt', import.meta.url), 'utf8');
  assert.match(store, /Today, Books, Leave it to Bibi, Documents/);
  assert.ok(!/five-tab/i.test(store));
});
