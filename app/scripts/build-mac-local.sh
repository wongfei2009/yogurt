#!/bin/sh
# A Mac installer to try on this Mac, without a certificate: app/dist/Yogurt-mac-arm64.dmg
# Signed ad hoc (electronFuses.resetAdHocDarwinSignature), not notarized: other Macs ask before opening it.
# It has no update feed (publish: null), so it never offers the release feed's version in place of this build.
# For a signed, notarized installer to share, use scripts/release-mac.sh.
set -e
cd "$(dirname "$0")/.."
APP=dist/mac-arm64/Yogurt.app
CONFIG=$(mktemp "${TMPDIR:-/tmp}/yogurt-local-build.XXXXXX")
trap 'rm -f "$CONFIG"' EXIT
node -e "console.log(JSON.stringify({ extends: require('node:path').resolve('electron-builder.yml'), publish: null }))" > "$CONFIG"
rm -rf dist
node scripts/notification-native.mjs
sh scripts/native.sh
npx electron-vite build
CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --mac --publish never --config "$CONFIG" -c.dmg.sign=false
node scripts/mac-uuid.cjs "$APP"
node scripts/asar-check.mjs "$APP/Contents/Resources/app.asar"
# a signature that doesn't match the executable makes an Apple silicon Mac kill the app as it starts
codesign --verify --deep --strict "$APP"
[ ! -e "$APP/Contents/Resources/app-update.yml" ] || { echo 'a local build must not have an update feed' >&2; exit 1; }
pnpm exec electron-fuses read --app "$APP" | grep -q "RunAsNode is Disabled" || { echo "Electron's fuses aren't set" >&2; exit 1; }
echo "Unsigned (ad hoc), no update feed: $(pwd)/dist/Yogurt-mac-arm64.dmg"
