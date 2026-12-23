# FastWarp architecture

FastWarp has two halves that share one page. The editor (`crates/`, formerly RustWarp) is a **single shared Rust
core** compiled for both `wasm32-unknown-unknown` (Web) and native desktop targets (macOS / Linux / Windows); the
editor crates, the stage renderer (`crates/rw-stage-render`) and the native host core (`crates/rw-host-core`) are
never forked into separate Web and native implementations. The engine (`engine/`, formerly BloodWarp) compiles a
project to WebAssembly and runs and draws it in the browser. `web/blood/` hands the project between `scratch-vm`
and the engine.

The engine's internal contracts are in [`engine/docs/architecture.md`](../engine/docs/architecture.md).

## High-Level Topology

```
┌──────────────────────────────────────────────────────────────────────────┐
│                     Shared Rust Core (wasm32 + Native)                   │
│                                                                          │
│  rw-app (egui 0.37 + wgpu 30)                                            │
│    ├─ rw-gui / rw-blocks / rw-paint / rw-sound / rw-addons               │
│    ├─ rw-stage-render ──► drawables, skins, effects, bounds, touching,   │
│    │                      pen; renders to a texture view or RGBA8        │
│    └─ rw-host-core    ──► .sb3 IO, security policy, monitor layout,      │
│                           restore points (native host today)            │
└───────────────────────────────┬──────────────────────────────────────────┘
                                │ thin platform traits
      ┌─────────────────────────┴─────────────────────────┐
      ▼                                                   ▼
Web (`wasm32-unknown-unknown`)                     Native (macOS / Linux / Windows)
- Browser JS engine + scratch-vm                   - Embedded V8 (`rusty_v8`) + scratch-vm
- Browser SVG / text / image / audio / storage      - rw-host-core, rw-native-audio,
- `?renderer=rust`: wasm stage renderer               rw-native-extensions, resvg/tiny-skia
- `web/blood`: BloodWarp execution and stage
```

The Web host keeps TurboWarp's JavaScript pipeline: `web/host.js` owns the VM and assets, `web/stage.js` the
editing stage canvas, and `web/*.js` the browser-side equivalents of the shared host logic. The native host uses
the Rust crates above; its VM (`rw-native-runtime`) runs the same pinned `scratch-vm` bundle in V8 and implements
`rw-bridge::Runtime`.

## BloodWarp and the Web page

`web/blood/index.js` hooks `vm`, `vm.runtime` and `vm.renderer` from the outside. On a green flag it compiles the
current project to WebAssembly, draws it on a second stage canvas and copies coordinates, looks, variables, lists
and the pen layer back into `scratch-vm` when the editor needs them (ten times a second for the sprite pane, and
in full before saving or editing). `scratch-vm` keeps the edited project and runs the project itself when BloodWarp
cannot: an unsupported block or extension, custom fonts, the compiler switched off in settings or `?nocompile`,
`?engine=vm`, stage recording, missing assets, or a lost graphics context. `web/blood/index.js` documents the
handoff; the engine's compiler, runtime, host and renderer are under `engine/`.

## Crate and directory map

| Path | Role | Upstream reference |
|---|---|---|
| `crates/rw-core` | Shared state (`AppState`), `Command` (UI → runtime) and `Event` (runtime → UI). No UI dependencies. | scratch-gui reducers, `containers/gui.jsx` |
| `crates/rw-bridge` | `Runtime` trait; `WebRuntime` talks to `window.rustwarpHost`; `NullRuntime` for tests. | scratch-gui `src/lib/vm-*`, `lib/project-saver-hoc.jsx` |
| `crates/rw-host-core` | Native host orchestration: `.sb3` ZIP IO, security policy, monitor layout, restore points. | `lib/tw-restore-point-api.js`, `lib/security-manager.js`, `containers/monitor.jsx` |
| `crates/rw-theme` | Colors, metrics, fonts, text helpers and the `gui_asset!` macro. | scratch-gui `src/css/`, `src/lib/themes/` |
| `crates/rw-i18n` | Localized strings and block messages using scratch-gui's message ids. | scratch-gui `translations`, `@turbowarp/scratch-l10n` |
| `crates/rw-gui` | Menu bar, stage header, target pane, asset list, modals and libraries. | scratch-gui `components/`, `containers/` |
| `crates/rw-blocks` | Block workspace (scratch-blocks parity), toolbox and flyout. | scratch-blocks, scratch-gui `containers/blocks.jsx`, `lib/make-toolbox-xml.js` |
| `crates/rw-paint` | Costume editor. | scratch-paint, scratch-gui `containers/costume-tab.jsx` |
| `crates/rw-sound` | Sound editor. | scratch-gui `containers/sound-editor.jsx`, `components/sound-editor/` |
| `crates/rw-addons` | Reimplementation of the addons bundled with TurboWarp. | scratch-gui `src/addons/` |
| `crates/rw-stage-render` | Shared Rust/wgpu port of `scratch-render`: drawables, skins, effects, bounds, pen, touching. | scratch-render |
| `crates/rw-native-runtime` | Embedded V8 + `scratch-vm` runtime implementing `rw-bridge::Runtime`. | scratch-vm (pinned bundle) |
| `crates/rw-native-audio` | Native audio engine (CPAL) implementing `scratch-audio` semantics. | scratch-audio |
| `crates/rw-native-extensions` | Native implementations of the six built-in software/hardware extensions. | scratch-vm extension sources |
| `crates/rw-app` | App shell and layout; native binary `rustwarp` and wasm entry `start(canvas_id)`. | scratch-gui `containers/gui.jsx` |
| `engine/` | BloodWarp: project compiler and runtime in Blood (`compiler/`, `rt/`), JavaScript host, WebGL2 renderer, conformance tests and speed tools (`web/`, `tests/`, `tools/`). | TurboWarp pinned by `engine/tools/ref/setup.sh` |
| `web/` | JS host page, TurboWarp runtime wiring and the webpack build. | scratch-gui `src/` runtime code |
| `web/blood/` | Project handoff between `scratch-vm` and the BloodWarp engine, including fallback rules. | — |
| `web/addons/` | Addon settings catalog, manifests and upstream userscripts. | scratch-gui addon bundles |
| `deploy/old-domains/` | Cloudflare Worker that redirects `rustwarp.1zworks.com` and `bloodwarp.1zworks.com` to `https://fastwarp.1zworks.com/` (tests in `test.mjs`). | — |
| `assets/gui/` | Images mirrored from `reference/scratch-gui/src` at the same relative paths. | scratch-gui assets |
| `tools/pixeldiff/` | Reference TurboWarp captures and pixel comparison. | running TurboWarp in a browser |
| `tools/verify/` | Portable Playwright verification suites and the zoom pixel ratchet. | — |
| `tools/native-parity/` | Native stage parity harness. | — |
| `tools/e2e/` | Production browser flows. | — |
| `tools/perf/` | Load, startup, addon-settings and scrolling benchmarks. | — |
| `tools/paper-minecraft/` | Report checker for the Paper Minecraft play-through harness. | — |
| `tools/disk-guard/` | Local disk cleanup guard run by launchd. | — |
| `.github/workflows/` | `build.yml` (site), `rust.yml` (crates), `engine.yml` (engine), and manual `projects.yml` and `speed.yml`. | — |
| `docs/` | Architecture, native, parity, performance, addons, bridge, release, security and verification notes. | — |

## Platform Trait Boundary (Web vs. Native)

Only the platform-specific edges sit behind thin traits or adapter layers; all Scratch coordinate math, layer
groups, transforms, graphic-effect WGSL shaders, pen SDFs, convex hull bounds, fencing, and touching/picking logic
live once in `crates/rw-stage-render`.

| Subsystem | Web (`wasm32-unknown-unknown`) | Native (Desktop) |
| --- | --- | --- |
| **VM** | Browser JS engine running TurboWarp `scratch-vm` | Embedded V8 (`rusty_v8`) running TurboWarp `scratch-vm` |
| **SVG rasterizer** (`SvgRasterizer`) | Browser `<img>` + `OffscreenCanvas` / `createImageBitmap` → RGBA8 or `wgpu::Texture` | `resvg` + `tiny-skia` (`NativeSvgRasterizer`, gated behind `#[cfg(not(target_arch = "wasm32"))]`) |
| **Text rasterizer** (`TextRasterizer`) | Browser Canvas2D text measurement and speech/think bubble rendering | `resvg` + `tiny-skia` over `fontdb` and the embedded Scratch fonts (`rw-native-runtime`'s `NativeTextRasterizer`) |
| **Image decoder** (`ImageDecoder`) | Browser `createImageBitmap` / `HTMLImageElement` | `image` crate (PNG / JPEG / BMP), plus `resvg`'s embedded raster-image support for SVGs |
| **Audio** | Browser Web Audio API (`scratch-audio`) | `rw-native-audio` (CPAL) implementing `scratch-audio` semantics |
| **Network / Storage / Files** | Browser `fetch`, IndexedDB, File System Access / `<input type="file">` | `ureq` HTTPS, local filesystem, `rfd` file dialogs |

### Why zero native rasterizers on `wasm32`

`resvg` and `tiny-skia` are declared strictly under `[target.'cfg(not(target_arch = "wasm32"))'.dependencies]` in
`crates/rw-stage-render/Cargo.toml`. On Web, the browser already ships hardware-accelerated SVG, font shaping, and
image decoders, keeping the `.wasm` binary below the 25 MiB static asset budget while sharing the stage renderer,
WGSL shaders, and collision engine.

## JS ↔ Rust `scratch-render` Boundary API

`scratch-vm` talks to `StageRenderer` through a `scratch-render`-compatible surface. To avoid thousands of tiny
JS ↔ wasm or JS ↔ V8 FFI crossings every frame, high-frequency per-frame setters are queued into a **single batched
call per frame**:

### 1. Batched Per-Frame Command Queue (`StageRenderer::apply_batch`)

All mutations that run inside the VM's `step()` loop cross the boundary once per frame as `&[DrawableCommand]`:

- `UpdatePosition { drawable_id, position }`
- `UpdateDirection { drawable_id, direction }`
- `UpdateScale { drawable_id, scale }`
- `UpdateDirectionScale { drawable_id, direction, scale }`
- `UpdateEffect { drawable_id, effect, value }`
- `ClearEffects { drawable_id }`
- `UpdateVisible { drawable_id, visible }`
- `UpdateSkinId { drawable_id, skin_id }`
- `SetDrawableOrder { drawable_id, order, group, is_relative, min_in_group }`
- `PenClear { pen_skin_id }`
- `PenPoint { pen_skin_id, attrs, x, y }`
- `PenLine { pen_skin_id, attrs, x0, y0, x1, y1 }`
- `PenStamp { pen_skin_id, stamp_drawable_id }`

`web/rust-stage-bridge.js` also encodes this queue as a flat `Float32Array`
(`flat_op` opcodes matching `crates/rw-stage-render/src/batch.rs`) to cut per-frame wasm crossings.

### 2. Lifecycle & Skin Management

- Stage configuration: `set_stage_size`, `set_stage_dimensions`, `set_background_color`, `set_use_high_quality_render`, `set_layer_group_ordering`.
- Drawables: `create_drawable`, `destroy_drawable`, `get_drawable_order`, `mark_drawable_as_noninteractive`.
- Skins: `create_bitmap_skin`, `update_bitmap_skin`, `create_pen_skin`, `create_svg_skin` (native), `create_svg_skin_with_rasterizer`, `create_svg_skin_from_rasterized` (Web `ImageBitmap` / RGBA8), `destroy_skin`, `get_skin_size`, `get_skin_rotation_center`, `mark_skin_as_private`.
- GPU zero-copy hook: `GpuStageRenderer::register_external_texture` accepts externally populated `wgpu::Texture` handles (for example a WebGPU upload from `ImageBitmap`).

### 3. Synchronous Queries (Bounds, Fencing, Sensing, Picking)

- Bounds & fencing: `get_bounds` / `get_tight_bounding_box`, `get_aabb`, `get_bounds_for_bubble`, `get_fenced_position_of_drawable`.
- Sensing & hit-testing: `is_touching_drawables`, `is_touching_color` (exact 5-bit R / 5-bit G / 4-bit B tolerance `0xF8 / 0xF8 / 0xF0` and 6-bit mask `0xFC`), `drawable_touching`, `drawable_touching_point`, `pick`, `sample_stage_color`.

### 4. Frame Presentation

`GpuStageRenderer::render_to_view` borrows egui's existing `&wgpu::Device` and `&wgpu::Queue` and encodes the stage
pass directly into a target `&wgpu::TextureView`. That is how the desktop app composites the stage and UI in one
wgpu pass.

For editing, the Web build keeps TurboWarp's `scratch-render` and its WebGL stage canvas. Passing `?renderer=rust`
selects `WasmStageRenderer`, which renders to RGBA8 in wasm; `web/rust-stage-bridge.js` presents the result into
the stage canvas. The two paths expose the same `RenderWebGL` interface to `scratch-vm`. While BloodWarp runs the
project, `web/blood/` draws to its own WebGL2 canvas instead.

## Web renderer status

1. `?renderer=rust` is available as an opt-in; `scratch-render` remains the default for the editing stage.
2. Pixel parity and the zoom ratchet are measured with `tools/pixeldiff`, `tools/verify` and `tools/native-parity`
   against the pinned TurboWarp build.
3. Flipping the Web default to `rw-stage-render` and removing the legacy canvas wiring are pending those parity and
   performance results.
