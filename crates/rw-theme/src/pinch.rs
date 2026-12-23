//! Where a pinch or Ctrl+wheel zooms the content under the pointer instead of the page.
//!
//! The block workspace and the paint canvas register their rect while they are drawn. The web
//! host hands the rects to `web/ui-input-guards.js`, which leaves every other pinch to the
//! browser's own page zoom.

use std::cell::RefCell;

use egui::Rect;

thread_local! {
    static AREAS: RefCell<Vec<Rect>> = const { RefCell::new(Vec::new()) };
}

/// Forget the last frame's areas.
pub fn begin_frame() {
    AREAS.with(|areas| areas.borrow_mut().clear());
}

/// Pinches over `rect` belong to the editor this frame.
pub fn zooms_content(rect: Rect) {
    if rect.is_positive() {
        AREAS.with(|areas| areas.borrow_mut().push(rect));
    }
}

/// The areas registered this frame.
pub fn take_areas() -> Vec<Rect> {
    AREAS.with(|areas| std::mem::take(&mut *areas.borrow_mut()))
}
