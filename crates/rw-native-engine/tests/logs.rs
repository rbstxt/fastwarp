//! What a project logs with the blocks of TurboWarp's debugger reaches the sink as the blocks run.

use rw_native_engine::extensions::Level;
use rw_native_engine::{Compiler, NativeProject, Options, engine};
use serde_json::{Value as Json, json};
use std::cell::RefCell;
use std::rc::Rc;

/// A call of one of the debugger's blocks, with the block after it.
fn call(name: &str, input: Json, next: Json) -> Json {
    let proccode = format!("\u{200b}\u{200b}{name}\u{200b}\u{200b} %s");
    json!({ "opcode": "procedures_call", "next": next, "inputs": { "arg0": input }, "fields": {}, "mutation": { "proccode": proccode, "argumentids": "[\"arg0\"]", "warp": "false" } })
}

#[test]
fn logs() {
    let run = || {
        let project = json!({ "targets": [{ "isStage": true, "name": "Stage", "variables": {}, "lists": {}, "costumes": [], "sounds": [], "blocks": {
            "hat": { "opcode": "event_whenflagclicked", "next": "a", "inputs": {}, "fields": {}, "topLevel": true },
            "a": call("log", json!([1, [10, "é 1.0"]]), json!("b")),
            "b": call("warn", json!([2, "sum"]), json!("wait")),
            "sum": { "opcode": "operator_add", "next": null, "inputs": { "NUM1": [1, [4, "1"]], "NUM2": [1, [4, "0.5"]] }, "fields": {} },
            "wait": { "opcode": "control_wait", "next": "c", "inputs": { "DURATION": [1, [5, "0"]] }, "fields": {} },
            "c": call("error", json!([1, [10, ""]]), json!("d")),
            "d": call("unknown", json!([1, [10, "x"]]), Json::Null),
        } }], "monitors": [], "extensions": [], "meta": { "semver": "3.0.0" } });
        let engine = engine::engine().unwrap();
        let dist = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../engine/dist");
        let modules = engine::modules(&engine, Some(&dist)).expect("the engine's wasm in engine/dist");
        let mut compiler = Compiler::new(&engine, &modules.bwc).unwrap();
        let mut p = NativeProject::load(&engine, &modules.rt, &mut compiler, project.to_string().as_bytes(), &Options::default()).unwrap();
        assert!(p.logs);
        let lines = Rc::new(RefCell::new(Vec::new()));
        let sink = lines.clone();
        p.log_to(Box::new(move |level, text| sink.borrow_mut().push((level, text.to_string()))));
        p.green_flag().unwrap();
        p.step().unwrap();
        assert_eq!(*lines.borrow(), [(Level::Log, "é 1.0".into()), (Level::Warn, "1.5".into())]);
        p.step().unwrap();
        assert_eq!(lines.borrow()[2..], [(Level::Error, String::new())]);
        assert_eq!(p.threads(), 0);
    };
    // Compiled code needs a stack of its own size.
    std::thread::Builder::new().stack_size(engine::WASM_STACK + (4 << 20)).spawn(run).unwrap().join().unwrap();
}
