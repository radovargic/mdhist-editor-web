#!/bin/bash
# Zostaví natívnu macOS aplikáciu MDhist.app z webového editora (index.html, style.css, js/)
# a zo Swift obalu v macos/MDhist. Predvolene ju nainštaluje do ~/Applications/MDhist.app.
#
# Použitie:  macos/build.sh [cieľový_priečinok]
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
DEST_DIR="${1:-$HOME/Applications}"
VERSION="$(sed -n "s/.*const APP_VERSION = '\([^']*\)'.*/\1/p" "$ROOT/js/app.js")"
BUILD_NO="$(git -C "$ROOT" rev-list --count HEAD 2>/dev/null || echo 1)"

# stavia sa mimo iCloud (rozšírené atribúty z iCloudu by pokazili podpis)
WORK="$(mktemp -d "${TMPDIR:-/tmp}/mdhist-build.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
APP="$WORK/MDhist.app"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/web"

echo "MDhist $VERSION (build $BUILD_NO)"

echo "• Swift…"
for arch in arm64 x86_64; do   # Apple Silicon aj Intel
  swiftc -O -swift-version 5 -target "$arch-apple-macos12.0" \
    -framework Cocoa -framework WebKit -framework UniformTypeIdentifiers \
    "$HERE/MDhist/main.swift" -o "$WORK/MDhist-$arch"
done
lipo -create "$WORK/MDhist-arm64" "$WORK/MDhist-x86_64" -output "$APP/Contents/MacOS/MDhist"

echo "• Info.plist…"
sed -e "s/__VERSION__/$VERSION/" -e "s/__BUILD__/$BUILD_NO/" "$HERE/MDhist/Info.plist" > "$APP/Contents/Info.plist"
printf 'APPL????' > "$APP/Contents/PkgInfo"

echo "• web…"
cp "$ROOT/index.html" "$ROOT/style.css" "$APP/Contents/Resources/web/"
cp -R "$ROOT/js" "$APP/Contents/Resources/web/js"

echo "• ikona…"
ICON="$WORK/MDhist.iconset"; mkdir -p "$ICON"
swift "$HERE/make_icon.swift" "$WORK/icon_1024.png" >/dev/null
for s in 16 32 128 256 512; do
  sips -z $s $s "$WORK/icon_1024.png" --out "$ICON/icon_${s}x${s}.png" >/dev/null
  d=$((s * 2)); sips -z $d $d "$WORK/icon_1024.png" --out "$ICON/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$ICON" -o "$APP/Contents/Resources/MDhist.icns"

echo "• podpis (ad-hoc)…"
xattr -cr "$APP"
codesign --force --sign - --timestamp=none "$APP"

echo "• inštalácia do $DEST_DIR…"
mkdir -p "$DEST_DIR"
if pgrep -f "$DEST_DIR/MDhist.app/Contents/MacOS/MDhist" >/dev/null; then
  echo "  MDhist beží – ukonči ju (⌘Q) a spusti build znova." >&2; exit 1
fi
rm -rf "$DEST_DIR/MDhist.app"
ditto "$APP" "$DEST_DIR/MDhist.app"
[ -n "${NO_REGISTER:-}" ] || /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$DEST_DIR/MDhist.app"
echo "Hotovo: $DEST_DIR/MDhist.app"
