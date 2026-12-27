#!/usr/bin/env node
// 用途：以 Rust 微内核为唯一真源，自动同步或校验 obb-kernel.mjs 与 types/obb-contracts.d.ts 的错误码、RPC、工具和探针契约。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// 1. Extract canonical contracts from Rust + capsule manifests
const errRust = read('crates/obb-core/src/errors.rs');
const rustErrors = [...errRust.matchAll(/pub const CODE_([A-Z0-9_]+):\s*&str\s*=\s*"([A-Z0-9_]+)"/g)].map((m) => m[2]);
// Cloud / Web shell transport-layer codes (non-kernel) preserved alongside Rust codes
const SHELL_ERRORS = ['NO_CLOUD_BACKUP', 'DRIVE_NOT_CONNECTED', 'DRIVE_AUTH_EXPIRED', 'SCOPE_DENIED'];
const allErrors = [...new Set([...rustErrors, ...SHELL_ERRORS])];

const rpcRust = fs.readdirSync(path.join(ROOT, 'crates/obb-core/src'))
  .filter((f) => /^rpc.*\.rs$/.test(f))
  .sort()
  .map((f) => read(`crates/obb-core/src/${f}`))
  .join('\n');
const allRpcs = [...new Set([...rpcRust.matchAll(/"([a-zA-Z0-9_]+\.[a-zA-Z0-9_]+)"/g)].map((m) => m[1]))]
  .filter((x) => !x.endsWith('.json') && !x.endsWith('.sqlite') && !x.startsWith('capsule.'));
// Preserve canonical `capsule.validateAndDryRun` RPC while excluding capsule handler tags (`capsule.propose_doc`)
for (const m of rpcRust.matchAll(/"(capsule\.[A-Za-z0-9_]+)"/g)) {
  if (!['capsule.propose_doc', 'capsule.query_docs'].includes(m[1]) && !allRpcs.includes(m[1])) {
    allRpcs.push(m[1]);
  }
}

const defsRust = read('crates/obb-core/src/tools/defs.rs');
const coreTools = [...defsRust.matchAll(/\btool\(\s*"([a-z0-9_]+)"\s*,\s*(\d+)\s*,\s*(true|false)/g)]
  .map((m) => ({ name: m[1], tier: Number(m[2]), readOnly: m[3] === 'true' }));

const capsuleTools = [];
for (const modDir of fs.readdirSync(path.join(ROOT, 'modules')).sort()) {
  const tp = path.posix.join('modules', modDir, 'tools.json');
  if (fs.existsSync(path.join(ROOT, tp))) {
    for (const t of JSON.parse(read(tp))) {
      const ro = t.tier === 0 || t.handler === 'capsule.query_docs';
      capsuleTools.push({ name: t.name, tier: t.tier ?? 1, readOnly: ro });
    }
  }
}

const readTools = [...coreTools, ...capsuleTools].filter((t) => t.readOnly).map((t) => t.name);
const ownerOnlyTools = ['resolve_proposal', 'mark_delivery'];
const queueTools = [...coreTools, ...capsuleTools]
  .filter((t) => !t.readOnly && !ownerOnlyTools.includes(t.name))
  .map((t) => t.name);

const probesRust = read('crates/obb-core/src/cfo_probes.rs');
const probeIds = [...new Set([...probesRust.matchAll(/probe_id:\s*"([a-z0-9_]+)"/g)].map((m) => m[1]))];
for (const modDir of fs.readdirSync(path.join(ROOT, 'modules')).sort()) {
  const pp = path.posix.join('modules', modDir, 'probes.json');
  if (fs.existsSync(path.join(ROOT, pp))) {
    for (const p of JSON.parse(read(pp))) if (p.id) probeIds.push(p.id);
  }
}
const uniqueProbes = [...new Set(probeIds)];

const rpcConstKey = (r) => r.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/\./g, '_').toUpperCase();

const generatedKernelBlock = [
  '// --- AUTO-GENERATED FROM crates/obb-core (npm run contracts:sync) ---',
  '/** 三端共用的内核 RPC 方法名（Rust rpc.rs/rpc_handlers.rs ↔ Web ↔ Cloud Worker）。 */',
  'export const OBB_RPC = Object.freeze({',
  ...allRpcs.map((r) => `  ${rpcConstKey(r)}: '${r}',`),
  '});',
  '',
  '// 三端共用的语义工具分组（Rust tools/defs.rs + modules/<id>/tools.json ↔ Web ↔ Cloud Worker）。',
  'export const OBB_TOOLS = Object.freeze({',
  `  READ: Object.freeze(${JSON.stringify(readTools).replace(/"/g, "'").replace(/,/g, ', ')}),`,
  `  QUEUE: Object.freeze(${JSON.stringify(queueTools).replace(/"/g, "'").replace(/,/g, ', ')}),`,
  `  OWNER_ONLY: Object.freeze(${JSON.stringify(ownerOnlyTools).replace(/"/g, "'").replace(/,/g, ', ')}),`,
  '});',
  '',
  '/** 三端共用的结构化错误码（Rust errors.rs ↔ Web 提示 ↔ Cloud Worker）。 */',
  'export const OBB_ERRORS = Object.freeze({',
  ...allErrors.map((e) => `  ${e}: '${e}',`),
  '});',
  '// --- END AUTO-GENERATED ---',
].join('\n');

const kernelPath = path.join(ROOT, 'crates/obb-core/js/obb-kernel.mjs');
const curKernel = fs.readFileSync(kernelPath, 'utf8');
let nextKernel;
if (curKernel.includes('// --- AUTO-GENERATED FROM crates/obb-core')) {
  nextKernel = curKernel.replace(
    /\/\/ --- AUTO-GENERATED FROM crates\/obb-core[\s\S]*?\/\/ --- END AUTO-GENERATED ---/,
    generatedKernelBlock,
  );
} else {
  nextKernel = curKernel.replace(
    /\/\*\* 三端共用的内核 RPC 方法名[\s\S]*?export class ObbKernel/,
    `${generatedKernelBlock}\n\nexport class ObbKernel`,
  );
}

const dtsPath = path.join(ROOT, 'types/obb-contracts.d.ts');
const curDts = fs.readFileSync(dtsPath, 'utf8');
const generatedDtsHeader = [
  '// --- AUTO-GENERATED UNIONS FROM crates/obb-core (npm run contracts:sync) ---',
  `export type ObbRpcMethod = ${allRpcs.map((r) => `'${r}'`).join(' | ')};`,
  `export type ObbErrorCode = ${allErrors.map((e) => `'${e}'`).join(' | ')};`,
  `export type ObbProbeId = ${uniqueProbes.map((p) => `'${p}'`).join(' | ')} | (string & {});`,
  '// --- END AUTO-GENERATED UNIONS ---',
].join('\n');

let nextDts;
if (curDts.includes('// --- AUTO-GENERATED UNIONS FROM crates/obb-core')) {
  nextDts = curDts.replace(
    /\/\/ --- AUTO-GENERATED UNIONS FROM crates\/obb-core[\s\S]*?\/\/ --- END AUTO-GENERATED UNIONS ---/,
    generatedDtsHeader,
  );
} else {
  nextDts = curDts.replace(
    'export type Cents = number;',
    `export type Cents = number;\n\n${generatedDtsHeader}`,
  );
}

// Verify every tool in readTools + queueTools + ownerOnlyTools is typed in ObbToolMap
const allToolNames = [...readTools, ...queueTools, ...ownerOnlyTools];
const missingInDts = allToolNames.filter((t) => !new RegExp(`\\b${t}\\s*:`).test(nextDts));
if (missingInDts.length) {
  console.error(`FAIL [contracts:sync] types/obb-contracts.d.ts ObbToolMap 缺少工具声明: ${missingInDts.join(', ')}`);
  process.exit(1);
}

if (process.argv.includes('--check')) {
  if (nextKernel !== curKernel || nextDts !== curDts) {
    console.error('FAIL [contracts:sync] crates/obb-core 与 JS/.d.ts 契约不同步，请运行 `npm run contracts:sync`');
    process.exit(1);
  }
  console.log(`[contracts:sync] OK (${allRpcs.length} RPCs, ${allToolNames.length} tools, ${allErrors.length} errors, ${uniqueProbes.length} probes)`);
} else {
  fs.writeFileSync(kernelPath, nextKernel, 'utf8');
  fs.writeFileSync(dtsPath, nextDts, 'utf8');
  console.log(`Synced contracts -> obb-kernel.mjs & types/obb-contracts.d.ts (${allRpcs.length} RPCs, ${allToolNames.length} tools, ${allErrors.length} errors)`);
}
