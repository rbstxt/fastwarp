// Temporary global-allocation probe for the wasm editor memory investigation.

// A `#[global_allocator]` wrapper would be ideal, but wasm-bindgen's startup initializes lazily
// cached JS objects from inside allocation paths. Even an allocation-free probe around `System`
// re-enters that lazy initialization and traps before the editor starts. Keep this module to the
// explicit exported drain operation; manual probe notes still identify geometry copies.
#[wasm_bindgen::prelude::wasm_bindgen]
pub fn memprobe_take() {
    let json = rw_core::memprobe::take_json();
    let Some(window) = web_sys::window() else {
        return;
    };
    let Ok(callback) = js_sys::Reflect::get(&window, &wasm_bindgen::JsValue::from_str("__rustwarpMemProbe")) else {
        return;
    };
    use wasm_bindgen::JsCast as _;
    let Ok(callback) = callback.dyn_into::<js_sys::Function>() else {
        return;
    };
    let _ = callback.call1(&window, &wasm_bindgen::JsValue::from_str(&json));
}
