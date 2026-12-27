// 用途：手感层（与业务无关）：悬浮按钮随滚动让开、全站统一的触感反馈（芯片 / 分段 / 确认）。只在 installGestures 里装一次。
import { haptic } from './haptic.mjs';
import { mountAiCardPreview } from './ui-ai-cards.mjs';
import { installOwnerCards, mountOwnerPreview } from './ui-ai-owner.mjs';

const FAB_SEL = '.jm-fab, .jm-ledger-fabs';
const SELECT_SEL = '.jm-chip, .jm-mod-tab, .seg-btn, .muse-seg-btn, .ui-seg button, .jm-seg-opt';
const SUCCESS_SEL = '.btn-approve';

const last = new WeakMap();
let away = false;

function setAway(on) {
  if (on === away) return;
  away = on;
  document.querySelectorAll(FAB_SEL).forEach((el) => el.classList.toggle('is-away', on));
}

// 往下滑超过一小段就让开，往上滑或回到顶部就回来（滚动事件不冒泡，用捕获阶段统一接）
function onScroll(e) {
  const t = e.target === document ? document.scrollingElement : e.target;
  if (!t || typeof t.scrollTop !== 'number') return;
  const prev = last.get(t) ?? 0;
  const dy = t.scrollTop - prev;
  if (t.scrollTop <= 8) setAway(false);
  else if (dy > 6) setAway(true);
  else if (dy < -6) setAway(false);
  last.set(t, t.scrollTop);
}

export function installFeel() {
  if (typeof document === 'undefined' || !document.documentElement?.dataset || !document.body || document.documentElement.dataset.obbFeel) return;
  document.documentElement.dataset.obbFeel = '1';
  setTimeout(mountAiCardPreview, 600);
  setTimeout(mountOwnerPreview, 650);
  installOwnerCards();
  document.addEventListener('scroll', onScroll, { capture: true, passive: true });
  // 切换页签时悬浮按钮一律回到原位
  if (typeof MutationObserver !== 'undefined') new MutationObserver(() => setAway(false)).observe(document.body, { attributes: true, attributeFilter: ['data-active-tab'] });
  document.addEventListener('click', (e) => {
    const el = e.target?.closest?.(`${SUCCESS_SEL}, ${SELECT_SEL}, ${FAB_SEL}`);
    if (!el || el.disabled) return;
    haptic(el.matches(SUCCESS_SEL) ? 'success' : el.matches(FAB_SEL) ? 'tap' : 'select');
  }, true);
}
