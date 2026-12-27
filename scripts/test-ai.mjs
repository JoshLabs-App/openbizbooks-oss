#!/usr/bin/env node
// 用途：AI 专用静默全量验收器（全过时只输出 1 行摘要省 90% 上下文，失败时精准打印报错栈与退出码）。

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STEPS } from './test-ai-steps.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const t0 = Date.now();


const summary = [];
for (const [label, cmd] of STEPS) {
  const stepStart = Date.now();
  const r = spawnSync('zsh', ['-c', cmd], { cwd: ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const ms = Date.now() - stepStart;
  if (r.status !== 0) {
    console.error(`FAIL [${label}] (${ms}ms) exit=${r.status}: ${cmd}`);
    const combined = `${r.stdout || ''}\n${r.stderr || ''}`.trim().split('\n');
    console.error(combined.slice(-45).join('\n'));
    process.exit(r.status || 1);
  }
  summary.push(`${label}(${(ms / 1000).toFixed(1)}s)`);
}

console.log(`PASS (${((Date.now() - t0) / 1000).toFixed(1)}s): ${summary.join(' · ')}`);
