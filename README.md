<img src="assets/icon.svg" width="64" height="64" alt="">

# FastWarp

A Scratch editor that looks like [TurboWarp](https://turbowarp.org/) and runs projects with
[Bloodwarp](https://github.com/rbstxt/bloodwarp).

**<https://fastwarp.1zworks.com/>**

- The editor's UI comes from [RustWarp](https://github.com/rbstxt/rustwarp): menu bar, block workspace, costume and
  sound editors, sprite pane, dialogs and addons, drawn in Rust to match TurboWarp.
- The green flag compiles the project to WebAssembly with Bloodwarp, which then runs and draws it on the stage.
- `scratch-vm` keeps the project being edited, saves it, and runs what Bloodwarp cannot.

```
browser page (web/)
├─ <canvas> scratch-render stage: while editing
├─ <canvas> Bloodwarp stage: while the project runs (web/blood)
├─ <canvas> egui app, transparent where the stage is
└─ scratch-vm (JS)  <— window.rustwarpHost —>  rw-bridge (Rust)
```

## How the two engines share a project

`web/blood/index.js` hooks into `vm.runtime` from outside.

1. The project is compiled shortly after it has loaded, or at the green flag if it was edited since.
2. While it runs, input, settings, monitors, the question box, cloud variables and the sprite pane go to and from
   Bloodwarp.
3. After an edit, once nothing is running any more, positions, looks, variables, lists and the pen layer go back to
   `scratch-vm`, which shows the stage until the next flag.

`scratch-vm` runs the project instead when it has a block Bloodwarp does not support (video sensing, custom
extensions), custom fonts or debugger addon blocks, when "Disable Compiler" is on, or with `?engine=vm` in the address.
`vm.blood.status` in the console says which engine is in use and why.

Known limits:

- Editing blocks while the project runs takes effect at the next green flag.
- A loose block clicked while the project runs works on the running project, but its speech bubbles and pen marks do not
  show.

## Building

```sh
cd web
npm ci
npm run build                    # needs Rust 1.100, wasm-bindgen 0.2.130 and wasm-opt
node tests/blood.mjs             # against a server for web/dist, see .github/scripts/run-web-smoke.sh
```

`tools/update-bloodwarp.sh <checkout>` copies a built Bloodwarp into `web/blood/engine`; the commit is in
`web/blood/engine/SOURCE`. After merging from RustWarp, `tools/rebrand.sh` puts FastWarp's names back.

## Publishing

CI builds `web/dist` and keeps it as the artifact `web-dist`:

```sh
gh run download --name web-dist --dir web/dist
npx wrangler deploy
```

## License

FastWarp is licensed under **GPL-3.0-only** ([LICENSE](LICENSE)). Bloodwarp, in `web/blood/engine`, is under MPL-2.0
([licenses](web/blood/engine/LICENSES)).

It reuses and ports GPL-3.0 code and assets from TurboWarp, the Scratch Foundation and Scratch Addons, and keeps
their upstream copyright notices:

- [TurboWarp scratch-gui](https://github.com/TurboWarp/scratch-gui) (TurboWarp's fork of the Scratch Foundation's
  scratch-gui), GPL-3.0
- [scratch-blocks](https://github.com/scratchfoundation/scratch-blocks), Scratch Foundation, GPL-3.0 (including
  Blockly-derived files under Apache-2.0)
- [scratch-paint](https://github.com/scratchfoundation/scratch-paint), Scratch Foundation, GPL-3.0
- [Scratch Addons](https://github.com/ScratchAddons/ScratchAddons), GPL-3.0

TurboWarp's runtime packages (`scratch-vm`, `scratch-render`, `scratch-audio`, `scratch-storage`,
`scratch-svg-renderer`) are used as dependencies under their own licenses.

## Disclaimer

FastWarp is an unofficial, independent project. It is not affiliated with, endorsed by, or supported by
TurboWarp, Scratch, the Scratch Foundation, or the MIT Scratch Team. "Scratch" is a trademark of the Massachusetts
Institute of Technology; FastWarp uses the name only to describe compatibility with Scratch projects.

Please report FastWarp bugs and issues in [this repository's issue tracker](https://github.com/rbstxt/fastwarp/issues),
not to TurboWarp or the Scratch Team.
