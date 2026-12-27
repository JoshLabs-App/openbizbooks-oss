// 用途：P0-7 设置「备份与还原」——列云端历史备份（每本账最多 8 份）与本机备份，
// 选一份还原（二次确认 + 还原前自动备份当前账 + 还原后笔数/逐科目余额对照），
// 以及删除单本账（本机 + 云端同步记录/全部云备份/授权一并清，确认文案明说清什么）。

import { ObbKernel } from '../kernel/obb-kernel.mjs';
import { wb, esc, toast, modal, closeModal, idbSet, localBackups, localDateStr } from './wb-state.mjs';
import { syncNow, switchBook, localBooks, autoCreateDefaultBook } from './sync-bar.mjs';

/** 校验统计：交易笔数 + 逐科目余额。还原前后用同一把尺子对照。 */
export function bookStats(call, bookId) {
  const book = call('book.get', { bookId });
  const accounts = (call('ledger.accountBalances', { bookId }).accounts || [])
    .map((a) => ({ code: a.code, balanceCents: a.balanceCents }))
    .sort((x, y) => (x.code < y.code ? -1 : x.code > y.code ? 1 : 0));
  return { name: book.name, transactionCount: book.transactionCount, accounts };
}

export function statsMatch(a, b) {
  if (!a || !b || a.transactionCount !== b.transactionCount) return false;
  if ((a.accounts || []).length !== (b.accounts || []).length) return false;
  return a.accounts.every((x, i) => x.code === b.accounts[i].code && x.balanceCents === b.accounts[i].balanceCents);
}

export function formatBytes(n) {
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

const whenText = (ts) => {
  if (!ts) return '—';
  const d = new Date(ts);
  return `${localDateStr(d)} ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
};

const LOCAL_REASON = {
  sync: '同步前自动备份',
  'hot-update': '更新前自动备份',
  'pre-restore': '还原前自动备份',
  'pre-delete': '删账前自动备份',
  rebuilt: '本机备份',
};

/**
 * 云备份还原全流程（可注入依赖便于测试）：
 * 下载 → 临时内核算校验统计 → 还原前自动备份（本机整库 + 上传当前云备份）→
 * 云端还原（归档旧当前、推进同步代次）→ 本机精确还原这一本账 → 逐项对照。
 * 任一步失败都抛出且不假装成功；云端已还原而本机失败时，下次同步会拉快照自愈。
 */
export async function performCloudRestore({ cloud, kernel, loadScratch, preBackupLocal, bookId, version }) {
  const bytes = await cloud.downloadBackup(bookId, version);
  const scratch = await loadScratch();
  scratch.importDb(bytes);
  const expected = bookStats((m, p) => scratch.call(m, p), bookId);
  await preBackupLocal();
  await cloud.uploadBackup(bookId);
  const r = await cloud.restoreCloudBackup(bookId, version);
  if (r.stats && !statsMatch(expected, r.stats)) {
    throw new Error('云端还原后的账目与备份对不上，已停止本机还原，请先同步再核对。');
  }
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  kernel.call('backup.restoreBook', { bookId, bytesBase64: btoa(bin), headSeq: r.headSeq, now: new Date().toISOString() });
  const after = bookStats((m, p) => kernel.call(m, p), bookId);
  if (!statsMatch(expected, after)) {
    throw new Error('还原后账目与备份对不上，请打开「备份与还原」用还原前的自动备份恢复，或联系支持。');
  }
  return { headSeq: r.headSeq, stats: after, sha256: r.sha256 };
}

/** 本机备份还原（整库替换本机全部账本）：还原前自动备份，替换后逐本对照笔数。 */
export async function performLocalRestore({ kernel, loadScratch, preBackupLocal, bytes }) {
  const scratch = await loadScratch();
  scratch.importDb(bytes);
  const bookIds = scratch.call('backup.scope', {}).bookIds;
  const expected = bookIds.map((id) => ({ id, stats: bookStats((m, p) => scratch.call(m, p), id) }));
  await preBackupLocal();
  kernel.importDb(bytes);
  for (const { id, stats } of expected) {
    const after = bookStats((m, p) => kernel.call(m, p), id);
    if (!statsMatch(stats, after)) throw new Error(`还原后账本「${stats.name}」与备份对不上。`);
  }
  return { bookIds, books: expected.map((x) => x.stats) };
}

/** 删单本账：先清云端（同步记录 + 全部云备份 + 授权），再删本机副本，顺序不能反。 */
export async function performDeleteBook({ cloud, kernel, bookId, cloudCopy }) {
  let r2ObjectsDeleted = 0;
  if (cloudCopy) {
    const r = await cloud.deleteCloudBook(bookId);
    r2ObjectsDeleted = r.r2ObjectsDeleted || 0;
  }
  const r = kernel.call('book.delete', { bookId });
  return { ...r, r2ObjectsDeleted };
}

async function preBackupLocalOrThrow() {
  // 还原/删账前的安全网：存不上就中止，绝不在没有退路时动手。
  await localBackups.add(wb.k.exportDb(), { reason: 'pre-restore', pack: wb.packId || '', force: true });
}

const loadScratch = () => ObbKernel.load(wb.wasmBytes, {
  dbPath: `restore-preview-${Date.now()}.sqlite`,
  identity: { type: 'in_app_owner', actor_id: 'owner-web' },
});

let pendingCloud = null; // { bookId, bookName, version, at, sizeBytes, stats }
let pendingLocal = null; // { id, at, size, books:[{name, transactionCount}] }

function rowHtml({ title, sub, onclick, danger = false }) {
  return `
    <div class="m-cell">
      <div class="m-cell-body">
        <span class="m-cell-label" style="font-weight:600;">${title}</span>
        <span class="m-cell-sub">${sub}</span>
      </div>
      <button type="button" class="btn btn-secondary btn-xs" ${danger ? 'style="color:var(--expense-text);"' : ''} onclick="${onclick}">还原</button>
    </div>`;
}

export async function openBackupRestore() {
  modal('obb-backup-restore', `
    <div class="m-sheet-nav">
      <span></span>
      <span class="m-nav-title">备份与还原</span>
      <button type="button" class="m-nav-act is-close" onclick="window.OBB.app.closeModal('obb-backup-restore')" aria-label="关闭">✕</button>
    </div>
    <div id="backup-restore-body"><div class="settings-note">正在读取备份清单…</div></div>`);
  const body = () => document.getElementById('backup-restore-body');
  try {
    const books = localBooks();
    const synced = books.filter((b) => !b.localOnly);
    let cloudHtml = '';
    if (!wb.cloud?.signedIn) {
      cloudHtml = `<div class="m-section"><div class="m-section-label">云端备份</div>
        <div class="m-group"><div class="m-cell"><div class="m-cell-body">
          <span class="m-cell-sub">登录账号后，每本账的云端历史备份会出现在这里（最多保留 8 份）。</span>
        </div></div></div></div>`;
    } else {
      const sections = [];
      for (const b of synced) {
        let list = [];
        try { list = await wb.cloud.listBackups(b.bookId); } catch { list = []; }
        const rows = list.map((x) => rowHtml({
          title: `${esc(b.name || b.bookId)} · ${x.version === 'current' ? '最新一份' : whenText(x.at)}`,
          sub: `${whenText(x.at)} · ${formatBytes(x.sizeBytes)}${x.seq != null ? ` · 同步记录 #${x.seq}` : ''}`,
          onclick: `window.OBB.app.confirmCloudRestore('${esc(b.bookId)}','${esc(x.version)}')`,
        })).join('');
        sections.push(`<div class="m-section"><div class="m-section-label">云端备份 · ${esc(b.name || b.bookId)}</div>
          <div class="m-group">${rows || '<div class="m-cell"><div class="m-cell-body"><span class="m-cell-sub">还没有云端备份，同步一次后会出现。</span></div></div>'}</div></div>`);
      }
      cloudHtml = sections.join('') || `<div class="m-section"><div class="m-section-label">云端备份</div>
        <div class="m-group"><div class="m-cell"><div class="m-cell-body"><span class="m-cell-sub">当前账本仅在本机，没有云端备份。</span></div></div></div></div>`;
    }
    const local = await localBackups.list().catch(() => []);
    const localRows = (local || []).map((x) => rowHtml({
      title: `本机全部账本 · ${esc(LOCAL_REASON[x.reason] || '本机备份')}`,
      sub: `${whenText(x.at)} · ${formatBytes(x.size)}`,
      onclick: `window.OBB.app.confirmLocalRestore('${esc(x.id)}')`,
    })).join('');
    const cur = books.find((b) => b.bookId === wb.book);
    if (!body()) return;
    body().innerHTML = `
      ${cloudHtml}
      <div class="m-section" style="margin-top:var(--space-3);">
        <div class="m-section-label">本机备份（这台设备上的全部账本）</div>
        <div class="m-group">${localRows || '<div class="m-cell"><div class="m-cell-body"><span class="m-cell-sub">还没有本机备份。</span></div></div>'}</div>
        <div class="m-section-foot">还原前会自动把当前账再备份一份，还原错了可以换回来。云端还原后，其它设备下次同步会一起换成还原后的账；其它设备若有还没同步的记录，请先让它们同步一次再还原。</div>
      </div>
      <div class="m-section" style="margin-top:var(--space-3);">
        <div class="m-section-label">删除账本</div>
        <div class="m-group">
          <button type="button" class="m-cell is-danger" onclick="window.OBB.app.openDeleteBookConfirm()">
            <div class="m-cell-body">
              <span class="m-cell-label">删除这本账「${esc(cur?.name || wb.manifest?.book?.name || '')}」</span>
              <span class="m-cell-sub">本机副本、云端同步记录与全部云备份一并清除，不可恢复</span>
            </div>
            <span class="m-chevron" aria-hidden="true"></span>
          </button>
        </div>
      </div>`;
  } catch (e) {
    if (body()) body().innerHTML = `<div class="settings-note">读取备份清单失败：${esc(e.message)}</div>`;
  }
}

export async function confirmCloudRestore(bookId, version) {
  try {
    toast('正在读取这份备份…');
    const bytes = await wb.cloud.downloadBackup(bookId, version);
    const scratch = await loadScratch();
    scratch.importDb(bytes);
    const stats = bookStats((m, p) => scratch.call(m, p), bookId);
    const list = await wb.cloud.listBackups(bookId).catch(() => []);
    const meta = list.find((x) => x.version === version) || {};
    pendingCloud = { bookId, version, stats };
    modal('obb-restore-confirm', `
      <div class="m-sheet-nav">
        <span></span><span class="m-nav-title">还原这份备份？</span>
        <button type="button" class="m-nav-act is-close" onclick="window.OBB.app.closeModal('obb-restore-confirm')" aria-label="关闭">✕</button>
      </div>
      <div class="m-section"><div class="m-group">
        <div class="m-cell"><div class="m-cell-body">
          <span class="m-cell-label" style="font-weight:700;">「${esc(stats.name)}」回到 ${whenText(meta.at)} 的样子</span>
          <span class="m-cell-sub">这份备份有 ${stats.transactionCount} 笔交易 · ${formatBytes(meta.sizeBytes ?? bytes.length)}。还原后这本账在所有设备上都会变成这份备份的内容，备份之后记的账会消失。</span>
        </div></div>
        <div class="m-cell"><div class="m-cell-body">
          <span class="m-cell-label">还原前会自动备份当前账</span>
          <span class="m-cell-sub">当前状态会存成本机备份并归档进云端历史，还原错了可以再换回来。其它设备若有还没同步的记录，请先让它们同步一次。</span>
        </div></div>
      </div></div>
      <div style="display:flex;gap:10px;margin-top:var(--space-3);">
        <button type="button" class="btn btn-secondary" style="flex:1;" onclick="window.OBB.app.closeModal('obb-restore-confirm')">取消</button>
        <button type="button" id="btn-do-cloud-restore" class="btn btn-primary" style="flex:1;" onclick="window.OBB.app.doCloudRestore()">确认还原</button>
      </div>`);
  } catch (e) {
    toast(`读取备份失败：${esc(e.message)}`, 'error');
  }
}

export async function doCloudRestore() {
  if (!pendingCloud) return;
  const btn = document.getElementById('btn-do-cloud-restore');
  if (btn) { btn.disabled = true; btn.textContent = '正在还原…'; }
  const { bookId, version } = pendingCloud;
  try {
    const r = await performCloudRestore({
      cloud: wb.cloud, kernel: wb.k, loadScratch, preBackupLocal: preBackupLocalOrThrow, bookId, version,
    });
    pendingCloud = null;
    await idbSet('ledger', wb.k.exportDb());
    wb.selected = null;
    closeModal('obb-restore-confirm');
    closeModal('obb-backup-restore');
    closeModal('obb-settings');
    wb.onRenderAll();
    toast(`已还原「${esc(r.stats.name)}」：${r.stats.transactionCount} 笔交易，逐科目余额与备份对上 ✓`, 'ok');
    syncNow().catch(() => {});
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = '确认还原'; }
    toast(`还原失败：${esc(e.message)}`, 'error');
  }
}

export async function confirmLocalRestore(id) {
  try {
    const bytes = await localBackups.read(id);
    if (!bytes) { toast('这份本机备份已经不在了。', 'error'); return; }
    const scratch = await loadScratch();
    scratch.importDb(bytes);
    const ids = scratch.call('backup.scope', {}).bookIds;
    const books = ids.map((bid) => bookStats((m, p) => scratch.call(m, p), bid));
    const list = await localBackups.list().catch(() => []);
    const meta = (list || []).find((x) => x.id === id) || {};
    pendingLocal = { id, books };
    modal('obb-restore-confirm', `
      <div class="m-sheet-nav">
        <span></span><span class="m-nav-title">还原本机备份？</span>
        <button type="button" class="m-nav-act is-close" onclick="window.OBB.app.closeModal('obb-restore-confirm')" aria-label="关闭">✕</button>
      </div>
      <div class="m-section"><div class="m-group">
        <div class="m-cell"><div class="m-cell-body">
          <span class="m-cell-label" style="font-weight:700;">这台设备上的全部账本回到 ${whenText(meta.at)} 的样子</span>
          <span class="m-cell-sub">包含 ${books.map((b) => `「${esc(b.name)}」${b.transactionCount} 笔`).join('、')}。备份之后在本机记的账会消失；云端副本不受影响，下次同步会按同步记录合并。</span>
        </div></div>
        <div class="m-cell"><div class="m-cell-body">
          <span class="m-cell-label">还原前会自动备份当前账</span>
          <span class="m-cell-sub">当前状态会再存一份本机备份，还原错了可以换回来。</span>
        </div></div>
      </div></div>
      <div style="display:flex;gap:10px;margin-top:var(--space-3);">
        <button type="button" class="btn btn-secondary" style="flex:1;" onclick="window.OBB.app.closeModal('obb-restore-confirm')">取消</button>
        <button type="button" id="btn-do-local-restore" class="btn btn-primary" style="flex:1;" onclick="window.OBB.app.doLocalRestore()">确认还原</button>
      </div>`);
  } catch (e) {
    toast(`读取备份失败：${esc(e.message)}`, 'error');
  }
}

export async function doLocalRestore() {
  if (!pendingLocal) return;
  const btn = document.getElementById('btn-do-local-restore');
  if (btn) { btn.disabled = true; btn.textContent = '正在还原…'; }
  try {
    const bytes = await localBackups.read(pendingLocal.id);
    if (!bytes) throw new Error('这份本机备份已经不在了。');
    const r = await performLocalRestore({ kernel: wb.k, loadScratch, preBackupLocal: preBackupLocalOrThrow, bytes });
    pendingLocal = null;
    await idbSet('ledger', wb.k.exportDb());
    wb.selected = null;
    closeModal('obb-restore-confirm');
    closeModal('obb-backup-restore');
    closeModal('obb-settings');
    if (!r.bookIds.includes(wb.book) && r.bookIds.length) await switchBook(r.bookIds[0]);
    else wb.onRenderAll();
    toast(`已还原本机备份：${r.books.map((b) => `「${esc(b.name)}」${b.transactionCount} 笔`).join('、')}，余额与备份对上 ✓`, 'ok');
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = '确认还原'; }
    toast(`还原失败：${esc(e.message)}`, 'error');
  }
}

export function openDeleteBookConfirm() {
  const books = localBooks();
  const cur = books.find((b) => b.bookId === wb.book);
  const name = cur?.name || wb.manifest?.book?.name || '';
  const cloudCopy = !!wb.cloud?.signedIn && !cur?.localOnly;
  modal('obb-delete-book', `
    <div class="m-sheet-nav">
      <span></span><span class="m-nav-title">删除这本账？</span>
      <button type="button" class="m-nav-act is-close" onclick="window.OBB.app.closeModal('obb-delete-book')" aria-label="关闭">✕</button>
    </div>
    <div class="m-section"><div class="m-group">
      <div class="m-cell"><div class="m-cell-body">
        <span class="m-cell-label" style="font-weight:700;">将永久删除「${esc(name)}」，不可恢复</span>
        <span class="m-cell-sub">会清掉：这台设备上的本机副本${cloudCopy ? '、云端同步记录、全部云备份（含历史版本）、同步快照、会计分享链接，以及绑定这本账的外部 AI 连接与回调' : ''}。</span>
      </div></div>
      <div class="m-cell"><div class="m-cell-body">
        <span class="m-cell-label">不会清掉的</span>
        <span class="m-cell-sub">已存入你自己 Google Drive 的小票原图留在你的网盘里。${cloudCopy ? '其它设备上若还留着这本账的本机副本，它再次同步时可能把账带回来——请在那些设备上也删掉，或先在那里退出账号。' : '这本账仅在本机，没有云端副本。'}本机历史备份里若有这本账，也会保留到被新备份轮换掉为止。</span>
      </div></div>
    </div></div>
    <div style="display:flex;gap:10px;margin-top:var(--space-3);">
      <button type="button" class="btn btn-secondary" style="flex:1;" onclick="window.OBB.app.closeModal('obb-delete-book')">取消</button>
      <button type="button" id="btn-do-delete-book" class="btn btn-secondary" style="flex:1;color:var(--expense-text);border-color:var(--expense-border);font-weight:700;" onclick="window.OBB.app.doDeleteBook()">确认永久删除</button>
    </div>`);
}

export async function doDeleteBook() {
  const btn = document.getElementById('btn-do-delete-book');
  if (btn) { btn.disabled = true; btn.textContent = '正在删除…'; }
  const bookId = wb.book;
  const books = localBooks();
  const cur = books.find((b) => b.bookId === bookId);
  const name = cur?.name || '';
  try {
    await performDeleteBook({
      cloud: wb.cloud, kernel: wb.k, bookId,
      cloudCopy: !!wb.cloud?.signedIn && !cur?.localOnly,
    });
    await idbSet('ledger', wb.k.exportDb());
    wb.selected = null;
    closeModal('obb-delete-book');
    closeModal('obb-backup-restore');
    closeModal('obb-settings');
    const rest = localBooks();
    if (rest.length) {
      await switchBook(rest[0].bookId);
    } else {
      wb.book = `book-${Date.now().toString(36)}`;
      autoCreateDefaultBook();
      wb.onRenderAll();
    }
    toast(`已删除账本「${esc(name)}」及其云端备份。`, 'ok');
    syncNow().catch(() => {});
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = '确认永久删除'; }
    toast(`删除失败：${esc(e.message)}`, 'error');
  }
}
