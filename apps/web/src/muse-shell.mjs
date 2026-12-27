// 用途：Muse 版式与 Bibi 动态同伴交互壳（多状态毛绒动画切换、双行工作胶囊、侧滑抽屉、同伴主页、点子/目标/资源库与药丸输入栏）。

import { renderDynamicIdeasPane, renderDynamicGoalsPane, renderAdaptivePersonaControls } from './adaptive-ui.mjs';
import { probeCard } from './ai-chat.mjs';
import { GoogleDrive } from './google-drive.mjs';
import { colleagueName, tradeBadgeLabel } from './industry-ui.mjs';
import { renderArchivedProbesFoldHtml } from './probe-control.mjs';
import { isLocalReceiptId } from './receipt-queue.mjs';
import { allBooks } from './sync-bar.mjs';
import { wb, NATIVE, icons, $, esc, today, fmt, isCapsuleEnabled, isLegacyJoshMoneyBook, rpc, tool, switchTab, applyTheme } from './wb-state.mjs';

function isDevHost() {
  try { return typeof location !== 'undefined' && (location.hostname === 'localhost' || location.hostname === '127.0.0.1'); } catch { return false; }
}

let librarySeg = 'modules';
let profileTab = 'activity';
let plusTrayOpen = false;
let bibiTimers = [];
let bibiAsyncDepth = 0;

const SKIN_STORAGE_KEY = 'obb_companion_skin_v3';
const SKIN_STORAGE_KEY_V2 = 'obb_companion_skin_v2';
const SKIN_STORAGE_KEY_V1 = 'obb_companion_skin_v1';
export const COMPANION_SKINS = [
  { code: 'D', label: '白瓷机器', desc: '白瓷配枫木', base: './assets/muse/skin-d', thumb: './assets/muse/skin-d-thumb.png' },
  { code: 'I', label: '紫光灵珠', desc: '羊脂玉紫光', base: './assets/muse/bibi', thumb: './assets/muse/skin-i-thumb.png' },
  { code: 'J', label: '泰迪小熊', desc: '焦糖微卷毛', base: './assets/muse/skin-j', thumb: './assets/muse/skin-j-thumb.png' },
  { code: 'G', label: '招财小猫', desc: '奶油软兔绒', base: './assets/muse/skin-g', thumb: './assets/muse/skin-g-thumb.png' },
  { code: 'B', label: '软胶柴犬', desc: '潮玩磨砂胶', base: './assets/muse/skin-b', thumb: './assets/muse/skin-b-thumb.png' },
  { code: 'A', label: '小猫头鹰', desc: '手工羊毛毡', base: './assets/muse/skin-a', thumb: './assets/muse/skin-a-thumb.png' },
];

const DEFAULT_SKIN_CODE = 'D';

export function getCompanionSkin() {
  try {
    let saved = null;
    const v3 = localStorage.getItem(SKIN_STORAGE_KEY);
    if (v3) {
      saved = String(v3).toUpperCase();
    } else {
      // 旧默认迁移：未手动选过其它皮肤的旧默认（I 灵珠 / J 小熊）自动迁至默认 D（白瓷机器人）。
      const prev = String(localStorage.getItem(SKIN_STORAGE_KEY_V2) || localStorage.getItem(SKIN_STORAGE_KEY_V1) || '').toUpperCase();
      saved = (!prev || prev === 'I' || prev === 'J') ? DEFAULT_SKIN_CODE : prev;
    }
    return COMPANION_SKINS.find((s) => s.code === saved)
      || COMPANION_SKINS.find((s) => s.code === DEFAULT_SKIN_CODE)
      || COMPANION_SKINS[0];
  } catch {
    return COMPANION_SKINS.find((s) => s.code === DEFAULT_SKIN_CODE) || COMPANION_SKINS[0];
  }
}

export function applyCompanionSkinDom() {
  const skin = getCompanionSkin();
  const ver = NATIVE ? '' : '?v=4';
  const anchor = $('muse-companion-anchor');
  const setSrc = (el, url) => { if (el && el.getAttribute?.('src') !== url) el.setAttribute('src', url); };
  if (anchor?.querySelector) {
    setSrc(anchor.querySelector('.bibi-idle'), `${skin.base}-idle.webp${ver}`);
    setSrc(anchor.querySelector('.bibi-working'), `${skin.base}-working.webp${ver}`);
    setSrc(anchor.querySelector('.bibi-waving'), `${skin.base}-waving.webp${ver}`);
  }
  const profOverlay = $('muse-profile-overlay');
  if (profOverlay?.querySelector) {
    setSrc(profOverlay.querySelector('.muse-profile-avatar-wrap img'), `${skin.base}-idle.webp${ver}`);
  }
  setSrc($('muse-drawer-brand-avatar'), skin.thumb);
}

function syncDrawerBrandName(name) {
  const nameEl = $('muse-drawer-brand-name');
  if (nameEl) { nameEl.textContent = name; return; }
  const brandEl = $('muse-drawer-brand');
  if (brandEl) brandEl.textContent = name;
}

export function setCompanionSkin(code) {
  const hit = COMPANION_SKINS.find((s) => s.code === String(code || '').toUpperCase()) || COMPANION_SKINS[0];
  try { localStorage.setItem(SKIN_STORAGE_KEY, hit.code); } catch { /* ignore */ }
  applyCompanionSkinDom();
  renderMuseProfile();
  pulseBibiWaving(`已切换为「${hit.label}」`, 1500);
}

function renderCompanionSkinPickerHtml() {
  const cur = getCompanionSkin().code;
  return `
    <div class="muse-skin-picker">
      <div class="muse-skin-picker-head">
        <span>选择同伴形象（6 款）</span>
        <span class="muse-skin-picker-note">点一下即换</span>
      </div>
      <div class="muse-skin-grid" role="radiogroup" aria-label="选择同伴形象">
        ${COMPANION_SKINS.map((s) => `
          <button type="button" class="muse-skin-item${s.code === cur ? ' active' : ''}" role="radio" aria-checked="${s.code === cur}" onclick="window.OBB.app.setCompanionSkin(${esc(JSON.stringify(s.code))})">
            <span class="muse-skin-circle"><img src="${esc(s.thumb)}" alt="${esc(s.label)}" width="48" height="48" loading="lazy"></span>
            <span class="muse-skin-name">${esc(s.label)}</span>
          </button>`).join('')}
      </div>
    </div>`;
}

function clearBibiTimers() {
  for (const t of bibiTimers) clearTimeout(t);
  bibiTimers = [];
}

function later(fn, ms) {
  const t = setTimeout(fn, ms);
  t?.unref?.();
  bibiTimers.push(t);
  return t;
}

function bookObj() {
  try { return rpc('book.get', { bookId: wb.book }); } catch { return null; }
}

export function museDisplayName(b) {
  return colleagueName(b);
}

export function setBibiState(state = 'idle', statusText = '') {
  const anchor = $('muse-companion-anchor');
  const pill = $('muse-name-pill');
  const statusEl = $('muse-pill-status');
  if (anchor?.dataset) anchor.dataset.bibiState = state;
  if (statusEl) {
    statusEl.textContent = statusText;
    statusEl.hidden = !statusText;
  }
  pill?.classList?.toggle('has-status', Boolean(statusText));
}

function setAsyncChrome(active) {
  const typing = $('bibi-typing-bubble');
  const comp = $('muse-composer-pill');
  if (typing) typing.hidden = !active;
  comp?.classList?.toggle('is-working', Boolean(active));
}

export function pulseBibiWorking(stages = ['正在核对…'], totalMs = 900) {
  if (bibiAsyncDepth > 0) return;
  clearBibiTimers();
  const list = Array.isArray(stages) && stages.length ? stages : ['正在核对…'];
  setBibiState('working', list[0]);
  const stepMs = Math.max(320, Math.floor(totalMs / list.length));
  for (let i = 1; i < list.length; i += 1) {
    later(() => { if (bibiAsyncDepth === 0) setBibiState('working', list[i]); }, stepMs * i);
  }
  later(() => { if (bibiAsyncDepth === 0) setBibiState('idle', ''); }, totalMs);
}

export function startBibiAsync(firstLabel = '正在核对…') {
  bibiAsyncDepth += 1;
  clearBibiTimers();
  later(() => {
    if (bibiAsyncDepth <= 0) return;
    setAsyncChrome(true);
    setBibiState('working', firstLabel);
  }, 250);
  later(() => { if (bibiAsyncDepth > 0) setBibiState('working', '正在整理回复'); }, 1600);
}

export function finishBibiAsync() {
  bibiAsyncDepth = Math.max(0, bibiAsyncDepth - 1);
  if (bibiAsyncDepth > 0) return;
  const wasWorking = $('muse-companion-anchor')?.dataset?.bibiState === 'working';
  clearBibiTimers();
  setAsyncChrome(false);
  if (!wasWorking) {
    setBibiState('idle', '');
    return;
  }
  setBibiState('working', '正在回复');
  later(() => { if (bibiAsyncDepth === 0) setBibiState('idle', ''); }, 320);
}

export function stopBibiWorking() {
  bibiAsyncDepth = 0;
  clearBibiTimers();
  setAsyncChrome(false);
  setBibiState('idle', '');
}

export function pulseBibiWaving(statusText = '', totalMs = 1650) {
  if (bibiAsyncDepth > 0) return;
  clearBibiTimers();
  setBibiState('waving', statusText);
  later(() => { if (bibiAsyncDepth === 0) setBibiState('idle', ''); }, totalMs);
}

export function syncComposerPillState() {
  const pill = $('muse-composer-pill');
  const input = $('wb-command-input');
  if (!pill || !input) return;
  pill.classList.toggle('has-text', input.value.trim().length > 0);
}

export function toggleMusePlusTray(force) {
  const tray = $('wb-plus-tray');
  if (!tray) return;
  plusTrayOpen = force === undefined ? !plusTrayOpen : Boolean(force);
  tray.hidden = !plusTrayOpen;
}

export function closeMusePlusTray() {
  toggleMusePlusTray(false);
}

export function openMuseDrawer() {
  closeMusePlusTray();
  renderMuseDrawer();
  $('muse-drawer-overlay')?.classList.add('open');
}

export function closeMuseDrawer() {
  $('muse-drawer-overlay')?.classList.remove('open');
}

export function museDrawerNav(tab) {
  closeMuseDrawer();
  switchTab(tab);
}

export function museDrawerAsk(query) {
  closeMuseDrawer();
  switchTab('colleague');
  window.OBB?.app?.askChip(query);
}

export function museDrawerSearch() {
  closeMuseDrawer();
  switchTab('colleague');
  window.OBB?.app?.toggleCmdPalette();
  $('wb-command-input')?.focus();
}

export function setLibrarySegment(seg) {
  librarySeg = seg === 'files' ? 'files' : 'modules';
  document.querySelectorAll('[data-lib-seg]').forEach((b) => b.classList.toggle('active', b.dataset.libSeg === librarySeg));
  const modWrap = $('wb-library-modules');
  const fileWrap = $('wb-library-files');
  if (modWrap) modWrap.hidden = librarySeg !== 'modules';
  if (fileWrap) fileWrap.hidden = librarySeg !== 'files';
  if (librarySeg === 'files') renderLibraryFiles();
}

export function filterLedgerBySearch(raw) {
  const q = String(raw ?? '').trim().toLowerCase();
  window.OBB?.app?.jmLogOnSearchInput?.(raw);
  const list = $('wb-tx-list');
  if (!list || !list.children) return;
  const rows = list.querySelectorAll?.('.tx-item-row, .jm-tx-row') || [];
  for (const r of rows) {
    const match = !q || (r.textContent || '').toLowerCase().includes(q);
    r.style.display = match ? '' : 'none';
  }
}

export function renderMuseDrawer() {
  const b = wb.manifest?.book;
  const fullBook = bookObj();
  applyCompanionSkinDom();
  syncDrawerBrandName(museDisplayName(fullBook));
  const navBox = $('muse-drawer-nav');
  if (navBox) {
    const books = allBooks();
    navBox.innerHTML = books.map((bk) => {
      const isCur = bk.bookId === wb.book;
      const meta = [bk.country, bk.currency].filter(Boolean).join(' · ');
      return `
      <button class="muse-drawer-nav-item${isCur ? ' active' : ''}" onclick="window.OBB.app.closeMuseDrawer(); window.OBB.app.switchBook(${esc(JSON.stringify(bk.bookId))})">
        ${icons.render('tab-feed-outline', 20)}
        <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(bk.name || bk.bookId)}</span>
        <span style="font-size:var(--fs-xs);color:var(--text-tertiary);">${esc(meta)}</span>
      </button>`;
    }).join('');
  }
  const desc = $('muse-drawer-book-summary');
  if (desc && b) {
    const trade = tradeBadgeLabel(fullBook);
    desc.hidden = !trade;
    desc.textContent = trade ? `当前行业画像：${trade}` : '';
  }
  const launcher = $('muse-drawer-launcher');
  if (launcher) {
    // 侧栏只留最常用的四项；其余（合同报价、固定资产、借贷往来、记里程等）都在「工具箱」里，同一功能全局一个入口
    const rows = [
      { label: '工具箱', icon: 'toolbox', action: "window.OBB.app.museDrawerNav('toolbox')" },
      { label: '账户余额', icon: 'wallet', action: "window.OBB.app.closeMuseDrawer(); window.OBB.app.openAccountBalancesModal()" },
      { label: '小票夹', icon: 'gdrive', action: "window.OBB.app.museDrawerNav('toolbox'); window.OBB.app.setLibrarySegment('files')" },
      { label: '设置', icon: 'sliders', action: "window.OBB.app.closeMuseDrawer(); window.OBB.app.openSettings()" },
    ];
    launcher.innerHTML = rows.map((t) => `<button type="button" class="muse-drawer-nav-item" onclick="${t.action}">${icons.render(t.icon, 20)}<span style="flex:1;min-width:0;text-align:left;">${esc(t.label)}</span></button>`).join('');
  }
}

export function renderIdeasPane() {
  if (!wb.manifest) return;
  renderDynamicIdeasPane(probeCard, tradeBadgeLabel(bookObj()), renderArchivedProbesFoldHtml());
}

export function renderGoalsPane() {
  if (!wb.manifest) return;
  renderDynamicGoalsPane(bookObj()?.transactionCount || 0);
}

export function renderLibraryFiles() {
  const box = $('wb-library-files');
  if (!box || !wb.manifest) return;
  const yr = today().slice(0, 4);
  const bName = wb.manifest.book.name || wb.book;
  let txItems = [];
  try {
    txItems = (tool('query_ledger', { scope: 'transactions', limit: 30 }).items || []).filter((x) => x.driveFileId);
  } catch { /* ignore */ }

  const staticFiles = [
    { kind: 'pdf', badge: 'TAX', name: `会计师年度报税交接包（${bName} · ${yr}）`, sub: '含交接说明、T2125 / Schedule C 汇总与试算表', action: `window.OBB.app.openCpaHandoverModal()` },
    { kind: 'doc', badge: 'BAK', name: `下载「${bName}」完整账本备份`, sub: '保存到本机留底，随时可完整恢复', action: `window.OBB.app.exportLedger()` },
    { kind: 'doc', badge: 'IMP', name: '从备份文件恢复账本', sub: '选择之前保存的账本备份文件', action: `window.OBB.app.importLedger()` },
    ...(isLegacyJoshMoneyBook() ? [{ kind: 'doc', badge: 'JM', name: '从 JoshMoney 导入历史账目与小票', sub: '逐账户对账无损迁移', action: `window.OBB.app.openJoshMoneyImport()` }] : []),
  ];

  const receiptRows = txItems.map((tx) => (isLocalReceiptId(tx.driveFileId)
    ? {
        kind: 'pdf',
        badge: 'IMG',
        name: `${tx.date}-${tx.memo || '小票原图'}.jpg`,
        sub: `已存本机，连云盘后自动补传 · ${fmt(tx.totalCents)}`,
        action: `window.OBB.app.previewReceiptByDriveId(${esc(JSON.stringify(tx.driveFileId))})`,
      }
    : {
        kind: 'pdf',
        badge: 'IMG',
        name: `${tx.date}-${tx.memo || '小票原图'}.jpg`,
        sub: `Google Drive 原图直连 · ${fmt(tx.totalCents)}`,
        href: GoogleDrive.viewUrl(tx.driveFileId),
      }));

  box.innerHTML = [...staticFiles, ...receiptRows].map((f) => f.href
    ? `<a class="muse-file-row" href="${esc(f.href)}" target="_blank" rel="noopener" style="text-decoration:none;color:inherit;">
        <span class="muse-file-badge ${f.kind === 'pdf' ? 'is-pdf' : 'is-doc'}">${esc(f.badge)}</span>
        <div style="flex:1;min-width:0;"><div style="font-size:var(--fs-md);font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(f.name)}</div><div style="font-size:var(--fs-sm);color:var(--text-tertiary);margin-top:2px;">${esc(f.sub)}</div></div>
        <span style="color:var(--text-tertiary);">${icons.render('external', 16)}</span>
      </a>`
    : `<div class="muse-file-row" role="button" tabindex="0" onclick="${f.action}">
        <span class="muse-file-badge ${f.kind === 'pdf' ? 'is-pdf' : 'is-doc'}">${esc(f.badge)}</span>
        <div style="flex:1;min-width:0;"><div style="font-size:var(--fs-md);font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(f.name)}</div><div style="font-size:var(--fs-sm);color:var(--text-tertiary);margin-top:2px;">${esc(f.sub)}</div></div>
        <span style="color:var(--text-tertiary);">${icons.render('muse-dots-v', 18)}</span>
      </div>`
  ).join('');
}

export function openMuseProfile() {
  closeMusePlusTray();
  renderMuseProfile();
  $('muse-profile-overlay')?.classList.add('open');
}

export function closeMuseProfile() {
  $('muse-profile-overlay')?.classList.remove('open');
}

export function setMuseProfileTab(tab) {
  profileTab = tab;
  renderMuseProfile();
}

export function toggleThemeFromMuse() {
  applyTheme(wb.theme === 'dark' ? 'light' : 'dark');
  renderMuseProfile();
}

export function renderMuseProfile() {
  const sheet = $('muse-profile-body');
  if (!sheet || !wb.manifest) return;
  const b = wb.manifest.book;
  const fullBook = bookObj();
  const titleEl = $('muse-profile-name');
  const subEl = $('muse-profile-status');
  if (titleEl) titleEl.textContent = museDisplayName(fullBook);
  if (subEl) subEl.textContent = `在线 · ${b.name}`;
  document.querySelectorAll('[data-muse-ptab]').forEach((el) => el.classList.toggle('active', el.dataset.musePtab === profileTab));

  if (profileTab === 'security') {
    const lockChecked = wb.appLockState?.enabled ? 'checked' : '';
    sheet.innerHTML = `
      <div style="font-weight:700;font-size:var(--fs-lg);margin-bottom:var(--space-3);">隐私保护与账本安全</div>
      <div class="muse-goal-row"><div class="muse-goal-main"><div class="muse-goal-title">小票照片只存你自己的 Google 云盘</div><div class="muse-goal-sub">原图直传你的个人云盘，我们的服务器存储 0 张图片。</div></div></div>
      <div class="muse-goal-row"><div class="muse-goal-main"><div class="muse-goal-title">未经你确认绝不改账</div><div class="muse-goal-sub">AI 只能生成待确认卡片，点确认后才入账；已发出的发票自动锁定防误改。</div></div></div>
      ${NATIVE ? `<label class="muse-goal-row" style="cursor:pointer;"><div class="muse-goal-main"><div class="muse-goal-title">应用生物识别 / 锁屏保护</div><div class="muse-goal-sub">切到后台后再次进入需要指纹或面容解锁</div></div><input type="checkbox" ${lockChecked} onchange="window.OBB.app.setAppLock(this.checked)"></label>` : ''}
      <div style="display:flex;gap:var(--space-2);flex-wrap:wrap;margin-top:14px;">
        <button class="btn btn-secondary btn-sm" onclick="window.OBB.app.closeMuseProfile(); window.OBB.app.exportLedger()">下载账本备份</button>
        ${isDevHost() ? `<button class="btn btn-secondary btn-sm" onclick="window.OBB.app.closeMuseProfile(); window.OBB.app.openManifestDrawer()">开发者：能力契约</button>` : ''}
      </div>`;
    return;
  }
  if (profileTab === 'cloud') {
    const signed = wb.cloud?.signedIn;
    sheet.innerHTML = `
      <div style="font-weight:700;font-size:var(--fs-lg);margin-bottom:var(--space-3);">账号与外部连接</div>
      <div class="muse-goal-sub" style="margin-bottom:14px;">${signed ? `已登录 ${esc(wb.cloud.email || '')} · 换手机或电脑打开就是同一本账，也可授权 Claude / Cursor 安全查账。` : '登录后，换手机或电脑打开就是同一本账，也能授权外部 AI 安全查账。'}</div>
      <div style="display:flex;gap:var(--space-2);flex-wrap:wrap;">
        <button class="btn btn-primary btn-sm" onclick="window.OBB.app.closeMuseProfile(); window.OBB.app.openCloudLogin()">${signed ? '账号与外部 AI 设置' : '登录账号'}</button>
      </div>`;
    return;
  }
  if (profileTab === 'persona') {
    const trade = tradeBadgeLabel(fullBook) || '通用个体生意';
    sheet.innerHTML = `
      ${renderCompanionSkinPickerHtml()}
      <div style="font-weight:700;font-size:var(--fs-lg);margin:14px 0 var(--space-3);">账本画像与外观设置</div>
      <div class="muse-goal-row" onclick="window.OBB.app.closeMuseProfile(); window.OBB.app.openBookSwitcher()"><div class="muse-goal-main"><div class="muse-goal-title">当前账本：${esc(b.name)}</div><div class="muse-goal-sub">${esc(b.country)}${b.region ? '-' + esc(b.region) : ''} · ${b.taxRegistered ? '已登记销售税' : '未登记销售税'} · ${esc(b.currency)}（点击切换或新建账本）</div></div></div>
      <div class="muse-goal-row" onclick="window.OBB.app.closeMuseProfile(); window.OBB.app.startMeet()"><div class="muse-goal-main"><div class="muse-goal-title">专属行业画像：${esc(trade)}</div><div class="muse-goal-sub">点击修改老板称呼、同事名字或重新装配行业科目</div></div></div>
      ${renderAdaptivePersonaControls()}
      <div style="display:flex;gap:var(--space-2);flex-wrap:wrap;margin-top:14px;">
        <button class="btn btn-secondary btn-sm" onclick="window.OBB.app.toggleThemeFromMuse()">${wb.theme === 'dark' ? '切换浅色模式' : '切换深色模式'}</button>
        <button class="btn btn-secondary btn-sm" onclick="window.OBB.app.closeMuseProfile(); window.OBB.app.openSettings()">账本详细资料与联系人</button>
      </div>`;
    return;
  }
  if (profileTab === 'cpa') {
    sheet.innerHTML = `
      <div style="font-weight:700;font-size:var(--fs-lg);margin-bottom:var(--space-2);">给会计师的一页报税交接包</div>
      <div class="muse-goal-sub" style="margin-bottom:14px;">自动汇总全年不含税收入、可抵扣支出、销售税净额与复式借贷平衡校验，免打字直接发给会计师。</div>
      <button class="btn btn-primary btn-sm" onclick="window.OBB.app.closeMuseProfile(); window.OBB.app.openCpaHandoverModal()">打开年度报税交接包</button>`;
    return;
  }

  let txs = [];
  try { txs = (tool('query_ledger', { scope: 'transactions', limit: 6 }).items || []); } catch { /* ignore */ }
  const alertsCount = (wb.manifest.alerts || []).length;
  sheet.innerHTML = `
    ${renderCompanionSkinPickerHtml()}
    <div style="display:flex;justify-content:space-between;align-items:center;font-size:var(--fs-lg);font-weight:700;margin:14px 0 var(--space-3);">
      <span>${alertsCount} 项主动巡检任务</span>
      <span style="color:var(--text-tertiary);font-size:var(--fs-sm);font-weight:500;">实时</span>
    </div>
    <div style="font-size:var(--fs-md);font-weight:600;color:var(--text-primary);margin:var(--space-3) 0 6px;">最近账务记录</div>
    ${txs.length ? txs.map((tx) => {
      const kind = tx.entryKind || '';
      const isIn = kind === 'income' || kind === 'invoice' || kind === 'payment' || tx.colorRole === 'income_green';
      const kindLabel = ({ income: '已入账收入', invoice: '已开票入账', payment: '已收款入账', payroll: '已入账发薪', transfer: '已入账转账', expense: '已入账支出' }[kind]) || (isIn ? '已入账收入' : '已入账凭证');
      const tone = isIn ? 'var(--income-text)' : (kind === 'expense' || kind === 'payroll' || tx.colorRole === 'expense_red' ? 'var(--expense-text)' : 'var(--text-primary)');
      const rawMemo = String(tx.memo || '');
      const memo = rawMemo
        .replace(/^Issue invoice\s+/i, '开立发票 ')
        .replace(/^Payment for invoice\s+/i, '发票收款 ')
        .replace(/^Pay run\s+/i, '发薪单 ')
        .replace(/^Income from\s+/i, '收款 · ')
        .replace(/^Income$/i, '收入') || (isIn ? '营业收入' : '日常支出');
      return `
      <div class="muse-activity-row" onclick="window.OBB.app.closeMuseProfile(); window.OBB.app.museDrawerNav('ledger'); window.OBB.app.selectItem('tx', ${esc(JSON.stringify(tx.id))})" style="cursor:pointer;">
        <span class="muse-activity-circle">${icons.render('tab-library-outline', 20)}</span>
        <div style="flex:1;min-width:0;">
          <div style="font-size:var(--fs-md);font-weight:600;color:var(--text-primary);">${esc(memo)}</div>
          <div style="font-size:var(--fs-md);color:var(--text-secondary);margin-top:2px;">${kindLabel} <span class="num" style="color:${tone};font-weight:600;">${fmt(tx.totalCents)}</span></div>
          <div style="font-size:var(--fs-xs);color:var(--text-tertiary);margin-top:3px;">${esc(tx.date)}</div>
        </div>
      </div>`;
    }).join('') : '<div style="font-size:var(--fs-md);color:var(--text-tertiary);padding:var(--space-3) 0;">还没有入账记录，回聊天页说一句即可开始记账。</div>'}`;
}

export function syncCapsuleEntryVisibility() {
  document.querySelectorAll('[data-cap]').forEach((el) => {
    const capId = el.dataset?.cap;
    if (capId) el.hidden = !isCapsuleEnabled(capId);
  });
}

export function renderMuseShell() {
  if (!wb.manifest) return;
  applyCompanionSkinDom();
  const fullBook = bookObj();
  const name = museDisplayName(fullBook);
  const pillName = $('muse-pill-name');
  if (pillName) pillName.textContent = name;
  syncDrawerBrandName(name);
  syncCapsuleEntryVisibility();
  renderIdeasPane();
  renderGoalsPane();
  if (librarySeg === 'files') renderLibraryFiles();
  if ($('muse-drawer-overlay')?.classList.contains('open')) renderMuseDrawer();
  if ($('muse-profile-overlay')?.classList.contains('open')) renderMuseProfile();
  syncComposerPillState();
}
