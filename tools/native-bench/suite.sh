#!/bin/sh
# A test project unpacked as project.json + assets/, with the .sb3 itself beside them as suite.sb3:
#   performance  ScratchBench's performance suite (github.com/gradylink/scratch-bench, MIT), as in .github/workflows/scratchbench.yml
#   parity       Scratch Parity Test (git.rotur.dev/Mist/scratch-parity), as in .github/workflows/parity.yml
# usage: sh tools/native-bench/suite.sh OUTDIR [performance|parity]   (OUTDIR must lie outside the repository: project files are never committed)
#   SCRATCH_BENCH=DIR in the environment takes scratch-bench from an existing clone.
set -eu
[ $# -ge 1 ] && [ $# -le 2 ] || { echo "usage: $0 OUTDIR [performance|parity]" >&2; exit 2; }
suite=${2:-performance}
here=$(cd "$(dirname "$0")" && pwd); repo=$(cd "$here/../.." && pwd)
mkdir -p "$1"; out=$(cd "$1" && pwd)
case "$out/" in "$repo"/*) echo "OUTDIR must be outside $repo" >&2; exit 2;; esac
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
case "$suite" in
performance)
  if [ -n "${SCRATCH_BENCH:-}" ]; then src=$(cd "$SCRATCH_BENCH" && pwd); else
    src=$tmp/src; git init -q "$src"
    git -C "$src" fetch -q --depth 1 https://github.com/gradylink/scratch-bench "$(git ls-remote https://github.com/gradylink/scratch-bench main | cut -f1)"
    git -C "$src" checkout -q FETCH_HEAD
  fi
  project=$src/performance/project
  # A changed scoring is worth knowing about, but it does not make the measurements wrong.
  node "$here/scoring.mjs" "$src" || echo "::warning::ScratchBench has changed its scoring; update tools/native-bench/scoring.mjs";;
parity) src=$tmp/src; git clone -q --depth 1 https://git.rotur.dev/Mist/scratch-parity.git "$src"; project=$src/project;;
*) echo "unknown suite $suite" >&2; exit 2;;
esac
mkdir "$tmp/fractch" && cd "$tmp/fractch" && npm install -s --ignore-scripts --no-audit --no-fund fractch@0.9 >/dev/null
./node_modules/.bin/fractch to "$tmp/suite.sb3" from "$project"
rm -rf "$out/assets" "$out/project.json" "$out/suite.sb3"; mkdir -p "$out/assets"
if command -v unzip >/dev/null; then unzip -q "$tmp/suite.sb3" -d "$out/assets"
else "$SYSTEMROOT/System32/tar.exe" -xf "$tmp/suite.sb3" -C "$out/assets"; fi # Git for Windows has no unzip
mv "$out/assets/project.json" "$out/" && mv "$tmp/suite.sb3" "$out/"
git -C "$src" rev-parse HEAD > "$out/COMMIT"
echo "$suite $(git -C "$src" log -1 --format='%H %s')"
echo "suite in $out ($(ls "$out/assets" | wc -l) assets, $(wc -c < "$out/suite.sb3") bytes as .sb3)"
