// 用途：手势 / 骨架 / 转场 / 品牌色 / 统一弹层与统一表单的回归检查（不依赖真实触摸，检查结构与纯函数）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(WEB, f), 'utf8');

test('手势模块：安装函数与返回动作可导出，且在无弹层的首页不拦截', async () => {
  globalThis.window = globalThis;
  globalThis.document = { querySelector: () => null, querySelectorAll: () => [], body: { dataset: {} }, getElementById: () => null, addEventListener() {} };
  const g = await import('../src/gestures.mjs');
  assert.equal(typeof g.installGestures, 'function');
  assert.equal(typeof g.closeRow, 'function');
  g.closeRow();
  assert.equal(g.edgeBackAction(), false);
});

test('账本流水行带左滑属性（修改 / 删除对应已挂载的动作）', () => {
  const src = read('src/ledger-view.mjs');
  assert.match(src, /data-swipe-id/);
  const wbSrc = read('src/workbench.mjs');
  assert.match(wbSrc, /editStandaloneTx/);
  assert.match(wbSrc, /voidStandaloneTx/);
});

test('骨架屏占位在四个加载位置都有，且样式存在', () => {
  const html = read('app.html');
  assert.ok((html.match(/ui-skel-list/g) || []).length >= 4);
  assert.match(read('src/ui-redesign.css'), /\.ui-skel-/);
});

test('页面转场与减少动效', () => {
  const css = read('src/ui-redesign.css');
  assert.match(css, /ui-slide-fwd/);
  assert.match(css, /prefers-reduced-motion/);
});

test('品牌主色微调已落入令牌（浅色 #0A5E6E / 深色 #4FC3D1）', () => {
  const t = read('src/tokens.css');
  assert.match(t, /#0A5E6E/i);
  assert.match(t, /#4FC3D1/i);
  assert.doesNotMatch(t, /--primary:\s*#0E7660/i);
});

test('弹层只有一套：ui-sheet 内部走 modal()，不再自带遮罩', () => {
  const s = read('src/ui-sheet.mjs');
  assert.match(s, /modal\(/);
  assert.doesNotMatch(s, /ui-sheet-mask/);
});

test('「改一下」与手填共用同一向导表单，保存后回写卡片', () => {
  const c = read('src/direct-entry-cards.mjs');
  assert.match(c, /editStandaloneTx/);
  assert.match(c, /obb:tx-amended/);
  assert.match(read('src/jm-entry-wizard.mjs'), /obb:tx-amended/);
});

test('安卓返回键：网页提供 onNativeBack，首页第一次提示、第二次放行退出', async () => {
  globalThis.window = globalThis;
  const el = () => ({ style: {}, classList: { add() {}, remove() {} }, setAttribute() {}, appendChild() {}, addEventListener() {}, remove() {} });
  globalThis.document = { createElement: el, querySelector: () => null, querySelectorAll: () => [], body: { dataset: { activeTab: 'home' }, appendChild() {} }, getElementById: () => null, addEventListener() {} };
  const g = await import('../src/gestures.mjs');
  globalThis.__obbGestures = false;
  g.installGestures();
  assert.equal(typeof window.OBB.onNativeBack, 'function');
  assert.equal(window.OBB.onNativeBack(), true);
  assert.equal(window.OBB.onNativeBack(), false);
});
