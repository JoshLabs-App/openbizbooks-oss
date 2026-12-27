#!/bin/zsh
# 用途：供 Bibi 守护进程（joshlabs-agentd）批准上线后按最新提交改动路径精准单通道部署。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# 防旧盖新：公用拦截 ~/bin/release-guard.mjs（云端构建机没有它，自动跳过），说明见 APP/skills/joshlabs-dev/references/release-guard.md
guard() { [[ ! -f "$HOME/bin/release-guard.mjs" ]] || node "$HOME/bin/release-guard.mjs" "$@"; }
FORCE_ALL=0
[[ "${1:-}" == "--all" ]] && FORCE_ALL=1

CHANGED="$(git diff-tree --no-commit-id --name-only -r HEAD 2>/dev/null || true)"
TOUCHES_CLOUD=0
TOUCHES_SITE=0

if (( FORCE_ALL == 1 )); then
  TOUCHES_CLOUD=1
  TOUCHES_SITE=1
else
  while IFS= read -r line; do
    [[ -z "$line" ]] && continue
    case "$line" in
      workers/obb-cloud/*) TOUCHES_CLOUD=1 ;;
      apps/web/*|modules/*|workers/obb-site/*) TOUCHES_SITE=1 ;;
    esac
  done <<< "$CHANGED"
fi

if (( TOUCHES_CLOUD == 0 && TOUCHES_SITE == 0 )); then
  echo "[deploy-bibi] 最新提交未命中云端或官网资产路径，跳过线上发布。"
  exit 0
fi

BASE_NODE_OPTS="${NODE_OPTIONS:-}"
CF_PATCH_FLAG=""
[[ -f "$HOME/bin/cf-wrangler-net.mjs" ]] && CF_PATCH_FLAG="--import=file://$HOME/bin/cf-wrangler-net.mjs"

if (( TOUCHES_CLOUD == 1 )); then
  echo "[deploy-bibi] 构建并发布 obb-cloud..."
  guard pre --channel cloud
  zsh "$ROOT/scripts/build-cloud.sh"
  zsh "$ROOT/scripts/package-modules.sh"
  # 发布闸门：云端测试 + 内核/WASM/评测棘轮，失败即停（体检 M1）
  npm --prefix workers/obb-cloud test
  node "$ROOT/scripts/release-gate.mjs" cloud
  guard final --channel cloud
  CLOUD_OK=0
  for pass in 1 2 3; do
    if (( pass == 2 )); then
      NET_FLAG="$CF_PATCH_FLAG --no-network-family-autoselection --dns-result-order=ipv4first"
    else
      NET_FLAG="$CF_PATCH_FLAG --no-network-family-autoselection"
    fi
    if NODE_OPTIONS="$NET_FLAG $BASE_NODE_OPTS" WRANGLER_SEND_METRICS=false npx --no-install wrangler deploy -c workers/obb-cloud/wrangler.toml; then
      CLOUD_OK=1
      break
    fi
    (( pass < 3 )) && sleep $((pass * 2))
  done
  (( CLOUD_OK == 1 )) || exit 1
  guard done --channel cloud
fi

if (( TOUCHES_SITE == 1 )); then
  echo "[deploy-bibi] 构建并发布 openbizbooks.com..."
  zsh "$ROOT/scripts/deploy-site.sh"
fi
