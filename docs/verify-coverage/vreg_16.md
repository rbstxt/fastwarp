# vreg_16 — costume-editor keyboard actions

File: `tools/verify/extras/vreg/16_paint_keyboard_actions.mjs`

## What it asserts

Opens the Costumes tab on a seeded vector costume (480×360 SVG with a 200×120 `#ff1744`
rectangle, imported at 2x into the 960×720 project artboard, `scratch-paint helper/layer.js:5-10`)
in FastWarp **and** Reference TurboWarp, then drives the paint editor's keyboard contract:

| step | reference |
| --- | --- |
| ArrowRight | `1 / paper.view.zoom` project px (`helper/selection-tools/nudge-tool.js:28`) |
| Shift+ArrowRight | `NUDGE_MORE_MULTIPLIER = 15` × that (`nudge-tool.js:6,29-30`) |
| Delete | `deleteSelection()` drops the selection (`hocs/keyboard-shortcuts-hoc.jsx:64-68`, `helper/selection.js:253-264`) |
| Ctrl/Cmd+Z | `onUndo()` restores it (`keyboard-shortcuts-hoc.jsx:70-71`) |
| Escape | `clearSelection()` (`keyboard-shortcuts-hoc.jsx:61-63`, `helper/selection.js:140-143`) |

1. **Located, not hard-coded** — the seeded shape is found in the screenshot (the `#ff1744` mask in
   the paint panel; `g ≤ 60` keeps the `#ff4c4c` accent out) and the click that selects it is the
   shape's own centre. The canvas mapping comes from rendered pixels plus the exported costume: the
   painted box and the costume's ink box are the same rectangle, so their ratio is the canvas zoom
   (0.77 derived; the reference's `paper.view.zoom` is 0.775 and must agree within 0.02) and the pair
   gives the 960×720 artboard's screen rect. Both builds must derive the same zoom.
2. **ArrowRight** — each build's VM costume ink moves by `1 / zoom` project px (±15%) and the canvas
   paints the shape 1 screen px further right (rejected above 4px; the builds must agree within 1px
   painted and 1 project px in the VM).
3. **Shift+ArrowRight** — `15 / zoom` project px (±2%) and 15 screen px; each build must show a
   10–20x ratio to the plain nudge, the builds must agree within 2px, and the reference's `window.paper`
   item bounds (`containers/paint-editor.jsx:32`) must move by the painted amount.
4. **Delete** — the VM costume has no ink left, the canvas paints no `#ff1744` pixel, and the
   reference's paper layer holds exactly one item fewer (paper keeps its own guide item, bounds
   `-240,-180..1200,900`).
5. **Ctrl/Cmd+Z** — the shape comes back: the restored VM bounds match the pre-delete bounds within 2
   project px in each build (6 project px across builds, the same tolerance `verify_paint_tools.mjs`
   uses for costume ink), the painted shape returns to ≥85% of its pixel count, and the reference's
   paper item count returns to its pre-delete value.
6. **Escape** — after re-selecting the shape (≥100 `#009dec` guide px, `helper/guides.js:5`), Escape
   must remove the selection box, handles and rotation arrow (≤10% of the guide pixels, at most 30px)
   and the reference's paper must report 0 selected items.

Out of scope: pages that need a text input focused, resize/rotate handles, and the bitmap editor's
`Ctrl/Cmd+A` select-all.

## Notes

- **Hover outline is not asserted here.** With the select tool over an **unselected** vector item,
  FastWarp paints a 1px `#009dec` outline around its bounds (`crates/rw-paint/src/canvas.rs:1858-1869`),
  while TurboWarp's select tool draws nothing for a hovered item (no hover highlight in
  `reference/scratch-paint/src/helper/selection-tools/select-tool.js` or `move-tool.js`). That is an
  extra-chrome difference of the same class as `vreg_11`, unrelated to the keyboard contract, so the
  check leaves the pointer over the shape for one capture and moves it off before measuring, recording
  the hover outline as `details.rustwarp.steps.escape.guidesHoveringShape` versus the reference's
  value. The keyboard contract itself matched.
- **Calibration.** The artboard is a transparent checkerboard, so a white-rectangle locator would match
  the whole paint panel; the calibration instead compares the painted shape with the exported costume.
  Paper keeps its own guide item, so item counts are compared as deltas rather than against zero.
