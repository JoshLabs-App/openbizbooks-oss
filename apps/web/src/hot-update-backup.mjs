// 用途：H5 热更生效（刷新页面加载新内核）之前，先把账本备份一份（本机必做，已登录再传云端）；备份失败或卡住不拦刷新。

const withTimeout = (p, ms) => new Promise((resolve) => {
  const t = setTimeout(() => resolve(null), ms);
  Promise.resolve(p).then((v) => { clearTimeout(t); resolve(v); }, () => { clearTimeout(t); resolve(null); });
});

/** 返回 { local, cloud }：local 是本机备份结果（失败为 null），cloud 是云端上传结果（没登录/失败为 null）。 */
export async function backupBeforeHotUpdate({ exportDb, backups, cloud, pack = '', timeoutMs = 4000 }) {
  let bytes = null;
  try { bytes = exportDb(); } catch { /* 内核没起来 */ }
  const local = bytes ? await withTimeout(backups.add(bytes, { reason: 'hot-update', pack, force: true }), timeoutMs) : null;
  const up = cloud?.signedIn ? await withTimeout(cloud.uploadBackup(), timeoutMs) : null;
  return { local, cloud: up };
}

/** 先备份，再调用 reload（无论备份成不成功都会刷新）。 */
export async function reloadAfterBackup({ reload, ...deps }) {
  let r = { local: null, cloud: null };
  try { r = await backupBeforeHotUpdate(deps); } catch { /* 不拦刷新 */ }
  reload();
  return r;
}
