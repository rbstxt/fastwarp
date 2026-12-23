#!/bin/sh
# Publishes a web build in two steps, so that nobody opens a page whose files have not arrived yet:
# Cloudflare takes a while to spread new files, and a page can get ahead of them.
#   1. the page that is live now, plus the new files
#   2. the new page, plus the previous release's hashed files for tabs that are still open
# usage: deploy/release.sh <new build> <build that is live now>    (both as downloaded, unmodified)
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
new=$(cd "$1" && pwd); live=$(cd "$2" && pwd); out=$root/web/dist
site=${SITE:-https://fastwarp.1zworks.com}
test -f "$new/index.html"; test -f "$live/index.html"
case "$out" in "$new"|"$live") echo "keep both builds outside web/dist: it is rewritten" >&2; exit 1;; esac

# fill <page> <extra> <names>: web/dist becomes <page>, plus the files only <extra> has whose name matches
fill() {
    rm -rf "$out"; cp -R "$1" "$out"
    (cd "$2" && find . -type f) | grep -E "$3" | while IFS= read -r file; do
        test -e "$out/$file" && continue
        mkdir -p "$out/$(dirname "$file")"; cp "$2/$file" "$out/$file"
    done
}

echo "1/2 new files"
fill "$live" "$new" '.'
(cd "$root" && ${WRANGLER:-npx wrangler} deploy)

fresh=$(cd "$new" && find . -type f \( -name '*.js' -o -name '*.wasm' \) | sed 's#^\./##' | while IFS= read -r file; do
    test -e "$live/$file" || echo "$file"; done)
good=0; tries=0
while [ "$good" -lt 3 ]; do
    tries=$((tries + 1)); [ "$tries" -le 30 ] || { echo "the new files did not arrive; the old page is still live" >&2; exit 1; }
    missing=0
    for file in $fresh; do
        code=$(curl -s -m 20 -I -o /dev/null -w '%{http_code}' "$site/$file" || true)
        [ "$code" = 200 ] || missing=$((missing + 1))
    done
    if [ "$missing" = 0 ]; then good=$((good + 1)); else good=0; echo "waiting for $missing files"; fi
    sleep 5
done

echo "2/2 new page"
fill "$new" "$live" '[./][0-9a-f]{16,}\.[^/]*$'
(cd "$root" && ${WRANGLER:-npx wrangler} deploy)
