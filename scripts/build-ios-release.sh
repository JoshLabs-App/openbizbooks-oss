#!/bin/zsh
# 用途：构建、签名并导出 OpenBizBooks App Store Release IPA（Bundle ID: ca.joshmoney.app）。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION_NAME="${IOS_MARKETING_VERSION:-3.0.0}"
BUILD_NUMBER="${IOS_BUILD_NUMBER:-43}"
TEAM_ID="${IOS_TEAM_ID:-AJ2998VZH6}"
BUNDLE_ID="${IOS_BUNDLE_ID:-ca.joshmoney.app}"

zsh "$ROOT/scripts/build-web.sh" >/dev/null
WEB="$ROOT/apps/ios/OpenBizBooks/Web"
rm -rf "$WEB" && mkdir -p "$WEB/src" "$WEB/assets/brand" "$WEB/assets/muse"
cp "$ROOT/apps/web/app.html" "$ROOT/apps/web/manifest.webmanifest" "$ROOT/apps/web/favicon.ico" "$ROOT/apps/web/pack-manifest.json" "$WEB/"
cp -R "$ROOT/apps/web/kernel" "$WEB/kernel"
rsync -a --delete --exclude 'site.*' "$ROOT/apps/web/src/" "$WEB/src/"
cp "$ROOT"/apps/web/assets/brand/obb-*.svg "$ROOT"/apps/web/assets/brand/obb-*.png "$WEB/assets/brand/" 2>/dev/null || true
rm -f "$WEB/assets/brand/obb-og-1024.png"
cp "$ROOT"/apps/web/assets/muse/*.png "$ROOT"/apps/web/assets/muse/*.webp "$WEB/assets/muse/" 2>/dev/null || true
rm -f "$WEB/assets/muse/muse-icon-1024.png"

cd "$ROOT/apps/ios" && xcodegen -q
node "$ROOT/scripts/ios-ensure-signing.mjs"

MANIFEST="$ROOT/apps/ios/.local-signing/manifest.json"
PROFILE_NAME="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$MANIFEST','utf8')).profileName)")"
PROFILE_UUID="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$MANIFEST','utf8')).profileUuid)")"

ARCHIVE="$ROOT/apps/ios/build/OpenBizBooks-Release.xcarchive"
EXPORT_DIR="$ROOT/apps/ios/build/export-appstore"
EXPORT_PLIST="$ROOT/apps/ios/build/ExportOptions-appstore.plist"
rm -rf "$ARCHIVE" "$EXPORT_DIR"
mkdir -p "$ROOT/apps/ios/build"

cat > "$EXPORT_PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>method</key>
	<string>app-store-connect</string>
	<key>teamID</key>
	<string>${TEAM_ID}</string>
	<key>signingStyle</key>
	<string>manual</string>
	<key>uploadSymbols</key>
	<true/>
	<key>provisioningProfiles</key>
	<dict>
		<key>${BUNDLE_ID}</key>
		<string>${PROFILE_NAME}</string>
	</dict>
</dict>
</plist>
PLIST

echo "-> Archiving OpenBizBooks ${VERSION_NAME} (${BUILD_NUMBER}) for ${BUNDLE_ID}..."
xcodebuild \
  -project "$ROOT/apps/ios/OpenBizBooks.xcodeproj" \
  -scheme OpenBizBooks \
  -configuration Release \
  -destination "generic/platform=iOS" \
  -archivePath "$ARCHIVE" \
  MARKETING_VERSION="$VERSION_NAME" \
  CURRENT_PROJECT_VERSION="$BUILD_NUMBER" \
  CODE_SIGN_STYLE=Manual \
  CODE_SIGN_IDENTITY="Apple Distribution" \
  PROVISIONING_PROFILE_SPECIFIER="$PROFILE_UUID" \
  DEVELOPMENT_TEAM="$TEAM_ID" \
  archive -quiet

echo "-> Exporting App Store IPA..."
xcodebuild \
  -exportArchive \
  -archivePath "$ARCHIVE" \
  -exportPath "$EXPORT_DIR" \
  -exportOptionsPlist "$EXPORT_PLIST" -quiet

IPA_SRC="$(find "$EXPORT_DIR" -maxdepth 1 -name '*.ipa' | head -1)"
[[ -f "$IPA_SRC" ]] || { echo "Missing exported IPA in $EXPORT_DIR" >&2; exit 1; }
mkdir -p "$ROOT/dist/mobile"
DEST="$ROOT/dist/mobile/openbizbooks-ios-${VERSION_NAME}-${BUILD_NUMBER}.ipa"
cp -f "$IPA_SRC" "$DEST"
ls -lh "$DEST"

TMP_CHECK="$(mktemp -d)"
trap 'rm -rf "$TMP_CHECK"' EXIT
unzip -q "$DEST" -d "$TMP_CHECK"
APP_PLIST="$TMP_CHECK/Payload/OpenBizBooks.app/Info.plist"
echo "-> Verifying IPA Info.plist:"
/usr/libexec/PlistBuddy -c "Print :CFBundleIdentifier" "$APP_PLIST"
/usr/libexec/PlistBuddy -c "Print :CFBundleDisplayName" "$APP_PLIST"
/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "$APP_PLIST"
/usr/libexec/PlistBuddy -c "Print :CFBundleVersion" "$APP_PLIST"
