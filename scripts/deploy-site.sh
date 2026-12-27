#!/bin/zsh
# 用途：构建网页工作台并通过 Wrangler 部署到 openbizbooks.com。
# Deploys the website (apps/web) to openbizbooks.com as Workers static assets.
# 每次现构建网页内核，不发本机留下的旧产物；发布前后由 release-guard 把关
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
# 防旧盖新：公用拦截 ~/bin/release-guard.mjs（云端构建机没有它，自动跳过），说明见 APP/skills/joshlabs-dev/references/release-guard.md
guard() { [[ ! -f "$HOME/bin/release-guard.mjs" ]] || node "$HOME/bin/release-guard.mjs" "$@"; }
guard pre --channel site --allow apps/web/kernel/ --allow apps/web/pack-manifest.json --allow apps/web/sw.js
node "$ROOT/scripts/check-boundaries.mjs"
zsh "$ROOT/scripts/build-web.sh"
OUT="$ROOT/dist/site"
[[ -f "$ROOT/apps/web/kernel/obb_core.wasm" && -f "$ROOT/apps/web/pack-manifest.json" ]] || { echo "apps/web/kernel or pack-manifest.json missing: run zsh scripts/build-web.sh"; exit 1; }
# 发布闸门：内核/446 黄金/WASM/网页/界面/评测棘轮全过才继续，失败即停（体检 M1）
node "$ROOT/scripts/release-gate.mjs" site
rm -rf "$OUT" && mkdir -p "$OUT"
rsync -a --exclude test --exclude '.DS_Store' "$ROOT/apps/web/" "$OUT/"
# Move app.html -> app.html.bin so /app and /app.html always route through worker.mjs
# (prevents Cloudflare Web Analytics from injecting beacon.min.js into ?v= PackStore downloads).
mv "$OUT/app.html" "$OUT/app.html.bin"
cat > "$OUT/_headers" <<'H'
/*
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
/sw.js
  Cache-Control: no-cache
/pack-manifest.json
  Cache-Control: no-cache
  Access-Control-Allow-Origin: *
H
cd "$ROOT"
BASE_NODE_OPTS="${NODE_OPTIONS:-}"
CF_PATCH_FLAG=""
[[ -f "$HOME/bin/cf-wrangler-net.mjs" ]] && CF_PATCH_FLAG="--import=file://$HOME/bin/cf-wrangler-net.mjs"
guard final --channel site
for pass in 1 2 3; do
  if (( pass == 2 )); then
    NET_FLAG="$CF_PATCH_FLAG --no-network-family-autoselection --dns-result-order=ipv4first"
  else
    NET_FLAG="$CF_PATCH_FLAG --no-network-family-autoselection"
  fi
  if NODE_OPTIONS="$NET_FLAG $BASE_NODE_OPTS" WRANGLER_SEND_METRICS=false npx --no-install wrangler deploy -c workers/obb-site/wrangler.jsonc "$@"; then
    guard done --channel site --verify "https://openbizbooks.com/pack-manifest.json=$OUT/pack-manifest.json"
    exit 0
  fi
  (( pass < 3 )) && sleep $((pass * 2))
done
exit 1
