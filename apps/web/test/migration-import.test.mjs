import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMigrationFile, trialTotals } from '../src/migration-import-core.mjs';

test('IIF balanced entry imports, unbalanced rejected', () => {
  const iif = ['!TRNS\tTRNSTYPE\tDATE\tACCNT\tNAME\tAMOUNT\tMEMO', '!SPL\tTRNSTYPE\tDATE\tACCNT\tNAME\tAMOUNT\tMEMO', '!ENDTRNS',
    'TRNS\tGENERAL JOURNAL\t01/15/2026\t1000 Bank\t\t1000.00\tOpening',
    'SPL\tGENERAL JOURNAL\t01/15/2026\t3000 Equity\t\t-1000.00\tOpening', 'ENDTRNS',
    'TRNS\tGENERAL JOURNAL\t01/16/2026\t1000 Bank\t\t50.00\tBad',
    'SPL\tGENERAL JOURNAL\t01/16/2026\t4000 Sales\t\t-40.00\tBad', 'ENDTRNS'].join('\n');
  const r = parseMigrationFile('books.iif', iif);
  assert.equal(r.entries.length, 1);
  assert.equal(r.rejected.length, 1);
  assert.deepEqual(trialTotals(r.entries), { debitCents: 100000, creditCents: 100000 });
});

test('Xero journal CSV groups and balances', () => {
  const csv = 'Date,Journal,Account,Debit,Credit,Description\n2026-02-01,J1,8810 Office,113.00,,Supplies\n2026-02-01,J1,1000 Bank,,113.00,Supplies\n';
  const r = parseMigrationFile('xero.csv', csv);
  assert.equal(r.entries.length, 1);
  assert.equal(r.entries[0].totalCents, 11300);
});
