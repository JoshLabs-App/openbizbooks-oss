// 用途：P1-4 银行流水解析/匹配回归（CSV 表头与借贷列、OFX、QIF、分块）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBankFile, parseBankCsv, matchRows, chunkRows, normalizeAmount } from '../src/bank-import-core.mjs';

test('csv with amount column, quoted description, parentheses negative', () => {
  const { rows, skipped } = parseBankCsv('Date,Description,Amount\n2026-01-05,"Costco, Wholesale",-226.00\n01/06/2026,Acme payment,"2,260.00"\n2026-01-07,Fee,(12.50)\nbad,row,here');
  assert.equal(rows.length, 3);
  assert.equal(skipped, 1);
  assert.deepEqual(rows[0], { date: '2026-01-05', description: 'Costco, Wholesale', amount: '-226.00' });
  assert.equal(rows[1].amount, '2260.00');
  assert.equal(rows[2].amount, '-12.50');
});

test('csv with debit/credit columns (Canadian bank style)', () => {
  const { rows } = parseBankCsv('Date,Description,Debit,Credit\n2026-02-01,Hydro One,142.30,\n2026-02-02,Client e-transfer,,1500.00');
  assert.deepEqual(rows.map((r) => r.amount), ['-142.30', '1500.00']);
});

test('ofx and qif parse', () => {
  const ofx = parseBankFile('stmt.ofx', '<OFX><STMTTRN><DTPOSTED>20260105<TRNAMT>-226.00<NAME>Home Depot</STMTTRN><STMTTRN><DTPOSTED>20260106<TRNAMT>2260.00<MEMO>Acme</STMTTRN>');
  assert.equal(ofx.format, 'ofx');
  assert.equal(ofx.rows.length, 2);
  const qif = parseBankFile('stmt.qif', '!Type:Bank\nD01/05/2026\nT-226.00\nPHome Depot\n^\nD01/06/2026\nT2260.00\nPAcme\n^\n');
  assert.equal(qif.rows.length, 2);
  assert.equal(qif.rows[0].date, '2026-01-05');
});

test('matching marks existing entries once; chunking at 100', () => {
  const rows = [
    { date: '2026-01-05', description: 'a', amount: '-226.00' },
    { date: '2026-01-05', description: 'b', amount: '-226.00' },
    { date: '2026-01-06', description: 'c', amount: '10.00' },
  ];
  const matched = matchRows(rows, [{ id: 'e1', date: '2026-01-05', amountCents: -22600 }]);
  assert.equal(matched[0].matchedId, 'e1');
  assert.equal(matched[1].matchedId, null);
  assert.equal(chunkRows(Array.from({ length: 250 }), 100).length, 3);
  assert.equal(normalizeAmount('0.00'), '');
});
