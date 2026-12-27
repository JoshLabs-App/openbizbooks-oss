#!/bin/zsh
# 用途：同步最新网页工作台与 WASM 内核到 Android assets 并编译 APK。
# Builds the Android thin shell: copies the shared web bundle into app/src/main/assets/web
# (git-ignored) and assembles a debug APK.   zsh scripts/build-android.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
zsh "$ROOT/scripts/build-web.sh" >/dev/null
WEB="$ROOT/apps/android/app/src/main/assets/web"
rm -rf "$WEB" && mkdir -p "$WEB/src" "$WEB/assets/brand" "$WEB/assets/muse" "$WEB/kernel"
cp "$ROOT/apps/web/app.html" "$ROOT/apps/web/manifest.webmanifest" "$ROOT/apps/web/favicon.ico" "$ROOT/apps/web/pack-manifest.json" "$WEB/"
cp "$ROOT"/apps/web/kernel/* "$WEB/kernel/"
# Whole shared web source (other threads add modules; a fixed list silently drops them).
rsync -a --delete --exclude 'site.*' "$ROOT/apps/web/src/" "$WEB/src/"
cp "$ROOT"/apps/web/assets/brand/obb-*.svg "$ROOT"/apps/web/assets/brand/obb-*.png "$WEB/assets/brand/" 2>/dev/null || true
rm -f "$WEB/assets/brand/obb-og-1024.png"
cp "$ROOT"/apps/web/assets/muse/*.png "$ROOT"/apps/web/assets/muse/*.webp "$WEB/assets/muse/" 2>/dev/null || true
rm -f "$WEB/assets/muse/muse-icon-1024.png"
export ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
cd "$ROOT/apps/android"
./gradlew -q assembleSideloadDebug -PobbVersionCode="$(git -C "$ROOT" rev-list --count HEAD)"
ls -la app/build/outputs/apk/sideload/debug/*.apk
