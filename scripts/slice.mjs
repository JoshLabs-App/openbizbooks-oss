#!/usr/bin/env node
// 用途：按函数或类型名一键切出完整源码定义（带起止行号）与全仓全部调用位置，省去 AI 猜行号多次读取。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { printCapabilityIndex, runGraphSlice } from './slice-graph.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CODE_ROOTS = [
  'crates/obb-core/src', 'crates/obb-core/js', 'apps/web/src',
  'workers/obb-cloud/src', 'apps/ios/OpenBizBooks', 'apps/android/app/src/main/java',
];
const REF_EXTRA = ['apps/web/app.html'];
const SKIP_DIRS = new Set(['vendor', 'target', 'node_modules', 'kernel', 'dist', 'build']);
const CODE_EXTS = new Set(['.rs', '.js', '.mjs', '.ts', '.swift', '.kt', '.java']);
const MAX_DEF_LINES = 120;
const SHOW_DEF_LINES = 100;
const MAX_REFS = 40;

function walk(rel) {
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full)) return [];
  if (fs.statSync(full).isFile()) return CODE_EXTS.has(path.extname(rel)) ? [rel] : [];
  const out = [];
  for (const ent of fs.readdirSync(full, { withFileTypes: true })) {
    if (!SKIP_DIRS.has(ent.name)) out.push(...walk(path.posix.join(rel, ent.name)));
  }
  return out.sort();
}

function buildDefRegex(ext, sym) {
  const s = sym.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (ext === '.rs') {
    return new RegExp(`^\\s*(?:pub(?:\\([^)]*\\))?\\s+)?(?:async\\s+)?(?:unsafe\\s+)?(?:const\\s+)?(?:extern\\s+"[^"]*"\\s+)?(fn|struct|enum|const)\\s+${s}\\b`);
  }
  if (ext === '.js' || ext === '.mjs' || ext === '.ts') {
    return new RegExp(`^\\s*(?:export\\s+(?:default\\s+)?)?(?:async\\s+)?(function\\*?|class|const)\\s+${s}\\b`);
  }
  return new RegExp(`^\\s*(?:@[A-Za-z_][A-Za-z0-9_]*(?:\\([^)]*\\))?\\s+)*(?:(?:public|private|internal|fileprivate|open|override|static|final|suspend|inline|mutating)\\s+)*(class|struct|enum|func|fun)\\s+${s}\\b`);
}

function findDefEnd(lines, startIdx, isConst, ext) {
  const isRust = ext === '.rs';
  let brace = 0, paren = 0, seenTopBrace = false, inBlock = false, rawHashes = -1, quote = '', inTick = false;
  const tplStack = [];

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i];
    for (let j = 0; j < line.length; j++) {
      const ch = line[j], next = line[j + 1];
      if (inBlock) {
        if (ch === '*' && next === '/') { inBlock = false; j++; }
        continue;
      }
      if (rawHashes >= 0) {
        if (ch === '"' && line.slice(j + 1, j + 1 + rawHashes) === '#'.repeat(rawHashes)) { j += rawHashes; rawHashes = -1; }
        continue;
      }
      if (quote) {
        if (ch === '\\') { j++; continue; }
        if (ch === quote) quote = '';
        continue;
      }
      if (inTick) {
        if (ch === '\\') { j++; continue; }
        if (ch === '`') { inTick = false; continue; }
        if (ch === '$' && next === '{') { tplStack.push(brace); brace++; j++; inTick = false; }
        continue;
      }
      if (ch === '/' && next === '/') break;
      if (ch === '/' && next === '*') { inBlock = true; j++; continue; }
      if (isRust && ch === 'r' && (next === '"' || next === '#')) {
        const m = line.slice(j).match(/^r(#*)"/);
        if (m) { rawHashes = m[1].length; j += m[0].length - 1; continue; }
      }
      if (ch === '"') { quote = '"'; continue; }
      if (ch === "'") {
        if (isRust) {
          const cm = line.slice(j).match(/^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F]+\}|.)|[^'\\])'/);
          if (cm) j += cm[0].length - 1;
        } else quote = "'";
        continue;
      }
      if (!isRust && ch === '`') { inTick = true; continue; }
      if (ch === '(' || ch === '[') paren++;
      else if (ch === ')' || ch === ']') { if (paren > 0) paren--; }
      else if (ch === '{') {
        if (paren === 0 && brace === 0) seenTopBrace = true;
        brace++;
      } else if (ch === '}') {
        if (brace > 0) brace--;
        if (tplStack.length && brace === tplStack[tplStack.length - 1]) { tplStack.pop(); inTick = true; continue; }
        if (seenTopBrace && brace === 0) return i;
      } else if (ch === ';' && !seenTopBrace && brace === 0 && paren === 0) {
        return i;
      }
    }
    if (!isRust && quote) quote = '';
    if (isConst && !seenTopBrace && brace === 0 && paren === 0 && !line.replace(/\/\/.*$/, '').trimEnd().endsWith('=')) {
      return i;
    }
  }
  return startIdx;
}

function sliceSymbol(sym, codeFiles, refFiles, cache) {
  const wordRe = new RegExp(`\\b${sym.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
  const defs = [], defLineKeys = new Set();

  for (const rel of codeFiles) {
    const lines = cache.get(rel), ext = path.extname(rel), defRe = buildDefRegex(ext, sym);
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(defRe);
      if (!m) continue;
      const endIdx = findDefEnd(lines, i, m[1] === 'const', ext);
      defs.push({ rel, startLine: i + 1, endLine: endIdx + 1, lines: lines.slice(i, endIdx + 1) });
      defLineKeys.add(`${rel}:${i + 1}`);
      i = endIdx;
    }
  }
  const refs = [];
  for (const rel of refFiles) {
    const lines = cache.get(rel);
    for (let i = 0; i < lines.length; i++) {
      if (!defLineKeys.has(`${rel}:${i + 1}`) && wordRe.test(lines[i])) {
        refs.push({ rel, line: i + 1, text: lines[i].trim() });
      }
    }
  }
  return { defs, refs };
}

function printResult(sym, { defs, refs }, showHeader) {
  if (showHeader) console.log(`=== SYMBOL ${sym} ===`);
  for (const d of defs) {
    console.log(`=== DEF ${d.rel}:${d.startLine}-${d.endLine} ===`);
    const truncated = d.lines.length > MAX_DEF_LINES;
    const shown = truncated ? d.lines.slice(0, SHOW_DEF_LINES) : d.lines;
    const w = String(d.endLine).length;
    shown.forEach((line, idx) => console.log(`${String(d.startLine + idx).padStart(w)}: ${line}`));
    if (truncated) {
      console.log(`... (已省略剩余 ${d.lines.length - SHOW_DEF_LINES} 行，完整区间 ${d.rel}:${d.startLine}-${d.endLine}，剩余行段 ${d.startLine + SHOW_DEF_LINES}-${d.endLine})`);
    }
  }
  if (refs.length > 0) {
    console.log(`=== REFS (${refs.length}) ===`);
    refs.slice(0, MAX_REFS).forEach((r) => console.log(`  ${r.rel}:${r.line}: ${r.text}`));
    if (refs.length > MAX_REFS) console.log(`  ... 仅显示前 ${MAX_REFS} 处（共 ${refs.length} 处）`);
  } else if (defs.length > 0) {
    console.log('=== REFS (0) ===');
  }
}

const rawArgs = process.argv.slice(2);
if (rawArgs.includes('--index')) {
  printCapabilityIndex();
  process.exit(0);
}

const codeFiles = [...new Set(CODE_ROOTS.flatMap(walk))].sort();
const refFiles = [...new Set([...codeFiles, ...REF_EXTRA.filter((r) => fs.existsSync(path.join(ROOT, r)))])].sort();
const cache = new Map(refFiles.map((rel) => [rel, fs.readFileSync(path.join(ROOT, rel), 'utf8').split(/\r?\n/)]));

for (const flag of ['--feature', '--tool', '--rpc']) {
  const idx = rawArgs.indexOf(flag);
  if (idx !== -1 && rawArgs[idx + 1]) {
    runGraphSlice(flag.slice(2), rawArgs[idx + 1], { codeFiles, refFiles, cache, sliceSymbol, printResult });
    process.exit(0);
  }
}

const args = rawArgs.filter((a) => !a.startsWith('-'));
if (args.length === 0 || args.length > 3 || rawArgs.includes('-h') || rawArgs.includes('--help')) {
  console.error('用法: node scripts/slice.mjs [--index | --feature <domain> | --tool <name> | --rpc <name> | <symbol1> [symbol2] [symbol3]]');
  process.exit(1);
}

let missing = false;
args.forEach((sym, idx) => {
  const res = sliceSymbol(sym, codeFiles, refFiles, cache);
  if (idx > 0) console.log('');
  if (res.defs.length === 0 && res.refs.length === 0) {
    console.error(`[slice] 未找到符号: ${sym}`);
    missing = true;
    return;
  }
  printResult(sym, res, args.length > 1);
});
if (missing) process.exit(1);
