//! Integration tests proving headless V8 + TurboWarp `scratch-vm` executes real `.sb3`
//! archives via `rw_bridge::Runtime`.

use rw_bridge::Runtime;
use rw_core::{Command, Event};
use rw_native_runtime::NativeRuntime;
use rw_native_runtime::sb3::{
    build_compute_benchmark_sb3, build_keyboard_test_sb3, build_movement_and_math_sb3,
};
use serde_json::json;

#[test]
fn v8_boots_turbowarp_vm_with_compiler_enabled() {
    let mut rt = NativeRuntime::new().expect("create NativeRuntime");
    assert!(
        rt.compiler_enabled().expect("compiler_enabled"),
        "TurboWarp JS compiler must be enabled by default"
    );

    // Verify browser shims work inside V8.
    let shim_check = rt
        .eval_json(
            r#"(() => {
                const enc = new TextEncoder();
                const dec = new TextDecoder();
                const roundtrip = dec.decode(enc.encode('FastWarp ⚡ V8'));
                const b64 = atob(btoa('TurboWarp123!'));
                const u = new URL('/path?foo=bar#hash', 'https://turbowarp.org');
                const rnd = new Uint8Array(8);
                crypto.getRandomValues(rnd);
                return {
                    roundtrip,
                    b64,
                    url: u.href,
                    foo: u.searchParams.get('foo'),
                    hasPerf: typeof performance.now() === 'number',
                    hasNonZeroRnd: rnd.some(b => b !== 0),
                };
            })()"#,
        )
        .expect("eval shims");

    assert_eq!(shim_check["roundtrip"], "FastWarp ⚡ V8");
    assert_eq!(shim_check["b64"], "TurboWarp123!");
    assert_eq!(shim_check["url"], "https://turbowarp.org/path?foo=bar#hash");
    assert_eq!(shim_check["foo"], "bar");
    assert_eq!(shim_check["hasPerf"], true);
    assert_eq!(shim_check["hasNonZeroRnd"], true);
}

#[test]
fn loads_real_sb3_and_executes_movement_and_math_via_runtime_trait() {
    let mut rt = NativeRuntime::new().expect("create NativeRuntime");
    let sb3_bytes = build_movement_and_math_sb3(100);

    // Load project via rw_bridge::Runtime::send
    rt.send(Command::LoadProject { bytes: sb3_bytes });
    assert!(rt.take_last_error().is_none(), "no send error");

    let load_events = rt.poll();
    assert!(
        load_events.iter().any(|e| matches!(e, Event::ProjectLoaded)),
        "expected Event::ProjectLoaded in {load_events:?}"
    );
    assert!(
        load_events
            .iter()
            .any(|e| matches!(e, Event::TargetsUpdate { targets, .. } if targets.len() == 2)),
        "expected Event::TargetsUpdate with Stage + Runner"
    );

    // Trigger GreenFlag via Runtime::send, then step once so scratch-vm transitions
    // from idle -> running and emits PROJECT_RUN_START.
    rt.send(Command::GreenFlag);
    rt.step().expect("first step");
    let start_events = rt.poll();
    assert!(
        start_events
            .iter()
            .any(|e| matches!(e, Event::RunningChanged { running: true })),
        "expected RunningChanged(true), got {start_events:?}"
    );

    // Step until all threads complete (100 loop iterations -> ~101 frames in non-turbo mode),
    // then run one trailing tick so scratch-vm's `_emitProjectRunStatus(0)` fires PROJECT_RUN_STOP.
    let mut steps_run = 1;
    while rt.active_thread_count().unwrap() > 0 && steps_run < 300 {
        rt.step().expect("step");
        steps_run += 1;
    }
    assert_eq!(
        rt.active_thread_count().unwrap(),
        0,
        "threads should finish within 300 steps (ran {steps_run})"
    );
    rt.step().expect("trailing idle step for PROJECT_RUN_STOP");

    let run_events = rt.poll();
    assert!(
        run_events
            .iter()
            .any(|e| matches!(e, Event::RunningChanged { running: false })),
        "expected RunningChanged(false) on completion"
    );

    // Verify TargetsUpdate emitted updated Runner coordinates:
    // 100 steps of (+2, +1) -> (200, 100) within 480x360 stage fencing.
    let last_targets = run_events
        .iter()
        .rev()
        .find_map(|e| match e {
            Event::TargetsUpdate { targets, .. } => Some(targets),
            _ => None,
        })
        .expect("expected TargetsUpdate after stepping");

    let runner = last_targets
        .iter()
        .find(|t| t.name == "Runner")
        .expect("Runner sprite present");
    assert_eq!(runner.x, 200.0, "Runner x should be 200");
    assert_eq!(runner.y, 100.0, "Runner y should be 100");

    // Verify variables: counter = 100, sum = 1 + 2 + ... + 100 = 5050.
    assert_eq!(rt.get_variable(None, "counter").unwrap(), json!(100));
    assert_eq!(rt.get_variable(None, "sum").unwrap(), json!(5050));
}

#[test]
fn executes_one_million_iteration_warp_loop_with_turbowarp_compiler_jit() {
    let mut rt = NativeRuntime::new().expect("create NativeRuntime");
    let iterations: u32 = 1_000_000;
    let sb3_bytes = build_compute_benchmark_sb3(iterations);

    rt.load_project_sync(&sb3_bytes).expect("load compute sb3");
    let _ = rt.poll();

    rt.send(Command::GreenFlag);
    let mut ticks = 0;
    while rt.active_thread_count().unwrap() > 0 && ticks < 10 {
        rt.step().expect("step");
        ticks += 1;
    }
    assert_eq!(rt.active_thread_count().unwrap(), 0);
    let done = rt.get_variable(None, "done").unwrap();
    assert!(
        done == json!(1) || done == json!("1"),
        "expected done == 1, got {done:?}"
    );
    assert_eq!(rt.get_variable(None, "i").unwrap(), json!(iterations));

    // Exact sum_{i=1}^{N} (3*i - 1) = 3 * N * (N + 1) / 2 - N
    let n = iterations as i64;
    let expected: i64 = 3 * n * (n + 1) / 2 - n;
    assert_eq!(
        rt.get_variable(None, "acc").unwrap().as_i64(),
        Some(expected),
        "1,000,000-iteration JIT compute result must be exact"
    );

    // Confirm TurboWarp actually compiled the procedure into a JS function.
    let compiled_count = rt
        .eval_json(
            "vm.runtime.targets.reduce((n, t) => n + (t.blocks._cache.compiledScripts ? Object.keys(t.blocks._cache.compiledScripts).length : 0), 0)",
        )
        .unwrap();
    assert!(
        compiled_count.as_u64().unwrap_or(0) >= 1,
        "expected TurboWarp JS compiler to have compiled at least 1 script, got {compiled_count}"
    );
}

#[test]
fn commands_target_manipulation_keyboard_and_settings() {
    let mut rt = NativeRuntime::new().expect("create NativeRuntime");
    let sb3_bytes = build_keyboard_test_sb3();

    rt.load_project_sync(&sb3_bytes).expect("load keyboard sb3");
    let _ = rt.poll();

    // Select Cat target, rename it, set position, toggle turbo/framerate/stage size.
    let cat = rt.get_target(Some("Cat")).unwrap().expect("Cat exists");
    rt.send(Command::SetEditingTarget { id: cat.id.clone() });
    rt.send_raw("renameSprite", json!([cat.id, "TurboCat"]));
    rt.send_raw("setTargetPosition", json!(["TurboCat", 42, -18]));
    rt.send(Command::SetTurboMode { enabled: true });
    rt.send(Command::SetFramerate { fps: 60 });
    rt.send(Command::SetStageSize {
        width: 640,
        height: 360,
    });

    let events = rt.poll();
    assert!(events
        .iter()
        .any(|e| matches!(e, Event::TurboModeChanged { enabled: true })));
    assert!(events
        .iter()
        .any(|e| matches!(e, Event::FramerateChanged { fps } if (*fps - 60.0).abs() < 1e-6)));
    assert!(events.iter().any(|e| matches!(
        e,
        Event::StageSizeChanged {
            width: 640,
            height: 360
        }
    )));

    let renamed = rt
        .get_target(Some("TurboCat"))
        .unwrap()
        .expect("TurboCat exists");
    assert_eq!(renamed.x, 42.0);
    assert_eq!(renamed.y, -18.0);

    // Send KeyDown / KeyUp and step to trigger `when space key pressed`.
    rt.send_raw("keyDown", json!([" "]));
    rt.step().unwrap();
    rt.send_raw("keyUp", json!([" "]));
    rt.step().unwrap();

    assert_eq!(rt.get_variable(None, "presses").unwrap(), json!(1));
    let moved = rt.get_target(Some("TurboCat")).unwrap().unwrap();
    assert_eq!(moved.x, 52.0);

    // StopAll emits RunningChanged(false) cleanly without errors.
    rt.send(Command::StopAll);
    let _ = rt.poll();
    assert!(rt.take_last_error().is_none());
}

#[test]
fn save_project_roundtrips_valid_sb3_archive() {
    let mut rt = NativeRuntime::new().expect("create NativeRuntime");
    let sb3_bytes = build_movement_and_math_sb3(10);
    rt.load_project_sync(&sb3_bytes).expect("load project");
    let _ = rt.poll();

    rt.send(Command::SaveProject);
    // Pump briefly to allow async JSZip generation to settle.
    let mut saved: Option<Vec<u8>> = None;
    for _ in 0..50 {
        for ev in rt.poll() {
            if let Event::ProjectSaved { bytes } = ev {
                saved = Some(bytes);
                break;
            }
        }
        if saved.is_some() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }

    let saved_bytes = saved.expect("expected Event::ProjectSaved");
    assert!(saved_bytes.starts_with(b"PK\x03\x04"), "saved bytes must be a ZIP archive");

    // Reload saved .sb3 into a fresh NativeRuntime and execute it.
    let mut rt2 = NativeRuntime::new().expect("create second NativeRuntime");
    rt2.load_project_sync(&saved_bytes)
        .expect("reload saved .sb3");
    let _ = rt2.poll();
    rt2.send(Command::GreenFlag);
    while rt2.active_thread_count().unwrap() > 0 {
        rt2.step().unwrap();
    }
    assert_eq!(rt2.get_variable(None, "counter").unwrap(), json!(10));
    assert_eq!(rt2.get_variable(None, "sum").unwrap(), json!(55));
}
