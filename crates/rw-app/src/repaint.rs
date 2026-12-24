//! The single egui repaint context shared by the wasm host callbacks and accessibility mirror.

use std::cell::RefCell;

thread_local! {
    static REPAINT_CTX: RefCell<Option<egui::Context>> = const { RefCell::new(None) };
}

/// Remember the egui context so host callbacks can wake the UI from JavaScript.
pub(crate) fn set_repaint_ctx(ctx: egui::Context) {
    REPAINT_CTX.with(|slot| {
        *slot.borrow_mut() = Some(ctx);
    });
}

pub(crate) fn request_repaint() {
    REPAINT_CTX.with(|slot| {
        if let Some(ctx) = slot.borrow().as_ref() {
            ctx.request_repaint();
        }
    });
}
