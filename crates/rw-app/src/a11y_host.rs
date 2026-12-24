//! Host side of the accessibility mirror.
//!
//! Diffs the semantic items registered by the UI (`rw_theme::a11y`) against the last frame and
//! sends only changes to `web/a11y-mirror.js`. Also forwards announcements to the persistent
//! aria-live regions and turns mirror activations into pointer clicks on the egui canvas.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

use rw_theme::a11y::{Frame, Item, Role};
use serde_json::{Value, json};

struct HostState {
    sent: HashMap<String, Item>,
    order: Vec<String>,
    modal: Option<String>,
    modal_depth: usize,
    text_focus: bool,
    tree_label: Option<String>,
}

impl HostState {
    fn new() -> Self {
        Self {
            sent: HashMap::new(),
            order: Vec::new(),
            modal: None,
            modal_depth: 0,
            text_focus: false,
            tree_label: None,
        }
    }
}

thread_local! {
    static HOST: RefCell<HostState> = RefCell::new(HostState::new());
    static PENDING: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
    static PENDING_ESCAPE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Remember the egui context so mirror callbacks (activation, keys, Escape, sliders) can wake
/// the UI from JavaScript. Called by both the editor app and the add-on settings page. Shares
/// `web_assets`' single repaint context.
pub fn set_repaint_ctx(ctx: egui::Context) {
    crate::repaint::set_repaint_ctx(ctx);
}

fn request_repaint() {
    crate::repaint::request_repaint();
}

/// Drop all diff state (a fresh `RustWarpApp` after a UI restart resends everything).
pub fn reset() {
    HOST.with(|host| *host.borrow_mut() = HostState::new());
    PENDING.with(|pending| pending.borrow_mut().clear());
    PENDING_ESCAPE.with(|escape| escape.set(false));
    let _ = rw_theme::a11y::take_focus_request();
    rw_theme::a11y::drain_keys();
    rw_theme::a11y::clear_slider_values();
}

/// Whether the page installed the DOM mirror.
#[cfg(target_arch = "wasm32")]
pub fn available() -> bool {
    use wasm_bindgen::JsCast as _;
    let Some(window) = web_sys::window() else {
        return false;
    };
    js_sys::Reflect::get(
        &window,
        &wasm_bindgen::JsValue::from_str("__rustwarpA11ySync"),
    )
    .ok()
    .and_then(|value| value.dyn_into::<js_sys::Function>().ok())
    .is_some()
}

#[cfg(not(target_arch = "wasm32"))]
pub fn available() -> bool {
    false
}

/// Queue an activation coming from the DOM mirror; consumed by `inject_pending` on the next
/// frame.
#[cfg(target_arch = "wasm32")]
pub fn queue_activation(id: String) {
    if !rw_theme::a11y::enabled() {
        return;
    }
    PENDING.with(|pending| pending.borrow_mut().push(id));
}

/// Turn queued mirror activations into pointer clicks on the last known item rects.
pub fn inject_pending(input: &mut egui::RawInput) {
    if !rw_theme::a11y::enabled() {
        return;
    }
    let ids = PENDING.with(|pending| std::mem::take(&mut *pending.borrow_mut()));
    if PENDING_ESCAPE.with(|escape| escape.replace(false)) {
        for pressed in [true, false] {
            input.events.push(egui::Event::Key {
                key: egui::Key::Escape,
                physical_key: None,
                pressed,
                repeat: false,
                modifiers: egui::Modifiers::NONE,
            });
        }
    }
    if ids.is_empty() {
        return;
    }
    for id in ids {
        let found = HOST.with(|host| {
            host.borrow()
                .sent
                .get(&id)
                .filter(|item| !item.disabled && !item.inert && item.role.is_interactive())
                .map(|item| (item.rect, item.role))
        });
        let Some((rect, role)) = found else {
            continue;
        };
        if role == Role::TreeItem {
            // Blocks activate through the editor's own click handler, not by clicking the middle
            // of the block (which may be an input field).
            rw_theme::a11y::push_key(&id, "activate", false, false);
            continue;
        }
        let pos = rect.center();
        if !pos.x.is_finite() || !pos.y.is_finite() {
            continue;
        }
        input.events.push(egui::Event::PointerMoved(pos));
        input.events.push(egui::Event::PointerButton {
            pos,
            button: egui::PointerButton::Primary,
            pressed: true,
            modifiers: egui::Modifiers::NONE,
        });
        input.events.push(egui::Event::PointerButton {
            pos,
            button: egui::PointerButton::Primary,
            pressed: false,
            modifiers: egui::Modifiers::NONE,
        });
    }
}

/// Announce text through the page's persistent live regions. No-op without the mirror.
pub fn announce(text: &str, assertive: bool) {
    #[cfg(target_arch = "wasm32")]
    {
        use wasm_bindgen::JsCast as _;
        let Some(window) = web_sys::window() else {
            return;
        };
        let Ok(callback) = js_sys::Reflect::get(
            &window,
            &wasm_bindgen::JsValue::from_str("__rustwarpA11yAnnounce"),
        ) else {
            return;
        };
        let Some(callback) = callback.dyn_ref::<js_sys::Function>() else {
            return;
        };
        let _ = callback.call2(
            &window,
            &wasm_bindgen::JsValue::from_str(text),
            &wasm_bindgen::JsValue::from_bool(assertive),
        );
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = (text, assertive);
    }
}

/// Called once at the end of every UI frame.
pub fn sync_frame(ctx: &egui::Context) {
    if !rw_theme::a11y::enabled() {
        return;
    }
    let frame = rw_theme::a11y::take_frame();
    // A dialog that autofocuses an egui text field (prompt, username, ...) needs DOM focus on
    // eframe's text agent even when the dialog was opened from a mirrored button, where eframe
    // otherwise thinks the app has no focus and never hands the keyboard to the text agent.
    let text_focus = ctx.text_edit_focused();
    let focus = rw_theme::a11y::take_focus_request();
    let motion = ctx.input(|input| {
        input.is_scrolling()
            || input.pointer.any_down()
            || input.smooth_scroll_delta != egui::Vec2::ZERO
            || input.zoom_delta() != 1.0
    });
    HOST.with(|host| {
        let mut host = host.borrow_mut();
        // Modal open/close, text focus, focus requests, alerts and the tree label are sent at
        // once even during a gesture. Everything else waits until scroll / drag / zoom stops and
        // is then sent once (no intermediate 250 ms patches).
        let immediate = focus.is_some() || host.has_immediate_changes(&frame, text_focus);
        if motion && !immediate && host.has_changes(&frame) {
            ctx.request_repaint_after(std::time::Duration::from_millis(80));
            return;
        }
        host.apply(frame, text_focus, focus);
    });
    // Inputs nobody consumed this frame must not apply to a later modal.
    rw_theme::a11y::drain_keys();
    rw_theme::a11y::clear_slider_values();
}

fn wire_item(item: &Item) -> Value {
    let mut value = json!({
        "id": item.id,
        "role": item.role.as_str(),
        "name": item.name,
        "rect": [
            item.rect.min.x,
            item.rect.min.y,
            item.rect.width(),
            item.rect.height(),
        ],
        "tabbable": item.tabbable,
        "inert": item.inert,
    });
    let Some(map) = value.as_object_mut() else {
        return value;
    };
    if item.disabled {
        map.insert("disabled".to_owned(), Value::Bool(true));
    }
    if let Some(text) = &item.value {
        map.insert("value".to_owned(), Value::String(text.clone()));
    }
    if let Some(href) = &item.href {
        map.insert("href".to_owned(), Value::String(href.clone()));
    }
    if let Some(selected) = item.selected {
        map.insert("selected".to_owned(), Value::Bool(selected));
    }
    if let Some(checked) = item.checked {
        map.insert("checked".to_owned(), Value::Bool(checked));
    }
    if let Some(pressed) = item.pressed {
        map.insert("pressed".to_owned(), Value::Bool(pressed));
    }
    if let Some(expanded) = item.expanded {
        map.insert("expanded".to_owned(), Value::Bool(expanded));
    }
    if let Some(level) = item.level {
        map.insert("level".to_owned(), Value::from(level));
    }
    if let Some(group) = &item.group {
        map.insert("group".to_owned(), Value::String(group.clone()));
    }
    if let Some(min) = item.min {
        map.insert("min".to_owned(), Value::from(min));
    }
    if let Some(max) = item.max {
        map.insert("max".to_owned(), Value::from(max));
    }
    if let Some(now) = item.now {
        map.insert("now".to_owned(), Value::from(now));
    }
    if let Some(step) = item.step {
        map.insert("step".to_owned(), Value::from(step));
    }
    if item.vertical {
        map.insert("vertical".to_owned(), Value::Bool(true));
    }
    if let Some(posinset) = item.posinset {
        map.insert("posinset".to_owned(), Value::from(posinset));
    }
    if let Some(setsize) = item.setsize {
        map.insert("setsize".to_owned(), Value::from(setsize));
    }
    if item.focused {
        map.insert("focused".to_owned(), Value::Bool(true));
    }
    value
}

#[cfg(target_arch = "wasm32")]
fn js_sync(json: &str) {
    use wasm_bindgen::JsCast as _;
    let Some(window) = web_sys::window() else {
        return;
    };
    let Ok(callback) = js_sys::Reflect::get(
        &window,
        &wasm_bindgen::JsValue::from_str("__rustwarpA11ySync"),
    ) else {
        return;
    };
    let Some(callback) = callback.dyn_ref::<js_sys::Function>() else {
        return;
    };
    let _ = callback.call1(&window, &wasm_bindgen::JsValue::from_str(json));
}

#[cfg(not(target_arch = "wasm32"))]
fn js_sync(_json: &str) {}

impl HostState {
    fn has_immediate_changes(&self, frame: &Frame, text_focus: bool) -> bool {
        if self.modal != frame.modal_title
            || self.modal_depth != frame.modal_depth
            || self.text_focus != text_focus
            || self.tree_label != frame.tree_label
        {
            return true;
        }
        let current_alerts = frame
            .items
            .iter()
            .filter(|item| item.role == Role::Alert)
            .count();
        let sent_alerts = self
            .sent
            .values()
            .filter(|item| item.role == Role::Alert)
            .count();
        if current_alerts != sent_alerts {
            return true;
        }
        frame
            .items
            .iter()
            .any(|item| item.role == Role::Alert && self.sent.get(&item.id) != Some(item))
    }

    fn has_changes(&self, frame: &Frame) -> bool {
        if self.modal != frame.modal_title
            || self.modal_depth != frame.modal_depth
            || self.tree_label != frame.tree_label
            || self.order.len() != frame.items.len()
            || self.sent.len() != frame.items.len()
        {
            return true;
        }
        for (index, item) in frame.items.iter().enumerate() {
            if self.order.get(index).map(String::as_str) != Some(item.id.as_str()) {
                return true;
            }
            match self.sent.get(&item.id) {
                Some(previous) if previous == item => {}
                _ => return true,
            }
        }
        false
    }

    fn apply(&mut self, frame: Frame, text_focus: bool, focus: Option<String>) {
        let items = frame.items;
        let mut upsert: Vec<Item> = Vec::new();
        let mut missing = false;
        for item in &items {
            match self.sent.get(&item.id) {
                Some(previous) if previous == item => {}
                Some(_) => upsert.push(item.clone()),
                None => {
                    missing = true;
                    upsert.push(item.clone());
                }
            }
        }
        let mut remove: Vec<String> = Vec::new();
        if missing || items.len() < self.sent.len() {
            let current: HashSet<&str> = items.iter().map(|item| item.id.as_str()).collect();
            for id in self.sent.keys() {
                if !current.contains(id.as_str()) {
                    remove.push(id.clone());
                }
            }
        }
        let order_changed = self.order.len() != items.len()
            || self
                .order
                .iter()
                .zip(items.iter())
                .any(|(id, item)| id != &item.id);
        let modal_changed = self.modal != frame.modal_title;
        let depth_changed = self.modal_depth != frame.modal_depth;
        let focus_changed = self.text_focus != text_focus;
        let tree_changed = self.tree_label != frame.tree_label;
        if upsert.is_empty()
            && remove.is_empty()
            && !order_changed
            && !modal_changed
            && !depth_changed
            && !focus_changed
            && !tree_changed
            && focus.is_none()
        {
            return;
        }

        let mut patch = serde_json::Map::new();
        patch.insert(
            "upsert".to_owned(),
            Value::Array(upsert.iter().map(wire_item).collect()),
        );
        patch.insert(
            "remove".to_owned(),
            Value::Array(remove.iter().cloned().map(Value::String).collect()),
        );
        if order_changed {
            patch.insert(
                "order".to_owned(),
                Value::Array(
                    items
                        .iter()
                        .map(|item| Value::String(item.id.clone()))
                        .collect(),
                ),
            );
        }
        patch.insert(
            "modal".to_owned(),
            match &frame.modal_title {
                Some(title) => Value::String(title.clone()),
                None => Value::Null,
            },
        );
        patch.insert(
            "modalDepth".to_owned(),
            Value::from(frame.modal_depth as u64),
        );
        patch.insert("textFocus".to_owned(), Value::Bool(text_focus));
        patch.insert(
            "tree".to_owned(),
            match &frame.tree_label {
                Some(label) => Value::String(label.clone()),
                None => Value::Null,
            },
        );
        if let Some(focus) = focus {
            patch.insert("focus".to_owned(), Value::String(focus));
        }
        let json = Value::Object(patch).to_string();
        js_sync(&json);

        for item in upsert {
            self.sent.insert(item.id.clone(), item);
        }
        for id in remove {
            self.sent.remove(&id);
        }
        if order_changed {
            self.order = items.iter().map(|item| item.id.clone()).collect();
        }
        self.modal = frame.modal_title;
        self.modal_depth = frame.modal_depth;
        self.text_focus = text_focus;
        self.tree_label = frame.tree_label;
    }
}

/// Activated from the DOM mirror (`web/a11y-mirror.js`) on click / Enter / Space.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen]
pub fn a11y_activate(id: String) {
    queue_activation(id);
    request_repaint();
}

/// Called from the DOM mirror when a control moved with the arrow keys (grid navigation).
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen]
pub fn a11y_key(id: String, key: String, shift: bool, ctrl: bool) {
    let key: &'static str = match key.as_str() {
        "ArrowLeft" => "ArrowLeft",
        "ArrowRight" => "ArrowRight",
        "ArrowUp" => "ArrowUp",
        "ArrowDown" => "ArrowDown",
        "Home" => "Home",
        "End" => "End",
        "PageUp" => "PageUp",
        "PageDown" => "PageDown",
        _ => return,
    };
    rw_theme::a11y::push_key(&id, key, shift, ctrl);
    request_repaint();
}

/// Called from the DOM mirror when a slider was changed with the keyboard.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen]
pub fn a11y_slider(id: String, value: f64) {
    rw_theme::a11y::push_slider_value(&id, value);
    request_repaint();
}

/// Called from the DOM mirror when Escape was pressed on a focused mirror control.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen]
pub fn a11y_dismiss() {
    if !rw_theme::a11y::enabled() {
        return;
    }
    PENDING_ESCAPE.with(|escape| escape.set(true));
    request_repaint();
}

/// Navigation, edit, delete, shortcut, focus and activation actions from a block tree item.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen]
pub fn a11y_tree_key(id: String, key: String) {
    let action: &'static str = match key.as_str() {
        "next" => "next",
        "prev" => "prev",
        "parent" => "parent",
        "child" => "child",
        "first" => "first",
        "last" => "last",
        "edit" => "edit",
        "delete" => "delete",
        "shortcut" => "shortcut",
        _ => return,
    };
    rw_theme::a11y::push_key(&id, action, false, false);
    request_repaint();
}

/// The DOM mirror moved keyboard focus onto a block tree item.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen]
pub fn a11y_tree_focus(id: String) {
    rw_theme::a11y::push_key(&id, "focus", false, false);
    request_repaint();
}
