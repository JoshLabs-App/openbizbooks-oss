#!/usr/bin/env node
// 用途：将单一色彩总表 apps/web/src/theme-palette.mjs 自动同步或校验对齐至 apps/web/src/tokens.css。

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DARK_THEME_TOKENS, LIGHT_THEME_TOKENS } from '../apps/web/src/theme-palette.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tokensPath = resolve(root, 'apps/web/src/tokens.css');
const tokensSrc = readFileSync(tokensPath, 'utf8');

const darkMarker = '[data-theme="dark"] {';
const darkIdx = tokensSrc.indexOf(darkMarker);
if (darkIdx < 0) {
  console.error('❌ tokens.css 缺少 [data-theme="dark"] 块');
  process.exit(1);
}
const darkEnd = tokensSrc.indexOf('\n}', darkIdx);
if (darkEnd < 0) {
  console.error('❌ tokens.css [data-theme="dark"] 块未闭合');
  process.exit(1);
}

function applyBlock(block, map, blockLabel) {
  let out = block;
  for (const [key, val] of Object.entries(map)) {
    const escaped = key.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
    const re = new RegExp(`(${escaped}\\s*:\\s*)([^;\\n]+)(;)`);
    if (!re.test(out)) {
      throw new Error(`tokens.css (${blockLabel}) 缺少语义变量 ${key}`);
    }
    out = out.replace(re, `$1${val}$3`);
  }
  return out;
}

const lightPart = applyBlock(tokensSrc.slice(0, darkIdx), LIGHT_THEME_TOKENS, ':root');
const darkPart = applyBlock(tokensSrc.slice(darkIdx, darkEnd + 2), DARK_THEME_TOKENS, '[data-theme="dark"]');
const restPart = tokensSrc.slice(darkEnd + 2);
const nextTokens = lightPart + darkPart + restPart;

const checkOnly = process.argv.includes('--check');
if (nextTokens !== tokensSrc) {
  if (checkOnly) {
    console.error('❌ apps/web/src/tokens.css 与唯一色彩总表 apps/web/src/theme-palette.mjs 不同步，请运行 `npm run sync:theme`！');
    process.exit(1);
  }
  writeFileSync(tokensPath, nextTokens, 'utf8');
  console.log(`✅ 已同步 ${Object.keys(LIGHT_THEME_TOKENS).length} 项浅色 + ${Object.keys(DARK_THEME_TOKENS).length} 项深色语义色到 tokens.css`);
} else if (!process.argv.includes('--quiet')) {
  console.log(`✅ 单一色彩总表同步通过（浅色 ${Object.keys(LIGHT_THEME_TOKENS).length} 项 + 深色 ${Object.keys(DARK_THEME_TOKENS).length} 项）`);
}
