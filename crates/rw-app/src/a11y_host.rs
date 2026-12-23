//! Host side of the accessibility mirror.
//!
//! Diffs the semantic items registered by the UI (`rw_theme::a11y`) against the last frame and
//! sends only changes to `web/a11y-mirror.js`. Also forwards announcements to the persistent
//! aria-live regions and turns mirror activations into pointer clicks on the egui canvas.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

use rw_theme::a11y::{Frame, Item, Role};
use serde_json::{Value, json};

/// Keyboard / focus messages sent by the block tree items in the DOM mirror.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TreeEvent {
    Key { id: String, key: String },
    Focus(String),
    Activate(String),
}

struct HostState {
    sent: HashMap<String, Item>,
    order: Vec<String>,
    modal: Option<String>,
    tree_label: Option<String>,
}

impl HostState {
    fn new() -> Self {
        Self {
            sent: HashMap::new(),
            order: Vec::new(),
            modal: None,
            tree_label: None,
        }
    }
}

thread_local! {
    static HOST: RefCell<HostState> = RefCell::new(HostState::new());
    static PENDING: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
    static TREE_PENDING: RefCell<Vec<TreeEvent>> = const { RefCell::new(Vec::new()) };
}

/// Drop all diff state (a fresh `RustWarpApp` after a UI restart resends everything).
pub fn reset() {
    HOST.with(|host| *host.borrow_mut() = HostState::new());
    PENDING.with(|pending| pending.borrow_mut().clear());
    TREE_PENDING.with(|pending| pending.borrow_mut().clear());
}

fn queue_tree_event(event: TreeEvent) {
    if !rw_theme::a11y::enabled() {
        return;
    }
    TREE_PENDING.with(|pending| pending.borrow_mut().push(event));
}

/// Take the block tree events queued since the last frame, in arrival order.
pub fn take_tree_events() -> Vec<TreeEvent> {
    if !rw_theme::a11y::enabled() {
        return Vec::new();
    }
    TREE_PENDING.with(|pending| std::mem::take(&mut *pending.borrow_mut()))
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
            queue_tree_event(TreeEvent::Activate(id));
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
    let motion = ctx.input(|input| {
        input.is_scrolling()
            || input.pointer.any_down()
            || input.smooth_scroll_delta != egui::Vec2::ZERO
            || input.zoom_delta() != 1.0
    });
    HOST.with(|host| {
        let mut host = host.borrow_mut();
        // Keep the DOM mirror still for the whole scroll / drag / zoom gesture and send one patch
        // when it stops. Keyboard moves carry a focus request and must not wait.
        if motion && frame.focus.is_none() && host.has_changes(&frame) {
            ctx.request_repaint_after(std::time::Duration::from_millis(80));
            return;
        }
        host.apply(frame);
    });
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
    fn has_changes(&self, frame: &Frame) -> bool {
        if frame.focus.is_some()
            || self.tree_label != frame.tree_label
            || self.modal != frame.modal_title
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

    fn apply(&mut self, frame: Frame) {
        let Frame {
            items,
            modal_title,
            focus,
            tree_label,
        } = frame;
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
        let modal_changed = self.modal != modal_title;
        let tree_changed = self.tree_label != tree_label;
        if upsert.is_empty()
            && remove.is_empty()
            && !order_changed
            && !modal_changed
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
            match &modal_title {
                Some(title) => Value::String(title.clone()),
                None => Value::Null,
            },
        );
        if tree_changed {
            patch.insert(
                "tree".to_owned(),
                match &tree_label {
                    Some(label) => Value::String(label.clone()),
                    None => Value::Null,
                },
            );
        }
        if let Some(id) = &focus {
            patch.insert("focus".to_owned(), Value::String(id.clone()));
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
        self.modal = modal_title;
        self.tree_label = tree_label;
    }
}

/// Activated from the DOM mirror (`web/a11y-mirror.js`) on click / Enter / Space.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen]
pub fn a11y_activate(id: String) {
    queue_activation(id);
    crate::web_assets::request_repaint();
}

/// Navigation, edit, and delete keys pressed on a block tree item.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen]
pub fn a11y_tree_key(id: String, key: String) {
    queue_tree_event(TreeEvent::Key { id, key });
    crate::web_assets::request_repaint();
}

/// The DOM mirror moved keyboard focus onto a block tree item.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen]
pub fn a11y_tree_focus(id: String) {
    queue_tree_event(TreeEvent::Focus(id));
    crate::web_assets::request_repaint();
}
