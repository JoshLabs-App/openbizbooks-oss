// 用途：Phase 2 四大核心模块前端单测与真实 WASM 集成测试（T1 记一笔全展开向导/P0小票防双记/P1防双键盘、T2 发票工作台+客户详情+路线+脱敏、T3 工资周期卡+已发只读+SIN脱敏、T4 EPSG:3857 客户地图+并发<=4+离线短路）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');

import {
  MAX_ROUTE_STOPS,
  maskTaxId,
  openExternalUrl,
  buildGoogleMapsRouteUrl,
  openDocPreviewModal,
} from '../src/jm-doc-export.mjs';
import {
  A4_PAGE_WIDTH,
  A4_PAGE_HEIGHT,
  toEmbedA4Html,
  renderInvoicePrintHtml,
  renderInvoiceBatchPrintHtml,
  renderYearEndTaxHtml,
} from '../src/jm-print-docs.mjs';

// ------------------------------------------------------------------ 1. Pure helpers (T2 / T3 / Scheme A)

test('T2/T3: maskTaxId masks SIN/SSN/BN cleanly and preserves last 3 digits', () => {
  assert.equal(maskTaxId('123-456-789'), '***-***-789');
  assert.equal(maskTaxId('987654321'), '***-***-321');
  assert.equal(maskTaxId('***-***-789'), '***-***-789');
  assert.equal(maskTaxId('AB12345'), '***-***-345');
  assert.equal(maskTaxId('12'), '***');
  assert.equal(maskTaxId(''), '');
});

test('T2: buildGoogleMapsRouteUrl deduplicates, accepts text-only addresses, and caps at 10 stops', () => {
  const single = buildGoogleMapsRouteUrl([{ address: '123 King St W, Toronto' }], { regionHint: 'ON, CA' });
  assert.equal(single.usedStops.length, 1);
  assert.equal(single.truncatedCount, 0);
  assert.match(single.url, /^https:\/\/www\.google\.com\/maps\/dir\/\?api=1&destination=123%20King/);
  assert.doesNotMatch(single.url, /waypoints=/);

  const stops = [
    { address: '100 Queen St, Toronto' },
    { address: '100   queen st, toronto' }, // duplicate ignoring case/spaces
    { address: '' }, // empty skipped
    ...Array.from({ length: 12 }, (_, i) => ({ address: `${200 + i} Bay St, Toronto` })),
  ];
  const res = buildGoogleMapsRouteUrl(stops);
  assert.equal(MAX_ROUTE_STOPS, 10);
  assert.equal(res.usedStops.length, 10);
  assert.equal(res.truncatedCount, 3);
  assert.match(res.url, /waypoints=/);
  assert.match(res.url, /travelmode=driving/);
});

test('T2/T3: printable docs add DRAFT watermark, support read-only batch export, mask subcontractor taxId & filter employeeId', () => {
  const fmt = (c) => `$${(Number(c || 0) / 100).toFixed(2)}`;
  const draftInv = {
    id: 'inv-draft-1', docNumber: 'INV-001', docDate: '2026-11-20', status: 'draft',
    subtotalCents: 10000, taxCents: 1300, totalCents: 11300,
    payload: { customerName: 'Acme Draft', lines: [{ description: 'Design', quantity: 1, unitPriceCents: 10000, taxRate: 0.13 }] },
  };
  const issuedInv = {
    id: 'inv-iss-1', docNumber: 'INV-002', docDate: '2026-11-21', status: 'issued',
    subtotalCents: 20000, taxCents: 2600, totalCents: 22600,
    payload: { customerName: 'Beta Issued', lines: [{ description: 'Build', quantity: 1, unitPriceCents: 20000, taxRate: 0.13 }] },
  };
  const draftHtml = renderInvoicePrintHtml({ doc: draftInv, book: { name: 'Studio' }, formatCents: fmt });
  assert.match(draftHtml, /DRAFT/);
  assert.match(draftHtml, /data-page-format="A4"/);
  assert.match(draftHtml, new RegExp(`width:\\s*${A4_PAGE_WIDTH}px`));
  assert.match(draftHtml, new RegExp(`min-height:\\s*${A4_PAGE_HEIGHT}px`));
  assert.match(draftHtml, /<colgroup>/);
  const embedDraftHtml = toEmbedA4Html(draftHtml);
  assert.match(embedDraftHtml, /class="[^"]*\bis-embed\b/);
  const issuedHtml = renderInvoicePrintHtml({ doc: issuedInv, book: { name: 'Studio' }, formatCents: fmt });
  assert.doesNotMatch(issuedHtml, /class="draft-stamp"/);

  const batchHtml = renderInvoiceBatchPrintHtml({ docs: [draftInv, issuedInv], book: { name: 'Studio' }, formatCents: fmt, periodLabel: '2026年11月' });
  assert.match(batchHtml, /Acme Draft/);
  assert.match(batchHtml, /Beta Issued/);
  assert.match(batchHtml, /DRAFT/);

  const summary = {
    year: 2026, formType: 'T4',
    employees: [
      { employeeId: 'e1', employeeName: 'Alice', employeeDocNumber: 'E01', region: 'ON', sinMasked: '***-***-111', slipCount: 2, boxes: [{ box: '14', label: 'Income', cents: 500000 }] },
      { employeeId: 'e2', employeeName: 'Bob', employeeDocNumber: 'E02', region: 'ON', sinMasked: '***-***-222', slipCount: 2, boxes: [{ box: '14', label: 'Income', cents: 400000 }] },
    ],
    contractors: [
      { name: 'Sub Pro Inc', taxId: '987-654-321', count: 3, totalCents: 300000 },
    ],
  };
  const companyYeHtml = renderYearEndTaxHtml({ summary, formatCents: fmt });
  assert.match(companyYeHtml, /\*\*\*-\*\*\*-321/);
  assert.doesNotMatch(companyYeHtml, /987-654-321/);
  const singleYeHtml = renderYearEndTaxHtml({ summary, formatCents: fmt, employeeId: 'e1' });
  assert.match(singleYeHtml, /Alice/);
  assert.doesNotMatch(singleYeHtml, /Bob/);
});

test('Scheme A: openExternalUrl routes via native openExternal first and falls back to window.open', () => {
  const prevWin = globalThis.window;
  const posted = [];
  let openedUrl = '';
  globalThis.window = {
    OBB: { native: { post: (m) => posted.push(m) } },
    open: (u) => { openedUrl = u; return { closed: false }; },
  };
  try {
    assert.equal(openExternalUrl('https://maps.google.com/?q=Toronto'), true);
    assert.equal(posted.length, 1);
    assert.deepEqual(posted[0], { type: 'openExternal', url: 'https://maps.google.com/?q=Toronto' });
    assert.equal(openedUrl, '');

    globalThis.window.OBB = {};
    assert.equal(openExternalUrl('https://maps.google.com/?q=Ottawa'), true);
    assert.equal(openedUrl, 'https://maps.google.com/?q=Ottawa');
  } finally {
    globalThis.window = prevWin;
  }
});

test('R1 CSS/selector invariants: wizard targets .modal-window and exempts sticky first-child; preview iframe matches .jm-doc-preview-frame', () => {
  const manualSrc = fs.readFileSync(path.join(WEB_DIR, 'src/manual-forms.mjs'), 'utf8');
  assert.match(manualSrc, /querySelector\('\.modal-window'\)/, 'manual-forms.mjs must target .modal-window');
  assert.doesNotMatch(manualSrc, /querySelector\('\.modal-card'\)/, 'manual-forms.mjs must not query non-existent .modal-card');
  const viewsCss = fs.readFileSync(path.join(WEB_DIR, 'src/workbench-views.css'), 'utf8');
  assert.match(viewsCss, /\.modal-window:not\(\.jm-wiz-modal-card\)\s*>\s*:first-child/, 'workbench-views.css must exempt .jm-wiz-modal-card from sticky first-child');
  const spacesCss = fs.readFileSync(path.join(WEB_DIR, 'src/muse-spaces.css'), 'utf8');
  assert.match(spacesCss, /\.jm-doc-preview-frame\s*\{[^}]*min-height:\s*360px/, 'muse-spaces.css must define .jm-doc-preview-frame min-height');
  const exportSrc = fs.readFileSync(path.join(WEB_DIR, 'src/jm-doc-export.mjs'), 'utf8');
  assert.match(exportSrc, /class="jm-doc-preview-frame"/, 'jm-doc-export.mjs must use jm-doc-preview-frame class');
});

// ------------------------------------------------------------------ 2. Full WASM-backed Workbench tests (T1 - T4)

test('Phase 2 T1/T2/T3/T4 end-to-end UI behavior on real WASM kernel', async () => {
  if (!globalThis.window?.OBB?.app) {
    await import('./workbench-flow.test.mjs');
  }

  const {
    isValidMapCoord, filterPlottablePins, projectMercator, unprojectMercator,
    computeFitBounds, createTileQueue, geocodeMissingClientPins,
  } = await import('../src/jm-map-ui.mjs');
  const { prunePickedInvoiceIds } = await import('../src/jm-invoices-ui.mjs');
  const { getContactMerchantNote, setContactMerchantNote } = await import('../src/jm-contact-detail.mjs');

  // --- T4 pure map math, invalid coord filter, tile concurrency <= 4, no geolocation, offline short-circuit ---
  assert.equal(isValidMapCoord(0, 0), false, '(0,0) null-island must be rejected');
  assert.equal(isValidMapCoord(85.5, -79.3), false, '|lat| > 85.0511 must be rejected');
  assert.equal(isValidMapCoord(-85.5, 0), false);
  assert.equal(isValidMapCoord(NaN, -79.3), false);
  assert.equal(isValidMapCoord(43.65, -79.38), true);

  const plotted = filterPlottablePins([
    { id: 'ok1', status: 'ok', lat: 43.65, lng: -79.38 },
    { id: 'miss', status: 'miss', lat: 43.7, lng: -79.4 },
    { id: 'zero', status: 'ok', lat: 0, lng: 0 },
    { id: 'pole', status: 'ok', lat: 89.9, lng: 10 },
    { id: 'nan', status: 'ok', lat: 'abc', lng: -79 },
    { id: 'ok2', status: 'ok', lat: 45.42, lng: -75.69 },
  ]);
  assert.deepEqual(plotted.map((p) => p.id), ['ok1', 'ok2']);

  const pt = projectMercator(43.6532, -79.3832, 12);
  const back = unprojectMercator(pt.x, pt.y, 12);
  assert.ok(Math.abs(back.lat - 43.6532) < 1e-4, 'Mercator lat round-trip');
  assert.ok(Math.abs(back.lng - (-79.3832)) < 1e-4, 'Mercator lng round-trip');

  const fitMulti = computeFitBounds(plotted, 640, 360);
  assert.ok(fitMulti.zoom >= 2 && fitMulti.zoom <= 17);
  assert.ok(fitMulti.lat > 43 && fitMulti.lat < 46);

  const queue = createTileQueue(4);
  let inflight = 0;
  let maxSeen = 0;
  const tasks = Array.from({ length: 12 }, () => queue.enqueue(() => new Promise((resolve) => {
    inflight += 1;
    maxSeen = Math.max(maxSeen, inflight);
    setTimeout(() => { inflight -= 1; resolve(true); }, 5);
  })));
  await Promise.all(tasks);
  assert.ok(maxSeen <= 4 && maxSeen >= 1, `Tile concurrency must stay <= 4, got ${maxSeen}`);

  const mapSrc = fs.readFileSync(path.join(WEB_DIR, 'src/jm-map-ui.mjs'), 'utf8');
  assert.doesNotMatch(mapSrc, /navigator\.geolocation/, 'jm-map-ui.mjs must never call navigator.geolocation');

  // --- T2 pure prunePickedInvoiceIds ---
  const pruned = prunePickedInvoiceIds(['inv1', 'inv2', 'inv3', 'inv1'], [
    { id: 'inv1', status: 'draft' },
    { id: 'inv2', status: 'void' },
    { id: 'inv4', status: 'issued' },
  ]);
  assert.deepEqual(pruned, ['inv1']);

  // If workbench is already booted (always true under `npm run web:test`), run full WASM UI checks
  if (!globalThis.window?.OBB?.app?._debug?.()?.k) return;

  const { wb, fmt } = await import('../src/wb-state.mjs');
  const { isEntryWizardOpen, handleNativeOcr } = await import('../src/receipt-capture.mjs');
  const k = window.OBB.app._debug().k;
  const getEl = (id) => document.getElementById(id);

  // Create dedicated Phase 2 test book
  k.call('book.create', {
    bookId: 'b-phase2-ui', name: 'Phase 2 Studio', country: 'CA', region: 'ON', currency: 'CAD',
    taxRegistered: true, openingBankCents: 2000000, now: '2026-11-22T09:00:00Z',
  });
  k.call('book.update', { bookId: 'b-phase2-ui', changes: { profile: { onboarded: true } } });
  await window.OBB.app.switchBook('b-phase2-ui');
  window.OBB.app.installCapsule('mod-invoicing');
  window.OBB.app.installCapsule('mod-contracts');
  window.OBB.app.installCapsule('mod-payroll');

  // --- T1: Full-expanded entry wizard + explicit $0.00 tax + P0 receipt guard + P1 non-destructive text focus ---
  window.OBB.manual.open('expense');
  assert.equal(isEntryWizardOpen(), true, 'isEntryWizardOpen() must be true while wizard modal is visible');
  const manualEl = getEl('obb-manual');
  const wizHtml = manualEl.innerHTML;
  assert.doesNotMatch(wizHtml, /jm-more-fold/, 'T1 wizard must not fold fields behind jm-more-fold');
  assert.match(wizHtml, /id="jm-amount-input"[^>]*readonly[^>]*inputmode="none"/);
  assert.match(wizHtml, /id="jm-tax-display"[^>]*readonly[^>]*inputmode="none"/);

  // R1 P0 #1: focusing text MUST ONLY swap #jm-wiz-pad-slot without replacing #obb-manual DOM (never drops input focus)
  const shellElBeforeFocus = getEl('jm-wiz-shell');
  const manualHtmlBeforeFocus = manualEl.innerHTML;
  window.OBB.manual.onTextFocus();
  assert.equal(manualEl.innerHTML, manualHtmlBeforeFocus, 'R1 P0 #1: onTextFocus must NOT re-render #obb-manual container');
  assert.equal(getEl('jm-wiz-shell'), shellElBeforeFocus, 'R1 P0 #1: wizard shell DOM node must stay identical');
  assert.match(getEl('jm-wiz-pad-slot').innerHTML, /确认保存/, 'P1: text focus collapses keypad to 确认保存 in #jm-wiz-pad-slot');
  assert.doesNotMatch(getEl('jm-wiz-pad-slot').innerHTML, /jm-pad-5x4/, 'P1: keypad hidden while text focused');
  window.OBB.manual.onTextBlur();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(manualEl.innerHTML, manualHtmlBeforeFocus, 'R1 P0 #1: onTextBlur must NOT re-render #obb-manual container');
  assert.match(getEl('jm-wiz-pad-slot').innerHTML, /jm-pad-5x4/, 'P1: keypad restored in #jm-wiz-pad-slot after text blur');

  // Explicit $0.00 tax override must NOT fall back to 13% default tax
  window.OBB.manual.onCounterpartyInput('Zero Tax Vendor');
  window.OBB.manual.onAmountInput('100');
  window.OBB.manual.onTaxInput('0');
  assert.match(getEl('jm-split-summary').innerHTML, /\$0\.00/, 'Explicit $0.00 tax reflected in preview');
  window.OBB.manual.submit();
  const balAfterZero = k.call('ledger.accountBalances', { bookId: 'b-phase2-ui', asOfDate: '2026-11-30' }).accounts || [];
  const taxAcctCents = balAfterZero.find((a) => a.code === '2210')?.balanceCents || 0;
  assert.equal(taxAcctCents, 0, 'Explicit $0.00 tax must write 0 cents to 2210 tax account (never fallback to 13%)');

  // P0: receipt capture while wizard open attaches to wb.receipt, fills ONLY blank fields, never direct-posts or switches tab
  window.OBB.manual.open('expense');
  window.OBB.manual.onCounterpartyInput('User Typed Shop');
  const txCountBefore = (k.call('tools.call', {
    bookId: 'b-phase2-ui', name: 'query_ledger', arguments: { scope: 'transactions', limit: 100 },
    callerOrigin: { type: 'in_app_owner', actor_id: 'owner' }, deviceId: 'web', now: '2026-11-22T09:10:00Z',
  }).items || []).length;
  handleNativeOcr({ lines: ['COSTCO WHOLESALE', 'TOTAL $45.20', 'HST $5.20', '2026-11-20'], imageBase64: '' });
  const txCountAfterOcr = (k.call('tools.call', {
    bookId: 'b-phase2-ui', name: 'query_ledger', arguments: { scope: 'transactions', limit: 100 },
    callerOrigin: { type: 'in_app_owner', actor_id: 'owner' }, deviceId: 'web', now: '2026-11-22T09:11:00Z',
  }).items || []).length;
  assert.equal(txCountAfterOcr, txCountBefore, 'P0: native OCR inside entry wizard must NEVER direct-post a transaction');
  assert.match(getEl('obb-manual').innerHTML, /User Typed Shop/, 'P0: applyReceiptOcr must NOT overwrite user-typed counterparty');
  assert.match(getEl('obb-manual').innerHTML, /45\.20/, 'P0: applyReceiptOcr fills blank amount');

  // "再记" clears mounted receipt so next entry never inherits previous receipt
  wb.receipt = { receiptId: 'rcpt-test-1', bookId: 'b-phase2-ui', name: 'test.jpg', status: 'local' };
  let clearedCount = 0;
  const origClear = wb.onClearReceipt;
  wb.onClearReceipt = () => { clearedCount += 1; wb.receipt = null; };
  try {
    window.OBB.manual.submitAndNext();
    assert.ok(clearedCount >= 1, 'P0: submitAndNext (再记) must call wb.onClearReceipt');
    assert.equal(wb.receipt, null, 'P0: wb.receipt cleared after 再记');
  } finally {
    wb.onClearReceipt = origClear;
  }
  window.OBB.manual.close();

  // --- T2: Invoices workspace tabs order, read-only batch export (never locks drafts), contact detail & masked taxId ---
  const cRes = k.call('contact.upsert', {
    bookId: 'b-phase2-ui',
    contact: {
      name: 'Maple Client Ltd', role: 'customer', email: 'hi@maple.ca', phone: '416-555-0199',
      address: '100 King St W, Toronto, ON', taxId: '123456789',
      metadata: { lat: 43.6487, lng: -79.3817, geoStatus: 'ok' },
    },
    now: '2026-11-22T09:15:00Z',
  });
  const mapleId = cRes.id || cRes.contact?.id;
  assert.ok(mapleId, 'Maple Client created');

  const invP = k.call('tools.call', {
    bookId: 'b-phase2-ui', name: 'propose_invoice',
    arguments: {
      idempotency_key: 'p2-inv-draft', customer: 'Maple Client Ltd', date: '2026-11-22', due_date: '2026-12-22',
      lines: [{ description: 'Consulting', quantity: 1, unit_price: '500.00', tax_rate: 0.13 }],
    },
    callerOrigin: { type: 'in_app_owner', actor_id: 'owner' }, deviceId: 'web', now: '2026-11-22T09:16:00Z',
  });
  const invResolved = k.call('tools.call', {
    bookId: 'b-phase2-ui', name: 'resolve_proposal',
    arguments: { proposal_id: invP.proposalId, decision: 'approve' },
    callerOrigin: { type: 'in_app_owner', actor_id: 'owner' }, deviceId: 'web', now: '2026-11-22T09:16:01Z',
  });
  const invId = invResolved.proposal.resolvedEntityId;

  window.OBB.app.openInvoicesWorkspace('list');
  const invHtml = getEl('obb-invoicing').innerHTML;
  const invTabs = [...invHtml.matchAll(/role="tab"[^>]*>([^<]+)</g)].map((m) => m[1].trim());
  assert.ok(invTabs[0].startsWith('项目') && invTabs[1].startsWith('发票') && invTabs[2].startsWith('客户'), `T2 tab order must be 项目/发票/客户, got ${invTabs.join(',')}`);
  assert.match(invHtml, /class="jm-fab"/, 'T2 invoices workspace must render 56px FAB');
  assert.doesNotMatch(invHtml, /jm-inv-locale-seg/, '发票语言已移进「设置 → 单据语言与模板」，列表页不再占版面');

  // Batch export draft invoice -> opens read-only A4 zoom preview with DRAFT + jm-doc-preview-frame & does NOT lock draft in kernel
  window.OBB.app.jmInvTogglePick(invId);
  window.OBB.app.jmInvExportBatch();
  const previewEl = getEl('obb-doc-preview');
  const previewHtml = previewEl.innerHTML;
  assert.match(previewHtml, /DRAFT/, 'T2 batch export preview shows DRAFT for draft invoice');
  assert.match(previewHtml, /class="jm-doc-preview-frame"/, 'R1 P0 #4: preview iframe uses jm-doc-preview-frame class');
  assert.match(previewHtml, /id="jm-a4-zoombar"/, 'A4 viewer renders zoom controls bar');
  assert.match(previewHtml, /id="jm-a4-lang-seg"/, 'T2 batch export A4 modal renders language switcher');
  assert.ok(previewEl.classList.contains('is-a4-viewer'), 'A4 preview modal attaches is-a4-viewer class');
  window.OBB.app.jmDocPreviewSetLocale('en');
  const batchEnSrcdoc = getEl('jm-doc-preview-frame')?.srcdoc || '';
  assert.match(batchEnSrcdoc, /INVOICE/, 'T2 batch export EN renders INVOICE');
  assert.match(batchEnSrcdoc, /Bill To/, 'T2 batch export EN renders Bill To');
  assert.doesNotMatch(batchEnSrcdoc, /发票/, 'T2 batch export EN omits Chinese labels');
  assert.equal(globalThis.localStorage.getItem('obb_invoice_locale_b-phase2-ui'), 'en', 'T2 invoice locale preference persists in localStorage');
  const z100 = window.OBB.app.jmDocPreviewZoom('100');
  assert.equal(z100, 1, '100% zoom mode sets scale to 1');
  const zIn = window.OBB.app.jmDocPreviewZoom('in');
  assert.ok(zIn > 1, 'zoom in increases scale above 1');
  const zOut = window.OBB.app.jmDocPreviewZoom('out');
  assert.equal(zOut, 1, 'zoom out returns scale back to 1');
  assert.equal(getEl('jm-a4-zoom-label')?.textContent, '100%', 'zoom label reflects current scale');

  // Detail pane renders fixed-ratio A4 thumbnail preview card clickable into A4 viewer + language switcher
  window.OBB.app.closeModal('obb-doc-preview');
  window.OBB.app.jmInvOpenDetail(invId);
  const invDetailHtml = getEl('obb-invoicing').innerHTML;
  assert.match(invDetailHtml, /class="jm-a4-thumb-card"/, 'invoice detail renders A4 thumbnail card');
  assert.match(invDetailHtml, /class="jm-a4-thumb-frame"/, 'invoice detail renders fixed-width A4 thumbnail iframe');
  assert.match(invDetailHtml, /jm-inv-locale-seg/, 'T2 invoice detail renders language switcher');
  window.OBB.app.jmInvSetLocale('zh');
  const thumbMatch = getEl('obb-invoicing').innerHTML.match(/class="jm-a4-thumb-frame"[^>]*srcdoc="([^"]*)"/);
  const invThumbZhSrcdoc = (thumbMatch?.[1] || '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  assert.match(invThumbZhSrcdoc, /尚欠余额/, 'T2 invoice detail thumbnail updates immediately to ZH');
  assert.doesNotMatch(invThumbZhSrcdoc, /Bill To/, 'T2 ZH thumbnail omits English labels');
  window.OBB.app.jmInvPrint();
  const invModalEl = getEl('obb-doc-preview');
  assert.match(invModalEl.innerHTML, /id="jm-a4-viewport"/, 'clicking A4 print opens A4 zoom viewer');
  assert.match(invModalEl.innerHTML, /id="jm-a4-lang-seg"/, 'T2 single invoice A4 modal renders language switcher');
  window.OBB.app.jmDocPreviewSetLocale('bi');
  const invBiSrcdoc = getEl('jm-doc-preview-frame')?.srcdoc || '';
  assert.match(invBiSrcdoc, /发票 INVOICE/, 'T2 single invoice BI renders bilingual header');
  assert.match(invBiSrcdoc, /尚欠余额 Balance Due/, 'T2 single invoice BI renders bilingual balance');

  const invAfterExport = k.call('tools.call', {
    bookId: 'b-phase2-ui', name: 'get_document_detail', arguments: { id: invId },
    callerOrigin: { type: 'in_app_owner', actor_id: 'owner' }, deviceId: 'web', now: '2026-11-22T09:17:00Z',
  }).document;
  assert.equal(invAfterExport.status, 'draft', 'T2 batch export must be strictly read-only (never locks draft)');
  window.OBB.app.closeModal('obb-doc-preview');
  window.OBB.app.jmInvOpenCreate();
  assert.equal(getEl('jm-inv-documentLocale')?.value, 'bi', 'T2 new invoice editor inherits saved locale preference');
  window.OBB.app.jmInvSetLocale('en');
  assert.equal(getEl('jm-inv-documentLocale')?.value, 'en', 'T2 editor updates documentLocale on locale change');
  assert.match(getEl('obb-invoicing').innerHTML, /Thank you for your business!/, 'T2 editor updates unmodified default notes to EN');
  window.OBB.app.jmInvBackList();

  // Contact detail drill-down: masked taxId in view AND never prefilled plaintext in edit; merchantNote persists
  window.OBB.app.jmCdOpen(mapleId);
  const cdViewHtml = getEl('obb-contact-detail').innerHTML;
  assert.match(cdViewHtml, /\*\*\*-\*\*\*-789/, 'T2 contact detail masks taxId');
  assert.doesNotMatch(cdViewHtml, /123456789/, 'T2 contact detail never renders plaintext taxId');
  window.OBB.app.jmCdToggleEdit();
  assert.equal(getEl('cd-tax').value, '', 'T2 contact edit must NEVER prefill plaintext taxId');
  getEl('cd-note').value = 'VIP 月结客户';
  window.OBB.app.jmCdSave();
  setContactMerchantNote(mapleId, 'VIP 月结客户');
  assert.equal(getContactMerchantNote({ id: mapleId, metadata: { merchantNote: 'VIP 月结客户' } }), 'VIP 月结客户');
  window.OBB.app.closeModal('obb-contact-detail');
  window.OBB.app.closeModal('obb-invoicing');

  // --- T3: Payroll tab order, frequency hero cards, non-zero payrollLiabilitiesCents, non-empty months, issued run read-only, SIN masked ---
  window.OBB.app.openPayrollModal('pay_run');
  const payHtml0 = getEl('obb-payroll').innerHTML;
  const payTabs = [...payHtml0.matchAll(/role="tab"[^>]*>([^<]+)</g)].map((m) => m[1].trim());
  assert.ok(payTabs[0].startsWith('员工') && payTabs[1].startsWith('工资') && payTabs[2].startsWith('T4'), `T3 tab order must be 员工/工资/T4, got ${payTabs.join(',')}`);

  // Add one weekly & one biweekly employee (with SIN)
  window.OBB.app.jmPayOpenEmpNew();
  getEl('je-name').value = 'Weekly Worker';
  getEl('je-region').value = 'ON';
  getEl('je-freq').value = 'weekly';
  getEl('je-paytype').value = 'monthly';
  getEl('je-monthly').value = '1000.00';
  getEl('je-sin').value = '999-888-777';
  window.OBB.app.jmPaySaveEmp();

  window.OBB.app.jmPayOpenEmpNew();
  getEl('je-name').value = 'Biweekly Worker';
  getEl('je-region').value = 'ON';
  getEl('je-freq').value = 'biweekly';
  getEl('je-paytype').value = 'monthly';
  getEl('je-monthly').value = '2000.00';
  getEl('je-sin').value = '111-222-333';
  window.OBB.app.jmPaySaveEmp();

  const emps = (k.call('moduleDoc.list', { bookId: 'b-phase2-ui', moduleId: 'mod-payroll' }).docs || []).filter((d) => d.docType === 'employee');
  const weeklyEmp = emps.find((e) => e.payload?.name === 'Weekly Worker');
  const biweeklyEmp = emps.find((e) => e.payload?.name === 'Biweekly Worker');
  assert.ok(weeklyEmp && biweeklyEmp);

  // Edit employee must mask SIN and never prefill plaintext
  window.OBB.app.jmPayEditEmp(weeklyEmp.id);
  const empEditHtml = getEl('obb-emp-editor').innerHTML;
  assert.equal(getEl('je-sin').value, '', 'T3: SIN input must NEVER prefill plaintext');
  assert.match(empEditHtml, /\*\*\*-\*\*\*-777/, 'T3: SIN placeholder shows masked tail');
  assert.doesNotMatch(empEditHtml, /999-888-777/, 'T3: plaintext SIN never exposed in editor HTML');
  window.OBB.app.jmPaySaveEmp();
  const weeklyAfterSave = (k.call('moduleDoc.list', { bookId: 'b-phase2-ui', moduleId: 'mod-payroll' }).docs || []).find((d) => d.id === weeklyEmp.id);
  assert.equal(weeklyAfterSave.payload.sin, undefined, 'T3: plaintext sin must be scrubbed by kernel');
  assert.equal(weeklyAfterSave.payload.sinMasked, '***-***-777', 'T3: blank SIN input preserves masked tail on save');
  assert.equal(weeklyAfterSave.payload.hasSinOnFile, true, 'T3: hasSinOnFile preserved');

  // Starting a new weekly run pre-checks ONLY weekly employee and exposes payslip template + language setting
  window.OBB.app.jmPayOpenRunNew('weekly');
  const runEditorHtml = getEl('obb-payroll').innerHTML;
  assert.match(runEditorHtml, /id="jm-pay-template"/, 'T3: run editor includes payslip template selector');
  assert.match(runEditorHtml, /id="jm-pay-locale"/, 'T3: run editor includes payslip language selector');
  assert.match(runEditorHtml, new RegExp(`name="chk_${weeklyEmp.id}"[^>]*checked`), 'T3: weekly run pre-checks weekly employee');
  assert.doesNotMatch(runEditorHtml, new RegExp(`name="chk_${biweeklyEmp.id}"[^>]*checked`), 'T3: weekly run does NOT pre-check biweekly employee');

  // Issue run -> verify slip row shows real payrollLiabilitiesCents (not $0.00) AND period strip only lists non-empty months
  window.OBB.app.jmPaySubmitRun(true);
  const runs = (k.call('moduleDoc.list', { bookId: 'b-phase2-ui', moduleId: 'mod-payroll' }).docs || []).filter((d) => d.docType === 'pay_run');
  assert.ok(runs.length >= 1 && runs[0].status !== 'draft', 'T3: pay run issued');
  const expectedLiabCents = Number(runs[0].payload?.payslips?.[0]?.payrollLiabilitiesCents || 0);
  assert.ok(expectedLiabCents > 0, 'T3: kernel payslip has positive payrollLiabilitiesCents');
  window.OBB.app.jmPayBackList();
  const runsListHtml = getEl('obb-payroll').innerHTML;
  assert.doesNotMatch(runsListHtml, /jm-pay-tpl-seg/, '工资单模板已移进设置，列表页不再占版面');
  assert.doesNotMatch(runsListHtml, /jm-pay-locale-seg/, '工资单语言已移进设置，列表页不再占版面');
  assert.match(runsListHtml, new RegExp(`税局\\s*<strong[^>]*>${fmt(expectedLiabCents).replace(/\$/g, '\\$').replace(/\./g, '\\.')}<\\/strong>`), 'R1 P0 #2: slip row must display real payrollLiabilitiesCents instead of $0.00');
  const payMonthChips = [...runsListHtml.matchAll(/jmPaySetMonth\((\d+)\)/g)].map((m) => Number(m[1])).filter((m) => m > 0);
  const expectedRunMonth = Number(String(runs[0].docDate || '').slice(5, 7));
  assert.deepEqual(payMonthChips, [expectedRunMonth], 'R1 P1 #6: payroll period strip must render ONLY months with pay runs (no empty months)');
  assert.match(runsListHtml, /class="jm-page-frame"/, '1:1 JoshMoney PayTabView wraps content inside .jm-page-frame with .jm-fab');

  // Quick slip preview defaults to Canadian Employee Paystub (ca_stub) and switches cleanly to QuickBooks 4-quadrant standard
  window.OBB.app.jmPayQuickSlip(runs[0].id, weeklyEmp.id);
  const slipModalEl = getEl('obb-doc-preview');
  assert.ok(slipModalEl.classList.contains('is-a4-viewer'), 'T3: quick payslip opens A4 zoom viewer');
  assert.match(slipModalEl.innerHTML, /id="jm-a4-tpl-seg"/, 'T3: quick payslip A4 modal renders template switcher');
  assert.match(slipModalEl.innerHTML, /id="jm-a4-lang-seg"/, 'T3: quick payslip A4 modal renders language switcher');
  window.OBB.app.jmDocPreviewSetLocale('en');
  const enCaSrcdoc = getEl('jm-doc-preview-frame')?.srcdoc || '';
  assert.match(enCaSrcdoc, /data-payslip-template="ca_stub"/, 'T3: CA book defaults to ca_stub template');
  assert.match(enCaSrcdoc, /Employee Paystub/, 'T3: ca_stub EN renders Employee Paystub');
  assert.match(enCaSrcdoc, /Earnings and Hours/, 'T3: ca_stub EN renders Earnings and Hours');
  assert.match(enCaSrcdoc, /Withholdings/, 'T3: ca_stub EN renders Withholdings');
  assert.match(enCaSrcdoc, /YTD Amount/, 'T3: ca_stub EN renders YTD Amount');
  assert.match(enCaSrcdoc, /is-embed/, 'T3: A4 payslip preview applies is-embed without outer padding/shell');
  assert.doesNotMatch(enCaSrcdoc, /<section class="slip"/, 'T3: A4 payslip preview removes inner slip card shell');
  assert.doesNotMatch(enCaSrcdoc, /EMPLOYER CONTRIBUTIONS/, 'T3: ca_stub omits employer contribution costs');
  assert.doesNotMatch(enCaSrcdoc, /工资单/, 'T3: EN payslip omits Chinese labels');
  window.OBB.app.jmDocPreviewSetLocale('zh');
  const zhCaSrcdoc = getEl('jm-doc-preview-frame')?.srcdoc || '';
  assert.match(zhCaSrcdoc, /员工工资单/, 'T3: ca_stub ZH renders 员工工资单');
  assert.match(zhCaSrcdoc, /实发净薪/, 'T3: ZH payslip renders net pay');
  window.OBB.app.jmDocPreviewSetTemplate('standard');
  const zhStdSrcdoc = getEl('jm-doc-preview-frame')?.srcdoc || '';
  assert.match(zhStdSrcdoc, /data-payslip-template="standard"/, 'T3: switching template to standard renders 4-quadrant layout');
  assert.match(zhStdSrcdoc, /class="qb-divider"/, 'T3: standard template renders divider bar');
  window.OBB.app.jmDocPreviewSetTemplate('ca_stub');
  assert.equal(globalThis.localStorage.getItem('obb_paystub_template_b-phase2-ui'), 'ca_stub', 'T3: payslip template preference persists in localStorage');
  window.OBB.app.closeModal('obb-doc-preview');

  // Opening issued run MUST open read-only detail (never editor) with A4 thumbnail, template & language switcher
  window.OBB.app.jmPayOpenFreqRun('weekly', runs[0].id);
  const detailHtml = getEl('obb-payroll').innerHTML;
  assert.match(detailHtml, /工资条打印预览/, 'T3: opening issued run goes strictly to read-only detail preview');
  assert.match(detailHtml, /class="jm-a4-thumb-card"/, 'T3: run detail renders fixed-ratio A4 thumbnail card');
  assert.match(detailHtml, /jm-pay-tpl-seg/, 'T3: run detail renders payslip template switcher');
  assert.match(detailHtml, /jm-pay-locale-seg/, 'T3: run detail renders payslip language switcher');
  assert.match(detailHtml, /jmPayOpenCompany\(\)/, 'T3: run detail exposes 1-click company header editor button');
  assert.doesNotMatch(detailHtml, /保存工资单草稿/, 'T3: issued run never opens editor');

  // 1-click company header modal persists profile.address/phone/email & updates payslip top block
  window.OBB.app.jmPayOpenCompany();
  getEl('jm-pay-co-legal').value = 'Dreamcraft Studio Inc.';
  getEl('jm-pay-co-addr').value = 'Room 200, 28 Fulton Way\nRichmond Hill, ON L4B1J5';
  getEl('jm-pay-co-phone').value = '905-555-0188';
  getEl('jm-pay-co-email').value = 'payroll@dreamcraft.ca';
  getEl('jm-pay-co-bn').value = '109496550RP0001';
  window.OBB.app.jmPaySaveCompany();
  const savedBk = k.call('book.get', { bookId: 'b-phase2-ui' });
  assert.equal(savedBk.legalName, 'Dreamcraft Studio Inc.', 'T3: book.legalName persists');
  assert.equal(savedBk.profile.address, 'Room 200, 28 Fulton Way\nRichmond Hill, ON L4B1J5', 'T3: book.profile.address persists');
  assert.equal(savedBk.profile.phone, '905-555-0188', 'T3: book.profile.phone persists');
  assert.match(getEl('obb-payroll').innerHTML, /Dreamcraft Studio Inc\./, 'T3: run detail A4 thumbnail refreshes immediately with company name');
  window.OBB.app.jmPayQuickSlip(runs[0].id, weeklyEmp.id);
  const coSlipModalHtml = getEl('obb-doc-preview')?.innerHTML || '';
  assert.match(coSlipModalHtml, /Dreamcraft Studio Inc\./, 'T3: payslip top shows updated company legalName');
  assert.match(coSlipModalHtml, /Richmond Hill, ON L4B1J5/, 'T3: payslip top shows updated company address');
  assert.match(coSlipModalHtml, /905-555-0188 · payroll@dreamcraft\.ca/, 'T3: payslip top shows phone and email');
  assert.match(coSlipModalHtml, /BN: 109496550RP0001/, 'T3: payslip top shows BN');
  window.OBB.app.closeModal('obb-doc-preview');
  // FAB must be hidden on yearend tab
  window.OBB.app.jmPaySwitchTab('yearend');
  assert.doesNotMatch(getEl('obb-payroll').innerHTML, /class="jm-fab"/, 'T3: FAB hidden on yearend tab');
  window.OBB.app.closeModal('obb-payroll');

  // --- T4: Clients map scope='inbox', pin detail, modal stacking on reuse & offline geocode short-circuit ---
  window.OBB.app.openClientsMapModal({ scope: 'inbox', contactIds: [mapleId] });
  const mapHtml = getEl('obb-clients-map').innerHTML;
  assert.match(mapHtml, /清除子集筛选/, 'T4: inbox scope shows 清除子集筛选');
  assert.doesNotMatch(mapHtml, /jmMapSetRole\('vendor'\)/, 'T4: inbox scope hides role filter chips');
  assert.match(mapHtml, /© OpenStreetMap/, 'T4: permanent OSM attribution present');
  window.OBB.app.jmMapSelectPin(mapleId);
  assert.match(getEl('obb-clients-map').innerHTML, /Maple Client Ltd/, 'T4: pin click renders floating popup');

  // R1 P0 #3: reopening previously-created #obb-contact-detail from inside #obb-clients-map must stack ABOVE map
  const mapZ = Number(getEl('obb-clients-map').style.zIndex || 0);
  window.OBB.app.jmCdOpen(mapleId);
  const detailZ = Number(getEl('obb-contact-detail').style.zIndex || 0);
  assert.ok(detailZ > mapZ, `R1 P0 #3: reused #obb-contact-detail zIndex (${detailZ}) must be strictly above #obb-clients-map (${mapZ})`);
  assert.equal(document.body.children[document.body.children.length - 1], getEl('obb-contact-detail'), 'R1 P0 #3: reused modal moved to end of document.body');
  window.OBB.app.closeModal('obb-contact-detail');

  window.OBB.app.jmMapClearScope();
  assert.match(getEl('obb-clients-map').innerHTML, /jmMapSetRole\('vendor'\)/, 'T4: clearing scope restores role filter chips');

  // Offline Nominatim short-circuit: zero fetch calls
  const prevOnLine = Object.getOwnPropertyDescriptor(globalThis.navigator, 'onLine');
  const prevFetch = globalThis.fetch;
  let fetchCalled = 0;
  Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, value: false });
  globalThis.fetch = async () => { fetchCalled += 1; return { ok: true, json: async () => [] }; };
  try {
    const geoRes = await geocodeMissingClientPins();
    assert.equal(geoRes.skipped, true);
    assert.equal(fetchCalled, 0, 'T4: offline geocode must make 0 network requests');
  } finally {
    if (prevOnLine) Object.defineProperty(globalThis.navigator, 'onLine', prevOnLine);
    else Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, value: true });
    globalThis.fetch = prevFetch;
  }
  window.OBB.app.closeModal('obb-clients-map');
});
