// 用途：H5 备份失败不再静默——记下最近一次本机 / 云端备份的结果（成功时间、失败时间与原因类别），连续失败满 2 次提示一次，成功后清除。
// 状态放在本机 localStorage 的一个键里（不加表、不改库结构）；不存错误原文，只存类别。

const KEY = 'obb_backup_health';
const TRIP_AFTER = 2;
const blank = () => ({ okAt: 0, failAt: 0, fails: 0, lastFailKind: '', justTripped: false });

/** 原因类别：quota 空间不足 / unavailable 存储不可用 / other 其他。 */
export function classifyBackupError(e) {
  const name = String(e?.name || '');
  const msg = String(e?.message || '');
  if (name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED' || e?.code === 22 || /quota/i.test(msg)) return 'quota';
  if (['SecurityError', 'InvalidStateError', 'NotFoundError', 'UnknownError', 'AbortError', 'NotAllowedError'].includes(name)) return 'unavailable';
  return 'other';
}

const REASON_ZH = { quota: '这台设备的存储空间不足', unavailable: '浏览器暂时不让这里存东西', other: '原因暂时不明' };

export function createBackupHealth({ storage, now = () => Date.now() } = {}) {
  let listener = null;
  const store = () => storage || globalThis.localStorage;
  const read = () => {
    try {
      const raw = store()?.getItem(KEY);
      const o = raw ? JSON.parse(raw) : {};
      return { local: { ...blank(), ...o.local }, cloud: { ...blank(), ...o.cloud } };
    } catch { return { local: blank(), cloud: blank() }; }
  };
  const write = (s) => { try { store()?.setItem(KEY, JSON.stringify(s)); } catch { /* 状态存不下也不影响记账 */ } };

  return {
    state: read,
    /** 登记一次备份结果：channel = 'local' | 'cloud'；result = { ok:true } | { ok:false, error } */
    record(channel, result) {
      const s = read();
      const c = s[channel];
      if (result?.ok) {
        c.okAt = now(); c.fails = 0; c.justTripped = false;
      } else {
        c.failAt = now(); c.fails += 1; c.lastFailKind = classifyBackupError(result?.error);
        c.justTripped = c.fails === TRIP_AFTER; // 只有「刚好满 2 次」那一次为真，第 3 次起不再重复弹
      }
      write(s);
      const tripped = channel === 'local' && c.justTripped;
      const cleared = !!result?.ok && channel === 'local';
      try { listener?.({ channel, tripped, cleared, state: s }); } catch { /* 界面回调出错不影响备份 */ }
      return s[channel];
    },
    /** 同步条 / 弹出提示用的文案；没有需要提示的事返回 null。只在本机备份连续失败满 2 次时才有。 */
    notice({ signedIn = false } = {}) {
      const { local, cloud } = read();
      if (local.fails < TRIP_AFTER) return null;
      const cloudPart = !signedIn
        ? '你还没登录，云端也没有备份，建议先登录。'
        : cloud.fails > 0 ? '云端那份也没传上，请保持联网，稍后再同步一次。'
          : cloud.okAt ? '云端那份备份正常。' : '云端那份备份还没确认，下一次同步后会再看。';
      return {
        label: '本机备份未存上',
        text: `本机备份没存上（${REASON_ZH[local.lastFailKind] || REASON_ZH.other}）。你的账本本身没受影响，记账照常。${cloudPart}`,
      };
    },
    listen(fn) { listener = fn; },
  };
}

/** 跑一次本机备份并登记结果；失败返回 null，不抛。 */
export async function runLocalBackup({ add, health }) {
  try {
    const r = await add();
    health.record('local', { ok: true });
    return r;
  } catch (error) {
    health.record('local', { ok: false, error });
    return null;
  }
}

/** 给备份仓包一层：每次 add 的成败都登记（热更前的备份也走这里）。失败照样抛出，由调用方决定怎么处理。 */
export function withHealth(backups, health) {
  return {
    ...backups,
    async add(...a) {
      try {
        const r = await backups.add(...a);
        health.record('local', { ok: true });
        return r;
      } catch (error) {
        health.record('local', { ok: false, error });
        throw error;
      }
    },
  };
}

/** 全应用共用的一份（界面回调在 wb-state.mjs 里挂）。 */
export const backupHealth = createBackupHealth();
