# Upstream copy and FastWarp changes

The code under `web/packager/packager`, `web/packager/scaffolding`, `web/packager/addons`,
`web/packager/common`, and the translation tables under `web/packager/locales` is derived from
TurboWarp/packager commit 33ff9ff, which is licensed under the Mozilla Public License 2.0.

FastWarp changes in this branch:

- rebrands the user-visible package as FastWarp Packager while retaining upstream copyright notices;
- serves scaffolding from this repository instead of packagerdata.turbowarp.org;
- embeds the FastWarp engine runtime, compiler, fonts and instrument samples in the scaffolding bundle;
- layers the FastWarp engine canvas over scratch-render and connects it with `connectBlood`;
- lets the engine read costume, sound and font bytes back from the embedded project archive or
  sibling assets because scratch-vm's packaged runtime drops those bytes after decoding them;
- replaces the Svelte application shell with `web/packager/host.js`, implementing the
  `window.fastwarpPackager` bridge used by the Rust packager page;
- marks desktop application targets whose official runtimes cannot be fetched cross-origin as
  unavailable instead of downloading them from TurboWarp's server;
- adapts webpack asset, CSS-module and extension-worker loading so exported single-file HTML works offline;
- routes monitor and scaffolding variable edits through `vm.setVariableValue` so the engine copy stays synchronized;
- fixes pointer-lock Y coordinates to use stage height and mirrors unbounded pointer-lock input into the engine;
- keeps the engine running across dynamic stage-size changes by updating its IO block, renderer projection and pen layer.
