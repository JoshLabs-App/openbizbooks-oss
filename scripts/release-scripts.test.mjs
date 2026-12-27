// 用途：锁住「发布脚本必须先过闸门再上线」（体检 2026-12-23 M1）。
//   node --test scripts/release-scripts.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RELEASE_GATE } from './test-ai-steps.mjs';
import { runGate } from './release-gate.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

test('M1 闸门清单：内核（含 446 黄金）、WASM、评测棘轮齐全', () => {
  for (const target of ['site', 'cloud']) {
    const labels = RELEASE_GATE[target].map(([l]) => l);
    for (const need of ['core', 'wasm-test', 'ai-eval', 'ai-scenarios', 'ai-probes']) assert.ok(labels.includes(need), `${target} 缺 ${need}`);
  }
  for (const need of ['web', 'web-ui']) assert.ok(RELEASE_GATE.site.some(([l]) => l === need), `site 缺 ${need}`);
});

test('M1 runGate：第一步失败立刻停下，并返回失败步骤与退出码', () => {
  const seen = [];
  const r = runGate([['a', 'A'], ['b', 'B'], ['c', 'C']], (cmd) => { seen.push(cmd); return { status: cmd === 'B' ? 3 : 0 }; });
  assert.deepEqual(r, { ok: false, failed: 'b', status: 3 });
  assert.deepEqual(seen, ['A', 'B']);
  assert.deepEqual(runGate([['a', 'A']], () => ({ status: 0 })), { ok: true });
  // 被信号杀掉（status 为 null）也算失败
  assert.equal(runGate([['a', 'A']], () => ({ status: null })).ok, false);
});

test('M1 发布脚本：上线命令之前一定先调用发布闸门', () => {
  const site = read('scripts/deploy-site.sh');
  assert.ok(site.indexOf('release-gate.mjs" site') > 0, 'deploy-site.sh 没调闸门');
  assert.ok(site.indexOf('release-gate.mjs" site') < site.indexOf('wrangler deploy'), 'deploy-site.sh 闸门必须在 wrangler deploy 之前');
  assert.ok(site.indexOf('release-gate.mjs" site') > site.indexOf('build-web.sh'), '闸门要在 WASM 构建之后');

  const bibi = read('scripts/deploy-bibi.sh');
  assert.ok(bibi.indexOf('release-gate.mjs" cloud') > 0, 'deploy-bibi.sh 云端没调闸门');
  assert.ok(bibi.indexOf('release-gate.mjs" cloud') < bibi.indexOf('wrangler deploy'), 'deploy-bibi.sh 闸门必须在 wrangler deploy 之前');

  const cr = read('scripts/cloud-release.sh');
  const build = cr.slice(cr.indexOf('if [[ "$ACTION" == build'), cr.indexOf('elif [[ "$ACTION" == deploy'));
  assert.match(build, /release-gate\.mjs site/);
  assert.match(build, /release-gate\.mjs cloud/);
  assert.ok(build.indexOf('release-gate.mjs site') > build.indexOf('build-web.sh'));
  assert.ok(build.indexOf('release-gate.mjs cloud') > build.indexOf('build-cloud.sh'));
});

test('M1 发布脚本没有跳过闸门的开关', () => {
  for (const f of ['scripts/deploy-site.sh', 'scripts/deploy-bibi.sh', 'scripts/cloud-release.sh', 'scripts/release-gate.mjs']) {
    assert.doesNotMatch(read(f), /SKIP_(TESTS?|GATE)|--no-gate|release-gate.*\|\|\s*true/i, f);
  }
});
