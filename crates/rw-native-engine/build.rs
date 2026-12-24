//! Finds the machine code that `fastwarp-run precompile` made for this target and has engine.rs embed it.
//! Without it the crate builds all the same and compiles `rt.wasm` and `bwc.wasm` when it starts.

use std::path::{Path, PathBuf};

fn main() {
    println!("cargo::rustc-check-cfg=cfg(precompiled)");
    println!("cargo::rerun-if-env-changed=FASTWARP_PRECOMPILED");
    let target = std::env::var("TARGET").unwrap();
    println!("cargo::rustc-env=FASTWARP_TARGET={target}");
    let dir = match std::env::var_os("FASTWARP_PRECOMPILED") {
        Some(d) => PathBuf::from(d),
        None => Path::new(&std::env::var("CARGO_MANIFEST_DIR").unwrap()).join("../../engine/dist/native").join(&target),
    };
    let files = ["rt.wasm", "rt.cwasm", "bwc.wasm", "bwc.cwasm"].map(|f| dir.join(f));
    for f in &files {
        println!("cargo::rerun-if-changed={}", f.display());
    }
    if files.iter().all(|f| f.is_file()) {
        let dir = dir.canonicalize().unwrap();
        println!("cargo::rustc-cfg=precompiled");
        println!("cargo::rustc-env=FASTWARP_PRECOMPILED_DIR={}", dir.display());
        // Cargo does not see what `.incbin` reads: another value has it build the crate again.
        let changed = files.iter().filter_map(|f| f.metadata().ok()?.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()).max().unwrap_or_default();
        println!("cargo::rustc-env=FASTWARP_PRECOMPILED_TIME={}", changed.as_millis());
    }
}
