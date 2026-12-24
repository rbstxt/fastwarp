//! Threads, messages, clones, stops, waits, questions and hats with an edge, each as Scratch has it: `threads.json`
//! holds what scratch-vm's interpreter does in these cases (`tools/native-bench/thread-cases.mjs` writes it).

use rw_native_engine::{Compiler, engine, play};
use serde::Deserialize;
use serde_json::Value as Json;
use serde_json::value::RawValue;

#[derive(Deserialize)]
struct Case<'a> {
    name: String,
    /// How long the log was after each frame, and what was in it at the end.
    trace: Vec<u32>,
    log: Vec<Json>,
    #[serde(borrow)]
    spec: &'a RawValue,
}

fn same(want: &Json, got: &Json) -> bool {
    let number = |v: &Json| v["n"].as_str().and_then(|bits| u64::from_str_radix(bits, 16).ok()).map(f64::from_bits).or(v.as_f64());
    // A text that is exactly how a number prints is the same as the number.
    match (number(want), number(got)) {
        (Some(a), Some(b)) => a == b,
        (None, Some(b)) => want.as_str() == Some(&b.to_string()),
        (Some(a), None) => got.as_str() == Some(&a.to_string()),
        _ => want == got,
    }
}

#[test]
fn as_in_scratch() {
    let run = || {
        let engine = engine::engine().unwrap();
        let dist = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../engine/dist");
        let modules = engine::modules(&engine, Some(&dist)).expect("the engine's wasm in engine/dist");
        let mut compiler = Compiler::new(&engine, &modules.bwc).unwrap();
        let cases: Vec<Case> = serde_json::from_str(include_str!("threads.json")).unwrap();
        let mut wrong = Vec::new();
        for case in &cases {
            let spec = serde_json::from_str(case.spec.get()).unwrap();
            let got = play::play(&engine, &modules.rt, &mut compiler, &spec).unwrap();
            let log = got["state"][0]["lists"][0][1].as_array().unwrap();
            let trace: Vec<u32> = got["trace"].as_array().unwrap().iter().map(|n| n.as_u64().unwrap() as u32).collect();
            if log.len() != case.log.len() || !case.log.iter().zip(log).all(|(a, b)| same(a, b)) || trace != case.trace {
                wrong.push(format!("{}\n  Scratch {:?} {}\n  here    {trace:?} {}", case.name, case.trace, Json::from(case.log.clone()), Json::from(log.clone())));
            }
        }
        assert!(wrong.is_empty(), "{} of {} cases differ:\n{}", wrong.len(), cases.len(), wrong.join("\n"));

        // Not Scratch but TurboWarp: a script without screen refresh that waits for the timer gives way when 500 ms are
        // over. It looks at the clock again after 1, 2, 4 and at last always 128 turns, and made-up time moves by 1 ms with
        // each look, which makes some 63,360 turns; every second frame is late by then. Here and not in a test of its own: the
        // code of the engine is there once in a process.
        let spec = format!(r#"{{"project":{},"frames":8}}"#, include_str!("late.json"));
        let got = play::play(&engine, &modules.rt, &mut compiler, &serde_json::from_str(&spec).unwrap()).unwrap();
        assert!(same(&253_439.into(), &got["state"][0]["vars"][0][1]), "{}", got["state"][0]["vars"]);
    };
    // Compiled code needs a stack of its own size.
    std::thread::Builder::new().stack_size(engine::WASM_STACK + (4 << 20)).spawn(run).unwrap().join().unwrap();
}
