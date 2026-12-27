// 用途：跨页常驻单指呼吸主钮与动态 3-5 栏底栏管理（长按端侧语音带当前页实体上下文、轻点唤出快捷菜单、按胶囊显隐发票/工资 Tab）。

import { getCompanionSkin } from './muse-shell.mjs';
import { wb, $, esc, icons, isCapsuleEnabled, isLegacyJoshMoneyBook, switchTab } from './wb-state.mjs';

let sheetOpen = false;
let holdTimer = null;
let didTriggerHold = false;

const TAB_CONTEXT_PROMPT = {
  overview: { label: '我现在能放心花多少钱？', hint: '经营总览' },
  ledger: { label: '这个月花了多少？', hint: '记账流水' },
  invoices: { label: '谁欠我钱？', hint: '发票与回款' },
  payroll: { label: '最近工资发了多少？', hint: '工资发薪' },
  tax: { label: '这季要交多少税？', hint: '税务申报' },
};

function activeTabName() {
  return document.body?.dataset?.activeTab || 'home';
}

/**
 * Dynamic 3-5 tab bottom navigation:
 * - Always visible: 此刻 (home), 记账 (ledger), 报税 (tax)
 * - Dynamically shown when enabled, on migrated JoshMoney books, or while actively viewing: 发票 (invoices), 工资 (payroll)
 * - Redundant 6th tab (总览) is removed from the bar; 1-tap reachable via the top Peace Strip on 此刻.
 */
export function syncDynamicBottomNav() {
  const invEl = $('nav-tab-invoices');
  const payEl = $('nav-tab-payroll');
  // 重做后「单据」入口常驻（发票与工资在页内分段切换），不再按胶囊显隐底栏
  if (invEl) invEl.hidden = false;
  if (payEl) payEl.hidden = true;
}

export function renderBreatheDock() {
  const dock = $('obb-breathe-dock');
  if (!dock) return;
  // 悬浮头像已由底栏正中「交给 Bibi」取代（assist-sheet.mjs）
  dock.hidden = true; dock.innerHTML = ''; return;
  const tab = activeTabName();
  if (tab === 'home') {
    sheetOpen = false;
    dock.hidden = true;
    return;
  }
  dock.hidden = false;
  const skin = getCompanionSkin();
  const ctx = TAB_CONTEXT_PROMPT[tab] || TAB_CONTEXT_PROMPT.ledger;

  dock.innerHTML = `
    <div class="obb-breathe-sheet" id="obb-breathe-sheet"${sheetOpen ? '' : ' hidden'} role="menu" aria-label="Bibi 快捷操作">
      <div class="obb-breathe-sheet-head">Bibi · ${esc(ctx.hint)}</div>
      <button type="button" class="obb-breathe-item" onclick="window.OBB.app.breatheQuickVoice()">
        ${icons.render('mic', 16)}
        <span>语音交代（带当前页上下文）</span>
      </button>
      <button type="button" class="obb-breathe-item" onclick="window.OBB.app.breatheQuickReceipt()">
        ${icons.render('camera', 16)}
        <span>拍小票直接入账</span>
      </button>
      <button type="button" class="obb-breathe-item is-accent" onclick="window.OBB.app.breatheQuickAsk(${esc(JSON.stringify(ctx.label))})">
        ${icons.render('sparkles', 16)}
        <span>问：${esc(ctx.label)}</span>
      </button>
      <button type="button" class="obb-breathe-item" onclick="window.OBB.app.closeBreatheSheet(); window.OBB.app.switchTab('home')">
        ${icons.render('check', 16)}
        <span>回到「此刻」待拍板台</span>
      </button>
    </div>
    <button
      type="button"
      class="obb-breathe-btn${sheetOpen ? ' is-open' : ''}"
      id="obb-breathe-btn"
      title="轻点唤出 Bibi · 长按直接语音交代"
      aria-label="轻点唤出 Bibi 快捷菜单，长按语音交代"
      aria-expanded="${sheetOpen ? 'true' : 'false'}"
      onpointerdown="window.OBB.app.breatheHoldStart()"
      onpointerup="window.OBB.app.breatheHoldEnd()"
      onpointercancel="window.OBB.app.breatheHoldCancel()"
      onclick="window.OBB.app.breatheClickFallback()"
    >
      <img src="${esc(skin.thumb)}" alt="Bibi" width="38" height="38">
    </button>`;
}

export function toggleBreatheSheet(force) {
  sheetOpen = force === undefined ? !sheetOpen : Boolean(force);
  renderBreatheDock();
}

export function closeBreatheSheet() {
  if (!sheetOpen) return;
  sheetOpen = false;
  renderBreatheDock();
}

export function breatheHoldStart() {
  clearTimeout(holdTimer);
  didTriggerHold = false;
  holdTimer = setTimeout(() => {
    didTriggerHold = true;
    breatheQuickVoice();
  }, 320);
  holdTimer?.unref?.();
}

export function breatheHoldCancel() {
  clearTimeout(holdTimer);
  holdTimer = null;
}

export function breatheHoldEnd() {
  clearTimeout(holdTimer);
  holdTimer = null;
  if (didTriggerHold) return;
  toggleBreatheSheet();
}

export function breatheClickFallback() {
  // Pointer events already handle touch/mouse; keyboard Enter/Space falls through to click.
  if (didTriggerHold) {
    didTriggerHold = false;
    return;
  }
}

export function breatheQuickVoice() {
  sheetOpen = false;
  switchTab('home');
  renderBreatheDock();
  window.OBB?.app?.triggerNativeSTT?.();
}

export function breatheQuickReceipt() {
  sheetOpen = false;
  renderBreatheDock();
  window.OBB?.app?.captureReceipt?.();
}

export function breatheQuickAsk(question) {
  sheetOpen = false;
  switchTab('home');
  renderBreatheDock();
  window.OBB?.app?.askChip?.(question);
}
