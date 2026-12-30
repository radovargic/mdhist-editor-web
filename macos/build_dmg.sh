#!/bin/bash
# Zostaví MDhist.app cez build.sh a zabalí ju do inštalačného DMG. Nič neinštaluje.
# Použitie:  macos/build_dmg.sh [výstupný_priečinok]     (predvolene dist/ v koreni repozitára)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="${1:-$(dirname "$HERE")/dist}"; mkdir -p "$OUT"
STAGE="$(mktemp -d "${TMPDIR:-/tmp}/mdhist-dmg.XXXXXX")"; trap 'rm -rf "$STAGE"' EXIT
NO_REGISTER=1 "$HERE/build.sh" "$STAGE"
codesign --verify --strict "$STAGE/MDhist.app"
VERSION="$(plutil -extract CFBundleShortVersionString raw "$STAGE/MDhist.app/Contents/Info.plist")"
ln -s /Applications "$STAGE/Applications"
for f in README.txt PRECITAJ_MA.txt; do
  sed -e "s|@NAME@|MDhist|g" -e "s|@HOME@|https://github.com/radovargic/mdhist-editor-web|g" "$HERE/$f" > "$STAGE/$f"
done
DMG="$OUT/MDhist-$VERSION.dmg"; rm -f "$DMG"
for i in 1 2 3 4 5; do   # hdiutil občas hlási „Resource busy“
  hdiutil create -volname "MDhist" -srcfolder "$STAGE" -fs HFS+ -format UDZO -ov "$DMG" >/dev/null && break
  [ $i = 5 ] && exit 1; sleep 2
done
echo "Hotovo: $DMG"
