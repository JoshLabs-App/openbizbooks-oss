// 用途：底部弹层的统一入口 openSheet/closeSheet：内部就是全站唯一的弹层原语 modal()（遮罩、滑入、下拉关闭、安全区、返回手势都由它负责），只提供统一的标题栏外观。
import { modal, closeModal } from './wb-state.mjs';
import { haptic } from './haptic.mjs';

const hooks = new Map();
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function openSheet(id, { title = '', bodyHtml = '', onClose = null, showClose = true } = {}) {
  const modalId = `obb-sheet-${id}`;
  hooks.set(id, onClose);
  const el = modal(modalId, `<div class="m-sheet-nav"><span></span><span class="m-nav-title">${esc(title)}</span>${showClose ? `<button type="button" class="m-nav-act is-close" aria-label="关闭" data-sheet-close>✕</button>` : '<span></span>'}</div><div class="ui-sheet-body">${bodyHtml}</div>`, '480px');
  el.querySelector('[data-sheet-close]')?.addEventListener('click', () => closeSheet(id));
  haptic('tap');
  return el.querySelector('.modal-window');
}

export function closeSheet(id) {
  closeModal(`obb-sheet-${id}`);
  const fn = hooks.get(id); hooks.delete(id);
  try { fn?.(); } catch { /* 回调失败不影响关闭 */ }
}

export function isSheetOpen(id) { return Boolean(document.getElementById(`obb-sheet-${id}`)?.classList.contains('active')); }
