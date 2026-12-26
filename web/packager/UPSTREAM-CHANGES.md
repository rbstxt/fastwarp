# Upstream copy and FastWarp changes

The code under `web/packager/packager`, `web/packager/scaffolding`, `web/packager/addons`,
`web/packager/common`, and the translation tables under `web/packager/locales` is derived from
TurboWarp/packager commit 33ff9ff, which is licensed under the Mozilla Public License 2.0.

FastWarp changes in this branch:

- rebrands the user-visible package as FastWarp Packager while retaining upstream copyright notices;
- serves scaffolding from this repository instead of packagerdata.turbowarp.org;
- embeds the FastWarp engine runtime in the scaffolding bundle and supplies the compiler only while packaging;
- layers the FastWarp engine canvas over scratch-render and connects it with `connectBlood`;
- lets the engine read costume, sound and font bytes back from the embedded project archive or
  sibling assets because scratch-vm's packaged runtime drops those bytes after decoding them;
- replaces the Svelte application shell with `web/packager/host.js`, implementing the
  `window.fastwarpPackager` bridge used by the Rust packager page;
- marks desktop application targets whose official runtimes cannot be fetched cross-origin as
  unavailable instead of downloading them from TurboWarp's server;
- adapts webpack asset, CSS-module and extension-worker loading so exported single-file HTML works offline;
- compiles sb3 project data while packaging and embeds the resulting wasm and static image compressed when deflate wins, so supported exports start without the compiler wasm;
- blanks initial variable and list values in the exported project.json when the compiled static image carries them, restores them into scratch-vm from that image before the project starts, and fails the load visibly if the image cannot be read;
- copies scratch-vm's current variables, lists, look, layer order, tempo and video state over the precompiled artifact before the engine starts, and refuses the artifact when the loaded project's structure differs;
- builds a reduced scaffolding without custom-extension workers, unused large extensions or duplicate instrument mp3s, selecting the full scaffolding whenever analysis cannot prove those parts absent;
- embeds only the instrument sample pack and built-in SVG fonts that the serialized project can reach;
- replaces scratch-storage in packaged scaffolding with a small asset store: exported projects never use its fetch worker, upload machinery or retrying proxy tools;
- routes monitor and scaffolding variable edits through `vm.setVariableValue` so the engine copy stays synchronized;
- fixes pointer-lock Y coordinates to use stage height and mirrors unbounded pointer-lock input into the engine;
- keeps the engine running across dynamic stage-size changes by updating its IO block, renderer projection and pen layer.
