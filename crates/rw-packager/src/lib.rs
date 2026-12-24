//! FastWarp Packager page, modelled on TurboWarp Packager's `src/p4` Svelte UI.
//!
//! The `Options` model and the page text are derived from TurboWarp/packager (MPL-2.0).
//! Options keep unknown JSON keys; the UI only embeds English messages and loads the other
//! languages from `/static/i18n/packager/<locale>.json`.

mod app;
mod bridge;
mod controls;
pub mod i18n;
pub mod options;
mod platform;
mod widgets;

pub use app::PackagerPage;
pub use bridge::enqueue_event;
pub use options::Options;

use std::cell::{Cell, RefCell};

thread_local! {
    static REPAINT_HOOK: Cell<Option<fn()>> = const { Cell::new(None) };
    static PAGE_DEBUG: RefCell<String> = const { RefCell::new(String::new()) };
}

/// Let the wasm entry install the host's repaint function so events and locale downloads
/// arriving from JavaScript wake the egui frame loop.
pub fn set_repaint_hook(hook: fn()) {
    REPAINT_HOOK.with(|slot| slot.set(Some(hook)));
}

pub(crate) fn set_page_debug(text: String) {
    PAGE_DEBUG.with(|slot| *slot.borrow_mut() = text);
}

/// Diagnostic snapshot exposed to the page entry as `window.fastwarpPackagerDebug()`.
pub fn debug_state() -> String {
    let page = PAGE_DEBUG.with(|slot| slot.borrow().clone());
    format!("{} {}", page, bridge::debug_counters())
}

pub(crate) fn request_repaint() {
    REPAINT_HOOK.with(|slot| {
        if let Some(hook) = slot.get() {
            hook();
        }
    });
}
