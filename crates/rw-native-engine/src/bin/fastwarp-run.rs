//! Headless runner for FastWarp Native.
//!
//! `fastwarp-run --engine engine/dist flag-dump project.json` compiles the project, runs its green-flag
//! scripts one after another until they finish (as `compiler/test/fuzz.mjs` does) and prints every variable
//! and list as JSON. Numbers are printed as their IEEE bits so that -0 and NaN survive, and text that is not
//! valid UTF-16 as its units.

use anyhow::{Result, bail};
use rw_native_engine::values::Value;
use rw_native_engine::{Compiler, NativeProject, Options, engine};
use std::time::Instant;

fn main() -> Result<()> {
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
    // Loads a project to the point where its scripts could start and says where the time went (tools/native-bench/startup.mjs).
    if args.first().is_some_and(|a| a == "startup") && args.len() == 2 {
        let t1 = Instant::now();
        let json = std::fs::read(&args[1])?;
        let read_ms = t1.elapsed().as_secs_f64() * 1000.0;
        let p = NativeProject::load_once(&engine, modules, json, &Options::default())?;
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
                let options = Options { seed: Some(1), virtual_clock: Some(0.0) };
                let mut p = NativeProject::load(&engine, &modules.rt, &mut compiler, &json, &options)?;
                flag_dump(&mut p)?;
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
            let options = Options { seed: Some(1), virtual_clock: Some(0.0) };
            let p = NativeProject::load(&engine, &modules.rt, &mut compiler, &json, &options)?;
            let _ = (ctx, size);
            let c = compiler_output(&mut compiler, &json, p.image.0)?;
            std::fs::write(out.join("project.wasm"), &c.wasm)?;
            std::fs::write(out.join("image.bin"), &c.image)?;
            std::fs::write(out.join("info.json"), serde_json::to_vec_pretty(&c.info)?)?;
            std::fs::write(out.join("base.txt"), p.image.0.to_string())?;
            eprintln!("compile {:.1} ms, instantiate {:.1} ms", p.timing.compile_ms, p.timing.instantiate_ms);
        }
        _ => bail!("usage: fastwarp-run [--engine DIR] [--code-cache DIR] flag-dump project.json... | compile project.json OUTDIR | startup project.json | precompile [OUTDIR]"),
    }
    eprintln!("engine modules {engine_ms:.1} ms");
    Ok(())
}

fn compiler_output(compiler: &mut Compiler, json: &[u8], base: u32) -> Result<rw_native_engine::Compiled> {
    let (ctx, _) = compiler.parse(json)?;
    compiler.emit(ctx, base)
}

fn flag_dump(p: &mut NativeProject) -> Result<()> {
    let info = p.info.clone();
    let targets = info["targets"].as_array().cloned().unwrap_or_default();
    let mut threads = Vec::new();
    for s in info["scripts"].as_array().into_iter().flatten().filter(|s| s["hat"] == "flag") {
        let frame = s["frame"].as_u64().unwrap_or(0) as i32;
        let frame_ptr = if frame > 0 { p.rt.alloc.call(&mut p.store, frame)? } else { 0 };
        let target = targets[s["target"].as_u64().unwrap_or(0) as usize]["ptr"].as_u64().unwrap_or(0) as i32;
        threads.push((s["func"].as_i64().unwrap_or(0) as i32, target, frame_ptr));
    }
    let t = Instant::now();
    let mut k = 0;
    while k < 5000 && !threads.is_empty() {
        let (func, target, frame) = threads[0];
        if p.exports.run.call(&mut p.store, (func, target, frame))? == 0 {
            threads.remove(0);
        }
        k += 1;
    }
    let run_ms = t.elapsed().as_secs_f64() * 1000.0;
    let mut out = serde_json::Map::new();
    for t in &targets {
        for v in t["variables"].as_array().into_iter().flatten() {
            let bits = p.mem().u64(v["addr"].as_u64().unwrap_or(0) as u32);
            out.insert(v["name"].as_str().unwrap_or("").into(), encode(p, bits)?);
        }
        for l in t["lists"].as_array().into_iter().flatten() {
            let (data, len, _, _) = p.mem().list(l["addr"].as_u64().unwrap_or(0) as u32);
            let mut items = Vec::new();
            for i in 0..len {
                let bits = p.mem().u64(data + i * 8);
                items.push(encode(p, bits)?);
            }
            out.insert(l["name"].as_str().unwrap_or("").into(), items.into());
        }
    }
    let missing = p.store.data().missing.clone();
    println!("{}", serde_json::json!({ "values": out, "missing": missing, "compile_ms": p.timing.compile_ms, "instantiate_ms": p.timing.instantiate_ms, "run_ms": run_ms }));
    Ok(())
}

fn encode(p: &mut NativeProject, bits: u64) -> Result<serde_json::Value> {
    Ok(match Value::from_bits(bits) {
        Value::Number(n) => serde_json::json!({ "n": format!("{:016x}", n.to_bits()) }),
        Value::Bool(b) => b.into(),
        // JSON made by serde cannot carry half a surrogate pair (letter 1 of an emoji), so such text goes as its units.
        Value::Str(ptr) => {
            let units = p.mem().units(ptr);
            match String::from_utf16(&units) {
                Ok(text) => text.into(),
                Err(_) => serde_json::json!({ "u": units }),
            }
        }
    })
}
