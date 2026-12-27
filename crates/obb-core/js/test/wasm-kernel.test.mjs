// WASM kernel acceptance (runs the exact .wasm the web workbench and the Worker load):
// 1. all 446 golden cases through `golden.eval`
// 2. semantic tools + proposals + capsules on the in-module SQLite
// 3. database export → fresh instance import round-trip
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { ObbKernel } from '../obb-kernel.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const crate = join(here, '..', '..');
const repo = join(crate, '..', '..');
const wasmPath = join(crate, 'target/wasm32-unknown-unknown/release/obb_core.wasm');
const wasm = new WebAssembly.Module(readFileSync(wasmPath));

function close(actual, expected, ctx) {
  if (typeof expected === 'number') {
    assert.equal(typeof actual, 'number', `${ctx}: expected number, got ${JSON.stringify(actual)}`);
    assert.ok(Math.abs(actual - expected) < 1e-6, `${ctx}: ${actual} vs ${expected}`);
  } else if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `${ctx}: expected array`);
    assert.equal(actual.length, expected.length, `${ctx}: length`);
    expected.forEach((e, i) => close(actual[i], e, `${ctx}[${i}]`));
  } else if (expected && typeof expected === 'object') {
    for (const [k, v] of Object.entries(expected)) {
      assert.ok(actual && k in actual, `${ctx}: missing key ${k}`);
      close(actual[k], v, `${ctx}.${k}`);
    }
  } else {
    assert.deepEqual(actual, expected, ctx);
  }
}

test('446 golden cases pass on the WASM build', async () => {
  const k = await ObbKernel.load(wasm, { dbPath: 'golden.sqlite' });
  const files = { 'mileage': 30, 'sales-tax': 101, 'reports': 5, 'payroll-ca': 138, 'payroll-us': 172 };
  let total = 0;
  for (const [file, n] of Object.entries(files)) {
    const doc = JSON.parse(readFileSync(join(repo, 'fixtures/golden', `${file}.json`), 'utf8'));
    assert.equal(doc.cases.length, n, file);
    doc.cases.forEach((c, i) => {
      const out = k.call('golden.eval', { file, fn: c.fn, input: c.input });
      close(out, c.output, `${file}[${i}:${c.name ?? c.fn}]`);
      total++;
    });
  }
  assert.equal(total, 446);
});

function capsules() {
  const dir = join(repo, 'modules');
  return readdirSync(dir)
    .filter((d) => existsSync(join(dir, d, 'manifest.json')))
    .map((d) => {
      const manifest = readFileSync(join(dir, d, 'manifest.json'), 'utf8');
      const parts = JSON.parse(manifest).parts;
      if (!parts) return null;
      return { manifest, parts: parts.map((name) => ({ name, raw: readFileSync(join(dir, d, name), 'utf8') })) };
    })
    .filter(Boolean);
}

const MCP = { type: 'external_mcp', client_id: 'node-test' };
const OWNER = { type: 'in_app_owner', actor_id: 'josh' };

test('tools, proposals, capsules and DB round-trip run inside WASM', async () => {
  const k = await ObbKernel.load(wasm, { dbPath: 'book.sqlite' });
  const caps = capsules();
  const now = '2026-11-21T12:00:00.000Z';
  const tool = (name, args, caller = MCP) =>
    k.call('tools.call', { bookId: 'b1', name, arguments: args, callerOrigin: caller, capsules: caps, now });

  k.call('book.create', { bookId: 'b1', name: 'Web Co', country: 'CA', region: 'ON', currency: 'CAD', taxRegistered: true, openingBankCents: 100000, now });
  const list = k.call('tools.list', { bookId: 'b1', callerOrigin: MCP, capsules: caps, now }).tools;
  const ownerList = k.call('tools.list', { bookId: 'b1', callerOrigin: OWNER, capsules: caps, now }).tools;
  assert.equal(list.length, ownerList.length - 4, 'external MCP sees every core tool except the owner-only ones (resolve_proposal, mark_delivery, transfer_between_books, undo_book_transfer)');
  assert.ok(list.length >= 20);

  const approve = (staged) =>
    tool('resolve_proposal', { proposal_id: staged.proposalId, decision: 'approve' }, OWNER);

  approve(tool('propose_module_toggle', { idempotency_key: 'm', module_id: 'mod-invoicing', operation: 'install' }));
  const inv = tool('propose_invoice', { idempotency_key: 'i', customer: 'Acme', lines: [{ description: 'x', quantity: 3, unit_price: '99.99' }], date: '2026-11-01' });
  assert.equal(inv.card.subtotalCents, 29997);
  assert.equal(inv.card.taxCents, 3900); // 13% of 299.97 = 38.9961
  approve(inv);
  approve(tool('propose_document_transition', { idempotency_key: 't', doc_id: inv.details.invoiceId, action: 'issue' }));

  assert.throws(() => tool('resolve_proposal', { proposal_id: 'x', decision: 'approve' }), (e) => e.code === 'MCP_CALLER_FORBIDDEN');

  const bytes = k.exportDb();
  assert.equal(new TextDecoder().decode(bytes.slice(0, 15)), 'SQLite format 3');

  // A brand-new instance (e.g. next page load) restores the exact ledger.
  const k2 = await ObbKernel.load(wasm, { dbPath: 'book.sqlite' });
  k2.importDb(bytes);
  const docs = k2.call('tools.call', { bookId: 'b1', name: 'query_ledger', arguments: { scope: 'documents' }, callerOrigin: MCP, capsules: caps, now });
  assert.equal(docs.count, 1);
  assert.equal(docs.items[0].status, 'issued');
  assert.equal(docs.items[0].totalCents, 33897);
  const st = k2.call('tools.call', { bookId: 'b1', name: 'get_tax_and_cashflow_status', arguments: { as_of: '2026-11-21' }, callerOrigin: MCP, capsules: caps, now });
  assert.equal(st.cashflow.receivableCents, 33897);
  assert.equal(st.salesTax.collectedCents, 3900);

  // Duplicate expense 1-tap merge & undo across WASM boundary
  for (let i = 1; i <= 5; i++) {
    approve(tool('propose_expense', { idempotency_key: `dup-813-${i}`, amount: '813.60', date: '2025-08-11', merchant: 'Ads', tax_rate: 0 }));
  }
  const mBefore = k2.call('tools.call', { bookId: 'b1', name: 'get_system_manifest', arguments: { as_of: '2026-11-21' }, callerOrigin: OWNER, capsules: caps, now });
  assert.ok(!mBefore.alerts.some((a) => a.probeId === 'duplicate_expense_suspect')); // k vs k2 isolation check
  const mDup = tool('get_system_manifest', { as_of: '2026-11-21' }, OWNER);
  const dupAlert = mDup.alerts.find((a) => a.probeId === 'duplicate_expense_suspect');
  assert.equal(dupAlert.details.count, 5);
  assert.equal(dupAlert.details.canAutoMerge, true);
  assert.equal(dupAlert.details.redundantTotalCents, 325440);
  const merged = k.call('ledger.mergeDuplicates', { bookId: 'b1', date: '2025-08-11', totalCents: 81360, now });
  assert.equal(merged.voidedCount, 4);
  assert.equal(merged.savedTotalCents, 325440);
  assert.ok(!tool('get_system_manifest', { as_of: '2026-11-21' }, OWNER).alerts.some((a) => a.probeId === 'duplicate_expense_suspect'));
  const undone = k.call('ledger.restoreTransactions', { bookId: 'b1', txIds: merged.voidedIds, now });
  assert.equal(undone.count, 4);
  assert.ok(tool('get_system_manifest', { as_of: '2026-11-21' }, OWNER).alerts.some((a) => a.probeId === 'duplicate_expense_suspect'));

  assert.throws(() => k2.importDb(new Uint8Array([1, 2, 3])), /import failed/);
});

test('drive.attachTransaction, ledger.amendStandaloneJournal & local: export guard across WASM', async () => {
  const k = await ObbKernel.load(wasm, { dbPath: 'direct_entry.sqlite' });
  const now = '2026-11-22T12:00:00.000Z';
  const tool = (name, args, caller = OWNER) =>
    k.call('tools.call', { bookId: 'b1', name, arguments: args, callerOrigin: caller, now });

  k.call('book.create', { bookId: 'b1', name: 'Direct Co', country: 'CA', region: 'ON', currency: 'CAD', taxRegistered: true, openingBankCents: 100000, now });

  // Stage & approve expense with local: receipt
  const st = tool('propose_expense', { idempotency_key: 'w-exp-1', amount: '150.00', date: '2026-11-10', merchant: 'Home Depot', drive_file_id: 'local:rec_w1' });
  const res = tool('resolve_proposal', { proposal_id: st.proposalId, decision: 'approve' });
  const txId = res.proposal.resolvedEntityId;

  // CPA export must not emit dead URL for local:
  const exp1 = k.call('cfo.cpaExport', { bookId: 'b1', year: 2026, asOfDate: '2026-11-22' });
  const gl1 = exp1.files.find((f) => f.filename === 'general_ledger_2026.csv').content;
  assert.ok(!gl1.includes('drive.google.com/file/d/local:'));
  assert.equal(exp1.summary.receiptsWithDriveCount, 0);
  assert.equal(exp1.summary.auditFindings.missingReceiptCount, 1);

  // Amend standalone journal: change category & amount while preserving local: receipt
  const amended = k.call('ledger.amendStandaloneJournal', {
    bookId: 'b1', txId, expenseAccount: '8523', amountCents: 22600, memo: 'Amended meal', now, deviceId: 'web',
  });
  assert.equal(amended.amended, true);
  assert.equal(amended.totalCents, 22600);
  assert.equal(amended.taxCents, 2600);
  assert.equal(amended.driveFileId, 'local:rec_w1');
  const inv = k.call('ledger.verifyInvariants', { bookId: 'b1', repair: false });
  assert.equal(inv.ok, true);

  // Backfill real Drive file ID via drive.attachTransaction
  const att = k.call('drive.attachTransaction', {
    bookId: 'b1', txId, driveFileId: 'gdrive_wasm_001', localName: 'rec_w1.jpg', sha256: 'deadbeef', folderPath: '2026/11', now, deviceId: 'web',
  });
  assert.equal(att.attached, true);
  assert.equal(att.previousDriveFileId, 'local:rec_w1');
  assert.equal(att.driveRegistryRecorded, true);

  // CPA export now includes real Drive URL and 0 missing receipts
  const exp2 = k.call('cfo.cpaExport', { bookId: 'b1', year: 2026, asOfDate: '2026-11-22' });
  const gl2 = exp2.files.find((f) => f.filename === 'general_ledger_2026.csv').content;
  assert.ok(gl2.includes('https://drive.google.com/file/d/gdrive_wasm_001/view'));
  assert.equal(exp2.summary.receiptsWithDriveCount, 1);
  assert.equal(exp2.summary.auditFindings.missingReceiptCount, 0);
});

test('a failing plan step reaches JS as structured failedStep (not parsed from the message)', async () => {
  const k = await ObbKernel.load(wasm, { dbPath: 'plan-fail.sqlite' });
  const now = '2026-11-21T12:00:00.000Z';
  const tool = (name, args, caller = MCP) => k.call('tools.call', { bookId: 'b1', name, arguments: args, callerOrigin: caller, capsules: capsules(), now });
  k.call('book.create', { bookId: 'b1', name: 'Web Co', country: 'CA', region: 'ON', currency: 'CAD', taxRegistered: true, openingBankCents: 100000, now });
  const s = tool('propose_expense', { idempotency_key: 'e1', amount: '10.00', merchant: 'Shell', date: '2026-11-20' });
  const posted = tool('resolve_proposal', { proposal_id: s.proposalId, decision: 'approve' }, OWNER).proposal.resolvedEntityId;
  let err;
  try {
    tool('propose_plan', { idempotency_key: 'pf', steps: [
      { tool: 'void_entry', args: { tx_id: posted } },
      { tool: 'amend_entry', args: { tx_id: '$1.transactionId', expense_account: '0000' } },
    ] });
  } catch (e) { err = e; }
  assert.ok(err, 'plan must fail');
  assert.equal(err.failedStep.step, 2);
  assert.equal(err.failedStep.tool, 'amend_entry');
  assert.ok(err.failedStep.reason);
});

test('P0-6: external host identity is a ceiling; direct-write RPC and unsigned hotSwap are refused', async () => {
  const now = '2026-11-21T12:00:00.000Z';
  // Owner host creates the book and exports it (owner local flow unchanged).
  const owner = await ObbKernel.load(wasm, { dbPath: 'gate-owner.sqlite', identity: OWNER });
  owner.call('book.create', { bookId: 'b1', name: 'Gate Co', country: 'CA', region: 'ON', currency: 'CAD', taxRegistered: true, openingBankCents: 100000, now });
  assert.equal(owner.call('core.info', {}).taxpackOfficial, true, 'embedded official pack verifies');
  const bytes = owner.exportDb();

  // External host (Worker MCP shape): same book, external ceiling.
  const ext = await ObbKernel.load(wasm, { dbPath: 'gate-ext.sqlite', identity: MCP });
  ext.importDb(bytes);
  // Self-reported owner cannot upgrade the external host.
  for (const [method, params] of [
    ['ledger.postJournal', { bookId: 'b1', callerOrigin: OWNER }],
    ['book.create', { bookId: 'b2', name: 'Nope', callerOrigin: OWNER }],
    ['moduleDoc.transitionStatus', { bookId: 'b1', callerOrigin: OWNER }],
    ['taxpack.hotSwap', { json: '{}', callerOrigin: OWNER }],
    ['proposal.resolve', { bookId: 'b1', proposalId: 'p1', decision: 'approve', callerOrigin: OWNER }],
  ]) {
    const res = ext.invoke(method, params);
    assert.equal(res.ok, false, `${method} must be refused`);
    assert.equal(res.errorDetail.code, 'DIRECT_RPC_FORBIDDEN', method);
  }
  // Read/propose surface still works as external.
  const tools = ext.call('tools.list', { bookId: 'b1', capsules: capsules(), now }).tools;
  assert.ok(tools.length >= 20 && !tools.some((t) => t.name === 'resolve_proposal'));
  const staged = ext.call('tools.call', {
    bookId: 'b1', name: 'propose_expense',
    arguments: { idempotency_key: 'gate-1', amount: '10.00', merchant: 'Shell', date: '2026-11-20' },
    capsules: capsules(), now,
  });
  assert.ok(staged.proposalId, 'external propose still stages a card');

  // Owner host: unsigned/self-claimed-official hotSwap refused, official pack intact.
  const forged = JSON.parse(readFileSync(join(repo, 'modules/taxpacks/ca-us-2026/taxpack.json'), 'utf8'));
  forged.isOfficial = true;
  forged.salesTax.caProvinces.ON[0].rate = 0.01;
  const res = owner.invoke('taxpack.hotSwap', { json: JSON.stringify(forged) });
  assert.equal(res.ok, false);
  assert.equal(res.errorDetail.code, 'TAXPACK_SIGNATURE_INVALID');
  assert.equal(owner.call('core.info', {}).taxpackOfficial, true);
});
