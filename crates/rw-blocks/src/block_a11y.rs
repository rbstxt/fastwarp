//! Keyboard and screen-reader access for workspace scripts and blocks.
//!
//! Blocks are painted on the single canvas, so they are registered with the same semantic DOM
//! mirror as the other editor controls (`rw_theme::a11y` + `web/a11y-mirror.js`):
//!
//! * every script is one tree item (level 1, named from its top block) and every non-shadow block
//!   of that script follows as a level-2 tree item in layout (screen reading) order;
//! * only blocks that are visible, plus a small window around the current position, are
//!   registered, so a project with thousands of blocks never creates that many DOM nodes;
//! * DOM focus is a single roving tab stop (the selected block's item). Arrow/Home/End keys are
//!   handled by the mirror and forwarded here, which moves the selection, scrolls the block into
//!   view, and asks the mirror to focus the new item. Enter opens the block's first input field,
//!   Delete deletes it, and Space/click runs it through the same `stackclick` as a pointer click.
//!
//! Block reading text is built from the layout's own painted labels and input values, so it
//! always matches the current language, addon text settings and field contents.

use std::collections::{BTreeSet, HashMap};

use egui::{Pos2, Rect, Vec2, pos2};
use rw_bridge::Runtime;
use rw_core::AppState;
use serde_json::json;

use crate::geometry::{FIELD_TEXT_FONT_SIZE, FIELD_TOP_PADDING, MOUTH_HEIGHT};
use crate::layout::{FieldHit, Layout, Visual};
use crate::model::{Block, Id, Workspace};
use crate::render::View;
use crate::{Editor, FieldEdit, send};

/// Placed blocks mirrored on each side of the selected block so screen-reader reading can
/// continue past the viewport without creating nodes for the whole workspace.
const WINDOW_RADIUS: usize = 16;

/// Item id prefixes. Scripts are keyed by their root block, blocks by their own id.
const SCRIPT_PREFIX: &str = "script.";
const BLOCK_PREFIX: &str = "block.";

/// A message from the DOM mirror's block tree items.
#[derive(Clone, Debug)]
pub(crate) enum TreeEvent {
    Key { id: String, key: String },
    Focus(String),
    Activate(String),
}

/// Per-script non-shadow ordinals, rebuilt only when the layout changes so the per-frame
/// registration never walks a large script.
#[derive(Default)]
struct ScriptOrdinals {
    /// Number of non-root, non-shadow blocks (`aria-setsize` of the block items).
    total: u32,
    /// One entry per placed block: 0 for a shadow (or the root), otherwise its 1-based ordinal.
    ordinals: Vec<u32>,
}

/// The item a clipboard/history shortcut ran from, kept so focus can return to the same or a
/// surviving/neighbouring item after the editor processes the shortcut from the canvas.
struct ShortcutReturn {
    item: String,
    index: usize,
}

/// Everything the mirrored tree window depends on besides the layout generation.
#[derive(Clone, PartialEq)]
struct RequestKey {
    generation: u64,
    workspace: Rect,
    origin: Pos2,
    zoom: f32,
    anchor: (usize, usize),
}

struct CachedItem {
    id: String,
    name: String,
    rect: Rect,
    level: u8,
    posinset: u32,
    setsize: u32,
    expanded: Option<bool>,
    selected: bool,
    tabbable: bool,
    order: u32,
}

/// The last built script/block window. Reused while the view, selection and layout generation
/// are unchanged, and kept on screen during scroll / drag / zoom until the gesture stops.
struct TreeCache {
    key: RequestKey,
    label: String,
    items: Vec<CachedItem>,
}

/// Per-editor state for the block tree mirror. Reset on project load and target switches.
#[derive(Default)]
pub(crate) struct State {
    events: Vec<TreeEvent>,
    /// DOM item to focus with the next mirror patch (after a move, delete, or field edit).
    pending_focus: Option<String>,
    /// Linear tree index that should become selected after a deletion is laid out.
    pending_select: Option<usize>,
    /// Tree item that opened a field editor, so focus can return to it when editing ends.
    return_focus_item: Option<String>,
    /// Focus return for a clipboard/history shortcut forwarded to the canvas.
    shortcut_return: Option<ShortcutReturn>,
    /// A keyboard/mirror event arrived this frame, so the tree must refresh even while scrolling.
    keyboard_frame: bool,
    /// `Editor::search_generation` the ordinal cache was built for.
    ordinals_generation: Option<u64>,
    ordinals: Vec<ScriptOrdinals>,
    /// `Editor::search_generation` the reading-text cache was built for.
    texts_generation: Option<u64>,
    texts: HashMap<Id, String>,
    cache: Option<TreeCache>,
}

impl State {
    pub(crate) fn reset(&mut self) {
        self.events.clear();
        self.pending_focus = None;
        self.pending_select = None;
        self.return_focus_item = None;
        self.shortcut_return = None;
        self.keyboard_frame = false;
        self.ordinals_generation = None;
        self.ordinals.clear();
        self.texts_generation = None;
        self.texts.clear();
        self.cache = None;
    }
}

/// One script unit in the accessibility tree.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ScriptNode {
    pub root: Id,
    /// Non-root, non-shadow blocks in layout pre-order: index `n` is `Target::Block { index: n + 1 }`.
    pub blocks: Vec<Id>,
}

/// A target inside the tree: either the script item (its root block) or one block item.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) enum Target {
    Script(usize),
    Block { script: usize, index: usize },
}

/// The workspace as a script → block tree, plus its linear keyboard order.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Tree {
    pub scripts: Vec<ScriptNode>,
    pub order: Vec<Target>,
}

impl Tree {
    pub(crate) fn from_scripts(scripts: impl IntoIterator<Item = (Id, Vec<Id>)>) -> Self {
        let mut tree = Self::default();
        for (root, blocks) in scripts {
            let script = tree.scripts.len();
            tree.order.push(Target::Script(script));
            for index in 0..blocks.len() {
                tree.order.push(Target::Block {
                    script,
                    index: index + 1,
                });
            }
            tree.scripts.push(ScriptNode { root, blocks });
        }
        tree
    }

    /// Build from the laid-out workspace. Shadow blocks are inline input values: they are read
    /// as part of their parent block, not listed as separate items.
    pub(crate) fn from_layout(layout: &Layout, workspace: &Workspace) -> Self {
        let mut scripts = Vec::new();
        for script in &layout.scripts {
            if !workspace
                .blocks
                .get(&script.root)
                .is_some_and(|block| !block.shadow)
            {
                continue;
            }
            let blocks = script
                .blocks
                .iter()
                .skip(1)
                .filter(|placed| {
                    workspace
                        .blocks
                        .get(&placed.id)
                        .is_some_and(|block| !block.shadow)
                })
                .map(|placed| placed.id.clone())
                .collect();
            let root = script.root.clone();
            scripts.push((root, blocks));
        }
        Self::from_scripts(scripts)
    }

    pub(crate) fn item_id(&self, target: Target) -> Option<String> {
        match target {
            Target::Script(script) => self
                .scripts
                .get(script)
                .map(|node| format!("{SCRIPT_PREFIX}{}", node.root)),
            Target::Block { script, index } => self
                .scripts
                .get(script)
                .and_then(|node| index.checked_sub(1).and_then(|i| node.blocks.get(i)))
                .map(|id| format!("{BLOCK_PREFIX}{id}")),
        }
    }

    pub(crate) fn block_id(&self, target: Target) -> Option<&str> {
        match target {
            Target::Script(script) => self.scripts.get(script).map(|node| node.root.as_str()),
            Target::Block { script, index } => self
                .scripts
                .get(script)
                .and_then(|node| index.checked_sub(1).and_then(|i| node.blocks.get(i)))
                .map(String::as_str),
        }
    }

    pub(crate) fn target_for_block(&self, block: &str) -> Option<Target> {
        if let Some(script) = self.scripts.iter().position(|node| node.root == block) {
            return Some(Target::Script(script));
        }
        self.scripts.iter().enumerate().find_map(|(script, node)| {
            node.blocks
                .iter()
                .position(|id| id == block)
                .map(|i| Target::Block {
                    script,
                    index: i + 1,
                })
        })
    }

    pub(crate) fn target_for_item(&self, item: &str) -> Option<Target> {
        if let Some(root) = item.strip_prefix(SCRIPT_PREFIX) {
            return self
                .scripts
                .iter()
                .position(|node| node.root == root)
                .map(Target::Script);
        }
        let block = item.strip_prefix(BLOCK_PREFIX)?;
        self.scripts.iter().enumerate().find_map(|(script, node)| {
            node.blocks
                .iter()
                .position(|id| id == block)
                .map(|i| Target::Block {
                    script,
                    index: i + 1,
                })
        })
    }

    pub(crate) fn first(&self) -> Option<Target> {
        self.order.first().copied()
    }

    pub(crate) fn last(&self) -> Option<Target> {
        self.order.last().copied()
    }

    pub(crate) fn index_of(&self, target: Target) -> Option<usize> {
        self.order.iter().position(|&t| t == target)
    }

    pub(crate) fn target_clamped(&self, index: usize) -> Option<Target> {
        if self.order.is_empty() {
            return None;
        }
        self.order
            .get(index)
            .copied()
            .or_else(|| self.order.last().copied())
    }

    pub(crate) fn next(&self, target: Target) -> Option<Target> {
        self.order.get(self.index_of(target)? + 1).copied()
    }

    pub(crate) fn prev(&self, target: Target) -> Option<Target> {
        self.order
            .get(self.index_of(target)?.checked_sub(1)?)
            .copied()
    }

    /// Left arrow: a block item returns to its script item.
    pub(crate) fn parent(&self, target: Target) -> Option<Target> {
        match target {
            Target::Script(_) => None,
            Target::Block { script, .. } => {
                self.scripts.get(script).map(|_| Target::Script(script))
            }
        }
    }

    /// Right arrow: a script item enters its first block; blocks have no children in this tree.
    pub(crate) fn first_child(&self, target: Target) -> Option<Target> {
        match target {
            Target::Script(script) => {
                let node = self.scripts.get(script)?;
                (!node.blocks.is_empty()).then_some(Target::Block { script, index: 1 })
            }
            Target::Block { .. } => None,
        }
    }
}

fn split_item(item: &str) -> Option<&str> {
    item.strip_prefix(SCRIPT_PREFIX)
        .or_else(|| item.strip_prefix(BLOCK_PREFIX))
}

fn decoration_reading(visual: &Visual) -> Option<(Pos2, &str)> {
    match visual {
        Visual::Text { text, at, size, .. } => {
            (!text.trim().is_empty()).then(|| (pos2(at.x, at.y + size * 0.5), text.as_str()))
        }
        // scratch-blocks/blocks_vertical/event.js:82-89 gives the green flag icon `alt: "flag"`.
        Visual::Image { source, rect, .. } if source == "green-flag.svg" => Some((
            pos2(
                rect.center().x,
                rect.center().y + FIELD_TOP_PADDING + FIELD_TEXT_FONT_SIZE * 0.5,
            ),
            "flag",
        )),
        _ => None,
    }
}

/// Sort by painted rows (top to bottom) and then left to right. Pieces within half a minimum
/// statement row (`MOUTH_HEIGHT`, 24wu) of the row's first piece share that row.
fn sort_in_reading_order<T>(mut items: Vec<(Pos2, usize, T)>) -> Vec<T> {
    items.sort_by(|a, b| {
        a.0.y
            .total_cmp(&b.0.y)
            .then_with(|| a.0.x.total_cmp(&b.0.x))
            .then_with(|| a.1.cmp(&b.1))
    });
    let row_tolerance = MOUTH_HEIGHT * 0.5;
    let mut rows: Vec<Vec<(Pos2, usize, T)>> = Vec::new();
    let mut row_y = f32::NEG_INFINITY;
    for item in items {
        if rows.is_empty() || item.0.y - row_y > row_tolerance {
            row_y = item.0.y;
            rows.push(Vec::new());
        }
        if let Some(row) = rows.last_mut() {
            row.push(item);
        }
    }
    let mut out = Vec::new();
    for mut row in rows {
        row.sort_by(|a, b| a.0.x.total_cmp(&b.0.x).then_with(|| a.1.cmp(&b.1)));
        out.extend(row.into_iter().map(|(_, _, value)| value));
    }
    out
}

fn join_reading(pieces: Vec<(Pos2, usize, String)>) -> String {
    let mut out = String::new();
    for text in sort_in_reading_order(pieces) {
        // Some translations use non-breaking spaces inside labels ("x\u{a0}position"); collapse
        // every whitespace run to one ordinary space for speech.
        for word in text.split_whitespace() {
            if !out.is_empty() {
                out.push(' ');
            }
            out.push_str(word);
        }
    }
    out
}

/// Whether `child` is painted inline inside `block` (an input value) rather than being the next
/// statement block or a statement substack. `procedures_definition` renders its `custom_block`
/// statement input inline on the define row (`scratch-blocks/core/block_render_svg_vertical.js:1606`).
fn is_inline_child(block: &Block, child: &Id) -> bool {
    if block.next.as_deref() == Some(child.as_str()) {
        return false;
    }
    if block.opcode == "procedures_definition" {
        return true;
    }
    !block
        .inputs
        .values()
        .any(|input| input.statement && input.visible() == Some(child))
}

/// Gather the painted text of `root` and every inline value input nested in it. `offset` is the
/// block's position relative to the root block.
fn gather_reading(
    workspace: &Workspace,
    layout: &Layout,
    root: &str,
    pieces: &mut Vec<(Pos2, usize, String)>,
) {
    let mut stack: Vec<(Id, Vec2)> = vec![(root.to_owned(), Vec2::ZERO)];
    while let Some((id, offset)) = stack.pop() {
        let Some(placed) = layout.block(&id) else {
            continue;
        };
        let Some(block) = workspace.blocks.get(&id) else {
            continue;
        };
        for decoration in &placed.measure.decorations {
            if let Some((local, text)) = decoration_reading(decoration) {
                let seq = pieces.len();
                pieces.push((local + offset, seq, text.to_owned()));
            }
        }
        for (child, child_offset) in placed.measure.children.iter().rev() {
            if !is_inline_child(block, child) {
                continue;
            }
            stack.push((child.clone(), offset + *child_offset));
        }
    }
}

/// The text a screen reader announces for one block: its labels in the current language and its
/// input values in painted order, including inline shadow/number/reporter inputs.
pub(crate) fn block_reading_text(workspace: &Workspace, layout: &Layout, block_id: &str) -> String {
    let mut pieces = Vec::new();
    gather_reading(workspace, layout, block_id, &mut pieces);
    let text = join_reading(pieces);
    if !text.is_empty() {
        return text;
    }
    let fallback = workspace
        .blocks
        .get(block_id)
        .map(|block| block.opcode.replace('_', " "))
        .unwrap_or_default();
    let fallback = fallback.trim();
    if fallback.is_empty() {
        "block".to_owned()
    } else {
        fallback.to_owned()
    }
}

/// The first editable field of a block in painted order, descending into inline value inputs.
/// Returns the block that owns the field (a block itself or an inline shadow literal) and the
/// field hit.
pub(crate) fn first_editable_field(
    workspace: &Workspace,
    layout: &Layout,
    root: &str,
) -> Option<(Id, FieldHit)> {
    let mut candidates: Vec<(Pos2, usize, (Id, FieldHit))> = Vec::new();
    let mut stack: Vec<Id> = vec![root.to_owned()];
    let mut seq = 0usize;
    while let Some(id) = stack.pop() {
        let Some(placed) = layout.block(&id) else {
            continue;
        };
        let Some(block) = workspace.blocks.get(&id) else {
            continue;
        };
        for field in &placed.measure.fields {
            let at = pos2(
                placed.at.x + field.rect.center().x,
                placed.at.y + field.rect.center().y,
            );
            candidates.push((at, seq, (id.clone(), field.clone())));
            seq += 1;
        }
        for (child, _) in placed.measure.children.iter().rev() {
            if !is_inline_child(block, child) {
                continue;
            }
            stack.push(child.clone());
        }
    }
    sort_in_reading_order(candidates).into_iter().next()
}

impl Editor {
    /// Queue a navigation/edit/delete key pressed on a focused tree item.
    pub fn a11y_tree_key(&mut self, id: &str, key: &str) {
        if rw_theme::a11y::enabled() {
            self.a11y.events.push(TreeEvent::Key {
                id: id.to_owned(),
                key: key.to_owned(),
            });
        }
    }

    /// Queue DOM focus landing on a tree item (Tab into the tree or a mirror focus request).
    pub fn a11y_tree_focus(&mut self, id: &str) {
        if rw_theme::a11y::enabled() {
            self.a11y.events.push(TreeEvent::Focus(id.to_owned()));
        }
    }

    /// Queue click/Enter/Space activation of a tree item (run the script, like a click).
    pub fn a11y_tree_activate(&mut self, id: &str) {
        if rw_theme::a11y::enabled() {
            self.a11y.events.push(TreeEvent::Activate(id.to_owned()));
        }
    }

    fn a11y_valid_block(&self, block_id: &str) -> bool {
        self.workspace
            .blocks
            .get(block_id)
            .is_some_and(|block| !block.shadow)
            && self.layout.block(block_id).is_some()
    }

    fn a11y_valid_item(&self, item: &str) -> bool {
        split_item(item).is_some_and(|block| self.a11y_valid_block(block))
    }

    /// Apply queued mirror events against the freshly built layout. Runs before pointer input so
    /// an opened field editor or deletion is visible to the rest of this frame.
    pub(crate) fn handle_a11y_events(
        &mut self,
        ui: &egui::Ui,
        workspace: Rect,
        state: &AppState,
        rt: &mut dyn Runtime,
    ) {
        if !rw_theme::a11y::enabled() {
            self.a11y.events.clear();
            return;
        }
        let events = std::mem::take(&mut self.a11y.events);
        if events.is_empty() {
            return;
        }
        self.a11y.keyboard_frame = true;
        let interactive = self.drag.is_none()
            && self.editing_comment.is_none()
            && !state.fullscreen
            && !state.modals.blocks_input()
            && self.field.is_none()
            && self.dialog.is_none()
            && !ui.ctx().text_edit_focused();
        for event in events {
            match event {
                TreeEvent::Focus(item) => self.focus_tree_item(ui, workspace, &item),
                TreeEvent::Activate(item) => {
                    if !interactive {
                        continue;
                    }
                    if let Some(block) = split_item(&item).map(str::to_owned)
                        && self.a11y_valid_block(&block)
                    {
                        self.a11y_activate_block(&block, rt);
                    }
                }
                TreeEvent::Key { id, key } => {
                    if !interactive {
                        continue;
                    }
                    self.apply_a11y_key(ui, workspace, &id, &key, rt);
                }
            }
        }
    }

    fn focus_tree_item(&mut self, ui: &egui::Ui, workspace: Rect, item: &str) {
        let Some(block) = split_item(item).map(str::to_owned) else {
            return;
        };
        if !self.a11y_valid_block(&block) {
            return;
        }
        self.selected_block = Some(block.clone());
        if let Some(placed) = self.layout.block(&block) {
            let bounds = placed.bounds;
            if self.reveal_block_rect(workspace, bounds) {
                ui.ctx().request_repaint();
            }
        }
    }

    /// Same effect as clicking the block: select it and send the stack-click event for its root
    /// script (which runs hat scripts in the VM).
    fn a11y_activate_block(&mut self, block: &str, rt: &mut dyn Runtime) {
        self.selected_block = Some(block.to_owned());
        let root = self
            .layout
            .script_index_of(block)
            .and_then(|script| self.layout.scripts.get(script))
            .map(|script| script.root.clone())
            .unwrap_or_else(|| block.to_owned());
        send(
            rt,
            json!({"type":"ui","element":"stackclick","blockId":root}),
        );
    }

    fn apply_a11y_key(
        &mut self,
        ui: &egui::Ui,
        workspace: Rect,
        item: &str,
        key: &str,
        rt: &mut dyn Runtime,
    ) {
        if key == "shortcut" {
            let tree = Tree::from_layout(&self.layout, &self.workspace);
            let index = tree
                .target_for_item(item)
                .and_then(|target| tree.index_of(target))
                .unwrap_or(0);
            self.a11y.shortcut_return = Some(ShortcutReturn {
                item: item.to_owned(),
                index,
            });
            return;
        }
        if key == "edit" {
            if let Some(block) = split_item(item).map(str::to_owned)
                && self.a11y_valid_block(&block)
            {
                self.a11y_edit_block(ui, workspace, &block, item, rt);
            }
            return;
        }
        if key == "delete" {
            if let Some(block) = split_item(item).map(str::to_owned)
                && self.a11y_valid_block(&block)
            {
                self.a11y_delete_block(ui, item, &block, rt);
            }
            return;
        }
        let tree = Tree::from_layout(&self.layout, &self.workspace);
        let Some(current) = tree.target_for_item(item) else {
            return;
        };
        let target = match key {
            "next" => tree.next(current),
            "prev" => tree.prev(current),
            "parent" => tree.parent(current),
            "child" => tree.first_child(current),
            "first" => tree.first(),
            "last" => tree.last(),
            _ => None,
        };
        if let Some(target) = target {
            self.a11y_select_target(ui, workspace, &tree, target);
        }
    }

    fn a11y_select_target(&mut self, ui: &egui::Ui, workspace: Rect, tree: &Tree, target: Target) {
        let Some(block_id) = tree.block_id(target).map(str::to_owned) else {
            return;
        };
        let Some(item_id) = tree.item_id(target) else {
            return;
        };
        if !self.a11y_valid_block(&block_id) {
            return;
        }
        self.selected_block = Some(block_id.clone());
        self.a11y.pending_focus = Some(item_id);
        if let Some(placed) = self.layout.block(&block_id) {
            let bounds = placed.bounds;
            self.reveal_block_rect(workspace, bounds);
        }
        ui.ctx().request_repaint();
    }

    fn a11y_edit_block(
        &mut self,
        ui: &egui::Ui,
        workspace: Rect,
        block: &str,
        item: &str,
        rt: &mut dyn Runtime,
    ) {
        self.selected_block = Some(block.to_owned());
        let Some((owner, field)) = first_editable_field(&self.workspace, &self.layout, block)
        else {
            // No editable field (for example a hat or a plain reporter): Enter acts like click.
            // The mirror moved DOM focus to the canvas for the edit attempt, so ask for it back.
            self.a11y.pending_focus = Some(item.to_owned());
            self.a11y_activate_block(block, rt);
            ui.ctx().request_repaint();
            return;
        };
        let Some(placed) = self.layout.block(&owner) else {
            self.a11y.pending_focus = Some(item.to_owned());
            ui.ctx().request_repaint();
            return;
        };
        let at = placed.at;
        let view = self.view(workspace);
        let anchor = view.rect(field.rect.translate(at.to_vec2()));
        let value = self
            .workspace
            .blocks
            .get(&owner)
            .and_then(|b| b.fields.get(&field.arg.name))
            .map(|f| f.id.as_ref().unwrap_or(&f.text).clone())
            .unwrap_or_else(|| field.arg.default_value());
        self.field = Some(FieldEdit {
            search: String::new(),
            highlighted: None,
            block: owner,
            from_flyout: false,
            field,
            value,
            anchor,
            fresh: true,
            touch: false,
            popup_size: None,
            opened_at: None,
            hsv: None,
            eyedropper: false,
            matrix_painting: None,
            cached_options: None,
            displayed_octave: None,
            last_glissando: None,
            selection: None,
        });
        self.a11y.return_focus_item = Some(item.to_owned());
        ui.ctx().request_repaint();
    }

    fn a11y_delete_block(&mut self, ui: &egui::Ui, item: &str, block: &str, rt: &mut dyn Runtime) {
        let Some(model_block) = self.workspace.blocks.get(block) else {
            return;
        };
        let heal = model_block.opcode != "procedures_definition";
        if !self.can_delete_stack(&self.workspace, block, heal) {
            return;
        }
        let tree = Tree::from_layout(&self.layout, &self.workspace);
        let index = tree
            .target_for_item(item)
            .and_then(|target| tree.index_of(target))
            .unwrap_or(0);
        self.remove_block(block, heal, rt);
        self.a11y.pending_select = Some(index);
        self.a11y.return_focus_item = None;
        ui.ctx().request_repaint();
    }

    /// Rebuild the cached per-script block ordinals when the layout generation changed. Only runs
    /// while the mirror is enabled, and only touches the scripts once per layout rebuild.
    fn ensure_a11y_ordinals(&mut self) {
        if self.a11y.ordinals_generation == Some(self.search_generation)
            && self.a11y.ordinals.len() == self.layout.scripts.len()
        {
            return;
        }
        let mut scripts = Vec::with_capacity(self.layout.scripts.len());
        for script in &self.layout.scripts {
            let mut ordinal = 0u32;
            let mut ordinals = Vec::with_capacity(script.blocks.len());
            for (block_index, placed) in script.blocks.iter().enumerate() {
                if self
                    .workspace
                    .blocks
                    .get(&placed.id)
                    .is_some_and(|model| model.shadow)
                {
                    ordinals.push(0);
                } else {
                    if block_index != 0 {
                        ordinal += 1;
                    }
                    ordinals.push(ordinal);
                }
            }
            scripts.push(ScriptOrdinals {
                total: ordinal,
                ordinals,
            });
        }
        self.a11y.ordinals = scripts;
        self.a11y.ordinals_generation = Some(self.search_generation);
    }

    /// Return focus after a clipboard/history shortcut forwarded from a tree item: prefer the
    /// block the editor now has selected (paste selects the new block; copy keeps the selection),
    /// then the same item (undo restored it), then the neighbour at the same slot (cut / redo
    /// removed it).
    fn resolve_shortcut_return(&mut self, ui: &egui::Ui, workspace: Rect) {
        let Some(pending) = self.a11y.shortcut_return.take() else {
            return;
        };
        let tree = Tree::from_layout(&self.layout, &self.workspace);
        let target = self
            .selected_block
            .as_deref()
            .and_then(|id| tree.target_for_block(id))
            .or_else(|| tree.target_for_item(&pending.item))
            .or_else(|| tree.target_clamped(pending.index));
        let Some(target) = target else {
            self.selected_block = None;
            return;
        };
        self.selected_block = tree.block_id(target).map(str::to_owned);
        self.a11y.pending_focus = tree.item_id(target);
        if let Some(placed) = self
            .selected_block
            .as_deref()
            .and_then(|id| self.layout.block(id))
        {
            let bounds = placed.bounds;
            if self.reveal_block_rect(workspace, bounds) {
                ui.ctx().request_repaint();
            }
        }
    }

    /// Build the visible-plus-window script/block items for `key`. Reading texts come from the
    /// per-generation cache so a layout or field change is the only thing that rebuilds them.
    fn rebuild_workspace_a11y_cache(
        &mut self,
        key: RequestKey,
        anchor: (usize, usize),
        view: View,
        viewport: Rect,
    ) {
        let (anchor_script, anchor_block) = anchor;
        if self.a11y.texts_generation != Some(self.search_generation) {
            self.a11y.texts.clear();
            self.a11y.texts_generation = Some(self.search_generation);
        }

        // Visible blocks: the spatial index visits only the cells under the viewport instead of
        // every block in the workspace.
        let mut exposed: BTreeSet<(usize, usize)> = BTreeSet::new();
        for (_, block) in self.layout.query_rect(viewport) {
            if self
                .workspace
                .blocks
                .get(&block.id)
                .is_some_and(|model| model.shadow)
            {
                continue;
            }
            if let Some(&(script_index, block_index)) = self.layout.block_index.get(&block.id) {
                exposed.insert((script_index, block_index));
            }
        }
        // Window around the current position, including blocks just outside the viewport.
        if let Some(script) = self.layout.scripts.get(anchor_script) {
            let last = script.blocks.len().saturating_sub(1);
            let start = anchor_block.saturating_sub(WINDOW_RADIUS);
            let end = anchor_block.saturating_add(WINDOW_RADIUS).min(last);
            if !script.blocks.is_empty() {
                for block_index in start..=end {
                    if let Some(block) = script.blocks.get(block_index)
                        && !self
                            .workspace
                            .blocks
                            .get(&block.id)
                            .is_some_and(|model| model.shadow)
                    {
                        exposed.insert((anchor_script, block_index));
                    }
                }
            }
        }

        let script_total = self.layout.scripts.len() as u32;
        let mut items: Vec<CachedItem> = Vec::new();
        let mut order_seq: u32 = 0;
        let mut remaining = exposed.into_iter().peekable();
        while let Some((script_index, _)) = remaining.peek().copied() {
            let mut indices: Vec<usize> = Vec::new();
            while let Some(&(next_script, block_index)) = remaining.peek() {
                if next_script != script_index {
                    break;
                }
                remaining.next();
                indices.push(block_index);
            }
            let Some((total_blocks, ordinals)) =
                self.a11y.ordinals.get(script_index).map(|cache| {
                    let ordinals: Vec<(usize, u32)> = indices
                        .iter()
                        .filter_map(|&block_index| {
                            let ordinal = cache.ordinals.get(block_index).copied().unwrap_or(0);
                            (block_index != 0 && ordinal > 0).then_some((block_index, ordinal))
                        })
                        .collect();
                    (cache.total, ordinals)
                })
            else {
                continue;
            };
            let Some((root_id, root_bounds)) =
                self.layout.scripts.get(script_index).and_then(|script| {
                    script
                        .blocks
                        .first()
                        .map(|placed| (script.root.clone(), placed.bounds))
                })
            else {
                continue;
            };
            let block_entries: Vec<(usize, Id, Rect, u32)> = {
                let Some(script) = self.layout.scripts.get(script_index) else {
                    break;
                };
                ordinals
                    .iter()
                    .filter_map(|&(block_index, ordinal)| {
                        script
                            .blocks
                            .get(block_index)
                            .map(|placed| (block_index, placed.id.clone(), placed.bounds, ordinal))
                    })
                    .collect()
            };

            let root_name = if let Some(text) = self.a11y.texts.get(&root_id) {
                text.clone()
            } else {
                let text = block_reading_text(&self.workspace, &self.layout, &root_id);
                self.a11y.texts.insert(root_id.clone(), text.clone());
                text
            };
            let root_tabbable = anchor_script == script_index && anchor_block == 0;
            let root_selected =
                root_tabbable || self.selected_block.as_deref() == Some(root_id.as_str());
            items.push(CachedItem {
                id: format!("{SCRIPT_PREFIX}{root_id}"),
                name: root_name,
                rect: view.rect(root_bounds),
                level: 1,
                posinset: (script_index + 1) as u32,
                setsize: script_total,
                expanded: Some(total_blocks > 0),
                selected: root_selected,
                tabbable: root_tabbable,
                order: order_seq,
            });
            order_seq = order_seq.wrapping_add(1);

            for (block_index, block_id, bounds, block_ordinal) in block_entries {
                let name = if let Some(text) = self.a11y.texts.get(&block_id) {
                    text.clone()
                } else {
                    let text = block_reading_text(&self.workspace, &self.layout, &block_id);
                    self.a11y.texts.insert(block_id.clone(), text.clone());
                    text
                };
                let tabbable = anchor_script == script_index && anchor_block == block_index;
                let selected =
                    tabbable || self.selected_block.as_deref() == Some(block_id.as_str());
                items.push(CachedItem {
                    id: format!("{BLOCK_PREFIX}{block_id}"),
                    name,
                    rect: view.rect(bounds),
                    level: 2,
                    posinset: block_ordinal,
                    setsize: total_blocks,
                    expanded: None,
                    selected,
                    tabbable,
                    order: order_seq,
                });
                order_seq = order_seq.wrapping_add(1);
            }
        }
        self.a11y.cache = Some(TreeCache {
            key,
            label: rw_i18n::t("gui.gui.codeTab", "Code"),
            items,
        });
    }

    /// Register the current script/block window with the DOM mirror. Called once per frame while
    /// the mirror is enabled, after the layout has been rebuilt.
    pub(crate) fn register_workspace_a11y(&mut self, ui: &egui::Ui, workspace: Rect) {
        // Editing a field that was opened from the tree: hand focus back to the block item once
        // the field editor closes.
        if self.field.is_none()
            && let Some(item) = self.a11y.return_focus_item.take()
        {
            if self.a11y_valid_item(&item) {
                self.a11y.pending_focus = Some(item);
            }
        }
        // After deleting a block, select the item that moved into the deleted tree slot.
        if let Some(index) = self.a11y.pending_select.take() {
            let tree = Tree::from_layout(&self.layout, &self.workspace);
            if let Some(target) = tree.target_clamped(index) {
                self.selected_block = tree.block_id(target).map(str::to_owned);
                self.a11y.pending_focus = tree.item_id(target);
                if let Some(placed) = self
                    .selected_block
                    .as_deref()
                    .and_then(|id| self.layout.block(id))
                {
                    let bounds = placed.bounds;
                    if self.reveal_block_rect(workspace, bounds) {
                        ui.ctx().request_repaint();
                    }
                }
            } else {
                self.selected_block = None;
            }
        }
        self.resolve_shortcut_return(ui, workspace);
        // Drop stale references after project or sprite switches.
        if self
            .selected_block
            .as_deref()
            .is_some_and(|id| !self.a11y_valid_block(id))
        {
            self.selected_block = None;
        }
        if self.layout.scripts.is_empty() {
            self.a11y.pending_focus = None;
            self.a11y.keyboard_frame = false;
            return;
        }
        let keyboard = std::mem::take(&mut self.a11y.keyboard_frame);

        // Current position: the selected block, or the first script while nothing is selected.
        let anchor = self
            .selected_block
            .as_deref()
            .and_then(|id| self.layout.block_index.get(id).copied())
            .filter(|&(script, block)| {
                self.layout
                    .scripts
                    .get(script)
                    .is_some_and(|node| block < node.blocks.len())
            })
            .unwrap_or((0, 0));
        let view = self.view(workspace);
        let viewport = self.viewport(workspace, view);
        let key = RequestKey {
            generation: self.search_generation,
            workspace,
            origin: view.origin,
            zoom: view.zoom,
            anchor,
        };
        // Hold the built window during scroll / drag / zoom; a keyboard event refreshes at once.
        let motion = self.drag.is_some()
            || ui.input(|input| {
                input.is_scrolling()
                    || input.pointer.any_down()
                    || input.smooth_scroll_delta != Vec2::ZERO
                    || input.zoom_delta() != 1.0
            });
        let needs_rebuild = self
            .a11y
            .cache
            .as_ref()
            .is_none_or(|cache| cache.key != key);
        let rebuild = needs_rebuild && (!motion || keyboard);
        if needs_rebuild && !rebuild {
            // A frozen window must be refreshed once the scroll / drag / zoom stops even if no
            // further input event arrives to trigger another frame.
            ui.ctx()
                .request_repaint_after(std::time::Duration::from_millis(80));
        }
        if rebuild {
            self.ensure_a11y_ordinals();
            self.rebuild_workspace_a11y_cache(key, anchor, view, viewport);
        }
        if let Some(cache) = &self.a11y.cache {
            rw_theme::a11y::tree_label(&cache.label);
            for item in &cache.items {
                rw_theme::a11y::treeitem(
                    ui.ctx(),
                    &item.id,
                    &item.name,
                    item.rect,
                    item.level,
                    item.posinset,
                    item.setsize,
                    item.expanded,
                    item.selected,
                    item.tabbable,
                    item.order,
                );
            }
        }
        if let Some(focus) = self.a11y.pending_focus.take() {
            rw_theme::a11y::request_focus(&focus);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::definitions::{Definitions, Palette};
    use crate::layout::Layout;
    use egui::{Context, Key, vec2};
    use rw_core::{AppState, Command, Event};
    use rw_theme::Theme;
    use serde_json::{Value, json};

    #[derive(Default)]
    struct RecordingRuntime(Vec<Value>);

    impl Runtime for RecordingRuntime {
        fn send(&mut self, command: Command) {
            if let Command::BlockEvent { json } = command {
                self.0.push(serde_json::from_str(&json).unwrap());
            }
        }

        fn poll(&mut self) -> Vec<Event> {
            Vec::new()
        }

        fn set_stage_rect(&mut self, _: Option<[f32; 4]>) {}
    }

    struct A11yEnabled;

    impl A11yEnabled {
        fn new() -> Self {
            rw_theme::a11y::set_enabled(true);
            rw_theme::a11y::begin_frame();
            let _ = rw_theme::a11y::take_frame();
            Self
        }
    }

    impl Drop for A11yEnabled {
        fn drop(&mut self) {
            rw_theme::a11y::set_enabled(false);
            rw_theme::a11y::begin_frame();
        }
    }

    fn layout_for(workspace: &Workspace) -> Layout {
        let theme = Theme::default();
        let ctx = Context::default();
        theme.install(&ctx);
        let mut out = None;
        ctx.run_ui(egui::RawInput::default(), |ui| {
            out = Some(Layout::build(
                ui.ctx(),
                workspace,
                &Definitions::new(),
                Palette::new(&theme, false, false),
                None,
                |_, _| Vec::new(),
            ));
        })
        .drop_without_applying_deltas();
        out.expect("layout built")
    }

    fn run_frame_events(
        ctx: &Context,
        theme: &Theme,
        editor: &mut Editor,
        state: &mut AppState,
        runtime: &mut RecordingRuntime,
        events: Vec<egui::Event>,
    ) -> rw_theme::a11y::Frame {
        ctx.run_ui(
            egui::RawInput {
                screen_rect: Some(Rect::from_min_size(Pos2::ZERO, vec2(780.0, 630.0))),
                events,
                ..Default::default()
            },
            |ui| {
                rw_theme::a11y::begin_frame();
                editor.show(ui, state, runtime, theme);
            },
        )
        .drop_without_applying_deltas();
        rw_theme::a11y::take_frame()
    }

    fn run_frame(
        ctx: &Context,
        theme: &Theme,
        editor: &mut Editor,
        state: &mut AppState,
        runtime: &mut RecordingRuntime,
    ) -> rw_theme::a11y::Frame {
        run_frame_events(ctx, theme, editor, state, runtime, Vec::new())
    }

    fn command_key(key: Key, modifiers: egui::Modifiers) -> egui::Event {
        egui::Event::Key {
            key,
            physical_key: None,
            pressed: true,
            repeat: false,
            modifiers,
        }
    }

    fn sprite_state() -> AppState {
        AppState {
            editing_target: Some("sprite".into()),
            targets: vec![rw_core::Target {
                id: "sprite".into(),
                name: "Sprite1".into(),
                ..Default::default()
            }],
            ..Default::default()
        }
    }

    #[test]
    fn tree_orders_scripts_then_blocks_and_moves_between_them() {
        let tree = Tree::from_scripts([
            (
                "hat".to_owned(),
                vec!["change".to_owned(), "move".to_owned()],
            ),
            ("key".to_owned(), Vec::new()),
            ("click".to_owned(), vec!["say".to_owned()]),
        ]);
        let expected = vec![
            Target::Script(0),
            Target::Block {
                script: 0,
                index: 1,
            },
            Target::Block {
                script: 0,
                index: 2,
            },
            Target::Script(1),
            Target::Script(2),
            Target::Block {
                script: 2,
                index: 1,
            },
        ];
        assert_eq!(tree.order, expected);
        assert_eq!(tree.item_id(expected[0]).as_deref(), Some("script.hat"));
        assert_eq!(tree.item_id(expected[1]).as_deref(), Some("block.change"));
        assert_eq!(tree.block_id(expected[2]).as_deref(), Some("move"));
        assert_eq!(tree.first(), Some(expected[0]));
        assert_eq!(tree.last(), Some(expected[5]));

        let mut walked = vec![tree.first().unwrap()];
        while let Some(next) = tree.next(*walked.last().unwrap()) {
            walked.push(next);
        }
        assert_eq!(walked, expected);
        assert_eq!(tree.prev(expected[0]), None);
        assert_eq!(tree.next(expected[5]), None);

        assert_eq!(tree.first_child(expected[0]), Some(expected[1]));
        assert_eq!(tree.first_child(expected[1]), None);
        assert_eq!(tree.parent(expected[2]), Some(expected[0]));
        assert_eq!(tree.parent(expected[0]), None);
        assert_eq!(tree.first_child(expected[3]), None);
        assert_eq!(tree.next(expected[3]), Some(expected[4]));

        assert_eq!(tree.target_for_item("script.click"), Some(expected[4]));
        assert_eq!(tree.target_for_item("block.say"), Some(expected[5]));
        assert_eq!(tree.target_for_item("block.hat"), None);
        assert_eq!(tree.target_for_item("other"), None);
        assert_eq!(tree.target_for_block("hat"), Some(expected[0]));
        assert_eq!(tree.target_for_block("move"), Some(expected[2]));
        assert_eq!(tree.target_for_block("missing"), None);
        assert_eq!(tree.index_of(expected[3]), Some(3));
        assert_eq!(tree.target_clamped(99), Some(expected[5]));
        assert_eq!(Tree::default().target_clamped(0), None);
    }

    #[test]
    fn reading_text_follows_screen_rows_then_columns() {
        let pieces = vec![
            (pos2(80.0, 10.0), 1, "for".to_owned()),
            (pos2(60.0, 10.2), 3, "2".to_owned()),
            (pos2(0.0, 10.0), 2, "say".to_owned()),
            (pos2(40.0, 10.0), 5, " hello ".to_owned()),
            (pos2(40.0, 52.0), 0, "row2b".to_owned()),
            (pos2(0.0, 50.5), 4, "row2a".to_owned()),
        ];
        assert_eq!(join_reading(pieces), "say hello 2 for row2a row2b");
        assert_eq!(join_reading(Vec::new()), "");
        assert_eq!(
            join_reading(vec![(pos2(0.0, 0.0), 0, "   ".to_owned())]),
            ""
        );
        assert_eq!(
            join_reading(vec![(pos2(0.0, 0.0), 0, "x\u{a0}position".to_owned())]),
            "x position"
        );
    }

    #[test]
    fn block_reading_text_uses_current_labels_and_screen_order_inputs() {
        let _locale = rw_i18n::test_util::locale_guard("en");
        let xml = r#"
        <xml>
            <variables><variable id="count">count</variable></variables>
            <block id="hat" type="event_whenflagclicked" x="10" y="10">
                <next>
                    <block id="change" type="data_changevariableby">
                        <field name="VARIABLE" id="count">count</field>
                        <value name="VALUE"><shadow id="one" type="math_number"><field name="NUM">1</field></shadow></value>
                        <next>
                            <block id="say" type="looks_sayforsecs">
                                <value name="MESSAGE"><shadow id="hello" type="text"><field name="TEXT">hello</field></shadow></value>
                                <value name="SECS"><shadow id="two" type="math_number"><field name="NUM">2</field></shadow></value>
                                <next>
                                    <block id="if" type="control_if">
                                        <value name="CONDITION">
                                            <block id="gt" type="operator_gt">
                                                <value name="OPERAND1"><block id="xpos" type="motion_xposition"/></value>
                                                <value name="OPERAND2"><shadow id="ten" type="math_number"><field name="NUM">10</field></shadow></value>
                                            </block>
                                        </value>
                                        <statement name="SUBSTACK">
                                            <block id="move" type="motion_movesteps">
                                                <value name="STEPS"><shadow id="steps" type="math_number"><field name="NUM">5</field></shadow></value>
                                            </block>
                                        </statement>
                                    </block>
                                </next>
                            </block>
                        </next>
                    </block>
                </next>
            </block>
        </xml>"#;
        let workspace = Workspace::parse(xml).expect("valid workspace XML");
        let layout = layout_for(&workspace);
        let text = |id: &str| block_reading_text(&workspace, &layout, id);
        assert_eq!(text("hat"), "when flag clicked");
        assert_eq!(text("change"), "change count by 1");
        assert_eq!(text("say"), "say hello for 2 seconds");
        assert_eq!(text("if"), "if x position > 10 then");
        assert_eq!(text("gt"), "x position > 10");
        assert_eq!(text("move"), "move 5 steps");
        assert_eq!(text("xpos"), "x position");
        assert_eq!(text("one"), "1");

        // The first editable field follows screen order: for `change count by 1` it is the
        // variable dropdown, and for `say hello for 2 seconds` the first inline text input.
        let (owner, field) = first_editable_field(&workspace, &layout, "change").expect("field");
        assert_eq!(owner, "change");
        assert_eq!(field.arg.name, "VARIABLE");
        let (owner, field) = first_editable_field(&workspace, &layout, "say").expect("field");
        assert_eq!(owner, "hello");
        assert_eq!(field.arg.name, "TEXT");
        let (owner, field) = first_editable_field(&workspace, &layout, "move").expect("field");
        assert_eq!(owner, "steps");
        assert_eq!(field.arg.name, "NUM");
    }

    #[test]
    fn block_reading_text_uses_the_active_locale() {
        let xml = r#"<xml>
            <variables><variable id="count">count</variable></variables>
            <block id="change" type="data_changevariableby">
                <field name="VARIABLE" id="count">count</field>
                <value name="VALUE"><shadow id="one" type="math_number"><field name="NUM">1</field></shadow></value>
            </block>
        </xml>"#;
        let en = {
            let _locale = rw_i18n::test_util::locale_guard("en");
            let workspace = Workspace::parse(xml).expect("valid workspace XML");
            block_reading_text(&workspace, &layout_for(&workspace), "change")
        };
        let ja = {
            let _locale = rw_i18n::test_util::locale_guard("ja");
            let workspace = Workspace::parse(xml).expect("valid workspace XML");
            block_reading_text(&workspace, &layout_for(&workspace), "change")
        };
        assert_eq!(en, "change count by 1");
        assert_ne!(ja, en);
        assert!(ja.contains("count") && ja.contains('1'), "{ja}");
    }

    #[test]
    fn workspace_blocks_mirror_as_tree_with_roving_tab_stop_and_input_edit() {
        let _locale = rw_i18n::test_util::locale_guard("en");
        let _a11y = A11yEnabled::new();
        let ctx = Context::default();
        let theme = Theme::default();
        theme.install(&ctx);
        let mut editor = Editor::new(None);
        let mut runtime = RecordingRuntime::default();
        let mut state = sprite_state();
        editor.on_event(&Event::WorkspaceUpdate {
            target: "sprite".into(),
            xml: r#"<xml>
                <variables><variable id="count">count</variable></variables>
                <block id="hat" type="event_whenflagclicked" x="20" y="20">
                    <next>
                        <block id="change" type="data_changevariableby">
                            <field name="VARIABLE" id="count">count</field>
                            <value name="VALUE"><shadow id="one" type="math_number"><field name="NUM">1</field></shadow></value>
                            <next>
                                <block id="move" type="motion_movesteps">
                                    <value name="STEPS"><shadow id="ten" type="math_number"><field name="NUM">10</field></shadow></value>
                                </block>
                            </next>
                        </block>
                    </next>
                </block>
            </xml>"#
                .into(),
        });

        let frame = run_frame(&ctx, &theme, &mut editor, &mut state, &mut runtime);
        let tree: Vec<&rw_theme::a11y::Item> = frame
            .items
            .iter()
            .filter(|item| item.role == rw_theme::a11y::Role::TreeItem)
            .collect();
        let ids: Vec<&str> = tree.iter().map(|item| item.id.as_str()).collect();
        assert_eq!(ids, ["script.hat", "block.change", "block.move"]);
        let names: Vec<&str> = tree.iter().map(|item| item.name.as_str()).collect();
        assert_eq!(
            names,
            ["when flag clicked", "change count by 1", "move 10 steps"]
        );
        assert_eq!(tree[0].level, Some(1));
        assert_eq!(tree[1].level, Some(2));
        assert_eq!(tree[0].posinset, Some(1));
        assert_eq!(tree[0].setsize, Some(1));
        assert_eq!(tree[0].expanded, Some(true));
        assert_eq!(tree[1].posinset, Some(1));
        assert_eq!(tree[1].setsize, Some(2));
        assert_eq!(tree[2].posinset, Some(2));
        assert_eq!(tree[2].setsize, Some(2));
        assert_eq!(tree[2].expanded, None);
        // A single roving tab stop starts on the first script.
        assert!(tree[0].tabbable);
        assert!(!tree[1].tabbable);
        assert!(!tree[2].tabbable);
        let first_tree = frame
            .items
            .iter()
            .position(|item| item.role == rw_theme::a11y::Role::TreeItem)
            .expect("tree items");
        assert!(
            frame.items[first_tree..]
                .iter()
                .all(|item| item.role == rw_theme::a11y::Role::TreeItem),
            "tree items follow the other controls in DOM order"
        );

        // Tab landing on the tree selects the focused block.
        editor.a11y_tree_focus("script.hat");
        let frame = run_frame(&ctx, &theme, &mut editor, &mut state, &mut runtime);
        assert_eq!(editor.selected_block.as_deref(), Some("hat"));
        assert_eq!(frame.focus, None);

        // Down moves to the next item, updates the tab stop and requests DOM focus.
        editor.a11y_tree_key("script.hat", "next");
        let frame = run_frame(&ctx, &theme, &mut editor, &mut state, &mut runtime);
        assert_eq!(editor.selected_block.as_deref(), Some("change"));
        assert_eq!(frame.focus.as_deref(), Some("block.change"));
        let tabbable: Vec<&str> = frame
            .items
            .iter()
            .filter(|item| item.role == rw_theme::a11y::Role::TreeItem && item.tabbable)
            .map(|item| item.id.as_str())
            .collect();
        assert_eq!(tabbable, ["block.change"]);

        // Enter opens the block's first input field in screen order.
        editor.a11y_tree_key("block.change", "edit");
        let frame = run_frame(&ctx, &theme, &mut editor, &mut state, &mut runtime);
        assert_eq!(frame.focus, None);
        let field = editor.field.as_ref().expect("field editor opened by Enter");
        assert_eq!(field.block, "change");
        assert_eq!(field.field.arg.name, "VARIABLE");
        // Closing the field returns the focus request to the block item.
        editor.field = None;
        let frame = run_frame(&ctx, &theme, &mut editor, &mut state, &mut runtime);
        assert_eq!(frame.focus.as_deref(), Some("block.change"));

        // Enter on a block with only an inline shadow number edits that number.
        editor.a11y_tree_key("block.move", "edit");
        let _ = run_frame(&ctx, &theme, &mut editor, &mut state, &mut runtime);
        let field = editor.field.as_ref().expect("shadow number field opened");
        assert_eq!(field.block, "ten");
        assert_eq!(field.field.arg.name, "NUM");
        assert_eq!(field.value, "10");
        editor.field = None;
        let frame = run_frame(&ctx, &theme, &mut editor, &mut state, &mut runtime);
        assert_eq!(frame.focus.as_deref(), Some("block.move"));

        // Delete removes the block and moves selection and focus to the healed neighbour.
        editor.a11y_tree_key("block.move", "delete");
        let frame = run_frame(&ctx, &theme, &mut editor, &mut state, &mut runtime);
        assert!(!editor.workspace.blocks.contains_key("move"));
        assert_eq!(editor.selected_block.as_deref(), Some("change"));
        assert_eq!(frame.focus.as_deref(), Some("block.change"));
        let ids: Vec<&str> = frame
            .items
            .iter()
            .filter(|item| item.role == rw_theme::a11y::Role::TreeItem)
            .map(|item| item.id.as_str())
            .collect();
        assert_eq!(ids, ["script.hat", "block.change"]);

        // Enter on a block without an editable field runs it and returns focus to its item.
        runtime.0.clear();
        editor.a11y_tree_key("script.hat", "edit");
        let frame = run_frame(&ctx, &theme, &mut editor, &mut state, &mut runtime);
        assert_eq!(frame.focus.as_deref(), Some("script.hat"));
        assert_eq!(
            runtime.0,
            vec![json!({"type":"ui","element":"stackclick","blockId":"hat"})]
        );

        // Space / click activation sends the same stackclick as clicking the block.
        runtime.0.clear();
        editor.a11y_tree_activate("script.hat");
        let _ = run_frame(&ctx, &theme, &mut editor, &mut state, &mut runtime);
        assert_eq!(
            runtime.0,
            vec![json!({"type":"ui","element":"stackclick","blockId":"hat"})]
        );
    }

    #[test]
    fn large_workspace_mirrors_only_visible_and_nearby_blocks() {
        let _locale = rw_i18n::test_util::locale_guard("en");
        let _a11y = A11yEnabled::new();
        let ctx = Context::default();
        let theme = Theme::default();
        theme.install(&ctx);
        let mut editor = Editor::new(None);
        let mut runtime = RecordingRuntime::default();
        let mut state = sprite_state();
        const N: usize = 120;
        let mut xml = String::from(
            r#"<xml><block id="hat" type="event_whenflagclicked" x="20" y="20"><next>"#,
        );
        for index in 0..N {
            xml.push_str(&format!(
                r#"<block id="b{index}" type="motion_movesteps"><value name="STEPS"><shadow id="n{index}" type="math_number"><field name="NUM">{}</field></shadow></value>"#,
                index + 1
            ));
            if index + 1 < N {
                xml.push_str("<next>");
            }
        }
        xml.push_str("</block>");
        for _ in 0..N {
            xml.push_str("</next></block>");
        }
        xml.push_str("</xml>");
        editor.on_event(&Event::WorkspaceUpdate {
            target: "sprite".into(),
            xml,
        });

        let frame = run_frame(&ctx, &theme, &mut editor, &mut state, &mut runtime);
        let tree: Vec<&rw_theme::a11y::Item> = frame
            .items
            .iter()
            .filter(|item| item.role == rw_theme::a11y::Role::TreeItem)
            .collect();
        assert!(!tree.is_empty());
        assert!(
            tree.len() < 60,
            "only visible blocks are mirrored, got {}",
            tree.len()
        );
        let cached_texts = editor.a11y.texts.len();
        assert!(cached_texts > 0 && cached_texts < 60, "{cached_texts}");
        assert_eq!(
            editor.a11y.cache.as_ref().map(|cache| cache.items.len()),
            Some(tree.len()),
            "the mirrored window is cached"
        );
        let frame = run_frame(&ctx, &theme, &mut editor, &mut state, &mut runtime);
        assert_eq!(
            editor.a11y.texts.len(),
            cached_texts,
            "an unchanged frame reuses cached reading text"
        );
        assert_eq!(
            frame
                .items
                .iter()
                .filter(|item| item.role == rw_theme::a11y::Role::TreeItem)
                .count(),
            tree.len()
        );
        assert!(tree.iter().all(|item| item.id != "block.b119"));
        assert!(
            tree.iter()
                .any(|item| item.id == "script.hat" && item.tabbable)
        );

        // Selecting a block in the middle mirrors a window around it, not the whole stack.
        editor.selected_block = Some("b60".into());
        let frame = run_frame(&ctx, &theme, &mut editor, &mut state, &mut runtime);
        let tree: Vec<&rw_theme::a11y::Item> = frame
            .items
            .iter()
            .filter(|item| item.role == rw_theme::a11y::Role::TreeItem)
            .collect();
        assert!(tree.len() < 60, "windowed tree has {} items", tree.len());
        let middle = tree
            .iter()
            .find(|item| item.id == "block.b60")
            .expect("selected block is mirrored");
        assert_eq!(middle.name, "move 61 steps");
        assert_eq!(middle.posinset, Some(61));
        assert_eq!(middle.setsize, Some(120));
        assert!(middle.tabbable);
        assert!(tree.iter().all(|item| item.id != "block.b119"));
        assert_eq!(
            tree.iter().filter(|item| item.tabbable).count(),
            1,
            "one roving tab stop"
        );

        // A stale selection after a project switch falls back to the first script.
        editor.selected_block = Some("gone".into());
        let frame = run_frame(&ctx, &theme, &mut editor, &mut state, &mut runtime);
        assert_eq!(editor.selected_block, None);
        assert!(
            frame
                .items
                .iter()
                .any(|item| item.id == "script.hat" && item.tabbable)
        );
    }

    #[test]
    fn tree_shortcuts_copy_paste_and_undo_return_focus() {
        let _locale = rw_i18n::test_util::locale_guard("en");
        let _a11y = A11yEnabled::new();
        let ctx = Context::default();
        let theme = Theme::default();
        theme.install(&ctx);
        let mut editor = Editor::new(None);
        let mut runtime = RecordingRuntime::default();
        let mut state = sprite_state();
        editor.on_event(&Event::WorkspaceUpdate {
            target: "sprite".into(),
            xml: r#"<xml>
                <block id="flag" type="event_whenflagclicked" x="10" y="10">
                    <next>
                        <block id="move" type="motion_movesteps">
                            <value name="STEPS"><shadow id="ten" type="math_number"><field name="NUM">10</field></shadow></value>
                        </block>
                    </next>
                </block>
            </xml>"#
                .into(),
        });
        let _ = run_frame(&ctx, &theme, &mut editor, &mut state, &mut runtime);
        // Focus the block item, as the DOM mirror does after Tab/arrow navigation.
        editor.a11y_tree_focus("block.move");
        let _ = run_frame(&ctx, &theme, &mut editor, &mut state, &mut runtime);
        assert_eq!(editor.selected_block.as_deref(), Some("move"));

        // Cmd/Ctrl+C runs the canvas copy shortcut and returns focus to the same item.
        editor.a11y_tree_key("block.move", "shortcut");
        let frame = run_frame_events(
            &ctx,
            &theme,
            &mut editor,
            &mut state,
            &mut runtime,
            vec![command_key(Key::C, egui::Modifiers::COMMAND)],
        );
        assert!(editor.clipboard.is_some());
        assert_eq!(editor.selected_block.as_deref(), Some("move"));
        assert_eq!(frame.focus.as_deref(), Some("block.move"));

        // Cmd/Ctrl+V pastes a new script; the new block is selected and focused.
        editor.a11y_tree_key("block.move", "shortcut");
        let frame = run_frame_events(
            &ctx,
            &theme,
            &mut editor,
            &mut state,
            &mut runtime,
            vec![command_key(Key::V, egui::Modifiers::COMMAND)],
        );
        let imported = editor
            .selected_block
            .clone()
            .expect("pasted block selected");
        assert_ne!(imported, "move");
        let imported_item = format!("script.{imported}");
        assert_eq!(frame.focus.as_deref(), Some(imported_item.as_str()));
        let ids: Vec<&str> = frame
            .items
            .iter()
            .filter(|item| item.role == rw_theme::a11y::Role::TreeItem)
            .map(|item| item.id.as_str())
            .collect();
        assert_eq!(ids, ["script.flag", "block.move", imported_item.as_str()]);

        // Cmd/Ctrl+Z undoes the paste and returns focus to the surviving neighbour.
        editor.a11y_tree_key(&imported_item, "shortcut");
        let frame = run_frame_events(
            &ctx,
            &theme,
            &mut editor,
            &mut state,
            &mut runtime,
            vec![command_key(Key::Z, egui::Modifiers::COMMAND)],
        );
        assert!(!editor.workspace.blocks.contains_key(&imported));
        assert_eq!(editor.selected_block.as_deref(), Some("move"));
        assert_eq!(frame.focus.as_deref(), Some("block.move"));

        // Cmd/Ctrl+X cuts the focused block and focuses the item that remains.
        editor.a11y_tree_key("block.move", "shortcut");
        let frame = run_frame_events(
            &ctx,
            &theme,
            &mut editor,
            &mut state,
            &mut runtime,
            vec![command_key(Key::X, egui::Modifiers::COMMAND)],
        );
        assert!(!editor.workspace.blocks.contains_key("move"));
        assert_eq!(editor.selected_block.as_deref(), Some("flag"));
        assert_eq!(frame.focus.as_deref(), Some("script.flag"));
    }

    #[test]
    fn empty_workspace_registers_no_tree_items_and_clears_stale_focus() {
        let _locale = rw_i18n::test_util::locale_guard("en");
        let _a11y = A11yEnabled::new();
        let ctx = Context::default();
        let theme = Theme::default();
        theme.install(&ctx);
        let mut editor = Editor::new(None);
        let mut runtime = RecordingRuntime::default();
        let mut state = sprite_state();
        editor.selected_block = Some("old".into());
        editor.on_event(&Event::WorkspaceUpdate {
            target: "sprite".into(),
            xml: "<xml></xml>".into(),
        });
        let frame = run_frame(&ctx, &theme, &mut editor, &mut state, &mut runtime);
        assert_eq!(editor.selected_block, None);
        assert!(
            frame
                .items
                .iter()
                .all(|item| item.role != rw_theme::a11y::Role::TreeItem)
        );
        assert_eq!(frame.focus, None);
        assert!(
            frame
                .items
                .iter()
                .any(|item| item.id == "toolbox.zoomReset"),
            "the other mirror controls are still registered"
        );

        // Switching to a project with blocks re-creates the tree from the fresh workspace.
        editor.on_event(&Event::ProjectLoaded);
        editor.on_event(&Event::WorkspaceUpdate {
            target: "sprite".into(),
            xml: r#"<xml>
                <block id="fresh" type="event_whenflagclicked" x="20" y="20"/>
                <block id="second" type="event_whenkeypressed" x="20" y="160"/>
            </xml>"#
                .into(),
        });
        let frame = run_frame(&ctx, &theme, &mut editor, &mut state, &mut runtime);
        let ids: Vec<&str> = frame
            .items
            .iter()
            .filter(|item| item.role == rw_theme::a11y::Role::TreeItem)
            .map(|item| item.id.as_str())
            .collect();
        assert_eq!(ids, ["script.fresh", "script.second"]);
        let first = frame
            .items
            .iter()
            .find(|item| item.id == "script.fresh")
            .expect("first script");
        assert_eq!(first.posinset, Some(1));
        assert_eq!(first.setsize, Some(2));
        assert_eq!(first.expanded, Some(false));
        assert!(first.tabbable);
    }
}
