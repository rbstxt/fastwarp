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
