# FastWarp — agent guide

FastWarp is a Scratch editor in three parts. Text that users read (README, docs, issue forms, the repository
description) says "FastWarp", "the UI" and "the engine". The names RustWarp and BloodWarp, from before the parts were
joined, survive only in code identifiers, history and the redirects of the old addresses.

- `crates/` — the user interface: Rust, egui, one canvas. It only draws and edits. It never
  rejects or cuts a project for its size or counts; it does repair broken block graphs (cycles, shared or missing blocks).
- `engine/` — runs and draws the project: `compiler/` and `rt/` in Blood, `web/` in JavaScript. Its own
  guide is `engine/docs/architecture.md`.
- `web/` — the page that joins the two; `web/blood/` hands a project over to the engine and back.

Workflows: `build.yml` (the site), `rust.yml` (crates), `engine.yml` (engine), and by hand `projects.yml` and `speed.yml`
(real projects against TurboWarp and their speed). `deploy/old-domains` redirects the earlier addresses
(`fastwarp.1zworks.com`, `rustwarp.1zworks.com` and `bloodwarp.1zworks.com`) to <https://fastwarp.org/>.

# The user interface

`crates/` is a rewrite of the TurboWarp editor (scratch-gui fork) in Rust.
The goal is a fully working editor whose UI is **pixel-identical** to TurboWarp, including the bundled addons,
the costume editor (scratch-paint) and the sound editor.

## What stays in JavaScript

TurboWarp's packages stay in use: `scratch-vm` keeps the project being edited and runs projects the engine cannot,
`scratch-render` draws the editing stage, and `scratch-audio`, `scratch-storage` and `scratch-svg-renderer`
serve the host. When the engine runs a project, `web/blood/` compiles it to WebAssembly and draws it on its own
WebGL2 canvas. Everything else (menu bar, block editor, costume editor, sound editor, sprite pane, modals,
addons) is drawn and handled in Rust with egui 0.37 + wgpu 30, compiled to wasm32 and running in the same page
as the JavaScript host.

```
browser page (web/)
├─ <canvas> scratch-render stage (editing)
├─ <canvas> engine stage (running; web/blood)
├─ <canvas> egui app (above; transparent where the stage is)
└─ scratch-vm (JS)  <— window.rustwarpHost —>  rw-bridge (Rust)
```

## Reference sources

Read-only checkouts of TurboWarp live at `/Users/dia/.t3/projects/rustwarp/reference/`
(scratch-gui, scratch-vm, scratch-render, scratch-blocks, scratch-paint, scratch-audio, scratch-storage, desktop).
They are git-ignored; use the absolute path from any worktree. The source of truth for every pixel is the CSS/JSX
in `reference/scratch-gui/src` (and scratch-blocks / scratch-paint for their parts). Copy exact numbers, colors,
radii, shadows, font sizes and line heights from there; never eyeball.

## Crates and directories

`docs/architecture.md` maps every crate and directory. Edit only the paths your task needs; if a change in a
shared crate is required (for example a new field in `rw-core::AppState` or a new `Command`), keep it the smallest
additive change and mention it in your final report.

- `rw-core` – shared state (`AppState`), `Command` (UI → runtime) and `Event` (runtime → UI). No UI deps.
- `rw-bridge` – `Runtime` trait; `WebRuntime` talks to `window.rustwarpHost`; `NullRuntime` for native/tests.
- `rw-theme` – colors, metrics (`metrics::*`, 1rem = 16px), fonts, and the `gui_asset!` macro.
- `rw-i18n` – `rw_i18n::t("gui.menuBar.file", "File")`; message ids match scratch-gui's react-intl ids.
- `rw-gui` – menu bar, stage header, target pane, asset list, modals/libraries.
- `rw-blocks` – the block workspace (scratch-blocks parity), toolbox, flyout.
- `rw-paint` – costume editor (scratch-paint parity).
- `rw-sound` – sound editor.
- `rw-addons` – reimplementation of the addons bundled in TurboWarp.
- `rw-app` – app shell and layout; native binary and wasm entry `start(canvas_id)`.
- `web/` – JS host page that loads TurboWarp's runtime and the wasm app.
- `engine/` – the engine: compiler and runtime in Blood (`engine/compiler/`, `engine/rt/`), JavaScript host
  and WebGL2 renderer in `engine/web/`. See `engine/docs/architecture.md`.
- `tools/pixeldiff/` – reference screenshots of real TurboWarp and pixel comparison against FastWarp.
- `deploy/old-domains/` – Cloudflare Worker that redirects the earlier host names.

## Assets

`assets/gui/` mirrors every image under `reference/scratch-gui/src` (outside `lib/libraries` and `addons`) at the
same relative path. Use them with:

```rust
ui.add(egui::Image::new(rw_theme::gui_asset!("components/menu-bar/tw-advanced.svg")));
```

If you need an image that is not there, copy it from the reference checkout into `assets/` at the matching path.

## egui 0.37 API notes

- `eframe::App` implements `fn ui(&mut self, ui: &mut egui::Ui, frame: &mut eframe::Frame)` (no `update`).
- Panels are `egui::Panel::top/bottom/left/right(id).exact_size(px).show(ui, …)`; `egui::CentralPanel::default().show(ui, …)`.
- When unsure, read the source under `~/.cargo/registry/src/index.crates.io-*/egui-0.37.0/`.

## Build and check

```sh
cargo build                                              # native (NullRuntime)
cargo run -p rw-app                                      # native window
cargo build --target wasm32-unknown-unknown -p rw-app --lib
cargo clippy --workspace --all-targets
cargo test --workspace
```

Both the native and the wasm32 builds must pass before you finish. Do not leave `todo!()` or panics in paths that
run at startup.

## Pixel parity rules

- Canonical comparison viewport: 1280×720 CSS px at devicePixelRatio 1, TurboWarp default theme (light, red accent),
  English locale, default settings, no addons enabled unless the test says so. `tools/pixeldiff` produces the
  reference screenshots; check `docs/pixel-parity.md` for the current method once it exists.
- TurboWarp's UI code is the single source of truth for every value. Every px size, color, radius, stroke width,
  padding and font size in Rust or JS UI code must come from `reference/` (scratch-gui CSS/JSX, scratch-blocks
  `core/constants.js` / `block_render_svg_vertical.js` / `field_*.js` / `css.js`, scratch-paint). Write the source next
  to the value, e.g. `// scratch-blocks core/constants.js:123`. A value without a cited source is a bug; replace any
  eyeballed number you find.
- The block workspace scales like scratch-blocks' SVG `scale` transform: block shapes, outline strokes, fields and
  text all scale with the zoom level (no constant-screen-px strokes). Use the zoom range from scratch-gui
  `containers/blocks.jsx`. Rasterize text at zoom × devicePixelRatio, and keep it correct at maximum zoom.
- Check parity across zoom levels (min, 0.675, 1, 2, max), both themes and at least `en` / `ja`, not only at the
  canonical viewport.
- Lay out with explicit rects computed from the CSS (`ui.allocate_exact_size`, `painter.rect_filled`, etc.) rather
  than egui's default widget spacing. Set `ui.spacing_mut()` explicitly where you use egui widgets.
- Fonts: TurboWarp uses `"Helvetica Neue", Helvetica, Arial, sans-serif`. Font loading and text rasterization are
  owned by `rw-theme`; use `rw_theme` text helpers once they exist, otherwise egui's default text.

## Git

Work on the branch your task names. Commit in small logical steps with clear messages. Do not touch `main`, do
not rewrite shared history, never force-push.

The public repository is `rbstxt/fastwarp` (remote `origin`), and `main` is the only long-lived branch. Open pull
requests against `main` (`gh pr create --base main`); CI on the pull request is the gate.

Heavy checks run in GitHub Actions:

- `.github/workflows/build.yml` builds the wasm32 release (`sh web/build.sh --release`), builds `web/dist` with
  webpack, runs the `node --test` unit tests, enforces the 25 MiB wasm size limit, and runs the Playwright smoke
  tests: the engine (`web/tests/blood.mjs`), the editor (`web/tests/host-smoke.mjs`) and the player page.
- `.github/workflows/rust.yml` runs `cargo test --locked -p <crates> --lib` in crate groups, Clippy (warnings are
  reported but do not fail the job yet), `cargo check --locked -p rw-app`, and a wasm32 `cargo check`.
- `.github/workflows/engine.yml` builds the engine and runs its runtime, host, fuzz and browser checks.
- `projects.yml` and `speed.yml` are started by hand for real projects against TurboWarp.

Locally run only what you need to iterate (`cargo check`, a single crate's tests); do not run full
release/wasm-opt/webpack/Playwright gates locally. When a job fails, read its failing step in the run log.

Before finishing, make sure `git status` is clean, your branch is pushed, and its CI is green.

## License

TurboWarp's scratch-gui, scratch-blocks, scratch-paint and the Scratch Addons code are GPL-3.0, so FastWarp is
GPL-3.0-only. The engine under `engine/` is MPL-2.0 with its own notices in `engine/LICENSES`. Porting their logic
and reusing their assets is fine; keep upstream copyright notices where you port substantial code.
