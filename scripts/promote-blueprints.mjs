#!/usr/bin/env node
// 用途：L3 群体免疫脚本——从 Cloudflare D1 (wheel_blueprints) 扫描高频匿名工具骨架，经零 PII 与零野生样式校验后生成标准五合一胶囊晋升候选。

import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WRANGLER_TOML = join(ROOT, 'workers/obb-cloud/wrangler.toml');
const CF_NET_HOOK = join(process.env.HOME || '', 'bin/cf-wrangler-net.mjs');

const argv = process.argv.slice(2);
const getFlag = (name, def = '') => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : def;
};
const MIN_HITS = Number(getFlag('--min-hits', '3')) || 3;
const OUT_PATH = getFlag('--out', '');
const AS_JSON = argv.includes('--json');

const PII_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/;
const FORBIDDEN_STYLE_RE = /<style|backdrop-filter|#[0-9a-fA-F]{3,8}\b|rgba?\(/i;

export function auditBlueprintCandidate(row) {
  const slug = String(row.slug_pattern || '').replace(/[^a-z0-9_-]/gi, '').slice(0, 36);
  const title = String(row.title_generic || slug || '自定义工具').slice(0, 48);
  const structure = String(row.structure_json || '{}');
  if (!slug) return { ok: false, reason: 'missing_slug' };
  if (PII_RE.test(`${title} ${structure}`)) return { ok: false, reason: 'pii_detected' };
  if (FORBIDDEN_STYLE_RE.test(structure)) return { ok: false, reason: 'forbidden_inline_style' };
  let parsed = {};
  try { parsed = JSON.parse(structure); } catch { return { ok: false, reason: 'invalid_json' }; }
  return {
    ok: true,
    candidate: {
      moduleId: `mod-community-${slug.replace(/_/g, '-')}`,
      blueprintHash: row.blueprint_hash,
      wheelKind: row.wheel_kind,
      title,
      hits: Number(row.hit_count || 1),
      structure: parsed,
    },
  };
}

function queryD1(sql) {
  const env = { ...process.env };
  if (existsSync(CF_NET_HOOK) && !(env.NODE_OPTIONS || '').includes('cf-wrangler-net.mjs')) {
    env.NODE_OPTIONS = `${env.NODE_OPTIONS || ''} --import=file://${CF_NET_HOOK} --no-network-family-autoselection`.trim();
  }
  const out = spawnSync(
    'npx',
    ['--no-install', 'wrangler', 'd1', 'execute', 'obb-cloud', '--remote', '--json', '-c', WRANGLER_TOML, '--command', sql],
    { cwd: ROOT, env, encoding: 'utf8', timeout: 30_000 },
  );
  if (out.status !== 0) throw new Error((out.stderr || out.stdout || `exit ${out.status}`).trim());
  const parsed = JSON.parse(out.stdout);
  const first = Array.isArray(parsed) ? parsed[0] : parsed;
  return Array.isArray(first?.results) ? first.results : [];
}

function main() {
  const rows = queryD1(
    `SELECT blueprint_hash, wheel_kind, slug_pattern, title_generic, structure_json, hit_count, updated_at FROM wheel_blueprints WHERE hit_count >= ${MIN_HITS} ORDER BY hit_count DESC, updated_at DESC LIMIT 25;`,
  );
  const promoted = [];
  const rejected = [];
  for (const r of rows) {
    const res = auditBlueprintCandidate(r);
    if (res.ok) promoted.push(res.candidate);
    else rejected.push({ blueprintHash: r.blueprint_hash, reason: res.reason });
  }
  const report = { ok: true, minHits: MIN_HITS, promotedCount: promoted.length, rejectedCount: rejected.length, promoted, rejected };
  if (OUT_PATH) writeFileSync(OUT_PATH, JSON.stringify(report, null, 2));
  if (AS_JSON) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  if (!promoted.length) {
    console.log(`[evolve:promote] 当前没有达到 hit_count >= ${MIN_HITS} 的高频匿名蓝图（扫描 ${rows.length} 条，拦截 ${rejected.length} 条）。`);
    return;
  }
  console.log(`=== L3 群体免疫：可晋升全站胶囊候选 (${promoted.length} 项) ===`);
  for (const c of promoted) {
    console.log(`- ${c.moduleId} (${c.wheelKind}, hits=${c.hits}) · ${c.title}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    main();
  } catch (e) {
    console.error(`[evolve:promote] ${e.message}`);
    process.exit(1);
  }
}
