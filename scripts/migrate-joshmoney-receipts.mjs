#!/usr/bin/env node
// 用途：将旧版 JoshMoney 小票原图幂等迁移至 OpenBizBooks/Receipts 并回写 SQLite drive_file_id。
/**
 * O-3 JoshMoney 历史小票一次性迁移脚本
 *
 * 严格遵循 D-25 / D-26 安全与隐私边界：
 *   1. 对 JoshMoney 专案的 Google Drive 严格只读（仅允许 GET 列出与下载原图，绝不改删 JoshMoney 数据）；
 *   2. 使用 OpenBizBooks 专案（APP/00/openbizbooks/google-oauth.json，仅 drive.file 范围）上传到 OpenBizBooks/Receipts；
 *   3. 默认 `--dry-run`：只匹配、去重并输出匹配清单，不上传也不改库；仅传 `--apply` 才真正上传与写回 `drive_file_id`。
 */

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DRIVE_FILE_SCOPE,
  DRIVE_READONLY_SCOPE,
  createReadOnlyJmDriveClient,
  createObbDriveClient,
  loadOpenBizBooksOAuthConfig,
  runLocalLoopbackOAuth,
} from './migrate-joshmoney-drive.mjs';

export {
  DRIVE_FILE_SCOPE,
  DRIVE_READONLY_SCOPE,
  createReadOnlyJmDriveClient,
  createObbDriveClient,
  loadOpenBizBooksOAuthConfig,
  runLocalLoopbackOAuth,
};

// ------------------------------------------------------------------ pure matching & dedup helpers

/** Parses JoshMoney `receipt_uri` (single path/URI or JSON string array). */
export function parseReceiptUriList(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x || '').trim()).filter(Boolean);
  }
  const s = String(raw).trim();
  if (!s) return [];
  if (s.startsWith('[')) {
    try {
      const parsed = JSON.parse(s);
      if (Array.isArray(parsed)) {
        return parsed.map((x) => String(x || '').trim()).filter(Boolean);
      }
    } catch {
      // fall through as plain string
    }
  }
  return [s];
}

/** Extracts clean file basename from a local path, file:// URI, or filename. */
export function basenameOfUri(uri) {
  const s = String(uri || '').trim();
  if (!s) return '';
  const withoutQuery = s.split('#')[0].split('?')[0];
  const parts = withoutQuery.replace(/\\/g, '/').split('/').filter(Boolean);
  const last = parts[parts.length - 1] || '';
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

/**
 * Normalizes a receipt filename stem for fallback matching:
 * strips JoshMoney work-image tags (`-u...` / `-c...`) and maps `.jpeg` -> `.jpg`.
 */
export function normalizeReceiptName(name) {
  const base = basenameOfUri(name).toLowerCase();
  if (!base) return '';
  return base
    .replace(/(-[uc][0-9a-z]+)+(\.[^./]+)$/i, '$2')
    .replace(/\.jpeg$/i, '.jpg');
}

/**
 * Extracts receipt filename references from an OpenBizBooks transaction row
 * (checks `receipt_uri`, `legacyReceiptName`, and `provenance_json.receiptUri`).
 */
export function extractReceiptRefsFromTx(tx) {
  let prov = tx.provenance;
  if (!prov && tx.provenance_json) {
    try {
      prov = typeof tx.provenance_json === 'string'
        ? JSON.parse(tx.provenance_json)
        : tx.provenance_json;
    } catch {
      prov = {};
    }
  }
  prov = prov || {};

  const candidates = [
    ...parseReceiptUriList(tx.receipt_uri),
    ...parseReceiptUriList(tx.receiptUri),
    ...parseReceiptUriList(tx.legacyReceiptName),
    ...parseReceiptUriList(tx.legacy_receipt_name),
    ...parseReceiptUriList(prov.receiptUri),
    ...parseReceiptUriList(prov.receipt_uri),
    ...parseReceiptUriList(prov.legacyReceiptName),
    ...parseReceiptUriList(prov.legacy_receipt_name),
    ...parseReceiptUriList(prov.receiptNames),
  ];

  const seen = new Set();
  const refNames = [];
  for (const raw of candidates) {
    const base = basenameOfUri(raw);
    if (!base) continue;
    const key = base.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    refNames.push(base);
  }

  return {
    txId: String(tx.id || ''),
    bookId: String(tx.book_id || tx.bookId || ''),
    date: String(tx.date || ''),
    memo: String(tx.memo || ''),
    existingDriveFileId: String(tx.drive_file_id || tx.driveFileId || '').trim() || null,
    refNames,
  };
}

/**
 * Matches one receipt filename against JoshMoney Drive files in preference order:
 *   1. exact filename
 *   2. case-insensitive filename
 *   3. normalized work-suffix/extension filename
 */
export function matchReceiptName(refName, jmFiles) {
  const target = basenameOfUri(refName);
  if (!target) return { status: 'unmatched', refName };

  const exact = jmFiles.filter((f) => f.name === target);
  if (exact.length === 1) return { status: 'matched', matchKind: 'exact', refName: target, file: exact[0] };
  if (exact.length > 1) return { status: 'ambiguous', matchKind: 'exact', refName: target, candidates: exact };

  const lower = target.toLowerCase();
  const ci = jmFiles.filter((f) => String(f.name || '').toLowerCase() === lower);
  if (ci.length === 1) return { status: 'matched', matchKind: 'case_insensitive', refName: target, file: ci[0] };
  if (ci.length > 1) return { status: 'ambiguous', matchKind: 'case_insensitive', refName: target, candidates: ci };

  const norm = normalizeReceiptName(target);
  const fuzzy = jmFiles.filter((f) => normalizeReceiptName(f.name) === norm);
  if (fuzzy.length === 1) return { status: 'matched', matchKind: 'normalized', refName: target, file: fuzzy[0] };
  if (fuzzy.length > 1) return { status: 'ambiguous', matchKind: 'normalized', refName: target, candidates: fuzzy };

  return { status: 'unmatched', refName: target };
}

/**
 * Builds a deterministic, deduplicated migration plan from transactions + Drive file listings.
 */
export function planReceiptMigration({
  transactions = [],
  jmFiles = [],
  obbFiles = [],
  existingDriveMap = new Map(),
} = {}) {
  const obbByExact = new Map();
  const obbByLower = new Map();
  for (const f of obbFiles) {
    if (!f?.name || !f?.id) continue;
    if (!obbByExact.has(f.name)) obbByExact.set(f.name, f);
    const low = f.name.toLowerCase();
    if (!obbByLower.has(low)) obbByLower.set(low, f);
  }

  const lookupExistingObb = (name, jmName) => {
    for (const candidate of [jmName, name].filter(Boolean)) {
      if (obbByExact.has(candidate)) return obbByExact.get(candidate);
      const low = candidate.toLowerCase();
      if (obbByLower.has(low)) return obbByLower.get(low);
      if (existingDriveMap instanceof Map && existingDriveMap.has(candidate)) {
        return { id: existingDriveMap.get(candidate), name: candidate, fromRegistry: true };
      }
      if (existingDriveMap instanceof Map && existingDriveMap.has(low)) {
        return { id: existingDriveMap.get(low), name: candidate, fromRegistry: true };
      }
    }
    return null;
  };

  const plannedUploadsByJmId = new Map(); // jmFile.id -> first planned upload item
  const items = [];
  const summary = {
    totalTransactionsScanned: transactions.length,
    totalWithRefs: 0,
    alreadyLinked: 0,
    matchedUpload: 0,
    matchedReuseExisting: 0,
    matchedDedupLink: 0,
    unmatched: 0,
    ambiguous: 0,
    uniqueDownloadsNeeded: 0,
  };

  for (const tx of transactions) {
    const info = extractReceiptRefsFromTx(tx);
    if (!info.refNames.length) continue;
    summary.totalWithRefs += 1;
    const base = { txId: info.txId, bookId: info.bookId, date: info.date, memo: info.memo };

    if (info.existingDriveFileId) {
      summary.alreadyLinked += 1;
      items.push({ ...base, refNames: info.refNames, action: 'skip_already_linked', existingDriveFileId: info.existingDriveFileId, willUpload: false });
      continue;
    }

    let chosenMatch = null;
    let firstAmbiguous = null;
    for (const refName of info.refNames) {
      const m = matchReceiptName(refName, jmFiles);
      if (m.status === 'matched') { chosenMatch = m; break; }
      if (m.status === 'ambiguous' && !firstAmbiguous) firstAmbiguous = m;
    }

    if (!chosenMatch) {
      if (firstAmbiguous) {
        summary.ambiguous += 1;
        items.push({
          ...base, refNames: info.refNames, action: 'ambiguous', refName: firstAmbiguous.refName,
          candidates: firstAmbiguous.candidates.map((c) => ({ id: c.id, name: c.name, path: c.path })), willUpload: false,
        });
      } else {
        summary.unmatched += 1;
        items.push({ ...base, refNames: info.refNames, action: 'unmatched', willUpload: false });
      }
      continue;
    }

    const jmFile = chosenMatch.file;
    const matchedBase = { ...base, refName: chosenMatch.refName, matchKind: chosenMatch.matchKind, jmFile };
    const existingObb = lookupExistingObb(chosenMatch.refName, jmFile.name);
    if (existingObb) {
      summary.matchedReuseExisting += 1;
      items.push({ ...matchedBase, action: 'reuse_existing', obbFileId: existingObb.id, obbFileName: existingObb.name, willUpload: false });
      continue;
    }

    if (plannedUploadsByJmId.has(jmFile.id)) {
      summary.matchedDedupLink += 1;
      items.push({ ...matchedBase, action: 'link_dedup_upload', dedupOfTxId: plannedUploadsByJmId.get(jmFile.id), willUpload: false });
      continue;
    }

    plannedUploadsByJmId.set(jmFile.id, info.txId);
    summary.matchedUpload += 1;
    summary.uniqueDownloadsNeeded += 1;
    items.push({ ...matchedBase, action: 'upload_and_link', willUpload: true });
  }

  return { summary, items };
}

// ------------------------------------------------------------------ SQLite read & apply helpers

export function readSqliteLedger(dbPath, bookId = null) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const sql = bookId
      ? 'SELECT id, book_id, date, memo, drive_file_id, provenance_json FROM transactions WHERE book_id = ? ORDER BY date ASC, id ASC'
      : 'SELECT id, book_id, date, memo, drive_file_id, provenance_json FROM transactions ORDER BY date ASC, id ASC';
    const transactions = bookId ? db.prepare(sql).all(bookId) : db.prepare(sql).all();
    const driveRows = db.prepare('SELECT local_name, drive_file_id FROM jm_drive_files WHERE COALESCE(drive_file_id, \'\') <> \'\'').all();
    const existingDriveMap = new Map();
    for (const r of driveRows) {
      existingDriveMap.set(r.local_name, r.drive_file_id);
      existingDriveMap.set(String(r.local_name).toLowerCase(), r.drive_file_id);
    }
    return { transactions, existingDriveMap };
  } finally {
    db.close();
  }
}

export function applyMigrationToSqlite({
  dbPath,
  linkedResults,
  nowIso = new Date().toISOString(),
  recordOplog = true,
}) {
  if (!linkedResults.length) return { updatedTransactions: 0, recordedDriveFiles: 0, recordedOps: 0 };
  const db = new DatabaseSync(dbPath);
  let updatedTransactions = 0;
  let recordedDriveFiles = 0;
  let recordedOps = 0;

  try {
    db.exec('BEGIN IMMEDIATE');
    const updateTx = db.prepare(
      'UPDATE transactions SET drive_file_id = ?, updated_at = ? WHERE id = ? AND COALESCE(drive_file_id, \'\') = \'\'',
    );
    const upsertDrive = db.prepare(`
      INSERT INTO jm_drive_files (local_name, root_kind, sha256, drive_file_id, drive_folder_path, drive_file_name, icloud_synced, updated_at)
      VALUES (?, 'Receipts', ?, ?, 'OpenBizBooks/Receipts', ?, 0, ?)
      ON CONFLICT(local_name) DO UPDATE SET
        sha256 = excluded.sha256,
        drive_file_id = excluded.drive_file_id,
        drive_folder_path = excluded.drive_folder_path,
        drive_file_name = excluded.drive_file_name,
        updated_at = excluded.updated_at
    `);
    const selectTx = db.prepare('SELECT * FROM transactions WHERE id = ?');
    const selectLines = db.prepare('SELECT * FROM transaction_lines WHERE transaction_id = ? ORDER BY line_no ASC, rowid ASC');
    const insertOp = db.prepare(`
      INSERT INTO jm_oplog (op_id, book_id, hlc, entity_type, entity_id, operation, issued_version, payload_json, server_seq, created_at)
      VALUES (?, ?, ?, 'transaction', ?, 'upsert', 0, ?, NULL, ?)
    `);

    const baseMs = Date.now();
    let seq = 0;

    for (const r of linkedResults) {
      const info = updateTx.run(r.obbFileId, nowIso, r.txId);
      if (info.changes > 0) {
        updatedTransactions += 1;
        if (recordOplog) {
          const txRow = selectTx.get(r.txId);
          if (txRow) {
            const lines = selectLines.all(r.txId);
            const hlc = `${String(baseMs).padStart(15, '0')}-${String(seq++).padStart(4, '0')}-migrate`;
            const opId = `op_${createHash('sha256').update(`${txRow.book_id}:transaction:${r.txId}:${hlc}`).digest('hex').slice(0, 24)}`;
            const payload = JSON.stringify({ row: txRow, lines });
            insertOp.run(opId, txRow.book_id, hlc, r.txId, payload, nowIso);
            recordedOps += 1;
          }
        }
      }
      if (r.localName) {
        upsertDrive.run(r.localName, r.sha256 || '', r.obbFileId, r.obbFileName || r.localName, nowIso);
        recordedDriveFiles += 1;
      }
    }
    db.exec('COMMIT');
    return { updatedTransactions, recordedDriveFiles, recordedOps };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  } finally {
    db.close();
  }
}

// ------------------------------------------------------------------ end-to-end runner

export async function executeReceiptMigration({
  transactions = [],
  existingDriveMap = new Map(),
  jmClient,
  obbClient = null,
  jmRootFolder = 'JoshMoney',
  jmSubFolder = 'Receipts',
  apply = false,
  dbPath = null,
  nowIso = new Date().toISOString(),
}) {
  const jmListing = await jmClient.listReceipts({ rootFolder: jmRootFolder, subFolder: jmSubFolder });
  const obbFiles = obbClient ? await obbClient.listExistingReceipts() : [];
  const plan = planReceiptMigration({
    transactions,
    jmFiles: jmListing.files,
    obbFiles,
    existingDriveMap,
  });

  if (!apply) {
    return {
      mode: 'dry-run',
      jmFolderPath: jmListing.folderPath,
      jmFileCount: jmListing.files.length,
      obbExistingCount: obbFiles.length,
      ...plan,
      applied: null,
    };
  }

  if (!obbClient) {
    throw new Error('--apply 需要 OpenBizBooks Google Drive 访问令牌（--obb-token 或 --oauth）');
  }

  const folderId = await obbClient.ensureReceiptsFolder();
  const uploadedByJmId = new Map();
  const linkedResults = [];
  const errors = [];

  for (const item of plan.items) {
    if (item.action === 'upload_and_link') {
      try {
        const { bytes, contentType } = await jmClient.downloadFile(item.jmFile.id);
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const uploaded = await obbClient.uploadReceipt({
          folderId,
          name: item.jmFile.name,
          bytes,
          mimeType: item.jmFile.mimeType || contentType,
        });
        const rec = { obbFileId: uploaded.id, obbFileName: uploaded.name || item.jmFile.name, sha256 };
        uploadedByJmId.set(item.jmFile.id, rec);
        item.obbFileId = rec.obbFileId;
        item.obbFileName = rec.obbFileName;
        item.sha256 = sha256;
        item.appliedStatus = 'uploaded_and_linked';
        linkedResults.push({
          txId: item.txId,
          obbFileId: rec.obbFileId,
          obbFileName: rec.obbFileName,
          localName: item.jmFile.name,
          sha256,
        });
      } catch (e) {
        item.appliedStatus = 'error';
        item.error = e.message;
        errors.push({ txId: item.txId, refName: item.refName, error: e.message });
      }
    } else if (item.action === 'link_dedup_upload') {
      const rec = uploadedByJmId.get(item.jmFile.id);
      if (rec) {
        item.obbFileId = rec.obbFileId;
        item.obbFileName = rec.obbFileName;
        item.sha256 = rec.sha256;
        item.appliedStatus = 'linked_dedup';
        linkedResults.push({
          txId: item.txId,
          obbFileId: rec.obbFileId,
          obbFileName: rec.obbFileName,
          localName: item.jmFile.name,
          sha256: rec.sha256,
        });
      }
    } else if (item.action === 'reuse_existing') {
      item.appliedStatus = 'reused_existing';
      linkedResults.push({
        txId: item.txId,
        obbFileId: item.obbFileId,
        obbFileName: item.obbFileName || item.jmFile.name,
        localName: item.jmFile.name,
        sha256: '',
      });
    }
  }

  let dbStats = null;
  if (dbPath && linkedResults.length) {
    dbStats = applyMigrationToSqlite({ dbPath, linkedResults, nowIso });
  }

  return {
    mode: 'apply',
    jmFolderPath: jmListing.folderPath,
    jmFileCount: jmListing.files.length,
    obbExistingCount: obbFiles.length,
    ...plan,
    applied: {
      linkedCount: linkedResults.length,
      uploadedCount: uploadedByJmId.size,
      errors,
      dbStats,
    },
  };
}

// ------------------------------------------------------------------ CLI parsing & main

export function parseCliArgs(argv) {
  const opts = {
    apply: false,
    dryRun: true,
    db: '',
    json: '',
    book: '',
    out: '',
    jmToken: process.env.JM_GOOGLE_TOKEN || '',
    obbToken: process.env.OBB_GOOGLE_TOKEN || '',
    jmClientId: process.env.JM_GOOGLE_CLIENT_ID || '',
    jmClientSecret: process.env.JM_GOOGLE_CLIENT_SECRET || '',
    obbOauthConfig: process.env.OBB_OAUTH_CONFIG || '',
    jmFolder: 'JoshMoney',
    jmSubfolder: 'Receipts',
    oauth: false,
    port: 8791,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i] ?? '';
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--apply') { opts.apply = true; opts.dryRun = false; }
    else if (a === '--dry-run') { opts.apply = false; opts.dryRun = true; }
    else if (a === '--oauth') opts.oauth = true;
    else if (a === '--db') opts.db = next();
    else if (a === '--json') opts.json = next();
    else if (a === '--book') opts.book = next();
    else if (a === '--out') opts.out = next();
    else if (a === '--jm-token') opts.jmToken = next();
    else if (a === '--obb-token') opts.obbToken = next();
    else if (a === '--jm-client-id') opts.jmClientId = next();
    else if (a === '--jm-client-secret') opts.jmClientSecret = next();
    else if (a === '--obb-oauth-config') opts.obbOauthConfig = next();
    else if (a === '--jm-folder') opts.jmFolder = next();
    else if (a === '--jm-subfolder') opts.jmSubfolder = next();
    else if (a === '--port') opts.port = Number(next()) || 8791;
    else throw new Error(`未知参数: ${a}（传 --help 查看用法）`);
  }
  return opts;
}

const USAGE = `
OpenBizBooks O-3 · JoshMoney 历史小票一次性迁移工具

用途：
  1. 只读连接 JoshMoney Google Drive（仅使用 GET 列出并下载 JoshMoney/Receipts 原图，绝不修改或删除原件）
  2. 按文件名匹配 OpenBizBooks 账本里带 receipt_uri / legacyReceiptName 的交易
  3. 使用 OpenBizBooks 专案（APP/00/openbizbooks/google-oauth.json，仅 drive.file 范围）上传到 OpenBizBooks/Receipts
  4. 默认 --dry-run 只输出匹配清单；只有传 --apply 才真正上传并写回 SQLite 的 drive_file_id

用法：
  ./scripts/migrate-joshmoney-receipts.mjs --db <ledger.sqlite> [选项]

常用选项：
  --db <path.sqlite>         OpenBizBooks 导出的 .sqlite 账本文件
  --json <path.json>         可选：改为从导出的交易 JSON 文件读取（仅 dry-run 预演）
  --book <bookId>            只迁移指定 book_id 的交易（默认全部）
  --dry-run                  预演模式（默认）：只列文件、匹配、去重，不上传不写库
  --apply                    正式执行：下载 -> 上传到 OpenBizBooks/Receipts -> 写回 drive_file_id
  --out <manifest.json>      把完整匹配清单写入 JSON 文件
  --jm-token <token>         JoshMoney 专案的 Google Drive OAuth token（也可用环境变量 JM_GOOGLE_TOKEN）
  --obb-token <token>        OpenBizBooks 专案的 Google Drive OAuth token（也可用环境变量 OBB_GOOGLE_TOKEN）
  --oauth                    当未传 token 时，启动本地临时回环 OAuth（127.0.0.1:<port>）完成浏览器授权
  --jm-client-id <id>        配合 --oauth 为 JoshMoney 专案授权（建议仅申请 drive.readonly 或 drive.file）
  --jm-client-secret <sec>   可选：Desktop/OAuth 客户端密钥
  --obb-oauth-config <path>  指定 OpenBizBooks google-oauth.json 路径
  --jm-folder <name>         JoshMoney 根目录名（默认 JoshMoney；传 "" 表示直接从 Drive 根目录找 Receipts）
  --port <num>               本地回环 OAuth 端口（默认 8791，与 openbizbooks Web 授权来源一致）

示例：
  # 1. 先做 dry-run 预演，查看匹配和去重结果：
  JM_GOOGLE_TOKEN="ya29..." OBB_GOOGLE_TOKEN="ya29..." \\
    ./scripts/migrate-joshmoney-receipts.mjs --db ~/Downloads/openbizbooks.sqlite --out ./migration-plan.json

  # 2. 确认清单无误后正式迁移并写回 drive_file_id：
  JM_GOOGLE_TOKEN="ya29..." OBB_GOOGLE_TOKEN="ya29..." \\
    ./scripts/migrate-joshmoney-receipts.mjs --db ~/Downloads/openbizbooks.sqlite --apply --out ./migration-result.json
`;

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help || (!opts.db && !opts.json)) {
    console.log(USAGE.trim());
    process.exit(opts.help ? 0 : 1);
  }

  const obbConfig = loadOpenBizBooksOAuthConfig(opts.obbOauthConfig || undefined);

  if (!opts.jmToken && opts.oauth) {
    if (!opts.jmClientId) {
      throw new Error('启用 --oauth 且未提供 --jm-token 时，请传入 --jm-client-id（JoshMoney 专案 OAuth Client ID）');
    }
    opts.jmToken = await runLocalLoopbackOAuth({
      label: 'JoshMoney Google Drive（只读迁移源）',
      clientId: opts.jmClientId,
      clientSecret: opts.jmClientSecret,
      scope: DRIVE_READONLY_SCOPE,
      port: opts.port + 1,
      mode: opts.jmClientSecret ? 'code' : 'auto',
    });
  }

  if (!opts.obbToken && opts.oauth && opts.apply) {
    opts.obbToken = await runLocalLoopbackOAuth({
      label: `OpenBizBooks Google Drive（project=${obbConfig.projectId}, drive.file）`,
      clientId: obbConfig.webClientId,
      scope: DRIVE_FILE_SCOPE,
      port: opts.port,
      mode: 'gis',
    });
  }

  let transactions = [];
  let existingDriveMap = new Map();
  if (opts.db) {
    const loaded = readSqliteLedger(opts.db, opts.book || null);
    transactions = loaded.transactions;
    existingDriveMap = loaded.existingDriveMap;
  } else if (opts.json) {
    const raw = JSON.parse(readFileSync(opts.json, 'utf8'));
    transactions = Array.isArray(raw) ? raw : (raw.transactions || raw.tables?.transactions || []);
    if (opts.book) transactions = transactions.filter((t) => (t.book_id || t.bookId) === opts.book);
  }

  const jmClient = createReadOnlyJmDriveClient({ token: opts.jmToken });
  const obbClient = opts.obbToken ? createObbDriveClient({ token: opts.obbToken }) : null;

  const result = await executeReceiptMigration({
    transactions,
    existingDriveMap,
    jmClient,
    obbClient,
    jmRootFolder: opts.jmFolder,
    jmSubFolder: opts.jmSubfolder,
    apply: opts.apply,
    dbPath: opts.apply && opts.db ? opts.db : null,
  });

  console.log(`\n[O-3 迁移报告] 模式: ${result.mode} | JoshMoney(${result.jmFolderPath}): ${result.jmFileCount} 个文件`);
  console.log(JSON.stringify(result.summary, null, 2));

  if (opts.out) {
    writeFileSync(opts.out, JSON.stringify(result, null, 2), 'utf8');
    console.log(`\n已写入清单: ${opts.out}`);
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  main().catch((err) => {
    console.error(`\n[迁移失败] ${err.message}`);
    process.exit(1);
  });
}
