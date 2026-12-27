// 用途：把原生壳从手机里旧版 JoshMoney 数据库（SQLite/joshmoney.db，只读副本）读出的表，按账本拆开后
// 走和云端同一套「对账一致才带过来」（jm-auto-import.mjs）。D-307。旧文件本身从不改动。
import { autoImportJoshMoney } from './jm-auto-import.mjs';

const DONE_KEY = 'obb_jm_local_v1';
// 按父记录归属的子表：[子表, 外键, 父表]
const CHILD_TABLES = [
  ['transaction_lines', 'transaction_id', 'transactions'],
  ['invoice_lines', 'invoice_id', 'invoices'],
  ['estimate_lines', 'estimate_id', 'estimates'],
  ['payslips', 'pay_run_id', 'pay_runs'],
];
// 只是旧版自己的同步 / 缓存状态，不是账目
const SKIP_TABLES = new Set(['sync_queue', 'receipt_ocr_jobs']);

/** 旧库是多账本合在一个文件里：按 business_id（子表按父记录）拆成每本账一份导入源。 */
export function splitLegacyTables(tables) {
  const all = tables && typeof tables === 'object' ? tables : {};
  const childOf = new Map(CHILD_TABLES.map(([t, fk, parent]) => [t, { fk, parent }]));
  const out = [];
  for (const biz of Array.isArray(all.businesses) ? all.businesses : []) {
    if (!biz || biz.id === undefined || biz.id === null) continue;
    const id = String(biz.id);
    const src = { businesses: [biz] };
    for (const [name, rows] of Object.entries(all)) {
      if (name === 'businesses' || SKIP_TABLES.has(name) || childOf.has(name) || !Array.isArray(rows)) continue;
      const mine = rows.filter((r) => r && String(r.business_id) === id);
      if (mine.length) src[name] = mine;
    }
    for (const [name, { fk, parent }] of childOf) {
      const parents = new Set((src[parent] || []).map((r) => String(r.id)));
      const mine = (Array.isArray(all[name]) ? all[name] : []).filter((r) => r && parents.has(String(r[fk])));
      if (mine.length) src[name] = mine;
    }
    out.push({ bookId: id, name: biz.name || id, transactions: (src.transactions || []).length, source: { tables: src } });
  }
  return out;
}

/** 这台设备还要不要向原生壳要旧库（要过且已处理完就不再要）。 */
export function legacyLocalPending(store) {
  try { return !store?.getItem?.(DONE_KEY); } catch { return false; }
}

function markDone(store, value) {
  try { store?.setItem?.(DONE_KEY, value); } catch { /* private mode */ }
}

/**
 * @param {object} o
 * @param {{found?:boolean, tables?:object, error?:string}} o.msg  原生壳回的 legacyDb 消息
 * @returns {Promise<{found:boolean, imported:Array, needsReview:Array, failed:Array}>}
 */
export async function importLegacyLocal({ msg, kernel, loadScratch, existingBookIds = [], store, now }) {
  const none = { found: false, imported: [], needsReview: [], failed: [] };
  if (!msg || msg.error) return none; // 读失败：下次启动再试
  if (!msg.found) { markDone(store, 'none'); return none; }
  // 只有账本资料、没有任何账户和交易的空壳账本（旧版首次启动自带的种子账本）不带
  const books = splitLegacyTables(msg.tables).filter((b) => b.transactions > 0 || (b.source.tables.accounts || []).length > 0);
  const byId = new Map(books.map((b) => [b.bookId, b]));
  const local = {
    signedIn: true,
    email: 'this-device',
    async jmBooks() { return { linked: true, books: books.map((b) => ({ bookId: b.bookId, name: b.name })) }; },
    async jmExport(id) { return { source: byId.get(id).source }; },
  };
  const r = await autoImportJoshMoney({ cloud: local, kernel, loadScratch, existingBookIds, store, now });
  if (!r.failed.length) markDone(store, 'done');
  return { found: true, imported: r.imported, needsReview: r.needsReview, failed: r.failed };
}
