//! Calls into `window.fastwarpPackager` and receives `packager_event` calls.

use std::cell::{Cell, RefCell};

thread_local! {
    static EVENTS: RefCell<Vec<String>> = RefCell::new(Vec::new());
    static REPAINT: RefCell<Option<egui::Context>> = RefCell::new(None);
    static RECEIVED: Cell<u64> = const { Cell::new(0) };
    static DRAINED: Cell<u64> = const { Cell::new(0) };
}

pub fn debug_counters() -> String {
    format!(
        "received={} drained={} queued={}",
        RECEIVED.with(Cell::get),
        DRAINED.with(Cell::get),
        EVENTS.with(|events| events.borrow().len())
    )
}

pub fn set_repaint_ctx(ctx: egui::Context) {
    REPAINT.with(|slot| *slot.borrow_mut() = Some(ctx));
}

fn repaint() {
    crate::request_repaint();
    REPAINT.with(|slot| {
        if let Some(ctx) = slot.borrow().as_ref() {
            ctx.request_repaint();
        }
    });
}

/// Queue one event JSON for the next UI frame.
pub fn enqueue_event(json: String) {
    RECEIVED.with(|count| count.set(count.get() + 1));
    EVENTS.with(|events| events.borrow_mut().push(json));
    repaint();
}

pub fn drain_events() -> Vec<String> {
    let events = EVENTS.with(|events| std::mem::take(&mut *events.borrow_mut()));
    DRAINED.with(|count| count.set(count.get() + events.len() as u64));
    events
}

#[cfg(target_arch = "wasm32")]
fn call(method: &str, args: &[wasm_bindgen::JsValue]) -> wasm_bindgen::JsValue {
    use wasm_bindgen::JsCast as _;
    let Some(window) = web_sys::window() else {
        return wasm_bindgen::JsValue::UNDEFINED;
    };
    let Ok(api) = js_sys::Reflect::get(
        &window,
        &wasm_bindgen::JsValue::from_str("fastwarpPackager"),
    ) else {
        return wasm_bindgen::JsValue::UNDEFINED;
    };
    if api.is_undefined() || api.is_null() {
        return wasm_bindgen::JsValue::UNDEFINED;
    }
    let Ok(function) = js_sys::Reflect::get(&api, &wasm_bindgen::JsValue::from_str(method)) else {
        return wasm_bindgen::JsValue::UNDEFINED;
    };
    let Some(function) = function.dyn_ref::<js_sys::Function>() else {
        return wasm_bindgen::JsValue::UNDEFINED;
    };
    match args {
        [] => function
            .call0(&api)
            .unwrap_or(wasm_bindgen::JsValue::UNDEFINED),
        [a] => function
            .call1(&api, a)
            .unwrap_or(wasm_bindgen::JsValue::UNDEFINED),
        [a, b] => function
            .call2(&api, a, b)
            .unwrap_or(wasm_bindgen::JsValue::UNDEFINED),
        _ => wasm_bindgen::JsValue::UNDEFINED,
    }
}

#[cfg(target_arch = "wasm32")]
fn string(value: &str) -> wasm_bindgen::JsValue {
    wasm_bindgen::JsValue::from_str(value)
}

#[cfg(not(target_arch = "wasm32"))]
fn call(_method: &str, _args: &[()]) -> bool {
    false
}

pub fn cancel() {
    #[cfg(target_arch = "wasm32")]
    {
        call("cancel", &[]);
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = call("cancel", &[]);
    }
}

pub fn load(kind: &str, value: &str) {
    #[cfg(target_arch = "wasm32")]
    {
        call("load", &[string(kind), string(value)]);
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = (kind, value);
    }
}

pub fn pick_project() {
    #[cfg(target_arch = "wasm32")]
    {
        call("pickProject", &[]);
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = call("pickProject", &[]);
    }
}

pub fn pack(options_json: &str) {
    #[cfg(target_arch = "wasm32")]
    {
        call("pack", &[string(options_json)]);
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = options_json;
    }
}

pub fn preview(options_json: &str) {
    #[cfg(target_arch = "wasm32")]
    {
        call("preview", &[string(options_json)]);
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = options_json;
    }
}

pub fn pick_image(slot: &str) {
    #[cfg(target_arch = "wasm32")]
    {
        call("pickImage", &[string(slot)]);
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = slot;
    }
}

pub fn clear_image(slot: &str) {
    #[cfg(target_arch = "wasm32")]
    {
        call("clearImage", &[string(slot)]);
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = slot;
    }
}

pub fn export_settings(options_json: &str) {
    #[cfg(target_arch = "wasm32")]
    {
        call("exportSettings", &[string(options_json)]);
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = options_json;
    }
}

pub fn import_settings() {
    #[cfg(target_arch = "wasm32")]
    {
        call("importSettings", &[]);
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = call("importSettings", &[]);
    }
}

pub fn save_options(options_json: &str) {
    #[cfg(target_arch = "wasm32")]
    {
        call("saveOptions", &[string(options_json)]);
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = options_json;
    }
}

pub fn download_again() {
    #[cfg(target_arch = "wasm32")]
    {
        call("downloadAgain", &[]);
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = call("downloadAgain", &[]);
    }
}

pub fn open_url(url: &str) {
    #[cfg(target_arch = "wasm32")]
    {
        call("openUrl", &[string(url)]);
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = url;
    }
}

pub fn confirm(message: &str) -> bool {
    #[cfg(target_arch = "wasm32")]
    {
        call("confirm", &[string(message)])
            .as_bool()
            .unwrap_or(false)
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = message;
        false
    }
}
