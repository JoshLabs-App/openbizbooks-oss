#!/bin/zsh
# 用途：同步最新网页工作台与 WASM 内核到 iOS 工程并编译安装到模拟器。
# Builds the iOS thin shell: copies the shared web bundle (UI + WASM kernel + capsules) into
# apps/ios/OpenBizBooks/Web (git-ignored), regenerates the Xcode project, builds for a simulator.
#   zsh scripts/build-ios.sh [simulator-udid]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
zsh "$ROOT/scripts/build-web.sh" >/dev/null
WEB="$ROOT/apps/ios/OpenBizBooks/Web"
rm -rf "$WEB" && mkdir -p "$WEB/src" "$WEB/assets/brand" "$WEB/assets/muse"
cp "$ROOT/apps/web/app.html" "$ROOT/apps/web/manifest.webmanifest" "$ROOT/apps/web/favicon.ico" "$ROOT/apps/web/pack-manifest.json" "$WEB/"
cp -R "$ROOT/apps/web/kernel" "$WEB/kernel"
# Whole shared web source (other threads add modules; a fixed list silently drops them).
rsync -a --delete --exclude 'site.*' "$ROOT/apps/web/src/" "$WEB/src/"
cp "$ROOT"/apps/web/assets/brand/obb-*.svg "$ROOT"/apps/web/assets/brand/obb-*.png "$WEB/assets/brand/" 2>/dev/null || true
rm -f "$WEB/assets/brand/obb-og-1024.png"
cp "$ROOT"/apps/web/assets/muse/*.png "$ROOT"/apps/web/assets/muse/*.webp "$WEB/assets/muse/" 2>/dev/null || true
rm -f "$WEB/assets/muse/muse-icon-1024.png"
cd "$ROOT/apps/ios" && xcodegen -q
DEST="${1:+id=$1}"
xcodebuild -project OpenBizBooks.xcodeproj -scheme OpenBizBooks -configuration Debug \
  -destination "${DEST:-generic/platform=iOS Simulator}" -derivedDataPath "$ROOT/apps/ios/build" \
  CODE_SIGNING_ALLOWED=NO build -quiet
echo "==> $(ls -d "$ROOT"/apps/ios/build/Build/Products/Debug-iphonesimulator/OpenBizBooks.app)"
