# FastWarp Verification Harnesses (`tools/verify`)

Portable Playwright verification suites covering FastWarp's Wave 3 batches (`batch1`..`batch12`), deep batch extras (`extras/verify_b4..b12_extras.mjs`), Wave 4 parity checks (`extras/verify_w4_extras.mjs`), running-script glow and reporter value-bubble parity (`extras/verify_glow_parity.mjs`), and user-reported regression classes (`extras/verify_user_regressions.mjs`, see `docs/verify-coverage.md`).

## Prerequisites

- Built FastWarp web bundle (`web/dist`, or override via `RUSTWARP_BUILD_DIR` / `--build`)
- Playwright and `pngjs` installed in `tools/pixeldiff` (`npm --prefix tools/pixeldiff ci`)
- Optional: pinned Reference TurboWarp `scratch-gui` build at `tools/pixeldiff/out/scratch-gui/build` (or override via `TURBOWARP_BUILD_DIR`) for reference-comparison checks in `verify_b4_extras.mjs`, `verify_b7_extras.mjs`, `verify_user_regressions.mjs` and `verify_glow_parity.mjs`

## Which document does a check open?

Since PR #102 (`be5f7f5e`, `web/routing.js`) the web build matches turbowarp.org's routing:

| URL | Document / mode |
| --- | --- |
| `/` | player-only **homepage** (default project, project input, footer) |
| `/editor` | editor — the file is `editor.html` |
| `/<id>` | project page (player) |
| `/<id>/editor` | editor for that project |
| `/addons`, `/embed`, `/fullscreen` | the `addons.html` / `embed.html` / `fullscreen.html` documents |
| `?player=1`, `?embed`, `?fullscreen` on `/` | the same player/embed/fullscreen modes |

Every harness here runs against a **static file server** (`tools/pixeldiff/static-site.mjs` and the
`serve.py` snippets in `.github/workflows`), which only answers the real files — unlike Cloudflare
Pages, which 308-canonicalises `/editor.html` to `/editor`. So:

- editor checks open `${baseUrl}editor.html` (add `?locale=` / `?lang=` / `?size=` / `?fps=` after it);
- `addons.html`, `?player=1`, `?embed`, `?fullscreen` and the homepage keep their own URLs;
- reference TurboWarp builds keep their own `editor.html` entry point
  (`tools/pixeldiff/reference-source.mjs`).

`tools/verify/helpers.mjs` exports `EDITOR_PAGE = 'editor.html'` and `editorUrl(baseUrl, search)`
for new harnesses. A check that opens the bare site root and expects the editor menu bar, workspace,
sprite pane or modals will silently compare the homepage instead — that is what turned
`Variant pixel parity` into 43/43 failing cases after PR #102 merged.

## Running Locally

```sh
# Run all batch suites (writes report + artifacts under tools/verify/out/)
node tools/verify/verify_batches.mjs --suite=all

# Run a single batch without screenshots
node tools/verify/verify_batches.mjs --suite=batch6 --no-screenshots

# Run an individual deep extra harness
node tools/verify/extras/verify_b4_extras.mjs --out=tools/verify/out/b4.json
node tools/verify/extras/verify_b7_extras.mjs --no-ref --out tools/verify/out/b7.json
node tools/verify/extras/verify_w4_extras.mjs --no-shots --out tools/verify/out/w4.json
node tools/verify/extras/verify_glow_parity.mjs --out tools/verify/out/glow.json
```

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `RUSTWARP_BUILD_DIR` | `<repo>/web/dist` | Path to the built FastWarp `web/dist` directory |
| `TURBOWARP_BUILD_DIR` | `<repo>/tools/pixeldiff/out/scratch-gui/build` | Path to the optional Reference TurboWarp build |
| `VERIFY_OUT_DIR` | `<repo>/tools/verify/out` | Default output directory for JSON reports and screenshots |
| `SOMATO_SB3_PATH` | *(unset)* | Optional path to a local Somato Labyrinth `.sb3` fixture for `batch2`'s playback benchmark; skipped cleanly when unset or missing |
| `VERIFY_GPU_ARGS` / `SMOKE_GPU_ARGS` | `--enable-unsafe-swiftshader --enable-unsafe-webgpu` | Space-separated Chromium GPU flags (set to SwiftShader Vulkan/WebGPU flags on headless Linux CI) |
| `CHROMIUM_PATH` | *(Playwright managed)* | Optional custom Chromium executable path |

## GitHub Actions

`.github/workflows/verify.yml` is started by hand (`workflow_dispatch`) and runs each check as
its own job so nothing waits behind one long job:

1. **`deps`** caches Playwright's Chromium and the Noto CJK fonts used by every browser job.
2. **`build-web`** reuses the `web-dist` artifact from the newest successful Build run of the same
   commit when it exists; otherwise it builds `web/dist` the same way Build does.
3. **`build-reference`** restores or builds the pinned Reference TurboWarp `scratch-gui` bundle
   (`28132778f766e97d1cc7553bc5e4f269c6737bb8`) with `actions/cache`.
4. **`verify-batches`** runs one job per `batch1`..`batch12` suite (use `-f suite=batch6` to narrow
   a dispatch to one suite), **`verify-extras`** runs one job per extras harness, and
   **`verify-zoom-pixeldiff`** splits the matrices into `light-en`, `light-ja`, `dark-en` and
   `dark-ja` jobs. Reports and screenshots are uploaded as artifacts.

```sh
gh workflow run verify.yml
gh workflow run verify.yml -f only=extras -f extras="vreg spl"
gh workflow run verify.yml -f only=zoom-pixeldiff
gh workflow run verify.yml -f only=crash
```

The `only` input (`all` | `batches` | `extras` | `zoom-pixeldiff` | `crash`) skips the other job
families; `extras` narrows the extras matrix by id, and `suite` narrows the batch matrix.
`build_reference` controls whether the reference build is produced when it is not cached.

### Reading zoom-pixeldiff region numbers

```sh
gh workflow run verify.yml --ref <branch> -f only=zoom-pixeldiff
gh run download <run-id> -n verify-zoom-pixeldiff-light-en
cat tools/verify/out/zoom-pixeldiff/light-en/summary.md
```
