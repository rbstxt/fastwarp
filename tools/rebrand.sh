#!/bin/sh
# Turns the names RustWarp shows to people into FastWarp's. Run it after merging from rustwarp.
# Identifiers other code relies on (window.rustwarpHost, crate names, storage keys, RustWarpApp) stay,
# so that merging from rustwarp keeps working.
set -eu
cd "$(dirname "$0")/.."
git grep -lIz -e 'RustWarp' -e 'rbstxt/rustwarp' -e 'rustwarp\.1zworks\.com' -- crates web ':!web/blood' |
    xargs -0 perl -pi -e 'next if /keep-name/; s/RustWarp(?!App)/FastWarp/g; s#rbstxt/rustwarp\b#rbstxt/fastwarp#g; s/rustwarp\.1zworks\.com/fastwarp.1zworks.com/g'
# The translation tables are binary, but the two names are equally long.
git grep -laz 'RustWarp' -- 'crates/rw-i18n/data/*.bin' | LC_ALL=C xargs -0 perl -pi -e 's/RustWarp/FastWarp/g'
