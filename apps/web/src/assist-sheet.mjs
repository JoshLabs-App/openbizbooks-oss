// 用途：底栏正中「交给 Bibi」入口：轻点弹出「拍 / 说 / 转发 / 打字 / 手动记」，长按直接语音；取代左下角悬浮头像。
import { icons, switchTab } from './wb-state.mjs';
import { openSheet, closeSheet } from './ui-sheet.mjs';
import { haptic } from './haptic.mjs';

const ID = 'assist';
let holdTimer = null;
let held = false;

const TILES = [
  { key: 'camera', icon: 'camera', title: '拍小票', sub: '拍一张，我来识别' },
  { key: 'voice', icon: 'mic', title: '说一句', sub: '「今天加油 60」' },
  { key: 'file', icon: 'muse-mail', title: '转发 / 选文件', sub: '账单、发票、截图' },
  { key: 'ask', icon: 'sparkles', title: '问点什么', sub: '「这个月赚钱了吗」' },
];

export function openAssist() {
  const tiles = TILES.map((t) => `<button type="button" class="ui-assist-tile ui-pressable" data-assist="${t.key}">
      <span class="ui-assist-ic">${icons.render(t.icon, 22)}</span>
      <span class="ui-assist-t">${t.title}</span><span class="ui-assist-s">${t.sub}</span></button>`).join('');
  const sheet = openSheet(ID, {
    title: '交给 Bibi',
    bodyHtml: `<p class="ui-assist-lead">你只管拍、说、转发，剩下的我来整理，记账前会先让你确认。</p>
      <div class="ui-assist-grid">${tiles}</div>
      <button type="button" class="ui-cell ui-assist-manual" data-assist="manual"><span class="ui-cell-main"><span class="ui-cell-title">自己手动记一笔</span><span class="ui-cell-sub">计算器键盘，含税自动拆分</span></span><span class="ui-cell-end">${icons.render('chevron-right', 16)}</span></button>
      <button type="button" class="ui-cell ui-assist-manual" data-assist="call"><span class="ui-cell-main"><span class="ui-cell-title">免提对讲</span><span class="ui-cell-sub">边说边记，说「没了」结束</span></span><span class="ui-cell-end">${icons.render('chevron-right', 16)}</span></button>`,
  });
  sheet.addEventListener('click', (e) => {
    const b = e.target.closest('[data-assist]');
    if (!b) return;
    const k = b.dataset.assist;
    closeSheet(ID);
    haptic('select');
    const app = window.OBB?.app;
    if (k === 'camera') app?.captureReceipt?.({ source: 'camera' });
    else if (k === 'file') app?.captureReceipt?.({ source: 'any' });
    else if (k === 'voice') { switchTab('home'); app?.triggerNativeSTT?.(); }
    else if (k === 'ask') { switchTab('home'); setTimeout(() => document.getElementById('wb-command-input')?.focus(), 60); }
    else if (k === 'call') { switchTab('home'); app?.toggleHandsFreeCall?.(); }
    else if (k === 'manual') window.OBB?.manual?.open?.('expense');
  });
}

/** 中间按钮：轻点开菜单，长按 0.32 秒直接语音。 */
export function wireAssistButton() {
  const btn = document.getElementById('nav-tab-assist');
  if (!btn || btn.dataset.wired) return;
  btn.dataset.wired = '1';
  btn.addEventListener('pointerdown', () => {
    held = false; clearTimeout(holdTimer);
    holdTimer = setTimeout(() => { held = true; haptic('success'); switchTab('home'); window.OBB?.app?.triggerNativeSTT?.(); }, 320);
  });
  const cancel = () => clearTimeout(holdTimer);
  btn.addEventListener('pointerup', cancel); btn.addEventListener('pointercancel', cancel); btn.addEventListener('pointerleave', cancel);
  btn.addEventListener('click', () => { if (held) { held = false; return; } openAssist(); });
}
