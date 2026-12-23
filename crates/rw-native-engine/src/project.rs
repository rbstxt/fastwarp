//! One loaded project: the runtime instance, the project's module and the host imports between them
//! (`compileProject` and `createHostImports` in `engine/web/host`).

use crate::compile::{Compiled, Compiler};
use crate::engine::Modules;
use crate::jsmath;
use crate::values::{Mem, MemMut, Value};
use anyhow::{Context, Result};
use std::time::Instant;
use wasmtime::{Caller, Engine, Extern, Func, Instance, Linker, Memory, Module, Store, TypedFunc, Val, ValType};

/// Exports of `rt.wasm` that the host calls itself.
#[derive(Clone)]
pub struct Rt {
    pub alloc: TypedFunc<i32, i32>,
    pub free: TypedFunc<i32, ()>,
    pub str_: TypedFunc<i32, i64>,
    pub string: TypedFunc<i64, i64>,
    pub root_add: TypedFunc<(i32, i32), ()>,
    pub root_remove: TypedFunc<i32, ()>,
    pub list_root: TypedFunc<i32, ()>,
    pub io: TypedFunc<(), i32>,
    pub cmd: TypedFunc<(), i32>,
    pub cmd_reset: TypedFunc<(), ()>,
    pub gc_maybe: TypedFunc<(), ()>,
    pub costume_names: TypedFunc<(i32, i32, i32), ()>,
    pub metrics: TypedFunc<i32, i32>,
}

#[derive(Clone)]
pub struct ProjectExports {
    pub run: TypedFunc<(i32, i32, i32), i32>,
    pub spin: Option<TypedFunc<(i32, i32, i32, i32, f64), i32>>,
}

/// How the host's clock and random numbers behave.
#[derive(Clone, Debug)]
pub struct Options {
    /// Fixed seed for `Math.random` (xorshift128+, as V8 uses). `None`: seeded from the system clock.
    pub seed: Option<u64>,
    /// Virtual clock: starts at this many ms and only moves when the host moves it.
    pub virtual_clock: Option<f64>,
}

impl Default for Options {
    fn default() -> Self { Options { seed: None, virtual_clock: None } }
}

/// State the host imports see (`HostRuntime` in the browser).
pub struct Host {
    pub memory: Option<Memory>,
    pub rt: Option<Rt>,
    random: XorShift128Plus,
    clock: Clock,
    /// Imports this host does not implement yet, with how often they were called.
    pub missing: std::collections::BTreeMap<String, u64>,
}

enum Clock {
    Real { origin_ms: f64, start: Instant },
    Virtual(f64),
}

impl Host {
    pub fn now(&self) -> f64 {
        match &self.clock {
            Clock::Real { origin_ms, start } => (origin_ms + start.elapsed().as_secs_f64() * 1000.0).floor(),
            Clock::Virtual(t) => *t,
        }
    }
    pub fn random(&mut self) -> f64 { self.random.next_f64() }
    pub fn advance(&mut self, ms: f64) {
        if let Clock::Virtual(t) = &mut self.clock {
            *t += ms;
        }
    }
}

/// V8's `Math.random`: xorshift128+ producing doubles in [0, 1) from the top 52 bits.
struct XorShift128Plus(u64, u64);

impl XorShift128Plus {
    fn new(seed: u64) -> Self {
        // MurmurHash3's finalizer, as V8 seeds its two states.
        let mix = |mut h: u64| {
            h ^= h >> 33;
            h = h.wrapping_mul(0xFF51AFD7ED558CCD);
            h ^= h >> 33;
            h = h.wrapping_mul(0xC4CEB9FE1A85EC53);
            h ^ (h >> 33)
        };
        let a = mix(seed);
        XorShift128Plus(a, mix(!a).max(1))
    }
    fn next_f64(&mut self) -> f64 {
        let (mut s1, s0) = (self.0, self.1);
        self.0 = s0;
        s1 ^= s1 << 23;
        s1 ^= s1 >> 17;
        s1 ^= s0;
        s1 ^= s0 >> 26;
        self.1 = s1;
        f64::from_bits((self.0 >> 12) | 0x3FF0_0000_0000_0000) - 1.0
    }
}

pub struct NativeProject {
    pub store: Store<Host>,
    pub memory: Memory,
    pub rt: Rt,
    pub exports: ProjectExports,
    pub info: serde_json::Value,
    pub image: (u32, u32),
    pub timing: Timing,
}

/// Where the time of a load went.
#[derive(Clone, Debug, Default)]
pub struct Timing {
    /// Instantiating `rt.wasm`.
    pub runtime_ms: f64,
    /// `bwc.wasm`: from project.json to the project's wasm.
    pub compile_ms: f64,
    /// Cranelift: from that wasm to machine code.
    pub codegen_ms: f64,
    /// Linking and instantiating the project's module.
    pub instantiate_ms: f64,
}

fn ms(t: Instant) -> f64 { t.elapsed().as_secs_f64() * 1000.0 }

impl NativeProject {
    /// Loads project.json with an instantiated compiler and the runtime module.
    pub fn load(engine: &Engine, rt_module: &Module, compiler: &mut Compiler, project_json: &[u8], options: &Options) -> Result<NativeProject> {
        Self::load_with(engine, rt_module, options, |place| {
            let (ctx, size) = compiler.parse(project_json)?;
            compiler.emit(ctx, place(size)?)
        })
    }

    /// As `load`, for a process that runs one project: the compiler, its memory and the text of project.json
    /// are gone before Cranelift starts, so that they do not add to the peak.
    pub fn load_once(engine: &Engine, modules: Modules, project_json: Vec<u8>, options: &Options) -> Result<NativeProject> {
        let Modules { rt, bwc } = modules;
        Self::load_with(engine, &rt, options, move |place| {
            let mut compiler = Compiler::new(engine, &bwc)?;
            let (ctx, size) = compiler.parse(&project_json)?;
            drop(project_json);
            let compiled = compiler.emit(ctx, place(size)?)?;
            drop(compiler);
            drop(bwc);
            crate::engine::release_compiler();
            Ok(compiled)
        })
    }

    /// `emit` is given a function that places the project's static image (of the size it passes) in the
    /// runtime's memory.
    fn load_with(engine: &Engine, rt_module: &Module, options: &Options, emit: impl FnOnce(&mut dyn FnMut(u32) -> Result<u32>) -> Result<Compiled>) -> Result<NativeProject> {
        let t0 = Instant::now();
        let clock = match options.virtual_clock {
            Some(t) => Clock::Virtual(t),
            None => Clock::Real {
                origin_ms: std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_millis() as f64,
                start: Instant::now(),
            },
        };
        let seed = options.seed.unwrap_or_else(|| std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos() as u64).unwrap_or(1));
        let host = Host { memory: None, rt: None, random: XorShift128Plus::new(seed), clock, missing: Default::default() };
        let mut store = Store::new(engine, host);
        let rt_instance = Instance::new(&mut store, rt_module, &[])?;
        let memory = rt_instance.get_memory(&mut store, "memory").context("rt.wasm exports no memory")?;
        let f = |store: &mut Store<Host>, name: &str| rt_instance.get_func(&mut *store, name).with_context(|| format!("rt.wasm lacks {name}"));
        let rt = Rt {
            alloc: f(&mut store, "rt_alloc")?.typed(&store)?,
            free: f(&mut store, "rt_free")?.typed(&store)?,
            str_: f(&mut store, "rt_str")?.typed(&store)?,
            string: f(&mut store, "rt_string")?.typed(&store)?,
            root_add: f(&mut store, "rt_root_add")?.typed(&store)?,
            root_remove: f(&mut store, "rt_root_remove")?.typed(&store)?,
            list_root: f(&mut store, "rt_list_root")?.typed(&store)?,
            io: f(&mut store, "rt_io")?.typed(&store)?,
            cmd: f(&mut store, "rt_cmd")?.typed(&store)?,
            cmd_reset: f(&mut store, "rt_cmd_reset")?.typed(&store)?,
            gc_maybe: f(&mut store, "rt_gc_maybe")?.typed(&store)?,
            costume_names: f(&mut store, "rt_costume_names")?.typed(&store)?,
            metrics: f(&mut store, "rt_metrics")?.typed(&store)?,
        };
        if let Some(init) = rt_instance.get_func(&mut store, "rt_init") {
            init.typed::<(), ()>(&store)?.call(&mut store, ())?;
        }
        // The runtime's random state, as loader.js seeds it.
        {
            let a = (store.data_mut().random() * 4294967296.0) as u32 | 1;
            let b = (store.data_mut().random() * 4294967296.0) as u32;
            let mut m = MemMut(memory.data_mut(&mut store));
            m.set_u32(1024 + 40, a);
            m.set_u32(1024 + 44, b);
        }
        store.data_mut().memory = Some(memory);
        store.data_mut().rt = Some(rt.clone());
        let runtime_ms = ms(t0);

        let t1 = Instant::now();
        let mut base = 0;
        let Compiled { wasm, image, info } = emit(&mut |size| {
            base = rt.alloc.call(&mut store, size as i32)? as u32;
            Ok(base)
        })?;
        MemMut(memory.data_mut(&mut store)).0[base as usize..base as usize + image.len()].copy_from_slice(&image);
        let compile_ms = ms(t1);

        let t2 = Instant::now();
        let translated = crate::exnref::translate(&wasm)?;
        drop(wasm);
        let module = crate::engine::compile_project(engine, &translated)?;
        drop(translated);
        let codegen_ms = ms(t2);

        let t3 = Instant::now();
        let mut linker: Linker<Host> = Linker::new(engine);
        linker.allow_shadowing(true);
        linker.instance(&mut store, "rt", rt_instance)?;
        define_host_imports(&mut linker)?;
        // Engines with rt_fix10 round sin, cos and tan in compiled code (exactly, as toFixed(10) does); older
        // ones leave the rounding of h.tan to the host.
        if rt_instance.get_func(&mut store, "rt_fix10").is_some() {
            linker.func_wrap("h", "tan", jsmath::scratch_tan_unrounded)?;
        }
        // Anything not implemented yet records its calls and answers zero.
        for import in module.imports() {
            if import.module() != "h" || linker.get(&mut store, "h", import.name()).is_ok() {
                continue;
            }
            let wasmtime::ExternType::Func(ty) = import.ty() else { continue };
            let name = import.name().to_string();
            let results: Vec<ValType> = ty.results().collect();
            let key = name.clone();
            let func = Func::new(&mut store, ty, move |mut caller, _args, out| {
                *caller.data_mut().missing.entry(key.clone()).or_default() += 1;
                for (slot, ty) in out.iter_mut().zip(&results) {
                    *slot = Val::default_for_ty(ty).unwrap_or(Val::I32(0));
                }
                Ok(())
            });
            linker.define(&mut store, "h", &name, Extern::Func(func))?;
        }
        let instance = linker.instantiate(&mut store, &module)?;
        let exports = ProjectExports {
            run: instance.get_typed_func(&mut store, "run")?,
            spin: instance.get_typed_func(&mut store, "spin").ok(),
        };
        Ok(NativeProject { store, memory, rt, exports, info, image: (base, base + image.len() as u32), timing: Timing { runtime_ms, compile_ms, codegen_ms, instantiate_ms: ms(t3) } })
    }

    pub fn mem(&self) -> Mem<'_> { Mem(self.memory.data(&self.store)) }

    /// Text of any value, through the runtime's own `rt_string` (JavaScript's `String(v)`).
    pub fn text(&mut self, bits: u64) -> Result<String> {
        let s = self.rt.string.call(&mut self.store, bits as i64)? as u64;
        match Value::from_bits(s) {
            Value::Str(p) => Ok(self.mem().string(p)),
            _ => Ok(String::new()),
        }
    }
}

fn str_of(caller: &mut Caller<'_, Host>, bits: i64) -> String {
    let rt = caller.data().rt.clone().unwrap();
    let memory = caller.data().memory.unwrap();
    let bits = match Value::from_bits(bits as u64) {
        Value::Str(_) => bits,
        _ => rt.string.call(&mut *caller, bits).unwrap_or(0),
    };
    match Value::from_bits(bits as u64) {
        Value::Str(p) => Mem(memory.data(&caller)).string(p),
        _ => String::new(),
    }
}

fn define_host_imports(linker: &mut Linker<Host>) -> Result<()> {
    linker.func_wrap("h", "sin", jsmath::sin)?;
    linker.func_wrap("h", "cos", jsmath::cos)?;
    linker.func_wrap("h", "tan", jsmath::scratch_tan)?;
    linker.func_wrap("h", "asin", jsmath::asin)?;
    linker.func_wrap("h", "acos", jsmath::acos)?;
    linker.func_wrap("h", "atan", jsmath::atan)?;
    linker.func_wrap("h", "ln", jsmath::ln)?;
    linker.func_wrap("h", "log10", jsmath::log10)?;
    linker.func_wrap("h", "exp", jsmath::exp)?;
    linker.func_wrap("h", "pow", jsmath::pow)?;
    linker.func_wrap("h", "random", |mut c: Caller<'_, Host>| c.data_mut().random())?;
    linker.func_wrap("h", "now", |c: Caller<'_, Host>| c.data().now())?;
    // Kept for the debugging of hosts: the text of a value.
    let _ = str_of;
    Ok(())
}
