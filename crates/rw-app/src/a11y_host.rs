//! Host side of the accessibility mirror.
//!
//! Diffs the semantic items registered by the UI (`rw_theme::a11y`) against the last frame and
//! sends only changes to `web/a11y-mirror.js`. Also forwards announcements to the persistent
//! aria-live regions and turns mirror activations into pointer clicks on the egui canvas.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

use rw_theme::a11y::{Frame, Item};
use serde_json::{Value, json};

struct HostState {
    sent: HashMap<String, Item>,
    order: Vec<String>,
    modal: Option<String>,
    modal_depth: usize,
    defer_since: Option<f64>,
}

impl HostState {
    fn new() -> Self {
        Self {
            sent: HashMap::new(),
            order: Vec::new(),
            modal: None,
            modal_depth: 0,
            defer_since: None,
        }
    }
}

thread_local! {
    static REPAINT_CTX: RefCell<Option<egui::Context>> = const { RefCell::new(None) };
    static HOST: RefCell<HostState> = RefCell::new(HostState::new());
    static PENDING: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
    static PENDING_ESCAPE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Remember the egui context so mirror callbacks (activation, keys, Escape, sliders) can wake
/// the UI from JavaScript. Called by both the editor app and the add-on settings page.
pub fn set_repaint_ctx(ctx: egui::Context) {
    REPAINT_CTX.with(|slot| *slot.borrow_mut() = Some(ctx));
}

fn request_repaint() {
    REPAINT_CTX.with(|slot| {
        if let Some(ctx) = slot.borrow().as_ref() {
            ctx.request_repaint();
        }
    });
}

/// Drop all diff state (a fresh `RustWarpApp` after a UI restart resends everything).
pub fn reset() {
    HOST.with(|host| *host.borrow_mut() = HostState::new());
    PENDING.with(|pending| pending.borrow_mut().clear());
    PENDING_ESCAPE.with(|escape| escape.set(false));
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
        let rect = HOST.with(|host| {
            host.borrow()
                .sent
                .get(&id)
                .filter(|item| !item.disabled && !item.inert && item.role.is_interactive())
                .map(|item| item.rect)
        });
        let Some(rect) = rect else {
            continue;
        };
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
    let now = ctx.input(|input| input.time);
    // A dialog that autofocuses an egui text field (prompt, username, ...) needs DOM focus on
    // eframe's text agent even when the dialog was opened from a mirrored button, where eframe
    // otherwise thinks the app has no focus and never hands the keyboard to the text agent.
    let text_focus = ctx.text_edit_focused();
    let motion = ctx.input(|input| {
        input.is_scrolling()
            || input.pointer.any_down()
            || input.smooth_scroll_delta != egui::Vec2::ZERO
    });
    HOST.with(|host| {
        let mut host = host.borrow_mut();
        if motion && host.has_changes(&frame) {
            let since = *host.defer_since.get_or_insert(now);
            if now - since < 0.25 {
                ctx.request_repaint_after(std::time::Duration::from_millis(120));
                return;
            }
        }
        host.defer_since = None;
        host.apply(frame, text_focus);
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
        if self.modal != frame.modal_title
            || self.modal_depth != frame.modal_depth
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

    fn apply(&mut self, frame: Frame, text_focus: bool) {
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
        let focus = rw_theme::a11y::take_focus_request();
        if upsert.is_empty()
            && remove.is_empty()
            && !order_changed
            && !modal_changed
            && !depth_changed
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
        patch.insert("modalDepth".to_owned(), Value::from(frame.modal_depth as u64));
        patch.insert("textFocus".to_owned(), Value::Bool(text_focus));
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
