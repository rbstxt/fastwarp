#!/bin/sh
# bundle.sh BINARY "FastWarp Native Player.app" [VERSION [LICENSES]]: puts the program into an app that macOS can open. Signed for this
# computer only ("ad hoc"): others have to allow it once in the system settings.
set -e
here=$(cd "$(dirname "$0")" && pwd) binary=$1 app=$2 version=$3 licenses=$4
rm -rf "$app" && mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp "$binary" "$app/Contents/MacOS/fastwarp-native-player" && strip "$app/Contents/MacOS/fastwarp-native-player"
cp "$here/Info.plist" "$app/Contents/"
[ -z "$version" ] || plutil -replace CFBundleShortVersionString -string "$version" "$app/Contents/Info.plist"
[ -z "$licenses" ] || cp -R "$licenses" "$app/Contents/Resources/Licenses"
work=$(mktemp -d) && mkdir "$work/icon.iconset"
qlmanage -t -s 1024 -o "$work" "$here/../../../../assets/icon.svg" > /dev/null 2>&1
for size in 16 32 128 256 512; do
  sips -z $size $size "$work/icon.svg.png" --out "$work/icon.iconset/icon_${size}x$size.png" > /dev/null
  sips -z $((size * 2)) $((size * 2)) "$work/icon.svg.png" --out "$work/icon.iconset/icon_${size}x$size@2x.png" > /dev/null
done
iconutil -c icns -o "$app/Contents/Resources/icon.icns" "$work/icon.iconset"
rm -r "$work"
codesign --force --sign - "$app"
