// 用途：全站移动端交互底座（底部选择面板 Bottom Sheet Picker 接管原生 <select>、遮罩点按与下滑手势收起抽屉）。

import { $, esc, icons } from './wb-state.mjs';

let activeSelect = null;
let pickerOptions = [];
let pickerQuery = '';
let installed = false;

function resolveSelectTitle(sel) {
  if (!sel) return '请选择';
  const explicit = sel.dataset?.pickerTitle || sel.getAttribute?.('aria-label');
  if (explicit) return explicit.trim();
  const rowCell = sel.closest?.('.m-cell');
  const rowLbl = rowCell?.querySelector?.('.m-cell-label')?.textContent;
  if (rowLbl) return rowLbl.trim();
  const fieldLbl = sel.closest?.('.mf-field')?.querySelector?.('.mf-label')?.textContent;
  if (fieldLbl) return fieldLbl.replace(/\*/g, '').trim();
  const obbField = sel.closest?.('.obb-field');
  if (obbField) {
    const clone = obbField.cloneNode(true);
    clone.querySelectorAll?.('select, input, textarea, .settings-hint').forEach((n) => n.remove());
    const txt = (clone.textContent || '').replace(/[：:*]/g, '').trim();
    if (txt) return txt;
  }
  if (sel.id && typeof document !== 'undefined') {
    const forLbl = document.querySelector?.(`label[for="${sel.id}"]`)?.textContent;
    if (forLbl) return forLbl.replace(/[：:*]/g, '').trim();
  }
  return '请选择';
}

function renderPickerListHtml() {
  const q = pickerQuery.trim().toLowerCase();
  const filtered = pickerOptions.filter((o) => !q || o.label.toLowerCase().includes(q) || o.value.toLowerCase().includes(q));
  if (!filtered.length) {
    return '<div class="obb-picker-empty">没有匹配的选项</div>';
  }
  return filtered.map((o) => `
    <button type="button" class="obb-picker-opt${o.selected ? ' is-selected' : ''}" ${o.disabled ? 'disabled' : ''} role="option" aria-selected="${o.selected}" onclick="window.OBB.app.pickSelectOption(${o.idx})">
      <span class="obb-picker-opt-label">${esc(o.label)}</span>
      <span class="obb-picker-opt-check" aria-hidden="true">${o.selected ? (icons.render('check', 18) || '✓') : ''}</span>
    </button>`).join('');
}

export function openSelectPicker(sel) {
  if (!sel || sel.disabled || typeof document === 'undefined' || !document.createElement) return false;
  const rawOpts = Array.from(sel.options || sel.querySelectorAll?.('option') || []);
  if (!rawOpts.length) return false;
  activeSelect = sel;
  pickerQuery = '';
  const curVal = String(sel.value ?? '');
  pickerOptions = rawOpts.map((opt, idx) => ({
    idx,
    value: String(opt.value ?? ''),
    label: String(opt.textContent ?? opt.label ?? opt.value ?? '').trim(),
    disabled: Boolean(opt.disabled),
    selected: String(opt.value ?? '') === curVal || Boolean(opt.selected && !curVal),
  }));
  if (!pickerOptions.some((o) => o.selected) && pickerOptions[0]) {
    pickerOptions[0].selected = true;
  }

  let el = $('obb-mobile-picker');
  if (!el) {
    el = document.createElement('div');
    el.id = 'obb-mobile-picker';
    el.className = 'modal-overlay obb-picker-overlay';
    document.body.appendChild(el);
  } else if (document.body.lastElementChild !== el) {
    document.body.appendChild(el);
  }
  const title = resolveSelectTitle(sel);
  const showSearch = pickerOptions.length >= 7;
  el.style.zIndex = '960';
  el.innerHTML = `
    <div class="modal-window obb-picker-sheet" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="obb-sheet-header">
        <span class="obb-sheet-title">${esc(title)}</span>
        <button type="button" class="obb-sheet-close" onclick="window.OBB.app.closeSelectPicker()" aria-label="关闭">取消</button>
      </div>
      ${showSearch ? `
        <div class="obb-picker-search-wrap">
          <input type="search" id="obb-picker-search-input" class="obb-picker-search" placeholder="搜索选项…" oninput="window.OBB.app.filterSelectPicker(this.value)" autocomplete="off">
        </div>` : ''}
      <div class="obb-picker-list" id="obb-picker-list" role="listbox">
        ${renderPickerListHtml()}
      </div>
    </div>`;
  el.classList.add('active', 'open');
  el.style.display = 'flex';
  requestAnimationFrame?.(() => {
    const selRow = el.querySelector?.('.obb-picker-opt.is-selected');
    selRow?.scrollIntoView?.({ block: 'nearest' });
  });
  return true;
}

export function openSelectPickerById(id) {
  const el = $(id);
  return el ? openSelectPicker(el) : false;
}

export function filterSelectPicker(q) {
  pickerQuery = String(q ?? '');
  const list = $('obb-picker-list');
  if (list) list.innerHTML = renderPickerListHtml();
}

export function closeSelectPicker() {
  activeSelect = null;
  pickerOptions = [];
  pickerQuery = '';
  const el = $('obb-mobile-picker');
  if (el) {
    el.classList.remove('active', 'open');
    el.style.display = 'none';
  }
}

export function pickSelectOption(idx) {
  const sel = activeSelect;
  const hit = pickerOptions.find((o) => o.idx === Number(idx));
  if (!sel || !hit || hit.disabled) {
    closeSelectPicker();
    return;
  }
  const rawOpts = Array.from(sel.options || sel.querySelectorAll?.('option') || []);
  rawOpts.forEach((o, i) => { o.selected = i === hit.idx; });
  sel.selectedIndex = hit.idx;
  sel.value = hit.value;
  if (sel.id && typeof document !== 'undefined') {
    const mirror = document.querySelector?.(`[data-select-mirror="${sel.id}"]`);
    if (mirror) mirror.textContent = hit.label;
  }
  closeSelectPicker();
  if (typeof Event === 'function' && typeof sel.dispatchEvent === 'function') {
    sel.dispatchEvent(new Event('input', { bubbles: true }));
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  } else if (typeof sel.onchange === 'function') {
    sel.onchange({ target: sel });
  }
}

function dismissOverlayElement(overlay) {
  if (!overlay || !overlay.id) return;
  if (overlay.id === 'obb-mobile-picker') { closeSelectPicker(); return; }
  if (overlay.id === 'obb-setup') return;
  if (overlay.id === 'edit-popover-overlay') { window.OBB?.app?.closeEditPopover?.(); return; }
  if (overlay.id === 'wb-manifest-drawer') { window.OBB?.app?.closeManifestDrawer?.(); return; }
  if (overlay.id === 'obb-manual') { window.OBB?.manual?.close?.(); return; }
  window.OBB?.app?.closeModal?.(overlay.id);
}

export function installMobileUi() {
  if (installed || typeof document === 'undefined' || !document.addEventListener) return;
  installed = true;

  const interceptSelect = (e) => {
    const sel = e.target?.closest?.('select');
    if (!sel || sel.disabled || sel.multiple || Number(sel.size || 0) > 1 || sel.dataset?.nativeSelect === '1') return;
    if (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    e.stopPropagation();
    openSelectPicker(sel);
  };

  document.addEventListener('mousedown', interceptSelect, true);
  document.addEventListener('click', interceptSelect, true);
  document.addEventListener('keydown', interceptSelect, true);

  // 点击底部抽屉半透明遮罩层（Scrim）直接收起面板
  document.addEventListener('click', (e) => {
    const target = e.target;
    if (!target?.classList?.contains?.('modal-overlay')) return;
    dismissOverlayElement(target);
  });

  // 顶部拖拽条 / 面板顶栏向下轻扫手势关闭（iOS / Android 原生 Bottom Sheet 手感）
  let dragSheet = null;
  let dragOverlay = null;
  let startY = 0;
  let startX = 0;
  let currentDy = 0;

  document.addEventListener('touchstart', (e) => {
    if (e.touches?.length !== 1) return;
    const win = e.target?.closest?.('.modal-window');
    if (!win) return;
    const overlay = win.closest?.('.modal-overlay');
    if (!overlay || overlay.id === 'obb-setup') return;
    const rect = win.getBoundingClientRect();
    const touchY = e.touches[0].clientY;
    const inHeaderZone = (touchY - rect.top) <= 64;
    if (!inHeaderZone && win.scrollTop > 2) return;
    if (e.target?.closest?.('input, textarea, select')) return;
    dragSheet = win;
    dragOverlay = overlay;
    startY = touchY;
    startX = e.touches[0].clientX;
    currentDy = 0;
  }, { passive: true });

  document.addEventListener('touchmove', (e) => {
    if (!dragSheet || e.touches?.length !== 1) return;
    const dy = e.touches[0].clientY - startY;
    const dx = Math.abs(e.touches[0].clientX - startX);
    if (dy <= 0 || dx > dy) {
      if (dragSheet.scrollTop > 2) { dragSheet = null; dragOverlay = null; }
      return;
    }
    if (dragSheet.scrollTop <= 0 && dy > 6) {
      currentDy = dy;
      dragSheet.style.transition = 'none';
      dragSheet.style.transform = `translateY(${Math.min(dy, 260)}px)`;
    }
  }, { passive: true });

  const finishDrag = () => {
    if (!dragSheet) return;
    const win = dragSheet;
    const ov = dragOverlay;
    const dy = currentDy;
    dragSheet = null;
    dragOverlay = null;
    currentDy = 0;
    win.style.transition = '';
    win.style.transform = '';
    if (dy > 72 && ov) dismissOverlayElement(ov);
  };

  document.addEventListener('touchend', finishDrag, { passive: true });
  document.addEventListener('touchcancel', finishDrag, { passive: true });

  // ModulePager 三栏左右滑动切换（记账：总览↔明细↔分类；发票：项目↔发票↔客户；工资：员工↔工资↔T4）
  let swipeFrame = null;
  let swipeTabs = null;
  let swipeIdx = -1;
  let swipeStartX = 0;
  let swipeStartY = 0;
  let swipeStartAt = 0;
  let swipeDx = 0;
  let swipeLocked = null; // 'h' | 'v' | null

  const getActivePagerTabs = (frame) => {
    const pane = frame?.closest?.('#pane-ledger, #pane-invoices, #pane-payroll');
    if (!pane) return null;
    const btns = [...pane.querySelectorAll('.jm-mod-pager .jm-mod-tab, .mf-tabs .seg-btn')];
    return btns.length >= 2 ? btns : null;
  };

  document.addEventListener('touchstart', (e) => {
    if (e.touches?.length !== 1) return;
    if (document.querySelector('.modal-overlay.active')) return;
    const frame = e.target?.closest?.('.jm-page-frame');
    if (!frame) return;
    if (e.target?.closest?.('.jm-period-strip, .jm-hscroll, .jm-chip-strip, [data-swipe-id], input, textarea, select')) return;
    const tabs = getActivePagerTabs(frame);
    if (!tabs) return;
    const idx = tabs.findIndex((b) => b.classList.contains('active'));
    if (idx < 0) return;
    swipeFrame = frame;
    swipeTabs = tabs;
    swipeIdx = idx;
    swipeStartX = e.touches[0].clientX;
    swipeStartY = e.touches[0].clientY;
    swipeStartAt = Date.now();
    swipeDx = 0;
    swipeLocked = null;
  }, { passive: true });

  document.addEventListener('touchmove', (e) => {
    if (!swipeFrame || e.touches?.length !== 1) return;
    const dx = e.touches[0].clientX - swipeStartX;
    const dy = e.touches[0].clientY - swipeStartY;
    if (swipeLocked === null) {
      if (Math.abs(dx) < 12 && Math.abs(dy) < 12) return;
      swipeLocked = Math.abs(dx) > Math.abs(dy) * 1.35 ? 'h' : 'v';
    }
    if (swipeLocked !== 'h') return;
    swipeDx = dx;
    const targetIdx = dx < 0 ? swipeIdx + 1 : swipeIdx - 1;
    const hasTarget = targetIdx >= 0 && targetIdx < swipeTabs.length;
    const damp = hasTarget ? 0.26 : 0.08;
    const shift = Math.max(-44, Math.min(44, dx * damp));
    swipeFrame.style.transition = 'none';
    swipeFrame.style.transform = `translateX(${shift.toFixed(1)}px)`;
  }, { passive: true });

  const finishPagerSwipe = () => {
    if (!swipeFrame) return;
    const frame = swipeFrame;
    const tabs = swipeTabs;
    const idx = swipeIdx;
    const dx = swipeDx;
    const dt = Date.now() - swipeStartAt;
    const locked = swipeLocked;
    swipeFrame = null;
    swipeTabs = null;
    swipeIdx = -1;
    swipeDx = 0;
    swipeLocked = null;

    frame.style.transition = 'transform 160ms ease-out';
    frame.style.transform = '';
    setTimeout(() => { frame.style.transition = ''; }, 180);

    if (locked !== 'h') return;
    const triggered = Math.abs(dx) >= 48 || (Math.abs(dx) >= 30 && dt < 220);
    if (!triggered) return;
    const nextIdx = dx < 0 ? idx + 1 : idx - 1;
    if (nextIdx >= 0 && nextIdx < tabs.length) {
      tabs[nextIdx].click();
    }
  };

  document.addEventListener('touchend', finishPagerSwipe, { passive: true });
  document.addEventListener('touchcancel', finishPagerSwipe, { passive: true });
}
