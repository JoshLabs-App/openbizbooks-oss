// 用途：`npm run test:ai` 的验收步骤清单（独立成文件，方便用测试锁住顺序）。
// 顺序规则：契约检查（check-contracts）会读 apps/web/kernel/obb_core.wasm，
// 干净检出上这个文件要等 `wasm` 步骤编译后才存在，所以契约检查必须排在 `wasm` 之后。
export const STEPS = [
  ['boundaries', 'node scripts/check-boundaries.mjs'],
  ['colors', 'node scripts/check-hardcoded-colors.mjs'],
  ['ui-tokens', 'node scripts/check-ui-tokens.mjs'],
  ['order', 'node --test scripts/test-ai-order.test.mjs scripts/release-scripts.test.mjs'],
  ['core', 'cargo test --manifest-path crates/obb-core/Cargo.toml'],
  ['wasm', 'npm run core:wasm && npm run core:wasm-test && zsh scripts/build-web.sh'],
  ['contracts', 'node scripts/check-contracts.mjs'],
  ['codemap', 'node scripts/codemap.mjs --check'],
  ['web', 'npm run web:test'],
  ['web-ui', 'npm run --silent web:test:ui'],
  ['cloud', 'npm run cloud:test'],
  ['ai-eval', 'npm run ai:eval'],
  ['ai-scenarios', 'npm run ai:eval:scenarios -- --ratchet'],
  ['ai-probes', 'node scripts/audit/kernel-probes.mjs --ratchet'],
  ['capsules', 'npm run modules:package'],
];

// 发布闸门（scripts/release-gate.mjs）：发布脚本在「构建完成、上线之前」必须跑完的金额与评测测试，失败即停。
// 内核测试已含 446 黄金；wasm-test 跑的是刚编出来的 .wasm，所以必须排在构建之后。
export const RELEASE_GATE = {
  site: [
    ['core', 'cargo test --manifest-path crates/obb-core/Cargo.toml'],
    ['wasm-test', 'npm run core:wasm-test'],
    ['web', 'TZ=UTC npm run web:test'],
    ['web-ui', 'npm run --silent web:test:ui'],
    ['ai-eval', 'npm run ai:eval'],
    ['ai-scenarios', 'npm run ai:eval:scenarios -- --ratchet'],
    ['ai-probes', 'node scripts/audit/kernel-probes.mjs --ratchet'],
  ],
  // 云端目标自己已跑 workers/obb-cloud 测试，这里补内核与评测
  cloud: [
    ['core', 'cargo test --manifest-path crates/obb-core/Cargo.toml'],
    ['wasm-test', 'npm run core:wasm-test'],
    ['ai-eval', 'npm run ai:eval'],
    ['ai-scenarios', 'npm run ai:eval:scenarios -- --ratchet'],
    ['ai-probes', 'node scripts/audit/kernel-probes.mjs --ratchet'],
  ],
};
