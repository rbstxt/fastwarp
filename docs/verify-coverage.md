# User regression coverage

This page maps the bug classes users reported to the checks in `tools/verify/`, including the checks added in
`tools/verify/extras/verify_user_regressions.mjs`.

Canonical environment for every assertion: 1280×720 CSS px, DPR 1, English unless the check says
otherwise, default red accent, Reference TurboWarp pinned by
`TURBOWARP_REF_COMMIT=28132778f766e97d1cc7553bc5e4f269c6737bb8`. Checks that compare pixels use
that build as the source of truth; checks that do not take exact values from `reference/` with the
source location written next to the assertion.

## Summary table

| Bug class | Existing checks (file :: check id) | What they assert | Gaps found | New check |
| --- | --- | --- | --- | --- |
| (a) Text / number inputs — focus, typing, commit on blur / Enter / Tab, IME, prompts | `tools/verify/verify_batches.mjs` :: `b10_buffered_input_and_small_stage_info` | Sprite-info `x` commits `42` on click-outside blur, `y` commits `-33` on Shift+Tab; Small Stage info card is 90–99px with no `ShowDirection` text overlap | Block text/number fields (`math_number`, `text` shadows) had no typing/commit test; `#answer` had no autofocus/typing/Enter test | `vreg_1_block_field_commit`, `vreg_2_ask_prompt_focus_enter` |
| | `tools/verify/extras/verify_b12_extras.mjs` :: `b12_extra_4_textinput_grapheme_cursor_and_ime_escape` | Sprite name / project title ZWJ + combining + Japanese cursor stepping and single Backspace; IME Escape cancels composition but preserves the existing prefix | — | — |
| | `tools/verify/extras/verify_b12_extras.mjs` :: `b12_extra_5_regression_guard_rtl_question_and_ext_color1` | Arabic RTL `#question` wrapper, button 0–10px from the answer left edge, answer padding, light-blue accent | Layout only, no typing/commit | covered by `vreg_2` |
| | `tools/verify/extras/verify_b5_extras.mjs` :: `b5_extra_5_fullscreen_escape_after_monitor_and_question` | `#answer` accepts text, `QUESTION(null)` hides the prompt and clears stale text, Escape exits fullscreen | — | — |
| | `tools/verify/extras/verify_w4_extras.mjs` :: `w4_project_title_select_all_and_clean_blur` | Project-title select-all and blur commit | — | — |
| (b) Dropdowns — block fields and searchable dropdowns | `tools/verify/verify_batches.mjs` :: `b3_searchable_dropdowns` | Searchable dropdown typed text is dark on white, ArrowDown+Enter selects a filtered option, non-shadow variable dropdown is orange not yellow | Plain `field_dropdown` (addon off) had no anchor / width / height / select check | `vreg_3_block_dropdown_plain` |
| | `tools/verify/verify_batches.mjs` :: `b6_blocks_i18n_and_define_return` | `sensing_of` PROPERTY searchable dropdown filters and selects the sprite-local `s2_secret` | — | — |
| | `tools/verify/extras/verify_b11_extras.mjs` :: `b11x_block_switching` | Block-switching menus show clean localized labels, no `%1` / raw opcodes | — | — |
| | `tools/verify/extras/verify_b9_extras.mjs` :: `g4_restore_points_player_embed_guard_and_dropdown_escape` | Restore-points interval dropdown: first Escape closes the dropdown, second closes the modal | — | — |
| (c) Card colours — sprite / costume / sound tiles, library cards, selected / hover per theme | `tools/verify/extras/verify_b12_extras.mjs` :: `b12_extra_1_light_blue_and_theme_tokens` | Dark selected Sprite1 card: white label text, accent footer/bar; dark Stage selector header white text; theme CSS vars | Only the *selected* sprite card; no hover/unselected or costume/sound tile pixels, no reference capture | `vreg_4_cards_reference_colors` |
| | `tools/verify/extras/verify_b4_extras.mjs` :: `b4_extra_5_folders_deep` | Folder tile tint composited over `$ui-secondary`, 2×2 collage, folder menus | Folder-specific tint only | — |
| | `tools/verify/extras/verify_b10_extras.mjs` :: `b10_extra_5_libraries_and_backpack_parity` | Library list cards, thumbnail strip, dark-mode card body colours | Libraries only, no selected/hover sprite/costume/sound tiles | covered by `vreg_4` for selector tiles |
| (d) Custom block definitions — define hat, arguments, make-a-block dialog | `tools/verify/verify_batches.mjs` :: `b2_custom_block_inputs` | Make-a-Block modal creates a `procedures_definition` + prototype with number + boolean inputs, 2 argument ids, 0 TypeErrors | No rendered pixel check of the define hat with all three argument kinds | `vreg_5_define_args_reference` |
| | `tools/verify/verify_batches.mjs` :: `b6_blocks_i18n_and_define_return` | Inline 1-row define hat (`<=108px`), `return` label localized, no raw opcode | — | — |
| | `tools/verify/extras/verify_b11_extras.mjs` :: `b11x_block_switching` | Custom argument switches per argument | — | — |
| (e) Ctrl/Cmd+F find bar | `tools/verify/verify_batches.mjs` :: `b3_find_bar` | Ctrl/Cmd+F from focused workspace, dropdown ≥200px, tab-scoped results, carousel, two-step Escape | No green-flag result colour, no `min-height: 128px` panel check | `vreg_6_find_bar_flag_green_min_height` (green + 128px list) |
| | `tools/verify/extras/verify_b11_extras.mjs` :: `b11x_find_bar_scroll_height` | 1st Escape restores full list height; 10 costumes are not clipped | Updated with the `min-height: 128px` fix | `vreg_6` covers the value; b11x keeps the scroll-height behavior |
| | `tools/verify/extras/verify_b4_extras.mjs` :: `b4_extra_3_modal_key_guards` | Find bar cannot be focused / hijack Ctrl+F behind a modal | — | — |
| (f) Multiple languages — en/ja, layout, translated labels, live switch | `tools/verify/verify_batches.mjs` :: `b6_blocks_i18n_and_define_return` | `ja` block labels (`動かす` present, English absent), inline define hat | Blocks only; no menu/tab/sprite-info labels, no layout-vs-reference, no live switch | `vreg_7_ja_chrome_layout`, `vreg_8_locale_live_switch` |
| | `tools/verify/extras/verify_b9_extras.mjs` :: `g3_locale_ja_reload_vm_html_no_pollution` | `?locale=ja` / `?locale=ar`, `vm.getLocale()`, `<html lang/dir>`, reload, no `tw:language` pollution | Requires a page load | `vreg_8` covers the in-app switch |
| | `tools/verify/extras/verify_b12_extras.mjs` :: `b12_extra_5_...` | Arabic RTL question input layout | — | — |
| | `tools/verify/extras/verify_b8_extras.mjs` :: `b8_extra_6_multilocale_labels_and_rtl_duration` | Sound editor multi-locale labels and RTL duration order | — | — |
| (g) Zoom rendering — scale with zoom, crisp at max | `tools/verify/verify_zoom_pixeldiff.mjs` (all cases) | 20-case matrix `zmin 0.3 / zdefault 0.675 / z1.0 / z2.0 / zmax 3.0` × light/dark × en/ja against Reference TurboWarp, `>16/255` workspace ceilings 0.72–3.13%, 11-region breakdown | Covered; no gap | — (this file also probes the selected-shape paint stall that broke the b4 extras screenshots) |
| (h) Extra animations — FastWarp fading/animating chrome that TurboWarp switches instantly | — | Nothing asserted timing: menu/context-menu/popup/modal open, tab switch, hover fill and wheel scroll were never compared across frames | egui's `Style::animation_time` (0.2 s) faded every area, window, popup, collapsing header and scroll bar; `ScrollAnimation` animated `scroll_to_rect`; `unprocessed_wheel_delta` spread a mouse-wheel notch over ~0.2 s; the stage-header toggle icons ran an invented `scale(0.92)` press animation | `vreg_11_no_extra_menu_animation` |
| (i) Bundled addon chrome — a Scratch Addons UI element that FastWarp draws itself (block-count label in the menu bar) | — | The block-count addon had no check at all: nothing asserted the label's text, its slot in `.menu-bar_main-menu`, or that FastWarp's painted label matches TurboWarp's | The addon's label was invented as `Blocks: N` flush against the right edge of the bar; nothing tied the Rust menu-bar painter to the addon's `msg("blocks", {num})` plural span | `vreg_10_block_count_label` |
| (j) Undo / redo of a block gesture — Ctrl+Z restores a moved block, Ctrl+Shift+Z re-applies it | — | Nothing exercised the block workspace's undo/redo stack at all: no check dragged a block and pressed the shortcut, so a missing history entry, a lost block, or a redo that restored the wrong coordinates would have shipped silently | The workspace history was never compared with TurboWarp's `Blockly.onKeyDown_` undo/redo path, and no rendered assertion tied the VM coordinates to the pixels | `vreg_12_undo_redo_block_edit` |
| (k) Renaming a sprite through the sprite-info name field — the new name reaches the VM, the field itself and the sprite-pane tile | — | Nothing renamed a sprite through its name field and then checked that the rest of the chrome followed: the VM could rename while the field or the tile kept the old string, and no check tied the committed `renameSprite` to any rendered surface | `b12_extra_4` types into the same field but only asserts cursor/IME semantics (the field's own text, never the tile); no check compared the tile label or the field's repaint with TurboWarp | `vreg_13_sprite_rename_propagates` |
| (l) Sharing a script between sprites — dragging a block script from the workspace onto another sprite's tile copies it there, and the `of [sprite]` menu lists a renamed sprite | — | Nothing dragged a script out of the workspace: the sprite pane's drop path (`handleBlockDragEnd` → `shareBlocksToTarget`), the `.raised` drop-hover tile feedback and the block-to-tile hit test had no coverage, so a drop that did nothing, a copy that lost the script's shadow or a drag that deleted the source would have shipped silently. `vreg_13` left the `of [sprite]` dropdown out of scope because it needs a second target | No check called `vm.shareBlocksToTarget` from the UI, none asserted that a non-editing tile is raised while blocks are dragged, and nothing compared the `sensing_of` object menu with the live target list after a rename | `vreg_15_drag_script_to_sprite` |
| (m) Renaming a costume in the paint editor / a sound in the sound editor — the new name reaches the VM, the editor field, the costume/sound tile and the `switch costume to [ ]` / `play sound [ ]` option lists | — | The paint and sound editor name fields had no rename check at all: `b8_extra_3` types into the sound field only to assert Escape cancels, and no check tied `renameCostume` / `renameSound` to the asset tile or to the block dropdown menus, so a stale tile label or a menu built from the pre-rename name would have shipped silently | `vreg_13` covers the sprite field only; neither the paint editor nor the sound editor was driven through its own name field, and the asset-list tiles / `looks_costume` / `sound_sounds_menu` menus were never compared with TurboWarp | `vreg_17_costume_sound_rename` |
| Screenshot reliability (Part 2) | `tools/verify/verify_batches.mjs` :: `b9_settings_modal_dark_and_uploads` | Dark Advanced Settings + sprite uploads | Timed out at `page.screenshot` on `dde28c3` | harness fix in `helpers.mjs` + `vreg_9_selected_shape_screenshot` |

## Adding a check

New `vreg` checks go one per file in `tools/verify/extras/vreg/` (see its README) and are documented in
`docs/verify-coverage/vreg_NN.md` (what it asserts and how it locates controls). Add a summary row to the table
above when adding a check.

## What the new checks assert

- **`vreg_1_block_field_commit`** — injects `move (10) steps`, clicks the white number pill, types
  `42` + Enter → VM field `NUM` is `42` and `42` is painted; types `7` + click-outside → `7`; types
  `9` + Tab → `9`; typing after focus is lost must not mutate the field.
- **`vreg_2_ask_prompt_focus_enter`** — `QUESTION` focuses `#answer`, typing without a click reaches
  it, Enter emits `ANSWER` with the typed text and hides the prompt.
- **`vreg_3_block_dropdown_plain`** — with `editor-searchable-dropdowns` off, clicking the
  `KEY_OPTION` pill opens a menu horizontally anchored to the pill, below it, ≥60px tall, and
  clicking the second row changes `KEY_OPTION`.
- **`vreg_4_cards_reference_colors`** — for light and dark, compares FastWarp and Reference
  TurboWarp pixel counts for the sprite tile selected/hover (fill `$ui-white`, accent `#ff4c4c`),
  unselected (`$ui-secondary` background), plus selected costume and sound tile fill/border.
- **`vreg_5_define_args_reference`** — creates `define do %s with %n and %b` with text/number/boolean
  arguments in both editors; compares the pink My-Blocks bounding box (anchor ≤8px, size ≤8×6px) and
  requires all three argument labels painted.
- **`vreg_6_find_bar_flag_green_min_height`** — find bar query `flag`: ≥8 pixels of `#4cbf56`
  (`find-bar/userstyle.css:108-109`) and a ≥150px panel for one match (`min-height: 128px` at
  `userstyle.css:78` plus the input card).
- **`vreg_7_ja_chrome_layout`** — menu/tab/sprite-info/toolbox labels translated in ja and
  `tabs_bar`/`sprite_info`/`sprite_list` region diffs vs Reference TurboWarp ≤4%/5%/5%.
- **`vreg_8_locale_live_switch`** — Settings → Language → 日本語 updates blocks (`歩動かす`), menu
  (`ファイル`) and tabs (`コード`) without a reload, and persists `tw:language=ja`.
- **`vreg_9_selected_shape_screenshot`** — reproduces the b4 check-3a stall (Costumes tab, selected
  shape, select all): the rAF loop must stay ≥5fps with max gap ≤1s, and a clipped 540×540 capture
  must complete in 8s. Full-surface timing and frame/canvas diagnostics are reported in `details`.
- **`vreg_10_block_count_label`** — enables the `block-count` addon and asserts the label three ways
  per (locale, theme), for en/ja × light/dark:
  1. **Text** — Reference TurboWarp's span is `order: 1`, 8px after the feedback link, `12px/700`,
     and FastWarp paints the identical string: `0 blocks` in English (`{num, plural, one {1 block}
     other {# blocks}}`, `addons-l10n/en.json:112`) and `0 ブロック` in Japanese
     (`addons-l10n/ja.json:91`) — never `Blocks: N`.
  2. **Slot** — in pixels, the label ink starts the same distance after the **Feedback button's right
     edge** as in the reference (one `gap: 0.5rem`, `menu-bar.css:5-11`, plus the glyph's left side
     bearing), and it is not flush against the account-info group (the original P0). The comparison
     is deliberately relative: the two builds' Feedback labels differ by construction
     (`FastWarp GitHub` vs the localized `TurboWarp Feedback`, `docs/pixel-parity.md`), which moves
     every absolute x in the band, so an absolute screen-rect diff can never be green.
  3. **Form** — the label's ink box (width/height/top row, `12px` bold inherited from `.menu-bar`,
     `menu-bar.css:31-33` + `css/units.css:25`) and its per-column glyph-coverage profile match the
     reference at the best sub-pixel phase (L1 < 0.25 of the reference ink mass, ink-mass ratio
     0.9–1.11). A `Blocks: N` prefix, a different font size/weight, or a label pinned elsewhere all
     fail this.
- **`vreg_11_no_extra_menu_animation`** — opens the menu-bar `File` drop-down and the Sprite1 context
  menu and captures the frame right after the opening click plus a settled frame 12 frames later.
  Both menus must have painted (`changed ≥ 200` px versus the closed state) and the settled frame
  must be identical within 2 px (`>16/255`), i.e. no fade. TurboWarp has no transition on either
  surface: `components/menu/menu.css:1-16` and `components/context-menu/context-menu.css:5-18`
  (the latter only transitions `opacity` while *closing*), while egui fades a new area over
  `Style::animation_time`. The unit tests in `crates/rw-theme/src/style.rs` assert that the
  installed style sets `animation_time == 0.0` and `scroll_animation == ScrollAnimation::none()`,
  and `crates/rw-app/src/lib.rs` asserts that a wheel notch is delivered to egui as sub-8-point
  pieces so it is applied on the frame it arrives.
- **`vreg_12_undo_redo_block_edit`** — injects one top-level `move (10) steps` at workspace
  `(40, 40)` in both editors, drags it 150×150 screen px by a point taken from the rendered
  Motion-blue ink (`#4C97FF`, `scratch-blocks/core/colours.js:29`), then presses Ctrl/Meta+Z and
  Ctrl/Meta+Shift+Z. It requires the same four states from both builds: after the drop the VM
  block moved (`|x-40| > 20`), after undo the VM position is back at `(40, 40)` and the block's
  painted ink box is within 2px of the pre-drag box, after redo the VM position is the dropped one
  and the ink box is back within 2px of the moved box. The frames are also compared with
  `diffRegion`: the undo frame must match the pre-drag frame (≤150px at `>16/255`) and must differ
  from the redo frame (>300px). Cross-build, the start and undone ink boxes agree within 3px and
  the dropped/redone boxes within 8px (drag rounding). `scratch-blocks/core/blockly.js:212-251`
  maps Ctrl/Cmd+Z to undo and Ctrl/Cmd+Shift+Z (or Ctrl+Y) to redo.
- **`vreg_13_sprite_rename_propagates`** — renames `Sprite1` to `Sprite Bot` through the
  sprite-info name field in both editors and requires the whole chain, not just the VM call:
  1. **Field located from pixels** — the name field is the only `width: 8rem`
     (`components/sprite-info/sprite-info.css:75-77`) pill in the `sprite_info` region
     (`region_diff.mjs` 782,464–1208,560). The check finds the two vertical border columns of a
     128±8px pill with a ≥4-row vertical run (the `2rem` radius, `components/forms/input.css:4-17`,
     makes the side borders vertical only around the pill's middle) and clicks 12px inside it — no
     hard-coded control coordinate.
  2. **VM** — after Ctrl/Cmd+A, typing `Sprite Bot` and Enter, the editing target's name is
     `Sprite Bot` in both builds (`vm.renameSprite`).
  3. **Name field** — its pixels change by ≥10 at `>18/255` in both builds, and the reference's
     `<input>` value reads `Sprite Bot`.
  4. **Sprite pane** — the pane changes by ≥40px, the selected tile's white label ink on the
     accent footer (`sprite-selector-item.css:64-72,90-93`) is >8px wider than before, and the
     reference's `.sprite-selector-item_sprite-name` no longer contains `Sprite1`.
  5. **Cross-build** — the tile label ink boxes agree within 6px wide / 4px tall both before and
     after, so a stale label (the old, shorter string) or a different string cannot pass.
  Out of scope: the `of [sprite]` block dropdown, because upstream `spriteMenu`
  (`reference/scratch-gui/src/lib/blocks.js:119-133`) excludes the editing target, so it needs a
  second target and an editing-target switch — covered by `vreg_15_drag_script_to_sprite`.
- **`vreg_15_drag_script_to_sprite`** — adds a second sprite through `vm.duplicateSprite`
  (`scratch-vm src/virtual-machine.js:1444`), injects one top-level `move (10) steps` into the
  first sprite and drags it out of the workspace onto the second sprite's tile, then renames the
  second sprite and opens the first sprite's `of [sprite]` menu. Both editors must agree on:
  1. **Tiles from pixels** — the selected tile is the pane's only accent (`$looks-secondary`)
     card; its bottom row band gives the card's bottom, the walk up to the pane background gives
     its top, and the second tile is the next full-height card column to the right, past the 4px
     selection ring (`sprite-selector-item.css:25-29`) and the 8px `$space` wrapper gap
     (`sprite-selector.css:33`). No hard-coded tile coordinate; the two builds' rects must agree
     within 6px.
  2. **Drop-hover feedback** — with the script held over the sprite pane but not over a tile, the
     target tile carries `$drop-highlight` (`#FF8C8C`, `lib/themes/accent/red.js:16`) in both
     builds: `.raised` fills every non-editing tile while blocks are dragged
     (`sprite-list.jsx:68-77`, `sprite-selector.css:88-95`; FastWarp
     `crates/rw-gui/src/target_pane/sprite_list.rs:283-295`). Zero such pixels at rest, ≥1200 while
     dragging, and the covered fraction of the tile within 0.25 of the reference. The tile must
     also repaint when the script leaves the workspace (≥300px) and while it hovers the tile
     (≥200px).
  3. **The copy** — on release over the tile TurboWarp shares the script
     (`containers/target-pane.jsx:163-171` → `vm.shareBlocksToTarget`,
     `src/virtual-machine.js:1618-1645`; FastWarp `crates/rw-blocks/src/input.rs:888-906`): the
     second sprite gains a top-level `motion_movesteps` whose `STEPS` shadow still holds `10`, the
     first sprite keeps its own script with the same value, and the two blocks are different ids
     (a copy, not a move).
  4. **`of [sprite]` menu** — the reporter is injected with its object menu on `_stage_`
     deliberately (`renameSprite` rewrites a stale object field,
     `src/engine/blocks.js:1045-1066`, which would hide a bad menu), then the second sprite is
     renamed to `Robot 2` and the object pill is clicked at a point taken from the reporter's
     rendered ink. The menu must open in both builds, list `Stage` then `Robot 2` (scratch-gui
     `lib/blocks.js:119-133,211-216`; FastWarp `crates/rw-blocks/src/toolbox.rs:1056-1067`), and
     clicking the second row must commit `OBJECT = 'Robot 2'` in the VM — a stale menu cannot pass,
     because its second row would select the old name.
- **`vreg_17_costume_sound_rename`** — renames the current costume to `costume two` through the
  paint editor's name field and the current sound to `sound two` through the sound editor's name
  field, in both editors, and requires the whole chain. The default project has no sounds, so both
  builds first get the same 0.25s WAV sound named `snd1` through the VM.
  1. **Fields located from pixels** — FastWarp's editors are egui canvases, so the name pill is
     found from the two long horizontal border rows of the `2rem` input
     (`scratch-paint components/forms/input.css:4-17`, `scratch-gui
     components/sound-editor/sound-editor.css:55-57`; border `hsl(0,0,0,0.15)` over `#ffffff`),
     32px apart, in the editors' first row. Reference TurboWarp exposes the real `<input>` rect;
     both are used exactly as rendered, and the tab rects come from the reference DOM
     (`[role="tab"]`, `gui.jsx:339-387`) so both builds click the same pixels.
  2. **VM** — after Ctrl/Cmd+A, typing the new name and Enter, `editingTarget.sprite.costumes[0]`
     and `.sounds[0]` carry the new names in both builds (`renameCostume` / `renameSound`).
  3. **Name field** — its pixels change by ≥10 at `>18/255`, and the reference's `<input>` values
     read the new names.
  4. **Asset tile** — the selected tile's white label ink on the accent footer
     (`sprite-selector-item.css:64-72,90-93`) is >6px wider than before in both builds; the
     reference's `.sprite-selector-item_sprite-name` reads the new names, and the list region
     changes by ≥20px.
  5. **Dropdown option lists** — `switch costume to [ ]` and `play sound [ ]` are injected at
     `(40,40)` / `(40,200)` with a deliberately stale shadow field. The menu is opened by clicking
     the pill, located from its rendered secondary colour (`scratch-blocks/core/colours.js:34-45`;
     the shadow block's fill is `looks.secondary` / `sounds.secondary`), and the first row is
     selected. The shadow field must become the new name in both builds, the reference's
     `.blocklyDropDownDiv .goog-menuitem` list must contain it, and FastWarp must have rasterized
     the new option string after the menu opened.
  6. **Cross-build** — the tile label ink boxes agree within 6px wide / 4px tall before and after,
     so a stale label call cannot pass both the growth and the parity check.

## Harness notes

**Screenshot timeouts that were a locator bug.** `openAdvancedSettingsModal()` used to click x=335 first; at
1280 px that is the Addons button (`Settings` 0–104, `File`, `Edit`, `Addons` ~286–370, `Advanced` ~378–480), so
the capture was of the Addons settings modal over the costume editor, which timed out under SwiftShader. The
Advanced Settings modal itself was not the problem. `helpers.mjs` now captures with `animations: 'disabled'`,
`caret: 'hide'` and a 15 s timeout, retries once through CDP `Page.captureScreenshot` with the same clip, then
collects rAF/canvas/frame diagnostics and throws `ScreenshotTimeoutError`; `verify_b4_extras.mjs` catches that per
check, captures the paint region as a 540×540 clip and aims at the Advanced button (420 px).
`vreg_9_selected_shape_screenshot` records the idle cadence plus clipped/full-surface/Advanced Settings capture
timings in its report.

**Checks located from pixels or the Reference DOM.** FastWarp's chrome is an egui canvas, so the Rust side has no
DOM for Playwright. Harnesses read the geometry that Reference TurboWarp's DOM reports for the same theme/locale
and click FastWarp at those offsets, or locate controls from painted pixels (selectors, ink boxes, borders,
telemetry). This is the pattern in `paint-addons`, `spl`, `paint-text`, `verify_drag_parity.mjs` and the `vreg`
checks.

**Colour, filter and paint-order references.** `vreg_4_cards_reference_colors` checks the selected/hover
sprite tile fill `$ui-white` and accent `#ff4c4c`, the unselected `$ui-secondary` background, and selected
costume and sound tile fill/border in light and dark themes. `vreg_6_find_bar_flag_green_min_height` checks the
green flag result colour `#4cbf56` and a panel tall enough for `min-height: 128px` plus the input card.

**Live locale switch (`vreg_8_locale_live_switch`).** The check switches Settings → Language → 日本語 and requires
the menu bar, tabs, sprite info and the injected block to update without a reload (`rw-i18n` exposes a monotonic
`revision()` bumped by `init_locale`, `set_locale` and `install_locale_pack`; `rw-blocks` includes it and the
locale in its palette signature, so layout, flyout, dropdown caches and target caches rebuild) and checks
`tw:language=ja` is persisted. `b6_blocks_i18n_and_define_return` and `vreg_7_ja_chrome_layout` cover the
initial Japanese layout.

**Block-count label (`vreg_10_block_count_label`).** The check reads the rendered label rather than an absolute
band because the band contains the intentionally different `FastWarp GitHub` feedback label, which moves as a
whole. It polls the text telemetry for `/^(\d+) (blocks?|ブロック)$/` because `rw-theme` rasterizes each glyph run
once and caches it, so `fillText` telemetry only appears on the frame that first paints a run. It compares the
label's ink start relative to the feedback button edge and the ink box and per-column coverage profile against
the reference; it also requires the label text to be `N blocks` / `N ブロック` from the addon's plural message,
not `Blocks: N`.

**Paint addon row and sprite list (`paint-addons`, `spl`).**
`tools/verify/extras/verify_paint_addon_row.mjs` diffs the costume editor's bottom row — the `paint-snap` and
`onion-skinning` button groups (`reference/scratch-gui/src/addons/addons/paint-snap/ui.js:31-78`,
`addons/onion-skinning/userscript.js:582-606`) — against the Reference build for light/dark × en/ja, then diffs
both addon settings popovers and checks that the settings half of each group opens one.
`tools/verify/extras/verify_sprite_list_behaviour.mjs` covers sprite card selection/hover, the add-button drawer
animation (`CLOSE_DELAY` 300 ms then the 1 s `max-height` collapse, `action-menu.css:76-80`), the right-click
menu rows, delete, drag-reorder, add-sprite and keyboard navigation. The paint check locates the addon groups
through the Reference DOM geometry (fallback: the 1280×720 positions measured from
`crates/rw-addons/src/paint.rs:33-40`) and mounts the Reference paint editor only after clicking the Costumes
tab, because scratch-gui renders it on demand. The sprite-list check reads the visible React context menu
(`pointer-events` not `none`), since `react-contextmenu` keeps hidden menus for every tile mounted.

```sh
node tools/verify/extras/verify_paint_addon_row.mjs \
  --build=web/dist --ref=tools/pixeldiff/out/scratch-gui/build \
  --out=tools/verify/out/extras/paint-addons/report.json [--no-shots]
node tools/verify/extras/verify_sprite_list_behaviour.mjs \
  --build=web/dist --ref-build=tools/pixeldiff/out/scratch-gui/build \
  --out=tools/verify/out/extras/spl/report.json [--shots]
```

**hide-flyout animation parity (`hf`).** `tools/verify/extras/verify_hide_flyout.mjs` enables the addon in both
Reference TurboWarp and FastWarp under the canonical environment (1280×720 CSS px, DPR 1, light theme, red
accent, en), hovers the category rail, leaves to the workspace, and samples `.blocklyFlyout`'s x offset every
animation frame for the whole transition. It compares the normalised progress curve (`0` = the closed
`margin-left: calc(0px - var(--sa-flyout-width) - 10px)` at `hide-flyout/style.css:38-41`, `1` = the open margin)
against the reference with linear interpolation at shared times (`CURVE_VALUE_TOLERANCE = 0.09`,
`END_STATE_TOLERANCE_PX = 2`) and asserts the end states match. A Rust software-GPU frame can take ~200 ms, so the
reference curve is placed on its own measured 25%/75% progress crossings and the FastWarp mirror publishes the
transition instant (`slideElapsedMs`, `slideSeq`) next to the progress. FastWarp paints the palette into its own
canvas, so `rw-blocks` mirrors the live `.blocklyFlyout` rect onto `window.__rwBlocksDebug` when the page defines
it (`crates/rw-blocks/src/addon_hooks.rs::publish_debug_flyout`); the reference side reads the real
`.blocklyFlyout` element.

| Check | What it asserts |
| --- | --- |
| `hf_speed_none` | Instant (`0s`, userscript.js:19): first frame already at the open/closed margin |
| `hf_speed_short` | 0.2s `margin` transition, CSS `ease` curve (userscript.js:20, style.css:33-36) |
| `hf_speed_default` | 0.3s curve (userscript.js:23 — the addon default) |
| `hf_speed_long` | 0.5s curve (userscript.js:22) |
| `hf_modes` | "Palette area hover": same curve and the 32×32 lock (style.css:63-68) is present |
| `hf_lock_load` | "Open by default": both editors start locked and ignore `mouseleave` (userscript.js:49-61, 83) |

```sh
node tools/verify/extras/verify_hide_flyout.mjs \
  --build=web/dist --ref-build=tools/pixeldiff/out/scratch-gui/build \
  --out=tools/verify/out/extras/hf.json [--check=hf_speed_default]
```

**Batch checks and their fixtures.** `b2_ui_text_and_addons_settings` checks the four straight edges of the
unchecked 20 px volume-slider checkbox (the light theme's 15%-black border over white is about `#d9d9d9`,
`scratch-gui/src/lib/themes/gui/light.js:19`). `b4_drag_drop_and_reorder_inputs` waits for each add-input card
to become interactive and for the new argument field to appear and receive focus before typing, then requires
the left arrow to reorder both named arguments in the VM prototype. `b4_extra_5_folders_deep` verifies the
remove label on first open and uses the popup pixels on reopen, when unchanged labels can come from the text
texture cache; it checks that removal preserves the five sprites and their order.
`b3_find_bar` uses two flag hats (TurboWarp indexes event hats on the Code tab,
`scratch-gui/src/addons/addons/find-bar/userscript.js:183-190,218-244,278-280`) and requires a visible matching
row, both carousel positions, and a costume result that appears only on the Costumes tab.
`b5_modal_monitor_zorder_and_bleed` waits for the Advanced Settings header before checking monitor stacking and
input routing. `b11x_addons_html_polish` gives the Motion swatch a unique fixture colour and clicks the Import
button in the rendered footer row with search focused; the hex test requires the valid edit to be saved and the
invalid edit to leave that same value in storage, and the import test requires the first click to open the chooser
and the selected file to change an addon setting. `verify_drag_parity.mjs` opens `editor.html` in both builds,
loads the same SB3 fixture with serialized shadow inputs at default zoom and zero pan, and checks the insertion
marker and mid-drag pixels, the VM splice and post-drop pixels, deletion and cursor feedback over both palette
areas, and clicking a child block to run its stack root; failed visual or interaction checks save the idle,
mid-drag and post-drop frames.

**Harness locators (b2 footer export, w4 player Edit menu).** `b2_ui_text_and_addons_settings` reads the
`.footer-buttons` row after scrolling the list to its end, from the 32 px `$ui-secondary` fills
(`settings.css:70-90,534-540`) whose centre row carries `$text-primary` labels; Export is the second label and the
download must still be `rustwarp-addon-settings.json` with an `addons` object. The player document is a single
scroll (`crates/rw-app/src/lib.rs::show_player`; `.menu` is in normal flow, not fixed), so
`w4_player_metadata_author_description` scrolls the document back to the start, scans the 48 px bar's centre row
for the item spans (laid out from the left edge with 4 px gaps inside an item and 24 px between items) and clicks
the third span, retrying other spans only until the dropdown answers with the Edit-only labels (`Turn on Turbo
Mode`, `Turn on/off 60 FPS Mode`); `Restore` must be absent.

## Running

```sh
node tools/verify/extras/verify_user_regressions.mjs \
  --build-dir=web/dist \
  --ref-build-dir=tools/pixeldiff/out/scratch-gui/build \
  --out=tools/verify/out/extras/vreg.json [--shots] [--check=vreg_1_block_field_commit]

node tools/verify/verify_zoom_pixeldiff.mjs --self-test
```

The checks are local scripts: no workflow in `.github/workflows/` runs `tools/verify/` at present. See
`tools/verify/README.md` for prerequisites and `tools/pixeldiff` for the pinned Reference build.

## Past fixes and where they are checked

| Fix | Bug | Check |
| --- | --- | --- |
| `af13cb6` | Inline block field input (focus, caret, commit) | `b10_buffered_input_and_small_stage_info` + `vreg_1_block_field_commit` |
| `b95214a` | Block geometry / input field geometry | `b6_blocks_i18n_and_define_return` + `vreg_5_define_args_reference` |
| `22d44c0` | Dropdown anchors tied to menu geometry | `vreg_3_block_dropdown_plain` |
| `fba4421` / `23865fd` | Searchable dropdown UI (blank search, width, dark checkmark) | `b3_searchable_dropdowns` |
| `9c96e62` | Filtered `sensing_of` dropdown commit via ArrowDown + Enter | `b6_blocks_i18n_and_define_return` |
| `40e61be` | Dark-mode sprite card drop-shadow / drag tint | `b12_extra_1_light_blue_and_theme_tokens` (selected card) + `vreg_4_cards_reference_colors` (selected/hover/unselected, light/dark) |
| `1f72bf2` | Selector item delete/card layout, pixel-snapped block text | `vreg_4_cards_reference_colors` + `verify_zoom_pixeldiff` |
| `d193b2e` | Sprite-info buffered input blur/Escape, dynamic columns | `b10_buffered_input_and_small_stage_info` |
| `2af2379` | Grapheme-cluster cursor / IME cancel | `b12_extra_4_textinput_grapheme_cursor_and_ime_escape` |
| `0ab5776` / `e42b994` | Live locale refresh of the block workspace, toolbox and dropdowns | `vreg_8_locale_live_switch` |
| recent | Variable/list/message prompt and new-block default name follow the live locale | `crates/rw-blocks/src/widgets.rs` unit tests + `vreg_8_locale_live_switch` |
| `698151b` / `4d72184` | Find-bar UI and Escape routing | `b3_find_bar` (two-step Escape) |
| `5a3c833` | Find-bar dynamic sizing / empty collapse | `b11x_find_bar_scroll_height` |
| `eaaa557` | Find-bar fixtures match indexed items | `b11x_find_bar_scroll_height` |
| `9df613d` | Green-flag find result colour + 128px min height | `vreg_6_find_bar_flag_green_min_height` |
| `ac6e7bf` | Block-count label: `N blocks` plural one 8px bar gap after the Feedback item | `vreg_10_block_count_label` |
| recent | `tw-disable-cloud-variables` keeps the cloud row disabled instead of removing it | `b11x_tw_disable_cloud_variables` |
| recent | Sound editor "Sound" label uses the inherited `CanvasText` colour | `b12_extra_3_cursors_and_global_tooltips_5_surfaces` |
| `35b889b` / `ac1b098` | Zoom-scaled strokes, atlas text, dropdown pill at zoom | `verify_zoom_pixeldiff.mjs` (20-case matrix) |
| `381d2a5` | Same-frame modifier races, text focus leaks | `b4_extra_4_canvas_mod_shift_f` + `b3_find_bar` |
| recent | Dragging a deletable block over the category rail uses the toolbox handdelete cursor | `verify_drag_parity.mjs` — "drag over category rail: delete cursor + deletion" |
| recent | Addon-settings export reads the footer row from the rendered buttons after scrolling to the end | `b2_ui_text_and_addons_settings` |
| recent | Player Edit-menu check clicks the rendered menu-bar span | `w4_player_metadata_author_description` |
