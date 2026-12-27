// 用途：登录后第一次同步之前保护本机账本，不让两本账被悄悄并在一起（体检 H2）：
// ①先记账后登录：本机账本有内容、云端账号里有同编号账本（各设备首个账本都叫 default）→ 本机账本整本另存为新账本，云端账本原样；
// ②换账号登录（本机记着上一次登录的账号，与这次不同）→ 本机所有有内容的账本整本另存为「仅在本机」的账本，不再参与同步，
//   上一个账号的条目一条都不会进当前账号的云端，也不会丢。
// Before the first sync of a sign-in: a never-synced local book with entries that shares its id with a cloud book is moved
// to a fresh id (book.setAside); when the signed-in account differs from the previous one, every local book with entries is
// moved aside as local-only (kept on this device, never pushed to the new account).

const LAST_ACCOUNT_KEY = 'obb_last_account';
const normAccount = (e) => String(e || '').trim().toLowerCase();

/** 本机账本里算「有内容」的流水类型：有这些就不能当空账本直接被云端覆盖。 */
const CONTENT_ENTITIES = new Set(['transaction', 'contact', 'module_doc', 'merchant_rule', 'custom_tool', 'learned_intent']);

const CONTENT_TABLES = ['transactions', 'contacts', 'jm_module_docs', 'merchant_rules', 'ai_custom_tools', 'jm_learned_intents'];

function hasContent(kernel, bookId) {
  // 任何一步出错都按「有内容」处理：宁可多另存一份，也不能把没判断清楚的账本当空账本交给云端覆盖。
  try {
    if ((kernel.call('book.get', { bookId }).transactionCount || 0) > 0) return true;
    const { ops } = kernel.call('sync.preparePush', { limit: 5000, bookId });
    if ((ops || []).some((o) => o.bookId === bookId && CONTENT_ENTITIES.has(o.entityType))) return true;
    // 已同步过的账本没有待上传流水：直接看账本里的各类内容
    const t = kernel.call('sync.exportSnapshot', { bookId }).tables || {};
    return CONTENT_TABLES.some((n) => (t[n] || []).length > 0);
  } catch { return true; }
}

function readLast(store) { try { return normAccount(store?.getItem?.(LAST_ACCOUNT_KEY)); } catch { return ''; } }
function writeLast(store, account) { try { if (account) store?.setItem?.(LAST_ACCOUNT_KEY, account); } catch { /* private mode */ } }

function newBookId() {
  return `local-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * @param {{cloud:{listBooks:Function,email?:string}, kernel:{call:Function,exportDb:Function}, now:string, deviceId?:string, makeId?:Function, store?:Storage}} o
 *   store：记「上一次登录的账号」的本机设置（localStorage）；本次检查做完才写入当前账号。
 * @returns {Promise<{moved:Array<{fromBookId:string,toBookId:string,name:string,cloudName:string,transactions:number,localOnly:boolean}>, backup:Uint8Array|null, foreign:boolean, lastAccount:string}>}
 *   moved 为空表示什么都没动。backup 是挪动前整库备份，调用方存起来。foreign 表示这次是换了账号登录。
 */
export async function setAsideLocalBooks({ cloud, kernel, now, deviceId = 'web', makeId = newBookId, store = null }) {
  const account = normAccount(cloud.email);
  const lastAccount = readLast(store);
  const foreign = !!account && !!lastAccount && account !== lastAccount;
  const cloudBooks = await cloud.listBooks();
  const cloudById = new Map(cloudBooks.map((b) => [b.bookId, b]));
  const prep = kernel.call('sync.preparePush', { limit: 0, includeLocalOnly: true });
  const out = { moved: [], backup: null, foreign, lastAccount };
  for (const b of prep.books || []) {
    const id = b.id || b.bookId;
    if (b.localOnly) continue; // 上一次已经另存、只留在本机的账本：不参与同步，不再挪
    if (foreign) {
      // 换账号：有内容的账本一律不参与这次同步（不管云端有没有同编号账本）；同步过的空账本也要挪，
      // 否则它带着上一个账号的拉取游标，会漏拉当前账号同编号账本的前半段。
      if (!hasContent(kernel, id) && !(Number(prep.cursors?.[id] ?? 0) > 0)) continue;
      if (!out.backup) out.backup = kernel.exportDb();
      const toBookId = makeId();
      const name = `${b.name || id}（上一个账号，仅在本机）`;
      const r = kernel.call('book.setAside', { bookId: id, newBookId: toBookId, newName: name, now, deviceId, localOnly: true });
      out.moved.push({ fromBookId: id, toBookId, name, cloudName: '', transactions: r.transactionCount || 0, localOnly: true });
      continue;
    }
    const theirs = cloudById.get(id);
    if (!theirs) continue; // 云端没有同编号账本：正常同步
    if (Number(prep.cursors?.[id] ?? 0) > 0) continue; // 本机拉过它：就是同一本账
    if (!hasContent(kernel, id)) continue; // 本机是空账本：云端的内容直接覆盖，行为不变
    if (!out.backup) out.backup = kernel.exportDb();
    const toBookId = makeId();
    const name = `${b.name || id}（本机）`;
    try {
      const r = kernel.call('book.setAside', { bookId: id, newBookId: toBookId, newName: name, now, deviceId });
      out.moved.push({ fromBookId: id, toBookId, name, cloudName: theirs.name || id, transactions: r.transactionCount || 0, localOnly: false });
    } catch (e) {
      if (e?.code === 'BOOK_ALREADY_SYNCED') continue; // 这台设备自己传过：就是同一本账
      throw e;
    }
  }
  writeLast(store, account);
  return out;
}

const STASH_PREFIX = 'ledger-before-sign-in';
const STASH_INDEX = `${STASH_PREFIX}:index`;
export const STASH_KEEP = 5;

/**
 * 挪动账本之前的整库备份：每次一个带时间戳的新键，不覆盖上一次；只留最近 STASH_KEEP 份，更旧的清空腾地方（H2）。
 * 之前所有登录共用一个键，第二次换账号会把第一次的备份盖掉。
 * @returns {Promise<string>} 这份备份的键
 */
export async function stashBeforeSignIn({ idbGet, idbSet, backup, at }) {
  const key = `${STASH_PREFIX}:${at}`;
  let index = [];
  try { index = (await idbGet(STASH_INDEX)) || []; } catch { index = []; }
  if (!Array.isArray(index)) index = [];
  await idbSet(key, backup); // 先写备份再记索引：中途失败最多多一份孤儿，不会丢旧的
  const next = [{ key, at }, ...index.filter((x) => x && x.key !== key)];
  const dropped = next.slice(STASH_KEEP);
  await idbSet(STASH_INDEX, next.slice(0, STASH_KEEP));
  for (const d of dropped) { try { await idbSet(d.key, null); } catch { /* 清不掉不影响 */ } }
  return key;
}
