// 用途：手机手势三件套：流水行左滑（修改 / 删除）、首页与账本下拉刷新同步、屏幕左边缘右滑返回。弹层下拉关闭另见 mobile-ui.mjs / ui-sheet.mjs。
import { toast } from './wb-state.mjs';
import { haptic } from './haptic.mjs';
import { installFeel } from './ui-feel.mjs';

const ACTION_W = 144;
const isTouch = (e) => e.pointerType === 'touch' || e.pointerType === 'pen';
const app = () => window.OBB?.app;

/* ---------- 1. 行左滑 ---------- */
let openRow = null;

function ensureActions(row) {
  if (row.querySelector(':scope > .ui-swipe-content')) return row.querySelector(':scope > .ui-swipe-content');
  const content = document.createElement('div');
  content.className = 'ui-swipe-content';
  while (row.firstChild) content.appendChild(row.firstChild);
  const acts = document.createElement('div');
  acts.className = 'ui-swipe-actions';
  const id = row.dataset.swipeId;
  const mk = (cls, label, fn) => { const b = document.createElement('button'); b.type = 'button'; b.className = `ui-swipe-btn ${cls}`; b.textContent = label; b.addEventListener('click', (ev) => { ev.stopPropagation(); closeRow(); haptic('select'); app()?.[fn]?.(id); }); acts.appendChild(b); };
  if (row.dataset.swipeEdit) mk('is-edit', '修改', row.dataset.swipeEdit);
  if (row.dataset.swipeDel) mk('is-del', '删除', row.dataset.swipeDel);
  row.appendChild(acts); row.appendChild(content);
  row.classList.add('ui-swipe-row');
  return content;
}
function setX(content, x, anim) { content.style.transition = anim ? 'transform var(--dur-base) var(--ease-out)' : 'none'; content.style.transform = x ? `translateX(${x}px)` : ''; }
export function closeRow() { if (openRow) { const c = openRow.querySelector(':scope > .ui-swipe-content'); if (c) setX(c, 0, true); openRow = null; } }

function installRowSwipe() {
  let row = null; let content = null; let sx = 0; let sy = 0; let base = 0; let dx = 0; let claimed = false; let pid = null;
  document.addEventListener('pointerdown', (e) => {
    if (!isTouch(e)) return;
    const r = e.target.closest?.('[data-swipe-id]');
    if (openRow && openRow !== r) closeRow();
    if (!r || e.target.closest('button,a,input,select')) { row = null; return; }
    row = r; sx = e.clientX; sy = e.clientY; claimed = false; pid = e.pointerId; dx = 0;
    content = row.querySelector(':scope > .ui-swipe-content'); base = openRow === row ? -ACTION_W : 0;
  });
  document.addEventListener('pointermove', (e) => {
    if (!row || e.pointerId !== pid) return;
    const mx = e.clientX - sx; const my = e.clientY - sy;
    if (!claimed) {
      if (Math.abs(mx) > 10 && Math.abs(mx) > Math.abs(my) * 1.5) { claimed = true; content = ensureActions(row); row.setPointerCapture?.(pid); } else return;
    }
    dx = Math.min(0, Math.max(-ACTION_W - 24, base + mx));
    setX(content, dx, false);
  });
  const end = (e) => {
    if (!row || (e && e.pointerId !== pid)) return;
    if (claimed) {
      const open = dx < -ACTION_W / 2;
      setX(content, open ? -ACTION_W : 0, true);
      openRow = open ? row : null; if (open) haptic('tap');
      const swallow = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
      row.addEventListener('click', swallow, { capture: true, once: true });
      setTimeout(() => row?.removeEventListener('click', swallow, { capture: true }), 0);
    }
    row = null; content = null;
  };
  document.addEventListener('pointerup', end); document.addEventListener('pointercancel', end);
  document.addEventListener('scroll', () => closeRow(), { passive: true });
}

/* ---------- 2. 下拉刷新（首页 / 账本，页面在顶部时） ---------- */
function installPullToRefresh() {
  let sy = 0; let dy = 0; let active = false; let ind = null; let pid = null;
  const pane = () => ['home', 'ledger'].includes(document.body?.dataset?.activeTab);
  const indicator = () => { if (!ind) { ind = document.createElement('div'); ind.className = 'ui-ptr'; ind.setAttribute('aria-hidden', 'true'); ind.innerHTML = '<span class="ui-ptr-dot"></span>'; document.body.appendChild(ind); } return ind; };
  document.addEventListener('pointerdown', (e) => {
    if (!isTouch(e) || !pane() || window.scrollY > 0 || document.querySelector('.modal-overlay.active') || e.target.closest('input,textarea,select,[data-swipe-id]')) return;
    sy = e.clientY; dy = 0; active = true; pid = e.pointerId;
  });
  document.addEventListener('pointermove', (e) => {
    if (!active || e.pointerId !== pid) return;
    dy = e.clientY - sy;
    if (dy <= 8) { if (ind) ind.style.opacity = '0'; return; }
    const el = indicator(); const p = Math.min(1, dy / 90);
    el.style.opacity = String(p); el.style.transform = `translate(-50%, ${Math.min(dy, 90) * 0.6}px) rotate(${p * 270}deg)`; el.classList.toggle('is-ready', p >= 1);
  });
  const end = (e) => {
    if (!active || (e && e.pointerId !== pid)) return;
    active = false;
    if (ind) {
      if (dy >= 90) { haptic('success'); ind.classList.add('is-spin'); Promise.resolve(app()?.syncNow?.({ manual: true })).catch(() => {}).finally(() => setTimeout(() => { ind.classList.remove('is-spin', 'is-ready'); ind.style.opacity = '0'; }, 500)); }
      else { ind.style.opacity = '0'; }
    }
  };
  document.addEventListener('pointerup', end); document.addEventListener('pointercancel', end);
}

/* ---------- 3. 左边缘右滑返回：先关最上层弹层，再退回上一页 ---------- */
export function edgeBackAction() {
  const overlays = [...document.querySelectorAll('.modal-overlay.active')].sort((a, b) => Number(b.style.zIndex || 0) - Number(a.style.zIndex || 0));
  if (overlays.length) { const o = overlays[0]; if (o.id === 'obb-setup') return false; app()?.closeModal?.(o.id); return true; }
  const tab = document.body?.dataset?.activeTab || 'home';
  if (tab === 'toolbox' || tab === 'overview') { app()?.goBackMainTab?.(); return true; }
  if (tab !== 'home') { app()?.switchTab?.('home'); return true; }
  return false;
}
function installEdgeBack() {
  let sx = 0; let sy = 0; let active = false; let pid = null;
  document.addEventListener('pointerdown', (e) => { if (isTouch(e) && e.clientX <= 20) { sx = e.clientX; sy = e.clientY; active = true; pid = e.pointerId; } });
  const end = (e) => {
    if (!active || e.pointerId !== pid) return; active = false;
    const dx = e.clientX - sx; const dy = Math.abs(e.clientY - sy);
    if (e.type === 'pointerup' && dx > 80 && dx > dy * 1.5 && edgeBackAction()) haptic('tap');
  };
  document.addEventListener('pointerup', end); document.addEventListener('pointercancel', end);
}

/* ---------- 4. 安卓返回键：原生壳先问网页「这次返回你要不要接」，接了就不退出；首页连按两次才退出 ---------- */
function installBackKey() {
  let armedUntil = 0;
  window.OBB = window.OBB || {};
  window.OBB.onNativeBack = () => {
    if (edgeBackAction()) { haptic('tap'); return true; }
    if (Date.now() < armedUntil) return false; // 第二次：交还原生壳，退出应用
    armedUntil = Date.now() + 2500;
    toast('再按一次返回键退出', 'info');
    return true;
  };
}

export function installGestures() {
  if (globalThis.__obbGestures) return; globalThis.__obbGestures = true;
  installRowSwipe(); installPullToRefresh(); installEdgeBack(); installBackKey(); installFeel();
}
