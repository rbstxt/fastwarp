# `vreg_14_sb3_save_load_roundtrip`

Saving a project and loading it back: the File menu down to an `.sb3` download, and those exact
bytes back into the editor — in FastWarp and in Reference TurboWarp.

## What it does

Both editors build the same small project:

- a top-level `move (10) steps` at workspace `(40, 40)` with its `math_number` shadow (`10`),
- the sprite renamed to `RoundTrip` through `vm.renameSprite`
  (`virtual-machine.js:1359-1390`, the entry point the sprite-info field uses),
- a sprite variable `roundTripVar = 42`.

Then, in each build:

1. **File → Save to your computer** is opened and clicked, and the Playwright `download` is
   captured. The suggested name must end in `.sb3` and the bytes must start with the ZIP magic
   `PK` (`vm.saveProjectSb3`, `web/host.js::saveProject`, `containers/sb3-downloader.jsx`).
2. The document is reloaded (`page.reload`) and **the captured `.sb3` is loaded again** through
   File → Load from your computer (its file chooser).
3. The VM state is read before the save and after the load and must be identical.

## Assertions

1. **Menu located from rendered text/rects, never a fixed coordinate.**
   - Reference: the `File` `.menu-bar-item` box and the drop-down `<li>` rects come from the DOM.
   - FastWarp: a sweep of the bar reads egui's PointingHand canvas cursor (every `.menu-bar-item`
     sets it while hovered, `components/menu-bar/menu-bar.css:64-67`, `rw-gui/src/menu_bar.rs`),
     the File item is the one whose drop-down paints `Save to your computer` in the text
     telemetry, and the rows are the white ink bands measured inside the painted accent drop-down
     rectangle (`components/menu/menu.css:1-31`), in the order the labels were rasterized.
   - The File System Access pickers are hidden in both contexts (`hideFilePickers`), so the menu is
     the documented five-item one whose save item downloads the project
     (`menu-bar.jsx:670-688`, `containers/sb3-downloader.jsx:203-215`) instead of opening a native
     picker Playwright cannot drive.
2. **The download is a real `.sb3`.** A download event fires, the name ends in `.sb3`, the bytes
   start with `PK`.
3. **The round-trip is exact within each build.** The full target summary — sprite and stage names,
   every block's opcode, top-level flag, workspace `x`/`y`, input wiring (by the child block's
   opcode) and field values, every variable name/value/type, costume and sound names — is equal
   before the save and after the load. Block and comment ids are deliberately excluded:
   TurboWarp's `tw-compress-sb3.js` rewrites them on save, and `deserializeInputDesc` re-creates
   compressed primitives with fresh ids, so ids are not a round-trip invariant.
4. **The rendered surfaces come back.** The loaded editing target is `RoundTrip`, the
   `motion_movesteps` ink box in the workspace is within 4px of the pre-save box, the reloaded
   sprite pane is within 900 changed px of the pre-save frame, and the selected tile's label ink
   is unchanged (±6px).
5. **Both builds agree.** Cross-build, each sprite's block signatures, variables and costume/sound
   counts match before the save and after the load, the loaded block ink boxes agree within 8px,
   the tile label ink within 6px, and the `Save to your computer` / `Load from your computer` rows
   sit at the same offset (±2px, row centres) inside the drop-down.

## Load path

The File menu row is always located and clicked first, in both builds, and the check asserts the
row exists and sits at the reference's offset. The bytes then go in through the chooser Playwright
catches for that click; when the programmatic click of the menu's own hidden `<input type=file>`
does not surface a chooser in time, they go in through that same element — the reference's
`sb-file-uploader-hoc.jsx:112-131` input appended to `<body>`, or FastWarp's host `#project-file`
that the menu row clicks in `web/host.js` (`loadProjectFile: () => file.click()`). Up to three
attempts re-open the menu, so a missed click cannot leave it closed, and the report records
`menuFileChooser`, `usedLoadHook` and the per-attempt `loadAttempts` path in the artifact. The
menu → chooser wiring is also covered by `b9/g2_file_load_sb2_no_mouse_move_and_title`.

## Notes from the first runs

- **Block and comment ids do not survive a save/load.** TurboWarp's `serialization/tw-compress-sb3.js` rewrites
  block and comment ids on save and `sb3.js::deserializeInputDesc` re-creates compressed input primitives with
  fresh `uid()`s, so `vreg14_move` comes back under another id. The check compares opcode, top-level flag, `x`/`y`,
  input wiring (by the child's opcode) and field values instead of ids.
- **The reference prefers `showOpenFilePicker`** over its own `<input type=file>`
  (`sb-file-uploader-hoc.jsx:92-131`), so both pickers are hidden (`hideFilePickers`); the load then uses the
  chooser the menu row opens, or the input that row clicks when Playwright does not surface a chooser.
- **The download promise is armed immediately before the click**, because the FastWarp hover sweep to find the
  File row takes seconds and an earlier promise has expired by then.
- **The menu bar is sampled from egui's canvas cursor and the text telemetry**, not from small clip screenshots,
  which tripped the SwiftShader capture stall and its CDP retry.
