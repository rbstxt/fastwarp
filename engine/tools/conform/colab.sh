#!/bin/sh
# Measures speed on a Google Colab GPU machine, from a fresh checkout of this repository with the engine's wasm in
# engine/dist: sh engine/tools/conform/colab.sh <part>/<of> [project ids...]
set -eu
cd "$(dirname "$0")/../.."
part=$1; shift
# Colab installs NVIDIA's libraries for CUDA only; without these files Chromium draws on the CPU.
mkdir -p /usr/share/glvnd/egl_vendor.d
echo '{"file_format_version":"1.0.0","ICD":{"library_path":"libEGL_nvidia.so.0"}}' > /usr/share/glvnd/egl_vendor.d/10_nvidia.json
export LD_LIBRARY_PATH=/usr/lib64-nvidia ANGLE=gl-egl
sh tools/ref/setup.sh > /dev/null
node tools/ref/build.mjs
(cd tools/ref && npx playwright-core install --with-deps --only-shell chromium > /dev/null)
CHROME=$(find ~/.cache/ms-playwright -type f \( -name headless_shell -o -name chrome-headless-shell \) | head -1)
export CHROME
ids=$(node -e '
  const [part, of] = process.argv[1].split("/").map(Number), given = process.argv.slice(2);
  const all = given.length ? given : Object.values(JSON.parse(require("fs").readFileSync("tools/corpus/projects.json"))).flat();
  console.log(all.filter((_, i) => i % of === part - 1).join(" "));' "$part" "$@")
node tools/corpus/fetch.mjs $ids > /dev/null
node tools/conform/real.mjs --gpu --frames 150 --skip 30 --limit 10000 --reps "${REPS:-3}" $ids
