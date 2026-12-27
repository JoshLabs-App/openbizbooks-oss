// 用途：无感账号与异常提示顶栏、左上角「我的账本」多账本切换与建账引导、邮箱验证码登录、Remote MCP 令牌与 JoshMoney 导入。

import { ObbKernel, OBB_ERRORS } from '../kernel/obb-kernel.mjs';
import { hydrateAnswersBook } from './ai-answers.mjs';
import { autoImportJoshMoney } from './jm-auto-import.mjs';
import { setAsideLocalBooks, stashBeforeSignIn } from './login-book-guard.mjs';
import { announceSetAside } from './set-aside-notice.mjs';
import { importLegacyLocal, legacyLocalPending } from './jm-local-import.mjs';
import { loadPins } from './ledger-view.mjs';
import { drive, loadReceipt } from './receipt-capture.mjs';
import { flushReceiptQueue } from './receipt-queue.mjs';
import { checkShippedIssueUpgrades } from './self-evolve-ui.mjs';
import { resetTaxLookRegion } from './toolbox-view.mjs';
import { wb, CA_REGIONS, icons, $, esc, nowIso, uid, fmt, toast, explain, modal, closeModal, idbGet, idbSet, persist, rpc, tool, backupLedgerLocal } from './wb-state.mjs';
import { backupHealth } from './backup-health.mjs';
import { systemNotify } from './system-notify.mjs';
import { getUiLang } from './i18n.mjs';
import { inferBookDefaults, defaultBookName, defaultBusinessName, EN_EXAMPLES, ZH_EXAMPLES } from './onboarding-core.mjs';

let syncTimer = null;
let knownBooks = [];
let consecutiveSyncFailures = 0;
let authExpired = false;
let setupReturnTo = null;
let syncTimerStarted = false;
let jmPreview = null;
let pendingLeaveLocalOnly = false; // 换账号后当前账本被另存成「仅在本机」：同步完成后离开它
let guardedToken = null; // 已经做过「本机账本与云端同编号」检查的登录（每次登录第一次同步前做一次）

// H5：本机备份连续失败满 2 次时，同步条显示提示（成功后自动清掉）；登录过期、同步暂停优先。
const backupNotice = () => backupHealth.notice({ signedIn: !!wb.cloud?.signedIn });

export function syncStatusText() {
  if (!wb.cloud?.signedIn) return authExpired ? '登录已过期' : (backupNotice()?.label || '登录');
  if (navigator.onLine !== false && consecutiveSyncFailures >= 2) return '同步暂停，点此查看';
  return backupNotice()?.label || '';
}

function applySyncPill() {
  const pill0 = $('btn-wb-offline');
  if (!pill0) return;
  const label = syncStatusText();
  if (!label) {
    pill0.hidden = true;
    pill0.classList.remove('is-warn');
    return;
  }
  const syncWarn = authExpired || (wb.cloud?.signedIn && consecutiveSyncFailures >= 2);
  const note = backupNotice();
  const warn = syncWarn || !!note;
  pill0.hidden = false;
  pill0.classList.toggle('is-warn', warn);
  pill0.title = syncWarn
    ? (authExpired ? '登录状态已过期，点此重新验证' : '连接暂时受阻，本机记账不受影响，点此查看')
    : note ? note.text : '登录账号，换手机或电脑接着记';
  const span = $('wb-sync-pill-label') || pill0.querySelector('span');
  if (span) span.textContent = label;
}

export function renderHeader() {
  applySyncPill();
  if (!wb.manifest) return;
  const b = wb.manifest.book;
  $('wb-profile-name').textContent = b.name;
  const cbn = $('muse-compact-book-name');
  if (cbn) cbn.textContent = b.name;
  const rate = b.defaultSalesTaxRate ? ` ${(b.defaultSalesTaxRate * 100).toFixed(2).replace(/\.00$/, '')}%` : '';
  $('wb-profile-tax').textContent = `${b.country}${b.region ? `-${b.region}` : ''} · ${b.taxRegistered ? `已登记销售税${rate}` : '未登记销售税'} · ${b.currency}`;
}

export function scheduleSync(delay = 3000) {
  if (!wb.cloud?.signedIn) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(syncNow, delay);
}

export async function syncNow({ manual = false, retryDelayMs = 900 } = {}) {
  // H5：本机滚动备份不看登录、不看网络——没登录、离线的人最需要它；失败只记入「本机备份未存上」提示，不拦任何事。
  await backupLedgerLocal('sync');
  if (navigator.onLine && drive?.connected) {
    flushReceiptQueue({ drive, silent: true }).catch(() => {});
  }
  if (!wb.cloud?.signedIn || !navigator.onLine) return;
  try {
    const attempt = async () => {
      if (guardedToken !== wb.cloud.token) await protectLocalBooks();
      return wb.cloud.syncOnce();
    };
    let r;
    try {
      r = await attempt();
    } catch (firstErr) {
      if (manual || firstErr.status === 401 || !navigator.onLine) throw firstErr;
      await new Promise((res) => setTimeout(res, retryDelayMs));
      r = await attempt();
    }
    if (r.skipped) return;
    consecutiveSyncFailures = 0;
    authExpired = false;
    if (Array.isArray(r.books)) knownBooks = r.books.map((b) => ({ ...b, bookId: b.bookId || b.id }));
    await idbSet('ledger', wb.k.exportDb());
    if (pendingLeaveLocalOnly) { pendingLeaveLocalOnly = false; await leaveLocalOnlyBook(); }
    const restored = Array.isArray(r.restored) ? r.restored : [];
    const currentHere = localBooks().some((b) => b.bookId === wb.book);
    if (restored.length && (!currentHere || !wb.manifest)) {
      await switchBook(currentHere && restored.includes(wb.book) ? wb.book : restored[0]);
      return;
    }
    if (r.pulled || r.inbox || restored.length) {
      wb.onRenderAll();
    } else {
      renderHeader();
    }
    if (manual) {
      refreshCloudSection();
      toast('连接已恢复。', 'ok');
    }
    if (r.inboxErrors.length) toast(`有 ${r.inboxErrors.length} 条外部 AI 请求被内核拒绝：${esc(r.inboxErrors[0])}`, 'error');
    if (r.trustAuto > 0) {
      toast(`AI 已直接入账 ${r.trustAuto} 笔（可在设置 → 自动入账记录里整批撤销）`, 'ok');
      systemNotify({ category: 'confirm', key: `direct-post-${r.trustBatchId || ''}`, title: 'AI 已直接入账', body: `刚直接入账 ${r.trustAuto} 笔，点开查看或撤销。`, target: { tab: 'colleague' } });
    }
    checkShippedIssueUpgrades().catch(() => {});
  } catch (e) {
    if (e.status === 401) {
      authExpired = true;
      consecutiveSyncFailures = 0;
      systemNotify({ category: 'sync', key: 'auth-expired', title: 'OpenBizBooks 登录已过期', body: '点开重新登录，账本在本机安全无恙。', target: { tab: 'home' } });
    } else if (navigator.onLine !== false) {
      consecutiveSyncFailures += 1;
      if (consecutiveSyncFailures >= 2) {
        systemNotify({ category: 'sync', key: 'sync-failing', title: 'OpenBizBooks 同步异常', body: '云同步连续失败，账本在本机照常可用；点开查看。', target: { tab: 'home' } });
      }
    }
    renderHeader();
    refreshCloudSection();
    if (manual) toast(`连接暂时受阻：${esc(e.message)}`, 'error');
  }
}

/**
 * 登录后第一次同步之前：本机账本已有内容、云端又有同编号账本时，本机账本整本另存为新账本再同步，
 * 云端账本原样不动、不做静默合并（体检 H2）。检查失败就不同步（抛出，下一轮重试），宁可晚同步也不并账。
 */
async function protectLocalBooks() {
  const r = await setAsideLocalBooks({ cloud: wb.cloud, kernel: wb.k, now: nowIso(), store: deviceStore() });
  if (r.moved.length) {
    await stashBeforeSignIn({ idbGet, idbSet, backup: r.backup, at: nowIso() });
    await idbSet('ledger', wb.k.exportDb());
    const cur = r.moved.find((m) => m.fromBookId === wb.book);
    if (cur) {
      await switchBook(cur.toBookId);
      if (cur.localOnly) pendingLeaveLocalOnly = true;
    }
    announceSetAside({ modal, esc }, r.moved, r.lastAccount);
  }
  guardedToken = wb.cloud.token;
}

/** 换账号后当前账本是「仅在本机」的：同步完成后换到当前账号自己的账本；一本都没有就走新建账本。 */
async function leaveLocalOnlyBook() {
  const books = localBooks();
  if (!books.find((b) => b.bookId === wb.book)?.localOnly) return;
  const next = books.find((b) => !b.localOnly);
  if (next) await switchBook(next.bookId); else newBook();
}

export function startBackgroundSync() {
  if (syncTimerStarted) return;
  syncTimerStarted = true;
  setInterval(() => { if (document.visibilityState === 'visible') syncNow(); }, 60_000);
  document.addEventListener?.('visibilitychange', () => { if (document.visibilityState === 'visible') syncNow(); });
}

export function localBooks() {
  try {
    const r = wb.k.call('sync.preparePush', { limit: 0, now: nowIso(), deviceId: 'web', includeLocalOnly: true });
    return (r.books || []).map((b) => ({ bookId: b.id || b.bookId, name: b.name, country: b.country, currency: b.currency, local: true, localOnly: !!b.localOnly }));
  } catch { return []; }
}

export function allBooks() {
  const map = new Map();
  for (const b of localBooks()) map.set(b.bookId, b);
  for (const b of knownBooks) map.set(b.bookId, { ...map.get(b.bookId), ...b, local: b.local || !!map.get(b.bookId) });
  if (!map.size && wb.manifest?.book) map.set(wb.book, { bookId: wb.book, name: wb.manifest.book.name, country: wb.manifest.book.country, currency: wb.manifest.book.currency, local: true });
  return [...map.values()].sort((a, b) => (a.bookId === wb.book ? -1 : b.bookId === wb.book ? 1 : String(a.name).localeCompare(String(b.name))));
}

function bookHasEntries(id) {
  try { return (rpc('book.get', { bookId: id }).transactionCount || 0) > 0; } catch { return false; }
}

function bookRowsHtml(list, { pickOnly = false } = {}) {
  return `<div class="m-group">${list.map((b) => {
    const isCur = b.bookId === wb.book && !pickOnly;
    return `
    <button type="button" class="m-cell" onclick="window.OBB.app.switchBook('${esc(b.bookId)}')">
      <span class="m-cell-icon">${icons.render('ledger', 18)}</span>
      <div class="m-cell-body">
        <span class="m-cell-label" style="font-weight:${isCur ? '700' : '600'};">${esc(b.name || b.bookId)}</span>
        <span class="m-cell-sub">${esc([b.country, b.currency].filter(Boolean).join(' · '))}${b.local === false ? ' · 点按同步打开' : ''}${b.localOnly ? ' · 仅在本机，不同步' : ''}</span>
      </div>
      ${isCur ? `<span style="color:var(--primary);font-size:var(--fs-sm);font-weight:700;display:inline-flex;align-items:center;gap:var(--space-1);">${icons.render('check', 16)} 当前</span>` : '<span class="m-chevron" aria-hidden="true"></span>'}
    </button>`;
  }).join('')}</div>`;
}

export function openBookSwitcher() {
  const list = allBooks();
  const signedIn = !!wb.cloud?.signedIn;
  modal('obb-books', `
    <div class="m-sheet-nav">
      <span></span>
      <span class="m-nav-title">我的账本</span>
      <button type="button" class="m-nav-act is-close" onclick="window.OBB.app.closeModal('obb-books')" aria-label="关闭">✕</button>
    </div>
    <div class="m-section">
      <div class="m-section-label">选择账本</div>
      ${bookRowsHtml(list)}
    </div>
    <div class="m-section">
      <div class="m-section-label">管理与同步</div>
      <div class="m-group">
        <button type="button" class="m-cell" onclick="window.OBB.app.newBook()">
          <span class="m-cell-icon">${icons.render('muse-plus', 17)}</span>
          <div class="m-cell-body"><span class="m-cell-label">新建一本账</span><span class="m-cell-sub">多门生意或个人账独立分开核算</span></div>
          <span class="m-chevron" aria-hidden="true"></span>
        </button>
        <button type="button" class="m-cell" onclick="window.OBB.app.closeModal('obb-books'); window.OBB.app.openSettings()">
          <span class="m-cell-icon tone-gray">${icons.render('muse-sliders', 17)}</span>
          <div class="m-cell-body"><span class="m-cell-label">这本账的设置与备份</span></div>
          <span class="m-chevron" aria-hidden="true"></span>
        </button>
        ${signedIn ? '' : `
        <button type="button" class="m-cell" onclick="window.OBB.app.openCloudLogin()">
          <span class="m-cell-icon tone-tax">${icons.render('muse-monitor', 17)}</span>
          <div class="m-cell-body"><span class="m-cell-label">登录账号多端同步</span><span class="m-cell-sub">换手机或电脑打开也是同一本账</span></div>
          <span class="m-chevron" aria-hidden="true"></span>
        </button>`}
      </div>
    </div>`);
}

export async function switchBook(id) {
  if (!id) return;
  if (id !== wb.book && !localBooks().some((b) => b.bookId === id)) {
    toast('正在打开这本账…');
    await syncNow();
    if (!localBooks().some((b) => b.bookId === id)) { toast('这本账还没准备好，请稍后再试。', 'error'); return; }
  }
  wb.book = id;
  try { localStorage.setItem('obb_book_id', wb.book); } catch { /* private mode */ }
  if (wb.cloud) wb.cloud.bookId = wb.book;
  wb.selected = null;
  resetTaxLookRegion();
  closeModal('obb-books');
  closeModal('obb-pick-book');
  closeModal('obb-setup');
  await Promise.all([loadPins(), loadReceipt(), hydrateAnswersBook(wb.book)]);
  wb.onRenderAll();
  startBackgroundSync();
  toast(`已切换到「${esc(wb.manifest.book.name)}」。`, 'ok');
}

export function inferLocaleBookDefaults() {
  let tz = '';
  try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { /* ignore */ }
  const lang = (typeof navigator !== 'undefined' && navigator.language) || '';
  return inferBookDefaults({ timeZone: tz, language: lang });
}

export function autoCreateDefaultBook() {
  const def = inferLocaleBookDefaults();
  rpc('book.create', {
    bookId: wb.book,
    name: defaultBookName(getUiLang()),
    country: def.country,
    region: def.region,
    currency: def.currency,
    taxRegistered: def.taxRegistered,
    openingBankCents: 0,
  });
  persist();
  try { localStorage.setItem('obb_book_id', wb.book); } catch { /* private mode */ }
  if (wb.cloud) wb.cloud.bookId = wb.book;
}

export function newBook() {
  setupReturnTo = wb.book;
  wb.book = `book-${uid().slice(0, 8)}`;
  closeModal('obb-books');
  openSetup();
}

export function cancelNewBook() {
  if (!setupReturnTo) return;
  wb.book = setupReturnTo;
  setupReturnTo = null;
  closeModal('obb-setup');
}

export function openSetup() {
  const def0 = inferLocaleBookDefaults();
  const regionOptions = CA_REGIONS.map((r) => `<option value="${r}" ${r === def0.region ? 'selected' : ''}>${r}</option>`).join('');
  modal('obb-setup', `
    <div class="m-sheet-nav">
      ${setupReturnTo
        ? '<button type="button" class="m-nav-back" onclick="window.OBB.app.cancelNewBook()">取消</button>'
        : '<span></span>'}
      <span class="m-nav-title">${setupReturnTo ? '新建账本' : '建立你的账本'}</span>
      <button type="button" class="m-nav-act" onclick="window.OBB.app.createBook()">完成</button>
    </div>
    <div class="m-section">
      <div class="m-section-label">基本资料</div>
      <div class="m-group">
        <label class="m-cell">
          <span class="m-cell-label">生意名称</span>
          <input id="setup-name" class="m-cell-input" value="${defaultBusinessName(getUiLang())}" placeholder="如 Maple Studio">
        </label>
        <div class="m-cell" onclick="window.OBB.app.openSelectPickerById('setup-country')">
          <span class="m-cell-label">国家 / 地区</span>
          <div class="m-cell-right">
            <select id="setup-country" class="m-cell-select" data-picker-title="选择国家 / 地区"><option value="CA" ${def0.country === 'CA' ? 'selected' : ''}>加拿大 CA</option><option value="US" ${def0.country === 'US' ? 'selected' : ''}>美国 US</option><option value="OTHER">其他国家 / 地区…</option></select>
            <span class="m-chevron" aria-hidden="true"></span>
          </div>
        </div>
        <div class="m-cell" onclick="window.OBB.app.openSelectPickerById('setup-region')">
          <span class="m-cell-label">省 / 州</span>
          <div class="m-cell-right">
            <select id="setup-region" class="m-cell-select" data-picker-title="选择省 / 州">${regionOptions}</select>
            <span class="m-chevron" aria-hidden="true"></span>
          </div>
        </div>
      </div>
    </div>
    <div id="setup-other" class="m-section" style="display:none;">
      <div class="m-group">
        <label class="m-cell"><span class="m-cell-label">两位国家代码</span><input id="setup-cc" class="m-cell-input" maxlength="2" style="text-transform:uppercase;" placeholder="如 DE"></label>
        <label class="m-cell"><span class="m-cell-label">三位币种代码</span><input id="setup-cur" class="m-cell-input" maxlength="3" style="text-transform:uppercase;" placeholder="如 EUR"></label>
      </div>
    </div>
    <div class="m-section">
      <div class="m-section-label">税务与期初</div>
      <div class="m-group">
        <label class="m-cell">
          <div class="m-cell-body">
            <span class="m-cell-label">已登记销售税</span>
            <span class="m-cell-sub">GST / HST / VAT 进项自动抵扣</span>
          </div>
          <input type="checkbox" id="setup-reg" class="m-switch" ${def0.taxRegistered ? 'checked' : ''}>
        </label>
        <label class="m-cell">
          <span class="m-cell-label">期初银行余额</span>
          <input id="setup-bank" class="m-cell-input num" inputmode="decimal" value="0">
        </label>
      </div>
      <div class="m-section-foot">省州与登记状态以后随时可在「设置」里修改。</div>
    </div>
    <button type="button" class="btn btn-primary" style="width:100%;" onclick="window.OBB.app.createBook()">开始记账</button>
    <div style="display:flex;gap:var(--space-2);justify-content:center;">
      ${setupReturnTo ? '' : '<button type="button" class="btn btn-ghost btn-sm" onclick="window.OBB.app.openCloudLoginFromSetup()">已有账本？登录取回</button>'}
      <button type="button" class="btn btn-ghost btn-sm" onclick="window.OBB.app.importLedger()">从备份文件导入</button>
    </div>`);
  $('setup-country').onchange = (e) => {
    const us = e.target.value === 'US';
    const other = e.target.value === 'OTHER';
    $('setup-other').style.display = other ? 'flex' : 'none';
    if (other) { $('setup-region').innerHTML = '<option value="">（全国）</option>'; return; }
    $('setup-region').innerHTML = us
      ? '<option value="NY">NY</option><option value="CA">CA</option><option value="TX">TX</option><option value="WA">WA</option><option value="FL">FL</option>'
      : regionOptions;
  };
}

export function createBook() {
  try {
    const bankText = $('setup-bank').value.trim();
    const bank = /^[0.,\s$]*$/.test(bankText) ? { valid: true, cents: 0 } : rpc('keypad.evaluate', { expression: bankText });
    if (!bank.valid) throw Object.assign(new Error('期初余额不是有效金额'), { code: OBB_ERRORS.INVALID_AMOUNT });
    let country = $('setup-country').value;
    let currency = country === 'US' ? 'USD' : 'CAD';
    if (country === 'OTHER') {
      country = $('setup-cc').value.trim().toUpperCase();
      currency = $('setup-cur').value.trim().toUpperCase();
      if (!/^[A-Z]{2}$/.test(country) || !/^[A-Z]{3}$/.test(currency)) throw Object.assign(new Error('请填两位国家代码和三位币种代码'), { code: OBB_ERRORS.INVALID_INPUT });
    }
    if (!setupReturnTo && wb.emptyDbBytes && localBooks().length === 1 && localBooks()[0].bookId === wb.book && !bookHasEntries(wb.book)) {
      wb.k.importDb(wb.emptyDbBytes);
    }
    rpc('book.create', {
      bookId: wb.book,
      name: $('setup-name').value.trim() || defaultBookName(getUiLang()),
      country,
      region: $('setup-region').value,
      currency,
      taxRegistered: $('setup-reg').checked,
      openingBankCents: bank.cents,
    });
    persist();
    try { localStorage.setItem('obb_book_id', wb.book); } catch { /* private mode */ }
    if (wb.cloud) wb.cloud.bookId = wb.book;
    setupReturnTo = null;
    wb.selected = null;
    closeModal('obb-setup');
    loadReceipt();
    wb.onRenderAll();
    startBackgroundSync();
    toast(['CA', 'US'].includes(country) ? `账本已建好。试试在下方输入「${(getUiLang() === 'en' ? EN_EXAMPLES : ZH_EXAMPLES)[0]}」。` : '账本已建好。这个国家还没有税包：去「工具箱」生成税包草案（需要先登录账号）。', 'ok');
  } catch (e) {
    toast(explain(e), 'error');
  }
}

export function offerCloudBooks() {
  if (bookHasEntries(wb.book)) return;
  const current = (() => { try { tool('get_system_manifest'); return true; } catch { return false; } })();
  const choices = allBooks().filter((b) => b.bookId !== wb.book);
  if (!choices.length) return;
  modal('obb-pick-book', `
    <div style="font-weight:700;font-size:var(--fs-lg);">找到你账号下的 ${choices.length} 本账，要打开哪一本？</div>
    <div class="settings-note">以后可以在左上角随时切换。</div>
    <div class="book-list">${bookRowsHtml(choices, { pickOnly: true })}</div>
    <div style="display:flex;justify-content:flex-end;"><button class="btn btn-secondary btn-sm" onclick="window.OBB.app.closeModal('obb-pick-book')">${current ? '先留在这本' : '稍后再选'}</button></div>`);
}

export function openCloudLoginFromSetup() {
  openCloudLogin({ backToSetup: true });
}

export function openCloudLogin({ backToSetup = false } = {}) {
  closeModal('obb-setup');
  closeModal('obb-books');
  const title = backToSetup ? '登录取回账本' : (wb.cloud?.signedIn ? '账号与外部连接' : '登录同步');
  modal('obb-cloud-login', `
    <div class="m-sheet-nav">
      ${backToSetup ? '<button type="button" class="m-nav-back" onclick="window.OBB.app.closeModal(\'obb-cloud-login\'); window.OBB.app.openSetup()">‹ 返回</button>' : '<span></span>'}
      <span class="m-nav-title">${title}</span>
      <button type="button" class="m-nav-act is-close" onclick="window.OBB.app.closeModal('obb-cloud-login');${backToSetup ? ' window.OBB.app.openSetup()' : ''}" aria-label="关闭">✕</button>
    </div>
    <div id="cloud-section">${cloudSectionHtml()}</div>`);
}

export function cloudSectionHtml() {
  if (wb.cloud?.signedIn) {
    const paused = navigator.onLine !== false && consecutiveSyncFailures >= 2;
    return `
      <div class="m-section">
        <div class="m-group">
          <div class="m-cell">
            <span class="m-cell-icon">${icons.render('check', 17)}</span>
            <div class="m-cell-body">
              <span class="m-cell-label" style="font-weight:700;">${esc(wb.cloud.email || '已登录')}</span>
              <span class="m-cell-sub">${paused ? '当前多端连接暂时受阻，本机记账照常保存，恢复后自动合并' : '多设备实时合并；外部 AI 仅可读取与提卡片，无法直接改账'}</span>
            </div>
            ${paused ? '<button type="button" class="btn btn-primary btn-xs" onclick="window.OBB.app.syncNow({ manual: true })">重连</button>' : ''}
          </div>
        </div>
      </div>
      <div class="m-section" style="margin-top:var(--space-3);">
        <div class="m-section-label">连接与迁移</div>
        <div class="m-group">
          <button type="button" class="m-cell" onclick="window.OBB.app.openAgentMailboxModal()">
            <span class="m-cell-icon">${icons.render('muse-mail', 17)}</span>
            <div class="m-cell-body"><span class="m-cell-label">24×7 同事收票邮箱与托管</span><span class="m-cell-sub">转发水电/软件账单自动建卡 + 每日 60 秒晨报</span></div>
            <span class="m-chevron" aria-hidden="true"></span>
          </button>
          <button type="button" class="m-cell" onclick="window.OBB.app.openMcpConnections()">
            <span class="m-cell-icon tone-tax">${icons.render('terminal', 17)}</span>
            <div class="m-cell-body"><span class="m-cell-label">外部 AI 连接</span><span class="m-cell-sub">Claude / ChatGPT / Muse 一键连接，权限与撤销在这里管</span></div>
            <span class="m-chevron" aria-hidden="true"></span>
          </button>
          <button type="button" class="m-cell" onclick="window.OBB.app.openJoshMoneyImport()">
            <span class="m-cell-icon tone-gray">${icons.render('archive', 17)}</span>
            <div class="m-cell-body"><span class="m-cell-label">从 JoshMoney 导入历史账目</span><span class="m-cell-sub">逐账户对账无损迁移</span></div>
            <span class="m-chevron" aria-hidden="true"></span>
          </button>
        </div>
      </div>
      <div class="m-section" style="margin-top:var(--space-3);">
        <div class="m-section-label">账号</div>
        <div class="m-group">
          <button type="button" class="m-cell is-danger" onclick="window.OBB.app.cloudSignOut()">
            <span class="m-cell-icon tone-red">${icons.render('close', 17)}</span>
            <div class="m-cell-body"><span class="m-cell-label">退出当前账号</span></div>
          </button>
          <button type="button" class="m-cell is-danger" onclick="window.OBB.app.openDeleteAccountConfirm()">
            <span class="m-cell-icon tone-red">${icons.render('trash', 17)}</span>
            <div class="m-cell-body"><span class="m-cell-label">删除账号与云端数据</span><span class="m-cell-sub">永久清除云端同步记录、备份与授权，不可恢复</span></div>
            <span class="m-chevron" aria-hidden="true"></span>
          </button>
        </div>
      </div>
      `;
  }
  return `
    <div class="m-section">
      <div class="m-section-label">${authExpired ? '登录已过期，请重新验证' : '邮箱登录（可选）'}</div>
      <div class="m-group">
        <label class="m-cell">
          <span class="m-cell-label">邮箱</span>
          <input id="cloud-email" class="m-cell-input" type="email" autocomplete="email" placeholder="name@example.com" value="${esc(wb.cloud?.email || '')}">
        </label>
      </div>
      <button type="button" class="btn btn-primary" id="cloud-send-btn" style="width:100%;margin-top:10px;" onclick="window.OBB.app.cloudRequestCode()">发送登录邮件</button>
      <div id="cloud-link-pick" style="display:none;text-align:center;margin-top:var(--space-3);"></div>
      <div class="m-section-foot">不用设密码：发送登录邮件后，在邮件里点确认，再点和这里一样的数字就能登录。</div>
    </div>
    <details style="font-size:var(--fs-xs);color:var(--text-tertiary);margin-top:10px;">
      <summary style="cursor:pointer;text-align:center;padding:6px;">高级：自定义同步服务器地址</summary>
      <div class="m-group" style="margin-top:6px;">
        <label class="m-cell"><span class="m-cell-label">服务器</span><input id="cloud-url" class="m-cell-input" value="${esc(wb.cloud?.baseUrl || '')}" onchange="window.OBB.app.setCloudUrl(this.value)"></label>
      </div>
    </details>`;
}

export function refreshCloudSection() {
  const el = $('cloud-section');
  if (el) el.innerHTML = cloudSectionHtml();
  renderHeader();
}

let linkTimer = null;
function stopLinkPoll() { if (linkTimer) { clearInterval(linkTimer); linkTimer = null; } }

export async function cloudRequestCode() {
  try {
    const r = await wb.cloud.requestCode($('cloud-email').value);
    toast(`登录邮件已发到 ${esc(wb.cloud.email)}`, 'ok');
    { const sb = $('cloud-send-btn');
      if (sb) { sb.textContent = '重新发送'; sb.classList.remove('btn-primary'); sb.classList.add('btn-ghost'); } }
    const box = $('cloud-link-pick');
    if (box && r.pick) {
      box.style.display = 'block';
      box.innerHTML = `<div style="font-size:var(--fs-hero);font-weight:700;line-height:1.1;">${esc(String(r.pick))}</div>
        <div style="font-size:var(--fs-sm);color:var(--text-secondary);margin-top:var(--space-1);">在邮件里点「确认登录」，再点这个数字</div>`;
      stopLinkPoll();
      linkTimer = setInterval(async () => {
        if (!$('cloud-link-pick')) return stopLinkPoll(); // 登录框已关
        try {
          if (await wb.cloud.checkEmailLink()) { stopLinkPoll(); finishSignIn().catch(() => {}); }
        } catch {
          stopLinkPoll();
          box.style.display = 'none';
          toast('确认链接已失效，请重新发送登录邮件', 'error');
        }
      }, 2000);
    }
  } catch (e) { toast(`发送失败：${esc(e.message)}`, 'error'); }
}

async function finishSignIn() {
  stopLinkPoll();
  authExpired = false;
  consecutiveSyncFailures = 0;
  refreshCloudSection();
  toast('已登录。', 'ok');
  await syncNow();
  refreshCloudSection();
  closeModal('obb-cloud-login');
  if (await bringJoshMoneyBooks()) return;
  offerCloudBooks();
}

/** 登录后：同一邮箱在 JoshMoney 的账本，对账全部一致就直接带过来（每本只带一次）。返回是否已切到带过来的账本。 */
async function bringJoshMoneyBooks() {
  let r;
  try {
    r = await autoImportJoshMoney({
      cloud: wb.cloud,
      kernel: wb.k,
      loadScratch: () => ObbKernel.load(wb.wasmBytes, { dbPath: `jm-auto-${Date.now()}.sqlite`, identity: { type: 'in_app_owner', actor_id: 'owner-web' } }),
      existingBookIds: allBooks().map((b) => b.bookId),
      store: (() => { try { return localStorage; } catch { return null; } })(),
      now: nowIso(),
    });
  } catch { return false; }
  return announceBroughtBooks(r, (name) => `你在 JoshMoney 的账本「${esc(name)}」需要你核对一下再带过来：账号 → 从 JoshMoney 导入历史账目。`);
}

/** 带过来之后：存盘、空账本时切过去、给一条提示。返回是否已切到带过来的账本。 */
async function announceBroughtBooks(r, reviewText) {
  if (r.needsReview.length) toast(reviewText(r.needsReview[0].name));
  if (!r.imported.length) return false;
  await idbSet('ledger', wb.k.exportDb());
  const first = r.imported[0];
  const total = r.imported.reduce((n, b) => n + b.transactions, 0);
  const what = r.imported.length === 1 ? `「${esc(first.name)}」` : `${r.imported.length} 本账`;
  const moved = !bookHasEntries(wb.book);
  if (moved) await switchBook(first.bookId); else wb.onRenderAll();
  toast(`已从 JoshMoney 带过来：${what}，${total} 笔交易，账户余额全部对上。${moved ? '' : '在左上角可以切换过去。'}`, 'ok');
  syncNow();
  return moved;
}

const deviceStore = () => { try { return localStorage; } catch { return null; } };

/** 启动后问原生壳：这台手机里有没有旧版 JoshMoney 的账本文件（旧壳不认识这条消息，不会回）。 */
export function requestLegacyLocalDb(native) {
  if (native && legacyLocalPending(deviceStore())) native.post({ type: 'legacyDb' });
}

/** 原生壳回了旧库内容：对账一致的账本直接带过来，旧文件不动。 */
export async function bringLegacyLocalBooks(msg) {
  try {
    const r = await importLegacyLocal({
      msg,
      kernel: wb.k,
      loadScratch: () => ObbKernel.load(wb.wasmBytes, { dbPath: `jm-local-${Date.now()}.sqlite`, identity: { type: 'in_app_owner', actor_id: 'owner-web' } }),
      existingBookIds: allBooks().map((b) => b.bookId),
      store: deviceStore(),
      now: nowIso(),
    });
    await announceBroughtBooks(r, (name) => `这台手机里旧版 JoshMoney 的账本「${esc(name)}」对账没对上，先没带过来；旧数据原样留在手机里，没有丢。`);
  } catch { /* 下次启动再试 */ }
}


export function cloudSignOut() {
  authExpired = false;
  consecutiveSyncFailures = 0;
  wb.cloud.signOut();
  refreshCloudSection();
}

export function openDeleteAccountConfirm() {
  if (!wb.cloud?.signedIn) { toast('请先登录要删除的账号。', 'error'); return; }
  const email = wb.cloud.email || '当前账号';
  modal('obb-delete-account', `
    <div class="m-sheet-nav">
      <button type="button" class="m-nav-back" onclick="window.OBB.app.closeModal('obb-delete-account')">‹ 返回</button>
      <span class="m-nav-title">删除账号与云端数据</span>
      <button type="button" class="m-nav-act is-close" onclick="window.OBB.app.closeModal('obb-delete-account')" aria-label="关闭">✕</button>
    </div>
    <div class="m-section">
      <div class="m-group">
        <div class="m-cell">
          <span class="m-cell-icon tone-red">${icons.render('trash', 17)}</span>
          <div class="m-cell-body">
            <span class="m-cell-label" style="font-weight:700;">将永久删除 ${esc(email)}</span>
            <span class="m-cell-sub">包括云端账户记录、多设备同步日志、云端备份文件、CPA 分享链接与外部 AI 授权。此操作不可恢复。</span>
          </div>
        </div>
        <div class="m-cell">
          <span class="m-cell-icon">${icons.render('ledger', 17)}</span>
          <div class="m-cell-body">
            <span class="m-cell-label">本机离线账本不会丢失</span>
            <span class="m-cell-sub">保存在当前设备本地的数据及已存入你 Google Drive 的小票原图会保留。</span>
          </div>
        </div>
      </div>
    </div>
    <div style="display:flex;gap:10px;margin-top:var(--space-3);">
      <button type="button" class="btn btn-secondary" style="flex:1;" onclick="window.OBB.app.closeModal('obb-delete-account')">取消</button>
      <button type="button" id="btn-confirm-delete-account" class="btn btn-secondary" style="flex:1;color:var(--expense-text);border-color:var(--expense-border);font-weight:700;" onclick="window.OBB.app.confirmDeleteAccount()">确认永久删除</button>
    </div>`);
}

export async function confirmDeleteAccount() {
  const btn = $('btn-confirm-delete-account');
  if (btn) { btn.disabled = true; btn.textContent = '正在删除…'; }
  try {
    await wb.cloud.deleteAccount();
    authExpired = false;
    consecutiveSyncFailures = 0;
    knownBooks = [];
    closeModal('obb-delete-account');
    closeModal('obb-cloud-login');
    refreshCloudSection();
    toast('账号与云端数据已永久删除。', 'ok');
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = '确认永久删除'; }
    toast(`删除失败：${esc(e.message)}`, 'error');
  }
}

export function setCloudUrl(u) {
  try { localStorage.setItem('obb_cloud_url', u.trim()); } catch { /* private mode */ }
  wb.cloud.baseUrl = u.trim().replace(/\/$/, '');
}

export async function openJoshMoneyImport() {
  if (!wb.cloud?.signedIn) { toast('请先用你在 JoshMoney 的同一个邮箱登录。', 'error'); return; }
  modal('obb-jm', '<div style="font-weight:700;font-size:var(--fs-lg);">从 JoshMoney 导入</div><div style="font-size:var(--fs-sm);color:var(--text-secondary);margin-top:var(--space-2);">正在读取你的 JoshMoney 账本…</div>');
  try {
    const r = await wb.cloud.jmBooks();
    if (!r.linked) {
      modal('obb-jm', `<div style="font-weight:700;font-size:var(--fs-lg);">没找到 JoshMoney 账户</div><div style="font-size:var(--fs-sm);color:var(--text-secondary);margin:var(--space-2) 0 14px;">${esc(r.hint || '')}</div><div style="text-align:right;"><button class="btn btn-secondary btn-sm" onclick="window.OBB.app.closeModal('obb-jm')">关闭</button></div>`);
      return;
    }
    modal('obb-jm', `
      <div style="display:flex;justify-content:space-between;align-items:center;"><span style="font-weight:700;font-size:var(--fs-lg);">选择要导入的 JoshMoney 账本</span>
        <button class="icon-btn" onclick="window.OBB.app.closeModal('obb-jm')" style="width:32px;height:32px;">✕</button></div>
      <div style="font-size:var(--fs-xs);color:var(--text-secondary);margin:6px 0 var(--space-3);">只读取，不会改动 JoshMoney 里的任何数据。先看对账预览，你确认后才导入。</div>
      ${r.books.map((b) => `
        <div class="shelf-capsule-card">
          <div><div style="font-weight:700;font-size:var(--fs-md);">${esc(b.name || b.bookId)}</div>
            <div style="font-size:var(--fs-xs);color:var(--text-secondary);">${esc(b.country || '')} · ${esc(b.currency || '')} · ${b.changes} 次变更</div></div>
          <button class="btn btn-primary btn-xs" onclick="window.OBB.app.previewJoshMoney('${esc(b.bookId)}')">预览对账</button>
        </div>`).join('') || '<div style="font-size:var(--fs-sm);">这个账户在云端没有账本。</div>'}`);
  } catch (e) {
    toast(`读取 JoshMoney 失败：${esc(e.message)}`, 'error');
  }
}

export async function previewJoshMoney(jmBookId) {
  modal('obb-jm', '<div style="font-weight:700;font-size:var(--fs-lg);">正在生成对账预览…</div><div style="font-size:var(--fs-sm);color:var(--text-secondary);margin-top:var(--space-2);">内核在本机试跑一遍迁移，什么都不写入。</div>');
  try {
    const ex = await wb.cloud.jmExport(jmBookId);
    const scratch = await ObbKernel.load(wb.wasmBytes, { dbPath: `jm-preview-${Date.now()}.sqlite`, identity: { type: 'in_app_owner', actor_id: 'owner-web' } });
    const target = `jm-${jmBookId}`;
    const rep = scratch.call('migrate.joshmoney', { bookId: target, source: ex.source, dryRun: true, now: nowIso() });
    jmPreview = { jmBookId, target, source: ex.source, report: rep };
    const rows = rep.accountChecks.map((c) => `<tr><td>${esc(c.name)}</td><td class="num">${fmt(c.jmRecomputedCents)}</td><td class="num">${fmt(c.obbCents)}</td><td>${c.matches ? '✓' : '✗'}</td></tr>`).join('');
    const drift = rep.accountChecks.filter((c) => !c.jmInternallyConsistent);
    const archived = Object.entries(rep.archivedRecords).map(([t, n]) => `${esc(t)} ${n}`).join('、');
    modal('obb-jm', `
      <div style="display:flex;justify-content:space-between;align-items:center;"><span style="font-weight:700;font-size:var(--fs-lg);">对账预览 · ${esc(rep.businessName)}</span>
        <button class="icon-btn" onclick="window.OBB.app.closeModal('obb-jm')" style="width:32px;height:32px;">✕</button></div>
      <div style="font-size:var(--fs-sm);margin:var(--space-2) 0;line-height:1.6;">
        ${rep.allBalancesMatch ? '<span class="pill pill-income">✓ 每个账户、每一年都对上了</span>' : '<span class="pill pill-expense">✗ 有对不上的地方，先别导入</span>'}<br>
        交易 ${rep.transactionsPosted} 笔入账（未确认 ${rep.transactionsSkippedPending} 笔只存档）· 账户 ${rep.accountsCreated} · 分类 ${rep.categoriesMapped} · 联系人 ${rep.contactsImported} · 发票 ${rep.invoicesImported}（作为历史单据）· 商户规则 ${rep.merchantRulesImported}
      </div>
      <table class="dry-run-table"><thead><tr><th>账户</th><th>JoshMoney 交易合计</th><th>导入后</th><th></th></tr></thead><tbody>${rows}</tbody></table>
      ${drift.length ? `<div style="font-size:var(--fs-xs);color:var(--text-secondary);margin-top:var(--space-2);">注：${drift.length} 个账户在 JoshMoney 云端存的余额是第一次同步时的旧值，和它自己的交易合计不一致；这里按交易合计导入（JoshMoney 自己的校验也以交易为准）。请对照手机上 JoshMoney 显示的余额。</div>` : ''}
      ${archived ? `<div style="font-size:var(--fs-xs);color:var(--text-secondary);margin-top:6px;">原样存档（OpenBizBooks 还没有对应模块，不会丢）：${archived}</div>` : ''}
      <div style="font-size:var(--fs-xs);color:var(--text-secondary);margin-top:6px;">导入后会成为这台设备上的当前账本（新的账本编号，不会和之前的测试账本混在一起）。现在的账本请先在「账本与备份」里导出备份。</div>
      <div style="display:flex;justify-content:flex-end;gap:var(--space-2);margin-top:var(--space-3);">
        <button class="btn btn-secondary btn-sm" onclick="window.OBB.app.openJoshMoneyImport()">返回</button>
        <button class="btn btn-primary btn-sm" ${rep.allBalancesMatch ? '' : 'disabled'} onclick="window.OBB.app.confirmJoshMoneyImport()">确认导入</button>
      </div>`);
  } catch (e) {
    toast(`预览失败：${explain(e)}`, 'error');
  }
}

export async function confirmJoshMoneyImport() {
  if (!jmPreview) return;
  try {
    const fresh = await ObbKernel.load(wb.wasmBytes, { dbPath: `jm-import-${Date.now()}.sqlite`, identity: { type: 'in_app_owner', actor_id: 'owner-web' } });
    const rep = fresh.call('migrate.joshmoney', { bookId: jmPreview.target, source: jmPreview.source, dryRun: false, now: nowIso() });
    if (!rep.allBalancesMatch) throw new Error('对账没通过，已取消导入');
    wb.k.importDb(fresh.exportDb());
    wb.book = jmPreview.target;
    try { localStorage.setItem('obb_book_id', wb.book); } catch { /* private mode */ }
    if (wb.cloud) wb.cloud.bookId = wb.book;
    await idbSet('ledger', wb.k.exportDb());
    wb.selected = null;
    closeModal('obb-jm');
    closeModal('obb-settings');
    await hydrateAnswersBook(wb.book);
    wb.onRenderAll();
    toast(`已导入 ${esc(rep.businessName)}：${rep.transactionsPosted} 笔交易，账户余额全部对上。`, 'ok');
    syncNow();
  } catch (e) {
    toast(`导入失败：${explain(e)}`, 'error');
  }
}
