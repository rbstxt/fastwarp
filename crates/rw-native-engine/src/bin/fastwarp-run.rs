//! Headless runner for FastWarp Native.
//!
//! `fastwarp-run run project.sb3` presses the green flag, runs the project at its frame rate and prints
//! what the project prints, as lines that start with `[PROJECT]`. It ends when nothing runs any more.
//! Those lines have one source. A project with "log", "warn" or "error" blocks (TurboWarp's debugger) prints by them, at
//! once. One without them prints what arrives in its list "output", after each frame. With `--list NAME` it is that
//! list for every project, and what is logged goes to stderr. So nothing that a project both logs and lists comes twice.
//!
//! `fastwarp-run project.sb3 --replay RECORDING.json --replay-id ID --replay-budget MS` replays a recorded play for
//! scratch-bench's `projects` suite (`replay.rs`). With `--replay-states DIR` what the state's hash is made of goes there.
//!
//! `fastwarp-run --engine engine/dist flag-dump project.json` compiles the project, runs its green-flag
//! scripts one after another until they finish (as `compiler/test/fuzz.mjs` does) and prints every variable
//! and list as JSON.
//!
//! `fastwarp-run play` reads on each line which project to play in made-up time and with what input, and prints what
//! its sprites hold afterwards (`play.rs`). Numbers are printed as their IEEE bits so that -0 and NaN survive, and text that is not
//! valid UTF-16 as its units.

use anyhow::{Result, bail};
use rw_native_engine::host::Settings;
use rw_native_engine::play::{self, encode};
use rw_native_engine::project::NoAssets;
use rw_native_engine::render::NullRenderer;
use rw_native_engine::render_cpu::CpuRenderer;
use rw_native_engine::sb3::ProjectFiles;
use rw_native_engine::{Compiler, NativeProject, Options, engine};
use std::io::Write;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Stack for compiled code: custom blocks that call themselves go as deep as this allows. Only what is used
/// costs memory.
const STACK: usize = engine::WASM_STACK + (4 << 20);

fn main() -> Result<()> {
    // Threads that compile would each keep memory of their own: a quarter more at the peak of a large project.
    // SAFETY: only sets a limit, before there are other threads.
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    unsafe {
        libc::mallopt(libc::M_ARENA_MAX, 4);
    }
    std::thread::Builder::new().stack_size(STACK).spawn(real_main)?.join().map_err(|_| anyhow::anyhow!("the runner failed"))?
}

fn real_main() -> Result<()> {
    let mut args = std::env::args().skip(1).collect::<Vec<_>>();
    if let Some(i) = args.iter().position(|a| a == "--math") {
        let v = args.remove(i + 1);
        args.remove(i);
        rw_native_engine::jsmath::set_profile(rw_native_engine::jsmath::Profile::from_name(&v));
    }
    // Without it the engine that was built in is used (engine.rs).
    let mut dist: Option<std::path::PathBuf> = None;
    if let Some(i) = args.iter().position(|a| a == "--engine") {
        dist = Some(args.remove(i + 1).into());
        args.remove(i);
    }
    if let Some(i) = args.iter().position(|a| a == "--code-cache") {
        engine::set_code_cache(args.remove(i + 1).into());
        args.remove(i);
    }
    if args.first().is_some_and(|a| a == "precompile") {
        let dir = dist.unwrap_or_else(|| "engine/dist".into());
        println!("{}", engine::precompile(&dir, args.get(1).map(std::path::Path::new))?.display());
        return Ok(());
    }
    let t0 = Instant::now();
    let engine = engine::engine()?;
    let modules = engine::modules(&engine, dist.as_deref())?;
    let engine_ms = t0.elapsed().as_secs_f64() * 1000.0;
    if args.iter().any(|a| a == "--replay") {
        return replay(&engine, modules, args);
    }
    if args.first().is_some_and(|a| a == "run") {
        return run(&engine, modules, args.split_off(1), t0);
    }
    // Loads a project to the point where its scripts could start and says where the time went (tools/native-bench/startup.mjs).
    if args.first().is_some_and(|a| a == "startup") && args.len() == 2 {
        let t1 = Instant::now();
        let json = std::fs::read(&args[1])?;
        let read_ms = t1.elapsed().as_secs_f64() * 1000.0;
        let p = NativeProject::load_once(&engine, modules, json, &Options::default(), &NoAssets, Box::new(NullRenderer))?;
        let total_ms = t0.elapsed().as_secs_f64() * 1000.0;
        engine::trim();
        let (rss, rss_peak) = engine::rss_mb();
        let t = &p.timing;
        println!(
            "{}",
            serde_json::json!({ "total": total_ms, "rss": rss, "rss_peak": rss_peak, "engine": engine_ms, "read": read_ms, "runtime": t.runtime_ms, "compile": t.compile_ms, "codegen": t.codegen_ms,
                "instantiate": t.instantiate_ms })
        );
        return Ok(());
    }
    let mut compiler = Compiler::new(&engine, &modules.bwc)?;

    match args.first().map(String::as_str) {
        Some("flag-dump") => {
            for path in &args[1..] {
                let json = std::fs::read(path)?;
                let options = Options { seed: Some(1), virtual_clock: Some(0.0), ..Options::default() };
                let mut p = NativeProject::load(&engine, &modules.rt, &mut compiler, &json, &options)?;
                flag_dump(&mut p)?;
            }
        }
        // A line of the input says what to play and how (play.rs), a line of the output how it went.
        Some("play") => {
            for (n, line) in std::io::stdin().lines().enumerate() {
                if n % 64 == 63 {
                    compiler = Compiler::new(&engine, &modules.bwc)?; // it never frees anything
                }
                let line = line?;
                let answer = serde_json::from_str(&line).map_err(Into::into).and_then(|spec| play::play(&engine, &modules.rt, &mut compiler, &spec));
                println!("{}", answer.unwrap_or_else(|e| serde_json::json!({ "failed": format!("{e:#}") })));
            }
        }
        // Writes what bwc.wasm makes for a project: project.wasm (exceptions rewritten for wasmtime are not
        // applied), image.bin placed at the address in base.txt, and info.json.
        Some("compile") if args.len() == 3 => {
            let json = std::fs::read(&args[1])?;
            let out = std::path::Path::new(&args[2]);
            std::fs::create_dir_all(out)?;
            let (ctx, size) = compiler.parse(&json)?;
            // The base must be what rt_alloc would answer in a fresh runtime; load a project to find it.
            let options = Options { seed: Some(1), virtual_clock: Some(0.0), ..Options::default() };
            let p = NativeProject::load(&engine, &modules.rt, &mut compiler, &json, &options)?;
            let _ = (ctx, size);
            let c = compiler_output(&mut compiler, &json, p.image.0)?;
            std::fs::write(out.join("project.wasm"), &c.wasm)?;
            std::fs::write(out.join("image.bin"), &c.image)?;
            std::fs::write(out.join("info.json"), &c.info)?;
            std::fs::write(out.join("base.txt"), p.image.0.to_string())?;
            eprintln!("compile {:.1} ms, instantiate {:.1} ms", p.timing.compile_ms, p.timing.instantiate_ms);
        }
        _ => bail!("usage: fastwarp-run [--engine DIR] [--code-cache DIR] PROJECT --replay RECORDING [--replay-id ID] [--replay-budget MS] | run PROJECT [--limit SECONDS] [--frames N] [--list NAME] [--seed N] [--timing] [--unpaced] [--dump FILE] [--turbo] | play < SPECS | flag-dump project.json... | compile project.json OUTDIR | startup project.json | precompile [OUTDIR]"),
    }
    eprintln!("engine modules {engine_ms:.1} ms");
    Ok(())
}

fn run(engine: &wasmtime::Engine, modules: engine::Modules, mut args: Vec<String>, t0: Instant) -> Result<()> {
    let engine_ms = ms(t0);
    let mut flag = |name: &str| args.iter().position(|a| a == name).map(|i| args.remove(i)).is_some();
    let (timing, turbo, at_once, unpaced) = (flag("--timing"), flag("--turbo"), flag("--exit-when-idle"), flag("--unpaced"));
    let mut option = |name: &str| args.iter().position(|a| a == name).filter(|i| i + 1 < args.len()).map(|i| args.drain(i..i + 2).nth(1).unwrap());
    let limit = option("--limit").map(|v| v.parse::<f64>()).transpose()?.unwrap_or(f64::INFINITY);
    let frames = option("--frames").map(|v| v.parse::<u64>()).transpose()?.unwrap_or(u64::MAX);
    let seed = option("--seed").map(|v| v.parse::<u64>()).transpose()?;
    let list = option("--list");
    let dump = option("--dump");
    let [path] = &args[..] else { bail!("run: which project?") };

    let t1 = Instant::now();
    let mut files = ProjectFiles::open(path)?;
    let json = files.take_project_json();
    let files = Arc::new(files);
    let read_ms = ms(t1);
    let options = Options { seed, settings: Settings { turbo, ..Settings::default() }, ..Options::default() };
    let mut p = NativeProject::load_once(engine, modules, json, &options, &files, Box::new(CpuRenderer::default()))?;
    for name in &p.unsupported {
        eprintln!("unknown block: {name}");
    }
    let by_log = p.logs && list.is_none();
    p.log_to(Box::new(move |level, text| {
        // Standard output is flushed at the end of every line. Without a reader there is nothing left to do.
        if !by_log {
            let _ = std::io::stderr().write_all(format!("{level:?}: {text}\n").as_bytes());
        } else if writeln!(std::io::stdout(), "[PROJECT] {text}").is_err() {
            std::process::exit(1);
        }
    }));
    p.green_flag()?;
    engine::trim();
    let load_ms = ms(t0);

    let mut out = std::io::stdout().lock();
    let output = if by_log { None } else { p.list_named(list.as_deref().unwrap_or("output")) };
    let (mut printed, mut count, mut idle_since) = (0, 0u64, None::<Instant>);
    // Until the first frame was over, and the thirtieth; the longest after the first.
    let (mut first_step_ms, mut second_ms, mut worst_ms) = (0.0, 0.0, 0f64);
    let step_time = Duration::from_secs_f64(p.store.data().step_ms / 1000.0);
    let started = Instant::now();
    let mut due = started;
    while count < frames && started.elapsed().as_secs_f64() < limit {
        let begun = Instant::now();
        p.step()?;
        count += 1;
        match count {
            1 => first_step_ms = ms(t0),
            _ => worst_ms = worst_ms.max(ms(begun)),
        }
        if count <= 30 {
            second_ms = ms(t0);
        }
        if let Some(list) = output {
            let (data, len, _, _) = p.mem().list(list);
            printed = printed.min(len);
            while printed < len {
                let bits = p.mem().u64(data + printed * 8);
                writeln!(out, "[PROJECT] {}", p.text(bits)?)?;
                printed += 1;
            }
            out.flush()?;
        }
        if p.threads() == 0 {
            if at_once || idle_since.get_or_insert_with(Instant::now).elapsed().as_secs() >= 2 {
                break;
            }
        } else {
            idle_since = None;
        }
        if unpaced {
            continue;
        }
        due = (due + step_time).max(Instant::now());
        std::thread::sleep(due - Instant::now());
    }
    let run_ms = ms(started);
    for error in &p.store.data().errors {
        eprintln!("error: {error}");
    }
    if !p.store.data().missing.is_empty() {
        eprintln!("not implemented: {:?}", p.store.data().missing);
    }
    if let Some(path) = dump {
        let info: serde_json::Value = serde_json::from_slice(&p.info)?;
        let values = values(&mut p, info["targets"].as_array().map_or(&[][..], |t| t))?;
        std::fs::write(path, serde_json::to_vec(&values)?)?;
    }
    if timing {
        let t = &p.timing;
        eprintln!(
            "{}",
            serde_json::json!({ "engine_ms": engine_ms, "read_ms": read_ms, "runtime_ms": t.runtime_ms, "compile_ms": t.compile_ms, "codegen_ms": t.codegen_ms, "instantiate_ms": t.instantiate_ms,
                "load_ms": load_ms, "first_step_ms": first_step_ms, "frame30_ms": second_ms, "worst_ms": worst_ms, "run_ms": run_ms, "frames": count, "rss_peak_mb": engine::rss_mb().1,
                "collections": p.store.data().gc.count, "collections_ms": p.store.data().gc.nanos as f64 / 1e6 })
        );
    }
    Ok(())
}

fn replay(engine: &wasmtime::Engine, modules: engine::Modules, mut args: Vec<String>) -> Result<()> {
    args.retain(|a| a != "run");
    let mut option = |name: &str| args.iter().position(|a| a == name).filter(|i| i + 1 < args.len()).map(|i| args.drain(i..i + 2).nth(1).unwrap());
    let recording = option("--replay");
    let (id, budget, states) = (option("--replay-id"), option("--replay-budget"), option("--replay-states"));
    let ([path], Some(recording)) = (&args[..], recording) else { bail!("--replay: which project, and which recording?") };
    let (id, budget) = (id.unwrap_or_else(|| "project".into()), Duration::from_secs_f64(budget.map_or(Ok(10_000.0), |b| b.parse::<f64>())?.max(0.0) / 1000.0));
    let mut detail = states.map(|dir| move |frame: usize, text: &str| {
        let _ = std::fs::write(format!("{dir}/{frame}.txt"), text);
    });
    let line = std::fs::read(recording).map_err(anyhow::Error::from).and_then(|bytes| Ok(serde_json::from_slice(&bytes)?)).and_then(|recording| {
        rw_native_engine::replay::replay(engine, modules, path, &recording, &id, budget, detail.as_mut().map(|d| d as &mut dyn FnMut(usize, &str)))
    });
    println!("[PROJECT] {}\nDONE", line.unwrap_or_else(|e| format!("{id} | error | {}", format!("{e:#}").replace(['\n', '|'], " "))));
    Ok(())
}

fn ms(t: Instant) -> f64 { t.elapsed().as_secs_f64() * 1000.0 }

fn compiler_output(compiler: &mut Compiler, json: &[u8], base: u32) -> Result<rw_native_engine::Compiled> {
    let (ctx, _) = compiler.parse(json)?;
    compiler.emit(ctx, base)
}

fn flag_dump(p: &mut NativeProject) -> Result<()> {
    let info: serde_json::Value = serde_json::from_slice(&p.info)?;
    let targets = info["targets"].as_array().cloned().unwrap_or_default();
    let mut threads = Vec::new();
    for s in info["scripts"].as_array().into_iter().flatten().filter(|s| s["hat"] == "flag") {
        let frame = s["frame"].as_u64().unwrap_or(0) as i32;
        let frame_ptr = if frame > 0 { p.store.data().wasm().alloc.clone().call(&mut p.store, frame)? } else { 0 };
        let target = targets[s["target"].as_u64().unwrap_or(0) as usize]["ptr"].as_u64().unwrap_or(0) as i32;
        threads.push((s["func"].as_i64().unwrap_or(0) as i32, target, frame_ptr));
    }
    let t = Instant::now();
    let mut k = 0;
    let run = p.store.data().wasm().run.clone().unwrap();
    while k < 5000 && !threads.is_empty() {
        let (func, target, frame) = threads[0];
        rw_native_engine::lazy::ensure(&mut p.cx(), func)?;
        if run.call(&mut p.store, (func, target, frame))? == 0 {
            threads.remove(0);
        }
        k += 1;
    }
    let run_ms = t.elapsed().as_secs_f64() * 1000.0;
    let out = values(p, &targets)?;
    let missing = p.store.data().missing.clone();
    println!("{}", serde_json::json!({ "values": out, "missing": missing, "compile_ms": p.timing.compile_ms, "instantiate_ms": p.timing.instantiate_ms, "run_ms": run_ms }));
    Ok(())
}

/// Every variable and list by name.
fn values(p: &mut NativeProject, targets: &[serde_json::Value]) -> Result<serde_json::Map<String, serde_json::Value>> {
    let mut out = serde_json::Map::new();
    for t in targets {
        for v in t["variables"].as_array().into_iter().flatten() {
            let bits = p.mem().u64(v["addr"].as_u64().unwrap_or(0) as u32);
            out.insert(v["name"].as_str().unwrap_or("").into(), encode(p, bits));
        }
        for l in t["lists"].as_array().into_iter().flatten() {
            let (data, len, _, _) = p.mem().list(l["addr"].as_u64().unwrap_or(0) as u32);
            let mut items = Vec::new();
            for i in 0..len {
                let bits = p.mem().u64(data + i * 8);
                items.push(encode(p, bits));
            }
            out.insert(l["name"].as_str().unwrap_or("").into(), items.into());
        }
    }
    Ok(out)
}
