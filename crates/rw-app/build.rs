fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        // Also give standalone binaries the usage descriptions present in FastWarp.app.
        let manifest = std::env::var("CARGO_MANIFEST_DIR").expect("Cargo manifest directory");
        let plist = format!("{manifest}/macos-media.plist");
        println!("cargo:rerun-if-changed={plist}");
        println!("cargo:rustc-link-arg-bin=rustwarp=-Wl,-sectcreate,__TEXT,__info_plist,{plist}");
    }
}
