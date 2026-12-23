//! Port of TurboWarp's `variable-manager` addon (`addons/variable-manager/userscript.js`,
//! `addons/variable-manager/style.css`).
//!
//! Every size and colour below is taken from the reference checkout
//! `reference/scratch-gui/src/addons/addons/variable-manager/` and the scratch-gui stylesheets the
//! addon inherits (`components/asset-panel/asset-panel.css`, `components/forms/input.css`).
//! Numbers marked "measured" were read off Reference TurboWarp at 1280×720, DPR 1.
//!
//! Copyright (C) 2021-2023 Scratch Addons contributors
//! SPDX-License-Identifier: GPL-3.0-only

use std::collections::HashSet;

use egui::{Color32, CornerRadius, Id, Rect, Sense, Stroke, StrokeKind, Ui, pos2, vec2};
use rw_core::AppState;
use rw_theme::{
    Mode, TextInput, Theme,
    text::{self, Overflow, TextStyle},
};
use serde::Deserialize;
use serde_json::json;

use crate::Addons;

// ---------------------------------------------------------------------------------------------
// Metrics — `addons/variable-manager/style.css`
// ---------------------------------------------------------------------------------------------

/// `.sa-var-manager { padding: 18px }` — style.css:20.
const PANEL_PADDING: f32 = 18.0;
/// `.asset-panel_wrapper { border: 1px solid $ui-black-transparent }` — asset-panel.css:7.
const PANEL_BORDER: f32 = 1.0;
/// `[dir="ltr"] .wrapper { border-top-right-radius: $space; border-bottom-right-radius: $space }`
/// — asset-panel.css:13-16 ($space = 0.5rem = 8px, css/units.css:4).
const PANEL_RADIUS: u8 = 8;

/// `.sa-var-manager-searchbox { width: 25% }` — style.css:28.
const SEARCH_WIDTH_FRACTION: f32 = 0.25;
/// `.input-form { height: 2rem }` — components/forms/input.css:5 (2rem = 32px).
const SEARCH_HEIGHT: f32 = 32.0;
/// `.sa-var-manager-searchbox { border-radius: 4px }` — style.css:32 (overrides input.css:17).
const SEARCH_RADIUS: u8 = 4;
/// `.sa-var-manager-searchbox { margin-bottom: 4px }` — style.css:29.
const SEARCH_MARGIN_BOTTOM: f32 = 4.0;
/// `.sa-var-manager-searchbox { font-size: 0.75rem }` — style.css:36 (12px), with
/// `.input-form { font-weight: bold }` — components/forms/input.css:10.
const SEARCH_FONT_SIZE: f32 = 12.0;
/// `.sa-var-manager-searchbox { padding: 8px; padding-right: 32px }` — style.css:30-31.
const SEARCH_PAD_START: f32 = 8.0;
const SEARCH_PAD_END: f32 = 32.0;
/// `.sa-var-manager-searchbox { background-size: 18px 18px }` — style.css:34.
const SEARCH_ICON: f32 = 18.0;
/// `.sa-var-manager-searchbox { background-position: calc(100% - 7px) center }` — style.css:35.
const SEARCH_ICON_INSET: f32 = 7.0;
/// `.input-form { border-width: 1px }` — components/forms/input.css:14.
const SEARCH_BORDER: f32 = 1.0;

/// `.sa-var-manager-heading { font-size: large; margin: 6px 0 }` — style.css:58-60.
/// `large` is an absolute CSS size keyword (18px), independent of the 13.6px parent.
const HEADING_FONT_SIZE: f32 = 18.0;
const HEADING_MARGIN: f32 = 6.0;
/// Line box of an 18px bold Helvetica run (`line-height: normal`, style.css:55-61); measured:
/// the `.sa-var-manager-heading` span is 22px tall.
const HEADING_LINE_HEIGHT: f32 = 22.0;

/// `.asset-panel_wrapper { font-size: 0.85rem }` — components/asset-panel/asset-panel.css:10;
/// the cells inherit 13.6px through `button, input, … { font: inherit }`.
const ROW_FONT_SIZE: f32 = 13.6;
/// `.sa-var-manager * > input { padding: 8px }` — style.css:74, and
/// `.sa-var-manager-value > textarea { padding: 8px }` — style.css:82.
const CELL_PADDING: f32 = 8.0;
/// `.sa-var-manager td { border: 1px solid $ui-black-transparent }` — style.css:119-122.
const CELL_BORDER: f32 = 1.0;
/// `.sa-var-manager .sa-var-manager-value { width: 75% }` — style.css:67-69 (name keeps 25%).
const VALUE_WIDTH_FRACTION: f32 = 0.75;
/// Measured pitch of a one-line variable row: the 32.5px `<input>` plus the collapsed 1px cell
/// border (style.css:71-77 + 119-122).
const ROW_HEIGHT: f32 = 33.5;
/// The row's border box starts half a pixel above the cell content (collapsed border + the input's
/// 0.5px inline centring); measured: row 181.5, input 182.
const CELL_VERTICAL_INSET: f32 = 0.5;
/// `.sa-var-manager-value > textarea { line-height: 2em }` — style.css:85 (2 × 13.6px = 27.2px).
const LIST_LINE_HEIGHT: f32 = 27.2;
/// A `<textarea>` defaults to `rows="2"`, so an empty list is two line boxes tall.
const LIST_MIN_LINES: usize = 2;
/// Measured difference between a list row and its textarea border box (74.5 − 70, 102.5 − 98).
/// The textarea is an inline-block, so its cell also holds the 2px collapsed borders plus the
/// baseline strut Chromium leaves under the box.
const LIST_ROW_SLACK: f32 = 4.5;

/// `.sa-var-manager-too-big { opacity: 0.8 }` — style.css:99.
const TOO_BIG_OPACITY: f32 = 0.8;
/// `updateValue()` size guards — userscript.js:99-103.
const MAX_SAFE_VALUE_LENGTH: usize = 1_000_000;
const MAX_SAFE_LIST_LENGTH: usize = 5_000_000;

/// `newValue.length` in `updateValue()` (userscript.js:99-103) is a JavaScript string length,
/// i.e. UTF-16 code units, not UTF-8 bytes. A value of 600_000 `😀` is 600_000 in JS but
/// 2_400_000 bytes in UTF-8, so the byte check would wrongly flag it as oversized.
fn js_string_length(value: &str) -> usize {
    value.encode_utf16().count()
}

/// Chrome's default `::placeholder` foreground in both themes; the addon never overrides it
/// (style.css:26-37) — measured rgb(117,117,117) on Reference TurboWarp light and dark.
const PLACEHOLDER: Color32 = Color32::from_rgb(0x75, 0x75, 0x75);

/// The `.sa-var-manager` text colour. The addon sets no `color`, so the manager and its plain
/// `<input>`s inherit the document colour, which `color-scheme`
/// (lib/themes/gui/light.js:2 / gui/dark.js:2) resolves to CanvasText: black in light, white in
/// dark. (Not `$text-primary`, which is what the search box explicitly asks for.)
fn canvas_text(theme: &Theme) -> Color32 {
    match theme.mode {
        Mode::Dark => Color32::WHITE,
        Mode::Light => Color32::BLACK,
    }
}

/// `.sa-var-manager-searchbox { width: 25% }` of the padded content box (style.css:28).
fn search_width(content_width: f32) -> f32 {
    content_width * SEARCH_WIDTH_FRACTION
}

/// `.sa-var-manager .sa-var-manager-value { width: 75% }` of the collapsed content box, so the
/// name/value divider sits this far from the table's left edge (style.css:67-69, 113-122).
/// Measured on Reference TurboWarp: a 744px table puts the divider at +186.25, leaving cells of
/// 185.75px and 557.25px.
fn column_split(row_width: f32) -> f32 {
    let inner = (row_width - CELL_BORDER).max(0.0);
    CELL_BORDER * 0.5 + inner * (1.0 - VALUE_WIDTH_FRACTION)
}

/// Border-box width of the value cell (style.css:67-69).
fn value_width(row_width: f32) -> f32 {
    (row_width - CELL_BORDER).max(0.0) * VALUE_WIDTH_FRACTION
}

/// `.sa-var-manager-value > textarea { padding: 8px; line-height: 2em }` (style.css:79-87).
/// `resizeInputIfList()` assigns `scrollHeight` (an integer) back to the height, so the border box
/// is the rounded line-box total; measured 70px for 2 rows, 98px for 3 and 152px for 5.
fn list_value_height(lines: usize) -> f32 {
    let lines = lines.max(LIST_MIN_LINES);
    (lines as f32 * LIST_LINE_HEIGHT + CELL_PADDING * 2.0).round()
}

/// Height of one table row. The list `<textarea>` is an inline-block, so its cell also holds the
/// 2px collapsed borders and the ~2.5px baseline strut below it; measured 74.5px for the 70px
/// empty textarea and 102.5px for a 3-line one.
fn row_height(is_list: bool, value_lines: usize) -> f32 {
    if is_list {
        list_value_height(value_lines) + LIST_ROW_SLACK
    } else {
        ROW_HEIGHT
    }
}

/// Distance from the top of the padded content box to the first section heading:
/// 32px search + 4px margin-bottom + 6px heading margin-top (style.css:26-37, 55-61).
/// Reference TurboWarp puts the heading top at 92 + 61 = 153 with an 18px padding and 1px border.
const CONTENT_TO_HEADING: f32 = SEARCH_HEIGHT + SEARCH_MARGIN_BOTTOM + HEADING_MARGIN;

#[derive(Default)]
pub(crate) struct VariableManager {
    search: String,
    rows: Vec<VarEntry>,
    /// Per-row derived data (key, lower-cased name, formatted value, cached height and
    /// JS string length). Kept in step with `rows` so a value change only reformats that row.
    row_ui: Vec<RowUi>,
    editing: Option<EditingCell>,
    refresh_at: f64,
    loaded: bool,
    dirty_version: u64,
    last_target: Option<String>,
    /// Whether the Variables tab was visible on the previous frame.
    visible: bool,
    /// `WrappedVariable.ignoreTooBig` per row key (userscript.js:88, 228-231).
    revealed: HashSet<String>,
    /// Last raw search text and its trimmed/lower-cased form, so the filter is rebuilt only
    /// when the text or the row metadata actually changes.
    filter_raw: String,
    filter_query: String,
    filter_built: bool,
    names_version: u64,
    filter_names_version: u64,
    local_indices: Vec<usize>,
    stage_indices: Vec<usize>,
    /// Width/RTL the cached value layouts were laid out at.
    value_geometry: Option<(u32, bool)>,
    /// Row index -> laid-out value text for the rows currently on screen.
    value_layouts: std::collections::HashMap<usize, text::TextLayout>,
    name_rtl: Option<bool>,
    /// Row index -> laid-out name text for the rows currently on screen.
    name_layouts: std::collections::HashMap<usize, text::TextLayout>,
    counters: VariableManagerCounters,
}

#[derive(Default, Debug)]
#[allow(dead_code)]
struct VariableManagerCounters {
    rows_rebuilt: u64,
    rows_updated: u64,
    value_text_builds: u64,
    filter_builds: u64,
    height_layouts: u64,
    value_layouts: u64,
    name_layouts: u64,
    rows_rendered: u64,
    painted_lines: u64,
}

struct RowUi {
    key: String,
    lower_name: String,
    value_text: String,
    js_len: usize,
    height: f32,
    /// `(width bits, rtl)` the cached height was measured at, for list rows.
    height_key: Option<(u32, bool)>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VarEntry {
    id: String,
    name: String,
    #[serde(rename = "type")]
    kind: String,
    is_cloud: bool,
    is_local: bool,
    target_id: String,
    value: serde_json::Value,
}

#[derive(Debug, Deserialize)]
struct VariablesPayload {
    #[serde(default)]
    local: Vec<VarEntry>,
    #[serde(default)]
    global: Vec<VarEntry>,
}

fn parse_variables_payload(value: serde_json::Value) -> Option<Vec<VarEntry>> {
    if value.is_object() {
        let mut payload: VariablesPayload = serde_json::from_value(value).ok()?;
        let mut rows = Vec::with_capacity(payload.local.len() + payload.global.len());
        rows.append(&mut payload.local);
        rows.append(&mut payload.global);
        return Some(rows);
    }
    serde_json::from_value::<Vec<VarEntry>>(value).ok()
}

enum EditingCell {
    Name {
        key: String,
        target_id: String,
        id: String,
        draft: String,
        focus: bool,
    },
    Value {
        key: String,
        target_id: String,
        id: String,
        is_list: bool,
        draft: String,
        focus: bool,
    },
}

/// The addon's tab icon (`addons/variable-manager/icon.svg`, fill `#855cd6`).
const TAB_ICON_SVG: &[u8] = include_bytes!("../assets/icons/variable-manager.svg");
/// The addon's search glyph (`addons/variable-manager/search.svg`, fill `#D3D3D3`).
const SEARCH_ICON_SVG: &[u8] = include_bytes!("../assets/icons/search.svg");

/// `addon.tab.recolorable()` rewrites the SVG's `#855cd6` to `--looks-secondary`
/// (`addons/api.js:678-697`). `.tab img { filter: grayscale(100%) }` then grayscales it while the
/// tab is not selected and `.tab.is-selected img { filter: none }` keeps the accent
/// (`components/gui/gui.css:137-161`), so `color` is the accent for the selected tab and
/// [`Theme::css_grayscale`] of it otherwise. Tinting a `#855cd6` source can never produce either
/// (tint multiplies the source channels), so the fill is rewritten instead.
pub fn paint_tab_icon(ui: &Ui, rect: Rect, color: Color32) {
    let svg = core::str::from_utf8(TAB_ICON_SVG).unwrap_or_default();
    // egui treats '#' as a URI fragment delimiter when checking the SVG extension.
    let rgb = format!("{:02x}{:02x}{:02x}", color.r(), color.g(), color.b());
    let svg = svg.replace("#855cd6", &format!("#{rgb}"));
    egui::Image::new(egui::ImageSource::Bytes {
        uri: format!("bytes://addon-icons/variable-manager-{rgb}.svg").into(),
        bytes: egui::load::Bytes::Shared(svg.into_bytes().into()),
    })
    .paint_at(ui, rect);
}

/// `.sa-var-manager-searchbox { background-image: url("search.svg") }` (style.css:27): the
/// material search glyph, which the reference fills with `#D3D3D3`
/// (`addons/variable-manager/search.svg`). The FastWarp copy of that glyph has no `fill`, so the
/// colour is set on the root (paths that opt out keep their own `fill="none"`).
fn search_icon() -> egui::Image<'static> {
    const FILL: &str = "#D3D3D3";
    let svg = core::str::from_utf8(SEARCH_ICON_SVG).unwrap_or_default();
    let svg = svg.replacen("<svg ", &format!("<svg fill=\"{FILL}\" "), 1);
    egui::Image::new(egui::ImageSource::Bytes {
        uri: "bytes://addon-icons/variable-manager-search.svg".into(),
        bytes: egui::load::Bytes::Shared(svg.into_bytes().into()),
    })
}

/// `updateValue()` — userscript.js:92-116.
fn value_text(value: &serde_json::Value, is_list: bool) -> String {
    if is_list {
        let Some(items) = value.as_array() else {
            return String::new();
        };
        let mut out = String::new();
        for (index, item) in items.iter().enumerate() {
            if index > 0 {
                out.push('\n');
            }
            match item {
                serde_json::Value::String(s) => out.push_str(s),
                other => {
                    use std::fmt::Write as _;
                    let _ = write!(out, "{other}");
                }
            }
        }
        out
    } else {
        match value {
            serde_json::Value::String(s) => s.clone(),
            serde_json::Value::Null => String::new(),
            other => other.to_string(),
        }
    }
}

/// Line count of a list value inside the value column, whose `<textarea>` is its full border box
/// (`resizeInputIfList()`, userscript.js:129-137).
fn list_lines(ctx: &egui::Context, text: &str, row_width: f32, style: TextStyle) -> usize {
    let width = (value_width(row_width) - CELL_PADDING * 2.0).max(1.0);
    text::layout(
        ctx,
        text,
        style.line_height(LIST_LINE_HEIGHT),
        Overflow::Wrap(width),
    )
    .lines
    .len()
}

fn row_ui(entry: &VarEntry, counters: &mut VariableManagerCounters) -> RowUi {
    let is_list = entry.kind == "list";
    let value_text = value_text(&entry.value, is_list);
    counters.value_text_builds += 1;
    RowUi {
        key: format!("{}:{}", entry.target_id, entry.id),
        lower_name: entry.name.to_lowercase(),
        js_len: js_string_length(&value_text),
        value_text,
        height: if is_list { row_height(true, 0) } else { ROW_HEIGHT },
        height_key: None,
    }
}

/// Paint only the lines of `layout` that intersect `clip`, so a list with hundreds of
/// thousands of items does not paint every line each frame.
fn paint_layout_clipped(
    painter: &egui::Painter,
    layout: &text::TextLayout,
    position: egui::Pos2,
    color: Color32,
    clip: Rect,
    counters: &mut VariableManagerCounters,
) {
    if layout.lines.is_empty() || clip.height() <= 0.0 {
        return;
    }
    if let Some(line_height) = layout.style.line_height.filter(|height| *height > 0.0) {
        // `line_metrics` returns the requested line-height for every line, so lines are evenly
        // spaced and the visible slice can be indexed directly.
        let first = ((clip.top() - position.y) / line_height)
            .floor()
            .max(0.0) as usize;
        let end = (((clip.bottom() - position.y) / line_height).ceil().max(0.0) as usize + 1)
            .min(layout.lines.len());
        if first >= end {
            return;
        }
        let mut top = position.y + first as f32 * line_height;
        for line in &layout.lines[first..end] {
            counters.painted_lines += 1;
            text::paint_baseline(
                painter,
                pos2(position.x, top + line.baseline),
                &line.text,
                layout.style,
                color,
            );
            top += line.height;
        }
        return;
    }
    let mut top = position.y;
    for line in &layout.lines {
        if top > clip.bottom() {
            break;
        }
        if top + line.height >= clip.top() {
            counters.painted_lines += 1;
            text::paint_baseline(
                painter,
                pos2(position.x, top + line.baseline),
                &line.text,
                layout.style,
                color,
            );
        }
        top += line.height;
    }
}

fn measure_section_rows(
    ctx: &egui::Context,
    rows: &[VarEntry],
    row_ui: &mut [RowUi],
    indices: &[usize],
    width: f32,
    rtl: bool,
    row_style: TextStyle,
    counters: &mut VariableManagerCounters,
) -> f32 {
    let width_bits = width.to_bits();
    let mut rows_height = 0.0f32;
    for &index in indices {
        let is_list = rows[index].kind == "list";
        let ui = &mut row_ui[index];
        if is_list {
            let key = (width_bits, rtl);
            if ui.height_key != Some(key) {
                counters.height_layouts += 1;
                let lines = list_lines(ctx, &ui.value_text, width, row_style);
                ui.height = row_height(true, lines);
                ui.height_key = Some(key);
            }
        } else {
            ui.height = ROW_HEIGHT;
            ui.height_key = None;
        }
        rows_height += ui.height;
    }
    rows_height + CELL_BORDER
}

impl VariableManager {
    fn invalidate_caches(&mut self) {
        self.row_ui.clear();
        self.value_layouts.clear();
        self.name_layouts.clear();
        self.local_indices.clear();
        self.stage_indices.clear();
        self.filter_raw.clear();
        self.filter_query.clear();
        self.filter_built = false;
        self.names_version = self.names_version.wrapping_add(1);
    }

    pub(crate) fn reset_for_project(&mut self) {
        self.rows.clear();
        self.editing = None;
        self.revealed.clear();
        self.last_target = None;
        self.refresh_at = 0.0;
        self.loaded = false;
        self.invalidate_caches();
    }

    pub(crate) fn request_refresh(&mut self) {
        self.refresh_at = 0.0;
    }

    /// Upstream unmounts the manager when another tab is active and runs `fullReload()` when it
    /// mounts again (`userscript.js:332-349`), so entering the tab refreshes the rows once.
    pub(crate) fn set_visible(&mut self, visible: bool) {
        if visible && !self.visible {
            self.loaded = false;
            self.refresh_at = 0.0;
        }
        self.visible = visible;
    }

    /// Replace the rows from a `getVariables` payload. When the variable ids and order are the
    /// same (the usual poll), only rows whose value/name changed are reformatted and invalidated.
    fn assign_rows(&mut self, parsed: Vec<VarEntry>) {
        let same_shape = self.rows.len() == parsed.len()
            && self
                .rows
                .iter()
                .zip(parsed.iter())
                .all(|(old, new)| old.target_id == new.target_id && old.id == new.id);
        if !same_shape {
            self.rows = parsed;
            self.row_ui.clear();
            self.row_ui.reserve(self.rows.len());
            for entry in &self.rows {
                let ui = row_ui(entry, &mut self.counters);
                self.row_ui.push(ui);
            }
            self.value_layouts.clear();
            self.name_layouts.clear();
            self.filter_built = false;
            self.names_version = self.names_version.wrapping_add(1);
            self.counters.rows_rebuilt += 1;
            return;
        }
        let mut names_changed = false;
        let mut changed_values = Vec::new();
        let mut changed_names = Vec::new();
        for (index, new) in parsed.into_iter().enumerate() {
            let old = &mut self.rows[index];
            let ui = &mut self.row_ui[index];
            let name_changed = old.name != new.name;
            let metadata_changed = name_changed
                || old.kind != new.kind
                || old.is_local != new.is_local
                || old.is_cloud != new.is_cloud;
            let value_changed = old.value != new.value;
            if metadata_changed || value_changed {
                if name_changed {
                    ui.lower_name = new.name.to_lowercase();
                    changed_names.push(index);
                    names_changed = true;
                }
                if old.is_local != new.is_local {
                    names_changed = true;
                }
                if old.kind != new.kind || value_changed {
                    let is_list = new.kind == "list";
                    ui.value_text = value_text(&new.value, is_list);
                    ui.js_len = js_string_length(&ui.value_text);
                    ui.height_key = None;
                    self.counters.value_text_builds += 1;
                    changed_values.push(index);
                }
                self.counters.rows_updated += 1;
                *old = new;
            }
        }
        if names_changed {
            self.names_version = self.names_version.wrapping_add(1);
        }
        if !changed_names.is_empty() {
            self.name_layouts
                .retain(|index, _| !changed_names.contains(index));
        }
        if !changed_values.is_empty() {
            self.value_layouts
                .retain(|index, _| !changed_values.contains(index));
        }
    }

    fn refresh_filter(&mut self) {
        if self.filter_raw != self.search {
            self.filter_raw.clear();
            self.filter_raw.push_str(&self.search);
            self.filter_query = self.search.trim().to_lowercase();
            self.filter_built = false;
        }
        if self.filter_built && self.filter_names_version == self.names_version {
            return;
        }
        self.local_indices.clear();
        self.stage_indices.clear();
        for (index, row) in self.rows.iter().enumerate() {
            if !self.filter_query.is_empty()
                && !self.row_ui[index].lower_name.contains(&self.filter_query)
            {
                continue;
            }
            if row.is_local {
                self.local_indices.push(index);
            } else {
                self.stage_indices.push(index);
            }
        }
        self.filter_built = true;
        self.filter_names_version = self.names_version;
        self.counters.filter_builds += 1;
    }

    fn show_content(
        &mut self,
        ui: &mut Ui,
        theme: &Theme,
        rtl: bool,
    ) -> (
        Option<(String, String, String)>,
        Option<(String, String, serde_json::Value)>,
    ) {
        let mut pending_rename = None;
        let mut pending_value = None;
        self.refresh_filter();
        let row_style = TextStyle::gui(ROW_FONT_SIZE);
        let heading_style = TextStyle::gui(HEADING_FONT_SIZE).bold();
        let text_color = canvas_text(theme);
        egui::ScrollArea::vertical()
            .id_salt("sa-var-manager-scroll")
            .auto_shrink([false, false])
            .show_viewport(ui, |ui, viewport| {
                let width = ui.available_width();
                if width <= 0.0 {
                    return;
                }
                let width_bits = width.to_bits();
                if self.value_geometry != Some((width_bits, rtl)) {
                    self.value_geometry = Some((width_bits, rtl));
                    self.value_layouts.clear();
                }
                if self.name_rtl != Some(rtl) {
                    self.name_rtl = Some(rtl);
                    self.name_layouts.clear();
                }
                let mut y = SEARCH_HEIGHT + SEARCH_MARGIN_BOTTOM;
                let mut sections: Vec<(bool, f32, f32, f32)> = Vec::with_capacity(2);
                for is_local in [true, false] {
                    let count = if is_local {
                        self.local_indices.len()
                    } else {
                        self.stage_indices.len()
                    };
                    if count == 0 {
                        continue;
                    }
                    let heading_y = y + HEADING_MARGIN;
                    let table_y = heading_y + HEADING_LINE_HEIGHT + HEADING_MARGIN;
                    let table_height = {
                        let (rows, row_ui, indices) = (
                            &self.rows,
                            &mut self.row_ui,
                            if is_local {
                                &self.local_indices
                            } else {
                                &self.stage_indices
                            },
                        );
                        measure_section_rows(
                            ui.ctx(),
                            rows,
                            row_ui,
                            indices,
                            width,
                            rtl,
                            row_style,
                            &mut self.counters,
                        )
                    };
                    y = table_y + table_height;
                    sections.push((is_local, heading_y, table_y, table_height));
                }
                let (content_rect, _) =
                    ui.allocate_exact_size(vec2(width, y), Sense::hover());
                let origin = content_rect.min;
                show_search_box(
                    &mut self.search,
                    ui,
                    Rect::from_min_size(origin, vec2(search_width(width), SEARCH_HEIGHT)),
                    theme,
                    rtl,
                );
                // `viewport` is relative to the content; the rows below are placed on screen.
                let visible_top = origin.y + viewport.min.y;
                let visible_bottom = origin.y + viewport.max.y;
                for (is_local, heading_y, table_y, table_height) in sections {
                    let heading_rect = Rect::from_min_size(
                        pos2(origin.x, origin.y + heading_y),
                        vec2(width, HEADING_LINE_HEIGHT),
                    );
                    if heading_rect.bottom() >= visible_top
                        && heading_rect.top() <= visible_bottom
                    {
                        let heading = if is_local {
                            rw_i18n::addon_msg_or(
                                "variable-manager/for-this-sprite",
                                "Variables for this sprite",
                            )
                        } else {
                            rw_i18n::addon_msg_or(
                                "variable-manager/for-all-sprites",
                                "Variables for all sprites",
                            )
                        };
                        let layout =
                            text::layout(ui.ctx(), heading, heading_style, Overflow::Visible);
                        let position =
                            pos2(heading_rect.left(), heading_rect.center().y - layout.size.y * 0.5);
                        layout.paint(ui.painter(), position, text_color);
                    }
                    let table_rect = Rect::from_min_size(
                        pos2(origin.x, origin.y + table_y),
                        vec2(width, table_height),
                    );
                    if table_rect.bottom() < visible_top || table_rect.top() > visible_bottom {
                        continue;
                    }
                    let split = column_split(width);
                    let ppp = ui.pixels_per_point();
                    let snap = |value: f32| (value * ppp).round() / ppp;
                    let divider = if rtl {
                        table_rect.right() - split
                    } else {
                        table_rect.left() + split
                    };
                    let rule_x = snap(divider + CELL_BORDER * 0.5) - CELL_BORDER * 0.5;
                    ui.painter().rect_stroke(
                        table_rect,
                        CornerRadius::ZERO,
                        Stroke::new(CELL_BORDER, theme.ui_black_transparent),
                        StrokeKind::Inside,
                    );
                    ui.painter().rect_filled(
                        Rect::from_min_max(
                            pos2(rule_x, table_rect.top()),
                            pos2(rule_x + CELL_BORDER, table_rect.bottom()),
                        ),
                        CornerRadius::ZERO,
                        theme.ui_black_transparent,
                    );
                    let mut row_y = table_rect.top() + CELL_BORDER * 0.5;
                    let mut first_row = true;
                    let indices = if is_local {
                        &self.local_indices
                    } else {
                        &self.stage_indices
                    };
                    for &row_index in indices {
                        let pitch = self.row_ui[row_index].height;
                        let row = Rect::from_min_size(
                            pos2(table_rect.left(), row_y),
                            vec2(width, pitch),
                        );
                        if row.bottom() < visible_top {
                            row_y += pitch;
                            first_row = false;
                            continue;
                        }
                        if row.top() > visible_bottom {
                            break;
                        }
                        if !first_row {
                            let row_line_y = snap(row_y + CELL_BORDER * 0.5) - CELL_BORDER * 0.5;
                            ui.painter().rect_filled(
                                Rect::from_min_max(
                                    pos2(table_rect.left(), row_line_y),
                                    pos2(table_rect.right(), row_line_y + CELL_BORDER),
                                ),
                                CornerRadius::ZERO,
                                theme.ui_black_transparent,
                            );
                        }
                        let (name_rect, value_rect) = if rtl {
                            (
                                Rect::from_min_max(
                                    pos2(divider, row.top()),
                                    row.max,
                                ),
                                Rect::from_min_max(
                                    row.min,
                                    pos2(divider, row.bottom()),
                                ),
                            )
                        } else {
                            (
                                Rect::from_min_max(
                                    row.min,
                                    pos2(divider, row.bottom()),
                                ),
                                Rect::from_min_max(
                                    pos2(divider, row.top()),
                                    row.max,
                                ),
                            )
                        };
                        let key = &self.row_ui[row_index].key;
                        let editing_name = matches!(
                            &self.editing,
                            Some(EditingCell::Name { key: k, .. }) if k == key
                        );
                        let editing_value = matches!(
                            &self.editing,
                            Some(EditingCell::Value { key: k, .. }) if k == key
                        );
                        let is_list = self.rows[row_index].kind == "list";
                        let frozen = self.editing.is_some();
                        self.counters.rows_rendered += 1;
                        show_name_cell(
                            &mut self.editing,
                            &mut self.name_layouts,
                            ui,
                            row_index,
                            &self.rows[row_index],
                            &self.row_ui[row_index],
                            name_rect,
                            text_color,
                            row_style,
                            rtl,
                            frozen && !editing_name,
                            &mut self.counters,
                            &mut pending_rename,
                        );
                        show_value_cell(
                            &mut self.editing,
                            &mut self.revealed,
                            &mut self.value_layouts,
                            ui,
                            row_index,
                            &self.rows[row_index],
                            &self.row_ui[row_index],
                            value_rect,
                            is_list,
                            text_color,
                            row_style,
                            rtl,
                            frozen && !editing_value,
                            &mut self.counters,
                            &mut pending_value,
                        );
                        row_y += pitch;
                        first_row = false;
                    }
                }
            });
        (pending_rename, pending_value)
    }
}

impl Addons {
    pub fn variable_manager_enabled(&self) -> bool {
        self.active.enabled("variable-manager")
    }

    pub fn show_variable_manager(&mut self, ui: &mut Ui, state: &AppState, theme: &Theme) {
        let now = ui.input(|i| i.time);
        let editing_target = state.editing_target.as_deref();
        let target_changed = self.variables.last_target.as_deref() != editing_target;
        if target_changed {
            self.variables.last_target = editing_target.map(str::to_owned);
            self.variables.editing = None;
            self.variables.revealed.clear();
            self.variables.refresh_at = 0.0;
            self.variables.loaded = false;
        }
        // `fullReload()` / `quickReload()` return while `preventUpdate` is set
        // (userscript.js:282-324), so polling stops while a cell has focus. Upstream refreshes from
        // `runtime._step`, which also runs while the project is stopped: a slider monitor or the
        // last step of a project can still change a value then.
        let frozen = self.variables.editing.is_some();
        let needs_poll = !frozen
            && (!self.variables.loaded
                || target_changed
                || now >= self.variables.refresh_at);
        if needs_poll {
            if let Some(value) = self.invoke("getVariables", &json!({}))
                && let Some(parsed) = parse_variables_payload(value)
            {
                self.variables.assign_rows(parsed);
            }
            self.variables.loaded = true;
            self.variables.refresh_at = now + if state.running { 0.2 } else { 1.0 };
        }
        if !frozen {
            let wait = (self.variables.refresh_at - now).max(0.0);
            ui.ctx()
                .request_repaint_after(std::time::Duration::from_secs_f64(wait));
        }

        let area = ui.available_rect_before_wrap();
        let rtl = rw_i18n::is_rtl();

        // `.asset-panel_wrapper` (asset-panel.css:4-21) merged with `.sa-var-manager`
        // (style.css:18-24): `$assets-background` fill, a 1px `$ui-black-transparent` border, and
        // an 8px radius on the inline-end side only.
        let radius = CornerRadius {
            nw: if rtl { PANEL_RADIUS } else { 0 },
            ne: if rtl { 0 } else { PANEL_RADIUS },
            sw: if rtl { PANEL_RADIUS } else { 0 },
            se: if rtl { 0 } else { PANEL_RADIUS },
        };
        ui.painter().rect(
            area,
            radius,
            theme.assets_background,
            Stroke::new(PANEL_BORDER, theme.ui_black_transparent),
            StrokeKind::Inside,
        );

        let content = area.shrink(PANEL_PADDING + PANEL_BORDER);
        if content.width() < 40.0 || content.height() < 40.0 {
            return;
        }
        let mut child = ui.new_child(
            egui::UiBuilder::new()
                .max_rect(content)
                .layout(egui::Layout::top_down(egui::Align::Min)),
        );
        child.set_clip_rect(content.intersect(child.clip_rect()));
        child.spacing_mut().item_spacing = vec2(0.0, 0.0);

        let (pending_rename, pending_value) =
            self.variables.show_content(&mut child, theme, rtl);

        if let Some((target_id, id, name)) = pending_rename {
            self.invoke(
                "renameVariable",
                &json!({ "targetId": target_id, "id": id, "name": name }),
            );
            self.variables.dirty_version = self.variables.dirty_version.wrapping_add(1);
            self.variables.refresh_at = 0.0;
            ui.ctx().request_repaint();
        }
        if let Some((target_id, id, value)) = pending_value {
            self.invoke(
                "setVariableValue",
                &json!({ "targetId": target_id, "id": id, "value": value }),
            );
            self.variables.dirty_version = self.variables.dirty_version.wrapping_add(1);
            self.variables.refresh_at = 0.0;
            ui.ctx().request_repaint();
        }
    }
}

/// The `.sa-var-manager-searchbox` input plus its `search.svg` background (style.css:26-43).
fn show_search_box(search: &mut String, ui: &mut Ui, rect: Rect, theme: &Theme, rtl: bool) {
    let id = Id::unique("sa-var-manager-search");
    let bg_slot = ui.painter().add(egui::Shape::Noop);
    let inner = rect.shrink(SEARCH_BORDER);
    // `[dir="rtl"] .sa-var-manager-searchbox { padding-right: 8px; padding-left: 32px }`.
    let (start, end) = if rtl {
        (SEARCH_PAD_END, SEARCH_PAD_START)
    } else {
        (SEARCH_PAD_START, SEARCH_PAD_END)
    };
    let text_rect = Rect::from_min_max(
        pos2(inner.left() + start, inner.top()),
        pos2(inner.right() - end, inner.bottom()),
    );
    let style = TextStyle::gui(SEARCH_FONT_SIZE).bold();
    let response = ui
        .add(
            TextInput::unframed(search, text_rect, style, theme.text_primary)
                .id(id)
                .width(text_rect.width().max(1.0))
                .right_aligned(rtl),
        )
        .on_hover_cursor(egui::CursorIcon::Text);

    // `.input-form` / `:hover` / `:focus` — components/forms/input.css:12-42. The form's
    // `:hover` covers the whole 25%-wide field including the `search.svg` background area,
    // while `TextInput` only owns the padded text box, so the field rect is hit-tested too.
    let focused = response.has_focus();
    let hovered = response.hovered()
        || ui
            .ctx()
            .pointer_hover_pos()
            .is_some_and(|p| rect.contains(p));
    let border = if focused || hovered {
        theme.looks_secondary
    } else {
        theme.ui_black_transparent
    };
    let corner = CornerRadius::same(SEARCH_RADIUS);
    let fill = egui::epaint::RectShape::new(
        rect,
        corner,
        theme.input_background,
        Stroke::new(SEARCH_BORDER, border),
        StrokeKind::Inside,
    );
    if focused {
        // `box-shadow: 0 0 0 0.25rem $looks-transparent` — input.css:41 (4px).
        let ring = rw_theme::shadows::FOCUS_RING.egui(theme.looks_transparent);
        ui.painter().set(bg_slot, fill);
        ui.painter().add(ring.as_shape(rect, corner));
    } else {
        ui.painter().set(bg_slot, egui::Shape::Rect(fill));
    }

    // `background-position: calc(100% - 7px) center; background-size: 18px 18px`
    // — style.css:34-35.
    let icon_rect = Rect::from_center_size(
        pos2(
            if rtl {
                rect.left() + SEARCH_BORDER + SEARCH_ICON_INSET + SEARCH_ICON * 0.5
            } else {
                rect.right() - SEARCH_BORDER - SEARCH_ICON_INSET - SEARCH_ICON * 0.5
            },
            rect.center().y,
        ),
        vec2(SEARCH_ICON, SEARCH_ICON),
    );
    search_icon().paint_at(ui, icon_rect);

    if search.is_empty() {
        let placeholder = rw_i18n::addon_msg_or("variable-manager/search", "Search");
        let clip = ui.painter_at(text_rect);
        let layout = text::layout(ui.ctx(), placeholder, style, Overflow::Visible);
        let position = pos2(
            if rtl {
                text_rect.right() - layout.size.x
            } else {
                text_rect.left()
            },
            text_rect.center().y - layout.size.y * 0.5,
        );
        layout.paint(&clip, position, PLACEHOLDER);
    }
}

/// Builds `WrappedVariable`'s name cell: an unstyled `<input>` inside a `.sa-var-manager-name`
/// `<td>` (userscript.js:152-216, style.css:63-77).
#[allow(clippy::too_many_arguments)]
fn show_name_cell(
    editing: &mut Option<EditingCell>,
    name_layouts: &mut std::collections::HashMap<usize, text::TextLayout>,
    ui: &mut Ui,
    row_index: usize,
    entry: &VarEntry,
    row: &RowUi,
    rect: Rect,
    text_color: Color32,
    row_style: TextStyle,
    rtl: bool,
    dim: bool,
    counters: &mut VariableManagerCounters,
    pending_rename: &mut Option<(String, String, String)>,
) {
    let color = if dim {
        text_color.gamma_multiply(0.5)
    } else {
        text_color
    };
    let content = rect.shrink2(vec2(CELL_BORDER, CELL_VERTICAL_INSET));
    let key = &row.key;
    let is_editing = matches!(
        editing.as_ref(),
        Some(EditingCell::Name { key: k, .. }) if k == key
    );
    if is_editing {
        let mut commit: Option<(String, String, String)> = None;
        let mut cancel = false;
        if let Some(EditingCell::Name {
            target_id,
            id,
            draft,
            focus,
            ..
        }) = editing.as_mut()
        {
            let resp = ui.put(
                content.shrink(CELL_PADDING),
                egui::TextEdit::singleline(draft)
                    .id(Id::unique(("sa-vm-name", key.as_str())))
                    .frame(egui::Frame::NONE)
                    .font(row_style.egui_id())
                    .text_color(text_color)
                    .align(if rtl {
                        egui::Align2::RIGHT_CENTER
                    } else {
                        egui::Align2::LEFT_CENTER
                    }),
            );
            if *focus {
                resp.request_focus();
                *focus = false;
            }
            let enter = ui.input(|i| i.key_pressed(egui::Key::Enter));
            let escape = ui.input(|i| i.key_pressed(egui::Key::Escape));
            if escape {
                cancel = true;
            } else if enter || resp.lost_focus() {
                commit = Some((target_id.clone(), id.clone(), draft.trim().to_owned()));
            }
        }
        if cancel {
            // `Escape` blurs without renaming; the reference simply restores the value.
            *editing = None;
        } else if let Some((target_id, id, trimmed)) = commit {
            if !trimmed.is_empty() && trimmed != entry.name {
                *pending_rename = Some((target_id, id, trimmed));
            }
            *editing = None;
        }
        return;
    }

    let resp = ui
        .interact(rect, Id::unique(("sa-vm-name-click", key.as_str())), Sense::click())
        .on_hover_cursor(egui::CursorIcon::Text);
    let text_rect = content.shrink(CELL_PADDING);
    let clip = ui.painter_at(text_rect);
    let layout = name_layouts.entry(row_index).or_insert_with(|| {
        counters.name_layouts += 1;
        text::layout(ui.ctx(), &entry.name, row_style, Overflow::Visible)
    });
    let position = pos2(
        if rtl {
            text_rect.right() - layout.size.x
        } else {
            text_rect.left()
        },
        text_rect.center().y - layout.size.y * 0.5,
    );
    layout.paint(&clip, position, color);
    if resp.clicked() {
        *editing = Some(EditingCell::Name {
            key: key.clone(),
            target_id: entry.target_id.clone(),
            id: entry.id.clone(),
            draft: entry.name.clone(),
            focus: true,
        });
    }
}

/// Builds `WrappedVariable`'s value cell: `<input>` for variables, `<textarea>` for lists, or
/// the `.sa-var-manager-too-big` button for oversized values (userscript.js:221-276).
#[allow(clippy::too_many_arguments)]
fn show_value_cell(
    editing: &mut Option<EditingCell>,
    revealed: &mut HashSet<String>,
    value_layouts: &mut std::collections::HashMap<usize, text::TextLayout>,
    ui: &mut Ui,
    row_index: usize,
    entry: &VarEntry,
    row: &RowUi,
    rect: Rect,
    is_list: bool,
    text_color: Color32,
    row_style: TextStyle,
    rtl: bool,
    dim: bool,
    counters: &mut VariableManagerCounters,
    pending_value: &mut Option<(String, String, serde_json::Value)>,
) {
    let color = if dim {
        text_color.gamma_multiply(0.5)
    } else {
        text_color
    };
    let content = rect.shrink2(vec2(CELL_BORDER, CELL_VERTICAL_INSET));
    let key = &row.key;
    let text = &row.value_text;
    let limit = if is_list {
        MAX_SAFE_LIST_LENGTH
    } else {
        MAX_SAFE_VALUE_LENGTH
    };
    if row.js_len > limit && !revealed.contains(key) {
        // `.sa-var-manager-too-big` — style.css:89-111: `font: inherit; font-style: italic;
        // opacity: 0.8; text-align: left`.
        let label = rw_i18n::addon_msg_or(
            "variable-manager/too-big",
            "Click to display very large value.",
        );
        let too_big_style = row_style.italic();
        let resp = ui
            .interact(rect, Id::unique(("sa-vm-too-big", key.as_str())), Sense::click())
            .on_hover_cursor(egui::CursorIcon::PointingHand);
        let text_rect = content.shrink(CELL_PADDING);
        let clip = ui.painter_at(text_rect);
        let layout = text::layout(ui.ctx(), label, too_big_style, Overflow::Visible);
        let position = pos2(
            if rtl {
                text_rect.right() - layout.size.x
            } else {
                text_rect.left()
            },
            text_rect.center().y - layout.size.y * 0.5,
        );
        layout.paint(&clip, position, color.gamma_multiply(TOO_BIG_OPACITY));
        if resp.hovered() {
            // `.sa-var-manager-too-big:hover { text-decoration: underline }`.
            let y = position.y + layout.size.y - 1.0;
            ui.painter().line_segment(
                [
                    pos2(position.x, y),
                    pos2(position.x + layout.size.x, y),
                ],
                Stroke::new(1.0, color),
            );
        }
        if resp.clicked() {
            revealed.insert(key.clone());
        }
        return;
    }

    let is_editing = matches!(
        editing.as_ref(),
        Some(EditingCell::Value { key: k, .. }) if k == key
    );
    if is_editing {
        let mut commit: Option<(String, String, serde_json::Value)> = None;
        let mut cancel = false;
        if let Some(EditingCell::Value {
            target_id,
            id,
            is_list,
            draft,
            focus,
            ..
        }) = editing.as_mut()
        {
            let edit = if *is_list {
                egui::TextEdit::multiline(draft)
            } else {
                egui::TextEdit::singleline(draft)
            };
            let resp = ui.put(
                content.shrink(CELL_PADDING),
                edit.id(Id::unique(("sa-vm-val", key.as_str())))
                    .frame(egui::Frame::NONE)
                    .font(row_style.egui_id())
                    .text_color(text_color)
                    .align(if *is_list {
                        if rtl {
                            egui::Align2::RIGHT_TOP
                        } else {
                            egui::Align2::LEFT_TOP
                        }
                    } else if rtl {
                        egui::Align2::RIGHT_CENTER
                    } else {
                        egui::Align2::LEFT_CENTER
                    }),
            );
            if *focus {
                resp.request_focus();
                *focus = false;
            }
            let enter = !*is_list && ui.input(|i| i.key_pressed(egui::Key::Enter));
            let escape = ui.input(|i| i.key_pressed(egui::Key::Escape));
            if escape {
                cancel = true;
            } else if enter || resp.lost_focus() {
                // `onInputOut` (userscript.js:248-256): lists split on newlines.
                let next = if *is_list {
                    if draft.is_empty() {
                        json!([])
                    } else {
                        json!(draft.split('\n').collect::<Vec<_>>())
                    }
                } else {
                    json!(draft.as_str())
                };
                commit = Some((target_id.clone(), id.clone(), next));
            }
        }
        if cancel || commit.is_some() {
            if let Some((target_id, id, next)) = commit {
                *pending_value = Some((target_id, id, next));
            }
            *editing = None;
        }
        return;
    }

    let resp = ui
        .interact(rect, Id::unique(("sa-vm-val-click", key.as_str())), Sense::click())
        .on_hover_cursor(egui::CursorIcon::Text);
    let text_rect = content.shrink(CELL_PADDING);
    let clip = ui.painter_at(text_rect);
    let x = if rtl {
        text_rect.right() - text::measure_width(ui.ctx(), text, row_style)
    } else {
        text_rect.left()
    };
    let layout = value_layouts.entry(row_index).or_insert_with(|| {
        counters.value_layouts += 1;
        if is_list {
            // `.sa-var-manager-value > textarea { line-height: 2em }` — style.css:85. The
            // textarea's first line box starts at its padding edge.
            text::layout(
                ui.ctx(),
                text,
                row_style.line_height(LIST_LINE_HEIGHT),
                Overflow::Wrap(text_rect.width().max(1.0)),
            )
        } else {
            text::layout(ui.ctx(), text, row_style, Overflow::Visible)
        }
    });
    if is_list {
        paint_layout_clipped(
            &clip,
            layout,
            pos2(x, text_rect.top()),
            color,
            text_rect.intersect(ui.clip_rect()),
            counters,
        );
    } else {
        layout.paint(
            &clip,
            pos2(x, text_rect.center().y - layout.size.y * 0.5),
            color,
        );
    }
    if resp.clicked() {
        *editing = Some(EditingCell::Value {
            key: key.clone(),
            target_id: entry.target_id.clone(),
            id: entry.id.clone(),
            is_list,
            draft: text.clone(),
            focus: true,
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rw_theme::{Accent, blocks::BlockTheme};

    #[test]
    fn parse_variables_payload_accepts_object_and_flat_array() {
        let obj = json!({
            "local": [{
                "id": "v1",
                "name": "local_var",
                "type": "",
                "isCloud": false,
                "isLocal": true,
                "targetId": "sprite1",
                "value": 42
            }],
            "global": [{
                "id": "v2",
                "name": "my variable",
                "type": "",
                "isCloud": false,
                "isLocal": false,
                "targetId": "stage",
                "value": 0
            }]
        });
        let rows = parse_variables_payload(obj).expect("object payload must parse");
        assert_eq!(rows.len(), 2);
        assert!(rows[0].is_local);
        assert_eq!(rows[0].name, "local_var");
        assert!(!rows[1].is_local);
        assert_eq!(rows[1].name, "my variable");

        let flat = json!([{
            "id": "v3",
            "name": "legacy",
            "type": "list",
            "isCloud": false,
            "isLocal": false,
            "targetId": "stage",
            "value": ["a", "b"]
        }]);
        let rows = parse_variables_payload(flat).expect("flat array fallback must parse");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].name, "legacy");
        assert_eq!(rows[0].kind, "list");
    }

    /// Reference TurboWarp at 1280×720: the manager's 18px padding and 1px border leave a 744px
    /// content box. The search box is 25% of that (186×32) and the collapsed table's value column
    /// is 75% of the 743px inner width, 557.25px, with the divider at +186.25
    /// (style.css:20, 28, 63-69, 113-122; measured).
    #[test]
    fn search_and_column_widths_match_reference_1280_viewport() {
        let content = 782.0 - 2.0 * (PANEL_PADDING + PANEL_BORDER);
        assert_eq!(content, 744.0);
        assert_eq!(search_width(content), 186.0);
        assert_eq!(value_width(content), 557.25);
        assert_eq!(column_split(content), 186.25);
        // The name cell is 25% of the shared border box (185.75px) and the two cells plus their
        // shared 1px divider add up to the table width.
        assert_eq!(content - column_split(content) - CELL_BORDER * 0.5, 557.25);
        assert_eq!(column_split(content) - CELL_BORDER * 0.5, 185.75);
    }

    /// One-line rows are 33.5px (a 32.5px `<input>` plus the collapsed border). List rows follow
    /// the textarea's `line-height: 2em`, rounded the way `resizeInputIfList()` assigns
    /// `scrollHeight`, with a two-row minimum (style.css:79-87; measured 74.5 / 102.5 / 156.5px).
    #[test]
    fn row_heights_match_reference_measurements() {
        assert_eq!(row_height(false, 1), 33.5);
        // An empty textarea is 2 × 27.2 + 16 = 70.4 → 70px inside a 74.5px row.
        assert_eq!(list_value_height(0), 70.0);
        assert_eq!(row_height(true, 0), 74.5);
        assert_eq!(row_height(true, 1), row_height(true, 2));
        // 3 rows: 3 × 27.2 + 16 = 97.6 → 98px, inside a 102.5px row.
        assert_eq!(list_value_height(3), 98.0);
        assert_eq!(row_height(true, 3), 102.5);
        // 5 rows: 5 × 27.2 + 16 = 152 → 152px, inside a 156.5px row.
        assert_eq!(row_height(true, 5), 156.5);
    }

    /// `18px` padding + `32px` search + `4px` margin + `6px` heading margin puts the first
    /// heading's top 61px below the panel's content top, i.e. at y=153 in the editor
    /// (style.css:20, 26-37, 55-61; measured on Reference TurboWarp).
    #[test]
    fn first_heading_offset_matches_reference() {
        assert_eq!(PANEL_PADDING + PANEL_BORDER, 19.0);
        assert_eq!(CONTENT_TO_HEADING, 42.0);
        assert_eq!(PANEL_PADDING + PANEL_BORDER + CONTENT_TO_HEADING, 61.0);
        assert_eq!(92.0 + PANEL_PADDING + PANEL_BORDER + CONTENT_TO_HEADING, 153.0);
    }

    /// The manager's own text is CanvasText, while the search box explicitly asks for
    /// `$text-primary` (components/forms/input.css:11). Reference: cells are rgb(0,0,0) in light
    /// and rgb(255,255,255) in dark; the search text is rgb(87,94,117) / rgb(238,238,238).
    #[test]
    fn cell_text_colour_is_canvas_text_and_differs_from_the_search_box() {
        let light = Theme::new(Mode::Light, Accent::Red, BlockTheme::Three);
        let dark = Theme::new(Mode::Dark, Accent::Red, BlockTheme::Three);
        assert_eq!(canvas_text(&light), Color32::from_rgb(0, 0, 0));
        assert_eq!(canvas_text(&dark), Color32::from_rgb(255, 255, 255));
        assert_eq!(light.text_primary, Color32::from_rgb(87, 94, 117));
        assert_eq!(dark.text_primary, Color32::from_rgb(238, 238, 238));
        assert_ne!(canvas_text(&light), light.text_primary);
    }

    /// `.tab img { filter: grayscale(100%) }` over the recoloured `--looks-secondary` fill
    /// (components/gui/gui.css:137-140, addons/api.js:678-697). With the red accent that is
    /// #FF4C4C → rgb(114,114,114), which is what Reference TurboWarp paints.
    #[test]
    fn unselected_tab_icon_is_the_gray_of_the_accent() {
        let light = Theme::new(Mode::Light, Accent::Red, BlockTheme::Three);
        assert_eq!(light.looks_secondary, Color32::from_rgb(255, 76, 76));
        assert_eq!(
            Theme::css_grayscale(light.looks_secondary),
            Color32::from_rgb(114, 114, 114)
        );
    }

    /// The panel is `$assets-background` behind a `$ui-black-transparent` border with an 8px
    /// radius on the inline-end side only (asset-panel.css:7,13-21; style.css:18-20).
    #[test]
    fn panel_uses_assets_background_and_end_side_radius() {
        let light = Theme::new(Mode::Light, Accent::Red, BlockTheme::Three);
        let dark = Theme::new(Mode::Dark, Accent::Red, BlockTheme::Three);
        assert_eq!(light.assets_background, Color32::from_rgb(255, 255, 255));
        assert_eq!(dark.assets_background, Color32::from_rgb(0x11, 0x11, 0x11));
        // Reference: 1px solid rgba(0,0,0,0.15) light / rgba(255,255,255,0.15) dark.
        assert_eq!(
            light.ui_black_transparent.to_srgba_unmultiplied(),
            [0, 0, 0, 38]
        );
        assert_eq!(
            dark.ui_black_transparent.to_srgba_unmultiplied(),
            [255, 255, 255, 38]
        );
        assert_eq!(PANEL_RADIUS, 8);
    }

    /// `.sa-var-manager-too-big` measures the value length in JavaScript string units, not bytes
    /// (`updateValue()`, userscript.js:99-103): a run of N astral characters is 2N code units.
    #[test]
    fn too_big_guard_counts_utf16_code_units_like_javascript() {
        assert_eq!(js_string_length("abc"), 3);
        // U+1F600 is one char, two UTF-16 code units, four UTF-8 bytes.
        assert_eq!(js_string_length("😀"), 2);
        assert_eq!("😀".len(), 4);
        let emoji = "😀".repeat(MAX_SAFE_VALUE_LENGTH / 2);
        assert_eq!(js_string_length(&emoji), MAX_SAFE_VALUE_LENGTH);
        assert!(emoji.len() > MAX_SAFE_VALUE_LENGTH);
        // A list uses the 5,000,000 limit (userscript.js:101).
        assert_eq!(MAX_SAFE_LIST_LENGTH, 5_000_000);
    }

    /// `.sa-var-manager-too-big { opacity: 0.8 }` — style.css:99.
    #[test]
    fn too_big_button_uses_authored_opacity() {
        assert_eq!(TOO_BIG_OPACITY, 0.8);
    }

    fn variable(
        id: &str,
        name: &str,
        is_local: bool,
        kind: &str,
        value: serde_json::Value,
    ) -> VarEntry {
        VarEntry {
            id: id.to_owned(),
            name: name.to_owned(),
            kind: kind.to_owned(),
            is_cloud: false,
            is_local,
            target_id: if is_local { "sprite" } else { "stage" }.to_owned(),
            value,
        }
    }

    fn render_variable_manager(
        variables: &mut VariableManager,
        ctx: &egui::Context,
        theme: &Theme,
    ) {
        let raw = egui::RawInput {
            screen_rect: Some(Rect::from_min_size(pos2(0.0, 0.0), vec2(782.0, 628.0))),
            ..Default::default()
        };
        ctx.run_ui(raw, |ui| {
            let _ = variables.show_content(ui, theme, false);
        })
        .drop_without_applying_deltas();
    }

    /// 3,000 variables plus one 5,000-item list: a frame creates only the visible row(s), lays
    /// out only its visible lines, and an unchanged second frame reuses every cached layout.
    #[test]
    fn large_variable_list_renders_only_visible_rows_and_lines() {
        let theme = Theme::default();
        let ctx = egui::Context::default();
        theme.install(&ctx);
        let mut manager = VariableManager::default();
        let mut rows = Vec::with_capacity(3000);
        let items = (0..5000)
            .map(|i| serde_json::Value::String(format!("item {i}")))
            .collect::<Vec<_>>();
        rows.push(variable("v0", "huge list", true, "list", serde_json::Value::Array(items)));
        for i in 1..3000 {
            rows.push(variable(
                &format!("v{i}"),
                &format!("variable {i}"),
                i < 1500,
                "",
                json!(i),
            ));
        }
        manager.assign_rows(rows);
        assert_eq!(manager.counters.rows_rebuilt, 1);
        assert_eq!(manager.counters.value_text_builds, 3000);

        render_variable_manager(&mut manager, &ctx, &theme);
        assert_eq!(manager.counters.filter_builds, 1);
        assert_eq!(manager.counters.height_layouts, 1);
        assert_eq!(manager.counters.value_layouts, 1);
        assert_eq!(manager.counters.name_layouts, 1);
        assert!(
            manager.counters.rows_rendered <= 2,
            "only visible rows may be rendered, got {}",
            manager.counters.rows_rendered
        );
        assert!(
            manager.counters.painted_lines < 100,
            "a 5,000-line list must paint only its visible lines, got {}",
            manager.counters.painted_lines
        );

        let after_first = (
            manager.counters.filter_builds,
            manager.counters.height_layouts,
            manager.counters.value_layouts,
            manager.counters.name_layouts,
            manager.counters.value_text_builds,
        );
        let rendered_first = manager.counters.rows_rendered;
        let painted_first = manager.counters.painted_lines;
        render_variable_manager(&mut manager, &ctx, &theme);
        assert_eq!(
            after_first,
            (
                manager.counters.filter_builds,
                manager.counters.height_layouts,
                manager.counters.value_layouts,
                manager.counters.name_layouts,
                manager.counters.value_text_builds,
            ),
            "an unchanged frame must not rebuild rows, filters or layouts"
        );
        assert!(
            manager.counters.rows_rendered <= rendered_first * 2
                && manager.counters.painted_lines <= painted_first * 2
        );
    }

    /// A poll that changes one variable updates only that row's value cache and layout; the
    /// filter is not rebuilt and unchanged visible rows keep their laid-out text.
    #[test]
    fn unchanged_rows_are_not_reformatted_or_relaid_out() {
        let theme = Theme::default();
        let ctx = egui::Context::default();
        theme.install(&ctx);
        let mut manager = VariableManager::default();
        let rows: Vec<VarEntry> = (0..200)
            .map(|i| variable(&format!("v{i}"), &format!("var {i}"), true, "", json!(i)))
            .collect();
        manager.assign_rows(rows.clone());
        render_variable_manager(&mut manager, &ctx, &theme);
        let visible_layouts = manager.counters.value_layouts;
        let visible_names = manager.counters.name_layouts;
        assert!(visible_layouts > 0);
        let update_before = manager.counters.rows_updated;
        let text_before = manager.counters.value_text_builds;
        let filter_before = manager.counters.filter_builds;

        let mut next = rows;
        next[0].value = json!(999);
        manager.assign_rows(next);
        assert_eq!(manager.counters.rows_updated, update_before + 1);
        assert_eq!(manager.counters.value_text_builds, text_before + 1);
        assert_eq!(
            manager.counters.filter_builds, filter_before,
            "a value-only change must not rebuild the filter"
        );
        assert!(!manager.value_layouts.contains_key(&0));
        assert!(!manager.name_layouts.is_empty());

        render_variable_manager(&mut manager, &ctx, &theme);
        assert_eq!(
            manager.counters.filter_builds, filter_before,
            "a value-only change must keep the cached filter"
        );
        // The changed visible row is laid out again exactly once; other visible rows reuse theirs.
        assert_eq!(
            manager.counters.value_layouts,
            visible_layouts + 1,
            "only the changed row should be laid out again"
        );
        assert_eq!(
            manager.counters.name_layouts, visible_names,
            "value-only changes must not rebuild name layouts"
        );

        // Identical payload: no row, text or filter work at all.
        let snapshot = (
            manager.counters.rows_updated,
            manager.counters.rows_rebuilt,
            manager.counters.value_text_builds,
            manager.counters.filter_builds,
            manager.counters.value_layouts,
        );
        let same = manager.rows.clone();
        manager.assign_rows(same);
        render_variable_manager(&mut manager, &ctx, &theme);
        assert_eq!(
            snapshot,
            (
                manager.counters.rows_updated,
                manager.counters.rows_rebuilt,
                manager.counters.value_text_builds,
                manager.counters.filter_builds,
                manager.counters.value_layouts,
            ),
            "an identical poll must not touch any row or layout cache"
        );
    }

    #[test]
    fn frozen_variable_manager_skips_polling() {
        let ctx = egui::Context::default();
        let theme = Theme::default();
        theme.install(&ctx);
        let mut addons = crate::Addons::default();
        addons.variables.assign_rows(vec![variable(
            "v0",
            "score",
            true,
            "",
            json!(0),
        )]);
        addons.variables.editing = Some(EditingCell::Name {
            key: "sprite:v0".into(),
            target_id: "sprite".into(),
            id: "v0".into(),
            draft: "score".into(),
            focus: false,
        });
        addons.variables.refresh_at = 0.0;
        let state = AppState {
            running: true,
            ..AppState::default()
        };
        let raw = egui::RawInput {
            screen_rect: Some(Rect::from_min_size(pos2(0.0, 0.0), vec2(782.0, 628.0))),
            ..Default::default()
        };
        ctx.run_ui(raw, |ui| {
            addons.show_variable_manager(ui, &state, &theme);
        })
        .drop_without_applying_deltas();
        assert_eq!(
            addons.variables.refresh_at, 0.0,
            "polling must stop while a cell is being edited (preventUpdate)"
        );
    }

    #[test]
    fn stopped_variable_manager_keeps_a_slow_refresh() {
        let ctx = egui::Context::default();
        let theme = Theme::default();
        theme.install(&ctx);
        let mut addons = crate::Addons::default();
        addons.variables.assign_rows(vec![variable(
            "v0",
            "score",
            true,
            "",
            json!(0),
        )]);
        addons.variables.loaded = true;
        addons.variables.refresh_at = 0.0;
        let state = AppState::default();
        let raw = egui::RawInput {
            screen_rect: Some(Rect::from_min_size(pos2(0.0, 0.0), vec2(782.0, 628.0))),
            ..Default::default()
        };
        ctx.run_ui(raw, |ui| {
            addons.show_variable_manager(ui, &state, &theme);
        })
        .drop_without_applying_deltas();
        let next = addons.variables.refresh_at;
        assert!(next.is_finite() && next >= 0.9, "next refresh at {next}");
    }

    /// The rows on screen have to follow the scroll position, also when the panel does not start
    /// at the top of the window.
    #[test]
    fn scrolled_list_renders_the_rows_in_view() {
        let theme = Theme::default();
        let ctx = egui::Context::default();
        theme.install(&ctx);
        let mut manager = VariableManager::default();
        manager.assign_rows(
            (0..400)
                .map(|i| variable(&format!("v{i}"), &format!("var {i}"), true, "", json!(i)))
                .collect(),
        );
        let panel = Rect::from_min_size(pos2(0.0, 200.0), vec2(782.0, 400.0));
        let mut frame = |events: Vec<egui::Event>| {
            let raw = egui::RawInput {
                screen_rect: Some(Rect::from_min_size(pos2(0.0, 0.0), vec2(782.0, 628.0))),
                events,
                ..Default::default()
            };
            let before = manager.counters.rows_rendered;
            manager.name_layouts.clear();
            ctx.run_ui(raw, |ui| {
                let mut child = ui.new_child(egui::UiBuilder::new().max_rect(panel));
                let _ = manager.show_content(&mut child, &theme, false);
            })
            .drop_without_applying_deltas();
            let mut shown: Vec<usize> = manager.name_layouts.keys().copied().collect();
            shown.sort_unstable();
            (manager.counters.rows_rendered - before, shown)
        };
        let (count, shown) = frame(Vec::new());
        assert_eq!(shown.first(), Some(&0));
        let at_least = (panel.height() / ROW_HEIGHT) as u64 - 4;
        assert!(count >= at_least, "{count} rows at the top");
        let mut last = (0, Vec::new());
        for _ in 0..60 {
            last = frame(vec![
                egui::Event::PointerMoved(panel.center()),
                egui::Event::MouseWheel {
                    unit: egui::MouseWheelUnit::Point,
                    delta: vec2(0.0, -100.0),
                    phase: egui::TouchPhase::Move,
                    modifiers: egui::Modifiers::NONE,
                    source: egui::MouseWheelSource::Unknown,
                },
            ]);
        }
        let (count, shown) = last;
        assert!(shown[0] > 20, "the list did not scroll: {shown:?}");
        assert!(count >= at_least, "{count} rows after scrolling: {shown:?}");
        assert!(count <= (panel.height() / ROW_HEIGHT) as u64 + 3, "{count} rows");
    }
}
