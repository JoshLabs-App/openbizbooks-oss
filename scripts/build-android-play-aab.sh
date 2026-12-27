#!/bin/zsh
# 用途：构建并签名用于 Google Play 上架的 OpenBizBooks Release AAB（package=ca.joshmoney.app，剥离自升级权限）。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION_NAME="${PLAY_VERSION_NAME:-3.0.0}"
VERSION_CODE="${PLAY_VERSION_CODE:-43}"

zsh "$ROOT/scripts/build-web.sh" >/dev/null
WEB="$ROOT/apps/android/app/src/main/assets/web"
rm -rf "$WEB" && mkdir -p "$WEB/src" "$WEB/assets/brand" "$WEB/assets/muse" "$WEB/kernel"
cp "$ROOT/apps/web/app.html" "$ROOT/apps/web/manifest.webmanifest" "$ROOT/apps/web/favicon.ico" "$ROOT/apps/web/pack-manifest.json" "$WEB/"
cp "$ROOT"/apps/web/kernel/* "$WEB/kernel/"
rsync -a --delete --exclude 'site.*' "$ROOT/apps/web/src/" "$WEB/src/"
cp "$ROOT"/apps/web/assets/brand/obb-*.svg "$ROOT"/apps/web/assets/brand/obb-*.png "$WEB/assets/brand/" 2>/dev/null || true
rm -f "$WEB/assets/brand/obb-og-1024.png"
cp "$ROOT"/apps/web/assets/muse/*.png "$ROOT"/apps/web/assets/muse/*.webp "$WEB/assets/muse/" 2>/dev/null || true
rm -f "$WEB/assets/muse/muse-icon-1024.png"

export ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
cd "$ROOT/apps/android"
./gradlew -q bundlePlayRelease -PplayVersionCode="$VERSION_CODE" -PplayVersionName="$VERSION_NAME"
SRC="$ROOT/apps/android/app/build/outputs/bundle/playRelease/app-play-release.aab"
[[ -f "$SRC" ]] || { echo "Missing AAB: $SRC" >&2; exit 1; }
mkdir -p "$ROOT/dist/mobile"
DEST="$ROOT/dist/mobile/openbizbooks-play-${VERSION_NAME}-${VERSION_CODE}.aab"
cp -f "$SRC" "$DEST"
ls -lh "$DEST"
