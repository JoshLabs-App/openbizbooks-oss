#!/usr/bin/env node
// 用途：Git pre-commit 秒级钩子，自动刷新并暂存 docs/CODE_MAP.md 与 docs/CODEMAP.md，校验单一色彩门禁并对暂存 JS/MJS 做语法速检。

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const t0 = performance.now();
const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const stagedRaw = execFileSync(
  'git',
  ['diff', '--cached', '--name-only', '--diff-filter=ACMR'],
  { cwd: rootDir, encoding: 'utf8' },
);
const stagedFiles = stagedRaw
  .split(/\r?\n/)
  .map((s) => s.trim())
  .filter(Boolean);

if (stagedFiles.length === 0) {
  process.exit(0);
}

// 1. 单一色彩总表同步与业务层零硬编码色值门禁（~15ms）
const colorRes = spawnSync(process.execPath, [resolve(rootDir, 'scripts/check-hardcoded-colors.mjs')], {
  cwd: rootDir,
  stdio: 'inherit',
});
if ((colorRes.status ?? 1) !== 0) {
  process.exit(colorRes.status ?? 1);
}

// 1.5 模块边界 + 单文件 ≤800 行门禁（docs/OWNERSHIP.md）
const bRes = spawnSync(process.execPath, [resolve(rootDir, 'scripts/check-boundaries.mjs')], { cwd: rootDir, stdio: 'inherit' });
if ((bRes.status ?? 1) !== 0) {
  process.exit(bRes.status ?? 1);
}

// 2. 自动刷新代码导航地图（毫秒级），保证与本次提交源码 100% 同步对齐
const mapRes = spawnSync(process.execPath, [resolve(rootDir, 'scripts/codemap.mjs')], {
  cwd: rootDir,
  stdio: 'inherit',
});
if ((mapRes.status ?? 1) !== 0) {
  process.exit(mapRes.status ?? 1);
}
for (const mapRel of ['docs/CODE_MAP.md', 'docs/CODEMAP.md']) {
  if (existsSync(resolve(rootDir, mapRel))) {
    execFileSync('git', ['add', '--', mapRel], { cwd: rootDir });
  }
}

// 3. 暂存 JS/MJS 秒级语法速检（node --check）
const jsFiles = stagedFiles.filter(
  (rel) => /\.(js|mjs)$/.test(rel) && existsSync(resolve(rootDir, rel)),
);

const syntaxErrors = [];
for (const rel of jsFiles) {
  const chk = spawnSync(process.execPath, ['--check', resolve(rootDir, rel)], {
    cwd: rootDir,
    encoding: 'utf8',
  });
  if ((chk.status ?? 1) !== 0) {
    syntaxErrors.push(`${rel} - ${(chk.stderr || chk.stdout || 'JS syntax error').trim()}`);
  }
}

if (syntaxErrors.length > 0) {
  console.error('❌ [pre-commit] 暂存文件存在语法错误，已拦截提交：');
  for (const msg of syntaxErrors) {
    console.error(`  ${msg}`);
  }
  process.exit(1);
}

const elapsedMs = Math.round(performance.now() - t0);
console.log(
  `✅ [pre-commit] 色彩门禁、代码地图对齐与语法校验通过 (暂存 ${stagedFiles.length} 个文件，JS/MJS ${jsFiles.length} 个，耗时 ${elapsedMs}ms)`,
);
