#!/bin/bash
# 用途：Cloudflare Workers Builds（Linux 构建机）上构建与发布，分支 cloud-release 触发；本机发布仍用 deploy-site.sh / deploy-bibi.sh。
#   bash scripts/cloud-release.sh build site|cloud     bash scripts/cloud-release.sh deploy site|cloud
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
ACTION="${1:?build 或 deploy}"
TARGET="${2:?site 或 cloud}"
WRANGLER="wrangler@4"

# 构建机没有 zsh / rust：脚本兼容 bash，用垫片；rust 官方安装器现装
TOOLS="${TMPDIR:-/tmp}/obb-cloud-tools"
mkdir -p "$TOOLS"
command -v zsh >/dev/null || ln -sf "$(command -v bash)" "$TOOLS/zsh"
export PATH="$TOOLS:$HOME/.cargo/bin:$PATH"

stage_site() {
  rm -rf dist/site && mkdir -p dist/site
  (cd apps/web && tar --exclude=./test --exclude=.DS_Store -cf - .) | tar -xf - -C dist/site
  mv dist/site/app.html dist/site/app.html.bin
  # 响应头与本机发布共用 deploy-site.sh 里那一份
  sed -n "/_headers\" <<'H'/,/^H\$/p" scripts/deploy-site.sh | sed '1d;$d' > dist/site/_headers
  [[ -s dist/site/_headers ]] || { echo "没有取到 _headers，停止"; exit 1; }
}

if [[ "$ACTION" == build ]]; then
  # 版本号 = 提交总数，浅克隆会算错，必须补全历史
  if [[ "$(git rev-parse --is-shallow-repository)" == true ]]; then git fetch --unshallow --quiet; fi
  command -v cargo >/dev/null || curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable
  rustup target add wasm32-unknown-unknown
  # .cargo/config.toml 写的是 Mac 的 clang 路径；构建机用官方 wasi-sdk（固定版本 + 校验），环境变量优先于该配置
  if [[ ! -x /opt/homebrew/opt/llvm/bin/clang ]]; then
    SDK=wasi-sdk-35.0-x86_64-linux
    curl -fsSL -o "$TOOLS/$SDK.tar.gz" "https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-35/$SDK.tar.gz"
    echo "92848e3c1e3ba924d88489232ab916af7e7ff143ae9dd5f0e437ee0ba4e88d72  $TOOLS/$SDK.tar.gz" | sha256sum -c -
    tar -xzf "$TOOLS/$SDK.tar.gz" -C "$TOOLS"
    export CC_wasm32_unknown_unknown="$TOOLS/$SDK/bin/clang" AR_wasm32_unknown_unknown="$TOOLS/$SDK/bin/llvm-ar"
  fi
  node scripts/check-boundaries.mjs
  node scripts/check-hardcoded-colors.mjs
  if [[ "$TARGET" == site ]]; then
    zsh scripts/build-web.sh
    node scripts/check-contracts.mjs
    # 发布闸门（含 web:test）：内核/446 黄金/WASM/网页/界面/评测棘轮，失败即停（体检 M1）
    node scripts/release-gate.mjs site
    stage_site
  else
    zsh scripts/build-cloud.sh
    node scripts/check-contracts.mjs
    zsh scripts/package-modules.sh
    npm --prefix workers/obb-cloud test
    node scripts/release-gate.mjs cloud
  fi
elif [[ "$ACTION" == deploy ]]; then
  if [[ "$TARGET" == site ]]; then CONFIG=workers/obb-site/wrangler.jsonc; else CONFIG=workers/obb-cloud/wrangler.toml; fi
  npx --yes "$WRANGLER" deploy -c "$CONFIG"
fi
