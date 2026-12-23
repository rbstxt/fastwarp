# Replay, parity and self-made benchmarks

Measurement and conformance tools for the engine. None of them changes the engine; they drive the
same pages as `real.mjs` and `scratchbench.mjs`.

## Replay of scratch-bench recordings

`replay-page.js` implements the replay protocol in scratch-bench's `projects/REPLAY.md`: virtual
clock at the recording's frame rate, sfc32 random numbers seeded with `seed(1)`, exactly the
recorded passes and inputs per frame, checkpoints with the state hash, and script time kept apart
from stage drawing and waiting for the GPU. It runs against both the TurboWarp reference
(`tools/ref/index.html`) and FastWarp (`web/index.html?headless`). Where the protocol lives in the
runtime patch (`runtimes/replay.js`, `runtimes/chromium/index.html`), the relevant parts are
adapted from scratch-bench under the MIT license (Copyright (c) 2026 Grady Link); the full notice
is at the top of `replay-page.js`.

`replay.mjs` runs one or more projects from a scratch-bench manifest in both engines, alternating
which engine goes first, replays a recording, reports script ms, draw ms, frame ms, frames reached,
drift, the state hash at every checkpoint, and the first checkpoint where the state differs (target
and field/variable). A frame still running 3 seconds past the recording's real-time budget is cut
into a bound, as in scratch-bench's `replay-runner.mjs`.

The workflow `.github/workflows/replay.yml` fetches scratch-bench at the pinned commit
`2e07c81779cbc4d4af0880df99f39cae0358e2cb` (branch `project-speed`) and each project from
`blobs.turbowarp.xyz/benchmarks/v1/<sha256>.sb3` at the SHA-256 in its manifest, into the
git-ignored `engine/corpus/` for the duration of the job. Neither projects nor recordings are
committed, cached or uploaded; only result JSON is uploaded.

Note: the pinned scratch-bench branch describes `projects/state-check/` in `REPLAY.md`, but its
tree contains only `projects/state-check/recording.json` (no `project.json`, no `project.sb3`).
`statecheck.mjs` generates a stand-in with the same edge cases for this repository's own state
hash check, and `tests/host/replay-state.mjs` pins `stateHash` to scratch-bench's synthetic
snapshot `76e285c6`.

## Scratch parity suite

`parity-diff.mjs` runs the parity project once in one engine (manual stepping at 30 fps) and saves
its output list; `parity-diff-summary.mjs` lists groups and tests that fail only in FastWarp. The
workflow (`parity-diff.yml`) fetches the project from
`https://git.rotur.dev/Mist/scratch-parity` at `10f1487f90545779eb29e1c4944459a62263cfdf` and
builds its sb3 with `fractch` inside the job. No license file was found in that repository's tree
at the pinned commit, so its sources are neither committed nor uploaded. The simpler
`parity.mjs` / `parity.yml` from main run the same suite without the per-test difference list.

## Self-made problems

`own-projects.mjs` writes 13 projects in the engine's own project builder: CHIP-8 interpreter,
fluid advection-diffusion, A*, N-body gravity, software 3D rasteriser, ray-traced spheres, lexer
and expression evaluator, run-length text encoding, binary min-heap, circular queue server, merge
sort, big integer factorial and matrix multiplication. Each is written from scratch (no
ScratchBench project source), runs as a warp procedure, writes its answer to the `answers` list,
and has an independent JavaScript answer checked by `ownbench.mjs`. The runner alternates
TurboWarp and FastWarp for every measurement, measures script time with drawing disabled, and
reports the TurboWarp / FastWarp ratio. `.github/workflows/ownbench.yml` measures the problems in
three parallel jobs and merges them in a fourth.
