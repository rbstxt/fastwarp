# Performance notes

Design decisions behind FastWarp's Web startup and rendering, and the measurements that led to them. The numbers
below come from benchmarks against the former `rustwarp.1zworks.com` deployment and the old RustWarp repository's
CI. They are historical evidence for these decisions, not current performance claims; later runs in the old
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
  Brotli quality 3 and 85% of the cold transfer; the early BloodWarp precompile (`blood` chunk, `rt.wasm`,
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

## Measuring

- `?perf=1` enables the startup marks and `console.table` summary in `web/main.js`; `?perf=1&split=1` compiles
  and instantiates separately.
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
