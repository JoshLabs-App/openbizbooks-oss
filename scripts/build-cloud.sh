#!/bin/zsh
# 用途：构建网页内核资产并同步到 workers/obb-cloud/kernel/ 供云端测试与部署。
# Copies the kernel WASM, loader and capsule catalog into workers/obb-cloud/kernel/ (git-ignored).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
zsh "$ROOT/scripts/build-web.sh" >/dev/null
mkdir -p "$ROOT/workers/obb-cloud/kernel"
cp "$ROOT/apps/web/kernel/obb_core.wasm" "$ROOT/apps/web/kernel/obb-kernel.mjs" "$ROOT/apps/web/kernel/capsules.json" "$ROOT/workers/obb-cloud/kernel/"
echo "==> workers/obb-cloud/kernel ready"
