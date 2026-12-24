//! Texts that stay while a script without screen refresh makes many times the memory they need: `texts.json` joins 300
//! numbers at the front of a text, keeps it in a list, makes 40,000 texts that nobody keeps, and does so 12 times.

use rw_native_engine::project::NoAssets;
use rw_native_engine::render::NullRenderer;
use rw_native_engine::{NativeProject, Options, engine};

#[test]
fn grown_at_the_front() {
    let run = || {
        let engine = engine::engine().unwrap();
        let dist = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../engine/dist");
        let modules = engine::modules(&engine, Some(&dist)).expect("the engine's wasm in engine/dist");
        let json = include_bytes!("texts.json").to_vec();
        let mut p = NativeProject::load_once(&engine, modules, json, &Options::default(), &NoAssets, Box::new(NullRenderer)).unwrap();
        p.green_flag().unwrap();
        while p.threads() != 0 {
            p.step().unwrap();
        }
        let list = p.list_named("log").unwrap();
        let (data, len, _, _) = p.mem().list(list);
        assert_eq!(len, 13);
        for i in 0..12 {
            let want: String = (i * 300 + 1..=i * 300 + 300).rev().map(|n| n.to_string()).collect();
            let bits = p.mem().u64(data + i * 8);
            assert_eq!(p.text(bits).unwrap(), want, "text {i}");
        }
        assert!(p.store.data().gc.count > 2, "nothing was collected");
    };
    // Compiled code needs a stack of its own size.
    std::thread::Builder::new().stack_size(engine::WASM_STACK + (4 << 20)).spawn(run).unwrap().join().unwrap();
}
