//! Finds the machine code that `fastwarp-run precompile` made for this target and has engine.rs embed it.
//! Without it the crate builds all the same and compiles `rt.wasm` and `bwc.wasm` when it starts.

use std::hash::Hasher;
use std::path::{Path, PathBuf};

fn main() {
    println!("cargo::rustc-check-cfg=cfg(precompiled)");
    println!("cargo::rustc-check-cfg=cfg(in_place)");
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
        // Where engine.rs knows how to have the loader map it as code.
        let of = |name: &str| std::env::var(name).unwrap_or_default();
        if ["linux", "macos"].contains(&&*of("CARGO_CFG_TARGET_OS")) && ["x86_64", "aarch64"].contains(&&*of("CARGO_CFG_TARGET_ARCH")) {
            println!("cargo::rustc-cfg=in_place");
        }
        println!("cargo::rustc-env=FASTWARP_PRECOMPILED_DIR={}", dir.display());
        // An incremental build does not look into files that assembly includes; engine.rs names this there.
        let mut hash = std::hash::DefaultHasher::new();
        files.iter().for_each(|f| hash.write(&std::fs::read(f).unwrap()));
        println!("cargo::rustc-env=FASTWARP_PRECOMPILED_HASH={:x}", hash.finish());
    }
}
// look 1
// look 2
// look 3
