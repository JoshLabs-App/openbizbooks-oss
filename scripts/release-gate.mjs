#!/usr/bin/env node
// 用途：发布闸门。deploy-site.sh 与 cloud-release.sh 在上线之前调用：
//   node scripts/release-gate.mjs site|cloud
// 任何一步失败就以非零退出，发布脚本（set -e）随之停下，不会把没过测试的包发出去。没有跳过开关。
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RELEASE_GATE } from './test-ai-steps.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 依次执行；第一步失败即停。run 可注入以便测试。 */
export function runGate(steps, run = (cmd) => spawnSync('bash', ['-c', cmd], { cwd: ROOT, stdio: 'inherit' })) {
  for (const [label, cmd] of steps) {
    const r = run(cmd);
    if (r.status !== 0) return { ok: false, failed: label, status: r.status || 1 };
  }
  return { ok: true };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const target = process.argv[2];
  const steps = RELEASE_GATE[target];
  if (!steps) {
    console.error('用法: node scripts/release-gate.mjs site|cloud');
    process.exit(2);
  }
  const t0 = Date.now();
  const r = runGate(steps);
  if (!r.ok) {
    console.error(`发布闸门失败 [${r.failed}]：停止发布（目标 ${target}）`);
    process.exit(r.status);
  }
  console.log(`发布闸门通过 (${target}, ${((Date.now() - t0) / 1000).toFixed(0)}s)`);
}
