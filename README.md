<img src="assets/icon.svg" width="64" height="64" alt="">

# FastWarp

**English** · [日本語](README.ja.md)

FastWarp is a Scratch editor for Scratchers who want their projects to run faster.

[Open FastWarp](https://fastwarp.org/) · [Start editing](https://fastwarp.org/editor)

> [!WARNING]
> FastWarp is still in prerelease. Projects may behave unexpectedly, edits may be lost, and your browser may freeze. Keep a separate copy of any important project before opening it.

- The [Rust UI](crates) draws the menu bar, block editor, costume and sound editors, sprite list, dialogs, and add-ons.
- The engine compiles projects to WebAssembly. Click the green flag to run a project and see it on the stage.
- `scratch-vm` keeps track of the project while you edit it, saves it, and runs projects that use features the engine doesn't support.

## Performance

On December 26, 2026 (JST), [FastWarp Native](https://scratchbench.mistium.com/runtime/fastwarp-native) ranked first and [FastWarp](https://scratchbench.mistium.com/runtime/fastwarp) second on [ScratchBench](https://scratchbench.mistium.com/). **Native scored 12.44× as high as TurboWarp, and the web version scored 4.78× as high.**

<img src="docs/speed/scratchbench.svg" width="860" alt="Relative ScratchBench scores. FastWarp Native 12.44×, FastWarp 4.78×, oscratchl 2.35×, sb3c 2.19×, TurboWarp 1×, xyo-cpp 0.41×">

ScratchBench multiplies speed on real projects by the fraction that run correctly. Both versions ran 63 of 65 projects correctly at [commit 1376423](https://github.com/rbstxt/fastwarp/commit/1376423). ScratchBench tested the web engine without the fallback VM and ran Native with its headless CLI. These ratios don't predict frame rates.

Our [benchmark notes (Japanese)](docs/speed/README.md) cover 145 project replays, frame times including rendering, individual ScratchBench categories, and how to reproduce the results.

## Using FastWarp

Open FastWarp in a browser. The URL paths follow TurboWarp's conventions.

| Path | Opens |
| --- | --- |
| `/` | Home page with the player |
| `/editor` | Editor |
| `/<project-id>` | Player for a Scratch project |
| `/<project-id>/editor` | The project in the editor |
| `/<project-id>/embed` | [Embedded player](docs/embedding.md) |
| `/packager` | Packager for exporting projects to HTML and other formats |

Append `?engine=vm` to run a project with `scratch-vm`. To check which engine is active, enter `vm.blood.status` in the browser console. It returns `'idle'` when inactive or a reason string when FastWarp falls back to the VM.

## How the engines work together

```text
Browser page (web/)
├─ <canvas> scratch-render stage while editing
├─ <canvas> FastWarp stage during playback (web/blood)
├─ <canvas> egui interface with a transparent area over the stage
└─ scratch-vm (JS) <-> web/host.js <-> rw-bridge (Rust)
```

`web/blood/index.js` hooks into `vm`, `vm.runtime`, and `vm.renderer`.

1. The engine compiles the project when it loads. After an edit, it recompiles the next time you click the green flag.
2. During playback, the editor and engine exchange input, runtime settings, monitor values, prompts, cloud variables, and sprite properties.
3. If you edited the project, once all scripts stop, FastWarp copies positions, appearance, variables, lists, and the pen layer back to `scratch-vm`. The editor shows the `scratch-render` stage until the next green flag.

### When FastWarp uses scratch-vm

- The project uses unsupported blocks, such as custom extensions or the Translate block.
- The project uses debugger add-on blocks.
- You disabled the compiler in advanced settings or added `?nocompile` to the URL.
- You added `?engine=vm` to the URL.
- You clicked the green flag while recording the stage.
- The engine couldn't load the project, for example because an image or sound was missing.

If the WebGL context is lost, scripts keep running for up to five seconds of visible page time. Rendering resumes if the context returns in time. Otherwise, playback stops and the next green flag starts the VM. Once the context returns, click the green flag again to use the engine.

### Known limitations

- Edits don't change scripts already running. Click the green flag again to apply them.
- Clicking a separate stack during playback can change variables and sprite appearance. Its speech bubbles and pen strokes won't appear. List changes from that stack won't sync if the project has more than 20,000 list items in total.

## Building and developing

Install Rust 1.100 with the `wasm32-unknown-unknown` target, `wasm-bindgen` 0.2.130, Blood 0.0.19, clang, lld, Node.js, and npm. Release builds use `wasm-opt` to fit Cloudflare Workers' 25 MiB limit per static asset. CI uses Binaryen 133.

From the repository root, build the engine first, then the web app.

```sh
sh engine/build.sh
cd web
npm ci
npm run build
```

The build writes to `web/dist`. GitHub Actions can run the heavier builds and tests.

| Directory | Contents | CI |
| --- | --- | --- |
| [crates/](crates) | Rust and egui interface | `rust.yml` |
| [engine/](engine) | Project execution and rendering in Blood and JavaScript | `engine.yml` |
| [web/](web) | Host page and engine integration in `web/blood` | `build.yml` |
| [docs/](docs), [tools/](tools) | Design notes, verification tools, and benchmarks | |

For the engine integration smoke test, install Playwright and Chromium in `tools/pixeldiff`, then run this from the repository root.

```sh
bash .github/scripts/run-web-smoke.sh 5174 editor.html /tmp/http-blood.log web/tests/blood.mjs
```

If you're already serving `web/dist`, run `node tests/blood.mjs` from `web/`. The default address is `http://127.0.0.1:5174/`.

## Deployment

The [build workflow](.github/workflows/build.yml) uploads `web/dist` as the `web-dist` artifact. From the repository root, download it and deploy to Cloudflare Workers using `wrangler.jsonc`.

```sh
gh run download --name web-dist --dir web/dist
npx wrangler deploy
```

## License and credits

FastWarp is licensed under [GPL-3.0-only](LICENSE). The engine in `engine/` uses MPL-2.0. See [engine/LICENSES](engine/LICENSES) for the engine and bundled font licenses.

FastWarp reuses and ports GPL-3.0 code and assets from the following projects and retains their copyright notices.

- [TurboWarp scratch-gui](https://github.com/TurboWarp/scratch-gui), TurboWarp's fork of the Scratch Foundation's scratch-gui, GPL-3.0
- [scratch-blocks](https://github.com/scratchfoundation/scratch-blocks), Scratch Foundation, GPL-3.0, including files derived from Blockly under Apache-2.0
- [scratch-paint](https://github.com/scratchfoundation/scratch-paint), Scratch Foundation, GPL-3.0
- [Scratch Addons](https://github.com/ScratchAddons/ScratchAddons), GPL-3.0

FastWarp uses TurboWarp's `scratch-vm`, `scratch-render`, `scratch-audio`, `scratch-storage`, and `scratch-svg-renderer` packages under their respective licenses.

## Disclaimer

FastWarp is an independent, unofficial project. It has no affiliation with or endorsement or support from TurboWarp, Scratch, the Scratch Foundation, or the MIT Scratch Team. Scratch is a trademark of the Massachusetts Institute of Technology (MIT). FastWarp uses the name solely to describe compatibility with Scratch projects.

Please report FastWarp bugs in [this repository's issue tracker](https://github.com/rbstxt/fastwarp/issues). TurboWarp and the Scratch Team don't handle FastWarp issues.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for issue and pull request guidelines.
