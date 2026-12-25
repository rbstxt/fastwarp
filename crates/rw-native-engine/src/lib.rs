//! FastWarp Native: runs the engine's own WebAssembly (`engine/dist/{rt,bwc}.wasm` and the module that
//! `bwc.wasm` makes for a project) as machine code, without a browser or V8.
//!
//! The contracts are those of `engine/docs/architecture.md`: values are NaN-boxed `i64` words, `rt.wasm`
//! owns the memory and the project module imports `rt.*` and `h.*`. This crate is the host side that
//! `engine/web/host` is in the browser.

pub mod ahead;
pub mod audio;
pub mod compile;
pub mod direct;
pub mod engine;
pub mod exnref;
pub mod extensions;
pub mod gc;
pub mod hints;
pub mod order;
pub mod host;
pub mod image_size;
pub mod imports;
pub mod info;
pub mod inline;
pub mod inject;
pub mod input;
pub mod jsmath;
pub mod lazy;
pub mod local_time;
pub mod play;
pub mod project;
pub mod render;
pub mod render_cpu;
pub mod replay;
pub mod sb3;
pub mod scheduler;
pub mod slab;
pub mod tick;
pub mod text;
pub mod values;
pub mod watch;

pub use compile::{Compiled, Compiler};
pub use project::{NativeProject, Options};
