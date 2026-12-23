//! Per-frame semantic registry for the DOM accessibility mirror.
//!
//! The web build draws its UI into one canvas, so no real DOM controls exist for a screen
//! reader or the Tab key. Widgets call one of the tiny helpers below at the place they draw
//! themselves; the host (`rw-app`) diffs the list against the previous frame and sends only
//! changed items to `web/a11y-mirror.js`, which places transparent real elements over the
//! canvas.
//!
//! Registration is almost free when the mirror is not in use: every helper checks one
//! thread-local flag before allocating anything.

use std::cell::{Cell, RefCell};
use std::cmp::Ordering;

use egui::Rect;

/// Interaction role mirrored into the DOM.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    Button,
    Tab,
    Checkbox,
    Link,
    Textbox,
    Heading,
    Menuitem,
    MenuitemCheckbox,
    TreeItem,
}

impl Role {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Button => "button",
            Self::Tab => "tab",
            Self::Checkbox => "checkbox",
            Self::Link => "link",
            Self::Textbox => "textbox",
            Self::Heading => "heading",
            Self::Menuitem => "menuitem",
            Self::MenuitemCheckbox => "menuitemcheckbox",
            Self::TreeItem => "treeitem",
        }
    }

    pub fn is_interactive(self) -> bool {
        !matches!(self, Self::Heading)
    }
}

/// One drawn control as the DOM mirror should expose it.
#[derive(Clone, Debug, PartialEq)]
pub struct Item {
    pub id: String,
    pub role: Role,
    pub name: String,
    pub rect: Rect,
    pub value: Option<String>,
    pub href: Option<String>,
    pub selected: Option<bool>,
    pub checked: Option<bool>,
    pub pressed: Option<bool>,
    pub expanded: Option<bool>,
    pub disabled: bool,
    pub level: Option<u8>,
    /// `aria-posinset` for tree items.
    pub posinset: Option<u32>,
    /// `aria-setsize` for tree items.
    pub setsize: Option<u32>,
    /// Explicit DOM order inside the tree that follows the canvas controls; items without one
    /// keep the visual reading order.
    pub order: Option<u32>,
    pub tabbable: bool,
    /// True when the canvas widget itself currently has keyboard focus (text fields draw their
    /// native focus ring from the DOM mirror).
    pub focused: bool,
    /// True while a modal covers this item (the background is inert).
    pub inert: bool,
}

/// Items collected for one frame, in DOM (Tab) order.
pub struct Frame {
    pub items: Vec<Item>,
    pub modal_title: Option<String>,
    /// Element that should receive DOM focus after this frame's patch, if any.
    pub focus: Option<String>,
    /// Accessible name for the tree container that owns the `TreeItem`s, when one is registered.
    pub tree_label: Option<String>,
}

struct State {
    items: Vec<Item>,
    modal_start: Option<usize>,
    modal_title: Option<String>,
    focus: Option<String>,
    tree_label: Option<String>,
}

impl State {
    const fn new() -> Self {
        Self {
            items: Vec::new(),
            modal_start: None,
            modal_title: None,
            focus: None,
            tree_label: None,
        }
    }
}

thread_local! {
    static ENABLED: Cell<bool> = const { Cell::new(false) };
    static STATE: RefCell<State> = const { RefCell::new(State::new()) };
}

/// Whether the host installed the DOM mirror for this thread.
#[inline]
pub fn enabled() -> bool {
    ENABLED.with(Cell::get)
}

/// Enable or disable registration (called by `rw-app` on the web UI thread).
pub fn set_enabled(enabled: bool) {
    ENABLED.with(|flag| flag.set(enabled));
}

/// Clear the previous frame's registrations. Call once at the start of every UI frame.
pub fn begin_frame() {
    if !enabled() {
        return;
    }
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        state.items.clear();
        state.modal_start = None;
        state.modal_title = None;
        state.focus = None;
        state.tree_label = None;
    });
}

/// Ask the mirror to move DOM focus to `id` after this frame, if that item is present and active.
pub fn request_focus(id: &str) {
    if !enabled() {
        return;
    }
    STATE.with(|state| state.borrow_mut().focus = Some(id.to_owned()));
}

/// Name the `role="tree"` container that owns this frame's `TreeItem`s. The mirror keeps that
/// container only while at least one tree item is registered.
pub fn tree_label(label: &str) {
    if !enabled() {
        return;
    }
    STATE.with(|state| state.borrow_mut().tree_label = Some(label.to_owned()));
}

/// Start a modal layer. Items registered before this point become inert; calling it again for
/// a stacked modal moves the boundary so only the topmost modal stays active.
pub fn begin_modal(title: &str) {
    if !enabled() {
        return;
    }
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        state.modal_start = Some(state.items.len());
        state.modal_title = if title.is_empty() {
            None
        } else {
            Some(title.to_owned())
        };
    });
}

/// Take the frame's items sorted into visual reading order.
pub fn take_frame() -> Frame {
    if !enabled() {
        return Frame {
            items: Vec::new(),
            modal_title: None,
            focus: None,
            tree_label: None,
        };
    }
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        let modal_start = state.modal_start.take();
        let modal_title = state.modal_title.take();
        let requested_focus = state.focus.take();
        let requested_tree_label = state.tree_label.take();
        let mut items = std::mem::take(&mut state.items);
        if items.is_empty() {
            return Frame {
                items,
                modal_title,
                focus: None,
                tree_label: None,
            };
        }
        for (index, item) in items.iter_mut().enumerate() {
            item.inert = modal_start.is_some_and(|start| index < start);
            item.rect = Rect::from_min_max(
                egui::pos2(round2(item.rect.min.x), round2(item.rect.min.y)),
                egui::pos2(round2(item.rect.max.x), round2(item.rect.max.y)),
            );
        }
        // The host keys items by id; a repeated id would look changed on every frame. The last
        // one drawn is on top, so keep that.
        let mut seen = std::collections::HashSet::with_capacity(items.len());
        let mut unique: Vec<bool> = items
            .iter()
            .rev()
            .map(|item| seen.insert(item.id.as_str()))
            .collect();
        drop(seen);
        if unique.contains(&false) {
            items.retain(|_| unique.pop().unwrap_or(true));
        }
        items.sort_by(|a, b| {
            order_key(a)
                .partial_cmp(&order_key(b))
                .unwrap_or(Ordering::Equal)
        });
        let focus = requested_focus.filter(|id| {
            items
                .iter()
                .any(|item| &item.id == id && !item.inert && !item.disabled)
        });
        let tree_label = requested_tree_label
            .filter(|_| items.iter().any(|item| item.role == Role::TreeItem));
        Frame {
            items,
            modal_title,
            focus,
            tree_label,
        }
    })
}

fn round2(value: f32) -> f32 {
    (value * 100.0).round() / 100.0
}

/// Group items into horizontal bands (so tabs and the stage header share a row) and order
/// left-to-right inside each band, top-to-bottom across bands. Items registered with an explicit
/// `order` (the block tree) form one sequence after those controls.
fn order_key(item: &Item) -> (u8, u32, i32, f32, f32) {
    if let Some(order) = item.order {
        return (1, order, 0, 0.0, 0.0);
    }
    let band = (item.rect.top() / 32.0).floor() as i32;
    (0, 0, band, item.rect.left(), item.rect.top())
}

fn active(ctx: &egui::Context, rect: Rect) -> bool {
    enabled()
        && rect.width() > 0.0
        && rect.height() > 0.0
        && ctx.content_rect().intersects(rect)
}

fn base(role: Role, id: &str, name: &str, rect: Rect) -> Item {
    Item {
        id: id.to_owned(),
        role,
        name: name.to_owned(),
        rect,
        value: None,
        href: None,
        selected: None,
        checked: None,
        pressed: None,
        expanded: None,
        disabled: false,
        level: None,
        posinset: None,
        setsize: None,
        order: None,
        tabbable: role.is_interactive(),
        focused: false,
        inert: false,
    }
}

fn push(item: Item) {
    if !enabled() {
        return;
    }
    STATE.with(|state| state.borrow_mut().items.push(item));
}

/// Register a plain push button.
pub fn button(ctx: &egui::Context, id: &str, name: &str, rect: Rect) {
    if !active(ctx, rect) {
        return;
    }
    push(base(Role::Button, id, name, rect));
}

/// Register a toggle button (`aria-pressed`).
pub fn toggle(ctx: &egui::Context, id: &str, name: &str, rect: Rect, pressed: bool) {
    if !active(ctx, rect) {
        return;
    }
    let mut item = base(Role::Button, id, name, rect);
    item.pressed = Some(pressed);
    push(item);
}

/// Register a menu/disclosure button (`aria-expanded`).
pub fn disclosure(ctx: &egui::Context, id: &str, name: &str, rect: Rect, expanded: bool) {
    if !active(ctx, rect) {
        return;
    }
    let mut item = base(Role::Button, id, name, rect);
    item.expanded = Some(expanded);
    push(item);
}

/// Register a selectable button (sprite tile, category row) with its selected state.
pub fn selectable(ctx: &egui::Context, id: &str, name: &str, rect: Rect, selected: bool) {
    if !active(ctx, rect) {
        return;
    }
    let mut item = base(Role::Button, id, name, rect);
    item.pressed = Some(selected);
    push(item);
}

/// Register a selectable item keyed by an egui widget id, formatting the DOM key only when the
/// mirror is enabled.
pub fn selectable_id(ctx: &egui::Context, key: u64, name: &str, rect: Rect, selected: bool) {
    if !active(ctx, rect) {
        return;
    }
    let mut item = base(Role::Button, &format!("tile.{key:x}"), name, rect);
    item.pressed = Some(selected);
    push(item);
}

/// Register a tab (`aria-selected`).
pub fn tab(ctx: &egui::Context, id: &str, name: &str, rect: Rect, selected: bool) {
    if !active(ctx, rect) {
        return;
    }
    let mut item = base(Role::Tab, id, name, rect);
    item.selected = Some(selected);
    push(item);
}

/// Register a checkbox-like control.
pub fn checkbox(ctx: &egui::Context, id: &str, name: &str, rect: Rect, checked: bool) {
    if !active(ctx, rect) {
        return;
    }
    let mut item = base(Role::Checkbox, id, name, rect);
    item.checked = Some(checked);
    push(item);
}

/// Register a menu entry. `checked` selects the `menuitemcheckbox` role.
pub fn menuitem(
    ctx: &egui::Context,
    id: &str,
    name: &str,
    rect: Rect,
    checked: Option<bool>,
    disabled: bool,
) {
    if !active(ctx, rect) {
        return;
    }
    let role = if checked.is_some() {
        Role::MenuitemCheckbox
    } else {
        Role::Menuitem
    };
    let mut item = base(role, id, name, rect);
    item.checked = checked;
    item.disabled = disabled;
    push(item);
}

/// Register a link. Activation is forwarded to the canvas like any other control.
pub fn link(ctx: &egui::Context, id: &str, name: &str, href: &str, rect: Rect) {
    if !active(ctx, rect) {
        return;
    }
    let mut item = base(Role::Link, id, name, rect);
    item.href = Some(href.to_owned());
    push(item);
}

/// Register a text field. `focused` reflects the canvas widget's own focus, so the mirror can
/// show the browser's native focus ring even while DOM focus stays on the canvas.
pub fn textbox(ctx: &egui::Context, id: &str, name: &str, value: &str, rect: Rect, focused: bool) {
    if !active(ctx, rect) {
        return;
    }
    let mut item = base(Role::Textbox, id, name, rect);
    item.value = Some(value.to_owned());
    item.focused = focused;
    push(item);
}

/// Register a heading (not focusable, but exposed to assistive technology).
pub fn heading(ctx: &egui::Context, id: &str, name: &str, level: u8, rect: Rect) {
    if !active(ctx, rect) {
        return;
    }
    let mut item = base(Role::Heading, id, name, rect);
    item.level = Some(level.clamp(1, 6));
    push(item);
}

/// Register a tree item. Unlike the controls above it is kept even when its rect is off-screen:
/// the block workspace mirrors only the visible blocks plus a window around the current one, and a
/// block in that window may sit just outside the viewport. `order` fixes its DOM position so the
/// tree keeps its script → block order regardless of where the blocks sit on screen.
#[allow(clippy::too_many_arguments)]
pub fn treeitem(
    _ctx: &egui::Context,
    id: &str,
    name: &str,
    rect: Rect,
    level: u8,
    posinset: u32,
    setsize: u32,
    expanded: Option<bool>,
    selected: bool,
    tabbable: bool,
    order: u32,
) {
    if !enabled()
        || !rect.is_finite()
        || rect.width() <= 0.0
        || rect.height() <= 0.0
    {
        return;
    }
    let mut item = base(Role::TreeItem, id, name, rect);
    item.level = Some(level.clamp(1, 6));
    item.posinset = Some(posinset.max(1));
    item.setsize = Some(setsize.max(1));
    item.expanded = expanded;
    item.selected = Some(selected);
    item.tabbable = tabbable;
    item.order = Some(order);
    push(item);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx() -> egui::Context {
        egui::Context::default()
    }

    #[test]
    fn tree_items_follow_explicit_order_and_focus_requests() {
        let ctx = ctx();
        let small = Rect::from_min_size(egui::pos2(10.0, 10.0), egui::vec2(40.0, 30.0));
        let far = Rect::from_min_size(egui::pos2(900.0, 900.0), egui::vec2(40.0, 30.0));
        set_enabled(true);
        begin_frame();
        button(&ctx, "late", "Late", small);
        treeitem(&ctx, "script.a", "A", small, 1, 1, 2, Some(true), false, true, 0);
        treeitem(&ctx, "block.b", "B", far, 2, 1, 1, None, true, false, 1);
        request_focus("block.b");
        tree_label("Blocks");
        let frame = take_frame();
        assert_eq!(frame.tree_label.as_deref(), Some("Blocks"));
        let ids: Vec<&str> = frame.items.iter().map(|item| item.id.as_str()).collect();
        assert_eq!(ids, ["late", "script.a", "block.b"]);
        assert_eq!(frame.focus.as_deref(), Some("block.b"));
        let script = &frame.items[1];
        assert_eq!(script.role, Role::TreeItem);
        assert_eq!(script.level, Some(1));
        assert_eq!(script.posinset, Some(1));
        assert_eq!(script.setsize, Some(2));
        assert_eq!(script.expanded, Some(true));
        assert!(script.tabbable);
        let block = &frame.items[2];
        assert_eq!(block.role, Role::TreeItem);
        assert_eq!(block.level, Some(2));
        assert_eq!(block.expanded, None);
        assert_eq!(block.selected, Some(true));
        assert!(!block.tabbable);
        assert_eq!(block.rect.min, egui::pos2(900.0, 900.0));

        begin_frame();
        request_focus("missing");
        let frame = take_frame();
        assert!(frame.items.is_empty());
        assert_eq!(frame.focus, None);
        set_enabled(false);
    }

    #[test]
    fn focus_on_an_inert_tree_item_is_dropped() {
        let ctx = ctx();
        let rect = Rect::from_min_size(egui::pos2(10.0, 10.0), egui::vec2(40.0, 30.0));
        set_enabled(true);
        begin_frame();
        treeitem(&ctx, "script.a", "A", rect, 1, 1, 1, Some(false), false, true, 0);
        begin_modal("Dialog");
        request_focus("script.a");
        let frame = take_frame();
        assert_eq!(frame.modal_title.as_deref(), Some("Dialog"));
        assert_eq!(frame.focus, None);
        set_enabled(false);
    }

    #[test]
    fn disabled_registration_does_nothing() {
        set_enabled(false);
        let ctx = ctx();
        button(&ctx, "x", "X", Rect::from_min_size(egui::pos2(0.0, 0.0), egui::vec2(10.0, 10.0)));
        assert!(take_frame().items.is_empty());
    }

    #[test]
    fn items_sort_visually_and_modal_makes_background_inert() {
        let ctx = ctx();
        set_enabled(true);
        begin_frame();
        button(&ctx, "right", "Right", Rect::from_min_size(egui::pos2(400.0, 54.0), egui::vec2(40.0, 30.0)));
        button(&ctx, "left", "Left", Rect::from_min_size(egui::pos2(10.0, 56.0), egui::vec2(40.0, 30.0)));
        begin_modal("Dialog");
        button(&ctx, "ok", "OK", Rect::from_min_size(egui::pos2(200.0, 200.0), egui::vec2(40.0, 30.0)));
        let frame = take_frame();
        let ids: Vec<&str> = frame.items.iter().map(|item| item.id.as_str()).collect();
        assert_eq!(ids, ["left", "right", "ok"]);
        assert_eq!(frame.modal_title.as_deref(), Some("Dialog"));
        assert!(frame.items[0].inert);
        assert!(frame.items[1].inert);
        assert!(!frame.items[2].inert);
        set_enabled(false);
    }

    #[test]
    fn repeated_ids_keep_only_the_last_item() {
        let ctx = ctx();
        set_enabled(true);
        begin_frame();
        let rect = Rect::from_min_size(egui::pos2(10.0, 10.0), egui::vec2(40.0, 30.0));
        button(&ctx, "same", "First", rect);
        button(&ctx, "other", "Other", rect.translate(egui::vec2(50.0, 0.0)));
        button(&ctx, "same", "Last", rect);
        let frame = take_frame();
        let names: Vec<&str> = frame.items.iter().map(|item| item.name.as_str()).collect();
        assert_eq!(names, ["Last", "Other"]);
        set_enabled(false);
    }
}
