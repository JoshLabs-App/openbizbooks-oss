// 用途：登录后把同一邮箱在旧版 JoshMoney 云端的账本自动带过来（D-306）：逐账户对账全部一致才写入，
// 每本账只带一次；对不上或出错就不动，留给「从 JoshMoney 导入历史账目」手动核对。只读旧云端。

const FLAG_KEY = 'obb_jm_auto_v1';

function readFlags(store) {
  try { return JSON.parse(store?.getItem?.(FLAG_KEY) || '{}') || {}; } catch { return {}; }
}

function writeFlags(store, flags) {
  try { store?.setItem?.(FLAG_KEY, JSON.stringify(flags)); } catch { /* private mode */ }
}

function localBookIds(k) {
  try { return (k.call('sync.preparePush', { limit: 0 }).books || []).map((b) => b.id || b.bookId); } catch { return []; }
}

/** 每本账的完整内容指纹：导入前后逐本比对，保证原有账本一个字都没变。 */
function fingerprints(k, ids) {
  const m = new Map();
  for (const id of ids) m.set(id, JSON.stringify(k.call('sync.exportSnapshot', { bookId: id })));
  return m;
}

/**
 * 做法：先把要带的账本从旧云端读下来，再在本机账本库的一份副本上逐本导入；每导一本都核对
 * 「新账本逐账户对上 + 原有账本完全没变」，不满足就退回上一个好的状态；全部核对完才用副本整体换上。
 * 从取副本到换上之间没有任何等待，所以中途不会有别的写入被盖掉。
 *
 * @param {object} o
 * @param {{signedIn:boolean,email?:string,jmBooks:Function,jmExport:Function}} o.cloud
 * @param {{call:Function,exportDb:Function,importDb:Function}} o.kernel  本机账本内核
 * @param {() => Promise<{call:Function,exportDb:Function,importDb:Function}>} o.loadScratch  空的临时内核
 * @param {string[]} [o.existingBookIds]  新云端已有（可能还没同步到本机）的账本编号
 * @param {Storage} [o.store]
 * @param {string} o.now
 * @returns {Promise<{linked:boolean, imported:Array, needsReview:Array, failed:Array}>}
 */
export async function autoImportJoshMoney({ cloud, kernel, loadScratch, existingBookIds = [], store, now }) {
  const out = { linked: false, imported: [], needsReview: [], failed: [] };
  if (!cloud?.signedIn) return out;
  const list = await cloud.jmBooks();
  if (!list?.linked) return out;
  out.linked = true;
  const flags = readFlags(store);
  const who = String(cloud.email || '').trim().toLowerCase();
  const flagKey = (b) => `${who}|${b.bookId}`;
  const known = new Set([...existingBookIds, ...localBookIds(kernel)]);
  const todo = [];
  for (const b of list.books || []) {
    if (b.imported || known.has(`jm-${b.bookId}`) || flags[flagKey(b)]) continue;
    try {
      todo.push({ b, source: (await cloud.jmExport(b.bookId)).source });
    } catch (e) {
      out.failed.push({ jmBookId: b.bookId, error: String(e?.message || e) });
    }
  }
  if (!todo.length) return out;
  const work = await loadScratch();

  // ---- 以下到 importDb 为止全部同步执行，不让出线程 ----
  let good = kernel.exportDb();
  work.importDb(good);
  const committed = [];
  for (const { b, source } of todo) {
    const target = `jm-${b.bookId}`;
    const ids = localBookIds(work);
    if (ids.includes(target)) { flags[flagKey(b)] = 'done'; continue; }
    let rep = null;
    let intact = false;
    try {
      const before = fingerprints(work, ids);
      rep = work.call('migrate.joshmoney', { bookId: target, source, dryRun: false, now });
      const after = fingerprints(work, ids);
      intact = ids.every((id) => after.get(id) === before.get(id));
    } catch (e) {
      out.failed.push({ jmBookId: b.bookId, error: String(e?.message || e) });
      work.importDb(good);
      continue;
    }
    if (rep.allBalancesMatch && intact) {
      good = work.exportDb();
      committed.push({ b, entry: { jmBookId: b.bookId, bookId: target, name: rep.businessName || b.name || b.bookId, transactions: rep.transactionsPosted || 0 } });
    } else {
      work.importDb(good);
      flags[flagKey(b)] = 'review';
      out.needsReview.push({ jmBookId: b.bookId, name: rep.businessName || b.name || b.bookId });
    }
  }
  if (committed.length) {
    kernel.importDb(good);
    for (const c of committed) { flags[flagKey(c.b)] = 'done'; out.imported.push(c.entry); }
  }
  writeFlags(store, flags);
  return out;
}
