# Security

RustWarp loads Scratch projects from the public Scratch site, from URLs, and from the user's own
disk. A project file is untrusted input: it is JSON and a ZIP archive the author controls.

FastWarp's UI does not reject or truncate a project because of its size or counts. List length,
block count, costume and sound count, target count, ZIP/JSON byte size, and SVG element count
are not capped. The UI focuses on drawing the project; the runtime remains the authority on what
it can execute.

The checks that remain are for correctness and user safety, not resource ceilings:

## Project input

- **Duplicate archive entries** (`web/project-guard.js` `guardDuplicateEntries`,
  `crates/rw-host-core/src/project_guard.rs` `guard_duplicate_entries`). `JSZip` keeps the last
  entry of a duplicated path while a central-directory scan may keep the first, so an attacker
  could show the loader a benign `project.json` while the VM reads another one (bug #37). Any
  repeated entry name, or more than one `project.json` / `sprite.json` candidate, is refused.
  The web fast path leaves ZIP64 archives to the JSZip fallback instead of pre-scanning them.
- **Malformed block graphs** (`web/project-guard.js` `traverseBlockGraph` /
  `assertNoOrphanCycles`, `crates/rw-host-core/src/project_guard.rs`
  `count_reachable_blocks`). A block shared by two parents or a loop in `next`/inputs would make
  `scratch-vm`'s recursive workspace serializer expand forever. The guard walks each block record
  at most once, iteratively; editor mode validates entry points, while player mode skips the walk
  because it never builds a workspace. The block workspace model (`crates/rw-blocks/src/model.rs`
  `Workspace::finish_ingest`) repairs broken graphs it receives — cuts loops and dangling edges,
  unlinks shared children, and drops missing roots — so every later layout/edit walk is linear.
- **Workspace ingestion** (`crates/rw-blocks/src/model.rs`) has no block, XML-node, binary-byte or
  input-depth ceiling. The workspace XML reader is a streaming pull parser with an explicit element
  stack, and block graph walks, mutation parsing, cloning, comparison, debugging, serialization,
  encoding (`web/workspace-binary.js`) and dropping are all iterative, so `<mutation>` nesting and
  script nesting are unbounded. The native host (`crates/rw-native-runtime/js/host.js`) swaps
  `scratch-vm`'s recursive `blocks.toXML` for an iterative serializer while it emits the workspace;
  block count and input depth are not capped.

## SVG uploads and costumes

- Uploaded SVGs go through TurboWarp's `scratch-svg-renderer` `fixForVanilla` / `sanitizeByteStream`
  on the web (`web/asset-actions.js`) and the native port `sanitize_svg` / `write_passive_svg` in
  `crates/rw-app/src/native_assets.rs`. Scripts, `on*` handlers, `javascript:` URLs and foreign
  namespaces/markup are stripped; only passive vector content remains.
- The costume editor (`crates/rw-paint/src/vector.rs`) and the native passive rebuild keep a
  depth guard (`MAX_SVG_DEPTH = 128`) because the SVG stack itself recurses on element depth:
  roxmltree 0.20 (`src/tokenizer.rs:519-618`), usvg 0.45.1 (`src/parser/converter.rs:503-584`)
  and resvg 0.45.1 (`src/render.rs:10-58`). The paint `Element` tree also walks recursively, so
  deeper SVGs cannot be consumed safely without replacing those libraries. SVG byte size and
  element count are not capped.
- Native bitmap uploads keep the `8192`-pixel maximum edge (`MAX_BITMAP_DIM`) shared with the VM
  and GPU texture paths. GIF frame count is not truncated.

## Runtime security and downloads

- The web host ports TurboWarp's security manager (`web/security-manager.js`,
  `crates/rw-host-core/src/security.rs`): custom extension loads ask for user trust and show the
  sandboxed/unsandboxed choice, untrusted network fetches and downloads require confirmation, and
  project extension URLs are checked before loading. The desktop host does not load custom
  extensions.
- TurboWarp's invalid-project dialog and download confirmations are unchanged.

## UI resource constants

Display-side caches and texture limits stay bounded independently of project size: the thumbnail
cache in `web/assets.js` is a 32 MiB LRU with a 1024 px raster edge, and the native bitmap decoder
keeps the 8192 px edge above. These bound display memory, not what projects may contain.

## Tests

`web/tests/project-guard.test.mjs` covers the duplicate-entry and block-graph checks;
`web/tests/workspace-rejection-latch.test.mjs` covers the editor rejection latch;
`crates/rw-host-core/src/project_guard.rs` and `crates/rw-blocks/src/model.rs` carry Rust unit
tests for the same invariants and repairs. The size-limit fixture suite and its runners have been
removed.
