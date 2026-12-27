import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  MODULE_INFO,
  moduleInfo,
  isTaxPack,
  formatPinStatus,
  buildClientMapLinks,
  renderPayslipHtml,
  renderInvoiceHtml,
} from '../src/toolbox.mjs';
import { TaxRatePrefs } from '../src/jm-catalog-prefs.mjs';
import { renderInvoicePrintHtml, renderInvoiceBatchPrintHtml, renderContractPrintHtml, renderYearEndTaxHtml } from '../src/jm-print-docs.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const webDir = join(here, '..');

test('MODULE_INFO includes all 6 feature capsules with boss-friendly bilingual names', () => {
  const expected = ['mod-invoicing', 'mod-contracts', 'mod-mileage', 'mod-recurring', 'mod-payroll', 'mod-clients-map', 'mod-assets'];
  for (const id of expected) {
    const info = MODULE_INFO[id];
    assert.ok(info, `missing MODULE_INFO for ${id}`);
    assert.ok(info.name && info.nameEn, `${id} needs name and nameEn`);
    assert.ok(info.icon, `${id} needs icon`);
    assert.ok(info.what && info.what.length > 8, `${id} needs owner-language description`);
    assert.ok(info.open && info.openLabel, `${id} needs direct open action`);
    // D-29: no developer jargon in owner-facing copy
    assert.doesNotMatch(info.what, /JSON|RPC|SQLite|catalog\.json|JoshBox|WASM/i);
  }

  assert.equal(MODULE_INFO['mod-invoicing'].openLabel, '看发票 / 开发票');
  assert.equal(MODULE_INFO['mod-assets'].name, '固定资产与折旧');
  assert.equal(MODULE_INFO['mod-assets'].openLabel, '看固定资产 / 算折旧');

  assert.equal(MODULE_INFO['mod-recurring'].name, '固定收支与账单提醒');
  assert.equal(MODULE_INFO['mod-recurring'].openLabel, '记固定收支 / 账单');
  assert.equal(MODULE_INFO['mod-recurring'].secondaryAction.label, '导入旧版提醒和账单');
  assert.match(MODULE_INFO['mod-recurring'].secondaryAction.action, /upgradeLegacyRecurring/);

  assert.equal(MODULE_INFO['mod-payroll'].name, '员工发薪 · 加美');
  assert.equal(MODULE_INFO['mod-payroll'].openLabel, '算发薪 / 员工');

  assert.equal(MODULE_INFO['mod-clients-map'].name, '客户地图');
  assert.equal(MODULE_INFO['mod-clients-map'].openLabel, '看客户地图');
});

test('moduleInfo fallback and isTaxPack work safely', () => {
  assert.deepEqual(moduleInfo('unknown-cap', '自定义', '说明'), {
    name: '自定义',
    nameEn: '自定义',
    icon: 'toolbox',
    what: '说明',
  });
  assert.equal(isTaxPack('taxpack-2026'), true);
  assert.equal(isTaxPack('taxpack-us-ny'), true);
  assert.equal(isTaxPack('mod-payroll'), false);
});

test('formatPinStatus & buildClientMapLinks produce valid Google/Apple Maps links', () => {
  const ok = buildClientMapLinks({
    id: 'c1',
    name: 'Acme Corp',
    address: '123 King St W, Toronto, ON',
    status: 'ok',
    lat: 43.6487,
    lng: -79.3854,
  });
  assert.equal(ok.code, 'ok');
  assert.equal(ok.label, '已定位');
  assert.equal(ok.coordsText, '43.6487, -79.3854');
  assert.match(ok.googleMapsUrl, /^https:\/\/www\.google\.com\/maps\/dir\/\?api=1&destination=123%20King/);
  assert.match(ok.appleMapsUrl, /^https:\/\/maps\.apple\.com\/\?daddr=123%20King.*&ll=43\.6487%2C-79\.3854/);

  const miss = buildClientMapLinks({ id: 'c2', name: 'Beta', address: '456 Queen St', status: 'miss' });
  assert.equal(miss.code, 'miss');
  assert.equal(miss.label, '待定位');
  assert.equal(miss.hasCoords, false);
  assert.doesNotMatch(miss.appleMapsUrl, /&ll=/);

  const fail = formatPinStatus({ status: 'fail', address: '???' });
  assert.equal(fail.code, 'fail');
  assert.equal(fail.label, '地址待核对');

  // If status says 'ok' without finite coordinates, fall back to 'miss'
  assert.equal(formatPinStatus({ status: 'ok', lat: null, lng: null }).code, 'miss');
});

test('renderPayslipHtml formats CA/US/generic payslips cleanly and escapes HTML', () => {
  const fmt = (c) => `$${(Number(c || 0) / 100).toFixed(2)}`;
  const htmlCa = renderPayslipHtml({
    book: { name: 'Maple <Plumbing>', country: 'CA', currency: 'CAD' },
    formatCents: fmt,
    payRun: {
      docNumber: 'PAY-0001',
      docDate: '2026-11-21',
      currency: 'CAD',
      payload: {
        payDate: '2026-11-21',
        country: 'CA',
        grossCents: 300000,
        employeeWithheldCents: 65000,
        employerContribCents: 21000,
        netPayCents: 235000,
        totalExpenseCents: 321000,
        payslips: [
          {
            employeeDocNumber: 'EMP-0001',
            employeeName: 'Alex <Chen>',
            country: 'CA',
            province: 'ON',
            frequency: 'biweekly',
            grossCents: 300000,
            federalTaxCents: 30000,
            provincialOrStateTaxCents: 15000,
            cppEmployeeCents: 15000,
            eiEmployeeCents: 5000,
            cppEmployerCents: 15000,
            eiEmployerCents: 6000,
            employeeWithheldCents: 65000,
            employerContribCents: 21000,
            netPayCents: 235000,
            totalExpenseCents: 321000,
          },
        ],
      },
    },
  });
  assert.match(htmlCa, /PAY-0001/);
  assert.match(htmlCa, /Maple &lt;Plumbing&gt;/);
  assert.match(htmlCa, /Alex &lt;Chen&gt;/);
  assert.match(htmlCa, /2,350\.00/);
  assert.match(htmlCa, /-150\.00/);
  assert.match(htmlCa, /CPP - 员工/);
  assert.doesNotMatch(htmlCa, /<Plumbing>/);

  const htmlCaStd = renderPayslipHtml({
    book: { name: 'Maple <Plumbing>', country: 'CA', currency: 'CAD' },
    formatCents: fmt,
    template: 'standard',
    payRun: {
      docNumber: 'PAY-0001',
      docDate: '2026-11-21',
      currency: 'CAD',
      payload: {
        payDate: '2026-11-21',
        country: 'CA',
        payslips: [{
          employeeName: 'Alex Chen', country: 'CA', province: 'ON',
          grossCents: 300000, federalTaxCents: 30000, provincialOrStateTaxCents: 15000,
          cppEmployeeCents: 15000, eiEmployeeCents: 5000, cppEmployerCents: 15000, eiEmployerCents: 6000,
          employeeWithheldCents: 65000, employerContribCents: 21000, netPayCents: 235000, totalExpenseCents: 321000,
        }],
      },
    },
  });
  assert.match(htmlCaStd, /class="qb-divider"/);
  assert.match(htmlCaStd, /\$3210\.00/);

  const htmlUs = renderPayslipHtml({
    book: { name: 'US Builders', country: 'US', currency: 'USD' },
    formatCents: fmt,
    payRun: {
      docNumber: 'PAY-0002',
      payload: {
        payDate: '2026-11-21',
        country: 'US',
        complianceNotice: 'Generic notice test',
        grossCents: 200000,
        employeeWithheldCents: 40000,
        employerContribCents: 15300,
        netPayCents: 160000,
        totalExpenseCents: 215300,
        payslips: [
          {
            employeeName: 'Jordan',
            country: 'US',
            state: 'NY',
            localTaxCents: 5000,
            ssEmployeeCents: 12400,
            medicareEmployeeCents: 2900,
            federalTaxCents: 15000,
            provincialOrStateTaxCents: 4700,
            ssEmployerCents: 12400,
            medicareEmployerCents: 2900,
            employeeWithheldCents: 40000,
            employerContribCents: 15300,
            netPayCents: 160000,
            totalExpenseCents: 215300,
          },
        ],
      },
    },
  });
  assert.match(htmlUs, /Social Security/);
  assert.match(htmlUs, /Local Tax/);
  assert.match(htmlUs, /Generic notice test/);

  const invHtml = renderInvoiceHtml({
    book: { name: 'Sample Kitchen Co', currency: 'CAD' },
    formatCents: fmt,
    invoice: {
      docNumber: 'I2026-0915-1515-1f',
      docDate: '2026-09-15',
      dueDate: '2026-10-15',
      subtotalCents: 71999,
      taxCents: 9360,
      totalCents: 81359,
      paidCents: 81359,
      payload: {
        customerName: '252',
        lines: [{ description: '抽油烟机', quantity: 1, unitPriceCents: 59999, amountCents: 59999 }],
      },
    },
  });
  assert.match(invHtml, /I2026-0915-1515-1f/);
  assert.match(invHtml, /抽油烟机/);
});

test('service worker cache is versioned/hashed and caches toolbox.mjs', () => {
  const sw = readFileSync(join(webDir, 'sw.js'), 'utf8');
  const mVer = sw.match(/CACHE_NAME\s*=\s*'obb-core-ui-v(\d+)'/);
  const mHash = sw.match(/CACHE_NAME\s*=\s*'obb-core-ui-([0-9a-f]{8,})'/);
  assert.ok(mVer || mHash, 'CACHE_NAME should match obb-core-ui-vN or content hash');
  if (mVer) assert.ok(Number(mVer[1]) >= 18, `expected sw cache >= v18, got v${mVer[1]}`);
  assert.match(sw, /'\.\/src\/toolbox\.mjs'/);
});

test('pack-manifest.json verifies SHA-256 and exact byte sizes for iOS/Android PackStore hot-update', () => {
  const pmPath = join(webDir, 'pack-manifest.json');
  assert.ok(existsSync(pmPath), 'pack-manifest.json must be generated by scripts/build-web.sh');
  const pm = JSON.parse(readFileSync(pmPath, 'utf8'));
  assert.equal(pm.schemaVersion, 1);
  assert.equal(pm.hostProtocol, 1);
  assert.match(pm.bundleId, /^[0-9a-f]{16}$/);
  assert.ok(Array.isArray(pm.files) && pm.files.length >= 25);

  const paths = new Set(pm.files.map((f) => f.path));
  assert.ok(paths.has('app.html'));
  assert.ok(paths.has('kernel/obb_core.wasm'));
  assert.ok(paths.has('kernel/capsules.json'));
  assert.ok(paths.has('src/workbench.mjs'));
  assert.ok(!paths.has('src/site.js'), 'marketing site.js should not bloat mobile PackStore bundle');

  for (const item of pm.files) {
    const raw = readFileSync(join(webDir, item.path));
    const actualSha = createHash('sha256').update(raw).digest('hex');
    assert.equal(raw.length, item.size, `size mismatch for ${item.path}`);
    assert.equal(actualSha, item.sha256, `sha256 mismatch for ${item.path}`);
  }
});

test('TaxRatePrefs & JoshMoney printable HTML templates (Invoice / Contract / T4) work cleanly', () => {
  const presets = TaxRatePrefs.presets({ id: 'b-test', country: 'CA', region: 'ON', taxRegistered: true });
  assert.equal(presets[0], 0);
  assert.equal(presets[1], 13);
  assert.ok(presets.includes(5) && presets.includes(14.975) && presets.includes(15));

  const fmt = (c) => `$${(Number(c || 0) / 100).toFixed(2)}`;
  const invDocSample = {
    docNumber: 'INV-0099', docDate: '2026-11-21', dueDate: '2026-12-21',
    subtotalCents: 50000, taxCents: 6500, totalCents: 56500, paidCents: 10000, currency: 'CAD',
    payload: { customerName: 'Acme <Client>', documentLocale: 'en', lines: [{ description: 'Kitchen Repair', quantity: 1, unitPriceCents: 50000, netCents: 50000, taxRate: 0.13 }] },
  };
  const invHtml = renderInvoicePrintHtml({
    doc: invDocSample,
    book: { name: 'Josh Electric' },
    formatCents: fmt,
  });
  assert.match(invHtml, /data-invoice-locale="en"/);
  assert.match(invHtml, /INVOICE/);
  assert.match(invHtml, /Bill To/);
  assert.match(invHtml, /Balance Due/);
  assert.match(invHtml, /Acme &lt;Client&gt;/);
  assert.match(invHtml, /\$465\.00/);
  assert.doesNotMatch(invHtml, /发票|尚欠余额/);

  const invZh = renderInvoicePrintHtml({ doc: invDocSample, book: { name: 'Josh Electric' }, formatCents: fmt, locale: 'zh' });
  assert.match(invZh, /data-invoice-locale="zh"/);
  assert.match(invZh, /发票/);
  assert.match(invZh, /尚欠余额/);
  assert.doesNotMatch(invZh, /INVOICE|Bill To/);

  const invBi = renderInvoicePrintHtml({ doc: invDocSample, book: { name: 'Josh Electric' }, formatCents: fmt, locale: 'bi' });
  assert.match(invBi, /data-invoice-locale="bi"/);
  assert.match(invBi, /发票 INVOICE/);
  assert.match(invBi, /客户 Bill To/);
  assert.match(invBi, /尚欠余额 Balance Due/);

  const invFr = renderInvoicePrintHtml({ doc: invDocSample, book: { name: 'Josh Electric' }, formatCents: fmt, locale: 'fr' });
  assert.match(invFr, /data-invoice-locale="fr"/);
  assert.match(invFr, /FACTURE/);

  const invBatchEn = renderInvoiceBatchPrintHtml({
    docs: [{ ...invDocSample, payload: { ...invDocSample.payload, documentLocale: 'zh' } }],
    book: { name: 'Josh Electric' },
    formatCents: fmt,
    locale: 'en',
  });
  assert.match(invBatchEn, /data-invoice-locale="en"/);
  assert.match(invBatchEn, /INVOICE/);
  assert.doesNotMatch(invBatchEn, /尚欠余额|客户 Bill To/);

  const ctrHtml = renderContractPrintHtml({
    doc: { docNumber: 'CTR-0001', docDate: '2026-11-21', subtotalCents: 100000, taxCents: 13000, totalCents: 113000, payload: { title: '翻新合同', customerName: '张三', depositBps: 3000, lines: [] } },
    book: { name: '枫叶装修' },
    formatCents: fmt,
  });
  assert.match(ctrHtml, /客户签字确认（甲方）/);
  assert.match(ctrHtml, /30%/);

  const t4Html = renderYearEndTaxHtml({
    summary: { year: 2026, formType: 'T4', contractorForm: 'T5018', businessName: '枫叶装修', employees: [{ employeeName: '李四', employeeDocNumber: 'EMP-0001', region: 'ON', slipCount: 12, boxes: [{ box: '14', label: 'Employment income', cents: 4800000 }] }], contractors: [] },
    formatCents: fmt,
  });
  assert.match(t4Html, /Box 14/);
  assert.match(t4Html, /\$48000\.00/);

  // Payslip pure A4 trilingual rendering & zero inner-shell guarantees
  const slipRun = {
    docNumber: 'PAY-0088', docDate: '2026-12-01', status: 'issued', currency: 'CAD',
    payload: {
      payDate: '2026-12-01', periodStart: '2026-11-16', periodEnd: '2026-11-30', country: 'CA',
      payslips: [{
        employeeDocNumber: 'EMP-01', employeeName: 'Taylor Wu', country: 'CA', province: 'ON',
        frequency: 'biweekly', grossCents: 300000, federalTaxCents: 30000, provincialOrStateTaxCents: 15000,
        cppEmployeeCents: 15000, eiEmployeeCents: 5000, cppEmployerCents: 15000, eiEmployerCents: 6000,
        employeeWithheldCents: 65000, employerContribCents: 21000, netPayCents: 235000, totalExpenseCents: 321000,
      }],
    },
  };
  const caBook = {
    name: 'North Star', legalName: 'North Star Ltd', taxRegistrationNumber: '123456789RP0001',
    profile: { address: 'Room 200, 28 Fulton Way\nRichmond Hill, ON L4B1J5', phone: '416-555-0100', email: 'hr@northstar.ca' },
  };
  const slipEn = renderPayslipHtml({ payRun: slipRun, book: caBook, formatCents: fmt, locale: 'en', embedPreview: true });
  assert.match(slipEn, /data-page-format="A4"/);
  assert.match(slipEn, /data-payslip-template="ca_stub"/);
  assert.match(slipEn, /width:\s*794px/);
  assert.match(slipEn, /min-height:\s*1123px/);
  assert.match(slipEn, /Employee Paystub/);
  assert.match(slipEn, /Earnings and Hours/);
  assert.match(slipEn, /Withholdings/);
  assert.match(slipEn, /YTD Amount/);
  assert.match(slipEn, /North Star Ltd/);
  assert.match(slipEn, /Richmond Hill, ON L4B1J5/);
  assert.match(slipEn, /416-555-0100 · hr@northstar\.ca/);
  assert.match(slipEn, /BN: 123456789RP0001/);
  assert.match(slipEn, /class="is-embed"/);
  assert.doesNotMatch(slipEn, /<section class="slip"/);
  assert.doesNotMatch(slipEn, /工资单|实发净薪/);

  const slipZh = renderPayslipHtml({ payRun: slipRun, book: { name: '北极星装修' }, formatCents: fmt, locale: 'zh' });
  assert.match(slipZh, /员工工资单/);
  assert.match(slipZh, /应发收入与工时/);
  assert.match(slipZh, /实发净薪/);
  assert.doesNotMatch(slipZh, /Employee Paystub|Earnings and Hours/);
  assert.doesNotMatch(slipZh, /<section class="slip"/);

  const slipStdEn = renderPayslipHtml({ payRun: slipRun, book: { name: 'North Star Ltd' }, formatCents: fmt, locale: 'en', template: 'standard', embedPreview: true });
  assert.match(slipStdEn, /data-payslip-template="standard"/);
  assert.match(slipStdEn, /class="qb-divider"/);
  assert.match(slipStdEn, /PAY STATEMENT/);
  assert.match(slipStdEn, /Biweekly \(26\/yr\)/);
  assert.doesNotMatch(slipStdEn, /工资单|实发净薪/);
});
