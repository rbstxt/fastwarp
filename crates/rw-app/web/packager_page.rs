#![cfg(target_arch = "wasm32")]

#[path = "../src/a11y_host.rs"]
mod a11y_host;
#[path = "../src/packager_page.rs"]
mod packager_page;
#[path = "../src/repaint.rs"]
mod repaint;
#[path = "../src/web_runner.rs"]
mod web_runner;

use wasm_bindgen::prelude::wasm_bindgen;

/// JavaScript calls this for every event from the host (`window.fastwarpPackager` side).
#[wasm_bindgen(js_name = packager_event)]
pub fn packager_event_export(json: &str) {
    rw_packager::enqueue_event(json.to_owned());
}

#[wasm_bindgen]
pub fn packager_debug_state() -> String {
    rw_packager::debug_state()
}

#[wasm_bindgen]
pub fn install_packager_locale(lang: &str, json: &str) -> bool {
    rw_packager::i18n::install_locale(lang, json)
}
