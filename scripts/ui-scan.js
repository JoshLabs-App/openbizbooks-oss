// 用途：在 Orca 浏览器里扫描当前页：横向溢出、可见可点元素不足 44pt 的数量与前 8 个、元素超出屏宽。用法：orca eval --expression "$(cat scripts/ui-scan.js)"
(() => {
  const vw = document.documentElement.clientWidth;
  const vis = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && r.bottom > 0 && r.top < innerHeight && !el.closest('[hidden]'); };
  const taps = [...document.querySelectorAll('button,a[href],summary,[role=tab],[role=button],input:not([type=hidden]),select,textarea,[onclick]')].filter(vis);
  const small = taps.filter((el) => { const r = el.getBoundingClientRect(); return (r.height < 44 || r.width < 44) && !el.closest('.jm-wiz-keypad,.mf-keypad'); });
  const over = [...document.querySelectorAll('body *')].filter((el) => vis(el) && el.getBoundingClientRect().right > vw + 1 && !el.closest('.jm-hscroll,.jm-chip-strip,[style*="overflow-x"]')).slice(0, 5);
  const desc = (el) => `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}.${String(el.className).split(' ')[0]}[${Math.round(el.getBoundingClientRect().width)}x${Math.round(el.getBoundingClientRect().height)}]${(el.textContent || '').trim().slice(0, 8)}`;
  return JSON.stringify({ tab: document.body.dataset.activeTab, vw, hOverflow: document.documentElement.scrollWidth - vw, taps: taps.length, small: small.length, smallTop: small.slice(0, 8).map(desc), overflowEls: over.map(desc) });
})()
