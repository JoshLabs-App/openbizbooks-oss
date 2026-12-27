#!/usr/bin/env node
// 用途：全站单一色彩总表与业务层零硬编码色值门禁（拦截裸写 #hex/rgb/hsl 与 var(--x,#...) 兜底，冻结存量水位线只减不增）。

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const t0 = performance.now();
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const budgetPath = resolve(root, 'scripts/legacy-color-budgets.json');
const scanRoots = ['apps/web', 'modules'];

// 显式白名单：唯一色彩真源（theme-palette.mjs / tokens.css）与独立离线白纸打印单据模板（jm-print-docs.mjs、jm-print-ca-statement.mjs）
const EXEMPT_PATH_RE = /(?:^|\/)(?:assets|kernel|test)\/|\.(?:test|spec)\.|(?:^|\/)tokens\.css$|(?:^|\/)theme-palette\.mjs$|(?:^|\/)jm-print-(?:docs|ca-statement)\.mjs$/i;

const COLOR_RE = /#[0-9a-fA-F]{3,8}\b|\brgba?\s*\([^)\n]+\)|\bhsla?\s*\([^)\n]+\)/g;

// 1. 先校验单一色彩总表 theme-palette.mjs 与 tokens.css 是否 100% 同步无漂移
const syncRes = spawnSync(process.execPath, [resolve(root, 'scripts/sync-theme-tokens.mjs'), '--check', '--quiet'], {
  cwd: root,
  encoding: 'utf8',
});
if ((syncRes.status ?? 1) !== 0) {
  console.error((syncRes.stderr || syncRes.stdout || 'theme-palette.mjs sync check failed').trim());
  process.exit(1);
}

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (['node_modules', 'target', 'dist', '.git', 'assets', 'kernel', 'test'].includes(name)) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (/\.(css|mjs|js|html)$/.test(name) || name === 'views.json') out.push(full);
  }
  return out;
}

function stripComments(src, ext) {
  if (ext === '.html') return src.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
  let out = src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  if (ext !== '.css' && ext !== '.json') {
    out = out.replace(/(^|[^:])\/\/.*$/gm, '$1');
  }
  return out;
}

function countWildColors(filePath) {
  const ext = filePath.slice(filePath.lastIndexOf('.'));
  const clean = stripComments(readFileSync(filePath, 'utf8'), ext);
  let count = 0;
  for (const rawLine of clean.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const matches = line.match(COLOR_RE);
    if (matches) count += matches.length;
  }
  return count;
}

const files = scanRoots.flatMap((r) => walk(resolve(root, r))).sort();
const counts = {};
let scanned = 0;

for (const abs of files) {
  const rel = relative(root, abs).replaceAll('\\', '/');
  if (EXEMPT_PATH_RE.test(rel)) continue;
  scanned += 1;
  const n = countWildColors(abs);
  if (n > 0) counts[rel] = n;
}

if (process.argv.includes('--update-budgets')) {
  const sorted = Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(budgetPath, JSON.stringify(sorted, null, 2) + '\n', 'utf8');
  const total = Object.values(sorted).reduce((a, b) => a + b, 0);
  console.log(`✅ 已更新存量野生色值冻结水位线: ${Object.keys(sorted).length} 个文件，共 ${total} 处`);
  process.exit(0);
}

const budgets = existsSync(budgetPath) ? JSON.parse(readFileSync(budgetPath, 'utf8')) : {};
const violations = [];
const tightened = [];

for (const [rel, n] of Object.entries(counts)) {
  const max = budgets[rel] ?? 0;
  if (n > max) {
    violations.push(
      max === 0
        ? `  - [禁止新增野生色值] ${rel} 含 ${n} 处硬编码色值（#hex/rgb/hsl），请改用 var(--*) 或在 apps/web/src/theme-palette.mjs 登记`
        : `  - [存量色值反弹] ${rel} 含 ${n} 处 > 冻结上限 ${max} 处（只许收编减少，严禁新增野生色值）`,
    );
  } else if (n < max) {
    tightened.push(`${rel}: ${max}→${n}`);
  }
}

for (const [rel, max] of Object.entries(budgets)) {
  if (!(rel in counts) && max > 0) {
    tightened.push(`${rel}: ${max}→0`);
  }
}

if (violations.length > 0) {
  console.error('❌ 业务层零野生色值门禁未通过：\n' + violations.join('\n'));
  process.exit(1);
}

const ms = (performance.now() - t0).toFixed(1);
const legacyCount = Object.keys(counts).length;
const legacyTotal = Object.values(counts).reduce((a, b) => a + b, 0);
const bonus = tightened.length ? ` · 本次收编减少 ${tightened.length} 个文件` : '';
console.log(`✅ 业务层零野生色值门禁通过（扫描 ${scanned} 个业务文件 · 存量冻结 ${legacyCount} 文件/${legacyTotal} 处${bonus}，耗时 ${ms}ms）`);
