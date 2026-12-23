# Performance notes

Design decisions behind FastWarp's Web startup and rendering, and the measurements that led to them. The numbers
below come from benchmarks against the editor's deployment and CI before it moved to this
repository. They are historical evidence for these decisions, not current performance claims; later runs in the old
repository were recorded per trial and are left to git history. Earlier text also described a scheduled startup
benchmark and a separate deployment workflow that are not part of `.github/workflows/` in this repository.

## Startup decisions

- **Static splash in the HTML shell.** `web/index.html` paints TurboWarp's accent-coloured splash before any
  bundle loads, so first contentful paint is the shell rather than the editor canvas. It shows the FastWarp wordmark
  because Chromium does not count a spinner alone as contentful. `web/main.js` removes it synchronously at the end
  of the first egui pass through `window.__rustwarpStartupMark` (the `?perf=1` marks stay gated), so no frame shows
  the editor under the splash. `?pixeltest=1` disables it for capture tools. In the eight-pair CI loopback run
  [46200016319](https://github.com/rbstxt/rustwarp/actions/runs/46200016319) (head `c62ed3c`, Ubuntu runner,
  Playwright Chromium 159 with SwiftShader WebGPU flags, 1280×720 CSS px, DPR 1, `en-US`, 8 interleaved cold/warm
  pairs per target), cold FCP was 336.0 ms on loopback against 1378.0 ms for the deployed build measured in the
  same run's production phase; warm FCP was 53.7 ms against 737.6 ms. FCP is the shell paint; Editor Ready is
  unaffected within the runner's spread.
- **Direct Wasm streaming with an early, high-priority fetch.** `web/index.html` and `web/early-preload.js` start
  the raw Wasm fetch with `{priority: 'high'}` and pass the original HTTP response to wasm-bindgen's
  `instantiateStreaming`, so the fetch is not queued behind deferred bundles and the browser can keep its compiled
  code cache alongside the HTTP response. `web/_headers` marks content-hashed `.wasm` immutable, and `web/sw.js`
  leaves `.wasm` on the browser HTTP cache for that reason instead of caching it in Cache Storage. With a fresh
  on-disk Chromium profile per pair (5 pairs, loopback, Brotli quality 3, Chromium 159, 1280×720, DPR 1, `en-US`,
  Web artifact of run
  [46141864184](https://github.com/rbstxt/rustwarp/actions/runs/46141864184) at `4bb43ab`), direct streaming with
  the early fetch and overlapping project load measured 772.8 ms cold / 311.0 ms warm, against 855.3 / 321.4 ms
  for early compilation and 854.7 / 301.6 ms for the legacy JavaScript-gzip path. The same trial reported
  `v8.wasm.moduleCacheHit` on 5/5 warm reloads with no Wasm bytes transferred over the network. Off-the-record
  Playwright contexts skip Chromium's generated-code cache, so cold/warm comparisons use an on-disk profile.
- **Service worker warms after Editor Ready.** `web/sw.js` serves the HTML shell stale-while-revalidate (keyed by
  origin + pathname, so query strings share one entry) and caches content-hashed bundles cache-first. The page
  reports the shell and `<script>` URLs to the worker after Editor Ready, keeping the cold critical path free of
  extra fetches; the shell cache is bounded by age so a deployment cannot be pinned behind old bundle hashes.
- **Unfocused project title skips `egui::TextEdit`.** Constructing the menu bar's title field on the first frame
  built egui's font atlas for a galley that was never visible. The unfocused title now hit-tests with the field's
  id and builds the real editor only on focus.
- **WebGPU stays for the editor canvas.** A WebGL2 (wgpu GL backend) trial cut warm present time but made
  initialization synchronous and regressed cold Editor Ready against TurboWarp, and made the editor layer depend on
  WebGL2; it was reverted. The first egui pass submits a one-pixel clear so GPU device creation overlaps the pass
  instead of following it. The remaining cold present time on CI runners is software-GPU work (SwiftShader).
- **Costume fonts load on demand.** The seven built-in costume `.ttf` files are fetched and registered when the
  Costumes tab first needs them, with an idle fallback 2.5 s after Editor Ready; `?pixeltest=1` keeps the eager path.
  They are not linked into the WebAssembly module. Installed fonts request a repaint only when the costume editor
  is visible.
- **External locale packs.** On `wasm32`, only the English tables are embedded; each non-English locale loads as
  one `static/i18n/<slug>.rwi18n` pack (`web/external-assets.js`), so an English session downloads no locale pack.
- **Built-in SVGSkin fonts load on demand.** `scratch-render-fonts` embedded the seven built-in SVG text fonts as
  556 KB of base64 woff2 inside `main.js` (`main` compressed 1125.7 → 715.5 KiB, cold transfer 7184.3 → 6774.3 KiB
  with Brotli-3 loopback headers). `web/render-fonts.js` replaces the package through a webpack alias and keeps the
  fonts in a lazy `render-fonts.<hash>.js` chunk (cached immutable); `web/fast-svg-skin.js` waits for that chunk only
  when it serializes an SVG that has a `font-family` attribute. Player routes also skip the 2.5 s idle costume TTF
  prefetch in `web/main.js`, because only the editor can open the Costumes tab. In the Startup Speed run
  [51425822765](https://github.com/rbstxt/fastwarp/actions/runs/51425822765) (base `dbca073c` → head `fe3a3839`,
  100 ms added latency, 13.4 Mbps down, CPU 4×, 5 alternating fresh-context pairs), median homepage operable
  6037.9 → 5918.2 ms (-2.0%) and player operable 6204.3 → 5842.5 ms (-5.8%); player project running after the
  green flag 6390.3 → 6117.4 ms (-4.3%).
- **Editor Wasm release settings.** `web/build.sh` keeps Cargo `opt-level=s` with fat LTO, one codegen unit and
  `wasm-opt -O3` (SIMD, bulk memory, non-trapping float-to-int, sign extension), then gzip -9 for the legacy
  `.wasm.gz`. Checked alternatives on the same sources: `wasm-opt -O3 --gufa-optimizing` changed brotli-5 size by
  +0.02% and took 50 s longer; `panic=abort` was already the wasm32 default (+0.0%); Cargo `opt-level=3` grew the
  binary from 15.05 MB to 18.11 MB raw (+10.9% brotli-5), which slows the download on the startup path, so the size
  conscious settings stay.
- **Wasm still dominates the page.** In the same run the 15.0 MB `rw_app_bg.wasm` is about 5.75 MB on the wire with
  Brotli quality 3 and 85% of the cold transfer; the early engine precompile (`blood` chunk, `rt.wasm`,
  `bwc.wasm`, about 297 KiB) starts fetching about 50 ms after the early project install, while the Wasm is still
  downloading. Deferring that precompile until after the first operable frame belongs to project loading, not the
  page shell.
- **Addon Settings has its own entry point.** `/addons` ships only the JavaScript and WebAssembly it needs, reads
  manifest details on demand and lays out only visible cards. In the CI benchmark
  [46205530318](https://github.com/rbstxt/rustwarp/actions/runs/46205530318) (base `3d23446` vs PR head `516e47a`,
  both builds on loopback with SwiftShader on the same Linux runner, five cold Chromium contexts at 1280×720 CSS
  px, DPR 1, light theme, `en-US`), first paint went from 292.9 to 112.0 ms and the first setting toggle from
  597.5 to 376.6 ms. Scroll frame-time p95 was unchanged on that software-GPU runner and was not a product
  conclusion.
- **Library and asset lists lay out and decode only visible rows**, prefetching nearby thumbnails; the library
  handles mixed-height rows and separators. Deferred thumbnail work is tracked separately from the egui pass.

## Project loading

- **Each project is read once.** On the `.sb3` fast path the installer used to scan the ZIP central
  directory three times and inflate and parse `project.json` three times (duplicate-entry guard,
  JSON extraction, fast loader), and a project page's JSON was parsed once by the early preloader
  for asset discovery and again by `scratch-vm`'s own parser. `inspectProjectInput`
  (`web/fast-sb3.js`) now scans the archive once (the guard keeps each entry's local header offset)
  and inflates and parses `project.json` once; the same archive wrapper and parsed object go to the
  block walk, the extension pre-check and `vm.deserializeProject`. A project page's bytes come
  directly from `web/early-preload.js` through `web/preload-handoff.js` (the fetched `ArrayBuffer`
  itself, no synthetic `Response` round trip or slice copies) together with the JSON parsed from
  them with the same text preparation (`web/sb3-json.js`), so that JSON is decoded and parsed once
  per page. Project pages keep `scratch-vm`'s own load path for the whole-project block walk: real
  projects such as #60917032 contain sprites whose serialized blocks share records, which the
  workspace guard rejects when such a sprite is opened.
- **SVG costumes parse when first needed.** The scratch-render preview does not pre-hydrate hidden
  costumes while a project is being installed: the first draw hydrates the costumes it shows on
  demand, and background prehydration resumes in visible-first order once the freshly installed
  project's BloodWarp compile has settled and no green flag start is waiting on it (the parsing
  shares the main thread with the compile, the flag and `openAll` otherwise). BloodWarp reads each SVG
  costume's size from a complete root `viewBox` without parsing
  (`engine/web/render/svg/fast-viewbox.js`) and parses, normalizes and serializes the drawing when
  the costume is first opened; projects whose scripts read pictures (all costumes are opened before
  the start) keep the eager parse so the green flag does not wait for it.
- **Player pages skip toolbox work.** `updateToolbox` only runs in the editor; player, fullscreen
  and embed documents no longer build and ship the toolbox XML and the block-definition table. The
  editor receives both when it emits its workspace.
- **Sounds are not copied at load.** The deferred sound player references the stored asset bytes
  until a sound is first played; `scratch-audio` copies the bytes again before decoding.
- **The early engine precompile stays.** Delaying the engine precompile until the UI wasm was ready
  was measured with `startup-speed.yml` on the player page (5 alternating pairs, 100 ms added
  latency, 13.4 Mbps down, CPU 4×): first app frame and operable 5901.3 → 5798.8 ms (−1.7%), but
  the project started 6007.5 → 6191.0 ms (+3.1%), the project was running 6011.4 → 6257.2 ms
  (+4.1%) and green flag click → running 270.8 → 458.3 ms (+69%). The engine's 297 KiB do share
  the line with the 5.75 MiB UI wasm, but the head start they gain is what lets an immediately
  pressed flag start the project without waiting for the engine first.

## Measuring

- `?perf=1` enables the startup marks and `console.table` summary in `web/main.js`; `?perf=1&split=1` compiles
  and instantiates separately.
- `.github/workflows/load-speed.yml` builds base and head and runs `tools/perf/project-load.mjs`: it
  generates a synthetic project in memory (25 targets, 291 costumes of which 243 SVG, 32 WAV sounds,
  20,000 block records), fetches Appel v1.4 (#60917032) and Paper Minecraft v11.7 (#10128407) from
  Scratch directly, opens base and head alternately (A B B A …) in fresh browser contexts for
  `/<id>`, `/<id>/editor` and an `.sb3` file, presses the green flag as soon as the first stage frame
  is requested and reports per-checkpoint medians, summed `?perf=1` spans, peak JS heap and wasm
  memory, and an optional V8 CPU profile of the head build with source locations. No project bytes
  are committed or uploaded.
- `.github/workflows/startup-speed.yml` builds base and head and runs `tools/perf/startup-ab.mjs`: it serves both
  `web/dist` trees with production headers and Brotli, applies CDP network (latency, throughput) and CPU throttling,
  opens base and head alternately (A B B A …) in fresh browser contexts, and reports medians for first paint, first
  app frame, operable, BloodWarp session attach and the player project's first moved frame, plus the cold request
  waterfall.
- `web/tests/startup-perf.mjs <web-dist> [scenario ...]` serves a built `web/dist` on loopback with production
  headers and compression and compares it with live TurboWarp. Run it against the `web-dist` artifact of a
  `build.yml` run.
- `tools/perf/` holds the standalone startup (`startup.mjs`), addon-settings (`addons.mjs`), scrolling
  (`scroll.mjs`), load (`bench_load.mjs`) and live-audit (`verify_live_prod.mjs`) scripts. They expect Playwright
  from `tools/pixeldiff`.
- Absolute timings vary widely between runners; compare the targets measured in the same run, not numbers
  across runs. Loopback measurements omit WAN latency and CDN compression time. Software-GPU runners make
  compositing and canvas present costs much larger than on real GPUs.
