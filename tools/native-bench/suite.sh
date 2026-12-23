#!/bin/sh
# ScratchBench's performance suite (github.com/gradylink/scratch-bench, MIT), unpacked as project.json + assets.
# The same steps as "Build the suite" in .github/workflows/scratchbench.yml.
# usage: sh tools/native-bench/suite.sh OUTDIR   (OUTDIR must lie outside the repository: project files are never committed)
set -eu
[ $# -eq 1 ] || { echo "usage: $0 OUTDIR" >&2; exit 2; }
repo=$(cd "$(dirname "$0")/../.." && pwd)
mkdir -p "$1"; out=$(cd "$1" && pwd)
case "$out/" in "$repo"/*) echo "OUTDIR must be outside $repo" >&2; exit 2;; esac
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
git init -q "$tmp/bench" && cd "$tmp/bench"
commit=$(git ls-remote https://github.com/gradylink/scratch-bench main | cut -f1)
git fetch -q --depth 1 https://github.com/gradylink/scratch-bench "$commit"
git checkout -q FETCH_HEAD
mkdir "$tmp/fractch" && cd "$tmp/fractch" && npm install -s --ignore-scripts --no-audit --no-fund fractch@0.9 >/dev/null
./node_modules/.bin/fractch to "$tmp/suite.sb3" from "$tmp/bench/performance/project"
rm -rf "$out/assets" "$out/project.json"; mkdir -p "$out/assets"
unzip -q "$tmp/suite.sb3" -d "$out/assets" && mv "$out/assets/project.json" "$out/"
echo "$commit" > "$out/COMMIT"
echo "scratch-bench $(git -C "$tmp/bench" log -1 --format='%H %s')"
echo "suite in $out ($(ls "$out/assets" | wc -l) assets)"
