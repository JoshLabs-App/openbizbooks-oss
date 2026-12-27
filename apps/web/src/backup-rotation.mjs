// 用途：H5 本机账本备份——按时间错开：当前 1 + 上一份 1 + 最近 3 个有改动的 UTC 日各留当天第一份和最后一份（最多 8 份）；新备份不覆盖旧的（不依赖浏览器，存取函数由调用方注入，便于测试）。
// 数据放在 IndexedDB 现有的 kv 里（不新建库、不改库结构）：每份一个键 `ledgerBackup:<id>`，另有索引键 `ledgerBackup:index`。

/** 保留最近几个有改动的 UTC 日（每天留第一份和最后一份）。总数上限 = 2 + 天数 × 2。 */
const RETAIN_DAYS = 3;
export const KEEP_BACKUPS = 2 + RETAIN_DAYS * 2; // 8
/** 同步前备份的最小间隔：离上一份不到这么久就不再存（热更前 force 不受限）。 */
export const SYNC_MIN_INTERVAL_MS = 10 * 60 * 1000;

/**
 * 保留规则（本机与云端同一套，H5 / D-331）：当前 1 + 上一份 1 + 最近 3 个有改动的 UTC 日各「第一份 + 最后一份」，最多 8 份。
 * ats：各份的创建时间（毫秒），新 → 旧，下标 0 = 当前。返回要保留的下标集合。
 * 每天 = UTC 日历日（本机与云端同一把尺子，不依赖时区；北美晚上 7 点前后换日）；某天只有一份时第一份就是最后一份。
 */
export function pickRetained(ats) {
  const keep = new Set(ats.slice(0, 2).map((_, i) => i));
  const days = new Map(); // UTC 日 -> 该日（当前、上一份之外）的下标，新 → 旧
  for (let i = 2; i < ats.length; i++) {
    const day = Math.floor(ats[i] / 86_400_000);
    if (!days.has(day)) days.set(day, []);
    days.get(day).push(i);
  }
  for (const idxs of [...days.values()].slice(0, RETAIN_DAYS)) { // 最近 3 个有改动的日子
    keep.add(idxs[0]); // 当天最后一份
    keep.add(idxs[idxs.length - 1]); // 当天第一份（= 那天开始改之前的样子）
  }
  return keep;
}
const INDEX_KEY = 'ledgerBackup:index';
const dataKey = (id) => `ledgerBackup:${id}`;

async function sha256Hex(bytes) {
  const d = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * @param {{ get:(k:string)=>Promise<any>, set:(k:string,v:any)=>Promise<void>, del:(k:string)=>Promise<void>, now?:()=>number }} deps
 */
export function createLocalBackups({ get, set, del, keys, lock, now = () => Date.now() }) {
  const validEntry = (x) => !!x && typeof x.id === 'string' && Number.isFinite(x.at);
  // 索引键丢失或损坏时，不信它：按存储里数据键名（ledgerBackup:<13 位时间>-<内容指纹>）的时间重建一份，
  // 这样旧备份还在名单里，也不会被当成孤儿删掉。读存储本身失败仍然抛出（不当成「没有备份」）。
  const readState = async () => {
    const raw = await get(INDEX_KEY);
    if (Array.isArray(raw) && raw.every(validEntry)) return { idx: raw, rebuilt: false };
    const idx = [];
    if (keys) {
      for (const k of await keys()) {
        const m = typeof k === 'string' ? /^ledgerBackup:(\d{13})-([0-9a-f]{12})$/.exec(k) : null;
        if (!m) continue;
        let size = 0;
        try { const v = await get(k); size = v?.length ?? v?.byteLength ?? 0; } catch { /* 大小未知不影响还原 */ }
        idx.push({ id: k.slice('ledgerBackup:'.length), at: Number(m[1]), reason: 'rebuilt', pack: '', size, sha256: '' });
      }
      idx.sort((a, b) => b.at - a.at);
    }
    return { idx, rebuilt: true };
  };
  const readIndex = async () => (await readState()).idx;
  // 读索引 → 改 → 写索引必须一个接一个做，否则并发的 add 会互相覆盖、丢项（H5 必改）。
  // 同一页面内用队列；多个标签页之间由调用方传入 lock（浏览器 Web Locks）。
  let chain = Promise.resolve();
  const serial = (fn) => {
    const run = chain.then(() => (lock ? lock(fn) : fn()));
    chain = run.then(() => {}, () => {});
    return run;
  };

  /** 清掉数据已写、索引里没有的孤儿（崩溃或写索引失败留下的）；只动 ledgerBackup: 开头的键。 */
  const sweepOrphans = async (kept) => {
    if (!keys) return;
    try {
      const live = new Set([INDEX_KEY, ...kept.map((x) => dataKey(x.id))]);
      for (const k of await keys()) if (typeof k === 'string' && k.startsWith('ledgerBackup:') && !live.has(k)) { try { await del(k); } catch { /* 下次再清 */ } }
    } catch { /* 清理失败不影响备份 */ }
  };

  const tooSoonSync = (idx, minIntervalMs) => {
    if (!minIntervalMs || !idx[0]) return false;
    const dt = now() - idx[0].at;
    return dt >= 0 && dt < minIntervalMs; // 时钟被拨回（dt < 0）不算「太近」，否则会一直拦住
  };

  return {
    /** 最新在前：[{ id, at, reason, pack, size, sha256 }] */
    list: readIndex,

    /** 离上一份不到 minIntervalMs（不用先导出整库就能判断）。 */
    async tooSoon(minIntervalMs) { return tooSoonSync(await readIndex(), minIntervalMs); },

    /** 还原用：按 id 取回那一份的整库字节；没有返回 null。 */
    async read(id) {
      const v = await get(dataKey(id));
      if (!v) return null;
      return v instanceof Uint8Array ? v : new Uint8Array(v);
    },

    /**
     * 新增一份。内容与最新一份完全相同且没有 force 时不重复占位（返回 added:false）；
     * 没有 force 且离上一份不到 minIntervalMs 也不新增（skipped:'interval'）。
     * force:true（热更前）一定新增一份。返回 { added, id, evicted: [被淘汰的 id] }。
     */
    add(bytes, { reason = 'sync', pack = '', force = false, minIntervalMs = 0 } = {}) {
      return serial(async () => {
        const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
        const { idx, rebuilt } = await readState();
        if (!force && tooSoonSync(idx, minIntervalMs)) return { added: false, id: idx[0].id, evicted: [], skipped: 'interval' };
        const sha = await sha256Hex(data);
        if (!force && idx[0]?.sha256 === sha) return { added: false, id: idx[0].id, evicted: [] };
        const at = Math.max(now(), (idx[0]?.at ?? 0) + 1); // 严格递增（时钟回拨也一样）：顺序 = 时间顺序
        const id = `${String(at).padStart(13, '0')}-${sha.slice(0, 12)}`;
        await set(dataKey(id), data); // 先写数据，再写索引；中途失败只会多出一份孤儿，不会丢旧备份
        const next = [{ id, at, reason, pack, size: data.length, sha256: sha }, ...idx];
        const keepIdx = pickRetained(next.map((x) => x.at));
        const kept = next.filter((_, i) => keepIdx.has(i));
        const evicted = next.filter((_, i) => !keepIdx.has(i)).map((x) => x.id);
        try {
          await set(INDEX_KEY, kept);
        } catch (e) {
          try { await del(dataKey(id)); } catch { /* 留给下次孤儿清理 */ }
          throw e;
        }
        for (const old of evicted) { try { await del(dataKey(old)); } catch { /* 下次再清 */ } }
        if (!rebuilt) await sweepOrphans(kept); // 索引是重建的这一轮不清孤儿：名单本身刚拼出来，不能拿它去删东西
        return { added: true, id, evicted };
      });
    },
  };
}
