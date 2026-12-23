#!/bin/sh
# Copies Bloodwarp into web/blood/engine. usage: tools/update-bloodwarp.sh <built checkout of bloodwarp>
set -eu
from=$(cd "$1" && pwd)
to=$(cd "$(dirname "$0")/.." && pwd)/web/blood/engine
[ -f "$from/dist/rt.wasm" ] && [ -f "$from/dist/bwc.wasm" ] || { echo "run sh build.sh in $from first" >&2; exit 1; }
rm -rf "$to"
mkdir -p "$to/host" "$to/dist"
for name in audio extensions imports input interpolate loader monitors net runtime scheduler targets values zip; do
    cp "$from/web/host/$name.js" "$to/host/"
done
cp "$from/web/host/music.pack" "$to/host/"
cp -R "$from/web/render" "$to/render"
cp "$from/dist/rt.wasm" "$from/dist/bwc.wasm" "$to/dist/"
cp -R "$from/LICENSES" "$to/LICENSES"
printf 'https://github.com/rbstxt/bloodwarp\n%s\n' "$(git -C "$from" describe --always --dirty --abbrev=40)" > "$to/SOURCE"
