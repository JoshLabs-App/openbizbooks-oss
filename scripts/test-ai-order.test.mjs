// 用途：锁住 `npm run test:ai` 的步骤顺序（体检 2026-12-23 M2：干净检出上契约检查排在内核编译之前，必挂）。
//   node --test scripts/test-ai-order.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STEPS } from './test-ai-steps.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const idx = (label) => STEPS.findIndex(([l]) => l === label);

test('M2 门禁顺序：契约检查（读 WASM）必须排在编译 WASM 的步骤之后', () => {
  assert.ok(idx('wasm') >= 0 && idx('contracts') >= 0);
  assert.match(STEPS[idx('wasm')][1], /build-web\.sh/, 'wasm 步骤要负责生成 apps/web/kernel');
  assert.ok(idx('wasm') < idx('contracts'), '干净检出时 apps/web/kernel/obb_core.wasm 要先编出来');
});

test('M2 凡是脚本里读 apps/web/kernel 产物的检查，都不能排在 wasm 步骤之前', () => {
  for (const [label, cmd] of STEPS) {
    const m = cmd.match(/node (scripts\/[\w.-]+\.mjs)/);
    if (!m || label === 'wasm') continue;
    const src = readFileSync(path.join(ROOT, m[1]), 'utf8');
    if (/apps\/web\/kernel\/obb_core\.wasm/.test(src)) assert.ok(idx(label) > idx('wasm'), `${label}（${m[1]}）读 WASM，必须排在 wasm 之后`);
  }
});

test('test-ai.mjs 用的是同一份步骤清单（没有第二份手写顺序）', () => {
  const src = readFileSync(path.join(ROOT, 'scripts/test-ai.mjs'), 'utf8');
  assert.match(src, /from '\.\/test-ai-steps\.mjs'/);
  assert.doesNotMatch(src, /const STEPS = \[/);
});
