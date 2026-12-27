// 用途：JoshMoney 小票迁移脚本单元测试（dry-run/apply/去重/匹配校验）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  parseCliArgs,
  parseReceiptUriList,
  basenameOfUri,
  normalizeReceiptName,
  extractReceiptRefsFromTx,
  matchReceiptName,
  planReceiptMigration,
  createReadOnlyJmDriveClient,
  createObbDriveClient,
  executeReceiptMigration,
  loadOpenBizBooksOAuthConfig,
} from './migrate-joshmoney-receipts.mjs';

test('parseCliArgs defaults to --dry-run and switches only with --apply', () => {
  const def = parseCliArgs(['--db', '/tmp/a.sqlite']);
  assert.equal(def.dryRun, true);
  assert.equal(def.apply, false);

  const explicitDry = parseCliArgs(['--db', '/tmp/a.sqlite', '--apply', '--dry-run']);
  assert.equal(explicitDry.dryRun, true);
  assert.equal(explicitDry.apply, false);

  const applied = parseCliArgs(['--db', '/tmp/a.sqlite', '--apply', '--book', 'jm-1']);
  assert.equal(applied.dryRun, false);
  assert.equal(applied.apply, true);
  assert.equal(applied.book, 'jm-1');
});

test('parseReceiptUriList and extractReceiptRefsFromTx handle single URIs, JSON lists, and legacyReceiptName', () => {
  assert.deepEqual(parseReceiptUriList(null), []);
  assert.deepEqual(parseReceiptUriList('file:///var/mobile/Documents/receipts/R-01.jpg?v=2'), [
    'file:///var/mobile/Documents/receipts/R-01.jpg?v=2',
  ]);
  assert.deepEqual(parseReceiptUriList('["file:///a/r1.jpg", "/b/r2.png"]'), [
    'file:///a/r1.jpg',
    '/b/r2.png',
  ]);

  assert.equal(basenameOfUri('file:///var/mobile/Documents/receipts/Costco%2001.jpg?t=1'), 'Costco 01.jpg');
  assert.equal(normalizeReceiptName('R-2026-01-u3k9ab.jpeg'), 'r-2026-01.jpg');

  const refs = extractReceiptRefsFromTx({
    id: 'tx-1',
    book_id: 'jm-b1',
    date: '2026-05-01',
    memo: 'Home Depot',
    drive_file_id: '',
    provenance_json: JSON.stringify({
      importedFrom: 'joshmoney',
      receiptUri: '["file:///Documents/receipts/hd-001.jpg", "file:///Documents/receipts/hd-002.png"]',
      legacyReceiptName: 'hd-001.jpg',
    }),
  });
  assert.deepEqual(refs.refNames, ['hd-001.jpg', 'hd-002.png']);
  assert.equal(refs.existingDriveFileId, null);
});

test('matchReceiptName handles exact, case-insensitive, normalized work tags, ambiguous, and unmatched', () => {
  const jmFiles = [
    { id: 'jm1', name: 'Costco-2026-01.jpg', path: 'JoshMoney/Receipts/2026/Costco-2026-01.jpg' },
    { id: 'jm2', name: 'SHELL_002.JPG', path: 'JoshMoney/Receipts/2026/SHELL_002.JPG' },
    { id: 'jm3', name: 'Staples-003-u9x1a.jpg', path: 'JoshMoney/Receipts/2026/Staples-003-u9x1a.jpg' },
    { id: 'jm4', name: 'dup.jpg', path: 'JoshMoney/Receipts/2025/dup.jpg' },
    { id: 'jm5', name: 'dup.jpg', path: 'JoshMoney/Receipts/2026/dup.jpg' },
  ];

  const exact = matchReceiptName('Costco-2026-01.jpg', jmFiles);
  assert.equal(exact.status, 'matched');
  assert.equal(exact.matchKind, 'exact');
  assert.equal(exact.file.id, 'jm1');

  const ci = matchReceiptName('shell_002.jpg', jmFiles);
  assert.equal(ci.status, 'matched');
  assert.equal(ci.matchKind, 'case_insensitive');
  assert.equal(ci.file.id, 'jm2');

  const norm = matchReceiptName('Staples-003.jpeg', jmFiles);
  assert.equal(norm.status, 'matched');
  assert.equal(norm.matchKind, 'normalized');
  assert.equal(norm.file.id, 'jm3');

  const amb = matchReceiptName('dup.jpg', jmFiles);
  assert.equal(amb.status, 'ambiguous');
  assert.equal(amb.candidates.length, 2);

  const miss = matchReceiptName('nonexistent.jpg', jmFiles);
  assert.equal(miss.status, 'unmatched');
});

test('planReceiptMigration deduplicates already-linked, existing OpenBizBooks files, and shared JM receipts', () => {
  const transactions = [
    { id: 'tx-already', book_id: 'b1', drive_file_id: 'obb-existing-id', provenance_json: JSON.stringify({ receiptUri: 'a.jpg' }) },
    { id: 'tx-reuse', book_id: 'b1', drive_file_id: null, provenance_json: JSON.stringify({ receiptUri: 'already-in-obb.jpg' }) },
    { id: 'tx-up-1', book_id: 'b1', drive_file_id: null, provenance_json: JSON.stringify({ receiptUri: 'file:///docs/shared.jpg' }) },
    { id: 'tx-up-2', book_id: 'b1', drive_file_id: null, legacyReceiptName: 'shared.jpg' },
    { id: 'tx-miss', book_id: 'b1', drive_file_id: null, provenance_json: JSON.stringify({ receiptUri: 'missing.jpg' }) },
  ];
  const jmFiles = [
    { id: 'jm-a', name: 'a.jpg', path: 'JoshMoney/Receipts/a.jpg' },
    { id: 'jm-reuse', name: 'already-in-obb.jpg', path: 'JoshMoney/Receipts/already-in-obb.jpg' },
    { id: 'jm-shared', name: 'shared.jpg', path: 'JoshMoney/Receipts/shared.jpg' },
  ];
  const obbFiles = [
    { id: 'obb-reuse-99', name: 'already-in-obb.jpg' },
  ];

  const plan = planReceiptMigration({ transactions, jmFiles, obbFiles });
  assert.equal(plan.summary.totalWithRefs, 5);
  assert.equal(plan.summary.alreadyLinked, 1);
  assert.equal(plan.summary.matchedReuseExisting, 1);
  assert.equal(plan.summary.matchedUpload, 1);
  assert.equal(plan.summary.matchedDedupLink, 1);
  assert.equal(plan.summary.unmatched, 1);
  assert.equal(plan.summary.uniqueDownloadsNeeded, 1);

  const byId = Object.fromEntries(plan.items.map((x) => [x.txId, x]));
  assert.equal(byId['tx-already'].action, 'skip_already_linked');
  assert.equal(byId['tx-reuse'].action, 'reuse_existing');
  assert.equal(byId['tx-reuse'].obbFileId, 'obb-reuse-99');
  assert.equal(byId['tx-up-1'].action, 'upload_and_link');
  assert.equal(byId['tx-up-2'].action, 'link_dedup_upload');
  assert.equal(byId['tx-up-2'].dedupOfTxId, 'tx-up-1');
  assert.equal(byId['tx-miss'].action, 'unmatched');
});

function createFakeDriveFetch({ jmTree, obbSeed = [] }) {
  const jmMethods = [];
  const obbReqs = [];
  const obbFiles = [...obbSeed];
  let seq = 0;

  const jsonResp = (obj, status = 200) => ({
    ok: status < 400,
    status,
    json: async () => obj,
    text: async () => JSON.stringify(obj),
  });

  const fetchImpl = async (url, init = {}) => {
    const auth = init.headers?.Authorization || '';
    const method = (init.method || 'GET').toUpperCase();
    const u = new URL(url);

    if (auth === 'Bearer jm-tok') {
      jmMethods.push(method);
      assert.equal(method, 'GET', 'JoshMoney Drive client must NEVER send non-GET requests');
      if (u.searchParams.get('alt') === 'media') {
        const fid = u.pathname.split('/').pop();
        const f = jmTree.contents[fid];
        if (!f) return jsonResp({}, 404);
        return {
          ok: true,
          status: 200,
          headers: new Map([['content-type', 'image/jpeg']]),
          arrayBuffer: async () => f.buffer.slice(f.byteOffset, f.byteOffset + f.byteLength),
        };
      }
      const q = u.searchParams.get('q') || '';
      const parentMatch = q.match(/'([^']+)' in parents/);
      const nameMatch = q.match(/name = '([^']+)'/);
      const parent = parentMatch?.[1] || 'root';
      let files = (jmTree.children[parent] || []);
      if (nameMatch) files = files.filter((x) => x.name === nameMatch[1]);
      return jsonResp({ files });
    }

    if (auth === 'Bearer obb-tok') {
      obbReqs.push({ method, url });
      if (u.pathname.includes('/upload/') && method === 'POST') {
        const id = `obb-new-${++seq}`;
        const raw = Buffer.from(init.body).toString('utf8');
        const meta = JSON.parse(raw.split('\r\n\r\n')[1].split('\r\n')[0]);
        const created = { id, name: meta.name, parents: meta.parents, webViewLink: `https://drive.google.com/file/d/${id}/view` };
        obbFiles.push(created);
        return jsonResp(created);
      }
      if (u.pathname.endsWith('/files') && method === 'POST') {
        const meta = JSON.parse(init.body);
        const id = `obb-folder-${++seq}`;
        obbFiles.push({ id, name: meta.name, mimeType: meta.mimeType, parents: meta.parents });
        return jsonResp({ id });
      }
      if (u.pathname.endsWith('/files') && method === 'GET') {
        const q = u.searchParams.get('q') || '';
        const parentMatch = q.match(/'([^']+)' in parents/);
        const nameMatch = q.match(/name = '([^']+)'/);
        const parent = parentMatch?.[1] || 'root';
        let files = obbFiles.filter((f) => (f.parents || []).includes(parent));
        if (nameMatch) files = files.filter((f) => f.name === nameMatch[1]);
        if (q.includes('mimeType !=')) files = files.filter((f) => f.mimeType !== 'application/vnd.google-apps.folder');
        return jsonResp({ files });
      }
    }
    return jsonResp({}, 401);
  };

  return { fetchImpl, jmMethods, obbReqs, obbFiles };
}

function createTempLedgerDb() {
  const dir = mkdtempSync(join(tmpdir(), 'obb-jm-rec-'));
  const dbPath = join(dir, 'ledger.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE transactions (
      id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      entry_kind TEXT NOT NULL DEFAULT 'expense',
      date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'posted',
      memo TEXT NOT NULL DEFAULT '',
      drive_file_id TEXT,
      provenance_json TEXT NOT NULL DEFAULT '{}',
      total_cents INTEGER NOT NULL DEFAULT 0,
      tax_cents INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE transaction_lines (
      id TEXT PRIMARY KEY,
      transaction_id TEXT NOT NULL,
      line_no INTEGER NOT NULL DEFAULT 0,
      account_id TEXT NOT NULL,
      debit_cents INTEGER NOT NULL DEFAULT 0,
      credit_cents INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE jm_drive_files (
      local_name TEXT PRIMARY KEY,
      root_kind TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      drive_file_id TEXT,
      drive_folder_path TEXT NOT NULL DEFAULT '',
      drive_file_name TEXT NOT NULL DEFAULT '',
      icloud_synced INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE jm_oplog (
      op_id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      hlc TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      issued_version INTEGER NOT NULL DEFAULT 0,
      payload_json TEXT NOT NULL,
      server_seq INTEGER,
      created_at TEXT NOT NULL
    );
    INSERT INTO transactions (id, book_id, date, memo, drive_file_id, provenance_json, total_cents, created_at, updated_at)
    VALUES
      ('jm:t1', 'jm-b1', '2026-08-01', 'Home Depot', NULL, '{"importedFrom":"joshmoney","receiptUri":"file:///docs/receipts/hd-1.jpg"}', 11300, '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z'),
      ('jm:t2', 'jm-b1', '2026-08-02', 'Home Depot duplicate ref', NULL, '{"importedFrom":"joshmoney","receiptUri":"file:///docs/receipts/hd-1.jpg"}', 11300, '2026-08-02T00:00:00Z', '2026-08-02T00:00:00Z'),
      ('jm:t3', 'jm-b1', '2026-08-03', 'Already migrated', 'obb-keep-1', '{"importedFrom":"joshmoney","receiptUri":"file:///docs/receipts/old.jpg"}', 5000, '2026-08-03T00:00:00Z', '2026-08-03T00:00:00Z');
  `);
  db.close();
  return { dir, dbPath };
}

test('dry-run never uploads or writes SQLite, while --apply downloads once, uploads, and links SQLite + OpLog', async () => {
  const { dir, dbPath } = createTempLedgerDb();
  try {
    const fake = createFakeDriveFetch({
      jmTree: {
        children: {
          root: [{ id: 'jm-app', name: 'JoshMoney', mimeType: 'application/vnd.google-apps.folder' }],
          'jm-app': [{ id: 'jm-rec', name: 'Receipts', mimeType: 'application/vnd.google-apps.folder' }],
          'jm-rec': [{ id: 'jm-yr', name: '2026', mimeType: 'application/vnd.google-apps.folder' }],
          'jm-yr': [{ id: 'jm-f1', name: 'hd-1.jpg', mimeType: 'image/jpeg', size: '9' }],
        },
        contents: {
          'jm-f1': Buffer.from('jpegbytes'),
        },
      },
    });
    const jmClient = createReadOnlyJmDriveClient({ token: 'jm-tok', fetchImpl: fake.fetchImpl });
    const obbClient = createObbDriveClient({ token: 'obb-tok', fetchImpl: fake.fetchImpl });

    const dbRead = new DatabaseSync(dbPath, { readOnly: true });
    const txs = dbRead.prepare('SELECT * FROM transactions').all();
    dbRead.close();

    // 1. Dry-run: zero uploads, zero SQLite writes
    const dry = await executeReceiptMigration({
      transactions: txs,
      jmClient,
      obbClient,
      apply: false,
      dbPath,
    });
    assert.equal(dry.mode, 'dry-run');
    assert.equal(dry.summary.matchedUpload, 1);
    assert.equal(dry.summary.matchedDedupLink, 1);
    assert.equal(dry.summary.alreadyLinked, 1);
    assert.equal(fake.obbReqs.filter((r) => r.method === 'POST').length, 0);

    const dbAfterDry = new DatabaseSync(dbPath, { readOnly: true });
    assert.equal(dbAfterDry.prepare("SELECT drive_file_id FROM transactions WHERE id='jm:t1'").get().drive_file_id, null);
    assert.equal(dbAfterDry.prepare('SELECT COUNT(*) AS n FROM jm_oplog').get().n, 0);
    dbAfterDry.close();

    // 2. Apply: downloads once, uploads once to OpenBizBooks/Receipts, updates both jm:t1 & jm:t2, skips jm:t3
    const applied = await executeReceiptMigration({
      transactions: txs,
      jmClient,
      obbClient,
      apply: true,
      dbPath,
      nowIso: '2026-11-21T18:00:00Z',
    });
    assert.equal(applied.mode, 'apply');
    assert.equal(applied.applied.uploadedCount, 1);
    assert.equal(applied.applied.linkedCount, 2);
    assert.equal(applied.applied.dbStats.updatedTransactions, 2);
    assert.equal(applied.applied.dbStats.recordedOps, 2);
    assert.ok(fake.jmMethods.every((m) => m === 'GET'));

    const dbAfterApply = new DatabaseSync(dbPath, { readOnly: true });
    const t1 = dbAfterApply.prepare("SELECT drive_file_id FROM transactions WHERE id='jm:t1'").get();
    const t2 = dbAfterApply.prepare("SELECT drive_file_id FROM transactions WHERE id='jm:t2'").get();
    const t3 = dbAfterApply.prepare("SELECT drive_file_id FROM transactions WHERE id='jm:t3'").get();
    assert.equal(t1.drive_file_id, 'obb-new-3');
    assert.equal(t2.drive_file_id, 'obb-new-3');
    assert.equal(t3.drive_file_id, 'obb-keep-1');
    assert.equal(dbAfterApply.prepare("SELECT drive_file_id FROM jm_drive_files WHERE local_name='hd-1.jpg'").get().drive_file_id, 'obb-new-3');
    assert.equal(dbAfterApply.prepare('SELECT COUNT(*) AS n FROM jm_oplog').get().n, 2);
    dbAfterApply.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadOpenBizBooksOAuthConfig resolves OpenBizBooks web client id', () => {
  const cfg = loadOpenBizBooksOAuthConfig();
  assert.equal(cfg.projectId, 'openbizbooks');
  assert.match(cfg.webClientId, /^765649870515-.*\.apps\.googleusercontent\.com$/);
});
