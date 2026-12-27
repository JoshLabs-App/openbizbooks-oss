#!/usr/bin/env node
// 用途：官方税包 Ed25519 签名（维护方工具，P0-6）。税包字节一改必须重签，
// 否则内核验签失败、官方身份失效（工资/T4 隔离阻断点拦截），测试会先抓到。
//
// 私钥永不进仓库/文件/日志/聊天：本脚本只从环境变量或 stdin 读取 base64 的
// 32 字节种子，用完即弃，不打印、不落盘。密钥保管与轮换见 docs/TAXPACK-SIGNING.md。
//
// 用法：
//   OBB_TAXPACK_SIGNING_SEED_B64=<seed> node scripts/sign-taxpack.mjs [taxpack目录] [keyId]
//   printf %s "$SEED" | node scripts/sign-taxpack.mjs --seed-stdin [taxpack目录] [keyId]
// 默认目录 modules/taxpacks/ca-us-2026，默认 keyId obb-taxpack-ed25519-2026-1。
// 产出：更新同目录 manifest.json 的 contentSha256 与 signature；同时打印公钥 hex，
// 轮换新钥匙时把公钥加进 crates/obb-core/src/taxpack.rs 的 OFFICIAL_TAXPACK_KEYS。

import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2).filter((a) => a !== '--seed-stdin');
const seedFromStdin = process.argv.includes('--seed-stdin');
const packDir = args[0] || 'modules/taxpacks/ca-us-2026';
const keyId = args[1] || 'obb-taxpack-ed25519-2026-1';

const seedB64 = seedFromStdin
  ? readFileSync(0, 'utf8').trim()
  : (process.env.OBB_TAXPACK_SIGNING_SEED_B64 || '').trim();
if (!seedB64) {
  console.error('缺少签名种子：设 OBB_TAXPACK_SIGNING_SEED_B64 或用 --seed-stdin 从 stdin 传入（不要写进文件/命令历史）。');
  process.exit(1);
}
const seed = Buffer.from(seedB64, 'base64');
if (seed.length !== 32) {
  console.error(`签名种子应为 32 字节 base64，实际 ${seed.length} 字节。`);
  process.exit(1);
}

// Ed25519 PKCS8 DER 前缀 + 32 字节种子；SPKI DER 前缀 + 32 字节原始公钥。
const privateKey = createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
  format: 'der',
  type: 'pkcs8',
});
const publicKeyHex = createPublicKey(privateKey)
  .export({ type: 'spki', format: 'der' })
  .subarray(-32)
  .toString('hex');

const raw = readFileSync(join(packDir, 'taxpack.json'));
const pack = JSON.parse(raw.toString('utf8'));
const sha256 = createHash('sha256').update(raw).digest('hex');
// 与内核 taxpack.rs::taxpack_signature_message 逐字一致。
const message = Buffer.from(`obb-taxpack/v1\n${pack.packId}\n${pack.version}\n${sha256}`, 'utf8');
const sig = sign(null, message, privateKey).toString('hex');

const manifestPath = join(packDir, 'manifest.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
manifest.contentSha256 = sha256;
manifest.signature = { alg: 'ed25519', keyId, sig };
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

console.log(`已签名 ${pack.packId}@${pack.version}`);
console.log(`  sha256    ${sha256}`);
console.log(`  keyId     ${keyId}`);
console.log(`  publicKey ${publicKeyHex}`);
console.log('  提醒：内核内置签名常量 EMBEDDED_TAXPACK_SIGNATURE 必须与 manifest 同步更新。');
