# Pixel parity

FastWarp aims to draw the editor pixel-for-pixel like the pinned Reference TurboWarp build. This page records the
measurement method, the structural differences that remain, and the tools used to check parity.

## Measurement methodology

- **Viewport & profile:** `1280×720` CSS px at `devicePixelRatio = 1`, default block workspace zoom `0.675`,
  TurboWarp default red accent (`light` + `blocks: three` and `dark` + `blocks: dark`), English (`en`) and
  Japanese (`ja`) locales, default-enabled addons disabled.
- **Capture & diff harness:** `tools/verify/verify_zoom_pixeldiff.mjs` captures paired Reference TurboWarp
  (`ref.png`) and FastWarp (`rw.png`) screenshots across `theme × locale × zoom` with CSS animations/transitions
  paused and carets hidden.
- **Per-region breakdown helper:** `tools/verify/region_diff.mjs` partitions any `ref.png`/`rw.png` pair (or a
  full `--shots=<dir>` directory) into the canonical UI regions and outputs `>16/255`%, `>64/255`%, exact%, diff
  share%, MAE, and RMSE:

```sh
node tools/verify/region_diff.mjs ref.png rw.png
node tools/verify/region_diff.mjs --shots=tools/verify/out/zoom-pixeldiff/shots --filter=zdefault
```

- **Metric definition:** A pixel counts toward `>16/255` if `max(|ΔR|, |ΔG|, |ΔB|, |ΔA|) > 16`, matching
  `tools/pixeldiff/diff.mjs` and `tools/verify/verify_zoom_pixeldiff.mjs`. Pixels with `>64/255` isolate
  geometry/alignment shifts and missing elements from subpixel anti-aliasing.

## Structural differences

The parity audit at commit `e455314` (before the move to this repository) separated fixable geometry and colour drift from
the differences that come from drawing the same UI with different engines. The growth areas it found (category
rail height, Japanese sprite-info height, backpack bar, menu-bar title width and save-status inset) were fixed;
later measurements are in git history. The two remaining classes are the structural floor:

4. **Font / Text Rasterization (Structural — Irreducible Cross-Engine Floor):**
   - FastWarp rasterizes GUI and block text via `CanvasRenderingContext2D` into premultiplied RGBA textures uploaded to WebGPU/egui, whereas Reference TurboWarp renders HTML/SVG text directly through Chromium's Skia pipeline with LCD/subpixel hinting. Even at exact pixel coordinates, glyph edges differ along 1px strokes (`~1.2–1.8%` in `workspace` for `en`, `~1.8–2.5%` for `ja` CJK glyphs).
5. **Vector / Bezier & Rounded-Corner Anti-Aliasing (Structural — Irreducible Floor):**
   - Tessellated egui/WGSL geometry (`rw-blocks` SDF/mesh paths, rounded pills, circular buttons) vs Chromium Skia SVG Bezier rasterization contributes `~0.3–1.0%` across chrome panels and `~1.5–2.2%` across dense flyout blocks.

The two quoted lines above keep the historical product name because
`tools/verify/zoom_pixeldiff_structural.json` matches them verbatim in `--self-test`.

## Region goal and ratchet ceilings

`tools/verify/verify_zoom_pixeldiff.mjs` runs over all 20 matrix cases (5 zooms × light/dark × en/ja) and reports
the canonical regions of `tools/verify/region_diff.mjs` plus `full` (1280×720) for every case, not only the default
zoom.

- **Goal.** Every (case, region) pair at or below **0.5%** `>16/255`, except the pairs in the structural
  allow-list below. The step summary prints `N of M (case, region) pairs at or below 0.5% (excluding K structural)`;
  the tables report measured percentages only, never a parity label.
- **Region matrix.** The report contains a 20×12 table of `>16/255` percentages (one row per case, one column per
  region plus `full`, with a trailing per-case maximum), a per-region maximum table (worst case per region), and
  the 15 worst (case, region) pairs. A bold cell exceeds its ratchet ceiling; `‡` marks a structural pair.
- **Ratchet ceilings.** `tools/verify/zoom_pixeldiff_ceilings.json` stores one ceiling per (case, region),
  initialised as `ceil(measured + 0.25 pt to 0.01)` from a measured run and never raised. The `workspace` region
  is additionally capped by `RATCHET_MAX_WORKSPACE_DIFF_PCT` in the script, so re-initialising can only tighten
  it. A pair above its ceiling fails the run. Rebuild the table from an artifact report with:

  ```sh
  node tools/verify/verify_zoom_pixeldiff.mjs --init-ceilings \
      --from-report=tools/verify/out/zoom-pixeldiff/report.json \
      --md=/tmp/zoom-pixeldiff.md --out=/tmp/zoom-pixeldiff.json
  ```

  `--init-ceilings` refuses to write a partial table: the report must cover the full 20 × 12 matrix. Until the
  table is initialised the run reports the missing pairs instead of failing them.
- **Structural allow-list.** `tools/verify/zoom_pixeldiff_structural.json` lists the (case, region) pairs whose
  residual difference this document records as a cross-engine structural floor. They are reported separately with
  their reason and quoted doc line, excluded from the goal count, and still ratcheted. It contains exactly two
  entries, `workspace` and `flyout`, quoting the two structural classes above (`--self-test` fails when a quoted
  line no longer matches this file). The menu-bar `FastWarp GitHub` label and the `TWSaveStatus` difference are
  intentional or host-state differences, not structural, so `menu_bar` stays counted toward the goal.

### Ceilings from the full-matrix run

[Run 46186334921](https://github.com/rbstxt/rustwarp/actions/runs/46186334921) (before the move to this repository) measured
the full 20 × 12 matrix under the canonical conditions above (1280×720 CSS px, DPR 1, Chromium, English/Japanese,
light/dark, five zoom levels). Every (case, region) row in `tools/verify/zoom_pixeldiff_ceilings.json` comes from
that report with `ceiling = min(previous, ceil(measured + 0.25 pt to 0.01))`: 172 of 240 pairs tightened, 68 were
already at the measurement floor, 0 raised. `RATCHET_MAX_WORKSPACE_DIFF_PCT` mirrors the `workspace` column.

| Region | Worst measured (case) | Max ceiling before | Max ceiling after | Pairs tightened | Residual floor / note |
| --- | ---: | ---: | ---: | ---: | --- |
| `menu_bar` | 7.19% (`dark_ja_z2.0`) | 9.67% | 7.45% | 20/20 | Intentional `FastWarp GitHub` link vs TurboWarp `Feedback`, the `TWSaveStatus` host-state difference, and Canvas2D-vs-Skia glyph edges. |
| `tabs_bar` | 0.07% (`light_ja_zmin`) | 2.27% | 0.32% | 20/20 | Glyph-edge AA on the tab fill. |
| `stage_header` | 0.90% (`light_en_zmin`) | 1.24% | 1.15% | 20/20 | `resvg`-vs-Skia SVG anti-aliasing on the green flag / stop / fullscreen icons; no layout shift. |
| `category_rail` | 0.15% (`light_ja_zmin`) | 1.05% | 0.40% | 20/20 | Icon AA plus `ja` label wrapping at the 60px rail width. |
| `flyout` | 3.75% (`dark_ja_zmin`) | 4.01% | 4.01% | 5/20 | Structural: dense Bezier block outlines (egui/WGSL vs Skia SVG) under the text rasterization floor. |
| `workspace` | 2.86% (`light_ja_zdefault`) | 3.13% | 3.12% | 11/20 | Structural text rasterization floor (Canvas2D grayscale vs Chromium LCD), worst at the default 0.675 zoom. |
| `backpack_bar` | 0.00% (`light_en_zmin`) | 3.05% | 0.25% | 20/20 | Empty backpack: the bar is pixel-identical; ceiling is the 0.25 pt headroom. |
| `stage` | 0.03% (`dark_en_zmin`) | 0.28% | 0.28% | 0/20 | Stage canvas is the shared scratch-render output. |
| `sprite_info` | 0.64% (`dark_en_zmin`) | 3.76% | 0.90% | 16/20 | Label anti-aliasing plus the show/hide toggle icon edges. |
| `sprite_list` | 0.49% (`dark_ja_z2.0`) | 2.07% | 0.74% | 20/20 | Tile labels through the LCD rasterizer plus costume-thumbnail AA. |
| `stage_selector` | 0.73% (`dark_en_z2.0`) | 0.99% | 0.99% | 0/20 | Structural at zoom `>= 2.0`: sprite-thumbnail scaling. |
| `full` | 1.91% (`dark_ja_zdefault`) | 2.73% | 2.17% | 20/20 | Sum of the regions above; dominated by `menu_bar` + `workspace` + `flyout`. |

No (case, region) pair exceeds its ceiling at that measurement.

## Reference capture suite (`tools/pixeldiff/`)

Run these commands in `tools/pixeldiff/`. The runner requires Node.js 22 or newer, Playwright Chromium, and the
fonts listed below.

```sh
npm ci
npx playwright install chromium
./build-reference.sh
npm run capture-reference
npm run capture-rustwarp
npm run diff
```

`build-reference.sh` archives scratch-gui commit `28132778f766e97d1cc7553bc5e4f269c6737bb8`, package version
`3.2.37`, and runs upstream `npm ci` and `npm run build` there. It leaves the read-only checkout alone. Set
`TURBOWARP_CHECKOUT` if the checkout is outside the default path in the script. The capture command starts a
loopback server for the compiled files and shuts it down on completion. Set `REFERENCE_BUILD` to reuse an already
prepared directory containing `build/editor.html` and the recorded commit pin.

If the local build is unavailable, set `REFERENCE_URL=https://turbowarp.org/editor` and `REFERENCE_VERSION` to the
observed deployed version. The runner records that version and writes those captures to `out/hosted-reference/`.
Set `REFERENCE_SOURCE=hosted` for a diff against those captures.

## Scenarios and output

The scenario list [`tools/pixeldiff/scenarios.json`](../tools/pixeldiff/scenarios.json) defines the stable names,
upstream browser steps, and overrides. The menu cases cover the menus exposed by this web build, including the
conditional compiler-error menu. The April Fools Mode menu and the desktop About menu depend on special
entry-point props.

Every capture starts with a fresh browser context at 1280×720 CSS pixels. The canonical profile uses English and
DPR 1. The `dpr2` profile uses English and DPR 2, and `ja` uses Japanese and DPR 1. All start in light mode with
the red accent. The runner disables the pinned revision's enabled-by-default addons, with the override for
`addon-pause` in the scenario list.

Run `npm run capture-reference -- --profile canonical` to regenerate only the committed set. Each command accepts
`--profile canonical|dpr2|ja|all` and repeatable `--state <name>` arguments. Reference capture defaults to all
profiles, while FastWarp capture and diff default to canonical.

- `reference/<state>/reference.png` and its neighboring `layout.json` are the committed canonical captures.
  `reference/capture.json` records the browser and platform.
- `out/reference/{dpr2,ja}/<state>/` contains the secondary captures and layout dumps.
- `out/<profile>/<state>/` contains the comparison inputs, `diff.png` and `result.json`. Open `out/index.html` to
  browse the report. `out/results.json` contains the same counts in machine-readable form.

The diff compares RGBA bytes at device resolution. It counts a pixel once if any channel differs and divides that
count by the unmasked pixel count. The JSON also records how many pixels differ by more than 16 in at least one
channel and the corresponding percentage. Red marks mismatches, blue marks the mask, and gray shows the reference
where the two images agree. The command exits with status 1 on a mismatch or a comparison error. Missing captures
appear in the report as missing. Two captures of the default editor in separate Chromium sessions differed by 66
pixels along rounded edges on this host. The runner includes those pixels in the exact count.

The layout dump uses CSS pixels. Each element has an `[x, y, width, height]` rectangle and a `style` index into the
shared `styles` table. `styleProperties` gives the column names for that table. `clippedRect` records the
intersection with the viewport and scrolling ancestor bounds when it differs from the original rectangle. Text,
focus, classes, and field values help identify controls. A canvas is represented by its element rectangle. The
image contains its rendered pixels.

The runner pauses CSS animations, disables CSS transitions, and hides the native cursor and caret. It preserves
pointer position for the sound effect hovers and Settings submenus. It waits for library thumbnails, which load
from Scratch's CDN by content hash. The `library-extension` gallery metadata and card art are served from
`tools/pixeldiff/fixtures/extensions-v0.json` and `tools/pixeldiff/fixtures/extensions/` (`extension-fixture.mjs`),
because the live `extensions.turbowarp.org` feed let the same tree measure 0.517 % and 0.778 %. `sounds`, the
sound-effect hovers, and `context-sound` import a one-second mono PCM fixture at 22,050 Hz. The loading scenario
holds the file reader after the normal project upload starts and freezes the three blocks at 1,499 ms of their
1,500 ms animation. Alert and compiler-error scenarios use the pinned editor's Redux actions so their timing and
content are repeatable. The fixed large stage button appears with a wider project, so `stage-large` uses the
upstream `size=640x360` setting. [Pixel tone.wav](<../tools/pixeldiff/fixtures/Pixel tone.wav>)

The only mask is the running project canvas in `stage-running`. The runner records its CSS rectangle in the
layout dump. The diff rounds the outer edges out to device pixels and applies the same rectangle to both images.
The surrounding stage chrome and controls still count toward the diff.

## Font files

The reference was recorded on arm64 macOS 27.2.1 with Chromium 159.0.8154.6. CDP `CSS.getPlatformFontsForNode`
identified `HelveticaNeue-Bold` for the Settings and File labels and the Motion flyout heading, and
`HelveticaNeue-Medium` for the Code tab. Core Text's `kCTFontURLAttribute` resolves both faces and regular
`HelveticaNeue` to `/System/Library/Fonts/HelveticaNeue.ttc`. The Japanese samples used `HiraKakuProN-W3` and
`HiraKakuProN-W6` for the translated labels. Core Text maps those faces to the W3 and W6 Hiragino Kaku Gothic
collections under `/System/Library/Fonts/`. The raw CDP records are in the default Code layout dump for each
profile.

## FastWarp test hook

Build the production site with `npm run build` in `web/`. Then run `npm run capture-rustwarp` and `npm run diff` in
`tools/pixeldiff/`. The capture serves `web/dist/` on loopback for the duration of the run. Use `RUSTWARP_BUILD`
for another production directory or `RUSTWARP_URL` for a running server. If the production directory is absent, the
runner tries the dev server at `http://127.0.0.1:5173/`. The capture opens the editor document:
`capture-rustwarp.mjs` resolves `editor.html` from that address (`/` is the player-only homepage), and
`?pixeltest=1` selects the scenario driver (`crates/rw-app/src/pixel_test.rs`).

The runner adds `?pixeltest=1` and calls this hook after the canvas starts.

```ts
window.rustwarpTest.goto(
    stateName: string,
    options: {
        profile: "canonical" | "dpr2" | "ja";
        viewport: { width: number; height: number };
        locale: "en" | "ja";
        devicePixelRatio: 1 | 2;
    }
): Promise<boolean>;
```

The UI should register the hook only in test mode. Match the named scenario's project, locale, theme, addon
settings, focus, and hover. Keep any canvas-drawn cursor or caret hidden and hold editor animations in the
captured state. Resolve `true` after the target UI and stage have rendered and needed assets have loaded. Resolve
`false` for an unimplemented state. A rejection fails capture. The runner skips an unavailable server or hook
gracefully.

The hook handles all scenarios, including the sound scenarios that load the `Pixel tone.wav` fixture through the
VM's `addSound` / `getSoundBuffer` bridge path and `library-sound`. The browser context supplies the viewport and
DPR, and the hook checks them against the selected profile. Subsequent calls on the same page reload the default
project before applying the next scenario.

## Verification coverage for user-reported regressions

The per-bug-class coverage table (input fields, dropdowns, card colours, custom block definitions, find bar,
locales, zoom) lives in [verify-coverage.md](verify-coverage.md). Functional checks live in
`tools/verify/extras/verify_user_regressions.mjs` and the neighbouring harnesses described there.

## Costume editor browser latency

`tools/pixeldiff/costume-latency.mjs` produces the costume-editor latency report from a FastWarp production web
build, the pinned TurboWarp build and Chromium. Both editors load `tools/pixeldiff/fixtures/costume-latency.sb3`
through the editor URL. The project has one vector costume with a grid of 84 shapes and a green measurement
marker. The benchmark runs at 1280×720 CSS pixels, DPR 1, in English, with addons disabled. Each trial opens a
fresh browser context and uses the costume editor's zoom controls to establish the same starting scale.

Chromium dispatches a vertical wheel event for pan, the release of a Zoom In click for zoom and a held-button
mouse move for a vector brush stroke. Zoom In takes both editors from 1× to 1.5×. Ctrl-wheel produces different
zoom steps for the same wheel delta in the two editors. The probe checks the trusted event and looks for the
expected pixel change in a cropped compositor screenshot. Pan must move the green marker upward, zoom must enlarge
it, and a stroke must cross the central crop and persist after release. A pair of identical pre-input captures
checks that the sample starts on a stable canvas. Each gesture has two warmup pairs and 20 measured pairs by
default. The editor order alternates between rounds.

The reported time starts before input dispatch and ends when the first matching screenshot reaches the runner. It
includes CDP, compositor capture and PNG transfer overhead. The raw report includes the no-input capture time,
which helps show the measurement floor. Hosted runner load and renderer configuration can shift these results.
This measures an isolated input against one vector fixture. It cannot establish physical input-to-display latency,
sustained drag frame rate or performance on bitmap costumes and larger projects. Compare repeated runs before
drawing a speed conclusion. The script requires a valid measurement and applies no latency threshold.

The output includes raw samples and build identifiers in `report.json`, p50 and p95 times and a paired median
difference in `summary.md`, and before/after crops for the first measured pair. To run against prepared builds
locally:

```sh
npm ci --prefix tools/pixeldiff
(cd tools/pixeldiff && npx playwright install chromium)
RUSTWARP_BUILD=/path/to/web/dist REFERENCE_BUILD=/path/to/pinned/scratch-gui \
  node tools/pixeldiff/costume-latency.mjs --samples=20
```
