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
    Switch,
    Radio,
    Searchbox,
    Slider,
    Alert,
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
            Self::Switch => "switch",
            Self::Radio => "radio",
            Self::Searchbox => "searchbox",
            Self::Slider => "slider",
            Self::Alert => "alert",
            Self::TreeItem => "treeitem",
        }
    }

    pub fn is_interactive(self) -> bool {
        !matches!(self, Self::Heading | Self::Alert)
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
    pub tabbable: bool,
    /// True when the canvas widget itself currently has keyboard focus (text fields draw their
    /// native focus ring from the DOM mirror).
    pub focused: bool,
    /// True while a modal covers this item (the background is inert).
    pub inert: bool,
    /// Radio group key (radios with the same key move together with the arrow keys).
    pub group: Option<String>,
    /// Slider value range (`Role::Slider`).
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub now: Option<f64>,
    pub step: Option<f64>,
    /// Slider orientation: vertical when true (default horizontal).
    pub vertical: bool,
    /// `aria-posinset` for tree items.
    pub posinset: Option<u32>,
    /// `aria-setsize` for tree items.
    pub setsize: Option<u32>,
    /// Explicit DOM order for the block tree that follows the canvas controls; items without
    /// one keep the visual reading order.
    pub order: Option<u32>,
}

/// Items collected for one frame, in DOM (Tab) order.
pub struct Frame {
    pub items: Vec<Item>,
    pub modal_title: Option<String>,
    /// Number of modal layers drawn this frame (the topmost is `modal_title`).
    pub modal_depth: usize,
    /// Accessible name for the tree container that owns the `TreeItem`s, when one is registered.
    pub tree_label: Option<String>,
}

struct State {
    items: Vec<Item>,
    modal_start: Option<usize>,
    modal_title: Option<String>,
    modal_depth: usize,
    tree_label: Option<String>,
}

impl State {
    const fn new() -> Self {
        Self {
            items: Vec::new(),
            modal_start: None,
            modal_title: None,
            modal_depth: 0,
            tree_label: None,
        }
    }
}

thread_local! {
    static ENABLED: Cell<bool> = const { Cell::new(false) };
    static STATE: RefCell<State> = const { RefCell::new(State::new()) };
    static KEYS: RefCell<Vec<KeyAction>> = const { RefCell::new(Vec::new()) };
    static SLIDER_INPUTS: RefCell<Vec<(String, f64)>> = const { RefCell::new(Vec::new()) };
    static FOCUS_REQUEST: RefCell<Option<String>> = const { RefCell::new(None) };
}

/// A key pressed on a mirrored control that the canvas has to handle itself (grid arrows).
#[derive(Clone, Debug, PartialEq)]
pub struct KeyAction {
    pub id: String,
    pub key: &'static str,
    pub shift: bool,
    pub ctrl: bool,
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
        state.modal_depth = 0;
        state.tree_label = None;
    });
}

/// Start a modal layer. Items registered before this point become inert; calling it again for
/// a stacked modal moves the boundary so only the topmost modal stays active.
pub fn begin_modal(title: &str) {
    if !enabled() {
        return;
    }
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        state.modal_depth = state.modal_depth.saturating_add(1);
        state.modal_start = Some(state.items.len());
        state.modal_title = if title.is_empty() {
            None
        } else {
            Some(title.to_owned())
        };
    });
}

/// Name the `role="tree"` container that owns this frame's `TreeItem`s. The mirror keeps that
/// container only while at least one tree item is registered.
pub fn tree_label(label: &str) {
    if !enabled() {
        return;
    }
    STATE.with(|state| state.borrow_mut().tree_label = Some(label.to_owned()));
}

/// Take the frame's items sorted into visual reading order.
pub fn take_frame() -> Frame {
    if !enabled() {
        return Frame {
            items: Vec::new(),
            modal_title: None,
            modal_depth: 0,
            tree_label: None,
        };
    }
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        let modal_start = state.modal_start.take();
        let modal_title = state.modal_title.take();
        let modal_depth = state.modal_depth;
        let requested_tree_label = state.tree_label.take();
        let mut items = std::mem::take(&mut state.items);
        if items.is_empty() {
            return Frame {
                items,
                modal_title,
                modal_depth,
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
        fix_radio_tab_stops(&mut items);
        let tree_label = requested_tree_label
            .filter(|_| items.iter().any(|item| item.role == Role::TreeItem));
        Frame {
            items,
            modal_title,
            modal_depth,
            tree_label,
        }
    })
}

/// Radio groups form one Tab stop: the checked radio when there is one, otherwise the first
/// enabled radio of the group (so a group whose selection is temporarily empty stays reachable).
fn fix_radio_tab_stops(items: &mut [Item]) {
    let mut groups_with_checked: std::collections::HashSet<String> = std::collections::HashSet::new();
    for item in items.iter() {
        if item.role == Role::Radio && !item.disabled && item.checked == Some(true) {
            groups_with_checked.insert(item.group.clone().unwrap_or_default());
        }
    }
    let mut seen_groups = std::collections::HashSet::new();
    for item in items.iter_mut() {
        if item.role != Role::Radio {
            continue;
        }
        if item.disabled {
            item.tabbable = false;
            continue;
        }
        let group = item.group.as_deref().unwrap_or("");
        if groups_with_checked.contains(group) {
            item.tabbable = item.checked == Some(true);
        } else {
            item.tabbable = seen_groups.insert(group.to_owned());
        }
    }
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
        tabbable: role.is_interactive(),
        focused: false,
        inert: false,
        group: None,
        min: None,
        max: None,
        now: None,
        step: None,
        vertical: false,
        posinset: None,
        setsize: None,
        order: None,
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

/// Register a push button that may currently be disabled (`aria-disabled`).
pub fn button_with_disabled(
    ctx: &egui::Context,
    id: &str,
    name: &str,
    rect: Rect,
    disabled: bool,
) {
    if !active(ctx, rect) {
        return;
    }
    let mut item = base(Role::Button, id, name, rect);
    item.disabled = disabled;
    push(item);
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

/// Register a checkbox that may be disabled.
pub fn checkbox_disabled(
    ctx: &egui::Context,
    id: &str,
    name: &str,
    rect: Rect,
    checked: bool,
    disabled: bool,
) {
    if !active(ctx, rect) {
        return;
    }
    let mut item = base(Role::Checkbox, id, name, rect);
    item.checked = Some(checked);
    item.disabled = disabled;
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

/// Register an alert / status message (not focusable; a newly inserted `role=alert` node is
/// announced by assistive technology).
pub fn alert(ctx: &egui::Context, id: &str, name: &str, rect: Rect) {
    if !active(ctx, rect) {
        return;
    }
    push(base(Role::Alert, id, name, rect));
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
/// the block workspace mirrors only the visible blocks plus a window around the current one, and
/// a block in that window may sit just outside the viewport. `order` fixes its DOM position so the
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
    if !enabled() || !rect.is_finite() || rect.width() <= 0.0 || rect.height() <= 0.0 {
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

/// Register a switch (`role=switch`, `aria-checked`).
pub fn switch(ctx: &egui::Context, id: &str, name: &str, rect: Rect, checked: bool) {
    if !active(ctx, rect) {
        return;
    }
    let mut item = base(Role::Switch, id, name, rect);
    item.checked = Some(checked);
    push(item);
}

/// Register a radio option. Radios sharing `group` form one Tab stop and arrow with the
/// arrow keys; only the checked radio is tabbable, like a native radio group.
pub fn radio(
    ctx: &egui::Context,
    id: &str,
    name: &str,
    group: &str,
    rect: Rect,
    checked: bool,
    disabled: bool,
) {
    if !active(ctx, rect) {
        return;
    }
    let mut item = base(Role::Radio, id, name, rect);
    item.checked = Some(checked);
    item.disabled = disabled;
    item.group = Some(group.to_owned());
    item.tabbable = checked && !disabled;
    push(item);
}

/// Register a slider. Keyboard changes arrive through [`take_slider_value`].
pub fn slider(
    ctx: &egui::Context,
    id: &str,
    name: &str,
    rect: Rect,
    min: f64,
    max: f64,
    now: f64,
    step: f64,
    vertical: bool,
) {
    if !active(ctx, rect) {
        return;
    }
    let mut item = base(Role::Slider, id, name, rect);
    item.min = Some(min);
    item.max = Some(max);
    item.now = Some(now);
    item.step = Some(step.max(f64::MIN_POSITIVE));
    item.vertical = vertical;
    push(item);
}

/// Register a search field.
pub fn searchbox(ctx: &egui::Context, id: &str, name: &str, value: &str, rect: Rect, focused: bool) {
    if !active(ctx, rect) {
        return;
    }
    let mut item = base(Role::Searchbox, id, name, rect);
    item.value = Some(value.to_owned());
    item.focused = focused;
    push(item);
}

/// Queue a key pressed on a mirrored control (grid navigation).
pub fn push_key(id: &str, key: &'static str, shift: bool, ctrl: bool) {
    if !enabled() {
        return;
    }
    KEYS.with(|keys| {
        keys.borrow_mut().push(KeyAction {
            id: id.to_owned(),
            key,
            shift,
            ctrl,
        })
    });
}

/// Take the keys queued since the last frame.
pub fn drain_keys() -> Vec<KeyAction> {
    if !enabled() {
        return Vec::new();
    }
    KEYS.with(|keys| std::mem::take(&mut *keys.borrow_mut()))
}

/// Take the queued key actions whose id starts with any of `prefixes`, leaving the rest for
/// other consumers (the block tree takes its own `script.` / `block.` keys this way).
pub fn take_keys_for(prefixes: &[&str]) -> Vec<KeyAction> {
    if !enabled() {
        return Vec::new();
    }
    KEYS.with(|keys| {
        let mut keys = keys.borrow_mut();
        let mut taken = Vec::new();
        keys.retain(|action| {
            if prefixes.iter().any(|prefix| action.id.starts_with(prefix)) {
                taken.push(action.clone());
                false
            } else {
                true
            }
        });
        taken
    })
}

/// Queue a slider value chosen with the keyboard on the mirrored slider.
pub fn push_slider_value(id: &str, value: f64) {
    if !enabled() || !value.is_finite() {
        return;
    }
    SLIDER_INPUTS.with(|inputs| inputs.borrow_mut().push((id.to_owned(), value)));
}

/// Take the last keyboard-chosen value for `id` since the last frame, dropping every queued
/// value for that id (holding an arrow key queues several steps per frame; the newest wins).
pub fn take_slider_value(id: &str) -> Option<f64> {
    if !enabled() {
        return None;
    }
    SLIDER_INPUTS.with(|inputs| {
        let mut inputs = inputs.borrow_mut();
        let mut value = None;
        inputs.retain(|(item, queued)| {
            if item == id {
                value = Some(*queued);
                false
            } else {
                true
            }
        });
        value
    })
}

/// Drop slider values nobody consumed this frame so they cannot apply to a later modal.
pub fn clear_slider_values() {
    if !enabled() {
        return;
    }
    SLIDER_INPUTS.with(|inputs| inputs.borrow_mut().clear());
}

/// Ask the DOM mirror to focus `id` after the next patch.
pub fn request_focus(id: &str) {
    if !enabled() {
        return;
    }
    FOCUS_REQUEST.with(|request| *request.borrow_mut() = Some(id.to_owned()));
}

/// Take the pending focus request for the host patch.
pub fn take_focus_request() -> Option<String> {
    if !enabled() {
        return None;
    }
    FOCUS_REQUEST.with(|request| request.borrow_mut().take())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx() -> egui::Context {
        egui::Context::default()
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

    #[test]
    fn stacked_modals_report_depth_and_keep_only_the_top_layer_active() {
        let ctx = ctx();
        set_enabled(true);
        begin_frame();
        let rect = Rect::from_min_size(egui::pos2(10.0, 10.0), egui::vec2(40.0, 30.0));
        button(&ctx, "page", "Page", rect);
        begin_modal("Library");
        button(&ctx, "library", "Library card", rect);
        begin_modal("Confirm");
        button(&ctx, "confirm", "OK", rect);
        let frame = take_frame();
        assert_eq!(frame.modal_depth, 2);
        assert_eq!(frame.modal_title.as_deref(), Some("Confirm"));
        let page = frame.items.iter().find(|item| item.id == "page").unwrap();
        let library = frame.items.iter().find(|item| item.id == "library").unwrap();
        let confirm = frame.items.iter().find(|item| item.id == "confirm").unwrap();
        assert!(page.inert);
        assert!(library.inert);
        assert!(!confirm.inert);
        // A frame with no modal reports depth zero again.
        begin_frame();
        let frame = take_frame();
        assert_eq!(frame.modal_depth, 0);
        assert_eq!(frame.modal_title, None);
        set_enabled(false);
    }

    #[test]
    fn switch_radio_slider_searchbox_and_alert_register_their_roles_and_states() {
        let ctx = ctx();
        set_enabled(true);
        begin_frame();
        let rect = |y: f32| Rect::from_min_size(egui::pos2(10.0, y), egui::vec2(80.0, 24.0));
        switch(&ctx, "sw", "Turbo mode", rect(10.0), true);
        radio(&ctx, "r1", "A", "group", rect(40.0), false, false);
        radio(&ctx, "r2", "B", "group", rect(70.0), true, false);
        slider(&ctx, "sl", "Volume", rect(100.0), 0.0, 100.0, 42.0, 2.0, true);
        searchbox(&ctx, "q", "Search", "cat", rect(130.0), true);
        alert(&ctx, "al", "Saved", rect(160.0));
        let frame = take_frame();
        let find = |id: &str| frame.items.iter().find(|item| item.id == id).unwrap();
        let sw = find("sw");
        assert_eq!(sw.role, Role::Switch);
        assert_eq!(sw.checked, Some(true));
        assert!(sw.tabbable);
        assert_eq!(find("r1").role, Role::Radio);
        assert_eq!(find("r1").checked, Some(false));
        assert_eq!(find("r1").group.as_deref(), Some("group"));
        assert!(!find("r1").tabbable, "only the checked radio is a Tab stop");
        assert!(find("r2").tabbable);
        let sl = find("sl");
        assert_eq!(sl.role, Role::Slider);
        assert_eq!(sl.min, Some(0.0));
        assert_eq!(sl.max, Some(100.0));
        assert_eq!(sl.now, Some(42.0));
        assert!(sl.vertical);
        let q = find("q");
        assert_eq!(q.role, Role::Searchbox);
        assert_eq!(q.value.as_deref(), Some("cat"));
        let al = find("al");
        assert_eq!(al.role, Role::Alert);
        assert!(!al.tabbable);
        assert!(!al.role.is_interactive());
        set_enabled(false);
    }

    #[test]
    fn keyboard_requests_queue_only_while_the_mirror_is_enabled() {
        let ctx = ctx();
        set_enabled(false);
        request_focus("x");
        push_slider_value("x", 1.0);
        push_key("x", "ArrowRight", false, false);
        assert_eq!(take_focus_request(), None);
        assert_eq!(take_slider_value("x"), None);
        assert!(drain_keys().is_empty());

        set_enabled(true);
        request_focus("library.cell.4");
        assert_eq!(take_focus_request().as_deref(), Some("library.cell.4"));
        assert_eq!(take_focus_request(), None);
        push_slider_value("hue", 120.0);
        push_slider_value("hue", 130.0);
        push_slider_value("other", 7.0);
        assert_eq!(take_slider_value("hue"), Some(130.0), "the newest value wins");
        assert_eq!(take_slider_value("hue"), None, "older queued values are dropped");
        assert_eq!(take_slider_value("other"), Some(7.0), "other sliders are untouched");
        push_slider_value("hue", 1.0);
        push_slider_value("hue", 2.0);
        clear_slider_values();
        assert_eq!(take_slider_value("hue"), None);
        push_key("library.cell.0", "ArrowDown", true, false);
        let keys = drain_keys();
        assert_eq!(keys.len(), 1);
        assert_eq!(keys[0].id, "library.cell.0");
        assert_eq!(keys[0].key, "ArrowDown");
        assert!(keys[0].shift);
        assert!(!keys[0].ctrl);
        btn_disabled_role_check(&ctx);
        set_enabled(false);
    }

    fn btn_disabled_role_check(ctx: &egui::Context) {
        begin_frame();
        let rect = Rect::from_min_size(egui::pos2(10.0, 10.0), egui::vec2(40.0, 30.0));
        button_with_disabled(ctx, "off", "Off", rect, true);
        checkbox_disabled(ctx, "cb", "Option", rect, false, true);
        let frame = take_frame();
        assert_eq!(frame.items.len(), 2);
        let button = frame.items.iter().find(|item| item.id == "off").unwrap();
        assert!(button.disabled);
        assert!(button.checked.is_none());
        assert!(button.pressed.is_none());
        let checkbox = frame.items.iter().find(|item| item.id == "cb").unwrap();
        assert!(checkbox.disabled);
        assert_eq!(checkbox.checked, Some(false));
    }

    #[test]
    fn radio_group_without_a_checked_option_uses_the_first_enabled_radio_as_its_tab_stop() {
        let ctx = ctx();
        set_enabled(true);
        begin_frame();
        let rect = Rect::from_min_size(egui::pos2(10.0, 10.0), egui::vec2(80.0, 24.0));
        radio(&ctx, "a", "A", "empty", rect, false, true);
        radio(&ctx, "b", "B", "empty", rect, false, false);
        radio(&ctx, "c", "C", "empty", rect, false, false);
        radio(&ctx, "x", "X", "chosen", rect, false, false);
        radio(&ctx, "y", "Y", "chosen", rect, true, false);
        let frame = take_frame();
        let find = |id: &str| frame.items.iter().find(|item| item.id == id).unwrap();
        assert!(!find("a").tabbable, "disabled radios are never Tab stops");
        assert!(find("b").tabbable, "first enabled radio is the fallback Tab stop");
        assert!(!find("c").tabbable);
        assert!(!find("x").tabbable);
        assert!(find("y").tabbable, "a checked radio keeps the group's Tab stop");

        // Only a disabled radio checked: the group still falls back to its first enabled radio.
        begin_frame();
        radio(&ctx, "p", "P", "mostly-off", rect, true, true);
        radio(&ctx, "q", "Q", "mostly-off", rect, false, false);
        radio(&ctx, "r", "R", "mostly-off", rect, false, false);
        let frame = take_frame();
        assert!(frame.items.iter().find(|item| item.id == "q").unwrap().tabbable);
        assert!(!frame.items.iter().find(|item| item.id == "r").unwrap().tabbable);
        set_enabled(false);
    }

    #[test]
    fn tree_items_follow_explicit_order_tree_label_and_key_queue() {
        let ctx = ctx();
        let small = Rect::from_min_size(egui::pos2(10.0, 10.0), egui::vec2(40.0, 30.0));
        let far = Rect::from_min_size(egui::pos2(900.0, 900.0), egui::vec2(40.0, 30.0));
        set_enabled(true);
        begin_frame();
        button(&ctx, "late", "Late", small);
        treeitem(&ctx, "script.a", "A", small, 1, 1, 2, Some(true), false, true, 0);
        treeitem(&ctx, "block.b", "B", far, 2, 1, 1, None, true, false, 1);
        tree_label("Blocks");
        request_focus("block.b");
        push_key("block.b", "next", false, false);
        push_key("library.cell.0", "ArrowDown", false, false);
        let frame = take_frame();
        assert_eq!(frame.tree_label.as_deref(), Some("Blocks"));
        let ids: Vec<&str> = frame.items.iter().map(|item| item.id.as_str()).collect();
        assert_eq!(ids, ["late", "script.a", "block.b"]);
        assert_eq!(take_focus_request().as_deref(), Some("block.b"));
        assert_eq!(take_focus_request(), None);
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
        let tree_keys = take_keys_for(&["script.", "block."]);
        assert_eq!(tree_keys.len(), 1);
        assert_eq!(tree_keys[0].id, "block.b");
        assert_eq!(tree_keys[0].key, "next");
        let rest = drain_keys();
        assert_eq!(rest.len(), 1);
        assert_eq!(rest[0].id, "library.cell.0");

        // A tree label without tree items is dropped.
        begin_frame();
        button(&ctx, "only", "Only", small);
        tree_label("Blocks");
        let frame = take_frame();
        assert_eq!(frame.tree_label, None);
        set_enabled(false);
    }
}
