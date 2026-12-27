#!/usr/bin/env node
// 用途：云端「一句话 -> 工具」意图目录的唯一生成器（审计问题 10）。
// 真源：内核工具定义（crates/obb-core/src/tools/defs.rs，经已编译内核 tools.list 读出）+ 模块工具（modules/*/tools.json）
//      + 人工语义层 crates/obb-core/intent-hints.json（中英关键词与用法示范）。
// 产物：workers/obb-cloud/src/intent-catalog.generated.js（云端候选路由、提示词、求解器工具清单都读它，不再手写）。
//   node scripts/gen-intent-catalog.mjs          # 生成（需要已编译的 apps/web/kernel/obb_core.wasm：npm run core:wasm && npm run web:build）
//   node scripts/gen-intent-catalog.mjs --check  # 校验：源文件指纹一致、每个工具都有语义条目（不需要内核）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rd = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const OUT = 'workers/obb-cloud/src/intent-catalog.generated.js';
const check = process.argv.includes('--check');

const hintsDoc = JSON.parse(rd('crates/obb-core/intent-hints.json'));
const hints = hintsDoc.tools;
const moduleDirs = fs.readdirSync(path.join(ROOT, 'modules')).sort().filter((d) => fs.existsSync(path.join(ROOT, 'modules', d, 'tools.json')));
const sources = ['crates/obb-core/src/tools/defs.rs', 'crates/obb-core/intent-hints.json', 'scripts/gen-intent-catalog.mjs', ...moduleDirs.map((d) => `modules/${d}/tools.json`)];
const hash = crypto.createHash('sha256').update(sources.map((s) => `${s}\n${rd(s)}`).join('\n---\n')).digest('hex').slice(0, 16);

// 名字集合（不需要内核）：defs.rs 里的 tool("name", ...) + 模块 tools.json
const defsNames = [...rd('crates/obb-core/src/tools/defs.rs').matchAll(/\btool\(\s*"([a-z0-9_]+)"\s*,\s*(\d+)\s*,\s*(true|false)/g)].map((m) => m[1]);
const moduleTools = moduleDirs.flatMap((d) => JSON.parse(rd(`modules/${d}/tools.json`)).map((t) => ({ ...t, module: d })));
const allNames = [...new Set([...defsNames, ...moduleTools.map((t) => t.name)])];
const missingHints = allNames.filter((n) => !hints[n]);
const staleHints = Object.keys(hints).filter((n) => !allNames.includes(n));
if (missingHints.length || staleHints.length) {
  console.error(`FAIL [intent-catalog] crates/obb-core/intent-hints.json 与工具不一致：缺少 ${missingHints.join(', ') || '无'}；多余 ${staleHints.join(', ') || '无'}。每个工具都要写中英关键词与用法（不给云端选的写 skip:true）。`);
  process.exit(1);
}

if (check) {
  const cur = fs.existsSync(path.join(ROOT, OUT)) ? rd(OUT) : '';
  const m = cur.match(/INTENT_CATALOG_HASH = '([0-9a-f]+)'/);
  if (!m || m[1] !== hash) {
    console.error('FAIL [intent-catalog] 工具定义 / 语义层已变，云端意图目录过期，请运行 `npm run intent:gen`（先 npm run core:wasm && npm run web:build）');
    process.exit(1);
  }
  console.log(`[intent-catalog] OK (${allNames.length} tools, hash ${hash})`);
  process.exit(0);
}

const { ObbKernel } = await import(path.join(ROOT, 'apps/web/kernel/obb-kernel.mjs'));
const wasmPath = path.join(ROOT, 'apps/web/kernel/obb_core.wasm');
if (!fs.existsSync(wasmPath)) { console.error('缺少 apps/web/kernel/obb_core.wasm：先 npm run core:wasm && npm run web:build'); process.exit(1); }
const k = await ObbKernel.load(new WebAssembly.Module(fs.readFileSync(wasmPath)), { dbPath: 'intent-catalog.sqlite' });
const now = '2026-01-01T00:00:00.000Z';
k.call('book.create', { bookId: 'b1', name: 'Catalog', country: 'CA', region: 'ON', currency: 'CAD', taxRegistered: true, openingBankCents: 0, now });
const coreList = k.call('tools.list', { bookId: 'b1', callerOrigin: { type: 'in_app_owner', actor_id: 'catalog' }, capsules: [], now }).tools;
const coreNames = coreList.map((t) => t.name);
const stale = defsNames.filter((n) => !coreNames.includes(n));
if (stale.length) { console.error(`内核 wasm 过期（缺 ${stale.join(', ')}）：先 npm run core:wasm && npm run web:build`); process.exit(1); }

const BOILER = new Set(['idempotency_key', 'dry_run', 'reasoning', 'source_ref', 'confidence', 'reason']);
function typeOf(s) {
  if (!s) return 'any';
  if (s.enum) return s.enum.map(String).join('|');
  const t = Array.isArray(s.type) ? s.type.filter((x) => x !== 'null').join('/') : s.type;
  if (t === 'array') return `[${typeOf(s.items)}]`;
  if (t === 'object' && s.properties) return `{${sigOf(s)}}`;
  if (t === 'number' || t === 'integer' || t === 'number/string') return t === 'integer' ? 'int' : 'number';
  return t || 'any';
}
function sigOf(schema, use = '') {
  const req = new Set(schema.required || []);
  const rank = (n) => (req.has(n) ? 0 : use.includes(n) ? 1 : 2); // 必填在前，其次是用法示范里点名的，再是其余（避免长签名被截断时把常用字段截掉）
  return Object.entries(schema.properties || {}).filter(([n]) => !BOILER.has(n))
    .sort(([a], [b]) => rank(a) - rank(b))
    .map(([n, s]) => `${n}${req.has(n) ? '*' : ''}: ${typeOf(s)}`).join(', ');
}
const firstSentence = (s) => String(s || '').replace(/\s+/g, ' ').split(/(?<=[.。])\s/)[0].slice(0, 220);

const entries = [];
const push = (t, readOnly, tier, origin) => {
  const h = hints[t.name];
  const schema = t.inputSchema || t.input_schema || {};
  const required = (schema.required || []).filter((n) => !BOILER.has(n));
  entries.push({
    name: t.name, origin, tier, readOnly,
    skip: !!h.skip,
    desc: firstSentence(t.description),
    sig: sigOf(schema, h.use || ''),
    required,
    props: Object.fromEntries(Object.entries(schema.properties || {}).filter(([n]) => !BOILER.has(n)).map(([n, s]) => [n, s.enum ? { enum: s.enum } : { type: Array.isArray(s.type) ? s.type[0] : s.type || 'any' }])),
    zh: h.zh || [], en: h.en || [], use: h.use || '',
  });
};
for (const t of coreList) push(t, !!t.annotations?.readOnlyHint, t.annotations?.tier ?? null, 'core');
for (const t of moduleTools) push(t, t.tier === 0 || t.handler === 'capsule.query_docs', t.tier ?? 1, t.module);
entries.sort((a, b) => a.name.localeCompare(b.name));

const body = [
  '// 用途：云端意图路由用的工具目录（名字、参数、必填、只读、中英关键词与用法），由内核定义自动生成，云端候选路由、提示词、求解器清单共用。',
  '// AUTO-GENERATED by scripts/gen-intent-catalog.mjs (npm run intent:gen) — 不要手改。',
  '// 来源：内核工具定义 + modules/*/tools.json + crates/obb-core/intent-hints.json。',
  `export const INTENT_CATALOG_HASH = '${hash}';`,
  `export const INTENT_CATALOG = [\n${entries.map((e) => JSON.stringify(e)).join(',\n')},\n];`,
  '',
].join('\n');
fs.writeFileSync(path.join(ROOT, OUT), body);
console.log(`[intent-catalog] wrote ${OUT}: ${entries.length} tools (${entries.filter((e) => !e.skip).length} routable), hash ${hash}`);
