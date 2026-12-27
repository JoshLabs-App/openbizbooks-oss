#!/usr/bin/env node
// 用途：随 npm install (prepare) 自动安装可移植 Git pre-commit 钩子，并在本机外置缓存存在时守护 node_modules 相对软链。

import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// npm install 在零依赖仓库 reify 阶段会移除空的 node_modules 软链；本机存在外置 TEMP 时自动挂回
const externalTempNm = resolve(rootDir, '../TEMP/OpenBizBooks-TEMP/node_modules');
const localNm = join(rootDir, 'node_modules');
if (existsSync(externalTempNm)) {
  let hasEntry = false;
  try {
    lstatSync(localNm);
    hasEntry = true;
  } catch {
    hasEntry = false;
  }
  if (!hasEntry) {
    mkdirSync(externalTempNm, { recursive: true });
    symlinkSync(relative(rootDir, externalTempNm), localNm);
  }
}

if (!existsSync(resolve(rootDir, '.git'))) {
  process.exit(0);
}

const hookRel = execFileSync('git', ['rev-parse', '--git-path', 'hooks/pre-commit'], {
  cwd: rootDir,
  encoding: 'utf8',
}).trim();
const hookPath = resolve(rootDir, hookRel);

mkdirSync(dirname(hookPath), { recursive: true });
writeFileSync(hookPath, '#!/bin/sh\nexec node scripts/pre-commit-fast.mjs\n', 'utf8');
chmodSync(hookPath, 0o755);

console.log(`✅ Git pre-commit hook 已安装: ${hookPath}`);
