#!/bin/zsh
# 用途：编译 Android 新版 APK，上传至 GitHub Releases（稳定高速 CDN），并更新 R2 latest.json 触发端内自动升级。
# Publishes the Android app for in-app self-update (AppUpdater.kt):
#   1) builds the APK (versionCode = git commit count),
#   2) uploads the binary to GitHub Releases (JoshLabs-App/openbizbooks-releases),
#   3) writes the tiny latest.json (with downloadUrl + sha256) to R2 last so phones only
#      see a release once the APK is fully downloadable.
# Production release: run automatically once changes pass required verification.
#   zsh scripts/publish-android.sh "这次更新的说明"
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SKIP_BUILD=0
if [[ "${1:-}" == "--skip-build" ]]; then
  SKIP_BUILD=1
  shift
fi
NOTES="${1:-修复与改进。}"
RELEASE_REPO="${OBB_ANDROID_RELEASE_REPO:-JoshLabs-App/openbizbooks-releases}"

if [[ "$SKIP_BUILD" != "1" ]]; then
  zsh "$ROOT/scripts/build-android.sh" >/dev/null
fi
CODE="$(git -C "$ROOT" rev-list --count HEAD)"
VERSION="0.1.$CODE"
TAG="v$VERSION"
APK="$ROOT/apps/android/app/build/outputs/apk/debug/app-debug.apk"
FILE="obb-$CODE.apk"
SHA="$(shasum -a 256 "$APK" | cut -d' ' -f1)"
SIZE="$(stat -f %z "$APK")"
COMMIT="$(git -C "$ROOT" rev-parse --short HEAD)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

cp "$APK" "$TMP/$FILE"
if gh release view "$TAG" --repo "$RELEASE_REPO" >/dev/null 2>&1; then
  gh release upload "$TAG" "$TMP/$FILE" --repo "$RELEASE_REPO" --clobber
else
  gh release create "$TAG" "$TMP/$FILE" \
    --repo "$RELEASE_REPO" \
    --title "OpenBizBooks Android $VERSION" \
    --notes "$NOTES (commit $COMMIT, sha256 $SHA)"
fi

DOWNLOAD_URL="https://github.com/$RELEASE_REPO/releases/download/$TAG/$FILE"

python3 -c 'import json,sys; print(json.dumps({"versionCode":int(sys.argv[1]),"versionName":sys.argv[2],"file":sys.argv[3],"sha256":sys.argv[4],"size":int(sys.argv[5]),"notes":sys.argv[6],"commit":sys.argv[7],"downloadUrl":sys.argv[8]}, ensure_ascii=False))' \
  "$CODE" "$VERSION" "$FILE" "$SHA" "$SIZE" "$NOTES" "$COMMIT" "$DOWNLOAD_URL" > "$TMP/latest.json"

BASE_NODE_OPTS="${NODE_OPTIONS:-}"
CF_PATCH_FLAG=""
[[ -f "$HOME/bin/cf-wrangler-net.mjs" ]] && CF_PATCH_FLAG="--import=file://$HOME/bin/cf-wrangler-net.mjs"
cd "$ROOT/workers/obb-cloud"
REMOTE_FLAG=()
if WRANGLER_SEND_METRICS=false npx wrangler r2 object put --help 2>&1 | grep -q -- '--remote'; then
  REMOTE_FLAG=(--remote)
fi
attempt=1
while true; do
  if (( attempt == 2 )); then
    NET_FLAG="$CF_PATCH_FLAG --no-network-family-autoselection --dns-result-order=ipv4first"
  else
    NET_FLAG="$CF_PATCH_FLAG --no-network-family-autoselection"
  fi
  if NODE_OPTIONS="$NET_FLAG $BASE_NODE_OPTS" WRANGLER_SEND_METRICS=false npx wrangler r2 object put "openbizbooks-ledgers/releases/android/latest.json" --file "$TMP/latest.json" \
    --content-type application/json "${REMOTE_FLAG[@]}"; then
    break
  fi
  if (( attempt >= 3 )); then
    echo "ERROR: R2 latest.json upload failed after 3 attempts" >&2
    exit 1
  fi
  sleep $((attempt * 2))
  attempt=$((attempt + 1))
done

echo "==> published $FILE ($SIZE bytes, sha256 $SHA) via $DOWNLOAD_URL"
curl -fsS https://cloud.openbizbooks.com/v1/app/android/latest; echo
