#![cfg(target_arch = "wasm32")]

#[path = "../src/addons_page.rs"]
mod addons_page;
#[path = "../src/a11y_host.rs"]
mod a11y_host;
#[path = "../src/repaint.rs"]
mod repaint;
#[path = "../src/web_runner.rs"]
mod web_runner;

use wasm_bindgen::prelude::wasm_bindgen;

#[wasm_bindgen]
pub fn has_locale_pack(lang: &str) -> bool {
    rw_i18n::has_locale_pack(lang)
}

#[wasm_bindgen]
pub fn install_locale_pack(lang: &str, gui: Vec<u8>, blocks: Vec<u8>, addons: Vec<u8>) {
    rw_i18n::install_locale_pack(lang, gui, blocks, addons);
}

#[wasm_bindgen]
pub fn install_addon_locale(lang: &str, json: &str) -> bool {
    rw_addons::install_locale_bundle(lang, json)
}
